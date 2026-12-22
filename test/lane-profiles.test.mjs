import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { runLaneCycle } from '../runtime/lanes.ts';
import { block, claimFree, release } from '../runtime/lanes/claim.ts';
import { defaultProjectConfig } from '../runtime/project-config.ts';
import { emptyState } from '../runtime/registry.ts';
import { resolveProfileRole, selectLaneProfile } from '../runtime/routing.ts';

function makeSpawn() {
  return () => {
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.kill = () => {};
    queueMicrotask(() => child.emit('close', 0, null));
    return child;
  };
}

function makeProfiledConfig() {
  const config = defaultProjectConfig();
  config.checkCommand = 'true';
  config.lanes = 1;
  config.requiredChecks = ['ci'];
  config.maxFixRounds = 4;
  for (const name of ['implementer', 'reviewer', 'fixer', 'splitter']) {
    config.roles[name] = {
      harness: 'command',
      model: 'base-model',
      command: 'base-cmd {worktree}',
      effort: 'low',
    };
  }
  config.profiles = {
    standard: {
      roles: {
        implementer: { model: 'std-impl-model', effort: 'medium', command: 'std-cmd {worktree}' },
        fixer: { model: 'std-fix-model', effort: 'medium', command: 'std-fix-cmd {worktree}' },
      },
    },
    deep: {
      roles: {
        implementer: { model: 'deep-impl-model', effort: 'high', command: 'deep-swarm-cmd {worktree}' },
        fixer: { model: 'deep-fix-model', effort: 'high', command: 'deep-fix-swarm-cmd {worktree}' },
      },
    },
  };
  return config;
}

function makeSingleIssueHarnessEnv(issue, onRun) {
  const pulls = new Map();
  let nextSha = 1;
  let head = 'base-sha';
  let ahead = false;
  let checkConclusion = 'success';

  const forge = {
    async listIssues() { return [issue]; },
    async addLabels(_n, labels) {
      for (const l of labels) if (!issue.labels.includes(l)) issue.labels.push(l);
    },
    async removeLabels(_n, labels) {
      issue.labels = issue.labels.filter((l) => !labels.includes(l));
    },
    async comment() {},
    async listComments() { return []; },
    async closeIssue() { issue.state = 'closed'; },
    async findPull(branch) { return pulls.get(branch) ?? null; },
    async openPull({ branch, title, body }) {
      const pr = {
        number: 601,
        branch,
        headSha: head,
        merged: false,
        body,
        title,
        mergeable: 'MERGEABLE',
        mergeStateStatus: 'CLEAN',
      };
      pulls.set(branch, pr);
      return { number: pr.number };
    },
    async checks() {
      return [{ name: 'ci', status: 'completed', conclusion: checkConclusion, runId: `run-${head}` }];
    },
    async failedLog() { return checkConclusion === 'failure' ? 'ci test failed\n' : ''; },
    async merge(num) {
      for (const pr of pulls.values()) if (pr.number === num) pr.merged = true;
    },
    async defaultBranch() { return 'main'; },
    async defaultHead() { return 'base-sha'; },
    async createIssue() { return { number: 999 }; },
    async diff() { return 'diff --git a/runtime/a.ts b/runtime/a.ts\n+ok\n'; },
  };

  const git = {
    async ensureWorktree(num) { return `/tmp/wt-${num}`; },
    async head() { return head; },
    async ahead() { return ahead; },
    async changedFiles() { return ['runtime/a.ts']; },
    async commitAll() {
      ahead = true;
      head = `sha-${nextSha++}`;
      const pr = pulls.get(`ss/${issue.number}`);
      if (pr) pr.headSha = head;
      return head;
    },
    async diff() { return 'diff --git a/runtime/a.ts b/runtime/a.ts\n+ok\n'; },
    async pushLane() {},
    async updateFromDefault() { return { status: 'clean', head }; },
    async status() { return { dirty: [], stat: '' }; },
  };

  const createHarness = ({ role: roleConfig }) => ({
    name: roleConfig.harness || 'command',
    supportsJsonSchema: false,
    async run(request) {
      const res = onRun({ roleConfig, request });
      if (res?.setCheckConclusion) checkConclusion = res.setCheckConclusion;
      return {
        result: res.result,
        retryable: false,
        tokens: { input: 10, output: 5, thinking: 0, cacheRead: 0, total: 15 },
      };
    },
  });

  return {
    forge,
    git,
    createHarness,
    setCheckConclusion(value) { checkConclusion = value; },
  };
}

