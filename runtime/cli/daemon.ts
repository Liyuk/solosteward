import { spawn } from 'node:child_process';
import { constants } from 'node:fs';
import { access, mkdir, rm, writeFile } from 'node:fs/promises';
import { delimiter, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { openInbox } from '../inbox.ts';
import { INBOX_KIND, type GitClient } from '../intake.ts';
import {
  CONFIG_REFUSAL,
  ConfigRefusal,
  loadSettings,
  doctor as pipelineDoctor,
  runLoop,
  type NativeRunner,
  type RunContext,
} from '../pipeline.ts';
import {
  collapseHomebrewNodePath,
  defaultWorkingDirectory,
  LAUNCHD_SUPERVISOR,
  renderGlobalLaunchdPlist,
  renderGlobalSystemdUnit,
  renderLaunchdPlist,
} from '../service-units.ts';
import type { ProcessSpawn, ProcessSpawnOptions } from '../types.ts';
import {
  defaultReleasesRoot,
  extractPinFromGitArchive,
  recordSupervisedStart,
  releasesRootForEntry,
  resetSupervisedStarts,
  resolvePinnedSha,
  runPinRollback,
  supervisedStartLimitExceeded,
  UPGRADE_RESTART_EXIT,
  type UpgradeForge,
  type UpgradeHooks,
} from '../upgrade.ts';
import { readEnvString, resolveSupervisorFlag, resolveWorkspace, type CliContext, type CliDeps } from './args.ts';

export const REFUSED_MARKER = 'refused';

const FORGE_MODULE = new URL('../forge-github.ts', import.meta.url);
const GIT_MODULE = new URL('../git-github.ts', import.meta.url);
const SMOKE_TEST = 'test/pipeline/prove.test.mjs';
const DEFAULT_POLL_MS = 300_000;
const MAX_TIMER_MS = 2_147_483_647;
const RELEASE_ENV_KEYS = ['SOLOSTEWARD_RELEASES_DIR', 'ROUNDTABLE_RELEASES_DIR', 'XDG_DATA_HOME'] as const;

type Writer = { write(chunk: string): unknown };

type CommandIo = {
  command: string;
  stderr: Writer;
  stdout: Writer;
  ctx: object;
  values: object;
  deps: object;
};

type ChildLike = {
  on(event: 'error', listener: (err: unknown) => void): unknown;
  on(event: 'exit', listener: (code: number | null) => void): unknown;
};

function isTypeError(err: unknown): err is TypeError {
  try {
    return err instanceof TypeError;
  } catch {
    return false;
  }
}

function isError(err: unknown): err is Error {
  try {
    return err instanceof Error;
  } catch {
    return false;
  }
}

function isConfigRefusal(err: unknown): err is ConfigRefusal {
  try {
    return err instanceof ConfigRefusal;
  } catch {
    return false;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  try {
    const proto = Object.getPrototypeOf(value);
    return proto === Object.prototype || proto === null;
  } catch {
    return false;
  }
}

function quote(value: unknown): string {
  try {
    if (typeof value === 'string') return JSON.stringify(value);
    if (typeof value === 'symbol') return Symbol.prototype.toString.call(value);
    if (value === null) return 'null';
    if (value === undefined) return 'undefined';
    if (typeof value === 'number' || typeof value === 'boolean' || typeof value === 'bigint') return String(value);
    return Object.prototype.toString.call(value);
  } catch {
    return 'unknown';
  }
}

function safeMessage(err: unknown): string {
  try {
    if (typeof err === 'string') return err || 'unknown error';
    if (typeof err === 'symbol') return Symbol.prototype.toString.call(err);
    if (err == null || typeof err === 'number' || typeof err === 'boolean' || typeof err === 'bigint') return String(err);
    if (typeof err === 'function') return '[function]';
    if (isError(err)) {
      const message = err.message;
      return typeof message === 'string' && message.length > 0 ? message : 'Error';
    }
    return Object.prototype.toString.call(err);
  } catch {
    return 'unknown error';
  }
}

function toError(err: unknown): Error {
  if (isError(err)) return err;
  return new Error(safeMessage(err));
}

function errnoCode(err: unknown): string | undefined {
  try {
    if (err == null || typeof err !== 'object') return undefined;
    const code = (err as { code?: unknown }).code;
    return typeof code === 'string' ? code : undefined;
  } catch {
    return undefined;
  }
}

function writeFail(stderr: Writer | undefined, message: string, code = 2): number {
  try {
    stderr?.write(`${message}\n`);
  } catch {
    /* a broken stderr must not become an unhandled TypeError */
  }
  return code;
}

function writerFrom(value: unknown): Writer | undefined {
  try {
    if (!value || (typeof value !== 'object' && typeof value !== 'function')) return undefined;
    if (typeof (value as { write?: unknown }).write !== 'function') return undefined;
    return value as Writer;
  } catch {
    return undefined;
  }
}

function readOwn(record: object, key: string): unknown {
  try {
    if (!Object.hasOwn(record, key)) return undefined;
    return (record as Record<string, unknown>)[key];
  } catch {
    throw new TypeError('invalid arguments');
  }
}

function assertNonBlankPath(name: string, value: unknown): asserts value is string {
  if (typeof value !== 'string' || value.trim() === '' || value.includes('\0')) {
    throw new TypeError(`${name} must be a non-blank string without NUL bytes`);
  }
}

function assertReason(reason: unknown): string {
  if (typeof reason !== 'string') {
    throw new TypeError(`reason must be a string (${quote(reason)})`);
  }
  return reason;
}

function requireSpawnFunction(spawnFn: unknown): ProcessSpawn {
  if (typeof spawnFn !== 'function') {
    throw new TypeError(`spawnFn must be a function (${quote(spawnFn)})`);
  }
  return spawnFn as ProcessSpawn;
}

function pathEntriesFrom(env: unknown): string[] {
  try {
    if (env == null || typeof env !== 'object') return [];
    const path = (env as { PATH?: unknown }).PATH;
    if (typeof path !== 'string') return [];
    return path.split(delimiter).filter(Boolean);
  } catch {
    return [];
  }
}

function safeSpawnOptions(options: unknown): ProcessSpawnOptions {
  if (options == null || typeof options !== 'object' || Array.isArray(options)) return {};
  try {
    return { ...(options as ProcessSpawnOptions) };
  } catch {
    return {};
  }
}

function withWorkspaceCwd(options: unknown, workspace: string): ProcessSpawnOptions {
  return { ...safeSpawnOptions(options), cwd: workspace };
}

function stringArgs(args: unknown): string[] {
  if (!Array.isArray(args)) throw new TypeError('args must be an array of strings');
  const copy: string[] = [];
  try {
    for (let i = 0; i < args.length; i += 1) {
      const entry = args[i];
      if (typeof entry !== 'string') throw new TypeError('args must be an array of strings');
      copy.push(entry);
    }
  } catch (err) {
    if (isTypeError(err) && err.message === 'args must be an array of strings') throw err;
    throw new TypeError('args must be an array of strings');
  }
  return copy;
}

function pollDelayMs(settings: unknown): number {
  let poll: unknown;
  try {
    if (!settings || typeof settings !== 'object') return DEFAULT_POLL_MS;
    const limits = (settings as { limits?: unknown }).limits;
    if (!limits || typeof limits !== 'object') return DEFAULT_POLL_MS;
    poll = (limits as { pollMs?: unknown }).pollMs;
  } catch {
    return DEFAULT_POLL_MS;
  }
  if (typeof poll !== 'number' || !Number.isFinite(poll)) return DEFAULT_POLL_MS;
  if (poll < 0) return 0;
  if (poll > MAX_TIMER_MS) return MAX_TIMER_MS;
  return poll;
}

function nativeRunner(deps: object): NativeRunner {
  try {
    const native = (deps as CliDeps).native;
    if (native && typeof native === 'object' && typeof native.run === 'function') return native;
  } catch {
    /* fall through to the refusal stub */
  }
  return { run: async () => { throw new ConfigRefusal('missing native runner'); } };
}

function clientResolver(deps: object): (workspace: string) => Promise<unknown> {
  try {
    const custom = (deps as CliDeps).resolveProductionClients;
    if (custom === undefined) return resolveProductionClients;
    if (typeof custom !== 'function') throw new TypeError('resolveProductionClients must be a function');
    return custom as (workspace: string) => Promise<unknown>;
  } catch (err) {
    if (isTypeError(err)) throw err;
    throw new TypeError('resolveProductionClients must be a function');
  }
}

function isClientRecord(value: unknown): value is { forge: object; git: object } {
  if (!value || typeof value !== 'object') return false;
  try {
    const forge = (value as { forge?: unknown }).forge;
    const git = (value as { git?: unknown }).git;
    return Boolean(forge) && typeof forge === 'object' && Boolean(git) && typeof git === 'object';
  } catch {
    return false;
  }
}

function forgeOf(clients: unknown): unknown {
  if (!clients || typeof clients !== 'object') return undefined;
  try {
    return (clients as { forge?: unknown }).forge;
  } catch {
    return undefined;
  }
}

async function loadProductionClients(workspace: string, deps: object): Promise<unknown> {
  let forge: unknown;
  let git: unknown;
  try {
    forge = (deps as CliDeps).forge;
    git = (deps as CliDeps).git;
  } catch {
    forge = undefined;
    git = undefined;
  }
  if (forge && typeof forge === 'object' && git && typeof git === 'object') return { forge, git };
  return clientResolver(deps)(workspace);
}

function releasesEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {};
  for (const key of RELEASE_ENV_KEYS) {
    let value: unknown;
    try {
      value = env[key];
    } catch {
      continue;
    }
    if (typeof value === 'string' && !value.includes('\0')) out[key] = value;
  }
  return out;
}

function readEnv(ctx: object, command: string, stderr: Writer): NodeJS.ProcessEnv | number {
  if (!Object.hasOwn(ctx, 'env')) return process.env;
  const env = readOwn(ctx, 'env');
  if (env == null) return process.env;
  if (typeof env !== 'object' || Array.isArray(env)) {
    return writeFail(stderr, `solosteward ${command}: env must be an object (${quote(env)})`);
  }
  return env as NodeJS.ProcessEnv;
}

function readCwd(ctx: object, command: string, stderr: Writer): string | number {
  const cwd = readOwn(ctx, 'cwd');
  if (typeof cwd !== 'string' || cwd.trim() === '' || cwd.includes('\0')) {
    const detail = typeof cwd === 'string' ? '' : ` (${quote(cwd)})`;
    return writeFail(stderr, `solosteward ${command}: cwd must be a non-blank string without NUL bytes${detail}`);
  }
  return cwd;
}

function readHome(ctx: object, command: string, stderr: Writer): string | number {
  if (!Object.hasOwn(ctx, 'home')) return '';
  const home = readOwn(ctx, 'home');
  if (home == null) return '';
  if (typeof home !== 'string' || home.includes('\0')) {
    return writeFail(stderr, `solosteward ${command}: home must be a string without NUL bytes (${quote(home)})`);
  }
  return home;
}

function readEntryPath(ctx: object, command: string, stderr: Writer): string | number {
  const entryPath = readOwn(ctx, 'entryPath');
  if (typeof entryPath !== 'string' || entryPath.trim() === '' || entryPath.includes('\0')) {
    const detail = typeof entryPath === 'string' ? '' : ` (${quote(entryPath)})`;
    return writeFail(stderr, `solosteward ${command}: entryPath must be a non-blank string without NUL bytes${detail}`);
  }
  return entryPath;
}

function readSpawnFn(ctx: object, command: string, stderr: Writer): ProcessSpawn | number {
  const spawnFn = readOwn(ctx, 'spawnFn');
  if (typeof spawnFn !== 'function') {
    return writeFail(stderr, `solosteward ${command}: spawnFn must be a function (${quote(spawnFn)})`);
  }
  return spawnFn as ProcessSpawn;
}

function readWorkspaceFlag(ctx: object, command: string, stderr: Writer): string | undefined | number {
  if (!Object.hasOwn(ctx, 'workspaceFlag')) return undefined;
  const raw = readOwn(ctx, 'workspaceFlag');
  if (raw === undefined) return undefined;
  if (typeof raw !== 'string') {
    return writeFail(stderr, `solosteward ${command}: --workspace must be a non-empty string without NUL bytes (${quote(raw)})`);
  }
  if (raw.includes('\0')) {
    return writeFail(stderr, `solosteward ${command}: --workspace must not contain NUL bytes`);
  }
  if (raw.trim() === '') {
    return writeFail(stderr, `solosteward ${command}: --workspace is required`);
  }
  return raw;
}

function readLogDir(values: object, command: string, stderr: Writer): string | number {
  const raw = readOwn(values, 'log-dir');
  if (typeof raw !== 'string') {
    if (raw == null) return writeFail(stderr, `solosteward ${command}: --global requires --log-dir`);
    return writeFail(stderr, `solosteward ${command}: --log-dir must be a non-empty string without NUL bytes (${quote(raw)})`);
  }
  if (raw.includes('\0')) return writeFail(stderr, `solosteward ${command}: --log-dir must not contain NUL bytes`);
  const trimmed = raw.trim();
  if (!trimmed) return writeFail(stderr, `solosteward ${command}: --global requires --log-dir`);
  return trimmed;
}

function readReleasesFlag(values: object, command: string, stderr: Writer): string | undefined | number {
  if (!Object.hasOwn(values, 'releases')) return undefined;
  const raw = readOwn(values, 'releases');
  if (raw === undefined) return undefined;
  if (typeof raw !== 'string') {
    return writeFail(stderr, `solosteward ${command}: --releases must be a non-empty string without NUL bytes (${quote(raw)})`);
  }
  if (raw.includes('\0')) return writeFail(stderr, `solosteward ${command}: --releases must not contain NUL bytes`);
  const trimmed = raw.trim();
  if (!trimmed) return writeFail(stderr, `solosteward ${command}: --releases must not be empty`);
  return trimmed;
}

function isStrictGlobal(values: object): boolean {
  return readOwn(values, 'global') === true;
}

function resolveAgainst(cwd: string, value: string): string {
  return resolve(cwd, value);
}

function refusalText(err: ConfigRefusal): string {
  try {
    const message = err.message;
    return typeof message === 'string' && message.length > 0 ? message : 'configuration refused';
  } catch {
    return 'configuration refused';
  }
}

function openCommand(command: string, ctx: unknown): CommandIo | number {
  let stderr: Writer | undefined;
  try {
    if (ctx && typeof ctx === 'object') stderr = writerFrom((ctx as { stderr?: unknown }).stderr);
  } catch {
    stderr = undefined;
  }
  if (!ctx || typeof ctx !== 'object' || Array.isArray(ctx)) {
    return stderr ? writeFail(stderr, `solosteward ${command}: invalid context`) : 2;
  }
  if (!stderr) return 2;
  try {
    const stdout = writerFrom(readOwn(ctx, 'stdout'));
    if (!stdout) return writeFail(stderr, `solosteward ${command}: stdout must be a writable stream`);
    const parsed = readOwn(ctx, 'parsed');
    if (!isRecord(parsed) || !Array.isArray(parsed.positionals) || !isRecord(parsed.values)) {
      return writeFail(stderr, `solosteward ${command}: invalid arguments`);
    }
    const deps = readOwn(ctx, 'deps');
    if (!isRecord(deps)) return writeFail(stderr, `solosteward ${command}: deps must be an object`);
    return { command, stderr, stdout, ctx, values: parsed.values, deps };
  } catch (err) {
    if (isTypeError(err) || !isError(err)) return writeFail(stderr, `solosteward ${command}: invalid arguments`);
    throw err;
  }
}

async function guardCommand(
  command: string,
  ctx: unknown,
  run: (io: CommandIo) => Promise<number>,
): Promise<number> {
  const opened = openCommand(command, ctx);
  if (typeof opened === 'number') return opened;
  try {
    return await run(opened);
  } catch (err) {
    if (isConfigRefusal(err)) throw err;
    if (isError(err) && !isTypeError(err)) throw err;
    return writeFail(opened.stderr, `solosteward ${command}: ${safeMessage(err)}`, isTypeError(err) ? 2 : 1);
  }
}

type NodeSpawn = (
  command: string,
  args: readonly string[],
  options: { cwd?: string; stdio: 'inherit' },
) => ChildLike;

function waitForChild(nodeSpawn: NodeSpawn, command: string, args: string[], cwd?: string): Promise<number> {
  return new Promise((resolveCode, reject) => {
    let settled = false;
    const finish = (settle: () => void) => {
      if (settled) return;
      settled = true;
      settle();
    };
    let child: ChildLike;
    try {
      const options = cwd === undefined ? { stdio: 'inherit' as const } : { cwd, stdio: 'inherit' as const };
      child = nodeSpawn(command, args, options);
    } catch (err) {
      finish(() => reject(isError(err) ? err : toError(err)));
      return;
    }
    if (!child || typeof child.on !== 'function') {
      finish(() => reject(new Error('spawn failed')));
      return;
    }
    try {
      // Attach error before exit and settle once so a late exit cannot reject an already settled promise.
      child.on('error', (err: unknown) => {
        finish(() => reject(isError(err) ? err : toError(err)));
      });
      child.on('exit', (code: number | null) => {
        finish(() => resolveCode(typeof code === 'number' ? code : 1));
      });
    } catch (err) {
      finish(() => reject(isError(err) ? err : toError(err)));
    }
  });
}

export function refusedMarkerPath(workspace: string): string {
  assertNonBlankPath('workspace', workspace);
  return join(workspace, '.roundtable', 'state', REFUSED_MARKER);
}

export async function writeRefusedMarker(workspace: string, reason: string): Promise<void> {
  assertNonBlankPath('workspace', workspace);
  const text = assertReason(reason).trim();
  const file = refusedMarkerPath(workspace);
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, `${text}\n`, 'utf8');
}

