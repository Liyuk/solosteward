import { access, mkdtemp, rm, stat, writeFile } from 'node:fs/promises';
import { constants } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';

const SOLOSTEWARD_GIT_NAME = 'solosteward';
const SOLOSTEWARD_GIT_EMAIL = 'solosteward@users.noreply.github.com';

const FORBIDDEN_ENV_EXACT = new Set([
  'GH_TOKEN',
  'GITHUB_TOKEN',
  'GH_ENTERPRISE_TOKEN',
  'GITHUB_ENTERPRISE_TOKEN',
  'GH_HOST',
  'GH_CONFIG_DIR',
  'SSH_AUTH_SOCK',
  'GIT_ASKPASS',
  'SSH_ASKPASS',
]);

/** Keys isolatedChildEnv overwrites. Parent case-variants must not survive beside them. */
const ISOLATED_ENV_KEYS = [
  'GH_CONFIG_DIR',
  'GIT_CONFIG_NOSYSTEM',
  'GIT_CONFIG_GLOBAL',
  'GIT_TERMINAL_PROMPT',
  'GIT_AUTHOR_NAME',
  'GIT_AUTHOR_EMAIL',
  'GIT_COMMITTER_NAME',
  'GIT_COMMITTER_EMAIL',
] as const;

/**
 * Dictionaries we will copy own enumerable string keys from.
 * Arrays, dates, regexes, maps, boxed primitives, functions, and other non-objects are not.
 * Custom prototypes are accepted so inherited keys can be ignored instead of rejecting the bag.
 * `process.env` is accepted by identity; its prototype is not `Object.prototype`.
 */
function isEnvRecord(value: unknown): value is object {
  if (value === process.env) return true;
  if (typeof value !== 'object' || value === null) return false;
  try {
    if (Array.isArray(value)) return false;
    if (value instanceof Date || value instanceof RegExp || value instanceof Map) return false;
    const tag = Object.prototype.toString.call(value);
    if (
      tag === '[object String]'
      || tag === '[object Number]'
      || tag === '[object Boolean]'
      || tag === '[object BigInt]'
    ) return false;
    const proto = Object.getPrototypeOf(value);
    if (proto === Object.prototype || proto === null || proto === Object.getPrototypeOf(process.env)) return true;
    // Class instances are non-plain. `Object.create(dictionary)` still has constructor Object.
    const ctor = (proto as { constructor?: unknown }).constructor;
    if (typeof ctor === 'function' && ctor !== Object) return false;
  } catch {
    // A throwing inspector must not hide Proxy ownKeys failures.
    return true;
  }
  return true;
}

function isForbiddenEnvKey(key: string): boolean {
  const upper = key.toUpperCase();
  if (FORBIDDEN_ENV_EXACT.has(upper)) return true;
  if (upper.startsWith('GH_') || upper.startsWith('GITHUB_')) return true;
  if (upper.endsWith('_TOKEN')) return true;
  return false;
}

function isUnsafeEnvKey(key: string): boolean {
  return key.length === 0 || key === '__proto__' || key.includes('\0') || key.includes('=');
}

function defineEnv(out: NodeJS.ProcessEnv, key: string, value: string): void {
  Object.defineProperty(out, key, {
    value,
    enumerable: true,
    writable: true,
    configurable: true,
  });
}

/** Own read. A throwing getter is skipped, never an unhandled TypeError. */
function readOwn(record: object, key: string): unknown {
  try {
    if (!Object.hasOwn(record, key)) return undefined;
    return (record as Record<string, unknown>)[key];
  } catch {
    return undefined;
  }
}

export function spawnChildEnv(env?: unknown): NodeJS.ProcessEnv {
  const source = arguments.length === 0 ? process.env : env;
  if (!isEnvRecord(source)) return {};
  // Object.keys / Proxy ownKeys failures must propagate so isolatedChildEnv can clean up.
  const keys = Object.keys(source);
  const out: NodeJS.ProcessEnv = {};
  for (const key of keys) {
    if (isUnsafeEnvKey(key) || isForbiddenEnvKey(key)) continue;
    const value = readOwn(source, key);
    if (typeof value !== 'string') continue;
    defineEnv(out, key, value);
  }
  return out;
}

