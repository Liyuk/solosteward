import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { assertLanePush } from '../runtime/git-github.ts';
import {
  blockedNote,
  hasStateLabel,
  laneBranch,
  legacyLaneBranch,
  runLaneCycle,
  runProjectCycle,
} from '../runtime/lanes.ts';
import { adoptOrphans, applyQuota, block, claimFree, release } from '../runtime/lanes/claim.ts';
import { reconcile, tryRecoverGreenPull } from '../runtime/lanes/reconcile.ts';
import { merge, openPr } from '../runtime/lanes/stages-pr.ts';
import { defaultProjectConfig } from '../runtime/project-config.ts';
import { emptyState } from '../runtime/registry.ts';

function makeConfig() {
  const config = defaultProjectConfig('acme__demo', 'main');
  config.checkCommand = 'true';
  config.lanes = 1;
  config.requiredChecks = ['ci'];
  config.maxFixRounds = 1;
  for (const name of ['implementer', 'reviewer', 'fixer', 'splitter']) {
    config.roles[name] = { harness: 'command', model: 'fake-model', command: 'fake-harness', effort: 'low' };
  }
  return config;
}

function roleOutcome(overrides = {}) {
  return {
    runId: 'run-1',
    status: 'ok',
    verdict: 'pass',
    head: null,
    artifacts: [],
    evidence: ['runtime/a.ts:1 verified'],
    usage: { input: 10, output: 5, parseOk: true },
    ...overrides,
  };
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

function makeCreateHarness(onRole) {
  return () => ({
    name: 'fake',
    supportsJsonSchema: false,
    async run(request) {
      return {
        result: onRole(request.role, request.prompt),
        retryable: false,
        tokens: { input: 10, output: 5, thinking: 0, cacheRead: 0, total: 15 },
      };
    },
  });
}

test('laneBranch and blockedNote emit ss/<N> and <!-- ss:note --> while assertLanePush accepts ss/<N> and rt/<N>', () => {
  assert.equal(laneBranch(42), 'ss/42');
  assert.equal(legacyLaneBranch(42), 'rt/42');
  assert.match(blockedNote('stalled'), /^<!-- ss:note -->\nstalled\n$/);

  assert.doesNotThrow(() => assertLanePush('ss/42', 'main'));
  assert.doesNotThrow(() => assertLanePush('rt/42', 'main'));
  assert.throws(() => assertLanePush('main', 'main'), /default branch/);
  assert.throws(() => assertLanePush('feature/42', 'main'), /ss\/<issue> or rt\/<issue>/);
});

test('hasStateLabel recognizes both ss:* and legacy rt:* across all lifecycle labels', () => {
  const tags = ['go', 'wip', 'ask', 'blocked', 'self', 'followup', 'requirement', 'hold', 'deferred'];
  for (const tag of tags) {
    assert.equal(hasStateLabel({ number: 1, title: 't', body: '', labels: [`ss:${tag}`], state: 'open' }, tag), true);
    assert.equal(hasStateLabel({ number: 1, title: 't', body: '', labels: [`rt:${tag}`], state: 'open' }, tag), true);
    assert.equal(hasStateLabel({ number: 1, title: 't', body: '', labels: [], state: 'open' }, tag), false);
  }
});

test('new ss:go issue claims with ss:wip, creates ss/<N> branch/PR, and never emits rt:* or rt/<N>', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'ss-lane-new-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const issue = { number: 101, title: 'Add feature', body: 'Files: runtime/a.ts\n', labels: ['ss:go'], state: 'open' };
  const addedLabels = [];
  const removedLabels = [];
  const createdBranches = [];
  const pushedBranches = [];
  const commitMessages = [];
  const pulls = new Map();

  const forge = {
    async listIssues() { return [issue]; },
    async addLabels(_n, labels) {
      addedLabels.push(...labels);
      for (const l of labels) if (!issue.labels.includes(l)) issue.labels.push(l);
    },
    async removeLabels(_n, labels) {
      removedLabels.push(...labels);
      issue.labels = issue.labels.filter((l) => !labels.includes(l));
    },
    async comment() {},
    async listComments() { return []; },
    async closeIssue() { issue.state = 'closed'; },
    async findPull(branch) { return pulls.get(branch) ?? null; },
    async openPull({ branch, title, body }) {
      const pr = { number: 501, branch, headSha: 'sha-101', merged: false, body, title, mergeable: 'MERGEABLE', mergeStateStatus: 'CLEAN' };
      pulls.set(branch, pr);
      return { number: 501 };
    },
    async checks() { return [{ name: 'ci', status: 'completed', conclusion: 'success', runId: 'ci-1' }]; },
    async failedLog() { return ''; },
    async merge(num) {
      for (const pr of pulls.values()) if (pr.number === num) pr.merged = true;
    },
    async defaultBranch() { return 'main'; },
    async defaultHead() { return 'base-sha'; },
    async createIssue() { return { number: 999 }; },
    async diff() { return 'diff --git a/runtime/a.ts b/runtime/a.ts\n+ok\n'; },
  };

  let committed = false;
  const git = {
    async ensureWorktree(num, branch) {
      createdBranches.push(branch);
      const wt = join(root, String(num));
      mkdirSync(wt, { recursive: true });
      return wt;
    },
    async head() { return 'sha-101'; },
    async ahead() { return committed; },
    async changedFiles() { return ['runtime/a.ts']; },
    async commitAll(_wt, msg) {
      committed = true;
      commitMessages.push(msg);
      return 'sha-101';
    },
    async diff() { return 'diff --git a/runtime/a.ts b/runtime/a.ts\n+ok\n'; },
    async pushLane(branch) { pushedBranches.push(branch); },
    async updateFromDefault() { return { status: 'clean', head: 'sha-101' }; },
    async status() { return { dirty: [], stat: '' }; },
  };

  const createHarness = makeCreateHarness((role) => (role === 'reviewer'
    ? roleOutcome({ runId: 'rev-1', verdict: 'pass', evidence: ['runtime/a.ts:1 checked'] })
    : roleOutcome({ runId: 'imp-1', evidence: ['runtime/a.ts:1 implemented'] })));

  const state = emptyState(1);
  state.usageCheckedAt = new Date().toISOString();
  state.usageCache = null;
  const result = await runLaneCycle({
    config: makeConfig(),
    forge,
    git,
    spawn: makeSpawn(),
    createHarness,
    state,
    save: async () => {},
  });

  assert.deepEqual(result, { restart: false });
  assert.deepEqual(addedLabels, ['ss:wip']);
  assert.ok(!addedLabels.some((l) => l.startsWith('rt:')));
  assert.ok(createdBranches.every((b) => b === 'ss/101'));
  assert.ok(pushedBranches.every((b) => b === 'ss/101'));
  assert.equal(pulls.has('ss/101'), true);
  assert.equal(pulls.has('rt/101'), false);
  assert.equal(pulls.get('ss/101').merged, true);
  assert.equal(commitMessages[0].startsWith('ss: '), true);
  assert.ok(removedLabels.includes('ss:wip'));
});

