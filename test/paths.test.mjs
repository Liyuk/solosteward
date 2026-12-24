import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, realpathSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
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
