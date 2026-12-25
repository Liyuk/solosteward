/** Production git client: issue worktrees live under the project state directory. */
import { execFile as execFileCb } from 'node:child_process';
import { mkdir, readdir, realpath, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';

const execFile = promisify(execFileCb);
const BUF = 16 * 1024 * 1024;

export type GitGitHubOptions = {
  workspace: string;
  env?: NodeJS.ProcessEnv;
  worktreesRoot?: string;
};

/** Force-push is allowed only for a lane branch, and never for the default branch. */
export function assertLanePush(branch: string, base: string): void {
  if (typeof branch !== 'string' || typeof base !== 'string') {
    throw new TypeError(`branch and base must be strings (${describe(branch)}, ${describe(base)})`);
  }
  if (!branch || branch === base) throw new Error('refusing to push the default branch');
  if (!/^(?:ss|rt)\/\d+$/.test(branch)) throw new Error('refusing to force-push a branch that is not ss/<issue> or rt/<issue>');
}

const FORTY_HEX = /^[0-9a-f]{40}$/i;
/** Ends option parsing. A bare `--` is git's pathspec separator and is not a revision. */
const END_OF_OPTIONS = '--end-of-options';
const UNSAFE_REF_CHARS = /[\s\u0000-\u001f\u007f-\u009f]/;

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
    return Object.prototype.toString.call(value);
  } catch {
    return 'unknown';
  }
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  try {
    const proto = Object.getPrototypeOf(value);
    return proto === Object.prototype || proto === null;
  } catch {
    return false;
  }
}

/** `process.env` is object-like but not a plain object. Arrays and collections are not env maps. */
function isEnvRecord(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  if (ArrayBuffer.isView(value)) return false;
  if (
    value instanceof Map
    || value instanceof Set
    || value instanceof WeakMap
    || value instanceof WeakSet
    || value instanceof Date
    || value instanceof RegExp
  ) return false;
  return true;
}

function readOption(record: Record<string, unknown>, key: string): unknown {
  try {
    if (!Object.hasOwn(record, key)) return undefined;
    return record[key];
  } catch (err) {
    throw new TypeError(`opts.${key} is malformed (${describe(err)})`);
  }
}

function assertPathString(value: unknown, label: string): string {
  if (typeof value !== 'string' || value.trim() === '' || value.includes('\0')) {
    throw new TypeError(`${label} must be a non-blank string without NUL bytes (${describe(value)})`);
  }
  return value;
}

function assertWorktreePath(value: unknown): string {
  return assertPathString(value, 'worktree');
}

function assertCommitMessage(value: unknown): string {
  if (typeof value !== 'string' || value.trim() === '' || value.includes('\0')) {
    throw new TypeError(`message must be a non-blank string without NUL bytes (${describe(value)})`);
  }
  return value;
}

/** Branch names passed to git must not be options or contain whitespace/control/NUL. */
function assertRefName(value: unknown, label: string): string {
  if (typeof value !== 'string') {
    throw new TypeError(`${label} must be a string (${describe(value)})`);
  }
  if (value.trim() === '') {
    throw new TypeError(`${label} must be a non-blank string`);
  }
  if (value.startsWith('-') || UNSAFE_REF_CHARS.test(value)) {
    throw new TypeError(`${label} must not start with a dash or contain whitespace, control, or NUL characters`);
  }
  return value;
}

/** Missing or empty branch means "do not delete a branch". Other non-strings are rejected. */
function assertOptionalBranch(branch: unknown): string | undefined {
  if (branch == null || branch === '') return undefined;
  if (typeof branch !== 'string') {
    throw new TypeError(`branch must be a string (${describe(branch)})`);
  }
  return branch;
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
  // Keep the caller's object so later string updates (test shims, PATH) stay visible.
  return value as NodeJS.ProcessEnv;
}

