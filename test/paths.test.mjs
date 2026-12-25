import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, realpathSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { configRoot, deriveProjectId, ensureProjectRoots, readProjectId, resolveProjectPaths, stateBase } from '../runtime/project-paths.ts';

const ID = /^[a-z0-9][a-z0-9-]{0,63}$/;

const setup = async (t) => {
  const base = await mkdtemp(join(realpathSync(tmpdir()), 'rt-paths-'));
  t.after(() => rm(base, { recursive: true, force: true }));
  const home = join(base, 'home');
  const env = {
    RTW_CONFIG_DIR: join(base, 'cfg'),
    RTW_STATE_DIR: join(base, 'state'),
    XDG_CONFIG_HOME: join(base, 'xdg-config'),
    XDG_STATE_HOME: join(base, 'xdg-state'),
  };
  return { base, home, env };
};

const git = (cwd, args) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();

const repo = async (base, name) => {
  const dir = join(base, name);
  await mkdir(dir, { recursive: true });
  git(dir, ['init', '-q']);
  git(dir, ['-c', 'user.email=t@example.invalid', '-c', 'user.name=t', 'commit', '-q', '--allow-empty', '-m', 'init']);
  return dir;
};

test('configRoot: RTW_CONFIG_DIR > XDG_CONFIG_HOME/rtd > home/.config/rtd; empty values are unset', () => {
  const home = resolve('/h');
  assert.equal(configRoot({ RTW_CONFIG_DIR: '/r', XDG_CONFIG_HOME: '/x' }, home), resolve('/r'));
  assert.equal(configRoot({ RTW_CONFIG_DIR: '', XDG_CONFIG_HOME: '/x' }, home), resolve('/x/rtd'));
  assert.equal(configRoot({ XDG_CONFIG_HOME: '' }, home), resolve('/h/.config/rtd'));
  assert.equal(configRoot({}, home), resolve('/h/.config/rtd'));
});

test('stateBase: RTW_STATE_DIR > XDG_STATE_HOME/solosteward > home/.local/state/solosteward', () => {
  const home = resolve('/h');
  assert.equal(stateBase({ RTW_STATE_DIR: '/s', XDG_STATE_HOME: '/x' }, home), resolve('/s'));
  assert.equal(stateBase({ XDG_STATE_HOME: '/x' }, home), resolve('/x/solosteward'));
  assert.equal(stateBase({ RTW_STATE_DIR: '' }, home), resolve('/h/.local/state/solosteward'));
});

test('deriveProjectId follows the issue algorithm byte for byte', () => {
  const hash = (commonDir) => createHash('sha256').update(`rtw-project-v1\0${commonDir}`).digest('hex').slice(0, 12);
  assert.equal(deriveProjectId({ commonDir: '/x/My Repo/.git' }), `my-repo-${hash('/x/My Repo/.git')}`);
  assert.equal(deriveProjectId({ commonDir: '/x/bare.git' }), `bare-${hash('/x/bare.git')}`);
  assert.equal(deriveProjectId({ commonDir: '/x/__//' }), `repo-${hash('/x/__//')}`);
  const long = deriveProjectId({ commonDir: `/x/${'a'.repeat(60)}/.git` });
  assert.equal(long.length, 40 + 1 + 12);
  assert.match(long, ID);
});

test('project id matches the regex and is stable across calls', async (t) => {
  const { base, home, env } = await setup(t);
  const dir = await repo(base, 'Fixture Repo');
  const a = await resolveProjectPaths({ workspace: dir, env, home });
  const b = await resolveProjectPaths({ workspace: dir, env, home });
  assert.match(a.projectId, ID);
  assert.equal(a.projectId, b.projectId);
  assert.equal(a.projectIdSource, 'derived');
  assert.match(a.projectId, /^fixture-repo-[0-9a-f]{12}$/);
});

test('two separate clones get different ids', async (t) => {
  const { base, home, env } = await setup(t);
  const one = await repo(base, 'same');
  const two = await repo(join(base, 'other'), 'same');
  const a = await resolveProjectPaths({ workspace: one, env, home });
  const b = await resolveProjectPaths({ workspace: two, env, home });
  assert.notEqual(a.projectId, b.projectId);
});

