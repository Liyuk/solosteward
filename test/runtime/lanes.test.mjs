import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runLaneCycle, runProjectCycle } from '../../runtime/lanes.ts';
import { defaultProjectConfig } from '../../runtime/project-config.ts';
import { emptyState, pendingPinPath, projectDir } from '../../runtime/registry.ts';

const BAD_DEPS = [null, undefined, 0, 1, '', 'deps', true, false, Symbol('deps'), []];
const BAD_STRINGS = [undefined, null, '', '   ', '\t\n', 'bad\0path', '\0', 1, true, Symbol('text'), Object.create(null), []];
const BAD_ISSUES = [undefined, null, 0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, Number.MAX_SAFE_INTEGER + 1, '7', true, Symbol('issue'), Object.create(null)];
const BAD_NOW = [
  () => Number.NaN,
  () => Number.POSITIVE_INFINITY,
  () => Number.NEGATIVE_INFINITY,
  () => 1e20,
  () => -1e20,
  () => Symbol('now'),
  () => Object.create(null),
  () => { throw new RangeError('clock'); },
  () => { throw Symbol('clock'); },
  () => { throw Object.create(null); },
];

function makeConfig() {
  const config = defaultProjectConfig('acme__demo', 'main');
  config.checkCommand = 'npm test';
  config.lanes = 1;
  config.maxFixRounds = 3;
  config.requiredChecks = ['ci'];
  config.sensitivePaths = [];
  for (const name of ['implementer', 'reviewer', 'fixer', 'splitter']) {
    config.roles[name] = { harness: 'command', model: 'fake-model', command: 'fake-harness', effort: 'low' };
  }
  return config;
}

function freshState(lanes = 1) {
  const state = emptyState(lanes);
  state.usageCheckedAt = new Date().toISOString();
  state.usageCache = null;
  return state;
}

function issue(number, extra = {}) {
  return {
    number,
    title: `Issue ${number}`,
    body: '',
    labels: ['ss:go'],
    state: 'open',
    ...extra,
  };
}

function forge(issues = [], extra = {}) {
  return {
    async listIssues() { return issues; },
    async addLabels(_n, labels) {
      for (const row of issues) {
        if (!Array.isArray(row.labels)) row.labels = [];
        for (const label of labels) if (!row.labels.includes(label)) row.labels.push(label);
      }
    },
    async removeLabels() {},
    async comment() {},
    async listComments() { return []; },
    async closeIssue() {},
    async findPull() { return null; },
    async openPull() { return { number: 1 }; },
    async checks() { return []; },
    async failedLog() { return ''; },
    async merge() {},
    async defaultBranch() { return 'main'; },
    async defaultHead() { return 'base'; },
    async createIssue() { return { number: 99 }; },
    async diff() { return ''; },
    ...extra,
  };
}

function baseDeps(overrides = {}) {
  return {
    config: makeConfig(),
    state: freshState(),
    save: async () => {},
    forge: forge(),
    git: { async head() { return 'sha-1'; } },
    ...overrides,
  };
}

test('runLaneCycle claims a valid open issue and ignores a fresh pin', async () => {
  const row = issue(1806);
  const state = freshState();
  const result = await runLaneCycle(baseDeps({
    state,
    forge: forge([row]),
    log() {},
  }));
  assert.deepEqual(result, { restart: false });
  assert.equal(state.lanes[0].issue, 1806);
  assert.equal(state.lanes[0].alive, false);
});

test('runLaneCycle rejects nullish, non-object, array, and symbol deps without throwing', async () => {
  for (const deps of BAD_DEPS) {
    assert.deepEqual(await runLaneCycle(deps), { restart: false });
    assert.deepEqual(await runProjectCycle(deps), { restart: false });
  }
  const bare = Object.create(null);
  assert.deepEqual(await runLaneCycle(bare), { restart: false });
  assert.deepEqual(await runProjectCycle(bare), { restart: false });
});

test('runLaneCycle accepts a null-prototype deps object with valid fields', async () => {
  const row = issue(42);
  const state = freshState();
  const deps = Object.create(null);
  Object.assign(deps, baseDeps({ state, forge: forge([row]) }));
  const result = await runLaneCycle(deps);
  assert.deepEqual(result, { restart: false });
  assert.equal(state.lanes[0].issue, 42);
});

test('runLaneCycle skips malformed lanes and still claims onto a valid lane', async () => {
  const state = freshState();
  const valid = state.lanes[0];
  state.lanes = [null, undefined, 1, 'lane', Symbol('lane'), [], true, valid];
  const row = issue(9);
  await runLaneCycle(baseDeps({ state, forge: forge([row]) }));
  assert.equal(valid.issue, 9);
  assert.equal(state.lanes[0], null);
});

