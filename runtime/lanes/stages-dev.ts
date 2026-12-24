import { existsSync } from 'node:fs';
import { join } from 'node:path';
import type { HarnessOutcome } from '../harness.ts';
import { clipRedacted, failureSignature, oneLine, redactDiff } from '../redact.ts';
import type { LaneState, TokenUse } from '../registry.ts';
import { resolveProfileRole, selectLaneProfile, type LaneProfile } from '../routing.ts';
import type { ProcessSpawn } from '../types.ts';
import { failureCause, isTestPath, promptFor, remember, resumeContext, runLaneHarness, runSpawn } from './helpers.ts';
import { blockOrRecover, needIssue, worktreeFor } from './reconcile.ts';
import type { IssueCard, LaneRuntime, Step } from './types.ts';

const DEFAULT_BASE_BRANCH = 'main';

function isDataObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isPayloadError(err: unknown): boolean {
  return err instanceof TypeError || err instanceof RangeError;
}

function readField(record: object, key: string): unknown {
  try {
    return (record as Record<string, unknown>)[key];
  } catch {
    return undefined;
  }
}

function writeField(record: object, key: string, value: unknown): void {
  try {
    (record as Record<string, unknown>)[key] = value;
  } catch {
    // Hostile setters must not surface TypeError into a lane stage.
  }
}

function readMethod(host: object, key: string): ((...args: unknown[]) => unknown) | null {
  const value = readField(host, key);
  return typeof value === 'function' ? value as (...args: unknown[]) => unknown : null;
}

function hasNul(value: string): boolean {
  return value.includes('\0');
}

function stripNul(value: string): string {
  return hasNul(value) ? value.split('\0').join('') : value;
}

function asText(value: unknown): string {
  return typeof value === 'string' ? stripNul(value) : '';
}

function runtimeObject(rt: unknown): Record<string, unknown> | null {
  return isDataObject(rt) ? rt : null;
}

function laneObject(lane: unknown): LaneState | null {
  return isDataObject(lane) ? lane as LaneState : null;
}

function childObject(rt: object, key: string): Record<string, unknown> | null {
  const value = readField(rt, key);
  return isDataObject(value) ? value : null;
}

/** Positive counters floor; non-finite, negative, and non-numeric values become 0. */
function normalizeCounter(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return 0;
  return Math.floor(value);
}

function normalizeNonNegative(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return 0;
  return Math.floor(value);
}

function finiteNonNegative(value: unknown): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value)) return undefined;
  return value < 0 ? 0 : value;
}

function readTimeout(config: object | null, primary: string, fallback: string): number {
  if (!config) return 0;
  return finiteNonNegative(readField(config, primary))
    ?? finiteNonNegative(readField(config, fallback))
    ?? 0;
}

function clock(nowMs: unknown): number {
  if (typeof nowMs !== 'function') return 0;
  try {
    const raw: unknown = Reflect.apply(nowMs, undefined, []);
    if (typeof raw === 'number' && Number.isFinite(raw) && raw >= 0) return raw;
  } catch (err) {
    if (!isPayloadError(err)) throw err;
  }
  return 0;
}

function elapsedMs(nowMs: unknown, started: number): number {
  const delta = clock(nowMs) - started;
  return Number.isFinite(delta) && delta > 0 ? delta : 0;
}

function readStatus(value: unknown): string {
  if (typeof value !== 'string' || hasNul(value)) return 'error';
  const trimmed = value.trim();
  return trimmed || 'error';
}

function readEvidence(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const out: string[] = [];
  try {
    for (const item of value) {
      if (typeof item === 'string') out.push(stripNul(item));
    }
  } catch {
    return out;
  }
  return out;
}

function readTokens(value: unknown): Omit<TokenUse, 'step'> | null {
  return isDataObject(value) ? value as Omit<TokenUse, 'step'> : null;
}

function readModel(value: unknown): string | null {
  if (typeof value !== 'string' || hasNul(value)) return null;
  const trimmed = value.trim();
  return trimmed || null;
}

