import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { runLaneCycle } from '../../runtime/lanes.ts';
import { defaultProjectConfig } from '../../runtime/project-config.ts';
import { emptyState } from '../../runtime/registry.ts';

function fakeSpawn(script) {
  const calls = [];
  const spawn = (command, args, options = {}) => {
    calls.push({ command, args, options });
    const answer = script(calls.at(-1));
    const handle = {
      stdout: { on(event, fn) { if (event === 'data') handle.onOut = fn; } },
      stderr: { on(event, fn) { if (event === 'data') handle.onErr = fn; } },
      on(event, fn) { if (event === 'close') handle.onClose = fn; },
      kill() {},
    };
    queueMicrotask(() => {
      if (answer.stderr) handle.onErr?.(Buffer.from(answer.stderr));
      if (answer.stdout) handle.onOut?.(Buffer.from(answer.stdout));
      handle.onClose?.(answer.code ?? 0, null);
    });
    return handle;
  };
  spawn.calls = calls;
  return spawn;
}

function roleOutcome(overrides = {}) {
  return {
    runId: 'r-review',
    status: 'ok',
    verdict: 'pass',
    head: null,
    artifacts: [],
    evidence: [],
    usage: { input: 1, output: 1, parseOk: true },
    ...overrides,
  };
}

function makeConfig() {
  const config = defaultProjectConfig();
  config.checkCommand = 'node -e "process.exit(0)"';
  config.lanes = 1;
  config.maxFixRounds = 3;
  config.requiredChecks = ['ci'];
  for (const name of ['implementer', 'reviewer', 'fixer', 'splitter']) {
    config.roles[name] = { harness: 'command', model: 'fake-model', command: 'fake-harness', effort: 'low' };
  }
  return config;
}

