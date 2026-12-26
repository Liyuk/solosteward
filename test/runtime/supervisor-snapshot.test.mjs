import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';

import { defaultProjectConfig, writeProjectConfig } from '../../runtime/project-config.ts';
import { addProject, emptyState, saveState } from '../../runtime/registry.ts';
import { openSupervisorInbox } from '../../runtime/supervisor-inbox.ts';
import {
  collectSupervisorSnapshot,
  evaluateLaneStall,
  formatActiveLaneNextCheck,
  formatQueueStatus,
  laneStagesPath,
  readLaneStages,
  resolveStallMs,
} from '../../runtime/supervisor-control/snapshot.ts';
import { DEFAULT_STALL_MS } from '../../runtime/supervisor-control/types.ts';

function makeForge(overrides = {}) {
  return {
    async listIssues() {
      return [];
    },
    async findPull() {
      return null;
    },
    async checks() {
      return [];
    },
    ...overrides,
  };
}

async function setupProject(home, configureLane) {
  const config = defaultProjectConfig();
  config.requiredChecks = ['ci'];
  await writeProjectConfig(home, config);
  const project = await addProject(home, { slug: 'acme__widget', owner: 'acme', repo: 'widget', checkout: home });
  const state = emptyState(1);
  if (configureLane) configureLane(state.lanes[0]);
  await saveState(home, project.slug, state);
  return project;
}

test('resolveStallMs ignores nullish, non-object, inherited, and non-string env values', () => {
  assert.equal(resolveStallMs(undefined), DEFAULT_STALL_MS);
  assert.equal(resolveStallMs(null), DEFAULT_STALL_MS);
  assert.equal(resolveStallMs(1), DEFAULT_STALL_MS);
  assert.equal(resolveStallMs('env'), DEFAULT_STALL_MS);
  assert.equal(resolveStallMs(Symbol('deps')), DEFAULT_STALL_MS);
  assert.equal(resolveStallMs(Object.create(null)), DEFAULT_STALL_MS);

  const inherited = Object.create({ SOLOSTEWARD_STALL_MS: '5000', ROUNDTABLE_STALL_MS: '6000' });
  assert.equal(resolveStallMs({ env: inherited }), DEFAULT_STALL_MS);

  for (const env of [null, undefined, 'SOLOSTEWARD_STALL_MS', 4, Symbol('env'), Object.create(null)]) {
    assert.equal(resolveStallMs({ env }), DEFAULT_STALL_MS);
  }

  const symbolEnv = Object.create(null);
  symbolEnv.SOLOSTEWARD_STALL_MS = Symbol('ms');
  symbolEnv.ROUNDTABLE_STALL_MS = '1500';
  assert.equal(resolveStallMs({ env: symbolEnv }), DEFAULT_STALL_MS);

  const objectEnv = { SOLOSTEWARD_STALL_MS: Object.create(null), ROUNDTABLE_STALL_MS: '1500' };
  assert.equal(resolveStallMs({ env: objectEnv }), DEFAULT_STALL_MS);
  assert.equal(resolveStallMs({ env: { SOLOSTEWARD_STALL_MS: '   ', ROUNDTABLE_STALL_MS: '1500' } }), DEFAULT_STALL_MS);
  assert.equal(resolveStallMs({ env: { ROUNDTABLE_STALL_MS: '0' } }), DEFAULT_STALL_MS);
  assert.equal(resolveStallMs({ env: { ROUNDTABLE_STALL_MS: 'nope' } }), DEFAULT_STALL_MS);

  const nullEnv = Object.create(null);
  nullEnv.ROUNDTABLE_STALL_MS = '2500';
  assert.equal(resolveStallMs({ env: nullEnv }), 2500);
  assert.equal(resolveStallMs({ stallMs: 10, env: nullEnv }), 10);
  assert.equal(resolveStallMs({ stallMs: Number.NaN, env: { SOLOSTEWARD_STALL_MS: '  80  ' } }), 80);
  assert.equal(resolveStallMs({ stallMs: 0, env: { SOLOSTEWARD_STALL_MS: '80' } }), 80);
});

