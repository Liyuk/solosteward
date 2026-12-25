import { openInbox } from '../inbox.ts';
import { CAPTURE_STDIO, closeChildStdin, type ProcessSpawn, type SpawnHandle } from '../types.ts';
import { executableOnPath, splitPath } from './env.ts';
import type { RunContext } from './types.ts';

const USAGE_RESET_KEYS = ['resetsAt', 'weeklyResetAt', 'resetAt', 'resetDate', 'weeklyReset', 'reset'] as const;
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;
/** Stable stand-in so an invalid clock cannot become `NaN-WNaN` or throw. */
const INVALID_WEEK_KEY = '0000-W00';
/** Cap own-index walks so a hostile length cannot hang on sparse holes. */
const MAX_OWN_INDEXES = 100_000;

type OwnField = { state: 'missing' | 'unreadable' | 'value'; value?: unknown };

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null) return false;
  try {
    if (Array.isArray(value)) return false;
    const proto = Object.getPrototypeOf(value);
    return proto === Object.prototype || proto === null;
  } catch {
    return false;
  }
}

/** Own-property read. Inherited keys and throwing getters are missing, never a TypeError. */
function readField(record: object, key: string): OwnField {
  try {
    if (!Object.hasOwn(record, key)) return { state: 'missing' };
  } catch {
    return { state: 'unreadable' };
  }
  try {
    return { state: 'value', value: (record as Record<string, unknown>)[key] };
  } catch {
    return { state: 'unreadable' };
  }
}

function readOwn(record: object, key: string): unknown {
  const field = readField(record, key);
  return field.state === 'value' ? field.value : undefined;
}

/** Prototype-visible read for methods such as EventEmitter#on. Throwing getters stay missing. */
function safeGet(record: object, key: string): unknown {
  try {
    return (record as Record<string, unknown>)[key];
  } catch {
    return undefined;
  }
}

function isArrayIndex(key: string): boolean {
  if (key.length === 0 || key.length > 10) return false;
  const index = Number(key);
  return Number.isInteger(index) && index >= 0 && index < 2 ** 32 - 1 && String(index) === key;
}

/** Present indexes only, so a sparse array cannot force a walk of every hole. */
function arrayIndexes(value: object): string[] {
  let names: string[];
  try {
    names = Object.getOwnPropertyNames(value);
  } catch {
    return [];
  }
  const indexes: string[] = [];
  for (const name of names) {
    if (!isArrayIndex(name)) continue;
    indexes.push(name);
    if (indexes.length >= MAX_OWN_INDEXES) break;
  }
  indexes.sort((a, b) => Number(a) - Number(b));
  return indexes;
}

function ownElements(value: unknown): unknown[] {
  if (!Array.isArray(value)) return [];
  const out: unknown[] = [];
  for (const index of arrayIndexes(value)) {
    const field = readField(value, index);
    if (field.state === 'value') out.push(field.value);
  }
  return out;
}

