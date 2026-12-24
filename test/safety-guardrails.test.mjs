import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { createGitClient } from '../runtime/git-github.ts';
import { runLaneCycle } from '../runtime/lanes.ts';
import {
  defaultProjectConfig,
  formatProjectConfig,
  parseConfigDocument,
  projectConfigFromDocument,
} from '../runtime/project-config.ts';
import { emptyState, projectDir } from '../runtime/registry.ts';
import {
  checkBudgetLimits,
  checkDailyBudgetExhausted,
  defaultBudgetLimits,
  detectWorktreeMutation,
  nextUtcMidnightIso,
  recordDailyBudgetUsage,
  resolveBudgetLimits,
  safetyFiles,
  sumLaneTokens,
  tokenCount,
  utcDateString,
} from '../runtime/safety.ts';
import { openSupervisorInbox } from '../runtime/supervisor-inbox.ts';
import { readVetoJsonl } from '../scripts/rt-bench/sources.mjs';

function roleOutcome(overrides = {}) {
  return {
    runId: 'run-1',
    status: 'ok',
    verdict: 'pass',
    head: null,
    artifacts: [],
    evidence: ['runtime/safety.ts:1 verified'],
    usage: { input: 100, output: 50, parseOk: true },
    ...overrides,
  };
}

function makeConfig(overrides = {}) {
  const config = defaultProjectConfig();
  config.checkCommand = 'node -e "process.exit(0)"';
  config.lanes = 1;
  config.maxFixRounds = 3;
  config.requiredChecks = ['ci'];
  for (const name of ['implementer', 'reviewer', 'fixer', 'splitter']) {
    config.roles[name] = { harness: 'command', model: 'fake-model', command: 'fake-harness', effort: 'low' };
  }
  return { ...config, ...overrides };
}

test('detectWorktreeMutation detects working-tree changes and HEAD changes', () => {
  const clean = detectWorktreeMutation(
    { head: 'abc123', status: [] },
    { head: 'abc123', status: [] },
  );
  assert.equal(clean.mutated, false);
  assert.equal(clean.headChanged, false);
  assert.deepEqual(clean.changedPaths, []);

  const fileMutated = detectWorktreeMutation(
    { head: 'abc123', status: [] },
    { head: 'abc123', status: [' M runtime/safety.ts', '?? rogue.txt'] },
  );
  assert.equal(fileMutated.mutated, true);
  assert.equal(fileMutated.headChanged, false);
  assert.deepEqual(fileMutated.changedPaths, ['runtime/safety.ts', 'rogue.txt']);
  assert.match(fileMutated.summary, /working tree mutated/);

  const headMutated = detectWorktreeMutation(
    { head: 'abc123', status: [] },
    { head: 'def456', status: [] },
  );
  assert.equal(headMutated.mutated, true);
  assert.equal(headMutated.headChanged, true);
  assert.match(headMutated.summary, /HEAD changed/);

  const removedWithKept = detectWorktreeMutation(
    { head: 'abc123', status: [' M kept.ts', '?? removed.txt'] },
    { head: 'abc123', status: [' M kept.ts'] },
  );
  assert.equal(removedWithKept.mutated, true);
  assert.deepEqual(removedWithKept.changedPaths, ['removed.txt']);

  const allCleared = detectWorktreeMutation(
    { head: 'abc123', status: [' M kept.ts', '?? removed.txt'] },
    { head: 'abc123', status: [] },
  );
  assert.equal(allCleared.mutated, true);
  assert.deepEqual(allCleared.changedPaths, ['kept.ts', 'removed.txt']);
});

