import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { createLaneServices } from '../../runtime/lane-host.ts';

const CHECKOUT = '/tmp/checkout';
const ROOT = '/tmp/worktrees';
const SHA = 'a'.repeat(40);

const NON_STRINGS = [
  undefined,
  null,
  0,
  1,
  false,
  true,
  1n,
  Symbol('bad'),
  Object.create(null),
  [],
  {},
  () => 'nope',
];
const BLANK = ['', '   ', '\t', '\n', ' \t '];
const NUL = ['\0', 'bad\0path', ' \0 '];

function throwingToString() {
  return {
    toString() {
      throw new Error('toString should not run');
    },
    valueOf() {
      throw new Error('valueOf should not run');
    },
  };
}

function forgeClient(overrides = {}) {
  return {
    listIssueCards: async () => [{ number: 1, title: 't', body: '', labels: [], state: 'open' }],
    addLabels: async () => {},
    removeLabels: async () => {},
    addComment: async () => {},
    listComments: async () => [{ body: 'hi', createdAt: '2020-01-01T00:00:00Z' }],
    closeIssue: async () => {},
    findPullRequestForBranch: async () => null,
    getPullRequest: async () => null,
    createPullRequest: async () => ({ number: 9 }),
    listCheckRuns: async () => [],
    getFailedCheckLog: async () => 'log',
    rerunWorkflowRun: async () => {},
    squashMergeEmpty: async () => {},
    defaultBranchHead: async () => SHA,
    createIssue: async () => ({ number: 4 }),
    getPullRequestDiff: async () => 'diff',
    ...overrides,
  };
}

function gitClient(overrides = {}) {
  return {
    ensureWorktree: async () => '/wt/1',
    removeWorktree: async () => {},
    pruneWorktrees: async () => 2,
    head: async () => SHA,
    ahead: async () => true,
    changedFiles: async () => ['a.ts'],
    commitAll: async () => SHA,
    diffRange: async () => 'diff',
    pushLaneBranch: async () => {},
    updateFromDefault: async () => ({ status: 'clean', head: SHA }),
    status: async () => ({ dirty: ['a.ts'], stat: '1 file' }),
    porcelainStatus: async () => [' M a.ts'],
    restoreClean: async () => {},
    defaultBranchName: async () => 'main',
    ...overrides,
  };
}

function depsFor(forge, git, seen = {}) {
  return {
    createForgeClient: async (opts) => {
      seen.forge = opts;
      return forge;
    },
    createGitClient: async (opts) => {
      seen.git = opts;
      return git;
    },
  };
}

async function host(forgeOverrides = {}, gitOverrides = {}, env = {}, depsExtra) {
  const forge = forgeClient(forgeOverrides);
  const git = gitClient(gitOverrides);
  const seen = {};
  const services = await createLaneServices(
    CHECKOUT,
    ROOT,
    env,
    depsExtra ?? depsFor(forge, git, seen),
  );
  return { forge: services.forge, git: services.git, rawForge: forge, rawGit: git, seen };
}

async function expectTypeError(fn, pattern) {
  await assert.rejects(fn, (err) => {
    assert.equal(err instanceof TypeError, true, `expected TypeError, got ${err && err.constructor && err.constructor.name}: ${err}`);
    assert.match(err.message, pattern);
    assert.doesNotMatch(err.message, /Cannot convert|Cannot read properties|toString should not run|valueOf should not run/);
    return true;
  });
}

