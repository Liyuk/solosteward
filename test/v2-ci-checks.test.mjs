import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { createForgeClient } from '../runtime/forge-github.ts';
import {
  MAX_CI_RERUNS,
  checksPhase,
  isUnassignedCancelled,
  matchesRequiredCheck,
  runLaneCycle,
} from '../runtime/lanes.ts';
import { defaultProjectConfig } from '../runtime/project-config.ts';
import { emptyState } from '../runtime/registry.ts';
import { openSupervisorInbox } from '../runtime/supervisor-inbox.ts';

function makeHarness(onCall) {
  return (command, _args, options = {}) => {
    const handle = {
      stdout: { on(event, fn) { if (event === 'data') handle.onOut = fn; } },
      stderr: { on() {} },
      on(event, fn) { if (event === 'close') handle.onClose = fn; },
      kill() {},
    };
    queueMicrotask(() => {
      if (command !== 'fake-harness') {
        handle.onOut?.(Buffer.from(''));
        handle.onClose?.(0, null);
        return;
      }
      const env = options.env ?? {};
      const role = env.SOLOSTEWARD_ROLE ?? '';
      const mode = env.SOLOSTEWARD_MODE ?? 'write';
      const prompt = env.SOLOSTEWARD_PROMPT ?? '';
      const issue = Number((prompt.match(/Issue #(\d+)/) ?? [])[1]);
      const reply = onCall({ role, mode, issue, prompt, model: env.SOLOSTEWARD_MODEL });
      handle.onOut?.(Buffer.from(JSON.stringify(reply)));
      handle.onClose?.(0, null);
    });
    return handle;
  };
}

function makeConfig(requiredChecks = ['check']) {
  const config = defaultProjectConfig();
  config.checkCommand = 'node -e "process.exit(0)"';
  config.lanes = 1;
  config.maxFixRounds = 2;
  config.requiredChecks = requiredChecks;
  for (const name of ['implementer', 'reviewer', 'fixer', 'splitter']) {
    config.roles[name] = { harness: 'command', model: 'fake-model', command: 'fake-harness', effort: 'low' };
  }
  return config;
}

function makeLaneDeps({ root, state, config, issue, pr, checksFn, failedLogFn, rerunFn, onHarness }) {
  const addedLabels = [];
  const comments = [];
  const inbox = openSupervisorInbox(root);
  const forge = {
    async listIssues() { return [issue]; },
    async addLabels(num, labels) {
      addedLabels.push({ num, labels });
      issue.labels = [...new Set([...issue.labels, ...labels])];
    },
    async removeLabels(num, labels) {
      issue.labels = issue.labels.filter((l) => !labels.includes(l));
    },
    async comment(num, body) { comments.push({ num, body }); },
    async listComments() { return []; },
    async closeIssue() {},
    async findPull() { return pr; },
    async openPull() { return { number: pr.number }; },
    async checks(sha) { return checksFn(sha); },
    async failedLog(runId) { return failedLogFn ? failedLogFn(runId) : ''; },
    async rerunWorkflowRun(runId) { if (rerunFn) await rerunFn(runId); },
    async merge() { pr.merged = true; },
    async defaultBranch() { return 'main'; },
    async defaultHead() { return 'main-sha'; },
    async createIssue() { return { number: 999 }; },
    async diff() { return 'diff --git a/a.ts b/a.ts\n+1\n'; },
  };
  const git = {
    async ensureWorktree() { return root; },
    async head() { return pr.headSha; },
    async ahead() { return true; },
    async changedFiles() { return ['runtime/lanes.ts']; },
    async commitAll() { return pr.headSha; },
    async diff() { return ''; },
    async pushLane() {},
    async updateFromDefault() { return { status: 'clean', head: pr.headSha }; },
  };
  return {
    deps: {
      config,
      forge,
      git,
      spawn: makeHarness(onHarness ?? (() => ({ status: 'ok', verdict: 'pass', runId: 'r-1', evidence: [] }))),
      state,
      save: async () => {},
      inbox,
      slug: 'o__r',
    },
    addedLabels,
    comments,
    inbox,
  };
}

test('isUnassignedCancelled distinguishes runner-unassigned cancellations from genuine runs', () => {
  assert.equal(isUnassignedCancelled({
    name: 'check (macos-latest)',
    status: 'completed',
    conclusion: 'cancelled',
    runnerName: '',
    stepsCount: 0,
  }), true);
  assert.equal(isUnassignedCancelled({
    name: 'check (macos-latest)',
    status: 'completed',
    conclusion: 'cancelled',
    runnerName: null,
    stepsCount: 0,
  }), true);
  assert.equal(isUnassignedCancelled({
    name: 'check (macos-latest)',
    status: 'completed',
    conclusion: 'cancelled',
    runnerName: 'GitHub Actions 4',
    stepsCount: 3,
  }), false);
  assert.equal(isUnassignedCancelled({
    name: 'check (macos-latest)',
    status: 'completed',
    conclusion: 'cancelled',
    runnerName: 'GitHub Actions 4',
    stepsCount: 0,
  }), false);
  assert.equal(isUnassignedCancelled({
    name: 'check (macos-latest)',
    status: 'completed',
    conclusion: 'failure',
    runnerName: '',
    stepsCount: 0,
  }), true);
  assert.equal(isUnassignedCancelled({
    name: 'check (macos-latest)',
    status: 'completed',
    conclusion: 'failure',
    runnerName: null,
    stepsCount: 0,
  }), true);
  assert.equal(isUnassignedCancelled({
    name: 'check (macos-latest)',
    status: 'completed',
    conclusion: 'failure',
    runnerName: 'GitHub Actions 4',
    stepsCount: 3,
  }), false);
  assert.equal(isUnassignedCancelled({
    name: 'check (macos-latest)',
    status: 'completed',
    conclusion: 'timed_out',
    runnerName: '',
    stepsCount: 0,
  }), false);
});

test('checksPhase treats unassigned cancelled matrix jobs as pending, while genuine failures stay red', () => {
  assert.equal(matchesRequiredCheck('check (ubuntu-latest)', 'check'), true);
  assert.equal(matchesRequiredCheck('check (macos-latest)', 'check'), true);
  assert.equal(checksPhase([
    { name: 'check (ubuntu-latest)', status: 'completed', conclusion: 'success', runnerName: 'Ubuntu', stepsCount: 5 },
    { name: 'check (macos-latest)', status: 'completed', conclusion: 'cancelled', runnerName: null, stepsCount: 0 },
  ], ['check']), 'pending');

  assert.equal(checksPhase([
    { name: 'check (ubuntu-latest)', status: 'completed', conclusion: 'failure', runnerName: 'Ubuntu', stepsCount: 5 },
    { name: 'check (macos-latest)', status: 'completed', conclusion: 'cancelled', runnerName: null, stepsCount: 0 },
  ], ['check']), 'red');

  assert.equal(checksPhase([
    { name: 'check (ubuntu-latest)', status: 'completed', conclusion: 'success', runnerName: 'Ubuntu', stepsCount: 5 },
    { name: 'check (macos-latest)', status: 'completed', conclusion: 'cancelled', runnerName: 'Mac Runner', stepsCount: 2 },
  ], ['check']), 'red');
});

test('unassigned cancelled CI jobs auto-rerun up to MAX_CI_RERUNS without fixer or rt:blocked', async () => {
  const root = mkdtempSync(join(tmpdir(), 'rt-ci-unassigned-'));
  try {
    const state = emptyState(1);
    const config = makeConfig(['check']);
    const issue = {
      number: 975,
      title: 'Ignore unassigned cancelled CI',
      body: 'Body',
      labels: ['rt:go', 'rt:wip'],
      state: 'open',
      createdAt: '2026-12-10T00:00:00.000Z',
    };
    const pr = {
      number: 976,
      branch: 'rt/975',
      headSha: 'head-1',
      merged: false,
      body: 'Closes #975\n',
    };
    state.lanes[0] = {
      ...state.lanes[0],
      issue: 975,
      title: issue.title,
      stage: 'ci-wait',
      pr: pr.number,
      head: pr.headSha,
    };

    const reruns = [];
    const rolesCalled = [];
    const { deps, addedLabels, comments } = makeLaneDeps({
      root,
      state,
      config,
      issue,
      pr,
      checksFn: async () => [
        {
          name: 'check (ubuntu-latest)',
          status: 'completed',
          conclusion: 'success',
          runId: '101',
          workflowRunId: '700',
          runnerName: 'GitHub Actions 1',
          stepsCount: 7,
        },
        {
          name: 'check (macos-latest)',
          status: 'completed',
          conclusion: 'cancelled',
          runId: '102',
          workflowRunId: '700',
          runnerName: null,
          stepsCount: 0,
        },
      ],
      rerunFn: async (id) => { reruns.push(id); },
      onHarness: ({ role }) => {
        rolesCalled.push(role);
        return { status: 'ok', verdict: 'pass', runId: 'r-1', evidence: [] };
      },
    });

    for (let i = 0; i < MAX_CI_RERUNS + 2; i += 1) {
      await runLaneCycle(deps);
      assert.equal(state.lanes[0].stage, 'ci-wait');
      assert.equal(state.lanes[0].fixRound, 0);
    }

    assert.equal(reruns.length, MAX_CI_RERUNS);
    assert.deepEqual(reruns, ['700', '700', '700']);
    assert.equal(rolesCalled.length, 0);
    assert.equal(addedLabels.length, 0);
    assert.equal(comments.length, 0);
    assert.match(state.lanes[0].lastLog, /rerun cap 3\/3/);

    // A new head SHA resets the rerun cap.
    pr.headSha = 'head-2';
    state.lanes[0].head = 'head-2';
    await runLaneCycle(deps);
    assert.equal(reruns.length, MAX_CI_RERUNS + 1);
    assert.equal(state.lanes[0].ciReruns, 1);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('genuine red CI surfaces failing job name and log excerpt to fixer prompt, lastLog, and block messages', async () => {
  const root = mkdtempSync(join(tmpdir(), 'rt-ci-red-log-'));
  try {
    const state = emptyState(1);
    const config = makeConfig(['check (ubuntu-latest)']);
    config.maxFixRounds = 1;
    const issue = {
      number: 975,
      title: 'Surface red CI logs',
      body: 'Body',
      labels: ['rt:go', 'rt:wip'],
      state: 'open',
      createdAt: '2026-12-10T00:00:00.000Z',
    };
    const pr = {
      number: 976,
      branch: 'rt/975',
      headSha: 'head-red-1',
      merged: false,
      body: 'Closes #975\n',
    };
    state.lanes[0] = {
      ...state.lanes[0],
      issue: 975,
      title: issue.title,
      stage: 'ci-wait',
      pr: pr.number,
      head: pr.headSha,
    };

    const fixerPrompts = [];
    const { deps, addedLabels, comments, inbox } = makeLaneDeps({
      root,
      state,
      config,
      issue,
      pr,
      checksFn: async () => [
        {
          name: 'check (ubuntu-latest)',
          status: 'completed',
          conclusion: 'failure',
          runId: '501',
          workflowRunId: '800',
          runnerName: 'GitHub Actions 2',
          stepsCount: 6,
        },
      ],
      failedLogFn: async (runId) => {
        assert.equal(runId, '501');
        return 'npm test\nAssertionError: expected 200 to equal 500\n';
      },
      onHarness: ({ role, prompt }) => {
        if (role === 'fixer') fixerPrompts.push(prompt);
        return {
          runId: `run-${role}`,
          status: 'ok',
          verdict: null,
          head: null,
          artifacts: [],
          evidence: [],
          usage: { input: 1, output: 1, parseOk: true },
        };
      },
    });

    // Cycle 1: ci-wait -> fix -> local-check -> pr -> ci-wait (pauses)
    await runLaneCycle(deps);
    assert.equal(fixerPrompts.length, 1);
    assert.match(fixerPrompts[0], /check \(ubuntu-latest\)/);
    assert.match(fixerPrompts[0], /AssertionError: expected 200 to equal 500/);

    // Cycle 2: still red at maxFixRounds -> rt:blocked with job name + log excerpt
    await runLaneCycle(deps);
    assert.ok(addedLabels.some((entry) => entry.labels.includes('ss:blocked')));
    assert.equal(comments.length, 1);
    assert.match(comments[0].body, /check \(ubuntu-latest\)/);
    assert.match(comments[0].body, /AssertionError: expected 200 to equal 500/);
    assert.match(state.lanes[0].lastLog, /check \(ubuntu-latest\)/);
    assert.match(state.lanes[0].lastLog, /AssertionError: expected 200 to equal 500/);
    const pendingInbox = inbox.list({ status: 'pending' });
    assert.equal(pendingInbox.length, 1);
    assert.match(pendingInbox[0].reason, /check \(ubuntu-latest\)/);
    assert.match(pendingInbox[0].reason, /AssertionError: expected 200 to equal 500/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('forge listCheckRuns enriches cancelled checks with jobId, workflowRunId, runnerName, and stepsCount', async () => {
  const root = mkdtempSync(join(tmpdir(), 'rt-forge-checks-'));
  try {
    execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: root });
    const ghPath = join(root, 'fake-gh.mjs');
    writeFileSync(ghPath, `#!/usr/bin/env node
import { writeFileSync } from 'node:fs';
const args = process.argv.slice(2);
if (args[0] === 'repo' && args[1] === 'view') {
  writeFileSync(1, JSON.stringify({ nameWithOwner: 'o/r', defaultBranchRef: { name: 'main' } }));
  process.exit(0);
}
if (args[0] === 'api' && String(args[1]).includes('/check-runs')) {
  writeFileSync(1, JSON.stringify({
    check_runs: [
      {
        id: 111,
        name: 'check (ubuntu-latest)',
        status: 'completed',
        conclusion: 'success',
        details_url: 'https://github.com/o/r/actions/runs/900/job/111',
        started_at: '2026-12-10T00:00:00Z',
      },
      {
        id: 222,
        name: 'check (macos-latest)',
        status: 'completed',
        conclusion: 'cancelled',
        details_url: 'https://github.com/o/r/actions/runs/900/job/222',
        started_at: '2026-12-10T00:00:01Z',
      },
      {
        id: 333,
        name: 'check (macos-arm64)',
        status: 'completed',
        conclusion: 'failure',
        details_url: 'https://github.com/o/r/actions/runs/900/job/333',
        started_at: '2026-12-10T00:00:02Z',
      },
    ],
  }));
  process.exit(0);
}
if (args[0] === 'api' && String(args[1]).includes('actions/jobs/222')) {
  writeFileSync(1, JSON.stringify({
    id: 222,
    run_id: 900,
    runner_name: null,
    steps: [],
  }));
  process.exit(0);
}
if (args[0] === 'api' && String(args[1]).includes('actions/jobs/333')) {
  writeFileSync(1, JSON.stringify({
    id: 333,
    run_id: 900,
    runner_name: null,
    steps: [],
  }));
  process.exit(0);
}
process.stderr.write('unexpected gh call: ' + args.join(' ') + '\\n');
process.exit(1);
`);
    chmodSync(ghPath, 0o755);

    const forge = await createForgeClient({ workspace: root, gh: ghPath });
    const checks = await forge.listCheckRuns('deadbeef'.repeat(5));
    const ubuntu = checks.find((c) => c.name === 'check (ubuntu-latest)');
    const macos = checks.find((c) => c.name === 'check (macos-latest)');

    assert.equal(ubuntu?.runId, '111');
    assert.equal(ubuntu?.jobId, '111');
    assert.equal(ubuntu?.workflowRunId, '900');

    assert.equal(macos?.runId, '222');
    assert.equal(macos?.jobId, '222');
    assert.equal(macos?.workflowRunId, '900');
    assert.equal(macos?.runnerName, null);
    assert.equal(macos?.stepsCount, 0);
    assert.equal(isUnassignedCancelled(macos), true);

    const arm64 = checks.find((c) => c.name === 'check (macos-arm64)');
    assert.equal(arm64?.runId, '333');
    assert.equal(arm64?.jobId, '333');
    assert.equal(arm64?.workflowRunId, '900');
    assert.equal(arm64?.runnerName, null);
    assert.equal(arm64?.stepsCount, 0);
    assert.equal(isUnassignedCancelled(arm64), true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('ciWait does not increment ciReruns when rerunIds is empty or all rerunWorkflowRun calls fail', async () => {
  const root = mkdtempSync(join(tmpdir(), 'rt-ci-rerun-noop-'));
  try {
    const state = emptyState(1);
    const config = makeConfig(['check']);
    const issue = {
      number: 1352,
      title: 'Do not burn ciReruns on empty or failed reruns',
      body: 'Body',
      labels: ['rt:go', 'rt:wip'],
      state: 'open',
      createdAt: '2026-12-10T00:00:00.000Z',
    };
    const pr = {
      number: 1353,
      branch: 'rt/1352',
      headSha: 'head-1352',
      merged: false,
      body: 'Closes #1352\n',
    };
    state.lanes[0] = {
      ...state.lanes[0],
      issue: 1352,
      title: issue.title,
      stage: 'ci-wait',
      pr: pr.number,
      head: pr.headSha,
    };

    let currentChecks = [
      {
        name: 'check (macos-latest)',
        status: 'completed',
        conclusion: 'cancelled',
        runnerName: null,
        stepsCount: 0,
      },
    ];
    let shouldFailRerun = true;
    const rerunAttempts = [];
    const { deps } = makeLaneDeps({
      root,
      state,
      config,
      issue,
      pr,
      checksFn: async () => currentChecks,
      rerunFn: async (id) => {
        rerunAttempts.push(id);
        if (shouldFailRerun) throw new Error('transient error');
      },
    });

    // Case 1: rerunIds is empty (no workflowRunId or runId)
    await runLaneCycle(deps);
    assert.equal(state.lanes[0].stage, 'ci-wait');
    assert.equal(state.lanes[0].ciReruns, 0);
    assert.equal(rerunAttempts.length, 0);
    assert.match(state.lanes[0].lastLog, /waiting for unassigned cancelled CI/);
    assert.doesNotMatch(state.lanes[0].lastLog, /^reran /);

    // Case 2: rerunIds present, all rerunWorkflowRun calls reject
    currentChecks = [
      {
        name: 'check (macos-latest)',
        status: 'completed',
        conclusion: 'cancelled',
        workflowRunId: '901',
        runnerName: null,
        stepsCount: 0,
      },
    ];
    await runLaneCycle(deps);
    assert.equal(state.lanes[0].stage, 'ci-wait');
    assert.equal(state.lanes[0].ciReruns, 0);
    assert.deepEqual(rerunAttempts, ['901']);
    assert.match(state.lanes[0].lastLog, /waiting for unassigned cancelled CI/);
    assert.doesNotMatch(state.lanes[0].lastLog, /^reran /);

    // Case 3: subsequent rerun succeeds -> ciReruns increments to 1
    shouldFailRerun = false;
    await runLaneCycle(deps);
    assert.equal(state.lanes[0].stage, 'ci-wait');
    assert.equal(state.lanes[0].ciReruns, 1);
    assert.deepEqual(rerunAttempts, ['901', '901']);
    assert.match(state.lanes[0].lastLog, /reran unassigned cancelled CI \(1\/3\)/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('ciWait increments ciReruns when at least one rerunWorkflowRun call succeeds', async () => {
  const root = mkdtempSync(join(tmpdir(), 'rt-ci-rerun-partial-'));
  try {
    const state = emptyState(1);
    const config = makeConfig(['check']);
    const issue = {
      number: 1354,
      title: 'Partial rerun success',
      body: 'Body',
      labels: ['rt:go', 'rt:wip'],
      state: 'open',
      createdAt: '2026-12-10T00:00:00.000Z',
    };
    const pr = {
      number: 1355,
      branch: 'rt/1354',
      headSha: 'head-1354',
      merged: false,
      body: 'Closes #1354\n',
    };
    state.lanes[0] = {
      ...state.lanes[0],
      issue: 1354,
      title: issue.title,
      stage: 'ci-wait',
      pr: pr.number,
      head: pr.headSha,
    };

    const { deps } = makeLaneDeps({
      root,
      state,
      config,
      issue,
      pr,
      checksFn: async () => [
        {
          name: 'check (macos-latest)',
          status: 'completed',
          conclusion: 'cancelled',
          workflowRunId: '901',
          runnerName: null,
          stepsCount: 0,
        },
        {
          name: 'check (ubuntu-latest)',
          status: 'completed',
          conclusion: 'cancelled',
          workflowRunId: '902',
          runnerName: null,
          stepsCount: 0,
        },
      ],
      rerunFn: async (id) => {
        if (id === '901') throw new Error('transient error');
      },
    });

    await runLaneCycle(deps);
    assert.equal(state.lanes[0].stage, 'ci-wait');
    assert.equal(state.lanes[0].ciReruns, 1);
    assert.match(state.lanes[0].lastLog, /reran unassigned cancelled CI \(1\/3\)/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('review uses rt.config.maxFixRounds in max-fixer-rounds block reason', async () => {
  const root = mkdtempSync(join(tmpdir(), 'rt-review-max-fix-'));
  try {
    const state = emptyState(1);
    const config = makeConfig(['check']);
    config.maxFixRounds = 2;
    const issue = {
      number: 1356,
      title: 'Review maxFixRounds interpolation',
      body: 'Body',
      labels: ['rt:go', 'rt:wip'],
      state: 'open',
      createdAt: '2026-12-10T00:00:00.000Z',
    };
    const pr = {
      number: 1357,
      branch: 'rt/1356',
      headSha: 'head-1356',
      merged: false,
      body: 'Closes #1356\n',
    };
    state.lanes[0] = {
      ...state.lanes[0],
      issue: 1356,
      title: issue.title,
      stage: 'review',
      pr: pr.number,
      head: pr.headSha,
      fixRound: 2,
    };

    const { deps, addedLabels, comments, inbox } = makeLaneDeps({
      root,
      state,
      config,
      issue,
      pr,
      checksFn: async () => [
        { name: 'check', status: 'completed', conclusion: 'success', runnerName: 'Ubuntu', stepsCount: 5 },
      ],
      onHarness: ({ role }) => ({
        runId: `run-${role}`,
        status: 'ok',
        verdict: 'reject',
        head: null,
        artifacts: [],
        evidence: ['missing coverage'],
        usage: { input: 1, output: 1, parseOk: true },
      }),
    });

    await runLaneCycle(deps);
    assert.ok(addedLabels.some((entry) => entry.labels.includes('ss:blocked')));
    assert.equal(comments.length, 1);
    assert.match(comments[0].body, /review rejected after 2 fixer rounds/);
    const pendingInbox = inbox.list({ status: 'pending' });
    assert.equal(pendingInbox.length, 1);
    assert.match(pendingInbox[0].reason, /review rejected after 2 fixer rounds/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
