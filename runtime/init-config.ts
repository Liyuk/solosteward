// Builders and validators for `solosteward init` and the doctor config checks. Each builder merges the requested specs into the
// current file content, validates the merged result with the runtime's own validator, and returns the value to write.
// Written values are settings and environment variable names only, never secret values.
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

type ReadText = (file: string) => Promise<string>;

const defaultReadText: ReadText = (file) => readFile(file, 'utf8');

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  value !== null &&
  typeof value === 'object' &&
  !Array.isArray(value) &&
  (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null);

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

function assertOptionalPath(value: unknown, name: string): void {
  if (value === undefined) return;
  assertConfigPath(value, name);
}

function assertReader(read: unknown, name: string): asserts read is ReadText {
  if (typeof read !== 'function') throw new Error(`${name} must be a function`);
}

function assertStringSpecs(value: unknown, label: string): asserts value is string[] {
  if (!Array.isArray(value)) throw new Error(`${label} must be an array of strings`);
  for (const entry of value) {
    if (typeof entry !== 'string') throw new Error(`${label} must be an array of strings`);
  }
}

/** Reads `.code` only from non-null objects so a null or primitive throw cannot become a TypeError. */
function errnoCode(err: unknown): string | undefined {
  if (err === null || typeof err !== 'object' || !('code' in err)) return undefined;
  const code = (err as { code?: unknown }).code;
  return typeof code === 'string' ? code : undefined;
}

function configCheckMessage(err: unknown, path: string, file: string): string {
  let message = 'unknown error';
  if (err instanceof Error && typeof err.message === 'string') message = err.message;
  else if (typeof err === 'string') message = err;
  else {
    try { message = String(err); } catch { message = 'unknown error'; }
  }
  return path.length > 0 ? message.replaceAll(path, file) : message;
}

export async function readJson<T = unknown>(file: string, fallback?: T, read: ReadText = defaultReadText): Promise<T> {
  assertConfigPath(file, 'file');
  assertReader(read, 'readJson reader');
  try {
    return JSON.parse(await read(file)) as T;
  } catch (err: unknown) {
    if (errnoCode(err) === 'ENOENT' && fallback !== undefined) return fallback;
    if (err instanceof SyntaxError) throw new Error(`${file} is not valid JSON`);
    throw err;
  }
}

/** Writes the JSON only when the content differs; returns 'written' or 'unchanged'. */
export async function writeJson(file: string, value: unknown): Promise<'written' | 'unchanged'> {
  assertConfigPath(file, 'file');
  let serialized: string | undefined;
  try {
    serialized = JSON.stringify(value, null, 2);
  } catch {
    serialized = undefined;
  }
  if (serialized === undefined) throw new Error(`cannot write non-JSON-serializable value to ${file}`);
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
  if (!isPlainObject(table)) throw new Error('harness config must be a plain object');
  if (table.roles !== undefined && !isPlainObject(table.roles)) throw new Error('harness roles must be a plain object');
  if (table.families !== undefined && !isPlainObject(table.families)) throw new Error('harness families must be a plain object');
  assertStringSpecs(specs, 'harness specs');
  const roles: Record<string, unknown> = Object.create(null);
  for (const spec of specs) {
    const [role, value] = splitOnce(spec, '=');
    if (!role.trim() || !value) throw new Error(`role spec must be role=native or role=dispatch:harness:model: ${spec}`);
    if (FORBIDDEN_KEYS.has(role)) throw new Error(`invalid role key: ${role}`);
    const [mode, harness, ...model] = value.split(':');
    const canonical = resolveRole(role);
    const familyKey = table.families && Object.hasOwn(table.families, canonical)
      ? table.families[canonical]?.family
      : Object.hasOwn(ROLE_FAMILY, canonical)
        ? ROLE_FAMILY[canonical]
        : undefined;
    const family = familyKey !== undefined && Object.hasOwn(FAMILY_MODEL, familyKey)
      ? FAMILY_MODEL[familyKey]
      : undefined;
    roles[role] = value === 'native' ? { mode } : { mode, harness, model: model.join(':'), ...(harness !== 'codex' && { family }) };
  }
  return validateModes({ ...table, roles: { ...table.roles, ...roles } });
}

export interface IntakeConfig {
  sources: Array<{ name: string; module: string }>;
  [key: string]: unknown;
}

export function validateIntake(config: unknown): IntakeConfig {
  if (!isPlainObject(config)) throw new Error('intake config must be a plain object');
  if (!Array.isArray(config.sources)) throw new Error('sources must be an array');
  for (const source of config.sources) {
    if (!isPlainObject(source) || ![source.name, source.module].every((v) => typeof v === 'string' && v.trim().length > 0)) {
      throw new Error('each intake source needs a name and a module');
    }
  }
  return config as IntakeConfig;
}