function readSensitivePaths(config: object | null): string[] {
  if (!config) return [];
  const value = readField(config, 'sensitivePaths');
  if (!Array.isArray(value)) return [];
  const out: string[] = [];
  try {
    for (const item of value) {
      if (typeof item === 'string' && !hasNul(item) && item.trim()) out.push(item);
    }
  } catch {
    return out;
  }
  return out;
}

function readCheckCommand(config: object | null): string {
  if (!config) return '';
  const value = readField(config, 'checkCommand');
  if (typeof value !== 'string' || hasNul(value)) return '';
  return value.trim();
}

function readExecPath(deps: object | null): string {
  if (!deps) return process.execPath;
  const value = readField(deps, 'execPath');
  if (typeof value !== 'string' || hasNul(value) || value.trim() === '') return process.execPath;
  return value;
}

function readEnv(deps: object | null): NodeJS.ProcessEnv | undefined {
  if (!deps) return undefined;
  const value = readField(deps, 'env');
  return isDataObject(value) ? value as NodeJS.ProcessEnv : undefined;
}

function readBranch(value: unknown): string {
  if (typeof value !== 'string' || hasNul(value)) return DEFAULT_BASE_BRANCH;
  const trimmed = value.trim();
  return trimmed || DEFAULT_BASE_BRANCH;
}

function readPathList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const out: string[] = [];
  try {
    for (const item of value) {
      if (typeof item !== 'string' || hasNul(item) || item.trim() === '') continue;
      out.push(item);
    }
  } catch {
    return out;
  }
  return out;
}

function readExitCode(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return 1;
  return Math.trunc(value);
}

function normalizeSpawn(value: unknown): { code: number; stdout: string; stderr: string } {
  if (!isDataObject(value)) return { code: 1, stdout: '', stderr: '' };
  return {
    code: readExitCode(readField(value, 'code')),
    stdout: asText(readField(value, 'stdout')),
    stderr: asText(readField(value, 'stderr')),
  };
}

function headFallback(lane: object): string | null {
  const head = readField(lane, 'head');
  return typeof head === 'string' && !hasNul(head) ? head : null;
}

function issueNumber(issue: IssueCard): number {
  return typeof issue.number === 'number' && Number.isSafeInteger(issue.number) && issue.number > 0
    ? issue.number
    : 0;
}

function issueTitle(issue: IssueCard): string {
  return asText(issue.title);
}

function issueLabels(issue: IssueCard): string[] {
  if (!Array.isArray(issue.labels)) return [];
  return issue.labels.filter((label): label is string => typeof label === 'string' && !hasNul(label));
}

function readProfile(value: unknown): LaneProfile | undefined {
  return value === 'deep' || value === 'standard' ? value : undefined;
}

function ensureTokens(lane: object): void {
  if (!Array.isArray(readField(lane, 'tokens'))) writeField(lane, 'tokens', []);
}

function readExcerpt(rt: object, lane: object): string {
  const excerpts = readField(rt, 'excerpts');
  const id = readField(lane, 'id');
  if (excerpts !== null && typeof excerpts === 'object' && typeof id === 'string' && !hasNul(id)) {
    const get = readMethod(excerpts, 'get');
    if (get) {
      try {
        const value = Reflect.apply(get, excerpts, [id]);
        if (typeof value === 'string') return stripNul(value);
      } catch (err) {
        if (!isPayloadError(err)) throw err;
      }
    }
  }
  const last = readField(lane, 'lastFailure');
  if (!isDataObject(last)) return '';
  return asText(readField(last, 'excerpt'));
}

async function invoke(host: object, key: string, args: unknown[]): Promise<{ ok: true; value: unknown } | { ok: false }> {
  const fn = readMethod(host, key);
  if (!fn) return { ok: false };
  try {
    return { ok: true, value: await Reflect.apply(fn, host, args) };
  } catch (err) {
    if (isPayloadError(err)) return { ok: false };
    throw err;
  }
}

async function readBaseBranch(rt: object): Promise<string> {
  const forge = childObject(rt, 'forge');
  if (!forge) return DEFAULT_BASE_BRANCH;
  const result = await invoke(forge, 'defaultBranch', []);
  return result.ok ? readBranch(result.value) : DEFAULT_BASE_BRANCH;
}

