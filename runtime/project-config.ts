/** Per-repo facts. Lane rules live in the package, not in this file. */
import { access, readFile, writeFile } from 'node:fs/promises';
import { constants } from 'node:fs';
import { join } from 'node:path';

export const DEFAULT_LANES = 3;
export const MAX_LANES = 4;
export const DEFAULT_FIX_ROUNDS = 3;
export const DEFAULT_CYCLE_MS = 300_000;
export const DEFAULT_QUOTA_FIVE_HOUR = 20;
export const DEFAULT_QUOTA_WEEKLY = 15;
export const DEFAULT_ASK_TIMEOUT = '24h';

export type LaneRoleName = 'implementer' | 'reviewer' | 'fixer' | 'splitter';

export type LaneProfileName = 'standard' | 'deep';

export type RoleConfig = {
  harness: string;
  model: string;
  effort?: string;
  /** Command template for the generic harness. Placeholders: {model} {effort} {mode} {schema} {worktree} {timeout} {promptFile}. */
  command?: string;
  /** When true, the command adapter passes a JSON schema. Otherwise the contract is in the prompt. */
  jsonSchema?: boolean;
};

export type LaneProfileConfig = {
  harness?: string;
  model?: string;
  effort?: string;
  command?: string;
  jsonSchema?: boolean;
  roles?: Partial<Record<LaneRoleName, Partial<RoleConfig>>>;
};

export type LaneProfilesConfig = Partial<Record<LaneProfileName, LaneProfileConfig>>;

export type FallbackChainEntry = RoleConfig;

/**
 * Built-in CLI harness presets that expand to `harness: 'command'` with a
 * default command template using `{model}`, `{worktree}`, `{promptFile}`, and
 * optional `{effort}` unless the user explicitly provides `command:`.
 * Null prototype so inherited keys (`toString`, `constructor`) cannot resolve as presets.
 */
export const HARNESS_PRESETS: Readonly<Record<string, string>> = Object.freeze(Object.assign(Object.create(null), {
  claude: `sh -c 'claude -p "$(cat "{promptFile}")" --model "{model}" --add-dir "{worktree}" --output-format json --permission-mode bypassPermissions'`,
  codex: `sh -c 'cat "{promptFile}" | codex exec -m "{model}" -C "{worktree}" --full-auto -'`,
  pi: `sh -c 'cd "{worktree}" && if [ -n "{effort}" ]; then pi -p --no-session --model "{model}" --thinking "{effort}" "@{promptFile}"; else pi -p --no-session --model "{model}" "@{promptFile}"; fi'`,
}));

export type ProjectConfig = {
  checkCommand: string;
  checkTimeoutSec: number;
  implementTimeoutSec?: number;
  fixTimeoutSec?: number;
  reviewTimeoutSec?: number;
  lanes: number;
  sensitivePaths: string[];
  requiredChecks: string[];
  roles: Record<LaneRoleName, RoleConfig> & { supervisor?: RoleConfig };
  profiles?: LaneProfilesConfig;
  fallbackModel?: string;
  escalationModel?: string;
  fallbackChain?: FallbackChainEntry[];
  pinAfterMerge: boolean;
  quotaFiveHourMin: number;
  quotaWeeklyMin: number;
  cycleMs: number;
  maxFixRounds: number;
  askTimeout: string;
  maxLaneInvocations?: number;
  maxLaneTokens?: number;
  maxDailyInvocations?: number;
  maxDailyTokens?: number;
  /** When false, supervisor `create` is refused. Omitted configs default to true. */
  autoCreate: boolean;
};

export type GlobalConfig = {
  supervisor?: RoleConfig;
  fallbackChain?: FallbackChainEntry[];
};

const CONFIG_FILES = [
  '.solosteward.yml',
  '.solosteward.yaml',
  '.solosteward.json',
  '.roundtable.yml',
  '.roundtable.yaml',
  '.roundtable.json',
];
const GLOBAL_CONFIG_FILES = ['config.yml', 'config.yaml', 'config.json'];

export function clampLanes(value: unknown): number {
  let n: number;
  if (typeof value === 'number') {
    n = value;
  } else if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!trimmed) return DEFAULT_LANES;
    n = Number(trimmed);
  } else {
    return DEFAULT_LANES;
  }
  if (!Number.isFinite(n) || n <= 0) return DEFAULT_LANES;
  return Math.min(MAX_LANES, Math.max(1, Math.floor(n)));
}

