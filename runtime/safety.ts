import { readFileSync } from 'node:fs';
import { posix as pathPosix } from 'node:path';
import type { ProjectConfig } from './project-config.ts';
import type { LaneState, ProjectState, TokenUse } from './registry.ts';

/**
 * Safety-file classification shared by the gate runner and the merge entry point.
 *
 * The gate runner derives the safety set from the gated diff and persists it; the merge entry point
 * derives it again from the live pull request's changed files. Both sides must use this module so the
 * definitions cannot drift.
 */

/** Files whose change requires recorded escalation-model approval before auto-merge. */
export const SAFETY_FILE = /^(?:\.githooks\/|.*(?:^|\/)(?:pre-push|limits|policy)(?:\.|$)|bin\/gh$|runtime\/lib\/guard[^/]*|\.github\/workflows\/|scripts\/check\.mjs$|runtime\/goals\.json$)/i;

function normalizeSafetyPath(path: string): string {
  const withSlashes = path.trim().replace(/\\/g, '/');
  if (!withSlashes) return '';
  return pathPosix.normalize(`/${withSlashes}`).replace(/^\/+/, '').replace(/\/+$/, '');
}

/** De-duplicated, sorted safety-file paths from a list of changed paths. */
export function safetyFiles(paths: unknown): string[] {
  if (!Array.isArray(paths)) throw new TypeError('Changed file paths must be an array');
  const matched = new Set<string>();
  try {
    for (const path of paths) {
      try {
        if (typeof path !== 'string') continue;
        const normalized = normalizeSafetyPath(path);
        if (!normalized) continue;
        if (SAFETY_FILE.test(normalized)) matched.add(normalized);
      } catch {
        // Skip hostile entries; a bad path must not hide the rest of the diff.
      }
    }
  } catch {
    return [...matched].sort();
  }
  return [...matched].sort();
}

export type BudgetLimits = {
  maxLaneInvocations: number;
  maxLaneTokens: number;
  maxDailyInvocations: number;
  maxDailyTokens: number;
};

const FALLBACK_BUDGET_LIMITS: BudgetLimits = {
  maxLaneInvocations: 12,
  maxLaneTokens: 500_000,
  maxDailyInvocations: 200,
  maxDailyTokens: 10_000_000,
};

/** Plain data records only. Dates, maps, regexes, and class instances are not config or state. */
function isRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  try {
    const proto = Object.getPrototypeOf(value);
    return proto === Object.prototype || proto === null;
  } catch {
    return false;
  }
}

function readField(record: object, key: string): unknown {
  try {
    return (record as Record<string, unknown>)[key];
  } catch {
    return undefined;
  }
}

function positiveIntOr(value: unknown, fallback: number): number {
  if (typeof value === 'number' && Number.isFinite(value) && value >= 1) {
    return Math.floor(value);
  }
  return fallback;
}

function positiveToken(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0;
}

/**
 * Format a lane id for a tripped-budget reason.
 * Symbol and null-prototype objects must not throw, and a missing id must not render as `undefined`.
 */
function formatLaneId(id: unknown): string {
  if (typeof id === 'string') return id;
  if (id === undefined) return 'unknown';
  if (typeof id === 'symbol') {
    try {
      return Symbol.prototype.toString.call(id);
    } catch {
      return 'unknown';
    }
  }
  try {
    const text = String(id);
    return text === 'undefined' ? 'unknown' : text;
  } catch {
    try {
      const text = Object.prototype.toString.call(id);
      return text === 'undefined' ? 'unknown' : text;
    } catch {
      return 'unknown';
    }
  }
}

/** Error messages must be strings. Symbol and null-prototype values throw inside `Error`. */
function coerceErrorMessage(reason: unknown): string {
  if (typeof reason === 'string') return reason;
  if (reason === undefined) return '';
  if (typeof reason === 'symbol') {
    try {
      return Symbol.prototype.toString.call(reason);
    } catch {
      return 'unknown';
    }
  }
  try {
    return String(reason);
  } catch {
    try {
      return Object.prototype.toString.call(reason);
    } catch {
      return 'unknown';
    }
  }
}

