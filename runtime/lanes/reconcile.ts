import type { LaneState } from '../registry.ts';
import { selectLaneProfile } from '../routing.ts';
import { checksPhase, describeFailedChecks } from './checks.ts';
import { release } from './claim.ts';
import { activeLaneBranch, cleanupLaneWorktree, findLanePull, isPullMergeable, laneBranch } from './helpers.ts';
import type { CheckCard, IssueCard, LaneRuntime, PullCard, Step } from './types.ts';

const DEFAULT_BASE_BRANCH = 'main';
const FAILURE_TEXT = 'required CI failed';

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

function readMethod(host: object, key: string): ((...args: unknown[]) => unknown) | null {
  const value = readField(host, key);
  return typeof value === 'function' ? value as (...args: unknown[]) => unknown : null;
}

function safeString(value: unknown): string {
  try {
    if (typeof value === 'string') return value;
    if (typeof value === 'number' || typeof value === 'boolean' || typeof value === 'bigint') return String(value);
    if (typeof value === 'symbol') return Symbol.prototype.toString.call(value);
    if (value === undefined) return 'undefined';
    if (value === null) return 'null';
    return Object.prototype.toString.call(value);
  } catch {
    return 'unknown';
  }
}

function isValidIssue(issue: unknown): issue is number {
  return typeof issue === 'number' && Number.isSafeInteger(issue) && issue > 0;
}

function isPositiveSafeInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

function normalizeNonNegativeInt(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return 0;
  return Math.floor(value);
}

function hasNul(value: string): boolean {
  return value.includes('\0');
}

function normalizeBranch(branch: unknown, issue: number): string {
  if (typeof branch !== 'string' || hasNul(branch)) return laneBranch(issue);
  const trimmed = branch.trim();
  return trimmed || laneBranch(issue);
}

function trimHeadSha(headSha: unknown): string {
  if (typeof headSha !== 'string' || hasNul(headSha)) return '';
  return headSha.trim();
}

function comparableSha(value: unknown): string {
  return trimHeadSha(value);
}

function sanitizeBaseBranch(branch: unknown): string {
  if (typeof branch !== 'string' || hasNul(branch)) return DEFAULT_BASE_BRANCH;
  const trimmed = branch.trim();
  return trimmed && !hasNul(trimmed) ? trimmed : DEFAULT_BASE_BRANCH;
}

function sanitizeLabels(labels: unknown): string[] {
  if (!Array.isArray(labels)) return [];
  const out: string[] = [];
  for (const label of labels) {
    if (typeof label !== 'string' || hasNul(label)) continue;
    const trimmed = label.trim();
    if (trimmed) out.push(trimmed);
  }
  return out;
}

function normalizeReason(reason: unknown): string {
  if (typeof reason === 'string') return hasNul(reason) ? reason.split('\0').join('') : reason;
  return safeString(reason);
}

function runtimeObject(rt: unknown): Record<string, unknown> | null {
  return isDataObject(rt) ? rt : null;
}

function laneObject(lane: unknown): LaneState | null {
  return isDataObject(lane) ? lane as LaneState : null;
}

function childObject(rt: Record<string, unknown>, key: 'forge' | 'git' | 'config'): Record<string, unknown> | null {
  const value = readField(rt, key);
  return isDataObject(value) ? value : null;
}

function readIssue(lane: object): unknown {
  return readField(lane, 'issue');
}

async function invoke(fn: (...args: unknown[]) => unknown, host: object, args: unknown[]): Promise<unknown> {
  return await fn.apply(host, args);
}

async function lookupIssue(forge: object, issue: number): Promise<{ ok: true; issue: Record<string, unknown> | null } | { ok: false }> {
  const listIssues = readMethod(forge, 'listIssues');
  if (!listIssues) return { ok: false };
  let rows: unknown;
  try {
    rows = await invoke(listIssues, forge, []);
  } catch (err) {
    if (isPayloadError(err)) return { ok: false };
    throw err;
  }
  if (!Array.isArray(rows)) return { ok: false };
  for (const row of rows) {
    if (!isDataObject(row)) continue;
    if (readField(row, 'number') === issue) return { ok: true, issue: row };
  }
  return { ok: true, issue: null };
}

