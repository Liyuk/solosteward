import test from 'node:test';
import assert from 'node:assert/strict';
import { blockOrRecover, needIssue, reconcile, tryRecoverGreenPull, worktreeFor } from '../../runtime/lanes/reconcile.ts';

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

const UNSAFE_INT = Number.MAX_SAFE_INTEGER + 1;

function throwingToString() {
  return {
    toString() { throw new TypeError('toString'); },
    valueOf() { throw new TypeError('valueOf'); },
  };
}

function redChecks() {
  return [{ name: 'test', status: 'completed', conclusion: 'failure', runId: 'run-1' }];
}

async function assertNoPayloadThrow(fn) {
  try {
    await fn();
  } catch (err) {
    assert.equal(err instanceof TypeError, false);
    assert.equal(err instanceof RangeError, false);
    throw err;
  }
}

test('reconcile(), tryRecoverGreenPull(), and needIssue() reject unsafe integer issues without forge calls', async () => {
  for (const badIssue of [UNSAFE_INT, 2 ** 53, Number.MIN_SAFE_INTEGER]) {
    {
      const lane = makeLane({ issue: badIssue });
      const { rt, calls } = makeRuntime();
      await reconcile(rt, lane);
      assert.equal(calls.listIssues, 0);
      assert.equal(lane.issue, badIssue);
    }
    {
      const lane = makeLane({ issue: badIssue });
      const { rt, calls } = makeRuntime({ pull: makePull() });
      assert.equal(await tryRecoverGreenPull(rt, lane), null);
      assert.deepEqual(calls.findPull, []);
    }
    {
      const lane = makeLane({ issue: badIssue });
      const { rt, calls } = makeRuntime();
      assert.equal(await needIssue(rt, lane), null);
      assert.equal(calls.listIssues, 0);
      assert.equal(lane.issue, badIssue);
    }
  }

  const lane = makeLane({ issue: Number.MAX_SAFE_INTEGER });
  const { rt, calls } = makeRuntime({ issues: [] });
  await reconcile(rt, lane);
  assert.equal(calls.listIssues, 1);
});

test('exported reconcile helpers tolerate nullish and non-object runtime, lane, forge, git, and config', async () => {
  const badValues = [null, undefined, 0, 'rt', true, Symbol('rt'), Object.create(null), [], throwingToString()];
  for (const bad of badValues) {
    await assertNoPayloadThrow(() => reconcile(bad, bad));
    assert.equal(await tryRecoverGreenPull(bad, bad), null);
    assert.equal(await needIssue(bad, bad), null);
    assert.equal(await blockOrRecover(bad, bad, 'reason'), 'stop');
    await assert.rejects(
      () => worktreeFor(bad, makeLane()),
      (err) => err instanceof Error && !(err instanceof TypeError) && !(err instanceof RangeError),
    );
  }

  const lane = makeLane();
  for (const forge of [null, undefined, 1, 'forge', Symbol('forge'), [], Object.create(null)]) {
    const { rt, calls } = makeRuntime();
    rt.forge = forge;
    await reconcile(rt, lane);
    assert.equal(calls.listIssues, 0);
    assert.equal(await tryRecoverGreenPull(rt, lane), null);
    assert.equal(await needIssue(rt, lane), null);
    assert.equal(lane.issue, 42);
  }

  {
    const { rt } = makeRuntime({ pull: makePull() });
    rt.forge.listIssues = Object.create(null);
    rt.forge.findPull = Symbol('find');
    rt.git = null;
    rt.config = null;
    await reconcile(rt, makeLane());
    assert.equal(await tryRecoverGreenPull(rt, makeLane()), null);
  }

  {
    const { rt, calls } = makeRuntime();
    Object.defineProperty(rt, 'forge', { get() { throw new TypeError('forge getter'); } });
    Object.defineProperty(rt, 'config', { get() { throw new RangeError('config getter'); } });
    await reconcile(rt, makeLane());
    assert.equal(calls.listIssues, 0);
  }
});

