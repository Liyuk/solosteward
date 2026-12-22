/** Inbound IM message validation, webhook payload parsing, supervisor-inbox ingestion, and local HTTP receiver. */
import { createHash, timingSafeEqual } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';

import { assertSafeSupervisorName, resolveSupervisorForSlugSync } from './registry.ts';
import { openSupervisorInbox, type SupervisorInbox, type SupervisorNotice } from './supervisor-inbox.ts';

export const DEFAULT_INBOUND_MAX_BYTES = 65536;

export type InboundMessageInput = {
  channel?: string;
  sender?: string;
  text: string;
  externalId?: string;
  createdAt?: string;
  issue?: number;
  slug?: string;
  supervisor?: string;
};

export type IngestMessageResult = {
  notice: SupervisorNotice;
  deduplicated: boolean;
};

export type InboundWebhookEvent = {
  notice: SupervisorNotice;
  deduplicated: boolean;
  message: InboundMessageInput;
};

export type InboundWebhookHandlerOptions = {
  home: string;
  supervisor?: string;
  secret?: string;
  maxBytes?: number;
  now?: () => number;
  inbox?: SupervisorInbox;
  onMessage?: (event: InboundWebhookEvent) => void | Promise<void>;
};

export type InboundWebhookServerOptions = InboundWebhookHandlerOptions & {
  host?: string;
  port?: number;
};

export type InboundWebhookServer = {
  server: Server;
  host: string;
  port: number;
  url: string;
  close: () => Promise<void>;
};

class PayloadTooLargeError extends Error {
  constructor(limit: number) {
    super(`payload exceeds ${limit} byte limit`);
    this.name = 'PayloadTooLargeError';
  }
}

function firstNonEmptyString(record: Record<string, unknown>, keys: string[]): string | undefined {
  for (const key of keys) {
    if (!Object.hasOwn(record, key)) continue;
    const val = record[key];
    if (typeof val === 'string' && val.trim()) return val.trim();
  }
  return undefined;
}

function optionalIssueNumber(value: unknown): number | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value === 'number') {
    if (!Number.isSafeInteger(value) || value < 0) {
      throw new TypeError('inbound message issue must be a non-negative integer');
    }
    return value === 0 ? 0 : value;
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (trimmed === '') return undefined;
    if (!/^\d+$/.test(trimmed)) {
      throw new TypeError('inbound message issue must be a non-negative integer');
    }
    const num = Number(trimmed);
    if (!Number.isSafeInteger(num)) {
      throw new TypeError('inbound message issue must be a non-negative integer');
    }
    return num === 0 ? 0 : num;
  }
  throw new TypeError('inbound message issue must be a non-negative integer');
}

function normalizeMaxBytes(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0
    ? value
    : DEFAULT_INBOUND_MAX_BYTES;
}

/**
 * Parse a raw webhook JSON string or object into a validated InboundMessageInput.
 * Supports common IM bridge field aliases (`text`/`body`/`message`/`reason`, `externalId`/`external_id`/`id`, etc.).
 */
