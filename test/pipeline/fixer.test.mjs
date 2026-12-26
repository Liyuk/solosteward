import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { inboxPath, openInbox } from '../../runtime/inbox.ts';
import { issueBranchName, reviewJournalId, runImplementerPullRequest } from '../../runtime/pipeline.ts';
import { DEFAULT_IMPLEMENTER_ATTEMPTS } from '../../runtime/pipeline/doctor.ts';
import { collectFixerRows, runFixerForRedHead, runReviewerPullRequest } from '../../runtime/pipeline/pr-fix-review.ts';
import { runLaneCycle } from '../../runtime/lanes.ts';
import { defaultProjectConfig } from '../../runtime/project-config.ts';
import { emptyState, loadState, projectDir } from '../../runtime/registry.ts';
import { failureSignature } from '../../runtime/redact.ts';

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
    implementerAttempts: 3,
  },
  merge: { autoPaths: [], testGlobs: ['test/**'], safetyPaths: [], requiredChecks: ['check'] },
  upgrade: { follow: false },
};

const OLD_HEAD = 'abc111111111111111111111111111111111111';
const NEW_HEAD = 'def222222222222222222222222222222222222';

function pinLayout(t) {
  const workspace = mkdtempSync(join(tmpdir(), 'rt-fixer-ws-'));
  const install = mkdtempSync(join(tmpdir(), 'rt-fixer-pin-'));
  mkdirSync(join(install, 'bin'), { recursive: true });
  const entryPath = join(install, 'bin', 'roundtable');
  writeFileSync(entryPath, '#!/usr/bin/env node\n');
  const grokBin = mkdtempSync(join(tmpdir(), 'rt-fixer-grok-'));
  const grokPath = join(grokBin, 'grok');
  writeFileSync(grokPath, '#!/bin/sh\nexit 0\n');
  chmodSync(grokPath, 0o755);
  mkdirSync(join(workspace, '.roundtable'), { recursive: true });
  t.after(() => {
    rmSync(workspace, { recursive: true, force: true });
    rmSync(install, { recursive: true, force: true });
    rmSync(grokBin, { recursive: true, force: true });
  });
  return { workspace, entryPath, pathEntries: [grokBin] };
}

function roleResult(overrides) {
  return {
    runId: 'run-fixer-1',
    status: 'ok',
    verdict: null,
    head: NEW_HEAD,
    artifacts: [],
    evidence: [],
    usage: { input: 4, output: 5, parseOk: true },
    ...overrides,
  };
}

function seedReady(workspace, issueNumber) {
  const branch = issueBranchName(issueNumber);
  const inbox = openInbox(workspace);
  inbox.append({ id: `implementer:issue:${issueNumber}`, kind: 'implementer', body: { issue: issueNumber, branch } });
  inbox.markApplied(`implementer:issue:${issueNumber}`);
  inbox.append({
    id: `implementer:run:${issueNumber}`,
    kind: 'implementer_run',
    body: { issue: issueNumber, runId: 'run-impl', head: OLD_HEAD, usage: { input: 1, output: 1, parseOk: true } },
  });
  inbox.append({ id: `push:${branch}`, kind: 'push', body: { branch, issue: issueNumber } });
  inbox.markApplied(`push:${branch}`);
  inbox.append({ id: `pr:${branch}`, kind: 'pr', body: { branch, issue: issueNumber } });
  inbox.markApplied(`pr:${branch}`);
}

function harness(layout, issueNumber, { checks, fixerResult, acceptanceRounds = 3 }) {
  const branch = issueBranchName(issueNumber);
  const worktree = join(layout.workspace, 'wt', String(issueNumber));
  mkdirSync(worktree, { recursive: true });
  const state = {
    headSha: OLD_HEAD,
    prompts: [],
    pushes: [],
    comments: [],
    labels: [],
    spawns: 0,
    checkedOut: [],
  };
  const spawn = (_command, args) => {
    state.spawns += 1;
    const listeners = { close: [], error: [] };
    const stdoutListeners = [];
    const child = {
      stdout: { on: (event, fn) => { if (event === 'data') stdoutListeners.push(fn); } },
      stderr: { on: () => {} },
      on(event, fn) { listeners[event]?.push(fn); },
      kill() {},
    };
    queueMicrotask(() => {
      const modeAt = args.indexOf('--permission-mode');
      const mode = modeAt >= 0 ? args[modeAt + 1] : '';
      const promptAt = args.indexOf('--prompt-file');
      const prompt = readFileSync(args[promptAt + 1], 'utf8');
      state.prompts.push(prompt);
      const payload = mode === 'auto'
        ? roleResult({ runId: 'run-review-new', verdict: 'pass', head: state.headSha })
        : fixerResult(prompt);
      stdoutListeners.forEach((fn) => fn(Buffer.from(JSON.stringify(payload))));
      for (const fn of listeners.close) fn(payload.status === 'ok' ? 0 : 1, null);
    });
    return child;
  };
  const forge = {
    getIssue: async () => ({
      number: issueNumber,
      body: `Requirement: #80\nExpected: exit 0\nTest: test/pipeline/fixer.test.mjs\n\nChild ${issueNumber}`,
      labels: ['rt:go'],
    }),
    findPullRequestForBranch: async () => ({ number: 871, headSha: state.headSha }),
    createPullRequest: async () => ({ number: 871 }),
    addComment: async (_n, body) => { state.comments.push(body); },
    addLabels: async (_n, next) => { state.labels.push(...next); },
    listCheckRuns: async (head) => checks(head),
    getFailedCheckLog: async () => 'password=hunter2\nghp_THISISASECRETTOKEN\nAssertionError: expected green\n',
  };
  const git = {
    ensureWorktree: async () => worktree,
    checkoutHead: async (_wt, head) => { state.checkedOut.push(head); },
    pushBranch: async (b, wt) => {
      state.pushes.push({ branch: b, wt });
      state.headSha = NEW_HEAD;
    },
  };
  const settings = {
    ...SETTINGS,
    limits: { ...SETTINGS.limits, acceptanceRounds },
  };
  writeFileSync(join(layout.workspace, '.roundtable', 'settings.json'), JSON.stringify(settings));
  return {
    state,
    ctx: {
      ...layout,
      settings,
      forge,
      git,
      spawn,
      native: { run: async () => roleResult() },
    },
    branch,
  };
}

test('a completed failing required check runs the fixer, pushes, and reviews the new head', async (t) => {
  const layout = pinLayout(t);
  const issueNumber = 90;
  seedReady(layout.workspace, issueNumber);
  const { state, ctx } = harness(layout, issueNumber, {
    checks: () => [{ name: 'check', status: 'completed', conclusion: 'failure', runId: '55' }],
    fixerResult: () => roleResult({ runId: 'run-fixer-90' }),
  });

  await runImplementerPullRequest(ctx, issueNumber);

  assert.equal(state.spawns, 2);
  assert.match(state.prompts[0], /Required checks failed/);
  assert.match(state.prompts[0], /check/);
  assert.match(state.prompts[0], /AssertionError: expected green/);
  assert.doesNotMatch(state.prompts[0], /hunter2/);
  assert.doesNotMatch(state.prompts[0], /THISISASECRETTOKEN/);
  assert.equal(state.checkedOut[0], OLD_HEAD);
  assert.equal(state.pushes.length, 1);
  assert.equal(state.pushes[0].branch, issueBranchName(issueNumber));
  const inbox = openInbox(layout.workspace);
  const fixerRun = inbox.row('fixer:run:90:1');
  assert.equal(typeof fixerRun.body.runId, 'string');
  assert.ok(fixerRun.body.runId.length > 0);
  assert.notEqual(fixerRun.body.runId, 'run-impl');
  assert.equal(fixerRun.body.head, NEW_HEAD);
  const review = inbox.row(reviewJournalId(NEW_HEAD));
  assert.equal(review.body.verdict, 'pass');
  assert.equal(review.body.head, NEW_HEAD);
  assert.equal(state.comments.length, 0);
});