test('runLaneCycle treats a non-array lanes payload as no lanes', async () => {
  for (const lanes of [null, undefined, {}, 'lanes', 1, Symbol('lanes'), Object.create(null)]) {
    const state = freshState();
    state.lanes = lanes;
    const result = await runLaneCycle(baseDeps({
      state,
      forge: forge([issue(3)]),
    }));
    assert.deepEqual(result, { restart: false });
  }
});

test('runLaneCycle ignores non-function callbacks and throwing or out-of-range clocks', async () => {
  const callbacks = [null, undefined, 1, 'fn', true, Symbol('fn'), Object.create(null), []];
  for (const bad of callbacks) {
    const state = freshState();
    const result = await runLaneCycle(baseDeps({
      state,
      save: bad,
      log: bad,
      now: bad,
      beforeClaim: bad,
      createHarness: bad,
      installPin: bad,
      crashAfter: bad,
      forge: forge([issue(4)]),
    }));
    assert.deepEqual(result, { restart: false });
    assert.equal(state.lanes[0].issue, 4);
  }
  for (const now of BAD_NOW) {
    const state = freshState();
    const before = Date.now();
    await runLaneCycle(baseDeps({
      state,
      now,
      forge: forge([issue(5, { labels: ['ss:go'] })]),
    }));
    const started = Date.parse(state.lanes[0].startedAt);
    assert.equal(Number.isFinite(started), true);
    assert.equal(started >= before - 1000, true);
    assert.equal(state.lanes[0].issue, 5);
  }
});

test('runLaneCycle skips claims for non-string, blank, and NUL check commands', async () => {
  for (const checkCommand of BAD_STRINGS) {
    const config = makeConfig();
    config.checkCommand = checkCommand;
    const state = freshState();
    const logs = [];
    let labels = 0;
    await runLaneCycle(baseDeps({
      config,
      state,
      log(line) { logs.push(line); },
      forge: forge([issue(6)], { async addLabels() { labels += 1; } }),
    }));
    assert.equal(state.lanes[0].issue, null);
    assert.equal(labels, 0);
    assert.equal(logs.includes('skipping claims: check command is empty'), true);
  }
});

