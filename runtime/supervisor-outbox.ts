/** Webhook adapter config loading and default OutboxSink wiring for the v2 supervisor. */
import { readFile } from 'node:fs/promises';

import {
  createWebhookAdapter,
  openOutbox,
  outboxPath,
  type OutboxAdapter,
} from './outbox-queue.ts';
import { oneLine } from './redact.ts';
import { DEFAULT_SUPERVISOR, supervisorConfigPath } from './registry.ts';
import type { OutboxSink } from './supervisor-control.ts';

export type OutboxAdapterMap = Record<string, OutboxAdapter | undefined>;

export type WebhookFetch = (
  url: string,
  init: {
    method: string;
    headers: Record<string, string>;
    body: string;
    signal?: AbortSignal;
  },
) => Promise<{ ok: boolean; status: number }>;

export type ChannelWebhookConfig = string | { url: string; headers?: Record<string, string> };

const HEADER_UNSAFE = /[\0\r\n]/;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  let proto: unknown;
  try {
    proto = Object.getPrototypeOf(value);
  } catch {
    return false;
  }
  return proto === Object.prototype || proto === null;
}

function requireHome(home: unknown): string {
  if (typeof home !== 'string' || home.includes('\0') || home.trim() === '') {
    throw new TypeError('home must be a non-empty string without NUL');
  }
  return home.trim();
}

function assertPlainOptions(options: unknown): void {
  if (!isPlainObject(options)) throw new TypeError('options must be a plain object');
}

function assertFetch(fetchImpl: unknown): void {
  if (fetchImpl !== undefined && typeof fetchImpl !== 'function') {
    throw new TypeError('options.fetch must be a function');
  }
}

function assertNow(now: unknown): void {
  if (now !== undefined && typeof now !== 'function') {
    throw new TypeError('options.now must be a function');
  }
}

/** Own-property read. A throwing getter or proxy trap is a missing value, never an unhandled TypeError. */
function readOwn(record: unknown, key: string): unknown {
  if (record === null || (typeof record !== 'object' && typeof record !== 'function')) return undefined;
  try {
    if (!Object.hasOwn(record, key)) return undefined;
    return (record as Record<string, unknown>)[key];
  } catch {
    return undefined;
  }
}

function ownKeys(record: object): string[] {
  try {
    return Object.keys(record);
  } catch {
    return [];
  }
}

function parseChannelConfig(raw: unknown): { url: string; headers?: Record<string, string> } | null {
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    return trimmed ? { url: trimmed } : null;
  }
  if (!isPlainObject(raw)) return null;
  const urlRaw = readOwn(raw, 'url');
  const url = typeof urlRaw === 'string' ? urlRaw.trim() : '';
  if (!url) return null;
  let headers: Record<string, string> | undefined;
  const rawHeaders = readOwn(raw, 'headers');
  if (isPlainObject(rawHeaders)) {
    const cleanHeaders = Object.create(null) as Record<string, string>;
    let headerCount = 0;
    for (const k of ownKeys(rawHeaders)) {
      const v = readOwn(rawHeaders, k);
      if (typeof v !== 'string') continue;
      const key = k.trim();
      if (!key || HEADER_UNSAFE.test(k) || HEADER_UNSAFE.test(key) || HEADER_UNSAFE.test(v)) continue;
      cleanHeaders[key] = v;
      headerCount += 1;
    }
    if (headerCount > 0) headers = cleanHeaders;
  }
  return headers ? { url, headers } : { url };
}

function normalizeSupervisor(supervisor: unknown): string | undefined {
  if (typeof supervisor !== 'string' || supervisor.includes('\0')) return undefined;
  const trimmed = supervisor.trim();
  return trimmed ? trimmed : undefined;
}

function normalizeTimeoutMs(timeoutMs: unknown): number | undefined {
  return typeof timeoutMs === 'number' && Number.isFinite(timeoutMs) && timeoutMs > 0
    ? timeoutMs
    : undefined;
}