test('pending required checks do not start the fixer', async (t) => {
  const layout = pinLayout(t);
  const issueNumber = 91;
  seedReady(layout.workspace, issueNumber);
  const { state, ctx } = harness(layout, issueNumber, {
    checks: () => [{ name: 'check', status: 'in_progress', conclusion: null, runId: '55' }],
    fixerResult: () => {
      throw new Error('fixer must not run');
    },
  });

  await runImplementerPullRequest(ctx, issueNumber);

  assert.equal(state.spawns, 1);
  assert.equal(state.prompts.length, 1);
  assert.match(state.prompts[0], /Review the open pull request/);
  assert.equal(state.pushes.length, 0);
  assert.ok(openInbox(layout.workspace).row(reviewJournalId(OLD_HEAD)));
});

test('fixer rounds stop at acceptanceRounds and label rt:blocked once', async (t) => {
  const layout = pinLayout(t);
  const issueNumber = 92;
  seedReady(layout.workspace, issueNumber);
  const { state, ctx } = harness(layout, issueNumber, {
    acceptanceRounds: 1,
    checks: () => [{ name: 'check', status: 'completed', conclusion: 'failure', runId: '55' }],
    fixerResult: () => roleResult({ status: 'error', verdict: null, head: null, runId: 'run-fixer-fail' }),
  });

  await runImplementerPullRequest(ctx, issueNumber);
  const inbox = openInbox(layout.workspace);
  assert.equal(state.spawns, 1);
  assert.equal(inbox.row('fixer:fail:92:1').body.status, 'error');
  assert.equal(inbox.row('fixer:fail:92:1').body.head, OLD_HEAD);
  assert.ok(inbox.row('block:fixer:92'));
  assert.equal(state.comments.length, 1);
  assert.match(state.comments[0], /SoloSteward:.*ss:blocked/);
  assert.deepEqual(state.labels, ['ss:blocked']);
  assert.equal(inbox.row(reviewJournalId(OLD_HEAD)), undefined);

  await runImplementerPullRequest(ctx, issueNumber);
  assert.equal(state.spawns, 1);
  assert.equal(state.comments.length, 1);
});

test('fixer prompt redacts secrets and sensitive paths from persisted lastFailure.excerpt', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'rt-fixer-redact-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const state = emptyState(1);
  const config = defaultProjectConfig();
  config.checkCommand = '';
  config.lanes = 1;
  config.maxFixRounds = 2;
  config.requiredChecks = ['ci'];
  config.sensitivePaths = ['.env'];
  for (const name of ['implementer', 'reviewer', 'fixer', 'splitter']) {
    config.roles[name] = { harness: 'command', model: 'fake-model', command: 'fake-harness', effort: 'low' };
  }

  const issue = {
    number: 93,
    title: 'Redact persisted failure',
    body: 'Fix safely.',
    labels: ['rt:go', 'rt:wip'],
    state: 'open',
    createdAt: '2026-12-11T00:00:00.000Z',
  };
  state.lanes[0] = {
    ...state.lanes[0],
    issue: 93,
    title: issue.title,
    stage: 'fix',
    fixRound: 1,
    failedRounds: 0,
    startedAt: '2026-12-11T00:00:00.000Z',
    pr: null,
    head: OLD_HEAD,
    reviewedHead: null,
    lastFailure: {
      stage: 'local-check',
      kind: 'local-check',
      excerpt: `AssertionError: failed check\n${'ghp_'}SECRETTOKEN999\ndiff --git a/.env b/.env\n+SECRET_KEY=hunter2\n`,
      head: OLD_HEAD,
      at: '2026-12-11T00:00:00.000Z',
    },
  };

  const prompts = [];
  let openedPull = false;
  const forge = {
    async listIssues() { return [issue]; },
    async addLabels() {},
    async removeLabels() {},
    async comment() {},
    async listComments() { return []; },
    async closeIssue() {},
    async findPull() {
      if (!openedPull) return null;
      return { number: 94, branch: 'rt/93', headSha: NEW_HEAD, merged: false, body: 'Closes #93\n' };
    },
    async openPull() { openedPull = true; return { number: 94 }; },
    async checks() { return [{ name: 'ci', status: 'queued', conclusion: null, runId: 'ci-1' }]; },
    async failedLog() { return ''; },
    async merge() {},
    async defaultBranch() { return 'main'; },
    async defaultHead() { return 'sha-main'; },
    async createIssue() { throw new Error('unexpected createIssue'); },
    async diff() { return ''; },
  };
  const git = {
    async ensureWorktree() { return root; },
    async head() { return NEW_HEAD; },
    async ahead() { return true; },
    async changedFiles() { return []; },
    async commitAll() { return NEW_HEAD; },
    async diff() { return 'diff --git a/a.ts b/a.ts\n+ok\n'; },
    async pushLane() {},
    async updateFromDefault() { return { status: 'clean', head: NEW_HEAD }; },
  };
  const spawn = (_command, _args, options = {}) => {
    prompts.push(options.env.SOLOSTEWARD_PROMPT);
    const handle = {
      stdout: { on(event, fn) { if (event === 'data') handle.onOut = fn; } },
      stderr: { on() {} },
      on(event, fn) { if (event === 'close') handle.onClose = fn; },
      kill() {},
    };
    queueMicrotask(() => {
      handle.onOut?.(Buffer.from(JSON.stringify(roleResult({ verdict: null }))));
      handle.onClose?.(0, null);
    });
    return handle;
  };

  await runLaneCycle({ config, forge, git, spawn, state, save: async () => {} });

  assert.equal(prompts.length, 1);
  assert.match(prompts[0], /AssertionError: failed check/);
  assert.doesNotMatch(prompts[0], /hunter2/);
  assert.doesNotMatch(prompts[0], new RegExp(`${'ghp_'}SECRETTOKEN999`));
});

