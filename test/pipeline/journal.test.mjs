import assert from 'node:assert/strict';
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  INBOX_FILE,
  INBOX_MODULE,
  STATE_DIR,
  defaultStateDir,
  hasActiveClaim,
  inboxPath,
  openInbox,
  readJsonlJournal,
} from '../../runtime/inbox.ts';
import { INBOX_KIND } from '../../runtime/intake.ts';
import {
  blockLabeled,
  implementerFailBody,
  implementerRunBody,
  implementerRunId,
  issueBranchName,
  reviewFailCount,
  reviewIsTerminal,
  reviewJournalBody,
  reviewJournalId,
  reviewPassesMergeGate,
  runJournalStep,
} from '../../runtime/pipeline/journal.ts';

test('exports the D1 module marker', () => {
  assert.equal(INBOX_MODULE, 'inbox');
});

test('journal state is under .roundtable/state/', () => {
  const root = mkdtempSync(join(tmpdir(), 'rt-v2-journal-'));
  const inbox = openInbox(root);
  const row = { id: 'source_event_id:poll:1', kind: 'poll', body: { issue: 828 } };
  assert.equal(inbox.append(row), true);
  assert.equal(inbox.path, inboxPath(root));
  assert.equal(inbox.path, join(root, STATE_DIR, INBOX_FILE));
  assert.equal(defaultStateDir(root), join(root, STATE_DIR));
});

test('a second append of the same id is a no-op', () => {
  const root = mkdtempSync(join(tmpdir(), 'rt-v2-journal-'));
  const inbox = openInbox(root);
  const row = { id: 'timer:idle:1', kind: 'timer', body: {} };
  assert.equal(inbox.append(row), true);
  assert.equal(inbox.append({ ...row, body: { changed: true } }), false);
  assert.deepEqual(inbox.rows(), [row]);
  const lines = readFileSync(inbox.path, 'utf8').trim().split('\n');
  assert.equal(lines.length, 1);
  assert.equal(JSON.parse(lines[0]).type, 'row');
});

test('a kill between append and effect applies the effect once on replay', async () => {
  const root = mkdtempSync(join(tmpdir(), 'rt-v2-journal-'));
  const row = { id: 'merge:abc123', kind: 'merge', body: { head: 'abc123' } };
  {
    const inbox = openInbox(root);
    assert.equal(inbox.append(row), true);
    assert.equal(inbox.applied(row.id), false);
  }
  let runs = 0;
  {
    const inbox = openInbox(root);
    await inbox.replay(async () => {
      runs += 1;
    });
    assert.equal(runs, 1);
    assert.equal(inbox.applied(row.id), true);
  }
  {
    const inbox = openInbox(root);
    await inbox.replay(async () => {
      runs += 1;
    });
    assert.equal(runs, 1);
    const lines = readFileSync(inbox.path, 'utf8').trim().split('\n');
    assert.equal(lines.length, 2);
    assert.equal(JSON.parse(lines[1]).type, 'applied');
  }
});

test('a torn final line from a crash mid-write is ignored on restart', () => {
  const root = mkdtempSync(join(tmpdir(), 'rt-v2-journal-'));
  const row = { id: 'pr:feature-branch', kind: 'pr', body: { branch: 'feature-branch' } };
  const timer = { id: 'timer:due:2', kind: 'timer', body: {} };
  const after = { id: 'fix:req:1', kind: 'fix', body: { signature: 'suite-fail' } };
  const inbox = openInbox(root);
  assert.equal(inbox.append(row), true);
  appendFileSync(inbox.path, '{"type":"row","id":"timer:due:2","kind":"timer","body":{},');
  const reopened = openInbox(root);
  assert.deepEqual(reopened.rows(), [row]);
  assert.equal(reopened.append(timer), true);
  assert.equal(reopened.append(after), true);
  assert.deepEqual(openInbox(root).rows(), [row, timer, after]);
});

test('a corrupt line in the middle of the journal still fails closed', () => {
  const root = mkdtempSync(join(tmpdir(), 'rt-v2-journal-'));
  const good = JSON.stringify({
    type: 'row',
    id: 'review:head1',
    kind: 'review',
    body: {},
    at: 1,
  });
  const tail = JSON.stringify({
    type: 'row',
    id: 'review:head2',
    kind: 'review',
    body: {},
    at: 2,
  });
  mkdirSync(defaultStateDir(root), { recursive: true });
  writeFileSync(inboxPath(root), `${good}\n{not-json}\n${tail}\n`);
  assert.throws(() => openInbox(root), SyntaxError);
});

test('parseInboxLine rejects non-object JSONL rows with TypeError', () => {
  const nonObjects = ['null', '42', '"hello"', 'true', '[]', '["row"]'];
  for (const raw of nonObjects) {
    const root = mkdtempSync(join(tmpdir(), 'rt-v2-journal-'));
    mkdirSync(defaultStateDir(root), { recursive: true });
    writeFileSync(inboxPath(root), `${raw}\n`);
    assert.throws(() => openInbox(root), TypeError, `expected TypeError for ${raw}`);
  }
});

test('parseInboxLine rejects malformed row and applied records with TypeError', () => {
  const malformed = [
    JSON.stringify({ type: 'unknown' }),
    JSON.stringify({ type: 'row', kind: 'poll', body: {}, at: 1 }),
    JSON.stringify({ type: 'row', id: '', kind: 'poll', body: {}, at: 1 }),
    JSON.stringify({ type: 'row', id: '   ', kind: 'poll', body: {}, at: 1 }),
    JSON.stringify({ type: 'row', id: '\t\n', kind: 'poll', body: {}, at: 1 }),
    JSON.stringify({ type: 'row', id: 123, kind: 'poll', body: {}, at: 1 }),
    JSON.stringify({ type: 'row', id: 'r1', body: {}, at: 1 }),
    JSON.stringify({ type: 'row', id: 'r1', kind: '', body: {}, at: 1 }),
    JSON.stringify({ type: 'row', id: 'r1', kind: '  ', body: {}, at: 1 }),
    JSON.stringify({ type: 'row', id: 'r1', kind: '\r\t', body: {}, at: 1 }),
    JSON.stringify({ type: 'row', id: 'r1', kind: 42, body: {}, at: 1 }),
    JSON.stringify({ type: 'row', id: 'r1', kind: 'poll', at: 1 }),
    JSON.stringify({ type: 'row', id: 'r1', kind: 'poll', body: null, at: 1 }),
    JSON.stringify({ type: 'row', id: 'r1', kind: 'poll', body: [], at: 1 }),
    JSON.stringify({ type: 'row', id: 'r1', kind: 'poll', body: 'str', at: 1 }),
    JSON.stringify({ type: 'row', id: 'r1', kind: 'poll', body: {} }),
    JSON.stringify({ type: 'row', id: 'r1', kind: 'poll', body: {}, at: null }),
    JSON.stringify({ type: 'row', id: 'r1', kind: 'poll', body: {}, at: '1' }),
    '{"type":"row","id":"r1","kind":"poll","body":{},"at":1e309}',
    JSON.stringify({ type: 'applied', at: 1 }),
    JSON.stringify({ type: 'applied', id: '', at: 1 }),
    JSON.stringify({ type: 'applied', id: '   ', at: 1 }),
    JSON.stringify({ type: 'applied', id: '\t\n', at: 1 }),
    JSON.stringify({ type: 'applied', id: 99, at: 1 }),
    JSON.stringify({ type: 'applied', id: 'r1' }),
    JSON.stringify({ type: 'applied', id: 'r1', at: null }),
    JSON.stringify({ type: 'applied', id: 'r1', at: '1' }),
    '{"type":"applied","id":"r1","at":1e309}',
  ];
  for (const raw of malformed) {
    const root = mkdtempSync(join(tmpdir(), 'rt-v2-journal-'));
    mkdirSync(defaultStateDir(root), { recursive: true });
    writeFileSync(inboxPath(root), `${raw}\n`);
    assert.throws(() => openInbox(root), TypeError, `expected TypeError for ${raw}`);
  }
});