function normalizeGitOptions(raw: unknown): GitGitHubOptions {
  if (!isPlainRecord(raw)) {
    throw new TypeError(`opts must be a plain object (${describe(raw)})`);
  }
  const workspace = assertPathString(readOption(raw, 'workspace'), 'workspace');
  const worktreesRootValue = readOption(raw, 'worktreesRoot');
  const worktreesRoot = worktreesRootValue === undefined
    ? undefined
    : assertPathString(worktreesRootValue, 'worktreesRoot');
  const envValue = readOption(raw, 'env');
  const env = envValue === undefined ? undefined : assertEnv(envValue);
  return {
    workspace,
    ...(worktreesRoot !== undefined ? { worktreesRoot } : {}),
    ...(env !== undefined ? { env } : {}),
  };
}

function assertActiveIssues(value: unknown): Set<number> {
  if (!(value instanceof Set)) {
    throw new TypeError(`activeIssues must be a Set (${describe(value)})`);
  }
  try {
    value.has(Number.NaN);
  } catch (err) {
    throw new TypeError(`activeIssues is malformed (${describe(err)})`);
  }
  return value;
}

function activeHas(activeIssues: Set<number>, issue: number): boolean {
  try {
    return activeIssues.has(issue);
  } catch (err) {
    throw new TypeError(`activeIssues is malformed (${describe(err)})`);
  }
}

/** Directory names that are not canonical safe positive integers are never issue ids. */
function issueIdFromDir(name: string): number | undefined {
  if (typeof name !== 'string' || !/^[1-9]\d*$/.test(name)) return undefined;
  const issue = Number(name);
  if (!Number.isSafeInteger(issue) || issue <= 0 || String(issue) !== name) return undefined;
  return issue;
}

function assertFortyHex(value: unknown, label: string): string {
  if (typeof value !== 'string' || !FORTY_HEX.test(value)) {
    throw new TypeError(`${label} must be a 40-hex SHA`);
  }
  return value;
}

function restoreRevision(head: string | null | undefined): string {
  if (head == null) return 'HEAD';
  if (typeof head !== 'string') throw new TypeError('head must be a 40-hex SHA');
  if (head.trim() === '') return 'HEAD';
  return assertFortyHex(head, 'head');
}

function assertBaseRef(baseRef: unknown): string {
  if (
    typeof baseRef !== 'string'
    || baseRef.trim() === ''
    || baseRef.startsWith('-')
    || UNSAFE_REF_CHARS.test(baseRef)
  ) {
    throw new TypeError('baseRef must be a non-blank revision without a leading dash or whitespace/control characters');
  }
  return baseRef;
}

function parseRevListCount(stdout: string): number {
  const count = stdout.trim();
  if (!/^\d+$/.test(count)) {
    throw new Error(`rev-list count is not a non-negative integer: ${JSON.stringify(count)}`);
  }
  return Number(count);
}

async function git(args: string[], opts: GitGitHubOptions, cwd?: string): Promise<string> {
  const { stdout } = await execFile('git', args, {
    cwd: cwd ?? opts.workspace,
    env: opts.env ?? process.env,
    maxBuffer: BUF,
  });
  return stdout;
}

function assertIssueId(issue: unknown): asserts issue is number {
  if (typeof issue !== 'number' || !Number.isSafeInteger(issue) || issue <= 0) {
    throw new TypeError(`invalid issue id: ${describe(issue)}`);
  }
}

async function defaultBranch(opts: GitGitHubOptions): Promise<string> {
  const ref = (await git(['symbolic-ref', 'refs/remotes/origin/HEAD'], opts)).trim();
  const prefix = 'refs/remotes/origin/';
  if (!ref.startsWith(prefix)) throw new Error('cannot resolve default branch');
  const name = ref.slice(prefix.length);
  if (!name) throw new Error('cannot resolve default branch');
  return name;
}

async function listWorktreePaths(opts: GitGitHubOptions): Promise<Set<string>> {
  const out = await git(['worktree', 'list', '--porcelain'], opts);
  const paths = new Set<string>();
  for (const line of out.split(/\r?\n/)) {
    if (line.startsWith('worktree ')) paths.add(line.slice(9).trim());
  }
  return paths;
}

