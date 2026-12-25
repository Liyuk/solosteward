/** Harness adapters. Model ids are opaque strings. Vendor rules live in repo config, not here. */
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';

import type { RoleName, Settings } from './pipeline.ts';
import { createAdapter, ROLE_RESULT_CONTRACT, roleResultSchema, validateRoleResult } from './pipeline.ts';
import { CAPTURE_STDIO, closeChildStdin, type AdapterNativeRunner, type ProcessSpawn, type ProcessSpawnOptions, type RoleResult } from './types.ts';
import type { RoleConfig } from './project-config.ts';
import { clipRedacted } from './redact.ts';

export type TokenUse = {
  input: number;
  output: number;
  thinking: number;
  cacheRead: number;
  total: number;
};

export type UsageProbe = {
  fiveHourRemaining: number | null;
  weeklyRemaining: number | null;
  fiveHourReset: string | null;
  weeklyReset: string | null;
};

export type HarnessRequest = {
  role: string;
  prompt: string;
  worktree: string;
  write: boolean;
  model: string;
  effort?: string;
  timeoutSec: number;
};

export type HarnessOutcome = {
  result: RoleResult;
  retryable: boolean;
  tokens: TokenUse;
  effectiveHarness?: string;
  effectiveModel?: string;
};

export type FallbackCandidate = {
  adapter: HarnessAdapter;
  harness?: string;
  model: string;
  effort?: string;
};

export type FallbackSwitch = {
  fromHarness: string;
  fromModel: string;
  toHarness: string;
  toModel: string;
  reason: string;
};

export type SessionTurnRequest = {
  sessionId?: string;
  resume?: boolean;
  prompt: string;
  worktree: string;
  write: boolean;
  model: string;
  effort?: string;
  timeoutSec: number;
  role?: string;
};

export type SessionTurnOutcome = {
  ok: boolean;
  sessionId: string | null;
  text: string;
  retryable: boolean;
  timedOut: boolean;
  tokens: TokenUse;
  error?: string;
};

export type HarnessAdapter = {
  name: string;
  supportsJsonSchema: boolean;
  run(request: HarnessRequest): Promise<HarnessOutcome>;
  runSession?(request: SessionTurnRequest): Promise<SessionTurnOutcome>;
  usage?(): Promise<UsageProbe | null>;
};

export { ROLE_RESULT_CONTRACT };

const ZERO_TOKENS: TokenUse = { input: 0, output: 0, thinking: 0, cacheRead: 0, total: 0 };

export function emptyTokens(): TokenUse {
  return { ...ZERO_TOKENS };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return isRecord(value) ? value : null;
}

function own(record: object, key: string): unknown {
  try {
    if (!Object.hasOwn(record, key)) return undefined;
    return (record as Record<string, unknown>)[key];
  } catch {
    return undefined;
  }
}

function firstOwn(record: object, keys: readonly string[]): unknown {
  for (const key of keys) {
    if (!Object.hasOwn(record, key)) continue;
    const value = own(record, key);
    if (value !== undefined) return value;
  }
  return undefined;
}

function num(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0;
}

function addTokens(...values: number[]): number {
  let sum = 0;
  for (const value of values) {
    if (!Number.isFinite(value) || value <= 0) continue;
    sum += value;
    if (!Number.isFinite(sum)) return 0;
  }
  return sum;
}

function textOrEmpty(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

function errorText(err: unknown): string {
  try {
    if (typeof err === 'string') return err.includes('\0') ? 'error' : err;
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
      return typeof message === 'string' && message.length > 0 ? message : 'Error';
    }
    return Object.prototype.toString.call(err);
  } catch {
    return 'unknown error';
  }
}

function isUnexpectedThrow(err: unknown): boolean {
  if (err == null || typeof err !== 'object') return true;
  try {
    if (err instanceof TypeError || err instanceof RangeError) return true;
    return !(err instanceof Error);
  } catch {
    return true;
  }
}

function percentOrNull(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > 100) return null;
  return value;
}

/** +Infinity is the unset-minimum sentinel used by lane quota checks. */
function limitOrNull(value: unknown): number | null {
  if (value === Number.POSITIVE_INFINITY) return value;
  return percentOrNull(value);
}

function finiteNow(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function resetIso(value: unknown): string | null {
  if (typeof value !== 'string' || !value.trim() || value.includes('\0')) return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? value : null;
}

function isEnvRecord(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  if (ArrayBuffer.isView(value)) return false;
  if (
    value instanceof Map
    || value instanceof Set
    || value instanceof WeakMap
    || value instanceof WeakSet
    || value instanceof Date
    || value instanceof RegExp
  ) return false;
  return true;
}

function assertEnv(value: unknown): NodeJS.ProcessEnv {
  if (!isEnvRecord(value)) throw new Error('env must be a plain object');
  let keys: string[];
  try {
    keys = Object.keys(value);
  } catch {
    throw new Error('env is malformed');
  }
  for (const key of keys) {
    if (key.includes('\0')) throw new Error('env keys must not contain NUL bytes');
    const entry = own(value, key);
    if (entry === undefined) continue;
    if (typeof entry !== 'string' || entry.includes('\0')) {
      throw new Error(`env.${key} must be a string without NUL bytes`);
    }
  }
  return value as NodeJS.ProcessEnv;
}

function optionalCleanString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  if (!value.trim() || value.includes('\0') || /[\r\n]/.test(value)) return undefined;
  return value;
}

function requireCleanString(value: unknown, label: string): string {
  if (typeof value !== 'string' || value.trim() === '' || value.includes('\0')) {
    throw new Error(`${label} must be a non-blank string without NUL bytes`);
  }
  return value;
}

export function tokensFromUsage(value: unknown): TokenUse {
  const rec = asRecord(value);
  if (!rec) return emptyTokens();
  const input = num(firstOwn(rec, ['input_tokens', 'input']));
  const output = num(firstOwn(rec, ['output_tokens', 'output']));
  const thinking = num(firstOwn(rec, ['thinking_tokens', 'thinking']));
  const cacheRead = num(firstOwn(rec, [
    'cache_read_tokens',
    'cache_read_input_tokens',
    'cached_input_tokens',
    'cached_tokens',
    'cacheRead',
  ]));
  const total = num(firstOwn(rec, ['total_tokens', 'total'])) || addTokens(input, output, thinking);
  return { input, output, thinking, cacheRead, total };
}

