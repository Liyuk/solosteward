import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { INBOX_KIND } from '../../runtime/intake.ts';
import { openInbox } from '../../runtime/inbox.ts';
import { issueBranchName, runImplementerPullRequest, runLoop, spawnChildEnv } from '../../runtime/pipeline.ts';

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

const validResult = {
  runId: 'run-pr-1',
  status: 'ok',
  verdict: null,
  head: 'deadbeef',
  artifacts: [],
  evidence: [],
  usage: { input: 1, output: 2, parseOk: true },
};

function admittedBody(issueNumber, parentNumber) {
  return `Requirement: #${parentNumber}\nExpected: exit 0\nTest: test/pipeline/pr.test.mjs\n\nChild ${issueNumber}`;
}

function pinLayout(t) {
  const workspace = mkdtempSync(join(tmpdir(), 'rt-pr-ws-'));
  const install = mkdtempSync(join(tmpdir(), 'rt-pr-pin-'));
  mkdirSync(join(install, 'bin'), { recursive: true });
  const entryPath = join(install, 'bin', 'roundtable');
  writeFileSync(entryPath, '#!/usr/bin/env node\n');
  const grokBin = mkdtempSync(join(tmpdir(), 'rt-pr-grok-'));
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

function mockSpawn(handler, { captureEnv = false } = {}) {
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
      try {
        const result = await handler({
          command,
          args,
          options,
          emitStdout: (text) => stdoutListeners.forEach((fn) => fn(Buffer.from(text))),
          emitStderr: (text) => stderrListeners.forEach((fn) => fn(Buffer.from(text))),
          isReviewer: args.indexOf('--permission-mode') >= 0 && args[args.indexOf('--permission-mode') + 1] === 'auto',
        });
        for (const fn of listeners.close) fn(result?.code ?? 0, null);
      } catch (err) {
        for (const fn of listeners.error) fn(err);
      }
    });
    return child;
  };
  return { spawn, calls };
}

function makeHarness(layout, issueNumber, parentNumber) {
  const branch = issueBranchName(issueNumber);
  const worktree = join(layout.workspace, 'wt', String(issueNumber));
  const state = {
    issueNumber,
    branch,
    worktree,
    roleRuns: 0,
    pushes: 0,
    pullRequests: [],
    worktreeEnsures: 0,
    issues: new Map([
      [issueNumber, { number: issueNumber, body: admittedBody(issueNumber, parentNumber), labels: ['rt:go'] }],
      [parentNumber, { number: parentNumber, body: 'Requirement root', labels: ['rt:requirement'] }],
    ]),
  };

  const { spawn, calls } = mockSpawn(async (ctx) => {
    state.roleRuns += 1;
    const payload = ctx.isReviewer
      ? { ...validResult, runId: 'run-reviewer-pr', verdict: 'pass' }
      : validResult;
    ctx.emitStdout(JSON.stringify(payload));
    return { code: 0 };
  });

  const forge = {
    listOpenIssues: async () => [...state.issues.values()],
    getIssue: async (n) => state.issues.get(n) ?? null,
    addComment: async (n, body) => {
      const issue = state.issues.get(n);
      if (issue) issue.comments = [...(issue.comments ?? []), body];
    },
    addLabels: async (n, labels) => {
      const issue = state.issues.get(n);
      if (!issue) return;
      for (const label of labels) {
        if (!issue.labels.includes(label)) issue.labels.push(label);
      }
    },
    findPullRequestForBranch: async (headRef) => {
      const hit = state.pullRequests.find((pr) => pr.branch === headRef);
      return hit ? { number: hit.number, headSha: hit.headSha } : null;
    },
    createPullRequest: async ({ branch, title, body }) => {
      const existing = await forge.findPullRequestForBranch(branch);
      if (existing) return existing;
      const pr = {
        number: 1000 + state.pullRequests.length + 1,
        branch,
        title,
        body,
        headSha: validResult.head,
      };
      state.pullRequests.push(pr);
      return pr;
    },
  };

  const git = {
    ensureWorktree: async () => {
      state.worktreeEnsures += 1;
      mkdirSync(worktree, { recursive: true });
      return worktree;
    },
    checkoutHead: async (wt, headSha) => {
      assert.equal(wt, worktree);
      state.checkedOutHead = headSha;
    },
    pushBranch: async (b, wt) => {
      assert.equal(b, branch);
      assert.equal(wt, worktree);
      state.pushes += 1;
    },
  };

  const parentEnv = {
    PATH: layout.pathEntries[0],
    HOME: '/tmp',
    GH_TOKEN: 'secret',
    GITHUB_TOKEN: 'secret',
    GITLAB_TOKEN: 'secret',
    GH_HOST: 'example.invalid',
    GH_CONFIG_DIR: '/parent/gh-config',
    SSH_AUTH_SOCK: '/tmp/ssh-agent',
    GIT_ASKPASS: '/usr/bin/askpass',
    SSH_ASKPASS: '/usr/bin/ssh-askpass',
    SAFE_VAR: 'ok',
  };

  return { state, forge, git, spawn, calls, parentEnv, branch };
}

