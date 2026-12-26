import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { openInbox } from '../../runtime/inbox.ts';
import {
  implementerFailBody,
  implementerRunId,
  issueBranchName,
  reviewJournalId,
  reviewPassesMergeGate,
  reviewIsTerminal,
  runImplementerPullRequest,
  runLoop,
  runReviewerPullRequest,
} from '../../runtime/pipeline.ts';
import { reviewFailCount } from '../../runtime/pipeline/journal.ts';
import { DEFAULT_IMPLEMENTER_ATTEMPTS } from '../../runtime/pipeline/doctor.ts';

const SETTINGS = {
  version: 1,
  e2e: { command: 'node scripts/run-tests.mjs', timeoutMs: 600000, checkName: 'e2e' },
  roles: {
    implementer: { mode: 'dispatch', harness: 'grok', model: 'composer-2.5' },
    reviewer: { mode: 'dispatch', harness: 'grok', model: 'composer-2.5' },
    fixer: { mode: 'dispatch', harness: 'grok', model: 'composer-2.5' },
  },
  limits: {
    usageCap: 100000,
    acceptanceRounds: 3,
    reviewTimeoutMs: 600000,
    localCheckMs: 600000,
    pollMs: 300000,
    cycleDeadlineMs: 3600000,
    maxTurns: 8,
    usagePausePercent: 90,
  },
  merge: { autoPaths: [], testGlobs: ['test/**'], safetyPaths: [], requiredChecks: ['check'] },
  upgrade: { follow: false },
};

const IMPLEMENTER_HEAD = 'abc1111';
const IMPLEMENTER_RUN = 'run-implementer-83';

const implementerResult = {
  runId: IMPLEMENTER_RUN,
  status: 'ok',
  verdict: null,
  head: IMPLEMENTER_HEAD,
  artifacts: [],
  evidence: [],
  usage: { input: 1, output: 2, parseOk: true },
};

function pinLayout(t) {
  const workspace = mkdtempSync(join(tmpdir(), 'rt-review-ws-'));
  const install = mkdtempSync(join(tmpdir(), 'rt-review-pin-'));
  mkdirSync(join(install, 'bin'), { recursive: true });
  const entryPath = join(install, 'bin', 'roundtable');
  writeFileSync(entryPath, '#!/usr/bin/env node\n');
  const grokBin = mkdtempSync(join(tmpdir(), 'rt-review-grok-'));
  const grokPath = join(grokBin, 'grok');
  writeFileSync(grokPath, '#!/bin/sh\nexit 0\n');
  chmodSync(grokPath, 0o755);
  mkdirSync(join(workspace, '.roundtable'), { recursive: true });
  writeFileSync(join(workspace, '.roundtable', 'settings.json'), JSON.stringify(SETTINGS));
  t.after(() => {
    rmSync(workspace, { recursive: true, force: true });
    rmSync(install, { recursive: true, force: true });
    rmSync(grokBin, { recursive: true, force: true });
  });
  return { workspace, entryPath, pathEntries: [grokBin] };
}

function admittedBody(issueNumber, parentNumber) {
  return `Requirement: #${parentNumber}\nExpected: exit 0\nTest: test/pipeline/review.test.mjs\n\nChild ${issueNumber}`;
}

