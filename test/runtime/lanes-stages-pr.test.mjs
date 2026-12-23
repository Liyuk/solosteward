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
