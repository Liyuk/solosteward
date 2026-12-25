/** Liveness, crash-restart/rollback, and pin-upgrade wrapper around the persistent supervisor session. */
import { appendFile, mkdir, readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';

import { openInbox, type InboxRow } from './inbox.ts';
import {
  startInboundWebhookServer,
  type InboundWebhookServer,
  type InboundWebhookServerOptions,
} from './inbox-ingest.ts';
import { displayStage, runProjectCycle, type LaneForge } from './lanes.ts';
import { createDefaultOutboxSink, type WebhookFetch } from './outbox.ts';
import { loadProjectConfig } from './project-config.ts';
import {
  appendProjectLog,
  appendQueueSnapshot,
  appendSchedLogEvent,
  assertSafeSupervisorName,
  dataRoot,
  DEFAULT_SUPERVISOR,
  groupProjectsBySupervisor,
  listSupervisors,
  loadRegistry,
  loadState,
  loadSupervisorSession,
  projectDir,
  projectsForSupervisor,
  readPendingPin,
  resolveProjectSupervisor,
  resolveSupervisorForSlug,
  saveState,
  supervisorDir,
  writePendingPin,
  type ProjectRecord,
  type ProjectState,
} from './registry.ts';
import { oneLine } from './redact.ts';
import {
  collectSupervisorSnapshot,
  deliverSupervisorWake,
  evaluateLaneStall,
  loadSupervisorBinding,
  readLaneStages,
  resolveStallMs,
  runSupervisorChat,
  type LaneStageMap,
  type OutboxSink,
  type SupervisorBinding,
} from './supervisor-control.ts';
import {
  loadSupervisorInboxCursor,
  openSupervisorInbox,
  saveSupervisorInboxCursor,
} from './supervisor-inbox.ts';
import {
  activateInstalledPin,
  candidateInstallDir,
  defaultReleasesRoot,
  extractPinFromGitArchive,
  pinInstallIsCurrent,
  readActiveSha,
  releasesRootForEntry,
  resetSupervisedStarts,
  resolvePinnedSha,
  runPinRollback,
  recordSupervisedStart,
  supervisedStartLimitExceeded,
  UPGRADE_RESTART_EXIT,
  type UpgradeForge,
} from './upgrade.ts';
import type { ProcessSpawn } from './types.ts';

export type SupervisorEvent = InboxRow;

export type SupervisorWakeResult = {
  restart?: boolean;
  advanceFailed?: boolean;
  upgradeSha?: string;
  upgradeCheckout?: string;
};

export type SupervisorSession = {
  ensureAlive(): Promise<void>;
  deliver(events: SupervisorEvent[]): Promise<SupervisorWakeResult | void>;
};

/** Date millisecond domain. Outside this, `new Date(ms).toISOString()` throws RangeError. */
const MAX_DATE_MS = 8.64e15;
const CONTROL_CHARS = /[\0\r\n]/;

type AnyFn = (...args: never[]) => unknown;

/** Format untrusted values, including Symbol and null-prototype objects, without throwing. */
function describe(value: unknown): string {
  try {
    if (typeof value === 'string') return value.includes('\0') ? value.split('\0').join('\\0') : value;
    if (typeof value === 'symbol') return Symbol.prototype.toString.call(value);
    if (value === null) return 'null';
    if (value === undefined) return 'undefined';
    if (typeof value === 'number') {
      if (Number.isNaN(value)) return 'NaN';
      if (value === Infinity) return 'Infinity';
      if (value === -Infinity) return '-Infinity';
      return String(value);
    }
    if (typeof value === 'boolean' || typeof value === 'bigint') return String(value);
    if (typeof value === 'function') return '[function]';
    return Object.prototype.toString.call(value);
  } catch {
    return 'unknown';
  }
}

/** Format thrown values, including Symbol and null-prototype objects, without String(). */
function errorText(err: unknown): string {
  try {
    if (err instanceof Error) {
      const message = err.message;
      if (typeof message === 'string') {
        return message.includes('\0') ? message.split('\0').join('\\0') : message;
      }
      return describe(message);
    }
  } catch {
    return describe(err);
  }
  return describe(err);
}

function isPayloadError(err: unknown): boolean {
  try {
    return err instanceof TypeError || err instanceof RangeError;
  } catch {
    return false;
  }
}

function isErrorInstance(err: unknown): err is Error {
  try {
    return err instanceof Error;
  } catch {
    return false;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** process.env and Object.create(null) are env maps. Arrays and collections are not. */
function isEnvRecord(value: unknown): value is NodeJS.ProcessEnv {
  if (!isRecord(value)) return false;
  if (ArrayBuffer.isView(value)) return false;
  if (
    value instanceof Map
    || value instanceof Set
    || value instanceof WeakMap
    || value instanceof WeakSet
    || value instanceof Date
    || value instanceof RegExp
    || value instanceof Error
    || value instanceof Promise
  ) return false;
  return true;
}

function readOwn(record: object, key: string): unknown {
  try {
    if (!Object.hasOwn(record, key)) return undefined;
    return (record as Record<string, unknown>)[key];
  } catch {
    return undefined;
  }
}

function asFn(value: unknown): AnyFn | undefined {
  return typeof value === 'function' ? value as AnyFn : undefined;
}

function displayToken(value: unknown): string {
  if (typeof value === 'string') return value.includes('\0') ? '' : value;
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  if (typeof value === 'bigint') {
    try {
      return String(value);
    } catch {
      return '';
    }
  }
  return '';
}

function laneTitle(value: unknown): string {
  if (typeof value === 'string') {
    if (value.includes('\0') || value === '') return '(untitled)';
    return value;
  }
  if (value == null) return '(untitled)';
  const text = displayToken(value);
  return text || '(untitled)';
}

function optionalField(value: unknown): string {
  if (value == null) return '';
  return displayToken(value);
}

function usableHome(home: unknown): string | undefined {
  if (typeof home !== 'string' || home.includes('\0') || home.trim() === '') return undefined;
  return home;
}

/** Nullish home uses the fallback. Blank, NUL, Symbol, and non-strings are refused. */
function resolveHome(home: unknown, fallback: string): string | undefined {
  if (home == null) return fallback;
  return usableHome(home);
}

function resolveEnv(env: unknown): NodeJS.ProcessEnv {
  if (env == null) return process.env;
  return isEnvRecord(env) ? env : {};
}

function cleanControlString(value: unknown): string {
  if (typeof value !== 'string' || CONTROL_CHARS.test(value)) return '';
  return value.trim();
}

function inDateRange(value: number): boolean {
  return Number.isFinite(value) && Math.abs(value) <= MAX_DATE_MS;
}

function isoFromMs(ms: number): string {
  try {
    return new Date(ms).toISOString();
  } catch {
    return new Date().toISOString();
  }
}

function thrownLine(err: unknown): string {
  return oneLine(errorText(err));
}

function isSession(value: unknown): value is SupervisorSession {
  return isRecord(value) && typeof value.ensureAlive === 'function' && typeof value.deliver === 'function';
}

function ownSession(sessions: unknown, supervisor: string): SupervisorSession | undefined {
  if (!isRecord(sessions)) return undefined;
  try {
    if (!Object.hasOwn(sessions, supervisor)) return undefined;
    const candidate = sessions[supervisor];
    return isSession(candidate) ? candidate : undefined;
  } catch {
    return undefined;
  }
}

function asInboxRow(value: unknown): InboxRow | null {
  if (!isRecord(value)) return null;
  const id = readOwn(value, 'id');
  if (typeof id !== 'string' || id.trim() === '' || id.includes('\0')) return null;
  const kind = readOwn(value, 'kind');
  const bodyRaw = readOwn(value, 'body');
  return {
    id,
    kind: typeof kind === 'string' && !kind.includes('\0') ? kind : '',
    body: isRecord(bodyRaw) ? bodyRaw : {},
  };
}

function normalizeWake(value: unknown): SupervisorWakeResult {
  if (!isRecord(value)) return {};
  const upgradeSha = readOwn(value, 'upgradeSha');
  const upgradeCheckout = readOwn(value, 'upgradeCheckout');
  return {
    restart: readOwn(value, 'restart') === true,
    advanceFailed: readOwn(value, 'advanceFailed') === true,
    ...(typeof upgradeSha === 'string' && upgradeSha.trim() !== '' && !upgradeSha.includes('\0')
      ? { upgradeSha: upgradeSha.trim() }
      : {}),
    ...(typeof upgradeCheckout === 'string' && !upgradeCheckout.includes('\0')
      ? { upgradeCheckout }
      : {}),
  };
}

function stalledMinutes(map: unknown, laneId: string): number | undefined {
  if (!(map instanceof Map) || !laneId) return undefined;
  let value: unknown;
  try {
    value = map.get(laneId);
  } catch {
    return undefined;
  }
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return undefined;
  const minutes = Math.floor(value / 60_000);
  return Number.isFinite(minutes) && minutes >= 0 ? minutes : undefined;
}

function rethrowSafe(err: unknown): never {
  if (isErrorInstance(err) && !isPayloadError(err)) throw err;
  throw new Error(errorText(err));
}

export function formatProjectStatus(
  record: Pick<ProjectRecord, 'owner' | 'repo'> | unknown,
  state: ProjectState | unknown,
  options: { stalledByLaneId?: Map<string, number> } | unknown = {},
): string {
  if (!isRecord(record) || !isRecord(state)) return '';
  const lines = [`${displayToken(readOwn(record, 'owner'))}/${displayToken(readOwn(record, 'repo'))}`];
  const lanes = readOwn(state, 'lanes');
  const stalledByLaneId = isRecord(options) ? readOwn(options, 'stalledByLaneId') : undefined;
  if (Array.isArray(lanes)) {
    for (const lane of lanes) {
      if (!isRecord(lane)) continue;
      const id = displayToken(readOwn(lane, 'id'));
      const issue = readOwn(lane, 'issue');
      if (issue == null) {
        lines.push(`lane ${id}  idle`);
        continue;
      }
      const parts = [
        `lane ${id}`,
        `#${displayToken(issue)}`,
        laneTitle(readOwn(lane, 'title')),
        displayStage(lane as ProjectState['lanes'][number]),
        optionalField(readOwn(lane, 'startedAt')),
        optionalField(readOwn(lane, 'lastLog')),
      ];
      const stalled = stalledMinutes(stalledByLaneId, id);
      if (stalled != null) parts.push(`stalled (${stalled}m)`);
      lines.push(parts.join('  '));
    }
  }
  const pause = readOwn(state, 'pauseReason');
  if (typeof pause === 'string' && pause && !pause.includes('\0')) lines.push(`pause  ${pause}`);
  return `${lines.join('\n')}\n`;
}

async function formatProjectsStatusBlocks(
  home: string,
  projects: ProjectRecord[],
  nowMs: number,
  stallMs: number,
  stageMap: LaneStageMap,
): Promise<string[]> {
  if (!projects.length) return ['projects: none'];
  const blocks: string[] = [];
  for (const project of projects) {
    let config;
    try {
      config = await loadProjectConfig(project.checkout);
    } catch {
      config = undefined;
    }
    const state = await loadState(home, project.slug, config);
    const stalledByLaneId = new Map<string, number>();
    const lanes = Array.isArray(state?.lanes) ? state.lanes : [];
    for (const lane of lanes) {
      if (!lane || typeof lane !== 'object') continue;
      const laneId = displayToken((lane as { id?: unknown }).id);
      if (!laneId) continue;
      const stall = evaluateLaneStall(lane, stageMap[`${project.slug}:${laneId}`], nowMs, stallMs);
      if (stall.stalled && typeof stall.stalledMs === 'number' && Number.isFinite(stall.stalledMs) && stall.stalledMs >= 0) {
        stalledByLaneId.set(laneId, stall.stalledMs);
      }
    }
    blocks.push(formatProjectStatus(project, state, { stalledByLaneId }).trimEnd());
  }
  return blocks;
}

export async function formatRegistryStatus(
  home: string,
  options: { now?: () => number; stallMs?: number; env?: NodeJS.ProcessEnv; supervisor?: string } | unknown = {},
): Promise<string> {
  try {
    return await formatRegistryStatusInner(home, options);
  } catch (err) {
    if (isPayloadError(err)) return 'projects: none\n';
    throw err;
  }
}

async function formatRegistryStatusInner(
  home: unknown,
  options: unknown,
): Promise<string> {
  if (typeof home !== 'string' || home.includes('\0')) return 'projects: none\n';
  const opts = isRecord(options) ? options : {};
  const nowMs = resolveNowMs(readOwn(opts, 'now'));
  const env = readOwn(opts, 'env');
  const stallMs = resolveStallMs({
    stallMs: readOwn(opts, 'stallMs') as number | undefined,
    env: isEnvRecord(env) ? env : undefined,
  });
  const supervisorRaw = readOwn(opts, 'supervisor');
  if (supervisorRaw !== undefined) {
    if (typeof supervisorRaw !== 'string' || supervisorRaw.includes('\0')) return 'invalid supervisor\n';
    let target: string;
    try {
      target = assertSafeSupervisorName(supervisorRaw);
    } catch {
      return 'invalid supervisor\n';
    }
    const stageMap = await readLaneStages(home, target);
    const projects = await projectsForSupervisor(home, target);
    const blocks = await formatProjectsStatusBlocks(home, projects, nowMs, stallMs, stageMap);
    const session = await loadSupervisorSession(home, target);
    if (session) {
      blocks.push(`supervisor  ${session.status}  ${session.sessionId}  turns=${session.turnCount}`);
    }
    return `${blocks.join('\n')}\n`;
  }

  const registry = await loadRegistry(home);
  const grouped = await groupProjectsBySupervisor(home);
  const hasNamed = (registry.supervisors ?? []).length > 0
    || [...grouped.keys()].some((name) => name !== DEFAULT_SUPERVISOR);

  if (!hasNamed) {
    const stageMap = await readLaneStages(home, DEFAULT_SUPERVISOR);
    const blocks = await formatProjectsStatusBlocks(home, registry.projects, nowMs, stallMs, stageMap);
    const session = await loadSupervisorSession(home, DEFAULT_SUPERVISOR);
    if (session) {
      blocks.push(`supervisor  ${session.status}  ${session.sessionId}  turns=${session.turnCount}`);
    }
    return `${blocks.join('\n')}\n`;
  }

  const defaultProjects = grouped.get(DEFAULT_SUPERVISOR) ?? [];
  const defaultSession = await loadSupervisorSession(home, DEFAULT_SUPERVISOR);
  const orderedSupervisors: string[] = [];
  if (defaultProjects.length > 0 || defaultSession !== null) {
    orderedSupervisors.push(DEFAULT_SUPERVISOR);
  }
  for (const sup of grouped.keys()) {
    if (sup !== DEFAULT_SUPERVISOR && !orderedSupervisors.includes(sup)) {
      orderedSupervisors.push(sup);
    }
  }

  const groups: string[] = [];
  for (const sup of orderedSupervisors) {
    const stageMap = await readLaneStages(home, sup);
    const blocks = [`supervisor: ${sup}`];
    blocks.push(...await formatProjectsStatusBlocks(home, grouped.get(sup) ?? [], nowMs, stallMs, stageMap));
    const session = sup === DEFAULT_SUPERVISOR
      ? defaultSession
      : await loadSupervisorSession(home, sup);
    if (session) {
      blocks.push(`supervisor  ${session.status}  ${session.sessionId}  turns=${session.turnCount}`);
    }
    groups.push(blocks.join('\n'));
  }
  return `${groups.join('\n\n')}\n`;
}

export type SuperviseDeps = {
  home?: string;
  supervisor?: string;
  env?: NodeJS.ProcessEnv;
  spawn?: ProcessSpawn;
  entryPath?: string;
  releasesRoot?: string;
  once?: boolean;
  cycleMs?: number;
  ciPollMs?: number;
  heartbeatMs?: number;
  retryBaseMs?: number;
  retryMaxMs?: number;
  stallMs?: number;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  installPin?: (checkout: string, sha: string) => Promise<void>;
  upgradeForge?: UpgradeForge;
  onRollback?: (pending: { sha: string; slug: string; issue: number } | null) => Promise<void>;
  session?: SupervisorSession;
  sessions?: Record<string, SupervisorSession>;
  createSession?: (supervisor: string) => SupervisorSession;
  inbox?: ReturnType<typeof openInbox>;
  onError?: (err: unknown) => void | Promise<void>;
  onNote?: (line: string) => void | Promise<void>;
  /** Test hook: the session's advance directive runs this instead of a lane cycle. */
  advanceProject?: (project: ProjectRecord) => Promise<{ restart: boolean }>;
  /** Explicit supervisor harness. Production reads ~/.solosteward/supervisor.json. */
  supervisorBinding?: SupervisorBinding;
  openForge?: (project: ProjectRecord) => Promise<LaneForge>;
  outbox?: OutboxSink;
  fetch?: WebhookFetch;
  /** Optional actor recorded in sched.log start events. */
  startBy?: 'unit' | 'watchdog' | 'manual';
  /** Test hook: override inbound webhook server startup when inbox port is configured. */
  startWebhookServer?: (options: InboundWebhookServerOptions) => Promise<InboundWebhookServer>;
};

export type InboundWebhookConfig = {
  host: string;
  port: number;
  secret?: string;
};

function readEnvString(env: object, primary: string, fallback: string): string {
  const read = (key: string): string => {
    let value: unknown;
    try {
      value = (env as Record<string, unknown>)[key];
    } catch {
      return '';
    }
    if (typeof value !== 'string' || value.includes('\0')) return '';
    return value.trim();
  };
  return read(primary) || read(fallback);
}

function parsePort(raw: unknown): number | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    // Decimal digits only: reject hex (0x50), scientific (1e2), signed (+80), and 80.0.
    if (!/^\d+$/.test(trimmed)) return undefined;
    const num = Number(trimmed);
    return Number.isInteger(num) && num >= 0 && num <= 65535 ? num : undefined;
  }
  if (typeof raw === 'number') {
    return Number.isInteger(raw) && raw >= 0 && raw <= 65535 ? raw : undefined;
  }
  return undefined;
}

function resolvePositiveMs(value: number | undefined, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : fallback;
}

function resolveNonNegativeMs(value: number | undefined, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : fallback;
}

function resolveNowMs(now: unknown): number {
  if (typeof now !== 'function') return Date.now();
  let value: unknown;
  try {
    value = (now as () => unknown)();
  } catch {
    return Date.now();
  }
  if (typeof value !== 'number' || !inDateRange(value)) return Date.now();
  return value;
}

export async function loadInboundWebhookConfig(
  home: unknown,
  env: unknown = process.env,
): Promise<InboundWebhookConfig | null> {
  const safeEnv = isEnvRecord(env) ? env : {};
  let parsed: unknown = null;
  const root = usableHome(home);
  if (root) {
    try {
      parsed = JSON.parse(await readFile(join(dataRoot(root), 'supervisor.json'), 'utf8'));
    } catch {
      parsed = null;
    }
  }

  const row = isRecord(parsed) ? parsed : null;

  const envPort = parsePort(readOwn(safeEnv, 'SOLOSTEWARD_INBOX_PORT'))
    ?? parsePort(readOwn(safeEnv, 'ROUNDTABLE_INBOX_PORT'));
  const filePort = row ? parsePort(readOwn(row, 'inboxPort')) : undefined;
  const port = envPort ?? filePort;
  if (port === undefined) return null;

  const envHost = cleanControlString(readEnvString(safeEnv, 'SOLOSTEWARD_INBOX_HOST', 'ROUNDTABLE_INBOX_HOST'));
  const fileHost = cleanControlString(row ? readOwn(row, 'inboxHost') : undefined);
  const host = envHost || fileHost || '127.0.0.1';

  const envSecret = cleanControlString(readEnvString(safeEnv, 'SOLOSTEWARD_INBOX_SECRET', 'ROUNDTABLE_INBOX_SECRET'));
  const fileSecret = cleanControlString(row ? readOwn(row, 'inboxSecret') : undefined);
  const authKey = envSecret || fileSecret || undefined;

  return { host, port, ['secret']: authKey };
}

export const DEFAULT_CYCLE_MS = 300_000;
export const DEFAULT_CI_POLL_MS = 60_000;
export const DEFAULT_RETRY_BASE_MS = 30_000;
export const DEFAULT_RETRY_MAX_MS = 30 * 60_000;
const DEFAULT_HEARTBEAT_MS = 6 * 60 * 60 * 1000;

function computeRetryBackoffMs(failures: number, baseMs: number, maxMs: number): number {
  if (failures <= 0) return 0;
  const exp = Math.min(failures - 1, 20);
  return Math.min(maxMs, baseMs * 2 ** exp);
}

async function hasAnyCiWaitLane(home: string, supervisor?: string): Promise<boolean> {
  const projects = supervisor === undefined
    ? (await loadRegistry(home)).projects
    : await projectsForSupervisor(home, supervisor);
  for (const project of projects) {
    let config;
    try {
      config = await loadProjectConfig(project.checkout);
    } catch {
      config = undefined;
    }
    const state = await loadState(home, project.slug, config);
    if (state.lanes.some((lane) => lane.issue != null && lane.stage === 'ci-wait')) {
      return true;
    }
  }
  return false;
}

type SupervisorWakeTracker = {
  lastDeliveredFingerprint: string | null;
  lastDeliveredAt: number | null;
  wasQueueEmpty: boolean;
  hasCiWaitLanes: boolean;
  consecutiveFailures: number;
  retryAt: number | null;
  lastCheckedAt: number | null;
};

async function loadConsumedGlobalIds(
  home: string,
  supervisor: string,
  unappliedGlobal: InboxRow[],
): Promise<Set<string>> {
  const cursor = await loadSupervisorInboxCursor(home, supervisor);
  if (!cursor) return new Set<string>();
  const rawIds = cursor.consumedIds;
  if (Array.isArray(rawIds)) {
    return new Set(rawIds.filter((id): id is string => typeof id === 'string'));
  }
  if (typeof cursor.lastId === 'string' && cursor.lastId.length > 0) {
    const idx = unappliedGlobal.findIndex((row) => row.id === cursor.lastId);
    if (idx >= 0) {
      return new Set(unappliedGlobal.slice(0, idx + 1).map((row) => row.id));
    }
  }
  return new Set<string>();
}

async function resolveGlobalRowTargets(
  home: string,
  row: InboxRow,
  activeSupervisors: string[],
): Promise<string[]> {
  const body = isRecord(row) ? readOwn(row, 'body') : undefined;
  const record = isRecord(body) ? body : {};
  const rawSup = readOwn(record, 'supervisor');
  if (typeof rawSup === 'string' && rawSup.trim() !== '' && !rawSup.includes('\0')) {
    try {
      return [assertSafeSupervisorName(rawSup.trim())];
    } catch {
      return [DEFAULT_SUPERVISOR];
    }
  }
  const rawSlug = readOwn(record, 'slug');
  if (typeof rawSlug === 'string' && rawSlug.trim() !== '' && !rawSlug.includes('\0')) {
    return [await resolveSupervisorForSlug(home, rawSlug.trim())];
  }
  return [...activeSupervisors];
}

async function resolveActiveSupervisors(
  home: string,
  unappliedGlobal: InboxRow[],
  now?: () => number,
): Promise<string[]> {
  const active = [DEFAULT_SUPERVISOR];
  const seen = new Set<string>([DEFAULT_SUPERVISOR]);
  const grouped = await groupProjectsBySupervisor(home);
  const registered = await listSupervisors(home);

  const candidates = new Set<string>();
  for (const sup of registered) candidates.add(sup.name);
  for (const sup of grouped.keys()) candidates.add(sup);

  const globalTargetSupervisors = new Set<string>();
  for (const row of unappliedGlobal) {
    const body = isRecord(row) ? readOwn(row, 'body') : undefined;
    const record = isRecord(body) ? body : {};
    const rawSup = readOwn(record, 'supervisor');
    if (typeof rawSup === 'string' && rawSup.trim() !== '' && !rawSup.includes('\0')) {
      try {
        globalTargetSupervisors.add(assertSafeSupervisorName(rawSup.trim()));
      } catch {
        // ignore invalid supervisor name in row body
      }
    } else if (typeof readOwn(record, 'slug') === 'string') {
      const slug = (readOwn(record, 'slug') as string).trim();
      if (slug && !slug.includes('\0')) {
        globalTargetSupervisors.add(await resolveSupervisorForSlug(home, slug));
      }
    }
  }

  for (const name of candidates) {
    if (seen.has(name)) continue;
    const hasProjects = (grouped.get(name)?.length ?? 0) > 0;
    const hasSupInbox = openSupervisorInbox(home, { now, supervisor: name }).pending().length > 0;
    let hasGlobalInbox = false;
    if (!hasProjects && !hasSupInbox && globalTargetSupervisors.has(name)) {
      const consumed = await loadConsumedGlobalIds(home, name, unappliedGlobal);
      hasGlobalInbox = unappliedGlobal.some((row) => {
        const body = isRecord(row) ? readOwn(row, 'body') : undefined;
        const record = isRecord(body) ? body : {};
        const rawSupValue = readOwn(record, 'supervisor');
        const rawSup = typeof rawSupValue === 'string' ? rawSupValue.trim() : '';
        return rawSup === name && !consumed.has(row.id);
      });
    }
    if (hasProjects || hasSupInbox || hasGlobalInbox) {
      seen.add(name);
      active.push(name);
    }
  }
  return active;
}

type SleepController = {
  wait: (ms: number) => Promise<void>;
  wake: () => void;
  consumePending: () => void;
  dispose: () => void;
};

function createSleepController(customSleep?: (ms: number) => Promise<void>): SleepController {
  let pendingWake = false;
  let disposed = false;
  let currentTimer: ReturnType<typeof setTimeout> | null = null;
  let currentWake: (() => void) | null = null;

  return {
    consumePending() {
      pendingWake = false;
    },
    wake() {
      if (disposed) return;
      if (currentWake) {
        const trigger = currentWake;
        currentWake = null;
        pendingWake = false;
        trigger();
        return;
      }
      pendingWake = true;
    },
    async wait(ms: number) {
      if (disposed) return;
      if (pendingWake) {
        pendingWake = false;
        return;
      }
      if (typeof customSleep === 'function') {
        await new Promise<void>((resolve, reject) => {
          let settled = false;
          const cleanup = () => {
            if (currentWake === onWake) currentWake = null;
          };
          const onWake = () => {
            if (settled) return;
            settled = true;
            cleanup();
            resolve();
          };
          currentWake = onWake;
          customSleep(ms).then(
            () => {
              if (settled) return;
              settled = true;
              cleanup();
              resolve();
            },
            (err) => {
              if (settled) return;
              settled = true;
              cleanup();
              reject(err);
            },
          );
        });
        return;
      }
      await new Promise<void>((resolve) => {
        let settled = false;
        const timer = setTimeout(() => {
          if (settled) return;
          settled = true;
          if (currentWake === onWake) currentWake = null;
          if (currentTimer === timer) currentTimer = null;
          resolve();
        }, ms);
        const onWake = () => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          if (currentWake === onWake) currentWake = null;
          if (currentTimer === timer) currentTimer = null;
          resolve();
        };
        currentTimer = timer;
        currentWake = onWake;
      });
    },
    dispose() {
      disposed = true;
      pendingWake = false;
      if (currentTimer !== null) {
        clearTimeout(currentTimer);
        currentTimer = null;
      }
      if (currentWake !== null) {
        const trigger = currentWake;
        currentWake = null;
        trigger();
      }
    },
  };
}