export async function clearRefusedMarker(
  workspace: string,
  remove: (path: string) => Promise<void> = rm,
): Promise<void> {
  assertNonBlankPath('workspace', workspace);
  try {
    await remove(refusedMarkerPath(workspace));
  } catch (err) {
    if (errnoCode(err) === 'ENOENT') return;
    if (isError(err)) throw err;
    throw toError(err);
  }
}

export async function finishConfigRefusal(workspace: string, env: NodeJS.ProcessEnv, reason: string): Promise<number> {
  assertNonBlankPath('workspace', workspace);
  let supervisor = '';
  try {
    supervisor = readEnvString(env, 'SOLOSTEWARD_SUPERVISOR', 'ROUNDTABLE_SUPERVISOR');
  } catch {
    supervisor = '';
  }
  if (supervisor === LAUNCHD_SUPERVISOR) await writeRefusedMarker(workspace, reason);
  return CONFIG_REFUSAL;
}

export async function resolveProductionClients(
  workspace: string,
): Promise<{ forge: NonNullable<RunContext['forge']>; git: GitClient }> {
  assertNonBlankPath('workspace', workspace);
  const exists = async (url: URL) => {
    try { await access(fileURLToPath(url), constants.F_OK); return true; } catch { return false; }
  };
  if (!(await exists(FORGE_MODULE))) throw new ConfigRefusal('missing v2 forge client (runtime/forge-github.ts)');
  if (!(await exists(GIT_MODULE))) throw new ConfigRefusal('missing v2 git client (runtime/git-github.ts)');
  const forgeMod = await import('../forge-github.ts');
  const gitMod = await import('../git-github.ts');
  return {
    forge: await forgeMod.createForgeClient({ workspace }),
    git: await gitMod.createGitClient({ workspace }),
  };
}

