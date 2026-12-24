import { spawn, type StdioOptions } from 'node:child_process';
import { constants } from 'node:fs';
import { access } from 'node:fs/promises';
import { resolve } from 'node:path';
import { parseArgs } from 'node:util';

import type { HarnessAdapter } from '../harness.ts';
import type { InboundWebhookServer } from '../inbox-ingest.ts';
import type { GitClient } from '../intake.ts';
import type { LaneForge } from '../lanes.ts';
import type { WebhookFetch } from '../outbox.ts';
import type { NativeRunner, RunContext, runLoop } from '../pipeline.ts';
import type { ProjectRecord } from '../registry.ts';
import type { OutboxSink, SupervisorBinding } from '../supervisor-control.ts';
import { CAPTURE_STDIO, type ProcessSpawn } from '../types.ts';

export const V2_COMMANDS = new Set([
  'init',
  'doctor',
  'run',
  'status',
  'rollback',
  'install',
  'launchd-plist',
  'systemd-unit',
  'add',
  'supervise',
  'chat',
  'supervisor',
  'inbox',
  'outbox',
  'mcp',
]);

export const USAGE = `usage: solosteward <command> [--workspace <path>]
  init [--workspace <path>] [--e2e-command <cmd>] [--required-check <name>]...
                                  write .solosteward/settings.json and an empty state directory
  add <repo-path-or-owner/repo> [--supervisor <name>]
                                  register a project and migrate settings once
  install --sha <sha> --repo <checkout> [--releases <dir>]
                                  extract a pin and point current/active at it (idempotent)
  launchd-plist --workspace <ws> [--releases <dir>]
                                  print a LaunchAgent plist to stdout (does not call launchctl)
  launchd-plist --global --log-dir <dir> [--releases <dir>]
                                  print the machine supervisor plist
  systemd-unit --global --log-dir <dir> [--releases <dir>]
                                  print the machine supervisor systemd --user unit
  doctor [--workspace <path>]     validate settings, harness, and production dependencies (exit 78 on failure)
  run [--workspace <path>]        doctor, then the queue-draining daemon
  supervise                       keep the supervisor session alive (liveness, crash-restart, pin upgrade)
  chat [<message>] [--supervisor <name>] [--workspace <path>] [--harness <name>] [--model <name>] [--effort <level>] [--reset] [--stop] [--history] [--status]
                                  open, resume, or message the persistent supervisor session
  supervisor [<message>] [--supervisor <name>] [--status] [--reset] [--stop] [--history]
                                  interactive TTY supervisor picker and chat REPL (or one-shot / status)
  supervisor add <name> [--harness <name>] [--model <name>] [--effort <level>] [--worktree <path>] [--webhook-url <url>]
                                  register a named supervisor and optionally write its config
  supervisor list [--json]        list registered supervisors and their bound projects
  supervisor bind <project> [<supervisor>]
                                  bind a registered project to a supervisor
  supervisor unbind <project>     unbind a project back to the default supervisor
  inbox serve [--host <ip>] [--port <n>] [--secret <s|env>]
                                  run the local HTTP webhook receiver for supervisor-inbox
  inbox send --text <msg> [--supervisor <name>] [--channel <ch>] [--sender <id>] [--external-id <id>] [--issue <n>] [--slug <name>] [--json]
                                  record a deduplicated inbound message in the supervisor inbox
  inbox list [--supervisor <name>] [--pending] [--json]
                                  list supervisor inbox notices
  outbox list [--supervisor <name>] [--status <pending|delivered|dead_letter>] [--channel <ch>] [--json]
                                  list supervisor outbox entries
  outbox flush [--supervisor <name>] [--channel <ch>]
                                  deliver pending supervisor outbox entries via configured webhooks
  rollback [--workspace <path>]   restore the previous pin after a failed upgrade (oneshot)
  status [--supervisor <name>]    list every project and lane
  status [--workspace <path>]     print the pinned version, the last journal record, and counters (starts no role)
  mcp [--supervisor <name>] [--workspace <path>]
                                  run the stdio JSON-RPC 2.0 MCP server (status, queue, inbox, chat)
`;

export type CliDeps = {
  env?: NodeJS.ProcessEnv;
  cwd?: string;
  home?: string;
  platform?: NodeJS.Platform;
  stdin?: NodeJS.ReadableStream & { isTTY?: boolean };
  stdout?: NodeJS.WriteStream;
  stderr?: NodeJS.WriteStream;
  isTTY?: boolean;
  entryPath?: string;
  spawnFn?: ProcessSpawn;
  /** Test hook: override exam scorer output instead of spawning scripts/v2-exam-scorer.mjs. */
  examScorerOutput?: (workspace: string, packageRoot: string) => Promise<string>;
  runLoop?: typeof runLoop;
  /** Test hook: skip a second daemon cycle. */
  runOnce?: boolean;
  forge?: RunContext['forge'];
  git?: GitClient;
  native?: NativeRunner | null;
  resolveProductionClients?: (
    workspace: string,
  ) => Promise<{ forge: NonNullable<RunContext['forge']>; git: GitClient }>;
  /** Test hook: supervisor harness for `chat` and `supervise`. */
  supervisorBinding?: SupervisorBinding;
  supervisorAdapter?: HarnessAdapter;
  openForge?: (project: ProjectRecord) => Promise<LaneForge>;
  outbox?: OutboxSink;
  fetch?: WebhookFetch;
  now?: () => number;
  abortSignal?: AbortSignal;
  onInboxServerReady?: (server: InboundWebhookServer) => void | Promise<void>;
};