/**
 * Liveness and pin-upgrade wrapper around the persistent supervisor session.
 * Handles launchd crash-restart counting/rollback, wakes the supervisor session
 * with pending inbox and tick events, and exits with UPGRADE_RESTART_EXIT on pin upgrades.
 */
export async function supervise(deps: SuperviseDeps = {}): Promise<number> {
  if (!isRecord(deps)) return 1;
  const home = resolveHome(deps.home, homedir());
  if (!home) return 1;
  const env = resolveEnv(deps.env);
  const startsAt = join(dataRoot(home), 'supervisor-starts');
  const supervisorKind = readEnvString(env, 'SOLOSTEWARD_SUPERVISOR', 'ROUNDTABLE_SUPERVISOR');
  if (supervisorKind === 'launchd') {
    const starts = await recordSupervisedStart(startsAt);
    if (supervisedStartLimitExceeded(starts)) {
      return rollbackPending(deps, home, startsAt);
    }
  }
  const sleepFn = asFn(deps.sleep) as ((ms: number) => Promise<void>) | undefined;
  const sleepController = createSleepController(sleepFn);
  const cycleMs = resolvePositiveMs(deps.cycleMs, DEFAULT_CYCLE_MS);
  const ciPollMs = resolveNonNegativeMs(deps.ciPollMs, DEFAULT_CI_POLL_MS);
  const heartbeatMs = resolvePositiveMs(deps.heartbeatMs, DEFAULT_HEARTBEAT_MS);
  const retryBaseMs = resolvePositiveMs(deps.retryBaseMs, DEFAULT_RETRY_BASE_MS);
  const retryMaxMs = Math.max(resolvePositiveMs(deps.retryMaxMs, DEFAULT_RETRY_MAX_MS), retryBaseMs);
  const gapThresholdMs = Math.max(cycleMs * 2, 120_000);
  const startBy: 'unit' | 'watchdog' | 'manual' = deps.startBy === 'unit' || deps.startBy === 'watchdog' || deps.startBy === 'manual'
    ? deps.startBy
    : (supervisorKind === 'launchd' ? 'unit' : 'manual');
  const trackers = new Map<string, SupervisorWakeTracker>();
  const startedSlugs = new Set<string>();
  const lastTickBySlug = new Map<string, number>();
  const sessionCache = new Map<string, SupervisorSession>();
  const createSession = asFn(deps.createSession) as ((supervisor: string) => SupervisorSession) | undefined;
  const getSession = (supervisor: string): SupervisorSession => {
    const owned = ownSession(deps.sessions, supervisor);
    if (owned) return owned;
    if (createSession) {
      let cached = sessionCache.get(supervisor);
      if (!cached) {
        const created = createSession(supervisor);
        if (!isSession(created)) throw new Error('createSession returned a malformed session');
        cached = created;
        sessionCache.set(supervisor, cached);
      }
      return cached;
    }
    if (supervisor === DEFAULT_SUPERVISOR && isSession(deps.session)) return deps.session;
    let cached = sessionCache.get(supervisor);
    if (!cached) {
      cached = createDefaultSupervisorSession(deps, home, supervisor);
      sessionCache.set(supervisor, cached);
    }
    return cached;
  };
  let webhookServer: InboundWebhookServer | null = null;

  const webhookConfig = await loadInboundWebhookConfig(home, env);
  const startServer = deps.startWebhookServer === undefined
    ? startInboundWebhookServer
    : asFn(deps.startWebhookServer) as ((options: InboundWebhookServerOptions) => Promise<InboundWebhookServer>) | undefined;
  if (webhookConfig && startServer && (!deps.once || deps.startWebhookServer)) {
    try {
      const started = await startServer({
        home,
        host: webhookConfig.host,
        port: webhookConfig.port,
        ['secret']: webhookConfig.secret,
        now: typeof deps.now === 'function' ? () => resolveNowMs(deps.now) : undefined,
        onMessage: (event) => {
          if (isRecord(event) && event.deduplicated !== true && !deps.once) {
            sleepController.wake();
          }
        },
      });
      if (!isRecord(started) || typeof started.close !== 'function') {
        throw new Error('inbound webhook server returned a malformed handle');
      }
      webhookServer = started as InboundWebhookServer;
      const hostText = displayToken(readOwn(started, 'host'));
      const portText = displayToken(readOwn(started, 'port'));
      const note = `inbound webhook listening on ${hostText}:${portText}`;
      await appendSupervisorLog(home, note);
      if (typeof deps.onNote === 'function') await deps.onNote(note);
    } catch (err) {
      const line = thrownLine(err);
      const note = `inbound webhook server failed: ${line}`;
      await appendSupervisorLog(home, note);
      if (typeof deps.onNote === 'function') await deps.onNote(note);
      if (typeof deps.onError === 'function') await deps.onError(err);
    }
  }

  try {
    for (;;) {
      sleepController.consumePending();
      let activeSupervisors: string[] = [DEFAULT_SUPERVISOR];
      let hadSupervisorError = false;
      try {
        const inbox = isRecord(deps.inbox)
          && typeof deps.inbox.rows === 'function'
          && typeof deps.inbox.applied === 'function'
          && typeof deps.inbox.markApplied === 'function'
          ? deps.inbox
          : openInbox(home);
        let listedRows: unknown;
        try {
          listedRows = inbox.rows();
        } catch (err) {
          throw new Error(`inbox.rows failed (${errorText(err)})`);
        }
        const unappliedGlobal = (Array.isArray(listedRows) ? listedRows : [])
          .map((row) => asInboxRow(row))
          .filter((row): row is InboxRow => row !== null)
          .filter((row) => {
            try {
              return !inbox.applied(row.id);
            } catch (err) {
              throw new Error(`inbox.applied failed (${errorText(err)})`);
            }
          });
        const unappliedGlobalIds = new Set(unappliedGlobal.map((row) => row.id));
        activeSupervisors = await resolveActiveSupervisors(
          home,
          unappliedGlobal,
          typeof deps.now === 'function' ? () => resolveNowMs(deps.now) : undefined,
        );

        const rowTargets = new Map<string, string[]>();
        for (const row of unappliedGlobal) {
          rowTargets.set(row.id, await resolveGlobalRowTargets(home, row, activeSupervisors));
        }

        const cursors = new Map<string, Set<string>>();
        const ensureCursor = async (sup: string): Promise<Set<string>> => {
          let set = cursors.get(sup);
          if (!set) {
            set = await loadConsumedGlobalIds(home, sup, unappliedGlobal);
            cursors.set(sup, set);
          }
          return set;
        };
        for (const sup of activeSupervisors) {
          await ensureCursor(sup);
        }

        const markConsumedGlobalRows = async () => {
          for (const row of unappliedGlobal) {
            const targets = rowTargets.get(row.id) ?? [];
            if (targets.length === 0) continue;
            let allConsumed = true;
            for (const target of targets) {
              const set = await ensureCursor(target);
              if (!set.has(row.id)) {
                allConsumed = false;
                break;
              }
            }
            if (allConsumed) {
              inbox.markApplied(row.id);
            }
          }
        };

        for (const sup of activeSupervisors) {
          let tracker = trackers.get(sup);
          if (!tracker) {
            tracker = {
              lastDeliveredFingerprint: null,
              lastDeliveredAt: null,
              wasQueueEmpty: false,
              hasCiWaitLanes: false,
              consecutiveFailures: 0,
              retryAt: null,
              lastCheckedAt: null,
            };
            trackers.set(sup, tracker);
          }
          const nowMs = resolveNowMs(deps.now);
          tracker.lastCheckedAt = nowMs;
          try {
            const consumed = await ensureCursor(sup);
            const pending = unappliedGlobal.filter(
              (row) => (rowTargets.get(row.id) ?? []).includes(sup) && !consumed.has(row.id),
            );
            const snapshot = await collectSupervisorSnapshot(home, {
              supervisor: sup,
              openForge: typeof deps.openForge === 'function' ? deps.openForge : undefined,
              env,
              now: typeof deps.now === 'function' ? () => resolveNowMs(deps.now) : undefined,
              stallMs: deps.stallMs,
            });
            tracker.hasCiWaitLanes = snapshot.hasCiWaitLanes;
            if (snapshot.queueSnapshots) {
              for (const row of snapshot.queueSnapshots) {
                await appendQueueSnapshot(home, row.slug, row.snapshot);
                const at = isoFromMs(nowMs);
                if (!startedSlugs.has(row.slug)) {
                  startedSlugs.add(row.slug);
                  await appendSchedLogEvent(home, row.slug, {
                    kind: 'start',
                    at,
                    pid: process.pid,
                    by: startBy,
                  });
                }
                const prevTickMs = lastTickBySlug.get(row.slug);
                if (prevTickMs !== undefined) {
                  const elapsedMs = nowMs - prevTickMs;
                  if (elapsedMs > gapThresholdMs) {
                    await appendSchedLogEvent(home, row.slug, {
                      kind: 'gap',
                      at,
                      seconds: Math.round(elapsedMs / 1000),
                    });
                  }
                }
                lastTickBySlug.set(row.slug, nowMs);
              }
            }
            const queueBecameEmpty = snapshot.queueEmpty
              && tracker.lastDeliveredFingerprint !== null
              && !tracker.wasQueueEmpty;
            const heartbeatDue = tracker.lastDeliveredAt !== null
              && (nowMs - tracker.lastDeliveredAt) >= heartbeatMs;
            const retryDue = tracker.retryAt !== null && nowMs >= tracker.retryAt;
            const skipTick = pending.length === 0
              && tracker.lastDeliveredFingerprint !== null
              && snapshot.fingerprint === tracker.lastDeliveredFingerprint
              && !queueBecameEmpty
              && !heartbeatDue
              && !retryDue;

            if (!skipTick) {
              const session = getSession(sup);
              await session.ensureAlive();
              const tick: SupervisorEvent = {
                id: `tick:${nowMs}`,
                kind: 'tick',
                body: { at: isoFromMs(nowMs) },
              };
              const delivered = await session.deliver([...pending, tick]);
              const outcome = normalizeWake(delivered);
              if (pending.length > 0) {
                for (const row of pending) {
                  consumed.add(row.id);
                }
                const pruned = [...consumed].filter((id) => unappliedGlobalIds.has(id));
                cursors.set(sup, new Set(pruned));
                await saveSupervisorInboxCursor(
                  home,
                  {
                    lastId: pending[pending.length - 1]!.id,
                    consumedIds: pruned,
                    updatedAt: isoFromMs(nowMs),
                  },
                  sup,
                );
              }
              tracker.lastDeliveredFingerprint = snapshot.fingerprint;
              tracker.lastDeliveredAt = nowMs;
              tracker.wasQueueEmpty = snapshot.queueEmpty;
              if (outcome.advanceFailed) {
                tracker.consecutiveFailures += 1;
                const backoffMs = computeRetryBackoffMs(tracker.consecutiveFailures, retryBaseMs, retryMaxMs);
                tracker.retryAt = nowMs + backoffMs;
              } else {
                tracker.consecutiveFailures = 0;
                tracker.retryAt = null;
              }
              if (outcome.upgradeSha) {
                await markConsumedGlobalRows();
                await applyPinUpgrade(deps, home, startsAt, outcome.upgradeCheckout ?? '', outcome.upgradeSha, sup);
                return UPGRADE_RESTART_EXIT;
              }
              if (outcome.restart) {
                await markConsumedGlobalRows();
                return UPGRADE_RESTART_EXIT;
              }
              tracker.hasCiWaitLanes = await hasAnyCiWaitLane(home, sup);
            }
          } catch (err) {
            hadSupervisorError = true;
            tracker.consecutiveFailures += 1;
            const backoffMs = computeRetryBackoffMs(tracker.consecutiveFailures, retryBaseMs, retryMaxMs);
            tracker.retryAt = nowMs + backoffMs;
            const line = thrownLine(err);
            await appendSupervisorLog(home, line, sup);
            if (typeof deps.onError === 'function') await deps.onError(err);
            if (deps.once) return 1;
          }
        }

        await markConsumedGlobalRows();
        if (!hadSupervisorError && await readPendingPin(home)) {
          await writePendingPin(home, null);
        }
      } catch (err) {
        const line = thrownLine(err);
        await appendSupervisorLog(home, line);
        if (typeof deps.onError === 'function') await deps.onError(err);
        if (deps.once) return 1;
      }
      if (deps.once) return 0;
      const anyCiWaitLanes = activeSupervisors.some((sup) => trackers.get(sup)?.hasCiWaitLanes);
      let waitMs = anyCiWaitLanes && ciPollMs > 0 ? Math.min(cycleMs, ciPollMs) : cycleMs;
      for (const sup of activeSupervisors) {
        const supTracker = trackers.get(sup);
        if (supTracker?.retryAt != null && supTracker.lastCheckedAt != null) {
          const untilRetry = Math.max(0, supTracker.retryAt - supTracker.lastCheckedAt);
          if (untilRetry < waitMs) waitMs = untilRetry;
        }
      }
      await sleepController.wait(waitMs);
    }
  } finally {
    sleepController.dispose();
    if (webhookServer) {
      try {
        await webhookServer.close();
      } catch (err) {
        const line = thrownLine(err);
        const note = `inbound webhook close failed: ${line}`;
        await appendSupervisorLog(home, note);
        if (typeof deps.onNote === 'function') await deps.onNote(note);
        if (typeof deps.onError === 'function') await deps.onError(err);
      }
    }
  }
}

