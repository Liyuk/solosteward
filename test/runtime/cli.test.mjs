import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { V2_COMMANDS, USAGE } from '../../runtime/cli/args.ts';
import { COMMAND_HANDLERS, DEFAULT_SETTINGS, main } from '../../runtime/cli.ts';

const NON_ARRAY_ARGV = [null, undefined, 'status', 1, true, { 0: 'status', length: 1 }, Symbol('argv'), Object.create(null)];
const NON_STRING_CMDS = [1, false, Symbol('cmd'), Object.create(null), { toString() { throw new TypeError('cmd'); } }];
const NON_OBJECT_DEPS = [null, 'deps', 1, false, Symbol('deps'), () => {}, []];
const BAD_PATHS = ['', '   ', 'bad\0path', Symbol('path'), Object.create(null), 1, new String('/tmp')];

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

function gitWorkspace(t, withSettings = false) {
  const dir = mkdtempSync(join(tmpdir(), 'cli-main-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, '.git'));
  if (withSettings) {
    mkdirSync(join(dir, '.solosteward'), { recursive: true });
    writeFileSync(join(dir, '.solosteward', 'settings.json'), JSON.stringify(DEFAULT_SETTINGS));
  }
  return dir;
}

function doctorReadyWorkspace(t) {
  const dir = gitWorkspace(t, false);
  const settings = {
    ...DEFAULT_SETTINGS,
    e2e: { command: 'node -e 0', timeoutMs: 600000, checkName: 'e2e' },
    roles: {
      implementer: { mode: 'native', harness: 'grok', model: 'm' },
      reviewer: { mode: 'native', harness: 'grok', model: 'm' },
      fixer: { mode: 'native', harness: 'grok', model: 'm' },
    },
    merge: { ...DEFAULT_SETTINGS.merge, requiredChecks: ['check'] },
  };
  mkdirSync(join(dir, '.solosteward'), { recursive: true });
  writeFileSync(join(dir, '.solosteward', 'settings.json'), JSON.stringify(settings));
  return dir;
}

/** Throws after doctor validation so both guarded and unguarded handlers surface the value. */
function throwingClients(thrown) {
  return {
    native: { run: async () => {} },
    resolveProductionClients() {
      throw thrown;
    },
  };
}

test('COMMAND_HANDLERS is a frozen null-prototype map looked up with Object.hasOwn', () => {
  assert.equal(Object.getPrototypeOf(COMMAND_HANDLERS), null);
  assert.equal(Object.isFrozen(COMMAND_HANDLERS), true);
  assert.equal(Object.hasOwn(COMMAND_HANDLERS, 'toString'), false);
  assert.equal(Object.hasOwn(COMMAND_HANDLERS, 'constructor'), false);
  assert.equal(Object.hasOwn(COMMAND_HANDLERS, '__proto__'), false);
  assert.equal(Object.hasOwn(COMMAND_HANDLERS, 'valueOf'), false);
  assert.equal('toString' in COMMAND_HANDLERS, false);
  for (const cmd of V2_COMMANDS) {
    assert.equal(Object.hasOwn(COMMAND_HANDLERS, cmd), true);
    assert.equal(typeof COMMAND_HANDLERS[cmd], 'function');
  }
  assert.equal(Object.keys(COMMAND_HANDLERS).length, V2_COMMANDS.size);
  assert.throws(() => {
    COMMAND_HANDLERS.doctor = () => 0;
  }, TypeError);
});

test('prototype-key commands never dispatch and return usage', async () => {
  V2_COMMANDS.add('toString');
  V2_COMMANDS.add('constructor');
  V2_COMMANDS.add('__proto__');
  try {
    for (const cmd of ['toString', 'constructor', '__proto__', 'valueOf', 'hasOwnProperty']) {
      const io = capture();
      const code = await main([cmd], { stdout: io.stdout, stderr: io.stderr });
      assert.equal(code, 2);
      assert.match(io.err, new RegExp(`solosteward: unknown command: ${cmd}\\n`));
      assert.match(io.err, /usage: solosteward <command>/);
      assert.equal(io.out, '');
    }
  } finally {
    V2_COMMANDS.delete('toString');
    V2_COMMANDS.delete('constructor');
    V2_COMMANDS.delete('__proto__');
  }
});

test('malformed argv and non-string commands return 2 with usage and do not throw', async () => {
  for (const argv of NON_ARRAY_ARGV) {
    const io = capture();
    const code = await main(argv, { stdout: io.stdout, stderr: io.stderr });
    assert.equal(code, 2);
    assert.match(io.err, /solosteward: argv must be an array of strings\n/);
    assert.match(io.err, /usage: solosteward <command>/);
    assert.equal(io.err.includes('TypeError'), false);
  }

  const missing = capture();
  assert.equal(await main([], { stdout: missing.stdout, stderr: missing.stderr }), 2);
  assert.doesNotMatch(missing.err, /unknown command:/);
  assert.match(missing.err, /^usage: solosteward <command>/);

  const blank = capture();
  assert.equal(await main([''], { stdout: blank.stdout, stderr: blank.stderr }), 2);
  assert.doesNotMatch(blank.err, /unknown command:/);

  for (const cmd of NON_STRING_CMDS) {
    const io = capture();
    const code = await main([cmd], { stdout: io.stdout, stderr: io.stderr });
    assert.equal(code, 2);
    assert.match(io.err, /solosteward: unknown command: /);
    assert.match(io.err, /usage: solosteward <command>/);
    assert.equal(io.err.includes('TypeError'), false);
  }
  const symbolCmd = capture();
  assert.equal(await main([Symbol('cmd')], { stdout: symbolCmd.stdout, stderr: symbolCmd.stderr }), 2);
  assert.match(symbolCmd.err, /unknown command: Symbol\(cmd\)/);
  const nullProtoCmd = capture();
  assert.equal(await main([Object.create(null)], { stdout: nullProtoCmd.stdout, stderr: nullProtoCmd.stderr }), 2);
  assert.match(nullProtoCmd.err, /unknown command: \[object Object\]/);

  const throwingArgv = new Proxy(['doctor'], {
    get(target, prop, receiver) {
      if (prop === '0') throw Symbol('argv');
      return Reflect.get(target, prop, receiver);
    },
  });
  const thrown = capture();
  assert.equal(await main(throwingArgv, { stdout: thrown.stdout, stderr: thrown.stderr }), 2);
  assert.match(thrown.err, /argv must be an array of strings/);
  assert.ok(thrown.err.includes(USAGE));
});

test('malformed deps, streams, env, and paths return 2 without TypeError', async () => {
  for (const deps of NON_OBJECT_DEPS) {
    assert.equal(await main(['doctor'], deps), 2);
  }

  const nullProtoDeps = Object.create(null);
  const nullProtoIo = capture();
  nullProtoDeps.stdout = nullProtoIo.stdout;
  nullProtoDeps.stderr = nullProtoIo.stderr;
  assert.equal(await main(['no-such-command'], nullProtoDeps), 2);
  assert.match(nullProtoIo.err, /unknown command: no-such-command/);

  const stdinIo = capture();
  for (const stdin of [Symbol('stdin'), 'tty', 1, false]) {
    const code = await main(['doctor'], { stdin, stdout: stdinIo.stdout, stderr: stdinIo.stderr });
    assert.equal(code, 2);
  }
  assert.match(stdinIo.err, /stdin must be a stream/);
  assert.equal(stdinIo.err.includes('TypeError'), false);

  const stdoutIo = capture();
  for (const stdout of [Object.create(null), { write: 'nope' }, 'out', 1, Symbol('stdout')]) {
    assert.equal(await main(['doctor'], { stdout, stderr: stdoutIo.stderr }), 2);
  }
  assert.match(stdoutIo.err, /stdout must be a writable stream/);

  for (const stderr of [Object.create(null), { write: 'nope' }, Symbol('stderr'), 1, 'err']) {
    const io = capture();
    assert.equal(await main(['doctor'], { stdout: io.stdout, stderr }), 2);
  }

  const envIo = capture();
  for (const env of ['PATH', 1, Symbol('env'), [], () => {}, new Date(), Object.create(new Date())]) {
    assert.equal(await main(['doctor'], { env, stdout: envIo.stdout, stderr: envIo.stderr }), 2);
  }
  assert.match(envIo.err, /env must be a plain object/);
  assert.equal(envIo.err.includes('TypeError'), false);

  const cwdIo = capture();
  for (const cwd of BAD_PATHS) {
    assert.equal(await main(['doctor'], { cwd, stdout: cwdIo.stdout, stderr: cwdIo.stderr }), 2);
  }
  assert.match(cwdIo.err, /cwd must be a non-blank string without NUL/);

  const homeIo = capture();
  for (const home of [Symbol('home'), Object.create(null), 1, 'bad\0home', new String('/tmp')]) {
    assert.equal(await main(['doctor'], { home, stdout: homeIo.stdout, stderr: homeIo.stderr }), 2);
  }
  assert.match(homeIo.err, /home must be a string without NUL/);

  const entryIo = capture();
  for (const entryPath of [Symbol('entry'), Object.create(null), 1, 'bad\0path', new String('/tmp/entry')]) {
    assert.equal(await main(['doctor'], { entryPath, stdout: entryIo.stdout, stderr: entryIo.stderr }), 2);
  }
  assert.match(entryIo.err, /entryPath must be a string without NUL/);
  assert.equal(entryIo.err.includes('TypeError'), false);

  // Blank entry paths are a no-pin input here, but doctor may reject them before the git check.
  const blankEntryCwd = mkdtempSync(join(tmpdir(), 'cli-main-entry-'));
  try {
    for (const entryPath of ['', '   ', '\t']) {
      const io = capture();
      const code = await main(['doctor'], {
        cwd: blankEntryCwd,
        entryPath,
        stdout: io.stdout,
        stderr: io.stderr,
      });
      assert.equal(code, 2);
      assert.equal(io.err.includes('TypeError'), false);
      assert.ok(
        io.err === 'solosteward: not a git work tree\n'
          || /entryPath must be a non-blank string without NUL/.test(io.err),
        io.err,
      );
    }
  } finally {
    rmSync(blankEntryCwd, { recursive: true, force: true });
  }

  const spawnIo = capture();
  for (const spawnFn of [null, 1, 'spawn', Object.create(null), Symbol('spawn')]) {
    assert.equal(await main(['doctor'], { spawnFn, stdout: spawnIo.stdout, stderr: spawnIo.stderr }), 2);
  }
  assert.match(spawnIo.err, /spawnFn must be a function/);
});

test('empty, root, and whitespace homes do not corrupt caught error text', async (t) => {
  const cwd = mkdtempSync(join(tmpdir(), 'cli-main-nongit-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  for (const home of ['', '   ', '\t', '/', '\\']) {
    const io = capture();
    const code = await main(['doctor'], { cwd, home, stdout: io.stdout, stderr: io.stderr });
    assert.equal(code, 2);
    assert.equal(io.err, 'solosteward: not a git work tree\n');
  }

  const workspace = doctorReadyWorkspace(t);
  for (const home of ['', '   ', '/', '\\']) {
    const io = capture();
    const code = await main(['doctor'], {
      cwd: workspace,
      home,
      ...throwingClients(new Error('see /var/tmp/file')),
      stdout: io.stdout,
      stderr: io.stderr,
    });
    assert.equal(code, 1, io.err);
    assert.equal(io.err, 'solosteward doctor: see /var/tmp/file\n');
  }

  const home = mkdtempSync(join(tmpdir(), 'cli-main-home-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const redacted = capture();
  const code = await main(['doctor'], {
    cwd: workspace,
    home,
    ...throwingClients(new Error(`failed under ${home}/state/score`)),
    stdout: redacted.stdout,
    stderr: redacted.stderr,
  });
  assert.equal(code, 1);
  assert.equal(redacted.err, 'solosteward doctor: failed under ~/state/score\n');
  assert.equal(redacted.err.includes(home), false);
});

test('caught non-Error throws and non-string Error messages are formatted without TypeError', async (t) => {
  const brokenCwd = mkdtempSync(join(tmpdir(), 'cli-main-broken-'));
  t.after(() => rmSync(brokenCwd, { recursive: true, force: true }));
  const workspace = doctorReadyWorkspace(t);
  const cases = [
    [Symbol('boom'), 'solosteward doctor: Symbol(boom)\n'],
    [Object.create(null), 'solosteward doctor: [object Object]\n'],
    [null, 'solosteward doctor: null\n'],
  ];
  for (const [thrown, expected] of cases) {
    const io = capture();
    const code = await main(['doctor'], {
      cwd: workspace,
      home: '/tmp/home',
      ...throwingClients(thrown),
      stdout: io.stdout,
      stderr: io.stderr,
    });
    assert.equal(code, 1);
    assert.equal(io.err, expected);
  }

  const symbolMessage = new Error('placeholder');
  Object.defineProperty(symbolMessage, 'message', { value: Symbol('msg') });
  const nullProtoMessage = new Error('placeholder');
  Object.defineProperty(nullProtoMessage, 'message', { value: Object.create(null) });
  const throwingMessage = new Error('placeholder');
  Object.defineProperty(throwingMessage, 'message', { get() { throw Symbol('msg'); } });
  for (const thrown of [symbolMessage, nullProtoMessage, throwingMessage]) {
    const io = capture();
    const code = await main(['doctor'], {
      cwd: workspace,
      home: '/',
      ...throwingClients(thrown),
      stdout: io.stdout,
      stderr: io.stderr,
    });
    assert.equal(code, 1);
    assert.equal(io.err, 'solosteward doctor: Error\n');
  }

  const broken = capture();
  const stderr = {
    write() {
      throw Object.create(null);
    },
  };
  const code = await main(['doctor'], {
    cwd: brokenCwd,
    home: '',
    stdout: broken.stdout,
    stderr,
  });
  assert.equal(code, 2);
});