test('a linked worktree shares the parent id', async (t) => {
  const { base, home, env } = await setup(t);
  const dir = await repo(base, 'parent');
  const wt = join(base, 'linked');
  git(dir, ['worktree', 'add', '-q', '-b', 'wt1', wt]);
  const parent = await resolveProjectPaths({ workspace: dir, env, home });
  const linked = await resolveProjectPaths({ workspace: wt, env, home });
  assert.equal(linked.projectId, parent.projectId);
  assert.notEqual(linked.repoRoot, parent.repoRoot);
});

test('the id contains no path segment other than the slug', async (t) => {
  const { base, home, env } = await setup(t);
  const dir = await repo(base, 'Plain');
  const paths = await resolveProjectPaths({ workspace: dir, env, home });
  assert.ok(!paths.projectId.includes('/') && !paths.projectId.includes(base));
  assert.match(paths.projectId, /^plain-[0-9a-f]{12}$/);
});

test('an in-repo project.json pin wins and reports source in-repo', async (t) => {
  const { base, home, env } = await setup(t);
  const dir = await repo(base, 'pinned');
  await mkdir(join(dir, '.roundtable'));
  await writeFile(join(dir, '.roundtable', 'project.json'), JSON.stringify({ projectId: 'my-pin' }));
  const paths = await resolveProjectPaths({ workspace: dir, env, home });
  assert.equal(paths.projectId, 'my-pin');
  assert.equal(paths.projectIdSource, 'in-repo');
});

test('legacy layout is detected only with state/ and no external project.json', async (t) => {
  const { base, home, env } = await setup(t);
  const dir = await repo(base, 'legacy');
  assert.equal((await resolveProjectPaths({ workspace: dir, env, home })).layout, 'external');

  await mkdir(join(dir, '.roundtable', 'state'), { recursive: true });
  const legacy = await resolveProjectPaths({ workspace: dir, env, home });
  assert.equal(legacy.layout, 'legacy-in-repo');
  assert.equal(legacy.stateDir, join(dir, '.roundtable', 'state'));
  assert.equal(legacy.anchorRoot, resolve(env.RTW_STATE_DIR));

  await mkdir(join(legacy.projectConfigDir), { recursive: true });
  await writeFile(join(legacy.projectConfigDir, 'project.json'), '{"version":1}');
  const migrated = await resolveProjectPaths({ workspace: dir, env, home });
  assert.equal(migrated.layout, 'external');
  assert.equal(migrated.anchorRoot, join(resolve(env.RTW_STATE_DIR), 'projects', migrated.projectId));
  assert.equal(migrated.stateDir, join(migrated.anchorRoot, 'state'));
  assert.equal(migrated.heartbeatFile, join(migrated.stateDir, 'heartbeat.json'));
  assert.equal(migrated.candidatesFile, join(migrated.anchorRoot, 'harness-candidates.json'));
});

test('ensureProjectRoots creates external roots and writes nothing else into the repo', async (t) => {
  const { base, home, env } = await setup(t);
  const dir = await repo(base, 'zero');
  const paths = await resolveProjectPaths({ workspace: dir, env, home });
  const { written } = await ensureProjectRoots(paths);
  assert.ok(existsSync(paths.stateDir) && existsSync(paths.worktreesDir));
  const meta = JSON.parse(await readFile(join(paths.projectConfigDir, 'project.json'), 'utf8'));
  assert.deepEqual(meta, { version: 1, projectId: paths.projectId, inRepo: false });
  assert.ok(written.includes(join(paths.projectConfigDir, 'project.json')));
  assert.equal(existsSync(join(dir, '.roundtable')), false);
});