/** Lane cycles run only when the supervisor session emits `advance`. */
export async function runRegisteredCycles(
  home: unknown,
  deps: SuperviseDeps & { supervisor?: string } | unknown = {},
): Promise<{ restart: boolean; failed: boolean }> {
  const safeDeps = isRecord(deps) ? deps as SuperviseDeps : {};
  const root = usableHome(home);
  if (!root) return { restart: false, failed: true };
  let projects: ProjectRecord[] = [];
  try {
    if (safeDeps.supervisor !== undefined) {
      if (typeof safeDeps.supervisor !== 'string' || safeDeps.supervisor.includes('\0')) {
        return { restart: false, failed: true };
      }
      const name = assertSafeSupervisorName(safeDeps.supervisor);
      projects = await projectsForSupervisor(root, name);
    } else {
      const registry = await loadRegistry(root);
      projects = Array.isArray(registry?.projects) ? registry.projects : [];
    }
  } catch (err) {
    if (isPayloadError(err) || isErrorInstance(err)) return { restart: false, failed: true };
    return { restart: false, failed: true };
  }
  let restart = false;
  let failed = false;
  const advance = asFn(safeDeps.advanceProject) as ((project: ProjectRecord) => Promise<{ restart: boolean }>) | undefined;
  for (const project of projects) {
    if (!isRecord(project)) {
      failed = true;
      continue;
    }
    try {
      const outcome = advance
        ? await advance(project as ProjectRecord)
        : await cycleProject(project as ProjectRecord, root, safeDeps);
      if (isRecord(outcome) && readOwn(outcome, 'restart') === true) restart = true;
    } catch (err) {
      failed = true;
      const line = thrownLine(err);
      const slug = readOwn(project, 'slug');
      if (typeof slug === 'string' && slug && !slug.includes('\0')) {
        try {
          await appendProjectLog(root, slug, line);
        } catch {
          // A log failure must not mask the cycle failure.
        }
      }
    }
  }
  return { restart, failed };
}

