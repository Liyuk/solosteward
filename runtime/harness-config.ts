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

const nonEmpty = (value: unknown): value is string => typeof value === 'string' && value.trim().length > 0;
function fail(message: string): never { throw new Error(`harness config: ${message}`); }
const harnessOf = (name: unknown): HarnessEntry | undefined => (typeof name === 'string' && Object.hasOwn(HARNESSES, name) ? HARNESSES[name] : undefined);

function validateRow(role: string, rawRow: unknown, mainSession: string): RoleModeRow {
  if (!rawRow || typeof rawRow !== 'object' || Array.isArray(rawRow)) fail(`role "${role}" must be an object`);
  const row = rawRow as Record<string, unknown>;
  if (row.family !== undefined && !FAMILY_NAMES.includes(row.family as string)) fail(`role "${role}" has unknown family "${row.family}"; use ${FAMILY_NAMES.join(', ')}`);
  if (row.familyOverride !== undefined && !nonEmpty(row.familyOverride)) fail(`role "${role}" familyOverride must be a non-empty reason`);
  const family = Object.fromEntries([['family', row.family], ['familyOverride', row.familyOverride]].filter(([, v]) => v !== undefined));
  if (row.mode === 'native') {
    // Under a Claude Code main session a native row may set the subagent's model family; it never names a harness.
    const override = mainSession === 'claude-code' && row.model !== undefined;
    if (row.harness !== undefined || (row.model !== undefined && !override)) fail(`role "${role}" is native and must not name a harness or model`);
    if (override && !nonEmpty(row.model)) fail(`role "${role}" native model must be a non-empty model family`);
    return override ? { mode: 'native', model: row.model as string, ...family } : { mode: 'native', ...family };
  }
  if (row.mode !== 'dispatch') fail(`role "${role}" has unknown mode "${row.mode}"; use ${MODES.join(' or ')}`);
  if (!nonEmpty(row.harness)) fail(`role "${role}" dispatch requires a non-empty harness`);
  const harness = harnessOf(row.harness);
  if (!harness) fail(`unknown harness: ${row.harness}`);
  if (harness!.capabilities.invocation === 'in-process') fail(`role "${role}" cannot dispatch to the in-process ${row.harness}; use mode native`);
  if (!nonEmpty(row.model)) fail(`role "${role}" dispatch requires a non-empty model`);
  if (row.harness === 'codex' && row.family !== undefined && row.family !== 'codex') fail(`role "${role}" codex dispatch family must be "codex", not "${row.family}"`);
  if (row.harness !== 'codex' && row.family === undefined) fail(`role "${role}" dispatch to "${row.harness}" requires a family`);
  return { mode: 'dispatch', harness: row.harness, model: row.model, ...family, ...(row.harness === 'codex' && { family: 'codex' }) };
}

// A role's effective family and its reason: the row's family, else the #567 map's label bound to its concrete family.
function effectiveFamily(role: CanonicalRole, row: RoleModeRow | undefined, families: Record<CanonicalRole, FamilyEntry>): { family: string; reason?: string } {
  if (row?.family !== undefined) return { family: row.family, reason: row.familyOverride };
  return { family: FAMILY_MODEL[families[role].family], reason: families[role].override };
}

