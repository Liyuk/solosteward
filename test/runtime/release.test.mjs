import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readdir, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { assertCurrentReplaceable, replaceCurrentLink, resolveCurrentRelease, ReleaseError } from '../../runtime/release.ts';

async function setup() {
  const base = await mkdtemp(join(tmpdir(), 'rt-release-'));
  assert.ok(base.startsWith(tmpdir()));
  const rtd = join(base, 'rtd');
  await mkdir(join(rtd, 'releases'), { recursive: true });
  return { rtd, cleanup: () => rm(base, { recursive: true, force: true }) };
}

const rejectsRelease = (promise, message) => assert.rejects(promise, (err) => {
  assert.ok(err instanceof ReleaseError);
  assert.equal(err.code, 'RT_RELEASE_FAILED');
  assert.match(err.message, /no work started/);
  assert.match(err.message, message);
  return true;
});

test('a valid current symlink resolves to its release sha', async () => {
  const { rtd, cleanup } = await setup();
  try {
    await mkdir(join(rtd, 'releases', 'abc1234'));
    await symlink(join(rtd, 'releases', 'abc1234'), join(rtd, 'current'));
    const got = await resolveCurrentRelease(rtd);
    assert.equal(got.sha, 'abc1234');
    assert.equal(got.path, await realpath(join(rtd, 'releases', 'abc1234')));
  } finally { await cleanup(); }
});

test('a dangling current symlink is rejected', async () => {
  const { rtd, cleanup } = await setup();
  try {
    await symlink(join(rtd, 'releases', 'abc1234'), join(rtd, 'current'));
    await rejectsRelease(resolveCurrentRelease(rtd), /dangling or unknown release/);
  } finally { await cleanup(); }
});

test('current naming an unknown sha is rejected', async () => {
  const { rtd, cleanup } = await setup();
  try {
    await symlink(join(rtd, 'releases', 'deadbeef'), join(rtd, 'current'));
    await rejectsRelease(resolveCurrentRelease(rtd), /dangling or unknown release/);
  } finally { await cleanup(); }
});

test('current pointing outside the releases dir is rejected', async () => {
  const { rtd, cleanup } = await setup();
  try {
    const outside = join(rtd, '..', 'outside', 'abc1234');
    await mkdir(outside, { recursive: true });
    await symlink(outside, join(rtd, 'current'));
    await rejectsRelease(resolveCurrentRelease(rtd), /points outside releases/);
  } finally { await cleanup(); }
});

test('a missing current is rejected', async () => {
  const { rtd, cleanup } = await setup();
  try {
    await rejectsRelease(resolveCurrentRelease(rtd), /missing or not a symlink/);
  } finally { await cleanup(); }
});

test('resolveCurrentRelease fails closed on non-ENOENT lstat errors', async () => {
  const base = await mkdtemp(join(tmpdir(), 'rt-release-file-'));
  try {
    const fileBase = join(base, 'not-a-dir');
    await writeFile(fileBase, 'regular file');
    await rejectsRelease(resolveCurrentRelease(fileBase), /cannot inspect current.*ENOTDIR/);
  } finally { await rm(base, { recursive: true, force: true }); }
});

test('a malformed sha directory name is rejected', async () => {
  const { rtd, cleanup } = await setup();
  try {
    await mkdir(join(rtd, 'releases', 'NOT-A-SHA'));
    await symlink(join(rtd, 'releases', 'NOT-A-SHA'), join(rtd, 'current'));
    await rejectsRelease(resolveCurrentRelease(rtd), /points outside releases/);
  } finally { await cleanup(); }
});

test('empty, whitespace-only, or non-string baseDir is a TypeError', async () => {
  for (const invalid of ['', '   ', '\t\n', null, undefined, 42, {}]) {
    await assert.rejects(resolveCurrentRelease(invalid), TypeError);
    await assert.rejects(assertCurrentReplaceable(invalid), TypeError);
    await assert.rejects(replaceCurrentLink(invalid, 'abc1234'), TypeError);
  }
});

test('baseDir containing NUL is a TypeError before any filesystem access', async () => {
  for (const invalid of ['bad\0dir', '\0', '  \0  ', `\0${process.cwd()}`]) {
    await assert.rejects(resolveCurrentRelease(invalid), (err) => {
      assert.ok(err instanceof TypeError);
      assert.match(err.message, /baseDir/);
      return true;
    });
    await assert.rejects(assertCurrentReplaceable(invalid), TypeError);
    await assert.rejects(replaceCurrentLink(invalid, 'abc1234'), TypeError);
  }
});

test('whitespace-padded baseDir resolves to the intended directory', async () => {
  const { rtd, cleanup } = await setup();
  try {
    const padded = `  ${rtd}  `;
    await mkdir(join(rtd, 'releases', 'abc1234'));
    await assertCurrentReplaceable(padded);
    const linked = await replaceCurrentLink(padded, 'abc1234');
    assert.equal(linked.sha, 'abc1234');
    assert.equal(linked.path, await realpath(join(rtd, 'releases', 'abc1234')));
    const got = await resolveCurrentRelease(padded);
    assert.equal(got.sha, 'abc1234');
    assert.equal(got.path, linked.path);
    await assertNoTempLinks(rtd);
  } finally { await cleanup(); }
});

test('resolveCurrentRelease rejects non-directory release target', async () => {
  const { rtd, cleanup } = await setup();
  try {
    await writeFile(join(rtd, 'releases', 'abc1234'), 'not a dir');
    await symlink(join(rtd, 'releases', 'abc1234'), join(rtd, 'current'));
    await rejectsRelease(resolveCurrentRelease(rtd), /not a directory/);
  } finally { await cleanup(); }
});