test('reconcile() and needIssue() ignore non-array listIssues payloads and nullish issue rows', async () => {
  for (const issues of [null, {}, 'issues', 1, Symbol('issues'), Object.create(null)]) {
    const lane = makeLane();
    const { rt, calls } = makeRuntime({ issues });
    await reconcile(rt, lane);
    assert.equal(lane.issue, 42);
    assert.deepEqual(calls.removeWorktree, []);

    const again = makeLane();
    const second = makeRuntime({ issues });
    assert.equal(await needIssue(second.rt, again), null);
    assert.equal(again.issue, 42);
  }

  const lane = makeLane();
  const { rt } = makeRuntime({
    issues: [null, undefined, 1, 'row', Symbol('row'), [], Object.create(null), { number: '42', state: 'open' }, { number: 42, state: 'closed' }],
  });
  await reconcile(rt, lane);
  assert.equal(lane.issue, null);
});

test('reconcile() and needIssue() sanitize issue labels and skip closed lanes when findPull throws a payload error', async () => {
  const labels = ['ss:complex', 1, null, '', '  ', 'bad\0label', Symbol('label'), Object.create(null), '  ss:wip  '];
  labels[5] = 'bad\0label'.replace('\\0', '\0');
  const lane = makeLane({ stage: 'idle', profile: 'standard' });
  const { rt, calls } = makeRuntime({
    pull: null,
    ahead: false,
    issues: [makeIssue({ labels, title: 'Kept', body: 'body', createdAt: '2026-01-02T00:00:00.000Z' })],
  });

  await reconcile(rt, lane);
  assert.equal(lane.profile, 'deep');
  assert.equal(lane.stage, 'implement');

  const open = makeLane();
  const looked = makeRuntime({ issues: [makeIssue({ labels, createdAt: 'when\0' })] });
  looked.rt.forge.listIssues = async () => [makeIssue({ labels, createdAt: 'when\0'.replace('\\0', '\0') })];
  const card = await needIssue(looked.rt, open);
  assert.deepEqual(card.labels, ['ss:complex', 'ss:wip']);
  assert.equal(card.createdAt, undefined);
  assert.equal(card.number, 42);

  const closed = makeLane();
  const broken = makeRuntime({ issues: [makeIssue({ state: 'closed' })] });
  broken.rt.forge.findPull = () => { throw new TypeError('findPull'); };
  assert.equal(await needIssue(broken.rt, closed), null);
  assert.equal(closed.issue, null);
  assert.deepEqual(broken.calls.removeWorktree, [{ issue: 42, branch: 'ss/42' }]);
  assert.equal(calls.listIssues > 0, true);
});

test('reconcile() falls back when defaultBranch() is blank, non-string, NUL, or missing', async () => {
  const badBranches = ['', '   \t', 'ma\0in', null, undefined, 1, Symbol('branch'), Object.create(null), []];
  badBranches[2] = 'ma\0in'.replace('\\0', '\0');
  for (const branch of badBranches) {
    const seen = [];
    const lane = makeLane({ stage: 'idle' });
    const { rt } = makeRuntime({ pull: null, ahead: true });
    rt.forge.defaultBranch = async () => branch;
    rt.git.ahead = async (_worktree, ref) => {
      seen.push(ref);
      return true;
    };
    await reconcile(rt, lane);
    assert.deepEqual(seen, ['origin/main']);
    assert.equal(lane.stage, 'local-check');
  }

  {
    const seen = [];
    const lane = makeLane({ stage: 'idle' });
    const { rt } = makeRuntime({ pull: null, ahead: true });
    rt.forge.defaultBranch = async () => '  develop  ';
    rt.git.ahead = async (_worktree, ref) => {
      seen.push(ref);
      return true;
    };
    await reconcile(rt, lane);
    assert.deepEqual(seen, ['origin/develop']);
  }

  {
    const lane = makeLane({ stage: 'idle' });
    const { rt, calls } = makeRuntime({ pull: null });
    rt.forge.defaultBranch = Object.create(null);
    rt.git = Symbol('git');
    await reconcile(rt, lane);
    assert.equal(lane.stage, 'idle');
    assert.deepEqual(calls.ensureWorktree, []);
  }

  {
    const lane = makeLane({ stage: 'idle' });
    const { rt } = makeRuntime({ pull: null, ahead: true });
    rt.forge.defaultBranch = () => { throw new TypeError('defaultBranch'); };
    const seen = [];
    rt.git.ahead = async (_worktree, ref) => {
      seen.push(ref);
      return true;
    };
    await reconcile(rt, lane);
    assert.deepEqual(seen, ['origin/main']);
  }
});

