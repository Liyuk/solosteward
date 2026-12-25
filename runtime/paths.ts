import { lstat, realpath, open, mkdir } from 'node:fs/promises';
import type { FileHandle } from 'node:fs/promises';
import { constants } from 'node:fs';
import { basename, dirname, isAbsolute, parse, relative, resolve, sep } from 'node:path';

/** Error messages must be strings. Symbol and null-prototype values throw inside `Error`. */
function coerceErrorMessage(message: unknown): string {
  if (typeof message === 'string') return message;
  if (message === undefined) return '';
  return describe(message);
}

/** Format untrusted values, including Symbol and null-prototype objects, without throwing. */
function describe(value: unknown): string {
  if (typeof value === 'string') return value.includes('\0') ? value.split('\0').join('\\0') : value;
  if (value === undefined) return 'undefined';
  if (value === null) return 'null';
  if (typeof value === 'symbol') {
    try {
      return Symbol.prototype.toString.call(value);
    } catch {
      return 'Symbol()';
    }
  }
  if (typeof value === 'number') {
    if (Number.isNaN(value)) return 'NaN';
    if (value === Infinity) return 'Infinity';
    if (value === -Infinity) return '-Infinity';
    return String(value);
  }
  if (typeof value === 'boolean' || typeof value === 'bigint') {
    try {
      return String(value);
    } catch {
      return typeof value;
    }
  }
  if (typeof value === 'function') return '[function]';
  try {
    return Object.prototype.toString.call(value);
  } catch {
    return 'unknown';
  }
}

function segmentDiagnostic(part: unknown): string {
  if (typeof part === 'string') {
    try {
      return JSON.stringify(part);
    } catch {
      return describe(part);
    }
  }
  return describe(part);
}

/** Plain objects and `Object.create(null)` dictionaries. Arrays, dates, and class instances are not. */
function isOptionRecord(value: unknown): value is object {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  try {
    const proto = Object.getPrototypeOf(value);
    return proto === Object.prototype || proto === null;
  } catch {
    return false;
  }
}

/** Own-property read. A throwing getter is a failed read, never an unhandled TypeError. */
function readOwn(record: object, key: string): { present: boolean; value: unknown; threw: boolean } {
  try {
    if (!Object.hasOwn(record, key)) return { present: false, value: undefined, threw: false };
    return { present: true, value: (record as Record<string, unknown>)[key], threw: false };
  } catch {
    return { present: false, value: undefined, threw: true };
  }
}

/** Node system errors, nullish throws, and throwing `code` getters must not raise TypeError here. */
function errnoCode(err: unknown): string | undefined {
  try {
    if (err === null || typeof err !== 'object') return undefined;
    const code = (err as { code?: unknown }).code;
    return typeof code === 'string' ? code : undefined;
  } catch {
    return undefined;
  }
}

type MkdirFn = (path: string) => Promise<unknown> | unknown;

function assertWithParentCall(fn: unknown, options: unknown): { create: boolean; mkdirFn: MkdirFn } {
  if (typeof fn !== 'function') {
    throw new TypeError(`withParent callback must be a function (${describe(fn)})`);
  }
  if (options == null) return { create: false, mkdirFn: mkdir };
  if (!isOptionRecord(options)) {
    throw new TypeError(`withParent options must be a plain object (${describe(options)})`);
  }
  const create = readOwn(options, 'create');
  if (create.threw || (create.present && typeof create.value !== 'boolean')) {
    throw new TypeError(`withParent options.create must be a boolean (${describe(create.value)})`);
  }
  const fs = readOwn(options, 'fs');
  if (fs.threw || (fs.present && !isOptionRecord(fs.value))) {
    throw new TypeError(`withParent options.fs must be a plain object (${describe(fs.value)})`);
  }
  const createFlag = create.present && create.value === true;
  if (!fs.present) return { create: createFlag, mkdirFn: mkdir };
  const mkdirOption = readOwn(fs.value as object, 'mkdir');
  if (mkdirOption.threw || (mkdirOption.present && typeof mkdirOption.value !== 'function')) {
    throw new TypeError(`withParent options.fs.mkdir must be a function (${describe(mkdirOption.value)})`);
  }
  const mkdirFn = mkdirOption.present ? (mkdirOption.value as MkdirFn).bind(fs.value) : mkdir;
  return { create: createFlag, mkdirFn };
}

