import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

import { checksPhase, findLanePull, listedPaths, type LaneForge } from '../lanes.ts';
import { loadProjectConfig } from '../project-config.ts';
import { oneLine } from '../redact.ts';
import {
  assertSafeSupervisorName,
  dataRoot,
  DEFAULT_SUPERVISOR,
  loadState,
  projectsForSupervisor,
  supervisorDir,
  type LaneState,
  type ProjectRecord,
  type QueueSnapshot,
} from '../registry.ts';
import { hasLabel, openSupervisorInbox, resolveClosedIssueNotices } from '../supervisor-inbox.ts';
import { defaultForge } from './binding.ts';
import { extractDependenciesSection } from './dependencies.ts';
import {
  DEFAULT_STALL_MS,
  MAX_NEW_GO_PER_WAKE,
  type ActiveLaneInfo,
  type CandidateIssue,
  type ControlDeps,
  type LaneStageMap,
  type LaneStageRecord,
  type OpenBlockerInfo,
  type StalledLane,
  type SupervisorSnapshot,
} from './types.ts';

export const PROMOTE_BLOCKED_LABELS = new Set([
  'ss:deferred', 'ss:ask', 'ss:blocked', 'ss:hold', 'ss:wip', 'ss:go',
  'rt:deferred', 'rt:ask', 'rt:blocked', 'rt:hold', 'rt:wip', 'rt:go',
]);

const HOME_ERROR = 'home must be a non-empty string without NUL';
const SUPERVISOR_ERROR = 'supervisor must be a string without NUL';
const PROTO_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