async function readChangedFiles(git: object, worktree: string, baseRef: string): Promise<string[]> {
  const result = await invoke(git, 'changedFiles', [worktree, baseRef]);
  return result.ok ? readPathList(result.value) : [];
}

async function readSafeHead(rt: object, worktree: string, fallback: string | null): Promise<string | null> {
  const result = await invoke(rt, 'safeHead', [worktree, fallback]);
  if (!result.ok) return fallback;
  if (typeof result.value === 'string' && !hasNul(result.value)) return result.value;
  if (result.value === null) return null;
  return fallback;
}

function recordFailure(rt: object, lane: LaneState, stage: string, kind: string, detail: string): void {
  const fn = readMethod(rt, 'recordFailure');
  if (!fn) return;
  try {
    Reflect.apply(fn, rt, [lane, stage, kind, detail]);
  } catch (err) {
    if (!isPayloadError(err)) throw err;
  }
}

async function recordReceipt(
  rt: object,
  lane: LaneState,
  entry: {
    stage: string;
    role: string;
    model: string | null;
    status: string;
    durationMs: number;
    tokens: Omit<TokenUse, 'step'> | null;
    headBefore: string | null;
    headAfter: string | null;
    checkExit: number | null;
    excerpt: string;
    signature?: string;
  },
): Promise<void> {
  const fn = readMethod(rt, 'recordReceipt');
  if (!fn) return;
  try {
    await Reflect.apply(fn, rt, [lane, entry]);
  } catch (err) {
    if (!isPayloadError(err)) throw err;
  }
}

function readCheckFailure(value: unknown): { sig: string; repeated: boolean } {
  if (!isDataObject(value)) return { sig: '', repeated: false };
  const sig = readField(value, 'sig');
  return {
    sig: typeof sig === 'string' ? stripNul(sig) : '',
    repeated: readField(value, 'repeated') === true,
  };
}

function recordCheckFailure(rt: object, lane: LaneState, output: string): { sig: string; repeated: boolean } {
  const fn = readMethod(rt, 'recordCheckFailure');
  if (!fn) return { sig: '', repeated: false };
  try {
    return readCheckFailure(Reflect.apply(fn, rt, [lane, 'local-check', 'local-check', output]));
  } catch (err) {
    if (!isPayloadError(err)) throw err;
    return { sig: '', repeated: false };
  }
}

async function sameFailureReason(rt: object, fixRound: number, sig: string): Promise<string> {
  const fallback = `same failure round ${fixRound}`;
  const fn = readMethod(rt, 'sameFailureReason');
  if (!fn) return fallback;
  try {
    const raw: unknown = await Reflect.apply(fn, rt, [fixRound, sig]);
    if (typeof raw !== 'string') return fallback;
    return stripNul(raw) || fallback;
  } catch (err) {
    if (!isPayloadError(err)) throw err;
    return fallback;
  }
}

function isUnavailableWorktree(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  return err.message === 'lane git.ensureWorktree failed'
    || err.message === 'lane git.ensureWorktree is unavailable'
    || err.message === 'lane git.ensureWorktree returned an invalid path'
    || err.message === 'Invalid lane runtime'
    || err.message.startsWith('Invalid lane issue');
}

async function safeWorktree(rt: LaneRuntime, lane: LaneState): Promise<string | null> {
  const runtime = runtimeObject(rt);
  const git = runtime ? childObject(runtime, 'git') : null;
  if (!git || !readMethod(git, 'ensureWorktree')) return null;
  try {
    const worktree = await worktreeFor(rt, lane);
    if (typeof worktree !== 'string' || hasNul(worktree) || worktree.trim() === '') return null;
    return worktree;
  } catch (err) {
    if (isPayloadError(err) || isUnavailableWorktree(err)) return null;
    throw err;
  }
}

function existingTests(worktree: string, files: string[]): string[] {
  const tests: string[] = [];
  for (const file of files) {
    if (!isTestPath(file)) continue;
    try {
      if (existsSync(join(worktree, file))) tests.push(file);
    } catch (err) {
      if (!isPayloadError(err)) throw err;
    }
  }
  return tests;
}

