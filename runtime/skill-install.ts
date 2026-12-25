import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { copyFile, mkdir, readFile, readdir, rename, rm, rmdir, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { IN_REPO_DIR } from './project-paths.ts';

const SKILL = 'roundtable-work';
const PRIMARY_SKILL = 'solosteward';
// The manifest name is fixed by the skill install contract: `<IN_REPO_DIR>-manifest.json`.
const MANIFEST = `${IN_REPO_DIR}-manifest.json`;
const MANIFEST_REL = join('.claude/skills', SKILL, MANIFEST);

// Null prototype so inherited keys (`toString`, `constructor`) cannot resolve as shipped paths.
export const SHIPPED: Readonly<{ thinDir: string; agentsDir: string; solostewardDir: string }> = Object.freeze(
  Object.assign(Object.create(null), {
    thinDir: fileURLToPath(new URL('../.agents/skills/roundtable-work/', import.meta.url)),
    agentsDir: fileURLToPath(new URL('../.agents/skills/roundtable-work/agents/claude/', import.meta.url)),
    solostewardDir: fileURLToPath(new URL('../.agents/skills/solosteward/', import.meta.url)),
  }),
);

interface SkillManifest {
  version: number;
  files: string[];
  dirs: string[];
}

const unique = (list: string[]): string[] => [...new Set(list)];

/** Format untrusted values, including Symbol and null-prototype objects, without throwing. */
function describe(value: unknown): string {
  try {
    if (typeof value === 'string') return JSON.stringify(value);
    if (typeof value === 'symbol') return Symbol.prototype.toString.call(value);
    if (value === null) return 'null';
    if (value === undefined) return 'undefined';
    if (Array.isArray(value)) return 'array';
    if (typeof value === 'number') {
      if (Number.isNaN(value)) return 'NaN';
      if (value === Infinity) return 'Infinity';
      if (value === -Infinity) return '-Infinity';
      return String(value);
    }
    if (typeof value === 'boolean' || typeof value === 'bigint') return String(value);
    if (typeof value === 'function') return '[function]';
    return Object.prototype.toString.call(value);
  } catch {
    return 'unknown';
  }
}

function isBlankOrNul(value: string): boolean {
  return value.trim().length === 0 || value.includes('\0');
}

/** Plain objects and null-prototype dictionaries. Arrays, Date, Map, and RegExp are not plain. */
function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  try {
    const proto = Object.getPrototypeOf(value);
    return proto === Object.prototype || proto === null;
  } catch {
    return false;
  }
}

function assertPlainObject(value: unknown, label: string): Record<string, unknown> {
  if (!isPlainObject(value)) {
    throw new TypeError(`${label} must be a plain object, got ${describe(value)}`);
  }
  return value;
}

/** Own-property read. A throwing getter becomes a clear TypeError, never an unhandled throw. */
function readOwn(record: object, key: string): unknown {
  try {
    if (!Object.hasOwn(record, key)) return undefined;
    return (record as Record<string, unknown>)[key];
  } catch (err) {
    throw new TypeError(`${key} is malformed (${describe(err)})`);
  }
}

function assertPathString(value: unknown, label: string): string {
  if (typeof value !== 'string' || isBlankOrNul(value)) {
    throw new TypeError(`${label} must be a non-empty string without NUL bytes, got ${describe(value)}`);
  }
  return value.trim();
}

function optionalPath(value: unknown, label: string): string | undefined {
  if (value === undefined) return undefined;
  return assertPathString(value, label);
}

/** Reads `.code` only from non-null objects so a null, primitive, or Symbol throw cannot become a TypeError. */
function errnoCode(err: unknown): string | undefined {
  if (err === null || typeof err !== 'object') return undefined;
  try {
    const code = (err as { code?: unknown }).code;
    return typeof code === 'string' ? code : undefined;
  } catch {
    return undefined;
  }
}

/** Reads `.message` without stringifying Symbol or invoking a throwing getter into an unhandled TypeError. */
function errorMessage(err: unknown): string {
  try {
    if (typeof err === 'string') return err;
    if (typeof err === 'symbol') return Symbol.prototype.toString.call(err);
    if (err !== null && typeof err === 'object') {
      const message = (err as { message?: unknown }).message;
      if (typeof message === 'string') return message;
    }
  } catch {
    return 'unknown error';
  }
  return describe(err);
}

