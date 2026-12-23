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
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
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

/** Append one model call: { issue, role, model, inputTokens, outputTokens, wallMs, cost, at }. */
export function recordUsage(ledger: UsageLedger, row: UsageRow): void {
  ledger.rows.push({ ...row });
}

const isPlainObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

const finiteNumber = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : 0);

const nonEmptyString = (v: unknown, fallback: string): string => {
  if (typeof v !== 'string') return fallback;
  const trimmed = v.trim();
  return trimmed.length > 0 ? trimmed : fallback;
};

// Event rows (e.g. a fallback switch) are kept for audit and never counted as calls.
const callRows = (rows: UsageRow[]): UsageRow[] => rows.filter((r) => isPlainObject(r) && r.event === undefined);

const totalsOf = (rows: UsageRow[]): UsageTotals => rows.reduce((sum, r) => ({
  calls: sum.calls + 1,
  inputTokens: sum.inputTokens + finiteNumber(r.inputTokens),
  outputTokens: sum.outputTokens + finiteNumber(r.outputTokens),
  wallMs: sum.wallMs + finiteNumber(r.wallMs),
  cost: sum.cost + finiteNumber(r.cost),
}), { calls: 0, inputTokens: 0, outputTokens: 0, wallMs: 0, cost: 0 });

// Session-level fields default on read, so legacy rows (no new fields) roll up as 'unknown'/0 and stored rows stay verbatim.
const withDefaults = (r: UsageRow) => ({
  ...r,
  harness: nonEmptyString(r.harness, 'unknown'),
  mode: nonEmptyString(r.mode, 'unknown'),
  cacheReadTokens: finiteNumber(r.cacheReadTokens),
  cacheWriteTokens: finiteNumber(r.cacheWriteTokens),
});

const sumRows = (rows: ReturnType<typeof withDefaults>[]): RollupTotals => rows.reduce((sum, r) => ({
  calls: sum.calls + 1,
  inputTokens: sum.inputTokens + finiteNumber(r.inputTokens),
  outputTokens: sum.outputTokens + finiteNumber(r.outputTokens),
  cacheReadTokens: sum.cacheReadTokens + finiteNumber(r.cacheReadTokens),
  cacheWriteTokens: sum.cacheWriteTokens + finiteNumber(r.cacheWriteTokens),
  wallMs: sum.wallMs + finiteNumber(r.wallMs),
  cost: sum.cost + finiteNumber(r.cost),
}), { calls: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, wallMs: 0, cost: 0 });

/**
 * Totals `{ calls, inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens, wallMs, cost }` grouped by one of
 * 'issue' | 'harness' | 'model' | 'role'. Returns `{ [groupKey]: totals }`; keys are strings (object-key semantics).
 * Example: rollup(ledger, 'harness') -> { pi: {...}, codex: {...} }. Legacy rows group under harness 'unknown'.
 */
export function rollup(ledger: UsageLedger, by: 'issue' | 'harness' | 'model' | 'role'): Record<string, RollupTotals> {
  const groups: Record<string, ReturnType<typeof withDefaults>[]> = Object.create(null);
  for (const r of callRows(ledger.rows).map(withDefaults)) (groups[String(r[by])] ??= []).push(r);
  return Object.fromEntries(Object.entries(groups).map(([key, rows]) => [key, sumRows(rows)]));
}

export const issueTotals = (ledger: UsageLedger, issue: string | number): UsageTotals =>
  totalsOf(callRows(ledger.rows).filter((r) => r.issue === issue));

export const roleTotals = (ledger: UsageLedger, issue: string | number, role: string): UsageTotals =>
  totalsOf(callRows(ledger.rows).filter((r) => r.issue === issue && r.role === role));

/** Input plus output tokens spent on an issue by rows recorded strictly after `afterAt`. */
export const tokensSince = (ledger: UsageLedger, { issue, afterAt }: { issue: string | number; afterAt: number }): number => callRows(ledger.rows)
  .filter((r) => r.issue === issue && typeof r.at === 'number' && Number.isFinite(r.at) && r.at > afterAt)
  .reduce((sum, r) => sum + finiteNumber(r.inputTokens) + finiteNumber(r.outputTokens), 0);

const usagePath = (issue: string | number): string => `state/usage/${assertSafeId(issue)}.json`;

/** Rows for one issue as persisted; a missing file is an empty ledger. */
export async function loadUsageLedger(workRoot: string, issue: string | number): Promise<UsageLedger> {
  const confinement = await createConfinement(workRoot);
  const file = await confinement.resolve(usagePath(issue));
  let raw: string;
  try {
    raw = await readFile(file, 'utf8');
  } catch (err: unknown) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return createLedger();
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
  return { rows: parsed.filter((entry): entry is UsageRow => isPlainObject(entry)) };
}

/** Append one row to its issue's persisted ledger. */
export async function recordUsageRow(workRoot: string, row: UsageRow & { issue: string | number }): Promise<void> {
  const confinement = await createConfinement(workRoot);
  const { rows } = await loadUsageLedger(workRoot, row.issue);
  rows.push({ ...row });
  await confinement.withParent(usagePath(row.issue), async (dir, base) => {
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
