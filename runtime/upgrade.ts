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

export function isSafeReleaseSha(sha: string): boolean {
  if (typeof sha !== 'string' || sha.length === 0) return false;
  if (sha === '.' || sha === '..' || sha === CURRENT_LINK) return false;
  if (sha.startsWith('-')) return false;
  if (/[\/\\\s\u0000-\u001f\u007f]/.test(sha)) return false;
  return true;
}

function assertSafeReleaseSha(sha: string): string {
  if (!isSafeReleaseSha(sha)) {
    throw new Error(`unsafe release sha: ${JSON.stringify(sha)}`);
  }
  return sha;
}

export function upgradeJournalId(sha: string): string {
  return `upgrade:${sha}`;
}

export function rollbackJournalId(restoredSha: string, failedSha?: string): string {
  return failedSha ? `upgrade:rollback:${failedSha}->${restoredSha}` : `upgrade:rollback:${restoredSha}`;
}

export function releasesRootForEntry(entryPath: string): string {
  return dirname(dirname(dirname(entryPath)));
}

/** Default `~/.local/share/solosteward/releases` (falling back to `~/.local/share/roundtable-v2/releases` if legacy exists), or `$XDG_DATA_HOME/...` / `SOLOSTEWARD_RELEASES_DIR` (`ROUNDTABLE_RELEASES_DIR`). Blank home falls back to `homedir()`. */
export function defaultReleasesRoot(home: string = homedir(), env: NodeJS.ProcessEnv = process.env): string {
  const override = env.SOLOSTEWARD_RELEASES_DIR?.trim() || env.ROUNDTABLE_RELEASES_DIR?.trim();
  if (override) return override;
  const dataHome = env.XDG_DATA_HOME?.trim();
  const homeRoot = home.trim() || homedir();
  const shareRoot = dataHome || join(homeRoot, '.local', 'share');
  const nextBase = join(shareRoot, 'solosteward');
  const legacyBase = join(shareRoot, 'roundtable-v2');
  const base = !existsSync(nextBase) && existsSync(legacyBase) ? legacyBase : nextBase;
  return join(base, 'releases');
}

export function unitEntryPath(releasesRoot: string): string {
  return join(releasesRoot, CURRENT_LINK, PACKAGE_BIN);
}

export function candidateInstallDir(releasesRoot: string, sha: string): string {
  assertSafeReleaseSha(sha);
  return join(releasesRoot, sha);
}

export function candidateEntryPath(releasesRoot: string, sha: string): string {
  return join(candidateInstallDir(releasesRoot, sha), PACKAGE_BIN);
}