function fakeLaneHarness(t, {
  issueNumber,
  maxFixRounds = 3,
  checkCommand = 'check-cmd',
  spawnHandler,
  pullLookup = async () => null,
}) {
  const root = mkdtempSync(join(tmpdir(), `rt-lane-sig-${issueNumber}-`));
  const home = mkdtempSync(join(tmpdir(), `rt-lane-home-${issueNumber}-`));
  t.after(() => {
    rmSync(root, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
  });

  const config = defaultProjectConfig();
  config.checkCommand = checkCommand;
  config.lanes = 1;
  config.maxFixRounds = maxFixRounds;
  config.requiredChecks = ['ci'];
  for (const name of ['implementer', 'reviewer', 'fixer', 'splitter']) {
    config.roles[name] = { harness: 'command', model: 'fake-model', command: 'fake-harness', effort: 'low' };
  }

  const issue = {
    number: issueNumber,
    title: `Issue ${issueNumber}`,
    body: 'Implement and pass checks.',
    labels: ['rt:go'],
    state: 'open',
    createdAt: '2026-12-11T00:00:00.000Z',
  };

  const comments = [];
  const addedLabels = [];
  const removedLabels = [];
  let headCounter = 0;

  const forge = {
    async listIssues() { return [issue]; },
    async addLabels(_n, labels) {
      addedLabels.push(...labels);
      for (const l of labels) if (!issue.labels.includes(l)) issue.labels.push(l);
    },
    async removeLabels(_n, labels) {
      removedLabels.push(...labels);
      issue.labels = issue.labels.filter((l) => !labels.includes(l));
    },
    async comment(_n, body) { comments.push(body); },
    async listComments() { return []; },
    async closeIssue() {},
    async findPull(branch) { return pullLookup(branch); },
    async openPull() { return { number: issueNumber + 100 }; },
    async checks() { return [{ name: 'ci', status: 'completed', conclusion: 'success', runId: 'ci-1' }]; },
    async failedLog() { return ''; },
    async merge() {},
    async defaultBranch() { return 'main'; },
    async defaultHead() { return 'sha-main'; },
    async createIssue() { throw new Error('unexpected createIssue'); },
    async diff() { return ''; },
  };

  const git = {
    async ensureWorktree() { return root; },
    async head() { return `sha-${headCounter}`; },
    async ahead() { return true; },
    async changedFiles() { return []; },
    async commitAll() { headCounter += 1; return `sha-${headCounter}`; },
    async diff() { return 'diff --git a/a.ts b/a.ts\n+ok\n'; },
    async pushLane() {},
    async updateFromDefault() { return { status: 'clean', head: `sha-${headCounter}` }; },
  };

  const spawn = (command, args, options = {}) => {
    const handle = {
      stdout: { on(event, fn) { if (event === 'data') handle.onOut = fn; } },
      stderr: { on(event, fn) { if (event === 'data') handle.onErr = fn; } },
      on(event, fn) { if (event === 'close') handle.onClose = fn; },
      kill() {},
    };
    queueMicrotask(() => {
      const res = spawnHandler(command, args, options);
      if (res.stdout) handle.onOut?.(Buffer.from(res.stdout));
      if (res.stderr) handle.onErr?.(Buffer.from(res.stderr));
      handle.onClose?.(res.code ?? 0, null);
    });
    return handle;
  };

  return { root, home, config, issue, forge, git, spawn, comments, addedLabels, removedLabels };
}

test('lane stops after fixer round 1 when local-check repeats the same failure signature and records signature in runs.jsonl', async (t) => {
  let fixerRuns = 0;
  let checkRuns = 0;
  const h = fakeLaneHarness(t, {
    issueNumber: 1030,
    maxFixRounds: 3,
    spawnHandler: (command, _args, options) => {
      if (command === 'fake-harness') {
        const prompt = options.env?.SOLOSTEWARD_PROMPT ?? '';
        if (prompt.startsWith('Role: fixer')) fixerRuns += 1;
        return {
          code: 0,
          stdout: JSON.stringify(roleResult({ runId: `run-${fixerRuns}`, verdict: null })),
        };
      }
      // sh -c check-cmd
      checkRuns += 1;
      return {
        code: 1,
        stdout: `not ok ${checkRuns} - widget check (${checkRuns * 10}ms)\nAssertionError: expected ok\n`,
        stderr: '',
      };
    },
  });

  const state = emptyState(1);
  await runLaneCycle({
    config: h.config,
    forge: h.forge,
    git: h.git,
    spawn: h.spawn,
    state,
    save: async () => {},
    home: h.home,
    slug: 'acme__sig',
  });

  assert.equal(fixerRuns, 1);
  assert.equal(checkRuns, 2);
  assert.equal(h.comments.length, 1);
  assert.match(h.comments[0], /same failure twice after fixer round 1: not ok # - widget check/);
  assert.ok(h.addedLabels.includes('ss:blocked'));
  assert.equal(state.lanes[0].stage, 'idle');
  assert.equal(state.lanes[0].failureSigs, undefined);

  const runs = readFileSync(join(projectDir(h.home, 'acme__sig'), 'logs', 'runs.jsonl'), 'utf8')
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line));
  const checkFailures = runs.filter((r) => r.stage === 'local-check' && r.status === 'error');
  assert.equal(checkFailures.length, 2);
  assert.equal(checkFailures[0].signature, checkFailures[1].signature);
  assert.equal(
    checkFailures[0].signature,
    failureSignature('check command failed\nnot ok 1 - widget check (10ms)\nAssertionError: expected ok\n\n'),
  );
});

test('lane gets all maxFixRounds when local-check failure changes between rounds', async (t) => {
  let fixerRuns = 0;
  let checkRuns = 0;
  const h = fakeLaneHarness(t, {
    issueNumber: 1031,
    maxFixRounds: 3,
    spawnHandler: (command, _args, options) => {
      if (command === 'fake-harness') {
        const prompt = options.env?.SOLOSTEWARD_PROMPT ?? '';
        if (prompt.startsWith('Role: fixer')) fixerRuns += 1;
        return {
          code: 0,
          stdout: JSON.stringify(roleResult({ runId: `run-${fixerRuns}`, verdict: null })),
        };
      }
      checkRuns += 1;
      return {
        code: 1,
        stdout: `AssertionError: failure variant_${String.fromCharCode(64 + checkRuns)}\n`,
        stderr: '',
      };
    },
  });

  const state = emptyState(1);
  await runLaneCycle({
    config: h.config,
    forge: h.forge,
    git: h.git,
    spawn: h.spawn,
    state,
    save: async () => {},
  });

  assert.equal(fixerRuns, 3);
  assert.equal(checkRuns, 4);
  assert.equal(h.comments.length, 1);
  assert.match(h.comments[0], /local check stayed red/);
  assert.doesNotMatch(h.comments[0], /same failure twice/);
});

test('green open PR is recovered by blockOrRecover instead of blocked on repeated failure', async (t) => {
  let fixerRuns = 0;
  let reviewerRuns = 0;
  let mergedPr = null;
  const h = fakeLaneHarness(t, {
    issueNumber: 1032,
    maxFixRounds: 3,
    pullLookup: async () => (fixerRuns >= 1
      ? {
          number: 500,
          branch: 'rt/1032',
          headSha: 'sha-green',
          merged: false,
          mergeable: 'MERGEABLE',
          body: 'Closes #1032\n',
        }
      : null),
    spawnHandler: (command, _args, options) => {
      if (command === 'fake-harness') {
        const prompt = options.env?.SOLOSTEWARD_PROMPT ?? '';
        if (prompt.startsWith('Role: fixer')) fixerRuns += 1;
        if (prompt.startsWith('Role: reviewer')) {
          reviewerRuns += 1;
          return {
            code: 0,
            stdout: JSON.stringify(roleResult({ runId: 'run-rev', verdict: 'pass', head: 'sha-green', evidence: ['runtime/lanes.ts:1 checked'] })),
          };
        }
        return {
          code: 0,
          stdout: JSON.stringify(roleResult({ runId: `run-${fixerRuns}`, verdict: null })),
        };
      }
      return {
        code: 1,
        stdout: 'AssertionError: persistent local failure\n',
        stderr: '',
      };
    },
  });
  h.forge.merge = async (prNumber) => { mergedPr = prNumber; };

  const state = emptyState(1);
  await runLaneCycle({
    config: h.config,
    forge: h.forge,
    git: h.git,
    spawn: h.spawn,
    state,
    save: async () => {},
  });

  assert.equal(fixerRuns, 1);
  assert.equal(reviewerRuns, 1);
  assert.equal(mergedPr, 500);
  assert.equal(h.comments.length, 0);
  assert.ok(!h.addedLabels.includes('rt:blocked'));
});

test('old state.json without failureSigs loads and runs', async (t) => {
  let fixerRuns = 0;
  const h = fakeLaneHarness(t, {
    issueNumber: 1033,
    maxFixRounds: 3,
    spawnHandler: (command, _args, options) => {
      if (command === 'fake-harness') {
        const prompt = options.env?.SOLOSTEWARD_PROMPT ?? '';
        if (prompt.startsWith('Role: fixer')) fixerRuns += 1;
        return {
          code: 0,
          stdout: JSON.stringify(roleResult({ runId: `run-${fixerRuns}`, verdict: null })),
        };
      }
      return {
        code: 1,
        stdout: 'AssertionError: same old failure\n',
        stderr: '',
      };
    },
  });

  const slug = 'acme__legacy';
  const dir = projectDir(h.home, slug);
  mkdirSync(dir, { recursive: true });
  const legacyState = emptyState(1);
  delete legacyState.lanes[0].failureSigs;
  writeFileSync(join(dir, 'state.json'), JSON.stringify(legacyState, null, 2));

  const loaded = await loadState(h.home, slug, h.config);
  assert.equal(loaded.lanes[0].failureSigs, undefined);

  await runLaneCycle({
    config: h.config,
    forge: h.forge,
    git: h.git,
    spawn: h.spawn,
    state: loaded,
    save: async () => {},
  });

  assert.equal(fixerRuns, 1);
  assert.equal(h.comments.length, 1);
  assert.match(h.comments[0], /same failure twice after fixer round 1/);
});

