import { appendFile, mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import {
  createHarness,
  runWithPolicy,
  type FallbackCandidate,
  type FallbackSwitch,
  type HarnessAdapter,
  type HarnessOutcome,
  type HarnessRequest,
} from '../harness.ts';
import { stripHtmlComments } from '../intake.ts';
import type { LaneRoleName, ProjectConfig } from '../project-config.ts';
import { oneLine } from '../redact.ts';
import { appendProjectLog, projectDir, type LaneState, type TokenUse } from '../registry.ts';
import { resolveProfileRole, selectLaneProfile, type LaneProfile } from '../routing.ts';
import { BudgetCircuitBreakerError, checkBudgetLimits, recordDailyBudgetUsage } from '../safety.ts';
import { CAPTURE_STDIO, closeChildStdin, type ProcessSpawn, type RoleResult } from '../types.ts';
import type { IssueCard, LaneForge, LaneGit, LaneRuntime, PullCard } from './types.ts';

const MAX_TIMEOUT_MS = 2_147_483_647;
const DEFAULT_TIMEOUT_MS = 600_000;
const DEFAULT_WORKTREE_PRUNE_INTERVAL_MS = 15 * 60 * 1000;
const MAX_TIMESTAMP_MS = 8.64e15;
const lastWorktreePruneAt = new WeakMap<object, number>();

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function asRecord(value: unknown): Record<string, unknown> {
  return isRecord(value) ? value : {};
}

function readKey(value: unknown, key: string): unknown {
  if (value === null || (typeof value !== 'object' && typeof value !== 'function')) return undefined;
  try {
    return (value as Record<string, unknown>)[key];
  } catch {
    return undefined;
  }
}

function cleanString(value: unknown): string {
  return typeof value === 'string' && !value.includes('\0') ? value : '';
}

function positiveIssue(value: unknown): number | null {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : null;
}

function issueToken(value: unknown): string {
  const issue = positiveIssue(value);
  return issue == null ? '0' : String(issue);
}

function finiteNumber(value: unknown, fallback = 0): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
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

function callLog(log: unknown, line: string): void {
  if (typeof log !== 'function') return;
  try {
    log(line);
  } catch {
    // Logging must not mask the caller's result.
  }
}

function readTimestamp(nowMs: unknown): number {
  let raw: unknown = Number.NaN;
  try {
    if (typeof nowMs === 'function') raw = nowMs();
  } catch {
    raw = Number.NaN;
  }
  if (typeof raw === 'number' && Number.isFinite(raw) && Math.abs(raw) <= MAX_TIMESTAMP_MS) return raw;
  return Date.now();
}

function cleanPath(value: unknown): string | null {
  if (typeof value !== 'string' || value.length === 0 || value.includes('\0')) return null;
  return value;
}

function stringList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((item): item is string => typeof item === 'string' && !item.includes('\0'));
}

function malformedTextField(entry: Record<string, unknown>, keys: string[]): boolean {
  try {
    return keys.some((key) => {
      if (!Object.hasOwn(entry, key) || entry[key] == null) return false;
      return typeof entry[key] !== 'string' || (entry[key] as string).includes('\0');
    });
  } catch {
    return true;
  }
}

function failedHarness(detail: string): { outcome: HarnessOutcome; model: string } {
  const text = oneLine(errorText(detail), 500);
  return {
    model: '',
    outcome: {
      result: {
        runId: '',
        status: 'error',
        verdict: null,
        head: null,
        artifacts: [],
        evidence: text ? [text] : [],
        usage: null,
      },
      retryable: false,
      tokens: { input: 0, output: 0, thinking: 0, cacheRead: 0, total: 0 },
    },
  };
}

function isBudgetError(err: unknown): err is BudgetCircuitBreakerError {
  try {
    return err instanceof BudgetCircuitBreakerError;
  } catch {
    return false;
  }
}

function isContainedError(err: unknown): boolean {
  if (isBudgetError(err)) return false;
  try {
    if (err instanceof TypeError || err instanceof RangeError) return true;
    if (err instanceof Error) return false;
  } catch {
    return true;
  }
  return true;
}

function tokenRecord(value: unknown, step: unknown): TokenUse {
  const rec = isRecord(value) ? value : {};
  return {
    // Lane stage is authoritative. Harness TokenUse has no step; defaulting
    // this to "" made remember() store a blank step instead of implement/fix/review.
    step: cleanString(step),
    input: finiteNumber(rec.input),
    output: finiteNumber(rec.output),
    thinking: finiteNumber(rec.thinking),
    cacheRead: finiteNumber(rec.cacheRead),
    total: finiteNumber(rec.total),
  };
}

