/** Production git client: issue worktrees live under the project state directory. */
import { execFile as execFileCb } from 'node:child_process';
import { mkdir, readdir, realpath, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';

import type { GitClient } from './intake.ts';

const execFile = promisify(execFileCb);
const BUF = 16 * 1024 * 1024;

export type GitGitHubOptions = {
  workspace: string;
  env?: NodeJS.ProcessEnv;
  worktreesRoot?: string;
};

/** Force-push is allowed only for a lane branch, and never for the default branch. */
export function assertLanePush(branch: string, base: string): void {
  if (!branch || branch === base) throw new Error('refusing to push the default branch');
  if (!/^(?:ss|rt)\/\d+$/.test(branch)) throw new Error('refusing to force-push a branch that is not ss/<issue> or rt/<issue>');
}

const FORTY_HEX = /^[0-9a-f]{40}$/i;
/** Ends option parsing. A bare `--` is git's pathspec separator and is not a revision. */
const END_OF_OPTIONS = '--end-of-options';
const UNSAFE_REF_CHARS = /[\s\u0000-\u001f\u007f-\u009f]/;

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

function assertIssueId(issue: number): void {
  if (!Number.isSafeInteger(issue) || issue <= 0) {
    throw new TypeError(`invalid issue id: ${String(issue)}`);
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

function isLaneBranch(branch: string, base: string): boolean {
  return Boolean(branch) && branch !== base && /^(?:ss|rt)\/\d+$/.test(branch);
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
  const stateDir = join(opts.workspace, '.roundtable', 'state');
  const worktreesRoot = opts.worktreesRoot ?? join(stateDir, 'worktrees');
  await mkdir(worktreesRoot, { recursive: true });

  return {
    async ensureWorktree(issue: number, branch: string) {
      assertIssueId(issue);
      const path = join(worktreesRoot, String(issue));
      if (await hasWorktree(opts, path)) return path;
      const base = await defaultBranch(opts);
      const remote = `origin/${branch}`;
      if (await remoteBranchExists(opts, branch)) {
        await git(['worktree', 'add', '--no-track', '-B', branch, path, remote], opts);
      } else if (await branchExists(opts, branch)) {
        await git(['worktree', 'add', '-B', branch, path, branch], opts);
      } else {
        await git(['fetch', 'origin', base], opts);
        await git(['worktree', 'add', '--no-track', '-b', branch, path, `origin/${base}`], opts);
      }
      return path;
    },

    async pushBranch(branch: string, worktree: string) {
      if (typeof branch !== 'string') {
        throw new Error('refusing to push an empty branch name');
      }
      const name = branch.trim();
      if (!name) throw new Error('refusing to push an empty branch name');
      if (name.startsWith('-') || UNSAFE_REF_CHARS.test(name)) {
        throw new Error('refusing to push a branch name with a leading dash or whitespace/control characters');
      }
      const base = await defaultBranch(opts);
      if (name === base) throw new Error('refusing to push the default branch');
      await execFile('git', ['-C', worktree, 'push', 'origin', `HEAD:refs/heads/${name}`], {
        cwd: opts.workspace,
        env: opts.env ?? process.env,
        maxBuffer: BUF,
      });
    },

    async checkoutHead(worktree: string, head: string) {
      const sha = assertFortyHex(head, 'head');
      await git(['-C', worktree, 'checkout', '--detach', END_OF_OPTIONS, sha], opts);
    },

    async resetToDefaultHead(issue: number, branch: string) {
      assertIssueId(issue);
      const path = join(worktreesRoot, String(issue));
      const base = await defaultBranch(opts);
      assertLanePush(branch, base);
      await git(['fetch', 'origin', base], opts);
      if (!(await hasWorktree(opts, path))) {
        await git(['worktree', 'add', '--no-track', '-B', branch, path, `origin/${base}`], opts);
      }
      let remoteHasBranch = false;
      try {
        await git(['fetch', 'origin', branch], opts);
        remoteHasBranch = true;
      } catch {
        remoteHasBranch = false;
      }
      await git(['-C', path, 'checkout', '--no-track', '-B', branch, `origin/${base}`], opts);
      if (remoteHasBranch) {
        await git(
          ['-C', path, 'push', '--force-with-lease', 'origin', `HEAD:refs/heads/${branch}`],
          opts,
        );
      }
      return path;
    },

    async pushLaneBranch(branch: string, worktree: string) {
      const base = await defaultBranch(opts);
      assertLanePush(branch, base);
      let remote = false;
      try {
        await git(['-C', worktree, 'rev-parse', '--verify', '--quiet', `refs/remotes/origin/${branch}`], opts);
        remote = true;
      } catch {
        remote = false;
      }
      if (remote) {
        await git(['-C', worktree, 'push', '--force-with-lease', 'origin', `HEAD:refs/heads/${branch}`], opts);
      } else {
        await git(['-C', worktree, 'push', 'origin', `HEAD:refs/heads/${branch}`], opts);
      }
    },

    async updateFromDefault(worktree: string): Promise<{ status: 'clean' | 'conflict'; head: string }> {
      const base = await defaultBranch(opts);
      await git(['-C', worktree, 'fetch', 'origin', base], opts);
      try {
        await git(
          ['-c', 'user.email=solosteward@invalid', '-c', 'user.name=solosteward', '-C', worktree, 'merge', '--no-edit', `origin/${base}`],
          opts,
        );
      } catch {
        try { await git(['-C', worktree, 'merge', '--abort'], opts); } catch { /* no merge to abort */ }
        const head = (await git(['-C', worktree, 'rev-parse', 'HEAD'], opts)).trim();
        return { status: 'conflict', head };
      }
      const head = (await git(['-C', worktree, 'rev-parse', 'HEAD'], opts)).trim();
      return { status: 'clean', head };
    },

    async head(worktree: string) {
      return (await git(['-C', worktree, 'rev-parse', 'HEAD'], opts)).trim();
    },

    async ahead(worktree: string, baseRef: string) {
      const ref = assertBaseRef(baseRef);
      const out = await git(['-C', worktree, 'rev-list', '--count', END_OF_OPTIONS, `${ref}..HEAD`], opts);
      return parseRevListCount(out) > 0;
    },

    async changedFiles(worktree: string, baseRef: string) {
      const ref = assertBaseRef(baseRef);
      const out = await git(['-C', worktree, 'diff', '--name-only', END_OF_OPTIONS, `${ref}...HEAD`], opts);
      return out.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
    },

    async commitAll(worktree: string, message: string) {
      await git(['-C', worktree, 'add', '-A'], opts);
      const status = await git(['-C', worktree, 'status', '--porcelain'], opts);
      if (status.trim()) {
        await git(
          ['-c', 'user.email=solosteward@invalid', '-c', 'user.name=solosteward', '-C', worktree, 'commit', '-m', message],
          opts,
        );
      }
      return (await git(['-C', worktree, 'rev-parse', 'HEAD'], opts)).trim();
    },

    async diffRange(worktree: string, baseRef: string) {
      const ref = assertBaseRef(baseRef);
      return git(['-C', worktree, 'diff', END_OF_OPTIONS, `${ref}...HEAD`], opts);
    },

    async status(worktree: string): Promise<{ dirty: string[]; stat: string }> {
      const rawDirty = (await git(['-C', worktree, 'status', '--short'], opts)).slice(0, 1500);
      const dirty = rawDirty.split(/\r?\n/).map((line) => line.trimEnd()).filter(Boolean);
      const stat = (await git(['-C', worktree, 'diff', '--stat'], opts)).trimEnd().slice(0, 1500);
      return { dirty, stat };
    },

    async porcelainStatus(worktree: string): Promise<string[]> {
      const out = await git(['-C', worktree, 'status', '--porcelain'], opts);
      return out.split(/\r?\n/).map((line) => line.trimEnd()).filter(Boolean);
    },

    async restoreClean(worktree: string, head?: string | null): Promise<void> {
      const rev = restoreRevision(head);
      await git(['-C', worktree, 'reset', '--hard', END_OF_OPTIONS, rev], opts);
      await git(['-C', worktree, 'clean', '-fd'], opts);
    },

    async defaultBranchName() {
      return defaultBranch(opts);
    },

    async removeWorktree(issue: number, branch?: string): Promise<void> {
      assertIssueId(issue);
      const path = join(worktreesRoot, String(issue));
      if (await hasWorktree(opts, path)) {
        try {
          await git(['worktree', 'remove', '--force', path], opts);
        } catch {
          // Directory may already be gone on disk; rm + prune below will clean up.
        }
      }
      await rm(path, { recursive: true, force: true });
      await git(['worktree', 'prune'], opts);
      if (branch) {
        const base = await defaultBranch(opts);
        if (isLaneBranch(branch, base) && await branchExists(opts, branch)) {
          await git(['branch', '-D', branch], opts);
        }
      }
    },

    async pruneWorktrees(activeIssues: Set<number>): Promise<number> {
      let entries;
      try {
        entries = await readdir(worktreesRoot, { withFileTypes: true });
      } catch {
        return 0;
      }
      const base = await defaultBranch(opts);
      const targetRef = `refs/remotes/origin/${base}`;
      try {
        await git(['fetch', 'origin', base], opts);
      } catch {
        // Offline or transient fetch failure: fall back to existing origin/<base> ref if present.
      }
      try {
        await git(['rev-parse', '--verify', '--quiet', targetRef], opts);
      } catch {
        return 0;
      }
      let removed = 0;
      for (const entry of entries) {
        if (!entry.isDirectory() || !/^\d+$/.test(entry.name)) continue;
        const issue = Number(entry.name);
        if (activeIssues.has(issue)) continue;
        const path = join(worktreesRoot, entry.name);
        let branch = await worktreeBranch(opts, path);
        if (!branch) {
          for (const candidate of [`ss/${issue}`, `rt/${issue}`]) {
            if (await branchExists(opts, candidate)) {
              branch = candidate;
              break;
            }
          }
        }
        if (!branch || !isLaneBranch(branch, base)) continue;
        if (!(await isBranchMerged(opts, branch, targetRef))) continue;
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