function makeHarness(layout, issueNumber, parentNumber, { reviewerResult }) {
  const branch = issueBranchName(issueNumber);
  const worktree = join(layout.workspace, 'wt', String(issueNumber));
  const state = {
    issueNumber,
    branch,
    worktree,
    roleRuns: 0,
    reviewerCalls: 0,
    implementerCalls: 0,
    checkedOutHead: null,
    headSha: IMPLEMENTER_HEAD,
    pullRequests: [],
    issues: new Map([
      [issueNumber, { number: issueNumber, body: admittedBody(issueNumber, parentNumber), labels: ['rt:go'] }],
      [parentNumber, { number: parentNumber, body: 'Requirement root', labels: ['rt:requirement'] }],
    ]),
  };

  const calls = [];
  const spawn = (command, args, options) => {
    calls.push({ command, args, options });
    const listeners = { close: [], error: [] };
    const stdoutListeners = [];
    const stderrListeners = [];
    const child = {
      stdout: { on: (event, fn) => { if (event === 'data') stdoutListeners.push(fn); } },
      stderr: { on: (event, fn) => { if (event === 'data') stderrListeners.push(fn); } },
      on(event, fn) { listeners[event]?.push(fn); },
      kill() {},
    };
    queueMicrotask(async () => {
      const modeAt = args.indexOf('--permission-mode');
      const isReviewer = modeAt >= 0 && args[modeAt + 1] === 'auto';
      state.roleRuns += 1;
      if (isReviewer) state.reviewerCalls += 1;
      else state.implementerCalls += 1;
      const payload = isReviewer ? reviewerResult() : implementerResult;
      stdoutListeners.forEach((fn) => fn(Buffer.from(JSON.stringify(payload))));
      for (const fn of listeners.close) fn(0, null);
    });
    return child;
  };

  const forge = {
    listOpenIssues: async () => [...state.issues.values()],
    getIssue: async (n) => state.issues.get(n) ?? null,
    addComment: async () => {},
    findPullRequestForBranch: async (headRef) => {
      const hit = state.pullRequests.find((pr) => pr.branch === headRef);
      return hit ? { number: hit.number, headSha: hit.headSha } : null;
    },
    createPullRequest: async ({ branch, title, body }) => {
      const pr = {
        number: 2000 + state.pullRequests.length + 1,
        branch,
        title,
        body,
        headSha: state.headSha,
      };
      state.pullRequests.push(pr);
      return pr;
    },
  };

  const git = {
    ensureWorktree: async () => {
      mkdirSync(worktree, { recursive: true });
      return worktree;
    },
    checkoutHead: async (wt, headSha) => {
      assert.equal(wt, worktree);
      state.checkedOutHead = headSha;
    },
    pushBranch: async () => {},
  };

  return { state, forge, git, spawn, calls, branch, worktree };
}

async function primeClaim(workspace, issueNumber) {
  const inbox = openInbox(workspace);
  inbox.append({ id: `claim:issue:${issueNumber}`, kind: 'claim', body: { issue: issueNumber } });
}

test('a separate reviewer run journals a verdict keyed by head', async (t) => {
  const layout = pinLayout(t);
  const harness = makeHarness(layout, 81, 80, {
    reviewerResult: () => ({
      runId: 'run-reviewer-other',
      status: 'ok',
      verdict: 'pass',
      head: IMPLEMENTER_HEAD,
      artifacts: [],
      evidence: [],
      usage: { input: 1, output: 1, parseOk: true },
    }),
  });
  await primeClaim(layout.workspace, 81);

  await runLoop({
    ...layout,
    settings: SETTINGS,
    forge: harness.forge,
    git: harness.git,
    spawn: harness.spawn,
    native: { run: async () => implementerResult },
    usagePercent: async () => 0,
  });

  assert.equal(harness.state.reviewerCalls, 1);
  assert.equal(harness.state.checkedOutHead, IMPLEMENTER_HEAD);
  const inbox = openInbox(layout.workspace);
  const reviewRow = inbox.row(reviewJournalId(IMPLEMENTER_HEAD));
  const implRunRow = inbox.row('implementer:run:81');
  assert.ok(reviewRow);
  assert.ok(implRunRow);
  assert.equal(reviewRow.body.verdict, 'pass');
  assert.notEqual(reviewRow.body.runId, implRunRow.body.runId);
  assert.equal(reviewRow.body.implementerRunId, implRunRow.body.runId);
  assert.equal(reviewPassesMergeGate(reviewRow, implRunRow.body.runId), true);
});

test('a matching implementer runId does not satisfy the merge review gate', () => {
  const row = {
    id: reviewJournalId(IMPLEMENTER_HEAD),
    kind: 'review',
    body: {
      status: 'ok',
      verdict: 'pass',
      runId: IMPLEMENTER_RUN,
      implementerRunId: IMPLEMENTER_RUN,
    },
  };
  assert.equal(reviewPassesMergeGate(row, IMPLEMENTER_RUN), false);
});

