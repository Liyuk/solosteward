import { readEnvString, resolveSupervisorFlag, type CliContext } from './args.ts';
import type { WebhookFetch } from '../outbox.ts';

type Writer = { write(chunk: string): unknown };
type CommandName = 'inbox' | 'outbox';

type CommandIo = {
  command: CommandName;
  cmd: string;
  stderr: Writer;
  stdout: Writer;
  ctx: object;
  positionals: unknown[];
  values: object;
};

const PORT_RE = /^[0-9]+$/;
const ISSUE_RE = /^[0-9]+$/;
const OUTBOX_STATUSES = new Set(['pending', 'delivered', 'dead_letter']);

function isTypeError(err: unknown): boolean {
  try {
    return err instanceof TypeError;
  } catch {
    return false;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  try {
    const proto = Object.getPrototypeOf(value);
    return proto === Object.prototype || proto === null;
  } catch {
    return false;
  }
}

function quote(value: unknown): string {
  try {
    if (typeof value === 'string') return JSON.stringify(value);
    if (typeof value === 'symbol') return Symbol.prototype.toString.call(value);
    if (value === null) return 'null';
    if (value === undefined) return 'undefined';
    if (typeof value === 'number' || typeof value === 'boolean' || typeof value === 'bigint') return String(value);
    return Object.prototype.toString.call(value);
  } catch {
    return 'unknown';
  }
}

function formatThrown(err: unknown): string {
  try {
    if (typeof err === 'string') return err;
    if (typeof err === 'symbol') return Symbol.prototype.toString.call(err);
    if (typeof err === 'number' || typeof err === 'boolean' || typeof err === 'bigint' || typeof err === 'undefined') {
      return String(err);
    }
    if (err === null) return 'null';
    if (isTypeError(err) || err instanceof Error) {
      const message = (err as { message?: unknown }).message;
      return typeof message === 'string' && message.length > 0 ? message : 'Error';
    }
    return Object.prototype.toString.call(err);
  } catch {
    return 'unknown error';
  }
}

function fail(stderr: Writer, message: string): number {
  try {
    stderr.write(`${message}\n`);
  } catch {
    // A broken stderr must not become an unhandled TypeError.
  }
  return 2;
}

function writerFrom(value: unknown): Writer | undefined {
  try {
    if (!value || typeof value !== 'object') return undefined;
    if (typeof (value as { write?: unknown }).write !== 'function') return undefined;
    return value as Writer;
  } catch {
    return undefined;
  }
}

function readOwn(record: object, key: string): unknown {
  try {
    if (!Object.hasOwn(record, key)) return undefined;
    return (record as Record<string, unknown>)[key];
  } catch {
    throw new TypeError(`unreadable flag ${key}`);
  }
}

function readIndex(list: unknown[], index: number): unknown {
  try {
    return list[index];
  } catch {
    throw new TypeError('invalid arguments');
  }
}

function commandLabel(cmd: unknown, fallback: CommandName): string {
  return typeof cmd === 'string' && cmd.trim() !== '' && !cmd.includes('\0') ? cmd.trim() : fallback;
}

function openIo(command: CommandName, ctx: unknown): CommandIo | number {
  let stderr: Writer | undefined;
  try {
    if (ctx && typeof ctx === 'object') stderr = writerFrom((ctx as { stderr?: unknown }).stderr);
  } catch {
    stderr = undefined;
  }
  if (!ctx || typeof ctx !== 'object') {
    return stderr ? fail(stderr, `solosteward ${command}: invalid context`) : 2;
  }
  if (!stderr) return 2;
  try {
    const stdout = writerFrom((ctx as { stdout?: unknown }).stdout);
    if (!stdout) return fail(stderr, `solosteward ${command}: stdout must be a writable stream`);
    const parsed = (ctx as { parsed?: unknown }).parsed;
    if (!isRecord(parsed) || !Array.isArray(parsed.positionals) || !isRecord(parsed.values)) {
      return fail(stderr, `solosteward ${command}: invalid arguments`);
    }
    return {
      command,
      cmd: commandLabel((ctx as { cmd?: unknown }).cmd, command),
      stderr,
      stdout,
      ctx,
      positionals: parsed.positionals,
      values: parsed.values,
    };
  } catch (err) {
    if (isTypeError(err)) return fail(stderr, `solosteward ${command}: invalid arguments`);
    throw err;
  }
}

function requireHome(ctx: object, command: CommandName, stderr: Writer): string | number {
  let home: unknown;
  try {
    home = (ctx as { home?: unknown }).home;
  } catch (err) {
    if (isTypeError(err)) return fail(stderr, `solosteward ${command}: invalid context`);
    throw err;
  }
  if (typeof home !== 'string' || home.includes('\0') || home.trim() === '') {
    return fail(stderr, `solosteward ${command}: home must be a non-empty string without NUL (${quote(home)})`);
  }
  return home;
}

function requireDeps(ctx: object, command: CommandName, stderr: Writer): object | number {
  let deps: unknown;
  try {
    deps = (ctx as { deps?: unknown }).deps;
  } catch (err) {
    if (isTypeError(err)) return fail(stderr, `solosteward ${command}: invalid context`);
    throw err;
  }
  if (!isRecord(deps)) return fail(stderr, `solosteward ${command}: invalid context`);
  return deps;
}

function requireEnv(ctx: object, command: CommandName, stderr: Writer): object | number {
  let env: unknown;
  try {
    env = (ctx as { env?: unknown }).env;
  } catch (err) {
    if (isTypeError(err)) return fail(stderr, `solosteward ${command}: invalid context`);
    throw err;
  }
  if (env === null || typeof env !== 'object') return fail(stderr, `solosteward ${command}: invalid context`);
  return env;
}

function requireRuntime(
  io: CommandIo,
): { home: string; deps: object; env: object } | number {
  const home = requireHome(io.ctx, io.command, io.stderr);
  if (typeof home === 'number') return home;
  const deps = requireDeps(io.ctx, io.command, io.stderr);
  if (typeof deps === 'number') return deps;
  const env = requireEnv(io.ctx, io.command, io.stderr);
  if (typeof env === 'number') return env;
  return { home, deps, env };
}

function readNow(deps: object): (() => number) | undefined {
  const now = readOwn(deps, 'now');
  return typeof now === 'function' ? (now as () => number) : undefined;
}

function isAbortSignal(value: unknown): value is AbortSignal {
  try {
    if (!value || typeof value !== 'object') return false;
    const signal = value as { addEventListener?: unknown; removeEventListener?: unknown };
    return typeof signal.addEventListener === 'function' && typeof signal.removeEventListener === 'function';
  } catch {
    return false;
  }
}

function signalAborted(signal: AbortSignal): boolean {
  try {
    return Boolean(signal.aborted);
  } catch {
    return false;
  }
}

async function waitForStop(signal: AbortSignal | undefined): Promise<void> {
  if (signal && signalAborted(signal)) return;
  await new Promise<void>((resolveWait) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      process.off('SIGINT', onStop);
      process.off('SIGTERM', onStop);
      if (signal) {
        try {
          signal.removeEventListener('abort', onStop);
        } catch {
          // Malformed signals must not escape as TypeError.
        }
      }
      resolveWait();
    };
    const onStop = () => finish();
    process.once('SIGINT', onStop);
    process.once('SIGTERM', onStop);
    if (!signal) return;
    try {
      signal.addEventListener('abort', onStop, { once: true });
    } catch {
      finish();
    }
  });
}