function toIssueCard(row: Record<string, unknown>, issue: number): IssueCard {
  const card: IssueCard = {
    number: issue,
    title: typeof readField(row, 'title') === 'string' ? readField(row, 'title') as string : '',
    body: typeof readField(row, 'body') === 'string' ? readField(row, 'body') as string : '',
    labels: sanitizeLabels(readField(row, 'labels')),
    state: readField(row, 'state') === 'closed' ? 'closed' : 'open',
  };
  const createdAt = readField(row, 'createdAt');
  if (typeof createdAt === 'string' && !hasNul(createdAt)) card.createdAt = createdAt;
  return card;
}

async function loadPull(forge: object, issue: number): Promise<Record<string, unknown> | null> {
  if (!readMethod(forge, 'findPull')) return null;
  let found: unknown;
  try {
    found = await findLanePull(forge as LaneRuntime['forge'], issue);
  } catch (err) {
    if (isPayloadError(err)) return null;
    throw err;
  }
  return isDataObject(found) ? found : null;
}

async function resolveClosedBranch(forge: object, issue: number, swallowAll = false): Promise<string> {
  if (!readMethod(forge, 'findPull')) return laneBranch(issue);
  try {
    return normalizeBranch(await activeLaneBranch(forge as LaneRuntime['forge'], issue), issue);
  } catch (err) {
    if (swallowAll || isPayloadError(err)) return laneBranch(issue);
    throw err;
  }
}

async function safeCleanup(rt: LaneRuntime, issue: number, branch: string): Promise<void> {
  try {
    await cleanupLaneWorktree(rt, issue, branch);
  } catch (err) {
    if (isPayloadError(err)) return;
    throw err;
  }
}

async function safeRelease(forge: object, lane: LaneState): Promise<void> {
  try {
    await release(forge as LaneRuntime['forge'], lane);
  } catch (err) {
    if (isPayloadError(err)) return;
    throw err;
  }
}

async function readDefaultBranch(forge: object): Promise<string> {
  const fn = readMethod(forge, 'defaultBranch');
  if (!fn) return DEFAULT_BASE_BRANCH;
  try {
    return sanitizeBaseBranch(await invoke(fn, forge, []));
  } catch (err) {
    if (isPayloadError(err)) return DEFAULT_BASE_BRANCH;
    throw err;
  }
}

function requiredChecksOf(config: Record<string, unknown> | null): readonly string[] {
  if (!config) return [];
  const value = readField(config, 'requiredChecks');
  if (!Array.isArray(value)) return [];
  return value.filter((name): name is string => typeof name === 'string' && !hasNul(name));
}

function sanitizeChecks(checks: unknown): CheckCard[] {
  if (!Array.isArray(checks)) return [];
  const out: CheckCard[] = [];
  for (const check of checks) {
    if (isDataObject(check)) out.push(check as CheckCard);
  }
  return out;
}

function failureText(value: unknown): string {
  if (typeof value !== 'string') return FAILURE_TEXT;
  return hasNul(value) ? value.split('\0').join('') : value;
}

function normalizeFailure(raw: unknown): { summary: string; brief: string } {
  if (!isDataObject(raw)) return { summary: FAILURE_TEXT, brief: FAILURE_TEXT };
  return {
    summary: failureText(readField(raw, 'summary')),
    brief: failureText(readField(raw, 'brief')),
  };
}