test('blocking a lane emits ss:blocked and <!-- ss:note --> while cleaning up legacy rt:wip and rt:go', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'ss-lane-block-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const issue = { number: 102, title: 'Failing task', body: '', labels: ['rt:go', 'rt:wip'], state: 'open' };
  const addedLabels = [];
  const comments = [];
  const state = emptyState(1);
  state.usageCheckedAt = new Date().toISOString();
  state.usageCache = null;
  state.lanes[0].issue = 102;
  state.lanes[0].title = 'Failing task';
  state.lanes[0].stage = 'implement';

  const forge = {
    async listIssues() { return [issue]; },
    async addLabels(_n, labels) {
      addedLabels.push(...labels);
      for (const l of labels) if (!issue.labels.includes(l)) issue.labels.push(l);
    },
    async removeLabels(_n, labels) {
      issue.labels = issue.labels.filter((l) => !labels.includes(l));
    },
    async comment(_n, body) { comments.push(body); },
    async listComments() { return []; },
    async closeIssue() {},
    async findPull() { return null; },
    async openPull() { throw new Error('unexpected openPull'); },
    async checks() { return []; },
    async failedLog() { return ''; },
    async merge() {},
    async defaultBranch() { return 'main'; },
    async defaultHead() { return 'base-sha'; },
    async createIssue() { return { number: 999 }; },
    async diff() { return ''; },
  };

  const git = {
    async ensureWorktree(num) {
      const wt = join(root, String(num));
      mkdirSync(wt, { recursive: true });
      return wt;
    },
    async head() { return 'base-sha'; },
    async ahead() { return false; },
    async changedFiles() { return []; },
    async commitAll() { return 'base-sha'; },
    async diff() { return ''; },
    async pushLane() {},
    async updateFromDefault() { return { status: 'clean', head: 'base-sha' }; },
    async status() { return { dirty: [], stat: '' }; },
  };

  const createHarness = makeCreateHarness(() => roleOutcome({ runId: 'imp-fail', status: 'error', verdict: 'fail', evidence: [] }));

  await runLaneCycle({
    config: makeConfig(),
    forge,
    git,
    spawn: makeSpawn(),
    createHarness,
    state,
    save: async () => {},
  });

  assert.deepEqual(addedLabels, ['ss:blocked']);
  assert.equal(issue.labels.includes('ss:blocked'), true);
  assert.equal(issue.labels.includes('rt:wip'), false);
  assert.equal(issue.labels.includes('rt:go'), false);
  assert.match(comments[0], /^<!-- ss:note -->\n/);
});

test('legacy rt:wip + rt:go orphan is resumed and existing rt/<N> PR is reviewed and merged on rt/<N>', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'ss-lane-legacy-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const issue = { number: 203, title: 'Legacy PR', body: 'Files: runtime/b.ts\n', labels: ['rt:go', 'rt:wip'], state: 'open' };
  const blockedOrphan = { number: 204, title: 'Blocked orphan', body: '', labels: ['rt:go', 'rt:wip', 'rt:blocked'], state: 'open' };
  const pr = { number: 703, branch: 'rt/203', headSha: 'sha-203', merged: false, body: 'Closes #203\n', mergeable: 'MERGEABLE', mergeStateStatus: 'CLEAN' };
  const worktreeBranches = [];
  const pushedBranches = [];
  const addedLabels = [];

  const forge = {
    async listIssues() { return [blockedOrphan, issue]; },
    async addLabels(_n, labels) { addedLabels.push(...labels); },
    async removeLabels(_n, labels) {
      issue.labels = issue.labels.filter((l) => !labels.includes(l));
    },
    async comment() {},
    async listComments() { return []; },
    async closeIssue() { issue.state = 'closed'; },
    async findPull(branch) { return branch === 'rt/203' ? pr : null; },
    async openPull() { throw new Error('should resume existing rt/203 PR instead of opening a new one'); },
    async checks() { return [{ name: 'ci', status: 'completed', conclusion: 'success', runId: 'ci-1' }]; },
    async failedLog() { return ''; },
    async merge(num) { if (num === 703) pr.merged = true; },
    async defaultBranch() { return 'main'; },
    async defaultHead() { return 'base-sha'; },
    async createIssue() { return { number: 999 }; },
    async diff() { return 'diff --git a/runtime/b.ts b/runtime/b.ts\n+ok\n'; },
  };

  const git = {
    async ensureWorktree(num, branch) {
      worktreeBranches.push(branch);
      const wt = join(root, String(num));
      mkdirSync(wt, { recursive: true });
      return wt;
    },
    async head() { return 'sha-203'; },
    async ahead() { return true; },
    async changedFiles() { return ['runtime/b.ts']; },
    async commitAll() { return 'sha-203'; },
    async diff() { return 'diff --git a/runtime/b.ts b/runtime/b.ts\n+ok\n'; },
    async pushLane(branch) { pushedBranches.push(branch); },
    async updateFromDefault() { return { status: 'clean', head: 'sha-203' }; },
    async status() { return { dirty: [], stat: '' }; },
  };

  const createHarness = makeCreateHarness(() => roleOutcome({
    runId: 'rev-legacy',
    verdict: 'pass',
    evidence: ['runtime/b.ts:1 checked'],
  }));

  const state = emptyState(1);
  state.usageCheckedAt = new Date().toISOString();
  state.usageCache = null;
  await runLaneCycle({
    config: makeConfig(),
    forge,
    git,
    spawn: makeSpawn(),
    createHarness,
    state,
    save: async () => {},
  });

  assert.deepEqual(addedLabels, []);
  assert.ok(worktreeBranches.length > 0 && worktreeBranches.every((b) => b === 'rt/203'));
  assert.deepEqual(pushedBranches, []);
  assert.equal(pr.merged, true);
  assert.equal(state.lanes[0].issue, null);
  assert.equal(issue.labels.includes('rt:wip'), false);
});

