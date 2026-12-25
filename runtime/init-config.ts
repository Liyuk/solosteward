// Builders and validators for `solosteward init` and the doctor config checks. Each builder merges the requested specs into the
// current file content, validates the merged result with the runtime's own validator, and returns the value to write.
// Written values are settings and environment variable names only, never secret values.
// Every exported function fails closed on malformed, nullish, non-plain, inherited, throwing-getter, sparse, NUL, Symbol,
// and Object.create(null) inputs. Those inputs become descriptive Errors, never an unhandled TypeError.
import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadAutonomy, mergeAutonomy, type AutonomyConfig } from './autonomy.ts';
import { FAMILY_MODEL } from './claude-code-native.ts';
import { loadHarnessConfig, ROLE_FAMILY, validateModes, type HarnessConfig } from './harness-config.ts';
import { loadRoutes } from './outbox-im.ts';
import { IN_REPO_DIR } from './project-paths.ts';
import { resolveRole } from './routing.ts';

export const RUNTIME_DIR = fileURLToPath(new URL('.', import.meta.url));
const ENV_NAME = /^[A-Z][A-Z0-9_]*$/;
const CHANNEL_TYPES = ['webhook', 'slack', 'telegram'] as const;
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype', 'toString']);
const MAX_DENSE = 100_000;

type ReadText = (file: string) => Promise<string>;
type Field = { state: 'missing' | 'unreadable' | 'value'; value?: unknown };

const defaultReadText: ReadText = (file) => readFile(file, 'utf8');
const symbolToString = Symbol.prototype.toString;

/** Plain data or a null-prototype dictionary. Class instances, arrays, and built-ins are not. */
const isPlainObject = (value: unknown): value is Record<string, unknown> => {
  if (typeof value !== 'object' || value === null) return false;
  try {
    if (Array.isArray(value)) return false;
    const proto = Object.getPrototypeOf(value);
    return proto === Object.prototype || proto === null;
  } catch {
    return false;
  }
};

const splitOnce = (text: string, sep: string): [string, string] => {
  const at = text.indexOf(sep);
  return at < 0 ? [text, ''] : [text.slice(0, at), text.slice(at + 1)];
};
const envFields = (type: string): string[] => (type === 'telegram' ? ['tokenEnv', 'chatEnv'] : ['urlEnv']);

function assertConfigPath(value: unknown, name: string): asserts value is string {
  if (typeof value !== 'string' || value.trim().length === 0 || value.includes('\0')) {
    throw new Error(`${name} must be a non-empty string without NUL`);
  }
}

function assertReader(read: unknown, name: string): asserts read is ReadText {
  if (typeof read !== 'function') throw new Error(`${name} must be a function`);
}

/** Own-property read. Inherited keys and throwing getters are missing or unreadable, never an unhandled TypeError. */
function readField(record: object, key: string): Field {
  try {
    if (!Object.hasOwn(record, key)) return { state: 'missing' };
  } catch {
    return { state: 'unreadable' };
  }
  try {
    return { state: 'value', value: (record as Record<string, unknown>)[key] };
  } catch {
    return { state: 'unreadable' };
  }
}

function isArrayIndex(key: string): boolean {
  if (key.length === 0 || key.length > 10) return false;
  const index = Number(key);
  return Number.isInteger(index) && index >= 0 && index < 2 ** 32 - 1 && String(index) === key;
}

/** Present indexes only, so a sparse or huge array cannot force a walk of every hole. */
function readDense(value: unknown, message: string): unknown[] {
  if (!Array.isArray(value)) throw new Error(message);
  let length: unknown;
  try {
    length = value.length;
  } catch {
    throw new Error(message);
  }
  if (typeof length !== 'number' || !Number.isInteger(length) || length < 0 || length > MAX_DENSE) throw new Error(message);
  let names: string[];
  try {
    names = Object.getOwnPropertyNames(value);
  } catch {
    throw new Error(message);
  }
  let count = 0;
  for (const name of names) if (isArrayIndex(name)) count += 1;
  if (count !== length) throw new Error(message);
  const out: unknown[] = [];
  for (let i = 0; i < length; i++) {
    const field = readField(value, String(i));
    if (field.state !== 'value') throw new Error(message);
    out.push(field.value);
  }
  return out;
}

