import test from 'node:test';
import assert from 'node:assert/strict';
import { parseUsage, sumUsage } from '../../runtime/usage-parse.ts';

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
  assert.deepEqual(result, { inputTokens: 15, cachedInputTokens: 3, outputTokens: 2 });
});