function validateFamilies(families: unknown = {}): Record<CanonicalRole, FamilyEntry> {
  if (!families || typeof families !== 'object' || Array.isArray(families)) fail('families must be an object');
  const canonical: Record<string, FamilyEntry> = {};
  for (const [name, rawEntry] of Object.entries(families as Record<string, unknown>)) {
    if (!Object.hasOwn(ROLE_ALIASES, name)) fail(`unknown role "${name}" in families`);
    const role = ROLE_ALIASES[name];
    if (Object.hasOwn(canonical, role)) fail(`families has more than one key for role "${role}"`);
    if (!rawEntry || typeof rawEntry !== 'object' || Array.isArray(rawEntry)) fail(`family for role "${role}" must be an object`);
    const entry = rawEntry as Record<string, unknown>;
    if (!(FAMILIES as readonly string[]).includes(entry.family as string)) fail(`role "${role}" has unknown family "${entry.family}"`);
    if (entry.family !== ROLE_FAMILY[role] && !nonEmpty(entry.override)) {
      fail(`role "${role}" would start on family "${entry.family}" but its family is "${ROLE_FAMILY[role]}"; an explicit override with a reason is required`);
    }
    canonical[role] = entry as unknown as FamilyEntry;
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
  if (!config || typeof config !== 'object' || Array.isArray(config)) fail('must be an object');
  const cfg = config as Record<string, unknown>;
  if (cfg.version !== 1) fail('version must be 1');
  if (cfg.defaultMode !== 'native') fail('defaultMode must be "native"; a dispatch default would need a harness and model for every role');
  const mainSession = cfg.mainSession as string;
  if (!harnessOf(mainSession)) fail(`mainSession must name a known harness, not "${cfg.mainSession}"`);
  if (harnessOf(mainSession)!.capabilities.subSession !== true) fail(`mainSession "${cfg.mainSession}" has no native subagent capability (subSession: true)`);
  const roles = cfg.roles === undefined ? {} : cfg.roles;
  if (!roles || typeof roles !== 'object' || Array.isArray(roles)) fail('roles must be an object');
  const families = validateFamilies(cfg.families);
  const canonical: Record<string, RoleModeRow> = {};
  for (const [name, row] of Object.entries(roles as Record<string, unknown>)) {
    if (!Object.hasOwn(ROLE_ALIASES, name)) fail(`unknown role "${name}"`);
    const role = ROLE_ALIASES[name];
    if (Object.hasOwn(canonical, role)) fail(`has more than one key for role "${role}"`);
    canonical[role] = validateRow(role, row, mainSession);
  }
  for (const role of ROLES) {
    const { family, reason } = effectiveFamily(role, canonical[role], families);
    if (!ALLOWED_FAMILIES[ROLE_CLASS[role]].includes(family) && !nonEmpty(reason)) fail(`role "${role}" (${ROLE_CLASS[role]}) cannot run on family "${family}" without familyOverride`);
  }
  return { ...cfg, roles: canonical, families } as HarnessConfig;
}

/** The roles whose effective family is outside their class's allowed families, with the family in effect (each has a reason). */
export function familyOverridesOf(config: HarnessConfig): Array<{ role: CanonicalRole; family: string }> {
  return ROLES.flatMap((role) => {
    const { family } = effectiveFamily(role, config.roles[role], config.families);
    return ALLOWED_FAMILIES[ROLE_CLASS[role]].includes(family) ? [] : [{ role, family }];
  });
}

export function selectHarness(name: string): HarnessEntry {
  if (typeof name !== 'string' || !Object.hasOwn(HARNESSES, name)) throw new Error(`unknown harness: ${name}`);
  return HARNESSES[name];
}

/**
 * The settings table in effect: the project overlay, then the global table, then the shipped one. An in-repo
 * `<repo>/<IN_REPO_DIR>/harness.json` is never read (see `inRepoHarnessIgnored`).
 */
export async function resolveHarnessConfigFile(paths: Pick<ProjectPaths, 'projectConfigDir' | 'configRoot'>): Promise<{ file: string; table: 'overlay' | 'global' | 'shipped' }> {
  const overlay = join(paths.projectConfigDir, 'harness.json');
  if (existsSync(overlay)) return { file: overlay, table: 'overlay' };
  const global = join(paths.configRoot, 'harness.json');
  if (existsSync(global)) return { file: global, table: 'global' };
  return { file: HARNESS_CONFIG, table: 'shipped' };
}

/** True when an in-repo `<repo>/<IN_REPO_DIR>/harness.json` exists, so doctor can warn that it is ignored. */
export const inRepoHarnessIgnored = (paths: Pick<ProjectPaths, 'inRepoDir'>): boolean => existsSync(join(paths.inRepoDir, 'harness.json'));

/**
 * Reads and validates the settings table. With no `file` and `paths`, the table chosen by `resolveHarnessConfigFile`
 * is loaded. A missing or malformed file fails closed, naming the file.
 */
export async function loadHarnessConfig(
  file?: string,
  read: (path: string, enc: 'utf8') => Promise<string> = readFile,
  paths?: Pick<ProjectPaths, 'projectConfigDir' | 'configRoot'>,
): Promise<HarnessConfig> {
  if (file === undefined) file = paths ? (await resolveHarnessConfigFile(paths)).file : HARNESS_CONFIG;
  let config: unknown;
  try { config = JSON.parse(await read(file, 'utf8')); } catch (err: unknown) {
    throw new Error(`harness config ${file} cannot be loaded (missing or malformed JSON): ${(err as Error).message}`);
  }
  return validateModes(config);
}

/** A role's resolved row: `{ mode: 'native' }`, or `{ mode: 'dispatch', harness, model }`. Omitted roles take defaultMode. */
export const roleMode = (config: HarnessConfig, role: string): RoleModeRow => (
  Object.hasOwn(config.roles, role) ? config.roles[role] : { mode: config.defaultMode }
);

/** A role's family entry: `{ family }`, plus `override` (a reason) when the table sets one. Aliases resolve to the target role. */
export const roleFamily = (config: HarnessConfig, role: string): FamilyEntry => config.families[resolveRole(role)];

const executableFile = (candidate: string): boolean => {
  try {
    if (!statSync(candidate).isFile()) return false;
    accessSync(candidate, constants.X_OK);
    return true;
  } catch {
    return false;
  }
};

// A command given as a path is checked as a file; a bare name is looked up on PATH.
const installed = (command: string, env: NodeJS.ProcessEnv): boolean => {
  if (!nonEmpty(command)) return false;
  return command.includes('/')
    ? executableFile(command)
    : (env.PATH ?? '').split(delimiter).some((dir) => dir && executableFile(join(dir, command)));
};

/**
 * The only launch gate. A dispatch role may be launched only on the harness and model its row names. `attempt` is what
 * the caller would launch with; any field it sets must equal the row. `command` is an explicit executable (a path or
 * name), default the row's harness. Returns the adapter, model and command to launch.
 */
export function dispatchTarget(
  config: HarnessConfig,
  role: string,
  { harness, model }: { harness?: string; model?: string } = {},
  { env = process.env, command }: { env?: NodeJS.ProcessEnv; command?: string } = {},
): { adapter: HarnessEntry; model: string; command: string; family?: string } {
  const row = roleMode(config, role);
  if (row.mode !== 'dispatch') throw new Error(`role "${role}" is native: it runs as a native subagent of the main session and is never launched as a process`);
  if (harnessOf(row.harness!)?.capabilities.modelSelect !== true) throw new Error(`harness "${row.harness}" for role "${role}" cannot select a model`);
  if (harness !== undefined && harness !== row.harness) throw new Error(`role "${role}" is dispatched to harness "${row.harness}"; refusing a launch on "${harness}"`);
  if (model !== undefined && model !== row.model) throw new Error(`role "${role}" is dispatched to model "${row.model}"; refusing a launch on "${model}"`);
  const exe = command ?? row.harness!;
  if (!installed(exe, env)) throw new Error(`dispatch harness "${row.harness}" for role "${role}" is not installed (${exe} not found)`);
  return { adapter: HARNESSES[row.harness!], model: row.model!, command: exe, family: row.family };
}

/** The native path: a native role runs on the main session's harness. A dispatch role never takes it. */
export function nativeTarget(config: HarnessConfig, role: string, model: string): { harness: string; model: string } {
  if (roleMode(config, role).mode !== 'native') throw new Error(`role "${role}" is dispatch: it is launched as a process, not run as a native subagent`);
  return { harness: config.mainSession, model };
}

/**
 * Native launch for a Claude Code main session: returns the subagent spec `{ role, model, prompt }`, spawns nothing.
 * Fails closed unless the main session is claude-code and the host reports native subagent capability (`capability`).
 */
export function nativeLaunch({
  config,
  role,
  prompt,
  capability,
}: {
  config: HarnessConfig;
  role: string;
  prompt: string;
  capability?: { nativeSubagents?: boolean } | null;
}): NativeSubagentSpec {
  if (config.mainSession !== 'claude-code') throw new Error(`native role "${role}": main session "${config.mainSession}" has no native subagent adapter`);
  return nativeSubagentSpec({ role, row: roleMode(config, role), family: roleFamily(config, role).family, prompt, capability });
}

/** Launcher for the implementer role: its dispatch target and the model it is launched on. Usage goes to `workRoot` when given. */
export function implementerLaunch({
  config,
  facts,
  command,
  spawnFn,
  env,
  workRoot,
  sessionStore,
}: {
  config: HarnessConfig;
  facts: RoutingFacts;
  command?: string;
  spawnFn?: SpawnFn;
  env?: NodeJS.ProcessEnv;
  workRoot?: string;
  sessionStore?: SessionStore;
}) {
  const role = config.implementerRole as CanonicalRole;
  const target = dispatchTarget(config, role, { model: facts.roles[role].model }, { env, command });
  const recordUsage = workRoot ? (row: UsageRecordRow) => recordUsageRow(workRoot, row as never) : undefined;
  const launch = createAdapterLauncher({ adapter: target.adapter, command: target.command, env, spawnFn, recordUsage, sessionStore });
  return { launch, model: target.model };
}

const authorizedModels = (routing: RoutingConfig): Set<string> => new Set(routing.windows.flatMap((window) => ROLES.map((role) => window.roles[role].model)));

/** Ordered candidates per role: the role's dispatch target or main-session target, then the host agent's routed model last. */
export function buildCandidates({
  config,
  routing,
  now,
}: {
  config: HarnessConfig;
  routing: RoutingConfig;
  now: number | string | Date;
}): Record<string, CandidateEntry[]> {
  const facts = routingFacts(routing, now);
  const host = ROLES.map((role) => facts.roles[role]).find((entry) => entry.harness === 'host-agent');
  return Object.fromEntries(ROLES.map((role) => {
    const row = roleMode(config, role);
    const first: CandidateEntry = row.mode === 'dispatch'
      ? { harness: row.harness!, model: row.model! }
      : nativeTarget(config, role, facts.roles[role].model);
    const list = [first];
    if (host && (list.at(-1)!.harness !== 'host-agent' || list.at(-1)!.model !== host.model)) list.push({ harness: 'host-agent', model: host.model });
    return [role, list];
  }));
}

/** Drop denied models from every role. A role left with no candidates is an error. */
export function applyDeny(candidates: Record<string, CandidateEntry[]>, deny: string[]): Record<string, CandidateEntry[]> {
  return Object.fromEntries(Object.entries(candidates).map(([role, list]) => {
    const kept = list.filter((entry) => !deny.includes(entry.model));
    if (!kept.length) throw new Error(`candidates for role "${role}" have no entries left after the deny list`);
    return [role, kept];
  }));
}

/** Load-time check: every role has a non-empty list of known, authorized, non-denied candidates, and so does each fallback chain. */
export function validateCandidates(
  table: CandidatesTable,
  { routing, deny = [] }: { routing: RoutingConfig; deny?: string[] },
): CandidatesTable {
  if (!table || typeof table !== 'object' || Array.isArray(table)) throw new Error('candidates table must be an object');
  if (!table.roles || typeof table.roles !== 'object' || Array.isArray(table.roles)) throw new Error('candidates roles must be an object');
  if (table.fallbackChain !== undefined && (!table.fallbackChain || typeof table.fallbackChain !== 'object' || Array.isArray(table.fallbackChain))) {
    throw new Error('candidates fallbackChain must be an object');
  }
  const authorized = authorizedModels(routing);
  const checkEntry = (where: string, entry: unknown): void => {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) throw new Error(`${where} must be objects`);
    const { harness, model } = entry as Record<string, unknown>;
    if (typeof harness !== 'string') throw new Error(`${where} must have a string harness`);
    if (!Object.hasOwn(HARNESSES, harness)) throw new Error(`${where} have unknown harness "${harness}"`);
    if (typeof model !== 'string') throw new Error(`${where} must have a string model`);
    if (!authorized.has(model)) throw new Error(`${where} use model "${model}" which is not authorized by the routing table`);
    if (deny.includes(model)) throw new Error(`${where} use model "${model}" which is on the deny list`);
  };
  for (const role of ROLES) {
    const list = Object.hasOwn(table.roles, role) ? table.roles[role] : undefined;
    if (!Array.isArray(list) || list.length === 0) throw new Error(`candidates for role "${role}" are empty`);
    for (const entry of list) checkEntry(`candidates for role "${role}"`, entry);
  }
  for (const [role, chain] of Object.entries(table.fallbackChain ?? {})) {
    if (!(ROLES as readonly string[]).includes(role)) throw new Error(`fallback chain names unknown role "${role}"`);
    if (!Array.isArray(chain) || chain.length === 0) throw new Error(`fallback chain for role "${role}" is empty`);
    for (const entry of chain) checkEntry(`fallback chain entries for role "${role}"`, entry);
  }
  return table;
}