async function branchExists(opts: GitGitHubOptions, branch: string): Promise<boolean> {
  try {
    await git(['show-ref', '--verify', '--quiet', `refs/heads/${branch}`], opts);
    return true;
  } catch {
    return false;
  }
}

async function hasWorktree(opts: GitGitHubOptions, path: string): Promise<boolean> {
  const paths = await listWorktreePaths(opts);
  if (paths.has(path)) return true;
  let wanted = path;
  try {
    wanted = await realpath(path);
  } catch {
    return false;
  }
  for (const entry of paths) {
    if (entry === wanted) return true;
    try {
      if (await realpath(entry) === wanted) return true;
    } catch {
      // A listed worktree can disappear between the list and the stat.
    }
  }
  return false;
}

async function remoteBranchExists(opts: GitGitHubOptions, branch: string): Promise<boolean> {
  try {
    await git(['show-ref', '--verify', '--quiet', `refs/remotes/origin/${branch}`], opts);
    return true;
  } catch {
    return false;
  }
}

function isLaneBranch(branch: unknown, base: unknown): branch is string {
  if (typeof branch !== 'string' || typeof base !== 'string') return false;
  if (branch.length === 0 || branch === base) return false;
  return /^(?:ss|rt)\/\d+$/.test(branch);
}

async function isBranchMerged(opts: GitGitHubOptions, branch: string, targetRef: string): Promise<boolean> {
  try {
    await git(['merge-base', '--is-ancestor', `refs/heads/${branch}`, targetRef], opts);
    return true;
  } catch {
    return false;
  }
}

async function worktreeBranch(opts: GitGitHubOptions, worktree: string): Promise<string | null> {
  try {
    const out = await git(['-C', worktree, 'symbolic-ref', '--short', 'HEAD'], opts);
    const branch = out.trim();
    return branch || null;
  } catch {
    return null;
  }
}

