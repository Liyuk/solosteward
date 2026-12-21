import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { prSignOff, runProjectCycle } from '../../runtime/lanes.ts';
import { defaultProjectConfig } from '../../runtime/project-config.ts';
import { emptyState } from '../../runtime/registry.ts';
import { formatProjectStatus } from '../../runtime/supervisor.ts';

function harnessResult(role, issue, mode, n) {
  return {
    runId: `${role}-${issue}-${n}`,
    status: 'ok',
    verdict: mode === 'plan' ? 'pass' : null,
    head: null,
    artifacts: [],
    evidence: mode === 'plan' ? ['runtime/a.ts:1 checked'] : [],
    usage: { input: 3, output: 2, parseOk: true },
  };
}

test('lanes smoke: parallel claim, fixer, block, resume, and pin install', { timeout: 20000 }, async () => {
  const root = mkdtempSync(join(tmpdir(), 'rt-lanes-'));
  const state = emptyState(2);
  const config = defaultProjectConfig();
  config.checkCommand = 'node -e "process.exit(0)"';
  config.lanes = 2;
  config.requiredChecks = ['ci'];
  config.pinAfterMerge = true;
  config.fallbackModel = 'fake-fallback';
  config.escalationModel = 'fake-high';
  for (const name of ['implementer', 'reviewer', 'fixer', 'splitter']) {
    config.roles[name] = { harness: 'command', model: 'fake-model', command: 'smoke-harness', effort: 'low' };
  }

  const issues = new Map([11, 12, 13, 14].map((number, index) => [number, {
    number,
    title: `Issue ${number}`,
    body: number === 11 ? 'Files: runtime/a.ts\nAdd the helper.' : `Do issue ${number}.`,
    labels: ['rt:go'],
    state: 'open',
    createdAt: `2026-01-0${index + 1}T00:00:00.000Z`,
  }]));
  const pulls = new Map();
  const comments = [];
  const heads = new Map();
  const counts = new Map();
  const ahead = new Set();
  const calls = [];
  const installed = [];
  const logs = [];
  let defaultHead = 'sha-base';
  let died = false;
  let maxInflight = 0;
  let maxObservedTokens = 0;
  let inflight = 0;
  let snap = '';
  let release = () => {};
  const gate = new Promise((resolve) => { release = resolve; });

  const forge = {
    async listIssues() { return [...issues.values()]; },
    async addLabels(number, labels) {
      const issue = issues.get(number);
      for (const label of labels) if (!issue.labels.includes(label)) issue.labels.push(label);
    },
    async removeLabels(number, labels) {
      const issue = issues.get(number);
      issue.labels = issue.labels.filter((label) => !labels.includes(label));
    },
    async comment(number, body) { comments.push({ number, body, createdAt: '2026-01-02T00:00:00.000Z' }); },
    async listComments(number) { return comments.filter((row) => row.number === number); },
    async findPull(branch) { return pulls.get(branch) ?? null; },
    async openPull(input) {
      const number = 100 + Number(branchNumber(input.branch));
      pulls.set(input.branch, {
        number,
        branch: input.branch,
        headSha: heads.get(branchNumber(input.branch)) ?? 'missing',
        merged: false,
        body: input.body,
      });
      return { number };
    },
    async checks(sha) {
      const issue = Number(sha.split('-')[1]);
      const n = Number(sha.split('-')[2]);
      const red = issue === 13 || (issue === 12 && n < 2);
      return [{ name: 'ci', status: 'completed', conclusion: red ? 'failure' : 'success', runId: `run-${sha}` }];
    },
    async failedLog() {
      // Vary the failing module letter per call so issue 13 exercises all 3 fixer rounds and model escalation.
      const tag = String.fromCharCode(97 + (comments.length + calls.length) % 26);
      return `assertion failed in test/pass_${tag}.test.mjs`;
    },
    async merge(pr) {
      const pull = [...pulls.values()].find((row) => row.number === pr);
      pull.merged = true;
      const issue = branchNumber(pull.branch);
      issues.get(issue).state = 'closed';
      defaultHead = `sha-merge-${issue}`;
    },
    async defaultBranch() { return 'main'; },
    async defaultHead() { return defaultHead; },
    async createIssue() { throw new Error('unexpected create'); },
    async diff() { return 'diff --git a/runtime/a.ts b/runtime/a.ts\n+ok\n'; },
  };

  const git = {
    async ensureWorktree(issue) { return join(root, String(issue)); },
    async head(worktree) { return heads.get(Number(worktree.split('/').pop())) ?? 'sha-base'; },
    async ahead(worktree) { return ahead.has(Number(worktree.split('/').pop())); },
    async changedFiles(worktree) {
      return ahead.has(Number(worktree.split('/').pop())) ? ['test/pass.test.mjs'] : [];
    },
    async commitAll(worktree) {
      const issue = Number(worktree.split('/').pop());
      const n = (counts.get(issue) ?? 0) + 1;
      counts.set(issue, n);
      const sha = `h-${issue}-${n}`;
      heads.set(issue, sha);
      ahead.add(issue);
      return sha;
    },
    async diff() { return 'diff --git a/runtime/a.ts b/runtime/a.ts\n+ok\n'; },
    async pushLane(branch) {
      const { assertLanePush } = await import('../../runtime/git-github.ts');
      assertLanePush(branch, 'main');
      const issue = branchNumber(branch);
      const pull = pulls.get(branch);
      if (pull) pull.headSha = heads.get(issue);
    },
    async updateFromDefault(worktree) {
      return { status: 'clean', head: await git.head(worktree) };
    },
  };

  function spawn(command, _args, options = {}) {
    const handle = {
      stdout: { on(event, fn) { if (event === 'data') handle.onOut = fn; } },
      stderr: { on() {} },
      on(event, fn) { if (event === 'close') handle.onClose = fn; },
      kill() {},
    };
    queueMicrotask(async () => {
      if (command !== 'smoke-harness') {
        handle.onOut?.(Buffer.from(''));
        handle.onClose?.(0, null);
        return;
      }
      const env = options.env ?? {};
      const prompt = env.SOLOSTEWARD_PROMPT ?? '';
      const role = env.SOLOSTEWARD_ROLE ?? '';
      const mode = env.SOLOSTEWARD_MODE ?? 'write';
      const issue = Number((prompt.match(/Issue #(\d+)/) ?? [])[1]);
      calls.push({ role, issue, model: env.SOLOSTEWARD_MODEL, mode });
      if (role === 'implementer' && (issue === 11 || issue === 12)) {
        inflight += 1;
        if (inflight > maxInflight) maxInflight = inflight;
        if (inflight >= 2 && !snap) {
          snap = formatProjectStatus({ owner: 'acme', repo: 'widget' }, state);
          release();
        }
        await gate;
        inflight -= 1;
      }
      const body = JSON.stringify(harnessResult(role, issue, mode, calls.length));
      handle.onOut?.(Buffer.from(body));
      handle.onClose?.(0, null);
    });
    return handle;
  }

  const deps = {
    config,
    forge,
    git,
    spawn,
    state,
    checkout: root,
    home: root,
    slug: 'acme__widget',
    save: async () => {
      maxObservedTokens = Math.max(maxObservedTokens, state.lanes.reduce((sum, lane) => sum + lane.tokens.length, 0));
    },
    log: (line) => logs.push(line),
    crashAfter(lane, stage) {
      if (lane.issue === 14 && stage === 'implement' && !died) {
        died = true;
        return true;
      }
      return false;
    },
    installPin: async (sha) => { installed.push(sha); },
  };

  const first = await runProjectCycle(deps);
  assert.equal(maxInflight, 2, 'two implementers in flight');
  assert.match(snap, /#11/);
  assert.match(snap, /#12/);
  assert.match(snap, /implement/);
  assert.equal(issues.get(11).labels.includes('ss:wip') || issues.get(11).state === 'closed', true);
  assert.equal(pulls.get('ss/11').merged, true);
  assert.equal(pulls.get('ss/12').merged, true);
  assert.match(pulls.get('ss/11').body, /Closes #11/);
  const signOff = prSignOff();
  assert.equal(pulls.get('ss/11').body, signOff ? `Closes #11\n\n${signOff}\n` : 'Closes #11\n');
  assert.equal(calls.filter((call) => call.issue === 12 && call.role === 'fixer').length, 1);
  assert.equal(first.restart, true);
  assert.equal(installed.length, 1);
  assert.ok(maxObservedTokens > 0);
  const tokensAfterRelease = state.lanes.reduce((sum, lane) => sum + lane.tokens.length, 0);
  assert.equal(tokensAfterRelease, 0);

  await runProjectCycle(deps);
  assert.equal(died, true);
  assert.equal(calls.filter((call) => call.issue === 13 && call.role === 'fixer').length, 3);
  assert.equal(calls.filter((call) => call.issue === 13 && call.role === 'fixer' && call.model === 'fake-high').length, 1);
  assert.equal(issues.get(13).labels.includes('ss:blocked'), true);
  assert.equal(issues.get(13).labels.includes('rt:wip'), false);
  assert.equal(issues.get(13).labels.includes('ss:wip'), false);
  const note = comments.filter((row) => row.number === 13).map((row) => row.body).join('\n');
  assert.match(note, /^<!-- ss:note -->/m);
  assert.equal(calls.filter((call) => call.issue === 14 && call.role === 'implementer').length, 1);
  assert.equal(pulls.get('ss/14')?.merged ?? false, false);

  await runProjectCycle(deps);
  assert.match(logs.join('\n'), /resumed after lane process died/);
  assert.equal(pulls.get('ss/14').merged, true);
  assert.equal(calls.filter((call) => call.issue === 14 && call.role === 'implementer').length, 1);
  assert.ok(installed.length >= 1);
  rmSync(root, { recursive: true, force: true });
});

function branchNumber(branch) {
  return Number(branch.split('/')[1]);
}
