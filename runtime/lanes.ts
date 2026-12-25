/** One lane takes an issue from claim through squash merge. GitHub is the resume authority. */
import { join } from 'node:path';
import { settleAsks } from './ask.ts';
import { createHarness, type HarnessAdapter } from './harness.ts';
import type { LaneRoleName } from './project-config.ts';
import { clipRedacted, failureSignature, failureSignatureLine, oneLine, redactDiff } from './redact.ts';
import {
  appendProjectLog,
  appendRunReceipt,
  appendSchedLogEvent,
  projectDir,
  writePendingPin,
  type LaneState,
  type RunReceipt,
} from './registry.ts';
import { resolveProfileRole, selectLaneProfile, type LaneProfile } from './routing.ts';
import { BudgetCircuitBreakerError, checkDailyBudgetExhausted, nextUtcMidnightIso } from './safety.ts';
import { splitOpenRequirements } from './split.ts';
import { applyInboxResolutions } from './supervisor-inbox.ts';
import { adoptOrphans, applyQuota, block, claimFree, resolveCycleInbox } from './lanes/claim.ts';
import { buildFallbackCandidates, byAge, maybePruneStaleWorktrees } from './lanes/helpers.ts';
import { reconcile } from './lanes/reconcile.ts';
import { fix, implement, localCheck } from './lanes/stages-dev.ts';
import { ciWait, merge, openPr, review } from './lanes/stages-pr.ts';
import { LaneCrashed, type IssueCard, type LaneCycleDeps, type LaneForge, type LaneGit, type LaneRuntime, type Step } from './lanes/types.ts';

export {
  blockedNote,
  displayStage,
  findLanePull,
  hasStateLabel,
  isPullMergeable,
  isTestPath,
  laneBranch,
  legacyLaneBranch,
  listedPaths,
  prSignOff,
  pullRequestBody,
} from './lanes/helpers.ts';
export {
  boundReviewDiff,
  checksPhase,
  isUnassignedCancelled,
  MAX_CI_RERUNS,
  MAX_REVIEW_DIFF_BYTES,
  matchesRequiredCheck,
  summarizeDiffStat,
} from './lanes/checks.ts';
export {
  LaneCrashed,
  type CheckCard,
  type IssueCard,
  type LaneCycleDeps,
  type LaneForge,
  type LaneGit,
  type PullCard,
} from './lanes/types.ts';

const MAX_DATE_MS = 8.64e15;
const SAFE_SLUG = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

type AnyFn = (...args: unknown[]) => unknown;

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isPayloadError(err: unknown): boolean {
  try {
    return err instanceof TypeError || err instanceof RangeError;
  } catch {
    return false;
  }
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

/** Format thrown values, including Symbol and null-prototype objects, without String(). */
function errorText(err: unknown): string {
  try {
    if (err instanceof Error) {
      const message = err.message;
      if (typeof message === 'string') {
        return message.includes('\0') ? message.split('\0').join('') : message;
      }
    }
  } catch {
    return describe(err);
  }
  return describe(err);
}

function hasNul(value: string): boolean {
  return value.includes('\0');
}

/** Non-blank string without NUL. The original text is preserved; trim is only a blank check. */
function usableString(value: unknown): string | undefined {
  if (typeof value !== 'string' || hasNul(value) || value.trim() === '') return undefined;
  return value;
}

function trimmedText(value: unknown): string {
  const text = usableString(value);
  return text ? text.trim() : '';
}

function usableSlug(value: unknown): string | undefined {
  const text = usableString(value);
  if (!text || text.includes('..') || !SAFE_SLUG.test(text)) return undefined;
  return text;
}

function positiveIssue(value: unknown): number | undefined {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value <= 0) return undefined;
  return value;
}

function nonNegativeRound(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return 0;
  const floored = Math.floor(value);
  return Number.isFinite(floored) ? floored : 0;
}

function stringList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const out: string[] = [];
  try {
    for (const item of value) {
      if (typeof item === 'string' && !hasNul(item)) out.push(item);
    }
  } catch (err) {
    if (!isPayloadError(err)) throw err;
  }
  return out;
}

