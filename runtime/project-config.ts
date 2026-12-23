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
 */
export const HARNESS_PRESETS: Record<string, string> = {
  claude: `sh -c 'claude -p "$(cat "{promptFile}")" --model "{model}" --add-dir "{worktree}" --output-format json --permission-mode bypassPermissions'`,
  codex: `sh -c 'cat "{promptFile}" | codex exec -m "{model}" -C "{worktree}" --full-auto -'`,
  pi: `sh -c 'cd "{worktree}" && if [ -n "{effort}" ]; then pi -p --no-session --model "{model}" --thinking "{effort}" "@{promptFile}"; else pi -p --no-session --model "{model}" "@{promptFile}"; fi'`,
};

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

function emptyRole(): RoleConfig {
  return { harness: '', model: '' };
}

function hasRoleConfig(role: RoleConfig | undefined): role is RoleConfig {
  if (!role) return false;
  return Boolean(role.harness || role.model || role.effort || role.command || role.jsonSchema);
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
  if (/^-?\d+$/.test(scalar)) return Number(scalar);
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
  if (!map || !Object.hasOwn(map, key)) return undefined;
  return (map as { [key: string]: Yaml })[key];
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
  if (!Object.hasOwn(HARNESS_PRESETS, role.harness)) return role;
  const preset = HARNESS_PRESETS[role.harness];
  return {
    ...role,
    harness: 'command',
    command: role.command || preset,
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
  return config;
}

function asMapOrEmpty(value: Yaml | undefined): { [key: string]: Yaml } | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  return value;
}

export function configCandidates(checkout: string): string[] {
  return CONFIG_FILES.map((name) => join(checkout, name));
}

