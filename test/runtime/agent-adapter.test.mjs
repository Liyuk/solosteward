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

function assertCleanError(error, pattern) {
  assert.equal(error instanceof TypeError, false, error && error.stack);
  assert.equal(error instanceof Error, true);
  assert.equal(String(error.message).includes('\0'), false);
  if (pattern) assert.match(error.message, pattern);
  return true;
}

const MALFORMED = [
  undefined,
  null,
  0,
  1,
  false,
  true,
  '',
  '   ',
  '\0',
  'a\0b',
  Symbol('bad'),
  Symbol.for('adapter'),
  Object.create(null),
  [],
  () => {},
  { toString() { throw new TypeError('toString'); }, valueOf() { throw new TypeError('valueOf'); } },
];

test('selectAdapter rejects non-strings, Symbols, null-prototype objects, and NUL names without TypeError', () => {
  assert.equal(selectAdapter('pi'), ADAPTERS.pi);
  for (const name of MALFORMED) {
    assert.throws(() => selectAdapter(name), (error) => assertCleanError(error, /unknown agent adapter:/));
  }
  assert.throws(() => selectAdapter('pi\0'), (error) => {
    assertCleanError(error, /unknown agent adapter: pi\\0/);
    return true;
  });
});

test('parseThreadId ignores Symbols, null-prototype values, NUL thread ids, and inherited JSON fields', () => {
  const parse = ADAPTERS.codex.parseThreadId;
  assert.equal(parse(Symbol('out')), null);
  assert.equal(parse(Object.create(null)), null);
  assert.equal(parse(() => 'thread'), null);
  assert.equal(parse(['not', 'a', 'string']), null);

  const nulThenValid = [
    JSON.stringify({ type: 'thread.started', thread_id: 'bad\0id' }),
    JSON.stringify({ type: 'thread.started', thread_id: '\0' }),
    JSON.stringify({ type: 'thread.started', thread_id: '  ok-thread  ' }),
  ].join('\n');
  assert.equal(parse(nulThenValid), 'ok-thread');

  const inherited = [
    '{"__proto__":{"type":"thread.started","thread_id":"evil"}}',
    JSON.stringify({ type: 'other', thread_id: 'nope' }),
  ].join('\n');
  assert.equal(parse(inherited), null);
});

test('childEnv returns {} for arrays, symbols, functions, and throwing entries, and keeps null-prototype bags', () => {
  assert.deepEqual(childEnv(undefined), childEnv(process.env));
  assert.deepEqual(childEnv([]), {});
  assert.deepEqual(childEnv(['PATH=/bin']), {});
  assert.deepEqual(childEnv(Symbol('env')), {});
  assert.deepEqual(childEnv(() => {}), {});
  const throwing = new Proxy({ PATH: '/bin' }, {
    ownKeys() { throw new TypeError('ownKeys'); },
  });
  assert.deepEqual(childEnv(throwing), {});

  const bag = Object.create(null);
  bag.PATH = '/usr/bin';
  bag.GH_TOKEN = 'secret';
  bag.GITHUB_TOKEN = 'secret';
  bag.RT_NOTIFY_WEBHOOK_URL = 'https://example.invalid/hook';
  bag['BAD\0KEY'] = 'x';
  bag.SAFE = 'ok\0nope';
  bag.EMPTY = undefined;
  assert.deepEqual(childEnv(bag), { PATH: '/usr/bin', EMPTY: undefined });

  const filtered = childEnv();
  for (const key of Object.keys(filtered)) {
    assert.equal(/^(GH|GITHUB)_|^(RT|SS|SOLOSTEWARD)_NOTIFY_WEBHOOK_|^(SOLOSTEWARD|ROUNDTABLE)_WEBHOOK_/.test(key), false);
    assert.equal(key.includes('\0'), false);
  }
});

