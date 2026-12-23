import { readFile } from 'node:fs/promises';

import type { HarnessAdapter } from '../harness.ts';
import type { LaneForge } from '../lanes.ts';
import type { WebhookFetch } from '../outbox.ts';
import type { GlobalConfig, ProjectConfig } from '../project-config.ts';
import type { ProjectRecord } from '../registry.ts';
import type { OutboxSink, SupervisorBinding } from '../supervisor-control.ts';
import type { ProcessSpawn } from '../types.ts';
import { resolveSupervisorFlag, resolveWorkspace, type CliContext } from './args.ts';
import { runSupervisorRepl } from './chat-repl.ts';

export async function readSupervisorConfigRow(path: string): Promise<Record<string, unknown> | null> {
  try {
    const parsed = JSON.parse(await readFile(path, 'utf8')) as unknown;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? parsed as Record<string, unknown>
      : null;
  } catch {
    return null;
  }
}

export function stringField(row: Record<string, unknown> | null, key: string): string {
  return row && Object.hasOwn(row, key) && typeof row[key] === 'string'
    ? (row[key] as string).trim()
    : '';
}

function normalizeOptionalFlag(
  raw: string | undefined,
  flag: string,
  cmd: string,
  stderr: NodeJS.WriteStream,
): { ok: true; value: string | undefined } | { ok: false; code: number } {
  if (raw === undefined) return { ok: true, value: undefined };
  const trimmed = raw.trim();
  if (!trimmed) {
    stderr.write(`solosteward ${cmd}: ${flag} must not be empty\n`);
    return { ok: false, code: 2 };
  }
  return { ok: true, value: trimmed };
}

function pickSupervisorRole(config: ProjectConfig | undefined, globalConfig?: GlobalConfig) {
  const explicit = config?.roles.supervisor ?? globalConfig?.supervisor;
  if (explicit && (explicit.harness === 'agy' || explicit.harness === 'command' || Boolean(explicit.command))) {
    return explicit;
  }
  if (!config) return undefined;
  for (const name of ['splitter', 'implementer'] as const) {
    const role = config.roles[name];
    if (role.harness === 'agy' || role.harness === 'command' || Boolean(role.command)) return role;
  }
  return undefined;
}

export type SupervisorChatOptions = {
  home: string;
  cwd: string;
  env: NodeJS.ProcessEnv;
  stdin: NodeJS.ReadableStream & { isTTY?: boolean };
  stdout: NodeJS.WriteStream;
  stderr: NodeJS.WriteStream;
  isTTY: boolean;
  spawnFn: ProcessSpawn;
  supervisor?: string;
  workspaceFlag?: string;
  status?: boolean;
  prompt: string;
  harness?: string;
  model?: string;
  effort?: string;
  reset?: boolean;
  stop?: boolean;
  history?: boolean;
  abortSignal?: AbortSignal;
  supervisorAdapter?: HarnessAdapter;
  supervisorBinding?: SupervisorBinding;
  openForge?: (project: ProjectRecord) => Promise<LaneForge>;
  outbox?: OutboxSink;
  fetch?: WebhookFetch;
};