export function createDefaultSupervisorSession(
  deps: SuperviseDeps | unknown,
  home: unknown,
  supervisor: unknown = DEFAULT_SUPERVISOR,
): SupervisorSession {
  const safeDeps = isRecord(deps) ? deps as SuperviseDeps : {};
  const root = usableHome(home);
  if (!root) {
    throw new Error(`home must be a non-blank string without NUL (${describe(home)})`);
  }
  if (typeof supervisor !== 'string' || supervisor.includes('\0')) {
    throw new Error(`invalid supervisor name: ${describe(supervisor)}`);
  }
  let sup: string;
  try {
    sup = assertSafeSupervisorName(supervisor);
  } catch (err) {
    throw new Error(`invalid supervisor name: ${errorText(err)}`);
  }
  const env = safeDeps.env === undefined ? undefined : resolveEnv(safeDeps.env);
  const now = typeof safeDeps.now === 'function' ? () => resolveNowMs(safeDeps.now) : undefined;
  const onNote = async (line: string) => {
    await appendSupervisorLog(root, line, sup);
    if (typeof safeDeps.onNote === 'function') await safeDeps.onNote(line);
  };
  const providedOutbox = isRecord(safeDeps.outbox)
    && typeof safeDeps.outbox.enqueue === 'function'
    && typeof safeDeps.outbox.flush === 'function'
    ? safeDeps.outbox as OutboxSink
    : undefined;
  let outbox: OutboxSink;
  try {
    outbox = providedOutbox ?? createDefaultOutboxSink(root, {
      env,
      now,
      fetch: typeof safeDeps.fetch === 'function' ? safeDeps.fetch : undefined,
      onNote,
      supervisor: sup,
    });
  } catch (err) {
    rethrowSafe(err);
  }
  const openForge = typeof safeDeps.openForge === 'function' ? safeDeps.openForge : undefined;
  const spawn = typeof safeDeps.spawn === 'function' ? safeDeps.spawn : undefined;
  const control = {
    supervisor: sup,
    spawn,
    env,
    now,
    stallMs: safeDeps.stallMs,
    binding: isRecord(safeDeps.supervisorBinding) ? safeDeps.supervisorBinding : undefined,
    openForge,
    advance: () => runRegisteredCycles(root, { ...safeDeps, supervisor: sup, env, now, openForge, spawn }),
    onNote,
    outbox,
  };
  const statusOptions = { now, stallMs: safeDeps.stallMs, env, supervisor: sup };
  return {
    async ensureAlive() {
      try {
        await loadSupervisorBinding(root, control);
        await runSupervisorChat({
          home: root,
          supervisor: sup,
          deps: control,
          status: await formatRegistryStatus(root, statusOptions),
        });
      } catch (err) {
        rethrowSafe(err);
      }
    },
    async deliver(events) {
      try {
        return await deliverSupervisorWake({
          home: root,
          supervisor: sup,
          events: Array.isArray(events)
            ? events.map((row) => asInboxRow(row)).filter((row): row is InboxRow => row !== null)
            : [],
          status: await formatRegistryStatus(root, statusOptions),
          deps: control,
        });
      } catch (err) {
        rethrowSafe(err);
      }
    },
  };
}