test('reconcile() and tryRecoverGreenPull() guard non-object PRs, unsafe PR numbers, and NUL branch or head SHA', async () => {
  for (const pull of [1, 'pr', Symbol('pr'), [], Object.create(null)]) {
    const lane = makeLane();
    const { rt, calls } = makeRuntime({ pull, checks: redChecks(), requiredChecks: ['test'] });
    await reconcile(rt, lane);
    assert.equal(lane.pr, null);
    assert.deepEqual(calls.checks, []);
    assert.equal(await tryRecoverGreenPull(rt, makeLane()), null);
  }

  const badNumbers = [0, -4, 1.5, NaN, Infinity, UNSAFE_INT, '99', Symbol('n'), Object.create(null), null];
  for (const number of badNumbers) {
    const lane = makeLane({ pr: 7 });
    const { rt, calls } = makeRuntime({
      pull: makePull({ number, headSha: 'abc123' }),
      checks: redChecks(),
      requiredChecks: ['test'],
    });
    await reconcile(rt, lane);
    assert.equal(lane.pr, 7);
    assert.deepEqual(calls.checks, []);

    const recover = makeLane({ lastLog: 'keep' });
    const recovery = makeRuntime({
      pull: makePull({ number, headSha: 'abc123' }),
      checks: [{ name: 'test', status: 'completed', conclusion: 'success' }],
    });
    assert.equal(await tryRecoverGreenPull(recovery.rt, recover), null);
    assert.equal(recover.lastLog, 'keep');
    assert.equal(recover.pr, null);
  }

  {
    const lane = makeLane();
    const nulSha = 'abc\0def'.replace('\\0', '\0');
    const nulBranch = 'ss/42\0'.replace('\\0', '\0');
    const { rt, calls } = makeRuntime({
      pull: makePull({ number: 77, branch: nulBranch, headSha: nulSha, merged: false }),
      checks: redChecks(),
      requiredChecks: ['test'],
    });
    await reconcile(rt, lane);
    assert.equal(lane.pr, 77);
    assert.equal(lane.stage, 'ci-wait');
    assert.equal(lane.head, null);
    assert.deepEqual(calls.checks, []);
  }

  {
    const lane = makeLane();
    const nulBranch = 'feat\0ure'.replace('\\0', '\0');
    const { rt, calls } = makeRuntime({
      pull: makePull({ branch: nulBranch, merged: true }),
    });
    await reconcile(rt, lane);
    assert.deepEqual(calls.removeWorktree, [{ issue: 42, branch: 'ss/42' }]);
    assert.equal(lane.issue, null);

    const recover = makeLane();
    const recovery = makeRuntime({ pull: makePull({ branch: nulBranch, merged: true, number: Symbol('n') }) });
    assert.equal(await tryRecoverGreenPull(recovery.rt, recover), 'stop');
    assert.deepEqual(recovery.calls.removeWorktree, [{ issue: 42, branch: 'ss/42' }]);
  }
});

