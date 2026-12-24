import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

import {
  childSpawn,
  parseCliArgs,
  readEnvString,
  resolveSupervisorFlag,
  resolveWorkspace,
  USAGE,
} from '../../runtime/cli/args.ts';

function capture() {
  const lines = [];
  return {
    lines,
    stderr: {
      write(text) {
        lines.push(String(text));
      },
    },
  };
}

test('parseCliArgs accepts string argv and rejects malformed argv without throwing', () => {
  const ok = capture();
  const parsed = parseCliArgs(['doctor', '--workspace', '/tmp/ws'], 'doctor', ok.stderr);
  assert.equal(parsed.values.workspace, '/tmp/ws');
  assert.deepEqual(parsed.positionals, ['doctor']);
  assert.deepEqual(ok.lines, []);

  const chat = parseCliArgs(['chat', '--status'], 'chat', ok.stderr);
  assert.equal(chat.values.status, true);
  const status = parseCliArgs(['status', '--status', 'pending'], 'status', ok.stderr);
  assert.equal(status.values.status, 'pending');

  const bad = capture();
  for (const argv of [null, undefined, 'status', 1, true, { 0: 'status', length: 1 }, Symbol('argv'), Object.create(null), ['status', 1], ['status', null], ['status', Symbol('x')], [undefined]]) {
    assert.equal(parseCliArgs(argv, 'status', bad.stderr), null);
  }
  assert.ok(bad.lines.every((line) => line.startsWith('solosteward: argv must be an array of strings\n') && line.includes(USAGE)));

  assert.equal(parseCliArgs(null, 'status', null), null);
  assert.deepEqual(parseCliArgs(['nope'], Symbol('cmd'), undefined).positionals, ['nope']);
  assert.equal(parseCliArgs(Object.create(null), Object.create(null), { write: 'nope' }), null);
  assert.equal(parseCliArgs(['status', 1], 'status', { write() { throw Symbol('write'); } }), null);
});

test('parseCliArgs formats Error, Symbol, and null-prototype throws without throwing', () => {
  const unknown = capture();
  assert.equal(parseCliArgs(['status', '--not-a-flag'], 'status', unknown.stderr), null);
  assert.match(unknown.lines[0], /^solosteward: /);
  assert.match(unknown.lines[0], /usage: solosteward/);
  assert.equal(unknown.lines[0].includes('TypeError'), false);

  const symbolArgv = new Proxy(['status', '--workspace'], {
    get(target, prop, receiver) {
      if (prop === '1') throw Symbol('boom');
      return Reflect.get(target, prop, receiver);
    },
  });
  const symbolErr = capture();
  assert.equal(parseCliArgs(symbolArgv, 'status', symbolErr.stderr), null);
  assert.match(symbolErr.lines[0], /solosteward: Symbol\(boom\)/);

  const nullProtoArgv = new Proxy(['status', '--workspace'], {
    get(target, prop, receiver) {
      if (prop === '1') throw Object.create(null);
      return Reflect.get(target, prop, receiver);
    },
  });
  const nullProtoErr = capture();
  assert.equal(parseCliArgs(nullProtoArgv, Object.create(null), nullProtoErr.stderr), null);
  assert.match(nullProtoErr.lines[0], /solosteward: \[object Object\]/);
  assert.equal(parseCliArgs(symbolArgv, 'status', { write() { throw Object.create(null); } }), null);
});

test('readEnvString ignores nullish, non-objects, blank, non-strings, prototype keys, and symbols', () => {
  assert.equal(readEnvString(null, 'A', 'B'), '');
  assert.equal(readEnvString(undefined, 'A', 'B'), '');
  assert.equal(readEnvString('PATH', '0', '1'), '');
  assert.equal(readEnvString(1, 'A', 'B'), '');
  assert.equal(readEnvString(false, 'A', 'B'), '');
  assert.equal(readEnvString(Symbol('env'), 'A', 'B'), '');
  assert.equal(readEnvString(() => {}, 'A', 'B'), '');

  const proto = { FALLBACK: 'inherited', PRIMARY: 'also-inherited' };
  const env = Object.create(proto);
  assert.equal(readEnvString(env, 'PRIMARY', 'FALLBACK'), '');
  env.PRIMARY = '  own  ';
  env.FALLBACK = '  fallback  ';
  assert.equal(readEnvString(env, 'PRIMARY', 'FALLBACK'), 'own');
  env.PRIMARY = '   ';
  assert.equal(readEnvString(env, 'PRIMARY', 'FALLBACK'), 'fallback');
  env.FALLBACK = 12;
  assert.equal(readEnvString(env, 'PRIMARY', 'FALLBACK'), '');

  const bag = Object.create(null);
  bag.A = ' from-null-proto ';
  bag[Symbol('secret')] = 'hidden';
  assert.equal(readEnvString(bag, 'A', 'B'), 'from-null-proto');
  assert.equal(readEnvString(bag, Symbol('secret'), 'A'), 'from-null-proto');
  assert.equal(readEnvString(bag, Symbol('secret'), Symbol('A')), '');
  assert.equal(readEnvString(bag, '', 'A'), 'from-null-proto');
  assert.equal(readEnvString(bag, '   ', 'A'), 'from-null-proto');
  assert.equal(readEnvString(bag, 'toString', 'constructor'), '');
  assert.equal(readEnvString({ A: 1, B: false, C: null, D: 'd' }, 'A', 'D'), 'd');

  const throwing = {};
  Object.defineProperty(throwing, 'A', { get() { throw new TypeError('secret'); } });
  throwing.B = 'ok';
  assert.equal(readEnvString(throwing, 'A', 'B'), 'ok');
});

