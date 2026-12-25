import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import {
  agyErrorRetryable,
  collect,
  contextTokensFromUsage,
  createHarness,
  isQuotaExhausted,
  isTransientModelMiss,
  parseAgyUsage,
  parseHarnessStdout,
  parseSessionStdout,
  quotaDecision,
  roleUsage,
  runWithPolicy,
  shouldRetrySession,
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

const BAD_VALUES = [undefined, null, 1, true, false, 1n, Symbol('bad'), Object.create(null), [], {}, new Date()];

test('token helpers ignore non-objects, Symbols, negatives, and prototype keys', () => {
  for (const value of [undefined, null, 1, '12', true, Symbol('usage'), [], new Date()]) {
    assert.deepEqual(tokensFromUsage(value), { input: 0, output: 0, thinking: 0, cacheRead: 0, total: 0 });
    assert.equal(contextTokensFromUsage(value), 0);
    assert.deepEqual(roleUsage(value, false), { input: 0, output: 0, parseOk: false });
  }
  const inherited = Object.create({ input: 99, output_tokens: 40, total: 80 });
  inherited.thinking = 3;
  assert.deepEqual(tokensFromUsage(inherited), { input: 0, output: 0, thinking: 3, cacheRead: 0, total: 3 });
  const nullProto = Object.create(null);
  nullProto.input = 4;
  nullProto.output = 5;
  assert.equal(tokensFromUsage(nullProto).total, 9);
  assert.equal(contextTokensFromUsage(Object.create({ total: 40, input: 9 })), 0);
  assert.deepEqual(roleUsage(Object.create({ input: 8 }), true), { input: 0, output: 0, parseOk: true });
  assert.deepEqual(roleUsage(nullProto, true), { input: 4, output: 5, parseOk: true });
});

test('classifier and parser helpers do not throw on non-strings, Symbols, or prototype keys', () => {
  for (const value of BAD_VALUES) {
    assert.equal(agyErrorRetryable(value), false);
    assert.equal(isTransientModelMiss(value), false);
    assert.equal(isQuotaExhausted(value), false);
    assert.equal(parseHarnessStdout(value, value).result.status, 'error');
    const session = parseSessionStdout(value, value, value, value);
    assert.equal(session.ok, false);
    assert.equal(session.sessionId, null);
    assert.deepEqual(parseAgyUsage(value), {
      fiveHourRemaining: null,
      weeklyRemaining: null,
      fiveHourReset: null,
      weeklyReset: null,
    });
    assert.deepEqual(splitCommand(value, value), []);
  }
  assert.equal(isQuotaExhausted('HTTP 429'), true);
  assert.equal(isTransientModelMiss('model not found'), true);
  assert.equal(agyErrorRetryable('AGY_ERROR: {"retryable":true}'), true);

  const echoed = {
    runId: 'echo',
    status: 'ok',
    verdict: null,
    head: null,
    artifacts: [],
    evidence: ['kept'],
    usage: null,
  };
  const parsed = parseHarnessStdout(JSON.stringify(echoed), Symbol('stderr'));
  assert.equal(parsed.result.status, 'ok');
  assert.notEqual(parsed.result.runId, 'echo');

  const session = parseSessionStdout('plain text', '', Symbol('sid'), Number.NaN);
  assert.equal(session.ok, false);
  assert.equal(session.sessionId, null);
  const success = parseSessionStdout(JSON.stringify({ response: 'hi', session_id: 'own-id' }), '', 'fallback', 0);
  assert.equal(success.ok, true);
  assert.equal(success.sessionId, 'own-id');
  const inheritedId = Object.create({ session_id: 'proto-id', response: 'proto' });
  inheritedId.status = 'SUCCESS';
  assert.equal(parseSessionStdout(JSON.stringify(inheritedId), '', 'fallback', Number.POSITIVE_INFINITY).sessionId, 'fallback');
});

test('quotaDecision and splitCommand guard malformed probe, limits, now, and vars', () => {
  const limits = { fiveHourMin: 10, weeklyMin: 10 };
  for (const probe of BAD_VALUES) {
    assert.deepEqual(quotaDecision(probe, limits, Date.now()), { pause: false, until: null, reason: null });
  }
  const probe = {
    fiveHourRemaining: 5,
    weeklyRemaining: 5,
    fiveHourReset: '2026-01-02T00:00:00Z',
    weeklyReset: 'not-a-date',
  };
  assert.equal(quotaDecision(probe, Symbol('limits'), Number.NaN).pause, false);
  assert.equal(quotaDecision(probe, { fiveHourMin: Number.NaN, weeklyMin: -1 }, 0).pause, false);
  assert.equal(quotaDecision(probe, { fiveHourMin: 101, weeklyMin: 10 }, 0).pause, true);
  const inherited = Object.create({ fiveHourRemaining: 1, fiveHourReset: '2026-01-03T00:00:00Z' });
  inherited.weeklyRemaining = 80;
  const inheritedLimits = Object.create({ fiveHourMin: 90, weeklyMin: 90 });
  inheritedLimits.weeklyMin = 10;
  assert.equal(quotaDecision(inherited, inheritedLimits, Date.now()).pause, false);
  const unset = quotaDecision(probe, { fiveHourMin: Number.POSITIVE_INFINITY, weeklyMin: 0 }, Date.parse('2026-01-01T00:00:00Z'));
  assert.equal(unset.pause, true);
  assert.equal(unset.until, '2026-01-02T00:00:00Z');

  const blank = parseAgyUsage('id\tfive hour\t\tnot-a-date');
  assert.equal(blank.fiveHourRemaining, null);
  const invalidReset = parseAgyUsage('id\tweekly\t10%\tnot-a-date');
  assert.equal(invalidReset.weeklyRemaining, 10);
  assert.equal(invalidReset.weeklyReset, null);

  assert.deepEqual(splitCommand('cmd {model} {effort}', null), ['cmd']);
  assert.deepEqual(splitCommand('cmd {model}', { model: Symbol('m'), effort: 1 }), ['cmd']);
  assert.deepEqual(splitCommand('cmd {toString}', Object.create(null)), ['cmd']);
  assert.deepEqual(splitCommand('a\0b {model}', { model: 'x' }), []);
  const nullVars = Object.create(null);
  nullVars.model = 'owned';
  assert.deepEqual(splitCommand('cmd {model} {constructor}', nullVars), ['cmd', 'owned']);
});

test('collect guards spawn, command, args, options, malformed children, and non-Error throws', async () => {
  const badSpawn = await collect(null, 'cmd', [], {}, 5);
  assert.equal(badSpawn.code, 1);
  assert.match(badSpawn.stderr, /spawn must be a function/);

  let spawned = 0;
  const spawn = () => { spawned += 1; return fakeChild(); };
  for (const command of ['', '   ', 'a\0b', Symbol('cmd')]) {
    const collected = await collect(spawn, command, [], {}, 5);
    assert.equal(collected.code, 1);
  }
  for (const args of [null, 'args', ['ok', Symbol('a')], ['bad\0arg']]) {
    const collected = await collect(spawn, 'cmd', args, {}, 5);
    assert.equal(collected.code, 1);
  }
  assert.equal(spawned, 0);

  const optChild = fakeChild();
  const optPromise = collect(() => optChild, 'cmd', [], Symbol('opt'), 5);
  optChild.emit('close', 0);
  const symbolOpts = await optPromise;
  assert.equal(symbolOpts.code, 0);

  for (const thrown of [Symbol('boom'), Object.create(null), 1, null]) {
    const collected = await collect(() => { throw thrown; }, 'cmd', [], {}, 5);
    assert.equal(collected.code, 1);
    assert.equal(collected.stderr.includes('Cannot convert a Symbol'), false);
  }

  for (const child of [null, undefined, 1, Symbol('child'), { on: 'nope' }, Object.create(null)]) {
    const collected = await collect(() => child, 'cmd', [], {}, 5);
    assert.equal(collected.code, 1);
    assert.match(collected.stderr, /malformed child/);
  }

  const errorChild = fakeChild();
  const errorPromise = collect(() => errorChild, 'cmd', [], {}, 30);
  errorChild.emit('error', Symbol('err'));
  const errorCollected = await errorPromise;
  assert.equal(errorCollected.code, 1);
  assert.match(errorCollected.stderr, /Symbol\(err\)/);

  const nullProtoChild = fakeChild();
  const nullProtoPromise = collect(() => nullProtoChild, 'cmd', [], {}, 30);
  nullProtoChild.emit('error', Object.create(null));
  const nullProtoCollected = await nullProtoPromise;
  assert.equal(nullProtoCollected.code, 1);
  assert.match(nullProtoCollected.stderr, /Object/);

  const dataChild = fakeChild();
  const dataPromise = collect(() => dataChild, 'cmd', [], {}, 30);
  dataChild.stdout.emit('data', Symbol('chunk'));
  dataChild.emit('close', Number.NaN);
  const dataCollected = await dataPromise;
  assert.equal(dataCollected.code, 1);
  assert.equal(dataCollected.stdout, '');
});

test('shouldRetrySession and runWithPolicy guard malformed adapter, request, policy, and throws', async () => {
  for (const outcome of BAD_VALUES) assert.equal(shouldRetrySession(outcome), false);
  const inherited = Object.create({ retryable: true, ok: false });
  assert.equal(shouldRetrySession(inherited), false);
  const nullProto = Object.create(null);
  nullProto.retryable = true;
  assert.equal(shouldRetrySession(nullProto), true);
  assert.equal(shouldRetrySession({ ok: false, error: Symbol('e') }), false);
  assert.equal(shouldRetrySession({ ok: false, error: '429 rate limit' }), true);

  for (const adapter of [null, Symbol('a'), { name: 'x' }, Object.create(null)]) {
    const outcome = await runWithPolicy(adapter, null, null);
    assert.equal(outcome.result.status, 'error');
  }
  const request = {
    role: 'implementer',
    prompt: 'go',
    worktree: '/tmp',
    write: false,
    model: 'm',
    timeoutSec: 5,
  };
  const throwing = {
    name: 'throw',
    supportsJsonSchema: false,
    run() { throw Symbol('boom'); },
  };
  const thrown = await runWithPolicy(throwing, request, { failedRounds: 0 });
  assert.equal(thrown.result.status, 'error');
  assert.equal(thrown.result.evidence.join('\n').includes('Cannot convert a Symbol'), false);

  const malformed = {
    name: 'bad-outcome',
    supportsJsonSchema: false,
    run() { return { retryable: true, result: { status: 'error', evidence: 'nope' } }; },
  };
  const badOutcome = await runWithPolicy(malformed, request, { failedRounds: Number.NaN, fallbackModel: Symbol('fb') });
  assert.equal(badOutcome.result.status, 'error');

  let switches = 0;
  const okAdapter = {
    name: 'ok',
    supportsJsonSchema: false,
    async run() {
      return {
        result: {
          runId: 'r',
          status: 'ok',
          verdict: null,
          head: null,
          artifacts: [],
          evidence: [],
          usage: null,
        },
        retryable: false,
        tokens: { input: 1, output: 1, thinking: 0, cacheRead: 0, total: 2 },
      };
    },
  };
  const switched = await runWithPolicy(okAdapter, Symbol('req'), {
    failedRounds: '2',
    escalationModel: 'esc',
    fallbackChain: [null, { adapter: null, model: Symbol('m') }, { model: 'missing-adapter' }],
    onSwitch() { switches += 1; throw Object.create(null); },
  });
  assert.equal(switched.result.status, 'error');
  assert.equal(switches, 0);

  const policyProto = Object.create({ failedRounds: 9, escalationModel: 'inherited', fallbackModel: 'inherited-fb' });
  policyProto.failedRounds = 0;
  const kept = await runWithPolicy(okAdapter, request, policyProto);
  assert.equal(kept.result.status, 'ok');
  assert.equal(kept.effectiveModel, 'm');
  assert.equal(kept.effectiveHarness, 'ok');
});

test('createHarness adapters reject malformed input and per-request fields without TypeError', async () => {
  for (const input of [undefined, null, Symbol('in'), [], 'agy', 1]) {
    assert.throws(() => createHarness(input), (err) => {
      assert.equal(err instanceof TypeError, false);
      assert.equal(err instanceof RangeError, false);
      assert.match(err.message, /object input/);
      return true;
    });
  }
  assert.throws(() => createHarness({ role: Symbol('role'), spawn() {} }), /role object/);
  assert.throws(() => createHarness({ role: { harness: 'agy', model: 'm' }, spawn: Symbol('spawn') }), /spawn function/);
  assert.throws(() => createHarness({
    role: { harness: 'agy', model: 'm' },
    spawn() {},
    commandName: 'agy\0bin',
  }), /commandName/);
  assert.throws(() => createHarness({
    role: { harness: 'grok', model: 'm' },
    spawn() {},
    sensitivePaths: ['ok', Symbol('path')],
  }), /sensitivePaths/);
  assert.throws(() => createHarness({
    role: { harness: 'agy', model: 'm' },
    spawn() {},
    env: { PATH: Symbol('env') },
  }), /env/);
  assert.throws(() => createHarness({ role: { harness: Symbol('h') }, spawn() {} }), /unsupported harness/);
  assert.throws(() => createHarness({
    role: { harness: 'command', model: 'm', command: 'cmd\0' },
    spawn() {},
  }), /command template/);

  let spawned = 0;
  const agy = createHarness({
    role: Object.assign(Object.create(null), { harness: 'agy', model: 'm', effort: 'medium' }),
    spawn() {
      spawned += 1;
      const child = fakeChild();
      queueMicrotask(() => child.emit('close', 1));
      return child;
    },
    env: Object.assign(Object.create(null), { PATH: '/bin' }),
    commandName: 'agy-bin',
  });
  for (const request of [null, Symbol('req'), { prompt: 'p', model: 'm', worktree: '', timeoutSec: 1 }, { prompt: Symbol('p'), model: 'm', worktree: '/tmp', timeoutSec: 1 }]) {
    const outcome = await agy.run(request);
    assert.equal(outcome.result.status, 'error');
    const session = await agy.runSession(request);
    assert.equal(session.ok, false);
  }
  assert.equal(spawned, 0);
  assert.equal(await agy.usage(), null);
  spawned = 0;

  const command = createHarness({
    role: { harness: 'command', model: 'm', command: 'fake {model}' },
    spawn() { spawned += 1; throw Symbol('no-spawn'); },
  });
  const commandOutcome = await command.run({
    prompt: 'p\0',
    model: 'm',
    worktree: '/tmp',
    write: false,
    timeoutSec: Number.POSITIVE_INFINITY,
    role: 'implementer',
  });
  assert.equal(commandOutcome.result.status, 'error');
  const commandSession = await command.runSession({
    prompt: 'p',
    model: 'm',
    worktree: '/tmp',
    write: false,
    timeoutSec: 1,
    sessionId: Symbol('sid'),
  });
  assert.equal(commandSession.ok, false);
  assert.equal(spawned, 0);

  const grok = createHarness({
    role: { harness: 'grok', model: 'grok-test' },
    spawn() { throw Object.create(null); },
    native: { run() { throw Symbol('native'); } },
  });
  assert.equal(await grok.usage(), null);
  const grokOutcome = await grok.run({
    prompt: 'p',
    model: Symbol('model'),
    worktree: '/tmp',
    write: true,
    timeoutSec: 1,
    role: 'reviewer',
  });
  assert.equal(grokOutcome.result.status, 'error');
  assert.equal(grokOutcome.result.evidence.join('\n').includes('Cannot convert a Symbol'), false);
});