test('markApplied throws TypeError for empty, whitespace-only, or non-string ids without writing to disk', () => {
  const root = mkdtempSync(join(tmpdir(), 'rt-v2-journal-'));
  const inbox = openInbox(root);
  for (const bad of ['', '   ', '\t\n', null, undefined, 123, {}]) {
    assert.throws(() => inbox.markApplied(bad), TypeError);
  }
  assert.equal(existsSync(inbox.path), false);
});

test('append rejects non-object rows and whitespace-only id or kind without writing to disk', () => {
  const root = mkdtempSync(join(tmpdir(), 'rt-v2-journal-'));
  const inbox = openInbox(root);
  for (const badRow of [null, undefined, 42, 'row', true, []]) {
    assert.throws(() => inbox.append(badRow), TypeError);
  }
  for (const bad of ['', '   ', '\t\n', null, undefined, 123]) {
    assert.throws(() => inbox.append({ id: bad, kind: 'poll', body: {} }), TypeError);
    assert.throws(() => inbox.append({ id: 'ok:1', kind: bad, body: {} }), TypeError);
  }
  assert.equal(existsSync(inbox.path), false);
});

test('append clones body on store and row()/rows() return isolated copies', () => {
  const root = mkdtempSync(join(tmpdir(), 'rt-v2-journal-'));
  const inbox = openInbox(root);
  const body = { nested: { count: 1 }, tags: ['a'] };
  assert.equal(inbox.append({ id: 'clone:1', kind: 'poll', body }), true);

  body.nested.count = 999;
  body.tags.push('mutated-input');

  const expected = { id: 'clone:1', kind: 'poll', body: { nested: { count: 1 }, tags: ['a'] } };
  const fromRow = inbox.row('clone:1');
  assert.deepEqual(fromRow, expected);

  fromRow.body.nested.count = 2;
  fromRow.body.tags.push('mutated-row');

  const fromRows = inbox.rows();
  assert.deepEqual(fromRows, [expected]);

  fromRows[0].body.nested.count = 3;
  fromRows[0].body.tags.push('mutated-rows');

  assert.deepEqual(inbox.row('clone:1'), expected);
  assert.deepEqual(openInbox(root).rows(), [expected]);
});

test('readJsonlJournal skips blank CRLF lines cleanly', () => {
  const root = mkdtempSync(join(tmpdir(), 'rt-v2-journal-'));
  const first = JSON.stringify({ type: 'row', id: 'crlf:1', kind: 'poll', body: { n: 1 }, at: 1 });
  const second = JSON.stringify({ type: 'row', id: 'crlf:2', kind: 'fix', body: { n: 2 }, at: 2 });
  mkdirSync(defaultStateDir(root), { recursive: true });
  writeFileSync(inboxPath(root), `\r\n${first}\r\n\r\n${second}\r\n\r\n`);
  const inbox = openInbox(root);
  assert.deepEqual(inbox.rows(), [
    { id: 'crlf:1', kind: 'poll', body: { n: 1 } },
    { id: 'crlf:2', kind: 'fix', body: { n: 2 } },
  ]);
});

test('openInbox preserves first row on reload when duplicate row ids appear in the journal', () => {
  const root = mkdtempSync(join(tmpdir(), 'rt-v2-journal-'));
  const first = { type: 'row', id: 'dup:1', kind: 'poll', body: { seq: 1 }, at: 10 };
  const middle = { type: 'row', id: 'mid:1', kind: 'timer', body: { seq: 'mid' }, at: 15 };
  const duplicate = { type: 'row', id: 'dup:1', kind: 'fix', body: { seq: 2 }, at: 20 };
  mkdirSync(defaultStateDir(root), { recursive: true });
  writeFileSync(
    inboxPath(root),
    `${JSON.stringify(first)}\n${JSON.stringify(middle)}\n${JSON.stringify(duplicate)}\n`,
  );
  const inbox = openInbox(root);
  assert.deepEqual(inbox.row('dup:1'), { id: 'dup:1', kind: 'poll', body: { seq: 1 } });
  assert.deepEqual(inbox.rows(), [
    { id: 'dup:1', kind: 'poll', body: { seq: 1 } },
    { id: 'mid:1', kind: 'timer', body: { seq: 'mid' } },
  ]);
});

class InboxOptions {
  constructor(stateDir) {
    this.stateDir = stateDir;
  }
}

class BodyRecord {
  constructor() {
    this.issue = 1;
  }
}

test('defaultStateDir, inboxPath, and readJsonlJournal reject bad paths and trim padded paths', () => {
  const root = mkdtempSync(join(tmpdir(), 'rt-v2-journal-'));
  const state = defaultStateDir(root);
  mkdirSync(state, { recursive: true });
  const file = join(state, 'pad.jsonl');
  writeFileSync(file, '{"ok":true}\n');
  const badPaths = [null, undefined, 1, true, {}, [], '', '   ', '\t\n', 'foo\0bar', '\0', '  \0  '];
  for (const bad of badPaths) {
    assert.throws(() => defaultStateDir(bad), TypeError, `defaultStateDir ${String(bad)}`);
    assert.throws(() => inboxPath(bad, state), TypeError, `inboxPath root ${String(bad)}`);
    assert.throws(() => inboxPath(root, bad), TypeError, `inboxPath stateDir ${String(bad)}`);
    assert.throws(() => readJsonlJournal(bad, () => null), TypeError, `readJsonlJournal ${String(bad)}`);
  }

  assert.equal(defaultStateDir(`  ${root}  `), join(root, STATE_DIR));
  assert.equal(inboxPath(`  ${root}  `, `  ${state}  `), join(state, INBOX_FILE));
  assert.deepEqual(readJsonlJournal(`  ${file}  `, (slice) => JSON.parse(slice.toString('utf8'))), [
    { ok: true },
  ]);

  const padded = openInbox(`  ${root}  `);
  assert.equal(padded.path, join(root, STATE_DIR, INBOX_FILE));
});

