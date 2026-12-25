import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { openInbox } from '../../runtime/inbox.ts';
import { runProjectCycle } from '../../runtime/lanes.ts';
import { defaultProjectConfig, writeProjectConfig } from '../../runtime/project-config.ts';
import { addProject, dataRoot, emptyState, readPendingPin, saveState, saveSupervisorSession, writePendingPin } from '../../runtime/registry.ts';
import {
  MAX_NEW_GO_PER_WAKE,
  collectSupervisorSnapshot,
  DEFAULT_STALL_MS,
  executeSupervisorActions,
  formatQueueStatus,
  parseSupervisorDirectives,
} from '../../runtime/supervisor-control.ts';
import { createSupervisorSessionRunner } from '../../runtime/supervisor-session.ts';
import {
  createDefaultSupervisorSession,
  DEFAULT_CI_POLL_MS,
  DEFAULT_CYCLE_MS,
  DEFAULT_RETRY_BASE_MS,
  DEFAULT_RETRY_MAX_MS,
  formatProjectStatus,
  formatRegistryStatus,
  loadInboundWebhookConfig,
  rollbackPending,
  runRegisteredCycles,
  supervise,
  UPGRADE_RESTART_EXIT,
} from '../../runtime/supervisor.ts';
import { readActiveSha, recordSupervisedStart, writeActiveSha, writePreviousSha } from '../../runtime/upgrade.ts';

