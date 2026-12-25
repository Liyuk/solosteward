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
  const safeHome = assertPathInput(home, 'outbox home');
  const safeSupervisor = supervisor === undefined ? undefined : assertPathInput(supervisor, 'outbox supervisor');
  return join(supervisorSessionDir(safeHome, safeSupervisor), 'outbox.jsonl');
}

function cloneEntry(entry: OutboxEntry): OutboxEntry {
  return {
    ...entry,
    payload: structuredClone(entry.payload),
  };
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  try {
    const proto = Object.getPrototypeOf(value);
    return proto === Object.prototype || proto === null;
  } catch {
    return false;
  }
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}

/** Own-property read. A throwing getter or proxy trap is a missing value, never an unhandled TypeError. */
function readOwn(record: object, key: string): unknown {
  try {
    if (!Object.hasOwn(record, key)) return undefined;
    return (record as Record<string, unknown>)[key];
  } catch {
    return undefined;
  }
}

function hasOwn(record: object, key: string): boolean {
  try {
    return Object.hasOwn(record, key);
  } catch {
    return false;
  }
}

function symbolText(value: symbol): string {
  try {
    return Symbol.prototype.toString.call(value);
  } catch {
    return 'Symbol()';
  }
}

/** Format untrusted values, including Symbol and null-prototype objects, without calling ToPrimitive. */
function describe(value: unknown): string {
  try {
    if (typeof value === 'string') return value;
    if (value === undefined) return 'undefined';
    if (value === null) return 'null';
    if (typeof value === 'symbol') return symbolText(value);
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

/** Error text for catch sites. Symbol, Object.create(null), and throwing toString must not raise TypeError. */
function errorMessage(err: unknown): string {
  try {
    if (typeof err === 'string') return err;
    if (typeof err === 'symbol') return symbolText(err);
    if (err instanceof Error) {
      const message = err.message;
      if (typeof message === 'string') return message;
    }
  } catch {
    return 'unknown error';
  }
  return describe(err);
}

function httpStatusText(status: unknown): string {
  if (typeof status === 'number' && Number.isFinite(status)) return String(status);
  if (typeof status === 'string') return status;
  if (typeof status === 'boolean' || typeof status === 'bigint') {
    try {
      return String(status);
    } catch {
      return 'unknown';
    }
  }
  if (typeof status === 'symbol') return symbolText(status);
  if (status === null) return 'null';
  if (status === undefined) return 'undefined';
  try {
    return Object.prototype.toString.call(status);
  } catch {
    return 'unknown';
  }
}

/** Symbol, non-strings, and NUL throw TypeError before path joins. Blank strings stay for registry checks. */
function assertPathInput(value: unknown, label: string): string {
  if (typeof value !== 'string' || value.includes('\0')) {
    throw new TypeError(`${label} must be a non-empty string`);
  }
  return value;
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
  const type = readOwn(parsed, 'type');
  if (type === 'enqueue') {
    const entry = readOwn(parsed, 'entry');
    if (!isPlainObject(entry)) {
      throw new TypeError('outbox enqueue record entry must be a plain object');
    }
    if (!isNonEmptyString(readOwn(entry, 'id'))) {
      throw new TypeError('outbox enqueue record entry.id must be a non-empty string');
    }
    if (!isNonEmptyString(readOwn(entry, 'channel'))) {
      throw new TypeError('outbox enqueue record entry.channel must be a non-empty string');
    }
    if (!isNonEmptyString(readOwn(entry, 'kind'))) {
      throw new TypeError('outbox enqueue record entry.kind must be a non-empty string');
    }
    if (!isNonEmptyString(readOwn(entry, 'createdAt'))) {
      throw new TypeError('outbox enqueue record entry.createdAt must be a non-empty string');
    }
    if (!isPlainObject(readOwn(entry, 'payload'))) {
      throw new TypeError('outbox enqueue record entry.payload must be a plain object');
    }
    if (!isOutboxStatus(readOwn(entry, 'status'))) {
      throw new TypeError('outbox enqueue record entry.status must be a valid status');
    }
    if (!isNonNegativeInt(readOwn(entry, 'attempts'))) {
      throw new TypeError('outbox enqueue record entry.attempts must be a non-negative integer');
    }
    return parsed as JournalLine;
  }
  if (type === 'delivered') {
    if (!isNonEmptyString(readOwn(parsed, 'id'))) {
      throw new TypeError('outbox delivered record id must be a non-empty string');
    }
    if (!isNonNegativeInt(readOwn(parsed, 'attempts'))) {
      throw new TypeError('outbox delivered record attempts must be a non-negative integer');
    }
    if (!isNonEmptyString(readOwn(parsed, 'at'))) {
      throw new TypeError('outbox delivered record at must be a non-empty string');
    }
    if (hasOwn(parsed, 'externalId') && typeof readOwn(parsed, 'externalId') !== 'string') {
      throw new TypeError('outbox delivered record externalId must be a string');
    }
    return parsed as JournalLine;
  }
  if (type === 'retry') {
    if (!isNonEmptyString(readOwn(parsed, 'id'))) {
      throw new TypeError('outbox retry record id must be a non-empty string');
    }
    if (!isNonNegativeInt(readOwn(parsed, 'attempts'))) {
      throw new TypeError('outbox retry record attempts must be a non-negative integer');
    }
    if (!isNonEmptyString(readOwn(parsed, 'at'))) {
      throw new TypeError('outbox retry record at must be a non-empty string');
    }
    if (!isNonEmptyString(readOwn(parsed, 'nextAttemptAt'))) {
      throw new TypeError('outbox retry record nextAttemptAt must be a non-empty string');
    }
    if (typeof readOwn(parsed, 'error') !== 'string') {
      throw new TypeError('outbox retry record error must be a string');
    }
    return parsed as JournalLine;
  }
  if (type === 'dead_letter') {
    if (!isNonEmptyString(readOwn(parsed, 'id'))) {
      throw new TypeError('outbox dead_letter record id must be a non-empty string');
    }
    if (!isNonNegativeInt(readOwn(parsed, 'attempts'))) {
      throw new TypeError('outbox dead_letter record attempts must be a non-negative integer');
    }
    if (!isNonEmptyString(readOwn(parsed, 'at'))) {
      throw new TypeError('outbox dead_letter record at must be a non-empty string');
    }
    if (typeof readOwn(parsed, 'error') !== 'string') {
      throw new TypeError('outbox dead_letter record error must be a string');
    }
    return parsed as JournalLine;
  }
  throw new TypeError(`unknown outbox record type: ${describe(type)}`);
}

function lookupAdapter(adapters: unknown, channel: string): OutboxAdapter | undefined {
  if (typeof adapters !== 'object' || adapters === null) return undefined;
  if (!Object.hasOwn(adapters, channel)) return undefined;
  const adapter = (adapters as Record<string, unknown>)[channel];
  if (typeof adapter !== 'object' || adapter === null) return undefined;
  if (typeof (adapter as { send?: unknown }).send !== 'function') return undefined;
  return adapter as OutboxAdapter;
}

type ValidEnqueueInput = {
  id: string;
  channel: string;
  kind: string;
  payload: Record<string, unknown>;
  createdAt?: string;
};

function readEnqueueInput(input: unknown): ValidEnqueueInput {
  if (!isPlainObject(input)) {
    throw new TypeError('enqueue input must be a plain object');
  }
  const id = readOwn(input, 'id');
  if (typeof id !== 'string' || id.length === 0) {
    throw new TypeError('id must be a non-empty string');
  }
  const channel = readOwn(input, 'channel');
  if (typeof channel !== 'string' || channel.length === 0) {
    throw new TypeError('channel must be a non-empty string');
  }
  const kind = readOwn(input, 'kind');
  if (typeof kind !== 'string' || kind.length === 0) {
    throw new TypeError('kind must be a non-empty string');
  }
  const payload = readOwn(input, 'payload');
  if (!isPlainObject(payload)) {
    throw new TypeError('payload must be a plain object');
  }
  let createdAt: string | undefined;
  if (hasOwn(input, 'createdAt')) {
    const value = readOwn(input, 'createdAt');
    if (value !== undefined && !isNonEmptyString(value)) {
      throw new TypeError('createdAt must be a non-empty string');
    }
    if (isNonEmptyString(value)) createdAt = value;
  }
  return { id, channel, kind, payload, createdAt };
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
  const nowOpt = readOwn(opts, 'now');
  const defaultNow = typeof nowOpt === 'function' ? (nowOpt as () => number) : Date.now;
  const defaultMaxAttempts = normalizeMaxAttempts(readOwn(opts, 'maxAttempts'), DEFAULT_MAX_ATTEMPTS);
  const baseOpt = readOwn(opts, 'baseBackoffMs');
  const maxOpt = readOwn(opts, 'maxBackoffMs');
  const defaultBaseBackoffMs = (baseOpt ?? DEFAULT_BASE_BACKOFF_MS) as number;
  const defaultMaxBackoffMs = (maxOpt ?? DEFAULT_MAX_BACKOFF_MS) as number;

  const applyRecord = (line: JournalLine) => {
    const type = readOwn(line, 'type');
    if (type === 'enqueue') {
      const rawEntry = readOwn(line, 'entry');
      if (!isPlainObject(rawEntry)) return;
      const id = readOwn(rawEntry, 'id');
      if (typeof id !== 'string' || entries.has(id)) return;
      order.push(id);
      entries.set(id, cloneEntry(rawEntry as OutboxEntry));
      return;
    }

    const id = readOwn(line, 'id');
    if (typeof id !== 'string') return;
    const existing = entries.get(id);
    if (!existing) return;

    if (type === 'delivered') {
      existing.status = 'delivered';
      existing.attempts = readOwn(line, 'attempts') as number;
      existing.lastAttemptAt = readOwn(line, 'at') as string;
      existing.deliveredAt = readOwn(line, 'at') as string;
      if (hasOwn(line, 'externalId') && typeof readOwn(line, 'externalId') === 'string') {
        existing.externalId = readOwn(line, 'externalId') as string;
      }
      delete existing.nextAttemptAt;
      delete existing.lastError;
      return;
    }

    if (type === 'retry') {
      existing.status = 'pending';
      existing.attempts = readOwn(line, 'attempts') as number;
      existing.lastAttemptAt = readOwn(line, 'at') as string;
      existing.nextAttemptAt = readOwn(line, 'nextAttemptAt') as string;
      existing.lastError = typeof readOwn(line, 'error') === 'string' ? (readOwn(line, 'error') as string) : '';
      return;
    }

    existing.status = 'dead_letter';
    existing.attempts = readOwn(line, 'attempts') as number;
    existing.lastAttemptAt = readOwn(line, 'at') as string;
    existing.deadLetteredAt = readOwn(line, 'at') as string;
    existing.lastError = typeof readOwn(line, 'error') === 'string' ? (readOwn(line, 'error') as string) : '';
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
    const safeFilter = isPlainObject(filter) ? filter : null;
    const status = safeFilter ? readOwn(safeFilter, 'status') : undefined;
    const channel = safeFilter ? readOwn(safeFilter, 'channel') : undefined;
    const kind = safeFilter ? readOwn(safeFilter, 'kind') : undefined;
    const out: OutboxEntry[] = [];
    for (const id of order) {
      const entry = entries.get(id);
      if (!entry) continue;
      if (status && entry.status !== status) continue;
      if (channel && entry.channel !== channel) continue;
      if (kind && entry.kind !== kind) continue;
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
        const externalIdRaw = readOwn(rawResult, 'externalId');
        const errorRaw = readOwn(rawResult, 'error');
        const externalId = typeof externalIdRaw === 'string' && externalIdRaw.length > 0 ? externalIdRaw : undefined;
        const error = typeof errorRaw === 'string' && errorRaw.length > 0 ? errorRaw : undefined;
        sendResult = {
          ok: readOwn(rawResult, 'ok') === true,
          ...(externalId !== undefined ? { externalId } : {}),
          ...(error !== undefined ? { error } : {}),
        };
      }
    } catch (err) {
      sendResult = { ok: false, error: errorMessage(err) };
    }

    const nextAttempts = entry.attempts + 1;

    if (sendResult.ok === true) {
      const ownExternalId = hasOwn(sendResult, 'externalId') ? readOwn(sendResult, 'externalId') : undefined;
      appendRecord({
        type: 'delivered',
        id: entry.id,
        attempts: nextAttempts,
        at: attemptAt,
        ...(typeof ownExternalId === 'string' && ownExternalId.length > 0 ? { externalId: ownExternalId } : {}),
      });
      result.delivered.push(entry.id);
      return;
    }

    const ownError = hasOwn(sendResult, 'error') ? readOwn(sendResult, 'error') : undefined;
    const error = typeof ownError === 'string' && ownError ? ownError : 'delivery failed';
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
      const parsed = readEnqueueInput(input);
      const existing = entries.get(parsed.id);
      if (existing) return cloneEntry(existing);

      const entry: OutboxEntry = {
        id: parsed.id,
        channel: parsed.channel,
        kind: parsed.kind,
        payload: structuredClone(parsed.payload),
        status: 'pending',
        attempts: 0,
        createdAt: parsed.createdAt ?? toIsoTimestamp(resolveNow(undefined, defaultNow)),
      };
      appendRecord({ type: 'enqueue', entry });
      return cloneEntry(entries.get(input.id)!);
    },

    get(id) {
      if (typeof id !== 'string') return undefined;
      const hit = entries.get(id);
      return hit ? cloneEntry(hit) : undefined;
    },

    list,

    pending(channel) {
      if (typeof channel !== 'string') {
        // Truthy non-strings (Symbol, objects) match nothing; nullish/falsy means all pending.
        return channel ? [] : list({ status: 'pending' });
      }
      return list({ status: 'pending', ...(channel ? { channel } : {}) });
    },

    async flush(adapters, flushOpts = {}) {
      const result: FlushResult = {
        delivered: [],
        retried: [],
        deadLettered: [],
        skipped: [],
      };
      const safeFlushOpts = isPlainObject(flushOpts) ? flushOpts : null;
      const nowOpt = safeFlushOpts ? readOwn(safeFlushOpts, 'now') : undefined;
      const maxAttemptsOpt = safeFlushOpts ? readOwn(safeFlushOpts, 'maxAttempts') : undefined;
      const baseOpt = safeFlushOpts ? readOwn(safeFlushOpts, 'baseBackoffMs') : undefined;
      const maxOpt = safeFlushOpts ? readOwn(safeFlushOpts, 'maxBackoffMs') : undefined;
      const channelOpt = safeFlushOpts ? readOwn(safeFlushOpts, 'channel') : undefined;

      const nowMs = resolveNow(nowOpt, defaultNow);
      const maxAttempts = normalizeMaxAttempts(maxAttemptsOpt, defaultMaxAttempts);
      const baseBackoffMs = (baseOpt ?? defaultBaseBackoffMs) as number;
      const maxBackoffMs = (maxOpt ?? defaultMaxBackoffMs) as number;

      const byChannel = new Map<string, OutboxEntry[]>();
      for (const id of order) {
        const entry = entries.get(id);
        if (!entry || entry.status !== 'pending') continue;
        if (channelOpt && entry.channel !== channelOpt) continue;
        if (inFlight.has(entry.id)) {
          result.skipped.push(entry.id);
          continue;
        }
        const nextAttemptAt = readOwn(entry, 'nextAttemptAt');
        if (typeof nextAttemptAt === 'string' && Date.parse(nextAttemptAt) > nowMs) {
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
  const home = hasOwn(opts, 'home') ? readOwn(opts, 'home') : undefined;
  const supervisor = hasOwn(opts, 'supervisor') ? readOwn(opts, 'supervisor') : undefined;
  const safeHome = home === undefined ? undefined : assertPathInput(home, 'outbox home');
  const safeSupervisor = supervisor === undefined ? undefined : assertPathInput(supervisor, 'outbox supervisor');
  if (pathOrNull === null) {
    return createOutboxStore(null, [], opts);
  }
  const file = pathOrNull ?? outboxPath(safeHome ?? homedir(), safeSupervisor);
  const lines = readJsonlJournal(file, parseJournalLine);
  return createOutboxStore(file, lines, opts);
}

function webhookMethod(method: unknown): string {
  if (typeof method !== 'string') return 'POST';
  const trimmed = method.trim();
  if (trimmed.length === 0 || trimmed.includes('\0')) return 'POST';
  return trimmed;
}

const UNSAFE_HEADER_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

function assignHeader(target: Record<string, string>, key: string, value: string): void {
  if (UNSAFE_HEADER_KEYS.has(key)) return;
  Object.defineProperty(target, key, {
    value,
    enumerable: true,
    writable: true,
    configurable: true,
  });
}

function defaultWebhookHeaders(): Record<string, string> {
  const headers: Record<string, string> = {};
  assignHeader(headers, 'content-type', 'application/json');
  return headers;
}

function webhookHeaders(headers: unknown): Record<string, string> {
  if (!isPlainObject(headers)) return defaultWebhookHeaders();
  try {
    const custom: Record<string, string> = {};
    let hasContentType = false;
    for (const key of Object.keys(headers)) {
      if (UNSAFE_HEADER_KEYS.has(key)) continue;
      const value = readOwn(headers, key);
      if (typeof value !== 'string') continue;
      assignHeader(custom, key, value);
      if (key.toLowerCase() === 'content-type') hasContentType = true;
    }
    if (hasContentType) return custom;
    const merged = defaultWebhookHeaders();
    for (const key of Object.keys(custom)) assignHeader(merged, key, custom[key]!);
    return merged;
  } catch {
    return defaultWebhookHeaders();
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

  const fetchOpt = readOwn(opts, 'fetch');
  const fetchFn = typeof fetchOpt === 'function' ? (fetchOpt as typeof globalThis.fetch) : globalThis.fetch;
  const method = webhookMethod(readOwn(opts, 'method'));
  const timeoutOpt = readOwn(opts, 'timeoutMs');
  const timeoutMs = timeoutOpt ?? DEFAULT_WEBHOOK_TIMEOUT_MS;

  return {
    async send(entry) {
      try {
        const formatBody = readOwn(opts, 'formatBody');
        let payload: unknown;
        if (typeof formatBody === 'function') {
          payload = formatBody.call(opts, entry);
        } else if (!isPlainObject(entry)) {
          return { ok: false, error: 'invalid outbox entry' };
        } else {
          payload = {
            id: readOwn(entry, 'id'),
            channel: readOwn(entry, 'channel'),
            kind: readOwn(entry, 'kind'),
            payload: readOwn(entry, 'payload'),
            createdAt: readOwn(entry, 'createdAt'),
          };
        }

        const serialized = JSON.stringify(payload);
        if (typeof serialized !== 'string') {
          return { ok: false, error: 'payload is not JSON-serializable' };
        }

        const headers = webhookHeaders(readOwn(opts, 'headers'));
        const signal =
          typeof timeoutMs === 'number' &&
          Number.isFinite(timeoutMs) &&
          timeoutMs > 0 &&
          timeoutMs <= 0xffff_ffff &&
          typeof AbortSignal !== 'undefined' &&
          typeof AbortSignal.timeout === 'function'
            ? AbortSignal.timeout(timeoutMs)
            : undefined;

        const res = await fetchFn(url, {
          method,
          headers,
          body: serialized,
          ...(signal ? { signal } : {}),
        });

        if (res === null || typeof res !== 'object') {
          return { ok: false, error: 'invalid webhook response' };
        }

        let responseOk: unknown;
        let responseStatus: unknown;
        let jsonFn: unknown;
        try {
          responseOk = (res as { ok?: unknown }).ok;
          responseStatus = (res as { status?: unknown }).status;
          jsonFn = (res as { json?: unknown }).json;
        } catch (err) {
          return { ok: false, error: errorMessage(err) };
        }

        if (responseOk !== true) {
          return { ok: false, error: `HTTP ${httpStatusText(responseStatus)}` };
        }

        let externalId: string | undefined;
        if (typeof jsonFn === 'function') {
          try {
            const data: unknown = await jsonFn.call(res);
            if (isPlainObject(data) && hasOwn(data, 'id')) {
              const id = readOwn(data, 'id');
              if (typeof id === 'string') externalId = id;
            }
          } catch {
            // Empty or non-JSON 2xx responses are valid for webhooks.
          }
        }
        return externalId !== undefined ? { ok: true, externalId } : { ok: true };
      } catch (err) {
        return {
          ok: false,
          error: errorMessage(err),
        };
      }
    },
  };
}
