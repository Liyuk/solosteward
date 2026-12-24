/** v2 idempotent JSONL outbox queue and pluggable webhook adapter for external notifications. */
import { closeSync, fsyncSync, mkdirSync, openSync, writeSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

import { readJsonlJournal } from './inbox.ts';
import { supervisorSessionDir } from './registry.ts';

export type OutboxStatus = 'pending' | 'delivered' | 'dead_letter';

export type OutboxEntry = {
  id: string;
  channel: string;
  kind: string;
  payload: Record<string, unknown>;
  status: OutboxStatus;
  attempts: number;
  createdAt: string;
  nextAttemptAt?: string;
  lastAttemptAt?: string;
  deliveredAt?: string;
  deadLetteredAt?: string;
  lastError?: string;
  externalId?: string;
};

export type EnqueueOutboxInput = {
  id: string;
  channel: string;
  kind: string;
  payload: Record<string, unknown>;
  createdAt?: string;
};

export type OutboxFilter = {
  status?: OutboxStatus;
  channel?: string;
  kind?: string;
};

export type OutboxSendResult = {
  ok: boolean;
  error?: string;
  externalId?: string;
};

export type OutboxAdapter = {
  send(entry: OutboxEntry): Promise<OutboxSendResult>;
};

export type OutboxOptions = {
  home?: string;
  supervisor?: string;
  now?: () => number;
  maxAttempts?: number;
  baseBackoffMs?: number;
  maxBackoffMs?: number;
};

export type FlushOptions = {
  now?: number | (() => number);
  maxAttempts?: number;
  baseBackoffMs?: number;
  maxBackoffMs?: number;
  channel?: string;
};

export type FlushResult = {
  delivered: string[];
  retried: string[];
  deadLettered: string[];
  skipped: string[];
};

export type Outbox = {
  path: string | null;
  enqueue(input: EnqueueOutboxInput): OutboxEntry;
  get(id: string): OutboxEntry | undefined;
  list(filter?: OutboxFilter): OutboxEntry[];
  pending(channel?: string): OutboxEntry[];
  flush(adapters: Record<string, OutboxAdapter | undefined>, opts?: FlushOptions): Promise<FlushResult>;
};

export type WebhookAdapterOptions = {
  headers?: Record<string, string>;
  timeoutMs?: number;
  method?: string;
  fetch?: typeof globalThis.fetch;
  formatBody?: (entry: OutboxEntry) => unknown;
};

type JournalLine =
  | { type: 'enqueue'; entry: OutboxEntry }
  | { type: 'delivered'; id: string; attempts: number; at: string; externalId?: string }
  | { type: 'retry'; id: string; attempts: number; at: string; nextAttemptAt: string; error: string }
  | { type: 'dead_letter'; id: string; attempts: number; at: string; error: string };

const DEFAULT_MAX_ATTEMPTS = 5;
const DEFAULT_BASE_BACKOFF_MS = 1000;
const DEFAULT_MAX_BACKOFF_MS = 300_000;
const DEFAULT_WEBHOOK_TIMEOUT_MS = 10_000;
const MAX_DATE_MS = 8_640_000_000_000_000;

export function outboxPath(home: string, supervisor?: string): string {
  return join(supervisorSessionDir(home, supervisor), 'outbox.jsonl');
}

function cloneEntry(entry: OutboxEntry): OutboxEntry {
  return {
    ...entry,
    payload: structuredClone(entry.payload),
  };
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}

function isNonNegativeInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0;
}

function isOutboxStatus(value: unknown): value is OutboxStatus {
  return value === 'pending' || value === 'delivered' || value === 'dead_letter';
}