test('selectLaneProfile routes normal ss:go to standard and ss:complex or >=2 failedRounds to deep', () => {
  assert.equal(selectLaneProfile({ labels: ['ss:go'], failedRounds: 0 }), 'standard');
  assert.equal(selectLaneProfile({ labels: ['ss:go'], failedRounds: 1 }), 'standard');
  assert.equal(selectLaneProfile({ labels: ['ss:go', 'ss:complex'], failedRounds: 0 }), 'deep');
  assert.equal(selectLaneProfile({ labels: ['rt:go', 'rt:complex'], failedRounds: 0 }), 'deep');
  assert.equal(selectLaneProfile({ labels: ['ss:go'], failedRounds: 2 }), 'deep');
  assert.equal(selectLaneProfile({ labels: ['ss:go'], failedRounds: 0, currentProfile: 'deep' }), 'deep');
});

test('resolveProfileRole merges profile role overrides and preserves reviewer isolation', () => {
  const config = makeProfiledConfig();
  config.profiles.deep.model = 'shorthand-deep-model';
  config.profiles.deep.effort = 'max';

  const stdImpl = resolveProfileRole(config, 'implementer', 'standard');
  assert.equal(stdImpl.model, 'std-impl-model');
  assert.equal(stdImpl.effort, 'medium');
  assert.equal(stdImpl.command, 'std-cmd {worktree}');

  const deepImpl = resolveProfileRole(config, 'implementer', 'deep');
  assert.equal(deepImpl.model, 'deep-impl-model');
  assert.equal(deepImpl.effort, 'high');
  assert.equal(deepImpl.command, 'deep-swarm-cmd {worktree}');

  // Reviewer is not affected by profile-level shorthand when roles.reviewer is omitted
  const deepRev = resolveProfileRole(config, 'reviewer', 'deep');
  assert.equal(deepRev.model, 'base-model');
  assert.equal(deepRev.effort, 'low');
  assert.equal(deepRev.command, 'base-cmd {worktree}');
});

test('claimFree sets lane.profile from labels and release/block clear it', async () => {
  const state = emptyState(2);
  const issues = [
    { number: 10, title: 'Normal', body: '', labels: ['ss:go'], state: 'open' },
    { number: 11, title: 'Complex', body: '', labels: ['ss:go', 'ss:complex'], state: 'open' },
  ];
  const forge = {
    async addLabels() {},
    async removeLabels() {},
    async comment() {},
  };
  await claimFree(forge, state, issues, '2026-01-01T00:00:00.000Z', () => {});
  assert.equal(state.lanes[0].issue, 10);
  assert.equal(state.lanes[0].profile, 'standard');
  assert.equal(state.lanes[1].issue, 11);
  assert.equal(state.lanes[1].profile, 'deep');

  await release(forge, state.lanes[0]);
  assert.equal(state.lanes[0].profile, undefined);

  await block(forge, state.lanes[1], 'blocked');
  assert.equal(state.lanes[1].profile, undefined);
});

test('runLaneCycle routes normal ss:go to standard and ss:complex to deep while preserving blind review', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'ss-profile-label-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  // 1. Normal ss:go issue -> standard profile
  const stdCalls = [];
  const stdIssue = { number: 201, title: 'Standard task', body: 'Files: runtime/a.ts\n', labels: ['ss:go'], state: 'open' };
  const stdEnv = makeSingleIssueHarnessEnv(stdIssue, ({ roleConfig, request }) => {
    stdCalls.push({ role: request.role, model: request.model, effort: request.effort, command: roleConfig.command });
    return {
      result: {
        runId: request.role === 'reviewer' ? 'rev-std-1' : 'impl-std-1',
        status: 'ok',
        verdict: 'pass',
        head: null,
        artifacts: [],
        evidence: ['runtime/a.ts:1 ok'],
        usage: { input: 10, output: 5, parseOk: true },
      },
    };
  });
  const stdState = emptyState(1);
  await runLaneCycle({
    config: makeProfiledConfig(),
    forge: stdEnv.forge,
    git: stdEnv.git,
    spawn: makeSpawn(),
    state: stdState,
    save: async () => {},
    createHarness: stdEnv.createHarness,
  });
  assert.equal(stdState.lanes[0].issue, null);
  assert.equal(stdState.lanes[0].profile, undefined);
  assert.equal((await stdEnv.forge.findPull('ss/201')).merged, true);
  assert.deepEqual(stdCalls[0], {
    role: 'implementer',
    model: 'std-impl-model',
    effort: 'medium',
    command: 'std-cmd {worktree}',
  });
  assert.equal(stdCalls[1].role, 'reviewer');
  assert.equal(stdCalls[1].model, 'base-model');

  // 2. ss:complex issue -> deep profile
  const deepCalls = [];
  const complexIssue = {
    number: 202,
    title: 'Complex task',
    body: 'Files: runtime/a.ts\n',
    labels: ['ss:go', 'ss:complex'],
    state: 'open',
  };
  const deepEnv = makeSingleIssueHarnessEnv(complexIssue, ({ roleConfig, request }) => {
    deepCalls.push({ role: request.role, model: request.model, effort: request.effort, command: roleConfig.command });
    return {
      result: {
        runId: request.role === 'reviewer' ? 'rev-deep-1' : 'impl-deep-1',
        status: 'ok',
        verdict: 'pass',
        head: null,
        artifacts: [],
        evidence: ['runtime/a.ts:1 ok'],
        usage: { input: 10, output: 5, parseOk: true },
      },
    };
  });
  const deepState = emptyState(1);
  await runLaneCycle({
    config: makeProfiledConfig(),
    forge: deepEnv.forge,
    git: deepEnv.git,
    spawn: makeSpawn(),
    state: deepState,
    save: async () => {},
    createHarness: deepEnv.createHarness,
  });
  assert.equal(deepState.lanes[0].issue, null);
  assert.equal(deepState.lanes[0].profile, undefined);
  assert.equal((await deepEnv.forge.findPull('ss/202')).merged, true);
  assert.deepEqual(deepCalls[0], {
    role: 'implementer',
    model: 'deep-impl-model',
    effort: 'high',
    command: 'deep-swarm-cmd {worktree}',
  });
  assert.equal(deepCalls[1].role, 'reviewer');
  assert.equal(deepCalls[1].model, 'base-model');
});