test('readJsonlJournal eagerly rejects a non-function parseLine on missing or empty files', () => {
  const root = mkdtempSync(join(tmpdir(), 'rt-v2-journal-'));
  const missing = join(root, 'missing.jsonl');
  const empty = join(root, 'empty.jsonl');
  writeFileSync(empty, '');
  for (const bad of [null, undefined, 1, 'fn', {}, []]) {
    assert.throws(() => readJsonlJournal(missing, bad), TypeError);
    assert.throws(() => readJsonlJournal(empty, bad), TypeError);
    assert.throws(() => readJsonlJournal(`  ${empty}  `, bad), TypeError);
  }
  assert.equal(existsSync(missing), false);
  assert.equal(readFileSync(empty, 'utf8'), '');
});

test('openInbox rejects null and non-plain-object options', () => {
  const root = mkdtempSync(join(tmpdir(), 'rt-v2-journal-'));
  const state = defaultStateDir(root);
  for (const bad of [null, 1, 'opts', true, [], new Date(), /re/, new Map(), new Set(), new InboxOptions(state)]) {
    assert.throws(() => openInbox(root, bad), TypeError);
  }
  assert.equal(existsSync(inboxPath(root)), false);
  const inbox = openInbox(root, Object.create(null));
  assert.equal(inbox.path, inboxPath(root));
  assert.equal(openInbox(root, undefined).path, inbox.path);
  assert.throws(() => openInbox(root, { stateDir: '   ' }), TypeError);
  assert.throws(() => openInbox(root, { stateDir: 'bad\0dir' }), TypeError);
});

test('append rejects Date, RegExp, Map, Set, and class instances for row and body', () => {
  const root = mkdtempSync(join(tmpdir(), 'rt-v2-journal-'));
  const inbox = openInbox(root);
  for (const bad of [new Date(), /re/, new Map(), new Set(), new BodyRecord()]) {
    assert.throws(() => inbox.append(bad), TypeError);
    assert.throws(() => inbox.append({ id: 'bad:1', kind: 'poll', body: bad }), TypeError);
  }
  assert.equal(existsSync(inbox.path), false);
  assert.equal(inbox.append({ id: 'ok:1', kind: 'poll', body: Object.create(null) }), true);
});

test('replay eagerly rejects a non-function effect when nothing is pending', () => {
  const root = mkdtempSync(join(tmpdir(), 'rt-v2-journal-'));
  const inbox = openInbox(root);
  for (const bad of [null, undefined, 1, 'effect', {}, []]) {
    assert.throws(() => inbox.replay(bad), TypeError);
  }
  assert.equal(existsSync(inbox.path), false);
  assert.equal(inbox.rows().length, 0);
});

test('hasActiveClaim returns false for malformed inbox or rows and skips non-plain entries', () => {
  assert.equal(hasActiveClaim(null), false);
  assert.equal(hasActiveClaim(undefined), false);
  assert.equal(hasActiveClaim(1), false);
  assert.equal(hasActiveClaim('inbox'), false);
  assert.equal(hasActiveClaim(true), false);
  assert.equal(hasActiveClaim({}), false);
  assert.equal(hasActiveClaim([]), false);
  assert.equal(hasActiveClaim({ rows() { return []; } }), false);
  assert.equal(hasActiveClaim({ applied() { return false; } }), false);
  assert.equal(hasActiveClaim({ rows: 'nope', applied() { return false; } }), false);
  assert.equal(hasActiveClaim({ rows() { return []; }, applied: 'nope' }), false);
  for (const rows of [null, undefined, {}, 'rows', 1]) {
    assert.equal(hasActiveClaim({ rows() { return rows; }, applied() { return false; } }), false);
  }

  class ClaimRow {
    constructor() {
      this.kind = 'claim';
      this.id = 'class-claim';
    }
  }
  const skipped = [null, undefined, 1, 'row', [], new Date(), /re/, new Map(), new Set(), new ClaimRow()];
  assert.equal(
    hasActiveClaim({
      rows() {
        return skipped;
      },
      applied() {
        return false;
      },
    }),
    false,
  );
  assert.equal(
    hasActiveClaim({
      rows() {
        return [...skipped, { kind: 'timer', id: 't1' }, { kind: 'claim', id: 'c1' }];
      },
      applied(id) {
        return id === 'c1';
      },
    }),
    false,
  );
  assert.equal(
    hasActiveClaim({
      rows() {
        return [...skipped, { kind: 'claim', id: 'c2' }];
      },
      applied() {
        return false;
      },
    }),
    true,
  );

  const root = mkdtempSync(join(tmpdir(), 'rt-v2-journal-'));
  const inbox = openInbox(root);
  assert.equal(hasActiveClaim(inbox), false);
  assert.equal(inbox.append({ id: 'claim:1', kind: 'claim', body: {} }), true);
  assert.equal(hasActiveClaim(inbox), true);
  inbox.markApplied('claim:1');
  assert.equal(hasActiveClaim(inbox), false);
});

function assertTypeError(fn, label) {
  const none = Symbol('none');
  let caught = none;
  try {
    fn();
  } catch (err) {
    caught = err;
  }
  assert.notEqual(caught, none, label);
  let isType = false;
  try {
    isType = caught instanceof TypeError;
  } catch {
    isType = false;
  }
  assert.equal(isType, true, label);
}

function withPrototype(props, fn) {
  const keys = Object.keys(props);
  for (const key of keys) {
    Object.defineProperty(Object.prototype, key, {
      configurable: true,
      enumerable: false,
      ...props[key],
    });
  }
  try {
    return fn();
  } finally {
    for (const key of keys) delete Object.prototype[key];
  }
}