/** Format untrusted values, including Symbol and null-prototype objects, without throwing. */
function describe(value: unknown): string {
  try {
    if (typeof value === 'string') return value.replaceAll('\0', '\\0');
    if (typeof value === 'symbol') return Symbol.prototype.toString.call(value);
    if (value == null) return String(value);
    if (typeof value === 'number') {
      if (Number.isNaN(value)) return 'NaN';
      if (!Number.isFinite(value)) return value > 0 ? 'Infinity' : '-Infinity';
      return String(value);
    }
    if (typeof value === 'boolean' || typeof value === 'bigint') return String(value);
    if (typeof value === 'function') return '[function]';
    return Object.prototype.toString.call(value);
  } catch {
    return 'unknown';
  }
}

/** Non-null objects, including null-prototype dictionaries. Arrays are not records. */
function isDataRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** Own-property read. A throwing getter is a missing field, never an unhandled TypeError. */
function readOwn(record: object, key: string): unknown {
  try {
    if (!Object.hasOwn(record, key)) return undefined;
    return (record as Record<string, unknown>)[key];
  } catch {
    return undefined;
  }
}

function ownString(record: object, key: string): string {
  const value = readOwn(record, key);
  return typeof value === 'string' ? value : '';
}

function isSafePath(value: unknown): value is string {
  return typeof value === 'string' && value.trim() !== '' && !value.includes('\0');
}

function assertSafePath(value: unknown, label: string): string {
  if (!isSafePath(value)) {
    throw new Error(`${label} must be a non-blank string without NUL (${describe(value)})`);
  }
  return value;
}

function emptyRole(): RoleConfig {
  return { harness: '', model: '' };
}

function hasRoleConfig(role: unknown): role is RoleConfig {
  if (!isDataRecord(role)) return false;
  return Boolean(
    ownString(role, 'harness')
    || ownString(role, 'model')
    || ownString(role, 'effort')
    || ownString(role, 'command')
    || readOwn(role, 'jsonSchema') === true
  );
}

export function defaultProjectConfig(): ProjectConfig {
  const role = emptyRole();
  return {
    checkCommand: '',
    checkTimeoutSec: 600,
    lanes: DEFAULT_LANES,
    sensitivePaths: [],
    requiredChecks: [],
    roles: {
      implementer: { ...role },
      reviewer: { ...role },
      fixer: { ...role },
      splitter: { ...role },
    },
    pinAfterMerge: false,
    quotaFiveHourMin: DEFAULT_QUOTA_FIVE_HOUR,
    quotaWeeklyMin: DEFAULT_QUOTA_WEEKLY,
    cycleMs: DEFAULT_CYCLE_MS,
    maxFixRounds: DEFAULT_FIX_ROUNDS,
    askTimeout: DEFAULT_ASK_TIMEOUT,
    autoCreate: true,
  };
}

type Yaml = string | number | boolean | null | Yaml[] | { [key: string]: Yaml };

type YamlLine = { indent: number; text: string };

function stripInlineComment(body: string): string {
  let quote: '"' | "'" | null = null;
  let escaped = false;
  for (let i = 0; i < body.length; i += 1) {
    const ch = body[i];
    if (quote === '"') {
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        quote = null;
      }
    } else if (quote === "'") {
      if (ch === "'") {
        quote = null;
      }
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if ((ch === ' ' || ch === '\t') && body[i + 1] === '#') {
      return body.slice(0, i).trim();
    }
  }
  return body;
}

function tokenizeYaml(text: string): YamlLine[] {
  const lines: YamlLine[] = [];
  for (const raw of text.split(/\r?\n/)) {
    if (!raw.trim() || raw.trimStart().startsWith('#')) continue;
    const indent = raw.length - raw.trimStart().length;
    const body = stripInlineComment(raw.trim());
    if (body) lines.push({ indent, text: body });
  }
  return lines;
}

function parseScalar(scalar: string): Yaml {
  if (scalar.length >= 2 && scalar.startsWith('"') && scalar.endsWith('"')) {
    try {
      return JSON.parse(scalar) as string;
    } catch {
      return scalar.slice(1, -1);
    }
  }
  if (scalar.length >= 2 && scalar.startsWith("'") && scalar.endsWith("'")) {
    return scalar.slice(1, -1).replace(/''/g, "'");
  }
  if (scalar === '[]') return [];
  if (scalar === 'true') return true;
  if (scalar === 'false') return false;
  if (scalar === 'null' || scalar === '~') return null;
  if (/^-?\d+$/.test(scalar)) {
    const n = Number(scalar);
    // Huge integer strings become Infinity. Keep the original text instead of a non-finite number.
    return Number.isFinite(n) ? n : scalar;
  }
  return scalar;
}

