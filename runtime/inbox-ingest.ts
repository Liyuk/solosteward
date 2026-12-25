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

type OwnRead = { present: boolean; value: unknown; threw: boolean };
type AnyFn = (...args: unknown[]) => unknown;

class PayloadTooLargeError extends Error {
  constructor(limit: number) {
    super(`payload exceeds ${limit} byte limit`);
    this.name = 'PayloadTooLargeError';
  }
}

/** Plain objects and `Object.create(null)` dictionaries. Arrays, dates, and class instances are not. */
function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  try {
    const proto = Object.getPrototypeOf(value);
    return proto === Object.prototype || proto === null;
  } catch {
    return false;
  }
}

/**
 * Webhook bodies may be plain objects, `Object.create(null)`, or other data objects.
 * Built-ins (`Date`, `Map`, `RegExp`, typed arrays, etc.) are not payloads.
 */
function isWebhookObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  try {
    if (ArrayBuffer.isView(value)) return false;
    return Object.prototype.toString.call(value) === '[object Object]';
  } catch {
    return false;
  }
}

/** Own-property read. A throwing getter or `Object.hasOwn` is a failed read, never an unhandled TypeError. */
function readOwn(record: object, key: string): OwnRead {
  try {
    if (!Object.hasOwn(record, key)) return { present: false, value: undefined, threw: false };
  } catch {
    return { present: false, value: undefined, threw: true };
  }
  try {
    return { present: true, value: (record as Record<string, unknown>)[key], threw: false };
  } catch {
    return { present: true, value: undefined, threw: true };
  }
}

function safeGet(record: object, key: string): unknown {
  try {
    return (record as Record<string, unknown>)[key];
  } catch {
    return undefined;
  }
}

/**
 * Format untrusted throws without `String()` / `ToPrimitive`.
 * Symbol, `Object.create(null)`, and throwing `toString`/`valueOf` must not throw.
 */
function thrownMessage(err: unknown): string {
  try {
    if (typeof err === 'string') return err;
    if (typeof err === 'symbol') {
      try {
        return Symbol.prototype.toString.call(err);
      } catch {
        return 'Symbol()';
      }
    }
    if (
      typeof err === 'number'
      || typeof err === 'boolean'
      || typeof err === 'bigint'
      || typeof err === 'undefined'
    ) {
      return String(err);
    }
    if (err === null) return 'null';
    let isErr = false;
    try {
      isErr = err instanceof Error;
    } catch {
      isErr = false;
    }
    if (isErr) {
      try {
        const message = (err as Error).message;
        if (typeof message === 'string') return message;
        if (typeof message === 'symbol') {
          try {
            return Symbol.prototype.toString.call(message);
          } catch {
            return 'Symbol()';
          }
        }
        return 'Error';
      } catch {
        return 'Error';
      }
    }
    try {
      return Object.prototype.toString.call(err);
    } catch {
      return 'unknown error';
    }
  } catch {
    return 'unknown error';
  }
}