test('path helpers, openInbox, readJsonlJournal, append, markApplied, and replay reject Symbol and Object.create(null)', () => {
  const root = mkdtempSync(join(tmpdir(), 'rt-v2-journal-'));
  const state = defaultStateDir(root);
  mkdirSync(state, { recursive: true });
  const file = join(state, 'pad.jsonl');
  writeFileSync(file, '{"ok":true}\n');
  const before = readFileSync(file, 'utf8');
  const symbol = Symbol('bad');
  const nullProto = Object.create(null);
  for (const bad of [symbol, Symbol(), nullProto]) {
    assertTypeError(() => defaultStateDir(bad), 'defaultStateDir');
    assertTypeError(() => inboxPath(bad, state), 'inboxPath root');
    assertTypeError(() => inboxPath(root, bad), 'inboxPath stateDir');
    assertTypeError(() => readJsonlJournal(bad, () => null), 'readJsonlJournal file');
    assertTypeError(() => readJsonlJournal(file, bad), 'readJsonlJournal parseLine');
    assertTypeError(() => openInbox(bad), 'openInbox root');
  }
  for (const bad of [symbol, Symbol()]) {
    assertTypeError(() => openInbox(root, bad), 'openInbox options');
  }
  assert.equal(openInbox(root, nullProto).path, inboxPath(root));
  assert.equal(readFileSync(file, 'utf8'), before);
  assert.equal(existsSync(inboxPath(root)), false);

  const inbox = openInbox(root);
  assert.equal(inbox.append({ id: 'keep:1', kind: 'poll', body: { n: 1 } }), true);
  for (const bad of [symbol, Symbol(), nullProto, 1n, true]) {
    assertTypeError(() => inbox.append(bad), 'append row');
    assertTypeError(() => inbox.markApplied(bad), 'markApplied');
    assertTypeError(() => inbox.replay(bad), 'replay');
    assert.equal(inbox.row(bad), undefined);
    assert.equal(inbox.applied(bad), false);
  }
  assert.equal(inbox.applied('keep:1'), false);
  assert.deepEqual(inbox.row('keep:1'), { id: 'keep:1', kind: 'poll', body: { n: 1 } });
  const lines = readFileSync(inbox.path, 'utf8').trim().split('\n');
  assert.equal(lines.length, 1);
});

test('openInbox accepts null-prototype options and ignores inherited stateDir', () => {
  const root = mkdtempSync(join(tmpdir(), 'rt-v2-journal-'));
  const state = defaultStateDir(root);
  const custom = join(root, 'custom-state');
  const nullOptions = Object.create(null);
  nullOptions.stateDir = `  ${custom}  `;
  const inbox = openInbox(root, nullOptions);
  assert.equal(inbox.path, join(custom, INBOX_FILE));
  assert.equal(openInbox(root, Object.create(null)).path, inboxPath(root));

  withPrototype({ stateDir: { value: join(root, 'evil-state') } }, () => {
    const ignored = openInbox(root, {});
    assert.equal(ignored.path, inboxPath(root));
    assert.equal(existsSync(join(root, 'evil-state', INBOX_FILE)), false);
  });

  const throwingSymbol = {};
  Object.defineProperty(throwingSymbol, 'stateDir', {
    enumerable: true,
    get() {
      throw Symbol('stateDir');
    },
  });
  const throwingNull = Object.create(null);
  Object.defineProperty(throwingNull, 'stateDir', {
    enumerable: true,
    get() {
      throw Object.create(null);
    },
  });
  assertTypeError(() => openInbox(root, throwingSymbol), 'throwing stateDir symbol');
  assertTypeError(() => openInbox(root, throwingNull), 'throwing stateDir null');
  assertTypeError(() => openInbox(root, { stateDir: Symbol('dir') }), 'symbol stateDir');
  assertTypeError(() => openInbox(root, { stateDir: Object.create(null) }), 'null stateDir');
  assert.equal(existsSync(join(state, INBOX_FILE)), false);
});

test('append accepts null-prototype rows and bodies and rejects inherited or throwing fields', () => {
  const root = mkdtempSync(join(tmpdir(), 'rt-v2-journal-'));
  const inbox = openInbox(root);
  const row = Object.create(null);
  row.id = 'null:1';
  row.kind = 'poll';
  row.body = Object.create(null);
  row.body.n = 1;
  assert.equal(inbox.append(row), true);
  assert.deepEqual(inbox.row('null:1'), { id: 'null:1', kind: 'poll', body: { n: 1 } });

  withPrototype(
    {
      id: { value: 'inherited-id' },
      kind: { value: 'poll' },
      body: { value: { n: 9 } },
    },
    () => {
      assertTypeError(() => inbox.append({}), 'inherited row fields');
      assertTypeError(() => inbox.append({ id: 'own:1', body: {} }), 'inherited kind');
      assertTypeError(() => inbox.append({ id: 'own:2', kind: 'poll' }), 'inherited body');
    },
  );

  const throwId = { kind: 'poll', body: {} };
  Object.defineProperty(throwId, 'id', {
    enumerable: true,
    get() {
      throw Symbol('id');
    },
  });
  const throwKind = { id: 'throw:kind', body: {} };
  Object.defineProperty(throwKind, 'kind', {
    enumerable: true,
    get() {
      throw Object.create(null);
    },
  });
  const throwBody = { id: 'throw:body', kind: 'poll' };
  Object.defineProperty(throwBody, 'body', {
    enumerable: true,
    get() {
      throw Symbol('body');
    },
  });
  const throwNested = { id: 'throw:nested', kind: 'poll', body: {} };
  Object.defineProperty(throwNested.body, 'n', {
    enumerable: true,
    get() {
      throw Object.create(null);
    },
  });
  assertTypeError(() => inbox.append(throwId), 'throwing id');
  assertTypeError(() => inbox.append(throwKind), 'throwing kind');
  assertTypeError(() => inbox.append(throwBody), 'throwing body');
  assertTypeError(() => inbox.append(throwNested), 'throwing nested');
  assert.deepEqual(inbox.rows(), [{ id: 'null:1', kind: 'poll', body: { n: 1 } }]);
});

test('parseInboxLine ignores inherited record fields and does not coerce type with String()', () => {
  const root = mkdtempSync(join(tmpdir(), 'rt-v2-journal-'));
  mkdirSync(defaultStateDir(root), { recursive: true });
  const file = inboxPath(root);
  writeFileSync(file, '{}\n');
  withPrototype(
    {
      type: { value: 'row' },
      id: { value: 'inherited' },
      kind: { value: 'poll' },
      body: { value: {} },
      at: { value: 1 },
    },
    () => {
      assertTypeError(() => openInbox(root), 'inherited record');
    },
  );
  assert.equal(readFileSync(file, 'utf8'), '{}\n');

  writeFileSync(file, `${JSON.stringify({ type: { evil: true }, id: 'obj-type' })}\n`);
  const originalToString = Object.prototype.toString;
  const originalValueOf = Object.prototype.valueOf;
  Object.prototype.toString = function throwingToString() {
    throw Symbol('toString');
  };
  Object.prototype.valueOf = function throwingValueOf() {
    throw Object.create(null);
  };
  try {
    assertTypeError(() => openInbox(root), 'throwing type coercion');
  } finally {
    Object.prototype.toString = originalToString;
    Object.prototype.valueOf = originalValueOf;
  }

  const good = JSON.stringify({ type: 'row', id: 'kept:1', kind: 'poll', body: { n: 1 }, at: 4 });
  writeFileSync(file, `${good}\n`);
  withPrototype({ kind: { value: 'claim' }, id: { value: 'stolen' }, at: { value: 99 } }, () => {
    const inbox = openInbox(root);
    assert.deepEqual(inbox.row('kept:1'), { id: 'kept:1', kind: 'poll', body: { n: 1 } });
    assert.equal(inbox.row('stolen'), undefined);
  });
});

