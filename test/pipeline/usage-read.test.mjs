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

test('isoWeekKey rejects non-Date and invalid Date inputs', () => {
  assert.equal(isoWeekKey(new Date('2026-01-15T12:00:00Z')), '2026-W03');
  for (const bad of [new Date('invalid'), new Date(Number.NaN), null, undefined, '2026-01-15', 0, Number.NaN]) {
    assert.throws(() => isoWeekKey(/** @type {any} */ (bad)), TypeError);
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
  for (const bad of [null, undefined, 1, '', '   ', '\n', 'bad\rkey', 'a\u0000b', ' \t ', { toString: () => '2026-03-01' }]) {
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
  for (const bad of [new Date('invalid'), new Date(Number.NaN), null, undefined, '2026-01-15', 0]) {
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
