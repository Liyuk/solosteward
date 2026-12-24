import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { handleInbox, handleOutbox } from '../../runtime/cli/inbox-outbox.ts';
import { openOutbox, outboxPath } from '../../runtime/outbox.ts';
import { dataRoot } from '../../runtime/registry.ts';
import { openSupervisorInbox } from '../../runtime/supervisor-inbox.ts';

function makeHome(t) {
  const home = mkdtempSync(join(tmpdir(), 'rt-cli-inbox-outbox-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  return home;
}

function capture() {
  let out = '';
  let err = '';
  return {
    stdout: { write(chunk) { out += String(chunk); return true; } },
    stderr: { write(chunk) { err += String(chunk); return true; } },
    get out() { return out; },
    get err() { return err; },
  };
}

function baseCtx(home, values = {}, positionals = ['inbox', 'list'], extra = {}) {
  const io = capture();
  return {
    io,
    ctx: {
      cmd: positionals[0],
      parsed: { positionals, values },
      home,
      env: {},
      stdout: io.stdout,
      stderr: io.stderr,
      deps: {},
      ...extra,
    },
  };
}

const NON_STRINGS = [null, 1, false, Symbol('flag'), Object.create(null), [], {}];

test('handleInbox and handleOutbox reject malformed context without throwing', async () => {
  for (const handler of [handleInbox, handleOutbox]) {
    for (const ctx of [null, undefined, 'ctx', 1, true, Symbol('ctx'), Object.create(null)]) {
      assert.equal(await handler(ctx), 2);
    }
    const missingStderr = capture();
    assert.equal(await handler({ stdout: missingStderr.stdout, parsed: { positionals: [], values: {} } }), 2);

    const badStdout = capture();
    for (const stdout of [undefined, null, 'out', { write: 'nope' }, Object.create(null)]) {
      const code = await handler({
        stdout,
        stderr: badStdout.stderr,
        parsed: { positionals: ['inbox', 'list'], values: {} },
        home: '/tmp/home',
        env: {},
        deps: {},
      });
      assert.equal(code, 2);
    }
    assert.match(badStdout.err, /stdout must be a writable stream/);

    const badArgs = capture();
    for (const parsed of [undefined, null, 'parsed', [], Object.create(null), { positionals: 'inbox', values: {} }, { positionals: ['inbox'], values: null }, { positionals: ['inbox'], values: [] }]) {
      const code = await handler({
        stdout: badArgs.stdout,
        stderr: badArgs.stderr,
        parsed,
        home: '/tmp/home',
        env: {},
        deps: {},
      });
      assert.equal(code, 2);
    }
    assert.match(badArgs.err, /invalid arguments/);
  }

  const throwing = {
    stdout: { write() { return true; } },
    stderr: { write() { throw new TypeError('stderr broke'); } },
    parsed: { positionals: ['inbox', 'nope'], values: {} },
    home: '/tmp/home',
    env: {},
    deps: {},
  };
  assert.equal(await handleInbox(throwing), 2);
  assert.equal(await handleOutbox(throwing), 2);
});

test('handleInbox and handleOutbox reject blank or NUL home and malformed deps or env', async (t) => {
  const home = makeHome(t);
  for (const handler of [handleInbox, handleOutbox]) {
    const positionals = handler === handleInbox ? ['inbox', 'list'] : ['outbox', 'list'];
    for (const badHome of ['', '   ', '\0', 'bad\0home', null, 1, Symbol('home'), Object.create(null)]) {
      const { io, ctx } = baseCtx(badHome, {}, positionals);
      assert.equal(await handler(ctx), 2);
      assert.match(io.err, /home must be a non-empty string without NUL/);
      if (typeof badHome === 'symbol') assert.match(io.err, /Symbol\(home\)/);
      if (badHome && typeof badHome === 'object' && !Array.isArray(badHome)) assert.match(io.err, /\[object Object\]/);
    }
    for (const deps of [undefined, null, 'deps', 1, [], Symbol('deps')]) {
      const { io, ctx } = baseCtx(home, {}, positionals, { deps });
      assert.equal(await handler(ctx), 2);
      assert.match(io.err, /invalid context/);
    }
    for (const env of [undefined, null, 'env', 1, Symbol('env')]) {
      const { io, ctx } = baseCtx(home, {}, positionals, { env });
      assert.equal(await handler(ctx), 2);
      assert.match(io.err, /invalid context/);
    }
  }
});

test('inbox and outbox reject unexpected trailing positionals, including symbols', async (t) => {
  const home = makeHome(t);
  for (const sub of ['serve', 'send', 'list']) {
    const { io, ctx } = baseCtx(home, {}, ['inbox', sub, 'extra']);
    assert.equal(await handleInbox(ctx), 2);
    assert.match(io.err, new RegExp(`inbox ${sub}: unexpected positional argument "extra"`));
  }
  const symbolIo = capture();
  assert.equal(await handleInbox({
    ...baseCtx(home, {}, ['inbox', 'list', Symbol('extra')]).ctx,
    stdout: symbolIo.stdout,
    stderr: symbolIo.stderr,
  }), 2);
  assert.match(symbolIo.err, /unexpected positional argument Symbol\(extra\)/);

  for (const sub of ['list', 'flush']) {
    const { io, ctx } = baseCtx(home, {}, ['outbox', sub, 'extra']);
    assert.equal(await handleOutbox(ctx), 2);
    assert.match(io.err, new RegExp(`outbox ${sub}: unexpected positional argument "extra"`));
  }
  const nullProto = capture();
  assert.equal(await handleOutbox({
    cmd: 'outbox',
    parsed: { positionals: ['outbox', 'flush', Object.create(null)], values: Object.create(null) },
    home,
    env: {},
    stdout: nullProto.stdout,
    stderr: nullProto.stderr,
    deps: {},
  }), 2);
  assert.match(nullProto.err, /unexpected positional argument \[object Object\]/);
});

test('inbox serve rejects malformed --port, --host, and --secret without throwing', async () => {
  const valuesFor = (flag, value) => {
    const values = Object.create(null);
    values[flag] = value;
    return values;
  };
  for (const badPort of ['', '   ', '0x10', '1e2', '-1', '65536', '1.5', '+10', '80 ', ' 80', '1\0', ...NON_STRINGS]) {
    const io = capture();
    const code = await handleInbox({
      cmd: 'inbox',
      parsed: { positionals: ['inbox', 'serve'], values: valuesFor('port', badPort) },
      stdout: io.stdout,
      stderr: io.stderr,
    });
    assert.equal(code, 2, `expected exit 2 for --port ${typeof badPort}`);
    assert.match(io.err, /invalid --port/);
    if (typeof badPort === 'symbol') assert.match(io.err, /Symbol\(flag\)/);
    if (badPort && typeof badPort === 'object' && !Array.isArray(badPort) && Object.getPrototypeOf(badPort) === null) {
      assert.match(io.err, /\[object Object\]/);
    }
  }
  for (const flag of ['host', 'secret']) {
    for (const bad of ['', '   ', 'bad\0value', ...NON_STRINGS]) {
      const io = capture();
      const code = await handleInbox({
        cmd: 'inbox',
        parsed: { positionals: ['inbox', 'serve'], values: valuesFor(flag, bad) },
        stdout: io.stdout,
        stderr: io.stderr,
      });
      assert.equal(code, 2, `expected exit 2 for --${flag}`);
      if (typeof bad === 'string' && bad.includes('\0')) assert.match(io.err, new RegExp(`--${flag} must not contain NUL`));
      else if (typeof bad === 'string') assert.match(io.err, new RegExp(`--${flag} must not be empty`));
      else assert.match(io.err, new RegExp(`--${flag} must be a string`));
    }
  }
});

test('inbox serve accepts boundary ports and ignores a missing abortSignal', async (t) => {
  const home = makeHome(t);
  for (const port of ['0', '65535']) {
    const io = capture();
    const code = await handleInbox({
      cmd: 'inbox',
      parsed: { positionals: ['inbox', 'serve'], values: { host: '127.0.0.1', port, ['secret']: 'env' } },
      home,
      env: {},
      stdout: io.stdout,
      stderr: io.stderr,
      deps: { runOnce: true },
    });
    assert.equal(code, 0, io.err);
    assert.match(io.out, new RegExp(`listening on http://127\\.0\\.0\\.1:${port === '0' ? '\\d+' : '65535'}`));
  }
});

test('inbox serve guards abortSignal before addEventListener and stops on a real signal', async (t) => {
  const home = makeHome(t);
  for (const abortSignal of [1, 'signal', Symbol('abort'), Object.create(null), { aborted: false }, { addEventListener: 'nope' }]) {
    const io = capture();
    const code = await handleInbox({
      cmd: 'inbox',
      parsed: { positionals: ['inbox', 'serve'], values: { host: '127.0.0.1' } },
      home,
      env: {},
      stdout: io.stdout,
      stderr: io.stderr,
      deps: { abortSignal },
    });
    assert.equal(code, 2);
    assert.match(io.err, /abortSignal must be an AbortSignal/);
    if (typeof abortSignal === 'symbol') assert.match(io.err, /Symbol\(abort\)/);
    if (abortSignal && typeof abortSignal === 'object' && Object.getPrototypeOf(abortSignal) === null) {
      assert.match(io.err, /\[object Object\]/);
    }
  }

  const io = capture();
  const controller = new AbortController();
  const code = await handleInbox({
    cmd: 'inbox',
    parsed: { positionals: ['inbox', 'serve'], values: { host: '127.0.0.1' } },
    home,
    env: {},
    stdout: io.stdout,
    stderr: io.stderr,
    deps: {
      abortSignal: controller.signal,
      onInboxServerReady() {
        controller.abort();
      },
    },
  });
  assert.equal(code, 0, io.err);
  assert.match(io.out, /listening on http:\/\/127\.0\.0\.1:\d+/);
});

test('inbox send guards --text, optional flags, and --issue', async (t) => {
  const home = makeHome(t);
  const valuesFor = (extra) => Object.assign(Object.create(null), { text: 'hello' }, extra);

  for (const text of [undefined, '', '   ', Symbol('text'), Object.create(null), 1, null]) {
    const io = capture();
    const values = Object.create(null);
    if (text !== undefined) values.text = text;
    const code = await handleInbox({
      cmd: 'inbox',
      parsed: { positionals: ['inbox', 'send'], values },
      stdout: io.stdout,
      stderr: io.stderr,
    });
    assert.equal(code, 2);
    if (typeof text === 'string' || text === undefined) assert.match(io.err, /--text is required/);
    else assert.match(io.err, /--text must be a string/);
  }
  {
    const io = capture();
    const code = await handleInbox({
      cmd: 'inbox',
      parsed: { positionals: ['inbox', 'send'], values: valuesFor({ text: 'bad\0text' }) },
      stdout: io.stdout,
      stderr: io.stderr,
    });
    assert.equal(code, 2);
    assert.match(io.err, /--text must not contain NUL/);
  }

  for (const flag of ['channel', 'sender', 'external-id', 'slug']) {
    for (const bad of ['', '   ', 'bad\0', Symbol(flag), Object.create(null), 4]) {
      const io = capture();
      const code = await handleInbox({
        cmd: 'inbox',
        parsed: { positionals: ['inbox', 'send'], values: valuesFor({ [flag]: bad }) },
        stdout: io.stdout,
        stderr: io.stderr,
      });
      assert.equal(code, 2, `expected exit 2 for --${flag}`);
      if (typeof bad === 'string' && bad.includes('\0')) assert.match(io.err, new RegExp(`--${flag} must not contain NUL`));
      else if (typeof bad === 'string') assert.match(io.err, new RegExp(`--${flag} must not be empty`));
      else assert.match(io.err, new RegExp(`--${flag} must be a string`));
    }
  }

  for (const issue of ['', '   ', 'abc', '-1', '1.5', '0x10', '1e2', ' 12', '9007199254740992', Symbol('issue'), Object.create(null), 12, null]) {
    const io = capture();
    const code = await handleInbox({
      cmd: 'inbox',
      parsed: { positionals: ['inbox', 'send'], values: valuesFor({ issue }) },
      stdout: io.stdout,
      stderr: io.stderr,
    });
    assert.equal(code, 2, `expected exit 2 for --issue ${typeof issue}`);
    assert.match(io.err, /--issue must be a non-negative integer/);
    if (typeof issue === 'symbol') assert.match(io.err, /Symbol\(issue\)/);
    if (issue && typeof issue === 'object' && Object.getPrototypeOf(issue) === null) assert.match(io.err, /\[object Object\]/);
  }

  const ok = capture();
  const code = await handleInbox({
    cmd: 'inbox',
    parsed: {
      positionals: ['inbox', 'send'],
      values: valuesFor({
        issue: '9007199254740991',
        channel: 'slack',
        sender: 'ada',
        'external-id': 'm1',
        slug: 'proj',
      }),
    },
    home,
    env: Object.create(null),
    stdout: ok.stdout,
    stderr: ok.stderr,
    deps: Object.create(null),
  });
  assert.equal(code, 0, ok.err);
  assert.match(ok.out, /enqueued/);
  assert.equal(openSupervisorInbox(home).list().length, 1);
});

test('inbox list accepts null-prototype values and prints an empty inbox', async (t) => {
  const home = makeHome(t);
  const values = Object.create(null);
  values.json = true;
  const io = capture();
  const code = await handleInbox({
    cmd: 'inbox',
    parsed: { positionals: ['inbox', 'list'], values },
    home,
    env: {},
    stdout: io.stdout,
    stderr: io.stderr,
    deps: { now: Symbol('now') },
  });
  assert.equal(code, 0, io.err);
  assert.equal(io.out, '[]\n');
});

test('outbox list rejects non-string and NUL --status and malformed --channel', async (t) => {
  const home = makeHome(t);
  for (const status of [null, 1, false, Symbol('status'), Object.create(null), [], {}]) {
    const io = capture();
    const code = await handleOutbox({
      cmd: 'outbox',
      parsed: { positionals: ['outbox', 'list'], values: { status } },
      home,
      env: {},
      stdout: io.stdout,
      stderr: io.stderr,
      deps: {},
    });
    assert.equal(code, 2);
    assert.match(io.err, /invalid --status/);
    assert.match(io.err, /expected pending, delivered, or dead_letter/);
    assert.doesNotMatch(io.out, /outbox: empty/);
    if (typeof status === 'symbol') assert.match(io.err, /Symbol\(status\)/);
    if (status && typeof status === 'object' && Object.getPrototypeOf(status) === null) assert.match(io.err, /\[object Object\]/);
  }
  {
    const io = capture();
    const code = await handleOutbox({
      cmd: 'outbox',
      parsed: { positionals: ['outbox', 'list'], values: { status: 'pending\0' } },
      home,
      env: {},
      stdout: io.stdout,
      stderr: io.stderr,
      deps: {},
    });
    assert.equal(code, 2);
    assert.match(io.err, /--status must not contain NUL/);
  }
  for (const channel of ['', '   ', 'slack\0', Symbol('channel'), Object.create(null)]) {
    const io = capture();
    const code = await handleOutbox({
      cmd: 'outbox',
      parsed: { positionals: ['outbox', 'list'], values: { channel } },
      stdout: io.stdout,
      stderr: io.stderr,
    });
    assert.equal(code, 2);
    if (typeof channel === 'string' && channel.includes('\0')) assert.match(io.err, /--channel must not contain NUL/);
    else if (typeof channel === 'string') assert.match(io.err, /--channel must not be empty/);
    else assert.match(io.err, /--channel must be a string/);
  }

  const ok = capture();
  const code = await handleOutbox({
    cmd: 'outbox',
    parsed: { positionals: ['outbox', 'list'], values: { status: ' pending ' } },
    home,
    env: {},
    stdout: ok.stdout,
    stderr: ok.stderr,
    deps: {},
  });
  assert.equal(code, 0, ok.err);
  assert.equal(ok.out, 'outbox: empty\n');
});

test('outbox flush rejects status and non-function fetch, and delivers prototype-key channels via default', async (t) => {
  const home = makeHome(t);
  for (const status of ['pending', Symbol('status'), Object.create(null), 1]) {
    const io = capture();
    const code = await handleOutbox({
      cmd: 'outbox',
      parsed: { positionals: ['outbox', 'flush'], values: { status } },
      stdout: io.stdout,
      stderr: io.stderr,
    });
    assert.equal(code, 2);
    assert.match(io.err, /--status is not supported for flush/);
  }
  {
    const io = capture();
    const code = await handleOutbox({
      cmd: 'outbox',
      parsed: { positionals: ['outbox', 'flush'], values: {} },
      home,
      env: {},
      stdout: io.stdout,
      stderr: io.stderr,
      deps: { fetch: Symbol('fetch') },
    });
    assert.equal(code, 2);
    assert.match(io.err, /fetch must be a function \(Symbol\(fetch\)\)/);
  }

  const root = dataRoot(home);
  mkdirSync(root, { recursive: true });
  writeFileSync(join(root, 'supervisor.json'), JSON.stringify({
    webhookUrl: 'https://hooks.example.test/default',
    channels: { toString: { url: 'https://hooks.example.test/tostring' } },
  }));
  const now = 1_700_000_000_000;
  const ob = openOutbox(outboxPath(home), { now: () => now });
  ob.enqueue({ id: 'own-1', channel: 'toString', kind: 'notice', payload: { text: 'own' } });
  ob.enqueue({ id: 'ctor-1', channel: 'constructor', kind: 'notice', payload: { text: 'ctor' } });
  ob.enqueue({ id: 'proto-1', channel: '__proto__', kind: 'notice', payload: { text: 'proto' } });

  const calls = [];
  const io = capture();
  const code = await handleOutbox({
    cmd: 'outbox',
    parsed: { positionals: ['outbox', 'flush'], values: Object.create(null) },
    home,
    env: Object.create(null),
    stdout: io.stdout,
    stderr: io.stderr,
    deps: {
      now: () => now,
      fetch: async (url, init) => {
        calls.push({ url, channel: JSON.parse(init.body).channel, id: JSON.parse(init.body).id });
        return { ok: true, status: 200 };
      },
    },
  });
  assert.equal(code, 0, io.err);
  assert.equal(io.out, 'outbox flush: delivered=3 retried=0 dead_lettered=0 skipped=0\n');
  assert.deepEqual(calls.map((call) => `${call.id}:${call.channel}:${call.url}`).sort(), [
    'ctor-1:constructor:https://hooks.example.test/default',
    'own-1:toString:https://hooks.example.test/tostring',
    'proto-1:__proto__:https://hooks.example.test/default',
  ]);
});
