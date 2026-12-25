import { accessSync, constants, existsSync, statSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { delimiter, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ADAPTERS, createAdapterLauncher, type AgentAdapter, type SessionStore, type SpawnFn, type UsageRecordRow } from './agent-adapter.ts';
import { IN_REPO_DIR, type ProjectPaths } from './project-paths.ts';
import { FAMILY_MODEL, nativeSubagentSpec, type NativeSubagentSpec } from './claude-code-native.ts';
import { ROLE_ALIASES, ROLES, resolveRole, routingFacts, type CanonicalRole, type RoutingConfig, type RoutingFacts } from './routing.ts';
import { recordUsageRow } from './usage-ledger.ts';

export const HARNESS_CONFIG = fileURLToPath(new URL('./harness.config.json', import.meta.url));
/** Deprecated: the workspace-relative candidate table, used only by the legacy read fallback. */
export const CANDIDATES_FILE = join(IN_REPO_DIR, 'harness-candidates.json');

export interface HarnessEntry extends Partial<AgentAdapter> {
  name: string;
  capabilities: {
    subSession: boolean;
    writeFiles: boolean;
    invocation: string;
    modelSelect?: boolean;
  };
  buildArgs: AgentAdapter['buildArgs'];
}

// One harness per agent runtime. Each declares what it can do and how it is invoked; `buildArgs` returns the process
// arguments (or null when nothing is spawned). Existing ADAPTERS args are reused, so pi/codex invocations are unchanged.
// pi: a separate `pi -p` process is a different session from the caller, so subSession is false.
// codex: `codex exec` is likewise a separate process, so subSession is false.
// host-agent: the in-process host. It applies the settings table and spawns nothing, so it is never launched by
// createAdapterLauncher. It is the mainSession (native subagents), never a dispatch target.
// claude-code: the in-process Claude Code main session. Native roles run as its subagents via claude-code-native.ts.
export const HARNESSES: Readonly<Record<string, HarnessEntry>> = Object.freeze({
  pi: Object.freeze({ ...ADAPTERS.pi, capabilities: Object.freeze({ subSession: false, writeFiles: true, invocation: 'bash-wrapped', modelSelect: ADAPTERS.pi.modelSelect }) }),
  codex: Object.freeze({ ...ADAPTERS.codex, capabilities: Object.freeze({ subSession: false, writeFiles: true, invocation: 'exec', modelSelect: ADAPTERS.codex.modelSelect }) }),
  'host-agent': Object.freeze({ name: 'host-agent', capabilities: Object.freeze({ subSession: true, writeFiles: true, invocation: 'in-process' }), buildArgs: () => null }),
  'claude-code': Object.freeze({ name: 'claude-code', capabilities: Object.freeze({ subSession: true, writeFiles: true, invocation: 'in-process' }), buildArgs: () => null }),
});

// Execution modes, set per role in the settings table (runtime/harness.config.json). They are NOT harness ids:
//   native   the role runs as a native subagent of the main session (`mainSession`); it is never launched as a process.
//   dispatch the role is launched as a process on the named harness and model, and nothing else.
// The main session and dispatch targets are distinct: `mainSession` names the in-process harness that runs native roles.
export const MODES = Object.freeze(['native', 'dispatch'] as const);

// Standing model family per canonical role: design/planning (chief, researcher) and execution (the rest). Labels only:
// docs/17-model-routing.md binds each label to a concrete model family. The settings table declares each role's family
// in `families`; a role on another family needs an explicit `override` reason there.
export const FAMILIES = Object.freeze(['design', 'execution'] as const);
// Role-class family check (#710), on top of the #567 map. A row's family is a concrete name; codex dispatch rows are `codex`.
export const ROLE_CLASS: Readonly<Record<CanonicalRole, 'design' | 'execution'>> = Object.freeze({
  chief: 'design',
  researcher: 'design',
  developer: 'execution',
  fixer: 'execution',
  reviewer: 'execution',
  verifier: 'execution',
  security: 'execution',
});
export const ROLE_FAMILY = ROLE_CLASS;
export const ALLOWED_FAMILIES: Readonly<Record<'design' | 'execution', readonly string[]>> = Object.freeze({
  design: Object.freeze(['opus', 'sonnet']),
  execution: Object.freeze(['haiku', 'codex']),
});
const FAMILY_NAMES = Object.values(ALLOWED_FAMILIES).flat();

export interface RoleModeRow {
  mode: 'native' | 'dispatch';
  harness?: string;
  model?: string;
  family?: string;
  familyOverride?: string;
}

export interface FamilyEntry {
  family: 'design' | 'execution';
  override?: string;
}

export interface HarnessConfig {
  version: number;
  defaultMode: 'native';
  mainSession: string;
  implementerRole: string;
  roles: Record<string, RoleModeRow>;
  families: Record<CanonicalRole, FamilyEntry>;
  deny?: string[];
  fallbackChain?: Record<string, CandidateEntry[]>;
  [key: string]: unknown;
}

export interface CandidateEntry {
  harness: string;
  model: string;
}

export interface CandidatesTable {
  version?: number;
  roles: Record<string, CandidateEntry[]>;
  fallbackChain?: Record<string, CandidateEntry[]>;
}

/** Format untrusted values, including Symbol and null-prototype objects, without throwing. */
function describe(value: unknown): string {
  try {
    if (typeof value === 'string') return value.replaceAll('\0', '\\0');
    if (typeof value === 'symbol') return Symbol.prototype.toString.call(value);
    if (value === null) return 'null';
    if (value === undefined) return 'undefined';
    if (typeof value === 'number') {
      if (Number.isNaN(value)) return 'NaN';
      if (value === Infinity) return 'Infinity';
      if (value === -Infinity) return '-Infinity';
      return String(value);
    }
    if (typeof value === 'boolean' || typeof value === 'bigint') return String(value);
    if (typeof value === 'function') return '[function]';
    return Object.prototype.toString.call(value);
  } catch {
    return 'unknown';
  }
}

function thrownMessage(err: unknown): string {
  try {
    if (typeof err === 'string') return err;
    if (typeof err === 'symbol') return Symbol.prototype.toString.call(err);
    if (typeof err === 'number' || typeof err === 'boolean' || typeof err === 'bigint' || typeof err === 'undefined') return String(err);
    if (err === null) return 'null';
    let isErr = false;
    try { isErr = err instanceof Error; } catch { isErr = false; }
    if (isErr) {
      const message = (err as Error).message;
      return typeof message === 'string' && message.length > 0 ? message : 'Error';
    }
    return Object.prototype.toString.call(err);
  } catch {
    return 'unknown error';
  }
}

function isTypeOrRange(err: unknown): boolean {
  try { return err instanceof TypeError || err instanceof RangeError; } catch { return false; }
}

/** Non-null objects, including null-prototype dictionaries. Arrays and functions are not records. */
function isDataRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isEnvObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value) || ArrayBuffer.isView(value)) return false;
  if (value instanceof Map || value instanceof Set || value instanceof Date || value instanceof RegExp) return false;
  return true;
}

