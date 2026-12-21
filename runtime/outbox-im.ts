// IM adapters for notification outbox items. Each subtype has one fixed template that reads only named payload fields,
// so tokens, host paths and raw logs in a payload never reach the message text.
// Exports:
//   loadRoutes({ channels, routes })  validates the routing table; returns { subtype: [channel names] } for all subtypes
//   createWebhookProvider({ root, name, urlEnv, env, send })  generic JSON POST {id, subtype, issue, text}
//   createSlackProvider({ root, name, urlEnv, env, send })    Slack incoming webhook JSON {text}
//   createTelegramProvider({ root, name, tokenEnv, chatEnv, env, send })  POST sendMessage {chat_id, text}
//   createImRouter({ routes, providers })  outbox provider: delivers a notification to each channel routed for its subtype
//   loadImRouter({ root, send, env })  reads <root>/<IN_REPO_DIR>/im-routes.json (missing = empty) and builds the router for it
//   withIm(provider, router)  adds IM delivery after an outbox provider, for notification items only
// Endpoints and secrets are read from env by variable name at delivery time. Each provider records its receipts in
// <root>/<IN_REPO_DIR>/state/im-sent.jsonl, keyed by item id and channel; a repeated item returns the stored receipt.
// Network: this module makes no network call itself. `send(url, init)` is injected (REQUIRED) and must resolve to
// { ok, status }, a subset of an HTTP response. A non-2xx response throws an Error with the status only.
import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { legacyStateDir } from './state-dir.ts';
import { IN_REPO_DIR } from './project-paths.ts';

export const SENT_PATH = `${IN_REPO_DIR}/state/im-sent.jsonl`;
export const IM_ROUTES_PATH = `${IN_REPO_DIR}/im-routes.json`;
const TELEGRAM_API = 'https://api.telegram.org';

export interface ImNotificationItem {
  id: string;
  kind?: string;
  issue?: string | number;
  payload: {
    subtype: string;
    pr?: string | number;
    head?: string;
    action?: string;
    of?: string;
    state?: string;
  };
}

export type ImSendFn = (
  url: string | undefined,
  init: { method: string; headers: Record<string, string>; body: string },
) => Promise<{ ok: boolean; status: number }>;

export interface ImProvider {
  deliver(item: ImNotificationItem): Promise<unknown>;
}

const TEMPLATES: Record<string, (item: ImNotificationItem) => string> = {
  'merge-notice': ({ payload: { pr, head } }) => `PR #${pr} merged at ${head}`,
  'action-pending-confirmation': ({ issue, payload: { action } }) => `Action ${action} on issue #${issue} awaits confirmation`,
  'approval-request': ({ payload: { of, action } }) => `Approval requested for ${of}: ${action}`,
  'rollback-result': ({ payload: { of, state } }) => `Rollback of ${of}: ${state}`,
  'stall-alert': ({ payload: { of } }) => `Stall alert for ${of}`,
  digest: ({ payload: { state } }) => `Digest: ${state}`,
};

export function loadRoutes({
  channels,
  routes,
}: {
  channels: Record<string, unknown>;
  routes: Record<string, string[]>;
}): Record<string, string[]> {
  const table = Object.fromEntries(Object.keys(TEMPLATES).map((subtype) => [subtype, [] as string[]]));
  for (const [subtype, names] of Object.entries(routes)) {
    if (!Object.hasOwn(TEMPLATES, subtype)) throw new TypeError(`unknown subtype: ${subtype}`);
    for (const name of names) if (!Object.hasOwn(channels, name)) throw new TypeError(`unknown channel: ${name}`);
    table[subtype] = names;
  }
  return table;
}

const text = (item: ImNotificationItem): string => TEMPLATES[item.payload.subtype](item);

async function post(send: ImSendFn, url: string | undefined, body: unknown): Promise<{ ok: true; status: number }> {
  const res = await send(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  if (!res.ok) throw new Error(`IM endpoint answered HTTP ${res.status}`);
  return { ok: true, status: res.status };
}

// Wraps a channel send so that a repeated item id on the same channel returns its stored receipt without a send.
function recorded(stateDir: string, name: string, send: (item: ImNotificationItem) => Promise<unknown>): (item: ImNotificationItem) => Promise<unknown> {
  const file = join(stateDir, 'im-sent.jsonl');
  return async (item: ImNotificationItem) => {
    const past = existsSync(file)
      ? readFileSync(file, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line) as { id: string; channel: string; receipt: unknown })
      : [];
    const hit = past.find((record) => record.id === item.id && record.channel === name);
    if (hit) return hit.receipt;
    const receipt = await send(item);
    mkdirSync(dirname(file), { recursive: true });
    appendFileSync(file, JSON.stringify({ id: item.id, channel: name, receipt }) + '\n');
    return receipt;
  };
}