function makeHarnessWithSpawn(layout, issueNumber, parentNumber, spawnHandler) {
  const base = makeHarness(layout, issueNumber, parentNumber);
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
      try {
        base.state.roleRuns += 1;
        const result = await spawnHandler({
          command,
          args,
          options,
          emitStdout: (text) => stdoutListeners.forEach((fn) => fn(Buffer.from(text))),
          emitStderr: (text) => stderrListeners.forEach((fn) => fn(Buffer.from(text))),
          isReviewer: args.indexOf('--permission-mode') >= 0 && args[args.indexOf('--permission-mode') + 1] === 'auto',
        });
        for (const fn of listeners.close) fn(result?.code ?? 0, null);
      } catch (err) {
        for (const fn of listeners.error) fn(err);
      }
    });
    return child;
  };
  base.state.roleRuns = 0;
  return { ...base, spawn, calls };
}

async function primeClaim(workspace, issueNumber) {
  const inbox = openInbox(workspace);
  inbox.append({ id: `claim:issue:${issueNumber}`, kind: 'claim', body: { issue: issueNumber } });
}

test('spawnChildEnv removes GitHub, hosting token, and credential helper variables', () => {
  const env = {
    PATH: '/bin',
    HOME: '/h',
    GH_TOKEN: 'a',
    GITHUB_TOKEN: 'b',
    GH_ENTERPRISE_TOKEN: 'c',
    GITHUB_ENTERPRISE_TOKEN: 'd',
    GH_HOST: 'x',
    GH_CONFIG_DIR: '/cfg',
    GITLAB_TOKEN: 'e',
    SSH_AUTH_SOCK: '/sock',
    GIT_ASKPASS: '/ask',
    SSH_ASKPASS: '/ssh-ask',
    KEEP: 'yes',
  };
  const child = spawnChildEnv(env);
  assert.equal(child.PATH, '/bin');
  assert.equal(child.HOME, '/h');
  assert.equal(child.KEEP, 'yes');
  for (const key of Object.keys(env)) {
    if (key === 'PATH' || key === 'HOME' || key === 'KEEP') continue;
    assert.equal(child[key], undefined, `unexpected child env key ${key}`);
  }
});

test('issue branch names use ss/<issue> without a suffix', () => {
  assert.equal(issueBranchName(832), 'ss/832');
});

test('one implementer cycle opens one pull request', async (t) => {
  const layout = pinLayout(t);
  const harness = makeHarness(layout, 44, 43);
  await primeClaim(layout.workspace, 44);

  await runLoop({
    ...layout,
    settings: SETTINGS,
    forge: harness.forge,
    git: harness.git,
    spawn: harness.spawn,
    native: { run: async () => validResult },
    parentEnv: harness.parentEnv,
    usagePercent: async () => 0,
  });

  assert.equal(harness.state.roleRuns, 2);
  assert.equal(harness.state.pushes, 1);
  assert.equal(harness.state.pullRequests.length, 1);
  assert.equal(harness.state.pullRequests[0].body, 'Closes #44');
  assert.equal(harness.state.pullRequests[0].branch, harness.branch);

  const inbox = openInbox(layout.workspace);
  for (const id of [
    `worktree:issue:44`,
    'implementer:issue:44',
    `push:${harness.branch}`,
    `pr:${harness.branch}`,
  ]) {
    assert.ok(inbox.row(id), id);
    assert.equal(inbox.applied(id), true, id);
  }
  const runRow = inbox.row('implementer:run:44');
  assert.equal(runRow.kind, INBOX_KIND.implementerRun);
  assert.deepEqual(runRow.body.usage, validResult.usage);
});