function assertStringSpecs(value: unknown, label: string): string[] {
  const message = `${label} must be an array of strings`;
  const items = readDense(value, message);
  for (const entry of items) {
    if (typeof entry !== 'string') throw new Error(message);
  }
  return items as string[];
}

function ownKeys(record: object, message: string): string[] {
  try {
    return Object.keys(record);
  } catch {
    throw new Error(message);
  }
}

/** Enumerable own values only. A throwing getter is a descriptive Error, not a TypeError from object spread. */
function copyOwn(record: object, message: string): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const key of ownKeys(record, message)) {
    const field = readField(record, key);
    if (field.state === 'unreadable') throw new Error(message);
    if (field.state !== 'value') continue;
    Object.defineProperty(out, key, { value: field.value, enumerable: true, writable: true, configurable: true });
  }
  return out;
}

function plainOrUndefined(record: object, key: string, message: string): Record<string, unknown> | undefined {
  const field = readField(record, key);
  if (field.state === 'unreadable') throw new Error(message);
  if (field.state === 'missing' || field.value === undefined) return undefined;
  if (!isPlainObject(field.value)) throw new Error(message);
  return field.value;
}

function requirePlain(value: unknown, message: string): Record<string, unknown> {
  if (!isPlainObject(value)) throw new Error(message);
  return value;
}

function isInstance(value: unknown, ctor: abstract new (...args: never[]) => object): boolean {
  try {
    return value instanceof ctor;
  } catch {
    return false;
  }
}

/** Reads `.code` only from an own data property so a null, Symbol, or throwing getter cannot become a TypeError. */
function errnoCode(err: unknown): string | undefined {
  try {
    if (err == null || typeof err !== 'object') return undefined;
    if (!Object.hasOwn(err, 'code')) return undefined;
    const code = (err as { code?: unknown }).code;
    return typeof code === 'string' ? code : undefined;
  } catch {
    return undefined;
  }
}

/** Stringify a catch value without calling a throwing message getter or String(Symbol). */
function safeCatchText(err: unknown): string {
  try {
    if (typeof err === 'string') return err;
    if (typeof err === 'symbol') {
      try {
        return symbolToString.call(err);
      } catch {
        return 'unknown error';
      }
    }
    if (err == null) return 'unknown error';
    if (typeof err === 'number' || typeof err === 'boolean' || typeof err === 'bigint') return String(err);
    if (isInstance(err, Error)) {
      let message: unknown;
      try {
        message = (err as Error).message;
      } catch {
        return 'unknown error';
      }
      return typeof message === 'string' ? message : 'unknown error';
    }
    const tag = Object.prototype.toString.call(err);
    return typeof tag === 'string' ? tag : 'unknown error';
  } catch {
    return 'unknown error';
  }
}

function configCheckMessage(err: unknown, path: string, file: string): string {
  const message = safeCatchText(err);
  if (path.length === 0) return message;
  try {
    return message.replaceAll(path, file);
  } catch {
    return 'unknown error';
  }
}

function jsonError(file: string): Error {
  return new Error(`${file} is not valid JSON`);
}

function safeExists(path: string): boolean {
  try {
    return existsSync(path);
  } catch {
    return false;
  }
}

function optionString(options: object, key: string, fallback?: string): string | undefined {
  const field = readField(options, key);
  if (field.state === 'unreadable') throw new Error(`${key} must be a non-empty string without NUL`);
  const value = field.state === 'missing' ? undefined : field.value;
  if (value === undefined) return fallback;
  assertConfigPath(value, key);
  return value;
}

function modelFamily(label: unknown): string | undefined {
  if (typeof label !== 'string') return undefined;
  try {
    if (!Object.hasOwn(FAMILY_MODEL, label)) return undefined;
    const model = FAMILY_MODEL[label];
    return typeof model === 'string' ? model : undefined;
  } catch {
    return undefined;
  }
}

function defaultFamilyLabel(canonical: string): unknown {
  try {
    if (!Object.hasOwn(ROLE_FAMILY, canonical)) return undefined;
    return ROLE_FAMILY[canonical as keyof typeof ROLE_FAMILY];
  } catch {
    return undefined;
  }
}