test('reviewer read-only assertion fails closed, cleans up mutation, logs veto, and notifies supervisor on working-tree mutation', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'ss-review-ro-wt-'));
  const home = mkdtempSync(join(tmpdir(), 'ss-review-ro-home-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  t.after(() => rmSync(home, { recursive: true, force: true }));

  const t0 = Date.parse('2026-12-22T01:00:00.000Z');
  const slug = 'acme__demo';
  const state = emptyState(1);
  state.usageCheckedAt = new Date(t0).toISOString();
  state.usageCache = null;

  const issue = {
    number: 1439,
    title: 'Reviewer read-only check',
    body: 'Ensure reviewer cannot mutate worktree.',
    labels: ['ss:go', 'ss:wip'],
    state: 'open',
    createdAt: '2026-12-22T00:00:00.000Z',
  };
  const pr = {
    number: 2439,
    branch: 'ss/1439',
    headSha: 'sha-head-1',
    merged: false,
    body: 'Closes #1439\n',
    mergeable: 'MERGEABLE',
    mergeStateStatus: 'CLEAN',
  };

  state.lanes[0] = {
    ...state.lanes[0],
    issue: issue.number,
    title: issue.title,
    stage: 'review',
    fixRound: 0,
    failedRounds: 0,
    startedAt: new Date(t0).toISOString(),
    pr: pr.number,
    head: pr.headSha,
    reviewedHead: null,
    writerRunId: 'writer-1',
  };

  const addedLabels = [];
  const comments = [];
  let merged = false;
  let dirtyLines = [];
  let currentHead = pr.headSha;
  const restoreCalls = [];
  const logs = [];

  const forge = {
    async listIssues() { return [issue]; },
    async addLabels(_issue, labels) { addedLabels.push(...labels); },
    async removeLabels() {},
    async comment(_issue, body) { comments.push(body); },
    async listComments() { return []; },
    async closeIssue() {},
    async findPull(branch) { return branch === 'ss/1439' ? pr : null; },
    async openPull() { throw new Error('unexpected openPull'); },
    async checks() { return [{ name: 'ci', status: 'completed', conclusion: 'success', runId: 'ci-1' }]; },
    async failedLog() { return ''; },
    async merge() { merged = true; },
    async defaultBranch() { return 'main'; },
    async defaultHead() { return 'sha-main'; },
    async createIssue() { throw new Error('unexpected createIssue'); },
    async diff() { return 'diff --git a/runtime/safety.ts b/runtime/safety.ts\n+ok\n'; },
  };

  const git = {
    async ensureWorktree() { return root; },
    async head() { return currentHead; },
    async ahead() { return true; },
    async changedFiles() { return ['runtime/safety.ts']; },
    async commitAll() { return currentHead; },
    async diff() { return 'diff --git a/runtime/safety.ts b/runtime/safety.ts\n+ok\n'; },
    async pushLane() {},
    async updateFromDefault() { return { status: 'clean', head: currentHead }; },
    async status() { return { dirty: dirtyLines, stat: '' }; },
    async porcelainStatus() { return dirtyLines; },
    async restoreClean(_worktree, head) {
      restoreCalls.push(head);
      dirtyLines = [];
      currentHead = head;
    },
  };

  let reviewCalls = 0;
  const createHarness = () => ({
    name: 'fake',
    async run() {
      reviewCalls += 1;
      dirtyLines = ['?? reviewer-leftover.txt', ' M runtime/safety.ts'];
      return {
        result: roleOutcome({ runId: 'reviewer-1', verdict: 'pass' }),
        retryable: false,
        tokens: { input: 100, output: 50, thinking: 0, cacheRead: 0, total: 150 },
        effectiveModel: 'fake-model',
      };
    },
  });

  const inbox = openSupervisorInbox(home, { now: () => t0 });
  const result = await runLaneCycle({
    home,
    slug,
    inbox,
    config: makeConfig(),
    state,
    forge,
    git,
    spawn: () => { throw new Error('unexpected spawn'); },
    save: async () => {},
    now: () => t0,
    log: (line) => logs.push(line),
    createHarness,
  });

  assert.deepEqual(result, { restart: false });
  assert.equal(reviewCalls, 1);
  assert.equal(merged, false);
  assert.deepEqual(restoreCalls, [pr.headSha]);
  assert.deepEqual(dirtyLines, []);
  assert.equal(state.lanes[0].stage, 'idle');
  assert.equal(state.lanes[0].issue, null);
  assert.ok(addedLabels.includes('ss:blocked'));
  assert.match(comments[0] ?? '', /reviewer read-only violation/);
  assert.ok(logs.some((line) => line.includes('reviewer read-only violation')));

  const vetoPath = join(projectDir(home, slug), 'state', 'veto.jsonl');
  assert.equal(existsSync(vetoPath), true);
  const { events: vetos, malformed } = readVetoJsonl(readFileSync(vetoPath, 'utf8'));
  assert.equal(malformed, 0);
  assert.equal(vetos.length, 1);
  assert.equal(vetos[0].kind, 'scope-violation');
  assert.equal(vetos[0].ref, 'pr:2439');

  const pending = inbox.pending();
  assert.equal(pending.length, 1);
  assert.equal(pending[0].kind, 'block');
  assert.match(pending[0].reason, /reviewer read-only violation/);
});