test('claimFree isolates addLabels failures so active ci-wait lanes still merge and other issues can claim', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'ss-lane-claim-err-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const failingIssue = { number: 1286, title: 'Transient label failure', body: 'Files: runtime/a.ts\n', labels: ['ss:go'], state: 'open' };
  const nextIssue = { number: 1288, title: 'Next claimable issue', body: 'Files: runtime/c.ts\n', labels: ['ss:go'], state: 'open' };
  const activeIssue = { number: 1282, title: 'Active ci-wait PR', body: 'Files: runtime/b.ts\n', labels: ['ss:go', 'ss:wip'], state: 'open' };
  const pr1283 = { number: 1283, branch: 'ss/1282', headSha: 'sha-1282', merged: false, body: 'Closes #1282\n', mergeable: 'MERGEABLE', mergeStateStatus: 'CLEAN' };
  const pulls = new Map([['ss/1282', pr1283]]);
  const logs = [];

  const forge = {
    async listIssues() { return [failingIssue, nextIssue, activeIssue]; },
    async addLabels(num, labels) {
      if (num === 1286) {
        throw new Error('GraphQL: Something went wrong while executing your query');
      }
      const target = [failingIssue, nextIssue, activeIssue].find((i) => i.number === num);
      if (target) {
        for (const l of labels) if (!target.labels.includes(l)) target.labels.push(l);
      }
    },
    async removeLabels(num, labels) {
      const target = [failingIssue, nextIssue, activeIssue].find((i) => i.number === num);
      if (target) target.labels = target.labels.filter((l) => !labels.includes(l));
    },
    async comment() {},
    async listComments() { return []; },
    async closeIssue(num) {
      const target = [failingIssue, nextIssue, activeIssue].find((i) => i.number === num);
      if (target) target.state = 'closed';
    },
    async findPull(branch) { return pulls.get(branch) ?? null; },
    async openPull({ branch, title, body }) {
      const pr = { number: 1290, branch, headSha: 'sha-1288', merged: false, body, title, mergeable: 'MERGEABLE', mergeStateStatus: 'CLEAN' };
      pulls.set(branch, pr);
      return { number: 1290 };
    },
    async checks() { return [{ name: 'ci', status: 'completed', conclusion: 'success', runId: 'ci-1' }]; },
    async failedLog() { return ''; },
    async merge(num) {
      for (const pr of pulls.values()) {
        if (pr.number === num) pr.merged = true;
      }
    },
    async defaultBranch() { return 'main'; },
    async defaultHead() { return 'base-sha'; },
    async createIssue() { return { number: 999 }; },
    async diff() { return 'diff --git a/runtime/b.ts b/runtime/b.ts\n+ok\n'; },
  };

  const git = {
    async ensureWorktree(num) {
      const wt = join(root, String(num));
      mkdirSync(wt, { recursive: true });
      return wt;
    },
    async head(wt) { return wt.endsWith('1282') ? 'sha-1282' : 'sha-1288'; },
    async ahead() { return true; },
    async changedFiles() { return ['runtime/c.ts']; },
    async commitAll() { return 'sha-1288'; },
    async diff() { return 'diff --git a/runtime/c.ts b/runtime/c.ts\n+ok\n'; },
    async pushLane() {},
    async updateFromDefault(_wt, _base) { return { status: 'clean', head: 'sha-1282' }; },
    async status() { return { dirty: [], stat: '' }; },
  };

  const createHarness = makeCreateHarness(() => roleOutcome({
    runId: 'rev-ok',
    verdict: 'pass',
    evidence: ['runtime/b.ts:1 checked'],
  }));

  const config = makeConfig();
  config.lanes = 2;
  const state = emptyState(2);
  state.usageCheckedAt = new Date().toISOString();
  state.usageCache = null;
  state.lanes[1].issue = 1282;
  state.lanes[1].title = 'Active ci-wait PR';
  state.lanes[1].stage = 'ci-wait';
  state.lanes[1].pr = 1283;
  state.lanes[1].head = 'sha-1282';

  await runLaneCycle({
    config,
    forge,
    git,
    spawn: makeSpawn(),
    createHarness,
    state,
    save: async () => {},
    log: (line) => logs.push(line),
  });

  assert.ok(logs.some((line) => line.includes('failed to claim #1286') && line.includes('GraphQL')));
  assert.equal(failingIssue.labels.includes('ss:wip'), false);
  assert.equal(pr1283.merged, true);
  assert.equal(state.lanes[1].issue, null);
  assert.equal(nextIssue.labels.includes('ss:wip'), true);
  assert.equal(pulls.has('ss/1288'), true);
});

test('reconcile increments fixRound and sets failedRounds when transitioning red PR to fix', async () => {
  const issue = { number: 1318, title: 'Red PR', body: '', labels: ['ss:wip'], state: 'open' };
  const pr = { number: 1319, branch: 'ss/1318', headSha: 'sha-red', merged: false, body: '', mergeable: 'MERGEABLE', mergeStateStatus: 'CLEAN' };
  const config = makeConfig();
  config.maxFixRounds = 2;

  const rt = {
    config,
    forge: {
      async listIssues() { return [issue]; },
      async findPull(branch) { return branch === 'ss/1318' ? pr : null; },
      async checks() { return [{ name: 'ci', status: 'completed', conclusion: 'failure', runId: 'ci-1' }]; },
      async failedLog() { return 'unit test failed'; },
    },
    recordFailure() { return ''; },
    recordCheckFailure() { return { sig: 'sig-1', repeated: false }; },
    sameFailureReason(fixRound, sig) { return `same failure ${fixRound} ${sig}`; },
    async blockLane() { throw new Error('unexpected blockLane'); },
  };

  const lane = {
    id: 0,
    issue: 1318,
    title: 'Red PR',
    stage: 'ci-wait',
    pr: 1319,
    head: 'sha-red',
    fixRound: 0,
    failedRounds: 0,
  };

  await reconcile(rt, lane);
  assert.equal(lane.stage, 'fix');
  assert.equal(lane.fixRound, 1);
  assert.equal(lane.failedRounds, 0);

  // Calling reconcile while already in 'fix' with fixRound > 0 does not double-increment.
  await reconcile(rt, lane);
  assert.equal(lane.stage, 'fix');
  assert.equal(lane.fixRound, 1);
  assert.equal(lane.failedRounds, 0);

  // Transitioning from 'ci-wait' on a subsequent round increments fixRound and updates failedRounds.
  lane.stage = 'ci-wait';
  await reconcile(rt, lane);
  assert.equal(lane.stage, 'fix');
  assert.equal(lane.fixRound, 2);
  assert.equal(lane.failedRounds, 1);
});

