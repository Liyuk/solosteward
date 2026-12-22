import test from 'node:test';
import { mkdtemp, rm, mkdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import assert from 'node:assert/strict';
import { createLedger, loadUsageLedger, recordUsage, recordUsageRow, rollup } from '../../runtime/usage-ledger.ts';

const ZERO = { calls: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, wallMs: 0, cost: 0 };

test('legacy rows load unchanged and roll up with safe defaults for the new fields', async (t) => {
  const workRoot = await mkdtemp(join(tmpdir(), 'rt-ledger-legacy-'));
  t.after(() => rm(workRoot, { recursive: true, force: true }));
  await mkdir(join(workRoot, 'state', 'usage'), { recursive: true });
  const legacy = { issue: '218', role: 'fixer', model: 'm', inputTokens: 10, outputTokens: 2, wallMs: 5, cost: 0.5, at: 1 };
  await writeFile(join(workRoot, 'state', 'usage', '218.json'), JSON.stringify([legacy]));
  const loaded = await loadUsageLedger(workRoot, '218');
  assert.deepEqual(loaded.rows, [legacy]);
  assert.deepEqual(rollup(loaded, 'harness'), { unknown: { ...ZERO, calls: 1, inputTokens: 10, outputTokens: 2, wallMs: 5, cost: 0.5 } });
  assert.deepEqual(rollup(loaded, 'issue'), { 218: { ...ZERO, calls: 1, inputTokens: 10, outputTokens: 2, wallMs: 5, cost: 0.5 } });
});

test('cache, harness, mode, session, commit and pr fields persist and reload', async (t) => {
  const workRoot = await mkdtemp(join(tmpdir(), 'rt-ledger-fields-'));
  t.after(() => rm(workRoot, { recursive: true, force: true }));
  await mkdir(join(workRoot, 'state'));
  const row = { issue: '718', role: 'developer', harness: 'pi', mode: 'native', model: 'm', inputTokens: 3, outputTokens: 2, cacheReadTokens: 40, cacheWriteTokens: 7, wallMs: 5, cost: 0.25, at: 9, sessionId: 's-1', commitSha: 'abc123', pr: 718 };
  await recordUsageRow(workRoot, row);
  assert.deepEqual((await loadUsageLedger(workRoot, '718')).rows, [row]);
});

test('rollup groups by issue, harness, model and role with cache read/write totals', () => {
  const ledger = createLedger();
  recordUsage(ledger, { issue: 718, role: 'developer', harness: 'pi', mode: 'native', model: 'a', inputTokens: 10, outputTokens: 1, cacheReadTokens: 100, cacheWriteTokens: 5, wallMs: 4, cost: 0.1, at: 1 });
  recordUsage(ledger, { issue: 718, role: 'reviewer', harness: 'pi', model: 'b', inputTokens: 20, outputTokens: 2, cacheReadTokens: 50, cacheWriteTokens: 0, wallMs: 6, cost: 0.2, at: 2 });
  recordUsage(ledger, { issue: 719, role: 'developer', harness: 'codex', model: 'a', inputTokens: 30, outputTokens: 3, wallMs: 8, cost: 0.3, at: 3 });

  assert.deepEqual(rollup(ledger, 'issue'), {
    718: { calls: 2, inputTokens: 30, outputTokens: 3, cacheReadTokens: 150, cacheWriteTokens: 5, wallMs: 10, cost: 0.30000000000000004 },
    719: { calls: 1, inputTokens: 30, outputTokens: 3, cacheReadTokens: 0, cacheWriteTokens: 0, wallMs: 8, cost: 0.3 },
  });
  assert.deepEqual(rollup(ledger, 'harness'), {
    pi: { calls: 2, inputTokens: 30, outputTokens: 3, cacheReadTokens: 150, cacheWriteTokens: 5, wallMs: 10, cost: 0.30000000000000004 },
    codex: { calls: 1, inputTokens: 30, outputTokens: 3, cacheReadTokens: 0, cacheWriteTokens: 0, wallMs: 8, cost: 0.3 },
  });
  assert.deepEqual(rollup(ledger, 'model'), {
    a: { calls: 2, inputTokens: 40, outputTokens: 4, cacheReadTokens: 100, cacheWriteTokens: 5, wallMs: 12, cost: 0.4 },
    b: { calls: 1, inputTokens: 20, outputTokens: 2, cacheReadTokens: 50, cacheWriteTokens: 0, wallMs: 6, cost: 0.2 },
  });
  assert.deepEqual(rollup(ledger, 'role'), {
    developer: { calls: 2, inputTokens: 40, outputTokens: 4, cacheReadTokens: 100, cacheWriteTokens: 5, wallMs: 12, cost: 0.4 },
    reviewer: { calls: 1, inputTokens: 20, outputTokens: 2, cacheReadTokens: 50, cacheWriteTokens: 0, wallMs: 6, cost: 0.2 },
  });
});

test('rollup guards non-finite numeric fields and preserves unknown defaults for explicit undefined/null', () => {
  const ledger = createLedger();
  recordUsage(ledger, { issue: 800, role: 'developer', harness: undefined, mode: null, model: 'a', inputTokens: 10, outputTokens: 5, cacheReadTokens: null, cacheWriteTokens: undefined, wallMs: 20, cost: 0.5, at: 1 });
  recordUsage(ledger, { issue: 800, role: 'developer', harness: null, mode: undefined, model: 'a', inputTokens: NaN, outputTokens: Infinity, cacheReadTokens: -Infinity, cacheWriteTokens: '7', wallMs: null, cost: undefined, at: 2 });

  assert.deepEqual(rollup(ledger, 'harness'), {
    unknown: { calls: 2, inputTokens: 10, outputTokens: 5, cacheReadTokens: 0, cacheWriteTokens: 0, wallMs: 20, cost: 0.5 },
  });
  assert.deepEqual(rollup(ledger, 'issue'), {
    800: { calls: 2, inputTokens: 10, outputTokens: 5, cacheReadTokens: 0, cacheWriteTokens: 0, wallMs: 20, cost: 0.5 },
  });
});