type SafeIssue = {
  number: number;
  title: string;
  body: string;
  labels: string[];
  state: string;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function readOwn(record: object, key: string): unknown {
  try {
    if (!Object.hasOwn(record, key)) return undefined;
    return (record as Record<string, unknown>)[key];
  } catch {
    return undefined;
  }
}

function isProtoKey(key: string): boolean {
  return PROTO_KEYS.has(key);
}

function assertHome(home: unknown): asserts home is string {
  if (typeof home !== 'string' || home.length === 0 || home.trim() === '' || home.includes('\0')) {
    throw new TypeError(HOME_ERROR);
  }
}

function assertSupervisor(supervisor: unknown): string | undefined {
  if (supervisor === undefined) return undefined;
  if (typeof supervisor !== 'string' || supervisor.includes('\0')) {
    throw new TypeError(SUPERVISOR_ERROR);
  }
  return assertSafeSupervisorName(supervisor);
}

function emptyStageMap(): LaneStageMap {
  return Object.create(null) as LaneStageMap;
}

function safeToken(value: unknown): string {
  if (typeof value === 'string') return value;
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  if (typeof value === 'boolean' || typeof value === 'bigint') return String(value);
  return '';
}

function finiteNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function finiteOr(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

function stringList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const out: string[] = [];
  for (const item of value) {
    if (typeof item === 'string') out.push(item);
  }
  return out;
}

function safeDateMs(value: unknown): number {
  if (typeof value !== 'string' || value.trim() === '') return Number.NaN;
  try {
    const parsed = Date.parse(value);
    return typeof parsed === 'number' && Number.isFinite(parsed) ? parsed : Number.NaN;
  } catch {
    return Number.NaN;
  }
}

function sanitizeIssue(row: unknown): SafeIssue | null {
  if (!isRecord(row)) return null;
  const number = finiteNumber(readOwn(row, 'number'));
  if (number == null) return null;
  const state = readOwn(row, 'state');
  const title = readOwn(row, 'title');
  const body = readOwn(row, 'body');
  return {
    number,
    title: typeof title === 'string' ? title : '',
    body: typeof body === 'string' ? body : '',
    labels: stringList(readOwn(row, 'labels')),
    state: typeof state === 'string' ? state : '',
  };
}

function readStage(map: object, key: string): LaneStageRecord | undefined {
  if (isProtoKey(key) || !isRecord(map)) return undefined;
  try {
    if (!Object.hasOwn(map, key)) return undefined;
  } catch {
    return undefined;
  }
  const value = readOwn(map, key);
  return isRecord(value) ? value as LaneStageRecord : undefined;
}

export function resolveStallMs(deps: { stallMs?: number; env?: NodeJS.ProcessEnv } | null = {}): number {
  if (!isRecord(deps)) return DEFAULT_STALL_MS;
  const stallMs = readOwn(deps, 'stallMs');
  if (typeof stallMs === 'number' && Number.isFinite(stallMs) && stallMs > 0) {
    return stallMs;
  }
  const env = readOwn(deps, 'env');
  if (isRecord(env)) {
    const raw = readOwn(env, 'SOLOSTEWARD_STALL_MS') ?? readOwn(env, 'ROUNDTABLE_STALL_MS');
    if (typeof raw === 'string' && raw.trim() !== '') {
      const parsed = Number(raw);
      if (Number.isFinite(parsed) && parsed > 0) return parsed;
    }
  }
  return DEFAULT_STALL_MS;
}

function laneStageSignature(lane: object): string {
  const fixRound = readOwn(lane, 'fixRound');
  const pr = readOwn(lane, 'pr');
  const head = readOwn(lane, 'head');
  const round = fixRound == null ? '0' : (safeToken(fixRound) || '0');
  return `${safeToken(readOwn(lane, 'issue'))}:${safeToken(readOwn(lane, 'stage'))}:${round}:${pr == null ? '' : safeToken(pr)}:${head == null ? '' : safeToken(head)}`;
}

export function laneStagesPath(home: string, supervisor?: string): string {
  assertHome(home);
  const sup = assertSupervisor(supervisor) ?? DEFAULT_SUPERVISOR;
  return sup === DEFAULT_SUPERVISOR
    ? join(dataRoot(home), 'supervisor-lane-stages.json')
    : join(supervisorDir(home, sup), 'lane-stages.json');
}

export async function readLaneStages(home: string, supervisor?: string): Promise<LaneStageMap> {
  let path: string;
  try {
    path = laneStagesPath(home, supervisor);
  } catch (err) {
    // Status formatting probes an empty home. Refuse the path, but do not surface a throw.
    if (err instanceof TypeError && (err.message === HOME_ERROR || err.message === SUPERVISOR_ERROR)) return emptyStageMap();
    throw err;
  }
  try {
    const raw = JSON.parse(await readFile(path, 'utf8'));
    if (!isRecord(raw)) return emptyStageMap();
    const result = emptyStageMap();
    for (const key of Object.keys(raw)) {
      if (isProtoKey(key)) continue;
      const value = readOwn(raw, key);
      if (!isRecord(value) || Array.isArray(value)) continue;
      const signature = readOwn(value, 'signature');
      const since = readOwn(value, 'since');
      if (typeof signature === 'string' && typeof since === 'number' && Number.isFinite(since)) {
        result[key] = { signature, since };
      }
    }
    return result;
  } catch {
    return emptyStageMap();
  }
}

async function writeLaneStages(home: string, map: LaneStageMap, supervisor?: string): Promise<void> {
  const path = laneStagesPath(home, supervisor);
  await mkdir(dirname(path), { recursive: true });
  const safe = emptyStageMap();
  if (isRecord(map)) {
    for (const key of Object.keys(map)) {
      if (isProtoKey(key)) continue;
      const value = readOwn(map, key);
      if (!isRecord(value)) continue;
      const signature = readOwn(value, 'signature');
      const since = readOwn(value, 'since');
      if (typeof signature === 'string' && typeof since === 'number' && Number.isFinite(since)) {
        safe[key] = { signature, since };
      }
    }
  }
  await writeFile(path, `${JSON.stringify(safe, null, 2)}\n`, 'utf8');
}

function normalizeNowMs(raw: unknown): number {
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    try {
      if (!Number.isNaN(new Date(raw).getTime())) return raw;
    } catch {
      return Date.now();
    }
  }
  return Date.now();
}

function resolveNowMs(now: unknown): number {
  if (typeof now !== 'function') return Date.now();
  try {
    return normalizeNowMs(now());
  } catch {
    return Date.now();
  }
}

function toIsoTimestamp(ms: number): string {
  try {
    const date = new Date(ms);
    if (Number.isNaN(date.getTime())) return new Date().toISOString();
    return date.toISOString();
  } catch {
    return new Date().toISOString();
  }
}

function normalizeSha(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed === '' ? null : trimmed;
}