test('childSpawn validates parent and rejects malformed command or args', () => {
  const sentinel = () => 'parent';
  assert.equal(childSpawn(sentinel, {}), sentinel);
  assert.equal(typeof childSpawn(undefined, null), 'function');
  assert.equal(typeof childSpawn(undefined, Symbol('env')), 'function');

  for (const parent of [null, 0, false, '', 'spawn', {}, Object.create(null), Symbol('parent')]) {
    assert.throws(() => childSpawn(parent, {}), (err) => err instanceof TypeError && /parent must be a function/.test(err.message));
  }

  const run = childSpawn(undefined, null);
  for (const command of [null, undefined, 1, '', '   ', 'bad\0cmd', Symbol('cmd'), Object.create(null), new String('node')]) {
    assert.throws(() => run(command, [], null), (err) => (
      err instanceof TypeError && /command must be a non-blank string without NUL bytes/.test(err.message)
    ));
  }
  for (const args of [null, undefined, 'arg', 1, Symbol('args'), Object.create(null), ['ok', 1], ['a\0b'], [Symbol('a')]]) {
    assert.throws(() => run('node', args, null), (err) => (
      err instanceof TypeError && /args must be an array of strings without NUL bytes/.test(err.message)
    ));
  }
  const throwingArgs = new Proxy(['ok'], {
    get(target, prop, receiver) {
      if (prop === '0') throw Object.create(null);
      return Reflect.get(target, prop, receiver);
    },
  });
  assert.throws(() => run(process.execPath, throwingArgs, null), TypeError);
});

test('childSpawn fallback does not throw on nullish, non-object, or throwing options and env', async () => {
  const env = Object.create(null);
  env.PATH = process.env.PATH;
  const run = childSpawn(undefined, env);
  const cases = [
    null,
    undefined,
    Symbol('options'),
    1,
    'ignore',
    Object.create(null),
    { stdio: 'ignore', env, cwd: process.cwd() },
  ];
  for (const options of cases) {
    const child = run(process.execPath, ['-e', 'process.exit(0)'], options);
    const [code] = await once(child, 'close');
    assert.equal(code, 0);
  }

  const throwing = {};
  Object.defineProperty(throwing, 'stdio', { get() { throw new TypeError('stdio'); } });
  Object.defineProperty(throwing, 'env', { get() { throw Object.create(null); } });
  Object.defineProperty(throwing, 'cwd', { get() { throw Symbol('cwd'); } });
  const child = childSpawn(undefined, null)(process.execPath, ['-e', 'process.exit(0)'], throwing);
  const [code] = await once(child, 'close');
  assert.equal(code, 0);
});