function readOwn(record: object, key: string): unknown {
  try {
    if (!Object.hasOwn(record, key)) return undefined;
    return (record as Record<string, unknown>)[key];
  } catch (err) {
    throw new Error(`cannot read "${key}" (${thrownMessage(err)})`);
  }
}

function ownKeys(record: object, label: string): string[] {
  try { return Object.keys(record); } catch (err) {
    throw new Error(`${label} is malformed (${thrownMessage(err)})`);
  }
}

function ownEntries(record: object, label: string): [string, unknown][] {
  try { return Object.entries(record); } catch (err) {
    throw new Error(`${label} is malformed (${thrownMessage(err)})`);
  }
}

/** Enumerable own values only. Getters are read through `readOwn` so a throwing getter is a descriptive Error, not a TypeError from object spread. */
function copyOwn(record: object, label: string): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const key of ownKeys(record, label)) {
    Object.defineProperty(out, key, { value: readOwn(record, key), enumerable: true, writable: true, configurable: true });
  }
  return out;
}

const nonEmpty = (value: unknown): value is string => typeof value === 'string' && value.trim().length > 0 && !value.includes('\0');
function fail(message: string): never { throw new Error(`harness config: ${message}`); }

function assertRoleName(role: unknown): string {
  if (typeof role !== 'string' || role.trim() === '' || role.includes('\0')) {
    throw new Error(`role must be a non-blank string without NUL (${describe(role)})`);
  }
  return role;
}

function assertData(value: unknown, label: string): Record<string, unknown> {
  if (!isDataRecord(value)) throw new Error(`${label} must be an object (${describe(value)})`);
  return value;
}

function pathField(paths: unknown, key: string): string {
  const record = assertData(paths, 'paths');
  const value = readOwn(record, key);
  if (typeof value !== 'string' || value.trim() === '' || value.includes('\0')) {
    throw new Error(`paths.${key} must be a non-blank string without NUL (${describe(value)})`);
  }
  return value;
}

function pathExists(file: string): boolean {
  try { return existsSync(file); } catch (err) {
    if (isTypeOrRange(err)) throw new Error(`cannot inspect path (${thrownMessage(err)})`);
    throw err;
  }
}

function assertText(value: unknown, label: string): string {
  if (typeof value !== 'string' || value.trim() === '' || value.includes('\0')) {
    throw new Error(`${label} must be a non-blank string without NUL (${describe(value)})`);
  }
  return value;
}

function harnessOf(name: unknown): HarnessEntry | undefined {
  return typeof name === 'string' && name.trim() !== '' && !name.includes('\0') && Object.hasOwn(HARNESSES, name) ? HARNESSES[name] : undefined;
}

function validateRow(role: string, rawRow: unknown, mainSession: string): RoleModeRow {
  if (!isDataRecord(rawRow)) fail(`role "${role}" must be an object`);
  const familyValue = readOwn(rawRow, 'family');
  if (familyValue !== undefined && (typeof familyValue !== 'string' || !FAMILY_NAMES.includes(familyValue))) {
    fail(`role "${role}" has unknown family "${describe(familyValue)}"; use ${FAMILY_NAMES.join(', ')}`);
  }
  const familyOverride = readOwn(rawRow, 'familyOverride');
  if (familyOverride !== undefined && !nonEmpty(familyOverride)) fail(`role "${role}" familyOverride must be a non-empty reason`);
  const family: { family?: string; familyOverride?: string } = {
    ...(typeof familyValue === 'string' ? { family: familyValue } : {}),
    ...(nonEmpty(familyOverride) ? { familyOverride } : {}),
  };
  const mode = readOwn(rawRow, 'mode');
  const harnessValue = readOwn(rawRow, 'harness');
  const modelValue = readOwn(rawRow, 'model');
  if (mode === 'native') {
    // Under a Claude Code main session a native row may set the subagent's model family; it never names a harness.
    const override = mainSession === 'claude-code' && modelValue !== undefined;
    if (harnessValue !== undefined || (modelValue !== undefined && !override)) fail(`role "${role}" is native and must not name a harness or model`);
    if (override && !nonEmpty(modelValue)) fail(`role "${role}" native model must be a non-empty model family`);
    return override ? { mode: 'native', model: modelValue as string, ...family } : { mode: 'native', ...family };
  }
  if (mode !== 'dispatch') fail(`role "${role}" has unknown mode "${describe(mode)}"; use ${MODES.join(' or ')}`);
  if (!nonEmpty(harnessValue)) fail(`role "${role}" dispatch requires a non-empty harness`);
  if (!Object.hasOwn(HARNESSES, harnessValue)) fail(`unknown harness: ${harnessValue}`);
  const harness = HARNESSES[harnessValue];
  if (harness.capabilities.invocation === 'in-process') fail(`role "${role}" cannot dispatch to the in-process ${harnessValue}; use mode native`);
  if (!nonEmpty(modelValue)) fail(`role "${role}" dispatch requires a non-empty model`);
  if (harnessValue === 'codex' && familyValue !== undefined && familyValue !== 'codex') {
    fail(`role "${role}" codex dispatch family must be "codex", not "${describe(familyValue)}"`);
  }
  if (harnessValue !== 'codex' && familyValue === undefined) fail(`role "${role}" dispatch to "${harnessValue}" requires a family`);
  return {
    mode: 'dispatch',
    harness: harnessValue,
    model: modelValue,
    ...family,
    ...(harnessValue === 'codex' ? { family: 'codex' } : {}),
  };
}

