import { createHarness, quotaDecision } from '../harness.ts';
import { recordIntervention } from '../interventions.ts';
import { oneLine } from '../redact.ts';
import { appendSchedLogEvent, resolveSupervisorForSlug, type LaneState, type ProjectState } from '../registry.ts';
import { selectLaneProfile } from '../routing.ts';
import { openSupervisorInbox, type SupervisorInbox } from '../supervisor-inbox.ts';
import { blockedNote, hasLabel, hasStateLabel } from './helpers.ts';
import type { IssueCard, LaneCycleDeps, LaneForge } from './types.ts';

export function assign(lane: LaneState, issue: IssueCard, now: string): void {
  lane.issue = issue.number;
  lane.title = issue.title;
  lane.stage = 'implement';
  lane.fixRound = 0;
  lane.failedRounds = 0;
  lane.profile = selectLaneProfile({ labels: issue.labels, failedRounds: 0 });
  lane.startedAt = now;
  lane.lastLog = `claimed #${issue.number}`;
  lane.alive = false;
  lane.pr = null;
  lane.head = null;
  lane.reviewedHead = null;
  lane.writerRunId = null;
  lane.reviewRunId = null;
  lane.tokens = [];
  lane.ciReruns = 0;
  lane.ciRerunHead = null;
  delete lane.lastFailure;
  delete lane.failureSigs;
  delete lane.lastLocalCheck;
}

function resetLane(lane: LaneState): void {
  lane.issue = null;
  lane.title = '';
  lane.stage = 'idle';
  lane.fixRound = 0;
  lane.failedRounds = 0;
  lane.startedAt = null;
  lane.alive = false;
  lane.pr = null;
  lane.head = null;
  lane.reviewedHead = null;
  lane.writerRunId = null;
  lane.reviewRunId = null;
  lane.tokens = [];
  lane.ciReruns = 0;
  lane.ciRerunHead = null;
  delete lane.lastFailure;
  delete lane.failureSigs;
  delete lane.lastLocalCheck;
  delete lane.profile;
}

export async function release(forge: LaneForge, lane: LaneState): Promise<void> {
  if (lane.issue != null) {
    try { await forge.removeLabels(lane.issue, ['ss:wip']); } catch { /* already gone */ }
    try { await forge.removeLabels(lane.issue, ['rt:wip']); } catch { /* legacy cleanup */ }
  }
  resetLane(lane);
}

function toIsoTimestamp(now: number | undefined): string | undefined {
  if (typeof now !== 'number' || !Number.isFinite(now)) return undefined;
  const date = new Date(now);
  return Number.isFinite(date.getTime()) ? date.toISOString() : undefined;
}

export async function block(
  forge: LaneForge,
  lane: LaneState,
  reason: string,
  inbox?: SupervisorInbox,
  slug?: string,
  now?: number,
  stateDir?: string,
  category: 'liveness' | 'decision' = 'liveness',
): Promise<void> {
  const issue = lane.issue;
  const title = lane.title;
  const laneId = lane.id;
  const normalizedReason = oneLine(reason) || 'blocked';
  lane.lastLog = normalizedReason;
  lane.stage = 'blocked';
  if (issue != null) {
    await forge.addLabels(issue, ['ss:blocked']);
    for (const label of ['ss:wip', 'ss:go', 'rt:wip', 'rt:go']) {
      try { await forge.removeLabels(issue, [label]); } catch { /* already gone */ }
    }
    await forge.comment(issue, blockedNote(normalizedReason));
    const at = toIsoTimestamp(now);
    inbox?.enqueue({
      kind: 'block',
      issue,
      slug,
      laneId,
      title,
      reason: normalizedReason,
      createdAt: at,
    });
    if (stateDir) {
      recordIntervention({
        stateDir,
        category,
        ref: `#${issue}`,
        reason: normalizedReason,
        source: 'self',
        kind: 'pause',
        internalized: 'no',
        at,
      });
    }
  }
  resetLane(lane);
}

export async function resolveCycleInbox(
  deps: Pick<LaneCycleDeps, 'inbox' | 'home' | 'slug' | 'now'>,
): Promise<SupervisorInbox | undefined> {
  if (deps.inbox) return deps.inbox;
  if (!deps.home) return undefined;
  const supervisor = deps.slug ? await resolveSupervisorForSlug(deps.home, deps.slug) : undefined;
  return openSupervisorInbox(deps.home, { now: deps.now, supervisor });
}