test('resolveWorkspace rejects malformed cwd and flag instead of leaking Node errors', async () => {
  const root = mkdtempSync(join(tmpdir(), 'cli-args-ws-'));
  try {
    writeFileSync(join(root, '.git'), 'gitdir: fake\n');
    const sub = join(root, 'sub');
    mkdirSync(sub);
    writeFileSync(join(sub, '.git'), '');
    assert.equal(await resolveWorkspace(root, undefined), resolve(root));
    assert.equal(await resolveWorkspace(root, 'sub'), resolve(sub));
    assert.equal(await resolveWorkspace(root, '.'), resolve(root));

    for (const cwd of [null, undefined, 1, false, '', '   ', 'bad\0path', Symbol('cwd'), Object.create(null), new String(root)]) {
      await assert.rejects(() => resolveWorkspace(cwd, undefined), (err) => (
        err instanceof Error
        && err.message === 'cwd must be a non-blank string without NUL bytes'
        && !String(err.message).includes('ERR_INVALID_ARG_TYPE')
      ));
    }
    for (const flag of [null, 0, false, '', '   ', 'sub\0', Symbol('flag'), Object.create(null), new String('sub')]) {
      await assert.rejects(() => resolveWorkspace(root, flag), (err) => (
        err instanceof Error
        && err.message === 'workspace must be a non-blank string without NUL bytes'
        && !/ERR_INVALID_ARG_TYPE|null bytes/.test(err.message)
      ));
    }
    await assert.rejects(() => resolveWorkspace(join(root, 'missing'), undefined), /not a git work tree/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('resolveSupervisorFlag rejects malformed raw and normalizes cmd and stderr', async () => {
  const seen = capture();
  assert.deepEqual(await resolveSupervisorFlag(undefined, 'add', seen.stderr), { ok: true, supervisor: undefined });
  assert.deepEqual(await resolveSupervisorFlag('  main  ', 'add', seen.stderr), { ok: true, supervisor: 'main' });
  assert.deepEqual(seen.lines, []);

  const empty = capture();
  assert.deepEqual(await resolveSupervisorFlag('   ', 'add', empty.stderr), { ok: false, code: 2 });
  assert.equal(empty.lines[0], 'solosteward add: --supervisor must not be empty\n');

  const nul = capture();
  assert.deepEqual(await resolveSupervisorFlag('ab\0c', '  chat  ', nul.stderr), { ok: false, code: 2 });
  assert.equal(nul.lines[0], 'solosteward chat: --supervisor must not contain NUL bytes\n');

  const nonString = capture();
  for (const raw of [null, 1, false, Symbol('raw'), Object.create(null), ['main'], new String('main')]) {
    assert.deepEqual(await resolveSupervisorFlag(raw, 'add', nonString.stderr), { ok: false, code: 2 });
  }
  assert.ok(nonString.lines.every((line) => line === 'solosteward add: --supervisor must be a string\n'));

  const quiet = await resolveSupervisorFlag(Symbol('raw'), Symbol('cmd'), null);
  assert.deepEqual(quiet, { ok: false, code: 2 });
  const blankCmd = await resolveSupervisorFlag('', '   ', { write: 1 });
  assert.deepEqual(blankCmd, { ok: false, code: 2 });
  const nulCmd = capture();
  assert.deepEqual(await resolveSupervisorFlag(1, 'add\0', nulCmd.stderr), { ok: false, code: 2 });
  assert.equal(nulCmd.lines[0], 'solosteward: --supervisor must be a string\n');
  const objectCmd = capture();
  assert.deepEqual(await resolveSupervisorFlag(Object.create(null), Object.create(null), objectCmd.stderr), { ok: false, code: 2 });
  assert.equal(objectCmd.lines[0], 'solosteward: --supervisor must be a string\n');

  const invalid = capture();
  assert.deepEqual(await resolveSupervisorFlag('bad name', 'add', invalid.stderr), { ok: false, code: 2 });
  assert.match(invalid.lines[0], /^solosteward add: invalid supervisor name: bad name/);
  assert.deepEqual(await resolveSupervisorFlag('bad name', 'add', { write() { throw Object.create(null); } }), { ok: false, code: 2 });
});

test('resolveSupervisorFlag formats Symbol and null-prototype throws from name validation', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cli-args-hook-'));
  try {
    writeFileSync(join(dir, 'fake-registry.mjs'), `
      export function assertSafeSupervisorName(name) {
        if (name === 'sym') throw Symbol('boom');
        if (name === 'nil') throw Object.create(null);
        return name;
      }
    `);
    writeFileSync(join(dir, 'hooks.mjs'), `
      import { pathToFileURL } from 'node:url';
      const fake = pathToFileURL(${JSON.stringify(join(dir, 'fake-registry.mjs'))}).href;
      export async function resolve(specifier, context, nextResolve) {
        if (specifier === '../registry.ts' || specifier.endsWith('/registry.ts')) {
          return { shortCircuit: true, url: fake };
        }
        return nextResolve(specifier, context);
      }
    `);
    writeFileSync(join(dir, 'register.mjs'), `
      import { register } from 'node:module';
      register(${JSON.stringify(pathToFileURL(join(dir, 'hooks.mjs')).href)}, import.meta.url);
    `);
    const argsUrl = pathToFileURL(join(import.meta.dirname, '../../runtime/cli/args.ts')).href;
    const script = `
      import { resolveSupervisorFlag } from ${JSON.stringify(argsUrl)};
      const lines = [];
      const stderr = { write(text) { lines.push(String(text)); } };
      const symbol = await resolveSupervisorFlag('sym', Symbol('cmd'), stderr);
      const nil = await resolveSupervisorFlag('nil', Object.create(null), stderr);
      const blank = await resolveSupervisorFlag('sym', '   ', { write() { throw Symbol('write'); } });
      if (symbol.ok !== false || symbol.code !== 2 || nil.ok !== false || nil.code !== 2 || blank.ok !== false) {
        console.error('unexpected result', JSON.stringify({ symbol, nil, blank }));
        process.exit(1);
      }
      if (lines[0] !== 'solosteward: Symbol(boom)\\n') {
        console.error('missing symbol line', JSON.stringify(lines));
        process.exit(1);
      }
      if (lines[1] !== 'solosteward: [object Object]\\n') {
        console.error('missing null-prototype line', JSON.stringify(lines));
        process.exit(1);
      }
      console.log('ok');
    `;
    const result = spawnSync(process.execPath, ['--import', join(dir, 'register.mjs'), '--input-type=module', '-e', script], {
      encoding: 'utf8',
    });
    assert.equal(result.status, 0, result.stderr || result.stdout);
    assert.match(result.stdout, /ok/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
