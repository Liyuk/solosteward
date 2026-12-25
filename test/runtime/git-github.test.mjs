import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { delimiter, join } from 'node:path';
import { tmpdir } from 'node:os';
import test from 'node:test';

import { assertLanePush, createGitClient } from '../../runtime/git-github.ts';

function git(args, cwd) {
  return execFileSync('git', args, { cwd, stdio: 'pipe', encoding: 'utf8' });
}

function makeRepo(t, defaultBranch = 'main') {
  const root = mkdtempSync(join(tmpdir(), 'ss-git-github-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const bare = join(root, 'remote.git');
  const workspace = join(root, 'ws');
  const worktreesRoot = join(root, 'worktrees');
  mkdirSync(bare, { recursive: true });
  mkdirSync(workspace, { recursive: true });
  mkdirSync(worktreesRoot, { recursive: true });

  git(['init', '-q', '--bare', '-b', defaultBranch], bare);
  git(['init', '-q', '-b', defaultBranch], workspace);
  git(['remote', 'add', 'origin', bare], workspace);
  git(['-c', 'user.email=t@example.invalid', '-c', 'user.name=t', 'commit', '-q', '--allow-empty', '-m', 'init'], workspace);
  git(['push', '-u', 'origin', defaultBranch], workspace);
  git(['fetch', 'origin'], workspace);
  git(['symbolic-ref', 'refs/remotes/origin/HEAD', `refs/remotes/origin/${defaultBranch}`], workspace);

  return { root, bare, workspace, worktreesRoot };
}

test('defaultBranchName preserves slash-containing default branch names', async (t) => {
  const { workspace, worktreesRoot } = makeRepo(t, 'release/v1');
  const client = await createGitClient({ workspace, worktreesRoot });
  assert.equal(await client.defaultBranchName(), 'release/v1');
});

test('defaultBranchName rejects symbolic-ref outside refs/remotes/origin/', async (t) => {
  const { workspace, worktreesRoot } = makeRepo(t, 'main');
  git(['symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/heads/main'], workspace);
  const client = await createGitClient({ workspace, worktreesRoot });
  await assert.rejects(() => client.defaultBranchName(), /cannot resolve default branch/);
});

test('slash-containing default branch works across ensureWorktree, pushBranch, updateFromDefault, and pruneWorktrees', async (t) => {
  const { root, bare, workspace, worktreesRoot } = makeRepo(t, 'release/v1');
  const client = await createGitClient({ workspace, worktreesRoot });

  // ensureWorktree creates worktree from origin/release/v1
  const wt = await client.ensureWorktree(42, 'ss/42');
  assert.ok(existsSync(wt));

  // pushBranch refuses the full slash default branch name
  await assert.rejects(() => client.pushBranch('release/v1', wt), /default branch/);
  await assert.rejects(() => client.pushBranch(' release/v1 ', wt), /default branch/);

  // pushBranch allows a lane branch
  await client.pushBranch('ss/42', wt);

  // updateFromDefault fetches and merges origin/release/v1 cleanly
  const other = join(root, 'other');
  git(['clone', '-q', bare, other], root);
  git(['checkout', '-q', 'release/v1'], other);
  writeFileSync(join(other, 'upstream.txt'), 'hello\n');
  git(['add', 'upstream.txt'], other);
  git(['-c', 'user.email=t@example.invalid', '-c', 'user.name=t', 'commit', '-q', '-m', 'upstream'], other);
  git(['push', 'origin', 'release/v1'], other);

  const update = await client.updateFromDefault(wt);
  assert.equal(update.status, 'clean');
  assert.ok(existsSync(join(wt, 'upstream.txt')));

  // pruneWorktrees removes inactive worktree merged into origin/release/v1
  git(['fetch', 'origin', 'release/v1'], workspace);
  const wt43 = await client.ensureWorktree(43, 'ss/43');
  assert.ok(existsSync(wt43));
  const removed = await client.pruneWorktrees(new Set([42]));
  assert.equal(removed, 1);
  assert.equal(existsSync(wt43), false);
  assert.equal(existsSync(wt), true);
});

test('ensureWorktree, resetToDefaultHead, and removeWorktree throw TypeError for invalid issue ids without touching filesystem', async (t) => {
  const { workspace, worktreesRoot } = makeRepo(t, 'main');
  const client = await createGitClient({ workspace, worktreesRoot });

  // Place sentinel directories that must NOT be deleted by removeWorktree.
  const sentinelZero = join(worktreesRoot, '0');
  const sentinelNeg = join(worktreesRoot, '-1');
  const sentinelNaN = join(worktreesRoot, 'NaN');
  for (const dir of [sentinelZero, sentinelNeg, sentinelNaN]) {
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'keep'), 'x');
  }

  const invalidIds = [
    0,
    -1,
    -42,
    1.5,
    NaN,
    Infinity,
    -Infinity,
    Number.MAX_SAFE_INTEGER + 1,
    '12',
    '../escape',
    null,
    undefined,
  ];

  for (const bad of invalidIds) {
    await assert.rejects(() => client.ensureWorktree(bad, 'ss/1'), TypeError);
    await assert.rejects(() => client.resetToDefaultHead(bad, 'ss/1'), TypeError);
    await assert.rejects(() => client.removeWorktree(bad, 'ss/1'), TypeError);
  }

  for (const dir of [sentinelZero, sentinelNeg, sentinelNaN]) {
    assert.ok(existsSync(join(dir, 'keep')));
  }
});