function isValidPercent(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

function isValidDate(value: unknown): value is Date {
  if (!(value instanceof Date)) return false;
  try {
    const time = value.getTime();
    return typeof time === 'number' && !Number.isNaN(time);
  } catch {
    return false;
  }
}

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

function requireWorkspace(value: unknown): string {
  if (typeof value !== 'string' || value.includes('\0') || value.trim() === '') {
    throw new TypeError('workspace must be a non-empty string without NUL');
  }
  return value.trim();
}

/** Strings pass through. Symbol and null-prototype objects must not hit template interpolation. */
function journalWindowKey(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

export function usagePauseJournalId(windowKey: string): string {
  return `usage_pause:${journalWindowKey(windowKey)}`;
}

export function usageResumeJournalId(windowKey: string): string {
  return `usage_resume:${journalWindowKey(windowKey)}`;
}

export function isoWeekKey(at: Date): string {
  if (!isValidDate(at)) return INVALID_WEEK_KEY;
  try {
    const d = new Date(Date.UTC(at.getFullYear(), at.getMonth(), at.getDate()));
    if (!isValidDate(d)) return INVALID_WEEK_KEY;
    const dayNum = d.getUTCDay() || 7;
    d.setUTCDate(d.getUTCDate() + 4 - dayNum);
    const yearStart = new Date(Date.UTC(d.getUTCFullYear(), 0, 1));
    const weekNo = Math.ceil((((d.getTime() - yearStart.getTime()) / 86_400_000) + 1) / 7);
    const year = d.getUTCFullYear();
    if (!Number.isFinite(weekNo) || !Number.isFinite(year)) return INVALID_WEEK_KEY;
    return `${year}-W${String(weekNo).padStart(2, '0')}`;
  } catch {
    return INVALID_WEEK_KEY;
  }
}

export function weeklyUsagePauseWindowKey(usageValue: unknown, at = new Date()): string {
  let reset: string | null = null;
  try {
    reset = parseWeeklyUsageResetKey(usageValue);
  } catch {
    reset = null;
  }
  if (reset) return reset;
  return isoWeekKey(at);
}

function readUsageResetFromRecord(record: Record<string, unknown>): string | null {
  for (const key of USAGE_RESET_KEYS) {
    const cleaned = normalizeWindowKey(readOwn(record, key));
    if (cleaned) return cleaned;
  }
  return null;
}

function readPlain(record: object, key: string): Record<string, unknown> | null {
  const value = readOwn(record, key);
  return isPlainRecord(value) ? value : null;
}

export function parseWeeklyUsageResetKey(value: unknown): string | null {
  if (!isPlainRecord(value)) return null;
  const top = readUsageResetFromRecord(value);
  if (top) return top;
  const plan = readPlain(value, 'plan');
  if (!plan) return null;
  const weeklyLimit = readPlain(plan, 'weeklyLimit');
  if (!weeklyLimit) return null;
  return readUsageResetFromRecord(weeklyLimit);
}

export function parseWeeklyUsagePercent(value: unknown): number | null {
  if (!isPlainRecord(value)) return null;
  const used = readOwn(value, 'usedPercent');
  if (isValidPercent(used)) return used;
  const plan = readPlain(value, 'plan');
  if (!plan) return null;
  const weeklyLimit = readPlain(plan, 'weeklyLimit');
  if (!weeklyLimit) return null;
  const percent = readOwn(weeklyLimit, 'percent');
  return isValidPercent(percent) ? percent : null;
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
  if (typeof threshold === 'number' && Number.isFinite(threshold) && valid >= threshold) {
    return `paused (${valid}% >= ${threshold}%)`;
  }
  return `paused (${valid}%)`;
}

export function usageShouldPause(percent: number | null, threshold: number): boolean {
  if (typeof percent !== 'number' || !Number.isFinite(percent) || percent < 0) return true;
  if (typeof threshold !== 'number' || !Number.isFinite(threshold)) return true;
  return percent >= threshold;
}

function isSpawnChild(value: unknown): value is SpawnHandle {
  if (typeof value !== 'object' || value === null) return false;
  return typeof safeGet(value, 'on') === 'function';
}

function chunkText(chunk: unknown): string {
  if (typeof chunk === 'string') return chunk;
  try {
    if (Buffer.isBuffer(chunk) || chunk instanceof Uint8Array) {
      return Buffer.prototype.toString.call(chunk);
    }
  } catch {
    return '';
  }
  return '';
}

async function readGrokUsageStdout(
  spawn: ProcessSpawn,
  grokCommand: string,
  cwd: string,
): Promise<string> {
  let child: unknown;
  try {
    child = spawn(grokCommand, ['usage', '--json'], { cwd, stdio: CAPTURE_STDIO });
  } catch {
    throw new TypeError('usage spawn returned an invalid child');
  }
  if (!isSpawnChild(child)) {
    throw new TypeError('usage spawn returned an invalid child');
  }
  return new Promise((resolve) => {
    let stdout = '';
    let settled = false;
    const finish = (value: string) => {
      if (settled) return;
      settled = true;
      resolve(value);
    };
    try {
      closeChildStdin(child);
      const stdoutStream = safeGet(child, 'stdout');
      if (stdoutStream && typeof stdoutStream === 'object') {
        const onData = safeGet(stdoutStream, 'on');
        if (typeof onData === 'function') {
          onData.call(stdoutStream, 'data', (chunk: unknown) => {
            try {
              stdout += chunkText(chunk);
            } catch {
              /* hostile chunks are dropped */
            }
          });
        }
      }
      const on = safeGet(child, 'on');
      if (typeof on !== 'function') {
        finish('');
        return;
      }
      on.call(child, 'error', () => finish(''));
      on.call(child, 'close', (code: unknown) => finish(code === 0 ? stdout : ''));
    } catch {
      finish('');
    }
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
    case 'missing_percent': return 'grok usage JSON missing weekly percent';
    default: return 'grok usage JSON missing weekly percent';
  }
}

function defaultPathDirs(): string[] {
  try {
    const pathEnv = process.env.PATH;
    return splitPath(typeof pathEnv === 'string' ? pathEnv : undefined);
  } catch {
    return [];
  }
}

function sanitizePathEntries(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const out: string[] = [];
  for (const index of arrayIndexes(value)) {
    const entry = readOwn(value, index);
    if (typeof entry !== 'string' || entry.includes('\0')) continue;
    out.push(entry);
  }
  return out;
}

function writeUsageUnknown(ctx: object, reason: WeeklyUsageUnknownReason): void {
  const field = readField(ctx, 'stderr');
  const stream = field.state === 'value' && field.value != null ? field.value : process.stderr;
  if (typeof stream !== 'object' || stream === null) return;
  const write = safeGet(stream, 'write');
  if (typeof write !== 'function') return;
  try {
    write.call(stream, `solosteward: ${describeWeeklyUsageUnknown(reason)}\n`);
  } catch {
    /* hostile stderr must not break the read */
  }
}

function finishWeeklyUsageRead(
  ctx: object,
  percent: number | null,
  windowKey: string,
  unknownReason?: WeeklyUsageUnknownReason,
): WeeklyUsageSnapshot {
  if (percent === null && unknownReason && typeof readOwn(ctx, 'usagePercent') !== 'function') {
    writeUsageUnknown(ctx, unknownReason);
  }
  return { percent, windowKey };
}

export async function readWeeklyUsage(ctx: RunContext): Promise<WeeklyUsageSnapshot> {
  if (!isPlainRecord(ctx)) {
    throw new TypeError('readWeeklyUsage context must be a plain object');
  }
  const atField = readField(ctx, 'usagePauseAt');
  const at = atField.state === 'value' && isValidDate(atField.value) ? atField.value : new Date();
  const windowOverride = normalizeWindowKey(readOwn(ctx, 'usagePauseWindowKey'));
  const windowFromAt = windowOverride ?? weeklyUsagePauseWindowKey(null, at);
  const usagePercent = readOwn(ctx, 'usagePercent');
  if (typeof usagePercent === 'function') {
    let raw: unknown;
    try {
      raw = await usagePercent();
    } catch {
      raw = null;
    }
    return {
      percent: isValidPercent(raw) ? raw : null,
      windowKey: windowFromAt,
    };
  }
  const spawn = readOwn(ctx, 'usageSpawn');
  if (typeof spawn !== 'function') {
    return finishWeeklyUsageRead(ctx, null, windowFromAt, 'missing_spawn');
  }
  const pathField = readField(ctx, 'pathEntries');
  const pathDirs = pathField.state === 'value' && pathField.value != null
    ? sanitizePathEntries(pathField.value)
    : defaultPathDirs();
  let grokFound = false;
  try {
    grokFound = await executableOnPath('grok', pathDirs);
  } catch {
    grokFound = false;
  }
  if (!grokFound) {
    return finishWeeklyUsageRead(ctx, null, windowFromAt, 'grok_missing');
  }
  const workspace = readOwn(ctx, 'workspace');
  if (workspace != null && (typeof workspace !== 'string' || workspace.includes('\0'))) {
    return finishWeeklyUsageRead(ctx, null, windowFromAt, 'spawn_failed');
  }
  const cwd = typeof workspace === 'string' ? workspace : '';
  let stdout = '';
  try {
    stdout = await readGrokUsageStdout(spawn as ProcessSpawn, 'grok', cwd);
  } catch {
    return finishWeeklyUsageRead(ctx, null, windowFromAt, 'spawn_failed');
  }
  const windowFallback = windowOverride ?? weeklyUsagePauseWindowKey(null, at);
  if (typeof stdout !== 'string' || !stdout.trim()) {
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
  const snapshot = await readWeeklyUsage(ctx);
  return isValidPercent(snapshot?.percent) ? snapshot.percent : null;
}

function isUsagePauseRow(row: unknown): { key: string } | null {
  if (!isPlainRecord(row)) return null;
  const kind = readOwn(row, 'kind');
  const id = readOwn(row, 'id');
  if (kind !== 'usage_pause' || typeof id !== 'string' || !id.startsWith('usage_pause:')) return null;
  const key = id.slice('usage_pause:'.length);
  return key.length > 0 ? { key } : null;
}

export function syncUsagePauseJournal(
  workspace: string,
  windowKey: string,
  paused: boolean,
  percent: number | null,
): void {
  const safeWorkspace = requireWorkspace(workspace);
  const safeWindowKey = requireWindowKey(windowKey);
  const safePercent = isValidPercent(percent) ? percent : null;
  let inbox: ReturnType<typeof openInbox>;
  try {
    inbox = openInbox(safeWorkspace);
  } catch {
    return;
  }
  try {
    if (paused) {
      const pauseId = usagePauseJournalId(safeWindowKey);
      let existing: unknown;
      try {
        existing = inbox.row(pauseId);
      } catch {
        return;
      }
      if (!existing) {
        inbox.append({ id: pauseId, kind: 'usage_pause', body: { percent: safePercent, window: safeWindowKey } });
      }
      return;
    }
    let listed: unknown;
    try {
      listed = inbox.rows();
    } catch {
      return;
    }
    for (const row of ownElements(listed)) {
      const pause = isUsagePauseRow(row);
      if (!pause) continue;
      const resumeId = usageResumeJournalId(pause.key);
      let existing: unknown;
      try {
        existing = inbox.row(resumeId);
      } catch {
        continue;
      }
      if (existing) continue;
      try {
        inbox.append({ id: resumeId, kind: 'usage_resume', body: { percent: safePercent, window: pause.key } });
      } catch {
        continue;
      }
    }
  } catch {
    return;
  }
}

function nonNegativeCount(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return 0;
  return Math.floor(value);
}

function claimLabel(value: unknown): string {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value <= 0) return 'idle';
  return String(value);
}

export function formatPollCycleLine(
  at: Date,
  eligibleCount: number,
  claimedIssue: number | null,
  usage: WeeklyUsageSnapshot,
  paused: boolean,
  threshold: number,
): string {
  if (!isValidDate(at)) {
    throw new TypeError('formatPollCycleLine requires a valid Date');
  }
  let stamp: unknown;
  try {
    stamp = at.toISOString();
  } catch {
    throw new TypeError('formatPollCycleLine requires a valid Date');
  }
  if (typeof stamp !== 'string' || CONTROL_CHARS.test(stamp)) {
    throw new TypeError('formatPollCycleLine requires a valid Date');
  }
  const safeEligible = nonNegativeCount(eligibleCount);
  const claim = claimLabel(claimedIssue);
  const rawPercent = isPlainRecord(usage) ? readOwn(usage, 'percent') : null;
  const usageText = weeklyUsagePauseReason(typeof rawPercent === 'number' ? rawPercent : null, threshold, paused);
  return `${stamp} eligible=${safeEligible} claim=${claim} usage=${usageText}`;
}