describe('createLaneServices input guards', () => {
  test('trims paths, accepts plain env and process.env, and forwards them', async () => {
    const seen = {};
    const env = { FOO: 'bar' };
    await createLaneServices('  /tmp/checkout  ', '\t/tmp/worktrees\n', env, depsFor(forgeClient(), gitClient(), seen));
    assert.equal(seen.forge.workspace, CHECKOUT);
    assert.equal(seen.git.workspace, CHECKOUT);
    assert.equal(seen.git.worktreesRoot, ROOT);
    assert.equal(seen.forge.env, env);
    assert.equal(seen.git.env, env);

    const seenProcess = {};
    await createLaneServices(CHECKOUT, ROOT, process.env, depsFor(forgeClient(), gitClient(), seenProcess));
    assert.equal(seenProcess.forge.env, process.env);

    const seenMissing = {};
    await createLaneServices(CHECKOUT, ROOT, undefined, depsFor(forgeClient(), gitClient(), seenMissing));
    assert.equal(seenMissing.forge.env, undefined);
    await createLaneServices(CHECKOUT, ROOT, null, depsFor(forgeClient(), gitClient(), seenMissing));
    assert.equal(seenMissing.forge.env, undefined);

    const nullEnv = Object.create(null);
    nullEnv.FOO = 'bar';
    const seenNull = {};
    await createLaneServices(CHECKOUT, ROOT, nullEnv, depsFor(forgeClient(), gitClient(), seenNull));
    assert.equal(seenNull.forge.env, nullEnv);
    assert.equal(seenNull.git.env, nullEnv);
  });

  test('rejects malformed checkout and worktreesRoot before calling factories', async () => {
    let called = 0;
    const deps = {
      createForgeClient: async () => { called += 1; return forgeClient(); },
      createGitClient: async () => { called += 1; return gitClient(); },
    };
    for (const bad of [...NON_STRINGS, ...BLANK, ...NUL, throwingToString()]) {
      await expectTypeError(() => createLaneServices(bad, ROOT, {}, deps), /checkout must be a non-blank string without NUL bytes/);
      await expectTypeError(() => createLaneServices(CHECKOUT, bad, {}, deps), /worktreesRoot must be a non-blank string without NUL bytes/);
    }
    assert.equal(called, 0);
  });

  test('rejects non-plain env, arrays, symbols, and class instances', async () => {
    let called = 0;
    const deps = {
      createForgeClient: async () => { called += 1; return forgeClient(); },
      createGitClient: async () => { called += 1; return gitClient(); },
    };
    const badEnv = [
      1,
      false,
      'env',
      Symbol('env'),
      [],
      ['PATH'],
      new Date(),
      new Map(),
    ];
    for (const env of badEnv) {
      await expectTypeError(() => createLaneServices(CHECKOUT, ROOT, env, deps), /env must be a plain object/);
    }
    assert.equal(called, 0);
  });

  test('validates optional deps and factory return values', async () => {
    await expectTypeError(
      () => createLaneServices(CHECKOUT, ROOT, {}, null),
      /deps must be a plain object/,
    );
    for (const bad of [1, 'deps', Symbol('deps'), Object.create(null), []]) {
      await expectTypeError(() => createLaneServices(CHECKOUT, ROOT, {}, bad), /deps must be a plain object/);
    }
    await expectTypeError(
      () => createLaneServices(CHECKOUT, ROOT, {}, { createGitClient: async () => gitClient() }),
      /deps.createForgeClient must be a function/,
    );
    await expectTypeError(
      () => createLaneServices(CHECKOUT, ROOT, {}, {
        createForgeClient: async () => forgeClient(),
        createGitClient: 'nope',
      }),
      /deps.createGitClient must be a function/,
    );
    const throwingGetter = {};
    Object.defineProperty(throwingGetter, 'createForgeClient', {
      get() { throw Object.create(null); },
    });
    await expectTypeError(
      () => createLaneServices(CHECKOUT, ROOT, {}, throwingGetter),
      /cannot read createForgeClient/,
    );
    let gitCalled = 0;
    await expectTypeError(
      () => createLaneServices(CHECKOUT, ROOT, {}, {
        createForgeClient: async () => Symbol('gh'),
        createGitClient: async () => { gitCalled += 1; return gitClient(); },
      }),
      /createForgeClient must return an object/,
    );
    assert.equal(gitCalled, 0);
    await expectTypeError(
      () => createLaneServices(CHECKOUT, ROOT, {}, {
        createForgeClient: async () => forgeClient(),
        createGitClient: async () => null,
      }),
      /createGitClient must return an object/,
    );
    await expectTypeError(
      () => createLaneServices(CHECKOUT, ROOT, {}, {
        createForgeClient: async () => [],
        createGitClient: async () => gitClient(),
      }),
      /createForgeClient must return an object/,
    );
  });
});