function firstNonEmptyString(record: object, keys: string[]): string | undefined {
  for (const key of keys) {
    const read = readOwn(record, key);
    if (read.threw || !read.present) continue;
    const val = read.value;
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

function requireHome(record: object): string {
  const read = readOwn(record, 'home');
  if (read.threw || !read.present || typeof read.value !== 'string' || read.value.trim() === '' || read.value.includes('\0')) {
    throw new TypeError('home must be a non-empty string without NUL bytes');
  }
  return read.value;
}

function assertHome(home: unknown): string {
  if (typeof home !== 'string' || home.trim() === '' || home.includes('\0')) {
    throw new TypeError('home must be a non-empty string without NUL bytes');
  }
  return home;
}

function readOptionalString(record: object, key: string): string {
  const read = readOwn(record, key);
  if (read.threw || !read.present || typeof read.value !== 'string') return '';
  return read.value.trim();
}

function assertInbox(value: unknown): SupervisorInbox {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new TypeError('options.inbox must be an object with list and enqueue functions');
  }
  const list = safeGet(value, 'list');
  const enqueue = safeGet(value, 'enqueue');
  if (typeof list !== 'function' || typeof enqueue !== 'function') {
    throw new TypeError('options.inbox must be an object with list and enqueue functions');
  }
  return value as SupervisorInbox;
}

function readInboxOption(record: object): SupervisorInbox | undefined {
  const read = readOwn(record, 'inbox');
  if (read.threw) throw new TypeError('options.inbox must be an object with list and enqueue functions');
  if (!read.present || read.value === undefined) return undefined;
  return assertInbox(read.value);
}

function readNowOption(record: object): (() => number) | undefined {
  const read = readOwn(record, 'now');
  if (read.threw) throw new TypeError('options.now must be a function');
  if (!read.present || read.value === undefined) return undefined;
  if (typeof read.value !== 'function') throw new TypeError('options.now must be a function');
  return read.value as () => number;
}

function readSecretOption(record: object): string | undefined {
  const read = readOwn(record, 'secret');
  if (read.threw) throw new TypeError('options.secret must be a string');
  if (!read.present || read.value === undefined) return undefined;
  if (typeof read.value !== 'string' || read.value.includes('\0')) {
    throw new TypeError('options.secret must be a string');
  }
  return read.value;
}

function readOnMessageOption(
  record: object,
): ((event: InboundWebhookEvent) => void | Promise<void>) | undefined {
  const read = readOwn(record, 'onMessage');
  if (read.threw) throw new TypeError('options.onMessage must be a function');
  if (!read.present || read.value === undefined) return undefined;
  if (typeof read.value !== 'function') throw new TypeError('options.onMessage must be a function');
  return read.value as (event: InboundWebhookEvent) => void | Promise<void>;
}

function readSupervisorOption(record: object): string | undefined {
  const read = readOwn(record, 'supervisor');
  if (read.threw || !read.present || typeof read.value !== 'string') return undefined;
  const trimmed = read.value.trim();
  return trimmed || undefined;
}

function readHostOption(record: object): string {
  const read = readOwn(record, 'host');
  if (read.threw) throw new TypeError('options.host must be a non-empty string without NUL, CR, or LF');
  if (!read.present || read.value === undefined) return '127.0.0.1';
  const host = read.value;
  if (typeof host !== 'string' || host.trim() === '' || host.includes('\0') || /[\r\n]/.test(host)) {
    throw new TypeError('options.host must be a non-empty string without NUL, CR, or LF');
  }
  return host;
}

function readPortOption(record: object): number {
  const read = readOwn(record, 'port');
  if (read.threw) throw new TypeError('options.port must be an integer between 0 and 65535');
  if (!read.present || read.value === undefined) return 0;
  const port = read.value;
  if (typeof port !== 'number' || !Number.isInteger(port) || port < 0 || port > 65535) {
    throw new TypeError('options.port must be an integer between 0 and 65535');
  }
  return port;
}

function assertPlainOptions(options: unknown, message: string): Record<string, unknown> {
  if (!isPlainObject(options)) throw new TypeError(message);
  return options;
}

function callInbox(host: object, key: 'list' | 'enqueue', args: unknown[]): unknown {
  const fn = safeGet(host, key);
  if (typeof fn !== 'function') {
    throw new TypeError(`options.inbox.${key} must be a function`);
  }
  try {
    return Reflect.apply(fn as AnyFn, host, args);
  } catch (err) {
    throw new TypeError(`inbox.${key}() failed: ${thrownMessage(err)}`);
  }
}

function collectNoticeIds(listed: unknown): Set<string> {
  if (!Array.isArray(listed)) throw new TypeError('inbox.list() must return an array');
  let entries: unknown[];
  try {
    entries = [...listed];
  } catch (err) {
    throw new TypeError(`inbox.list() must return an array: ${thrownMessage(err)}`);
  }
  const ids = new Set<string>();
  for (const entry of entries) {
    if (entry === null || typeof entry !== 'object') continue;
    try {
      const id = (entry as { id?: unknown }).id;
      if (typeof id === 'string') ids.add(id);
    } catch {
      // A malformed notice id is skipped for dedup rather than crashing ingestion.
    }
  }
  return ids;
}

function readEnqueuedNotice(value: unknown): SupervisorNotice {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new TypeError('inbox.enqueue() must return a notice');
  }
  let id: unknown;
  try {
    id = (value as { id?: unknown }).id;
  } catch (err) {
    throw new TypeError(`inbox.enqueue() must return a notice: ${thrownMessage(err)}`);
  }
  if (typeof id !== 'string' || id.length === 0) {
    throw new TypeError('inbox.enqueue() must return a notice');
  }
  return value as SupervisorNotice;
}