/** Estimate conversation context size in tokens from a turn's token usage. */
export function contextTokensFromUsage(tokens?: TokenUse | null): number {
  const rec = asRecord(tokens);
  if (!rec) return 0;
  const sumWithCache = addTokens(
    num(own(rec, 'input')),
    num(own(rec, 'cacheRead')),
    num(own(rec, 'output')),
    num(own(rec, 'thinking')),
  );
  return Math.max(num(own(rec, 'total')), sumWithCache);
}

export function roleUsage(tokens: TokenUse | null | undefined, parseOk: boolean): NonNullable<RoleResult['usage']> {
  const rec = asRecord(tokens);
  return {
    input: num(rec ? own(rec, 'input') : undefined),
    output: num(rec ? own(rec, 'output') : undefined),
    parseOk: parseOk === true,
  };
}

function bare(status: RoleResult['status'], detail: string): RoleResult {
  return {
    runId: randomUUID(),
    status,
    verdict: null,
    head: null,
    artifacts: [],
    evidence: detail ? [clipRedacted(detail, 500)] : [],
    usage: null,
  };
}

/** A line `AGY_ERROR:` may carry retryable=true or a JSON object with retryable. */
export function agyErrorRetryable(stderr: unknown): boolean {
  const text = textOrEmpty(stderr);
  if (!text) return false;
  for (const line of text.split(/\r?\n/)) {
    if (!line.startsWith('AGY_ERROR:')) continue;
    const rest = line.slice('AGY_ERROR:'.length).trim();
    if (/retryable["']?\s*[:=]\s*true/i.test(rest)) return true;
    try {
      const parsed = JSON.parse(rest) as unknown;
      if (isRecord(parsed) && own(parsed, 'retryable') === true) return true;
    } catch { /* not json */ }
  }
  return false;
}

export function isTransientModelMiss(text: unknown): boolean {
  return typeof text === 'string' && /model[^\n]{0,80}not found|unknown model|model_not_found|no such model/i.test(text);
}

export function isQuotaExhausted(text: unknown): boolean {
  return typeof text === 'string' && /quota[\s_-]*(?:exceeded|exhausted|depleted|limit)|insufficient_quota|rate[\s_-]*limit|too many requests|\b429\b|resource_exhausted|usage[\s_-]*limit|overloaded|credit balance is too low/i.test(text);
}

function parseJsonObjectAt(text: string, start: number): { rec: Record<string, unknown>; end: number } | null {
  if (text[start] !== '{') return null;
  let depth = 0;
  let inStr = false;
  let esc = false;
  for (let i = start; i < text.length; i += 1) {
    const ch = text[i];
    if (inStr) {
      if (esc) { esc = false; continue; }
      if (ch === '\\') { esc = true; continue; }
      if (ch === '"') inStr = false;
      continue;
    }
    if (ch === '"') { inStr = true; continue; }
    if (ch === '{') depth += 1;
    else if (ch === '}') {
      depth -= 1;
      if (depth === 0) {
        try {
          const rec = asRecord(JSON.parse(text.slice(start, i + 1)) as unknown);
          return rec ? { rec, end: i } : null;
        } catch {
          return null;
        }
      }
    }
  }
  return null;
}

/** Collect JSON objects from stdout. A whole-document object is returned alone so nested fields stay nested. */
function extractJsonObjects(text: string): Record<string, unknown>[] {
  const trimmed = text.trim();
  if (!trimmed) return [];
  try {
    const rec = asRecord(JSON.parse(trimmed) as unknown);
    if (rec) return [rec];
  } catch { /* scan embedded objects */ }
  const out: Record<string, unknown>[] = [];
  let i = 0;
  while (i < trimmed.length) {
    const start = trimmed.indexOf('{', i);
    if (start < 0) break;
    const parsed = parseJsonObjectAt(trimmed, start);
    if (parsed) {
      out.push(parsed.rec);
      i = parsed.end + 1;
    } else {
      i = start + 1;
    }
  }
  return out;
}

function hasMarkdownFence(text: string): boolean {
  return /```/.test(text);
}

const SESSION_ENVELOPE_KEYS = [
  'response',
  'text',
  'result',
  'message',
  'error',
  'is_error',
  'session_id',
  'sessionId',
  'conversation_id',
  'conversationId',
  'usage',
  'stats',
  'structured_output',
  'structuredOutput',
  'status',
] as const;

function isSessionEnvelope(rec: Record<string, unknown>): boolean {
  return SESSION_ENVELOPE_KEYS.some((key) => Object.hasOwn(rec, key));
}

function ownString(record: object, key: string): string {
  const value = own(record, key);
  return typeof value === 'string' ? value : '';
}

function responseTextOf(record: object): string {
  return ownString(record, 'response') || ownString(record, 'text') || ownString(record, 'result');
}

function isHarnessEnvelope(rec: Record<string, unknown>): boolean {
  if (validateRoleResult(rec)) return true;
  if (asRecord(own(rec, 'structured_output')) || asRecord(own(rec, 'structuredOutput'))) return true;
  if (responseTextOf(rec)) return true;
  if (ownString(rec, 'error') || own(rec, 'is_error') === true) return true;
  const statusText = ownString(rec, 'status').toUpperCase();
  return statusText === 'ERROR' || statusText === 'SUCCESS';
}

function roleResultFromRecord(direct: Record<string, unknown>): RoleResult | null {
  const structured = asRecord(own(direct, 'structured_output')) ?? asRecord(own(direct, 'structuredOutput'));
  const responseText = responseTextOf(direct);
  const candidate = (structured && validateRoleResult(structured) ? structured : null)
    ?? (validateRoleResult(direct) ? direct : null)
    ?? (() => {
      const nested = responseText
        ? extractJsonObjects(responseText).find((obj) => validateRoleResult(obj)) ?? null
        : null;
      return nested;
    })();
  return candidate && validateRoleResult(candidate) ? candidate : null;
}

function evidenceBlob(evidence: unknown): string {
  if (!Array.isArray(evidence)) return '';
  return evidence.filter((item): item is string => typeof item === 'string').join('\n');
}

function harnessOutcomeFromRecord(
  direct: Record<string, unknown>,
  stderr: string,
  retryableFlag: boolean,
): HarnessOutcome {
  const envelopeTokens = tokensFromUsage(own(direct, 'usage'));
  const responseText = responseTextOf(direct);
  const candidate = roleResultFromRecord(direct);
  const statusText = ownString(direct, 'status');
  const failed = statusText.toUpperCase() === 'ERROR' || own(direct, 'is_error') === true;
  const errorTextValue = ownString(direct, 'error');
  if (!candidate) {
    const detail = errorTextValue || responseText || stderr || 'harness reply missed RoleResult';
    const retryable = retryableFlag || isTransientModelMiss(detail) || isQuotaExhausted(detail);
    return { result: bare('error', detail), retryable, tokens: envelopeTokens };
  }
  const result: RoleResult = { ...candidate, runId: randomUUID() };
  if (result.usage == null && (envelopeTokens.input || envelopeTokens.output || envelopeTokens.total)) {
    result.usage = roleUsage(envelopeTokens, true);
  }
  const usageInput = result.usage ? num(result.usage.input) : 0;
  const usageOutput = result.usage ? num(result.usage.output) : 0;
  const tokens = result.usage
    ? { ...envelopeTokens, input: usageInput, output: usageOutput, total: envelopeTokens.total || addTokens(usageInput, usageOutput) }
    : envelopeTokens;
  if (failed && result.status === 'ok') result.status = 'error';
  const blob = `${stderr}\n${errorTextValue}\n${evidenceBlob(result.evidence)}`;
  const retryable = retryableFlag || isTransientModelMiss(blob) || isQuotaExhausted(blob);
  return { result, retryable, tokens };
}

export function parseHarnessStdout(stdout: unknown, stderr: unknown): HarnessOutcome {
  const out = textOrEmpty(stdout);
  const err = textOrEmpty(stderr);
  const retryableFlag = agyErrorRetryable(err);
  const objects = extractJsonObjects(out);
  if (!objects.length) {
    const detail = err || out || 'empty harness output';
    return { result: bare('error', detail), retryable: retryableFlag || isQuotaExhausted(detail), tokens: emptyTokens() };
  }
  for (const direct of objects) {
    if (roleResultFromRecord(direct)) return harnessOutcomeFromRecord(direct, err, retryableFlag);
  }
  for (const direct of objects) {
    if (isHarnessEnvelope(direct)) return harnessOutcomeFromRecord(direct, err, retryableFlag);
  }
  return harnessOutcomeFromRecord(objects[0], err, retryableFlag);
}

function firstString(rec: Record<string, unknown>, keys: string[]): string | null {
  for (const key of keys) {
    const val = own(rec, key);
    if (typeof val === 'string' && val.trim() && !val.includes('\0')) return val.trim();
  }
  return null;
}

function extractSessionEnvelope(stdout: string): Record<string, unknown> | null {
  const trimmed = stdout.trim();
  if (!trimmed) return null;
  try {
    const whole = asRecord(JSON.parse(trimmed) as unknown);
    if (whole) return isSessionEnvelope(whole) ? whole : null;
  } catch { /* not a whole-document JSON envelope */ }
  // Markdown replies may embed fenced JSON (directives, examples). That JSON is
  // not a CLI session envelope, so keep the full stdout as the turn text.
  if (hasMarkdownFence(trimmed)) return null;
  return extractJsonObjects(trimmed).find((obj) => isSessionEnvelope(obj)) ?? null;
}

function fallbackSession(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed || trimmed.includes('\0')) return null;
  return trimmed;
}

function exitCodeOf(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : 1;
}

/** Parse natural-language session turn output from a harness CLI. */
export function parseSessionStdout(
  stdout: unknown,
  stderr: unknown,
  fallbackSessionId?: unknown,
  exitCode: unknown = 0,
): SessionTurnOutcome {
  const out = textOrEmpty(stdout);
  const err = textOrEmpty(stderr);
  const code = exitCodeOf(exitCode);
  const retryableFlag = agyErrorRetryable(err);
  const direct = extractSessionEnvelope(out);
  const fallbackId = fallbackSession(fallbackSessionId);
  if (!direct) {
    const trimmed = out.trim();
    if (code === 0 && trimmed) {
      return {
        ok: true,
        sessionId: fallbackId,
        text: trimmed,
        retryable: false,
        timedOut: false,
        tokens: emptyTokens(),
      };
    }
    const detail = err || out || 'empty harness output';
    return {
      ok: false,
      sessionId: fallbackId,
      text: '',
      retryable: retryableFlag || isTransientModelMiss(detail) || isQuotaExhausted(detail),
      timedOut: false,
      tokens: emptyTokens(),
      error: clipRedacted(detail, 500),
    };
  }
  const tokens = tokensFromUsage(own(direct, 'usage'));
  const sessionId = firstString(direct, ['session_id', 'sessionId', 'conversation_id', 'conversationId']) ?? fallbackId;
  const text = firstString(direct, ['response', 'text', 'result', 'message']) ?? '';
  const statusText = ownString(direct, 'status');
  const failed = statusText.toUpperCase() === 'ERROR' || own(direct, 'is_error') === true || (code !== 0 && !text);
  if (failed) {
    const detail = ownString(direct, 'error') || text || err || 'session turn failed';
    return {
      ok: false,
      sessionId,
      text,
      retryable: retryableFlag || isTransientModelMiss(detail) || isQuotaExhausted(detail),
      timedOut: false,
      tokens,
      error: clipRedacted(detail, 500),
    };
  }
  return {
    ok: true,
    sessionId,
    text,
    retryable: false,
    timedOut: false,
    tokens,
  };
}

export function parseAgyUsage(text: unknown): UsageProbe {
  const probe: UsageProbe = {
    fiveHourRemaining: null,
    weeklyRemaining: null,
    fiveHourReset: null,
    weeklyReset: null,
  };
  if (typeof text !== 'string' || !text.trim()) return probe;
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const parts = line.split('\t');
    if (parts.length < 3) continue;
    const label = parts[1] ?? '';
    const rawPercent = (parts[2] ?? '').replace('%', '').trim();
    if (!rawPercent) continue;
    const percent = Number(rawPercent);
    if (!Number.isFinite(percent) || percent < 0 || percent > 100) continue;
    const reset = resetIso((parts[3] ?? '').trim());
    if (/five hour/i.test(label)) {
      probe.fiveHourRemaining = percent;
      probe.fiveHourReset = reset;
    } else if (/weekly/i.test(label)) {
      probe.weeklyRemaining = percent;
      probe.weeklyReset = reset;
    }
  }
  return probe;
}

export function quotaDecision(
  probe: unknown,
  limits: unknown,
  now: unknown,
): { pause: boolean; until: string | null; reason: string | null } {
  const probeRec = asRecord(probe);
  if (!probeRec) return { pause: false, until: null, reason: null };
  const limitRec = asRecord(limits);
  const fiveHourMin = limitOrNull(limitRec ? own(limitRec, 'fiveHourMin') : undefined);
  const weeklyMin = limitOrNull(limitRec ? own(limitRec, 'weeklyMin') : undefined);
  const fiveHourRemaining = percentOrNull(own(probeRec, 'fiveHourRemaining'));
  const weeklyRemaining = percentOrNull(own(probeRec, 'weeklyRemaining'));
  const reasons: string[] = [];
  let until: string | null = null;
  let untilMs = Number.NEGATIVE_INFINITY;
  const later = (iso: string | null) => {
    if (!iso) return;
    const ms = Date.parse(iso);
    if (!Number.isFinite(ms)) return;
    if (ms > untilMs) {
      untilMs = ms;
      until = iso;
    }
  };
  if (fiveHourRemaining != null && fiveHourMin != null && fiveHourRemaining < fiveHourMin) {
    reasons.push(`five-hour remaining ${fiveHourRemaining}% < ${fiveHourMin}%`);
    later(resetIso(own(probeRec, 'fiveHourReset')));
  }
  if (weeklyRemaining != null && weeklyMin != null && weeklyRemaining < weeklyMin) {
    reasons.push(`weekly remaining ${weeklyRemaining}% < ${weeklyMin}%`);
    later(resetIso(own(probeRec, 'weeklyReset')));
  }
  if (!reasons.length) return { pause: false, until: null, reason: null };
  const nowMs = finiteNow(now);
  if (until && nowMs != null && untilMs <= nowMs) until = null;
  return { pause: true, until, reason: reasons.join('; ') };
}

function replacementValue(vars: object, key: string): string {
  if (!Object.hasOwn(vars, key)) return '';
  const value = own(vars, key);
  return typeof value === 'string' && !value.includes('\0') ? value : '';
}

export function splitCommand(template: unknown, vars: unknown): string[] {
  if (typeof template !== 'string' || template.includes('\0')) return [];
  const rec = asRecord(vars);
  const replaced = rec
    ? template.replace(/\{(\w+)\}/g, (_, key: string) => replacementValue(rec, key))
    : template.replace(/\{(\w+)\}/g, () => '');
  const args: string[] = [];
  const re = /"([^"]*)"|'([^']*)'|(\S+)/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(replaced))) args.push(match[1] ?? match[2] ?? match[3] ?? '');
  return args.filter((part) => part !== '' && !part.includes('\0'));
}

export type Collected = { code: number; stdout: string; stderr: string };

const MAX_TIMEOUT_MS = 2_147_483_647;

function clampTimeoutMs(timeoutSec: unknown): number {
  if (typeof timeoutSec !== 'number') return 1000;
  if (!Number.isFinite(timeoutSec)) return timeoutSec > 0 ? MAX_TIMEOUT_MS : 1000;
  if (timeoutSec <= 0) return 1000;
  return Math.min(MAX_TIMEOUT_MS, Math.max(1000, timeoutSec * 1000));
}

function chunkText(chunk: unknown): string {
  try {
    if (typeof chunk === 'string') return chunk;
    if (typeof Buffer !== 'undefined' && Buffer.isBuffer(chunk)) return chunk.toString();
    if (chunk instanceof Uint8Array) return Buffer.from(chunk).toString();
  } catch {
    return '';
  }
  return '';
}

function isChild(value: unknown): value is {
  on: (event: string, listener: (...args: unknown[]) => void) => void;
  stdout?: unknown;
  stderr?: unknown;
  kill?: (signal?: NodeJS.Signals) => void;
  stdin?: { end(): void } | null;
} {
  if (value === null || (typeof value !== 'object' && typeof value !== 'function')) return false;
  return typeof (value as { on?: unknown }).on === 'function';
}

function listen(emitter: unknown, event: string, listener: (...args: unknown[]) => void): void {
  if (emitter === null || (typeof emitter !== 'object' && typeof emitter !== 'function')) return;
  const on = (emitter as { on?: unknown }).on;
  if (typeof on !== 'function') return;
  try {
    on.call(emitter, event, listener);
  } catch {
    /* malformed emitter */
  }
}

function normalizeSpawnOptions(options: unknown): ProcessSpawnOptions {
  const rec = asRecord(options);
  const out: ProcessSpawnOptions = { stdio: CAPTURE_STDIO };
  if (!rec) return out;
  const cwd = own(rec, 'cwd');
  if (typeof cwd === 'string' && cwd.length > 0 && !cwd.includes('\0')) out.cwd = cwd;
  const env = own(rec, 'env');
  if (env !== undefined) {
    try {
      out.env = assertEnv(env);
    } catch {
      /* drop malformed env rather than throwing from collect */
    }
  }
  const stdio = own(rec, 'stdio');
  if (stdio === 'ignore' || stdio === 'pipe' || stdio === 'inherit' || Array.isArray(stdio)) out.stdio = stdio;
  return out;
}

export function collect(spawn: unknown, command: unknown, args: unknown, options: unknown, timeoutSec: unknown): Promise<Collected> {
  return new Promise((resolve) => {
    let stdout = '';
    let stderr = '';
    let settled = false;
    const finish = (code: unknown) => {
      if (settled) return;
      settled = true;
      const normalized = typeof code === 'number' && Number.isFinite(code) ? code : 1;
      resolve({ code: normalized, stdout, stderr });
    };
    const fail = (detail: string) => {
      stderr += detail;
      finish(1);
    };
    try {
      if (typeof spawn !== 'function') {
        fail('spawn must be a function');
        return;
      }
      if (typeof command !== 'string' || command.trim() === '' || command.includes('\0')) {
        fail('command must be a non-empty string without NUL');
        return;
      }
      if (!Array.isArray(args) || args.some((arg) => typeof arg !== 'string' || arg.includes('\0'))) {
        fail('args must be an array of strings without NUL');
        return;
      }
      const spawnOptions = normalizeSpawnOptions(options);
      let child: unknown;
      try {
        child = spawn(command, args, spawnOptions);
      } catch (err) {
        fail(errorText(err));
        return;
      }
      if (!isChild(child)) {
        fail('spawn returned a malformed child');
        return;
      }
      try { closeChildStdin(child as Parameters<typeof closeChildStdin>[0]); } catch (err) { stderr += errorText(err); }
      const timer = setTimeout(() => {
        stderr += '\nsolosteward: harness timed out';
        try {
          if (typeof child.kill === 'function') child.kill('SIGKILL');
        } catch { /* already gone */ }
        finish(124);
      }, clampTimeoutMs(timeoutSec));
      const clear = () => { clearTimeout(timer); };
      listen(child.stdout, 'data', (chunk) => { stdout += chunkText(chunk); });
      listen(child.stderr, 'data', (chunk) => { stderr += chunkText(chunk); });
      listen(child, 'error', (err) => {
        clear();
        stderr += errorText(err);
        finish(1);
      });
      listen(child, 'close', (code) => {
        clear();
        finish(code ?? 1);
      });
    } catch (err) {
      fail(errorText(err));
    }
  });
}

function outcomeStatus(outcome: HarnessOutcome): string {
  const result = asRecord(outcome?.result);
  const status = result ? own(result, 'status') : undefined;
  return typeof status === 'string' ? status : '';
}

function shouldRetry(outcome: HarnessOutcome): boolean {
  const result = asRecord(outcome?.result);
  const blob = `${evidenceBlob(result ? own(result, 'evidence') : undefined)}\n${outcomeStatus(outcome)}`;
  return outcome?.retryable === true || isTransientModelMiss(blob) || isQuotaExhausted(blob);
}

export function shouldRetrySession(outcome: unknown): boolean {
  const rec = asRecord(outcome);
  if (!rec) return false;
  if (own(rec, 'ok') === true) return false;
  if (own(rec, 'retryable') === true) return true;
  const detail = own(rec, 'error');
  return isTransientModelMiss(detail) || isQuotaExhausted(detail);
}

function outcomeReason(outcome: HarnessOutcome): string {
  const result = asRecord(outcome?.result);
  const evidence = evidenceBlob(result ? own(result, 'evidence') : undefined).replaceAll('\n', '; ');
  return evidence || outcomeStatus(outcome) || 'error';
}

function failedOutcome(detail: string, retryable = false): HarnessOutcome {
  return { result: bare('error', detail), retryable, tokens: emptyTokens() };
}

function coerceOutcome(value: unknown): HarnessOutcome {
  const rec = asRecord(value);
  // Keep non-object tokens intact. Downstream treats a missing token record as
  // "no usage", which is different from a measured zero.
  if (!rec || !isRecord(own(rec, 'result'))) return failedOutcome('malformed harness outcome');
  return rec as unknown as HarnessOutcome;
}

async function invokeRun(run: unknown, request: HarnessRequest): Promise<HarnessOutcome> {
  if (typeof run !== 'function') return failedOutcome('harness adapter is missing run');
  try {
    return coerceOutcome(await run(request));
  } catch (err) {
    if (!isUnexpectedThrow(err)) throw err;
    const detail = errorText(err);
    return failedOutcome(detail, isTransientModelMiss(detail) || isQuotaExhausted(detail));
  }
}

function policyString(policy: object, key: string): string | undefined {
  return optionalCleanString(own(policy, key));
}

function readPolicyRequest(request: unknown): { ok: true; value: HarnessRequest } | { ok: false; error: string } {
  const rec = asRecord(request);
  if (!rec) return { ok: false, error: 'harness request must be an object' };
  const prompt = own(rec, 'prompt');
  if (typeof prompt !== 'string' || prompt.includes('\0')) return { ok: false, error: 'prompt must be a string without NUL' };
  const model = own(rec, 'model');
  if (typeof model !== 'string' || model.includes('\0')) return { ok: false, error: 'model must be a string without NUL' };
  const worktree = own(rec, 'worktree');
  if (typeof worktree !== 'string' || worktree.trim() === '' || worktree.includes('\0')) {
    return { ok: false, error: 'worktree must be a non-blank string without NUL' };
  }
  const timeoutSec = own(rec, 'timeoutSec');
  if (typeof timeoutSec !== 'number' || !Number.isFinite(timeoutSec)) {
    return { ok: false, error: 'timeoutSec must be a finite number' };
  }
  const roleRaw = own(rec, 'role');
  if (roleRaw != null && roleRaw !== '' && (typeof roleRaw !== 'string' || roleRaw.includes('\0'))) {
    return { ok: false, error: 'role must be a string without NUL' };
  }
  const effortRaw = own(rec, 'effort');
  if (effortRaw != null && effortRaw !== '' && (typeof effortRaw !== 'string' || effortRaw.includes('\0'))) {
    return { ok: false, error: 'effort must be a string without NUL' };
  }
  const role = typeof roleRaw === 'string' && roleRaw.trim() ? roleRaw : 'implementer';
  const effort = typeof effortRaw === 'string' && effortRaw.trim() && !effortRaw.includes('\0') ? effortRaw : undefined;
  return {
    ok: true,
    value: {
      role,
      prompt,
      worktree,
      write: own(rec, 'write') === true,
      model,
      ...(effort ? { effort } : {}),
      timeoutSec,
    },
  };
}

async function notifySwitch(onSwitch: unknown, sw: FallbackSwitch): Promise<void> {
  if (onSwitch == null) return;
  if (typeof onSwitch !== 'function') return;
  try {
    await onSwitch(sw);
  } catch (err) {
    if (!isUnexpectedThrow(err)) throw err;
  }
}

function chainCandidates(value: unknown): FallbackCandidate[] {
  if (!Array.isArray(value)) return [];
  const out: FallbackCandidate[] = [];
  for (const item of value) {
    const rec = asRecord(item);
    if (!rec) continue;
    const adapter = asRecord(own(rec, 'adapter'));
    const run = adapter ? own(adapter, 'run') : undefined;
    const model = optionalCleanString(own(rec, 'model'));
    if (!adapter || typeof run !== 'function' || !model) continue;
    const harness = optionalCleanString(own(rec, 'harness')) ?? optionalCleanString(own(adapter, 'name')) ?? 'unknown';
    const effort = optionalCleanString(own(rec, 'effort'));
    out.push({
      adapter: adapter as unknown as HarnessAdapter,
      harness,
      model,
      ...(effort ? { effort } : {}),
    });
  }
  return out;
}

export async function runWithPolicy(
  adapter: HarnessAdapter,
  request: HarnessRequest,
  policy: {
    fallbackModel?: string;
    escalationModel?: string;
    failedRounds: number;
    fallbackChain?: FallbackCandidate[];
    onSwitch?: (sw: FallbackSwitch) => void | Promise<void>;
  },
): Promise<HarnessOutcome> {
  return runWithPolicyUnchecked(adapter, request, policy);
}

async function runWithPolicyUnchecked(
  adapter: unknown,
  request: unknown,
  policy: unknown,
): Promise<HarnessOutcome> {
  const adapterRec = asRecord(adapter);
  const run = adapterRec ? own(adapterRec, 'run') : undefined;
  if (!adapterRec || typeof run !== 'function') return failedOutcome('harness adapter is missing run');
  const parsedRequest = readPolicyRequest(request);
  if (!parsedRequest.ok) return failedOutcome(parsedRequest.error);
  const policyRec = asRecord(policy);
  if (!policyRec) return failedOutcome('harness policy must be an object');
  const failedRoundsRaw = own(policyRec, 'failedRounds');
  const failedRounds = typeof failedRoundsRaw === 'number' && Number.isFinite(failedRoundsRaw) ? failedRoundsRaw : 0;
  const escalationModel = policyString(policyRec, 'escalationModel');
  const fallbackModel = policyString(policyRec, 'fallbackModel');
  const onSwitch = own(policyRec, 'onSwitch');
  const name = optionalCleanString(own(adapterRec, 'name')) ?? 'unknown';
  let model = parsedRequest.value.model;
  if (failedRounds >= 2 && escalationModel) model = escalationModel;
  const once = (next: string) => invokeRun(run, { ...parsedRequest.value, model: next });
  let outcome = await once(model);
  if (outcomeStatus(outcome) === 'ok' || !shouldRetry(outcome)) {
    return { ...outcome, effectiveHarness: name, effectiveModel: model };
  }
  outcome = await once(model);
  if (outcomeStatus(outcome) === 'ok' || !shouldRetry(outcome)) {
    return { ...outcome, effectiveHarness: name, effectiveModel: model };
  }
  let currentHarness = name;
  let currentModel = model;
  if (fallbackModel && fallbackModel !== model) {
    await notifySwitch(onSwitch, {
      fromHarness: currentHarness,
      fromModel: currentModel,
      toHarness: name,
      toModel: fallbackModel,
      reason: outcomeReason(outcome),
    });
    currentModel = fallbackModel;
    outcome = await once(currentModel);
    if (outcomeStatus(outcome) === 'ok' || !shouldRetry(outcome)) {
      return { ...outcome, effectiveHarness: currentHarness, effectiveModel: currentModel };
    }
  }
  for (const candidate of chainCandidates(own(policyRec, 'fallbackChain'))) {
    const nextHarness = candidate.harness ?? 'unknown';
    const nextModel = candidate.model;
    await notifySwitch(onSwitch, {
      fromHarness: currentHarness,
      fromModel: currentModel,
      toHarness: nextHarness,
      toModel: nextModel,
      reason: outcomeReason(outcome),
    });
    currentHarness = nextHarness;
    currentModel = nextModel;
    const effort = candidate.effort ?? parsedRequest.value.effort;
    outcome = await invokeRun(own(candidate.adapter, 'run'), {
      ...parsedRequest.value,
      model: nextModel,
      ...(effort ? { effort } : {}),
    });
    if (outcomeStatus(outcome) === 'ok' || !shouldRetry(outcome)) {
      return { ...outcome, effectiveHarness: currentHarness, effectiveModel: currentModel };
    }
  }
  return { ...outcome, effectiveHarness: currentHarness, effectiveModel: currentModel };
}

function grokSettings(model: string, sensitivePaths: string[]): Settings {
  const row = { mode: 'dispatch' as const, harness: 'grok', model };
  return {
    version: 1,
    e2e: { command: 'true', timeoutMs: 600_000, checkName: 'e2e' },
    roles: { implementer: { ...row }, reviewer: { ...row }, fixer: { ...row } },
    limits: {
      usageCap: 100_000,
      acceptanceRounds: 3,
      reviewTimeoutMs: 600_000,
      localCheckMs: 600_000,
      pollMs: 300_000,
      cycleDeadlineMs: 3_600_000,
      maxTurns: 60,
      usagePausePercent: 90,
      implementerAttempts: 3,
    },
    merge: { autoPaths: [], silentPaths: [], testGlobs: [], safetyPaths: sensitivePaths, requiredChecks: [] },
    upgrade: { follow: false },
  };
}

function grokRole(role: string): RoleName {
  if (role === 'reviewer' || role === 'fixer') return role;
  return 'implementer';
}

function stringList(value: unknown, label: string): string[] {
  if (!Array.isArray(value)) throw new Error(`${label} must be an array of non-blank strings without NUL bytes`);
  const out: string[] = [];
  for (const item of value) {
    if (typeof item !== 'string' || item.trim() === '' || item.includes('\0')) {
      throw new Error(`${label} must be an array of non-blank strings without NUL bytes`);
    }
    out.push(item);
  }
  return out;
}

type NormalizedTurn = {
  role: string;
  prompt: string;
  worktree: string;
  write: boolean;
  model: string;
  effort?: string;
  timeoutSec: number;
  sessionId?: string;
  resume: boolean;
};

function readTurn(request: unknown, fallbackEffort?: string): { ok: true; value: NormalizedTurn } | { ok: false; error: string } {
  const parsed = readPolicyRequest(request);
  if (!parsed.ok) return parsed;
  const rec = asRecord(request);
  const sessionRaw = rec ? own(rec, 'sessionId') : undefined;
  if (sessionRaw != null && sessionRaw !== '' && (typeof sessionRaw !== 'string' || sessionRaw.includes('\0'))) {
    return { ok: false, error: 'sessionId must be a string without NUL' };
  }
  const sessionId = typeof sessionRaw === 'string' && sessionRaw.trim() && !sessionRaw.includes('\0') ? sessionRaw : undefined;
  return {
    ok: true,
    value: {
      ...parsed.value,
      effort: parsed.value.effort ?? fallbackEffort,
      sessionId,
      resume: rec ? own(rec, 'resume') === true : false,
    },
  };
}

function timeoutArg(timeoutSec: number): string {
  if (Number.isFinite(timeoutSec) && timeoutSec > 0) return `${timeoutSec}s`;
  return `${clampTimeoutMs(timeoutSec) / 1000}s`;
}

function sessionFailure(message: string, sessionId: string | null, timedOut = false): SessionTurnOutcome {
  return {
    ok: false,
    sessionId,
    text: '',
    retryable: false,
    timedOut,
    tokens: emptyTokens(),
    error: message,
  };
}

export function createHarness(input: {
  role: RoleConfig;
  spawn: ProcessSpawn;
  sensitivePaths?: string[];
  native?: AdapterNativeRunner;
  env?: NodeJS.ProcessEnv;
  commandName?: string;
}): HarnessAdapter {
  const rec = asRecord(input as unknown);
  if (!rec) throw new Error('createHarness requires an object input');
  const roleRec = asRecord(own(rec, 'role'));
  if (!roleRec) throw new Error('createHarness requires a role object');
  const spawn = own(rec, 'spawn');
  if (typeof spawn !== 'function') throw new Error('createHarness requires a spawn function');
  const harness = own(roleRec, 'harness');
  const command = own(roleRec, 'command');
  const effort = optionalCleanString(own(roleRec, 'effort'));
  const model = typeof own(roleRec, 'model') === 'string' && !(own(roleRec, 'model') as string).includes('\0')
    ? own(roleRec, 'model') as string
    : '';
  const envValue = own(rec, 'env');
  const env = envValue === undefined ? undefined : assertEnv(envValue);
  const commandNameValue = own(rec, 'commandName');
  const commandName = commandNameValue == null ? undefined : requireCleanString(commandNameValue, 'commandName');
  const sensitiveValue = own(rec, 'sensitivePaths');
  const sensitivePaths = sensitiveValue === undefined ? [] : stringList(sensitiveValue, 'sensitivePaths');
  const nativeValue = own(rec, 'native');
  let native: AdapterNativeRunner | undefined;
  if (nativeValue != null) {
    const nativeRec = asRecord(nativeValue);
    if (!nativeRec || typeof own(nativeRec, 'run') !== 'function') {
      throw new Error('createHarness requires native.run to be a function');
    }
    native = nativeRec as unknown as AdapterNativeRunner;
  }
  const role: RoleConfig = {
    harness: typeof harness === 'string' ? harness : '',
    model,
    ...(effort ? { effort } : {}),
    ...(typeof command === 'string' ? { command } : {}),
    jsonSchema: own(roleRec, 'jsonSchema') === true,
  };
  const built = {
    role,
    spawn: spawn as ProcessSpawn,
    sensitivePaths,
    ...(native ? { native } : {}),
    ...(env ? { env } : {}),
    ...(commandName ? { commandName } : {}),
  };
  if (harness === 'agy') return agyAdapter(built);
  if (harness === 'grok') return grokAdapter(built);
  if (harness === 'command' || typeof command === 'string') return commandAdapter(built);
  const label = typeof harness === 'string' && harness ? harness : '(empty)';
  throw new Error(`unsupported harness: ${label}`);
}

function agyAdapter(input: { role: RoleConfig; spawn: ProcessSpawn; env?: NodeJS.ProcessEnv; commandName?: string }): HarnessAdapter {
  const bin = input.commandName ?? 'agy';
  return {
    name: 'agy',
    supportsJsonSchema: true,
    async usage() {
      try {
        const collected = await collect(input.spawn, bin, ['usage'], { env: input.env }, 30);
        if (collected.code !== 0 && !collected.stdout.trim()) return null;
        return parseAgyUsage(collected.stdout);
      } catch (err) {
        if (!isUnexpectedThrow(err)) throw err;
        return null;
      }
    },
    async run(request) {
      const turn = readTurn(request, input.role.effort ?? 'medium');
      if (!turn.ok) return failedOutcome(turn.error);
      const req = turn.value;
      const schema = JSON.stringify(roleResultSchema());
      const args = [
        '-p', req.prompt,
        '--model', req.model,
        '--effort', req.effort ?? 'medium',
        '--output-format', 'json',
        '--json-schema', schema,
        '--dangerously-skip-permissions',
        '--print-timeout', timeoutArg(req.timeoutSec),
      ];
      if (!req.write) args.push('--mode', 'plan');
      const collected = await collect(input.spawn, bin, args, { cwd: req.worktree, env: input.env }, req.timeoutSec);
      if (collected.code === 124) {
        return { result: bare('timeout', 'agy timed out'), retryable: false, tokens: emptyTokens() };
      }
      return parseHarnessStdout(collected.stdout, collected.stderr);
    },
    async runSession(request) {
      const turn = readTurn(request, input.role.effort ?? 'medium');
      if (!turn.ok) return sessionFailure(turn.error, null);
      const req = turn.value;
      const args = [
        '-p', req.prompt,
        '--model', req.model,
        '--effort', req.effort ?? 'medium',
        '--output-format', 'json',
        '--dangerously-skip-permissions',
        '--print-timeout', timeoutArg(req.timeoutSec),
      ];
      if (!req.write) args.push('--mode', 'plan');
      if (req.resume && req.sessionId) args.push('--conversation', req.sessionId);
      const collected = await collect(input.spawn, bin, args, { cwd: req.worktree, env: input.env }, req.timeoutSec);
      if (collected.code === 124) {
        return sessionFailure('agy timed out', req.sessionId ?? null, true);
      }
      return parseSessionStdout(collected.stdout, collected.stderr, req.sessionId, collected.code);
    },
  };
}

function commandAdapter(input: { role: RoleConfig; spawn: ProcessSpawn; env?: NodeJS.ProcessEnv }): HarnessAdapter {
  const rawTemplate = input.role.command;
  if (typeof rawTemplate !== 'string' || rawTemplate.trim() === '' || rawTemplate.includes('\0')) {
    throw new Error('command harness requires a command template without NUL');
  }
  const template: string = rawTemplate;
  const supportsJsonSchema = input.role.jsonSchema === true;

  async function execTemplate(opts: {
    prompt: string;
    model: string;
    effort?: string;
    write: boolean;
    schema: string;
    worktree: string;
    timeoutSec: number;
    role: string;
    sessionId?: string;
    resume?: boolean;
  }): Promise<Collected | null> {
    let dir: string | undefined;
    try {
      dir = await mkdtemp(join(tmpdir(), 'rt-prompt-'));
      const promptFile = join(dir, 'prompt.txt');
      await writeFile(promptFile, opts.prompt);
      const mode = opts.write ? 'write' : 'plan';
      const sessionId = opts.sessionId ?? '';
      const resume = opts.resume ? '1' : '0';
      const args = splitCommand(template, {
        model: opts.model,
        effort: opts.effort ?? input.role.effort ?? '',
        mode,
        schema: opts.schema,
        worktree: opts.worktree,
        timeout: String(opts.timeoutSec),
        promptFile,
        sessionId,
        resume,
      });
      const [command, ...rest] = args;
      if (!command) return null;
      const env = {
        ...(input.env ?? process.env),
        SOLOSTEWARD_PROMPT: opts.prompt,
        SOLOSTEWARD_MODEL: opts.model,
        SOLOSTEWARD_MODE: mode,
        SOLOSTEWARD_SCHEMA: opts.schema,
        SOLOSTEWARD_WORKTREE: opts.worktree,
        SOLOSTEWARD_ROLE: opts.role,
        SOLOSTEWARD_SESSION_ID: sessionId,
        SOLOSTEWARD_RESUME: resume,
        ROUNDTABLE_PROMPT: opts.prompt,
        ROUNDTABLE_MODEL: opts.model,
        ROUNDTABLE_MODE: mode,
        ROUNDTABLE_SCHEMA: opts.schema,
        ROUNDTABLE_WORKTREE: opts.worktree,
        ROUNDTABLE_ROLE: opts.role,
        ROUNDTABLE_SESSION_ID: sessionId,
        ROUNDTABLE_RESUME: resume,
      };
      return await collect(input.spawn, command, rest, { cwd: opts.worktree, env }, opts.timeoutSec);
    } catch (err) {
      if (!isUnexpectedThrow(err)) throw err;
      return { code: 1, stdout: '', stderr: errorText(err) };
    } finally {
      if (dir) {
        try { await rm(dir, { recursive: true, force: true }); } catch { /* already gone */ }
      }
    }
  }

  return {
    name: 'command',
    supportsJsonSchema,
    async run(request) {
      const turn = readTurn(request, input.role.effort);
      if (!turn.ok) return failedOutcome(turn.error);
      const req = turn.value;
      const prompt = supportsJsonSchema ? req.prompt : `${req.prompt}\n\n${ROLE_RESULT_CONTRACT}`;
      const schema = supportsJsonSchema ? JSON.stringify(roleResultSchema()) : '';
      const collected = await execTemplate({
        prompt,
        model: req.model,
        effort: req.effort,
        write: req.write,
        schema,
        worktree: req.worktree,
        timeoutSec: req.timeoutSec,
        role: req.role,
      });
      if (!collected) return { result: bare('error', 'empty command template'), retryable: false, tokens: emptyTokens() };
      if (collected.code === 124) {
        return { result: bare('timeout', 'command harness timed out'), retryable: false, tokens: emptyTokens() };
      }
      return parseHarnessStdout(collected.stdout, collected.stderr);
    },
    async runSession(request) {
      const turn = readTurn(request, input.role.effort);
      if (!turn.ok) return sessionFailure(turn.error, null);
      const req = turn.value;
      const collected = await execTemplate({
        prompt: req.prompt,
        model: req.model,
        effort: req.effort,
        write: req.write,
        schema: '',
        worktree: req.worktree,
        timeoutSec: req.timeoutSec,
        role: req.role || 'supervisor',
        sessionId: req.sessionId,
        resume: req.resume,
      });
      if (!collected) return sessionFailure('empty command template', req.sessionId ?? null);
      if (collected.code === 124) return sessionFailure('command harness timed out', req.sessionId ?? null, true);
      return parseSessionStdout(collected.stdout, collected.stderr, req.sessionId, collected.code);
    },
  };
}

function grokAdapter(input: { role: RoleConfig; spawn: ProcessSpawn; sensitivePaths?: string[]; native?: AdapterNativeRunner; env?: NodeJS.ProcessEnv }): HarnessAdapter {
  const native = input.native ?? { run: async () => { throw new Error('grok role is dispatch'); } };
  return {
    name: 'grok',
    supportsJsonSchema: false,
    async usage() {
      try {
        const collected = await collect(input.spawn, 'grok', ['usage', '--json'], { env: input.env }, 30);
        if (!collected.stdout.trim()) return null;
        const parsed = asRecord(JSON.parse(collected.stdout) as unknown);
        if (!parsed) return null;
        const plan = asRecord(own(parsed, 'plan'));
        const weekly = plan ? asRecord(own(plan, 'weeklyLimit')) : null;
        const direct = own(parsed, 'usedPercent');
        const used = typeof direct === 'number' ? direct : weekly ? own(weekly, 'percent') : undefined;
        if (typeof used !== 'number' || !Number.isFinite(used)) return null;
        const reset = weekly ? own(weekly, 'reset') : undefined;
        return {
          fiveHourRemaining: null,
          weeklyRemaining: Math.min(100, Math.max(0, 100 - used)),
          fiveHourReset: null,
          weeklyReset: typeof reset === 'string' && !reset.includes('\0') ? reset : null,
        };
      } catch {
        return null;
      }
    },
    async run(request) {
      const turn = readTurn(request, input.role.effort);
      if (!turn.ok) return failedOutcome(turn.error);
      const req = turn.value;
      try {
        const settings = grokSettings(req.model, input.sensitivePaths ?? []);
        const adapter = createAdapter({ settings, native, spawn: input.spawn, parentEnv: input.env });
        const prompt = `${req.prompt}\n\n${ROLE_RESULT_CONTRACT}`;
        const timeoutMs = req.timeoutSec > 0 && Number.isFinite(req.timeoutSec) ? req.timeoutSec * 1000 : clampTimeoutMs(req.timeoutSec);
        const result = await adapter.run({
          role: grokRole(req.role),
          prompt,
          worktree: req.worktree,
          timeoutMs,
          maxTurns: 60,
          write: req.write,
        });
        if (!validateRoleResult(result)) return failedOutcome('malformed grok result');
        const usageInput = result.usage ? num(result.usage.input) : 0;
        const usageOutput = result.usage ? num(result.usage.output) : 0;
        const tokens = result.usage
          ? { input: usageInput, output: usageOutput, thinking: 0, cacheRead: 0, total: addTokens(usageInput, usageOutput) }
          : emptyTokens();
        const detail = evidenceBlob(result.evidence);
        const retryable = result.status === 'error' && (isTransientModelMiss(detail) || isQuotaExhausted(detail));
        return { result, retryable, tokens };
      } catch (err) {
        if (!isUnexpectedThrow(err)) throw err;
        return failedOutcome(errorText(err));
      }
    },
  };
}