export function parseInboundWebhookPayload(raw: unknown): InboundMessageInput {
  let obj: unknown = raw;
  if (typeof raw === 'string') {
    try {
      obj = JSON.parse(raw);
    } catch (err) {
      throw new TypeError(`invalid inbound webhook JSON: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
    throw new TypeError('inbound webhook payload must be a JSON object');
  }
  const record = obj as Record<string, unknown>;
  const text = firstNonEmptyString(record, ['text', 'body', 'message', 'reason', 'content']);
  if (!text) {
    throw new Error('inbound message text is required');
  }
  const supervisor = firstNonEmptyString(record, ['supervisor']);
  return {
    text,
    channel: firstNonEmptyString(record, ['channel', 'platform', 'source']),
    sender: firstNonEmptyString(record, ['sender', 'user', 'from', 'author']),
    externalId: firstNonEmptyString(record, ['externalId', 'external_id', 'messageId', 'message_id', 'id']),
    createdAt: firstNonEmptyString(record, ['createdAt', 'created_at', 'timestamp']),
    issue: optionalIssueNumber(record.issue),
    slug: firstNonEmptyString(record, ['slug']),
    ...(supervisor ? { supervisor } : {}),
  };
}

/**
 * Validate and record an inbound IM message into the supervisor inbox,
 * deduplicating repeated deliveries with the same externalId (per channel).
 */
export function ingestInboundMessage(
  home: string,
  input: InboundMessageInput,
  options: { now?: () => number; inbox?: SupervisorInbox; supervisor?: string } = {},
): IngestMessageResult {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new TypeError('inbound message input must be an object');
  }
  const text = typeof input.text === 'string' ? input.text.trim() : '';
  if (!text) {
    throw new Error('inbound message text is required');
  }
  const issue = optionalIssueNumber(input.issue) ?? 0;
  const channel = (typeof input.channel === 'string' ? input.channel.trim() : '') || 'default';
  const sender = (typeof input.sender === 'string' ? input.sender.trim() : '') || undefined;
  const externalId = (typeof input.externalId === 'string' ? input.externalId.trim() : '') || undefined;
  const createdAt = (typeof input.createdAt === 'string' ? input.createdAt.trim() : '') || undefined;
  const slug = (typeof input.slug === 'string' ? input.slug.trim() : '') || undefined;
  const explicitSupervisor =
    (typeof input.supervisor === 'string' ? input.supervisor.trim() : '') ||
    (typeof options.supervisor === 'string' ? options.supervisor.trim() : '');
  const targetSupervisor = explicitSupervisor
    ? assertSafeSupervisorName(explicitSupervisor)
    : (slug ? resolveSupervisorForSlugSync(home, slug) : undefined);

  const inbox = options.inbox ?? openSupervisorInbox(home, { now: options.now, supervisor: targetSupervisor });
  const existingIds = new Set(inbox.list().map((entry) => entry.id));
  const notice = inbox.enqueue({
    kind: 'message',
    issue,
    slug,
    channel,
    sender,
    externalId,
    reason: text,
    createdAt,
  });

  return {
    notice,
    deduplicated: existingIds.has(notice.id),
  };
}

function sha256(value: string): Buffer {
  return createHash('sha256').update(value, 'utf8').digest();
}

function extractRequestSecret(req: IncomingMessage): string | undefined {
  const authHeader = req.headers.authorization;
  if (typeof authHeader === 'string') {
    const match = authHeader.trim().match(/^Bearer\s+(.+)$/i);
    const extracted = match?.[1]?.trim();
    if (extracted) return extracted;
  }
  for (const headerName of ['x-solosteward-secret', 'x-roundtable-secret'] as const) {
    const secretHeader = req.headers[headerName];
    if (typeof secretHeader === 'string') {
      const trimmed = secretHeader.trim();
      if (trimmed) return trimmed;
    }
  }
  return undefined;
}

function verifySecret(req: IncomingMessage, expected?: string): boolean {
  if (!expected) return true;
  const provided = extractRequestSecret(req);
  if (!provided) return false;
  return timingSafeEqual(sha256(provided), sha256(expected));
}

function readRequestBody(req: IncomingMessage, maxBytes: number): Promise<Buffer> {
  const contentLengthHeader = req.headers['content-length'];
  if (typeof contentLengthHeader === 'string') {
    const declared = Number(contentLengthHeader);
    if (Number.isFinite(declared) && declared > maxBytes) {
      req.resume();
      return Promise.reject(new PayloadTooLargeError(maxBytes));
    }
  }

  return new Promise<Buffer>((resolveBody, rejectBody) => {
    const chunks: Buffer[] = [];
    let totalBytes = 0;
    let settled = false;

    const fail = (err: Error) => {
      if (settled) return;
      settled = true;
      rejectBody(err);
    };

    req.on('data', (chunk: Buffer | string) => {
      if (settled) return;
      const buf = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk;
      totalBytes += buf.length;
      if (totalBytes > maxBytes) {
        settled = true;
        chunks.length = 0;
        req.resume();
        rejectBody(new PayloadTooLargeError(maxBytes));
        return;
      }
      chunks.push(buf);
    });

    req.on('end', () => {
      if (settled) return;
      settled = true;
      resolveBody(Buffer.concat(chunks));
    });

    req.on('close', () => {
      if (!settled && !req.complete) {
        fail(new Error('request aborted'));
      }
    });

    req.on('error', (err) => fail(err instanceof Error ? err : new Error(String(err))));
  });
}

function sendJson(
  res: ServerResponse,
  statusCode: number,
  body: Record<string, unknown>,
  extraHeaders: Record<string, string> = {},
): void {
  if (res.writableEnded || res.destroyed) return;
  res.writeHead(statusCode, {
    'content-type': 'application/json; charset=utf-8',
    ...extraHeaders,
  });
  res.end(JSON.stringify(body));
}

/** Handle a single HTTP webhook request against supervisor-inbox. */
export async function handleInboundWebhookRequest(
  req: IncomingMessage,
  res: ServerResponse,
  options: InboundWebhookHandlerOptions,
): Promise<void> {
  const method = (req.method ?? 'GET').toUpperCase();
  let pathname = '/';
  let querySupervisor: string | undefined;
  try {
    const parsedUrl = new URL(req.url ?? '/', 'http://localhost');
    pathname = parsedUrl.pathname;
    querySupervisor = parsedUrl.searchParams.get('supervisor')?.trim() || undefined;
  } catch {
    pathname = (req.url ?? '/').split('?')[0];
  }
  if (method === 'GET' && (pathname === '/health' || pathname === '/healthz')) {
    sendJson(res, 200, { ok: true });
    return;
  }

  if (method !== 'POST') {
    sendJson(res, 405, { ok: false, error: 'method not allowed' }, { allow: 'POST' });
    return;
  }

  if (!verifySecret(req, options.secret)) {
    sendJson(res, 401, { ok: false, error: 'unauthorized' });
    return;
  }

  const maxBytes = normalizeMaxBytes(options.maxBytes);
  let rawBody: Buffer;
  try {
    rawBody = await readRequestBody(req, maxBytes);
  } catch (err) {
    if (err instanceof PayloadTooLargeError) {
      sendJson(res, 413, { ok: false, error: err.message }, { connection: 'close' });
      return;
    }
    sendJson(res, 400, { ok: false, error: err instanceof Error ? err.message : String(err) });
    return;
  }

  let parsed: unknown;
  try {
    const text = rawBody.toString('utf8').trim();
    if (!text) throw new Error('empty request body');
    parsed = JSON.parse(text);
  } catch {
    sendJson(res, 400, { ok: false, error: 'invalid JSON payload' });
    return;
  }

  let message: InboundMessageInput;
  try {
    message = parseInboundWebhookPayload(parsed);
    if (querySupervisor && !message.supervisor) {
      message = { ...message, supervisor: querySupervisor };
    }
    if (message.supervisor) {
      assertSafeSupervisorName(message.supervisor);
    }
  } catch (err) {
    sendJson(res, 400, { ok: false, error: err instanceof Error ? err.message : String(err) });
    return;
  }

  try {
    const { notice, deduplicated } = ingestInboundMessage(options.home, message, {
      now: options.now,
      inbox: options.inbox,
      supervisor: options.supervisor,
    });
    await options.onMessage?.({ notice, deduplicated, message });
    sendJson(res, 200, { ok: true, id: notice.id, deduplicated });
  } catch (err) {
    sendJson(res, 500, { ok: false, error: err instanceof Error ? err.message : String(err) });
  }
}

/** Start a lightweight local HTTP server that ingests authenticated JSON webhook POSTs into supervisor-inbox. */
export async function startInboundWebhookServer(
  options: InboundWebhookServerOptions,
): Promise<InboundWebhookServer> {
  const host = options.host ?? '127.0.0.1';
  const port = options.port ?? 0;
  const maxBytes = normalizeMaxBytes(options.maxBytes);

  const server = createServer((req, res) => {
    void handleInboundWebhookRequest(req, res, {
      home: options.home,
      supervisor: options.supervisor,
      ['secret']: options.secret,
      maxBytes,
      now: options.now,
      inbox: options.inbox,
      onMessage: options.onMessage,
    });
  });

  await new Promise<void>((resolveListen, rejectListen) => {
    const onError = (err: Error) => {
      server.off('listening', onListening);
      rejectListen(err);
    };
    const onListening = () => {
      server.off('error', onError);
      resolveListen();
    };
    server.once('error', onError);
    server.once('listening', onListening);
    server.listen(port, host);
  });

  const address = server.address() as { address: string; port: number };
  const boundHost = address.address;
  const boundPort = address.port;
  const formattedHost = boundHost.includes(':') ? `[${boundHost}]` : boundHost;
  const url = `http://${formattedHost}:${boundPort}`;

  const close = () =>
    new Promise<void>((resolveClose, rejectClose) => {
      server.close((err) => (err ? rejectClose(err) : resolveClose()));
      server.closeIdleConnections?.();
      server.closeAllConnections?.();
    });

  return {
    server,
    host: boundHost,
    port: boundPort,
    url,
    close,
  };
}
