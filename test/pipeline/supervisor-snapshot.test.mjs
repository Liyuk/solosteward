import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { defaultProjectConfig, writeProjectConfig } from '../../runtime/project-config.ts';
import { addProject, emptyState, saveState } from '../../runtime/registry.ts';
import {
  collectSupervisorSnapshot,
  evaluateLaneStall,
  formatActiveLaneNextCheck,
} from '../../runtime/supervisor-control/snapshot.ts';
import { DEFAULT_STALL_MS } from '../../runtime/supervisor-control/types.ts';

function makeForge(overrides = {}) {
  return {
    async listIssues() {
      return [{ number: 10, title: 'Active issue', body: '', labels: ['ss:wip'], state: 'open' }];
    },
    async addLabels() {},
    async removeLabels() {},
    async comment() {},
    async listComments() { return []; },
    async findPull() { return null; },
    async defaultBranch() { return 'main'; },
    async defaultHead() { return 'abc'; },
    async checks() { return [{ name: 'ci', status: 'completed', conclusion: 'success' }]; },
    async failedLog() { return ''; },
    async merge() {},
    async openPull() { return { number: 42 }; },
    async createIssue() { return { number: 99 }; },
    async diff() { return ''; },
    ...overrides,
  };
}

async function setupProject(home, configureLane) {
  const config = defaultProjectConfig();
  config.requiredChecks = ['ci'];
  await writeProjectConfig(home, config);

  const project = await addProject(home, { slug: 'acme__widget', owner: 'acme', repo: 'widget', checkout: home });
  const state = emptyState(1);
  configureLane(state.lanes[0]);
  await saveState(home, project.slug, state);
  return project;
}

