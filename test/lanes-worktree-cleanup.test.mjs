import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { createGitClient } from '../runtime/git-github.ts';
import { runLaneCycle } from '../runtime/lanes.ts';
import { maybePruneStaleWorktrees } from '../runtime/lanes/helpers.ts';
import { needIssue, reconcile, tryRecoverGreenPull } from '../runtime/lanes/reconcile.ts';
import { merge } from '../runtime/lanes/stages-pr.ts';
import { defaultProjectConfig } from '../runtime/project-config.ts';
import { emptyState } from '../runtime/registry.ts';

const GIT = '/usr/bin/git';

function git(args, cwd) {
  return execFileSync(GIT, args, { cwd, stdio: 'pipe', encoding: 'utf8' });
}

function makeRepo(t) {
  const root = mkdtempSync(join(tmpdir(), 'ss-wt-cleanup-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const bare = join(root, 'remote.git');
  const workspace = join(root, 'ws');
  const worktreesRoot = join(root, 'worktrees');
  mkdirSync(bare, { recursive: true });
  mkdirSync(workspace, { recursive: true });
  mkdirSync(worktreesRoot, { recursive: true });

  git(['init', '-q', '--bare', '-b', 'main'], bare);
  git(['init', '-q', '-b', 'main'], workspace);
  git(['remote', 'add', 'origin', bare], workspace);
  git(['-c', 'user.email=t@example.invalid', '-c', 'user.name=t', 'commit', '-q', '--allow-empty', '-m', 'init'], workspace);
  git(['push', '-u', 'origin', 'main'], workspace);
  git(['fetch', 'origin'], workspace);
  git(['symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/main'], workspace);

  return { root, bare, workspace, worktreesRoot };
}

function branchExists(workspace, branch) {
  try {
    git(['show-ref', '--verify', '--quiet', `refs/heads/${branch}`], workspace);
    return true;
  } catch {
    return false;
  }
}

function makeSpawn() {
  return () => {
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.kill = () => {};
    queueMicrotask(() => child.emit('close', 0, null));
    return child;
  };
}

function makeLaneRuntime(overrides = {}) {
  const config = defaultProjectConfig('acme__demo', 'main');
  config.checkCommand = 'true';
  config.lanes = 1;
  config.requiredChecks = ['ci'];
  const state = emptyState(1);
  const logs = [];
  return {
    deps: {
      config,
      forge: overrides.forge,
      git: overrides.git,
      spawn: makeSpawn(),
      state,
      save: async () => {},
    },
    config,
    forge: overrides.forge,
    git: overrides.git,
    state,
    excerpts: new Map(),
    nowMs: () => 1_000_000,
    log: (line) => logs.push(line),
    logs,
    save: async () => {},
    blockLane: async () => {},
    safeHead: async (_wt, fb) => fb,
    sameFailureReason: () => 'same',
    recordFailure: () => '',
    recordCheckFailure: () => ({ sig: 's', repeated: false }),
    recordReceipt: async () => {},
    effectiveModel: () => 'fake-model',
    harnessFor: () => ({ name: 'fake', supportsJsonSchema: false, async run() { throw new Error('unused'); } }),
  };
}

test('removeWorktree removes worktree dir, prunes git metadata, and deletes lane branch while protecting default branch', async (t) => {
  const { workspace, worktreesRoot } = makeRepo(t);
  const client = await createGitClient({ workspace, worktreesRoot });

  const wt = await client.ensureWorktree(101, 'ss/101');
  writeFileSync(join(wt, 'file.txt'), 'hello\n');
  await client.commitAll(wt, 'feat: add file');
  assert.equal(existsSync(wt), true);
  assert.equal(branchExists(workspace, 'ss/101'), true);

  // Never delete default or non-lane branches even if passed to removeWorktree.
  await client.removeWorktree(101, 'main');
  assert.equal(branchExists(workspace, 'main'), true);
  assert.equal(existsSync(wt), false);

  const wt2 = await client.ensureWorktree(102, 'rt/102');
  writeFileSync(join(wt2, 'legacy.txt'), 'legacy\n');
  await client.commitAll(wt2, 'feat: legacy');
  await client.removeWorktree(102, 'rt/102');
  assert.equal(existsSync(wt2), false);
  assert.equal(branchExists(workspace, 'rt/102'), false);

  const list = git(['worktree', 'list', '--porcelain'], workspace);
  assert.doesNotMatch(list, /worktrees\/101/);
  assert.doesNotMatch(list, /worktrees\/102/);
});

test('pruneWorktrees removes merged orphaned worktrees while protecting active lanes and unmerged branches', async (t) => {
  const { workspace, worktreesRoot } = makeRepo(t);
  const client = await createGitClient({ workspace, worktreesRoot });

  // #201: merged into origin/main and NOT active -> should be removed
  const wtMergedOrphan = await client.ensureWorktree(201, 'ss/201');
  writeFileSync(join(wtMergedOrphan, 'merged.txt'), 'merged\n');
  await client.commitAll(wtMergedOrphan, 'feat: merged');
  git(['merge', '--ff-only', 'ss/201'], workspace);
  git(['push', 'origin', 'main'], workspace);

  // #202: legacy rt/202 merged into origin/main and NOT active -> should be removed
  const wtLegacyOrphan = await client.ensureWorktree(202, 'rt/202');
  writeFileSync(join(wtLegacyOrphan, 'legacy-merged.txt'), 'legacy\n');
  await client.commitAll(wtLegacyOrphan, 'feat: legacy merged');
  git(['merge', '--ff-only', 'rt/202'], workspace);
  git(['push', 'origin', 'main'], workspace);

  // #203: merged into origin/main BUT active lane -> MUST NOT be removed
  const wtActive = await client.ensureWorktree(203, 'ss/203');
  assert.equal(existsSync(wtActive), true);

  // #204: unmerged orphan -> MUST NOT be removed
  const wtUnmerged = await client.ensureWorktree(204, 'ss/204');
  writeFileSync(join(wtUnmerged, 'wip.txt'), 'wip\n');
  await client.commitAll(wtUnmerged, 'wip: unmerged');

  // Non-numeric directory -> MUST NOT be removed
  const nonNumericDir = join(worktreesRoot, 'notes');
  mkdirSync(nonNumericDir, { recursive: true });

  const removed = await client.pruneWorktrees(new Set([203]));
  assert.equal(removed, 2);

  assert.equal(existsSync(wtMergedOrphan), false);
  assert.equal(branchExists(workspace, 'ss/201'), false);
  assert.equal(existsSync(wtLegacyOrphan), false);
  assert.equal(branchExists(workspace, 'rt/202'), false);

  assert.equal(existsSync(wtActive), true);
  assert.equal(branchExists(workspace, 'ss/203'), true);
  assert.equal(existsSync(wtUnmerged), true);
  assert.equal(branchExists(workspace, 'ss/204'), true);
  assert.equal(existsSync(nonNumericDir), true);
});

test('merge() and reconcile/needIssue/tryRecoverGreenPull invoke removeWorktree on merge and closed issue', async () => {
  const removedCalls = [];
  const forge = {
    async listIssues() {
      return [
        { number: 301, title: 'Open', body: '', labels: ['ss:wip'], state: 'open' },
        { number: 302, title: 'Closed', body: '', labels: ['ss:wip'], state: 'closed' },
      ];
    },
    async addLabels() {},
    async removeLabels() {},
    async comment() {},
    async listComments() { return []; },
    async closeIssue() {},
    async findPull(branch) {
      if (branch === 'ss/301') return { number: 11, branch: 'ss/301', headSha: 'sha-301', merged: false, body: '' };
      if (branch === 'ss/303') return { number: 13, branch: 'ss/303', headSha: 'sha-303', merged: true, body: '' };
      return null;
    },
    async openPull() { return { number: 11 }; },
    async checks() { return [{ name: 'ci', status: 'completed', conclusion: 'success' }]; },
    async failedLog() { return ''; },
    async merge() {},
    async defaultBranch() { return 'main'; },
    async defaultHead() { return 'sha-main'; },
    async createIssue() { return { number: 1 }; },
    async diff() { return ''; },
  };
  const gitMock = {
    async ensureWorktree(issue) { return `/tmp/wt/${issue}`; },
    async removeWorktree(issue, branch) { removedCalls.push({ issue, branch }); },
    async head() { return 'sha-301'; },
    async ahead() { return false; },
    async changedFiles() { return []; },
    async commitAll() { return 'sha-301'; },
    async diff() { return ''; },
    async pushLane() {},
    async updateFromDefault() { return { status: 'clean', head: 'sha-301' }; },
    async status() { return { dirty: [], stat: '' }; },
  };
  const rt = makeLaneRuntime({ forge, git: gitMock });

  // 1. merge() cleans up worktree and branch
  const lane1 = rt.state.lanes[0];
  lane1.issue = 301;
  lane1.pr = 11;
  lane1.stage = 'merge';
  assert.equal(await merge(rt, lane1), 'stop');
  assert.equal(lane1.issue, null);
  assert.deepEqual(removedCalls.at(-1), { issue: 301, branch: 'ss/301' });

  // 2. reconcile() on closed issue cleans up worktree and branch
  lane1.issue = 302;
  lane1.stage = 'implement';
  await reconcile(rt, lane1);
  assert.equal(lane1.issue, null);
  assert.deepEqual(removedCalls.at(-1), { issue: 302, branch: 'ss/302' });

  // 3. needIssue() on closed issue cleans up worktree and branch
  lane1.issue = 302;
  lane1.stage = 'implement';
  assert.equal(await needIssue(rt, lane1), null);
  assert.equal(lane1.issue, null);
  assert.deepEqual(removedCalls.at(-1), { issue: 302, branch: 'ss/302' });

  // 4. tryRecoverGreenPull() on already-merged PR cleans up worktree and branch
  lane1.issue = 303;
  lane1.stage = 'ci-wait';
  assert.equal(await tryRecoverGreenPull(rt, lane1), 'stop');
  assert.equal(lane1.issue, null);
  assert.deepEqual(removedCalls.at(-1), { issue: 303, branch: 'ss/303' });
});

test('maybePruneStaleWorktrees throttles sweeps and protects active lane issues across runLaneCycle', async () => {
  const pruneCalls = [];
  const gitMock = {
    async ensureWorktree(issue) { return `/tmp/wt/${issue}`; },
    async pruneWorktrees(activeIssues) {
      pruneCalls.push([...activeIssues]);
      return 1;
    },
    async head() { return 'sha'; },
    async ahead() { return false; },
    async changedFiles() { return []; },
    async commitAll() { return 'sha'; },
    async diff() { return ''; },
    async pushLane() {},
    async updateFromDefault() { return { status: 'clean', head: 'sha' }; },
    async status() { return { dirty: [], stat: '' }; },
  };
  const lanes = [
    { ...emptyState(2).lanes[0], issue: 401 },
    { ...emptyState(2).lanes[1], issue: null },
  ];
  let now = 10_000;
  const logs = [];

  // First call runs immediately
  assert.equal(await maybePruneStaleWorktrees(gitMock, lanes, () => now, (l) => logs.push(l), 60_000), 1);
  assert.deepEqual(pruneCalls, [[401]]);
  assert.equal(logs.at(-1), 'pruned 1 stale worktree');

  // Within throttle window -> skipped
  now += 30_000;
  assert.equal(await maybePruneStaleWorktrees(gitMock, lanes, () => now, (l) => logs.push(l), 60_000), 0);
  assert.equal(pruneCalls.length, 1);

  // After throttle window -> runs again
  now += 30_000;
  assert.equal(await maybePruneStaleWorktrees(gitMock, lanes, () => now, (l) => logs.push(l), 60_000), 1);
  assert.equal(pruneCalls.length, 2);

  // Integration with runLaneCycle
  const cyclePrunes = [];
  const config = defaultProjectConfig('acme__demo', 'main');
  config.checkCommand = '';
  const state = emptyState(1);
  const cycleGit = {
    ...gitMock,
    async pruneWorktrees(activeIssues) {
      cyclePrunes.push([...activeIssues]);
      return 0;
    },
  };
  const forge = {
    async listIssues() { return []; },
    async addLabels() {},
    async removeLabels() {},
    async comment() {},
    async listComments() { return []; },
    async closeIssue() {},
    async findPull() { return null; },
    async openPull() { return { number: 1 }; },
    async checks() { return []; },
    async failedLog() { return ''; },
    async merge() {},
    async defaultBranch() { return 'main'; },
    async defaultHead() { return 'sha'; },
    async createIssue() { return { number: 1 }; },
    async diff() { return ''; },
  };
  await runLaneCycle({
    config,
    forge,
    git: cycleGit,
    spawn: makeSpawn(),
    state,
    save: async () => {},
    now: () => 500_000,
  });
  assert.equal(cyclePrunes.length, 1);
});
