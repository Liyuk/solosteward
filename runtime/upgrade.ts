/** Pin upgrade one-shot and rollback helpers — D14. */
import { access, mkdir, readdir, readFile, readlink, rename, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { constants, type Dirent } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { randomUUID } from 'node:crypto';

import { openInbox, type InboxHandle } from './inbox.ts';
import { runJournalStep, type Settings } from './pipeline.ts';
import type { ProcessSpawn, SpawnHandle } from './types.ts';
import { existsSync } from 'node:fs';

export const PACKAGE_BIN = 'bin/solosteward.ts';
export const CURRENT_LINK = 'current';
export const UPGRADE_RESTART_EXIT = 75;
export const STARTS_JOURNAL = 'starts.jsonl';
export const START_LIMIT_HOUR_MS = 3_600_000;
/** launchd has no StartLimitBurst; the 6th start within an hour triggers rollback. */
export const LAUNCHD_START_BURST = 5;
export const DEFAULT_KEEP_RECENT_RELEASES = 5;
const SHA_RELEASE_RE = /^[0-9a-f]{40}$/i;
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;

/** Format untrusted values, including Symbol, BigInt, and null-prototype objects, without throwing. */
function describe(value: unknown): string {
  try {
    if (typeof value === 'string') return value.includes('\0') ? value.split('\0').join('\\0') : value;
    if (typeof value === 'symbol') return Symbol.prototype.toString.call(value);
    if (value === null) return 'null';
    if (value === undefined) return 'undefined';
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

/** Format thrown values, including Symbol and null-prototype objects, without String(). */
function errorText(err: unknown): string {
  try {
    if (err instanceof Error) {
      const message = err.message;
      if (typeof message === 'string') {
        return message.includes('\0') ? message.split('\0').join('\\0') : message;
      }
      return describe(message);
    }
  } catch {
    return describe(err);
  }
  return describe(err);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** `process.env` is object-like but not a plain object. Arrays and collections are not env maps. */
function isEnvRecord(value: unknown): value is Record<string, unknown> {
  if (!isRecord(value)) return false;
  if (ArrayBuffer.isView(value)) return false;
  if (
    value instanceof Map
    || value instanceof Set
    || value instanceof WeakMap
    || value instanceof WeakSet
    || value instanceof Date
    || value instanceof RegExp
    || value instanceof Error
  ) return false;
  return true;
}

function readField(record: object, key: string): unknown {
  try {
    return (record as Record<string, unknown>)[key];
  } catch (err) {
    throw new TypeError(`${key} is malformed (${errorText(err)})`);
  }
}

function errnoCode(err: unknown): string | undefined {
  try {
    if (!isRecord(err)) return undefined;
    const code = err.code;
    return typeof code === 'string' ? code : undefined;
  } catch {
    return undefined;
  }
}

function assertFsPath(value: unknown, label: string): string {
  if (typeof value !== 'string' || value.trim() === '' || value.includes('\0')) {
    throw new TypeError(`${label} must be a non-blank string without NUL bytes (${describe(value)})`);
  }
  return value;
}

/** Paths passed to git/tar must not be options or contain control characters. */
function assertGitPath(value: unknown, label: string): string {
  const path = assertFsPath(value, label);
  if (path.startsWith('-') || CONTROL_CHARS.test(path)) {
    throw new TypeError(`${label} must not start with a dash or contain control characters (${describe(path)})`);
  }
  return path;
}

function resolvedHome(home: unknown): string {
  if (typeof home !== 'string' || home.includes('\0')) return homedir();
  const trimmed = home.trim();
  return trimmed || homedir();
}

function envOverride(env: object, key: string): string | undefined {
  let value: unknown;
  try {
    value = (env as Record<string, unknown>)[key];
  } catch {
    return undefined;
  }
  if (typeof value !== 'string' || value.includes('\0')) return undefined;
  const trimmed = value.trim();
  return trimmed || undefined;
}

export function isSafeReleaseSha(sha: unknown): sha is string {
  if (typeof sha !== 'string' || sha.length === 0) return false;
  if (sha === '.' || sha === '..' || sha === CURRENT_LINK) return false;
  if (sha.startsWith('-')) return false;
  if (/[\/\\\s\u0000-\u001f\u007f]/.test(sha)) return false;
  return true;
}

function assertSafeReleaseSha(sha: unknown): string {
  if (!isSafeReleaseSha(sha)) {
    throw new Error(`unsafe release sha: ${describe(sha)}`);
  }
  return sha;
}

export function upgradeJournalId(sha: unknown): string {
  return `upgrade:${assertSafeReleaseSha(sha)}`;
}

export function rollbackJournalId(restoredSha: unknown, failedSha?: unknown): string {
  const restored = assertSafeReleaseSha(restoredSha);
  if (failedSha === undefined || failedSha === null) return `upgrade:rollback:${restored}`;
  return `upgrade:rollback:${assertSafeReleaseSha(failedSha)}->${restored}`;
}

export function releasesRootForEntry(entryPath: unknown): string {
  return dirname(dirname(dirname(assertFsPath(entryPath, 'entryPath'))));
}

/** Default `~/.local/share/solosteward/releases` (falling back to `~/.local/share/roundtable-v2/releases` if legacy exists), or `$XDG_DATA_HOME/...` / `SOLOSTEWARD_RELEASES_DIR` (`ROUNDTABLE_RELEASES_DIR`). Blank, non-string, or NUL home falls back to `homedir()`. Nullish or non-object env is ignored. */
export function defaultReleasesRoot(home: unknown = homedir(), env: unknown = process.env): string {
  const record = isEnvRecord(env) ? env : {};
  const override = envOverride(record, 'SOLOSTEWARD_RELEASES_DIR') || envOverride(record, 'ROUNDTABLE_RELEASES_DIR');
  if (override) return override;
  const dataHome = envOverride(record, 'XDG_DATA_HOME');
  const homeRoot = resolvedHome(home);
  const shareRoot = dataHome || join(homeRoot, '.local', 'share');
  const nextBase = join(shareRoot, 'solosteward');
  const legacyBase = join(shareRoot, 'roundtable-v2');
  const base = !existsSync(nextBase) && existsSync(legacyBase) ? legacyBase : nextBase;
  return join(base, 'releases');
}

export function unitEntryPath(releasesRoot: unknown): string {
  return join(assertFsPath(releasesRoot, 'releasesRoot'), CURRENT_LINK, PACKAGE_BIN);
}

export function candidateInstallDir(releasesRoot: unknown, sha: unknown): string {
  const root = assertFsPath(releasesRoot, 'releasesRoot');
  return join(root, assertSafeReleaseSha(sha));
}

export function candidateEntryPath(releasesRoot: unknown, sha: unknown): string {
  return join(candidateInstallDir(releasesRoot, sha), PACKAGE_BIN);
}

export async function readActiveSha(releasesRoot: unknown): Promise<string | null> {
  const root = assertFsPath(releasesRoot, 'releasesRoot');
  try {
    const text = (await readFile(join(root, 'active'), 'utf8')).trim();
    return isSafeReleaseSha(text) ? text : null;
  } catch {
    return null;
  }
}

async function writeFileAtomic(filePath: string, content: string): Promise<void> {
  const dir = dirname(filePath);
  await mkdir(dir, { recursive: true });
  const tmpPath = join(dir, `.${basename(filePath)}.tmp-${process.pid}-${randomUUID()}`);
  try {
    await writeFile(tmpPath, content, 'utf8');
    await rename(tmpPath, filePath);
  } catch (err) {
    try {
      await rm(tmpPath, { force: true });
    } catch { /* ignore cleanup error */ }
    throw err;
  }
}

export async function writeActiveSha(releasesRoot: unknown, sha: unknown): Promise<void> {
  const root = assertFsPath(releasesRoot, 'releasesRoot');
  const safe = assertSafeReleaseSha(sha);
  await writeFileAtomic(join(root, 'active'), `${safe}\n`);
}

export async function writePreviousSha(releasesRoot: unknown, sha: unknown): Promise<void> {
  const root = assertFsPath(releasesRoot, 'releasesRoot');
  const safe = assertSafeReleaseSha(sha);
  await writeFileAtomic(join(root, 'previous'), `${safe}\n`);
}

export async function readPreviousSha(releasesRoot: unknown): Promise<string | null> {
  const root = assertFsPath(releasesRoot, 'releasesRoot');
  try {
    const text = (await readFile(join(root, 'previous'), 'utf8')).trim();
    return isSafeReleaseSha(text) ? text : null;
  } catch {
    return null;
  }
}

export async function resolvePinnedSha(entryPath: unknown, releasesRoot: unknown): Promise<string> {
  const entry = assertFsPath(entryPath, 'entryPath');
  const root = assertFsPath(releasesRoot, 'releasesRoot');
  const active = await readActiveSha(root);
  if (active) return active;
  const installName = basename(dirname(dirname(entry)));
  if (installName !== CURRENT_LINK) return installName;
  const linked = await currentSymlinkSha(root);
  return linked ?? installName;
}

/** Return the running release pin sha, or null when not running from a releases install. */
export async function resolveRunningPin(entryPath: unknown): Promise<string | null> {
  const entry = assertFsPath(entryPath, 'entryPath');
  const releasesRoot = releasesRootForEntry(entry);
  if (await readActiveSha(releasesRoot)) return resolvePinnedSha(entry, releasesRoot);
  if (basename(dirname(dirname(entry))) !== CURRENT_LINK) return null;
  try {
    await readlink(join(releasesRoot, CURRENT_LINK));
    return await resolvePinnedSha(entry, releasesRoot);
  } catch {
    return null;
  }
}

export async function swapCurrentSymlink(releasesRoot: unknown, sha: unknown): Promise<void> {
  const root = assertFsPath(releasesRoot, 'releasesRoot');
  const safe = assertSafeReleaseSha(sha);
  await mkdir(root, { recursive: true });
  const linkPath = join(root, CURRENT_LINK);
  const tmp = join(root, `.current.tmp-${process.pid}-${randomUUID()}`);
  try {
    await symlink(safe, tmp);
    await rename(tmp, linkPath);
  } catch (err) {
    try {
      await rm(tmp, { force: true });
    } catch { /* ignore cleanup error */ }
    throw err;
  }
}

async function installDirExists(dir: string): Promise<boolean> {
  try {
    await access(dir, constants.F_OK);
    return true;
  } catch {
    return false;
  }
}

async function currentSymlinkSha(releasesRoot: string): Promise<string | null> {
  try {
    const target = await readlink(join(releasesRoot, CURRENT_LINK));
    const name = basename(target);
    return isSafeReleaseSha(name) ? name : null;
  } catch {
    return null;
  }
}

export async function pinInstallIsCurrent(releasesRoot: unknown, sha: unknown): Promise<boolean> {
  const root = assertFsPath(releasesRoot, 'releasesRoot');
  if (!isSafeReleaseSha(sha)) return false;
  if ((await readActiveSha(root)) !== sha) return false;
  if (!(await installDirExists(join(candidateInstallDir(root, sha), PACKAGE_BIN)))) return false;
  return (await currentSymlinkSha(root)) === sha;
}

export type PruneOldReleasesOptions = {
  keepRecent?: number;
};

function keepCountOf(options: unknown): number {
  if (options === undefined || options === null) return DEFAULT_KEEP_RECENT_RELEASES;
  if (!isRecord(options)) {
    throw new TypeError(`options must be an object (${describe(options)})`);
  }
  const keepRecent = readField(options, 'keepRecent');
  if (keepRecent === undefined) return DEFAULT_KEEP_RECENT_RELEASES;
  if (typeof keepRecent !== 'number' || !Number.isFinite(keepRecent)) return DEFAULT_KEEP_RECENT_RELEASES;
  return Math.max(0, Math.floor(keepRecent));
}

/** Remove older 40-char hex SHA release directories beyond `keepRecent`, preserving `current`, `active`, `previous`, and non-SHA entries. */
export async function pruneOldReleases(releasesRoot: unknown, options?: unknown): Promise<string[]> {
  const root = assertFsPath(releasesRoot, 'releasesRoot');
  const keepCount = keepCountOf(options);
  let entries: Dirent[];
  try {
    entries = await readdir(root, { withFileTypes: true });
  } catch (err) {
    if (errnoCode(err) === 'ENOENT') return [];
    throw err;
  }

  const protectedShas = new Set<string>();
  const currentSha = await currentSymlinkSha(root);
  if (currentSha) protectedShas.add(currentSha);
  const activeSha = await readActiveSha(root);
  if (activeSha) protectedShas.add(activeSha);
  const previousSha = await readPreviousSha(root);
  if (previousSha) protectedShas.add(previousSha);

  const candidates: Array<{ name: string; mtimeMs: number }> = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    if (!SHA_RELEASE_RE.test(entry.name)) continue;
    if (protectedShas.has(entry.name)) continue;
    try {
      const info = await stat(join(root, entry.name));
      candidates.push({ name: entry.name, mtimeMs: info.mtimeMs });
    } catch (err) {
      if (errnoCode(err) === 'ENOENT') continue;
      throw err;
    }
  }

  candidates.sort((a, b) => b.mtimeMs - a.mtimeMs || a.name.localeCompare(b.name));
  const toRemove = candidates.slice(keepCount);

  const removed: string[] = [];
  for (const { name } of toRemove) {
    await rm(join(root, name), { recursive: true, force: true });
    removed.push(name);
  }
  return removed;
}

async function pruneOldReleasesBestEffort(releasesRoot: string): Promise<void> {
  try {
    await pruneOldReleases(releasesRoot);
  } catch (err) {
    const message = errorText(err);
    try {
      console.error(`pruneOldReleases(${releasesRoot}) failed: ${message}`);
    } catch { /* logging must not mask activation */ }
  }
}

export async function activateInstalledPin(releasesRoot: unknown, sha: unknown): Promise<void> {
  const root = assertFsPath(releasesRoot, 'releasesRoot');
  const safe = assertSafeReleaseSha(sha);
  const prior = await readActiveSha(root);
  await swapCurrentSymlink(root, safe);
  if (prior && prior !== safe) await writePreviousSha(root, prior);
  await writeActiveSha(root, safe);
  await pruneOldReleasesBestEffort(root);
}

async function runGit(
  repoRoot: string,
  args: string[],
  spawnFn: ProcessSpawn,
): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    let child: SpawnHandle;
    try {
      child = spawnFn('git', ['-C', repoRoot, ...args], {
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (err) {
      reject(err instanceof Error ? err : new Error(errorText(err)));
      return;
    }
    if (!child || typeof child.on !== 'function') {
      reject(new TypeError(`spawnFn must return a process handle (${describe(child)})`));
      return;
    }
    let stdout = '';
    let stderr = '';
    child.stdout?.on('data', (chunk) => { stdout += chunk.toString(); });
    child.stderr?.on('data', (chunk) => { stderr += chunk.toString(); });
    child.on('error', reject);
    child.on('close', (code) => resolve({ code: code ?? 1, stdout, stderr }));
  });
}

function safeBranchName(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const name = raw.trim();
  if (!name || name.startsWith('-')) return null;
  if (/[\s\u0000-\u001f\u007f]/.test(name)) return null;
  return name;
}

async function resolveDefaultBranch(repoRoot: string, spawnFn: ProcessSpawn, explicit?: string): Promise<string> {
  const explicitName = safeBranchName(explicit);
  if (explicitName) return explicitName;
  const sym = await runGit(repoRoot, ['symbolic-ref', 'refs/remotes/origin/HEAD'], spawnFn);
  if (sym.code === 0) {
    const ref = sym.stdout.trim();
    const prefix = 'refs/remotes/origin/';
    const name = ref.startsWith(prefix) ? ref.slice(prefix.length) : ref.split('/').pop();
    const branch = safeBranchName(name);
    if (branch) return branch;
  }
  return 'main';
}

async function ensureGitObject(
  repoRoot: string,
  sha: string,
  spawnFn: ProcessSpawn,
  defaultBranch?: string,
): Promise<void> {
  const local = await runGit(repoRoot, ['cat-file', '-e', `${sha}^{tree}`], spawnFn);
  if (local.code === 0) return;

  const fetchedSha = await runGit(repoRoot, ['fetch', 'origin', sha], spawnFn);
  if (fetchedSha.code !== 0) {
    const branch = await resolveDefaultBranch(repoRoot, spawnFn, defaultBranch);
    await runGit(repoRoot, ['fetch', 'origin', branch], spawnFn);
  }

  const afterFetch = await runGit(repoRoot, ['cat-file', '-e', `${sha}^{tree}`], spawnFn);
  if (afterFetch.code !== 0) {
    throw new Error(`install: git object ${sha} not found`);
  }
}

function isBenignPipeError(err: unknown): boolean {
  return errnoCode(err) === 'EPIPE' || errnoCode(err) === 'ERR_STREAM_DESTROYED';
}

function teardownWritable(stream: SpawnHandle['stdin']): void {
  if (!stream) return;
  const writable = stream as { end?: () => void; destroy?: () => void };
  try {
    writable.end?.();
  } catch { /* ignore teardown error */ }
  try {
    writable.destroy?.();
  } catch { /* ignore teardown error */ }
}

function archiveDefaultBranch(options: unknown): string | undefined {
  if (options === undefined || options === null) return undefined;
  if (!isRecord(options)) {
    throw new TypeError(`options must be an object (${describe(options)})`);
  }
  const raw = readField(options, 'defaultBranch');
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== 'string') {
    throw new TypeError(`options.defaultBranch must be a string (${describe(raw)})`);
  }
  return safeBranchName(raw) ?? undefined;
}

export async function extractPinFromGitArchive(
  repoRoot: unknown,
  sha: unknown,
  destDir: unknown,
  spawnFn: unknown,
  options?: unknown,
): Promise<void> {
  const safeSha = assertSafeReleaseSha(sha);
  const root = assertGitPath(repoRoot, 'repoRoot');
  const dest = assertGitPath(destDir, 'destDir');
  if (typeof spawnFn !== 'function') {
    throw new TypeError(`spawnFn must be a function (${describe(spawnFn)})`);
  }
  const defaultBranch = archiveDefaultBranch(options);
  const spawn = spawnFn as ProcessSpawn;
  await rm(dest, { recursive: true, force: true });
  await ensureGitObject(root, safeSha, spawn, defaultBranch);
  await mkdir(dest, { recursive: true });
  try {
    const gitBase = ['-C', root];
    const tar = spawn('tar', ['-x', '-C', dest], { stdio: ['pipe', 'inherit', 'inherit'] });
    const git = spawn('git', [...gitBase, 'archive', safeSha], { stdio: ['ignore', 'pipe', 'inherit'] });
    const codes = await new Promise<{ git: number; tar: number }>((resolveCodes, reject) => {
      let gitCode: number | null = null;
      let tarCode: number | null = null;
      let settled = false;

      const fail = (err: unknown, ...childrenToKill: SpawnHandle[]) => {
        if (settled) return;
        settled = true;
        teardownWritable(tar?.stdin);
        for (const child of childrenToKill) {
          try {
            child?.kill();
          } catch { /* child may not be running */ }
        }
        reject(err instanceof Error ? err : new Error(errorText(err)));
      };

      const finish = () => {
        if (settled || gitCode === null || tarCode === null) return;
        settled = true;
        resolveCodes({ git: gitCode, tar: tarCode });
      };

      const onStreamError = (err: Error) => {
        if (isBenignPipeError(err)) return;
        fail(err, git, tar);
      };

      if (!git || typeof git.on !== 'function' || !tar || typeof tar.on !== 'function') {
        fail(new TypeError(`spawnFn must return a process handle (${describe(git && tar ? tar : git)})`));
        return;
      }

      if (git.stdout && typeof (git.stdout as NodeJS.ReadableStream).on === 'function') {
        (git.stdout as NodeJS.ReadableStream).on('error', onStreamError);
      }
      if (tar.stdin && typeof (tar.stdin as NodeJS.WritableStream).on === 'function') {
        (tar.stdin as NodeJS.WritableStream).on('error', onStreamError);
      }

      git.on('error', (err) => fail(err, tar));
      tar.on('error', (err) => fail(err, git));
      git.on('close', (c) => { gitCode = c ?? 1; finish(); });
      tar.on('close', (c) => { tarCode = c ?? 1; finish(); });

      if (git.stdout && tar.stdin) {
        (git.stdout as NodeJS.ReadableStream).pipe(tar.stdin as NodeJS.WritableStream);
      }
    });
    if (codes.git !== 0) throw new Error(`install: git archive exit ${codes.git}`);
    if (codes.tar !== 0) throw new Error(`install: tar exit ${codes.tar}`);
  } catch (err) {
    await rm(dest, { recursive: true, force: true });
    throw err;
  }
}

export type UpgradeForge = {
  defaultBranchHead(): Promise<string>;
  createIssue(input: { title: string; body: string; labels: readonly string[] }): Promise<{ number: number }>;
};

export type UpgradeHooks = {
  installCandidate(sha: string, destDir: string): Promise<void>;
  runDoctor(entryPath: string, workspace: string): Promise<void>;
  runSmoke(entryPath: string): Promise<void>;
  removeCandidate(destDir: string): Promise<void>;
};

export type UpgradeRunDeps = {
  workspace: string;
  entryPath: string;
  settings: Settings;
  releasesRoot: string;
  pinnedSha: string;
  forge: UpgradeForge;
  hooks: UpgradeHooks;
  inbox?: InboxHandle;
};

function upgradeFailureBody(sha: string, step: string, detail: string): string {
  return [
    'SoloSteward pin upgrade failed checks and the candidate was removed.',
    `Candidate: ${sha}`,
    `Step: ${step}`,
    detail.trim(),
  ].join('\n\n');
}

function failureStep(message: string): string {
  if (message.startsWith('smoke:')) return 'smoke';
  if (message.startsWith('doctor:')) return 'doctor';
  if (message.startsWith('install:')) return 'install';
  return 'install';
}

type AnyFn = (...args: any[]) => any;

function requireCallback(owner: Record<string, unknown>, key: string, label: string): AnyFn {
  const fn = readField(owner, key);
  if (typeof fn !== 'function') {
    throw new TypeError(`${label} must be a function (${describe(fn)})`);
  }
  return fn as AnyFn;
}

export async function runUpgradeOneShot(deps: unknown): Promise<'upgraded' | 'skipped' | 'failed'> {
  if (!isRecord(deps)) {
    throw new TypeError(`deps must be an object (${describe(deps)})`);
  }
  const settings = readField(deps, 'settings');
  if (!isRecord(settings)) {
    throw new TypeError(`deps.settings must be an object (${describe(settings)})`);
  }
  const upgrade = readField(settings, 'upgrade');
  if (!isRecord(upgrade)) {
    throw new TypeError(`deps.settings.upgrade must be an object (${describe(upgrade)})`);
  }
  if (readField(upgrade, 'follow') !== true) return 'skipped';

  const workspace = assertFsPath(readField(deps, 'workspace'), 'workspace');
  assertFsPath(readField(deps, 'entryPath'), 'entryPath');
  const releasesRoot = assertFsPath(readField(deps, 'releasesRoot'), 'releasesRoot');
  const pinnedSha = readField(deps, 'pinnedSha');
  const forge = readField(deps, 'forge');
  if (!isRecord(forge)) throw new TypeError(`deps.forge must be an object (${describe(forge)})`);
  const defaultBranchHead = requireCallback(forge, 'defaultBranchHead', 'forge.defaultBranchHead');
  const createIssue = requireCallback(forge, 'createIssue', 'forge.createIssue');
  const hooks = readField(deps, 'hooks');
  if (!isRecord(hooks)) throw new TypeError(`deps.hooks must be an object (${describe(hooks)})`);
  const installCandidate = requireCallback(hooks, 'installCandidate', 'hooks.installCandidate');
  const runDoctor = requireCallback(hooks, 'runDoctor', 'hooks.runDoctor');
  const runSmoke = requireCallback(hooks, 'runSmoke', 'hooks.runSmoke');
  const removeCandidate = requireCallback(hooks, 'removeCandidate', 'hooks.removeCandidate');

  const inboxValue = readField(deps, 'inbox');
  if (inboxValue != null) {
    if (!isRecord(inboxValue)) throw new TypeError(`deps.inbox must be an object (${describe(inboxValue)})`);
    for (const name of ['applied', 'row', 'append', 'markApplied'] as const) {
      requireCallback(inboxValue, name, `inbox.${name}`);
    }
  }
  const inbox = inboxValue == null ? openInbox(workspace) : inboxValue as InboxHandle;

  let head: unknown;
  try {
    head = await defaultBranchHead.call(forge);
  } catch {
    return 'skipped';
  }
  if (!isSafeReleaseSha(head)) return 'skipped';
  if (head === pinnedSha) return 'skipped';

  const journalId = upgradeJournalId(head);
  if (inbox.applied(journalId)) return 'skipped';

  const destDir = candidateInstallDir(releasesRoot, head);
  const candidateEntry = candidateEntryPath(releasesRoot, head);
  let outcome: 'upgraded' | 'failed' = 'failed';

  await runJournalStep(inbox, { id: journalId, kind: 'upgrade', body: { sha: head } }, async () => {
    let swapped = false;
    let priorCurrentSha: string | null = null;
    try {
      await installCandidate.call(hooks, head, destDir);
      await runDoctor.call(hooks, candidateEntry, workspace);
      await runSmoke.call(hooks, candidateEntry);
      priorCurrentSha = await currentSymlinkSha(releasesRoot);
      await swapCurrentSymlink(releasesRoot, head);
      swapped = true;
      if (isSafeReleaseSha(pinnedSha) && pinnedSha !== head) {
        await writePreviousSha(releasesRoot, pinnedSha);
      }
      await writeActiveSha(releasesRoot, head);
      await pruneOldReleasesBestEffort(releasesRoot);
      outcome = 'upgraded';
    } catch (err) {
      if (swapped && priorCurrentSha && isSafeReleaseSha(priorCurrentSha)) {
        try {
          await swapCurrentSymlink(releasesRoot, priorCurrentSha);
        } catch { /* best-effort rollback of current symlink */ }
      }
      if (await installDirExists(destDir)) {
        await removeCandidate.call(hooks, destDir);
      }
      const message = errorText(err);
      await createIssue.call(forge, {
        title: 'SoloSteward pin upgrade refused',
        body: upgradeFailureBody(head, failureStep(message), message),
        labels: ['type:bug', 'ss:self'],
      });
      outcome = 'failed';
    }
  });

  return outcome;
}

export type RollbackDeps = {
  workspace: string;
  releasesRoot: string;
  failedSha: string;
  forge?: UpgradeForge;
  inbox?: InboxHandle;
};

export async function runPinRollback(deps: unknown): Promise<boolean> {
  if (!isRecord(deps)) {
    throw new TypeError(`deps must be an object (${describe(deps)})`);
  }
  const workspace = assertFsPath(readField(deps, 'workspace'), 'workspace');
  const releasesRoot = assertFsPath(readField(deps, 'releasesRoot'), 'releasesRoot');
  const failedSha = readField(deps, 'failedSha');
  if (!isSafeReleaseSha(failedSha)) return false;

  const forgeRaw = readField(deps, 'forge');
  let createIssue: AnyFn | null = null;
  if (forgeRaw != null) {
    if (!isRecord(forgeRaw)) throw new TypeError(`deps.forge must be an object (${describe(forgeRaw)})`);
    createIssue = requireCallback(forgeRaw, 'createIssue', 'forge.createIssue');
  }
  const inboxValue = readField(deps, 'inbox');
  if (inboxValue != null) {
    if (!isRecord(inboxValue)) throw new TypeError(`deps.inbox must be an object (${describe(inboxValue)})`);
    for (const name of ['applied', 'row', 'append', 'markApplied'] as const) {
      requireCallback(inboxValue, name, `inbox.${name}`);
    }
  }

  const previous = await readPreviousSha(releasesRoot);
  if (!previous || previous === failedSha) return false;

  const inbox = inboxValue == null ? openInbox(workspace) : inboxValue as InboxHandle;
  const journalId = rollbackJournalId(previous, failedSha);
  if (inbox.applied(journalId)) return false;

  await runJournalStep(inbox, { id: journalId, kind: 'upgrade_rollback', body: { previous, failedSha } }, async () => {
    await swapCurrentSymlink(releasesRoot, previous);
    await writeActiveSha(releasesRoot, previous);
    if (createIssue && isRecord(forgeRaw)) {
      await createIssue.call(forgeRaw, {
        title: 'SoloSteward pin rolled back after restart budget',
        body: [
          'The upgraded pin exhausted the unit start limit.',
          `Failed pin: ${failedSha}`,
          `Active pin restored to: ${previous}`,
        ].join('\n\n'),
        labels: ['type:bug', 'ss:self'],
      });
    }
  });
  return true;
}

export function supervisedStartsPath(workspace: unknown): string {
  return join(assertFsPath(workspace, 'workspace'), '.roundtable', 'state', STARTS_JOURNAL);
}

export async function recordSupervisedStart(workspace: unknown, now: unknown = Date.now()): Promise<number> {
  if (typeof now !== 'number' || !Number.isFinite(now)) {
    throw new Error(`recordSupervisedStart: non-finite timestamp: ${describe(now)}`);
  }
  const path = supervisedStartsPath(workspace);
  await mkdir(dirname(path), { recursive: true });
  let prior: number[] = [];
  try {
    const text = await readFile(path, 'utf8');
    prior = text
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean)
      .map((line) => Number(line))
      .filter((n) => Number.isFinite(n));
  } catch { /* first start */ }
  const kept = prior.filter((at) => at <= now && now - at < START_LIMIT_HOUR_MS);
  kept.push(now);
  await writeFileAtomic(path, kept.map((at) => `${at}\n`).join(''));
  return kept.length;
}

/** Clears the rolling hour window so a restored pin can start after a restart-budget rollback. */
export async function resetSupervisedStarts(workspace: unknown): Promise<void> {
  const path = supervisedStartsPath(workspace);
  try {
    await rm(path, { force: true });
  } catch { /* absent */ }
}

export function supervisedStartLimitExceeded(startsInWindow: unknown): boolean {
  if (typeof startsInWindow !== 'number' || !Number.isFinite(startsInWindow)) return false;
  return startsInWindow > LAUNCHD_START_BURST;
}