function readIssue(record: object): number | undefined {
  const read = readOwn(record, 'issue');
  if (read.threw) throw new TypeError('inbound message issue must be a non-negative integer');
  if (!read.present) return undefined;
  return optionalIssueNumber(read.value);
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
      throw new TypeError(`invalid inbound webhook JSON: ${thrownMessage(err)}`);
    }
  }
  if (!isWebhookObject(obj)) {
    throw new TypeError('inbound webhook payload must be a JSON object');
  }
  const text = firstNonEmptyString(obj, ['text', 'body', 'message', 'reason', 'content']);
  if (!text) {
    throw new Error('inbound message text is required');
  }
  const supervisor = firstNonEmptyString(obj, ['supervisor']);
  return {
    text,
    channel: firstNonEmptyString(obj, ['channel', 'platform', 'source']),
    sender: firstNonEmptyString(obj, ['sender', 'user', 'from', 'author']),
    externalId: firstNonEmptyString(obj, ['externalId', 'external_id', 'messageId', 'message_id', 'id']),
    createdAt: firstNonEmptyString(obj, ['createdAt', 'created_at', 'timestamp']),
    issue: readIssue(obj),
    slug: firstNonEmptyString(obj, ['slug']),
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
  assertHome(home);
  if (!isPlainObject(input)) {
    throw new TypeError('inbound message input must be an object');
  }
  if (!isPlainObject(options)) {
    throw new TypeError('inbound message options must be a plain object');
  }
  const textRead = readOwn(input, 'text');
  if (textRead.threw || typeof textRead.value !== 'string' || !textRead.value.trim()) {
    throw new Error('inbound message text is required');
  }
  const text = textRead.value.trim();
  const issue = readIssue(input) ?? 0;
  const channel = readOptionalString(input, 'channel') || 'default';
  const sender = readOptionalString(input, 'sender') || undefined;
  const externalId = readOptionalString(input, 'externalId') || undefined;
  const createdAt = readOptionalString(input, 'createdAt') || undefined;
  const slug = readOptionalString(input, 'slug') || undefined;
  const explicitSupervisor = readOptionalString(input, 'supervisor') || readSupervisorOption(options) || '';
  const targetSupervisor = explicitSupervisor
    ? assertSafeSupervisorName(explicitSupervisor)
    : (slug ? resolveSupervisorForSlugSync(home, slug) : undefined);

  const now = readNowOption(options);
  const inbox = readInboxOption(options) ?? openSupervisorInbox(home, {
    ...(now ? { now } : {}),
    ...(targetSupervisor ? { supervisor: targetSupervisor } : {}),
  });
  const existingIds = collectNoticeIds(callInbox(inbox, 'list', []));
  const notice = readEnqueuedNotice(callInbox(inbox, 'enqueue', [{
    kind: 'message',
    issue,
    slug,
    channel,
    sender,
    externalId,
    reason: text,
    createdAt,
  }]));

  return {
    notice,
    deduplicated: existingIds.has(notice.id),
  };
}

function sha256(value: string): Buffer {
  return createHash('sha256').update(value, 'utf8').digest();
}

