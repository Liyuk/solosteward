/** Adapts the production GitHub and git clients to the lane interfaces. */
import { createForgeClient } from './forge-github.ts';
import { createGitClient } from './git-github.ts';
import type { CheckCard, IssueCard, LaneForge, LaneGit, PullCard } from './lanes.ts';

export type LaneHostDeps = {
  createForgeClient: typeof createForgeClient;
  createGitClient: typeof createGitClient;
};

type HostForge = {
  listIssueCards(): Promise<IssueCard[]>;
  addLabels(issue: number, labels: readonly string[]): Promise<void>;
  removeLabels(issue: number, labels: readonly string[]): Promise<void>;
  addComment(issue: number, body: string): Promise<void>;
  listComments(issue: number): Promise<Array<{ body: string; createdAt: string }>>;
  closeIssue(issue: number): Promise<void>;
  findPullRequestForBranch(branch: string): Promise<unknown>;
  getPullRequest(number: number): Promise<unknown>;
  createPullRequest(input: { branch: string; title: string; body: string }): Promise<{ number: number }>;
  listCheckRuns(sha: string): Promise<unknown>;
  getFailedCheckLog(runId: string): Promise<string>;
  rerunWorkflowRun(runId: string): Promise<void>;
  squashMergeEmpty(pr: number): Promise<void>;
  defaultBranchHead(): Promise<string>;
  createIssue(input: { title: string; body: string; labels: readonly string[] }): Promise<{ number: number }>;
  getPullRequestDiff(pr: number): Promise<string>;
};

type HostGit = {
  ensureWorktree(issue: number, branch: string): Promise<string>;
  removeWorktree(issue: number, branch?: string): Promise<void>;
  pruneWorktrees(activeIssues: Set<number>): Promise<number>;
  head(worktree: string): Promise<string>;
  ahead(worktree: string, baseRef: string): Promise<boolean>;
  changedFiles(worktree: string, baseRef: string): Promise<string[]>;
  commitAll(worktree: string, message: string): Promise<string>;
  diffRange(worktree: string, baseRef: string): Promise<string>;
  pushLaneBranch(branch: string, worktree: string): Promise<void>;
  updateFromDefault(worktree: string): Promise<{ status: 'clean' | 'conflict'; head: string }>;
  status(worktree: string): Promise<{ dirty: string[]; stat: string }>;
  porcelainStatus(worktree: string): Promise<string[]>;
  restoreClean(worktree: string, head?: string | null): Promise<void>;
  defaultBranchName(): Promise<string>;
};

const CHECK_STATUSES = new Set(['queued', 'in_progress', 'completed']);
const CHECK_CONCLUSIONS = new Set(['success', 'failure', 'cancelled', 'skipped', 'timed_out']);

function quote(value: unknown): string {
  try {
    if (typeof value === 'string') return JSON.stringify(value);
    if (typeof value === 'symbol') return Symbol.prototype.toString.call(value);
    if (value === null) return 'null';
    if (value === undefined) return 'undefined';
    if (typeof value === 'number' || typeof value === 'boolean' || typeof value === 'bigint') return String(value);
    if (typeof value === 'function') return '[function]';
    return Object.prototype.toString.call(value);
  } catch {
    return 'unknown';
  }
}