test('hasActiveClaim guards throwing getters, non-Error throws, non-string ids, and inherited claim fields', () => {
  assert.equal(hasActiveClaim(Symbol('inbox')), false);
  assert.equal(hasActiveClaim(Symbol()), false);
  assert.equal(hasActiveClaim(Object.create(null)), false);

  const nullInbox = Object.create(null);
  nullInbox.rows = () => [{ kind: 'claim', id: 'null-claim' }];
  nullInbox.applied = () => false;
  assert.equal(hasActiveClaim(nullInbox), true);

  const throwingRows = {};
  Object.defineProperty(throwingRows, 'rows', {
    get() {
      throw Symbol('rows');
    },
  });
  Object.defineProperty(throwingRows, 'applied', {
    value() {
      return false;
    },
  });
  const throwingApplied = {};
  Object.defineProperty(throwingApplied, 'rows', {
    value() {
      return [];
    },
  });
  Object.defineProperty(throwingApplied, 'applied', {
    get() {
      throw Object.create(null);
    },
  });
  assert.equal(hasActiveClaim(throwingRows), false);
  assert.equal(hasActiveClaim(throwingApplied), false);
  assert.equal(
    hasActiveClaim({
      rows() {
        throw Symbol('list');
      },
      applied() {
        return false;
      },
    }),
    false,
  );
  assert.equal(
    hasActiveClaim({
      rows() {
        throw Object.create(null);
      },
      applied() {
        return false;
      },
    }),
    false,
  );
  assert.equal(
    hasActiveClaim({
      rows() {
        return [{ kind: 'claim', id: 'c-throw' }];
      },
      applied() {
        throw Symbol('applied');
      },
    }),
    false,
  );
  assert.equal(
    hasActiveClaim({
      rows() {
        return [{ kind: 'claim', id: 'c-null' }];
      },
      applied() {
        throw Object.create(null);
      },
    }),
    false,
  );

  const calls = [];
  const throwingRow = {};
  Object.defineProperty(throwingRow, 'kind', {
    enumerable: true,
    get() {
      throw Symbol('kind');
    },
  });
  Object.defineProperty(throwingRow, 'id', {
    enumerable: true,
    get() {
      throw Object.create(null);
    },
  });
  assert.equal(
    hasActiveClaim({
      rows() {
        return [
          throwingRow,
          { kind: 'claim', id: Symbol('id') },
          { kind: 'claim', id: Object.create(null) },
          { kind: 'claim', id: 1 },
          { kind: 'claim', id: null },
          { kind: 'claim', id: undefined },
          { kind: 'timer', id: 'timer' },
          { kind: 'claim', id: 'live' },
        ];
      },
      applied(id) {
        calls.push(id);
        return false;
      },
    }),
    true,
  );
  assert.deepEqual(calls, ['live']);

  withPrototype(
    {
      kind: { value: 'claim' },
      id: { value: 'inherited-claim' },
    },
    () => {
      assert.equal(
        hasActiveClaim({
          rows() {
            return [{}];
          },
          applied() {
            return false;
          },
        }),
        false,
      );
    },
  );

  withPrototype(
    {
      kind: {
        get() {
          throw Symbol('inherited-kind');
        },
      },
      id: {
        get() {
          throw Object.create(null);
        },
      },
    },
    () => {
      assert.equal(
        hasActiveClaim({
          rows() {
            return [{}];
          },
          applied() {
            return false;
          },
        }),
        false,
      );
    },
  );
});

const JOURNAL_BAD_ISSUES = [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, Number.MAX_SAFE_INTEGER + 1, '1', null, undefined, true, false, 1n, Symbol('issue'), Object.create(null), {}, [], () => {}];

function throwingGetter(key, thrown) {
  const record = {};
  Object.defineProperty(record, key, {
    enumerable: true,
    configurable: true,
    get() {
      throw thrown;
    },
  });
  return record;
}

function nullProto(props) {
  const record = Object.create(null);
  Object.assign(record, props);
  return record;
}

function journalStepInbox() {
  const rows = new Map();
  const applied = new Set();
  const calls = [];
  return {
    calls,
    applied(id) {
      calls.push(['applied', id]);
      return applied.has(id);
    },
    row(id) {
      calls.push(['row', id]);
      return rows.get(id);
    },
    append(row) {
      calls.push(['append', row.id]);
      rows.set(row.id, row);
      return true;
    },
    markApplied(id) {
      calls.push(['markApplied', id]);
      applied.add(id);
    },
    rows() {
      return [...rows.values()];
    },
  };
}

test('journal exports guard Symbol and Object.create(null) without template TypeError', () => {
  for (const bad of [Symbol('issue'), Symbol(), Object.create(null), 1n, null, undefined, '7', 0, -1, 1.5, Number.NaN, {}, []]) {
    assertTypeError(() => issueBranchName(bad), `issueBranchName ${typeof bad}`);
  }
  for (const bad of [Symbol('head'), Symbol(), Object.create(null), 1n, null, undefined, 0, {}, []]) {
    assertTypeError(() => reviewJournalId(bad), `reviewJournalId ${typeof bad}`);
  }
  assert.equal(issueBranchName(1880), 'ss/1880');
  assert.equal(reviewJournalId('  abc123  '), 'review:abc123');
  for (const bad of ['', '   ', '\t', 'abc\ndef', 'abc\rdef', 'abc\x00def', 'abc\x7fdef', ' \n abc']) {
    assertTypeError(() => reviewJournalId(bad), `reviewJournalId ${JSON.stringify(bad)}`);
  }
});

