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

/** Plain objects and `Object.create(null)` dictionaries. Arrays, Date, and class instances are not. */
function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  try {
    const proto = Object.getPrototypeOf(value);
    return proto === Object.prototype || proto === null;
  } catch {
    return false;
  }
}

/** Own-property read. A throwing getter or `Object.hasOwn` is a missing field, never an unhandled TypeError. */
function readOwn(record: object, key: string): unknown {
  try {
    if (!Object.hasOwn(record, key)) return undefined;
    return (record as Record<string, unknown>)[key];
  } catch {
    return undefined;
  }
}

function readPlain(value: unknown, key: string): unknown {
  if (!isPlainObject(value)) return undefined;
  return readOwn(value, key);
}

function thrownMessage(err: unknown): string {
  try {
    if (typeof err === 'string') return err;
    if (typeof err === 'symbol') {
      try {
        return Symbol.prototype.toString.call(err);
      } catch {
        return 'Symbol()';
      }
    }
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
      try {
        const message = (err as Error).message;
        return typeof message === 'string' ? message : 'Error';
      } catch {
        return 'Error';
      }
    }
    try {
      return Object.prototype.toString.call(err);
    } catch {
      return 'unknown error';
    }
  } catch {
    return 'unknown error';
  }
}

function resolveStderr(ctx: object): { write: (chunk: string) => unknown } {
  const stderr = readOwn(ctx, 'stderr');
  try {
    if (stderr !== null && (typeof stderr === 'object' || typeof stderr === 'function')) {
      const write = (stderr as { write?: unknown }).write;
      if (typeof write === 'function') {
        return stderr as { write: (chunk: string) => unknown };
      }
    }
  } catch {
    // A throwing write getter must not escape heartbeat logging.
  }
  return process.stderr;
}

function writeHeartbeatFailure(ctx: object, detail: string): void {
  let line = 'solosteward: heartbeat edit failed:\n';
  try {
    line = `solosteward: heartbeat edit failed: ${oneLine(detail)}\n`;
  } catch {
    line = 'solosteward: heartbeat edit failed:\n';
  }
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

function positiveSafeIssue(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value <= 0) return null;
  return value;
}

function readIssueNumber(ctx: object): number | null {
  try {
    const settings = readPlain(ctx, 'settings');
    const heartbeat = readPlain(settings, 'heartbeat');
    return positiveSafeIssue(readPlain(heartbeat, 'issue'));
  } catch {
    return null;
  }
}

function trimmedWorkspace(workspace: unknown): string | null {
  try {
    if (typeof workspace !== 'string' || workspace.includes('\0')) return null;
    const trimmed = workspace.trim();
    return trimmed.length > 0 ? trimmed : null;
  } catch {
    return null;
  }
}

function readWorkspace(ctx: object): string | null {
  try {
    return trimmedWorkspace(readPlain(ctx, 'workspace'));
  } catch {
    return null;
  }
}

function readUpdateIssueBody(
  ctx: object,
): ((issue: number, body: string) => Promise<unknown>) | null {
  try {
    const forge = readPlain(ctx, 'forge');
    const updateIssueBody = readPlain(forge, 'updateIssueBody');
    return typeof updateIssueBody === 'function'
      ? updateIssueBody as (issue: number, body: string) => Promise<unknown>
      : null;
  } catch {
    return null;
  }
}

function readEntryPath(ctx: object): string | null {
  try {
    const entryPath = readPlain(ctx, 'entryPath');
    if (typeof entryPath !== 'string' || entryPath.includes('\0')) return null;
    const trimmed = entryPath.trim();
    return trimmed.length > 0 ? trimmed : null;
  } catch {
    return null;
  }
}

function finiteNumber(value: unknown): number | null {
  try {
    return typeof value === 'number' && Number.isFinite(value) ? value : null;
  } catch {
    return null;
  }
}

function readPausePercent(ctx: object): number {
  try {
    const settings = readPlain(ctx, 'settings');
    const limits = readPlain(settings, 'limits');
    const configured = finiteNumber(readPlain(limits, 'usagePausePercent'));
    return configured === null ? 90 : configured;
  } catch {
    return 90;
  }
}

function readValidDate(value: unknown): Date | null {
  try {
    if (!(value instanceof Date)) return null;
    return Number.isFinite(value.getTime()) ? value : null;
  } catch {
    return null;
  }
}

function readCycleAt(cycle: object): Date | null {
  try {
    if (!isPlainObject(cycle)) return null;
    return readValidDate(readOwn(cycle, 'at'));
  } catch {
    return null;
  }
}

