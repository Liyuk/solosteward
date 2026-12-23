import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import {
  collect,
  contextTokensFromUsage,
  createHarness,
  parseAgyUsage,
  quotaDecision,
  splitCommand,
  tokensFromUsage,
} from '../../runtime/harness.ts';

test('collect appends solosteward timeout prefix to stderr on harness timeout', async () => {
  let killedWith = null;
  const stdout = new EventEmitter();
  const stderr = new EventEmitter();
  const child = new EventEmitter();
  child.stdout = stdout;
  child.stderr = stderr;
  child.kill = (signal) => {
    killedWith = signal;
  };

  const spawn = () => child;
  const promise = collect(spawn, 'fake-cli', [], {}, 1);
  stderr.emit('data', Buffer.from('partial stderr'));

  const collected = await promise;
  assert.equal(collected.code, 124);
  assert.equal(killedWith, 'SIGKILL');
  assert.equal(collected.stderr, 'partial stderr\nsolosteward: harness timed out');
  assert.equal(collected.stderr.includes('roundtable: harness timed out'), false);
});

function fakeChild() {
  const child = new EventEmitter();
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.kill = () => {};
  return child;
}

test('tokensFromUsage ignores negative and non-finite numbers', () => {
  const tokens = tokensFromUsage({
    input_tokens: -50,
    output_tokens: Number.NaN,
    thinking_tokens: Number.POSITIVE_INFINITY,
    cache_read_tokens: Number.NEGATIVE_INFINITY,
    total_tokens: -10,
  });
  assert.deepEqual(tokens, { input: 0, output: 0, thinking: 0, cacheRead: 0, total: 0 });

  const mixed = tokensFromUsage({
    input: 120,
    output: -5,
    thinking: 30,
    cacheRead: Number.NaN,
  });
  assert.deepEqual(mixed, { input: 120, output: 0, thinking: 30, cacheRead: 0, total: 150 });
});

test('contextTokensFromUsage ignores negative and non-finite fields', () => {
  assert.equal(contextTokensFromUsage(null), 0);
  assert.equal(contextTokensFromUsage({
    input: -10,
    output: Number.NaN,
    thinking: Number.POSITIVE_INFINITY,
    cacheRead: Number.NEGATIVE_INFINITY,
    total: -100,
  }), 0);
  assert.equal(contextTokensFromUsage({
    input: 100,
    output: -20,
    thinking: Number.NaN,
    cacheRead: 50,
    total: 120,
  }), 150);
  assert.equal(contextTokensFromUsage({
    input: 10,
    output: 10,
    thinking: 0,
    cacheRead: 0,
    total: 200,
  }), 200);
});

test('parseAgyUsage ignores blank, percent-only, and out-of-range percentages', () => {
  const text = [
    'id\tfive hour\t\t2026-01-01T01:00:00Z',
    'id\tweekly\t%\t2026-01-02T00:00:00Z',
    'id\tfive hour\t -1% \t2026-01-01T02:00:00Z',
    'id\tweekly\t101%\t2026-01-02T01:00:00Z',
  ].join('\n');
  assert.deepEqual(parseAgyUsage(text), {
    fiveHourRemaining: null,
    weeklyRemaining: null,
    fiveHourReset: null,
    weeklyReset: null,
  });

  const valid = [
    'id\tfive hour\t0%\t2026-01-01T03:00:00Z',
    'id\tweekly\t100%\t2026-01-07T00:00:00Z',
  ].join('\n');
  assert.deepEqual(parseAgyUsage(valid), {
    fiveHourRemaining: 0,
    weeklyRemaining: 100,
    fiveHourReset: '2026-01-01T03:00:00Z',
    weeklyReset: '2026-01-07T00:00:00Z',
  });
});

