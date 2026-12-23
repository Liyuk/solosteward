import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { adoptOrphans, applyQuota, block, claimFree } from '../../runtime/lanes/claim.ts';

function makeLane(overrides = {}) {
  return {
    id: 0,
    issue: 42,
    title: 'Test issue',
    stage: 'implement',
    fixRound: 1,
    failedRounds: 0,
    startedAt: '2026-01-01T00:00:00.000Z',
    lastLog: '',
    alive: true,
    pr: null,
    head: null,
    reviewedHead: null,
    writerRunId: null,
    reviewRunId: null,
    tokens: [],
    ciReruns: 0,
    ciRerunHead: null,
    ...overrides,
  };
}

function makeForge(overrides = {}) {
  const calls = { added: [], removed: [], comments: [] };
  const forge = {
    async listIssues() { return []; },
    async addLabels(issue, labels) { calls.added.push({ issue, labels }); },
    async removeLabels(issue, labels) { calls.removed.push({ issue, labels }); },
    async comment(issue, body) { calls.comments.push({ issue, body }); },
    async listComments() { return []; },
    async closeIssue() {},
    async findPull() { return null; },
    async openPull() { return { number: 1 }; },
    async checks() { return []; },
    async failedLog() { return ''; },
    async merge() {},
    async defaultBranch() { return 'main'; },
    async defaultHead() { return 'abc123'; },
    async createIssue() { return { number: 1 }; },
    async diff() { return ''; },
    ...overrides,
  };
  return { forge, calls };
}

function makeState(lanes) {
  return {
    lanes,
    pauseReason: null,
    pauseUntil: null,
    usageCache: null,
    usageCheckedAt: null,
  };
}

function makeQuotaDeps(state, createHarnessImpl) {
  return {
    config: {
      roles: { implementer: { backend: 'mock', model: 'mock-1' } },
      sensitivePaths: [],
      quotaFiveHourMin: 10,
      quotaWeeklyMin: 10,
    },
    forge: makeForge().forge,
    git: {},
    spawn: async () => ({ code: 0, stdout: '', stderr: '' }),
    state,
    save: async () => {},
    createHarness: createHarnessImpl,
  };
}

test('block() does not throw RangeError for invalid or out-of-range now and resets the lane', async () => {
  const invalidValues = [NaN, Infinity, -Infinity, 8.64e15 + 1, -8.64e15 - 1];
  const stateDir = await mkdtemp(join(tmpdir(), 'ss-claim-block-'));
  try {
    for (let i = 0; i < invalidValues.length; i += 1) {
      const badNow = invalidValues[i];
      const issueNum = 42 + i;
      const { forge, calls } = makeForge();
      const lane = makeLane({ issue: issueNum, stage: 'implement' });
      const enqueued = [];
      const inbox = { enqueue: (item) => enqueued.push(item) };

      await block(forge, lane, 'stuck', inbox, 'owner/repo', badNow, stateDir);

      assert.equal(lane.issue, null);
      assert.equal(lane.stage, 'idle');
      assert.equal(calls.added.length, 1);
      assert.deepEqual(calls.added[0], { issue: issueNum, labels: ['ss:blocked'] });
      assert.equal(calls.comments.length, 1);
      assert.equal(enqueued.length, 1);
      assert.equal(enqueued[0].createdAt, undefined);
    }

    const logContent = await readFile(join(stateDir, 'interventions.jsonl'), 'utf8');
    const entries = logContent.trim().split('\n').map((line) => JSON.parse(line));
    assert.equal(entries.length, invalidValues.length);
  } finally {
    await rm(stateDir, { recursive: true, force: true });
  }
});

test('block() preserves valid ISO timestamp when now is valid', async () => {
  const { forge } = makeForge();
  const lane = makeLane({ issue: 7, stage: 'review' });
  const enqueued = [];
  const inbox = { enqueue: (item) => enqueued.push(item) };
  const ts = Date.UTC(2026, 3, 1, 12, 0, 0);

  await block(forge, lane, 'needs help', inbox, 'owner/repo', ts);

  assert.equal(lane.issue, null);
  assert.equal(lane.stage, 'idle');
  assert.equal(enqueued[0].createdAt, '2026-04-01T12:00:00.000Z');
});

test('applyQuota() falls back to Date.now() when nowMs() is non-finite or out-of-range', async () => {
  const invalidValues = [NaN, Infinity, -Infinity, 8.64e15 + 1, -8.64e15 - 1];
  for (const badNow of invalidValues) {
    const state = makeState([makeLane({ issue: null, stage: 'idle' })]);
    let probeCalls = 0;
    const deps = makeQuotaDeps(state, () => ({
      usage: async () => {
        probeCalls += 1;
        return null;
      },
    }));

    const before = Date.now();
    const paused = await applyQuota(deps, () => badNow, () => {});
    const after = Date.now();

    assert.equal(paused, false);
    assert.equal(probeCalls, 1);
    assert.ok(state.usageCheckedAt);
    const parsed = Date.parse(state.usageCheckedAt);
    assert.ok(Number.isFinite(parsed));
    assert.ok(parsed >= before && parsed <= after);
  }
});