async function resolveSupervisor(
  raw: unknown,
  cmd: string,
  stderr: Writer,
): Promise<{ ok: true; supervisor?: string } | { ok: false; code: number }> {
  if (raw !== undefined && typeof raw !== 'string') {
    return { ok: false, code: fail(stderr, `solosteward ${cmd}: --supervisor must be a string (${quote(raw)})`) };
  }
  if (typeof raw === 'string' && raw.includes('\0')) {
    return { ok: false, code: fail(stderr, `solosteward ${cmd}: --supervisor must not contain NUL`) };
  }
  return resolveSupervisorFlag(raw, cmd, stderr as NodeJS.WriteStream);
}

function rejectNonString(stderr: Writer, prefix: string, flag: string, raw: unknown): number | undefined {
  if (typeof raw === 'string') return undefined;
  return fail(stderr, `${prefix}: --${flag} must be a string (${quote(raw)})`);
}

function rejectNul(stderr: Writer, prefix: string, flag: string, raw: string): number | undefined {
  if (!raw.includes('\0')) return undefined;
  return fail(stderr, `${prefix}: --${flag} must not contain NUL`);
}

function optionalTrimmedFlag(
  stderr: Writer,
  prefix: string,
  flag: string,
  raw: unknown,
): { ok: true; value: string | undefined } | { ok: false; code: number } {
  if (raw === undefined) return { ok: true, value: undefined };
  const nonString = rejectNonString(stderr, prefix, flag, raw);
  if (nonString !== undefined) return { ok: false, code: nonString };
  const text = raw as string;
  const nul = rejectNul(stderr, prefix, flag, text);
  if (nul !== undefined) return { ok: false, code: nul };
  const trimmed = text.trim();
  if (!trimmed) return { ok: false, code: fail(stderr, `${prefix}: --${flag} must not be empty`) };
  return { ok: true, value: trimmed };
}