function normalizeCheckFailure(raw: unknown): { sig: string; repeated: boolean } {
  if (!isDataObject(raw)) return { sig: '', repeated: false };
  const sig = readField(raw, 'sig');
  const repeated = readField(raw, 'repeated') === true;
  if (typeof sig === 'string') return { sig: hasNul(sig) ? sig.split('\0').join('') : sig, repeated };
  if (sig == null) return { sig: '', repeated };
  return { sig: safeString(sig), repeated };
}

function pullIsMergeable(pr: Record<string, unknown>): boolean {
  const mergeable = readField(pr, 'mergeable');
  const status = readField(pr, 'mergeStateStatus');
  if (mergeable != null && typeof mergeable !== 'boolean' && typeof mergeable !== 'string') return false;
  if (typeof mergeable === 'string' && hasNul(mergeable)) return false;
  if (status != null && typeof status !== 'string') return false;
  if (typeof status === 'string' && hasNul(status)) return false;
  try {
    return isPullMergeable(pr as PullCard);
  } catch (err) {
    if (isPayloadError(err)) return false;
    throw err;
  }
}

async function closeLane(rt: LaneRuntime, forge: object, lane: LaneState, issue: number): Promise<void> {
  const branch = await resolveClosedBranch(forge, issue, true);
  await safeCleanup(rt, issue, branch);
  await safeRelease(forge, lane);
}