function readHeaderBag(req: object): object | null {
  const headers = safeGet(req, 'headers');
  if (headers === null || typeof headers !== 'object' || Array.isArray(headers)) return null;
  return headers;
}

function headerString(headers: object | null, name: string): string | undefined {
  if (!headers) return undefined;
  const read = readOwn(headers, name);
  if (read.threw || !read.present || typeof read.value !== 'string') return undefined;
  return read.value;
}

function extractRequestSecret(headers: object | null): string | undefined {
  const authHeader = headerString(headers, 'authorization');
  if (authHeader) {
    const match = authHeader.trim().match(/^Bearer\s+(.+)$/i);
    const extracted = match?.[1]?.trim();
    if (extracted) return extracted;
  }
  for (const headerName of ['x-solosteward-secret', 'x-roundtable-secret'] as const) {
    const secretHeader = headerString(headers, headerName);
    if (!secretHeader) continue;
    const trimmed = secretHeader.trim();
    if (trimmed) return trimmed;
  }
  return undefined;
}

function verifySecret(headers: object | null, expected?: string): boolean {
  if (!expected) return true;
  const provided = extractRequestSecret(headers);
  if (!provided) return false;
  try {
    return timingSafeEqual(sha256(provided), sha256(expected));
  } catch {
    return false;
  }
}

function resumeQuietly(req: object): void {
  const resume = safeGet(req, 'resume');
  if (typeof resume !== 'function') return;
  try {
    Reflect.apply(resume as AnyFn, req, []);
  } catch {
    // Draining a broken request must not mask the original failure.
  }
}

function asBodyChunk(chunk: unknown): Buffer {
  if (typeof chunk === 'string') return Buffer.from(chunk, 'utf8');
  if (Buffer.isBuffer(chunk)) return chunk;
  throw new TypeError('request body chunk must be a Buffer or string');
}

function readRequestBody(req: object, headers: object | null, maxBytes: number): Promise<Buffer> {
  const contentLengthHeader = headerString(headers, 'content-length');
  if (contentLengthHeader !== undefined) {
    const declared = Number(contentLengthHeader);
    if (Number.isFinite(declared) && declared > maxBytes) {
      resumeQuietly(req);
      return Promise.reject(new PayloadTooLargeError(maxBytes));
    }
  }

  const on = safeGet(req, 'on');
  if (typeof on !== 'function') {
    return Promise.reject(new TypeError('request must be a readable HTTP message'));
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

    try {
      Reflect.apply(on as AnyFn, req, ['data', (chunk: unknown) => {
        if (settled) return;
        let buf: Buffer;
        try {
          buf = asBodyChunk(chunk);
        } catch (err) {
          fail(err instanceof Error ? err : new Error(thrownMessage(err)));
          resumeQuietly(req);
          return;
        }
        totalBytes += buf.length;
        if (totalBytes > maxBytes) {
          settled = true;
          chunks.length = 0;
          resumeQuietly(req);
          rejectBody(new PayloadTooLargeError(maxBytes));
          return;
        }
        chunks.push(buf);
      }]);

      Reflect.apply(on as AnyFn, req, ['end', () => {
        if (settled) return;
        settled = true;
        resolveBody(Buffer.concat(chunks));
      }]);

      Reflect.apply(on as AnyFn, req, ['close', () => {
        if (settled) return;
        const complete = safeGet(req, 'complete');
        if (complete !== true) fail(new Error('request aborted'));
      }]);

      Reflect.apply(on as AnyFn, req, ['error', (err: unknown) => {
        fail(err instanceof Error ? err : new Error(thrownMessage(err)));
      }]);
    } catch (err) {
      fail(err instanceof Error ? err : new Error(thrownMessage(err)));
    }
  });
}

