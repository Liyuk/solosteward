import test from 'node:test';
import assert from 'node:assert/strict';
import { PARSERS, parseUsage, sumUsage } from '../../runtime/usage-parse.ts';

const jsonl = (...events) => events.map((e) => JSON.stringify(e)).join('\n');

test('codex: turn.completed usage is summed across turns', () => {
  const output = jsonl(
    { type: 'thread.started', thread_id: 't1' },
    { type: 'turn.completed', usage: { input_tokens: 100, cached_input_tokens: 40, output_tokens: 7 } },
    { type: 'item.completed', item: { type: 'agent_message', text: 'hi' } },
    { type: 'turn.completed', usage: { input_tokens: 50, cached_input_tokens: 0, output_tokens: 3 } },
  );
  assert.deepEqual(parseUsage('codex', output), { inputTokens: 150, cachedInputTokens: 40, outputTokens: 10 });
});

test('codex: a fixture without usage returns null', () => {
  assert.equal(parseUsage('codex', jsonl({ type: 'thread.started', thread_id: 't1' }, { type: 'turn.failed' })), null);
});

test('pi: assistant message_end usage is summed; cacheRead maps to cachedInputTokens', () => {
  const output = jsonl(
    { type: 'message_end', message: { role: 'assistant', usage: { input: 120, output: 9, cacheRead: 30, cacheWrite: 0, totalTokens: 159 } } },
    { type: 'message_end', message: { role: 'assistant', usage: { input: 5, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 6 } } },
  );
  assert.deepEqual(parseUsage('pi', output), { inputTokens: 125, cachedInputTokens: 30, outputTokens: 10 });
});

test('pi: plain text output without usage returns null', () => {
  assert.equal(parseUsage('pi', 'Hello from pi\nno json here'), null);
  assert.equal(parseUsage('pi', jsonl({ type: 'message_end', message: { role: 'user' } })), null);
});

test('unknown harness returns null', () => {
  assert.equal(parseUsage('host-agent', jsonl({ type: 'turn.completed', usage: { input_tokens: 1, cached_input_tokens: 0, output_tokens: 1 } })), null);
});

test('codex: non-object or array usage payloads are ignored', () => {
  const malformedOnly = jsonl(
    { type: 'turn.completed', usage: true },
    { type: 'turn.completed', usage: 'none' },
    { type: 'turn.completed', usage: 1 },
    { type: 'turn.completed', usage: null },
    { type: 'turn.completed', usage: [] },
    { type: 'turn.completed', usage: [10, 20, 30] },
  );
  assert.equal(parseUsage('codex', malformedOnly), null);

  const mixed = jsonl(
    { type: 'turn.completed', usage: 'bad' },
    { type: 'turn.completed', usage: [] },
    { type: 'turn.completed', usage: { input_tokens: 40, cached_input_tokens: 10, output_tokens: 5 } },
  );
  assert.deepEqual(parseUsage('codex', mixed), { inputTokens: 40, cachedInputTokens: 10, outputTokens: 5 });
});

test('pi: non-object or array usage payloads are ignored', () => {
  const malformedOnly = jsonl(
    { type: 'message_end', message: { role: 'assistant', usage: true } },
    { type: 'message_end', message: { role: 'assistant', usage: 'none' } },
    { type: 'message_end', message: { role: 'assistant', usage: 1 } },
    { type: 'message_end', message: { role: 'assistant', usage: null } },
    { type: 'message_end', message: { role: 'assistant', usage: [] } },
    { type: 'message_end', message: { role: 'assistant', usage: [1, 2, 3] } },
  );
  assert.equal(parseUsage('pi', malformedOnly), null);

  const mixed = jsonl(
    { type: 'message_end', message: { role: 'assistant', usage: true } },
    { type: 'message_end', message: { role: 'assistant', usage: [5] } },
    { type: 'message_end', message: { role: 'assistant', usage: { input: 25, cacheRead: 5, output: 3 } } },
  );
  assert.deepEqual(parseUsage('pi', mixed), { inputTokens: 25, cachedInputTokens: 5, outputTokens: 3 });
});

test('codex: non-numeric, negative, and null token fields are treated as 0', () => {
  const output = jsonl(
    { type: 'turn.completed', usage: { input_tokens: '100', cached_input_tokens: -5, output_tokens: true } },
    { type: 'turn.completed', usage: { input_tokens: null, cached_input_tokens: {}, output_tokens: [1] } },
    { type: 'turn.completed', usage: { input_tokens: 50, cached_input_tokens: 12, output_tokens: 8 } },
  );
  assert.deepEqual(parseUsage('codex', output), { inputTokens: 50, cachedInputTokens: 12, outputTokens: 8 });
});