// A role's effective family and its reason: the row's family, else the #567 map's label bound to its concrete family.
function effectiveFamily(role: CanonicalRole, row: RoleModeRow | undefined, families: Record<CanonicalRole, FamilyEntry>): { family: string; reason?: string } {
  if (row !== undefined && !isDataRecord(row)) fail(`role "${role}" must be an object`);
  const familyValue = row ? readOwn(row, 'family') : undefined;
  if (row && familyValue !== undefined) {
    if (typeof familyValue !== 'string' || familyValue.trim() === '' || familyValue.includes('\0')) fail(`role "${role}" has invalid family "${describe(familyValue)}"`);
    const reason = readOwn(row, 'familyOverride');
    if (reason !== undefined && !nonEmpty(reason)) fail(`role "${role}" familyOverride must be a non-empty reason`);
    return { family: familyValue, ...(nonEmpty(reason) ? { reason } : {}) };
  }
  if (!isDataRecord(families)) fail(`families missing role "${role}"`);
  const entry = readOwn(families, role);
  if (entry === undefined) fail(`families missing role "${role}"`);
  if (!isDataRecord(entry)) fail(`family for role "${role}" must be an object`);
  const label = readOwn(entry, 'family');
  if (typeof label !== 'string' || !Object.hasOwn(FAMILY_MODEL, label)) fail(`role "${role}" has unknown family "${describe(label)}"`);
  const mapped = FAMILY_MODEL[label];
  if (typeof mapped !== 'string' || mapped.trim() === '') fail(`role "${role}" has unknown family "${describe(label)}"`);
  const reason = readOwn(entry, 'override');
  if (reason !== undefined && !nonEmpty(reason)) fail(`role "${role}" family override must be a non-empty reason`);
  return { family: mapped, ...(nonEmpty(reason) ? { reason } : {}) };
}

function validateFamilies(families: unknown = {}): Record<CanonicalRole, FamilyEntry> {
  if (families === undefined) families = {};
  if (!isDataRecord(families)) fail('families must be an object');
  const canonical: Record<string, FamilyEntry> = {};
  for (const [name, rawEntry] of ownEntries(families, 'families')) {
    if (name.includes('\0') || !Object.hasOwn(ROLE_ALIASES, name)) fail(`unknown role "${describe(name)}" in families`);
    const role = ROLE_ALIASES[name];
    if (Object.hasOwn(canonical, role)) fail(`families has more than one key for role "${role}"`);
    if (!isDataRecord(rawEntry)) fail(`family for role "${role}" must be an object`);
    const family = readOwn(rawEntry, 'family');
    if (typeof family !== 'string' || !(FAMILIES as readonly string[]).includes(family)) fail(`role "${role}" has unknown family "${describe(family)}"`);
    const override = readOwn(rawEntry, 'override');
    if (override !== undefined && typeof override !== 'string') fail(`role "${role}" family override must be a non-empty reason`);
    if (typeof override === 'string' && override.includes('\0')) fail(`role "${role}" family override must be a non-empty reason`);
    if (family !== ROLE_FAMILY[role] && !nonEmpty(override)) {
      fail(`role "${role}" would start on family "${family}" but its family is "${ROLE_FAMILY[role]}"; an explicit override with a reason is required`);
    }
    if (override !== undefined && !nonEmpty(override)) fail(`role "${role}" family override must be a non-empty reason`);
    canonical[role] = nonEmpty(override)
      ? { family: family as FamilyEntry['family'], override }
      : { family: family as FamilyEntry['family'] };
  }
  for (const role of ROLES) canonical[role] ??= { family: ROLE_FAMILY[role] };
  return canonical as Record<CanonicalRole, FamilyEntry>;
}

/**
 * Validates the settings table (version 1), canonicalizes legacy role keys, and returns the table.
 * Fails closed on anything it does not declare: an unknown role or mode, a dispatch row without a known harness and
 * model, a native row that names a harness or model, and a mainSession without native subagent capability.
 */
