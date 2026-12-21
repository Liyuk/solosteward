import test from 'node:test';
import assert from 'node:assert/strict';
import { appendFile, mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { addProject, projectDir } from '../runtime/registry.ts';
import { executeSupervisorActions } from '../runtime/supervisor-control.ts';
import { recordIntervention } from '../runtime/interventions.ts';
import { appendSchedGap, appendSchedStart, collect, runBench } from '../scripts/rt-bench.mjs';

const NOW_ISO = '2026-12-13T00:00:00.000Z';
const NOW = Date.parse(NOW_ISO);
const HOUR = 60 * 60 * 1000;

function createFsIo() {
  return {
    async readText(path) {
      try {
        return await readFile(path, 'utf8');
      } catch (err) {
        if (err.code === 'ENOENT') return null;
        throw err;
      }
    },
    async appendText(path, text) {
      await mkdir(dirname(path), { recursive: true });
      await appendFile(path, text);
    },
    stdout() {},
    stderr() {},
  };
}

function byId(results) {
  return Object.fromEntries(results.map((r) => [r.id, r]));
}

function mockForge(issues) {
  const rows = new Map(issues.map((issue) => [issue.number, { ...issue, labels: [...issue.labels] }]));
  return {
    async listIssues() {
      return [...rows.values()].map((issue) => ({ ...issue, labels: [...issue.labels] }));
    },
    async removeLabels(num, labels) {
      const row = rows.get(num);
      if (row) row.labels = row.labels.filter((label) => !labels.includes(label));
    },
    async addLabels(num, labels) {
      const row = rows.get(num);
      if (row) {
        for (const label of labels) {
          if (!row.labels.includes(label)) row.labels.push(label);
        }
      }
    },
    async comment() {},
  };
}

async function withProjectState(prefix, fn) {
  const home = await mkdtemp(join(tmpdir(), prefix));
  try {
    const project = await addProject(home, {
      slug: 'acme__bench',
      owner: 'acme',
      repo: 'bench',
      checkout: home,
    });
    const projDir = projectDir(home, project.slug);
    const stateDir = join(projDir, 'state');
    await mkdir(stateDir, { recursive: true });
    await fn({ home, project, projDir, stateDir, io: createFsIo() });
  } finally {
    await rm(home, { recursive: true, force: true });
  }
}

test('e2e (1): sched.log by=unit|watchdog|manual flows through collect() and runBench() for U3 and U4', async () => {
  await withProjectState('rt-bench-e2e-sched-', async ({ home, projDir, stateDir, io }) => {
    // Provide a fresh baseline intervention ledger well after the gaps so U4's asOf (min of gaps, starts, interventions) is fresh.
    recordIntervention({
      stateDir,
      category: 'liveness',
      ref: '#10',
      reason: 'baseline event well after gaps',
      source: 'owner',
      at: '2026-12-12T20:00:00.000Z',
    });

    // Starts: unit and watchdog must not count toward U3 or disqualify self-recovery in U4; only manual does.
    await appendSchedStart(stateDir, { at: '2026-12-12T08:00:00.000Z', pid: 101, by: 'unit' });
    // Gap 1: resumed at 10:00Z, followed by a watchdog start 10 min later -> self-recovered.
    await appendSchedGap(stateDir, { at: '2026-12-12T10:00:00.000Z', seconds: 300 });
    await appendSchedStart(stateDir, { at: '2026-12-12T10:10:00.000Z', pid: 102, by: 'watchdog' });
    // Gap 2: resumed at 12:00Z, followed by a manual start 20 min later -> human-recovered (not self-recovered).
    await appendSchedGap(stateDir, { at: '2026-12-12T12:00:00.000Z', seconds: 300 });
    await appendSchedStart(stateDir, { at: '2026-12-12T12:20:00.000Z', pid: 103, by: 'manual' });
    // Extra unit start well after Gap 2.
    await appendSchedStart(stateDir, { at: '2026-12-12T18:00:00.000Z', pid: 104, by: 'unit' });

    const sources = await collect(io, home, { projectDir: projDir, noGithub: true });
    assert.deepEqual(
      sources.schedStarts.events.map((e) => e.by),
      ['unit', 'watchdog', 'manual', 'unit'],
    );

    const { results } = runBench(sources, NOW);
    const metrics = byId(results);

    // U3 counts only the single by=manual start.
    assert.equal(metrics.U3.measurable, true);
    assert.equal(metrics.U3.value, 1);
    assert.equal(metrics.U3.level, 4);

    // U4: 1 of 2 gaps self-recovered (watchdog start does not count as human recoverer, manual start does).
    assert.equal(metrics.U4.measurable, true);
    assert.equal(metrics.U4.value, 50);
    assert.equal(metrics.U4.level, 1);
  });
});

test('e2e (2): supervisor decisions.jsonl flows through collect() and runBench() so only self unblocks resolve D3', async () => {
  await withProjectState('rt-bench-e2e-decisions-', async ({ home, project, projDir, io }) => {
    const forge = mockForge([
      { number: 201, title: 'Self unblock', state: 'open', labels: ['rt:blocked'], body: '' },
      { number: 202, title: 'Owner block', state: 'open', labels: ['rt:ask'], body: '' },
      { number: 203, title: 'Owner unblock', state: 'open', labels: ['rt:blocked'], body: '' },
      { number: 204, title: 'External unblock', state: 'open', labels: ['rt:blocked'], body: '' },
    ]);
    const times = [
      Date.parse('2026-12-12T10:00:00.000Z'),
      Date.parse('2026-12-12T10:05:00.000Z'),
      Date.parse('2026-12-12T10:10:00.000Z'),
      Date.parse('2026-12-12T10:15:00.000Z'),
    ];
    let idx = 0;

    await executeSupervisorActions(
      [
        { type: 'unblock', issue: 201, project: project.slug, reply: 'Retry flake', by: 'self' },
        { type: 'block', issue: 202, project: project.slug, reply: 'Need owner input', by: 'owner' },
        { type: 'unblock', issue: 203, project: project.slug, reply: 'Owner approved', by: 'owner' },
        { type: 'unblock', issue: 204, project: project.slug, reply: 'External fixed', by: 'external' },
      ],
      {
        home,
        now: () => times[Math.min(idx++, times.length - 1)],
        openForge: async () => forge,
      },
    );

    const sources = await collect(io, home, { projectDir: projDir, noGithub: true });
    assert.deepEqual(
      sources.decisions.events.map((e) => ({ ref: e.ref, verdict: e.verdict })),
      [
        { ref: '#201', verdict: 'resolve' },
        { ref: '#202', verdict: 'ask-owner' },
      ],
    );

    const { results } = runBench(sources, NOW);
    const metrics = byId(results);

    // D3: 1 resolve (self unblock) out of 2 counted decisions (resolve + ask-owner) = 50%.
    assert.equal(metrics.D3.measurable, true);
    assert.equal(metrics.D3.value, 50);
    assert.equal(metrics.D3.level, 0);
  });
});

test('e2e (3): interventions.jsonl source=self is excluded from U1/U2/D1 while preserving/closing D2 waits', async () => {
  await withProjectState('rt-bench-e2e-interventions-', async ({ home, projDir, stateDir, io }) => {
    // Owner pause on #301 at 2026-12-10T00:00Z, closed 5h later by a self resume on #301.
    recordIntervention({
      stateDir,
      category: 'decision',
      ref: '#301',
      reason: 'owner paused for review',
      source: 'owner',
      kind: 'pause',
      at: '2026-12-10T00:00:00.000Z',
    });
    recordIntervention({
      stateDir,
      category: 'decision',
      ref: '#301',
      reason: 'self resumed after automated check',
      source: 'self',
      kind: 'resume',
      at: '2026-12-10T05:00:00.000Z',
    });
    // Self-only pause/resume on #302 spanning 8h within 24h of NOW (must still be preserved in D2, excluded from U1/U2/D1).
    recordIntervention({
      stateDir,
      category: 'liveness',
      ref: '#302',
      reason: 'self paused during backoff',
      source: 'self',
      kind: 'pause',
      at: '2026-12-12T10:00:00.000Z',
    });
    recordIntervention({
      stateDir,
      category: 'liveness',
      ref: '#302',
      reason: 'self resumed after backoff',
      source: 'self',
      kind: 'resume',
      at: '2026-12-12T18:00:00.000Z',
    });

    const sources = await collect(io, home, { projectDir: projDir, noGithub: true });

    // Only the owner row remains in counted interventions.
    assert.deepEqual(
      sources.interventions.events.map((e) => ({ ref: e.ref, source: e.source })),
      [{ ref: '#301', source: 'owner' }],
    );
    // All 3 self rows remain visible in sources.self (for U6).
    assert.equal(sources.self.events.length, 3);
    // Wait spans preserve both #301 (closed by self resume at 5h) and #302 (self pause/resume at 8h).
    assert.deepEqual(
      sources.waits.spans.map((s) => ({
        issue: s.issue,
        startedAt: s.startedAt,
        endedAt: s.endedAt,
      })),
      [
        { issue: 301, startedAt: '2026-12-10T00:00:00.000Z', endedAt: '2026-12-10T05:00:00.000Z' },
        { issue: 302, startedAt: '2026-12-12T10:00:00.000Z', endedAt: '2026-12-12T18:00:00.000Z' },
      ],
    );

    const { results } = runBench(sources, NOW);
    const metrics = byId(results);

    // Window is [2026-12-06T00:00Z, 2026-12-13T00:00Z] = 168 h.
    // Single counted intervention at 2026-12-10T00:00Z -> U1 = 168 / 1 = 168 h, U2 = 96 h (start -> 12-10T00:00Z).
    const expectedU1 = 168;
    const expectedU2 = (Date.parse('2026-12-10T00:00:00.000Z') - (NOW - 7 * 24 * HOUR)) / HOUR;
    assert.equal(metrics.U1.measurable, true);
    assert.equal(metrics.U1.value, expectedU1);
    assert.equal(metrics.U2.measurable, true);
    assert.equal(metrics.U2.value, expectedU2);

    // D1 counts only the 1 owner decision event (self decision resume is excluded).
    assert.equal(metrics.D1.measurable, true);
    assert.equal(metrics.D1.value, 1);

    // D2 sees the closed 5h wait on #301 and the 8h wait on #302 -> longest wait is 8h.
    assert.equal(metrics.D2.measurable, true);
    assert.equal(metrics.D2.value, 8);
  });
});