test('runFixerForRedHead skips blank workspace, worktreePath, and headSha', async (t) => {
  const layout = pinLayout(t);
  const worktree = join(layout.workspace, 'wt', '101');
  mkdirSync(worktree, { recursive: true });
  let listCalls = 0;
  const baseCtx = {
    ...layout,
    settings: SETTINGS,
    forge: {
      findPullRequestForBranch: async () => ({ number: 1, headSha: '   \t\n ' }),
      listCheckRuns: async () => { listCalls += 1; return []; },
      getIssue: async () => null,
      addComment: async () => {},
    },
    git: {
      checkoutHead: async () => { throw new Error('must not checkout'); },
      pushBranch: async () => { throw new Error('must not push'); },
    },
    spawn: () => { throw new Error('must not spawn'); },
    native: { run: async () => roleResult() },
  };

  assert.equal(await runFixerForRedHead({ ...baseCtx, workspace: '   ' }, 101, worktree), 'skipped');
  assert.equal(await runFixerForRedHead(baseCtx, 101, '  \t '), 'skipped');
  assert.equal(await runFixerForRedHead(baseCtx, 101, worktree), 'skipped');
  assert.equal(listCalls, 0);
});

test('runFixerForRedHead trims headSha, runId, and ignores non-array/nullish checks while matching timed_out', async (t) => {
  const layout = pinLayout(t);
  const issueNumber = 102;
  seedReady(layout.workspace, issueNumber);
  const { state, ctx } = harness(layout, issueNumber, {
    acceptanceRounds: 2,
    checks: () => [
      null,
      undefined,
      { name: 'check', status: 'completed', conclusion: 'timed_out', runId: '  77  ' },
      { name: 'check', status: 'completed', conclusion: 'failure', runId: '   ' },
      { name: 'check', status: 'completed', conclusion: 'failure', runId: 123 },
    ],
    fixerResult: () => roleResult({ status: 'error', head: null, runId: 'run-fixer-timeout' }),
  });
  const listHeads = [];
  const logRunIds = [];
  const origList = ctx.forge.listCheckRuns;
  ctx.forge.listCheckRuns = async (h) => { listHeads.push(h); return origList(h); };
  ctx.forge.getFailedCheckLog = async (runId) => { logRunIds.push(runId); return 'timeout log detail'; };
  ctx.forge.findPullRequestForBranch = async () => ({ number: 871, headSha: `  ${OLD_HEAD}  ` });

  const worktree = join(layout.workspace, 'wt', String(issueNumber));
  const outcome = await runFixerForRedHead(ctx, issueNumber, worktree);

  assert.equal(outcome, 'failed');
  assert.deepEqual(listHeads, [OLD_HEAD]);
  assert.deepEqual(state.checkedOut, [OLD_HEAD]);
  assert.deepEqual(logRunIds, ['77']);
  assert.match(state.prompts[0], new RegExp(`at head ${OLD_HEAD}:`));
  assert.match(state.prompts[0], /timeout log detail/);
  assert.equal(openInbox(layout.workspace).row(`fixer:fail:${issueNumber}:1`).body.head, OLD_HEAD);

  // Non-array listCheckRuns result is safely ignored
  ctx.forge.listCheckRuns = async () => null;
  assert.equal(await runFixerForRedHead(ctx, issueNumber, worktree), 'skipped');
});

test('runFixerForRedHead ignores whitespace pending head and does not push whitespace result.head', async (t) => {
  const layout = pinLayout(t);
  const issueNumber = 103;
  seedReady(layout.workspace, issueNumber);
  const inbox = openInbox(layout.workspace);
  inbox.append({
    id: `fixer:run:${issueNumber}:1`,
    kind: 'fixer_run',
    body: { issue: issueNumber, head: '   \t ', runId: 'run-blank-pending', usage: null },
  });
  const { state, ctx } = harness(layout, issueNumber, {
    checks: () => [{ name: 'check', status: 'completed', conclusion: 'failure', runId: '55' }],
    fixerResult: () => roleResult({ runId: 'run-fixer-blank', head: '   ' }),
  });

  const worktree = join(layout.workspace, 'wt', String(issueNumber));
  const outcome = await runFixerForRedHead(ctx, issueNumber, worktree);

  assert.equal(outcome, 'fixed');
  assert.equal(state.spawns, 1);
  assert.equal(state.pushes.length, 0);
  const row = openInbox(layout.workspace).row(`fixer:run:${issueNumber}:2`);
  assert.equal(row.body.head, null);
});

test('runFixerForRedHead trims pending head and result.head for push journal keys', async (t) => {
  const layout = pinLayout(t);
  const issueNumber = 104;
  seedReady(layout.workspace, issueNumber);
  const branch = issueBranchName(issueNumber);
  const inbox = openInbox(layout.workspace);
  inbox.append({
    id: `fixer:run:${issueNumber}:1`,
    kind: 'fixer_run',
    body: { issue: issueNumber, head: `  ${NEW_HEAD}  `, runId: 'run-pending-ws', usage: null },
  });
  const { state, ctx } = harness(layout, issueNumber, {
    checks: () => [{ name: 'check', status: 'completed', conclusion: 'failure', runId: '55' }],
    fixerResult: () => { throw new Error('must not spawn when pending push exists'); },
  });

  const worktree = join(layout.workspace, 'wt', String(issueNumber));
  assert.equal(await runFixerForRedHead(ctx, issueNumber, worktree), 'fixed');
  assert.equal(state.pushes.length, 1);
  assert.ok(openInbox(layout.workspace).applied(`push:${branch}:${NEW_HEAD}`));
});

test('runFixerForRedHead trims result.head when recording and pushing', async (t) => {
  const layout = pinLayout(t);
  const issueNumber = 105;
  seedReady(layout.workspace, issueNumber);
  const branch = issueBranchName(issueNumber);
  const { state, ctx } = harness(layout, issueNumber, {
    checks: () => [{ name: 'check', status: 'completed', conclusion: 'failure', runId: '55' }],
    fixerResult: () => roleResult({ runId: 'run-fixer-trim', head: `  ${NEW_HEAD}  ` }),
  });

  const worktree = join(layout.workspace, 'wt', String(issueNumber));
  assert.equal(await runFixerForRedHead(ctx, issueNumber, worktree), 'fixed');
  assert.equal(state.pushes.length, 1);
  const inbox = openInbox(layout.workspace);
  assert.equal(inbox.row(`fixer:run:${issueNumber}:1`).body.head, NEW_HEAD);
  assert.ok(inbox.applied(`push:${branch}:${NEW_HEAD}`));
});

test('runFixerForRedHead falls back to DEFAULT_IMPLEMENTER_ATTEMPTS for invalid acceptanceRounds', async (t) => {
  for (const [idx, badCap] of [Number.NaN, Number.POSITIVE_INFINITY, 0, -2, 1.5, '3'].entries()) {
    const layout = pinLayout(t);
    const issueNumber = 110 + idx;
    seedReady(layout.workspace, issueNumber);
    const { state, ctx } = harness(layout, issueNumber, {
      acceptanceRounds: badCap,
      checks: () => [{ name: 'check', status: 'completed', conclusion: 'failure', runId: '55' }],
      fixerResult: () => roleResult({ status: 'error', head: null, runId: `run-fail-${issueNumber}` }),
    });
    const worktree = join(layout.workspace, 'wt', String(issueNumber));
    assert.equal(await runFixerForRedHead(ctx, issueNumber, worktree), 'failed');
    assert.equal(state.spawns, 1);
    assert.equal(openInbox(layout.workspace).row(`block:fixer:${issueNumber}`), undefined);
  }

  const layout = pinLayout(t);
  const issueNumber = 130;
  seedReady(layout.workspace, issueNumber);
  const { state, ctx } = harness(layout, issueNumber, {
    acceptanceRounds: Number.NaN,
    checks: () => [{ name: 'check', status: 'completed', conclusion: 'failure', runId: '55' }],
    fixerResult: () => roleResult({ status: 'error', head: null, runId: 'run-fail-cap' }),
  });
  const worktree = join(layout.workspace, 'wt', String(issueNumber));
  for (let i = 0; i < DEFAULT_IMPLEMENTER_ATTEMPTS; i += 1) {
    assert.equal(await runFixerForRedHead(ctx, issueNumber, worktree), 'failed');
  }
  assert.equal(state.spawns, DEFAULT_IMPLEMENTER_ATTEMPTS);
  assert.equal(openInbox(layout.workspace).row(`block:fixer:${issueNumber}`).body.cap, DEFAULT_IMPLEMENTER_ATTEMPTS);
  assert.equal(await runFixerForRedHead(ctx, issueNumber, worktree), 'blocked');
  assert.equal(state.spawns, DEFAULT_IMPLEMENTER_ATTEMPTS);
});

