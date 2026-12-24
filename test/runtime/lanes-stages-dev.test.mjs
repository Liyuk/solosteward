import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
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

const badValues = [
  null,
  undefined,
  '',
  '   ',
  'bad\0nul',
  1,
  Number.NaN,
  Number.POSITIVE_INFINITY,
  Number.NEGATIVE_INFINITY,
  -4,
  Symbol('bad'),
  Object.create(null),
  [],
];

async function assertNoPayloadThrow(run) {
  try {
    return await run();
  } catch (err) {
    assert.equal(err instanceof TypeError, false);
    assert.equal(err instanceof RangeError, false);
    throw err;
  }
}

function harnessReturning(result, tokens = null) {
  return {
    harnessFor: () => ({
      run: async () => ({ result, tokens, raw: '' }),
    }),
  };
}

test('implement guards nullish, non-object, and hostile runtime or lane inputs', async () => {
  const lane = makeLane();
  const { rt } = makeRuntime();
  for (const bad of [null, undefined, 'rt', 1, Symbol('rt'), [], Object.create(null)]) {
    assert.equal(await assertNoPayloadThrow(() => implement(bad, lane)), 'stop');
    assert.equal(await assertNoPayloadThrow(() => implement(rt, bad)), 'stop');
  }
  const missing = makeRuntime();
  delete missing.rt.nowMs;
  delete missing.rt.safeHead;
  delete missing.rt.recordFailure;
  delete missing.rt.recordReceipt;
  const step = await assertNoPayloadThrow(() => implement(missing.rt, makeLane()));
  assert.equal(step, 'continue');
  assert.equal(missing.commits.length, 1);

  const throwingClock = makeRuntime({ nowMs: () => { throw new RangeError('bad clock'); } });
  assert.equal(await assertNoPayloadThrow(() => implement(throwingClock.rt, makeLane())), 'continue');
  assert.equal(throwingClock.receipts[0].durationMs, 0);

  const symbolIssue = makeRuntime({
    forge: { listIssues: async () => [makeIssue({ number: Symbol('n'), title: Symbol('t') })] },
  });
  assert.equal(await assertNoPayloadThrow(() => implement(symbolIssue.rt, makeLane())), 'stop');

  const nulTitle = makeRuntime({
    forge: { listIssues: async () => [makeIssue({ title: 'Keep\0me' })] },
  });
  assert.equal(await assertNoPayloadThrow(() => implement(nulTitle.rt, makeLane())), 'continue');
  assert.equal(nulTitle.commits[0].includes('\0'), false);
  assert.equal(nulTitle.commits[0].includes('Keep'), true);
});

test('implement clamps bad timeouts and maxFixRounds and sanitizes harness, git, and forge payloads', async () => {
  const refs = [];
  const { rt, receipts, commits } = makeRuntime({
    config: {
      implementTimeoutSec: Number.NaN,
      checkTimeoutSec: -8,
      maxFixRounds: Symbol('rounds'),
      sensitivePaths: [Symbol('path'), Object.create(null), 'secrets\0env', 'ok'],
    },
    forge: { defaultBranch: async () => 'feature\0bad' },
    git: {
      ahead: async (_wt, ref) => {
        refs.push(ref);
        return true;
      },
    },
    rt: harnessReturning({
      runId: 'run-1',
      status: 'ok',
      verdict: null,
      head: null,
      artifacts: [],
      evidence: [Symbol('ev'), Object.create(null), 'kept\0line', 4],
      usage: null,
    }, Symbol('tokens')),
  });

  const step = await assertNoPayloadThrow(() => implement(rt, makeLane({ failedRounds: Symbol('n') })));

  assert.equal(step, 'continue');
  assert.deepEqual(refs, ['origin/main']);
  assert.equal(commits[0].includes('\0'), false);
  assert.equal(receipts[0].excerpt, 'keptline');
  assert.equal(receipts[0].tokens, null);
  assert.equal(Number.isFinite(receipts[0].durationMs), true);
});

test('implement treats blank harness status and malformed outcomes as failures without throwing', async () => {
  for (const result of [null, Object.create(null), { status: '   ', evidence: 'not-array' }, { status: Symbol('ok'), evidence: [Symbol('x')] }]) {
    const { rt, blocked } = makeRuntime({
      config: { maxFixRounds: 1 },
      rt: harnessReturning(result),
    });
    const step = await assertNoPayloadThrow(() => implement(rt, makeLane({ failedRounds: -2 })));
    assert.equal(step === 'pause' || step === 'stop', true);
    if (step === 'stop') assert.equal(blocked.length <= 1, true);
  }

  const { rt } = makeRuntime({
    rt: { harnessFor: () => ({ run: async () => null }) },
  });
  const lane = makeLane();
  assert.equal(await assertNoPayloadThrow(() => implement(rt, lane)), 'pause');
  assert.equal(lane.failedRounds, 1);
});