function parsePort(raw: unknown): number | undefined {
  if (typeof raw !== 'string' || !PORT_RE.test(raw)) return undefined;
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed < 0 || parsed > 65535) return undefined;
  return parsed;
}

function parseIssue(raw: unknown): number | undefined {
  if (typeof raw !== 'string' || !ISSUE_RE.test(raw)) return undefined;
  const issue = Number(raw);
  if (!Number.isSafeInteger(issue) || issue < 0) return undefined;
  return issue;
}

async function guarded(command: CommandName, ctx: unknown, run: (io: CommandIo) => Promise<number>): Promise<number> {
  const opened = openIo(command, ctx);
  if (typeof opened === 'number') return opened;
  try {
    return await run(opened);
  } catch (err) {
    if (!isTypeError(err)) throw err;
    return fail(opened.stderr, `solosteward ${command}: ${formatThrown(err)}`);
  }
}

export async function handleInbox(ctx: CliContext): Promise<number> {
  return guarded('inbox', ctx, runInbox);
}

async function runInbox(io: CommandIo): Promise<number> {
  const { stderr, stdout, positionals, values, cmd } = io;
  const sub = readIndex(positionals, 1);
  if (sub !== 'serve' && sub !== 'send' && sub !== 'list') {
    return fail(stderr, 'solosteward inbox: subcommand must be send, list, or serve');
  }
  if (positionals.length > 2) {
    return fail(
      stderr,
      `solosteward inbox ${sub}: unexpected positional argument ${quote(readIndex(positionals, 2))}`,
    );
  }

  const supFlag = await resolveSupervisor(readOwn(values, 'supervisor'), cmd, stderr);
  if (!supFlag.ok) return supFlag.code;

  if (sub === 'serve') return runInboxServe(io, supFlag.supervisor);
  if (sub === 'send') return runInboxSend(io, supFlag.supervisor);
  return runInboxList(io, supFlag.supervisor);
}