test('grok spawn receives a scrubbed child environment', async (t) => {
  const layout = pinLayout(t);
  const harness = makeHarness(layout, 50, 49);
  await primeClaim(layout.workspace, 50);

  await runLoop({
    ...layout,
    settings: SETTINGS,
    forge: harness.forge,
    git: harness.git,
    spawn: harness.spawn,
    native: { run: async () => validResult },
    parentEnv: harness.parentEnv,
    usagePercent: async () => 0,
  });

  assert.equal(harness.calls.length, 2);
  const env = harness.calls[0].options.env ?? {};
  for (const key of [
    'GH_TOKEN',
    'GITHUB_TOKEN',
    'GITLAB_TOKEN',
    'GH_HOST',
    'SSH_AUTH_SOCK',
    'GIT_ASKPASS',
    'SSH_ASKPASS',
  ]) {
    assert.equal(env[key], undefined, key);
  }
  assert.equal(env.SAFE_VAR, 'ok');
  assert.equal(env.GIT_CONFIG_NOSYSTEM, '1');
  assert.equal(env.GIT_TERMINAL_PROMPT, '0');
  assert.notEqual(env.GH_CONFIG_DIR, '/parent/gh-config');
  assert.match(String(env.GH_CONFIG_DIR), /rt-gh-config-/);
  assert.match(String(env.GIT_CONFIG_GLOBAL), /rt-git-config-/);
});

test('after push without PR, restart opens one PR and does not run the model again', async (t) => {
  const layout = pinLayout(t);
  const harness = makeHarness(layout, 60, 59);
  const inbox = openInbox(layout.workspace);
  const branch = harness.branch;

  inbox.append({ id: 'claim:issue:60', kind: 'claim', body: { issue: 60 } });
  inbox.append({ id: 'worktree:issue:60', kind: 'worktree', body: { issue: 60, branch } });
  inbox.markApplied('worktree:issue:60');
  inbox.append({ id: 'implementer:issue:60', kind: 'implementer', body: { issue: 60, branch } });
  inbox.markApplied('implementer:issue:60');
  inbox.append({ id: `push:${branch}`, kind: 'push', body: { branch, issue: 60 } });
  inbox.markApplied(`push:${branch}`);

  const resumeCtx = {
    workspace: layout.workspace,
    entryPath: layout.entryPath,
    settings: SETTINGS,
    forge: harness.forge,
    git: harness.git,
    spawn: harness.spawn,
    native: { run: async () => { throw new Error('model must not run'); } },
    parentEnv: harness.parentEnv,
  };

  await runImplementerPullRequest(resumeCtx, 60);

  assert.equal(harness.state.roleRuns, 1);
  assert.equal(harness.state.pushes, 0);
  assert.equal(harness.state.pullRequests.length, 1);
  assert.equal(openInbox(layout.workspace).applied(`pr:${branch}`), true);

  await runImplementerPullRequest(resumeCtx, 60);

  assert.equal(harness.state.pullRequests.length, 1);
  assert.equal(harness.state.roleRuns, 1);
});

test('an implementer error journals the outcome and does not push or open a PR', async (t) => {
  const layout = pinLayout(t);
  const harness = makeHarnessWithSpawn(layout, 70, 69, async (ctx) => {
    ctx.emitStdout('not-json');
    return { code: 0 };
  });
  await primeClaim(layout.workspace, 70);

  await runLoop({
    ...layout,
    settings: SETTINGS,
    forge: harness.forge,
    git: harness.git,
    spawn: harness.spawn,
    native: { run: async () => validResult },
    parentEnv: harness.parentEnv,
    usagePercent: async () => 0,
  });

  assert.equal(harness.state.roleRuns, 1);
  assert.equal(harness.state.pushes, 0);
  assert.equal(harness.state.pullRequests.length, 0);
  const inbox = openInbox(layout.workspace);
  assert.equal(inbox.applied('implementer:issue:70'), false);
  assert.ok(inbox.rows().some((row) => row.kind === 'implementer_fail' && row.body.issue === 70));
  const failRow = inbox.rows().find((row) => row.kind === INBOX_KIND.implementerFail && row.body.issue === 70);
  assert.equal(failRow.body.status, 'error');
  assert.equal(failRow.body.usage, null);
  assert.equal(inbox.row(`push:${harness.branch}`), undefined);
});

