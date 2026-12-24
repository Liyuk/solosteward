import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  displayStage,
  isPullMergeable,
  maybePruneStaleWorktrees,
  recordLaneFallbackSwitch,
} from '../../runtime/lanes/helpers.ts';
import { projectDir } from '../../runtime/registry.ts';

function makeLane(overrides = {}) {
  return {
    id: 'lane-1',
    issue: 123,
    stage: 'implement',
    fixRound: 0,
    failedRounds: 0,
    tokens: [],
    ...overrides,
  };
}

test('displayStage guards non-finite fixRound and truncates fractional values', () => {
  assert.equal(displayStage(makeLane({ stage: 'fix', fixRound: NaN })), 'fix 1');
  assert.equal(displayStage(makeLane({ stage: 'fix', fixRound: Infinity })), 'fix 1');
  assert.equal(displayStage(makeLane({ stage: 'fix', fixRound: -Infinity })), 'fix 1');
  assert.equal(displayStage(makeLane({ stage: 'fix', fixRound: 0 })), 'fix 1');
  assert.equal(displayStage(makeLane({ stage: 'fix', fixRound: -3 })), 'fix 1');
  assert.equal(displayStage(makeLane({ stage: 'fix', fixRound: 0.9 })), 'fix 1');
  assert.equal(displayStage(makeLane({ stage: 'fix', fixRound: 2.9 })), 'fix 2');
  assert.equal(displayStage(makeLane({ stage: 'fix', fixRound: 4 })), 'fix 4');
  assert.equal(displayStage(makeLane({ stage: 'review', fixRound: 3 })), 'review');
});

test('isPullMergeable normalizes mergeable and mergeStateStatus with trim and uppercase', () => {
  assert.equal(isPullMergeable({ mergeable: false }), false);
  assert.equal(isPullMergeable({ mergeable: 'CONFLICTING' }), false);
  assert.equal(isPullMergeable({ mergeable: 'conflicting' }), false);
  assert.equal(isPullMergeable({ mergeable: '  conflicting  ' }), false);
  assert.equal(isPullMergeable({ mergeable: ' Conflicting\n' }), false);
  assert.equal(isPullMergeable({ mergeable: 'MERGEABLE' }), true);
  assert.equal(isPullMergeable({ mergeable: true }), true);
  assert.equal(isPullMergeable({ mergeable: null }), true);

  for (const status of ['DIRTY', 'dirty', ' dirty ', 'DRAFT', 'draft', ' draft ', 'UNSTABLE', 'unstable', ' unstable ']) {
    assert.equal(isPullMergeable({ mergeStateStatus: status }), false, `expected ${JSON.stringify(status)} to be rejected`);
  }
  assert.equal(isPullMergeable({ mergeStateStatus: 'CLEAN' }), true);
  assert.equal(isPullMergeable({ mergeStateStatus: ' clean ' }), true);
  assert.equal(isPullMergeable({ mergeStateStatus: null }), true);
});

