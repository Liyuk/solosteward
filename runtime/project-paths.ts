import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, realpathSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

export const IN_REPO_DIR = '.roundtable';
const PROJECT_ID = /^[a-z0-9][a-z0-9-]{0,63}$/;

export type GitRunner = (args: string[], cwd: string) => string;

const defaultGit: GitRunner = (args, cwd) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();

function notARepo(): Error {
  return Object.assign(new Error('not a git work tree'), { code: 'NOT_A_REPO' });
}

/** Blank, non-string, or NUL home must not resolve against `process.cwd()`. */
function resolvedHome(home: unknown): string {
  if (typeof home !== 'string' || home.includes('\0')) return homedir();
  const trimmed = home.trim();
  return trimmed || homedir();
}

/** Plain objects and `Object.create(null)` dictionaries. Arrays, dates, and class instances are not. */
function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  try {
    const proto = Object.getPrototypeOf(value);
    return proto === Object.prototype || proto === null;
  } catch {
    return false;
  }
}

type OwnRead = { present: boolean; value: unknown; threw: boolean };

/** Own-property read. A throwing getter or `Object.hasOwn` is a failed read, never an unhandled throw. */
function readOwn(record: object, key: string): OwnRead {
  try {
    if (!Object.hasOwn(record, key)) return { present: false, value: undefined, threw: false };
  } catch {
    return { present: false, value: undefined, threw: true };
  }
  try {
    return { present: true, value: (record as Record<string, unknown>)[key], threw: false };
  } catch {
    return { present: true, value: undefined, threw: true };
  }
}

function readOwnOrThrow(record: object, key: string, label: string): OwnRead {
  const read = readOwn(record, key);
  if (read.threw) throw new TypeError(`${label} is unreadable`);
  return read;
}

/**
 * Own enumerable env overrides only.
 * `process.env` is not a plain object, but it is the production env record.
 * Inherited keys, non-enumerable keys, throwing getters, and built-ins are ignored.
 */
function envOverride(env: unknown, key: string): string | undefined {
  if (env !== process.env && !isPlainObject(env)) return undefined;
  const record = env as object;
  try {
    if (!Object.prototype.propertyIsEnumerable.call(record, key)) return undefined;
  } catch {
    return undefined;
  }
  let value: unknown;
  try {
    value = (record as Record<string, unknown>)[key];
  } catch {
    return undefined;
  }
  if (typeof value !== 'string' || value.includes('\0')) return undefined;
  const trimmed = value.trim();
  return trimmed || undefined;
}

function gitPath(git: unknown, args: string[], cwd: string): string {
  if (typeof git !== 'function') throw notARepo();
  let output: unknown;
  try {
    output = git(args, cwd);
  } catch {
    throw notARepo();
  }
  if (typeof output !== 'string' || output.includes('\0') || !output.trim()) throw notARepo();
  return output.trim();
}

function realGitDir(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    throw notARepo();
  }
}

function assertPathField(value: unknown, label: string): string {
  if (typeof value !== 'string' || value.includes('\0') || value.trim() === '') {
    throw new TypeError(`${label} must be a non-empty string without NUL`);
  }
  return value;
}

function errnoCode(err: unknown): string | undefined {
  if (err === null || typeof err !== 'object') return undefined;
  try {
    const code = (err as { code?: unknown }).code;
    return typeof code === 'string' ? code : undefined;
  } catch {
    return undefined;
  }
}

function serializeLimits(limits: object): string {
  let text: string | undefined;
  try {
    text = JSON.stringify(limits, null, 2);
  } catch {
    throw new TypeError('limits must be JSON-serializable');
  }
  if (typeof text !== 'string') throw new TypeError('limits must be JSON-serializable');
  return text;
}

function ownEnumerableCount(value: object): number {
  try {
    return Object.keys(value).length;
  } catch {
    throw new TypeError('limits is unreadable');
  }
}

export interface ProjectPaths {
  repoRoot: string;
  projectId: string;
  projectIdSource: 'in-repo' | 'derived';
  layout: 'legacy-in-repo' | 'external';
  configRoot: string;
  projectConfigDir: string;
  inRepoDir: string;
  stateBase: string;
  anchorRoot: string;
  stateDir: string;
  logsDir: string;
  worktreesDir: string;
  ticketsDir: string;
  memoryDir: string;
  sessionsDir: string;
  candidatesFile: string;
  heartbeatFile: string;
  teamFile: string;
  policyFile: string;
}

export function configRoot(env: unknown = process.env, home: unknown = homedir()): string {
  const rtw = envOverride(env, 'RTW_CONFIG_DIR');
  if (rtw) return resolve(rtw);
  const xdg = envOverride(env, 'XDG_CONFIG_HOME');
  if (xdg) return join(resolve(xdg), 'rtd');
  return resolve(resolvedHome(home), '.config', 'rtd');
}

