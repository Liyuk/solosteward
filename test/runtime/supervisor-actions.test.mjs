import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { defaultProjectConfig, writeProjectConfig } from '../../runtime/project-config.ts';
import { addProject, emptyState, saveState, supervisorDir } from '../../runtime/registry.ts';
import { executeSupervisorActions } from '../../runtime/supervisor-control/actions.ts';
import { openSupervisorInbox } from '../../runtime/supervisor-inbox.ts';

const BAD_HOMES = [undefined, null, '', '   ', 'bad\0home', 'bad\0', Symbol('home'), Object.create(null), 1, true, ['/tmp']];
const NON_OBJECTS = [null, undefined, 'action', 1, true, Symbol('value'), false];
const BAD_ISSUES = [undefined, null, 0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, '7', Symbol('issue'), Object.create(null), true];

async function withHome(fn) {
  const home = await mkdtemp(join(tmpdir(), 'ss-actions-'));
  try {
    await fn(home);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
}

async function rejectsError(fn, pattern) {
  await assert.rejects(fn, (err) => {
    assert.ok(err instanceof Error, `expected Error, got ${err && err.constructor && err.constructor.name}`);
    assert.equal(err instanceof TypeError, false, err && err.message);
    assert.equal(err instanceof RangeError, false, err && err.message);
    if (pattern) assert.match(err.message, pattern);
    return true;
  });
}

async function seedProject(home) {
  await writeProjectConfig(home, defaultProjectConfig());
  await addProject(home, { slug: 'acme__widget', owner: 'acme', repo: 'widget', checkout: home });
}

function baseForge(overrides = {}) {
  return {
    async listIssues() { return []; },
    async addLabels() {},
    async removeLabels() {},
    async comment() {},
    async listComments() { return []; },
    async findPull() { return null; },
    async closeIssue() {},
    async createIssue() { return { number: 50 }; },
    ...overrides,
  };
}

test('executeSupervisorActions rejects malformed input, home, and supervisor without TypeError', async () => {
  await withHome(async (home) => {
    for (const input of [...NON_OBJECTS, []]) {
      await rejectsError(() => executeSupervisorActions([], input), /input must be a plain object/);
    }
    for (const homeValue of BAD_HOMES) {
      await rejectsError(
        () => executeSupervisorActions([], { home: homeValue }),
        /home must be a non-blank string without NUL bytes/,
      );
    }
    const throwingHome = {};
    Object.defineProperty(throwingHome, 'home', { get() { throw new TypeError('home getter'); } });
    await rejectsError(
      () => executeSupervisorActions([], throwingHome),
      /home must be a non-blank string without NUL bytes/,
    );
    for (const supervisor of [Symbol('sup'), Object.create(null), 1, null, 'bad\0name', '', 'bad name', false]) {
      await rejectsError(
        () => executeSupervisorActions([], { home, supervisor }),
        /supervisor must be a string without NUL bytes|invalid supervisor name/,
      );
    }
    const throwingSupervisor = { home };
    Object.defineProperty(throwingSupervisor, 'supervisor', { get() { throw new RangeError('sup getter'); } });
    const ignored = await executeSupervisorActions([{ type: 'restart' }], throwingSupervisor);
    assert.equal(ignored.restart, true);
  });
});

test('executeSupervisorActions skips non-array actions and nullish or non-object entries', async () => {
  await withHome(async (home) => {
    for (const actions of [null, undefined, 'restart', 1, Symbol('actions'), Object.create(null), { length: 1, 0: { type: 'restart' } }]) {
      assert.deepEqual(await executeSupervisorActions(actions, { home }), {});
    }
    const action = Object.create(null);
    action.type = 'restart';
    const res = await executeSupervisorActions([
      null,
      undefined,
      1,
      'restart',
      Symbol('action'),
      false,
      action,
    ], { home });
    assert.equal(res.restart, true);
    assert.equal(res.skippedActions, undefined);
  });
});

test('executeSupervisorActions normalizes maxNewGo and ignores non-function callbacks', async () => {
  await withHome(async (home) => {
    await seedProject(home);
    const created = [];
    const forge = baseForge({
      async createIssue(input) {
        created.push(input.title);
        return { number: 70 + created.length };
      },
    });
    const zero = await executeSupervisorActions(
      [{ type: 'create', title: 'Keep zero', body: 'Body', files: ['a.ts'] }],
      { home, maxNewGo: 0, openForge: async () => forge },
    );
    assert.equal(created.length, 0);
    assert.match(zero.skippedActions?.[0].reason ?? '', /maxNewGo cap reached \("Keep zero"\)/);

    const fallbackCaps = [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, Symbol('cap'), Object.create(null), '3', null];
    for (const [index, maxNewGo] of fallbackCaps.entries()) {
      created.length = 0;
      const res = await executeSupervisorActions(
        [1, 2, 3, 4].map((n) => ({ type: 'create', title: `Cap ${index} ${n}`, body: 'Body', files: ['a.ts'] })),
        { home, maxNewGo, openForge: async () => forge },
      );
      assert.equal(created.length, 3, `expected fallback cap at index ${index}`);
      assert.equal(res.skippedActions?.length, 1);
    }

    const negative = await executeSupervisorActions(
      [{ type: 'create', title: 'Negative cap', body: 'Body', files: ['a.ts'] }],
      { home, maxNewGo: -2, openForge: async () => forge },
    );
    assert.match(negative.skippedActions?.[0].reason ?? '', /maxNewGo cap reached/);

    const calls = [];
    const advanceRes = await executeSupervisorActions(
      [{ type: 'advance' }, { type: 'restart' }],
      {
        home,
        advance: Symbol('advance'),
        onNote: Object.create(null),
        openForge: Symbol('forge'),
      },
    );
    assert.equal(advanceRes.restart, true);
    assert.equal(advanceRes.advanceFailed, undefined);
    assert.deepEqual(calls, []);

    const nullOutcome = await executeSupervisorActions([{ type: 'advance' }], {
      home,
      advance: async () => null,
    });
    assert.deepEqual(nullOutcome, {});
    const symbolOutcome = await executeSupervisorActions([{ type: 'advance' }], {
      home,
      advance: async () => Symbol('outcome'),
    });
    assert.deepEqual(symbolOutcome, {});
    const nullProto = await executeSupervisorActions([{ type: 'advance' }], {
      home,
      advance: async () => Object.create(null),
    });
    assert.deepEqual(nullProto, {});
    const thrown = await executeSupervisorActions([{ type: 'advance' }], {
      home,
      advance: async () => { throw Symbol('advance-fail'); },
    });
    assert.equal(thrown.advanceFailed, true);
    const thrownNull = await executeSupervisorActions([{ type: 'advance' }], {
      home,
      advance: () => { throw Object.create(null); },
    });
    assert.equal(thrownNull.advanceFailed, true);
    const range = await executeSupervisorActions([{ type: 'advance' }], {
      home,
      advance: () => { throw new RangeError('clock'); },
    });
    assert.equal(range.advanceFailed, true);
    const ok = await executeSupervisorActions([{ type: 'advance' }], {
      home,
      advance: async () => ({ restart: true, failed: 1 }),
    });
    assert.equal(ok.restart, true);
    assert.equal(ok.advanceFailed, true);
  });
});

test('executeSupervisorActions guards upgrade sha and checkout symbols and null-prototype objects', async () => {
  await withHome(async (home) => {
    const notes = [];
    const blank = Object.create(null);
    blank.type = 'upgrade';
    blank.sha = Symbol('sha');
    blank.checkout = Object.create(null);
    const skipped = await executeSupervisorActions([blank, { type: 'upgrade', sha: ' \0abc ', checkout: '/tmp' }], {
      home,
      onNote: (line) => { notes.push(line); },
    });
    assert.equal(skipped.upgradeSha, undefined);
    assert.equal(notes.length, 2);
    assert.match(notes[0], /upgrade skipped: blank sha/);

    const action = Object.create(null);
    action.type = 'upgrade';
    action.sha = '  abc123  ';
    action.checkout = Symbol('checkout');
    const upgraded = await executeSupervisorActions([action], { home, onNote: Object.create(null) });
    assert.equal(upgraded.upgradeSha, 'abc123');
    assert.equal(upgraded.upgradeCheckout, '');

    const nulCheckout = await executeSupervisorActions(
      [{ type: 'upgrade', sha: 'def456', checkout: '/tmp/\0repo' }],
      { home },
    );
    assert.equal(nulCheckout.upgradeSha, 'def456');
    assert.equal(nulCheckout.upgradeCheckout, '');
  });
});

test('create guards blank titles, issue bodies, forge payloads, and non-Error throws', async () => {
  await withHome(async (home) => {
    const notes = [];
    const input = { home, onNote: (line) => { notes.push(line); } };
    for (const title of [undefined, null, '', '   ', 'bad\0title', Symbol('title'), Object.create(null), 4]) {
      const action = Object.create(null);
      action.type = 'create';
      action.title = title;
      action.body = Symbol('body');
      action.files = Object.create(null);
      action.acceptance = Symbol('acceptance');
      const res = await executeSupervisorActions([action], input);
      assert.match(res.skippedActions?.[0].reason ?? '', /create skipped: blank title/);
    }
    assert.equal(notes.length, 8);

    await seedProject(home);
    const created = [];
    const throwingRow = { number: 9, state: 'open' };
    Object.defineProperty(throwingRow, 'title', { get() { throw new TypeError('title'); } });
    Object.defineProperty(throwingRow, 'labels', { get() { throw Symbol('labels'); } });
    const forge = baseForge({
      async listIssues() {
        return [
          null,
          undefined,
          1,
          Symbol('row'),
          Object.create(null),
          throwingRow,
          { number: Symbol('n'), state: 'open', title: 'Nope' },
          { number: 8, state: 'open', title: Symbol('title'), labels: Object.create(null) },
          { number: 11, state: 'closed', title: '  Guarded create  ' },
        ];
      },
      async createIssue(payload) {
        created.push(payload);
        return { number: 81 };
      },
    });
    const action = Object.create(null);
    action.type = 'create';
    action.title = '  Guarded create  ';
    action.body = Symbol('body');
    action.files = ['src/a.ts', Symbol('file'), Object.create(null), 'src/b.ts'];
    action.acceptance = Object.create(null);
    const res = await executeSupervisorActions([action], { home, openForge: async () => forge, onNote: (line) => { notes.push(line); } });
    assert.equal(res.skippedActions, undefined);
    assert.equal(created.length, 1);
    assert.equal(created[0].title, 'Guarded create');
    assert.equal(created[0].body, 'Files: src/a.ts, src/b.ts');
    assert.match(notes.at(-1), /created #81: Guarded create/);

    const listedBody = await executeSupervisorActions(
      [{ type: 'create', title: 'From body', body: 'See runtime/foo.ts for details', files: Symbol('files'), acceptance: '  tests pass  ' }],
      {
        home,
        openForge: async () => baseForge({
          async createIssue(payload) {
            created.push(payload);
            return { number: 82 };
          },
        }),
      },
    );
    assert.equal(listedBody.skippedActions, undefined);
    assert.match(created.at(-1).body, /Files: runtime\/foo\.ts/);
    assert.match(created.at(-1).body, /Acceptance: tests pass/);

    for (const payload of [null, undefined, Symbol('issues'), Object.create(null), 'issues', { length: 1 }]) {
      const skipped = await executeSupervisorActions(
        [{ type: 'create', title: 'Malformed list', body: 'Body', files: [] }],
        { home, openForge: async () => baseForge({ async listIssues() { return payload; } }) },
      );
      assert.match(skipped.skippedActions?.[0].reason ?? '', /malformed listIssues payload/);
    }
    const listThrow = await executeSupervisorActions(
      [{ type: 'create', title: 'List throw', body: 'Body', files: [] }],
      { home, openForge: async () => baseForge({ listIssues() { throw Symbol('list'); } }) },
    );
    assert.match(listThrow.skippedActions?.[0].reason ?? '', /listIssues failed \(Symbol\(list\)\)/);
    const listNull = await executeSupervisorActions(
      [{ type: 'create', title: 'List null', body: 'Body', files: [] }],
      { home, openForge: async () => baseForge({ listIssues() { throw Object.create(null); } }) },
    );
    assert.match(listNull.skippedActions?.[0].reason ?? '', /listIssues failed \(\[object Object\]\)/);

    for (const result of [null, undefined, Symbol('res'), Object.create(null), { number: Symbol('n') }, { number: 0 }, { number: '12' }]) {
      const skipped = await executeSupervisorActions(
        [{ type: 'create', title: 'Bad result', body: 'Body', files: [] }],
        { home, openForge: async () => baseForge({ async createIssue() { return result; } }) },
      );
      assert.match(skipped.skippedActions?.[0].reason ?? '', /malformed createIssue result/);
    }
    const createThrow = await executeSupervisorActions(
      [{ type: 'create', title: 'Create throw', body: 'Body', files: [] }],
      { home, openForge: async () => baseForge({ createIssue() { throw Symbol('create'); } }) },
    );
    assert.match(createThrow.skippedActions?.[0].reason ?? '', /createIssue failed \(Symbol\(create\)\)/);

    const notFunction = await executeSupervisorActions(
      [{ type: 'create', title: 'No forge fn', body: 'Body', files: [] }],
      { home, openForge: Object.create(null) },
    );
    assert.match(notFunction.skippedActions?.[0].reason ?? '', /openForge must be a function/);
  });
});

test('recordForgeOpenSkip stringifies Symbol, null-prototype, and throwing Error messages', async () => {
  await withHome(async (home) => {
    await seedProject(home);
    const notes = [];
    const symbol = await executeSupervisorActions(
      [{ type: 'create', title: 'Open fail', body: 'Body', files: ['a.ts'] }],
      { home, onNote: (line) => { notes.push(line); }, openForge: async () => { throw Symbol('forge-fail'); } },
    );
    assert.match(symbol.skippedActions?.[0].reason ?? '', /create skipped: openForge failed \(Symbol\(forge-fail\)\)/);
    const nullProto = await executeSupervisorActions(
      [{ type: 'split', issue: 10, children: [{ title: 'Child', body: 'Body', files: ['a.ts'] }] }],
      { home, openForge: async () => { throw Object.create(null); } },
    );
    assert.match(nullProto.skippedActions?.[0].reason ?? '', /split #10 skipped: openForge failed \(\[object Object\]\)/);
    const err = new Error('fallback');
    Object.defineProperty(err, 'message', { get() { throw new TypeError('message getter'); } });
    const throwing = await executeSupervisorActions(
      [{ type: 'promote', issue: 20 }],
      { home, openForge: async () => { throw err; } },
    );
    assert.match(throwing.skippedActions?.[0].reason ?? '', /promote #20 skipped: openForge failed \(unknown\)/);
    const invalid = await executeSupervisorActions(
      [{ type: 'close', issue: 30, reason: 'done' }],
      { home, openForge: async () => Symbol('forge') },
    );
    assert.match(invalid.skippedActions?.[0].reason ?? '', /close #30 skipped: openForge failed \(openForge returned an invalid forge\)/);
    assert.equal(notes.length, 1);
    const log = await readFile(join(supervisorDir(home), 'logs', 'supervisor.log'), 'utf8');
    assert.match(log, /split #10 skipped: openForge failed/);
    assert.equal(log.includes('TypeError'), false);
  });
});

test('split guards invalid issues, child specs, labels, and createIssue results', async () => {
  await withHome(async (home) => {
    const notes = [];
    for (const issue of BAD_ISSUES) {
      const res = await executeSupervisorActions(
        [{ type: 'split', issue, children: Symbol('children') }],
        { home, onNote: (line) => { notes.push(line); } },
      );
      assert.match(res.skippedActions?.[0].reason ?? '', /^split skipped: issue must be a positive safe integer$/);
      assert.equal(res.skippedActions?.[0].issue, undefined);
    }
    const children = await executeSupervisorActions(
      [{ type: 'split', issue: 10, children: Object.create(null) }],
      { home },
    );
    assert.match(children.skippedActions?.[0].reason ?? '', /split #10 skipped: children must be an array/);
    for (const badChildren of [null, Symbol('kids'), 'child', { length: 1 }]) {
      const res = await executeSupervisorActions([{ type: 'split', issue: 10, children: badChildren }], { home });
      assert.match(res.skippedActions?.[0].reason ?? '', /children must be an array/);
    }

    await seedProject(home);
    const created = [];
    const parent = Object.create(null);
    parent.number = 10;
    parent.state = 'open';
    parent.title = 'Parent';
    parent.body = Symbol('body');
    parent.labels = Object.create(null);
    const forge = baseForge({
      async listIssues() {
        return [null, Symbol('row'), { number: '10', state: 'open', title: 'Nope' }, parent];
      },
      async createIssue(payload) {
        created.push(payload);
        return { number: 90 + created.length };
      },
    });
    const child = Object.create(null);
    child.title = '  Real child  ';
    child.body = Object.create(null);
    child.files = Symbol('files');
    child.acceptance = Symbol('acceptance');
    const res = await executeSupervisorActions([{
      type: 'split',
      issue: 10,
      children: [null, undefined, 1, Symbol('child'), Object.create(null), { title: Symbol('title'), body: 'x', files: Object.create(null) }, child],
    }], { home, openForge: async () => forge });
    assert.equal(created.length, 1);
    assert.equal(created[0].title, '  Real child  ');
    assert.match(created[0].body, /Parent: #10/);
    assert.match(res.skippedActions?.[0].reason ?? '', /skipped 4 child issues: malformed child spec/);
    assert.match(res.skippedActions?.[0].reason ?? '', /skipped 2 child issues: blank title/);

    const malformedList = await executeSupervisorActions(
      [{ type: 'split', issue: 11, children: [{ title: 'Child', body: 'Body', files: [] }] }],
      { home, openForge: async () => baseForge({ async listIssues() { return Symbol('issues'); } }) },
    );
    assert.match(malformedList.skippedActions?.[0].reason ?? '', /malformed listIssues payload/);
    const listThrow = await executeSupervisorActions(
      [{ type: 'split', issue: 11, children: [{ title: 'Child', body: 'Body', files: [] }] }],
      { home, openForge: async () => ({ listIssues() { throw Object.create(null); } }) },
    );
    assert.match(listThrow.skippedActions?.[0].reason ?? '', /listIssues failed \(\[object Object\]\)/);

    const badResult = await executeSupervisorActions(
      [{ type: 'split', issue: 10, children: [{ title: 'Only', body: 'Body', files: ['a.ts'] }] }],
      {
        home,
        openForge: async () => baseForge({
          async listIssues() { return [{ number: 10, state: 'open', title: 'Parent', labels: [], body: '' }]; },
          async createIssue() { return Object.create(null); },
        }),
      },
    );
    assert.match(badResult.skippedActions?.[0].reason ?? '', /malformed createIssue result/);
    const createThrow = await executeSupervisorActions(
      [{ type: 'split', issue: 10, children: [{ title: 'Only', body: 'Body', files: ['a.ts'] }] }],
      {
        home,
        openForge: async () => baseForge({
          async listIssues() { return [{ number: 10, state: 'open', title: 'Parent', labels: [], body: '' }]; },
          createIssue() { throw Symbol('split-create'); },
        }),
      },
    );
    assert.match(createThrow.skippedActions?.[0].reason ?? '', /createIssue failed/);
  });
});

test('promote guards invalid issues, labels, bodies, list payloads, and listComments', async () => {
  await withHome(async (home) => {
    for (const issue of BAD_ISSUES) {
      const res = await executeSupervisorActions([{ type: 'promote', issue }], { home });
      assert.match(res.skippedActions?.[0].reason ?? '', /^promote skipped: issue must be a positive safe integer$/);
      assert.equal(res.skippedPromotes, undefined);
    }
    await seedProject(home);
    const labeled = [];
    const issue = Object.create(null);
    issue.number = 20;
    issue.state = 'open';
    issue.title = Symbol('title');
    issue.body = Symbol('body');
    issue.labels = Object.create(null);
    const res = await executeSupervisorActions([{ type: 'promote', issue: 20 }], {
      home,
      openForge: async () => baseForge({
        async listIssues() { return [null, Symbol('row'), { number: 19, state: 'closed' }, issue]; },
        async addLabels(...args) { labeled.push(args); },
        findPull() { throw Symbol('pull'); },
      }),
    });
    assert.equal(labeled.length, 0);
    assert.match(res.skippedActions?.[0].reason ?? '', /findPull failed \(Symbol\(pull\)\)/);
    assert.equal(res.skippedPromotes?.[0].issue, 20);

    const promoted = [];
    const rawLabels = { number: 21, state: 'open', title: 'Promote me', body: Object.create(null), labels: Symbol('labels') };
    const ok = await executeSupervisorActions([{ type: 'promote', issue: 21 }], {
      home,
      openForge: async () => baseForge({
        async listIssues() { return [Symbol('nope'), rawLabels]; },
        async addLabels(number) { promoted.push(number); },
      }),
    });
    assert.deepEqual(ok, {});
    assert.deepEqual(promoted, [21]);

    for (const payload of [null, Symbol('issues'), Object.create(null), 'nope']) {
      const skipped = await executeSupervisorActions([{ type: 'promote', issue: 22 }], {
        home,
        openForge: async () => baseForge({ async listIssues() { return payload; } }),
      });
      assert.match(skipped.skippedActions?.[0].reason ?? '', /malformed listIssues payload/);
    }
    const listThrow = await executeSupervisorActions([{ type: 'promote', issue: 22 }], {
      home,
      openForge: async () => baseForge({ listIssues() { throw new TypeError('rows'); } }),
    });
    assert.match(listThrow.skippedActions?.[0].reason ?? '', /listIssues failed \(rows\)/);

    const prereq = '- [ ] exam prerequisite must pass';
    for (const comments of [null, undefined, Symbol('comments'), Object.create(null), 'comments', { length: 1, 0: { body: 'exam passed' } }]) {
      const skipped = await executeSupervisorActions([{ type: 'promote', issue: 23 }], {
        home,
        openForge: async () => baseForge({
          async listIssues() { return [{ number: 23, state: 'open', title: 'Exam', body: prereq, labels: [] }]; },
          async listComments() { return comments; },
        }),
      });
      assert.match(skipped.skippedActions?.[0].reason ?? '', /unpassed operator-run\/exam prerequisite/);
      assert.equal(skipped.skippedActions?.[0].reason.includes('TypeError'), false);
    }
    const thrownComments = await executeSupervisorActions([{ type: 'promote', issue: 23 }], {
      home,
      openForge: async () => baseForge({
        async listIssues() { return [{ number: 23, state: 'open', title: 'Exam', body: prereq, labels: [] }]; },
        listComments() { throw Object.create(null); },
      }),
    });
    assert.match(thrownComments.skippedActions?.[0].reason ?? '', /unpassed operator-run\/exam prerequisite/);
    const passed = [];
    const allow = await executeSupervisorActions([{ type: 'promote', issue: 23 }], {
      home,
      openForge: async () => baseForge({
        async listIssues() { return [{ number: 23, state: 'open', title: 'Exam', body: prereq, labels: [] }]; },
        async listComments() { return [null, { body: Symbol('x') }, Object.create(null), { body: 'exam passed' }]; },
        async addLabels(number) { passed.push(number); },
      }),
    });
    assert.deepEqual(allow, {});
    assert.deepEqual(passed, [23]);
  });
});

test('close guards invalid issues, reasons, forge payloads, lanes, and now()', async () => {
  await withHome(async (home) => {
    for (const issue of BAD_ISSUES) {
      const action = Object.create(null);
      action.type = 'close';
      action.issue = issue;
      action.reason = Symbol('reason');
      const res = await executeSupervisorActions([action], { home });
      assert.match(res.skippedActions?.[0].reason ?? '', /^close skipped: issue must be a positive safe integer$/);
      assert.equal(res.skippedCloses, undefined);
    }

    await seedProject(home);
    const state = emptyState(1);
    state.lanes = [{ issue: 45 }, null, 'lane', { issue: '45' }];
    await saveState(home, 'acme__widget', state);
    const refused = [];
    const held = await executeSupervisorActions(
      [{ type: 'close', issue: 45, reason: Object.create(null) }],
      {
        home,
        now: () => { throw new RangeError('invalid time'); },
        openForge: async () => baseForge({
          async listIssues() { return [{ number: 45, state: 'open', title: 'Held', labels: null, body: Symbol('body') }]; },
          async closeIssue(number) { refused.push(number); },
        }),
      },
    );
    assert.deepEqual(refused, []);
    assert.match(held.skippedCloses?.[0].reason ?? '', /active lane holds issue/);

    const corrupt = emptyState(1);
    corrupt.lanes = { 0: { issue: 46 } };
    await saveState(home, 'acme__widget', corrupt);
    const comments = [];
    const closed = [];
    const nowValues = [Symbol('now'), Object.create(null), Number.POSITIVE_INFINITY, () => Number.NaN, () => { throw Symbol('now'); }, () => { throw Object.create(null); }];
    for (const now of nowValues) {
      comments.length = 0;
      closed.length = 0;
      const res = await executeSupervisorActions(
        [{ type: 'close', issue: 46, reason: Symbol('reason') }],
        {
          home,
          now,
          openForge: async () => baseForge({
            async listIssues() {
              return [null, Symbol('row'), { number: Symbol('n'), state: 'open' }, { number: 46, state: 'open', title: Object.create(null), labels: Object.create(null), body: 1 }];
            },
            async comment(...args) { comments.push(args); },
            async closeIssue(number) { closed.push(number); },
          }),
        },
      );
      assert.equal(res.skippedActions, undefined, `now ${typeof now} should close`);
      assert.deepEqual(closed, [46]);
      assert.deepEqual(comments, []);
    }

    const inbox = openSupervisorInbox(home, { now: () => 1_700_000_000_000 });
    inbox.enqueue({ kind: 'ask', issue: 47, slug: 'acme__widget', reason: 'q' });
    const resolved = await executeSupervisorActions(
      [{ type: 'close', issue: 47, reason: '  done\nbad  ' }],
      {
        home,
        now: () => 1_700_000_000_500,
        openForge: async () => baseForge({
          async listIssues() { return [{ number: 47, state: 'open', title: 'Done', labels: [], body: '' }]; },
          async comment(...args) { comments.push(args); },
          async closeIssue(number) { closed.push(number); },
        }),
      },
    );
    assert.equal(resolved.skippedActions, undefined);
    assert.deepEqual(comments.at(-1), [47, 'done\nbad']);
    const notice = openSupervisorInbox(home).list().find((entry) => entry.issue === 47);
    assert.equal(notice?.status, 'resolved');
    assert.equal(notice?.resolution?.reply, 'done\nbad');
    assert.match(notice?.resolution?.resolvedAt ?? '', /^\d{4}-\d{2}-\d{2}T/);

    for (const payload of [null, Symbol('issues'), Object.create(null)]) {
      const skipped = await executeSupervisorActions(
        [{ type: 'close', issue: 48, reason: 'x' }],
        { home, openForge: async () => baseForge({ async listIssues() { return payload; } }) },
      );
      assert.match(skipped.skippedActions?.[0].reason ?? '', /malformed listIssues payload/);
    }
    const listThrow = await executeSupervisorActions(
      [{ type: 'close', issue: 48, reason: Symbol('reason') }],
      { home, openForge: async () => baseForge({ listIssues() { throw Symbol('list'); } }) },
    );
    assert.match(listThrow.skippedActions?.[0].reason ?? '', /listIssues failed \(Symbol\(list\)\)/);
    assert.equal(listThrow.skippedCloses?.[0].issue, 48);
  });
});

test('executeSupervisorActions skips create when autoCreate is false and still allows promote and split', async () => {
  await withHome(async (home) => {
    const cfg = defaultProjectConfig();
    cfg.autoCreate = false;
    await writeProjectConfig(home, cfg);
    await addProject(home, { slug: 'acme__widget', owner: 'acme', repo: 'widget', checkout: home });

    const created = [];
    const labeled = [];
    const issues = [
      { number: 11, title: 'Existing candidate', body: 'Files: docs/guide.md\n', labels: ['enhancement'], state: 'open' },
      { number: 12, title: 'Parent requirement', body: 'Files: runtime/a.ts\n', labels: ['ss:requirement'], state: 'open' },
    ];
    const forge = baseForge({
      async listIssues() { return issues; },
      async createIssue(input) {
        created.push(input.title);
        const number = 80 + created.length;
        issues.push({ number, title: input.title, body: input.body, labels: input.labels ?? ['ss:go'], state: 'open' });
        return { number };
      },
      async addLabels(issue, labels) { labeled.push({ issue, labels }); },
    });

    const notes = [];
    const blocked = await executeSupervisorActions(
      [{ type: 'create', title: 'Invented hardening', body: 'Guard every getter', files: ['a.ts'] }],
      { home, onNote: (line) => { notes.push(line); }, openForge: async () => forge },
    );
    assert.equal(created.length, 0);
    assert.match(blocked.skippedActions?.[0].reason ?? '', /create skipped: autoCreate is disabled/);
    assert.deepEqual(notes, ['create skipped: autoCreate is disabled']);

    const promoted = await executeSupervisorActions(
      [{ type: 'promote', issue: 11 }],
      { home, openForge: async () => forge },
    );
    assert.equal(promoted.skippedActions, undefined);
    assert.deepEqual(labeled, [{ issue: 11, labels: ['ss:go'] }]);

    const split = await executeSupervisorActions(
      [{ type: 'split', issue: 12, children: [{ title: 'Child from parent', body: 'Part 1', files: ['runtime/a.ts'] }] }],
      { home, openForge: async () => forge },
    );
    assert.equal(split.skippedActions, undefined);
    assert.deepEqual(created, ['Child from parent']);
  });
});