async function applyPinUpgrade(
  deps: SuperviseDeps,
  home: string,
  startsAt: string,
  checkout: string,
  sha: string,
  supervisor = DEFAULT_SUPERVISOR,
): Promise<void> {
  if (typeof deps.installPin === 'function') {
    await deps.installPin(checkout, sha);
    await resetSupervisedStarts(startsAt);
    return;
  }
  const supervisorProjects = await projectsForSupervisor(home, supervisor);
  const resolvedCheckout = checkout || supervisorProjects[0]?.checkout || '';
  if (!resolvedCheckout) throw new Error('upgrade requires a repository checkout');
  const spawn = requireSpawn(deps.spawn);
  const entryPath = typeof deps.entryPath === 'string' && !deps.entryPath.includes('\0') ? deps.entryPath : '';
  const releasesRoot = typeof deps.releasesRoot === 'string' && !deps.releasesRoot.includes('\0')
    ? deps.releasesRoot
    : (entryPath ? releasesRootForEntry(entryPath) : defaultReleasesRoot(resolveHome(deps.home, homedir()) ?? homedir(), resolveEnv(deps.env)));
  if (await pinInstallIsCurrent(releasesRoot, sha)) return;
  const dest = candidateInstallDir(releasesRoot, sha);
  await extractPinFromGitArchive(resolvedCheckout, sha, dest, spawn);
  await activateInstalledPin(releasesRoot, sha);
  await resetSupervisedStarts(startsAt);
}

