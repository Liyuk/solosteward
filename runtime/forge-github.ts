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
const RUN_ID = /^\d+$/;

/** Format untrusted values, including Symbol and null-prototype objects, without throwing. */
function describe(value: unknown): string {
  try {
    if (typeof value === 'string') return value;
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

function isDataObject(value: unknown): value is object {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (!isDataObject(value)) return false;
  try {
    const proto = Object.getPrototypeOf(value);
    return proto === Object.prototype || proto === null;
  } catch {
    return false;
  }
}

/** `process.env` is object-like but not a plain object. Arrays and collections are not env maps. */
function isEnvRecord(value: unknown): value is NodeJS.ProcessEnv {
  if (!isDataObject(value)) return false;
  if (ArrayBuffer.isView(value)) return false;
  if (
    value instanceof Map
    || value instanceof Set
    || value instanceof WeakMap
    || value instanceof WeakSet
    || value instanceof Date
    || value instanceof RegExp
  ) return false;
  try {
    const proto = Object.getPrototypeOf(value);
    return proto === Object.prototype || proto === null || proto === Object.getPrototypeOf(process.env);
  } catch {
    return false;
  }
}

function readOwn(record: object, key: string): unknown {
  try {
    if (!Object.hasOwn(record, key)) return undefined;
    return (record as Record<string, unknown>)[key];
  } catch {
    return undefined;
  }
}

function readOption(record: object, key: string): unknown {
  try {
    if (!Object.hasOwn(record, key)) return undefined;
    return (record as Record<string, unknown>)[key];
  } catch (err) {
    throw new TypeError(`opts.${key} is malformed (${describe(err)})`);
  }
}

function fortyHex(value: unknown): string | null {
  return typeof value === 'string' && COMMIT_SHA.test(value) ? value : null;
}

function isPositiveInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

function assertPositiveId(value: unknown, label: string): string {
  if (!isPositiveInt(value)) {
    throw new TypeError(`${label} must be a positive safe integer (${describe(value)})`);
  }
  return String(value);
}

function assertWorkspace(value: unknown): string {
  if (typeof value !== 'string' || value.trim() === '' || value.includes('\0')) {
    throw new TypeError(`workspace must be a non-blank string without NUL bytes (${describe(value)})`);
  }
  return value;
}

function assertGhBinary(value: unknown): string {
  if (typeof value !== 'string' || value.trim() === '' || value.includes('\0')) {
    throw new TypeError(`gh must be a non-blank string without NUL bytes (${describe(value)})`);
  }
  return value;
}

function assertEnv(value: unknown): NodeJS.ProcessEnv {
  if (!isEnvRecord(value)) {
    throw new TypeError(`env must be a plain object (${describe(value)})`);
  }
  let keys: string[];
  try {
    keys = Object.keys(value);
  } catch (err) {
    throw new TypeError(`env is malformed (${describe(err)})`);
  }
  for (const key of keys) {
    if (key.includes('\0')) throw new TypeError('env keys must not contain NUL bytes');
    let entry: unknown;
    try {
      entry = value[key];
    } catch (err) {
      throw new TypeError(`env is malformed (${describe(err)})`);
    }
    if (entry === undefined) continue;
    if (typeof entry !== 'string' || entry.includes('\0')) {
      throw new TypeError(`env.${key} must be a string without NUL bytes (${describe(entry)})`);
    }
  }
  return value;
}

function normalizeForgeOptions(raw: unknown): ForgeGitHubOptions {
  if (!isPlainRecord(raw)) {
    throw new TypeError(`opts must be a plain object (${describe(raw)})`);
  }
  const workspace = assertWorkspace(readOption(raw, 'workspace'));
  const ghValue = readOption(raw, 'gh');
  const gh = ghValue === undefined ? undefined : assertGhBinary(ghValue);
  const envValue = readOption(raw, 'env');
  const env = envValue === undefined ? undefined : assertEnv(envValue);
  return {
    workspace,
    ...(gh !== undefined ? { gh } : {}),
    ...(env !== undefined ? { env } : {}),
  };
}

/** CLI values that must not become flags, blank args, or NUL-bearing argv. */
function assertCliString(
  value: unknown,
  label: string,
  flags: { allowBlank?: boolean } = {},
): string {
  if (typeof value !== 'string') {
    throw new TypeError(`${label} must be a string (${describe(value)})`);
  }
  if (value.includes('\0')) {
    throw new TypeError(`${label} must not contain NUL bytes (${describe(value)})`);
  }
  if (!flags.allowBlank && value.trim() === '') {
    throw new TypeError(`${label} must be a non-blank string (${describe(value)})`);
  }
  if (value.startsWith('-')) {
    throw new TypeError(`${label} must not start with a dash (${describe(value)})`);
  }
  return value;
}

function assertBranchName(value: unknown, label = 'branch'): string {
  const name = assertCliString(value, label);
  if (/\s/.test(name)) {
    throw new TypeError(`${label} must not contain whitespace (${describe(value)})`);
  }
  return name;
}

function assertRunId(value: unknown): string {
  if (typeof value !== 'string' || !RUN_ID.test(value)) {
    throw new TypeError(`runId must be a numeric string (${describe(value)})`);
  }
  return value;
}

function assertLabels(value: unknown, label = 'labels'): string[] {
  if (!Array.isArray(value)) {
    throw new TypeError(`${label} must be an array of non-blank strings (${describe(value)})`);
  }
  return value.map((item, index) => assertCliString(item, `${label}[${index}]`));
}

function assertPlainInput(value: unknown, label: string): object {
  if (!isPlainRecord(value)) {
    throw new TypeError(`${label} must be a plain object (${describe(value)})`);
  }
  return value;
}

function stringField(record: object, key: string): string {
  const value = readOwn(record, key);
  return typeof value === 'string' ? value : '';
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

function chunkText(value: unknown): string {
  if (typeof value === 'string') return value;
  if (Buffer.isBuffer(value)) return value.toString('utf8');
  if (value instanceof Uint8Array) {
    try {
      return Buffer.from(value).toString('utf8');
    } catch {
      return '';
    }
  }
  return '';
}

function ghErrText(err: unknown): string {
  try {
    if (err == null || typeof err !== 'object') return describe(err);
    const text = [readOwn(err, 'stderr'), readOwn(err, 'stdout'), readOwn(err, 'message')]
      .map(chunkText)
      .filter((part) => part.length > 0)
      .join('\n');
    return text || describe(err);
  } catch {
    return 'unknown error';
  }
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

function startedAtMillis(run: object): number | null {
  const raw = readOwn(run, 'started_at');
  if (typeof raw !== 'string' || raw.length === 0) return null;
  const parsed = Date.parse(raw);
  return Number.isFinite(parsed) ? parsed : null;
}

function finiteId(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function positiveIdString(value: unknown): string | null {
  if (typeof value === 'number' && Number.isSafeInteger(value) && value > 0) return String(value);
  if (typeof value === 'string' && /^[1-9]\d*$/.test(value)) return value;
  return null;
}

function newerCheckRun(a: object, b: object): boolean {
  const ta = startedAtMillis(a);
  const tb = startedAtMillis(b);
  if (ta != null && tb != null && ta !== tb) return ta > tb;
  const ida = finiteId(readOwn(a, 'id'));
  const idb = finiteId(readOwn(b, 'id'));
  if (ida == null || idb == null) return ida != null && idb == null;
  return ida > idb;
}

function actionUrl(run: object): string {
  const details = readOwn(run, 'details_url');
  if (typeof details === 'string' && details.length > 0) return details;
  const html = readOwn(run, 'html_url');
  return typeof html === 'string' ? html : '';
}

function parseActionsIds(run: object): {
  workflowRunId?: string;
  jobId: string;
} {
  const url = actionUrl(run);
  const workflowRunId = url.match(/\/actions\/runs\/(\d+)/)?.[1];
  const jobId = url.match(/\/job\/(\d+)/)?.[1] ?? positiveIdString(readOwn(run, 'id')) ?? '';
  return {
    ...(workflowRunId ? { workflowRunId } : {}),
    jobId,
  };
}

function stepsCountOf(run: object): number | undefined {
  const count = readOwn(run, 'steps_count');
  if (typeof count === 'number' && Number.isFinite(count) && count >= 0) return count;
  const steps = readOwn(run, 'steps');
  return Array.isArray(steps) ? steps.length : undefined;
}

function runnerNameOf(run: object): string | null | undefined {
  try {
    if (!Object.hasOwn(run, 'runner_name')) return undefined;
  } catch {
    return undefined;
  }
  const value = readOwn(run, 'runner_name');
  if (value === null || typeof value === 'string') return value;
  return undefined;
}

function dedupeCheckRuns(runs: readonly unknown[]): ForgeCheckRun[] {
  const byName = new Map<string, object>();
  if (!Array.isArray(runs)) return [];
  for (const run of runs) {
    if (!isDataObject(run)) continue;
    const name = readOwn(run, 'name');
    if (typeof name !== 'string' || name.length === 0) continue;
    const prev = byName.get(name);
    if (!prev || newerCheckRun(run, prev)) byName.set(name, run);
  }
  return [...byName.entries()].map(([name, run]) => {
    const { workflowRunId, jobId } = parseActionsIds(run);
    const stepsCount = stepsCountOf(run);
    const runnerName = runnerNameOf(run);
    const status = readOwn(run, 'status');
    const conclusion = readOwn(run, 'conclusion');
    return {
      name,
      status: (typeof status === 'string' ? status : 'queued') as ForgeCheckRun['status'],
      conclusion: (typeof conclusion === 'string' || conclusion === null ? conclusion : null) as ForgeCheckRun['conclusion'],
      runId: positiveIdString(readOwn(run, 'id')) ?? '',
      jobId,
      ...(workflowRunId ? { workflowRunId } : {}),
      ...(runnerName !== undefined ? { runnerName } : {}),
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

function mapIssue(raw: object): ForgeIssue {
  const number = readOwn(raw, 'number');
  return {
    number: isPositiveInt(number) ? number : 0,
    body: stringField(raw, 'body'),
    labels: labelNames(readOwn(raw, 'labels')),
  };
}

function assertIssueList(rows: unknown): unknown[] {
  if (!Array.isArray(rows)) throw new TypeError('GitHub issue list payload is not an array');
  return rows;
}

function isUsableIssue(row: unknown): row is GhIssue {
  if (!isDataObject(row)) return false;
  return isPositiveInt(readOwn(row, 'number'));
}

function mapPr(raw: object): ForgePullRequest {
  const number = readOwn(raw, 'number');
  const mergeable = readOwn(raw, 'mergeable');
  const mergeStateStatus = readOwn(raw, 'mergeStateStatus');
  return {
    number: isPositiveInt(number) ? number : 0,
    headSha: stringField(raw, 'headRefOid'),
    headRef: stringField(raw, 'headRefName'),
    draft: readOwn(raw, 'isDraft') === true,
    merged: readOwn(raw, 'mergedAt') != null,
    body: stringField(raw, 'body'),
    ...(typeof mergeable === 'string' ? { mergeable } : {}),
    ...(typeof mergeStateStatus === 'string' ? { mergeStateStatus } : {}),
  };
}

export async function createForgeClient(rawOpts: ForgeGitHubOptions) {
  const opts = normalizeForgeOptions(rawOpts);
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
    const object = ref && typeof ref === 'object' ? (ref as { object?: unknown }).object : undefined;
    const sha = object && typeof object === 'object'
      ? fortyHex((object as { sha?: unknown }).sha) ?? fortyHex((object as { oid?: unknown }).oid)
      : null;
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
      const pageRuns = isDataObject(raw) && Array.isArray(readOwn(raw, 'check_runs'))
        ? readOwn(raw, 'check_runs') as RawCheckRun[]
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
      if (!isDataObject(hit)) continue;
      const number = readOwn(hit, 'number');
      const headSha = fortyHex(readOwn(hit, 'headRefOid'));
      if (!isPositiveInt(number) || !headSha) continue;
      return { number, headSha };
    }
    return null;
  };

  const findPullRequestForBranch = async (branch: string): Promise<{ number: number; headSha: string } | null> => {
    if (typeof branch !== 'string' || branch.trim() === '' || branch.includes('\0') || branch.startsWith('-')) return null;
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
      const id = assertPositiveId(number, 'issue');
      try {
        const row = await ghJson<unknown>(['issue', 'view', id, '--json', 'number,body,labels,state'], opts);
        if (!isUsableIssue(row)) return null;
        return mapIssue(row);
      } catch {
        return null;
      }
    },

    async addComment(number: number, body: string) {
      const id = assertPositiveId(number, 'issue');
      const text = assertCliString(body, 'body');
      await gh(['issue', 'comment', id, '--body', text], opts);
    },

    async updateIssueBody(number: number, body: string) {
      const id = assertPositiveId(number, 'issue');
      const text = assertCliString(body, 'body');
      await gh(['issue', 'edit', id, '--body', text], opts);
    },

    findPullRequestForBranch,

    async createPullRequest(input: { branch: string; title: string; body: string }) {
      const row = assertPlainInput(input, 'createPullRequest input');
      const branch = assertBranchName(readOption(row, 'branch'), 'branch');
      const title = assertCliString(readOption(row, 'title'), 'title');
      const body = assertCliString(readOption(row, 'body'), 'body');
      let url: string;
      try {
        url = await gh(
          ['pr', 'create', '--head', branch, '--title', title, '--body', body],
          opts,
        );
      } catch (err) {
        const text = ghErrText(err);
        if (/already exists/i.test(text)) {
          const parsed = parseExistingPullNumber(text);
          if (parsed != null) return { number: parsed };
          const existing = await findPullRequestForBranch(branch);
          if (existing) return { number: existing.number };
        }
        throw err;
      }
      const num = Number((url.match(/\/(\d+)\s*$/) ?? [])[1]);
      if (!Number.isSafeInteger(num) || num <= 0) throw new Error('pull request create did not return a number');
      return { number: num };
    },

    async getPullRequest(number: number) {
      const id = assertPositiveId(number, 'pull request');
      try {
        const row = await ghJson<unknown>(
          ['pr', 'view', id, '--json', 'number,body,headRefName,headRefOid,isDraft,mergedAt,mergeable,mergeStateStatus'],
          opts,
        );
        if (!isDataObject(row) || !isPositiveInt(readOwn(row, 'number'))) return null;
        return mapPr(row);
      } catch {
        return null;
      }
    },

    async getPullRequestDiff(number: number) {
      const id = assertPositiveId(number, 'pull request');
      return gh(['pr', 'diff', id], opts);
    },

    async listPullRequestFiles(number: number) {
      const id = assertPositiveId(number, 'pull request');
      const row = await ghJson<unknown>(
        ['pr', 'view', id, '--json', 'files'],
        opts,
      );
      const files = isDataObject(row) ? readOwn(row, 'files') : undefined;
      if (!Array.isArray(files)) return [];
      const paths: string[] = [];
      for (const file of files) {
        const path = isDataObject(file) ? readOwn(file, 'path') : undefined;
        if (typeof path === 'string' && path.length > 0 && !path.includes('\0')) paths.push(path);
      }
      return paths;
    },

    async listCheckRuns(headSha: string) {
      const sha = assertCliString(headSha, 'headSha');
      const deduped = dedupeCheckRuns(await fetchAllCheckRuns(sha));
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
            const job = await ghJson<unknown>(['api', await apiPath(`actions/jobs/${run.jobId}`), '--method', 'GET'], opts);
            if (!isDataObject(job)) continue;
            const workflowRunId = positiveIdString(readOwn(job, 'run_id'));
            if (workflowRunId && !run.workflowRunId) run.workflowRunId = workflowRunId;
            const runnerName = runnerNameOf(job);
            if (runnerName !== undefined) run.runnerName = runnerName;
            const steps = readOwn(job, 'steps');
            if (Array.isArray(steps)) run.stepsCount = steps.length;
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
      const id = assertPositiveId(number, 'pull request');
      const pr = await this.getPullRequest(Number(id));
      return pr?.merged ?? false;
    },

    async squashMerge(number: number, expectedHead: string) {
      const id = assertPositiveId(number, 'pull request');
      const head = assertCliString(expectedHead, 'expectedHead');
      await gh(['pr', 'merge', id, '--squash', '--match-head-commit', head], opts);
    },

    async fileExistsOnDefaultBranch(path: string) {
      if (typeof path !== 'string') {
        throw new TypeError(`path must be a string (${describe(path)})`);
      }
      if (path.includes('\0')) {
        throw new TypeError(`path must not contain NUL bytes (${describe(path)})`);
      }
      if (path.startsWith('-')) {
        throw new TypeError(`path must not start with a dash (${describe(path)})`);
      }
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
      const id = assertPositiveId(pull, 'pull request');
      const row = await ghJson<unknown>(
        ['pr', 'view', id, '--json', 'mergeCommit'],
        opts,
      );
      if (!isDataObject(row)) return null;
      const mergeCommit = readOwn(row, 'mergeCommit');
      if (!isDataObject(mergeCommit)) return null;
      return fortyHex(readOwn(mergeCommit, 'oid'));
    },

    async prepareRevertBranch(mergeSha: string) {
      if (!fortyHex(mergeSha)) {
        throw new TypeError(`prepareRevertBranch: mergeSha must be a 40-hex commit SHA, got ${describe(mergeSha)}`);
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
      const id = assertRunId(runId);
      await gh(['run', 'rerun', id], opts);
    },

    async getFailedCheckLog(runId: string) {
      const id = assertRunId(runId);
      const run = await ghJson<unknown>(['api', await apiPath(`check-runs/${id}`), '--method', 'GET'], opts);
      if (!isDataObject(run)) return '';
      const jobId = actionUrl(run).match(/\/job\/(\d+)/)?.[1];
      if (jobId) {
        try {
          return await gh(['api', await apiPath(`actions/jobs/${jobId}/logs`), '--method', 'GET'], opts);
        } catch {
          // Fall through to annotations and the check-run output.
        }
      }
      try {
        const notes = await ghJson<unknown>(
          ['api', await apiPath(`check-runs/${id}/annotations`), '--method', 'GET'],
          opts,
        );
        if (Array.isArray(notes)) {
          const text = notes.map((note) => (isDataObject(note) ? stringField(note, 'message') : '')).filter((line) => line.length > 0).join('\n');
          if (text) return text;
        }
      } catch {
        // The output fields are the last excerpt source.
      }
      const output = readOwn(run, 'output');
      if (!isDataObject(output)) return '';
      return ['title', 'summary', 'text'].map((key) => stringField(output, key)).filter((line) => line.length > 0).join('\n');
    },

    async listChildIssues(requirement: number) {
      const id = assertPositiveId(requirement, 'requirement');
      const requirementNumber = Number(id);
      const queries = [
        `"Requirement: #${id}" in:body`,
        `"Parent: #${id}" in:body`,
      ];
      const byNumber = new Map<number, { number: number; open: boolean }>();
      for (const search of queries) {
        const rows = await searchIssues(search);
        for (const row of rows) {
          if (!isDataObject(row)) continue;
          const body = readOwn(row, 'body');
          const number = readOwn(row, 'number');
          if (typeof body !== 'string' || !isPositiveInt(number)) continue;
          if (!issueMatchesParent(body, requirementNumber)) continue;
          byNumber.set(number, { number, open: readOwn(row, 'state') === 'OPEN' });
        }
      }
      return [...byNumber.values()];
    },

    async closeIssue(number: number) {
      const id = assertPositiveId(number, 'issue');
      await gh(['issue', 'close', id], opts);
    },

    async createIssue(input: { title: string; body: string; labels: readonly string[] }) {
      const row = assertPlainInput(input, 'createIssue input');
      const title = assertCliString(readOption(row, 'title'), 'title');
      const body = assertCliString(readOption(row, 'body'), 'body');
      const labels = assertLabels(readOption(row, 'labels'));
      const args = ['issue', 'create', '--title', title, '--body', body];
      for (const label of labels) args.push('--label', label);
      const url = await gh(args, opts);
      const num = Number((url.match(/\/(\d+)\s*$/) ?? [])[1]);
      if (!Number.isSafeInteger(num) || num <= 0) throw new Error('issue create did not return a number');
      return { number: num };
    },

    async addLabels(number: number, labels: readonly string[]) {
      const id = assertPositiveId(number, 'issue');
      const names = assertLabels(labels);
      if (!names.length) return;
      const args = ['issue', 'edit', id];
      for (const label of names) args.push('--add-label', label);
      await gh(args, opts);
    },

    async removeLabels(number: number, labels: readonly string[]) {
      const id = assertPositiveId(number, 'issue');
      const names = assertLabels(labels);
      if (!names.length) return;
      const args = ['issue', 'edit', id];
      for (const label of names) args.push('--remove-label', label);
      await gh(args, opts);
    },

    async listIssueCards() {
      const rows = assertIssueList(await ghJson<unknown>(
        ['issue', 'list', '--state', 'open', '--json', 'number,title,body,labels,createdAt,state', '--limit', '200'],
        opts,
      ));
      return rows.filter(isUsableIssue).map((row) => {
        const state = readOwn(row, 'state');
        return {
          number: row.number,
          title: stringField(row, 'title'),
          body: stringField(row, 'body'),
          labels: labelNames(readOwn(row, 'labels')),
          state: typeof state === 'string' && state.toLowerCase() === 'closed' ? 'closed' as const : 'open' as const,
          createdAt: stringField(row, 'createdAt'),
        };
      });
    },

    async listComments(number: number) {
      const id = assertPositiveId(number, 'issue');
      const row = await ghJson<unknown>(
        ['issue', 'view', id, '--json', 'comments'],
        opts,
      );
      const comments = isDataObject(row) && Array.isArray(readOwn(row, 'comments'))
        ? readOwn(row, 'comments') as unknown[]
        : [];
      return comments.map((comment) => ({
        body: isDataObject(comment) ? stringField(comment, 'body') : '',
        createdAt: isDataObject(comment) ? stringField(comment, 'createdAt') : '',
      }));
    },

    async squashMergeEmpty(number: number) {
      const id = assertPositiveId(number, 'pull request');
      await gh(['pr', 'merge', id, '--squash', '--body', ''], opts);
    },
  };
}