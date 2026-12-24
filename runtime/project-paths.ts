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

function isPlainObject(value: unknown): boolean {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function envRecord(env: unknown): Record<string, unknown> {
  if (env === null || typeof env !== 'object' || Array.isArray(env)) return {};
  return env as Record<string, unknown>;
}

/** Ignore non-string, blank, or NUL overrides instead of resolving them. */
function envOverride(env: unknown, key: string): string | undefined {
  const value = envRecord(env)[key];
  if (typeof value !== 'string' || value.includes('\0')) return undefined;
  const trimmed = value.trim();
  return trimmed || undefined;
}

function gitPath(git: GitRunner, args: string[], cwd: string): string {
  let output: string;
  try {
    output = git(args, cwd);
  } catch {
    throw notARepo();
  }
  if (typeof output !== 'string' || output.includes('\0') || !output.trim()) throw notARepo();
  return output.trim();
}

function hasOwnEnumerableKeys(value: unknown): value is Record<string, unknown> {
  return isPlainObject(value) && Object.keys(value as Record<string, unknown>).length > 0;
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
  const commonDir = input.commonDir;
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
  const workspace = options.workspace;
  const env = options.env === undefined ? process.env : options.env;
  const home = options.home === undefined ? homedir() : options.home;
  const git = options.git === undefined ? defaultGit : options.git;
  if (typeof workspace !== 'string' || workspace.includes('\0')) throw notARepo();
  const trimmedWorkspace = workspace.trim();
  if (!trimmedWorkspace) throw notARepo();
  const repoRoot = gitPath(git, ['rev-parse', '--show-toplevel'], trimmedWorkspace);
  const commonDir = realpathSync(resolve(repoRoot, gitPath(git, ['rev-parse', '--git-common-dir'], repoRoot)));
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
  const inRepo = options?.inRepo ?? false;
  const limits = options?.limits;
  const written: string[] = [];
  const write = async (file: string, text: string): Promise<void> => {
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, text);
    written.push(file);
  };
  if (paths.layout === 'external') {
    for (const dir of [paths.stateDir, paths.logsDir, paths.ticketsDir, paths.memoryDir, paths.sessionsDir, paths.worktreesDir]) {
      if (!existsSync(dir)) { await mkdir(dir, { recursive: true, mode: 0o700 }); written.push(dir); }
    }
    const meta = join(paths.projectConfigDir, 'project.json');
    if (!existsSync(meta)) await write(meta, JSON.stringify({ version: 1, projectId: paths.projectId, inRepo }, null, 2));
  }
  if (inRepo) {
    await write(join(paths.inRepoDir, 'project.json'), JSON.stringify({ projectId: paths.projectId }));
    if (hasOwnEnumerableKeys(limits)) await write(join(paths.inRepoDir, 'limits.json'), JSON.stringify(limits, null, 2));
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
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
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