export function productionUsageSpawn(workspace: string, spawnFn: ProcessSpawn): ProcessSpawn {
  assertNonBlankPath('workspace', workspace);
  const spawn = requireSpawnFunction(spawnFn);
  return (command, args, options) => {
    try {
      return spawn(command, args, withWorkspaceCwd(options, workspace));
    } catch (err) {
      if (isError(err)) throw err;
      throw toError(err);
    }
  };
}

export function buildUpgradeHooks(
  workspace: string,
  spawnFn: ProcessSpawn,
  nodeSpawn: NodeSpawn = spawn as NodeSpawn,
): UpgradeHooks {
  assertNonBlankPath('workspace', workspace);
  const spawnImpl = requireSpawnFunction(spawnFn);
  const start = typeof nodeSpawn === 'function' ? nodeSpawn : spawn as NodeSpawn;
  return {
    async installCandidate(sha, destDir) {
      assertNonBlankPath('destDir', destDir);
      await extractPinFromGitArchive(workspace, sha, destDir, spawnImpl);
    },
    async runDoctor(entryPath, ws) {
      assertNonBlankPath('entryPath', entryPath);
      assertNonBlankPath('workspace', ws);
      const code = await waitForChild(start, process.execPath, [entryPath, 'doctor', '--workspace', ws]);
      if (code === CONFIG_REFUSAL || code !== 0) throw new Error(`doctor: exit ${code}`);
    },
    async runSmoke(entryPath) {
      assertNonBlankPath('entryPath', entryPath);
      const installRoot = dirname(dirname(entryPath));
      const code = await waitForChild(start, process.execPath, ['--test', SMOKE_TEST], installRoot);
      if (code !== 0) throw new Error(`smoke: exit ${code}`);
    },
    async removeCandidate(destDir) {
      assertNonBlankPath('destDir', destDir);
      await rm(destDir, { recursive: true, force: true });
    },
  };
}