test('pi and codex buildArgs reject malformed inputs and do not coerce optional fields', () => {
  for (const buildArgs of [ADAPTERS.pi.buildArgs, ADAPTERS.codex.buildArgs]) {
    for (const input of [undefined, null, 'prompt', 1, false, Symbol('in'), [], () => {}]) {
      assert.throws(() => buildArgs(input), (error) => assertCleanError(error, /buildArgs requires an object input/));
    }
    assert.throws(() => buildArgs(Object.create(null)), (error) => assertCleanError(error, /string prompt/));
    const throwing = {};
    Object.defineProperty(throwing, 'prompt', { get() { throw new TypeError('prompt getter'); } });
    assert.throws(() => buildArgs(throwing), (error) => assertCleanError(error, /string prompt/));
    for (const prompt of [null, undefined, 1, Symbol('p'), Object.create(null), 'bad\0prompt', new String('p')]) {
      assert.throws(() => buildArgs({ prompt, model: 'm' }), (error) => assertCleanError(error, /string prompt/));
    }
    for (const model of [null, undefined, 1, Symbol('m'), {}, 'bad\0model']) {
      assert.throws(() => buildArgs({ prompt: 'p', model }), (error) => assertCleanError(error, /string model/));
    }
  }

  const nullProto = Object.create(null);
  nullProto.prompt = 'p';
  nullProto.model = 'm';
  nullProto.sessionId = 'sid';
  assert.deepEqual(ADAPTERS.pi.buildArgs(nullProto), {
    args: ['--session-id', 'sid', '--model', 'm', '-p', 'p'],
    resume: 'none',
  });
  assert.deepEqual(ADAPTERS.pi.buildArgs({
    prompt: 'p',
    model: 'm',
    sessionId: 12,
    resume: 'yes',
    workspace: { toString() { return '/evil'; } },
    threadId: Symbol('t'),
  }), {
    args: ['--session-id', '', '--model', 'm', '-p', 'p'],
    resume: 'none',
  });
  assert.deepEqual(ADAPTERS.pi.buildArgs({ prompt: 'p', model: 'm', sessionId: 'sid', resume: true }), {
    args: ['--session-id', 'sid', '--model', 'm', '-p', 'p'],
    resume: 'unverified',
  });
  assert.deepEqual(ADAPTERS.codex.buildArgs({
    prompt: 'p',
    model: 'gpt',
    workspace: { toString() { return '/evil'; } },
    threadId: 9,
    resume: 1,
  }), {
    args: ['exec', '-m', 'gpt', '-C', '', '-s', 'workspace-write', '--', 'p'],
    resume: 'none',
  });
  assert.equal(ADAPTERS.codex.buildArgs({
    prompt: 'p',
    model: 'gpt',
    workspace: '/ws',
    threadId: 'tid\0',
    resume: true,
  }).args.includes('tid\0'), false);
  assert.deepEqual(ADAPTERS.codex.buildArgs({ prompt: 'p', model: 'gpt', workspace: '/ws', resume: true }), {
    args: ['exec', '-m', 'gpt', '-C', '/ws', '-s', 'workspace-write', '--', 'p'],
    resume: 'unverified',
  });
});

test('createAdapterLauncher rejects malformed opts, adapter, command, spawnFn, recordUsage, sessionStore, and proxySocket', () => {
  const spawnFn = () => fakeChild();
  const validAdapter = { name: 'custom', buildArgs: () => ({ args: ['ok'], resume: 'none' }) };
  for (const opts of [undefined, null, 1, 'opts', Symbol('opts'), [], Object.create(null), new Date(), () => {}]) {
    assert.throws(() => createAdapterLauncher(opts), (error) => assertCleanError(error, /options object/));
  }
  for (const name of ['', '   ', '\0', ' \0 ', 1, null, Symbol('n'), Object.create(null)]) {
    assert.throws(
      () => createAdapterLauncher({ adapter: { name, buildArgs: () => ({ args: [] }) }, command: 'cmd', spawnFn }),
      (error) => assertCleanError(error, /adapter with buildArgs/),
    );
  }
  assert.throws(
    () => createAdapterLauncher({ adapter: { name: 'custom', buildArgs: 'nope' }, command: 'cmd', spawnFn }),
    /adapter with buildArgs/,
  );
  for (const command of ['\0', ' \0 ', 'cm\0d', Symbol('cmd')]) {
    assert.throws(
      () => createAdapterLauncher({ adapter: validAdapter, command, spawnFn }),
      (error) => assertCleanError(error, /non-empty command/),
    );
  }
  for (const badSpawn of ['spawn', {}, 1, null, Symbol('spawn')]) {
    assert.throws(
      () => createAdapterLauncher({ adapter: validAdapter, command: 'cmd', spawnFn: badSpawn }),
      (error) => assertCleanError(error, /requires spawnFn/),
    );
  }
  for (const recordUsage of [null, 1, 'record', {}, Symbol('usage')]) {
    assert.throws(
      () => createAdapterLauncher({ adapter: validAdapter, command: 'cmd', spawnFn, recordUsage }),
      (error) => assertCleanError(error, /recordUsage must be a function/),
    );
  }
  for (const sessionStore of [null, [], 1, { get() {} }, { set() {} }, { get: 'nope', set() {} }, Symbol('store')]) {
    assert.throws(
      () => createAdapterLauncher({ adapter: validAdapter, command: 'cmd', spawnFn, sessionStore }),
      (error) => assertCleanError(error, /sessionStore must be an object/),
    );
  }
  for (const proxySocket of [null, '', '   ', '\0', 'sock\0', 1, Symbol('sock'), Object.create(null)]) {
    assert.throws(
      () => createAdapterLauncher({ adapter: validAdapter, command: 'cmd', spawnFn, proxySocket }),
      (error) => assertCleanError(error, /proxySocket/),
    );
  }

  const nullStore = Object.create(null);
  nullStore.get = () => null;
  nullStore.set = () => {};
  assert.equal(typeof createAdapterLauncher({
    adapter: Object.assign(Object.create(null), { name: 'custom', buildArgs: validAdapter.buildArgs }),
    command: 'cmd',
    spawnFn,
    sessionStore: nullStore,
  }), 'function');
});

