import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { HARNESS_ROWS } from '../harness-rows.ts';
import {
  CAPTURE_STDIO,
  closeChildStdin,
  type CreateAdapterDeps,
  type HarnessAdapter,
  type RoleRequest,
  type RoleResult,
  type SpawnHandle,
} from '../types.ts';
import { isolatedChildEnv } from './env.ts';
import { ROLE_PROMPTS } from '../pipeline.ts';
import type { RoleName, Settings } from './types.ts';

export const SHIPPED_HARNESS = 'grok';

const CAPTURE_LIMIT_BYTES = 1024 * 1024;
const SET_TIMEOUT_MAX_MS = 2_147_483_647;

function isDataObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** Plain data only: reject arrays, class instances, and null-prototype dictionaries. */
function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (!isDataObject(value)) return false;
  return Object.getPrototypeOf(value) === Object.prototype;
}

function safeLabel(value: unknown): string {
  if (typeof value === 'string') return value;
  if (typeof value === 'symbol') {
    try {
      return Symbol.prototype.toString.call(value);
    } catch {
      return 'Symbol()';
    }
  }
  if (value == null || typeof value === 'number' || typeof value === 'boolean' || typeof value === 'bigint') {
    return String(value);
  }
  if (typeof value === 'function') return '[function]';
  try {
    return Object.prototype.toString.call(value);
  } catch {
    return typeof value;
  }
}

function quotedLabel(value: unknown): string {
  return typeof value === 'string' ? `"${value}"` : safeLabel(value);
}

function readOwn(record: object, key: string): unknown {
  try {
    if (!Object.hasOwn(record, key)) return undefined;
    return (record as Record<string, unknown>)[key];
  } catch {
    return undefined;
  }
}

function capturedChunk(chunk: unknown): string | null {
  if (typeof chunk === 'string') return chunk;
  if (chunk == null) return null;
  if (Buffer.isBuffer(chunk)) return chunk.toString();
  if (chunk instanceof Uint8Array) return Buffer.from(chunk).toString();
  return null;
}

export function appendCaptured(current: unknown, chunk: unknown): string {
  const base = typeof current === 'string' ? current : '';
  const piece = capturedChunk(chunk);
  const next = piece == null ? base : base + piece;
  if (next.length <= CAPTURE_LIMIT_BYTES) return next;
  return next.slice(-CAPTURE_LIMIT_BYTES);
}

function clampTimeoutMs(timeoutMs: number): number {
  const floored = Math.floor(timeoutMs);
  if (!Number.isFinite(floored) || floored < 1) return 1;
  return Math.min(floored, SET_TIMEOUT_MAX_MS);
}

function isWeeklyLimit(text: string): boolean {
  return /weekly[- ]limit|weekly limit/i.test(text);
}

function bareError(runId = ''): RoleResult {
  return {
    runId: runId || randomUUID(),
    status: 'error',
    verdict: null,
    head: null,
    artifacts: [],
    evidence: [],
    usage: null,
  };
}

function withAdapterRunId(runId: string, result: RoleResult): RoleResult {
  return { ...result, runId };
}

function isString(value: unknown): value is string {
  return typeof value === 'string';
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((v) => typeof v === 'string');
}

function isNonNegativeFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

function isRoleUsage(value: unknown): value is NonNullable<RoleResult['usage']> {
  if (!isPlainObject(value)) return false;
  const input = readOwn(value, 'input');
  const output = readOwn(value, 'output');
  const parseOk = readOwn(value, 'parseOk');
  return isNonNegativeFiniteNumber(input) && isNonNegativeFiniteNumber(output) && typeof parseOk === 'boolean';
}

