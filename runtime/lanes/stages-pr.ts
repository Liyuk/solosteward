import { assertLanePush } from '../git-github.ts';
import type { HarnessOutcome, TokenUse } from '../harness.ts';
import { diffHasSecret, oneLine, redactDiff } from '../redact.ts';
import { appendOutcomeEvent, appendProjectLog, appendVetoEvent, type LaneState } from '../registry.ts';
import {
  boundReviewDiff,
  checksPhase,
  describeFailedChecks,
  detectWorktreeMutation,
  isUnassignedCancelled,
  matchesRequiredCheck,
  MAX_CI_RERUNS,
  snapshotWorktreeStatus,
  summarizeDiffStat,
} from './checks.ts';
import { release } from './claim.ts';
import {
  activeLaneBranch,
  cleanupLaneWorktree,
  findLanePull,
  isTestPath,
  laneBranch,
  listedPaths,
  promptFor,
  pullRequestBody,
  remember,
  runLaneHarness,
} from './helpers.ts';
import { blockOrRecover, needIssue } from './reconcile.ts';
import type { CheckCard, IssueCard, LaneForge, LaneRuntime, Step } from './types.ts';

const DEFAULT_BASE_BRANCH = 'main';
const FAILURE_TEXT = 'required CI failed';
const EMPTY_TOKENS: TokenUse = { input: 0, output: 0, thinking: 0, cacheRead: 0, total: 0 };

type AnyFn = (...args: unknown[]) => unknown;

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isOperationalError(err: unknown): err is Error {
  return err instanceof Error && !(err instanceof TypeError) && !(err instanceof RangeError);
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
    // Hostile setters must not surface TypeError into a lane cycle.
  }
}

function deleteField(record: object, key: string): void {
  try {
    delete (record as Record<string, unknown>)[key];
  } catch {
    // Hostile objects must not surface TypeError into a lane cycle.
  }
}

function asFn(value: unknown): AnyFn | null {
  return typeof value === 'function' ? value as AnyFn : null;
}

function describe(value: unknown): string {
  try {
    if (typeof value === 'string') return value.includes('\0') ? value.split('\0').join('') : value;
    if (typeof value === 'symbol') return Symbol.prototype.toString.call(value);
    if (value === null) return 'null';
    if (value === undefined) return 'undefined';
    if (typeof value === 'number') return Number.isFinite(value) ? String(value) : 'number';
    if (typeof value === 'boolean' || typeof value === 'bigint') return String(value);
    return Object.prototype.toString.call(value);
  } catch {
    return 'unknown';
  }
}

function errorText(err: unknown): string {
  try {
    if (err instanceof Error) {
      const message = err.message;
      if (typeof message === 'string' && message) {
        return message.includes('\0') ? message.split('\0').join('') : message;
      }
    }
  } catch {
    return 'unknown';
  }
  return describe(err);
}

function hasNul(value: string): boolean {
  return value.includes('\0');
}

function child(record: object, key: string): Record<string, unknown> | null {
  const value = readField(record, key);
  return isRecord(value) ? value : null;
}

function positiveInt(value: unknown): number | undefined {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value <= 0) return undefined;
  return value;
}

function normalizeNonNegativeInt(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return 0;
  const floored = Math.floor(value);
  return Number.isFinite(floored) ? floored : 0;
}

function maxFixRoundsOf(config: object | null): number {
  if (!config) return 0;
  const value = readField(config, 'maxFixRounds');
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return 0;
  return value;
}

function readClock(nowMs: unknown): number {
  if (typeof nowMs !== 'function') return Number.NaN;
  try {
    const raw: unknown = Reflect.apply(nowMs, undefined, []);
    return typeof raw === 'number' ? raw : Number.NaN;
  } catch {
    return Number.NaN;
  }
}

function safeIsoTimestamp(ms: unknown): string {
  if (typeof ms === 'number' && Number.isFinite(ms)) {
    try {
      const date = new Date(ms);
      if (Number.isFinite(date.getTime())) return date.toISOString();
    } catch {
      // Fall through to the wall clock.
    }
  }
  return new Date().toISOString();
}

function laneLabel(lane: object): string {
  const id = readField(lane, 'id');
  if (typeof id === 'string') return hasNul(id) ? id.split('\0').join('') : id;
  if (typeof id === 'number' && Number.isFinite(id)) return String(id);
  return '?';
}

function telemetryTarget(rt: object): { home: string; slug: string } | null {
  const deps = child(rt, 'deps');
  if (!deps) return null;
  const home = readField(deps, 'home');
  const slug = readField(deps, 'slug');
  if (typeof home !== 'string' || typeof slug !== 'string') return null;
  if (!home || !slug || hasNul(home) || hasNul(slug)) return null;
  return { home, slug };
}

function laneRef(lane: object, issue: number): string {
  const pr = positiveInt(readField(lane, 'pr'));
  return pr !== undefined ? `pr:${pr}` : `issue:${issue}`;
}