// `name=module`, merged by name into the existing sources.
export function intakeTable(table: IntakeConfig, specs: string[]): IntakeConfig {
  if (!isPlainObject(table)) throw new Error('intake config must be a plain object');
  if (!Array.isArray(table.sources)) throw new Error('sources must be an array');
  assertStringSpecs(specs, 'intake specs');
  const sources = new Map<string, { name: string; module: string }>();
  for (const source of table.sources) {
    if (!isPlainObject(source) || typeof source.name !== 'string' || !source.name.trim() || typeof source.module !== 'string' || !source.module.trim()) {
      throw new Error('each intake source needs a name and a module');
    }
    sources.set(source.name, { name: source.name, module: source.module });
  }
  for (const spec of specs) {
    const [name, module] = splitOnce(spec, '=');
    if (!name.trim() || !module.trim()) throw new Error(`intake source must be name=module: ${spec}`);
    sources.set(name, { name, module });
  }
  return validateIntake({ ...table, sources: [...sources.values()] });
}

export interface ImConfig {
  channels: Record<string, { type: string; [key: string]: string }>;
  routes: Record<string, string[]>;
}

// Channels: `name=webhook:URL_ENV`, `name=slack:URL_ENV` or `name=telegram:TOKEN_ENV:CHAT_ENV`. Routes: `subtype=channel[,channel]`.
export function validateIm(config: Partial<ImConfig>): Partial<ImConfig> {
  if (!isPlainObject(config)) throw new Error('IM config must be a plain object');
  const channels = config.channels === undefined ? {} : config.channels;
  if (!isPlainObject(channels)) throw new Error('IM channels must be a plain object');
  for (const [name, spec] of Object.entries(channels)) {
    if (!name.trim()) throw new Error('IM channel name must be a non-empty string');
    if (FORBIDDEN_KEYS.has(name)) throw new Error(`invalid IM channel key: ${name}`);
    if (!isPlainObject(spec)) throw new Error(`IM channel ${name} must be a plain object`);
    if (typeof spec.type !== 'string' || !(CHANNEL_TYPES as readonly string[]).includes(spec.type)) {
      throw new Error(`IM channel ${name} has an unknown type`);
    }
    for (const field of envFields(spec.type)) {
      const value = Object.hasOwn(spec, field) ? spec[field] : undefined;
      if (typeof value !== 'string' || !ENV_NAME.test(value)) {
        throw new Error(`IM channel ${name} ${field} must be an environment variable name`);
      }
    }
  }
  const routes = config.routes === undefined ? {} : config.routes;
  if (!isPlainObject(routes)) throw new Error('IM routes must be a plain object');
  for (const [subtype, names] of Object.entries(routes)) {
    if (FORBIDDEN_KEYS.has(subtype)) throw new Error(`invalid IM route key: ${subtype}`);
    if (!Array.isArray(names) || names.some((n) => typeof n !== 'string' || !n.trim())) {
      throw new Error(`IM route ${subtype} must be an array of channel names`);
    }
  }
  try {
    loadRoutes({ channels, routes });
  } catch (err: unknown) {
    if (err instanceof TypeError) throw new Error(typeof err.message === 'string' ? err.message : 'invalid IM routes');
    throw err;
  }
  return config;
}

export function imTables(
  table: Partial<ImConfig>,
  options?: { channels?: string[]; routes?: string[] },
): Partial<ImConfig> {
  if (!isPlainObject(table)) throw new Error('IM config must be a plain object');
  if (!isPlainObject(options)) throw new Error('IM options must be a plain object');
  if (table.channels !== undefined && !isPlainObject(table.channels)) throw new Error('IM channels must be a plain object');
  if (table.routes !== undefined && !isPlainObject(table.routes)) throw new Error('IM routes must be a plain object');
  const channelSpecs = options.channels === undefined ? [] : options.channels;
  const routeSpecs = options.routes === undefined ? [] : options.routes;
  assertStringSpecs(channelSpecs, 'IM channel specs');
  assertStringSpecs(routeSpecs, 'IM route specs');
  const next: ImConfig = { channels: { ...table.channels }, routes: { ...table.routes } };
  for (const spec of channelSpecs) {
    const [name, value] = splitOnce(spec, '=');
    const [type, ...envs] = value.split(':');
    const fields = envFields(type);
    if (!name.trim() || envs.length !== fields.length) throw new Error(`IM channel must be name=webhook:URL_ENV, name=slack:URL_ENV or name=telegram:TOKEN_ENV:CHAT_ENV: ${name}`);
    if (FORBIDDEN_KEYS.has(name)) throw new Error(`invalid IM channel key: ${name}`);
    next.channels[name] = { type, ...Object.fromEntries(fields.map((field, i) => [field, envs[i]])) };
  }
  for (const spec of routeSpecs) {
    const [subtype, names] = splitOnce(spec, '=');
    if (!subtype.trim() || !names.trim()) throw new Error(`IM route must be subtype=channel[,channel]: ${subtype}`);
    if (FORBIDDEN_KEYS.has(subtype)) throw new Error(`invalid IM route key: ${subtype}`);
    const parsedNames = names.split(',').map((s) => s.trim());
    if (parsedNames.some((n) => !n)) throw new Error(`IM route must be subtype=channel[,channel]: ${subtype}`);
    next.routes[subtype] = parsedNames;
  }
  return validateIm(next);
}