export async function createSupervisorChatContext(opts: SupervisorChatOptions, supervisor?: string) {
  const workspaceFlag = opts.workspaceFlag === undefined ? undefined : opts.workspaceFlag.trim();
  if (opts.workspaceFlag !== undefined && !workspaceFlag) {
    throw new Error('--workspace must not be empty');
  }
  const { createSupervisorSessionRunner } = await import('../supervisor-session.ts');
  const {
    DEFAULT_SUPERVISOR,
    loadRegistry,
    loadSupervisorSession,
    projectsForSupervisor,
    supervisorConfigPath,
  } = await import('../registry.ts');
  const { loadGlobalConfig, loadProjectConfig } = await import('../project-config.ts');
  const { createHarness } = await import('../harness.ts');

  const isNamed = supervisor !== undefined && supervisor !== DEFAULT_SUPERVISOR;
  const [existing, registry, ownedProjects, globalConfig, baseConfigRow, namedConfigRow] = await Promise.all([
    loadSupervisorSession(opts.home, supervisor),
    loadRegistry(opts.home),
    projectsForSupervisor(opts.home, supervisor),
    loadGlobalConfig(opts.home).catch(() => ({})),
    readSupervisorConfigRow(supervisorConfigPath(opts.home, DEFAULT_SUPERVISOR)),
    isNamed ? readSupervisorConfigRow(supervisorConfigPath(opts.home, supervisor)) : Promise.resolve(null),
  ]);
  const configWorktree = (isNamed ? stringField(namedConfigRow, 'worktree') : '') || stringField(baseConfigRow, 'worktree');
  const worktree = workspaceFlag
    ? await resolveWorkspace(opts.cwd, workspaceFlag)
    : (ownedProjects[0]?.checkout || configWorktree || registry.projects[0]?.checkout || opts.cwd);

  let projectConfig;
  try {
    projectConfig = await loadProjectConfig(worktree);
  } catch {
    projectConfig = undefined;
  }

  const roleConfig = pickSupervisorRole(projectConfig, globalConfig);
  const configHarness = stringField(namedConfigRow, 'harness') || stringField(baseConfigRow, 'harness');
  const configModel = stringField(namedConfigRow, 'model') || stringField(baseConfigRow, 'model');
  const configEffort = stringField(namedConfigRow, 'effort') || stringField(baseConfigRow, 'effort');
  const configCommand = stringField(namedConfigRow, 'command') || stringField(baseConfigRow, 'command');
  const harness = opts.harness?.trim() || existing?.harness || configHarness || roleConfig?.harness || 'agy';
  const model = opts.model?.trim() || existing?.model || configModel || roleConfig?.model || 'gemini-2.5-pro';
  const effort = opts.effort?.trim() || configEffort || roleConfig?.effort;
  const adapter = opts.supervisorBinding?.adapter ?? opts.supervisorAdapter ?? createHarness({
    role: { harness, model, effort, command: configCommand || roleConfig?.command, jsonSchema: roleConfig?.jsonSchema },
    spawn: opts.spawnFn,
    env: opts.env,
  });

  const runner = createSupervisorSessionRunner({
    home: opts.home,
    supervisor,
    adapter,
    worktree,
    model,
    effort,
  });
  const binding: SupervisorBinding = opts.supervisorBinding ?? { adapter, model, effort, worktree };

  return { runner, binding, harness, model };
}