function sanitizeOutcome(raw: unknown): HarnessOutcome {
  const root = isDataObject(raw) ? raw : {};
  const result = readField(root, 'result');
  const resultObj = isDataObject(result) ? result : {};
  const status = readStatus(readField(resultObj, 'status'));
  const safeStatus = status === 'ok' || status === 'timeout' || status === 'budget' ? status : 'error';
  const runId = readField(resultObj, 'runId');
  return {
    result: {
      runId: typeof runId === 'string' ? stripNul(runId) : '',
      status: safeStatus,
      verdict: null,
      head: null,
      artifacts: [],
      evidence: readEvidence(readField(resultObj, 'evidence')),
      usage: null,
    },
    retryable: readField(root, 'retryable') === true,
    tokens: (readTokens(readField(root, 'tokens')) ?? null) as HarnessOutcome['tokens'],
  };
}

function guardedRuntime(rt: Record<string, unknown>): LaneRuntime {
  const nowMs = () => clock(readField(rt, 'nowMs'));
  const harnessFor = readMethod(rt, 'harnessFor');
  return new Proxy(rt, {
    get(target, key, receiver) {
      if (key === 'nowMs') return nowMs;
      if (key === 'harnessFor' && harnessFor) {
        return (role: unknown, profile: unknown) => {
          let adapter: unknown;
          try {
            adapter = Reflect.apply(harnessFor, target, [role, profile]);
          } catch (err) {
            if (!isPayloadError(err)) throw err;
            adapter = undefined;
          }
          const run = isDataObject(adapter) ? readMethod(adapter, 'run') : null;
          if (!adapter || !run) {
            return { run: async () => sanitizeOutcome(undefined) };
          }
          return {
            ...(adapter as Record<string, unknown>),
            run: async (request: unknown) => {
              try {
                return sanitizeOutcome(await Reflect.apply(run, adapter, [request]));
              } catch (err) {
                if (!isPayloadError(err)) throw err;
                return sanitizeOutcome(undefined);
              }
            },
          };
        };
      }
      return Reflect.get(target, key, receiver);
    },
  }) as LaneRuntime;
}

function unpackHarness(raw: unknown): {
  status: string;
  evidence: string[];
  tokens: Omit<TokenUse, 'step'> | null;
  model: string | null;
  outcome: unknown;
} {
  const root = isDataObject(raw) ? raw : {};
  const outcome = readField(root, 'outcome');
  const outcomeObj = isDataObject(outcome) ? outcome : {};
  const result = readField(outcomeObj, 'result');
  const resultObj = isDataObject(result) ? result : {};
  return {
    status: readStatus(readField(resultObj, 'status')),
    evidence: readEvidence(readField(resultObj, 'evidence')),
    tokens: readTokens(readField(outcomeObj, 'tokens')),
    model: readModel(readField(root, 'model')),
    outcome,
  };
}

function causeText(status: string, evidence: string[], timeoutSec: number): string {
  try {
    return failureCause({
      result: {
        runId: '',
        status: status as HarnessOutcome['result']['status'],
        verdict: null,
        head: null,
        artifacts: [],
        evidence,
        usage: null,
      },
      retryable: false,
      tokens: null as unknown as HarnessOutcome['tokens'],
    }, timeoutSec);
  } catch (err) {
    if (!isPayloadError(err)) throw err;
    return `last: ${status}`;
  }
}

async function safeRemember(lane: object, stage: string, outcome: unknown): Promise<void> {
  if (!isDataObject(outcome) || !isDataObject(readField(outcome, 'result'))) return;
  ensureTokens(lane);
  try {
    await remember(lane as LaneState, stage, outcome as HarnessOutcome);
  } catch (err) {
    if (!isPayloadError(err)) throw err;
  }
}

function selectProfile(lane: object, failedRounds: number, labels?: string[]): LaneProfile {
  try {
    return selectLaneProfile({
      labels,
      failedRounds,
      currentProfile: readProfile(readField(lane, 'profile')),
    });
  } catch (err) {
    if (!isPayloadError(err)) throw err;
    return 'standard';
  }
}

