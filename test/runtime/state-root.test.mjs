import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  configRoot,
  deriveProjectId,
  ensureProjectRoots,
  readProjectId,
  resolveProjectPaths,
  stateBase,
} from '../../runtime/project-paths.ts';

const setup = async (t) => {
  const base = await mkdtemp(join(tmpdir(), 'rt-state-root-'));
  t.after(() => rm(base, { recursive: true, force: true }));
  return { base };
};

const writeProjectFile = async (base, name, content) => {
  const dir = join(base, name);
  await mkdir(join(dir, '.roundtable'), { recursive: true });
  await writeFile(join(dir, '.roundtable', 'project.json'), content);
  return dir;
};

test('readProjectId returns undefined without a project file and the id when present', async (t) => {
  const { base } = await setup(t);
  assert.equal(await readProjectId(join(base, 'none')), undefined);
  assert.equal(await readProjectId(await writeProjectFile(base, 'a', JSON.stringify({ projectId: 'alpha' }))), 'alpha');
  assert.equal(await readProjectId(await writeProjectFile(base, 'empty', JSON.stringify({}))), undefined);
});

test('readProjectId rejects malformed or non-object project files', async (t) => {
  const { base } = await setup(t);
  const badJson = await writeProjectFile(base, 'bad-json', '{not json');
  const arrayFile = await writeProjectFile(base, 'array', '[]');
  const nullFile = await writeProjectFile(base, 'null', 'null');
  await assert.rejects(() => readProjectId(badJson), /^Error: Invalid project file$/);
  await assert.rejects(() => readProjectId(arrayFile), /^Error: Invalid project file$/);
  await assert.rejects(() => readProjectId(nullFile), /^Error: Invalid project file$/);
});

test('configRoot and stateBase ignore whitespace-only env overrides and trim valid ones', () => {
  const home = '/fake/home';

  assert.equal(configRoot({ RTW_CONFIG_DIR: '   ', XDG_CONFIG_HOME: '/xdg/cfg' }, home), join(resolve('/xdg/cfg'), 'rtd'));
  assert.equal(configRoot({ RTW_CONFIG_DIR: '   ', XDG_CONFIG_HOME: ' \t ' }, home), resolve(home, '.config', 'rtd'));
  assert.equal(configRoot({ RTW_CONFIG_DIR: '  /custom/cfg  ', XDG_CONFIG_HOME: '/xdg/cfg' }, home), resolve('/custom/cfg'));
  assert.equal(configRoot({ XDG_CONFIG_HOME: '  /xdg/cfg  ' }, home), join(resolve('/xdg/cfg'), 'rtd'));

  assert.equal(stateBase({ RTW_STATE_DIR: '   ', XDG_STATE_HOME: '/xdg/state' }, home), join(resolve('/xdg/state'), 'solosteward'));
  assert.equal(stateBase({ RTW_STATE_DIR: '   ', XDG_STATE_HOME: ' \n ' }, home), resolve(home, '.local', 'state', 'solosteward'));
  assert.equal(stateBase({ RTW_STATE_DIR: '  /custom/state  ', XDG_STATE_HOME: '/xdg/state' }, home), resolve('/custom/state'));
  assert.equal(stateBase({ XDG_STATE_HOME: '  /xdg/state  ' }, home), join(resolve('/xdg/state'), 'solosteward'));
});

test('resolveProjectPaths ignores whitespace-only RTW_STATE_DIR for legacy pinned anchorRoot', async (t) => {
  const { base } = await setup(t);
  const repo = join(base, 'repo');
  const gitDir = join(repo, '.git');
  await mkdir(join(repo, '.roundtable', 'state'), { recursive: true });
  await mkdir(gitDir, { recursive: true });
  await writeFile(join(repo, '.roundtable', 'project.json'), JSON.stringify({ projectId: 'pinned-id' }));

  const fakeGit = (args) => (args[1] === '--show-toplevel' ? repo : gitDir);
  const home = join(base, 'home');
  const xdgState = join(base, 'xdg-state');

  const blankPaths = await resolveProjectPaths({
    workspace: repo,
    env: { RTW_STATE_DIR: '   ', XDG_STATE_HOME: xdgState, RTW_CONFIG_DIR: '   ', XDG_CONFIG_HOME: join(base, 'xdg-cfg') },
    home,
    git: fakeGit,
  });
  assert.equal(blankPaths.layout, 'legacy-in-repo');
  assert.equal(blankPaths.projectId, 'pinned-id');
  assert.equal(blankPaths.stateBase, join(xdgState, 'solosteward'));
  assert.equal(blankPaths.anchorRoot, join(xdgState, 'solosteward', 'projects', 'pinned-id'));

  const explicitState = join(base, 'explicit-state');
  const setPaths = await resolveProjectPaths({
    workspace: repo,
    env: { RTW_STATE_DIR: `  ${explicitState}  ` },
    home,
    git: fakeGit,
  });
  assert.equal(setPaths.layout, 'legacy-in-repo');
  assert.equal(setPaths.stateBase, explicitState);
  assert.equal(setPaths.anchorRoot, explicitState);
});

const isNotARepo = (err) => err instanceof Error && err.message === 'not a git work tree' && err.code === 'NOT_A_REPO';