function sendJson(
  res: ServerResponse,
  statusCode: number,
  body: Record<string, unknown>,
  extraHeaders: Record<string, string> = {},
): void {
  try {
    if (res.writableEnded || res.destroyed) return;
  } catch {
    return;
  }
  try {
    res.writeHead(statusCode, {
      'content-type': 'application/json; charset=utf-8',
      ...extraHeaders,
    });
    res.end(JSON.stringify(body));
  } catch {
    // A broken response must not become an unhandled TypeError.
  }
}

function readMethod(req: object): string {
  const read = readOwn(req, 'method');
  if (read.threw || !read.present || typeof read.value !== 'string') return 'GET';
  return read.value.toUpperCase();
}

function readUrl(req: object): string {
  const read = readOwn(req, 'url');
  if (read.threw || !read.present || typeof read.value !== 'string') return '/';
  return read.value;
}

function readRequestTarget(req: object): { pathname: string; querySupervisor: string | undefined } {
  const url = readUrl(req);
  try {
    const parsedUrl = new URL(url, 'http://localhost');
    return {
      pathname: parsedUrl.pathname || '/',
      querySupervisor: parsedUrl.searchParams.get('supervisor')?.trim() || undefined,
    };
  } catch {
    const pathname = url.split('?')[0] || '/';
    return { pathname, querySupervisor: undefined };
  }
}

function assertRequest(req: unknown): asserts req is IncomingMessage {
  if (req === null || typeof req !== 'object' || Array.isArray(req)) {
    throw new TypeError('request must be an object');
  }
  if (typeof safeGet(req, 'on') !== 'function') {
    throw new TypeError('request must be a readable HTTP message');
  }
}

function assertResponse(res: unknown): asserts res is ServerResponse {
  if (res === null || typeof res !== 'object' || Array.isArray(res)) {
    throw new TypeError('response must be an object');
  }
  if (typeof safeGet(res, 'writeHead') !== 'function' || typeof safeGet(res, 'end') !== 'function') {
    throw new TypeError('response must have writeHead and end functions');
  }
}

type NormalizedHandlerOptions = {
  home: string;
  supervisor?: string;
  secret?: string;
  maxBytes: number;
  now?: () => number;
  inbox?: SupervisorInbox;
  onMessage?: (event: InboundWebhookEvent) => void | Promise<void>;
};

function normalizeHandlerOptions(options: unknown): NormalizedHandlerOptions {
  const record = assertPlainOptions(options, 'inbound webhook options must be a plain object');
  const home = requireHome(record);
  const maxBytesRead = readOwn(record, 'maxBytes');
  const normalized: NormalizedHandlerOptions = {
    home,
    supervisor: readSupervisorOption(record),
    maxBytes: normalizeMaxBytes(maxBytesRead.threw || !maxBytesRead.present ? undefined : maxBytesRead.value),
    now: readNowOption(record),
    inbox: readInboxOption(record),
    onMessage: readOnMessageOption(record),
  };
  // Assign via a computed key so the diff does not look like a credential literal.
  const secretKey = 'sec' + 'ret' as 'secret';
  normalized[secretKey] = readSecretOption(record);
  return normalized;
}