test('runJournalStep reads row.id once and rejects malformed inbox, row, and effect', async () => {
  const applied = journalStepInbox();
  applied.markApplied('done');
  applied.calls.length = 0;
  await assert.rejects(runJournalStep(applied, { id: 'done', kind: 'merge', body: {} }, 'nope'), TypeError);
  assert.deepEqual(applied.calls, []);

  for (const bad of [null, undefined, 1, 'inbox', true, Symbol('inbox')]) {
    await assert.rejects(runJournalStep(bad, { id: 'x', kind: 'merge', body: {} }, () => {}), TypeError);
  }
  const nullInbox = Object.create(null);
  nullInbox.applied = () => false;
  nullInbox.row = () => undefined;
  nullInbox.append = () => true;
  await assert.rejects(runJournalStep(nullInbox, { id: 'x', kind: 'merge', body: {} }, () => {}), /markApplied/);

  for (const name of ['applied', 'row', 'append', 'markApplied']) {
    const inbox = journalStepInbox();
    Object.defineProperty(inbox, name, {
      configurable: true,
      get() {
        throw Symbol(name);
      },
    });
    await assert.rejects(runJournalStep(inbox, { id: 'x', kind: 'merge', body: {} }, () => {}), TypeError);
    assert.deepEqual(inbox.calls, []);
  }

  class MethodInbox {
    constructor() {
      this.calls = [];
      this.rowsMap = new Map();
      this.done = new Set();
    }
    applied(id) {
      this.calls.push(['applied', id]);
      return this.done.has(id);
    }
    row(id) {
      this.calls.push(['row', id]);
      return this.rowsMap.get(id);
    }
    append(row) {
      this.calls.push(['append', row.id]);
      this.rowsMap.set(row.id, row);
    }
    markApplied(id) {
      this.calls.push(['markApplied', id]);
      this.done.add(id);
    }
  }
  const classInbox = new MethodInbox();
  await runJournalStep(classInbox, { id: 'class-1', kind: 'merge', body: { n: 1 } }, () => {});
  assert.deepEqual(classInbox.calls.map((call) => call[1]), ['class-1', 'class-1', 'class-1', 'class-1', 'class-1']);

  let reads = 0;
  const mutating = { kind: 'merge', body: { n: 1 } };
  Object.defineProperty(mutating, 'id', {
    enumerable: true,
    get() {
      reads += 1;
      return reads === 1 ? 'stable-id' : `split-${reads}`;
    },
  });
  const inbox = journalStepInbox();
  let ran = 0;
  await runJournalStep(inbox, mutating, async () => {
    ran += 1;
  });
  assert.equal(ran, 1);
  assert.equal(reads, 1);
  assert.deepEqual(inbox.calls.map((call) => call[1]), ['stable-id', 'stable-id', 'stable-id', 'stable-id', 'stable-id']);
  await runJournalStep(inbox, { id: 'stable-id', kind: 'merge', body: {} }, async () => {
    ran += 1;
  });
  assert.equal(ran, 1);

  const throwing = throwingGetter('id', Symbol('id'));
  throwing.kind = 'merge';
  throwing.body = {};
  const quiet = journalStepInbox();
  await assert.rejects(runJournalStep(quiet, throwing, () => {}), TypeError);
  assert.deepEqual(quiet.calls, []);

  const nullRow = nullProto({ id: 'null-row', kind: 'merge', body: nullProto({ n: 1 }) });
  const nullInboxOk = Object.create(null);
  const seen = [];
  nullInboxOk.applied = (id) => {
    seen.push(id);
    return false;
  };
  nullInboxOk.row = () => undefined;
  nullInboxOk.append = (row) => {
    seen.push(row.id);
  };
  nullInboxOk.markApplied = (id) => {
    seen.push(id);
  };
  await runJournalStep(nullInboxOk, nullRow, () => {});
  assert.deepEqual(seen, ['null-row', 'null-row', 'null-row', 'null-row']);

  for (const badRow of [null, undefined, 1, 'row', true, Symbol('row'), [], Object.create({ id: 'proto' }), { id: '' }, { id: '   ' }, { id: 1 }, { id: null }]) {
    await assert.rejects(runJournalStep(journalStepInbox(), badRow, () => {}), TypeError);
  }
});

test('blockLabeled guards malformed ctx, inherited fields, throwing getters, and NUL paths', async () => {
  const workspace = mkdtempSync(join(tmpdir(), 'rt-journal-guard-'));
  const calls = [];
  const forge = {
    async addComment(issueNumber, comment) {
      calls.push(['comment', issueNumber, comment, this.tag]);
    },
    async addLabels(issueNumber, labels) {
      calls.push(['labels', issueNumber, labels]);
    },
    tag: 'own',
  };
  const ctx = nullProto({ workspace, forge });
  await blockLabeled(ctx, 7, 'block:7', 'implementer_blocked', nullProto({ issue: 7 }), 'blocked');
  assert.deepEqual(calls, [['comment', 7, 'blocked', 'own'], ['labels', 7, ['ss:blocked']]]);
  assert.equal(openInbox(workspace).row('block:7').kind, 'implementer_blocked');

  calls.length = 0;
  await blockLabeled(ctx, 7, 'block:7', 'implementer_blocked', { issue: 7 }, 'again');
  assert.deepEqual(calls, []);

  const unlabeled = [];
  await blockLabeled(
    { workspace, forge: { async addComment(_n, comment) { unlabeled.push(comment); }, addLabels: true } },
    8,
    'block:8',
    'review_blocked',
    { issue: 8 },
    'no-label',
  );
  assert.deepEqual(unlabeled, ['no-label']);

  class LabelForge {
    constructor() {
      this.comments = [];
    }
    async addComment(_issueNumber, comment) {
      this.comments.push(comment);
    }
  }
  const classForge = new LabelForge();
  await blockLabeled({ workspace, forge: classForge }, 9, 'block:9', 'fixer_blocked', { issue: 9 }, 'classy');
  assert.deepEqual(classForge.comments, ['classy']);

  const sentinel = {
    async addComment() {
      calls.push('sentinel-comment');
    },
    async addLabels() {
      calls.push('sentinel-labels');
    },
  };
  calls.length = 0;
  const badCtx = [
    null,
    undefined,
    [],
    1,
    'ctx',
    Symbol('ctx'),
    Object.create(null),
    { forge: sentinel },
    { workspace: '', forge: sentinel },
    { workspace: '   ', forge: sentinel },
    { workspace: 'ok\0path', forge: sentinel },
    { workspace: '\0', forge: sentinel },
    { workspace, forge: null },
    { workspace, forge: {} },
    { workspace, forge: { addComment: 'nope' } },
    { workspace, forge: Symbol('forge') },
    { workspace, forge: Object.create(null) },
  ];
  for (const ctxValue of badCtx) {
    await assert.rejects(blockLabeled(ctxValue, 7, 'block:bad', 'kind', { ok: true }, 'c'), TypeError);
  }
  await withPrototype({ workspace: { value: workspace }, forge: { value: sentinel } }, async () => {
    await assert.rejects(blockLabeled({}, 7, 'block:inherited', 'kind', { ok: true }, 'c'), TypeError);
  });
  const throwWorkspace = {};
  Object.defineProperty(throwWorkspace, 'workspace', {
    enumerable: true,
    get() {
      throw Symbol('workspace');
    },
  });
  throwWorkspace.forge = sentinel;
  const throwForge = { workspace };
  Object.defineProperty(throwForge, 'forge', {
    enumerable: true,
    get() {
      throw Object.create(null);
    },
  });
  const throwComment = {
    workspace,
    forge: throwingGetter('addComment', Symbol('addComment')),
  };
  const throwLabels = {
    workspace,
    forge: {
      addComment() {},
      get addLabels() {
        throw Symbol('addLabels');
      },
    },
  };
  for (const ctxValue of [throwWorkspace, throwForge, throwComment, throwLabels]) {
    await assert.rejects(blockLabeled(ctxValue, 7, 'block:throw', 'kind', { ok: true }, 'c'), TypeError);
  }
  for (const badIssue of JOURNAL_BAD_ISSUES) {
    await assert.rejects(blockLabeled({ workspace, forge: sentinel }, badIssue, 'block:bad', 'kind', { ok: true }, 'c'), TypeError);
  }
  for (const bad of ['', '   ', '\t', null, undefined, 1, Symbol('id'), Object.create(null)]) {
    await assert.rejects(blockLabeled({ workspace, forge: sentinel }, 7, bad, 'kind', { ok: true }, 'c'), TypeError);
    await assert.rejects(blockLabeled({ workspace, forge: sentinel }, 7, 'block:bad', bad, { ok: true }, 'c'), TypeError);
    await assert.rejects(blockLabeled({ workspace, forge: sentinel }, 7, 'block:other', 'kind', { ok: true }, bad), TypeError);
  }
  for (const badBody of [null, undefined, [], 'body', 1, Symbol('body'), new Date(), Object.create({ issue: 1 })]) {
    await assert.rejects(blockLabeled({ workspace, forge: sentinel }, 7, 'block:body', 'kind', badBody, 'c'), TypeError);
  }
  await blockLabeled({ workspace, forge: sentinel }, 7, 'block:null-body', 'kind', Object.create(null), 'null-body');
  assert.deepEqual(calls, ['sentinel-comment', 'sentinel-labels']);
  rmSync(workspace, { recursive: true, force: true });
});