test('implementer failure retries until cap, then blocks and releases the claim', async (t) => {
  const layout = pinLayout(t);
  const harness = makeHarnessWithSpawn(layout, 72, 69, async (ctx) => {
    ctx.emitStdout('not-json');
    return { code: 0 };
  });
  const settings = structuredClone(SETTINGS);
  settings.limits.implementerAttempts = 2;
  await primeClaim(layout.workspace, 72);
  const ctx = {
    ...layout,
    settings,
    forge: harness.forge,
    git: harness.git,
    spawn: harness.spawn,
    native: { run: async () => validResult },
    parentEnv: harness.parentEnv,
    usagePercent: async () => 0,
  };

  await runLoop(ctx);
  assert.equal(harness.state.pushes, 0);
  assert.equal(harness.state.pullRequests.length, 0);
  let inbox = openInbox(layout.workspace);
  assert.equal(inbox.applied('claim:issue:72'), false);
  assert.equal(inbox.applied('implementer:issue:72'), false);
  assert.equal(harness.state.issues.get(72).labels.includes('ss:blocked'), false);

  await runImplementerPullRequest(ctx, 72);
  assert.equal(harness.state.pushes, 0);
  inbox = openInbox(layout.workspace);
  assert.equal(
    inbox.rows().filter((row) => row.kind === 'implementer_fail' && row.body.issue === 72).length,
    2,
  );
  assert.equal(inbox.applied('claim:issue:72'), true);
  assert.ok(inbox.row('block:implementer:72'));
  assert.equal(harness.state.issues.get(72).labels.includes('ss:blocked'), true);
});

test('budget leaves the implementer step unapplied so a later start retries', async (t) => {
  const layout = pinLayout(t);
  let calls = 0;
  const harness = makeHarnessWithSpawn(layout, 71, 69, async (ctx) => {
    calls += 1;
    if (calls === 1) {
      ctx.emitStderr('plan weekly-limit reached');
      return { code: 2 };
    }
    ctx.emitStdout(JSON.stringify(validResult));
    return { code: 0 };
  });
  await primeClaim(layout.workspace, 71);
  const ctx = {
    ...layout,
    settings: SETTINGS,
    forge: harness.forge,
    git: harness.git,
    spawn: harness.spawn,
    native: { run: async () => validResult },
    parentEnv: harness.parentEnv,
    usagePercent: async () => 0,
  };

  await runLoop(ctx);
  assert.equal(harness.state.pushes, 0);
  assert.equal(harness.state.pullRequests.length, 0);
  assert.equal(openInbox(layout.workspace).applied('implementer:issue:71'), false);

  await runLoop(ctx);
  assert.equal(harness.state.roleRuns, 3);
  assert.equal(harness.state.pushes, 1);
  assert.equal(harness.state.pullRequests.length, 1);
  assert.equal(openInbox(layout.workspace).applied('implementer:issue:71'), true);
});

test('runImplementerPullRequest returns early for blank or non-string workspace', async (t) => {
  const layout = pinLayout(t);
  const harness = makeHarness(layout, 80, 79);
  let getIssueCalls = 0;
  harness.forge.getIssue = async () => {
    getIssueCalls += 1;
    return null;
  };

  for (const workspace of ['', '   ', '\t\n', '\0', 'has\0nul', '  \0  ', null, undefined, 123]) {
    await runImplementerPullRequest(
      {
        workspace,
        entryPath: layout.entryPath,
        settings: SETTINGS,
        forge: harness.forge,
        git: harness.git,
        spawn: harness.spawn,
        native: { run: async () => validResult },
        parentEnv: harness.parentEnv,
      },
      80,
    );
  }

  assert.equal(harness.state.worktreeEnsures, 0);
  assert.equal(getIssueCalls, 0);
  assert.equal(harness.state.roleRuns, 0);
});

test('runImplementerPullRequest trims ctx.workspace when opening inbox and blocking at cap', async (t) => {
  const layout = pinLayout(t);
  const harness = makeHarnessWithSpawn(layout, 81, 80, async (ctx) => {
    ctx.emitStdout('not-json');
    return { code: 0 };
  });
  const settings = structuredClone(SETTINGS);
  settings.limits.implementerAttempts = 1;
  await primeClaim(layout.workspace, 81);

  await runImplementerPullRequest(
    {
      workspace: `  ${layout.workspace}  `,
      entryPath: layout.entryPath,
      settings,
      forge: harness.forge,
      git: harness.git,
      spawn: harness.spawn,
      native: { run: async () => validResult },
      parentEnv: harness.parentEnv,
    },
    81,
  );

  const inbox = openInbox(layout.workspace);
  assert.ok(inbox.row('block:implementer:81'));
  assert.equal(inbox.applied('implementer:issue:81'), true);
  assert.equal(harness.state.issues.get(81).labels.includes('ss:blocked'), true);
});

