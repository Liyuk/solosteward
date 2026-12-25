import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  activeLaneBranch,
  blockedNote,
  buildFallbackCandidates,
  byAge,
  cleanupLaneWorktree,
  displayStage,
  failureCause,
  findLanePull,
  hasLabel,
  hasStateLabel,
  isPullMergeable,
  isTestPath,
  laneBranch,
  legacyLaneBranch,
  listedPaths,
  maybePruneStaleWorktrees,
  promptFor,
  prSignOff,
  pullRequestBody,
  recordLaneFallbackSwitch,
  remember,
  resumeContext,
  roleWrites,
  runLaneHarness,
  runSpawn,
} from '../../runtime/lanes/helpers.ts';
import { BudgetCircuitBreakerError } from '../../runtime/safety.ts';
import { projectDir } from '../../runtime/registry.ts';

function makeLane(overrides = {}) {
  return {
    id: 'lane-1',
    issue: 123,
    stage: 'implement',
    fixRound: 0,
    failedRounds: 0,
    tokens: [],
    ...overrides,
  };
}

test('displayStage guards non-finite fixRound and truncates fractional values', () => {
  assert.equal(displayStage(makeLane({ stage: 'fix', fixRound: NaN })), 'fix 1');
  assert.equal(displayStage(makeLane({ stage: 'fix', fixRound: Infinity })), 'fix 1');
  assert.equal(displayStage(makeLane({ stage: 'fix', fixRound: -Infinity })), 'fix 1');
  assert.equal(displayStage(makeLane({ stage: 'fix', fixRound: 0 })), 'fix 1');
  assert.equal(displayStage(makeLane({ stage: 'fix', fixRound: -3 })), 'fix 1');
  assert.equal(displayStage(makeLane({ stage: 'fix', fixRound: 0.9 })), 'fix 1');
  assert.equal(displayStage(makeLane({ stage: 'fix', fixRound: 2.9 })), 'fix 2');
  assert.equal(displayStage(makeLane({ stage: 'fix', fixRound: 4 })), 'fix 4');
  assert.equal(displayStage(makeLane({ stage: 'review', fixRound: 3 })), 'review');
});

test('isPullMergeable normalizes mergeable and mergeStateStatus with trim and uppercase', () => {
  assert.equal(isPullMergeable({ mergeable: false }), false);
  assert.equal(isPullMergeable({ mergeable: 'CONFLICTING' }), false);
  assert.equal(isPullMergeable({ mergeable: 'conflicting' }), false);
  assert.equal(isPullMergeable({ mergeable: '  conflicting  ' }), false);
  assert.equal(isPullMergeable({ mergeable: ' Conflicting\n' }), false);
  assert.equal(isPullMergeable({ mergeable: 'MERGEABLE' }), true);
  assert.equal(isPullMergeable({ mergeable: true }), true);
  assert.equal(isPullMergeable({ mergeable: null }), true);

  for (const status of ['DIRTY', 'dirty', ' dirty ', 'DRAFT', 'draft', ' draft ', 'UNSTABLE', 'unstable', ' unstable ']) {
    assert.equal(isPullMergeable({ mergeStateStatus: status }), false, `expected ${JSON.stringify(status)} to be rejected`);
  }
  assert.equal(isPullMergeable({ mergeStateStatus: 'CLEAN' }), true);
  assert.equal(isPullMergeable({ mergeStateStatus: ' clean ' }), true);
  assert.equal(isPullMergeable({ mergeStateStatus: null }), true);
});