function isUnquotedMapEntry(text: string): { key: string; rest: string } | null {
  if (!text || text.startsWith('"') || text.startsWith("'")) return null;
  const colon = text.indexOf(':');
  if (colon <= 0) return null;
  if (colon !== text.length - 1 && text[colon + 1] !== ' ') return null;
  const key = text.slice(0, colon).trim();
  if (!key) return null;
  const rest = text.slice(colon + 1).trim();
  return { key, rest };
}

function setYamlKey(target: { [key: string]: Yaml }, key: string, value: Yaml): void {
  Object.defineProperty(target, key, {
    value,
    enumerable: true,
    writable: true,
    configurable: true,
  });
}

function parseYamlAt(lines: YamlLine[], index: number, indent: number): { value: Yaml; next: number } {
  if (index >= lines.length || lines[index].indent < indent) return { value: {}, next: index };
  if (lines[index].text === '-' || lines[index].text.startsWith('- ')) {
    const list: Yaml[] = [];
    let cursor = index;
    while (
      cursor < lines.length
      && lines[cursor].indent === indent
      && (lines[cursor].text === '-' || lines[cursor].text.startsWith('- '))
    ) {
      const afterDash = lines[cursor].text === '-' ? '' : lines[cursor].text.slice(2).trim();
      const entry = isUnquotedMapEntry(afterDash);
      if (entry) {
        const item: { [key: string]: Yaml } = {};
        cursor += 1;
        if (!entry.rest) {
          if (cursor < lines.length && lines[cursor].indent > indent + 2) {
            const nested = parseYamlAt(lines, cursor, lines[cursor].indent);
            setYamlKey(item, entry.key, nested.value);
            cursor = nested.next;
          } else {
            setYamlKey(item, entry.key, {});
          }
        } else {
          setYamlKey(item, entry.key, parseScalar(entry.rest));
        }
        if (cursor < lines.length && lines[cursor].indent > indent) {
          const restMap = parseYamlAt(lines, cursor, lines[cursor].indent);
          if (restMap.value && typeof restMap.value === 'object' && !Array.isArray(restMap.value)) {
            for (const [key, val] of Object.entries(restMap.value)) {
              setYamlKey(item, key, val);
            }
          }
          cursor = restMap.next;
        }
        list.push(item);
      } else if (!afterDash) {
        cursor += 1;
        if (cursor < lines.length && lines[cursor].indent > indent) {
          const nested = parseYamlAt(lines, cursor, lines[cursor].indent);
          list.push(nested.value);
          cursor = nested.next;
        } else {
          list.push(null);
        }
      } else {
        list.push(parseScalar(afterDash));
        cursor += 1;
      }
    }
    return { value: list, next: cursor };
  }
  const map: { [key: string]: Yaml } = {};
  let cursor = index;
  while (
    cursor < lines.length
    && lines[cursor].indent === indent
    && lines[cursor].text !== '-'
    && !lines[cursor].text.startsWith('- ')
  ) {
    const line = lines[cursor].text;
    const colon = line.indexOf(':');
    if (colon < 0) throw new Error(`invalid config line: ${line}`);
    const key = line.slice(0, colon).trim();
    if (!key) throw new Error(`invalid config line: ${line}`);
    const rest = line.slice(colon + 1).trim();
    cursor += 1;
    if (!rest) {
      if (cursor < lines.length && lines[cursor].indent > indent) {
        const nested = parseYamlAt(lines, cursor, lines[cursor].indent);
        setYamlKey(map, key, nested.value);
        cursor = nested.next;
      } else {
        setYamlKey(map, key, {});
      }
    } else {
      setYamlKey(map, key, parseScalar(rest));
    }
  }
  return { value: map, next: cursor };
}

export function parseConfigDocument(text: string): Yaml {
  if (typeof text !== 'string') {
    throw new Error(`config document must be a string (${describe(text)})`);
  }
  const trimmed = text.trim();
  if (trimmed.startsWith('{')) return JSON.parse(trimmed) as Yaml;
  const lines = tokenizeYaml(text);
  return parseYamlAt(lines, 0, 0).value;
}