function formatManifestEntry(entry: unknown): string {
  if (typeof entry === 'symbol') {
    try {
      return Symbol.prototype.toString.call(entry);
    } catch {
      return 'Symbol';
    }
  }
  try {
    const text = JSON.stringify(entry);
    if (typeof text === 'string') return text;
  } catch {
    // JSON.stringify returns undefined for Symbol and throws for circular values.
  }
  return describe(entry);
}

// Directories that do not exist yet, outermost first; uninstall removes them innermost first if they are empty.
export function missingDirs(dir: unknown, exists: (path: string) => boolean = existsSync): string[] {
  if (typeof exists !== 'function') {
    throw new TypeError(`exists callback must be a function, got ${describe(exists)}`);
  }
  if (typeof dir !== 'string' || isBlankOrNul(dir)) return [];
  const out: string[] = [];
  for (let d = dir.trim(); !exists(d); ) {
    out.unshift(d);
    const parent = dirname(d);
    if (parent === d) break;
    d = parent;
  }
  return out;
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === 'string');
}

function assertValidSkillRoot(skillRoot: unknown): string {
  if (typeof skillRoot !== 'string' || isBlankOrNul(skillRoot)) {
    throw new TypeError(`skillRoot must be a non-empty string without NUL bytes, got ${describe(skillRoot)}`);
  }
  return skillRoot.trim();
}

function positiveManifestVersion(value: unknown): number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : 1;
}

export async function readManifest(skillRoot: unknown): Promise<SkillManifest | null> {
  const root = assertValidSkillRoot(skillRoot);
  const manifestPath = join(root, MANIFEST_REL);
  let raw: string;
  try {
    raw = await readFile(manifestPath, 'utf8');
  } catch (err: unknown) {
    if (errnoCode(err) === 'ENOENT') return null;
    throw err;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err: unknown) {
    throw new Error(`malformed skill install manifest in ${manifestPath}: ${errorMessage(err)}`);
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new Error(`malformed skill install manifest in ${manifestPath}: expected JSON object`);
  }
  const obj = parsed as Record<string, unknown>;
  if (!isStringArray(obj.files) || !isStringArray(obj.dirs)) {
    throw new Error(`malformed skill install manifest in ${manifestPath}: expected string[] files and dirs`);
  }
  return {
    version: positiveManifestVersion(obj.version),
    files: obj.files,
    dirs: obj.dirs,
  };
}

function resolveConfinedPath(root: string, entry: unknown): string {
  if (typeof entry !== 'string' || isBlankOrNul(entry) || isAbsolute(entry)) {
    throw new Error(`invalid manifest entry ${formatManifestEntry(entry)}: must be a non-empty relative path inside ${root}`);
  }
  const target = resolve(root, entry);
  const rel = relative(root, target);
  if (!rel || rel === '.' || rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
    throw new Error(`manifest entry ${formatManifestEntry(entry)} escapes skillRoot ${root}`);
  }
  return target;
}

function shippedPaths(record: object, withAgents: boolean): {
  thinDir: string;
  solostewardDir?: string;
  agentsDir?: string;
} {
  const thinDir = assertPathString(readOwn(record, 'thinDir'), 'shipped.thinDir');
  const solostewardDir = optionalPath(readOwn(record, 'solostewardDir'), 'shipped.solostewardDir');
  const agentsRaw = readOwn(record, 'agentsDir');
  const agentsDir = withAgents || agentsRaw !== undefined
    ? assertPathString(agentsRaw, 'shipped.agentsDir')
    : undefined;
  return { thinDir, solostewardDir, agentsDir };
}

/**
 * Copies the compatibility `roundtable-work` skill and the canonical `solosteward` skill into
 * `<skillRoot>/.claude/skills/<name>` and `<skillRoot>/.agents/skills/<name>`,
 * and with `withAgents` the `rt-*.md` agents into `<skillRoot>/.claude/agents`. Writes nothing else. The manifest lists
 * every file and directory created so far, so uninstall removes exactly those.
 */
