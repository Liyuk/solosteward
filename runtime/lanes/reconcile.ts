import type { LaneState } from '../registry.ts';
import { selectLaneProfile } from '../routing.ts';
import { checksPhase, describeFailedChecks } from './checks.ts';
import { release } from './claim.ts';
import { activeLaneBranch, cleanupLaneWorktree, findLanePull, isPullMergeable, laneBranch } from './helpers.ts';
import type { IssueCard, LaneRuntime, Step } from './types.ts';

function isValidIssue(issue: unknown): issue is number {
  return typeof issue === 'number' && Number.isInteger(issue) && issue > 0;
}

function normalizeNonNegativeInt(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return 0;
  return Math.floor(value);
}

function normalizeBranch(branch: unknown, issue: number): string {
  const trimmed = typeof branch === 'string' ? branch.trim() : '';
  return trimmed || laneBranch(issue);
}

function trimHeadSha(headSha: unknown): string {
  return typeof headSha === 'string' ? headSha.trim() : '';
}

export async function reconcile(rt: LaneRuntime, lane: LaneState): Promise<void> {
  if (!isValidIssue(lane.issue)) return;
  const issue = (await rt.forge.listIssues()).find((row) => row.number === lane.issue);
  if (!issue || issue.state === 'closed') {
    const closedIssue = lane.issue;
    const branch = await activeLaneBranch(rt.forge, closedIssue).catch(() => laneBranch(closedIssue));
    await cleanupLaneWorktree(rt, closedIssue, branch);
    await release(rt.forge, lane);
    return;
  }
  const fixRound = normalizeNonNegativeInt(lane.fixRound);
  const failedRounds = normalizeNonNegativeInt(lane.failedRounds);
  lane.fixRound = fixRound;
  lane.failedRounds = failedRounds;
  lane.profile = selectLaneProfile({
    labels: issue.labels,
    failedRounds: lane.failedRounds,
    currentProfile: lane.profile,
  });
  const pr = await findLanePull(rt.forge, lane.issue);
  const branch = normalizeBranch(pr?.branch, lane.issue);
  if (pr?.merged) {
    await cleanupLaneWorktree(rt, lane.issue, branch);
    await release(rt.forge, lane);
    return;
  }
  if (pr) {
    lane.pr = pr.number;
    const headSha = trimHeadSha(pr.headSha);
    if (!headSha) {
      lane.stage = 'ci-wait';
      return;
    }
    if ((lane.stage === 'local-check' || lane.stage === 'pr') && lane.head && lane.head !== headSha) {
      return;
    }
    lane.head = headSha;
    const checks = await rt.forge.checks(headSha);
    const phase = checksPhase(checks, rt.config.requiredChecks);
    if (phase === 'pending') { lane.stage = 'ci-wait'; return; }
    if (phase === 'red') {
      const failure = await describeFailedChecks(checks, rt.config.requiredChecks, rt.forge);
      if (lane.stage === 'fix' && fixRound > 0) {
        rt.recordFailure(lane, 'ci-wait', 'ci-red', failure.summary);
        return;
      }
      const { sig, repeated } = rt.recordCheckFailure(lane, 'ci-wait', 'ci-red', failure.summary);
      if (fixRound >= rt.config.maxFixRounds) {
        await rt.blockLane(lane, `CI stayed red after ${rt.config.maxFixRounds} fixer rounds (${failure.brief})`);
        return;
      }
      if (repeated) {
        await blockOrRecover(rt, lane, rt.sameFailureReason(fixRound, sig));
        return;
      }
      lane.fixRound = fixRound + 1;
      lane.failedRounds = lane.fixRound - 1;
      lane.profile = selectLaneProfile({
        labels: issue.labels,
        failedRounds: lane.failedRounds,
        currentProfile: lane.profile,
      });
      lane.stage = 'fix';
      return;
    }
    if (lane.reviewedHead === headSha) {
      lane.stage = 'merge';
      delete lane.lastFailure;
    } else {
      lane.stage = 'review';
    }
    return;
  }
  const base = await rt.forge.defaultBranch();
  const worktree = await rt.git.ensureWorktree(lane.issue, branch);
  const ahead = await rt.git.ahead(worktree, `origin/${base}`);
  if (ahead && (lane.stage === 'implement' || lane.stage === 'idle')) lane.stage = 'local-check';
  else if (lane.stage === 'idle') lane.stage = 'implement';
}

export async function tryRecoverGreenPull(rt: LaneRuntime, lane: LaneState): Promise<Step | null> {
  if (!isValidIssue(lane.issue)) return null;
  const pr = await findLanePull(rt.forge, lane.issue);
  if (!pr) return null;
  if (pr.merged) {
    await cleanupLaneWorktree(rt, lane.issue, normalizeBranch(pr.branch, lane.issue));
    await release(rt.forge, lane);
    return 'stop';
  }
  const headSha = trimHeadSha(pr.headSha);
  if (!headSha) return null;
  const phase = checksPhase(await rt.forge.checks(headSha), rt.config.requiredChecks);
  if (phase !== 'green' || !isPullMergeable(pr)) return null;
  lane.pr = pr.number;
  lane.head = headSha;
  if (lane.reviewedHead === headSha) {
    lane.stage = 'merge';
    delete lane.lastFailure;
  } else {
    lane.stage = 'review';
  }
  lane.lastLog = `recovered green PR #${pr.number}`;
  return 'continue';
}

export async function blockOrRecover(rt: LaneRuntime, lane: LaneState, reason: string): Promise<Step> {
  const recovered = await tryRecoverGreenPull(rt, lane);
  if (recovered) return recovered;
  await rt.blockLane(lane, reason);
  return 'stop';
}

export async function worktreeFor(rt: LaneRuntime, lane: LaneState): Promise<string> {
  if (!isValidIssue(lane.issue)) {
    throw new Error(`Invalid lane issue: ${String(lane.issue)}`);
  }
  const branch = await activeLaneBranch(rt.forge, lane.issue);
  return rt.git.ensureWorktree(lane.issue, branch);
}

export async function needIssue(rt: LaneRuntime, lane: LaneState): Promise<IssueCard | null> {
  if (!isValidIssue(lane.issue)) return null;
  const issue = (await rt.forge.listIssues()).find((row) => row.number === lane.issue);
  if (!issue || issue.state === 'closed') {
    const closedIssue = lane.issue;
    const branch = await activeLaneBranch(rt.forge, closedIssue).catch(() => laneBranch(closedIssue));
    await cleanupLaneWorktree(rt, closedIssue, branch);
    await release(rt.forge, lane);
    return null;
  }
  return issue;
}
