import { createInterface } from 'node:readline/promises';

import type { SupervisorSession } from '../registry.ts';
import { redactHome } from './project.ts';
import { createSupervisorChatContext, type SupervisorChatOptions } from './chat.ts';

type SupervisorSummary = {
  name: string;
  projects: string[];
  session: SupervisorSession | null;
};

type ListedSupervisor = {
  name: string;
  projects: string[];
  session: { status?: unknown; sessionId?: unknown; turnCount?: unknown } | null;
};

type ReplHooks = {
  listSupervisors?: (home: string) => Promise<unknown>;
  createContext?: (opts: SupervisorChatOptions, selected: string) => Promise<unknown>;
  formatStatus?: (home: string, scope: unknown) => Promise<unknown>;
  talk?: (input: unknown) => Promise<unknown>;
};

type SkipRecord = { type: string; issue?: number; reason?: string };

/** Test-only seam. Production callers never set this symbol. */
export const REPL_HOOKS = Symbol.for('solosteward.chatRepl.hooks');

const CONTROL_CHARS = /[\u0000-\u001F\u007F]/;

const OPTIONS_ERROR = 'options must be a plain object';
const STDIN_ERROR = 'stdin must be a readable stream';
const STDOUT_ERROR = 'stdout must be a writable stream';
const STDERR_ERROR = 'stderr must be a writable stream';
const HOME_ERROR = 'home must be a non-blank string without NUL bytes';
const COMMAND_ERROR = 'command must be a non-empty string without NUL or control characters';
const SUPERVISOR_ERROR = 'supervisor name must not contain NUL or control characters';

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

function isReadableStream(value: unknown): value is NodeJS.ReadableStream {
  try {
    if (!value || typeof value !== 'object') return false;
    const stream = value as { on?: unknown; read?: unknown; readable?: unknown };
    return typeof stream.on === 'function' && (typeof stream.read === 'function' || typeof stream.readable === 'boolean');
  } catch {
    return false;
  }
}

function isWritableStream(value: unknown): value is NodeJS.WriteStream {
  try {
    if (!value || typeof value !== 'object') return false;
    return typeof (value as { write?: unknown }).write === 'function';
  } catch {
    return false;
  }
}

function writeError(stderr: NodeJS.WriteStream | undefined, message: string): void {
  stderr?.write(`solosteward: ${message}\n`);
}

function rejectOptions(opts: unknown, message: string): number {
  const stderr = isDataRecord(opts) ? readOwn(opts, 'stderr') : undefined;
  if (isWritableStream(stderr)) {
    writeError(stderr, message);
    return 2;
  }
  throw new Error(message);
}

function normalizeCommand(cmd: unknown): string | null {
  if (typeof cmd !== 'string' || CONTROL_CHARS.test(cmd)) return null;
  const trimmed = cmd.trim();
  if (!trimmed || CONTROL_CHARS.test(trimmed)) return null;
  return trimmed;
}

function normalizeExplicitSupervisor(raw: unknown): { ok: true; name?: string } | { ok: false } {
  if (typeof raw !== 'string') return { ok: true };
  if (CONTROL_CHARS.test(raw)) return { ok: false };
  const trimmed = raw.trim();
  if (!trimmed) return { ok: true };
  return { ok: true, name: trimmed };
}

function isAborted(signal: unknown): boolean {
  try {
    if (!signal || typeof signal !== 'object') return false;
    return Boolean((signal as { aborted?: unknown }).aborted);
  } catch {
    return false;
  }
}

function bindAbort(signal: unknown, listener: () => void, method: 'addEventListener' | 'removeEventListener'): void {
  if (!signal || typeof signal !== 'object') return;
  const fn = (signal as Record<string, unknown>)[method];
  if (typeof fn !== 'function') return;
  try {
    if (method === 'addEventListener') fn.call(signal, 'abort', listener, { once: true });
    else fn.call(signal, 'abort', listener);
  } catch {
    // Malformed signals must not take down the REPL.
  }
}

