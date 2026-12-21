/** The supervisor agent session is the control plane. The wrapper only executes its directives. */
import { randomUUID } from 'node:crypto';
import { appendFile, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

import { createHarness, type HarnessAdapter } from './harness.ts';
import { checksPhase, findLanePull, listedPaths, type IssueCard, type LaneForge } from './lanes.ts';
import { recordIntervention } from './interventions.ts';
import { loadGlobalConfig, loadProjectConfig, resolveSupervisorRole, type RoleConfig } from './project-config.ts';
import {
  appendDecisionEvent,
  assertSafeSupervisorName,
  dataRoot,
  DEFAULT_SUPERVISOR,
  loadState,
  projectDir,
  projectsForSupervisor,
  supervisorConfigPath,
  supervisorDir,
  supervisorSessionDir,
  type LaneState,
  type ProjectRecord,
  type QueueSnapshot,
} from './registry.ts';
import { oneLine, redactSecrets } from './redact.ts';
import { childBody, type ChildSpec } from './split.ts';
import {
  cleanMemoryNote,
  DIRECTIVES,
  MEMORY_NOTE_MAX_CHARS,
  parseSupervisorDirectives,
  type DirectiveMeta,
  type SupervisorAction,
} from './supervisor-directives.ts';
import {
  applyInboxResolutions,
  hasLabel,
  matchingLabels,
  openSupervisorInbox,
  type SupervisorNotice,
} from './supervisor-inbox.ts';
import {
  createSupervisorSessionRunner,
  type SupervisorTurnResult,
} from './supervisor-session.ts';
import type { ProcessSpawn } from './types.ts';

const ROLE_URL = new URL('./prompts/supervisor-session.md', import.meta.url);
const TRANSCRIPT_LIMIT = 12;

export const MAX_NEW_GO_PER_WAKE = 3;
export const MEMORY_MAX_CHARS = 6000;
export const MEMORY_WARN_CHARS = 4800;

const SPLIT_BLOCKED_LABELS = new Set([
  'ss:deferred', 'ss:ask', 'ss:blocked',
  'rt:deferred', 'rt:ask', 'rt:blocked',
]);
const PROMOTE_BLOCKED_LABELS = new Set([
  'ss:deferred', 'ss:ask', 'ss:blocked', 'ss:hold', 'ss:wip', 'ss:go',
  'rt:deferred', 'rt:ask', 'rt:blocked', 'rt:hold', 'rt:wip', 'rt:go',
]);

export {
  cleanMemoryNote,
  DIRECTIVES,
  MEMORY_NOTE_MAX_CHARS,
  parseSupervisorDirectives,
  type DirectiveMeta,
  type SupervisorAction,
};

export type ControlEvent = {
  id: string;
  kind: string;
  body: Record<string, unknown>;
};

export type ControlWakeResult = {
  restart?: boolean;
  advanceFailed?: boolean;
  upgradeSha?: string;
  upgradeCheckout?: string;
  skippedPromotes?: Array<{ issue: number; reason: string }>;
  skippedCloses?: Array<{ issue: number; reason: string }>;
  skippedActions?: Array<{ type: SupervisorAction['type']; issue?: number; reason: string }>;
};

export type SupervisorBinding = {
  adapter: HarnessAdapter;
  model: string;
  effort?: string;
  worktree: string;
  timeoutSec?: number;
  contextThresholdTokens?: number;
};

export interface OutboxSink {
  enqueue(input: { id: string; channel: string; kind: string; payload: Record<string, unknown> }): unknown;
  flush?: () => Promise<unknown>;
}

export type OutboxEntry = {
  id: string;
  channel: string;
  kind: string;
  payload: Record<string, unknown>;
};

export type ControlDeps = {
  supervisor?: string;
  spawn?: ProcessSpawn;
  env?: NodeJS.ProcessEnv;
  now?: () => number;
  stallMs?: number;
  binding?: SupervisorBinding;
  openForge?: (project: ProjectRecord) => Promise<LaneForge>;
  advance?: () => Promise<{ restart: boolean; failed?: boolean }>;
  onNote?: (line: string) => void | Promise<void>;
  outbox?: OutboxSink;
  contextThresholdTokens?: number;
};

async function emitToOutbox(
  outbox: OutboxSink | undefined,
  entries: OutboxEntry[],
  onNote?: (line: string) => void | Promise<void>,
): Promise<void> {
  if (!outbox || !entries.length) return;
  for (const entry of entries) {
    try {
      await Promise.resolve(outbox.enqueue(entry));
    } catch (err) {
      const msg = oneLine(err instanceof Error ? err.message : String(err), 240);
      try {
        await onNote?.(`outbox enqueue failed (${entry.id}): ${msg}`);
      } catch {
        // best-effort logging must never stall execution
      }
    }
  }
  if (outbox.flush) {
    try {
      await outbox.flush();
    } catch (err) {
      const msg = oneLine(err instanceof Error ? err.message : String(err), 240);
      try {
        await onNote?.(`outbox flush failed: ${msg}`);
      } catch {
        // best-effort logging must never stall execution
      }
    }
  }
}

function noticeOutboxEntries(pending: SupervisorNotice[]): OutboxEntry[] {
  const entries: OutboxEntry[] = [];
  for (const notice of pending) {
    if (notice.kind !== 'ask' && notice.kind !== 'block') continue;
    entries.push({
      id: `notice:${notice.id}`,
      channel: notice.channel ?? 'default',
      kind: notice.kind,
      payload: {
        noticeId: notice.id,
        kind: notice.kind,
        issue: notice.issue,
        ...(notice.slug ? { slug: notice.slug } : {}),
        ...(notice.laneId ? { laneId: notice.laneId } : {}),
        ...(notice.title ? { title: notice.title } : {}),
        ...(notice.reason ? { reason: notice.reason } : {}),
        ...(notice.ask ? { ask: notice.ask } : {}),
        createdAt: notice.createdAt,
      },
    });
  }
  return entries;
}

export async function loadSupervisorRolePrompt(): Promise<string> {
  const template = await readFile(ROLE_URL, 'utf8');
  const directives = Object.values(DIRECTIVES)
    .map((entry) => `- \`${entry.shape}\` — ${entry.summary}.`)
    .join('\n');
  return template
    .replaceAll('{{DIRECTIVES}}', directives)
    .replaceAll('{{MAX_NEW_GO}}', String(MAX_NEW_GO_PER_WAKE));
}

export function buildSupervisorPrompt(input: {
  role: string;
  status: string;
  queueStatus?: string;
  memory?: string;
  memoryFeedback?: string;
  memoryReview?: boolean;
  events: ControlEvent[];
  pending: SupervisorNotice[];
  transcript: string[];
  ownerMessage?: string;
  mode: 'wake' | 'owner';
}): string {
  const events = input.events.length
    ? input.events.map((event) => `${event.id} ${event.kind} ${oneLine(JSON.stringify(event.body), 400)}`).join('\n')
    : '(none)';
  const noticeEntries = input.pending.filter((entry) => entry.kind !== 'message');
  const messageEntries = input.pending.filter((entry) => entry.kind === 'message');
  const pending = noticeEntries.length
    ? noticeEntries.map((entry) => {
      const ask = entry.ask ? ` question=${oneLine(entry.ask.question, 200)} default=${entry.ask.defaultOption}` : '';
      const source = entry.channel || entry.sender
        ? ` [${[entry.channel, entry.sender].filter(Boolean).join(':')}]`
        : '';
      return `${entry.id} ${entry.kind}${source} #${entry.issue} ${entry.reason ?? entry.title ?? ''}${ask}`;
    }).join('\n')
    : '(none)';
  const inboundMessages = messageEntries.map((entry) => {
    const source = `[${[entry.channel?.trim() || 'default', entry.sender].filter(Boolean).join(':')}]`;
    const issueRef = entry.issue > 0 ? ` (#${entry.issue})` : '';
    const body = (entry.reason ?? entry.title ?? '').trim();
    return `${entry.id} ${source}${issueRef} ${body}`.trim();
  });
  const transcript = input.transcript.length ? input.transcript.join('\n') : '(none)';
  const owner = input.ownerMessage?.trim() ? input.ownerMessage.trim() : '(none)';
  const sections = [
    input.role.trim(),
    '',
    `Mode: ${input.mode}`,
    '',
    'Lane status:',
    input.status.trim() || '(no projects)',
  ];
  if (input.queueStatus?.trim()) {
    sections.push('', 'Queue status:', input.queueStatus.trim());
  }
  sections.push(
    '',
    'Events this wake:',
    events,
    '',
    'Pending blocks and asks:',
    pending,
  );
  if (inboundMessages.length) {
    sections.push('', 'Inbound IM messages:', inboundMessages.join('\n'));
  }
  const memoryText = input.memory?.trim() ?? '';
  const memoryChars = memoryText.length;
  const memoryLines = [memoryText || '(none)'];
  if (memoryChars >= MEMORY_WARN_CHARS) {
    memoryLines.push('Memory is near the cap; merge duplicates or drop stale notes with replace_memory.');
  }
  sections.push('', `Persistent memory (${memoryChars}/${MEMORY_MAX_CHARS} chars):`, ...memoryLines);
  if (input.memoryReview) {
    sections.push(
      '',
      'Memory review:',
      'New session started. Review Persistent memory: drop finished or stale notes and merge duplicates with replace_memory.',
    );
  }
  if (input.memoryFeedback?.trim()) {
    sections.push('', 'Memory feedback:', input.memoryFeedback.trim());
  }
  sections.push(
    '',
    'Recent session transcript:',
    transcript,
    '',
    'Owner message:',
    owner,
  );
  return sections.join('\n');
}

export type CandidateIssue = {
  slug: string;
  repo: string;
  number: number;
  title: string;
  labels: string[];
  files?: string[];
  dependencies?: string;
};

export type ActiveLaneInfo = {
  slug: string;
  repo: string;
  laneId: string;
  issue: number;
  title?: string;
  files: string[];
};

export const DEFAULT_STALL_MS = 30 * 60 * 1000;

export type StalledLane = {
  slug: string;
  repo: string;
  laneId: string;
  issue: number;
  stage: string;
  stalledMs: number;
};

export type LaneStageRecord = {
  signature: string;
  since: number;
};

export type LaneStageMap = Record<string, LaneStageRecord>;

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

export function evaluateLaneStall(
  lane: LaneState,
  prev: LaneStageRecord | undefined,
  nowMs: number,
  stallMs: number,
): { stalled: boolean; stalledMs: number; next: LaneStageRecord | null } {
  if (lane.issue == null || lane.stage === 'idle') {
    return { stalled: false, stalledMs: 0, next: null };
  }
  const signature = laneStageSignature(lane);
  let since: number;
  if (prev && prev.signature === signature && Number.isFinite(prev.since)) {
    since = prev.since;
  } else if (!prev && lane.startedAt) {
    const parsed = Date.parse(lane.startedAt);
    since = Number.isFinite(parsed) && parsed <= nowMs ? parsed : nowMs;
  } else {
    since = nowMs;
  }
  const elapsedMs = Math.max(0, nowMs - since);
  const stalled = elapsedMs >= stallMs;
  return {
    stalled,
    stalledMs: stalled ? elapsedMs : 0,
    next: { signature, since },
  };
}

export type SupervisorSnapshot = {
  fingerprint: string;
  allLanesIdle: boolean;
  idleLanes: number;
  goCount: number;
  queuedRtGoCount: number;
  queueEmpty: boolean;
  hasCiWaitLanes: boolean;
  activeLanes: ActiveLaneInfo[];
  candidates: CandidateIssue[];
  stalledLanes: StalledLane[];
  queueSnapshots?: Array<{ slug: string; snapshot: QueueSnapshot }>;
};

export async function collectSupervisorSnapshot(
  home: string,
  deps: Pick<ControlDeps, 'openForge' | 'env' | 'now' | 'stallMs' | 'supervisor'> = {},
): Promise<SupervisorSnapshot> {
  const supervisor = deps.supervisor === undefined ? undefined : assertSafeSupervisorName(deps.supervisor);
  const projects = await projectsForSupervisor(home, supervisor);
  const inbox = openSupervisorInbox(home, { now: deps.now, supervisor });
  const pendingInbox = inbox.pending();
  const openForge = deps.openForge ?? ((project: ProjectRecord) => defaultForge(home, project, deps.env));
  const nowMs = deps.now?.() ?? Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const stallMs = resolveStallMs(deps);
  const stageMap = await readLaneStages(home, supervisor);
  let stageMapDirty = false;
  const activeStageKeys = new Set<string>();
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
        let headSha: string | null = lane.head ?? null;
        let ciPhase: 'pending' | 'red' | 'green' | null = null;
        if (lane.issue != null && lane.pr != null && forge) {
          try {
            headSha = lane.head ?? (await findLanePull(forge, lane.issue))?.headSha ?? null;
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
    if (forge) {
      try {
        issues = await forge.listIssues();
      } catch {
        issues = [];
      }
    }

    const issueByNumber = new Map(issues.map((row) => [row.number, row]));
    const heldIssues = new Set<number>();
    for (const lane of state.lanes) {
      if (lane.issue == null) continue;
      heldIssues.add(lane.issue);
      const issue = issueByNumber.get(lane.issue);
      activeLanes.push({
        slug: project.slug,
        repo: `${project.owner}/${project.repo}`,
        laneId: lane.id,
        issue: lane.issue,
        ...(issue?.title ? { title: issue.title } : {}),
        files: issue ? listedPaths(issue.body) : [],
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
          || hasLabel(issue.labels, 'requirement');
        if (!blockedFromClaim) {
          queuedRtGoCount += 1;
          if (!inbox.hasPending(issue.number, project.slug)) {
            claimable += 1;
          }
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

  for (const key of Object.keys(stageMap)) {
    if (!activeStageKeys.has(key)) {
      delete stageMap[key];
      stageMapDirty = true;
    }
  }
  if (stageMapDirty) {
    await writeLaneStages(home, stageMap, supervisor);
  }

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
  };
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
      lines.push(`${lane.repo} ${lane.laneId}: #${lane.issue}${title} | Files: ${files}`);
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

async function readSupervisorConfigRow(path: string): Promise<Record<string, unknown> | null> {
  try {
    const parsed = JSON.parse(await readFile(path, 'utf8')) as unknown;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as Record<string, unknown> : null;
  } catch {
    return null;
  }
}

export async function loadSupervisorBinding(home: string, deps: ControlDeps = {}): Promise<SupervisorBinding> {
  if (deps.binding) {
    if (!deps.binding.adapter.runSession) {
      throw new Error(`harness "${deps.binding.adapter.name}" does not support resumable sessions`);
    }
    return deps.binding;
  }
  const supervisor = deps.supervisor === undefined ? undefined : assertSafeSupervisorName(deps.supervisor);
  const fromFile = await bindingFromFile(home, deps, supervisor);
  if (fromFile) return fromFile;
  const fromProject = await bindingFromProjects(home, deps, supervisor);
  if (fromProject) return fromProject;
  throw new Error(
    'supervisor session harness is not configured. Write ~/.solosteward/supervisor.json '
    + '({ "harness", "model", "worktree" }) using agy or command. '
    + 'solosteward supervise will not claim lanes on its own.',
  );
}

async function bindingFromFile(
  home: string,
  deps: ControlDeps,
  supervisor?: string,
): Promise<SupervisorBinding | null> {
  const baseRow = await readSupervisorConfigRow(supervisorConfigPath(home, DEFAULT_SUPERVISOR));
  const isNamed = supervisor !== undefined && supervisor !== DEFAULT_SUPERVISOR;
  const overrideRow = isNamed ? await readSupervisorConfigRow(supervisorConfigPath(home, supervisor)) : null;
  if (!baseRow && !overrideRow) return null;

  const str = (row: Record<string, unknown> | null, key: string) =>
    row && typeof row[key] === 'string' ? (row[key] as string).trim() : '';
  const num = (row: Record<string, unknown> | null, key: string) =>
    row && typeof row[key] === 'number' && Number.isFinite(row[key] as number) ? row[key] as number : undefined;

  const harness = str(overrideRow, 'harness') || str(baseRow, 'harness');
  const model = str(overrideRow, 'model') || str(baseRow, 'model');
  const owned = await projectsForSupervisor(home, supervisor);
  const worktree = isNamed
    ? str(overrideRow, 'worktree') || owned[0]?.checkout || str(baseRow, 'worktree')
    : str(baseRow, 'worktree') || owned[0]?.checkout || '';

  if (!harness || !model || !worktree) {
    throw new Error('supervisor.json requires harness, model, and worktree');
  }
  const role: RoleConfig = { harness, model };
  const effort = str(overrideRow, 'effort') || str(baseRow, 'effort');
  if (effort) role.effort = effort;
  const command = str(overrideRow, 'command') || str(baseRow, 'command');
  if (command) role.command = command;
  const jsonSchema = overrideRow && typeof overrideRow.jsonSchema === 'boolean'
    ? overrideRow.jsonSchema
    : baseRow?.jsonSchema === true;
  if (jsonSchema) role.jsonSchema = true;

  const timeoutSec = num(overrideRow, 'timeoutSec') ?? num(baseRow, 'timeoutSec');
  const binding = bindingFromRole(role, worktree, deps, timeoutSec);
  const threshold = num(overrideRow, 'contextThresholdTokens') ?? num(baseRow, 'contextThresholdTokens');
  if (threshold !== undefined && threshold > 0) {
    binding.contextThresholdTokens = threshold;
  }
  return binding;
}

async function bindingFromProjects(
  home: string,
  deps: ControlDeps,
  supervisor?: string,
): Promise<SupervisorBinding | null> {
  const projects = await projectsForSupervisor(home, supervisor);
  const globalConfig = await loadGlobalConfig(home).catch(() => ({}));
  let fallback: { role: RoleConfig; worktree: string } | null = null;
  for (const project of projects) {
    let config;
    try {
      config = await loadProjectConfig(project.checkout);
    } catch {
      config = undefined;
    }
    const supervisor = resolveSupervisorRole(config, globalConfig);
    if (supervisor?.harness && supervisor.model) {
      try {
        return bindingFromRole(supervisor, project.checkout, deps);
      } catch (err) {
        if (err instanceof Error && err.message.includes('does not support resumable sessions')) continue;
        throw err;
      }
    }
    if (!fallback && config?.roles.implementer.harness && config.roles.implementer.model) {
      fallback = { role: config.roles.implementer, worktree: project.checkout };
    }
  }
  if (!fallback) return null;
  try {
    return bindingFromRole(fallback.role, fallback.worktree, deps);
  } catch (err) {
    if (err instanceof Error && err.message.includes('does not support resumable sessions')) return null;
    throw err;
  }
}

function bindingFromRole(role: RoleConfig, worktree: string, deps: ControlDeps, timeoutSec?: number): SupervisorBinding {
  if (!deps.spawn) throw new Error('supervise requires spawn');
  const adapter = createHarness({ role, spawn: deps.spawn, env: deps.env });
  if (!adapter.runSession) {
    throw new Error(`harness "${adapter.name}" does not support resumable sessions`);
  }
  return {
    adapter,
    model: role.model,
    effort: role.effort,
    worktree,
    timeoutSec,
  };
}

export type TranscriptLine = { at?: string; role: 'owner' | 'supervisor'; text: string };

function transcriptPath(home: string, supervisor?: string): string {
  return join(supervisorSessionDir(home, supervisor), 'transcript.jsonl');
}

export type MemoryWriteResult =
  | { ok: true }
  | { ok: false; reason: string; rejected: string };

type MemoryFeedbackEntry = {
  reason: string;
  rejected: string;
};

function formatLocalDate(ms: number): string {
  const d = new Date(ms);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

async function atomicWriteFile(path: string, content: string): Promise<void> {
  const tmpPath = `${path}.tmp-${process.pid}-${randomUUID()}`;
  await writeFile(tmpPath, content, 'utf8');
  try {
    await rename(tmpPath, path);
  } catch (err) {
    await rm(tmpPath, { force: true }).catch(() => undefined);
    throw err;
  }
}

export function supervisorMemoryPath(home: string, supervisor?: string): string {
  return join(supervisorSessionDir(home, supervisor), 'memory.md');
}

export function supervisorMemoryBackupPath(home: string, supervisor?: string): string {
  return join(dirname(supervisorMemoryPath(home, supervisor)), 'memory.md.bak');
}

export function supervisorMemoryFeedbackPath(home: string, supervisor?: string): string {
  return join(dirname(supervisorMemoryPath(home, supervisor)), 'memory-feedback.json');
}

export async function readSupervisorMemory(home: string, supervisor?: string): Promise<string> {
  try {
    return (await readFile(supervisorMemoryPath(home, supervisor), 'utf8')).trim();
  } catch {
    return '';
  }
}

export async function appendSupervisorMemory(
  home: string,
  note: string,
  now?: (() => number) | number,
  supervisor?: string,
): Promise<MemoryWriteResult> {
  const cleaned = cleanMemoryNote(note);
  if (!cleaned) return { ok: true };
  const path = supervisorMemoryPath(home, supervisor);
  await mkdir(dirname(path), { recursive: true });
  let existing = '';
  try {
    existing = await readFile(path, 'utf8');
  } catch {
    existing = '';
  }
  const existingNotes = new Set(
    existing
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line.startsWith('- '))
      .map((line) => line.replace(/^- (?:\[\d{4}-\d{2}-\d{2}\]\s+)?/, '')),
  );
  if (existingNotes.has(cleaned)) return { ok: true };
  const ms = typeof now === 'function' ? now() : typeof now === 'number' ? now : Date.now();
  const date = formatLocalDate(ms);
  const entry = `- [${date}] ${cleaned}\n`;
  const nextContent = !existing.trim()
    ? `# Supervisor Memory\n\n${entry}`
    : `${existing}${existing.endsWith('\n') ? '' : '\n'}${entry}`;
  if (nextContent.length > MEMORY_MAX_CHARS) {
    return {
      ok: false,
      reason: `remember refused: memory.md would be ${nextContent.length}/${MEMORY_MAX_CHARS} chars (exceeds cap)`,
      rejected: cleaned,
    };
  }
  await atomicWriteFile(path, nextContent);
  return { ok: true };
}

export async function replaceSupervisorMemory(
  home: string,
  notes: readonly string[],
  now?: (() => number) | number,
  supervisor?: string,
): Promise<MemoryWriteResult> {
  const path = supervisorMemoryPath(home, supervisor);
  await mkdir(dirname(path), { recursive: true });
  let existing = '';
  let existed = false;
  try {
    existing = await readFile(path, 'utf8');
    existed = true;
  } catch {
    existing = '';
    existed = false;
  }
  const cleanedNotes = notes
    .map((entry) => cleanMemoryNote(entry))
    .filter((entry) => entry.length > 0);
  if (!cleanedNotes.length) {
    if (existing.trim()) {
      return {
        ok: false,
        reason: 'replace_memory refused: empty notes list cannot overwrite non-empty memory.md',
        rejected: '(empty notes list)',
      };
    }
    return { ok: true };
  }
  const ms = typeof now === 'function' ? now() : typeof now === 'number' ? now : Date.now();
  const date = formatLocalDate(ms);
  const seen = new Set<string>();
  const lines: string[] = [];
  for (const raw of cleanedNotes) {
    const body = raw.replace(/^-+\s*/, '');
    const formatted = /^\[\d{4}-\d{2}-\d{2}\]\s+/.test(body) ? `- ${body}` : `- [${date}] ${body}`;
    if (seen.has(formatted)) continue;
    seen.add(formatted);
    lines.push(formatted);
  }
  const nextContent = `# Supervisor Memory\n\n${lines.join('\n')}\n`;
  if (nextContent.length > MEMORY_MAX_CHARS) {
    return {
      ok: false,
      reason: `replace_memory refused: memory.md would be ${nextContent.length}/${MEMORY_MAX_CHARS} chars (exceeds cap)`,
      rejected: lines.join('\n'),
    };
  }
  if (existed) {
    await atomicWriteFile(supervisorMemoryBackupPath(home, supervisor), existing);
  }
  await atomicWriteFile(path, nextContent);
  return { ok: true };
}

export async function readSupervisorMemoryFeedback(home: string, supervisor?: string): Promise<string> {
  try {
    const raw = await readFile(supervisorMemoryFeedbackPath(home, supervisor), 'utf8');
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return '';
    const lines: string[] = [];
    for (const item of parsed) {
      if (!item || typeof item !== 'object') continue;
      const reason = typeof (item as MemoryFeedbackEntry).reason === 'string'
        ? redactSecrets((item as MemoryFeedbackEntry).reason).trim()
        : '';
      const rejected = typeof (item as MemoryFeedbackEntry).rejected === 'string'
        ? redactSecrets((item as MemoryFeedbackEntry).rejected).trim()
        : '';
      if (!reason) continue;
      lines.push(rejected ? `${reason}\nRejected: ${rejected}` : reason);
    }
    return lines.join('\n\n');
  } catch {
    return '';
  }
}

async function appendSupervisorMemoryFeedback(
  home: string,
  reason: string,
  rejected: string,
  supervisor?: string,
): Promise<void> {
  const path = supervisorMemoryFeedbackPath(home, supervisor);
  await mkdir(dirname(path), { recursive: true });
  let entries: MemoryFeedbackEntry[] = [];
  try {
    const parsed = JSON.parse(await readFile(path, 'utf8')) as unknown;
    if (Array.isArray(parsed)) entries = parsed as MemoryFeedbackEntry[];
  } catch {
    entries = [];
  }
  entries.push({
    reason: redactSecrets(reason).trim(),
    rejected: redactSecrets(rejected).trim(),
  });
  await atomicWriteFile(path, JSON.stringify(entries, null, 2));
}

async function clearSupervisorMemoryFeedback(home: string, supervisor?: string): Promise<void> {
  await rm(supervisorMemoryFeedbackPath(home, supervisor), { force: true }).catch(() => undefined);
}

export async function readTranscript(home: string, supervisor?: string): Promise<TranscriptLine[]> {
  try {
    const text = await readFile(transcriptPath(home, supervisor), 'utf8');
    const lines: TranscriptLine[] = [];
    for (const line of text.split('\n')) {
      if (!line.trim()) continue;
      try {
        const parsed = JSON.parse(line) as TranscriptLine;
        if ((parsed.role === 'owner' || parsed.role === 'supervisor') && typeof parsed.text === 'string') {
          lines.push({
            ...(typeof parsed.at === 'string' && parsed.at.trim() ? { at: parsed.at } : {}),
            role: parsed.role,
            text: parsed.text,
          });
        }
      } catch {
        // torn or foreign line: skip, the journal is append-only
      }
    }
    return lines;
  } catch {
    return [];
  }
}

async function appendTranscript(
  home: string,
  role: TranscriptLine['role'],
  text: string,
  supervisor?: string,
): Promise<void> {
  const path = transcriptPath(home, supervisor);
  await mkdir(dirname(path), { recursive: true });
  await appendFile(path, `${JSON.stringify({ at: new Date().toISOString(), role, text: oneLine(text, 2000) })}\n`);
}

function formatTranscript(lines: TranscriptLine[]): string[] {
  return lines.slice(-TRANSCRIPT_LIMIT).map((line) => `${line.role}: ${oneLine(line.text, 500)}`);
}

function formatLocalTimestamp(at?: string): string {
  if (!at) return '-';
  const d = new Date(at);
  if (Number.isNaN(d.getTime())) return at;
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

export function formatChatHistory(lines: TranscriptLine[]): string {
  if (!lines.length) return '';
  let lastValidMs = 0;
  const indexed = lines.map((line, index) => {
    const parsed = line.at ? Date.parse(line.at) : Number.NaN;
    const sortMs = Number.isFinite(parsed) ? parsed : lastValidMs;
    if (Number.isFinite(parsed)) lastValidMs = parsed;
    return { line, index, sortMs };
  });
  indexed.sort((a, b) => a.sortMs - b.sortMs || a.index - b.index);
  return indexed
    .map(({ line }) => `[${formatLocalTimestamp(line.at)}] ${line.role}: ${line.text}`)
    .join('\n');
}

export async function resolveActionProjects(
  home: string,
  action: { type: SupervisorAction['type']; project?: string; slug?: string; issue?: number },
  options: { supervisor?: string; onNote?: (line: string) => void | Promise<void> } = {},
): Promise<{ projects: ProjectRecord[]; skippedReason?: string }> {
  const supName = options.supervisor === undefined ? DEFAULT_SUPERVISOR : assertSafeSupervisorName(options.supervisor);
  const owned = await projectsForSupervisor(home, supName);
  const rawProject = typeof action.project === 'string' ? action.project.trim() : '';
  const rawSlug = typeof action.slug === 'string' ? action.slug.trim() : '';
  const issueLabel = action.issue != null ? ` #${action.issue}` : '';

  const refuse = async (reason: string): Promise<{ projects: ProjectRecord[]; skippedReason: string }> => {
    await recordPromoteSkip(home, reason, options.onNote, supName);
    return { projects: [], skippedReason: reason };
  };

  if (rawProject && rawSlug && rawProject !== rawSlug) {
    const byProject = owned.filter((p) => p.slug === rawProject || `${p.owner}/${p.repo}` === rawProject);
    const bySlug = owned.filter((p) => p.slug === rawSlug || `${p.owner}/${p.repo}` === rawSlug);
    if (byProject.length !== 1 || bySlug.length !== 1 || byProject[0].slug !== bySlug[0].slug) {
      return refuse(`${action.type}${issueLabel} refused: conflicting project "${rawProject}" and slug "${rawSlug}"`);
    }
  }

  const target = rawProject || rawSlug;
  if (target) {
    const matches = owned.filter((p) => p.slug === target || `${p.owner}/${p.repo}` === target);
    if (matches.length === 1) {
      return { projects: matches };
    }
    if (matches.length > 1) {
      return refuse(`${action.type}${issueLabel} refused: ambiguous project "${target}"`);
    }
    return refuse(`${action.type}${issueLabel} refused: project "${target}" is not owned by supervisor "${supName}"`);
  }

  if (owned.length === 0) {
    return refuse(`${action.type}${issueLabel} skipped: supervisor "${supName}" owns no projects`);
  }
  if (owned.length === 1) {
    return { projects: owned };
  }
  return refuse(`${action.type}${issueLabel} refused: supervisor "${supName}" owns ${owned.length} projects; specify "project"`);
}

export async function executeSupervisorActions(
  actions: SupervisorAction[],
  input: {
    home: string;
    supervisor?: string;
    now?: () => number;
    advance?: () => Promise<{ restart: boolean; failed?: boolean }>;
    openForge?: (project: ProjectRecord) => Promise<LaneForge>;
    env?: NodeJS.ProcessEnv;
    maxNewGo?: number;
    onNote?: (line: string) => void | Promise<void>;
    outbox?: OutboxSink;
  },
): Promise<ControlWakeResult> {
  const supervisor = input.supervisor === undefined ? undefined : assertSafeSupervisorName(input.supervisor);
  let restart = false;
  let advanceFailed = false;
  let upgradeSha: string | undefined;
  let upgradeCheckout: string | undefined;
  const maxNewGo = input.maxNewGo ?? MAX_NEW_GO_PER_WAKE;
  let newGoCount = 0;
  const skippedPromotes: Array<{ issue: number; reason: string }> = [];
  const skippedCloses: Array<{ issue: number; reason: string }> = [];
  const skippedActions: Array<{ type: SupervisorAction['type']; issue?: number; reason: string }> = [];

  for (const action of actions) {
    if (action.type === 'hold') continue;
    if (action.type === 'remember') {
      const res = await appendSupervisorMemory(input.home, action.note, input.now, supervisor);
      if (!res.ok) {
        await appendSupervisorMemoryFeedback(input.home, res.reason, res.rejected, supervisor);
      }
    }
    if (action.type === 'replace_memory') {
      const res = await replaceSupervisorMemory(input.home, action.notes, input.now, supervisor);
      if (!res.ok) {
        await appendSupervisorMemoryFeedback(input.home, res.reason, res.rejected, supervisor);
      }
    }
    if (action.type === 'restart') restart = true;
    if (action.type === 'upgrade') {
      upgradeSha = action.sha;
      upgradeCheckout = action.checkout ?? '';
    }
    if (action.type === 'advance' && input.advance) {
      const outcome = await input.advance();
      if (outcome.restart) restart = true;
      if (outcome.failed) advanceFailed = true;
    }
    if (action.type === 'unblock' || action.type === 'block') {
      const outcome = await applySessionDecision(input.home, action, { ...input, supervisor });
      if (outcome.skippedReason) {
        skippedActions.push({ type: action.type, issue: action.issue, reason: outcome.skippedReason });
      }
    }
    if (action.type === 'create') {
      const outcome = await applyCreate(input.home, action, { ...input, supervisor }, maxNewGo - newGoCount);
      newGoCount += outcome.created;
      if (outcome.skippedReason) {
        skippedActions.push({ type: 'create', reason: outcome.skippedReason });
      }
    }
    if (action.type === 'split') {
      const outcome = await applySplit(input.home, action, { ...input, supervisor }, maxNewGo - newGoCount);
      newGoCount += outcome.created;
      if (outcome.skippedReason) {
        skippedActions.push({ type: 'split', issue: action.issue, reason: outcome.skippedReason });
      }
    }
    if (action.type === 'promote') {
      const outcome = await applyPromote(input.home, action, { ...input, supervisor }, maxNewGo - newGoCount);
      newGoCount += outcome.promoted;
      if (outcome.skippedReason) {
        skippedPromotes.push({ issue: action.issue, reason: outcome.skippedReason });
        skippedActions.push({ type: 'promote', issue: action.issue, reason: outcome.skippedReason });
      }
    }
    if (action.type === 'close') {
      const outcome = await applyClose(input.home, action, { ...input, supervisor });
      if (outcome.skippedReason) {
        skippedCloses.push({ issue: action.issue, reason: outcome.skippedReason });
        skippedActions.push({ type: 'close', issue: action.issue, reason: outcome.skippedReason });
      }
    }
  }
  return {
    ...(restart ? { restart } : {}),
    ...(advanceFailed ? { advanceFailed } : {}),
    ...(upgradeSha ? { upgradeSha, upgradeCheckout: upgradeCheckout ?? '' } : {}),
    ...(skippedPromotes.length ? { skippedPromotes } : {}),
    ...(skippedCloses.length ? { skippedCloses } : {}),
    ...(skippedActions.length ? { skippedActions } : {}),
  };
}

function standaloneIssueBody(spec: ChildSpec): string {
  const files = spec.files.length ? spec.files.join(', ') : listedPaths(spec.body).join(', ');
  const acceptance = spec.acceptance?.trim() ?? '';
  return [
    files ? `Files: ${files}` : '',
    acceptance ? `Acceptance: ${acceptance}` : '',
    spec.body,
  ].filter((line) => line !== '').join('\n');
}

async function applyCreate(
  home: string,
  action: Extract<SupervisorAction, { type: 'create' }>,
  input: {
    supervisor?: string;
    openForge?: (project: ProjectRecord) => Promise<LaneForge>;
    env?: NodeJS.ProcessEnv;
    onNote?: (line: string) => void | Promise<void>;
  },
  remainingCap: number,
): Promise<{ created: number; skippedReason?: string }> {
  if (remainingCap <= 0) return { created: 0 };
  const resolved = await resolveActionProjects(home, action, { supervisor: input.supervisor, onNote: input.onNote });
  if (!resolved.projects.length) return { created: 0, skippedReason: resolved.skippedReason };
  const openForge = input.openForge ?? ((project: ProjectRecord) => defaultForge(home, project, input.env));
  for (const project of resolved.projects) {
    let forge: LaneForge;
    try {
      forge = await openForge(project);
    } catch {
      continue;
    }
    const res = await forge.createIssue({
      title: action.title,
      body: standaloneIssueBody(action),
      labels: ['ss:go'],
    });
    await input.onNote?.(`created #${res.number}: ${action.title}`);
    return { created: 1 };
  }
  return { created: 0 };
}

async function applySplit(
  home: string,
  action: Extract<SupervisorAction, { type: 'split' }>,
  input: {
    supervisor?: string;
    openForge?: (project: ProjectRecord) => Promise<LaneForge>;
    env?: NodeJS.ProcessEnv;
    onNote?: (line: string) => void | Promise<void>;
  },
  remainingCap: number,
): Promise<{ created: number; skippedReason?: string }> {
  if (remainingCap <= 0) return { created: 0 };
  const resolved = await resolveActionProjects(home, action, { supervisor: input.supervisor, onNote: input.onNote });
  if (!resolved.projects.length) return { created: 0, skippedReason: resolved.skippedReason };
  const openForge = input.openForge ?? ((project: ProjectRecord) => defaultForge(home, project, input.env));
  for (const project of resolved.projects) {
    let forge: LaneForge;
    try {
      forge = await openForge(project);
    } catch {
      continue;
    }
    const parent = (await forge.listIssues()).find((row) => row.number === action.issue && row.state === 'open');
    if (!parent) continue;
    if (parent.labels.some((label) => SPLIT_BLOCKED_LABELS.has(label))) return { created: 0 };
    const created: number[] = [];
    for (const child of action.children.slice(0, remainingCap)) {
      const res = await forge.createIssue({
        title: child.title,
        body: childBody(parent.number, child),
        labels: ['ss:go'],
      });
      created.push(res.number);
    }
    if (created.length) {
      if (!hasLabel(parent.labels, 'hold')) {
        await forge.addLabels(parent.number, ['ss:hold']);
      }
      const parentGo = matchingLabels(parent.labels, ['go']);
      if (parentGo.length) {
        await forge.removeLabels(parent.number, parentGo);
      }
      await forge.comment(parent.number, `Split into child issues: ${created.map((n) => `#${n}`).join(', ')}.`);
    }
    return { created: created.length };
  }
  return { created: 0 };
}

const DEPENDENCY_LINE_RE = /^\s*(?:(?:[-+*]|\d+[.)])\s+(?:\[[ xX]\]\s+)?)?(?:\*\*|__|\*|_)?(?:depends on:?|blocked by:?)(?:\*\*|__|\*|_)?\s+(.+)$/i;
const PREREQUISITE_LINE_RE = /^\s*(?:(?:[-+*]|\d+[.)])\s+(?:\[[ xX]\]\s+)?)(?:\*\*|__|\*|_)?(?:depends on|blocked by|prerequisite(?:s)?|requires?)\b|\b(?:depends on|blocked by|prerequisite(?:s)?|requires?)\b|^\s*(?:[-+*]|\d+[.)])\s+\[[ xX]\]\s+/i;
const OPERATOR_EXAM_RE = /\b(?:operator[- ]run|exam)\b/i;
const PASS_NEGATION_RE = /\b(?:not|no|never|un)\s*pass(?:ed)?\b|\bunpassed\b|\bfail(?:ed)?\b/i;
const CHECKED_TASK_RE = /^\s*(?:[-+*]|\d+[.)])\s+\[[xX]\]\s+/;

/** Extract the Dependencies section (or inline Dependencies line) from an issue body. */
export function extractDependenciesSection(body = ''): string {
  const headingMatch = /^#{1,6}\s+Dependencies\b[^\r\n]*\r?\n([\s\S]*?)(?=^#{1,6}\s+|(?![\s\S]))/im.exec(body);
  if (headingMatch?.[1]?.trim()) return headingMatch[1].trim();
  const inlineMatch = /^[ \t]*(?:\*\*|__)?Dependencies(?:\*\*|__)?\s*:\s*(.+)$/im.exec(body);
  if (inlineMatch?.[1]?.trim()) return inlineMatch[1].trim();
  return '';
}

/** Parse local `#N` dependency issue numbers from `Depends on` / `Blocked by` lines and the Dependencies section. */
export function parseDependencyIssues(body = '', selfIssue?: number): number[] {
  const found = new Set<number>();
  const collectRefs = (text: string) => {
    for (const match of text.matchAll(/(?<![\w./-])#(\d+)/g)) {
      const num = Number(match[1]);
      if (num > 0 && num !== selfIssue) found.add(num);
    }
  };
  for (const line of body.split(/\r?\n/)) {
    const match = DEPENDENCY_LINE_RE.exec(line);
    if (match) collectRefs(match[1]);
  }
  const section = extractDependenciesSection(body);
  if (section) collectRefs(section);
  return [...found];
}

function lineRecordsPass(line: string, requireOperatorExamWord: boolean): boolean {
  if (PASS_NEGATION_RE.test(line)) return false;
  if (CHECKED_TASK_RE.test(line)) {
    return !requireOperatorExamWord || OPERATOR_EXAM_RE.test(line);
  }
  const hasPassMarker = /\bpassed\b/i.test(line)
    || /(?:status|verdict|result|operator[- ]run|exam)\s*:\s*pass(?:ed)?\b/i.test(line)
    || /\(\s*pass(?:ed)?\s*\)/i.test(line);
  if (!hasPassMarker) return false;
  return !requireOperatorExamWord || OPERATOR_EXAM_RE.test(line);
}

/** Return operator-run or exam prerequisite lines from the body that have no pass recorded on the line itself. */
export function parseUnpassedOperatorOrExamPrerequisites(body = ''): string[] {
  const candidates = new Set<string>();
  const section = extractDependenciesSection(body);
  for (const line of section.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed && OPERATOR_EXAM_RE.test(trimmed)) candidates.add(trimmed);
  }
  for (const line of body.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed && PREREQUISITE_LINE_RE.test(trimmed) && OPERATOR_EXAM_RE.test(trimmed)) {
      candidates.add(trimmed);
    }
  }
  return [...candidates].filter((line) => !lineRecordsPass(line, false));
}

function commentsRecordOperatorExamPass(comments: Array<{ body: string }>): boolean {
  for (const comment of comments) {
    for (const line of (comment.body ?? '').split(/\r?\n/)) {
      if (lineRecordsPass(line, true)) return true;
    }
  }
  return false;
}

async function recordPromoteSkip(
  home: string,
  reason: string,
  onNote?: (line: string) => void | Promise<void>,
  supervisor?: string,
): Promise<void> {
  if (onNote) {
    await onNote(reason);
    return;
  }
  const dir = join(supervisorDir(home, supervisor), 'logs');
  await mkdir(dir, { recursive: true });
  await appendFile(join(dir, 'supervisor.log'), `${oneLine(reason, 500)}\n`);
}

async function applyPromote(
  home: string,
  action: Extract<SupervisorAction, { type: 'promote' }>,
  input: {
    supervisor?: string;
    openForge?: (project: ProjectRecord) => Promise<LaneForge>;
    env?: NodeJS.ProcessEnv;
    onNote?: (line: string) => void | Promise<void>;
  },
  remainingCap: number,
): Promise<{ promoted: number; skippedReason?: string }> {
  if (remainingCap <= 0) return { promoted: 0 };
  const resolved = await resolveActionProjects(home, action, { supervisor: input.supervisor, onNote: input.onNote });
  if (!resolved.projects.length) return { promoted: 0, skippedReason: resolved.skippedReason };
  const openForge = input.openForge ?? ((project: ProjectRecord) => defaultForge(home, project, input.env));
  for (const project of resolved.projects) {
    let forge: LaneForge;
    try {
      forge = await openForge(project);
    } catch {
      continue;
    }
    const issues = await forge.listIssues();
    const issue = issues.find((row) => row.number === action.issue && row.state === 'open');
    if (!issue) continue;
    if (issue.labels.some((label) => PROMOTE_BLOCKED_LABELS.has(label))) return { promoted: 0 };
    const pr = await findLanePull(forge, issue.number);
    if (pr && !pr.merged) return { promoted: 0 };

    const deps = parseDependencyIssues(issue.body, issue.number);
    if (deps.length) {
      const openNumbers = new Set(issues.filter((row) => row.state === 'open').map((row) => row.number));
      const openDeps = deps.filter((dep) => openNumbers.has(dep));
      if (openDeps.length) {
        const reason = `promote #${issue.number} skipped: open dependency ${openDeps.map((n) => `#${n}`).join(', ')}`;
        await recordPromoteSkip(home, reason, input.onNote, input.supervisor);
        return { promoted: 0, skippedReason: reason };
      }
    }

    const unpassedPrereqs = parseUnpassedOperatorOrExamPrerequisites(issue.body);
    if (unpassedPrereqs.length) {
      let comments: Array<{ body: string }> = [];
      try {
        comments = await forge.listComments(issue.number);
      } catch {
        comments = [];
      }
      if (!commentsRecordOperatorExamPass(comments)) {
        const reason = `promote #${issue.number} skipped: unpassed operator-run/exam prerequisite (${oneLine(unpassedPrereqs[0], 120)})`;
        await recordPromoteSkip(home, reason, input.onNote, input.supervisor);
        return { promoted: 0, skippedReason: reason };
      }
    }

    await forge.addLabels(issue.number, ['ss:go']);
    return { promoted: 1 };
  }
  return { promoted: 0 };
}

async function applyClose(
  home: string,
  action: Extract<SupervisorAction, { type: 'close' }>,
  input: {
    supervisor?: string;
    openForge?: (project: ProjectRecord) => Promise<LaneForge>;
    env?: NodeJS.ProcessEnv;
    onNote?: (line: string) => void | Promise<void>;
  },
): Promise<{ skippedReason?: string }> {
  const resolved = await resolveActionProjects(home, action, { supervisor: input.supervisor, onNote: input.onNote });
  if (!resolved.projects.length) return { skippedReason: resolved.skippedReason };
  const openForge = input.openForge ?? ((project: ProjectRecord) => defaultForge(home, project, input.env));
  for (const project of resolved.projects) {
    let forge: LaneForge;
    try {
      forge = await openForge(project);
    } catch {
      continue;
    }
    const issues = await forge.listIssues();
    const issue = issues.find((row) => row.number === action.issue);
    if (!issue) continue;
    if (issue.state !== 'open') return {};

    let config;
    try {
      config = await loadProjectConfig(project.checkout);
    } catch {
      config = undefined;
    }
    const state = await loadState(home, project.slug, config);
    if (state.lanes.some((lane) => lane.issue === action.issue)) {
      const reason = `close #${issue.number} refused: active lane holds issue`;
      await recordPromoteSkip(home, reason, input.onNote, input.supervisor);
      return { skippedReason: reason };
    }

    await forge.comment(issue.number, action.reason);
    await forge.closeIssue(issue.number);
    return {};
  }
  return {};
}

async function applySessionDecision(
  home: string,
  action: Extract<SupervisorAction, { type: 'unblock' | 'block' }>,
  input: {
    supervisor?: string;
    now?: () => number;
    openForge?: (project: ProjectRecord) => Promise<LaneForge>;
    env?: NodeJS.ProcessEnv;
    onNote?: (line: string) => void | Promise<void>;
    outbox?: OutboxSink;
  },
): Promise<{ skippedReason?: string }> {
  const scope = await resolveActionProjects(home, action, { supervisor: input.supervisor, onNote: input.onNote });
  if (!scope.projects.length) return { skippedReason: scope.skippedReason };
  const targetProject = scope.projects[0];
  const now = typeof input.now === 'function' ? input.now() : typeof input.now === 'number' ? input.now : Date.now();
  const inbox = openSupervisorInbox(home, { now: () => now, supervisor: input.supervisor });
  const resolved = inbox.reply(
    { issue: action.issue, slug: targetProject.slug },
    {
      reply: action.reply,
      by: action.by,
      action: action.type === 'unblock' ? 'resume' : 'block',
      resolvedAt: new Date(now).toISOString(),
    },
  );
  const openForge = input.openForge ?? ((project: ProjectRecord) => defaultForge(home, project, input.env));
  let applied = false;
  for (const project of scope.projects) {
    let forge: LaneForge;
    try {
      forge = await openForge(project);
    } catch {
      continue;
    }
    let projectApplied = false;
    if (resolved) {
      const outcome = await applyInboxResolutions({
        inbox,
        forge,
        slug: project.slug,
        now,
      });
      projectApplied = outcome.resumed.includes(action.issue) || outcome.blocked.includes(action.issue);
    } else if (action.type === 'unblock') {
      projectApplied = await mirrorUnblock(forge, action);
    } else {
      projectApplied = await mirrorBlock(forge, action);
    }
    if (projectApplied) {
      applied = true;
      const source = interventionSource(action.by);
      recordIntervention({
        stateDir: join(projectDir(home, project.slug), 'state'),
        category: 'decision',
        ref: `#${action.issue}`,
        reason: action.reply,
        source,
        kind: action.type === 'unblock' ? 'resume' : 'pause',
        internalized: 'no',
        at: new Date(now).toISOString(),
      });
      if (action.type === 'block' || source === 'self') {
        await appendDecisionEvent(home, project.slug, {
          at: new Date(now).toISOString(),
          verdict: action.type === 'unblock' ? 'resolve' : 'ask-owner',
          ref: `#${action.issue}`,
          reason: action.reply,
        });
      }
    }
  }
  if (!applied && !resolved) {
    throw new Error(`no pending supervisor notice for #${action.issue}`);
  }
  const replyId = resolved
    ? `reply:${resolved.id}`
    : `reply:${action.type}:${targetProject.slug}:${action.issue}`;
  await emitToOutbox(input.outbox, [{
    id: replyId,
    channel: resolved?.channel ?? 'default',
    kind: 'reply',
    payload: {
      issue: action.issue,
      slug: targetProject.slug,
      action: action.type,
      by: action.by,
      reply: action.reply,
      ...(resolved ? { noticeId: resolved.id } : {}),
    },
  }], input.onNote);
  return {};
}

function interventionSource(by: string): 'owner' | 'external' | 'self' {
  const normalized = by.trim().toLowerCase();
  if (normalized === 'self') return 'self';
  if (normalized === 'external') return 'external';
  return 'owner';
}

async function mirrorUnblock(forge: LaneForge, action: Extract<SupervisorAction, { type: 'unblock' }>): Promise<boolean> {
  const issue = (await forge.listIssues()).find((row) => row.number === action.issue && row.state === 'open');
  if (!issue) return false;
  const toRemove = matchingLabels(issue.labels, ['blocked', 'ask']);
  if (!toRemove.length && hasLabel(issue.labels, 'go')) return false;
  if (toRemove.length) await forge.removeLabels(issue.number, toRemove);
  if (!hasLabel(issue.labels, 'go')) await forge.addLabels(issue.number, ['ss:go']);
  await forge.comment(issue.number, `Resolved: ${action.by}\n${action.reply}`);
  return true;
}

async function mirrorBlock(forge: LaneForge, action: Extract<SupervisorAction, { type: 'block' }>): Promise<boolean> {
  const issue = (await forge.listIssues()).find((row) => row.number === action.issue && row.state === 'open');
  if (!issue) return false;
  const toRemove = matchingLabels(issue.labels, ['ask', 'wip', 'go']);
  if (toRemove.length) await forge.removeLabels(issue.number, toRemove);
  if (!hasLabel(issue.labels, 'blocked')) await forge.addLabels(issue.number, ['ss:blocked']);
  await forge.comment(issue.number, `Resolved: ${action.by}\n${action.reply}`);
  return true;
}

async function defaultForge(home: string, project: ProjectRecord, env?: NodeJS.ProcessEnv): Promise<LaneForge> {
  const { createLaneServices } = await import('./lane-host.ts');
  const services = await createLaneServices(project.checkout, join(projectDir(home, project.slug), 'worktrees'), env);
  return services.forge;
}

export type ChatResult = {
  sessionId: string;
  resumed: boolean;
  turnCount: number;
  text: string;
  actions: SupervisorAction[];
  pending: SupervisorNotice[];
  wake: ControlWakeResult;
};

export async function runSupervisorChat(input: {
  home: string;
  supervisor?: string;
  message?: string;
  status?: string;
  deps?: ControlDeps;
}): Promise<ChatResult> {
  const deps = input.deps ?? {};
  const rawSupervisor = input.supervisor ?? deps.supervisor;
  const supervisor = rawSupervisor === undefined ? undefined : assertSafeSupervisorName(rawSupervisor);
  const scopedDeps: ControlDeps = supervisor !== undefined ? { ...deps, supervisor } : deps;
  const binding = await loadSupervisorBinding(input.home, scopedDeps);
  const now = deps.now ?? Date.now;
  const runner = createSupervisorSessionRunner({
    home: input.home,
    supervisor,
    adapter: binding.adapter,
    worktree: binding.worktree,
    model: binding.model,
    effort: binding.effort,
    timeoutSec: binding.timeoutSec,
    contextThresholdTokens: deps.contextThresholdTokens ?? binding.contextThresholdTokens,
    env: deps.env,
    onNote: deps.onNote,
    now,
    write: true,
  });
  const opened = await runner.startOrResume();
  const inbox = openSupervisorInbox(input.home, { now, supervisor });
  const message = input.message?.trim() ?? '';
  if (!message) {
    const session = await runner.getSession();
    return {
      sessionId: opened.session.sessionId,
      resumed: opened.resumed,
      turnCount: session?.turnCount ?? opened.session.turnCount,
      text: '',
      actions: [],
      pending: inbox.pending(),
      wake: {},
    };
  }
  await appendTranscript(input.home, 'owner', message, supervisor);
  const role = await loadSupervisorRolePrompt();
  const prior = await readTranscript(input.home, supervisor);
  const memory = await readSupervisorMemory(input.home, supervisor);
  const memoryFeedback = await readSupervisorMemoryFeedback(input.home, supervisor);
  const memoryReview = Boolean(memory.trim()) && (await runner.willStartFreshSession());
  const prompt = buildSupervisorPrompt({
    role,
    status: input.status ?? '',
    memory,
    memoryFeedback,
    memoryReview,
    events: [],
    pending: inbox.pending(),
    transcript: formatTranscript(prior),
    ownerMessage: message,
    mode: 'owner',
  });
  const turn = await runner.sendTurn(prompt);
  return finishTurn(input.home, turn, scopedDeps, 'owner');
}

export async function deliverSupervisorWake(input: {
  home: string;
  supervisor?: string;
  events: ControlEvent[];
  status: string;
  queueStatus?: string;
  deps?: ControlDeps;
}): Promise<ControlWakeResult> {
  const deps = input.deps ?? {};
  const rawSupervisor = input.supervisor ?? deps.supervisor;
  const supervisor = rawSupervisor === undefined ? undefined : assertSafeSupervisorName(rawSupervisor);
  const scopedDeps: ControlDeps = supervisor !== undefined ? { ...deps, supervisor } : deps;
  const binding = await loadSupervisorBinding(input.home, scopedDeps);
  const now = deps.now ?? Date.now;
  const runner = createSupervisorSessionRunner({
    home: input.home,
    supervisor,
    adapter: binding.adapter,
    worktree: binding.worktree,
    model: binding.model,
    effort: binding.effort,
    timeoutSec: binding.timeoutSec,
    contextThresholdTokens: deps.contextThresholdTokens ?? binding.contextThresholdTokens,
    env: deps.env,
    onNote: deps.onNote,
    now,
    write: true,
  });
  await runner.startOrResume();
  const inbox = openSupervisorInbox(input.home, { now, supervisor });
  const role = await loadSupervisorRolePrompt();
  const queueStatus = input.queueStatus ?? formatQueueStatus(await collectSupervisorSnapshot(input.home, scopedDeps));
  const memory = await readSupervisorMemory(input.home, supervisor);
  const memoryFeedback = await readSupervisorMemoryFeedback(input.home, supervisor);
  const memoryReview = Boolean(memory.trim()) && (await runner.willStartFreshSession());
  const pending = inbox.pending();
  const inboundMessages = pending.filter((entry) => entry.kind === 'message');
  await emitToOutbox(deps.outbox, noticeOutboxEntries(pending), deps.onNote);
  const prompt = buildSupervisorPrompt({
    role,
    status: input.status,
    queueStatus,
    memory,
    memoryFeedback,
    memoryReview,
    events: input.events,
    pending,
    transcript: formatTranscript(await readTranscript(input.home, supervisor)),
    mode: 'wake',
  });
  const turn = await runner.sendTurn(prompt);
  const finished = await finishTurn(input.home, turn, scopedDeps, 'wake');
  if (inboundMessages.length) {
    const resolvedAt = new Date(now()).toISOString();
    const ackInbox = openSupervisorInbox(input.home, { now, supervisor });
    for (const msg of inboundMessages) {
      ackInbox.reply(msg.id, {
        reply: finished.text,
        by: 'supervisor',
        resolvedAt,
      });
      ackInbox.markApplied(msg.id, resolvedAt);
    }
    if (finished.text.trim()) {
      const channels = [...new Set(inboundMessages.map((msg) => msg.channel?.trim() || 'default'))];
      await emitToOutbox(
        deps.outbox,
        channels.map((channel) => ({
          id: `reply:${finished.sessionId}:${finished.turnCount}:${channel}`,
          channel,
          kind: 'reply',
          payload: {
            sessionId: finished.sessionId,
            turnCount: finished.turnCount,
            text: finished.text,
            messageIds: inboundMessages
              .filter((msg) => (msg.channel?.trim() || 'default') === channel)
              .map((msg) => msg.id),
          },
        })),
        deps.onNote,
      );
    }
  }
  if (!finished.actions.length) {
    await deps.onNote?.('supervisor session returned no directive; holding');
  }
  return finished.wake;
}

async function finishTurn(
  home: string,
  turn: SupervisorTurnResult,
  deps: ControlDeps,
  mode: 'wake' | 'owner',
): Promise<ChatResult> {
  if (!turn.outcome.ok) {
    throw new Error(turn.outcome.error ?? 'supervisor turn failed');
  }
  const supervisor = deps.supervisor === undefined ? undefined : assertSafeSupervisorName(deps.supervisor);
  await clearSupervisorMemoryFeedback(home, supervisor);
  const text = turn.outcome.text ?? '';
  await appendTranscript(home, 'supervisor', text || '(empty)', supervisor);
  const actions = parseSupervisorDirectives(text);
  const wake = await executeSupervisorActions(actions, {
    home,
    supervisor,
    now: deps.now,
    advance: deps.advance,
    openForge: deps.openForge,
    env: deps.env,
    onNote: deps.onNote,
    outbox: deps.outbox,
  });
  if (mode === 'owner' && text.trim()) {
    await emitToOutbox(deps.outbox, [{
      id: `chat:${turn.session.sessionId}:${turn.session.turnCount}`,
      channel: 'default',
      kind: 'reply',
      payload: {
        sessionId: turn.session.sessionId,
        turnCount: turn.session.turnCount,
        text,
      },
    }], deps.onNote);
  }
  return {
    sessionId: turn.session.sessionId,
    resumed: turn.resumed,
    turnCount: turn.session.turnCount,
    text,
    actions,
    pending: openSupervisorInbox(home, { now: deps.now, supervisor }).pending(),
    wake,
  };
}

export function formatChatResult(result: ChatResult): string {
  const lines = [
    `session ${result.sessionId}`,
    `resumed ${result.resumed}`,
    `turns ${result.turnCount}`,
  ];
  if (result.pending.length) {
    lines.push('pending');
    for (const entry of result.pending) {
      lines.push(`  ${entry.kind} #${entry.issue} ${entry.reason ?? entry.title ?? ''}`.trimEnd());
    }
  }
  if (result.text) {
    lines.push('---');
    lines.push(result.text.trimEnd());
  }
  for (const action of result.actions) {
    if (action.type === 'unblock' || action.type === 'block') {
      lines.push(`applied ${action.type} #${action.issue} by ${action.by}`);
    } else if (action.type === 'create') lines.push(`applied create ${action.title}`);
    else if (action.type === 'split') lines.push(`applied split #${action.issue} (${action.children.length} children)`);
    else if (action.type === 'promote') lines.push(`applied promote #${action.issue}`);
    else if (action.type === 'remember') lines.push('applied remember');
    else if (action.type === 'replace_memory') lines.push('applied replace_memory');
    else if (action.type === 'advance') lines.push('applied advance');
    else if (action.type === 'hold') lines.push('applied hold');
    else if (action.type === 'upgrade') lines.push(`applied upgrade ${action.sha}`);
    else if (action.type === 'restart') lines.push('applied restart');
  }
  return `${lines.join('\n')}\n`;
}
