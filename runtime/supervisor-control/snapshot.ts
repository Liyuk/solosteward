import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

import { checksPhase, findLanePull, listedPaths, type IssueCard, type LaneForge } from '../lanes.ts';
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

export function resolveStallMs(deps: { stallMs?: number; env?: NodeJS.ProcessEnv } = {}): number {
  if (typeof deps.stallMs === 'number' && Number.isFinite(deps.stallMs) && deps.stallMs > 0) {
    return deps.stallMs;
  }
  const raw = deps.env?.SOLOSTEWARD_STALL_MS ?? deps.env?.ROUNDTABLE_STALL_MS;
  if (raw != null && raw.trim() !== '') {
    const parsed = Number(raw);
    if (Number.isFinite(parsed) && parsed > 0) return parsed;
  }
  return DEFAULT_STALL_MS;
}

function laneStageSignature(lane: LaneState): string {
  return `${lane.issue}:${lane.stage}:${lane.fixRound ?? 0}:${lane.pr ?? ''}:${lane.head ?? ''}`;
}

export function laneStagesPath(home: string, supervisor?: string): string {
  const sup = supervisor === undefined ? DEFAULT_SUPERVISOR : assertSafeSupervisorName(supervisor);
  return sup === DEFAULT_SUPERVISOR
    ? join(dataRoot(home), 'supervisor-lane-stages.json')
    : join(supervisorDir(home, sup), 'lane-stages.json');
}

export async function readLaneStages(home: string, supervisor?: string): Promise<LaneStageMap> {
  try {
    const raw = JSON.parse(await readFile(laneStagesPath(home, supervisor), 'utf8'));
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
    const result: LaneStageMap = {};
    for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
      if (!value || typeof value !== 'object') continue;
      const entry = value as Record<string, unknown>;
      if (typeof entry.signature === 'string' && typeof entry.since === 'number' && Number.isFinite(entry.since)) {
        result[key] = { signature: entry.signature, since: entry.since };
      }
    }
    return result;
  } catch {
    return {};
  }
}

async function writeLaneStages(home: string, map: LaneStageMap, supervisor?: string): Promise<void> {
  const path = laneStagesPath(home, supervisor);
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, `${JSON.stringify(map, null, 2)}\n`, 'utf8');
}

function normalizeNowMs(raw: number | undefined): number {
  if (typeof raw === 'number' && Number.isFinite(raw) && !Number.isNaN(new Date(raw).getTime())) {
    return raw;
  }
  return Date.now();
}

function normalizeSha(value: string | null | undefined): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed === '' ? null : trimmed;
}

export function evaluateLaneStall(
  lane: LaneState,
  prev: LaneStageRecord | undefined,
  nowMs: number,
  stallMs: number,
): { stalled: boolean; stalledMs: number; next: LaneStageRecord | null } {
  if (lane.issue == null || lane.stage === 'idle') {
    return { stalled: false, stalledMs: 0, next: null };
  }
  const safeNowMs = Number.isFinite(nowMs) ? nowMs : Date.now();
  const safeStallMs = Number.isFinite(stallMs) && stallMs > 0 ? stallMs : DEFAULT_STALL_MS;
  const signature = laneStageSignature(lane);
  let since: number;
  if (prev && prev.signature === signature && Number.isFinite(prev.since)) {
    since = prev.since <= safeNowMs ? prev.since : safeNowMs;
  } else if (!prev && lane.startedAt) {
    const parsed = Date.parse(lane.startedAt);
    since = Number.isFinite(parsed) && parsed <= safeNowMs ? parsed : safeNowMs;
  } else {
    since = safeNowMs;
  }
  const elapsedMs = Math.max(0, safeNowMs - since);
  const stalled = elapsedMs >= safeStallMs;
  return {
    stalled,
    stalledMs: stalled ? elapsedMs : 0,
    next: { signature, since },
  };
}