test('launch rejects malformed calls, NUL fields, invalid args, and invalid child handles', async () => {
  let calls = 0;
  const launch = createAdapterLauncher({
    adapter: ADAPTERS.pi,
    command: 'pi',
    spawnFn: (command, args) => {
      calls += 1;
      assert.equal(command, 'pi');
      assert.equal(args.every((arg) => typeof arg === 'string' && !arg.includes('\0')), true);
      const child = fakeChild();
      queueMicrotask(() => child.emit('exit', 0));
      return child;
    },
  });
  for (const call of [undefined, null, 1, 'call', Symbol('call'), [], Object.create(null), new Date()]) {
    await assert.rejects(() => launch(call), (error) => assertCleanError(error, /call object/));
  }
  for (const workspace of ['', '   ', '\0', ' /tmp\0 ', null, 1, Symbol('w'), Object.create(null)]) {
    await assert.rejects(
      () => launch({ workspace, prompt: 'hi', role: 'implementer', model: 'm' }),
      (error) => assertCleanError(error, /workspace/),
    );
  }
  for (const prompt of [null, undefined, 1, Symbol('p'), Object.create(null), 'bad\0prompt']) {
    await assert.rejects(
      () => launch({ workspace: '/tmp', prompt, role: 'implementer', model: 'm' }),
      (error) => assertCleanError(error, /prompt/),
    );
  }
  for (const model of [Symbol('m'), Object.create(null), '\0', 'm\0', ' \0 ']) {
    await assert.rejects(
      () => launch({ workspace: '/tmp', prompt: 'hi', role: 'implementer', model }),
      (error) => assertCleanError(error, /model required for pi/),
    );
  }
  await assert.rejects(
    () => launch({ workspace: '/tmp', prompt: 'hi', role: 'implementer', model: 'm', sessionId: 'id\0' }),
    (error) => assertCleanError(error, /sessionId/),
  );
  assert.equal(calls, 0);

  const code = await launch({
    workspace: '/tmp',
    prompt: 'hi',
    role: 'implementer',
    model: 'm',
    sessionId: 12,
  });
  assert.equal(code, 0);
  assert.equal(calls, 1);

  let badArgsCalls = 0;
  const badArgs = createAdapterLauncher({
    adapter: { name: 'custom', buildArgs: () => ({ args: ['ok', 1] }) },
    command: 'custom',
    spawnFn: () => { badArgsCalls += 1; return fakeChild(); },
  });
  for (const built of [null, undefined, {}, { args: 'nope' }, { args: [1] }, { args: ['ok', null] }, { args: ['bad\0'] }, []] ) {
    const once = createAdapterLauncher({
      adapter: { name: 'custom', buildArgs: () => built },
      command: 'custom',
      spawnFn: () => { badArgsCalls += 1; return fakeChild(); },
    });
    await assert.rejects(
      () => once({ workspace: '/tmp', prompt: 'hi', role: 'implementer', model: 'm' }),
      (error) => assertCleanError(error, /invalid args/),
    );
  }
  await assert.rejects(() => badArgs({ workspace: '/tmp', prompt: 'hi', role: 'implementer', model: 'm' }), /invalid args/);
  assert.equal(badArgsCalls, 0);

  for (const returned of [null, undefined, 1, 'child', Symbol('child'), {}, { on: 1 }, Object.create(null)]) {
    const broken = createAdapterLauncher({
      adapter: { name: 'custom', buildArgs: () => ({ args: ['ok'] }) },
      command: 'custom',
      spawnFn: () => returned,
    });
    await assert.rejects(
      () => broken({ workspace: '/tmp', prompt: 'hi', role: 'implementer', model: 'm' }),
      (error) => assertCleanError(error, /invalid child process/),
    );
  }

  const throwingOn = {};
  Object.defineProperty(throwingOn, 'on', { get() { throw new TypeError('no on'); } });
  const throwingLaunch = createAdapterLauncher({
    adapter: { name: 'custom', buildArgs: () => ({ args: ['ok'] }) },
    command: 'custom',
    spawnFn: () => throwingOn,
  });
  await assert.rejects(
    () => throwingLaunch({ workspace: '/tmp', prompt: 'hi', role: 'implementer', model: 'm' }),
    (error) => assertCleanError(error, /invalid child process/),
  );

  const stdoutThrows = createAdapterLauncher({
    adapter: ADAPTERS.codex,
    command: 'codex',
    spawnFn: () => ({
      on() { throw new TypeError('attach'); },
      stdout: { on() { throw new TypeError('stdout'); } },
      stderr: { on() { throw new TypeError('stderr'); } },
    }),
  });
  await assert.rejects(
    () => stdoutThrows({ workspace: '/tmp', prompt: 'hi', role: 'implementer', model: 'm' }),
    (error) => assertCleanError(error, /invalid child process/),
  );

  const missingStreamOn = createAdapterLauncher({
    adapter: ADAPTERS.codex,
    command: 'codex',
    spawnFn: () => {
      const child = new EventEmitter();
      child.stdout = {};
      child.stderr = { on: 'nope' };
      queueMicrotask(() => child.emit('close', 7));
      return child;
    },
  });
  assert.equal(await missingStreamOn({ workspace: '/tmp', prompt: '', role: 'implementer', model: 'm' }), 7);
});
