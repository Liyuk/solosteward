import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openPr, ciWait, review, merge } from '../../runtime/lanes/stages-pr.ts';
import { projectDir } from '../../runtime/registry.ts';

const FAKE_PREFIX = 'ghp' + '_';
const SECRET_DIFF = [
  'diff --git a/a.ts b/a.ts',
  '--- a/a.ts',
  '+++ b/a.ts',
  '@@ -1 +1 @@',
  `+const val = "${FAKE_PREFIX}${'0'.repeat(36)}";`,
].join('\n');

const CLEAN_DIFF = [
  'diff --git a/a.ts b/a.ts',
  '--- a/a.ts',
  '+++ b/a.ts',
  '@@ -1 +1 @@',
  '+export const ok = true;',
].join('\n');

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
    pr: 7,
    branch: 'ss/42',
    head: 'abc1234',
    reviewedHead: null,
    stage: 'review',
    fixRound: 0,
    failedRounds: 0,
    ciReruns: 0,
    ciRerunHead: 'abc1234',
    tokens: [],
    lastLog: '',
    ...overrides,
  };
}

function makeRuntime(overrides = {}) {
  const logs = [];
  const receipts = [];
  const blocked = [];
  const rerunCalls = [];
  const prompts = [];
  const state = overrides.state ?? { pendingPin: undefined, pendingPinIssue: undefined };
  const nowFn = overrides.nowMs ?? (() => Date.UTC(2026, 4, 1, 12, 0, 0));

  const forge = {
    listIssues: async () => [makeIssue()],
    addLabels: async () => {},
    removeLabels: async () => {},
    comment: async () => {},
    listComments: async () => [],
    closeIssue: async () => {},
    findPull: async () => ({
      number: 7,
      branch: 'ss/42',
      headSha: 'abc1234',
      merged: false,
      body: 'Fixes #42',
    }),
    openPull: async () => ({ number: 7 }),
    checks: async () => [],
    failedLog: async () => 'ci failed',
    rerunWorkflowRun: async (id) => {
      rerunCalls.push(id);
    },
    merge: async () => {},
    defaultBranch: async () => 'main',
    defaultHead: async () => 'deadbeef',
    createIssue: async () => ({ number: 99 }),
    diff: async () => CLEAN_DIFF,
    ...(overrides.forge ?? {}),
  };

  const git = {
    ensureWorktree: async () => '/tmp/wt-42',
    removeWorktree: async () => {},
    head: async () => 'abc1234',
    ahead: async () => true,
    changedFiles: async () => ['a.ts'],
    commitAll: async () => 'abc1234',
    diff: async () => CLEAN_DIFF,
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

  const rt = {
    deps: {
      home: overrides.home,
      slug: overrides.slug,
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
    recordFailure: () => 'sig-1',
    recordCheckFailure: () => ({ sig: 'sig-1', repeated: false }),
    recordReceipt: async (_lane, entry) => {
      receipts.push(entry);
    },
    effectiveModel: () => 'm-rev',
    harnessFor: () => ({
      run: async (req) => {
        prompts.push(req.prompt);
        return {
          result: {
            runId: 'rev-1',
            status: 'ok',
            verdict: 'reject',
            head: 'abc1234',
            artifacts: [],
            evidence: ['missing test for edge case'],
            usage: null,
          },
          tokens: null,
          raw: '',
        };
      },
    }),
    ...(overrides.rt ?? {}),
  };

  return { rt, logs, receipts, blocked, rerunCalls, prompts, state };
}

async function withTempHome(fn) {
  const home = await mkdtemp(join(tmpdir(), 'ss-stages-pr-'));
  try {
    await fn(home, 'owner__repo');
  } finally {
    await rm(home, { recursive: true, force: true });
  }
}

async function readJsonl(home, slug, file) {
  const raw = await readFile(join(projectDir(home, slug), 'state', file), 'utf8');
  return raw.trim().split('\n').filter(Boolean).map((line) => JSON.parse(line));
}

test('openPr uses safeIsoTimestamp for secret-leak veto event and handles invalid timestamps', async () => {
  await withTempHome(async (home, slug) => {
    const fixedMs = Date.UTC(2026, 4, 1, 10, 20, 30);
    const { rt: rtValid } = makeRuntime({
      home,
      slug,
      nowMs: () => fixedMs,
      git: { diff: async () => SECRET_DIFF },
    });
    const laneValid = makeLane({ stage: 'pr', fixRound: 0 });
    assert.equal(await openPr(rtValid, laneValid), 'continue');

    const { rt: rtInvalid } = makeRuntime({
      home,
      slug,
      nowMs: () => Number.NaN,
      git: { diff: async () => SECRET_DIFF },
    });
    assert.equal(await openPr(rtInvalid, makeLane({ stage: 'pr', fixRound: 0 })), 'continue');

    const { rt: rtOutOfRange } = makeRuntime({
      home,
      slug,
      nowMs: () => 1e20,
      git: { diff: async () => SECRET_DIFF },
    });
    assert.equal(await openPr(rtOutOfRange, makeLane({ stage: 'pr', fixRound: 0 })), 'continue');

    const events = await readJsonl(home, slug, 'veto.jsonl');
    assert.equal(events.length, 3);
    assert.equal(events[0].at, new Date(fixedMs).toISOString());
    assert.ok(Number.isFinite(Date.parse(events[1].at)));
    assert.ok(Number.isFinite(Date.parse(events[2].at)));
  });
});

test('openPr normalizes non-finite and negative fixRound before budget check and increment', async () => {
  for (const initial of [Number.NaN, -3]) {
    const { rt } = makeRuntime({ git: { diff: async () => SECRET_DIFF } });
    const lane = makeLane({ stage: 'pr', fixRound: initial });
    assert.equal(await openPr(rt, lane), 'continue');
    assert.equal(lane.fixRound, 1);
    assert.equal(lane.failedRounds, 0);
    assert.equal(lane.stage, 'fix');
  }
});

test('ciWait normalizes ciReruns, trims/falls back rerun IDs, and skips blank IDs', async () => {
  for (const initialReruns of [Number.NaN, -2]) {
    const { rt, rerunCalls } = makeRuntime({
      forge: {
        checks: async () => [
          {
            name: 'ci',
            status: 'completed',
            conclusion: 'cancelled',
            runnerName: '',
            stepsCount: 0,
            workflowRunId: '  wf-1  ',
            runId: 'run-ignored',
          },
          {
            name: 'ci (ubuntu)',
            status: 'completed',
            conclusion: 'cancelled',
            runnerName: '',
            stepsCount: 0,
            workflowRunId: '   ',
            runId: '  run-2  ',
          },
          {
            name: 'ci (macos)',
            status: 'completed',
            conclusion: 'cancelled',
            runnerName: '',
            stepsCount: 0,
            workflowRunId: 'wf-1',
            runId: 'run-dup',
          },
          {
            name: 'ci (win)',
            status: 'completed',
            conclusion: 'cancelled',
            runnerName: '',
            stepsCount: 0,
            workflowRunId: '',
            runId: '   ',
          },
        ],
      },
    });
    const lane = makeLane({ stage: 'ci-wait', head: 'abc1234', ciRerunHead: 'abc1234', ciReruns: initialReruns });
    assert.equal(await ciWait(rt, lane), 'pause');
    assert.deepEqual(rerunCalls, ['wf-1', 'run-2']);
    assert.equal(lane.ciReruns, 1);
    assert.match(lane.lastLog, /1\/3/);
  }
});

test('ciWait logs no rerun IDs when all rerun IDs are blank', async () => {
  const { rt, rerunCalls } = makeRuntime({
    forge: {
      checks: async () => [
        {
          name: 'ci',
          status: 'completed',
          conclusion: 'cancelled',
          runnerName: '',
          stepsCount: 0,
          workflowRunId: '   ',
          runId: '   ',
        },
      ],
    },
  });
  const lane = makeLane({ stage: 'ci-wait', head: 'abc1234', ciRerunHead: 'abc1234', ciReruns: Number.NaN });
  assert.equal(await ciWait(rt, lane), 'pause');
  assert.deepEqual(rerunCalls, []);
  assert.equal(lane.ciReruns, 0);
  assert.match(lane.lastLog, /no rerun IDs, 0\/3/);
});

test('ciWait normalizes non-finite and negative fixRound when CI is red', async () => {
  for (const initial of [Number.NaN, -1]) {
    const { rt } = makeRuntime({
      forge: {
        checks: async () => [
          {
            name: 'ci',
            status: 'completed',
            conclusion: 'failure',
            runnerName: 'ubuntu-latest',
            stepsCount: 5,
            runId: 'run-1',
          },
        ],
      },
    });
    const lane = makeLane({ stage: 'ci-wait', fixRound: initial });
    assert.equal(await ciWait(rt, lane), 'continue');
    assert.equal(lane.fixRound, 1);
    assert.equal(lane.failedRounds, 0);
    assert.equal(lane.stage, 'fix');
  }
});

test('review filters blank requiredChecks and falls back to observed checks or none', async () => {
  const { rt: rtMixed, prompts: promptsMixed } = makeRuntime({
    config: { requiredChecks: ['  ', 'ci', ''] },
    forge: {
      checks: async () => [
        { name: 'ci', status: 'completed', conclusion: 'success' },
      ],
    },
  });
  assert.equal(await review(rtMixed, makeLane()), 'continue');
  assert.match(promptsMixed[0], /- Required checks: ci: success\n/);
  assert.doesNotMatch(promptsMixed[0], /: missing/);

  const { rt: rtAllBlankObserved, prompts: promptsObserved } = makeRuntime({
    config: { requiredChecks: ['', '   '] },
    forge: {
      checks: async () => [
        { name: 'lint', status: 'completed', conclusion: 'success' },
      ],
    },
  });
  assert.equal(await review(rtAllBlankObserved, makeLane()), 'continue');
  assert.match(promptsObserved[0], /- Required checks: lint: success\n/);

  const { rt: rtAllBlankNone, prompts: promptsNone } = makeRuntime({
    config: { requiredChecks: ['   '] },
    forge: { checks: async () => [] },
  });
  assert.equal(await review(rtAllBlankNone, makeLane()), 'continue');
  assert.match(promptsNone[0], /- Required checks: none\n/);
});

test('review clamps non-finite durationMs to 0 and keeps telemetry on invalid timestamps', async () => {
  await withTempHome(async (home, slug) => {
    const { rt, receipts } = makeRuntime({
      home,
      slug,
      nowMs: () => Number.NaN,
    });
    const lane = makeLane({ fixRound: Number.NaN });
    assert.equal(await review(rt, lane), 'continue');
    assert.equal(receipts.length, 1);
    assert.equal(receipts[0].durationMs, 0);
    assert.equal(lane.fixRound, 1);
    assert.equal(lane.failedRounds, 0);

    const outcomes = await readJsonl(home, slug, 'outcomes.jsonl');
    assert.equal(outcomes.length, 1);
    assert.equal(outcomes[0].kind, 'rework');
    assert.ok(Number.isFinite(Date.parse(outcomes[0].at)));
  });
});

test('review uses safeIsoTimestamp for scope-violation veto event on mutation', async () => {
  await withTempHome(async (home, slug) => {
    let statusCalls = 0;
    const { rt } = makeRuntime({
      home,
      slug,
      nowMs: () => 1e20,
      git: {
        porcelainStatus: async () => {
          statusCalls += 1;
          return statusCalls === 1 ? [] : [' M a.ts'];
        },
      },
    });
    const lane = makeLane();
    assert.equal(await review(rt, lane), 'stop');

    const vetoes = await readJsonl(home, slug, 'veto.jsonl');
    assert.equal(vetoes.length, 1);
    assert.equal(vetoes[0].kind, 'scope-violation');
    assert.ok(Number.isFinite(Date.parse(vetoes[0].at)));
  });
});

test('merge normalizes fixRound on conflict and guards pendingPin against blank defaultHead', async () => {
  for (const initial of [Number.NaN, -2]) {
    const { rt } = makeRuntime({
      git: { updateFromDefault: async () => ({ status: 'conflict', head: 'abc1234' }) },
    });
    const lane = makeLane({ stage: 'merge', fixRound: initial });
    assert.equal(await merge(rt, lane), 'continue');
    assert.equal(lane.fixRound, 1);
    assert.equal(lane.failedRounds, 0);
    assert.equal(lane.stage, 'fix');
  }

  const { rt: rtTrim, state: stateTrim } = makeRuntime({
    config: { pinAfterMerge: true },
    forge: { defaultHead: async () => '  deadbeef1234  ' },
  });
  assert.equal(await merge(rtTrim, makeLane({ stage: 'merge' })), 'stop');
  assert.equal(stateTrim.pendingPin, 'deadbeef1234');
  assert.equal(stateTrim.pendingPinIssue, 42);

  const { rt: rtBlank, state: stateBlank, logs: logsBlank } = makeRuntime({
    config: { pinAfterMerge: true },
    forge: { defaultHead: async () => '   ' },
  });
  assert.equal(await merge(rtBlank, makeLane({ stage: 'merge' })), 'stop');
  assert.equal(stateBlank.pendingPin, undefined);
  assert.equal(stateBlank.pendingPinIssue, undefined);
  assert.ok(logsBlank.some((line) => /empty SHA/i.test(line)));
});

function throwingToString() {
  return {
    [Symbol.toPrimitive]() {
      throw new TypeError('primitive');
    },
  };
}

const BAD_VALUES = [null, undefined, 0, '', 'rt', true, Symbol('rt'), Object.create(null), [], throwingToString()];

async function assertNoPayloadThrow(run) {
  try {
    return await run();
  } catch (err) {
    assert.equal(err instanceof TypeError || err instanceof RangeError, false);
    throw err;
  }
}

test('openPr, ciWait, review, and merge accept valid flows', async () => {
  const opened = [];
  const { rt: rtOpen } = makeRuntime({
    forge: {
      findPull: async () => null,
      openPull: async (input) => {
        opened.push(input);
        return { number: 9 };
      },
    },
    git: { head: async () => 'sha-open' },
  });
  const laneOpen = makeLane({ stage: 'pr', pr: null, head: null });
  assert.equal(await openPr(rtOpen, laneOpen), 'continue');
  assert.equal(laneOpen.stage, 'ci-wait');
  assert.equal(laneOpen.pr, 9);
  assert.equal(laneOpen.head, 'sha-open');
  assert.equal(opened[0].branch, 'ss/42');
  assert.equal(opened[0].title, 'Fix edge cases');
  assert.match(laneOpen.lastLog, /opened pull request for #42/);

  const { rt: rtGreen } = makeRuntime({
    forge: {
      checks: async () => [{ name: 'ci', status: 'completed', conclusion: 'success' }],
    },
  });
  const laneReview = makeLane({ stage: 'ci-wait', reviewedHead: null, head: 'abc1234' });
  assert.equal(await ciWait(rtGreen, laneReview), 'continue');
  assert.equal(laneReview.stage, 'review');
  assert.equal(laneReview.lastLog, 'CI green');

  const laneMerge = makeLane({ stage: 'ci-wait', reviewedHead: 'abc1234', head: 'abc1234', lastFailure: { kind: 'old' } });
  assert.equal(await ciWait(rtGreen, laneMerge), 'continue');
  assert.equal(laneMerge.stage, 'merge');
  assert.equal('lastFailure' in laneMerge, false);

  const { rt: rtPass, prompts } = makeRuntime({
    rt: {
      harnessFor: () => ({
        run: async (req) => {
          prompts.push(req.prompt);
          return {
            result: {
              runId: 'rev-pass',
              status: 'ok',
              verdict: 'pass',
              head: 'abc1234',
              artifacts: [],
              evidence: ['test/runtime/lanes-stages-pr.test.mjs covers the edge'],
              usage: null,
            },
            tokens: null,
            raw: '',
          };
        },
      }),
    },
  });
  const lanePassed = makeLane({ stage: 'review', lastFailure: { kind: 'old' } });
  assert.equal(await review(rtPass, lanePassed), 'continue');
  assert.equal(lanePassed.stage, 'merge');
  assert.equal(lanePassed.reviewedHead, 'abc1234');
  assert.equal(lanePassed.lastLog, 'review passed');
  assert.equal('lastFailure' in lanePassed, false);
  assert.match(prompts[0], /Facts:/);

  const merged = [];
  const { rt: rtMerged } = makeRuntime({
    forge: { merge: async (num) => { merged.push(num); } },
  });
  const laneMerged = makeLane({ stage: 'merge' });
  assert.equal(await merge(rtMerged, laneMerged), 'stop');
  assert.deepEqual(merged, [7]);
  assert.equal(laneMerged.lastLog, 'merged #42');
  assert.equal(laneMerged.issue, null);
  assert.equal(laneMerged.stage, 'idle');
});

test('openPr, ciWait, review, and merge guard malformed runtime and lane values', async () => {
  for (const bad of BAD_VALUES) {
    assert.equal(await assertNoPayloadThrow(() => openPr(bad, bad)), 'stop');
    const waited = await assertNoPayloadThrow(() => ciWait(bad, bad));
    assert.ok(waited === 'stop' || waited === 'continue');
    assert.equal(await assertNoPayloadThrow(() => review(bad, bad)), 'stop');
    assert.equal(await assertNoPayloadThrow(() => merge(bad, bad)), 'stop');
  }

  const { rt } = makeRuntime();
  for (const badLane of [null, undefined, Symbol('lane'), [], 'lane', 1]) {
    assert.equal(await openPr(rt, badLane), 'stop');
    assert.equal(await ciWait(rt, badLane), 'stop');
    assert.equal(await review(rt, badLane), 'stop');
    assert.equal(await merge(rt, badLane), 'stop');
  }

  const nullProto = Object.create(null);
  assert.equal(await ciWait(rt, nullProto), 'continue');
  assert.equal(nullProto.stage, 'pr');
  assert.equal(await openPr(Object.create(null), makeLane()), 'stop');
  assert.equal(await review(Object.create(null), makeLane()), 'stop');
  assert.equal(await merge(Object.create(null), makeLane()), 'stop');
});

test('openPr guards missing callbacks and malformed pull, diff, branch, and counter payloads', async () => {
  const badIssues = [Number.NaN, -4, 0, 1.5, Infinity, '42', Symbol('issue'), Object.create(null), null];
  for (const issue of badIssues) {
    const { rt } = makeRuntime();
    assert.equal(await openPr(rt, makeLane({ issue, stage: 'pr' })), 'stop');
  }

  {
    const { rt } = makeRuntime();
    rt.forge = Object.create(null);
    rt.git = Symbol('git');
    rt.config = null;
    assert.equal(await openPr(rt, makeLane({ stage: 'pr' })), 'stop');
  }

  {
    const { rt } = makeRuntime({ git: { diff: async () => SECRET_DIFF } });
    rt.git.pushLane = Symbol('push');
    const lane = makeLane({ stage: 'pr', fixRound: Symbol('round') });
    assert.equal(await openPr(rt, lane), 'continue');
    assert.equal(lane.fixRound, 1);
    assert.equal(lane.failedRounds, 0);
    assert.equal(lane.stage, 'fix');
  }

  {
    const { rt, blocked } = makeRuntime({
      git: { diff: async () => SECRET_DIFF },
      config: { maxFixRounds: Symbol('max') },
    });
    const lane = makeLane({ stage: 'pr', fixRound: '2', failedRounds: -8 });
    assert.equal(await openPr(rt, lane), 'stop');
    assert.equal(lane.fixRound, 0);
    assert.equal(blocked.length, 1);
  }

  for (const pull of [null, 1, 'pr', Symbol('pr'), [], Object.create(null), { number: Symbol('n'), branch: Symbol('branch'), headSha: Object.create(null) }]) {
    const opened = [];
    const { rt } = makeRuntime({
      forge: {
        findPull: async () => pull,
        openPull: async () => {
          opened.push(true);
          return { number: -3 };
        },
      },
      git: { head: async () => Symbol('head') },
    });
    const lane = makeLane({ stage: 'pr', pr: null, head: Symbol('old') });
    const step = await openPr(rt, lane);
    assert.equal(step, 'stop');
    assert.notEqual(lane.pr, -3);
    assert.equal(Number.isNaN(lane.pr), false);
    if (pull === null || !pull || typeof pull !== 'object' || Array.isArray(pull)) {
      assert.equal(opened.length, 1);
    }
  }

  {
    const { rt } = makeRuntime({
      forge: {
        findPull: async () => ({ number: 11, branch: '  ss/42  ', headSha: '  sha-fallback  ' }),
        defaultBranch: async () => Symbol('main'),
      },
      git: {
        diff: async () => Object.create(null),
        head: async () => '',
      },
    });
    const lane = makeLane({ stage: 'pr', head: null, pr: null });
    assert.equal(await openPr(rt, lane), 'continue');
    assert.equal(lane.pr, 11);
    assert.equal(lane.head, 'sha-fallback');
    assert.equal(lane.stage, 'ci-wait');
  }

  {
    const { rt } = makeRuntime({
      forge: { defaultBranch: async () => 'ss/42' },
    });
    await assert.rejects(() => openPr(rt, makeLane({ stage: 'pr' })), /refusing to push the default branch/);
  }
});

test('ciWait guards malformed checks, requiredChecks, rerun ids, and counters', async () => {
  const badHeads = [null, undefined, '', '   ', 'bad\0sha', Symbol('head'), Object.create(null), 1];
  for (const head of badHeads) {
    const { rt } = makeRuntime();
    const lane = makeLane({ stage: 'ci-wait', head });
    assert.equal(await ciWait(rt, lane), 'continue');
    assert.equal(lane.stage, 'pr');
  }

  {
    const { rt } = makeRuntime();
    rt.forge.checks = Object.create(null);
    assert.equal(await ciWait(rt, makeLane({ stage: 'ci-wait' })), 'stop');
  }

  for (const checks of [null, undefined, {}, 'checks', 1, Symbol('checks'), Object.create(null)]) {
    const { rt } = makeRuntime({ forge: { checks: async () => checks } });
    const lane = makeLane({ stage: 'ci-wait', head: 'abc1234' });
    assert.equal(await ciWait(rt, lane), 'pause');
    assert.equal(lane.lastLog, 'waiting for CI');
  }

  {
    const { rt, rerunCalls } = makeRuntime({
      config: { requiredChecks: Symbol('required') },
      forge: {
        checks: async () => [
          null,
          Symbol('check'),
          Object.create(null),
          { name: Symbol('n'), status: 'completed', conclusion: 'cancelled', workflowRunId: Symbol('id'), runId: 4 },
          {
            name: 'ci',
            status: 'completed',
            conclusion: 'cancelled',
            runnerName: '',
            stepsCount: 0,
            workflowRunId: 'wf\0',
            runId: '  run-ok  ',
          },
        ],
      },
    });
    const lane = makeLane({ stage: 'ci-wait', ciReruns: Symbol('n'), ciRerunHead: Object.create(null) });
    assert.equal(await ciWait(rt, lane), 'pause');
    assert.deepEqual(rerunCalls, []);
    assert.equal(lane.lastLog, 'waiting for CI');
  }

  {
    const { rt, rerunCalls } = makeRuntime({
      forge: {
        checks: async () => [{
          name: 'ci',
          status: 'completed',
          conclusion: 'cancelled',
          runnerName: '',
          stepsCount: 0,
          workflowRunId: 'wf\0',
          runId: '  run-ok  ',
        }],
      },
    });
    const lane = makeLane({ stage: 'ci-wait', ciReruns: Symbol('n'), ciRerunHead: Object.create(null) });
    assert.equal(await ciWait(rt, lane), 'pause');
    assert.deepEqual(rerunCalls, ['run-ok']);
    assert.equal(lane.ciReruns, 1);
  }

  {
    const { rt } = makeRuntime({
      forge: {
        checks: async () => {
          throw Object.create(null);
        },
        rerunWorkflowRun: Symbol('rerun'),
      },
    });
    const lane = makeLane({ stage: 'ci-wait', ciReruns: Number.POSITIVE_INFINITY });
    assert.equal(await ciWait(rt, lane), 'pause');
    assert.equal(lane.lastLog, 'waiting for CI');
  }

  {
    const { rt } = makeRuntime({
      config: { maxFixRounds: Number.NaN },
      forge: {
        checks: async () => [{ name: 'ci', status: 'completed', conclusion: 'failure' }],
        failedLog: async () => Symbol('log'),
      },
    });
    rt.recordCheckFailure = () => ({ sig: Symbol('sig'), repeated: 'yes' });
    const lane = makeLane({ stage: 'ci-wait', fixRound: Object.create(null), failedRounds: Symbol('f') });
    assert.equal(await ciWait(rt, lane), 'stop');
    assert.equal(lane.fixRound, 0);
    assert.equal(Number.isNaN(lane.failedRounds), false);
  }
});

test('review guards malformed diffs, checks, local checks, timeouts, and harness outcomes', async () => {
  for (const pr of [null, undefined, 0, -2, 1.2, Number.NaN, Infinity, '7', Symbol('pr'), Object.create(null)]) {
    const { rt } = makeRuntime();
    assert.equal(await review(rt, makeLane({ pr })), 'stop');
  }

  {
    const { rt, prompts, receipts } = makeRuntime({
      config: {
        requiredChecks: [Symbol('req'), '  ci  ', 'bad\0', Object.create(null), ''],
        sensitivePaths: [Symbol('path'), 'secrets/', Object.create(null), 'a\0b', '   '],
        reviewTimeoutSec: Symbol('timeout'),
        checkTimeoutSec: Number.NaN,
      },
      forge: {
        diff: async () => Symbol('diff'),
        checks: async () => [null, { name: Symbol('n'), conclusion: Object.create(null), status: 'success' }, { name: 'ci', conclusion: 'success', status: 'completed' }],
        changedFiles: async () => Symbol('files'),
      },
      git: {
        changedFiles: async () => [Symbol('file'), 'runtime/registry.ts', 'test/runtime/lanes-stages-pr.test.mjs'],
      },
    });
    const lane = makeLane({
      lastLocalCheck: { command: Symbol('cmd'), exit: Object.create(null) },
      head: 'abc1234',
      tokens: Symbol('tokens'),
    });
    assert.equal(await review(rt, lane), 'continue');
    assert.equal(receipts[0].durationMs, 0);
    assert.match(prompts[0], /exit unknown/);
    assert.match(prompts[0], /ci: success/);
    assert.equal(Number.isNaN(lane.fixRound), false);
  }

  {
    const { rt } = makeRuntime();
    rt.config.roles = Object.create(null);
    assert.equal(await review(rt, makeLane()), 'stop');
  }

  {
    const { rt, prompts } = makeRuntime({
      forge: {
        listIssues: async () => [makeIssue({ body: 'Files: runtime/a.ts\n' })],
      },
      git: { changedFiles: async () => { throw Symbol('changed'); } },
    });
    assert.equal(await review(rt, makeLane({ lastLocalCheck: Symbol('local') })), 'continue');
    assert.match(prompts[0], /not recorded/);
    assert.doesNotMatch(prompts[0], /Unlisted non-test files/);
  }

  const badOutcomes = [
    null,
    undefined,
    Symbol('outcome'),
    Object.create(null),
    { result: null },
    { result: Symbol('result') },
    { result: { status: 'ok', verdict: 'reject', evidence: Symbol('evidence') } },
    { result: { status: 'ok', verdict: 'pass', evidence: [Symbol('line'), Object.create(null), '   ', 'bad\0line'] } },
    { result: { status: Symbol('status'), verdict: Object.create(null), evidence: 'not-array', runId: Symbol('run') } },
    { result: { status: 'ok', verdict: 'reject', evidence: ['real evidence'], runId: 'writer-1' }, tokens: Symbol('tokens') },
  ];
  for (const outcome of badOutcomes) {
    const { rt, blocked } = makeRuntime({
      rt: {
        harnessFor: () => ({ run: async () => outcome }),
      },
    });
    const lane = makeLane({ writerRunId: 'writer-1', fixRound: Number.NaN });
    const step = await review(rt, lane);
    assert.ok(step === 'stop' || step === 'continue');
    assert.equal(Number.isNaN(lane.fixRound), false);
    if (step === 'stop') assert.ok(blocked.length >= 1);
  }

  {
    let statusCalls = 0;
    const { rt, logs, blocked } = makeRuntime({
      git: {
        porcelainStatus: async () => {
          statusCalls += 1;
          return statusCalls === 1 ? [] : [' M a.ts'];
        },
        restoreClean: async () => { throw Object.create(null); },
      },
    });
    const lane = makeLane();
    assert.equal(await review(rt, lane), 'stop');
    assert.ok(logs.some((line) => /cleanup failed/.test(line) && /object Object/.test(line)));
    assert.equal(blocked.length, 1);
    assert.equal(lane.stage, 'blocked');
  }

  {
    let symbolStatusCalls = 0;
    const { rt, logs } = makeRuntime({
      git: {
        porcelainStatus: async () => {
          symbolStatusCalls += 1;
          return symbolStatusCalls === 1 ? [] : [' M a.ts'];
        },
        restoreClean: async () => { throw Symbol('cleanup'); },
      },
    });
    assert.equal(await review(rt, makeLane()), 'stop');
    assert.ok(logs.some((line) => /Symbol\(cleanup\)/.test(line)));
  }
});

test('merge guards malformed issue, pr, update, and defaultHead payloads', async () => {
  for (const issue of [null, undefined, 0, -1, 1.5, Number.NaN, '42', Symbol('issue'), Object.create(null)]) {
    const { rt } = makeRuntime();
    const merged = [];
    rt.forge.merge = async (num) => { merged.push(num); };
    assert.equal(await merge(rt, makeLane({ stage: 'merge', issue })), 'stop');
    assert.deepEqual(merged, []);
  }
  for (const pr of [null, undefined, -7, Number.NaN, Infinity, '7', Symbol('pr'), Object.create(null)]) {
    const { rt } = makeRuntime();
    assert.equal(await merge(rt, makeLane({ stage: 'merge', pr })), 'stop');
  }

  {
    const { rt } = makeRuntime();
    rt.git.updateFromDefault = Symbol('update');
    rt.forge.merge = async () => { throw new Error('should not merge'); };
    assert.equal(await merge(rt, makeLane({ stage: 'merge' })), 'stop');
  }

  for (const updated of [null, undefined, Symbol('updated'), [], Object.create(null), { status: Symbol('conflict'), head: Symbol('head') }, { status: 'clean' }]) {
    const merged = [];
    const { rt } = makeRuntime({
      git: { updateFromDefault: async () => updated },
      forge: { merge: async (num) => { merged.push(num); } },
    });
    assert.equal(await merge(rt, makeLane({ stage: 'merge' })), 'stop');
    assert.deepEqual(merged, []);
  }

  {
    const { rt } = makeRuntime({
      git: { updateFromDefault: async () => { throw throwingToString(); } },
    });
    assert.equal(await merge(rt, makeLane({ stage: 'merge' })), 'stop');
  }

  {
    const { rt, logs } = makeRuntime({
      config: { pinAfterMerge: true },
      forge: { defaultHead: async () => { throw Object.create(null); } },
    });
    const lane = makeLane({ stage: 'merge' });
    assert.equal(await merge(rt, lane), 'stop');
    assert.ok(logs.some((line) => /defaultHead\(\) failed after merge #42/.test(line) && /object Object/.test(line)));
    assert.equal(lane.issue, null);
    assert.equal(lane.stage, 'idle');
  }

  {
    const { rt, logs, state } = makeRuntime({
      config: { pinAfterMerge: true },
      forge: { defaultHead: async () => Symbol('sha') },
    });
    assert.equal(await merge(rt, makeLane({ stage: 'merge' })), 'stop');
    assert.equal(state.pendingPin, undefined);
    assert.ok(logs.some((line) => /empty SHA/i.test(line)));
  }

  {
    const { rt, state } = makeRuntime({
      config: { pinAfterMerge: true },
      forge: { defaultHead: async () => 'dead\0beef' },
    });
    assert.equal(await merge(rt, makeLane({ stage: 'merge' })), 'stop');
    assert.equal(state.pendingPin, undefined);
  }
});
