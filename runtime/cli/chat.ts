import { readFile } from 'node:fs/promises';

import type { HarnessAdapter } from '../harness.ts';
import type { LaneForge } from '../lanes.ts';
import type { WebhookFetch } from '../outbox.ts';
import type { RoleConfig } from '../project-config.ts';
import type { ProjectRecord } from '../registry.ts';
import type { OutboxSink, SupervisorBinding } from '../supervisor-control.ts';
import type { ProcessSpawn } from '../types.ts';
import { resolveSupervisorFlag, resolveWorkspace } from './args.ts';
import { runSupervisorRepl } from './chat-repl.ts';
import { redactHome } from './project.ts';

type Writer = { write(chunk: string): unknown };

type ChatHooks = {
  talk?: (input: unknown) => Promise<unknown>;
  formatStatus?: (home: string, scope: unknown) => Promise<unknown>;
  createOutbox?: (home: string, options: unknown) => unknown;
  loadSession?: (home: string, supervisor?: string) => Promise<unknown>;
  loadRegistry?: (home: string) => Promise<unknown>;
  projectsForSupervisor?: (home: string, supervisor?: string) => Promise<unknown>;
  loadGlobalConfig?: (home: string) => Promise<unknown>;
  loadProjectConfig?: (checkout: string) => Promise<unknown>;
  hasSupervisor?: (home: string, supervisor: string) => Promise<unknown>;
  readTranscript?: (home: string, supervisor?: string) => Promise<unknown>;
  resetSession?: (home: string, supervisor?: string) => Promise<unknown>;
};

/** Test-only seam. Production callers never set this symbol. */
export const CHAT_HOOKS = Symbol.for('solosteward.chat.hooks');

const CONTROL_CHARS = /[\u0000-\u001F\u007F]/;
const OPTIONS_ERROR = 'options must be a plain object';

function isError(err: unknown): err is Error {
  try {
    return err instanceof Error;
  } catch {
    return false;
  }
}