function upgradeForgeFromClients(forge: unknown): UpgradeForge | null {
  if (!forge || typeof forge !== 'object') return null;
  try {
    const headFn = (forge as { defaultBranchHead?: unknown }).defaultBranchHead;
    const createIssue = (forge as { createIssue?: unknown }).createIssue;
    if (typeof headFn !== 'function' || typeof createIssue !== 'function') return null;
    return {
      defaultBranchHead: () => headFn.call(forge),
      createIssue: (input) => createIssue.call(forge, input),
    };
  } catch {
    return null;
  }
}

export async function buildProductionRunContext(
  workspace: string,
  entryPath: string,
  deps: CliDeps,
): Promise<RunContext> {
  assertNonBlankPath('workspace', workspace);
  assertNonBlankPath('entryPath', entryPath);
  if (!isRecord(deps)) throw new TypeError('deps must be an object');
  const spawnFn = requireSpawnFunction((deps as CliDeps).spawnFn);
  let settings: Awaited<ReturnType<typeof loadSettings>>;
  try {
    settings = await loadSettings(workspace);
  } catch (err) {
    if (isConfigRefusal(err) || isError(err)) throw err;
    throw toError(err);
  }
  const rawEnv = (deps as CliDeps).env;
  const env = rawEnv == null
    ? process.env
    : (typeof rawEnv === 'object' && !Array.isArray(rawEnv) ? rawEnv : {});
  let clients: unknown;
  try {
    clients = await loadProductionClients(workspace, deps);
  } catch (err) {
    if (isConfigRefusal(err) || isError(err)) throw err;
    throw toError(err);
  }
  if (!isClientRecord(clients)) throw new ConfigRefusal('missing v2 forge client (runtime/forge-github.ts)');
  const upgradeForge = upgradeForgeFromClients(clients.forge);
  const adapterSpawn = productionUsageSpawn(workspace, spawnFn);
  return {
    workspace,
    entryPath,
    settings,
    pathEntries: pathEntriesFrom(env),
    native: nativeRunner(deps),
    forge: clients.forge as NonNullable<RunContext['forge']>,
    git: clients.git as GitClient,
    spawn: adapterSpawn,
    usageSpawn: productionUsageSpawn(workspace, spawnFn),
    parentEnv: env,
    upgradeHooks: buildUpgradeHooks(workspace, spawnFn),
    upgradeForge: upgradeForge ?? undefined,
  };
}

