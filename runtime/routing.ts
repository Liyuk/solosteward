import { readFile } from 'node:fs/promises';
import type { LaneRoleName, ProjectConfig, RoleConfig } from './project-config.ts';

export const LANE_PROFILES = Object.freeze(['standard', 'deep'] as const);
export type LaneProfile = (typeof LANE_PROFILES)[number];
export const COMPLEX_LABEL = 'ss:complex';
export const ESCALATION_FAILED_ROUNDS = 2;

/** Object.prototype or null prototype, including custom data prototypes. Built-ins are not plain. */
function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  try {
    if (
      value instanceof Date
      || value instanceof RegExp
      || value instanceof Map
      || value instanceof Set
      || value instanceof WeakMap
      || value instanceof WeakSet
      || value instanceof Number
      || value instanceof String
      || value instanceof Boolean
      || value instanceof BigInt
      || value instanceof Error
      || value instanceof Promise
    ) return false;
    return Object.prototype.toString.call(value) === '[object Object]';
  } catch {
    return false;
  }
}

/** Own-property read. Inherited keys and throwing getters are missing fields, never an unhandled TypeError. */
function readOwn(record: object, key: string): unknown {
  try {
    if (!Object.hasOwn(record, key)) return undefined;
    return (record as Record<string, unknown>)[key];
  } catch {
    return undefined;
  }
}

function safeString(value: unknown): string {
  try {
    if (typeof value === 'string') return value;
    if (typeof value === 'number' || typeof value === 'boolean' || typeof value === 'bigint' || typeof value === 'undefined') {
      return String(value);
    }
    if (typeof value === 'symbol') return Symbol.prototype.toString.call(value);
    if (value === null) return 'null';
    if (value instanceof Date) {
      const text = value.toString();
      return typeof text === 'string' ? text : 'Invalid Date';
    }
    return Object.prototype.toString.call(value);
  } catch {
    return 'unknown';
  }
}

function thrownMessage(err: unknown): string {
  try {
    if (typeof err === 'string') return err;
    if (typeof err === 'symbol') return Symbol.prototype.toString.call(err);
    if (typeof err === 'number' || typeof err === 'boolean' || typeof err === 'bigint' || typeof err === 'undefined') {
      return String(err);
    }
    if (err === null) return 'null';
    let isErr = false;
    try {
      isErr = err instanceof Error;
    } catch {
      isErr = false;
    }
    if (isErr) {
      const message = (err as Error).message;
      return typeof message === 'string' && message.length > 0 ? message : 'Error';
    }
    return Object.prototype.toString.call(err);
  } catch {
    return 'unknown error';
  }
}

export function selectLaneProfile(input: {
  labels?: readonly string[];
  failedRounds?: number;
  currentProfile?: LaneProfile;
} | null | undefined): LaneProfile {
  if (!isPlainObject(input)) return 'standard';
  const labels = readOwn(input, 'labels');
  try {
    if (Array.isArray(labels) && labels.some((label) => label === COMPLEX_LABEL || label === 'rt:complex')) {
      return 'deep';
    }
  } catch {
    // A malformed labels collection is not a complex signal.
  }
  const failedRounds = readOwn(input, 'failedRounds');
  if (
    typeof failedRounds === 'number'
    && Number.isFinite(failedRounds)
    && failedRounds >= ESCALATION_FAILED_ROUNDS
  ) {
    return 'deep';
  }
  if (readOwn(input, 'currentProfile') === 'deep') return 'deep';
  return 'standard';
}

