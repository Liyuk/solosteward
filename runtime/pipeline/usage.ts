import { openInbox } from '../inbox.ts';
import { CAPTURE_STDIO, closeChildStdin, type ProcessSpawn } from '../types.ts';
import { executableOnPath, splitPath } from './env.ts';
import type { RunContext } from './types.ts';

export function usagePauseJournalId(windowKey: string): string {
  return `usage_pause:${windowKey}`;
}

export function isoWeekKey(at: Date): string {
  const d = new Date(Date.UTC(at.getFullYear(), at.getMonth(), at.getDate()));
  const dayNum = d.getUTCDay() || 7;
  d.setUTCDate(d.getUTCDate() + 4 - dayNum);
  const yearStart = new Date(Date.UTC(d.getUTCFullYear(), 0, 1));
  const weekNo = Math.ceil((((d.getTime() - yearStart.getTime()) / 86_400_000) + 1) / 7);
  return `${d.getUTCFullYear()}-W${String(weekNo).padStart(2, '0')}`;
}

export function weeklyUsagePauseWindowKey(usageValue: unknown, at = new Date()): string {
  const reset = parseWeeklyUsageResetKey(usageValue);
  if (reset) return reset;
  return isoWeekKey(at);
}

const USAGE_RESET_KEYS = ['resetsAt', 'weeklyResetAt', 'resetAt', 'resetDate', 'weeklyReset', 'reset'] as const;

function readUsageResetFromRecord(record: Record<string, unknown>): string | null {
  for (const key of USAGE_RESET_KEYS) {
    const candidate = record[key];
    if (typeof candidate === 'string' && candidate.trim()) return candidate.trim();
  }
  return null;
}

export function parseWeeklyUsageResetKey(value: unknown): string | null {
  if (!value || typeof value !== 'object') return null;
  const root = value as Record<string, unknown>;
  const top = readUsageResetFromRecord(root);
  if (top) return top;
  const plan = root.plan;
  if (!plan || typeof plan !== 'object') return null;
  const weeklyLimit = (plan as Record<string, unknown>).weeklyLimit;
  if (!weeklyLimit || typeof weeklyLimit !== 'object') return null;
  return readUsageResetFromRecord(weeklyLimit as Record<string, unknown>);
}

export function parseWeeklyUsagePercent(value: unknown): number | null {
  if (!value || typeof value !== 'object') return null;
  const root = value as Record<string, unknown>;
  const usedPercent = root.usedPercent;
  if (typeof usedPercent === 'number' && !Number.isNaN(usedPercent)) return usedPercent;
  const plan = root.plan;
  if (!plan || typeof plan !== 'object') return null;
  const weeklyLimit = (plan as Record<string, unknown>).weeklyLimit;
  if (!weeklyLimit || typeof weeklyLimit !== 'object') return null;
  const percent = (weeklyLimit as Record<string, unknown>).percent;
  if (typeof percent !== 'number' || Number.isNaN(percent)) return null;
  return percent;
}

export function weeklyUsagePauseReason(
  percent: number | null,
  threshold: number,
  paused: boolean,
): string {
  if (!paused) {
    return percent === null ? 'unknown' : `${percent}%`;
  }
  if (percent === null) return 'paused (weekly limit unknown)';
  if (percent >= threshold) return `paused (${percent}% >= ${threshold}%)`;
  return `paused (${percent}%)`;
}

export function usageShouldPause(percent: number | null, threshold: number): boolean {
  return percent === null || percent >= threshold;
}

async function readGrokUsageStdout(
  spawn: ProcessSpawn,
  grokCommand: string,
  cwd: string,
): Promise<string> {
  return new Promise((resolve) => {
    let stdout = '';
    const child = spawn(grokCommand, ['usage', '--json'], { cwd, stdio: CAPTURE_STDIO });
    closeChildStdin(child);
    child.stdout?.on('data', (chunk) => { stdout += chunk.toString(); });
    child.on('error', () => resolve(''));
    child.on('close', (code) => resolve(code === 0 ? stdout : ''));
  });
}

export type WeeklyUsageSnapshot = { percent: number | null; windowKey: string };

export type WeeklyUsageUnknownReason =
  | 'missing_spawn'
  | 'grok_missing'
  | 'spawn_failed'
  | 'empty_output'
  | 'invalid_json'
  | 'missing_percent';