async function safeResume(git: unknown, lane: LaneState, worktree: string, timeoutSec: number): Promise<string> {
  if (!isDataObject(git)) return '';
  try {
    const resume = await resumeContext(git as LaneRuntime['git'], lane, worktree, timeoutSec);
    return typeof resume === 'string' ? stripNul(resume) : '';
  } catch (err) {
    if (!isPayloadError(err)) throw err;
    return '';
  }
}

async function safeSpawn(
  spawn: ProcessSpawn,
  command: string,
  args: string[],
  cwd: string,
  timeoutSec: number,
  env: NodeJS.ProcessEnv | undefined,
): Promise<{ code: number; stdout: string; stderr: string }> {
  try {
    return normalizeSpawn(await runSpawn(spawn, command, args, cwd, timeoutSec, env));
  } catch (err) {
    if (!isPayloadError(err)) throw err;
    return { code: 1, stdout: '', stderr: '' };
  }
}

async function guardStep(body: () => Promise<Step>): Promise<Step> {
  try {
    return await body();
  } catch (err) {
    if (isPayloadError(err)) return 'stop';
    throw err;
  }
}

async function implementStage(rt: unknown, lane: unknown): Promise<Step> {
  const runtime = runtimeObject(rt);
  const state = laneObject(lane);
  if (!runtime || !state) return 'stop';
  const issue = await needIssue(runtime as LaneRuntime, state);
  if (!issue) return 'stop';
  const worktree = await safeWorktree(runtime as LaneRuntime, state);
  if (!worktree) return 'stop';
  const config = childObject(runtime, 'config');
  const timeoutSec = readTimeout(config, 'implementTimeoutSec', 'checkTimeoutSec');
  const failedRounds = normalizeCounter(readField(state, 'failedRounds'));
  writeField(state, 'failedRounds', failedRounds);
  const resume = await safeResume(readField(runtime, 'git'), state, worktree, timeoutSec);
  const extra = [
    'Implement the issue in this worktree. Commit on the current branch. Do not push.',
    resume,
  ].filter(Boolean).join('\n\n');
  const headBefore = await readSafeHead(runtime, worktree, headFallback(state));
  const started = clock(readField(runtime, 'nowMs'));
  const profile = selectProfile(state, failedRounds, issueLabels(issue));
  writeField(state, 'profile', profile);
  let roleConfig: ReturnType<typeof resolveProfileRole>;
  try {
    roleConfig = resolveProfileRole(config as LaneRuntime['config'], 'implementer', profile);
  } catch (err) {
    if (isPayloadError(err)) return 'stop';
    throw err;
  }
  const title = issueTitle(issue);
  const number = issueNumber(issue);
  let packed: ReturnType<typeof unpackHarness>;
  try {
    const prompt = promptFor('implementer', { ...issue, title, number, labels: issueLabels(issue) }, extra);
    packed = unpackHarness(await runLaneHarness(guardedRuntime(runtime), state, 'implement', 'implementer', {
      role: 'implementer',
      prompt,
      worktree,
      write: true,
      model: typeof roleConfig.model === 'string' && !hasNul(roleConfig.model) ? roleConfig.model : '',
      effort: typeof roleConfig.effort === 'string' && !hasNul(roleConfig.effort) ? roleConfig.effort : undefined,
      timeoutSec,
    }));
  } catch (err) {
    if (isPayloadError(err)) return 'stop';
    throw err;
  }
  const durationMs = elapsedMs(readField(runtime, 'nowMs'), started);
  await safeRemember(state, 'implement', packed.outcome);
  const evidenceText = packed.evidence.join('\n');
  if (packed.status !== 'ok') {
    const headAfter = await readSafeHead(runtime, worktree, headBefore);
    const detail = evidenceText || `implementer ${packed.status}`;
    recordFailure(runtime, state, 'implement', packed.status, detail);
    await recordReceipt(runtime, state, {
      stage: 'implement',
      role: 'implementer',
      model: packed.model,
      status: packed.status,
      durationMs,
      tokens: packed.tokens,
      headBefore,
      headAfter,
      checkExit: null,
      excerpt: detail,
    });
    const nextFailed = failedRounds + 1;
    writeField(state, 'failedRounds', nextFailed);
    writeField(state, 'lastLog', oneLine(`implementer ${packed.status}`));
    const maxFixRounds = normalizeNonNegative(config ? readField(config, 'maxFixRounds') : undefined);
    if (nextFailed >= maxFixRounds) {
      return blockOrRecover(runtime as LaneRuntime, state, `implementer failed after the retry budget (${causeText(packed.status, packed.evidence, timeoutSec)})`);
    }
    return 'pause';
  }
  const base = await readBaseBranch(runtime);
  const git = childObject(runtime, 'git');
  if (!git) return 'stop';
  const committed = await invoke(git, 'commitAll', [worktree, oneLine(`ss: ${title}`, 72)]);
  const head = committed.ok && typeof committed.value === 'string' && !hasNul(committed.value) && committed.value.trim()
    ? committed.value
    : '';
  writeField(state, 'head', head || headBefore);
  await recordReceipt(runtime, state, {
    stage: 'implement',
    role: 'implementer',
    model: packed.model,
    status: packed.status,
    durationMs,
    tokens: packed.tokens,
    headBefore,
    headAfter: head || headBefore,
    checkExit: null,
    excerpt: evidenceText,
  });
  writeField(state, 'lastLog', `implemented #${number}`);
  if (!head) {
    recordFailure(runtime, state, 'implement', 'no-commit', 'implementer produced no commit');
    return blockOrRecover(runtime as LaneRuntime, state, 'implementer produced no commit');
  }
  const ahead = await invoke(git, 'ahead', [worktree, `origin/${base}`]);
  const moved = ahead.ok && ahead.value === true;
  writeField(state, 'stage', moved ? 'local-check' : 'implement');
  if (!moved) {
    recordFailure(runtime, state, 'implement', 'no-commit', 'implementer produced no commit');
    return blockOrRecover(runtime as LaneRuntime, state, 'implementer produced no commit');
  }
  return 'continue';
}