function asMap(value: Yaml | undefined, label: string): { [key: string]: Yaml } {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`${label} must be a map`);
  }
  return value;
}

/** Read a config field only when it is an own data property. Inherited keys, including a YAML `__proto__` map, are ignored. */
function ownYaml(map: object | null | undefined, key: string): Yaml | undefined {
  if (!map || typeof map !== 'object') return undefined;
  return readOwn(map, key) as Yaml | undefined;
}

function asString(value: Yaml | undefined, fallback = ''): string {
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  return fallback;
}

function asStringList(value: Yaml | undefined): string[] {
  if (!Array.isArray(value)) return [];
  return value.map((item) => asString(item)).filter(Boolean);
}

export function applyHarnessPreset(role: RoleConfig): RoleConfig {
  if (!isDataRecord(role)) return emptyRole();
  const harness = ownString(role, 'harness');
  const model = ownString(role, 'model');
  const effort = ownString(role, 'effort');
  const command = ownString(role, 'command');
  const next: RoleConfig = { harness, model };
  if (effort) next.effort = effort;
  if (command) next.command = command;
  if (readOwn(role, 'jsonSchema') === true) next.jsonSchema = true;
  if (!harness || !Object.hasOwn(HARNESS_PRESETS, harness)) return next;
  return {
    ...next,
    harness: 'command',
    command: command || HARNESS_PRESETS[harness],
  };
}

export function parseFallbackChain(raw: unknown): FallbackChainEntry[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const chain: FallbackChainEntry[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const role = readRole(item as { [key: string]: Yaml });
    if (!role.harness || !role.model) continue;
    chain.push(role);
  }
  return chain.length ? chain : undefined;
}

function assignPartialRole(target: LaneProfileConfig, source: Partial<RoleConfig>): void {
  if (source.harness) target.harness = source.harness;
  if (source.model) target.model = source.model;
  if (source.effort) target.effort = source.effort;
  if (source.command) target.command = source.command;
  if (source.jsonSchema === true) target.jsonSchema = true;
}

function readRole(map: { [key: string]: Yaml } | undefined): RoleConfig {
  if (!map) return emptyRole();
  const role: RoleConfig = {
    harness: asString(ownYaml(map, 'harness')),
    model: asString(ownYaml(map, 'model')),
  };
  const effort = asString(ownYaml(map, 'effort'));
  if (effort) role.effort = effort;
  const command = asString(ownYaml(map, 'command'));
  if (command) role.command = command;
  if (ownYaml(map, 'jsonSchema') === true) role.jsonSchema = true;
  return applyHarnessPreset(role);
}

function readPartialRole(map: { [key: string]: Yaml } | undefined): Partial<RoleConfig> | undefined {
  if (!map) return undefined;
  const role: Partial<RoleConfig> = {};
  const harness = asString(ownYaml(map, 'harness'));
  if (harness) role.harness = harness;
  const model = asString(ownYaml(map, 'model'));
  if (model) role.model = model;
  const effort = asString(ownYaml(map, 'effort'));
  if (effort) role.effort = effort;
  const command = asString(ownYaml(map, 'command'));
  if (command) role.command = command;
  if (ownYaml(map, 'jsonSchema') === true) role.jsonSchema = true;
  if (role.harness && Object.hasOwn(HARNESS_PRESETS, role.harness)) {
    role.command = role.command || HARNESS_PRESETS[role.harness];
    role.harness = 'command';
  }
  return Object.keys(role).length ? role : undefined;
}

function readLaneProfile(map: { [key: string]: Yaml } | undefined): LaneProfileConfig | undefined {
  if (!map) return undefined;
  const profile: LaneProfileConfig = {};
  const topLevel = readPartialRole(map);
  if (topLevel) assignPartialRole(profile, topLevel);
  const rolesMap = asMapOrEmpty(ownYaml(map, 'roles'));
  if (rolesMap) {
    const roles: Partial<Record<LaneRoleName, Partial<RoleConfig>>> = {};
    for (const name of ['implementer', 'reviewer', 'fixer', 'splitter'] as const) {
      const entry = readPartialRole(asMapOrEmpty(ownYaml(rolesMap, name)));
      if (entry) roles[name] = entry;
    }
    if (Object.keys(roles).length) profile.roles = roles;
  }
  return Object.keys(profile).length ? profile : undefined;
}