test('a timeout is journaled and the same head is not reviewed again', async (t) => {
  const layout = pinLayout(t);
  let reviewerCalls = 0;
  const harness = makeHarness(layout, 82, 80, {
    reviewerResult: () => {
      reviewerCalls += 1;
      return {
        runId: `run-reviewer-timeout-${reviewerCalls}`,
        status: 'timeout',
        verdict: null,
        head: IMPLEMENTER_HEAD,
        artifacts: [],
        evidence: [],
        usage: null,
      };
    },
  });
  await primeClaim(layout.workspace, 82);

  const ctx = {
    ...layout,
    settings: SETTINGS,
    forge: harness.forge,
    git: harness.git,
    spawn: harness.spawn,
    native: { run: async () => implementerResult },
    usagePercent: async () => 0,
  };

  await runLoop(ctx);
  assert.equal(harness.state.reviewerCalls, 1);
  const inbox = openInbox(layout.workspace);
  const reviewRow = inbox.row(reviewJournalId(IMPLEMENTER_HEAD));
  assert.ok(reviewRow);
  assert.equal(reviewRow.body.status, 'timeout');
  assert.equal(reviewIsTerminal(reviewRow), true);
  assert.equal(reviewPassesMergeGate(reviewRow, IMPLEMENTER_RUN), false);

  await runReviewerPullRequest(ctx, 82);
  assert.equal(harness.state.reviewerCalls, 1);
});

test('a new head can be reviewed after the branch advances', async (t) => {
  const layout = pinLayout(t);
  const heads = [IMPLEMENTER_HEAD, 'def2222'];
  const harness = makeHarness(layout, 83, 80, {
    reviewerResult: () => ({
      runId: `run-reviewer-${harness.state.reviewerCalls}`,
      status: 'ok',
      verdict: 'reject',
      head: harness.state.headSha,
      artifacts: [],
      evidence: [],
      usage: { input: 1, output: 1, parseOk: true },
    }),
  });
  await primeClaim(layout.workspace, 83);

  const ctx = {
    ...layout,
    settings: SETTINGS,
    forge: harness.forge,
    git: harness.git,
    spawn: harness.spawn,
    native: { run: async () => implementerResult },
    usagePercent: async () => 0,
  };

  await runLoop(ctx);
  assert.equal(harness.state.reviewerCalls, 1);
  assert.ok(openInbox(layout.workspace).row(reviewJournalId(heads[0])));

  harness.state.headSha = heads[1];
  harness.state.pullRequests[0].headSha = heads[1];

  await runReviewerPullRequest(ctx, 83);
  assert.equal(harness.state.reviewerCalls, 2);
  assert.equal(harness.state.checkedOutHead, heads[1]);
  assert.ok(openInbox(layout.workspace).row(reviewJournalId(heads[1])));
});

test('reviewer adapter invocations use auto, sandbox enabled, and write false', async (t) => {
  const layout = pinLayout(t);
  const harness = makeHarness(layout, 84, 80, {
    reviewerResult: () => ({
      runId: 'run-reviewer-flags',
      status: 'ok',
      verdict: 'block',
      head: IMPLEMENTER_HEAD,
      artifacts: [],
      evidence: [],
      usage: { input: 0, output: 0, parseOk: true },
    }),
  });

  const inbox = openInbox(layout.workspace);
  const branch = harness.branch;
  inbox.append({ id: `claim:issue:84`, kind: 'claim', body: { issue: 84 } });
  inbox.append({ id: 'worktree:issue:84', kind: 'worktree', body: { issue: 84, branch } });
  inbox.markApplied('worktree:issue:84');
  inbox.append({ id: 'implementer:issue:84', kind: 'implementer', body: { issue: 84, branch } });
  inbox.markApplied('implementer:issue:84');
  inbox.append({ id: `implementer:run:84`, kind: 'implementer_run', body: { issue: 84, runId: IMPLEMENTER_RUN } });
  inbox.append({ id: `push:${branch}`, kind: 'push', body: { branch, issue: 84 } });
  inbox.markApplied(`push:${branch}`);
  inbox.append({ id: `pr:${branch}`, kind: 'pr', body: { branch, issue: 84 } });
  inbox.markApplied(`pr:${branch}`);
  harness.state.pullRequests.push({
    number: 3001,
    branch,
    title: 'Issue #84',
    body: 'Closes #84',
    headSha: IMPLEMENTER_HEAD,
  });

  await runReviewerPullRequest({
    ...layout,
    settings: SETTINGS,
    forge: harness.forge,
    git: harness.git,
    spawn: harness.spawn,
    native: { run: async () => implementerResult },
  }, 84);

  assert.equal(harness.state.checkedOutHead, IMPLEMENTER_HEAD);
  const reviewerCall = harness.calls.find((call) => {
    const modeAt = call.args.indexOf('--permission-mode');
    return modeAt >= 0 && call.args[modeAt + 1] === 'auto';
  });
  assert.ok(reviewerCall);
  const sandboxAt = reviewerCall.args.indexOf('--sandbox');
  assert.equal(reviewerCall.args[sandboxAt + 1], 'enabled');
  assert.equal(reviewerCall.args.includes('dontAsk'), false);
  assert.equal(reviewerCall.args.includes('acceptEdits'), false);
  assert.equal(reviewerCall.options.cwd, harness.worktree);
});