describe('lane forge and git delegation', () => {
  test('forwards valid calls and return values', async () => {
    const calls = [];
    const note = (name) => async (...args) => {
      calls.push([name, args]);
      return name;
    };
    const status = { dirty: ['a.ts'], stat: '1 file' };
    const updated = { status: 'conflict', head: SHA };
    const issues = [{ number: 7, title: 't', body: 'b', labels: [], state: 'open' }];
    const comments = [{ body: 'c', createdAt: 't' }];
    const { forge, git } = await host({
      listIssueCards: async () => issues,
      addLabels: note('addLabels'),
      removeLabels: note('removeLabels'),
      addComment: note('comment'),
      listComments: async (issue) => { calls.push(['listComments', [issue]]); return comments; },
      closeIssue: note('close'),
      createPullRequest: async (input) => { calls.push(['openPull', [input]]); return { number: 9 }; },
      getFailedCheckLog: async (runId) => { calls.push(['failedLog', [runId]]); return 'log'; },
      rerunWorkflowRun: note('rerun'),
      squashMergeEmpty: note('merge'),
      defaultBranchHead: async () => SHA,
      createIssue: async (input) => { calls.push(['createIssue', [input]]); return { number: 4 }; },
      getPullRequestDiff: async (pr) => { calls.push(['diff', [pr]]); return 'pr-diff'; },
    }, {
      ensureWorktree: async (...args) => { calls.push(['ensure', args]); return '/wt/3'; },
      removeWorktree: async (...args) => { calls.push(['remove', args]); },
      pruneWorktrees: async (set) => { calls.push(['prune', [set]]); return 2; },
      head: async (worktree) => { calls.push(['head', [worktree]]); return SHA; },
      ahead: async (...args) => { calls.push(['ahead', args]); return true; },
      changedFiles: async (...args) => { calls.push(['changed', args]); return ['a.ts']; },
      commitAll: async (...args) => { calls.push(['commit', args]); return SHA; },
      diffRange: async (...args) => { calls.push(['gitDiff', args]); return 'range'; },
      pushLaneBranch: async (...args) => { calls.push(['push', args]); },
      updateFromDefault: async (worktree) => { calls.push(['update', [worktree]]); return updated; },
      status: async () => status,
      porcelainStatus: async () => [' M a.ts'],
      restoreClean: async (...args) => { calls.push(['restore', args]); },
      defaultBranchName: async () => 'trunk',
    });

    assert.equal(await forge.listIssues(), issues);
    await forge.addLabels(3, ['ss:wip']);
    await forge.removeLabels(3, ['ss:blocked']);
    await forge.comment(3, '');
    assert.deepEqual(await forge.listComments(3), comments);
    await forge.closeIssue(3);
    assert.deepEqual(await forge.openPull({ branch: ' ss/3 ', title: 'T', body: '' }), { number: 9 });
    assert.equal(await forge.failedLog('123'), 'log');
    await forge.rerunWorkflowRun('123');
    await forge.merge(9);
    assert.equal(await forge.defaultHead(), SHA);
    assert.equal(await forge.defaultBranch(), 'trunk');
    assert.deepEqual(await forge.createIssue({ title: 'T', body: '', labels: ['ss:ready'] }), { number: 4 });
    assert.equal(await forge.diff(9), 'pr-diff');

    assert.equal(await git.ensureWorktree(3, 'ss/3'), '/wt/3');
    await git.removeWorktree(3);
    await git.removeWorktree(3, 'ss/3');
    const active = new Set([3, Number.MAX_SAFE_INTEGER]);
    assert.equal(await git.pruneWorktrees(active), 2);
    assert.equal(await git.head('/wt'), SHA);
    assert.equal(await git.ahead('/wt', 'origin/main'), true);
    assert.deepEqual(await git.changedFiles('/wt', 'origin/main'), ['a.ts']);
    assert.equal(await git.commitAll('/wt', 'ss: fix'), SHA);
    assert.equal(await git.diff('/wt', 'origin/main'), 'range');
    await git.pushLane('ss/3', '/wt');
    assert.equal(await git.updateFromDefault('/wt'), updated);
    assert.equal(await git.status('/wt'), status);
    assert.deepEqual(await git.porcelainStatus('/wt'), [' M a.ts']);
    await git.restoreClean('/wt', null);
    await git.restoreClean('/wt', undefined);
    await git.restoreClean('/wt', SHA);

    assert.deepEqual(calls.find((entry) => entry[0] === 'openPull')[1][0], { branch: ' ss/3 ', title: 'T', body: '' });
    assert.equal(calls.find((entry) => entry[0] === 'prune')[1][0], active);
    assert.deepEqual(calls.find((entry) => entry[0] === 'remove')[1], [3, undefined]);
  });

  test('rejects malformed issue and pr numbers and invalid strings before forwarding', async () => {
    let called = 0;
    const boom = async () => { called += 1; };
    const { forge, git } = await host({
      addLabels: boom,
      removeLabels: boom,
      addComment: boom,
      listComments: boom,
      closeIssue: boom,
      createPullRequest: boom,
      getFailedCheckLog: boom,
      rerunWorkflowRun: boom,
      squashMergeEmpty: boom,
      createIssue: boom,
      getPullRequestDiff: boom,
    }, {
      ensureWorktree: boom,
      removeWorktree: boom,
      pruneWorktrees: boom,
      head: boom,
      ahead: boom,
      changedFiles: boom,
      commitAll: boom,
      diffRange: boom,
      pushLaneBranch: boom,
      updateFromDefault: boom,
      status: boom,
      porcelainStatus: boom,
      restoreClean: boom,
    });
    const badNumbers = [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, Number.MAX_SAFE_INTEGER + 1, '1', ...NON_STRINGS.filter((value) => value !== 1), throwingToString()];
    const badStrings = [...NON_STRINGS, ...BLANK, ...NUL, throwingToString()];
    for (const bad of badNumbers) {
      await expectTypeError(() => forge.addLabels(bad, ['ok']), /issue must be a positive safe integer/);
      await expectTypeError(() => forge.removeLabels(bad, ['ok']), /issue must be a positive safe integer/);
      await expectTypeError(() => forge.comment(bad, 'body'), /issue must be a positive safe integer/);
      await expectTypeError(() => forge.listComments(bad), /issue must be a positive safe integer/);
      await expectTypeError(() => forge.closeIssue(bad), /issue must be a positive safe integer/);
      await expectTypeError(() => forge.merge(bad), /pr must be a positive safe integer/);
      await expectTypeError(() => forge.diff(bad), /pr must be a positive safe integer/);
      await expectTypeError(() => git.ensureWorktree(bad, 'ss/1'), /issue must be a positive safe integer/);
      await expectTypeError(() => git.removeWorktree(bad), /issue must be a positive safe integer/);
    }
    for (const bad of badStrings) {
      if (!Array.isArray(bad)) {
        await expectTypeError(() => forge.addLabels(1, bad), /labels must be an array/);
      }
      await expectTypeError(() => forge.removeLabels(1, ['ok', bad]), /labels\[1\] must be a non-blank string without NUL bytes/);
      if (typeof bad !== 'string' || bad.includes('\0')) {
        await expectTypeError(() => forge.comment(1, bad), /body must be a string without NUL bytes/);
      }
      await expectTypeError(() => forge.failedLog(bad), /runId must be a non-blank string without NUL bytes/);
      await expectTypeError(() => forge.rerunWorkflowRun(bad), /runId must be a non-blank string without NUL bytes/);
      if (bad === null || typeof bad !== 'object' || Array.isArray(bad) || Object.getPrototypeOf(bad) !== Object.prototype) {
        await expectTypeError(() => forge.openPull(bad), /openPull input must be a plain object/);
        await expectTypeError(() => forge.createIssue(bad), /createIssue input must be a plain object/);
      }
      await expectTypeError(() => git.ensureWorktree(1, bad), /branch must be a non-blank string without NUL bytes/);
      if (bad !== undefined) {
        await expectTypeError(() => git.removeWorktree(1, bad), /branch must be a non-blank string without NUL bytes/);
      }
      await expectTypeError(() => git.head(bad), /worktree must be a non-blank string without NUL bytes/);
      await expectTypeError(() => git.ahead('/wt', bad), /baseRef must be a non-blank string without NUL bytes/);
      await expectTypeError(() => git.ahead(bad, 'main'), /worktree must be a non-blank string without NUL bytes/);
      await expectTypeError(() => git.changedFiles('/wt', bad), /baseRef must be a non-blank string without NUL bytes/);
      await expectTypeError(() => git.commitAll('/wt', bad), /message must be a non-blank string without NUL bytes/);
      await expectTypeError(() => git.commitAll(bad, 'msg'), /worktree must be a non-blank string without NUL bytes/);
      await expectTypeError(() => git.diff(bad, 'main'), /worktree must be a non-blank string without NUL bytes/);
      await expectTypeError(() => git.diff('/wt', bad), /baseRef must be a non-blank string without NUL bytes/);
      await expectTypeError(() => git.pushLane(bad, '/wt'), /branch must be a non-blank string without NUL bytes/);
      await expectTypeError(() => git.pushLane('ss/1', bad), /worktree must be a non-blank string without NUL bytes/);
      await expectTypeError(() => git.updateFromDefault(bad), /worktree must be a non-blank string without NUL bytes/);
      await expectTypeError(() => git.status(bad), /worktree must be a non-blank string without NUL bytes/);
      await expectTypeError(() => git.porcelainStatus(bad), /worktree must be a non-blank string without NUL bytes/);
      await expectTypeError(() => git.restoreClean(bad, SHA), /worktree must be a non-blank string without NUL bytes/);
    }
    for (const bad of [1, Symbol('head'), Object.create(null), [], throwingToString(), 'sha\0']) {
      await expectTypeError(() => git.restoreClean('/wt', bad), /head must be a string without NUL bytes/);
    }
    await expectTypeError(() => forge.addLabels(1, ['ok\0']), /labels\[0\] must be a non-blank string without NUL bytes/);
    await expectTypeError(() => forge.addLabels(1, ['   ']), /labels\[0\] must be a non-blank string without NUL bytes/);
    await expectTypeError(() => forge.openPull({ branch: ' ', title: 'T', body: '' }), /branch must be a non-blank string without NUL bytes/);
    await expectTypeError(() => forge.openPull({ branch: 'ss/1', title: 'T\0', body: '' }), /title must be a non-blank string without NUL bytes/);
    await expectTypeError(() => forge.openPull({ branch: 'ss/1', title: 'T', body: 1 }), /body must be a string without NUL bytes/);
    await expectTypeError(() => forge.openPull(Object.create({ branch: 'ss/1', title: 'T', body: '' })), /openPull input must be a plain object/);
    await expectTypeError(
      () => forge.createIssue({ title: 'T', body: 'b', labels: Object.create(null) }),
      /labels must be an array/,
    );
    for (const bad of [null, undefined, 1, '1', Symbol('set'), Object.create(null), [], new Set([0]), new Set(['1']), new Set([1.5]), new Set([Symbol('n')])]) {
      await expectTypeError(() => git.pruneWorktrees(bad), /activeIssues/);
    }
    assert.equal(called, 0);
  });
});

