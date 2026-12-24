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
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function thrownMessage(err: unknown): string {
  try {
    if (typeof err === 'string') return err;
    if (typeof err === 'symbol') return Symbol.prototype.toString.call(err);
    if (
      typeof err === 'number'
      || typeof err === 'boolean'
      || typeof err === 'bigint'
      || typeof err === 'undefined'
    ) {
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
      return typeof message === 'string' ? message : 'Error';
    }
    return Object.prototype.toString.call(err);
  } catch {
    return 'unknown error';
  }
}

function resolveStderr(ctx: object): { write: (chunk: string) => unknown } {
  try {
    const stderr = (ctx as { stderr?: { write?: unknown } }).stderr;
    if (typeof stderr?.write === 'function') {
      return stderr as { write: (chunk: string) => unknown };
    }
  } catch {
    // A throwing stderr getter must not escape heartbeat logging.
  }
  return process.stderr;
}

function writeHeartbeatFailure(ctx: object, detail: string): void {
  const line = `solosteward: heartbeat edit failed: ${oneLine(detail)}\n`;
  const target = resolveStderr(ctx);
  try {
    target.write(line);
  } catch {
    if (target === process.stderr) return;
    try {
      process.stderr.write(line);
    } catch {
      // Logging must not surface a TypeError to the caller.
    }
  }
}

function readIssueNumber(ctx: object): number | null {
  try {
    const settings = (ctx as { settings?: unknown }).settings;
    if (settings == null || typeof settings !== 'object') return null;
    const heartbeat = (settings as { heartbeat?: unknown }).heartbeat;
    if (heartbeat == null || typeof heartbeat !== 'object') return null;
    const issue = (heartbeat as { issue?: unknown }).issue;
    if (typeof issue !== 'number' || !Number.isSafeInteger(issue) || issue <= 0) return null;
    return issue;
  } catch {
    return null;
  }
}

function readWorkspace(ctx: object): string | null {
  try {
    const workspace = (ctx as { workspace?: unknown }).workspace;
    if (typeof workspace !== 'string' || invalidWorkspace(workspace)) return null;
    return workspace.trim();
  } catch {
    return null;
  }
}

function readUpdateIssueBody(
  ctx: object,
): ((issue: number, body: string) => Promise<unknown>) | null {
  try {
    const updateIssueBody = (ctx as { forge?: { updateIssueBody?: unknown } }).forge?.updateIssueBody;
    return typeof updateIssueBody === 'function'
      ? updateIssueBody as (issue: number, body: string) => Promise<unknown>
      : null;
  } catch {
    return null;
  }
}

function readEntryPath(ctx: object): string | null {
  try {
    const entryPath = (ctx as { entryPath?: unknown }).entryPath;
    if (typeof entryPath !== 'string' || entryPath.includes('\0')) return null;
    const trimmed = entryPath.trim();
    return trimmed.length > 0 ? trimmed : null;
  } catch {
    return null;
  }
}

function readPausePercent(ctx: object): number {
  try {
    const settings = (ctx as { settings?: unknown }).settings;
    if (settings == null || typeof settings !== 'object') return 90;
    const limits = (settings as { limits?: unknown }).limits;
    if (limits == null || typeof limits !== 'object') return 90;
    const configured = (limits as { usagePausePercent?: unknown }).usagePausePercent;
    return typeof configured === 'number' && Number.isFinite(configured) ? configured : 90;
  } catch {
    return 90;
  }
}

function readCycleAt(cycle: object): Date | null {
  try {
    const at = (cycle as { at?: unknown }).at;
    if (!(at instanceof Date) || !Number.isFinite(at.getTime())) return null;
    return at;
  } catch {
    return null;
  }
}

function readUsagePercent(usage: unknown): number | null {
  if (usage == null || typeof usage !== 'object') return null;
  try {
    const percent = (usage as { percent?: number | null }).percent;
    return percent ?? null;
  } catch {
    return null;
  }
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
  const usagePercent = readUsagePercent(input.usage);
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
  const failureCtx = ctx != null && typeof ctx === 'object' ? ctx : {};
  try {
    if (ctx == null || typeof ctx !== 'object') return;
    const issueNumber = readIssueNumber(ctx);
    const workspace = readWorkspace(ctx);
    const updateIssueBody = readUpdateIssueBody(ctx);
    if (issueNumber === null || workspace === null || updateIssueBody === null) return;

    const workspaceKey = resolve(workspace);
    const firstCycle = ctx.heartbeatFirstCycle ?? !seenWorkspaces.has(workspaceKey);

    if (cycle == null || typeof cycle !== 'object') return;
    const at = readCycleAt(cycle);
    if (at === null) {
      writeHeartbeatFailure(ctx, 'invalid cycle timestamp');
      return;
    }
    const nowMs = at.getTime();
    if (!firstCycle) {
      const lastMs = await readHeartbeatTimestamp(workspace);
      if (lastMs !== null && lastMs <= nowMs && nowMs - lastMs < HEARTBEAT_THROTTLE_MS) return;
    }

    let pin = 'none';
    const entryPath = readEntryPath(ctx);
    if (entryPath !== null) {
      try {
        pin = (await readActiveSha(releasesRootForEntry(entryPath))) ?? 'none';
      } catch {
        pin = 'none';
      }
    }
    const startsLastHour = await countStartsLastHour(workspace, nowMs);
    const body = formatHeartbeatBody({
      pin,
      at,
      eligibleCount: cycle.eligibleCount,
      claimedIssue: cycle.claimedIssue,
      usage: cycle.usage,
      paused: cycle.paused,
      usagePausePercent: readPausePercent(ctx),
      startsLastHour,
    });

    try {
      await updateIssueBody(issueNumber, body);
      seenWorkspaces.add(workspaceKey);
      await writeHeartbeatTimestamp(workspace, at);
    } catch (err) {
      writeHeartbeatFailure(ctx, thrownMessage(err));
    }
  } catch (err) {
    writeHeartbeatFailure(failureCtx, thrownMessage(err));
  }
}