function readUsagePercent(usage: unknown): number | null {
  if (!isPlainObject(usage)) return null;
  const percent = readOwn(usage, 'percent');
  return typeof percent === 'number' && Number.isFinite(percent) ? percent : null;
}

export function heartbeatStatePath(workspace: string): string {
  const trimmed = trimmedWorkspace(workspace);
  if (trimmed === null) {
    throw new TypeError('workspace must be a non-empty string without NUL bytes');
  }
  return join(trimmed, '.roundtable', 'state', HEARTBEAT_FILE);
}

export async function countStartsLastHour(workspace: string, nowMs = Date.now()): Promise<number> {
  const now = finiteNumber(nowMs);
  const trimmed = trimmedWorkspace(workspace);
  if (now === null || trimmed === null) return 0;
  try {
    const text = await readFile(supervisedStartsPath(trimmed), 'utf8');
    return text
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean)
      .map((line) => Number(line))
      .filter((at) => Number.isFinite(at) && at <= now && now - at < START_LIMIT_HOUR_MS)
      .length;
  } catch {
    return 0;
  }
}

async function readHeartbeatTimestamp(workspace: string): Promise<number | null> {
  try {
    const raw = await readFile(heartbeatStatePath(workspace), 'utf8');
    const parsed: unknown = JSON.parse(raw);
    if (!isPlainObject(parsed) || !Object.hasOwn(parsed, 'timestamp')) return null;
    const timestamp = readOwn(parsed, 'timestamp');
    if (typeof timestamp === 'number' && Number.isFinite(timestamp)) return timestamp;
    if (typeof timestamp !== 'string' || timestamp.includes('\0')) return null;
    const ms = Date.parse(timestamp);
    return Number.isNaN(ms) ? null : ms;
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

function normalizeNonNegativeInt(value: unknown): number {
  const finite = finiteNumber(value);
  return finite !== null && finite > 0 ? Math.floor(finite) : 0;
}

function pinLabel(value: unknown): string {
  if (typeof value !== 'string') return 'none';
  try {
    return value.replace(/[\r\n\x00-\x1f\x7f]+/g, ' ').trim() || 'none';
  } catch {
    return 'none';
  }
}

function claimLabel(value: unknown): string {
  const issue = positiveSafeIssue(value);
  return issue === null ? 'idle' : String(issue);
}

function usageLine(percent: number | null, threshold: unknown, paused: unknown): string {
  const finiteThreshold = finiteNumber(threshold);
  try {
    const text = weeklyUsagePauseReason(
      percent,
      finiteThreshold === null ? Number.NaN : finiteThreshold,
      Boolean(paused),
    );
    return typeof text === 'string' && !text.includes('\n') && !text.includes('\r') ? text : 'unknown';
  } catch {
    return 'unknown';
  }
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
  const at = readValidDate(readOwn(input, 'at'));
  if (at === null) {
    throw new TypeError('heartbeat at must be a valid Date');
  }
  const pin = pinLabel(readOwn(input, 'pin'));
  const lastPoll = at.toISOString();
  const eligible = normalizeNonNegativeInt(readOwn(input, 'eligibleCount'));
  const startsLastHour = normalizeNonNegativeInt(readOwn(input, 'startsLastHour'));
  const claim = claimLabel(readOwn(input, 'claimedIssue'));
  const usage = usageLine(
    readUsagePercent(readOwn(input, 'usage')),
    readOwn(input, 'usagePausePercent'),
    readOwn(input, 'paused'),
  );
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
  const failureCtx = isPlainObject(ctx) ? ctx : {};
  try {
    if (!isPlainObject(ctx)) return;
    const issueNumber = readIssueNumber(ctx);
    const workspace = readWorkspace(ctx);
    const updateIssueBody = readUpdateIssueBody(ctx);
    if (issueNumber === null || workspace === null || updateIssueBody === null) return;

    let workspaceKey: string;
    try {
      workspaceKey = resolve(workspace);
    } catch {
      return;
    }
    const firstFlag = readOwn(ctx, 'heartbeatFirstCycle');
    let seen = false;
    try {
      seen = seenWorkspaces.has(workspaceKey);
    } catch {
      seen = false;
    }
    const firstCycle = firstFlag ?? !seen;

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
    const cycleRecord = isPlainObject(cycle) ? cycle : {};
    const body = formatHeartbeatBody({
      pin,
      at,
      eligibleCount: readOwn(cycleRecord, 'eligibleCount') as number,
      claimedIssue: readOwn(cycleRecord, 'claimedIssue') as number | null,
      usage: readOwn(cycleRecord, 'usage') as WeeklyUsageSnapshot,
      paused: readOwn(cycleRecord, 'paused') as boolean,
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
