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
import { handleAdd, handleInit, handleInstall, handleStatus, redactHome } from './cli/project.ts';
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

type CommandHandler = (ctx: CliContext) => Promise<number>;

/** Null-prototype so `toString`, `constructor`, and `__proto__` can never resolve as commands. */
export const COMMAND_HANDLERS: Record<string, CommandHandler> = freezeHandlers({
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
});

function freezeHandlers(handlers: Record<string, CommandHandler>): Record<string, CommandHandler> {
  const map: Record<string, CommandHandler> = Object.create(null);
  for (const key of Object.keys(handlers)) {
    if (!Object.hasOwn(handlers, key)) continue;
    map[key] = handlers[key] as CommandHandler;
  }
  return Object.freeze(map);
}

function writeStream(stream: unknown, text: string): void {
  try {
    if (stream == null || (typeof stream !== 'object' && typeof stream !== 'function')) return;
    const write = (stream as { write?: unknown }).write;
    if (typeof write !== 'function') return;
    write.call(stream, text);
  } catch {
    /* nullish or non-writable streams must not become an unhandled TypeError */
  }
}

function formatThrown(err: unknown): string {
  try {
    if (typeof err === 'string') return err;
    if (typeof err === 'symbol') return Symbol.prototype.toString.call(err);
    if (err == null || typeof err === 'number' || typeof err === 'boolean' || typeof err === 'bigint') {
      return String(err);
    }
    if (typeof err === 'function') return '[function]';
    let isError = false;
    try {
      isError = err instanceof Error;
    } catch {
      isError = false;
    }
    if (isError) {
      let message: unknown;
      try {
        message = (err as Error).message;
      } catch {
        return 'Error';
      }
      return typeof message === 'string' && message.length > 0 ? message : 'Error';
    }
    return Object.prototype.toString.call(err);
  } catch {
    return 'unknown error';
  }
}

function safeCommandToken(cmd: unknown): string {
  try {
    if (typeof cmd === 'string') return cmd;
    if (typeof cmd === 'symbol') return Symbol.prototype.toString.call(cmd);
    if (cmd == null || typeof cmd === 'number' || typeof cmd === 'boolean' || typeof cmd === 'bigint') {
      return String(cmd);
    }
    if (typeof cmd === 'function') return '[function]';
    return Object.prototype.toString.call(cmd);
  } catch {
    return 'unknown';
  }
}

function readOwn(record: object, key: string): unknown {
  try {
    if (!Object.hasOwn(record, key)) return undefined;
    return (record as Record<string, unknown>)[key];
  } catch {
    return undefined;
  }
}

function isPlainDeps(value: unknown): value is Record<string, unknown> {
  if (value == null || typeof value !== 'object' || Array.isArray(value)) return false;
  try {
    const proto = Object.getPrototypeOf(value);
    return proto === Object.prototype || proto === null;
  } catch {
    return false;
  }
}

function isWritable(value: unknown): boolean {
  if (value == null || (typeof value !== 'object' && typeof value !== 'function')) return false;
  try {
    return typeof (value as { write?: unknown }).write === 'function';
  } catch {
    return false;
  }
}

function isEnvBag(value: unknown): value is NodeJS.ProcessEnv {
  if (value == null || typeof value !== 'object' || Array.isArray(value)) return false;
  try {
    const proto = Object.getPrototypeOf(value);
    return proto === Object.prototype || proto === null || proto === Object.getPrototypeOf(process.env);
  } catch {
    return false;
  }
}

function isStreamLike(value: unknown): boolean {
  return value != null && (typeof value === 'object' || typeof value === 'function');
}

/** Blank and root homes are valid inputs; redaction skips them so they cannot rewrite the message. */
function isHomeInput(value: unknown): value is string {
  return typeof value === 'string' && !value.includes('\0');
}

function isPathString(value: unknown): value is string {
  return typeof value === 'string' && !value.includes('\0');
}

function isNonBlankPath(value: unknown): value is string {
  return isPathString(value) && value.trim() !== '';
}

type ResolvedInputs = {
  stderr: unknown;
  stdout: unknown;
  stdin: NodeJS.ReadableStream & { isTTY?: boolean };
  env: NodeJS.ProcessEnv;
  cwd: string;
  home: string;
  entryPath: string;
  isTTY: boolean;
  spawnFn: ReturnType<typeof childSpawn>;
  argv: unknown;
  deps: CliDeps;
};

type InputFailure = { ok: false; code: number; stderr: unknown; message?: string };
type InputSuccess = { ok: true } & ResolvedInputs;

function failInput(stderr: unknown, message: string): InputFailure {
  return { ok: false, code: 2, stderr, message: `${message}\n` };
}

