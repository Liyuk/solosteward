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

function isDataObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** Plain data only: reject arrays, class instances, and null-prototype dictionaries. */
function isPlainObject(value: unknown): value is Record<string, unknown> {
  try {
    if (!isDataObject(value)) return false;
    return Object.getPrototypeOf(value) === Object.prototype;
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

function safeLabel(value: unknown): string {
  try {
    if (typeof value === 'string') return value.replaceAll('\0', '\\0');
    if (typeof value === 'symbol') return Symbol.prototype.toString.call(value);
    if (value == null || typeof value === 'number' || typeof value === 'boolean' || typeof value === 'bigint') {
      return String(value);
    }
    if (typeof value === 'function') return '[function]';
    return Object.prototype.toString.call(value);
  } catch {
    return typeof value;
  }
}

function isNonBlank(value: unknown): value is string {
  return typeof value === 'string' && value.trim() !== '' && !value.includes('\0');
}

function isStringWithoutNul(value: unknown): value is string {
  return typeof value === 'string' && !value.includes('\0');
}

/** Optional CLI fields stay strings; non-strings and NUL values are omitted rather than coerced. */
function cliString(value: unknown): string {
  return isStringWithoutNul(value) ? value : '';
}

function jsonLine(line: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(line);
    if (!isPlainObject(parsed)) return null;
    return parsed;
  } catch {
    return null;
  }
}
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

interface NormalizedBuildInput {
  prompt: string;
  model: string;
  sessionId: string;
  workspace: string;
  threadId: string;
  resume: boolean;
}

function normalizeBuildInput(input: unknown): NormalizedBuildInput {
  if (!isDataObject(input)) throw new Error('buildArgs requires an object input');
  const prompt = readOwn(input, 'prompt');
  const model = readOwn(input, 'model');
  if (!isStringWithoutNul(prompt)) throw new Error('buildArgs requires a string prompt');
  if (!isStringWithoutNul(model)) throw new Error('buildArgs requires a string model');
  const resume = readOwn(input, 'resume');
  return {
    prompt,
    model,
    sessionId: cliString(readOwn(input, 'sessionId')),
    workspace: cliString(readOwn(input, 'workspace')),
    threadId: cliString(readOwn(input, 'threadId')),
    resume: resume === true,
  };
}

function stringArgs(built: unknown): string[] {
  if (!isDataObject(built)) throw new Error('adapter buildArgs returned invalid args');
  const args = readOwn(built, 'args');
  if (!Array.isArray(args) || args.some((arg) => !isStringWithoutNul(arg))) {
    throw new Error('adapter buildArgs returned invalid args');
  }
  return args;
}

function hasListener(value: unknown, key: 'on'): value is { on: (...args: unknown[]) => unknown } {
  try {
    return isDataObject(value) && typeof value[key] === 'function';
  } catch {
    return false;
  }
}

function chunkText(chunk: unknown): string {
  if (typeof chunk === 'string') return chunk;
  if (chunk == null || typeof chunk === 'symbol') return '';
  if (typeof chunk === 'number' || typeof chunk === 'boolean' || typeof chunk === 'bigint') return String(chunk);
  try {
    if (Buffer.isBuffer(chunk)) return chunk.toString();
    if (chunk instanceof Uint8Array) return Buffer.from(chunk).toString();
    return String(chunk);
  } catch {
    return '';
  }
}

function invalidChild(err: unknown): Error {
  if (err instanceof Error && err.name !== 'TypeError') return err;
  return new Error('spawnFn returned an invalid child process');
}

// The first `thread.started` JSONL event with a non-empty trimmed string thread_id, else the `session id:` header line, else null.
function parseThreadId(output: string): string | null {
  if (typeof output !== 'string' || !output) return null;
  for (const line of output.split('\n')) {
    const event = jsonLine(line);
    if (!event || readOwn(event, 'type') !== 'thread.started') continue;
    const threadId = readOwn(event, 'thread_id');
    if (!isStringWithoutNul(threadId)) continue;
    const trimmed = threadId.trim();
    if (trimmed && !trimmed.includes('\0')) return trimmed;
  }
  return output.match(HEADER_ID)?.[1] ?? null;
}

const codex: AgentAdapter = Object.freeze({
  name: 'codex',
  modelSelect: true,
  resumeSupport: 'unverified',
  buildArgs: (input: BuildArgsInput) => {
    const normalized = normalizeBuildInput(input);
    if (normalized.resume && normalized.threadId && codex.resumeSupport === 'verified') {
      return { args: ['exec', 'resume', normalized.threadId, '--', normalized.prompt], resume: 'verified' };
    }
    return {
      args: ['exec', '-m', normalized.model, '-C', normalized.workspace, '-s', 'workspace-write', '--', normalized.prompt],
      resume: resumeOf(normalized.resume),
    };
  },
  parseThreadId,
  parseUsage: (output: unknown) => parseUsage('codex', output),
});

export const ADAPTERS: Readonly<Record<string, AgentAdapter>> = Object.freeze({
  pi: Object.freeze({
    name: 'pi',
    modelSelect: true,
    resumeSupport: 'unverified',
    buildArgs: (input: BuildArgsInput) => {
      const normalized = normalizeBuildInput(input);
      return {
        args: ['--session-id', normalized.sessionId, '--model', normalized.model, '-p', normalized.prompt],
        resume: resumeOf(normalized.resume),
      };
    },
    parseUsage: (output: unknown) => parseUsage('pi', output),
  }),
  codex,
});

export function selectAdapter(name: unknown): AgentAdapter {
  if (typeof name !== 'string' || !Object.hasOwn(ADAPTERS, name)) {
    throw new Error(`unknown agent adapter: ${safeLabel(name)}`);
  }
  return ADAPTERS[name];
}

const STRIPPED_ENV_RE = /^(GH|GITHUB)_|^(RT|SS|SOLOSTEWARD)_NOTIFY_WEBHOOK_|^(SOLOSTEWARD|ROUNDTABLE)_WEBHOOK_/;

// Role sessions never receive a GitHub write token or notify/webhook settings.
export const childEnv = (env: NodeJS.ProcessEnv | unknown = process.env): Record<string, string | undefined> => {
  if (env == null || typeof env !== 'object' || Array.isArray(env)) return {};
  try {
    const out: Record<string, string | undefined> = {};
    for (const [key, value] of Object.entries(env)) {
      if (key.includes('\0') || STRIPPED_ENV_RE.test(key)) continue;
      if (typeof value === 'string') {
        if (!value.includes('\0')) out[key] = value;
        continue;
      }
      if (value == null) out[key] = undefined;
    }
    return out;
  } catch {
    return {};
  }
};

export type SpawnFn = (command: string, args: string[], options: SpawnOptions) => ChildProcess;

function adapterName(adapter: object): string | null {
  const name = readOwn(adapter, 'name');
  return isNonBlank(name) ? name : null;
}

function invocation(adapter: object): unknown {
  const capabilities = readOwn(adapter, 'capabilities');
  if (!isDataObject(capabilities)) return undefined;
  return readOwn(capabilities, 'invocation');
}

/**
 * Returns `launch({ workspace, sessionId, resume, prompt, issue, role, model })` for startFrontChief; resolves to the exit code.
 * The child's cwd is `workspace`. A model-select adapter needs a non-empty `model`.
 * With `sessionStore`, the thread id stored for `sessionId` is passed to buildArgs, and a thread id parsed from the output
 * (stdout, then stderr) is stored. Optional `recordUsage(row)`: when given and the call names an `issue`, stdout is captured
 * (and still echoed), and one usage row is recorded per call. Without it, or without an issue, stdio is unchanged.
 */
export function createAdapterLauncher(opts: {
  adapter: AgentAdapter;
  command: string;
  env?: NodeJS.ProcessEnv;
  spawnFn?: SpawnFn;
  proxySocket?: string;
  recordUsage?: (row: UsageRecordRow) => Promise<void> | void;
  sessionStore?: SessionStore;
}) {
  if (!isPlainObject(opts)) throw new Error('createAdapterLauncher requires an options object');
  const adapter = readOwn(opts, 'adapter');
  const command = readOwn(opts, 'command');
  const env = readOwn(opts, 'env');
  const spawnFn = readOwn(opts, 'spawnFn');
  const proxySocket = readOwn(opts, 'proxySocket');
  const recordUsage = readOwn(opts, 'recordUsage');
  const sessionStore = readOwn(opts, 'sessionStore');

  if (!isDataObject(adapter) || typeof readOwn(adapter, 'buildArgs') !== 'function') {
    throw new Error('createAdapterLauncher requires adapter with buildArgs');
  }
  const name = adapterName(adapter);
  if (!name) throw new Error('createAdapterLauncher requires adapter with buildArgs');
  if (!isNonBlank(command)) throw new Error('createAdapterLauncher requires non-empty command');
  if (typeof spawnFn !== 'function') throw new Error('createAdapterLauncher requires spawnFn');
  if (recordUsage !== undefined && typeof recordUsage !== 'function') {
    throw new Error('createAdapterLauncher recordUsage must be a function');
  }
  if (sessionStore !== undefined) {
    if (!isDataObject(sessionStore) || typeof readOwn(sessionStore, 'get') !== 'function' || typeof readOwn(sessionStore, 'set') !== 'function') {
      throw new Error('createAdapterLauncher sessionStore must be an object with get and set functions');
    }
  }
  if (proxySocket !== undefined && !isNonBlank(proxySocket)) {
    throw new Error('createAdapterLauncher proxySocket must be a non-blank string without NUL bytes');
  }
  if (invocation(adapter) === 'in-process') throw new Error(`${name} is in-process and cannot be launched as a process`);

  const buildArgs = readOwn(adapter, 'buildArgs') as AgentAdapter['buildArgs'];
  const parseThread = readOwn(adapter, 'parseThreadId');
  const parseThreadIdFn = typeof parseThread === 'function'
    ? parseThread as (output: string) => string | null
    : undefined;
  const modelSelect = Boolean(readOwn(adapter, 'modelSelect'));
  const spawn = spawnFn as SpawnFn;
  const record = typeof recordUsage === 'function'
    ? recordUsage as (row: UsageRecordRow) => Promise<void> | void
    : undefined;
  const store = sessionStore as SessionStore | undefined;
  const socket = proxySocket as string | undefined;
  const envBag = env === undefined ? process.env : env;

  return async (call: {
    workspace: string;
    sessionId?: string;
    resume?: boolean;
    prompt: string;
    issue?: string | number;
    role: string;
    model: string;
  }): Promise<number> => {
    if (!isPlainObject(call)) throw new Error('launch requires a call object');
    const workspace = readOwn(call, 'workspace');
    const sessionId = readOwn(call, 'sessionId');
    const resume = readOwn(call, 'resume');
    const prompt = readOwn(call, 'prompt');
    const issue = readOwn(call, 'issue');
    const role = readOwn(call, 'role');
    const model = readOwn(call, 'model');
    if (!isNonBlank(workspace)) throw new Error('launch workspace must be a non-blank string without NUL bytes');
    if (!isStringWithoutNul(prompt)) throw new Error('launch prompt must be a string without NUL bytes');
    if (modelSelect && !isNonBlank(model)) throw new Error(`model required for ${name}`);
    if (typeof sessionId === 'string' && sessionId.includes('\0')) {
      throw new Error('launch sessionId must be a string without NUL bytes');
    }
    const sessionKey = isStringWithoutNul(sessionId) ? sessionId : undefined;
    const stored = store ? await store.get(name, sessionKey) : null;
    const threadId = isStringWithoutNul(stored) && stored.trim() && !stored.trim().includes('\0') ? stored.trim() : null;
    const built = buildArgs({
      prompt,
      sessionId: sessionKey,
      resume: resume === true,
      model: isStringWithoutNul(model) ? model : '',
      workspace,
      threadId,
    });
    const args = stringArgs(built);
    const started = Date.now();
    const hasIssue = typeof issue === 'string'
      ? issue.trim().length > 0 && !issue.includes('\0')
      : typeof issue === 'number' && Number.isFinite(issue) && issue > 0;
    const recordsUsage = Boolean(record && hasIssue);
    const capture = recordsUsage || Boolean(parseThreadIdFn);
    return new Promise<number>((resolve, reject) => {
      let child: { on: (...args: unknown[]) => unknown; stdout?: unknown; stderr?: unknown };
      try {
        const raw: unknown = spawn(command, args, {
          cwd: workspace,
          env: socket ? { ...childEnv(envBag), RT_GH_PROXY_SOCKET: socket } : childEnv(envBag),
          stdio: ['ignore', capture ? 'pipe' : 'inherit', parseThreadIdFn ? 'pipe' : 'inherit'],
        });
        if (!hasListener(raw, 'on')) {
          reject(new Error('spawnFn returned an invalid child process'));
          return;
        }
        child = raw;
      } catch (err) {
        reject(invalidChild(err));
        return;
      }
      let stdout = '';
      let stderr = '';
      const listen = (stream: unknown, echo: NodeJS.WriteStream, into: 'stdout' | 'stderr') => {
        if (!hasListener(stream, 'on')) return;
        stream.on('data', (chunk: unknown) => {
          try {
            const text = chunkText(chunk);
            if (into === 'stdout') stdout += text;
            else stderr += text;
            if (typeof chunk === 'string' || Buffer.isBuffer(chunk) || chunk instanceof Uint8Array) echo.write(chunk);
            else if (text) echo.write(text);
          } catch {
            // A malformed chunk must not escape the data handler.
          }
        });
      };
      try {
        if (capture) listen(child.stdout, process.stdout, 'stdout');
        if (parseThreadIdFn) listen(child.stderr, process.stderr, 'stderr');
      } catch (err) {
        reject(invalidChild(err));
        return;
      }
      const finish = async (code: number | null): Promise<number> => {
        const parsed = parseThreadIdFn?.(`${stdout}\n${stderr}`);
        const parsedThreadId = isStringWithoutNul(parsed) ? parsed.trim() : '';
        if (parsedThreadId && !parsedThreadId.includes('\0') && store) await store.set(name, sessionKey, parsedThreadId);
        if (recordsUsage && record && hasIssue && (typeof issue === 'string' || typeof issue === 'number')) {
          const usage = parseUsage(name, stdout);
          const counts = usage ?? { inputTokens: null, cachedInputTokens: null, outputTokens: null };
          const now = Date.now();
          await record({
            issue,
            role: typeof role === 'string' ? role : '',
            harness: name,
            model: isStringWithoutNul(model) ? model : '',
            wallMs: Math.max(0, now - started),
            at: now,
            usageKnown: usage !== null,
            ...counts,
          });
        }
        return code ?? 1;
      };
      let settled = false;
      try {
        child.on('error', (err: unknown) => {
          if (settled) return;
          settled = true;
          reject(err);
        });
        // 'close' (not 'exit') when capturing: it fires after stdout and stderr have been fully read.
        child.on(capture ? 'close' : 'exit', (code: number | null) => {
          if (settled) return;
          settled = true;
          finish(code).then(resolve, reject);
        });
      } catch (err) {
        if (settled) return;
        settled = true;
        reject(invalidChild(err));
      }
    });
  };
}
