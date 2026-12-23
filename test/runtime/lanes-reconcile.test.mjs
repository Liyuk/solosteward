import test from 'node:test';
import assert from 'node:assert/strict';
import { needIssue, reconcile, tryRecoverGreenPull, worktreeFor } from '../../runtime/lanes/reconcile.ts';

function makeLane(overrides = {}) {
  return {
    id: 0,
    issue: 42,
    title: 'Test issue',
    stage: 'ci-wait',
    fixRound: 0,
    failedRounds: 0,
    startedAt: '2026-01-01T00:00:00.000Z',
    lastLog: '',
    alive: true,
    pr: null,
    head: null,
    reviewedHead: null,
    writerRunId: null,
    reviewRunId: null,
    tokens: [],
    ciReruns: 0,
    ciRerunHead: null,
    ...overrides,
  };
}

function makeIssue(overrides = {}) {
  return {
    number: 42,
    title: 'Test issue',
    body: '',
    labels: ['ss:wip'],
    state: 'open',
    ...overrides,
  };
}

function makePull(overrides = {}) {
  return {
    number: 99,
    branch: 'ss/42',
    headSha: 'abc123',
    merged: false,
    body: 'Closes #42',
    mergeable: true,
    mergeStateStatus: 'CLEAN',
    ...overrides,
  };
}

function makeRuntime({
  issues = [makeIssue()],
  pull = null,
  checks = [],
  maxFixRounds = 3,
  requiredChecks = [],
  ahead = false,
  recordCheckFailureResult = { sig: 'sig-1', repeated: false },
} = {}) {
  const calls = {
    listIssues: 0,
    findPull: [],
    checks: [],
    removeWorktree: [],
    ensureWorktree: [],
    recordFailure: [],
    recordCheckFailure: [],
    blockLane: [],
    removedLabels: [],
    comments: [],
  };

  const forge = {
    async listIssues() {
      calls.listIssues += 1;
      return issues;
    },
    async addLabels() {},
    async removeLabels(issue, labels) {
      calls.removedLabels.push({ issue, labels });
    },
    async comment(issue, body) {
      calls.comments.push({ issue, body });
    },
    async listComments() { return []; },
    async closeIssue() {},
    async findPull(branch) {
      calls.findPull.push(branch);
      return pull;
    },
    async openPull() { return { number: 1 }; },
    async checks(sha) {
      calls.checks.push(sha);
      return checks;
    },
    async failedLog() { return ''; },
    async merge() {},
    async defaultBranch() { return 'main'; },
    async defaultHead() { return 'deadbeef'; },
    async createIssue() { return { number: 1 }; },
    async diff() { return ''; },
  };

  const git = {
    async ensureWorktree(issue, branch) {
      calls.ensureWorktree.push({ issue, branch });
      return `/tmp/wt/${issue}`;
    },
    async removeWorktree(issue, branch) {
      calls.removeWorktree.push({ issue, branch });
    },
    async head() { return 'abc123'; },
    async ahead() { return ahead; },
    async changedFiles() { return []; },
    async commitAll() { return 'abc123'; },
    async diff() { return ''; },
    async pushLane() {},
    async updateFromDefault() { return { status: 'clean', head: 'abc123' }; },
    async status() { return { dirty: [], stat: '' }; },
  };

  const rt = {
    deps: {},
    config: {
      requiredChecks,
      maxFixRounds,
      roles: {},
      sensitivePaths: [],
    },
    forge,
    git,
    state: { lanes: [] },
    excerpts: new Map(),
    nowMs: () => Date.UTC(2026, 3, 1, 12, 0, 0),
    log: () => {},
    save: async () => {},
    async blockLane(lane, reason) {
      calls.blockLane.push({ issue: lane.issue, reason });
    },
    async safeHead() { return null; },
    sameFailureReason(fixRound, sig) { return `same failure round ${fixRound} (${sig})`; },
    recordFailure(lane, stage, kind, rawExcerpt) {
      calls.recordFailure.push({ stage, kind, rawExcerpt });
      return 'fail-sig';
    },
    recordCheckFailure(lane, stage, kind, rawExcerpt) {
      calls.recordCheckFailure.push({ stage, kind, rawExcerpt });
      return recordCheckFailureResult;
    },
    async recordReceipt() {},
    effectiveModel() { return 'mock-1'; },
    harnessFor() { throw new Error('not used'); },
  };

  return { rt, calls };
}

test('reconcile() handles blank or whitespace pr.headSha without querying checks or matching reviewedHead', async () => {
  for (const blankSha of ['', '   \t\n  ']) {
    const lane = makeLane({
      stage: 'review',
      head: 'prev-head',
      reviewedHead: blankSha,
    });
    const { rt, calls } = makeRuntime({
      pull: makePull({ number: 77, headSha: blankSha }),
      checks: [{ name: 'test', status: 'completed', conclusion: 'success' }],
    });

    await reconcile(rt, lane);

    assert.equal(lane.pr, 77);
    assert.equal(lane.stage, 'ci-wait');
    assert.equal(lane.head, 'prev-head');
    assert.deepEqual(calls.checks, []);
  }
});

test('reconcile() trims pr.headSha before comparing, storing, querying checks, and matching reviewedHead', async () => {
  const lane = makeLane({
    stage: 'pr',
    head: 'abc123',
    reviewedHead: 'abc123',
    lastFailure: { stage: 'ci-wait', kind: 'ci-red', sig: 'old', count: 1 },
  });
  const { rt, calls } = makeRuntime({
    pull: makePull({ number: 88, headSha: '  abc123  ' }),
    checks: [{ name: 'test', status: 'completed', conclusion: 'success' }],
  });

  await reconcile(rt, lane);

  assert.equal(lane.pr, 88);
  assert.equal(lane.head, 'abc123');
  assert.deepEqual(calls.checks, ['abc123']);
  assert.equal(lane.stage, 'merge');
  assert.equal(lane.lastFailure, undefined);
});