function readHooks(opts: object): ReplHooks {
  try {
    const hooks = (opts as Record<symbol, unknown>)[REPL_HOOKS];
    if (!hooks || typeof hooks !== 'object') return {};
    return hooks as ReplHooks;
  } catch {
    return {};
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
    let isErr = false;
    try {
      isErr = err instanceof Error;
    } catch {
      isErr = false;
    }
    if (isErr || Object.prototype.toString.call(err) === '[object Error]') {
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

function issueText(issue: unknown): string {
  return typeof issue === 'number' || typeof issue === 'string' ? String(issue) : '?';
}

function token(value: unknown): string {
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean' || typeof value === 'bigint') {
    return String(value);
  }
  return 'unknown';
}

export function formatAppliedAction(action: unknown): string {
  try {
    if (!isDataRecord(action) || typeof action.type !== 'string' || action.type.length === 0) {
      return 'applied unknown action';
    }
    const type = action.type;
    if (type === 'unblock' || type === 'block') {
      return `applied ${type} #${issueText(action.issue)} by ${token(action.by)}`;
    }
    if (type === 'create') return `applied create ${token(action.title)}`;
    if (type === 'split') {
      const count = Array.isArray(action.children) ? action.children.length : 0;
      return `applied split #${issueText(action.issue)} (${count} children)`;
    }
    if (type === 'promote') return `applied promote #${issueText(action.issue)}`;
    if (type === 'close') return `applied close #${issueText(action.issue)}`;
    if (type === 'upgrade') return `applied upgrade ${token(action.sha)}`;
    return `applied ${type}`;
  } catch {
    return 'applied unknown action';
  }
}

function isSkipRecord(value: unknown): value is SkipRecord {
  if (!isDataRecord(value) || typeof value.type !== 'string' || value.type.length === 0) return false;
  if (value.issue !== undefined && typeof value.issue !== 'number') return false;
  if (value.reason !== undefined && typeof value.reason !== 'string') return false;
  return true;
}

function ownIssue(action: object): unknown {
  try {
    if (!Object.hasOwn(action, 'issue')) return undefined;
    return (action as Record<string, unknown>).issue;
  } catch {
    return undefined;
  }
}

export function writeActionNotes(
  stdout: { write: (chunk: string) => unknown },
  actions: unknown,
  skippedActions: unknown,
): void {
  const actionList = Array.isArray(actions) ? actions : [];
  const remainingSkips = Array.isArray(skippedActions) ? skippedActions.filter(isSkipRecord) : [];
  for (const action of actionList) {
    if (!isDataRecord(action) || typeof action.type !== 'string' || action.type.length === 0) {
      stdout.write('applied unknown action\n');
      continue;
    }
    const actionIssue = ownIssue(action);
    const skipIdx = remainingSkips.findIndex((skip) => skip.type === action.type && skip.issue === actionIssue);
    if (skipIdx !== -1) {
      const skip = remainingSkips.splice(skipIdx, 1)[0];
      const issueLabel = skip?.issue !== undefined ? ` #${skip.issue}` : '';
      const reason = typeof skip?.reason === 'string' ? skip.reason : '';
      stdout.write(`skipped ${action.type}${issueLabel}: ${reason}\n`);
    } else {
      stdout.write(`${formatAppliedAction(action)}\n`);
    }
  }
}

function supervisorAtIndex(available: readonly ListedSupervisor[], raw: string): ListedSupervisor | undefined {
  if (!/^\d+$/.test(raw)) return undefined;
  const index = Number(raw);
  if (!Number.isSafeInteger(index) || index < 1 || index > available.length) return undefined;
  return available[index - 1];
}

function formatSupervisorLine(index: number, sup: ListedSupervisor): string {
  const projText = sup.projects.length ? sup.projects.join(', ') : '(none)';
  const session = sup.session;
  const sessText = session
    ? `${session.status} (${session.sessionId}, turns=${session.turnCount})`
    : 'none';
  return `  ${index + 1}. ${sup.name}  projects: ${projText}  session: ${sessText}\n`;
}

function asListed(value: unknown): ListedSupervisor[] {
  if (!Array.isArray(value)) return [];
  const listed: ListedSupervisor[] = [];
  for (const row of value) {
    if (!row || typeof row !== 'object') continue;
    const name = (row as { name?: unknown }).name;
    if (typeof name !== 'string' || !name.trim() || CONTROL_CHARS.test(name)) continue;
    const projectsRaw = (row as { projects?: unknown }).projects;
    const projects = Array.isArray(projectsRaw)
      ? projectsRaw.filter((item): item is string => typeof item === 'string')
      : [];
    const session = (row as { session?: unknown }).session;
    listed.push({
      name,
      projects,
      session: session && typeof session === 'object' ? session as ListedSupervisor['session'] : null,
    });
  }
  return listed;
}

async function listAvailableSupervisors(home: string): Promise<SupervisorSummary[]> {
  const {
    DEFAULT_SUPERVISOR,
    listSupervisors,
    loadRegistry,
    loadSupervisorSession,
    resolveProjectSupervisor,
  } = await import('../registry.ts');
  const [registry, registered] = await Promise.all([
    loadRegistry(home),
    listSupervisors(home),
  ]);
  const names: string[] = [];
  const seen = new Set<string>();
  const addName = (name: string) => {
    if (!seen.has(name)) {
      seen.add(name);
      names.push(name);
    }
  };

  const defaultProjects = registry.projects.filter((p) => resolveProjectSupervisor(p) === DEFAULT_SUPERVISOR);
  const defaultSession = await loadSupervisorSession(home, DEFAULT_SUPERVISOR);
  if (registered.length === 0 || defaultProjects.length > 0 || defaultSession !== null) {
    addName(DEFAULT_SUPERVISOR);
  }
  for (const sup of registered) addName(sup.name);
  for (const project of registry.projects) addName(resolveProjectSupervisor(project));

  const summaries: SupervisorSummary[] = [];
  for (const name of names) {
    const projects = registry.projects
      .filter((p) => resolveProjectSupervisor(p) === name)
      .map((p) => p.slug);
    const session = name === DEFAULT_SUPERVISOR
      ? defaultSession
      : await loadSupervisorSession(home, name);
    summaries.push({ name, projects, session });
  }
  return summaries;
}

function renderTalkText(text: unknown): string | null {
  if (typeof text !== 'string' || text.length === 0) return null;
  return text.endsWith('\n') ? text : `${text}\n`;
}

function skippedFromResult(result: object): unknown {
  try {
    const wake = (result as { wake?: unknown }).wake;
    if (!wake || typeof wake !== 'object') return undefined;
    return (wake as { skippedActions?: unknown }).skippedActions;
  } catch {
    return undefined;
  }
}

export async function runSupervisorRepl(
  cmd: unknown,
  opts: unknown,
  explicitSupervisor?: unknown,
): Promise<number> {
  if (!isDataRecord(opts)) return rejectOptions(opts, OPTIONS_ERROR);
  const stdin = readOwn(opts, 'stdin');
  const stdout = readOwn(opts, 'stdout');
  const stderr = readOwn(opts, 'stderr');
  if (!isReadableStream(stdin)) return rejectOptions(opts, STDIN_ERROR);
  if (!isWritableStream(stdout)) return rejectOptions(opts, STDOUT_ERROR);
  if (!isWritableStream(stderr)) return rejectOptions(opts, STDERR_ERROR);
  const home = readOwn(opts, 'home');
  if (typeof home !== 'string' || home.trim() === '' || home.includes('\0')) {
    return rejectOptions(opts, HOME_ERROR);
  }
  const command = normalizeCommand(cmd);
  if (!command) {
    writeError(stderr, COMMAND_ERROR);
    return 2;
  }
  const explicit = normalizeExplicitSupervisor(explicitSupervisor);
  if (!explicit.ok) {
    stderr.write(`solosteward ${command}: ${SUPERVISOR_ERROR}\n`);
    return 2;
  }

  const abortSignal = readOwn(opts, 'abortSignal');
  if (isAborted(abortSignal)) return 0;

  const chatOpts = opts as unknown as SupervisorChatOptions;
  const hooks = readHooks(opts);
  const rl = createInterface({ input: stdin, output: stdout, crlfDelay: Infinity });
  let rlClosed = false;
  let interrupted = false;
  const lineQueue: string[] = [];
  let waitingResolver: ((line: string | null) => void) | null = null;

  const wakeWaiter = (value: string | null) => {
    const resolveWait = waitingResolver;
    waitingResolver = null;
    resolveWait?.(value);
  };

  const onLine = (line: string) => {
    if (waitingResolver) wakeWaiter(line);
    else lineQueue.push(line);
  };
  const onClose = () => { rlClosed = true; wakeWaiter(null); };
  const onSigint = () => { interrupted = true; wakeWaiter(null); rl.close(); };
  const onExternalAbort = () => { interrupted = true; wakeWaiter(null); rl.close(); };

  rl.on('line', onLine);
  rl.on('close', onClose);
  rl.on('SIGINT', onSigint);
  bindAbort(abortSignal, onExternalAbort, 'addEventListener');

  const askLine = async (prompt: string): Promise<string | null> => {
    if (interrupted || isAborted(abortSignal)) return null;
    stdout.write(prompt);
    if (lineQueue.length > 0) return lineQueue.shift()!;
    if (rlClosed) return null;
    return new Promise<string | null>((resolveLine) => {
      waitingResolver = resolveLine;
    });
  };

  try {
    const listed = typeof hooks.listSupervisors === 'function'
      ? await hooks.listSupervisors(home)
      : await listAvailableSupervisors(home);
    const available = asListed(listed);
    stdout.write('Available supervisors:\n');
    for (let i = 0; i < available.length; i++) {
      const sup = available[i];
      if (!sup) continue;
      try {
        stdout.write(formatSupervisorLine(i, sup));
      } catch {
        stdout.write(`  ${i + 1}. unknown  projects: (none)  session: none\n`);
      }
    }

    let selected: string | undefined = explicit.name;
    if (!selected && available.length === 1) selected = available[0]?.name;

    if (!selected && available.length === 0) {
      stderr.write(`solosteward ${command}: no supervisors available\n`);
      return 1;
    }

    if (selected) {
      const confirm = await askLine(`Confirm supervisor "${selected}"? [Y/n] `);
      if (confirm === null || /^n(o)?$/i.test(confirm.trim())) return 0;
    } else {
      while (!selected) {
        if (available.length === 0) {
          stderr.write(`solosteward ${command}: no supervisors available\n`);
          return 1;
        }
        const choice = await askLine(`Select supervisor [1-${available.length} or name]: `);
        if (choice === null) return 0;
        const trimmed = choice.trim();
        if (!trimmed) continue;
        const match = supervisorAtIndex(available, trimmed)
          ?? available.find((s) => s.name === trimmed);
        if (!match) {
          stdout.write(`Invalid supervisor selection "${trimmed}".\n`);
          continue;
        }
        const confirm = await askLine(`Confirm supervisor "${match.name}"? [Y/n] `);
        if (confirm === null || /^n(o)?$/i.test(confirm.trim())) return 0;
        selected = match.name;
      }
    }

    const created = typeof hooks.createContext === 'function'
      ? await hooks.createContext(chatOpts, selected)
      : await createSupervisorChatContext(chatOpts, selected);
    if (!created || typeof created !== 'object') {
      stderr.write(`solosteward ${command}: malformed supervisor context\n`);
      return 1;
    }
    const createdRec = created as {
      runner?: { startOrResume?: () => Promise<unknown> };
      binding?: unknown;
      harness?: unknown;
      model?: unknown;
    };
    if (!createdRec.runner || typeof createdRec.runner.startOrResume !== 'function') {
      stderr.write(`solosteward ${command}: malformed supervisor context\n`);
      return 1;
    }
    const started = await createdRec.runner.startOrResume();
    if (!started || typeof started !== 'object' || !(started as { session?: unknown }).session || typeof (started as { session?: unknown }).session !== 'object') {
      stderr.write(`solosteward ${command}: malformed supervisor context\n`);
      return 1;
    }
    const session = (started as { session: { sessionId?: unknown; status?: unknown; turnCount?: unknown; harness?: unknown; model?: unknown } }).session;
    const resumed = Boolean((started as { resumed?: unknown }).resumed);
    const harness = createdRec.harness;
    const model = createdRec.model;
    stdout.write(
      `supervisor session (${selected}): ${session.sessionId} (${resumed ? 'resumed' : 'opened'}, status=${session.status}, turns=${session.turnCount}, harness=${session.harness ?? harness}, model=${session.model ?? model})\n`,
    );

    const { createDefaultOutboxSink } = await import('../outbox.ts');
    const control = await import('../supervisor-control.ts');
    const { formatRegistryStatus, runRegisteredCycles } = await import('../supervisor.ts');
    const talk = (typeof hooks.talk === 'function' ? hooks.talk : control.runSupervisorChat) as (input: unknown) => Promise<unknown>;
    const outbox = chatOpts.outbox ?? createDefaultOutboxSink(home, {
      supervisor: selected,
      env: chatOpts.env,
      fetch: chatOpts.fetch,
    });

    while (!interrupted && !isAborted(abortSignal)) {
      const line = await askLine(`supervisor[${selected}]> `);
      if (line === null) break;
      const trimmed = line.trim();
      if (!trimmed) continue;
      if (trimmed === '/exit' || trimmed === '/quit' || trimmed === '.exit' || trimmed === '.quit') break;
      if (trimmed === '/status') {
        let statusText = '';
        if (typeof hooks.formatStatus === 'function') {
          const rendered = await hooks.formatStatus(home, { supervisor: selected });
          statusText = typeof rendered === 'string' ? rendered : '';
        } else {
          const rendered = await formatRegistryStatus(home, { supervisor: selected });
          statusText = typeof rendered === 'string' ? rendered : '';
        }
        stdout.write(redactHome(statusText, home));
        continue;
      }
      if (trimmed === '/history') {
        const history = control.formatChatHistory(await control.readTranscript(home, selected));
        stdout.write(history ? `${history}\n` : 'supervisor session history: (empty)\n');
        continue;
      }
      try {
        const result = await talk({
          home,
          supervisor: selected,
          message: trimmed,
          status: await formatRegistryStatus(home, { supervisor: selected }),
          deps: {
            binding: createdRec.binding,
            spawn: chatOpts.spawnFn,
            env: chatOpts.env,
            openForge: chatOpts.openForge,
            outbox,
            advance: () => runRegisteredCycles(home, {
              home,
              env: chatOpts.env,
              spawn: chatOpts.spawnFn,
              supervisor: selected,
            }),
          },
        });
        if (!result || typeof result !== 'object') {
          stderr.write(`solosteward ${command}: malformed supervisor reply\n`);
          continue;
        }
        const text = renderTalkText((result as { text?: unknown }).text);
        if (text) stdout.write(text);
        writeActionNotes(stdout, (result as { actions?: unknown }).actions, skippedFromResult(result));
      } catch (err) {
        stderr.write(`solosteward ${command}: ${formatThrown(err)}\n`);
      }
    }
    return 0;
  } finally {
    rl.off('line', onLine);
    rl.off('close', onClose);
    rl.off('SIGINT', onSigint);
    bindAbort(abortSignal, onExternalAbort, 'removeEventListener');
    rl.close();
  }
}