test('runImplementerPullRequest returns early for invalid issueNumber', async (t) => {
  const layout = pinLayout(t);
  const harness = makeHarness(layout, 82, 81);
  let getIssueCalls = 0;
  harness.forge.getIssue = async () => {
    getIssueCalls += 1;
    return null;
  };
  const ctx = {
    workspace: layout.workspace,
    entryPath: layout.entryPath,
    settings: SETTINGS,
    forge: harness.forge,
    git: harness.git,
    spawn: harness.spawn,
    native: { run: async () => validResult },
    parentEnv: harness.parentEnv,
  };

  for (const badIssue of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, Number.MAX_SAFE_INTEGER + 1, null, '12', false]) {
    await runImplementerPullRequest(ctx, badIssue);
  }

  assert.equal(harness.state.worktreeEnsures, 0);
  assert.equal(getIssueCalls, 0);
  assert.equal(harness.state.roleRuns, 0);
});

test('runImplementerPullRequest fails closed for explicit invalid implementerAttempts without running or blocking', async (t) => {
  const layout = pinLayout(t);
  const harness = makeHarness(layout, 90, 89);
  let getIssueCalls = 0;
  harness.forge.getIssue = async () => {
    getIssueCalls += 1;
    return harness.state.issues.get(90);
  };
  await primeClaim(layout.workspace, 90);
  const badCaps = [
    0,
    -1,
    2.9,
    Number.NaN,
    Number.POSITIVE_INFINITY,
    Number.NEGATIVE_INFINITY,
    Number.MAX_SAFE_INTEGER + 1,
    null,
    '3',
    true,
  ];
  for (const rawCap of badCaps) {
    const settings = structuredClone(SETTINGS);
    settings.limits.implementerAttempts = rawCap;
    await runImplementerPullRequest(
      {
        workspace: layout.workspace,
        entryPath: layout.entryPath,
        settings,
        forge: harness.forge,
        git: harness.git,
        spawn: harness.spawn,
        native: { run: async () => validResult },
        parentEnv: harness.parentEnv,
      },
      90,
    );
  }

  assert.equal(harness.state.worktreeEnsures, 0);
  assert.equal(getIssueCalls, 0);
  assert.equal(harness.state.roleRuns, 0);
  assert.equal(harness.state.pushes, 0);
  assert.equal(harness.state.issues.get(90).labels.includes('ss:blocked'), false);
  assert.equal(openInbox(layout.workspace).row('block:implementer:90'), undefined);
});

test('runImplementerPullRequest defaults omitted implementerAttempts to the shipped cap', async (t) => {
  const layout = pinLayout(t);
  const issueNumber = 91;
  const harness = makeHarnessWithSpawn(layout, issueNumber, 89, async (ctx) => {
    ctx.emitStdout('not-json');
    return { code: 0 };
  });
  const settings = structuredClone(SETTINGS);
  delete settings.limits.implementerAttempts;
  await primeClaim(layout.workspace, issueNumber);
  const inbox = openInbox(layout.workspace);
  inbox.append({ id: 'implementer:fail:91:1', kind: 'implementer_fail', body: { issue: issueNumber } });
  inbox.append({ id: 'implementer:fail:91:2', kind: 'implementer_fail', body: { issue: issueNumber } });

  await runImplementerPullRequest(
    {
      workspace: layout.workspace,
      entryPath: layout.entryPath,
      settings,
      forge: harness.forge,
      git: harness.git,
      spawn: harness.spawn,
      native: { run: async () => validResult },
      parentEnv: harness.parentEnv,
    },
    issueNumber,
  );

  const after = openInbox(layout.workspace);
  const blockRow = after.row('block:implementer:91');
  assert.ok(blockRow);
  assert.equal(blockRow.body.cap, 3);
  assert.equal(
    after.rows().filter((row) => row.kind === 'implementer_fail' && row.body.issue === issueNumber).length,
    3,
  );
  assert.equal(harness.state.issues.get(issueNumber).labels.includes('ss:blocked'), true);
});

test('runImplementerPullRequest returns early when ensureWorktree returns blank', async (t) => {
  const layout = pinLayout(t);
  const harness = makeHarness(layout, 96, 95);
  let getIssueCalls = 0;
  harness.forge.getIssue = async () => {
    getIssueCalls += 1;
    return harness.state.issues.get(96);
  };
  harness.git.ensureWorktree = async () => {
    harness.state.worktreeEnsures += 1;
    return '   ';
  };
  await primeClaim(layout.workspace, 96);

  await runImplementerPullRequest(
    {
      workspace: layout.workspace,
      entryPath: layout.entryPath,
      settings: SETTINGS,
      forge: harness.forge,
      git: harness.git,
      spawn: harness.spawn,
      native: { run: async () => validResult },
      parentEnv: harness.parentEnv,
    },
    96,
  );

  assert.equal(harness.state.worktreeEnsures, 2);
  assert.equal(getIssueCalls, 0);
  assert.equal(harness.state.roleRuns, 0);
  assert.equal(harness.state.pushes, 0);
});