export async function runSupervisorChat(cmd: string, opts: SupervisorChatOptions): Promise<number> {
  let explicitSupervisor: string | undefined;
  if (opts.supervisor !== undefined) {
    const { assertSafeSupervisorName, hasSupervisor } = await import('../registry.ts');
    try {
      explicitSupervisor = assertSafeSupervisorName(opts.supervisor.trim());
    } catch (err) {
      opts.stderr.write(`solosteward ${cmd}: ${err instanceof Error ? err.message : String(err)}\n`);
      return 2;
    }
    if (!(await hasSupervisor(opts.home, explicitSupervisor))) {
      opts.stderr.write(`solosteward ${cmd}: unknown supervisor "${explicitSupervisor}"\n`);
      return 2;
    }
  }

  if (opts.history) {
    const { formatChatHistory, readTranscript } = await import('../supervisor-control.ts');
    const history = formatChatHistory(await readTranscript(opts.home, explicitSupervisor));
    opts.stdout.write(history ? `${history}\n` : 'supervisor session history: (empty)\n');
    return 0;
  }
  const { resetSupervisorSession } = await import('../supervisor-session.ts');
  if (opts.reset) {
    await resetSupervisorSession(opts.home, explicitSupervisor);
    opts.stdout.write('supervisor session reset\n');
    return 0;
  }

  if (opts.status) {
    const { loadSupervisorSession } = await import('../registry.ts');
    const session = await loadSupervisorSession(opts.home, explicitSupervisor);
    const { formatRegistryStatus } = await import('../supervisor.ts');
    if (session) {
      opts.stdout.write(
        `supervisor session: ${session.sessionId} (status=${session.status}, turns=${session.turnCount}, harness=${session.harness ?? 'unknown'}, model=${session.model ?? 'unknown'})\n`,
      );
    } else {
      opts.stdout.write('supervisor session: none\n');
    }
    opts.stdout.write(
      (await formatRegistryStatus(opts.home, explicitSupervisor !== undefined ? { supervisor: explicitSupervisor } : {}))
        .replaceAll(opts.home, '~'),
    );
    return 0;
  }

  if (cmd === 'supervisor' && opts.isTTY && !opts.prompt && !opts.status && !opts.stop) {
    return runSupervisorRepl(cmd, opts, explicitSupervisor);
  }

  const { runner, binding, harness, model } = await createSupervisorChatContext(opts, explicitSupervisor);

  if (opts.stop) {
    const stopped = await runner.stop();
    opts.stdout.write(stopped ? `supervisor session ${stopped.sessionId} stopped\n` : 'supervisor session: none\n');
    return 0;
  }

  if (!opts.prompt) {
    const { session, resumed } = await runner.startOrResume();
    const { formatRegistryStatus } = await import('../supervisor.ts');
    opts.stdout.write(
      `supervisor session: ${session.sessionId} (${resumed ? 'resumed' : 'opened'}, status=${session.status}, turns=${session.turnCount}, harness=${session.harness ?? harness}, model=${session.model ?? model})\n`,
    );
    opts.stdout.write(
      (await formatRegistryStatus(opts.home, explicitSupervisor !== undefined ? { supervisor: explicitSupervisor } : {}))
        .replaceAll(opts.home, '~'),
    );
    return 0;
  }

  const { createDefaultOutboxSink } = await import('../outbox.ts');
  const { runSupervisorChat: talk } = await import('../supervisor-control.ts');
  const { formatRegistryStatus, runRegisteredCycles } = await import('../supervisor.ts');
  const outbox = opts.outbox ?? createDefaultOutboxSink(opts.home, {
    supervisor: explicitSupervisor,
    env: opts.env,
    fetch: opts.fetch,
  });
  try {
    const result = await talk({
      home: opts.home,
      supervisor: explicitSupervisor,
      message: opts.prompt,
      status: await formatRegistryStatus(opts.home, explicitSupervisor !== undefined ? { supervisor: explicitSupervisor } : {}),
      deps: {
        binding,
        supervisor: explicitSupervisor,
        spawn: opts.spawnFn,
        env: opts.env,
        openForge: opts.openForge,
        outbox,
        advance: () => runRegisteredCycles(opts.home, {
          home: opts.home,
          supervisor: explicitSupervisor,
          env: opts.env,
          spawn: opts.spawnFn,
        }),
      },
    });
    if (result.text) opts.stdout.write(result.text.endsWith('\n') ? result.text : `${result.text}\n`);
    return 0;
  } catch (err) {
    opts.stderr.write(`solosteward ${cmd}: ${err instanceof Error ? err.message : String(err)}\n`);
    return 1;
  }
}

export async function handleChat(ctx: CliContext): Promise<number> {
  const { cmd, parsed, workspaceFlag, home, cwd, env, stdin, stdout, stderr, isTTY, spawnFn, deps } = ctx;
  const supFlag = await resolveSupervisorFlag(parsed.values.supervisor, cmd, stderr);
  if (!supFlag.ok) return supFlag.code;
  const wsFlag = normalizeOptionalFlag(workspaceFlag, '--workspace', cmd, stderr);
  if (!wsFlag.ok) return wsFlag.code;
  const harnessFlag = normalizeOptionalFlag(parsed.values.harness, '--harness', cmd, stderr);
  if (!harnessFlag.ok) return harnessFlag.code;
  const modelFlag = normalizeOptionalFlag(parsed.values.model, '--model', cmd, stderr);
  if (!modelFlag.ok) return modelFlag.code;
  const effortFlag = normalizeOptionalFlag(parsed.values.effort, '--effort', cmd, stderr);
  if (!effortFlag.ok) return effortFlag.code;
  const messageFlag = normalizeOptionalFlag(parsed.values.message, '--message', cmd, stderr);
  if (!messageFlag.ok) return messageFlag.code;
  return runSupervisorChat(cmd, {
    home,
    cwd,
    env,
    stdin,
    stdout,
    stderr,
    isTTY,
    spawnFn,
    supervisor: supFlag.supervisor,
    workspaceFlag: wsFlag.value,
    status: parsed.values.status === true,
    prompt: messageFlag.value ?? parsed.positionals.slice(1).join(' ').trim(),
    harness: harnessFlag.value,
    model: modelFlag.value,
    effort: effortFlag.value,
    reset: parsed.values.reset,
    stop: parsed.values.stop,
    history: parsed.values.history,
    abortSignal: deps.abortSignal,
    supervisorAdapter: deps.supervisorAdapter,
    supervisorBinding: deps.supervisorBinding,
    openForge: deps.openForge,
    outbox: deps.outbox,
    fetch: deps.fetch,
  });
}
