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
  return Object.fromEntries(
    Object.entries(env).filter(([key]) => {
      if (FORBIDDEN_ENV_EXACT.has(key)) return false;
      if (key.startsWith('GH_') || key.startsWith('GITHUB_')) return false;
      if (key.endsWith('_TOKEN')) return false;
      return true;
    }),
  );
}

export async function isolatedChildEnv(
  parentEnv: NodeJS.ProcessEnv = process.env,
): Promise<{ env: NodeJS.ProcessEnv; cleanup: () => Promise<void> }> {
  const ghConfigDir = await mkdtemp(join(tmpdir(), 'rt-gh-config-'));
  const gitConfigDir = await mkdtemp(join(tmpdir(), 'rt-git-config-'));
  const gitConfigGlobal = join(gitConfigDir, 'gitconfig');
  await writeFile(gitConfigGlobal, '', 'utf8');
  const env: NodeJS.ProcessEnv = {
    ...spawnChildEnv(parentEnv),
    GH_CONFIG_DIR: ghConfigDir,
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
      await rm(ghConfigDir, { recursive: true, force: true });
      await rm(gitConfigDir, { recursive: true, force: true });
    },
  };
}

export async function executableOnPath(name: string, dirs: string[]): Promise<boolean> {
  for (const dir of dirs) {
    if (!dir) continue;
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
  if (!pathEnv) return [];
  return pathEnv.split(delimiter).filter(Boolean);
}