export function describeWeeklyUsageUnknown(reason: WeeklyUsageUnknownReason): string {
  switch (reason) {
    case 'missing_spawn': return 'no grok usage spawn configured';
    case 'grok_missing': return 'grok not found on PATH';
    case 'spawn_failed': return 'grok usage spawn failed';
    case 'empty_output': return 'grok usage failed or returned empty output';
    case 'invalid_json': return 'grok usage JSON invalid';
    default: return 'grok usage JSON missing weekly percent';
  }
}

function finishWeeklyUsageRead(
  ctx: RunContext,
  percent: number | null,
  windowKey: string,
  unknownReason?: WeeklyUsageUnknownReason,
): WeeklyUsageSnapshot {
  if (percent === null && unknownReason && !ctx.usagePercent) {
    const errStream = ctx.stderr ?? process.stderr;
    errStream.write(`solosteward: ${describeWeeklyUsageUnknown(unknownReason)}\n`);
  }
  return { percent, windowKey };
}

export async function readWeeklyUsage(ctx: RunContext): Promise<WeeklyUsageSnapshot> {
  const at = ctx.usagePauseAt ?? new Date();
  const windowFromAt = ctx.usagePauseWindowKey ?? weeklyUsagePauseWindowKey(null, at);
  if (ctx.usagePercent) {
    return {
      percent: await ctx.usagePercent(),
      windowKey: windowFromAt,
    };
  }
  const spawn = ctx.usageSpawn;
  if (!spawn) {
    return finishWeeklyUsageRead(ctx, null, windowFromAt, 'missing_spawn');
  }
  const pathDirs = ctx.pathEntries ?? splitPath(process.env.PATH);
  if (!(await executableOnPath('grok', pathDirs))) {
    return finishWeeklyUsageRead(ctx, null, windowFromAt, 'grok_missing');
  }
  let stdout = '';
  try {
    stdout = await readGrokUsageStdout(spawn, 'grok', ctx.workspace ?? '');
  } catch {
    return finishWeeklyUsageRead(ctx, null, windowFromAt, 'spawn_failed');
  }
  const windowFallback = ctx.usagePauseWindowKey ?? weeklyUsagePauseWindowKey(null, at);
  if (!stdout.trim()) {
    return finishWeeklyUsageRead(ctx, null, windowFallback, 'empty_output');
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    return finishWeeklyUsageRead(ctx, null, windowFallback, 'invalid_json');
  }
  const percent = parseWeeklyUsagePercent(parsed);
  const windowKey = ctx.usagePauseWindowKey ?? weeklyUsagePauseWindowKey(parsed, at);
  if (percent === null) {
    return finishWeeklyUsageRead(ctx, null, windowKey, 'missing_percent');
  }
  return { percent, windowKey };
}

export async function readWeeklyUsagePercent(ctx: RunContext): Promise<number | null> {
  return (await readWeeklyUsage(ctx)).percent;
}

export function usageResumeJournalId(windowKey: string): string {
  return `usage_resume:${windowKey}`;
}

export function syncUsagePauseJournal(
  workspace: string,
  windowKey: string,
  paused: boolean,
  percent: number | null,
): void {
  const inbox = openInbox(workspace);
  const pauseId = usagePauseJournalId(windowKey);
  if (paused) {
    if (!inbox.row(pauseId)) {
      inbox.append({ id: pauseId, kind: 'usage_pause', body: { percent, window: windowKey } });
    }
    return;
  }
  const prefix = 'usage_pause:';
  for (const row of inbox.rows()) {
    if (row.kind !== 'usage_pause' || !row.id.startsWith(prefix)) continue;
    const key = row.id.slice(prefix.length);
    const resumeId = usageResumeJournalId(key);
    if (!inbox.row(resumeId)) {
      inbox.append({ id: resumeId, kind: 'usage_resume', body: { percent, window: key } });
    }
  }
}

export function formatPollCycleLine(
  at: Date,
  eligibleCount: number,
  claimedIssue: number | null,
  usage: WeeklyUsageSnapshot,
  paused: boolean,
  threshold: number,
): string {
  const claim = claimedIssue == null ? 'idle' : String(claimedIssue);
  const usageText = weeklyUsagePauseReason(usage.percent, threshold, paused);
  return `${at.toISOString()} eligible=${eligibleCount} claim=${claim} usage=${usageText}`;
}