function isDataRecord(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  try {
    const proto = Object.getPrototypeOf(value);
    return proto === Object.prototype || proto === null;
  } catch {
    return false;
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

function readIndex(list: unknown[], index: number): unknown {
  try {
    return list[index];
  } catch {
    return undefined;
  }
}

export function formatThrown(err: unknown): string {
  try {
    if (typeof err === 'string') return err;
    if (typeof err === 'symbol') return Symbol.prototype.toString.call(err);
    if (typeof err === 'number' || typeof err === 'boolean' || typeof err === 'bigint' || typeof err === 'undefined') {
      return String(err);
    }
    if (err === null) return 'null';
    if (isError(err) || Object.prototype.toString.call(err) === '[object Error]') {
      try {
        const message = (err as { message?: unknown }).message;
        if (typeof message === 'string') return message;
      } catch {
        return 'Error';
      }
      return 'Error';
    }
    return Object.prototype.toString.call(err);
  } catch {
    return 'unknown error';
  }
}

function quote(value: unknown): string {
  try {
    if (typeof value === 'string') return JSON.stringify(value);
    if (typeof value === 'symbol') return Symbol.prototype.toString.call(value);
    if (value === null) return 'null';
    if (value === undefined) return 'undefined';
    if (typeof value === 'number' || typeof value === 'boolean' || typeof value === 'bigint') return String(value);
    return Object.prototype.toString.call(value);
  } catch {
    return 'unknown';
  }
}

function writeLine(writer: Writer | undefined, line: string): void {
  if (!writer) return;
  try {
    writer.write(line.endsWith('\n') ? line : `${line}\n`);
  } catch {
    // A broken stderr must not become an unhandled TypeError.
  }
}

function writerFrom(value: unknown): Writer | undefined {
  try {
    if (!value || typeof value !== 'object') return undefined;
    if (typeof (value as { write?: unknown }).write !== 'function') return undefined;
    return value as Writer;
  } catch {
    return undefined;
  }
}

function isReadableStream(value: unknown): boolean {
  try {
    if (!value || typeof value !== 'object') return false;
    const stream = value as { on?: unknown; read?: unknown; readable?: unknown };
    return typeof stream.on === 'function' && (typeof stream.read === 'function' || typeof stream.readable === 'boolean');
  } catch {
    return false;
  }
}

function rejectOptions(opts: unknown, message: string): number {
  const stderr = isDataRecord(opts) ? writerFrom(readOwn(opts, 'stderr')) : undefined;
  if (stderr) {
    writeLine(stderr, `solosteward: ${message}`);
    return 2;
  }
  throw new Error(message);
}

function fail(stderr: Writer, command: string, message: string): number {
  writeLine(stderr, `solosteward ${command}: ${message}`);
  return 2;
}

function readHooks(source: object): ChatHooks {
  try {
    const hooks = (source as Record<symbol, unknown>)[CHAT_HOOKS];
    if (!isDataRecord(hooks)) return {};
    return hooks as ChatHooks;
  } catch {
    return {};
  }
}

function normalizeCommand(cmd: unknown): string | null {
  if (typeof cmd !== 'string' || CONTROL_CHARS.test(cmd)) return null;
  const trimmed = cmd.trim();
  if (!trimmed || CONTROL_CHARS.test(trimmed)) return null;
  return trimmed;
}

function nonBlankPath(value: unknown): string | null {
  if (typeof value !== 'string' || value.includes('\0')) return null;
  const trimmed = value.trim();
  return trimmed ? trimmed : null;
}

function optionalFlag(
  value: unknown,
  flag: string,
): { ok: true; value?: string } | { ok: false; message: string } {
  if (value === undefined) return { ok: true, value: undefined };
  if (typeof value !== 'string') return { ok: false, message: `${flag} must be a string (${quote(value)})` };
  if (value.includes('\0')) return { ok: false, message: `${flag} must not contain NUL bytes` };
  const trimmed = value.trim();
  if (!trimmed) return { ok: false, message: `${flag} must not be empty` };
  return { ok: true, value: trimmed };
}

function readProp(value: object, key: string): unknown {
  try {
    return (value as Record<string, unknown>)[key];
  } catch {
    return undefined;
  }
}

function isAdapter(value: unknown): value is HarnessAdapter {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const run = readProp(value, 'run');
  const runSession = readProp(value, 'runSession');
  return typeof run === 'function' || typeof runSession === 'function';
}

function isUsableBinding(value: unknown): value is SupervisorBinding {
  if (!isDataRecord(value) || !isAdapter(readProp(value, 'adapter'))) return false;
  const model = readProp(value, 'model');
  const worktree = readProp(value, 'worktree');
  if (typeof model !== 'string' || model.includes('\0') || model.trim() === '') return false;
  if (typeof worktree !== 'string' || worktree.includes('\0') || worktree.trim() === '') return false;
  const effort = readProp(value, 'effort');
  if (effort !== undefined && (typeof effort !== 'string' || effort.includes('\0') || effort.trim() === '')) return false;
  return true;
}

function isRunnableRole(role: unknown): role is RoleConfig {
  if (!isDataRecord(role)) return false;
  const harness = readOwn(role, 'harness');
  const command = readOwn(role, 'command');
  return harness === 'agy' || harness === 'command'
    || (typeof command === 'string' && command.length > 0 && !command.includes('\0'));
}

function firstCheckout(projects: unknown): string {
  if (!Array.isArray(projects) || projects.length === 0) return '';
  const first = readIndex(projects, 0);
  if (!isDataRecord(first)) return '';
  const checkout = readOwn(first, 'checkout');
  if (typeof checkout !== 'string' || checkout.includes('\0')) return '';
  return checkout.trim();
}

function safeToken(value: unknown): string {
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean' || typeof value === 'bigint') {
    return String(value);
  }
  return 'unknown';
}

function asEnv(value: unknown): NodeJS.ProcessEnv | null {
  if (value === undefined) return process.env;
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return null;
  return value as NodeJS.ProcessEnv;
}

async function loadOrFallback<T>(loader: () => Promise<T>, fallback: T): Promise<T> {
  try {
    return await loader();
  } catch (err) {
    if (isError(err)) throw err;
    return fallback;
  }
}

/**
 * Read a supervisor config JSON object.
 * Blank, non-string, and NUL paths return null without touching the filesystem.
 */
export async function readSupervisorConfigRow(path: unknown): Promise<Record<string, unknown> | null> {
  if (typeof path !== 'string' || path.trim() === '' || path.includes('\0')) return null;
  try {
    const parsed = JSON.parse(await readFile(path, 'utf8')) as unknown;
    return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)
      ? parsed as Record<string, unknown>
      : null;
  } catch {
    return null;
  }
}