test('configRoot and stateBase fall back to homedir on blank home and trim padded home', () => {
  const expectedConfig = resolve(homedir(), '.config', 'rtd');
  const expectedState = resolve(homedir(), '.local', 'state', 'solosteward');
  for (const home of ['', '   ', '\t\n ']) {
    assert.equal(configRoot({}, home), expectedConfig);
    assert.equal(stateBase({}, home), expectedState);
    assert.equal(configRoot({ RTW_CONFIG_DIR: '  /custom/cfg  ' }, home), resolve('/custom/cfg'));
    assert.equal(stateBase({ XDG_STATE_HOME: '  /xdg/state  ' }, home), join(resolve('/xdg/state'), 'solosteward'));
  }
  assert.equal(configRoot({}, '  /padded/home  '), resolve('/padded/home', '.config', 'rtd'));
  assert.equal(stateBase({}, '  /padded/home  '), resolve('/padded/home', '.local', 'state', 'solosteward'));
});

test('resolveProjectPaths rejects blank workspace and blank or throwing git outputs', async (t) => {
  const { base } = await setup(t);
  const repo = join(base, 'repo');
  const gitDir = join(repo, '.git');
  await mkdir(gitDir, { recursive: true });
  let calls = 0;
  const countingGit = () => {
    calls += 1;
    return repo;
  };
  for (const workspace of ['', '   ', '\t\n']) {
    calls = 0;
    await assert.rejects(() => resolveProjectPaths({ workspace, env: {}, home: base, git: countingGit }), isNotARepo);
    assert.equal(calls, 0);
  }

  const throwGit = () => {
    throw new Error('git failed');
  };
  await assert.rejects(() => resolveProjectPaths({ workspace: repo, env: {}, home: base, git: throwGit }), isNotARepo);
  await assert.rejects(
    () => resolveProjectPaths({
      workspace: repo,
      env: {},
      home: base,
      git: (args) => (args[1] === '--show-toplevel' ? '   ' : gitDir),
    }),
    isNotARepo,
  );
  await assert.rejects(
    () => resolveProjectPaths({
      workspace: repo,
      env: {},
      home: base,
      git: (args) => {
        if (args[1] === '--show-toplevel') return repo;
        throw new Error('common dir failed');
      },
    }),
    isNotARepo,
  );
  await assert.rejects(
    () => resolveProjectPaths({
      workspace: repo,
      env: {},
      home: base,
      git: (args) => (args[1] === '--show-toplevel' ? repo : '  '),
    }),
    isNotARepo,
  );

  const seen = [];
  const paths = await resolveProjectPaths({
    workspace: `  ${repo}  `,
    env: {},
    home: `  ${base}  `,
    git: (args, cwd) => {
      seen.push({ args, cwd });
      return args[1] === '--show-toplevel' ? `  ${repo}\n` : `\t${gitDir}  `;
    },
  });
  assert.equal(seen[0].cwd, repo);
  assert.equal(paths.repoRoot, repo);
  assert.equal(paths.stateBase, resolve(base, '.local', 'state', 'solosteward'));
});

test('readProjectId ignores inherited projectId', async (t) => {
  const { base } = await setup(t);
  const missing = await writeProjectFile(base, 'missing', JSON.stringify({ other: true }));
  const own = await writeProjectFile(base, 'own', JSON.stringify({ projectId: 'mine' }));
  const script = `
    const { readProjectId } = await import(${JSON.stringify(pathToFileURL(join(import.meta.dirname, '../../runtime/project-paths.ts')).href)});
    Object.prototype.projectId = 'inherited';
    try {
      const leaked = await readProjectId(${JSON.stringify(missing)});
      const present = await readProjectId(${JSON.stringify(own)});
      if (leaked !== undefined) throw new Error('inherited projectId leaked: ' + leaked);
      if (present !== 'mine') throw new Error('own projectId missing: ' + present);
    } finally {
      delete Object.prototype.projectId;
    }
  `;
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', script], { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr || result.stdout);
});

test('ensureProjectRoots ignores non-object and array limits', async (t) => {
  const { base } = await setup(t);
  const inRepoDir = join(base, 'in-repo');
  const paths = { layout: 'legacy-in-repo', inRepoDir, projectId: 'pid' };
  const limitsFile = join(inRepoDir, 'limits.json');
  const ignored = [null, undefined, 'limits', 1, true, [], ['a'], Object.create({ inherited: 1 })];
  for (const limits of ignored) {
    await ensureProjectRoots(paths, { inRepo: true, limits });
    assert.equal(existsSync(limitsFile), false);
  }
  const { written } = await ensureProjectRoots(paths, { inRepo: true, limits: { maxConcurrentWorkers: 1 } });
  assert.equal(existsSync(limitsFile), true);
  assert.ok(written.includes(limitsFile));
});

test('deriveProjectId strips trailing hyphens after 40-char truncation and trailing slashes before .git', () => {
  const nameWithHyphenAt40 = `${'a'.repeat(39)}-beta`;
  const idHyphen40 = deriveProjectId({ commonDir: `/repos/${nameWithHyphenAt40}/.git` });
  assert.match(idHyphen40, new RegExp(`^${'a'.repeat(39)}-[0-9a-f]{12}$`));
  assert.ok(!idHyphen40.includes('--'));

  const bareTrailingSlash = deriveProjectId({ commonDir: '/repos/app.git/' });
  assert.match(bareTrailingSlash, /^app-[0-9a-f]{12}$/);

  const nonBareTrailingSlash = deriveProjectId({ commonDir: '/repos/myapp/.git/' });
  assert.match(nonBareTrailingSlash, /^myapp-[0-9a-f]{12}$/);

  const emptySlug = deriveProjectId({ commonDir: '/repos/---/.git' });
  assert.match(emptySlug, /^repo-[0-9a-f]{12}$/);
});