function trimmedNonEmpty(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function ownText(record: Record<string, unknown> | undefined, key: string): string | undefined {
  if (!record) return undefined;
  return trimmedNonEmpty(readOwn(record, key));
}

function ownBoolean(record: Record<string, unknown> | undefined, key: string): boolean | undefined {
  if (!record) return undefined;
  const value = readOwn(record, key);
  return typeof value === 'boolean' ? value : undefined;
}

function ownCopy(record: Record<string, unknown>): Record<string, unknown> {
  const copy: Record<string, unknown> = {};
  let keys: string[] = [];
  try {
    keys = Object.keys(record);
  } catch {
    return copy;
  }
  for (const key of keys) {
    const value = readOwn(record, key);
    if (key === 'jsonSchema' && typeof value !== 'boolean') continue;
    copy[key] = value;
  }
  return copy;
}

export function resolveProfileRole(
  config: ProjectConfig,
  role: LaneRoleName,
  profile: LaneProfile = 'standard',
): RoleConfig {
  if (!isPlainObject(config)) throw new TypeError('config must be an object');
  const roles = readOwn(config, 'roles');
  if (!isPlainObject(roles)) throw new TypeError('config.roles must be an object');
  if (typeof role !== 'string') throw new TypeError(`config.roles is missing role "${safeString(role)}"`);
  const baseRaw = readOwn(roles, role);
  if (!isPlainObject(baseRaw)) throw new TypeError(`config.roles is missing role "${safeString(role)}"`);

  const profiles = readOwn(config, 'profiles');
  const profileCfg = isPlainObject(profiles) && typeof profile === 'string' ? readOwn(profiles, profile) : undefined;
  if (!isPlainObject(profileCfg)) return ownCopy(baseRaw) as unknown as RoleConfig;

  const applyTop = role === 'implementer' || role === 'fixer';
  const topHarness = applyTop ? ownText(profileCfg, 'harness') : undefined;
  const topModel = applyTop ? ownText(profileCfg, 'model') : undefined;
  const topEffort = applyTop ? ownText(profileCfg, 'effort') : undefined;
  const topCommand = applyTop ? ownText(profileCfg, 'command') : undefined;
  const topJson = applyTop ? ownBoolean(profileCfg, 'jsonSchema') : undefined;

  const roleMap = readOwn(profileCfg, 'roles');
  const roleOverrideRaw = isPlainObject(roleMap) ? readOwn(roleMap, role) : undefined;
  const roleOverride = isPlainObject(roleOverrideRaw) ? roleOverrideRaw : undefined;

  const merged: Record<string, unknown> = {
    harness: ownText(roleOverride, 'harness') ?? topHarness ?? readOwn(baseRaw, 'harness'),
    model: ownText(roleOverride, 'model') ?? topModel ?? readOwn(baseRaw, 'model'),
  };
  const effort = ownText(roleOverride, 'effort') ?? topEffort ?? readOwn(baseRaw, 'effort');
  if (effort) merged.effort = effort;
  const command = ownText(roleOverride, 'command') ?? topCommand ?? readOwn(baseRaw, 'command');
  if (command) merged.command = command;
  const jsonSchema = ownBoolean(roleOverride, 'jsonSchema') ?? topJson ?? ownBoolean(baseRaw, 'jsonSchema');
  if (jsonSchema === true) merged.jsonSchema = true;
  return merged as unknown as RoleConfig;
}

export const ROLES = Object.freeze(['chief', 'researcher', 'developer', 'fixer', 'reviewer', 'verifier', 'security'] as const);
export const TIERS = Object.freeze(['economy', 'standard', 'strong'] as const);
// Legacy names resolve to a canonical role; the canonical names resolve to themselves.
export const ROLE_ALIASES: Readonly<Record<string, CanonicalRole>> = Object.freeze(Object.assign(Object.create(null), {
  ...Object.fromEntries(ROLES.map((role) => [role, role])),
  'opus-fix': 'fixer',
  xcheck: 'reviewer', crosscheck: 'reviewer', 'cross-reviewer': 'reviewer',
  decider: 'verifier', acceptor: 'verifier', tester: 'verifier',
  threat: 'security', exploit: 'security', 'threat-modeler': 'security', 'red-teamer': 'security',
}));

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
function fail(message: unknown): never { throw new RoutingError(message); }
const nonEmpty = (value: unknown): value is string => typeof value === 'string' && value.trim().length > 0;

export class RoutingError extends Error {
  code: string;

  constructor(message: unknown) {
    super(`routing ${safeString(message)}`);
    this.name = 'RoutingError';
    this.code = 'ROUTING_INVALID';
  }
}

export function resolveRole(name: string): CanonicalRole {
  if (typeof name !== 'string' || !Object.hasOwn(ROLE_ALIASES, name)) fail(`unknown role "${safeString(name)}"`);
  return ROLE_ALIASES[name];
}

/** Rename legacy role keys to canonical names in `roles`, in place. Two keys for one role are an error. */
export function canonicalizeRoles<T>(roles: Record<string, T>, where: unknown): Record<CanonicalRole, T> {
  if (!isPlainObject(roles)) fail(`${safeString(where)} roles must be an object`);
  let entries: [string, T][];
  try {
    entries = Object.entries(roles) as [string, T][];
  } catch {
    fail(`${safeString(where)} roles must be an object`);
  }
  const canonical: Record<string, T> = {};
  for (const [name, entry] of entries) {
    const role = resolveRole(name);
    if (Object.hasOwn(canonical, role)) fail(`${safeString(where)} has more than one key for role "${role}"`);
    canonical[role] = entry;
  }
  try {
    for (const name of Object.keys(roles)) delete roles[name];
    return Object.assign(roles, canonical) as Record<CanonicalRole, T>;
  } catch {
    fail(`${safeString(where)} roles must be an object`);
  }
}

/** Validate the single role-to-model routing table, canonicalizing legacy role keys in place, and return it. */
export function validateRouting(config: unknown): RoutingConfig {
  if (!isPlainObject(config)) fail('configuration must be an object');
  if (readOwn(config, 'version') !== 1) fail('version must be 1');
  const windows = readOwn(config, 'windows');
  if (!Array.isArray(windows) || windows.length === 0) fail('windows must be a non-empty array');

  const seen = new Set<string>();
  let previous: { id: string; from: number; to: number } | undefined;
  for (const rawWindow of windows) {
    if (!isPlainObject(rawWindow)) fail('each window must be an object');
    const id = readOwn(rawWindow, 'id');
    if (!nonEmpty(id)) fail('each window requires a non-empty id');
    const windowId = id.trim();
    if (seen.has(windowId)) fail(`window "${windowId}" is duplicated`);
    seen.add(windowId);

    const fromRaw = readOwn(rawWindow, 'from');
    const toRaw = readOwn(rawWindow, 'to');
    if (!nonEmpty(fromRaw) || !nonEmpty(toRaw)) fail(`window "${id}" requires valid ISO from/to timestamps`);
    const from = Date.parse(fromRaw);
    const to = Date.parse(toRaw);
    if (Number.isNaN(from) || Number.isNaN(to)) fail(`window "${id}" requires valid ISO from/to timestamps`);
    if (!(from < to)) fail(`window "${id}" requires from < to`);
    if (previous && from < previous.from) fail(`windows must be sorted by from; "${id}" starts before "${previous.id}"`);
    if (previous && from < previous.to) fail(`windows "${previous.id}" and "${id}" overlap`);
    previous = { id, from, to };

    const roles = readOwn(rawWindow, 'roles');
    if (!isPlainObject(roles)) fail(`window "${id}" requires roles`);
    canonicalizeRoles(roles, `window "${id}"`);
    for (const role of ROLES) if (!Object.hasOwn(roles, role)) fail(`window "${windowId}" is missing role "${role}"`);

    const parsed = new Map<CanonicalRole, RoutingTier>();
    for (const role of ROLES) {
      const entry = readOwn(roles, role);
      if (!isPlainObject(entry)) fail(`window "${id}" role "${role}" must be an object`);
      if (!nonEmpty(readOwn(entry, 'harness'))) fail(`window "${id}" role "${role}" requires a non-empty harness`);
      if (!nonEmpty(readOwn(entry, 'model'))) fail(`window "${id}" role "${role}" requires a non-empty model`);
      const tier = readOwn(entry, 'tier');
      if (typeof tier !== 'string' || !TIERS.includes(tier as RoutingTier)) {
        fail(`window "${id}" role "${role}" requires tier one of ${TIERS.join(', ')}`);
      }
      parsed.set(role, tier as RoutingTier);
    }
    const developerTier = parsed.get('developer');
    if (developerTier === undefined) fail(`window "${windowId}" is missing role "developer"`);
    for (const role of ['reviewer', 'fixer'] as const) {
      const tier = parsed.get(role);
      if (tier === undefined || rank(tier) < rank(developerTier)) {
        fail(`window "${id}" role "${role}" tier must be >= developer tier`);
      }
    }
    if (parsed.get('reviewer') !== 'strong') fail(`window "${id}" role "reviewer" tier must be strong`);
  }
  return config as unknown as RoutingConfig;
}

export async function loadRouting(file: string): Promise<RoutingConfig> {
  if (typeof file !== 'string' || file.includes('\0') || file.trim() === '') {
    fail('path must be a non-empty string without NUL');
  }
  let text: string;
  try {
    const raw: unknown = await readFile(file, 'utf8');
    if (typeof raw !== 'string') fail(`cannot read ${file}: ${safeString(raw)}`);
    text = raw;
  } catch (error: unknown) {
    if (error instanceof RoutingError) throw error;
    fail(`cannot read ${file}: ${thrownMessage(error)}`);
  }
  let config: unknown;
  try { config = JSON.parse(text); } catch (error: unknown) { fail(`invalid JSON in ${file}: ${thrownMessage(error)}`); }
  return validateRouting(config);
}

function parseTimestamp(now: unknown): number {
  let time = Number.NaN;
  try {
    if (typeof now === 'symbol' || now instanceof Number || now instanceof String || now instanceof Boolean) {
      fail(`invalid timestamp: ${safeString(now)}`);
    }
    time = new Date(now as number | string | Date).getTime();
  } catch (error: unknown) {
    if (error instanceof RoutingError) throw error;
    fail(`invalid timestamp: ${safeString(now)}`);
  }
  if (!Number.isFinite(time)) fail(`invalid timestamp: ${safeString(now)}`);
  return time;
}

export function activeWindow(config: RoutingConfig, now: number | string | Date): RoutingWindow {
  if (!isPlainObject(config)) fail('configuration must be an object');
  const windows = readOwn(config, 'windows');
  if (!Array.isArray(windows)) fail('windows must be an array');
  const time = parseTimestamp(now);
  let window: unknown;
  try {
    window = windows.find((item) => {
      if (!isPlainObject(item)) return false;
      const fromRaw = readOwn(item, 'from');
      const toRaw = readOwn(item, 'to');
      if (typeof fromRaw !== 'string' || typeof toRaw !== 'string') return false;
      const from = Date.parse(fromRaw);
      const to = Date.parse(toRaw);
      return from <= time && time < to;
    });
  } catch (error: unknown) {
    if (error instanceof RoutingError) throw error;
    fail('windows must be an array');
  }
  if (!isPlainObject(window)) fail(`no routing window covers ${new Date(time).toISOString()}`);
  return window as unknown as RoutingWindow;
}

export function routingFacts(config: RoutingConfig, now: number | string | Date): RoutingFacts {
  const window = activeWindow(config, now);
  if (!isPlainObject(window)) fail('routing window must be an object');
  const id = readOwn(window, 'id');
  const roles = readOwn(window, 'roles');
  if (typeof id !== 'string' || !isPlainObject(roles)) fail('routing window requires id and roles');
  return { window: id, roles: roles as RoutingFacts['roles'] };
}

function assertRoutingFacts(facts: unknown): RoutingFacts {
  if (!isPlainObject(facts)) fail('routing facts must be an object');
  const roles = readOwn(facts, 'roles');
  if (!isPlainObject(roles)) fail('routing facts require roles');
  for (const role of ROLES) {
    if (!Object.hasOwn(roles, role)) fail(`routing facts missing role "${role}"`);
    const entry = readOwn(roles, role);
    if (!isPlainObject(entry)) fail(`routing facts role "${role}" must be an object`);
    if (
      typeof readOwn(entry, 'harness') !== 'string'
      || typeof readOwn(entry, 'model') !== 'string'
      || typeof readOwn(entry, 'tier') !== 'string'
    ) {
      fail(`routing facts role "${role}" requires harness, model, and tier`);
    }
  }
  return facts as unknown as RoutingFacts;
}

export function formatRoutingFacts(facts: RoutingFacts): string {
  const valid = assertRoutingFacts(facts);
  if (!isPlainObject(valid.roles)) fail('routing facts require roles');
  return [
    '## Routing for this run',
    '',
    ...ROLES.map((role) => {
      const entry = readOwn(valid.roles, role);
      const record = isPlainObject(entry) ? entry : {};
      return `- ${role}: harness=${safeString(readOwn(record, 'harness'))} model=${safeString(readOwn(record, 'model'))} tier=${safeString(readOwn(record, 'tier'))}`;
    }),
    '',
    'A receipt naming the routed model for its role is expected and allowed; do not stop, ask, or refuse because a task ran on it. Only a model absent from this block is a configuration error to report and continue around.',
  ].join('\n');
}

export function renderRolePrompt(promptText: string, facts: RoutingFacts): string {
  if (typeof promptText !== 'string') throw new TypeError('promptText must be a string');
  return `${promptText.trimEnd()}\n\n${formatRoutingFacts(facts)}\n`;
}

const ROUTE_ENV = Object.freeze(Object.assign(Object.create(null), {
  chief: ['RT_CHIEF_MODEL', 'RT_MODEL'],
  development: ['RT_DEVELOPER_MODEL', 'RT_MODEL'],
  review: ['RT_REVIEWER_MODEL', 'RT_MODEL'],
  verification: ['RT_VERIFICATION_MODEL', 'RT_MODEL'],
  escalation: ['RT_DECIDER_MODEL'],
  'cross-check': ['RT_CROSSCHECK_MODEL'],
}));
const MODEL_ID = /^[a-zA-Z0-9][a-zA-Z0-9._/-]*$/;

export function escalationAttemptBudget(env: NodeJS.ProcessEnv = process.env): number {
  if (!isPlainObject(env)) return 2;
  const raw = readOwn(env, 'RT_DECIDE_MAX');
  if (raw === undefined) return 2;
  if (typeof raw !== 'string') throw new TypeError('RT_DECIDE_MAX must be a positive integer');
  const budget = Number(raw);
  if (!Number.isSafeInteger(budget) || budget < 1) throw new TypeError('RT_DECIDE_MAX must be a positive integer');
  return budget;
}

export function createModelRouter(env: NodeJS.ProcessEnv = process.env): (workType: string) => string {
  if (!isPlainObject(env)) throw new TypeError('RT_ALLOWED_MODELS must contain valid model identifiers');
  // The deployment must name its approved model IDs explicitly; there are no built-in defaults.
  const rawAllowed = readOwn(env, 'RT_ALLOWED_MODELS');
  if (rawAllowed !== undefined && typeof rawAllowed !== 'string') {
    throw new TypeError('RT_ALLOWED_MODELS must contain valid model identifiers');
  }
  const allowed = (typeof rawAllowed === 'string' ? rawAllowed : '').split(',').map((model) => model.trim());
  if (!allowed.length || allowed.some((model) => !MODEL_ID.test(model) || model.toLowerCase().includes(['hai', 'ku'].join('')))) {
    throw new TypeError('RT_ALLOWED_MODELS must contain valid model identifiers');
  }
  const routes = Object.create(null) as Record<string, string>;
  for (const type of Object.keys(ROUTE_ENV)) {
    const keys = ROUTE_ENV[type] as readonly string[];
    const key = keys.find((name) => readOwn(env, name) !== undefined);
    const raw = key ? readOwn(env, key) : undefined;
    const model = typeof raw === 'string' ? raw.trim() : '';
    if (!model || !allowed.includes(model)) {
      throw new TypeError(`A valid model must be configured for ${type} via ${keys.join(' or ')}`);
    }
    routes[type] = model;
  }
  return (workType: string): string => {
    if (typeof workType !== 'string' || !Object.hasOwn(routes, workType)) {
      throw new TypeError(`Unknown work type: ${safeString(workType)}`);
    }
    return routes[workType];
  };
}