async function appendSupervisorLog(home: string, line: unknown, supervisor = DEFAULT_SUPERVISOR): Promise<void> {
  if (typeof home !== 'string' || home.includes('\0') || home.trim() === '') return;
  if (typeof supervisor !== 'string' || supervisor.includes('\0')) return;
  let target: string;
  try {
    target = assertSafeSupervisorName(supervisor);
  } catch {
    return;
  }
  const text = typeof line === 'string' ? line : errorText(line);
  const cleaned = text.replace(/[\r\n\0]+/g, ' ');
  try {
    const dir = join(supervisorDir(home, target), 'logs');
    await mkdir(dir, { recursive: true });
    await appendFile(join(dir, 'supervisor.log'), `${cleaned}\n`);
  } catch {
    // Logging must not mask the original failure or throw TypeError on a bad line.
  }
}

function requireSpawn(spawn: unknown): ProcessSpawn {
  if (typeof spawn !== 'function') throw new Error('supervise requires spawn');
  return spawn as ProcessSpawn;
}

async function cycleProject(project: ProjectRecord, home: string, deps: SuperviseDeps): Promise<{ restart: boolean }> {
  const spawn = requireSpawn(deps.spawn);
  const config = await loadProjectConfig(project.checkout);
  const { createLaneServices } = await import('./lane-host.ts');
  const services = await createLaneServices(project.checkout, join(projectDir(home, project.slug), 'worktrees'), deps.env);
  const state = await loadState(home, project.slug, config);
  const log = async (line: string) => { await appendProjectLog(home, project.slug, line); };
  return runProjectCycle({
    config,
    forge: services.forge,
    git: services.git,
    spawn,
    state,
    save: () => saveState(home, project.slug, state),
    now: deps.now,
    log: (line) => { void log(line); },
    home,
    slug: project.slug,
    checkout: project.checkout,
    env: deps.env,
    installPin: async (sha) => applyPinUpgrade(deps, home, join(dataRoot(home), 'supervisor-starts'), project.checkout, sha, resolveProjectSupervisor(project)),
  });
}