async function runInboxServe(io: CommandIo, supervisor: string | undefined): Promise<number> {
  const { stderr, stdout, values } = io;
  const prefix = 'solosteward inbox serve';
  let host = '127.0.0.1';
  if (readOwn(values, 'host') !== undefined) {
    const hostFlag = optionalTrimmedFlag(stderr, prefix, 'host', readOwn(values, 'host'));
    if (!hostFlag.ok) return hostFlag.code;
    host = hostFlag.value ?? host;
  }
  let port = 0;
  if (readOwn(values, 'port') !== undefined) {
    const rawPort = readOwn(values, 'port');
    const parsedPort = parsePort(rawPort);
    if (parsedPort === undefined) {
      return fail(stderr, `${prefix}: invalid --port ${quote(rawPort)}`);
    }
    port = parsedPort;
  }
  const rawSecret = readOwn(values, 'secret');
  let sharedSecret: string | undefined;
  if (rawSecret === undefined || rawSecret === 'env') {
    // resolved after runtime checks so a missing env is reported first
  } else {
    const nonString = rejectNonString(stderr, prefix, 'secret', rawSecret);
    if (nonString !== undefined) return nonString;
    const nul = rejectNul(stderr, prefix, 'secret', rawSecret as string);
    if (nul !== undefined) return nul;
    const trimmedSecret = (rawSecret as string).trim();
    if (!trimmedSecret) return fail(stderr, `${prefix}: --secret must not be empty`);
    sharedSecret = trimmedSecret;
  }

  const runtime = requireRuntime(io);
  if (typeof runtime === 'number') return runtime;
  const { home, deps, env } = runtime;
  if (rawSecret === undefined || rawSecret === 'env') {
    try {
      sharedSecret = readEnvString(env as NodeJS.ProcessEnv, 'SOLOSTEWARD_INBOX_SECRET', 'ROUNDTABLE_INBOX_SECRET') || undefined;
    } catch (err) {
      if (isTypeError(err)) return fail(stderr, `${prefix}: invalid context`);
      throw err;
    }
  }

  const signalRaw = readOwn(deps, 'abortSignal');
  if (signalRaw != null && !isAbortSignal(signalRaw)) {
    return fail(stderr, `${prefix}: abortSignal must be an AbortSignal (${quote(signalRaw)})`);
  }
  const readyHook = readOwn(deps, 'onInboxServerReady');
  if (readyHook !== undefined && typeof readyHook !== 'function') {
    return fail(stderr, `${prefix}: onInboxServerReady must be a function (${quote(readyHook)})`);
  }
  const signal = signalRaw == null ? undefined : signalRaw;

  const { startInboundWebhookServer } = await import('../inbox-ingest.ts');
  const server = await startInboundWebhookServer({
    home,
    ...(supervisor ? { supervisor } : {}),
    host,
    port,
    ['secret']: sharedSecret,
    now: readNow(deps),
  });
  try {
    stdout.write(`solosteward inbox: listening on ${server.url}\n`);
    if (typeof readyHook === 'function') await readyHook(server);
    if (!readOwn(deps, 'runOnce')) await waitForStop(signal);
  } finally {
    await server.close();
  }
  return 0;
}

async function runInboxSend(io: CommandIo, supervisor: string | undefined): Promise<number> {
  const { stderr, stdout, values } = io;
  const prefix = 'solosteward inbox send';
  const rawText = readOwn(values, 'text');
  if (typeof rawText !== 'string') {
    if (rawText === undefined) return fail(stderr, `${prefix}: --text is required`);
    return fail(stderr, `${prefix}: --text must be a string (${quote(rawText)})`);
  }
  if (rawText.includes('\0')) return fail(stderr, `${prefix}: --text must not contain NUL`);
  const text = rawText.trim();
  if (!text) return fail(stderr, `${prefix}: --text is required`);

  const optionalSendFlags = [
    ['channel', readOwn(values, 'channel')],
    ['sender', readOwn(values, 'sender')],
    ['external-id', readOwn(values, 'external-id')],
    ['slug', readOwn(values, 'slug')],
  ] as const;
  const sendFields: Record<string, string | undefined> = Object.create(null);
  for (const [flag, value] of optionalSendFlags) {
    const parsed = optionalTrimmedFlag(stderr, prefix, flag, value);
    if (!parsed.ok) return parsed.code;
    sendFields[flag] = parsed.value;
  }

  let issue: number | undefined;
  if (readOwn(values, 'issue') !== undefined) {
    const rawIssue = readOwn(values, 'issue');
    const parsedIssue = parseIssue(rawIssue);
    if (parsedIssue === undefined) {
      return fail(stderr, `${prefix}: --issue must be a non-negative integer (${quote(rawIssue)})`);
    }
    issue = parsedIssue;
  }

  const runtime = requireRuntime(io);
  if (typeof runtime === 'number') return runtime;
  const { ingestInboundMessage } = await import('../inbox-ingest.ts');
  const result = ingestInboundMessage(
    runtime.home,
    {
      text,
      channel: sendFields.channel,
      sender: sendFields.sender,
      externalId: sendFields['external-id'],
      issue,
      slug: sendFields.slug,
      ...(supervisor ? { supervisor } : {}),
    },
    { now: readNow(runtime.deps), ...(supervisor ? { supervisor } : {}) },
  );
  if (readOwn(values, 'json')) {
    stdout.write(`${JSON.stringify({ ...result.notice, deduplicated: result.deduplicated })}\n`);
  } else {
    const source = [result.notice.channel, result.notice.sender].filter(Boolean).join(':');
    const sourceLabel = source ? ` [${source}]` : '';
    const state = result.deduplicated ? 'deduplicated' : 'enqueued';
    stdout.write(`${result.notice.id} (${state})${sourceLabel} ${result.notice.reason ?? ''}\n`);
  }
  return 0;
}