function asDiff(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

function asHead(value: unknown): string {
  if (typeof value !== 'string' || hasNul(value)) return '';
  return value.trim();
}

function usablePath(value: unknown): string | null {
  if (typeof value !== 'string' || hasNul(value) || value.trim() === '') return null;
  return value;
}

function sanitizeBaseBranch(value: unknown): string {
  if (typeof value !== 'string' || hasNul(value)) return DEFAULT_BASE_BRANCH;
  const trimmed = value.trim();
  return trimmed || DEFAULT_BASE_BRANCH;
}

function normalizeBranch(branch: unknown, issue: number): string {
  if (typeof branch !== 'string' || hasNul(branch)) return laneBranch(issue);
  const trimmed = branch.trim();
  return trimmed || laneBranch(issue);
}

function stringEntries(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const out: string[] = [];
  try {
    for (const item of value) {
      if (typeof item === 'string' && !hasNul(item)) out.push(item);
    }
  } catch {
    return out;
  }
  return out;
}

function evidenceLines(value: unknown): string[] {
  return stringEntries(value);
}

function asCheckList(value: unknown): object[] {
  if (!Array.isArray(value)) return [];
  const out: object[] = [];
  try {
    for (const item of value) {
      if (isRecord(item)) out.push(item);
    }
  } catch {
    return out;
  }
  return out;
}

function checkName(check: object): string {
  const name = readField(check, 'name');
  return typeof name === 'string' && !hasNul(name) ? name : '';
}

function checkDetail(check: object): string {
  const value = readField(check, 'conclusion') ?? readField(check, 'status');
  if (typeof value === 'string') return hasNul(value) ? '' : value;
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  if (typeof value === 'boolean' || value == null) return String(value);
  return '';
}

function rerunId(check: object): string {
  const workflowRunId = readField(check, 'workflowRunId');
  if (typeof workflowRunId === 'string' && !hasNul(workflowRunId)) {
    const trimmed = workflowRunId.trim();
    if (trimmed) return trimmed;
  }
  const runId = readField(check, 'runId');
  if (typeof runId === 'string' && !hasNul(runId)) return runId.trim();
  return '';
}

function sensitivePathsOf(config: object | null): string[] {
  if (!config) return [];
  return stringEntries(readField(config, 'sensitivePaths'));
}

function reviewTimeout(config: object | null): number {
  if (!config) return 0;
  const chosen = readField(config, 'reviewTimeoutSec') ?? readField(config, 'checkTimeoutSec');
  if (typeof chosen !== 'number' || !Number.isFinite(chosen) || chosen < 0) return 0;
  return chosen;
}

function roleRequestFields(config: object | null): { model: string; effort: string | undefined } {
  if (!config) return { model: '', effort: undefined };
  const roles = child(config, 'roles');
  const reviewer = roles ? child(roles, 'reviewer') : null;
  if (!reviewer) return { model: '', effort: undefined };
  const model = readField(reviewer, 'model');
  const effort = readField(reviewer, 'effort');
  return {
    model: typeof model === 'string' && !hasNul(model) ? model : '',
    effort: typeof effort === 'string' && !hasNul(effort) ? effort : undefined,
  };
}

function exitLabel(exit: unknown): string {
  if (typeof exit === 'string') return hasNul(exit) ? 'unknown' : exit;
  if (typeof exit === 'number') return Number.isFinite(exit) ? String(exit) : 'unknown';
  if (typeof exit === 'boolean' || exit == null) return String(exit);
  return 'unknown';
}

function localCheckLine(lane: object, config: object | null): string {
  const raw = readField(lane, 'lastLocalCheck');
  if (isRecord(raw)) {
    const command = readField(raw, 'command');
    const commandText = typeof command === 'string' && !hasNul(command) ? command : '';
    return `${oneLine(commandText, 200)} (exit ${exitLabel(readField(raw, 'exit'))})`;
  }
  const checkCommand = config ? readField(config, 'checkCommand') : undefined;
  const fallback = typeof checkCommand === 'string' && checkCommand && !hasNul(checkCommand) ? checkCommand : 'none';
  return `${oneLine(fallback, 200)} (not recorded)`;
}

function logLine(rt: object, line: string): void {
  const fn = asFn(readField(rt, 'log'));
  if (!fn) return;
  try {
    Reflect.apply(fn, rt, [line]);
  } catch (err) {
    if (isOperationalError(err)) throw err;
  }
}

function writeFailure(rt: object, lane: object, stage: string, kind: string, excerpt: string): void {
  const fn = asFn(readField(rt, 'recordFailure'));
  if (!fn) return;
  try {
    Reflect.apply(fn, rt, [lane, stage, kind, excerpt]);
  } catch (err) {
    if (isOperationalError(err)) throw err;
  }
}

function writeCheckFailure(
  rt: object,
  lane: object,
  stage: string,
  kind: 'local-check' | 'ci-red' | 'secret-scan',
  excerpt: string,
): { sig: string; repeated: boolean } {
  const fn = asFn(readField(rt, 'recordCheckFailure'));
  if (!fn) return { sig: '', repeated: false };
  try {
    return normalizeCheckFailure(Reflect.apply(fn, rt, [lane, stage, kind, excerpt]));
  } catch (err) {
    if (isOperationalError(err)) throw err;
    return { sig: '', repeated: false };
  }
}

function normalizeCheckFailure(raw: unknown): { sig: string; repeated: boolean } {
  if (!isRecord(raw)) return { sig: '', repeated: false };
  const sig = readField(raw, 'sig');
  const repeated = readField(raw, 'repeated') === true;
  if (typeof sig === 'string') return { sig: hasNul(sig) ? sig.split('\0').join('') : sig, repeated };
  if (sig == null) return { sig: '', repeated };
  return { sig: describe(sig), repeated };
}

function sameFailure(rt: object, fixRound: number, sig: string): string {
  const fn = asFn(readField(rt, 'sameFailureReason'));
  if (!fn) return `same failure round ${fixRound}: ${sig}`;
  try {
    const raw = Reflect.apply(fn, rt, [fixRound, sig]);
    if (typeof raw === 'string') return hasNul(raw) ? raw.split('\0').join('') : raw;
    return describe(raw);
  } catch (err) {
    if (isOperationalError(err)) throw err;
    return `same failure round ${fixRound}: ${sig}`;
  }
}

async function block(
  rt: object,
  lane: object,
  reason: string,
  category?: 'liveness' | 'decision',
): Promise<void> {
  const fn = asFn(readField(rt, 'blockLane'));
  if (!fn) return;
  try {
    await Reflect.apply(fn, rt, category ? [lane, reason, category] : [lane, reason]);
  } catch (err) {
    if (isOperationalError(err)) throw err;
  }
}

async function callMethod(host: object, key: string, args: unknown[]): Promise<unknown> {
  const fn = asFn(readField(host, key));
  if (!fn) throw new TypeError(`${key} is unavailable`);
  return await Reflect.apply(fn, host, args);
}

async function loadPull(forge: object, issue: number): Promise<Record<string, unknown> | null> {
  if (!asFn(readField(forge, 'findPull'))) return null;
  try {
    const found = await findLanePull(forge as LaneForge, issue);
    return isRecord(found) ? found : null;
  } catch (err) {
    if (isOperationalError(err)) throw err;
    return null;
  }
}

async function loadBranch(forge: object, issue: number): Promise<string> {
  if (!asFn(readField(forge, 'findPull'))) return laneBranch(issue);
  try {
    return normalizeBranch(await activeLaneBranch(forge as LaneForge, issue), issue);
  } catch (err) {
    if (isOperationalError(err)) throw err;
    return laneBranch(issue);
  }
}

async function readDefaultBranch(forge: object): Promise<string> {
  if (!asFn(readField(forge, 'defaultBranch'))) return DEFAULT_BASE_BRANCH;
  try {
    return sanitizeBaseBranch(await callMethod(forge, 'defaultBranch', []));
  } catch (err) {
    if (isOperationalError(err)) throw err;
    return DEFAULT_BASE_BRANCH;
  }
}

async function ensureWorktree(git: object, issue: number, branch: string): Promise<string | null> {
  if (!asFn(readField(git, 'ensureWorktree'))) return null;
  try {
    return usablePath(await callMethod(git, 'ensureWorktree', [issue, branch]));
  } catch (err) {
    if (isOperationalError(err)) throw err;
    return null;
  }
}

function assignPr(lane: object, value: unknown): boolean {
  const pr = positiveInt(value);
  if (pr === undefined) return false;
  writeField(lane, 'pr', pr);
  return true;
}

function bumpFixRound(lane: object, fixRound: number): void {
  const next = fixRound + 1;
  writeField(lane, 'fixRound', next);
  writeField(lane, 'failedRounds', normalizeNonNegativeInt(next - 1));
}

function normalizeLaneCounters(lane: object): void {
  writeField(lane, 'fixRound', normalizeNonNegativeInt(readField(lane, 'fixRound')));
  writeField(lane, 'failedRounds', normalizeNonNegativeInt(readField(lane, 'failedRounds')));
  writeField(lane, 'ciReruns', normalizeNonNegativeInt(readField(lane, 'ciReruns')));
}

async function guarded(run: () => Promise<Step>): Promise<Step> {
  try {
    return await run();
  } catch (err) {
    if (isOperationalError(err)) throw err;
    return 'stop';
  }
}

function errorOutcome(): HarnessOutcome {
  return {
    result: {
      runId: '',
      status: 'error',
      verdict: null,
      head: null,
      artifacts: [],
      evidence: [],
      usage: null,
    },
    retryable: false,
    tokens: EMPTY_TOKENS,
  };
}

function coerceOutcome(raw: unknown): HarnessOutcome {
  const base = errorOutcome();
  if (!isRecord(raw)) return base;
  const resultRaw = readField(raw, 'result');
  if (!isRecord(resultRaw)) return base;
  const status = readField(resultRaw, 'status');
  const verdict = readField(resultRaw, 'verdict');
  const runId = readField(resultRaw, 'runId');
  const head = readField(resultRaw, 'head');
  const tokens = readField(raw, 'tokens');
  base.result = {
    runId: typeof runId === 'string' && !hasNul(runId) ? runId : '',
    status: status === 'ok' || status === 'timeout' || status === 'error' || status === 'budget' ? status : 'error',
    verdict: verdict === 'pass' || verdict === 'reject' || verdict === 'block' ? verdict : null,
    head: typeof head === 'string' && !hasNul(head) ? head : null,
    artifacts: [],
    evidence: evidenceLines(readField(resultRaw, 'evidence')),
    usage: null,
  };
  if (tokens === null || tokens === undefined || isRecord(tokens)) {
    base.tokens = tokens as unknown as HarnessOutcome['tokens'];
  }
  return base;
}

function hasEvidence(outcome: HarnessOutcome): boolean {
  return outcome.result.evidence.some((line) => line.trim().length > 0);
}

function failureText(outcome: HarnessOutcome, timeoutSec: number): string {
  const status = outcome.result.status;
  if (status === 'timeout') return `last: timeout after ${timeoutSec}s`;
  const detail = oneLine(outcome.result.evidence.join('; '), 160);
  return detail ? `last: ${status}: ${detail}` : `last: ${status}`;
}

async function safeRemember(lane: object, outcome: HarnessOutcome): Promise<void> {
  if (!Array.isArray(readField(lane, 'tokens'))) writeField(lane, 'tokens', []);
  try {
    await remember(lane as LaneState, 'review', outcome);
  } catch (err) {
    if (isOperationalError(err)) throw err;
  }
}

async function writeReceipt(rt: object, lane: object, entry: Record<string, unknown>): Promise<void> {
  const fn = asFn(readField(rt, 'recordReceipt'));
  if (!fn) return;
  try {
    await Reflect.apply(fn, rt, [lane, entry]);
  } catch (err) {
    if (isOperationalError(err)) throw err;
  }
}

async function readSafeHead(rt: object, worktree: string, fallback: string | null): Promise<string | null> {
  const fn = asFn(readField(rt, 'safeHead'));
  if (!fn) return fallback;
  try {
    const value = await Reflect.apply(fn, rt, [worktree, fallback]);
    if (typeof value === 'string' && !hasNul(value)) return value;
    if (value == null) return null;
    return fallback;
  } catch (err) {
    if (isOperationalError(err)) throw err;
    return fallback;
  }
}

export async function openPr(rt: LaneRuntime, lane: LaneState): Promise<Step> {
  return guarded(() => openPrInner(rt, lane));
}

async function openPrInner(rt: unknown, lane: unknown): Promise<Step> {
  if (!isRecord(rt) || !isRecord(lane)) return 'stop';
  normalizeLaneCounters(lane);
  const issue = await needIssue(rt as LaneRuntime, lane as LaneState);
  if (!issue) return 'stop';
  const forge = child(rt, 'forge');
  const git = child(rt, 'git');
  const config = child(rt, 'config');
  if (!forge || !git) return 'stop';

  let pr = await loadPull(forge, issue.number);
  const branch = normalizeBranch(pr ? readField(pr, 'branch') : undefined, issue.number);
  const base = await readDefaultBranch(forge);
  assertLanePush(branch, base);
  const worktree = await ensureWorktree(git, issue.number, branch);
  if (!worktree || !asFn(readField(git, 'diff'))) return 'stop';
  const diff = asDiff(await callMethod(git, 'diff', [worktree, `origin/${base}`]));
  if (diffHasSecret(diff)) {
    return secretRefusal(rt, lane, config, issue);
  }
  if (!asFn(readField(git, 'pushLane')) || !asFn(readField(git, 'head'))) return 'stop';
  await callMethod(git, 'pushLane', [branch, worktree]);
  const pushed = asHead(await callMethod(git, 'head', [worktree]));
  writeField(lane, 'head', pushed);
  pr = await loadPull(forge, issue.number);
  if (!pr) {
    if (!asFn(readField(forge, 'openPull'))) return 'stop';
    const opened = await callMethod(forge, 'openPull', [{
      branch,
      title: issue.title,
      body: pullRequestBody(issue.number),
    }]);
    pr = await loadPull(forge, issue.number);
    const openedNumber = isRecord(opened) ? readField(opened, 'number') : undefined;
    if (!assignPr(lane, openedNumber) && !assignPr(lane, pr ? readField(pr, 'number') : undefined)) return 'stop';
  } else if (!assignPr(lane, readField(pr, 'number'))) {
    return 'stop';
  }
  if (!asHead(readField(lane, 'head'))) {
    const sha = asHead(pr ? readField(pr, 'headSha') : undefined);
    if (sha) writeField(lane, 'head', sha);
  }
  writeField(lane, 'stage', 'ci-wait');
  writeField(lane, 'lastLog', `opened pull request for #${issue.number}`);
  return 'continue';
}

async function secretRefusal(
  rt: object,
  lane: object,
  config: object | null,
  issue: IssueCard,
): Promise<Step> {
  const target = telemetryTarget(rt);
  if (target) {
    try {
      await appendVetoEvent(target.home, target.slug, {
        at: safeIsoTimestamp(readClock(readField(rt, 'nowMs'))),
        kind: 'secret-leak',
        ref: laneRef(lane, issue.number),
        reason: 'secret scan refused the diff',
      });
    } catch (err) {
      if (isOperationalError(err)) throw err;
    }
  }
  const { sig, repeated } = writeCheckFailure(rt, lane, 'pr', 'secret-scan', 'secret scan refused the diff');
  const fixRound = normalizeNonNegativeInt(readField(lane, 'fixRound'));
  writeField(lane, 'fixRound', fixRound);
  const maxFixRounds = maxFixRoundsOf(config);
  if (fixRound >= maxFixRounds) {
    await block(rt, lane, 'secret scan refused the diff', 'decision');
    return 'stop';
  }
  if (repeated) {
    return blockOrRecover(rt as LaneRuntime, lane as LaneState, sameFailure(rt, fixRound, sig));
  }
  bumpFixRound(lane, fixRound);
  writeField(lane, 'stage', 'fix');
  writeField(lane, 'lastLog', 'secret scan refused the diff');
  return 'continue';
}

export async function ciWait(rt: LaneRuntime, lane: LaneState): Promise<Step> {
  return guarded(() => ciWaitInner(rt, lane));
}

async function ciWaitInner(rt: unknown, lane: unknown): Promise<Step> {
  if (!isRecord(rt) || !isRecord(lane)) return 'stop';
  normalizeLaneCounters(lane);
  const head = asHead(readField(lane, 'head'));
  if (!head) {
    writeField(lane, 'stage', 'pr');
    return 'continue';
  }
  const forge = child(rt, 'forge');
  const config = child(rt, 'config');
  if (!forge || !asFn(readField(forge, 'checks'))) return 'stop';
  let checksRaw: unknown;
  try {
    checksRaw = await callMethod(forge, 'checks', [head]);
  } catch (err) {
    if (isOperationalError(err)) throw err;
    writeField(lane, 'stage', 'ci-wait');
    writeField(lane, 'lastLog', 'waiting for CI');
    return 'pause';
  }
  const requiredRaw = config ? readField(config, 'requiredChecks') : undefined;
  const required = Array.isArray(requiredRaw) ? stringEntries(requiredRaw) : [];
  let phase: 'pending' | 'red' | 'green';
  if (requiredRaw != null && !Array.isArray(requiredRaw)) {
    phase = 'pending';
  } else {
    try {
      phase = checksPhase(checksRaw as CheckCard[], (requiredRaw == null ? [] : requiredRaw) as readonly string[]);
    } catch (err) {
      if (isOperationalError(err)) throw err;
      phase = 'pending';
    }
  }
  const checks = asCheckList(checksRaw);
  if (phase === 'pending') {
    return pendingCi(rt, lane, forge, checks, required, head);
  }
  if (phase === 'red') {
    return redCi(rt, lane, config, forge, checks, required);
  }
  if (readField(lane, 'reviewedHead') === head) {
    writeField(lane, 'stage', 'merge');
    deleteField(lane, 'lastFailure');
  } else {
    writeField(lane, 'stage', 'review');
  }
  writeField(lane, 'lastLog', 'CI green');
  return 'continue';
}

async function pendingCi(
  rt: object,
  lane: object,
  forge: object,
  checks: object[],
  required: string[],
  head: string,
): Promise<Step> {
  const unassignedCancelled = checks.filter((check) =>
    required.some((req) => matchesRequiredCheck(checkName(check), req))
    && isUnassignedCancelled(check as CheckCard),
  );
  if (unassignedCancelled.length) {
    if (readField(lane, 'ciRerunHead') !== head) {
      writeField(lane, 'ciReruns', 0);
      writeField(lane, 'ciRerunHead', head);
    }
    const names = unassignedCancelled.map((check) => checkName(check) || 'check').join(', ');
    const used = normalizeNonNegativeInt(readField(lane, 'ciReruns'));
    const rerun = asFn(readField(forge, 'rerunWorkflowRun'));
    if (used < MAX_CI_RERUNS && rerun) {
      const rerunIds = [...new Set(unassignedCancelled.map(rerunId).filter((id) => id.length > 0))];
      let reran = 0;
      for (const id of rerunIds) {
        try {
          await Reflect.apply(rerun, forge, [id]);
          reran += 1;
        } catch {
          // stay in ci-wait, including non-Error throws from the forge
        }
      }
      if (reran > 0) {
        writeField(lane, 'ciReruns', used + 1);
        writeField(lane, 'stage', 'ci-wait');
        writeField(lane, 'lastLog', oneLine(`reran unassigned cancelled CI (${used + 1}/${MAX_CI_RERUNS}): ${names}`));
        return 'pause';
      }
      writeField(lane, 'ciReruns', used);
      writeField(lane, 'stage', 'ci-wait');
      writeField(lane, 'lastLog', oneLine(
        rerunIds.length === 0
          ? `waiting for unassigned cancelled CI (no rerun IDs, ${used}/${MAX_CI_RERUNS}): ${names}`
          : `waiting for unassigned cancelled CI (rerun failed, ${used}/${MAX_CI_RERUNS}): ${names}`,
      ));
      return 'pause';
    }
    writeField(lane, 'ciReruns', used);
    writeField(lane, 'stage', 'ci-wait');
    writeField(lane, 'lastLog', oneLine(`waiting for unassigned cancelled CI (rerun cap ${used}/${MAX_CI_RERUNS}): ${names}`));
    return 'pause';
  }
  writeField(lane, 'stage', 'ci-wait');
  writeField(lane, 'lastLog', 'waiting for CI');
  return 'pause';
}

async function redCi(
  rt: object,
  lane: object,
  config: object | null,
  forge: object,
  checks: object[],
  required: string[],
): Promise<Step> {
  let failure = { summary: FAILURE_TEXT, brief: FAILURE_TEXT };
  try {
    const described = await describeFailedChecks(checks as CheckCard[], required, forge as LaneForge);
    if (isRecord(described)) {
      const summary = readField(described, 'summary');
      const brief = readField(described, 'brief');
      failure = {
        summary: typeof summary === 'string' && !hasNul(summary) ? summary : FAILURE_TEXT,
        brief: typeof brief === 'string' && !hasNul(brief) ? brief : FAILURE_TEXT,
      };
    }
  } catch (err) {
    if (isOperationalError(err)) throw err;
  }
  const { sig, repeated } = writeCheckFailure(rt, lane, 'ci-wait', 'ci-red', failure.summary);
  const fixRound = normalizeNonNegativeInt(readField(lane, 'fixRound'));
  writeField(lane, 'fixRound', fixRound);
  const maxFixRounds = maxFixRoundsOf(config);
  if (fixRound >= maxFixRounds) {
    return blockOrRecover(
      rt as LaneRuntime,
      lane as LaneState,
      `CI stayed red after ${maxFixRounds} fixer rounds (${failure.brief})`,
    );
  }
  if (repeated) {
    return blockOrRecover(rt as LaneRuntime, lane as LaneState, sameFailure(rt, fixRound, sig));
  }
  bumpFixRound(lane, fixRound);
  writeField(lane, 'stage', 'fix');
  writeField(lane, 'lastLog', oneLine(`CI red (${failure.brief}), fixer round ${readField(lane, 'fixRound')}`));
  return 'continue';
}

export async function review(rt: LaneRuntime, lane: LaneState): Promise<Step> {
  return guarded(() => reviewInner(rt, lane));
}

async function reviewInner(rt: unknown, lane: unknown): Promise<Step> {
  if (!isRecord(rt) || !isRecord(lane)) return 'stop';
  normalizeLaneCounters(lane);
  const issue = await needIssue(rt as LaneRuntime, lane as LaneState);
  if (!issue || positiveInt(readField(lane, 'pr')) === undefined) return 'stop';
  const forge = child(rt, 'forge');
  const git = child(rt, 'git');
  const config = child(rt, 'config');
  if (!forge || !git) return 'stop';
  const pr = positiveInt(readField(lane, 'pr')) as number;
  let rawDiff = '';
  if (asFn(readField(forge, 'diff'))) {
    try {
      rawDiff = asDiff(await callMethod(forge, 'diff', [pr]));
    } catch (err) {
      if (isOperationalError(err)) throw err;
    }
  }
  let redacted = rawDiff;
  let bounded = rawDiff;
  try {
    redacted = redactDiff(rawDiff, sensitivePathsOf(config));
    bounded = boundReviewDiff(redacted);
  } catch (err) {
    if (isOperationalError(err)) throw err;
    redacted = '';
    bounded = '';
  }
  const branch = await loadBranch(forge, issue.number);
  const worktree = await ensureWorktree(git, issue.number, branch);
  if (!worktree) return 'stop';
  const timeoutSec = reviewTimeout(config);
  const prompt = reviewPrompt(lane, config, forge, git, issue, worktree, redacted, bounded);
  const runReviewer = () => runReviewerOnce(rt, lane, config, git, issue, worktree, prompt, timeoutSec);
  let run = await runReviewer();
  if (run.mutated) return 'stop';
  let outcome = run.outcome;
  if (isEmptyReject(lane, outcome) || isEmptyPass(lane, outcome) || isSelfReview(lane, outcome)) {
    run = await runReviewer();
    if (run.mutated) return 'stop';
    outcome = run.outcome;
  }
  return settleReview(rt, lane, config, issue, outcome, timeoutSec);
}

function isEmptyReject(_lane: object, outcome: HarnessOutcome): boolean {
  return outcome.result.status === 'ok' && outcome.result.verdict === 'reject' && !hasEvidence(outcome);
}

function isEmptyPass(_lane: object, outcome: HarnessOutcome): boolean {
  return outcome.result.status === 'ok' && outcome.result.verdict === 'pass' && !hasEvidence(outcome);
}

function isSelfReview(lane: object, outcome: HarnessOutcome): boolean {
  const writer = readField(lane, 'writerRunId');
  return Boolean(writer) && outcome.result.runId === writer && typeof writer === 'string' && !hasNul(writer);
}

async function reviewPrompt(
  lane: object,
  config: object | null,
  forge: object,
  git: object,
  issue: IssueCard,
  worktree: string,
  redacted: string,
  bounded: string,
): Promise<string> {
  const head = asHead(readField(lane, 'head'));
  let checks: object[] = [];
  if (head && asFn(readField(forge, 'checks'))) {
    try {
      checks = asCheckList(await callMethod(forge, 'checks', [head]));
    } catch (err) {
      if (isOperationalError(err)) throw err;
    }
  }
  const requiredRaw = config ? readField(config, 'requiredChecks') : undefined;
  const activeRequired = Array.isArray(requiredRaw)
    ? stringEntries(requiredRaw).map((req) => req.trim()).filter((req) => req.length > 0)
    : [];
  const checkParts: string[] = [];
  if (activeRequired.length) {
    for (const req of activeRequired) {
      const hits = checks.filter((check) => matchesRequiredCheck(checkName(check), req));
      if (!hits.length) checkParts.push(`${req}: missing`);
      else for (const hit of hits) checkParts.push(`${checkName(hit)}: ${checkDetail(hit)}`);
    }
  } else if (checks.length) {
    for (const check of checks) checkParts.push(`${checkName(check)}: ${checkDetail(check)}`);
  } else {
    checkParts.push('none');
  }
  const issueListed = listedPaths(issue.body);
  let unlistedLine = '';
  if (issueListed.length > 0 && asFn(readField(git, 'changedFiles'))) {
    try {
      const base = await readDefaultBranch(forge);
      const changedRaw = await callMethod(git, 'changedFiles', [worktree, `origin/${base}`]);
      const changed = stringEntries(changedRaw);
      const unlisted = changed.filter((file) => !isTestPath(file) && !issueListed.includes(file));
      unlistedLine = `Unlisted non-test files: ${unlisted.length ? unlisted.join(', ') : 'none'}`;
    } catch (err) {
      if (isOperationalError(err)) throw err;
    }
  }
  let diffStat = '0 files changed';
  try {
    diffStat = summarizeDiffStat(redacted);
  } catch (err) {
    if (isOperationalError(err)) throw err;
  }
  const factLines = [
    'Facts:',
    `- Local check: ${localCheckLine(lane, config)}`,
    `- Required checks: ${checkParts.join(', ')}`,
    ...(unlistedLine ? [`- ${unlistedLine}`] : []),
    `- Diff stat:\n${diffStat}`,
  ];
  let facts = factLines.join('\n');
  if (facts.length > 1500) facts = `${facts.slice(0, 1497)}...`;
  const reviewInstruction = [
    'Reply with verdict `pass` or `reject`.',
    'For every acceptance bullet in the issue, give one evidence line naming the file or test that satisfies it.',
    'Reject if any acceptance bullet has no evidence.',
  ].join(' ');
  return promptFor('reviewer', issue, `${facts}\n\n${reviewInstruction}\n\n${bounded}`);
}

async function runReviewerOnce(
  rt: object,
  lane: object,
  config: object | null,
  git: object,
  issue: IssueCard,
  worktree: string,
  prompt: Promise<string> | string,
  timeoutSec: number,
): Promise<{ outcome: HarnessOutcome; mutated: boolean }> {
  const reviewPromptText = await prompt;
  const laneHead = asHead(readField(lane, 'head'));
  const headBefore = await readSafeHead(rt, worktree, laneHead || null);
  let statusBefore: string[] = [];
  let statusAfter: string[] = [];
  try {
    statusBefore = await snapshotWorktreeStatus(git as LaneRuntime['git'], worktree);
  } catch (err) {
    if (isOperationalError(err)) throw err;
  }
  const started = readClock(readField(rt, 'nowMs'));
  const role = roleRequestFields(config);
  let outcome = errorOutcome();
  let model = role.model;
  try {
    const ran = await runLaneHarness(rt as LaneRuntime, lane as LaneState, 'review', 'reviewer', {
      role: 'reviewer',
      prompt: reviewPromptText,
      worktree,
      write: false,
      model: role.model,
      effort: role.effort,
      timeoutSec,
    });
    outcome = coerceOutcome(ran?.outcome);
    if (ran && typeof ran.model === 'string' && !hasNul(ran.model)) model = ran.model;
  } catch (err) {
    if (isOperationalError(err)) throw err;
  }
  const ended = readClock(readField(rt, 'nowMs'));
  const rawDurationMs = ended - started;
  const durationMs = Number.isFinite(rawDurationMs) ? Math.max(0, rawDurationMs) : 0;
  const headAfter = await readSafeHead(rt, worktree, headBefore);
  try {
    statusAfter = await snapshotWorktreeStatus(git as LaneRuntime['git'], worktree);
  } catch (err) {
    if (isOperationalError(err)) throw err;
  }
  let mutation = { mutated: false, summary: '' };
  try {
    const detected = detectWorktreeMutation(
      { head: headBefore, status: statusBefore },
      { head: headAfter, status: statusAfter },
    );
    mutation = {
      mutated: detected?.mutated === true,
      summary: typeof detected?.summary === 'string' ? detected.summary : '',
    };
  } catch (err) {
    if (isOperationalError(err)) throw err;
  }
  await safeRemember(lane, outcome);
  await writeReceipt(rt, lane, {
    stage: 'review',
    role: 'reviewer',
    model,
    status: outcome.result.status,
    durationMs,
    tokens: outcome.tokens,
    headBefore,
    headAfter,
    checkExit: null,
    excerpt: mutation.mutated
      ? `reviewer read-only violation: ${mutation.summary}`
      : outcome.result.evidence.join('\n'),
  });
  if (!mutation.mutated) return { outcome, mutated: false };
  if (asFn(readField(git, 'restoreClean'))) {
    try {
      await callMethod(git, 'restoreClean', [worktree, headBefore]);
    } catch (err) {
      logLine(rt, `lane ${laneLabel(lane)} reviewer mutation cleanup failed: ${oneLine(errorText(err))}`);
    }
  }
  const reason = oneLine(`reviewer read-only violation: ${mutation.summary}`);
  logLine(rt, `lane ${laneLabel(lane)} ${reason}`);
  const target = telemetryTarget(rt);
  if (target) {
    try {
      await appendProjectLog(target.home, target.slug, `lane ${laneLabel(lane)} issue #${issue.number}: ${reason}`);
    } catch (err) {
      if (isOperationalError(err)) throw err;
    }
    try {
      await appendVetoEvent(target.home, target.slug, {
        at: safeIsoTimestamp(readClock(readField(rt, 'nowMs'))),
        kind: 'scope-violation',
        ref: laneRef(lane, issue.number),
        reason,
      });
    } catch (err) {
      if (isOperationalError(err)) throw err;
    }
  }
  writeFailure(rt, lane, 'review', 'reviewer-mutation', reason);
  await block(rt, lane, reason, 'decision');
  return { outcome, mutated: true };
}

async function settleReview(
  rt: object,
  lane: object,
  config: object | null,
  issue: IssueCard,
  outcome: HarnessOutcome,
  timeoutSec: number,
): Promise<Step> {
  if (outcome.result.status !== 'ok' || outcome.result.verdict === 'block') {
    const reason = outcome.result.verdict === 'block'
      ? 'reviewer blocked'
      : `reviewer failed (${failureText(outcome, timeoutSec)})`;
    writeFailure(
      rt,
      lane,
      'review',
      outcome.result.status !== 'ok' ? outcome.result.status : 'block',
      outcome.result.evidence.join('\n') || reason,
    );
    await block(rt, lane, reason, 'decision');
    return 'stop';
  }
  if (isSelfReview(lane, outcome)) {
    const writer = readField(lane, 'writerRunId');
    const reason = `self-review collision: reviewer runId matched writer runId (${typeof writer === 'string' ? writer : ''})`;
    writeFailure(rt, lane, 'review', 'self-review', reason);
    await block(rt, lane, reason, 'decision');
    return 'stop';
  }
  if (isEmptyReject(lane, outcome)) {
    writeFailure(rt, lane, 'review', 'empty-reject', 'reviewer rejected without evidence');
    await block(rt, lane, 'reviewer rejected without evidence', 'decision');
    return 'stop';
  }
  if (isEmptyPass(lane, outcome)) {
    writeFailure(rt, lane, 'review', 'empty-pass', 'reviewer passed without evidence');
    await block(rt, lane, 'reviewer passed without evidence', 'decision');
    return 'stop';
  }
  if (outcome.result.verdict !== 'pass') {
    const target = telemetryTarget(rt);
    const pr = positiveInt(readField(lane, 'pr'));
    if (target && pr !== undefined) {
      const firstEvidence = outcome.result.evidence.find((line) => line.trim().length > 0);
      const reason = (firstEvidence && oneLine(firstEvidence)) || 'review-reject';
      const issueNumber = positiveInt(readField(lane, 'issue'));
      try {
        await appendOutcomeEvent(target.home, target.slug, {
          at: safeIsoTimestamp(readClock(readField(rt, 'nowMs'))),
          pr,
          kind: 'rework',
          issue: issueNumber ?? null,
          reason,
        });
      } catch (err) {
        if (isOperationalError(err)) throw err;
      }
    }
    writeFailure(rt, lane, 'review', 'review-reject', outcome.result.evidence.join('\n') || 'review rejected');
    const fixRound = normalizeNonNegativeInt(readField(lane, 'fixRound'));
    writeField(lane, 'fixRound', fixRound);
    const maxFixRounds = maxFixRoundsOf(config);
    if (fixRound >= maxFixRounds) {
      await block(rt, lane, `review rejected after ${maxFixRounds} fixer rounds`, 'decision');
      return 'stop';
    }
    bumpFixRound(lane, fixRound);
    writeField(lane, 'stage', 'fix');
    writeField(lane, 'lastLog', 'review rejected');
    return 'continue';
  }
  const head = readField(lane, 'head');
  writeField(lane, 'reviewedHead', typeof head === 'string' && !hasNul(head) ? head : null);
  writeField(lane, 'stage', 'merge');
  deleteField(lane, 'lastFailure');
  writeField(lane, 'lastLog', 'review passed');
  return 'continue';
}

export async function merge(rt: LaneRuntime, lane: LaneState): Promise<Step> {
  return guarded(() => mergeInner(rt, lane));
}

async function mergeInner(rt: unknown, lane: unknown): Promise<Step> {
  if (!isRecord(rt) || !isRecord(lane)) return 'stop';
  normalizeLaneCounters(lane);
  const issue = positiveInt(readField(lane, 'issue'));
  const pr = positiveInt(readField(lane, 'pr'));
  if (issue === undefined || pr === undefined) return 'stop';
  const forge = child(rt, 'forge');
  const git = child(rt, 'git');
  if (!forge || !git) return 'stop';
  const branch = await loadBranch(forge, issue);
  const base = await readDefaultBranch(forge);
  assertLanePush(branch, base);
  const worktree = await ensureWorktree(git, issue, branch);
  if (!worktree || !asFn(readField(git, 'head')) || !asFn(readField(git, 'updateFromDefault'))) return 'stop';
  const before = asHead(await callMethod(git, 'head', [worktree]));
  let updatedRaw: unknown;
  try {
    updatedRaw = await callMethod(git, 'updateFromDefault', [worktree]);
  } catch (err) {
    if (isOperationalError(err)) throw err;
    return 'stop';
  }
  if (!isRecord(updatedRaw)) return 'stop';
  if (readField(updatedRaw, 'status') === 'conflict') {
    writeFailure(rt, lane, 'merge', 'conflict', 'merge from the default branch conflicted');
    const config = child(rt, 'config');
    const fixRound = normalizeNonNegativeInt(readField(lane, 'fixRound'));
    writeField(lane, 'fixRound', fixRound);
    if (fixRound >= maxFixRoundsOf(config)) {
      await block(rt, lane, 'update from the default branch conflicted');
      return 'stop';
    }
    bumpFixRound(lane, fixRound);
    writeField(lane, 'stage', 'fix');
    writeField(lane, 'lastLog', 'conflict with default branch');
    return 'continue';
  }
  const nextHead = readField(updatedRaw, 'head');
  if (typeof nextHead !== 'string' || hasNul(nextHead)) return 'stop';
  if (nextHead !== before) {
    if (!asFn(readField(git, 'pushLane'))) return 'stop';
    await callMethod(git, 'pushLane', [branch, worktree]);
    writeField(lane, 'head', nextHead);
    writeField(lane, 'reviewedHead', null);
    writeField(lane, 'stage', 'ci-wait');
    writeField(lane, 'lastLog', 'updated from default branch');
    return 'continue';
  }
  if (!asFn(readField(forge, 'merge'))) return 'stop';
  await callMethod(forge, 'merge', [pr]);
  writeField(lane, 'lastLog', `merged #${issue}`);
  const config = child(rt, 'config');
  if (config && readField(config, 'pinAfterMerge') === true) {
    await pinDefaultHead(rt, lane, forge, issue);
  }
  try {
    await cleanupLaneWorktree(rt as LaneRuntime, issue, branch);
  } catch (err) {
    if (isOperationalError(err)) throw err;
  }
  try {
    await release(forge as LaneForge, lane as LaneState);
  } catch (err) {
    if (isOperationalError(err)) throw err;
  }
  return 'stop';
}

async function pinDefaultHead(rt: object, lane: object, forge: object, issue: number): Promise<void> {
  if (!asFn(readField(forge, 'defaultHead'))) {
    logLine(rt, `lane ${laneLabel(lane)} defaultHead() returned empty SHA after merge #${issue}`);
    return;
  }
  try {
    const rawHead = await callMethod(forge, 'defaultHead', []);
    const sha = typeof rawHead === 'string' && !hasNul(rawHead) ? rawHead.trim() : '';
    if (!sha) {
      logLine(rt, `lane ${laneLabel(lane)} defaultHead() returned empty SHA after merge #${issue}`);
      return;
    }
    const state = child(rt, 'state');
    if (!state) return;
    writeField(state, 'pendingPin', sha);
    writeField(state, 'pendingPinIssue', issue);
  } catch (err) {
    logLine(rt, `lane ${laneLabel(lane)} defaultHead() failed after merge #${issue}: ${oneLine(errorText(err))}`);
  }
}