function familyFor(families: Record<string, unknown> | undefined, canonical: string): string | undefined {
  let hasEntry = false;
  try {
    hasEntry = families !== undefined && Object.hasOwn(families, canonical);
  } catch {
    throw new Error('harness families must be a plain object');
  }
  if (hasEntry && families !== undefined) {
    const entry = readField(families, canonical);
    if (entry.state === 'unreadable') throw new Error('harness families must be a plain object');
    if (entry.state !== 'value' || !isPlainObject(entry.value)) return undefined;
    const label = readField(entry.value, 'family');
    if (label.state === 'unreadable') throw new Error('harness families must be a plain object');
    return modelFamily(label.state === 'value' ? label.value : undefined);
  }
  return modelFamily(defaultFamilyLabel(canonical));
}

function intakeSource(source: unknown): { name: string; module: string } {
  const message = 'each intake source needs a name and a module';
  if (!isPlainObject(source)) throw new Error(message);
  const name = readField(source, 'name');
  const moduleName = readField(source, 'module');
  if (name.state !== 'value' || moduleName.state !== 'value') throw new Error(message);
  if (typeof name.value !== 'string' || name.value.trim().length === 0) throw new Error(message);
  if (typeof moduleName.value !== 'string' || moduleName.value.trim().length === 0) throw new Error(message);
  return { name: name.value, module: moduleName.value };
}

function sourcesOf(config: object): unknown[] {
  const field = readField(config, 'sources');
  if (field.state === 'unreadable' || field.state === 'missing' || !Array.isArray(field.value)) {
    throw new Error('sources must be an array');
  }
  return readDense(field.value, 'sources must be an array');
}

function rethrowIm(err: unknown): never {
  if (!isInstance(err, TypeError)) throw err;
  let message = 'invalid IM routes';
  try {
    const raw = (err as Error).message;
    if (typeof raw === 'string' && raw.length > 0) message = raw;
  } catch {
    message = 'invalid IM routes';
  }
  throw new Error(message);
}

export async function readJson<T = unknown>(file: string, fallback?: T, read: ReadText = defaultReadText): Promise<T> {
  assertConfigPath(file, 'file');
  assertReader(read, 'readJson reader');
  try {
    const text = await read(file);
    // Symbol and Object.create(null) are not JSON text. Do not pass them to JSON.parse: ToString throws TypeError.
    if (typeof text !== 'string') throw jsonError(file);
    return JSON.parse(text) as T;
  } catch (err: unknown) {
    if (errnoCode(err) === 'ENOENT' && fallback !== undefined) return fallback;
    // SyntaxError messages are replaced outright so a throwing message getter, Symbol, or null-prototype value cannot escape.
    if (isInstance(err, SyntaxError)) throw jsonError(file);
    throw err;
  }
}

/** Writes the JSON only when the content differs; returns 'written' or 'unchanged'. */
export async function writeJson(file: string, value: unknown): Promise<'written' | 'unchanged'> {
  assertConfigPath(file, 'file');
  if (value === undefined || typeof value === 'function' || typeof value === 'symbol' || typeof value === 'bigint') {
    throw new Error(`cannot write non-JSON-serializable value to ${file}`);
  }
  let serialized: string | undefined;
  try {
    serialized = JSON.stringify(value, null, 2);
  } catch {
    serialized = undefined;
  }
  if (typeof serialized !== 'string') throw new Error(`cannot write non-JSON-serializable value to ${file}`);
  const text = `${serialized}\n`;
  if ((await readFile(file, 'utf8').catch(() => null)) === text) return 'unchanged';
  await mkdir(dirname(file), { recursive: true });
  const tmp = join(dirname(file), `.${basename(file)}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`);
  try {
    await writeFile(tmp, text);
    await rename(tmp, file);
  } catch (err) {
    await unlink(tmp).catch(() => {});
    throw err;
  }
  return 'written';
}

