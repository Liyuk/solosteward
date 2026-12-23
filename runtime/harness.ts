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

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

function num(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0;
}

export function tokensFromUsage(value: unknown): TokenUse {
  const rec = asRecord(value);
  if (!rec) return emptyTokens();
  const input = num(rec.input_tokens ?? rec.input);
  const output = num(rec.output_tokens ?? rec.output);
  const thinking = num(rec.thinking_tokens ?? rec.thinking);
  const cacheRead = num(
    rec.cache_read_tokens
      ?? rec.cache_read_input_tokens
      ?? rec.cached_input_tokens
      ?? rec.cached_tokens
      ?? rec.cacheRead,
  );
  const total = num(rec.total_tokens ?? rec.total) || input + output + thinking;
  return { input, output, thinking, cacheRead, total };
}

/** Estimate conversation context size in tokens from a turn's token usage. */
export function contextTokensFromUsage(tokens?: TokenUse | null): number {
  if (!tokens) return 0;
  const sumWithCache = num(tokens.input) + num(tokens.cacheRead) + num(tokens.output) + num(tokens.thinking);
  return Math.max(num(tokens.total), sumWithCache);
}

export function roleUsage(tokens: TokenUse, parseOk: boolean): NonNullable<RoleResult['usage']> {
  return { input: tokens.input, output: tokens.output, parseOk };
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
export function agyErrorRetryable(stderr: string): boolean {
  for (const line of stderr.split(/\r?\n/)) {
    if (!line.startsWith('AGY_ERROR:')) continue;
    const rest = line.slice('AGY_ERROR:'.length).trim();
    if (/retryable["']?\s*[:=]\s*true/i.test(rest)) return true;
    try {
      const parsed = JSON.parse(rest) as { retryable?: boolean };
      if (parsed?.retryable === true) return true;
    } catch { /* not json */ }
  }
  return false;
}

export function isTransientModelMiss(text: string): boolean {
  return /model[^\n]{0,80}not found|unknown model|model_not_found|no such model/i.test(text);
}

export function isQuotaExhausted(text: string): boolean {
  return /quota[\s_-]*(?:exceeded|exhausted|depleted|limit)|insufficient_quota|rate[\s_-]*limit|too many requests|\b429\b|resource_exhausted|usage[\s_-]*limit|overloaded|credit balance is too low/i.test(text);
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

function isHarnessEnvelope(rec: Record<string, unknown>): boolean {
  if (validateRoleResult(rec)) return true;
  if (asRecord(rec.structured_output) || asRecord(rec.structuredOutput)) return true;
  if (typeof rec.response === 'string' || typeof rec.text === 'string' || typeof rec.result === 'string') return true;
  if (typeof rec.error === 'string' || rec.is_error === true) return true;
  const statusText = typeof rec.status === 'string' ? rec.status.toUpperCase() : '';
  return statusText === 'ERROR' || statusText === 'SUCCESS';
}

function roleResultFromRecord(direct: Record<string, unknown>): RoleResult | null {
  const structured = asRecord(direct.structured_output) ?? asRecord(direct.structuredOutput);
  const responseText = typeof direct.response === 'string' ? direct.response
    : typeof direct.text === 'string' ? direct.text
      : typeof direct.result === 'string' ? direct.result
        : '';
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

function harnessOutcomeFromRecord(
  direct: Record<string, unknown>,
  stderr: string,
  retryableFlag: boolean,
): HarnessOutcome {
  const envelopeTokens = tokensFromUsage(direct.usage);
  const responseText = typeof direct.response === 'string' ? direct.response
    : typeof direct.text === 'string' ? direct.text
      : typeof direct.result === 'string' ? direct.result
        : '';
  const candidate = roleResultFromRecord(direct);
  const statusText = typeof direct.status === 'string' ? direct.status : '';
  const failed = statusText.toUpperCase() === 'ERROR' || direct.is_error === true;
  if (!candidate) {
    const detail = typeof direct.error === 'string' ? direct.error : (responseText || stderr || 'harness reply missed RoleResult');
    const retryable = retryableFlag || isTransientModelMiss(detail) || isQuotaExhausted(detail);
    return { result: bare('error', detail), retryable, tokens: envelopeTokens };
  }
  const result: RoleResult = { ...candidate, runId: randomUUID() };
  if (result.usage == null && (envelopeTokens.input || envelopeTokens.output || envelopeTokens.total)) {
    result.usage = roleUsage(envelopeTokens, true);
  }
  const tokens = result.usage
    ? { ...envelopeTokens, input: result.usage.input, output: result.usage.output, total: envelopeTokens.total || result.usage.input + result.usage.output }
    : envelopeTokens;
  if (failed && result.status === 'ok') result.status = 'error';
  const blob = `${stderr}\n${typeof direct.error === 'string' ? direct.error : ''}\n${result.evidence.join('\n')}`;
  const retryable = retryableFlag || isTransientModelMiss(blob) || isQuotaExhausted(blob);
  return { result, retryable, tokens };
}

export function parseHarnessStdout(stdout: string, stderr: string): HarnessOutcome {
  const retryableFlag = agyErrorRetryable(stderr);
  const objects = extractJsonObjects(stdout);
  if (!objects.length) {
    const detail = stderr || stdout || 'empty harness output';
    return { result: bare('error', detail), retryable: retryableFlag || isQuotaExhausted(detail), tokens: emptyTokens() };
  }
  for (const direct of objects) {
    if (roleResultFromRecord(direct)) return harnessOutcomeFromRecord(direct, stderr, retryableFlag);
  }
  for (const direct of objects) {
    if (isHarnessEnvelope(direct)) return harnessOutcomeFromRecord(direct, stderr, retryableFlag);
  }
  return harnessOutcomeFromRecord(objects[0], stderr, retryableFlag);
}

function firstString(rec: Record<string, unknown>, keys: string[]): string | null {
  for (const key of keys) {
    const val = rec[key];
    if (typeof val === 'string' && val.trim()) return val.trim();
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

/** Parse natural-language session turn output from a harness CLI. */
export function parseSessionStdout(
  stdout: string,
  stderr: string,
  fallbackSessionId?: string,
  exitCode = 0,
): SessionTurnOutcome {
  const retryableFlag = agyErrorRetryable(stderr);
  const direct = extractSessionEnvelope(stdout);
  const fallbackId = fallbackSessionId?.trim() || null;
  if (!direct) {
    const trimmed = stdout.trim();
    if (exitCode === 0 && trimmed) {
      return {
        ok: true,
        sessionId: fallbackId,
        text: trimmed,
        retryable: false,
        timedOut: false,
        tokens: emptyTokens(),
      };
    }
    const detail = stderr || stdout || 'empty harness output';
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
  const tokens = tokensFromUsage(direct.usage);
  const sessionId = firstString(direct, ['session_id', 'sessionId', 'conversation_id', 'conversationId']) ?? fallbackId;
  const text = firstString(direct, ['response', 'text', 'result', 'message']) ?? '';
  const statusText = typeof direct.status === 'string' ? direct.status : '';
  const failed = statusText.toUpperCase() === 'ERROR' || direct.is_error === true || (exitCode !== 0 && !text);
  if (failed) {
    const detail = typeof direct.error === 'string' ? direct.error : (text || stderr || 'session turn failed');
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

export function parseAgyUsage(text: string): UsageProbe {
  const probe: UsageProbe = {
    fiveHourRemaining: null,
    weeklyRemaining: null,
    fiveHourReset: null,
    weeklyReset: null,
  };
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const parts = line.split('\t');
    if (parts.length < 3) continue;
    const label = parts[1] ?? '';
    const rawPercent = (parts[2] ?? '').replace('%', '').trim();
    if (!rawPercent) continue;
    const percent = Number(rawPercent);
    if (!Number.isFinite(percent) || percent < 0 || percent > 100) continue;
    const reset = (parts[3] ?? '').trim() || null;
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
  probe: UsageProbe | null,
  limits: { fiveHourMin: number; weeklyMin: number },
  now: number,
): { pause: boolean; until: string | null; reason: string | null } {
  if (!probe) return { pause: false, until: null, reason: null };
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
  if (probe.fiveHourRemaining != null && probe.fiveHourRemaining < limits.fiveHourMin) {
    reasons.push(`five-hour remaining ${probe.fiveHourRemaining}% < ${limits.fiveHourMin}%`);
    later(probe.fiveHourReset);
  }
  if (probe.weeklyRemaining != null && probe.weeklyRemaining < limits.weeklyMin) {
    reasons.push(`weekly remaining ${probe.weeklyRemaining}% < ${limits.weeklyMin}%`);
    later(probe.weeklyReset);
  }
  if (!reasons.length) return { pause: false, until: null, reason: null };
  if (until && untilMs <= now) until = null;
  return { pause: true, until, reason: reasons.join('; ') };
}

export function splitCommand(template: string, vars: Record<string, string>): string[] {
  const replaced = template.replace(/\{(\w+)\}/g, (_, key: string) => (Object.hasOwn(vars, key) ? vars[key] ?? '' : ''));
  const args: string[] = [];
  const re = /"([^"]*)"|'([^']*)'|(\S+)/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(replaced))) args.push(match[1] ?? match[2] ?? match[3] ?? '');
  return args.filter((part) => part !== '');
}

export type Collected = { code: number; stdout: string; stderr: string };

const MAX_TIMEOUT_MS = 2_147_483_647;

function clampTimeoutMs(timeoutSec: number): number {
  if (!Number.isFinite(timeoutSec)) return timeoutSec > 0 ? MAX_TIMEOUT_MS : 1000;
  if (timeoutSec <= 0) return 1000;
  return Math.min(MAX_TIMEOUT_MS, Math.max(1000, timeoutSec * 1000));
}

export function collect(spawn: ProcessSpawn, command: string, args: string[], options: ProcessSpawnOptions, timeoutSec: number): Promise<Collected> {
  return new Promise((resolve) => {
    let stdout = '';
    let stderr = '';
    let settled = false;
    const finish = (code: number) => {
      if (settled) return;
      settled = true;
      resolve({ code, stdout, stderr });
    };
    let child: ReturnType<ProcessSpawn>;
    try {
      child = spawn(command, args, { ...options, stdio: options.stdio ?? CAPTURE_STDIO });
      closeChildStdin(child);
    } catch (err) {
      stderr = err instanceof Error ? err.message : String(err);
      finish(1);
      return;
    }
    const timer = setTimeout(() => {
      stderr += '\nsolosteward: harness timed out';
      try { child.kill('SIGKILL'); } catch { /* already gone */ }
      finish(124);
    }, clampTimeoutMs(timeoutSec));
    child.stdout?.on('data', (chunk) => { stdout += chunk.toString(); });
    child.stderr?.on('data', (chunk) => { stderr += chunk.toString(); });
    child.on('error', (err) => {
      clearTimeout(timer);
      stderr += err.message;
      finish(1);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      finish(code ?? 1);
    });
  });
}

function shouldRetry(outcome: HarnessOutcome): boolean {
  const blob = `${outcome.result.evidence.join('\n')}\n${outcome.result.status}`;
  return outcome.retryable || isTransientModelMiss(blob) || isQuotaExhausted(blob);
}

export function shouldRetrySession(outcome: SessionTurnOutcome): boolean {
  if (outcome.ok) return false;
  if (outcome.retryable) return true;
  const detail = outcome.error ?? '';
  return isTransientModelMiss(detail) || isQuotaExhausted(detail);
}

function outcomeReason(outcome: HarnessOutcome): string {
  return outcome.result.evidence.join('; ') || outcome.result.status;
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
  let model = request.model;
  if (policy.failedRounds >= 2 && policy.escalationModel) model = policy.escalationModel;
  const once = (next: string) => adapter.run({ ...request, model: next });
  let outcome = await once(model);
  if (outcome.result.status === 'ok' || !shouldRetry(outcome)) {
    return { ...outcome, effectiveHarness: adapter.name, effectiveModel: model };
  }
  outcome = await once(model);
  if (outcome.result.status === 'ok' || !shouldRetry(outcome)) {
    return { ...outcome, effectiveHarness: adapter.name, effectiveModel: model };
  }
  let currentHarness = adapter.name;
  let currentModel = model;
  if (policy.fallbackModel && policy.fallbackModel !== model) {
    await policy.onSwitch?.({
      fromHarness: currentHarness,
      fromModel: currentModel,
      toHarness: adapter.name,
      toModel: policy.fallbackModel,
      reason: outcomeReason(outcome),
    });
    currentModel = policy.fallbackModel;
    outcome = await once(currentModel);
    if (outcome.result.status === 'ok' || !shouldRetry(outcome)) {
      return { ...outcome, effectiveHarness: currentHarness, effectiveModel: currentModel };
    }
  }
  for (const candidate of policy.fallbackChain ?? []) {
    const nextHarness = candidate.harness ?? candidate.adapter.name;
    const nextModel = candidate.model;
    await policy.onSwitch?.({
      fromHarness: currentHarness,
      fromModel: currentModel,
      toHarness: nextHarness,
      toModel: nextModel,
      reason: outcomeReason(outcome),
    });
    currentHarness = nextHarness;
    currentModel = nextModel;
    outcome = await candidate.adapter.run({
      ...request,
      model: nextModel,
      effort: candidate.effort ?? request.effort,
    });
    if (outcome.result.status === 'ok' || !shouldRetry(outcome)) {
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

export function createHarness(input: {
  role: RoleConfig;
  spawn: ProcessSpawn;
  sensitivePaths?: string[];
  native?: AdapterNativeRunner;
  env?: NodeJS.ProcessEnv;
  commandName?: string;
}): HarnessAdapter {
  const harness = input.role.harness;
  if (harness === 'agy') return agyAdapter(input);
  if (harness === 'grok') return grokAdapter(input);
  if (harness === 'command' || input.role.command) return commandAdapter(input);
  throw new Error(`unsupported harness: ${harness || '(empty)'}`);
}

function agyAdapter(input: { role: RoleConfig; spawn: ProcessSpawn; env?: NodeJS.ProcessEnv; commandName?: string }): HarnessAdapter {
  const bin = input.commandName ?? 'agy';
  return {
    name: 'agy',
    supportsJsonSchema: true,
    async usage() {
      const collected = await collect(input.spawn, bin, ['usage'], { env: input.env }, 30);
      if (collected.code !== 0 && !collected.stdout.trim()) return null;
      return parseAgyUsage(collected.stdout);
    },
    async run(request) {
      const schema = JSON.stringify(roleResultSchema());
      const args = [
        '-p', request.prompt,
        '--model', request.model,
        '--effort', request.effort ?? input.role.effort ?? 'medium',
        '--output-format', 'json',
        '--json-schema', schema,
        '--dangerously-skip-permissions',
        '--print-timeout', `${request.timeoutSec}s`,
      ];
      if (!request.write) args.push('--mode', 'plan');
      const collected = await collect(input.spawn, bin, args, { cwd: request.worktree, env: input.env }, request.timeoutSec);
      if (collected.code === 124) {
        return { result: bare('timeout', 'agy timed out'), retryable: false, tokens: emptyTokens() };
      }
      return parseHarnessStdout(collected.stdout, collected.stderr);
    },
    async runSession(request) {
      const args = [
        '-p', request.prompt,
        '--model', request.model,
        '--effort', request.effort ?? input.role.effort ?? 'medium',
        '--output-format', 'json',
        '--dangerously-skip-permissions',
        '--print-timeout', `${request.timeoutSec}s`,
      ];
      if (!request.write) args.push('--mode', 'plan');
      if (request.resume && request.sessionId) args.push('--conversation', request.sessionId);
      const collected = await collect(input.spawn, bin, args, { cwd: request.worktree, env: input.env }, request.timeoutSec);
      if (collected.code === 124) {
        return {
          ok: false,
          sessionId: request.sessionId ?? null,
          text: '',
          retryable: false,
          timedOut: true,
          tokens: emptyTokens(),
          error: 'agy timed out',
        };
      }
      return parseSessionStdout(collected.stdout, collected.stderr, request.sessionId, collected.code);
    },
  };
}

function commandAdapter(input: { role: RoleConfig; spawn: ProcessSpawn; env?: NodeJS.ProcessEnv }): HarnessAdapter {
  const rawTemplate = input.role.command;
  if (!rawTemplate) throw new Error('command harness requires a command template');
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
    const dir = await mkdtemp(join(tmpdir(), 'rt-prompt-'));
    const promptFile = join(dir, 'prompt.txt');
    try {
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
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }

  return {
    name: 'command',
    supportsJsonSchema,
    async run(request) {
      const prompt = supportsJsonSchema ? request.prompt : `${request.prompt}\n\n${ROLE_RESULT_CONTRACT}`;
      const schema = supportsJsonSchema ? JSON.stringify(roleResultSchema()) : '';
      const collected = await execTemplate({
        prompt,
        model: request.model,
        effort: request.effort,
        write: request.write,
        schema,
        worktree: request.worktree,
        timeoutSec: request.timeoutSec,
        role: request.role,
      });
      if (!collected) return { result: bare('error', 'empty command template'), retryable: false, tokens: emptyTokens() };
      if (collected.code === 124) {
        return { result: bare('timeout', 'command harness timed out'), retryable: false, tokens: emptyTokens() };
      }
      return parseHarnessStdout(collected.stdout, collected.stderr);
    },
    async runSession(request) {
      const collected = await execTemplate({
        prompt: request.prompt,
        model: request.model,
        effort: request.effort,
        write: request.write,
        schema: '',
        worktree: request.worktree,
        timeoutSec: request.timeoutSec,
        role: request.role ?? 'supervisor',
        sessionId: request.sessionId,
        resume: request.resume,
      });
      if (!collected) {
        return {
          ok: false,
          sessionId: request.sessionId ?? null,
          text: '',
          retryable: false,
          timedOut: false,
          tokens: emptyTokens(),
          error: 'empty command template',
        };
      }
      if (collected.code === 124) {
        return {
          ok: false,
          sessionId: request.sessionId ?? null,
          text: '',
          retryable: false,
          timedOut: true,
          tokens: emptyTokens(),
          error: 'command harness timed out',
        };
      }
      return parseSessionStdout(collected.stdout, collected.stderr, request.sessionId, collected.code);
    },
  };
}

function grokAdapter(input: { role: RoleConfig; spawn: ProcessSpawn; sensitivePaths?: string[]; native?: AdapterNativeRunner; env?: NodeJS.ProcessEnv }): HarnessAdapter {
  const native = input.native ?? { run: async () => { throw new Error('grok role is dispatch'); } };
  return {
    name: 'grok',
    supportsJsonSchema: false,
    async usage() {
      const collected = await collect(input.spawn, 'grok', ['usage', '--json'], { env: input.env }, 30);
      if (!collected.stdout.trim()) return null;
      try {
        const parsed = JSON.parse(collected.stdout) as { plan?: { weeklyLimit?: { percent?: number; reset?: string } }; usedPercent?: number };
        const used = typeof parsed.usedPercent === 'number'
          ? parsed.usedPercent
          : parsed.plan?.weeklyLimit?.percent;
        if (typeof used !== 'number' || !Number.isFinite(used)) return null;
        return {
          fiveHourRemaining: null,
          weeklyRemaining: Math.min(100, Math.max(0, 100 - used)),
          fiveHourReset: null,
          weeklyReset: typeof parsed.plan?.weeklyLimit?.reset === 'string' ? parsed.plan.weeklyLimit.reset : null,
        };
      } catch {
        return null;
      }
    },
    async run(request) {
      const settings = grokSettings(request.model, input.sensitivePaths ?? []);
      const adapter = createAdapter({ settings, native, spawn: input.spawn, parentEnv: input.env });
      const prompt = `${request.prompt}\n\n${ROLE_RESULT_CONTRACT}`;
      const result = await adapter.run({
        role: grokRole(request.role),
        prompt,
        worktree: request.worktree,
        timeoutMs: request.timeoutSec * 1000,
        maxTurns: 60,
        write: request.write,
      });
      const tokens = result.usage
        ? { input: result.usage.input, output: result.usage.output, thinking: 0, cacheRead: 0, total: result.usage.input + result.usage.output }
        : emptyTokens();
      const detail = result.evidence.join('\n');
      const retryable = result.status === 'error' && (isTransientModelMiss(detail) || isQuotaExhausted(detail));
      return { result, retryable, tokens };
    },
  };
}
