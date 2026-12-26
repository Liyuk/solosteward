import type { HarnessAdapter } from '../harness.ts';
import type { LaneForge } from '../lanes.ts';
import type { LaneState, ProjectRecord, QueueSnapshot } from '../registry.ts';
import type { SupervisorAction } from '../supervisor-directives.ts';
import type { SupervisorNotice } from '../supervisor-inbox.ts';
import type { ProcessSpawn } from '../types.ts';

export const MAX_NEW_GO_PER_WAKE = 3;
export const MEMORY_MAX_CHARS = 6000;
export const MEMORY_WARN_CHARS = 4800;
export const DEFAULT_STALL_MS = 30 * 60 * 1000;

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

export type SupervisorFallbackCandidate = {
  adapter: HarnessAdapter;
  harness: string;
  model: string;
  effort?: string;
};

export type SupervisorBinding = {
  adapter: HarnessAdapter;
  model: string;
  effort?: string;
  worktree: string;
  timeoutSec?: number;
  contextThresholdTokens?: number;
  fallbackChain?: SupervisorFallbackCandidate[];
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
  stage?: string;
  pr?: number | null;
  ciPhase?: 'pending' | 'red' | 'green' | null;
  stalled?: boolean;
  stalledMs?: number;
};

export type OpenBlockerInfo = {
  id: string;
  kind: 'block' | 'ask';
  issue: number;
  slug?: string;
  reason?: string;
  nextCheck: string;
};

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
  allProjectsListed?: boolean;
  openIssues?: number[];
  closedIssues?: number[];
  closedIssueTitles?: Record<number, string>;
  activePrs?: number[];
  openBlockers?: OpenBlockerInfo[];
  /** False when every bound project has `autoCreate: false`. Omitted snapshots default to true. */
  autoCreate?: boolean;
  /** Repos whose `.solosteward.yml` set `autoCreate: false`. */
  createDisabledProjects?: string[];
};

export type MemoryCompactionContext = {
  openIssues?: ReadonlySet<number>;
  closedIssues?: ReadonlySet<number>;
  closedIssueTitles?: ReadonlyMap<number, string> | Record<number, string>;
  activeIssues?: ReadonlySet<number>;
  activePrs?: ReadonlySet<number>;
  openBlockerIssues?: ReadonlySet<number>;
  allProjectsListed?: boolean;
};

export type MemoryCompactionResult = {
  changed: boolean;
  compactedCount: number;
  content: string;
};

export type TranscriptLine = { at?: string; role: 'owner' | 'supervisor'; text: string };

export type MemoryWriteResult =
  | { ok: true }
  | { ok: false; reason: string; rejected: string };

export type ChatResult = {
  sessionId: string;
  resumed: boolean;
  turnCount: number;
  text: string;
  actions: SupervisorAction[];
  pending: SupervisorNotice[];
  wake: ControlWakeResult;
};

export type { LaneState };