function readProfiles(value: Yaml | undefined): LaneProfilesConfig | undefined {
  const map = asMapOrEmpty(value);
  if (!map) return undefined;
  const profiles: LaneProfilesConfig = {};
  for (const name of ['standard', 'deep'] as const) {
    const entry = readLaneProfile(asMapOrEmpty(ownYaml(map, name)));
    if (entry) profiles[name] = entry;
  }
  return Object.keys(profiles).length ? profiles : undefined;
}

export function projectConfigFromDocument(value: Yaml): ProjectConfig {
  const root = asMap(value, 'config');
  const config = defaultProjectConfig();
  config.checkCommand = asString(ownYaml(root, 'checkCommand'));
  const timeout = ownYaml(root, 'checkTimeoutSec');
  if (typeof timeout === 'number' && Number.isFinite(timeout) && timeout > 0) config.checkTimeoutSec = timeout;
  for (const key of ['implementTimeoutSec', 'fixTimeoutSec', 'reviewTimeoutSec'] as const) {
    const val = ownYaml(root, key);
    if (typeof val === 'number' && Number.isFinite(val) && val > 0) config[key] = val;
  }
  config.lanes = clampLanes(ownYaml(root, 'lanes'));
  config.sensitivePaths = asStringList(ownYaml(root, 'sensitivePaths'));
  config.requiredChecks = asStringList(ownYaml(root, 'requiredChecks'));
  const roles = ownYaml(root, 'roles');
  const roleMap = roles && typeof roles === 'object' && !Array.isArray(roles) ? roles : undefined;
  config.roles.implementer = readRole(asMapOrEmpty(roleMap ? ownYaml(roleMap, 'implementer') : undefined));
  config.roles.reviewer = readRole(asMapOrEmpty(roleMap ? ownYaml(roleMap, 'reviewer') : undefined));
  config.roles.fixer = readRole(asMapOrEmpty(roleMap ? ownYaml(roleMap, 'fixer') : undefined));
  const splitter = readRole(asMapOrEmpty(roleMap ? ownYaml(roleMap, 'splitter') : undefined));
  config.roles.splitter = splitter.harness ? splitter : { ...config.roles.implementer };
  const supervisor = readRole(asMapOrEmpty(roleMap ? ownYaml(roleMap, 'supervisor') : undefined));
  if (hasRoleConfig(supervisor)) config.roles.supervisor = supervisor;
  const profiles = readProfiles(ownYaml(root, 'profiles'));
  if (profiles) config.profiles = profiles;
  const fallback = asString(ownYaml(root, 'fallbackModel'));
  if (fallback) config.fallbackModel = fallback;
  const escalation = asString(ownYaml(root, 'escalationModel'));
  if (escalation) config.escalationModel = escalation;
  const fallbackChain = parseFallbackChain(ownYaml(root, 'fallbackChain'));
  if (fallbackChain) config.fallbackChain = fallbackChain;
  config.pinAfterMerge = ownYaml(root, 'pinAfterMerge') === true;
  const quotaFiveHourMin = ownYaml(root, 'quotaFiveHourMin');
  if (typeof quotaFiveHourMin === 'number' && Number.isFinite(quotaFiveHourMin) && quotaFiveHourMin >= 0) {
    config.quotaFiveHourMin = quotaFiveHourMin;
  }
  const quotaWeeklyMin = ownYaml(root, 'quotaWeeklyMin');
  if (typeof quotaWeeklyMin === 'number' && Number.isFinite(quotaWeeklyMin) && quotaWeeklyMin >= 0) {
    config.quotaWeeklyMin = quotaWeeklyMin;
  }
  const cycleMs = ownYaml(root, 'cycleMs');
  if (typeof cycleMs === 'number' && Number.isFinite(cycleMs) && cycleMs >= 1000) {
    config.cycleMs = cycleMs;
  }
  const maxFixRounds = ownYaml(root, 'maxFixRounds');
  if (typeof maxFixRounds === 'number' && Number.isFinite(maxFixRounds) && maxFixRounds >= 1) {
    config.maxFixRounds = Math.floor(maxFixRounds);
  }
  const askTimeout = asString(ownYaml(root, 'askTimeout'));
  if (askTimeout) config.askTimeout = askTimeout;
  const limitsMap = asMapOrEmpty(ownYaml(root, 'limits'));
  for (const key of ['maxLaneInvocations', 'maxLaneTokens', 'maxDailyInvocations', 'maxDailyTokens'] as const) {
    const raw = ownYaml(root, key) ?? (limitsMap ? ownYaml(limitsMap, key) : undefined);
    if (typeof raw === 'number' && Number.isFinite(raw) && raw >= 1) {
      config[key] = Math.floor(raw);
    }
  }
  const autoCreate = ownYaml(root, 'autoCreate');
  config.autoCreate = autoCreate === false ? false : true;
  return config;
}