export function validateModes(config: unknown): HarnessConfig {
  if (!isDataRecord(config)) fail('must be an object');
  if (readOwn(config, 'version') !== 1) fail('version must be 1');
  if (readOwn(config, 'defaultMode') !== 'native') fail('defaultMode must be "native"; a dispatch default would need a harness and model for every role');
  const mainSession = readOwn(config, 'mainSession');
  const main = harnessOf(mainSession);
  if (!main) fail(`mainSession must name a known harness, not "${describe(mainSession)}"`);
  if (main.capabilities.subSession !== true) fail(`mainSession "${mainSession}" has no native subagent capability (subSession: true)`);
  const rolesValue = readOwn(config, 'roles');
  const roles = rolesValue === undefined ? {} : rolesValue;
  if (!isDataRecord(roles)) fail('roles must be an object');
  const familiesValue = readOwn(config, 'families');
  const families = validateFamilies(familiesValue === undefined ? {} : familiesValue);
  const canonical: Record<string, RoleModeRow> = {};
  for (const [name, row] of ownEntries(roles, 'roles')) {
    if (name.includes('\0') || !Object.hasOwn(ROLE_ALIASES, name)) fail(`unknown role "${describe(name)}"`);
    const role = ROLE_ALIASES[name];
    if (Object.hasOwn(canonical, role)) fail(`has more than one key for role "${role}"`);
    canonical[role] = validateRow(role, row, mainSession as string);
  }
  for (const role of ROLES) {
    const row = Object.hasOwn(canonical, role) ? canonical[role] : undefined;
    const { family, reason } = effectiveFamily(role, row, families);
    if (!ALLOWED_FAMILIES[ROLE_CLASS[role]].includes(family) && !nonEmpty(reason)) fail(`role "${role}" (${ROLE_CLASS[role]}) cannot run on family "${family}" without familyOverride`);
  }
  const implementerValue = readOwn(config, 'implementerRole');
  let implementerRole: string | undefined;
  if (implementerValue !== undefined) {
    if (typeof implementerValue !== 'string' || implementerValue.trim() === '' || implementerValue.includes('\0') || !Object.hasOwn(ROLE_ALIASES, implementerValue)) {
      fail(`implementerRole must name a known role, not "${describe(implementerValue)}"`);
    }
    implementerRole = ROLE_ALIASES[implementerValue];
  }
  return {
    ...copyOwn(config, 'config'),
    roles: canonical,
    families,
    ...(implementerRole !== undefined ? { implementerRole } : {}),
  } as HarnessConfig;
}

/** The roles whose effective family is outside their class's allowed families, with the family in effect (each has a reason). */
export function familyOverridesOf(config: HarnessConfig): Array<{ role: CanonicalRole; family: string }> {
  if (!isDataRecord(config)) fail('must be an object');
  const roles = readOwn(config, 'roles');
  const families = readOwn(config, 'families');
  if (!isDataRecord(roles)) fail('roles must be an object');
  if (!isDataRecord(families)) fail('families must be an object');
  return ROLES.flatMap((role) => {
    const row = readOwn(roles, role);
    if (row !== undefined && !isDataRecord(row)) fail(`role "${role}" must be an object`);
    const { family } = effectiveFamily(role, row as RoleModeRow | undefined, families as Record<CanonicalRole, FamilyEntry>);
    return ALLOWED_FAMILIES[ROLE_CLASS[role]].includes(family) ? [] : [{ role, family }];
  });
}

export function selectHarness(name: string): HarnessEntry {
  if (typeof name !== 'string' || name.trim() === '' || name.includes('\0')) {
    throw new Error(`unknown harness: name must be a non-blank string without NUL (${describe(name)})`);
  }
  if (!Object.hasOwn(HARNESSES, name)) throw new Error(`unknown harness: ${name}`);
  return HARNESSES[name];
}

/**
 * The settings table in effect: the project overlay, then the global table, then the shipped one. An in-repo
 * `<repo>/<IN_REPO_DIR>/harness.json` is never read (see `inRepoHarnessIgnored`).
 */
export async function resolveHarnessConfigFile(paths: Pick<ProjectPaths, 'projectConfigDir' | 'configRoot'>): Promise<{ file: string; table: 'overlay' | 'global' | 'shipped' }> {
  const projectConfigDir = pathField(paths, 'projectConfigDir');
  const configRoot = pathField(paths, 'configRoot');
  const overlay = join(projectConfigDir, 'harness.json');
  if (pathExists(overlay)) return { file: overlay, table: 'overlay' };
  const global = join(configRoot, 'harness.json');
  if (pathExists(global)) return { file: global, table: 'global' };
  return { file: HARNESS_CONFIG, table: 'shipped' };
}

/** True when an in-repo `<repo>/<IN_REPO_DIR>/harness.json` exists, so doctor can warn that it is ignored. */
export function inRepoHarnessIgnored(paths: Pick<ProjectPaths, 'inRepoDir'>): boolean {
  return pathExists(join(pathField(paths, 'inRepoDir'), 'harness.json'));
}

/**
 * Reads and validates the settings table. With no `file` and `paths`, the table chosen by `resolveHarnessConfigFile`
 * is loaded. A missing or malformed file fails closed, naming the file.
 */
