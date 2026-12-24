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
import type { ProcessSpawn } from '../types.ts';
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

export function refusedMarkerPath(workspace: string): string {
  return join(workspace, '.roundtable', 'state', REFUSED_MARKER);
}

export async function writeRefusedMarker(workspace: string, reason: string): Promise<void> {
  const file = refusedMarkerPath(workspace);
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, `${reason.trim()}\n`, 'utf8');
}

export async function clearRefusedMarker(workspace: string): Promise<void> {
  try {
    await rm(refusedMarkerPath(workspace));
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
  }
}

export async function finishConfigRefusal(workspace: string, env: NodeJS.ProcessEnv, reason: string): Promise<number> {
  if (readEnvString(env, 'SOLOSTEWARD_SUPERVISOR', 'ROUNDTABLE_SUPERVISOR') === LAUNCHD_SUPERVISOR) {
    await writeRefusedMarker(workspace, reason);
  }
  return CONFIG_REFUSAL;
}

export async function resolveProductionClients(
  workspace: string,
): Promise<{ forge: NonNullable<RunContext['forge']>; git: GitClient }> {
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
  return (command, args, options = {}) => spawnFn(command, args, { ...options, cwd: workspace });
}

export function buildUpgradeHooks(workspace: string, spawnFn: ProcessSpawn): UpgradeHooks {
  return {
    async installCandidate(sha, destDir) {
      await extractPinFromGitArchive(workspace, sha, destDir, spawnFn);
    },
    async runDoctor(entryPath, ws) {
      const code = await new Promise<number>((resolveCode, reject) => {
        const child = spawn(process.execPath, [entryPath, 'doctor', '--workspace', ws], { stdio: 'inherit' });
        child.on('error', reject);
        child.on('exit', (c) => resolveCode(c ?? 1));
      });
      if (code === CONFIG_REFUSAL || code !== 0) {
        throw new Error(`doctor: exit ${code}`);
      }
    },
    async runSmoke(entryPath) {
      const installRoot = dirname(dirname(entryPath));
      const code = await new Promise<number>((resolveCode, reject) => {
        const child = spawn(process.execPath, ['--test', SMOKE_TEST], { cwd: installRoot, stdio: 'inherit' });
        child.on('error', reject);
        child.on('exit', (c) => resolveCode(c ?? 1));
      });
      if (code !== 0) throw new Error(`smoke: exit ${code}`);
    },
    async removeCandidate(destDir) {
      await rm(destDir, { recursive: true, force: true });
    },
  };
}

function upgradeForgeFromClients(
  forge: NonNullable<RunContext['forge']>,
): UpgradeForge | null {
  const headFn = (forge as { defaultBranchHead?: UpgradeForge['defaultBranchHead'] }).defaultBranchHead;
  const createIssue = (forge as { createIssue?: UpgradeForge['createIssue'] }).createIssue;
  if (typeof headFn !== 'function' || typeof createIssue !== 'function') return null;
  return {
    defaultBranchHead: () => headFn.call(forge),
    createIssue: (input) => createIssue.call(forge, input),
  };
}

export async function buildProductionRunContext(
  workspace: string,
  entryPath: string,
  deps: CliDeps,
): Promise<RunContext> {
  const env = deps.env ?? process.env;
  const settings = await loadSettings(workspace);
  const spawnFn = deps.spawnFn!;
  const pathEntries = (env.PATH ?? '').split(delimiter).filter(Boolean);

  const native: NativeRunner = deps.native ?? { run: async () => { throw new ConfigRefusal('missing native runner'); } };

  const clients = deps.forge && deps.git
    ? { forge: deps.forge, git: deps.git }
    : await (deps.resolveProductionClients ?? resolveProductionClients)(workspace);

  const adapterSpawn = productionUsageSpawn(workspace, spawnFn);

  const upgradeHooks = buildUpgradeHooks(workspace, spawnFn);
  const upgradeForge = upgradeForgeFromClients(clients.forge);

  return {
    workspace,
    entryPath,
    settings,
    pathEntries,
    native,
    forge: clients.forge,
    git: clients.git,
    spawn: adapterSpawn,
    usageSpawn: productionUsageSpawn(workspace, spawnFn),
    parentEnv: env,
    upgradeHooks,
    upgradeForge: upgradeForge ?? undefined,
  };
}

function resolveReleasesRootOption(
  rawReleases: string | undefined,
  cwd: string,
  home: string,
  env: NodeJS.ProcessEnv,
  command: string,
  stderr: CliContext['stderr'],
): string | null {
  if (rawReleases === undefined) {
    return resolve(cwd, defaultReleasesRoot(home, env));
  }
  const trimmed = rawReleases.trim();
  if (!trimmed) {
    stderr.write(`solosteward ${command}: --releases must not be empty\n`);
    return null;
  }
  return resolve(cwd, trimmed);
}

