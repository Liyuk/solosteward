import { assertLanePush } from '../git-github.ts';
import type { HarnessOutcome } from '../harness.ts';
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
import { activeLaneBranch, cleanupLaneWorktree, failureCause, findLanePull, isTestPath, laneBranch, listedPaths, promptFor, pullRequestBody, remember, runLaneHarness } from './helpers.ts';
import { blockOrRecover, needIssue, worktreeFor } from './reconcile.ts';
import type { LaneRuntime, Step } from './types.ts';

function safeIsoTimestamp(ms: number): string {
  if (Number.isFinite(ms)) {
    const date = new Date(ms);
    if (Number.isFinite(date.getTime())) {
      return date.toISOString();
    }
  }
  return new Date().toISOString();
}

function normalizeNonNegativeInt(value: number | undefined): number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? Math.floor(value) : 0;
}

export async function openPr(rt: LaneRuntime, lane: LaneState): Promise<Step> {
  const issue = await needIssue(rt, lane);
  if (!issue) return 'stop';
  let pr = await findLanePull(rt.forge, issue.number);
  const branch = pr?.branch || laneBranch(issue.number);
  const base = await rt.forge.defaultBranch();
  assertLanePush(branch, base);
  const worktree = await rt.git.ensureWorktree(issue.number, branch);
  const diff = await rt.git.diff(worktree, `origin/${base}`);
  if (diffHasSecret(diff)) {
    if (rt.deps.home && rt.deps.slug) {
      try {
        await appendVetoEvent(rt.deps.home, rt.deps.slug, {
          at: safeIsoTimestamp(rt.nowMs()),
          kind: 'secret-leak',
          ref: lane.pr ? `pr:${lane.pr}` : `issue:${issue.number}`,
          reason: 'secret scan refused the diff',
        });
      } catch {
        // Best-effort telemetry: never block or fail a lane cycle.
      }
    }
    const { sig, repeated } = rt.recordCheckFailure(lane, 'pr', 'secret-scan', 'secret scan refused the diff');
    const fixRound = normalizeNonNegativeInt(lane.fixRound);
    lane.fixRound = fixRound;
    if (fixRound >= rt.config.maxFixRounds) {
      await rt.blockLane(lane, 'secret scan refused the diff', 'decision');
      return 'stop';
    }
    if (repeated) {
      return blockOrRecover(rt, lane, rt.sameFailureReason(fixRound, sig));
    }
    lane.fixRound = fixRound + 1;
    lane.failedRounds = lane.fixRound - 1;
    lane.stage = 'fix';
    lane.lastLog = 'secret scan refused the diff';
    return 'continue';
  }
  await rt.git.pushLane(branch, worktree);
  lane.head = await rt.git.head(worktree);
  pr = await findLanePull(rt.forge, issue.number);
  if (!pr) {
    const opened = await rt.forge.openPull({ branch, title: issue.title, body: pullRequestBody(issue.number) });
    pr = await findLanePull(rt.forge, issue.number);
    lane.pr = opened.number;
  } else {
    lane.pr = pr.number;
  }
  if (!lane.head && pr?.headSha) lane.head = pr.headSha;
  lane.stage = 'ci-wait';
  lane.lastLog = `opened pull request for #${issue.number}`;
  return 'continue';
}

