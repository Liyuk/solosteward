import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import {
  CHAT_HOOKS,
  createSupervisorChatContext,
  formatThrown,
  handleChat,
  pickSupervisorRole,
  readSupervisorConfigRow,
  runSupervisorChat,
  stringField,
} from '../../runtime/cli/chat.ts';
import { addSupervisor, supervisorConfigPath } from '../../runtime/registry.ts';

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

function stdin() {
  return { on() {}, read() { return null; }, readable: true };
}

function makeHome(t) {
  const home = mkdtempSync(join(tmpdir(), 'rt-cli-chat-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  return home;
}

function adapter() {
  return {
    name: 'mock',
    supportsJsonSchema: false,
    async run() { return { ok: true }; },
    async runSession() { return { ok: true, text: 'session' }; },
  };
}

function binding(worktree = '/tmp/work') {
  return { adapter: adapter(), model: 'gemini-2.5-pro', worktree };
}

function chatOpts(home, extra = {}) {
  const io = capture();
  return {
    io,
    opts: {
      home,
      cwd: home,
      env: {},
      stdin: stdin(),
      stdout: io.stdout,
      stderr: io.stderr,
      isTTY: false,
      spawnFn: () => { throw new Error('unexpected spawn'); },
      prompt: '',
      supervisorAdapter: adapter(),
      ...extra,
    },
  };
}

function baseCtx(home, values = {}, positionals = ['chat'], extra = {}) {
  const io = capture();
  return {
    io,
    ctx: {
      cmd: 'chat',
      parsed: { positionals, values },
      workspaceFlag: undefined,
      home,
      cwd: home,
      env: {},
      stdin: stdin(),
      stdout: io.stdout,
      stderr: io.stderr,
      isTTY: false,
      spawnFn: () => { throw new Error('unexpected spawn'); },
      deps: { supervisorAdapter: adapter() },
      ...extra,
    },
  };
}

test('formatThrown renders Symbol and null-prototype throws without TypeError', () => {
  assert.equal(formatThrown(Symbol('boom')), 'Symbol(boom)');
  assert.equal(formatThrown(Object.create(null)), '[object Object]');
  assert.equal(formatThrown(new Error('plain failure')), 'plain failure');
  assert.equal(formatThrown(null), 'null');
  assert.equal(formatThrown(undefined), 'undefined');
});

test('readSupervisorConfigRow rejects blank, non-string, and NUL paths without reading', async (t) => {
  const home = makeHome(t);
  const file = join(home, 'supervisor.json');
  writeFileSync(file, JSON.stringify({ harness: ' agy ', worktree: '/tmp/wt' }));
  assert.deepEqual(await readSupervisorConfigRow(file), { harness: ' agy ', worktree: '/tmp/wt' });
  assert.equal(await readSupervisorConfigRow(`${file}\0`), null);
  assert.equal(await readSupervisorConfigRow(`\0${file}`), null);
  for (const bad of ['', '   ', '\0', null, undefined, 1, false, Symbol('path'), Object.create(null), [], {}]) {
    assert.equal(await readSupervisorConfigRow(bad), null);
  }
  writeFileSync(join(home, 'array.json'), '[1]');
  writeFileSync(join(home, 'text.json'), '"nope"');
  writeFileSync(join(home, 'null.json'), 'null');
  assert.equal(await readSupervisorConfigRow(join(home, 'array.json')), null);
  assert.equal(await readSupervisorConfigRow(join(home, 'text.json')), null);
  assert.equal(await readSupervisorConfigRow(join(home, 'null.json')), null);
  assert.equal(await readSupervisorConfigRow(join(home, 'missing.json')), null);
});

test('stringField ignores non-objects, blank keys, prototype keys, symbols, and NUL values', () => {
  const proto = { inherited: '  from-proto  ', toString: 'leaked', constructor: 'ctor', __proto__: 'nope' };
  const row = Object.create(proto);
  row.own = '  from-own  ';
  row.num = 42;
  row.blank = '   ';
  row.nul = 'bad\0value';
  const nullProto = Object.create(null);
  nullProto.own = ' null-proto ';
  nullProto.__proto__ = ' own-proto ';

  assert.equal(stringField(row, 'own'), 'from-own');
  assert.equal(stringField(row, 'inherited'), '');
  assert.equal(stringField(row, 'toString'), '');
  assert.equal(stringField(row, 'constructor'), '');
  assert.equal(stringField(row, '__proto__'), '');
  assert.equal(stringField(row, 'num'), '');
  assert.equal(stringField(row, 'blank'), '');
  assert.equal(stringField(row, 'nul'), '');
  assert.equal(stringField(row, 'missing'), '');
  assert.equal(stringField(nullProto, 'own'), 'null-proto');
  assert.equal(stringField(nullProto, '__proto__'), 'own-proto');
  assert.equal(stringField(null, 'own'), '');
  assert.equal(stringField(undefined, 'own'), '');
  assert.equal(stringField(['owned'], '0'), '');
  assert.equal(stringField('owned', '0'), '');
  assert.equal(stringField(1, 'own'), '');
  assert.equal(stringField(Object.create(null), Symbol('k')), '');
  for (const key of ['', '   ', Symbol('toString'), 1, null, Object.create(null)]) {
    assert.equal(stringField(row, key), '');
  }
  const throwing = Object.create(null);
  Object.defineProperty(throwing, 'boom', { get() { throw new TypeError('nope'); } });
  assert.equal(stringField(throwing, 'boom'), '');
});

test('pickSupervisorRole guards missing and non-object role rows', () => {
  const agy = { harness: 'agy', model: 'm' };
  const viaCommand = { harness: 'grok', command: 'echo hi', model: 'm' };
  assert.equal(pickSupervisorRole(undefined, undefined), undefined);
  assert.equal(pickSupervisorRole(null, null), undefined);
  assert.equal(pickSupervisorRole([], { supervisor: agy })?.harness, 'agy');
  assert.equal(pickSupervisorRole(Symbol('cfg'), { supervisor: 'nope' }), undefined);
  assert.equal(pickSupervisorRole([], {}), undefined);
  assert.equal(pickSupervisorRole({ roles: null }, { supervisor: agy })?.harness, 'agy');
  assert.equal(pickSupervisorRole({ roles: [] }, { supervisor: agy })?.harness, 'agy');
  assert.equal(pickSupervisorRole({ roles: 'roles' }, Object.create(null)), undefined);
  assert.equal(pickSupervisorRole({}, { supervisor: { harness: 'agy' } })?.harness, 'agy');
  assert.equal(pickSupervisorRole({ roles: { supervisor: null } }, { supervisor: agy })?.harness, 'agy');
  assert.equal(pickSupervisorRole({ roles: { supervisor: 'agy' } }, { supervisor: agy }), undefined);
  assert.equal(pickSupervisorRole({ roles: { supervisor: { harness: 'grok' } } }, { supervisor: agy }), undefined);
  assert.equal(
    pickSupervisorRole({ roles: { supervisor: { harness: 'grok' }, splitter: viaCommand } }, { supervisor: agy }),
    viaCommand,
  );
  assert.equal(
    pickSupervisorRole({ roles: { splitter: null, implementer: agy } })?.harness,
    'agy',
  );
  assert.equal(pickSupervisorRole({ roles: { splitter: { command: '' }, implementer: { harness: 1 } } }), undefined);
  const inherited = Object.create({ splitter: agy, supervisor: agy });
  assert.equal(pickSupervisorRole({ roles: inherited }, {}), undefined);
  const nullProtoRole = Object.create(null);
  nullProtoRole.harness = 'agy';
  nullProtoRole.model = 'm';
  assert.equal(pickSupervisorRole({ roles: { supervisor: nullProtoRole } }), nullProtoRole);
  const globalInherited = Object.create({ supervisor: agy });
  assert.equal(pickSupervisorRole(undefined, globalInherited), undefined);
  assert.equal(pickSupervisorRole(undefined, { supervisor: Object.create(null) }), undefined);
  assert.equal(pickSupervisorRole({ roles: { implementer: { command: 'bad\0cmd' } } }), undefined);
});

test('createSupervisorChatContext rejects malformed opts, flags, and bindings', async () => {
  const home = '/tmp/solosteward-chat-context';
  const base = {
    home,
    cwd: home,
    env: {},
    prompt: 'hi',
    supervisorAdapter: adapter(),
  };
  for (const bad of [null, undefined, 'opts', 1, [], Symbol('opts')]) {
    await assert.rejects(() => createSupervisorChatContext(bad), (err) => {
      assert.equal(err instanceof Error, true);
      assert.equal(err instanceof TypeError, false);
      assert.match(err.message, /plain object/);
      return true;
    });
  }
  await assert.rejects(() => createSupervisorChatContext({ ...base, home: '  \0  ' }), /home must be a non-blank string without NUL/);
  await assert.rejects(() => createSupervisorChatContext({ ...base, home: '   ' }), /home must be a non-blank string without NUL/);
  await assert.rejects(() => createSupervisorChatContext({ ...base, home: Object.create(null) }), /home must be a non-blank/);
  await assert.rejects(() => createSupervisorChatContext({ ...base, cwd: 'bad\0' }), /cwd must be a non-blank string without NUL/);
  await assert.rejects(() => createSupervisorChatContext({ ...base, env: null }), /env must be an object/);
  await assert.rejects(() => createSupervisorChatContext({ ...base, workspaceFlag: '   ' }), /--workspace must not be empty/);
  await assert.rejects(() => createSupervisorChatContext({ ...base, workspaceFlag: Symbol('ws') }), /--workspace must be a string/);
  await assert.rejects(() => createSupervisorChatContext({ ...base, workspaceFlag: 'ok\0' }), /NUL/);
  await assert.rejects(() => createSupervisorChatContext({ ...base, harness: '' }), /--harness must not be empty/);
  await assert.rejects(() => createSupervisorChatContext({ ...base, model: 1 }), /--model must be a string/);
  await assert.rejects(() => createSupervisorChatContext({ ...base, effort: 'high\0' }), /--effort must not contain NUL/);
  await assert.rejects(() => createSupervisorChatContext(base, Symbol('sup')), /supervisor must be a string/);
  await assert.rejects(() => createSupervisorChatContext(base, 'bad\0'), /supervisor must not contain NUL/);
  await assert.rejects(() => createSupervisorChatContext(base, '   '), /supervisor must not be empty/);
  await assert.rejects(
    () => createSupervisorChatContext({ ...base, supervisorBinding: [] }),
    /supervisorBinding must be a plain object/,
  );
  await assert.rejects(
    () => createSupervisorChatContext({ ...base, supervisorBinding: { adapter: adapter(), model: '', worktree: '/tmp' } }),
    /supervisorBinding must be a plain object/,
  );
  await assert.rejects(
    () => createSupervisorChatContext({ ...base, supervisorAdapter: { run: 'nope' } }),
    /supervisorAdapter must be an object with a run function/,
  );
  await assert.rejects(
    () => createSupervisorChatContext({ home, cwd: home, env: {}, prompt: '' }),
    (err) => {
      assert.equal(err instanceof TypeError, false);
      assert.match(err.message, /spawnFn must be a function/);
      return true;
    },
  );
});

test('createSupervisorChatContext skips malformed checkouts, session fields, and uses a valid binding', async (t) => {
  const home = makeHome(t);
  const cwd = join(home, 'cwd');
  const used = { spawn: 0 };
  const ctx = await createSupervisorChatContext({
    home,
    cwd,
    env: {},
    prompt: 'hi',
    spawnFn: () => { used.spawn += 1; throw new Error('spawn'); },
    [CHAT_HOOKS]: {
      loadSession: async () => {
        const session = Object.create({ harness: 'inherited', model: 'inherited' });
        session.harness = Symbol('h');
        session.model = '  from-session  ';
        return session;
      },
      projectsForSupervisor: async () => [{ checkout: Symbol('checkout') }, { checkout: '/ignored-second' }],
      loadRegistry: async () => ({ projects: [{ checkout: Object.create(null) }, { checkout: 'bad\0' }, { checkout: '   ' }] }),
      loadGlobalConfig: async () => ({ supervisor: { harness: 'command', command: 'echo ok', model: 'from-role' } }),
      loadProjectConfig: async () => { throw new Error('missing config'); },
    },
  });
  assert.equal(ctx.binding.worktree, cwd);
  assert.equal(ctx.model, 'from-session');
  assert.equal(ctx.harness, 'command');
  assert.equal(used.spawn, 0);

  const explicit = binding('/tmp/bound');
  const bound = await createSupervisorChatContext({
    home,
    cwd,
    env: Object.create(null),
    prompt: 'hi',
    supervisorBinding: explicit,
    [CHAT_HOOKS]: {
      projectsForSupervisor: async () => 'not-an-array',
      loadRegistry: async () => Object.create(null),
    },
  });
  assert.equal(bound.binding, explicit);
  assert.equal(bound.binding.worktree, '/tmp/bound');

  const nullProtoBinding = Object.create(null);
  nullProtoBinding.adapter = adapter();
  nullProtoBinding.model = 'gemini-2.5-pro';
  nullProtoBinding.worktree = '/tmp/null-proto';
  const fromNullProto = await createSupervisorChatContext({
    home,
    cwd,
    prompt: 'hi',
    supervisorBinding: nullProtoBinding,
  });
  assert.equal(fromNullProto.binding, nullProtoBinding);
});

test('runSupervisorChat guards opts, command, prompt, root redaction, talk results, and non-Error throws', async (t) => {
  const home = makeHome(t);
  await assert.rejects(() => runSupervisorChat('chat', null), (err) => {
    assert.equal(err instanceof TypeError, false);
    assert.match(err.message, /plain object/);
    return true;
  });
  await assert.rejects(() => runSupervisorChat('chat', Object.create(null)), /stderr must be a writable stream/);

  const badCmd = capture();
  assert.equal(await runSupervisorChat('  \0  ', {
    home, cwd: home, env: {}, stdout: badCmd.stdout, stderr: badCmd.stderr, prompt: 'x',
  }), 2);
  assert.match(badCmd.err, /command must be a non-empty string without NUL/);
  assert.equal(await runSupervisorChat(Symbol('chat'), {
    home, cwd: home, env: {}, stdout: badCmd.stdout, stderr: badCmd.stderr, prompt: 'x',
  }), 2);

  const badPrompt = capture();
  for (const prompt of [null, 1, Symbol('prompt'), Object.create(null), []]) {
    const code = await runSupervisorChat('chat', {
      home, cwd: home, env: {}, stdout: badPrompt.stdout, stderr: badPrompt.stderr, prompt,
    });
    assert.equal(code, 2);
  }
  assert.match(badPrompt.err, /prompt must be a string/);
  assert.match(badPrompt.err, /Symbol\(prompt\)/);
  assert.match(badPrompt.err, /\[object Object\]/);

  const emptyHome = capture();
  assert.equal(await runSupervisorChat('chat', {
    home: '', cwd: home, env: {}, stdout: emptyHome.stdout, stderr: emptyHome.stderr, prompt: '',
    [CHAT_HOOKS]: { formatStatus: async () => 'a/b should stay' },
  }), 2);
  assert.equal(emptyHome.out, '');
  assert.match(emptyHome.err, /home must be a non-blank string without NUL/);

  const rooted = capture();
  assert.equal(await runSupervisorChat('chat', {
    home: '/',
    cwd: '/tmp',
    env: {},
    stdout: rooted.stdout,
    stderr: rooted.stderr,
    status: true,
    prompt: '',
    [CHAT_HOOKS]: { formatStatus: async () => 'STATUS_MARKER/var/tmp C:\\share\\lane\n' },
  }), 0);
  assert.equal(rooted.out, 'STATUS_MARKER/var/tmp C:\\share\\lane\n');
  assert.doesNotMatch(rooted.out, /STATUS_MARKER~/);

  const windowsRoot = capture();
  assert.equal(await runSupervisorChat(' supervisor ', {
    home: '\\',
    cwd: '/tmp',
    env: {},
    stdout: windowsRoot.stdout,
    stderr: windowsRoot.stderr,
    status: true,
    prompt: '',
    [CHAT_HOOKS]: { formatStatus: async () => 'C:\\share\\lane\n' },
  }), 0);
  assert.equal(windowsRoot.out, 'C:\\share\\lane\n');

  const normal = capture();
  assert.equal(await runSupervisorChat('chat', {
    home: '/Users/me',
    cwd: '/tmp',
    env: {},
    stdout: normal.stdout,
    stderr: normal.stderr,
    status: true,
    prompt: '',
    [CHAT_HOOKS]: { formatStatus: async () => 'see /Users/me/proj status / still\n' },
  }), 0);
  assert.equal(normal.out, 'see ~/proj status / still\n');

  const malformed = [null, undefined, 'text', Symbol('reply'), { text: 1 }, { text: Symbol('text') }, { text: Object.create(null) }];
  const talkIo = capture();
  const seenSupervisors = [];
  for (const reply of malformed) {
    assert.equal(await runSupervisorChat('chat', {
      home,
      cwd: home,
      env: {},
      stdout: talkIo.stdout,
      stderr: talkIo.stderr,
      prompt: 'ping',
      supervisorAdapter: adapter(),
      [CHAT_HOOKS]: {
        talk: async () => reply,
        formatStatus: async () => 'status',
        createOutbox: (_home, options) => {
          seenSupervisors.push(options.supervisor);
          return { enqueue() {} };
        },
      },
    }), 1);
  }
  assert.match(talkIo.err, /malformed supervisor reply/);
  assert.equal(talkIo.out, '');
  assert.equal(seenSupervisors.length, malformed.length);
  assert.equal(seenSupervisors.every((name) => name === undefined), true);

  const okIo = capture();
  for (const reply of [{ text: '' }, { text: 'hello' }, { text: 'hello\n' }]) {
    assert.equal(await runSupervisorChat('chat', {
      home,
      cwd: home,
      env: {},
      stdout: okIo.stdout,
      stderr: okIo.stderr,
      prompt: 'ping',
      supervisorAdapter: adapter(),
      [CHAT_HOOKS]: {
        talk: async () => reply,
        formatStatus: async () => 'status',
        createOutbox: () => ({ enqueue() {} }),
      },
    }), 0, okIo.err);
  }
  assert.equal(okIo.out, 'hello\nhello\n');

  await addSupervisor(home, 'beta');
  const forwarded = [];
  const forwardIo = capture();
  assert.equal(await runSupervisorChat('chat', {
    home,
    cwd: home,
    env: {},
    stdout: forwardIo.stdout,
    stderr: forwardIo.stderr,
    supervisor: '  beta  ',
    prompt: 'ping beta',
    supervisorAdapter: adapter(),
    [CHAT_HOOKS]: {
      talk: async (input) => {
        forwarded.push(input.supervisor);
        return { text: 'ok' };
      },
      formatStatus: async () => '',
      createOutbox: (_home, options) => {
        forwarded.push(options);
        return { enqueue() {} };
      },
    },
  }), 0, forwardIo.err);
  assert.equal(forwarded[0].supervisor, 'beta');
  assert.equal(forwarded[1], 'beta');

  const thrown = [Symbol('boom'), Object.create(null), new Error('plain failure')];
  const throwIo = capture();
  for (const value of thrown) {
    assert.equal(await runSupervisorChat('chat', {
      home,
      cwd: home,
      env: {},
      stdout: throwIo.stdout,
      stderr: throwIo.stderr,
      prompt: 'ping',
      supervisorAdapter: adapter(),
      [CHAT_HOOKS]: {
        talk: async () => { throw value; },
        formatStatus: async () => '',
        createOutbox: () => ({ enqueue() {} }),
      },
    }), 1);
  }
  assert.match(throwIo.err, /solosteward chat: Symbol\(boom\)/);
  assert.match(throwIo.err, /solosteward chat: \[object Object\]/);
  assert.match(throwIo.err, /solosteward chat: plain failure/);
  assert.doesNotMatch(throwIo.err, /TypeError/);

  const broken = {
    home,
    cwd: home,
    env: {},
    stdout: { write() { return true; } },
    stderr: { write() { throw new TypeError('stderr broke'); } },
    prompt: 'ping',
    supervisorAdapter: adapter(),
    [CHAT_HOOKS]: {
      talk: async () => { throw Object.create(null); },
      formatStatus: async () => '',
      createOutbox: () => ({ enqueue() {} }),
    },
  };
  assert.equal(await runSupervisorChat('chat', broken), 1);

  const flagIo = capture();
  let talked = 0;
  assert.equal(await runSupervisorChat('chat', {
    home,
    cwd: home,
    env: {},
    stdout: flagIo.stdout,
    stderr: flagIo.stderr,
    prompt: 'ping',
    reset: 'yes',
    stop: 1,
    history: 'true',
    status: 'true',
    supervisorAdapter: adapter(),
    [CHAT_HOOKS]: {
      talk: async () => { talked += 1; return { text: 'talked' }; },
      formatStatus: async () => '',
      createOutbox: () => ({ enqueue() {} }),
    },
  }), 0, flagIo.err);
  assert.equal(talked, 1);
  assert.match(flagIo.out, /talked/);
  assert.doesNotMatch(flagIo.out, /supervisor session reset/);
});

test('handleChat guards context, flags, positionals, and strict booleans', async (t) => {
  const home = makeHome(t);
  for (const ctx of [null, undefined, 'ctx', 1, true, Symbol('ctx')]) {
    assert.equal(await handleChat(ctx), 2);
  }
  assert.equal(await handleChat(Object.create(null)), 2);
  const missingStderr = capture();
  assert.equal(await handleChat({ stdout: missingStderr.stdout, parsed: { positionals: [], values: {} } }), 2);

  const badStdout = capture();
  assert.equal(await handleChat({
    cmd: 'chat',
    stdout: { write: 'nope' },
    stderr: badStdout.stderr,
    parsed: { positionals: ['chat'], values: {} },
    home,
    cwd: home,
    env: {},
    deps: {},
  }), 2);
  assert.match(badStdout.err, /stdout must be a writable stream/);

  const badArgs = capture();
  for (const parsed of [undefined, null, 'parsed', [], Object.create(null), { positionals: 'chat', values: {} }, { positionals: ['chat'], values: null }, { positionals: ['chat'], values: [] }]) {
    assert.equal(await handleChat({
      cmd: 'chat',
      stdout: badArgs.stdout,
      stderr: badArgs.stderr,
      parsed,
      home,
      cwd: home,
      env: {},
      stdin: stdin(),
      spawnFn: () => {},
      deps: {},
    }), 2);
  }
  assert.match(badArgs.err, /invalid arguments/);

  for (const badHome of ['', '   ', '\0', 'bad\0home', null, 1, Symbol('home'), Object.create(null)]) {
    const { io, ctx } = baseCtx(badHome);
    assert.equal(await handleChat(ctx), 2);
    assert.match(io.err, /home must be a non-blank string without NUL/);
    if (typeof badHome === 'symbol') assert.match(io.err, /Symbol\(home\)/);
    if (badHome && typeof badHome === 'object' && !Array.isArray(badHome)) assert.match(io.err, /\[object Object\]/);
  }

  const symbolPos = capture();
  assert.equal(await handleChat({
    ...baseCtx(home, {}, ['chat', Symbol('extra')]).ctx,
    stdout: symbolPos.stdout,
    stderr: symbolPos.stderr,
  }), 2);
  assert.match(symbolPos.err, /positional arguments must be strings \(Symbol\(extra\)\)/);

  const nullProtoPos = capture();
  assert.equal(await handleChat({
    cmd: 'chat',
    parsed: { positionals: ['chat', Object.create(null)], values: Object.create(null) },
    home,
    cwd: home,
    env: {},
    stdin: stdin(),
    stdout: nullProtoPos.stdout,
    stderr: nullProtoPos.stderr,
    spawnFn: () => {},
    deps: {},
  }), 2);
  assert.match(nullProtoPos.err, /positional arguments must be strings \(\[object Object\]\)/);

  const { io: messageIo, ctx: messageCtx } = baseCtx(home, { message: Symbol('msg') });
  assert.equal(await handleChat(messageCtx), 2);
  assert.match(messageIo.err, /--message must be a string/);
  assert.match(messageIo.err, /Symbol\(msg\)/);
  const { io: harnessIo, ctx: harnessCtx } = baseCtx(home, { harness: 1 });
  assert.equal(await handleChat(harnessCtx), 2);
  assert.match(harnessIo.err, /--harness must be a string/);
  const { io: modelIo, ctx: modelCtx } = baseCtx(home, { model: Object.create(null) });
  assert.equal(await handleChat(modelCtx), 2);
  assert.match(modelIo.err, /--model must be a string/);
  assert.match(modelIo.err, /\[object Object\]/);
  const { io: effortIo, ctx: effortCtx } = baseCtx(home, { effort: false });
  assert.equal(await handleChat(effortCtx), 2);
  assert.match(effortIo.err, /--effort must be a string/);

  const { io: wsIo, ctx: wsCtx } = baseCtx(home, {}, ['chat'], { workspaceFlag: 'bad\0' });
  assert.equal(await handleChat(wsCtx), 2);
  assert.match(wsIo.err, /--workspace must not contain NUL/);

  const inherited = Object.create({ supervisor: 'beta', reset: true, stop: true, history: true });
  const inheritedCtx = baseCtx(home, inherited);
  assert.equal(await handleChat(inheritedCtx.ctx), 2);
  assert.match(inheritedCtx.io.err, /invalid arguments/);
  assert.doesNotMatch(inheritedCtx.io.err, /unknown supervisor/);

  const nullValues = Object.create(null);
  nullValues.history = true;
  const nullProtoValues = baseCtx(home, nullValues);
  assert.equal(await handleChat(nullProtoValues.ctx), 0, nullProtoValues.io.err);
  assert.match(nullProtoValues.io.out, /supervisor session history: \(empty\)/);

  let talked = 0;
  const loose = baseCtx(home, { reset: 'yes', stop: 1, history: 'true', message: 'ping' });
  loose.ctx[CHAT_HOOKS] = {
    talk: async () => { talked += 1; return { text: 'talked' }; },
    formatStatus: async () => '',
    createOutbox: () => ({ enqueue() {} }),
  };
  assert.equal(await handleChat(loose.ctx), 0, loose.io.err);
  assert.equal(talked, 1);
  assert.match(loose.io.out, /talked/);
  assert.doesNotMatch(loose.io.out, /supervisor session reset/);

  const resetIo = capture();
  const resetCtx = baseCtx(home, { reset: true }).ctx;
  resetCtx.stdout = resetIo.stdout;
  resetCtx.stderr = resetIo.stderr;
  assert.equal(await handleChat(resetCtx), 0, resetIo.err);
  assert.match(resetIo.out, /supervisor session reset/);

  const throwing = {
    ...baseCtx(home, {}, ['chat', Symbol('extra')]).ctx,
    stderr: { write() { throw new TypeError('stderr broke'); } },
  };
  assert.equal(await handleChat(throwing), 2);

  const configPath = supervisorConfigPath(home);
  mkdirSync(join(configPath, '..'), { recursive: true });
  writeFileSync(configPath, '{');
  assert.equal(await readSupervisorConfigRow(configPath), null);
});
