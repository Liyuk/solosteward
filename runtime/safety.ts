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
  for (const path of paths) {
    if (typeof path !== 'string') continue;
    const normalized = normalizeSafetyPath(path);
    if (!normalized) continue;
    if (SAFETY_FILE.test(normalized)) {
      matched.add(normalized);
    }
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

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function positiveIntOr(value: unknown, fallback: number): number {
  if (typeof value === 'number' && Number.isFinite(value) && value >= 1) {
    return Math.floor(value);
  }
  return fallback;
}

export function defaultBudgetLimits(): BudgetLimits {
  try {
    const raw = JSON.parse(readFileSync(new URL('./defaults/limits.json', import.meta.url), 'utf8')) as Record<string, unknown>;
    return {
      maxLaneInvocations: positiveIntOr(raw.maxLaneInvocations, FALLBACK_BUDGET_LIMITS.maxLaneInvocations),
      maxLaneTokens: positiveIntOr(raw.maxLaneTokens, FALLBACK_BUDGET_LIMITS.maxLaneTokens),
      maxDailyInvocations: positiveIntOr(raw.maxDailyInvocations, FALLBACK_BUDGET_LIMITS.maxDailyInvocations),
      maxDailyTokens: positiveIntOr(raw.maxDailyTokens, FALLBACK_BUDGET_LIMITS.maxDailyTokens),
    };
  } catch {
    return { ...FALLBACK_BUDGET_LIMITS };
  }
}

export function resolveBudgetLimits(config?: Partial<Pick<ProjectConfig, keyof BudgetLimits>>): BudgetLimits {
  const base = defaultBudgetLimits();
  // Arrays and other non-objects must not be read as config (an array is truthy).
  if (!isRecord(config)) return base;
  return {
    maxLaneInvocations: positiveIntOr(config.maxLaneInvocations, base.maxLaneInvocations),
    maxLaneTokens: positiveIntOr(config.maxLaneTokens, base.maxLaneTokens),
    maxDailyInvocations: positiveIntOr(config.maxDailyInvocations, base.maxDailyInvocations),
    maxDailyTokens: positiveIntOr(config.maxDailyTokens, base.maxDailyTokens),
  };
}

export class BudgetCircuitBreakerError extends Error {
  readonly scope: 'lane' | 'daily';
  readonly metric: 'invocations' | 'tokens';
  readonly used: number;
  readonly limit: number;

  constructor(
    reason: string,
    scope: 'lane' | 'daily',
    metric: 'invocations' | 'tokens',
    used: number,
    limit: number,
  ) {
    super(reason);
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
  // Arrays are objects but not token records; a stray `total` index must not count.
  if (!isRecord(tokens)) return 0;
  if (typeof tokens.total === 'number' && Number.isFinite(tokens.total) && tokens.total > 0) {
    return tokens.total;
  }
  const input = typeof tokens.input === 'number' && Number.isFinite(tokens.input) && tokens.input > 0 ? tokens.input : 0;
  const output = typeof tokens.output === 'number' && Number.isFinite(tokens.output) && tokens.output > 0 ? tokens.output : 0;
  const thinking = typeof tokens.thinking === 'number' && Number.isFinite(tokens.thinking) && tokens.thinking > 0 ? tokens.thinking : 0;
  const cacheRead = typeof tokens.cacheRead === 'number' && Number.isFinite(tokens.cacheRead) && tokens.cacheRead > 0 ? tokens.cacheRead : 0;
  return input + output + thinking + cacheRead;
}

export function sumLaneTokens(tokens: readonly TokenUse[]): number {
  if (!Array.isArray(tokens)) return 0;
  let sum = 0;
  for (const entry of tokens) sum += tokenCount(entry);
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
function finiteTimestampMs(nowMs: number): number {
  if (typeof nowMs !== 'number' || !Number.isFinite(nowMs)) return Date.now();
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
}

export function utcDateString(nowMs: number): string {
  return new Date(finiteTimestampMs(nowMs)).toISOString().slice(0, 10);
}

export function nextUtcMidnightIso(nowMs: number): string {
  return nextUtcMidnightDate(new Date(finiteTimestampMs(nowMs))).toISOString();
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

function dailyBudgetForToday(state: unknown, today: string): { invocations?: unknown; tokens?: unknown } | null {
  if (!isRecord(state)) return null;
  const daily = state.dailyBudget;
  if (!isRecord(daily) || daily.date !== today) return null;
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
  const invocations = nonNegativeFinite(daily?.invocations);
  const tokens = nonNegativeFinite(daily?.tokens);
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
  const limits = resolveBudgetLimits(record.config as Partial<Pick<ProjectConfig, keyof BudgetLimits>>);
  const lane: Record<string, unknown> = isRecord(record.lane) ? record.lane : {};
  const tokens = Array.isArray(lane.tokens) ? lane.tokens : [];
  const laneInvocations = tokens.length;
  if (laneInvocations >= limits.maxLaneInvocations) {
    return {
      tripped: true,
      scope: 'lane',
      metric: 'invocations',
      used: laneInvocations,
      limit: limits.maxLaneInvocations,
      reason: `budget circuit breaker tripped for lane ${lane.id} (invocations ${laneInvocations}/${limits.maxLaneInvocations})`,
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
      reason: `budget circuit breaker tripped for lane ${lane.id} (tokens ${laneTokens}/${limits.maxLaneTokens})`,
    };
  }
  const today = utcDateString(record.nowMs as number);
  const daily = dailyBudgetForToday(record.state, today);
  const dailyInvocations = nonNegativeFinite(daily?.invocations);
  const dailyTokens = nonNegativeFinite(daily?.tokens);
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
  const today = utcDateString(nowMs);
  const prev = dailyBudgetForToday(state, today);
  state.dailyBudget = {
    date: today,
    invocations: nonNegativeFinite(prev?.invocations) + 1,
    tokens: nonNegativeFinite(prev?.tokens) + tokenCount(tokens),
  };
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

function normalizeStatusLines(lines: readonly string[]): string[] {
  if (!Array.isArray(lines)) return [];
  return lines
    .filter((line): line is string => typeof line === 'string')
    .map((line) => line.trimEnd())
    .filter(Boolean);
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
  const beforeHead = normalizeHead(beforeSnap.head);
  const afterHead = normalizeHead(afterSnap.head);
  const headChanged = beforeHead !== afterHead;
  const beforeLines = normalizeStatusLines(beforeSnap.status as readonly string[]);
  const afterLines = normalizeStatusLines(afterSnap.status as readonly string[]);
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