async function closeHandles(handles: FileHandle[]): Promise<unknown> {
  let closeError: unknown;
  let sawCloseError = false;
  for (let i = handles.length - 1; i >= 0; i -= 1) {
    try {
      await handles[i].close();
    } catch (err) {
      if (!sawCloseError) {
        sawCloseError = true;
        closeError = err;
      }
    }
  }
  return sawCloseError ? closeError : undefined;
}

export class PathEscapeError extends Error {
  code: string;

  constructor(message?: unknown) {
    super(coerceErrorMessage(message));
    this.name = 'PathEscapeError';
    this.code = 'RT_PATH_ESCAPE';
  }
}

export interface Confinement {
  root: string;
  realRoot: string;
  resolve(...parts: string[]): Promise<string>;
  withParent<T>(
    path: string,
    fn: (dir: string, base: string) => Promise<T> | T,
    options?: { create?: boolean; fs?: { mkdir: typeof mkdir } } | null,
  ): Promise<T>;
}

const within = (root: string, path: string): boolean => path === root || path.startsWith(root + sep);

/**
 * Create a resolver that confines every path to `workRoot`.
 * Rejects `..` escapes, absolute paths outside the root, symlink escapes
 * (checked with realpath on the deepest existing ancestor) and dangling symlinks.
 * The work root itself must already exist.
 */
