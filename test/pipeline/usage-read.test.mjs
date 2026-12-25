import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Writable } from 'node:stream';
import test from 'node:test';

import { openInbox } from '../../runtime/inbox.ts';
import {
  describeWeeklyUsageUnknown,
  formatPollCycleLine,
  isoWeekKey,
  parseWeeklyUsagePercent,
  parseWeeklyUsageResetKey,
  readWeeklyUsage,
  readWeeklyUsagePercent,
  runLoop,
  usagePauseJournalId,
  usageResumeJournalId,
  usageShouldPause,
  weeklyUsagePauseReason,
  weeklyUsagePauseWindowKey,
} from '../../runtime/pipeline.ts';
import { syncUsagePauseJournal } from '../../runtime/pipeline/usage.ts';

const SETTINGS = {
  version: 1,
  e2e: { command: 'node scripts/run-tests.mjs', timeoutMs: 600000, checkName: 'e2e' },
  roles: {
    implementer: { mode: 'dispatch', harness: 'grok', model: 'composer-2.5' },
    reviewer: { mode: 'dispatch', harness: 'grok', model: 'composer-2.5' },
    fixer: { mode: 'dispatch', harness: 'grok', model: 'composer-2.5' },
  },
  limits: {
    usageCap: 100000,
    acceptanceRounds: 3,
    reviewTimeoutMs: 600000,
    localCheckMs: 600000,
    pollMs: 300000,
    cycleDeadlineMs: 3600000,
    maxTurns: 8,
    usagePausePercent: 90,
  },
  merge: { autoPaths: [], testGlobs: ['test/**'], safetyPaths: [], requiredChecks: ['check'] },
  upgrade: { follow: false },
};

function captureStream() {
  const chunks = [];
  const stream = new Writable({
    write(chunk, _enc, cb) {
      chunks.push(String(chunk));
      cb();
    },
  });
  return { stream, text: () => chunks.join('') };
}

function usageSpawnFromJson(json) {
  return (_command, args, _options) => {
    assert.deepEqual(args, ['usage', '--json']);
    return {
      on(event, fn) {
        if (event === 'close') fn(0, null);
      },
      stdout: {
        on(event, fn) {
          if (event === 'data') fn(Buffer.from(json));
        },
      },
    };
  };
}

function pinLayout(t) {
  const workspace = mkdtempSync(join(tmpdir(), 'rt-usage-ws-'));
  const install = mkdtempSync(join(tmpdir(), 'rt-usage-pin-'));
  mkdirSync(join(install, 'bin'), { recursive: true });
  const entryPath = join(install, 'bin', 'roundtable');
  writeFileSync(entryPath, '#!/usr/bin/env node\n');
  const grokBin = mkdtempSync(join(tmpdir(), 'rt-grok-bin-'));
  const grok = join(grokBin, 'grok');
  writeFileSync(grok, '#!/bin/sh\nexit 0\n');
  chmodSync(grok, 0o755);
  mkdirSync(join(workspace, '.roundtable'), { recursive: true });
  writeFileSync(join(workspace, '.roundtable', 'settings.json'), JSON.stringify(SETTINGS));
  t.after(() => {
    rmSync(workspace, { recursive: true, force: true });
    rmSync(install, { recursive: true, force: true });
    rmSync(grokBin, { recursive: true, force: true });
  });
  return { workspace, entryPath, pathEntries: [grokBin] };
}

test('parseWeeklyUsagePercent reads grok 2.0.13 usedPercent and legacy plan.weeklyLimit.percent', () => {
  assert.equal(parseWeeklyUsagePercent({ usedPercent: 24.07, plan: 'Super' }), 24.07);
  assert.equal(parseWeeklyUsagePercent({ plan: { weeklyLimit: { percent: 42 } } }), 42);
  assert.equal(parseWeeklyUsagePercent({ plan: { weeklyLimit: { percent: 42 } }, usedPercent: 10 }), 10);
});

test('weeklyUsagePauseWindowKey accepts top-level resetsAt before legacy nested fields', () => {
  assert.equal(weeklyUsagePauseWindowKey({ resetsAt: '2026-06-01' }), '2026-06-01');
  assert.equal(
    weeklyUsagePauseWindowKey({ plan: { weeklyLimit: { resetAt: '2026-01-07' } } }),
    '2026-01-07',
  );
});

test('garbage usage JSON pauses with a stderr reason', async (t) => {
  const layout = pinLayout(t);
  const stderr = captureStream();
  const percent = await readWeeklyUsage({
    ...layout,
    stderr: stderr.stream,
    usageSpawn: usageSpawnFromJson('not-json'),
  });
  assert.equal(percent.percent, null);
  assert.ok(usageShouldPause(percent.percent, 90));
  assert.match(stderr.text(), /^solosteward: grok usage JSON invalid/);
});