test('tryRecoverGreenPull() returns null for blank or whitespace pr.headSha without querying checks', async () => {
  for (const blankSha of ['', '   ']) {
    const lane = makeLane({ head: 'prev-head', reviewedHead: blankSha });
    const { rt, calls } = makeRuntime({
      pull: makePull({ headSha: blankSha }),
      checks: [{ name: 'test', status: 'completed', conclusion: 'success' }],
    });

    const step = await tryRecoverGreenPull(rt, lane);

    assert.equal(step, null);
    assert.equal(lane.head, 'prev-head');
    assert.deepEqual(calls.checks, []);
  }
});

test('tryRecoverGreenPull() trims pr.headSha before checking and storing', async () => {
  const lane = makeLane({ reviewedHead: 'deadbeef' });
  const { rt, calls } = makeRuntime({
    pull: makePull({ number: 55, headSha: '  deadbeef\n' }),
    checks: [{ name: 'test', status: 'completed', conclusion: 'success' }],
  });

  const step = await tryRecoverGreenPull(rt, lane);

  assert.equal(step, 'continue');
  assert.equal(lane.pr, 55);
  assert.equal(lane.head, 'deadbeef');
  assert.equal(lane.stage, 'merge');
  assert.deepEqual(calls.checks, ['deadbeef']);
});

test('reconcile() and tryRecoverGreenPull() fall back to laneBranch on whitespace-only pr.branch', async () => {
  {
    const lane = makeLane({ issue: 42 });
    const { rt, calls } = makeRuntime({
      pull: makePull({ branch: '   \t ', merged: true }),
    });

    await reconcile(rt, lane);

    assert.deepEqual(calls.removeWorktree, [{ issue: 42, branch: 'ss/42' }]);
  }

  {
    const lane = makeLane({ issue: 42 });
    const { rt, calls } = makeRuntime({
      pull: makePull({ branch: '   ', merged: true }),
    });

    const step = await tryRecoverGreenPull(rt, lane);

    assert.equal(step, 'stop');
    assert.deepEqual(calls.removeWorktree, [{ issue: 42, branch: 'ss/42' }]);
  }
});

test('reconcile() normalizes non-finite and negative fixRound and failedRounds', async () => {
  const badValues = [NaN, -3, Infinity, -Infinity];
  for (const bad of badValues) {
    const lane = makeLane({
      stage: 'ci-wait',
      fixRound: bad,
      failedRounds: bad,
    });
    const { rt, calls } = makeRuntime({
      pull: makePull({ headSha: 'abc123' }),
      checks: [{ name: 'test', status: 'completed', conclusion: 'failure' }],
      requiredChecks: ['test'],
      maxFixRounds: 1,
    });

    await reconcile(rt, lane);

    assert.equal(lane.fixRound, 1, `expected normalized fixRound+1 for ${String(bad)}`);
    assert.equal(lane.failedRounds, 0, `expected normalized failedRounds for ${String(bad)}`);
    assert.equal(Number.isNaN(lane.fixRound), false);
    assert.equal(Number.isNaN(lane.failedRounds), false);
    assert.equal(lane.stage, 'fix');
    assert.equal(calls.recordCheckFailure.length, 1);
    assert.equal(calls.recordFailure.length, 0);
  }
});

test('reconcile() guards invalid lane.issue values without calling forge.listIssues', async () => {
  const invalidIssues = [null, undefined, 0, -1, 1.5, NaN, Infinity, -Infinity];
  for (const badIssue of invalidIssues) {
    const lane = makeLane({ issue: badIssue });
    const { rt, calls } = makeRuntime();

    await reconcile(rt, lane);

    assert.equal(calls.listIssues, 0, `expected no listIssues call for issue=${String(badIssue)}`);
  }
});

test('tryRecoverGreenPull() guards invalid lane.issue values without calling forge.findPull', async () => {
  const invalidIssues = [null, undefined, 0, -5, 2.7, NaN, Infinity];
  for (const badIssue of invalidIssues) {
    const lane = makeLane({ issue: badIssue });
    const { rt, calls } = makeRuntime({ pull: makePull() });

    const step = await tryRecoverGreenPull(rt, lane);

    assert.equal(step, null);
    assert.deepEqual(calls.findPull, [], `expected no findPull call for issue=${String(badIssue)}`);
  }
});

test('needIssue() guards invalid lane.issue values without calling forge.listIssues', async () => {
  const invalidIssues = [null, undefined, 0, -2, 3.14, NaN, Infinity];
  for (const badIssue of invalidIssues) {
    const lane = makeLane({ issue: badIssue });
    const { rt, calls } = makeRuntime();

    const issue = await needIssue(rt, lane);

    assert.equal(issue, null);
    assert.equal(calls.listIssues, 0, `expected no listIssues call for issue=${String(badIssue)}`);
  }
});

test('worktreeFor() throws a clear Error for missing, non-integer, or non-positive lane.issue', async () => {
  const invalidIssues = [null, undefined, 0, -3, 1.25, NaN, Infinity, -Infinity];
  for (const badIssue of invalidIssues) {
    const lane = makeLane({ issue: badIssue });
    const { rt, calls } = makeRuntime();

    await assert.rejects(
      () => worktreeFor(rt, lane),
      /Invalid lane issue/,
      `expected worktreeFor to reject for issue=${String(badIssue)}`,
    );
    assert.deepEqual(calls.findPull, []);
    assert.deepEqual(calls.ensureWorktree, []);
  }
});
