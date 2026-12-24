/** Production GitHub forge client via the host `gh` binary (parent env token only). */
import { execFile as execFileCb } from 'node:child_process';
import { mkdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';

import type {
  CompletionForge,
  ForgeCheckRun,
  ForgePullRequest,
} from './completion.ts';
import {
  defaultBranchPhase,
  parseRequirementNumber,
  pollMergeRequiredCheckNames,
  stripHtmlComments,
  type ForgeIssue,
} from './intake.ts';
import { loadSettings } from './pipeline.ts';

const execFile = promisify(execFileCb);
const BUF = 16 * 1024 * 1024;

export type ForgeGitHubOptions = {
  workspace: string;
  gh?: string;
  env?: NodeJS.ProcessEnv;
};

type RepoView = { owner: string; repo: string; defaultBranch: string };

type GhIssue = {
  number: number;
  body: string;
  labels: { name: string }[];
  state?: string;
};

type GhPr = {
  number: number;
  body: string;
  headRefName: string;
  headRefOid: string;
  isDraft: boolean;
  mergedAt: string | null;
  mergeCommit?: { oid: string } | null;
  mergeable?: string;
  mergeStateStatus?: string;
};

type RawCheckRun = {
  name: string;
  status: string;
  conclusion: string | null;
  id: number;
  started_at?: string;
  details_url?: string | null;
  html_url?: string | null;
  runner_name?: string | null;
  steps?: unknown[] | null;
  steps_count?: number | null;
};

const COMMIT_SHA = /^[0-9a-f]{40}$/i;

function fortyHex(value: unknown): string | null {
  return typeof value === 'string' && COMMIT_SHA.test(value) ? value : null;
}

function isPositiveInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

function parseRepoView(row: unknown): RepoView {
  if (!row || typeof row !== 'object') {
    throw new Error('GitHub repo view payload is not an object');
  }
  const nameWithOwner = (row as { nameWithOwner?: unknown }).nameWithOwner;
  const branchRef = (row as { defaultBranchRef?: unknown }).defaultBranchRef;
  const defaultBranch = branchRef && typeof branchRef === 'object'
    ? (branchRef as { name?: unknown }).name
    : undefined;
  if (typeof nameWithOwner !== 'string' || nameWithOwner.trim() === '') {
    throw new Error('GitHub repo view nameWithOwner is missing or blank');
  }
  if (!/^[^/\s]+\/[^/\s]+$/.test(nameWithOwner)) {
    throw new Error(`GitHub repo view nameWithOwner is not owner/repo: ${JSON.stringify(nameWithOwner)}`);
  }
  if (typeof defaultBranch !== 'string' || defaultBranch.trim() === '') {
    throw new Error('GitHub repo view defaultBranchRef.name is missing or blank');
  }
  const slash = nameWithOwner.indexOf('/');
  return {
    owner: nameWithOwner.slice(0, slash),
    repo: nameWithOwner.slice(slash + 1),
    defaultBranch,
  };
}

function ghErrText(err: unknown): string {
  if (!err || typeof err !== 'object') return String(err);
  const e = err as { stderr?: string | Buffer; stdout?: string | Buffer; message?: string };
  return [e.stderr, e.stdout, e.message]
    .filter((v) => v != null && String(v).length > 0)
    .map(String)
    .join('\n') || String(err);
}

function parseExistingPullNumber(errText: string): number | null {
  const match = errText.match(/\/pull\/(\d+)/);
  if (!match) return null;
  const num = Number(match[1]);
  return Number.isSafeInteger(num) && num > 0 ? num : null;
}

function isGhNotFound(err: unknown): boolean {
  return /HTTP 404|\b404\b|Not Found/i.test(ghErrText(err));
}

function encodeRepoPath(path: string): string {
  return path.split('/').filter(Boolean).map(encodeURIComponent).join('/');
}

function parseParentNumber(body: string): number | null {
  const match = body.match(/^Parent:\s*#(\d+)\s*$/im);
  if (!match) return null;
  const num = Number(match[1]);
  return Number.isSafeInteger(num) && num > 0 ? num : null;
}

function issueMatchesParent(body: string, requirement: number): boolean {
  const text = stripHtmlComments(body);
  return parseRequirementNumber(text) === requirement || parseParentNumber(text) === requirement;
}

function newerCheckRun(a: RawCheckRun, b: RawCheckRun): boolean {
  if (a.started_at && b.started_at) {
    const ta = Date.parse(a.started_at);
    const tb = Date.parse(b.started_at);
    if (Number.isFinite(ta) && Number.isFinite(tb) && ta !== tb) {
      return ta > tb;
    }
  }
  return a.id > b.id;
}

function parseActionsIds(run: Pick<RawCheckRun, 'id' | 'details_url' | 'html_url'>): {
  workflowRunId?: string;
  jobId: string;
} {
  const url = run.details_url ?? run.html_url ?? '';
  const workflowRunId = url.match(/\/actions\/runs\/(\d+)/)?.[1];
  const jobId = url.match(/\/job\/(\d+)/)?.[1] ?? String(run.id);
  return {
    ...(workflowRunId ? { workflowRunId } : {}),
    jobId,
  };
}

function dedupeCheckRuns(runs: readonly unknown[]): ForgeCheckRun[] {
  const byName = new Map<string, RawCheckRun>();
  for (const run of runs) {
    if (!run || typeof run !== 'object') continue;
    const raw = run as RawCheckRun;
    const prev = byName.get(raw.name);
    if (!prev || newerCheckRun(raw, prev)) byName.set(raw.name, run as RawCheckRun);
  }
  return [...byName.values()].map((r) => {
    const { workflowRunId, jobId } = parseActionsIds(r);
    const stepsCount = typeof r.steps_count === 'number'
      ? r.steps_count
      : Array.isArray(r.steps)
        ? r.steps.length
        : undefined;
    return {
      name: r.name,
      status: r.status as ForgeCheckRun['status'],
      conclusion: r.conclusion as ForgeCheckRun['conclusion'],
      runId: String(r.id),
      jobId,
      ...(workflowRunId ? { workflowRunId } : {}),
      ...(r.runner_name !== undefined ? { runnerName: r.runner_name } : {}),
      ...(stepsCount !== undefined ? { stepsCount } : {}),
    };
  });
}

async function run(
  cmd: string,
  args: string[],
  opts: ForgeGitHubOptions,
  cwd?: string,
): Promise<string> {
  const { stdout } = await execFile(cmd, args, {
    cwd: cwd ?? opts.workspace,
    env: opts.env ?? process.env,
    maxBuffer: BUF,
  });
  return stdout;
}

async function gh(args: string[], opts: ForgeGitHubOptions, cwd?: string): Promise<string> {
  return run(opts.gh ?? 'gh', args, opts, cwd);
}

async function ghJson<T>(args: string[], opts: ForgeGitHubOptions, cwd?: string): Promise<T> {
  return JSON.parse(await gh(args, opts, cwd)) as T;
}

function labelNames(labels: unknown): string[] {
  if (!Array.isArray(labels)) return [];
  const names: string[] = [];
  for (const label of labels) {
    if (!label || typeof label !== 'object') continue;
    const name = (label as { name?: unknown }).name;
    if (typeof name === 'string' && name.length > 0) names.push(name);
  }
  return names;
}

function mapIssue(raw: GhIssue): ForgeIssue {
  return { number: raw.number, body: raw.body, labels: labelNames(raw.labels) };
}

function assertIssueList(rows: unknown): unknown[] {
  if (!Array.isArray(rows)) throw new TypeError('GitHub issue list payload is not an array');
  return rows;
}

function isUsableIssue(row: unknown): row is GhIssue {
  if (row == null || typeof row !== 'object') return false;
  return isPositiveInt((row as { number?: unknown }).number);
}

function mapPr(raw: GhPr): ForgePullRequest {
  return {
    number: raw.number,
    headSha: raw.headRefOid,
    headRef: raw.headRefName,
    draft: raw.isDraft,
    merged: raw.mergedAt != null,
    body: raw.body,
    ...(raw.mergeable != null ? { mergeable: raw.mergeable } : {}),
    ...(raw.mergeStateStatus != null ? { mergeStateStatus: raw.mergeStateStatus } : {}),
  };
}

export async function createForgeClient(opts: ForgeGitHubOptions) {
  let repoView: RepoView | null = null;
  const repo = async (): Promise<RepoView> => {
    if (repoView) return repoView;
    const row = await ghJson<unknown>(
      ['repo', 'view', '--json', 'nameWithOwner,defaultBranchRef'],
      opts,
    );
    repoView = parseRepoView(row);
    return repoView;
  };

  const apiPath = async (tail: string) => {
    const r = await repo();
    return `repos/${r.owner}/${r.repo}/${tail}`;
  };

  const defaultOid = async (): Promise<string> => {
    const r = await repo();
    // REST git refs expose object.sha. object.oid is the GraphQL name; accept it only as a fallback.
    const ref = await ghJson<{ object?: { sha?: unknown; oid?: unknown } }>(
      ['api', `repos/${r.owner}/${r.repo}/git/ref/heads/${encodeRepoPath(r.defaultBranch)}`, '--method', 'GET'],
      opts,
    );
    const sha = fortyHex(ref.object?.sha) ?? fortyHex(ref.object?.oid);
    if (!sha) {
      throw new Error(`default branch ${r.defaultBranch} ref has no 40-hex object.sha or object.oid`);
    }
    return sha;
  };

  const headQualifier = async (branch: string) => {
    const r = await repo();
    return `${r.owner}:${branch}`;
  };

  const remoteBranchExists = async (branch: string): Promise<boolean> => {
    try {
      await run('git', ['-C', opts.workspace, 'show-ref', '--verify', '--quiet', `refs/remotes/origin/${branch}`], opts);
      return true;
    } catch {
      return false;
    }
  };

  const fetchAllCheckRuns = async (headSha: string): Promise<RawCheckRun[]> => {
    const runs: RawCheckRun[] = [];
    const base = await apiPath(`commits/${encodeURIComponent(headSha)}/check-runs`);
    const pageCap = 20;
    for (let page = 1; page <= pageCap; page += 1) {
      const path = `${base}?per_page=100&page=${page}`;
      const raw = await ghJson<unknown>(['api', path, '--method', 'GET'], opts);
      const pageRuns = raw && typeof raw === 'object' && Array.isArray((raw as { check_runs?: unknown }).check_runs)
        ? (raw as { check_runs: RawCheckRun[] }).check_runs
        : [];
      runs.push(...pageRuns);
      if (pageRuns.length < 100) break;
    }
    return runs;
  };

  const searchIssues = async (search: string): Promise<unknown[]> => {
    const rows = await ghJson<unknown>(
      ['issue', 'list', '--state', 'all', '--search', search, '--json', 'number,body,state', '--limit', '1000'],
      opts,
    );
    return Array.isArray(rows) ? rows : [];
  };

  const findPullByHead = async (head: string): Promise<{ number: number; headSha: string } | null> => {
    const rows = await ghJson<unknown>(
      ['pr', 'list', '--head', head, '--state', 'all', '--json', 'number,headRefOid', '--limit', '1'],
      opts,
    );
    if (!Array.isArray(rows)) return null;
    for (const hit of rows) {
      if (!hit || typeof hit !== 'object') continue;
      const number = (hit as { number?: unknown }).number;
      const headSha = fortyHex((hit as { headRefOid?: unknown }).headRefOid);
      if (!isPositiveInt(number) || !headSha) continue;
      return { number, headSha };
    }
    return null;
  };

  const findPullRequestForBranch = async (branch: string): Promise<{ number: number; headSha: string } | null> => {
    if (typeof branch !== 'string' || branch.trim() === '') return null;
    const bare = await findPullByHead(branch);
    if (bare) return bare;
    const head = await headQualifier(branch);
    if (head === branch) return null;
    return findPullByHead(head);
  };

  return {
    async listOpenIssues() {
      const rows = assertIssueList(await ghJson<unknown>(
        ['issue', 'list', '--state', 'open', '--json', 'number,body,labels', '--limit', '200'],
        opts,
      ));
      return rows.filter(isUsableIssue).map(mapIssue);
    },

    async getIssue(number: number) {
      try {
        const row = await ghJson<GhIssue>(['issue', 'view', String(number), '--json', 'number,body,labels,state'], opts);
        return mapIssue(row);
      } catch {
        return null;
      }
    },

    async addComment(number: number, body: string) {
      await gh(['issue', 'comment', String(number), '--body', body], opts);
    },

    async updateIssueBody(number: number, body: string) {
      await gh(['issue', 'edit', String(number), '--body', body], opts);
    },

    findPullRequestForBranch,

    async createPullRequest(input: { branch: string; title: string; body: string }) {
      let url: string;
      try {
        url = await gh(
          ['pr', 'create', '--head', input.branch, '--title', input.title, '--body', input.body],
          opts,
        );
      } catch (err) {
        const text = ghErrText(err);
        if (/already exists/i.test(text)) {
          const parsed = parseExistingPullNumber(text);
          if (parsed != null) return { number: parsed };
          const existing = await findPullRequestForBranch(input.branch);
          if (existing) return { number: existing.number };
        }
        throw err;
      }
      const num = Number((url.match(/\/(\d+)\s*$/) ?? [])[1]);
      if (!Number.isSafeInteger(num) || num <= 0) throw new Error('pull request create did not return a number');
      return { number: num };
    },

    async getPullRequest(number: number) {
      try {
        const row = await ghJson<GhPr>(
          ['pr', 'view', String(number), '--json', 'number,body,headRefName,headRefOid,isDraft,mergedAt,mergeable,mergeStateStatus'],
          opts,
        );
        return mapPr(row);
      } catch {
        return null;
      }
    },

    async getPullRequestDiff(number: number) {
      return gh(['pr', 'diff', String(number)], opts);
    },

    async listPullRequestFiles(number: number) {
      const row = await ghJson<unknown>(
        ['pr', 'view', String(number), '--json', 'files'],
        opts,
      );
      const files = row && typeof row === 'object' ? (row as { files?: unknown }).files : undefined;
      if (!Array.isArray(files)) return [];
      const paths: string[] = [];
      for (const file of files) {
        const path = file && typeof file === 'object' ? (file as { path?: unknown }).path : undefined;
        if (typeof path === 'string' && path.length > 0) paths.push(path);
      }
      return paths;
    },

    async listCheckRuns(headSha: string) {
      const deduped = dedupeCheckRuns(await fetchAllCheckRuns(headSha));
      for (const run of deduped) {
        if (
          run.status === 'completed'
          && (run.conclusion === 'cancelled' || run.conclusion === 'failure')
          && run.runnerName === undefined
          && run.stepsCount === undefined
          && run.jobId
          && /^\d+$/.test(run.jobId)
        ) {
          try {
            const job = await ghJson<{
              run_id?: number;
              runner_name?: string | null;
              steps?: unknown[] | null;
            }>(['api', await apiPath(`actions/jobs/${run.jobId}`), '--method', 'GET'], opts);
            if (job.run_id != null && !run.workflowRunId) run.workflowRunId = String(job.run_id);
            if (job.runner_name !== undefined) run.runnerName = job.runner_name;
            if (Array.isArray(job.steps)) run.stepsCount = job.steps.length;
          } catch {
            // Non-Actions check run or unavailable job metadata; leave fields undefined.
          }
        }
      }
      return deduped;
    },

    async defaultBranchHead() {
      return defaultOid();
    },

    async listDefaultBranchCheckRuns() {
      return this.listCheckRuns(await defaultOid());
    },

    async isDefaultBranchGreen() {
      const settings = await loadSettings(opts.workspace);
      const required = pollMergeRequiredCheckNames(settings);
      const checks = await this.listDefaultBranchCheckRuns();
      const phase = defaultBranchPhase(checks, required);
      if (phase === 'green') return true;
      if (phase === 'red') return false;
      try {
        const sha = await defaultOid();
        const path = await apiPath(`commits/${sha}/status`);
        const row = await ghJson<{ state: string }>(['api', path, '--method', 'GET'], opts);
        return row.state === 'success';
      } catch {
        return false;
      }
    },

    async isPullRequestMerged(number: number) {
      const pr = await this.getPullRequest(number);
      return pr?.merged ?? false;
    },

    async squashMerge(number: number, expectedHead: string) {
      await gh(['pr', 'merge', String(number), '--squash', '--match-head-commit', expectedHead], opts);
    },

    async fileExistsOnDefaultBranch(path: string) {
      const encoded = encodeRepoPath(path);
      if (!encoded) return false;
      const r = await repo();
      const url = `repos/${r.owner}/${r.repo}/contents/${encoded}?ref=${encodeURIComponent(r.defaultBranch)}`;
      try {
        await gh(['api', url, '--method', 'GET'], opts);
        return true;
      } catch (err) {
        if (isGhNotFound(err)) return false;
        throw err;
      }
    },

    async defaultBranchContains(commit: string) {
      const commitSha = fortyHex(commit);
      if (!commitSha) return false;
      const sha = await defaultOid();
      const path = await apiPath(`compare/${sha}...${commitSha}`);
      const row = await ghJson<unknown>(['api', path, '--method', 'GET'], opts);
      if (!row || typeof row !== 'object') return false;
      const status = (row as { status?: unknown }).status;
      if (typeof status !== 'string') return false;
      return status === 'identical' || status === 'behind';
    },

    async getSquashCommitSha(pull: number, _head: string) {
      const row = await ghJson<unknown>(
        ['pr', 'view', String(pull), '--json', 'mergeCommit'],
        opts,
      );
      if (!row || typeof row !== 'object') return null;
      return fortyHex((row as { mergeCommit?: { oid?: unknown } | null }).mergeCommit?.oid);
    },

    async prepareRevertBranch(mergeSha: string) {
      if (!fortyHex(mergeSha)) {
        throw new TypeError(`prepareRevertBranch: mergeSha must be a 40-hex commit SHA, got ${String(mergeSha)}`);
      }
      const r = await repo();
      const branch = `ss/revert-${mergeSha.slice(0, 7)}`;
      await run('git', ['-C', opts.workspace, 'fetch', 'origin'], opts);
      if (await remoteBranchExists(branch)) {
        const headSha = (await run('git', ['-C', opts.workspace, 'rev-parse', `refs/remotes/origin/${branch}`], opts)).trim();
        return { branch, headSha };
      }
      const stateDir = join(opts.workspace, '.roundtable', 'state');
      const prepRoot = join(stateDir, 'revert-prep');
      await mkdir(prepRoot, { recursive: true });
      const prepDir = join(prepRoot, branch.replace(/\//g, '_'));
      try {
        await run('git', ['-C', opts.workspace, 'worktree', 'remove', '--force', prepDir], opts);
      } catch {
        // Ignore if not a registered worktree.
      }
      await rm(prepDir, { recursive: true, force: true });
      await run('git', ['-C', opts.workspace, 'worktree', 'add', '-B', branch, prepDir, `origin/${r.defaultBranch}`], opts);
      try {
        const gitUser = ['-c', 'user.email=solosteward@invalid', '-c', 'user.name=solosteward'];
        await run('git', [...gitUser, '-C', prepDir, 'revert', '--no-edit', mergeSha], opts);
        const headSha = (await run('git', ['-C', prepDir, 'rev-parse', 'HEAD'], opts)).trim();
        await run('git', [...gitUser, '-C', prepDir, 'push', 'origin', `HEAD:refs/heads/${branch}`], opts);
        return { branch, headSha };
      } finally {
        try {
          await run('git', ['-C', opts.workspace, 'worktree', 'remove', '--force', prepDir], opts);
        } catch {
          await rm(prepDir, { recursive: true, force: true });
        }
      }
    },

    async rerunWorkflowRun(runId: string) {
      await gh(['run', 'rerun', runId], opts);
    },

    async getFailedCheckLog(runId: string) {
      if (!/^\d+$/.test(runId)) return '';
      const run = await ghJson<unknown>(['api', await apiPath(`check-runs/${runId}`), '--method', 'GET'], opts);
      if (!run || typeof run !== 'object') return '';
      const checkRun = run as {
        details_url?: string;
        output?: { title?: string | null; summary?: string | null; text?: string | null };
      };
      const jobId = String(checkRun.details_url ?? '').match(/\/job\/(\d+)/)?.[1];
      if (jobId) {
        try {
          return await gh(['api', await apiPath(`actions/jobs/${jobId}/logs`), '--method', 'GET'], opts);
        } catch {
          // Fall through to annotations and the check-run output.
        }
      }
      try {
        const notes = await ghJson<Array<{ message?: string }>>(
          ['api', await apiPath(`check-runs/${runId}/annotations`), '--method', 'GET'],
          opts,
        );
        const text = notes.map((note) => note.message ?? '').filter(Boolean).join('\n');
        if (text) return text;
      } catch {
        // The output fields are the last excerpt source.
      }
      return [checkRun.output?.title, checkRun.output?.summary, checkRun.output?.text].filter(Boolean).join('\n');
    },

    async listChildIssues(requirement: number) {
      const queries = [
        `"Requirement: #${requirement}" in:body`,
        `"Parent: #${requirement}" in:body`,
      ];
      const byNumber = new Map<number, { number: number; open: boolean }>();
      for (const search of queries) {
        const rows = await searchIssues(search);
        for (const row of rows) {
          if (!row || typeof row !== 'object') continue;
          const body = (row as { body?: unknown }).body;
          const number = (row as { number?: unknown }).number;
          if (typeof body !== 'string' || !isPositiveInt(number)) continue;
          if (!issueMatchesParent(body, requirement)) continue;
          byNumber.set(number, { number, open: (row as { state?: unknown }).state === 'OPEN' });
        }
      }
      return [...byNumber.values()];
    },

    async closeIssue(number: number) {
      await gh(['issue', 'close', String(number)], opts);
    },

    async createIssue(input: { title: string; body: string; labels: readonly string[] }) {
      const args = ['issue', 'create', '--title', input.title, '--body', input.body];
      for (const label of input.labels) args.push('--label', label);
      const url = await gh(args, opts);
      const num = Number((url.match(/\/(\d+)\s*$/) ?? [])[1]);
      if (!Number.isSafeInteger(num) || num <= 0) throw new Error('issue create did not return a number');
      return { number: num };
    },

    async addLabels(number: number, labels: readonly string[]) {
      if (!labels.length) return;
      const args = ['issue', 'edit', String(number)];
      for (const label of labels) args.push('--add-label', label);
      await gh(args, opts);
    },

    async removeLabels(number: number, labels: readonly string[]) {
      if (!labels.length) return;
      const args = ['issue', 'edit', String(number)];
      for (const label of labels) args.push('--remove-label', label);
      await gh(args, opts);
    },

    async listIssueCards() {
      const rows = assertIssueList(await ghJson<unknown>(
        ['issue', 'list', '--state', 'open', '--json', 'number,title,body,labels,createdAt,state', '--limit', '200'],
        opts,
      ));
      return rows.filter(isUsableIssue).map((row) => {
        const card = row as GhIssue & { title?: string; createdAt?: string; state?: string };
        return {
          number: card.number,
          title: card.title ?? '',
          body: card.body ?? '',
          labels: labelNames(card.labels),
          state: card.state?.toLowerCase() === 'closed' ? 'closed' as const : 'open' as const,
          createdAt: card.createdAt ?? '',
        };
      });
    },

    async listComments(number: number) {
      const row = await ghJson<unknown>(
        ['issue', 'view', String(number), '--json', 'comments'],
        opts,
      );
      const comments = row && typeof row === 'object' && Array.isArray((row as { comments?: unknown }).comments)
        ? (row as { comments: Array<{ body?: string; createdAt?: string }> }).comments
        : [];
      return comments.map((comment) => ({
        body: comment?.body ?? '',
        createdAt: comment?.createdAt ?? '',
      }));
    },

    async squashMergeEmpty(number: number) {
      await gh(['pr', 'merge', String(number), '--squash', '--body', ''], opts);
    },
  };
}