test('runReviewerPullRequest ignores blank workspace and non-string/whitespace headSha', async (t) => {
  const layout = pinLayout(t);
  const baseCtx = {
    ...layout,
    settings: SETTINGS,
    forge: {
      findPullRequestForBranch: async () => ({ number: 1, headSha: '   ' }),
      getIssue: async () => { throw new Error('must not fetch issue'); },
      addComment: async () => {},
    },
    git: {
      ensureWorktree: async () => { throw new Error('must not ensure worktree'); },
      checkoutHead: async () => { throw new Error('must not checkout'); },
    },
    spawn: () => { throw new Error('must not spawn'); },
    native: { run: async () => roleResult() },
  };

  await runReviewerPullRequest({ ...baseCtx, workspace: '  \t ' }, 201);
  await runReviewerPullRequest(baseCtx, 201);
  baseCtx.forge.findPullRequestForBranch = async () => ({ number: 1, headSha: 42 });
  await runReviewerPullRequest(baseCtx, 201);
});

test('runReviewerPullRequest trims headSha and normalizes implementerAttempts against NaN/<1', async (t) => {
  const layout = pinLayout(t);
  const issueNumber = 202;
  const worktree = join(layout.workspace, 'wt', String(issueNumber));
  mkdirSync(worktree, { recursive: true });
  const checkedOut = [];
  const comments = [];
  const labels = [];
  let spawns = 0;

  const settings = {
    ...SETTINGS,
    limits: { ...SETTINGS.limits, implementerAttempts: Number.NaN },
  };
  writeFileSync(join(layout.workspace, '.roundtable', 'settings.json'), JSON.stringify(settings));

  const spawn = (_command, args) => {
    spawns += 1;
    const listeners = { close: [], error: [] };
    const stdoutListeners = [];
    const child = {
      stdout: { on: (event, fn) => { if (event === 'data') stdoutListeners.push(fn); } },
      stderr: { on: () => {} },
      on(event, fn) { listeners[event]?.push(fn); },
      kill() {},
    };
    queueMicrotask(() => {
      const payload = roleResult({ runId: `rev-fail-${spawns}`, status: 'error', verdict: null, head: OLD_HEAD });
      stdoutListeners.forEach((fn) => fn(Buffer.from(JSON.stringify(payload))));
      for (const fn of listeners.close) fn(1, null);
    });
    return child;
  };

  const ctx = {
    ...layout,
    settings,
    forge: {
      findPullRequestForBranch: async () => ({ number: 202, headSha: `  ${OLD_HEAD}  ` }),
      getIssue: async () => ({ number: issueNumber, body: 'Test review', labels: ['rt:go'] }),
      addComment: async (_n, body) => { comments.push(body); },
      addLabels: async (_n, next) => { labels.push(...next); },
    },
    git: {
      ensureWorktree: async () => worktree,
      checkoutHead: async (_wt, h) => { checkedOut.push(h); },
    },
    spawn,
    native: { run: async () => roleResult() },
  };

  for (let i = 0; i < DEFAULT_IMPLEMENTER_ATTEMPTS + 1; i += 1) {
    await runReviewerPullRequest(ctx, issueNumber);
  }

  assert.equal(spawns, DEFAULT_IMPLEMENTER_ATTEMPTS);
  assert.deepEqual(checkedOut, Array(DEFAULT_IMPLEMENTER_ATTEMPTS).fill(OLD_HEAD));
  assert.equal(comments.length, 1);
  assert.deepEqual(labels, ['ss:blocked']);
  const inbox = openInbox(layout.workspace);
  assert.equal(inbox.row(`review:fail:${OLD_HEAD}:1`).body.head, OLD_HEAD);
  assert.equal(inbox.row(`block:review:${OLD_HEAD}`).body.cap, DEFAULT_IMPLEMENTER_ATTEMPTS);
});

function guardCtx(layout, overrides = {}) {
  return {
    ...layout,
    settings: SETTINGS,
    forge: {
      findPullRequestForBranch: async () => { throw new Error('must not find PR'); },
      listCheckRuns: async () => { throw new Error('must not list checks'); },
      getIssue: async () => { throw new Error('must not fetch issue'); },
      getFailedCheckLog: async () => { throw new Error('must not read logs'); },
      addComment: async () => { throw new Error('must not comment'); },
    },
    git: {
      ensureWorktree: async () => { throw new Error('must not ensure worktree'); },
      checkoutHead: async () => { throw new Error('must not checkout'); },
      pushBranch: async () => { throw new Error('must not push'); },
    },
    spawn: () => { throw new Error('must not spawn'); },
    native: { run: async () => { throw new Error('must not run native'); } },
    ...overrides,
  };
}

test('collectFixerRows ignores non-array journals and nullish or non-object rows', () => {
  const good = { id: 'fixer:run:7:1', kind: 'fixer_run', body: { issue: 7, head: 'abc' } };
  const listed = [
    null,
    undefined,
    1,
    'row',
    [],
    { id: 'x', kind: 'fixer_run' },
    { id: 'y', kind: 'fixer_run', body: null },
    { id: 'z', kind: 'fixer_fail', body: 'nope' },
    { kind: 'fixer_run', body: { issue: 7 } },
    { id: 'other', kind: 'review', body: { issue: 7 } },
    good,
  ];
  assert.deepEqual(collectFixerRows(listed, 7), [good]);
  assert.deepEqual(collectFixerRows(null, 7), []);
  assert.deepEqual(collectFixerRows({ length: 1 }, 7), []);
  assert.deepEqual(collectFixerRows(listed, 0), []);
  assert.deepEqual(collectFixerRows(listed, 1.5), []);
});

test('fixer and reviewer fail closed on malformed ctx, issue numbers, and blank or NUL paths', async (t) => {
  const layout = pinLayout(t);
  const worktree = join(layout.workspace, 'wt', '140');
  mkdirSync(worktree, { recursive: true });
  const ctx = guardCtx(layout);
  for (const badCtx of [null, undefined, 1, 'ctx', true, [], () => {}]) {
    assert.equal(await runFixerForRedHead(badCtx, 140, worktree), 'skipped');
    await runReviewerPullRequest(badCtx, 140);
  }
  for (const issueNumber of [0, -1, 1.2, Number.NaN, Number.POSITIVE_INFINITY, Number.MAX_SAFE_INTEGER + 1, '140', null]) {
    assert.equal(await runFixerForRedHead(ctx, issueNumber, worktree), 'skipped');
    await runReviewerPullRequest(ctx, issueNumber);
  }
  for (const workspace of ['', '   ', '\t', `ok\0${layout.workspace}`, `${layout.workspace}\0`]) {
    assert.equal(await runFixerForRedHead({ ...ctx, workspace }, 140, worktree), 'skipped');
    await runReviewerPullRequest({ ...ctx, workspace }, 140);
  }
  assert.equal(await runFixerForRedHead(ctx, 140, ''), 'skipped');
  assert.equal(await runFixerForRedHead(ctx, 140, '  \n '), 'skipped');
  assert.equal(await runFixerForRedHead(ctx, 140, `${worktree}\0`), 'skipped');
  assert.equal(await runFixerForRedHead({ ...ctx, forge: null }, 140, worktree), 'skipped');
  assert.equal(await runFixerForRedHead({ ...ctx, git: [] }, 140, worktree), 'skipped');
  assert.equal(await runFixerForRedHead({ ...ctx, settings: null }, 140, worktree), 'skipped');
  assert.equal(await runFixerForRedHead({ ...ctx, settings: { ...SETTINGS, limits: null } }, 140, worktree), 'skipped');
  assert.equal(await runFixerForRedHead({ ...ctx, settings: { ...SETTINGS, limits: [] } }, 140, worktree), 'skipped');
  await runReviewerPullRequest({ ...ctx, forge: undefined }, 140);
  await runReviewerPullRequest({ ...ctx, git: null }, 140);
  await runReviewerPullRequest({ ...ctx, settings: { limits: 'nope' } }, 140);
});

