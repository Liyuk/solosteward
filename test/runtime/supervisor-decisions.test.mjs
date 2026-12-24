import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { addProject, registryPath, supervisorDir } from '../../runtime/registry.ts';
import {
  applySessionDecision,
  emitToOutbox,
  noticeOutboxEntries,
  recordPromoteSkip,
  resolveActionProjects,
} from '../../runtime/supervisor-control/decisions.ts';

const BAD_HOMES = [undefined, null, '', '   ', 'bad\0home', 'bad\0', Symbol('home'), Object.create(null), 1, true, ['/tmp']];
const NON_OBJECTS = [null, undefined, 'action', 1, true, Symbol('value'), false];

async function withHome(fn) {
  const home = await mkdtemp(join(tmpdir(), 'ss-decisions-'));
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

function throwingGetter(message) {
  const record = {};
  Object.defineProperty(record, 'enqueue', { get() { throw new TypeError(message); } });
  Object.defineProperty(record, 'flush', { get() { throw new TypeError(message); } });
  Object.defineProperty(record, 'id', { get() { throw new TypeError(message); } });
  Object.defineProperty(record, 'kind', { get() { throw new TypeError(message); } });
  Object.defineProperty(record, 'type', { get() { throw new TypeError(message); } });
  Object.defineProperty(record, 'issue', { get() { throw new TypeError(message); } });
  Object.defineProperty(record, 'reply', { get() { throw new TypeError(message); } });
  Object.defineProperty(record, 'by', { get() { throw new TypeError(message); } });
  Object.defineProperty(record, 'now', { get() { throw new RangeError(message); } });
  Object.defineProperty(record, 'channel', { get() { throw new TypeError(message); } });
  Object.defineProperty(record, 'labels', { get() { throw new TypeError(message); } });
  Object.defineProperty(record, 'project', { get() { throw new TypeError(message); } });
  Object.defineProperty(record, 'slug', { get() { throw new TypeError(message); } });
  Object.defineProperty(record, 'supervisor', { get() { throw new TypeError(message); } });
  Object.defineProperty(record, 'onNote', { get() { throw new TypeError(message); } });
  return record;
}

test('emitToOutbox ignores malformed outbox, entries, flush, and onNote without TypeError', async () => {
  const flushed = [];
  for (const outbox of [null, undefined, 1, 'box', Symbol('box'), Object.create(null), [], { flush() { flushed.push('no-enqueue'); } }]) {
    await emitToOutbox(outbox, [{ id: 'a', channel: 'c', kind: 'k', payload: {} }]);
  }
  assert.deepEqual(flushed, []);

  const sink = Object.create(null);
  sink.enqueue = () => { throw Symbol('enqueue-fail'); };
  sink.flush = Object.create(null);
  const notes = [];
  await emitToOutbox(sink, [
    null,
    1,
    Symbol('entry'),
    { id: Symbol('entry-id'), channel: 'c', kind: 'k', payload: {} },
    { id: Object.create(null), channel: 'c', kind: 'k', payload: {} },
  ], (line) => { notes.push(line); });
  assert.equal(notes.length, 2);
  assert.match(notes[0], /Symbol\(entry-id\)/);
  assert.match(notes[0], /Symbol\(enqueue-fail\)/);
  assert.match(notes[1], /\[object Object\]/);
  assert.equal(notes.some((line) => line.includes('flush failed')), false);

  const flushNotes = [];
  await emitToOutbox({
    enqueue() {},
    flush() { throw Object.create(null); },
  }, [{ id: 'ok', channel: 'c', kind: 'k', payload: {} }], (line) => { flushNotes.push(line); });
  assert.match(flushNotes[0], /flush failed: \[object Object\]/);

  await emitToOutbox(
    { enqueue() { throw new Error('nope'); }, flush: Symbol('flush') },
    [{ id: 'n', channel: 'c', kind: 'k', payload: {} }],
    Symbol('note'),
  );
  await emitToOutbox(
    { enqueue() { throw new Error('nope'); }, flush: 1 },
    [{ id: 'n', channel: 'c', kind: 'k', payload: {} }],
    Object.create(null),
  );
  await emitToOutbox(
    { enqueue() { throw Symbol('boom'); } },
    [{ id: 'n', channel: 'c', kind: 'k', payload: {} }],
    () => { throw new TypeError('note failed'); },
  );
  await emitToOutbox(throwingGetter('outbox'), [{ id: 'n', channel: 'c', kind: 'k', payload: {} }]);
  await emitToOutbox({ enqueue() { throw new Error('x'); } }, null, () => { throw new TypeError('unused'); });
  await emitToOutbox({ enqueue() {}, flush() { throw new RangeError('clock'); } }, [], () => { throw new TypeError('unused'); });
});

test('noticeOutboxEntries skips malformed pending items and normalizes channel and optional fields', () => {
  for (const pending of [null, undefined, 'ask', 1, Symbol('pending'), Object.create(null), { length: 1, 0: { id: 'n', kind: 'ask' } }]) {
    assert.deepEqual(noticeOutboxEntries(pending), []);
  }
  const ask = Object.create(null);
  ask.question = 'Ship?';
  const throwing = { id: 'keep', kind: 'ask' };
  Object.defineProperty(throwing, 'channel', { get() { throw new TypeError('channel'); } });
  Object.defineProperty(throwing, 'slug', { get() { throw new TypeError('slug'); } });
  Object.defineProperty(throwing, 'reason', { get() { throw Symbol('reason'); } });
  const entries = noticeOutboxEntries([
    null,
    undefined,
    4,
    'notice',
    Symbol('row'),
    Object.create(null),
    { id: '', kind: 'ask' },
    { id: '   ', kind: 'block' },
    { id: Symbol('id'), kind: 'ask' },
    { id: 9, kind: 'ask' },
    { kind: 'ask' },
    { id: 'note', kind: 'message' },
    { id: 'n1', kind: 'ask', channel: Symbol('slack'), issue: Symbol('issue'), slug: Object.create(null), reason: 1, createdAt: Object.create(null), ask: Symbol('ask') },
    { id: 'n2', kind: 'block', channel: '   ', title: '', laneId: 'lane-1', reason: 'held', ask, createdAt: '2026-01-01T00:00:00.000Z', issue: 2 },
    { id: 'n3', kind: 'ask', channel: '  ops  ' },
    throwing,
  ]);
  assert.deepEqual(entries.map((entry) => entry.id), ['notice:n1', 'notice:n2', 'notice:n3', 'notice:keep']);
  assert.deepEqual(entries.map((entry) => entry.channel), ['default', 'default', 'ops', 'default']);
  assert.equal('issue' in entries[0].payload, false);
  assert.equal('slug' in entries[0].payload, false);
  assert.equal('reason' in entries[0].payload, false);
  assert.equal('ask' in entries[0].payload, false);
  assert.equal('createdAt' in entries[0].payload, false);
  assert.equal(entries[1].payload.issue, 2);
  assert.equal(entries[1].payload.laneId, 'lane-1');
  assert.equal(entries[1].payload.reason, 'held');
  assert.equal(entries[1].payload.ask, ask);
  assert.equal('title' in entries[1].payload, false);
});

test('recordPromoteSkip stringifies malformed reasons and validates home only when writing', async () => {
  await withHome(async (home) => {
    const notes = [];
    await recordPromoteSkip(Symbol('home'), '   ', (line) => { notes.push(line); });
    await recordPromoteSkip(home, Symbol('why'), (line) => { notes.push(line); });
    await recordPromoteSkip(home, Object.create(null), (line) => { notes.push(line); });
    await recordPromoteSkip(home, 12, (line) => { notes.push(line); });
    assert.deepEqual(notes, ['Symbol(why)', '[object Object]', '12']);

    await recordPromoteSkip(home, 'disk line', Symbol('note'));
    await recordPromoteSkip(home, 'second line', Object.create(null));
    await recordPromoteSkip(home, 'third line', 1);
    const logPath = join(supervisorDir(home), 'logs', 'supervisor.log');
    assert.equal(await readFile(logPath, 'utf8'), 'disk line\nsecond line\nthird line\n');

    for (const badHome of BAD_HOMES) {
      await rejectsError(() => recordPromoteSkip(badHome, 'must not write'), /home must be a non-blank string without NUL bytes/);
    }
    for (const supervisor of [Symbol('sup'), Object.create(null), 1, null, 'bad\0name', '']) {
      await rejectsError(
        () => recordPromoteSkip(home, 'bad supervisor', undefined, supervisor),
        /supervisor must be a string without NUL bytes|invalid supervisor name/,
      );
    }
    assert.equal(await readFile(logPath, 'utf8'), 'disk line\nsecond line\nthird line\n');
  });
});

test('resolveActionProjects rejects malformed home, action, and options and formats symbol fields', async () => {
  await withHome(async (home) => {
    for (const badHome of BAD_HOMES) {
      await rejectsError(
        () => resolveActionProjects(badHome, { type: 'unblock' }),
        /home must be a non-blank string without NUL bytes/,
      );
    }
    for (const action of [...NON_OBJECTS, []]) {
      await rejectsError(() => resolveActionProjects(home, action), /action must be a plain object/);
    }
    for (const options of [null, 1, 'opts', Symbol('opts'), [], true]) {
      await rejectsError(
        () => resolveActionProjects(home, { type: 'unblock' }, options),
        /options must be a plain object/,
      );
    }

    const options = Object.create(null);
    const notes = [];
    options.onNote = (line) => { notes.push(line); };
    const action = Object.create(null);
    action.type = Symbol('block');
    action.issue = Object.create(null);
    action.project = Symbol('project');
    action.slug = Object.create(null);
    const formatted = await resolveActionProjects(home, action, options);
    assert.deepEqual(formatted.projects, []);
    assert.match(formatted.skippedReason, /^Symbol\(block\) skipped:/);
    assert.equal(formatted.skippedReason.includes('#'), false);
    assert.equal(notes[0], formatted.skippedReason);

    const nulType = await resolveActionProjects(home, { type: 'unblock\0', issue: Symbol('issue') }, {});
    assert.equal(typeof nulType.skippedReason, 'string');
    assert.match(nulType.skippedReason, /skipped: supervisor/);
    assert.equal(nulType.skippedReason.includes('#'), false);

    await mkdir(join(home, '.solosteward'), { recursive: true });
    await writeFile(registryPath(home), `${JSON.stringify({
      projects: [
        null,
        'nope',
        { slug: 'bad\0slug', owner: 'acme', repo: 'bad', checkout: home },
        { slug: 'acme__nulowner', owner: 'acme\0', repo: 'widget', checkout: home },
        { slug: 'acme__widget', owner: 'acme', repo: 'widget', checkout: home, addedAt: '2026-01-01T00:00:00.000Z' },
      ],
    }, null, 2)}\n`);
    const filtered = await resolveActionProjects(home, { type: 'unblock', issue: 7 });
    assert.equal(filtered.projects.length, 1);
    assert.equal(filtered.projects[0].slug, 'acme__widget');
    assert.equal(filtered.skippedReason, undefined);
  });
});

test('applySessionDecision guards malformed action, input, now, forge errors, and listIssues payloads', async () => {
  await withHome(async (home) => {
    for (const badHome of BAD_HOMES) {
      await rejectsError(
        () => applySessionDecision(badHome, { type: 'unblock', issue: 1, by: 'owner', reply: 'go' }, {}),
        /home must be a non-blank string without NUL bytes/,
      );
    }
    for (const action of [...NON_OBJECTS, []]) {
      await rejectsError(
        () => applySessionDecision(home, action, {}),
        /action must be a plain object/,
      );
    }
    for (const input of [...NON_OBJECTS, []]) {
      await rejectsError(
        () => applySessionDecision(home, { type: 'unblock', issue: 1, by: 'owner', reply: 'go' }, input),
        /input must be a plain object/,
      );
    }

    const badType = Object.create(null);
    badType.type = Symbol('promote');
    badType.issue = 4;
    badType.by = Symbol('by');
    badType.reply = Object.create(null);
    const typeSkip = await applySessionDecision(home, badType, Object.create(null));
    assert.match(typeSkip.skippedReason, /Symbol\(promote\) skipped: action type must be unblock or block/);

    for (const issue of [Symbol('issue'), Object.create(null), '7', 0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, Number.MAX_SAFE_INTEGER + 1]) {
      const skipped = await applySessionDecision(home, { type: 'block', issue, by: Symbol('by'), reply: Object.create(null) }, {});
      assert.match(skipped.skippedReason, /^block skipped: issue must be a positive safe integer$/);
    }

    await addProject(home, { slug: 'acme__widget', owner: 'acme', repo: 'widget', checkout: home });
    const calls = [];
    const row = Object.create(null);
    row.number = 7;
    row.state = 'open';
    row.labels = ['ss:ask', Symbol('label'), null];
    const forge = {
      async listIssues() {
        return [null, undefined, 1, Symbol('row'), Object.create(null), { number: 7, state: 'closed', labels: ['ss:ask'] }, row, throwingGetter('labels')];
      },
      async removeLabels(...args) { calls.push(['remove', ...args]); },
      async addLabels(...args) { calls.push(['add', ...args]); },
      async comment(...args) { calls.push(['comment', ...args]); },
    };
    const before = Date.now();
    const input = Object.create(null);
    input.now = () => { throw new RangeError('invalid time'); };
    input.openForge = async () => forge;
    input.onNote = Symbol('note');
    input.outbox = { enqueue() { throw Object.create(null); }, flush: 'nope' };
    const action = Object.create(null);
    action.type = 'unblock';
    action.issue = 7;
    action.by = Symbol('self');
    action.reply = Object.create(null);
    action.project = Symbol('project');
    const applied = await applySessionDecision(home, action, input);
    const after = Date.now();
    assert.deepEqual(applied, {});
    assert.deepEqual(calls[0], ['remove', 7, ['ss:ask']]);
    assert.deepEqual(calls[1], ['add', 7, ['ss:go']]);
    assert.equal(calls[2][0], 'comment');
    assert.match(calls[2][2], /Resolved: Symbol\(self\)\n\[object Object\]/);
    assert.ok(after >= before);

    const nonFinite = await applySessionDecision(home, {
      type: 'block',
      issue: 7,
      by: ' owner ',
      reply: 'hold',
    }, {
      now: () => Number.POSITIVE_INFINITY,
      openForge: async () => forge,
    });
    assert.deepEqual(nonFinite, {});

    const symbolForge = await applySessionDecision(home, {
      type: 'unblock',
      issue: 9,
      by: Object.create(null),
      reply: Symbol('reply'),
    }, {
      openForge: async () => { throw Symbol('forge-fail'); },
    });
    assert.match(symbolForge.skippedReason, /openForge failed \(Symbol\(forge-fail\)\)/);
    const nullForge = await applySessionDecision(home, {
      type: 'block',
      issue: 9,
      by: 'owner',
      reply: 'hold',
    }, {
      now: Number.NaN,
      openForge: async () => { throw Object.create(null); },
    });
    assert.match(nullForge.skippedReason, /openForge failed \(\[object Object\]\)/);

    const notFunction = await applySessionDecision(home, {
      type: 'unblock',
      issue: 9,
      by: 'owner',
      reply: 'go',
    }, { openForge: Object.create(null) });
    assert.match(notFunction.skippedReason, /openForge must be a function/);

    for (const payload of [null, undefined, Object.create(null), 'issues', 5, Symbol('issues')]) {
      await rejectsError(
        () => applySessionDecision(home, { type: 'unblock', issue: 11, by: 'owner', reply: 'go' }, {
          openForge: async () => ({ async listIssues() { return payload; } }),
        }),
        /no pending supervisor notice/,
      );
    }
    await rejectsError(
      () => applySessionDecision(home, { type: 'block', issue: 11, by: 'owner', reply: 'go' }, {
        openForge: async () => ({
          listIssues() { throw Symbol('list'); },
          removeLabels: Symbol('remove'),
          addLabels: Object.create(null),
          comment: 1,
        }),
      }),
      /no pending supervisor notice/,
    );
    await rejectsError(
      () => applySessionDecision(home, { type: 'unblock', issue: 11, by: 'owner', reply: 'go' }, {
        openForge: async () => ({
          listIssues() { throw new TypeError('bad rows'); },
        }),
      }),
      /no pending supervisor notice/,
    );
    await rejectsError(
      () => applySessionDecision(home, { type: 'unblock', issue: 7, by: 'owner', reply: 'go' }, {
        now() { throw Symbol('now'); },
        openForge: async () => ({
          async listIssues() { return [{ number: 7, state: 'open', labels: ['ss:ask'] }]; },
          removeLabels: Object.create(null),
          addLabels() {},
          comment() {},
        }),
      }),
      /no pending supervisor notice/,
    );
  });
});