test('collectSupervisorSnapshot falls back to Date.now() for non-finite or out-of-range now()', async () => {
  const badClocks = [NaN, Infinity, -Infinity, 1e20, -1e20];
  for (const badNow of badClocks) {
    const home = mkdtempSync(join(tmpdir(), 'ss-snap-now-'));
    try {
      await setupProject(home, (lane) => {
        lane.issue = 10;
        lane.stage = 'implement';
      });
      const before = Date.now();
      const snapshot = await collectSupervisorSnapshot(home, {
        now: () => badNow,
        openForge: async () => makeForge(),
      });
      const after = Date.now();
      assert.equal(snapshot.queueSnapshots.length, 1);
      const parsedAt = Date.parse(snapshot.queueSnapshots[0].snapshot.at);
      assert.equal(Number.isFinite(parsedAt), true, `expected finite timestamp for badNow=${badNow}`);
      assert.ok(parsedAt >= before && parsedAt <= after, `expected fallback timestamp within [${before}, ${after}] for badNow=${badNow}, got ${parsedAt}`);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  }
});

test('collectSupervisorSnapshot trims head SHAs and treats blank/whitespace SHAs as absent', async () => {
  // Blank lane.head falls back to findLanePull and trims returned headSha
  {
    const home = mkdtempSync(join(tmpdir(), 'ss-snap-sha-fallback-'));
    try {
      await setupProject(home, (lane) => {
        lane.issue = 10;
        lane.stage = 'ci-wait';
        lane.pr = 42;
        lane.head = '   ';
      });
      let findPullCalls = 0;
      const checkedShas = [];
      const snapshot = await collectSupervisorSnapshot(home, {
        openForge: async () => makeForge({
          async findPull(branch) {
            findPullCalls += 1;
            return branch === 'ss/10'
              ? { number: 42, branch, headSha: '  pr-sha-123  ', merged: false, body: '' }
              : null;
          },
          async checks(sha) {
            checkedShas.push(sha);
            return [{ name: 'ci', status: 'completed', conclusion: 'success' }];
          },
        }),
      });
      assert.equal(findPullCalls, 1);
      assert.deepEqual(checkedShas, ['pr-sha-123']);
      assert.equal(snapshot.activeLanes[0].ciPhase, 'green');
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  }

  // Blank lane.head and blank PR headSha never call forge.checks
  {
    const home = mkdtempSync(join(tmpdir(), 'ss-snap-sha-blank-'));
    try {
      await setupProject(home, (lane) => {
        lane.issue = 10;
        lane.stage = 'ci-wait';
        lane.pr = 42;
        lane.head = '\t\n ';
      });
      let findPullCalls = 0;
      const checkedShas = [];
      const snapshot = await collectSupervisorSnapshot(home, {
        openForge: async () => makeForge({
          async findPull(branch) {
            findPullCalls += 1;
            return branch === 'ss/10'
              ? { number: 42, branch, headSha: '   ', merged: false, body: '' }
              : null;
          },
          async checks(sha) {
            checkedShas.push(sha);
            return [{ name: 'ci', status: 'completed', conclusion: 'success' }];
          },
        }),
      });
      assert.equal(findPullCalls, 1);
      assert.deepEqual(checkedShas, []);
      assert.equal(snapshot.activeLanes[0].ciPhase, null);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  }

  // Padded non-empty lane.head is trimmed and avoids findLanePull
  {
    const home = mkdtempSync(join(tmpdir(), 'ss-snap-sha-trim-'));
    try {
      await setupProject(home, (lane) => {
        lane.issue = 10;
        lane.stage = 'ci-wait';
        lane.pr = 42;
        lane.head = '  lane-sha-999  ';
      });
      let findPullCalls = 0;
      const checkedShas = [];
      const snapshot = await collectSupervisorSnapshot(home, {
        openForge: async () => makeForge({
          async findPull() {
            findPullCalls += 1;
            return null;
          },
          async checks(sha) {
            checkedShas.push(sha);
            return [{ name: 'ci', status: 'in_progress', conclusion: null }];
          },
        }),
      });
      assert.equal(findPullCalls, 0);
      assert.deepEqual(checkedShas, ['lane-sha-999']);
      assert.equal(snapshot.activeLanes[0].ciPhase, 'pending');
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  }
});

test('evaluateLaneStall falls back on non-finite nowMs', () => {
  const lane = { id: 'lane-1', issue: 10, stage: 'implement', fixRound: 0, pr: null, head: null };
  for (const badNow of [NaN, Infinity, -Infinity]) {
    const before = Date.now();
    const res = evaluateLaneStall(lane, undefined, badNow, DEFAULT_STALL_MS);
    const after = Date.now();
    assert.equal(res.stalled, false);
    assert.equal(res.stalledMs, 0);
    assert.ok(res.next && Number.isFinite(res.next.since));
    assert.ok(res.next.since >= before && res.next.since <= after);
  }
});

test('evaluateLaneStall falls back to DEFAULT_STALL_MS for non-finite or non-positive stallMs', () => {
  const lane = { id: 'lane-1', issue: 10, stage: 'implement', fixRound: 0, pr: null, head: null };
  const signature = '10:implement:0::';
  const nowMs = 1_700_000_000_000;
  for (const badStallMs of [NaN, Infinity, -Infinity, 0, -5_000]) {
    const fresh = evaluateLaneStall(lane, { signature, since: nowMs - 1_000 }, nowMs, badStallMs);
    assert.equal(fresh.stalled, false, `expected not stalled for stallMs=${badStallMs}`);
    assert.equal(fresh.stalledMs, 0);

    const overdue = evaluateLaneStall(
      lane,
      { signature, since: nowMs - DEFAULT_STALL_MS },
      nowMs,
      badStallMs,
    );
    assert.equal(overdue.stalled, true, `expected stalled at DEFAULT_STALL_MS for stallMs=${badStallMs}`);
    assert.equal(overdue.stalledMs, DEFAULT_STALL_MS);
  }
});

test('evaluateLaneStall resets future prev.since to nowMs', () => {
  const lane = { id: 'lane-1', issue: 10, stage: 'implement', fixRound: 0, pr: null, head: null };
  const signature = '10:implement:0::';
  const nowMs = 1_700_000_000_000;
  const futureSince = nowMs + 60_000;

  const res = evaluateLaneStall(lane, { signature, since: futureSince }, nowMs, DEFAULT_STALL_MS);
  assert.equal(res.stalled, false);
  assert.equal(res.stalledMs, 0);
  assert.deepEqual(res.next, { signature, since: nowMs });
});

test('formatActiveLaneNextCheck sanitizes non-finite and non-positive stalledMs', () => {
  const base = {
    slug: 'acme__widget',
    repo: 'acme/widget',
    laneId: 'lane-1',
    issue: 10,
    files: [],
    stage: 'implement',
    pr: 42,
    ciPhase: null,
    stalled: true,
  };
  for (const badMs of [NaN, Infinity, -Infinity, -120_000, 0, undefined]) {
    const text = formatActiveLaneNextCheck({ ...base, stalledMs: badMs });
    assert.equal(text, 'inspect stall (1m) and escalate or unblock');
    assert.equal(text.includes('NaNm'), false);
    assert.equal(text.includes('Infinitym'), false);
  }
  assert.equal(
    formatActiveLaneNextCheck({ ...base, stalledMs: 5 * 60_000 }),
    'inspect stall (5m) and escalate or unblock',
  );
});