test('runImplementerPullRequest fails closed when resetToDefaultHead returns an invalid worktree path', async (t) => {
  const layout = pinLayout(t);
  const harness = makeHarness(layout, 97, 96);
  const inbox = openInbox(layout.workspace);
  inbox.append({ id: 'claim:issue:97', kind: 'claim', body: { issue: 97 } });
  inbox.append({ id: 'implementer:reset:97:1', kind: 'implementer_reset', body: { issue: 97, generation: 1 } });

  const badPaths = ['', '   ', '\0', 'wt\0', null, 1, [], {}];
  let resets = 0;
  let getIssueCalls = 0;
  harness.forge.getIssue = async () => {
    getIssueCalls += 1;
    return harness.state.issues.get(97);
  };
  harness.git.ensureWorktree = async () => {
    harness.state.worktreeEnsures += 1;
    mkdirSync(harness.state.worktree, { recursive: true });
    return `  ${harness.state.worktree}  `;
  };
  harness.git.resetToDefaultHead = async () => {
    const value = badPaths[resets];
    resets += 1;
    return value;
  };

  const ctx = {
    workspace: layout.workspace,
    entryPath: layout.entryPath,
    settings: SETTINGS,
    forge: harness.forge,
    git: harness.git,
    spawn: harness.spawn,
    native: { run: async () => validResult },
    parentEnv: harness.parentEnv,
  };
  for (let i = 0; i < badPaths.length; i += 1) {
    await runImplementerPullRequest(ctx, 97);
  }

  assert.equal(resets, badPaths.length);
  assert.equal(getIssueCalls, 0);
  assert.equal(harness.state.roleRuns, 0);
  assert.equal(harness.state.pushes, 0);
  assert.equal(harness.state.pullRequests.length, 0);
  assert.equal(openInbox(layout.workspace).applied('worktree:reset:97:1'), false);
});

test('runImplementerPullRequest updates worktreePath with trimmed non-blank resetToDefaultHead return', async (t) => {
  const layout = pinLayout(t);
  const harness = makeHarness(layout, 98, 97);
  const resetWorktree = join(layout.workspace, 'wt', '98-reset');
  mkdirSync(resetWorktree, { recursive: true });
  const inbox = openInbox(layout.workspace);
  inbox.append({ id: 'claim:issue:98', kind: 'claim', body: { issue: 98 } });
  inbox.append({ id: 'implementer:reset:98:1', kind: 'implementer_reset', body: { issue: 98, generation: 1 } });

  const pushedWorktrees = [];
  harness.git.resetToDefaultHead = async () => `  ${resetWorktree}  `;
  harness.git.pushBranch = async (b, wt) => {
    assert.equal(b, harness.branch);
    pushedWorktrees.push(wt);
    harness.state.pushes += 1;
  };

  await runImplementerPullRequest(
    {
      workspace: layout.workspace,
      entryPath: layout.entryPath,
      settings: SETTINGS,
      forge: harness.forge,
      git: harness.git,
      spawn: harness.spawn,
      native: { run: async () => validResult },
      parentEnv: harness.parentEnv,
    },
    98,
  );

  assert.equal(harness.state.pushes, 1);
  assert.deepEqual(pushedWorktrees, [resetWorktree]);
});

test('runImplementerPullRequest fails closed for nullish or non-plain ctx', async (t) => {
  const layout = pinLayout(t);
  const harness = makeHarness(layout, 121, 120);
  class Box {}
  const boxed = new Box();
  boxed.workspace = layout.workspace;
  boxed.settings = SETTINGS;
  boxed.forge = harness.forge;
  boxed.git = harness.git;
  boxed.spawn = harness.spawn;

  for (const ctx of [null, undefined, 0, 'ctx', [], boxed]) {
    await runImplementerPullRequest(ctx, 121);
  }

  assert.equal(harness.state.worktreeEnsures, 0);
  assert.equal(harness.state.roleRuns, 0);
  assert.equal(harness.state.pushes, 0);
});