export async function collectSupervisorSnapshot(
  home: string,
  deps: Pick<ControlDeps, 'openForge' | 'env' | 'now' | 'stallMs' | 'supervisor'> = {},
): Promise<SupervisorSnapshot> {
  const supervisor = deps.supervisor === undefined ? undefined : assertSafeSupervisorName(deps.supervisor);
  const projects = await projectsForSupervisor(home, supervisor);
  const inbox = openSupervisorInbox(home, { now: deps.now, supervisor });
  const openForge = deps.openForge ?? ((project: ProjectRecord) => defaultForge(home, project, deps.env));
  const nowMs = normalizeNowMs(deps.now?.());
  const nowIso = new Date(nowMs).toISOString();
  const stallMs = resolveStallMs(deps);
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

  for (const project of projects) {
    let config;
    try {
      config = await loadProjectConfig(project.checkout);
    } catch {
      config = undefined;
    }
    const state = await loadState(home, project.slug, config);

    let forge: LaneForge | null = null;
    try {
      forge = await openForge(project);
    } catch {
      forge = null;
    }

    const requiredChecks = config?.requiredChecks ?? [];
    const laneStates = await Promise.all(
      state.lanes.map(async (lane) => {
        if (lane.issue == null) {
          idleLanes += 1;
        } else {
          allLanesIdle = false;
          if (lane.stage === 'ci-wait') {
            hasCiWaitLanes = true;
          }
        }
        const stageKey = `${project.slug}:${lane.id}`;
        activeStageKeys.add(stageKey);
        const stall = evaluateLaneStall(lane, stageMap[stageKey], nowMs, stallMs);
        if (stall.next) {
          const prev = stageMap[stageKey];
          if (!prev || prev.signature !== stall.next.signature || prev.since !== stall.next.since) {
            stageMap[stageKey] = stall.next;
            stageMapDirty = true;
          }
        } else if (stageMap[stageKey]) {
          delete stageMap[stageKey];
          stageMapDirty = true;
        }
        if (stall.stalled && lane.issue != null) {
          stalledLanes.push({
            slug: project.slug,
            repo: `${project.owner}/${project.repo}`,
            laneId: lane.id,
            issue: lane.issue,
            stage: lane.stage,
            stalledMs: stall.stalledMs,
          });
        }
        let headSha: string | null = normalizeSha(lane.head);
        let ciPhase: 'pending' | 'red' | 'green' | null = null;
        if (lane.issue != null && lane.pr != null && forge) {
          try {
            headSha = headSha ?? normalizeSha((await findLanePull(forge, lane.issue))?.headSha);
            if (headSha) {
              ciPhase = checksPhase(await forge.checks(headSha), requiredChecks);
            }
          } catch {
            ciPhase = null;
          }
        }
        return {
          id: lane.id,
          issue: lane.issue ?? null,
          stage: lane.stage ?? null,
          pr: lane.pr ?? null,
          headSha,
          ciPhase,
          stalled: stall.stalled,
        };
      }),
    );

    let issues: IssueCard[] = [];
    let listIssuesSucceeded = false;
    if (forge) {
      try {
        issues = await forge.listIssues();
        listIssuesSucceeded = true;
      } catch {
        issues = [];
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
          if (row.title?.trim()) closedIssueTitles[row.number] = row.title.trim();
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
    for (const lane of state.lanes) {
      if (lane.issue == null) continue;
      heldIssues.add(lane.issue);
      const issue = issueByNumber.get(lane.issue);
      const laneState = laneStateById.get(lane.id);
      if (laneState?.pr != null) activePrs.add(laneState.pr);
      activeLanes.push({
        slug: project.slug,
        repo: `${project.owner}/${project.repo}`,
        laneId: lane.id,
        issue: lane.issue,
        ...(issue?.title ? { title: issue.title } : {}),
        files: issue ? listedPaths(issue.body) : [],
        stage: lane.stage,
        pr: laneState?.pr ?? lane.pr ?? null,
        ciPhase: laneState?.ciPhase ?? null,
        stalled: laneState?.stalled ?? false,
        stalledMs: stalledByLaneId.get(lane.id) ?? 0,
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

    queueSnapshots.push({
      slug: project.slug,
      snapshot: {
        at: nowIso,
        running: heldIssues.size,
        claimable,
        depBlocked: 0,
        mainRed: false,
        quotaWait: Boolean(state.pauseUntil && Date.parse(state.pauseUntil) > nowMs),
        frozen: false,
      },
    });

    projectFingerprints.push({
      slug: project.slug,
      pauseReason: state.pauseReason ?? null,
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
    if (!activeStageKeys.has(key)) {
      delete stageMap[key];
      stageMapDirty = true;
    }
  }
  if (stageMapDirty) {
    await writeLaneStages(home, stageMap, supervisor);
  }

  const pendingInbox = inbox.pending();
  const openBlockers: OpenBlockerInfo[] = pendingInbox
    .filter((entry): entry is typeof entry & { kind: 'block' | 'ask' } => entry.kind === 'block' || entry.kind === 'ask')
    .map((entry) => ({
      id: entry.id,
      kind: entry.kind,
      issue: entry.issue,
      ...(entry.slug ? { slug: entry.slug } : {}),
      ...(entry.reason ? { reason: entry.reason } : entry.title ? { reason: entry.title } : {}),
      nextCheck: entry.kind === 'ask'
        ? (entry.ask ? `await owner reply (default: ${entry.ask.defaultOption}) or escalate` : 'await owner reply or escalate')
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
  };
}

export function formatActiveLaneNextCheck(lane: ActiveLaneInfo): string {
  if (lane.stalled) {
    const stalledMs = typeof lane.stalledMs === 'number' && Number.isFinite(lane.stalledMs) && lane.stalledMs > 0
      ? lane.stalledMs
      : 0;
    const mins = Math.max(1, Math.round(stalledMs / 60_000));
    return `inspect stall (${mins}m) and escalate or unblock`;
  }
  if (lane.ciPhase === 'red') return 'check failing CI logs and fix';
  if (lane.ciPhase === 'pending') return 'wait for CI checks';
  if (lane.ciPhase === 'green') return lane.pr ? `review/merge PR #${lane.pr}` : 'review/merge PR';
  if (lane.stage) return `monitor ${lane.stage}`;
  return 'monitor lane progress';
}

export function formatQueueStatus(snapshot: SupervisorSnapshot): string | undefined {
  const idleLanes = snapshot.idleLanes ?? (snapshot.allLanesIdle ? 1 : 0);
  const queuedRtGoCount = snapshot.queuedRtGoCount ?? snapshot.goCount;
  if (idleLanes <= queuedRtGoCount) return undefined;

  const deficit = idleLanes - queuedRtGoCount;
  const targetNew = Math.min(MAX_NEW_GO_PER_WAKE, deficit);
  const activeLanes = snapshot.activeLanes ?? [];

  const header = snapshot.allLanesIdle && queuedRtGoCount === 0
    ? `The ss:go queue is empty and all ${idleLanes} lane(s) are idle. Top up with up to ${targetNew} new ss:go issue(s) (cap ${MAX_NEW_GO_PER_WAKE} per wake) using \`split\`, \`promote\`, or \`create\` instead of \`hold\`.`
    : `${idleLanes} idle lane(s) outnumber ${queuedRtGoCount} queued ss:go issue(s). Top up with up to ${targetNew} new ss:go issue(s) (cap ${MAX_NEW_GO_PER_WAKE} per wake) using \`split\`, \`promote\`, or \`create\`, preferring issues whose Files: do not overlap with active lanes.`;

  const lines = [header];
  if (activeLanes.length) {
    lines.push('Active lanes (avoid overlapping Files:):');
    for (const lane of activeLanes) {
      const title = lane.title ? ` ${oneLine(lane.title, 100)}` : '';
      const files = lane.files.length ? lane.files.join(', ') : '(none listed)';
      const details: string[] = [];
      if (lane.stage) details.push(`stage=${lane.stage}`);
      if (lane.pr != null) details.push(`pr=#${lane.pr}`);
      if (lane.ciPhase) details.push(`ci=${lane.ciPhase}`);
      if (lane.stalled) details.push('stalled=true');
      const detailSuffix = details.length ? ` | ${details.join(' ')} | next: ${formatActiveLaneNextCheck(lane)}` : '';
      lines.push(`${lane.repo} ${lane.laneId}: #${lane.issue}${title} | Files: ${files}${detailSuffix}`);
    }
  }
  lines.push('Candidate open issues:');
  if (!snapshot.candidates.length) {
    lines.push('(none)');
  } else {
    for (const item of snapshot.candidates.slice(0, 20)) {
      const labels = item.labels.length ? `[${item.labels.join(', ')}]` : '[unlabeled]';
      lines.push(`${item.repo} #${item.number} ${labels} ${oneLine(item.title, 140)}`);
      if (item.files?.length) {
        lines.push(`  Files: ${item.files.join(', ')}`);
      }
      if (item.dependencies) {
        lines.push(`  Dependencies: ${oneLine(item.dependencies, 200)}`);
      }
    }
  }
  return lines.join('\n');
}
