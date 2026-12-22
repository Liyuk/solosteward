import { readFile } from 'node:fs/promises';
import type { LaneRoleName, ProjectConfig, RoleConfig } from './project-config.ts';

export const LANE_PROFILES = ['standard', 'deep'] as const;
export type LaneProfile = (typeof LANE_PROFILES)[number];
export const COMPLEX_LABEL = 'ss:complex';
export const ESCALATION_FAILED_ROUNDS = 2;

export function selectLaneProfile(input: {
  labels?: readonly string[];
  failedRounds?: number;
  currentProfile?: LaneProfile;
}): LaneProfile {
  if (input.labels?.some((label) => label === COMPLEX_LABEL || label === 'rt:complex')) {
    return 'deep';
  }
  if (
    typeof input.failedRounds === 'number'
    && Number.isFinite(input.failedRounds)
    && input.failedRounds >= ESCALATION_FAILED_ROUNDS
  ) {
    return 'deep';
  }
  if (input.currentProfile === 'deep') {
    return 'deep';
  }
  return 'standard';
}

function trimmedNonEmpty(value: string | undefined): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

export function resolveProfileRole(
  config: ProjectConfig,
  role: LaneRoleName,
  profile: LaneProfile = 'standard',
): RoleConfig {
  const base = config.roles[role];
  const profileCfg = config.profiles?.[profile];
  if (!profileCfg) return { ...base };

  const topHarness = trimmedNonEmpty(profileCfg.harness);
  const topModel = trimmedNonEmpty(profileCfg.model);
  const topEffort = trimmedNonEmpty(profileCfg.effort);
  const topCommand = trimmedNonEmpty(profileCfg.command);

  const topOverride: Partial<RoleConfig> | undefined =
    role === 'implementer' || role === 'fixer'
      ? {
          ...(topHarness ? { harness: topHarness } : {}),
          ...(topModel ? { model: topModel } : {}),
          ...(topEffort ? { effort: topEffort } : {}),
          ...(topCommand ? { command: topCommand } : {}),
          ...(profileCfg.jsonSchema !== undefined ? { jsonSchema: profileCfg.jsonSchema } : {}),
        }
      : undefined;

  const roleOverride = profileCfg.roles?.[role];
  const merged: RoleConfig = {
    harness: trimmedNonEmpty(roleOverride?.harness) ?? topOverride?.harness ?? base.harness,
    model: trimmedNonEmpty(roleOverride?.model) ?? topOverride?.model ?? base.model,
  };
  const effort = trimmedNonEmpty(roleOverride?.effort) ?? topOverride?.effort ?? base.effort;
  if (effort) merged.effort = effort;
  const command = trimmedNonEmpty(roleOverride?.command) ?? topOverride?.command ?? base.command;
  if (command) merged.command = command;
  const jsonSchema = roleOverride?.jsonSchema ?? topOverride?.jsonSchema ?? base.jsonSchema;
  if (jsonSchema) merged.jsonSchema = jsonSchema;
  return merged;
}

export const ROLES = ['chief', 'researcher', 'developer', 'fixer', 'reviewer', 'verifier', 'security'] as const;
export const TIERS = ['economy', 'standard', 'strong'] as const;
// Legacy names resolve to a canonical role; the canonical names resolve to themselves.
export const ROLE_ALIASES: Readonly<Record<string, CanonicalRole>> = Object.freeze({
  ...Object.fromEntries(ROLES.map((role) => [role, role])),
  'opus-fix': 'fixer',
  xcheck: 'reviewer', crosscheck: 'reviewer', 'cross-reviewer': 'reviewer',
  decider: 'verifier', acceptor: 'verifier', tester: 'verifier',
  threat: 'security', exploit: 'security', 'threat-modeler': 'security', 'red-teamer': 'security',
});

export type CanonicalRole = (typeof ROLES)[number];
export type RoutingTier = (typeof TIERS)[number];

export interface RoutingRoleEntry {
  harness: string;
  model: string;
  tier: RoutingTier;
}

export interface RoutingWindow {
  id: string;
  from: string;
  to: string;
  roles: Record<CanonicalRole, RoutingRoleEntry>;
}

export interface RoutingConfig {
  version: 1;
  windows: RoutingWindow[];
}