describe('laneForge.findPull', () => {
  test('maps a valid hit and pull, including string mergeable and nullish fallbacks', async () => {
    const calls = [];
    const { forge } = await host({
      findPullRequestForBranch: async (branch) => {
        calls.push(['hit', branch]);
        return { number: 12, headSha: SHA };
      },
      getPullRequest: async (number) => {
        calls.push(['pr', number]);
        return {
          headSha: `${SHA.slice(0, 39)}b`,
          body: 'hello',
          merged: false,
          mergeable: 'CONFLICTING',
          mergeStateStatus: 'DIRTY',
        };
      },
    });
    assert.deepEqual(await forge.findPull('  ss/12  '), {
      number: 12,
      branch: '  ss/12  ',
      headSha: `${SHA.slice(0, 39)}b`,
      merged: false,
      body: 'hello',
      mergeable: 'CONFLICTING',
      mergeStateStatus: 'DIRTY',
    });
    assert.deepEqual(calls, [['hit', '  ss/12  '], ['pr', 12]]);

    const nullProto = Object.create(null);
    nullProto.number = 4;
    nullProto.headSha = SHA;
    const { forge: nullForge } = await host({
      findPullRequestForBranch: async () => nullProto,
      getPullRequest: async () => {
        const pr = Object.create(null);
        pr.merged = true;
        pr.body = '';
        pr.mergeable = false;
        return pr;
      },
    });
    assert.deepEqual(await nullForge.findPull('ss/4'), {
      number: 4,
      branch: 'ss/4',
      headSha: SHA,
      merged: true,
      body: '',
      mergeable: false,
    });

    const { forge: missing } = await host({
      findPullRequestForBranch: async () => ({ number: 5, headSha: SHA }),
      getPullRequest: async () => ({ merged: null, body: null, headSha: null, mergeable: null, mergeStateStatus: null }),
    });
    assert.deepEqual(await missing.findPull('ss/5'), {
      number: 5,
      branch: 'ss/5',
      headSha: SHA,
      merged: false,
      body: '',
    });

    const { forge: none } = await host({
      findPullRequestForBranch: async () => null,
      getPullRequest: async () => { throw new Error('should not fetch'); },
    });
    assert.equal(await none.findPull('ss/9'), null);
    const { forge: undef } = await host({ findPullRequestForBranch: async () => undefined });
    assert.equal(await undef.findPull('ss/9'), null);
  });

  test('rejects malformed branch, hits, and pull payloads', async () => {
    let fetched = 0;
    const { forge } = await host({
      findPullRequestForBranch: async () => { fetched += 1; return { number: 1, headSha: SHA }; },
      getPullRequest: async () => ({ headSha: SHA, body: '', merged: false }),
    });
    for (const bad of [...NON_STRINGS, ...BLANK, ...NUL, throwingToString()]) {
      await expectTypeError(() => forge.findPull(bad), /branch must be a non-blank string without NUL bytes/);
    }
    assert.equal(fetched, 0);

    const badHits = [
      1,
      'hit',
      false,
      Symbol('hit'),
      [],
      Object.create(null),
      throwingToString(),
      { number: 0 },
      { number: -1 },
      { number: 1.5 },
      { number: Number.NaN },
      { number: Number.MAX_SAFE_INTEGER + 1 },
      { number: '1' },
      { number: null },
      {},
      { headSha: SHA },
    ];
    for (const hit of badHits) {
      let got = 0;
      const { forge: bad } = await host({
        findPullRequestForBranch: async () => hit,
        getPullRequest: async () => { got += 1; return null; },
      });
      await expectTypeError(
        () => bad.findPull('ss/1'),
        /findPullRequestForBranch (payload must be an object|number must be a positive safe integer)/,
      );
      assert.equal(got, 0);
    }

    const badPulls = [
      ['object', 1, /getPullRequest payload must be an object/],
      ['object', 'pr', /getPullRequest payload must be an object/],
      ['object', Symbol('pr'), /getPullRequest payload must be an object/],
      ['object', [], /getPullRequest payload must be an object/],
      ['object', new Date(), /getPullRequest payload must be an object/],
      ['head', { headSha: 1, body: '', merged: false }, /getPullRequest headSha must be a non-blank string without NUL bytes/],
      ['head', { headSha: 'sha\0', body: '', merged: false }, /getPullRequest headSha must be a non-blank string without NUL bytes/],
      ['head', { headSha: '   ', body: '', merged: false }, /getPullRequest headSha must be a non-blank string without NUL bytes/],
      ['body', { headSha: SHA, body: 1, merged: false }, /getPullRequest body must be a string without NUL bytes/],
      ['body', { headSha: SHA, body: 'a\0', merged: false }, /getPullRequest body must be a string without NUL bytes/],
      ['merged', { headSha: SHA, body: '', merged: 'yes' }, /getPullRequest merged must be a boolean/],
      ['merged', { headSha: SHA, body: '', merged: 1 }, /getPullRequest merged must be a boolean/],
      ['merged', { headSha: SHA, body: '', merged: Symbol('m') }, /getPullRequest merged must be a boolean/],
      ['mergeable', { headSha: SHA, body: '', merged: false, mergeable: 1 }, /getPullRequest mergeable must be a boolean or string/],
      ['mergeable', { headSha: SHA, body: '', merged: false, mergeable: Object.create(null) }, /getPullRequest mergeable must be a boolean or string/],
      ['mergeable', { headSha: SHA, body: '', merged: false, mergeable: 'bad\0' }, /getPullRequest mergeable must be a boolean or string/],
      ['status', { headSha: SHA, body: '', merged: false, mergeStateStatus: 1 }, /getPullRequest mergeStateStatus must be a string without NUL bytes/],
      ['status', { headSha: SHA, body: '', merged: false, mergeStateStatus: 'DIRTY\0' }, /getPullRequest mergeStateStatus must be a string without NUL bytes/],
      ['status', { headSha: SHA, body: '', merged: false, mergeStateStatus: Symbol('s') }, /getPullRequest mergeStateStatus must be a string without NUL bytes/],
    ];
    for (const [, payload, pattern] of badPulls) {
      const { forge: bad } = await host({
        findPullRequestForBranch: async () => ({ number: 2, headSha: SHA }),
        getPullRequest: async () => payload,
      });
      await expectTypeError(() => bad.findPull('ss/2'), pattern);
    }

    const { forge: noSha } = await host({
      findPullRequestForBranch: async () => ({ number: 2 }),
      getPullRequest: async () => null,
    });
    await expectTypeError(() => noSha.findPull('ss/2'), /findPullRequestForBranch headSha must be a non-blank string without NUL bytes/);
  });
});

