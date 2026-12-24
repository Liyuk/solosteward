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

export function spawnChildEnv(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  if (env == null || typeof env !== 'object') return {};
  return Object.fromEntries(
    Object.entries(env).filter(([key]) => {
      const upper = key.toUpperCase();
      if (FORBIDDEN_ENV_EXACT.has(upper)) return false;
      if (upper.startsWith('GH_') || upper.startsWith('GITHUB_')) return false;
      if (upper.endsWith('_TOKEN')) return false;
      return true;
    }),
  );
}

export async function isolatedChildEnv(
  parentEnv: NodeJS.ProcessEnv = process.env,
): Promise<{ env: NodeJS.ProcessEnv; cleanup: () => Promise<void> }> {
  let ghConfigDir: string | undefined;
  let gitConfigDir: string | undefined;
  try {
    ghConfigDir = await mkdtemp(join(tmpdir(), 'rt-gh-config-'));
    gitConfigDir = await mkdtemp(join(tmpdir(), 'rt-git-config-'));
    const gitConfigGlobal = join(gitConfigDir, 'gitconfig');
    await writeFile(gitConfigGlobal, '', 'utf8');
    const createdGhConfigDir = ghConfigDir;
    const createdGitConfigDir = gitConfigDir;
    const env: NodeJS.ProcessEnv = {
      ...spawnChildEnv(parentEnv),
      GH_CONFIG_DIR: createdGhConfigDir,
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: gitConfigGlobal,
      GIT_TERMINAL_PROMPT: '0',
      GIT_AUTHOR_NAME: SOLOSTEWARD_GIT_NAME,
      GIT_AUTHOR_EMAIL: SOLOSTEWARD_GIT_EMAIL,
      GIT_COMMITTER_NAME: SOLOSTEWARD_GIT_NAME,
      GIT_COMMITTER_EMAIL: SOLOSTEWARD_GIT_EMAIL,
    };
    return {
      env,
      cleanup: async () => {
        await rm(createdGhConfigDir, { recursive: true, force: true });
        await rm(createdGitConfigDir, { recursive: true, force: true });
      },
    };
  } catch (error) {
    await Promise.allSettled([
      ghConfigDir ? rm(ghConfigDir, { recursive: true, force: true }) : Promise.resolve(),
      gitConfigDir ? rm(gitConfigDir, { recursive: true, force: true }) : Promise.resolve(),
    ]);
    throw error;
  }
}

export async function executableOnPath(name: string, dirs: string[]): Promise<boolean> {
  if (typeof name !== 'string') return false;
  if (!name.trim()) return false;
  if (name === '.' || name === '..') return false;
  if (name.includes('/') || name.includes('\\') || name.includes('\0')) return false;
  if (!Array.isArray(dirs)) return false;
  for (const dir of dirs) {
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

export function splitPath(pathEnv: string | undefined): string[] {
  if (typeof pathEnv !== 'string') return [];
  return pathEnv.split(delimiter).filter((entry) => entry.trim().length > 0);
}