test('stale usage_pause with percent null does not block claim once usage reads below threshold', async (t) => {
  const layout = pinLayout(t);
  const windowKey = isoWeekKey(new Date('2026-01-15T12:00:00Z'));
  const inbox = openInbox(layout.workspace);
  inbox.append({
    id: usagePauseJournalId(windowKey),
    kind: 'usage_pause',
    body: { percent: null, window: windowKey },
  });
  const forge = {
    listOpenIssues: async () => [
      { number: 3, body: 'Requirement: #2\nExpected: x\nTest: test/pipeline/usage-read.test.mjs', labels: ['rt:go'] },
      { number: 2, body: 'root', labels: ['rt:requirement'] },
    ],
    getIssue: async (n) => (n === 2 ? { number: 2, body: 'root', labels: ['rt:requirement'] } : null),
    addComment: async () => {},
  };
  const stdout = captureStream();
  const claimIssue = { value: null };
  await runLoop({
    ...layout,
    settings: SETTINGS,
    forge,
    stdout: stdout.stream,
    usagePauseWindowKey: windowKey,
    usagePauseAt: new Date('2026-01-15T12:00:00Z'),
    usagePercent: async () => 12,
    claimIssue,
    native: { run: async () => { throw new Error('must not run role'); } },
  });
  assert.equal(claimIssue.value, 3);
  assert.ok(openInbox(layout.workspace).row(usageResumeJournalId(windowKey)));
  assert.match(stdout.text(), /claim=3 usage=12%/);
});

test('formatPollCycleLine shape for idle paused and claimed cycles', () => {
  const at = new Date('2026-01-15T12:00:00.000Z');
  const usage = { percent: 24.07, windowKey: '2026-W03' };
  assert.equal(
    formatPollCycleLine(at, 2, null, usage, false, 90),
    '2026-01-15T12:00:00.000Z eligible=2 claim=idle usage=24.07%',
  );
  assert.equal(
    formatPollCycleLine(at, 1, null, { percent: null, windowKey: 'w' }, true, 90),
    '2026-01-15T12:00:00.000Z eligible=1 claim=idle usage=paused (weekly limit unknown)',
  );
  assert.equal(describeWeeklyUsageUnknown('missing_percent'), 'grok usage JSON missing weekly percent');
});

test('readWeeklyUsage spawn uses --json and parses grok 2.0.13 payload', async (t) => {
  const layout = pinLayout(t);
  const json = JSON.stringify({ usedPercent: 44.5, plan: 'Super', weeklyResetAt: '2026-02-01' });
  const snapshot = await readWeeklyUsage({
    ...layout,
    usageSpawn: usageSpawnFromJson(json),
  });
  assert.equal(snapshot.percent, 44.5);
  assert.equal(snapshot.windowKey, '2026-02-01');
});

test('parseWeeklyUsagePercent rejects arrays, non-plain objects, inherited keys, non-finite, and negatives', () => {
  assert.equal(parseWeeklyUsagePercent(Object.assign([], { usedPercent: 10 })), null);
  assert.equal(parseWeeklyUsagePercent({ plan: Object.assign([], { weeklyLimit: { percent: 10 } }) }), null);
  assert.equal(parseWeeklyUsagePercent({ plan: { weeklyLimit: Object.assign([], { percent: 10 }) } }), null);

  assert.equal(parseWeeklyUsagePercent(Object.assign(new Date(), { usedPercent: 10 })), null);
  assert.equal(parseWeeklyUsagePercent({ plan: Object.assign(new Map(), { weeklyLimit: { percent: 10 } }) }), null);
  assert.equal(parseWeeklyUsagePercent({ plan: { weeklyLimit: Object.assign(new Set(), { percent: 10 }) } }), null);

  assert.equal(parseWeeklyUsagePercent(Object.create({ usedPercent: 10 })), null);
  assert.equal(parseWeeklyUsagePercent({ plan: Object.create({ weeklyLimit: { percent: 10 } }) }), null);
  assert.equal(parseWeeklyUsagePercent({ plan: { weeklyLimit: Object.create({ percent: 10 }) } }), null);

  for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, -0.01, -10]) {
    assert.equal(parseWeeklyUsagePercent({ usedPercent: bad }), null);
    assert.equal(parseWeeklyUsagePercent({ plan: { weeklyLimit: { percent: bad } } }), null);
    assert.equal(parseWeeklyUsagePercent({ usedPercent: bad, plan: { weeklyLimit: { percent: 42 } } }), 42);
  }

  assert.equal(parseWeeklyUsagePercent({ usedPercent: 0 }), 0);
  const nullProto = Object.create(null);
  nullProto.usedPercent = 15.5;
  assert.equal(parseWeeklyUsagePercent(nullProto), 15.5);
});