test('applyQuota() ignores future or invalid usageCheckedAt instead of treating cache as fresh', async () => {
  const now = Date.UTC(2026, 3, 1, 12, 0, 0);
  const cases = [
    new Date(now + 60_000).toISOString(),
    'not-a-valid-date',
  ];

  for (const checkedAt of cases) {
    const state = makeState([makeLane({ issue: null, stage: 'idle' })]);
    state.usageCheckedAt = checkedAt;
    state.usageCache = { fiveHourRemaining: 1, weeklyRemaining: 1 };
    let probeCalls = 0;
    const deps = makeQuotaDeps(state, () => ({
      usage: async () => {
        probeCalls += 1;
        return null;
      },
    }));

    const paused = await applyQuota(deps, () => now, () => {});
    assert.equal(paused, false);
    assert.equal(probeCalls, 1, `expected probe refresh for usageCheckedAt=${checkedAt}`);
    assert.equal(state.usageCheckedAt, new Date(now).toISOString());
  }
});

test('applyQuota() treats recent past usageCheckedAt as fresh', async () => {
  const now = Date.UTC(2026, 3, 1, 12, 0, 0);
  const state = makeState([makeLane({ issue: null, stage: 'idle' })]);
  state.usageCheckedAt = new Date(now - 60_000).toISOString();
  state.usageCache = null;
  let probeCalls = 0;
  const deps = makeQuotaDeps(state, () => ({
    usage: async () => {
      probeCalls += 1;
      return null;
    },
  }));

  const paused = await applyQuota(deps, () => now, () => {});
  assert.equal(paused, false);
  assert.equal(probeCalls, 0);
});

test('applyQuota() redacts secrets and collapses newlines in usage probe failed error', async () => {
  const now = Date.UTC(2026, 3, 1, 12, 0, 0);
  const state = makeState([makeLane({ issue: null, stage: 'idle' })]);
  const logs = [];
  const secretToken = 'ghp' + '_1234567890abcdefghijklmnop';
  const authHeader = `Authorization: ${'Bear'}er ${secretToken}`;
  const deps = makeQuotaDeps(state, () => ({
    usage: async () => {
      throw new Error(`boom line 1\n${authHeader}\nline 3`);
    },
  }));

  const paused = await applyQuota(deps, () => now, (line) => logs.push(line));
  assert.equal(paused, true);
  assert.equal(state.usageCheckedAt, null);
  assert.equal(state.usageCache, null);
  assert.equal(logs.length, 1);
  assert.equal(state.pauseReason, logs[0]);
  assert.ok(!logs[0].includes('\n'));
  assert.ok(!logs[0].includes(secretToken));
  assert.ok(logs[0].includes('[redacted]'));
  assert.ok(logs[0].length <= 240);
});

test('adoptOrphans() skips closed issues and adopts open matching issues', async () => {
  const { forge } = makeForge();
  const state = makeState([makeLane({ id: 0, issue: null, stage: 'idle' })]);
  const issues = [
    { number: 10, title: 'Closed orphan', body: '', labels: ['ss:wip', 'ss:go'], state: 'closed' },
    { number: 11, title: 'Open orphan', body: '', labels: ['ss:wip', 'ss:go'], state: 'open' },
  ];

  await adoptOrphans(forge, state, issues, '2026-04-01T12:00:00.000Z');
  assert.equal(state.lanes[0].issue, 11);
  assert.equal(state.lanes[0].lastLog, 'resumed #11 from ss:wip');
});

test('claimFree() skips closed issues and claims open matching issues', async () => {
  const { forge, calls } = makeForge();
  const state = makeState([makeLane({ id: 0, issue: null, stage: 'idle' })]);
  const logs = [];
  const issues = [
    { number: 20, title: 'Closed ready', body: '', labels: ['ss:go'], state: 'closed' },
    { number: 21, title: 'Open ready', body: '', labels: ['ss:go'], state: 'open' },
  ];

  await claimFree(forge, state, issues, '2026-04-01T12:00:00.000Z', (line) => logs.push(line));
  assert.equal(state.lanes[0].issue, 21);
  assert.deepEqual(calls.added, [{ issue: 21, labels: ['ss:wip'] }]);
  assert.deepEqual(logs, ['lane 0 claimed #21']);
});