test('quotaDecision ignores unparseable reset timestamps when computing until', () => {
  const now = Date.parse('2026-01-01T00:00:00Z');
  const limits = { fiveHourMin: 10, weeklyMin: 10 };

  const onlyInvalid = quotaDecision({
    fiveHourRemaining: 5,
    weeklyRemaining: 5,
    fiveHourReset: 'not-a-date',
    weeklyReset: 'also-invalid',
  }, limits, now);
  assert.equal(onlyInvalid.pause, true);
  assert.equal(onlyInvalid.until, null);

  const invalidThenValid = quotaDecision({
    fiveHourRemaining: 5,
    weeklyRemaining: 5,
    fiveHourReset: 'not-a-date',
    weeklyReset: '2026-01-02T00:00:00Z',
  }, limits, now);
  assert.equal(invalidThenValid.pause, true);
  assert.equal(invalidThenValid.until, '2026-01-02T00:00:00Z');

  const validThenInvalid = quotaDecision({
    fiveHourRemaining: 5,
    weeklyRemaining: 5,
    fiveHourReset: '2026-01-01T05:00:00Z',
    weeklyReset: 'invalid',
  }, limits, now);
  assert.equal(validThenInvalid.pause, true);
  assert.equal(validThenInvalid.until, '2026-01-01T05:00:00Z');

  const pastValid = quotaDecision({
    fiveHourRemaining: 5,
    weeklyRemaining: null,
    fiveHourReset: '2025-12-31T23:00:00Z',
    weeklyReset: null,
  }, limits, now);
  assert.equal(pastValid.pause, true);
  assert.equal(pastValid.until, null);
});

test('splitCommand uses Object.hasOwn so prototype keys expand to empty string', () => {
  const args = splitCommand('cmd {model} {toString} {constructor} {hasOwnProperty} end', {
    model: 'my-model',
  });
  assert.deepEqual(args, ['cmd', 'my-model', 'end']);
});

test('collect clamps timeoutSec delay to [1000, 2147483647] ms', async () => {
  const origSetTimeout = globalThis.setTimeout;
  const delays = [];
  globalThis.setTimeout = (fn, ms, ...rest) => {
    delays.push(ms);
    return origSetTimeout(fn, 0, ...rest);
  };
  try {
    const cases = [
      [Number.NaN, 1000],
      [0, 1000],
      [-10, 1000],
      [Number.NEGATIVE_INFINITY, 1000],
      [0.2, 1000],
      [5, 5000],
      [Number.POSITIVE_INFINITY, 2_147_483_647],
      [1e10, 2_147_483_647],
    ];
    for (const [timeoutSec, expectedMs] of cases) {
      delays.length = 0;
      const child = fakeChild();
      const promise = collect(() => child, 'fake-cli', [], {}, timeoutSec);
      child.emit('close', 0);
      await promise;
      assert.equal(delays[0], expectedMs, `timeoutSec=${String(timeoutSec)}`);
    }
  } finally {
    globalThis.setTimeout = origSetTimeout;
  }
});

test('grokAdapter.usage returns null for non-finite usedPercent and clamps weeklyRemaining to [0, 100]', async () => {
  const makeAdapter = (stdout) => createHarness({
    role: { harness: 'grok', model: 'grok-test' },
    spawn: () => {
      const child = fakeChild();
      queueMicrotask(() => {
        child.stdout.emit('data', Buffer.from(stdout));
        child.emit('close', 0);
      });
      return child;
    },
  });

  // 1e309 parses to Infinity in JSON.parse
  assert.equal(await makeAdapter('{"usedPercent":1e309}').usage(), null);
  assert.equal(await makeAdapter('{"plan":{"weeklyLimit":{"percent":-1e309}}}').usage(), null);

  assert.deepEqual(await makeAdapter('{"usedPercent":-25}').usage(), {
    fiveHourRemaining: null,
    weeklyRemaining: 100,
    fiveHourReset: null,
    weeklyReset: null,
  });
  assert.deepEqual(await makeAdapter('{"usedPercent":140}').usage(), {
    fiveHourRemaining: null,
    weeklyRemaining: 0,
    fiveHourReset: null,
    weeklyReset: null,
  });
  assert.deepEqual(await makeAdapter('{"plan":{"weeklyLimit":{"percent":35,"reset":"2026-01-07T00:00:00Z"}}}').usage(), {
    fiveHourRemaining: null,
    weeklyRemaining: 65,
    fiveHourReset: null,
    weeklyReset: '2026-01-07T00:00:00Z',
  });
});