test('fixer and reviewer reject NUL or blank heads, worktrees, run ids, and malformed checks', async (t) => {
  const layout = pinLayout(t);
  const issueNumber = 141;
  const worktree = join(layout.workspace, 'wt', String(issueNumber));
  mkdirSync(worktree, { recursive: true });
  const calls = { list: 0, log: [], checkout: 0, ensure: 0, push: 0 };
  const ctx = guardCtx(layout, {
    forge: {
      findPullRequestForBranch: async () => ({ number: 1, headSha: `  ${OLD_HEAD}\0  ` }),
      listCheckRuns: async () => { calls.list += 1; return []; },
      getIssue: async () => ({ number: issueNumber, body: 'Test', labels: [] }),
      getFailedCheckLog: async (runId) => { calls.log.push(runId); return 'log'; },
      addComment: async () => {},
      addLabels: async () => {},
    },
    git: {
      ensureWorktree: async () => { calls.ensure += 1; return `${worktree}\0`; },
      checkoutHead: async () => { calls.checkout += 1; },
      pushBranch: async () => { calls.push += 1; },
    },
  });

  assert.equal(await runFixerForRedHead(ctx, issueNumber, worktree), 'skipped');
  await runReviewerPullRequest(ctx, issueNumber);
  assert.equal(calls.list, 0);
  assert.equal(calls.ensure, 0);
  assert.equal(calls.checkout, 0);

  ctx.forge.findPullRequestForBranch = async () => ({ number: 1, headSha: `  ${OLD_HEAD}  ` });
  ctx.forge.listCheckRuns = async () => {
    calls.list += 1;
    return [
      null,
      'check',
      4,
      [],
      { name: 'check', status: 'completed', conclusion: 'failure', runId: '  bad\0id ' },
      { name: 'check', status: 'completed', conclusion: 'failure' },
    ];
  };
  ctx.native = { run: async () => null };
  ctx.settings = {
    ...SETTINGS,
    roles: {
      ...SETTINGS.roles,
      fixer: { mode: 'native' },
      reviewer: { mode: 'native' },
    },
  };
  writeFileSync(join(layout.workspace, '.roundtable', 'settings.json'), JSON.stringify(ctx.settings));

  assert.equal(await runFixerForRedHead(ctx, issueNumber, `  ${worktree}  `), 'failed');
  assert.equal(calls.list, 1);
  assert.deepEqual(calls.log, []);
  assert.equal(calls.checkout, 1);
  assert.equal(openInbox(layout.workspace).row(`fixer:fail:${issueNumber}:1`).body.status, 'error');

  ctx.git.ensureWorktree = async () => { calls.ensure += 1; return '   '; };
  await runReviewerPullRequest(ctx, issueNumber);
  assert.equal(calls.ensure, 1);
  assert.equal(calls.checkout, 1);

  ctx.git.ensureWorktree = async () => { calls.ensure += 1; return `  ${worktree}  `; };
  ctx.native = { run: async () => [] };
  await runReviewerPullRequest(ctx, issueNumber);
  assert.equal(calls.ensure, 2);
  assert.equal(calls.checkout, 2);
  const fail = openInbox(layout.workspace).row(`review:fail:${OLD_HEAD}:1`);
  assert.equal(fail.body.status, 'error');
  assert.equal(fail.body.head, OLD_HEAD);
});

test('fixer does not push NUL pending or result heads and skips a corrupt journal', async (t) => {
  const layout = pinLayout(t);
  const issueNumber = 142;
  seedReady(layout.workspace, issueNumber);
  const inbox = openInbox(layout.workspace);
  inbox.append({
    id: `fixer:run:${issueNumber}:1`,
    kind: 'fixer_run',
    body: { issue: issueNumber, head: `${NEW_HEAD}\0`, runId: 'run-nul-head' },
  });
  inbox.append({
    id: 'malformed-body',
    kind: 'fixer_run',
    body: { issue: null, head: NEW_HEAD },
  });
  const { state, ctx } = harness(layout, issueNumber, {
    checks: () => [{ name: 'check', status: 'completed', conclusion: 'failure', runId: '55' }],
    fixerResult: () => roleResult({ runId: 'run-fixer-nul', head: `  ${NEW_HEAD}\0tail  ` }),
  });
  const worktree = join(layout.workspace, 'wt', String(issueNumber));
  assert.equal(await runFixerForRedHead(ctx, issueNumber, worktree), 'fixed');
  assert.equal(state.pushes.length, 0);
  assert.equal(openInbox(layout.workspace).row(`fixer:run:${issueNumber}:2`).body.head, null);

  const corruptLayout = pinLayout(t);
  const corruptIssue = 143;
  const corruptWt = join(corruptLayout.workspace, 'wt', String(corruptIssue));
  mkdirSync(corruptWt, { recursive: true });
  mkdirSync(join(corruptLayout.workspace, '.roundtable', 'state'), { recursive: true });
  writeFileSync(inboxPath(corruptLayout.workspace), 'null\n{"type":"row","id":"x","body":null}\n');
  let listed = 0;
  const corruptCtx = guardCtx(corruptLayout, {
    forge: {
      findPullRequestForBranch: async () => ({ number: 1, headSha: OLD_HEAD }),
      listCheckRuns: async () => { listed += 1; return []; },
      getIssue: async () => ({ number: corruptIssue, body: 'x', labels: [] }),
      addComment: async () => {},
    },
    git: {
      ensureWorktree: async () => corruptWt,
      checkoutHead: async () => {},
      pushBranch: async () => {},
    },
  });
  assert.equal(await runFixerForRedHead(corruptCtx, corruptIssue, corruptWt), 'skipped');
  await runReviewerPullRequest(corruptCtx, corruptIssue);
  assert.equal(listed, 0);
});

test('reviewer falls back to DEFAULT_IMPLEMENTER_ATTEMPTS for zero, negative, and non-integer caps', async (t) => {
  for (const badCap of [0, -4, 2.5, Number.NaN]) {
    const layout = pinLayout(t);
    const issueNumber = 150;
    const worktree = join(layout.workspace, 'wt', String(issueNumber));
    mkdirSync(worktree, { recursive: true });
    let spawns = 0;
    const settings = {
      ...SETTINGS,
      limits: { ...SETTINGS.limits, implementerAttempts: badCap },
      roles: { ...SETTINGS.roles, reviewer: { mode: 'native' } },
    };
    const ctx = {
      ...layout,
      settings,
      forge: {
        findPullRequestForBranch: async () => ({ number: 1, headSha: OLD_HEAD }),
        getIssue: async () => ({ number: issueNumber, body: 'Review', labels: [] }),
        addComment: async () => {},
        addLabels: async () => {},
      },
      git: {
        ensureWorktree: async () => worktree,
        checkoutHead: async () => {},
      },
      spawn: () => { spawns += 1; throw new Error('must not spawn'); },
      native: { run: async () => ({ status: 'error', runId: 'rev', verdict: null, head: null, artifacts: [], evidence: [], usage: null }) },
    };
    await runReviewerPullRequest(ctx, issueNumber);
    assert.equal(spawns, 0);
    assert.equal(openInbox(layout.workspace).row(`block:review:${OLD_HEAD}`), undefined);
    assert.equal(openInbox(layout.workspace).row(`review:fail:${OLD_HEAD}:1`).body.status, 'error');
  }
});

function throwingGet(target, key) {
  Object.defineProperty(target, key, {
    configurable: true,
    enumerable: true,
    get() { throw new TypeError(`throwing ${key}`); },
  });
  return target;
}

