/** Minimal zero-dependency stdio JSON-RPC 2.0 MCP server for SoloSteward. */
import { readFile } from 'node:fs/promises';

import type { HarnessAdapter } from './harness.ts';
import type { LaneForge } from './lanes.ts';
import type { WebhookFetch } from './outbox.ts';
import type { ProjectRecord } from './registry.ts';
import type { OutboxSink, SupervisorBinding } from './supervisor-control.ts';
import type { ProcessSpawn } from './types.ts';

export const MCP_PROTOCOL_VERSION = '2024-11-05';

export const JSONRPC_PARSE_ERROR = -32700;
export const JSONRPC_INVALID_REQUEST = -32600;
export const JSONRPC_METHOD_NOT_FOUND = -32601;
export const JSONRPC_INVALID_PARAMS = -32602;
export const JSONRPC_INTERNAL_ERROR = -32603;
export const DEFAULT_MAX_LINE_BYTES = 1024 * 1024;

export type JsonRpcId = string | number | null;

export type JsonRpcResponse = {
  jsonrpc: '2.0';
  id: JsonRpcId;
  result?: unknown;
  error?: {
    code: number;
    message: string;
    data?: unknown;
  };
};

export type McpToolDefinition = {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
};

export type McpToolResult = {
  content: Array<{ type: 'text'; text: string }>;
  isError?: boolean;
};

export type McpServerOptions = {
  home: string;
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  stdin: NodeJS.ReadableStream;
  stdout: NodeJS.WritableStream;
  stderr?: NodeJS.WritableStream;
  spawnFn?: ProcessSpawn;
  supervisor?: string;
  workspaceFlag?: string;
  now?: () => number;
  abortSignal?: AbortSignal;
  version?: string;
  openForge?: (project: ProjectRecord) => Promise<LaneForge>;
  supervisorBinding?: SupervisorBinding;
  supervisorAdapter?: HarnessAdapter;
  outbox?: OutboxSink;
  fetch?: WebhookFetch;
  maxLineBytes?: number;
};

function deepFreeze<T>(value: T, seen = new WeakSet<object>()): T {
  if (value === null || typeof value !== 'object') return value;
  const obj = value as object;
  if (seen.has(obj) || Object.isFrozen(obj)) return value;
  seen.add(obj);
  for (const key of Reflect.ownKeys(obj)) {
    deepFreeze((obj as Record<PropertyKey, unknown>)[key], seen);
  }
  return Object.freeze(value);
}

