import { openInbox } from '../inbox.ts';
import { CAPTURE_STDIO, closeChildStdin, type ProcessSpawn, type SpawnHandle } from '../types.ts';
import { executableOnPath, splitPath } from './env.ts';
import type { RunContext } from './types.ts';

export function usagePauseJournalId(windowKey: string): string {
  return `usage_pause:${windowKey}`;
}

export function isoWeekKey(at: Date): string {
  if (!(at instanceof Date) || !Number.isFinite(at.getTime())) {
    throw new TypeError('isoWeekKey requires a valid Date');
  }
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

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function isValidPercent(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;

function normalizeWindowKey(value: unknown): string | null {
  if (typeof value !== 'string' || CONTROL_CHARS.test(value)) return null;
  const cleaned = value.trim();
  return cleaned.length > 0 ? cleaned : null;
}

function requireWindowKey(value: unknown): string {
  const cleaned = normalizeWindowKey(value);
  if (!cleaned) {
    throw new TypeError('windowKey must be a non-empty string without control characters');
  }
  return cleaned;
}

function readUsageResetFromRecord(record: Record<string, unknown>): string | null {
  for (const key of USAGE_RESET_KEYS) {
    if (!Object.hasOwn(record, key)) continue;
    const cleaned = normalizeWindowKey(record[key]);
    if (cleaned) return cleaned;
  }
  return null;
}

export function parseWeeklyUsageResetKey(value: unknown): string | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const root = value as Record<string, unknown>;
  const top = readUsageResetFromRecord(root);
  if (top) return top;
  if (!Object.hasOwn(root, 'plan')) return null;
  const plan = root.plan;
  if (!plan || typeof plan !== 'object' || Array.isArray(plan)) return null;
  const planRec = plan as Record<string, unknown>;
  if (!Object.hasOwn(planRec, 'weeklyLimit')) return null;
  const weeklyLimit = planRec.weeklyLimit;
  if (!weeklyLimit || typeof weeklyLimit !== 'object' || Array.isArray(weeklyLimit)) return null;
  return readUsageResetFromRecord(weeklyLimit as Record<string, unknown>);
}

export function parseWeeklyUsagePercent(value: unknown): number | null {
  if (!isPlainRecord(value)) return null;
  if (Object.hasOwn(value, 'usedPercent') && isValidPercent(value.usedPercent)) {
    return value.usedPercent;
  }
  if (!Object.hasOwn(value, 'plan')) return null;
  const plan = value.plan;
  if (!isPlainRecord(plan)) return null;
  if (!Object.hasOwn(plan, 'weeklyLimit')) return null;
  const weeklyLimit = plan.weeklyLimit;
  if (!isPlainRecord(weeklyLimit)) return null;
  if (!Object.hasOwn(weeklyLimit, 'percent')) return null;
  return isValidPercent(weeklyLimit.percent) ? weeklyLimit.percent : null;
}

export function weeklyUsagePauseReason(
  percent: number | null,
  threshold: number,
  paused: boolean,
): string {
  const valid = isValidPercent(percent) ? percent : null;
  if (!paused) {
    return valid === null ? 'unknown' : `${valid}%`;
  }
  if (valid === null) return 'paused (weekly limit unknown)';
  if (Number.isFinite(threshold) && valid >= threshold) return `paused (${valid}% >= ${threshold}%)`;
  return `paused (${valid}%)`;
}

export function usageShouldPause(percent: number | null, threshold: number): boolean {
  if (percent === null || !Number.isFinite(percent) || percent < 0) return true;
  if (!Number.isFinite(threshold)) return true;
  return percent >= threshold;
}

function isSpawnChild(value: unknown): value is SpawnHandle {
  return !!value && typeof value === 'object' && typeof (value as { on?: unknown }).on === 'function';
}

async function readGrokUsageStdout(
  spawn: ProcessSpawn,
  grokCommand: string,
  cwd: string,
): Promise<string> {
  const child: unknown = spawn(grokCommand, ['usage', '--json'], { cwd, stdio: CAPTURE_STDIO });
  if (!isSpawnChild(child)) {
    throw new TypeError('usage spawn returned an invalid child');
  }
  return new Promise((resolve) => {
    let stdout = '';
    closeChildStdin(child);
    if (child.stdout && typeof child.stdout.on === 'function') {
      child.stdout.on('data', (chunk) => { stdout += chunk.toString(); });
    }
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
  if (percent === null && unknownReason && typeof ctx.usagePercent !== 'function') {
    const errStream = ctx.stderr ?? process.stderr;
    errStream.write(`solosteward: ${describeWeeklyUsageUnknown(unknownReason)}\n`);
  }
  return { percent, windowKey };
}

export async function readWeeklyUsage(ctx: RunContext): Promise<WeeklyUsageSnapshot> {
  if (!isPlainRecord(ctx)) {
    throw new TypeError('readWeeklyUsage context must be a plain object');
  }
  const at = ctx.usagePauseAt ?? new Date();
  const windowOverride = normalizeWindowKey(ctx.usagePauseWindowKey);
  const windowFromAt = windowOverride ?? weeklyUsagePauseWindowKey(null, at);
  if (typeof ctx.usagePercent === 'function') {
    const raw = await ctx.usagePercent();
    return {
      percent: isValidPercent(raw) ? raw : null,
      windowKey: windowFromAt,
    };
  }
  const spawn = ctx.usageSpawn;
  if (typeof spawn !== 'function') {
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
  const windowFallback = windowOverride ?? weeklyUsagePauseWindowKey(null, at);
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
  const windowKey = windowOverride ?? weeklyUsagePauseWindowKey(parsed, at);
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
  const safeWindowKey = requireWindowKey(windowKey);
  const safePercent = isValidPercent(percent) ? percent : null;
  const inbox = openInbox(workspace);
  const pauseId = usagePauseJournalId(safeWindowKey);
  if (paused) {
    if (!inbox.row(pauseId)) {
      inbox.append({ id: pauseId, kind: 'usage_pause', body: { percent: safePercent, window: safeWindowKey } });
    }
    return;
  }
  const prefix = 'usage_pause:';
  for (const row of inbox.rows()) {
    if (row.kind !== 'usage_pause' || !row.id.startsWith(prefix)) continue;
    const key = row.id.slice(prefix.length);
    const resumeId = usageResumeJournalId(key);
    if (!inbox.row(resumeId)) {
      inbox.append({ id: resumeId, kind: 'usage_resume', body: { percent: safePercent, window: key } });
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
  if (!(at instanceof Date) || !Number.isFinite(at.getTime())) {
    throw new TypeError('formatPollCycleLine requires a valid Date');
  }
  const safeEligible = Number.isFinite(eligibleCount) && eligibleCount >= 0 ? Math.floor(eligibleCount) : 0;
  const claim = Number.isSafeInteger(claimedIssue) && (claimedIssue as number) > 0
    ? String(claimedIssue)
    : 'idle';
  const rawUsage: unknown = usage;
  const rawPercent = isPlainRecord(rawUsage) && Object.hasOwn(rawUsage, 'percent') ? rawUsage.percent : null;
  const usageText = weeklyUsagePauseReason(typeof rawPercent === 'number' ? rawPercent : null, threshold, paused);
  return `${at.toISOString()} eligible=${safeEligible} claim=${claim} usage=${usageText}`;
}