function normalizeOutcome(outcome: unknown, step: unknown): HarnessOutcome | null {
  if (!isRecord(outcome) || !isRecord(outcome.result)) return null;
  const result = outcome.result;
  const status = result.status === 'ok' || result.status === 'timeout' || result.status === 'error' || result.status === 'budget'
    ? result.status
    : 'error';
  const verdict = result.verdict === 'pass' || result.verdict === 'reject' || result.verdict === 'block' ? result.verdict : null;
  const usage = isRecord(result.usage) ? result.usage as unknown as RoleResult['usage'] : null;
  return {
    result: {
      runId: cleanString(result.runId),
      status,
      verdict,
      head: cleanString(result.head) || null,
      artifacts: stringList(result.artifacts),
      evidence: stringList(result.evidence),
      usage,
    },
    retryable: outcome.retryable === true,
    // Missing or non-object tokens mean "no usage", not a measured zero.
    // Callers such as stage receipts distinguish null from a zeroed TokenUse.
    tokens: (isRecord(outcome.tokens) ? tokenRecord(outcome.tokens, step) : null) as HarnessOutcome['tokens'],
    ...(typeof outcome.effectiveHarness === 'string' && !outcome.effectiveHarness.includes('\0')
      ? { effectiveHarness: outcome.effectiveHarness }
      : {}),
    ...(typeof outcome.effectiveModel === 'string' && !outcome.effectiveModel.includes('\0')
      ? { effectiveModel: outcome.effectiveModel }
      : {}),
  };
}

export function prSignOff(env: NodeJS.ProcessEnv = process.env): string {
  const raw = readKey(env, 'RT_PR_SIGN_OFF');
  if (typeof raw !== 'string' || raw.includes('\0')) return '';
  return raw.trim();
}

export function laneBranch(issue: number): string {
  return `ss/${issueToken(issue)}`;
}

export function legacyLaneBranch(issue: number): string {
  return `rt/${issueToken(issue)}`;
}

export function pullRequestBody(issue: number, env: NodeJS.ProcessEnv = process.env): string {
  const signOff = prSignOff(env);
  const label = issueToken(issue);
  return signOff ? `Closes #${label}\n\n${signOff}\n` : `Closes #${label}\n`;
}

export function blockedNote(reason: string): string {
  const text = typeof reason === 'string' ? reason.replaceAll('\0', '') : '';
  return `<!-- ss:note -->\n${oneLine(text, 1200)}\n`;
}

export function displayStage(lane: LaneState): string {
  if (!isRecord(lane)) return '';
  const stage = cleanString(lane.stage);
  if (stage === 'fix') {
    const round = Number.isFinite(lane.fixRound) ? Math.max(1, Math.floor(lane.fixRound as number)) : 1;
    return `fix ${round}`;
  }
  return stage;
}

export function isTestPath(path: string): boolean {
  if (typeof path !== 'string' || path.includes('\0')) return false;
  return /(^|\/)test\/.+\.(mjs|cjs|js|ts)$/.test(path) || /\.(test|spec)\.(mjs|cjs|js|ts|tsx)$/.test(path);
}

function isValidPathToken(path: string): boolean {
  return path.length > 0 && !path.includes('\0') && !path.split('/').some((seg) => seg.length === 0 || /^\.+$/.test(seg));
}