test('claimFree and adoptOrphans skip issues with ss:hold, rt:hold, ss:deferred, or rt:deferred even when ss:go is present', async () => {
  const heldSs = { number: 1401, title: 'ss hold', body: '', labels: ['ss:go', 'ss:hold'], state: 'open' };
  const heldRt = { number: 1402, title: 'rt hold', body: '', labels: ['ss:go', 'rt:hold'], state: 'open' };
  const deferredSs = { number: 1403, title: 'ss deferred', body: '', labels: ['ss:go', 'ss:deferred'], state: 'open' };
  const deferredRt = { number: 1404, title: 'rt deferred', body: '', labels: ['ss:go', 'rt:deferred'], state: 'open' };
  const eligibleClaim = { number: 1405, title: 'eligible claim', body: '', labels: ['ss:go'], state: 'open' };

  const heldOrphanSs = { number: 1406, title: 'orphan ss hold', body: '', labels: ['ss:go', 'ss:wip', 'ss:hold'], state: 'open' };
  const heldOrphanRt = { number: 1407, title: 'orphan rt hold', body: '', labels: ['ss:go', 'ss:wip', 'rt:hold'], state: 'open' };
  const deferredOrphanSs = { number: 1408, title: 'orphan ss deferred', body: '', labels: ['ss:go', 'ss:wip', 'ss:deferred'], state: 'open' };
  const deferredOrphanRt = { number: 1409, title: 'orphan rt deferred', body: '', labels: ['ss:go', 'ss:wip', 'rt:deferred'], state: 'open' };
  const eligibleOrphan = { number: 1410, title: 'eligible orphan', body: '', labels: ['ss:go', 'ss:wip'], state: 'open' };

  const added = [];
  const forge = {
    async addLabels(num, labels) { added.push({ num, labels }); },
  };

  const adoptState = emptyState(5);
  await adoptOrphans(
    forge,
    adoptState,
    [heldOrphanSs, heldOrphanRt, deferredOrphanSs, deferredOrphanRt, eligibleOrphan],
    '2026-01-01T00:00:00.000Z',
  );
  assert.equal(adoptState.lanes[0].issue, 1410);
  assert.deepEqual(adoptState.lanes.slice(1).map((l) => l.issue), [null, null, null, null]);

  const claimState = emptyState(5);
  await claimFree(
    forge,
    claimState,
    [heldSs, heldRt, deferredSs, deferredRt, eligibleClaim],
    '2026-01-01T00:00:00.000Z',
    () => {},
  );
  assert.equal(claimState.lanes[0].issue, 1405);
  assert.deepEqual(claimState.lanes.slice(1).map((l) => l.issue), [null, null, null, null]);
  assert.deepEqual(added, [{ num: 1405, labels: ['ss:wip'] }]);
});

test('release() and block() clear all per-issue lane fields when freeing a lane', async () => {
  const populateLane = (lane, issue) => {
    lane.issue = issue;
    lane.title = `Issue ${issue}`;
    lane.stage = 'review';
    lane.fixRound = 2;
    lane.failedRounds = 1;
    lane.startedAt = '2026-01-01T00:00:00.000Z';
    lane.lastLog = 'previous log';
    lane.alive = true;
    lane.pr = 900 + issue;
    lane.head = 'abc123';
    lane.reviewedHead = 'abc123';
    lane.writerRunId = 'writer-1';
    lane.reviewRunId = 'review-1';
    lane.tokens = [{ step: 'implement', input: 10, output: 5, thinking: 0, cacheRead: 0, total: 15 }];
    lane.ciReruns = 2;
    lane.ciRerunHead = 'abc123';
    lane.lastFailure = { stage: 'ci', kind: 'test', excerpt: 'fail', head: 'abc123', at: '2026-01-01T00:00:00.000Z' };
    lane.failureSigs = ['sig-1'];
    lane.lastLocalCheck = { command: 'npm test', exit: 1, head: 'abc123' };
  };

  const assertCleared = (lane) => {
    assert.equal(lane.issue, null);
    assert.equal(lane.title, '');
    assert.equal(lane.stage, 'idle');
    assert.equal(lane.fixRound, 0);
    assert.equal(lane.failedRounds, 0);
    assert.equal(lane.startedAt, null);
    assert.equal(lane.alive, false);
    assert.equal(lane.pr, null);
    assert.equal(lane.head, null);
    assert.equal(lane.reviewedHead, null);
    assert.equal(lane.writerRunId, null);
    assert.equal(lane.reviewRunId, null);
    assert.deepEqual(lane.tokens, []);
    assert.equal(lane.ciReruns, 0);
    assert.equal(lane.ciRerunHead, null);
    assert.equal('lastFailure' in lane, false);
    assert.equal('failureSigs' in lane, false);
    assert.equal('lastLocalCheck' in lane, false);
  };

  const forge = {
    async addLabels() {},
    async removeLabels() {},
    async comment() {},
  };

  const releasedLane = emptyState(1).lanes[0];
  populateLane(releasedLane, 501);
  await release(forge, releasedLane);
  assertCleared(releasedLane);

  const blockedLane = emptyState(1).lanes[0];
  populateLane(blockedLane, 502);
  await block(forge, blockedLane, 'too many failures');
  assertCleared(blockedLane);
  assert.equal(blockedLane.lastLog, 'too many failures');
});