export async function reconcile(rt: LaneRuntime, lane: LaneState): Promise<void> {
  const runtime = runtimeObject(rt);
  const state = laneObject(lane);
  if (!runtime || !state) return;
  const issue = readIssue(state);
  if (!isValidIssue(issue)) return;
  const forge = childObject(runtime, 'forge');
  if (!forge) return;
  const listed = await lookupIssue(forge, issue);
  if (!listed.ok) return;
  if (!listed.issue || readField(listed.issue, 'state') === 'closed') {
    await closeLane(rt, forge, state, issue);
    return;
  }
  const labels = sanitizeLabels(readField(listed.issue, 'labels'));
  const fixRound = normalizeNonNegativeInt(readField(state, 'fixRound'));
  const failedRounds = normalizeNonNegativeInt(readField(state, 'failedRounds'));
  state.fixRound = fixRound;
  state.failedRounds = failedRounds;
  state.profile = selectLaneProfile({
    labels,
    failedRounds: state.failedRounds,
    currentProfile: readField(state, 'profile') as LaneState['profile'],
  });
  const pr = await loadPull(forge, issue);
  const branch = normalizeBranch(pr ? readField(pr, 'branch') : undefined, issue);
  if (pr && readField(pr, 'merged') === true) {
    await safeCleanup(rt, issue, branch);
    await safeRelease(forge, state);
    return;
  }
  if (pr) {
    const prNumber = readField(pr, 'number');
    if (!isPositiveSafeInt(prNumber)) return;
    state.pr = prNumber;
    const headSha = trimHeadSha(readField(pr, 'headSha'));
    if (!headSha) {
      state.stage = 'ci-wait';
      return;
    }
    const stage = readField(state, 'stage');
    const laneHead = comparableSha(readField(state, 'head'));
    if ((stage === 'local-check' || stage === 'pr') && laneHead && laneHead !== headSha) return;
    state.head = headSha;
    const config = childObject(runtime, 'config');
    if (!config) {
      state.stage = 'ci-wait';
      return;
    }
    const checksFn = readMethod(forge, 'checks');
    if (!checksFn) {
      state.stage = 'ci-wait';
      return;
    }
    let checksRaw: unknown;
    try {
      checksRaw = await invoke(checksFn, forge, [headSha]);
    } catch (err) {
      if (isPayloadError(err)) {
        state.stage = 'ci-wait';
        return;
      }
      throw err;
    }
    const checks = sanitizeChecks(checksRaw);
    const required = requiredChecksOf(config);
    const phase = checksPhase(checks, required);
    if (phase === 'pending') { state.stage = 'ci-wait'; return; }
    if (phase === 'red') {
      let failure = { summary: FAILURE_TEXT, brief: FAILURE_TEXT };
      try {
        failure = normalizeFailure(await describeFailedChecks(checks, required, forge as LaneRuntime['forge']));
      } catch (err) {
        if (!isPayloadError(err)) throw err;
      }
      if (stage === 'fix' && fixRound > 0) {
        const recordFailure = readMethod(runtime, 'recordFailure');
        if (recordFailure) {
          try {
            await invoke(recordFailure, runtime, [state, 'ci-wait', 'ci-red', failure.summary]);
          } catch (err) {
            if (!isPayloadError(err)) throw err;
          }
        }
        return;
      }
      const recordCheckFailure = readMethod(runtime, 'recordCheckFailure');
      let recorded = { sig: '', repeated: false };
      if (recordCheckFailure) {
        try {
          recorded = normalizeCheckFailure(await invoke(recordCheckFailure, runtime, [state, 'ci-wait', 'ci-red', failure.summary]));
        } catch (err) {
          if (!isPayloadError(err)) throw err;
        }
      }
      const maxFixRounds = normalizeNonNegativeInt(readField(config, 'maxFixRounds'));
      if (fixRound >= maxFixRounds) {
        const blockLane = readMethod(runtime, 'blockLane');
        if (blockLane) {
          try {
            await invoke(blockLane, runtime, [state, `CI stayed red after ${maxFixRounds} fixer rounds (${failure.brief})`]);
          } catch (err) {
            if (!isPayloadError(err)) throw err;
          }
        }
        return;
      }
      if (recorded.repeated) {
        let reason = 'repeated CI failure';
        const sameFailureReason = readMethod(runtime, 'sameFailureReason');
        if (sameFailureReason) {
          try {
            reason = normalizeReason(await invoke(sameFailureReason, runtime, [fixRound, recorded.sig]));
          } catch (err) {
            if (!isPayloadError(err)) throw err;
          }
        }
        await blockOrRecover(rt, state, reason);
        return;
      }
      state.fixRound = fixRound + 1;
      state.failedRounds = state.fixRound - 1;
      state.profile = selectLaneProfile({
        labels,
        failedRounds: state.failedRounds,
        currentProfile: readField(state, 'profile') as LaneState['profile'],
      });
      state.stage = 'fix';
      return;
    }
    if (comparableSha(readField(state, 'reviewedHead')) === headSha) {
      state.stage = 'merge';
      delete state.lastFailure;
    } else {
      state.stage = 'review';
    }
    return;
  }
  const base = await readDefaultBranch(forge);
  const git = childObject(runtime, 'git');
  if (!git) return;
  const ensureWorktree = readMethod(git, 'ensureWorktree');
  if (!ensureWorktree) return;
  let worktree: unknown;
  try {
    worktree = await invoke(ensureWorktree, git, [issue, branch]);
  } catch (err) {
    if (isPayloadError(err)) return;
    throw err;
  }
  const aheadFn = readMethod(git, 'ahead');
  if (!aheadFn || typeof worktree !== 'string' || hasNul(worktree)) return;
  let ahead: unknown;
  try {
    ahead = await invoke(aheadFn, git, [worktree, `origin/${base}`]);
  } catch (err) {
    if (isPayloadError(err)) return;
    throw err;
  }
  const stage = readField(state, 'stage');
  if (ahead && (stage === 'implement' || stage === 'idle')) state.stage = 'local-check';
  else if (stage === 'idle') state.stage = 'implement';
}