function rejectBlankWorkspace(
  command: string,
  workspaceFlag: string | undefined,
  stderr: CliContext['stderr'],
): boolean {
  if (typeof workspaceFlag !== 'string' || workspaceFlag.trim()) return false;
  stderr.write(`solosteward ${command}: --workspace is required\n`);
  return true;
}

export async function handleLaunchdPlist(ctx: CliContext): Promise<number> {
  const { parsed, workspaceFlag, cwd, home, env, stdout, stderr } = ctx;
  if (rejectBlankWorkspace('launchd-plist', workspaceFlag, stderr)) return 2;
  if (parsed.values.global) {
    const logDir = parsed.values['log-dir']?.trim();
    if (!logDir) {
      stderr.write('solosteward launchd-plist: --global requires --log-dir\n');
      return 2;
    }
    const releasesRoot = resolveReleasesRootOption(parsed.values.releases, cwd, home, env, 'launchd-plist', stderr);
    if (!releasesRoot) return 2;
    stdout.write(renderGlobalLaunchdPlist({
      releasesRoot,
      logDir: resolve(cwd, logDir),
      nodePath: collapseHomebrewNodePath(process.execPath),
      workingDirectory: defaultWorkingDirectory(home, env),
    }));
    return 0;
  }
  if (!workspaceFlag || !workspaceFlag.trim()) {
    stderr.write('solosteward launchd-plist: --workspace is required\n');
    return 2;
  }
  const workspace = await resolveWorkspace(cwd, workspaceFlag);
  const releasesRoot = resolveReleasesRootOption(parsed.values.releases, cwd, home, env, 'launchd-plist', stderr);
  if (!releasesRoot) return 2;
  stdout.write(renderLaunchdPlist({
    workspace,
    releasesRoot,
    nodePath: process.execPath,
  }));
  return 0;
}

export async function handleSystemdUnit(ctx: CliContext): Promise<number> {
  const { parsed, workspaceFlag, cwd, home, env, stdout, stderr } = ctx;
  if (rejectBlankWorkspace('systemd-unit', workspaceFlag, stderr)) return 2;
  if (!parsed.values.global) {
    stderr.write('solosteward systemd-unit: --global is required\n');
    return 2;
  }
  const logDir = parsed.values['log-dir']?.trim();
  if (!logDir) {
    stderr.write('solosteward systemd-unit: --global requires --log-dir\n');
    return 2;
  }
  const releasesRoot = resolveReleasesRootOption(parsed.values.releases, cwd, home, env, 'systemd-unit', stderr);
  if (!releasesRoot) return 2;
  stdout.write(renderGlobalSystemdUnit({
    releasesRoot,
    logDir: resolve(cwd, logDir),
    nodePath: process.execPath,
  }));
  return 0;
}

export async function handleDoctor(ctx: CliContext): Promise<number> {
  const { cwd, workspaceFlag, env, entryPath, deps, stdout, stderr } = ctx;
  const workspace = await resolveWorkspace(cwd, workspaceFlag);
  try {
    const settings = await loadSettings(workspace);
    const pathEntries = (env.PATH ?? '').split(delimiter).filter(Boolean);
    const native: NativeRunner = deps.native ?? { run: async () => { throw new ConfigRefusal('missing native runner'); } };
    await pipelineDoctor({
      workspace,
      entryPath,
      settings,
      pathEntries,
      native,
    });
    await (deps.resolveProductionClients ?? resolveProductionClients)(workspace);
    await clearRefusedMarker(workspace);
    stdout.write(`solosteward doctor: ok (${settings.e2e.checkName})\n`);
    return 0;
  } catch (err) {
    if (err instanceof ConfigRefusal) {
      stderr.write(`solosteward doctor: ${err.message}\n`);
      return await finishConfigRefusal(workspace, env, err.message);
    }
    throw err;
  }
}

export async function handleRollback(ctx: CliContext): Promise<number> {
  const { cwd, workspaceFlag, entryPath, deps, stdout, stderr } = ctx;
  const workspace = await resolveWorkspace(cwd, workspaceFlag);
  const releasesRoot = releasesRootForEntry(entryPath);
  const failedSha = await resolvePinnedSha(entryPath, releasesRoot);
  const clients = deps.forge && deps.git
    ? { forge: deps.forge }
    : await (deps.resolveProductionClients ?? resolveProductionClients)(workspace);
  const upgradeForge = upgradeForgeFromClients(clients.forge);
  if (!upgradeForge) {
    stderr.write('solosteward rollback: missing forge client\n');
    return 1;
  }
  const ok = await runPinRollback({
    workspace,
    releasesRoot,
    failedSha,
    forge: upgradeForge,
  });
  if (!ok) {
    stderr.write('solosteward rollback: no previous pin to restore\n');
    return 1;
  }
  stdout.write('solosteward rollback: restored previous pin\n');
  return 0;
}