test('runImplementerPullRequest fails closed when forge, git, or settings are missing', async (t) => {
  const layout = pinLayout(t);
  const harness = makeHarness(layout, 122, 121);
  let getIssueCalls = 0;
  harness.forge.getIssue = async () => {
    getIssueCalls += 1;
    return harness.state.issues.get(122);
  };
  const settingsNoLimits = structuredClone(SETTINGS);
  delete settingsNoLimits.limits;
  const base = {
    workspace: layout.workspace,
    entryPath: layout.entryPath,
    settings: SETTINGS,
    forge: harness.forge,
    git: harness.git,
    spawn: harness.spawn,
    native: { run: async () => validResult },
    parentEnv: harness.parentEnv,
  };
  const cases = [
    { ...base, forge: undefined },
    { ...base, forge: null },
    { ...base, forge: [] },
    { ...base, forge: { getIssue: harness.forge.getIssue } },
    {
      ...base,
      forge: {
        getIssue: harness.forge.getIssue,
        findPullRequestForBranch: harness.forge.findPullRequestForBranch,
      },
    },
    { ...base, git: undefined },
    { ...base, git: null },
    { ...base, git: [] },
    { ...base, git: { ensureWorktree: harness.git.ensureWorktree } },
    { ...base, settings: undefined },
    { ...base, settings: null },
    { ...base, settings: [] },
    { ...base, settings: settingsNoLimits },
    { ...base, settings: { ...SETTINGS, limits: null } },
    { ...base, settings: { ...SETTINGS, limits: [] } },
  ];

  for (const ctx of cases) {
    await runImplementerPullRequest(ctx, 122);
  }

  assert.equal(harness.state.worktreeEnsures, 0);
  assert.equal(getIssueCalls, 0);
  assert.equal(harness.state.roleRuns, 0);
  assert.equal(harness.state.pushes, 0);
});

test('runImplementerPullRequest fails closed for non-positive cycleDeadlineMs or maxTurns before running', async (t) => {
  const layout = pinLayout(t);
  const harness = makeHarness(layout, 123, 122);
  let getIssueCalls = 0;
  harness.forge.getIssue = async () => {
    getIssueCalls += 1;
    return harness.state.issues.get(123);
  };
  await primeClaim(layout.workspace, 123);
  const ctx = {
    workspace: layout.workspace,
    entryPath: layout.entryPath,
    forge: harness.forge,
    git: harness.git,
    spawn: harness.spawn,
    native: { run: async () => validResult },
    parentEnv: harness.parentEnv,
  };
  const badValues = [0, -1, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, '8', null, undefined];
  for (const bad of badValues) {
    for (const key of ['cycleDeadlineMs', 'maxTurns']) {
      const settings = structuredClone(SETTINGS);
      settings.limits[key] = bad;
      await runImplementerPullRequest({ ...ctx, settings }, 123);
    }
  }

  assert.equal(getIssueCalls, 0);
  assert.equal(harness.state.roleRuns, 0);
  assert.equal(harness.state.pushes, 0);
  assert.equal(harness.state.pullRequests.length, 0);

  const resume = makeHarness(layout, 124, 122);
  const branch = resume.branch;
  const inbox = openInbox(layout.workspace);
  inbox.append({ id: 'claim:issue:124', kind: 'claim', body: { issue: 124 } });
  inbox.append({ id: 'worktree:issue:124', kind: 'worktree', body: { issue: 124, branch } });
  inbox.markApplied('worktree:issue:124');
  inbox.append({ id: 'implementer:issue:124', kind: 'implementer', body: { issue: 124, branch } });
  inbox.markApplied('implementer:issue:124');
  inbox.append({ id: `push:${branch}`, kind: 'push', body: { branch, issue: 124 } });
  inbox.markApplied(`push:${branch}`);
  const resumeSettings = structuredClone(SETTINGS);
  resumeSettings.limits.maxTurns = Number.NaN;
  resumeSettings.limits.cycleDeadlineMs = 0;
  await runImplementerPullRequest(
    {
      workspace: layout.workspace,
      entryPath: layout.entryPath,
      settings: resumeSettings,
      forge: resume.forge,
      git: resume.git,
      spawn: resume.spawn,
      native: { run: async () => { throw new Error('model must not run'); } },
      parentEnv: resume.parentEnv,
    },
    124,
  );
  assert.equal(resume.state.pullRequests.length, 1);
  assert.equal(resume.state.pushes, 0);
});