export async function loadHarnessConfig(
  file?: string,
  read: (path: string, enc: 'utf8') => Promise<string> = readFile,
  paths?: Pick<ProjectPaths, 'projectConfigDir' | 'configRoot'>,
): Promise<HarnessConfig> {
  if (typeof read !== 'function') throw new Error(`read must be a function (${describe(read)})`);
  let target: string;
  if (file === undefined) {
    target = paths ? (await resolveHarnessConfigFile(paths)).file : HARNESS_CONFIG;
  } else if (typeof file !== 'string' || file.trim() === '' || file.includes('\0')) {
    throw new Error(`harness config file must be a non-blank string without NUL (${describe(file)})`);
  } else {
    target = file;
  }
  let text: unknown;
  try { text = await read(target, 'utf8'); } catch (err: unknown) {
    throw new Error(`harness config ${target} cannot be loaded (missing or malformed JSON): ${thrownMessage(err)}`);
  }
  if (typeof text !== 'string') {
    throw new Error(`harness config ${target} cannot be loaded (missing or malformed JSON): read did not return a string (${describe(text)})`);
  }
  let config: unknown;
  try { config = JSON.parse(text); } catch (err: unknown) {
    throw new Error(`harness config ${target} cannot be loaded (missing or malformed JSON): ${thrownMessage(err)}`);
  }
  return validateModes(config);
}

/** A role's resolved row: `{ mode: 'native' }`, or `{ mode: 'dispatch', harness, model }`. Omitted roles take defaultMode. */
export function roleMode(config: HarnessConfig, role: string): RoleModeRow {
  const cfg = assertData(config, 'config');
  const roleName = assertRoleName(role);
  const roles = readOwn(cfg, 'roles');
  if (!isDataRecord(roles)) throw new Error('config.roles must be an object');
  if (Object.hasOwn(roles, roleName)) {
    const row = readOwn(roles, roleName);
    if (!isDataRecord(row)) throw new Error(`role "${roleName}" must be an object`);
    const mode = readOwn(row, 'mode');
    if (mode !== 'native' && mode !== 'dispatch') throw new Error(`role "${roleName}" has unknown mode "${describe(mode)}"`);
    const harness = readOwn(row, 'harness');
    const model = readOwn(row, 'model');
    const family = readOwn(row, 'family');
    const familyOverride = readOwn(row, 'familyOverride');
    return {
      mode,
      ...(harness !== undefined ? { harness: harness as string } : {}),
      ...(model !== undefined ? { model: model as string } : {}),
      ...(family !== undefined ? { family: family as string } : {}),
      ...(familyOverride !== undefined ? { familyOverride: familyOverride as string } : {}),
    };
  }
  const defaultMode = readOwn(cfg, 'defaultMode');
  if (defaultMode !== 'native' && defaultMode !== 'dispatch') {
    throw new Error(`defaultMode must be "native" or "dispatch" (${describe(defaultMode)})`);
  }
  return { mode: defaultMode };
}

/** A role's family entry: `{ family }`, plus `override` (a reason) when the table sets one. Aliases resolve to the target role. */
export function roleFamily(config: HarnessConfig, role: string): FamilyEntry {
  const cfg = assertData(config, 'config');
  const roleName = assertRoleName(role);
  const canonical = resolveRole(roleName);
  const families = readOwn(cfg, 'families');
  if (!isDataRecord(families)) throw new Error('config.families must be an object');
  const entry = readOwn(families, canonical);
  if (entry === undefined) throw new Error(`families missing role "${canonical}"`);
  if (!isDataRecord(entry)) throw new Error(`family for role "${canonical}" must be an object`);
  const family = readOwn(entry, 'family');
  if (typeof family !== 'string' || family.trim() === '' || family.includes('\0')) {
    throw new Error(`family for role "${canonical}" must be a non-blank string without NUL (${describe(family)})`);
  }
  const override = readOwn(entry, 'override');
  return {
    family,
    ...(override !== undefined ? { override: override as string } : {}),
  } as FamilyEntry;
}

const executableFile = (candidate: string): boolean => {
  if (typeof candidate !== 'string' || candidate.length === 0 || candidate.includes('\0')) return false;
  try {
    if (!statSync(candidate).isFile()) return false;
    accessSync(candidate, constants.X_OK);
    return true;
  } catch {
    return false;
  }
};

// A command given as a path is checked as a file; a bare name is looked up on PATH. Callers must already reject blank,
// NUL, and non-string commands and PATH values so this never reaches the filesystem with them.
const installed = (command: string, pathValue: string): boolean => {
  if (!nonEmpty(command) || command.includes('\0') || pathValue.includes('\0')) return false;
  return command.includes('/')
    ? executableFile(command)
    : pathValue.split(delimiter).some((dir) => dir.trim() !== '' && executableFile(join(dir, command)));
};

function pathEnv(env: unknown): string {
  if (!isEnvObject(env)) throw new Error(`env must be an object (${describe(env)})`);
  const value = readOwn(env, 'PATH');
  if (value == null || value === '') return '';
  if (typeof value !== 'string' || value.includes('\0')) {
    throw new Error(`env.PATH must be a string without NUL (${describe(value)})`);
  }
  return value.trim() === '' ? '' : value;
}

function launchCommand(command: unknown, role: string, harnessName: string): string {
  if (typeof command !== 'string' || command.includes('\0')) {
    throw new Error(`command must be a string without NUL (${describe(command)})`);
  }
  if (command.trim() === '') {
    throw new Error(`dispatch harness "${harnessName}" for role "${role}" is not installed (${describe(command)} not found)`);
  }
  return command;
}

/**
 * The only launch gate. A dispatch role may be launched only on the harness and model its row names. `attempt` is what
 * the caller would launch with; any field it sets must equal the row. `command` is an explicit executable (a path or
 * name), default the row's harness. Returns the adapter, model and command to launch.
 */