const requireSend = (send: unknown): ImSendFn => {
  if (typeof send !== 'function') throw new TypeError('send must be a function');
  return send as ImSendFn;
};

export function createWebhookProvider({
  root,
  name,
  urlEnv,
  env = process.env,
  send,
  stateDir = legacyStateDir(root),
}: {
  root: string;
  name: string;
  urlEnv: string;
  env?: NodeJS.ProcessEnv;
  send: ImSendFn;
  stateDir?: string;
}): ImProvider {
  requireSend(send);
  return {
    deliver: recorded(stateDir, name, (item) => post(send, env[urlEnv], { id: item.id, subtype: item.payload.subtype, issue: item.issue, text: text(item) })),
  };
}

export function createSlackProvider({
  root,
  name,
  urlEnv,
  env = process.env,
  send,
  stateDir = legacyStateDir(root),
}: {
  root: string;
  name: string;
  urlEnv: string;
  env?: NodeJS.ProcessEnv;
  send: ImSendFn;
  stateDir?: string;
}): ImProvider {
  requireSend(send);
  return { deliver: recorded(stateDir, name, (item) => post(send, env[urlEnv], { text: text(item) })) };
}

export function createTelegramProvider({
  root,
  name,
  tokenEnv,
  chatEnv,
  env = process.env,
  send,
  stateDir = legacyStateDir(root),
}: {
  root: string;
  name: string;
  tokenEnv: string;
  chatEnv: string;
  env?: NodeJS.ProcessEnv;
  send: ImSendFn;
  stateDir?: string;
}): ImProvider {
  requireSend(send);
  return {
    deliver: recorded(stateDir, name, (item) => post(send, `${TELEGRAM_API}/bot${env[tokenEnv]}/sendMessage`, { chat_id: env[chatEnv], text: text(item) })),
  };
}

export function createImRouter({
  routes,
  providers,
}: {
  routes: Record<string, string[]>;
  providers: Record<string, ImProvider>;
}): { deliver(item: ImNotificationItem): Promise<{ ok: true; channels: string[] }> } {
  return {
    async deliver(item: ImNotificationItem) {
      const channels = routes[item.payload.subtype] ?? [];
      for (const name of channels) await providers[name].deliver(item);
      return { ok: true, channels };
    },
  };
}

type ProviderMaker = (opts: any) => ImProvider;
const MAKERS: Record<string, ProviderMaker> = { webhook: createWebhookProvider, slack: createSlackProvider, telegram: createTelegramProvider };

// Read at each call, so every dispatch sees the operator's current table. Env variable names in the table are resolved at delivery.
export function loadImRouter({
  root,
  send,
  env = process.env,
  stateDir = legacyStateDir(root),
}: {
  root: string;
  send: ImSendFn;
  env?: NodeJS.ProcessEnv;
  stateDir?: string;
}) {
  const file = join(root, IM_ROUTES_PATH);
  const { channels = {}, routes = {} } = existsSync(file)
    ? (JSON.parse(readFileSync(file, 'utf8')) as { channels?: Record<string, Record<string, unknown>>; routes?: Record<string, string[]> })
    : {};
  const providers = Object.fromEntries(Object.entries(channels).map(([name, spec]) => {
    const type = String(spec.type ?? '');
    if (!Object.hasOwn(MAKERS, type)) throw new TypeError(`unknown channel type: ${type}`);
    return [name, MAKERS[type]({ ...spec, root, name, env, send, stateDir })];
  }));
  return createImRouter({ routes: loadRoutes({ channels, routes }), providers });
}

// GitHub runs first, so an IM failure never delays a GitHub write. Both are idempotent by item id, so a retry repeats neither.
export function withIm(provider: ImProvider, router?: { deliver(item: ImNotificationItem): Promise<unknown> } | null): ImProvider {
  return {
    async deliver(item: ImNotificationItem) {
      const receipt = await provider.deliver(item);
      if (router && item.kind === 'notification') await router.deliver(item);
      return receipt;
    },
  };
}
