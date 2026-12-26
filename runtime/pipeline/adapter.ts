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
/** Cap own-index walks so a hostile sparse length cannot hang. */
const MAX_DENSE = 1_000_000;

type FieldState = { state: 'missing' | 'unreadable' | 'value'; value?: unknown };

function isDataObject(value: unknown): value is Record<string, unknown> {
  try {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
  } catch {
    return false;
  }
}

/** Plain data only: reject arrays, class instances, and null-prototype dictionaries. */
function isPlainObject(value: unknown): value is Record<string, unknown> {
  try {
    if (!isDataObject(value)) return false;
    return Object.getPrototypeOf(value) === Object.prototype;
  } catch {
    return false;
  }
}

function safeLabel(value: unknown): string {
  try {
    if (typeof value === 'string') return value.replaceAll('\0', '\\0');
    if (typeof value === 'symbol') return Symbol.prototype.toString.call(value);
    if (value == null || typeof value === 'number' || typeof value === 'boolean' || typeof value === 'bigint') {
      return String(value);
    }
    if (typeof value === 'function') return '[function]';
    return Object.prototype.toString.call(value);
  } catch {
    return typeof value;
  }
}

function quotedLabel(value: unknown): string {
  return typeof value === 'string' ? `"${value}"` : safeLabel(value);
}

function asError(err: unknown): Error {
  if (err instanceof Error && err.name !== 'TypeError') return err;
  const message = err instanceof Error ? err.message : safeLabel(err);
  return new Error(message || 'adapter failed');
}

/** Own-property read. Inherited keys and throwing getters are missing or unreadable, never a TypeError. */
function readField(record: object, key: string): FieldState {
  try {
    if (!Object.hasOwn(record, key)) return { state: 'missing' };
  } catch {
    return { state: 'unreadable' };
  }
  try {
    return { state: 'value', value: (record as Record<string, unknown>)[key] };
  } catch {
    return { state: 'unreadable' };
  }
}

function readOwn(record: object, key: string): unknown {
  const field = readField(record, key);
  return field.state === 'value' ? field.value : undefined;
}

/** Prototype-visible read for stream methods. A throwing getter is absent. */
function readMethod(record: object, key: string): unknown {
  try {
    return (record as Record<string, unknown>)[key];
  } catch {
    return undefined;
  }
}

function hasOwnKey(record: object, key: string): boolean {
  try {
    return Object.hasOwn(record, key);
  } catch {
    return false;
  }
}

function isArrayIndex(key: string): boolean {
  if (key.length === 0 || key.length > 10) return false;
  const index = Number(key);
  return Number.isInteger(index) && index >= 0 && index < 2 ** 32 - 1 && String(index) === key;
}

/** Present indexes only, so a sparse or huge array cannot force a walk of every hole. */
function ownIndexNames(value: object): string[] | null {
  let names: string[];
  try {
    names = Object.getOwnPropertyNames(value);
  } catch {
    return null;
  }
  const indexes: string[] = [];
  for (const name of names) {
    if (!isArrayIndex(name)) continue;
    indexes.push(name);
    if (indexes.length > MAX_DENSE) return null;
  }
  indexes.sort((a, b) => Number(a) - Number(b));
  return indexes;
}

function arrayLength(value: object): number | null {
  let length: unknown;
  try {
    length = (value as { length?: unknown }).length;
  } catch {
    return null;
  }
  if (typeof length !== 'number' || !Number.isInteger(length) || length < 0 || length > MAX_DENSE) return null;
  return length;
}

function isDenseStringArray(value: unknown): value is string[] {
  if (!Array.isArray(value)) return false;
  const length = arrayLength(value);
  if (length == null) return false;
  const indexes = ownIndexNames(value);
  if (!indexes || indexes.length !== length) return false;
  for (const index of indexes) {
    const field = readField(value, index);
    if (field.state !== 'value' || typeof field.value !== 'string') return false;
  }
  return true;
}

function denseStrings(value: unknown): string[] | null {
  if (!isDenseStringArray(value)) return null;
  const out: string[] = [];
  const indexes = ownIndexNames(value);
  if (!indexes) return null;
  for (const index of indexes) {
    const field = readField(value, index);
    if (field.state !== 'value' || typeof field.value !== 'string') return null;
    out.push(field.value);
  }
  return out;
}