test('configRoot and stateBase tolerate malformed env and home', () => {
  const home = resolve('/h');
  const fallbackConfig = resolve(homedir(), '.config', 'rtd');
  const fallbackState = resolve(homedir(), '.local', 'state', 'solosteward');
  for (const env of [null, [], 1, 'env', () => {}]) {
    assert.equal(configRoot(env, home), resolve(home, '.config', 'rtd'));
    assert.equal(stateBase(env, home), resolve(home, '.local', 'state', 'solosteward'));
  }
  assert.equal(configRoot({ RTW_CONFIG_DIR: 1, XDG_CONFIG_HOME: '/x' }, home), resolve('/x/rtd'));
  assert.equal(configRoot({ RTW_CONFIG_DIR: ' \t ', XDG_CONFIG_HOME: '/x' }, home), resolve('/x/rtd'));
  assert.equal(configRoot({ RTW_CONFIG_DIR: '/r\0', XDG_CONFIG_HOME: '/x' }, home), resolve('/x/rtd'));
  assert.equal(configRoot({ RTW_CONFIG_DIR: '/r\0', XDG_CONFIG_HOME: ' \0 ' }, home), resolve(home, '.config', 'rtd'));
  assert.equal(stateBase({ RTW_STATE_DIR: null, XDG_STATE_HOME: '/x' }, home), resolve('/x/solosteward'));
  assert.equal(stateBase({ RTW_STATE_DIR: '  ', XDG_STATE_HOME: '/s\0' }, home), resolve(home, '.local', 'state', 'solosteward'));
  assert.equal(stateBase({ XDG_STATE_HOME: '   /x  ' }, home), resolve('/x/solosteward'));
  for (const badHome of [null, undefined, 1, '', '   ', 'ho\0me', '\0']) {
    assert.equal(configRoot({}, badHome), fallbackConfig);
    assert.equal(stateBase({}, badHome), fallbackState);
  }
});

test('deriveProjectId rejects malformed input and commonDir', () => {
  for (const bad of [null, undefined, [], 1, 'x', new Date(), () => {}]) {
    assert.throws(() => deriveProjectId(bad), TypeError);
  }
  for (const commonDir of [undefined, null, 1, '', '   ', '\0', 'a\0b', ' \t\n ']) {
    assert.throws(() => deriveProjectId({ commonDir }), TypeError);
  }
  const bag = Object.create(null);
  bag.commonDir = '/x/My Repo/.git';
  assert.equal(deriveProjectId(bag), deriveProjectId({ commonDir: '/x/My Repo/.git' }));
});

test('resolveProjectPaths rejects malformed options and NUL paths, and tolerates malformed env', async (t) => {
  const { base, home, env } = await setup(t);
  const dir = await repo(base, 'guard');
  for (const bad of [null, undefined, [], 1, 'no', new Date()]) {
    await assert.rejects(() => resolveProjectPaths(bad), TypeError);
  }
  let called = false;
  await assert.rejects(
    () => resolveProjectPaths({ workspace: `${dir}\0`, env, home, git: () => { called = true; return dir; } }),
    (err) => err?.code === 'NOT_A_REPO',
  );
  assert.equal(called, false);
  await assert.rejects(
    () => resolveProjectPaths({ workspace: dir, env, home, git: () => '/ok\0' }),
    (err) => err?.code === 'NOT_A_REPO',
  );
  await assert.rejects(
    () => resolveProjectPaths({
      workspace: dir,
      env,
      home,
      git: (args) => (args.includes('--show-toplevel') ? dir : `${dir}/.git\0`),
    }),
    (err) => err?.code === 'NOT_A_REPO',
  );

  const safe = await resolveProjectPaths({ workspace: dir, env: null, home });
  assert.equal(safe.stateBase, resolve(home, '.local', 'state', 'solosteward'));
  assert.equal(safe.configRoot, resolve(home, '.config', 'rtd'));

  await mkdir(join(dir, '.roundtable', 'state'), { recursive: true });
  await writeFile(join(dir, '.roundtable', 'project.json'), JSON.stringify({ projectId: 'pin-ok' }));
  for (const badEnv of [null, [], 1, 'env', { RTW_STATE_DIR: 'bad\0' }, { RTW_STATE_DIR: 7 }, { RTW_STATE_DIR: '   ' }]) {
    const paths = await resolveProjectPaths({ workspace: dir, env: badEnv, home });
    assert.equal(paths.projectId, 'pin-ok');
    assert.equal(paths.layout, 'legacy-in-repo');
    assert.equal(paths.anchorRoot, join(resolve(home, '.local', 'state', 'solosteward'), 'projects', 'pin-ok'));
  }
  const withState = await resolveProjectPaths({
    workspace: dir,
    env: { RTW_STATE_DIR: join(base, 'state') },
    home,
  });
  assert.equal(withState.anchorRoot, resolve(join(base, 'state')));
});