test('assertCurrentReplaceable allows absent or symlink current and rejects file or directory', async () => {
  const { rtd, cleanup } = await setup();
  try {
    // absent
    await assertCurrentReplaceable(rtd);

    // symlink (even dangling)
    const current = join(rtd, 'current');
    await symlink(join(rtd, 'releases', 'abc1234'), current);
    await assertCurrentReplaceable(rtd);
    await rm(current);

    // regular file
    await writeFile(current, 'not a symlink');
    await rejectsRelease(assertCurrentReplaceable(rtd), /not a symlink/);
    await rm(current);

    // directory
    await mkdir(current);
    await rejectsRelease(assertCurrentReplaceable(rtd), /not a symlink/);
  } finally { await cleanup(); }
});

test('assertCurrentReplaceable fails closed on non-ENOENT lstat errors', async () => {
  const base = await mkdtemp(join(tmpdir(), 'rt-release-file-'));
  try {
    const fileBase = join(base, 'not-a-dir');
    await writeFile(fileBase, 'regular file');
    await rejectsRelease(assertCurrentReplaceable(fileBase), /cannot inspect current.*ENOTDIR/);
  } finally { await rm(base, { recursive: true, force: true }); }
});

async function assertNoTempLinks(rtd) {
  const entries = await readdir(rtd);
  assert.deepEqual(entries.filter((name) => name.startsWith('current.tmp-')), []);
}

test('replaceCurrentLink creates and atomically swaps current symlink', async () => {
  const { rtd, cleanup } = await setup();
  try {
    await mkdir(join(rtd, 'releases', 'abc1234'));
    await mkdir(join(rtd, 'releases', 'def5678'));

    const first = await replaceCurrentLink(rtd, 'abc1234');
    assert.equal(first.sha, 'abc1234');
    assert.equal(first.path, await realpath(join(rtd, 'releases', 'abc1234')));
    await assertNoTempLinks(rtd);

    const second = await replaceCurrentLink(rtd, 'def5678');
    assert.equal(second.sha, 'def5678');
    assert.equal(second.path, await realpath(join(rtd, 'releases', 'def5678')));
    await assertNoTempLinks(rtd);
  } finally { await cleanup(); }
});

test('replaceCurrentLink rejects malformed sha without clobbering existing current', async () => {
  const { rtd, cleanup } = await setup();
  try {
    await mkdir(join(rtd, 'releases', 'abc1234'));
    await replaceCurrentLink(rtd, 'abc1234');

    await rejectsRelease(replaceCurrentLink(rtd, 'NOT-A-SHA'), /malformed/);
    await rejectsRelease(replaceCurrentLink(rtd, '../outside'), /malformed/);

    const current = await resolveCurrentRelease(rtd);
    assert.equal(current.sha, 'abc1234');
    await assertNoTempLinks(rtd);
  } finally { await cleanup(); }
});

test('replaceCurrentLink rejects non-string sha without touching the filesystem', async () => {
  const { rtd, cleanup } = await setup();
  try {
    await mkdir(join(rtd, 'releases', 'abc1234'));
    for (const sha of [null, undefined, 0, 42, 1.5, { sha: 'abc1234' }, ['abc1234']]) {
      await rejectsRelease(replaceCurrentLink(rtd, sha), /malformed/);
    }
    await assert.equal((await readdir(rtd)).includes('current'), false);
    await assertNoTempLinks(rtd);
  } finally { await cleanup(); }
});

test('replaceCurrentLink rejects missing release without clobbering existing current', async () => {
  const { rtd, cleanup } = await setup();
  try {
    await mkdir(join(rtd, 'releases', 'abc1234'));
    await replaceCurrentLink(rtd, 'abc1234');

    await rejectsRelease(replaceCurrentLink(rtd, 'deadbeef'), /missing/);

    const current = await resolveCurrentRelease(rtd);
    assert.equal(current.sha, 'abc1234');
    await assertNoTempLinks(rtd);
  } finally { await cleanup(); }
});

test('replaceCurrentLink rejects non-directory release without clobbering existing current', async () => {
  const { rtd, cleanup } = await setup();
  try {
    await mkdir(join(rtd, 'releases', 'abc1234'));
    await replaceCurrentLink(rtd, 'abc1234');
    await writeFile(join(rtd, 'releases', 'deadbeef'), 'not a dir');

    await rejectsRelease(replaceCurrentLink(rtd, 'deadbeef'), /not a directory/);

    const current = await resolveCurrentRelease(rtd);
    assert.equal(current.sha, 'abc1234');
    await assertNoTempLinks(rtd);
  } finally { await cleanup(); }
});

test('replaceCurrentLink rejects release resolving outside releases without clobbering current', async () => {
  const { rtd, cleanup } = await setup();
  try {
    await mkdir(join(rtd, 'releases', 'abc1234'));
    await replaceCurrentLink(rtd, 'abc1234');
    const outside = join(rtd, '..', 'outside-target');
    await mkdir(outside, { recursive: true });
    await symlink(outside, join(rtd, 'releases', 'deadbeef'));

    await rejectsRelease(replaceCurrentLink(rtd, 'deadbeef'), /resolves outside releases/);

    const current = await resolveCurrentRelease(rtd);
    assert.equal(current.sha, 'abc1234');
    await assertNoTempLinks(rtd);
  } finally { await cleanup(); }
});

test('replaceCurrentLink rejects non-symlink current without leaving temp links', async () => {
  const { rtd, cleanup } = await setup();
  try {
    await mkdir(join(rtd, 'releases', 'abc1234'));
    await mkdir(join(rtd, 'current'));

    await rejectsRelease(replaceCurrentLink(rtd, 'abc1234'), /not a symlink/);
    await assertNoTempLinks(rtd);
  } finally { await cleanup(); }
});
