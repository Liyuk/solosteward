import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { applyQuota, block, claimFree } from '../runtime/lanes/claim.ts';

function makeLane(overrides = {}) {
  return {
    id: 'lane-1',
    issue: 42,
    title: 'Sample issue',
    stage: 'implement',
    fixRound: 1,
    failedRounds: 0,
    startedAt: '2026-01-01T00:00:00.000Z',
    lastLog: 'working',
    alive: true,
    pr: 7,
    head: 'abc123',
    reviewedHead: null,
    writerRunId: 'run-1',
    reviewRunId: null,
    tokens: [],
    ciReruns: 0,
    ciRerunHead: null,
    ...overrides,
  };
}

function makeForge() {
  const added = [];
  const removed = [];
  const comments = [];
  return {
    added,
    removed,
    comments,
    async addLabels(issue, labels) { added.push({ issue, labels }); },
    async removeLabels(issue, labels) { removed.push({ issue, labels }); },
    async comment(issue, body) { comments.push({ issue, body }); },
  };
}

function makeState(overrides = {}) {
  return {
    lanes: [makeLane()],
    pauseUntil: null,
    pauseReason: null,
    usageCheckedAt: null,
    usageCache: null,
    ...overrides,
  };
}

test('block resets lane safely on NaN, Infinity, -Infinity, and out-of-range now timestamps', async () => {
  const badTimestamps = [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, 1e16, -1e16];
  for (const now of badTimestamps) {
    const dir = mkdtempSync(join(tmpdir(), 'ss-claim-ts-'));
    try {
      const forge = makeForge();
      const lane = makeLane();
      const enqueued = [];
      const inbox = { enqueue: (item) => enqueued.push(item) };

      await block(forge, lane, 'stalled worker', inbox, 'org/repo', now, dir);

      assert.equal(lane.issue, null);
      assert.equal(lane.stage, 'idle');
      assert.equal(lane.lastLog, 'stalled worker');
      assert.equal(enqueued.length, 1);
      assert.equal(enqueued[0].createdAt, undefined);
      assert.equal(enqueued[0].reason, 'stalled worker');
      assert.equal(forge.comments.length, 1);
      assert.match(forge.comments[0].body, /stalled worker/);

      const rows = readFileSync(join(dir, 'interventions.jsonl'), 'utf8')
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line));
      assert.equal(rows.length, 1);
      assert.equal(rows[0].reason, 'stalled worker');
      assert.ok(Number.isFinite(Date.parse(rows[0].at)));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

test('block normalizes blank and whitespace-only reasons to blocked and resets lane', async () => {
  for (const reason of ['', '   \t\n  ']) {
    const dir = mkdtempSync(join(tmpdir(), 'ss-claim-reason-'));
    try {
      const forge = makeForge();
      const lane = makeLane();
      const enqueued = [];
      const inbox = { enqueue: (item) => enqueued.push(item) };

      await block(forge, lane, reason, inbox, 'org/repo', Date.UTC(2026, 0, 2, 3, 4, 5), dir);

      assert.equal(lane.issue, null);
      assert.equal(lane.stage, 'idle');
      assert.equal(lane.lastLog, 'blocked');
      assert.equal(enqueued.length, 1);
      assert.equal(enqueued[0].reason, 'blocked');
      assert.equal(enqueued[0].createdAt, '2026-01-02T03:04:05.000Z');
      assert.equal(forge.comments.length, 1);
      assert.match(forge.comments[0].body, /^<!-- ss:note -->\nblocked\n$/);

      const rows = readFileSync(join(dir, 'interventions.jsonl'), 'utf8')
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line));
      assert.equal(rows.length, 1);
      assert.equal(rows[0].reason, 'blocked');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

test('applyQuota falls back to Date.now() when nowMs returns invalid or out-of-range timestamps', async () => {
  const badNowValues = [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, 1e16, -1e16];
  for (const badNow of badNowValues) {
    let probes = 0;
    const state = makeState();
    const deps = {
      config: {
        roles: { implementer: { harness: 'codex' } },
        sensitivePaths: [],
        quotaFiveHourMin: 10,
        quotaWeeklyMin: 10,
      },
      state,
      createHarness: () => ({
        usage: async () => {
          probes += 1;
          return null;
        },
      }),
    };

    const before = Date.now();
    const paused = await applyQuota(deps, () => badNow, () => {});
    const after = Date.now();

    assert.equal(paused, false);
    assert.equal(probes, 1);
    const checkedMs = Date.parse(state.usageCheckedAt);
    assert.ok(Number.isFinite(checkedMs));
    assert.ok(checkedMs >= before - 5 && checkedMs <= after + 5);
  }
});

test('applyQuota does not treat future usageCheckedAt timestamps as fresh', async () => {
  const now = Date.UTC(2026, 3, 1, 12, 0, 0);
  const futureCheckedAt = new Date(now + 10 * 60 * 1000).toISOString();
  let probes = 0;
  const state = makeState({
    usageCheckedAt: futureCheckedAt,
    usageCache: null,
  });
  const deps = {
    config: {
      roles: { implementer: { harness: 'codex' } },
      sensitivePaths: [],
      quotaFiveHourMin: 10,
      quotaWeeklyMin: 10,
    },
    state,
    createHarness: () => ({
      usage: async () => {
        probes += 1;
        return null;
      },
    }),
  };

  const paused = await applyQuota(deps, () => now, () => {});
  assert.equal(paused, false);
  assert.equal(probes, 1);
  assert.equal(state.usageCheckedAt, new Date(now).toISOString());
});

test('applyQuota reuses a fresh past usageCheckedAt entry without probing', async () => {
  const now = Date.UTC(2026, 3, 1, 12, 0, 0);
  const recentCheckedAt = new Date(now - 60 * 1000).toISOString();
  let probes = 0;
  const state = makeState({
    usageCheckedAt: recentCheckedAt,
    usageCache: null,
  });
  const deps = {
    config: {
      roles: { implementer: { harness: 'codex' } },
      sensitivePaths: [],
      quotaFiveHourMin: 10,
      quotaWeeklyMin: 10,
    },
    state,
    createHarness: () => ({
      usage: async () => {
        probes += 1;
        return null;
      },
    }),
  };

  const paused = await applyQuota(deps, () => now, () => {});
  assert.equal(paused, false);
  assert.equal(probes, 0);
  assert.equal(state.usageCheckedAt, recentCheckedAt);
});

test('claimFree handles non-array issue.labels without throwing after addLabels', async () => {
  const forge = makeForge();
  const state = makeState({ lanes: [makeLane({ issue: null, stage: 'idle', title: '' })] });
  let labels = ['ss:go'];
  const issue = {
    number: 99,
    title: 'Claim me',
    state: 'open',
    get labels() { return labels; },
    set labels(value) { labels = value; },
  };
  forge.addLabels = async (num, addedLabels) => {
    forge.added.push({ issue: num, labels: addedLabels });
    labels = undefined;
  };

  const logs = [];
  await claimFree(forge, state, [issue], '2026-04-01T12:00:00.000Z', (line) => logs.push(line));

  assert.deepEqual(forge.added, [{ issue: 99, labels: ['ss:wip'] }]);
  assert.deepEqual(issue.labels, ['ss:wip']);
  assert.equal(state.lanes[0].issue, 99);
  assert.equal(state.lanes[0].stage, 'implement');
  assert.deepEqual(logs, ['lane lane-1 claimed #99']);
});
