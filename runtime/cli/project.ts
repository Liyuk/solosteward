import { accessSync, constants } from 'node:fs';
import { access, mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { openInbox } from '../inbox.ts';
import type { Settings } from '../pipeline.ts';
import { closeChildStdin, type ProcessSpawn } from '../types.ts';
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

export function examScorerScriptPath(packageRoot: string): string {
  return join(packageRoot, 'scripts/v2-exam-scorer.mjs');
}

/**
 * Skip replacement when home would match every character or every slash.
 * `''` inserts `~` between characters; `/` and `\` rewrite every separator.
 */
export function redactHome(text: string, home: string): string {
  if (typeof text !== 'string') return '';
  if (typeof home !== 'string' || home === '' || home === '/' || home === '\\') return text;
  return text.replaceAll(home, '~');
}

export function resolvePackageRoot(entryPath: string): string {
  const installRoot = dirname(dirname(entryPath));
  try {
    accessSync(examScorerScriptPath(installRoot), constants.F_OK);
    return installRoot;
  } catch {
    return fileURLToPath(new URL('../..', import.meta.url));
  }
}

function runExamScorerViaSpawn(
  workspace: string,
  packageRoot: string,
  spawnFn: ProcessSpawn,
): Promise<string> {
  const script = examScorerScriptPath(packageRoot);
  return new Promise((resolveOut, reject) => {
    const child = spawnFn(process.execPath, [script, '--workspace', workspace], { cwd: packageRoot });
    closeChildStdin(child);
    let out = '';
    let err = '';
    child.stdout?.on('data', (chunk) => { out += String(chunk); });
    child.stderr?.on('data', (chunk) => { err += String(chunk); });
    child.on('error', reject);
    child.on('close', (code) => {
      if (code !== 0) reject(new Error(err.trim() || `exam scorer exited ${code}`));
      else resolveOut(out);
    });
  });
}

async function printStatus(
  workspace: string,
  entryPath: string,
  stdout: NodeJS.WriteStream,
  deps: Pick<CliDeps, 'spawnFn' | 'examScorerOutput' | 'env'>,
): Promise<number> {
  const inbox = openInbox(workspace);
  const rows = inbox.rows();
  const last = rows.length ? rows[rows.length - 1] : null;
  const packageRoot = resolvePackageRoot(entryPath);
  let version = 'unknown';
  try {
    const pkg = JSON.parse(await readFile(join(packageRoot, 'package.json'), 'utf8'));
    if (typeof pkg?.version === 'string') version = pkg.version;
  } catch { /* unknown pin label */ }
  const pin = (await resolveRunningPin(entryPath)) ?? 'none';
  const spawnFn = childSpawn(deps.spawnFn, deps.env ?? process.env);
  const examText = deps.examScorerOutput
    ? await deps.examScorerOutput(workspace, packageRoot)
    : await runExamScorerViaSpawn(workspace, packageRoot, spawnFn);
  stdout.write(`pin: ${pin}\n`);
  stdout.write(`version: ${version}\n`);
  stdout.write(`lastJournal: ${last ? `${last.kind} ${last.id}` : 'none'}\n`);
  stdout.write(examText.endsWith('\n') ? examText : `${examText}\n`);
  return 0;
}

async function resolveAddCheckout(cwd: string, arg: string): Promise<string> {
  const candidate = resolve(cwd, arg);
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

export async function handleInit(ctx: CliContext): Promise<number> {
  const { parsed, workspaceFlag, cwd, home, stdout, stderr } = ctx;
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
    const e2eCommand = parsed.values['e2e-command'];
    if (typeof e2eCommand === 'string' && e2eCommand.trim()) {
      settings.e2e.command = e2eCommand.trim();
    }
    const required = parsed.values['required-check'];
    const checks = Array.isArray(required)
      ? required.filter((n) => typeof n === 'string').map((n) => n.trim()).filter(Boolean)
      : [];
    if (checks.length) settings.merge.requiredChecks = checks;
    await writeFile(settingsPath, `${JSON.stringify(settings, null, 2)}\n`);
  }
  stdout.write(`wrote ${redactHome(settingsPath, home)}\n`);
  return 0;
}

export async function handleInstall(ctx: CliContext): Promise<number> {
  const { parsed, cwd, home, env, spawnFn, stdout, stderr } = ctx;
  const sha = parsed.values.sha?.trim();
  if (!sha) {
    stderr.write('solosteward install: --sha is required\n');
    return 2;
  }
  const repoFlag = parsed.values.repo;
  if (repoFlag !== undefined && !repoFlag.trim()) {
    stderr.write('solosteward install: --repo must not be empty\n');
    return 2;
  }
  const repoRoot = resolve(cwd, repoFlag !== undefined ? repoFlag.trim() : '.');
  try {
    await access(join(repoRoot, '.git'), constants.F_OK);
  } catch {
    stderr.write('solosteward install: not a git work tree\n');
    return 2;
  }
  const releasesFlag = parsed.values.releases;
  if (releasesFlag !== undefined && !releasesFlag.trim()) {
    stderr.write('solosteward install: --releases must not be empty\n');
    return 2;
  }
  const releasesRoot = releasesFlag !== undefined
    ? resolve(cwd, releasesFlag.trim())
    : resolve(defaultReleasesRoot(home, env));
  if (await pinInstallIsCurrent(releasesRoot, sha)) {
    stdout.write(`solosteward install: ${sha} already active\n`);
    return 0;
  }
  const destDir = candidateInstallDir(releasesRoot, sha);
  await extractPinFromGitArchive(repoRoot, sha, destDir, spawnFn);
  await activateInstalledPin(releasesRoot, sha);
  stdout.write(`solosteward install: active pin ${sha}\n`);
  return 0;
}

export async function handleAdd(ctx: CliContext): Promise<number> {
  const { cmd, parsed, cwd, home, stdout, stderr } = ctx;
  const arg = parsed.positionals[1]?.trim();
  if (!arg) {
    stderr.write('solosteward add: repository path or owner/repo is required\n');
    return 2;
  }
  const supFlag = await resolveSupervisorFlag(parsed.values.supervisor, cmd, stderr);
  if (!supFlag.ok) return supFlag.code;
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
    const supCfg = JSON.parse(await readFile(supervisorConfigPath(home, supFlag.supervisor), 'utf8'));
    if (typeof supCfg?.worktree === 'string' && supCfg.worktree.trim()) {
      pathsToCheck.push({ label: 'supervisor worktree', path: supCfg.worktree.trim() });
    }
  } catch { /* no supervisor.json or unreadable */ }
  const tccWarnings = await checkMacosTccWarnings({
    home,
    platform: ctx.deps.platform,
    paths: pathsToCheck,
  });
  for (const warning of tccWarnings) {
    stderr.write(`${warning}\n`);
  }
  if (migrated) stdout.write('wrote .solosteward.yml\n');
  stdout.write(`registered ${names.owner}/${names.repo}\n`);
  return 0;
}

export async function handleStatus(ctx: CliContext): Promise<number> {
  const { cmd, parsed, workspaceFlag, cwd, home, entryPath, stdout, stderr, deps } = ctx;
  if (workspaceFlag !== undefined && workspaceFlag.trim() === '') {
    stderr.write('solosteward status: --workspace must not be empty\n');
    return 2;
  }
  const trimmedWorkspace = workspaceFlag?.trim();
  if (!trimmedWorkspace) {
    const supFlag = await resolveSupervisorFlag(parsed.values.supervisor, cmd, stderr);
    if (!supFlag.ok) return supFlag.code;
    const { formatRegistryStatus } = await import('../supervisor.ts');
    stdout.write(
      redactHome(
        await formatRegistryStatus(home, supFlag.supervisor ? { supervisor: supFlag.supervisor } : {}),
        home,
      ),
    );
    return 0;
  }
  const workspace = await resolveWorkspace(cwd, trimmedWorkspace);
  return printStatus(workspace, entryPath, stdout, deps);
}