export function listedPaths(body: string): string[] {
  if (typeof body !== 'string') return [];
  const text = stripHtmlComments(body.replaceAll('\0', ''));
  const found = new Set<string>();
  const filesLine = text.match(/^Files:\s*(.+)$/im);
  if (filesLine) {
    for (const part of filesLine[1].split(/[\s,]+/)) {
      const cleaned = part.replace(/^[`'"(\[{]+|[`'"\])},.;:!?]+$/g, '');
      if (isValidPathToken(cleaned) && (cleaned.includes('/') || /\.[A-Za-z0-9]+$/.test(cleaned))) {
        found.add(cleaned);
      }
    }
  }
  for (const match of text.matchAll(/(?:^|[\s`'"(\[{,])((?:[\w.-]+\/)+[\w.-]+\.[A-Za-z0-9]+)/g)) {
    if (isValidPathToken(match[1])) found.add(match[1]);
  }
  return [...found];
}

export function isPullMergeable(pr: PullCard): boolean {
  if (!isRecord(pr)) return false;
  const mergeable = pr.mergeable;
  if (mergeable != null) {
    if (mergeable === false) return false;
    if (typeof mergeable === 'string' && mergeable.replaceAll('\0', '').trim().toUpperCase() === 'CONFLICTING') return false;
  }
  if (typeof pr.mergeStateStatus === 'string') {
    const status = pr.mergeStateStatus.replaceAll('\0', '').trim().toUpperCase();
    if (status === 'DIRTY' || status === 'DRAFT' || status === 'UNSTABLE') return false;
  }
  return true;
}

export function hasLabel(issue: IssueCard, name: string): boolean {
  if (typeof name !== 'string' || name.includes('\0')) return false;
  const labels = readKey(issue, 'labels');
  return Array.isArray(labels) && labels.includes(name);
}

export function hasStateLabel(issue: IssueCard, tag: string): boolean {
  if (typeof tag !== 'string' || tag.includes('\0')) return false;
  return hasLabel(issue, `ss:${tag}`) || hasLabel(issue, `rt:${tag}`);
}

async function findPull(forge: Record<string, unknown>, branch: string): Promise<PullCard | null> {
  if (typeof forge.findPull !== 'function') return null;
  try {
    const found = await forge.findPull(branch);
    return found ?? null;
  } catch {
    return null;
  }
}

export async function findLanePull(forge: LaneForge, issue: number): Promise<PullCard | null> {
  if (!isRecord(forge)) return null;
  return (await findPull(forge, laneBranch(issue))) ?? (await findPull(forge, legacyLaneBranch(issue)));
}

export async function activeLaneBranch(forge: LaneForge, issue: number): Promise<string> {
  try {
    const pr = await findLanePull(forge, issue);
    if (isRecord(pr) && typeof pr.branch === 'string' && !pr.branch.includes('\0')) {
      const branch = pr.branch.trim();
      if (branch) return branch;
    }
  } catch {
    // Fall back to the canonical lane branch.
  }
  return laneBranch(issue);
}

function compareIssueNumbers(left: unknown, right: unknown): number {
  const diff = finiteNumber(left) - finiteNumber(right);
  return Number.isFinite(diff) ? diff : 0;
}

export function byAge(a: IssueCard, b: IssueCard): number {
  const left = asRecord(a);
  const right = asRecord(b);
  const aCreated = typeof left.createdAt === 'string' ? left.createdAt : '';
  const bCreated = typeof right.createdAt === 'string' ? right.createdAt : '';
  if (aCreated && bCreated) {
    const ta = Date.parse(aCreated);
    const tb = Date.parse(bCreated);
    if (Number.isFinite(ta) && Number.isFinite(tb)) {
      if (ta !== tb) return ta - tb;
      return compareIssueNumbers(left.number, right.number);
    }
    if (aCreated !== bCreated) return aCreated < bCreated ? -1 : 1;
  }
  return compareIssueNumbers(left.number, right.number);
}

export function promptFor(role: string, issue: IssueCard, extra: string): string {
  const issueRec = asRecord(issue);
  const body = typeof issueRec.body === 'string' ? issueRec.body.replaceAll('\0', '') : '';
  const paths = listedPaths(body);
  const files = paths.length ? `Target files:\n${paths.map((p) => `- ${p}`).join('\n')}\n` : '';
  return [
    `Role: ${cleanString(role)}`,
    `Issue #${issueToken(issueRec.number)}`,
    cleanString(issueRec.title),
    stripHtmlComments(body),
    files,
    cleanString(extra),
  ].filter(Boolean).join('\n\n');
}

export async function resumeContext(
  git: LaneGit,
  lane: LaneState,
  worktree: string,
  timeoutSec: number,
): Promise<string> {
  if (!isRecord(lane)) return '';
  const hasFailure = lane.lastFailure != null && (lane.lastFailure as unknown) !== false;
  const failedRounds = lane.failedRounds;
  if (!hasFailure && (typeof failedRounds !== 'number' || !Number.isFinite(failedRounds) || failedRounds <= 0)) return '';
  if (!isRecord(git) || typeof git.status !== 'function') return '';
  const wt = cleanPath(worktree);
  if (!wt) return '';
  let status: unknown;
  try {
    status = await git.status(wt);
  } catch {
    return '';
  }
  if (!isRecord(status)) return '';
  const dirty = stringList(status.dirty);
  const stat = cleanString(status.stat);
  if (!dirty.length && !stat) return '';
  const failure = isRecord(lane.lastFailure) ? lane.lastFailure : null;
  const timeout = finiteNumber(timeoutSec);
  const prevStatus = failure?.kind === 'timeout' ? `timeout after ${timeout}s` : 'error';
  const parts = [`Previous attempt status: ${prevStatus}`];
  if (dirty.length) parts.push(`Uncommitted files:\n${dirty.join('\n')}`);
  if (stat) parts.push(`Diff stat:\n${stat}`);
  parts.push('Continue from the existing worktree changes. Do not start over.');
  return parts.join('\n\n');
}

export function roleWrites(stage: string): boolean {
  return stage === 'implement' || stage === 'fix';
}

export function buildFallbackCandidates(input: {
  config: ProjectConfig;
  spawn: ProcessSpawn;
  env?: NodeJS.ProcessEnv;
  makeHarness?: typeof createHarness;
}): FallbackCandidate[] {
  if (!isRecord(input) || !isRecord(input.config)) return [];
  const chain = input.config.fallbackChain;
  if (!Array.isArray(chain)) return [];
  const make = typeof input.makeHarness === 'function' ? input.makeHarness : createHarness;
  const env = input.env == null
    ? undefined
    : (typeof input.env === 'object' ? input.env as NodeJS.ProcessEnv : undefined);
  const sensitivePaths = stringList(input.config.sensitivePaths);
  const out: FallbackCandidate[] = [];
  for (const entry of chain) {
    if (!isRecord(entry) || malformedTextField(entry, ['harness', 'model', 'effort', 'command'])) continue;
    try {
      const adapter = make({
        role: entry as ProjectConfig['roles']['implementer'],
        spawn: input.spawn,
        sensitivePaths,
        env,
      });
      if (adapter == null || typeof (adapter as { run?: unknown }).run !== 'function') continue;
      const candidate: FallbackCandidate = {
        adapter: adapter as HarnessAdapter,
        model: cleanString(entry.model),
      };
      const harness = cleanString(entry.harness);
      if (harness) candidate.harness = harness;
      const effort = cleanString(entry.effort);
      if (effort) candidate.effort = effort;
      out.push(candidate);
    } catch {
      // Skip malformed entries and throwing harness factories.
    }
  }
  return out;
}

export async function recordLaneFallbackSwitch(
  rt: LaneRuntime,
  lane: LaneState,
  stage: string,
  role: LaneRoleName,
  sw: FallbackSwitch,
): Promise<void> {
  const laneRec = asRecord(lane);
  const swRec = asRecord(sw);
  const laneId = cleanString(laneRec.id).trim() || 'unknown';
  const stageText = cleanString(stage).trim() || 'unknown';
  const fromHarness = cleanString(swRec.fromHarness).trim() || 'unknown';
  const fromModel = cleanString(swRec.fromModel).trim() || 'unknown';
  const toHarness = cleanString(swRec.toHarness).trim() || 'unknown';
  const toModel = cleanString(swRec.toModel).trim() || 'unknown';
  const reason = cleanString(swRec.reason);
  const note = `lane ${laneId} ${stageText} fallback switch: ${fromHarness}/${fromModel} -> ${toHarness}/${toModel} (${oneLine(reason, 120)})`;
  if (isRecord(rt)) callLog(rt.log, note);
  if (!isRecord(rt) || !isRecord(rt.deps)) return;
  const home = cleanPath(rt.deps.home);
  const slug = cleanPath(rt.deps.slug);
  if (!home || !slug) return;
  let at = new Date().toISOString();
  try {
    at = new Date(readTimestamp(rt.nowMs)).toISOString();
  } catch {
    at = new Date().toISOString();
  }
  try {
    await appendProjectLog(home, slug, note);
  } catch {
    // Best-effort journal logging.
  }
  try {
    const dir = join(projectDir(home, slug), 'state');
    await mkdir(dir, { recursive: true });
    const row = {
      at,
      scope: 'lane',
      slug,
      issue: positiveIssue(laneRec.issue),
      lane: laneId,
      stage: stageText,
      role: cleanString(role).trim() || 'unknown',
      fromHarness,
      fromModel,
      toHarness,
      toModel,
      reason: oneLine(reason, 200),
    };
    await appendFile(join(dir, 'fallback-switches.jsonl'), `${JSON.stringify(row)}\n`);
  } catch {
    // Best-effort journal logging.
  }
}

export async function runLaneHarness(
  rt: LaneRuntime,
  lane: LaneState,
  stage: string,
  role: LaneRoleName,
  request: HarnessRequest,
): Promise<{ outcome: HarnessOutcome; model: string }> {
  if (!isRecord(rt) || !isRecord(lane)) return failedHarness('invalid lane runtime');
  const now = readTimestamp(rt.nowMs);
  let budget: ReturnType<typeof checkBudgetLimits>;
  try {
    budget = checkBudgetLimits({
      lane: lane as LaneState,
      state: rt.state,
      config: rt.config,
      nowMs: now,
    });
  } catch (err) {
    if (isBudgetError(err)) throw err;
    return failedHarness(errorText(err));
  }
  if (budget.tripped) {
    throw new BudgetCircuitBreakerError(budget.reason, budget.scope, budget.metric, budget.used, budget.limit);
  }
  const failedRounds = finiteNumber(lane.failedRounds);
  let profile: LaneProfile = 'standard';
  try {
    profile = selectLaneProfile({
      failedRounds: lane.failedRounds as number,
      currentProfile: lane.profile as LaneProfile,
    });
    lane.profile = profile;
  } catch (err) {
    if (!isContainedError(err)) throw err;
  }
  let roleConfig: { model?: unknown; effort?: unknown };
  try {
    roleConfig = resolveProfileRole(rt.config, role, profile);
  } catch (err) {
    if (isBudgetError(err) || !isContainedError(err)) throw err;
    return failedHarness(errorText(err));
  }
  const deps = asRecord(rt.deps);
  let fallbackChain: FallbackCandidate[] = [];
  try {
    fallbackChain = buildFallbackCandidates({
      config: rt.config,
      spawn: deps.spawn as ProcessSpawn,
      env: deps.env as NodeJS.ProcessEnv | undefined,
      makeHarness: deps.createHarness as typeof createHarness | undefined,
    });
  } catch (err) {
    if (!isContainedError(err)) throw err;
    fallbackChain = [];
  }
  let model = '';
  try {
    if (typeof rt.effectiveModel === 'function') {
      const next = rt.effectiveModel(role, failedRounds, profile);
      if (typeof next === 'string' && !next.includes('\0')) model = next;
    }
  } catch (err) {
    if (!isContainedError(err)) throw err;
  }
  let baseModel: unknown;
  try {
    const roles = isRecord(rt.config) ? readKey(rt.config, 'roles') : undefined;
    const row = isRecord(roles) ? readKey(roles, role) : undefined;
    baseModel = isRecord(row) ? row.model : undefined;
  } catch {
    baseModel = undefined;
  }
  const hasProfileModelOverride = Boolean(
    typeof roleConfig.model === 'string' && roleConfig.model && roleConfig.model !== baseModel,
  );
  const requestRec = asRecord(request);
  const reqModel = cleanString(requestRec.model);
  const reqEffort = cleanString(requestRec.effort);
  const roleModel = cleanString(roleConfig.model);
  const roleEffort = cleanString(roleConfig.effort);
  // Empty cwd is process.cwd(). Refuse blank, NUL, symbol, and other non-paths
  // before harnessFor so a malformed worktree cannot run against the repo root.
  const worktree = cleanPath(requestRec.worktree);
  if (worktree == null || worktree.trim() === '') return failedHarness('invalid worktree');
  const effectiveRequest: HarnessRequest = {
    role: cleanString(requestRec.role) || cleanString(role),
    prompt: typeof requestRec.prompt === 'string' ? requestRec.prompt.replaceAll('\0', '') : '',
    worktree,
    write: requestRec.write === true,
    model: roleModel || reqModel,
    effort: roleEffort || reqEffort || undefined,
    timeoutSec: finiteNumber(requestRec.timeoutSec),
  };
  let outcome: unknown;
  try {
    if (typeof rt.harnessFor !== 'function') return failedHarness('missing harness');
    const adapter = rt.harnessFor(role, profile);
    if (adapter == null || typeof (adapter as { run?: unknown }).run !== 'function') {
      return failedHarness('missing harness');
    }
    const config = asRecord(rt.config);
    outcome = await runWithPolicy(adapter as HarnessAdapter, effectiveRequest, {
      fallbackModel: cleanString(config.fallbackModel) || undefined,
      escalationModel: hasProfileModelOverride ? undefined : (cleanString(config.escalationModel) || undefined),
      failedRounds,
      fallbackChain,
      onSwitch: async (sw) => {
        if (isRecord(sw) && typeof sw.toModel === 'string' && !sw.toModel.includes('\0')) model = sw.toModel;
        await recordLaneFallbackSwitch(rt as LaneRuntime, lane as LaneState, stage, role, sw);
      },
    });
  } catch (err) {
    if (isBudgetError(err) || !isContainedError(err)) throw err;
    return failedHarness(errorText(err));
  }
  const normalized = normalizeOutcome(outcome, stage);
  if (!normalized) return failedHarness('malformed harness outcome');
  try {
    recordDailyBudgetUsage(rt.state, isRecord(outcome) ? outcome.tokens as TokenUse : normalized.tokens, readTimestamp(rt.nowMs));
  } catch (err) {
    if (isBudgetError(err) || !isContainedError(err)) throw err;
  }
  if (normalized.effectiveModel) model = normalized.effectiveModel;
  return { outcome: normalized, model };
}

export async function remember(lane: LaneState, stage: string, outcome: HarnessOutcome): Promise<void> {
  if (!isRecord(lane)) return;
  const step = cleanString(stage);
  const outcomeRec = isRecord(outcome) ? outcome : null;
  const tokens = outcomeRec && isRecord(outcomeRec.tokens) ? outcomeRec.tokens : null;
  if (Array.isArray(lane.tokens) && tokens) {
    try {
      // Stage wins over a blank or stale tokens.step from normalizeOutcome.
      lane.tokens.push({ ...tokens, step } as TokenUse);
    } catch {
      // Mutation failures must not surface as TypeError.
    }
  }
  const result = outcomeRec && isRecord(outcomeRec.result) ? outcomeRec.result : null;
  const rawRunId = result ? result.runId : undefined;
  const runId = typeof rawRunId === 'string' && !rawRunId.includes('\0') ? rawRunId.trim() || null : null;
  try {
    if (roleWrites(step)) lane.writerRunId = runId;
    if (step === 'review') lane.reviewRunId = runId;
  } catch {
    // Frozen lane records are ignored.
  }
}

export function failureCause(outcome: HarnessOutcome, timeoutSec: number): string {
  const result = isRecord(outcome) ? asRecord(outcome.result) : {};
  const status = cleanString(result.status) || 'error';
  const timeout = finiteNumber(timeoutSec);
  if (status === 'timeout') return `last: timeout after ${timeout}s`;
  const detail = oneLine(stringList(result.evidence).join('; '), 160);
  return detail ? `last: ${status}: ${detail}` : `last: ${status}`;
}

export type Collected = { code: number; stdout: string; stderr: string };

function boundTimeoutMs(timeoutSec: number): number {
  if (timeoutSec === Infinity) return MAX_TIMEOUT_MS;
  if (!Number.isFinite(timeoutSec)) return DEFAULT_TIMEOUT_MS;
  return Math.min(MAX_TIMEOUT_MS, Math.max(1000, Math.round(timeoutSec * 1000)));
}

function chunkText(chunk: unknown): string {
  try {
    if (typeof chunk === 'string') return chunk;
    if (chunk == null || typeof chunk === 'symbol') return '';
    if (typeof chunk === 'number' || typeof chunk === 'boolean' || typeof chunk === 'bigint') return String(chunk);
    const toString = (chunk as { toString?: unknown }).toString;
    if (typeof toString !== 'function') return '';
    const text = toString.call(chunk);
    return typeof text === 'string' ? text : '';
  } catch {
    return '';
  }
}

function envHasNul(env: object): boolean {
  try {
    for (const key of Object.keys(env)) {
      if (key.includes('\0')) return true;
      const val = (env as Record<string, unknown>)[key];
      if (typeof val === 'string' && val.includes('\0')) return true;
    }
    return false;
  } catch {
    return true;
  }
}

function cleanArgs(value: unknown): string[] | null {
  if (!Array.isArray(value)) return null;
  const args: string[] = [];
  for (const item of value) {
    if (typeof item !== 'string' || item.includes('\0')) return null;
    args.push(item);
  }
  return args;
}

export function runSpawn(
  spawn: ProcessSpawn,
  command: string,
  args: string[],
  cwd: string,
  timeoutSec: number,
  env?: NodeJS.ProcessEnv,
): Promise<Collected> {
  return new Promise((resolve) => {
    let stdout = '';
    let stderr = '';
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const finish = (code: number) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      resolve({ code, stdout, stderr });
    };
    const commandOk = cleanPath(command);
    const cwdOk = cleanPath(cwd);
    const argsOk = cleanArgs(args);
    if (typeof spawn !== 'function' || !commandOk || !cwdOk || !argsOk) {
      finish(1);
      return;
    }
    if (env != null && (typeof env !== 'object' || envHasNul(env))) {
      finish(1);
      return;
    }
    let child: unknown;
    try {
      child = spawn(commandOk, argsOk, { cwd: cwdOk, env, stdio: CAPTURE_STDIO });
      if (!isRecord(child)) {
        finish(1);
        return;
      }
      closeChildStdin(child as unknown as Parameters<typeof closeChildStdin>[0]);
    } catch {
      finish(1);
      return;
    }
    timer = setTimeout(() => {
      try {
        if (typeof child.kill === 'function') child.kill('SIGKILL');
      } catch {
        // already gone
      }
      finish(124);
    }, boundTimeoutMs(timeoutSec));
    try {
      const stdoutStream = child.stdout;
      const stderrStream = child.stderr;
      if (isRecord(stdoutStream) && typeof stdoutStream.on === 'function') {
        stdoutStream.on('data', (chunk: unknown) => { stdout += chunkText(chunk); });
      }
      if (isRecord(stderrStream) && typeof stderrStream.on === 'function') {
        stderrStream.on('data', (chunk: unknown) => { stderr += chunkText(chunk); });
      }
      if (typeof child.on !== 'function') {
        finish(1);
        return;
      }
      child.on('error', () => { finish(1); });
      child.on('close', (code: unknown) => {
        finish(typeof code === 'number' && Number.isFinite(code) ? code : 1);
      });
    } catch {
      finish(1);
    }
  });
}

export async function cleanupLaneWorktree(rt: LaneRuntime, issue: number, branch?: string): Promise<void> {
  const safeIssue = positiveIssue(issue);
  if (!isRecord(rt) || safeIssue == null) return;
  if (branch !== undefined && cleanPath(branch) == null && branch !== '') return;
  const git = rt.git;
  if (!isRecord(git) || typeof git.removeWorktree !== 'function') return;
  const safeBranch = branch === undefined ? undefined : (cleanPath(branch) ?? undefined);
  if (branch !== undefined && safeBranch == null) return;
  try {
    await git.removeWorktree(safeIssue, safeBranch);
  } catch (err) {
    callLog(rt.log, `lane worktree cleanup failed for #${safeIssue}: ${oneLine(errorText(err))}`);
  }
}

function activeIssues(lanes: unknown[]): Set<number> {
  const active = new Set<number>();
  for (const lane of lanes) {
    if (!isRecord(lane)) continue;
    const issue = lane.issue;
    if (typeof issue === 'number' && Number.isSafeInteger(issue)) active.add(issue);
  }
  return active;
}

export async function maybePruneStaleWorktrees(
  git: LaneGit,
  lanes: LaneState[],
  nowMs: () => number,
  log: (line: string) => void,
  intervalMs: number = DEFAULT_WORKTREE_PRUNE_INTERVAL_MS,
): Promise<number> {
  if (!isRecord(git) || typeof git.pruneWorktrees !== 'function') return 0;
  if (!Array.isArray(lanes)) return 0;
  const now = readTimestamp(nowMs);
  const safeInterval = typeof intervalMs === 'number' && Number.isFinite(intervalMs) && intervalMs >= 0
    ? intervalMs
    : DEFAULT_WORKTREE_PRUNE_INTERVAL_MS;
  const prev = lastWorktreePruneAt.get(git);
  if (prev != null && now >= prev && now - prev < safeInterval) return 0;
  lastWorktreePruneAt.set(git, now);
  try {
    const removed = await git.pruneWorktrees(activeIssues(lanes));
    const count = typeof removed === 'number' && Number.isFinite(removed) && removed > 0 ? removed : 0;
    if (count > 0) callLog(log, `pruned ${count} stale worktree${count === 1 ? '' : 's'}`);
    return typeof removed === 'number' && Number.isFinite(removed) ? removed : 0;
  } catch (err) {
    callLog(log, `stale worktree prune failed: ${oneLine(errorText(err))}`);
    return 0;
  }
}