test('implement stops cleanly when commit or ahead payloads are malformed', async () => {
  {
    const { rt, blocked } = makeRuntime({
      git: { commitAll: async () => Symbol('sha') },
    });
    const step = await assertNoPayloadThrow(() => implement(rt, makeLane()));
    assert.equal(step, 'stop');
    assert.equal(blocked.length, 1);
  }
  {
    const { rt } = makeRuntime({
      git: { ahead: async () => Symbol('yes') },
    });
    const step = await assertNoPayloadThrow(() => implement(rt, makeLane()));
    assert.equal(step, 'stop');
  }
  {
    const { rt } = makeRuntime({
      git: { commitAll: async () => { throw new TypeError('commit'); } },
    });
    assert.equal(await assertNoPayloadThrow(() => implement(rt, makeLane())), 'stop');
  }
});

test('implement still propagates operational git errors', async () => {
  const { rt } = makeRuntime({
    git: { commitAll: async () => { throw new Error('git died'); } },
  });
  await assert.rejects(() => implement(rt, makeLane()), (err) => {
    assert.equal(err instanceof TypeError, false);
    assert.equal(err instanceof RangeError, false);
    assert.equal(err.message, 'git died');
    return true;
  });
});

test('failCheck guards malformed output, counters, callbacks, and config', async () => {
  for (const output of badValues) {
    const seen = [];
    const { rt } = makeRuntime({
      rt: {
        recordCheckFailure: (_lane, _stage, _kind, raw) => {
          seen.push(raw);
          assert.equal(typeof raw, 'string');
          assert.equal(raw.includes('\0'), false);
          return { sig: 'sig-1', repeated: false };
        },
      },
    });
    const lane = makeLane({ fixRound: Symbol('r'), failedRounds: Object.create(null) });
    const step = await assertNoPayloadThrow(() => failCheck(rt, lane, output));
    assert.equal(step, 'continue');
    assert.equal(lane.fixRound, 1);
    assert.equal(lane.failedRounds, 0);
    assert.equal(seen.length, 1);
  }

  const bare = Object.create(null);
  bare.id = 'lane-1';
  const { rt } = makeRuntime();
  assert.equal(await assertNoPayloadThrow(() => failCheck(rt, bare, 'boom')), 'continue');
  assert.equal(bare.fixRound, 1);
  assert.equal(await assertNoPayloadThrow(() => failCheck(null, makeLane(), 'boom')), 'stop');
  assert.equal(await assertNoPayloadThrow(() => failCheck(Object.create(null), makeLane(), 'boom')), 'stop');

  const repeated = makeRuntime({
    config: { maxFixRounds: Number.NaN },
    rt: {
      recordCheckFailure: () => Symbol('rec'),
      sameFailureReason: () => Symbol('same'),
    },
  });
  assert.equal(await assertNoPayloadThrow(() => failCheck(repeated.rt, makeLane({ fixRound: 1 }), 'boom')), 'stop');

  const throwing = makeRuntime({
    rt: { recordCheckFailure: () => { throw new TypeError('record'); } },
  });
  const lane = makeLane({ fixRound: -1 });
  assert.equal(await assertNoPayloadThrow(() => failCheck(throwing.rt, lane, 'boom')), 'continue');
  assert.equal(lane.stage, 'fix');
});

test('localCheck guards malformed changed files, commands, spawn results, and deps', async () => {
  const root = mkdtempSync(join(tmpdir(), 'ss-stages-dev-'));
  try {
    mkdirSync(join(root, 'test'));
    writeFileSync(join(root, 'test', 'edge.test.mjs'), 'test("ok", () => {});\n');
    const calls = [];
    const { rt, receipts } = makeRuntime({
      config: {
        checkCommand: 'npm\0test',
        checkTimeoutSec: Number.NaN,
        sensitivePaths: Symbol('paths'),
      },
      deps: { execPath: Symbol('node'), env: Object.create(null) },
      git: {
        ensureWorktree: async () => root,
        changedFiles: async () => [Symbol('f'), Object.create(null), 'test/edge.test.mjs', 'bad\0file', 3],
      },
      spawn: (cmd, args) => {
        calls.push({ cmd, args });
        return makeMockSpawn({ code: Number.NaN, stdout: 'out', stderr: 'err' })(cmd, args);
      },
    });
    const lane = makeLane({ stage: 'local-check' });
    const step = await assertNoPayloadThrow(() => localCheck(rt, lane));
    assert.equal(step, 'continue');
    assert.equal(calls[0].cmd, process.execPath);
    assert.deepEqual(calls[0].args, ['--test', 'test/edge.test.mjs']);
    assert.equal(calls.some((call) => call.cmd === 'sh'), false);
    assert.equal(receipts[0].checkExit, 1);
    assert.equal(receipts[0].status, 'error');
    assert.equal(receipts[0].excerpt.includes('\0'), false);
    assert.equal(lane.stage, 'fix');

    const symbolCode = makeRuntime({
      config: { checkCommand: 'npm test' },
      spawn: () => {
        const child = new EventEmitter();
        child.stdout = new EventEmitter();
        child.stderr = new EventEmitter();
        child.stdin = { end() {} };
        child.kill = () => {};
        queueMicrotask(() => child.emit('close', Symbol('code')));
        return child;
      },
    });
    const symbolLane = makeLane();
    assert.equal(await assertNoPayloadThrow(() => localCheck(symbolCode.rt, symbolLane)), 'continue');
    assert.equal(symbolCode.receipts[0].checkExit, 1);
    assert.equal(symbolLane.lastLocalCheck.exit, 1);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }

  for (const changed of [null, Symbol('files'), Object.create(null), 'src/a.ts']) {
    const { rt, spawnCalls } = makeRuntime({
      config: { checkCommand: Object.create(null) },
      git: { changedFiles: async () => changed },
    });
    const step = await assertNoPayloadThrow(() => localCheck(rt, makeLane()));
    assert.equal(step, 'continue');
    assert.equal(spawnCalls.length, 0);
    assert.equal(rt === rt, true);
  }

  const hostileSpawn = makeRuntime({
    config: { checkCommand: 'npm test', checkTimeoutSec: 1 },
    spawn: () => { throw new TypeError('spawn'); },
  });
  const hostileLane = makeLane();
  assert.equal(await assertNoPayloadThrow(() => localCheck(hostileSpawn.rt, hostileLane)), 'continue');
  assert.equal(hostileLane.stage, 'fix');

  const missingDeps = makeRuntime();
  missingDeps.rt.deps = null;
  missingDeps.rt.config = Object.create(null);
  assert.equal(await assertNoPayloadThrow(() => localCheck(missingDeps.rt, makeLane())), 'continue');
  assert.equal(await assertNoPayloadThrow(() => localCheck(null, null)), 'stop');
});