test('reconcile() trims and ignores non-string lane.head and lane.reviewedHead values', async () => {
  {
    const lane = makeLane({ stage: 'local-check', head: '  abc123  ', reviewedHead: '  abc123 \n' });
    const { rt, calls } = makeRuntime({
      pull: makePull({ headSha: 'abc123' }),
      checks: [{ name: 'test', status: 'completed', conclusion: 'success' }],
    });
    await reconcile(rt, lane);
    assert.deepEqual(calls.checks, ['abc123']);
    assert.equal(lane.head, 'abc123');
    assert.equal(lane.stage, 'merge');
  }

  for (const head of [Symbol('head'), Object.create(null), throwingToString(), 1, null]) {
    const lane = makeLane({ stage: 'pr', head, reviewedHead: head });
    const { rt, calls } = makeRuntime({
      pull: makePull({ headSha: 'abc123' }),
      checks: [{ name: 'test', status: 'completed', conclusion: 'success' }],
    });
    await reconcile(rt, lane);
    assert.deepEqual(calls.checks, ['abc123']);
    assert.equal(lane.stage, 'review');
    assert.equal(lane.head, 'abc123');
  }

  const lane = makeLane({ stage: 'pr', head: '  local-sha  ' });
  const { rt, calls } = makeRuntime({ pull: makePull({ headSha: 'remote-sha' }) });
  await reconcile(rt, lane);
  assert.equal(lane.stage, 'pr');
  assert.equal(lane.head, '  local-sha  ');
  assert.deepEqual(calls.checks, []);
});

