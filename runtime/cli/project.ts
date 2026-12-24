import { accessSync, constants } from 'node:fs';
import { access, mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { openInbox } from '../inbox.ts';
import type { Settings } from '../pipeline.ts';
import { closeChildStdin, type ProcessSpawn, type SpawnHandle } from '../types.ts';
import {
  activateInstalledPin,
  candidateInstallDir,
  defaultReleasesRoot,
  extractPinFromGitArchive,
  pinInstallIsCurrent,
  resolveRunningPin,
} from '../upgrade.ts';
import {
  childSpawn,
  resolveSupervisorFlag,
  resolveWorkspace,
  type CliContext,
  type CliDeps,
} from './args.ts';

export const DEFAULT_SETTINGS: Settings = {
  version: 1,
  e2e: { command: '', timeoutMs: 600000, checkName: 'e2e' },
  roles: {
    implementer: { mode: 'dispatch', harness: 'grok', model: 'composer-2.5' },
    reviewer: { mode: 'dispatch', harness: 'grok', model: 'composer-2.5' },
    fixer: { mode: 'dispatch', harness: 'grok', model: 'composer-2.5' },
  },
  limits: {
    usageCap: 100000,
    acceptanceRounds: 3,
    reviewTimeoutMs: 600000,
    localCheckMs: 600000,
    pollMs: 300000,
    cycleDeadlineMs: 3600000,
    maxTurns: 60,
    usagePausePercent: 90,
    implementerAttempts: 3,
  },
  merge: {
    autoPaths: [],
    silentPaths: [],
    testGlobs: ['test/**', '**/*.test.*', '**/*.spec.*'],
    safetyPaths: [
      'runtime/intake.ts',
      'runtime/inbox.ts',
      'runtime/pipeline.ts',
      'runtime/pipeline/',
      'runtime/lanes/',
      'runtime/supervisor-control/',
      'runtime/completion.ts',
      'runtime/outbox.ts',
      'bin/solosteward.ts',
      '.github/workflows/',
      'scripts/rt-bench.mjs',
      'scripts/rt-bench/',
      'docs/autonomy-benchmark.md',
      'docs/design/v2.md',
    ],
    requiredChecks: [],
  },
  upgrade: { follow: false },
};

type Writer = { write(chunk: string): unknown };

type CommandIo = {
  command: string;
  stderr: Writer;
  stdout: Writer;
  ctx: object;
  positionals: unknown[];
  values: object;
};

type StatusDeps = Pick<CliDeps, 'spawnFn' | 'examScorerOutput' | 'env'> & {
  /** Test hook: journal rows instead of reading the workspace inbox. */
  journalRows?: unknown;
};

function isTypeError(err: unknown): boolean {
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

function readIndex(list: unknown[], index: number): unknown {
  try {
    return list[index];
  } catch {
    throw new TypeError('invalid arguments');
  }
}

function isNonBlankPath(value: unknown): value is string {
  return typeof value === 'string' && value.trim() !== '' && !value.includes('\0');
}

function packageFallbackRoot(): string {
  return fileURLToPath(new URL('../..', import.meta.url));
}

export function examScorerScriptPath(packageRoot: string): string {
  if (!isNonBlankPath(packageRoot)) {
    throw new TypeError('packageRoot must be a non-blank string without NUL');
  }
  return join(packageRoot, 'scripts/v2-exam-scorer.mjs');
}

/**
 * Skip replacement when home would match every character or every slash.
 * `''` inserts `~` between characters; `/` and `\` rewrite every separator.
 * Whitespace-only home is treated like empty so it cannot punch holes in the text.
 */
export function redactHome(text: string, home: string): string {
  if (typeof text !== 'string') return '';
  if (typeof home !== 'string' || home.trim() === '' || home === '/' || home === '\\') return text;
  return text.replaceAll(home, '~');
}

export function resolvePackageRoot(entryPath: string): string {
  if (!isNonBlankPath(entryPath)) return packageFallbackRoot();
  try {
    const installRoot = dirname(dirname(entryPath));
    accessSync(examScorerScriptPath(installRoot), constants.F_OK);
    return installRoot;
  } catch {
    return packageFallbackRoot();
  }
}

function chunkText(chunk: unknown): string {
  try {
    if (typeof chunk === 'string') return chunk;
    if (typeof chunk === 'symbol') return Symbol.prototype.toString.call(chunk);
    if (chunk == null) return '';
    return String(chunk);
  } catch {
    return '';
  }
}

function runExamScorerViaSpawn(
  workspace: string,
  packageRoot: string,
  spawnFn: ProcessSpawn,
): Promise<string> {
  return new Promise((resolveOut, reject) => {
    let settled = false;
    const fail = (err: unknown) => {
      if (settled) return;
      settled = true;
      reject(toError(err));
    };
    const ok = (text: string) => {
      if (settled) return;
      settled = true;
      resolveOut(text);
    };
    try {
      if (typeof spawnFn !== 'function') {
        fail(new TypeError('spawnFn must be a function'));
        return;
      }
      if (!isNonBlankPath(workspace)) {
        fail(new TypeError('workspace must be a non-blank string without NUL'));
        return;
      }
      const script = examScorerScriptPath(packageRoot);
      const child = spawnFn(process.execPath, [script, '--workspace', workspace], { cwd: packageRoot });
      if (!child || typeof child !== 'object' || typeof (child as { on?: unknown }).on !== 'function') {
        fail(new TypeError('spawnFn must return a child process'));
        return;
      }
      const handle = child as SpawnHandle;
      closeChildStdin(handle);
      let out = '';
      let errText = '';
      if (handle.stdout != null && typeof handle.stdout.on !== 'function') {
        fail(new TypeError('child stdout must be readable'));
        return;
      }
      if (handle.stderr != null && typeof handle.stderr.on !== 'function') {
        fail(new TypeError('child stderr must be readable'));
        return;
      }
      handle.stdout?.on('data', (chunk) => { out += chunkText(chunk); });
      handle.stderr?.on('data', (chunk) => { errText += chunkText(chunk); });
      handle.on('error', (err) => fail(err));
      handle.on('close', (code) => {
        if (code !== 0) fail(new Error(errText.trim() || `exam scorer exited ${code}`));
        else ok(out);
      });
    } catch (err) {
      fail(err);
    }
  });
}

function lastJournalLabel(rows: unknown): string {
  try {
    if (!Array.isArray(rows) || rows.length === 0) return 'none';
    const last = readIndex(rows, rows.length - 1);
    if (!isRecord(last)) return 'none';
    const kind = last.kind;
    const id = last.id;
    if (typeof kind !== 'string' || typeof id !== 'string') return 'none';
    if (!kind.trim() || !id.trim() || kind.includes('\0') || id.includes('\0')) return 'none';
    return `${kind} ${id}`;
  } catch {
    return 'none';
  }
}

function packageVersion(parsed: unknown): string {
  if (!isRecord(parsed)) return 'unknown';
  const version = parsed.version;
  if (typeof version !== 'string' || version.trim() === '' || version.includes('\0')) return 'unknown';
  return version;
}

async function readPin(entryPath: unknown): Promise<string> {
  if (!isNonBlankPath(entryPath)) return 'none';
  try {
    return (await resolveRunningPin(entryPath)) ?? 'none';
  } catch {
    return 'none';
  }
}

async function loadJournalRows(workspace: string, deps: StatusDeps): Promise<unknown> {
  try {
    if (Object.hasOwn(deps, 'journalRows')) return deps.journalRows;
  } catch {
    return [];
  }
  try {
    return openInbox(workspace).rows();
  } catch (err) {
    throw toError(err);
  }
}

function homeForRedaction(ctx: object): string {
  try {
    const home = readOwn(ctx, 'home');
    return typeof home === 'string' ? home : '';
  } catch {
    return '';
  }
}

function statusFailure(stderr: Writer, home: string, err: unknown, code = 1): number {
  return writeFail(stderr, `solosteward status: ${redactHome(safeMessage(err), home)}`, code);
}

async function printStatus(
  workspace: string,
  entryPath: unknown,
  stdout: Writer,
  stderr: Writer,
  deps: unknown,
  home: string,
): Promise<number> {
  if (!isRecord(deps)) return writeFail(stderr, 'solosteward status: deps must be an object');
  const statusDeps = deps as StatusDeps;
  let hook: unknown;
  try {
    hook = readOwn(deps, 'examScorerOutput');
  } catch (err) {
    return statusFailure(stderr, home, err, 2);
  }
  if (hook !== undefined && typeof hook !== 'function') {
    return writeFail(stderr, 'solosteward status: examScorerOutput must be a function');
  }
  let spawnFn: ProcessSpawn | undefined;
  if (hook === undefined) {
    let rawSpawn: unknown;
    let rawEnv: unknown;
    try {
      rawSpawn = readOwn(deps, 'spawnFn');
      rawEnv = readOwn(deps, 'env');
    } catch (err) {
      return statusFailure(stderr, home, err, 2);
    }
    if (rawSpawn !== undefined && typeof rawSpawn !== 'function') {
      return writeFail(stderr, 'solosteward status: spawnFn must be a function');
    }
    if (rawEnv !== undefined && (rawEnv === null || typeof rawEnv !== 'object' || Array.isArray(rawEnv))) {
      return writeFail(stderr, 'solosteward status: env must be an object');
    }
    try {
      spawnFn = childSpawn(rawSpawn, rawEnv === undefined ? process.env : rawEnv);
    } catch (err) {
      return statusFailure(stderr, home, err, 2);
    }
  }

  let rows: unknown;
  try {
    rows = await loadJournalRows(workspace, statusDeps);
  } catch (err) {
    return statusFailure(stderr, home, err);
  }
  const packageRoot = resolvePackageRoot(entryPath as string);
  let version = 'unknown';
  try {
    const pkg = JSON.parse(await readFile(join(packageRoot, 'package.json'), 'utf8'));
    version = packageVersion(pkg);
  } catch { /* unknown pin label */ }
  const pin = await readPin(entryPath);
  let examText: unknown;
  try {
    examText = hook
      ? await (hook as StatusDeps['examScorerOutput'])!(workspace, packageRoot)
      : await runExamScorerViaSpawn(workspace, packageRoot, spawnFn as ProcessSpawn);
  } catch (err) {
    return statusFailure(stderr, home, err);
  }
  if (typeof examText !== 'string') {
    return writeFail(stderr, 'solosteward status: exam scorer output must be a string', 1);
  }
  try {
    stdout.write(`pin: ${pin}\n`);
    stdout.write(`version: ${version}\n`);
    stdout.write(`lastJournal: ${lastJournalLabel(rows)}\n`);
    stdout.write(examText.endsWith('\n') ? examText : `${examText}\n`);
  } catch (err) {
    return statusFailure(stderr, home, err);
  }
  return 0;
}

async function resolveAddCheckout(cwd: string, arg: string): Promise<string> {
  if (!isNonBlankPath(cwd) || !isNonBlankPath(arg)) {
    throw new Error('not a git work tree');
  }
  let candidate: string;
  try {
    candidate = resolve(cwd, arg);
  } catch {
    throw new Error('not a git work tree');
  }
  try {
    await access(join(candidate, '.git'), constants.F_OK);
    return candidate;
  } catch { /* owner/repo, or the checkout is cwd */ }
  try {
    await access(join(cwd, '.git'), constants.F_OK);
    return cwd;
  } catch {
    throw new Error('not a git work tree');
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
    return {
      command,
      stderr,
      stdout,
      ctx,
      positionals: parsed.positionals,
      values: parsed.values,
    };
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
    if (isError(err) && !isTypeError(err)) throw err;
    return writeFail(
      opened.stderr,
      `solosteward ${command}: ${redactHome(safeMessage(err), homeForRedaction(opened.ctx))}`,
      isTypeError(err) ? 2 : 1,
    );
  }
}

function requireCwd(ctx: object, command: string, stderr: Writer): string | number {
  const cwd = readOwn(ctx, 'cwd');
  if (!isNonBlankPath(cwd)) {
    const detail = typeof cwd === 'string' ? '' : ` (${quote(cwd)})`;
    return writeFail(stderr, `solosteward ${command}: cwd must be a non-blank string without NUL${detail}`);
  }
  return cwd;
}

function requirePathHome(ctx: object, command: string, stderr: Writer): string | number {
  const home = readOwn(ctx, 'home');
  if (!isNonBlankPath(home)) {
    const detail = typeof home === 'string' ? '' : ` (${quote(home)})`;
    return writeFail(stderr, `solosteward ${command}: home must be a non-blank string without NUL${detail}`);
  }
  return home;
}

/** Home used only for redaction. Empty and filesystem roots are kept so replaceAll cannot corrupt the text. */
function requireRedactHome(ctx: object, command: string, stderr: Writer): string | number {
  const home = readOwn(ctx, 'home');
  if (typeof home !== 'string' || home.includes('\0')) {
    return writeFail(stderr, `solosteward ${command}: home must be a string without NUL (${quote(home)})`);
  }
  return home;
}

function validateWorkspaceFlag(flag: unknown, command: string, stderr: Writer): string | undefined | number {
  if (flag === undefined) return undefined;
  if (typeof flag !== 'string') {
    return writeFail(stderr, `solosteward ${command}: --workspace must be a string (${quote(flag)})`);
  }
  if (flag.includes('\0')) {
    return writeFail(stderr, `solosteward ${command}: --workspace must not contain NUL`);
  }
  if (flag.trim() === '') {
    return writeFail(stderr, `solosteward ${command}: --workspace must not be empty`);
  }
  return flag.trim();
}

function readOptionalStringFlag(
  values: object,
  key: string,
  command: string,
  stderr: Writer,
  emptyMessage: string,
): string | undefined | number {
  const raw = readOwn(values, key);
  if (raw === undefined) return undefined;
  if (typeof raw !== 'string') {
    return writeFail(stderr, `solosteward ${command}: --${key} must be a string (${quote(raw)})`);
  }
  if (raw.includes('\0')) {
    return writeFail(stderr, `solosteward ${command}: --${key} must not contain NUL`);
  }
  const trimmed = raw.trim();
  if (!trimmed) return writeFail(stderr, emptyMessage);
  return trimmed;
}

function readE2eCommand(value: unknown): string | undefined {
  if (typeof value !== 'string' || value.includes('\0')) return undefined;
  const trimmed = value.trim();
  return trimmed || undefined;
}

function collectChecks(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const checks: string[] = [];
  const length = value.length;
  for (let i = 0; i < length; i += 1) {
    let entry: unknown;
    try {
      entry = value[i];
    } catch {
      continue;
    }
    if (typeof entry !== 'string' || entry.includes('\0')) continue;
    const trimmed = entry.trim();
    if (trimmed) checks.push(trimmed);
  }
  return checks;
}

function readAddArg(positionals: unknown[], command: string, stderr: Writer): string | number {
  const raw = readIndex(positionals, 1);
  if (typeof raw !== 'string') {
    if (raw === undefined) {
      return writeFail(stderr, `solosteward ${command}: repository path or owner/repo is required`);
    }
    return writeFail(stderr, `solosteward ${command}: repository path or owner/repo must be a string (${quote(raw)})`);
  }
  if (raw.includes('\0')) {
    return writeFail(stderr, `solosteward ${command}: repository path or owner/repo must not contain NUL`);
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    return writeFail(stderr, `solosteward ${command}: repository path or owner/repo is required`);
  }
  return trimmed;
}

function readEnv(ctx: object, command: string, stderr: Writer): NodeJS.ProcessEnv | number {
  const env = readOwn(ctx, 'env');
  if (env === undefined) return process.env;
  if (env === null || typeof env !== 'object' || Array.isArray(env)) {
    return writeFail(stderr, `solosteward ${command}: env must be an object (${quote(env)})`);
  }
  return env as NodeJS.ProcessEnv;
}

function readPlatform(deps: object): NodeJS.Platform | undefined {
  try {
    const platform = readOwn(deps, 'platform');
    return typeof platform === 'string' ? platform as NodeJS.Platform : undefined;
  } catch {
    return undefined;
  }
}

function supervisorWorktree(parsed: unknown): string | undefined {
  if (!isRecord(parsed)) return undefined;
  const worktree = parsed.worktree;
  if (typeof worktree !== 'string' || !worktree.trim() || worktree.includes('\0')) return undefined;
  return worktree.trim();
}

async function runInit(io: CommandIo): Promise<number> {
  const { ctx, values, stdout, stderr, command } = io;
  const home = requireRedactHome(ctx, command, stderr);
  if (typeof home === 'number') return home;
  const cwd = requireCwd(ctx, command, stderr);
  if (typeof cwd === 'number') return cwd;
  const workspaceFlag = validateWorkspaceFlag(readOwn(ctx, 'workspaceFlag'), command, stderr);
  if (typeof workspaceFlag === 'number') return workspaceFlag;
  const workspace = await resolveWorkspace(cwd, workspaceFlag);
  const root = join(workspace, '.roundtable');
  await mkdir(join(root, 'state'), { recursive: true });
  const settingsPath = join(root, 'settings.json');
  try {
    await access(settingsPath, constants.F_OK);
    stderr.write('solosteward init: settings already exist\n');
    return 1;
  } catch {
    const settings = structuredClone(DEFAULT_SETTINGS);
    const e2eCommand = readE2eCommand(readOwn(values, 'e2e-command'));
    if (e2eCommand) settings.e2e.command = e2eCommand;
    const checks = collectChecks(readOwn(values, 'required-check'));
    if (checks.length) settings.merge.requiredChecks = checks;
    await writeFile(settingsPath, `${JSON.stringify(settings, null, 2)}\n`);
  }
  stdout.write(`wrote ${redactHome(settingsPath, home)}\n`);
  return 0;
}

async function runInstall(io: CommandIo): Promise<number> {
  const { ctx, values, stdout, stderr, command } = io;
  const cwd = requireCwd(ctx, command, stderr);
  if (typeof cwd === 'number') return cwd;
  const sha = readOptionalStringFlag(values, 'sha', command, stderr, 'solosteward install: --sha is required');
  if (typeof sha === 'number') return sha;
  if (!sha) return writeFail(stderr, 'solosteward install: --sha is required');
  const repoFlag = readOptionalStringFlag(values, 'repo', command, stderr, 'solosteward install: --repo must not be empty');
  if (typeof repoFlag === 'number') return repoFlag;
  let repoRoot: string;
  try {
    repoRoot = resolve(cwd, repoFlag !== undefined ? repoFlag : '.');
  } catch {
    return writeFail(stderr, 'solosteward install: --repo must be a string');
  }
  try {
    await access(join(repoRoot, '.git'), constants.F_OK);
  } catch {
    stderr.write('solosteward install: not a git work tree\n');
    return 2;
  }
  const releasesFlag = readOptionalStringFlag(
    values,
    'releases',
    command,
    stderr,
    'solosteward install: --releases must not be empty',
  );
  if (typeof releasesFlag === 'number') return releasesFlag;
  let releasesRoot: string;
  if (releasesFlag !== undefined) {
    try {
      releasesRoot = resolve(cwd, releasesFlag);
    } catch {
      return writeFail(stderr, 'solosteward install: --releases must be a string');
    }
  } else {
    const home = requirePathHome(ctx, command, stderr);
    if (typeof home === 'number') return home;
    const env = readEnv(ctx, command, stderr);
    if (typeof env === 'number') return env;
    try {
      releasesRoot = resolve(defaultReleasesRoot(home, env));
    } catch (err) {
      return writeFail(stderr, `solosteward install: ${safeMessage(err)}`);
    }
  }
  if (await pinInstallIsCurrent(releasesRoot, sha)) {
    stdout.write(`solosteward install: ${sha} already active\n`);
    return 0;
  }
  const rawSpawn = readOwn(ctx, 'spawnFn');
  if (typeof rawSpawn !== 'function') {
    return writeFail(stderr, 'solosteward install: spawnFn must be a function');
  }
  const destDir = candidateInstallDir(releasesRoot, sha);
  await extractPinFromGitArchive(repoRoot, sha, destDir, rawSpawn as ProcessSpawn);
  await activateInstalledPin(releasesRoot, sha);
  stdout.write(`solosteward install: active pin ${sha}\n`);
  return 0;
}

async function runAdd(io: CommandIo): Promise<number> {
  const { ctx, values, positionals, stdout, stderr, command } = io;
  const arg = readAddArg(positionals, command, stderr);
  if (typeof arg === 'number') return arg;
  const cmd = readOwn(ctx, 'cmd');
  const supFlag = await resolveSupervisorFlag(readOwn(values, 'supervisor'), typeof cmd === 'string' ? cmd : command, stderr);
  if (!supFlag.ok) return supFlag.code;
  const cwd = requireCwd(ctx, command, stderr);
  if (typeof cwd === 'number') return cwd;
  const home = requirePathHome(ctx, command, stderr);
  if (typeof home === 'number') return home;
  const checkout = await resolveAddCheckout(cwd, arg);
  const { execFile } = await import('node:child_process');
  const { promisify } = await import('node:util');
  let remote = '';
  try {
    remote = (await promisify(execFile)('git', ['-C', checkout, 'remote', 'get-url', 'origin'])).stdout.trim();
  } catch {
    stderr.write('solosteward add: origin remote is required\n');
    return 1;
  }
  const { slugFromRemote, slugFor, addProject, hasSupervisor, projectDir, supervisorConfigPath } = await import('../registry.ts');
  const { checkMacosTccWarnings } = await import('../service-units.ts');
  if (supFlag.supervisor && !(await hasSupervisor(home, supFlag.supervisor))) {
    stderr.write(`solosteward add: unknown supervisor: ${supFlag.supervisor}\n`);
    return 1;
  }
  const { migrateWorkspaceSettings } = await import('../project-config.ts');
  const names = slugFromRemote(remote);
  if (!names) {
    stderr.write('solosteward add: origin must be owner/repo\n');
    return 1;
  }
  const slug = slugFor(names.owner, names.repo);
  const migrated = await migrateWorkspaceSettings(checkout);
  await addProject(home, {
    slug,
    owner: names.owner,
    repo: names.repo,
    checkout,
    ...(supFlag.supervisor ? { supervisor: supFlag.supervisor } : {}),
  });
  const pathsToCheck: Array<{ label: string; path: string }> = [
    { label: 'repo checkout', path: checkout },
    { label: 'supervisor worktree', path: join(projectDir(home, slug), 'worktrees') },
  ];
  try {
    const supCfg: unknown = JSON.parse(await readFile(supervisorConfigPath(home, supFlag.supervisor), 'utf8'));
    const worktree = supervisorWorktree(supCfg);
    if (worktree) pathsToCheck.push({ label: 'supervisor worktree', path: worktree });
  } catch { /* no supervisor.json or unreadable */ }
  const deps = readOwn(ctx, 'deps');
  const tccWarnings = await checkMacosTccWarnings({
    home,
    platform: isRecord(deps) ? readPlatform(deps) : undefined,
    paths: pathsToCheck,
  });
  for (const warning of tccWarnings) {
    stderr.write(`${warning}\n`);
  }
  if (migrated) stdout.write('wrote .solosteward.yml\n');
  stdout.write(`registered ${names.owner}/${names.repo}\n`);
  return 0;
}

async function runStatus(io: CommandIo): Promise<number> {
  const { ctx, values, stdout, stderr, command } = io;
  const workspaceFlag = validateWorkspaceFlag(readOwn(ctx, 'workspaceFlag'), command, stderr);
  if (typeof workspaceFlag === 'number') return workspaceFlag;
  if (!workspaceFlag) {
    const home = requireRedactHome(ctx, command, stderr);
    if (typeof home === 'number') return home;
    const cmd = readOwn(ctx, 'cmd');
    const supFlag = await resolveSupervisorFlag(readOwn(values, 'supervisor'), typeof cmd === 'string' ? cmd : command, stderr);
    if (!supFlag.ok) return supFlag.code;
    const { formatRegistryStatus } = await import('../supervisor.ts');
    const text = await formatRegistryStatus(home, supFlag.supervisor ? { supervisor: supFlag.supervisor } : {});
    stdout.write(redactHome(typeof text === 'string' ? text : '', home));
    return 0;
  }
  const cwd = requireCwd(ctx, command, stderr);
  if (typeof cwd === 'number') return cwd;
  const workspace = await resolveWorkspace(cwd, workspaceFlag);
  return printStatus(workspace, readOwn(ctx, 'entryPath'), stdout, stderr, readOwn(ctx, 'deps'), homeForRedaction(ctx));
}

export async function handleInit(ctx: CliContext): Promise<number> {
  return guardCommand('init', ctx, runInit);
}

export async function handleInstall(ctx: CliContext): Promise<number> {
  return guardCommand('install', ctx, runInstall);
}

export async function handleAdd(ctx: CliContext): Promise<number> {
  return guardCommand('add', ctx, runAdd);
}

export async function handleStatus(ctx: CliContext): Promise<number> {
  return guardCommand('status', ctx, runStatus);
}