export async function handleRun(ctx: CliContext): Promise<number> {
  const { cwd, workspaceFlag, env, entryPath, spawnFn, deps, stderr } = ctx;
  const runLoopFn = deps.runLoop ?? runLoop;
  const workspace = await resolveWorkspace(cwd, workspaceFlag);
  if (readEnvString(env, 'SOLOSTEWARD_SUPERVISOR', 'ROUNDTABLE_SUPERVISOR') === LAUNCHD_SUPERVISOR) {
    const starts = await recordSupervisedStart(workspace);
    if (supervisedStartLimitExceeded(starts)) {
      const releasesRoot = releasesRootForEntry(entryPath);
      const failedSha = await resolvePinnedSha(entryPath, releasesRoot);
      const clients = deps.forge && deps.git
        ? { forge: deps.forge }
        : await (deps.resolveProductionClients ?? resolveProductionClients)(workspace);
      const upgradeForge = upgradeForgeFromClients(clients.forge);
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
    runCtx = await buildProductionRunContext(workspace, entryPath, { ...deps, spawnFn });
  } catch (err) {
    if (err instanceof ConfigRefusal) {
      stderr.write(`solosteward run: ${err.message}\n`);
      return await finishConfigRefusal(workspace, env, err.message);
    }
    throw err;
  }
  // Config refusal exits 78; launchd restarts after ThrottleInterval (720s), so at most
  // five starts per hour — below the sixth-start rollback threshold.
  try {
    const pathEntries = (env.PATH ?? '').split(delimiter).filter(Boolean);
    const native: NativeRunner = deps.native ?? { run: async () => { throw new ConfigRefusal('missing native runner'); } };
    await pipelineDoctor({
      workspace,
      entryPath,
      settings: runCtx.settings,
      pathEntries,
      native,
    });
  } catch (err) {
    if (err instanceof ConfigRefusal) {
      stderr.write(`solosteward run: ${err.message}\n`);
      return await finishConfigRefusal(workspace, env, err.message);
    }
    throw err;
  }
  const blocked = ['rt-sched.py', 'rt-work.sh', 'runtime/rtd.mjs', 'runtime/lib/cli.mjs'];
  const guardSpawn: ProcessSpawn = (command, args, options) => {
    const joined = [command, ...args].join(' ');
    for (const frag of blocked) {
      if (joined.includes(frag)) {
        throw new Error(`refusing to start host scheduler path: ${frag}`);
      }
    }
    return spawnFn(command, args, options);
  };
  runCtx.spawn = guardSpawn;
  runCtx.usageSpawn = productionUsageSpawn(workspace, guardSpawn);

  const delay = (ms: number) => new Promise<void>((resolveDelay) => { setTimeout(resolveDelay, ms); });
  for (;;) {
    const code = await runLoopFn({ ...runCtx, spawn: guardSpawn, usageSpawn: runCtx.usageSpawn });
    if (code === CONFIG_REFUSAL) {
      return await finishConfigRefusal(workspace, env, 'configuration refused');
    }
    if (code === UPGRADE_RESTART_EXIT) return code;
    if (code !== 0) return code;
    if (deps.runOnce) return 0;
    await delay(runCtx.settings.limits.pollMs);
  }
}

export async function handleMcp(ctx: CliContext): Promise<number> {
  const { cmd, parsed, workspaceFlag, home, cwd, env, stdin, stdout, stderr, spawnFn, deps } = ctx;
  const supFlag = await resolveSupervisorFlag(parsed.values.supervisor, cmd, stderr);
  if (!supFlag.ok) return supFlag.code;
  const { runMcpServer } = await import('../mcp-server.ts');
  return runMcpServer({
    home,
    cwd,
    env,
    stdin,
    stdout,
    stderr,
    spawnFn,
    supervisor: supFlag.supervisor,
    workspaceFlag,
    now: deps.now,
    abortSignal: deps.abortSignal,
    openForge: deps.openForge,
    supervisorBinding: deps.supervisorBinding,
    supervisorAdapter: deps.supervisorAdapter,
    outbox: deps.outbox,
    fetch: deps.fetch,
  });
}