test('reviewer read-only assertion detects HEAD mutation and resets worktree in real git repo', async (t) => {
  const repo = mkdtempSync(join(tmpdir(), 'ss-real-git-ro-'));
  t.after(() => rmSync(repo, { recursive: true, force: true }));

  execFileSync('git', ['init', '-b', 'main'], { cwd: repo });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repo });
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repo });
  writeFileSync(join(repo, 'tracked.txt'), 'initial\n', 'utf8');
  execFileSync('git', ['add', 'tracked.txt'], { cwd: repo });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: repo });
  const initialHead = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repo, encoding: 'utf8' }).trim();

  const git = await createGitClient({ workspace: repo });
  assert.deepEqual(await git.porcelainStatus(repo), []);

  // Simulate dirty tracked edit + untracked file + extra commit
  writeFileSync(join(repo, 'tracked.txt'), 'mutated\n', 'utf8');
  execFileSync('git', ['add', 'tracked.txt'], { cwd: repo });
  execFileSync('git', ['commit', '-m', 'rogue commit'], { cwd: repo });
  writeFileSync(join(repo, 'untracked.txt'), 'rogue\n', 'utf8');

  const mutatedHead = await git.head(repo);
  const mutatedStatus = await git.porcelainStatus(repo);
  const mutation = detectWorktreeMutation(
    { head: initialHead, status: [] },
    { head: mutatedHead, status: mutatedStatus },
  );
  assert.equal(mutation.mutated, true);
  assert.equal(mutation.headChanged, true);
  assert.deepEqual(mutation.changedPaths, ['untracked.txt']);

  await git.restoreClean(repo, initialHead);
  assert.equal(await git.head(repo), initialHead);
  assert.deepEqual(await git.porcelainStatus(repo), []);
  assert.equal(readFileSync(join(repo, 'tracked.txt'), 'utf8'), 'initial\n');
  assert.equal(existsSync(join(repo, 'untracked.txt')), false);
});

test('limits.json defaults and .solosteward.yml overrides parse and round-trip cleanly', () => {
  const defaults = defaultBudgetLimits();
  assert.ok(defaults.maxLaneInvocations >= 1);
  assert.ok(defaults.maxLaneTokens >= 1);
  assert.ok(defaults.maxDailyInvocations >= 1);
  assert.ok(defaults.maxDailyTokens >= 1);

  const parsedTop = projectConfigFromDocument(parseConfigDocument(`
checkCommand: "npm test"
maxLaneInvocations: 4
maxLaneTokens: 12000
maxDailyInvocations: 20
maxDailyTokens: 200000
`));
  assert.equal(parsedTop.maxLaneInvocations, 4);
  assert.equal(parsedTop.maxLaneTokens, 12000);
  assert.equal(parsedTop.maxDailyInvocations, 20);
  assert.equal(parsedTop.maxDailyTokens, 200000);

  const resolved = resolveBudgetLimits(parsedTop);
  assert.deepEqual(resolved, {
    maxLaneInvocations: 4,
    maxLaneTokens: 12000,
    maxDailyInvocations: 20,
    maxDailyTokens: 200000,
  });

  const roundTripped = projectConfigFromDocument(parseConfigDocument(formatProjectConfig(parsedTop)));
  assert.equal(roundTripped.maxLaneInvocations, 4);
  assert.equal(roundTripped.maxLaneTokens, 12000);
  assert.equal(roundTripped.maxDailyInvocations, 20);
  assert.equal(roundTripped.maxDailyTokens, 200000);

  const parsedNested = projectConfigFromDocument(parseConfigDocument(`
checkCommand: "npm test"
limits:
  maxLaneInvocations: 6
  maxDailyTokens: 90000
`));
  assert.equal(parsedNested.maxLaneInvocations, 6);
  assert.equal(parsedNested.maxDailyTokens, 90000);
});