test('pi: non-numeric, negative, and null token fields are treated as 0', () => {
  const output = jsonl(
    { type: 'message_end', message: { role: 'assistant', usage: { input: '100', cacheRead: -10, output: false } } },
    { type: 'message_end', message: { role: 'assistant', usage: { input: null, output: 4 } } },
    { type: 'message_end', message: { role: 'assistant', usage: { input: 30, cacheRead: 7, output: 2 } } },
  );
  assert.deepEqual(parseUsage('pi', output), { inputTokens: 30, cachedInputTokens: 7, outputTokens: 6 });
});

test('null and undefined output return null', () => {
  for (const harness of ['codex', 'pi', 'host-agent']) {
    assert.equal(parseUsage(harness, null), null);
    assert.equal(parseUsage(harness, undefined), null);
  }
});

test('non-object or array events and pi message payloads are ignored', () => {
  const nonObjectEvents = jsonl(null, [], [1, 2], 'turn.completed', 42, true);
  assert.equal(parseUsage('codex', nonObjectEvents), null);
  assert.equal(parseUsage('pi', nonObjectEvents), null);

  const malformedMessages = jsonl(
    { type: 'message_end', message: null },
    { type: 'message_end', message: [] },
    { type: 'message_end', message: 'assistant' },
    { type: 'message_end', message: 123 },
    { type: 'message_end', message: true },
  );
  assert.equal(parseUsage('pi', malformedMessages), null);
});

test('parseUsage returns null for non-string harness without coercing or throwing', () => {
  const output = jsonl({ type: 'turn.completed', usage: { input_tokens: 1, cached_input_tokens: 0, output_tokens: 1 } });
  const harnesses = [
    ['codex'],
    { toString: null },
    { toString() { return 'codex'; } },
    Object.create(null),
    Symbol('codex'),
  ];
  for (const harness of harnesses) {
    assert.equal(parseUsage(harness, output), null);
    assert.equal(parseUsage(harness, Buffer.from(output, 'utf8')), null);
  }
});

test('parseUsage returns null for non-string non-Buffer output and still parses string and Buffer output', () => {
  const codex = jsonl({ type: 'turn.completed', usage: { input_tokens: 4, cached_input_tokens: 1, output_tokens: 2 } });
  const pi = jsonl({ type: 'message_end', message: { role: 'assistant', usage: { input: 6, cacheRead: 2, output: 1 } } });
  const badOutputs = [
    12,
    { type: 'turn.completed', usage: { input_tokens: 4 } },
    Object.create(null),
    Symbol('output'),
    { toString: null },
  ];
  for (const output of badOutputs) {
    assert.equal(parseUsage('codex', output), null);
    assert.equal(parseUsage('pi', output), null);
  }
  assert.deepEqual(parseUsage('codex', codex), { inputTokens: 4, cachedInputTokens: 1, outputTokens: 2 });
  assert.deepEqual(parseUsage('codex', Buffer.from(codex, 'utf8')), { inputTokens: 4, cachedInputTokens: 1, outputTokens: 2 });
  assert.deepEqual(parseUsage('pi', pi), { inputTokens: 6, cachedInputTokens: 2, outputTokens: 1 });
  assert.deepEqual(parseUsage('pi', Buffer.from(pi, 'utf8')), { inputTokens: 6, cachedInputTokens: 2, outputTokens: 1 });
});

test('sumUsage returns zeroed totals for non-array usages or non-plain-object fields', () => {
  const zero = { inputTokens: 0, cachedInputTokens: 0, outputTokens: 0 };
  const fields = { input: 'input', cached: 'cached', output: 'output' };
  const usages = [{ input: 9, cached: 3, output: 1 }];
  for (const badUsages of [null, undefined, { input: 9, cached: 3, output: 1 }, 'usage', 1, true, Symbol('usages')]) {
    assert.deepEqual(sumUsage(badUsages, fields), zero);
  }
  for (const badFields of [null, undefined, ['input', 'cached', 'output'], 'input', 1, true, Symbol('fields')]) {
    assert.deepEqual(sumUsage(usages, badFields), zero);
  }
});

