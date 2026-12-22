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

export function parseCliArgs(argv: string[], cmd: string, stderr: NodeJS.WriteStream) {
  try {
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
    stderr.write(`solosteward: ${err instanceof Error ? err.message : String(err)}\n${USAGE}`);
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

export function readEnvString(env: NodeJS.ProcessEnv, primary: string, fallback: string): string {
  const primaryVal = typeof env[primary] === 'string' ? env[primary].trim() : '';
  if (primaryVal) return primaryVal;
  return typeof env[fallback] === 'string' ? env[fallback].trim() : '';
}

export function childSpawn(parent: ProcessSpawn | undefined, env: NodeJS.ProcessEnv): ProcessSpawn {
  if (parent) return parent;
  return (command, args, options) => {
    const stdio = (options.stdio ? (Array.isArray(options.stdio) ? [...options.stdio] : options.stdio) : CAPTURE_STDIO) as StdioOptions;
    return spawn(command, args, {
      ...options,
      env: options.env ?? env,
      // Default pipes leave stdin open; CLIs such as `pi -p` then wait for EOF until the harness timeout.
      stdio,
    });
  };
}

export async function resolveWorkspace(cwd: string, flag: string | undefined): Promise<string> {
  const workspace = resolve(cwd, flag ?? '.');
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

export async function resolveSupervisorFlag(
  raw: string | undefined,
  cmd: string,
  stderr: NodeJS.WriteStream,
): Promise<{ ok: true; supervisor?: string } | { ok: false; code: number }> {
  if (raw === undefined) return { ok: true, supervisor: undefined };
  const trimmed = raw.trim();
  if (!trimmed) {
    stderr.write(`solosteward ${cmd}: --supervisor must not be empty\n`);
    return { ok: false, code: 2 };
  }
  try {
    const { assertSafeSupervisorName } = await import('../registry.ts');
    return { ok: true, supervisor: assertSafeSupervisorName(trimmed) };
  } catch (err) {
    stderr.write(`solosteward ${cmd}: ${err instanceof Error ? err.message : String(err)}\n`);
    return { ok: false, code: 2 };
  }
}