// `role=native` or `role=dispatch:harness:model`. A non-codex dispatch row gets the role's family: its `families` label from the
// table (else the #567 default), as the concrete family. The merged table is validated by the settings-table validator.
export function harnessTable(table: HarnessConfig, specs: string[]): HarnessConfig {
  const config = requirePlain(table, 'harness config must be a plain object');
  const rolesTable = plainOrUndefined(config, 'roles', 'harness roles must be a plain object');
  const families = plainOrUndefined(config, 'families', 'harness families must be a plain object');
  const roleSpecs = assertStringSpecs(specs, 'harness specs');
  const roles: Record<string, unknown> = Object.create(null);
  for (const spec of roleSpecs) {
    const [role, value] = splitOnce(spec, '=');
    if (!role.trim() || !value) throw new Error(`role spec must be role=native or role=dispatch:harness:model: ${spec}`);
    if (FORBIDDEN_KEYS.has(role)) throw new Error(`invalid role key: ${role}`);
    const [mode, harness, ...model] = value.split(':');
    const canonical = resolveRole(role);
    const family = familyFor(families, canonical);
    roles[role] = value === 'native' ? { mode } : { mode, harness, model: model.join(':'), ...(harness !== 'codex' && { family }) };
  }
  const merged = copyOwn(config, 'harness config must be a plain object');
  const existingRoles = rolesTable === undefined ? {} : copyOwn(rolesTable, 'harness roles must be a plain object');
  merged.roles = { ...existingRoles, ...roles };
  try {
    return validateModes(merged);
  } catch (err: unknown) {
    if (isInstance(err, TypeError)) throw new Error('harness config must be a plain object');
    throw err;
  }
}

export interface IntakeConfig {
  sources: Array<{ name: string; module: string }>;
  [key: string]: unknown;
}

export function validateIntake(config: unknown): IntakeConfig {
  const table = requirePlain(config, 'intake config must be a plain object');
  for (const source of sourcesOf(table)) intakeSource(source);
  return config as IntakeConfig;
}

// `name=module`, merged by name into the existing sources.
export function intakeTable(table: IntakeConfig, specs: string[]): IntakeConfig {
  const config = requirePlain(table, 'intake config must be a plain object');
  const current = sourcesOf(config);
  const intakeSpecs = assertStringSpecs(specs, 'intake specs');
  const sources = new Map<string, { name: string; module: string }>();
  for (const source of current) {
    const parsed = intakeSource(source);
    sources.set(parsed.name, parsed);
  }
  for (const spec of intakeSpecs) {
    const [name, moduleName] = splitOnce(spec, '=');
    if (!name.trim() || !moduleName.trim()) throw new Error(`intake source must be name=module: ${spec}`);
    sources.set(name, { name, module: moduleName });
  }
  const merged = copyOwn(config, 'intake config must be a plain object');
  merged.sources = [...sources.values()];
  return validateIntake(merged);
}

export interface ImConfig {
  channels: Record<string, { type: string; [key: string]: string }>;
  routes: Record<string, string[]>;
}

function channelNames(value: unknown, subtype: string): string[] {
  const message = `IM route ${subtype} must be an array of channel names`;
  const names = readDense(value, message);
  if (names.some((name) => typeof name !== 'string' || !name.trim())) throw new Error(message);
  return names as string[];
}

function validateChannel(name: string, spec: unknown): Record<string, string> {
  if (!name.trim()) throw new Error('IM channel name must be a non-empty string');
  if (FORBIDDEN_KEYS.has(name)) throw new Error(`invalid IM channel key: ${name}`);
  if (!isPlainObject(spec)) throw new Error(`IM channel ${name} must be a plain object`);
  const typeField = readField(spec, 'type');
  if (typeField.state === 'unreadable' || typeField.state !== 'value' || typeof typeField.value !== 'string' || !(CHANNEL_TYPES as readonly string[]).includes(typeField.value)) {
    throw new Error(`IM channel ${name} has an unknown type`);
  }
  const clean: Record<string, string> = { type: typeField.value };
  for (const field of envFields(typeField.value)) {
    const value = readField(spec, field);
    if (value.state !== 'value' || typeof value.value !== 'string' || !ENV_NAME.test(value.value)) {
      throw new Error(`IM channel ${name} ${field} must be an environment variable name`);
    }
    clean[field] = value.value;
  }
  return clean;
}

