import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import test from 'node:test';

import { executableOnPath, isolatedChildEnv, splitPath, spawnChildEnv } from '../../runtime/pipeline/env.ts';

test('spawnChildEnv scrubs forbidden GitHub, SSH, and token env vars case-insensitively', () => {
  const result = spawnChildEnv({
    GH_TOKEN: 'upper-gh',
    gh_token: 'lower-gh',
    GitHub_Token: 'mixed-github',
    gh_host: 'example.ghe.com',
    ssh_auth_sock: '/tmp/agent.sock',
    Git_AskPass: '/bin/false',
    ssh_askpass: '/bin/false',
    Gh_Config_Dir: '/tmp/gh',
    gh_custom_flag: '1',
    github_api_url: 'https://api.example.com',
    api_token: 'secret-api',
    My_Secret_Token: 'secret-mixed',
    PATH: '/usr/bin',
    HOME: '/home/test',
    TOKEN_PREFIX: 'keep-me',
  });

  assert.deepEqual(result, {
    PATH: '/usr/bin',
    HOME: '/home/test',
    TOKEN_PREFIX: 'keep-me',
  });
});

test('isolatedChildEnv creates isolated config dirs, scrubs mixed-case secrets, and cleans up', async () => {
  const { env, cleanup } = await isolatedChildEnv({
    github_token: 'secret',
    gh_host: 'example.com',
    api_token: 'secret-2',
    PATH: '/usr/bin',
  });

  assert.equal(env.github_token, undefined);
  assert.equal(env.gh_host, undefined);
  assert.equal(env.api_token, undefined);
  assert.equal(env.PATH, '/usr/bin');
  assert.ok(env.GH_CONFIG_DIR && existsSync(env.GH_CONFIG_DIR));
  assert.ok(env.GIT_CONFIG_GLOBAL && existsSync(env.GIT_CONFIG_GLOBAL));
  assert.equal(env.GIT_CONFIG_NOSYSTEM, '1');
  assert.equal(env.GIT_TERMINAL_PROMPT, '0');

  const ghDir = env.GH_CONFIG_DIR;
  const gitGlobal = env.GIT_CONFIG_GLOBAL;
  await cleanup();
  assert.equal(existsSync(ghDir), false);
  assert.equal(existsSync(gitGlobal), false);
});

test('isolatedChildEnv cleans up created temp dirs if setup fails', async (t) => {
  const fakeTmp = mkdtempSync(join(tmpdir(), 'rt-env-fail-'));
  const prevTmpdir = process.env.TMPDIR;
  process.env.TMPDIR = fakeTmp;
  t.after(() => {
    if (prevTmpdir === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = prevTmpdir;
    rmSync(fakeTmp, { recursive: true, force: true });
  });

  const boom = new Error('env enumeration failed');
  const throwingEnv = new Proxy(
    {},
    {
      ownKeys() {
        throw boom;
      },
    },
  );

  await assert.rejects(() => isolatedChildEnv(throwingEnv), (err) => err === boom);
  assert.deepEqual(readdirSync(fakeTmp), []);
});

test('executableOnPath rejects blank, dot, NUL, and path-separator names and skips blank/non-string dirs', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'rt-exec-path-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const binDir = join(root, 'bin');
  const nestedDir = join(binDir, 'sub');
  mkdirSync(nestedDir, { recursive: true });

  const toolPath = join(binDir, 'mytool');
  writeFileSync(toolPath, '#!/bin/sh\nexit 0\n', 'utf8');
  chmodSync(toolPath, 0o755);

  const nestedToolPath = join(nestedDir, 'nestedtool');
  writeFileSync(nestedToolPath, '#!/bin/sh\nexit 0\n', 'utf8');
  chmodSync(nestedToolPath, 0o755);

  assert.equal(await executableOnPath('mytool', ['', '   ', '\t', null, undefined, 123, binDir]), true);
  assert.equal(await executableOnPath('missing', [binDir]), false);

  for (const invalidName of [null, undefined, 123, '', '   ', '\t\n', '.', '..', '../mytool', 'sub/nestedtool', 'sub\\nestedtool', 'mytool\0']) {
    assert.equal(await executableOnPath(invalidName, [nestedDir, binDir]), false);
  }
});

test('splitPath handles non-string inputs and filters blank entries', () => {
  assert.deepEqual(splitPath(undefined), []);
  assert.deepEqual(splitPath(null), []);
  assert.deepEqual(splitPath(123), []);
  assert.deepEqual(splitPath({}), []);
  assert.deepEqual(splitPath(''), []);
  assert.deepEqual(splitPath(['', '   ', '\t', '/usr/bin', ' /opt/bin ', '/bin'].join(delimiter)), [
    '/usr/bin',
    ' /opt/bin ',
    '/bin',
  ]);
});