test('supervise wakes session with pending inbox and tick events and marks inbox applied', async () => {
  const home = mkdtempSync(join(tmpdir(), 'rt-sup-wake-'));
  try {
    const inbox = openInbox(home);
    inbox.append({ id: 'ev-1', kind: 'issue_ready', body: { issue: 42 } });

    const calls = [];
    const delivered = [];
    const code = await supervise({
      home,
      once: true,
      now: () => 1_700_000_000_000,
      session: {
        async ensureAlive() {
          calls.push('ensureAlive');
        },
        async deliver(events) {
          calls.push('deliver');
          delivered.push(events);
        },
      },
    });

    assert.equal(code, 0);
    assert.deepEqual(calls, ['ensureAlive', 'deliver']);
    assert.equal(delivered.length, 1);
    assert.deepEqual(
      delivered[0].map((e) => ({ id: e.id, kind: e.kind })),
      [
        { id: 'ev-1', kind: 'issue_ready' },
        { id: 'tick:1700000000000', kind: 'tick' },
      ],
    );
    assert.equal(openInbox(home).applied('ev-1'), true);

    // Second wakeup only delivers a new tick, not the already-applied inbox row.
    const secondDelivered = [];
    const secondCode = await supervise({
      home,
      once: true,
      now: () => 1_700_000_300_000,
      session: {
        async ensureAlive() {},
        async deliver(events) {
          secondDelivered.push(events);
        },
      },
    });
    assert.equal(secondCode, 0);
    assert.deepEqual(
      secondDelivered[0].map((e) => e.id),
      ['tick:1700000300000'],
    );
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('supervise leaves inbox pending on delivery error and retries on next wakeup', async () => {
  const home = mkdtempSync(join(tmpdir(), 'rt-sup-retry-'));
  try {
    const inbox = openInbox(home);
    inbox.append({ id: 'ev-retry', kind: 'webhook', body: { delivery: 'd1' } });

    let attempts = 0;
    const errors = [];
    const deliveredBatches = [];
    const sleeps = [];

    const code = await supervise({
      home,
      cycleMs: 1234,
      now: () => 1_700_000_000_000 + attempts * 1000,
      sleep: async (ms) => { sleeps.push(ms); },
      onError: (err) => { errors.push(err instanceof Error ? err.message : String(err)); },
      session: {
        async ensureAlive() {},
        async deliver(events) {
          attempts += 1;
          if (attempts === 1) throw new Error('session disconnected');
          deliveredBatches.push(events);
          return { restart: true };
        },
      },
    });

    assert.equal(code, UPGRADE_RESTART_EXIT);
    assert.equal(attempts, 2);
    assert.deepEqual(errors, ['session disconnected']);
    assert.deepEqual(sleeps, [1234]);
    assert.equal(deliveredBatches.length, 1);
    assert.equal(deliveredBatches[0][0].id, 'ev-retry');
    assert.equal(openInbox(home).applied('ev-retry'), true);

    const logText = readFileSync(join(dataRoot(home), 'logs', 'supervisor.log'), 'utf8');
    assert.match(logText, /session disconnected/);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('supervise installs upgradeSha and exits with UPGRADE_RESTART_EXIT', async () => {
  const home = mkdtempSync(join(tmpdir(), 'rt-sup-upgrade-'));
  try {
    const installed = [];
    const code = await supervise({
      home,
      now: () => 1_700_000_000_000,
      installPin: async (checkout, sha) => {
        installed.push({ checkout, sha });
      },
      session: {
        async ensureAlive() {},
        async deliver() {
          return { upgradeSha: 'deadbeef', upgradeCheckout: '/tmp/repo' };
        },
      },
    });

    assert.equal(code, UPGRADE_RESTART_EXIT);
    assert.deepEqual(installed, [{ checkout: '/tmp/repo', sha: 'deadbeef' }]);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('launchd crash-restart budget triggers rollbackPending before waking supervisor session', async () => {
  const home = mkdtempSync(join(tmpdir(), 'rt-sup-rollback-'));
  try {
    const releases = join(home, 'releases');
    mkdirSync(join(releases, 'newsha', 'bin'), { recursive: true });
    writeFileSync(join(releases, 'newsha', 'bin', 'roundtable.ts'), '#!/usr/bin/env node\n');
    await writePreviousSha(releases, 'oldsha');
    await writeActiveSha(releases, 'newsha');
    await writePendingPin(home, { sha: 'newsha', slug: 'acme__widget', issue: 77 });

    const startsAt = join(home, '.solosteward', 'supervisor-starts');
    for (let i = 0; i < 5; i += 1) await recordSupervisedStart(startsAt);

    let sessionWoken = false;
    const rollbacks = [];
    const createdIssues = [];

    const code = await supervise({
      home,
      env: { ...process.env, SOLOSTEWARD_SUPERVISOR: 'launchd' },
      entryPath: join(releases, 'newsha', 'bin', 'roundtable.ts'),
      releasesRoot: releases,
      once: true,
      upgradeForge: {
        async defaultBranchHead() { return 'oldsha'; },
        async createIssue(input) {
          createdIssues.push(input);
          return { number: 101 };
        },
      },
      onRollback: async (pending) => { rollbacks.push(pending); },
      session: {
        async ensureAlive() { sessionWoken = true; },
        async deliver() { sessionWoken = true; },
      },
    });

    assert.equal(code, UPGRADE_RESTART_EXIT);
    assert.equal(sessionWoken, false);
    assert.equal(rollbacks.length, 1);
    assert.equal(rollbacks[0].issue, 77);
    assert.equal(await readActiveSha(releases), 'oldsha');
    assert.equal(createdIssues.length, 1);
    assert.equal(await readPendingPin(home), null);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('runProjectCycle lives in runtime/lanes.ts as a function for supervisor-directed lane workers', () => {
  assert.equal(typeof runProjectCycle, 'function');
});

test('supervise skips no-op ticks when fingerprint is unchanged, delivers on queue-empty transition and 6h heartbeat', async () => {
  const home = mkdtempSync(join(tmpdir(), 'rt-sup-tickskip-'));
  try {
    const project = await addProject(home, { slug: 'acme__widget', owner: 'acme', repo: 'widget', checkout: home });
    const state = emptyState(1);
    state.lanes[0].issue = 10;
    state.lanes[0].stage = 'implement';
    await saveState(home, project.slug, state);

    const issues = [{ number: 10, title: 'Busy', body: '', labels: ['rt:wip'], state: 'open' }];
    const forge = {
      async listIssues() { return issues; },
      async addLabels() {},
      async removeLabels() {},
      async comment() {},
      async listComments() { return []; },
      async findPull() { return null; },
      async defaultBranch() { return 'main'; },
      async defaultHead() { return 'abc'; },
      async checks() { return []; },
      async failedLog() { return ''; },
      async merge() {},
      async openPull() { return { number: 1 }; },
      async createIssue(input) {
      const next = issues.reduce((max, item) => Math.max(max, item.number), 98) + 1;
      issues.push({
        number: next,
        title: input.title,
        body: input.body,
        labels: [...input.labels],
        state: 'open',
      });
      return { number: next };
    },
      async diff() { return ''; },
    };

    const t0 = 1_700_000_000_000;
    const SIX_HOURS = 6 * 60 * 60 * 1000;
    const times = [
      t0,                       // 1. initial tick (lane busy) -> DELIVER
      t0 + 300_000,             // 2. unchanged, lane still busy -> SKIP
      t0 + 600_000,             // 3. lane became idle & queue empty -> DELIVER (transition)
      t0 + 900_000,             // 4. unchanged, queue still empty -> SKIP
      t0 + 600_000 + SIX_HOURS, // 5. 6h heartbeat due -> DELIVER
      t0 + 900_000 + SIX_HOURS, // 6. unchanged, < 6h since heartbeat -> SKIP
      t0 + 1_200_000 + SIX_HOURS, // 7. pending inbox event -> DELIVER and exit
    ];
    let idx = 0;
    const deliveredAt = [];
    const inbox = openInbox(home);

    const code = await supervise({
      home,
      inbox,
      openForge: async () => forge,
      now: () => times[Math.min(idx, times.length - 1)],
      sleep: async () => {
        idx += 1;
        if (idx === 2) {
          // Transition to idle + empty queue
          state.lanes[0].issue = null;
          state.lanes[0].stage = null;
          await saveState(home, project.slug, state);
          issues.length = 0;
        } else if (idx === 6) {
          inbox.append({ id: 'ev-wake', kind: 'webhook', body: { ok: true } });
        }
      },
      session: {
        async ensureAlive() {},
        async deliver(events) {
          deliveredAt.push(events.map((e) => e.id));
          if (events.some((e) => e.id === 'ev-wake')) return { restart: true };
        },
      },
    });

    assert.equal(code, UPGRADE_RESTART_EXIT);
    assert.deepEqual(deliveredAt, [
      [`tick:${t0}`],
      [`tick:${t0 + 600_000}`],
      [`tick:${t0 + 600_000 + SIX_HOURS}`],
      ['ev-wake', `tick:${t0 + 1_200_000 + SIX_HOURS}`],
    ]);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('collectSupervisorSnapshot fingerprint changes when a lane PR CI phase changes between pending, green, and red', async () => {
  const home = mkdtempSync(join(tmpdir(), 'rt-sup-ciphase-'));
  try {
    const config = defaultProjectConfig();
    config.requiredChecks = ['ci'];
    await writeProjectConfig(home, config);

    const project = await addProject(home, { slug: 'acme__widget', owner: 'acme', repo: 'widget', checkout: home });
    const state = emptyState(1);
    state.lanes[0].issue = 10;
    state.lanes[0].stage = 'ci-wait';
    state.lanes[0].pr = 42;
    state.lanes[0].head = 'sha-pr-42';
    await saveState(home, project.slug, state);

    let currentChecks = [{ name: 'ci', status: 'in_progress', conclusion: null }];
    const forge = {
      async listIssues() { return [{ number: 10, title: 'PR active', body: '', labels: ['rt:wip'], state: 'open' }]; },
      async addLabels() {},
      async removeLabels() {},
      async comment() {},
      async listComments() { return []; },
      async findPull(branch) {
        return branch === 'rt/10'
          ? { number: 42, branch, headSha: 'sha-pr-42', merged: false, body: '' }
          : null;
      },
      async defaultBranch() { return 'main'; },
      async defaultHead() { return 'abc'; },
      async checks() { return currentChecks; },
      async failedLog() { return ''; },
      async merge() {},
      async openPull() { return { number: 42 }; },
      async createIssue(input) {
      const next = issues.reduce((max, item) => Math.max(max, item.number), 98) + 1;
      issues.push({
        number: next,
        title: input.title,
        body: input.body,
        labels: [...input.labels],
        state: 'open',
      });
      return { number: next };
    },
      async diff() { return ''; },
    };

    const snapPending1 = await collectSupervisorSnapshot(home, { openForge: async () => forge });
    const snapPending2 = await collectSupervisorSnapshot(home, { openForge: async () => forge });
    assert.equal(snapPending1.fingerprint, snapPending2.fingerprint);

    currentChecks = [{ name: 'ci', status: 'completed', conclusion: 'success' }];
    const snapGreen = await collectSupervisorSnapshot(home, { openForge: async () => forge });
    assert.notEqual(snapGreen.fingerprint, snapPending1.fingerprint);

    currentChecks = [{ name: 'ci', status: 'completed', conclusion: 'failure' }];
    const snapRed = await collectSupervisorSnapshot(home, { openForge: async () => forge });
    assert.notEqual(snapRed.fingerprint, snapPending1.fingerprint);
    assert.notEqual(snapRed.fingerprint, snapGreen.fingerprint);

    // Falls back to forge.findPull when lane.head is null.
    state.lanes[0].head = null;
    await saveState(home, project.slug, state);
    const snapFallbackRed = await collectSupervisorSnapshot(home, { openForge: async () => forge });
    assert.equal(snapFallbackRed.fingerprint, snapRed.fingerprint);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('supervise wakes when a lane PR CI phase transitions to green or red', async () => {
  const home = mkdtempSync(join(tmpdir(), 'rt-sup-ciwake-'));
  try {
    const config = defaultProjectConfig();
    config.requiredChecks = ['ci'];
    await writeProjectConfig(home, config);

    const project = await addProject(home, { slug: 'acme__widget', owner: 'acme', repo: 'widget', checkout: home });
    const state = emptyState(1);
    state.lanes[0].issue = 10;
    state.lanes[0].stage = 'ci-wait';
    state.lanes[0].pr = 42;
    state.lanes[0].head = 'sha-pr-42';
    await saveState(home, project.slug, state);

    let currentChecks = [{ name: 'ci', status: 'in_progress', conclusion: null }];
    const forge = {
      async listIssues() { return [{ number: 10, title: 'PR active', body: '', labels: ['rt:wip'], state: 'open' }]; },
      async addLabels() {},
      async removeLabels() {},
      async comment() {},
      async listComments() { return []; },
      async findPull() { return null; },
      async defaultBranch() { return 'main'; },
      async defaultHead() { return 'abc'; },
      async checks() { return currentChecks; },
      async failedLog() { return ''; },
      async merge() {},
      async openPull() { return { number: 42 }; },
      async createIssue(input) {
      const next = issues.reduce((max, item) => Math.max(max, item.number), 98) + 1;
      issues.push({
        number: next,
        title: input.title,
        body: input.body,
        labels: [...input.labels],
        state: 'open',
      });
      return { number: next };
    },
      async diff() { return ''; },
    };

    const t0 = 1_700_000_000_000;
    const times = [
      t0,             // 1. initial tick (pending) -> DELIVER
      t0 + 300_000,   // 2. still pending -> SKIP
      t0 + 600_000,   // 3. CI -> green -> DELIVER
      t0 + 900_000,   // 4. still green -> SKIP
      t0 + 1_200_000, // 5. CI -> red -> DELIVER and exit
    ];
    let idx = 0;
    const deliveredAt = [];

    const code = await supervise({
      home,
      inbox: openInbox(home),
      openForge: async () => forge,
      now: () => times[Math.min(idx, times.length - 1)],
      sleep: async () => {
        idx += 1;
        if (idx === 2) {
          currentChecks = [{ name: 'ci', status: 'completed', conclusion: 'success' }];
        } else if (idx === 4) {
          currentChecks = [{ name: 'ci', status: 'completed', conclusion: 'failure' }];
        }
      },
      session: {
        async ensureAlive() {},
        async deliver(events) {
          deliveredAt.push(events.map((e) => e.id));
          if (idx === 4) return { restart: true };
        },
      },
    });

    assert.equal(code, UPGRADE_RESTART_EXIT);
    assert.deepEqual(deliveredAt, [
      [`tick:${t0}`],
      [`tick:${t0 + 600_000}`],
      [`tick:${t0 + 1_200_000}`],
    ]);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

function mockForge(issues, commentsByIssue = {}) {
  return {
    async listIssues() { return issues; },
    async addLabels(number, labels) {
      const row = issues.find((item) => item.number === number);
      if (row) row.labels = [...new Set([...row.labels, ...labels])];
    },
    async removeLabels(number, labels) {
      const row = issues.find((item) => item.number === number);
      if (row) row.labels = row.labels.filter((label) => !labels.includes(label));
    },
    async comment(number, body) {
      commentsByIssue[number] ??= [];
      commentsByIssue[number].push({ body, createdAt: new Date().toISOString() });
    },
    async listComments(number) { return commentsByIssue[number] ?? []; },
    async closeIssue(number) {
      const row = issues.find((item) => item.number === number);
      if (row) row.state = 'closed';
    },
    async findPull() { return null; },
    async defaultBranch() { return 'main'; },
    async defaultHead() { return 'abc'; },
    async checks() { return []; },
    async failedLog() { return ''; },
    async merge() {},
    async openPull() { return { number: 1 }; },
    async createIssue(input) {
      const next = issues.reduce((max, item) => Math.max(max, item.number), 98) + 1;
      issues.push({
        number: next,
        title: input.title,
        body: input.body,
        labels: [...input.labels],
        state: 'open',
      });
      return { number: next };
    },
    async diff() { return ''; },
  };
}

test('promote skips candidates with open dependencies and promotes once closed', async () => {
  const home = mkdtempSync(join(tmpdir(), 'rt-sup-deps-'));
  try {
    await addProject(home, { slug: 'acme__widget', owner: 'acme', repo: 'widget', checkout: home });
    const issues = [
      { number: 10, title: 'Prereq', body: '', labels: [], state: 'open' },
      { number: 11, title: 'Blocked by #10', body: '## Goal\nDo B\n\n## Dependencies\nDepends on #10', labels: [], state: 'open' },
      { number: 12, title: 'List dep #10', body: '## Dependencies\n- #10\n- #99', labels: [], state: 'open' },
    ];
    const forge = mockForge(issues);

    const first = await executeSupervisorActions(
      [{ type: 'promote', issue: 11 }, { type: 'promote', issue: 12 }],
      { home, openForge: async () => forge },
    );
    assert.equal(issues.find((i) => i.number === 11).labels.includes('ss:go'), false);
    assert.equal(issues.find((i) => i.number === 12).labels.includes('ss:go'), false);
    assert.equal(first.skippedPromotes?.length, 2);
    assert.match(first.skippedPromotes[0].reason, /#11.*open dependency #10/i);
    assert.match(first.skippedPromotes[1].reason, /#12.*open dependency #10/i);

    const logText = readFileSync(join(dataRoot(home), 'logs', 'supervisor.log'), 'utf8');
    assert.match(logText, /promote #11 skipped: open dependency #10/);
    assert.match(logText, /promote #12 skipped: open dependency #10/);

    // Close #10 (#99 is not open either): now #11 and #12 can be promoted.
    issues[0].state = 'closed';
    const second = await executeSupervisorActions(
      [{ type: 'promote', issue: 11 }, { type: 'promote', issue: 12 }],
      { home, openForge: async () => forge },
    );
    assert.equal(issues.find((i) => i.number === 11).labels.includes('ss:go'), true);
    assert.equal(issues.find((i) => i.number === 12).labels.includes('ss:go'), true);
    assert.equal(second.skippedPromotes, undefined);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('promote skips candidates with unpassed operator-run or exam prerequisites and promotes once passed', async () => {
  const home = mkdtempSync(join(tmpdir(), 'rt-sup-exam-'));
  try {
    await addProject(home, { slug: 'acme__widget', owner: 'acme', repo: 'widget', checkout: home });
    const issues = [
      { number: 20, title: 'Needs exam', body: '## Dependencies\n- 72-hour exam', labels: [], state: 'open' },
      { number: 21, title: 'Needs operator-run', body: 'Depends on: operator-run smoke test', labels: [], state: 'open' },
      { number: 22, title: 'Inline checked', body: '## Dependencies\n- [x] operator-run smoke test', labels: [], state: 'open' },
    ];
    const commentsByIssue = {
      20: [{ body: '72-hour exam not passed yet', createdAt: '2026-12-01T00:00:00Z' }],
    };
    const forge = mockForge(issues, commentsByIssue);

    const first = await executeSupervisorActions(
      [{ type: 'promote', issue: 20 }, { type: 'promote', issue: 21 }, { type: 'promote', issue: 22 }],
      { home, openForge: async () => forge },
    );
    assert.equal(issues.find((i) => i.number === 20).labels.includes('ss:go'), false);
    assert.equal(issues.find((i) => i.number === 21).labels.includes('ss:go'), false);
    assert.equal(issues.find((i) => i.number === 22).labels.includes('ss:go'), true);
    assert.equal(first.skippedPromotes?.length, 2);
    assert.match(first.skippedPromotes[0].reason, /unpassed operator-run\/exam prerequisite/i);
    assert.match(first.skippedPromotes[1].reason, /unpassed operator-run\/exam prerequisite/i);

    const logText = readFileSync(join(dataRoot(home), 'logs', 'supervisor.log'), 'utf8');
    assert.match(logText, /promote #20 skipped: unpassed operator-run\/exam prerequisite/);
    assert.match(logText, /promote #21 skipped: unpassed operator-run\/exam prerequisite/);

    // Record passes in comments for #20 and #21; both now promote.
    commentsByIssue[20].push({ body: '72-hour exam passed', createdAt: '2026-12-02T00:00:00Z' });
    commentsByIssue[21] = [{ body: 'operator-run: pass', createdAt: '2026-12-02T00:00:00Z' }];
    await executeSupervisorActions(
      [{ type: 'promote', issue: 20 }, { type: 'promote', issue: 21 }],
      { home, openForge: async () => forge },
    );
    assert.equal(issues.find((i) => i.number === 20).labels.includes('ss:go'), true);
    assert.equal(issues.find((i) => i.number === 21).labels.includes('ss:go'), true);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('supervisor candidate list includes Dependencies section and supervise logs promote skip reason', async () => {
  const home = mkdtempSync(join(tmpdir(), 'rt-sup-wrap-deps-'));
  try {
    await addProject(home, { slug: 'acme__widget', owner: 'acme', repo: 'widget', checkout: home });
    const issues = [
      { number: 30, title: 'Open prereq', body: '', labels: [], state: 'open' },
      {
        number: 31,
        title: 'Gated feature',
        body: '## Goal\nShip it\n\n## Dependencies\nDepends on #30\n72h exam\n\n## Size estimate\nChanged lines: 10',
        labels: ['enhancement'],
        state: 'open',
      },
    ];
    const forge = mockForge(issues);

    const snapshot = await collectSupervisorSnapshot(home, { openForge: async () => forge });
    const queueStatus = formatQueueStatus(snapshot);
    assert.ok(queueStatus);
    assert.match(queueStatus, /#31 \[enhancement\] Gated feature/);
    assert.match(queueStatus, /Dependencies: Depends on #30 72h exam/);

    const prompts = [];
    const adapter = {
      name: 'fake',
      async runSession(opts) {
        prompts.push(opts.prompt);
        return {
          ok: true,
          text: '```roundtable-directives\n{"actions":[{"type":"promote","issue":31}]}\n```',
          sessionId: 'sess-1',
        };
      },
    };

    const code = await supervise({
      home,
      once: true,
      openForge: async () => forge,
      supervisorBinding: { adapter, model: 'fake', worktree: home },
    });
    assert.equal(code, 0);
    assert.equal(prompts.length, 1);
    assert.match(prompts[0], /Dependencies: Depends on #30 72h exam/);
    assert.equal(issues.find((i) => i.number === 31).labels.includes('rt:go'), false);
    const logText = readFileSync(join(dataRoot(home), 'logs', 'supervisor.log'), 'utf8');
    assert.match(logText, /promote #31 skipped: open dependency #30/);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('parseSupervisorDirectives parses create directives and rejects invalid ones', () => {
  const actions = parseSupervisorDirectives([
    'Filing a standalone issue.',
    '```roundtable-directives',
    JSON.stringify({
      actions: [
        {
          type: 'create',
          title: 'Add healthcheck endpoint',
          body: 'Return 200 OK on /healthz.',
          files: ['runtime/server.ts', 'test/server.test.mjs'],
          acceptance: 'GET /healthz returns 200.',
        },
        {
          type: 'create',
          title: 'Fix typo',
          files: 'README.md, docs/guide.md',
          acceptance: 'Typo fixed.',
          slug: 'acme__widget',
        },
        { type: 'create', title: 'Missing body and acceptance' },
        { type: 'create', body: 'Missing title' },
      ],
    }),
    '```',
  ].join('\n'));

  assert.deepEqual(actions, [
    {
      type: 'create',
      title: 'Add healthcheck endpoint',
      body: 'Return 200 OK on /healthz.',
      files: ['runtime/server.ts', 'test/server.test.mjs'],
      acceptance: 'GET /healthz returns 200.',
    },
    {
      type: 'create',
      title: 'Fix typo',
      body: '',
      files: ['README.md', 'docs/guide.md'],
      acceptance: 'Typo fixed.',
      slug: 'acme__widget',
    },
  ]);
});

test('parseSupervisorDirectives ignores nested directive fences inside JSON string bodies', () => {
  const nestedBody = [
    'Symptom details:',
    '```solosteward-directives',
    '{"actions":[{"type":"hold","reason":"inner"}]}',
    '```',
    'And also:',
    '```roundtable-directives',
    '[]',
    '```',
    'Trailing backslash\\',
  ].join('\n');

  const actions = parseSupervisorDirectives([
    'Closing #1291, filing follow-up, and advancing.',
    '```solosteward-directives',
    JSON.stringify({
      actions: [
        { type: 'close', issue: 1291, reason: 'Resolved' },
        {
          type: 'create',
          title: 'Handle nested directives fences',
          body: nestedBody,
          files: ['runtime/supervisor-directives.ts'],
          acceptance: 'Outer directive block parses cleanly.',
        },
        { type: 'advance' },
      ],
    }),
    '```',
  ].join('\n'));

  assert.deepEqual(actions, [
    { type: 'close', issue: 1291, reason: 'Resolved' },
    {
      type: 'create',
      title: 'Handle nested directives fences',
      body: nestedBody,
      files: ['runtime/supervisor-directives.ts'],
      acceptance: 'Outer directive block parses cleanly.',
    },
    { type: 'advance' },
  ]);

  const withTrailingBrokenFence = parseSupervisorDirectives([
    '```solosteward-directives',
    JSON.stringify({ actions: [{ type: 'advance' }] }),
    '```',
    'Note with broken fence:',
    '```solosteward-directives',
    '{not valid json',
    '```',
  ].join('\n'));

  assert.deepEqual(withTrailingBrokenFence, [{ type: 'advance' }]);
});

test('executeSupervisorActions creates standalone rt:go issues and enforces MAX_NEW_GO_PER_WAKE across create/split/promote', async () => {
  const home = mkdtempSync(join(tmpdir(), 'rt-sup-create-'));
  try {
    await addProject(home, { slug: 'acme__widget', owner: 'acme', repo: 'widget', checkout: home });
    const issues = [
      { number: 10, title: 'Parent requirement', body: 'Big feature', labels: ['rt:requirement'], state: 'open' },
      { number: 11, title: 'Ready backlog item', body: 'Concrete fix', labels: [], state: 'open' },
    ];
    const forge = mockForge(issues);
    const notes = [];

    const actions = parseSupervisorDirectives([
      '```roundtable-directives',
      JSON.stringify({
        actions: [
          {
            type: 'create',
            title: 'Standalone bugfix',
            body: 'Handle null input safely.',
            files: ['runtime/a.ts'],
            acceptance: 'Null input does not throw.',
          },
          {
            type: 'split',
            issue: 10,
            children: [
              { title: 'Child 1', body: 'Part 1', files: ['runtime/b.ts'], acceptance: 'Part 1 works.' },
              { title: 'Child 2', body: 'Part 2', files: ['runtime/c.ts'], acceptance: 'Part 2 works.' },
              { title: 'Child 3', body: 'Part 3', files: ['runtime/d.ts'], acceptance: 'Part 3 works.' },
            ],
          },
          {
            type: 'create',
            title: 'Should be capped out',
            body: 'Fourth new rt:go in same wake.',
            files: ['runtime/e.ts'],
            acceptance: 'Should not be created.',
          },
          {
            type: 'promote',
            issue: 11,
          },
        ],
      }),
      '```',
    ].join('\n'));

    await executeSupervisorActions(actions, {
      home,
      openForge: async () => forge,
      onNote: (line) => { notes.push(line); },
    });

    assert.equal(MAX_NEW_GO_PER_WAKE, 3);
    const created = issues.filter((i) => i.number >= 99);
    assert.equal(created.length, 3);

    const standalone = created[0];
    assert.equal(standalone.title, 'Standalone bugfix');
    assert.deepEqual(standalone.labels, ['ss:go']);
    assert.doesNotMatch(standalone.body, /^Parent:/m);
    assert.match(standalone.body, /^Files: runtime\/a\.ts$/m);
    assert.match(standalone.body, /^Acceptance: Null input does not throw\.$/m);
    assert.match(standalone.body, /Handle null input safely\./);

    assert.equal(created[1].title, 'Child 1');
    assert.equal(created[2].title, 'Child 2');
    assert.equal(issues.find((i) => i.number === 11).labels.includes('ss:go'), false);
    assert.equal(notes.length, 4);
    assert.match(notes[0], /created #99: Standalone bugfix/);
    assert.match(notes[1], /split #10 skipped 1 child issue: maxNewGo cap reached/);
    assert.match(notes[2], /create skipped: maxNewGo cap reached/);
    assert.match(notes[3], /promote #11 skipped: maxNewGo cap reached/);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('collectSupervisorSnapshot flags stalled non-idle lanes past threshold, changes fingerprint, and resets on stage progress', async () => {
  const home = mkdtempSync(join(tmpdir(), 'rt-sup-stall-snap-'));
  try {
    const project = await addProject(home, { slug: 'acme__widget', owner: 'acme', repo: 'widget', checkout: home });
    const state = emptyState(2);
    state.lanes[0].issue = 10;
    state.lanes[0].title = 'Long implement';
    state.lanes[0].stage = 'implement';
    // Lane 2 remains idle and must never be flagged as stalled.
    await saveState(home, project.slug, state);

    const issues = [{ number: 10, title: 'Long implement', body: '', labels: ['rt:wip'], state: 'open' }];
    const forge = mockForge(issues);
    const t0 = 1_700_000_000_000;

    // Initial snapshot: not stalled.
    const snap0 = await collectSupervisorSnapshot(home, { openForge: async () => forge, now: () => t0 });
    assert.equal(snap0.stalledLanes.length, 0);

    // 29m later (< default 30m): still not stalled, fingerprint unchanged.
    const snap29m = await collectSupervisorSnapshot(home, {
      openForge: async () => forge,
      now: () => t0 + DEFAULT_STALL_MS - 60_000,
    });
    assert.equal(snap29m.stalledLanes.length, 0);
    assert.equal(snap29m.fingerprint, snap0.fingerprint);

    // 30m later (>= default 30m): flagged as stalled, fingerprint changes.
    const snap30m = await collectSupervisorSnapshot(home, {
      openForge: async () => forge,
      now: () => t0 + DEFAULT_STALL_MS,
    });
    assert.equal(snap30m.stalledLanes.length, 1);
    assert.deepEqual(snap30m.stalledLanes[0], {
      slug: project.slug,
      repo: 'acme/widget',
      laneId: '1',
      issue: 10,
      stage: 'implement',
      stalledMs: DEFAULT_STALL_MS,
    });
    assert.notEqual(snap30m.fingerprint, snap0.fingerprint);

    const statusText = await formatRegistryStatus(home, { now: () => t0 + DEFAULT_STALL_MS });
    assert.match(statusText, /lane 1\s+#10\s+Long implement\s+implement.*stalled \(30m\)/);
    assert.doesNotMatch(statusText, /lane 2\s+idle.*stalled/);

    // Configurable stallMs: 45m threshold clears the 30m stall.
    const snapCustom = await collectSupervisorSnapshot(home, {
      openForge: async () => forge,
      now: () => t0 + DEFAULT_STALL_MS,
      stallMs: 45 * 60_000,
    });
    assert.equal(snapCustom.stalledLanes.length, 0);
    assert.equal(snapCustom.fingerprint, snap0.fingerprint);

    // Stage progression resets the stall timer.
    state.lanes[0].stage = 'pr';
    await saveState(home, project.slug, state);
    const snapProgressed = await collectSupervisorSnapshot(home, {
      openForge: async () => forge,
      now: () => t0 + DEFAULT_STALL_MS + 60_000,
    });
    assert.equal(snapProgressed.stalledLanes.length, 0);
    assert.notEqual(snapProgressed.fingerprint, snap30m.fingerprint);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('supervise wakes on lane stall detection before 6h heartbeat and includes stalled status in prompt', async () => {
  const home = mkdtempSync(join(tmpdir(), 'rt-sup-stall-wake-'));
  try {
    const project = await addProject(home, { slug: 'acme__widget', owner: 'acme', repo: 'widget', checkout: home });
    const state = emptyState(1);
    state.lanes[0].issue = 15;
    state.lanes[0].title = 'Stuck PR';
    state.lanes[0].stage = 'review';
    await saveState(home, project.slug, state);

    const forge = mockForge([{ number: 15, title: 'Stuck PR', body: '', labels: ['rt:wip'], state: 'open' }]);
    const t0 = 1_700_000_000_000;
    const stallMs = 10 * 60_000;
    const times = [
      t0,              // 1. initial tick -> DELIVER
      t0 + 5 * 60_000, // 2. < 10m stall threshold -> SKIP
      t0 + 10 * 60_000,// 3. >= 10m stall threshold -> DELIVER (stall wake)
      t0 + 15 * 60_000,// 4. still stalled, fingerprint unchanged -> SKIP
      t0 + 20 * 60_000,// 5. stage progressed -> DELIVER and exit
    ];
    let idx = 0;
    const prompts = [];
    const adapter = {
      name: 'fake',
      async runSession(opts) {
        prompts.push({ at: times[Math.min(idx, times.length - 1)], prompt: opts.prompt });
        return {
          ok: true,
          text: idx >= 4
            ? '```roundtable-directives\n{"actions":[{"type":"restart"}]}\n```'
            : '```roundtable-directives\n{"actions":[{"type":"hold"}]}\n```',
          sessionId: 'sess-stall',
        };
      },
    };

    const code = await supervise({
      home,
      inbox: openInbox(home),
      openForge: async () => forge,
      stallMs,
      now: () => times[Math.min(idx, times.length - 1)],
      sleep: async () => {
        idx += 1;
        if (idx === 4) {
          state.lanes[0].stage = 'merge';
          await saveState(home, project.slug, state);
        }
      },
      supervisorBinding: { adapter, model: 'fake', worktree: home },
    });

    assert.equal(code, UPGRADE_RESTART_EXIT);
    assert.deepEqual(
      prompts.map((p) => p.at),
      [t0, t0 + 10 * 60_000, t0 + 20 * 60_000],
    );
    assert.doesNotMatch(prompts[0].prompt, /stalled \(/);
    assert.match(prompts[1].prompt, /lane 1\s+#15\s+Stuck PR\s+review.*stalled \(10m\)/);
    assert.doesNotMatch(prompts[2].prompt, /stalled \(/);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('close directive parses and closes open non-active issues with a reason comment', async () => {
  const parsed = parseSupervisorDirectives([
    'Closing superseded and invalid entries:',
    '```roundtable-directives',
    JSON.stringify({
      actions: [
        { type: 'close', issue: 40, reason: 'Superseded by #41' },
        { type: 'close', issue: 42, reason: 'Already landed', slug: 'acme__widget' },
        { type: 'close', issue: 0, reason: 'bad issue' },
        { type: 'close', issue: 43, reason: '   ' },
      ],
    }),
    '```',
  ].join('\n'));
  assert.deepEqual(parsed, [
    { type: 'close', issue: 40, reason: 'Superseded by #41' },
    { type: 'close', issue: 42, reason: 'Already landed', slug: 'acme__widget' },
  ]);

  const home = mkdtempSync(join(tmpdir(), 'rt-sup-close-'));
  try {
    const project = await addProject(home, { slug: 'acme__widget', owner: 'acme', repo: 'widget', checkout: home });
    const config = defaultProjectConfig();
    const state = emptyState(config.lanes);
    state.lanes[0].issue = 44;
    state.lanes[0].stage = 'implement';
    await saveState(home, project.slug, state);

    const issues = [
      { number: 40, title: 'Superseded', body: '', labels: [], state: 'open' },
      { number: 41, title: 'Already closed', body: '', labels: [], state: 'closed' },
      { number: 44, title: 'Active in lane', body: '', labels: ['rt:wip'], state: 'open' },
    ];
    const commentsByIssue = {};
    const forge = mockForge(issues, commentsByIssue);
    const notes = [];

    const result = await executeSupervisorActions(
      [
        { type: 'close', issue: 40, reason: 'Superseded by #45' },
        { type: 'close', issue: 41, reason: 'Should be a no-op' },
        { type: 'close', issue: 44, reason: 'Should be refused' },
      ],
      { home, openForge: async () => forge, onNote: (line) => { notes.push(line); } },
    );

    assert.equal(issues.find((i) => i.number === 40).state, 'closed');
    assert.deepEqual(commentsByIssue[40]?.map((c) => c.body), ['Superseded by #45']);

    assert.equal(issues.find((i) => i.number === 41).state, 'closed');
    assert.equal(commentsByIssue[41], undefined);

    assert.equal(issues.find((i) => i.number === 44).state, 'open');
    assert.equal(commentsByIssue[44], undefined);
    assert.equal(result.skippedCloses?.length, 1);
    assert.match(result.skippedCloses[0].reason, /close #44 refused: active lane holds issue/i);
    assert.equal(notes.length, 1);
    assert.match(notes[0], /close #44 refused: active lane holds issue/i);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('loadInboundWebhookConfig prefers SOLOSTEWARD_INBOX_* env vars with ROUNDTABLE_INBOX_* fallback', async () => {
  const home = mkdtempSync(join(tmpdir(), 'rt-sup-inbox-env-'));
  try {
    assert.deepEqual(
      await loadInboundWebhookConfig(home, {
        SOLOSTEWARD_INBOX_PORT: '9100',
        SOLOSTEWARD_INBOX_HOST: '0.0.0.0',
        SOLOSTEWARD_INBOX_SECRET: 'solo-secret',
      }),
      { host: '0.0.0.0', port: 9100, ['secret']: 'solo-secret' },
    );

    assert.deepEqual(
      await loadInboundWebhookConfig(home, {
        SOLOSTEWARD_INBOX_PORT: '9200',
        SOLOSTEWARD_INBOX_HOST: '127.0.0.2',
        SOLOSTEWARD_INBOX_SECRET: 'new-secret',
        ROUNDTABLE_INBOX_PORT: '8200',
        ROUNDTABLE_INBOX_HOST: '127.0.0.3',
        ROUNDTABLE_INBOX_SECRET: 'old-secret',
      }),
      { host: '127.0.0.2', port: 9200, ['secret']: 'new-secret' },
    );

    assert.deepEqual(
      await loadInboundWebhookConfig(home, {
        SOLOSTEWARD_INBOX_PORT: '',
        SOLOSTEWARD_INBOX_HOST: '   ',
        SOLOSTEWARD_INBOX_SECRET: '',
        ROUNDTABLE_INBOX_PORT: '8300',
        ROUNDTABLE_INBOX_HOST: '127.0.0.4',
        ROUNDTABLE_INBOX_SECRET: 'legacy-secret',
      }),
      { host: '127.0.0.4', port: 8300, ['secret']: 'legacy-secret' },
    );
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('supervise prefers SOLOSTEWARD_SUPERVISOR over ROUNDTABLE_SUPERVISOR', async () => {
  const home = mkdtempSync(join(tmpdir(), 'rt-sup-env-supervisor-'));
  try {
    const releases = join(home, 'releases');
    mkdirSync(join(releases, 'newsha', 'bin'), { recursive: true });
    writeFileSync(join(releases, 'newsha', 'bin', 'roundtable.ts'), '#!/usr/bin/env node\n');
    await writePreviousSha(releases, 'oldsha');
    await writeActiveSha(releases, 'newsha');
    await writePendingPin(home, { sha: 'newsha', slug: 'acme__widget', issue: 77 });

    const startsAt = join(dataRoot(home), 'supervisor-starts');
    for (let i = 0; i < 5; i += 1) await recordSupervisedStart(startsAt);

    let sessionWoken = false;
    const rollbacks = [];
    const code = await supervise({
      home,
      env: { ...process.env, SOLOSTEWARD_SUPERVISOR: 'launchd' },
      entryPath: join(releases, 'newsha', 'bin', 'roundtable.ts'),
      releasesRoot: releases,
      once: true,
      upgradeForge: {
        async defaultBranchHead() { return 'oldsha'; },
        async createIssue() { return { number: 101 }; },
      },
      onRollback: async (pending) => { rollbacks.push(pending); },
      session: {
        async ensureAlive() { sessionWoken = true; },
        async deliver() { sessionWoken = true; },
      },
    });
    assert.equal(code, UPGRADE_RESTART_EXIT);
    assert.equal(sessionWoken, false);
    assert.equal(rollbacks.length, 1);

    // SOLOSTEWARD_SUPERVISOR=systemd overrides legacy ROUNDTABLE_SUPERVISOR=launchd.
    let overriddenWoken = false;
    const overriddenCode = await supervise({
      home,
      env: {
        ...process.env,
        SOLOSTEWARD_SUPERVISOR: 'systemd',
        ROUNDTABLE_SUPERVISOR: 'launchd',
      },
      once: true,
      session: {
        async ensureAlive() {},
        async deliver() { overriddenWoken = true; },
      },
    });
    assert.equal(overriddenCode, 0);
    assert.equal(overriddenWoken, true);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('supervisor-session prefers SOLOSTEWARD_SUPERVISOR_CONTEXT_THRESHOLD with ROUNDTABLE_* fallback', async () => {
  const home = mkdtempSync(join(tmpdir(), 'rt-sup-session-env-'));
  try {
    await saveSupervisorSession(home, {
      sessionId: 'sess-1',
      lastTurnAt: '2026-01-01T00:00:00.000Z',
      status: 'idle',
      createdAt: '2026-01-01T00:00:00.000Z',
      turnCount: 1,
      harness: 'stub',
      model: 'stub-model',
      lastError: null,
      contextTokens: 1500,
    });

    const baseOpts = {
      home,
      adapter: { name: 'stub' },
      worktree: home,
      model: 'stub-model',
    };

    const soloLower = createSupervisorSessionRunner({
      ...baseOpts,
      env: {
        SOLOSTEWARD_SUPERVISOR_CONTEXT_THRESHOLD: '1000',
        ROUNDTABLE_SUPERVISOR_CONTEXT_THRESHOLD: '2000',
      },
    });
    assert.equal(await soloLower.willStartFreshSession(), true);

    const soloHigher = createSupervisorSessionRunner({
      ...baseOpts,
      env: {
        SOLOSTEWARD_SUPERVISOR_CONTEXT_THRESHOLD: '2000',
        ROUNDTABLE_SUPERVISOR_CONTEXT_THRESHOLD: '1000',
      },
    });
    assert.equal(await soloHigher.willStartFreshSession(), false);

    const legacyFallback = createSupervisorSessionRunner({
      ...baseOpts,
      env: {
        ROUNDTABLE_SUPERVISOR_CONTEXT_THRESHOLD: '1000',
      },
    });
    assert.equal(await legacyFallback.willStartFreshSession(), true);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('supervise clears pending-pin.json after a healthy tick but preserves it on error, restart, or upgrade', async () => {
  // 1. Healthy tick clears pending-pin.json.
  {
    const home = mkdtempSync(join(tmpdir(), 'rt-sup-clearpin-ok-'));
    try {
      await writePendingPin(home, { sha: 'abc123', slug: 'acme__widget', issue: 55 });
      assert.notEqual(await readPendingPin(home), null);

      const code = await supervise({
        home,
        once: true,
        now: () => 1_700_000_000_000,
        session: {
          async ensureAlive() {},
          async deliver() {},
        },
      });

      assert.equal(code, 0);
      assert.equal(await readPendingPin(home), null);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  }

  // 2. Supervisor error preserves pending-pin.json; subsequent healthy tick clears it.
  {
    const home = mkdtempSync(join(tmpdir(), 'rt-sup-clearpin-err-'));
    try {
      await writePendingPin(home, { sha: 'abc123', slug: 'acme__widget', issue: 56 });
      const inbox = openInbox(home);
      let attempts = 0;

      const errCode = await supervise({
        home,
        inbox,
        once: true,
        now: () => 1_700_000_000_000,
        onError: () => {},
        session: {
          async ensureAlive() {},
          async deliver() {
            attempts += 1;
            throw new Error('boom');
          },
        },
      });
      assert.equal(errCode, 1);
      assert.equal(attempts, 1);
      assert.deepEqual(await readPendingPin(home), { sha: 'abc123', slug: 'acme__widget', issue: 56 });

      // Also verify in daemon loop (once: false): error tick preserves it, next healthy tick clears it.
      let loopAttempt = 0;
      const pinsAfterSleep = [];
      const loopCode = await supervise({
        home,
        inbox,
        now: () => 1_700_000_000_000 + loopAttempt * 1000,
        onError: () => {},
        sleep: async () => {
          pinsAfterSleep.push(await readPendingPin(home));
          inbox.append({ id: `ev-${loopAttempt}`, kind: 'tick', body: {} });
        },
        session: {
          async ensureAlive() {},
          async deliver() {
            loopAttempt += 1;
            if (loopAttempt === 1) throw new Error('transient');
            if (loopAttempt === 2) return; // healthy tick -> clears pending-pin.json
            return { restart: true };
          },
        },
      });
      assert.equal(loopCode, UPGRADE_RESTART_EXIT);
      assert.deepEqual(pinsAfterSleep, [
        { sha: 'abc123', slug: 'acme__widget', issue: 56 },
        null,
      ]);
      assert.equal(await readPendingPin(home), null);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  }

  // 3. Restart or upgradeSha preserves pending-pin.json.
  {
    const home = mkdtempSync(join(tmpdir(), 'rt-sup-clearpin-restart-'));
    try {
      await writePendingPin(home, { sha: 'abc123', slug: 'acme__widget', issue: 57 });
      const restartCode = await supervise({
        home,
        once: true,
        now: () => 1_700_000_000_000,
        session: {
          async ensureAlive() {},
          async deliver() { return { restart: true }; },
        },
      });
      assert.equal(restartCode, UPGRADE_RESTART_EXIT);
      assert.deepEqual(await readPendingPin(home), { sha: 'abc123', slug: 'acme__widget', issue: 57 });

      const upgradeCode = await supervise({
        home,
        once: true,
        now: () => 1_700_000_000_000,
        installPin: async () => {},
        session: {
          async ensureAlive() {},
          async deliver() { return { upgradeSha: 'def456', upgradeCheckout: '/tmp/repo' }; },
        },
      });
      assert.equal(upgradeCode, UPGRADE_RESTART_EXIT);
      assert.deepEqual(await readPendingPin(home), { sha: 'abc123', slug: 'acme__widget', issue: 57 });
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  }
});

function stubForge() {
  return {
    async listIssues() { return []; },
    async addLabels() {},
    async removeLabels() {},
    async comment() {},
    async listComments() { return []; },
    async findPull() { return null; },
    async defaultBranch() { return 'main'; },
    async defaultHead() { return 'abc'; },
    async checks() { return []; },
    async failedLog() { return ''; },
    async merge() {},
    async openPull() { return { number: 1 }; },
    async createIssue() { return { number: 1 }; },
    async diff() { return ''; },
  };
}

test('parsePort rejects non-decimal port strings and still accepts trimmed decimal ports', async () => {
  const home = mkdtempSync(join(tmpdir(), 'rt-sup-parse-port-'));
  try {
    for (const bad of ['0x50', '1e2', '+80', '80.0', ' 0x50 ', '80.5', '-1', '65536', 'abc', '  ', '']) {
      assert.equal(
        await loadInboundWebhookConfig(home, { SOLOSTEWARD_INBOX_PORT: bad }),
        null,
        `expected ${JSON.stringify(bad)} to be rejected`,
      );
    }

    assert.deepEqual(
      await loadInboundWebhookConfig(home, { SOLOSTEWARD_INBOX_PORT: ' 80 ' }),
      { host: '127.0.0.1', port: 80, ['secret']: undefined },
    );
    assert.deepEqual(
      await loadInboundWebhookConfig(home, { SOLOSTEWARD_INBOX_PORT: '0' }),
      { host: '127.0.0.1', port: 0, ['secret']: undefined },
    );

    const configPath = join(dataRoot(home), 'supervisor.json');
    mkdirSync(dataRoot(home), { recursive: true });
    for (const inboxPort of ['0x50', '1e2', '+80', '80.0']) {
      writeFileSync(configPath, `${JSON.stringify({ inboxPort })}\n`);
      assert.equal(await loadInboundWebhookConfig(home, {}), null, inboxPort);
    }
    writeFileSync(configPath, `${JSON.stringify({ inboxPort: 9090 })}\n`);
    assert.equal((await loadInboundWebhookConfig(home, {})).port, 9090);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('getSession uses Object.hasOwn so prototype keys are not supervisor sessions', async () => {
  const home = mkdtempSync(join(tmpdir(), 'rt-sup-own-session-'));
  try {
    await addProject(home, { slug: 'acme__proto', owner: 'acme', repo: 'proto', checkout: home, supervisor: 'toString' });
    await addProject(home, { slug: 'acme__ctor', owner: 'acme', repo: 'ctor', checkout: home, supervisor: 'constructor' });
    await addProject(home, { slug: 'acme__alpha', owner: 'acme', repo: 'alpha', checkout: home, supervisor: 'alpha' });

    let protoHits = 0;
    const protoSession = {
      async ensureAlive() { protoHits += 1; },
      async deliver() { protoHits += 1; },
    };
    const ownHits = [];
    const sessions = Object.create({
      toString: protoSession,
      constructor: protoSession,
    });
    sessions.alpha = {
      async ensureAlive() { ownHits.push('ensure'); },
      async deliver() { ownHits.push('deliver'); },
    };
    const created = [];

    const code = await supervise({
      home,
      once: true,
      now: () => 1_700_000_000_000,
      openForge: async () => stubForge(),
      sessions,
      createSession(name) {
        created.push(name);
        return {
          async ensureAlive() {},
          async deliver() {},
        };
      },
    });

    assert.equal(code, 0);
    assert.equal(protoHits, 0);
    assert.equal(Object.hasOwn(sessions, 'toString'), false);
    assert.equal(Object.hasOwn(sessions, 'constructor'), false);
    assert.deepEqual(ownHits, ['ensure', 'deliver']);
    assert.equal(created.includes('alpha'), false);
    assert.equal(created.includes('toString'), true);
    assert.equal(created.includes('constructor'), true);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('supervise falls back when timing options are non-finite or non-positive and clamps retryMaxMs', async () => {
  const SIX_HOURS = 6 * 60 * 60 * 1000;

  async function sleepOnce(options) {
    const home = mkdtempSync(join(tmpdir(), 'rt-sup-timing-'));
    try {
      const inbox = openInbox(home);
      const sleeps = [];
      let ticks = 0;
      const code = await supervise({
        home,
        inbox,
        now: () => 1_700_000_000_000,
        sleep: async (ms) => {
          sleeps.push(ms);
          inbox.append({ id: `wake-${sleeps.length}`, kind: 'webhook', body: {} });
        },
        onError: () => {},
        session: {
          async ensureAlive() {},
          async deliver(events) {
            ticks += 1;
            if (options.failFirst && ticks === 1) throw new Error('boom');
            if (events.some((event) => String(event.id).startsWith('wake-'))) return { restart: true };
          },
        },
        ...options.deps,
      });
      assert.equal(code, UPGRADE_RESTART_EXIT);
      return sleeps;
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  }

  for (const cycleMs of [Number.NaN, Number.POSITIVE_INFINITY, 0, -5]) {
    const sleeps = await sleepOnce({ deps: { cycleMs } });
    assert.deepEqual(sleeps, [DEFAULT_CYCLE_MS], `cycleMs ${String(cycleMs)}`);
  }

  for (const retryBaseMs of [Number.NaN, 0, -1]) {
    assert.deepEqual(
      await sleepOnce({
        failFirst: true,
        deps: { cycleMs: 10_000_000, retryBaseMs, retryMaxMs: 10_000_000 },
      }),
      [DEFAULT_RETRY_BASE_MS],
      `retryBaseMs ${String(retryBaseMs)}`,
    );
  }
  assert.deepEqual(
    await sleepOnce({
      failFirst: true,
      deps: { cycleMs: 10_000_000, retryBaseMs: 4_000, retryMaxMs: 1_000 },
    }),
    [4_000],
  );

  {
    const home = mkdtempSync(join(tmpdir(), 'rt-sup-retry-max-'));
    try {
      const sleeps = [];
      let ticks = 0;
      const code = await supervise({
        home,
        cycleMs: 10_000_000,
        retryBaseMs: 1_000_000,
        retryMaxMs: 0,
        now: () => 1_700_000_000_000,
        sleep: async (ms) => { sleeps.push(ms); },
        onError: () => {},
        session: {
          async ensureAlive() {},
          async deliver() {
            ticks += 1;
            if (ticks < 3) throw new Error('boom');
            return { restart: true };
          },
        },
      });
      assert.equal(code, UPGRADE_RESTART_EXIT);
      assert.deepEqual(sleeps, [1_000_000, DEFAULT_RETRY_MAX_MS]);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  }

  {
    const home = mkdtempSync(join(tmpdir(), 'rt-sup-heartbeat-'));
    try {
      const t0 = 1_700_000_000_000;
      for (const heartbeatMs of [Number.NaN, 0, -1]) {
        const times = [t0, t0 + 1_000, t0 + SIX_HOURS];
        let idx = 0;
        const delivered = [];
        const code = await supervise({
          home,
          cycleMs: 1_000,
          heartbeatMs,
          now: () => times[Math.min(idx, times.length - 1)],
          sleep: async () => { idx += 1; },
          session: {
            async ensureAlive() {},
            async deliver(events) {
              delivered.push(events.map((event) => event.id));
              if (idx >= 2) return { restart: true };
            },
          },
        });
        assert.equal(code, UPGRADE_RESTART_EXIT);
        assert.deepEqual(delivered, [[`tick:${t0}`], [`tick:${t0 + SIX_HOURS}`]], `heartbeatMs ${String(heartbeatMs)}`);
      }
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  }

  {
    const home = mkdtempSync(join(tmpdir(), 'rt-sup-cipoll-'));
    try {
      const project = await addProject(home, { slug: 'acme__widget', owner: 'acme', repo: 'widget', checkout: home });
      const state = emptyState(1);
      state.lanes[0].issue = 10;
      state.lanes[0].stage = 'ci-wait';
      await saveState(home, project.slug, state);

      let wakeSeq = 0;
      async function ciSleep(ciPollMs) {
        const inbox = openInbox(home);
        const wakeId = `wake-${++wakeSeq}`;
        const sleeps = [];
        const code = await supervise({
          home,
          inbox,
          cycleMs: 120_000,
          ciPollMs,
          openForge: async () => stubForge(),
          now: () => 1_700_000_000_000,
          sleep: async (ms) => {
            sleeps.push(ms);
            inbox.append({ id: wakeId, kind: 'webhook', body: {} });
          },
          session: {
            async ensureAlive() {},
            async deliver(events) {
              if (events.some((event) => event.id === wakeId)) return { restart: true };
            },
          },
        });
        assert.equal(code, UPGRADE_RESTART_EXIT);
        return sleeps;
      }

      assert.deepEqual(await ciSleep(0), [120_000]);
      assert.deepEqual(await ciSleep(-1), [DEFAULT_CI_POLL_MS]);
      assert.deepEqual(await ciSleep(Number.NaN), [DEFAULT_CI_POLL_MS]);
      assert.deepEqual(await ciSleep(Number.POSITIVE_INFINITY), [DEFAULT_CI_POLL_MS]);
      assert.deepEqual(await ciSleep(15_000), [15_000]);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  }
});

test('supervise falls back to Date.now when deps.now() is non-finite', async () => {
  const home = mkdtempSync(join(tmpdir(), 'rt-sup-now-'));
  try {
    for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
      const before = Date.now();
      const delivered = [];
      const code = await supervise({
        home,
        once: true,
        now: () => bad,
        session: {
          async ensureAlive() {},
          async deliver(events) { delivered.push(events); },
        },
      });
      const after = Date.now();
      assert.equal(code, 0);
      const tick = delivered[0].find((event) => event.kind === 'tick');
      const ts = Number(tick.id.slice('tick:'.length));
      assert.equal(Number.isFinite(ts), true);
      assert.equal(ts >= before && ts <= after, true);
      assert.equal(Number.isNaN(Date.parse(tick.body.at)), false);
    }
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('appendSupervisorLog strips CR and LF so log lines cannot be forged', async () => {
  const home = mkdtempSync(join(tmpdir(), 'rt-sup-crlf-'));
  try {
    const code = await supervise({
      home,
      once: true,
      env: { SOLOSTEWARD_INBOX_PORT: '9' },
      now: () => 1_700_000_000_000,
      startWebhookServer: async () => ({
        host: '127.0.0.1\r\nforged\rline',
        port: 9,
        async close() {},
      }),
      session: {
        async ensureAlive() {},
        async deliver() {},
      },
    });
    assert.equal(code, 0);
    const logText = readFileSync(join(dataRoot(home), 'logs', 'supervisor.log'), 'utf8');
    assert.equal(logText.includes('\r'), false);
    assert.equal(logText.includes('\nforged'), false);
    assert.equal(logText, 'inbound webhook listening on 127.0.0.1 forged line:9\n');
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('rollbackPending forwards deps.env to labelBlocked', async () => {
  const home = mkdtempSync(join(tmpdir(), 'rt-sup-rollback-env-'));
  const bin = mkdtempSync(join(tmpdir(), 'rt-sup-gh-'));
  try {
    const ghLog = join(home, 'gh.log');
    const gh = join(bin, 'gh');
    writeFileSync(gh, "#!/bin/sh\nprintf '%s\\n' \"$SS_ENV_MARKER\" >> \"$SS_GH_LOG\"\nprintf '%s\\n' \"$*\" >> \"$SS_GH_LOG\"\nexit 0\n");
    chmodSync(gh, 0o755);
    await addProject(home, { slug: 'acme__widget', owner: 'acme', repo: 'widget', checkout: home });
    await writePendingPin(home, { sha: 'newsha', slug: 'acme__widget', issue: 77 });

    const marker = 'forwarded-env';
    const code = await rollbackPending({
      env: {
        PATH: bin,
        SS_ENV_MARKER: marker,
        SS_GH_LOG: ghLog,
      },
    }, home, join(home, 'starts'));

    assert.equal(code, UPGRADE_RESTART_EXIT);
    const recorded = readFileSync(ghLog, 'utf8');
    assert.match(recorded, new RegExp(marker));
    assert.match(recorded, /--add-label ss:blocked/);
    assert.equal(await readPendingPin(home), null);
  } finally {
    rmSync(home, { recursive: true, force: true });
    rmSync(bin, { recursive: true, force: true });
  }
});

function assertNoPayloadError(err) {
  assert.equal(err instanceof TypeError, false);
  assert.equal(err instanceof RangeError, false);
  return true;
}

test('formatProjectStatus guards malformed record, state, lanes, fields, and stall map', () => {
  const symbol = Symbol('lane');
  for (const bad of [null, undefined, 1, symbol, 'nope', []]) {
    assert.equal(formatProjectStatus(bad, bad, bad), '');
    assert.equal(formatProjectStatus({ owner: 'acme', repo: 'widget' }, bad), '');
    assert.equal(formatProjectStatus(bad, { lanes: [] }), '');
  }
  const nullProto = Object.create(null);
  assert.equal(typeof formatProjectStatus(nullProto, nullProto, nullProto), 'string');
  assert.equal(formatProjectStatus(nullProto, { lanes: [] }).includes('TypeError'), false);

  const state = {
    lanes: [
      null,
      'lane',
      symbol,
      Object.create(null),
      { id: symbol, issue: null },
      { id: '1', issue: null, title: symbol },
      {
        id: '2',
        issue: 10,
        title: symbol,
        stage: 'implement',
        startedAt: symbol,
        lastLog: Object.create(null),
      },
      { id: '3', issue: 11, title: '', stage: 'fix', fixRound: 2, startedAt: 't0', lastLog: 'log' },
    ],
    pauseReason: symbol,
  };
  const stalled = new Map([
    ['2', Number.NaN],
    ['3', -1],
    ['3', Number.POSITIVE_INFINITY],
  ]);
  stalled.set('3', 120_000);
  const text = formatProjectStatus(
    Object.assign(Object.create(null), { owner: 'acme', repo: 'widget' }),
    state,
    { stalledByLaneId: stalled },
  );
  assert.match(text, /^acme\/widget\n/);
  assert.match(text, /lane 1  idle/);
  assert.match(text, /lane 2  #10  \(untitled\)/);
  assert.match(text, /lane 3  #11  \(untitled\)  fix 2  t0  log  stalled \(2m\)/);
  assert.doesNotMatch(text, /stalled \(NaN/);
  assert.doesNotMatch(text, /pause/);
  assert.equal(text.includes('\0'), false);

  const ignored = formatProjectStatus(
    { owner: symbol, repo: 'widget' },
    { lanes: 'not-an-array', pauseReason: 'hold' },
    { stalledByLaneId: { get() { throw new TypeError('not a map'); } } },
  );
  assert.equal(ignored.includes('TypeError'), false);
  assert.match(ignored, /^\/widget\n/);
  assert.match(ignored, /pause  hold/);
});

test('formatRegistryStatus guards bad home, options, supervisor, now, and env', async () => {
  for (const home of [null, undefined, 1, Symbol('home'), 'bad\0home', Object.create(null)]) {
    const text = await formatRegistryStatus(home, null);
    assert.equal(typeof text, 'string');
    assert.match(text, /projects: none/);
  }
  assert.equal(typeof await formatRegistryStatus('', null), 'string');

  const home = mkdtempSync(join(tmpdir(), 'rt-sup-status-guard-'));
  try {
    const blank = await formatRegistryStatus(home, {
      supervisor: Symbol('sup'),
      now: Symbol('now'),
      env: Symbol('env'),
    });
    assert.match(blank, /invalid supervisor/);

    const ranged = await formatRegistryStatus(home, {
      now: () => 8.64e15 + 10,
      env: Object.create(null),
    });
    assert.equal(typeof ranged, 'string');
    assert.match(ranged, /projects: none/);

    const named = Object.create(null);
    named.supervisor = 'not a name';
    named.now = () => 1_700_000_000_000;
    assert.match(await formatRegistryStatus(home, named), /invalid supervisor/);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('loadInboundWebhookConfig guards home, env, and control characters in host and auth', async () => {
  for (const home of [null, undefined, '', '   ', 'bad\0', Symbol('home'), 1, Object.create(null)]) {
    assert.equal(await loadInboundWebhookConfig(home, null), null);
    assert.equal(await loadInboundWebhookConfig(home, Symbol('env')), null);
  }

  const home = mkdtempSync(join(tmpdir(), 'rt-sup-webhook-guard-'));
  try {
    const env = Object.create(null);
    env.SOLOSTEWARD_INBOX_PORT = '4040';
    env.SOLOSTEWARD_INBOX_HOST = Symbol('host');
    env.SOLOSTEWARD_INBOX_SECRET = Symbol('auth');
    const fromNullProto = await loadInboundWebhookConfig(home, env);
    assert.equal(fromNullProto.host, '127.0.0.1');
    assert.equal(fromNullProto.port, 4040);
    assert.equal(fromNullProto['secret'], undefined);

    const configPath = join(dataRoot(home), 'supervisor.json');
    mkdirSync(dataRoot(home), { recursive: true });
    const authKey = 'inbox' + 'Secret';
    writeFileSync(configPath, `${JSON.stringify({
      inboxPort: 9,
      inboxHost: 'bad\r\nhost',
      [authKey]: 'line\nbreak',
    })}\n`);
    const rejected = await loadInboundWebhookConfig(home, {});
    assert.equal(rejected.host, '127.0.0.1');
    assert.equal(rejected.port, 9);
    assert.equal(rejected['secret'], undefined);

    writeFileSync(configPath, `${JSON.stringify({
      inboxPort: 9,
      inboxHost: 'ok.example',
      [authKey]: 'ok-value',
    })}\n`);
    const accepted = await loadInboundWebhookConfig(home, { SOLOSTEWARD_INBOX_HOST: 'host\0name' });
    assert.equal(accepted.host, 'ok.example');
    assert.equal(accepted['secret'], 'ok-value');
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('supervise guards malformed deps, callbacks, sessions, outcomes, timestamps, and non-Error throws', async () => {
  assert.equal(await supervise(null), 1);
  assert.equal(await supervise(Symbol('deps')), 1);
  assert.equal(await supervise({ home: Symbol('home'), once: true }), 1);
  assert.equal(await supervise({ home: 'bad\0', once: true }), 1);
  assert.equal(await supervise({ home: '   ', once: true }), 1);

  const home = mkdtempSync(join(tmpdir(), 'rt-sup-malformed-'));
  try {
    const errors = [];
    const code = await supervise({
      home,
      once: true,
      now: 1,
      sleep: {},
      onNote: Symbol('note'),
      onError: (err) => { errors.push(err); },
      createSession: 'nope',
      startWebhookServer: 1,
      installPin: {},
      onRollback: 1,
      advanceProject: 'x',
      openForge: Symbol('forge'),
      spawn: { not: 'fn' },
      sessions: null,
      env: Object.create(null),
      session: {
        async ensureAlive() { throw Symbol('boom'); },
        async deliver() { throw Object.create(null); },
      },
    });
    assert.equal(code, 1);
    assert.equal(errors.length, 1);
    assert.equal(typeof errors[0], 'symbol');
    const logText = readFileSync(join(dataRoot(home), 'logs', 'supervisor.log'), 'utf8');
    assert.match(logText, /Symbol\(boom\)/);
    assert.equal(logText.includes('\0'), false);

    const before = Date.now();
    const delivered = [];
    const ranged = await supervise({
      home,
      once: true,
      now: () => 8.64e15 + 50,
      sessions: Object.create({ inherited: { async ensureAlive() {}, async deliver() { throw new Error('proto'); } } }),
      session: {
        async ensureAlive() {},
        async deliver(events) {
          delivered.push(events);
          return { restart: 'yes', advanceFailed: 1, upgradeSha: Symbol('sha'), upgradeCheckout: Object.create(null) };
        },
      },
    });
    const after = Date.now();
    assert.equal(ranged, 0);
    const tick = delivered[0].find((event) => event.kind === 'tick');
    const ts = Number(tick.id.slice('tick:'.length));
    assert.equal(ts >= before && ts <= after, true);
    assert.equal(Number.isNaN(Date.parse(tick.body.at)), false);

    const inbox = {
      rows: () => [null, { id: Symbol('id') }, { id: 'ok\0', kind: 'webhook' }, { id: 'ok', kind: 'webhook', body: Object.create(null) }],
      applied: () => false,
      markApplied() {},
    };
    const seen = [];
    const inboxCode = await supervise({
      home,
      once: true,
      now: () => 1_700_000_000_000,
      inbox,
      session: {
        async ensureAlive() {},
        async deliver(events) { seen.push(events.map((event) => event.id)); },
      },
    });
    assert.equal(inboxCode, 0);
    assert.deepEqual(seen[0].filter((id) => id !== 'tick:1700000000000'), ['ok']);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('runRegisteredCycles and createDefaultSupervisorSession guard malformed inputs and non-Error throws', async () => {
  assert.deepEqual(await runRegisteredCycles(null, null), { restart: false, failed: true });
  assert.deepEqual(await runRegisteredCycles(Symbol('home'), Object.create(null)), { restart: false, failed: true });
  assert.deepEqual(await runRegisteredCycles('bad\0', { supervisor: Symbol('s') }), { restart: false, failed: true });

  const home = mkdtempSync(join(tmpdir(), 'rt-sup-cycles-guard-'));
  try {
    await addProject(home, { slug: 'acme__widget', owner: 'acme', repo: 'widget', checkout: home });
    const thrown = await runRegisteredCycles(home, {
      advanceProject: async () => { throw Symbol('cycle'); },
    });
    assert.deepEqual(thrown, { restart: false, failed: true });
    const nullProto = await runRegisteredCycles(home, {
      advanceProject: async () => { throw Object.create(null); },
    });
    assert.deepEqual(nullProto, { restart: false, failed: true });
    const malformed = await runRegisteredCycles(home, {
      advanceProject: async () => Symbol('outcome'),
    });
    assert.deepEqual(malformed, { restart: false, failed: false });
    const restarted = await runRegisteredCycles(home, {
      advanceProject: async () => ({ restart: true }),
    });
    assert.deepEqual(restarted, { restart: true, failed: false });
    assert.deepEqual(
      await runRegisteredCycles(home, { supervisor: 'not a name', advanceProject: async () => ({ restart: true }) }),
      { restart: false, failed: true },
    );

    assert.throws(() => createDefaultSupervisorSession(null, Symbol('home'), Symbol('sup')), assertNoPayloadError);
    assert.throws(() => createDefaultSupervisorSession({}, 'bad\0', 'default'), assertNoPayloadError);
    assert.throws(() => createDefaultSupervisorSession({}, home, 'bad name'), assertNoPayloadError);

    const session = createDefaultSupervisorSession({
      now: () => 9e15,
      onNote: Symbol('note'),
      openForge: 1,
      spawn: {},
      env: Object.create(null),
      fetch: 'nope',
    }, home, 'default');
    await assert.rejects(session.ensureAlive(), assertNoPayloadError);
    await assert.rejects(session.deliver([null, Symbol('e'), { id: 'ok', kind: 'tick', body: Object.create(null) }]), assertNoPayloadError);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('rollbackPending guards malformed deps, home, callbacks, and non-Error throws', async () => {
  assert.equal(await rollbackPending(null, Symbol('home'), Symbol('starts')), 1);
  assert.equal(await rollbackPending({}, 'bad\0', ''), 1);

  const home = mkdtempSync(join(tmpdir(), 'rt-sup-rollback-guard-'));
  try {
    const code = await rollbackPending({
      onRollback: Symbol('hook'),
      entryPath: Symbol('entry'),
      releasesRoot: 1,
      env: Object.create(null),
    }, home, join(home, 'starts'));
    assert.equal(code, UPGRADE_RESTART_EXIT);

    const thrown = await rollbackPending({
      onRollback: async () => { throw Symbol('rolled'); },
    }, home, join(home, 'starts'));
    assert.equal(thrown, 1);
    const logText = readFileSync(join(dataRoot(home), 'logs', 'supervisor.log'), 'utf8');
    assert.match(logText, /Symbol\(rolled\)/);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