function budgetLimitsFromPayload(raw: unknown, fallback: BudgetLimits): BudgetLimits {
  if (!isRecord(raw)) return { ...fallback };
  return {
    maxLaneInvocations: positiveIntOr(readField(raw, 'maxLaneInvocations'), fallback.maxLaneInvocations),
    maxLaneTokens: positiveIntOr(readField(raw, 'maxLaneTokens'), fallback.maxLaneTokens),
    maxDailyInvocations: positiveIntOr(readField(raw, 'maxDailyInvocations'), fallback.maxDailyInvocations),
    maxDailyTokens: positiveIntOr(readField(raw, 'maxDailyTokens'), fallback.maxDailyTokens),
  };
}

export function defaultBudgetLimits(): BudgetLimits {
  try {
    const raw: unknown = JSON.parse(readFileSync(new URL('./defaults/limits.json', import.meta.url), 'utf8'));
    return budgetLimitsFromPayload(raw, FALLBACK_BUDGET_LIMITS);
  } catch {
    return { ...FALLBACK_BUDGET_LIMITS };
  }
}

export function resolveBudgetLimits(config?: Partial<Pick<ProjectConfig, keyof BudgetLimits>>): BudgetLimits {
  const base = defaultBudgetLimits();
  // Arrays, primitives, and non-plain objects must not be read as config.
  return budgetLimitsFromPayload(config, base);
}

export class BudgetCircuitBreakerError extends Error {
  readonly scope: 'lane' | 'daily';
  readonly metric: 'invocations' | 'tokens';
  readonly used: number;
  readonly limit: number;

  constructor(
    reason: unknown,
    scope: 'lane' | 'daily',
    metric: 'invocations' | 'tokens',
    used: number,
    limit: number,
  ) {
    super(coerceErrorMessage(reason));
    this.name = 'BudgetCircuitBreakerError';
    this.scope = scope;
    this.metric = metric;
    this.used = used;
    this.limit = limit;
  }
}

export function tokenCount(
  tokens: Pick<TokenUse, 'input' | 'output' | 'thinking' | 'cacheRead' | 'total'> | null | undefined,
): number {
  // Arrays and non-plain objects are not token records; a stray `total` index must not count.
  if (!isRecord(tokens)) return 0;
  const total = readField(tokens, 'total');
  if (typeof total === 'number' && Number.isFinite(total) && total > 0) return total;
  return positiveToken(readField(tokens, 'input'))
    + positiveToken(readField(tokens, 'output'))
    + positiveToken(readField(tokens, 'thinking'))
    + positiveToken(readField(tokens, 'cacheRead'));
}

export function sumLaneTokens(tokens: readonly TokenUse[]): number {
  if (!Array.isArray(tokens)) return 0;
  let sum = 0;
  try {
    for (const entry of tokens) sum += tokenCount(entry);
  } catch {
    return sum;
  }
  return sum;
}

function nonNegativeFinite(value: unknown): number {
  if (typeof value === 'number' && Number.isFinite(value) && value >= 0) {
    return value;
  }
  return 0;
}

function nextUtcMidnightDate(date: Date): Date {
  return new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate() + 1, 0, 0, 0, 0));
}

/** Finite timestamps can still be unusable: Date#toISOString throws, or the next UTC midnight does. */
function finiteTimestampMs(nowMs: unknown): number {
  if (typeof nowMs !== 'number' || !Number.isFinite(nowMs)) return Date.now();
  try {
    const date = new Date(nowMs);
    if (Number.isNaN(date.getTime())) return Date.now();
    const next = nextUtcMidnightDate(date);
    if (Number.isNaN(next.getTime())) return Date.now();
    // Expanded-year ISO (±8.64e15) is a valid Date but not a daily-budget key.
    const iso = date.toISOString();
    const nextIso = next.toISOString();
    if (!/^\d{4}-\d{2}-\d{2}T/.test(iso) || !/^\d{4}-\d{2}-\d{2}T00:00:00\.000Z$/.test(nextIso)) {
      return Date.now();
    }
    return nowMs;
  } catch {
    return Date.now();
  }
}

export function utcDateString(nowMs: number): string {
  try {
    return new Date(finiteTimestampMs(nowMs)).toISOString().slice(0, 10);
  } catch {
    return new Date().toISOString().slice(0, 10);
  }
}