export async function readActiveSha(releasesRoot: string): Promise<string | null> {
  try {
    const text = (await readFile(join(releasesRoot, 'active'), 'utf8')).trim();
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

export async function writeActiveSha(releasesRoot: string, sha: string): Promise<void> {
  assertSafeReleaseSha(sha);
  await writeFileAtomic(join(releasesRoot, 'active'), `${sha}\n`);
}

export async function writePreviousSha(releasesRoot: string, sha: string): Promise<void> {
  assertSafeReleaseSha(sha);
  await writeFileAtomic(join(releasesRoot, 'previous'), `${sha}\n`);
}

export async function readPreviousSha(releasesRoot: string): Promise<string | null> {
  try {
    const text = (await readFile(join(releasesRoot, 'previous'), 'utf8')).trim();
    return isSafeReleaseSha(text) ? text : null;
  } catch {
    return null;
  }
}

export async function resolvePinnedSha(entryPath: string, releasesRoot: string): Promise<string> {
  const active = await readActiveSha(releasesRoot);
  if (active) return active;
  const installName = basename(dirname(dirname(entryPath)));
  if (installName !== CURRENT_LINK) return installName;
  const linked = await currentSymlinkSha(releasesRoot);
  return linked ?? installName;
}

/** Return the running release pin sha, or null when not running from a releases install. */
export async function resolveRunningPin(entryPath: string): Promise<string | null> {
  const releasesRoot = releasesRootForEntry(entryPath);
  if (await readActiveSha(releasesRoot)) return resolvePinnedSha(entryPath, releasesRoot);
  if (basename(dirname(dirname(entryPath))) !== CURRENT_LINK) return null;
  try {
    await readlink(join(releasesRoot, CURRENT_LINK));
    return await resolvePinnedSha(entryPath, releasesRoot);
  } catch {
    return null;
  }
}

export async function swapCurrentSymlink(releasesRoot: string, sha: string): Promise<void> {
  assertSafeReleaseSha(sha);
  await mkdir(releasesRoot, { recursive: true });
  const linkPath = join(releasesRoot, CURRENT_LINK);
  const tmp = join(releasesRoot, `.current.tmp-${process.pid}-${randomUUID()}`);
  try {
    await symlink(sha, tmp);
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

export async function pinInstallIsCurrent(releasesRoot: string, sha: string): Promise<boolean> {
  if (!isSafeReleaseSha(sha)) return false;
  if ((await readActiveSha(releasesRoot)) !== sha) return false;
  if (!(await installDirExists(join(candidateInstallDir(releasesRoot, sha), PACKAGE_BIN)))) return false;
  return (await currentSymlinkSha(releasesRoot)) === sha;
}

export type PruneOldReleasesOptions = {
  keepRecent?: number;
};

/** Remove older 40-char hex SHA release directories beyond `keepRecent`, preserving `current`, `active`, `previous`, and non-SHA entries. */
export async function pruneOldReleases(
  releasesRoot: string,
  { keepRecent = DEFAULT_KEEP_RECENT_RELEASES }: PruneOldReleasesOptions = {},
): Promise<string[]> {
  let entries: Dirent[];
  try {
    entries = await readdir(releasesRoot, { withFileTypes: true });
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') return [];
    throw err;
  }

  const protectedShas = new Set<string>();
  const currentSha = await currentSymlinkSha(releasesRoot);
  if (currentSha) protectedShas.add(currentSha);
  const activeSha = await readActiveSha(releasesRoot);
  if (activeSha) protectedShas.add(activeSha);
  const previousSha = await readPreviousSha(releasesRoot);
  if (previousSha) protectedShas.add(previousSha);

  const candidates: Array<{ name: string; mtimeMs: number }> = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    if (!SHA_RELEASE_RE.test(entry.name)) continue;
    if (protectedShas.has(entry.name)) continue;
    try {
      const info = await stat(join(releasesRoot, entry.name));
      candidates.push({ name: entry.name, mtimeMs: info.mtimeMs });
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') continue;
      throw err;
    }
  }

  candidates.sort((a, b) => b.mtimeMs - a.mtimeMs || a.name.localeCompare(b.name));
  const keepCount = Number.isFinite(keepRecent) ? Math.max(0, Math.floor(keepRecent)) : DEFAULT_KEEP_RECENT_RELEASES;
  const toRemove = candidates.slice(keepCount);

  const removed: string[] = [];
  for (const { name } of toRemove) {
    await rm(join(releasesRoot, name), { recursive: true, force: true });
    removed.push(name);
  }
  return removed;
}

async function pruneOldReleasesBestEffort(releasesRoot: string): Promise<void> {
  try {
    await pruneOldReleases(releasesRoot);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.error(`pruneOldReleases(${releasesRoot}) failed: ${message}`);
  }
}

export async function activateInstalledPin(releasesRoot: string, sha: string): Promise<void> {
  assertSafeReleaseSha(sha);
  const prior = await readActiveSha(releasesRoot);
  await swapCurrentSymlink(releasesRoot, sha);
  if (prior && prior !== sha) await writePreviousSha(releasesRoot, prior);
  await writeActiveSha(releasesRoot, sha);
  await pruneOldReleasesBestEffort(releasesRoot);
}

async function runGit(
  repoRoot: string,
  args: string[],
  spawnFn: ProcessSpawn,
): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawnFn('git', ['-C', repoRoot, ...args], {
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout?.on('data', (chunk) => { stdout += chunk.toString(); });
    child.stderr?.on('data', (chunk) => { stderr += chunk.toString(); });
    child.on('error', reject);
    child.on('close', (code) => resolve({ code: code ?? 1, stdout, stderr }));
  });
}

function safeBranchName(raw: string | undefined): string | null {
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
  const code = (err as NodeJS.ErrnoException | undefined)?.code;
  return code === 'EPIPE' || code === 'ERR_STREAM_DESTROYED';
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

export async function extractPinFromGitArchive(
  repoRoot: string,
  sha: string,
  destDir: string,
  spawnFn: ProcessSpawn,
  options?: { defaultBranch?: string },
): Promise<void> {
  assertSafeReleaseSha(sha);
  await rm(destDir, { recursive: true, force: true });
  await ensureGitObject(repoRoot, sha, spawnFn, options?.defaultBranch);
  await mkdir(destDir, { recursive: true });
  try {
    const gitBase = ['-C', repoRoot];
    const tar = spawnFn('tar', ['-x', '-C', destDir], { stdio: ['pipe', 'inherit', 'inherit'] });
    const git = spawnFn('git', [...gitBase, 'archive', sha], { stdio: ['ignore', 'pipe', 'inherit'] });
    const codes = await new Promise<{ git: number; tar: number }>((resolveCodes, reject) => {
      let gitCode: number | null = null;
      let tarCode: number | null = null;
      let settled = false;

      const fail = (err: unknown, ...childrenToKill: SpawnHandle[]) => {
        if (settled) return;
        settled = true;
        teardownWritable(tar.stdin);
        for (const child of childrenToKill) {
          try {
            child.kill();
          } catch { /* child may not be running */ }
        }
        reject(err);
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
    await rm(destDir, { recursive: true, force: true });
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

export async function runUpgradeOneShot(deps: UpgradeRunDeps): Promise<'upgraded' | 'skipped' | 'failed'> {
  if (!deps.settings.upgrade.follow) return 'skipped';

  let head: string;
  try {
    head = await deps.forge.defaultBranchHead();
  } catch {
    return 'skipped';
  }
  if (!isSafeReleaseSha(head)) return 'skipped';
  if (head === deps.pinnedSha) return 'skipped';

  const inbox = deps.inbox ?? openInbox(deps.workspace);
  const journalId = upgradeJournalId(head);
  if (inbox.applied(journalId)) return 'skipped';

  const destDir = candidateInstallDir(deps.releasesRoot, head);
  const candidateEntry = candidateEntryPath(deps.releasesRoot, head);
  let outcome: 'upgraded' | 'failed' = 'failed';

  await runJournalStep(inbox, { id: journalId, kind: 'upgrade', body: { sha: head } }, async () => {
    let swapped = false;
    let priorCurrentSha: string | null = null;
    try {
      await deps.hooks.installCandidate(head, destDir);
      await deps.hooks.runDoctor(candidateEntry, deps.workspace);
      await deps.hooks.runSmoke(candidateEntry);
      priorCurrentSha = await currentSymlinkSha(deps.releasesRoot);
      await swapCurrentSymlink(deps.releasesRoot, head);
      swapped = true;
      if (isSafeReleaseSha(deps.pinnedSha) && deps.pinnedSha !== head) {
        await writePreviousSha(deps.releasesRoot, deps.pinnedSha);
      }
      await writeActiveSha(deps.releasesRoot, head);
      await pruneOldReleasesBestEffort(deps.releasesRoot);
      outcome = 'upgraded';
    } catch (err) {
      if (swapped && priorCurrentSha && isSafeReleaseSha(priorCurrentSha)) {
        try {
          await swapCurrentSymlink(deps.releasesRoot, priorCurrentSha);
        } catch { /* best-effort rollback of current symlink */ }
      }
      if (await installDirExists(destDir)) {
        await deps.hooks.removeCandidate(destDir);
      }
      const message = err instanceof Error ? err.message : String(err);
      await deps.forge.createIssue({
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

export async function runPinRollback(deps: RollbackDeps): Promise<boolean> {
  const previous = await readPreviousSha(deps.releasesRoot);
  if (!previous || previous === deps.failedSha) return false;

  const inbox = deps.inbox ?? openInbox(deps.workspace);
  const journalId = rollbackJournalId(previous, deps.failedSha);
  if (inbox.applied(journalId)) return false;

  await runJournalStep(inbox, { id: journalId, kind: 'upgrade_rollback', body: { previous, failedSha: deps.failedSha } }, async () => {
    await swapCurrentSymlink(deps.releasesRoot, previous);
    await writeActiveSha(deps.releasesRoot, previous);
    if (deps.forge) {
      await deps.forge.createIssue({
        title: 'SoloSteward pin rolled back after restart budget',
        body: [
          'The upgraded pin exhausted the unit start limit.',
          `Failed pin: ${deps.failedSha}`,
          `Active pin restored to: ${previous}`,
        ].join('\n\n'),
        labels: ['type:bug', 'ss:self'],
      });
    }
  });
  return true;
}

export function supervisedStartsPath(workspace: string): string {
  return join(workspace, '.roundtable', 'state', STARTS_JOURNAL);
}

export async function recordSupervisedStart(workspace: string, now = Date.now()): Promise<number> {
  if (!Number.isFinite(now)) {
    throw new Error(`recordSupervisedStart: non-finite timestamp: ${now}`);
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
export async function resetSupervisedStarts(workspace: string): Promise<void> {
  try {
    await rm(supervisedStartsPath(workspace), { force: true });
  } catch { /* absent */ }
}

export function supervisedStartLimitExceeded(startsInWindow: number): boolean {
  return startsInWindow > LAUNCHD_START_BURST;
}