test('runLaneCycle escalates fixer to deep profile after 2 failed fix rounds', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'ss-profile-escalate-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const issue = { number: 301, title: 'Flaky task', body: 'Files: runtime/a.ts\n', labels: ['ss:go'], state: 'open' };
  const calls = [];
  let fixAttempt = 0;

  const env = makeSingleIssueHarnessEnv(issue, ({ roleConfig, request }) => {
    calls.push({ role: request.role, model: request.model, effort: request.effort, command: roleConfig.command });
    if (request.role === 'implementer') {
      return {
        setCheckConclusion: 'failure',
        result: {
          runId: 'impl-301',
          status: 'ok',
          verdict: 'pass',
          head: null,
          artifacts: [],
          evidence: ['runtime/a.ts:1 implemented'],
          usage: { input: 10, output: 5, parseOk: true },
        },
      };
    }
    if (request.role === 'fixer') {
      fixAttempt += 1;
      // First 2 fixer attempts still leave CI red (distinct logs so same-failure guard does not trigger),
      // 3rd fixer attempt (failedRounds === 2) runs on deep profile and turns CI green.
      return {
        setCheckConclusion: fixAttempt >= 3 ? 'success' : 'failure',
        result: {
          runId: `fix-301-${fixAttempt}`,
          status: 'ok',
          verdict: 'pass',
          head: null,
          artifacts: [],
          evidence: [`fix attempt ${fixAttempt}`],
          usage: { input: 10, output: 5, parseOk: true },
        },
      };
    }
    return {
      result: {
        runId: 'rev-301',
        status: 'ok',
        verdict: 'pass',
        head: null,
        artifacts: [],
        evidence: ['runtime/a.ts:1 verified'],
        usage: { input: 10, output: 5, parseOk: true },
      },
    };
  });

  // Return a different failure log per fixAttempt so repeated-signature guard allows 3 fix rounds
  const failMessages = ['alpha missing symbol\n', 'beta syntax error\n', 'gamma type mismatch\n'];
  let logSeq = 0;
  env.forge.failedLog = async () => failMessages[logSeq++ % failMessages.length];

  const state = emptyState(1);
  await runLaneCycle({
    config: makeProfiledConfig(),
    forge: env.forge,
    git: env.git,
    spawn: makeSpawn(),
    state,
    save: async () => {},
    createHarness: env.createHarness,
  });

  assert.equal(state.lanes[0].issue, null);
  assert.equal(state.lanes[0].profile, undefined);
  assert.equal((await env.forge.findPull('ss/301')).merged, true);
  const fixCalls = calls.filter((c) => c.role === 'fixer');
  assert.equal(fixCalls.length, 3);
  assert.deepEqual(fixCalls[0], {
    role: 'fixer',
    model: 'std-fix-model',
    effort: 'medium',
    command: 'std-fix-cmd {worktree}',
  });
  assert.deepEqual(fixCalls[1], {
    role: 'fixer',
    model: 'std-fix-model',
    effort: 'medium',
    command: 'std-fix-cmd {worktree}',
  });
  assert.deepEqual(fixCalls[2], {
    role: 'fixer',
    model: 'deep-fix-model',
    effort: 'high',
    command: 'deep-fix-swarm-cmd {worktree}',
  });
});