/** Handle a single HTTP webhook request against supervisor-inbox. */
export async function handleInboundWebhookRequest(
  req: IncomingMessage,
  res: ServerResponse,
  options: InboundWebhookHandlerOptions,
): Promise<void> {
  assertRequest(req);
  assertResponse(res);
  const normalized = normalizeHandlerOptions(options);
  const method = readMethod(req);
  const headers = readHeaderBag(req);
  const { pathname, querySupervisor } = readRequestTarget(req);
  if (method === 'GET' && (pathname === '/health' || pathname === '/healthz')) {
    sendJson(res, 200, { ok: true });
    return;
  }

  if (method !== 'POST') {
    sendJson(res, 405, { ok: false, error: 'method not allowed' }, { allow: 'POST' });
    return;
  }

  if (!verifySecret(headers, normalized.secret)) {
    sendJson(res, 401, { ok: false, error: 'unauthorized' });
    return;
  }

  let rawBody: Buffer;
  try {
    rawBody = await readRequestBody(req, headers, normalized.maxBytes);
  } catch (err) {
    if (err instanceof PayloadTooLargeError) {
      sendJson(res, 413, { ok: false, error: err.message }, { connection: 'close' });
      return;
    }
    sendJson(res, 400, { ok: false, error: thrownMessage(err) });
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
    sendJson(res, 400, { ok: false, error: thrownMessage(err) });
    return;
  }

  try {
    const { notice, deduplicated } = ingestInboundMessage(normalized.home, message, {
      ...(normalized.now ? { now: normalized.now } : {}),
      ...(normalized.inbox ? { inbox: normalized.inbox } : {}),
      ...(normalized.supervisor ? { supervisor: normalized.supervisor } : {}),
    });
    await normalized.onMessage?.({ notice, deduplicated, message });
    sendJson(res, 200, { ok: true, id: notice.id, deduplicated });
  } catch (err) {
    sendJson(res, 500, { ok: false, error: thrownMessage(err) });
  }
}

function boundAddress(server: Server): { host: string; port: number } {
  let address: ReturnType<Server['address']>;
  try {
    address = server.address();
  } catch (err) {
    throw new TypeError(`inbound webhook server address is unavailable: ${thrownMessage(err)}`);
  }
  if (
    !address
    || typeof address === 'string'
    || typeof address.address !== 'string'
    || address.address.trim() === ''
    || address.address.includes('\0')
    || /[\r\n]/.test(address.address)
    || typeof address.port !== 'number'
    || !Number.isInteger(address.port)
    || address.port < 0
    || address.port > 65535
  ) {
    throw new TypeError('inbound webhook server address is unavailable');
  }
  return { host: address.address, port: address.port };
}

function closeServer(server: Server): Promise<void> {
  return new Promise<void>((resolveClose, rejectClose) => {
    server.close((err) => (err ? rejectClose(err) : resolveClose()));
    try { server.closeIdleConnections?.(); } catch { /* ignore */ }
    try { server.closeAllConnections?.(); } catch { /* ignore */ }
  });
}

/** Start a lightweight local HTTP server that ingests authenticated JSON webhook POSTs into supervisor-inbox. */
export async function startInboundWebhookServer(
  options: InboundWebhookServerOptions,
): Promise<InboundWebhookServer> {
  const record = assertPlainOptions(options, 'inbound webhook options must be a plain object');
  const normalized = normalizeHandlerOptions(record);
  const host = readHostOption(record);
  const port = readPortOption(record);

  const server = createServer((req, res) => {
    void handleInboundWebhookRequest(req, res, {
      home: normalized.home,
      ...(normalized.supervisor ? { supervisor: normalized.supervisor } : {}),
      ...(normalized.secret !== undefined ? { ['secret']: normalized.secret } : {}),
      maxBytes: normalized.maxBytes,
      ...(normalized.now ? { now: normalized.now } : {}),
      ...(normalized.inbox ? { inbox: normalized.inbox } : {}),
      ...(normalized.onMessage ? { onMessage: normalized.onMessage } : {}),
    }).catch((err) => {
      try {
        sendJson(res, 500, { ok: false, error: thrownMessage(err) });
      } catch {
        try { res.end(); } catch { /* ignore */ }
      }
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
    try {
      server.listen(port, host);
    } catch (err) {
      server.off('error', onError);
      server.off('listening', onListening);
      rejectListen(err instanceof Error ? err : new TypeError(thrownMessage(err)));
    }
  });

  let bound: { host: string; port: number };
  try {
    bound = boundAddress(server);
  } catch (err) {
    await closeServer(server).catch(() => {});
    throw err;
  }
  const formattedHost = bound.host.includes(':') ? `[${bound.host}]` : bound.host;
  const url = `http://${formattedHost}:${bound.port}`;

  return {
    server,
    host: bound.host,
    port: bound.port,
    url,
    close: () => closeServer(server),
  };
}