test('resetToDefaultHead fetches origin/<base> before creating the worktree', async (t) => {
  const { root, bare, workspace, worktreesRoot } = makeRepo(t, 'release/v1');
  const other = join(root, 'other');
  git(['clone', '-q', bare, other], root);
  git(['checkout', '-q', 'release/v1'], other);
  writeFileSync(join(other, 'new-on-remote.txt'), 'remote commit\n');
  git(['add', 'new-on-remote.txt'], other);
  git(['-c', 'user.email=t@example.invalid', '-c', 'user.name=t', 'commit', '-q', '-m', 'remote'], other);
  git(['push', 'origin', 'release/v1'], other);
  const remoteHead = git(['rev-parse', 'HEAD'], other).trim();

  // Remove the local origin/release/v1 tracking ref so worktree add fails unless fetch runs first.
  git(['update-ref', '-d', 'refs/remotes/origin/release/v1'], workspace);

  const client = await createGitClient({ workspace, worktreesRoot });
  const wt = await client.resetToDefaultHead(77, 'ss/77');
  assert.ok(existsSync(wt));
  assert.equal(await client.head(wt), remoteHead);
  assert.ok(existsSync(join(wt, 'new-on-remote.txt')));
});

test('pushBranch rejects empty and whitespace-only branch names', async (t) => {
  const { workspace, worktreesRoot } = makeRepo(t, 'main');
  const client = await createGitClient({ workspace, worktreesRoot });
  const wt = await client.ensureWorktree(10, 'ss/10');

  for (const bad of ['', '   ', '\t\n']) {
    await assert.rejects(() => client.pushBranch(bad, wt), /empty branch/);
  }
});

function readGitLog(logPath) {
  if (!existsSync(logPath)) return [];
  return readFileSync(logPath, 'utf8').trim().split('\n').filter(Boolean).map((line) => JSON.parse(line));
}

function installGitShim(t, { cannedCount } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'ss-git-shim-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const bin = join(root, 'bin');
  const log = join(root, 'git.log');
  mkdirSync(bin);
  const real = execFileSync('which', ['git'], { encoding: 'utf8' }).trim();
  const script = [
    '#!/usr/bin/env node',
    "import { appendFileSync } from 'node:fs';",
    "import { spawnSync } from 'node:child_process';",
    'const args = process.argv.slice(2);',
    'appendFileSync(process.env.FAKE_GIT_LOG, JSON.stringify(args) + "\\n");',
    "if (process.env.FAKE_REV_COUNT != null && args.includes('rev-list') && args.includes('--count')) {",
    '  process.stdout.write(process.env.FAKE_REV_COUNT);',
    '  process.exit(0);',
    '}',
    'const r = spawnSync(process.env.REAL_GIT, args, {',
    "  encoding: 'utf8',",
    '  env: { ...process.env, PATH: process.env.REAL_PATH },',
    '});',
    'if (r.stdout) process.stdout.write(r.stdout);',
    'if (r.stderr) process.stderr.write(r.stderr);',
    'process.exit(r.status === null ? 1 : r.status);',
    '',
  ].join('\n');
  writeFileSync(join(bin, 'git'), script);
  chmodSync(join(bin, 'git'), 0o755);
  const env = {
    ...process.env,
    PATH: `${bin}${delimiter}${process.env.PATH}`,
    FAKE_GIT_LOG: log,
    REAL_GIT: real,
    REAL_PATH: process.env.PATH,
  };
  if (cannedCount !== undefined) env.FAKE_REV_COUNT = cannedCount;
  return { log, env, calls: () => readGitLog(log) };
}

