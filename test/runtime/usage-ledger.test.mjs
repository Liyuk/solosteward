import test from 'node:test';
import { mkdtemp, readdir, rm, mkdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import assert from 'node:assert/strict';
import { createLedger, issueTotals, loadUsageLedger, recordUsage, recordUsageRow, roleTotals, rollup, tokensSince } from '../../runtime/usage-ledger.ts';

test('per-issue and per-role totals equal the sum of recorded rows', () => {
  const ledger = createLedger();
  recordUsage(ledger, { issue: 218, role: 'fixer', model: 'a', inputTokens: 10, outputTokens: 2, wallMs: 5, cost: 0.1, at: 1 });
  recordUsage(ledger, { issue: 218, role: 'chief', model: 'b', inputTokens: 20, outputTokens: 3, wallMs: 7, cost: 0.2, at: 2 });
  recordUsage(ledger, { issue: 219, role: 'fixer', model: 'a', inputTokens: 99, outputTokens: 0, wallMs: 1, cost: 1, at: 3 });
  const issue = { calls: 2, inputTokens: 30, outputTokens: 5, wallMs: 12, cost: 0.30000000000000004 };
  assert.deepEqual(issueTotals(ledger, 218), issue);
  assert.deepEqual(roleTotals(ledger, 218, 'fixer'), { calls: 1, inputTokens: 10, outputTokens: 2, wallMs: 5, cost: 0.1 });
  assert.equal(tokensSince(ledger, { issue: 218, afterAt: 1 }), 23);
  assert.equal(tokensSince(ledger, { issue: 218, afterAt: -Infinity }), 35);
});

test('usage rows persist per issue under state/usage and reload identically from disk', async (t) => {
  const workRoot = await mkdtemp(join(tmpdir(), 'rt-ledger-'));
  t.after(() => rm(workRoot, { recursive: true, force: true }));
  await mkdir(join(workRoot, 'state'));
  const row = { issue: '336', role: 'fixer', harness: 'codex', model: 'm', wallMs: 5, at: 10, usageKnown: true, inputTokens: 3, cachedInputTokens: 1, outputTokens: 2 };
  await recordUsageRow(workRoot, row);
  await recordUsageRow(workRoot, { ...row, usageKnown: false, inputTokens: null, cachedInputTokens: null, outputTokens: null, at: 11 });
  const fresh = await loadUsageLedger(workRoot, '336');
  assert.deepEqual(fresh.rows, [row, { ...row, usageKnown: false, inputTokens: null, cachedInputTokens: null, outputTokens: null, at: 11 }]);
  assert.deepEqual((await loadUsageLedger(workRoot, '999')).rows, []);
  await assert.rejects(loadUsageLedger(workRoot, '../escape'), { code: 'RT_PATH_ESCAPE' });
  const files = await readdir(join(workRoot, 'state', 'usage'));
  assert.deepEqual(files, ['336.json']);
});

test('tokensSince ignores event rows even when token counts are missing or numeric', () => {
  const ledger = createLedger();
  recordUsage(ledger, { issue: 400, role: 'fixer', model: 'a', inputTokens: 10, outputTokens: 5, wallMs: 5, cost: 0.1, at: 1 });
  recordUsage(ledger, { issue: 400, event: 'fallback', inputTokens: 100, outputTokens: 50, wallMs: 0, cost: 0, at: 2 });
  recordUsage(ledger, { issue: 400, event: 'retry', wallMs: 0, cost: 0, at: 3 });
  recordUsage(ledger, { issue: 400, role: 'fixer', model: 'a', inputTokens: 20, outputTokens: 3, wallMs: 7, cost: 0.2, at: 4 });
  assert.equal(tokensSince(ledger, { issue: 400, afterAt: 1 }), 23);
  assert.equal(tokensSince(ledger, { issue: 400, afterAt: 0 }), 38);
});

test('rollup handles Object.prototype keys like constructor and toString without throwing', () => {
  const ledger = createLedger();
  recordUsage(ledger, { issue: 1, role: 'constructor', model: 'toString', harness: 'valueOf', inputTokens: 10, outputTokens: 2, wallMs: 5, cost: 0.1, at: 1 });
  recordUsage(ledger, { issue: 1, role: 'toString', model: 'constructor', harness: 'hasOwnProperty', inputTokens: 20, outputTokens: 3, wallMs: 7, cost: 0.2, at: 2 });

  const byRole = rollup(ledger, 'role');
  assert.equal(byRole.constructor.calls, 1);
  assert.equal(byRole.constructor.inputTokens, 10);
  assert.equal(byRole.toString.calls, 1);
  assert.equal(byRole.toString.inputTokens, 20);

  const byModel = rollup(ledger, 'model');
  assert.equal(byModel.toString.calls, 1);
  assert.equal(byModel.constructor.calls, 1);
});

test('recordUsageRow persists atomically without leaving temp files', async (t) => {
  const workRoot = await mkdtemp(join(tmpdir(), 'rt-ledger-atomic-'));
  t.after(() => rm(workRoot, { recursive: true, force: true }));
  await mkdir(join(workRoot, 'state', 'usage'), { recursive: true });
  const row = { issue: '500', role: 'fixer', model: 'm', inputTokens: 1, outputTokens: 2, wallMs: 3, cost: 0, at: 10 };
  await recordUsageRow(workRoot, row);
  await recordUsageRow(workRoot, { ...row, at: 11 });
  const files = await readdir(join(workRoot, 'state', 'usage'));
  assert.deepEqual(files, ['500.json']);
  const loaded = await loadUsageLedger(workRoot, '500');
  assert.equal(loaded.rows.length, 2);
});

test('issueTotals, roleTotals, and tokensSince treat missing, null, NaN, Infinity, and non-numeric fields as 0', () => {
  const ledger = createLedger();
  recordUsage(ledger, { issue: 600, role: 'fixer', model: 'a', inputTokens: 10, outputTokens: 5, wallMs: 100, cost: 0.25, at: 1 });
  recordUsage(ledger, { issue: 600, role: 'fixer', model: 'a', usageKnown: false, inputTokens: null, outputTokens: undefined, wallMs: NaN, at: 2 });
  recordUsage(ledger, { issue: 600, role: 'fixer', model: 'a', inputTokens: Infinity, outputTokens: -Infinity, wallMs: '50', cost: '0.5', at: 3 });

  assert.deepEqual(issueTotals(ledger, 600), { calls: 3, inputTokens: 10, outputTokens: 5, wallMs: 100, cost: 0.25 });
  assert.deepEqual(roleTotals(ledger, 600, 'fixer'), { calls: 3, inputTokens: 10, outputTokens: 5, wallMs: 100, cost: 0.25 });
  assert.equal(tokensSince(ledger, { issue: 600, afterAt: 0 }), 15);
  assert.equal(tokensSince(ledger, { issue: 600, afterAt: 1 }), 0);
});

test('rollup preserves unknown harness/mode for undefined, null, and empty string and guards non-finite metrics', () => {
  const ledger = createLedger();
  recordUsage(ledger, { issue: 601, role: 'fixer', harness: undefined, mode: null, model: 'a', inputTokens: 10, outputTokens: 5, cacheReadTokens: undefined, cacheWriteTokens: null, wallMs: 20, cost: 0.5, at: 1 });
  recordUsage(ledger, { issue: 601, role: 'fixer', harness: '', mode: '', model: 'a', inputTokens: NaN, outputTokens: Infinity, cacheReadTokens: -Infinity, cacheWriteTokens: '8', wallMs: null, cost: undefined, at: 2 });
  recordUsage(ledger, { issue: 601, role: 'fixer', harness: null, mode: undefined, model: 'a', inputTokens: null, outputTokens: '3', cacheReadTokens: NaN, cacheWriteTokens: Infinity, wallMs: -Infinity, cost: NaN, at: 3 });

  assert.deepEqual(rollup(ledger, 'harness'), {
    unknown: { calls: 3, inputTokens: 10, outputTokens: 5, cacheReadTokens: 0, cacheWriteTokens: 0, wallMs: 20, cost: 0.5 },
  });
  assert.deepEqual(rollup(ledger, 'issue'), {
    601: { calls: 3, inputTokens: 10, outputTokens: 5, cacheReadTokens: 0, cacheWriteTokens: 0, wallMs: 20, cost: 0.5 },
  });
});

test('loadUsageLedger returns an empty ledger for non-array JSON payloads and filters non-plain-object entries', async (t) => {
  const workRoot = await mkdtemp(join(tmpdir(), 'rt-ledger-validate-'));
  t.after(() => rm(workRoot, { recursive: true, force: true }));
  await mkdir(join(workRoot, 'state', 'usage'), { recursive: true });

  for (const [id, payload] of [['701', 'null'], ['702', '{}'], ['703', '42'], ['704', '"str"'], ['706', 'true']]) {
    await writeFile(join(workRoot, 'state', 'usage', `${id}.json`), payload);
    assert.deepEqual(await loadUsageLedger(workRoot, id), { rows: [] });
  }

  const valid = { issue: '705', role: 'fixer', model: 'm', inputTokens: 4, outputTokens: 6, wallMs: 10, cost: 0.1, at: 1 };
  await writeFile(join(workRoot, 'state', 'usage', '705.json'), JSON.stringify([null, 123, 'bad', ['nested'], true, valid]));
  const loaded = await loadUsageLedger(workRoot, '705');
  assert.deepEqual(loaded.rows, [valid]);
  assert.deepEqual(issueTotals(loaded, '705'), { calls: 1, inputTokens: 4, outputTokens: 6, wallMs: 10, cost: 0.1 });

  const malformedInMemory = { rows: [null, undefined, 42, 'bad', ['arr'], valid] };
  assert.deepEqual(issueTotals(malformedInMemory, '705'), { calls: 1, inputTokens: 4, outputTokens: 6, wallMs: 10, cost: 0.1 });
  assert.deepEqual(roleTotals(malformedInMemory, '705', 'fixer'), { calls: 1, inputTokens: 4, outputTokens: 6, wallMs: 10, cost: 0.1 });
  assert.equal(tokensSince(malformedInMemory, { issue: '705', afterAt: 0 }), 10);
  assert.equal(rollup(malformedInMemory, 'issue')['705'].calls, 1);
});

test('issueTotals, roleTotals, tokensSince, and rollup treat negative numeric metrics as 0', () => {
  const ledger = createLedger();
  recordUsage(ledger, { issue: 800, role: 'fixer', harness: 'pi', mode: 'auto', model: 'a', inputTokens: 10, outputTokens: 5, cacheReadTokens: 4, cacheWriteTokens: 2, wallMs: 100, cost: 0.25, at: 1 });
  recordUsage(ledger, { issue: 800, role: 'fixer', harness: 'pi', mode: 'auto', model: 'a', inputTokens: -10, outputTokens: -5, cacheReadTokens: -4, cacheWriteTokens: -2, wallMs: -50, cost: -0.5, at: 2 });

  assert.deepEqual(issueTotals(ledger, 800), { calls: 2, inputTokens: 10, outputTokens: 5, wallMs: 100, cost: 0.25 });
  assert.deepEqual(roleTotals(ledger, 800, 'fixer'), { calls: 2, inputTokens: 10, outputTokens: 5, wallMs: 100, cost: 0.25 });
  assert.equal(tokensSince(ledger, { issue: 800, afterAt: 0 }), 15);
  assert.equal(tokensSince(ledger, { issue: 800, afterAt: 1 }), 0);
  assert.deepEqual(rollup(ledger, 'harness'), {
    pi: { calls: 2, inputTokens: 10, outputTokens: 5, cacheReadTokens: 4, cacheWriteTokens: 2, wallMs: 100, cost: 0.25 },
  });
});

test('tokensSince ignores rows with non-finite timestamps while supporting afterAt: -Infinity', () => {
  const ledger = createLedger();
  recordUsage(ledger, { issue: 801, role: 'fixer', model: 'a', inputTokens: 10, outputTokens: 5, wallMs: 1, cost: 0, at: 10 });
  recordUsage(ledger, { issue: 801, role: 'fixer', model: 'a', inputTokens: 100, outputTokens: 0, wallMs: 1, cost: 0, at: Infinity });
  recordUsage(ledger, { issue: 801, role: 'fixer', model: 'a', inputTokens: 200, outputTokens: 0, wallMs: 1, cost: 0, at: -Infinity });
  recordUsage(ledger, { issue: 801, role: 'fixer', model: 'a', inputTokens: 300, outputTokens: 0, wallMs: 1, cost: 0, at: NaN });

  assert.equal(tokensSince(ledger, { issue: 801, afterAt: 0 }), 15);
  assert.equal(tokensSince(ledger, { issue: 801, afterAt: 10 }), 0);
  assert.equal(tokensSince(ledger, { issue: 801, afterAt: -Infinity }), 15);
});

test('rollup maps whitespace-only harness to unknown, trims valid values, and rejects mode as a group key', () => {
  const ledger = createLedger();
  recordUsage(ledger, { issue: 802, role: 'fixer', harness: '   ', mode: '\t\n', model: 'a', inputTokens: 7, outputTokens: 3, wallMs: 10, cost: 0.1, at: 1 });
  recordUsage(ledger, { issue: 802, role: 'fixer', harness: '\n ', mode: '   ', model: 'a', inputTokens: 3, outputTokens: 2, wallMs: 5, cost: 0.2, at: 2 });
  recordUsage(ledger, { issue: 802, role: 'fixer', harness: '  pi  ', mode: ' auto ', model: 'a', inputTokens: 1, outputTokens: 1, wallMs: 1, cost: 0.1, at: 3 });

  assert.deepEqual(rollup(ledger, 'harness'), {
    unknown: { calls: 2, inputTokens: 10, outputTokens: 5, cacheReadTokens: 0, cacheWriteTokens: 0, wallMs: 15, cost: 0.30000000000000004 },
    pi: { calls: 1, inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0, wallMs: 1, cost: 0.1 },
  });
  assert.throws(
    () => rollup(ledger, 'mode'),
    (err) => err instanceof TypeError && err.message === 'rollup key must be issue, harness, model, or role',
  );
});

test('loadUsageLedger returns an empty ledger on malformed JSON and recordUsageRow recovers', async (t) => {
  const workRoot = await mkdtemp(join(tmpdir(), 'rt-ledger-corrupt-'));
  t.after(() => rm(workRoot, { recursive: true, force: true }));
  await mkdir(join(workRoot, 'state', 'usage'), { recursive: true });

  await writeFile(join(workRoot, 'state', 'usage', '803.json'), '[{"issue":"803"');
  assert.deepEqual(await loadUsageLedger(workRoot, '803'), { rows: [] });

  const row = { issue: '803', role: 'fixer', model: 'm', inputTokens: 4, outputTokens: 6, wallMs: 10, cost: 0.1, at: 1 };
  await recordUsageRow(workRoot, row);
  assert.deepEqual((await loadUsageLedger(workRoot, '803')).rows, [row]);
});

const EMPTY_TOTALS = { calls: 0, inputTokens: 0, outputTokens: 0, wallMs: 0, cost: 0 };

test('rollup, issueTotals, roleTotals, and tokensSince treat nullish ledgers and non-array rows as empty', () => {
  for (const ledger of [null, undefined, 0, 'bad', true, [], { rows: null }, { rows: {} }, { rows: 'no' }, { rows: { 0: { issue: 1 } } }]) {
    assert.deepEqual(issueTotals(ledger, 1), EMPTY_TOTALS);
    assert.deepEqual(roleTotals(ledger, 1, 'fixer'), EMPTY_TOTALS);
    assert.equal(tokensSince(ledger, { issue: 1, afterAt: -Infinity }), 0);
    assert.deepEqual(rollup(ledger, 'issue'), {});
    assert.deepEqual(rollup(ledger, 'role'), {});
  }
});

test('recordUsage rejects invalid ledgers and non-plain-object rows, and recordUsageRow rejects them before loading', async () => {
  const ledger = createLedger();
  const valid = { issue: 910, role: 'fixer', model: 'a', inputTokens: 4, outputTokens: 1, wallMs: 2, cost: 0.1, at: 1 };
  for (const bad of [null, undefined, 1, 'abc', true, ['indexed'], false]) {
    assert.throws(
      () => recordUsage(ledger, bad),
      (err) => err instanceof TypeError && err.message === 'usage row must be a plain object',
    );
  }
  assert.deepEqual(ledger.rows, []);
  recordUsage(ledger, valid);
  assert.deepEqual(ledger.rows, [valid]);
  assert.equal(issueTotals(ledger, 910).calls, 1);

  for (const badLedger of [null, undefined, 0, 'bad', true, false, [], { rows: null }, { rows: {} }, { rows: 'no' }, { rows: { 0: valid } }]) {
    assert.throws(
      () => recordUsage(badLedger, valid),
      (err) => err instanceof TypeError && err.message === 'usage ledger must be an object with a rows array',
    );
  }
  assert.deepEqual(ledger.rows, [valid]);

  const missingRoot = join(tmpdir(), 'rt-ledger-missing-root-does-not-exist');
  for (const bad of [null, undefined, 1, 'abc', true, ['indexed']]) {
    await assert.rejects(
      () => recordUsageRow(missingRoot, bad),
      (err) => err instanceof TypeError && err.message === 'usage row must be a plain object',
    );
  }
});

test('rollup rejects unsupported group-by keys and ignores inherited prototype group values', () => {
  const ledger = createLedger();
  recordUsage(ledger, { issue: 1, role: 'fixer', model: 'm', harness: 'pi', inputTokens: 2, outputTokens: 3, wallMs: 1, cost: 0, at: 1 });
  for (const by of ['__proto__', 'constructor', 'toString', 'mode', 'valueOf', 'hasOwnProperty', '', 1, null]) {
    assert.throws(
      () => rollup(ledger, by),
      (err) => err instanceof TypeError && err.message === 'rollup key must be issue, harness, model, or role',
    );
    assert.throws(
      () => rollup(null, by),
      (err) => err instanceof TypeError && err.message === 'rollup key must be issue, harness, model, or role',
    );
  }

  const inherited = Object.create({
    role: 'inherited',
    harness: 'inherited',
    model: 'inherited',
    issue: 9,
    constructor: 'nope',
    toString: 'nope',
  });
  Object.assign(inherited, { inputTokens: 3, outputTokens: 1, wallMs: 1, cost: 0, at: 1 });
  const protoLedger = { rows: [inherited] };
  assert.deepEqual(Object.keys(rollup(protoLedger, 'role')), ['undefined']);
  assert.deepEqual(Object.keys(rollup(protoLedger, 'model')), ['undefined']);
  assert.deepEqual(Object.keys(rollup(protoLedger, 'issue')), ['undefined']);
  assert.deepEqual(rollup(protoLedger, 'harness'), {
    unknown: { calls: 1, inputTokens: 3, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0, wallMs: 1, cost: 0 },
  });

  Object.prototype.role = 'pwned';
  try {
    const polluted = createLedger();
    recordUsage(polluted, { issue: 2, model: 'm', harness: 'pi', inputTokens: 2, outputTokens: 2, wallMs: 1, cost: 0, at: 1 });
    const grouped = rollup(polluted, 'role');
    assert.equal(grouped.pwned, undefined);
    assert.equal(grouped.undefined.calls, 1);
  } finally {
    delete Object.prototype.role;
  }
});

test('tokensSince returns 0 for nullish options and non-numeric afterAt while preserving -Infinity', () => {
  const ledger = createLedger();
  recordUsage(ledger, { issue: 900, role: 'fixer', model: 'a', inputTokens: 10, outputTokens: 5, wallMs: 1, cost: 0, at: 1 });
  recordUsage(ledger, { issue: 900, role: 'fixer', model: 'a', inputTokens: 99, outputTokens: 1, wallMs: 1, cost: 0, at: '2' });
  recordUsage(ledger, { issue: 900, role: 'fixer', model: 'a', inputTokens: 99, outputTokens: 1, wallMs: 1, cost: 0, at: null });
  assert.equal(tokensSince(ledger, null), 0);
  assert.equal(tokensSince(ledger, undefined), 0);
  assert.equal(tokensSince(ledger, ['900', 0]), 0);
  assert.equal(tokensSince(ledger, 'opts'), 0);
  assert.equal(tokensSince(null, { issue: 900, afterAt: 0 }), 0);
  assert.equal(tokensSince({ rows: null }, { issue: 900, afterAt: -Infinity }), 0);
  for (const afterAt of [null, undefined, '0', '1', NaN, true, false, {}, []]) {
    assert.equal(tokensSince(ledger, { issue: 900, afterAt }), 0);
  }
  assert.equal(tokensSince(ledger, { issue: 900, afterAt: Infinity }), 0);
  assert.equal(tokensSince(ledger, { issue: 900, afterAt: -Infinity }), 15);
  assert.equal(tokensSince({ rows: 'no' }, { issue: 900, afterAt: -Infinity }), 0);
  assert.equal(tokensSince(undefined, { issue: 900, afterAt: -Infinity }), 0);
});

const builtIns = () => [
  new Date(),
  /x/,
  new Map(),
  new Set(),
  new Error('e'),
  Buffer.from('a'),
  new Uint8Array(1),
  new Int16Array(1),
  Promise.resolve(),
  Object(1),
  Object('a'),
  Object(true),
  Object(false),
  Object(Symbol('s')),
  Object(1n),
];

const rowFields = (extra) => ({ role: 'fixer', model: 'm', inputTokens: 4, outputTokens: 1, wallMs: 2, cost: 0.1, at: 1, ...extra });

test('recordUsage and recordUsageRow reject built-ins and accept null-prototype ledgers and rows', async (t) => {
  const ledger = createLedger();
  const valid = rowFields({ issue: 910 });
  for (const bad of builtIns()) {
    assert.throws(
      () => recordUsage(ledger, bad),
      (err) => err instanceof TypeError && err.message === 'usage row must be a plain object',
    );
    bad.rows = [];
    assert.throws(
      () => recordUsage(bad, valid),
      (err) => err instanceof TypeError && err.message === 'usage ledger must be an object with a rows array',
    );
    assert.deepEqual(bad.rows, []);
  }
  assert.deepEqual(ledger.rows, []);

  const nullLedger = Object.create(null);
  nullLedger.rows = [];
  const nullRow = Object.create(null);
  Object.assign(nullRow, valid);
  recordUsage(nullLedger, nullRow);
  assert.equal(nullLedger.rows.length, 1);
  assert.equal(nullLedger.rows[0].issue, 910);
  assert.equal(issueTotals(nullLedger, 910).inputTokens, 4);

  const inheritedRows = { rows: [] };
  const child = Object.create(inheritedRows);
  assert.throws(
    () => recordUsage(child, valid),
    (err) => err instanceof TypeError && err.message === 'usage ledger must be an object with a rows array',
  );
  assert.deepEqual(inheritedRows.rows, []);

  const missingRoot = join(tmpdir(), 'rt-ledger-missing-root-does-not-exist');
  for (const bad of builtIns()) {
    await assert.rejects(
      () => recordUsageRow(missingRoot, bad),
      (err) => err instanceof TypeError && err.message === 'usage row must be a plain object',
    );
  }

  const workRoot = await mkdtemp(join(tmpdir(), 'rt-ledger-null-row-'));
  t.after(() => rm(workRoot, { recursive: true, force: true }));
  const persisted = Object.create(null);
  Object.assign(persisted, rowFields({ issue: '1846', inputTokens: 2, outputTokens: 3, at: 5 }));
  await recordUsageRow(workRoot, persisted);
  assert.equal((await loadUsageLedger(workRoot, '1846')).rows[0].inputTokens, 2);

  const inheritedIssue = Object.create({ issue: '1846' });
  Object.assign(inheritedIssue, rowFields({}));
  await assert.rejects(() => recordUsageRow(workRoot, inheritedIssue), { code: 'RT_PATH_ESCAPE' });
  assert.equal((await loadUsageLedger(workRoot, '1846')).rows.length, 1);

  const throwingIssue = {
    toString() { throw new Error('toString'); },
    valueOf() { throw new Error('valueOf'); },
  };
  await assert.rejects(
    () => recordUsageRow(workRoot, rowFields({ issue: throwingIssue })),
    (err) => err && err.code === 'RT_PATH_ESCAPE' && !(err instanceof TypeError),
  );
  await assert.rejects(
    () => recordUsageRow(workRoot, rowFields({ issue: Symbol('id') })),
    (err) => err && err.code === 'RT_PATH_ESCAPE',
  );
  await assert.rejects(
    () => recordUsageRow(workRoot, rowFields({ issue: Object.create(null) })),
    (err) => err && err.code === 'RT_PATH_ESCAPE',
  );
});

test('queries ignore built-in ledgers and rows, inherited fields, and missing tokensSince issue', () => {
  const valid = rowFields({ issue: 3, inputTokens: 4, outputTokens: 1, at: 2 });
  const mixed = { rows: [...builtIns(), valid] };
  assert.equal(issueTotals(mixed, 3).calls, 1);
  assert.equal(roleTotals(mixed, 3, 'fixer').outputTokens, 1);
  assert.equal(tokensSince(mixed, { issue: 3, afterAt: 0 }), 5);
  assert.equal(rollup(mixed, 'issue')['3'].calls, 1);
  for (const ledger of builtIns()) {
    ledger.rows = [valid];
    assert.deepEqual(issueTotals(ledger, 3), EMPTY_TOTALS);
    assert.deepEqual(rollup(ledger, 'role'), {});
    assert.equal(tokensSince(ledger, { issue: 3, afterAt: -Infinity }), 0);
  }

  const inherited = Object.create({
    issue: 8,
    role: 'fixer',
    at: 10,
    event: 'fallback',
    inputTokens: 100,
    outputTokens: 50,
    wallMs: 9,
    cost: 1,
    model: 'inherited',
  });
  const protoLedger = { rows: [inherited] };
  assert.deepEqual(issueTotals(protoLedger, 8), EMPTY_TOTALS);
  assert.deepEqual(roleTotals(protoLedger, 8, 'fixer'), EMPTY_TOTALS);
  assert.equal(tokensSince(protoLedger, { issue: 8, afterAt: 0 }), 0);
  assert.deepEqual(Object.keys(rollup(protoLedger, 'issue')), ['undefined']);
  assert.deepEqual(Object.keys(rollup(protoLedger, 'model')), ['undefined']);
  assert.equal(rollup(protoLedger, 'harness').unknown.calls, 1);
  assert.equal(rollup(protoLedger, 'harness').unknown.inputTokens, 0);

  const ownMetrics = Object.create({ event: 'fallback', inputTokens: 100, outputTokens: 50, wallMs: 9, cost: 1 });
  Object.assign(ownMetrics, { issue: 8, role: 'fixer', at: 3, model: 'm' });
  const counted = { rows: [ownMetrics] };
  assert.equal(issueTotals(counted, 8).calls, 1);
  assert.equal(issueTotals(counted, 8).inputTokens, 0);
  assert.equal(tokensSince(counted, { issue: 8, afterAt: 0 }), 0);

  const bare = createLedger();
  recordUsage(bare, rowFields({ inputTokens: 10, outputTokens: 5, at: 4 }));
  recordUsage(bare, rowFields({ issue: 9, inputTokens: 1, outputTokens: 1, at: 5 }));
  assert.equal(tokensSince(bare, { afterAt: 0 }), 0);
  assert.equal(tokensSince(bare, { issue: undefined, afterAt: 0 }), 0);
  const omitted = Object.create(null);
  omitted.afterAt = -Infinity;
  assert.equal(tokensSince(bare, omitted), 0);
  const inheritedOpts = Object.create({ issue: 9, afterAt: -Infinity });
  assert.equal(tokensSince(bare, inheritedOpts), 0);
  const inheritedAfter = Object.create({ afterAt: -Infinity });
  inheritedAfter.issue = 9;
  assert.equal(tokensSince(bare, inheritedAfter), 0);
  const nullOpts = Object.create(null);
  nullOpts.issue = 9;
  nullOpts.afterAt = 0;
  assert.equal(tokensSince(bare, nullOpts), 2);
  for (const opts of builtIns()) {
    opts.issue = 9;
    opts.afterAt = -Infinity;
    assert.equal(tokensSince(bare, opts), 0);
  }
});

test('rollup coerces Symbol, null-prototype, and throwing toString group values without throwing', () => {
  const sym = Symbol('issue');
  const throwing = {
    toString() { throw new Error('toString'); },
    valueOf() { throw new Error('valueOf'); },
  };
  const tagThrow = {};
  Object.defineProperty(tagThrow, Symbol.toStringTag, { get() { throw new Error('tag'); } });
  const nullObj = Object.create(null);
  const ledger = {
    rows: [
      rowFields({ issue: sym, inputTokens: 1, outputTokens: 2 }),
      rowFields({ issue: 1, role: throwing, inputTokens: 3, outputTokens: 4 }),
      rowFields({ issue: 1, model: nullObj, inputTokens: 5, outputTokens: 6 }),
      rowFields({ issue: null, role: undefined, model: false, inputTokens: 7, outputTokens: 8 }),
      rowFields({ issue: true, model: 0, inputTokens: 9, outputTokens: 1 }),
      rowFields({ issue: tagThrow, model: 'm', harness: Symbol('h'), inputTokens: 2, outputTokens: 2 }),
      rowFields({ issue: '', model: '', role: false, inputTokens: 1, outputTokens: 1 }),
    ],
  };

  const byIssue = rollup(ledger, 'issue');
  assert.equal(byIssue[Symbol.prototype.toString.call(sym)].calls, 1);
  assert.equal(byIssue[Symbol.prototype.toString.call(sym)].inputTokens, 1);
  assert.equal(byIssue['1'].calls, 2);
  assert.equal(byIssue['1'].outputTokens, 10);
  assert.equal(byIssue.null.calls, 1);
  assert.equal(byIssue.true.calls, 1);
  assert.equal(byIssue['[object Object]'].calls, 1);
  assert.equal(byIssue[''].calls, 1);

  const byRole = rollup(ledger, 'role');
  assert.equal(byRole['[object Object]'].calls, 1);
  assert.equal(byRole.undefined.calls, 1);
  assert.equal(byRole.fixer.calls, 4);
  assert.equal(byRole.false.calls, 1);

  const byModel = rollup(ledger, 'model');
  assert.equal(byModel['[object Object]'].calls, 1);
  assert.equal(byModel.false.calls, 1);
  assert.equal(byModel['0'].calls, 1);
  assert.equal(byModel.m.calls, 3);
  assert.equal(byModel[''].calls, 1);

  assert.deepEqual(Object.keys(rollup(ledger, 'harness')), ['unknown']);
  assert.equal(rollup({ rows: [rowFields({ issue: 1n, model: 'm' })] }, 'issue')['1'].calls, 1);
});

test('loadUsageLedger treats non-Error ENOENT as missing and rethrows other non-Error throws', async (t) => {
  const workRoot = await mkdtemp(join(tmpdir(), 'rt-ledger-throw-'));
  t.after(() => rm(workRoot, { recursive: true, force: true }));

  const enoent = Object.create(null);
  enoent.code = 'ENOENT';
  assert.deepEqual(await loadUsageLedger(workRoot, '1', async () => { throw enoent; }), { rows: [] });
  const errorEnoent = new Error('missing');
  errorEnoent.code = 'ENOENT';
  assert.deepEqual(await loadUsageLedger(workRoot, '1', async () => { throw errorEnoent; }), { rows: [] });

  for (const thrown of [null, undefined, 'ENOENT', 0, false, Symbol('boom'), 1n, Object.create(null)]) {
    await assert.rejects(
      () => loadUsageLedger(workRoot, '1', async () => { throw thrown; }),
      (err) => err === thrown,
    );
  }

  const throwingCode = new Error('disk');
  Object.defineProperty(throwingCode, 'code', { get() { throw new TypeError('code'); } });
  await assert.rejects(
    () => loadUsageLedger(workRoot, '1', async () => { throw throwingCode; }),
    (err) => err === throwingCode,
  );

  const denied = new Error('denied');
  denied.code = 'EACCES';
  await assert.rejects(
    () => loadUsageLedger(workRoot, '1', async () => { throw denied; }),
    (err) => err === denied,
  );
});