function resolveReleasesRootOption(
  rawReleases: string | undefined,
  cwd: string,
  home: string,
  env: NodeJS.ProcessEnv,
  command: string,
  stderr: Writer,
): string | null {
  if (rawReleases === undefined) {
    try {
      return resolveAgainst(cwd, defaultReleasesRoot(home, releasesEnv(env)));
    } catch (err) {
      writeFail(stderr, `solosteward ${command}: --releases ${safeMessage(err)}`);
      return null;
    }
  }
  try {
    return resolveAgainst(cwd, rawReleases);
  } catch {
    writeFail(stderr, `solosteward ${command}: --releases must be a non-empty string without NUL bytes`);
    return null;
  }
}

async function rollbackWithForge(workspace: string, deps: object): Promise<UpgradeForge | null> {
  const clients = await loadProductionClients(workspace, deps);
  return upgradeForgeFromClients(forgeOf(clients));
}

export async function handleLaunchdPlist(ctx: CliContext): Promise<number> {
  return guardCommand('launchd-plist', ctx, async (io) => {
    const cwd = readCwd(io.ctx, io.command, io.stderr);
    if (typeof cwd === 'number') return cwd;
    const home = readHome(io.ctx, io.command, io.stderr);
    if (typeof home === 'number') return home;
    const env = readEnv(io.ctx, io.command, io.stderr);
    if (typeof env === 'number') return env;
    const workspaceFlag = readWorkspaceFlag(io.ctx, io.command, io.stderr);
    if (typeof workspaceFlag === 'number') return workspaceFlag;
    if (isStrictGlobal(io.values)) {
      const logDir = readLogDir(io.values, io.command, io.stderr);
      if (typeof logDir === 'number') return logDir;
      const releasesFlag = readReleasesFlag(io.values, io.command, io.stderr);
      if (typeof releasesFlag === 'number') return releasesFlag;
      const releasesRoot = resolveReleasesRootOption(releasesFlag, cwd, home, env, io.command, io.stderr);
      if (!releasesRoot) return 2;
      io.stdout.write(renderGlobalLaunchdPlist({
        releasesRoot,
        logDir: resolveAgainst(cwd, logDir),
        nodePath: collapseHomebrewNodePath(process.execPath),
        workingDirectory: defaultWorkingDirectory(home, env),
      }));
      return 0;
    }
    if (workspaceFlag === undefined) {
      return writeFail(io.stderr, 'solosteward launchd-plist: --workspace is required');
    }
    const workspace = await resolveWorkspace(cwd, workspaceFlag);
    const releasesFlag = readReleasesFlag(io.values, io.command, io.stderr);
    if (typeof releasesFlag === 'number') return releasesFlag;
    const releasesRoot = resolveReleasesRootOption(releasesFlag, cwd, home, env, io.command, io.stderr);
    if (!releasesRoot) return 2;
    io.stdout.write(renderLaunchdPlist({
      workspace,
      releasesRoot,
      nodePath: process.execPath,
    }));
    return 0;
  });
}