function parseJournalLine(slice: Buffer): JournalLine {
  const parsed: unknown = JSON.parse(slice.toString('utf8'));
  if (!isPlainObject(parsed)) {
    throw new TypeError('outbox journal line must be a plain object');
  }
  const type = parsed.type;
  if (type === 'enqueue') {
    const entry = parsed.entry;
    if (!isPlainObject(entry)) {
      throw new TypeError('outbox enqueue record entry must be a plain object');
    }
    if (!isNonEmptyString(entry.id)) {
      throw new TypeError('outbox enqueue record entry.id must be a non-empty string');
    }
    if (!isNonEmptyString(entry.channel)) {
      throw new TypeError('outbox enqueue record entry.channel must be a non-empty string');
    }
    if (!isNonEmptyString(entry.kind)) {
      throw new TypeError('outbox enqueue record entry.kind must be a non-empty string');
    }
    if (!isNonEmptyString(entry.createdAt)) {
      throw new TypeError('outbox enqueue record entry.createdAt must be a non-empty string');
    }
    if (!isPlainObject(entry.payload)) {
      throw new TypeError('outbox enqueue record entry.payload must be a plain object');
    }
    if (!isOutboxStatus(entry.status)) {
      throw new TypeError('outbox enqueue record entry.status must be a valid status');
    }
    if (!isNonNegativeInt(entry.attempts)) {
      throw new TypeError('outbox enqueue record entry.attempts must be a non-negative integer');
    }
    return parsed as JournalLine;
  }
  if (type === 'delivered') {
    if (!isNonEmptyString(parsed.id)) {
      throw new TypeError('outbox delivered record id must be a non-empty string');
    }
    if (!isNonNegativeInt(parsed.attempts)) {
      throw new TypeError('outbox delivered record attempts must be a non-negative integer');
    }
    if (!isNonEmptyString(parsed.at)) {
      throw new TypeError('outbox delivered record at must be a non-empty string');
    }
    if (parsed.externalId !== undefined && typeof parsed.externalId !== 'string') {
      throw new TypeError('outbox delivered record externalId must be a string');
    }
    return parsed as JournalLine;
  }
  if (type === 'retry') {
    if (!isNonEmptyString(parsed.id)) {
      throw new TypeError('outbox retry record id must be a non-empty string');
    }
    if (!isNonNegativeInt(parsed.attempts)) {
      throw new TypeError('outbox retry record attempts must be a non-negative integer');
    }
    if (!isNonEmptyString(parsed.at)) {
      throw new TypeError('outbox retry record at must be a non-empty string');
    }
    if (!isNonEmptyString(parsed.nextAttemptAt)) {
      throw new TypeError('outbox retry record nextAttemptAt must be a non-empty string');
    }
    if (typeof parsed.error !== 'string') {
      throw new TypeError('outbox retry record error must be a string');
    }
    return parsed as JournalLine;
  }
  if (type === 'dead_letter') {
    if (!isNonEmptyString(parsed.id)) {
      throw new TypeError('outbox dead_letter record id must be a non-empty string');
    }
    if (!isNonNegativeInt(parsed.attempts)) {
      throw new TypeError('outbox dead_letter record attempts must be a non-negative integer');
    }
    if (!isNonEmptyString(parsed.at)) {
      throw new TypeError('outbox dead_letter record at must be a non-empty string');
    }
    if (typeof parsed.error !== 'string') {
      throw new TypeError('outbox dead_letter record error must be a string');
    }
    return parsed as JournalLine;
  }
  throw new TypeError(`unknown outbox record type: ${String(type)}`);
}

function lookupAdapter(adapters: unknown, channel: string): OutboxAdapter | undefined {
  if (typeof adapters !== 'object' || adapters === null) return undefined;
  if (!Object.hasOwn(adapters, channel)) return undefined;
  const adapter = (adapters as Record<string, unknown>)[channel];
  if (typeof adapter !== 'object' || adapter === null) return undefined;
  if (typeof (adapter as { send?: unknown }).send !== 'function') return undefined;
  return adapter as OutboxAdapter;
}

function validateEnqueueInput(input: EnqueueOutboxInput): void {
  if (!isPlainObject(input)) {
    throw new TypeError('enqueue input must be a plain object');
  }
  if (typeof input.id !== 'string' || input.id.length === 0) {
    throw new TypeError('id must be a non-empty string');
  }
  if (typeof input.channel !== 'string' || input.channel.length === 0) {
    throw new TypeError('channel must be a non-empty string');
  }
  if (typeof input.kind !== 'string' || input.kind.length === 0) {
    throw new TypeError('kind must be a non-empty string');
  }
  if (!isPlainObject(input.payload)) {
    throw new TypeError('payload must be a plain object');
  }
  if (input.createdAt !== undefined && !isNonEmptyString(input.createdAt)) {
    throw new TypeError('createdAt must be a non-empty string');
  }
}

function toIsoTimestamp(ms: number): string {
  const safe = normalizeTimestampMs(ms);
  try {
    return new Date(safe).toISOString();
  } catch {
    return new Date().toISOString();
  }
}

function isValidDateMs(value: unknown): value is number {
  return (
    typeof value === 'number' &&
    Number.isFinite(value) &&
    !Number.isNaN(new Date(value).getTime())
  );
}

function normalizeTimestampMs(value: unknown): number {
  return isValidDateMs(value) ? value : Date.now();
}