test('laneStagesPath and readLaneStages reject bad homes and skip prototype or malformed entries', async () => {
  for (const home of [undefined, null, '', '   ', 'bad\0home', Symbol('home'), Object.create(null), 3]) {
    assert.throws(() => laneStagesPath(home), /home must be a non-empty string without NUL/);
    const guarded = await readLaneStages(home);
    assert.equal(Object.getPrototypeOf(guarded), null);
    assert.deepEqual(Object.keys(guarded), []);
  }
  const home = mkdtempSync(join(tmpdir(), 'ss-snap-stages-'));
  try {
    assert.throws(() => laneStagesPath(home, Symbol('sup')), /supervisor must be a string without NUL/);
    assert.throws(() => laneStagesPath(home, 'alpha\0'), /supervisor must be a string without NUL/);
    const badSupervisor = await readLaneStages(home, Object.create(null));
    assert.equal(Object.getPrototypeOf(badSupervisor), null);
    assert.deepEqual(Object.keys(badSupervisor), []);
    assert.throws(() => laneStagesPath(home, 'bad name'), /invalid supervisor name/);

    const missing = await readLaneStages(home);
    assert.equal(Object.getPrototypeOf(missing), null);
    assert.deepEqual(Object.keys(missing), []);

    const payload = Object.create(null);
    payload['__proto__'] = { signature: 'p', since: 1 };
    payload.constructor = { signature: 'c', since: 1 };
    payload.prototype = { signature: 'r', since: 1 };
    payload.ok = { signature: 's', since: 5 };
    payload.arr = [{ signature: 'a', since: 1 }];
    payload.nope = null;
    payload.bad = { signature: 1, since: 1 };
    payload.inf = { signature: 's', since: 'nope' };
    payload.inherited = Object.assign(Object.create({ signature: 'hidden', since: 9 }), { extra: true });
    const stagesPath = laneStagesPath(home);
    const alphaPath = laneStagesPath(home, 'alpha');
    mkdirSync(dirname(stagesPath), { recursive: true });
    mkdirSync(dirname(alphaPath), { recursive: true });
    writeFileSync(stagesPath, `${JSON.stringify(payload)}\n`);
    writeFileSync(alphaPath, '[]');

    const stages = await readLaneStages(home);
    assert.equal(Object.getPrototypeOf(stages), null);
    assert.deepEqual(Object.keys(stages), ['ok']);
    assert.deepEqual(stages.ok, { signature: 's', since: 5 });
    assert.equal(Object.hasOwn(stages, '__proto__'), false);
    assert.equal(Object.hasOwn(stages, 'constructor'), false);
    assert.equal(Object.hasOwn(stages, 'prototype'), false);
    assert.equal(stages.constructor, undefined);
    const alpha = await readLaneStages(home, 'alpha');
    assert.equal(Object.getPrototypeOf(alpha), null);
    assert.deepEqual(Object.keys(alpha), []);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('evaluateLaneStall guards nullish lanes, unsafe signature fields, and non-finite clocks', () => {
  assert.deepEqual(evaluateLaneStall(null, undefined, 1, 1), { stalled: false, stalledMs: 0, next: null });
  assert.deepEqual(evaluateLaneStall(undefined, null, Number.NaN, Number.NaN), { stalled: false, stalledMs: 0, next: null });
  assert.deepEqual(evaluateLaneStall('lane', 1, 1, 1), { stalled: false, stalledMs: 0, next: null });
  assert.deepEqual(evaluateLaneStall(Object.create(null), Symbol('prev'), 1, 1), { stalled: false, stalledMs: 0, next: null });
  assert.equal(evaluateLaneStall({ issue: null, stage: 'implement' }, undefined, 1, 1).next, null);
  assert.equal(evaluateLaneStall({ issue: 1, stage: 'idle' }, undefined, 1, 1).next, null);

  const unsafe = evaluateLaneStall(
    {
      issue: Symbol('issue'),
      stage: Symbol('stage'),
      fixRound: Object.create(null),
      pr: Symbol('pr'),
      head: Object.create(null),
      startedAt: Symbol('started'),
    },
    { signature: Symbol('sig'), since: Number.NaN },
    Number.NaN,
    Number.POSITIVE_INFINITY,
  );
  assert.equal(unsafe.stalled, false);
  assert.equal(unsafe.stalledMs, 0);
  assert.equal(Number.isFinite(unsafe.next.since), true);
  assert.equal(unsafe.next.signature.includes('Symbol'), false);
  assert.equal(unsafe.next.signature.includes('NaN'), false);

  const nowMs = 1_700_000_000_000;
  const started = new Date(nowMs - 5_000).toISOString();
  const parsed = evaluateLaneStall(
    { issue: 10, stage: 'implement', fixRound: 0, pr: null, head: null, startedAt: started },
    undefined,
    nowMs,
    1_000,
  );
  assert.equal(parsed.next.signature, '10:implement:0::');
  assert.equal(parsed.next.since, Date.parse(started));
  assert.equal(parsed.stalled, true);
  assert.equal(parsed.stalledMs, 5000);

  const nullStarted = evaluateLaneStall(
    { issue: 10, stage: 'implement', startedAt: Object.create(null) },
    null,
    nowMs,
    1_000,
  );
  assert.equal(nullStarted.next.since, nowMs);
  assert.equal(Number.isNaN(nullStarted.stalledMs), false);

  const mismatched = evaluateLaneStall(
    { issue: 10, stage: 'implement', fixRound: 0, pr: null, head: null, startedAt: started },
    Object.create(null),
    nowMs,
    1_000,
  );
  assert.equal(mismatched.next.since, nowMs);

  const future = evaluateLaneStall(
    { issue: 10, stage: 'implement', fixRound: 0, pr: 42, head: 'abc' },
    { signature: '10:implement:0:42:abc', since: nowMs + 60_000 },
    nowMs,
    DEFAULT_STALL_MS,
  );
  assert.equal(future.stalled, false);
  assert.equal(future.stalledMs, 0);
  assert.deepEqual(future.next, { signature: '10:implement:0:42:abc', since: nowMs });
});

test('collectSupervisorSnapshot guards home, deps, clocks, forge payloads, pauseUntil, and stage-map keys', async () => {
  for (const home of [undefined, null, '', '  ', 'home\0nul', Symbol('home'), Object.create(null), 8]) {
    await assert.rejects(collectSupervisorSnapshot(home, {}), /home must be a non-empty string without NUL/);
  }

  const emptyHome = mkdtempSync(join(tmpdir(), 'ss-snap-empty-'));
  try {
    const nullDeps = Object.create(null);
    for (const deps of [null, undefined, 1, 'deps', Symbol('deps'), nullDeps]) {
      const snapshot = await collectSupervisorSnapshot(emptyHome, deps);
      assert.equal(snapshot.allLanesIdle, true);
      assert.equal(snapshot.idleLanes, 0);
      assert.equal(Number.isNaN(Date.parse(snapshot.queueSnapshots?.[0]?.snapshot.at ?? '')), true);
    }
    await assert.rejects(
      collectSupervisorSnapshot(emptyHome, { supervisor: Symbol('sup') }),
      /supervisor must be a string without NUL/,
    );
  } finally {
    rmSync(emptyHome, { recursive: true, force: true });
  }

  const home = mkdtempSync(join(tmpdir(), 'ss-snap-collect-'));
  try {
    await setupProject(home, (lane) => {
      lane.issue = 10;
      lane.stage = 'implement';
      lane.startedAt = 'not-a-date';
    });
    const statePath = join(home, '.solosteward', 'projects', 'acme__widget', 'state.json');
    const state = JSON.parse(readFileSync(statePath, 'utf8'));
    state.pauseUntil = { not: 'a date' };
    state.lanes.push(null);
    state.lanes.push({ id: Symbol ? '2' : '2', issue: 'nope', stage: { bad: true }, startedAt: { bad: true } });
    writeFileSync(statePath, JSON.stringify(state));
    writeFileSync(join(home, '.solosteward.yml'), 'requiredChecks: ci\nlanes: 1\n');

    const inbox = openSupervisorInbox(home);
    inbox.enqueue({ kind: 'block', issue: 99, slug: 'acme__widget', reason: 'keep me' });

    const stagePayload = Object.create(null);
    stagePayload['__proto__'] = { signature: 'evil', since: 1 };
    stagePayload.constructor = { signature: 'evil', since: 1 };
    stagePayload.prototype = { signature: 'evil', since: 1 };
    stagePayload['acme__widget:1'] = { signature: '10:implement:0::', since: 1 };
    writeFileSync(laneStagesPath(home), JSON.stringify(stagePayload));

    const before = Date.now();
    const snapshot = await collectSupervisorSnapshot(home, {
      openForge: async () => 'not-a-forge',
      now: () => {
        throw new Error('clock down');
      },
      env: Object.create(null),
      stallMs: Number.NaN,
    });
    const after = Date.now();
    const at = Date.parse(snapshot.queueSnapshots[0].snapshot.at);
    assert.equal(Number.isFinite(at), true);
    assert.ok(at >= before && at <= after);
    assert.equal(snapshot.queueSnapshots[0].snapshot.quotaWait, false);
    assert.equal(snapshot.allProjectsListed, false);
    assert.equal(inbox.pending().some((entry) => entry.issue === 99), true);

    const nonFunction = await collectSupervisorSnapshot(home, { openForge: 123, env: 'not-an-env', now: 'clock' });
    assert.equal(nonFunction.allProjectsListed, false);
    assert.equal(nonFunction.queueSnapshots[0].snapshot.quotaWait, false);

    const listed = await collectSupervisorSnapshot(home, {
      now: () => Number.POSITIVE_INFINITY,
      openForge: async () => makeForge({
        async listIssues() {
          return {
            not: 'an array',
          };
        },
      }),
    });
    assert.equal(listed.allProjectsListed, false);
    assert.equal(Number.isFinite(Date.parse(listed.queueSnapshots[0].snapshot.at)), true);

    const good = await collectSupervisorSnapshot(home, {
      now: () => 1_700_000_000_000,
      openForge: async () => ({
        async listIssues() {
          return [
            null,
            ['nope'],
            { number: Number.NaN, title: 'bad', body: '', labels: ['ss:go'], state: 'open' },
            { number: Number.POSITIVE_INFINITY, title: 'inf', body: '', labels: [], state: 'open' },
            {
              number: 3,
              title: Symbol('title'),
              body: Object.create(null),
              labels: 'ss:go',
              state: 1,
            },
            {
              number: 4,
              title: '  Closed title  ',
              body: Symbol('body'),
              labels: Object.create(null),
              state: 'closed',
            },
            {
              number: 10,
              title: 'Active',
              body: 'Files: runtime/snapshot.ts\n',
              labels: ['ss:wip', Symbol('label'), { bad: true }],
              state: 'open',
            },
            {
              number: 11,
              title: 'Candidate',
              body: 'Files: docs/guide.md\n',
              labels: ['enhancement'],
              state: 'open',
            },
          ];
        },
        async checks() {
          return [{ name: 'ci', status: 'completed', conclusion: 'failure' }];
        },
      }),
    });
    assert.equal(good.allProjectsListed, true);
    assert.deepEqual(good.openIssues, [10, 11]);
    assert.deepEqual(good.closedIssues, [4]);
    assert.equal(good.closedIssueTitles[4], 'Closed title');
    assert.equal(good.activeLanes[0].title, 'Active');
    assert.deepEqual(good.activeLanes[0].files, ['runtime/snapshot.ts']);
    assert.equal(good.candidates.some((row) => row.number === 11), true);
    assert.equal(good.candidates.some((row) => row.number === 3), false);
    assert.equal(openSupervisorInbox(home).pending().some((entry) => entry.issue === 99), false);

    const savedStages = await readLaneStages(home);
    assert.equal(Object.getPrototypeOf(savedStages), null);
    assert.equal(Object.hasOwn(savedStages, '__proto__'), false);
    assert.equal(Object.hasOwn(savedStages, 'constructor'), false);
    assert.equal(Object.hasOwn(savedStages, 'prototype'), false);
    assert.equal(typeof savedStages['acme__widget:1'].signature, 'string');
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('formatActiveLaneNextCheck and formatQueueStatus tolerate malformed lane and candidate fields', () => {
  assert.equal(formatActiveLaneNextCheck(null), 'monitor lane progress');
  assert.equal(formatActiveLaneNextCheck(undefined), 'monitor lane progress');
  assert.equal(formatActiveLaneNextCheck(Object.create(null)), 'monitor lane progress');
  assert.equal(
    formatActiveLaneNextCheck({ stalled: true, stalledMs: Symbol('ms'), stage: Symbol('stage'), pr: Object.create(null) }),
    'inspect stall (1m) and escalate or unblock',
  );
  assert.equal(
    formatActiveLaneNextCheck({ ciPhase: 'green', pr: Symbol('pr'), stage: Object.create(null) }),
    'review/merge PR',
  );
  assert.equal(formatActiveLaneNextCheck({ ciPhase: 'green', pr: 0, stage: 'implement' }), 'review/merge PR');
  assert.equal(formatActiveLaneNextCheck({ ciPhase: 'red' }), 'check failing CI logs and fix');
  assert.equal(formatActiveLaneNextCheck({ stage: 'implement' }), 'monitor implement');

  assert.equal(formatQueueStatus(null), undefined);
  assert.equal(formatQueueStatus(undefined), undefined);
  assert.equal(formatQueueStatus(Symbol('snap')), undefined);
  assert.equal(formatQueueStatus(Object.create(null)), undefined);

  const malformed = formatQueueStatus({
    allLanesIdle: false,
    idleLanes: Symbol('idle'),
    queuedRtGoCount: Object.create(null),
    goCount: Number.NaN,
    activeLanes: Object.create(null),
    candidates: Symbol('candidates'),
  });
  assert.equal(malformed, undefined);

  const text = formatQueueStatus({
    allLanesIdle: true,
    idleLanes: Number.POSITIVE_INFINITY,
    queuedRtGoCount: Number.NaN,
    goCount: 0,
    activeLanes: [
      null,
      {
        repo: Symbol('repo'),
        laneId: Object.create(null),
        issue: Symbol('issue'),
        title: Symbol('title'),
        files: Object.create(null),
        stage: Symbol('stage'),
        pr: Symbol('pr'),
        ciPhase: Object.create(null),
        stalled: true,
        stalledMs: Number.NaN,
      },
      {
        repo: 'acme/widget',
        laneId: '1',
        issue: 10,
        title: 'Busy',
        files: ['a.ts', Symbol('file')],
        stage: 'implement',
      },
    ],
    candidates: [
      null,
      {
        repo: Symbol('repo'),
        number: Object.create(null),
        title: Symbol('title'),
        labels: Object.create(null),
        files: [Symbol('file'), 'docs/guide.md'],
        dependencies: Object.create(null),
      },
      {
        repo: 'acme/widget',
        number: 11,
        title: 'Candidate',
        labels: ['bug', Symbol('label')],
        files: ['docs/guide.md'],
        dependencies: 'needs #1',
      },
    ],
  });
  assert.equal(typeof text, 'string');
  assert.equal(text.includes('NaN'), false);
  assert.equal(text.includes('Infinity'), false);
  assert.equal(text.includes('Symbol('), false);
  assert.match(text, /The ss:go queue is empty and all 1 lane\(s\) are idle/);
  assert.match(text, /inspect stall \(1m\)/);
  assert.match(text, /acme\/widget 1: #10 Busy \| Files: a\.ts/);
  assert.match(text, /acme\/widget #11 \[bug\] Candidate/);
  assert.match(text, /Files: docs\/guide.md/);
  assert.match(text, /Dependencies: needs #1/);

  const capped = formatQueueStatus({
    allLanesIdle: false,
    idleLanes: 5,
    goCount: 1,
    queuedRtGoCount: 0,
    activeLanes: [
      { repo: 'acme/widget', laneId: 'lane-1', issue: 10, title: 'Busy', files: ['a.ts'] },
    ],
    candidates: [],
  });
  assert.match(capped, /up to 3 new ss:go issue\(s\) \(cap 3 per wake\)/);
  assert.match(capped, /\(none\)/);
});