/** Own string elements only. Holes and non-strings are skipped; a throwing getter fails closed. */
function collectSafetyPaths(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const indexes = ownIndexNames(value);
  if (!indexes) throw new Error('malformed safetyPaths');
  const out: string[] = [];
  for (const index of indexes) {
    const field = readField(value, index);
    if (field.state === 'unreadable') throw new Error('malformed safetyPaths');
    if (field.state === 'value' && typeof field.value === 'string') out.push(field.value);
  }
  return out;
}

function capturedChunk(chunk: unknown): string | null {
  if (typeof chunk === 'string') return chunk;
  if (chunk == null || typeof chunk === 'symbol') return null;
  try {
    if (Buffer.isBuffer(chunk)) return chunk.toString();
    if (chunk instanceof Uint8Array) return Buffer.from(chunk).toString();
  } catch {
    return null;
  }
  return null;
}

export function appendCaptured(current: unknown, chunk: unknown): string {
  const base = typeof current === 'string' ? current : '';
  let piece: string | null = null;
  try {
    piece = capturedChunk(chunk);
  } catch {
    piece = null;
  }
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
  return isDenseStringArray(value);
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
  if (!isDataObject(settings)) throw new Error(`unknown role: ${safeLabel(role)}`);
  const rolesField = readField(settings, 'roles');
  if (rolesField.state !== 'value' || !isDataObject(rolesField.value)) {
    throw new Error(`unknown role: ${safeLabel(role)}`);
  }
  if (typeof role !== 'string' || !hasOwnKey(rolesField.value, role)) {
    throw new Error(`unknown role: ${safeLabel(role)}`);
  }
  const rowField = readField(rolesField.value, role);
  if (rowField.state !== 'value' || !isDataObject(rowField.value)) {
    throw new Error(`unknown role: ${safeLabel(role)}`);
  }
  return rowField.value;
}

function dispatchField(row: Record<string, unknown>, key: 'harness' | 'model'): string {
  const field = readField(row, key);
  if (field.state !== 'value' || typeof field.value !== 'string' || field.value.trim() === '') {
    throw new Error(`dispatch row requires a ${key}`);
  }
  return field.value.trim();
}

function refusedOverride(
  attempt: object,
  key: 'harness' | 'model',
  expected: string,
  role: unknown,
): void {
  const field = readField(attempt, key);
  if (field.state === 'missing') return;
  if (field.state === 'unreadable') throw new Error(`invalid dispatch attempt: ${safeLabel(attempt)}`);
  if (field.value !== undefined && field.value !== expected) {
    throw new Error(`role "${safeLabel(role)}" is dispatched to ${key} "${expected}"; refusing ${quotedLabel(field.value)}`);
  }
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
  if (readField(row, 'mode').state === 'unreadable' || readOwn(row, 'mode') !== 'dispatch') {
    throw new Error(`role "${safeLabel(role)}" is not dispatch`);
  }
  const harness = dispatchField(row, 'harness');
  const model = dispatchField(row, 'model');
  refusedOverride(attempt, 'harness', harness, role);
  refusedOverride(attempt, 'model', model, role);
  if (!hasOwnKey(HARNESS_ROWS, harness)) {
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
  try {
    if (typeof text !== 'string') return '';
    let limit = EXCERPT_LIMIT;
    if (typeof max === 'number') {
      if (max <= 0) return '';
      limit = Number.isFinite(max) ? Math.floor(max) : EXCERPT_LIMIT;
      if (limit <= 0) return '';
    }
    const clean = redactSecrets(text).trim();
    return clean.length <= limit ? clean : clean.slice(-limit);
  } catch {
    return '';
  }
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
  return isDataObject(value) ? value : null;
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
  try {
    if (!isDataObject(role)) return;
    const reportedField = readField(role, 'usage');
    if (reportedField.state === 'unreadable') return;
    const reported = reportedField.state === 'value' ? asRecord(reportedField.value) : null;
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
  } catch {
    // A throwing setter must not escape as a TypeError.
  }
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
        if (!isDataObject(raw) || typeof readMethod(raw, 'on') !== 'function') {
          settle(() => reject(new Error('spawn returned an invalid handle')));
          return;
        }
        child = raw as unknown as SpawnHandle;
        closeChildStdin(child);
        const attach = (streamKey: 'stdout' | 'stderr', assign: (chunk: unknown) => void) => {
          const stream = readMethod(raw, streamKey);
          if (!isDataObject(stream) || typeof readMethod(stream, 'on') !== 'function') return;
          (stream.on as (event: string, listener: (chunk: unknown) => void) => void).call(stream, 'data', assign);
        };
        attach('stdout', (chunk) => { stdout = appendCaptured(stdout, chunk); });
        attach('stderr', (chunk) => { stderr = appendCaptured(stderr, chunk); });
        child.on('error', (err) => {
          settle(() => reject(asError(err)));
        });
        child.on('close', (code) => {
          settle(() => resolve({ code, stdout, stderr, timedOut }));
        });
      } catch (err) {
        settle(() => reject(asError(err)));
      }
    });
  } finally {
    await cleanup();
  }
}