test('reconcile preserves local-check and pr stages and local head when unpushed local head differs from open PR headSha', async () => {
  const config = makeConfig();
  config.maxFixRounds = 2;

  for (const stage of ['local-check', 'pr']) {
    for (const conclusion of ['failure', 'success']) {
      const issue = { number: 1358, title: 'Unpushed fix', body: '', labels: ['ss:wip'], state: 'open' };
      const pr = {
        number: 1359,
        branch: 'ss/1358',
        headSha: 'sha-remote-stale',
        merged: false,
        body: '',
        mergeable: 'MERGEABLE',
        mergeStateStatus: 'CLEAN',
      };
      let checksCalled = 0;
      const rt = {
        config,
        forge: {
          async listIssues() { return [issue]; },
          async findPull(branch) { return branch === 'ss/1358' ? pr : null; },
          async checks() {
            checksCalled += 1;
            return [{ name: 'ci', status: 'completed', conclusion, runId: 'ci-1' }];
          },
          async failedLog() { return 'unit test failed'; },
        },
        recordFailure() { throw new Error('unexpected recordFailure'); },
        recordCheckFailure() { throw new Error('unexpected recordCheckFailure'); },
        sameFailureReason() { throw new Error('unexpected sameFailureReason'); },
        async blockLane() { throw new Error('unexpected blockLane'); },
      };

      const lane = {
        id: 0,
        issue: 1358,
        title: 'Unpushed fix',
        stage,
        pr: null,
        head: 'sha-local-unpushed',
        fixRound: 1,
        failedRounds: 0,
      };

      await reconcile(rt, lane);
      assert.equal(lane.stage, stage);
      assert.equal(lane.head, 'sha-local-unpushed');
      assert.equal(lane.pr, 1359);
      assert.equal(lane.fixRound, 1);
      assert.equal(checksCalled, 0);
    }
  }
});

test('reconcile still evaluates CI normally when lane.head matches pr.headSha and still releases closed/merged PRs', async () => {
  const config = makeConfig();
  config.maxFixRounds = 2;

  // 1. Pushed commit (lane.head === pr.headSha) in 'pr' stage with green CI -> 'review'
  {
    const issue = { number: 1358, title: 'Pushed green', body: '', labels: ['ss:wip'], state: 'open' };
    const pr = {
      number: 1359,
      branch: 'ss/1358',
      headSha: 'sha-pushed',
      merged: false,
      body: '',
      mergeable: 'MERGEABLE',
      mergeStateStatus: 'CLEAN',
    };
    let checksCalled = 0;
    const rt = {
      config,
      forge: {
        async listIssues() { return [issue]; },
        async findPull(branch) { return branch === 'ss/1358' ? pr : null; },
        async checks() {
          checksCalled += 1;
          return [{ name: 'ci', status: 'completed', conclusion: 'success', runId: 'ci-1' }];
        },
      },
    };
    const lane = {
      id: 0,
      issue: 1358,
      title: 'Pushed green',
      stage: 'pr',
      pr: 1359,
      head: 'sha-pushed',
      fixRound: 1,
      failedRounds: 0,
    };
    await reconcile(rt, lane);
    assert.equal(checksCalled, 1);
    assert.equal(lane.stage, 'review');
    assert.equal(lane.head, 'sha-pushed');
  }

  // 2. Pushed commit (lane.head === pr.headSha) in 'local-check' stage with red CI -> 'fix'
  {
    const issue = { number: 1358, title: 'Pushed red', body: '', labels: ['ss:wip'], state: 'open' };
    const pr = {
      number: 1359,
      branch: 'ss/1358',
      headSha: 'sha-pushed',
      merged: false,
      body: '',
      mergeable: 'MERGEABLE',
      mergeStateStatus: 'CLEAN',
    };
    let checksCalled = 0;
    const rt = {
      config,
      forge: {
        async listIssues() { return [issue]; },
        async findPull(branch) { return branch === 'ss/1358' ? pr : null; },
        async checks() {
          checksCalled += 1;
          return [{ name: 'ci', status: 'completed', conclusion: 'failure', runId: 'ci-1' }];
        },
        async failedLog() { return 'test failed'; },
      },
      recordCheckFailure() { return { sig: 'sig-1', repeated: false }; },
      sameFailureReason(fixRound, sig) { return `same ${fixRound} ${sig}`; },
      async blockLane() { throw new Error('unexpected blockLane'); },
    };
    const lane = {
      id: 0,
      issue: 1358,
      title: 'Pushed red',
      stage: 'local-check',
      pr: 1359,
      head: 'sha-pushed',
      fixRound: 0,
      failedRounds: 0,
    };
    await reconcile(rt, lane);
    assert.equal(checksCalled, 1);
    assert.equal(lane.stage, 'fix');
    assert.equal(lane.fixRound, 1);
    assert.equal(lane.head, 'sha-pushed');
  }

  // 3. Merged PR still releases lane even when stage is local-check and head differs
  {
    const issue = { number: 1358, title: 'Merged PR', body: '', labels: ['ss:wip'], state: 'open' };
    const pr = {
      number: 1359,
      branch: 'ss/1358',
      headSha: 'sha-remote',
      merged: true,
      body: '',
      mergeable: 'MERGEABLE',
      mergeStateStatus: 'CLEAN',
    };
    const rt = {
      config,
      forge: {
        async listIssues() { return [issue]; },
        async findPull(branch) { return branch === 'ss/1358' ? pr : null; },
        async addLabels() {},
        async removeLabels() {},
      },
    };
    const lane = emptyState(1).lanes[0];
    lane.issue = 1358;
    lane.title = 'Merged PR';
    lane.stage = 'local-check';
    lane.head = 'sha-local';
    await reconcile(rt, lane);
    assert.equal(lane.issue, null);
    assert.equal(lane.stage, 'idle');
  }

  // 4. Closed issue still releases lane even when stage is pr and head differs
  {
    const issue = { number: 1358, title: 'Closed issue', body: '', labels: ['ss:wip'], state: 'closed' };
    const rt = {
      config,
      forge: {
        async listIssues() { return [issue]; },
        async addLabels() {},
        async removeLabels() {},
      },
    };
    const lane = emptyState(1).lanes[0];
    lane.issue = 1358;
    lane.title = 'Closed issue';
    lane.stage = 'pr';
    lane.head = 'sha-local';
    await reconcile(rt, lane);
    assert.equal(lane.issue, null);
    assert.equal(lane.stage, 'idle');
  }
});

