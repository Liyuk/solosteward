import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { failCheck, fix, implement, localCheck } from '../../runtime/lanes/stages-dev.ts';

function makeMockSpawn({ code = 0, stdout = '', stderr = '', calls = [] } = {}) {
  return (cmd, args) => {
    calls.push({ cmd, args });
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.stdin = { end() {} };
    child.kill = () => {};
    queueMicrotask(() => {
      if (stdout) child.stdout.emit('data', Buffer.from(stdout));
      if (stderr) child.stderr.emit('data', Buffer.from(stderr));
      child.emit('close', code);
    });
    return child;
  };
}

function makeIssue(overrides = {}) {
  return {
    number: 42,
    title: 'Fix edge cases',
    body: '- [ ] handle edge cases',
    labels: [],
    state: 'open',
    ...overrides,
  };
}

function makeLane(overrides = {}) {
  return {
    id: 'lane-1',
    issue: 42,
    pr: null,
    branch: 'ss/42',
    head: 'abc1234',
    reviewedHead: null,
    stage: 'implement',
    fixRound: 0,
    failedRounds: 0,
    ciReruns: 0,
    ciRerunHead: null,
    tokens: [],
    lastLog: '',
    ...overrides,
  };
}

function makeRuntime(overrides = {}) {
  const logs = [];
  const receipts = [];
  const blocked = [];
  const commits = [];
  const spawnCalls = [];
  const failures = [];
  const state = overrides.state ?? {};
  const nowFn = overrides.nowMs ?? (() => Date.UTC(2026, 4, 1, 12, 0, 0));

  const forge = {
    listIssues: async () => [makeIssue()],
    addLabels: async () => {},
    removeLabels: async () => {},
    comment: async () => {},
    listComments: async () => [],
    closeIssue: async () => {},
    findPull: async () => null,
    openPull: async () => ({ number: 7 }),
    checks: async () => [],
    failedLog: async () => 'ci failed',
    merge: async () => {},
    defaultBranch: async () => 'main',
    defaultHead: async () => 'deadbeef',
    createIssue: async () => ({ number: 99 }),
    diff: async () => '',
    ...(overrides.forge ?? {}),
  };

  const git = {
    ensureWorktree: async () => '/tmp/wt-42',
    removeWorktree: async () => {},
    head: async () => 'abc1234',
    ahead: async () => true,
    changedFiles: async () => ['src/a.ts'],
    commitAll: async (_wt, message) => {
      commits.push(message);
      return 'def5678';
    },
    diff: async () => '',
    pushLane: async () => {},
    updateFromDefault: async () => ({ status: 'clean', head: 'abc1234' }),
    status: async () => ({ dirty: [], stat: '' }),
    porcelainStatus: async () => [],
    restoreClean: async () => {},
    ...(overrides.git ?? {}),
  };

  const config = {
    requiredChecks: ['ci'],
    checkCommand: 'npm test',
    checkTimeoutSec: 60,
    implementTimeoutSec: 60,
    fixTimeoutSec: 60,
    reviewTimeoutSec: 60,
    maxFixRounds: 3,
    sensitivePaths: [],
    pinAfterMerge: false,
    roles: {
      implementer: { model: 'm-impl', effort: 'low' },
      fixer: { model: 'm-fix', effort: 'low' },
      reviewer: { model: 'm-rev', effort: 'low' },
    },
    ...(overrides.config ?? {}),
  };

  const spawn = overrides.spawn ?? makeMockSpawn({ calls: spawnCalls });

  const rt = {
    deps: {
      spawn,
      ...(overrides.deps ?? {}),
    },
    config,
    forge,
    git,
    state,
    excerpts: new Map(),
    nowMs: nowFn,
    log: (line) => logs.push(line),
    save: async () => {},
    blockLane: async (lane, reason, category) => {
      blocked.push({ lane, reason, category });
      lane.stage = 'blocked';
    },
    safeHead: async (_wt, fallback) => fallback,
    sameFailureReason: (fixRound, sig) => `same failure round ${fixRound}: ${sig}`,
    recordFailure: (lane, stage, kind, rawExcerpt) => {
      failures.push({ lane, stage, kind, rawExcerpt });
      return 'sig-1';
    },
    recordCheckFailure: () => ({ sig: 'sig-1', repeated: false }),
    recordReceipt: async (_lane, entry) => {
      receipts.push(entry);
    },
    effectiveModel: () => 'm-impl',
    harnessFor: () => ({
      run: async () => ({
        result: {
          runId: 'run-1',
          status: overrides.harnessStatus ?? 'ok',
          verdict: null,
          head: 'def5678',
          artifacts: [],
          evidence: overrides.harnessEvidence ?? ['done'],
          usage: null,
        },
        tokens: null,
        raw: '',
      }),
    }),
    ...(overrides.rt ?? {}),
  };

  return { rt, logs, receipts, blocked, commits, spawnCalls, failures, state };
}

test('implement records durationMs 0 when nowMs returns non-finite value', async () => {
  const { rt, receipts } = makeRuntime({ nowMs: () => Number.NaN });
  const lane = makeLane({ stage: 'implement' });

  const step = await implement(rt, lane);

  assert.equal(step, 'continue');
  assert.equal(receipts.length, 1);
  assert.equal(receipts[0].durationMs, 0);
});

test('implement sanitizes multi-line issue titles with oneLine in commit message', async () => {
  const { rt, commits } = makeRuntime({
    forge: {
      listIssues: async () => [makeIssue({ title: 'First line\r\nSecond line\n\tThird line' })],
    },
  });
  const lane = makeLane({ stage: 'implement' });

  const step = await implement(rt, lane);

  assert.equal(step, 'continue');
  assert.deepEqual(commits, ['ss: First line Second line Third line']);
  assert.equal(commits[0].includes('\n'), false);
  assert.equal(commits[0].includes('\r'), false);
});