async function failCheckStage(rt: unknown, lane: unknown, output: unknown): Promise<Step> {
  const runtime = runtimeObject(rt);
  const state = laneObject(lane);
  if (!runtime || !state) return 'stop';
  const text = asText(output);
  const fixRound = normalizeCounter(readField(state, 'fixRound'));
  const failedRounds = normalizeCounter(readField(state, 'failedRounds'));
  writeField(state, 'fixRound', fixRound);
  writeField(state, 'failedRounds', failedRounds);
  const { sig, repeated } = recordCheckFailure(runtime, state, text);
  const config = childObject(runtime, 'config');
  const maxFixRounds = normalizeNonNegative(config ? readField(config, 'maxFixRounds') : undefined);
  if (fixRound >= maxFixRounds) {
    return blockOrRecover(runtime as LaneRuntime, state, `local check stayed red (${oneLine(text, 160)})`);
  }
  if (repeated) {
    return blockOrRecover(runtime as LaneRuntime, state, await sameFailureReason(runtime, fixRound, sig));
  }
  const nextFix = fixRound + 1;
  writeField(state, 'fixRound', nextFix);
  writeField(state, 'failedRounds', nextFix - 1);
  writeField(state, 'profile', selectProfile(state, nextFix - 1));
  writeField(state, 'stage', 'fix');
  writeField(state, 'lastLog', 'local check failed');
  return 'continue';
}

async function recordCheckResult(
  rt: object,
  lane: LaneState,
  input: {
    status: string;
    started: number;
    headBefore: string | null;
    checkExit: number;
    excerpt: string;
    signature?: string;
  },
): Promise<void> {
  await recordReceipt(rt, lane, {
    stage: 'local-check',
    role: 'local-check',
    model: null,
    status: input.status,
    durationMs: elapsedMs(readField(rt, 'nowMs'), input.started),
    tokens: null,
    headBefore: input.headBefore,
    headAfter: input.headBefore,
    checkExit: input.checkExit,
    excerpt: input.excerpt,
    signature: input.signature,
  });
}

