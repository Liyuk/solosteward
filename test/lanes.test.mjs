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
} from '../runtime/lanes.ts';
import { reconcile } from '../runtime/lanes/reconcile.ts';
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