function setupReviewScenario(t, onHarness) {
  const root = mkdtempSync(join(tmpdir(), 'rt-review-evidence-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const state = emptyState(1);
  const config = makeConfig();
  const issue = {
    number: 985,
    title: 'Review evidence check',
    body: 'Verify reviewer evidence.',
    labels: ['rt:go', 'rt:wip'],
    state: 'open',
    createdAt: '2026-12-10T00:00:00.000Z',
  };
  const pr = {
    number: 990,
    branch: 'rt/985',
    headSha: 'sha-head-1',
    merged: false,
    body: 'Closes #985\n',
    mergeable: 'MERGEABLE',
    mergeStateStatus: 'CLEAN',
  };
  const comments = [];

  state.lanes[0] = {
    ...state.lanes[0],
    issue: 985,
    title: issue.title,
    stage: 'review',
    fixRound: 0,
    failedRounds: 0,
    startedAt: '2026-12-10T00:00:00.000Z',
    pr: 990,
    head: 'sha-head-1',
    reviewedHead: null,
  };

  const forge = {
    async listIssues() { return [issue]; },
    async addLabels(_n, labels) { for (const l of labels) if (!issue.labels.includes(l)) issue.labels.push(l); },
    async removeLabels(_n, labels) { issue.labels = issue.labels.filter((l) => !labels.includes(l)); },
    async comment(_n, body) { comments.push(body); },
    async listComments() { return []; },
    async closeIssue() {},
    async findPull(branch) { return branch === 'rt/985' ? pr : null; },
    async openPull() { throw new Error('unexpected openPull'); },
    async checks() { return [{ name: 'ci', status: 'completed', conclusion: 'success', runId: 'ci-1' }]; },
    async failedLog() { return ''; },
    async merge(num) {
      assert.equal(num, 990);
      pr.merged = true;
      issue.state = 'closed';
    },
    async defaultBranch() { return 'main'; },
    async defaultHead() { return 'sha-main'; },
    async createIssue() { throw new Error('unexpected createIssue'); },
    async diff() { return 'diff --git a/runtime/lanes.ts b/runtime/lanes.ts\n@@ -1,0 +1,1 @@\n+ok\n'; },
  };

  let headSeq = 1;
  const git = {
    async ensureWorktree() { return root; },
    async head() { return pr.headSha; },
    async ahead() { return true; },
    async changedFiles() { return ['runtime/lanes.ts']; },
    async commitAll() {
      headSeq += 1;
      pr.headSha = `sha-head-${headSeq}`;
      return pr.headSha;
    },
    async diff() { return 'diff --git a/runtime/lanes.ts b/runtime/lanes.ts\n@@ -1,0 +1,1 @@\n+ok\n'; },
    async pushLane() {},
    async updateFromDefault() { return { status: 'clean', head: pr.headSha }; },
  };

  const roleCalls = [];
  const spawn = fakeSpawn((call) => {
    if (call.command !== 'fake-harness') return { code: 0, stdout: '' };
    const env = call.options.env ?? {};
    const entry = { role: env.SOLOSTEWARD_ROLE, prompt: env.SOLOSTEWARD_PROMPT ?? '', head: pr.headSha };
    roleCalls.push(entry);
    const reply = onHarness(entry, roleCalls);
    return { code: 0, stdout: JSON.stringify(reply) };
  });

  return { state, config, issue, pr, comments, roleCalls, forge, git, spawn };
}

test('reject with evidence goes to fix as before', async (t) => {
  const ctx = setupReviewScenario(t, (entry, calls) => {
    if (entry.role === 'reviewer') {
      const reviewCount = calls.filter((c) => c.role === 'reviewer').length;
      if (reviewCount === 1) {
        return roleOutcome({ runId: 'rev-1', verdict: 'reject', evidence: ['runtime/lanes.ts:10 missing guard'] });
      }
      return roleOutcome({ runId: 'rev-2', verdict: 'pass', evidence: ['runtime/lanes.ts:10 guard added'] });
    }
    return roleOutcome({ runId: 'fix-1', verdict: null });
  });

  await runLaneCycle({
    config: ctx.config,
    forge: ctx.forge,
    git: ctx.git,
    spawn: ctx.spawn,
    state: ctx.state,
    save: async () => {},
  });

  assert.deepEqual(ctx.roleCalls.map((c) => c.role), ['reviewer', 'fixer', 'reviewer']);
  assert.match(ctx.roleCalls[1].prompt, /runtime\/lanes\.ts:10 missing guard/);
  assert.equal(ctx.pr.merged, true);
  assert.equal(ctx.issue.labels.includes('rt:blocked'), false);
});

test('reject with empty array retries once on the same head and passes if retry passes', async (t) => {
  const ctx = setupReviewScenario(t, (_entry, calls) => {
    if (calls.length === 1) return roleOutcome({ runId: 'rev-1', verdict: 'reject', evidence: [] });
    return roleOutcome({ runId: 'rev-2', verdict: 'pass', evidence: ['runtime/lanes.ts:1 checked'] });
  });

  await runLaneCycle({
    config: ctx.config,
    forge: ctx.forge,
    git: ctx.git,
    spawn: ctx.spawn,
    state: ctx.state,
    save: async () => {},
  });

  assert.deepEqual(ctx.roleCalls.map((c) => c.role), ['reviewer', 'reviewer']);
  assert.equal(ctx.roleCalls[0].head, ctx.roleCalls[1].head);
  assert.equal(ctx.state.lanes[0].fixRound, 0);
  assert.equal(ctx.pr.merged, true);
  assert.equal(ctx.issue.labels.includes('rt:blocked'), false);
});

test('reject with whitespace-only evidence retries once on the same head', async (t) => {
  const ctx = setupReviewScenario(t, (_entry, calls) => {
    if (calls.length === 1) return roleOutcome({ runId: 'rev-1', verdict: 'reject', evidence: ['  '] });
    return roleOutcome({ runId: 'rev-2', verdict: 'pass', evidence: ['runtime/lanes.ts:1 checked'] });
  });

  await runLaneCycle({
    config: ctx.config,
    forge: ctx.forge,
    git: ctx.git,
    spawn: ctx.spawn,
    state: ctx.state,
    save: async () => {},
  });

  assert.deepEqual(ctx.roleCalls.map((c) => c.role), ['reviewer', 'reviewer']);
  assert.equal(ctx.roleCalls[0].head, ctx.roleCalls[1].head);
  assert.equal(ctx.state.lanes[0].fixRound, 0);
  assert.equal(ctx.pr.merged, true);
});

test('a second empty reject blocks the lane and fix-round count stays 0', async (t) => {
  const ctx = setupReviewScenario(t, (_entry, calls) => {
    if (calls.length === 1) return roleOutcome({ runId: 'rev-1', verdict: 'reject', evidence: [] });
    return roleOutcome({ runId: 'rev-2', verdict: 'reject', evidence: ['  '] });
  });

  await runLaneCycle({
    config: ctx.config,
    forge: ctx.forge,
    git: ctx.git,
    spawn: ctx.spawn,
    state: ctx.state,
    save: async () => {},
  });

  assert.deepEqual(ctx.roleCalls.map((c) => c.role), ['reviewer', 'reviewer']);
  assert.equal(ctx.state.lanes[0].fixRound, 0);
  assert.equal(ctx.state.lanes[0].lastLog, 'reviewer rejected without evidence');
  assert.equal(ctx.issue.labels.includes('ss:blocked'), true);
  assert.equal(ctx.comments.length, 1);
  assert.match(ctx.comments[0], /reviewer rejected without evidence/);
  assert.equal(ctx.pr.merged, false);
});

test('pass with evidence merges as before', async (t) => {
  const ctx = setupReviewScenario(t, () => roleOutcome({ runId: 'rev-1', verdict: 'pass', evidence: ['runtime/lanes.ts:1 checked'] }));

  await runLaneCycle({
    config: ctx.config,
    forge: ctx.forge,
    git: ctx.git,
    spawn: ctx.spawn,
    state: ctx.state,
    save: async () => {},
  });

  assert.deepEqual(ctx.roleCalls.map((c) => c.role), ['reviewer']);
  assert.equal(ctx.state.lanes[0].fixRound, 0);
  assert.equal(ctx.pr.merged, true);
  assert.equal(ctx.issue.labels.includes('rt:blocked'), false);
});

test('pass with no evidence retries once on the same head and merges if retry provides evidence', async (t) => {
  const ctx = setupReviewScenario(t, (_entry, calls) => {
    if (calls.length === 1) return roleOutcome({ runId: 'rev-1', verdict: 'pass', evidence: [] });
    return roleOutcome({ runId: 'rev-2', verdict: 'pass', evidence: ['runtime/lanes.ts:1 verified'] });
  });

  await runLaneCycle({
    config: ctx.config,
    forge: ctx.forge,
    git: ctx.git,
    spawn: ctx.spawn,
    state: ctx.state,
    save: async () => {},
  });

  assert.deepEqual(ctx.roleCalls.map((c) => c.role), ['reviewer', 'reviewer']);
  assert.equal(ctx.roleCalls[0].head, ctx.roleCalls[1].head);
  assert.equal(ctx.state.lanes[0].fixRound, 0);
  assert.equal(ctx.pr.merged, true);
  assert.equal(ctx.issue.labels.includes('rt:blocked'), false);
});

test('a second pass without evidence blocks the lane with reviewer passed without evidence', async (t) => {
  const ctx = setupReviewScenario(t, (_entry, calls) => {
    if (calls.length === 1) return roleOutcome({ runId: 'rev-1', verdict: 'pass', evidence: [] });
    return roleOutcome({ runId: 'rev-2', verdict: 'pass', evidence: ['   '] });
  });

  await runLaneCycle({
    config: ctx.config,
    forge: ctx.forge,
    git: ctx.git,
    spawn: ctx.spawn,
    state: ctx.state,
    save: async () => {},
  });

  assert.deepEqual(ctx.roleCalls.map((c) => c.role), ['reviewer', 'reviewer']);
  assert.equal(ctx.state.lanes[0].fixRound, 0);
  assert.equal(ctx.state.lanes[0].lastLog, 'reviewer passed without evidence');
  assert.equal(ctx.issue.labels.includes('ss:blocked'), true);
  assert.equal(ctx.comments.length, 1);
  assert.match(ctx.comments[0], /reviewer passed without evidence/);
  assert.equal(ctx.pr.merged, false);
});

test('reviewer prompt includes Facts block before diff without implementer/fixer output', async (t) => {
  const ctx = setupReviewScenario(t, (entry) => {
    if (entry.role === 'implementer') {
      return roleOutcome({ runId: 'impl-1', verdict: null, head: 'sha-head-1', evidence: ['IMPLEMENTER_TRANSCRIPT_SECRET'] });
    }
    return roleOutcome({ runId: 'rev-1', verdict: 'pass', evidence: ['runtime/lanes.ts:1 checked'] });
  });
  ctx.state.lanes[0] = {
    ...ctx.state.lanes[0],
    stage: 'local-check',
    pr: null,
    lastFailure: {
      stage: 'fix',
      kind: 'error',
      excerpt: 'FIXER_SECRET_EXCERPT',
      head: 'sha-old',
      at: '2026-12-10T00:00:00.000Z',
    },
  };
  let prOpened = false;
  ctx.forge.findPull = async (branch) => (prOpened && branch === 'ss/985' ? ctx.pr : null);
  ctx.forge.openPull = async () => {
    prOpened = true;
    return { number: ctx.pr.number };
  };
  ctx.forge.checks = async () => [
    { name: 'ci', status: 'completed', conclusion: 'success', runId: 'ci-1' },
    { name: 'lint', status: 'completed', conclusion: 'success', runId: 'ci-2' },
  ];
  ctx.config.requiredChecks = ['ci', 'lint'];

  await runLaneCycle({
    config: ctx.config,
    forge: ctx.forge,
    git: ctx.git,
    spawn: ctx.spawn,
    state: ctx.state,
    save: async () => {},
  });

  const reviewerCall = ctx.roleCalls.find((c) => c.role === 'reviewer');
  assert.ok(reviewerCall);
  const prompt = reviewerCall.prompt;
  const factsIdx = prompt.indexOf('Facts:\n');
  const diffIdx = prompt.indexOf('diff --git ');
  assert.ok(factsIdx >= 0, 'prompt should include Facts block');
  assert.ok(diffIdx > factsIdx, 'Facts block should appear before diff');
  const factsBlock = prompt.slice(factsIdx, diffIdx);
  assert.ok(factsBlock.length <= 1500, `Facts block length ${factsBlock.length} exceeds 1500`);
  assert.match(factsBlock, /Local check:.*exit 0/);
  assert.match(factsBlock, /Required checks:.*ci: success.*lint: success/);
  assert.match(factsBlock, /Diff stat:/);
  assert.match(factsBlock, /1 file changed, 1 insertions\(\+\), 0 deletions\(-\)/);
  assert.doesNotMatch(factsBlock, /Unlisted non-test files/);
  assert.match(prompt, /For every acceptance bullet in the issue, give one evidence line/);
  assert.doesNotMatch(prompt, /FIXER_SECRET_EXCERPT/);
  assert.doesNotMatch(prompt, /IMPLEMENTER_TRANSCRIPT_SECRET/);
});

test('Facts block names unlisted non-test files when issue lists Files and omits test files', async (t) => {
  const ctx = setupReviewScenario(t, () => roleOutcome({ runId: 'rev-1', verdict: 'pass', evidence: ['runtime/lanes.ts:1 checked'] }));
  ctx.issue.body = 'Do the thing.\n\nFiles: runtime/lanes.ts\n';
  ctx.git.changedFiles = async () => ['runtime/lanes.ts', 'runtime/registry.ts', 'test/pipeline/review-evidence.test.mjs'];

  await runLaneCycle({
    config: ctx.config,
    forge: ctx.forge,
    git: ctx.git,
    spawn: ctx.spawn,
    state: ctx.state,
    save: async () => {},
  });

  const reviewerCall = ctx.roleCalls.find((c) => c.role === 'reviewer');
  assert.ok(reviewerCall);
  const prompt = reviewerCall.prompt;
  const factsIdx = prompt.indexOf('Facts:\n');
  const diffIdx = prompt.indexOf('diff --git ');
  const factsBlock = prompt.slice(factsIdx, diffIdx);
  assert.match(factsBlock, /Unlisted non-test files: runtime\/registry\.ts/);
  assert.doesNotMatch(factsBlock, /review-evidence\.test\.mjs/);
});

test('block verdict is unchanged', async (t) => {
  const ctx = setupReviewScenario(t, () => roleOutcome({ runId: 'rev-1', verdict: 'block', evidence: [] }));

  await runLaneCycle({
    config: ctx.config,
    forge: ctx.forge,
    git: ctx.git,
    spawn: ctx.spawn,
    state: ctx.state,
    save: async () => {},
  });

  assert.deepEqual(ctx.roleCalls.map((c) => c.role), ['reviewer']);
  assert.equal(ctx.state.lanes[0].fixRound, 0);
  assert.equal(ctx.state.lanes[0].lastLog, 'reviewer blocked');
  assert.equal(ctx.issue.labels.includes('ss:blocked'), true);
  assert.equal(ctx.comments.length, 1);
  assert.match(ctx.comments[0], /reviewer blocked/);
  assert.equal(ctx.pr.merged, false);
});