test('reconcile() guards malformed checks, config, maxFixRounds, and failure payloads', async () => {
  for (const checks of [null, undefined, {}, 'checks', 1, Symbol('checks'), Object.create(null)]) {
    const lane = makeLane();
    const { rt, calls } = makeRuntime({ pull: makePull(), checks, requiredChecks: ['test'] });
    await reconcile(rt, lane);
    assert.equal(lane.stage, 'ci-wait');
    assert.equal(calls.recordCheckFailure.length, 0);
  }

  {
    const lane = makeLane();
    const { rt } = makeRuntime({
      pull: makePull(),
      checks: [null, 1, 'check', Object.create(null), { name: Symbol('n'), status: 'completed', conclusion: 'failure' }],
      requiredChecks: ['test'],
    });
    await reconcile(rt, lane);
    assert.equal(lane.stage, 'ci-wait');
  }

  {
    const lane = makeLane();
    const { rt, calls } = makeRuntime({
      pull: makePull(),
      checks: [{ name: 'test', status: 'completed', conclusion: Symbol('no') }],
      requiredChecks: ['test'],
      maxFixRounds: 3,
    });
    await reconcile(rt, lane);
    assert.equal(calls.recordCheckFailure.length, 1);
    assert.equal(calls.recordCheckFailure[0].rawExcerpt, 'Check test (failed)');
    assert.equal(lane.stage, 'fix');
  }

  {
    const lane = makeLane();
    const { rt } = makeRuntime({ pull: makePull(), checks: redChecks(), requiredChecks: ['test'] });
    rt.config = null;
    await reconcile(rt, lane);
    assert.equal(lane.stage, 'ci-wait');
    assert.equal(lane.pr, 99);
  }

  {
    const lane = makeLane();
    const { rt } = makeRuntime({ pull: makePull(), checks: redChecks(), requiredChecks: ['test'] });
    rt.forge.checks = () => { throw new RangeError('checks'); };
    await reconcile(rt, lane);
    assert.equal(lane.stage, 'ci-wait');
  }

  const badRounds = [NaN, Infinity, -Infinity, -3, '3', Symbol('rounds'), Object.create(null), null];
  for (const maxFixRounds of badRounds) {
    const lane = makeLane({ fixRound: 4, failedRounds: 4 });
    const { rt, calls } = makeRuntime({
      pull: makePull(),
      checks: redChecks(),
      requiredChecks: ['test'],
      maxFixRounds,
    });
    await reconcile(rt, lane);
    assert.equal(calls.blockLane.length, 1);
    assert.equal(typeof calls.blockLane[0].reason, 'string');
    assert.match(calls.blockLane[0].reason, /CI stayed red after 0 fixer rounds/);
    assert.equal(lane.stage, 'ci-wait');
    assert.equal(lane.fixRound, 4);
  }

  {
    const lane = makeLane({ fixRound: 1 });
    const { rt, calls } = makeRuntime({
      pull: makePull(),
      checks: redChecks(),
      requiredChecks: ['test'],
    });
    delete rt.config.maxFixRounds;
    await reconcile(rt, lane);
    assert.equal(calls.blockLane.length, 1);
    assert.match(calls.blockLane[0].reason, /after 0 fixer rounds/);
    assert.equal(lane.stage, 'ci-wait');
  }

  for (const recordCheckFailureResult of [null, undefined, 1, 'sig', Symbol('sig'), Object.create(null), { sig: Symbol('sig'), repeated: 'yes' }]) {
    const lane = makeLane();
    const { rt, calls } = makeRuntime({
      pull: makePull(),
      checks: redChecks(),
      requiredChecks: ['test'],
      maxFixRounds: 3,
      recordCheckFailureResult,
    });
    await reconcile(rt, lane);
    assert.equal(lane.stage, 'fix');
    assert.equal(lane.fixRound, 1);
    assert.equal(calls.blockLane.length, 0);
  }

  {
    const lane = makeLane({ fixRound: 1, stage: 'ci-wait' });
    const { rt, calls } = makeRuntime({
      pull: makePull(),
      checks: redChecks(),
      requiredChecks: ['test'],
      maxFixRounds: 3,
      recordCheckFailureResult: { sig: Symbol('sig'), repeated: true },
    });
    rt.sameFailureReason = () => Object.create(null);
    await reconcile(rt, lane);
    assert.equal(calls.blockLane.length, 1);
    assert.equal(calls.blockLane[0].reason, '[object Object]');
  }

  {
    const lane = makeLane();
    const { rt } = makeRuntime({
      pull: makePull(),
      checks: redChecks(),
      requiredChecks: ['test'],
      maxFixRounds: 3,
    });
    rt.recordCheckFailure = () => { throw new TypeError('record'); };
    rt.recordFailure = () => { throw new TypeError('recordFailure'); };
    await reconcile(rt, lane);
    assert.equal(lane.stage, 'fix');
  }

  {
    const lane = makeLane();
    const { rt } = makeRuntime({ pull: makePull(), checks: redChecks(), requiredChecks: ['test'] });
    rt.forge.listIssues = async () => { throw new Error('network'); };
    await assert.rejects(() => reconcile(rt, lane), /network/);
  }
});

test('tryRecoverGreenPull() rejects malformed checks, mergeability, and missing methods without throwing', async () => {
  const lane = makeLane({ reviewedHead: Object.create(null), head: Symbol('head') });
  const { rt, calls } = makeRuntime({
    pull: makePull({ headSha: '  abc123  ', mergeable: Object.create(null), mergeStateStatus: Symbol('dirty') }),
    checks: [{ name: 'test', status: 'completed', conclusion: 'success' }],
  });
  assert.equal(await tryRecoverGreenPull(rt, lane), null);
  assert.equal(lane.pr, null);
  assert.equal(lane.lastLog, '');
  assert.deepEqual(calls.checks, ['abc123']);

  const missing = makeLane();
  const runtime = makeRuntime({ pull: makePull() });
  runtime.rt.forge.checks = null;
  runtime.rt.config = [];
  assert.equal(await tryRecoverGreenPull(runtime.rt, missing), null);
});