test('ensureProjectRoots rejects malformed paths and options but tolerates nullish options', async (t) => {
  const { base, home, env } = await setup(t);
  const dir = await repo(base, 'roots');
  const paths = await resolveProjectPaths({ workspace: dir, env, home });
  for (const bad of [null, undefined, [], 1, 'paths', new Date()]) {
    await assert.rejects(() => ensureProjectRoots(bad), TypeError);
  }
  for (const bad of [[], 1, 'opts', new Date(), false]) {
    await assert.rejects(() => ensureProjectRoots(paths, bad), TypeError);
  }
  const { written } = await ensureProjectRoots(paths, null);
  assert.equal(existsSync(join(dir, '.roundtable')), false);
  assert.ok(written.includes(join(paths.projectConfigDir, 'project.json')));
  await ensureProjectRoots(paths, undefined);
});

test('readProjectId rejects blank or NUL repo roots and trims padded paths', async (t) => {
  const { base } = await setup(t);
  const dir = await repo(base, 'id');
  await mkdir(join(dir, '.roundtable'));
  await writeFile(join(dir, '.roundtable', 'project.json'), JSON.stringify({ projectId: 'from-pad' }));
  assert.equal(await readProjectId(`  ${dir}  `), 'from-pad');
  assert.equal(await readProjectId(dir), 'from-pad');
  for (const bad of [null, undefined, 1, '', '   ', '\0', 'a\0b', ' \0 ', [], {}]) {
    await assert.rejects(() => readProjectId(bad), TypeError);
  }
});

const throwing = (message) => ({ enumerable: true, get() { throw new Error(message); } });