function resolveInputs(argv: unknown, deps: unknown): InputSuccess | InputFailure {
  if (!isPlainDeps(deps)) {
    return failInput(process.stderr, 'solosteward: deps must be an object');
  }
  const stderrValue = readOwn(deps, 'stderr');
  const stderr = stderrValue == null ? process.stderr : stderrValue;
  if (stderrValue != null && !isWritable(stderrValue)) {
    return { ok: false, code: 2, stderr };
  }
  const stdoutValue = readOwn(deps, 'stdout');
  if (stdoutValue != null && !isWritable(stdoutValue)) {
    return failInput(stderr, 'solosteward: stdout must be a writable stream');
  }
  const stdout = stdoutValue == null ? process.stdout : stdoutValue;

  const stdinValue = readOwn(deps, 'stdin');
  if (stdinValue != null && !isStreamLike(stdinValue)) {
    return failInput(stderr, 'solosteward: stdin must be a stream');
  }
  const stdin = (stdinValue == null ? process.stdin : stdinValue) as NodeJS.ReadableStream & { isTTY?: boolean };

  const envValue = readOwn(deps, 'env');
  if (envValue != null && !isEnvBag(envValue)) {
    return failInput(stderr, 'solosteward: env must be a plain object');
  }
  const env = (envValue == null ? process.env : envValue) as NodeJS.ProcessEnv;

  const cwdValue = readOwn(deps, 'cwd');
  if (cwdValue != null && !isNonBlankPath(cwdValue)) {
    return failInput(stderr, 'solosteward: cwd must be a non-blank string without NUL');
  }
  const cwd = cwdValue == null ? process.cwd() : cwdValue;

  const homeValue = readOwn(deps, 'home');
  if (homeValue != null && !isHomeInput(homeValue)) {
    return failInput(stderr, 'solosteward: home must be a string without NUL');
  }
  const home = homeValue == null ? homedir() : homeValue;

  const entryValue = readOwn(deps, 'entryPath');
  // Blank entry paths are a supported "no pin" input; only non-strings and NUL must be rejected.
  if (entryValue != null && !isPathString(entryValue)) {
    return failInput(stderr, 'solosteward: entryPath must be a string without NUL');
  }
  const entryPath = entryValue == null
    ? fileURLToPath(new URL('../bin/solosteward.ts', import.meta.url))
    : entryValue;

  const explicitTty = readOwn(deps, 'isTTY');
  let isTTY = false;
  if (typeof explicitTty === 'boolean') {
    isTTY = explicitTty;
  } else if (explicitTty == null) {
    try {
      isTTY = Boolean(stdin.isTTY);
    } catch {
      isTTY = false;
    }
  } else {
    return failInput(stderr, 'solosteward: isTTY must be a boolean');
  }

  const spawnValue = readOwn(deps, 'spawnFn');
  if (spawnValue !== undefined && typeof spawnValue !== 'function') {
    return failInput(stderr, 'solosteward: spawnFn must be a function');
  }
  const spawnFn = childSpawn(spawnValue, env);

  return {
    ok: true,
    stderr,
    stdout,
    stdin,
    env,
    cwd,
    home,
    entryPath,
    isTTY,
    spawnFn,
    argv,
    deps: deps as CliDeps,
  };
}

function rejectArgv(stderr: unknown, argv: unknown): number | string {
  let cmd: unknown;
  try {
    if (!Array.isArray(argv)) {
      writeStream(stderr, `solosteward: argv must be an array of strings\n${USAGE}`);
      return 2;
    }
    cmd = argv[0];
  } catch {
    writeStream(stderr, `solosteward: argv must be an array of strings\n${USAGE}`);
    return 2;
  }
  if (cmd == null || cmd === '') {
    writeStream(stderr, USAGE);
    return 2;
  }
  if (typeof cmd !== 'string') {
    writeStream(stderr, `solosteward: unknown command: ${safeCommandToken(cmd)}\n${USAGE}`);
    return 2;
  }
  if (!cmd || !V2_COMMANDS.has(cmd) || !Object.hasOwn(COMMAND_HANDLERS, cmd)) {
    if (cmd) writeStream(stderr, `solosteward: unknown command: ${cmd}\n`);
    writeStream(stderr, USAGE);
    return 2;
  }
  if (typeof COMMAND_HANDLERS[cmd] !== 'function') {
    writeStream(stderr, `solosteward: unknown command: ${cmd}\n${USAGE}`);
    return 2;
  }
  return cmd;
}

export async function main(argv?: string[], deps?: CliDeps): Promise<number> {
  let stderr: unknown = process.stderr;
  let cmd = '';
  let home = '';
  try {
    const resolved = resolveInputs(argv, deps === undefined ? {} : deps);
    stderr = resolved.stderr;
    if (!resolved.ok) {
      if (resolved.message) writeStream(resolved.stderr, resolved.message);
      return resolved.code;
    }
    home = resolved.home;
    const command = rejectArgv(resolved.stderr, resolved.argv);
    if (typeof command === 'number') return command;
    cmd = command;
    if (!Object.hasOwn(COMMAND_HANDLERS, cmd)) {
      writeStream(resolved.stderr, `solosteward: unknown command: ${cmd}\n${USAGE}`);
      return 2;
    }
    const handler = COMMAND_HANDLERS[cmd];
    if (typeof handler !== 'function') {
      writeStream(resolved.stderr, `solosteward: unknown command: ${cmd}\n${USAGE}`);
      return 2;
    }

    const parsed = parseCliArgs(resolved.argv, cmd, resolved.stderr);
    if (!parsed) return 2;

    const workspaceFlag = parsed.values.workspace ?? parsed.values.repo;
    const ctx: CliContext = {
      cmd,
      parsed,
      workspaceFlag,
      env: resolved.env,
      cwd: resolved.cwd,
      home: resolved.home,
      stdin: resolved.stdin,
      stdout: resolved.stdout as NodeJS.WriteStream,
      stderr: resolved.stderr as NodeJS.WriteStream,
      isTTY: resolved.isTTY,
      entryPath: resolved.entryPath,
      spawnFn: resolved.spawnFn,
      deps: resolved.deps,
    };
    return await handler(ctx);
  } catch (err) {
    const message = redactHome(formatThrown(err), home);
    if (message.includes('not a git work tree')) {
      writeStream(stderr, 'solosteward: not a git work tree\n');
      return 2;
    }
    const prefix = cmd ? `solosteward ${cmd}` : 'solosteward';
    writeStream(stderr, `${prefix}: ${message}\n`);
    return 1;
  }
}
