/** v2 CLI: init, doctor, run, supervise, chat, and status. */
import { homedir } from 'node:os';
import { fileURLToPath } from 'node:url';

import {
  childSpawn,
  parseCliArgs,
  USAGE,
  V2_COMMANDS,
  type CliContext,
  type CliDeps,
} from './cli/args.ts';
import { handleChat } from './cli/chat.ts';
import {
  handleDoctor,
  handleLaunchdPlist,
  handleMcp,
  handleRollback,
  handleRun,
  handleSystemdUnit,
} from './cli/daemon.ts';
import { handleInbox, handleOutbox } from './cli/inbox-outbox.ts';
import { handleAdd, handleInit, handleInstall, handleStatus } from './cli/project.ts';
import { handleSupervise, handleSupervisor } from './cli/supervisor.ts';

export {
  checkMacosTccWarnings,
  collapseHomebrewNodePath,
  findTccProtectedFolder,
  isHomebrewCellarNodePath,
  LAUNCHD_SUPERVISOR,
  loadRollbackUnitTemplate,
  loadUnitTemplate,
  renderGlobalLaunchdPlist,
  renderGlobalSystemdUnit,
  renderLaunchdPlist,
  renderSystemdUnit,
  TCC_DIAGNOSTIC_COMMAND,
  type GlobalServiceUnitInput,
  type LaunchdPlistInput,
  type UnitInput,
} from './service-units.ts';

export { type CliDeps } from './cli/args.ts';
export {
  DEFAULT_SETTINGS,
  examScorerScriptPath,
  resolvePackageRoot,
} from './cli/project.ts';
export {
  buildProductionRunContext,
  buildUpgradeHooks,
  clearRefusedMarker,
  finishConfigRefusal,
  productionUsageSpawn,
  REFUSED_MARKER,
  refusedMarkerPath,
  resolveProductionClients,
  writeRefusedMarker,
} from './cli/daemon.ts';

const COMMAND_HANDLERS: Record<string, (ctx: CliContext) => Promise<number>> = {
  init: handleInit,
  install: handleInstall,
  add: handleAdd,
  supervise: handleSupervise,
  chat: handleChat,
  supervisor: handleSupervisor,
  inbox: handleInbox,
  outbox: handleOutbox,
  'launchd-plist': handleLaunchdPlist,
  'systemd-unit': handleSystemdUnit,
  doctor: handleDoctor,
  rollback: handleRollback,
  run: handleRun,
  status: handleStatus,
  mcp: handleMcp,
};

export async function main(argv: string[], deps: CliDeps = {}): Promise<number> {
  const env = deps.env ?? process.env;
  const cwd = deps.cwd ?? process.cwd();
  const home = deps.home ?? homedir();
  const stdin = deps.stdin ?? process.stdin;
  const stdout = deps.stdout ?? process.stdout;
  const stderr = deps.stderr ?? process.stderr;
  const isTTY = deps.isTTY ?? Boolean((stdin as { isTTY?: boolean }).isTTY);
  const entryPath = deps.entryPath ?? fileURLToPath(new URL('../bin/solosteward.ts', import.meta.url));
  const spawnFn = childSpawn(deps.spawnFn, env);

  const cmd = argv[0];
  if (!cmd || !V2_COMMANDS.has(cmd)) {
    if (cmd) stderr.write(`solosteward: unknown command: ${cmd}\n`);
    stderr.write(USAGE);
    return 2;
  }

  const parsed = parseCliArgs(argv, cmd, stderr);
  if (!parsed) return 2;

  const workspaceFlag = parsed.values.workspace ?? parsed.values.repo;
  const ctx: CliContext = {
    cmd,
    parsed,
    workspaceFlag,
    env,
    cwd,
    home,
    stdin,
    stdout,
    stderr,
    isTTY,
    entryPath,
    spawnFn,
    deps,
  };

  try {
    return await COMMAND_HANDLERS[cmd](ctx);
  } catch (err) {
    const raw = String(err instanceof Error ? err.message : err);
    // '' would insert '~' between every character; '/' would replace every slash.
    const message = home === '' || home === '/' ? raw : raw.replaceAll(home, '~');
    if (message.includes('not a git work tree')) {
      stderr.write('solosteward: not a git work tree\n');
      return 2;
    }
    stderr.write(`solosteward ${cmd}: ${message}\n`);
    return 1;
  }
}
