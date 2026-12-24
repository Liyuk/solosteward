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

/** Blank or whitespace home must not resolve against `process.cwd()`. */
function resolvedHome(home: string): string {
  const trimmed = typeof home === 'string' ? home.trim() : '';
  return trimmed || homedir();
}

function gitPath(git: GitRunner, args: string[], cwd: string): string {
  let output: string;
  try {
    output = git(args, cwd);
  } catch {
    throw notARepo();
  }
  if (typeof output !== 'string' || !output.trim()) throw notARepo();
  return output.trim();
}

function hasOwnEnumerableKeys(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value) && Object.keys(value).length > 0;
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

export function configRoot(env: NodeJS.ProcessEnv = process.env, home: string = homedir()): string {
  const rtw = env.RTW_CONFIG_DIR?.trim();
  if (rtw) return resolve(rtw);
  const xdg = env.XDG_CONFIG_HOME?.trim();
  if (xdg) return join(resolve(xdg), 'rtd');
  return resolve(resolvedHome(home), '.config', 'rtd');
}

export function stateBase(env: NodeJS.ProcessEnv = process.env, home: string = homedir()): string {
  const rtw = env.RTW_STATE_DIR?.trim();
  if (rtw) return resolve(rtw);
  const xdg = env.XDG_STATE_HOME?.trim();
  if (xdg) return join(resolve(xdg), 'solosteward');
  return resolve(resolvedHome(home), '.local', 'state', 'solosteward');
}

/** Derived project id: slug of the main checkout name plus a hash of the git common dir (see the issue). */
export function deriveProjectId({ commonDir }: { commonDir: string }): string {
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

export async function resolveProjectPaths({
  workspace,
  env = process.env,
  home = homedir(),
  git = defaultGit,
}: {
  workspace: string;
  env?: NodeJS.ProcessEnv;
  home?: string;
  git?: GitRunner;
}): Promise<ProjectPaths> {
  const trimmedWorkspace = typeof workspace === 'string' ? workspace.trim() : '';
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
  const anchorRoot = legacy ? (pinned && !env.RTW_STATE_DIR?.trim() ? external : base) : external;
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
  { inRepo = false, limits }: { inRepo?: boolean; limits?: Record<string, unknown> } = {},
): Promise<{ written: string[] }> {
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
  let text: string;
  try { text = await readFile(join(repoRoot, IN_REPO_DIR, 'project.json'), 'utf8'); } catch (err: unknown) {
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