export function evaluateLaneStall(
  lane: LaneState | null | undefined,
  prev: LaneStageRecord | null | undefined,
  nowMs: number,
  stallMs: number,
): { stalled: boolean; stalledMs: number; next: LaneStageRecord | null } {
  if (!isRecord(lane)) {
    return { stalled: false, stalledMs: 0, next: null };
  }
  const issue = readOwn(lane, 'issue');
  const stage = readOwn(lane, 'stage');
  if (issue == null || stage === 'idle') {
    return { stalled: false, stalledMs: 0, next: null };
  }
  const safeNowMs = typeof nowMs === 'number' && Number.isFinite(nowMs) ? nowMs : Date.now();
  const safeStallMs = typeof stallMs === 'number' && Number.isFinite(stallMs) && stallMs > 0 ? stallMs : DEFAULT_STALL_MS;
  const signature = laneStageSignature(lane);
  let since = safeNowMs;
  if (isRecord(prev)) {
    const prevSig = readOwn(prev, 'signature');
    const prevSince = readOwn(prev, 'since');
    if (prevSig === signature && typeof prevSince === 'number' && Number.isFinite(prevSince)) {
      since = prevSince <= safeNowMs ? prevSince : safeNowMs;
    }
  } else {
    const startedAt = readOwn(lane, 'startedAt');
    const parsed = safeDateMs(startedAt);
    if (Number.isFinite(parsed)) since = parsed <= safeNowMs ? parsed : safeNowMs;
  }
  const elapsedMs = Math.max(0, safeNowMs - since);
  const safeElapsed = Number.isFinite(elapsedMs) ? elapsedMs : 0;
  const stalled = safeElapsed >= safeStallMs;
  return {
    stalled,
    stalledMs: stalled ? safeElapsed : 0,
    next: { signature, since: Number.isFinite(since) ? since : safeNowMs },
  };
}

