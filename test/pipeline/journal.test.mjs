import assert from 'node:assert/strict';
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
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