import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { openInbox } from '../../runtime/inbox.ts';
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

const BAD_ISSUES = [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, Number.MAX_SAFE_INTEGER + 1, '1', null, undefined, true];
const NULLISH = [null, undefined];
const NON_OBJECTS = [null, undefined, 1, 'row', true, false, Symbol('row')];

function result(overrides = {}) {
  return {
    runId: 'run-1',
    status: 'ok',
    verdict: 'pass',
    head: 'abc123',
    artifacts: ['a'],
    evidence: ['e'],
    usage: { input: 3, output: 4, parseOk: true },
    ...overrides,
  };
}

function reviewRow(body, kind = 'review') {
  return { id: 'review:abc123', kind, body };
}

function journalInbox(seed = {}) {
  const rows = new Map(seed.rows ?? []);
  const applied = new Set(seed.applied ?? []);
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

function assertTypeError(fn, pattern) {
  assert.throws(fn, (error) => {
    assert.ok(error instanceof TypeError, `expected TypeError, got ${error?.constructor?.name}: ${error}`);
    if (pattern) assert.match(error.message, pattern);
    return true;
  });
}

test('issueBranchName accepts positive safe integers and rejects malformed numbers', () => {
  assert.equal(issueBranchName(1), 'ss/1');
  assert.equal(issueBranchName(1744), 'ss/1744');
  assert.equal(issueBranchName(Number.MAX_SAFE_INTEGER), `ss/${Number.MAX_SAFE_INTEGER}`);
  for (const bad of BAD_ISSUES) {
    assertTypeError(() => issueBranchName(bad), /positive safe integer/);
  }
});

test('reviewJournalId trims heads and rejects blank, NUL, CR, LF, control, and non-string heads', () => {
  assert.equal(reviewJournalId('abc123'), 'review:abc123');
  assert.equal(reviewJournalId('  abc123  '), 'review:abc123');
  for (const bad of ['', '   ', '\t', '\t\n', 'abc\ndef', 'abc\rdef', 'abc\x00def', 'abc\x7fdef', ' \n abc']) {
    assertTypeError(() => reviewJournalId(bad), /Invalid review head/);
  }
  for (const bad of [null, undefined, 1, {}, ['abc'], true]) {
    assertTypeError(() => reviewJournalId(bad), /Invalid review head/);
  }
});

test('runJournalStep validates inbox, row, and effect before the applied short-circuit', async () => {
  const applied = journalInbox({ applied: ['done'] });
  await assert.rejects(runJournalStep(applied, { id: 'done' }, 'nope'), /effect must be a function/);
  assert.deepEqual(applied.calls, []);

  await assert.rejects(runJournalStep(null, { id: 'done' }, () => {}), /inbox must be an object/);
  await assert.rejects(runJournalStep(undefined, { id: 'done' }, () => {}), /inbox must be an object/);
  await assert.rejects(runJournalStep('inbox', { id: 'done' }, () => {}), /inbox must be an object/);
  const missingMark = { applied() {}, row() {}, append() {} };
  await assert.rejects(runJournalStep(missingMark, { id: 'done' }, () => {}), /inbox.markApplied must be a function/);
  await assert.rejects(runJournalStep({ ...journalInbox(), applied: 'nope' }, { id: 'x' }, () => {}), /inbox.applied must be a function/);

  for (const badRow of [...NON_OBJECTS, [], Object.create({ id: 'proto' }), { id: '' }, { id: '   ' }, { id: 1 }, { id: null }]) {
    await assert.rejects(runJournalStep(journalInbox(), badRow, () => {}), TypeError);
  }

  let ran = 0;
  const inbox = journalInbox();
  await runJournalStep(inbox, { id: 'step-1', kind: 'merge', body: { ok: true } }, async () => {
    ran += 1;
  });
  assert.equal(ran, 1);
  assert.equal(inbox.applied('step-1'), true);
  await runJournalStep(inbox, { id: 'step-1', kind: 'merge', body: { ok: true } }, async () => {
    ran += 1;
  });
  assert.equal(ran, 1);

  const present = journalInbox({ rows: [['step-2', { id: 'step-2', kind: 'merge', body: {} }]] });
  await runJournalStep(present, { id: 'step-2', kind: 'other', body: { changed: true } }, () => {});
  assert.equal(present.row('step-2').kind, 'merge');
  assert.equal(present.applied('step-2'), true);
});

test('blockLabeled validates inputs, labels only through a function, and releases claims', async () => {
  const workspace = mkdtempSync(join(tmpdir(), 'rt-journal-block-'));
  const comments = [];
  const labels = [];
  const forge = {
    async addComment(issueNumber, comment) {
      comments.push([issueNumber, comment]);
    },
    async addLabels(issueNumber, names) {
      labels.push([issueNumber, names]);
    },
  };
  const ctx = { workspace, forge };
  const inbox = openInbox(workspace);
  inbox.append({ id: 'claim:7', kind: 'claim', body: { issue: 7 } });

  await blockLabeled(ctx, 7, 'block:7', 'implementer_blocked', { issue: 7 }, 'blocked');
  assert.deepEqual(comments, [[7, 'blocked']]);
  assert.deepEqual(labels, [[7, ['ss:blocked']]]);
  assert.equal(openInbox(workspace).applied('claim:7'), true);
  assert.equal(openInbox(workspace).row('block:7').kind, 'implementer_blocked');

  await blockLabeled(ctx, 7, 'block:7', 'implementer_blocked', { issue: 7 }, 'again');
  assert.equal(comments.length, 1);
  assert.equal(labels.length, 1);

  const unlabeled = [];
  const noLabelForge = {
    async addComment(_issueNumber, comment) {
      unlabeled.push(comment);
    },
    addLabels: true,
  };
  await blockLabeled({ workspace, forge: noLabelForge }, 8, 'block:8', 'review_blocked', { issue: 8 }, 'no-label');
  assert.deepEqual(unlabeled, ['no-label']);
  assert.equal(openInbox(workspace).row('block:8').body.issue, 8);

  class Forge {
    constructor() {
      this.comments = [];
    }
    async addComment(_issueNumber, comment) {
      this.comments.push(comment);
    }
  }
  const classForge = new Forge();
  await blockLabeled({ workspace, forge: classForge }, 9, 'block:9', 'fixer_blocked', { issue: 9 }, 'classy');
  assert.deepEqual(classForge.comments, ['classy']);

  const calls = [];
  const sentinel = {
    async addComment() {
      calls.push('comment');
    },
    async addLabels() {
      calls.push('labels');
    },
  };
  const badCtx = [
    null,
    undefined,
    [],
    1,
    'ctx',
    { forge: sentinel },
    { workspace: '', forge: sentinel },
    { workspace: '   ', forge: sentinel },
    { workspace: 'ok\0path', forge: sentinel },
    { workspace, forge: null },
    { workspace, forge: {} },
    { workspace, forge: { addComment: 'nope' } },
  ];
  for (const ctxValue of badCtx) {
    await assert.rejects(blockLabeled(ctxValue, 7, 'block:bad', 'kind', { ok: true }, 'c'), TypeError);
  }
  for (const badIssue of BAD_ISSUES) {
    await assert.rejects(blockLabeled(ctx, badIssue, 'block:bad', 'kind', { ok: true }, 'c'), /positive safe integer/);
  }
  for (const bad of ['', '   ', '\t', null, undefined, 1, {}]) {
    await assert.rejects(blockLabeled(ctx, 7, bad, 'kind', { ok: true }, 'c'), /blockId/);
    await assert.rejects(blockLabeled(ctx, 7, 'block:bad', bad, { ok: true }, 'c'), /kind/);
    await assert.rejects(blockLabeled(ctx, 7, 'block:other', 'kind', { ok: true }, bad), /comment/);
  }
  for (const badBody of [null, undefined, [], 'body', 1]) {
    await assert.rejects(blockLabeled(ctx, 7, 'block:body', 'kind', badBody, 'c'), /body must be a plain object/);
  }
  assert.deepEqual(calls, []);
  assert.equal(existsSync(join(workspace, '.roundtable', 'state', 'inbox.jsonl')), true);
  rmSync(workspace, { recursive: true, force: true });
});

test('journal body builders reject invalid issue numbers and nullish or non-object results', () => {
  const value = result();
  assert.deepEqual(implementerRunBody(7, value), {
    issue: 7,
    runId: 'run-1',
    head: 'abc123',
    usage: value.usage,
  });
  assert.equal(implementerFailBody(7, { ...value, status: 'error', detail: '  boom  ' }).detail, '  boom  ');
  assert.equal('detail' in implementerFailBody(7, { ...value, status: 'error', detail: '  \n  ' }), false);
  assert.deepEqual(reviewJournalBody(7, { branch: 'ss/7', head: 'abc123' }, value, 'impl-1'), {
    issue: 7,
    branch: 'ss/7',
    head: 'abc123',
    status: 'ok',
    verdict: 'pass',
    runId: 'run-1',
    implementerRunId: 'impl-1',
    usage: value.usage,
  });

  for (const bad of BAD_ISSUES) {
    assertTypeError(() => implementerRunBody(bad, value), /positive safe integer/);
    assertTypeError(() => implementerFailBody(bad, value), /positive safe integer/);
    assertTypeError(() => reviewJournalBody(bad, { branch: 'ss/7', head: 'abc' }, value, null), /positive safe integer/);
  }
  for (const bad of NON_OBJECTS) {
    assertTypeError(() => implementerRunBody(7, bad), /result must be an object/);
    assertTypeError(() => implementerFailBody(7, bad), /result must be an object/);
    assertTypeError(() => reviewJournalBody(7, { branch: 'ss/7', head: 'abc' }, bad, null), /result must be an object/);
  }
  for (const bad of NON_OBJECTS) {
    assertTypeError(() => reviewJournalBody(7, bad, value, null), /input must be an object/);
  }
  for (const bad of ['', '   ', '\t', null, undefined, 1]) {
    assertTypeError(() => reviewJournalBody(7, { branch: bad, head: 'abc' }, value, null), /input\.branch/);
    assertTypeError(() => reviewJournalBody(7, { branch: 'ss/7', head: bad }, value, null), /input\.head/);
  }
  assert.equal(implementerRunBody(7, Object.create(null)).runId, undefined);
});

test('reviewIsTerminal returns false for nullish, non-object, or malformed rows', () => {
  assert.equal(reviewIsTerminal(reviewRow({ status: 'timeout' })), true);
  assert.equal(reviewIsTerminal(reviewRow({ status: 'ok', verdict: 'reject' })), true);
  assert.equal(reviewIsTerminal(reviewRow({ status: 'ok', verdict: 'nope' })), false);
  for (const bad of [...NULLISH, 1, 'row', true, []]) {
    assert.equal(reviewIsTerminal(bad), false);
  }
  assert.equal(reviewIsTerminal({ kind: 'review' }), false);
  assert.equal(reviewIsTerminal({ kind: 'review', body: null }), false);
  assert.equal(reviewIsTerminal({ kind: 'review', body: 'nope' }), false);
  assert.equal(reviewIsTerminal({ kind: 'other', body: { status: 'timeout' } }), false);
  assert.equal(reviewIsTerminal(reviewRow(null)), false);
});

test('implementerRunId returns null for malformed inbox, issue, body, and blank run ids', () => {
  const rows = new Map([
    ['implementer:run:10', { id: 'implementer:run:10', kind: 'implementer_run', body: { runId: '  run-10  ' } }],
    ['implementer:run:11', { body: { runId: '   \t ' } }],
    ['implementer:run:12', { body: null }],
    ['implementer:run:13', { body: 'nope' }],
    ['implementer:run:14', null],
    ['implementer:run:15', { body: { runId: 15 } }],
  ]);
  const inbox = { row: (id) => rows.get(id) };
  assert.equal(implementerRunId(inbox, 10), 'run-10');
  assert.equal(implementerRunId(inbox, 11), null);
  assert.equal(implementerRunId(inbox, 12), null);
  assert.equal(implementerRunId(inbox, 13), null);
  assert.equal(implementerRunId(inbox, 14), null);
  assert.equal(implementerRunId(inbox, 15), null);
  assert.equal(implementerRunId(inbox, 99), null);
  for (const badInbox of [null, undefined, {}, { row: 'nope' }, 1, 'inbox']) {
    assert.equal(implementerRunId(badInbox, 10), null);
  }
  for (const bad of BAD_ISSUES) assert.equal(implementerRunId(inbox, bad), null);
});

test('reviewPassesMergeGate fails closed on malformed rows and blank run ids', () => {
  const passing = reviewRow({ status: 'ok', verdict: 'pass', runId: '  rev-1  ' });
  assert.equal(reviewPassesMergeGate(passing, 'impl-1', 'fixer-1'), true);
  assert.equal(reviewPassesMergeGate(passing, '  rev-1  ', null), false);
  assert.equal(reviewPassesMergeGate(passing, 'impl-1', ' rev-1 '), false);
  assert.equal(reviewPassesMergeGate(reviewRow({ status: 'ok', verdict: 'pass', runId: '   ' }), 'impl-1'), false);
  assert.equal(reviewPassesMergeGate(reviewRow({ status: 'ok', verdict: 'pass', runId: '\t\n' }), 'impl-1'), false);
  assert.equal(reviewPassesMergeGate(reviewRow({ status: 'ok', verdict: 'pass', runId: 1 }), '1'), false);
  assert.equal(reviewPassesMergeGate(passing, 1, { id: 'rev-1' }), true);
  assert.equal(reviewPassesMergeGate(passing, '', '   '), true);
  for (const bad of [...NULLISH, 1, 'row', true]) {
    assert.equal(reviewPassesMergeGate(bad, 'impl-1', 'fixer-1'), false);
  }
  assert.equal(reviewPassesMergeGate({ kind: 'review', body: null }, 'impl-1'), false);
  assert.equal(reviewPassesMergeGate({ kind: 'review', body: 'nope' }, 'impl-1'), false);
  assert.equal(reviewPassesMergeGate({ kind: 'review' }, 'impl-1'), false);
  assert.equal(reviewPassesMergeGate(reviewRow({ status: 'ok', verdict: 'reject', runId: 'rev-1' }), 'impl-1'), false);
});

test('reviewFailCount ignores malformed inbox and rows and does not match an undefined head', () => {
  const rows = [
    { kind: 'review_fail', body: { head: 'abc1111' } },
    { kind: 'review_fail', body: { head: 'abc1111' } },
    { kind: 'review_fail', body: { head: undefined } },
    { kind: 'review_fail', body: {} },
    { kind: 'review_fail' },
    { kind: 'review_fail', body: null },
    { kind: 'review_fail', body: 'nope' },
    null,
    undefined,
    'bad',
    { kind: 'review', body: { head: 'abc1111' } },
  ];
  const inbox = { rows: () => rows };
  assert.equal(reviewFailCount(inbox, 'abc1111'), 2);
  assert.equal(reviewFailCount(inbox, '  abc1111  '), 2);
  assert.equal(reviewFailCount(inbox, ''), 0);
  assert.equal(reviewFailCount(inbox, '   '), 0);
  assert.equal(reviewFailCount(inbox, undefined), 0);
  assert.equal(reviewFailCount(inbox, null), 0);
  assert.equal(reviewFailCount(inbox, 1), 0);
  assert.equal(reviewFailCount(null, 'abc1111'), 0);
  assert.equal(reviewFailCount(undefined, 'abc1111'), 0);
  assert.equal(reviewFailCount({}, 'abc1111'), 0);
  assert.equal(reviewFailCount({ rows: 'nope' }, 'abc1111'), 0);
  assert.equal(reviewFailCount({ rows: () => null }, 'abc1111'), 0);
  assert.equal(reviewFailCount({ rows: () => 'rows' }, 'abc1111'), 0);
  assert.equal(reviewFailCount({ rows: () => ({ length: 1 }) }, 'abc1111'), 0);
});