test('runImplementerPullRequest fails closed when ensureWorktree returns a non-path', async (t) => {
  const layout = pinLayout(t);
  const harness = makeHarness(layout, 125, 124);
  const bad = [null, 0, false, [], {}, '\0', '  \0  ', 'ok\0no'];
  let calls = 0;
  let getIssueCalls = 0;
  harness.git.ensureWorktree = async () => {
    calls += 1;
    return bad[Math.floor((calls - 1) / 2)];
  };
  harness.forge.getIssue = async () => {
    getIssueCalls += 1;
    return harness.state.issues.get(125);
  };
  const ctx = {
    workspace: layout.workspace,
    entryPath: layout.entryPath,
    settings: SETTINGS,
    forge: harness.forge,
    git: harness.git,
    spawn: harness.spawn,
    native: { run: async () => validResult },
    parentEnv: harness.parentEnv,
  };
  for (let i = 0; i < bad.length; i += 1) {
    await runImplementerPullRequest(ctx, 200 + i);
  }

  assert.equal(calls, bad.length * 2);
  assert.equal(getIssueCalls, 0);
  assert.equal(harness.state.roleRuns, 0);
  assert.equal(harness.state.pushes, 0);
});

test('runImplementerPullRequest ignores a non-function resetToDefaultHead', async (t) => {
  const layout = pinLayout(t);
  const harness = makeHarness(layout, 126, 125);
  const inbox = openInbox(layout.workspace);
  inbox.append({ id: 'claim:issue:126', kind: 'claim', body: { issue: 126 } });
  inbox.append({ id: 'implementer:reset:126:1', kind: 'implementer_reset', body: { issue: 126, generation: 1 } });
  harness.git.resetToDefaultHead = 'not-a-function';

  await runImplementerPullRequest(
    {
      workspace: layout.workspace,
      entryPath: layout.entryPath,
      settings: SETTINGS,
      forge: harness.forge,
      git: harness.git,
      spawn: harness.spawn,
      native: { run: async () => validResult },
      parentEnv: harness.parentEnv,
    },
    126,
  );

  assert.equal(harness.state.pushes, 1);
  assert.equal(harness.state.pullRequests.length, 1);
});

test('runImplementerPullRequest fails closed for non-object getIssue results', async (t) => {
  const layout = pinLayout(t);
  const harness = makeHarness(layout, 127, 126);
  const badIssues = [null, undefined, 0, '', 'issue', 1, true, []];
  let calls = 0;
  harness.forge.getIssue = async () => {
    const value = badIssues[calls];
    calls += 1;
    return value;
  };
  await primeClaim(layout.workspace, 127);

  for (let i = 0; i < badIssues.length; i += 1) {
    await runImplementerPullRequest(
      {
        workspace: layout.workspace,
        entryPath: layout.entryPath,
        settings: SETTINGS,
        forge: harness.forge,
        git: harness.git,
        spawn: harness.spawn,
        native: { run: async () => validResult },
        parentEnv: harness.parentEnv,
      },
      127,
    );
  }

  assert.equal(calls, badIssues.length);
  assert.equal(harness.state.roleRuns, 0);
  assert.equal(harness.state.pushes, 0);
  assert.equal(harness.state.pullRequests.length, 0);
});

test('runImplementerPullRequest records a failure when adapter.run returns a non-object', async (t) => {
  const layout = pinLayout(t);
  const badResults = [null, undefined, 0, 'ok', true, [], () => {}];
  for (const [index, bad] of badResults.entries()) {
    const issueNumber = 140 + index;
    const harness = makeHarness(layout, issueNumber, 139);
    const settings = structuredClone(SETTINGS);
    settings.roles.implementer.mode = 'native';
    let runs = 0;
    await primeClaim(layout.workspace, issueNumber);
    await runImplementerPullRequest(
      {
        workspace: layout.workspace,
        entryPath: layout.entryPath,
        settings,
        forge: harness.forge,
        git: harness.git,
        spawn: harness.spawn,
        native: {
          run: async () => {
            runs += 1;
            return bad;
          },
        },
        parentEnv: harness.parentEnv,
      },
      issueNumber,
    );
    assert.equal(runs, 1, `adapter.run calls for ${String(bad)}`);
    const failRow = openInbox(layout.workspace)
      .rows()
      .find((row) => row.kind === INBOX_KIND.implementerFail && row.body.issue === issueNumber);
    assert.ok(failRow, `failure row for ${String(bad)}`);
    assert.equal(failRow.body.status, 'error');
    assert.equal(failRow.body.usage, null);
    assert.equal(harness.state.pushes, 0);
    assert.equal(harness.state.pullRequests.length, 0);
  }
});