function markerBefore(args, revision) {
  const at = args.lastIndexOf(revision);
  assert.ok(at > 0, `missing revision ${revision} in ${JSON.stringify(args)}`);
  assert.equal(args[at - 1], '--end-of-options');
}

test('checkoutHead accepts only a 40-hex SHA and passes end-of-options before it', async (t) => {
  const shim = installGitShim(t);
  const { workspace, worktreesRoot } = makeRepo(t, 'main');
  const client = await createGitClient({ workspace, worktreesRoot, env: shim.env });
  const wt = await client.ensureWorktree(21, 'ss/21');
  const first = git(['rev-parse', 'HEAD'], wt).trim();
  git(['-c', 'user.email=t@example.invalid', '-c', 'user.name=t', 'commit', '-q', '--allow-empty', '-m', 'second'], wt);
  const second = git(['rev-parse', 'HEAD'], wt).trim();
  assert.notEqual(first, second);

  const bad = [
    '',
    '   ',
    'HEAD',
    'main',
    '--detach',
    '--',
    first.slice(0, 39),
    `${first}a`,
    ` ${first}`,
    `${first}\n`,
    null,
    undefined,
    1,
  ];
  for (const head of bad) {
    await assert.rejects(() => client.checkoutHead(wt, head), /40-hex SHA/);
  }
  assert.equal(git(['rev-parse', 'HEAD'], wt).trim(), second);
  assert.equal(shim.calls().some((args) => args.includes('--detach')), false);

  await client.checkoutHead(wt, first.toUpperCase());
  assert.equal(git(['rev-parse', 'HEAD'], wt).trim(), first);
  assert.throws(() => git(['symbolic-ref', '-q', 'HEAD'], wt));
  const checkout = shim.calls().find((args) => args.includes('--detach'));
  markerBefore(checkout, first.toUpperCase());
  assert.deepEqual(checkout.slice(checkout.indexOf('checkout')), ['checkout', '--detach', '--end-of-options', first.toUpperCase()]);
});

test('restoreClean resets omitted or blank head to HEAD, otherwise only a 40-hex SHA, then cleans', async (t) => {
  const shim = installGitShim(t);
  const { workspace, worktreesRoot } = makeRepo(t, 'main');
  const client = await createGitClient({ workspace, worktreesRoot, env: shim.env });
  const wt = await client.ensureWorktree(22, 'ss/22');
  const first = git(['rev-parse', 'HEAD'], wt).trim();
  writeFileSync(join(wt, 'tracked.txt'), 'v1\n');
  git(['add', 'tracked.txt'], wt);
  git(['-c', 'user.email=t@example.invalid', '-c', 'user.name=t', 'commit', '-q', '-m', 'add tracked'], wt);
  const second = git(['rev-parse', 'HEAD'], wt).trim();

  for (const bad of ['HEAD', 'main', '--hard', first.slice(0, 7), ` ${second}`, 1]) {
    await assert.rejects(() => client.restoreClean(wt, bad), /40-hex SHA/);
  }
  assert.equal(git(['rev-parse', 'HEAD'], wt).trim(), second);

  writeFileSync(join(wt, 'tracked.txt'), 'dirty\n');
  writeFileSync(join(wt, 'untracked.txt'), 'gone\n');
  mkdirSync(join(wt, 'untracked-dir'));
  writeFileSync(join(wt, 'untracked-dir', 'nested.txt'), 'gone\n');
  for (const blank of [undefined, null, '', '   ', '\t\n']) {
    writeFileSync(join(wt, 'tracked.txt'), 'dirty\n');
    writeFileSync(join(wt, 'untracked.txt'), 'gone\n');
    await client.restoreClean(wt, blank);
    assert.equal(git(['rev-parse', 'HEAD'], wt).trim(), second);
    assert.equal(readFileSync(join(wt, 'tracked.txt'), 'utf8'), 'v1\n');
    assert.equal(existsSync(join(wt, 'untracked.txt')), false);
  }
  assert.equal(existsSync(join(wt, 'untracked-dir')), false);

  await client.restoreClean(wt, first);
  assert.equal(git(['rev-parse', 'HEAD'], wt).trim(), first);
  assert.equal(existsSync(join(wt, 'tracked.txt')), false);
  const resets = shim.calls().filter((args) => args.includes('reset') && args.includes('--hard'));
  assert.ok(resets.length >= 1);
  assert.ok(resets.some((args) => args.at(-1) === 'HEAD' && args.at(-2) === '--end-of-options'));
  assert.ok(resets.some((args) => args.at(-1) === first && args.at(-2) === '--end-of-options'));
  assert.ok(shim.calls().some((args) => args.includes('clean') && args.includes('-fd')));
});