function edgeFixer(t, issueNumber) {
  const layout = pinLayout(t);
  const worktree = join(layout.workspace, 'wt', String(issueNumber));
  mkdirSync(worktree, { recursive: true });
  const calls = { find: 0, list: 0, issue: 0, log: [], checkout: 0, push: 0, run: 0 };
  const settings = {
    ...SETTINGS,
    roles: {
      ...SETTINGS.roles,
      fixer: { mode: 'native' },
      reviewer: { mode: 'native' },
    },
  };
  const ctx = guardCtx(layout, {
    settings,
    forge: {
      findPullRequestForBranch: async () => { calls.find += 1; return { number: 1, headSha: OLD_HEAD }; },
      listCheckRuns: async () => {
        calls.list += 1;
        return [{ name: 'check', status: 'completed', conclusion: 'failure', runId: '55' }];
      },
      getIssue: async () => { calls.issue += 1; return { number: issueNumber, body: 'Test', labels: [] }; },
      getFailedCheckLog: async (runId) => { calls.log.push(runId); return 'AssertionError: red'; },
      addComment: async () => {},
      addLabels: async () => {},
    },
    git: {
      ensureWorktree: async () => worktree,
      checkoutHead: async () => { calls.checkout += 1; },
      pushBranch: async () => { calls.push += 1; },
    },
    native: {
      run: async () => {
        calls.run += 1;
        return roleResult({ runId: 'edge-run', head: NEW_HEAD });
      },
    },
  });
  return { layout, worktree, calls, ctx, issueNumber, settings };
}

test('collectFixerRows ignores inherited, throwing, sparse, Symbol, and null-prototype holes', { timeout: 2000 }, () => {
  const good = { id: 'fixer:run:7:1', kind: 'fixer_run', body: { issue: 7, head: 'abc' } };
  const nullRow = Object.create(null);
  nullRow.id = 'fixer:fail:7:2';
  nullRow.kind = 'fixer_fail';
  nullRow.body = Object.create(null);
  nullRow.body.issue = 7;
  nullRow.body.head = 'def';
  const inheritedKind = Object.create({ kind: 'fixer_run', id: 'inherited', body: { issue: 7, head: 'nope' } });
  inheritedKind.id = 'own-id';
  const inheritedBody = {
    id: 'fixer:run:7:9',
    kind: 'fixer_run',
    body: Object.create({ issue: 7, head: 'nope' }),
  };
  const throwing = { id: 'fixer:run:7:3', kind: 'fixer_run' };
  throwingGet(throwing, 'body');
  const throwingIssue = { id: 'fixer:run:7:4', kind: 'fixer_run', body: {} };
  throwingGet(throwingIssue.body, 'issue');
  throwingGet(throwingIssue.body, 'head');
  const sparse = [];
  sparse[1] = throwing;
  sparse[2] = inheritedKind;
  sparse[3] = inheritedBody;
  sparse[5] = Symbol('row');
  sparse[8] = nullRow;
  sparse[9] = good;
  sparse.length = 2 ** 32 - 1;

  assert.deepEqual(collectFixerRows(sparse, 7).map((row) => [row.id, row.kind, row.body.issue, row.body.head]), [
    ['fixer:fail:7:2', 'fixer_fail', 7, 'def'],
    ['fixer:run:7:1', 'fixer_run', 7, 'abc'],
  ]);
  assert.deepEqual(collectFixerRows(sparse, Symbol('7')), []);
  assert.deepEqual(collectFixerRows(sparse, Object.create(null)), []);
  assert.deepEqual(collectFixerRows(Symbol('rows'), 7), []);
  assert.deepEqual(collectFixerRows(Object.create(null), 7), []);
});

test('fixer skips inherited ctx fields and does not invoke their throwing getters', async (t) => {
  const edge = edgeFixer(t, 181);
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
  assert.equal(await runFixerForRedHead(inherited, 181, edge.worktree), 'skipped');
  assert.equal(inheritedReads, 0);
  assert.equal(edge.calls.find, 0);

  const nullCtx = Object.create(null);
  nullCtx.workspace = edge.layout.workspace;
  nullCtx.settings = edge.settings;
  nullCtx.forge = edge.ctx.forge;
  nullCtx.git = edge.ctx.git;
  nullCtx.spawn = edge.ctx.spawn;
  nullCtx.native = edge.ctx.native;
  assert.equal(await runFixerForRedHead(nullCtx, 181, edge.worktree), 'fixed');
  assert.equal(edge.calls.run, 1);
});

test('fixer does not throw on throwing ctx, forge, git, settings, or limit getters', async (t) => {
  const edge = edgeFixer(t, 182);
  for (const key of ['workspace', 'forge', 'git', 'settings', 'native', 'spawn']) {
    const hostile = { ...edge.ctx };
    throwingGet(hostile, key);
    assert.equal(await runFixerForRedHead(hostile, edge.issueNumber, edge.worktree), 'skipped');
  }
  const limits = { ...SETTINGS.limits };
  throwingGet(limits, 'cycleDeadlineMs');
  const settings = { ...edge.settings, limits };
  throwingGet(settings, 'limits');
  assert.equal(await runFixerForRedHead({ ...edge.ctx, settings }, edge.issueNumber, edge.worktree), 'skipped');
  assert.equal(edge.calls.find, 2);
  assert.equal(edge.calls.run, 0);

  const parentEnv = {};
  throwingGet(parentEnv, 'PATH');
  const withParent = { ...edge.ctx, parentEnv };
  assert.equal(edge.calls.find, 2);
  assert.equal(edge.calls.run, 0);
  throwingGet(withParent, 'parentEnv');
  assert.equal(await runFixerForRedHead(withParent, edge.issueNumber, edge.worktree), 'fixed');
  assert.equal(edge.calls.run, 1);
});

test('fixer rejects Symbol, null-prototype, and non-function inputs before side effects', async (t) => {
  const edge = edgeFixer(t, 183);
  for (const issueNumber of [Symbol('183'), Object.create(null)]) {
    assert.equal(await runFixerForRedHead(edge.ctx, issueNumber, edge.worktree), 'skipped');
  }
  for (const worktree of [Symbol('wt'), Object.create(null), `ok\0${edge.worktree}`]) {
    assert.equal(await runFixerForRedHead(edge.ctx, edge.issueNumber, worktree), 'skipped');
  }
  assert.equal(edge.calls.find, 0);

  for (const key of ['findPullRequestForBranch', 'listCheckRuns', 'getIssue', 'getFailedCheckLog']) {
    const forge = { ...edge.ctx.forge, [key]: 'nope' };
    if (key === 'getFailedCheckLog') {
      assert.equal(await runFixerForRedHead({ ...edge.ctx, forge }, edge.issueNumber, edge.worktree), 'fixed');
    } else {
      assert.equal(await runFixerForRedHead({ ...edge.ctx, forge }, edge.issueNumber, edge.worktree), 'skipped');
    }
    throwingGet(forge, key);
    if (key === 'getFailedCheckLog') {
      assert.equal(await runFixerForRedHead({ ...edge.ctx, forge }, edge.issueNumber, edge.worktree), 'fixed');
    } else {
      assert.equal(await runFixerForRedHead({ ...edge.ctx, forge }, edge.issueNumber, edge.worktree), 'skipped');
    }
  }
  const git = { ...edge.ctx.git, checkoutHead: null };
  assert.equal(await runFixerForRedHead({ ...edge.ctx, git }, edge.issueNumber, edge.worktree), 'skipped');
  throwingGet(git, 'checkoutHead');
  assert.equal(await runFixerForRedHead({ ...edge.ctx, git }, edge.issueNumber, edge.worktree), 'skipped');
  const pushGit = { ...edge.ctx.git };
  throwingGet(pushGit, 'pushBranch');
  const pushed = edge.calls.push;
  assert.equal(await runFixerForRedHead({ ...edge.ctx, git: pushGit }, edge.issueNumber, edge.worktree), 'fixed');
  assert.equal(edge.calls.push, pushed);
});

