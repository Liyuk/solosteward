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

test('isoWeekKey falls back to current date for invalid Date inputs', () => {
  const expected = isoWeekKey(new Date());
  assert.match(expected, /^\d{4}-W\d{2}$/);
  assert.equal(isoWeekKey(new Date('invalid')), expected);
  assert.equal(isoWeekKey(/** @type {any} */ (null)), expected);
  assert.equal(isoWeekKey(/** @type {any} */ ('2026-01-15')), expected);
  assert.equal(isoWeekKey(new Date('2026-01-15T12:00:00Z')), '2026-W03');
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

test('parseWeeklyUsageResetKey and readWeeklyUsage sanitize multiline keys and blank overrides', async (t) => {
  assert.equal(parseWeeklyUsageResetKey({ resetsAt: ' 2026-06-01\r\nT00:00Z\n ' }), '2026-06-01 T00:00Z');
  assert.equal(
    parseWeeklyUsageResetKey({ plan: { weeklyLimit: { resetAt: '  line1\r\n\nline2  ' } } }),
    'line1 line2',
  );
  assert.equal(parseWeeklyUsageResetKey({ resetsAt: ' \r\n\t ' }), null);

  const at = new Date('2026-01-15T12:00:00Z');
  assert.equal(weeklyUsagePauseWindowKey({ resetsAt: '  \n  ' }, at), '2026-W03');

  const layout = pinLayout(t);
  const blankOverrideWithPercent = await readWeeklyUsage({
    ...layout,
    usagePauseAt: at,
    usagePauseWindowKey: '  \r\n  ',
    usagePercent: async () => 10,
  });
  assert.equal(blankOverrideWithPercent.windowKey, '2026-W03');

  const multilineOverride = await readWeeklyUsage({
    ...layout,
    usagePauseAt: at,
    usagePauseWindowKey: '  win\r\nkey\n ',
    usagePercent: async () => 10,
  });
  assert.equal(multilineOverride.windowKey, 'win key');

  const blankOverrideWithSpawn = await readWeeklyUsage({
    ...layout,
    usagePauseAt: at,
    usagePauseWindowKey: '   ',
    usageSpawn: usageSpawnFromJson(JSON.stringify({ usedPercent: 25, resetsAt: ' 2026-02-01\nUTC ' })),
  });
  assert.equal(blankOverrideWithSpawn.percent, 25);
  assert.equal(blankOverrideWithSpawn.windowKey, '2026-02-01 UTC');
});

test('syncUsagePauseJournal falls back on blank windowKey, collapses newlines, and writes null for invalid percent', (t) => {
  const layout = pinLayout(t);
  const expectedKey = isoWeekKey(new Date());

  syncUsagePauseJournal(layout.workspace, '  \r\n  ', true, Number.NaN);
  assert.equal(openInbox(layout.workspace).row('usage_pause:'), undefined);
  const fallbackRow = openInbox(layout.workspace).row(usagePauseJournalId(expectedKey));
  assert.ok(fallbackRow);
  assert.deepEqual(fallbackRow.body, { percent: null, window: expectedKey });

  syncUsagePauseJournal(layout.workspace, ' 2026-03-01\r\nnext ', true, -5);
  const cleanRow = openInbox(layout.workspace).row(usagePauseJournalId('2026-03-01 next'));
  assert.ok(cleanRow);
  assert.deepEqual(cleanRow.body, { percent: null, window: '2026-03-01 next' });

  syncUsagePauseJournal(layout.workspace, '2026-03-01 next', false, Number.POSITIVE_INFINITY);
  const resumeRow = openInbox(layout.workspace).row(usageResumeJournalId('2026-03-01 next'));
  assert.ok(resumeRow);
  assert.deepEqual(resumeRow.body, { percent: null, window: '2026-03-01 next' });
});

test('formatPollCycleLine guards invalid Date, eligibleCount, and claimedIssue', () => {
  const usage = { percent: 15, windowKey: '2026-W03' };
  const invalidDateLine = formatPollCycleLine(new Date('invalid'), 1, 5, usage, false, 90);
  assert.match(invalidDateLine, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z eligible=1 claim=5 usage=15%$/);

  const nullDateLine = formatPollCycleLine(/** @type {any} */ (null), 1, 5, usage, false, 90);
  assert.match(nullDateLine, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z eligible=1 claim=5 usage=15%$/);

  const at = new Date('2026-01-15T12:00:00.000Z');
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