test('ahead, changedFiles, and diffRange reject unsafe baseRef and stop option parsing before the revspec', async (t) => {
  const shim = installGitShim(t);
  const { workspace, worktreesRoot } = makeRepo(t, 'main');
  const client = await createGitClient({ workspace, worktreesRoot, env: shim.env });
  const wt = await client.ensureWorktree(23, 'ss/23');
  const base = git(['rev-parse', 'HEAD'], wt).trim();
  writeFileSync(join(wt, 'changed.txt'), 'hello\n');
  git(['add', 'changed.txt'], wt);
  git(['-c', 'user.email=t@example.invalid', '-c', 'user.name=t', 'commit', '-q', '-m', 'change'], wt);

  const bad = [
    null,
    undefined,
    1,
    '',
    '   ',
    '\n',
    '-origin/main',
    '--all',
    ' origin/main',
    'origin/main ',
    'ori gin',
    'origin/main\n',
    'origin/main\u0000',
    'origin/main\u007f',
    'origin/main\u0085',
  ];
  const before = shim.calls().length;
  for (const ref of bad) {
    await assert.rejects(() => client.ahead(wt, ref), /baseRef/);
    await assert.rejects(() => client.changedFiles(wt, ref), /baseRef/);
    await assert.rejects(() => client.diffRange(wt, ref), /baseRef/);
  }
  assert.equal(shim.calls().length, before);

  assert.equal(await client.ahead(wt, base), true);
  assert.equal(await client.ahead(wt, 'HEAD'), false);
  assert.deepEqual(await client.changedFiles(wt, base), ['changed.txt']);
  assert.match(await client.diffRange(wt, base), /changed\.txt/);

  const ahead = shim.calls().find((args) => args.includes('rev-list') && args.includes(`${base}..HEAD`));
  const names = shim.calls().find((args) => args.includes('--name-only') && args.includes(`${base}...HEAD`));
  const diff = shim.calls().find((args) => args.includes('diff') && !args.includes('--name-only') && args.includes(`${base}...HEAD`));
  markerBefore(ahead, `${base}..HEAD`);
  markerBefore(names, `${base}...HEAD`);
  markerBefore(diff, `${base}...HEAD`);
});