export async function collectSupervisorSnapshot(
  home: string,
  deps: Pick<ControlDeps, 'openForge' | 'env' | 'now' | 'stallMs' | 'supervisor'> | null = {},
): Promise<SupervisorSnapshot> {
  assertHome(home);
  const safeDeps = isRecord(deps) ? deps : {};
  const supervisor = assertSupervisor(readOwn(safeDeps, 'supervisor'));
  const projects = await projectsForSupervisor(home, supervisor);
  const nowMs = resolveNowMs(readOwn(safeDeps, 'now'));
  const inbox = openSupervisorInbox(home, { now: () => nowMs, supervisor });
  const env = readOwn(safeDeps, 'env');
  const openForgeRaw = readOwn(safeDeps, 'openForge');
  const openForge = typeof openForgeRaw === 'function'
    ? openForgeRaw as (project: ProjectRecord) => Promise<LaneForge>
    : (project: ProjectRecord) => defaultForge(home, project, isRecord(env) ? env as NodeJS.ProcessEnv : undefined);
  const nowIso = toIsoTimestamp(nowMs);
  const stallMs = resolveStallMs(safeDeps);
  const stageMap = await readLaneStages(home, supervisor);
  let stageMapDirty = false;
  const activeStageKeys = new Set<string>();
  const allOpenIssueNumbers = new Set<number>();
  const closedIssueNumbers = new Set<number>();
  const closedIssueTitles: Record<number, string> = {};
  const activePrs = new Set<number>();
  let allProjectsListed = projects.length > 0;
  let allLanesIdle = true;
  let idleLanes = 0;
  let goCount = 0;
  let queuedRtGoCount = 0;
  let hasCiWaitLanes = false;
  const activeLanes: ActiveLaneInfo[] = [];
  const candidates: CandidateIssue[] = [];
  const stalledLanes: StalledLane[] = [];
  const projectFingerprints: unknown[] = [];
  const queueSnapshots: Array<{ slug: string; snapshot: QueueSnapshot }> = [];
  const createDisabledProjects: string[] = [];

  for (const project of projects) {
    let config;
    try {
      config = await loadProjectConfig(project.checkout);
    } catch {
      config = undefined;
    }
    if (isRecord(config) && readOwn(config, 'autoCreate') === false) {
      createDisabledProjects.push(`${project.owner}/${project.repo}`);
    }
    const state = await loadState(home, project.slug, config);
    const lanes = Array.isArray(state?.lanes) ? state.lanes : [];

    let forge: LaneForge | null = null;
    try {
      const opened = await openForge(project);
      forge = isRecord(opened) ? opened as LaneForge : null;
    } catch {
      forge = null;
    }

    const requiredRaw = isRecord(config) ? readOwn(config, 'requiredChecks') : undefined;
    const requiredChecks = Array.isArray(requiredRaw)
      ? requiredRaw.filter((name): name is string => typeof name === 'string')
      : [];
    const laneStates = await Promise.all(
      lanes.map(async (lane) => {
        if (!isRecord(lane)) {
          idleLanes += 1;
          return {
            id: '',
            issue: null,
            stage: null,
            pr: null,
            headSha: null,
            ciPhase: null,
            stalled: false,
          };
        }
        const issue = readOwn(lane, 'issue');
        const stage = readOwn(lane, 'stage');
        if (issue == null) {
          idleLanes += 1;
        } else {
          allLanesIdle = false;
          if (stage === 'ci-wait') {
            hasCiWaitLanes = true;
          }
        }
        const stageKey = `${safeToken(project.slug)}:${safeToken(readOwn(lane, 'id'))}`;
        if (!isProtoKey(stageKey)) activeStageKeys.add(stageKey);
        const stall = evaluateLaneStall(lane as LaneState, isProtoKey(stageKey) ? undefined : readStage(stageMap, stageKey), nowMs, stallMs);
        if (!isProtoKey(stageKey)) {
          if (stall.next) {
            const prev = readStage(stageMap, stageKey);
            if (!prev || prev.signature !== stall.next.signature || prev.since !== stall.next.since) {
              stageMap[stageKey] = stall.next;
              stageMapDirty = true;
            }
          } else if (Object.hasOwn(stageMap, stageKey)) {
            delete stageMap[stageKey];
            stageMapDirty = true;
          }
        }
        const issueNum = finiteNumber(issue);
        const stageName = typeof stage === 'string' ? stage : '';
        if (stall.stalled && issueNum != null) {
          stalledLanes.push({
            slug: project.slug,
            repo: `${project.owner}/${project.repo}`,
            laneId: safeToken(readOwn(lane, 'id')),
            issue: issueNum,
            stage: stageName,
            stalledMs: Number.isFinite(stall.stalledMs) ? stall.stalledMs : 0,
          });
        }
        let headSha: string | null = normalizeSha(readOwn(lane, 'head'));
        let ciPhase: 'pending' | 'red' | 'green' | null = null;
        const pr = finiteNumber(readOwn(lane, 'pr'));
        if (issueNum != null && pr != null && forge) {
          try {
            headSha = headSha ?? normalizeSha((await findLanePull(forge, issueNum))?.headSha);
            if (headSha) {
              ciPhase = checksPhase(await forge.checks(headSha), requiredChecks);
            }
          } catch {
            ciPhase = null;
          }
        }
        return {
          id: safeToken(readOwn(lane, 'id')),
          issue: issueNum,
          stage: typeof stage === 'string' ? stage : null,
          pr,
          headSha,
          ciPhase,
          stalled: stall.stalled,
        };
      }),
    );

    let issues: SafeIssue[] = [];
    let listIssuesSucceeded = false;
    if (isRecord(forge)) {
      try {
        const listed = await forge.listIssues();
        if (Array.isArray(listed)) {
          issues = listed.map(sanitizeIssue).filter((row): row is SafeIssue => row != null);
          listIssuesSucceeded = true;
        }
      } catch {
        issues = [];
        listIssuesSucceeded = false;
      }
    }
    if (listIssuesSucceeded) {
      const openIssueNumbers = new Set(
        issues.filter((row) => row.state === 'open').map((row) => row.number),
      );
      for (const num of openIssueNumbers) allOpenIssueNumbers.add(num);
      for (const row of issues) {
        if (row.state === 'closed') {
          closedIssueNumbers.add(row.number);
          if (row.title.trim()) closedIssueTitles[row.number] = row.title.trim();
        }
      }
      resolveClosedIssueNotices({
        inbox,
        openIssues: openIssueNumbers,
        slug: project.slug,
        matchUnspecifiedSlug: projects.length === 1,
        by: 'system',
        reply: 'Issue closed',
        now: nowMs,
      });
    } else {
      allProjectsListed = false;
    }

    const issueByNumber = new Map(issues.map((row) => [row.number, row]));
    const laneStateById = new Map(laneStates.map((row) => [row.id, row]));
    const stalledByLaneId = new Map(
      stalledLanes.filter((row) => row.slug === project.slug).map((row) => [row.laneId, row.stalledMs]),
    );
    const heldIssues = new Set<number>();
    for (const lane of lanes) {
      if (!isRecord(lane)) continue;
      const issueNum = finiteNumber(readOwn(lane, 'issue'));
      if (issueNum == null) continue;
      heldIssues.add(issueNum);
      const issue = issueByNumber.get(issueNum);
      const laneId = safeToken(readOwn(lane, 'id'));
      const laneState = laneStateById.get(laneId);
      if (laneState?.pr != null) activePrs.add(laneState.pr);
      const stage = readOwn(lane, 'stage');
      activeLanes.push({
        slug: project.slug,
        repo: `${project.owner}/${project.repo}`,
        laneId,
        issue: issueNum,
        ...(issue?.title ? { title: issue.title } : {}),
        files: issue ? listedPaths(issue.body) : [],
        ...(typeof stage === 'string' ? { stage } : {}),
        pr: laneState?.pr ?? finiteNumber(readOwn(lane, 'pr')),
        ciPhase: laneState?.ciPhase ?? null,
        stalled: laneState?.stalled ?? false,
        stalledMs: stalledByLaneId.get(laneId) ?? 0,
      });
    }

    let claimable = 0;
    const openIssues = issues
      .filter((row) => row.state === 'open')
      .sort((a, b) => a.number - b.number);
    for (const issue of openIssues) {
      if (hasLabel(issue.labels, 'go')) {
        goCount += 1;
        const blockedFromClaim = heldIssues.has(issue.number)
          || hasLabel(issue.labels, 'wip')
          || hasLabel(issue.labels, 'blocked')
          || hasLabel(issue.labels, 'ask')
          || hasLabel(issue.labels, 'requirement')
          || hasLabel(issue.labels, 'hold')
          || hasLabel(issue.labels, 'deferred')
          || inbox.hasPending(issue.number, project.slug);
        if (!blockedFromClaim) {
          queuedRtGoCount += 1;
          claimable += 1;
        }
      } else if (!issue.labels.some((label) => PROMOTE_BLOCKED_LABELS.has(label))) {
        const dependencies = extractDependenciesSection(issue.body);
        const files = listedPaths(issue.body);
        candidates.push({
          slug: project.slug,
          repo: `${project.owner}/${project.repo}`,
          number: issue.number,
          title: issue.title,
          labels: [...issue.labels].sort(),
          ...(files.length ? { files } : {}),
          ...(dependencies ? { dependencies } : {}),
        });
      }
    }

    const pauseUntil = isRecord(state) ? readOwn(state, 'pauseUntil') : undefined;
    queueSnapshots.push({
      slug: project.slug,
      snapshot: {
        at: nowIso,
        running: heldIssues.size,
        claimable,
        depBlocked: 0,
        mainRed: false,
        quotaWait: safeDateMs(pauseUntil) > nowMs,
        frozen: false,
      },
    });

    projectFingerprints.push({
      slug: project.slug,
      pauseReason: isRecord(state) ? (readOwn(state, 'pauseReason') ?? null) : null,
      lanes: laneStates,
      openIssues: openIssues.map((row) => ({
        number: row.number,
        labels: [...row.labels].sort(),
      })),
    });
  }

  if (allProjectsListed && projects.length > 1) {
    resolveClosedIssueNotices({
      inbox,
      openIssues: allOpenIssueNumbers,
      onlyUnspecifiedSlug: true,
      by: 'system',
      reply: 'Issue closed',
      now: nowMs,
    });
  }

  for (const key of Object.keys(stageMap)) {
    if (isProtoKey(key) || !activeStageKeys.has(key)) {
      delete stageMap[key];
      stageMapDirty = true;
    }
  }
  if (stageMapDirty) {
    await writeLaneStages(home, stageMap, supervisor);
  }

  const pendingRaw = inbox.pending();
  const pendingInbox = Array.isArray(pendingRaw) ? pendingRaw : [];
  const openBlockers: OpenBlockerInfo[] = pendingInbox
    .filter((entry): entry is typeof entry & { kind: 'block' | 'ask' } => entry.kind === 'block' || entry.kind === 'ask')
    .map((entry) => ({
      id: entry.id,
      kind: entry.kind,
      issue: entry.issue,
      ...(entry.slug ? { slug: entry.slug } : {}),
      ...(entry.reason ? { reason: entry.reason } : entry.title ? { reason: entry.title } : {}),
      nextCheck: entry.kind === 'ask'
        ? (isRecord(entry.ask) ? `await owner reply (default: ${safeToken(readOwn(entry.ask, 'defaultOption'))}) or escalate` : 'await owner reply or escalate')
        : 'self-unblock if recoverable from logs/CI, else escalate to owner',
    }));
  const fingerprint = JSON.stringify({
    projects: projectFingerprints,
    pending: pendingInbox.map((row) => `${row.id}:${row.kind}:${row.issue}`).sort(),
  });
  return {
    fingerprint,
    allLanesIdle,
    idleLanes,
    goCount,
    queuedRtGoCount,
    queueEmpty: allLanesIdle && goCount === 0,
    hasCiWaitLanes,
    activeLanes,
    candidates,
    stalledLanes,
    queueSnapshots,
    allProjectsListed,
    openIssues: [...allOpenIssueNumbers].sort((a, b) => a - b),
    closedIssues: [...closedIssueNumbers].sort((a, b) => a - b),
    closedIssueTitles,
    activePrs: [...activePrs].sort((a, b) => a - b),
    openBlockers,
    autoCreate: createDisabledProjects.length === 0 || createDisabledProjects.length < projects.length,
    createDisabledProjects,
  };
}