test('parseWeeklyUsageResetKey rejects arrays and inherited keys', () => {
  assert.equal(parseWeeklyUsageResetKey(Object.assign([], { resetsAt: '2026-06-01' })), null);
  assert.equal(parseWeeklyUsageResetKey({ plan: Object.assign([], { weeklyLimit: { resetAt: '2026-06-01' } }) }), null);
  assert.equal(parseWeeklyUsageResetKey({ plan: { weeklyLimit: Object.assign([], { resetAt: '2026-06-01' }) } }), null);

  assert.equal(parseWeeklyUsageResetKey(Object.create({ resetsAt: '2026-06-01' })), null);
  assert.equal(parseWeeklyUsageResetKey({ plan: Object.create({ weeklyLimit: { resetAt: '2026-06-01' } }) }), null);
  assert.equal(parseWeeklyUsageResetKey({ plan: { weeklyLimit: Object.create({ resetAt: '2026-06-01' }) } }), null);

  const nullProto = Object.create(null);
  nullProto.resetsAt = ' 2026-07-01 ';
  assert.equal(parseWeeklyUsageResetKey(nullProto), '2026-07-01');
});

test('usageShouldPause fails closed for null, non-finite, or negative percent and non-finite threshold', () => {
  assert.equal(usageShouldPause(null, 90), true);
  assert.equal(usageShouldPause(Number.NaN, 90), true);
  assert.equal(usageShouldPause(Number.POSITIVE_INFINITY, 90), true);
  assert.equal(usageShouldPause(Number.NEGATIVE_INFINITY, 90), true);
  assert.equal(usageShouldPause(-1, 90), true);

  assert.equal(usageShouldPause(10, Number.NaN), true);
  assert.equal(usageShouldPause(10, Number.POSITIVE_INFINITY), true);
  assert.equal(usageShouldPause(10, Number.NEGATIVE_INFINITY), true);

  assert.equal(usageShouldPause(0, 90), false);
  assert.equal(usageShouldPause(89.9, 90), false);
  assert.equal(usageShouldPause(90, 90), true);
  assert.equal(usageShouldPause(95, 90), true);
});

test('readWeeklyUsage normalizes non-finite and negative ctx.usagePercent results to null', async (t) => {
  const layout = pinLayout(t);
  for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, -1]) {
    const snap = await readWeeklyUsage({
      ...layout,
      usagePercent: async () => bad,
    });
    assert.equal(snap.percent, null);
    assert.equal(usageShouldPause(snap.percent, 90), true);
  }
  const zeroSnap = await readWeeklyUsage({
    ...layout,
    usagePercent: async () => 0,
  });
  assert.equal(zeroSnap.percent, 0);
  const validSnap = await readWeeklyUsage({
    ...layout,
    usagePercent: async () => 33.3,
  });
  assert.equal(validSnap.percent, 33.3);
});

test('isoWeekKey guards non-Date and invalid Date inputs without NaN-WNaN', () => {
  assert.equal(isoWeekKey(new Date('2026-01-15T12:00:00Z')), '2026-W03');
  const throwing = new Date('2026-01-15T12:00:00Z');
  throwing.getTime = () => {
    throw new Error('getTime');
  };
  const yearThrow = new Date('2026-01-15T12:00:00Z');
  yearThrow.getFullYear = () => {
    throw new Error('year');
  };
  for (const bad of [
    new Date('invalid'),
    new Date(Number.NaN),
    throwing,
    yearThrow,
    null,
    undefined,
    '2026-01-15',
    0,
    Number.NaN,
    Symbol('week'),
    Object.create(null),
  ]) {
    const key = isoWeekKey(/** @type {any} */ (bad));
    assert.equal(key, '0000-W00');
    assert.doesNotMatch(key, /NaN/);
  }
});

test('weeklyUsagePauseReason guards invalid percent and non-finite threshold', () => {
  for (const bad of [null, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, -5]) {
    assert.equal(weeklyUsagePauseReason(bad, 90, false), 'unknown');
    assert.equal(weeklyUsagePauseReason(bad, 90, true), 'paused (weekly limit unknown)');
  }
  assert.equal(weeklyUsagePauseReason(0, 90, false), '0%');
  assert.equal(weeklyUsagePauseReason(50, 90, false), '50%');
  assert.equal(weeklyUsagePauseReason(50, 90, true), 'paused (50%)');
  assert.equal(weeklyUsagePauseReason(92, 90, true), 'paused (92% >= 90%)');
  for (const badThreshold of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
    assert.equal(weeklyUsagePauseReason(92, badThreshold, true), 'paused (92%)');
  }
});

