import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';

import {
  weeklyUsagePauseReason,
  type RunContext,
  type WeeklyUsageSnapshot,
} from './pipeline.ts';
import { oneLine } from './redact.ts';
import {
  readActiveSha,
  releasesRootForEntry,
  START_LIMIT_HOUR_MS,
  supervisedStartsPath,
} from './upgrade.ts';

export const HEARTBEAT_FILE = 'heartbeat.json';
export const HEARTBEAT_THROTTLE_MS = 15 * 60 * 1000;

const seenWorkspaces = new Set<string>();

export interface HeartbeatCycleInput {
  at: Date;
  eligibleCount: number;
  claimedIssue: number | null;
  usage: WeeklyUsageSnapshot;
  paused: boolean;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function invalidWorkspace(workspace: unknown): boolean {
  return typeof workspace !== 'string' || workspace.trim().length === 0 || workspace.includes('\0');
}

export function heartbeatStatePath(workspace: string): string {
  if (invalidWorkspace(workspace)) {
    throw new TypeError('workspace must be a non-empty string without NUL bytes');
  }
  return join(workspace.trim(), '.roundtable', 'state', HEARTBEAT_FILE);
}

export async function countStartsLastHour(workspace: string, nowMs = Date.now()): Promise<number> {
  if (!Number.isFinite(nowMs)) return 0;
  if (invalidWorkspace(workspace)) return 0;
  const trimmedWorkspace = workspace.trim();
  try {
    const text = await readFile(supervisedStartsPath(trimmedWorkspace), 'utf8');
    return text
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean)
      .map((line) => Number(line))
      .filter((at) => Number.isFinite(at) && at <= nowMs && nowMs - at < START_LIMIT_HOUR_MS)
      .length;
  } catch {
    return 0;
  }
}

async function readHeartbeatTimestamp(workspace: string): Promise<number | null> {
  try {
    const raw = await readFile(heartbeatStatePath(workspace), 'utf8');
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      return null;
    }
    const timestamp = (parsed as { timestamp?: unknown }).timestamp;
    if (typeof timestamp === 'number' && Number.isFinite(timestamp)) {
      return timestamp;
    }
    if (typeof timestamp === 'string') {
      const ms = Date.parse(timestamp);
      return Number.isNaN(ms) ? null : ms;
    }
    return null;
  } catch {
    return null;
  }
}

async function writeHeartbeatTimestamp(workspace: string, at: Date): Promise<void> {
  const path = heartbeatStatePath(workspace);
  await mkdir(dirname(path), { recursive: true });
  const tmp = `${path}.${randomUUID()}.tmp`;
  try {
    await writeFile(tmp, `${JSON.stringify({ timestamp: at.toISOString() })}\n`, 'utf8');
    await rename(tmp, path);
  } catch (err) {
    await rm(tmp, { force: true }).catch(() => undefined);
    throw err;
  }
}

function normalizeNonNegativeInt(value: number): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0
    ? Math.floor(value)
    : 0;
}

export function formatHeartbeatBody(input: {
  pin: string;
  at: Date;
  eligibleCount: number;
  claimedIssue: number | null;
  usage: WeeklyUsageSnapshot;
  paused: boolean;
  usagePausePercent: number;
  startsLastHour: number;
}): string {
  if (!isPlainObject(input)) {
    throw new TypeError('heartbeat input must be a non-null object');
  }
  const at = input.at;
  if (!(at instanceof Date) || !Number.isFinite(at.getTime())) {
    throw new TypeError('heartbeat at must be a valid Date');
  }
  const pin = typeof input.pin === 'string'
    ? input.pin.replace(/[\r\n\x00-\x1f\x7f]+/g, ' ').trim() || 'none'
    : 'none';
  const lastPoll = at.toISOString();
  const eligible = normalizeNonNegativeInt(input.eligibleCount);
  const startsLastHour = normalizeNonNegativeInt(input.startsLastHour);
  const claim = typeof input.claimedIssue === 'number'
    && Number.isSafeInteger(input.claimedIssue)
    && input.claimedIssue > 0
    ? String(input.claimedIssue)
    : 'idle';
  const rawUsage = input.usage;
  const usagePercent = rawUsage != null && typeof rawUsage === 'object'
    ? (rawUsage as { percent?: number | null }).percent ?? null
    : null;
  const usage = weeklyUsagePauseReason(usagePercent, input.usagePausePercent, input.paused);
  return [
    `pin: ${pin}`,
    `last_poll: ${lastPoll}`,
    `eligible: ${eligible}`,
    `claim: ${claim}`,
    `usage: ${usage}`,
    `starts_last_hour: ${startsLastHour}`,
  ].join('\n');
}

export async function maybeWriteHeartbeat(
  ctx: RunContext,
  cycle: HeartbeatCycleInput,
): Promise<void> {
  if (ctx == null || typeof ctx !== 'object') return;
  const issueNumber = ctx.settings?.heartbeat?.issue;
  if (
    typeof issueNumber !== 'number'
    || !Number.isSafeInteger(issueNumber)
    || issueNumber <= 0
    || invalidWorkspace(ctx.workspace)
    || !ctx.forge?.updateIssueBody
  ) return;

  const workspace = ctx.workspace.trim();
  const workspaceKey = resolve(workspace);
  const firstCycle = ctx.heartbeatFirstCycle ?? !seenWorkspaces.has(workspaceKey);

  if (cycle == null || typeof cycle !== 'object') return;
  const nowMs = cycle.at instanceof Date ? cycle.at.getTime() : Number.NaN;
  if (!Number.isFinite(nowMs)) {
    (ctx.stderr ?? process.stderr).write('solosteward: heartbeat edit failed: invalid cycle timestamp\n');
    return;
  }
  if (!firstCycle) {
    const lastMs = await readHeartbeatTimestamp(workspace);
    if (lastMs !== null && lastMs <= nowMs && nowMs - lastMs < HEARTBEAT_THROTTLE_MS) return;
  }

  let pin = 'none';
  if (typeof ctx.entryPath === 'string' && ctx.entryPath.trim().length > 0) {
    try {
      pin = (await readActiveSha(releasesRootForEntry(ctx.entryPath.trim()))) ?? 'none';
    } catch {
      pin = 'none';
    }
  }
  const startsLastHour = await countStartsLastHour(workspace, nowMs);
  const configuredPause = ctx.settings.limits?.usagePausePercent;
  const usagePausePercent = typeof configuredPause === 'number' && Number.isFinite(configuredPause)
    ? configuredPause
    : 90;
  const body = formatHeartbeatBody({
    pin,
    at: cycle.at,
    eligibleCount: cycle.eligibleCount,
    claimedIssue: cycle.claimedIssue,
    usage: cycle.usage,
    paused: cycle.paused,
    usagePausePercent,
    startsLastHour,
  });

  try {
    await ctx.forge.updateIssueBody(issueNumber, body);
    seenWorkspaces.add(workspaceKey);
    await writeHeartbeatTimestamp(workspace, cycle.at);
  } catch (err) {
    const msg = oneLine(String(err instanceof Error ? err.message : err));
    (ctx.stderr ?? process.stderr).write(`solosteward: heartbeat edit failed: ${msg}\n`);
  }
}