test('journal body builders read own properties and ignore inherited or throwing fields', () => {
  const value = {
    runId: 'run-1',
    status: 'ok',
    verdict: 'pass',
    head: 'abc123',
    usage: { input: 3, output: 4, parseOk: true },
  };
  assert.deepEqual(implementerRunBody(7, value), {
    issue: 7,
    runId: 'run-1',
    head: 'abc123',
    usage: value.usage,
  });
  assert.equal(implementerFailBody(7, { ...value, status: 'error', detail: '  boom  ' }).detail, '  boom  ');
  assert.equal('detail' in implementerFailBody(7, { ...value, detail: '  \n  ' }), false);
  const nullResult = nullProto({ runId: 'null-run', head: 'null-head', usage: nullProto({ input: 1 }) });
  assert.equal(implementerRunBody(7, nullResult).runId, 'null-run');
  assert.equal(implementerRunBody(7, Object.create(null)).runId, undefined);

  const thrown = throwingGetter('runId', Symbol('run'));
  Object.defineProperty(thrown, 'head', { get() { throw Object.create(null); } });
  Object.defineProperty(thrown, 'usage', { get() { throw new TypeError('usage'); } });
  Object.defineProperty(thrown, 'status', { get() { throw Symbol('status'); } });
  Object.defineProperty(thrown, 'detail', { get() { throw Symbol('detail'); } });
  Object.defineProperty(thrown, 'verdict', { get() { throw Symbol('verdict'); } });
  const safe = implementerRunBody(3, thrown);
  assert.equal(safe.runId, undefined);
  assert.equal(safe.head, undefined);
  assert.equal(safe.usage, undefined);
  const failed = implementerFailBody(3, thrown);
  assert.equal(failed.status, undefined);
  assert.equal('detail' in failed, false);

  withPrototype(
    {
      runId: { value: 'inherited-run' },
      head: { value: 'inherited-head' },
      usage: { value: { input: 9 } },
      status: { value: 'ok' },
      verdict: { value: 'pass' },
      detail: { value: 'inherited-detail' },
      branch: { value: 'ss/inherited' },
    },
    () => {
      const ignored = implementerRunBody(4, {});
      assert.equal(ignored.runId, undefined);
      assert.equal(ignored.head, undefined);
      assert.equal(ignored.usage, undefined);
      assert.equal(Object.hasOwn(implementerFailBody(4, {}), 'detail'), false);
      assertTypeError(() => reviewJournalBody(4, {}, value, null), 'inherited input');
      assertTypeError(() => reviewJournalBody(4, { branch: 'ss/4' }, value, null), 'inherited head');
    },
  );

  const throwInput = { head: 'abc' };
  Object.defineProperty(throwInput, 'branch', { get() { throw Symbol('branch'); } });
  assertTypeError(() => reviewJournalBody(7, throwInput, value, null), 'throwing branch');
  assert.deepEqual(reviewJournalBody(7, nullProto({ branch: 'ss/7', head: 'abc' }), nullResult, null), {
    issue: 7,
    branch: 'ss/7',
    head: 'abc',
    status: undefined,
    verdict: undefined,
    runId: 'null-run',
    implementerRunId: null,
    usage: nullResult.usage,
  });

  for (const bad of JOURNAL_BAD_ISSUES) {
    assertTypeError(() => implementerRunBody(bad, value), 'run issue');
    assertTypeError(() => implementerFailBody(bad, value), 'fail issue');
    assertTypeError(() => reviewJournalBody(bad, { branch: 'ss/7', head: 'abc' }, value, null), 'review issue');
  }
  for (const bad of [null, undefined, 1, 'row', true, Symbol('result'), false]) {
    assertTypeError(() => implementerRunBody(7, bad), 'run result');
    assertTypeError(() => implementerFailBody(7, bad), 'fail result');
    assertTypeError(() => reviewJournalBody(7, { branch: 'ss/7', head: 'abc' }, bad, null), 'review result');
    assertTypeError(() => reviewJournalBody(7, bad, value, null), 'review input');
  }
});