test('recordLaneFallbackSwitch falls back to Date.now() for non-finite or out-of-range timestamps', async () => {
  const home = mkdtempSync(join(tmpdir(), 'ss-lanes-helpers-'));
  try {
    const slug = 'owner__repo';
    const invalidValues = [NaN, Infinity, -Infinity, 8.64e15 + 1, -(8.64e15 + 1)];
    const logs = [];
    const sw = {
      fromHarness: 'codex',
      fromModel: 'gpt-5',
      toHarness: 'claude',
      toModel: 'sonnet',
      reason: 'rate limit',
    };
    const lane = makeLane({ id: 'lane-fb', issue: 42 });

    for (const badNow of invalidValues) {
      const before = Date.now();
      await recordLaneFallbackSwitch(
        {
          deps: { home, slug },
          log: (line) => logs.push(line),
          nowMs: () => badNow,
        },
        lane,
        'implement',
        'implementer',
        sw,
      );
      const after = Date.now();

      const file = join(projectDir(home, slug), 'state', 'fallback-switches.jsonl');
      const lines = readFileSync(file, 'utf8').trim().split('\n');
      const last = JSON.parse(lines[lines.length - 1]);
      const parsedMs = Date.parse(last.at);
      assert.ok(Number.isFinite(parsedMs), `expected valid ISO timestamp for ${String(badNow)}, got ${last.at}`);
      assert.ok(parsedMs >= before - 5 && parsedMs <= after + 5, `expected fallback timestamp near Date.now() for ${String(badNow)}`);
    }

    // A valid in-range timestamp is preserved verbatim.
    const validTs = Date.UTC(2025, 0, 2, 3, 4, 5, 678);
    await recordLaneFallbackSwitch(
      {
        deps: { home, slug },
        log: (line) => logs.push(line),
        nowMs: () => validTs,
      },
      lane,
      'review',
      'reviewer',
      sw,
    );
    const file = join(projectDir(home, slug), 'state', 'fallback-switches.jsonl');
    const lines = readFileSync(file, 'utf8').trim().split('\n');
    const last = JSON.parse(lines[lines.length - 1]);
    assert.equal(last.at, new Date(validTs).toISOString());
    assert.equal(lines.length, invalidValues.length + 1);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('maybePruneStaleWorktrees guards non-finite nowMs, backward clock jumps, and invalid intervalMs', async () => {
  const lanes = [makeLane({ issue: 10 })];
  const logs = [];

  // Non-finite nowMs should not poison lastWorktreePruneAt.
  {
    let calls = 0;
    const git = { pruneWorktrees: async () => { calls += 1; return 0; } };
    await maybePruneStaleWorktrees(git, lanes, () => NaN, (l) => logs.push(l), 10_000);
    assert.equal(calls, 1);
    // Immediately calling with current time is throttled by the valid fallback timestamp.
    await maybePruneStaleWorktrees(git, lanes, () => Date.now(), (l) => logs.push(l), 10_000);
    assert.equal(calls, 1);
    // Calling well after Date.now() prunes again.
    await maybePruneStaleWorktrees(git, lanes, () => Date.now() + 20_000, (l) => logs.push(l), 10_000);
    assert.equal(calls, 2);
  }

  // Backward clock jump (now < prev) should prune instead of suppressing until clock catches up.
  {
    let calls = 0;
    let now = 100_000;
    const git = { pruneWorktrees: async () => { calls += 1; return 0; } };
    await maybePruneStaleWorktrees(git, lanes, () => now, (l) => logs.push(l), 60_000);
    assert.equal(calls, 1);

    // Within interval forward -> throttled.
    now = 110_000;
    await maybePruneStaleWorktrees(git, lanes, () => now, (l) => logs.push(l), 60_000);
    assert.equal(calls, 1);

    // Clock jumps backward -> prunes and resets lastWorktreePruneAt to new now.
    now = 50_000;
    await maybePruneStaleWorktrees(git, lanes, () => now, (l) => logs.push(l), 60_000);
    assert.equal(calls, 2);

    // Immediately after reset within interval -> throttled.
    now = 60_000;
    await maybePruneStaleWorktrees(git, lanes, () => now, (l) => logs.push(l), 60_000);
    assert.equal(calls, 2);
  }

  // Non-finite or negative intervalMs falls back to DEFAULT_WORKTREE_PRUNE_INTERVAL_MS (15 minutes).
  for (const badInterval of [NaN, Infinity, -Infinity, -1, -5000]) {
    let calls = 0;
    let now = 1_000_000;
    const git = { pruneWorktrees: async () => { calls += 1; return 0; } };
    await maybePruneStaleWorktrees(git, lanes, () => now, (l) => logs.push(l), badInterval);
    assert.equal(calls, 1, `initial call should prune for interval ${String(badInterval)}`);

    now += 14 * 60 * 1000;
    await maybePruneStaleWorktrees(git, lanes, () => now, (l) => logs.push(l), badInterval);
    assert.equal(calls, 1, `should still be throttled at 14m for interval ${String(badInterval)}`);

    now += 2 * 60 * 1000;
    await maybePruneStaleWorktrees(git, lanes, () => now, (l) => logs.push(l), badInterval);
    assert.equal(calls, 2, `should prune at 16m for interval ${String(badInterval)}`);
  }
});

const sym = Symbol('lane');
const nil = Object.create(null);

function assertNoNaN(value, label) {
  const text = typeof value === 'string' ? value : JSON.stringify(value);
  assert.equal(text.includes('NaN'), false, label);
  if (typeof value === 'number') assert.equal(Number.isNaN(value), false, label);
}

function roleConfig(model) {
  return { harness: 'command', model, command: 'true' };
}

function harnessRuntime(overrides = {}) {
  const config = {
    roles: {
      implementer: roleConfig('impl-model'),
      reviewer: roleConfig('rev-model'),
      fixer: roleConfig('fix-model'),
      splitter: roleConfig('split-model'),
    },
    fallbackModel: 'fb-model',
    escalationModel: 'esc-model',
    sensitivePaths: ['runtime/safety.ts'],
    ...overrides.config,
  };
  return {
    deps: {
      spawn() { throw new Error('spawn should not run'); },
      env: {},
      ...overrides.deps,
    },
    config,
    state: { lanes: [], ...overrides.state },
    nowMs: overrides.nowMs ?? (() => 1_700_000_000_000),
    log: overrides.log ?? (() => {}),
    effectiveModel: overrides.effectiveModel ?? (() => 'effective-model'),
    harnessFor: overrides.harnessFor ?? (() => ({
      name: 'test',
      supportsJsonSchema: false,
      async run() {
        return {
          result: {
            runId: 'run-1',
            status: 'ok',
            verdict: 'pass',
            head: 'abc',
            artifacts: ['runtime/a.ts'],
            evidence: ['shipped'],
            usage: { input: 1, output: 2, parseOk: true },
          },
          retryable: false,
          tokens: { input: 1, output: 2, thinking: 0, cacheRead: 0, total: 3 },
          effectiveModel: 'used-model',
        };
      },
    })),
  };
}

test('string and branch helpers guard nullish, symbol, blank, and NUL inputs', () => {
  assert.equal(prSignOff(undefined), (process.env.RT_PR_SIGN_OFF ?? '').trim());
  assert.equal(prSignOff(null), '');
  assert.equal(prSignOff(sym), '');
  assert.equal(prSignOff('nope'), '');
  assert.equal(prSignOff({ RT_PR_SIGN_OFF: sym }), '');
  assert.equal(prSignOff({ RT_PR_SIGN_OFF: '  signed  ' }), 'signed');
  assert.equal(prSignOff({ RT_PR_SIGN_OFF: 'bad\0sign' }), '');
  assert.equal(prSignOff({ get RT_PR_SIGN_OFF() { throw nil; } }), '');
  const nullEnv = Object.create(null);
  nullEnv.RT_PR_SIGN_OFF = '  null-proto  ';
  assert.equal(prSignOff(nullEnv), 'null-proto');
  assert.equal(prSignOff(Object.create(null)), '');

  assert.equal(laneBranch(42), 'ss/42');
  assert.equal(legacyLaneBranch(42), 'rt/42');
  for (const bad of [null, undefined, sym, '42', 0, -1, 1.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
    assert.equal(laneBranch(bad), 'ss/0', `laneBranch ${String(bad)}`);
    assert.equal(legacyLaneBranch(bad), 'rt/0');
    assertNoNaN(pullRequestBody(bad, { RT_PR_SIGN_OFF: 'ok' }));
  }
  assert.equal(pullRequestBody(9, null), 'Closes #9\n');
  assert.equal(pullRequestBody(9, { RT_PR_SIGN_OFF: '  — ok  ' }), 'Closes #9\n\n— ok\n');
  assert.equal(blockedNote('stalled'), '<!-- ss:note -->\nstalled\n');
  assert.equal(blockedNote(sym), '<!-- ss:note -->\n\n');
  assert.equal(blockedNote(nil), '<!-- ss:note -->\n\n');
  assert.equal(blockedNote('keep\0going').includes('\0'), false);
  assert.match(blockedNote('keep\0going'), /keepgoing/);
});

test('display, path, merge, label, age, and prompt helpers tolerate malformed records', () => {
  const fixLane = Object.create(null);
  fixLane.stage = 'fix';
  fixLane.fixRound = 2.9;
  assert.equal(displayStage(fixLane), 'fix 2');
  assert.equal(displayStage(null), '');
  assert.equal(displayStage(sym), '');
  assert.equal(displayStage({ stage: sym, fixRound: 4 }), '');
  assert.equal(displayStage({ stage: 'review\0', fixRound: 3 }), '');
  assertNoNaN(displayStage({ stage: 'fix', fixRound: NaN }));

  assert.equal(isTestPath('test/runtime/a.test.mjs'), true);
  assert.equal(isTestPath('src/a.ts'), false);
  assert.equal(isTestPath('src/a.spec.ts'), true);
  assert.equal(isTestPath(null), false);
  assert.equal(isTestPath(sym), false);
  assert.equal(isTestPath('test/a.test.ts\0'), false);

  assert.deepEqual(listedPaths('Files: runtime/a.ts, test/a.test.mjs'), ['runtime/a.ts', 'test/a.test.mjs']);
  assert.deepEqual(listedPaths(null), []);
  assert.deepEqual(listedPaths(sym), []);
  assert.deepEqual(listedPaths(nil), []);
  const nulPaths = listedPaths('Files: runtime/a.ts\0hidden, runtime/b.ts');
  assert.ok(nulPaths.includes('runtime/b.ts'));
  assert.equal(nulPaths.some((path) => path.includes('\0')), false);

  assert.equal(isPullMergeable({ mergeStateStatus: ' CLEAN ' }), true);
  assert.equal(isPullMergeable(null), false);
  assert.equal(isPullMergeable(sym), false);
  assert.equal(isPullMergeable(nil), true);
  const dirty = Object.create(null);
  dirty.mergeStateStatus = ' dirty ';
  assert.equal(isPullMergeable(dirty), false);
  assert.equal(isPullMergeable({ mergeStateStatus: sym, mergeable: sym }), true);
  assert.equal(isPullMergeable({ mergeable: false }), false);
  assert.equal(isPullMergeable({ mergeStateStatus: 'DIRTY\0' }), false);

  const labeled = Object.create(null);
  labeled.labels = ['ss:go', 'rt:wip'];
  assert.equal(hasLabel(labeled, 'ss:go'), true);
  assert.equal(hasStateLabel(labeled, 'go'), true);
  assert.equal(hasStateLabel(labeled, 'wip'), true);
  assert.equal(hasLabel(null, 'ss:go'), false);
  assert.equal(hasLabel({ labels: 'ss:go' }, 'ss:go'), false);
  assert.equal(hasLabel({ labels: nil }, 'ss:go'), false);
  assert.equal(hasLabel(labeled, sym), false);
  assert.equal(hasLabel(labeled, 'ss:go\0'), false);
  assert.equal(hasStateLabel(labeled, sym), false);
  assert.equal(hasStateLabel(null, 'go'), false);

  const older = Object.create(null);
  older.number = 2;
  older.createdAt = '2020-01-02T00:00:00Z';
  const newer = Object.create(null);
  newer.number = 9;
  newer.createdAt = '2020-01-03T00:00:00Z';
  assert.ok(byAge(older, newer) < 0);
  assert.equal(byAge(null, null), 0);
  assert.equal(byAge(sym, { number: sym, createdAt: sym }), 0);
  assert.equal(Number.isNaN(byAge({ number: NaN }, { number: Infinity })), false);
  assert.equal(byAge({ number: 3, createdAt: 'nope' }, { number: 8, createdAt: sym }), -5);

  const prompt = promptFor('implementer', {
    number: 7,
    title: 'Title',
    body: 'Files: runtime/a.ts\nDo the work',
    labels: [],
  }, 'extra');
  assert.match(prompt, /Role: implementer/);
  assert.match(prompt, /Issue #7/);
  assert.match(prompt, /runtime\/a.ts/);
  assert.match(prompt, /extra/);
  const badPrompt = promptFor(sym, nil, sym);
  assert.equal(badPrompt.includes('NaN'), false);
  assert.match(badPrompt, /Issue #0/);
  assert.equal(promptFor('role\0', { number: 1, title: 't\0', body: sym, labels: null }, 'x\0').includes('\0'), false);

  assert.equal(roleWrites('implement'), true);
  assert.equal(roleWrites('fix'), true);
  assert.equal(roleWrites('review'), false);
  assert.equal(roleWrites(sym), false);
  assert.equal(roleWrites(nil), false);
  assert.equal(roleWrites(''), false);
});

test('forge, git, fallback, and harness helpers guard malformed payloads and throwing callbacks', async () => {
  assert.equal(await findLanePull(null, 4), null);
  assert.equal(await findLanePull(sym, 4), null);
  assert.equal(await findLanePull({}, 4), null);
  let pulls = 0;
  const throwingForge = {
    async findPull() {
      pulls += 1;
      throw nil;
    },
  };
  assert.equal(await findLanePull(throwingForge, 4), null);
  assert.equal(pulls, 2);
  assert.equal(await activeLaneBranch(null, 4), 'ss/4');
  assert.equal(await activeLaneBranch({ findPull: async () => ({ branch: sym }) }, 8), 'ss/8');
  assert.equal(await activeLaneBranch({ findPull: async () => ({ branch: '  ss/8  ' }) }, 8), 'ss/8');
  assert.equal(await activeLaneBranch({ findPull: async () => { throw new TypeError('boom'); } }, NaN), 'ss/0');

  const git = {
    async status() {
      return { dirty: [sym, 'a.ts', 'bad\0.ts'], stat: 12 };
    },
  };
  const resumed = await resumeContext(git, { failedRounds: 1, lastFailure: { kind: 'timeout' } }, '/tmp/wt', 15);
  assert.match(resumed, /timeout after 15s/);
  assert.match(resumed, /a.ts/);
  assert.equal(resumed.includes('NaN'), false);
  assert.equal(resumed.includes('\0'), false);
  assert.equal(await resumeContext(null, { failedRounds: 2 }, '/tmp/wt', 15), '');
  assert.equal(await resumeContext(git, null, '/tmp/wt', 15), '');
  assert.equal(await resumeContext({ status: async () => nil }, { lastFailure: 'x' }, '/tmp/wt\0', NaN), '');
  assert.equal(await resumeContext({ status: async () => { throw sym; } }, { failedRounds: 2 }, '/tmp/wt', Infinity), '');
  const nonFiniteTimeout = await resumeContext(git, { lastFailure: { kind: 'timeout' } }, '/tmp/wt', NaN);
  assert.match(nonFiniteTimeout, /timeout after 0s/);

  const candidates = buildFallbackCandidates({
    config: {
      sensitivePaths: ['ok.ts', 1, 'bad\0.ts'],
      fallbackChain: [
        { harness: 'command', model: 'm1', command: 'true', effort: 'low' },
        null,
        'bad',
        sym,
        { harness: 'missing', model: 'x' },
        { harness: 'command\0', model: 'm', command: 'true' },
        { harness: 'command', model: sym, command: 'true' },
      ],
    },
    spawn() {},
  });
  assert.equal(candidates.length, 1);
  assert.equal(candidates[0].model, 'm1');
  assert.equal(candidates[0].harness, 'command');
  assert.equal(candidates[0].effort, 'low');
  assert.equal(typeof candidates[0].adapter.run, 'function');
  assert.deepEqual(buildFallbackCandidates(null), []);
  assert.deepEqual(buildFallbackCandidates(nil), []);
  assert.deepEqual(buildFallbackCandidates({ config: null }), []);
  assert.deepEqual(buildFallbackCandidates({ config: { fallbackChain: 'nope' } }), []);
  assert.deepEqual(buildFallbackCandidates({
    config: { fallbackChain: [{ harness: 'command', model: 'm', command: 'true' }] },
    spawn() {},
    makeHarness() { throw nil; },
  }), []);
  assert.deepEqual(buildFallbackCandidates({
    config: Object.assign(Object.create(null), {
      fallbackChain: [{ harness: 'command', model: 'from-null', command: 'true' }],
    }),
    spawn() {},
  }).map((item) => item.model), ['from-null']);

  const home = mkdtempSync(join(tmpdir(), 'ss-lanes-malformed-'));
  try {
    const logs = [];
    await assert.doesNotReject(() => recordLaneFallbackSwitch(null, null, sym, sym, null));
    await assert.doesNotReject(() => recordLaneFallbackSwitch({
      deps: { home: `${home}\0`, slug: 'owner__repo' },
      log() { throw nil; },
      nowMs() { throw sym; },
    }, { id: sym, issue: NaN }, 'implement', 'implementer', { fromHarness: sym, fromModel: nil, toHarness: 'next', toModel: 'm', reason: 'why\0' }));
    await recordLaneFallbackSwitch({
      deps: { home, slug: 'owner__repo' },
      log(line) { logs.push(line); },
      nowMs() { throw nil; },
    }, Object.assign(Object.create(null), { id: 'lane-z', issue: 9 }), 'review', 'reviewer', {
      fromHarness: 'a',
      fromModel: 'b',
      toHarness: 'c',
      toModel: 'd',
      reason: 'rate limit',
    });
    assert.match(logs.at(-1), /lane-z review fallback switch: a\/b -> c\/d/);
    const file = join(projectDir(home, 'owner__repo'), 'state', 'fallback-switches.jsonl');
    const row = JSON.parse(readFileSync(file, 'utf8').trim().split('\n').at(-1));
    assert.equal(Number.isNaN(Date.parse(row.at)), false);
    assert.equal(row.issue, 9);
    assert.equal(row.reason, 'rate limit');
  } finally {
    rmSync(home, { recursive: true, force: true });
  }

  const lane = makeLane({ tokens: [], failedRounds: 0 });
  const rt = harnessRuntime();
  const happy = await runLaneHarness(rt, lane, 'implement', 'implementer', {
    role: 'implementer',
    prompt: 'do it',
    worktree: '/tmp/wt',
    write: true,
    model: 'request-model',
    effort: 'high',
    timeoutSec: 30,
  });
  assert.equal(happy.outcome.result.status, 'ok');
  assert.equal(happy.model, 'impl-model');
  assert.equal(happy.outcome.result.runId, 'run-1');
  assert.equal(happy.outcome.tokens.step, 'implement');
  assert.equal(rt.state.dailyBudget.invocations, 1);

  const tripped = makeLane({ tokens: Array.from({ length: 12 }, () => ({ step: 'x', input: 1, output: 1, thinking: 0, cacheRead: 0, total: 2 })) });
  await assert.rejects(
    () => runLaneHarness(harnessRuntime(), tripped, 'implement', 'implementer', { role: 'implementer', prompt: 'x', worktree: '/tmp', write: true, model: 'm', timeoutSec: 1 }),
    BudgetCircuitBreakerError,
  );

  const malformed = await runLaneHarness(null, null, sym, sym, null);
  assert.equal(malformed.outcome.result.status, 'error');
  assertNoNaN(malformed.model);
  const badConfig = await runLaneHarness(harnessRuntime({ config: { roles: null } }), makeLane(), 'implement', 'implementer', nil);
  assert.equal(badConfig.outcome.result.status, 'error');
  const badOutcome = await runLaneHarness(harnessRuntime({
    nowMs() { throw nil; },
    log() { throw sym; },
    deps: { createHarness() { throw nil; } },
    harnessFor() {
      return { name: 'bad', supportsJsonSchema: false, async run() { return { result: nil, tokens: sym }; } };
    },
  }), makeLane(), 'fix', 'fixer', { worktree: '/tmp/wt', prompt: 'p\0', model: sym, timeoutSec: NaN });
  assert.equal(badOutcome.outcome.result.status, 'error');
  assert.equal(badOutcome.outcome.result.evidence.join('').includes('NaN'), false);

  const symbolTokens = await runLaneHarness(harnessRuntime({
    harnessFor() {
      return {
        name: 'sym-tokens',
        supportsJsonSchema: false,
        async run() {
          return {
            result: { runId: 'run-sym', status: 'ok', verdict: null, head: null, artifacts: [], evidence: ['kept'], usage: null },
            tokens: sym,
          };
        },
      };
    },
  }), makeLane(), 'implement', 'implementer', {
    role: 'implementer', prompt: 'p', worktree: '/tmp/wt', write: true, model: 'm', timeoutSec: 1,
  });
  assert.equal(symbolTokens.outcome.tokens, null);
  assert.equal(symbolTokens.outcome.result.evidence[0], 'kept');

  const finiteTokens = await runLaneHarness(harnessRuntime({
    harnessFor() {
      return {
        name: 'bad-numbers',
        supportsJsonSchema: false,
        async run() {
          return {
            result: { status: 'ok', evidence: [] },
            tokens: { input: Number.NaN, output: '2', thinking: Infinity, cacheRead: -1, total: 4 },
          };
        },
      };
    },
  }), makeLane(), 'implement', 'implementer', {
    role: 'implementer', prompt: 'p', worktree: '/tmp/wt', write: true, model: 'm', timeoutSec: 1,
  });
  assert.deepEqual(finiteTokens.outcome.tokens, { step: 'implement', input: 0, output: 0, thinking: 0, cacheRead: -1, total: 4 });

  for (const worktree of ['/tmp/wt\0', '', '   ', '\t', sym, nil, 12, null, undefined]) {
    let harnessCalls = 0;
    const skipped = await runLaneHarness(harnessRuntime({
      harnessFor() {
        harnessCalls += 1;
        return {
          name: 'should-not-run',
          supportsJsonSchema: false,
          async run(request) {
            harnessCalls += 1;
            return { result: { status: 'ok', evidence: [request?.worktree ?? ''] } };
          },
        };
      },
    }), makeLane(), 'implement', 'implementer', {
      role: 'implementer',
      prompt: 'p',
      worktree,
      write: true,
      model: 'm',
      timeoutSec: 1,
    });
    assert.equal(harnessCalls, 0, `harness should be skipped for ${typeof worktree} worktree`);
    assert.equal(skipped.outcome.result.status, 'error');
    assert.equal(skipped.model, '');
    assert.equal(JSON.stringify(skipped).includes('\0'), false);
    assert.match(skipped.outcome.result.evidence.join(' '), /invalid worktree/);
  }
  const thrownHarness = await runLaneHarness(harnessRuntime({
    harnessFor() { throw new TypeError('bad harness'); },
  }), makeLane(), 'review', 'reviewer', { role: 'reviewer', prompt: 'p', worktree: '/tmp', write: false, model: 'm', timeoutSec: 1 });
  assert.equal(thrownHarness.outcome.result.status, 'error');
  await assert.doesNotReject(() => runLaneHarness(harnessRuntime({
    effectiveModel() { throw nil; },
    harnessFor() { throw nil; },
  }), makeLane(), 'implement', sym, sym));
});

test('remember applies runLaneHarness stage step instead of a blank token step', async () => {
  const stages = [
    ['implement', 'implementer'],
    ['fix', 'fixer'],
    ['review', 'reviewer'],
  ];
  for (const [stage, role] of stages) {
    const lane = makeLane({ tokens: [], writerRunId: null, reviewRunId: null });
    const ran = await runLaneHarness(harnessRuntime({
      harnessFor() {
        return {
          name: 'stage-step',
          supportsJsonSchema: false,
          async run() {
            const tokens = Object.create(null);
            tokens.step = '';
            tokens.input = 7;
            tokens.output = 8;
            tokens.thinking = Number.NaN;
            tokens.cacheRead = 0;
            tokens.total = 15;
            return {
              result: {
                runId: `run-${stage}`,
                status: 'ok',
                verdict: stage === 'review' ? 'pass' : null,
                head: 'abc',
                artifacts: [],
                evidence: ['kept'],
                usage: null,
              },
              tokens,
            };
          },
        };
      },
    }), lane, stage, role, {
      role,
      prompt: 'p',
      worktree: '/tmp/wt',
      write: stage !== 'review',
      model: 'm',
      timeoutSec: 1,
    });
    assert.equal(ran.outcome.tokens.step, stage);
    assert.equal(ran.outcome.tokens.input, 7);
    assert.equal(ran.outcome.tokens.thinking, 0);
    await remember(lane, stage, ran.outcome);
    assert.equal(lane.tokens.length, 1);
    assert.equal(lane.tokens[0].step, stage);
    assert.equal(lane.tokens[0].input, 7);
    assert.equal(lane.tokens[0].output, 8);
    assert.equal(JSON.stringify(lane.tokens).includes('NaN'), false);
    if (stage === 'review') assert.equal(lane.reviewRunId, `run-${stage}`);
    else assert.equal(lane.writerRunId, `run-${stage}`);
  }

  const blankLane = makeLane({ tokens: [] });
  const blank = await runLaneHarness(harnessRuntime({
    harnessFor() {
      return {
        name: 'blank-stage',
        supportsJsonSchema: false,
        async run() {
          return {
            result: { runId: 'run-blank', status: 'ok', evidence: [] },
            tokens: { step: 'implement', input: 1, output: 1, thinking: 0, cacheRead: 0, total: 2 },
          };
        },
      };
    },
  }), blankLane, 'fix\0', 'fixer', {
    role: 'fixer', prompt: 'p', worktree: '/tmp/wt', write: true, model: 'm', timeoutSec: 1,
  });
  assert.equal(blank.outcome.tokens.step, '');
  await remember(blankLane, 'fix\0', blank.outcome);
  assert.equal(blankLane.tokens[0].step, '');
  assert.equal(JSON.stringify(blankLane.tokens).includes('\0'), false);

  const symLane = makeLane({ tokens: [] });
  const symStage = await runLaneHarness(harnessRuntime(), symLane, sym, 'implementer', {
    role: 'implementer', prompt: 'p', worktree: '/tmp/wt', write: true, model: 'm', timeoutSec: 1,
  });
  assert.equal(symStage.outcome.tokens.step, '');
  await assert.doesNotReject(() => remember(symLane, sym, symStage.outcome));
  assert.equal(symLane.tokens[0].step, '');

  for (const stage of ['implement', 'fix', 'review']) {
    const clobber = makeLane({ tokens: [] });
    await remember(clobber, stage, {
      result: { runId: `run-${stage}`, status: 'ok', evidence: [] },
      tokens: { step: '', input: 1, output: 2, thinking: 0, cacheRead: 0, total: 3 },
    });
    assert.equal(clobber.tokens[0].step, stage);
  }
});

test('remember and failureCause guard malformed outcomes and non-finite timeouts', async () => {
  const lane = makeLane({ tokens: [], writerRunId: 'old', reviewRunId: 'old' });
  await remember(lane, 'implement', {
    result: { runId: '  run-1  ', status: 'ok', evidence: [] },
    tokens: { input: 3, output: 4 },
  });
  assert.equal(lane.writerRunId, 'run-1');
  assert.equal(lane.tokens[0].step, 'implement');
  assert.equal(lane.tokens[0].input, 3);

  const frozenTokens = makeLane({ tokens: 'nope', writerRunId: 'keep' });
  await assert.doesNotReject(() => remember(frozenTokens, 'implement', { result: { runId: 'abc' }, tokens: { input: 1 } }));
  assert.equal(frozenTokens.writerRunId, 'abc');
  assert.equal(frozenTokens.tokens, 'nope');
  await assert.doesNotReject(() => remember(null, sym, nil));
  await assert.doesNotReject(() => remember(lane, 'review\0', { result: { runId: 'no\0pe' }, tokens: sym }));
  assert.equal(lane.reviewRunId, 'old');

  const nullLane = Object.create(null);
  nullLane.tokens = [];
  await remember(nullLane, 'review', { result: { runId: ' rev ' }, tokens: { output: 1 } });
  assert.equal(nullLane.reviewRunId, 'rev');

  assert.equal(failureCause({
    result: { status: 'error', evidence: ['boom', 'more'] },
  }, 30), 'last: error: boom; more');
  assert.equal(failureCause({ result: { status: 'timeout', evidence: sym } }, NaN), 'last: timeout after 0s');
  assert.equal(failureCause(null, sym), 'last: error');
  assert.equal(failureCause({ result: { status: sym, evidence: [sym, 'kept'] } }, Infinity), 'last: error: kept');
  assert.equal(failureCause({ result: nil }, 5).includes('NaN'), false);
});

test('runSpawn, cleanup, and prune guard invalid callbacks, paths, children, and non-Error throws', async () => {
  let spawned = 0;
  const spawn = () => {
    spawned += 1;
    const handlers = {};
    return {
      stdin: { end() {} },
      stdout: {
        on(event, fn) {
          if (event === 'data') fn(Symbol('chunk'));
        },
      },
      stderr: { on() {} },
      on(event, fn) {
        handlers[event] = fn;
        if (event === 'close') queueMicrotask(() => fn(0));
      },
      kill() { handlers.close?.(null); },
    };
  };
  const ok = await runSpawn(spawn, 'fake', ['--ok'], '/tmp', 5);
  assert.equal(ok.code, 0);
  assert.equal(spawned, 1);

  assert.equal((await runSpawn(null, 'fake', [], '/tmp', 1)).code, 1);
  assert.equal((await runSpawn(sym, 'fake', [], '/tmp', 1)).code, 1);
  assert.equal((await runSpawn(() => { throw nil; }, 'fake', [], '/tmp', 1)).code, 1);
  assert.equal((await runSpawn(() => null, 'fake', [], '/tmp', 1)).code, 1);
  assert.equal((await runSpawn(() => nil, 'cmd', [], '/tmp', 1)).code, 1);
  assert.equal((await runSpawn(spawn, '', [], '/tmp', 1)).code, 1);
  assert.equal((await runSpawn(spawn, 'cmd\0', [], '/tmp', 1)).code, 1);
  assert.equal((await runSpawn(spawn, 'cmd', ['ok', 'bad\0'], '/tmp', 1)).code, 1);
  assert.equal((await runSpawn(spawn, 'cmd', 'nope', '/tmp', 1)).code, 1);
  assert.equal((await runSpawn(spawn, 'cmd', [], '', 1)).code, 1);
  assert.equal((await runSpawn(spawn, 'cmd', [], '/tmp\0', 1)).code, 1);
  assert.equal((await runSpawn(spawn, 'cmd', [], '/tmp', 1, { PATH: 'bad\0' })).code, 1);
  assert.equal((await runSpawn(() => ({ on() { throw new RangeError('nope'); } }), 'cmd', [], '/tmp', sym)).code, 1);
  const childless = await runSpawn(() => ({ stdin: null }), 'cmd', [], '/tmp', NaN);
  assert.equal(childless.code, 1);

  const logs = [];
  await assert.doesNotReject(() => cleanupLaneWorktree(null, 3));
  await assert.doesNotReject(() => cleanupLaneWorktree({ git: null, log() {} }, NaN));
  await assert.doesNotReject(() => cleanupLaneWorktree({
    git: { async removeWorktree() { throw nil; } },
    log(line) { logs.push(line); },
  }, 6, 'ss/6'));
  assert.match(logs[0], /cleanup failed for #6/);
  assert.equal(logs[0].includes('\0'), false);
  let removed = 0;
  await cleanupLaneWorktree({
    git: { async removeWorktree(issue, branch) { removed += 1; assert.equal(issue, 6); assert.equal(branch, undefined); } },
    log() { throw nil; },
  }, 6);
  assert.equal(removed, 1);
  await cleanupLaneWorktree({
    git: { async removeWorktree() { removed += 1; } },
    log() {},
  }, 6, 'ss/6\0');
  assert.equal(removed, 1);

  const pruneGit = {
    async pruneWorktrees(active) {
      assert.equal(active.has(4), true);
      assert.equal(active.has(1.5), false);
      assert.equal([...active].every((issue) => Number.isSafeInteger(issue)), true);
      return 2;
    },
  };
  const pruned = await maybePruneStaleWorktrees(
    pruneGit,
    [{ issue: 4 }, { issue: NaN }, { issue: 1.5 }, null, sym, Object.assign(Object.create(null), { issue: 8 })],
    null,
    null,
  );
  assert.equal(pruned, 2);
  assert.equal(await maybePruneStaleWorktrees(pruneGit, [{ issue: 4 }], () => Date.now(), () => { throw nil; }, 60_000), 0);
  const failingGit = {
    async pruneWorktrees() { throw nil; },
  };
  const failedLogs = [];
  assert.equal(await maybePruneStaleWorktrees(failingGit, [{ issue: 1 }], () => 10, (line) => failedLogs.push(line), 0), 0);
  assert.match(failedLogs[0], /prune failed/);
  assert.equal(await maybePruneStaleWorktrees(null, [{ issue: 1 }], () => 1, () => {}), 0);
  assert.equal(await maybePruneStaleWorktrees({ pruneWorktrees: async () => 1 }, null, () => 1, () => {}), 0);
  assert.equal(await maybePruneStaleWorktrees({ pruneWorktrees: 'nope' }, [], () => { throw sym; }, sym), 0);
});
