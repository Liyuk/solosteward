import test from 'node:test';
import assert from 'node:assert/strict';
import { ADAPTERS, selectAdapter } from '../../runtime/agent-adapter.ts';
import { parseUsage } from '../../runtime/usage-parse.ts';

test('ADAPTERS.pi and ADAPTERS.codex expose parseUsage that matches the module function', () => {
  const output = JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 5, cached_input_tokens: 1, output_tokens: 2 } });
  for (const name of ['pi', 'codex']) {
    assert.equal(typeof selectAdapter(name).parseUsage, 'function');
    assert.deepEqual(ADAPTERS[name].parseUsage(output), parseUsage(name, output));
    assert.deepEqual(ADAPTERS[name].parseUsage('plain'), parseUsage(name, 'plain'));
  }
});