test('implement normalizes non-finite, negative, and fractional failedRounds', async () => {
  const cases = [
    { input: Number.NaN, expected: 1, maxFixRounds: 3, step: 'pause' },
    { input: -5, expected: 1, maxFixRounds: 3, step: 'pause' },
    { input: 1.9, expected: 2, maxFixRounds: 2, step: 'stop' },
  ];

  for (const tc of cases) {
    const { rt, blocked } = makeRuntime({
      harnessStatus: 'error',
      config: { maxFixRounds: tc.maxFixRounds },
    });
    const lane = makeLane({ stage: 'implement', failedRounds: tc.input });

    const step = await implement(rt, lane);

    assert.equal(lane.failedRounds, tc.expected, `failedRounds for input ${tc.input}`);
    if (tc.step === 'stop') {
      assert.equal(blocked.length, 1);
    } else {
      assert.equal(step, 'pause');
      assert.equal(blocked.length, 0);
    }
  }
});

test('failCheck normalizes corrupted fixRound and failedRounds before budget check and increment', async () => {
  // NaN with maxFixRounds 0 must block immediately, not bypass NaN >= 0 === false
  {
    const { rt, blocked } = makeRuntime({ config: { maxFixRounds: 0 } });
    const lane = makeLane({ stage: 'local-check', fixRound: Number.NaN, failedRounds: Number.NaN });

    await failCheck(rt, lane, 'boom');

    assert.equal(lane.fixRound, 0);
    assert.equal(lane.failedRounds, 0);
    assert.equal(blocked.length, 1);
  }

  // Negative fixRound normalizes to 0 then increments to 1
  {
    const { rt, blocked } = makeRuntime({ config: { maxFixRounds: 3 } });
    const lane = makeLane({ stage: 'local-check', fixRound: -4, failedRounds: -2 });

    const step = await failCheck(rt, lane, 'boom');

    assert.equal(step, 'continue');
    assert.equal(blocked.length, 0);
    assert.equal(lane.fixRound, 1);
    assert.equal(lane.failedRounds, 0);
    assert.equal(lane.stage, 'fix');
  }

  // Fractional fixRound floors before increment
  {
    const { rt } = makeRuntime({ config: { maxFixRounds: 3 } });
    const lane = makeLane({ stage: 'local-check', fixRound: 1.9, failedRounds: 2.7 });

    const step = await failCheck(rt, lane, 'boom');

    assert.equal(step, 'continue');
    assert.equal(lane.fixRound, 2);
    assert.equal(lane.failedRounds, 1);
  }
});

test('localCheck skips blank/whitespace checkCommand without spawning sh', async () => {
  for (const blank of ['', '   ', '\t\n  ']) {
    const { rt, spawnCalls, receipts } = makeRuntime({
      config: { checkCommand: blank },
    });
    const lane = makeLane({ stage: 'local-check' });

    const step = await localCheck(rt, lane);

    assert.equal(step, 'continue');
    assert.equal(spawnCalls.length, 0);
    assert.equal(lane.lastLocalCheck?.command, 'none');
    assert.equal(lane.stage, 'pr');
    assert.equal(receipts[0].status, 'ok');
  }
});

test('localCheck trims non-empty checkCommand before spawning sh -c and recording summary', async () => {
  const { rt, spawnCalls } = makeRuntime({
    config: { checkCommand: '  npm run check  ' },
  });
  const lane = makeLane({ stage: 'local-check' });

  const step = await localCheck(rt, lane);

  assert.equal(step, 'continue');
  assert.deepEqual(spawnCalls, [{ cmd: 'sh', args: ['-c', 'npm run check'] }]);
  assert.equal(lane.lastLocalCheck?.command, 'npm run check');
});

test('localCheck records durationMs 0 when nowMs returns non-finite value on ok and error', async () => {
  {
    const { rt, receipts } = makeRuntime({
      nowMs: () => Number.NaN,
      config: { checkCommand: 'npm run check' },
    });
    const lane = makeLane({ stage: 'local-check' });

    const step = await localCheck(rt, lane);

    assert.equal(step, 'continue');
    assert.equal(receipts[0].durationMs, 0);
  }

  {
    const { rt, receipts } = makeRuntime({
      nowMs: () => Number.POSITIVE_INFINITY,
      config: { checkCommand: 'npm run check' },
      spawn: makeMockSpawn({ code: 1, stdout: 'bad' }),
    });
    const lane = makeLane({ stage: 'local-check' });

    const step = await localCheck(rt, lane);

    assert.equal(step, 'continue');
    assert.equal(receipts[0].status, 'error');
    assert.equal(receipts[0].durationMs, 0);
  }
});

test('fix records durationMs 0 when nowMs is non-finite and normalizes counters', async () => {
  const { rt, receipts, commits } = makeRuntime({
    nowMs: () => Number.NaN,
  });
  const lane = makeLane({
    stage: 'fix',
    failedRounds: Number.NaN,
    fixRound: 2.8,
  });

  const step = await fix(rt, lane);

  assert.equal(step, 'continue');
  assert.equal(lane.failedRounds, 0);
  assert.equal(lane.fixRound, 2);
  assert.equal(receipts[0].durationMs, 0);
  assert.deepEqual(commits, ['ss: fix #42 round 2']);
  assert.equal(lane.lastLog, 'fixer round 2 committed');
});