export interface RoutingFacts {
  window: string;
  roles: Record<CanonicalRole, RoutingRoleEntry>;
}

const rank = (tier: RoutingTier): number => TIERS.indexOf(tier);
function fail(message: string): never { throw new RoutingError(message); }
const nonEmpty = (value: unknown): value is string => typeof value === 'string' && value.trim().length > 0;

export class RoutingError extends Error {
  code: string;

  constructor(message: string) {
    super(`routing ${message}`);
    this.name = 'RoutingError';
    this.code = 'ROUTING_INVALID';
  }
}

export function resolveRole(name: string): CanonicalRole {
  if (!Object.hasOwn(ROLE_ALIASES, name)) fail(`unknown role "${name}"`);
  return ROLE_ALIASES[name];
}

/** Rename legacy role keys to canonical names in `roles`, in place. Two keys for one role are an error. */
export function canonicalizeRoles<T>(roles: Record<string, T>, where: string): Record<CanonicalRole, T> {
  const canonical: Record<string, T> = {};
  for (const [name, entry] of Object.entries(roles)) {
    const role = resolveRole(name);
    if (Object.hasOwn(canonical, role)) fail(`${where} has more than one key for role "${role}"`);
    canonical[role] = entry;
  }
  for (const name of Object.keys(roles)) delete roles[name];
  return Object.assign(roles, canonical) as Record<CanonicalRole, T>;
}

/** Validate the single role-to-model routing table, canonicalizing legacy role keys in place, and return it. */
export function validateRouting(config: unknown): RoutingConfig {
  if (!config || typeof config !== 'object' || Array.isArray(config)) fail('configuration must be an object');
  const cfg = config as Record<string, unknown>;
  if (cfg.version !== 1) fail('version must be 1');
  if (!Array.isArray(cfg.windows) || cfg.windows.length === 0) fail('windows must be a non-empty array');

  const seen = new Set<string>();
  let previous: { id: string; from: number; to: number } | undefined;
  for (const rawWindow of cfg.windows) {
    if (!rawWindow || typeof rawWindow !== 'object' || Array.isArray(rawWindow)) fail('each window must be an object');
    const window = rawWindow as Record<string, unknown>;
    if (!nonEmpty(window.id)) fail('each window requires a non-empty id');
    const windowId = window.id.trim();
    if (seen.has(windowId)) fail(`window "${windowId}" is duplicated`);
    seen.add(windowId);

    const from = Date.parse(window.from as string);
    const to = Date.parse(window.to as string);
    if (!nonEmpty(window.from) || !nonEmpty(window.to) || Number.isNaN(from) || Number.isNaN(to)) {
      fail(`window "${window.id}" requires valid ISO from/to timestamps`);
    }
    if (!(from < to)) fail(`window "${window.id}" requires from < to`);
    if (previous && from < previous.from) fail(`windows must be sorted by from; "${window.id}" starts before "${previous.id}"`);
    if (previous && from < previous.to) fail(`windows "${previous.id}" and "${window.id}" overlap`);
    previous = { id: window.id, from, to };

    const roles = window.roles as Record<string, unknown> | undefined;
    if (!roles || typeof roles !== 'object' || Array.isArray(roles)) fail(`window "${window.id}" requires roles`);
    canonicalizeRoles(roles, `window "${window.id}"`);
    for (const role of ROLES) if (!Object.hasOwn(roles, role)) fail(`window "${windowId}" is missing role "${role}"`);

    for (const role of ROLES) {
      const entry = roles[role] as Record<string, unknown> | undefined;
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) fail(`window "${window.id}" role "${role}" must be an object`);
      if (!nonEmpty(entry.harness)) fail(`window "${window.id}" role "${role}" requires a non-empty harness`);
      if (!nonEmpty(entry.model)) fail(`window "${window.id}" role "${role}" requires a non-empty model`);
      if (!TIERS.includes(entry.tier as RoutingTier)) fail(`window "${window.id}" role "${role}" requires tier one of ${TIERS.join(', ')}`);
    }
    const typedRoles = roles as Record<CanonicalRole, RoutingRoleEntry>;
    for (const role of ['reviewer', 'fixer'] as const) {
      if (rank(typedRoles[role].tier) < rank(typedRoles.developer.tier)) fail(`window "${window.id}" role "${role}" tier must be >= developer tier`);
    }
    if (typedRoles.reviewer.tier !== 'strong') fail(`window "${window.id}" role "reviewer" tier must be strong`);
  }
  return config as RoutingConfig;
}

