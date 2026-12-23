import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, parse, resolve } from 'node:path';
import { PathEscapeError, assertSafeId, createConfinement } from '../../runtime/paths.ts';

const setup = async (t) => {
  const base = await mkdtemp(join(tmpdir(), 'rt-paths-'));
  const workRoot = join(base, 'work');
  const outside = join(base, 'outside');
  await mkdir(workRoot, { recursive: true });
  await mkdir(outside, { recursive: true });
  t.after(() => rm(base, { recursive: true, force: true }));
  return { base, workRoot, outside };
};

test('createConfinement rejects non-directory workRoot with TypeError', async (t) => {
  const { base } = await setup(t);
  const filePath = join(base, 'not-a-dir.txt');
  const linkToFile = join(base, 'link-to-file');
  await writeFile(filePath, 'hello');
  await symlink(filePath, linkToFile);

  await assert.rejects(() => createConfinement(filePath), TypeError);
  await assert.rejects(() => createConfinement(linkToFile), TypeError);
  await assert.rejects(() => createConfinement(''), TypeError);
  await assert.rejects(() => createConfinement(parse(base).root), TypeError);
});

test('confinement.resolve resolves valid paths and rejects escapes and invalid segments', async (t) => {
  const { workRoot, outside } = await setup(t);
  const confinement = await createConfinement(workRoot);

  assert.equal(await confinement.resolve('sub', 'file.txt'), resolve(workRoot, 'sub', 'file.txt'));
  assert.equal(await confinement.resolve(join(workRoot, 'single.txt')), resolve(workRoot, 'single.txt'));

  await assert.rejects(() => confinement.resolve('..', 'escape.txt'), PathEscapeError);
  await assert.rejects(() => confinement.resolve(join(outside, 'file.txt')), PathEscapeError);
  await assert.rejects(() => confinement.resolve(''), PathEscapeError);
  await assert.rejects(() => confinement.resolve('a\0b'), PathEscapeError);
});

test('confinement.resolve rejects any absolute segment when parts.length > 1', async (t) => {
  const { workRoot, outside } = await setup(t);
  const confinement = await createConfinement(workRoot);

  await assert.rejects(() => confinement.resolve('sub', join(workRoot, 'other')), PathEscapeError);
  await assert.rejects(() => confinement.resolve(workRoot, 'other'), PathEscapeError);
  await assert.rejects(() => confinement.resolve('a', 'b', join(workRoot, 'c')), PathEscapeError);
  await assert.rejects(() => confinement.resolve('sub', join(outside, 'other')), PathEscapeError);
});

test('confinement.resolve rejects symlink escapes and dangling symlinks', async (t) => {
  const { workRoot, outside } = await setup(t);
  const confinement = await createConfinement(workRoot);

  await mkdir(join(workRoot, 'real-dir'));
  await writeFile(join(workRoot, 'real-dir', 'ok.txt'), 'ok');
  await symlink(join(workRoot, 'real-dir'), join(workRoot, 'in-link'));
  await symlink(outside, join(workRoot, 'out-link'));
  await symlink(join(workRoot, 'does-not-exist'), join(workRoot, 'dangling-link'));

  assert.equal(await confinement.resolve('in-link', 'ok.txt'), resolve(workRoot, 'in-link', 'ok.txt'));
  await assert.rejects(() => confinement.resolve('out-link', 'secret.txt'), PathEscapeError);
  await assert.rejects(() => confinement.resolve('out-link', 'nested', 'new.txt'), PathEscapeError);
  await assert.rejects(() => confinement.resolve('dangling-link', 'child.txt'), PathEscapeError);
});

test('assertSafeId accepts valid strings and non-negative safe integers', () => {
  assert.equal(assertSafeId('abc'), 'abc');
  assert.equal(assertSafeId('issue_123-a.b'), 'issue_123-a.b');
  assert.equal(assertSafeId('a'.repeat(64)), 'a'.repeat(64));
  assert.equal(assertSafeId(0), '0');
  assert.equal(assertSafeId(42), '42');
  assert.equal(assertSafeId(Number.MAX_SAFE_INTEGER), String(Number.MAX_SAFE_INTEGER));
});

test('assertSafeId throws PathEscapeError for non-strings, invalid numbers, and unsafe strings', () => {
  const invalidValues = [
    null,
    undefined,
    true,
    false,
    {},
    [],
    Object.create(null),
    Symbol('x'),
    1n,
    NaN,
    Infinity,
    -Infinity,
    -1,
    -100,
    1.5,
    0.1,
    Number.MAX_SAFE_INTEGER + 1,
    '',
    '../x',
    'a..b',
    '.hidden',
    '-lead',
    'a/b',
    'a'.repeat(65),
  ];

  for (const value of invalidValues) {
    assert.throws(() => assertSafeId(value), PathEscapeError, `Expected PathEscapeError for ${String(typeof value)}`);
  }
});