function withoutCaseVariants(env: NodeJS.ProcessEnv, names: readonly string[]): NodeJS.ProcessEnv {
  const blocked = new Set(names.map((name) => name.toUpperCase()));
  const out: NodeJS.ProcessEnv = {};
  for (const key of Object.keys(env)) {
    if (isUnsafeEnvKey(key) || blocked.has(key.toUpperCase())) continue;
    const value = env[key];
    if (typeof value !== 'string') continue;
    defineEnv(out, key, value);
  }
  return out;
}

function removeDir(dir: string): Promise<void> {
  return rm(dir, { recursive: true, force: true });
}

export async function isolatedChildEnv(
  parentEnv?: unknown,
): Promise<{ env: NodeJS.ProcessEnv; cleanup: () => Promise<void> }> {
  const source = arguments.length === 0 ? process.env : parentEnv;
  let ghConfigDir: string | undefined;
  let gitConfigDir: string | undefined;
  try {
    ghConfigDir = await mkdtemp(join(tmpdir(), 'rt-gh-config-'));
    gitConfigDir = await mkdtemp(join(tmpdir(), 'rt-git-config-'));
    const gitConfigGlobal = join(gitConfigDir, 'gitconfig');
    await writeFile(gitConfigGlobal, '', 'utf8');
    const createdGhConfigDir = ghConfigDir;
    const createdGitConfigDir = gitConfigDir;
    const env = withoutCaseVariants(spawnChildEnv(source), ISOLATED_ENV_KEYS);
    defineEnv(env, 'GH_CONFIG_DIR', createdGhConfigDir);
    defineEnv(env, 'GIT_CONFIG_NOSYSTEM', '1');
    defineEnv(env, 'GIT_CONFIG_GLOBAL', gitConfigGlobal);
    defineEnv(env, 'GIT_TERMINAL_PROMPT', '0');
    defineEnv(env, 'GIT_AUTHOR_NAME', SOLOSTEWARD_GIT_NAME);
    defineEnv(env, 'GIT_AUTHOR_EMAIL', SOLOSTEWARD_GIT_EMAIL);
    defineEnv(env, 'GIT_COMMITTER_NAME', SOLOSTEWARD_GIT_NAME);
    defineEnv(env, 'GIT_COMMITTER_EMAIL', SOLOSTEWARD_GIT_EMAIL);
    let pending: Promise<void> | undefined;
    return {
      env,
      cleanup: () => {
        if (!pending) {
          pending = Promise.allSettled([
            removeDir(createdGhConfigDir),
            removeDir(createdGitConfigDir),
          ]).then((results) => {
            const failure = results.find((result) => result.status === 'rejected');
            if (failure?.status === 'rejected') {
              pending = undefined;
              throw failure.reason;
            }
          });
        }
        return pending;
      },
    };
  } catch (error) {
    await Promise.allSettled([
      ghConfigDir ? removeDir(ghConfigDir) : Promise.resolve(),
      gitConfigDir ? removeDir(gitConfigDir) : Promise.resolve(),
    ]);
    throw error;
  }
}

function readIndex(dirs: unknown[], index: number): unknown {
  const key = String(index);
  try {
    if (!Object.hasOwn(dirs, key)) return undefined;
  } catch {
    return undefined;
  }
  try {
    return dirs[index];
  } catch {
    return undefined;
  }
}

export async function executableOnPath(name: unknown, dirs: unknown): Promise<boolean> {
  if (typeof name !== 'string') return false;
  if (!name.trim()) return false;
  if (name === '.' || name === '..') return false;
  if (name.includes('/') || name.includes('\\') || name.includes('\0')) return false;
  if (!Array.isArray(dirs)) return false;
  let length: unknown;
  try {
    length = dirs.length;
  } catch {
    return false;
  }
  if (typeof length !== 'number' || !Number.isInteger(length) || length < 0) return false;
  for (let i = 0; i < length; i += 1) {
    const dir = readIndex(dirs, i);
    if (typeof dir !== 'string' || dir.includes('\0') || !dir.trim()) continue;
    const file = join(dir, name);
    try {
      const st = await stat(file);
      if (!st.isFile()) continue;
      await access(file, constants.X_OK);
      return true;
    } catch {
      /* try next PATH entry */
    }
  }
  return false;
}

export function splitPath(pathEnv?: unknown): string[] {
  if (typeof pathEnv !== 'string') return [];
  return pathEnv.split(delimiter).filter((entry) => entry.trim().length > 0 && !entry.includes('\0'));
}