test('blockOrRecover() normalizes Symbol, null-prototype, and NUL reasons and guards missing runtime', async () => {
  {
    const lane = makeLane();
    const { rt, calls } = makeRuntime({ pull: null });
    assert.equal(await blockOrRecover(rt, lane, Symbol('why')), 'stop');
    assert.match(calls.blockLane[0].reason, /Symbol\(why\)/);
  }
  {
    const lane = makeLane();
    const { rt, calls } = makeRuntime({ pull: null });
    assert.equal(await blockOrRecover(rt, lane, Object.create(null)), 'stop');
    assert.equal(calls.blockLane[0].reason, '[object Object]');
  }
  {
    const lane = makeLane();
    const { rt, calls } = makeRuntime({ pull: null });
    await blockOrRecover(rt, lane, 'bad\0reason'.replace('\\0', '\0'));
    assert.equal(calls.blockLane[0].reason, 'badreason');
  }
  {
    const lane = makeLane();
    const { rt, calls } = makeRuntime({ pull: null });
    rt.blockLane = Object.create(null);
    assert.equal(await blockOrRecover(rt, lane, 'x'), 'stop');
    assert.deepEqual(calls.blockLane, []);
  }
  {
    const lane = makeLane({ reviewedHead: 'abc123' });
    const { rt, calls } = makeRuntime({
      pull: makePull({ number: 55, headSha: 'abc123' }),
      checks: [{ name: 'test', status: 'completed', conclusion: 'success' }],
    });
    assert.equal(await blockOrRecover(rt, lane, Symbol('ignored')), 'continue');
    assert.deepEqual(calls.blockLane, []);
    assert.equal(lane.lastLog, 'recovered green PR #55');
  }
});

test('worktreeFor() formats Symbol, null-prototype, and throwing issue values without TypeError', async () => {
  const cases = [
    [Symbol('nope'), /Symbol\(nope\)/],
    [Object.create(null), /\[object Object\]/],
    [throwingToString(), /\[object Object\]/],
  ];
  for (const [badIssue, pattern] of cases) {
    const { rt } = makeRuntime();
    await assert.rejects(
      () => worktreeFor(rt, makeLane({ issue: badIssue })),
      (err) => err instanceof Error && !(err instanceof TypeError) && !(err instanceof RangeError) && pattern.test(err.message),
    );
  }

  for (const lane of [null, undefined, Symbol('lane'), Object.create(null), []]) {
    const { rt } = makeRuntime();
    await assert.rejects(
      () => worktreeFor(rt, lane),
      (err) => err instanceof Error && !(err instanceof TypeError) && /Invalid lane issue/.test(err.message),
    );
  }

  {
    const { rt, calls } = makeRuntime();
    rt.forge.findPull = () => { throw new TypeError('findPull'); };
    assert.equal(await worktreeFor(rt, makeLane()), '/tmp/wt/42');
    assert.deepEqual(calls.ensureWorktree, [{ issue: 42, branch: 'ss/42' }]);
  }

  {
    const { rt } = makeRuntime();
    rt.git.ensureWorktree = () => { throw new TypeError('ensure'); };
    await assert.rejects(
      () => worktreeFor(rt, makeLane()),
      (err) => err instanceof Error && !(err instanceof TypeError) && /ensureWorktree failed/.test(err.message),
    );
  }

  {
    const { rt } = makeRuntime();
    rt.git.ensureWorktree = () => { throw new RangeError('ensure'); };
    await assert.rejects(() => worktreeFor(rt, makeLane()), /ensureWorktree failed/);
  }

  {
    const { rt } = makeRuntime();
    rt.git = null;
    await assert.rejects(() => worktreeFor(rt, makeLane()), /ensureWorktree is unavailable/);
  }

  {
    const { rt } = makeRuntime();
    rt.git.ensureWorktree = async () => 'bad\0path'.replace('\\0', '\0');
    await assert.rejects(
      () => worktreeFor(rt, makeLane()),
      (err) => err instanceof Error && !(err instanceof TypeError) && /invalid path/.test(err.message),
    );
  }
});