export function stringField(row: unknown, key: unknown): string {
  if (row === null || typeof row !== 'object' || Array.isArray(row)) return '';
  if (typeof key !== 'string' || key.trim() === '') return '';
  try {
    if (!Object.hasOwn(row, key)) return '';
    const value = (row as Record<string, unknown>)[key];
    if (typeof value !== 'string' || value.includes('\0')) return '';
    return value.trim();
  } catch {
    return '';
  }
}

export function pickSupervisorRole(config: unknown, globalConfig?: unknown): RoleConfig | undefined {
  const roles = isDataRecord(config) ? readOwn(config, 'roles') : undefined;
  const rolesRecord = isDataRecord(roles) ? roles : undefined;
  const supervisorRole = rolesRecord ? readOwn(rolesRecord, 'supervisor') : undefined;
  const globalRecord = isDataRecord(globalConfig) ? globalConfig : undefined;
  const globalSupervisor = globalRecord ? readOwn(globalRecord, 'supervisor') : undefined;
  const explicit = supervisorRole ?? globalSupervisor;
  if (isRunnableRole(explicit)) return explicit;
  if (!rolesRecord) return undefined;
  for (const name of ['splitter', 'implementer'] as const) {
    const role = readOwn(rolesRecord, name);
    if (isRunnableRole(role)) return role;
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

export async function createSupervisorChatContext(opts: unknown, supervisor?: unknown) {
  if (!isDataRecord(opts)) throw new Error(OPTIONS_ERROR);
  const home = nonBlankPath(readOwn(opts, 'home'));
  if (!home) throw new Error('home must be a non-blank string without NUL bytes');
  const cwd = nonBlankPath(readOwn(opts, 'cwd'));
  if (!cwd) throw new Error('cwd must be a non-blank string without NUL bytes');
  const env = asEnv(readOwn(opts, 'env'));
  if (!env) throw new Error('env must be an object');

  const workspace = optionalFlag(readOwn(opts, 'workspaceFlag'), '--workspace');
  if (!workspace.ok) throw new Error(workspace.message);
  const harnessFlag = optionalFlag(readOwn(opts, 'harness'), '--harness');
  if (!harnessFlag.ok) throw new Error(harnessFlag.message);
  const modelFlag = optionalFlag(readOwn(opts, 'model'), '--model');
  if (!modelFlag.ok) throw new Error(modelFlag.message);
  const effortFlag = optionalFlag(readOwn(opts, 'effort'), '--effort');
  if (!effortFlag.ok) throw new Error(effortFlag.message);

  let supervisorName: string | undefined;
  if (supervisor !== undefined) {
    if (typeof supervisor !== 'string') throw new Error('supervisor must be a string');
    if (supervisor.includes('\0')) throw new Error('supervisor must not contain NUL bytes');
    const trimmed = supervisor.trim();
    if (!trimmed) throw new Error('supervisor must not be empty');
    supervisorName = trimmed;
  }

  const bindingRaw = readOwn(opts, 'supervisorBinding');
  if (bindingRaw !== undefined && !isUsableBinding(bindingRaw)) {
    throw new Error('supervisorBinding must be a plain object with adapter, model, and worktree');
  }
  const adapterRaw = readOwn(opts, 'supervisorAdapter');
  if (bindingRaw === undefined && adapterRaw !== undefined && !isAdapter(adapterRaw)) {
    throw new Error('supervisorAdapter must be an object with a run function');
  }

  const hooks = readHooks(opts);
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

  const isNamed = supervisorName !== undefined && supervisorName !== DEFAULT_SUPERVISOR;
  const existing = await loadOrFallback(
    () => typeof hooks.loadSession === 'function'
      ? hooks.loadSession(home, supervisorName)
      : loadSupervisorSession(home, supervisorName),
    null,
  );
  const registry = await loadOrFallback(
    () => typeof hooks.loadRegistry === 'function' ? hooks.loadRegistry(home) : loadRegistry(home),
    { projects: [] },
  );
  const ownedProjects = await loadOrFallback(
    () => typeof hooks.projectsForSupervisor === 'function'
      ? hooks.projectsForSupervisor(home, supervisorName)
      : projectsForSupervisor(home, supervisorName),
    [],
  );
  const globalConfig = await loadOrFallback(
    () => typeof hooks.loadGlobalConfig === 'function'
      ? hooks.loadGlobalConfig(home)
      : loadGlobalConfig(home).catch(() => ({})),
    {},
  );
  const baseConfigRow = await loadOrFallback(async () => {
    try {
      return await readSupervisorConfigRow(supervisorConfigPath(home, DEFAULT_SUPERVISOR));
    } catch (err) {
      if (isError(err)) return null;
      throw err;
    }
  }, null);
  const namedConfigRow = !isNamed ? null : await loadOrFallback(async () => {
    try {
      return await readSupervisorConfigRow(supervisorConfigPath(home, supervisorName));
    } catch (err) {
      if (isError(err)) return null;
      throw err;
    }
  }, null);

  const configWorktree = (isNamed ? stringField(namedConfigRow, 'worktree') : '') || stringField(baseConfigRow, 'worktree');
  const ownedCheckout = firstCheckout(ownedProjects);
  const registryCheckout = firstCheckout(isDataRecord(registry) ? readOwn(registry, 'projects') : undefined);
  const worktree = workspace.value
    ? await resolveWorkspace(cwd, workspace.value)
    : (ownedCheckout || configWorktree || registryCheckout || cwd);

  let projectConfig: unknown;
  try {
    projectConfig = typeof hooks.loadProjectConfig === 'function'
      ? await hooks.loadProjectConfig(worktree)
      : await loadProjectConfig(worktree);
  } catch (err) {
    if (!isError(err)) projectConfig = undefined;
    else projectConfig = undefined;
  }

  const roleConfig = pickSupervisorRole(projectConfig, globalConfig);
  const configHarness = stringField(namedConfigRow, 'harness') || stringField(baseConfigRow, 'harness');
  const configModel = stringField(namedConfigRow, 'model') || stringField(baseConfigRow, 'model');
  const configEffort = stringField(namedConfigRow, 'effort') || stringField(baseConfigRow, 'effort');
  const configCommand = stringField(namedConfigRow, 'command') || stringField(baseConfigRow, 'command');
  const roleHarness = typeof roleConfig?.harness === 'string' ? roleConfig.harness : '';
  const roleModel = typeof roleConfig?.model === 'string' ? roleConfig.model : '';
  const roleEffort = typeof roleConfig?.effort === 'string' && !roleConfig.effort.includes('\0') ? roleConfig.effort : undefined;
  const harness = harnessFlag.value || stringField(existing, 'harness') || configHarness || roleHarness || 'agy';
  const model = modelFlag.value || stringField(existing, 'model') || configModel || roleModel || 'gemini-2.5-pro';
  const effort = effortFlag.value || configEffort || roleEffort;
  const jsonSchema = roleConfig?.jsonSchema === true ? true : roleConfig?.jsonSchema;

  let adapter: HarnessAdapter;
  if (isUsableBinding(bindingRaw)) adapter = bindingRaw.adapter;
  else if (isAdapter(adapterRaw)) adapter = adapterRaw;
  else {
    const spawnFn = readOwn(opts, 'spawnFn');
    if (typeof spawnFn !== 'function') throw new Error('spawnFn must be a function');
    adapter = createHarness({
      role: {
        harness,
        model,
        effort,
        command: configCommand || roleConfig?.command,
        jsonSchema,
      },
      spawn: spawnFn as ProcessSpawn,
      env,
    });
  }

  const runner = createSupervisorSessionRunner({
    home,
    supervisor: supervisorName,
    adapter,
    worktree,
    model,
    effort,
  });
  const binding: SupervisorBinding = isUsableBinding(bindingRaw)
    ? bindingRaw
    : { adapter, model, effort, worktree };

  return { runner, binding, harness, model };
}

async function resolvedHasSupervisor(
  home: string,
  supervisor: string,
  hooks: ChatHooks,
): Promise<boolean> {
  if (typeof hooks.hasSupervisor === 'function') {
    return await hooks.hasSupervisor(home, supervisor) === true;
  }
  const { hasSupervisor } = await import('../registry.ts');
  return await hasSupervisor(home, supervisor) === true;
}

export async function runSupervisorChat(cmd: unknown, opts: unknown): Promise<number> {
  try {
    return await runSupervisorChatInner(cmd, opts);
  } catch (err) {
    if (isError(err)) throw err;
    const stderr = isDataRecord(opts) ? writerFrom(readOwn(opts, 'stderr')) : undefined;
    writeLine(stderr, `solosteward: ${formatThrown(err)}`);
    return 1;
  }
}

async function runSupervisorChatInner(cmd: unknown, opts: unknown): Promise<number> {
  if (!isDataRecord(opts)) return rejectOptions(opts, OPTIONS_ERROR);
  const stderr = writerFrom(readOwn(opts, 'stderr'));
  const stdout = writerFrom(readOwn(opts, 'stdout'));
  if (!stderr) return rejectOptions(opts, 'stderr must be a writable stream');
  if (!stdout) return fail(stderr, 'chat', 'stdout must be a writable stream');
  const command = normalizeCommand(cmd);
  if (!command) return fail(stderr, 'chat', 'command must be a non-empty string without NUL or control characters');
  const home = nonBlankPath(readOwn(opts, 'home'));
  if (!home) return fail(stderr, command, 'home must be a non-blank string without NUL bytes');
  const cwd = nonBlankPath(readOwn(opts, 'cwd'));
  if (!cwd) return fail(stderr, command, 'cwd must be a non-blank string without NUL bytes');
  const env = asEnv(readOwn(opts, 'env'));
  if (!env) return fail(stderr, command, 'env must be an object');

  const promptRaw = readOwn(opts, 'prompt');
  if (promptRaw !== undefined && typeof promptRaw !== 'string') {
    return fail(stderr, command, `prompt must be a string (${quote(promptRaw)})`);
  }
  if (typeof promptRaw === 'string' && promptRaw.includes('\0')) {
    return fail(stderr, command, 'prompt must not contain NUL bytes');
  }
  const prompt = typeof promptRaw === 'string' ? promptRaw : '';

  for (const [key, flag] of [
    ['workspaceFlag', '--workspace'],
    ['harness', '--harness'],
    ['model', '--model'],
    ['effort', '--effort'],
  ] as const) {
    const parsed = optionalFlag(readOwn(opts, key), flag);
    if (!parsed.ok) return fail(stderr, command, parsed.message);
  }

  const fetchImpl = readOwn(opts, 'fetch');
  if (fetchImpl !== undefined && typeof fetchImpl !== 'function') {
    return fail(stderr, command, 'fetch must be a function');
  }

  const hooks = readHooks(opts);
  let explicitSupervisor: string | undefined;
  const supervisorRaw = readOwn(opts, 'supervisor');
  if (supervisorRaw !== undefined) {
    if (typeof supervisorRaw !== 'string' || supervisorRaw.includes('\0')) {
      return fail(stderr, command, `--supervisor must be a string without NUL bytes (${quote(supervisorRaw)})`);
    }
    const trimmed = supervisorRaw.trim();
    if (!trimmed) return fail(stderr, command, '--supervisor must not be empty');
    try {
      const { assertSafeSupervisorName } = await import('../registry.ts');
      explicitSupervisor = assertSafeSupervisorName(trimmed);
    } catch (err) {
      if (!isError(err)) return fail(stderr, command, formatThrown(err));
      return fail(stderr, command, err.message);
    }
    let known = false;
    try {
      known = await resolvedHasSupervisor(home, explicitSupervisor, hooks);
    } catch (err) {
      if (!isError(err)) return fail(stderr, command, formatThrown(err));
      throw err;
    }
    if (!known) {
      return fail(stderr, command, `unknown supervisor "${explicitSupervisor}"`);
    }
  }

  const history = readOwn(opts, 'history') === true;
  const reset = readOwn(opts, 'reset') === true;
  const status = readOwn(opts, 'status') === true;
  const stop = readOwn(opts, 'stop') === true;
  const isTTY = readOwn(opts, 'isTTY') === true;

  if (history) {
    const { formatChatHistory, readTranscript } = await import('../supervisor-control.ts');
    const transcript = typeof hooks.readTranscript === 'function'
      ? await hooks.readTranscript(home, explicitSupervisor)
      : await readTranscript(home, explicitSupervisor);
    const lines = Array.isArray(transcript) ? transcript : [];
    const historyText = formatChatHistory(lines);
    stdout.write(typeof historyText === 'string' && historyText ? `${historyText}\n` : 'supervisor session history: (empty)\n');
    return 0;
  }
  if (reset) {
    if (typeof hooks.resetSession === 'function') await hooks.resetSession(home, explicitSupervisor);
    else {
      const { resetSupervisorSession } = await import('../supervisor-session.ts');
      await resetSupervisorSession(home, explicitSupervisor);
    }
    stdout.write('supervisor session reset\n');
    return 0;
  }

  if (status) {
    const scope = explicitSupervisor !== undefined ? { supervisor: explicitSupervisor } : {};
    if (typeof hooks.formatStatus === 'function') {
      const text = await hooks.formatStatus(home, scope);
      stdout.write(redactHome(typeof text === 'string' ? text : '', home));
      return 0;
    }
    const { loadSupervisorSession } = await import('../registry.ts');
    const { formatRegistryStatus } = await import('../supervisor.ts');
    const session = await loadSupervisorSession(home, explicitSupervisor);
    if (isDataRecord(session)) {
      stdout.write(
        `supervisor session: ${safeToken(readOwn(session, 'sessionId'))} (status=${safeToken(readOwn(session, 'status'))}, turns=${safeToken(readOwn(session, 'turnCount'))}, harness=${safeToken(readOwn(session, 'harness'))}, model=${safeToken(readOwn(session, 'model'))})\n`,
      );
    } else {
      stdout.write('supervisor session: none\n');
    }
    const registryStatus = await formatRegistryStatus(home, scope);
    stdout.write(redactHome(typeof registryStatus === 'string' ? registryStatus : '', home));
    return 0;
  }

  if (command === 'supervisor' && isTTY && !prompt && !status && !stop) {
    if (!isReadableStream(readOwn(opts, 'stdin'))) return fail(stderr, command, 'stdin must be a readable stream');
    return runSupervisorRepl(command, opts, explicitSupervisor);
  }

  const { runner, binding, harness, model } = await createSupervisorChatContext(opts, explicitSupervisor);

  if (stop) {
    const stopped = await runner.stop();
    const sessionId = isDataRecord(stopped) ? readOwn(stopped, 'sessionId') : undefined;
    stdout.write(typeof sessionId === 'string' && sessionId
      ? `supervisor session ${sessionId} stopped\n`
      : 'supervisor session: none\n');
    return 0;
  }

  if (!prompt) {
    const started = await runner.startOrResume();
    const session = isDataRecord(started) ? readOwn(started, 'session') : undefined;
    if (!isDataRecord(session)) {
      return fail(stderr, command, 'malformed supervisor session');
    }
    const resumed = isDataRecord(started) && readOwn(started, 'resumed') === true;
    const { formatRegistryStatus } = await import('../supervisor.ts');
    stdout.write(
      `supervisor session: ${safeToken(readOwn(session, 'sessionId'))} (${resumed ? 'resumed' : 'opened'}, status=${safeToken(readOwn(session, 'status'))}, turns=${safeToken(readOwn(session, 'turnCount'))}, harness=${safeToken(readOwn(session, 'harness') ?? harness)}, model=${safeToken(readOwn(session, 'model') ?? model)})\n`,
    );
    const registryStatus = await formatRegistryStatus(
      home,
      explicitSupervisor !== undefined ? { supervisor: explicitSupervisor } : {},
    );
    stdout.write(redactHome(typeof registryStatus === 'string' ? registryStatus : '', home));
    return 0;
  }

  const outboxRaw = readOwn(opts, 'outbox');
  let outbox: unknown = outboxRaw;
  if (outboxRaw === undefined) {
    const sinkOptions = {
      supervisor: explicitSupervisor,
      env,
      fetch: typeof fetchImpl === 'function' ? fetchImpl as WebhookFetch : undefined,
    };
    if (typeof hooks.createOutbox === 'function') {
      outbox = await hooks.createOutbox(home, sinkOptions);
    } else {
      const { createDefaultOutboxSink } = await import('../outbox.ts');
      outbox = createDefaultOutboxSink(home, sinkOptions);
    }
  }

  const talk = typeof hooks.talk === 'function'
    ? hooks.talk
    : (await import('../supervisor-control.ts')).runSupervisorChat;
  const scope = explicitSupervisor !== undefined ? { supervisor: explicitSupervisor } : {};
  let statusText = '';
  if (typeof hooks.formatStatus === 'function') {
    const formatted = await hooks.formatStatus(home, scope);
    statusText = typeof formatted === 'string' ? formatted : '';
  } else {
    const { formatRegistryStatus } = await import('../supervisor.ts');
    const formatted = await formatRegistryStatus(home, scope);
    statusText = typeof formatted === 'string' ? formatted : '';
  }
  const { runRegisteredCycles } = await import('../supervisor.ts');
  const openForge = readOwn(opts, 'openForge');
  const spawnFn = readOwn(opts, 'spawnFn');
  try {
    const result = await talk({
      home,
      supervisor: explicitSupervisor,
      message: prompt,
      status: statusText,
      deps: {
        binding,
        supervisor: explicitSupervisor,
        spawn: typeof spawnFn === 'function' ? spawnFn as ProcessSpawn : undefined,
        env,
        openForge: typeof openForge === 'function' ? openForge as SupervisorChatOptions['openForge'] : undefined,
        outbox: outbox as OutboxSink | undefined,
        advance: () => runRegisteredCycles(home, {
          home,
          supervisor: explicitSupervisor,
          env,
          spawn: typeof spawnFn === 'function' ? spawnFn as ProcessSpawn : undefined,
        }),
      },
    });
    if (result === null || result === undefined || typeof result !== 'object') {
      writeLine(stderr, `solosteward ${command}: malformed supervisor reply`);
      return 1;
    }
    const text = readOwn(result, 'text');
    if (text === undefined || text === '') return 0;
    if (typeof text !== 'string') {
      writeLine(stderr, `solosteward ${command}: malformed supervisor reply`);
      return 1;
    }
    stdout.write(text.endsWith('\n') ? text : `${text}\n`);
    return 0;
  } catch (err) {
    writeLine(stderr, `solosteward ${command}: ${redactHome(formatThrown(err), home)}`);
    return 1;
  }
}

function assertStringPositionals(positionals: unknown[], stderr: Writer, command: string): number {
  for (let i = 1; i < positionals.length; i += 1) {
    const part = readIndex(positionals, i);
    if (typeof part !== 'string') {
      return fail(stderr, command, `positional arguments must be strings (${quote(part)})`);
    }
    if (part.includes('\0')) return fail(stderr, command, 'positional arguments must not contain NUL bytes');
  }
  return 0;
}

export async function handleChat(ctx: unknown): Promise<number> {
  try {
    return await handleChatInner(ctx);
  } catch (err) {
    if (isError(err)) throw err;
    const stderr = ctx && typeof ctx === 'object' ? writerFrom((ctx as { stderr?: unknown }).stderr) : undefined;
    writeLine(stderr, `solosteward chat: ${formatThrown(err)}`);
    return 1;
  }
}

async function handleChatInner(ctx: unknown): Promise<number> {
  let stderr: Writer | undefined;
  try {
    if (ctx && typeof ctx === 'object') stderr = writerFrom((ctx as { stderr?: unknown }).stderr);
  } catch {
    stderr = undefined;
  }
  if (!isDataRecord(ctx)) {
    if (stderr) writeLine(stderr, 'solosteward chat: invalid context');
    return 2;
  }
  if (!stderr) return 2;
  const stdout = writerFrom(readOwn(ctx, 'stdout'));
  if (!stdout) return fail(stderr, 'chat', 'stdout must be a writable stream');
  const command = normalizeCommand(readOwn(ctx, 'cmd'));
  if (!command) return fail(stderr, 'chat', 'command must be a non-empty string without NUL or control characters');
  const parsed = readOwn(ctx, 'parsed');
  if (!isDataRecord(parsed)) return fail(stderr, command, 'invalid arguments');
  const values = readOwn(parsed, 'values');
  const positionals = readOwn(parsed, 'positionals');
  if (!isDataRecord(values) || !Array.isArray(positionals)) return fail(stderr, command, 'invalid arguments');
  const deps = readOwn(ctx, 'deps');
  if (!isDataRecord(deps)) return fail(stderr, command, 'invalid context');
  const home = nonBlankPath(readOwn(ctx, 'home'));
  if (!home) return fail(stderr, command, `home must be a non-blank string without NUL bytes (${quote(readOwn(ctx, 'home'))})`);
  const cwd = nonBlankPath(readOwn(ctx, 'cwd'));
  if (!cwd) return fail(stderr, command, `cwd must be a non-blank string without NUL bytes (${quote(readOwn(ctx, 'cwd'))})`);
  const env = asEnv(readOwn(ctx, 'env'));
  if (!env || readOwn(ctx, 'env') === undefined) return fail(stderr, command, 'invalid context');
  if (!isReadableStream(readOwn(ctx, 'stdin'))) return fail(stderr, command, 'stdin must be a readable stream');
  const spawnFn = readOwn(ctx, 'spawnFn');
  if (typeof spawnFn !== 'function') return fail(stderr, command, 'invalid context');

  const positionalCode = assertStringPositionals(positionals, stderr, command);
  if (positionalCode !== 0) return positionalCode;

  const supervisorRaw = readOwn(values, 'supervisor');
  if (supervisorRaw !== undefined && typeof supervisorRaw !== 'string') {
    return fail(stderr, command, `--supervisor must be a string (${quote(supervisorRaw)})`);
  }
  if (typeof supervisorRaw === 'string' && supervisorRaw.includes('\0')) {
    return fail(stderr, command, '--supervisor must not contain NUL bytes');
  }
  const supFlag = await resolveSupervisorFlag(supervisorRaw as string | undefined, command, stderr as NodeJS.WriteStream);
  if (!supFlag.ok) return supFlag.code;

  const workspaceRaw = readOwn(ctx, 'workspaceFlag');
  const workspace = optionalFlag(workspaceRaw, '--workspace');
  if (!workspace.ok) return fail(stderr, command, workspace.message);
  const harnessFlag = optionalFlag(readOwn(values, 'harness'), '--harness');
  if (!harnessFlag.ok) return fail(stderr, command, harnessFlag.message);
  const modelFlag = optionalFlag(readOwn(values, 'model'), '--model');
  if (!modelFlag.ok) return fail(stderr, command, modelFlag.message);
  const effortFlag = optionalFlag(readOwn(values, 'effort'), '--effort');
  if (!effortFlag.ok) return fail(stderr, command, effortFlag.message);
  const messageFlag = optionalFlag(readOwn(values, 'message'), '--message');
  if (!messageFlag.ok) return fail(stderr, command, messageFlag.message);

  const parts: string[] = [];
  for (let i = 1; i < positionals.length; i += 1) {
    const part = readIndex(positionals, i);
    if (typeof part === 'string') parts.push(part);
  }
  const prompt = messageFlag.value ?? parts.join(' ').trim();

  const bindingRaw = readOwn(deps, 'supervisorBinding');
  if (bindingRaw !== undefined && !isUsableBinding(bindingRaw)) {
    return fail(stderr, command, 'supervisorBinding must be a plain object with adapter, model, and worktree');
  }
  const adapterRaw = readOwn(deps, 'supervisorAdapter');
  if (adapterRaw !== undefined && !isAdapter(adapterRaw)) {
    return fail(stderr, command, 'supervisorAdapter must be an object with a run function');
  }
  const openForge = readOwn(deps, 'openForge');
  if (openForge !== undefined && typeof openForge !== 'function') return fail(stderr, command, 'invalid context');
  const outbox = readOwn(deps, 'outbox');
  if (outbox !== undefined && (!isDataRecord(outbox) || typeof readOwn(outbox, 'enqueue') !== 'function')) {
    return fail(stderr, command, 'invalid context');
  }
  const fetchImpl = readOwn(deps, 'fetch');
  if (fetchImpl !== undefined && typeof fetchImpl !== 'function') return fail(stderr, command, 'fetch must be a function');
  const abortSignal = readOwn(deps, 'abortSignal');
  if (abortSignal !== undefined && (abortSignal === null || typeof abortSignal !== 'object')) {
    return fail(stderr, command, 'invalid context');
  }

  const payload = {
    home,
    cwd,
    env,
    stdin: readOwn(ctx, 'stdin') as SupervisorChatOptions['stdin'],
    stdout: stdout as SupervisorChatOptions['stdout'],
    stderr: stderr as SupervisorChatOptions['stderr'],
    isTTY: readOwn(ctx, 'isTTY') === true,
    spawnFn: spawnFn as ProcessSpawn,
    supervisor: supFlag.supervisor,
    workspaceFlag: workspace.value,
    status: readOwn(values, 'status') === true,
    prompt,
    harness: harnessFlag.value,
    model: modelFlag.value,
    effort: effortFlag.value,
    reset: readOwn(values, 'reset') === true,
    stop: readOwn(values, 'stop') === true,
    history: readOwn(values, 'history') === true,
    abortSignal: abortSignal as AbortSignal | undefined,
    supervisorAdapter: adapterRaw as HarnessAdapter | undefined,
    supervisorBinding: bindingRaw as SupervisorBinding | undefined,
    openForge: openForge as SupervisorChatOptions['openForge'],
    outbox: outbox as OutboxSink | undefined,
    fetch: fetchImpl as WebhookFetch | undefined,
  };
  try {
    const hooks = (ctx as Record<symbol, unknown>)[CHAT_HOOKS];
    if (hooks && typeof hooks === 'object') {
      (payload as Record<symbol, unknown>)[CHAT_HOOKS] = hooks;
    }
  } catch {
    // Ignore unreadable test hooks.
  }
  return runSupervisorChat(command, payload);
}