test('a non-terminal reviewer result journals review_fail and blocks at the attempt cap', async (t) => {
  const layout = pinLayout(t);
  const issueNumber = 85;
  const branch = issueBranchName(issueNumber);
  const worktree = join(layout.workspace, 'wt', String(issueNumber));
  mkdirSync(worktree, { recursive: true });
  const head = IMPLEMENTER_HEAD;
  const comments = [];
  const labels = [];
  let spawns = 0;
  const spawn = (command, args) => {
    spawns += 1;
    const listeners = { close: [], error: [] };
    const stdoutListeners = [];
    const stderrListeners = [];
    const child = {
      stdout: { on: (event, fn) => { if (event === 'data') stdoutListeners.push(fn); } },
      stderr: { on: (event, fn) => { if (event === 'data') stderrListeners.push(fn); } },
      on(event, fn) { listeners[event]?.push(fn); },
      kill() {},
    };
    queueMicrotask(() => {
      stderrListeners.forEach((fn) => fn(Buffer.from('password=hunter2\nghp_THISISASECRETTOKEN\npermission required\n')));
      stdoutListeners.forEach((fn) => fn(Buffer.from(JSON.stringify({
        is_error: true,
        stopReason: 'cancelled',
        text: 'headless approval was refused',
      }))));
      for (const fn of listeners.close) fn(1, null);
    });
    return child;
  };
  const forge = {
    getIssue: async () => ({
      number: issueNumber,
      body: admittedBody(issueNumber, 80),
      labels: ['rt:go'],
    }),
    findPullRequestForBranch: async () => ({ number: 871, headSha: head }),
    addComment: async (_n, body) => { comments.push(body); },
    addLabels: async (_n, next) => { labels.push(...next); },
  };
  const git = {
    ensureWorktree: async () => worktree,
    checkoutHead: async () => {},
    pushBranch: async () => {},
  };
  const ctx = {
    ...layout,
    settings: { ...SETTINGS, limits: { ...SETTINGS.limits, implementerAttempts: 2 } },
    forge,
    git,
    spawn,
    native: { run: async () => implementerResult },
  };

  await runReviewerPullRequest(ctx, issueNumber);
  let inbox = openInbox(layout.workspace);
  assert.equal(spawns, 1);
  assert.equal(inbox.row(reviewJournalId(head)), undefined);
  const first = inbox.row(`review:fail:${head}:1`);
  assert.equal(first.kind, 'review_fail');
  assert.equal(first.body.head, head);
  assert.equal(first.body.status, 'error');
  assert.match(first.body.detail, /exit 1/);
  assert.match(first.body.detail, /stopReason=cancelled/);
  assert.match(first.body.detail, /permission required/);
  assert.doesNotMatch(first.body.detail, /hunter2/);
  assert.doesNotMatch(first.body.detail, /THISISASECRETTOKEN/);
  assert.equal(comments.length, 0);

  await runReviewerPullRequest(ctx, issueNumber);
  inbox = openInbox(layout.workspace);
  assert.equal(spawns, 2);
  assert.ok(inbox.row(`review:fail:${head}:2`));
  assert.ok(inbox.row(`block:review:${head}`));
  assert.equal(comments.length, 1);
  assert.match(comments[0], /SoloSteward:.*ss:blocked/);
  assert.deepEqual(labels, ['ss:blocked']);

  await runReviewerPullRequest(ctx, issueNumber);
  assert.equal(spawns, 2);
  assert.equal(comments.length, 1);
});