export function formatActiveLaneNextCheck(lane: ActiveLaneInfo | null | undefined): string {
  if (!isRecord(lane)) return 'monitor lane progress';
  if (readOwn(lane, 'stalled') === true) {
    const stalledMs = finiteOr(readOwn(lane, 'stalledMs'), 0);
    const mins = Math.max(1, Math.round((stalledMs > 0 ? stalledMs : 0) / 60_000));
    return `inspect stall (${mins}m) and escalate or unblock`;
  }
  const ciPhase = readOwn(lane, 'ciPhase');
  if (ciPhase === 'red') return 'check failing CI logs and fix';
  if (ciPhase === 'pending') return 'wait for CI checks';
  if (ciPhase === 'green') {
    const pr = readOwn(lane, 'pr');
    if (typeof pr === 'number' && Number.isFinite(pr) && pr !== 0) return `review/merge PR #${pr}`;
    if (typeof pr === 'string' && pr.trim() !== '') return `review/merge PR #${pr}`;
    return 'review/merge PR';
  }
  const stage = readOwn(lane, 'stage');
  if (typeof stage === 'string' && stage) return `monitor ${stage}`;
  return 'monitor lane progress';
}

export function formatQueueStatus(snapshot: SupervisorSnapshot | null | undefined): string | undefined {
  if (!isRecord(snapshot)) return undefined;
  const allLanesIdle = readOwn(snapshot, 'allLanesIdle') === true;
  const idleLanes = finiteOr(readOwn(snapshot, 'idleLanes'), allLanesIdle ? 1 : 0);
  const goCount = finiteOr(readOwn(snapshot, 'goCount'), 0);
  const queuedRtGoCount = finiteOr(readOwn(snapshot, 'queuedRtGoCount'), goCount);
  if (idleLanes <= queuedRtGoCount) return undefined;

  const deficit = idleLanes - queuedRtGoCount;
  const targetNew = Math.min(MAX_NEW_GO_PER_WAKE, deficit);
  const activeLanes = Array.isArray(readOwn(snapshot, 'activeLanes')) ? readOwn(snapshot, 'activeLanes') as unknown[] : [];
  const candidates = Array.isArray(readOwn(snapshot, 'candidates')) ? readOwn(snapshot, 'candidates') as unknown[] : [];

  const disabledProjects = stringList(readOwn(snapshot, 'createDisabledProjects'));
  const createFullyDisabled = readOwn(snapshot, 'autoCreate') === false
    || (disabledProjects.length > 0 && readOwn(snapshot, 'autoCreate') !== true);
  const disabledLabel = disabledProjects.length ? disabledProjects.join(', ') : 'this project';
  const fillCap = `up to ${targetNew} new ss:go issue(s) (cap ${MAX_NEW_GO_PER_WAKE} per wake)`;
  const highRoiGuidance = 'Prefer `promote` or `split` from real existing backlog candidates first. Use `create` only for genuinely high-ROI work (real reproducible bugs, concrete CI/reliability/security failures, or explicitly requested features/gaps). Do not proactively `create` low-ROI defensive micro-hardening (synthetic throwing getters, sparse arrays, `Object.create(null)`, `Symbol` inputs, `Object.prototype` inherited-property micro-guards, or pure churn refactors) unless requested. If no high-ROI work remains, `hold` instead of inventing work to fill idle lanes.';
  const disabledGuidance = `\`create\` is disabled for ${disabledLabel} (autoCreate: false). Only \`promote\` or \`split\` existing candidates, or \`hold\` if none remain.`;
  const mixedGuidance = `\`create\` is disabled for ${disabledLabel} (autoCreate: false). For those projects, only \`promote\` or \`split\` existing candidates, or \`hold\`.`;
  const fillGuidance = createFullyDisabled
    ? `Fill ${fillCap} using \`promote\` or \`split\` from existing candidates. ${disabledGuidance}`
    : `Fill ${fillCap}. ${highRoiGuidance}${disabledProjects.length ? ` ${mixedGuidance}` : ''}`;

  const header = allLanesIdle && queuedRtGoCount === 0
    ? `The ss:go queue is empty and all ${idleLanes} lane(s) are idle. ${fillGuidance}`
    : `${idleLanes} idle lane(s) outnumber ${queuedRtGoCount} queued ss:go issue(s). ${fillGuidance} Prefer issues whose Files: do not overlap with active lanes.`;

  const lines = [header];
  if (activeLanes.length) {
    lines.push('Active lanes (avoid overlapping Files:):');
    for (const lane of activeLanes) {
      if (!isRecord(lane)) continue;
      const titleRaw = readOwn(lane, 'title');
      const title = typeof titleRaw === 'string' && titleRaw ? ` ${oneLine(titleRaw, 100)}` : '';
      const files = stringList(readOwn(lane, 'files'));
      const filesText = files.length ? files.join(', ') : '(none listed)';
      const details: string[] = [];
      const stage = readOwn(lane, 'stage');
      if (typeof stage === 'string' && stage) details.push(`stage=${stage}`);
      const pr = readOwn(lane, 'pr');
      if (typeof pr === 'number' && Number.isFinite(pr)) details.push(`pr=#${pr}`);
      else if (typeof pr === 'string' && pr) details.push(`pr=#${pr}`);
      const ciPhase = readOwn(lane, 'ciPhase');
      if (typeof ciPhase === 'string' && ciPhase) details.push(`ci=${ciPhase}`);
      if (readOwn(lane, 'stalled') === true) details.push('stalled=true');
      const detailSuffix = details.length ? ` | ${details.join(' ')} | next: ${formatActiveLaneNextCheck(lane as ActiveLaneInfo)}` : '';
      lines.push(`${safeToken(readOwn(lane, 'repo'))} ${safeToken(readOwn(lane, 'laneId'))}: #${safeToken(readOwn(lane, 'issue'))}${title} | Files: ${filesText}${detailSuffix}`);
    }
  }
  lines.push('Candidate open issues:');
  const visible = candidates.filter(isRecord).slice(0, 20);
  if (!visible.length) {
    lines.push('(none)');
  } else {
    for (const item of visible) {
      const labels = stringList(readOwn(item, 'labels'));
      const labelText = labels.length ? `[${labels.join(', ')}]` : '[unlabeled]';
      const titleRaw = readOwn(item, 'title');
      const title = oneLine(typeof titleRaw === 'string' ? titleRaw : '', 140);
      lines.push(`${safeToken(readOwn(item, 'repo'))} #${safeToken(readOwn(item, 'number'))} ${labelText} ${title}`);
      const files = stringList(readOwn(item, 'files'));
      if (files.length) {
        lines.push(`  Files: ${files.join(', ')}`);
      }
      const dependencies = readOwn(item, 'dependencies');
      if (typeof dependencies === 'string' && dependencies) {
        lines.push(`  Dependencies: ${oneLine(dependencies, 200)}`);
      }
    }
  }
  return lines.join('\n');
}