test('per-lane invocation circuit breaker trips, freezes lane cleanly, and notifies supervisor', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'ss-budget-lane-wt-'));
  const home = mkdtempSync(join(tmpdir(), 'ss-budget-lane-home-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  t.after(() => rmSync(home, { recursive: true, force: true }));

  const t0 = Date.parse('2026-12-22T02:00:00.000Z');
  const slug = 'acme__demo';
  const state = emptyState(1);
  state.usageCheckedAt = new Date(t0).toISOString();
  state.usageCache = null;

  const issue = {
    number: 1440,
    title: 'Runaway loop test',
    body: 'Verify per-lane budget cap.',
    labels: ['ss:go', 'ss:wip'],
    state: 'open',
    createdAt: '2026-12-22T00:00:00.000Z',
  };

  state.lanes[0] = {
    ...state.lanes[0],
    issue: issue.number,
    title: issue.title,
    stage: 'implement',
    fixRound: 0,
    failedRounds: 0,
    startedAt: new Date(t0).toISOString(),
    tokens: [
      { step: 'implement', input: 100, output: 50, thinking: 0, cacheRead: 0, total: 150 },
      { step: 'fix', input: 100, output: 50, thinking: 0, cacheRead: 0, total: 150 },
    ],
  };

  const addedLabels = [];
  const comments = [];
  let harnessCalls = 0;

  const forge = {
    async listIssues() { return [issue]; },
    async addLabels(_issue, labels) { addedLabels.push(...labels); },
    async removeLabels() {},
    async comment(_issue, body) { comments.push(body); },
    async listComments() { return []; },
    async closeIssue() {},
    async findPull() { return null; },
    async openPull() { throw new Error('unexpected openPull'); },
    async checks() { return []; },
    async failedLog() { return ''; },
    async merge() {},
    async defaultBranch() { return 'main'; },
    async defaultHead() { return 'sha-main'; },
    async createIssue() { throw new Error('unexpected createIssue'); },
    async diff() { return ''; },
  };

  const git = {
    async ensureWorktree() { return root; },
    async head() { return 'sha-1'; },
    async ahead() { return false; },
    async changedFiles() { return []; },
    async commitAll() { return 'sha-1'; },
    async diff() { return ''; },
    async pushLane() {},
    async updateFromDefault() { return { status: 'clean', head: 'sha-1' }; },
    async status() { return { dirty: [], stat: '' }; },
  };

  const createHarness = () => ({
    name: 'fake',
    async run() {
      harnessCalls += 1;
      throw new Error('harness should not be invoked after budget trip');
    },
  });

  const inbox = openSupervisorInbox(home, { now: () => t0 });
  const result = await runLaneCycle({
    home,
    slug,
    inbox,
    config: makeConfig({ maxLaneInvocations: 2 }),
    state,
    forge,
    git,
    spawn: () => { throw new Error('unexpected spawn'); },
    save: async () => {},
    now: () => t0,
    createHarness,
  });

  assert.deepEqual(result, { restart: false });
  assert.equal(harnessCalls, 0);
  assert.equal(state.lanes[0].stage, 'idle');
  assert.equal(state.lanes[0].issue, null);
  assert.equal(state.lanes[0].alive, false);
  assert.ok(addedLabels.includes('ss:blocked'));
  assert.match(comments[0] ?? '', /budget circuit breaker tripped for lane/);

  const pending = inbox.pending();
  assert.equal(pending.length, 1);
  assert.equal(pending[0].kind, 'block');
  assert.match(pending[0].reason, /invocations 2\/2/);
});