export function validateRoleResult(value: unknown): value is RoleResult {
  try {
    if (!isPlainObject(value)) return false;
    const runId = readOwn(value, 'runId');
    const status = readOwn(value, 'status');
    const verdict = readOwn(value, 'verdict');
    const head = readOwn(value, 'head');
    const artifacts = readOwn(value, 'artifacts');
    const evidence = readOwn(value, 'evidence');
    const usage = readOwn(value, 'usage');
    if (!isString(runId)) return false;
    if (typeof status !== 'string' || !['ok', 'timeout', 'error', 'budget'].includes(status)) return false;
    if (verdict !== null && (typeof verdict !== 'string' || !['pass', 'reject', 'block'].includes(verdict))) return false;
    if (head !== null && !isString(head)) return false;
    if (!isStringArray(artifacts) || !isStringArray(evidence)) return false;
    if (usage !== null && !isRoleUsage(usage)) return false;
    return true;
  } catch {
    return false;
  }
}

function resolveRoleRow(settings: unknown, role: unknown): Record<string, unknown> {
  if (!isDataObject(settings) || !isDataObject((settings as { roles?: unknown }).roles)) {
    throw new Error(`unknown role: ${safeLabel(role)}`);
  }
  const roles = (settings as { roles: object }).roles;
  if (typeof role !== 'string' || !Object.hasOwn(roles, role)) {
    throw new Error(`unknown role: ${safeLabel(role)}`);
  }
  const row = (roles as Record<string, unknown>)[role];
  if (!isDataObject(row)) throw new Error(`unknown role: ${safeLabel(role)}`);
  return row;
}

function dispatchField(row: Record<string, unknown>, key: 'harness' | 'model'): string {
  const value = readOwn(row, key);
  if (typeof value !== 'string' || value.trim() === '') {
    throw new Error(`dispatch row requires a ${key}`);
  }
  return value.trim();
}

export function assertDispatchTarget(
  settings: Settings,
  role: RoleName,
  attempt: { harness?: string; model?: string } = {},
): { harness: string; model: string } {
  if (!isDataObject(attempt)) {
    throw new Error(`invalid dispatch attempt: ${safeLabel(attempt)}`);
  }
  const row = resolveRoleRow(settings, role);
  if (readOwn(row, 'mode') !== 'dispatch') throw new Error(`role "${safeLabel(role)}" is not dispatch`);
  const harness = dispatchField(row, 'harness');
  const model = dispatchField(row, 'model');
  if (Object.hasOwn(attempt, 'harness')) {
    const requested = readOwn(attempt, 'harness');
    if (requested !== undefined && requested !== harness) {
      throw new Error(`role "${safeLabel(role)}" is dispatched to harness "${harness}"; refusing ${quotedLabel(requested)}`);
    }
  }
  if (Object.hasOwn(attempt, 'model')) {
    const requested = readOwn(attempt, 'model');
    if (requested !== undefined && requested !== model) {
      throw new Error(`role "${safeLabel(role)}" is dispatched to model "${model}"; refusing ${quotedLabel(requested)}`);
    }
  }
  if (!Object.hasOwn(HARNESS_ROWS, harness)) {
    throw new Error(`unsupported harness: ${harness}`);
  }
  return { harness, model };
}

const EXCERPT_LIMIT = 500;

