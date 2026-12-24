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
import { LaneCrashed, type LaneCycleDeps, type LaneRuntime, type Step } from './lanes/types.ts';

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

/** Non-finite or out-of-range clocks throw RangeError from Date#toISOString. */
function cycleNowMs(now: (() => number) | undefined): number {
  const raw = now?.();
  if (typeof raw === 'number' && Number.isFinite(raw) && Math.abs(raw) <= MAX_DATE_MS) return raw;
  return Date.now();
}

export async function runLaneCycle(deps: LaneCycleDeps): Promise<{ restart: boolean }> {
  const nowMs = () => cycleNowMs(deps.now);
  const log = (line: string) => deps.log?.(oneLine(line));
  const { config, forge, git, state } = deps;
  const inbox = await resolveCycleInbox(deps);
  const interventionStateDir = deps.home && deps.slug ? join(projectDir(deps.home, deps.slug), 'state') : undefined;
  const blockLane = (lane: LaneState, reason: string, category: 'liveness' | 'decision' = 'liveness') => (
    block(forge, lane, reason, inbox, deps.slug, nowMs(), interventionStateDir, category)
  );
  let saving: Promise<void> = Promise.resolve();
  const save = () => {
    const next = saving.catch(() => undefined).then(() => deps.save());
    saving = next;
    return next;
  };
  const excerpts = new Map<string, string>();
  const safeHead = async (worktree: string, fallback: string | null): Promise<string | null> => {
    try {
      return await git.head(worktree);
    } catch {
      return fallback;
    }
  };
  const sameFailureReason = (fixRound: number, sig: string): string => (
    `same failure twice after fixer round ${fixRound}: ${failureSignatureLine(sig)}`
  );
  const recordFailure = (lane: LaneState, stage: string, kind: string, rawExcerpt: string): string => {
    const excerpt = clipRedacted(redactDiff(rawExcerpt, config.sensitivePaths), 2000);
    excerpts.set(lane.id, excerpt);
    lane.lastFailure = {
      stage,
      kind,
      excerpt,
      head: lane.head,
      at: new Date(nowMs()).toISOString(),
    };
    return excerpt;
  };
  const recordCheckFailure = (
    lane: LaneState,
    stage: string,
    kind: 'local-check' | 'ci-red' | 'secret-scan',
    rawExcerpt: string,
  ): { sig: string; repeated: boolean } => {
    const sig = failureSignature(redactDiff(rawExcerpt, config.sensitivePaths));
    const prevSig = lane.failureSigs?.[lane.failureSigs.length - 1];
    const repeated = lane.fixRound > 0 && prevSig === sig;
    recordFailure(lane, stage, kind, rawExcerpt);
    lane.failureSigs = [...(lane.failureSigs ?? []), sig];
    return { sig, repeated };
  };
  const recordReceipt = async (
    lane: LaneState,
    entry: Omit<RunReceipt, 'at' | 'slug' | 'issue' | 'lane'>,
  ): Promise<void> => {
    if (!deps.home || !deps.slug) return;
    const at = new Date(nowMs()).toISOString();
    await appendRunReceipt(deps.home, deps.slug, {
      at,
      slug: deps.slug,
      issue: lane.issue,
      lane: lane.id,
      ...entry,
      excerpt: clipRedacted(redactDiff(entry.excerpt, config.sensitivePaths), 500),
      signature: entry.signature ?? null,
    });
    if (lane.issue != null) {
      let rc: number;
      if (entry.status === 'timeout') rc = 124;
      else if (entry.status === 'killed' || entry.status === 'sigterm') rc = -15;
      else if (Number.isInteger(entry.checkExit)) rc = entry.checkExit as number;
      else rc = entry.status === 'ok' ? 0 : 1;
      try {
        await appendSchedLogEvent(deps.home, deps.slug, {
          kind: 'stage',
          at,
          worker: lane.issue,
          rc,
          finalState: entry.status,
        });
      } catch {
        // Best-effort telemetry: never block or fail a lane cycle.
      }
    }
  };
  const effectiveModel = (role: LaneRoleName, failedRounds: number, profile?: LaneProfile): string => {
    const activeProfile = selectLaneProfile({ failedRounds, currentProfile: profile });
    const roleConfig = resolveProfileRole(config, role, activeProfile);
    const hasProfileModelOverride = Boolean(roleConfig.model && roleConfig.model !== config.roles[role].model);
    if (failedRounds >= 2 && config.escalationModel && !hasProfileModelOverride) {
      return config.escalationModel;
    }
    return roleConfig.model;
  };

  for (const lane of state.lanes) {
    if (lane.alive) {
      lane.alive = false;
      lane.lastLog = 'resumed after lane process died';
      log(`lane ${lane.id} resumed after lane process died`);
    }
  }
  await save();

  if (inbox) await applyInboxResolutions({ inbox, forge, slug: deps.slug, now: nowMs() });
  if (deps.beforeClaim) await deps.beforeClaim();

  const quotaPause = await applyQuota(deps, nowMs, log);
  const dailyBudgetPause = quotaPause ? null : checkDailyBudgetExhausted(state, config, nowMs());
  if (dailyBudgetPause) {
    state.pauseReason = dailyBudgetPause;
    state.pauseUntil = nextUtcMidnightIso(nowMs());
  }
  const pause = quotaPause || Boolean(dailyBudgetPause);
  const issues = await forge.listIssues();
  const open = issues.filter((issue) => issue.state === 'open').sort(byAge);
  await adoptOrphans(forge, state, open, new Date(nowMs()).toISOString(), inbox, deps.slug);
  const checkCommand = config.checkCommand.trim();
  if (!pause && checkCommand) await claimFree(forge, state, open, new Date(nowMs()).toISOString(), log, inbox, deps.slug, deps.home);
  else if (pause) log(state.pauseReason ?? 'quota pause');
  else if (!checkCommand) log('skipping claims: check command is empty');
  await save();
  await maybePruneStaleWorktrees(git, state.lanes, nowMs, log);

  const makeHarness = deps.createHarness ?? createHarness;
  const harnesses = new Map<string, HarnessAdapter>();
  const harnessFor = (role: LaneRoleName, profile: LaneProfile = 'standard') => {
    const key = `${role}:${profile}`;
    const cached = harnesses.get(key);
    if (cached) return cached;
    const roleConfig = resolveProfileRole(config, role, profile);
    const created = makeHarness({
      role: roleConfig,
      spawn: deps.spawn,
      sensitivePaths: config.sensitivePaths,
      env: deps.env,
    });
    harnesses.set(key, created);
    return created;
  };

  const rt: LaneRuntime = {
    deps,
    config,
    forge,
    git,
    state,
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

  await Promise.all(state.lanes.filter((lane) => lane.issue != null).map(async (lane) => {
    try {
      await advance(lane);
    } catch (err) {
      if (err instanceof LaneCrashed) return;
      lane.alive = false;
      lane.lastLog = oneLine(err instanceof Error ? err.message : String(err));
      log(lane.lastLog);
      await save();
    }
  }));

  const pendingPin = state.pendingPin?.trim() ?? '';
  if (config.pinAfterMerge && pendingPin && state.lanes.every((lane) => !lane.alive) && deps.installPin) {
    const sha = pendingPin;
    const issue = state.pendingPinIssue;
    if (deps.home && deps.slug && issue != null) {
      await writePendingPin(deps.home, { sha, slug: deps.slug, issue });
    }
    await deps.installPin(sha);
    state.pendingPin = null;
    state.pendingPinIssue = null;
    await save();
    log(`installed pin ${sha}`);
    return { restart: true };
  }
  return { restart: false };

  async function advance(lane: LaneState): Promise<void> {
    lane.alive = true;
    await save();
    try {
      await reconcile(rt, lane);
      let guard = 0;
      while (lane.issue != null && guard < 32) {
        guard += 1;
        const finished = lane.stage;
        const next = await step(lane);
        await save();
        if (deps.crashAfter?.(lane, finished)) {
          lane.alive = true;
          lane.lastLog = 'lane process died';
          await save();
          throw new LaneCrashed();
        }
        if (next !== 'continue') break;
      }
    } catch (err) {
      if (err instanceof BudgetCircuitBreakerError) {
        rt.log(err.message);
        rt.recordFailure(lane, lane.stage, 'budget', err.message);
        if (deps.home && deps.slug) {
          try {
            await appendProjectLog(deps.home, deps.slug, err.message);
          } catch {
            // Best-effort journal logging.
          }
        }
        if (err.scope === 'daily') {
          state.pauseReason = err.message;
          state.pauseUntil = nextUtcMidnightIso(nowMs());
        }
        await rt.blockLane(lane, err.message, 'liveness');
        lane.alive = false;
        await save();
        return;
      }
      throw err;
    }
    lane.alive = false;
    await save();
  }

  async function step(lane: LaneState): Promise<Step> {
    if (lane.stage === 'implement') return implement(rt, lane);
    if (lane.stage === 'local-check') return localCheck(rt, lane);
    if (lane.stage === 'pr') return openPr(rt, lane);
    if (lane.stage === 'review') return review(rt, lane);
    if (lane.stage === 'merge') return merge(rt, lane);
    if (lane.stage === 'fix' && lane.fixRound > 0) return fix(rt, lane);
    return ciWait(rt, lane);
  }
}

/** Run one supervisor-directed project cycle: split open requirements, settle timed-out asks, and advance lanes. */
export async function runProjectCycle(deps: LaneCycleDeps & { checkout: string }): Promise<{ restart: boolean }> {
  const prior = deps.beforeClaim;
  const inbox = await resolveCycleInbox(deps);
  const makeHarness = deps.createHarness ?? createHarness;
  const splitter = makeHarness({
    role: deps.config.roles.splitter.harness.trim() ? deps.config.roles.splitter : deps.config.roles.implementer,
    spawn: deps.spawn,
    sensitivePaths: deps.config.sensitivePaths,
    env: deps.env,
  });
  return runLaneCycle({
    ...deps,
    inbox,
    beforeClaim: async () => {
      await splitOpenRequirements({
        config: deps.config,
        forge: deps.forge,
        harness: splitter,
        worktree: deps.checkout,
        inbox,
        slug: deps.slug,
        fallbackChain: buildFallbackCandidates({
          config: deps.config,
          spawn: deps.spawn,
          env: deps.env,
          makeHarness: deps.createHarness,
        }),
      });
      await settleAsks(deps.forge, cycleNowMs(deps.now));
      if (prior) await prior();
    },
  });
}