test('daily token circuit breaker trips, pauses new claims for the UTC day, and notifies supervisor', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'ss-budget-daily-wt-'));
  const home = mkdtempSync(join(tmpdir(), 'ss-budget-daily-home-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  t.after(() => rmSync(home, { recursive: true, force: true }));

  const t0 = Date.parse('2026-12-22T03:00:00.000Z');
  const slug = 'acme__demo';
  const state = emptyState(1);
  state.usageCheckedAt = new Date(t0).toISOString();
  state.usageCache = null;

  const issue = {
    number: 1441,
    title: 'Daily token cap test',
    body: 'Verify daily token ceiling.',
    labels: ['ss:go', 'ss:wip'],
    state: 'open',
    createdAt: '2026-12-22T00:00:00.000Z',
  };
  const queuedIssue = {
    number: 1442,
    title: 'Queued issue should not be claimed',
    body: 'Should stay unclaimed when daily budget is exhausted.',
    labels: ['ss:go'],
    state: 'open',
    createdAt: '2026-12-22T00:01:00.000Z',
  };

  state.lanes[0] = {
    ...state.lanes[0],
    issue: issue.number,
    title: issue.title,
    stage: 'implement',
    fixRound: 0,
    failedRounds: 0,
    startedAt: new Date(t0).toISOString(),
  };

  let harnessCalls = 0;
  const addedLabels = [];

  const forge = {
    async listIssues() { return [issue, queuedIssue]; },
    async addLabels(num, labels) { addedLabels.push({ num, labels }); },
    async removeLabels() {},
    async comment() {},
    async listComments() { return []; },
    async closeIssue() {},
    async findPull() { return null; },
    async openPull() { throw new Error('unexpected openPull'); },
    async checks() { return []; },
    async failedLog() { return ''; },
    async merge() {},
    async defaultBranch() { return 'main'; },
    async defaultHead() { return 'sha-main'; },
    async createIssue() { throw new Error('unexpected createIssue'); },
    async diff() { return ''; },
  };

  const git = {
    async ensureWorktree() { return root; },
    async head() { return 'sha-1'; },
    async ahead() { return false; },
    async changedFiles() { return []; },
    async commitAll() { return 'sha-1'; },
    async diff() { return ''; },
    async pushLane() {},
    async updateFromDefault() { return { status: 'clean', head: 'sha-1' }; },
    async status() { return { dirty: [], stat: '' }; },
  };

  const createHarness = () => ({
    name: 'fake',
    async run() {
      harnessCalls += 1;
      return {
        result: roleOutcome({ runId: `run-${harnessCalls}` }),
        retryable: false,
        tokens: { input: 600, output: 400, thinking: 0, cacheRead: 0, total: 1000 },
        effectiveModel: 'fake-model',
      };
    },
  });

  const config = makeConfig({ maxDailyTokens: 1000, maxLaneTokens: 100_000 });
  const inbox = openSupervisorInbox(home, { now: () => t0 });

  // First invocation succeeds (uses 1000 tokens), then implementer produces no commit -> blocks or pauses?
  // Note: git.ahead returns false so implementer would block on no-commit; let's have git.ahead return true so it proceeds to local-check -> pr -> ... or test directly with pre-seeded dailyBudget.
  // Actually, let's verify dailyBudget was recorded and second cycle refuses to claim queuedIssue!
  await runLaneCycle({
    home,
    slug,
    inbox,
    config,
    state,
    forge,
    git,
    spawn: () => { throw new Error('unexpected spawn'); },
    save: async () => {},
    now: () => t0,
    createHarness,
  });

  assert.equal(harnessCalls, 1);
  assert.deepEqual(state.dailyBudget, { date: '2026-12-22', invocations: 1, tokens: 1000 });

  // Now run a second cycle on the same UTC day: daily budget is exhausted, so queuedIssue #1442 must NOT be claimed!
  await runLaneCycle({
    home,
    slug,
    inbox,
    config,
    state,
    forge,
    git,
    spawn: () => { throw new Error('unexpected spawn'); },
    save: async () => {},
    now: () => t0 + 60_000,
    createHarness,
  });

  assert.equal(harnessCalls, 1);
  assert.equal(state.lanes[0].issue, null);
  assert.equal(state.pauseUntil, '2026-12-23T00:00:00.000Z');
  assert.match(state.pauseReason ?? '', /daily tokens 1000\/1000/);
});

test('dailyBudget helpers normalize NaN, negative, and non-numeric counters', () => {
  const t0 = Date.parse('2026-12-22T04:00:00.000Z');
  const today = utcDateString(t0);
  const config = { maxDailyInvocations: 5, maxDailyTokens: 1000 };

  const state = emptyState(1);
  state.dailyBudget = {
    date: today,
    invocations: Number.NaN,
    tokens: -50,
  };
  assert.equal(checkDailyBudgetExhausted(state, config, t0), null);
  assert.deepEqual(
    checkBudgetLimits({
      lane: { id: 0, issue: 1, tokens: [] },
      state,
      config,
      nowMs: t0,
    }),
    { tripped: false },
  );

  recordDailyBudgetUsage(state, { input: 120, output: 30, thinking: 0, cacheRead: 0, total: 150 }, t0);
  assert.deepEqual(state.dailyBudget, {
    date: today,
    invocations: 1,
    tokens: 150,
  });

  // Non-numeric invocations with exhausted tokens should trip on tokens, not fail with NaN
  state.dailyBudget = {
    date: today,
    invocations: 'bad',
    tokens: 1000,
  };
  assert.match(checkDailyBudgetExhausted(state, config, t0) ?? '', /daily tokens 1000\/1000/);
  const tripped = checkBudgetLimits({
    lane: { id: 0, issue: 1, tokens: [] },
    state,
    config,
    nowMs: t0,
  });
  assert.equal(tripped.tripped, true);
  if (tripped.tripped) {
    assert.equal(tripped.scope, 'daily');
    assert.equal(tripped.metric, 'tokens');
    assert.equal(tripped.used, 1000);
  }
});

