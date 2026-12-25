import { randomUUID } from 'node:crypto';
import { readFile, rename, rm, writeFile } from 'node:fs/promises';
import { assertSafeId, createConfinement } from './paths.ts';

// Per-issue and per-role record of every model call. Recording only: totals are read, never gated.
// Pure: rows are plain objects in `ledger.rows`; no clock or network. Persistence (fs) is the thin tail below.

export interface UsageRow {
  issue?: string | number;
  role?: string;
  model?: string;
  harness?: string;
  mode?: string;
  inputTokens: number;
  outputTokens: number;
  wallMs: number;
  cost: number;
  at: number;
  event?: string;
  [key: string]: unknown;
}

export interface UsageLedger {
  rows: UsageRow[];
}

export interface UsageTotals {
  calls: number;
  inputTokens: number;
  outputTokens: number;
  wallMs: number;
  cost: number;
}

export interface RollupTotals extends UsageTotals {
  cacheReadTokens: number;
  cacheWriteTokens: number;
}

export const createLedger = (): UsageLedger => ({ rows: [] });

type ReadUsageText = (file: string, encoding: 'utf8') => Promise<string>;

const defaultReadUsageText: ReadUsageText = (file, encoding) => readFile(file, encoding);

/**
 * Data objects only. Built-ins (Date, RegExp, Map, Set, Error, typed arrays, Promise, boxed
 * primitives) are rejected. `Object.create(null)` and other `[object Object]` values, including
 * rows whose prototype carries inherited fields, stay usable.
 */
const isDataObject = (value: unknown): value is Record<string, unknown> => {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  try {
    return Object.prototype.toString.call(value) === '[object Object]';
  } catch {
    return false;
  }
};

/** Own-property read. A throwing getter or proxy trap becomes a missing value, never a TypeError. */
const readOwn = (record: unknown, key: string): unknown => {
  try {
    if (record === null || typeof record !== 'object') return undefined;
    if (!Object.hasOwn(record, key)) return undefined;
    return (record as Record<string, unknown>)[key];
  } catch {
    return undefined;
  }
};

const hasOwn = (record: unknown, key: string): boolean => {
  try {
    return record !== null && typeof record === 'object' && Object.hasOwn(record, key);
  } catch {
    return false;
  }
};

/** Append one model call: { issue, role, model, inputTokens, outputTokens, wallMs, cost, at }. */
export function recordUsage(ledger: UsageLedger, row: UsageRow): void {
  if (!isDataObject(ledger)) throw new TypeError('usage ledger must be an object with a rows array');
  const rows = readOwn(ledger, 'rows');
  if (!Array.isArray(rows)) throw new TypeError('usage ledger must be an object with a rows array');
  // Non-plain rows must not be coerced into `{}` or indexed objects that inflate call counts.
  if (!isDataObject(row)) throw new TypeError('usage row must be a plain object');
  rows.push({ ...row });
}

const finiteNumber = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : 0);

const nonEmptyString = (v: unknown, fallback: string): string => {
  if (typeof v !== 'string') return fallback;
  const trimmed = v.trim();
  return trimmed.length > 0 ? trimmed : fallback;
};

// Event rows (e.g. a fallback switch) are kept for audit and never counted as calls.
// Inherited `event` must not hide a call, and built-in row objects are not calls.
const callRows = (rows: unknown): UsageRow[] =>
  (Array.isArray(rows) ? rows : []).filter((r): r is UsageRow => isDataObject(r) && readOwn(r, 'event') === undefined);

// Nullish ledgers, non-objects, built-ins, and non-array own `rows` are an empty call list, not a throw.
const readCallRows = (ledger: unknown): UsageRow[] => {
  if (!isDataObject(ledger)) return [];
  return callRows(readOwn(ledger, 'rows'));
};

const metric = (row: object, key: string): number => finiteNumber(readOwn(row, key));

const totalsOf = (rows: UsageRow[]): UsageTotals => rows.reduce((sum, r) => ({
  calls: sum.calls + 1,
  inputTokens: sum.inputTokens + metric(r, 'inputTokens'),
  outputTokens: sum.outputTokens + metric(r, 'outputTokens'),
  wallMs: sum.wallMs + metric(r, 'wallMs'),
  cost: sum.cost + metric(r, 'cost'),
}), { calls: 0, inputTokens: 0, outputTokens: 0, wallMs: 0, cost: 0 });

// Session-level fields default on read, so legacy rows (no new fields) roll up as 'unknown'/0 and stored rows stay verbatim.
const withDefaults = (r: UsageRow) => ({
  ...r,
  harness: nonEmptyString(readOwn(r, 'harness'), 'unknown'),
  mode: nonEmptyString(readOwn(r, 'mode'), 'unknown'),
  cacheReadTokens: finiteNumber(readOwn(r, 'cacheReadTokens')),
  cacheWriteTokens: finiteNumber(readOwn(r, 'cacheWriteTokens')),
});

const sumRows = (rows: ReturnType<typeof withDefaults>[]): RollupTotals => rows.reduce((sum, r) => ({
  calls: sum.calls + 1,
  inputTokens: sum.inputTokens + metric(r, 'inputTokens'),
  outputTokens: sum.outputTokens + metric(r, 'outputTokens'),
  cacheReadTokens: sum.cacheReadTokens + metric(r, 'cacheReadTokens'),
  cacheWriteTokens: sum.cacheWriteTokens + metric(r, 'cacheWriteTokens'),
  wallMs: sum.wallMs + metric(r, 'wallMs'),
  cost: sum.cost + metric(r, 'cost'),
}), { calls: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, wallMs: 0, cost: 0 });