test('issueBranchName validates positive safe integer issue numbers', () => {
  assert.equal(issueBranchName(42), 'ss/42');
  for (const bad of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, Number.MAX_SAFE_INTEGER + 1]) {
    assert.throws(() => issueBranchName(bad), TypeError);
  }
});

test('reviewJournalId trims valid heads and rejects blank or control-character heads', () => {
  assert.equal(reviewJournalId('  abc123  '), 'review:abc123');
  for (const bad of ['', '   ', '\t\n', 'abc\ndef', 'abc\x00def', 'abc\x7fdef']) {
    assert.throws(() => reviewJournalId(bad), TypeError);
  }
});

test('implementerRunId rejects invalid issue numbers and trims run IDs', () => {
  const rows = new Map([
    ['implementer:run:10', { id: 'implementer:run:10', kind: 'implementer_run', body: { runId: '  run-10  ' } }],
    ['implementer:run:11', { id: 'implementer:run:11', kind: 'implementer_run', body: { runId: '   \t ' } }],
    ['implementer:run:-1', { id: 'implementer:run:-1', kind: 'implementer_run', body: { runId: 'run-neg' } }],
  ]);
  const fakeInbox = { row: (id) => rows.get(id) };

  assert.equal(implementerRunId(fakeInbox, 10), 'run-10');
  assert.equal(implementerRunId(fakeInbox, 11), null);
  for (const bad of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
    assert.equal(implementerRunId(fakeInbox, bad), null);
  }
});

test('reviewPassesMergeGate trims run IDs and rejects blank or matching IDs', () => {
  const makeRow = (runId) => ({
    id: reviewJournalId(IMPLEMENTER_HEAD),
    kind: 'review',
    body: { status: 'ok', verdict: 'pass', runId },
  });

  assert.equal(reviewPassesMergeGate(makeRow('   '), 'impl-1'), false);
  assert.equal(reviewPassesMergeGate(makeRow('  impl-1  '), 'impl-1'), false);
  assert.equal(reviewPassesMergeGate(makeRow('impl-1'), '  impl-1  '), false);
  assert.equal(reviewPassesMergeGate(makeRow('  fixer-1  '), 'impl-1', 'fixer-1'), false);
  assert.equal(reviewPassesMergeGate(makeRow('fixer-1'), 'impl-1', '  fixer-1  '), false);
  assert.equal(reviewPassesMergeGate(makeRow('  rev-1  '), 'impl-1', 'fixer-1'), true);
});

test('reviewIsTerminal only accepts pass, reject, or block when status is ok', () => {
  const makeRow = (status, verdict) => ({
    id: reviewJournalId(IMPLEMENTER_HEAD),
    kind: 'review',
    body: { status, verdict },
  });

  for (const verdict of ['pass', 'reject', 'block']) {
    assert.equal(reviewIsTerminal(makeRow('ok', verdict)), true);
  }
  for (const verdict of [null, undefined, '', '   ', 'unknown', 'PASS', 123]) {
    assert.equal(reviewIsTerminal(makeRow('ok', verdict)), false);
  }
  assert.equal(reviewIsTerminal(makeRow('timeout', null)), true);
  assert.equal(reviewIsTerminal(makeRow('error', 'pass')), false);
});

test('reviewFailCount trims head and returns 0 for blank heads', () => {
  const fakeInbox = {
    rows: () => [
      { id: 'review:fail:abc1111:1', kind: 'review_fail', body: { head: 'abc1111' } },
      { id: 'review:fail:abc1111:2', kind: 'review_fail', body: { head: 'abc1111' } },
      { id: 'review:fail:blank:1', kind: 'review_fail', body: { head: '' } },
    ],
  };

  assert.equal(reviewFailCount(fakeInbox, ''), 0);
  assert.equal(reviewFailCount(fakeInbox, '   '), 0);
  assert.equal(reviewFailCount(fakeInbox, '  abc1111  '), 2);
});