export function dispatchTarget(
  config: HarnessConfig,
  role: string,
  attempt: { harness?: string; model?: string } = {},
  options: { env?: NodeJS.ProcessEnv; command?: string } = {},
): { adapter: HarnessEntry; model: string; command: string; family?: string } {
  const roleName = assertRoleName(role);
  const attemptRecord = assertData(attempt, 'attempt');
  const optionRecord = assertData(options, 'options');
  const row = roleMode(config, roleName);
  if (row.mode !== 'dispatch') throw new Error(`role "${roleName}" is native: it runs as a native subagent of the main session and is never launched as a process`);
  const rowHarness = readOwn(row, 'harness');
  const rowModel = readOwn(row, 'model');
  const adapter = harnessOf(rowHarness);
  if (!adapter) throw new Error(`unknown harness: ${describe(rowHarness)}`);
  if (adapter.capabilities.modelSelect !== true) throw new Error(`harness "${adapter.name}" for role "${roleName}" cannot select a model`);
  if (typeof rowModel !== 'string' || rowModel.trim() === '' || rowModel.includes('\0')) {
    throw new Error(`role "${roleName}" dispatch model must be a non-blank string without NUL (${describe(rowModel)})`);
  }
  const harness = readOwn(attemptRecord, 'harness');
  if (harness !== undefined) {
    if (typeof harness !== 'string' || harness.trim() === '' || harness.includes('\0')) {
      throw new Error(`launch harness must be a non-blank string without NUL (${describe(harness)})`);
    }
    if (harness !== rowHarness) throw new Error(`role "${roleName}" is dispatched to harness "${rowHarness}"; refusing a launch on "${harness}"`);
  }
  const model = readOwn(attemptRecord, 'model');
  if (model !== undefined) {
    if (typeof model !== 'string' || model.trim() === '' || model.includes('\0')) {
      throw new Error(`launch model must be a non-blank string without NUL (${describe(model)})`);
    }
    if (model !== rowModel) throw new Error(`role "${roleName}" is dispatched to model "${rowModel}"; refusing a launch on "${model}"`);
  }
  const commandValue = readOwn(optionRecord, 'command');
  const exe = commandValue === undefined ? launchCommand(rowHarness, roleName, adapter.name) : launchCommand(commandValue, roleName, adapter.name);
  const envValue = readOwn(optionRecord, 'env');
  const pathValue = pathEnv(envValue === undefined ? process.env : envValue);
  if (!installed(exe, pathValue)) throw new Error(`dispatch harness "${adapter.name}" for role "${roleName}" is not installed (${exe} not found)`);
  const family = readOwn(row, 'family');
  return {
    adapter,
    model: rowModel,
    command: exe,
    ...(typeof family === 'string' && family.trim() !== '' && !family.includes('\0') ? { family } : {}),
  };
}

/** The native path: a native role runs on the main session's harness. A dispatch role never takes it. */
export function nativeTarget(config: HarnessConfig, role: string, model: string): { harness: string; model: string } {
  const cfg = assertData(config, 'config');
  const roleName = assertRoleName(role);
  const modelName = assertText(model, 'model');
  if (roleMode(config, roleName).mode !== 'native') throw new Error(`role "${roleName}" is dispatch: it is launched as a process, not run as a native subagent`);
  const main = readOwn(cfg, 'mainSession');
  if (typeof main !== 'string' || main.trim() === '' || main.includes('\0')) {
    throw new Error(`mainSession must be a non-blank string without NUL (${describe(main)})`);
  }
  return { harness: main, model: modelName };
}

/**
 * Native launch for a Claude Code main session: returns the subagent spec `{ role, model, prompt }`, spawns nothing.
 * Fails closed unless the main session is claude-code and the host reports native subagent capability (`capability`).
 */
export function nativeLaunch(input: {
  config: HarnessConfig;
  role: string;
  prompt: string;
  capability?: { nativeSubagents?: boolean } | null;
}): NativeSubagentSpec {
  const options = assertData(input, 'native launch options');
  const config = readOwn(options, 'config');
  const role = assertRoleName(readOwn(options, 'role'));
  const prompt = readOwn(options, 'prompt');
  const capability = readOwn(options, 'capability');
  if (!isDataRecord(config)) throw new Error(`config must be an object (${describe(config)})`);
  const main = readOwn(config, 'mainSession');
  if (main !== 'claude-code') throw new Error(`native role "${role}": main session "${describe(main)}" has no native subagent adapter`);
  if (capability != null && !isDataRecord(capability)) throw new Error(`capability must be an object (${describe(capability)})`);
  if (typeof prompt !== 'string' || prompt.includes('\0')) throw new Error(`prompt must be a string without NUL (${describe(prompt)})`);
  const family = readOwn(roleFamily(config as HarnessConfig, role), 'family');
  if (typeof family !== 'string' || family.trim() === '' || family.includes('\0')) {
    throw new Error(`family for role "${role}" must be a non-blank string without NUL (${describe(family)})`);
  }
  const resolved = roleMode(config as HarnessConfig, role);
  const mode = readOwn(resolved, 'mode');
  const model = readOwn(resolved, 'model');
  // Pass a fresh row so nativeSubagentSpec cannot read model (or mode) off the prototype chain.
  const specRow: { mode: string; model?: string } = {
    mode: typeof mode === 'string' ? mode : '',
    ...(model !== undefined ? { model: model as string } : {}),
  };
  const nativeSubagents = capability != null && readOwn(capability, 'nativeSubagents') === true;
  return nativeSubagentSpec({
    role,
    row: specRow,
    family,
    prompt,
    capability: capability == null ? capability : { nativeSubagents },
  });
}