export async function handleSystemdUnit(ctx: CliContext): Promise<number> {
  return guardCommand('systemd-unit', ctx, async (io) => {
    const cwd = readCwd(io.ctx, io.command, io.stderr);
    if (typeof cwd === 'number') return cwd;
    const home = readHome(io.ctx, io.command, io.stderr);
    if (typeof home === 'number') return home;
    const env = readEnv(io.ctx, io.command, io.stderr);
    if (typeof env === 'number') return env;
    const workspaceFlag = readWorkspaceFlag(io.ctx, io.command, io.stderr);
    if (typeof workspaceFlag === 'number') return workspaceFlag;
    if (!isStrictGlobal(io.values)) {
      return writeFail(io.stderr, 'solosteward systemd-unit: --global is required');
    }
    const logDir = readLogDir(io.values, io.command, io.stderr);
    if (typeof logDir === 'number') return logDir;
    const releasesFlag = readReleasesFlag(io.values, io.command, io.stderr);
    if (typeof releasesFlag === 'number') return releasesFlag;
    const releasesRoot = resolveReleasesRootOption(releasesFlag, cwd, home, env, io.command, io.stderr);
    if (!releasesRoot) return 2;
    io.stdout.write(renderGlobalSystemdUnit({
      releasesRoot,
      logDir: resolveAgainst(cwd, logDir),
      nodePath: process.execPath,
    }));
    return 0;
  });
}