export async function ciWait(rt: LaneRuntime, lane: LaneState): Promise<Step> {
  if (!lane.head) {
    lane.stage = 'pr';
    return 'continue';
  }
  const checks = await rt.forge.checks(lane.head);
  const phase = checksPhase(checks, rt.config.requiredChecks);
  if (phase === 'pending') {
    const unassignedCancelled = checks.filter((check) =>
      rt.config.requiredChecks.some((req) => matchesRequiredCheck(check.name, req))
      && isUnassignedCancelled(check),
    );
    if (unassignedCancelled.length) {
      if (lane.ciRerunHead !== lane.head) {
        lane.ciReruns = 0;
        lane.ciRerunHead = lane.head;
      }
      const names = unassignedCancelled.map((check) => check.name).join(', ');
      const used = normalizeNonNegativeInt(lane.ciReruns);
      if (used < MAX_CI_RERUNS && rt.forge.rerunWorkflowRun) {
        const rerunIds = [...new Set(
          unassignedCancelled
            .map((check) => {
              const workflowRunId = typeof check.workflowRunId === 'string' ? check.workflowRunId.trim() : '';
              if (workflowRunId) return workflowRunId;
              return typeof check.runId === 'string' ? check.runId.trim() : '';
            })
            .filter((id) => id.length > 0),
        )];
        let reran = 0;
        for (const id of rerunIds) {
          try {
            await rt.forge.rerunWorkflowRun(id);
            reran += 1;
          } catch { /* stay in ci-wait */ }
        }
        if (reran > 0) {
          lane.ciReruns = used + 1;
          lane.stage = 'ci-wait';
          lane.lastLog = oneLine(`reran unassigned cancelled CI (${lane.ciReruns}/${MAX_CI_RERUNS}): ${names}`);
          return 'pause';
        }
        lane.ciReruns = used;
        lane.stage = 'ci-wait';
        lane.lastLog = oneLine(
          rerunIds.length === 0
            ? `waiting for unassigned cancelled CI (no rerun IDs, ${used}/${MAX_CI_RERUNS}): ${names}`
            : `waiting for unassigned cancelled CI (rerun failed, ${used}/${MAX_CI_RERUNS}): ${names}`,
        );
        return 'pause';
      }
      lane.stage = 'ci-wait';
      lane.lastLog = oneLine(`waiting for unassigned cancelled CI (rerun cap ${used}/${MAX_CI_RERUNS}): ${names}`);
      return 'pause';
    }
    lane.stage = 'ci-wait';
    lane.lastLog = 'waiting for CI';
    return 'pause';
  }
  if (phase === 'red') {
    const failure = await describeFailedChecks(checks, rt.config.requiredChecks, rt.forge);
    const { sig, repeated } = rt.recordCheckFailure(lane, 'ci-wait', 'ci-red', failure.summary);
    const fixRound = normalizeNonNegativeInt(lane.fixRound);
    lane.fixRound = fixRound;
    if (fixRound >= rt.config.maxFixRounds) {
      return blockOrRecover(rt, lane, `CI stayed red after ${rt.config.maxFixRounds} fixer rounds (${failure.brief})`);
    }
    if (repeated) {
      return blockOrRecover(rt, lane, rt.sameFailureReason(fixRound, sig));
    }
    lane.fixRound = fixRound + 1;
    lane.failedRounds = lane.fixRound - 1;
    lane.stage = 'fix';
    lane.lastLog = oneLine(`CI red (${failure.brief}), fixer round ${lane.fixRound}`);
    return 'continue';
  }
  if (lane.reviewedHead === lane.head) {
    lane.stage = 'merge';
    delete lane.lastFailure;
  } else {
    lane.stage = 'review';
  }
  lane.lastLog = 'CI green';
  return 'continue';
}