test('sumUsage skips non-plain-object rows and treats non-string or blank field names as 0', () => {
  const fields = { input: 'input', cached: 'cached', output: 'output' };
  assert.deepEqual(sumUsage([
    null,
    undefined,
    1,
    'row',
    true,
    Symbol('row'),
    [],
    [4, 1, 2],
    { input: 4, cached: 1, output: 2 },
  ], fields), { inputTokens: 4, cachedInputTokens: 1, outputTokens: 2 });

  const row = { input: 8, cached: 2, output: 3, '': 99, '   ': 77 };
  assert.deepEqual(sumUsage([row], { input: '', cached: 'cached', output: 'output' }), {
    inputTokens: 0, cachedInputTokens: 2, outputTokens: 3,
  });
  assert.deepEqual(sumUsage([row], { input: '   ', cached: '\n', output: '\t' }), {
    inputTokens: 0, cachedInputTokens: 0, outputTokens: 0,
  });
  assert.deepEqual(sumUsage([row], { input: 1, cached: null, output: undefined }), {
    inputTokens: 0, cachedInputTokens: 0, outputTokens: 0,
  });
  assert.deepEqual(sumUsage([row], { input: Symbol('input'), cached: false, output: 'output' }), {
    inputTokens: 0, cachedInputTokens: 0, outputTokens: 3,
  });
});

test('sumUsage ignores inherited properties and invalid numbers (string, NaN, Infinity, negative)', () => {
  const protoUsage = Object.assign(Object.create({ input: 999, cached: 888, output: 777 }), {
    input: 10,
  });
  const result = sumUsage(
    [
      protoUsage,
      { input: '10', cached: NaN, output: Infinity },
      { input: -5, cached: -Infinity, output: '20' },
      { input: 5, cached: 3, output: 2 },
    ],
    { input: 'input', cached: 'cached', output: 'output' },
  );
  // A custom prototype is not a plain object, so its own fields do not count.
  assert.deepEqual(result, { inputTokens: 5, cachedInputTokens: 3, outputTokens: 2 });
});

function withPrototype(descriptors, fn) {
  const prior = new Map();
  for (const [key, descriptor] of Object.entries(descriptors)) {
    prior.set(key, Object.getOwnPropertyDescriptor(Object.prototype, key));
    Object.defineProperty(Object.prototype, key, { configurable: true, enumerable: false, ...descriptor });
  }
  try {
    return fn();
  } finally {
    for (const [key, desc] of prior) {
      if (desc) Object.defineProperty(Object.prototype, key, desc);
      else delete Object.prototype[key];
    }
  }
}

test('PARSERS is a frozen null-prototype map of codex and pi', () => {
  assert.equal(Object.getPrototypeOf(PARSERS), null);
  assert.equal(Object.isFrozen(PARSERS), true);
  assert.equal(Object.isExtensible(PARSERS), false);
  assert.deepEqual(Object.keys(PARSERS).sort(), ['codex', 'pi']);
  assert.equal(Object.hasOwn(PARSERS, 'toString'), false);
  assert.equal(Object.hasOwn(PARSERS, 'constructor'), false);
  assert.equal('toString' in PARSERS, false);
  assert.equal(typeof PARSERS.codex, 'function');
  assert.equal(typeof PARSERS.pi, 'function');
  assert.throws(() => { PARSERS.extra = () => null; }, TypeError);
  assert.equal(Object.hasOwn(PARSERS, 'extra'), false);
});

test('sumUsage rejects non-plain rows and fields but accepts null-prototype dictionaries', () => {
  const zero = { inputTokens: 0, cachedInputTokens: 0, outputTokens: 0 };
  const fields = { input: 'input', cached: 'cached', output: 'output' };
  class Usage {
    constructor() {
      this.input = 9;
      this.cached = 8;
      this.output = 7;
    }
  }
  const dated = new Date();
  dated.input = 9;
  dated.cached = 8;
  dated.output = 7;
  const boxed = Object(4);
  boxed.input = 9;
  boxed.cached = 8;
  boxed.output = 7;
  const rows = [
    new Usage(),
    dated,
    new Map([['input', 9], ['cached', 8], ['output', 7]]),
    new Set([9]),
    /input/,
    new Error('usage'),
    boxed,
    Object('9'),
    Object(false),
    () => 1,
  ];
  for (const row of rows) {
    assert.deepEqual(sumUsage([row], fields), zero);
  }
  for (const badFields of [
    new Usage(),
    dated,
    new Map(),
    new Set(),
    /x/,
    new Error('fields'),
    boxed,
    Object.create({ input: 'input', cached: 'cached', output: 'output' }),
  ]) {
    assert.deepEqual(sumUsage([{ input: 4, cached: 1, output: 2 }], badFields), zero);
  }

  const nullRow = Object.assign(Object.create(null), { input: 4, cached: 1, output: 2 });
  const nullFields = Object.assign(Object.create(null), fields);
  assert.deepEqual(sumUsage([nullRow], fields), { inputTokens: 4, cachedInputTokens: 1, outputTokens: 2 });
  assert.deepEqual(sumUsage([{ input: 4, cached: 1, output: 2 }], nullFields), { inputTokens: 4, cachedInputTokens: 1, outputTokens: 2 });
});