test('implementerFailBody omits whitespace-only detail', () => {
  const base = {
    runId: 'run-fail-1',
    status: 'error',
    verdict: null,
    head: IMPLEMENTER_HEAD,
    artifacts: [],
    evidence: [],
    usage: null,
  };

  assert.equal('detail' in implementerFailBody(1, { ...base, detail: '' }), false);
  assert.equal('detail' in implementerFailBody(1, { ...base, detail: '  \t\n  ' }), false);
  assert.equal(implementerFailBody(1, { ...base, detail: 'boom' }).detail, 'boom');
});

function throwingGet(target, key) {
  Object.defineProperty(target, key, {
    configurable: true,
    enumerable: true,
    get() { throw new TypeError(`throwing ${key}`); },
  });
  return target;
}

function reviewEdge(t, issueNumber) {
  const layout = pinLayout(t);
  const worktree = join(layout.workspace, 'wt', String(issueNumber));
  mkdirSync(worktree, { recursive: true });
  const calls = { find: 0, issue: 0, ensure: 0, checkout: 0, run: 0, comment: 0 };
  const settings = {
    ...SETTINGS,
    limits: { ...SETTINGS.limits, implementerAttempts: DEFAULT_IMPLEMENTER_ATTEMPTS },
    roles: { ...SETTINGS.roles, reviewer: { mode: 'native' } },
  };
  const ctx = {
    ...layout,
    settings,
    forge: {
      findPullRequestForBranch: async () => {
        calls.find += 1;
        return { number: 1, headSha: IMPLEMENTER_HEAD };
      },
      getIssue: async () => {
        calls.issue += 1;
        return { number: issueNumber, body: 'Review me', labels: [] };
      },
      addComment: async () => { calls.comment += 1; },
      addLabels: async () => {},
    },
    git: {
      ensureWorktree: async () => { calls.ensure += 1; return worktree; },
      checkoutHead: async () => { calls.checkout += 1; },
    },
    spawn: () => { throw new Error('must not spawn'); },
    native: {
      run: async () => {
        calls.run += 1;
        return {
          status: 'ok',
          verdict: 'pass',
          runId: 'rev-edge',
          head: IMPLEMENTER_HEAD,
          artifacts: [],
          evidence: [],
          usage: null,
        };
      },
    },
  };
  return { layout, worktree, calls, ctx, issueNumber, settings };
}

test('reviewer skips inherited ctx fields and accepts a null-prototype ctx', async (t) => {
  const edge = reviewEdge(t, 260);
  let inheritedReads = 0;
  const inherited = Object.create({
    get workspace() { inheritedReads += 1; return edge.layout.workspace; },
    get forge() { inheritedReads += 1; throw new TypeError('inherited forge'); },
    get git() { inheritedReads += 1; throw new TypeError('inherited git'); },
    get settings() { inheritedReads += 1; return edge.settings; },
    get native() { inheritedReads += 1; return edge.ctx.native; },
    get spawn() { inheritedReads += 1; return edge.ctx.spawn; },
    get parentEnv() { inheritedReads += 1; return { LEAK: 'inherited' }; },
  });
  await runReviewerPullRequest(inherited, 260);
  assert.equal(inheritedReads, 0);
  assert.equal(edge.calls.find, 0);

  for (const key of ['workspace', 'forge', 'git', 'settings', 'native', 'spawn']) {
    const hostile = { ...edge.ctx };
    throwingGet(hostile, key);
    await runReviewerPullRequest(hostile, edge.issueNumber);
  }
  const limits = { ...edge.settings.limits };
  throwingGet(limits, 'reviewTimeoutMs');
  const settings = { ...edge.settings, limits };
  throwingGet(settings, 'limits');
  await runReviewerPullRequest({ ...edge.ctx, settings }, edge.issueNumber);
  assert.equal(edge.calls.find, 2);
  assert.equal(edge.calls.run, 0);

  const nullCtx = Object.create(null);
  nullCtx.workspace = edge.layout.workspace;
  nullCtx.settings = edge.settings;
  nullCtx.forge = edge.ctx.forge;
  nullCtx.git = edge.ctx.git;
  nullCtx.spawn = edge.ctx.spawn;
  nullCtx.native = edge.ctx.native;
  await runReviewerPullRequest(nullCtx, edge.issueNumber);
  assert.equal(edge.calls.run, 1);
  assert.equal(openInbox(edge.layout.workspace).row(reviewJournalId(IMPLEMENTER_HEAD)).body.verdict, 'pass');
});

