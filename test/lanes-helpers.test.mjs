import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import {
  activeLaneBranch,
  displayStage,
  hasLabel,
  isPullMergeable,
  maybePruneStaleWorktrees,
  recordLaneFallbackSwitch,
  remember,
  resumeContext,
} from '../runtime/lanes/helpers.ts';
import { projectDir } from '../runtime/registry.ts';

function makeLane(overrides = {}) {
  return {
    id: 'lane-1',
    issue: 42,
    stage: 'implement',
    fixRound: 1,
    failedRounds: 0,
    lastFailure: null,
    tokens: [],
    writerRunId: null,
    reviewRunId: null,
    ...overrides,
  };
}

test('displayStage normalizes NaN, non-finite, negative, zero, and fractional fixRound', () => {
  assert.equal(displayStage(makeLane({ stage: 'fix', fixRound: Number.NaN })), 'fix 1');
  assert.equal(displayStage(makeLane({ stage: 'fix', fixRound: Number.POSITIVE_INFINITY })), 'fix 1');
  assert.equal(displayStage(makeLane({ stage: 'fix', fixRound: Number.NEGATIVE_INFINITY })), 'fix 1');
  assert.equal(displayStage(makeLane({ stage: 'fix', fixRound: 0 })), 'fix 1');
  assert.equal(displayStage(makeLane({ stage: 'fix', fixRound: -3 })), 'fix 1');
  assert.equal(displayStage(makeLane({ stage: 'fix', fixRound: -0.5 })), 'fix 1');
  assert.equal(displayStage(makeLane({ stage: 'fix', fixRound: 2.9 })), 'fix 2');
  assert.equal(displayStage(makeLane({ stage: 'fix', fixRound: 3 })), 'fix 3');
  assert.equal(displayStage(makeLane({ stage: 'review', fixRound: Number.NaN })), 'review');
});

test('resumeContext returns empty string for non-finite or non-positive failedRounds without lastFailure', async () => {
  let statusCalls = 0;
  const git = {
    status: async () => {
      statusCalls += 1;
      return { dirty: ['a.ts'], stat: '1 file changed' };
    },
  };

  for (const failedRounds of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, 0, -1]) {
    const out = await resumeContext(git, makeLane({ failedRounds, lastFailure: null }), '/tmp/wt', 60);
    assert.equal(out, '');
  }
  assert.equal(statusCalls, 0);

  const withFailure = await resumeContext(
    git,
    makeLane({ failedRounds: Number.NaN, lastFailure: { kind: 'timeout' } }),
    '/tmp/wt',
    60,
  );
  assert.match(withFailure, /timeout after 60s/);
  assert.equal(statusCalls, 1);
});

test('activeLaneBranch trims pr.branch and falls back to ss/<issue> when blank', async () => {
  const forgeWhitespace = { findPull: async () => ({ branch: '   \t\n  ' }) };
  assert.equal(await activeLaneBranch(forgeWhitespace, 123), 'ss/123');

  const forgePadded = { findPull: async () => ({ branch: '  ss/123  ' }) };
  assert.equal(await activeLaneBranch(forgePadded, 123), 'ss/123');

  const forgeNone = { findPull: async () => null };
  assert.equal(await activeLaneBranch(forgeNone, 123), 'ss/123');
});

test('isPullMergeable trims mergeStateStatus before matching', () => {
  assert.equal(isPullMergeable({ mergeStateStatus: '  dirty  ' }), false);
  assert.equal(isPullMergeable({ mergeStateStatus: '\tdraft\n' }), false);
  assert.equal(isPullMergeable({ mergeStateStatus: '  UNSTABLE ' }), false);
  assert.equal(isPullMergeable({ mergeStateStatus: '  clean  ' }), true);
  assert.equal(isPullMergeable({ mergeable: '  CONFLICTING  ' }), false);
});

