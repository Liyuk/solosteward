import type { createHarness, HarnessAdapter } from '../harness.ts';
import type { LaneRoleName, ProjectConfig } from '../project-config.ts';
import type { LaneState, ProjectState, RunReceipt } from '../registry.ts';
import type { LaneProfile } from '../routing.ts';
import type { SupervisorInbox } from '../supervisor-inbox.ts';
import type { ProcessSpawn } from '../types.ts';

export type IssueCard = {
  number: number;
  title: string;
  body: string;
  labels: string[];
  state: 'open' | 'closed';
  createdAt?: string;
};

export type PullCard = {
  number: number;
  branch: string;
  headSha: string;
  merged: boolean;
  body: string;
  mergeable?: string | boolean;
  mergeStateStatus?: string;
};

export type CheckCard = {
  name: string;
  status: 'queued' | 'in_progress' | 'completed';
  conclusion: 'success' | 'failure' | 'cancelled' | 'skipped' | 'timed_out' | null;
  runId?: string;
  jobId?: string;
  workflowRunId?: string;
  runnerName?: string | null;
  stepsCount?: number;
};

export type LaneForge = {
  listIssues(): Promise<IssueCard[]>;
  addLabels(issue: number, labels: string[]): Promise<void>;
  removeLabels(issue: number, labels: string[]): Promise<void>;
  comment(issue: number, body: string): Promise<void>;
  listComments(issue: number): Promise<Array<{ body: string; createdAt: string }>>;
  closeIssue(issue: number): Promise<void>;
  findPull(branch: string): Promise<PullCard | null>;
  openPull(input: { branch: string; title: string; body: string }): Promise<{ number: number }>;
  checks(sha: string): Promise<CheckCard[]>;
  failedLog(runId: string): Promise<string>;
  rerunWorkflowRun?(runId: string): Promise<void>;
  merge(pr: number): Promise<void>;
  defaultBranch(): Promise<string>;
  defaultHead(): Promise<string>;
  createIssue(input: { title: string; body: string; labels: string[] }): Promise<{ number: number }>;
  diff(pr: number): Promise<string>;
};

export type LaneGit = {
  ensureWorktree(issue: number, branch: string): Promise<string>;
  removeWorktree?(issue: number, branch?: string): Promise<void>;
  pruneWorktrees?(activeIssues: Set<number>): Promise<number>;
  head(worktree: string): Promise<string>;
  ahead(worktree: string, baseRef: string): Promise<boolean>;
  changedFiles(worktree: string, baseRef: string): Promise<string[]>;
  commitAll(worktree: string, message: string): Promise<string>;
  diff(worktree: string, baseRef: string): Promise<string>;
  pushLane(branch: string, worktree: string): Promise<void>;
  updateFromDefault(worktree: string): Promise<{ status: 'clean' | 'conflict'; head: string }>;
  status(worktree: string): Promise<{ dirty: string[]; stat: string }>;
  porcelainStatus?(worktree: string): Promise<string[]>;
  restoreClean?(worktree: string, head?: string | null): Promise<void>;
};

export class LaneCrashed extends Error {
  constructor() { super('lane process died'); }
}

export type Step = 'continue' | 'pause' | 'stop';

export type LaneCycleDeps = {
  config: ProjectConfig;
  forge: LaneForge;
  git: LaneGit;
  spawn: ProcessSpawn;
  state: ProjectState;
  save: () => Promise<void>;
  now?: () => number;
  log?: (line: string) => void;
  home?: string;
  slug?: string;
  inbox?: SupervisorInbox;
  crashAfter?: (lane: LaneState, finishedStage: string) => boolean;
  installPin?: (sha: string) => Promise<void>;
  beforeClaim?: () => Promise<void>;
  env?: NodeJS.ProcessEnv;
  execPath?: string;
  createHarness?: typeof createHarness;
};

export type LaneRuntime = {
  deps: LaneCycleDeps;
  config: ProjectConfig;
  forge: LaneForge;
  git: LaneGit;
  state: ProjectState;
  inbox?: SupervisorInbox;
  excerpts: Map<string, string>;
  nowMs: () => number;
  log: (line: string) => void;
  save: () => Promise<void>;
  blockLane: (lane: LaneState, reason: string, category?: 'liveness' | 'decision') => Promise<void>;
  safeHead: (worktree: string, fallback: string | null) => Promise<string | null>;
  sameFailureReason: (fixRound: number, sig: string) => string;
  recordFailure: (lane: LaneState, stage: string, kind: string, rawExcerpt: string) => string;
  recordCheckFailure: (
    lane: LaneState,
    stage: string,
    kind: 'local-check' | 'ci-red' | 'secret-scan',
    rawExcerpt: string,
  ) => { sig: string; repeated: boolean };
  recordReceipt: (
    lane: LaneState,
    entry: Omit<RunReceipt, 'at' | 'slug' | 'issue' | 'lane'>,
  ) => Promise<void>;
  effectiveModel: (role: LaneRoleName, failedRounds: number, profile?: LaneProfile) => string;
  harnessFor: (role: LaneRoleName, profile?: LaneProfile) => HarnessAdapter;
};
