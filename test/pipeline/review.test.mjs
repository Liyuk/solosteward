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
    assert.throws(() => issueBranchName(bad), RangeError);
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