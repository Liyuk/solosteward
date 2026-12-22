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

export const MCP_TOOLS: McpToolDefinition[] = [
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
];

const TOOL_NAMES = new Set(MCP_TOOLS.map((tool) => tool.name));
const TOOL_ALLOWED_ARGS = new Map<string, Set<string>>(
  MCP_TOOLS.map((tool) => {
    const props = isRecord(tool.inputSchema.properties) ? Object.keys(tool.inputSchema.properties) : [];
    return [tool.name, new Set(props)];
  }),
);

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function redactHome(text: string, home: string): string {
  return home ? text.replaceAll(home, '~') : text;
}

function optionalNonEmptyString(args: Record<string, unknown>, key: string): string | undefined {
  if (!Object.hasOwn(args, key)) return undefined;
  const value = args[key];
  if (value === undefined) return undefined;
  if (typeof value !== 'string') {
    throw new TypeError(`${key} must be a string`);
  }
  const trimmed = value.trim();
  return trimmed || undefined;
}

function requiredNonEmptyString(args: Record<string, unknown>, key: string): string {
  const value = Object.hasOwn(args, key) ? args[key] : undefined;
  if (typeof value !== 'string' || !value.trim()) {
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
  if (explicit) return explicit;
  try {
    const raw = await readFile(new URL('../package.json', import.meta.url), 'utf8');
    const pkg = JSON.parse(raw) as unknown;
    if (isRecord(pkg) && typeof pkg.version === 'string' && pkg.version.trim()) {
      return pkg.version.trim();
    }
  } catch {
    // Fallback below.
  }
  return '0.3.0';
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

async function callStatusTool(
  args: Record<string, unknown>,
  opts: McpServerOptions,
): Promise<McpToolResult> {
  const supervisor = await resolveOptionalSupervisor(args, opts.supervisor);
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
    const message = redactHome(err instanceof Error ? err.message : String(err), opts.home);
    return textResult(message, true);
  }
}

export function createMcpRequestHandler(opts: McpServerOptions) {
  let cachedVersion: Promise<string> | null = null;
  const getVersion = () => {
    if (!cachedVersion) cachedVersion = resolveServerVersion(opts.version);
    return cachedVersion;
  };

  return async function handleMessage(rawLine: string): Promise<JsonRpcResponse | null> {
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
    const rawId = parsed.id;
    const idValid = rawId === null || typeof rawId === 'string' || typeof rawId === 'number';
    const id: JsonRpcId = idValid ? (rawId as JsonRpcId) : null;

    if (parsed.jsonrpc !== '2.0' || typeof parsed.method !== 'string' || !parsed.method.trim() || (hasId && !idValid)) {
      return errorResponse(id, JSONRPC_INVALID_REQUEST, 'Invalid Request');
    }

    if (parsed.params !== undefined && !isRecord(parsed.params)) {
      return errorResponse(id, JSONRPC_INVALID_PARAMS, 'Invalid params: params must be an object');
    }

    const method = parsed.method;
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
          if (!isRecord(parsed.params) || typeof parsed.params.name !== 'string') {
            return errorResponse(id, JSONRPC_INVALID_PARAMS, 'Invalid params: tool name is required');
          }
          const toolName = parsed.params.name;
          if (!TOOL_NAMES.has(toolName)) {
            return errorResponse(id, JSONRPC_INVALID_PARAMS, `Unknown tool: ${toolName}`);
          }
          const rawArgs = parsed.params.arguments;
          if (rawArgs !== undefined && !isRecord(rawArgs)) {
            return errorResponse(id, JSONRPC_INVALID_PARAMS, 'Invalid params: arguments must be an object');
          }
          const result = await executeToolCall(toolName, rawArgs ?? {}, opts);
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
      const message = err instanceof Error ? err.message : String(err);
      return errorResponse(id, JSONRPC_INTERNAL_ERROR, message);
    }
  };
}

export async function runMcpServer(opts: McpServerOptions): Promise<number> {
  const handleMessage = createMcpRequestHandler(opts);
  const stdin = opts.stdin;
  const stdout = opts.stdout;
  const maxLineBytes =
    typeof opts.maxLineBytes === 'number' && Number.isFinite(opts.maxLineBytes) && opts.maxLineBytes > 0
      ? opts.maxLineBytes
      : DEFAULT_MAX_LINE_BYTES;

  if (opts.abortSignal?.aborted) return 0;

  let buffer = '';
  let discardingOversized = false;
  let queue: Promise<void> = Promise.resolve();

  const enqueueResponse = (response: JsonRpcResponse) => {
    queue = queue.then(() => {
      if (opts.abortSignal?.aborted) return;
      stdout.write(`${JSON.stringify(response)}\n`);
    }).catch((err) => {
      const message = err instanceof Error ? err.message : String(err);
      opts.stderr?.write(`solosteward mcp: ${message}\n`);
    });
  };

  const enqueueLine = (line: string) => {
    const trimmed = line.replace(/\r$/, '');
    if (!trimmed.trim()) return;
    queue = queue.then(async () => {
      if (opts.abortSignal?.aborted) return;
      const response = await handleMessage(trimmed);
      if (opts.abortSignal?.aborted) return;
      if (response) {
        stdout.write(`${JSON.stringify(response)}\n`);
      }
    }).catch((err) => {
      const message = err instanceof Error ? err.message : String(err);
      opts.stderr?.write(`solosteward mcp: ${message}\n`);
    });
  };

  return await new Promise<number>((resolveDone) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      stdin.off('data', onData);
      stdin.off('end', onEnd);
      stdin.off('close', onEnd);
      stdin.off('error', onError);
      opts.abortSignal?.removeEventListener('abort', onAbort);
      void queue.finally(() => resolveDone(0));
    };

    const onData = (chunk: string | Buffer) => {
      let remaining = typeof chunk === 'string' ? chunk : chunk.toString('utf8');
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
    };

    const onEnd = () => {
      if (!discardingOversized && buffer.trim()) {
        enqueueLine(buffer);
      }
      buffer = '';
      discardingOversized = false;
      finish();
    };

    const onError = (err: unknown) => {
      const message = err instanceof Error ? err.message : String(err);
      opts.stderr?.write(`solosteward mcp: stdin error: ${message}\n`);
      finish();
    };

    const onAbort = () => {
      finish();
    };

    if ('setEncoding' in stdin && typeof stdin.setEncoding === 'function') {
      stdin.setEncoding('utf8');
    }
    stdin.on('data', onData);
    stdin.on('end', onEnd);
    stdin.on('close', onEnd);
    stdin.on('error', onError);
    opts.abortSignal?.addEventListener('abort', onAbort, { once: true });
    if ('resume' in stdin && typeof stdin.resume === 'function') {
      stdin.resume();
    }
  });
}