test('utcDateString and nextUtcMidnightIso fall back to Date.now() for non-finite and out-of-range nowMs', () => {
  for (const badMs of [
    Number.NaN,
    Number.POSITIVE_INFINITY,
    Number.NEGATIVE_INFINITY,
    1e20,
    -1e20,
    8.64e15,
    -8.64e15,
  ]) {
    const dateStr = utcDateString(badMs);
    assert.match(dateStr, /^\d{4}-\d{2}-\d{2}$/);
    const midnightIso = nextUtcMidnightIso(badMs);
    assert.match(midnightIso, /^\d{4}-\d{2}-\d{2}T00:00:00\.000Z$/);
    assert.ok(Date.parse(midnightIso) > Date.now());
  }
});

test('safetyFiles normalizes backslashes and leading ./ segments before matching and deduplicating', () => {
  const result = safetyFiles([
    './.github/workflows/ci.yml',
    '.github\\workflows\\ci.yml',
    '././scripts/check.mjs',
    '.\\.githooks\\pre-commit',
    './src/index.ts',
    'runtime\\lib\\guard.mjs',
    'runtime/lib/guard.mjs',
  ]);
  assert.deepEqual(result, [
    '.githooks/pre-commit',
    '.github/workflows/ci.yml',
    'runtime/lib/guard.mjs',
    'scripts/check.mjs',
  ]);
});

test('safetyFiles detects non-canonical POSIX safety paths with .., ., //, leading /, backslashes, and whitespace', () => {
  const result = safetyFiles([
    'foo/../.github/workflows/ci.yml',
    '  .github//workflows/ci.yml  ',
    'scripts//check.mjs',
    './scripts/./check.mjs',
    'docs/../scripts/check.mjs',
    '  .githooks/pre-commit  ',
    'runtime/./goals.json',
    '/.githooks/pre-push',
    '../bin/gh',
    '  bin\\gh\t',
    'a/b/../../runtime\\lib\\guard-foo.ts',
    'runtime/goals.json/',
    '/',
    './',
    '   ',
    '',
  ]);
  assert.deepEqual(result, [
    '.githooks/pre-commit',
    '.githooks/pre-push',
    '.github/workflows/ci.yml',
    'bin/gh',
    'runtime/goals.json',
    'runtime/lib/guard-foo.ts',
    'scripts/check.mjs',
  ]);
});

test('sumLaneTokens, checkBudgetLimits, and detectWorktreeMutation handle malformed inputs without throwing', () => {
  for (const badTokens of [undefined, null, 'abc', 123, {}]) {
    assert.equal(sumLaneTokens(badTokens), 0);
    assert.deepEqual(
      checkBudgetLimits({
        lane: { id: 0, issue: 1, tokens: badTokens },
        state: emptyState(1),
        config: { maxLaneInvocations: 2, maxLaneTokens: 1000, maxDailyInvocations: 10, maxDailyTokens: 5000 },
        nowMs: Date.parse('2026-12-22T05:00:00.000Z'),
      }),
      { tripped: false },
    );
  }

  for (const badStatus of [undefined, null, ' M foo.ts', 42, {}]) {
    const res = detectWorktreeMutation(
      { head: 'abc123', status: badStatus },
      { head: 'abc123', status: badStatus },
    );
    assert.equal(res.mutated, false);
    assert.equal(res.headChanged, false);
    assert.deepEqual(res.changedPaths, []);
  }

  const mixedEntries = detectWorktreeMutation(
    { head: 'abc123', status: [null, 123, {}, '   '] },
    { head: 'abc123', status: [undefined, ' M runtime/safety.ts', 456] },
  );
  assert.equal(mixedEntries.mutated, true);
  assert.equal(mixedEntries.headChanged, false);
  assert.deepEqual(mixedEntries.changedPaths, ['runtime/safety.ts']);

  const trimmedSameHead = detectWorktreeMutation(
    { head: '  abc123\n', status: [] },
    { head: 'abc123', status: [] },
  );
  assert.equal(trimmedSameHead.mutated, false);
  assert.equal(trimmedSameHead.headChanged, false);

  const blankHeadsAsNull = detectWorktreeMutation(
    { head: '   ', status: [] },
    { head: '', status: [] },
  );
  assert.equal(blankHeadsAsNull.mutated, false);
  assert.equal(blankHeadsAsNull.headChanged, false);

  const blankToNull = detectWorktreeMutation(
    { head: null, status: [] },
    { head: ' \t ', status: [] },
  );
  assert.equal(blankToNull.mutated, false);
  assert.equal(blankToNull.headChanged, false);

  const blankToTrimmedHead = detectWorktreeMutation(
    { head: '   ', status: [] },
    { head: '  def456  ', status: [] },
  );
  assert.equal(blankToTrimmedHead.mutated, true);
  assert.equal(blankToTrimmedHead.headChanged, true);
  assert.equal(blankToTrimmedHead.summary, 'HEAD changed (null -> def456)');
});