export const MCP_TOOLS: readonly McpToolDefinition[] = deepFreeze([
  {
    name: 'solosteward_status',
    description: 'Inspect SoloSteward registry, active lanes, and supervisor session status.',
    inputSchema: {
      type: 'object',
      properties: {
        supervisor: {
          type: 'string',
          description: 'Optional supervisor name to filter status.',
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'solosteward_queue',
    description: 'Inspect SoloSteward queue snapshot, active lanes, candidates, stalled lanes, and open blockers.',
    inputSchema: {
      type: 'object',
      properties: {
        supervisor: {
          type: 'string',
          description: 'Optional supervisor name to scope the queue snapshot.',
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'solosteward_inbox_send',
    description: 'Send a deduplicated inbound message to the SoloSteward supervisor inbox.',
    inputSchema: {
      type: 'object',
      properties: {
        text: {
          type: 'string',
          description: 'Message text to enqueue in the supervisor inbox.',
        },
        supervisor: {
          type: 'string',
          description: 'Optional target supervisor name.',
        },
        channel: {
          type: 'string',
          description: 'Optional source channel (default: mcp).',
        },
        sender: {
          type: 'string',
          description: 'Optional sender identifier.',
        },
        externalId: {
          type: 'string',
          description: 'Optional external id for deduplication.',
        },
        issue: {
          type: 'integer',
          minimum: 0,
          description: 'Optional related issue number.',
        },
        slug: {
          type: 'string',
          description: 'Optional project slug.',
        },
      },
      required: ['text'],
      additionalProperties: false,
    },
  },
  {
    name: 'solosteward_chat',
    description: 'Send a message to the persistent SoloSteward supervisor session and execute any returned directives.',
    inputSchema: {
      type: 'object',
      properties: {
        message: {
          type: 'string',
          description: 'Message or instruction to send to the supervisor session.',
        },
        supervisor: {
          type: 'string',
          description: 'Optional supervisor name.',
        },
        workspace: {
          type: 'string',
          description: 'Optional workspace path.',
        },
        harness: {
          type: 'string',
          description: 'Optional harness override.',
        },
        model: {
          type: 'string',
          description: 'Optional model override.',
        },
        effort: {
          type: 'string',
          description: 'Optional effort override.',
        },
      },
      required: ['message'],
      additionalProperties: false,
    },
  },
]);

const TOOL_NAMES = new Set(MCP_TOOLS.map((tool) => tool.name));
const TOOL_ALLOWED_ARGS = new Map<string, Set<string>>(
  MCP_TOOLS.map((tool) => {
    const props = isRecord(tool.inputSchema.properties) ? Object.keys(tool.inputSchema.properties) : [];
    return [tool.name, new Set(props)];
  }),
);

function isRecord(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  try {
    const proto = Object.getPrototypeOf(value);
    return proto === Object.prototype || proto === null;
  } catch {
    return false;
  }
}

/** Format untrusted values, including Symbol and null-prototype objects, without throwing. */
function describe(value: unknown): string {
  try {
    if (typeof value === 'string') return value.includes('\0') ? value.split('\0').join('\\0') : value;
    if (typeof value === 'symbol') return Symbol.prototype.toString.call(value);
    if (value === null) return 'null';
    if (value === undefined) return 'undefined';
    if (typeof value === 'number') {
      if (Number.isNaN(value)) return 'NaN';
      if (value === Infinity) return 'Infinity';
      if (value === -Infinity) return '-Infinity';
      return String(value);
    }
    if (typeof value === 'boolean' || typeof value === 'bigint') return String(value);
    if (typeof value === 'function') return '[function]';
    return Object.prototype.toString.call(value);
  } catch {
    return 'unknown';
  }
}

/** Format thrown values, including Symbol and null-prototype objects, without String() coercion. */
function errorText(err: unknown): string {
  try {
    if (typeof err === 'symbol') return Symbol.prototype.toString.call(err);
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
      } catch (inner) {
        return describe(inner);
      }
      if (typeof message === 'string') return message.includes('\0') ? message.split('\0').join('\\0') : message;
      return describe(message);
    }
  } catch {
    return 'unknown error';
  }
  return describe(err);
}

/** `/`, `\\`, slash-only paths, and Windows drive roots must not be used as replaceAll needles. */
function isPathRoot(home: string): boolean {
  return /^[\\/]+$/.test(home) || /^[A-Za-z]:[\\/]*$/.test(home);
}

function redactHome(text: string, home: string): string {
  if (typeof text !== 'string') return errorText(text);
  if (typeof home !== 'string') return text;
  if (!home || isPathRoot(home) || home.includes('\0')) return text;
  return text.replaceAll(home, '~');
}

function assertNoNul(key: string, value: string): void {
  if (value.includes('\0')) {
    throw new TypeError(`${key} must not contain NUL`);
  }
}

function optionalNonEmptyString(args: Record<string, unknown>, key: string): string | undefined {
  if (!Object.hasOwn(args, key)) return undefined;
  const value = args[key];
  if (value === undefined) return undefined;
  if (typeof value !== 'string') {
    throw new TypeError(`${key} must be a string`);
  }
  assertNoNul(key, value);
  const trimmed = value.trim();
  return trimmed || undefined;
}

function requiredNonEmptyString(args: Record<string, unknown>, key: string): string {
  const value = Object.hasOwn(args, key) ? args[key] : undefined;
  if (typeof value !== 'string') {
    throw new TypeError(`${key} must be a non-empty string`);
  }
  assertNoNul(key, value);
  if (!value.trim()) {
    throw new TypeError(`${key} must be a non-empty string`);
  }
  return value.trim();
}

function optionalNonNegativeInt(args: Record<string, unknown>, key: string): number | undefined {
  if (!Object.hasOwn(args, key)) return undefined;
  const value = args[key];
  if (value === undefined) return undefined;
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    throw new TypeError(`${key} must be a non-negative integer`);
  }
  return value;
}

async function resolveServerVersion(explicit?: string): Promise<string> {
  if (typeof explicit === 'string') {
    const trimmed = explicit.trim();
    if (trimmed && !trimmed.includes('\0')) return trimmed;
  }
  try {
    const raw = await readFile(new URL('../package.json', import.meta.url), 'utf8');
    const pkg = JSON.parse(raw) as unknown;
    if (isRecord(pkg) && Object.hasOwn(pkg, 'version') && typeof pkg.version === 'string') {
      const trimmed = pkg.version.trim();
      if (trimmed && !trimmed.includes('\0')) return trimmed;
    }
  } catch {
    // Fallback below.
  }
  return '0.3.0';
}

function isOptsRecord(value: unknown): value is object {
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
  } catch (err) {
    throw new Error(`${key} is malformed (${errorText(err)})`);
  }
}

function readOptionalString(record: object, key: string): string | undefined {
  if (!Object.hasOwn(record, key)) return undefined;
  const value = readOwn(record, key);
  if (value == null) return undefined;
  if (typeof value !== 'string') {
    throw new Error(`${key} must be a string (${describe(value)})`);
  }
  if (value.includes('\0')) {
    throw new Error(`${key} must not contain NUL`);
  }
  const trimmed = value.trim();
  return trimmed || undefined;
}

function readHome(record: object): string {
  if (!Object.hasOwn(record, 'home')) {
    throw new Error('home must be a string');
  }
  const value = readOwn(record, 'home');
  if (typeof value !== 'string') {
    throw new Error(`home must be a string (${describe(value)})`);
  }
  if (value.includes('\0')) {
    throw new Error('home must not contain NUL');
  }
  return value.trim();
}

function readVersion(record: object): string | undefined {
  if (!Object.hasOwn(record, 'version')) return undefined;
  let value: unknown;
  try {
    value = (record as Record<string, unknown>).version;
  } catch {
    return undefined;
  }
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  if (!trimmed || trimmed.includes('\0')) return undefined;
  return trimmed;
}

function readFunction(record: object, key: string): unknown {
  if (!Object.hasOwn(record, key)) return undefined;
  let value: unknown;
  try {
    value = (record as Record<string, unknown>)[key];
  } catch {
    return undefined;
  }
  return typeof value === 'function' ? value : undefined;
}

function readAbortSignal(record: object): AbortSignal | undefined {
  if (!Object.hasOwn(record, 'abortSignal')) return undefined;
  let value: unknown;
  try {
    value = (record as Record<string, unknown>).abortSignal;
  } catch {
    return undefined;
  }
  if (value == null || typeof value !== 'object') return undefined;
  try {
    if (typeof (value as AbortSignal).aborted !== 'boolean') return undefined;
    return value as AbortSignal;
  } catch {
    return undefined;
  }
}

function isReadableStream(value: unknown): value is NodeJS.ReadableStream {
  if (value == null || (typeof value !== 'object' && typeof value !== 'function')) return false;
  try {
    return typeof (value as { on?: unknown }).on === 'function';
  } catch {
    return false;
  }
}

function isWritableStream(value: unknown): value is NodeJS.WritableStream {
  if (value == null || (typeof value !== 'object' && typeof value !== 'function')) return false;
  try {
    return typeof (value as { write?: unknown }).write === 'function';
  } catch {
    return false;
  }
}

function readOptionalObject<T>(record: object, key: string): T | undefined {
  if (!Object.hasOwn(record, key)) return undefined;
  let value: unknown;
  try {
    value = (record as Record<string, unknown>)[key];
  } catch {
    return undefined;
  }
  if (value == null) return undefined;
  if (typeof value !== 'object') return undefined;
  return value as T;
}

function readEnv(record: object): NodeJS.ProcessEnv | undefined {
  if (!Object.hasOwn(record, 'env')) return undefined;
  let value: unknown;
  try {
    value = (record as Record<string, unknown>).env;
  } catch {
    return undefined;
  }
  if (value == null || typeof value !== 'object' || Array.isArray(value)) return undefined;
  return value as NodeJS.ProcessEnv;
}

function readMaxLineBytes(record: object): number | undefined {
  if (!Object.hasOwn(record, 'maxLineBytes')) return undefined;
  let value: unknown;
  try {
    value = (record as Record<string, unknown>).maxLineBytes;
  } catch {
    return undefined;
  }
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) return value;
  return undefined;
}

function normalizeMcpServerOptions(opts: unknown): McpServerOptions {
  if (!isOptsRecord(opts)) {
    throw new Error(`opts must be an object (${describe(opts)})`);
  }
  const home = readHome(opts);
  const stdin = readOwn(opts, 'stdin');
  if (!isReadableStream(stdin)) {
    throw new Error(`stdin must be a readable stream (${describe(stdin)})`);
  }
  const stdout = readOwn(opts, 'stdout');
  if (!isWritableStream(stdout)) {
    throw new Error(`stdout must be a writable stream (${describe(stdout)})`);
  }
  const stderr = readOwn(opts, 'stderr');
  const normalized: McpServerOptions = {
    home,
    stdin,
    stdout,
    cwd: readOptionalString(opts, 'cwd'),
    env: readEnv(opts),
    supervisor: readOptionalString(opts, 'supervisor'),
    workspaceFlag: readOptionalString(opts, 'workspaceFlag'),
    version: readVersion(opts),
    now: readFunction(opts, 'now') as McpServerOptions['now'],
    openForge: readFunction(opts, 'openForge') as McpServerOptions['openForge'],
    spawnFn: readFunction(opts, 'spawnFn') as McpServerOptions['spawnFn'],
    fetch: readFunction(opts, 'fetch') as McpServerOptions['fetch'],
    abortSignal: readAbortSignal(opts),
    supervisorBinding: readOptionalObject(opts, 'supervisorBinding'),
    supervisorAdapter: readOptionalObject(opts, 'supervisorAdapter'),
    outbox: readOptionalObject(opts, 'outbox'),
    maxLineBytes: readMaxLineBytes(opts),
  };
  if (isWritableStream(stderr)) normalized.stderr = stderr;
  return normalized;
}

function writeStderr(stderr: NodeJS.WritableStream | undefined, message: string): void {
  try {
    if (stderr == null || (typeof stderr !== 'object' && typeof stderr !== 'function')) return;
    const write = (stderr as { write?: unknown }).write;
    if (typeof write !== 'function') return;
    write.call(stderr, message);
  } catch {
    // A broken stderr must not become a secondary TypeError.
  }
}

function signalAborted(signal: AbortSignal | undefined): boolean {
  if (!signal) return false;
  try {
    return signal.aborted === true;
  } catch {
    return true;
  }
}

function isFiniteId(value: unknown): value is string | number | null {
  if (value === null || typeof value === 'string') return true;
  return typeof value === 'number' && Number.isFinite(value);
}

function decodeChunk(chunk: unknown): string | undefined {
  if (typeof chunk === 'string') return chunk;
  if (Buffer.isBuffer(chunk)) {
    try {
      return chunk.toString('utf8');
    } catch {
      return undefined;
    }
  }
  return undefined;
}

function textResult(text: string, isError = false): McpToolResult {
  return isError
    ? { content: [{ type: 'text', text }], isError: true }
    : { content: [{ type: 'text', text }] };
}

function errorResponse(id: JsonRpcId, code: number, message: string): JsonRpcResponse {
  return {
    jsonrpc: '2.0',
    id,
    error: { code, message },
  };
}

async function resolveOptionalSupervisor(
  args: Record<string, unknown>,
  defaultSupervisor: string | undefined,
): Promise<string | undefined> {
  const raw = optionalNonEmptyString(args, 'supervisor') ?? defaultSupervisor;
  if (raw === undefined) return undefined;
  const { assertSafeSupervisorName } = await import('./registry.ts');
  return assertSafeSupervisorName(raw);
}

function probeNow(now: McpServerOptions['now']): void {
  // Status formatting swallows clock throws. Probe here so tool errors still
  // redact home and format Symbol or null-prototype throws.
  if (typeof now === 'function') now();
}

async function callStatusTool(
  args: Record<string, unknown>,
  opts: McpServerOptions,
): Promise<McpToolResult> {
  const supervisor = await resolveOptionalSupervisor(args, opts.supervisor);
  probeNow(opts.now);
  const { formatRegistryStatus } = await import('./supervisor.ts');
  const status = await formatRegistryStatus(opts.home, {
    now: opts.now,
    env: opts.env,
    ...(supervisor !== undefined ? { supervisor } : {}),
  });
  return textResult(redactHome(status, opts.home));
}

async function callQueueTool(
  args: Record<string, unknown>,
  opts: McpServerOptions,
): Promise<McpToolResult> {
  const supervisor = await resolveOptionalSupervisor(args, opts.supervisor);
  const { collectSupervisorSnapshot, formatQueueStatus } = await import('./supervisor-control.ts');
  const snapshot = await collectSupervisorSnapshot(opts.home, {
    now: opts.now,
    env: opts.env,
    openForge: opts.openForge,
    ...(supervisor !== undefined ? { supervisor } : {}),
  });
  const queueStatus = formatQueueStatus(snapshot);
  return textResult(JSON.stringify({
    ...(supervisor !== undefined ? { supervisor } : {}),
    allLanesIdle: snapshot.allLanesIdle,
    idleLanes: snapshot.idleLanes,
    goCount: snapshot.goCount,
    queuedRtGoCount: snapshot.queuedRtGoCount,
    queueEmpty: snapshot.queueEmpty,
    hasCiWaitLanes: snapshot.hasCiWaitLanes,
    activeLanes: snapshot.activeLanes,
    candidates: snapshot.candidates,
    stalledLanes: snapshot.stalledLanes,
    openBlockers: snapshot.openBlockers ?? [],
    ...(queueStatus ? { queueStatus } : {}),
  }, null, 2));
}

async function callInboxSendTool(
  args: Record<string, unknown>,
  opts: McpServerOptions,
): Promise<McpToolResult> {
  const text = requiredNonEmptyString(args, 'text');
  const supervisor = await resolveOptionalSupervisor(args, opts.supervisor);
  const channel = optionalNonEmptyString(args, 'channel') ?? 'mcp';
  const sender = optionalNonEmptyString(args, 'sender');
  const externalId = optionalNonEmptyString(args, 'externalId');
  const issue = optionalNonNegativeInt(args, 'issue');
  const slug = optionalNonEmptyString(args, 'slug');

  const { ingestInboundMessage } = await import('./inbox-ingest.ts');
  const result = ingestInboundMessage(
    opts.home,
    {
      text,
      channel,
      sender,
      externalId,
      issue,
      slug,
      ...(supervisor !== undefined ? { supervisor } : {}),
    },
    {
      now: opts.now,
      ...(supervisor !== undefined ? { supervisor } : {}),
    },
  );
  return textResult(JSON.stringify({
    ...result.notice,
    deduplicated: result.deduplicated,
  }, null, 2));
}

async function callChatTool(
  args: Record<string, unknown>,
  opts: McpServerOptions,
): Promise<McpToolResult> {
  const message = requiredNonEmptyString(args, 'message');
  const supervisor = await resolveOptionalSupervisor(args, opts.supervisor);
  if (supervisor !== undefined) {
    const { hasSupervisor } = await import('./registry.ts');
    if (!(await hasSupervisor(opts.home, supervisor))) {
      throw new Error(`unknown supervisor "${supervisor}"`);
    }
  }

  const workspaceFlag = optionalNonEmptyString(args, 'workspace') ?? opts.workspaceFlag;
  const harness = optionalNonEmptyString(args, 'harness');
  const model = optionalNonEmptyString(args, 'model');
  const effort = optionalNonEmptyString(args, 'effort');
  const env = opts.env ?? process.env;
  const cwd = opts.cwd ?? process.cwd();
  const spawnFn = opts.spawnFn ?? (() => {
    throw new Error('spawnFn is required when no supervisorBinding or supervisorAdapter is provided');
  });

  const { createSupervisorChatContext } = await import('./cli/chat.ts');
  const { createDefaultOutboxSink } = await import('./outbox.ts');
  const { runSupervisorChat } = await import('./supervisor-control.ts');
  const { formatRegistryStatus, runRegisteredCycles } = await import('./supervisor.ts');

  const { binding } = await createSupervisorChatContext({
    home: opts.home,
    cwd,
    env,
    stdin: opts.stdin,
    stdout: opts.stdout as NodeJS.WriteStream,
    stderr: (opts.stderr ?? process.stderr) as NodeJS.WriteStream,
    isTTY: false,
    spawnFn,
    supervisor,
    workspaceFlag,
    prompt: message,
    harness,
    model,
    effort,
    supervisorAdapter: opts.supervisorAdapter,
    supervisorBinding: opts.supervisorBinding,
    openForge: opts.openForge,
    outbox: opts.outbox,
    fetch: opts.fetch,
  }, supervisor);

  const outbox = opts.outbox ?? createDefaultOutboxSink(opts.home, {
    supervisor,
    env,
    fetch: opts.fetch,
  });

  const result = await runSupervisorChat({
    home: opts.home,
    supervisor,
    message,
    status: await formatRegistryStatus(opts.home, supervisor !== undefined ? { supervisor, env, now: opts.now } : { env, now: opts.now }),
    deps: {
      binding,
      supervisor,
      spawn: spawnFn,
      env,
      now: opts.now,
      openForge: opts.openForge,
      outbox,
      advance: () => runRegisteredCycles(opts.home, {
        home: opts.home,
        supervisor,
        env,
        spawn: spawnFn,
      }),
    },
  });

  return textResult(JSON.stringify({
    sessionId: result.sessionId,
    resumed: result.resumed,
    turnCount: result.turnCount,
    text: result.text,
    actions: result.actions,
    wake: result.wake,
  }, null, 2));
}

async function executeToolCall(
  name: string,
  args: Record<string, unknown>,
  opts: McpServerOptions,
): Promise<McpToolResult> {
  try {
    const allowedKeys = TOOL_ALLOWED_ARGS.get(name);
    if (allowedKeys) {
      const unknownKeys = Object.keys(args).filter((key) => !allowedKeys.has(key));
      if (unknownKeys.length > 0) {
        return textResult(
          `Unknown argument${unknownKeys.length === 1 ? '' : 's'} for ${name}: ${unknownKeys.join(', ')}`,
          true,
        );
      }
    }
    switch (name) {
      case 'solosteward_status':
        return await callStatusTool(args, opts);
      case 'solosteward_queue':
        return await callQueueTool(args, opts);
      case 'solosteward_inbox_send':
        return await callInboxSendTool(args, opts);
      case 'solosteward_chat':
        return await callChatTool(args, opts);
      default:
        return textResult(`Unknown tool: ${name}`, true);
    }
  } catch (err) {
    return textResult(redactHome(errorText(err), opts.home), true);
  }
}

export function createMcpRequestHandler(opts: McpServerOptions) {
  const normalized = normalizeMcpServerOptions(opts);
  const home = normalized.home;
  let cachedVersion: Promise<string> | null = null;
  const getVersion = () => {
    if (!cachedVersion) cachedVersion = resolveServerVersion(normalized.version);
    return cachedVersion;
  };

  return async function handleMessage(rawLine: unknown): Promise<JsonRpcResponse | null> {
    let id: JsonRpcId = null;
    try {
      if (typeof rawLine !== 'string') {
        return errorResponse(null, JSONRPC_PARSE_ERROR, 'Parse error');
      }

      let parsed: unknown;
      try {
        parsed = JSON.parse(rawLine);
      } catch {
        return errorResponse(null, JSONRPC_PARSE_ERROR, 'Parse error');
      }

      if (!isRecord(parsed)) {
        return errorResponse(null, JSONRPC_INVALID_REQUEST, 'Invalid Request');
      }

      const hasId = Object.hasOwn(parsed, 'id') && parsed.id !== undefined;
      const rawId = hasId ? parsed.id : undefined;
      const idValid = isFiniteId(rawId);
      id = idValid ? (rawId as JsonRpcId) : null;

      const jsonrpc = Object.hasOwn(parsed, 'jsonrpc') ? parsed.jsonrpc : undefined;
      const method = Object.hasOwn(parsed, 'method') ? parsed.method : undefined;
      const hasParams = Object.hasOwn(parsed, 'params');
      const params = hasParams ? parsed.params : undefined;

      if (jsonrpc !== '2.0' || typeof method !== 'string' || !method.trim() || (hasId && !idValid)) {
        return errorResponse(id, JSONRPC_INVALID_REQUEST, 'Invalid Request');
      }

      if (hasParams && params !== undefined && !isRecord(params)) {
        return errorResponse(id, JSONRPC_INVALID_PARAMS, 'Invalid params: params must be an object');
      }

      if (!hasId) {
        // JSON-RPC 2.0 notifications (e.g. notifications/initialized) must not produce a response.
        return null;
      }

      try {
        switch (method) {
          case 'initialize': {
            const version = await getVersion();
            return {
              jsonrpc: '2.0',
              id,
              result: {
                protocolVersion: MCP_PROTOCOL_VERSION,
                capabilities: {
                  tools: {},
                },
                serverInfo: {
                  name: 'solosteward',
                  version,
                },
              },
            };
          }
          case 'ping':
            return {
              jsonrpc: '2.0',
              id,
              result: {},
            };
          case 'tools/list':
            return {
              jsonrpc: '2.0',
              id,
              result: {
                tools: MCP_TOOLS,
              },
            };
          case 'tools/call': {
            if (!isRecord(params) || !Object.hasOwn(params, 'name') || typeof params.name !== 'string') {
              return errorResponse(id, JSONRPC_INVALID_PARAMS, 'Invalid params: tool name is required');
            }
            const toolName = params.name;
            if (!TOOL_NAMES.has(toolName)) {
              return errorResponse(id, JSONRPC_INVALID_PARAMS, `Unknown tool: ${toolName}`);
            }
            const hasArgs = Object.hasOwn(params, 'arguments');
            const rawArgs = hasArgs ? params.arguments : undefined;
            if (hasArgs && rawArgs !== undefined && !isRecord(rawArgs)) {
              return errorResponse(id, JSONRPC_INVALID_PARAMS, 'Invalid params: arguments must be an object');
            }
            const args: Record<string, unknown> = isRecord(rawArgs) ? rawArgs : {};
            const result = await executeToolCall(toolName, args, normalized);
            return {
              jsonrpc: '2.0',
              id,
              result,
            };
          }
          default:
            return errorResponse(id, JSONRPC_METHOD_NOT_FOUND, `Method not found: ${method}`);
        }
      } catch (err) {
        return errorResponse(id, JSONRPC_INTERNAL_ERROR, redactHome(errorText(err), home));
      }
    } catch (err) {
      return errorResponse(id, JSONRPC_INTERNAL_ERROR, redactHome(errorText(err), home));
    }
  };
}

export async function runMcpServer(opts: McpServerOptions): Promise<number> {
  const normalized = normalizeMcpServerOptions(opts);
  const handleMessage = createMcpRequestHandler(normalized);
  const stdin = normalized.stdin;
  const stdout = normalized.stdout;
  const stderr = normalized.stderr;
  const home = normalized.home;
  const abortSignal = normalized.abortSignal;
  const maxLineBytes = normalized.maxLineBytes ?? DEFAULT_MAX_LINE_BYTES;

  if (signalAborted(abortSignal)) return 0;

  let buffer = '';
  let discardingOversized = false;
  let queue: Promise<void> = Promise.resolve();

  const report = (err: unknown, prefix = 'solosteward mcp: ') => {
    writeStderr(stderr, `${prefix}${redactHome(errorText(err), home)}\n`);
  };

  const enqueueResponse = (response: JsonRpcResponse) => {
    queue = queue.then(() => {
      if (signalAborted(abortSignal)) return;
      stdout.write(`${JSON.stringify(response)}\n`);
    }).catch((err) => {
      report(err);
    });
  };

  const enqueueLine = (line: string) => {
    const trimmed = line.replace(/\r$/, '');
    if (!trimmed.trim()) return;
    queue = queue.then(async () => {
      if (signalAborted(abortSignal)) return;
      const response = await handleMessage(trimmed);
      if (signalAborted(abortSignal)) return;
      if (response) {
        stdout.write(`${JSON.stringify(response)}\n`);
      }
    }).catch((err) => {
      report(err);
    });
  };

  return await new Promise<number>((resolveDone) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      unlisten(stdin, 'data', onData);
      unlisten(stdin, 'end', onEnd);
      unlisten(stdin, 'close', onEnd);
      unlisten(stdin, 'error', onError);
      try {
        abortSignal?.removeEventListener('abort', onAbort);
      } catch {
        // Hostile abort signals must not block shutdown.
      }
      void queue.finally(() => resolveDone(0));
    };

    const onData = (chunk: unknown) => {
      try {
        const text = decodeChunk(chunk);
        if (text === undefined) {
          writeStderr(stderr, 'solosteward mcp: ignoring malformed stdin chunk\n');
          return;
        }
        let remaining = text;
        while (remaining.length > 0) {
          if (discardingOversized) {
            const nl = remaining.indexOf('\n');
            if (nl === -1) {
              return;
            }
            discardingOversized = false;
            remaining = remaining.slice(nl + 1);
            continue;
          }

          const nl = remaining.indexOf('\n');
          if (nl === -1) {
            const nextBytes = Buffer.byteLength(buffer, 'utf8') + Buffer.byteLength(remaining, 'utf8');
            if (nextBytes > maxLineBytes) {
              buffer = '';
              discardingOversized = true;
              enqueueResponse(errorResponse(null, JSONRPC_INVALID_REQUEST, 'Invalid Request'));
              return;
            }
            buffer += remaining;
            return;
          }

          const segment = remaining.slice(0, nl);
          const lineBytes = Buffer.byteLength(buffer, 'utf8') + Buffer.byteLength(segment, 'utf8');
          if (lineBytes > maxLineBytes) {
            buffer = '';
            enqueueResponse(errorResponse(null, JSONRPC_INVALID_REQUEST, 'Invalid Request'));
          } else {
            const line = buffer + segment;
            buffer = '';
            enqueueLine(line);
          }
          remaining = remaining.slice(nl + 1);
        }
      } catch (err) {
        report(err);
      }
    };

    const onEnd = () => {
      try {
        if (!discardingOversized && buffer.trim()) {
          enqueueLine(buffer);
        }
        buffer = '';
        discardingOversized = false;
        finish();
      } catch (err) {
        report(err);
        finish();
      }
    };

    const onError = (err: unknown) => {
      writeStderr(stderr, `solosteward mcp: stdin error: ${redactHome(errorText(err), home)}\n`);
      finish();
    };

    const onAbort = () => {
      finish();
    };

    try {
      if ('setEncoding' in stdin && typeof stdin.setEncoding === 'function') {
        stdin.setEncoding('utf8');
      }
    } catch (err) {
      report(err);
    }
    try {
      stdin.on('data', onData);
      stdin.on('end', onEnd);
      stdin.on('close', onEnd);
      stdin.on('error', onError);
    } catch (err) {
      report(err);
      resolveDone(1);
      return;
    }
    try {
      if (abortSignal && typeof abortSignal.addEventListener === 'function') {
        abortSignal.addEventListener('abort', onAbort, { once: true });
      }
    } catch (err) {
      report(err);
    }
    try {
      if ('resume' in stdin && typeof stdin.resume === 'function') {
        stdin.resume();
      }
    } catch (err) {
      report(err);
    }
  });
}

function unlisten(stream: NodeJS.ReadableStream, event: string, handler: (...args: unknown[]) => void): void {
  try {
    const candidate = stream as { off?: unknown; removeListener?: unknown };
    if (typeof candidate.off === 'function') {
      candidate.off.call(stream, event, handler);
      return;
    }
    if (typeof candidate.removeListener === 'function') {
      candidate.removeListener.call(stream, event, handler);
    }
  } catch {
    // Detach failures must not reject server shutdown.
  }
}