export async function rollbackPending(deps: SuperviseDeps | unknown, home: unknown, startsAt: unknown): Promise<number> {
  const safeDeps = isRecord(deps) ? deps as SuperviseDeps : {};
  const root = usableHome(home);
  if (!root) return 1;
  try {
    const pending = await readPendingPin(root);
    const entryPath = typeof safeDeps.entryPath === 'string' && safeDeps.entryPath && !safeDeps.entryPath.includes('\0')
      ? safeDeps.entryPath
      : '';
    const releasesRoot = typeof safeDeps.releasesRoot === 'string' && safeDeps.releasesRoot && !safeDeps.releasesRoot.includes('\0')
      ? safeDeps.releasesRoot
      : (entryPath ? releasesRootForEntry(entryPath) : '');
    if (releasesRoot) {
      const failedSha = entryPath
        ? await resolvePinnedSha(entryPath, releasesRoot)
        : ((await readActiveSha(releasesRoot)) ?? 'unknown');
      await runPinRollback({
        workspace: typeof startsAt === 'string' ? startsAt : '',
        releasesRoot,
        failedSha,
        forge: safeDeps.upgradeForge,
      });
    }
    if (typeof safeDeps.onRollback === 'function') {
      await safeDeps.onRollback(pending);
    } else if (safeDeps.onRollback === undefined && isRecord(pending) && typeof pending.slug === 'string' && typeof pending.issue === 'number') {
      try {
        await labelBlocked(root, { slug: pending.slug, issue: pending.issue }, isEnvRecord(safeDeps.env) ? safeDeps.env : undefined);
      } catch (err) {
        await appendSupervisorLog(root, thrownLine(err));
      }
    }
    await writePendingPin(root, null);
    if (typeof startsAt === 'string' && startsAt && !startsAt.includes('\0')) {
      await resetSupervisedStarts(startsAt);
    }
    return UPGRADE_RESTART_EXIT;
  } catch (err) {
    await appendSupervisorLog(root, thrownLine(err));
    if (isErrorInstance(err) && !isPayloadError(err)) throw err;
    return 1;
  }
}

async function labelBlocked(
  home: string,
  pending: { slug: string; issue: number },
  env?: NodeJS.ProcessEnv,
): Promise<void> {
  const registry = await loadRegistry(home);
  const project = registry.projects.find((row) => row.slug === pending.slug);
  if (!project) return;
  const { createLaneServices } = await import('./lane-host.ts');
  const services = await createLaneServices(project.checkout, join(projectDir(home, project.slug), 'worktrees'), env);
  await services.forge.addLabels(pending.issue, ['ss:blocked']);
  await services.forge.comment(pending.issue, '<!-- ss:note -->\nThe new pin failed to start and was rolled back.\n');
}

export { UPGRADE_RESTART_EXIT };
