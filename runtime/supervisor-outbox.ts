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

function parseChannelConfig(raw: unknown): { url: string; headers?: Record<string, string> } | null {
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    return trimmed ? { url: trimmed } : null;
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const row = raw as Record<string, unknown>;
  const url = typeof row.url === 'string' ? row.url.trim() : '';
  if (!url) return null;
  let headers: Record<string, string> | undefined;
  if (row.headers && typeof row.headers === 'object' && !Array.isArray(row.headers)) {
    headers = Object.create(null) as Record<string, string>;
    for (const [k, v] of Object.entries(row.headers as Record<string, unknown>)) {
      if (typeof v === 'string') headers[k] = v;
    }
  }
  return headers ? { url, headers } : { url };
}

function buildWebhookAdapter(
  config: { url: string; headers?: Record<string, string> },
  options: { fetch?: WebhookFetch; timeoutMs?: number },
): OutboxAdapter {
  return createWebhookAdapter(config.url, {
    headers: config.headers,
    timeoutMs: options.timeoutMs,
    ...(options.fetch ? { fetch: options.fetch as unknown as typeof globalThis.fetch } : {}),
  });
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

async function readSupervisorConfigObject(path: string): Promise<Record<string, unknown> | null> {
  try {
    const parsed = JSON.parse(await readFile(path, 'utf8')) as unknown;
    return isPlainObject(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

async function emitNote(
  onNote: ((line: string) => void | Promise<void>) | undefined,
  line: string,
): Promise<void> {
  if (!onNote) return;
  try {
    await onNote(line);
  } catch {
    // best-effort logging must never throw
  }
}

async function tryBuildWebhookAdapter(
  label: string,
  config: { url: string; headers?: Record<string, string> },
  options: { fetch?: WebhookFetch; timeoutMs?: number; onNote?: (line: string) => void | Promise<void> },
): Promise<OutboxAdapter | null> {
  try {
    return buildWebhookAdapter(config, options);
  } catch (err) {
    const reason = oneLine(err instanceof Error ? err.message : String(err), 240);
    await emitNote(options.onNote, `skipping invalid webhook URL (${label}): ${reason}`);
    return null;
  }
}

async function applyConfigLayer(
  row: Record<string, unknown>,
  adapters: OutboxAdapterMap,
  options: { fetch?: WebhookFetch; timeoutMs?: number; onNote?: (line: string) => void | Promise<void> },
): Promise<void> {
  const outboxObj = isPlainObject(row.outbox) ? row.outbox : null;
  let layerHasDefaultChannel = false;

  const applyChannels = async (rawChannels: unknown) => {
    if (!isPlainObject(rawChannels)) return;
    for (const [channel, cfg] of Object.entries(rawChannels)) {
      const parsedCfg = parseChannelConfig(cfg);
      if (parsedCfg) {
        const adapter = await tryBuildWebhookAdapter(`channel ${channel}`, parsedCfg, options);
        if (adapter) {
          adapters[channel] = adapter;
          if (channel === 'default') layerHasDefaultChannel = true;
        }
      }
    }
  };

  await applyChannels(row.channels);
  await applyChannels(outboxObj?.channels);

  const outboxWebhookUrl = typeof outboxObj?.webhookUrl === 'string' ? outboxObj.webhookUrl.trim() : '';
  const topWebhookUrl = typeof row.webhookUrl === 'string' ? row.webhookUrl.trim() : '';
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
  const adapters = Object.create(null) as OutboxAdapterMap;
  const baseRow = await readSupervisorConfigObject(supervisorConfigPath(home, DEFAULT_SUPERVISOR));
  if (baseRow) {
    await applyConfigLayer(baseRow, adapters, options);
  }

  if (options.supervisor !== undefined && options.supervisor !== DEFAULT_SUPERVISOR) {
    const overrideRow = await readSupervisorConfigObject(supervisorConfigPath(home, options.supervisor));
    if (overrideRow) {
      await applyConfigLayer(overrideRow, adapters, options);
    }
  }

  const solostewardWebhookUrl = typeof env.SOLOSTEWARD_WEBHOOK_URL === 'string' ? env.SOLOSTEWARD_WEBHOOK_URL.trim() : '';
  const roundtableWebhookUrl = typeof env.ROUNDTABLE_WEBHOOK_URL === 'string' ? env.ROUNDTABLE_WEBHOOK_URL.trim() : '';
  const envWebhookUrl = solostewardWebhookUrl || roundtableWebhookUrl;
  if (envWebhookUrl) {
    const envVarName = solostewardWebhookUrl ? 'SOLOSTEWARD_WEBHOOK_URL' : 'ROUNDTABLE_WEBHOOK_URL';
    const adapter = await tryBuildWebhookAdapter(envVarName, { url: envWebhookUrl }, options);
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
  const outbox = openOutbox(outboxPath(home, options.supervisor), {
    now: options.now,
    supervisor: options.supervisor,
  });
  return {
    enqueue(input) {
      return outbox.enqueue(input);
    },
    async flush() {
      const adapters = await loadWebhookAdapters(home, options.env, {
        fetch: options.fetch,
        timeoutMs: options.timeoutMs,
        supervisor: options.supervisor,
        onNote: options.onNote,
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
      const result = await outbox.flush(resolvedAdapters, { now: options.now });
      for (const id of [...result.retried, ...result.deadLettered]) {
        const entry = outbox.get(id);
        const error = oneLine(entry?.lastError ?? 'delivery failed', 240);
        try {
          await options.onNote?.(`outbox delivery failed (${id} -> ${entry?.channel ?? 'unknown'}): ${error}`);
        } catch {
          // best-effort logging must never throw
        }
      }
      return result;
    },
  };
}