test('fixer ignores inherited, throwing, Symbol, and null-prototype pull request heads', async (t) => {
  const edge = edgeFixer(t, 184);
  const badResults = [
    null,
    Symbol('pr'),
    Object.create({ headSha: OLD_HEAD }),
    { headSha: Symbol('sha') },
    { headSha: Object.create(null) },
    { headSha: ` ${OLD_HEAD}\0` },
    throwingGet({ number: 1 }, 'headSha'),
  ];
  for (const result of badResults) {
    edge.ctx.forge.findPullRequestForBranch = async () => result;
    assert.equal(await runFixerForRedHead(edge.ctx, edge.issueNumber, edge.worktree), 'skipped');
  }
  assert.equal(edge.calls.list, 0);
  const ok = Object.create(null);
  ok.headSha = `  ${OLD_HEAD}  `;
  edge.ctx.forge.findPullRequestForBranch = async () => ok;
  edge.ctx.forge.listCheckRuns = async () => { edge.calls.list += 1; return []; };
  assert.equal(await runFixerForRedHead(edge.ctx, edge.issueNumber, edge.worktree), 'skipped');
  assert.equal(edge.calls.list, 1);
});

test('fixer walks only own check indexes and ignores inherited, throwing, Symbol, and null-prototype fields', { timeout: 2000 }, async (t) => {
  const edge = edgeFixer(t, 185);
  const inherited = Object.create({ name: 'check', status: 'completed', conclusion: 'failure', runId: 'inherited' });
  const throwing = {};
  throwingGet(throwing, 'name');
  throwingGet(throwing, 'conclusion');
  const symbolCheck = {
    name: Symbol('check'),
    status: Symbol('completed'),
    conclusion: Symbol('failure'),
    runId: Symbol('id'),
  };
  const nullValues = {
    name: Object.create(null),
    status: Object.create(null),
    conclusion: Object.create(null),
    runId: Object.create(null),
  };
  edge.ctx.forge.listCheckRuns = async () => {
    edge.calls.list += 1;
    return [null, inherited, throwing, symbolCheck, nullValues, Object.create(null), Symbol('check')];
  };
  assert.equal(await runFixerForRedHead(edge.ctx, edge.issueNumber, edge.worktree), 'skipped');
  assert.equal(edge.calls.run, 0);
  assert.deepEqual(edge.calls.log, []);
  edge.ctx.forge.listCheckRuns = async () => [{ name: 'check', status: 'completed', conclusion: 'failure', runId: 'bad\0id' }];
  assert.equal(await runFixerForRedHead(edge.ctx, edge.issueNumber, edge.worktree), 'fixed');
  assert.deepEqual(edge.calls.log, []);

  const sparse = [];
  sparse[4] = { name: 'check', status: 'completed', conclusion: 'failure', runId: '55' };
  const nullProto = Object.create(null);
  nullProto.name = 'check';
  nullProto.status = 'completed';
  nullProto.conclusion = 'timed_out';
  nullProto.runId = 'np-1';
  sparse[8] = nullProto;
  sparse.length = 2 ** 32 - 1;
  edge.ctx.forge.listCheckRuns = async () => sparse;
  assert.equal(await runFixerForRedHead(edge.ctx, edge.issueNumber, edge.worktree), 'fixed');
  assert.equal(edge.calls.run, 2);
  assert.deepEqual(edge.calls.log, ['55', 'np-1']);
});

test('fixer falls back on unreadable acceptanceRounds and skips hostile timeout or maxTurns', async (t) => {
  const edge = edgeFixer(t, 186);
  const limits = Object.create({ acceptanceRounds: 1, cycleDeadlineMs: 50, maxTurns: 1 });
  for (const [key, value] of Object.entries(SETTINGS.limits)) {
    if (key !== 'acceptanceRounds') limits[key] = value;
  }
  edge.ctx.settings = { ...edge.settings, limits };
  edge.ctx.native = {
    run: async () => {
      edge.calls.run += 1;
      return roleResult({ status: 'error', head: null, runId: 'cap-fallback' });
    },
  };
  assert.equal(await runFixerForRedHead(edge.ctx, edge.issueNumber, edge.worktree), 'failed');
  assert.equal(openInbox(edge.layout.workspace).row(`block:fixer:${edge.issueNumber}`), undefined);

  const throwingRounds = { ...SETTINGS.limits };
  throwingGet(throwingRounds, 'acceptanceRounds');
  edge.ctx.settings = { ...edge.settings, limits: throwingRounds };
  assert.equal(await runFixerForRedHead(edge.ctx, edge.issueNumber, edge.worktree), 'failed');
  assert.equal(openInbox(edge.layout.workspace).row(`block:fixer:${edge.issueNumber}`), undefined);

  edge.ctx.native = { run: async () => { edge.calls.run += 1; return roleResult(); } };
  const before = edge.calls.checkout;
  for (const cycleDeadlineMs of [Symbol('ms'), Object.create(null), Number.NaN, 0, Number.POSITIVE_INFINITY]) {
    edge.ctx.settings = { ...edge.settings, limits: { ...SETTINGS.limits, cycleDeadlineMs } };
    assert.equal(await runFixerForRedHead(edge.ctx, edge.issueNumber, edge.worktree), 'skipped');
  }
  const hostileLimits = { ...SETTINGS.limits };
  throwingGet(hostileLimits, 'maxTurns');
  edge.ctx.settings = { ...edge.settings, limits: hostileLimits };
  assert.equal(await runFixerForRedHead(edge.ctx, edge.issueNumber, edge.worktree), 'skipped');
  const inheritedLimits = Object.create({ maxTurns: 4, cycleDeadlineMs: 1000 });
  Object.assign(inheritedLimits, { ...SETTINGS.limits, maxTurns: undefined });
  delete inheritedLimits.maxTurns;
  edge.ctx.settings = { ...edge.settings, limits: inheritedLimits };
  assert.equal(await runFixerForRedHead(edge.ctx, edge.issueNumber, edge.worktree), 'skipped');
  assert.equal(edge.calls.checkout, before);
});

test('fixer treats inherited, throwing, Symbol, and null-prototype adapter results as data, not crashes', async (t) => {
  const edge = edgeFixer(t, 187);
  edge.ctx.settings = {
    ...edge.settings,
    limits: { ...edge.settings.limits, acceptanceRounds: 10 },
  };
  edge.ctx.native = {
    run: async () => Object.create({ status: 'ok', head: NEW_HEAD, runId: 'inherited-run', usage: { input: 9, output: 9, parseOk: true } }),
  };
  assert.equal(await runFixerForRedHead(edge.ctx, edge.issueNumber, edge.worktree), 'failed');
  assert.equal(edge.calls.push, 0);
  assert.equal(openInbox(edge.layout.workspace).row(`fixer:fail:${edge.issueNumber}:1`).body.status, 'error');

  const throwing = { status: 'ok', runId: 'throw-head' };
  throwingGet(throwing, 'head');
  throwingGet(throwing, 'usage');
  edge.ctx.native = { run: async () => throwing };
  assert.equal(await runFixerForRedHead(edge.ctx, edge.issueNumber, edge.worktree), 'fixed');
  const thrownRow = openInbox(edge.layout.workspace).row(`fixer:run:${edge.issueNumber}:2`);
  assert.equal(thrownRow.body.head, null);
  assert.equal(thrownRow.body.usage, null);
  assert.equal(edge.calls.push, 0);

  edge.ctx.native = { run: async () => Symbol('result') };
  assert.equal(await runFixerForRedHead(edge.ctx, edge.issueNumber, edge.worktree), 'failed');

  const ok = Object.create(null);
  ok.status = 'ok';
  ok.head = `  ${NEW_HEAD}  `;
  ok.runId = 'null-run';
  ok.usage = Object.create(null);
  ok.usage.input = 1;
  ok.usage.output = 2;
  ok.usage.parseOk = true;
  edge.ctx.native = { run: async () => ok };
  assert.equal(await runFixerForRedHead(edge.ctx, edge.issueNumber, edge.worktree), 'fixed');
  const row = openInbox(edge.layout.workspace).row(`fixer:run:${edge.issueNumber}:4`);
  assert.equal(row.body.head, NEW_HEAD);
  assert.equal(row.body.runId, 'null-run');
  assert.equal(row.body.usage.input, 1);
  assert.equal(edge.calls.push, 1);
});