describe('laneForge.checks', () => {
  test('maps valid rows and omits absent optional fields', async () => {
    const row = {
      name: 'check',
      status: 'completed',
      conclusion: 'failure',
      runId: '11',
      jobId: '22',
      workflowRunId: '33',
      runnerName: null,
      stepsCount: 0,
    };
    let seen;
    const { forge } = await host({
      listCheckRuns: async (sha) => {
        seen = sha;
        return [row, { name: 'queued', status: 'queued' }];
      },
    });
    assert.deepEqual(await forge.checks(`  ${SHA}  `), [
      row,
      { name: 'queued', status: 'queued', conclusion: null },
    ]);
    assert.equal(seen, `  ${SHA}  `);
  });

  test('rejects malformed sha, non-array payloads, bad rows, and bad optional fields', async () => {
    let called = 0;
    const { forge } = await host({
      listCheckRuns: async () => { called += 1; return []; },
    });
    for (const bad of [...NON_STRINGS, ...BLANK, ...NUL, throwingToString()]) {
      await expectTypeError(() => forge.checks(bad), /sha must be a non-blank string without NUL bytes/);
    }
    assert.equal(called, 0);

    for (const payload of [null, undefined, {}, Object.create(null), Symbol('runs'), '[]', 1, throwingToString()]) {
      const { forge: bad } = await host({ listCheckRuns: async () => payload });
      await expectTypeError(() => bad.checks(SHA), /listCheckRuns payload must be an array/);
    }
    for (const row of [null, undefined, 'run', 1, [], Symbol('run'), new Date()]) {
      const { forge: bad } = await host({ listCheckRuns: async () => [row] });
      await expectTypeError(() => bad.checks(SHA), /check run must be an object/);
    }
    {
      const { forge: bad } = await host({ listCheckRuns: async () => [Object.create(null)] });
      await expectTypeError(() => bad.checks(SHA), /check run name must be a non-blank string without NUL bytes/);
    }
    const base = { name: 'check', status: 'completed', conclusion: 'success' };
    const badRows = [
      [{ ...base, name: '  ' }, /check run name must be a non-blank string without NUL bytes/],
      [{ ...base, name: 'a\0' }, /check run name must be a non-blank string without NUL bytes/],
      [{ ...base, name: 1 }, /check run name must be a non-blank string without NUL bytes/],
      [{ ...base, status: 'pending' }, /check run status must be queued, in_progress, or completed/],
      [{ ...base, status: Symbol('s') }, /check run status must be queued, in_progress, or completed/],
      [{ ...base, conclusion: 'nope' }, /check run conclusion must be a known conclusion or null/],
      [{ ...base, conclusion: 1 }, /check run conclusion must be a known conclusion or null/],
      [{ ...base, runId: 1 }, /check run runId must be a non-blank string without NUL bytes/],
      [{ ...base, runId: ' \0 ' }, /check run runId must be a non-blank string without NUL bytes/],
      [{ ...base, jobId: 9 }, /check run jobId must be a non-blank string without NUL bytes/],
      [{ ...base, jobId: Object.create(null) }, /check run jobId must be a non-blank string without NUL bytes/],
      [{ ...base, jobId: '' }, /check run jobId must be a non-blank string without NUL bytes/],
      [{ ...base, workflowRunId: Symbol('w') }, /check run workflowRunId must be a non-blank string without NUL bytes/],
      [{ ...base, runnerName: 1 }, /check run runnerName must be a string or null/],
      [{ ...base, runnerName: 'run\0' }, /check run runnerName must be a string or null/],
      [{ ...base, runnerName: Object.create(null) }, /check run runnerName must be a string or null/],
      [{ ...base, stepsCount: -1 }, /check run stepsCount must be a non-negative safe integer/],
      [{ ...base, stepsCount: 1.5 }, /check run stepsCount must be a non-negative safe integer/],
      [{ ...base, stepsCount: Number.NaN }, /check run stepsCount must be a non-negative safe integer/],
      [{ ...base, stepsCount: '0' }, /check run stepsCount must be a non-negative safe integer/],
      [{ ...base, stepsCount: Symbol('n') }, /check run stepsCount must be a non-negative safe integer/],
    ];
    for (const [row, pattern] of badRows) {
      const { forge: bad } = await host({ listCheckRuns: async () => [row] });
      await expectTypeError(() => bad.checks(SHA), pattern);
    }
  });
});