test('sumUsage snapshots field names and treats throwing getters and sparse rows as 0', () => {
  const fields = { input: 'input', cached: 'cached', output: 'output' };
  const sparse = [];
  sparse[2] = { input: 4, cached: 1, output: 2 };
  assert.deepEqual(sumUsage(sparse, fields), { inputTokens: 4, cachedInputTokens: 1, outputTokens: 2 });

  const throwing = [];
  Object.defineProperty(throwing, 0, {
    enumerable: true,
    configurable: true,
    get() { throw new Error('row'); },
  });
  Object.defineProperty(throwing, 1, {
    enumerable: false,
    configurable: true,
    get() { throw Symbol('row'); },
  });
  throwing[3] = { input: 3, cached: 1, output: 1 };
  assert.deepEqual(sumUsage(throwing, fields), { inputTokens: 3, cachedInputTokens: 1, outputTokens: 1 });

  const row = { cached: 2, output: 1 };
  Object.defineProperty(row, 'input', {
    enumerable: true,
    configurable: true,
    get() { throw new Error('input'); },
  });
  assert.deepEqual(sumUsage([row], fields), { inputTokens: 0, cachedInputTokens: 2, outputTokens: 1 });

  const badFields = { cached: 'cached', output: 'output' };
  Object.defineProperty(badFields, 'input', {
    enumerable: true,
    configurable: true,
    get() { throw new Error('fields.input'); },
  });
  Object.defineProperty(badFields, 'cached', {
    enumerable: true,
    configurable: true,
    get() { throw null; },
  });
  assert.deepEqual(sumUsage([{ input: 5, cached: 1, output: 2 }], badFields), {
    inputTokens: 0, cachedInputTokens: 0, outputTokens: 2,
  });

  const mutable = { input: 'input', cached: 'cached', output: 'output' };
  const mutating = {
    get input() {
      mutable.input = 'evil';
      mutable.cached = 'evil';
      mutable.output = 'evil';
      return 7;
    },
    cached: 2,
    output: 1,
  };
  assert.deepEqual(sumUsage([mutating, { input: 3, cached: 1, output: 1, evil: 99 }], mutable), {
    inputTokens: 10, cachedInputTokens: 3, outputTokens: 2,
  });

  const proxy = new Proxy([{ input: 9, cached: 1, output: 1 }, { input: 2, cached: 1, output: 1 }], {
    get(target, prop, receiver) {
      if (prop === '0') throw new Error('element');
      return Reflect.get(target, prop, receiver);
    },
  });
  assert.deepEqual(sumUsage(proxy, fields), { inputTokens: 2, cachedInputTokens: 1, outputTokens: 1 });
  const keysThrow = new Proxy([{ input: 1, cached: 1, output: 1 }], {
    ownKeys() { throw new Error('keys'); },
  });
  assert.deepEqual(sumUsage(keysThrow, fields), { inputTokens: 0, cachedInputTokens: 0, outputTokens: 0 });
});

test('sumUsage ignores prototype-inherited field names and token counts, including throwing getters', () => {
  const zero = { inputTokens: 0, cachedInputTokens: 0, outputTokens: 0 };
  const row = { input: 4, cached: 1, output: 2 };
  withPrototype({
    input: { get() { throw new Error('inherited input'); } },
    cached: { value: 'cached' },
    output: { value: 'output' },
  }, () => {
    assert.deepEqual(sumUsage([row], {}), zero);
  });
  withPrototype({
    input: { value: 999 },
    cached: { get() { throw Symbol('cached'); } },
    output: { value: 777 },
  }, () => {
    assert.deepEqual(sumUsage([{}], { input: 'input', cached: 'cached', output: 'output' }), zero);
    assert.deepEqual(sumUsage([{ input: 4 }], { input: 'input', cached: 'cached', output: 'output' }), {
      inputTokens: 4, cachedInputTokens: 0, outputTokens: 0,
    });
  });
});