test('fix guards malformed excerpts, outcomes, and missing runtime callbacks', async () => {
  const cases = [
    { excerpts: null, lastFailure: { excerpt: Symbol('ex') } },
    { excerpts: Object.create(null), lastFailure: { excerpt: 'bad\0excerpt' } },
    { excerpts: { get() { throw new TypeError('get'); } }, lastFailure: null },
    { excerpts: new Map([['lane-1', Symbol('map')]]), lastFailure: { excerpt: 'fallback' } },
  ];
  for (const tc of cases) {
    const { rt, commits } = makeRuntime({
      config: { sensitivePaths: Symbol('paths'), fixTimeoutSec: Number.NEGATIVE_INFINITY },
      rt: { excerpts: tc.excerpts },
    });
    const lane = makeLane({ stage: 'fix', fixRound: -3, failedRounds: '2', lastFailure: tc.lastFailure });
    const step = await assertNoPayloadThrow(() => fix(rt, lane));
    assert.equal(step, 'continue');
    assert.equal(lane.fixRound, 0);
    assert.equal(lane.failedRounds, 0);
    assert.equal(commits[0], 'ss: fix #42 round 0');
    assert.equal(commits[0].includes('\0'), false);
  }

  const broken = makeRuntime({
    rt: harnessReturning({
      status: '',
      evidence: [Symbol('e'), Object.create(null), 'line\0two'],
    }),
  });
  const failed = await assertNoPayloadThrow(() => fix(broken.rt, makeLane({ stage: 'fix', fixRound: 1 })));
  assert.equal(failed, 'stop');
  assert.equal(broken.blocked.length, 1);

  for (const bad of [null, Symbol('rt'), [], Object.create(null)]) {
    assert.equal(await assertNoPayloadThrow(() => fix(bad, makeLane())), 'stop');
  }
  const { rt } = makeRuntime();
  delete rt.recordReceipt;
  delete rt.safeHead;
  assert.equal(await assertNoPayloadThrow(() => fix(rt, makeLane({ stage: 'fix', fixRound: 1 }))), 'continue');
});

test('implement, localCheck, and fix stop when git is nullish or ensureWorktree is unusable', async () => {
  const stages = [implement, localCheck, fix];
  for (const git of [null, undefined, Symbol('git'), 'git', 0, [], Object.create(null), { ensureWorktree: 'nope' }]) {
    for (const stage of stages) {
      const { rt } = makeRuntime();
      rt.git = git;
      assert.equal(await assertNoPayloadThrow(() => stage(rt, makeLane())), 'stop');
    }
  }

  for (const path of [null, undefined, '', '   ', 'bad\0path', Symbol('path'), 1, Object.create(null)]) {
    for (const stage of stages) {
      const { rt } = makeRuntime({
        git: { ensureWorktree: async () => path },
      });
      assert.equal(await assertNoPayloadThrow(() => stage(rt, makeLane())), 'stop');
    }
  }

  const operational = makeRuntime({
    git: { ensureWorktree: async () => { throw new Error('git died'); } },
  });
  await assert.rejects(() => implement(operational.rt, makeLane()), (err) => {
    assert.equal(err instanceof TypeError, false);
    assert.equal(err instanceof RangeError, false);
    assert.equal(err.message, 'git died');
    return true;
  });
});