test('hasLabel guards against non-array labels', () => {
  assert.equal(hasLabel({ labels: null }, 'ss:ready'), false);
  assert.equal(hasLabel({ labels: undefined }, 'ss:ready'), false);
  assert.equal(hasLabel({ labels: 'ss:ready' }, 'ss:ready'), false);
  assert.equal(hasLabel(null, 'ss:ready'), false);
  assert.equal(hasLabel({ labels: ['ss:ready'] }, 'ss:ready'), true);
  assert.equal(hasLabel({ labels: ['other'] }, 'ss:ready'), false);
});

test('remember trims runId and stores null for blank runIds', async () => {
  const lane = makeLane({ writerRunId: 'old-w', reviewRunId: 'old-r' });
  const tokens = { input: 1, output: 2, parseOk: true };

  await remember(lane, 'implement', { result: { runId: '   ' }, tokens });
  assert.equal(lane.writerRunId, null);

  await remember(lane, 'fix', { result: { runId: '  run-w1  ' }, tokens });
  assert.equal(lane.writerRunId, 'run-w1');

  await remember(lane, 'review', { result: { runId: '' }, tokens });
  assert.equal(lane.reviewRunId, null);

  await remember(lane, 'review', { result: { runId: '\trun-r1\n' }, tokens });
  assert.equal(lane.reviewRunId, 'run-r1');

  assert.equal(lane.tokens.length, 4);
});

test('recordLaneFallbackSwitch never throws RangeError on invalid nowMs', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'ss-helpers-fb-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));

  const sw = {
    fromHarness: 'h1',
    fromModel: 'm1',
    toHarness: 'h2',
    toModel: 'm2',
    reason: 'rate limit',
  };

  for (const badNow of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, 9e15, -9e15]) {
    const rt = {
      deps: { home, slug: 'acme__demo' },
      nowMs: () => badNow,
      log: () => {},
    };
    await assert.doesNotReject(() => recordLaneFallbackSwitch(rt, makeLane(), 'implement', 'implementer', sw));
  }

  const file = join(projectDir(home, 'acme__demo'), 'state', 'fallback-switches.jsonl');
  const lines = readFileSync(file, 'utf8').trim().split('\n');
  assert.equal(lines.length, 5);
  for (const line of lines) {
    const row = JSON.parse(line);
    assert.ok(Number.isFinite(Date.parse(row.at)), `expected valid ISO timestamp, got ${row.at}`);
  }
});

test('maybePruneStaleWorktrees guards non-finite nowMs and invalid intervalMs without poisoning cache', async () => {
  let pruneCalls = 0;
  const git = {
    pruneWorktrees: async () => {
      pruneCalls += 1;
      return 1;
    },
  };
  const lanes = [makeLane({ issue: 10 })];
  const logs = [];

  // First call with NaN nowMs must fall back to Date.now() instead of storing NaN.
  const first = await maybePruneStaleWorktrees(git, lanes, () => Number.NaN, (l) => logs.push(l), 60_000);
  assert.equal(first, 1);
  assert.equal(pruneCalls, 1);

  // Immediately calling again with a valid Date.now() should hit the cache and skip pruning.
  const second = await maybePruneStaleWorktrees(git, lanes, () => Date.now(), (l) => logs.push(l), 60_000);
  assert.equal(second, 0);
  assert.equal(pruneCalls, 1);

  // Invalid intervalMs values fall back to the default (15m), so an immediate call is still throttled.
  for (const badInterval of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, -100]) {
    const skipped = await maybePruneStaleWorktrees(git, lanes, () => Date.now(), (l) => logs.push(l), badInterval);
    assert.equal(skipped, 0);
    assert.equal(pruneCalls, 1);
  }

  // Once past the default 15m interval, pruning runs again.
  const afterDefault = await maybePruneStaleWorktrees(
    git,
    lanes,
    () => Date.now() + 16 * 60 * 1000,
    (l) => logs.push(l),
    Number.NaN,
  );
  assert.equal(afterDefault, 1);
  assert.equal(pruneCalls, 2);
});