async function runInboxList(io: CommandIo, supervisor: string | undefined): Promise<number> {
  const runtime = requireRuntime(io);
  if (typeof runtime === 'number') return runtime;
  const { openSupervisorInbox } = await import('../supervisor-inbox.ts');
  const inbox = openSupervisorInbox(runtime.home, {
    now: readNow(runtime.deps),
    ...(supervisor ? { supervisor } : {}),
  });
  const entries = inbox.list(readOwn(io.values, 'pending') ? { status: 'pending' } : {});
  if (readOwn(io.values, 'json')) {
    io.stdout.write(`${JSON.stringify(entries)}\n`);
    return 0;
  }
  if (!entries.length) {
    io.stdout.write('inbox: empty\n');
    return 0;
  }
  for (const entry of entries) {
    const source = [entry.channel, entry.sender].filter(Boolean).join(':');
    const sourceLabel = source ? ` [${source}]` : '';
    const body = entry.reason ?? entry.title ?? '';
    io.stdout.write(`${entry.id} ${entry.status} ${entry.kind}${sourceLabel} #${entry.issue} ${body}`.trimEnd() + '\n');
  }
  return 0;
}

export async function handleOutbox(ctx: CliContext): Promise<number> {
  return guarded('outbox', ctx, runOutbox);
}

async function runOutbox(io: CommandIo): Promise<number> {
  const { stderr, positionals, values, cmd } = io;
  const sub = readIndex(positionals, 1);
  if (sub !== 'list' && sub !== 'flush') {
    return fail(stderr, 'solosteward outbox: subcommand must be list or flush');
  }
  if (positionals.length > 2) {
    return fail(
      stderr,
      `solosteward outbox ${sub}: unexpected positional argument ${quote(readIndex(positionals, 2))}`,
    );
  }

  const supFlag = await resolveSupervisor(readOwn(values, 'supervisor'), cmd, stderr);
  if (!supFlag.ok) return supFlag.code;

  const prefix = `solosteward outbox ${sub}`;
  let channel: string | undefined;
  if (readOwn(values, 'channel') !== undefined) {
    const channelFlag = optionalTrimmedFlag(stderr, prefix, 'channel', readOwn(values, 'channel'));
    if (!channelFlag.ok) return channelFlag.code;
    channel = channelFlag.value;
  }

  if (sub === 'list') {
    const statusFlag = parseOutboxStatus(stderr, readOwn(values, 'status'));
    if (typeof statusFlag === 'number') return statusFlag;
    const runtime = requireRuntime(io);
    if (typeof runtime === 'number') return runtime;
    return listOutbox(io, runtime, supFlag.supervisor, channel, statusFlag);
  }

  if (readOwn(values, 'status') !== undefined) {
    return fail(stderr, 'solosteward outbox flush: --status is not supported for flush');
  }
  const runtime = requireRuntime(io);
  if (typeof runtime === 'number') return runtime;
  const fetchImpl = readOwn(runtime.deps, 'fetch');
  if (fetchImpl !== undefined && typeof fetchImpl !== 'function') {
    return fail(stderr, `${prefix}: fetch must be a function (${quote(fetchImpl)})`);
  }
  return flushOutbox(io, runtime, supFlag.supervisor, channel, fetchImpl);
}