test('parseWeeklyUsageResetKey rejects control-character and whitespace-only keys', () => {
  assert.equal(parseWeeklyUsageResetKey(null), null);
  assert.equal(parseWeeklyUsageResetKey('2026-06-01'), null);
  assert.equal(parseWeeklyUsageResetKey(1), null);
  assert.equal(parseWeeklyUsageResetKey({ resetsAt: '  2026-06-01  ' }), '2026-06-01');
  assert.equal(parseWeeklyUsageResetKey({ resetsAt: '   ' }), null);
  for (const bad of ['\n', ' \r\n ', '2026\u0000', 'ok\u007f', '\t', '  win\r\nkey ']) {
    assert.equal(parseWeeklyUsageResetKey({ resetsAt: bad }), null);
    assert.equal(parseWeeklyUsageResetKey({ plan: { weeklyLimit: { resetAt: bad } } }), null);
    assert.equal(parseWeeklyUsageResetKey({ weeklyResetAt: bad, plan: { weeklyLimit: { resetAt: '2026-08-01' } } }), '2026-08-01');
  }
  const at = new Date('2026-01-15T12:00:00Z');
  assert.equal(weeklyUsagePauseWindowKey({ resetsAt: '  \n  ' }, at), '2026-W03');
  assert.equal(weeklyUsagePauseWindowKey({ resetsAt: '  2026-06-01  ' }, at), '2026-06-01');
});

test('syncUsagePauseJournal rejects invalid windowKey and nulls invalid percent', (t) => {
  const layout = pinLayout(t);
  for (const bad of [null, undefined, 1, '', '   ', '\n', 'bad\rkey', 'a\u0000b', ' \t ', { toString: () => '2026-03-01' }, Symbol('week'), Object.create(null)]) {
    assert.throws(
      () => syncUsagePauseJournal(layout.workspace, /** @type {any} */ (bad), true, 10),
      TypeError,
    );
  }
  assert.equal(openInbox(layout.workspace).rows().length, 0);

  syncUsagePauseJournal(layout.workspace, '  2026-03-01  ', true, Number.NaN);
  const row = openInbox(layout.workspace).row(usagePauseJournalId('2026-03-01'));
  assert.ok(row);
  assert.deepEqual(row.body, { percent: null, window: '2026-03-01' });

  syncUsagePauseJournal(layout.workspace, '2026-03-01', false, Number.POSITIVE_INFINITY);
  const resumeRow = openInbox(layout.workspace).row(usageResumeJournalId('2026-03-01'));
  assert.ok(resumeRow);
  assert.deepEqual(resumeRow.body, { percent: null, window: '2026-03-01' });
});