export function nextUtcMidnightIso(nowMs: number): string {
  try {
    return nextUtcMidnightDate(new Date(finiteTimestampMs(nowMs))).toISOString();
  } catch {
    return nextUtcMidnightDate(new Date()).toISOString();
  }
}

export type BudgetCheckResult =
  | { tripped: false }
  | {
      tripped: true;
      scope: 'lane' | 'daily';
      metric: 'invocations' | 'tokens';
      used: number;
      limit: number;
      reason: string;
    };

function dailyBudgetForToday(state: unknown, today: string): Record<string, unknown> | null {
  if (!isRecord(state)) return null;
  const daily = readField(state, 'dailyBudget');
  if (!isRecord(daily) || readField(daily, 'date') !== today) return null;
  return daily;
}

export function checkDailyBudgetExhausted(
  state: ProjectState,
  config: Partial<Pick<ProjectConfig, keyof BudgetLimits>>,
  nowMs: number,
): string | null {
  const limits = resolveBudgetLimits(config);
  const today = utcDateString(nowMs);
  const daily = dailyBudgetForToday(state, today);
  const invocations = nonNegativeFinite(daily ? readField(daily, 'invocations') : undefined);
  const tokens = nonNegativeFinite(daily ? readField(daily, 'tokens') : undefined);
  if (invocations >= limits.maxDailyInvocations) {
    return `budget circuit breaker tripped (daily invocations ${invocations}/${limits.maxDailyInvocations} on ${today})`;
  }
  if (tokens >= limits.maxDailyTokens) {
    return `budget circuit breaker tripped (daily tokens ${tokens}/${limits.maxDailyTokens} on ${today})`;
  }
  return null;
}

export function checkBudgetLimits(input: {
  lane: Pick<LaneState, 'id' | 'issue' | 'tokens'>;
  state: ProjectState;
  config: Partial<Pick<ProjectConfig, keyof BudgetLimits>>;
  nowMs: number;
}): BudgetCheckResult {
  const record: Record<string, unknown> = isRecord(input) ? input : {};
  const limits = resolveBudgetLimits(readField(record, 'config') as Partial<Pick<ProjectConfig, keyof BudgetLimits>>);
  const laneValue = readField(record, 'lane');
  const lane: Record<string, unknown> = isRecord(laneValue) ? laneValue : {};
  const tokenValue = readField(lane, 'tokens');
  const tokens = Array.isArray(tokenValue) ? tokenValue : [];
  let laneInvocations = 0;
  try {
    const length = tokens.length;
    laneInvocations = typeof length === 'number' && Number.isFinite(length) && length >= 0 ? length : 0;
  } catch {
    laneInvocations = 0;
  }
  const laneId = formatLaneId(readField(lane, 'id'));
  if (laneInvocations >= limits.maxLaneInvocations) {
    return {
      tripped: true,
      scope: 'lane',
      metric: 'invocations',
      used: laneInvocations,
      limit: limits.maxLaneInvocations,
      reason: `budget circuit breaker tripped for lane ${laneId} (invocations ${laneInvocations}/${limits.maxLaneInvocations})`,
    };
  }
  const laneTokens = sumLaneTokens(tokens);
  if (laneTokens >= limits.maxLaneTokens) {
    return {
      tripped: true,
      scope: 'lane',
      metric: 'tokens',
      used: laneTokens,
      limit: limits.maxLaneTokens,
      reason: `budget circuit breaker tripped for lane ${laneId} (tokens ${laneTokens}/${limits.maxLaneTokens})`,
    };
  }
  const today = utcDateString(readField(record, 'nowMs') as number);
  const daily = dailyBudgetForToday(readField(record, 'state'), today);
  const dailyInvocations = nonNegativeFinite(daily ? readField(daily, 'invocations') : undefined);
  const dailyTokens = nonNegativeFinite(daily ? readField(daily, 'tokens') : undefined);
  if (dailyInvocations >= limits.maxDailyInvocations) {
    return {
      tripped: true,
      scope: 'daily',
      metric: 'invocations',
      used: dailyInvocations,
      limit: limits.maxDailyInvocations,
      reason: `budget circuit breaker tripped (daily invocations ${dailyInvocations}/${limits.maxDailyInvocations} on ${today})`,
    };
  }
  if (dailyTokens >= limits.maxDailyTokens) {
    return {
      tripped: true,
      scope: 'daily',
      metric: 'tokens',
      used: dailyTokens,
      limit: limits.maxDailyTokens,
      reason: `budget circuit breaker tripped (daily tokens ${dailyTokens}/${limits.maxDailyTokens} on ${today})`,
    };
  }
  return { tripped: false };
}