export async function tryRecoverGreenPull(rt: LaneRuntime, lane: LaneState): Promise<Step | null> {
  const runtime = runtimeObject(rt);
  const state = laneObject(lane);
  if (!runtime || !state) return null;
  const issue = readIssue(state);
  if (!isValidIssue(issue)) return null;
  const forge = childObject(runtime, 'forge');
  if (!forge) return null;
  const pr = await loadPull(forge, issue);
  if (!pr) return null;
  if (readField(pr, 'merged') === true) {
    await safeCleanup(rt, issue, normalizeBranch(readField(pr, 'branch'), issue));
    await safeRelease(forge, state);
    return 'stop';
  }
  const prNumber = readField(pr, 'number');
  if (!isPositiveSafeInt(prNumber)) return null;
  const headSha = trimHeadSha(readField(pr, 'headSha'));
  if (!headSha) return null;
  const config = childObject(runtime, 'config');
  const checksFn = readMethod(forge, 'checks');
  if (!config || !checksFn) return null;
  let checksRaw: unknown;
  try {
    checksRaw = await invoke(checksFn, forge, [headSha]);
  } catch (err) {
    if (isPayloadError(err)) return null;
    throw err;
  }
  const phase = checksPhase(sanitizeChecks(checksRaw), requiredChecksOf(config));
  if (phase !== 'green' || !pullIsMergeable(pr)) return null;
  state.pr = prNumber;
  state.head = headSha;
  if (comparableSha(readField(state, 'reviewedHead')) === headSha) {
    state.stage = 'merge';
    delete state.lastFailure;
  } else {
    state.stage = 'review';
  }
  state.lastLog = `recovered green PR #${prNumber}`;
  return 'continue';
}

export async function blockOrRecover(rt: LaneRuntime, lane: LaneState, reason: string): Promise<Step> {
  const safeReason = normalizeReason(reason);
  try {
    const recovered = await tryRecoverGreenPull(rt, lane);
    if (recovered) return recovered;
  } catch (err) {
    if (!isPayloadError(err)) throw err;
  }
  const runtime = runtimeObject(rt);
  const state = laneObject(lane);
  const blockLane = runtime ? readMethod(runtime, 'blockLane') : null;
  if (!runtime || !state || !blockLane) return 'stop';
  try {
    await invoke(blockLane, runtime, [state, safeReason]);
  } catch (err) {
    if (isPayloadError(err)) return 'stop';
    throw err;
  }
  return 'stop';
}

export async function worktreeFor(rt: LaneRuntime, lane: LaneState): Promise<string> {
  const state = laneObject(lane);
  const issue = state ? readIssue(state) : lane;
  if (!state || !isValidIssue(issue)) {
    throw new Error(`Invalid lane issue: ${safeString(issue)}`);
  }
  const runtime = runtimeObject(rt);
  if (!runtime) throw new Error('Invalid lane runtime');
  const forge = childObject(runtime, 'forge');
  const git = childObject(runtime, 'git');
  const ensureWorktree = git ? readMethod(git, 'ensureWorktree') : null;
  if (!git || !ensureWorktree) throw new Error('lane git.ensureWorktree is unavailable');
  const branch = forge ? await resolveClosedBranch(forge, issue) : laneBranch(issue);
  try {
    const worktree = await invoke(ensureWorktree, git, [issue, branch]);
    if (typeof worktree !== 'string' || hasNul(worktree) || worktree.trim() === '') {
      throw new Error('lane git.ensureWorktree returned an invalid path');
    }
    return worktree;
  } catch (err) {
    if (isPayloadError(err) || !(err instanceof Error)) throw new Error('lane git.ensureWorktree failed');
    throw err;
  }
}

export async function needIssue(rt: LaneRuntime, lane: LaneState): Promise<IssueCard | null> {
  const runtime = runtimeObject(rt);
  const state = laneObject(lane);
  if (!runtime || !state) return null;
  const issue = readIssue(state);
  if (!isValidIssue(issue)) return null;
  const forge = childObject(runtime, 'forge');
  if (!forge) return null;
  const listed = await lookupIssue(forge, issue);
  if (!listed.ok || !listed.issue || readField(listed.issue, 'state') === 'closed') {
    if (listed.ok) await closeLane(rt, forge, state, issue);
    return null;
  }
  return toIssueCard(listed.issue, issue);
}