test('block() removes ss:wip and legacy labels individually even when removing ss:go throws', async () => {
  const issue = {
    number: 1370,
    title: 'Blocked label isolation',
    body: '',
    labels: ['ss:wip', 'ss:go', 'rt:wip', 'rt:go'],
    state: 'open',
  };
  const removeCalls = [];
  const addedLabels = [];
  const comments = [];

  const forge = {
    async addLabels(_n, labels) {
      addedLabels.push(...labels);
      for (const l of labels) if (!issue.labels.includes(l)) issue.labels.push(l);
    },
    async removeLabels(_n, labels) {
      removeCalls.push([...labels]);
      if (labels.includes('ss:go')) {
        throw new Error("label 'ss:go' not found");
      }
      issue.labels = issue.labels.filter((l) => !labels.includes(l));
    },
    async comment(_n, body) {
      comments.push(body);
    },
  };

  const lane = emptyState(1).lanes[0];
  lane.issue = 1370;
  lane.title = 'Blocked label isolation';
  lane.stage = 'implement';

  await block(forge, lane, 'probe failure');

  assert.deepEqual(addedLabels, ['ss:blocked']);
  assert.deepEqual(removeCalls, [['ss:wip'], ['ss:go'], ['rt:wip'], ['rt:go']]);
  assert.equal(issue.labels.includes('ss:blocked'), true);
  assert.equal(issue.labels.includes('ss:wip'), false);
  assert.equal(issue.labels.includes('rt:wip'), false);
  assert.equal(issue.labels.includes('rt:go'), false);
  assert.equal(issue.labels.includes('ss:go'), true);
  assert.match(comments[0], /^<!-- ss:note -->\nprobe failure\n$/);
});

test('applyQuota() clears cache and re-probes within 5 minutes after adapter.usage() throws', async () => {
  const config = makeConfig();
  const state = emptyState(1);
  state.usageCache = { fiveHourRemaining: 90, weeklyRemaining: 90, fiveHourReset: null, weeklyReset: null };
  state.usageCheckedAt = null;

  let now = 1_700_000_000_000;
  let usageCalls = 0;
  let shouldThrow = true;
  const logs = [];

  const deps = {
    config,
    state,
    spawn: makeSpawn(),
    createHarness: () => ({
      name: 'fake',
      supportsJsonSchema: false,
      async run() { throw new Error('unused'); },
      async usage() {
        usageCalls += 1;
        if (shouldThrow) throw new Error('usage command failed');
        return { fiveHourRemaining: 80, weeklyRemaining: 85, fiveHourReset: null, weeklyReset: null };
      },
    }),
  };

  // Cycle 1: probe throws -> paused, cache cleared so next cycle will re-probe
  const paused1 = await applyQuota(deps, () => now, (line) => logs.push(line));
  assert.equal(paused1, true);
  assert.equal(usageCalls, 1);
  assert.equal(state.usageCheckedAt, null);
  assert.equal(state.usageCache, null);
  assert.match(state.pauseReason ?? '', /usage probe failed: usage command failed/);

  // Cycle 2 (1 minute later, within 5-minute cache window): must re-probe, not unpause from stale/null cache
  now += 60_000;
  const paused2 = await applyQuota(deps, () => now, (line) => logs.push(line));
  assert.equal(paused2, true);
  assert.equal(usageCalls, 2);
  assert.equal(state.usageCheckedAt, null);
  assert.equal(state.usageCache, null);

  // Cycle 3 (2 minutes later, still within 5-minute window): probe succeeds -> unpauses and caches
  now += 60_000;
  shouldThrow = false;
  const paused3 = await applyQuota(deps, () => now, (line) => logs.push(line));
  assert.equal(paused3, false);
  assert.equal(usageCalls, 3);
  assert.equal(state.pauseReason, null);
  assert.equal(state.pauseUntil, null);
  assert.equal(state.usageCheckedAt, new Date(now).toISOString());
  assert.deepEqual(state.usageCache, {
    fiveHourRemaining: 80,
    weeklyRemaining: 85,
    fiveHourReset: null,
    weeklyReset: null,
  });
});

test('openPr() preserves pushed worktree head SHA over stale pr.headSha and falls back only when lane.head is empty', async () => {
  const issue = {
    number: 1377,
    title: 'Keep pushed head SHA',
    body: 'Files: runtime/lanes/stages-pr.ts\n',
    labels: ['ss:go', 'ss:wip'],
    state: 'open',
  };
  const pr = {
    number: 1378,
    branch: 'ss/1377',
    headSha: 'sha-stale-api',
    merged: false,
    body: 'Closes #1377\n',
  };

  let gitHead = 'sha-pushed-new';
  const makeRt = () => ({
    deps: {},
    config: makeConfig(),
    forge: {
      async listIssues() { return [issue]; },
      async findPull(branch) { return branch === 'ss/1377' ? pr : null; },
      async defaultBranch() { return 'main'; },
      async openPull() { throw new Error('unexpected openPull'); },
    },
    git: {
      async ensureWorktree() { return '/tmp/wt-1377'; },
      async diff() { return 'diff --git a/runtime/lanes/stages-pr.ts b/runtime/lanes/stages-pr.ts\n+ok\n'; },
      async pushLane() {},
      async head() { return gitHead; },
    },
  });

  // Case 1: pushed head is non-empty -> must not be overwritten by stale pr.headSha
  const lane1 = {
    ...emptyState(1).lanes[0],
    issue: 1377,
    title: issue.title,
    stage: 'pr',
    pr: 1378,
    head: 'sha-old',
  };
  const step1 = await openPr(makeRt(), lane1);
  assert.equal(step1, 'continue');
  assert.equal(lane1.stage, 'ci-wait');
  assert.equal(lane1.pr, 1378);
  assert.equal(lane1.head, 'sha-pushed-new');

  // Case 2: git.head() returns empty string -> falls back to pr.headSha
  gitHead = '';
  const lane2 = {
    ...emptyState(1).lanes[0],
    issue: 1377,
    title: issue.title,
    stage: 'pr',
    pr: 1378,
    head: null,
  };
  const step2 = await openPr(makeRt(), lane2);
  assert.equal(step2, 'continue');
  assert.equal(lane2.stage, 'ci-wait');
  assert.equal(lane2.head, 'sha-stale-api');
});