// Channels: `name=webhook:URL_ENV`, `name=slack:URL_ENV` or `name=telegram:TOKEN_ENV:CHAT_ENV`. Routes: `subtype=channel[,channel]`.
export function validateIm(config: Partial<ImConfig>): Partial<ImConfig> {
  const table = requirePlain(config, 'IM config must be a plain object');
  const channelsField = readField(table, 'channels');
  if (channelsField.state === 'unreadable') throw new Error('IM channels must be a plain object');
  const channels = channelsField.state === 'missing' || channelsField.value === undefined ? {} : channelsField.value;
  if (!isPlainObject(channels)) throw new Error('IM channels must be a plain object');
  const cleanChannels: Record<string, unknown> = Object.create(null);
  for (const name of ownKeys(channels, 'IM channels must be a plain object')) {
    const spec = readField(channels, name);
    if (spec.state === 'unreadable') throw new Error(`IM channel ${name} must be a plain object`);
    cleanChannels[name] = validateChannel(name, spec.state === 'value' ? spec.value : undefined);
  }
  const routesField = readField(table, 'routes');
  if (routesField.state === 'unreadable') throw new Error('IM routes must be a plain object');
  const routes = routesField.state === 'missing' || routesField.value === undefined ? {} : routesField.value;
  if (!isPlainObject(routes)) throw new Error('IM routes must be a plain object');
  const cleanRoutes: Record<string, string[]> = Object.create(null);
  for (const subtype of ownKeys(routes, 'IM routes must be a plain object')) {
    if (FORBIDDEN_KEYS.has(subtype)) throw new Error(`invalid IM route key: ${subtype}`);
    const names = readField(routes, subtype);
    if (names.state === 'unreadable') throw new Error(`IM route ${subtype} must be an array of channel names`);
    cleanRoutes[subtype] = channelNames(names.state === 'value' ? names.value : undefined, subtype);
  }
  try {
    loadRoutes({ channels: cleanChannels, routes: cleanRoutes });
  } catch (err: unknown) {
    rethrowIm(err);
  }
  return config;
}

export function imTables(
  table: Partial<ImConfig>,
  options?: { channels?: string[]; routes?: string[] },
): Partial<ImConfig> {
  const config = requirePlain(table, 'IM config must be a plain object');
  // Omitted options default. Explicit null and other non-plain values still fail closed.
  const opts = options === undefined ? {} : options;
  const optionsTable = requirePlain(opts, 'IM options must be a plain object');
  plainOrUndefined(config, 'channels', 'IM channels must be a plain object');
  plainOrUndefined(config, 'routes', 'IM routes must be a plain object');
  const channelField = readField(optionsTable, 'channels');
  const routeField = readField(optionsTable, 'routes');
  if (channelField.state === 'unreadable') throw new Error('IM channel specs must be an array of strings');
  if (routeField.state === 'unreadable') throw new Error('IM route specs must be an array of strings');
  const channelSpecs = channelField.state === 'missing' || channelField.value === undefined
    ? []
    : assertStringSpecs(channelField.value, 'IM channel specs');
  const routeSpecs = routeField.state === 'missing' || routeField.value === undefined
    ? []
    : assertStringSpecs(routeField.value, 'IM route specs');
  const currentChannels = plainOrUndefined(config, 'channels', 'IM channels must be a plain object');
  const currentRoutes = plainOrUndefined(config, 'routes', 'IM routes must be a plain object');
  const next: ImConfig = {
    channels: (currentChannels === undefined ? {} : copyOwn(currentChannels, 'IM channels must be a plain object')) as ImConfig['channels'],
    routes: (currentRoutes === undefined ? {} : copyOwn(currentRoutes, 'IM routes must be a plain object')) as ImConfig['routes'],
  };
  for (const spec of channelSpecs) {
    const [name, value] = splitOnce(spec, '=');
    const [type, ...envs] = value.split(':');
    const fields = envFields(type);
    if (!name.trim() || envs.length !== fields.length) throw new Error(`IM channel must be name=webhook:URL_ENV, name=slack:URL_ENV or name=telegram:TOKEN_ENV:CHAT_ENV: ${name}`);
    if (FORBIDDEN_KEYS.has(name)) throw new Error(`invalid IM channel key: ${name}`);
    const channel: Record<string, string> = { type };
    for (let i = 0; i < fields.length; i++) channel[fields[i]] = envs[i];
    Object.defineProperty(next.channels, name, { value: channel, enumerable: true, writable: true, configurable: true });
  }
  for (const spec of routeSpecs) {
    const [subtype, names] = splitOnce(spec, '=');
    if (!subtype.trim() || !names.trim()) throw new Error(`IM route must be subtype=channel[,channel]: ${subtype}`);
    if (FORBIDDEN_KEYS.has(subtype)) throw new Error(`invalid IM route key: ${subtype}`);
    const parsedNames = names.split(',').map((part) => part.trim());
    if (parsedNames.some((part) => !part)) throw new Error(`IM route must be subtype=channel[,channel]: ${subtype}`);
    Object.defineProperty(next.routes, subtype, { value: parsedNames, enumerable: true, writable: true, configurable: true });
  }
  return validateIm(next);
}

