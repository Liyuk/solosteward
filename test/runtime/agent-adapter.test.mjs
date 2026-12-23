import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { ADAPTERS, childEnv, createAdapterLauncher, selectAdapter } from '../../runtime/agent-adapter.ts';

function fakeChild() {
  const child = new EventEmitter();
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  return child;
}

test('selectAdapter returns known adapters and rejects unknown or inherited names', () => {
  assert.equal(selectAdapter('pi'), ADAPTERS.pi);
  assert.equal(selectAdapter('codex'), ADAPTERS.codex);
  assert.throws(() => selectAdapter('unknown'), /unknown agent adapter: unknown/);
  assert.throws(() => selectAdapter('toString'), /unknown agent adapter: toString/);
  assert.throws(() => selectAdapter('constructor'), /unknown agent adapter: constructor/);
});

test('parseThreadId handles non-string/empty input, non-object JSONL, blank thread_id, trimming, and header fallback', () => {
  const parse = ADAPTERS.codex.parseThreadId;
  assert.equal(parse(null), null);
  assert.equal(parse(undefined), null);
  assert.equal(parse(123), null);
  assert.equal(parse({}), null);
  assert.equal(parse(''), null);

  const nonObjectJsonl = ['null', 'true', '42', '"hello"', '[]', '{not-json'].join('\n');
  assert.equal(parse(nonObjectJsonl), null);

  const skippedThenValid = [
    JSON.stringify({ type: 'thread.started', thread_id: '' }),
    JSON.stringify({ type: 'thread.started', thread_id: '   \t ' }),
    JSON.stringify({ type: 'thread.started', thread_id: 999 }),
    JSON.stringify({ type: 'thread.started', thread_id: '  tid-123  ' }),
    JSON.stringify({ type: 'thread.started', thread_id: 'tid-456' }),
  ].join('\n');
  assert.equal(parse(skippedThenValid), 'tid-123');

  const uuid = '12345678-1234-1234-1234-123456789abc';
  const blankThenHeader = [
    JSON.stringify({ type: 'thread.started', thread_id: '   ' }),
    `session id: ${uuid}`,
  ].join('\n');
  assert.equal(parse(blankThenHeader), uuid);
});

test('childEnv handles null/non-object input and strips GitHub and webhook secrets', () => {
  assert.deepEqual(childEnv(null), {});
  assert.deepEqual(childEnv('not-an-object'), {});
  assert.deepEqual(childEnv(42), {});
  assert.deepEqual(childEnv(false), {});

  const env = {
    PATH: '/usr/bin',
    HOME: '/tmp/home',
    GH_TOKEN: 'secret1',
    GITHUB_TOKEN: 'secret2',
    GITHUB_APP_KEY: 'secret3',
    RT_NOTIFY_WEBHOOK_URL: 'https://example.com/1',
    SS_NOTIFY_WEBHOOK_URL: 'https://example.com/2',
    SOLOSTEWARD_NOTIFY_WEBHOOK_TOKEN: 'secret4',
    SOLOSTEWARD_WEBHOOK_URL: 'https://example.com/3',
    ROUNDTABLE_WEBHOOK_SECRET: 'secret5',
    SOLOSTEWARD_HOME: '/tmp/ss',
    RT_MODE: 'dev',
  };
  assert.deepEqual(childEnv(env), {
    PATH: '/usr/bin',
    HOME: '/tmp/home',
    SOLOSTEWARD_HOME: '/tmp/ss',
    RT_MODE: 'dev',
  });
});

test('createAdapterLauncher validates adapter, command, spawnFn, and invocation mode', () => {
  const spawnFn = () => fakeChild();
  const validAdapter = { name: 'custom', buildArgs: () => ({ args: [], resume: 'none' }) };

  assert.throws(() => createAdapterLauncher({ adapter: null, command: 'cmd', spawnFn }), /adapter with buildArgs/);
  assert.throws(() => createAdapterLauncher({ adapter: 'bad', command: 'cmd', spawnFn }), /adapter with buildArgs/);
  assert.throws(() => createAdapterLauncher({ adapter: { name: 'bad' }, command: 'cmd', spawnFn }), /adapter with buildArgs/);
  assert.throws(() => createAdapterLauncher({ adapter: validAdapter, command: '', spawnFn }), /non-empty command/);
  assert.throws(() => createAdapterLauncher({ adapter: validAdapter, command: '   ', spawnFn }), /non-empty command/);
  assert.throws(() => createAdapterLauncher({ adapter: validAdapter, command: 123, spawnFn }), /non-empty command/);
  assert.throws(() => createAdapterLauncher({ adapter: validAdapter, command: 'cmd' }), /requires spawnFn/);
  assert.throws(
    () => createAdapterLauncher({
      adapter: { ...validAdapter, capabilities: { invocation: 'in-process' } },
      command: 'cmd',
      spawnFn,
    }),
    /in-process/,
  );
});