export async function review(rt: LaneRuntime, lane: LaneState): Promise<Step> {
  const issue = await needIssue(rt, lane);
  if (!issue || lane.pr == null) return 'stop';
  const rawDiff = redactDiff(await rt.forge.diff(lane.pr), rt.config.sensitivePaths);
  const diff = boundReviewDiff(rawDiff);
  const worktree = await worktreeFor(rt, lane);
  const timeoutSec = rt.config.reviewTimeoutSec ?? rt.config.checkTimeoutSec;

  const localCheckLine = lane.lastLocalCheck
    ? `${oneLine(lane.lastLocalCheck.command, 200)} (exit ${lane.lastLocalCheck.exit})`
    : `${oneLine(rt.config.checkCommand || 'none', 200)} (not recorded)`;
  const checks = lane.head ? await rt.forge.checks(lane.head) : [];
  const checkParts: string[] = [];
  const activeRequired = Array.isArray(rt.config.requiredChecks)
    ? rt.config.requiredChecks
        .filter((req): req is string => typeof req === 'string')
        .map((req) => req.trim())
        .filter((req) => req.length > 0)
    : [];
  if (activeRequired.length) {
    for (const req of activeRequired) {
      const hits = checks.filter((c) => matchesRequiredCheck(c.name, req));
      if (!hits.length) checkParts.push(`${req}: missing`);
      else for (const hit of hits) checkParts.push(`${hit.name}: ${hit.conclusion ?? hit.status}`);
    }
  } else if (checks.length) {
    for (const c of checks) checkParts.push(`${c.name}: ${c.conclusion ?? c.status}`);
  } else {
    checkParts.push('none');
  }
  const issueListed = listedPaths(issue.body);
  let unlistedLine = '';
  if (issueListed.length > 0) {
    const base = await rt.forge.defaultBranch();
    const changed = await rt.git.changedFiles(worktree, `origin/${base}`);
    const unlisted = changed.filter((file) => !isTestPath(file) && !issueListed.includes(file));
    unlistedLine = `Unlisted non-test files: ${unlisted.length ? unlisted.join(', ') : 'none'}`;
  }
  const diffStat = summarizeDiffStat(rawDiff);
  const factLines = [
    'Facts:',
    `- Local check: ${localCheckLine}`,
    `- Required checks: ${checkParts.join(', ')}`,
    ...(unlistedLine ? [`- ${unlistedLine}`] : []),
    `- Diff stat:\n${diffStat}`,
  ];
  let facts = factLines.join('\n');
  if (facts.length > 1500) {
    facts = `${facts.slice(0, 1497)}...`;
  }
  const reviewInstruction = [
    'Reply with verdict `pass` or `reject`.',
    'For every acceptance bullet in the issue, give one evidence line naming the file or test that satisfies it.',
    'Reject if any acceptance bullet has no evidence.',
  ].join(' ');
  const reviewPrompt = promptFor('reviewer', issue, `${facts}\n\n${reviewInstruction}\n\n${diff}`);

  const runReviewer = async (): Promise<{ outcome: HarnessOutcome; mutated: boolean }> => {
    const headBefore = await rt.safeHead(worktree, lane.head);
    const statusBefore = await snapshotWorktreeStatus(rt.git, worktree);
    const started = rt.nowMs();
    const { outcome, model } = await runLaneHarness(rt, lane, 'review', 'reviewer', {
      role: 'reviewer',
      prompt: reviewPrompt,
      worktree,
      write: false,
      model: rt.config.roles.reviewer.model,
      effort: rt.config.roles.reviewer.effort,
      timeoutSec,
    });
    const rawDurationMs = rt.nowMs() - started;
    const durationMs = Number.isFinite(rawDurationMs) ? Math.max(0, rawDurationMs) : 0;
    const headAfter = await rt.safeHead(worktree, headBefore);
    const statusAfter = await snapshotWorktreeStatus(rt.git, worktree);
    const mutation = detectWorktreeMutation(
      { head: headBefore, status: statusBefore },
      { head: headAfter, status: statusAfter },
    );
    await remember(lane, 'review', outcome);
    await rt.recordReceipt(lane, {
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
    if (mutation.mutated) {
      if (rt.git.restoreClean) {
        try {
          await rt.git.restoreClean(worktree, headBefore);
        } catch (err) {
          rt.log(`lane ${lane.id} reviewer mutation cleanup failed: ${oneLine(err instanceof Error ? err.message : String(err))}`);
        }
      }
      const reason = oneLine(`reviewer read-only violation: ${mutation.summary}`);
      rt.log(`lane ${lane.id} ${reason}`);
      if (rt.deps.home && rt.deps.slug) {
        try {
          await appendProjectLog(rt.deps.home, rt.deps.slug, `lane ${lane.id} issue #${issue.number}: ${reason}`);
        } catch {
          // Best-effort journal logging.
        }
        try {
          await appendVetoEvent(rt.deps.home, rt.deps.slug, {
            at: safeIsoTimestamp(rt.nowMs()),
            kind: 'scope-violation',
            ref: lane.pr ? `pr:${lane.pr}` : `issue:${issue.number}`,
            reason,
          });
        } catch {
          // Best-effort telemetry: never block or fail a lane cycle.
        }
      }
      rt.recordFailure(lane, 'review', 'reviewer-mutation', reason);
      await rt.blockLane(lane, reason, 'decision');
      return { outcome, mutated: true };
    }
    return { outcome, mutated: false };
  };
  const hasEvidence = (outcome: HarnessOutcome): boolean =>
    outcome.result.evidence.some((line) => line.trim().length > 0);
  const isEmptyReject = (outcome: HarnessOutcome): boolean =>
    outcome.result.status === 'ok' && outcome.result.verdict === 'reject' && !hasEvidence(outcome);
  const isEmptyPass = (outcome: HarnessOutcome): boolean =>
    outcome.result.status === 'ok' && outcome.result.verdict === 'pass' && !hasEvidence(outcome);
  const isSelfReview = (outcome: HarnessOutcome): boolean =>
    Boolean(lane.writerRunId && outcome.result.runId === lane.writerRunId);
  let run = await runReviewer();
  if (run.mutated) return 'stop';
  let outcome = run.outcome;
  if (isEmptyReject(outcome) || isEmptyPass(outcome) || isSelfReview(outcome)) {
    run = await runReviewer();
    if (run.mutated) return 'stop';
    outcome = run.outcome;
  }
  if (outcome.result.status !== 'ok' || outcome.result.verdict === 'block') {
    const reason = outcome.result.verdict === 'block'
      ? 'reviewer blocked'
      : `reviewer failed (${failureCause(outcome, timeoutSec)})`;
    rt.recordFailure(
      lane,
      'review',
      outcome.result.status !== 'ok' ? outcome.result.status : 'block',
      outcome.result.evidence.join('\n') || reason,
    );
    await rt.blockLane(lane, reason, 'decision');
    return 'stop';
  }
  if (isSelfReview(outcome)) {
    const reason = `self-review collision: reviewer runId matched writer runId (${lane.writerRunId})`;
    rt.recordFailure(lane, 'review', 'self-review', reason);
    await rt.blockLane(lane, reason, 'decision');
    return 'stop';
  }
  if (isEmptyReject(outcome)) {
    rt.recordFailure(lane, 'review', 'empty-reject', 'reviewer rejected without evidence');
    await rt.blockLane(lane, 'reviewer rejected without evidence', 'decision');
    return 'stop';
  }
  if (isEmptyPass(outcome)) {
    rt.recordFailure(lane, 'review', 'empty-pass', 'reviewer passed without evidence');
    await rt.blockLane(lane, 'reviewer passed without evidence', 'decision');
    return 'stop';
  }
  if (outcome.result.verdict !== 'pass') {
    if (rt.deps.home && rt.deps.slug && Number.isInteger(lane.pr) && lane.pr > 0) {
      const firstEvidence = outcome.result.evidence.find((line) => line.trim().length > 0);
      const reason = (firstEvidence && oneLine(firstEvidence)) || 'review-reject';
      try {
        await appendOutcomeEvent(rt.deps.home, rt.deps.slug, {
          at: safeIsoTimestamp(rt.nowMs()),
          pr: lane.pr,
          kind: 'rework',
          issue: lane.issue,
          reason,
        });
      } catch {
        // Best-effort telemetry: never block or fail a lane cycle.
      }
    }
    rt.recordFailure(lane, 'review', 'review-reject', outcome.result.evidence.join('\n') || 'review rejected');
    const fixRound = normalizeNonNegativeInt(lane.fixRound);
    lane.fixRound = fixRound;
    if (fixRound >= rt.config.maxFixRounds) {
      await rt.blockLane(lane, `review rejected after ${rt.config.maxFixRounds} fixer rounds`, 'decision');
      return 'stop';
    }
    lane.fixRound = fixRound + 1;
    lane.failedRounds = lane.fixRound - 1;
    lane.stage = 'fix';
    lane.lastLog = 'review rejected';
    return 'continue';
  }
  lane.reviewedHead = lane.head;
  lane.stage = 'merge';
  delete lane.lastFailure;
  lane.lastLog = 'review passed';
  return 'continue';
}

export async function merge(rt: LaneRuntime, lane: LaneState): Promise<Step> {
  if (lane.issue == null || lane.pr == null) return 'stop';
  const branch = await activeLaneBranch(rt.forge, lane.issue);
  const base = await rt.forge.defaultBranch();
  assertLanePush(branch, base);
  const worktree = await rt.git.ensureWorktree(lane.issue, branch);
  const before = await rt.git.head(worktree);
  const updated = await rt.git.updateFromDefault(worktree);
  if (updated.status === 'conflict') {
    rt.recordFailure(lane, 'merge', 'conflict', 'merge from the default branch conflicted');
    const fixRound = normalizeNonNegativeInt(lane.fixRound);
    lane.fixRound = fixRound;
    if (fixRound >= rt.config.maxFixRounds) {
      await rt.blockLane(lane, 'update from the default branch conflicted');
      return 'stop';
    }
    lane.fixRound = fixRound + 1;
    lane.failedRounds = lane.fixRound - 1;
    lane.stage = 'fix';
    lane.lastLog = 'conflict with default branch';
    return 'continue';
  }
  if (updated.head !== before) {
    await rt.git.pushLane(branch, worktree);
    lane.head = updated.head;
    lane.reviewedHead = null;
    lane.stage = 'ci-wait';
    lane.lastLog = 'updated from default branch';
    return 'continue';
  }
  const issue = lane.issue;
  await rt.forge.merge(lane.pr);
  lane.lastLog = `merged #${issue}`;
  if (rt.config.pinAfterMerge) {
    try {
      const rawHead = await rt.forge.defaultHead();
      const sha = typeof rawHead === 'string' ? rawHead.trim() : '';
      if (sha) {
        rt.state.pendingPin = sha;
        rt.state.pendingPinIssue = issue;
      } else {
        rt.log(`lane ${lane.id} defaultHead() returned empty SHA after merge #${issue}`);
      }
    } catch (err) {
      rt.log(`lane ${lane.id} defaultHead() failed after merge #${issue}: ${oneLine(err instanceof Error ? err.message : String(err))}`);
    }
  }
  await cleanupLaneWorktree(rt, issue, branch);
  await release(rt.forge, lane);
  return 'stop';
}
