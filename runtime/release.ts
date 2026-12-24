import { randomUUID } from 'node:crypto';
import { lstat, realpath, rename, stat, symlink, unlink } from 'node:fs/promises';
import { join, relative, resolve } from 'node:path';

export class ReleaseError extends Error {
  code: string;

  constructor(message: string) {
    super(message);
    this.name = 'ReleaseError';
    this.code = 'RT_RELEASE_FAILED';
  }
}

export interface ResolvedRelease {
  sha: string;
  path: string;
}

function fail(reason: string): never { throw new ReleaseError(`${reason}; no work started`); }
const SHA = /^[0-9a-f]{7,40}$/;

const resolveBaseDir = (baseDir: string): string => {
  if (typeof baseDir !== 'string' || baseDir.includes('\0') || baseDir.trim() === '') {
    throw new TypeError('baseDir must be a non-empty string without NUL');
  }
  return resolve(baseDir.trim());
};

/** Resolve `<baseDir>/current` to `releases/<sha>`, failing closed. */
export async function resolveCurrentRelease(baseDir: string): Promise<ResolvedRelease> {
  const base = resolveBaseDir(baseDir);
  const current = join(base, 'current');
  let link;
  try {
    link = await lstat(current);
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') fail('current is missing or not a symlink');
    return fail(`cannot inspect current: ${err instanceof Error ? err.message : String(err)}`);
  }
  if (!link.isSymbolicLink()) fail('current is missing or not a symlink');
  const target = await realpath(current).catch(() => fail('current is dangling or unknown release'));
  const releases = await realpath(join(base, 'releases')).catch(() => fail('releases directory is missing'));
  const sha = relative(releases, target);
  if (!SHA.test(sha)) fail('current points outside releases or names a malformed sha');
  const targetStat = await stat(target).catch(() => null);
  if (!targetStat?.isDirectory()) fail('current release is not a directory');
  return { sha, path: target };
}

/** Fail unless `<baseDir>/current` is absent or already a symlink. */
export async function assertCurrentReplaceable(baseDir: string): Promise<void> {
  const base = resolveBaseDir(baseDir);
  let existing;
  try {
    existing = await lstat(join(base, 'current'));
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') return;
    return fail(`cannot inspect current: ${err instanceof Error ? err.message : String(err)}`);
  }
  if (!existing.isSymbolicLink()) fail('current exists and is not a symlink');
}

/** Atomically point `<baseDir>/current` at `releases/<sha>` and validate it. */
export async function replaceCurrentLink(baseDir: string, sha: string): Promise<ResolvedRelease> {
  const base = resolveBaseDir(baseDir);
  if (typeof sha !== 'string' || !SHA.test(sha)) fail('target sha is malformed');
  const releases = await realpath(join(base, 'releases')).catch(() => fail('releases directory is missing'));
  const releasePath = join(base, 'releases', sha);
  const target = await realpath(releasePath).catch(() => fail('target release is missing'));
  if (relative(releases, target) !== sha) fail('target release resolves outside releases');
  const targetStat = await stat(target).catch(() => null);
  if (!targetStat?.isDirectory()) fail('target release is not a directory');
  await assertCurrentReplaceable(base);
  const current = join(base, 'current');
  const tmp = join(base, `current.tmp-${process.pid}-${randomUUID()}`);
  await symlink(releasePath, tmp);
  try {
    await rename(tmp, current);
  } catch (err) {
    await unlink(tmp).catch(() => {});
    throw err;
  }
  return resolveCurrentRelease(base);
}