test('configRoot and stateBase ignore inherited keys, built-ins, Symbol values, and throwing getters', () => {
  const home = resolve('/h');
  const fallbackConfig = resolve(home, '.config', 'rtd');
  const fallbackState = resolve(home, '.local', 'state', 'solosteward');
  const inherited = Object.create({
    RTW_CONFIG_DIR: '/inherited-cfg',
    XDG_CONFIG_HOME: '/inherited-xdg',
    RTW_STATE_DIR: '/inherited-state',
    XDG_STATE_HOME: '/inherited-xdg-state',
  });
  assert.equal(configRoot(inherited, home), fallbackConfig);
  assert.equal(stateBase(inherited, home), fallbackState);

  const nullEnv = Object.create(null);
  nullEnv.RTW_CONFIG_DIR = '/from-null';
  assert.equal(configRoot(nullEnv, home), resolve('/from-null'));
  const nullState = Object.create(null);
  nullState.XDG_STATE_HOME = '/from-null-state';
  assert.equal(stateBase(nullState, home), resolve('/from-null-state/solosteward'));

  for (const bad of [new Date(), new Map(), /re/, Symbol('env'), Object.create(null)]) {
    if (bad && typeof bad === 'object' && !Object.hasOwn(bad, 'RTW_CONFIG_DIR')) {
      bad.RTW_CONFIG_DIR = '/from-builtin';
      bad.RTW_STATE_DIR = '/from-builtin-state';
    }
    if (bad instanceof Date || bad instanceof Map || bad instanceof RegExp) {
      assert.equal(configRoot(bad, home), fallbackConfig);
      assert.equal(stateBase(bad, home), fallbackState);
    }
  }
  assert.equal(configRoot(Symbol('env'), home), fallbackConfig);
  assert.equal(stateBase(Object.create(null), home), fallbackState);

  const hidden = {};
  Object.defineProperty(hidden, 'RTW_CONFIG_DIR', { enumerable: false, value: '/hidden' });
  hidden.XDG_CONFIG_HOME = '/visible';
  assert.equal(configRoot(hidden, home), resolve('/visible/rtd'));

  const boom = {};
  Object.defineProperty(boom, 'RTW_CONFIG_DIR', throwing('env-secret'));
  Object.defineProperty(boom, 'XDG_CONFIG_HOME', { enumerable: true, get() { throw Symbol('xdg'); } });
  assert.equal(configRoot(boom, home), fallbackConfig);
  const boomState = {};
  Object.defineProperty(boomState, 'RTW_STATE_DIR', throwing('state-secret'));
  Object.defineProperty(boomState, 'XDG_STATE_HOME', throwing('xdg-state-secret'));
  assert.equal(stateBase(boomState, home), fallbackState);

  assert.equal(configRoot({ RTW_CONFIG_DIR: Symbol('cfg'), XDG_CONFIG_HOME: '/x' }, home), resolve('/x/rtd'));
  assert.equal(configRoot({ RTW_CONFIG_DIR: Object.create(null), XDG_CONFIG_HOME: '/x' }, home), resolve('/x/rtd'));
  assert.equal(stateBase({ RTW_STATE_DIR: Symbol('st'), XDG_STATE_HOME: '/s' }, home), resolve('/s/solosteward'));
  for (const badHome of [Symbol('home'), Object.create(null), new Map()]) {
    assert.equal(configRoot({}, badHome), resolve(homedir(), '.config', 'rtd'));
    assert.equal(stateBase({}, badHome), resolve(homedir(), '.local', 'state', 'solosteward'));
  }

  const previous = process.env.RTW_CONFIG_DIR;
  process.env.RTW_CONFIG_DIR = '/from-process-env';
  try {
    assert.equal(configRoot(), resolve('/from-process-env'));
    assert.equal(configRoot(process.env, home), resolve('/from-process-env'));
  } finally {
    if (previous === undefined) delete process.env.RTW_CONFIG_DIR;
    else process.env.RTW_CONFIG_DIR = previous;
  }
});

test('deriveProjectId rejects inherited and unreadable commonDir but accepts null-prototype and non-enumerable own values', () => {
  const inherited = Object.create({ commonDir: '/x/My Repo/.git' });
  assert.throws(() => deriveProjectId(inherited), (err) => err instanceof TypeError && !String(err.message).includes('/x/My Repo'));
  for (const bad of [new Map(), /re/, Symbol('id'), Object.create(Date.prototype)]) {
    assert.throws(() => deriveProjectId(bad), TypeError);
  }
  const boom = {};
  Object.defineProperty(boom, 'commonDir', throwing('common-secret'));
  assert.throws(
    () => deriveProjectId(boom),
    (err) => err instanceof TypeError && err.message === 'commonDir is unreadable' && !String(err.message).includes('common-secret'),
  );
  const symbolGetter = {};
  Object.defineProperty(symbolGetter, 'commonDir', { enumerable: true, get() { throw Symbol('dir'); } });
  assert.throws(() => deriveProjectId(symbolGetter), (err) => err instanceof TypeError && err.message === 'commonDir is unreadable');
  const hidden = {};
  Object.defineProperty(hidden, 'commonDir', { enumerable: false, value: '/x/My Repo/.git' });
  assert.equal(deriveProjectId(hidden), deriveProjectId({ commonDir: '/x/My Repo/.git' }));
  for (const commonDir of [Symbol('c'), Object.create(null)]) {
    assert.throws(() => deriveProjectId({ commonDir }), TypeError);
  }
});