export async function createGitClient(opts: GitGitHubOptions) {
  const options = normalizeGitOptions(opts);
  const stateDir = join(options.workspace, '.roundtable', 'state');
  const worktreesRoot = options.worktreesRoot ?? join(stateDir, 'worktrees');
  await mkdir(worktreesRoot, { recursive: true });

  return {
    async ensureWorktree(issue: number, branch: string) {
      assertIssueId(issue);
      const name = assertRefName(branch, 'branch');
      const path = join(worktreesRoot, String(issue));
      if (await hasWorktree(options, path)) return path;
      const base = await defaultBranch(options);
      const remote = `origin/${name}`;
      if (await remoteBranchExists(options, name)) {
        await git(['worktree', 'add', '--no-track', '-B', name, path, remote], options);
      } else if (await branchExists(options, name)) {
        await git(['worktree', 'add', '-B', name, path, name], options);
      } else {
        await git(['fetch', 'origin', base], options);
        await git(['worktree', 'add', '--no-track', '-b', name, path, `origin/${base}`], options);
      }
      return path;
    },

    async pushBranch(branch: string, worktree: string) {
      const cwd = assertWorktreePath(worktree);
      if (typeof branch !== 'string') {
        throw new Error('refusing to push an empty branch name');
      }
      const name = branch.trim();
      if (!name) throw new Error('refusing to push an empty branch name');
      if (name.startsWith('-') || UNSAFE_REF_CHARS.test(name)) {
        throw new Error('refusing to push a branch name with a leading dash or whitespace/control characters');
      }
      const base = await defaultBranch(options);
      if (name === base) throw new Error('refusing to push the default branch');
      await execFile('git', ['-C', cwd, 'push', 'origin', `HEAD:refs/heads/${name}`], {
        cwd: options.workspace,
        env: options.env ?? process.env,
        maxBuffer: BUF,
      });
    },

    async checkoutHead(worktree: string, head: string) {
      const cwd = assertWorktreePath(worktree);
      const sha = assertFortyHex(head, 'head');
      await git(['-C', cwd, 'checkout', '--detach', END_OF_OPTIONS, sha], options);
    },

    async resetToDefaultHead(issue: number, branch: string) {
      assertIssueId(issue);
      const name = assertRefName(branch, 'branch');
      const path = join(worktreesRoot, String(issue));
      const base = await defaultBranch(options);
      assertLanePush(name, base);
      await git(['fetch', 'origin', base], options);
      if (!(await hasWorktree(options, path))) {
        await git(['worktree', 'add', '--no-track', '-B', name, path, `origin/${base}`], options);
      }
      let remoteHasBranch = false;
      try {
        await git(['fetch', 'origin', name], options);
        remoteHasBranch = true;
      } catch {
        remoteHasBranch = false;
      }
      await git(['-C', path, 'checkout', '--no-track', '-B', name, `origin/${base}`], options);
      if (remoteHasBranch) {
        await git(
          ['-C', path, 'push', '--force-with-lease', 'origin', `HEAD:refs/heads/${name}`],
          options,
        );
      }
      return path;
    },

    async pushLaneBranch(branch: string, worktree: string) {
      const cwd = assertWorktreePath(worktree);
      if (typeof branch !== 'string') {
        throw new TypeError(`branch must be a string (${describe(branch)})`);
      }
      const base = await defaultBranch(options);
      assertLanePush(branch, base);
      let remote = false;
      try {
        await git(['-C', cwd, 'rev-parse', '--verify', '--quiet', `refs/remotes/origin/${branch}`], options);
        remote = true;
      } catch {
        remote = false;
      }
      if (remote) {
        await git(['-C', cwd, 'push', '--force-with-lease', 'origin', `HEAD:refs/heads/${branch}`], options);
      } else {
        await git(['-C', cwd, 'push', 'origin', `HEAD:refs/heads/${branch}`], options);
      }
    },

    async updateFromDefault(worktree: string): Promise<{ status: 'clean' | 'conflict'; head: string }> {
      const cwd = assertWorktreePath(worktree);
      const base = await defaultBranch(options);
      await git(['-C', cwd, 'fetch', 'origin', base], options);
      try {
        await git(
          ['-c', 'user.email=solosteward@invalid', '-c', 'user.name=solosteward', '-C', cwd, 'merge', '--no-edit', `origin/${base}`],
          options,
        );
      } catch {
        try { await git(['-C', cwd, 'merge', '--abort'], options); } catch { /* no merge to abort */ }
        const head = (await git(['-C', cwd, 'rev-parse', 'HEAD'], options)).trim();
        return { status: 'conflict', head };
      }
      const head = (await git(['-C', cwd, 'rev-parse', 'HEAD'], options)).trim();
      return { status: 'clean', head };
    },

    async head(worktree: string) {
      const cwd = assertWorktreePath(worktree);
      return (await git(['-C', cwd, 'rev-parse', 'HEAD'], options)).trim();
    },

    async ahead(worktree: string, baseRef: string) {
      const cwd = assertWorktreePath(worktree);
      const ref = assertBaseRef(baseRef);
      const out = await git(['-C', cwd, 'rev-list', '--count', END_OF_OPTIONS, `${ref}..HEAD`], options);
      return parseRevListCount(out) > 0;
    },

    async changedFiles(worktree: string, baseRef: string) {
      const cwd = assertWorktreePath(worktree);
      const ref = assertBaseRef(baseRef);
      const out = await git(['-C', cwd, 'diff', '--name-only', END_OF_OPTIONS, `${ref}...HEAD`], options);
      return out.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
    },

    async commitAll(worktree: string, message: string) {
      const cwd = assertWorktreePath(worktree);
      const text = assertCommitMessage(message);
      await git(['-C', cwd, 'add', '-A'], options);
      const status = await git(['-C', cwd, 'status', '--porcelain'], options);
      if (status.trim()) {
        await git(
          ['-c', 'user.email=solosteward@invalid', '-c', 'user.name=solosteward', '-C', cwd, 'commit', '-m', text],
          options,
        );
      }
      return (await git(['-C', cwd, 'rev-parse', 'HEAD'], options)).trim();
    },

    async diffRange(worktree: string, baseRef: string) {
      const cwd = assertWorktreePath(worktree);
      const ref = assertBaseRef(baseRef);
      return git(['-C', cwd, 'diff', END_OF_OPTIONS, `${ref}...HEAD`], options);
    },

    async status(worktree: string): Promise<{ dirty: string[]; stat: string }> {
      const cwd = assertWorktreePath(worktree);
      const rawDirty = (await git(['-C', cwd, 'status', '--short'], options)).slice(0, 1500);
      const dirty = rawDirty.split(/\r?\n/).map((line) => line.trimEnd()).filter(Boolean);
      const stat = (await git(['-C', cwd, 'diff', '--stat'], options)).trimEnd().slice(0, 1500);
      return { dirty, stat };
    },

    async porcelainStatus(worktree: string): Promise<string[]> {
      const cwd = assertWorktreePath(worktree);
      const out = await git(['-C', cwd, 'status', '--porcelain'], options);
      return out.split(/\r?\n/).map((line) => line.trimEnd()).filter(Boolean);
    },

    async restoreClean(worktree: string, head?: string | null): Promise<void> {
      const cwd = assertWorktreePath(worktree);
      const rev = restoreRevision(head);
      await git(['-C', cwd, 'reset', '--hard', END_OF_OPTIONS, rev], options);
      await git(['-C', cwd, 'clean', '-fd'], options);
    },

    async defaultBranchName() {
      return defaultBranch(options);
    },

    async removeWorktree(issue: number, branch?: string): Promise<void> {
      assertIssueId(issue);
      const name = assertOptionalBranch(branch);
      const path = join(worktreesRoot, String(issue));
      if (await hasWorktree(options, path)) {
        try {
          await git(['worktree', 'remove', '--force', path], options);
        } catch {
          // Directory may already be gone on disk; rm + prune below will clean up.
        }
      }
      await rm(path, { recursive: true, force: true });
      await git(['worktree', 'prune'], options);
      if (name && isLaneBranch(name, await defaultBranch(options)) && await branchExists(options, name)) {
        await git(['branch', '-D', name], options);
      }
    },

    async pruneWorktrees(activeIssues: Set<number>): Promise<number> {
      const active = assertActiveIssues(activeIssues);
      let entries;
      try {
        entries = await readdir(worktreesRoot, { withFileTypes: true });
      } catch {
        return 0;
      }
      const base = await defaultBranch(options);
      const targetRef = `refs/remotes/origin/${base}`;
      try {
        await git(['fetch', 'origin', base], options);
      } catch {
        // Offline or transient fetch failure: fall back to existing origin/<base> ref if present.
      }
      try {
        await git(['rev-parse', '--verify', '--quiet', targetRef], options);
      } catch {
        return 0;
      }
      let removed = 0;
      for (const entry of entries) {
        if (!entry.isDirectory()) continue;
        const issue = issueIdFromDir(entry.name);
        if (issue === undefined || activeHas(active, issue)) continue;
        const path = join(worktreesRoot, entry.name);
        let branch = await worktreeBranch(options, path);
        if (!branch) {
          for (const candidate of [`ss/${issue}`, `rt/${issue}`]) {
            if (await branchExists(options, candidate)) {
              branch = candidate;
              break;
            }
          }
        }
        if (!isLaneBranch(branch, base)) continue;
        if (!(await isBranchMerged(options, branch, targetRef))) continue;
        try {
          await this.removeWorktree(issue, branch);
          removed += 1;
        } catch {
          // Best-effort sweep: continue pruning remaining orphaned worktrees.
        }
      }
      return removed;
    },
  };
}
