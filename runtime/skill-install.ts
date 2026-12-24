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

export const SHIPPED: Readonly<{ thinDir: string; agentsDir: string; solostewardDir: string }> = Object.freeze({
  thinDir: fileURLToPath(new URL('../.agents/skills/roundtable-work/', import.meta.url)),
  agentsDir: fileURLToPath(new URL('../.agents/skills/roundtable-work/agents/claude/', import.meta.url)),
  solostewardDir: fileURLToPath(new URL('../.agents/skills/solosteward/', import.meta.url)),
});

interface SkillManifest {
  version: number;
  files: string[];
  dirs: string[];
}

const unique = (list: string[]): string[] => [...new Set(list)];

function describe(value: unknown): string {
  if (typeof value === 'string') return JSON.stringify(value);
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'array';
  if (typeof value === 'symbol') return value.toString();
  return typeof value;
}

function isBlankOrNul(value: string): boolean {
  return value.trim().length === 0 || value.includes('\0');
}

// Directories that do not exist yet, outermost first; uninstall removes them innermost first if they are empty.
export function missingDirs(dir: unknown, exists: (path: string) => boolean = existsSync): string[] {
  if (typeof dir !== 'string' || isBlankOrNul(dir)) return [];
  const out: string[] = [];
  for (let d = dir; !exists(d); ) {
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

function assertPlainOptions(name: string, options: unknown): asserts options is Record<string, unknown> {
  if (typeof options !== 'object' || options === null || Array.isArray(options)) {
    throw new TypeError(`${name} options must be a non-null object, got ${describe(options)}`);
  }
}

function assertThinDir(value: unknown): asserts value is string {
  if (typeof value !== 'string' || isBlankOrNul(value)) {
    throw new TypeError(`shipped.thinDir must be a non-empty string without NUL bytes, got ${describe(value)}`);
  }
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
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw err;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err: unknown) {
    throw new Error(`malformed skill install manifest in ${manifestPath}: ${(err as Error).message}`);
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
    throw new Error(`invalid manifest entry ${JSON.stringify(entry)}: must be a non-empty relative path inside ${root}`);
  }
  const target = resolve(root, entry);
  const rel = relative(root, target);
  if (!rel || rel === '.' || rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
    throw new Error(`manifest entry ${JSON.stringify(entry)} escapes skillRoot ${root}`);
  }
  return target;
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
  assertPlainOptions('installSkill', options);
  const skillRoot = assertValidSkillRoot(options.skillRoot);
  const withAgents = Boolean(options.withAgents);
  const shipped = (options.shipped === undefined ? SHIPPED : options.shipped) as {
    thinDir?: unknown;
    agentsDir: string;
    solostewardDir?: string;
  } | null;
  if (typeof shipped !== 'object' || shipped === null) {
    throw new TypeError(`shipped.thinDir must be a non-empty string without NUL bytes, got ${describe(shipped)}`);
  }
  assertThinDir(shipped.thinDir);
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
  const thin = await listFiles(shipped.thinDir);
  for (const base of ['.claude/skills', '.agents/skills']) {
    for (const file of thin) await put(join(shipped.thinDir, file), join(skillRoot, base, SKILL, file));
  }
  if (shipped.solostewardDir && existsSync(shipped.solostewardDir)) {
    const primary = await listFiles(shipped.solostewardDir);
    for (const base of ['.claude/skills', '.agents/skills']) {
      for (const file of primary) await put(join(shipped.solostewardDir, file), join(skillRoot, base, PRIMARY_SKILL, file));
    }
  }
  if (withAgents && existsSync(shipped.agentsDir)) {
    for (const file of (await readdir(shipped.agentsDir)).filter((name) => /^rt-.*\.md$/.test(name))) {
      await put(join(shipped.agentsDir, file), join(skillRoot, '.claude/agents', file));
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
  assertPlainOptions('uninstallSkill', options);
  const skillRoot = assertValidSkillRoot(options.skillRoot);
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
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
    }
  }
  for (const dir of dirs) {
    await rmdir(dir).catch((err: unknown) => {
      if (!['ENOTEMPTY', 'ENOENT'].includes((err as NodeJS.ErrnoException).code ?? '')) throw err;
    });
  }
  return { written: [], removed };
}