function isDataObject(value: unknown): value is object {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** Plain data, null-prototype dictionaries, or Node's process.env host object. */
function isEnvBag(value: unknown): value is NodeJS.ProcessEnv {
  if (!isDataObject(value)) return false;
  try {
    const proto = Object.getPrototypeOf(value);
    return proto === Object.prototype || proto === null || proto === Object.getPrototypeOf(process.env);
  } catch {
    return false;
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (!isDataObject(value)) return false;
  try {
    return Object.getPrototypeOf(value) === Object.prototype;
  } catch {
    return false;
  }
}

/** JSON-like records, including null-prototype dictionaries. Class instances are not payloads. */
function isPayload(value: unknown): value is object {
  if (!isDataObject(value)) return false;
  try {
    const proto = Object.getPrototypeOf(value);
    return proto === Object.prototype || proto === null;
  } catch {
    return false;
  }
}

function readOwn(record: object, key: string): unknown {
  try {
    if (!Object.hasOwn(record, key)) return undefined;
    return (record as Record<string, unknown>)[key];
  } catch {
    throw new TypeError(`cannot read ${key}`);
  }
}

function requirePath(value: unknown, label: string): string {
  if (typeof value !== 'string' || value.includes('\0') || value.trim() === '') {
    throw new TypeError(`${label} must be a non-blank string without NUL bytes (${quote(value)})`);
  }
  return value.trim();
}

function requireText(value: unknown, label: string, allowBlank = false): string {
  if (typeof value !== 'string' || value.includes('\0') || (!allowBlank && value.trim() === '')) {
    const kind = allowBlank ? 'string' : 'non-blank string';
    throw new TypeError(`${label} must be a ${kind} without NUL bytes (${quote(value)})`);
  }
  return value;
}

function requirePositiveInt(value: unknown, label: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value <= 0) {
    throw new TypeError(`${label} must be a positive safe integer (${quote(value)})`);
  }
  return value;
}

function requireStringList(value: unknown, label: string): string[] {
  if (!Array.isArray(value)) {
    throw new TypeError(`${label} must be an array of non-blank strings without NUL bytes (${quote(value)})`);
  }
  return value.map((item, index) => requireText(item, `${label}[${index}]`));
}

function requireIssueSet(value: unknown): Set<number> {
  if (!(value instanceof Set)) {
    throw new TypeError(`activeIssues must be a Set of positive safe integers (${quote(value)})`);
  }
  try {
    for (const issue of value) requirePositiveInt(issue, 'activeIssues entry');
  } catch (err) {
    if (err instanceof TypeError) throw err;
    throw new TypeError(`activeIssues must be a Set of positive safe integers (${quote(err)})`);
  }
  return value;
}

function requireEnv(value: unknown): NodeJS.ProcessEnv | undefined {
  if (value == null) return undefined;
  if (!isEnvBag(value)) {
    throw new TypeError(`env must be a plain object (${quote(value)})`);
  }
  return value;
}

function requireDeps(value: unknown): LaneHostDeps {
  if (value === undefined) return { createForgeClient, createGitClient };
  if (!isPlainObject(value)) {
    throw new TypeError(`deps must be a plain object (${quote(value)})`);
  }
  const forgeFactory = readOwn(value, 'createForgeClient');
  const gitFactory = readOwn(value, 'createGitClient');
  if (typeof forgeFactory !== 'function') {
    throw new TypeError(`deps.createForgeClient must be a function (${quote(forgeFactory)})`);
  }
  if (typeof gitFactory !== 'function') {
    throw new TypeError(`deps.createGitClient must be a function (${quote(gitFactory)})`);
  }
  return {
    createForgeClient: forgeFactory as LaneHostDeps['createForgeClient'],
    createGitClient: gitFactory as LaneHostDeps['createGitClient'],
  };
}

function requireClient(value: unknown, label: string): object {
  if (!isDataObject(value)) {
    throw new TypeError(`${label} must return an object (${quote(value)})`);
  }
  return value;
}

function optionalRevision(value: unknown, label: string): string | null | undefined {
  if (value == null) return value as null | undefined;
  if (typeof value !== 'string' || value.includes('\0')) {
    throw new TypeError(`${label} must be a string without NUL bytes (${quote(value)})`);
  }
  return value;
}

function pullString(
  record: object,
  key: string,
  label: string,
  fallback: unknown,
  allowBlank: boolean,
): string {
  const value = Object.hasOwn(record, key) ? readOwn(record, key) : undefined;
  const chosen = value == null ? fallback : value;
  if (typeof chosen !== 'string' || chosen.includes('\0') || (!allowBlank && chosen.trim() === '')) {
    const kind = allowBlank ? 'string' : 'non-blank string';
    throw new TypeError(`${label} must be a ${kind} without NUL bytes (${quote(chosen)})`);
  }
  return chosen;
}

function adaptPull(branch: string, number: number, hit: object, pr: unknown): PullCard {
  if (pr == null) {
    return {
      number,
      branch,
      headSha: pullString(hit, 'headSha', 'findPullRequestForBranch headSha', undefined, false),
      merged: false,
      body: '',
    };
  }
  if (!isPayload(pr)) {
    throw new TypeError(`getPullRequest payload must be an object (${quote(pr)})`);
  }
  const mergedRaw = Object.hasOwn(pr, 'merged') ? readOwn(pr, 'merged') : undefined;
  const merged = mergedRaw == null ? false : mergedRaw;
  if (typeof merged !== 'boolean') {
    throw new TypeError(`getPullRequest merged must be a boolean (${quote(mergedRaw)})`);
  }
  const card: PullCard = {
    number,
    branch,
    headSha: pullString(pr, 'headSha', 'getPullRequest headSha', readOwn(hit, 'headSha'), false),
    merged,
    body: pullString(pr, 'body', 'getPullRequest body', '', true),
  };
  if (Object.hasOwn(pr, 'mergeable')) {
    const mergeable = readOwn(pr, 'mergeable');
    // GitHub's mergeable enum is a string; PullCard also allows boolean.
    if (mergeable != null) {
      if (typeof mergeable !== 'boolean' && (typeof mergeable !== 'string' || mergeable.includes('\0'))) {
        throw new TypeError(`getPullRequest mergeable must be a boolean or string (${quote(mergeable)})`);
      }
      card.mergeable = mergeable;
    }
  }
  if (Object.hasOwn(pr, 'mergeStateStatus')) {
    const status = readOwn(pr, 'mergeStateStatus');
    if (status != null) {
      if (typeof status !== 'string' || status.includes('\0')) {
        throw new TypeError(`getPullRequest mergeStateStatus must be a string without NUL bytes (${quote(status)})`);
      }
      card.mergeStateStatus = status;
    }
  }
  return card;
}

function optionalCheckString(
  run: object,
  key: 'jobId' | 'workflowRunId' | 'runId',
  card: CheckCard,
): void {
  if (!Object.hasOwn(run, key)) return;
  const value = readOwn(run, key);
  if (value === undefined) return;
  if (typeof value !== 'string' || value.includes('\0') || value.trim() === '') {
    throw new TypeError(`check run ${key} must be a non-blank string without NUL bytes (${quote(value)})`);
  }
  card[key] = value;
}

function checkCard(run: unknown): CheckCard {
  if (!isPayload(run)) {
    throw new TypeError(`check run must be an object (${quote(run)})`);
  }
  const name = readOwn(run, 'name');
  if (typeof name !== 'string' || name.includes('\0') || name.trim() === '') {
    throw new TypeError(`check run name must be a non-blank string without NUL bytes (${quote(name)})`);
  }
  const status = readOwn(run, 'status');
  if (typeof status !== 'string' || !CHECK_STATUSES.has(status)) {
    throw new TypeError(`check run status must be queued, in_progress, or completed (${quote(status)})`);
  }
  const conclusionRaw = Object.hasOwn(run, 'conclusion') ? readOwn(run, 'conclusion') : null;
  const conclusion = conclusionRaw == null ? null : conclusionRaw;
  if (conclusion !== null && (typeof conclusion !== 'string' || !CHECK_CONCLUSIONS.has(conclusion))) {
    throw new TypeError(`check run conclusion must be a known conclusion or null (${quote(conclusionRaw)})`);
  }
  const card: CheckCard = {
    name,
    status: status as CheckCard['status'],
    conclusion: conclusion as CheckCard['conclusion'],
  };
  optionalCheckString(run, 'runId', card);
  optionalCheckString(run, 'jobId', card);
  optionalCheckString(run, 'workflowRunId', card);
  if (Object.hasOwn(run, 'runnerName')) {
    const runnerName = readOwn(run, 'runnerName');
    if (runnerName !== undefined) {
      if (runnerName !== null && (typeof runnerName !== 'string' || runnerName.includes('\0'))) {
        throw new TypeError(`check run runnerName must be a string or null (${quote(runnerName)})`);
      }
      card.runnerName = runnerName;
    }
  }
  if (Object.hasOwn(run, 'stepsCount')) {
    const stepsCount = readOwn(run, 'stepsCount');
    if (stepsCount !== undefined) {
      if (typeof stepsCount !== 'number' || !Number.isSafeInteger(stepsCount) || stepsCount < 0) {
        throw new TypeError(`check run stepsCount must be a non-negative safe integer (${quote(stepsCount)})`);
      }
      card.stepsCount = stepsCount;
    }
  }
  return card;
}

function requirePlainInput(value: unknown, label: string): object {
  if (!isPlainObject(value)) {
    throw new TypeError(`${label} must be a plain object (${quote(value)})`);
  }
  return value;
}

function adaptForge(gh: HostForge, defaultBranch: () => Promise<string>): LaneForge {
  return {
    listIssues: () => gh.listIssueCards(),
    async addLabels(issue, labels) {
      await gh.addLabels(requirePositiveInt(issue, 'issue'), requireStringList(labels, 'labels'));
    },
    async removeLabels(issue, labels) {
      await gh.removeLabels(requirePositiveInt(issue, 'issue'), requireStringList(labels, 'labels'));
    },
    async comment(issue, body) {
      await gh.addComment(requirePositiveInt(issue, 'issue'), requireText(body, 'body', true));
    },
    async listComments(issue) {
      return gh.listComments(requirePositiveInt(issue, 'issue'));
    },
    async closeIssue(issue) {
      await gh.closeIssue(requirePositiveInt(issue, 'issue'));
    },
    async findPull(branch) {
      const name = requireText(branch, 'branch');
      const hit = await gh.findPullRequestForBranch(name);
      if (hit == null) return null;
      if (!isPayload(hit)) {
        throw new TypeError(`findPullRequestForBranch payload must be an object (${quote(hit)})`);
      }
      const number = readOwn(hit, 'number');
      if (typeof number !== 'number' || !Number.isSafeInteger(number) || number <= 0) {
        throw new TypeError(`findPullRequestForBranch number must be a positive safe integer (${quote(number)})`);
      }
      const pr = await gh.getPullRequest(number);
      return adaptPull(name, number, hit, pr);
    },
    async openPull(input) {
      const row = requirePlainInput(input, 'openPull input');
      return gh.createPullRequest({
        branch: requireText(readOwn(row, 'branch'), 'branch'),
        title: requireText(readOwn(row, 'title'), 'title'),
        body: requireText(readOwn(row, 'body'), 'body', true),
      });
    },
    async checks(sha) {
      const commit = requireText(sha, 'sha');
      const runs = await gh.listCheckRuns(commit);
      if (!Array.isArray(runs)) {
        throw new TypeError(`listCheckRuns payload must be an array (${quote(runs)})`);
      }
      return runs.map((run) => checkCard(run));
    },
    async failedLog(runId) {
      return gh.getFailedCheckLog(requireText(runId, 'runId'));
    },
    async rerunWorkflowRun(runId) {
      await gh.rerunWorkflowRun(requireText(runId, 'runId'));
    },
    async merge(pr) {
      await gh.squashMergeEmpty(requirePositiveInt(pr, 'pr'));
    },
    defaultBranch,
    defaultHead: () => gh.defaultBranchHead(),
    async createIssue(input) {
      const row = requirePlainInput(input, 'createIssue input');
      return gh.createIssue({
        title: requireText(readOwn(row, 'title'), 'title'),
        body: requireText(readOwn(row, 'body'), 'body', true),
        labels: requireStringList(readOwn(row, 'labels'), 'labels'),
      });
    },
    async diff(pr) {
      return gh.getPullRequestDiff(requirePositiveInt(pr, 'pr'));
    },
  };
}

function adaptGit(git: HostGit): LaneGit {
  return {
    async ensureWorktree(issue, branch) {
      return git.ensureWorktree(requirePositiveInt(issue, 'issue'), requireText(branch, 'branch'));
    },
    async removeWorktree(issue, branch) {
      const id = requirePositiveInt(issue, 'issue');
      if (branch !== undefined) requireText(branch, 'branch');
      await git.removeWorktree(id, branch);
    },
    async pruneWorktrees(activeIssues) {
      return git.pruneWorktrees(requireIssueSet(activeIssues));
    },
    async head(worktree) {
      return git.head(requireText(worktree, 'worktree'));
    },
    async ahead(worktree, baseRef) {
      return git.ahead(requireText(worktree, 'worktree'), requireText(baseRef, 'baseRef'));
    },
    async changedFiles(worktree, baseRef) {
      return git.changedFiles(requireText(worktree, 'worktree'), requireText(baseRef, 'baseRef'));
    },
    async commitAll(worktree, message) {
      return git.commitAll(requireText(worktree, 'worktree'), requireText(message, 'message'));
    },
    async diff(worktree, baseRef) {
      return git.diffRange(requireText(worktree, 'worktree'), requireText(baseRef, 'baseRef'));
    },
    async pushLane(branch, worktree) {
      await git.pushLaneBranch(requireText(branch, 'branch'), requireText(worktree, 'worktree'));
    },
    async updateFromDefault(worktree) {
      return git.updateFromDefault(requireText(worktree, 'worktree'));
    },
    async status(worktree) {
      return git.status(requireText(worktree, 'worktree'));
    },
    async porcelainStatus(worktree) {
      return git.porcelainStatus(requireText(worktree, 'worktree'));
    },
    async restoreClean(worktree, head) {
      await git.restoreClean(requireText(worktree, 'worktree'), optionalRevision(head, 'head'));
    },
  };
}

export async function createLaneServices(
  checkout: string,
  worktreesRoot: string,
  env?: NodeJS.ProcessEnv,
  deps?: LaneHostDeps,
): Promise<{ forge: LaneForge; git: LaneGit }> {
  const workspace = requirePath(checkout, 'checkout');
  const root = requirePath(worktreesRoot, 'worktreesRoot');
  const cleanEnv = requireEnv(env);
  const factories = requireDeps(deps);
  const forgeClient = requireClient(
    await factories.createForgeClient({ workspace, env: cleanEnv }),
    'createForgeClient',
  ) as HostForge;
  const gitClient = requireClient(
    await factories.createGitClient({ workspace, env: cleanEnv, worktreesRoot: root }),
    'createGitClient',
  ) as HostGit;
  const git = adaptGit(gitClient);
  const forge = adaptForge(forgeClient, () => gitClient.defaultBranchName());
  return { forge, git };
}