export async function handleDoctor(ctx: CliContext): Promise<number> {
  return guardCommand('doctor', ctx, async (io) => {
    const cwd = readCwd(io.ctx, io.command, io.stderr);
    if (typeof cwd === 'number') return cwd;
    const env = readEnv(io.ctx, io.command, io.stderr);
    if (typeof env === 'number') return env;
    const entryPath = readEntryPath(io.ctx, io.command, io.stderr);
    if (typeof entryPath === 'number') return entryPath;
    const workspaceFlag = readWorkspaceFlag(io.ctx, io.command, io.stderr);
    if (typeof workspaceFlag === 'number') return workspaceFlag;
    const workspace = await resolveWorkspace(cwd, workspaceFlag);
    try {
      const settings = await loadSettings(workspace);
      await pipelineDoctor({
        workspace,
        entryPath,
        settings,
        pathEntries: pathEntriesFrom(env),
        native: nativeRunner(io.deps),
      });
      const clients = await loadProductionClients(workspace, io.deps);
      if (!isClientRecord(clients)) throw new ConfigRefusal('missing v2 forge client (runtime/forge-github.ts)');
      await clearRefusedMarker(workspace);
      const checkName = typeof settings.e2e?.checkName === 'string' ? settings.e2e.checkName : '';
      io.stdout.write(`solosteward doctor: ok (${checkName})\n`);
      return 0;
    } catch (err) {
      if (isConfigRefusal(err)) {
        const message = refusalText(err);
        writeFail(io.stderr, `solosteward doctor: ${message}`, CONFIG_REFUSAL);
        return await finishConfigRefusal(workspace, env, message);
      }
      throw err;
    }
  });
}

export async function handleRollback(ctx: CliContext): Promise<number> {
  return guardCommand('rollback', ctx, async (io) => {
    const cwd = readCwd(io.ctx, io.command, io.stderr);
    if (typeof cwd === 'number') return cwd;
    const entryPath = readEntryPath(io.ctx, io.command, io.stderr);
    if (typeof entryPath === 'number') return entryPath;
    const workspaceFlag = readWorkspaceFlag(io.ctx, io.command, io.stderr);
    if (typeof workspaceFlag === 'number') return workspaceFlag;
    const workspace = await resolveWorkspace(cwd, workspaceFlag);
    const releasesRoot = releasesRootForEntry(entryPath);
    const failedSha = await resolvePinnedSha(entryPath, releasesRoot);
    const upgradeForge = await rollbackWithForge(workspace, io.deps);
    if (!upgradeForge) {
      writeFail(io.stderr, 'solosteward rollback: missing forge client', 1);
      return 1;
    }
    const ok = await runPinRollback({
      workspace,
      releasesRoot,
      failedSha,
      forge: upgradeForge,
    });
    if (!ok) {
      writeFail(io.stderr, 'solosteward rollback: no previous pin to restore', 1);
      return 1;
    }
    io.stdout.write('solosteward rollback: restored previous pin\n');
    return 0;
  });
}

