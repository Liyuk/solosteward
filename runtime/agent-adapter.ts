import type { ChildProcess, SpawnOptions } from 'node:child_process';
import { parseUsage, type ParsedUsage } from './usage-parse.ts';

// One Chief turn per call. Flags were checked against the host CLIs' help output, recorded in each adapter's comment.
// pi: `--session-id <id>` names an exact session and creates it if missing; `--model <pattern>` selects the model; `-p` runs one turn.
//     `pi --help` on this host lists `--model <pattern>` and `--session-id <id>`, so modelSelect is true.
//     NOT verified: that a second call with the same id continues the same conversation, so resumeSupport is 'unverified'.
// codex: a new turn is `codex exec -m <model> -C <workspace> -s workspace-write -- <prompt>`.
//     `codex exec --help` on this host lists `-m, --model`, `-C, --cd` and `-s, --sandbox`, so modelSelect is true.
//     NOT verified: a resumed turn. `exec` assigns its own thread id, so the runtime sessionId is never passed to codex.
//     Resume runs `exec resume <threadId>` only when resumeSupport is 'verified'; it stays 'unverified' until the manual check
//     in .agents/skills/roundtable-work/references/harnesses.md passes.
const resumeOf = (resume?: boolean): 'unverified' | 'none' => (resume ? 'unverified' : 'none');
const jsonLine = (line: string): Record<string, unknown> | null => {
  try {
    const parsed: unknown = JSON.parse(line);
    return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
};
const HEADER_ID = /^session id:\s*([0-9a-f-]{36})\s*$/mi;

export interface BuildArgsInput {
  prompt: string;
  sessionId?: string;
  resume?: boolean;
  model: string;
  workspace?: string;
  threadId?: string | null;
}

export interface AgentAdapter {
  name: string;
  modelSelect?: boolean;
  resumeSupport?: string;
  capabilities?: { invocation?: string };
  buildArgs: (input: BuildArgsInput) => { args: string[]; resume: string } | null;
  parseThreadId?: (output: string) => string | null;
  parseUsage?: (output: unknown) => ParsedUsage | null;
}

export interface SessionStore {
  get(adapterName: string, sessionId?: string): Promise<string | null> | string | null;
  set(adapterName: string, sessionId: string | undefined, threadId: string): Promise<void> | void;
}

export interface UsageRecordRow {
  issue: string | number;
  role: string;
  harness: string;
  model: string;
  wallMs: number;
  at: number;
  usageKnown: boolean;
  inputTokens: number | null;
  cachedInputTokens: number | null;
  outputTokens: number | null;
}

// The first `thread.started` JSONL event with a non-empty trimmed string thread_id, else the `session id:` header line, else null.
function parseThreadId(output: string): string | null {
  if (typeof output !== 'string' || !output) return null;
  for (const line of output.split('\n')) {
    const event = jsonLine(line);
    if (event?.type === 'thread.started' && typeof event.thread_id === 'string') {
      const trimmed = event.thread_id.trim();
      if (trimmed) return trimmed;
    }
  }
  return output.match(HEADER_ID)?.[1] ?? null;
}

const codex: AgentAdapter = Object.freeze({
  name: 'codex',
  modelSelect: true,
  resumeSupport: 'unverified',
  buildArgs: ({ prompt, resume, model, workspace, threadId }: BuildArgsInput) => {
    if (resume && threadId && codex.resumeSupport === 'verified') return { args: ['exec', 'resume', threadId, '--', prompt], resume: 'verified' };
    return { args: ['exec', '-m', model, '-C', workspace ?? '', '-s', 'workspace-write', '--', prompt], resume: resumeOf(resume) };
  },
  parseThreadId,
  parseUsage: (output: unknown) => parseUsage('codex', output),
});

export const ADAPTERS: Readonly<Record<string, AgentAdapter>> = Object.freeze({
  pi: Object.freeze({
    name: 'pi',
    modelSelect: true,
    resumeSupport: 'unverified',
    buildArgs: ({ prompt, sessionId, resume, model }: BuildArgsInput) => ({
      args: ['--session-id', sessionId ?? '', '--model', model, '-p', prompt],
      resume: resumeOf(resume),
    }),
    parseUsage: (output: unknown) => parseUsage('pi', output),
  }),
  codex,
});

export function selectAdapter(name: string): AgentAdapter {
  if (!Object.hasOwn(ADAPTERS, name)) throw new Error(`unknown agent adapter: ${name}`);
  return ADAPTERS[name];
}

const STRIPPED_ENV_RE = /^(GH|GITHUB)_|^(RT|SS|SOLOSTEWARD)_NOTIFY_WEBHOOK_|^(SOLOSTEWARD|ROUNDTABLE)_WEBHOOK_/;

// Role sessions never receive a GitHub write token or notify/webhook settings.
export const childEnv = (env: NodeJS.ProcessEnv = process.env): Record<string, string | undefined> => {
  if (!env || typeof env !== 'object') return {};
  return Object.fromEntries(Object.entries(env).filter(([k]) => !STRIPPED_ENV_RE.test(k)));
};

export type SpawnFn = (command: string, args: string[], options: SpawnOptions) => ChildProcess;

/**
 * Returns `launch({ workspace, sessionId, resume, prompt, issue, role, model })` for startFrontChief; resolves to the exit code.
 * The child's cwd is `workspace`. A model-select adapter needs a non-empty `model`.
 * With `sessionStore`, the thread id stored for `sessionId` is passed to buildArgs, and a thread id parsed from the output
 * (stdout, then stderr) is stored. Optional `recordUsage(row)`: when given and the call names an `issue`, stdout is captured
 * (and still echoed), and one usage row is recorded per call. Without it, or without an issue, stdio is unchanged.
 */
export function createAdapterLauncher({
  adapter,
  command,
  env = process.env,
  spawnFn,
  proxySocket,
  recordUsage,
  sessionStore,
}: {
  adapter: AgentAdapter;
  command: string;
  env?: NodeJS.ProcessEnv;
  spawnFn?: SpawnFn;
  proxySocket?: string;
  recordUsage?: (row: UsageRecordRow) => Promise<void> | void;
  sessionStore?: SessionStore;
}) {
  if (!adapter || typeof adapter !== 'object' || typeof adapter.buildArgs !== 'function') {
    throw new Error('createAdapterLauncher requires adapter with buildArgs');
  }
  if (typeof command !== 'string' || !command.trim()) {
    throw new Error('createAdapterLauncher requires non-empty command');
  }
  if (!spawnFn) throw new Error('createAdapterLauncher requires spawnFn');
  if (adapter.capabilities?.invocation === 'in-process') throw new Error(`${adapter.name} is in-process and cannot be launched as a process`);
  return async ({
    workspace,
    sessionId,
    resume,
    prompt,
    issue,
    role,
    model,
  }: {
    workspace: string;
    sessionId?: string;
    resume?: boolean;
    prompt: string;
    issue?: string | number;
    role: string;
    model: string;
  }): Promise<number> => {
    if (adapter.modelSelect && (typeof model !== 'string' || !model.trim())) throw new Error(`model required for ${adapter.name}`);
    const threadId = sessionStore ? await sessionStore.get(adapter.name, sessionId) : null;
    const built = adapter.buildArgs({ prompt, sessionId, resume, model, workspace, threadId });
    const args = built?.args ?? [];
    const started = Date.now();
    const hasIssue = typeof issue === 'string' ? issue.trim().length > 0 : typeof issue === 'number' && Number.isFinite(issue) && issue > 0;
    const recordsUsage = Boolean(recordUsage && hasIssue);
    const capture = recordsUsage || Boolean(adapter.parseThreadId);
    return new Promise<number>((resolve, reject) => {
      const child = spawnFn(command, args, {
        cwd: workspace,
        env: proxySocket ? { ...childEnv(env), RT_GH_PROXY_SOCKET: proxySocket } : childEnv(env),
        stdio: ['ignore', capture ? 'pipe' : 'inherit', adapter.parseThreadId ? 'pipe' : 'inherit'],
      });
      let stdout = '';
      let stderr = '';
      if (capture && child.stdout) child.stdout.on('data', (chunk) => { stdout += chunk; process.stdout.write(chunk); });
      if (adapter.parseThreadId && child.stderr) child.stderr.on('data', (chunk) => { stderr += chunk; process.stderr.write(chunk); });
      const finish = async (code: number | null): Promise<number> => {
        const parsedThreadId = adapter.parseThreadId?.(`${stdout}\n${stderr}`);
        if (parsedThreadId && sessionStore) await sessionStore.set(adapter.name, sessionId, parsedThreadId);
        if (recordsUsage && recordUsage && hasIssue && issue !== undefined) {
          const usage = parseUsage(adapter.name, stdout);
          const counts = usage ?? { inputTokens: null, cachedInputTokens: null, outputTokens: null };
          const now = Date.now();
          await recordUsage({ issue, role, harness: adapter.name, model, wallMs: Math.max(0, now - started), at: now, usageKnown: usage !== null, ...counts });
        }
        return code ?? 1;
      };
      let settled = false;
      child.on('error', (err) => {
        if (settled) return;
        settled = true;
        reject(err);
      });
      // 'close' (not 'exit') when capturing: it fires after stdout and stderr have been fully read.
      child.on(capture ? 'close' : 'exit', (code) => {
        if (settled) return;
        settled = true;
        finish(code).then(resolve, reject);
      });
    });
  };
}