function writeStderr(stderr: unknown, text: string): void {
  try {
    if (stderr == null || (typeof stderr !== 'object' && typeof stderr !== 'function')) return;
    const write = (stderr as { write?: unknown }).write;
    if (typeof write !== 'function') return;
    write.call(stderr, text);
  } catch {
    /* nullish or non-writable stderr must not become an unhandled TypeError */
  }
}

function thrownMessage(err: unknown): string {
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

function commandLabel(cmd: unknown): string {
  if (typeof cmd !== 'string' || cmd.includes('\0')) return '';
  return cmd.trim();
}

function isStringArray(value: unknown): value is string[] {
  if (!Array.isArray(value)) return false;
  const length = (value as { length?: unknown }).length;
  if (typeof length !== 'number' || !Number.isInteger(length) || length < 0) return false;
  for (let i = 0; i < length; i += 1) {
    if (typeof value[i] !== 'string') return false;
  }
  return true;
}

function isNonBlankString(value: unknown): value is string {
  return typeof value === 'string' && value.trim() !== '' && !value.includes('\0');
}

function readOwnTrimmedString(env: object, key: unknown): string {
  if (typeof key !== 'string' || key.trim() === '') return '';
  try {
    if (!Object.hasOwn(env, key)) return '';
    const value = (env as Record<string, unknown>)[key];
    return typeof value === 'string' ? value.trim() : '';
  } catch {
    return '';
  }
}

export function parseCliArgs(argv: unknown, cmd: unknown, stderr: unknown) {
  try {
    if (!isStringArray(argv)) {
      writeStderr(stderr, `solosteward: argv must be an array of strings\n${USAGE}`);
      return null;
    }
    return parseArgs({
      args: argv,
      options: {
        workspace: { type: 'string' },
        repo: { type: 'string' },
        releases: { type: 'string' },
        sha: { type: 'string' },
        'e2e-command': { type: 'string' },
        'required-check': { type: 'string', multiple: true },
        global: { type: 'boolean', default: false },
        'log-dir': { type: 'string' },
        harness: { type: 'string' },
        model: { type: 'string' },
        effort: { type: 'string' },
        supervisor: { type: 'string' },
        worktree: { type: 'string' },
        'webhook-url': { type: 'string' },
        message: { type: 'string', short: 'm' },
        reset: { type: 'boolean', default: false },
        stop: { type: 'boolean', default: false },
        history: { type: 'boolean', default: false },
        host: { type: 'string' },
        port: { type: 'string' },
        ['secret']: { type: 'string' },
        text: { type: 'string' },
        channel: { type: 'string' },
        sender: { type: 'string' },
        'external-id': { type: 'string' },
        issue: { type: 'string' },
        slug: { type: 'string' },
        pending: { type: 'boolean', default: false },
        status: cmd === 'chat' || cmd === 'supervisor'
          ? { type: 'boolean', default: false }
          : { type: 'string' },
        json: { type: 'boolean', default: false },
      },
      allowPositionals: true,
      strict: true,
    });
  } catch (err) {
    writeStderr(stderr, `solosteward: ${thrownMessage(err)}\n${USAGE}`);
    return null;
  }
}

export type ParsedCliArgs = NonNullable<ReturnType<typeof parseCliArgs>>;

export type CliContext = {
  cmd: string;
  parsed: ParsedCliArgs;
  workspaceFlag: string | undefined;
  env: NodeJS.ProcessEnv;
  cwd: string;
  home: string;
  stdin: NodeJS.ReadableStream & { isTTY?: boolean };
  stdout: NodeJS.WriteStream;
  stderr: NodeJS.WriteStream;
  isTTY: boolean;
  entryPath: string;
  spawnFn: ProcessSpawn;
  deps: CliDeps;
};

export function readEnvString(env: unknown, primary: unknown, fallback: unknown): string {
  if (env == null || typeof env !== 'object') return '';
  const primaryVal = readOwnTrimmedString(env, primary);
  if (primaryVal) return primaryVal;
  return readOwnTrimmedString(env, fallback);
}

function rejectSpawnArgs(command: unknown, args: unknown): { command: string; args: string[] } {
  if (!isNonBlankString(command)) {
    throw new TypeError('command must be a non-blank string without NUL bytes');
  }
  if (!Array.isArray(args)) {
    throw new TypeError('args must be an array of strings without NUL bytes');
  }
  const copy: string[] = [];
  try {
    const length = (args as { length?: unknown }).length;
    if (typeof length !== 'number' || !Number.isInteger(length) || length < 0) {
      throw new TypeError('args must be an array of strings without NUL bytes');
    }
    for (let i = 0; i < length; i += 1) {
      const entry = args[i];
      if (typeof entry !== 'string' || entry.includes('\0')) {
        throw new TypeError('args must be an array of strings without NUL bytes');
      }
      copy.push(entry);
    }
  } catch (err) {
    if (err instanceof TypeError && err.message === 'args must be an array of strings without NUL bytes') throw err;
    throw new TypeError('args must be an array of strings without NUL bytes');
  }
  return { command, args: copy };
}

function readSpawnOptions(options: unknown, fallbackEnv: unknown): { cwd?: string; env?: NodeJS.ProcessEnv; stdio: StdioOptions } {
  const out: { cwd?: string; env?: NodeJS.ProcessEnv; stdio: StdioOptions } = { stdio: CAPTURE_STDIO };
  if (fallbackEnv != null && typeof fallbackEnv === 'object') out.env = fallbackEnv as NodeJS.ProcessEnv;
  if (options == null || typeof options !== 'object') return out;
  try {
    const rec = options as Record<string, unknown>;
    const rawStdio = rec.stdio;
    if (rawStdio) out.stdio = (Array.isArray(rawStdio) ? [...rawStdio] : rawStdio) as StdioOptions;
    if (rec.env != null && typeof rec.env === 'object') out.env = rec.env as NodeJS.ProcessEnv;
    if (typeof rec.cwd === 'string' && !rec.cwd.includes('\0') && rec.cwd.trim() !== '') out.cwd = rec.cwd;
  } catch {
    out.stdio = CAPTURE_STDIO;
    delete out.cwd;
    if (fallbackEnv != null && typeof fallbackEnv === 'object') out.env = fallbackEnv as NodeJS.ProcessEnv;
    else delete out.env;
  }
  return out;
}

export function childSpawn(parent: unknown, env: unknown): ProcessSpawn {
  if (parent !== undefined && typeof parent !== 'function') {
    throw new TypeError('childSpawn parent must be a function');
  }
  if (typeof parent === 'function') return parent as ProcessSpawn;
  return (command, args, options) => {
    const validated = rejectSpawnArgs(command, args);
    const spawnOptions = readSpawnOptions(options, env);
    // Default pipes leave stdin open; CLIs such as `pi -p` then wait for EOF until the harness timeout.
    return spawn(validated.command, validated.args, spawnOptions);
  };
}

export async function resolveWorkspace(cwd: unknown, flag: unknown): Promise<string> {
  if (!isNonBlankString(cwd)) {
    throw new Error('cwd must be a non-blank string without NUL bytes');
  }
  let relative = '.';
  if (flag !== undefined) {
    if (!isNonBlankString(flag)) {
      throw new Error('workspace must be a non-blank string without NUL bytes');
    }
    relative = flag;
  }
  let workspace: string;
  try {
    workspace = resolve(cwd, relative);
  } catch {
    throw new Error('workspace must be a non-blank string without NUL bytes');
  }
  try {
    await access(joinWorktreeGit(workspace), constants.F_OK);
  } catch {
    throw new Error('not a git work tree');
  }
  return workspace;
}

function joinWorktreeGit(workspace: string): string {
  return resolve(workspace, '.git');
}

function supervisorPrefix(cmd: unknown): string {
  const label = commandLabel(cmd);
  return label ? `solosteward ${label}` : 'solosteward';
}

export async function resolveSupervisorFlag(
  raw: unknown,
  cmd: unknown,
  stderr: unknown,
): Promise<{ ok: true; supervisor?: string } | { ok: false; code: number }> {
  if (raw === undefined) return { ok: true, supervisor: undefined };
  const prefix = supervisorPrefix(cmd);
  if (typeof raw !== 'string') {
    writeStderr(stderr, `${prefix}: --supervisor must be a string\n`);
    return { ok: false, code: 2 };
  }
  if (raw.includes('\0')) {
    writeStderr(stderr, `${prefix}: --supervisor must not contain NUL bytes\n`);
    return { ok: false, code: 2 };
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    writeStderr(stderr, `${prefix}: --supervisor must not be empty\n`);
    return { ok: false, code: 2 };
  }
  try {
    const { assertSafeSupervisorName } = await import('../registry.ts');
    return { ok: true, supervisor: assertSafeSupervisorName(trimmed) };
  } catch (err) {
    writeStderr(stderr, `${prefix}: ${thrownMessage(err)}\n`);
    return { ok: false, code: 2 };
  }
}