export async function loadRouting(file: string): Promise<RoutingConfig> {
  let text: string;
  try { text = await readFile(file, 'utf8'); } catch (error: unknown) { fail(`cannot read ${file}: ${(error as Error).message}`); }
  let config: unknown;
  try { config = JSON.parse(text!); } catch (error: unknown) { fail(`invalid JSON in ${file}: ${(error as Error).message}`); }
  return validateRouting(config);
}

export function activeWindow(config: RoutingConfig, now: number | string | Date): RoutingWindow {
  const time = new Date(now).getTime();
  if (!Number.isFinite(time)) fail(`invalid timestamp: ${String(now)}`);
  const window = config.windows.find((item) => Date.parse(item.from) <= time && time < Date.parse(item.to));
  if (!window) fail(`no routing window covers ${new Date(time).toISOString()}`);
  return window!;
}

export function routingFacts(config: RoutingConfig, now: number | string | Date): RoutingFacts {
  const window = activeWindow(config, now);
  return { window: window.id, roles: window.roles };
}

export function formatRoutingFacts(facts: RoutingFacts): string {
  return [
    '## Routing for this run',
    '',
    ...ROLES.map((role) => {
      const entry = facts.roles[role];
      return `- ${role}: harness=${entry.harness} model=${entry.model} tier=${entry.tier}`;
    }),
    '',
    'A receipt naming the routed model for its role is expected and allowed; do not stop, ask, or refuse because a task ran on it. Only a model absent from this block is a configuration error to report and continue around.',
  ].join('\n');
}

export function renderRolePrompt(promptText: string, facts: RoutingFacts): string {
  return `${promptText.trimEnd()}\n\n${formatRoutingFacts(facts)}\n`;
}

const ROUTE_ENV = Object.freeze({
  chief: ['RT_CHIEF_MODEL', 'RT_MODEL'],
  development: ['RT_DEVELOPER_MODEL', 'RT_MODEL'],
  review: ['RT_REVIEWER_MODEL', 'RT_MODEL'],
  verification: ['RT_VERIFICATION_MODEL', 'RT_MODEL'],
  escalation: ['RT_DECIDER_MODEL'],
  'cross-check': ['RT_CROSSCHECK_MODEL'],
});
const MODEL_ID = /^[a-zA-Z0-9][a-zA-Z0-9._/-]*$/;

export function escalationAttemptBudget(env: NodeJS.ProcessEnv = process.env): number {
  const budget = env.RT_DECIDE_MAX === undefined ? 2 : Number(env.RT_DECIDE_MAX);
  if (!Number.isSafeInteger(budget) || budget < 1) throw new TypeError('RT_DECIDE_MAX must be a positive integer');
  return budget;
}

export function createModelRouter(env: NodeJS.ProcessEnv = process.env): (workType: string) => string {
  // The deployment must name its approved model IDs explicitly; there are no built-in defaults.
  const allowed = (env.RT_ALLOWED_MODELS ?? '').split(',').map((model) => model.trim());
  if (!allowed.length || allowed.some((model) => !MODEL_ID.test(model) || model.toLowerCase().includes(['hai', 'ku'].join('')))) {
    throw new TypeError('RT_ALLOWED_MODELS must contain valid model identifiers');
  }
  const routes = Object.fromEntries(Object.entries(ROUTE_ENV).map(([type, keys]) => {
    const key = keys.find((name) => env[name] !== undefined);
    const raw = key && env[key];
    const model = typeof raw === 'string' ? raw.trim() : '';
    if (!model || !allowed.includes(model)) {
      throw new TypeError(`A valid model must be configured for ${type} via ${keys.join(' or ')}`);
    }
    return [type, model];
  }));
  return (workType: string): string => {
    if (!Object.hasOwn(routes, workType)) throw new TypeError(`Unknown work type: ${workType}`);
    return routes[workType];
  };
}
