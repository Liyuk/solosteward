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

export function formatProjectStatus(
  record: Pick<ProjectRecord, 'owner' | 'repo'>,
  state: ProjectState,
  options: { stalledByLaneId?: Map<string, number> } = {},
): string {
  const lines = [`${record.owner}/${record.repo}`];
  for (const lane of state.lanes) {
    if (lane.issue == null) {
      lines.push(`lane ${lane.id}  idle`);
      continue;
    }
    const parts = [
      `lane ${lane.id}`,
      `#${lane.issue}`,
      lane.title || '(untitled)',
      displayStage(lane),
      lane.startedAt ?? '',
      lane.lastLog,
    ];
    const stalledMs = options.stalledByLaneId?.get(lane.id);
    if (stalledMs != null) {
      parts.push(`stalled (${Math.floor(stalledMs / 60_000)}m)`);
    }
    lines.push(parts.join('  '));
  }
  if (state.pauseReason) lines.push(`pause  ${state.pauseReason}`);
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
    for (const lane of state.lanes) {
      const stall = evaluateLaneStall(lane, stageMap[`${project.slug}:${lane.id}`], nowMs, stallMs);
      if (stall.stalled) stalledByLaneId.set(lane.id, stall.stalledMs);
    }
    blocks.push(formatProjectStatus(project, state, { stalledByLaneId }).trimEnd());
  }
  return blocks;
}

