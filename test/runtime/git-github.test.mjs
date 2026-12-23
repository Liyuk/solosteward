import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { createGitClient } from '../../runtime/git-github.ts';

function git(args, cwd) {
  return execFileSync('git', args, { cwd, stdio: 'pipe', encoding: 'utf8' });
}

function makeRepo(t, defaultBranch = 'main') {
  const root = mkdtempSync(join(tmpdir(), 'ss-git-github-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const bare = join(root, 'remote.git');
  const workspace = join(root, 'ws');
  const worktreesRoot = join(root, 'worktrees');
  mkdirSync(bare, { recursive: true });
  mkdirSync(workspace, { recursive: true });
  mkdirSync(worktreesRoot, { recursive: true });

  git(['init', '-q', '--bare', '-b', defaultBranch], bare);
  git(['init', '-q', '-b', defaultBranch], workspace);
  git(['remote', 'add', 'origin', bare], workspace);
  git(['-c', 'user.email=t@example.invalid', '-c', 'user.name=t', 'commit', '-q', '--allow-empty', '-m', 'init'], workspace);
  git(['push', '-u', 'origin', defaultBranch], workspace);
  git(['fetch', 'origin'], workspace);
  git(['symbolic-ref', 'refs/remotes/origin/HEAD', `refs/remotes/origin/${defaultBranch}`], workspace);

  return { root, bare, workspace, worktreesRoot };
}

test('defaultBranchName preserves slash-containing default branch names', async (t) => {
  const { workspace, worktreesRoot } = makeRepo(t, 'release/v1');
  const client = await createGitClient({ workspace, worktreesRoot });
  assert.equal(await client.defaultBranchName(), 'release/v1');
});

test('defaultBranchName rejects symbolic-ref outside refs/remotes/origin/', async (t) => {
  const { workspace, worktreesRoot } = makeRepo(t, 'main');
  git(['symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/heads/main'], workspace);
  const client = await createGitClient({ workspace, worktreesRoot });
  await assert.rejects(() => client.defaultBranchName(), /cannot resolve default branch/);
});

test('slash-containing default branch works across ensureWorktree, pushBranch, updateFromDefault, and pruneWorktrees', async (t) => {
  const { root, bare, workspace, worktreesRoot } = makeRepo(t, 'release/v1');
  const client = await createGitClient({ workspace, worktreesRoot });

  // ensureWorktree creates worktree from origin/release/v1
  const wt = await client.ensureWorktree(42, 'ss/42');
  assert.ok(existsSync(wt));

  // pushBranch refuses the full slash default branch name
  await assert.rejects(() => client.pushBranch('release/v1', wt), /default branch/);
  await assert.rejects(() => client.pushBranch(' release/v1 ', wt), /default branch/);

  // pushBranch allows a lane branch
  await client.pushBranch('ss/42', wt);

  // updateFromDefault fetches and merges origin/release/v1 cleanly
  const other = join(root, 'other');
  git(['clone', '-q', bare, other], root);
  git(['checkout', '-q', 'release/v1'], other);
  writeFileSync(join(other, 'upstream.txt'), 'hello\n');
  git(['add', 'upstream.txt'], other);
  git(['-c', 'user.email=t@example.invalid', '-c', 'user.name=t', 'commit', '-q', '-m', 'upstream'], other);
  git(['push', 'origin', 'release/v1'], other);

  const update = await client.updateFromDefault(wt);
  assert.equal(update.status, 'clean');
  assert.ok(existsSync(join(wt, 'upstream.txt')));

  // pruneWorktrees removes inactive worktree merged into origin/release/v1
  git(['fetch', 'origin', 'release/v1'], workspace);
  const wt43 = await client.ensureWorktree(43, 'ss/43');
  assert.ok(existsSync(wt43));
  const removed = await client.pruneWorktrees(new Set([42]));
  assert.equal(removed, 1);
  assert.equal(existsSync(wt43), false);
  assert.equal(existsSync(wt), true);
});

test('ensureWorktree, resetToDefaultHead, and removeWorktree throw TypeError for invalid issue ids without touching filesystem', async (t) => {
  const { workspace, worktreesRoot } = makeRepo(t, 'main');
  const client = await createGitClient({ workspace, worktreesRoot });

  // Place sentinel directories that must NOT be deleted by removeWorktree.
  const sentinelZero = join(worktreesRoot, '0');
  const sentinelNeg = join(worktreesRoot, '-1');
  const sentinelNaN = join(worktreesRoot, 'NaN');
  for (const dir of [sentinelZero, sentinelNeg, sentinelNaN]) {
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'keep'), 'x');
  }

  const invalidIds = [
    0,
    -1,
    -42,
    1.5,
    NaN,
    Infinity,
    -Infinity,
    Number.MAX_SAFE_INTEGER + 1,
    '12',
    '../escape',
    null,
    undefined,
  ];

  for (const bad of invalidIds) {
    await assert.rejects(() => client.ensureWorktree(bad, 'ss/1'), TypeError);
    await assert.rejects(() => client.resetToDefaultHead(bad, 'ss/1'), TypeError);
    await assert.rejects(() => client.removeWorktree(bad, 'ss/1'), TypeError);
  }

  for (const dir of [sentinelZero, sentinelNeg, sentinelNaN]) {
    assert.ok(existsSync(join(dir, 'keep')));
  }
});

test('resetToDefaultHead fetches origin/<base> before creating the worktree', async (t) => {
  const { root, bare, workspace, worktreesRoot } = makeRepo(t, 'release/v1');
  const other = join(root, 'other');
  git(['clone', '-q', bare, other], root);
  git(['checkout', '-q', 'release/v1'], other);
  writeFileSync(join(other, 'new-on-remote.txt'), 'remote commit\n');
  git(['add', 'new-on-remote.txt'], other);
  git(['-c', 'user.email=t@example.invalid', '-c', 'user.name=t', 'commit', '-q', '-m', 'remote'], other);
  git(['push', 'origin', 'release/v1'], other);
  const remoteHead = git(['rev-parse', 'HEAD'], other).trim();

  // Remove the local origin/release/v1 tracking ref so worktree add fails unless fetch runs first.
  git(['update-ref', '-d', 'refs/remotes/origin/release/v1'], workspace);

  const client = await createGitClient({ workspace, worktreesRoot });
  const wt = await client.resetToDefaultHead(77, 'ss/77');
  assert.ok(existsSync(wt));
  assert.equal(await client.head(wt), remoteHead);
  assert.ok(existsSync(join(wt, 'new-on-remote.txt')));
});

test('pushBranch rejects empty and whitespace-only branch names', async (t) => {
  const { workspace, worktreesRoot } = makeRepo(t, 'main');
  const client = await createGitClient({ workspace, worktreesRoot });
  const wt = await client.ensureWorktree(10, 'ss/10');

  for (const bad of ['', '   ', '\t\n']) {
    await assert.rejects(() => client.pushBranch(bad, wt), /empty branch/);
  }
});