/**
 * Group keys keep primitive stringification (`String(null)` is `'null'`) but never call
 * `ToPrimitive`. Symbol, `Object.create(null)`, and throwing `toString`/`valueOf` must not throw.
 */
const groupKey = (value: unknown): string => {
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean' || typeof value === 'bigint') return String(value);
  if (value === null) return 'null';
  if (value === undefined) return 'undefined';
  if (typeof value === 'symbol') {
    try {
      return Symbol.prototype.toString.call(value);
    } catch {
      return 'Symbol';
    }
  }
  try {
    return Object.prototype.toString.call(value);
  } catch {
    return typeof value === 'object' ? '[object Object]' : typeof value;
  }
};

/**
 * Totals `{ calls, inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens, wallMs, cost }` grouped by one of
 * 'issue' | 'harness' | 'model' | 'role'. Returns `{ [groupKey]: totals }`; keys are strings (object-key semantics).
 * Example: rollup(ledger, 'harness') -> { pi: {...}, codex: {...} }. Legacy rows group under harness 'unknown'.
 */
const GROUP_BY = new Set<string>(['issue', 'harness', 'model', 'role']);

export function rollup(ledger: UsageLedger, by: 'issue' | 'harness' | 'model' | 'role'): Record<string, RollupTotals> {
  // Unsupported keys (`__proto__`, `constructor`, `toString`, …) must not become group lookups.
  if (!GROUP_BY.has(by)) throw new TypeError('rollup key must be issue, harness, model, or role');
  const groups: Record<string, ReturnType<typeof withDefaults>[]> = Object.create(null);
  for (const raw of readCallRows(ledger)) {
    const r = withDefaults(raw);
    // Own properties only: inherited Object.prototype values must not leak as group keys.
    (groups[groupKey(readOwn(r, by))] ??= []).push(r);
  }
  return Object.fromEntries(Object.entries(groups).map(([key, rows]) => [key, sumRows(rows)]));
}

export const issueTotals = (ledger: UsageLedger, issue: string | number): UsageTotals =>
  totalsOf(readCallRows(ledger).filter((r) => readOwn(r, 'issue') === issue));

export const roleTotals = (ledger: UsageLedger, issue: string | number, role: string): UsageTotals =>
  totalsOf(readCallRows(ledger).filter((r) => readOwn(r, 'issue') === issue && readOwn(r, 'role') === role));

/** Input plus output tokens spent on an issue by rows recorded strictly after `afterAt`. */
export const tokensSince = (ledger: UsageLedger, options: { issue: string | number; afterAt: number }): number => {
  // Nullish, built-in, and non-plain opts must not throw on destructuring.
  if (!isDataObject(options) || !hasOwn(options, 'issue')) return 0;
  const issue = readOwn(options, 'issue');
  // An omitted or explicit undefined issue must not match rows that also lack issue.
  if (issue === undefined) return 0;
  const afterAt = readOwn(options, 'afterAt');
  // Require a real number so null and numeric strings are not coerced; keep ±Infinity.
  if (typeof afterAt !== 'number' || Number.isNaN(afterAt)) return 0;
  return readCallRows(ledger)
    .filter((r) => {
      const at = readOwn(r, 'at');
      return readOwn(r, 'issue') === issue && typeof at === 'number' && Number.isFinite(at) && at > afterAt;
    })
    .reduce((sum, r) => sum + finiteNumber(readOwn(r, 'inputTokens')) + finiteNumber(readOwn(r, 'outputTokens')), 0);
};

const usagePath = (issue: unknown): string => `state/usage/${assertSafeId(issue)}.json`;

/** Rows for one issue as persisted; a missing file is an empty ledger. */
export async function loadUsageLedger(
  workRoot: string,
  issue: string | number,
  readText: ReadUsageText = defaultReadUsageText,
): Promise<UsageLedger> {
  const confinement = await createConfinement(workRoot);
  const file = await confinement.resolve(usagePath(issue));
  let raw: string;
  try {
    raw = await readText(file, 'utf8');
  } catch (err: unknown) {
    // Nullish, primitive, and Symbol throws have no `.code`; reading it would hide them behind a TypeError.
    if (err != null && typeof err === 'object') {
      let code: unknown;
      try {
        code = (err as { code?: unknown }).code;
      } catch {
        throw err;
      }
      if (code === 'ENOENT') return createLedger();
    }
    throw err;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err: unknown) {
    if (err instanceof SyntaxError) return createLedger();
    throw err;
  }
  if (!Array.isArray(parsed)) return createLedger();
  return { rows: parsed.filter((entry): entry is UsageRow => isDataObject(entry)) };
}

/** Append one row to its issue's persisted ledger. */
export async function recordUsageRow(workRoot: string, row: UsageRow & { issue: string | number }): Promise<void> {
  if (!isDataObject(row)) throw new TypeError('usage row must be a plain object');
  const issue = readOwn(row, 'issue');
  const confinement = await createConfinement(workRoot);
  const { rows } = await loadUsageLedger(workRoot, issue as string | number);
  rows.push({ ...row });
  await confinement.withParent(usagePath(issue), async (dir, base) => {
    const tmpPath = `${dir}/.${base}.${process.pid}.${randomUUID()}.tmp`;
    try {
      await writeFile(tmpPath, JSON.stringify(rows));
      await rename(tmpPath, `${dir}/${base}`);
    } catch (err) {
      await rm(tmpPath, { force: true }).catch(() => undefined);
      throw err;
    }
  }, { create: true });
}