export interface E2eConfig {
  e2e: { command: string | null; timeoutMs: number };
  [key: string]: unknown;
}

function readE2eFields(e2e: object): { command: unknown; timeoutMs: unknown } {
  const command = readField(e2e, 'command');
  const timeoutMs = readField(e2e, 'timeoutMs');
  if (command.state === 'unreadable') throw new Error('e2e.command must be null or a non-empty string');
  if (timeoutMs.state === 'unreadable') throw new Error('e2e.timeoutMs must be a positive safe integer');
  return {
    command: command.state === 'value' ? command.value : undefined,
    timeoutMs: timeoutMs.state === 'value' ? timeoutMs.value : undefined,
  };
}

export function validateE2e(config: unknown): E2eConfig {
  const table = requirePlain(config, 'e2e config must be a plain object');
  const e2e = plainOrUndefined(table, 'e2e', 'e2e must be a plain object');
  if (e2e === undefined) throw new Error('e2e must be a plain object');
  const { command, timeoutMs } = readE2eFields(e2e);
  if (command !== null && (typeof command !== 'string' || !command.trim())) throw new Error('e2e.command must be null or a non-empty string');
  if (typeof timeoutMs !== 'number' || !Number.isSafeInteger(timeoutMs) || timeoutMs <= 0) {
    throw new Error('e2e.timeoutMs must be a positive safe integer');
  }
  return config as E2eConfig;
}

export function e2eTable(table: E2eConfig, options?: { command?: string | null; timeoutMs?: number }): E2eConfig {
  const config = requirePlain(table, 'e2e config must be a plain object');
  const opts = requirePlain(options, 'e2e options must be a plain object');
  plainOrUndefined(config, 'e2e', 'e2e must be a plain object');
  const current = readField(config, 'e2e');
  if (current.state === 'unreadable') throw new Error('e2e must be a plain object');
  const e2e = current.state === 'value' && isPlainObject(current.value) ? copyOwn(current.value, 'e2e must be a plain object') : {};
  const command = readField(opts, 'command');
  const timeoutMs = readField(opts, 'timeoutMs');
  if (command.state === 'unreadable') throw new Error('e2e.command must be null or a non-empty string');
  if (timeoutMs.state === 'unreadable') throw new Error('e2e.timeoutMs must be a positive safe integer');
  if (command.state === 'value' && command.value !== undefined) e2e.command = command.value;
  if (timeoutMs.state === 'value' && timeoutMs.value !== undefined) e2e.timeoutMs = timeoutMs.value;
  const merged = copyOwn(config, 'e2e config must be a plain object');
  merged.e2e = e2e;
  return validateE2e(merged);
}

// `key=value` specs. List values are comma-separated, the TTL is a number. The merge is the runtime's own tighten-only rule.
// The request is tightened against the current effective value (defaults plus the existing host file), so a loose entry
// is never written wider: a loose key keeps its current value. Returns the host object to write and the entries ignored.
export function tightenAutonomy(
  defaults: AutonomyConfig,
  host: Record<string, unknown>,
  specs: string[],
): { host: Record<string, unknown>; ignored: string[] } {
  const defaultsTable = requirePlain(defaults, 'autonomy defaults must be a plain object');
  const hostTable = requirePlain(host, 'autonomy host must be a plain object');
  // Read every enumerable getter before the tighten merge so a throwing getter cannot escape as a TypeError.
  copyOwn(defaultsTable, 'autonomy defaults must be a plain object');
  copyOwn(hostTable, 'autonomy host must be a plain object');
  const autonomySpecs = assertStringSpecs(specs, 'autonomy specs');
  const current = mergeAutonomy(defaults, host).autonomy;
  const requested: Record<string, unknown> = Object.create(null);
  for (const spec of autonomySpecs) {
    if (!spec.includes('=')) throw new Error(`autonomy value must be key=value: ${spec}`);
    const [key, value] = splitOnce(spec, '=');
    if (!key.trim() || FORBIDDEN_KEYS.has(key)) throw new Error(`invalid autonomy key: ${key}`);
    const field = readField(defaultsTable, key);
    if (field.state === 'unreadable') throw new Error('autonomy defaults must be a plain object');
    if (field.state === 'missing') throw new Error(`unknown autonomy key: ${key}`);
    const defaultValue = field.value;
    let kind: 'array' | 'number' | 'other' = 'other';
    try {
      if (Array.isArray(defaultValue)) kind = 'array';
      else if (typeof defaultValue === 'number') kind = 'number';
    } catch {
      throw new Error('autonomy defaults must be a plain object');
    }
    if (kind === 'array') {
      requested[key] = value.split(',').map((part) => part.trim()).filter(Boolean);
    } else if (kind === 'number') {
      if (!value.trim()) throw new Error(`autonomy value for ${key} must be a finite number`);
      const parsed = Number(value);
      if (!Number.isFinite(parsed)) throw new Error(`autonomy value for ${key} must be a finite number`);
      requested[key] = parsed;
    } else {
      requested[key] = value;
    }
  }
  const { autonomy, ignored } = mergeAutonomy(current, requested);
  if (typeof requested.notifyTtlDays === 'number' && requested.notifyTtlDays > current.notifyTtlDays) ignored.push('notifyTtlDays: looser than current');
  const nextHost = copyOwn(hostTable, 'autonomy host must be a plain object');
  for (const key of ownKeys(requested, 'autonomy specs must be an array of strings')) {
    const value = readField(requested, key);
    if (value.state !== 'value') throw new Error('autonomy defaults must be a plain object');
    Object.defineProperty(nextHost, key, { value: autonomy[key], enumerable: true, writable: true, configurable: true });
  }
  return { host: nextHost, ignored };
}