interface NormalizedRequest {
  role: unknown;
  prompt: string;
  worktree: string;
  timeoutMs: number;
  maxTurns: number;
}

function normalizeRequest(request: unknown): NormalizedRequest {
  if (!isDataObject(request)) throw new Error('adapter run requires a request object');
  const prompt = readField(request, 'prompt');
  if (prompt.state !== 'value' || typeof prompt.value !== 'string') {
    throw new Error('request.prompt must be a string');
  }
  const worktree = readField(request, 'worktree');
  if (
    worktree.state !== 'value'
    || typeof worktree.value !== 'string'
    || worktree.value.trim() === ''
    || worktree.value.includes('\0')
  ) {
    throw new Error('request.worktree must be a non-blank string without NUL bytes');
  }
  const timeoutMs = readField(request, 'timeoutMs');
  if (
    timeoutMs.state !== 'value'
    || typeof timeoutMs.value !== 'number'
    || !Number.isFinite(timeoutMs.value)
    || timeoutMs.value <= 0
  ) {
    throw new Error('request.timeoutMs must be a finite positive number');
  }
  const maxTurns = readField(request, 'maxTurns');
  if (maxTurns.state !== 'value' || typeof maxTurns.value !== 'number' || !Number.isFinite(maxTurns.value)) {
    throw new Error('request.maxTurns must be a finite number');
  }
  const role = readField(request, 'role');
  if (role.state === 'unreadable') throw new Error(`unknown role: ${safeLabel(undefined)}`);
  return {
    role: role.state === 'value' ? role.value : undefined,
    prompt: prompt.value,
    worktree: worktree.value,
    timeoutMs: timeoutMs.value,
    maxTurns: maxTurns.value,
  };
}

function requireRolePrompt(role: unknown): { role: RoleName; prompt: string } {
  if (typeof role !== 'string' || !hasOwnKey(ROLE_PROMPTS, role)) {
    throw new Error(`unknown role: ${safeLabel(role)}`);
  }
  const prompt = ROLE_PROMPTS[role as RoleName];
  if (typeof prompt !== 'string') throw new Error(`unknown role: ${safeLabel(role)}`);
  return { role: role as RoleName, prompt };
}

function safetyPathsFrom(settings: object): string[] {
  const mergeField = readField(settings, 'merge');
  if (mergeField.state === 'unreadable') throw new Error('malformed safetyPaths');
  if (mergeField.state !== 'value' || !isDataObject(mergeField.value)) return [];
  const pathsField = readField(mergeField.value, 'safetyPaths');
  if (pathsField.state === 'unreadable') throw new Error('malformed safetyPaths');
  if (pathsField.state !== 'value') return [];
  return collectSafetyPaths(pathsField.value);
}

function harnessCommand(row: object, harness: string, grokOverride: string): string {
  const command = readOwn(row, 'command');
  if (typeof command !== 'string' || command.trim() === '' || command.includes('\0')) {
    throw new Error(`unsupported harness: ${harness}`);
  }
  if (harness === 'grok' && grokOverride) return grokOverride;
  return command;
}