export async function formatRegistryStatus(
  home: string,
  options: { now?: () => number; stallMs?: number; env?: NodeJS.ProcessEnv; supervisor?: string } = {},
): Promise<string> {
  const nowMs = options.now?.() ?? Date.now();
  const stallMs = resolveStallMs(options);
  if (options.supervisor !== undefined) {
    const target = assertSafeSupervisorName(options.supervisor);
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

function readEnvString(env: NodeJS.ProcessEnv, primary: string, fallback: string): string {
  const primaryVal = typeof env[primary] === 'string' ? env[primary].trim() : '';
  if (primaryVal) return primaryVal;
  return typeof env[fallback] === 'string' ? env[fallback].trim() : '';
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

function resolveNowMs(now: (() => number) | undefined): number {
  if (!now) return Date.now();
  const value = now();
  return typeof value === 'number' && Number.isFinite(value) ? value : Date.now();
}

export async function loadInboundWebhookConfig(
  home: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<InboundWebhookConfig | null> {
  let parsed: unknown = null;
  try {
    parsed = JSON.parse(await readFile(join(dataRoot(home), 'supervisor.json'), 'utf8'));
  } catch {
    parsed = null;
  }

  const row = parsed && typeof parsed === 'object' && !Array.isArray(parsed)
    ? (parsed as Record<string, unknown>)
    : null;

  const envPort = parsePort(env.SOLOSTEWARD_INBOX_PORT) ?? parsePort(env.ROUNDTABLE_INBOX_PORT);
  const filePort = row ? parsePort(row.inboxPort) : undefined;
  const port = envPort ?? filePort;
  if (port === undefined) return null;

  const envHost = readEnvString(env, 'SOLOSTEWARD_INBOX_HOST', 'ROUNDTABLE_INBOX_HOST');
  const fileHost = row && typeof row.inboxHost === 'string' ? row.inboxHost.trim() : '';
  const host = envHost || fileHost || '127.0.0.1';

  const envSecret = readEnvString(env, 'SOLOSTEWARD_INBOX_SECRET', 'ROUNDTABLE_INBOX_SECRET');
  const fileSecret = row && typeof row.inboxSecret === 'string' ? row.inboxSecret.trim() : '';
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
  const rawSup = row.body?.supervisor;
  if (typeof rawSup === 'string' && rawSup.trim() !== '') {
    try {
      return [assertSafeSupervisorName(rawSup.trim())];
    } catch {
      return [DEFAULT_SUPERVISOR];
    }
  }
  const rawSlug = row.body?.slug;
  if (typeof rawSlug === 'string' && rawSlug.trim() !== '') {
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
    const rawSup = row.body?.supervisor;
    if (typeof rawSup === 'string' && rawSup.trim() !== '') {
      try {
        globalTargetSupervisors.add(assertSafeSupervisorName(rawSup.trim()));
      } catch {
        // ignore invalid supervisor name in row body
      }
    } else if (typeof row.body?.slug === 'string' && row.body.slug.trim() !== '') {
      globalTargetSupervisors.add(await resolveSupervisorForSlug(home, row.body.slug.trim()));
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
        const rawSup = typeof row.body?.supervisor === 'string' ? row.body.supervisor.trim() : '';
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
      if (customSleep) {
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
  const home = deps.home ?? homedir();
  const env = deps.env ?? process.env;
  const startsAt = join(dataRoot(home), 'supervisor-starts');
  const supervisorKind = readEnvString(env, 'SOLOSTEWARD_SUPERVISOR', 'ROUNDTABLE_SUPERVISOR');
  if (supervisorKind === 'launchd') {
    const starts = await recordSupervisedStart(startsAt);
    if (supervisedStartLimitExceeded(starts)) {
      return rollbackPending(deps, home, startsAt);
    }
  }
  const sleepController = createSleepController(deps.sleep);
  const cycleMs = resolvePositiveMs(deps.cycleMs, DEFAULT_CYCLE_MS);
  const ciPollMs = resolveNonNegativeMs(deps.ciPollMs, DEFAULT_CI_POLL_MS);
  const heartbeatMs = resolvePositiveMs(deps.heartbeatMs, DEFAULT_HEARTBEAT_MS);
  const retryBaseMs = resolvePositiveMs(deps.retryBaseMs, DEFAULT_RETRY_BASE_MS);
  const retryMaxMs = Math.max(resolvePositiveMs(deps.retryMaxMs, DEFAULT_RETRY_MAX_MS), retryBaseMs);
  const gapThresholdMs = Math.max(cycleMs * 2, 120_000);
  const startBy: 'unit' | 'watchdog' | 'manual' = deps.startBy
    ?? (supervisorKind === 'launchd' ? 'unit' : 'manual');
  const trackers = new Map<string, SupervisorWakeTracker>();
  const startedSlugs = new Set<string>();
  const lastTickBySlug = new Map<string, number>();
  const sessionCache = new Map<string, SupervisorSession>();
  const getSession = (supervisor: string): SupervisorSession => {
    if (deps.sessions && Object.hasOwn(deps.sessions, supervisor) && deps.sessions[supervisor]) {
      return deps.sessions[supervisor];
    }
    if (deps.createSession) {
      let cached = sessionCache.get(supervisor);
      if (!cached) {
        cached = deps.createSession(supervisor);
        sessionCache.set(supervisor, cached);
      }
      return cached;
    }
    if (supervisor === DEFAULT_SUPERVISOR && deps.session) return deps.session;
    let cached = sessionCache.get(supervisor);
    if (!cached) {
      cached = createDefaultSupervisorSession(deps, home, supervisor);
      sessionCache.set(supervisor, cached);
    }
    return cached;
  };
  let webhookServer: InboundWebhookServer | null = null;

  const webhookConfig = await loadInboundWebhookConfig(home, env);
  if (webhookConfig && (!deps.once || deps.startWebhookServer)) {
    const startServer = deps.startWebhookServer ?? startInboundWebhookServer;
    try {
      webhookServer = await startServer({
        home,
        host: webhookConfig.host,
        port: webhookConfig.port,
        ['secret']: webhookConfig.secret,
        now: deps.now,
        onMessage: (event) => {
          if (!event.deduplicated && !deps.once) {
            sleepController.wake();
          }
        },
      });
      const note = `inbound webhook listening on ${webhookServer.host}:${webhookServer.port}`;
      await appendSupervisorLog(home, note);
      await deps.onNote?.(note);
    } catch (err) {
      const line = oneLine(err instanceof Error ? err.message : String(err));
      const note = `inbound webhook server failed: ${line}`;
      await appendSupervisorLog(home, note);
      await deps.onNote?.(note);
      await deps.onError?.(err);
    }
  }

  try {
    for (;;) {
      sleepController.consumePending();
      let activeSupervisors: string[] = [DEFAULT_SUPERVISOR];
      let hadSupervisorError = false;
      try {
        const inbox = deps.inbox ?? openInbox(home);
        const unappliedGlobal = inbox.rows().filter((row) => !inbox.applied(row.id));
        const unappliedGlobalIds = new Set(unappliedGlobal.map((row) => row.id));
        activeSupervisors = await resolveActiveSupervisors(home, unappliedGlobal, deps.now);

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
              openForge: deps.openForge,
              env: deps.env,
              now: deps.now,
              stallMs: deps.stallMs,
            });
            tracker.hasCiWaitLanes = snapshot.hasCiWaitLanes;
            if (snapshot.queueSnapshots) {
              for (const row of snapshot.queueSnapshots) {
                await appendQueueSnapshot(home, row.slug, row.snapshot);
                const at = new Date(nowMs).toISOString();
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
                body: { at: new Date(nowMs).toISOString() },
              };
              const outcome = await session.deliver([...pending, tick]);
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
                    updatedAt: new Date(nowMs).toISOString(),
                  },
                  sup,
                );
              }
              tracker.lastDeliveredFingerprint = snapshot.fingerprint;
              tracker.lastDeliveredAt = nowMs;
              tracker.wasQueueEmpty = snapshot.queueEmpty;
              if (outcome?.advanceFailed) {
                tracker.consecutiveFailures += 1;
                const backoffMs = computeRetryBackoffMs(tracker.consecutiveFailures, retryBaseMs, retryMaxMs);
                tracker.retryAt = nowMs + backoffMs;
              } else {
                tracker.consecutiveFailures = 0;
                tracker.retryAt = null;
              }
              if (outcome?.upgradeSha) {
                await markConsumedGlobalRows();
                await applyPinUpgrade(deps, home, startsAt, outcome.upgradeCheckout ?? '', outcome.upgradeSha, sup);
                return UPGRADE_RESTART_EXIT;
              }
              if (outcome?.restart) {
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
            const line = oneLine(err instanceof Error ? err.message : String(err));
            await appendSupervisorLog(home, line, sup);
            await deps.onError?.(err);
            if (deps.once) return 1;
          }
        }

        await markConsumedGlobalRows();
        if (!hadSupervisorError && await readPendingPin(home)) {
          await writePendingPin(home, null);
        }
      } catch (err) {
        const line = oneLine(err instanceof Error ? err.message : String(err));
        await appendSupervisorLog(home, line);
        await deps.onError?.(err);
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
        const line = oneLine(err instanceof Error ? err.message : String(err));
        const note = `inbound webhook close failed: ${line}`;
        await appendSupervisorLog(home, note);
        await deps.onNote?.(note);
        await deps.onError?.(err);
      }
    }
  }
}

/** Lane cycles run only when the supervisor session emits `advance`. */
export async function runRegisteredCycles(
  home: string,
  deps: SuperviseDeps & { supervisor?: string } = {},
): Promise<{ restart: boolean; failed: boolean }> {
  const projects = deps.supervisor !== undefined
    ? await projectsForSupervisor(home, deps.supervisor)
    : (await loadRegistry(home)).projects;
  let restart = false;
  let failed = false;
  for (const project of projects) {
    try {
      const outcome = deps.advanceProject
        ? await deps.advanceProject(project)
        : await cycleProject(project, home, deps);
      if (outcome.restart) restart = true;
    } catch (err) {
      failed = true;
      const line = oneLine(err instanceof Error ? err.message : String(err));
      await appendProjectLog(home, project.slug, line);
    }
  }
  return { restart, failed };
}

export function createDefaultSupervisorSession(
  deps: SuperviseDeps,
  home: string,
  supervisor = DEFAULT_SUPERVISOR,
): SupervisorSession {
  const sup = assertSafeSupervisorName(supervisor);
  const onNote = async (line: string) => {
    await appendSupervisorLog(home, line, sup);
    await deps.onNote?.(line);
  };
  const outbox = deps.outbox ?? createDefaultOutboxSink(home, {
    env: deps.env,
    now: deps.now,
    fetch: deps.fetch,
    onNote,
    supervisor: sup,
  });
  const control = {
    supervisor: sup,
    spawn: deps.spawn,
    env: deps.env,
    now: deps.now,
    stallMs: deps.stallMs,
    binding: deps.supervisorBinding,
    openForge: deps.openForge,
    advance: () => runRegisteredCycles(home, { ...deps, supervisor: sup }),
    onNote,
    outbox,
  };
  const statusOptions = { now: deps.now, stallMs: deps.stallMs, env: deps.env, supervisor: sup };
  return {
    async ensureAlive() {
      await loadSupervisorBinding(home, control);
      await runSupervisorChat({
        home,
        supervisor: sup,
        deps: control,
        status: await formatRegistryStatus(home, statusOptions),
      });
    },
    async deliver(events) {
      return deliverSupervisorWake({
        home,
        supervisor: sup,
        events,
        status: await formatRegistryStatus(home, statusOptions),
        deps: control,
      });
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
  if (deps.installPin) {
    await deps.installPin(checkout, sha);
    await resetSupervisedStarts(startsAt);
    return;
  }
  const supervisorProjects = await projectsForSupervisor(home, supervisor);
  const resolvedCheckout = checkout || supervisorProjects[0]?.checkout || '';
  if (!resolvedCheckout) throw new Error('upgrade requires a repository checkout');
  const spawn = requireSpawn(deps.spawn);
  const releasesRoot = deps.releasesRoot ?? (deps.entryPath ? releasesRootForEntry(deps.entryPath) : defaultReleasesRoot(deps.home ?? homedir(), deps.env ?? process.env));
  if (await pinInstallIsCurrent(releasesRoot, sha)) return;
  const dest = candidateInstallDir(releasesRoot, sha);
  await extractPinFromGitArchive(resolvedCheckout, sha, dest, spawn);
  await activateInstalledPin(releasesRoot, sha);
  await resetSupervisedStarts(startsAt);
}

async function appendSupervisorLog(home: string, line: string, supervisor = DEFAULT_SUPERVISOR): Promise<void> {
  const dir = join(supervisorDir(home, supervisor), 'logs');
  await mkdir(dir, { recursive: true });
  await appendFile(join(dir, 'supervisor.log'), `${line.replace(/[\r\n]+/g, ' ')}\n`);
}

function requireSpawn(spawn: ProcessSpawn | undefined): ProcessSpawn {
  if (!spawn) throw new Error('supervise requires spawn');
  return spawn;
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

export async function rollbackPending(deps: SuperviseDeps, home: string, startsAt: string): Promise<number> {
  const pending = await readPendingPin(home);
  const entryPath = deps.entryPath ?? '';
  const releasesRoot = deps.releasesRoot ?? (entryPath ? releasesRootForEntry(entryPath) : '');
  if (releasesRoot) {
    const failedSha = entryPath
      ? await resolvePinnedSha(entryPath, releasesRoot)
      : ((await readActiveSha(releasesRoot)) ?? 'unknown');
    await runPinRollback({
      workspace: startsAt,
      releasesRoot,
      failedSha,
      forge: deps.upgradeForge,
    });
  }
  if (deps.onRollback) {
    await deps.onRollback(pending);
  } else if (pending) {
    try {
      await labelBlocked(home, pending, deps.env);
    } catch (err) {
      const line = oneLine(err instanceof Error ? err.message : String(err));
      await appendSupervisorLog(home, line);
    }
  }
  await writePendingPin(home, null);
  await resetSupervisedStarts(startsAt);
  return UPGRADE_RESTART_EXIT;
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