/** Launcher for the implementer role: its dispatch target and the model it is launched on. Usage goes to `workRoot` when given. */
export function implementerLaunch(input: {
  config: HarnessConfig;
  facts: RoutingFacts;
  command?: string;
  spawnFn?: SpawnFn;
  env?: NodeJS.ProcessEnv;
  workRoot?: string;
  sessionStore?: SessionStore;
}) {
  const options = assertData(input, 'implementer launch options');
  const config = readOwn(options, 'config');
  const facts = readOwn(options, 'facts');
  const command = readOwn(options, 'command');
  const spawnFn = readOwn(options, 'spawnFn');
  const env = readOwn(options, 'env');
  const workRoot = readOwn(options, 'workRoot');
  const sessionStore = readOwn(options, 'sessionStore');
  if (!isDataRecord(config)) throw new Error(`config must be an object (${describe(config)})`);
  const roleValue = readOwn(config, 'implementerRole');
  if (typeof roleValue !== 'string' || roleValue.trim() === '' || roleValue.includes('\0') || !Object.hasOwn(ROLE_ALIASES, roleValue)) {
    throw new Error(`implementerRole must name a known role, not "${describe(roleValue)}"`);
  }
  const role = ROLE_ALIASES[roleValue];
  if (!isDataRecord(facts)) throw new Error(`facts must be an object (${describe(facts)})`);
  const factRoles = readOwn(facts, 'roles');
  if (!isDataRecord(factRoles)) throw new Error('facts.roles must be an object');
  const factEntry = readOwn(factRoles, role);
  if (factEntry === undefined) throw new Error(`facts.roles missing role "${role}"`);
  if (!isDataRecord(factEntry)) throw new Error(`facts.roles.${role} must be an object`);
  const model = readOwn(factEntry, 'model');
  if (!nonEmpty(model)) throw new Error(`facts.roles.${role}.model must be a non-blank string without NUL (${describe(model)})`);
  if (workRoot !== undefined && !nonEmpty(workRoot)) throw new Error(`workRoot must be a non-blank string without NUL (${describe(workRoot)})`);
  if (spawnFn !== undefined && typeof spawnFn !== 'function') throw new Error(`spawnFn must be a function (${describe(spawnFn)})`);
  if (env !== undefined && !isEnvObject(env)) throw new Error(`env must be an object (${describe(env)})`);
  const target = dispatchTarget(
    config as HarnessConfig,
    role,
    { model },
    {
      ...(env !== undefined ? { env: env as NodeJS.ProcessEnv } : {}),
      ...(command !== undefined ? { command: command as string } : {}),
    },
  );
  const recordUsage = workRoot !== undefined ? (row: UsageRecordRow) => recordUsageRow(workRoot, row as never) : undefined;
  const launch = createAdapterLauncher({
    adapter: target.adapter,
    command: target.command,
    ...(env !== undefined ? { env: env as NodeJS.ProcessEnv } : {}),
    ...(typeof spawnFn === 'function' ? { spawnFn: spawnFn as SpawnFn } : {}),
    recordUsage,
    ...(sessionStore !== undefined ? { sessionStore: sessionStore as SessionStore } : {}),
  });
  return { launch, model: target.model };
}

function authorizedModels(routing: unknown): Set<string> {
  if (!isDataRecord(routing)) throw new Error(`routing must be an object (${describe(routing)})`);
  const windows = readOwn(routing, 'windows');
  if (!Array.isArray(windows)) throw new Error(`routing.windows must be an array (${describe(windows)})`);
  const models = new Set<string>();
  for (const window of windows) {
    if (!isDataRecord(window)) throw new Error(`routing window must be an object (${describe(window)})`);
    const roles = readOwn(window, 'roles');
    if (!isDataRecord(roles)) throw new Error('routing window roles must be an object');
    for (const role of ROLES) {
      const entry = readOwn(roles, role);
      if (!isDataRecord(entry)) continue;
      const model = readOwn(entry, 'model');
      if (typeof model === 'string' && model.trim() !== '' && !model.includes('\0')) models.add(model);
    }
  }
  return models;
}

function routingFactsOf(routing: unknown, now: unknown): RoutingFacts {
  if (!isDataRecord(routing)) throw new Error(`routing must be an object (${describe(routing)})`);
  if (!Array.isArray(readOwn(routing, 'windows'))) throw new Error(`routing.windows must be an array (${describe(readOwn(routing, 'windows'))})`);
  try {
    return routingFacts(routing as unknown as RoutingConfig, now as number | string | Date);
  } catch (err) {
    if (isTypeOrRange(err)) throw new Error(`routing facts cannot be resolved: ${thrownMessage(err)}`);
    throw err;
  }
}

function hostAgentModel(roles: object): string | undefined {
  for (const role of ROLES) {
    const entry = readOwn(roles, role);
    if (!isDataRecord(entry)) continue;
    if (readOwn(entry, 'harness') !== 'host-agent') continue;
    const model = readOwn(entry, 'model');
    if (!nonEmpty(model)) throw new Error(`routing host-agent model must be a non-blank string without NUL (${describe(model)})`);
    return model;
  }
  return undefined;
}