function asExcerpt(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

function sensitivePathsOf(config: unknown): string[] {
  if (!isRecord(config)) return [];
  return stringList(readField(config, 'sensitivePaths'));
}

function laneRows(state: unknown): LaneState[] {
  if (!isRecord(state)) return [];
  const lanes = readField(state, 'lanes');
  if (!Array.isArray(lanes)) return [];
  const out: LaneState[] = [];
  try {
    for (const lane of lanes) {
      if (isRecord(lane)) out.push(lane as LaneState);
    }
  } catch (err) {
    if (!isPayloadError(err)) throw err;
  }
  return out;
}

function laneLabel(lane: object): string {
  const id = readField(lane, 'id');
  if (typeof id === 'string') return hasNul(id) ? id.split('\0').join('') : id;
  if (typeof id === 'number' && Number.isFinite(id)) return String(id);
  return '?';
}

function roleModel(config: object, role: string): string {
  const roles = readField(config, 'roles');
  if (!isRecord(roles)) return '';
  const roleConfig = readField(roles, role);
  if (!isRecord(roleConfig)) return '';
  return trimmedText(readField(roleConfig, 'model'));
}

function splitterRole(config: unknown): object | null {
  if (!isRecord(config)) return null;
  const roles = readField(config, 'roles');
  if (!isRecord(roles)) return null;
  const splitter = readField(roles, 'splitter');
  const implementer = readField(roles, 'implementer');
  if (isRecord(splitter) && trimmedText(readField(splitter, 'harness'))) return splitter;
  return isRecord(implementer) ? implementer : null;
}

/** Non-finite, throwing, or out-of-range clocks throw RangeError from Date#toISOString. */
function cycleNowMs(now: unknown): number {
  if (typeof now !== 'function') return Date.now();
  let raw: unknown;
  try {
    raw = Reflect.apply(now, undefined, []);
  } catch {
    return Date.now();
  }
  if (typeof raw !== 'number' || !Number.isFinite(raw) || Math.abs(raw) > MAX_DATE_MS) return Date.now();
  try {
    const date = new Date(raw);
    if (!Number.isFinite(date.getTime())) return Date.now();
    date.toISOString();
    return raw;
  } catch {
    return Date.now();
  }
}

function isoNow(nowMs: number): string {
  try {
    return new Date(nowMs).toISOString();
  } catch {
    return new Date().toISOString();
  }
}

function openIssues(raw: unknown): IssueCard[] {
  if (!Array.isArray(raw)) return [];
  const open: IssueCard[] = [];
  try {
    for (const item of raw) {
      if (!isRecord(item)) continue;
      if (readField(item, 'state') !== 'open') continue;
      open.push(item as IssueCard);
    }
  } catch (err) {
    if (!isPayloadError(err)) throw err;
  }
  try {
    open.sort((a, b) => {
      try {
        return byAge(a, b);
      } catch {
        return 0;
      }
    });
  } catch {
    // Keep insertion order when a hostile issue cannot be ordered.
  }
  return open;
}

function isLaneCrashed(err: unknown): boolean {
  try {
    return err instanceof LaneCrashed;
  } catch {
    return false;
  }
}

function isBudgetError(err: unknown): err is BudgetCircuitBreakerError {
  try {
    return err instanceof BudgetCircuitBreakerError;
  } catch {
    return false;
  }
}

async function invokeOptional(fn: AnyFn | null, thisArg: unknown, args: unknown[]): Promise<unknown> {
  if (!fn) return undefined;
  return Reflect.apply(fn, thisArg, args);
}

export async function runLaneCycle(deps: LaneCycleDeps): Promise<{ restart: boolean }> {
  try {
    return await runLaneCycleGuarded(deps);
  } catch (err) {
    if (isPayloadError(err)) return { restart: false };
    throw err;
  }
}

async function runLaneCycleGuarded(deps: LaneCycleDeps): Promise<{ restart: boolean }> {
  if (!isRecord(deps)) return { restart: false };
  const config = readField(deps, 'config');
  const forge = readField(deps, 'forge');
  const git = readField(deps, 'git');
  const state = readField(deps, 'state');
  if (!isRecord(config) || !isRecord(forge) || !isRecord(git) || !isRecord(state)) return { restart: false };

  const nowFn = readField(deps, 'now');
  const nowMs = () => cycleNowMs(nowFn);
  const logFn = asFn(readField(deps, 'log'));
  const log = (line: string) => {
    if (!logFn) return;
    try {
      Reflect.apply(logFn, undefined, [oneLine(line)]);
    } catch (err) {
      if (!isPayloadError(err)) throw err;
    }
  };
  const home = usableString(readField(deps, 'home'));
  const slug = usableSlug(readField(deps, 'slug'));
  const slugText = usableString(readField(deps, 'slug'));
  let inbox: Awaited<ReturnType<typeof resolveCycleInbox>>;
  try {
    inbox = await resolveCycleInbox(deps);
  } catch (err) {
    if (!isPayloadError(err)) throw err;
    inbox = undefined;
  }
  let interventionStateDir: string | undefined;
  if (home && slug) {
    try {
      interventionStateDir = join(projectDir(home, slug), 'state');
    } catch (err) {
      if (!isPayloadError(err)) throw err;
    }
  }
  const blockLane = (lane: LaneState, reason: string, category: 'liveness' | 'decision' = 'liveness') => (
    block(forge as LaneForge, lane, reason, inbox, slugText, nowMs(), interventionStateDir, category)
  );
  const saveFn = asFn(readField(deps, 'save'));
  let saving: Promise<void> = Promise.resolve();
  const save = () => {
    const next = saving.catch(() => undefined).then(async () => {
      if (!saveFn) return;
      await Reflect.apply(saveFn, undefined, []);
    });
    saving = next;
    return next;
  };
  const excerpts = new Map<string, string>();
  const paths = sensitivePathsOf(config);
  const safeHead = async (worktree: string, fallback: string | null): Promise<string | null> => {
    const head = asFn(readField(git, 'head'));
    if (!head) return fallback;
    try {
      const value = await Reflect.apply(head, git, [worktree]);
      if (typeof value !== 'string' || hasNul(value) || value.trim() === '') return fallback;
      return value;
    } catch {
      return fallback;
    }
  };
  const sameFailureReason = (fixRound: number, sig: string): string => (
    `same failure twice after fixer round ${nonNegativeRound(fixRound)}: ${failureSignatureLine(typeof sig === 'string' ? sig : '')}`
  );
  const recordFailure = (lane: LaneState, stage: string, kind: string, rawExcerpt: string): string => {
    const excerpt = clipRedacted(redactDiff(asExcerpt(rawExcerpt), paths), 2000);
    if (isRecord(lane)) {
      const id = readField(lane, 'id');
      if (typeof id === 'string' || (typeof id === 'number' && Number.isFinite(id))) excerpts.set(String(id), excerpt);
      const head = readField(lane, 'head');
      writeField(lane, 'lastFailure', {
        stage: typeof stage === 'string' ? stage : '',
        kind: typeof kind === 'string' ? kind : '',
        excerpt,
        head: typeof head === 'string' || head === null ? head : null,
        at: isoNow(nowMs()),
      });
    }
    return excerpt;
  };
  const recordCheckFailure = (
    lane: LaneState,
    stage: string,
    kind: 'local-check' | 'ci-red' | 'secret-scan',
    rawExcerpt: string,
  ): { sig: string; repeated: boolean } => {
    const text = asExcerpt(rawExcerpt);
    const sig = failureSignature(redactDiff(text, paths));
    const sigs = isRecord(lane) ? stringList(readField(lane, 'failureSigs')) : [];
    const round = isRecord(lane) ? nonNegativeRound(readField(lane, 'fixRound')) : 0;
    const prevSig = sigs.length > 0 ? sigs[sigs.length - 1] : undefined;
    const repeated = round > 0 && prevSig === sig;
    recordFailure(lane, stage, kind, text);
    if (isRecord(lane)) writeField(lane, 'failureSigs', [...sigs, sig]);
    return { sig, repeated };
  };
  const recordReceipt = async (
    lane: LaneState,
    entry: Omit<RunReceipt, 'at' | 'slug' | 'issue' | 'lane'>,
  ): Promise<void> => {
    if (!home || !slug || !isRecord(lane) || !isRecord(entry)) return;
    const at = isoNow(nowMs());
    const issue = positiveIssue(readField(lane, 'issue'));
    const laneId = readField(lane, 'id');
    const status = readField(entry, 'status');
    const checkExit = readField(entry, 'checkExit');
    const signature = readField(entry, 'signature');
    const excerpt = clipRedacted(redactDiff(asExcerpt(readField(entry, 'excerpt')), paths), 500);
    try {
      await appendRunReceipt(home, slug, {
        at,
        slug,
        issue: issue ?? null,
        lane: typeof laneId === 'string' ? laneId : '',
        ...entry,
        excerpt,
        signature: typeof signature === 'string' ? signature : null,
      });
    } catch (err) {
      if (!isPayloadError(err)) {
        // appendRunReceipt already swallows IO failures; keep payload errors local too.
      }
    }
    if (issue === undefined) return;
    let rc: number;
    if (status === 'timeout') rc = 124;
    else if (status === 'killed' || status === 'sigterm') rc = -15;
    else if (typeof checkExit === 'number' && Number.isInteger(checkExit)) rc = checkExit;
    else rc = status === 'ok' ? 0 : 1;
    try {
      await appendSchedLogEvent(home, slug, {
        kind: 'stage',
        at,
        worker: issue,
        rc,
        finalState: typeof status === 'string' ? status : '',
      });
    } catch {
      // Best-effort telemetry: never block or fail a lane cycle.
    }
  };
  const effectiveModel = (role: LaneRoleName, failedRounds: number, profile?: LaneProfile): string => {
    try {
      const rounds = nonNegativeRound(failedRounds);
      const activeProfile = selectLaneProfile({
        failedRounds: rounds,
        currentProfile: profile === 'deep' || profile === 'standard' ? profile : undefined,
      });
      let resolved = '';
      try {
        resolved = trimmedText(resolveProfileRole(config as LaneCycleDeps['config'], role, activeProfile).model);
      } catch (err) {
        if (!isPayloadError(err)) throw err;
      }
      const base = roleModel(config, role);
      const hasProfileModelOverride = Boolean(resolved && base && resolved !== base);
      const escalation = trimmedText(readField(config, 'escalationModel'));
      if (rounds >= 2 && escalation && !hasProfileModelOverride) return escalation;
      return resolved || base;
    } catch (err) {
      if (isPayloadError(err)) return '';
      throw err;
    }
  };

  const lanes = laneRows(state);
  for (const lane of lanes) {
    if (readField(lane, 'alive')) {
      writeField(lane, 'alive', false);
      writeField(lane, 'lastLog', 'resumed after lane process died');
      log(`lane ${laneLabel(lane)} resumed after lane process died`);
    }
  }
  await save();

  if (inbox) {
    try {
      await applyInboxResolutions({ inbox, forge: forge as LaneForge, slug: slugText, now: nowMs() });
    } catch (err) {
      if (!isPayloadError(err)) throw err;
    }
  }
  const beforeClaim = asFn(readField(deps, 'beforeClaim'));
  if (beforeClaim) {
    try {
      await Reflect.apply(beforeClaim, undefined, []);
    } catch (err) {
      if (!isPayloadError(err)) throw err;
    }
  }

  const quotaPause = await applyQuota(deps, nowMs, log);
  const dailyBudgetPause = quotaPause ? null : checkDailyBudgetExhausted(state as LaneCycleDeps['state'], config as LaneCycleDeps['config'], nowMs());
  if (dailyBudgetPause) {
    writeField(state, 'pauseReason', dailyBudgetPause);
    writeField(state, 'pauseUntil', nextUtcMidnightIso(nowMs()));
  }
  const pause = quotaPause || Boolean(dailyBudgetPause);
  let listed: unknown = [];
  const listIssues = asFn(readField(forge, 'listIssues'));
  if (listIssues) {
    try {
      listed = await Reflect.apply(listIssues, forge, []);
    } catch (err) {
      if (!isPayloadError(err)) throw err;
      listed = [];
    }
  }
  const open = openIssues(listed);
  const claimedAt = isoNow(nowMs());
  try {
    await adoptOrphans(forge as LaneForge, state as LaneCycleDeps['state'], open, claimedAt, inbox, slugText);
  } catch (err) {
    if (!isPayloadError(err)) throw err;
  }
  const checkCommand = trimmedText(readField(config, 'checkCommand'));
  if (!pause && checkCommand) {
    try {
      await claimFree(forge as LaneForge, state as LaneCycleDeps['state'], open, claimedAt, log, inbox, slugText, home);
    } catch (err) {
      if (!isPayloadError(err)) throw err;
    }
  } else if (pause) {
    const reason = readField(state, 'pauseReason');
    log(typeof reason === 'string' && reason.trim() && !hasNul(reason) ? reason : 'quota pause');
  } else if (!checkCommand) log('skipping claims: check command is empty');
  await save();
  try {
    await maybePruneStaleWorktrees(git as LaneGit, lanes, nowMs, log);
  } catch (err) {
    if (!isPayloadError(err)) throw err;
  }

  const suppliedHarness = readField(deps, 'createHarness');
  const makeHarness = typeof suppliedHarness === 'function'
    ? suppliedHarness
    : suppliedHarness == null
      ? createHarness
      : null;
  const harnesses = new Map<string, HarnessAdapter>();
  const harnessFor = (role: LaneRoleName, profile: LaneProfile = 'standard') => {
    const key = `${role}:${profile}`;
    const cached = harnesses.get(key);
    if (cached) return cached;
    const unavailable: HarnessAdapter = {
      name: 'unavailable',
      supportsJsonSchema: false,
      async run() {
        throw new Error('createHarness unavailable');
      },
    };
    if (typeof makeHarness !== 'function') return unavailable;
    let roleConfig: unknown;
    try {
      roleConfig = resolveProfileRole(config as LaneCycleDeps['config'], role, profile);
    } catch (err) {
      if (isPayloadError(err)) return unavailable;
      throw err;
    }
    try {
      const created = Reflect.apply(makeHarness as AnyFn, undefined, [{
        role: roleConfig,
        spawn: readField(deps, 'spawn'),
        sensitivePaths: Array.isArray(readField(config, 'sensitivePaths')) ? readField(config, 'sensitivePaths') : [],
        env: readField(deps, 'env'),
      }]);
      if (created && typeof created === 'object') {
        harnesses.set(key, created as HarnessAdapter);
        return created as HarnessAdapter;
      }
    } catch (err) {
      if (!isPayloadError(err)) throw err;
    }
    return unavailable;
  };

  const rt: LaneRuntime = {
    deps,
    config: config as LaneCycleDeps['config'],
    forge: forge as LaneForge,
    git: git as LaneGit,
    state: state as LaneCycleDeps['state'],
    inbox,
    excerpts,
    nowMs,
    log,
    save,
    blockLane,
    safeHead,
    sameFailureReason,
    recordFailure,
    recordCheckFailure,
    recordReceipt,
    effectiveModel,
    harnessFor,
  };

  await Promise.all(lanes.filter((lane) => readField(lane, 'issue') != null).map(async (lane) => {
    try {
      await advance(lane);
    } catch (err) {
      if (isLaneCrashed(err)) return;
      writeField(lane, 'alive', false);
      const text = oneLine(errorText(err));
      writeField(lane, 'lastLog', text);
      log(text);
      await save();
    }
  }));

  const pendingPin = trimmedText(readField(state, 'pendingPin'));
  const installPin = asFn(readField(deps, 'installPin'));
  const idle = lanes.every((lane) => !readField(lane, 'alive'));
  if (readField(config, 'pinAfterMerge') && pendingPin && idle && installPin) {
    const issue = positiveIssue(readField(state, 'pendingPinIssue'));
    if (home && slug && issue !== undefined) {
      try {
        await writePendingPin(home, { sha: pendingPin, slug, issue });
      } catch (err) {
        if (!isPayloadError(err)) throw err;
      }
    }
    await invokeOptional(installPin, undefined, [pendingPin]);
    writeField(state, 'pendingPin', null);
    writeField(state, 'pendingPinIssue', null);
    await save();
    log(`installed pin ${pendingPin}`);
    return { restart: true };
  }
  return { restart: false };

  async function advance(lane: LaneState): Promise<void> {
    writeField(lane, 'alive', true);
    await save();
    try {
      await reconcile(rt, lane);
      let guard = 0;
      while (readField(lane, 'issue') != null && guard < 32) {
        guard += 1;
        const finished = readField(lane, 'stage');
        const next = await step(lane);
        await save();
        const crashAfter = asFn(readField(deps, 'crashAfter'));
        let crashed = false;
        if (crashAfter) {
          try {
            crashed = Boolean(Reflect.apply(crashAfter, undefined, [lane, finished]));
          } catch (err) {
            if (!isPayloadError(err)) throw err;
          }
        }
        if (crashed) {
          writeField(lane, 'alive', true);
          writeField(lane, 'lastLog', 'lane process died');
          await save();
          throw new LaneCrashed();
        }
        if (next !== 'continue') break;
      }
    } catch (err) {
      if (isBudgetError(err)) {
        rt.log(typeof err.message === 'string' ? err.message : errorText(err));
        rt.recordFailure(lane, typeof readField(lane, 'stage') === 'string' ? readField(lane, 'stage') as string : '', 'budget', typeof err.message === 'string' ? err.message : '');
        if (home && slug && typeof err.message === 'string') {
          try {
            await appendProjectLog(home, slug, err.message);
          } catch {
            // Best-effort journal logging.
          }
        }
        if (err.scope === 'daily') {
          writeField(state as object, 'pauseReason', err.message);
          writeField(state as object, 'pauseUntil', nextUtcMidnightIso(nowMs()));
        }
        await rt.blockLane(lane, typeof err.message === 'string' ? err.message : errorText(err), 'liveness');
        writeField(lane, 'alive', false);
        await save();
        return;
      }
      throw err;
    }
    writeField(lane, 'alive', false);
    await save();
  }

  async function step(lane: LaneState): Promise<Step> {
    const stage = readField(lane, 'stage');
    const round = nonNegativeRound(readField(lane, 'fixRound'));
    if (stage === 'implement') return implement(rt, lane);
    if (stage === 'local-check') return localCheck(rt, lane);
    if (stage === 'pr') return openPr(rt, lane);
    if (stage === 'review') return review(rt, lane);
    if (stage === 'merge') return merge(rt, lane);
    if (stage === 'fix' && round > 0) return fix(rt, lane);
    return ciWait(rt, lane);
  }
}

/** Run one supervisor-directed project cycle: split open requirements, settle timed-out asks, and advance lanes. */
export async function runProjectCycle(deps: LaneCycleDeps & { checkout: string }): Promise<{ restart: boolean }> {
  try {
    if (!isRecord(deps)) return { restart: false };
    const prior = asFn(readField(deps, 'beforeClaim'));
    let inbox: Awaited<ReturnType<typeof resolveCycleInbox>>;
    try {
      inbox = await resolveCycleInbox(deps);
    } catch (err) {
      if (!isPayloadError(err)) throw err;
      inbox = undefined;
    }
    const config = readField(deps, 'config');
    const forge = readField(deps, 'forge');
    const checkout = trimmedText(readField(deps, 'checkout'));
    const suppliedHarness = readField(deps, 'createHarness');
    const makeHarness = typeof suppliedHarness === 'function'
      ? suppliedHarness
      : suppliedHarness == null
        ? createHarness
        : null;
    let splitter: HarnessAdapter | null = null;
    const role = splitterRole(config);
    if (makeHarness && role) {
      try {
        const created = await Promise.resolve(Reflect.apply(makeHarness as AnyFn, undefined, [{
          role,
          spawn: readField(deps, 'spawn'),
          sensitivePaths: Array.isArray(isRecord(config) ? readField(config, 'sensitivePaths') : undefined)
            ? readField(config as object, 'sensitivePaths')
            : [],
          env: readField(deps, 'env'),
        }]));
        if (created && typeof created === 'object') splitter = created as HarnessAdapter;
      } catch (err) {
        if (!isPayloadError(err)) throw err;
      }
    }
    return await runLaneCycle({
      ...deps,
      inbox,
      beforeClaim: async () => {
        if (splitter && checkout && isRecord(config) && isRecord(forge) && asFn(readField(forge, 'listIssues'))) {
          try {
            let fallbackChain: ReturnType<typeof buildFallbackCandidates> | undefined;
            const chain = readField(config, 'fallbackChain');
            if (chain == null || Array.isArray(chain)) {
              try {
                fallbackChain = buildFallbackCandidates({
                  config: config as LaneCycleDeps['config'],
                  spawn: readField(deps, 'spawn') as LaneCycleDeps['spawn'],
                  env: readField(deps, 'env') as LaneCycleDeps['env'],
                  ...(typeof suppliedHarness === 'function' ? { makeHarness: suppliedHarness as NonNullable<LaneCycleDeps['createHarness']> } : {}),
                });
              } catch (err) {
                if (!isPayloadError(err)) throw err;
              }
            }
            await splitOpenRequirements({
              config: config as LaneCycleDeps['config'],
              forge: forge as LaneForge,
              harness: splitter,
              worktree: checkout,
              inbox,
              slug: slugTextOf(deps),
              fallbackChain,
            });
          } catch (err) {
            if (!isPayloadError(err)) throw err;
          }
        }
        if (isRecord(forge) && asFn(readField(forge, 'listIssues'))) {
          try {
            await settleAsks(forge as LaneForge, cycleNowMs(readField(deps, 'now')));
          } catch (err) {
            if (!isPayloadError(err)) throw err;
          }
        }
        if (prior) await Reflect.apply(prior, undefined, []);
      },
    });
  } catch (err) {
    if (isPayloadError(err)) return { restart: false };
    throw err;
  }
}

function slugTextOf(deps: object): string | undefined {
  return usableString(readField(deps, 'slug'));
}