export function stateBase(env: unknown = process.env, home: unknown = homedir()): string {
  const rtw = envOverride(env, 'RTW_STATE_DIR');
  if (rtw) return resolve(rtw);
  const xdg = envOverride(env, 'XDG_STATE_HOME');
  if (xdg) return join(resolve(xdg), 'solosteward');
  return resolve(resolvedHome(home), '.local', 'state', 'solosteward');
}

/** Derived project id: slug of the main checkout name plus a hash of the git common dir (see the issue). */
export function deriveProjectId(input: { commonDir: string }): string {
  if (!isPlainObject(input)) throw new TypeError('input must be a plain object');
  const read = readOwn(input, 'commonDir');
  if (read.threw) throw new TypeError('commonDir is unreadable');
  const commonDir = read.value;
  if (typeof commonDir !== 'string' || commonDir.includes('\0') || commonDir.trim() === '') {
    throw new TypeError('commonDir must be a non-empty string without NUL');
  }
  const normalized = commonDir.replace(/[\\/]+$/, '');
  const mainRoot = basename(normalized) === '.git' ? dirname(normalized) : normalized.replace(/\.git$/, '');
  const slug = basename(mainRoot)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40)
    .replace(/-+$/g, '') || 'repo';
  const hash = createHash('sha256').update(`rtw-project-v1\0${commonDir}`).digest('hex').slice(0, 12);
  return `${slug}-${hash}`;
}

export async function resolveProjectPaths(options: {
  workspace: string;
  env?: NodeJS.ProcessEnv | null;
  home?: string | null;
  git?: GitRunner;
} | null): Promise<ProjectPaths> {
  if (options == null || !isPlainObject(options)) throw new TypeError('options must be a plain object');
  const workspaceRead = readOwnOrThrow(options, 'workspace', 'options.workspace');
  const envRead = readOwnOrThrow(options, 'env', 'options.env');
  const homeRead = readOwnOrThrow(options, 'home', 'options.home');
  const gitRead = readOwnOrThrow(options, 'git', 'options.git');
  const workspace = workspaceRead.present ? workspaceRead.value : undefined;
  const env = !envRead.present || envRead.value === undefined ? process.env : envRead.value;
  const home = !homeRead.present || homeRead.value === undefined ? homedir() : homeRead.value;
  const git = !gitRead.present || gitRead.value === undefined ? defaultGit : gitRead.value;
  if (typeof workspace !== 'string' || workspace.includes('\0')) throw notARepo();
  const trimmedWorkspace = workspace.trim();
  if (!trimmedWorkspace) throw notARepo();
  const repoRoot = gitPath(git, ['rev-parse', '--show-toplevel'], trimmedWorkspace);
  const commonDir = realGitDir(resolve(repoRoot, gitPath(git, ['rev-parse', '--git-common-dir'], repoRoot)));
  const pin = await readProjectId(repoRoot);
  const pinned = typeof pin === 'string' && PROJECT_ID.test(pin);
  const projectId = pinned ? pin : deriveProjectId({ commonDir });

  const cfg = configRoot(env, home);
  const base = stateBase(env, home);
  const projectConfigDir = join(cfg, 'projects', projectId);
  const inRepoDir = join(repoRoot, IN_REPO_DIR);
  const external = join(base, 'projects', projectId);
  const legacy = existsSync(join(inRepoDir, 'state')) && !existsSync(join(projectConfigDir, 'project.json'));
  // Legacy keeps the previous anchor: the base, or base/projects/<id> once an in-repo pin exists.
  const anchorRoot = legacy ? (pinned && !envOverride(env, 'RTW_STATE_DIR') ? external : base) : external;
  const root = legacy ? inRepoDir : anchorRoot;
  const stateDir = join(root, 'state');
  const overlayOr = (name: string): string => (existsSync(join(projectConfigDir, name)) ? join(projectConfigDir, name) : join(inRepoDir, name));

  return {
    repoRoot,
    projectId,
    projectIdSource: pinned ? 'in-repo' : 'derived',
    layout: legacy ? 'legacy-in-repo' : 'external',
    configRoot: cfg,
    projectConfigDir,
    inRepoDir,
    stateBase: base,
    anchorRoot,
    stateDir,
    logsDir: join(root, 'logs'),
    worktreesDir: join(root, 'worktrees'),
    ticketsDir: join(root, 'tickets'),
    memoryDir: join(root, 'memory'),
    sessionsDir: join(root, 'sessions'),
    candidatesFile: join(root, 'harness-candidates.json'),
    heartbeatFile: join(stateDir, 'heartbeat.json'),
    teamFile: overlayOr('team.md'),
    policyFile: overlayOr('policy.md'),
  };
}

