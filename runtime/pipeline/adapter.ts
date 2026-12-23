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
import type { RoleName, RoleRow, Settings } from './types.ts';

export const SHIPPED_HARNESS = 'grok';

const CAPTURE_LIMIT_BYTES = 1024 * 1024;

export function appendCaptured(current: string, chunk: Buffer): string {
  const next = current + chunk.toString();
  if (next.length <= CAPTURE_LIMIT_BYTES) return next;
  return next.slice(-CAPTURE_LIMIT_BYTES);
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
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const u = value as Record<string, unknown>;
  return isNonNegativeFiniteNumber(u.input) && isNonNegativeFiniteNumber(u.output) && typeof u.parseOk === 'boolean';
}

export function validateRoleResult(value: unknown): value is RoleResult {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const r = value as Record<string, unknown>;
  if (!isString(r.runId)) return false;
  if (!isString(r.status) || !['ok', 'timeout', 'error', 'budget'].includes(r.status)) return false;
  if (r.verdict !== null && (!isString(r.verdict) || !['pass', 'reject', 'block'].includes(r.verdict))) return false;
  if (r.head !== null && !isString(r.head)) return false;
  if (!isStringArray(r.artifacts) || !isStringArray(r.evidence)) return false;
  if (r.usage !== null && !isRoleUsage(r.usage)) return false;
  return true;
}

function resolveRoleRow(settings: Settings, role: RoleName): RoleRow {
  if (!Object.hasOwn(settings.roles, role)) throw new Error(`unknown role: ${role}`);
  const row = settings.roles[role];
  if (!row) throw new Error(`unknown role: ${role}`);
  return row;
}

export function assertDispatchTarget(
  settings: Settings,
  role: RoleName,
  attempt: { harness?: string; model?: string } = {},
): { harness: string; model: string } {
  const row = resolveRoleRow(settings, role);
  if (row.mode !== 'dispatch') throw new Error(`role "${role}" is not dispatch`);
  const harness = (row.harness ?? '').trim();
  const model = (row.model ?? '').trim();
  if (attempt.harness !== undefined && attempt.harness !== harness) {
    throw new Error(`role "${role}" is dispatched to harness "${harness}"; refusing "${attempt.harness}"`);
  }
  if (attempt.model !== undefined && attempt.model !== model) {
    throw new Error(`role "${role}" is dispatched to model "${model}"; refusing "${attempt.model}"`);
  }
  if (!Object.hasOwn(HARNESS_ROWS, harness)) {
    throw new Error(`unsupported harness: ${harness}`);
  }
  if (!model) throw new Error('dispatch row requires a model');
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

export function clipRedacted(text: string, max = EXCERPT_LIMIT): string {
  if (max <= 0) return '';
  const limit = Number.isFinite(max) ? Math.floor(max) : EXCERPT_LIMIT;
  if (limit <= 0) return '';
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

function applyEnvelopeUsage(role: Record<string, unknown>, usage: unknown): void {
  const reported = asRecord(role.usage);
  const input = reported?.input;
  const output = reported?.output;
  const missingOrZero = reported == null
    || !isNonNegativeFiniteNumber(input) || !isNonNegativeFiniteNumber(output)
    || (input === 0 && output === 0);
  if (!missingOrZero) return;
  const record = asRecord(usage);
  if (!record || !isNonNegativeFiniteNumber(record.input_tokens) || !isNonNegativeFiniteNumber(record.output_tokens)) return;
  role.usage = { input: record.input_tokens, output: record.output_tokens, parseOk: true };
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
      const timer = setTimeout(() => {
        timedOut = true;
        child?.kill('SIGTERM');
      }, timeoutMs);

      child = spawn(command, args, { cwd, env, stdio: CAPTURE_STDIO });
      closeChildStdin(child);
      child.stdout?.on('data', (chunk) => { stdout = appendCaptured(stdout, chunk); });
      child.stderr?.on('data', (chunk) => { stderr = appendCaptured(stderr, chunk); });
      child.on('error', (err) => {
        clearTimeout(timer);
        reject(err);
      });
      child.on('close', (code) => {
        clearTimeout(timer);
        resolve({ code, stdout, stderr, timedOut });
      });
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
  const command = harness === 'grok' ? (deps.grokCommand?.trim() || row.command) : row.command;
  const safetyPaths = deps.settings.merge?.safetyPaths ?? [];
  const tmpDir = await mkdtemp(join(tmpdir(), 'rt-adapter-'));

  const promptFile = join(tmpDir, 'prompt.txt');
  const systemPromptFile = join(tmpDir, 'system-prompt.txt');

  try {
    await writeFile(promptFile, request.prompt, 'utf8');
    await writeFile(systemPromptFile, ROLE_PROMPTS[request.role], 'utf8');

    const args = row.buildArgs({
      prompt: request.prompt,
      promptFile,
      systemPromptFile,
      cwd: request.worktree,
      model,
      maxTurns: request.maxTurns,
      role: request.role,
      safetyPaths,
      rolePrompt: ROLE_PROMPTS[request.role],
    });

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

export function createAdapter(deps: CreateAdapterDeps): HarnessAdapter {
  if (!deps.spawn) throw new Error('createAdapter requires spawn');
  if (!deps.settings) throw new Error('createAdapter requires settings');
  if (!deps.native) throw new Error('createAdapter requires native');

  return {
    async run(request: RoleRequest): Promise<RoleResult> {
      const row = resolveRoleRow(deps.settings, request.role);
      if (row.mode === 'native') {
        return deps.native.run(request);
      }
      return dispatchRole(deps, request);
    },
  };
}

export { HARNESS_ROWS };