function asMapOrEmpty(value: Yaml | undefined): { [key: string]: Yaml } | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  return value;
}

export function configCandidates(checkout: string): string[] {
  const root = assertSafePath(checkout, 'checkout');
  return CONFIG_FILES.map((name) => join(root, name));
}

export function globalConfigCandidates(home: string): string[] {
  const root = assertSafePath(home, 'home');
  return GLOBAL_CONFIG_FILES.map((name) => join(root, '.solosteward', name));
}

async function exists(path: string): Promise<boolean> {
  try {
    await access(path, constants.F_OK);
    return true;
  } catch {
    return false;
  }
}

export async function findConfigPath(checkout: string): Promise<string | null> {
  for (const path of configCandidates(checkout)) {
    if (await exists(path)) return path;
  }
  return null;
}

export async function findGlobalConfigPath(home: string): Promise<string | null> {
  for (const path of globalConfigCandidates(home)) {
    if (await exists(path)) return path;
  }
  return null;
}

export function globalConfigFromDocument(value: Yaml): GlobalConfig {
  const root = asMap(value, 'global config');
  const roles = asMapOrEmpty(ownYaml(root, 'roles'));
  const supervisor = readRole(
    asMapOrEmpty(roles ? ownYaml(roles, 'supervisor') : undefined) ?? asMapOrEmpty(ownYaml(root, 'supervisor')),
  );
  const fallbackChain = parseFallbackChain(ownYaml(root, 'fallbackChain'));
  const out: GlobalConfig = {};
  if (hasRoleConfig(supervisor)) out.supervisor = supervisor;
  if (fallbackChain) out.fallbackChain = fallbackChain;
  return out;
}

export async function loadGlobalConfig(home: string): Promise<GlobalConfig> {
  const path = await findGlobalConfigPath(home);
  if (!path) return {};
  const text = await readFile(path, 'utf8');
  return globalConfigFromDocument(parseConfigDocument(text));
}

function supervisorFromProject(projectConfig: unknown): unknown {
  if (!isDataRecord(projectConfig)) return undefined;
  const roles = readOwn(projectConfig, 'roles');
  if (!isDataRecord(roles)) return undefined;
  return readOwn(roles, 'supervisor');
}

function supervisorFromGlobal(globalConfig: unknown): unknown {
  if (!isDataRecord(globalConfig)) return undefined;
  return readOwn(globalConfig, 'supervisor');
}

export function resolveSupervisorRole(
  projectConfig?: ProjectConfig,
  globalConfig?: GlobalConfig,
): RoleConfig | undefined {
  const projectSupervisor = supervisorFromProject(projectConfig);
  if (hasRoleConfig(projectSupervisor)) return projectSupervisor;
  const globalSupervisor = supervisorFromGlobal(globalConfig);
  if (hasRoleConfig(globalSupervisor)) return globalSupervisor;
  return undefined;
}

export async function loadProjectConfig(checkout: string): Promise<ProjectConfig> {
  const path = await findConfigPath(checkout);
  if (!path) throw new Error('missing .solosteward.yml');
  const text = await readFile(path, 'utf8');
  return projectConfigFromDocument(parseConfigDocument(text));
}

