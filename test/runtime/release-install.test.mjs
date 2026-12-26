import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmod, mkdtemp, mkdir, readdir, readFile, readlink, rm, lstat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveCurrentRelease } from '../../runtime/release.ts';

const script = fileURLToPath(new URL('../../scripts/release.mjs', import.meta.url));

async function setup() {
  const root = await mkdtemp(join(tmpdir(), 'rt-release-install-'));
  const repo = join(root, 'repo');
  const home = join(root, 'home');
  const base = join(root, 'rtd');
  await mkdir(join(repo, 'src'), { recursive: true });
  await mkdir(home);
  await writeFile(join(repo, 'README.md'), 'hello\n');
  await writeFile(join(repo, 'src', 'index.mjs'), 'export const x = 1;\n');
  const git = (...args) => spawnSync('git', args, { cwd: repo, encoding: 'utf8' });
  git('init', '-q');
  git('add', '.');
  git('-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-q', '-m', 'init');
  const sha = git('rev-parse', 'HEAD').stdout.trim();
  const run = (...args) => spawnSync(process.execPath, [script, '--base', base, ...args], {
    cwd: repo,
    encoding: 'utf8',
    env: { ...process.env, HOME: home, XDG_DATA_HOME: '' },
  });
  return { root, repo, base, sha, run, cleanup: () => rm(root, { recursive: true, force: true }) };
}

async function snapshot(dir) {
  const out = [];
  const walk = async (rel) => {
    const abs = join(dir, rel);
    const st = await lstat(abs);
    if (st.isDirectory()) {
      out.push(`${rel}/`);
      for (const name of (await readdir(abs)).sort()) await walk(join(rel, name));
    } else if (st.isSymbolicLink()) {
      out.push(`${rel} -> ${await readlink(abs)}`);
    } else {
      out.push(`${rel} ${createHash('sha256').update(await readFile(abs)).digest('hex')}`);
    }
  };
  await walk('.');
  return out;
}

test('dry-run writes nothing and does not create the base dir', async () => {
  const { root, repo, base, run, cleanup } = await setup();
  try {
    const before = await snapshot(root);
    const res = run();
    assert.equal(res.status, 0, res.stderr);
    assert.deepEqual(await snapshot(root), before);
    await assert.rejects(lstat(base), { code: 'ENOENT' });
    assert.match(res.stdout, /--apply/);
  } finally { await cleanup(); }
});

test('apply exports the commit tree into releases/<sha>', async () => {
  const { repo, base, sha, run, cleanup } = await setup();
  try {
    const res = run('--apply');
    assert.equal(res.status, 0, res.stderr);
    const expected = spawnSync('git', ['ls-tree', '-r', '--name-only', sha], { cwd: repo, encoding: 'utf8' })
      .stdout.trim().split('\n').sort();
    const actual = (await snapshot(join(base, 'releases', sha)))
      .filter((line) => !line.endsWith('/')).map((line) => line.split(' ')[0]).sort();
    assert.deepEqual(actual, expected);
    assert.equal(await readFile(join(base, 'releases', sha, 'src', 'index.mjs'), 'utf8'), 'export const x = 1;\n');
  } finally { await cleanup(); }
});

test('apply --point-current makes current resolve to the full sha', async () => {
  const { base, sha, run, cleanup } = await setup();
  try {
    const res = run('--apply', '--point-current');
    assert.equal(res.status, 0, res.stderr);
    const got = await resolveCurrentRelease(base);
    assert.equal(got.sha, sha);
  } finally { await cleanup(); }
});

test('refuses to replace a current that is a regular file', async () => {
  const { base, run, cleanup } = await setup();
  try {
    await mkdir(base, { recursive: true });
    await writeFile(join(base, 'current'), 'not a link\n');
    const before = await snapshot(base);
    const res = run('--apply', '--point-current');
    assert.equal(res.status, 1);
    assert.match(res.stderr, /not a symlink/);
    assert.deepEqual(await snapshot(base), before);
  } finally { await cleanup(); }
});

function invoke(repo, args, env = {}) {
  return spawnSync(process.execPath, [script, ...args], {
    cwd: repo,
    encoding: 'utf8',
    timeout: 15000,
    env: { ...process.env, XDG_DATA_HOME: '', ...env },
  });
}

test('rejects blank or whitespace --base instead of resolving to cwd', async () => {
  const { root, repo, cleanup } = await setup();
  try {
    const before = await snapshot(root);
    for (const base of ['', ' ', '   ', '\t', '\n']) {
      const res = invoke(repo, ['--base', base]);
      assert.equal(res.status, 1, res.stderr);
      assert.match(res.stderr, /--base/);
      assert.equal(res.stdout, '');
    }
    assert.deepEqual(await snapshot(root), before);
  } finally { await cleanup(); }
});

test('rejects blank or leading-dash --sha before invoking git', async () => {
  const { repo, base, cleanup } = await setup();
  try {
    const cases = [
      ['--base', base, '--sha', ''],
      ['--base', base, '--sha', '   '],
      ['--base', base, '--sha=--all'],
      ['--base', base, '--sha=-p'],
      ['--base', base, '--apply', '--sha=--output=/tmp/pwn'],
    ];
    for (const args of cases) {
      const res = invoke(repo, args);
      assert.equal(res.status, 1, `${args.join(' ')}\n${res.stderr}`);
      assert.match(res.stderr, /--sha/);
      assert.equal(res.stdout, '');
    }
    await assert.rejects(lstat(base), { code: 'ENOENT' });
  } finally { await cleanup(); }
});

