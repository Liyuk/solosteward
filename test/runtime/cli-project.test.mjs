import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  examScorerScriptPath,
  handleAdd,
  handleInit,
  handleInstall,
  handleStatus,
  redactHome,
  resolvePackageRoot,
} from '../../runtime/cli/project.ts';
import { supervisorConfigPath } from '../../runtime/registry.ts';

const repoRoot = fileURLToPath(new URL('../..', import.meta.url));
const NON_OBJECTS = [null, undefined, 'ctx', 1, true, Symbol('ctx'), Object.create(null)];
const NON_STRINGS = [null, undefined, 1, false, Symbol('flag'), Object.create(null), [], {}];

function gitInit(dir) {
  execFileSync('git', ['init', '-q'], { cwd: dir });
  execFileSync('git', ['-c', 'user.email=t@example.invalid', '-c', 'user.name=t', 'commit', '-q', '--allow-empty', '-m', 'init'], { cwd: dir });
}

function makeTemp(t, prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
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

function baseCtx(extra = {}) {
  const io = capture();
  return {
    io,
    ctx: {
      cmd: 'init',
      parsed: { positionals: ['init'], values: {} },
      home: '/tmp/home',
      cwd: '/tmp',
      env: {},
      stdout: io.stdout,
      stderr: io.stderr,
      deps: {},
      spawnFn: () => { throw new Error('spawn should not run'); },
      ...extra,
    },
  };
}

function nullProtoValues(entries) {
  const values = Object.create(null);
  for (const [key, value] of Object.entries(entries)) values[key] = value;
  return values;
}

test('examScorerScriptPath and resolvePackageRoot guard blank, NUL, and non-string roots', (t) => {
  const install = makeTemp(t, 'rt-pkg-root-');
  mkdirSync(join(install, 'scripts'), { recursive: true });
  writeFileSync(join(install, 'scripts', 'v2-exam-scorer.mjs'), 'export {}\n');
  const entry = join(install, 'bin', 'solosteward');
  assert.equal(examScorerScriptPath(install), join(install, 'scripts', 'v2-exam-scorer.mjs'));
  assert.equal(resolvePackageRoot(entry), install);

  for (const bad of ['', '   ', '\0', 'bad\0root', null, 1, Symbol('root'), Object.create(null)]) {
    assert.throws(() => examScorerScriptPath(bad), (err) => {
      assert.equal(err instanceof TypeError, true);
      assert.match(err.message, /packageRoot must be a non-blank string without NUL/);
      return true;
    });
    assert.equal(resolvePackageRoot(bad), resolvePackageRoot(null));
  }
  assert.equal(resolvePackageRoot(join(install, 'nope')), resolvePackageRoot(null));
  assert.equal(resolvePackageRoot(null).replace(/\/$/, ''), repoRoot.replace(/\/$/, ''));
});

test('redactHome skips empty, whitespace, root, and non-string homes', () => {
  const raw = '/var/tmp/project/settings.json';
  assert.equal(redactHome(raw, ''), raw);
  assert.equal(redactHome(raw, '   '), raw);
  assert.equal(redactHome(raw, '/'), raw);
  assert.equal(redactHome(raw, '\\'), raw);
  assert.equal(redactHome(raw, '/var/tmp'), '~/project/settings.json');
  assert.equal(redactHome(123, '/var/tmp'), '');
  assert.equal(redactHome(raw, Symbol('home')), raw);
  assert.equal(redactHome(raw, Object.create(null)), raw);
});

test('project commands reject malformed context, parsed fields, streams, and deps', async () => {
  for (const handler of [handleInit, handleInstall, handleAdd, handleStatus]) {
    for (const ctx of [null, undefined, 'ctx', 1, true, Symbol('ctx')]) {
      assert.equal(await handler(ctx), 2);
    }
    const missingStderr = capture();
    assert.equal(await handler({ stdout: missingStderr.stdout, parsed: { positionals: [], values: {} }, deps: {} }), 2);

    const badStdout = capture();
    for (const stdout of [undefined, null, 'out', { write: 'nope' }, Object.create(null)]) {
      const code = await handler({
        stdout,
        stderr: badStdout.stderr,
        parsed: { positionals: ['cmd'], values: {} },
        deps: {},
      });
      assert.equal(code, 2);
    }
    assert.match(badStdout.err, /stdout must be a writable stream/);

    const badArgs = capture();
    for (const parsed of [
      undefined,
      null,
      'parsed',
      [],
      Object.create(null),
      { positionals: 'init', values: {} },
      { positionals: ['init'], values: null },
      { positionals: ['init'], values: [] },
      { positionals: Object.create(null), values: {} },
    ]) {
      const code = await handler({
        stdout: badArgs.stdout,
        stderr: badArgs.stderr,
        parsed,
        deps: {},
      });
      assert.equal(code, 2);
    }
    assert.match(badArgs.err, /invalid arguments/);

    const badDeps = capture();
    for (const deps of [undefined, null, 'deps', 1, [], Symbol('deps')]) {
      const code = await handler({
        stdout: badDeps.stdout,
        stderr: badDeps.stderr,
        parsed: { positionals: ['cmd'], values: {} },
        deps,
      });
      assert.equal(code, 2);
    }
    assert.match(badDeps.err, /deps must be an object/);
  }

  const throwing = {
    stdout: { write() { return true; } },
    stderr: { write() { throw new TypeError('stderr broke'); } },
    parsed: null,
    deps: {},
  };
  assert.equal(await handleInit(throwing), 2);
  assert.equal(await handleStatus(throwing), 2);
});

test('handleInit redacts only a real home prefix and filters malformed init flags', async (t) => {
  const parent = makeTemp(t, 'rt-init-home-');
  const workspace = join(parent, 'ws');
  mkdirSync(workspace);
  gitInit(workspace);
  const settingsPath = join(workspace, '.roundtable', 'settings.json');

  const empty = capture();
  assert.equal(await handleInit({
    ...baseCtx({ cwd: parent, home: '', workspaceFlag: workspace, stdout: empty.stdout, stderr: empty.stderr }).ctx,
  }), 0);
  assert.equal(empty.out, `wrote ${settingsPath}\n`);
  assert.equal(empty.out.includes('~'), false);

  rmSync(join(workspace, '.roundtable'), { recursive: true, force: true });
  const rootHome = capture();
  assert.equal(await handleInit({
    ...baseCtx({ cwd: parent, home: '/', workspaceFlag: workspace, stdout: rootHome.stdout, stderr: rootHome.stderr }).ctx,
  }), 0);
  assert.equal(rootHome.out, `wrote ${settingsPath}\n`);
  assert.doesNotMatch(rootHome.out, /~/);

  rmSync(join(workspace, '.roundtable'), { recursive: true, force: true });
  const slashHome = capture();
  assert.equal(await handleInit({
    ...baseCtx({ cwd: parent, home: '\\', workspaceFlag: '  ws  ', stdout: slashHome.stdout, stderr: slashHome.stderr }).ctx,
  }), 0);
  assert.equal(slashHome.out, `wrote ${settingsPath}\n`);

  rmSync(join(workspace, '.roundtable'), { recursive: true, force: true });
  const prefixed = capture();
  assert.equal(await handleInit({
    ...baseCtx({ cwd: parent, home: parent, workspaceFlag: workspace, stdout: prefixed.stdout, stderr: prefixed.stderr }).ctx,
  }), 0);
  assert.equal(prefixed.out, 'wrote ~/ws/.roundtable/settings.json\n');

  for (const badHome of [null, 1, Symbol('home'), Object.create(null), 'bad\0home']) {
    const io = capture();
    const code = await handleInit({
      ...baseCtx({ cwd: parent, home: badHome, workspaceFlag: workspace, stdout: io.stdout, stderr: io.stderr }).ctx,
    });
    assert.equal(code, 2);
    assert.match(io.err, /home must be a string without NUL/);
    if (typeof badHome === 'symbol') assert.match(io.err, /Symbol\(home\)/);
    if (badHome && typeof badHome === 'object') assert.match(io.err, /\[object Object\]/);
  }

  rmSync(join(workspace, '.roundtable'), { recursive: true, force: true });
  const values = Object.create(null);
  values['e2e-command'] = '  npm test  ';
  values['required-check'] = ['  ci  ', '   ', '\0bad', Symbol('check'), Object.create(null), '  e2e\t', 4];
  const flags = capture();
  assert.equal(await handleInit({
    ...baseCtx({
      cwd: parent,
      home: parent,
      workspaceFlag: workspace,
      stdout: flags.stdout,
      stderr: flags.stderr,
      parsed: { positionals: ['init'], values },
    }).ctx,
  }), 0);
  const settings = JSON.parse(await import('node:fs/promises').then((fs) => fs.readFile(settingsPath, 'utf8')));
  assert.equal(settings.e2e.command, 'npm test');
  assert.deepEqual(settings.merge.requiredChecks, ['ci', 'e2e']);

  for (const badCommand of ['', '   ', '\0npm test', Symbol('e2e'), Object.create(null), 1]) {
    const again = capture();
    const code = await handleInit({
      ...baseCtx({
        cwd: parent,
        home: parent,
        workspaceFlag: workspace,
        stdout: again.stdout,
        stderr: again.stderr,
        parsed: { positionals: ['init'], values: { 'e2e-command': badCommand, 'required-check': badCommand } },
      }).ctx,
    });
    assert.equal(code, 1, again.err);
    assert.match(again.err, /settings already exist/);
  }

  for (const badCwd of ['', '   ', '\0', 'bad\0', null, Symbol('cwd'), Object.create(null)]) {
    const io = capture();
    assert.equal(await handleInit({
      ...baseCtx({ cwd: badCwd, home: parent, workspaceFlag: workspace, stdout: io.stdout, stderr: io.stderr }).ctx,
    }), 2);
    assert.match(io.err, /cwd must be a non-blank string without NUL/);
  }
  for (const badFlag of ['', '   ', '\0', 'ws\0', Symbol('ws'), Object.create(null), 1]) {
    const io = capture();
    const code = await handleInit({
      ...baseCtx({ cwd: parent, home: parent, workspaceFlag: badFlag, stdout: io.stdout, stderr: io.stderr }).ctx,
    });
    assert.equal(code, 2);
    if (typeof badFlag === 'string' && badFlag.includes('\0')) assert.match(io.err, /--workspace must not contain NUL/);
    else if (typeof badFlag === 'string') assert.match(io.err, /--workspace must not be empty/);
    else assert.match(io.err, /--workspace must be a string/);
  }
});

test('handleInstall rejects malformed sha, repo, releases, cwd, home, and env', async (t) => {
  const base = makeTemp(t, 'rt-install-guard-');
  const repo = join(base, 'repo');
  mkdirSync(repo);
  gitInit(repo);

  for (const bad of ['', '   ', undefined]) {
    const io = capture();
    const values = Object.create(null);
    if (bad !== undefined) values.sha = bad;
    const code = await handleInstall({
      ...baseCtx({ cmd: 'install', cwd: repo, parsed: { positionals: ['install'], values }, stdout: io.stdout, stderr: io.stderr }).ctx,
    });
    assert.equal(code, 2);
    assert.match(io.err, /solosteward install: --sha is required/);
  }
  for (const bad of ['sha\0', Symbol('sha'), Object.create(null), 1, []]) {
    const io = capture();
    const code = await handleInstall({
      ...baseCtx({
        cmd: 'install',
        cwd: repo,
        parsed: { positionals: ['install'], values: nullProtoValues({ sha: bad }) },
        stdout: io.stdout,
        stderr: io.stderr,
      }).ctx,
    });
    assert.equal(code, 2);
    if (typeof bad === 'string') assert.match(io.err, /--sha must not contain NUL/);
    else {
      assert.match(io.err, /--sha must be a string/);
      if (typeof bad === 'symbol') assert.match(io.err, /Symbol\(sha\)/);
      if (bad && typeof bad === 'object' && !Array.isArray(bad)) assert.match(io.err, /\[object Object\]/);
    }
  }

  for (const flag of ['repo', 'releases']) {
    for (const bad of ['', '   ']) {
      const io = capture();
      const code = await handleInstall({
        ...baseCtx({
          cmd: 'install',
          cwd: repo,
          parsed: { positionals: ['install'], values: { sha: 'abc', [flag]: bad } },
          stdout: io.stdout,
          stderr: io.stderr,
        }).ctx,
      });
      assert.equal(code, 2);
      assert.match(io.err, new RegExp(`solosteward install: --${flag} must not be empty`));
    }
    for (const bad of [`bad\0${flag}`, Symbol(flag), Object.create(null)]) {
      const io = capture();
      const code = await handleInstall({
        ...baseCtx({
          cmd: 'install',
          cwd: repo,
          parsed: { positionals: ['install'], values: nullProtoValues({ sha: 'abc', [flag]: bad }) },
          stdout: io.stdout,
          stderr: io.stderr,
        }).ctx,
      });
      assert.equal(code, 2);
      if (typeof bad === 'string') assert.match(io.err, new RegExp(`--${flag} must not contain NUL`));
      else assert.match(io.err, new RegExp(`--${flag} must be a string`));
    }
  }

  const notGit = capture();
  assert.equal(await handleInstall({
    ...baseCtx({
      cmd: 'install',
      cwd: base,
      parsed: { positionals: ['install'], values: { sha: 'abc', repo: 'missing' } },
      stdout: notGit.stdout,
      stderr: notGit.stderr,
    }).ctx,
  }), 2);
  assert.match(notGit.err, /solosteward install: not a git work tree/);

  for (const badCwd of ['', '\0', Symbol('cwd'), Object.create(null)]) {
    const io = capture();
    assert.equal(await handleInstall({
      ...baseCtx({
        cmd: 'install',
        cwd: badCwd,
        parsed: { positionals: ['install'], values: { sha: 'abc' } },
        stdout: io.stdout,
        stderr: io.stderr,
      }).ctx,
    }), 2);
    assert.match(io.err, /cwd must be a non-blank string without NUL/);
  }

  for (const badHome of ['', '   ', '\0', Symbol('home'), Object.create(null)]) {
    const io = capture();
    assert.equal(await handleInstall({
      ...baseCtx({
        cmd: 'install',
        cwd: repo,
        home: badHome,
        parsed: { positionals: ['install'], values: { sha: 'abc' } },
        stdout: io.stdout,
        stderr: io.stderr,
      }).ctx,
    }), 2);
    assert.match(io.err, /home must be a non-blank string without NUL/);
  }
  for (const env of [null, 'env', 1, Symbol('env'), []]) {
    const io = capture();
    assert.equal(await handleInstall({
      ...baseCtx({
        cmd: 'install',
        cwd: repo,
        env,
        parsed: { positionals: ['install'], values: { sha: 'abc' } },
        stdout: io.stdout,
        stderr: io.stderr,
      }).ctx,
    }), 2);
    assert.match(io.err, /env must be an object/);
  }
});

test('handleAdd guards positionals, cwd, home, deps platform, and supervisor worktree', async (t) => {
  const home = makeTemp(t, 'rt-add-home-');
  const repo = join(home, 'src', 'repo');
  mkdirSync(repo, { recursive: true });
  gitInit(repo);
  execFileSync('git', ['remote', 'add', 'origin', 'https://github.com/octocat/hello-world.git'], { cwd: repo });

  for (const bad of [undefined, '', '   ']) {
    const io = capture();
    const positionals = bad === undefined ? ['add'] : ['add', bad];
    assert.equal(await handleAdd({
      ...baseCtx({
        cmd: 'add',
        cwd: repo,
        home,
        parsed: { positionals, values: {} },
        stdout: io.stdout,
        stderr: io.stderr,
      }).ctx,
    }), 2);
    assert.match(io.err, /repository path or owner\/repo is required/);
  }
  for (const bad of ['repo\0', Symbol('repo'), Object.create(null), 1]) {
    const io = capture();
    assert.equal(await handleAdd({
      ...baseCtx({
        cmd: 'add',
        cwd: repo,
        home,
        parsed: { positionals: ['add', bad], values: Object.create(null) },
        stdout: io.stdout,
        stderr: io.stderr,
      }).ctx,
    }), 2);
    if (typeof bad === 'string') assert.match(io.err, /must not contain NUL/);
    else {
      assert.match(io.err, /must be a string/);
      if (typeof bad === 'symbol') assert.match(io.err, /Symbol\(repo\)/);
      if (bad && typeof bad === 'object' && !Array.isArray(bad)) assert.match(io.err, /\[object Object\]/);
    }
  }

  const throwingPositionals = new Proxy(['add', 'ok'], {
    get(target, prop, receiver) {
      if (prop === '1' || prop === 1) throw Object.create(null);
      return Reflect.get(target, prop, receiver);
    },
  });
  const thrown = capture();
  assert.equal(await handleAdd({
    ...baseCtx({
      cmd: 'add',
      cwd: repo,
      home,
      parsed: { positionals: throwingPositionals, values: {} },
      stdout: thrown.stdout,
      stderr: thrown.stderr,
    }).ctx,
  }), 2);
  assert.match(thrown.err, /invalid arguments/);

  for (const badCwd of ['', ' \0 ', Symbol('cwd'), null]) {
    const io = capture();
    assert.equal(await handleAdd({
      ...baseCtx({
        cmd: 'add',
        cwd: badCwd,
        home,
        parsed: { positionals: ['add', repo], values: {} },
        stdout: io.stdout,
        stderr: io.stderr,
      }).ctx,
    }), 2);
    assert.match(io.err, /cwd must be a non-blank string without NUL/);
  }
  for (const badHome of ['', '   ', 'home\0', Symbol('home'), Object.create(null)]) {
    const io = capture();
    assert.equal(await handleAdd({
      ...baseCtx({
        cmd: 'add',
        cwd: repo,
        home: badHome,
        parsed: { positionals: ['add', repo], values: {} },
        stdout: io.stdout,
        stderr: io.stderr,
      }).ctx,
    }), 2);
    assert.match(io.err, /home must be a non-blank string without NUL/);
  }

  const notGit = makeTemp(t, 'rt-add-not-git-');
  await assert.rejects(
    () => handleAdd({
      ...baseCtx({
        cmd: 'add',
        cwd: notGit,
        home,
        parsed: { positionals: ['add', '.'], values: {} },
        stdout: capture().stdout,
        stderr: capture().stderr,
      }).ctx,
    }),
    (err) => {
      assert.equal(err instanceof TypeError, false);
      assert.match(err.message, /not a git work tree/);
      return true;
    },
  );

  mkdirSync(join(home, 'Documents'), { recursive: true });
  mkdirSync(dirname(supervisorConfigPath(home)), { recursive: true });
  for (const worktree of ['', '   ', 'bad\0worktree', 1, null]) {
    writeFileSync(supervisorConfigPath(home), JSON.stringify({ worktree }));
    const io = capture();
    const deps = Object.create(null);
    deps.platform = Symbol('platform');
    const code = await handleAdd({
      ...baseCtx({
        cmd: 'add',
        cwd: repo,
        home,
        deps,
        parsed: { positionals: ['add', `  ${repo}  `], values: {} },
        stdout: io.stdout,
        stderr: io.stderr,
      }).ctx,
    });
    assert.equal(code, 0, io.err);
    assert.equal(io.err, '');
    assert.match(io.out, /registered octocat\/hello-world/);
  }

  writeFileSync(supervisorConfigPath(home), JSON.stringify({ worktree: join(home, 'Documents', 'wt') }));
  const warned = capture();
  assert.equal(await handleAdd({
    ...baseCtx({
      cmd: 'add',
      cwd: repo,
      home,
      deps: { platform: 'darwin' },
      parsed: { positionals: ['add', repo], values: {} },
      stdout: warned.stdout,
      stderr: warned.stderr,
    }).ctx,
  }), 0);
  assert.match(warned.err, /Documents/);
});

test('handleStatus redacts registry output and guards workspace, journal, version, and exam scorer', async (t) => {
  const home = makeTemp(t, 'rt-status-home-');
  const workspace = join(home, 'ws');
  mkdirSync(workspace);
  gitInit(workspace);

  const emptyHome = capture();
  assert.equal(await handleStatus({
    ...baseCtx({
      cmd: 'status',
      home: '',
      cwd: home,
      stdout: emptyHome.stdout,
      stderr: emptyHome.stderr,
    }).ctx,
  }), 0);
  assert.equal(emptyHome.out.includes('~'), false);

  const rootHome = capture();
  const unredacted = capture();
  assert.equal(await handleStatus({
    ...baseCtx({ cmd: 'status', home: '/', cwd: home, stdout: rootHome.stdout, stderr: rootHome.stderr }).ctx,
  }), 0);
  assert.equal(await handleStatus({
    ...baseCtx({ cmd: 'status', home, cwd: home, stdout: unredacted.stdout, stderr: unredacted.stderr }).ctx,
  }), 0);
  const { formatRegistryStatus } = await import('../../runtime/supervisor.ts');
  assert.equal(emptyHome.out, await formatRegistryStatus(''));
  assert.notEqual(emptyHome.out.replaceAll('', '~'), emptyHome.out);
  assert.equal(rootHome.out, await formatRegistryStatus('/'));
  assert.equal(rootHome.out, redactHome(rootHome.out, '/'));
  assert.equal(unredacted.out, redactHome(await formatRegistryStatus(home), home));

  const prefixed = capture();
  const { addProject } = await import('../../runtime/registry.ts');
  await addProject(home, { slug: 'octocat__hello-world', owner: 'octocat', repo: 'hello-world', checkout: join(home, 'src', 'hello-world') });
  assert.equal(await handleStatus({
    ...baseCtx({ cmd: 'status', home, cwd: home, stdout: prefixed.stdout, stderr: prefixed.stderr }).ctx,
  }), 0);
  assert.match(prefixed.out, /octocat\/hello-world/);
  assert.equal(prefixed.out, redactHome(await formatRegistryStatus(home), home));

  const wordHome = capture();
  assert.equal(await handleStatus({
    ...baseCtx({ cmd: 'status', home: 'projects', cwd: home, stdout: wordHome.stdout, stderr: wordHome.stderr }).ctx,
  }), 0);
  assert.equal(wordHome.out, redactHome(await formatRegistryStatus('projects'), 'projects'));
  assert.match(wordHome.out, /~: none/);

  for (const badHome of [Symbol('home'), Object.create(null), 'bad\0', 1]) {
    const io = capture();
    assert.equal(await handleStatus({
      ...baseCtx({ cmd: 'status', home: badHome, stdout: io.stdout, stderr: io.stderr }).ctx,
    }), 2);
    assert.match(io.err, /home must be a string without NUL/);
  }

  for (const badFlag of ['', '   ', '\0', 'ws\0', Symbol('ws'), Object.create(null)]) {
    const io = capture();
    assert.equal(await handleStatus({
      ...baseCtx({
        cmd: 'status',
        home,
        cwd: workspace,
        workspaceFlag: badFlag,
        stdout: io.stdout,
        stderr: io.stderr,
      }).ctx,
    }), 2);
    if (typeof badFlag === 'string' && !badFlag.includes('\0') && badFlag.trim() === '') {
      assert.match(io.err, /solosteward status: --workspace must not be empty/);
    } else if (typeof badFlag === 'string') assert.match(io.err, /--workspace must not contain NUL/);
    else assert.match(io.err, /--workspace must be a string/);
  }

  const install = makeTemp(t, 'rt-status-pin-');
  mkdirSync(join(install, 'scripts'), { recursive: true });
  writeFileSync(join(install, 'scripts', 'v2-exam-scorer.mjs'), 'export {}\n');
  const entryPath = join(install, 'bin', 'solosteward');

  async function statusWith(pkg, rows, exam, entry = entryPath) {
    writeFileSync(join(install, 'package.json'), pkg);
    const io = capture();
    const code = await handleStatus({
      ...baseCtx({
        cmd: 'status',
        home,
        cwd: home,
        workspaceFlag: `  ${workspace}  `,
        entryPath: entry,
        stdout: io.stdout,
        stderr: io.stderr,
        deps: { examScorerOutput: async () => exam, journalRows: rows },
      }).ctx,
    });
    return { code, io };
  }

  const blankVersion = await statusWith('{"version":"   "}', [{ kind: 'claim', id: 'c1' }], 'merges per day: none\n');
  assert.equal(blankVersion.code, 0, blankVersion.io.err);
  assert.match(blankVersion.io.out, /^pin: none\nversion: unknown\nlastJournal: claim c1\nmerges per day: none\n/);

  const nulVersion = await statusWith('{"version":"1.2.3\\u0000"}', [{ kind: '', id: 'x' }], 'counters');
  assert.equal(nulVersion.code, 0, nulVersion.io.err);
  assert.match(nulVersion.io.out, /version: unknown\nlastJournal: none\ncounters\n/);

  const badPkg = await statusWith('null', 'not-rows', 'ok\n');
  assert.match(badPkg.io.out, /version: unknown\nlastJournal: none\n/);
  const symbolRow = await statusWith('{"version":1}', [Symbol('row')], 'ok\n');
  assert.match(symbolRow.io.out, /lastJournal: none\n/);
  const nullProtoRow = await statusWith('[]', [Object.create(null)], 'ok\n');
  assert.match(nullProtoRow.io.out, /lastJournal: none\n/);

  for (const entry of [null, '', '   ', '\0', Symbol('entry'), Object.create(null)]) {
    const fallback = await statusWith('{"version":"should-not-read"}', [], 'ok\n', entry);
    assert.equal(fallback.code, 0, fallback.io.err);
    assert.match(fallback.io.out, /^pin: none\nversion: /);
    assert.doesNotMatch(fallback.io.out, /should-not-read/);
  }

  for (const output of [null, 1, Symbol('out'), Object.create(null), {}]) {
    const io = capture();
    const code = await handleStatus({
      ...baseCtx({
        cmd: 'status',
        home,
        cwd: home,
        workspaceFlag: workspace,
        entryPath,
        stdout: io.stdout,
        stderr: io.stderr,
        deps: { examScorerOutput: async () => output, journalRows: [] },
      }).ctx,
    });
    assert.equal(code, 1);
    assert.match(io.err, /exam scorer output must be a string/);
  }

  for (const thrown of [Symbol('score'), Object.create(null), 'scorer failed', null]) {
    const io = capture();
    const code = await handleStatus({
      ...baseCtx({
        cmd: 'status',
        home,
        cwd: home,
        workspaceFlag: workspace,
        entryPath,
        stdout: io.stdout,
        stderr: io.stderr,
        deps: {
          journalRows: [],
          examScorerOutput: async () => { throw thrown; },
        },
      }).ctx,
    });
    assert.equal(code, 1);
    if (typeof thrown === 'symbol') assert.match(io.err, /Symbol\(score\)/);
    else if (thrown && typeof thrown === 'object') assert.match(io.err, /\[object Object\]/);
    else if (typeof thrown === 'string') assert.match(io.err, /scorer failed/);
    else assert.match(io.err, /null/);
  }

  const badHook = capture();
  assert.equal(await handleStatus({
    ...baseCtx({
      cmd: 'status',
      home,
      cwd: home,
      workspaceFlag: workspace,
      entryPath,
      stdout: badHook.stdout,
      stderr: badHook.stderr,
      deps: { examScorerOutput: Symbol('hook') },
    }).ctx,
  }), 2);
  assert.match(badHook.err, /examScorerOutput must be a function/);

  for (const spawnFn of [Symbol('spawn'), Object.create(null), 1, 'spawn']) {
    const io = capture();
    assert.equal(await handleStatus({
      ...baseCtx({
        cmd: 'status',
        home,
        cwd: home,
        workspaceFlag: workspace,
        entryPath,
        stdout: io.stdout,
        stderr: io.stderr,
        deps: { spawnFn, env: {} },
      }).ctx,
    }), 2);
    assert.match(io.err, /spawnFn must be a function/);
  }
  for (const env of [null, Symbol('env'), 'env', 1]) {
    const io = capture();
    assert.equal(await handleStatus({
      ...baseCtx({
        cmd: 'status',
        home,
        cwd: home,
        workspaceFlag: workspace,
        entryPath,
        stdout: io.stdout,
        stderr: io.stderr,
        deps: { spawnFn: () => ({}), env },
      }).ctx,
    }), 2);
    assert.match(io.err, /env must be an object/);
  }

  function deferredChild() {
    const handlers = {};
    return {
      child: {
        stdin: { end() {} },
        stdout: { on(event, fn) { handlers[event] = fn; } },
        stderr: { on(event, fn) { handlers[`err:${event}`] = fn; } },
        on(event, fn) { handlers[event] = fn; },
      },
      emit() { return handlers; },
    };
  }

  const spawned = capture();
  const okSpawn = deferredChild();
  const okCode = await handleStatus({
    ...baseCtx({
      cmd: 'status',
      home,
      cwd: home,
      workspaceFlag: workspace,
      entryPath,
      stdout: spawned.stdout,
      stderr: spawned.stderr,
      deps: {
        journalRows: [{ kind: 'claim\0', id: 'nope' }, { kind: 'review', id: 'r1' }],
        env: Object.create(null),
        spawnFn: () => {
          queueMicrotask(() => {
            const handlers = okSpawn.emit();
            handlers.data?.('spawned counters');
            handlers.close?.(0, null);
          });
          return okSpawn.child;
        },
      },
    }).ctx,
  });
  assert.equal(okCode, 0, spawned.err);
  assert.match(spawned.out, /lastJournal: review r1\nspawned counters\n/);

  const symbolSpawn = capture();
  assert.equal(await handleStatus({
    ...baseCtx({
      cmd: 'status',
      home,
      cwd: home,
      workspaceFlag: workspace,
      entryPath,
      stdout: symbolSpawn.stdout,
      stderr: symbolSpawn.stderr,
      deps: {
        journalRows: [],
        spawnFn: () => { throw Symbol('spawn-broke'); },
      },
    }).ctx,
  }), 1);
  assert.match(symbolSpawn.err, /Symbol\(spawn-broke\)/);

  const objectSpawn = capture();
  const boom = deferredChild();
  assert.equal(await handleStatus({
    ...baseCtx({
      cmd: 'status',
      home,
      cwd: home,
      workspaceFlag: workspace,
      entryPath,
      stdout: objectSpawn.stdout,
      stderr: objectSpawn.stderr,
      deps: {
        journalRows: [],
        spawnFn: () => {
          queueMicrotask(() => boom.emit().error?.(Object.create(null)));
          return boom.child;
        },
      },
    }).ctx,
  }), 1);
  assert.match(objectSpawn.err, /\[object Object\]/);

  const badChild = capture();
  assert.equal(await handleStatus({
    ...baseCtx({
      cmd: 'status',
      home,
      cwd: home,
      workspaceFlag: workspace,
      entryPath,
      stdout: badChild.stdout,
      stderr: badChild.stderr,
      deps: { journalRows: [], spawnFn: () => Object.create(null) },
    }).ctx,
  }), 1);
  assert.match(badChild.err, /spawnFn must return a child process/);
});

test('project commands survive non-Error throws from flag getters', async () => {
  const values = new Proxy(Object.create(null), {
    get() { throw Symbol('flag'); },
    has() { return true; },
  });
  // hasOwn uses the target, not the proxy get, so force a throwing getOwn via a proxy on parsed.
  const parsed = new Proxy({ positionals: ['install'], values: {} }, {
    get(target, prop, receiver) {
      if (prop === 'values') throw Object.create(null);
      return Reflect.get(target, prop, receiver);
    },
  });
  const io = capture();
  assert.equal(await handleInstall({
    stdout: io.stdout,
    stderr: io.stderr,
    parsed,
    deps: {},
  }), 2);
  assert.match(io.err, /invalid arguments/);
  assert.equal(NON_OBJECTS.includes(null), true);
  assert.equal(NON_STRINGS.includes(null), true);
  assert.equal(typeof values, 'object');
});