export interface E2eConfig {
  e2e: { command: string | null; timeoutMs: number };
  [key: string]: unknown;
}

export function validateE2e(config: unknown): E2eConfig {
  if (!isPlainObject(config)) throw new Error('e2e config must be a plain object');
  if (!isPlainObject(config.e2e)) throw new Error('e2e must be a plain object');
  const { command, timeoutMs } = config.e2e;
  if (command !== null && (typeof command !== 'string' || !command.trim())) throw new Error('e2e.command must be null or a non-empty string');
  if (!Number.isSafeInteger(timeoutMs) || (timeoutMs as number) <= 0) throw new Error('e2e.timeoutMs must be a positive safe integer');
  return config as E2eConfig;
}

export function e2eTable(table: E2eConfig, options?: { command?: string | null; timeoutMs?: number }): E2eConfig {
  if (!isPlainObject(table)) throw new Error('e2e config must be a plain object');
  if (!isPlainObject(options)) throw new Error('e2e options must be a plain object');
  if (table.e2e !== undefined && !isPlainObject(table.e2e)) throw new Error('e2e must be a plain object');
  const e2e = { ...table.e2e };
  if (options.command !== undefined) e2e.command = options.command;
  if (options.timeoutMs !== undefined) e2e.timeoutMs = options.timeoutMs;
  return validateE2e({ ...table, e2e });
}

// `key=value` specs. List values are comma-separated, the TTL is a number. The merge is the runtime's own tighten-only rule.
// The request is tightened against the current effective value (defaults plus the existing host file), so a loose entry
// is never written wider: a loose key keeps its current value. Returns the host object to write and the entries ignored.
export function tightenAutonomy(
  defaults: AutonomyConfig,
  host: Record<string, unknown>,
  specs: string[],
): { host: Record<string, unknown>; ignored: string[] } {
  if (!isPlainObject(defaults)) throw new Error('autonomy defaults must be a plain object');
  if (!isPlainObject(host)) throw new Error('autonomy host must be a plain object');
  assertStringSpecs(specs, 'autonomy specs');
  const current = mergeAutonomy(defaults, host).autonomy;
  const requested: Record<string, unknown> = Object.create(null);
  for (const spec of specs) {
    if (!spec.includes('=')) throw new Error(`autonomy value must be key=value: ${spec}`);
    const [key, value] = splitOnce(spec, '=');
    if (!key.trim() || FORBIDDEN_KEYS.has(key)) throw new Error(`invalid autonomy key: ${key}`);
    if (!Object.hasOwn(defaults, key)) throw new Error(`unknown autonomy key: ${key}`);
    const defaultValue = defaults[key];
    if (Array.isArray(defaultValue)) {
      requested[key] = value.split(',').map((s) => s.trim()).filter(Boolean);
    } else if (typeof defaultValue === 'number') {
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
  const nextHost: Record<string, unknown> = { ...host };
  for (const key of Object.keys(requested)) {
    nextHost[key] = autonomy[key];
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
  if (!isPlainObject(options)) throw new Error('config check options must be a plain object');
  assertReader(read, 'config check reader');
  const { workspace, runtimeDir = RUNTIME_DIR, autonomyHost } = options;
  assertConfigPath(runtimeDir, 'runtimeDir');
  assertOptionalPath(workspace, 'workspace');
  assertOptionalPath(autonomyHost, 'autonomyHost');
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
    if (existsSync(intake)) checks.push(['runtime/intake-sources.config.json', intake, (p) => readJson(p, undefined, read).then(validateIntake)]);
    if (existsSync(im)) checks.push([`${IN_REPO_DIR}/im-routes.json`, im, (p) => readJson<Partial<ImConfig>>(p, undefined, read).then(validateIm)]);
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