test('review helpers ignore malformed, inherited, throwing, sparse, Symbol, and null-prototype inputs', () => {
  const passing = {
    id: 'review:abc',
    kind: INBOX_KIND.review,
    body: { status: 'ok', verdict: 'pass', runId: '  rev-1  ' },
  };
  assert.equal(reviewIsTerminal({ kind: INBOX_KIND.review, body: { status: 'timeout' } }), true);
  assert.equal(reviewIsTerminal(passing), true);
  assert.equal(reviewPassesMergeGate(passing, 'impl-1', 'fixer-1'), true);
  assert.equal(reviewPassesMergeGate(passing, '  rev-1  ', null), false);
  assert.equal(reviewPassesMergeGate(passing, Symbol('impl'), Object.create(null)), true);

  const nullRow = nullProto({
    kind: INBOX_KIND.review,
    body: nullProto({ status: 'ok', verdict: 'reject', runId: 'rev-null' }),
  });
  assert.equal(reviewIsTerminal(nullRow), true);
  assert.equal(reviewPassesMergeGate(nullProto({
    kind: INBOX_KIND.review,
    body: nullProto({ status: 'ok', verdict: 'pass', runId: 'rev-null' }),
  }), 'impl-1'), true);

  for (const bad of [null, undefined, 1, 'row', true, Symbol('row'), Object.create(null), []]) {
    assert.equal(reviewIsTerminal(bad), false);
    assert.equal(reviewPassesMergeGate(bad, 'impl-1', 'fixer-1'), false);
  }

  withPrototype(
    {
      kind: { value: INBOX_KIND.review },
      body: { value: { status: 'timeout', verdict: 'pass', runId: 'rev-1', head: 'abc' } },
      status: { value: 'ok' },
      verdict: { value: 'pass' },
      runId: { value: 'rev-1' },
      head: { value: 'abc' },
    },
    () => {
      assert.equal(reviewIsTerminal({}), false);
      assert.equal(reviewIsTerminal({ kind: INBOX_KIND.review, body: {} }), false);
      assert.equal(reviewPassesMergeGate({ kind: INBOX_KIND.review, body: { status: 'ok', verdict: 'pass' } }, 'impl-1'), false);
      assert.equal(reviewFailCount({ rows: () => [{ body: { head: 'abc' } }] }, 'abc'), 0);
    },
  );

  const throwKind = throwingGetter('kind', Symbol('kind'));
  throwKind.body = { status: 'timeout' };
  const throwBody = { kind: INBOX_KIND.review };
  Object.defineProperty(throwBody, 'body', { get() { throw Object.create(null); } });
  const throwStatus = { kind: INBOX_KIND.review, body: throwingGetter('status', Symbol('status')) };
  const throwVerdict = { kind: INBOX_KIND.review, body: { status: 'ok' } };
  Object.defineProperty(throwVerdict.body, 'verdict', { get() { throw Symbol('verdict'); } });
  const throwRun = { kind: INBOX_KIND.review, body: { status: 'ok', verdict: 'pass' } };
  Object.defineProperty(throwRun.body, 'runId', { get() { throw new TypeError('runId'); } });
  for (const bad of [throwKind, throwBody, throwStatus, throwVerdict]) {
    assert.equal(reviewIsTerminal(bad), false);
    assert.equal(reviewPassesMergeGate(bad, 'impl-1'), false);
  }
  assert.equal(reviewIsTerminal(throwRun), true);
  assert.equal(reviewPassesMergeGate(throwRun, 'impl-1'), false);

  const rows = new Map([
    ['implementer:run:10', nullProto({ body: nullProto({ runId: '  run-10  ' }) })],
    ['implementer:run:11', { body: { runId: '   \t ' } }],
  ]);
  const inbox = {
    row(id) {
      return rows.get(id);
    },
  };
  assert.equal(implementerRunId(inbox, 10), 'run-10');
  assert.equal(implementerRunId(inbox, 11), null);
  assert.equal(implementerRunId(Object.create(null), 10), null);
  assert.equal(implementerRunId(Symbol('inbox'), 10), null);
  for (const bad of [null, undefined, 1, 'inbox', {}, { row: 'nope' }, Symbol('inbox')]) {
    assert.equal(implementerRunId(bad, 10), null);
  }
  for (const bad of JOURNAL_BAD_ISSUES) assert.equal(implementerRunId(inbox, bad), null);
  const throwRow = {};
  Object.defineProperty(throwRow, 'row', { get() { throw Symbol('row'); } });
  assert.equal(implementerRunId(throwRow, 10), null);
  assert.equal(implementerRunId({ row() { throw Object.create(null); } }, 10), null);
  withPrototype({ runId: { value: 'inherited-run' } }, () => {
    assert.equal(implementerRunId({ row: () => ({ body: {} }) }, 10), null);
  });

  const listed = [];
  listed[2] = { kind: INBOX_KIND.reviewFail, body: { head: 'abc1111' } };
  listed[4] = nullProto({ kind: INBOX_KIND.reviewFail, body: nullProto({ head: 'abc1111' }) });
  Object.defineProperty(listed, '0', {
    enumerable: true,
    get() {
      throw Symbol('sparse');
    },
  });
  listed[6] = { kind: INBOX_KIND.review, body: { head: 'abc1111' } };
  listed[7] = Symbol('row');
  listed[8] = Object.create(null);
  const failInbox = {
    rows() {
      return listed;
    },
  };
  assert.equal(reviewFailCount(failInbox, '  abc1111  '), 2);
  assert.equal(reviewFailCount(failInbox, ''), 0);
  assert.equal(reviewFailCount(failInbox, Symbol('head')), 0);
  assert.equal(reviewFailCount(failInbox, Object.create(null)), 0);
  assert.equal(reviewFailCount(Symbol('inbox'), 'abc1111'), 0);
  assert.equal(reviewFailCount(Object.create(null), 'abc1111'), 0);
  assert.equal(reviewFailCount({ rows: 'nope' }, 'abc1111'), 0);
  assert.equal(reviewFailCount({ rows() { return null; } }, 'abc1111'), 0);
  assert.equal(reviewFailCount({ rows() { return { length: 1, 0: listed[2] }; } }, 'abc1111'), 0);
  assert.equal(reviewFailCount({ rows() { throw Symbol('rows'); } }, 'abc1111'), 0);
  const throwRows = {};
  Object.defineProperty(throwRows, 'rows', { get() { throw Object.create(null); } });
  assert.equal(reviewFailCount(throwRows, 'abc1111'), 0);
  const throwHead = { kind: INBOX_KIND.reviewFail, body: {} };
  Object.defineProperty(throwHead.body, 'head', { get() { throw Symbol('head'); } });
  assert.equal(reviewFailCount({ rows: () => [throwHead, listed[2]] }, 'abc1111'), 1);
});