export interface ConfigCheckResult {
  file: string;
  ok: boolean;
  message?: string;
}

/**
 * Read-only validation of every config file that is present. The shipped tables are always checked; the workspace files
 * and the autonomy host override are checked when given or present. Messages name the file, never its absolute path.
 * `read` is an optional text reader so tests can inject non-Error throws without replacing `node:fs`.
 */
export async function checkConfigFiles(
  options: {
    workspace?: string;
    runtimeDir?: string;
    autonomyHost?: string;
  } = {},
  read: ReadText = defaultReadText,
): Promise<ConfigCheckResult[]> {
  const opts = requirePlain(options, 'config check options must be a plain object');
  assertReader(read, 'config check reader');
  const runtimeDir = optionString(opts, 'runtimeDir', RUNTIME_DIR);
  const workspace = optionString(opts, 'workspace');
  const autonomyHost = optionString(opts, 'autonomyHost');
  if (runtimeDir === undefined) throw new Error('runtimeDir must be a non-empty string without NUL');
  const defaults = join(runtimeDir, 'defaults', 'autonomy.json');
  const checks: Array<[string, string, (p: string) => Promise<unknown>]> = [
    ['runtime/harness.config.json', join(runtimeDir, 'harness.config.json'), (p) => loadHarnessConfig(p)],
    ['runtime/e2e.config.json', join(runtimeDir, 'e2e.config.json'), (p) => readJson(p, undefined, read).then(validateE2e)],
    ['runtime/defaults/autonomy.json', defaults, () => readJson<AutonomyConfig>(defaults, undefined, read).then((d) => mergeAutonomy(d, {}))],
  ];
  if (autonomyHost) checks.push(['autonomy host override', autonomyHost, (p) => loadAutonomy({ defaultsPath: defaults, hostPath: p })]);
  if (workspace) {
    const intake = join(workspace, 'runtime', 'intake-sources.config.json');
    const im = join(workspace, IN_REPO_DIR, 'im-routes.json');
    if (safeExists(intake)) checks.push(['runtime/intake-sources.config.json', intake, (p) => readJson(p, undefined, read).then(validateIntake)]);
    if (safeExists(im)) checks.push([`${IN_REPO_DIR}/im-routes.json`, im, (p) => readJson<Partial<ImConfig>>(p, undefined, read).then(validateIm)]);
  }
  const results: ConfigCheckResult[] = [];
  for (const [file, path, check] of checks) {
    try {
      await check(path);
      results.push({ file, ok: true });
    } catch (err: unknown) {
      results.push({ file, ok: false, message: configCheckMessage(err, path, file) });
    }
  }
  return results;
}

// CLI for bin/rtd doctor: `node init-config.ts <workspace> [autonomy-host]` prints the check results as JSON.
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [workspace, autonomyHost] = process.argv.slice(2);
  process.stdout.write(JSON.stringify(await checkConfigFiles({ workspace, autonomyHost })));
}