test('createAdapterLauncher rejects non-string or blank model when adapter.modelSelect is true', async () => {
  const launch = createAdapterLauncher({
    adapter: ADAPTERS.codex,
    command: 'codex',
    spawnFn: () => fakeChild(),
  });
  for (const model of ['', '   ', null, undefined, 123]) {
    await assert.rejects(
      () => launch({ workspace: '/tmp', prompt: 'hi', role: 'implementer', model }),
      /model required for codex/,
    );
  }
});

test('createAdapterLauncher skips usage recording for blank or invalid issue values', async () => {
  const invalidIssues = [undefined, '', '   ', 0, -5, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY];
  for (const issue of invalidIssues) {
    let recorded = 0;
    const launch = createAdapterLauncher({
      adapter: { name: 'custom', buildArgs: () => ({ args: [], resume: 'none' }) },
      command: 'custom',
      recordUsage: () => { recorded += 1; },
      spawnFn: () => {
        const child = fakeChild();
        queueMicrotask(() => child.emit('exit', 0));
        return child;
      },
    });
    const code = await launch({ workspace: '/tmp', prompt: 'hi', role: 'implementer', model: 'm', issue });
    assert.equal(code, 0);
    assert.equal(recorded, 0, `expected no usage recorded for issue=${String(issue)}`);
  }
});

test('createAdapterLauncher records usage for valid issue, clamps wallMs >= 0, and scrubs env', async () => {
  const originalNow = Date.now;
  let calls = 0;
  Date.now = () => {
    calls += 1;
    // First call is `started` (1000), second call jumps backwards (500).
    return calls === 1 ? 1000 : 500;
  };
  try {
    let spawnedEnv = null;
    const rows = [];
    const saved = [];
    const launch = createAdapterLauncher({
      adapter: ADAPTERS.codex,
      command: 'codex',
      env: {
        PATH: '/usr/bin',
        GH_TOKEN: 'secret',
        SOLOSTEWARD_WEBHOOK_URL: 'https://example.com',
        ROUNDTABLE_WEBHOOK_URL: 'https://example.com',
      },
      proxySocket: '/tmp/proxy.sock',
      recordUsage: (row) => { rows.push(row); },
      sessionStore: {
        get: () => null,
        set: (name, sessionId, threadId) => { saved.push({ name, sessionId, threadId }); },
      },
      spawnFn: (_cmd, _args, options) => {
        spawnedEnv = options.env;
        const child = fakeChild();
        queueMicrotask(() => {
          child.stdout.emit('data', `${JSON.stringify({ type: 'thread.started', thread_id: '  tid-99  ' })}\n`);
          child.emit('close', 0);
        });
        return child;
      },
    });
    const code = await launch({
      workspace: '/tmp',
      sessionId: 'sess-1',
      prompt: 'hi',
      role: 'implementer',
      model: 'gpt-5',
      issue: 1578,
    });
    assert.equal(code, 0);
    assert.deepEqual(spawnedEnv, { PATH: '/usr/bin', RT_GH_PROXY_SOCKET: '/tmp/proxy.sock' });
    assert.deepEqual(saved, [{ name: 'codex', sessionId: 'sess-1', threadId: 'tid-99' }]);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].issue, 1578);
    assert.equal(rows[0].wallMs, 0);
  } finally {
    Date.now = originalNow;
  }
});

test('createAdapterLauncher prevents double settlement on error followed by close', async () => {
  let setCalls = 0;
  let usageCalls = 0;
  const launch = createAdapterLauncher({
    adapter: ADAPTERS.codex,
    command: 'codex',
    recordUsage: () => { usageCalls += 1; },
    sessionStore: {
      get: () => null,
      set: () => { setCalls += 1; },
    },
    spawnFn: () => {
      const child = fakeChild();
      queueMicrotask(() => {
        child.stdout.emit('data', `${JSON.stringify({ type: 'thread.started', thread_id: 'tid-err' })}\n`);
        child.emit('error', new Error('spawn failed'));
        child.emit('close', 1);
      });
      return child;
    },
  });

  await assert.rejects(
    () => launch({ workspace: '/tmp', sessionId: 's', prompt: 'hi', role: 'implementer', model: 'gpt-5', issue: 1578 }),
    /spawn failed/,
  );
  // Give microtasks a turn to ensure close handler did not invoke finish.
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(setCalls, 0);
  assert.equal(usageCalls, 0);
});

test('createAdapterLauncher prevents double settlement on error followed by exit', async () => {
  let usageCalls = 0;
  const launch = createAdapterLauncher({
    adapter: { name: 'custom', buildArgs: () => ({ args: [], resume: 'none' }) },
    command: 'custom',
    recordUsage: () => { usageCalls += 1; },
    spawnFn: () => {
      const child = fakeChild();
      queueMicrotask(() => {
        child.emit('error', new Error('enoent'));
        child.emit('exit', 1);
      });
      return child;
    },
  });

  await assert.rejects(
    () => launch({ workspace: '/tmp', prompt: 'hi', role: 'implementer', model: 'm' }),
    /enoent/,
  );
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(usageCalls, 0);
});