/** Ordered candidates per role: the role's dispatch target or main-session target, then the host agent's routed model last. */
export function buildCandidates(input: {
  config: HarnessConfig;
  routing: RoutingConfig;
  now: number | string | Date;
}): Record<string, CandidateEntry[]> {
  const raw = assertData(input, 'buildCandidates options');
  const config = readOwn(raw, 'config');
  const routing = readOwn(raw, 'routing');
  const now = readOwn(raw, 'now');
  if (!isDataRecord(config)) throw new Error(`config must be an object (${describe(config)})`);
  const facts = routingFactsOf(routing, now);
  const roleFacts = isDataRecord(facts) ? readOwn(facts, 'roles') : undefined;
  if (!isDataRecord(roleFacts)) throw new Error('routing facts require roles');
  const hostModel = hostAgentModel(roleFacts);
  return Object.fromEntries(ROLES.map((role) => {
    const row = roleMode(config as HarnessConfig, role);
    const mode = readOwn(row, 'mode');
    let first: CandidateEntry;
    if (mode === 'dispatch') {
      const harness = readOwn(row, 'harness');
      const model = readOwn(row, 'model');
      if (!nonEmpty(harness)) throw new Error(`role "${role}" dispatch harness must be a non-blank string without NUL (${describe(harness)})`);
      if (!nonEmpty(model)) throw new Error(`role "${role}" dispatch model must be a non-blank string without NUL (${describe(model)})`);
      first = { harness, model };
    } else {
      const entry = readOwn(roleFacts, role);
      if (!isDataRecord(entry)) throw new Error(`routing facts missing role "${role}"`);
      const model = readOwn(entry, 'model');
      if (!nonEmpty(model)) throw new Error(`routing facts role "${role}" model must be a non-blank string without NUL (${describe(model)})`);
      first = nativeTarget(config as HarnessConfig, role, model);
    }
    const list = [first];
    if (hostModel && (list.at(-1)!.harness !== 'host-agent' || list.at(-1)!.model !== hostModel)) {
      list.push({ harness: 'host-agent', model: hostModel });
    }
    return [role, list];
  }));
}

function assertDeny(deny: unknown): string[] {
  if (!Array.isArray(deny)) throw new Error(`deny must be an array (${describe(deny)})`);
  for (const item of deny) {
    if (typeof item !== 'string' || item.includes('\0')) throw new Error(`deny entries must be strings without NUL (${describe(item)})`);
  }
  return deny;
}

function candidateModel(entry: unknown, where: string): string {
  if (!isDataRecord(entry)) throw new Error(`${where} must be objects`);
  const model = readOwn(entry, 'model');
  if (typeof model !== 'string') throw new Error(`${where} must have a string model`);
  if (model.trim() === '' || model.includes('\0')) throw new Error(`${where} model must be a non-blank string without NUL`);
  return model;
}

/** Drop denied models from every role. A role left with no candidates is an error. */
export function applyDeny(candidates: Record<string, CandidateEntry[]>, deny: string[]): Record<string, CandidateEntry[]> {
  if (!isDataRecord(candidates)) throw new Error(`candidates must be an object (${describe(candidates)})`);
  const denied = assertDeny(deny);
  return Object.fromEntries(ownEntries(candidates, 'candidates').map(([role, list]) => {
    if (!Array.isArray(list)) throw new Error(`candidates for role "${role}" must be an array`);
    const kept = list.filter((entry) => !denied.includes(candidateModel(entry, `candidates for role "${role}"`)));
    if (!kept.length) throw new Error(`candidates for role "${role}" have no entries left after the deny list`);
    return [role, kept];
  }));
}

/** Load-time check: every role has a non-empty list of known, authorized, non-denied candidates, and so does each fallback chain. */
export function validateCandidates(
  table: CandidatesTable,
  options: { routing: RoutingConfig; deny?: string[] },
): CandidatesTable {
  if (!isDataRecord(table)) throw new Error('candidates table must be an object');
  const roles = readOwn(table, 'roles');
  if (!isDataRecord(roles)) throw new Error('candidates roles must be an object');
  const fallbackChain = readOwn(table, 'fallbackChain');
  if (fallbackChain !== undefined && !isDataRecord(fallbackChain)) throw new Error('candidates fallbackChain must be an object');
  if (!isDataRecord(options)) throw new Error(`candidates options must be an object (${describe(options)})`);
  const routing = readOwn(options, 'routing');
  const denyValue = readOwn(options, 'deny');
  const deny = assertDeny(denyValue === undefined ? [] : denyValue);
  const authorized = authorizedModels(routing);
  const checkEntry = (where: string, entry: unknown): void => {
    if (!isDataRecord(entry)) throw new Error(`${where} must be objects`);
    const harness = readOwn(entry, 'harness');
    const model = readOwn(entry, 'model');
    if (typeof harness !== 'string') throw new Error(`${where} must have a string harness`);
    if (harness.trim() === '' || harness.includes('\0')) throw new Error(`${where} harness must be a non-blank string without NUL`);
    if (!Object.hasOwn(HARNESSES, harness)) throw new Error(`${where} have unknown harness "${harness}"`);
    if (typeof model !== 'string') throw new Error(`${where} must have a string model`);
    if (model.trim() === '' || model.includes('\0')) throw new Error(`${where} model must be a non-blank string without NUL`);
    if (!authorized.has(model)) throw new Error(`${where} use model "${model}" which is not authorized by the routing table`);
    if (deny.includes(model)) throw new Error(`${where} use model "${model}" which is on the deny list`);
  };
  for (const role of ROLES) {
    const list = readOwn(roles, role);
    if (!Array.isArray(list) || list.length === 0) throw new Error(`candidates for role "${role}" are empty`);
    for (const entry of list) checkEntry(`candidates for role "${role}"`, entry);
  }
  if (fallbackChain !== undefined) {
    for (const [role, chain] of ownEntries(fallbackChain, 'fallbackChain')) {
      if (role.includes('\0') || !(ROLES as readonly string[]).includes(role)) throw new Error(`fallback chain names unknown role "${describe(role)}"`);
      if (!Array.isArray(chain) || chain.length === 0) throw new Error(`fallback chain for role "${role}" is empty`);
      for (const entry of chain) checkEntry(`fallback chain entries for role "${role}"`, entry);
    }
  }
  return table;
}