test('formatPollCycleLine rejects invalid Date and tolerates malformed usage', () => {
  const usage = { percent: 15, windowKey: '2026-W03' };
  const at = new Date('2026-01-15T12:00:00.000Z');
  const throwingTime = new Date('2026-01-15T12:00:00.000Z');
  throwingTime.getTime = () => {
    throw new Error('getTime');
  };
  const throwingIso = new Date('2026-01-15T12:00:00.000Z');
  throwingIso.toISOString = () => {
    throw new RangeError('iso');
  };
  for (const bad of [new Date('invalid'), new Date(Number.NaN), throwingTime, throwingIso, null, undefined, '2026-01-15', 0, Symbol('at'), Object.create(null)]) {
    assert.throws(
      () => formatPollCycleLine(/** @type {any} */ (bad), 1, 5, usage, false, 90),
      TypeError,
    );
  }
  for (const malformed of [null, undefined, 'usage', 4, [], { windowKey: 'w' }, { percent: Number.NaN }, { percent: Number.POSITIVE_INFINITY }]) {
    assert.equal(
      formatPollCycleLine(at, 1, null, /** @type {any} */ (malformed), false, 90),
      '2026-01-15T12:00:00.000Z eligible=1 claim=idle usage=unknown',
    );
    assert.equal(
      formatPollCycleLine(at, 1, null, /** @type {any} */ (malformed), true, Number.NaN),
      '2026-01-15T12:00:00.000Z eligible=1 claim=idle usage=paused (weekly limit unknown)',
    );
    assert.doesNotMatch(
      formatPollCycleLine(at, 1, null, /** @type {any} */ (malformed), true, Number.POSITIVE_INFINITY),
      /NaN|Infinity/,
    );
  }

  for (const badCount of [-3, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
    assert.equal(
      formatPollCycleLine(at, badCount, 42, usage, false, 90),
      '2026-01-15T12:00:00.000Z eligible=0 claim=42 usage=15%',
    );
  }
  assert.equal(
    formatPollCycleLine(at, 2.9, 42, usage, false, 90),
    '2026-01-15T12:00:00.000Z eligible=2 claim=42 usage=15%',
  );

  for (const badClaim of [null, 0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, Number.MAX_SAFE_INTEGER + 1]) {
    assert.equal(
      formatPollCycleLine(at, 1, badClaim, usage, false, 90),
      '2026-01-15T12:00:00.000Z eligible=1 claim=idle usage=15%',
    );
  }
});

test('readWeeklyUsage rejects non-plain context and ignores invalid pause window keys', async (t) => {
  for (const bad of [null, undefined, 'ctx', 1, [], new Date(), Object.create({ usagePercent: async () => 1 })]) {
    await assert.rejects(() => readWeeklyUsage(/** @type {any} */ (bad)), TypeError);
  }

  const at = new Date('2026-01-15T12:00:00Z');
  const nullProto = Object.create(null);
  nullProto.usagePercent = async () => 7;
  nullProto.usagePauseAt = at;
  const nullProtoSnap = await readWeeklyUsage(nullProto);
  assert.equal(nullProtoSnap.percent, 7);
  assert.equal(nullProtoSnap.windowKey, '2026-W03');

  const layout = pinLayout(t);
  for (const bad of ['10', {}, true, undefined, Number.NaN, -2]) {
    const snap = await readWeeklyUsage({
      ...layout,
      usagePauseAt: at,
      usagePercent: async () => bad,
    });
    assert.equal(snap.percent, null);
  }

  for (const badKey of ['', '   ', '\n', 'win\u0000dow', 'a\u007f', '\tkey', 12]) {
    const snap = await readWeeklyUsage({
      ...layout,
      usagePauseAt: at,
      usagePauseWindowKey: /** @type {any} */ (badKey),
      usagePercent: async () => 10,
    });
    assert.equal(snap.percent, 10);
    assert.equal(snap.windowKey, '2026-W03');
  }

  const trimmed = await readWeeklyUsage({
    ...layout,
    usagePauseAt: at,
    usagePauseWindowKey: '  2026-custom  ',
    usagePercent: async () => 10,
  });
  assert.equal(trimmed.windowKey, '2026-custom');
});

test('readWeeklyUsage treats non-function usageSpawn as missing and nullish child as spawn failure', async (t) => {
  const layout = pinLayout(t);
  const stderr = captureStream();
  const missing = await readWeeklyUsage({
    ...layout,
    stderr: stderr.stream,
    usageSpawn: /** @type {any} */ ({}),
  });
  assert.equal(missing.percent, null);
  assert.match(stderr.text(), /no grok usage spawn configured/);

  for (const child of [null, undefined, 1, 'child']) {
    const err = captureStream();
    const snap = await readWeeklyUsage({
      ...layout,
      stderr: err.stream,
      usageSpawn: () => child,
    });
    assert.equal(snap.percent, null);
    assert.match(err.text(), /grok usage spawn failed/);
  }
});

test('journal ids do not throw on Symbol, null-prototype, or non-string window keys', () => {
  assert.equal(usagePauseJournalId('2026-W03'), 'usage_pause:2026-W03');
  assert.equal(usageResumeJournalId('2026-W03'), 'usage_resume:2026-W03');
  assert.equal(usagePauseJournalId('  spaced  '), 'usage_pause:  spaced  ');
  const hostile = {
    toString() {
      throw new Error('toString');
    },
    valueOf() {
      throw new Error('valueOf');
    },
  };
  for (const bad of [Symbol('week'), Object.create(null), hostile, 12, null, undefined, true]) {
    assert.equal(usagePauseJournalId(/** @type {any} */ (bad)), 'usage_pause:');
    assert.equal(usageResumeJournalId(/** @type {any} */ (bad)), 'usage_resume:');
  }
});

test('weeklyUsagePauseWindowKey ignores invalid dates and hostile usage payloads', () => {
  const at = new Date('2026-01-15T12:00:00Z');
  assert.equal(weeklyUsagePauseWindowKey(null, at), '2026-W03');
  assert.equal(weeklyUsagePauseWindowKey(Symbol('usage'), new Date('invalid')), '0000-W00');
  assert.equal(weeklyUsagePauseWindowKey(Object.create(null), new Date(Number.NaN)), '0000-W00');
  assert.equal(
    weeklyUsagePauseWindowKey({ resetsAt: '2026-06-01' }, /** @type {any} */ (Symbol('at'))),
    '2026-06-01',
  );
  const throwing = {};
  Object.defineProperty(throwing, 'resetsAt', {
    get() {
      throw new Error('resetsAt');
    },
  });
  Object.defineProperty(throwing, 'plan', {
    get() {
      throw new Error('plan');
    },
  });
  assert.equal(weeklyUsagePauseWindowKey(throwing, at), '2026-W03');
});

test('parseWeeklyUsage helpers ignore throwing getters, sparse arrays, Symbol, and null-prototype holes', () => {
  const boom = () => {
    throw new Error('getter');
  };
  const percentRoot = {};
  Object.defineProperty(percentRoot, 'usedPercent', { get: boom });
  percentRoot.plan = { weeklyLimit: { percent: 18 } };
  assert.equal(parseWeeklyUsagePercent(percentRoot), 18);

  const percentPlan = { usedPercent: Number.NaN };
  Object.defineProperty(percentPlan, 'plan', { get: boom });
  assert.equal(parseWeeklyUsagePercent(percentPlan), null);

  const percentLimit = { plan: {} };
  Object.defineProperty(percentLimit.plan, 'weeklyLimit', { get: boom });
  assert.equal(parseWeeklyUsagePercent(percentLimit), null);

  const nestedPercent = { plan: { weeklyLimit: {} } };
  Object.defineProperty(nestedPercent.plan.weeklyLimit, 'percent', { get: boom });
  assert.equal(parseWeeklyUsagePercent(nestedPercent), null);

  const resetRoot = {};
  Object.defineProperty(resetRoot, 'resetsAt', { get: boom });
  resetRoot.plan = { weeklyLimit: { resetAt: '2026-09-01' } };
  assert.equal(parseWeeklyUsageResetKey(resetRoot), '2026-09-01');

  const resetPlan = {};
  Object.defineProperty(resetPlan, 'plan', { get: boom });
  assert.equal(parseWeeklyUsageResetKey(resetPlan), null);

  const resetLimit = { plan: {} };
  Object.defineProperty(resetLimit.plan, 'weeklyLimit', { get: boom });
  assert.equal(parseWeeklyUsageResetKey(resetLimit), null);

  const nestedReset = { plan: { weeklyLimit: {} } };
  Object.defineProperty(nestedReset.plan.weeklyLimit, 'weeklyReset', { get: boom });
  assert.equal(parseWeeklyUsageResetKey(nestedReset), null);

  const sparse = [];
  sparse.length = 1_000_000_000;
  Object.defineProperty(sparse, '1', { get: boom });
  assert.equal(parseWeeklyUsagePercent(sparse), null);
  assert.equal(parseWeeklyUsageResetKey(sparse), null);
  assert.equal(parseWeeklyUsagePercent(Symbol('usage')), null);
  assert.equal(parseWeeklyUsageResetKey(Symbol('usage')), null);
  assert.equal(parseWeeklyUsagePercent(Object.create(null)), null);
  assert.equal(parseWeeklyUsageResetKey(Object.create(null)), null);

  const nullPlan = Object.create(null);
  const nullLimit = Object.create(null);
  nullLimit.percent = 9;
  nullLimit.resetAt = '2026-04-01';
  nullPlan.weeklyLimit = nullLimit;
  const nullRoot = Object.create(null);
  nullRoot.plan = nullPlan;
  assert.equal(parseWeeklyUsagePercent(nullRoot), 9);
  assert.equal(parseWeeklyUsageResetKey(nullRoot), '2026-04-01');

  const inherited = Object.create({ usedPercent: 77, resetsAt: '2026-05-01' });
  assert.equal(parseWeeklyUsagePercent(inherited), null);
  assert.equal(parseWeeklyUsageResetKey(inherited), null);
});

test('pause helpers fail closed for Symbol and null-prototype inputs', () => {
  for (const bad of [Symbol('pct'), Object.create(null), { valueOf() { throw new Error('valueOf'); } }]) {
    assert.equal(usageShouldPause(/** @type {any} */ (bad), 90), true);
    assert.equal(usageShouldPause(10, /** @type {any} */ (bad)), true);
    assert.equal(weeklyUsagePauseReason(/** @type {any} */ (bad), 90, false), 'unknown');
    assert.equal(weeklyUsagePauseReason(/** @type {any} */ (bad), 90, true), 'paused (weekly limit unknown)');
    assert.equal(weeklyUsagePauseReason(40, /** @type {any} */ (bad), true), 'paused (40%)');
    assert.doesNotMatch(weeklyUsagePauseReason(40, /** @type {any} */ (bad), false), /NaN|Symbol/);
  }
  assert.equal(describeWeeklyUsageUnknown(/** @type {any} */ (Symbol('reason'))), 'grok usage JSON missing weekly percent');
  assert.equal(describeWeeklyUsageUnknown(/** @type {any} */ (Object.create(null))), 'grok usage JSON missing weekly percent');
});

test('readWeeklyUsage guards throwing getters, NUL workspace, sparse path entries, and hostile spawn output', async (t) => {
  const layout = pinLayout(t);
  const at = new Date('2026-01-15T12:00:00Z');
  const boom = () => {
    throw new Error('getter');
  };

  const throwingCtx = {
    ...layout,
    usagePauseWindowKey: '2026-custom',
    usagePercent: async () => 6,
  };
  Object.defineProperty(throwingCtx, 'usagePauseAt', { get: boom });
  Object.defineProperty(throwingCtx, 'pathEntries', { get: boom });
  Object.defineProperty(throwingCtx, 'usageSpawn', { get: boom });
  Object.defineProperty(throwingCtx, 'stderr', { get: boom });
  const throwingSnap = await readWeeklyUsage(throwingCtx);
  assert.equal(throwingSnap.percent, 6);
  assert.equal(throwingSnap.windowKey, '2026-custom');

  const inherited = Object.create({ usagePercent: async () => 99, usagePauseWindowKey: 'inherited' });
  inherited.workspace = layout.workspace;
  inherited.usagePercent = async () => 4;
  inherited.usagePauseAt = at;
  await assert.rejects(() => readWeeklyUsage(inherited), TypeError);

  const nulSnap = await readWeeklyUsage({
    ...layout,
    workspace: `${layout.workspace}\0`,
    usagePauseAt: at,
    usagePercent: async () => 8,
  });
  assert.equal(nulSnap.percent, 8);

  let spawned = false;
  const nulErr = captureStream();
  const nulSpawn = await readWeeklyUsage({
    ...layout,
    workspace: `${layout.workspace}\0`,
    stderr: nulErr.stream,
    usageSpawn: () => {
      spawned = true;
      return null;
    },
  });
  assert.equal(spawned, false);
  assert.equal(nulSpawn.percent, null);
  assert.match(nulErr.text(), /grok usage spawn failed/);

  const dirs = [];
  dirs.length = 1_000_000_000;
  Object.defineProperty(dirs, '0', { value: layout.pathEntries[0] });
  Object.defineProperty(dirs, '2', { get: boom });
  dirs[4] = 'bad\0dir';
  const sparseSnap = await readWeeklyUsage({
    ...layout,
    pathEntries: dirs,
    usageSpawn: usageSpawnFromJson(JSON.stringify({ usedPercent: 21, resetsAt: '2026-03-03' })),
  });
  assert.equal(sparseSnap.percent, 21);
  assert.equal(sparseSnap.windowKey, '2026-03-03');

  for (const badEntries of [Symbol('path'), Object.create(null), { 0: layout.pathEntries[0] }]) {
    const err = captureStream();
    const snap = await readWeeklyUsage({
      ...layout,
      pathEntries: /** @type {any} */ (badEntries),
      stderr: err.stream,
      usageSpawn: () => {
        throw new Error('must not spawn');
      },
    });
    assert.equal(snap.percent, null);
    assert.match(err.text(), /grok not found on PATH/);
  }

  const nonCallable = await readWeeklyUsage({
    ...layout,
    usagePercent: /** @type {any} */ ({ not: 'callable' }),
    stderr: { write: Symbol('write') },
    usageSpawn: /** @type {any} */ (Object.create(null)),
  });
  assert.equal(nonCallable.percent, null);

  const throwingWrite = await readWeeklyUsage({
    ...layout,
    stderr: {
      write() {
        throw new Error('write');
      },
    },
    usageSpawn: () => {
      throw new Error('spawn');
    },
  });
  assert.equal(throwingWrite.percent, null);

  const rejected = await readWeeklyUsage({
    ...layout,
    usagePauseAt: at,
    usagePercent: async () => {
      throw new Error('usage');
    },
  });
  assert.equal(rejected.percent, null);
  assert.equal(rejected.windowKey, '2026-W03');

  const symbolPercent = await readWeeklyUsage({
    ...layout,
    usagePercent: async () => /** @type {any} */ (Symbol('pct')),
  });
  assert.equal(symbolPercent.percent, null);
  assert.equal(await readWeeklyUsagePercent({
    ...layout,
    usagePercent: async () => 13,
  }), 13);
  await assert.rejects(() => readWeeklyUsagePercent(/** @type {any} */ (Symbol('ctx'))), TypeError);

  const stdoutThrow = {
    on(event, fn) {
      if (event === 'close') fn(0);
    },
    get stdout() {
      throw new Error('stdout');
    },
  };
  const onThrow = {
    on() {
      throw new Error('register');
    },
  };
  const evilChunk = {
    toString() {
      throw new Error('chunk');
    },
  };
  const mixed = {
    on(event, fn) {
      if (event === 'close') fn(0);
    },
    stdout: {
      on(event, fn) {
        if (event !== 'data') return;
        fn(Symbol('chunk'));
        fn(Object.create(null));
        fn(evilChunk);
        fn(Buffer.from(JSON.stringify({ usedPercent: 17, weeklyResetAt: '2026-05-05' })));
      },
    },
  };
  for (const child of [Symbol('child'), Object.create(null), { on: 'nope' }, { get on() { throw new Error('on'); } }, stdoutThrow, onThrow]) {
    const err = captureStream();
    const snap = await Promise.race([
      readWeeklyUsage({
        ...layout,
        stderr: err.stream,
        usageSpawn: () => child,
      }),
      new Promise((_, reject) => setTimeout(() => reject(new Error('hung')), 500)),
    ]);
    assert.equal(snap.percent, null);
    assert.match(err.text(), /grok usage spawn failed|grok usage failed or returned empty output/);
  }
  const mixedSnap = await readWeeklyUsage({
    ...layout,
    usageSpawn: () => mixed,
  });
  assert.equal(mixedSnap.percent, 17);
  assert.equal(mixedSnap.windowKey, '2026-05-05');
});

test('syncUsagePauseJournal guards NUL workspace, hostile window keys, and malformed inbox rows', (t) => {
  const layout = pinLayout(t);
  for (const bad of [Symbol('ws'), Object.create(null), '', '   ', `${layout.workspace}\0`, null]) {
    assert.throws(
      () => syncUsagePauseJournal(/** @type {any} */ (bad), '2026-W03', true, 10),
      TypeError,
    );
  }
  assert.equal(openInbox(layout.workspace).rows().length, 0);

  syncUsagePauseJournal(layout.workspace, '2026-W03', /** @type {any} */ (Symbol('paused')), /** @type {any} */ (Symbol('pct')));
  const paused = openInbox(layout.workspace).row(usagePauseJournalId('2026-W03'));
  assert.ok(paused);
  assert.equal(paused.body.percent, null);

  const inboxFile = join(layout.workspace, '.roundtable', 'state', 'inbox.jsonl');
  writeFileSync(inboxFile, '{"type":"not-a-row"}\n');
  assert.doesNotThrow(() => syncUsagePauseJournal(layout.workspace, '2026-W09', true, 3));

  writeFileSync(
    inboxFile,
    [
      JSON.stringify({ type: 'row', id: 'note:1', kind: 'note', body: {}, at: 1 }),
      JSON.stringify({
        type: 'row',
        id: 'usage_pause:2026-W11',
        kind: 'usage_pause',
        body: { percent: 1, window: '2026-W11' },
        at: 2,
      }),
      JSON.stringify({ type: 'row', id: 'usage_pause:', kind: 'usage_pause', body: {}, at: 3 }),
    ].join('\n') + '\n',
  );
  syncUsagePauseJournal(layout.workspace, '2026-W11', false, 2);
  assert.ok(openInbox(layout.workspace).row(usageResumeJournalId('2026-W11')));
  assert.equal(openInbox(layout.workspace).row(usageResumeJournalId('')), undefined);
});

test('formatPollCycleLine guards Symbol, null-prototype, throwing, and inherited usage fields', () => {
  const at = new Date('2026-01-15T12:00:00.000Z');
  const usage = { percent: 15, windowKey: '2026-W03' };
  assert.equal(
    formatPollCycleLine(at, /** @type {any} */ (Symbol('n')), /** @type {any} */ (Object.create(null)), usage, false, /** @type {any} */ (Symbol('t'))),
    '2026-01-15T12:00:00.000Z eligible=0 claim=idle usage=15%',
  );
  assert.equal(
    formatPollCycleLine(at, /** @type {any} */ (Object.create(null)), /** @type {any} */ (Symbol('issue')), usage, true, /** @type {any} */ (Object.create(null))),
    '2026-01-15T12:00:00.000Z eligible=0 claim=idle usage=paused (15%)',
  );

  const throwing = { windowKey: 'w' };
  Object.defineProperty(throwing, 'percent', {
    get() {
      throw new Error('percent');
    },
  });
  assert.equal(
    formatPollCycleLine(at, 1, null, /** @type {any} */ (throwing), false, 90),
    '2026-01-15T12:00:00.000Z eligible=1 claim=idle usage=unknown',
  );

  const inherited = Object.create({ percent: 80 });
  inherited.windowKey = 'w';
  assert.equal(
    formatPollCycleLine(at, 1, null, inherited, false, 90),
    '2026-01-15T12:00:00.000Z eligible=1 claim=idle usage=unknown',
  );

  const nullProto = Object.create(null);
  nullProto.percent = 12;
  nullProto.windowKey = 'w';
  assert.equal(
    formatPollCycleLine(at, 1, 7, nullProto, false, 90),
    '2026-01-15T12:00:00.000Z eligible=1 claim=7 usage=12%',
  );
});