test('blank XDG_DATA_HOME falls back to ~/.local/share/rtd and a set value is honored', async () => {
  const { root, repo, sha, cleanup } = await setup();
  const home = join(root, 'home');
  try {
    for (const xdg of ['', '   ', '\t']) {
      const res = invoke(repo, [], { HOME: home, XDG_DATA_HOME: xdg });
      assert.equal(res.status, 0, res.stderr);
      const expected = join(home, '.local', 'share', 'rtd', 'releases', sha);
      assert.ok(res.stdout.includes(expected), res.stdout);
      assert.match(res.stdout, /dry-run: pass --apply/);
    }
    const xdg = join(root, 'xdg-data');
    const honored = invoke(repo, [], { HOME: home, XDG_DATA_HOME: xdg });
    assert.equal(honored.status, 0, honored.stderr);
    assert.ok(honored.stdout.includes(join(xdg, 'rtd', 'releases', sha)), honored.stdout);
    await assert.rejects(lstat(join(home, '.local')), { code: 'ENOENT' });
    await assert.rejects(lstat(join(repo, 'rtd')), { code: 'ENOENT' });
  } finally { await cleanup(); }
});

test('apply rejects an existing release directory without clobbering it', async () => {
  const { base, sha, run, cleanup } = await setup();
  try {
    const first = run('--apply');
    assert.equal(first.status, 0, first.stderr);
    const marker = join(base, 'releases', sha, 'README.md');
    await writeFile(marker, 'keep-me\n');
    const before = await snapshot(join(base, 'releases', sha));
    const res = run('--apply');
    assert.equal(res.status, 1);
    assert.match(res.stderr, /already exists/);
    assert.equal(await readFile(marker, 'utf8'), 'keep-me\n');
    assert.deepEqual(await snapshot(join(base, 'releases', sha)), before);
    const names = await readdir(join(base, 'releases'));
    assert.deepEqual(names.filter((name) => name.startsWith('.')), []);
  } finally { await cleanup(); }
});

test('non-ENOENT lstat errors fail closed instead of being treated as absent', async () => {
  const { base, sha, run, cleanup } = await setup();
  const releases = join(base, 'releases');
  try {
    await mkdir(releases, { recursive: true });
    await chmod(releases, 0o000);
    const res = run('--apply');
    assert.equal(res.status, 1, res.stderr);
    assert.match(res.stderr, /lstat/);
    assert.doesNotMatch(res.stderr, /already exists|mkdir/);
    await chmod(releases, 0o755);
    await assert.rejects(lstat(join(releases, sha)), { code: 'ENOENT' });
    assert.deepEqual((await readdir(releases)).filter((name) => name.startsWith('.')), []);
  } finally {
    await chmod(releases, 0o755).catch(() => {});
    await cleanup();
  }
});

test('preserves a non-symlink current directory', async () => {
  const { base, run, cleanup } = await setup();
  try {
    await mkdir(join(base, 'current', 'keep'), { recursive: true });
    await writeFile(join(base, 'current', 'keep', 'note.txt'), 'stay\n');
    const before = await snapshot(base);
    const res = run('--apply', '--point-current');
    assert.equal(res.status, 1);
    assert.match(res.stderr, /not a symlink/);
    assert.deepEqual(await snapshot(base), before);
  } finally { await cleanup(); }
});

test('reports spawnSync failures and rejects a non-40-hex rev-parse result', async () => {
  const { root, repo, base, cleanup } = await setup();
  try {
    const missing = invoke(repo, ['--base', base], { PATH: join(root, 'missing-bin') });
    assert.equal(missing.status, 1, missing.stderr);
    assert.match(missing.stderr, /git rev-parse failed/);
    assert.doesNotMatch(missing.stderr, /Cannot read properties/);

    const bin = join(root, 'bin');
    await mkdir(bin);
    const fake = join(bin, 'git');
    await writeFile(fake, '#!/bin/sh\nif [ "$1" = rev-parse ]; then echo not-a-sha; exit 0; fi\nexit 1\n');
    await chmod(fake, 0o755);
    const bad = invoke(repo, ['--base', base], { PATH: bin });
    assert.equal(bad.status, 1, bad.stderr);
    assert.match(bad.stderr, /non-sha/);
  } finally { await cleanup(); }
});

test('exportTree cleans the temp dir when tar cannot be spawned', async () => {
  const { root, repo, base, cleanup } = await setup();
  const sha = 'a'.repeat(40);
  try {
    const bin = join(root, 'bin');
    await mkdir(bin);
    const fake = join(bin, 'git');
    await writeFile(fake, `#!/bin/sh\nif [ "$1" = rev-parse ]; then printf '%s\\n' ${sha}; exit 0; fi\nif [ "$1" = archive ]; then printf 'not-a-tar'; exit 0; fi\nexit 1\n`);
    await chmod(fake, 0o755);
    const res = invoke(repo, ['--base', base, '--apply'], { PATH: bin });
    assert.equal(res.status, 1, res.stderr);
    assert.doesNotMatch(res.stderr, /unhandled/i);
    const releases = join(base, 'releases');
    const names = await readdir(releases).catch((err) => err.code === 'ENOENT' ? [] : Promise.reject(err));
    assert.deepEqual(names.filter((name) => name.startsWith('.')), []);
    await assert.rejects(lstat(join(releases, sha)), { code: 'ENOENT' });
  } finally { await cleanup(); }
});