export async function handleRun(ctx: CliContext): Promise<number> {
  return guardCommand('run', ctx, async (io) => {
    const cwd = readCwd(io.ctx, io.command, io.stderr);
    if (typeof cwd === 'number') return cwd;
    const env = readEnv(io.ctx, io.command, io.stderr);
    if (typeof env === 'number') return env;
    const entryPath = readEntryPath(io.ctx, io.command, io.stderr);
    if (typeof entryPath === 'number') return entryPath;
    const spawnFn = readSpawnFn(io.ctx, io.command, io.stderr);
    if (typeof spawnFn === 'number') return spawnFn;
    const workspaceFlag = readWorkspaceFlag(io.ctx, io.command, io.stderr);
    if (typeof workspaceFlag === 'number') return workspaceFlag;
    const workspace = await resolveWorkspace(cwd, workspaceFlag);
    const deps = io.deps as CliDeps;
    const runLoopFn = typeof deps.runLoop === 'function' ? deps.runLoop : runLoop;
    if (readEnvString(env, 'SOLOSTEWARD_SUPERVISOR', 'ROUNDTABLE_SUPERVISOR') === LAUNCHD_SUPERVISOR) {
      const starts = await recordSupervisedStart(workspace);
      if (supervisedStartLimitExceeded(starts)) {
        const releasesRoot = releasesRootForEntry(entryPath);
        const failedSha = await resolvePinnedSha(entryPath, releasesRoot);
        const upgradeForge = await rollbackWithForge(workspace, deps);
        if (upgradeForge) {
          const inbox = openInbox(workspace);
          inbox.append({
            id: `restart_budget:${failedSha}`,
            kind: INBOX_KIND.restartBudgetExhaustion,
            body: { failedSha },
          });
          await runPinRollback({
            workspace,
            releasesRoot,
            failedSha,
            forge: upgradeForge,
          });
          await resetSupervisedStarts(workspace);
        }
        return UPGRADE_RESTART_EXIT;
      }
    }
    let runCtx: RunContext;
    try {
      runCtx = await buildProductionRunContext(workspace, entryPath, { ...deps, spawnFn, env });
    } catch (err) {
      if (isConfigRefusal(err)) {
        const message = refusalText(err);
        writeFail(io.stderr, `solosteward run: ${message}`, CONFIG_REFUSAL);
        return await finishConfigRefusal(workspace, env, message);
      }
      throw err;
    }
    // Config refusal exits 78; launchd restarts after ThrottleInterval (720s), so at most
    // five starts per hour — below the sixth-start rollback threshold.
    try {
      await pipelineDoctor({
        workspace,
        entryPath,
        settings: runCtx.settings,
        pathEntries: pathEntriesFrom(env),
        native: nativeRunner(deps),
      });
    } catch (err) {
      if (isConfigRefusal(err)) {
        const message = refusalText(err);
        writeFail(io.stderr, `solosteward run: ${message}`, CONFIG_REFUSAL);
        return await finishConfigRefusal(workspace, env, message);
      }
      throw err;
    }
    const blocked = ['rt-sched.py', 'rt-work.sh', 'runtime/rtd.mjs', 'runtime/lib/cli.mjs'];
    const guardSpawn: ProcessSpawn = (command, args, options) => {
      if (typeof command !== 'string') throw new TypeError('command must be a string');
      const argsCopy = stringArgs(args);
      const joined = [command, ...argsCopy].join(' ');
      for (const frag of blocked) {
        if (joined.includes(frag)) throw new Error(`refusing to start host scheduler path: ${frag}`);
      }
      return spawnFn(command, argsCopy, safeSpawnOptions(options));
    };
    runCtx.spawn = guardSpawn;
    runCtx.usageSpawn = productionUsageSpawn(workspace, guardSpawn);
    const delay = (ms: number) => new Promise<void>((resolveDelay) => { setTimeout(resolveDelay, ms); });
    for (;;) {
      const code = await runLoopFn({ ...runCtx, spawn: guardSpawn, usageSpawn: runCtx.usageSpawn });
      if (code === CONFIG_REFUSAL) return await finishConfigRefusal(workspace, env, 'configuration refused');
      if (code === UPGRADE_RESTART_EXIT) return code;
      if (code !== 0) return typeof code === 'number' && Number.isFinite(code) ? code : 1;
      let once = false;
      try {
        once = Boolean(deps.runOnce);
      } catch {
        once = false;
      }
      if (once) return 0;
      await delay(pollDelayMs(runCtx.settings));
    }
  });
}

export async function handleMcp(ctx: CliContext): Promise<number> {
  return guardCommand('mcp', ctx, async (io) => {
    const cwd = readCwd(io.ctx, io.command, io.stderr);
    if (typeof cwd === 'number') return cwd;
    const home = readHome(io.ctx, io.command, io.stderr);
    if (typeof home === 'number') return home;
    const env = readEnv(io.ctx, io.command, io.stderr);
    if (typeof env === 'number') return env;
    const spawnFn = readSpawnFn(io.ctx, io.command, io.stderr);
    if (typeof spawnFn === 'number') return spawnFn;
    const workspaceFlag = readWorkspaceFlag(io.ctx, io.command, io.stderr);
    if (typeof workspaceFlag === 'number') return workspaceFlag;
    const stdin = readOwn(io.ctx, 'stdin');
    if (!stdin || (typeof stdin !== 'object' && typeof stdin !== 'function')) {
      return writeFail(io.stderr, 'solosteward mcp: stdin must be a readable stream');
    }
    const supFlag = await resolveSupervisorFlag(readOwn(io.values, 'supervisor'), readOwn(io.ctx, 'cmd'), io.stderr);
    if (!supFlag.ok) return supFlag.code;
    const deps = io.deps as CliDeps;
    const { runMcpServer } = await import('../mcp-server.ts');
    return runMcpServer({
      home,
      cwd,
      env,
      stdin: stdin as NodeJS.ReadableStream,
      stdout: io.stdout as NodeJS.WriteStream,
      stderr: io.stderr as NodeJS.WriteStream,
      spawnFn,
      supervisor: supFlag.supervisor,
      workspaceFlag,
      now: typeof deps.now === 'function' ? deps.now : undefined,
      abortSignal: deps.abortSignal && typeof deps.abortSignal === 'object' ? deps.abortSignal : undefined,
      openForge: typeof deps.openForge === 'function' ? deps.openForge : undefined,
      supervisorBinding: deps.supervisorBinding && typeof deps.supervisorBinding === 'object' ? deps.supervisorBinding : undefined,
      supervisorAdapter: deps.supervisorAdapter && typeof deps.supervisorAdapter === 'object' ? deps.supervisorAdapter : undefined,
      outbox: deps.outbox && typeof deps.outbox === 'object' ? deps.outbox : undefined,
      fetch: typeof deps.fetch === 'function' ? deps.fetch : undefined,
    });
  });
}