function isWorktreeFlag(arg: string): boolean {
  return arg === '--worktree'
    || arg.startsWith('--worktree=')
    || arg === '--worktree-ref'
    || arg.startsWith('--worktree-ref=');
}

async function dispatchRole(
  deps: object,
  settings: object,
  spawn: CreateAdapterDeps['spawn'],
  request: NormalizedRequest,
): Promise<RoleResult> {
  const runId = randomUUID();
  const { harness, model } = assertDispatchTarget(settings as Settings, request.role as RoleName);
  if (!hasOwnKey(HARNESS_ROWS, harness)) throw new Error(`unsupported harness: ${harness}`);
  const row = HARNESS_ROWS[harness];
  if (!isDataObject(row) || typeof readMethod(row, 'buildArgs') !== 'function') {
    throw new Error(`unsupported harness: ${harness}`);
  }
  const grokField = readField(deps, 'grokCommand');
  if (grokField.state === 'unreadable') throw new Error('invalid grokCommand');
  const grokOverride = grokField.state === 'value' && typeof grokField.value === 'string' ? grokField.value.trim() : '';
  const command = harnessCommand(row, harness, grokOverride);
  const safetyPaths = safetyPathsFrom(settings);
  const rolePrompt = requireRolePrompt(request.role);
  const parentField = readField(deps, 'parentEnv');
  if (parentField.state === 'unreadable') throw new Error('invalid parentEnv');
  const parentEnv = parentField.state === 'value' ? parentField.value as NodeJS.ProcessEnv | undefined : undefined;
  const tmpDir = await mkdtemp(join(tmpdir(), 'rt-adapter-'));

  const promptFile = join(tmpDir, 'prompt.txt');
  const systemPromptFile = join(tmpDir, 'system-prompt.txt');

  try {
    await writeFile(promptFile, request.prompt, 'utf8');
    await writeFile(systemPromptFile, rolePrompt.prompt, 'utf8');

    const built: unknown = (row.buildArgs as (input: unknown) => unknown)({
      prompt: request.prompt,
      promptFile,
      systemPromptFile,
      cwd: request.worktree,
      model,
      maxTurns: request.maxTurns,
      role: rolePrompt.role,
      safetyPaths,
      rolePrompt: rolePrompt.prompt,
    });

    const args = denseStrings(built);
    if (!args) throw new Error('harness returned invalid args');
    if (args.some((arg) => isWorktreeFlag(arg))) throw new Error('worktree flags are not allowed');

    const outcome = await runGrokProcess(
      spawn,
      command,
      args,
      request.worktree,
      request.timeoutMs,
      parentEnv,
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

export function createAdapter(deps: CreateAdapterDeps): HarnessAdapter {
  if (!isDataObject(deps)) throw new Error('createAdapter requires deps');
  const spawnField = readField(deps, 'spawn');
  if (spawnField.state !== 'value' || typeof spawnField.value !== 'function') {
    throw new Error('createAdapter requires spawn');
  }
  const settingsField = readField(deps, 'settings');
  if (settingsField.state !== 'value' || !isDataObject(settingsField.value)) {
    throw new Error('createAdapter requires settings');
  }
  const nativeField = readField(deps, 'native');
  if (nativeField.state !== 'value' || !isDataObject(nativeField.value)) {
    throw new Error('createAdapter requires native');
  }
  const runField = readField(nativeField.value, 'run');
  if (runField.state !== 'value' || typeof runField.value !== 'function') {
    throw new Error('createAdapter requires native.run');
  }
  const spawn = spawnField.value as CreateAdapterDeps['spawn'];
  const settings = settingsField.value;
  const nativeRun = runField.value as CreateAdapterDeps['native']['run'];

  return {
    async run(request: RoleRequest): Promise<RoleResult> {
      try {
        const normalized = normalizeRequest(request);
        const row = resolveRoleRow(settings, normalized.role);
        if (readOwn(row, 'mode') === 'native') {
          return await nativeRun(request);
        }
        return await dispatchRole(deps, settings, spawn, normalized);
      } catch (err) {
        throw asError(err);
      }
    },
  };
}

export { HARNESS_ROWS };