async function localCheckStage(rt: unknown, lane: unknown): Promise<Step> {
  const runtime = runtimeObject(rt);
  const state = laneObject(lane);
  if (!runtime || !state) return 'stop';
  const worktree = await safeWorktree(runtime as LaneRuntime, state);
  if (!worktree) return 'stop';
  const config = childObject(runtime, 'config');
  const deps = childObject(runtime, 'deps');
  const git = childObject(runtime, 'git');
  const base = await readBaseBranch(runtime);
  const files = git ? await readChangedFiles(git, worktree, `origin/${base}`) : [];
  const tests = existingTests(worktree, files);
  const timeout = readTimeout(config, 'checkTimeoutSec', 'checkTimeoutSec');
  const headBefore = await readSafeHead(runtime, worktree, headFallback(state));
  const started = clock(readField(runtime, 'nowMs'));
  const checkCommand = readCheckCommand(config);
  const commands: string[] = [];
  if (tests.length) commands.push(`node --test ${tests.join(' ')}`);
  if (checkCommand) commands.push(checkCommand);
  const checkSummaryCommand = commands.length ? commands.join(' && ') : 'none';
  const sensitivePaths = readSensitivePaths(config);
  const spawn = deps ? readMethod(deps, 'spawn') : null;
  const env = readEnv(deps);
  let lastExit = 0;
  const failRun = async (command: string, args: string[], prefix: string): Promise<Step | null> => {
    const run = spawn
      ? await safeSpawn(spawn as ProcessSpawn, command, args, worktree, timeout, env)
      : { code: 1, stdout: '', stderr: 'spawn unavailable' };
    lastExit = run.code;
    if (run.code === 0) return null;
    const msg = `${prefix}\n${run.stdout}\n${run.stderr}`;
    writeField(state, 'lastLocalCheck', { command: checkSummaryCommand, exit: run.code, head: headBefore });
    await recordCheckResult(runtime, state, {
      status: run.code === 124 ? 'timeout' : 'error',
      started,
      headBefore,
      checkExit: run.code,
      excerpt: msg,
      signature: failureSignature(redactDiff(msg, sensitivePaths)),
    });
    return failCheckStage(runtime, state, msg);
  };
  if (tests.length) {
    const failed = await failRun(readExecPath(deps), ['--test', ...tests], 'local tests failed');
    if (failed) return failed;
  }
  if (checkCommand) {
    const failed = await failRun('sh', ['-c', checkCommand], 'check command failed');
    if (failed) return failed;
  }
  writeField(state, 'lastLocalCheck', { command: checkSummaryCommand, exit: lastExit, head: headBefore });
  await recordCheckResult(runtime, state, {
    status: 'ok',
    started,
    headBefore,
    checkExit: lastExit,
    excerpt: '',
  });
  writeField(state, 'lastLog', 'local check passed');
  writeField(state, 'stage', 'pr');
  return 'continue';
}