test('runLaneCycle does not trim or persist blank, NUL, non-string pins or unsafe pin issues', async () => {
  const root = await mkdtemp(join(tmpdir(), 'ss-lanes-pin-'));
  try {
    for (const pendingPin of BAD_STRINGS) {
      const state = freshState();
      state.pendingPin = pendingPin;
      state.pendingPinIssue = 8;
      const config = makeConfig();
      config.pinAfterMerge = true;
      const installed = [];
      const result = await runLaneCycle(baseDeps({
        config,
        state,
        home: root,
        slug: 'acme__demo',
        installPin: async (sha) => { installed.push(sha); },
      }));
      assert.deepEqual(result, { restart: false });
      assert.deepEqual(installed, []);
      assert.equal(state.pendingPin, pendingPin);
      assert.equal(state.pendingPinIssue, 8);
    }

    const state = freshState();
    state.pendingPin = '  abcdef  ';
    state.pendingPinIssue = Number.MAX_SAFE_INTEGER + 2;
    const config = makeConfig();
    config.pinAfterMerge = true;
    const installed = [];
    const result = await runLaneCycle(baseDeps({
      config,
      state,
      home: root,
      slug: 'bad slug',
      installPin: async (sha) => { installed.push(sha); },
    }));
    assert.deepEqual(result, { restart: true });
    assert.deepEqual(installed, ['abcdef']);
    assert.equal(state.pendingPin, null);
    assert.equal(state.pendingPinIssue, null);

    const pinned = freshState();
    pinned.pendingPin = 'feedface';
    pinned.pendingPinIssue = 11;
    const wrote = [];
    await runLaneCycle(baseDeps({
      config,
      state: pinned,
      home: root,
      slug: 'acme__demo',
      installPin: async (sha) => { wrote.push(sha); },
    }));
    assert.deepEqual(wrote, ['feedface']);
    const file = await readFile(pendingPinPath(root), 'utf8');
    assert.match(file, /feedface/);
    assert.match(file, /acme__demo/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('runLaneCycle does not construct state paths from blank, NUL, or non-string home and slug', async () => {
  for (const home of BAD_STRINGS) {
    for (const slug of BAD_STRINGS) {
      const state = freshState();
      state.pendingPin = 'abc123';
      state.pendingPinIssue = 12;
      const config = makeConfig();
      config.pinAfterMerge = true;
      const installed = [];
      await runLaneCycle(baseDeps({
        config,
        state,
        home,
        slug,
        installPin: async (sha) => { installed.push(sha); },
      }));
      assert.deepEqual(installed, ['abc123']);
    }
  }
});

test('runLaneCycle skips nullish and non-object forge rows and non-array issue lists', async () => {
  const badLists = [null, undefined, {}, 'issues', 1, Symbol('issues'), Object.create(null), true];
  for (const listed of badLists) {
    const state = freshState();
    await runLaneCycle(baseDeps({
      state,
      forge: forge([], { async listIssues() { return listed; } }),
    }));
    assert.equal(state.lanes[0].issue, null);
  }
  const state = freshState();
  const good = issue(15);
  await runLaneCycle(baseDeps({
    state,
    forge: forge([], {
      async listIssues() {
        return [null, undefined, 1, 'row', Symbol('row'), [], Object.create(null), { state: 'closed', number: 1 }, good];
      },
    }),
  }));
  assert.equal(state.lanes[0].issue, 15);
});

test('runLaneCycle guards non-function git.head and blank, NUL, or non-string heads', async () => {
  const calls = [];
  const state = freshState();
  const lane = state.lanes[0];
  lane.issue = 16;
  lane.stage = 'implement';
  lane.head = 'fallback-sha';
  lane.title = 'Head guard';
  const config = makeConfig();
  config.maxFixRounds = 5;
  const models = [];
  await runLaneCycle(baseDeps({
    config,
    state,
    forge: forge([issue(16, { title: 'Head guard', labels: ['ss:go', 'ss:wip'] })]),
    git: {
      head: Symbol('head'),
      async ensureWorktree() { return '/tmp/wt-16'; },
      async ahead() { return false; },
      async commitAll() { return 'sha'; },
      async status() { return { dirty: [], stat: '' }; },
    },
    createHarness() {
      return {
        name: 'fake',
        supportsJsonSchema: false,
        async run(request) {
          calls.push(request.model);
          return {
            result: { status: 'error', verdict: null, evidence: ['boom'], artifacts: [], runId: 'r', head: null, usage: null },
            retryable: false,
            tokens: { input: 1, output: 1, thinking: 0, cacheRead: 0, total: 2 },
          };
        },
      };
    },
  }));
  assert.equal(calls.length > 0, true);
  assert.equal(lane.lastFailure?.head, 'fallback-sha');

  for (const head of ['', '   ', 'sha\0', null, undefined, 1, Symbol('sha'), Object.create(null), []]) {
    const next = freshState();
    next.lanes[0].issue = 16;
    next.lanes[0].stage = 'implement';
    next.lanes[0].head = 'keep-me';
    models.length = 0;
    await runLaneCycle(baseDeps({
      config,
      state: next,
      forge: forge([issue(16, { title: 'Head guard', labels: ['ss:go', 'ss:wip'] })]),
      git: {
        async head() { return head; },
        async ensureWorktree() { return '/tmp/wt-16'; },
        async status() { return { dirty: [], stat: '' }; },
      },
      createHarness() {
        return {
          name: 'fake',
          supportsJsonSchema: false,
          async run() {
            models.push(head);
            return {
              result: { status: 'error', verdict: null, evidence: ['boom'], artifacts: [], runId: 'r', head: null, usage: null },
              retryable: false,
              tokens: { input: 0, output: 0, thinking: 0, cacheRead: 0, total: 0 },
            };
          },
        };
      },
    }));
    assert.equal(next.lanes[0].lastFailure?.head, 'keep-me');
  }
  assert.equal(models.length > 0, true);
});

test('runLaneCycle guards non-array failureSigs, bad fix rounds, and non-string excerpts', async () => {
  const config = makeConfig();
  const badSigs = [null, undefined, {}, 'sigs', 1, Symbol('sigs'), Object.create(null), true];
  const badRounds = [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, -3, Symbol('round'), Object.create(null), '2', null];
  for (const failureSigs of badSigs) {
    for (const fixRound of badRounds) {
      const state = freshState();
      const lane = state.lanes[0];
      lane.issue = 17;
      lane.stage = 'local-check';
      lane.failureSigs = failureSigs;
      lane.fixRound = fixRound;
      lane.head = 'sha-17';
      await runLaneCycle(baseDeps({
        config,
        state,
        crashAfter(_lane, finished) { return finished === 'local-check'; },
        spawn() {
          const child = new EventEmitter();
          child.stdout = new EventEmitter();
          child.stderr = new EventEmitter();
          child.kill = () => {};
          queueMicrotask(() => child.emit('close', 1, null));
          return child;
        },
        forge: forge([issue(17, { labels: ['ss:go', 'ss:wip'] })], {
          async defaultBranch() { return 'main'; },
        }),
        git: {
          async ensureWorktree() { return '/tmp/wt-17'; },
          async head() { return 'sha-17'; },
          async changedFiles() { return []; },
          async status() { return { dirty: [], stat: '' }; },
        },
      }));
      assert.equal(Array.isArray(lane.failureSigs), true);
      assert.equal(typeof lane.failureSigs.at(-1), 'string');
      assert.equal(lane.stage, 'fix');
      assert.equal(lane.fixRound, 1);
      assert.notEqual(lane.lastLog, 'TypeError');
    }
  }

  const state = freshState();
  const lane = state.lanes[0];
  lane.issue = 18;
  lane.stage = 'implement';
  lane.head = 'sha-18';
  await runLaneCycle(baseDeps({
    config,
    state,
    forge: forge([issue(18, { labels: ['ss:go', 'ss:wip'], title: 'Excerpt' })]),
    git: {
      async ensureWorktree() { return '/tmp/wt-18'; },
      async head() { return 'sha-18'; },
      async status() { return { dirty: [], stat: '' }; },
    },
    createHarness() {
      return {
        name: 'fake',
        supportsJsonSchema: false,
        async run() {
          return {
            result: {
              status: 'error',
              verdict: null,
              evidence: { join() { return Symbol('excerpt'); } },
              artifacts: [],
              runId: 'r',
              head: null,
              usage: null,
            },
            retryable: false,
            tokens: { input: 0, output: 0, thinking: 0, cacheRead: 0, total: 0 },
          };
        },
      };
    },
  }));
  assert.equal(typeof lane.lastLog, 'string');
  assert.equal(lane.lastLog.includes('\0'), false);
});

test('runLaneCycle formats Symbol and null-prototype throws in advance without String()', async () => {
  async function boom(thrown) {
    const state = freshState();
    const lane = state.lanes[0];
    lane.issue = 19;
    lane.stage = 'ci-wait';
    const logs = [];
    let calls = 0;
    const result = await runLaneCycle(baseDeps({
      state,
      log(line) { logs.push(line); },
      forge: forge([], {
        async listIssues() {
          calls += 1;
          if (calls === 1) return [issue(19, { labels: ['ss:go', 'ss:wip'] })];
          throw thrown;
        },
      }),
    }));
    assert.deepEqual(result, { restart: false });
    assert.equal(lane.alive, false);
    return { lane, logs };
  }

  const symbol = await boom(Symbol('boom'));
  assert.match(symbol.lane.lastLog, /Symbol\(boom\)/);
  assert.equal(symbol.logs.some((line) => line.includes('Symbol(boom)')), true);

  const bare = await boom(Object.create(null));
  assert.match(bare.lane.lastLog, /\[object Object\]/);
  assert.equal(bare.logs.some((line) => line.includes('[object Object]')), true);
});

test('runLaneCycle does not throw on blank, NUL, or non-string escalation or role models', async () => {
  const models = ['bad\0model', '   ', '', Symbol('model'), Object.create(null), 1, null];
  for (const model of models) {
    const config = makeConfig();
    config.escalationModel = model;
    config.roles.implementer.model = model;
    config.roles.fixer.model = model;
    config.roles.splitter.model = model;
    const state = freshState();
    state.lanes[0].issue = 20;
    state.lanes[0].stage = 'implement';
    state.lanes[0].failedRounds = 4;
    const result = await runLaneCycle(baseDeps({
      config,
      state,
      forge: forge([issue(20, { labels: ['ss:go', 'ss:wip'] })]),
      git: {
        async ensureWorktree() { return '/tmp/wt-20'; },
        async head() { return 'sha'; },
        async status() { return { dirty: [], stat: '' }; },
      },
      createHarness() {
        return {
          name: 'fake',
          supportsJsonSchema: false,
          async run() {
            return {
              result: { status: 'error', verdict: null, evidence: ['x'], artifacts: [], runId: 'r', head: null, usage: null },
              retryable: false,
              tokens: { input: 0, output: 0, thinking: 0, cacheRead: 0, total: 0 },
            };
          },
        };
      },
    }));
    assert.deepEqual(result, { restart: false });
    assert.equal(typeof state.lanes[0].lastLog, 'string');
  }
});

test('runProjectCycle guards checkout, roles, callbacks, and still settles asks on a bad clock', async () => {
  const config = makeConfig();
  config.roles.splitter = { harness: 'bad\0', model: Symbol('model'), command: 'splitter', effort: 'low' };
  config.roles.implementer.model = Object.create(null);
  config.escalationModel = Symbol('esc');
  const runs = [];
  const state = freshState();
  await runProjectCycle({
    ...baseDeps({ config, state, forge: forge([issue(21, { labels: ['ss:requirement', 'ss:go'] })]) }),
    checkout: ' \0 ',
    createHarness(input) {
      runs.push(input.role);
      return { name: 'fake', supportsJsonSchema: false, async run() { throw new Error('unused'); } };
    },
    spawn: () => { throw new Error('unused'); },
  });
  assert.equal(runs.length, 1);
  assert.equal(runs[0], config.roles.implementer);

  for (const checkout of BAD_STRINGS) {
    const calls = [];
    await runProjectCycle({
      ...baseDeps({
        config: makeConfig(),
        state: freshState(),
        forge: forge([issue(22, { labels: ['ss:requirement', 'ss:go'] })]),
      }),
      checkout,
      createHarness() {
        calls.push('harness');
        return { name: 'fake', supportsJsonSchema: false, async run() { calls.push('run'); throw new Error('unused'); } };
      },
    });
    assert.equal(calls.includes('run'), false);
  }

  const posted = [];
  const ask = issue(23, { labels: ['ss:ask'] });
  await runProjectCycle({
    ...baseDeps({
      state: freshState(),
      now: () => { throw new RangeError('out of range'); },
      forge: forge([ask], {
        async listComments() {
          return [{
            body: 'Question: Ship it?\nOptions: yes | no\nDefault: yes\nTimeout: 1s\n',
            createdAt: '2020-01-01T00:00:00.000Z',
          }];
        },
        async comment(_n, body) { posted.push(body); },
        async removeLabels(_n, labels) {
          ask.labels = ask.labels.filter((label) => !labels.includes(label));
        },
      }),
    }),
    checkout: '/tmp/ss-1806',
    createHarness() {
      return { name: 'fake', supportsJsonSchema: false, async run() { throw new Error('unused'); } };
    },
  });
  assert.equal(posted.length, 1);
  assert.match(posted[0], /^Resolved: default\nyes$/);
});

test('runProjectCycle ignores non-function createHarness, missing roles, and non-object config', async () => {
  for (const createHarness of [1, 'nope', Symbol('harness'), Object.create(null), []]) {
    const result = await runProjectCycle({
      ...baseDeps(),
      checkout: '/tmp/ss-1806',
      createHarness,
    });
    assert.deepEqual(result, { restart: false });
  }
  const config = makeConfig();
  config.roles = Object.create(null);
  const result = await runProjectCycle({
    ...baseDeps({ config }),
    checkout: '/tmp/ss-1806',
    createHarness() { throw new TypeError('should not build a splitter'); },
  });
  assert.deepEqual(result, { restart: false });
  assert.deepEqual(await runProjectCycle({
    ...baseDeps({ config: Symbol('config'), forge: Symbol('forge'), git: 1, state: [] }),
    checkout: '/tmp/ss-1806',
  }), { restart: false });
});

test('runLaneCycle writes sched events only for positive safe issue numbers', async () => {
  const root = await mkdtemp(join(tmpdir(), 'ss-lanes-sched-'));
  try {
    const config = makeConfig();
    const state = freshState();
    const lane = state.lanes[0];
    lane.issue = 24;
    lane.stage = 'local-check';
    lane.head = 'sha-24';
    await runLaneCycle(baseDeps({
      config,
      state,
      home: root,
      slug: 'acme__demo',
      spawn() {
        const child = new EventEmitter();
        child.stdout = new EventEmitter();
        child.stderr = new EventEmitter();
        child.kill = () => {};
        queueMicrotask(() => child.emit('close', 1, null));
        return child;
      },
      forge: forge([issue(24, { labels: ['ss:go', 'ss:wip'] })]),
      git: {
        async ensureWorktree() { return '/tmp/wt-24'; },
        async head() { return 'sha-24'; },
        async changedFiles() { return []; },
        async status() { return { dirty: [], stat: '' }; },
      },
    }));
    const sched = await readFile(join(projectDir(root, 'acme__demo'), 'state', 'sched.log'), 'utf8');
    assert.match(sched, /\b24\b/);
    const runs = await readFile(join(projectDir(root, 'acme__demo'), 'logs', 'runs.jsonl'), 'utf8');
    assert.match(runs, /"issue":24/);
    assert.equal(runs.includes('\0'), false);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