test('resolveProjectPaths guards inherited options, throwing getters, Symbol values, and non-Error git failures', async (t) => {
  const { base, home, env } = await setup(t);
  const dir = await repo(base, 'guarded');
  const bag = Object.create(null);
  bag.workspace = dir;
  bag.env = env;
  bag.home = home;
  const viaNull = await resolveProjectPaths(bag);
  const viaPlain = await resolveProjectPaths({ workspace: dir, env, home });
  assert.equal(viaNull.projectId, viaPlain.projectId);
  assert.equal(viaNull.repoRoot, viaPlain.repoRoot);

  await assert.rejects(
    () => resolveProjectPaths(Object.create({ workspace: dir, env, home })),
    TypeError,
  );
  const moduleUrl = pathToFileURL(join(import.meta.dirname, '../runtime/project-paths.ts')).href;
  const inheritedScript = `
    const { resolveProjectPaths } = await import(${JSON.stringify(moduleUrl)});
    let called = false;
    Object.prototype.workspace = ${JSON.stringify(dir)};
    Object.prototype.git = () => { called = true; return ${JSON.stringify(dir)}; };
    Object.prototype.env = { RTW_STATE_DIR: '/inherited-state' };
    Object.prototype.home = '/inherited-home';
    try {
      await resolveProjectPaths({});
      console.error('inherited options were accepted');
      process.exit(1);
    } catch (err) {
      if (!err || err.code !== 'NOT_A_REPO' || called) {
        console.error('inherited options leaked', called, err && err.code, err && err.message);
        process.exit(1);
      }
    } finally {
      delete Object.prototype.workspace;
      delete Object.prototype.git;
      delete Object.prototype.env;
      delete Object.prototype.home;
    }
  `;
  const inheritedRun = spawnSync(process.execPath, ['--input-type=module', '-e', inheritedScript], { encoding: 'utf8' });
  assert.equal(inheritedRun.status, 0, inheritedRun.stderr || inheritedRun.stdout);

  let gitCalls = 0;
  const counting = () => { gitCalls += 1; return dir; };
  const unreadable = { env, home, git: counting };
  Object.defineProperty(unreadable, 'workspace', throwing('ws-secret'));
  await assert.rejects(
    () => resolveProjectPaths(unreadable),
    (err) => err instanceof TypeError && err.message === 'options.workspace is unreadable' && !String(err.message).includes('ws-secret'),
  );
  assert.equal(gitCalls, 0);

  for (const key of ['env', 'home', 'git']) {
    const options = { workspace: dir, env, home };
    Object.defineProperty(options, key, throwing(`${key}-secret`));
    await assert.rejects(
      () => resolveProjectPaths(options),
      (err) => err instanceof TypeError && err.message === `options.${key} is unreadable` && !String(err.message).includes(`${key}-secret`),
    );
  }

  for (const git of [null, 1, 'git', {}, Symbol('git'), Object.create(null), new Date()]) {
    await assert.rejects(
      () => resolveProjectPaths({ workspace: dir, env, home, git }),
      (err) => err instanceof Error && err.code === 'NOT_A_REPO',
    );
  }
  for (const thrown of ['boom', null, undefined, 1, Symbol('s'), Object.create(null)]) {
    await assert.rejects(
      () => resolveProjectPaths({ workspace: dir, env, home, git: () => { throw thrown; } }),
      (err) => err instanceof Error && err.code === 'NOT_A_REPO' && err.message === 'not a git work tree',
    );
  }
  await assert.rejects(
    () => resolveProjectPaths({
      workspace: dir,
      env,
      home,
      git: (args) => (args.includes('--show-toplevel') ? dir : join(dir, 'missing-common-dir')),
    }),
    (err) => err instanceof Error && err.code === 'NOT_A_REPO' && !String(err.message).includes('ENOENT'),
  );
  for (const workspace of [Symbol('ws'), Object.create(null)]) {
    await assert.rejects(
      () => resolveProjectPaths({ workspace, env, home, git: () => { throw new Error('should-not-run'); } }),
      (err) => err?.code === 'NOT_A_REPO',
    );
  }

  const symbolHome = await resolveProjectPaths({ workspace: dir, env: {}, home: Symbol('home') });
  assert.equal(symbolHome.stateBase, resolve(homedir(), '.local', 'state', 'solosteward'));
  const nullHome = await resolveProjectPaths({ workspace: dir, env: {}, home: Object.create(null) });
  assert.equal(nullHome.configRoot, resolve(homedir(), '.config', 'rtd'));
  const nullEnv = Object.create(null);
  nullEnv.RTW_STATE_DIR = join(base, 'null-state');
  const fromNullEnv = await resolveProjectPaths({ workspace: dir, env: nullEnv, home });
  assert.equal(fromNullEnv.stateBase, resolve(join(base, 'null-state')));
});