export function globalConfigCandidates(home: string): string[] {
  return GLOBAL_CONFIG_FILES.map((name) => join(home, '.solosteward', name));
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

export function resolveSupervisorRole(
  projectConfig?: ProjectConfig,
  globalConfig?: GlobalConfig,
): RoleConfig | undefined {
  if (hasRoleConfig(projectConfig?.roles.supervisor)) return projectConfig.roles.supervisor;
  if (hasRoleConfig(globalConfig?.supervisor)) return globalConfig.supervisor;
  return undefined;
}

export async function loadProjectConfig(checkout: string): Promise<ProjectConfig> {
  const path = await findConfigPath(checkout);
  if (!path) throw new Error('missing .solosteward.yml');
  const text = await readFile(path, 'utf8');
  return projectConfigFromDocument(parseConfigDocument(text));
}

function yamlQuote(value: string): string {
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

function emitRole(name: string, role: RoleConfig): string[] {
  const lines = [`  ${name}:`, `    harness: ${yamlQuote(role.harness)}`, `    model: ${yamlQuote(role.model)}`];
  if (role.effort) lines.push(`    effort: ${yamlQuote(role.effort)}`);
  if (role.command) lines.push(`    command: ${yamlQuote(role.command)}`);
  if (role.jsonSchema) lines.push('    jsonSchema: true');
  return lines;
}

export function formatProjectConfig(config: ProjectConfig): string {
  const lines = [
    `checkCommand: ${yamlQuote(config.checkCommand)}`,
    `lanes: ${config.lanes}`,
    ...(config.sensitivePaths.length
      ? ['sensitivePaths:', ...config.sensitivePaths.map((p) => `  - ${yamlQuote(p)}`)]
      : ['sensitivePaths: []']),
    ...(config.requiredChecks.length
      ? ['requiredChecks:', ...config.requiredChecks.map((p) => `  - ${yamlQuote(p)}`)]
      : ['requiredChecks: []']),
    `pinAfterMerge: ${config.pinAfterMerge ? 'true' : 'false'}`,
  ];
  for (const key of ['implementTimeoutSec', 'fixTimeoutSec', 'reviewTimeoutSec', 'maxLaneInvocations', 'maxLaneTokens', 'maxDailyInvocations', 'maxDailyTokens'] as const) {
    const val = config[key];
    if (typeof val === 'number' && Number.isFinite(val) && val > 0) lines.push(`${key}: ${Math.floor(val)}`);
  }
  if (config.fallbackModel) lines.push(`fallbackModel: ${yamlQuote(config.fallbackModel)}`);
  if (config.escalationModel) lines.push(`escalationModel: ${yamlQuote(config.escalationModel)}`);
  if (config.fallbackChain?.length) {
    lines.push('fallbackChain:');
    for (const entry of config.fallbackChain) {
      lines.push(`  - harness: ${yamlQuote(entry.harness)}`);
      lines.push(`    model: ${yamlQuote(entry.model)}`);
      if (entry.effort) lines.push(`    effort: ${yamlQuote(entry.effort)}`);
      if (entry.command) lines.push(`    command: ${yamlQuote(entry.command)}`);
      if (entry.jsonSchema) lines.push('    jsonSchema: true');
    }
  }
  lines.push('roles:');
  for (const name of ['implementer', 'reviewer', 'fixer', 'splitter'] as const) {
    lines.push(...emitRole(name, config.roles[name]));
  }
  if (hasRoleConfig(config.roles.supervisor)) {
    lines.push(...emitRole('supervisor', config.roles.supervisor));
  }
  if (config.profiles && (config.profiles.standard || config.profiles.deep)) {
    lines.push('profiles:');
    for (const profileName of ['standard', 'deep'] as const) {
      const profile = config.profiles[profileName];
      if (!profile) continue;
      lines.push(`  ${profileName}:`);
      if (profile.harness) lines.push(`    harness: ${yamlQuote(profile.harness)}`);
      if (profile.model) lines.push(`    model: ${yamlQuote(profile.model)}`);
      if (profile.effort) lines.push(`    effort: ${yamlQuote(profile.effort)}`);
      if (profile.command) lines.push(`    command: ${yamlQuote(profile.command)}`);
      if (profile.jsonSchema) lines.push('    jsonSchema: true');
      if (profile.roles) {
        const roleNames = (['implementer', 'reviewer', 'fixer', 'splitter'] as const).filter(
          (n) => profile.roles?.[n],
        );
        if (roleNames.length) {
          lines.push('    roles:');
          for (const roleName of roleNames) {
            const entry = profile.roles[roleName]!;
            lines.push(`      ${roleName}:`);
            if (entry.harness) lines.push(`        harness: ${yamlQuote(entry.harness)}`);
            if (entry.model) lines.push(`        model: ${yamlQuote(entry.model)}`);
            if (entry.effort) lines.push(`        effort: ${yamlQuote(entry.effort)}`);
            if (entry.command) lines.push(`        command: ${yamlQuote(entry.command)}`);
            if (entry.jsonSchema) lines.push('        jsonSchema: true');
          }
        }
      }
    }
  }
  lines.push('');
  return lines.join('\n');
}

export async function writeProjectConfig(checkout: string, config: ProjectConfig): Promise<string> {
  const path = join(checkout, '.solosteward.yml');
  await writeFile(path, formatProjectConfig(config));
  return path;
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {};
}

export function projectConfigFromSettings(raw: unknown): ProjectConfig {
  const settings = asRecord(raw);
  const e2e = asRecord(settings.e2e);
  const merge = asRecord(settings.merge);
  const roles = asRecord(settings.roles);
  const config = defaultProjectConfig();
  config.checkCommand = typeof e2e.command === 'string' ? e2e.command : '';
  const required = Array.isArray(merge.requiredChecks) ? merge.requiredChecks.filter((n) => typeof n === 'string') as string[] : [];
  config.requiredChecks = required.length ? required : (typeof e2e.checkName === 'string' && e2e.checkName ? [e2e.checkName] : []);
  config.sensitivePaths = Array.isArray(merge.safetyPaths) ? merge.safetyPaths.filter((n) => typeof n === 'string') as string[] : [];
  const read = (name: LaneRoleName | 'supervisor'): RoleConfig => {
    if (!Object.hasOwn(roles, name)) return emptyRole();
    const row = roles[name];
    if (!row || typeof row !== 'object' || Array.isArray(row)) return emptyRole();
    const rec = row as Record<string, unknown>;
    return applyHarnessPreset({
      harness: typeof rec.harness === 'string' ? rec.harness : '',
      model: typeof rec.model === 'string' ? rec.model : '',
    });
  };
  config.roles.implementer = read('implementer');
  config.roles.reviewer = read('reviewer');
  config.roles.fixer = read('fixer');
  config.roles.splitter = { ...config.roles.implementer };
  const supervisor = read('supervisor');
  if (hasRoleConfig(supervisor)) config.roles.supervisor = supervisor;
  const upgrade = asRecord(settings.upgrade);
  config.pinAfterMerge = upgrade.follow === true;
  return config;
}

/** Copy `.roundtable/settings.json` into `.solosteward.yml` once. Returns true when it wrote the file. */
export async function migrateWorkspaceSettings(checkout: string): Promise<boolean> {
  if (await findConfigPath(checkout)) return false;
  const settingsPath = join(checkout, '.roundtable', 'settings.json');
  let text: string;
  try {
    text = await readFile(settingsPath, 'utf8');
  } catch {
    return false;
  }
  const config = projectConfigFromSettings(JSON.parse(text));
  await writeProjectConfig(checkout, config);
  return true;
}