test('spawnChildEnv rejects non-plain inputs and keeps only own string values', () => {
  const map = new Map([['PATH', '/from-map']]);
  map.PATH = '/from-map-prop';
  const date = new Date();
  date.PATH = '/from-date';
  const pattern = /path/;
  pattern.PATH = '/from-regexp';
  const list = ['/from-array'];
  list.PATH = '/from-array-prop';
  const fn = () => {};
  fn.PATH = '/from-fn';
  const boxed = Object('PATH=/bin');
  boxed.PATH = '/from-boxed';

  for (const env of [
    null,
    undefined,
    1,
    1n,
    'PATH=/bin',
    false,
    true,
    Symbol('env'),
    Symbol(),
    list,
    date,
    pattern,
    map,
    fn,
    boxed,
    new Number(1),
  ]) {
    assert.deepEqual(spawnChildEnv(env), {}, `env=${Object.prototype.toString.call(env)}`);
  }

  class EnvBag {
    PATH = '/from-class';
  }
  assert.deepEqual(spawnChildEnv(new EnvBag()), {});

  const nullEnv = Object.create(null);
  nullEnv.PATH = '/usr/bin';
  nullEnv.HOME = '';
  nullEnv.GH_TOKEN = 'secret';
  nullEnv.count = 1;
  nullEnv.flag = false;
  nullEnv.missing = undefined;
  nullEnv.sym = Symbol('value');
  nullEnv.obj = { PATH: '/nested' };
  nullEnv.nullObj = Object.create(null);
  nullEnv[Symbol('hidden')] = '/symbol-key';
  assert.deepEqual(spawnChildEnv(nullEnv), { PATH: '/usr/bin', HOME: '' });

  let inheritedReads = 0;
  const proto = { FROM_PROTO: 'no', GH_TOKEN: 'inherited-secret' };
  Object.defineProperty(proto, 'BOOM_INHERITED', {
    enumerable: true,
    get() {
      inheritedReads += 1;
      throw new Error('inherited getter');
    },
  });
  const child = Object.create(proto);
  child.PATH = '/bin';
  Object.defineProperty(child, 'HIDDEN', { value: 'no', enumerable: false });
  let ownGetterThrew = false;
  Object.defineProperty(child, 'BOOM', {
    enumerable: true,
    get() {
      ownGetterThrew = true;
      throw Object.create(null);
    },
  });
  Object.defineProperty(child, 'SAFE', { enumerable: true, get() { return 'ok'; } });
  child[''] = 'empty-key';
  child['A=B'] = 'equals-key';
  child['NUL\0KEY'] = 'nul-key';
  Object.defineProperty(child, '__proto__', { enumerable: true, value: 'pollute', configurable: true });
  child.NOT_STRING = 12;
  child.ALSO_SYM = Symbol('v');
  child.ALSO_OBJ = Object.create(null);

  const copied = spawnChildEnv(child);
  assert.equal(ownGetterThrew, true);
  assert.equal(inheritedReads, 0);
  assert.deepEqual(copied, { PATH: '/bin', SAFE: 'ok' });
  assert.equal(Object.hasOwn(copied, '__proto__'), false);
  assert.equal(Object.getPrototypeOf(copied), Object.prototype);
  assert.equal(copied.FROM_PROTO, undefined);
  assert.equal(copied.GH_TOKEN, undefined);

  const boom = new Error('ownKeys failed');
  const throwingEnv = new Proxy(Object.create(null), {
    ownKeys() {
      throw boom;
    },
  });
  assert.throws(() => spawnChildEnv(throwingEnv), (err) => err === boom);
  assert.equal(typeof spawnChildEnv().PATH, 'string');
});

test('isolatedChildEnv scrubs case-variant isolation keys and cleans up twice', async () => {
  const parent = Object.create(null);
  parent.PATH = '/usr/bin';
  parent.git_author_name = 'evil';
  parent.GIT_AUTHOR_EMAIL = 'evil@example.com';
  parent.Git_Committer_Name = 'evil';
  parent.git_committer_email = 'evil@example.com';
  parent.git_config_global = '/tmp/evil-gitconfig';
  parent.git_config_nosystem = '0';
  parent.GIT_TERMINAL_PROMPT = '1';
  parent.gh_config_dir = '/tmp/evil-gh';
  parent.HOME = '/home/test';
  Object.defineProperty(parent, 'BOOM', {
    enumerable: true,
    get() {
      throw Symbol('getter');
    },
  });

  const { env, cleanup } = await isolatedChildEnv(parent);
  assert.equal(env.PATH, '/usr/bin');
  assert.equal(env.HOME, '/home/test');
  assert.equal(env.BOOM, undefined);
  assert.equal(env.GIT_AUTHOR_NAME, 'solosteward');
  assert.equal(env.GIT_AUTHOR_EMAIL, 'solosteward@users.noreply.github.com');
  assert.equal(env.GIT_COMMITTER_NAME, 'solosteward');
  assert.equal(env.GIT_COMMITTER_EMAIL, 'solosteward@users.noreply.github.com');
  assert.equal(env.GIT_CONFIG_NOSYSTEM, '1');
  assert.equal(env.GIT_TERMINAL_PROMPT, '0');
  assert.notEqual(env.GIT_CONFIG_GLOBAL, '/tmp/evil-gitconfig');
  assert.ok(env.GIT_CONFIG_GLOBAL && existsSync(env.GIT_CONFIG_GLOBAL));
  assert.equal(env.git_author_name, undefined);
  assert.equal(env.git_config_global, undefined);
  assert.equal(env.git_config_nosystem, undefined);
  assert.equal(env.gh_config_dir, undefined);

  for (const name of [
    'GH_CONFIG_DIR',
    'GIT_CONFIG_NOSYSTEM',
    'GIT_CONFIG_GLOBAL',
    'GIT_TERMINAL_PROMPT',
    'GIT_AUTHOR_NAME',
    'GIT_AUTHOR_EMAIL',
    'GIT_COMMITTER_NAME',
    'GIT_COMMITTER_EMAIL',
  ]) {
    assert.deepEqual(
      Object.keys(env).filter((key) => key.toUpperCase() === name),
      [name],
    );
  }

  const ghDir = env.GH_CONFIG_DIR;
  const gitGlobal = env.GIT_CONFIG_GLOBAL;
  await cleanup();
  await cleanup();
  assert.equal(existsSync(ghDir), false);
  assert.equal(existsSync(gitGlobal), false);
});

