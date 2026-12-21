import { createInterface } from 'node:readline/promises';

import type { SupervisorSession } from '../registry.ts';
import type { ControlWakeResult, SupervisorAction } from '../supervisor-control.ts';
import { createSupervisorChatContext, type SupervisorChatOptions } from './chat.ts';

type SupervisorSummary = {
  name: string;
  projects: string[];
  session: SupervisorSession | null;
};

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

function formatAppliedAction(action: SupervisorAction): string {
  if (action.type === 'unblock' || action.type === 'block') {
    return `applied ${action.type} #${action.issue} by ${action.by}`;
  }
  if (action.type === 'create') return `applied create ${action.title}`;
  if (action.type === 'split') return `applied split #${action.issue} (${action.children.length} children)`;
  if (action.type === 'promote') return `applied promote #${action.issue}`;
  if (action.type === 'close') return `applied close #${action.issue}`;
  if (action.type === 'upgrade') return `applied upgrade ${action.sha}`;
  return `applied ${action.type}`;
}

function writeActionNotes(
  stdout: NodeJS.WriteStream,
  actions: SupervisorAction[],
  skippedActions: ControlWakeResult['skippedActions'],
): void {
  const remainingSkips = [...(skippedActions ?? [])];
  for (const action of actions) {
    const actionIssue = 'issue' in action ? action.issue : undefined;
    const skipIdx = remainingSkips.findIndex(
      (skip) => skip.type === action.type && skip.issue === actionIssue,
    );
    if (skipIdx !== -1) {
      const [skip] = remainingSkips.splice(skipIdx, 1);
      const issueLabel = skip.issue !== undefined ? ` #${skip.issue}` : '';
      stdout.write(`skipped ${skip.type}${issueLabel}: ${skip.reason}\n`);
    } else {
      stdout.write(`${formatAppliedAction(action)}\n`);
    }
  }
}

export async function runSupervisorRepl(
  cmd: string,
  opts: SupervisorChatOptions,
  explicitSupervisor?: string,
): Promise<number> {
  const rl = createInterface({ input: opts.stdin, output: opts.stdout, crlfDelay: Infinity });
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
  opts.abortSignal?.addEventListener('abort', onExternalAbort, { once: true });

  const askLine = async (prompt: string): Promise<string | null> => {
    if (interrupted || opts.abortSignal?.aborted) return null;
    opts.stdout.write(prompt);
    if (lineQueue.length > 0) return lineQueue.shift()!;
    if (rlClosed) return null;
    return new Promise<string | null>((resolveLine) => {
      waitingResolver = resolveLine;
    });
  };

  try {
    const available = await listAvailableSupervisors(opts.home);
    opts.stdout.write('Available supervisors:\n');
    for (let i = 0; i < available.length; i++) {
      const sup = available[i];
      const projText = sup.projects.length ? sup.projects.join(', ') : '(none)';
      const sessText = sup.session
        ? `${sup.session.status} (${sup.session.sessionId}, turns=${sup.session.turnCount})`
        : 'none';
      opts.stdout.write(`  ${i + 1}. ${sup.name}  projects: ${projText}  session: ${sessText}\n`);
    }

    let selected: string | undefined = explicitSupervisor;
    if (!selected && available.length === 1) selected = available[0].name;

    if (selected) {
      const confirm = await askLine(`Confirm supervisor "${selected}"? [Y/n] `);
      if (confirm === null || /^n(o)?$/i.test(confirm.trim())) return 0;
    } else {
      while (!selected) {
        const choice = await askLine(`Select supervisor [1-${available.length} or name]: `);
        if (choice === null) return 0;
        const trimmed = choice.trim();
        if (!trimmed) continue;
        const byIndex = /^\d+$/.test(trimmed) ? available[Number(trimmed) - 1] : undefined;
        const byName = available.find((s) => s.name === trimmed);
        const match = byIndex ?? byName;
        if (!match) {
          opts.stdout.write(`Invalid supervisor selection "${trimmed}".\n`);
          continue;
        }
        const confirm = await askLine(`Confirm supervisor "${match.name}"? [Y/n] `);
        if (confirm === null || /^n(o)?$/i.test(confirm.trim())) return 0;
        selected = match.name;
      }
    }

    const { runner, binding, harness, model } = await createSupervisorChatContext(opts, selected);
    const { session, resumed } = await runner.startOrResume();
    opts.stdout.write(
      `supervisor session (${selected}): ${session.sessionId} (${resumed ? 'resumed' : 'opened'}, status=${session.status}, turns=${session.turnCount}, harness=${session.harness ?? harness}, model=${session.model ?? model})\n`,
    );

    const { createDefaultOutboxSink } = await import('../outbox.ts');
    const { formatChatHistory, readTranscript, runSupervisorChat: talk } = await import('../supervisor-control.ts');
    const { formatRegistryStatus, runRegisteredCycles } = await import('../supervisor.ts');
    const outbox = opts.outbox ?? createDefaultOutboxSink(opts.home, {
      supervisor: selected,
      env: opts.env,
      fetch: opts.fetch,
    });

    while (!interrupted && !opts.abortSignal?.aborted) {
      const line = await askLine(`supervisor[${selected}]> `);
      if (line === null) break;
      const trimmed = line.trim();
      if (!trimmed) continue;
      if (trimmed === '/exit' || trimmed === '/quit' || trimmed === '.exit' || trimmed === '.quit') break;
      if (trimmed === '/status') {
        const statusText = await formatRegistryStatus(opts.home, { supervisor: selected });
        opts.stdout.write(statusText.replaceAll(opts.home, '~'));
        continue;
      }
      if (trimmed === '/history') {
        const history = formatChatHistory(await readTranscript(opts.home, selected));
        opts.stdout.write(history ? `${history}\n` : 'supervisor session history: (empty)\n');
        continue;
      }
      try {
        const result = await talk({
          home: opts.home,
          supervisor: selected,
          message: trimmed,
          status: await formatRegistryStatus(opts.home, { supervisor: selected }),
          deps: {
            binding,
            spawn: opts.spawnFn,
            env: opts.env,
            openForge: opts.openForge,
            outbox,
            advance: () => runRegisteredCycles(opts.home, {
              home: opts.home,
              env: opts.env,
              spawn: opts.spawnFn,
              supervisor: selected,
            }),
          },
        });
        if (result.text) opts.stdout.write(result.text.endsWith('\n') ? result.text : `${result.text}\n`);
        writeActionNotes(opts.stdout, result.actions, result.wake.skippedActions);
      } catch (err) {
        opts.stderr.write(`solosteward ${cmd}: ${err instanceof Error ? err.message : String(err)}\n`);
      }
    }
    return 0;
  } finally {
    rl.off('line', onLine);
    rl.off('close', onClose);
    rl.off('SIGINT', onSigint);
    opts.abortSignal?.removeEventListener('abort', onExternalAbort);
    rl.close();
  }
}