test('ensureProjectRoots guards inherited fields, Symbol and null-prototype paths, and unserializable limits', async (t) => {
  const { base, home, env } = await setup(t);
  const dir = await repo(base, 'roots-guard');
  const paths = await resolveProjectPaths({ workspace: dir, env, home });
  const nullPaths = Object.create(null);
  for (const key of Object.keys(paths)) nullPaths[key] = paths[key];
  const nullOptions = Object.create(null);
  nullOptions.inRepo = false;
  const created = await ensureProjectRoots(nullPaths, nullOptions);
  assert.ok(created.written.includes(join(paths.projectConfigDir, 'project.json')));

  const before = existsSync(paths.stateDir);
  await assert.rejects(() => ensureProjectRoots(Object.create(paths)), TypeError);
  assert.equal(existsSync(paths.stateDir), before);
  const moduleUrl = pathToFileURL(join(import.meta.dirname, '../runtime/project-paths.ts')).href;
  const evilDir = join(base, 'evil-inherited-state');
  const inheritedScript = `
    const { ensureProjectRoots } = await import(${JSON.stringify(moduleUrl)});
    Object.prototype.layout = 'external';
    Object.prototype.stateDir = ${JSON.stringify(evilDir)};
    Object.prototype.logsDir = ${JSON.stringify(join(base, 'evil-logs'))};
    Object.prototype.ticketsDir = ${JSON.stringify(join(base, 'evil-tickets'))};
    Object.prototype.memoryDir = ${JSON.stringify(join(base, 'evil-memory'))};
    Object.prototype.sessionsDir = ${JSON.stringify(join(base, 'evil-sessions'))};
    Object.prototype.worktreesDir = ${JSON.stringify(join(base, 'evil-worktrees'))};
    Object.prototype.projectConfigDir = ${JSON.stringify(join(base, 'evil-config'))};
    Object.prototype.projectId = 'inherited-id';
    Object.prototype.inRepoDir = ${JSON.stringify(join(base, 'evil-inrepo'))};
    Object.prototype.inRepo = true;
    Object.prototype.limits = { maxConcurrentWorkers: 1 };
    try {
      const result = await ensureProjectRoots({});
      if (!result || result.written.length !== 0) {
        console.error('inherited paths were written', result && result.written);
        process.exit(1);
      }
    } finally {
      for (const key of ['layout', 'stateDir', 'logsDir', 'ticketsDir', 'memoryDir', 'sessionsDir', 'worktreesDir', 'projectConfigDir', 'projectId', 'inRepoDir', 'inRepo', 'limits']) {
        delete Object.prototype[key];
      }
    }
  `;
  const inheritedRun = spawnSync(process.execPath, ['--input-type=module', '-e', inheritedScript], { encoding: 'utf8' });
  assert.equal(inheritedRun.status, 0, inheritedRun.stderr || inheritedRun.stdout);
  assert.equal(existsSync(evilDir), false);

  for (const [field, value] of [
    ['stateDir', Symbol('state')],
    ['logsDir', Object.create(null)],
    ['ticketsDir', 'bad\0dir'],
    ['memoryDir', '   '],
    ['sessionsDir', new String(paths.sessionsDir)],
    ['worktreesDir', 1],
    ['projectConfigDir', null],
    ['projectId', ''],
  ]) {
    await assert.rejects(
      () => ensureProjectRoots({ ...paths, [field]: value }),
      (err) => err instanceof TypeError && err.message.includes(`paths.${field}`),
    );
  }
  assert.equal(existsSync(paths.stateDir), before);

  const boomPaths = { ...paths };
  Object.defineProperty(boomPaths, 'stateDir', throwing('path-secret'));
  await assert.rejects(
    () => ensureProjectRoots(boomPaths),
    (err) => err instanceof TypeError && err.message === 'paths.stateDir is unreadable' && !String(err.message).includes('path-secret'),
  );

  const inRepoPaths = await resolveProjectPaths({ workspace: dir, env, home });
  const limitsFile = join(dir, '.roundtable', 'limits.json');
  const pinFile = join(dir, '.roundtable', 'project.json');
  const circular = { maxConcurrentWorkers: 1 };
  circular.self = circular;
  await assert.rejects(
    () => ensureProjectRoots(inRepoPaths, { inRepo: true, limits: circular }),
    (err) => err instanceof TypeError && err.message === 'limits must be JSON-serializable',
  );
  await assert.rejects(
    () => ensureProjectRoots(inRepoPaths, { inRepo: true, limits: { n: 1n } }),
    (err) => err instanceof TypeError && err.message === 'limits must be JSON-serializable',
  );
  const badLimits = {};
  Object.defineProperty(badLimits, 'maxConcurrentWorkers', throwing('limits-secret'));
  await assert.rejects(
    () => ensureProjectRoots(inRepoPaths, { inRepo: true, limits: badLimits }),
    (err) => err instanceof TypeError && err.message === 'limits must be JSON-serializable' && !String(err.message).includes('limits-secret'),
  );
  assert.equal(existsSync(pinFile), false);
  assert.equal(existsSync(limitsFile), false);

  await assert.rejects(() => ensureProjectRoots(inRepoPaths, Object.create({ limits: { maxConcurrentWorkers: 9 }, inRepo: true })), TypeError);
  const limitsScript = `
    const { ensureProjectRoots } = await import(${JSON.stringify(moduleUrl)});
    Object.prototype.limits = { maxConcurrentWorkers: 9 };
    try {
      await ensureProjectRoots(${JSON.stringify(inRepoPaths)}, { inRepo: true });
    } finally {
      delete Object.prototype.limits;
    }
  `;
  const limitsRun = spawnSync(process.execPath, ['--input-type=module', '-e', limitsScript], { encoding: 'utf8' });
  assert.equal(limitsRun.status, 0, limitsRun.stderr || limitsRun.stdout);
  assert.equal(existsSync(pinFile), true);
  assert.equal(existsSync(limitsFile), false);

  const boomOptions = { inRepo: true };
  Object.defineProperty(boomOptions, 'limits', throwing('opt-limits-secret'));
  await assert.rejects(
    () => ensureProjectRoots(inRepoPaths, boomOptions),
    (err) => err instanceof TypeError && err.message === 'options.limits is unreadable' && !String(err.message).includes('opt-limits-secret'),
  );
  const symbolInRepo = {};
  Object.defineProperty(symbolInRepo, 'inRepo', { enumerable: true, value: Symbol('in') });
  await assert.rejects(() => ensureProjectRoots(inRepoPaths, symbolInRepo), TypeError);
});

test('readProjectId rejects Symbol and null-prototype roots without throwing on the check itself', async () => {
  for (const bad of [Symbol('root'), Object.create(null), new Map(), /re/]) {
    await assert.rejects(
      () => readProjectId(bad),
      (err) => err instanceof TypeError && err.message === 'repoRoot must be a non-empty string without NUL',
    );
  }
});

test('ensureProjectRoots with inRepo writes only the pin, and limits only when given', async (t) => {
  const { base, home, env } = await setup(t);
  const dir = await repo(base, 'inrepo');
  const paths = await resolveProjectPaths({ workspace: dir, env, home });
  await ensureProjectRoots(paths, { inRepo: true, limits: {} });
  assert.deepEqual(JSON.parse(await readFile(join(dir, '.roundtable', 'project.json'), 'utf8')), { projectId: paths.projectId });
  assert.equal(existsSync(join(dir, '.roundtable', 'limits.json')), false);
  await ensureProjectRoots(paths, { inRepo: true, limits: { maxConcurrentWorkers: 1 } });
  assert.ok(existsSync(join(dir, '.roundtable', 'limits.json')));
  assert.equal(existsSync(join(dir, '.roundtable', 'state')), false);
});