export function recordDailyBudgetUsage(
  state: ProjectState,
  tokens: Pick<TokenUse, 'input' | 'output' | 'thinking' | 'cacheRead' | 'total'> | null | undefined,
  nowMs: number,
): void {
  // Nullish, primitive, array, and non-plain state cannot be updated. Null-prototype records can.
  if (!isRecord(state)) return;
  const today = utcDateString(nowMs);
  const prev = dailyBudgetForToday(state, today);
  const next = {
    date: today,
    invocations: nonNegativeFinite(prev ? readField(prev, 'invocations') : undefined) + 1,
    tokens: nonNegativeFinite(prev ? readField(prev, 'tokens') : undefined) + tokenCount(tokens),
  };
  try {
    state.dailyBudget = next;
  } catch {
    // Frozen records and throwing setters must not surface TypeError.
  }
}

export type WorktreeSnapshot = {
  head: string | null;
  status: string[];
};

export type WorktreeMutation = {
  mutated: boolean;
  headChanged: boolean;
  changedPaths: string[];
  summary: string;
};

function normalizeStatusLines(lines: unknown): string[] {
  if (!Array.isArray(lines)) return [];
  const out: string[] = [];
  try {
    for (const line of lines) {
      if (typeof line !== 'string') continue;
      const trimmed = line.trimEnd();
      if (trimmed) out.push(trimmed);
    }
  } catch {
    return out;
  }
  return out;
}

function extractPorcelainPath(line: string): string {
  const trimmed = line.trimStart();
  if (line.length > 3 && (line[2] === ' ' || line[1] === ' ' || line[0] === '?')) {
    return line.slice(3).trim();
  }
  return trimmed;
}

function normalizeHead(head: unknown): string | null {
  if (typeof head !== 'string') return null;
  const trimmed = head.trim();
  return trimmed || null;
}

export function detectWorktreeMutation(before: WorktreeSnapshot, after: WorktreeSnapshot): WorktreeMutation {
  const beforeSnap: Record<string, unknown> = isRecord(before) ? before : {};
  const afterSnap: Record<string, unknown> = isRecord(after) ? after : {};
  const beforeHead = normalizeHead(readField(beforeSnap, 'head'));
  const afterHead = normalizeHead(readField(afterSnap, 'head'));
  const headChanged = beforeHead !== afterHead;
  const beforeLines = normalizeStatusLines(readField(beforeSnap, 'status'));
  const afterLines = normalizeStatusLines(readField(afterSnap, 'status'));
  const beforeSet = new Set(beforeLines);
  const afterSet = new Set(afterLines);
  const statusChanged =
    beforeLines.length !== afterLines.length
    || beforeLines.some((line, index) => line !== afterLines[index]);
  const addedLines = afterLines.filter((line) => !beforeSet.has(line));
  const removedLines = beforeLines.filter((line) => !afterSet.has(line));
  const mutatedLines = statusChanged ? [...addedLines, ...removedLines] : [];
  const effectiveLines = mutatedLines.length > 0 ? mutatedLines : (statusChanged ? afterLines : []);
  const changedPaths = [...new Set(effectiveLines.map(extractPorcelainPath).filter(Boolean))];
  const mutated = headChanged || statusChanged;
  const parts: string[] = [];
  if (headChanged) {
    parts.push(`HEAD changed (${beforeHead ?? 'null'} -> ${afterHead ?? 'null'})`);
  }
  if (statusChanged) {
    const label = changedPaths.length ? changedPaths.slice(0, 5).join(', ') : `${afterLines.length} status entries`;
    parts.push(`working tree mutated (${label})`);
  }
  return {
    mutated,
    headChanged,
    changedPaths,
    summary: parts.join('; '),
  };
}