test('merge() logs error and still releases lane when defaultHead() throws after forge.merge() succeeds', async () => {
  const config = makeConfig();
  config.pinAfterMerge = true;
  const state = emptyState(1);
  const issue = {
    number: 1377,
    title: 'Release lane on defaultHead failure',
    body: 'Files: runtime/lanes/stages-pr.ts\n',
    labels: ['ss:go', 'ss:wip'],
    state: 'open',
  };
  const pr = {
    number: 1378,
    branch: 'ss/1377',
    headSha: 'sha-pushed',
    merged: false,
    body: 'Closes #1377\n',
  };
  const lane = state.lanes[0];
  lane.issue = 1377;
  lane.title = issue.title;
  lane.stage = 'merge';
  lane.pr = 1378;
  lane.head = 'sha-pushed';
  lane.reviewedHead = 'sha-pushed';

  const logs = [];
  const removedLabels = [];
  let mergeCalled = 0;

  const rt = {
    deps: {},
    config,
    state,
    log(line) { logs.push(line); },
    forge: {
      async listIssues() { return [issue]; },
      async findPull(branch) { return branch === 'ss/1377' ? pr : null; },
      async defaultBranch() { return 'main'; },
      async merge(num) {
        mergeCalled += 1;
        if (num === 1378) pr.merged = true;
      },
      async defaultHead() { throw new Error('github 502 bad gateway'); },
      async removeLabels(_issue, labels) {
        removedLabels.push(...labels);
        issue.labels = issue.labels.filter((l) => !labels.includes(l));
      },
      async addLabels() {},
    },
    git: {
      async ensureWorktree() { return '/tmp/wt-1377'; },
      async head() { return 'sha-pushed'; },
      async updateFromDefault() { return { status: 'clean', head: 'sha-pushed' }; },
    },
  };

  const step = await merge(rt, lane);
  assert.equal(step, 'stop');
  assert.equal(mergeCalled, 1);
  assert.equal(pr.merged, true);
  assert.equal(state.pendingPin, null);
  assert.equal(state.pendingPinIssue, null);
  assert.equal(logs.length, 1);
  assert.match(logs[0], /defaultHead\(\) failed after merge #1377: github 502 bad gateway/);
  assert.equal(lane.issue, null);
  assert.equal(lane.pr, null);
  assert.equal(lane.head, null);
  assert.equal(lane.stage, 'idle');
  assert.equal(removedLabels.includes('ss:wip'), true);
});

test('runLaneCycle save() recovers after a transient deps.save() rejection without poisoning later saves', async () => {
  const config = makeConfig();
  const state = emptyState(1);
  const lane = state.lanes[0];
  lane.issue = 1387;
  lane.title = 'Recover save chain';
  lane.stage = 'ci-wait';
  lane.pr = 500;
  lane.head = 'sha-1387';

  const issue = {
    number: 1387,
    title: 'Recover save chain',
    body: 'Files: runtime/lanes.ts\n',
    labels: ['ss:go', 'ss:wip'],
    state: 'open',
  };
  const pr = {
    number: 500,
    branch: 'ss/1387',
    headSha: 'sha-1387',
    merged: false,
    body: 'Closes #1387\n',
  };

  let saveAttempts = 0;
  const logs = [];

  const result = await runLaneCycle({
    config,
    state,
    log(line) { logs.push(line); },
    async save() {
      saveAttempts += 1;
      if (saveAttempts === 3) {
        throw new Error('transient disk error');
      }
    },
    forge: {
      async listIssues() { return [issue]; },
      async findPull(branch) { return branch === 'ss/1387' ? pr : null; },
      async checks() { return [{ name: 'ci', status: 'in_progress', conclusion: null }]; },
      async listComments() { return []; },
    },
    git: {},
  });

  assert.deepEqual(result, { restart: false });
  assert.equal(saveAttempts, 4);
  assert.equal(lane.alive, false);
  assert.equal(lane.lastLog, 'transient disk error');
  assert.equal(logs.includes('transient disk error'), true);
});

test('tryRecoverGreenPull() leaves lane.pr and lane.head unchanged when recovery is declined, and updates them when green and mergeable', async () => {
  const config = makeConfig();
  let checks = [{ name: 'ci', status: 'completed', conclusion: 'failure' }];
  let pr = {
    number: 99,
    branch: 'ss/1387',
    headSha: 'sha-pr-old',
    merged: false,
    body: 'Closes #1387\n',
    mergeable: 'MERGEABLE',
    mergeStateStatus: 'CLEAN',
  };

  const rt = {
    deps: {},
    config,
    forge: {
      async findPull(branch) { return branch === 'ss/1387' ? pr : null; },
      async checks() { return checks; },
    },
    git: {},
  };

  // Case 1: PR checks are red -> declined, lane.pr and lane.head stay untouched
  const laneRed = {
    ...emptyState(1).lanes[0],
    issue: 1387,
    stage: 'local-check',
    pr: null,
    head: 'sha-local-unpushed',
  };
  assert.equal(await tryRecoverGreenPull(rt, laneRed), null);
  assert.equal(laneRed.pr, null);
  assert.equal(laneRed.head, 'sha-local-unpushed');
  assert.equal(laneRed.stage, 'local-check');

  // Case 2: PR checks are green but PR is conflicting -> declined, lane.pr and lane.head stay untouched
  checks = [{ name: 'ci', status: 'completed', conclusion: 'success' }];
  pr = { ...pr, mergeable: 'CONFLICTING', mergeStateStatus: 'DIRTY' };
  const laneConflict = {
    ...emptyState(1).lanes[0],
    issue: 1387,
    stage: 'fix',
    pr: 10,
    head: 'sha-local-unpushed',
  };
  assert.equal(await tryRecoverGreenPull(rt, laneConflict), null);
  assert.equal(laneConflict.pr, 10);
  assert.equal(laneConflict.head, 'sha-local-unpushed');
  assert.equal(laneConflict.stage, 'fix');

  // Case 3: PR checks are green and PR is mergeable -> recovered, lane.pr and lane.head updated
  pr = { ...pr, headSha: 'sha-pr-new', mergeable: 'MERGEABLE', mergeStateStatus: 'CLEAN' };
  const laneGreen = {
    ...emptyState(1).lanes[0],
    issue: 1387,
    stage: 'local-check',
    pr: null,
    head: 'sha-local-unpushed',
  };
  assert.equal(await tryRecoverGreenPull(rt, laneGreen), 'continue');
  assert.equal(laneGreen.pr, 99);
  assert.equal(laneGreen.head, 'sha-pr-new');
  assert.equal(laneGreen.stage, 'review');
  assert.equal(laneGreen.lastLog, 'recovered green PR #99');
});

function freshUsage(state) {
  state.usageCheckedAt = new Date().toISOString();
  state.usageCache = null;
  return state;
}

function idleForge(issues = []) {
  return {
    async listIssues() { return issues; },
    async listComments() { return []; },
    async addLabels() {},
    async removeLabels() {},
    async comment() {},
    async findPull() { return null; },
  };
}

test('runLaneCycle skips claims when checkCommand is whitespace-only', async () => {
  const config = makeConfig();
  config.checkCommand = ' \n\t ';
  const state = freshUsage(emptyState(1));
  const logs = [];
  let addLabels = 0;
  const issue = { number: 1675, title: 'Do not claim', body: '', labels: ['ss:go'], state: 'open' };

  await runLaneCycle({
    config,
    state,
    log(line) { logs.push(line); },
    save: async () => {},
    forge: {
      async listIssues() { return [issue]; },
      async addLabels() { addLabels += 1; },
    },
    git: {},
  });

  assert.equal(addLabels, 0);
  assert.equal(state.lanes[0].issue, null);
  assert.equal(logs.includes('skipping claims: check command is empty'), true);
});

test('runLaneCycle falls back to Date.now() when deps.now() is non-finite', async () => {
  const config = makeConfig();
  const state = freshUsage(emptyState(1));
  const issue = { number: 1676, title: 'Clock', body: '', labels: ['ss:go'], state: 'open' };
  const before = Date.now();

  await runLaneCycle({
    config,
    state,
    now: () => Number.NaN,
    save: async () => {},
    forge: {
      async listIssues() { return [issue]; },
      async addLabels(_n, labels) {
        for (const label of labels) if (!issue.labels.includes(label)) issue.labels.push(label);
      },
    },
    git: {},
  });

  const started = Date.parse(state.lanes[0].startedAt);
  assert.equal(Number.isFinite(started), true);
  assert.equal(started >= before, true);
  assert.equal(started <= Date.now(), true);
  assert.equal(state.lanes[0].issue, 1676);

  const stateInf = freshUsage(emptyState(1));
  const beforeInf = Date.now();
  await runLaneCycle({
    config,
    state: stateInf,
    now: () => Number.POSITIVE_INFINITY,
    save: async () => {},
    forge: {
      async listIssues() { return [{ ...issue, labels: ['ss:go'] }]; },
      async addLabels() {},
    },
    git: {},
  });
  const startedInf = Date.parse(stateInf.lanes[0].startedAt);
  assert.equal(Number.isFinite(startedInf), true);
  assert.equal(startedInf >= beforeInf, true);
});

test('runLaneCycle ignores whitespace-only pendingPin and clears pendingPinIssue after installing a trimmed pin', async () => {
  const config = makeConfig();
  config.pinAfterMerge = true;
  const state = freshUsage(emptyState(1));
  state.pendingPin = '   ';
  state.pendingPinIssue = 77;
  const installed = [];
  const logs = [];
  const deps = {
    config,
    save: async () => {},
    log(line) { logs.push(line); },
    forge: idleForge(),
    git: {},
    installPin: async (sha) => { installed.push(sha); },
  };

  const skipped = await runLaneCycle({ ...deps, state });
  assert.deepEqual(skipped, { restart: false });
  assert.deepEqual(installed, []);
  assert.equal(state.pendingPin, '   ');
  assert.equal(state.pendingPinIssue, 77);

  state.pendingPin = '  abcdef  ';
  const installedPin = await runLaneCycle({ ...deps, state });
  assert.deepEqual(installedPin, { restart: true });
  assert.deepEqual(installed, ['abcdef']);
  assert.equal(state.pendingPin, null);
  assert.equal(state.pendingPinIssue, null);
  assert.equal(logs.includes('installed pin abcdef'), true);
});

test('runProjectCycle uses deps.createHarness and falls back to implementer on whitespace-only splitter harness', async () => {
  const config = makeConfig();
  config.roles.implementer = { harness: 'impl-harness', model: 'impl-model', command: 'impl-cmd', effort: 'low' };
  config.roles.splitter = { harness: '   ', model: 'splitter-model', command: 'splitter-cmd', effort: 'high' };
  const calls = [];
  const state = freshUsage(emptyState(1));
  const deps = {
    config,
    state,
    checkout: '/tmp/ss-1675',
    save: async () => {},
    forge: idleForge(),
    git: {},
    spawn: makeSpawn(),
    createHarness(input) {
      calls.push(input.role);
      return { name: 'fake', supportsJsonSchema: false, async run() { throw new Error('unused'); } };
    },
  };

  await runProjectCycle(deps);
  assert.equal(calls.length, 1);
  assert.equal(calls[0], config.roles.implementer);
  assert.equal(calls[0].harness, 'impl-harness');

  calls.length = 0;
  config.roles.splitter = { harness: 'split-harness', model: 'splitter-model', command: 'splitter-cmd', effort: 'high' };
  await runProjectCycle(deps);
  assert.equal(calls.length, 1);
  assert.equal(calls[0], config.roles.splitter);
  assert.equal(calls[0].harness, 'split-harness');
});

test('runProjectCycle falls back to Date.now() when deps.now() is non-finite and still settles expired asks', async () => {
  const config = makeConfig();
  const state = freshUsage(emptyState(1));
  const issue = { number: 1677, title: 'Expired ask', body: '', labels: ['ss:ask'], state: 'open' };
  const posted = [];
  const removed = [];

  await runProjectCycle({
    config,
    state,
    checkout: '/tmp/ss-1675',
    now: () => Number.NaN,
    save: async () => {},
    spawn: makeSpawn(),
    createHarness() {
      return { name: 'fake', supportsJsonSchema: false, async run() { throw new Error('unused'); } };
    },
    git: {},
    forge: {
      async listIssues() { return [issue]; },
      async listComments() {
        return [{
          body: 'Question: Ship it?\nOptions: yes | no\nDefault: yes\nTimeout: 1s\n',
          createdAt: '2020-01-01T00:00:00.000Z',
        }];
      },
      async comment(_n, body) { posted.push(body); },
      async removeLabels(_n, labels) {
        removed.push(...labels);
        issue.labels = issue.labels.filter((label) => !labels.includes(label));
      },
      async addLabels() {},
    },
  });

  assert.equal(posted.length, 1);
  assert.match(posted[0], /^Resolved: default\nyes$/);
  assert.equal(removed.includes('ss:ask'), true);
  assert.equal(issue.labels.includes('ss:ask'), false);
  assert.equal(state.lanes[0].issue, null);
});
