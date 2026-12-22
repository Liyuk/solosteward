import type { LaneState } from '../registry.ts';
import { selectLaneProfile } from '../routing.ts';
import { checksPhase, describeFailedChecks } from './checks.ts';
import { release } from './claim.ts';
import { activeLaneBranch, cleanupLaneWorktree, findLanePull, isPullMergeable, laneBranch } from './helpers.ts';
import type { IssueCard, LaneRuntime, Step } from './types.ts';

export async function reconcile(rt: LaneRuntime, lane: LaneState): Promise<void> {
  if (lane.issue == null) return;
  const issue = (await rt.forge.listIssues()).find((row) => row.number === lane.issue);
  if (!issue || issue.state === 'closed') {
    const closedIssue = lane.issue;
    const branch = await activeLaneBranch(rt.forge, closedIssue).catch(() => laneBranch(closedIssue));
    await cleanupLaneWorktree(rt, closedIssue, branch);
    await release(rt.forge, lane);
    return;
  }
  lane.profile = selectLaneProfile({
    labels: issue.labels,
    failedRounds: lane.failedRounds,
    currentProfile: lane.profile,
  });
  const pr = await findLanePull(rt.forge, lane.issue);
  const branch = pr?.branch || laneBranch(lane.issue);
  if (pr?.merged) {
    await cleanupLaneWorktree(rt, lane.issue, branch);
    await release(rt.forge, lane);
    return;
  }
  if (pr) {
    lane.pr = pr.number;
    if ((lane.stage === 'local-check' || lane.stage === 'pr') && lane.head && lane.head !== pr.headSha) {
      return;
    }
    lane.head = pr.headSha;
    const checks = await rt.forge.checks(pr.headSha);
    const phase = checksPhase(checks, rt.config.requiredChecks);
    if (phase === 'pending') { lane.stage = 'ci-wait'; return; }
    if (phase === 'red') {
      const failure = await describeFailedChecks(checks, rt.config.requiredChecks, rt.forge);
      if (lane.stage === 'fix' && lane.fixRound > 0) {
        rt.recordFailure(lane, 'ci-wait', 'ci-red', failure.summary);
        return;
      }
      const { sig, repeated } = rt.recordCheckFailure(lane, 'ci-wait', 'ci-red', failure.summary);
      if (lane.fixRound >= rt.config.maxFixRounds) {
        await rt.blockLane(lane, `CI stayed red after ${rt.config.maxFixRounds} fixer rounds (${failure.brief})`);
        return;
      }
      if (repeated) {
        await blockOrRecover(rt, lane, rt.sameFailureReason(lane.fixRound, sig));
        return;
      }
      lane.fixRound += 1;
      lane.failedRounds = lane.fixRound - 1;
      lane.profile = selectLaneProfile({
        labels: issue.labels,
        failedRounds: lane.failedRounds,
        currentProfile: lane.profile,
      });
      lane.stage = 'fix';
      return;
    }
    if (lane.reviewedHead === pr.headSha) {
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
  if (lane.issue == null) return null;
  const pr = await findLanePull(rt.forge, lane.issue);
  if (!pr) return null;
  if (pr.merged) {
    await cleanupLaneWorktree(rt, lane.issue, pr.branch || laneBranch(lane.issue));
    await release(rt.forge, lane);
    return 'stop';
  }
  if (!pr.headSha) return null;
  const phase = checksPhase(await rt.forge.checks(pr.headSha), rt.config.requiredChecks);
  if (phase !== 'green' || !isPullMergeable(pr)) return null;
  lane.pr = pr.number;
  lane.head = pr.headSha;
  if (lane.reviewedHead === pr.headSha) {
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
  const branch = await activeLaneBranch(rt.forge, lane.issue as number);
  return rt.git.ensureWorktree(lane.issue as number, branch);
}

export async function needIssue(rt: LaneRuntime, lane: LaneState): Promise<IssueCard | null> {
  if (lane.issue == null) return null;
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