test('isolatedChildEnv accepts malformed parents without leaking temp dirs', async () => {
  for (const parent of [null, undefined, Symbol('env'), Object.create(null), [], new Date(), new Map()]) {
    const { env, cleanup } = await isolatedChildEnv(parent);
    assert.equal(env.GIT_AUTHOR_NAME, 'solosteward');
    assert.equal(env.GIT_CONFIG_NOSYSTEM, '1');
    assert.ok(env.GH_CONFIG_DIR && existsSync(env.GH_CONFIG_DIR));
    if (parent === undefined || parent === null || typeof parent !== 'object' || Array.isArray(parent) || parent instanceof Date || parent instanceof Map) {
      assert.equal(env.PATH, undefined);
    }
    const ghDir = env.GH_CONFIG_DIR;
    const gitGlobal = env.GIT_CONFIG_GLOBAL;
    await cleanup();
    assert.equal(existsSync(ghDir), false);
    assert.equal(existsSync(gitGlobal), false);
  }
});

test('executableOnPath ignores Symbol, null-prototype, sparse, inherited, and throwing dirs', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'rt-exec-guard-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const binDir = join(root, 'bin');
  mkdirSync(binDir, { recursive: true });
  const toolPath = join(binDir, 'mytool');
  writeFileSync(toolPath, '#!/bin/sh\nexit 0\n', 'utf8');
  chmodSync(toolPath, 0o755);

  assert.equal(await executableOnPath(Symbol('mytool'), [binDir]), false);
  assert.equal(await executableOnPath(Symbol(), [binDir]), false);
  assert.equal(await executableOnPath(Object.create(null), [binDir]), false);
  assert.equal(await executableOnPath('mytool', Symbol('dirs')), false);
  assert.equal(await executableOnPath('mytool', Object.create(null)), false);

  const sparse = [];
  sparse[2] = binDir;
  assert.equal(await executableOnPath('mytool', sparse), true);

  const mixed = [Symbol('dir'), Object.create(null), '', '   ', 'bad\0dir', binDir];
  assert.equal(await executableOnPath('mytool', mixed), true);

  const throwing = [];
  Object.defineProperty(throwing, '0', {
    enumerable: true,
    configurable: true,
    get() {
      throw new TypeError('dir getter');
    },
  });
  throwing[1] = binDir;
  assert.equal(await executableOnPath('mytool', throwing), true);

  const proto = Object.create(Array.prototype);
  Object.defineProperty(proto, '0', {
    enumerable: true,
    configurable: true,
    get() {
      throw new TypeError('inherited index');
    },
  });
  const inherited = Object.setPrototypeOf([], proto);
  inherited.length = 1;
  assert.equal(await executableOnPath('mytool', inherited), false);
  inherited[1] = binDir;
  assert.equal(await executableOnPath('mytool', inherited), true);

  const lengthThrow = new Proxy([binDir], {
    get(target, prop, receiver) {
      if (prop === 'length') throw Object.create(null);
      return Reflect.get(target, prop, receiver);
    },
  });
  assert.equal(await executableOnPath('mytool', lengthThrow), false);
});

test('splitPath rejects Symbol and null-prototype inputs and drops NUL entries', () => {
  assert.deepEqual(splitPath(Symbol('PATH')), []);
  assert.deepEqual(splitPath(Symbol()), []);
  assert.deepEqual(splitPath(Object.create(null)), []);
  assert.deepEqual(splitPath(false), []);
  assert.deepEqual(splitPath(1n), []);
  assert.deepEqual(splitPath('\0'), []);
  assert.deepEqual(splitPath(['/usr/bin\0evil', '', '   ', '/bin', 'bad\0'].join(delimiter)), ['/bin']);
  assert.deepEqual(splitPath(`\0${delimiter}/opt/bin`), ['/opt/bin']);
});