function yamlQuote(value: string): string {
  if (typeof value !== 'string') return '""';
  if (
    /[:#\n\r\t"\\']/.test(value) ||
    value === '' ||
    value === '[]' ||
    value === 'true' ||
    value === 'false' ||
    value === 'null' ||
    value === '~' ||
    value === '-' ||
    value.startsWith('- ') ||
    value.startsWith(' ') ||
    value.endsWith(' ') ||
    /^-?\d+$/.test(value)
  ) {
    return JSON.stringify(value);
  }
  return value;
}

function pushOptionalRoleFields(lines: string[], role: unknown, fieldIndent: string): void {
  if (!isDataRecord(role)) return;
  const harness = readOwn(role, 'harness');
  if (typeof harness === 'string' && harness) lines.push(`${fieldIndent}harness: ${yamlQuote(harness)}`);
  const model = readOwn(role, 'model');
  if (typeof model === 'string' && model) lines.push(`${fieldIndent}model: ${yamlQuote(model)}`);
  const effort = readOwn(role, 'effort');
  if (typeof effort === 'string' && effort) lines.push(`${fieldIndent}effort: ${yamlQuote(effort)}`);
  const command = readOwn(role, 'command');
  if (typeof command === 'string' && command) lines.push(`${fieldIndent}command: ${yamlQuote(command)}`);
  if (readOwn(role, 'jsonSchema') === true) lines.push(`${fieldIndent}jsonSchema: true`);
}

function emitRole(name: string, role: unknown): string[] {
  const rec = isDataRecord(role) ? role : undefined;
  const lines = [
    `  ${name}:`,
    `    harness: ${yamlQuote(rec ? ownString(rec, 'harness') : '')}`,
    `    model: ${yamlQuote(rec ? ownString(rec, 'model') : '')}`,
  ];
  if (!rec) return lines;
  const effort = ownString(rec, 'effort');
  if (effort) lines.push(`    effort: ${yamlQuote(effort)}`);
  const command = ownString(rec, 'command');
  if (command) lines.push(`    command: ${yamlQuote(command)}`);
  if (readOwn(rec, 'jsonSchema') === true) lines.push('    jsonSchema: true');
  return lines;
}

function formatStringList(lines: string[], key: string, raw: unknown): void {
  const items = Array.isArray(raw) ? raw.filter((item): item is string => typeof item === 'string') : [];
  if (items.length) {
    lines.push(`${key}:`, ...items.map((item) => `  - ${yamlQuote(item)}`));
  } else {
    lines.push(`${key}: []`);
  }
}

function pushFallbackChain(lines: string[], raw: unknown): void {
  if (!Array.isArray(raw) || raw.length === 0) return;
  const entries: string[] = [];
  for (const entry of raw) {
    if (!isDataRecord(entry)) continue;
    const harness = readOwn(entry, 'harness');
    const model = readOwn(entry, 'model');
    if (typeof harness !== 'string' || typeof model !== 'string') continue;
    entries.push(`  - harness: ${yamlQuote(harness)}`);
    entries.push(`    model: ${yamlQuote(model)}`);
    const effort = readOwn(entry, 'effort');
    if (typeof effort === 'string' && effort) entries.push(`    effort: ${yamlQuote(effort)}`);
    const command = readOwn(entry, 'command');
    if (typeof command === 'string' && command) entries.push(`    command: ${yamlQuote(command)}`);
    if (readOwn(entry, 'jsonSchema') === true) entries.push('    jsonSchema: true');
  }
  if (entries.length) lines.push('fallbackChain:', ...entries);
}

function pushProfiles(lines: string[], raw: unknown): void {
  if (!isDataRecord(raw)) return;
  const blocks: string[] = [];
  for (const profileName of ['standard', 'deep'] as const) {
    const profile = readOwn(raw, profileName);
    if (!isDataRecord(profile)) continue;
    const body: string[] = [];
    pushOptionalRoleFields(body, profile, '    ');
    const roles = readOwn(profile, 'roles');
    if (isDataRecord(roles)) {
      const roleBlocks: string[] = [];
      for (const roleName of ['implementer', 'reviewer', 'fixer', 'splitter'] as const) {
        const entry = readOwn(roles, roleName);
        if (!isDataRecord(entry)) continue;
        const roleLines = [`      ${roleName}:`];
        pushOptionalRoleFields(roleLines, entry, '        ');
        roleBlocks.push(...roleLines);
      }
      if (roleBlocks.length) body.push('    roles:', ...roleBlocks);
    }
    if (body.length) blocks.push(`  ${profileName}:`, ...body);
  }
  if (blocks.length) lines.push('profiles:', ...blocks);
}

export function formatProjectConfig(config: ProjectConfig): string {
  if (!isDataRecord(config)) {
    throw new Error(`config must be an object (${describe(config)})`);
  }
  const checkCommand = readOwn(config, 'checkCommand');
  const lanesRaw = readOwn(config, 'lanes');
  const lanes = typeof lanesRaw === 'number' && Number.isFinite(lanesRaw) ? lanesRaw : DEFAULT_LANES;
  const lines = [
    `checkCommand: ${yamlQuote(typeof checkCommand === 'string' ? checkCommand : '')}`,
    `lanes: ${lanes}`,
  ];
  formatStringList(lines, 'sensitivePaths', readOwn(config, 'sensitivePaths'));
  formatStringList(lines, 'requiredChecks', readOwn(config, 'requiredChecks'));
  lines.push(`pinAfterMerge: ${readOwn(config, 'pinAfterMerge') === true ? 'true' : 'false'}`);
  lines.push(`autoCreate: ${readOwn(config, 'autoCreate') === false ? 'false' : 'true'}`);
  for (const key of ['implementTimeoutSec', 'fixTimeoutSec', 'reviewTimeoutSec', 'maxLaneInvocations', 'maxLaneTokens', 'maxDailyInvocations', 'maxDailyTokens'] as const) {
    const val = readOwn(config, key);
    if (typeof val === 'number' && Number.isFinite(val) && val > 0) lines.push(`${key}: ${Math.floor(val)}`);
  }
  const fallbackModel = readOwn(config, 'fallbackModel');
  if (typeof fallbackModel === 'string' && fallbackModel) lines.push(`fallbackModel: ${yamlQuote(fallbackModel)}`);
  const escalationModel = readOwn(config, 'escalationModel');
  if (typeof escalationModel === 'string' && escalationModel) lines.push(`escalationModel: ${yamlQuote(escalationModel)}`);
  pushFallbackChain(lines, readOwn(config, 'fallbackChain'));
  lines.push('roles:');
  const roles = readOwn(config, 'roles');
  const roleMap = isDataRecord(roles) ? roles : undefined;
  for (const name of ['implementer', 'reviewer', 'fixer', 'splitter'] as const) {
    lines.push(...emitRole(name, roleMap ? readOwn(roleMap, name) : undefined));
  }
  const supervisor = roleMap ? readOwn(roleMap, 'supervisor') : undefined;
  if (hasRoleConfig(supervisor)) lines.push(...emitRole('supervisor', supervisor));
  pushProfiles(lines, readOwn(config, 'profiles'));
  lines.push('');
  return lines.join('\n');
}

export async function writeProjectConfig(checkout: string, config: ProjectConfig): Promise<string> {
  const root = assertSafePath(checkout, 'checkout');
  const body = formatProjectConfig(config);
  const path = join(root, '.solosteward.yml');
  await writeFile(path, body);
  return path;
}

function asRecord(value: unknown): Record<string, unknown> {
  return isDataRecord(value) ? value : {};
}

function ownStringList(record: object, key: string): string[] {
  const value = readOwn(record, key);
  if (!Array.isArray(value)) return [];
  return value.filter((item): item is string => typeof item === 'string');
}

export function projectConfigFromSettings(raw: unknown): ProjectConfig {
  const settings = asRecord(raw);
  const e2e = asRecord(readOwn(settings, 'e2e'));
  const merge = asRecord(readOwn(settings, 'merge'));
  const roles = asRecord(readOwn(settings, 'roles'));
  const upgrade = asRecord(readOwn(settings, 'upgrade'));
  const config = defaultProjectConfig();
  config.checkCommand = ownString(e2e, 'command');
  const required = ownStringList(merge, 'requiredChecks');
  const checkName = ownString(e2e, 'checkName');
  config.requiredChecks = required.length ? required : (checkName ? [checkName] : []);
  config.sensitivePaths = ownStringList(merge, 'safetyPaths');
  const read = (name: LaneRoleName | 'supervisor'): RoleConfig => {
    const row = readOwn(roles, name);
    if (!isDataRecord(row)) return emptyRole();
    return applyHarnessPreset({
      harness: ownString(row, 'harness'),
      model: ownString(row, 'model'),
    });
  };
  config.roles.implementer = read('implementer');
  config.roles.reviewer = read('reviewer');
  config.roles.fixer = read('fixer');
  config.roles.splitter = { ...config.roles.implementer };
  const supervisor = read('supervisor');
  if (hasRoleConfig(supervisor)) config.roles.supervisor = supervisor;
  config.pinAfterMerge = readOwn(upgrade, 'follow') === true;
  return config;
}

/** Copy `.roundtable/settings.json` into `.solosteward.yml` once. Returns true when it wrote the file. */
export async function migrateWorkspaceSettings(checkout: string): Promise<boolean> {
  const root = assertSafePath(checkout, 'checkout');
  if (await findConfigPath(root)) return false;
  const settingsPath = join(root, '.roundtable', 'settings.json');
  let text: string;
  try {
    text = await readFile(settingsPath, 'utf8');
  } catch {
    return false;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return false;
  }
  const config = projectConfigFromSettings(parsed);
  await writeProjectConfig(root, config);
  return true;
}