export async function createConfinement(workRoot: string): Promise<Confinement> {
  if (typeof workRoot !== 'string' || workRoot.trim() === '' || workRoot.includes('\0')) throw new TypeError('workRoot must be a non-empty string');
  const lexicalRoot = resolve(workRoot);
  const realRoot = await realpath(lexicalRoot);
  const rootStat = await lstat(realRoot);
  if (!rootStat.isDirectory()) throw new TypeError(`workRoot must be a directory: ${workRoot}`);
  // A filesystem root would make every path "inside" (and `root + sep` is `//`): refuse it up front.
  for (const root of [lexicalRoot, realRoot]) {
    if (root === parse(root).root) throw new TypeError(`workRoot must not be a filesystem root: ${root}`);
  }

  async function resolveInside(...parts: string[]): Promise<string> {
    for (const part of parts) {
      if (typeof part !== 'string' || part === '' || part.includes('\0')) {
        throw new PathEscapeError(`Invalid path segment: ${segmentDiagnostic(part)}`);
      }
    }
    if (parts.length > 1 && parts.some((part) => isAbsolute(part))) {
      throw new PathEscapeError(`Absolute path segment not allowed with multiple segments: ${parts.join('/')}`);
    }
    const lexical = parts.length === 1 && isAbsolute(parts[0]) ? resolve(parts[0]) : resolve(lexicalRoot, ...parts);
    if (!within(lexicalRoot, lexical)) throw new PathEscapeError(`Path escapes the work root: ${parts.join('/')}`);

    // Resolve symlinks on the deepest existing ancestor, then re-attach the missing tail.
    let current = lexical;
    const tail: string[] = [];
    let retries = 0;
    for (;;) {
      try {
        const real = await realpath(current);
        const full = resolve(real, ...tail.reverse());
        if (!within(realRoot, full)) throw new PathEscapeError(`Symlink escapes the work root: ${parts.join('/')}`);
        return lexical;
      } catch (err: unknown) {
        if (err instanceof PathEscapeError) throw err;
        const code = errnoCode(err);
        if (code !== 'ENOENT' && code !== 'ENOTDIR') throw err;
      }
      try {
        const entry = await lstat(current);
        if (entry.isSymbolicLink()) throw new PathEscapeError(`Dangling symlink under the work root: ${parts.join('/')}`);
        if (++retries > 8) throw new PathEscapeError(`Unable to resolve unstable path under the work root: ${parts.join('/')}`);
        continue;
      } catch (err: unknown) {
        if (err instanceof PathEscapeError) throw err;
        const code = errnoCode(err);
        if (code !== 'ENOENT' && code !== 'ENOTDIR') throw err;
      }
      const parent = resolve(current, '..');
      if (parent === current) throw new PathEscapeError(`No existing ancestor for: ${parts.join('/')}`);
      retries = 0;
      tail.push(basename(current));
      current = parent;
    }
  }

  async function resolveCall(receiver: unknown, path: string): Promise<string> {
    let resolveFn: ((...parts: string[]) => Promise<string>) | undefined;
    try {
      if (receiver !== null && receiver !== undefined && typeof (receiver as Confinement).resolve === 'function') {
        resolveFn = (receiver as Confinement).resolve;
      }
    } catch {
      resolveFn = undefined;
    }
    if (resolveFn) return resolveFn.call(receiver, path);
    return resolveInside(path);
  }

  // Linux supports fd-relative pathname traversal through procfs. Node has no
  // openat or F_GETPATH binding on Darwin: its fallback verifies the pinned
  // directory against its real pathname before and after each operation. This
  // detects replacement but cannot prevent a transient pathname swap during an
  // operation; a native fd-relative primitive is needed to close that race.
  async function withParent<T>(
    this: Confinement,
    path: string,
    fn: (dir: string, base: string) => Promise<T> | T,
    options?: { create?: boolean; fs?: { mkdir: typeof mkdir } } | null,
  ): Promise<T> {
    const { create, mkdirFn } = assertWithParentCall(fn, options);
    const lexical = await resolveCall(this, path);
    if (lexical === lexicalRoot) throw new PathEscapeError(`Cannot access parent of work root: ${path}`);
    const components = relative(lexicalRoot, dirname(lexical)).split(sep).filter(Boolean);
    if (components.includes('..')) throw new PathEscapeError(`Parent path escapes work root: ${path}`);
    const handles: FileHandle[] = [];
    let failed = false;
    try {
      const rootHandle = await open(realRoot, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
      handles.push(rootHandle);
      const stat = await rootHandle.stat();
      if (stat.dev !== rootStat.dev || stat.ino !== rootStat.ino) throw new PathEscapeError('Work root changed');
      let parentPath = realRoot;
      const verifyParent = async (handle: FileHandle, targetPath: string): Promise<void> => {
        const [pinned, actual] = await Promise.all([handle.stat(), lstat(targetPath)]);
        if (!actual.isDirectory() || pinned.dev !== actual.dev || pinned.ino !== actual.ino) {
          throw new PathEscapeError('Pinned parent changed');
        }
      };
      const linux = process.platform === 'linux';
      for (const component of components) {
        const parent = handles.at(-1)!;
        if (!linux) await verifyParent(parent, parentPath);
        const anchor = linux ? `/proc/self/fd/${parent.fd}` : parentPath;
        const next = `${anchor}/${component}`;
        if (create) {
          try { await mkdirFn(next); }
          catch (err: unknown) { if (errnoCode(err) !== 'EEXIST') throw err; }
        }
        if (!linux) await verifyParent(parent, parentPath);
        try { handles.push(await open(next, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW)); }
        catch (err: unknown) {
          const code = errnoCode(err);
          if (code === 'ELOOP' || code === 'ENOTDIR') throw new PathEscapeError('Symlink or non-directory in confined path');
          throw err;
        }
        if (!linux) {
          await verifyParent(parent, parentPath);
          parentPath = await realpath(next);
          if (!within(realRoot, parentPath)) throw new PathEscapeError('Parent escaped work root');
          await verifyParent(handles.at(-1)!, parentPath);
        }
      }
      const parent = handles.at(-1)!;
      if (!linux) await verifyParent(parent, parentPath);
      try {
        return await fn(linux ? `/proc/self/fd/${parent.fd}` : parentPath, basename(lexical));
      } finally {
        if (!linux) await verifyParent(parent, parentPath);
      }
    } catch (err) {
      failed = true;
      throw err;
    } finally {
      const closeError = await closeHandles(handles);
      if (!failed && closeError !== undefined) throw closeError;
    }
  }

  return { root: lexicalRoot, realRoot, resolve: resolveInside, withParent };
}

const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

/** Issue ids become file names, so only a conservative character set is allowed. */
export function assertSafeId(id: unknown): string {
  if (typeof id === 'number') {
    if (!Number.isSafeInteger(id) || id < 0) throw new PathEscapeError(`Unsafe id: ${id}`);
    return String(id);
  }
  if (typeof id !== 'string') throw new PathEscapeError(`Unsafe id type: ${typeof id}`);
  if (!SAFE_ID.test(id) || id.includes('..')) throw new PathEscapeError(`Unsafe id: ${JSON.stringify(id)}`);
  return id;
}