function redactSecrets(text: string): string {
  return text
    .replace(/\bgithub_pat_[A-Za-z0-9_]+/g, '[redacted]')
    .replace(/\bgh[pousr]_[A-Za-z0-9_]+/g, '[redacted]')
    .replace(/\bsk-[A-Za-z0-9_-]{8,}/g, '[redacted]')
    .replace(/\bAKIA[0-9A-Z]{16}\b/g, '[redacted]')
    .replace(/\bBearer[ \t]+\S+/gi, '[redacted]')
    .replace(/\b(?:token|secret|password|api[_-]?key)[ \t]*[:=][ \t]*["']?\S+/gi, '[redacted]');
}

export function clipRedacted(text: unknown, max: unknown = EXCERPT_LIMIT): string {
  if (typeof text !== 'string') return '';
  let limit = EXCERPT_LIMIT;
  if (typeof max === 'number') {
    if (max <= 0) return '';
    limit = Number.isFinite(max) ? Math.floor(max) : EXCERPT_LIMIT;
    if (limit <= 0) return '';
  }
  const clean = redactSecrets(text).trim();
  return clean.length <= limit ? clean : clean.slice(-limit);
}

function failureExcerpt(input: {
  code: number | null;
  stderr: string;
  stopReason?: string;
  message?: string;
}): string {
  const parts = [`exit ${input.code ?? 'null'}`];
  if (input.stopReason) parts.push(`stopReason=${input.stopReason}`);
  if (input.message) parts.push(clipRedacted(input.message));
  const stderr = clipRedacted(input.stderr);
  if (stderr) parts.push(stderr);
  return parts.join('\n').slice(0, EXCERPT_LIMIT * 3);
}

function asRecord(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

function scanJsonObjectEnd(text: string, start: number): number {
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = start; i < text.length; i += 1) {
    const ch = text[i];
    if (inString) {
      if (escaped) {
        escaped = false;
        continue;
      }
      if (ch === '\\') {
        escaped = true;
        continue;
      }
      if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') {
      inString = true;
      continue;
    }
    if (ch === '{') depth += 1;
    else if (ch === '}') {
      depth -= 1;
      if (depth === 0) return i + 1;
    }
  }
  return -1;
}

function extractLastJsonObject(text: string): Record<string, unknown> | null {
  const candidates: string[] = [];
  for (let i = 0; i < text.length; i += 1) {
    if (text.startsWith('```', i)) {
      i += 2;
      continue;
    }
    if (text[i] !== '{') continue;
    const end = scanJsonObjectEnd(text, i);
    if (end <= i) continue;
    candidates.push(text.slice(i, end));
    i = end - 1;
  }
  for (let n = candidates.length - 1; n >= 0; n -= 1) {
    try {
      const value = asRecord(JSON.parse(candidates[n]));
      if (value) return value;
    } catch {
      // The last well-formed object wins; skip fragments.
    }
  }
  return null;
}

function extractReplyObject(env: Record<string, unknown>): Record<string, unknown> | null {
  for (const source of [env.text, env.result]) {
    if (typeof source === 'string' && source.trim()) {
      const extracted = extractLastJsonObject(source);
      if (extracted) return extracted;
    } else {
      const record = asRecord(source);
      if (record) return record;
    }
  }
  return null;
}

export function applyEnvelopeUsage(role: unknown, usage: unknown): void {
  if (!isDataObject(role)) return;
  const reported = asRecord(readOwn(role, 'usage'));
  const input = reported ? readOwn(reported, 'input') : undefined;
  const output = reported ? readOwn(reported, 'output') : undefined;
  const missingOrZero = reported == null
    || !isNonNegativeFiniteNumber(input) || !isNonNegativeFiniteNumber(output)
    || (input === 0 && output === 0);
  if (!missingOrZero) return;
  const record = asRecord(usage);
  if (!record) return;
  const inputTokens = readOwn(record, 'input_tokens');
  const outputTokens = readOwn(record, 'output_tokens');
  if (!isNonNegativeFiniteNumber(inputTokens) || !isNonNegativeFiniteNumber(outputTokens)) return;
  role.usage = { input: inputTokens, output: outputTokens, parseOk: true };
}

function stdoutRecord(stdout: string): Record<string, unknown> | null {
  try {
    return asRecord(JSON.parse(stdout));
  } catch {
    return null;
  }
}

function envelopeFailure(stdout: string): { stopReason?: string; message?: string } | null {
  const env = stdoutRecord(stdout);
  if (!env || validateRoleResult(env)) return null;
  const stopReason = typeof env.stopReason === 'string' ? env.stopReason : undefined;
  const isError = env.is_error === true;
  const badStop = stopReason !== undefined && stopReason !== 'end_turn';
  if (!isError && !badStop) return null;
  let message: string | undefined;
  if (typeof env.message === 'string' && env.message.trim()) message = env.message.trim();
  else if (typeof env.text === 'string' && env.text.trim()) message = env.text.trim();
  else if (typeof env.result === 'string' && env.result.trim()) message = env.result.trim();
  return { stopReason, message };
}

function roleResultFromOutput(stdout: string): RoleResult | null {
  const env = stdoutRecord(stdout);
  if (!env) return null;
  if (validateRoleResult(env)) return env;
  const reply = extractReplyObject(env);
  if (!reply) return null;
  applyEnvelopeUsage(reply, env.usage);
  return validateRoleResult(reply) ? reply : null;
}

function errorResult(runId: string, status: RoleResult['status'], detail: string): RoleResult {
  const result = withAdapterRunId(runId, { ...bareError(), status });
  if (detail) Object.assign(result, { detail });
  return result;
}

async function runGrokProcess(
  spawn: CreateAdapterDeps['spawn'],
  command: string,
  args: string[],
  cwd: string,
  timeoutMs: number,
  parentEnv?: NodeJS.ProcessEnv,
): Promise<{ code: number | null; stdout: string; stderr: string; timedOut: boolean }> {
  const { env, cleanup } = await isolatedChildEnv(parentEnv ?? process.env);
  try {
    return await new Promise((resolve, reject) => {
      let stdout = '';
      let stderr = '';
      let timedOut = false;
      let child: SpawnHandle | null = null;
      let settled = false;
      const timer = setTimeout(() => {
        timedOut = true;
        try {
          child?.kill('SIGTERM');
        } catch {
          // A broken handle must not keep the timeout alive.
        }
      }, clampTimeoutMs(timeoutMs));
      const settle = (fn: () => void) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        fn();
      };

      try {
        const raw: unknown = spawn(command, args, { cwd, env, stdio: CAPTURE_STDIO });
        if (!raw || typeof raw !== 'object' || typeof (raw as SpawnHandle).on !== 'function') {
          settle(() => reject(new Error('spawn returned an invalid handle')));
          return;
        }
        child = raw as SpawnHandle;
        closeChildStdin(child);
        if (child.stdout && typeof child.stdout.on === 'function') {
          child.stdout.on('data', (chunk) => { stdout = appendCaptured(stdout, chunk); });
        }
        if (child.stderr && typeof child.stderr.on === 'function') {
          child.stderr.on('data', (chunk) => { stderr = appendCaptured(stderr, chunk); });
        }
        child.on('error', (err) => {
          settle(() => reject(err));
        });
        child.on('close', (code) => {
          settle(() => resolve({ code, stdout, stderr, timedOut }));
        });
      } catch (err) {
        settle(() => reject(err));
      }
    });
  } finally {
    await cleanup();
  }
}

async function dispatchRole(
  deps: CreateAdapterDeps,
  request: RoleRequest,
): Promise<RoleResult> {
  const runId = randomUUID();
  const { harness, model } = assertDispatchTarget(deps.settings, request.role);
  const row = HARNESS_ROWS[harness];
  const grokOverride = typeof deps.grokCommand === 'string' ? deps.grokCommand.trim() : '';
  const command = harness === 'grok' ? (grokOverride || row.command) : row.command;
  const rawSafety = isDataObject(deps.settings) ? deps.settings.merge : undefined;
  const safetyPaths = isDataObject(rawSafety) && Array.isArray(rawSafety.safetyPaths)
    ? rawSafety.safetyPaths.filter((p): p is string => typeof p === 'string')
    : [];
  const maxTurns = typeof request.maxTurns === 'number' && Number.isFinite(request.maxTurns) ? request.maxTurns : 0;
  const rolePrompt = ROLE_PROMPTS[request.role];
  if (typeof rolePrompt !== 'string') throw new Error(`unknown role: ${safeLabel(request.role)}`);
  if (!row || typeof row.buildArgs !== 'function' || typeof row.command !== 'string') {
    throw new Error(`unsupported harness: ${harness}`);
  }
  const tmpDir = await mkdtemp(join(tmpdir(), 'rt-adapter-'));

  const promptFile = join(tmpDir, 'prompt.txt');
  const systemPromptFile = join(tmpDir, 'system-prompt.txt');

  try {
    await writeFile(promptFile, request.prompt, 'utf8');
    await writeFile(systemPromptFile, rolePrompt, 'utf8');

    const args = row.buildArgs({
      prompt: request.prompt,
      promptFile,
      systemPromptFile,
      cwd: request.worktree,
      model,
      maxTurns,
      role: request.role,
      safetyPaths,
      rolePrompt,
    });

    if (!Array.isArray(args) || args.some((a) => typeof a !== 'string')) {
      throw new Error('harness returned invalid args');
    }
    if (args.some((a) => (
      a === '--worktree'
      || a.startsWith('--worktree=')
      || a === '--worktree-ref'
      || a.startsWith('--worktree-ref=')
    ))) {
      throw new Error('worktree flags are not allowed');
    }

    const outcome = await runGrokProcess(
      deps.spawn,
      command,
      args,
      request.worktree,
      request.timeoutMs,
      deps.parentEnv,
    );

    const failure = envelopeFailure(outcome.stdout);
    const detail = failureExcerpt({
      code: outcome.code,
      stderr: outcome.stderr,
      stopReason: failure?.stopReason,
      message: failure?.message,
    });

    if (outcome.timedOut) return errorResult(runId, 'timeout', detail);

    if (outcome.code !== 0) {
      if (isWeeklyLimit(`${outcome.stdout}\n${outcome.stderr}`)) {
        return errorResult(runId, 'budget', detail);
      }
      return errorResult(runId, 'error', detail);
    }

    if (failure) return errorResult(runId, 'error', detail);

    const role = roleResultFromOutput(outcome.stdout);
    if (!role) {
      return errorResult(runId, 'error', failureExcerpt({
        code: outcome.code,
        stderr: outcome.stderr,
        message: 'invalid role result',
      }));
    }

    return withAdapterRunId(runId, role);
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
}

function assertRoleRequest(request: unknown): asserts request is RoleRequest {
  if (!isDataObject(request)) throw new Error('adapter run requires a request object');
  if (typeof request.prompt !== 'string') throw new Error('request.prompt must be a string');
  if (typeof request.worktree !== 'string' || request.worktree.trim() === '' || request.worktree.includes('\0')) {
    throw new Error('request.worktree must be a non-blank string without NUL bytes');
  }
  if (typeof request.timeoutMs !== 'number' || !Number.isFinite(request.timeoutMs) || request.timeoutMs <= 0) {
    throw new Error('request.timeoutMs must be a finite positive number');
  }
  if (typeof request.maxTurns !== 'number' || !Number.isFinite(request.maxTurns)) {
    throw new Error('request.maxTurns must be a finite number');
  }
}

export function createAdapter(deps: CreateAdapterDeps): HarnessAdapter {
  if (deps === null || typeof deps !== 'object' || Array.isArray(deps)) throw new Error('createAdapter requires deps');
  if (typeof deps.spawn !== 'function') throw new Error('createAdapter requires spawn');
  if (deps.settings === null || typeof deps.settings !== 'object' || Array.isArray(deps.settings)) {
    throw new Error('createAdapter requires settings');
  }
  if (deps.native === null || typeof deps.native !== 'object' || Array.isArray(deps.native)) {
    throw new Error('createAdapter requires native');
  }
  if (typeof deps.native.run !== 'function') throw new Error('createAdapter requires native.run');

  return {
    async run(request: RoleRequest): Promise<RoleResult> {
      assertRoleRequest(request);
      const row = resolveRoleRow(deps.settings, request.role);
      if (row.mode === 'native') {
        return deps.native.run(request);
      }
      return dispatchRole(deps, request);
    },
  };
}

export { HARNESS_ROWS };