function parseOutboxStatus(
  stderr: Writer,
  raw: unknown,
): 'pending' | 'delivered' | 'dead_letter' | undefined | number {
  if (raw === undefined) return undefined;
  if (typeof raw !== 'string') {
    return fail(
      stderr,
      `solosteward outbox list: invalid --status ${quote(raw)} (expected pending, delivered, or dead_letter)`,
    );
  }
  if (raw.includes('\0')) return fail(stderr, 'solosteward outbox list: --status must not contain NUL');
  const trimmed = raw.trim();
  if (!OUTBOX_STATUSES.has(trimmed)) {
    return fail(
      stderr,
      `solosteward outbox list: invalid --status ${quote(raw)} (expected pending, delivered, or dead_letter)`,
    );
  }
  return trimmed as 'pending' | 'delivered' | 'dead_letter';
}

async function listOutbox(
  io: CommandIo,
  runtime: { home: string; deps: object },
  supervisor: string | undefined,
  channel: string | undefined,
  status: 'pending' | 'delivered' | 'dead_letter' | undefined,
): Promise<number> {
  const { openOutbox, outboxPath } = await import('../outbox.ts');
  const outbox = openOutbox(outboxPath(runtime.home, supervisor), {
    now: readNow(runtime.deps),
    ...(supervisor ? { supervisor } : {}),
  });
  const entries = outbox.list({
    ...(status ? { status } : {}),
    ...(channel ? { channel } : {}),
  });
  if (readOwn(io.values, 'json')) {
    io.stdout.write(`${JSON.stringify(entries)}\n`);
    return 0;
  }
  if (!entries.length) {
    io.stdout.write('outbox: empty\n');
    return 0;
  }
  for (const entry of entries) {
    const errorLabel = entry.lastError ? ` error=${entry.lastError}` : '';
    io.stdout.write(
      `${entry.id} ${entry.status} [${entry.channel}] ${entry.kind} attempts=${entry.attempts}${errorLabel}\n`,
    );
  }
  return 0;
}

async function flushOutbox(
  io: CommandIo,
  runtime: { home: string; deps: object; env: object },
  supervisor: string | undefined,
  channel: string | undefined,
  fetchImpl: unknown,
): Promise<number> {
  const { loadWebhookAdapters, openOutbox, outboxPath } = await import('../outbox.ts');
  const outbox = openOutbox(outboxPath(runtime.home, supervisor), {
    now: readNow(runtime.deps),
    ...(supervisor ? { supervisor } : {}),
  });
  const adapters = await loadWebhookAdapters(runtime.home, runtime.env as NodeJS.ProcessEnv, {
    ...(typeof fetchImpl === 'function' ? { fetch: fetchImpl as WebhookFetch } : {}),
    ...(supervisor ? { supervisor } : {}),
  });
  const resolvedAdapters: Record<string, (typeof adapters)[string]> = Object.assign(Object.create(null), adapters);
  if (Object.hasOwn(adapters, 'default') && adapters.default) {
    for (const entry of outbox.pending(channel)) {
      if (!Object.hasOwn(resolvedAdapters, entry.channel)) {
        resolvedAdapters[entry.channel] = adapters.default;
      }
    }
  }
  const result = await outbox.flush(resolvedAdapters, {
    now: readNow(runtime.deps),
    ...(channel ? { channel } : {}),
  });
  if (readOwn(io.values, 'json')) {
    io.stdout.write(`${JSON.stringify(result)}\n`);
    return 0;
  }
  io.stdout.write(
    `outbox flush: delivered=${result.delivered.length} retried=${result.retried.length} dead_lettered=${result.deadLettered.length} skipped=${result.skipped.length}\n`,
  );
  return 0;
}