test('reviewer rejects Symbol, null-prototype, NUL, and non-function inputs', { timeout: 2000 }, async (t) => {
  const edge = reviewEdge(t, 261);
  for (const issueNumber of [Symbol('261'), Object.create(null), Number.NaN, 0]) {
    await runReviewerPullRequest(edge.ctx, issueNumber);
  }
  for (const workspace of ['', '   ', `${edge.layout.workspace}\0`, Symbol('ws')]) {
    await runReviewerPullRequest({ ...edge.ctx, workspace }, edge.issueNumber);
  }
  assert.equal(edge.calls.find, 0);

  for (const key of ['findPullRequestForBranch', 'getIssue']) {
    const forge = { ...edge.ctx.forge, [key]: null };
    await runReviewerPullRequest({ ...edge.ctx, forge }, edge.issueNumber);
    throwingGet(forge, key);
    await runReviewerPullRequest({ ...edge.ctx, forge }, edge.issueNumber);
  }
  for (const key of ['ensureWorktree', 'checkoutHead']) {
    const git = { ...edge.ctx.git, [key]: 'nope' };
    await runReviewerPullRequest({ ...edge.ctx, git }, edge.issueNumber);
    throwingGet(git, key);
    await runReviewerPullRequest({ ...edge.ctx, git }, edge.issueNumber);
  }
  assert.equal(edge.calls.ensure, 0);

  const sparse = [];
  sparse.length = 2 ** 32 - 1;
  sparse.headSha = IMPLEMENTER_HEAD;
  const badHeads = [
    null,
    Symbol('pr'),
    sparse,
    Object.create({ headSha: IMPLEMENTER_HEAD }),
    { headSha: Symbol('sha') },
    { headSha: Object.create(null) },
    { headSha: '' },
    { headSha: ` ${IMPLEMENTER_HEAD}\0` },
    throwingGet({}, 'headSha'),
  ];
  for (const result of badHeads) {
    edge.ctx.forge.findPullRequestForBranch = async () => result;
    await runReviewerPullRequest(edge.ctx, edge.issueNumber);
  }
  assert.equal(edge.calls.issue, 0);

  const ok = Object.create(null);
  ok.headSha = `  ${IMPLEMENTER_HEAD}  `;
  edge.ctx.forge.findPullRequestForBranch = async () => ok;
  edge.ctx.git.ensureWorktree = async () => { edge.calls.ensure += 1; return Symbol('wt'); };
  await runReviewerPullRequest(edge.ctx, edge.issueNumber);
  edge.ctx.git.ensureWorktree = async () => { edge.calls.ensure += 1; return Object.create(null); };
  await runReviewerPullRequest(edge.ctx, edge.issueNumber);
  edge.ctx.git.ensureWorktree = async () => { edge.calls.ensure += 1; return `${edge.worktree}\0`; };
  await runReviewerPullRequest(edge.ctx, edge.issueNumber);
  assert.equal(edge.calls.checkout, 0);
  assert.equal(edge.calls.ensure, 3);
});