export async function applyQuota(deps: LaneCycleDeps, nowMs: () => number, log: (line: string) => void): Promise<boolean> {
  const { config, state } = deps;
  const rawNow = nowMs();
  const now = typeof rawNow === 'number' && Number.isFinite(rawNow) && Number.isFinite(new Date(rawNow).getTime())
    ? rawNow
    : Date.now();
  if (state.pauseUntil && Date.parse(state.pauseUntil) > now) return true;
  const cacheMs = 5 * 60 * 1000;
  const checkedMs = state.usageCheckedAt ? Date.parse(state.usageCheckedAt) : NaN;
  const fresh = Number.isFinite(checkedMs) && checkedMs <= now && now - checkedMs < cacheMs;
  let probe = fresh ? state.usageCache : null;
  if (!fresh) {
    try {
      const adapter = (deps.createHarness ?? createHarness)({
        role: config.roles.implementer,
        spawn: deps.spawn,
        sensitivePaths: config.sensitivePaths,
        env: deps.env,
      });
      probe = adapter.usage ? await adapter.usage() : null;
    } catch (err) {
      const reason = oneLine(`usage probe failed: ${err instanceof Error ? err.message : String(err)}`, 240);
      state.pauseReason = reason;
      state.usageCheckedAt = null;
      state.usageCache = null;
      log(reason);
      return true;
    }
    state.usageCache = probe;
    state.usageCheckedAt = new Date(now).toISOString();
  }
  if (!probe) {
    state.pauseReason = null;
    state.pauseUntil = null;
    return false;
  }
  const decision = quotaDecision(probe, { fiveHourMin: config.quotaFiveHourMin, weeklyMin: config.quotaWeeklyMin }, now);
  if (!decision.pause) {
    state.pauseReason = null;
    state.pauseUntil = null;
    return false;
  }
  if (config.fallbackChain?.length) {
    const makeHarness = deps.createHarness ?? createHarness;
    for (const entry of config.fallbackChain) {
      try {
        const fbAdapter = makeHarness({
          role: entry,
          spawn: deps.spawn,
          sensitivePaths: config.sensitivePaths,
          env: deps.env,
        });
        const fbProbe = fbAdapter.usage ? await fbAdapter.usage() : null;
        const fbDecision = quotaDecision(
          fbProbe,
          { fiveHourMin: config.quotaFiveHourMin, weeklyMin: config.quotaWeeklyMin },
          now,
        );
        if (!fbDecision.pause) {
          log(`quota pause bypassed via fallbackChain (${decision.reason})`);
          state.pauseReason = null;
          state.pauseUntil = null;
          return false;
        }
      } catch {
        // Ignore broken fallback probe and check next candidate.
      }
    }
  }
  const reason = `quota pause: ${decision.reason}`;
  if (state.pauseReason !== reason) log(reason);
  state.pauseReason = reason;
  state.pauseUntil = decision.until;
  return true;
}

export async function adoptOrphans(
  _forge: LaneForge,
  state: ProjectState,
  issues: IssueCard[],
  now: string,
  inbox?: SupervisorInbox,
  slug?: string,
): Promise<void> {
  const held = new Set(state.lanes.map((lane) => lane.issue).filter((issue): issue is number => issue != null));
  for (const issue of issues) {
    if (issue.state === 'closed') continue;
    if (!hasStateLabel(issue, 'wip') || !hasStateLabel(issue, 'go')) continue;
    if (
      hasStateLabel(issue, 'blocked')
      || hasStateLabel(issue, 'ask')
      || hasStateLabel(issue, 'requirement')
      || hasStateLabel(issue, 'hold')
      || hasStateLabel(issue, 'deferred')
      || inbox?.hasPending(issue.number, slug)
    ) continue;
    if (held.has(issue.number)) continue;
    const free = state.lanes.find((lane) => lane.issue == null);
    if (!free) return;
    assign(free, issue, now);
    const wipLabel = hasLabel(issue, 'ss:wip') ? 'ss:wip' : 'rt:wip';
    free.lastLog = `resumed #${issue.number} from ${wipLabel}`;
    held.add(issue.number);
  }
}

export async function claimFree(
  forge: LaneForge,
  state: ProjectState,
  issues: IssueCard[],
  now: string,
  log: (line: string) => void,
  inbox?: SupervisorInbox,
  slug?: string,
  home?: string,
): Promise<void> {
  const held = new Set(state.lanes.map((lane) => lane.issue).filter((issue): issue is number => issue != null));
  for (const issue of issues) {
    if (issue.state === 'closed') continue;
    if (!hasStateLabel(issue, 'go')) continue;
    if (
      hasStateLabel(issue, 'blocked')
      || hasStateLabel(issue, 'ask')
      || hasStateLabel(issue, 'requirement')
      || hasStateLabel(issue, 'hold')
      || hasStateLabel(issue, 'deferred')
      || inbox?.hasPending(issue.number, slug)
    ) continue;
    if (held.has(issue.number)) continue;
    if (hasStateLabel(issue, 'wip')) continue;
    const slot = state.lanes.findIndex((lane) => lane.issue == null);
    if (slot === -1) return;
    const free = state.lanes[slot];
    try {
      await forge.addLabels(issue.number, ['ss:wip']);
    } catch (err) {
      log(`lane ${free.id} failed to claim #${issue.number}: ${oneLine(err instanceof Error ? err.message : String(err))}`);
      continue;
    }
    issue.labels = [...(Array.isArray(issue.labels) ? issue.labels : []), 'ss:wip'];
    assign(free, issue, now);
    held.add(issue.number);
    log(`lane ${free.id} claimed #${issue.number}`);
    if (home && slug) {
      try {
        await appendSchedLogEvent(home, slug, {
          kind: 'spawn',
          at: now,
          worker: issue.number,
          slot,
        });
      } catch {
        // Best-effort telemetry: never block claiming or fail a lane cycle.
      }
    }
  }
}