test('parseUsage ignores inherited and throwing type, usage, message, and role', () => {
  const codex = jsonl({ type: 'turn.completed', usage: { input_tokens: 4, cached_input_tokens: 1, output_tokens: 2 } });
  const pi = jsonl({ type: 'message_end', message: { role: 'assistant', usage: { input: 6, cacheRead: 2, output: 1 } } });
  const counted = { inputTokens: 4, cachedInputTokens: 1, outputTokens: 2 };
  withPrototype({
    type: { value: 'turn.completed' },
    usage: { value: { input_tokens: 9, cached_input_tokens: 9, output_tokens: 9 } },
  }, () => {
    assert.equal(parseUsage('codex', jsonl({ usage: { input_tokens: 4, cached_input_tokens: 1, output_tokens: 2 } })), null);
    assert.equal(parseUsage('codex', jsonl({ type: 'turn.completed' })), null);
    assert.deepEqual(parseUsage('codex', codex), counted);
  });
  withPrototype({
    type: { get() { throw new Error('type'); } },
    usage: { get() { throw Symbol('usage'); } },
    message: { get() { throw null; } },
    role: { get() { throw new Error('role'); } },
  }, () => {
    assert.equal(parseUsage('codex', jsonl({ usage: { input_tokens: 1, cached_input_tokens: 0, output_tokens: 1 } })), null);
    assert.equal(parseUsage('codex', jsonl({ type: 'turn.completed' })), null);
    assert.equal(parseUsage('pi', jsonl({ type: 'message_end' })), null);
    assert.equal(parseUsage('pi', jsonl({ type: 'message_end', message: { usage: { input: 1, cacheRead: 0, output: 1 } } })), null);
    assert.deepEqual(parseUsage('codex', codex), counted);
    assert.deepEqual(parseUsage('pi', pi), { inputTokens: 6, cachedInputTokens: 2, outputTokens: 1 });
  });
  withPrototype({
    role: { value: 'assistant' },
    message: { value: { role: 'assistant', usage: { input: 9, cacheRead: 9, output: 9 } } },
  }, () => {
    assert.equal(parseUsage('pi', jsonl({ type: 'message_end', message: { usage: { input: 6, cacheRead: 2, output: 1 } } })), null);
    assert.equal(parseUsage('pi', jsonl({ type: 'message_end' })), null);
    assert.deepEqual(parseUsage('pi', pi), { inputTokens: 6, cachedInputTokens: 2, outputTokens: 1 });
  });
});

test('parseUsage returns null for a Buffer with an overridden or throwing toString', () => {
  const codex = jsonl({ type: 'turn.completed', usage: { input_tokens: 4, cached_input_tokens: 1, output_tokens: 2 } });
  const pi = jsonl({ type: 'message_end', message: { role: 'assistant', usage: { input: 6, cacheRead: 2, output: 1 } } });
  const throwing = Buffer.from(codex, 'utf8');
  Object.defineProperty(throwing, 'toString', {
    configurable: true,
    get() { throw new Error('toString'); },
  });
  assert.equal(parseUsage('codex', throwing), null);

  const overridden = Buffer.from(codex, 'utf8');
  overridden.toString = () => codex;
  assert.equal(parseUsage('codex', overridden), null);

  const throwsOnCall = Buffer.from(pi, 'utf8');
  throwsOnCall.toString = () => { throw Symbol('boom'); };
  assert.equal(parseUsage('pi', throwsOnCall), null);

  const original = Buffer.prototype.toString;
  Buffer.prototype.toString = function tampered() { throw new Error('prototype toString'); };
  try {
    assert.equal(parseUsage('codex', Buffer.from(codex, 'utf8')), null);
    assert.equal(parseUsage('pi', Buffer.from(pi, 'utf8')), null);
  } finally {
    Buffer.prototype.toString = original;
  }
  assert.deepEqual(parseUsage('codex', Buffer.from(codex, 'utf8')), { inputTokens: 4, cachedInputTokens: 1, outputTokens: 2 });
});