test('recordLaneFallbackSwitch falls back to Date.now() for non-finite or out-of-range timestamps', async () => {
  const home = mkdtempSync(join(tmpdir(), 'ss-lanes-helpers-'));
  try {
    const slug = 'owner__repo';
    const invalidValues = [NaN, Infinity, -Infinity, 8.64e15 + 1, -(8.64e15 + 1)];
    const logs = [];
    const sw = {
      fromHarness: 'codex',
      fromModel: 'gpt-5',
      toHarness: 'claude',
      toModel: 'sonnet',
      reason: 'rate limit',
    };
    const lane = makeLane({ id: 'lane-fb', issue: 42 });

    for (const badNow of invalidValues) {
      const before = Date.now();
      await recordLaneFallbackSwitch(
        {
          deps: { home, slug },
          log: (line) => logs.push(line),
          nowMs: () => badNow,
        },
        lane,
        'implement',
        'implementer',
        sw,
      );
      const after = Date.now();

      const file = join(projectDir(home, slug), 'state', 'fallback-switches.jsonl');
      const lines = readFileSync(file, 'utf8').trim().split('\n');
      const last = JSON.parse(lines[lines.length - 1]);
      const parsedMs = Date.parse(last.at);
      assert.ok(Number.isFinite(parsedMs), `expected valid ISO timestamp for ${String(badNow)}, got ${last.at}`);
      assert.ok(parsedMs >= before - 5 && parsedMs <= after + 5, `expected fallback timestamp near Date.now() for ${String(badNow)}`);
    }

    // A valid in-range timestamp is preserved verbatim.
    const validTs = Date.UTC(2025, 0, 2, 3, 4, 5, 678);
    await recordLaneFallbackSwitch(
      {
        deps: { home, slug },
        log: (line) => logs.push(line),
        nowMs: () => validTs,
      },
      lane,
      'review',
      'reviewer',
      sw,
    );
    const file = join(projectDir(home, slug), 'state', 'fallback-switches.jsonl');
    const lines = readFileSync(file, 'utf8').trim().split('\n');
    const last = JSON.parse(lines[lines.length - 1]);
    assert.equal(last.at, new Date(validTs).toISOString());
    assert.equal(lines.length, invalidValues.length + 1);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('maybePruneStaleWorktrees guards non-finite nowMs, backward clock jumps, and invalid intervalMs', async () => {
  const lanes = [makeLane({ issue: 10 })];
  const logs = [];

  // Non-finite nowMs should not poison lastWorktreePruneAt.
  {
    let calls = 0;
    const git = { pruneWorktrees: async () => { calls += 1; return 0; } };
    await maybePruneStaleWorktrees(git, lanes, () => NaN, (l) => logs.push(l), 10_000);
    assert.equal(calls, 1);
    // Immediately calling with current time is throttled by the valid fallback timestamp.
    await maybePruneStaleWorktrees(git, lanes, () => Date.now(), (l) => logs.push(l), 10_000);
    assert.equal(calls, 1);
    // Calling well after Date.now() prunes again.
    await maybePruneStaleWorktrees(git, lanes, () => Date.now() + 20_000, (l) => logs.push(l), 10_000);
    assert.equal(calls, 2);
  }

  // Backward clock jump (now < prev) should prune instead of suppressing until clock catches up.
  {
    let calls = 0;
    let now = 100_000;
    const git = { pruneWorktrees: async () => { calls += 1; return 0; } };
    await maybePruneStaleWorktrees(git, lanes, () => now, (l) => logs.push(l), 60_000);
    assert.equal(calls, 1);

    // Within interval forward -> throttled.
    now = 110_000;
    await maybePruneStaleWorktrees(git, lanes, () => now, (l) => logs.push(l), 60_000);
    assert.equal(calls, 1);

    // Clock jumps backward -> prunes and resets lastWorktreePruneAt to new now.
    now = 50_000;
    await maybePruneStaleWorktrees(git, lanes, () => now, (l) => logs.push(l), 60_000);
    assert.equal(calls, 2);

    // Immediately after reset within interval -> throttled.
    now = 60_000;
    await maybePruneStaleWorktrees(git, lanes, () => now, (l) => logs.push(l), 60_000);
    assert.equal(calls, 2);
  }

  // Non-finite or negative intervalMs falls back to DEFAULT_WORKTREE_PRUNE_INTERVAL_MS (15 minutes).
  for (const badInterval of [NaN, Infinity, -Infinity, -1, -5000]) {
    let calls = 0;
    let now = 1_000_000;
    const git = { pruneWorktrees: async () => { calls += 1; return 0; } };
    await maybePruneStaleWorktrees(git, lanes, () => now, (l) => logs.push(l), badInterval);
    assert.equal(calls, 1, `initial call should prune for interval ${String(badInterval)}`);

    now += 14 * 60 * 1000;
    await maybePruneStaleWorktrees(git, lanes, () => now, (l) => logs.push(l), badInterval);
    assert.equal(calls, 1, `should still be throttled at 14m for interval ${String(badInterval)}`);

    now += 2 * 60 * 1000;
    await maybePruneStaleWorktrees(git, lanes, () => now, (l) => logs.push(l), badInterval);
    assert.equal(calls, 2, `should prune at 16m for interval ${String(badInterval)}`);
  }
});