/** Creates the external roots and, with `inRepo`, the only repo files `--in-repo` may write. */
export async function ensureProjectRoots(
  paths: ProjectPaths,
  options: { inRepo?: boolean; limits?: Record<string, unknown> } | null = {},
): Promise<{ written: string[] }> {
  if (!isPlainObject(paths)) throw new TypeError('paths must be a plain object');
  if (options != null && !isPlainObject(options)) throw new TypeError('options must be a plain object');
  const layout = readOwnOrThrow(paths, 'layout', 'paths.layout').value;
  const projectId = readOwnOrThrow(paths, 'projectId', 'paths.projectId').value;
  const stateDir = readOwnOrThrow(paths, 'stateDir', 'paths.stateDir').value;
  const logsDir = readOwnOrThrow(paths, 'logsDir', 'paths.logsDir').value;
  const ticketsDir = readOwnOrThrow(paths, 'ticketsDir', 'paths.ticketsDir').value;
  const memoryDir = readOwnOrThrow(paths, 'memoryDir', 'paths.memoryDir').value;
  const sessionsDir = readOwnOrThrow(paths, 'sessionsDir', 'paths.sessionsDir').value;
  const worktreesDir = readOwnOrThrow(paths, 'worktreesDir', 'paths.worktreesDir').value;
  const projectConfigDir = readOwnOrThrow(paths, 'projectConfigDir', 'paths.projectConfigDir').value;
  const inRepoDir = readOwnOrThrow(paths, 'inRepoDir', 'paths.inRepoDir').value;
  const optionRecord = options == null ? null : options;
  const inRepo = optionRecord ? readOwnOrThrow(optionRecord, 'inRepo', 'options.inRepo').value : undefined;
  const limits = optionRecord ? readOwnOrThrow(optionRecord, 'limits', 'options.limits').value : undefined;
  if (typeof inRepo === 'symbol') throw new TypeError('options.inRepo is malformed');
  const inRepoValue = inRepo ?? false;
  const writeInRepo = Boolean(inRepoValue);
  const external = layout === 'external';

  let externalDirs: string[] | undefined;
  let configDir: string | undefined;
  let id: string | undefined;
  let repoDir: string | undefined;
  if (external || writeInRepo) {
    id = assertPathField(projectId, 'paths.projectId');
  }
  if (external) {
    externalDirs = [
      assertPathField(stateDir, 'paths.stateDir'),
      assertPathField(logsDir, 'paths.logsDir'),
      assertPathField(ticketsDir, 'paths.ticketsDir'),
      assertPathField(memoryDir, 'paths.memoryDir'),
      assertPathField(sessionsDir, 'paths.sessionsDir'),
      assertPathField(worktreesDir, 'paths.worktreesDir'),
    ];
    configDir = assertPathField(projectConfigDir, 'paths.projectConfigDir');
  }
  if (writeInRepo) repoDir = assertPathField(inRepoDir, 'paths.inRepoDir');

  let limitsText: string | undefined;
  if (writeInRepo && isPlainObject(limits) && ownEnumerableCount(limits) > 0) {
    limitsText = serializeLimits(limits);
  }

  const written: string[] = [];
  const write = async (file: string, text: string): Promise<void> => {
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, text);
    written.push(file);
  };
  if (external && externalDirs && configDir && id) {
    for (const dir of externalDirs) {
      if (!existsSync(dir)) { await mkdir(dir, { recursive: true, mode: 0o700 }); written.push(dir); }
    }
    const meta = join(configDir, 'project.json');
    if (!existsSync(meta)) await write(meta, JSON.stringify({ version: 1, projectId: id, inRepo: inRepoValue }, null, 2));
  }
  if (writeInRepo && repoDir && id) {
    await write(join(repoDir, 'project.json'), JSON.stringify({ projectId: id }));
    if (limitsText !== undefined) await write(join(repoDir, 'limits.json'), limitsText);
  }
  return { written };
}

/** The `projectId` of `<repoRoot>/<IN_REPO_DIR>/project.json`; `undefined` when the file or the key is absent. */
export async function readProjectId(repoRoot: string): Promise<unknown> {
  if (typeof repoRoot !== 'string' || repoRoot.includes('\0') || repoRoot.trim() === '') {
    throw new TypeError('repoRoot must be a non-empty string without NUL');
  }
  const root = repoRoot.trim();
  let text: string;
  try { text = await readFile(join(root, IN_REPO_DIR, 'project.json'), 'utf8'); } catch (err: unknown) {
    if (errnoCode(err) === 'ENOENT') return undefined;
    throw err;
  }
  let value: unknown;
  try { value = JSON.parse(text); } catch { throw new Error('Invalid project file'); }
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid project file');
  return Object.hasOwn(value, 'projectId') ? (value as Record<string, unknown>).projectId : undefined;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  console.log(JSON.stringify(await resolveProjectPaths({ workspace: process.argv[2] ?? process.cwd() }), null, 2));
}