function buildWebhookAdapter(
  config: { url: string; headers?: Record<string, string> },
  options: { fetch?: WebhookFetch; timeoutMs?: number },
): OutboxAdapter {
  const fetchImpl = readOwn(options, 'fetch');
  const headers = readOwn(config, 'headers');
  return createWebhookAdapter(config.url, {
    ...(isPlainObject(headers) ? { headers: headers as Record<string, string> } : {}),
    timeoutMs: normalizeTimeoutMs(readOwn(options, 'timeoutMs')),
    ...(typeof fetchImpl === 'function' ? { fetch: fetchImpl as unknown as typeof globalThis.fetch } : {}),
  });
}

function readOwnEnvString(env: unknown, key: string): string {
  if (env !== process.env && !isPlainObject(env)) return '';
  const value = readOwn(env, key);
  return typeof value === 'string' ? value.trim() : '';
}

function thrownMessage(err: unknown): string {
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
    if (isErr) {
      const message = (err as Error).message;
      return typeof message === 'string' ? message : 'Error';
    }
    return Object.prototype.toString.call(err);
  } catch {
    return 'unknown error';
  }
}

async function readSupervisorConfigObject(path: string): Promise<Record<string, unknown> | null> {
  try {
    const parsed = JSON.parse(await readFile(path, 'utf8')) as unknown;
    return isPlainObject(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

async function emitNote(onNote: unknown, line: string): Promise<void> {
  if (typeof onNote !== 'function') return;
  try {
    await onNote(line);
  } catch {
    // best-effort logging must never throw
  }
}

async function tryBuildWebhookAdapter(
  label: string,
  config: { url: string; headers?: Record<string, string> },
  options: { fetch?: WebhookFetch; timeoutMs?: number; onNote?: unknown },
): Promise<OutboxAdapter | null> {
  try {
    return buildWebhookAdapter(config, options);
  } catch (err) {
    try {
      const safeLabel = oneLine(label, 120);
      const reason = oneLine(thrownMessage(err), 240);
      await emitNote(options?.onNote, `skipping invalid webhook URL (${safeLabel}): ${reason}`);
    } catch {
      // note formatting must never throw
    }
    return null;
  }
}

async function applyConfigLayer(
  row: Record<string, unknown>,
  adapters: OutboxAdapterMap,
  options: { fetch?: WebhookFetch; timeoutMs?: number; onNote?: unknown },
): Promise<void> {
  const outboxRaw = readOwn(row, 'outbox');
  const outboxObj = isPlainObject(outboxRaw) ? outboxRaw : null;
  let layerHasDefaultChannel = false;

  const applyChannels = async (rawChannels: unknown) => {
    if (!isPlainObject(rawChannels)) return;
    for (const rawChannel of ownKeys(rawChannels)) {
      const channel = rawChannel.trim();
      if (!channel) continue;
      const parsedCfg = parseChannelConfig(readOwn(rawChannels, rawChannel));
      if (parsedCfg) {
        const adapter = await tryBuildWebhookAdapter(`channel ${channel}`, parsedCfg, options);
        if (adapter) {
          adapters[channel] = adapter;
          if (channel === 'default') layerHasDefaultChannel = true;
        }
      }
    }
  };

  await applyChannels(readOwn(row, 'channels'));
  await applyChannels(outboxObj ? readOwn(outboxObj, 'channels') : undefined);

  const outboxWebhookRaw = outboxObj ? readOwn(outboxObj, 'webhookUrl') : undefined;
  const topWebhookRaw = readOwn(row, 'webhookUrl');
  const outboxWebhookUrl = typeof outboxWebhookRaw === 'string' ? outboxWebhookRaw.trim() : '';
  const topWebhookUrl = typeof topWebhookRaw === 'string' ? topWebhookRaw.trim() : '';
  const layerWebhookUrl = outboxWebhookUrl || topWebhookUrl;
  if (layerWebhookUrl && !layerHasDefaultChannel) {
    const adapter = await tryBuildWebhookAdapter('webhookUrl', { url: layerWebhookUrl }, options);
    if (adapter) {
      adapters.default = adapter;
    }
  }
}

export async function loadWebhookAdapters(
  home: string,
  env: NodeJS.ProcessEnv = process.env,
  options: {
    fetch?: WebhookFetch;
    timeoutMs?: number;
    supervisor?: string;
    onNote?: (line: string) => void | Promise<void>;
  } = {},
): Promise<OutboxAdapterMap> {
  const normalizedHome = requireHome(home);
  assertPlainOptions(options);
  const fetchImpl = readOwn(options, 'fetch');
  assertFetch(fetchImpl);
  const supervisor = normalizeSupervisor(readOwn(options, 'supervisor'));
  const normalizedOptions = {
    fetch: typeof fetchImpl === 'function' ? fetchImpl as WebhookFetch : undefined,
    timeoutMs: normalizeTimeoutMs(readOwn(options, 'timeoutMs')),
    supervisor,
    onNote: readOwn(options, 'onNote'),
  };
  const adapters = Object.create(null) as OutboxAdapterMap;
  const baseRow = await readSupervisorConfigObject(supervisorConfigPath(normalizedHome, DEFAULT_SUPERVISOR));
  if (baseRow) {
    await applyConfigLayer(baseRow, adapters, normalizedOptions);
  }

  if (supervisor !== undefined && supervisor !== DEFAULT_SUPERVISOR) {
    const overrideRow = await readSupervisorConfigObject(supervisorConfigPath(normalizedHome, supervisor));
    if (overrideRow) {
      await applyConfigLayer(overrideRow, adapters, normalizedOptions);
    }
  }

  const solostewardWebhookUrl = readOwnEnvString(env, 'SOLOSTEWARD_WEBHOOK_URL');
  const roundtableWebhookUrl = readOwnEnvString(env, 'ROUNDTABLE_WEBHOOK_URL');
  const envWebhookUrl = solostewardWebhookUrl || roundtableWebhookUrl;
  if (envWebhookUrl) {
    const envVarName = solostewardWebhookUrl ? 'SOLOSTEWARD_WEBHOOK_URL' : 'ROUNDTABLE_WEBHOOK_URL';
    const adapter = await tryBuildWebhookAdapter(envVarName, { url: envWebhookUrl }, normalizedOptions);
    if (adapter) {
      adapters.default = adapter;
    }
  }

  return adapters;
}

export function createDefaultOutboxSink(
  home: string,
  options: {
    supervisor?: string;
    env?: NodeJS.ProcessEnv;
    now?: () => number;
    fetch?: WebhookFetch;
    timeoutMs?: number;
    onNote?: (line: string) => void | Promise<void>;
  } = {},
): OutboxSink {
  const normalizedHome = requireHome(home);
  assertPlainOptions(options);
  const fetchImpl = readOwn(options, 'fetch');
  assertFetch(fetchImpl);
  const nowImpl = readOwn(options, 'now');
  assertNow(nowImpl);
  const supervisor = normalizeSupervisor(readOwn(options, 'supervisor'));
  const timeoutMs = normalizeTimeoutMs(readOwn(options, 'timeoutMs'));
  const fetch = typeof fetchImpl === 'function' ? fetchImpl as WebhookFetch : undefined;
  const now = nowImpl as (() => number) | undefined;
  const onNote = readOwn(options, 'onNote');
  const env = readOwn(options, 'env') as NodeJS.ProcessEnv | undefined;
  const outbox = openOutbox(outboxPath(normalizedHome, supervisor), {
    now,
    supervisor,
  });
  return {
    enqueue(input) {
      return outbox.enqueue(input);
    },
    async flush() {
      const adapters = await loadWebhookAdapters(normalizedHome, env, {
        fetch,
        timeoutMs,
        supervisor,
        onNote: onNote as ((line: string) => void | Promise<void>) | undefined,
      });
      const resolvedAdapters = Object.assign(
        Object.create(null) as OutboxAdapterMap,
        adapters,
      );
      if (Object.hasOwn(adapters, 'default') && adapters.default) {
        for (const entry of outbox.pending()) {
          if (!Object.hasOwn(resolvedAdapters, entry.channel)) {
            resolvedAdapters[entry.channel] = adapters.default;
          }
        }
      }
      const result = await outbox.flush(resolvedAdapters, { now });
      for (const id of [...result.retried, ...result.deadLettered]) {
        const entry = outbox.get(id);
        const safeId = oneLine(id, 120);
        const safeChannel = oneLine(entry?.channel ?? 'unknown', 120);
        const error = oneLine(entry?.lastError ?? 'delivery failed', 240);
        await emitNote(
          onNote,
          `outbox delivery failed (${safeId} -> ${safeChannel}): ${error}`,
        );
      }
      return result;
    },
  };
}