test('budget and worktree helpers ignore malformed objects, arrays, and out-of-range timestamps', () => {
  const defaults = defaultBudgetLimits();
  const arrayConfig = [];
  arrayConfig.maxLaneInvocations = 3;
  arrayConfig.maxDailyTokens = 9;
  for (const badConfig of [undefined, null, arrayConfig, 'limits', 12, true]) {
    assert.deepEqual(resolveBudgetLimits(badConfig), defaults);
  }

  const arrayTokens = [];
  arrayTokens.total = 99;
  arrayTokens.input = 10;
  for (const badTokens of [undefined, null, arrayTokens, 'tokens', 12, true]) {
    assert.equal(tokenCount(badTokens), 0);
  }
  assert.equal(tokenCount({ total: 40, input: 1, output: 1, thinking: 0, cacheRead: 0 }), 40);
  assert.equal(sumLaneTokens(undefined), 0);
  assert.equal(sumLaneTokens(null), 0);
  assert.equal(sumLaneTokens({ total: 10 }), 0);
  assert.equal(sumLaneTokens([arrayTokens, null, 'x', { total: 7 }]), 7);

  const t0 = Date.parse('2026-12-22T05:00:00.000Z');
  const config = { maxDailyInvocations: 2, maxDailyTokens: 100, maxLaneInvocations: 2, maxLaneTokens: 50 };
  for (const badState of [undefined, null, 'state', 1, [], { dailyBudget: null }, { dailyBudget: 'x' }, { dailyBudget: [] }]) {
    assert.equal(checkDailyBudgetExhausted(badState, config, t0), null);
    assert.equal(checkDailyBudgetExhausted(badState, arrayConfig, t0), null);
    assert.deepEqual(
      checkBudgetLimits({
        lane: { id: 0, issue: 1, tokens: 'not-an-array' },
        state: badState,
        config,
        nowMs: t0,
      }),
      { tripped: false },
    );
  }

  const laneTrip = checkBudgetLimits({
    lane: { id: 3, issue: 9, tokens: [{ total: 60 }] },
    state: null,
    config,
    nowMs: t0,
  });
  assert.equal(laneTrip.tripped, true);
  if (laneTrip.tripped) {
    assert.equal(laneTrip.scope, 'lane');
    assert.equal(laneTrip.metric, 'tokens');
    assert.equal(laneTrip.used, 60);
  }

  const nullSnapshots = detectWorktreeMutation(null, undefined);
  assert.equal(nullSnapshots.mutated, false);
  assert.deepEqual(nullSnapshots.changedPaths, []);

  for (const badMs of [1e20, -1e20, 8.64e15, -8.64e15, Number.NaN]) {
    assert.doesNotThrow(() => utcDateString(badMs));
    assert.doesNotThrow(() => nextUtcMidnightIso(badMs));
    assert.match(utcDateString(badMs), /^\d{4}-\d{2}-\d{2}$/);
    const midnight = nextUtcMidnightIso(badMs);
    assert.match(midnight, /^\d{4}-\d{2}-\d{2}T00:00:00\.000Z$/);
    assert.ok(Date.parse(midnight) > Date.now());
  }

  assert.equal(utcDateString(t0), '2026-12-22');
  assert.equal(nextUtcMidnightIso(t0), '2026-12-23T00:00:00.000Z');
});