async function fixStage(rt: unknown, lane: unknown): Promise<Step> {
  const runtime = runtimeObject(rt);
  const state = laneObject(lane);
  if (!runtime || !state) return 'stop';
  const issue = await needIssue(runtime as LaneRuntime, state);
  if (!issue) return 'stop';
  const worktree = await safeWorktree(runtime as LaneRuntime, state);
  if (!worktree) return 'stop';
  const config = childObject(runtime, 'config');
  const rawExcerpt = readExcerpt(runtime, state);
  const excerpt = clipRedacted(redactDiff(rawExcerpt, readSensitivePaths(config)), 2000);
  const timeoutSec = readTimeout(config, 'fixTimeoutSec', 'checkTimeoutSec');
  const resume = await safeResume(readField(runtime, 'git'), state, worktree, timeoutSec);
  const extra = [
    `Fix the failure below. Commit on the current branch. Do not push.\n\n${excerpt}`,
    resume,
  ].filter(Boolean).join('\n\n');
  const headBefore = await readSafeHead(runtime, worktree, headFallback(state));
  const failedRounds = normalizeCounter(readField(state, 'failedRounds'));
  const fixRound = normalizeCounter(readField(state, 'fixRound'));
  writeField(state, 'failedRounds', failedRounds);
  writeField(state, 'fixRound', fixRound);
  const started = clock(readField(runtime, 'nowMs'));
  const profile = selectProfile(state, failedRounds, issueLabels(issue));
  writeField(state, 'profile', profile);
  let roleConfig: ReturnType<typeof resolveProfileRole>;
  try {
    roleConfig = resolveProfileRole(config as LaneRuntime['config'], 'fixer', profile);
  } catch (err) {
    if (isPayloadError(err)) return 'stop';
    throw err;
  }
  const number = issueNumber(issue);
  let packed: ReturnType<typeof unpackHarness>;
  try {
    const prompt = promptFor('fixer', { ...issue, title: issueTitle(issue), number, labels: issueLabels(issue) }, extra);
    packed = unpackHarness(await runLaneHarness(guardedRuntime(runtime), state, 'fix', 'fixer', {
      role: 'fixer',
      prompt,
      worktree,
      write: true,
      model: typeof roleConfig.model === 'string' && !hasNul(roleConfig.model) ? roleConfig.model : '',
      effort: typeof roleConfig.effort === 'string' && !hasNul(roleConfig.effort) ? roleConfig.effort : undefined,
      timeoutSec,
    }));
  } catch (err) {
    if (isPayloadError(err)) return 'stop';
    throw err;
  }
  const durationMs = elapsedMs(readField(runtime, 'nowMs'), started);
  await safeRemember(state, 'fix', packed.outcome);
  const evidenceText = packed.evidence.join('\n');
  if (packed.status !== 'ok') {
    const headAfter = await readSafeHead(runtime, worktree, headBefore);
    const detail = evidenceText || `fixer ${packed.status}`;
    recordFailure(runtime, state, 'fix', packed.status, detail);
    await recordReceipt(runtime, state, {
      stage: 'fix',
      role: 'fixer',
      model: packed.model,
      status: packed.status,
      durationMs,
      tokens: packed.tokens,
      headBefore,
      headAfter,
      checkExit: null,
      excerpt: detail,
    });
    return blockOrRecover(runtime as LaneRuntime, state, `fixer failed (${causeText(packed.status, packed.evidence, timeoutSec)})`);
  }
  const git = childObject(runtime, 'git');
  if (!git) return 'stop';
  const message = `ss: fix #${number} round ${fixRound}`.slice(0, 72);
  const committed = await invoke(git, 'commitAll', [worktree, message]);
  const head = committed.ok && typeof committed.value === 'string' && !hasNul(committed.value) && committed.value.trim()
    ? committed.value
    : '';
  if (!head) {
    recordFailure(runtime, state, 'fix', 'no-commit', 'fixer produced no commit');
    return blockOrRecover(runtime as LaneRuntime, state, 'fixer produced no commit');
  }
  writeField(state, 'head', head);
  await recordReceipt(runtime, state, {
    stage: 'fix',
    role: 'fixer',
    model: packed.model,
    status: packed.status,
    durationMs,
    tokens: packed.tokens,
    headBefore,
    headAfter: head,
    checkExit: null,
    excerpt: evidenceText,
  });
  writeField(state, 'reviewedHead', null);
  writeField(state, 'stage', 'local-check');
  writeField(state, 'lastLog', `fixer round ${fixRound} committed`);
  return 'continue';
}

export function implement(rt: LaneRuntime, lane: LaneState): Promise<Step> {
  return guardStep(() => implementStage(rt, lane));
}

export function failCheck(rt: LaneRuntime, lane: LaneState, output: string): Promise<Step> {
  return guardStep(() => failCheckStage(rt, lane, output));
}

export function localCheck(rt: LaneRuntime, lane: LaneState): Promise<Step> {
  return guardStep(() => localCheckStage(rt, lane));
}

export function fix(rt: LaneRuntime, lane: LaneState): Promise<Step> {
  return guardStep(() => fixStage(rt, lane));
}