test('ahead throws when rev-list stdout is not a non-negative integer', async (t) => {
  const shim = installGitShim(t, { cannedCount: 'not-a-count\n' });
  const root = mkdtempSync(join(tmpdir(), 'ss-git-count-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const client = await createGitClient({ workspace: root, worktreesRoot: join(root, 'wt'), env: shim.env });

  for (const bad of ['', 'abc', '-1', '1.5', '1\n2', ' 1 2 ', 'NaN', 'not-a-count\n']) {
    shim.env.FAKE_REV_COUNT = bad;
    await assert.rejects(() => client.ahead(root, 'origin/main'), /non-negative integer/);
  }
  shim.env.FAKE_REV_COUNT = '0\n';
  assert.equal(await client.ahead(root, 'origin/main'), false);
  shim.env.FAKE_REV_COUNT = ' 4 ';
  assert.equal(await client.ahead(root, 'origin/main'), true);
  shim.env.FAKE_REV_COUNT = '00';
  assert.equal(await client.ahead(root, 'origin/main'), false);
  const call = shim.calls().find((args) => args.includes('rev-list'));
  markerBefore(call, 'origin/main..HEAD');
});

test('pushBranch trims the branch, refuses a padded default, rejects unsafe names, and pushes the trimmed ref', async (t) => {
  const shim = installGitShim(t);
  const { bare, workspace, worktreesRoot } = makeRepo(t, 'main');
  const client = await createGitClient({ workspace, worktreesRoot, env: shim.env });
  const wt = await client.ensureWorktree(24, 'ss/24');
  const head = git(['rev-parse', 'HEAD'], wt).trim();

  await client.pushBranch('  ss/24  ', wt);
  assert.equal(git(['rev-parse', 'refs/heads/ss/24'], bare).trim(), head);
  await client.pushBranch('\tss/25\n', wt);
  assert.equal(git(['rev-parse', 'refs/heads/ss/25'], bare).trim(), head);

  await assert.rejects(() => client.pushBranch('  main  ', wt), /default branch/);
  await assert.rejects(() => client.pushBranch(' main ', wt), /default branch/);
  for (const bad of ['', '   ', '\t\n', 1]) {
    await assert.rejects(() => client.pushBranch(bad, wt), /empty branch/);
  }
  for (const bad of ['-main', '--force', '  -ss/24  ', 'ss/24 extra', 'ss/24\u0000', 'ss/2\u007f4', 'ss/24\u0085']) {
    await assert.rejects(() => client.pushBranch(bad, wt), /leading dash or whitespace\/control/);
  }
  const pushes = shim.calls().filter((args) => args.includes('push') && args.includes('origin'));
  assert.ok(pushes.some((args) => args.includes('HEAD:refs/heads/ss/24')));
  assert.ok(pushes.some((args) => args.includes('HEAD:refs/heads/ss/25')));
  assert.equal(pushes.some((args) => args.some((arg) => /refs\/heads\/\s/.test(arg) || arg.includes('refs/heads/  '))), false);
});

const NON_STRINGS = [undefined, null, 1, 1.5, true, false, 1n, Symbol('value'), Object.create(null), [], {}, new Date()];
const BAD_PATHS = [undefined, null, '', '   ', '\t\n', '\0', 'bad\0path', Symbol('wt'), 1, true, false, 1n, Object.create(null), [], {}];
const BAD_BRANCHES = [
  undefined,
  null,
  '',
  '   ',
  '\t',
  '-ss/1',
  '--force',
  ' ss/1',
  'ss/1 ',
  'ss/1 extra',
  'ss/1\nss',
  'ss/1\0',
  'ss/1\u007f',
  'ss/1\u0085',
  Symbol('ss/1'),
  1,
  true,
  Object.create(null),
  [],
];

function assertNoCoercion(err) {
  const message = err instanceof Error ? err.message : String(err);
  assert.equal(message.includes('Cannot convert a Symbol'), false);
  assert.equal(message.includes('Cannot convert object to primitive'), false);
  return true;
}

test('assertLanePush rejects non-strings before regex or equality and keeps lane errors', () => {
  assert.doesNotThrow(() => assertLanePush('ss/12', 'main'));
  assert.doesNotThrow(() => assertLanePush('rt/12', 'main'));
  assert.throws(() => assertLanePush('main', 'main'), /default branch/);
  assert.throws(() => assertLanePush('', 'main'), /default branch/);
  assert.throws(() => assertLanePush('feature/42', 'main'), /ss\/<issue> or rt\/<issue>/);

  for (const bad of NON_STRINGS) {
    assert.throws(() => assertLanePush(bad, 'main'), (err) => {
      assert.equal(err instanceof TypeError, true);
      assert.match(err.message, /branch and base must be strings/);
      return assertNoCoercion(err);
    });
    assert.throws(() => assertLanePush('ss/12', bad), (err) => {
      assert.equal(err instanceof TypeError, true);
      assert.match(err.message, /branch and base must be strings/);
      return assertNoCoercion(err);
    });
  }
});

test('createGitClient rejects malformed opts, paths, and env before creating directories', async () => {
  const root = mkdtempSync(join(tmpdir(), 'ss-git-opts-'));
  const missing = join(root, 'missing-worktrees');
  const workspace = join(root, 'ws');
  mkdirSync(workspace, { recursive: true });

  for (const opts of [undefined, null, 'workspace', 1, true, Symbol('opts'), [], new Date()]) {
    await assert.rejects(() => createGitClient(opts), (err) => {
      assert.equal(err instanceof TypeError, true);
      assert.match(err.message, /opts must be a plain object/);
      return assertNoCoercion(err);
    });
  }
  assert.equal(existsSync(missing), false);

  const nullProto = Object.create(null);
  nullProto.workspace = '   ';
  await assert.rejects(() => createGitClient(nullProto), /workspace must be a non-blank string/);
  for (const workspaceValue of ['', '   ', '\t\n', '\0', 'bad\0ws', Symbol('ws'), 1, Object.create(null), null]) {
    await assert.rejects(
      () => createGitClient({ workspace: workspaceValue, worktreesRoot: missing }),
      /workspace must be a non-blank string without NUL/,
    );
  }
  for (const rootValue of ['', '   ', 'bad\0root', Symbol('root'), 1, null, Object.create(null)]) {
    await assert.rejects(
      () => createGitClient({ workspace, worktreesRoot: rootValue }),
      /worktreesRoot must be a non-blank string without NUL/,
    );
  }
  assert.equal(existsSync(missing), false);

  for (const env of [null, 'PATH=/bin', 1, Symbol('env'), [], ['PATH'], new Map()]) {
    await assert.rejects(
      () => createGitClient({ workspace, worktreesRoot: missing, env }),
      /env must be a plain object/,
    );
  }
  const symbolEnv = { ...process.env, BAD: Symbol('bad') };
  await assert.rejects(() => createGitClient({ workspace, worktreesRoot: missing, env: symbolEnv }), /env\.BAD must be a string/);
  const nulEnv = { ...process.env, BAD: 'a\0b' };
  await assert.rejects(() => createGitClient({ workspace, worktreesRoot: missing, env: nulEnv }), /NUL/);
  const throwingEnv = { ...process.env };
  Object.defineProperty(throwingEnv, 'EVIL', {
    enumerable: true,
    get() { throw new TypeError('env getter'); },
  });
  await assert.rejects(() => createGitClient({ workspace, worktreesRoot: missing, env: throwingEnv }), /env is malformed/);
  const throwingOpts = {};
  Object.defineProperty(throwingOpts, 'workspace', {
    enumerable: true,
    get() { throw new TypeError('workspace getter'); },
  });
  await assert.rejects(() => createGitClient(throwingOpts), /opts\.workspace is malformed/);
  assert.equal(existsSync(missing), false);
  rmSync(root, { recursive: true, force: true });
});

test('createGitClient accepts null-prototype opts and env records', async (t) => {
  const shim = installGitShim(t);
  const { workspace, worktreesRoot } = makeRepo(t, 'main');
  const opts = Object.create(null);
  opts.workspace = workspace;
  opts.worktreesRoot = worktreesRoot;
  opts.env = Object.assign(Object.create(null), shim.env);
  const client = await createGitClient(opts);
  assert.equal(await client.defaultBranchName(), 'main');
  const live = await createGitClient({ workspace, worktreesRoot, env: process.env });
  assert.equal(await live.defaultBranchName(), 'main');
});

test('ensureWorktree rejects unsafe branch names before git worktree add', async (t) => {
  const shim = installGitShim(t);
  const { workspace, worktreesRoot } = makeRepo(t, 'main');
  const client = await createGitClient({ workspace, worktreesRoot, env: shim.env });
  const before = shim.calls().length;
  for (const branch of BAD_BRANCHES) {
    await assert.rejects(() => client.ensureWorktree(99, branch), (err) => {
      assert.equal(err instanceof TypeError, true);
      assert.match(err.message, /branch/);
      return assertNoCoercion(err);
    });
  }
  await assert.rejects(() => client.ensureWorktree(Symbol('99'), 'ss/99'), (err) => {
    assert.equal(err instanceof TypeError, true);
    assert.match(err.message, /invalid issue id/);
    return assertNoCoercion(err);
  });
  assert.equal(shim.calls().length, before);
  assert.equal(existsSync(join(worktreesRoot, '99')), false);
});

test('worktree path and commit message guards reject malformed inputs before git', async (t) => {
  const shim = installGitShim(t);
  const { workspace, worktreesRoot } = makeRepo(t, 'main');
  const client = await createGitClient({ workspace, worktreesRoot, env: shim.env });
  const wt = await client.ensureWorktree(30, 'ss/30');
  const sha = git(['rev-parse', 'HEAD'], wt).trim();
  const before = shim.calls().length;
  const calls = [
    (path) => client.pushBranch('ss/30', path),
    (path) => client.checkoutHead(path, sha),
    (path) => client.pushLaneBranch('ss/30', path),
    (path) => client.updateFromDefault(path),
    (path) => client.head(path),
    (path) => client.ahead(path, 'origin/main'),
    (path) => client.changedFiles(path, 'origin/main'),
    (path) => client.commitAll(path, 'ok'),
    (path) => client.diffRange(path, 'origin/main'),
    (path) => client.status(path),
    (path) => client.porcelainStatus(path),
    (path) => client.restoreClean(path),
  ];
  for (const path of BAD_PATHS) {
    for (const call of calls) {
      await assert.rejects(() => call(path), (err) => {
        assert.equal(err instanceof TypeError, true);
        assert.match(err.message, /worktree must be a non-blank string without NUL/);
        return assertNoCoercion(err);
      });
    }
  }
  for (const message of ['', '   ', '\t\n', '\0', 'bad\0msg', Symbol('msg'), 1, null, Object.create(null)]) {
    await assert.rejects(() => client.commitAll(wt, message), (err) => {
      assert.equal(err instanceof TypeError, true);
      assert.match(err.message, /message must be a non-blank string without NUL/);
      return assertNoCoercion(err);
    });
  }
  assert.equal(shim.calls().length, before);

  writeFileSync(join(wt, 'noted.txt'), 'note\n');
  const head = await client.commitAll(wt, 'note: add file');
  assert.equal(head, git(['rev-parse', 'HEAD'], wt).trim());
  assert.match(git(['log', '-1', '--format=%s'], wt), /note: add file/);
});

test('removeWorktree rejects non-string branches without deleting the worktree or coercing Symbol', async (t) => {
  const { workspace, worktreesRoot } = makeRepo(t, 'main');
  const client = await createGitClient({ workspace, worktreesRoot });
  const wt = await client.ensureWorktree(31, 'ss/31');
  for (const branch of [Symbol('ss/31'), 1, true, Object.create(null), [], {}]) {
    await assert.rejects(() => client.removeWorktree(31, branch), (err) => {
      assert.equal(err instanceof TypeError, true);
      assert.match(err.message, /branch must be a string/);
      return assertNoCoercion(err);
    });
  }
  assert.equal(existsSync(wt), true);
  await client.removeWorktree(31, '');
  assert.equal(existsSync(wt), false);
  assert.doesNotThrow(() => git(['show-ref', '--verify', '--quiet', 'refs/heads/ss/31'], workspace));
  await assert.rejects(() => client.removeWorktree(Symbol('31')), (err) => {
    assert.match(err.message, /invalid issue id/);
    return assertNoCoercion(err);
  });
});

test('pruneWorktrees rejects malformed activeIssues and skips non-safe directory names', async (t) => {
  const { workspace, worktreesRoot } = makeRepo(t, 'main');
  const client = await createGitClient({ workspace, worktreesRoot });
  const wt = await client.ensureWorktree(32, 'ss/32');
  writeFileSync(join(wt, 'merged.txt'), 'merged\n');
  await client.commitAll(wt, 'feat: merged');
  git(['merge', '--ff-only', 'ss/32'], workspace);
  git(['push', 'origin', 'main'], workspace);

  const unsafeNames = ['0', '01', '00', '9007199254740993', '9'.repeat(40)];
  for (const name of unsafeNames) {
    const dir = join(worktreesRoot, name);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'keep'), 'x');
  }
  const active = await client.ensureWorktree(33, 'ss/33');

  for (const bad of [undefined, null, [], {}, 'set', 1, Symbol('set'), Object.create(null), new Map()]) {
    await assert.rejects(() => client.pruneWorktrees(bad), (err) => {
      assert.equal(err instanceof TypeError, true);
      assert.match(err.message, /activeIssues must be a Set/);
      return assertNoCoercion(err);
    });
  }
  const malformed = new Set([33]);
  malformed.has = () => { throw new TypeError('has failed'); };
  await assert.rejects(() => client.pruneWorktrees(malformed), /activeIssues is malformed/);
  const incompatible = Object.create(Set.prototype);
  await assert.rejects(() => client.pruneWorktrees(incompatible), /activeIssues is malformed/);

  assert.equal(existsSync(wt), true);
  assert.equal(existsSync(active), true);
  const removed = await client.pruneWorktrees(new Set([33]));
  assert.equal(removed, 1);
  assert.equal(existsSync(wt), false);
  assert.equal(existsSync(active), true);
  for (const name of unsafeNames) {
    assert.equal(existsSync(join(worktreesRoot, name, 'keep')), true);
  }
});