export async function installSkill(options: {
  skillRoot: string;
  withAgents?: boolean;
  shipped?: { thinDir: string; agentsDir: string; solostewardDir?: string };
}): Promise<{ written: string[]; removed: string[] }> {
  const record = assertPlainObject(options, 'installSkill options');
  const skillRoot = assertValidSkillRoot(readOwn(record, 'skillRoot'));
  const withAgents = Boolean(readOwn(record, 'withAgents'));
  const shippedValue = readOwn(record, 'shipped');
  const shipped = assertPlainObject(shippedValue === undefined ? SHIPPED : shippedValue, 'shipped');
  const { thinDir, solostewardDir, agentsDir } = shippedPaths(shipped, withAgents);
  const root = resolve(skillRoot);
  const prev = (await readManifest(skillRoot)) ?? { version: 1, files: [], dirs: [] };
  const written: string[] = [];
  const created: string[] = [];
  const ensureDir = async (dir: string): Promise<void> => {
    const resolvedDir = resolve(dir);
    for (const missing of missingDirs(resolvedDir, (p) => p === root || existsSync(p))) {
      const relPath = relative(root, missing);
      if (relPath && relPath !== '.' && relPath !== '..' && !relPath.startsWith(`..${sep}`) && !isAbsolute(relPath)) {
        created.push(missing);
      }
    }
    await mkdir(resolvedDir, { recursive: true });
  };
  const put = async (src: string, dst: string): Promise<void> => {
    await ensureDir(dirname(dst));
    await copyFile(src, dst);
    written.push(dst);
  };
  const listFiles = async (dir: string): Promise<string[]> =>
    (await readdir(dir, { recursive: true, withFileTypes: true }))
      .filter((entry) => entry.isFile())
      .map((entry) => relative(dir, join(entry.parentPath, entry.name)));
  const thin = await listFiles(thinDir);
  for (const base of ['.claude/skills', '.agents/skills']) {
    for (const file of thin) await put(join(thinDir, file), join(skillRoot, base, SKILL, file));
  }
  if (solostewardDir && existsSync(solostewardDir)) {
    const primary = await listFiles(solostewardDir);
    for (const base of ['.claude/skills', '.agents/skills']) {
      for (const file of primary) await put(join(solostewardDir, file), join(skillRoot, base, PRIMARY_SKILL, file));
    }
  }
  if (withAgents && agentsDir && existsSync(agentsDir)) {
    for (const file of (await readdir(agentsDir)).filter((name) => /^rt-.*\.md$/.test(name))) {
      await put(join(agentsDir, file), join(skillRoot, '.claude/agents', file));
    }
  }
  const manifestPath = join(skillRoot, MANIFEST_REL);
  await ensureDir(dirname(manifestPath));
  const rel = (path: string): string => relative(root, resolve(path));
  const manifest: SkillManifest = {
    version: 1,
    files: unique([...prev.files, ...written.map(rel), MANIFEST_REL]),
    dirs: unique([...prev.dirs, ...created.map(rel)]),
  };
  const tempPath = `${manifestPath}.tmp-${process.pid}-${randomBytes(8).toString('hex')}`;
  try {
    await writeFile(tempPath, `${JSON.stringify(manifest, null, 2)}\n`);
    await rename(tempPath, manifestPath);
  } catch (err) {
    await rm(tempPath, { force: true }).catch(() => {});
    throw err;
  }
  return { written: [...written, manifestPath], removed: [] };
}

/** Removes exactly the files the install manifest lists, then the empty directories the install created. */
export async function uninstallSkill(options: { skillRoot: string }): Promise<{ written: string[]; removed: string[] }> {
  const record = assertPlainObject(options, 'uninstallSkill options');
  const skillRoot = assertValidSkillRoot(readOwn(record, 'skillRoot'));
  const manifest = await readManifest(skillRoot);
  if (!manifest) throw new Error(`no solosteward skill install manifest in ${skillRoot}`);
  const root = resolve(skillRoot);
  const files = manifest.files.map((file) => resolveConfinedPath(root, file));
  const dirs = unique(manifest.dirs.map((dir) => resolveConfinedPath(root, dir))).sort(
    (a, b) => b.split(sep).length - a.split(sep).length,
  );
  const removed: string[] = [];
  for (const path of files) {
    try {
      await rm(path);
      removed.push(path);
    } catch (err: unknown) {
      if (errnoCode(err) !== 'ENOENT') throw err;
    }
  }
  for (const dir of dirs) {
    await rmdir(dir).catch((err: unknown) => {
      const code = errnoCode(err);
      if (code !== 'ENOTEMPTY' && code !== 'ENOENT') throw err;
    });
  }
  return { written: [], removed };
}