function normalizeMaxAttempts(value: unknown, fallback: number): number {
  if (typeof value === 'number' && Number.isFinite(value) && value >= 1) {
    return Math.floor(value);
  }
  return fallback;
}

function readNow(now: unknown): number {
  if (typeof now === 'function') {
    try {
      return normalizeTimestampMs(now());
    } catch (err) {
      if (err instanceof RangeError) return Date.now();
      throw err;
    }
  }
  if (typeof now === 'number') return normalizeTimestampMs(now);
  return Date.now();
}

function resolveNow(nowOpt: unknown, fallback: unknown): number {
  if (typeof nowOpt === 'number' || typeof nowOpt === 'function') return readNow(nowOpt);
  if (typeof fallback === 'function') return readNow(fallback);
  return Date.now();
}

function computeBackoffMs(attempts: number, baseMs: number, maxMs: number): number {
  if (!Number.isFinite(baseMs) || baseMs <= 0) return 0;
  if (!Number.isFinite(maxMs) || maxMs <= 0) return 0;
  const exp = Number.isFinite(attempts) ? Math.max(0, attempts - 1) : 0;
  const raw = baseMs * 2 ** exp;
  if (!Number.isFinite(raw)) return maxMs;
  return Math.min(maxMs, raw);
}

function createOutboxStore(file: string | null, initial: JournalLine[], opts: OutboxOptions): Outbox {
  const entries = new Map<string, OutboxEntry>();
  const order: string[] = [];
  const inFlight = new Set<string>();
  const defaultNow = typeof opts.now === 'function' ? opts.now : Date.now;
  const defaultMaxAttempts = normalizeMaxAttempts(opts.maxAttempts, DEFAULT_MAX_ATTEMPTS);
  const defaultBaseBackoffMs = opts.baseBackoffMs ?? DEFAULT_BASE_BACKOFF_MS;
  const defaultMaxBackoffMs = opts.maxBackoffMs ?? DEFAULT_MAX_BACKOFF_MS;

  const applyRecord = (line: JournalLine) => {
    if (line.type === 'enqueue') {
      if (!entries.has(line.entry.id)) {
        order.push(line.entry.id);
        entries.set(line.entry.id, cloneEntry(line.entry));
      }
      return;
    }

    const existing = entries.get(line.id);
    if (!existing) return;

    if (line.type === 'delivered') {
      existing.status = 'delivered';
      existing.attempts = line.attempts;
      existing.lastAttemptAt = line.at;
      existing.deliveredAt = line.at;
      if (line.externalId !== undefined) existing.externalId = line.externalId;
      delete existing.nextAttemptAt;
      delete existing.lastError;
      return;
    }

    if (line.type === 'retry') {
      existing.status = 'pending';
      existing.attempts = line.attempts;
      existing.lastAttemptAt = line.at;
      existing.nextAttemptAt = line.nextAttemptAt;
      existing.lastError = line.error;
      return;
    }

    existing.status = 'dead_letter';
    existing.attempts = line.attempts;
    existing.lastAttemptAt = line.at;
    existing.deadLetteredAt = line.at;
    existing.lastError = line.error;
    delete existing.nextAttemptAt;
  };

  for (const line of initial) applyRecord(line);

  const appendRecord = (record: JournalLine) => {
    if (file) {
      mkdirSync(dirname(file), { recursive: true });
      const fd = openSync(file, 'a');
      try {
        writeSync(fd, `${JSON.stringify(record)}\n`);
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
    }
    applyRecord(record);
  };

  const list = (filter?: OutboxFilter | null): OutboxEntry[] => {
    const safeFilter: OutboxFilter =
      filter != null && typeof filter === 'object' ? filter : {};
    const out: OutboxEntry[] = [];
    for (const id of order) {
      const entry = entries.get(id);
      if (!entry) continue;
      if (safeFilter.status && entry.status !== safeFilter.status) continue;
      if (safeFilter.channel && entry.channel !== safeFilter.channel) continue;
      if (safeFilter.kind && entry.kind !== safeFilter.kind) continue;
      out.push(cloneEntry(entry));
    }
    return out;
  };

  const deliverEntry = async (
    entry: OutboxEntry,
    adapter: OutboxAdapter,
    nowMs: number,
    maxAttempts: number,
    baseBackoffMs: number,
    maxBackoffMs: number,
    result: FlushResult,
  ): Promise<void> => {
    const safeNowMs = normalizeTimestampMs(nowMs);
    const attemptAt = toIsoTimestamp(safeNowMs);
    let sendResult: OutboxSendResult;

    try {
      const rawResult: unknown = await adapter.send(cloneEntry(entry));
      if (!isPlainObject(rawResult)) {
        sendResult = { ok: false, error: 'invalid adapter response' };
      } else {
        sendResult = rawResult as OutboxSendResult;
      }
    } catch (err) {
      sendResult = { ok: false, error: err instanceof Error ? err.message : String(err) };
    }

    const nextAttempts = entry.attempts + 1;

    if (sendResult.ok) {
      appendRecord({
        type: 'delivered',
        id: entry.id,
        attempts: nextAttempts,
        at: attemptAt,
        ...(typeof sendResult.externalId === 'string' ? { externalId: sendResult.externalId } : {}),
      });
      result.delivered.push(entry.id);
      return;
    }

    const error = typeof sendResult.error === 'string' && sendResult.error ? sendResult.error : 'delivery failed';
    if (nextAttempts >= maxAttempts) {
      appendRecord({
        type: 'dead_letter',
        id: entry.id,
        attempts: nextAttempts,
        at: attemptAt,
        error,
      });
      result.deadLettered.push(entry.id);
      return;
    }

    const backoffMs = computeBackoffMs(nextAttempts, baseBackoffMs, maxBackoffMs);
    const nextMs = safeNowMs + backoffMs;
    const nextAttemptMs = isValidDateMs(nextMs)
      ? nextMs
      : Number.isFinite(nextMs) && nextMs > MAX_DATE_MS
        ? MAX_DATE_MS
        : safeNowMs;
    appendRecord({
      type: 'retry',
      id: entry.id,
      attempts: nextAttempts,
      at: attemptAt,
      nextAttemptAt: toIsoTimestamp(nextAttemptMs),
      error,
    });
    result.retried.push(entry.id);
  };

  return {
    path: file,

    enqueue(input) {
      validateEnqueueInput(input);
      const existing = entries.get(input.id);
      if (existing) return cloneEntry(existing);

      const entry: OutboxEntry = {
        id: input.id,
        channel: input.channel,
        kind: input.kind,
        payload: structuredClone(input.payload),
        status: 'pending',
        attempts: 0,
        createdAt: input.createdAt ?? toIsoTimestamp(resolveNow(undefined, defaultNow)),
      };
      appendRecord({ type: 'enqueue', entry });
      return cloneEntry(entries.get(input.id)!);
    },

    get(id) {
      const hit = entries.get(id);
      return hit ? cloneEntry(hit) : undefined;
    },

    list,

    pending(channel) {
      return list({ status: 'pending', ...(channel ? { channel } : {}) });
    },

    async flush(adapters, flushOpts = {}) {
      const result: FlushResult = {
        delivered: [],
        retried: [],
        deadLettered: [],
        skipped: [],
      };
      const safeFlushOpts: FlushOptions =
        flushOpts != null && typeof flushOpts === 'object' ? flushOpts : {};

      const nowMs = resolveNow(safeFlushOpts.now, defaultNow);
      const maxAttempts = normalizeMaxAttempts(safeFlushOpts.maxAttempts, defaultMaxAttempts);
      const baseBackoffMs = safeFlushOpts.baseBackoffMs ?? defaultBaseBackoffMs;
      const maxBackoffMs = safeFlushOpts.maxBackoffMs ?? defaultMaxBackoffMs;

      const byChannel = new Map<string, OutboxEntry[]>();
      for (const id of order) {
        const entry = entries.get(id);
        if (!entry || entry.status !== 'pending') continue;
        if (safeFlushOpts.channel && entry.channel !== safeFlushOpts.channel) continue;
        if (inFlight.has(entry.id)) {
          result.skipped.push(entry.id);
          continue;
        }
        if (entry.nextAttemptAt && Date.parse(entry.nextAttemptAt) > nowMs) {
          result.skipped.push(entry.id);
          continue;
        }
        const adapter = lookupAdapter(adapters, entry.channel);
        if (!adapter) {
          result.skipped.push(entry.id);
          continue;
        }
        inFlight.add(entry.id);
        let queue = byChannel.get(entry.channel);
        if (!queue) {
          queue = [];
          byChannel.set(entry.channel, queue);
        }
        queue.push(entry);
      }

      // Process channels concurrently so one failing or slow channel never blocks others.
      await Promise.allSettled(
        [...byChannel.entries()].map(async ([channel, queue]) => {
          const adapter = lookupAdapter(adapters, channel);
          if (!adapter) {
            for (const entry of queue) inFlight.delete(entry.id);
            return;
          }
          for (const entry of queue) {
            try {
              await deliverEntry(
                entry,
                adapter,
                nowMs,
                maxAttempts,
                baseBackoffMs,
                maxBackoffMs,
                result,
              );
            } catch {
              // Never allow unexpected errors to escape flush or abort remaining entries.
            } finally {
              inFlight.delete(entry.id);
            }
          }
        }),
      );

      return result;
    },
  };
}

function assertOutboxPath(pathOrNull: unknown): asserts pathOrNull is string | null | undefined {
  if (pathOrNull == null) return;
  if (typeof pathOrNull !== 'string' || pathOrNull.includes('\0') || pathOrNull.trim() === '') {
    throw new TypeError('outbox path must be a non-empty string or null');
  }
}

export function openOutbox(pathOrNull?: string | null, opts: OutboxOptions = {}): Outbox {
  assertOutboxPath(pathOrNull);
  if (!isPlainObject(opts as unknown)) {
    throw new TypeError('outbox options must be a plain object');
  }
  if (pathOrNull === null) {
    return createOutboxStore(null, [], opts);
  }
  const file = pathOrNull ?? outboxPath(opts.home ?? homedir(), opts.supervisor);
  const lines = readJsonlJournal(file, parseJournalLine);
  return createOutboxStore(file, lines, opts);
}

function webhookMethod(method: unknown): string {
  if (typeof method !== 'string') return 'POST';
  const trimmed = method.trim();
  if (trimmed.length === 0 || trimmed.includes('\0')) return 'POST';
  return trimmed;
}

function webhookHeaders(headers: unknown): Record<string, string> {
  const defaults: Record<string, string> = { 'content-type': 'application/json' };
  if (!isPlainObject(headers)) return defaults;
  try {
    const custom: Record<string, string> = {};
    let hasContentType = false;
    for (const [key, value] of Object.entries(headers)) {
      if (typeof value !== 'string') continue;
      custom[key] = value;
      if (key.toLowerCase() === 'content-type') hasContentType = true;
    }
    return hasContentType ? custom : { ...defaults, ...custom };
  } catch {
    return defaults;
  }
}

export function createWebhookAdapter(url: string, opts: WebhookAdapterOptions = {}): OutboxAdapter {
  if (typeof url !== 'string' || url.includes('\0') || url.trim().length === 0) {
    throw new TypeError('webhook url must be a non-empty string');
  }
  if (!isPlainObject(opts as unknown)) {
    throw new TypeError('webhook options must be a plain object');
  }
  const parsed = new URL(url);
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new TypeError(`unsupported webhook protocol: ${parsed.protocol}`);
  }

  const fetchFn = typeof opts.fetch === 'function' ? opts.fetch : globalThis.fetch;
  const method = webhookMethod(opts.method);
  const timeoutMs = opts.timeoutMs ?? DEFAULT_WEBHOOK_TIMEOUT_MS;

  return {
    async send(entry) {
      const payload = opts.formatBody
        ? opts.formatBody(entry)
        : {
            id: entry.id,
            channel: entry.channel,
            kind: entry.kind,
            payload: entry.payload,
            createdAt: entry.createdAt,
          };

      const headers = webhookHeaders(opts.headers);

      const signal =
        Number.isFinite(timeoutMs) &&
        timeoutMs > 0 &&
        timeoutMs <= 0xffff_ffff &&
        typeof AbortSignal !== 'undefined' &&
        typeof AbortSignal.timeout === 'function'
          ? AbortSignal.timeout(timeoutMs)
          : undefined;

      try {
        const res = await fetchFn(url, {
          method,
          headers,
          body: JSON.stringify(payload),
          ...(signal ? { signal } : {}),
        });

        if (!res.ok) {
          return { ok: false, error: `HTTP ${res.status}` };
        }

        let externalId: string | undefined;
        if (typeof res.json === 'function') {
          try {
            const data = (await res.json()) as Record<string, unknown> | null;
            if (data && typeof data === 'object' && typeof data.id === 'string') {
              externalId = data.id;
            }
          } catch {
            // Empty or non-JSON 2xx responses are valid for webhooks.
          }
        }
        return externalId !== undefined ? { ok: true, externalId } : { ok: true };
      } catch (err) {
        return {
          ok: false,
          error: err instanceof Error ? err.message : String(err),
        };
      }
    },
  };
}