test('reviewer falls back on hostile implementerAttempts and skips hostile review limits', async (t) => {
  const edge = reviewEdge(t, 262);
  const limits = Object.create({ implementerAttempts: 1, reviewTimeoutMs: 50, maxTurns: 1 });
  for (const [key, value] of Object.entries(edge.settings.limits)) {
    if (key !== 'implementerAttempts') limits[key] = value;
  }
  edge.ctx.settings = { ...edge.settings, limits };
  edge.ctx.native = {
    run: async () => {
      edge.calls.run += 1;
      return { status: 'error', runId: 'rev', verdict: null, head: null, artifacts: [], evidence: [], usage: null };
    },
  };
  await runReviewerPullRequest(edge.ctx, edge.issueNumber);
  assert.equal(edge.calls.run, 1);
  assert.equal(openInbox(edge.layout.workspace).row(`block:review:${IMPLEMENTER_HEAD}`), undefined);

  const throwingAttempts = { ...edge.settings.limits };
  throwingGet(throwingAttempts, 'implementerAttempts');
  edge.ctx.settings = { ...edge.settings, limits: throwingAttempts };
  await runReviewerPullRequest(edge.ctx, edge.issueNumber);
  assert.equal(edge.calls.run, 2);
  assert.equal(openInbox(edge.layout.workspace).row(`block:review:${IMPLEMENTER_HEAD}`), undefined);

  const ensured = edge.calls.ensure;
  for (const reviewTimeoutMs of [Symbol('ms'), Object.create(null), 0, Number.NaN, Number.POSITIVE_INFINITY]) {
    edge.ctx.settings = { ...edge.settings, limits: { ...edge.settings.limits, reviewTimeoutMs } };
    await runReviewerPullRequest(edge.ctx, edge.issueNumber);
  }
  const hostile = { ...edge.settings.limits };
  throwingGet(hostile, 'maxTurns');
  edge.ctx.settings = { ...edge.settings, limits: hostile };
  await runReviewerPullRequest(edge.ctx, edge.issueNumber);
  const inherited = Object.create({ maxTurns: 2, reviewTimeoutMs: 1000 });
  Object.assign(inherited, edge.settings.limits);
  delete inherited.maxTurns;
  delete inherited.reviewTimeoutMs;
  edge.ctx.settings = { ...edge.settings, limits: inherited };
  await runReviewerPullRequest(edge.ctx, edge.issueNumber);
  assert.equal(edge.calls.ensure, ensured);
});

test('reviewer guards inherited, throwing, Symbol, and null-prototype adapter results', async (t) => {
  const edge = reviewEdge(t, 263);
  edge.ctx.settings = {
    ...edge.settings,
    limits: { ...edge.settings.limits, implementerAttempts: 10 },
  };
  edge.ctx.native = {
    run: async () => Object.create({ status: 'ok', verdict: 'pass', runId: 'inherited', head: IMPLEMENTER_HEAD }),
  };
  await runReviewerPullRequest(edge.ctx, edge.issueNumber);
  const fail = openInbox(edge.layout.workspace).row(`review:fail:${IMPLEMENTER_HEAD}:1`);
  assert.equal(fail.body.status, 'error');
  assert.equal(fail.body.head, IMPLEMENTER_HEAD);
  assert.equal(openInbox(edge.layout.workspace).row(reviewJournalId(IMPLEMENTER_HEAD)), undefined);

  const throwing = { status: 'ok', runId: 'throw-verdict' };
  throwingGet(throwing, 'verdict');
  throwingGet(throwing, 'usage');
  edge.ctx.native = { run: async () => throwing };
  await runReviewerPullRequest(edge.ctx, edge.issueNumber);
  assert.equal(openInbox(edge.layout.workspace).row(`review:fail:${IMPLEMENTER_HEAD}:2`).body.status, 'ok');

  edge.ctx.native = { run: async () => Symbol('result') };
  await runReviewerPullRequest(edge.ctx, edge.issueNumber);
  assert.equal(openInbox(edge.layout.workspace).row(`review:fail:${IMPLEMENTER_HEAD}:3`).body.status, 'error');

  const ok = Object.create(null);
  ok.status = 'ok';
  ok.verdict = 'pass';
  ok.runId = 'null-review';
  ok.head = IMPLEMENTER_HEAD;
  ok.usage = Object.create(null);
  ok.usage.input = 3;
  ok.usage.output = 4;
  ok.usage.parseOk = true;
  edge.ctx.native = { run: async () => ok };
  await runReviewerPullRequest(edge.ctx, edge.issueNumber);
  const review = openInbox(edge.layout.workspace).row(reviewJournalId(IMPLEMENTER_HEAD));
  assert.equal(review.body.verdict, 'pass');
  assert.equal(review.body.runId, 'null-review');
  assert.equal(review.body.usage.input, 3);
  assert.equal(edge.calls.checkout, 4);
});