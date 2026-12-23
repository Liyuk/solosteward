import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { clipRedacted, failureSignature, oneLine, redactDiff } from '../redact.ts';
import type { LaneState } from '../registry.ts';
import { resolveProfileRole, selectLaneProfile } from '../routing.ts';
import { failureCause, isTestPath, promptFor, remember, resumeContext, runLaneHarness, runSpawn } from './helpers.ts';
import { blockOrRecover, needIssue, worktreeFor } from './reconcile.ts';
import type { LaneRuntime, Step } from './types.ts';

function elapsedMs(nowMs: () => number, started: number): number {
  const delta = nowMs() - started;
  return Number.isFinite(delta) && delta > 0 ? delta : 0;
}

function normalizeCounter(value: number): number {
  return Number.isFinite(value) && value > 0 ? Math.floor(value) : 0;
}

export async function implement(rt: LaneRuntime, lane: LaneState): Promise<Step> {
  const issue = await needIssue(rt, lane);
  if (!issue) return 'stop';
  const worktree = await worktreeFor(rt, lane);
  const timeoutSec = rt.config.implementTimeoutSec ?? rt.config.checkTimeoutSec;
  const resume = await resumeContext(rt.git, lane, worktree, timeoutSec);
  const extra = [
    'Implement the issue in this worktree. Commit on the current branch. Do not push.',
    resume,
  ].filter(Boolean).join('\n\n');
  const headBefore = await rt.safeHead(worktree, lane.head);
  lane.failedRounds = normalizeCounter(lane.failedRounds);
  const started = rt.nowMs();
  const profile = selectLaneProfile({
    labels: issue.labels,
    failedRounds: lane.failedRounds,
    currentProfile: lane.profile,
  });
  lane.profile = profile;
  const roleConfig = resolveProfileRole(rt.config, 'implementer', profile);
  const { outcome, model } = await runLaneHarness(rt, lane, 'implement', 'implementer', {
    role: 'implementer',
    prompt: promptFor('implementer', issue, extra),
    worktree,
    write: true,
    model: roleConfig.model,
    effort: roleConfig.effort,
    timeoutSec,
  });
  const durationMs = elapsedMs(rt.nowMs, started);
  await remember(lane, 'implement', outcome);
  if (outcome.result.status !== 'ok') {
    const headAfter = await rt.safeHead(worktree, headBefore);
    const detail = outcome.result.evidence.join('\n') || `implementer ${outcome.result.status}`;
    rt.recordFailure(lane, 'implement', outcome.result.status, detail);
    await rt.recordReceipt(lane, {
      stage: 'implement',
      role: 'implementer',
      model,
      status: outcome.result.status,
      durationMs,
      tokens: outcome.tokens,
      headBefore,
      headAfter,
      checkExit: null,
      excerpt: detail,
    });
    lane.failedRounds += 1;
    lane.lastLog = oneLine(`implementer ${outcome.result.status}`);
    if (lane.failedRounds >= rt.config.maxFixRounds) {
      return blockOrRecover(rt, lane, `implementer failed after the retry budget (${failureCause(outcome, timeoutSec)})`);
    }
    return 'pause';
  }
  const base = await rt.forge.defaultBranch();
  lane.head = await rt.git.commitAll(worktree, oneLine(`ss: ${issue.title}`, 72));
  await rt.recordReceipt(lane, {
    stage: 'implement',
    role: 'implementer',
    model,
    status: outcome.result.status,
    durationMs,
    tokens: outcome.tokens,
    headBefore,
    headAfter: lane.head,
    checkExit: null,
    excerpt: outcome.result.evidence.join('\n'),
  });
  lane.lastLog = `implemented #${issue.number}`;
  lane.stage = (await rt.git.ahead(worktree, `origin/${base}`)) ? 'local-check' : 'implement';
  if (lane.stage === 'implement') {
    rt.recordFailure(lane, 'implement', 'no-commit', 'implementer produced no commit');
    return blockOrRecover(rt, lane, 'implementer produced no commit');
  }
  return 'continue';
}

export async function failCheck(rt: LaneRuntime, lane: LaneState, output: string): Promise<Step> {
  lane.fixRound = normalizeCounter(lane.fixRound);
  lane.failedRounds = normalizeCounter(lane.failedRounds);
  const { sig, repeated } = rt.recordCheckFailure(lane, 'local-check', 'local-check', output);
  if (lane.fixRound >= rt.config.maxFixRounds) {
    return blockOrRecover(rt, lane, `local check stayed red (${oneLine(output, 160)})`);
  }
  if (repeated) {
    return blockOrRecover(rt, lane, rt.sameFailureReason(lane.fixRound, sig));
  }
  lane.fixRound += 1;
  lane.failedRounds = lane.fixRound - 1;
  lane.profile = selectLaneProfile({
    failedRounds: lane.failedRounds,
    currentProfile: lane.profile,
  });
  lane.stage = 'fix';
  lane.lastLog = 'local check failed';
  return 'continue';
}

export async function localCheck(rt: LaneRuntime, lane: LaneState): Promise<Step> {
  const worktree = await worktreeFor(rt, lane);
  const base = await rt.forge.defaultBranch();
  const files = await rt.git.changedFiles(worktree, `origin/${base}`);
  const tests = files.filter((file) => isTestPath(file) && existsSync(join(worktree, file)));
  const timeout = rt.config.checkTimeoutSec;
  const headBefore = await rt.safeHead(worktree, lane.head);
  const started = rt.nowMs();
  const checkCommand = rt.config.checkCommand?.trim() ?? '';
  const commands: string[] = [];
  if (tests.length) commands.push(`node --test ${tests.join(' ')}`);
  if (checkCommand) commands.push(checkCommand);
  const checkSummaryCommand = commands.length ? commands.join(' && ') : 'none';
  let lastExit = 0;
  if (tests.length) {
    const run = await runSpawn(rt.deps.spawn, rt.deps.execPath ?? process.execPath, ['--test', ...tests], worktree, timeout, rt.deps.env);
    lastExit = run.code;
    if (run.code !== 0) {
      const msg = `local tests failed\n${run.stdout}\n${run.stderr}`;
      lane.lastLocalCheck = { command: checkSummaryCommand, exit: run.code, head: headBefore };
      await rt.recordReceipt(lane, {
        stage: 'local-check',
        role: 'local-check',
        model: null,
        status: run.code === 124 ? 'timeout' : 'error',
        durationMs: elapsedMs(rt.nowMs, started),
        tokens: null,
        headBefore,
        headAfter: headBefore,
        checkExit: run.code,
        excerpt: msg,
        signature: failureSignature(redactDiff(msg, rt.config.sensitivePaths)),
      });
      return failCheck(rt, lane, msg);
    }
  }
  if (checkCommand) {
    const run = await runSpawn(rt.deps.spawn, 'sh', ['-c', checkCommand], worktree, timeout, rt.deps.env);
    lastExit = run.code;
    if (run.code !== 0) {
      const msg = `check command failed\n${run.stdout}\n${run.stderr}`;
      lane.lastLocalCheck = { command: checkSummaryCommand, exit: run.code, head: headBefore };
      await rt.recordReceipt(lane, {
        stage: 'local-check',
        role: 'local-check',
        model: null,
        status: run.code === 124 ? 'timeout' : 'error',
        durationMs: elapsedMs(rt.nowMs, started),
        tokens: null,
        headBefore,
        headAfter: headBefore,
        checkExit: run.code,
        excerpt: msg,
        signature: failureSignature(redactDiff(msg, rt.config.sensitivePaths)),
      });
      return failCheck(rt, lane, msg);
    }
  }
  lane.lastLocalCheck = { command: checkSummaryCommand, exit: lastExit, head: headBefore };
  await rt.recordReceipt(lane, {
    stage: 'local-check',
    role: 'local-check',
    model: null,
    status: 'ok',
    durationMs: elapsedMs(rt.nowMs, started),
    tokens: null,
    headBefore,
    headAfter: headBefore,
    checkExit: lastExit,
    excerpt: '',
  });
  lane.lastLog = 'local check passed';
  lane.stage = 'pr';
  return 'continue';
}

export async function fix(rt: LaneRuntime, lane: LaneState): Promise<Step> {
  const issue = await needIssue(rt, lane);
  if (!issue) return 'stop';
  const worktree = await worktreeFor(rt, lane);
  const rawExcerpt = rt.excerpts.get(lane.id) ?? lane.lastFailure?.excerpt ?? '';
  const excerpt = clipRedacted(redactDiff(rawExcerpt, rt.config.sensitivePaths), 2000);
  const timeoutSec = rt.config.fixTimeoutSec ?? rt.config.checkTimeoutSec;
  const resume = await resumeContext(rt.git, lane, worktree, timeoutSec);
  const extra = [
    `Fix the failure below. Commit on the current branch. Do not push.\n\n${excerpt}`,
    resume,
  ].filter(Boolean).join('\n\n');
  const headBefore = await rt.safeHead(worktree, lane.head);
  lane.failedRounds = normalizeCounter(lane.failedRounds);
  lane.fixRound = normalizeCounter(lane.fixRound);
  const started = rt.nowMs();
  const profile = selectLaneProfile({
    labels: issue.labels,
    failedRounds: lane.failedRounds,
    currentProfile: lane.profile,
  });
  lane.profile = profile;
  const roleConfig = resolveProfileRole(rt.config, 'fixer', profile);
  const { outcome, model } = await runLaneHarness(rt, lane, 'fix', 'fixer', {
    role: 'fixer',
    prompt: promptFor('fixer', issue, extra),
    worktree,
    write: true,
    model: roleConfig.model,
    effort: roleConfig.effort,
    timeoutSec,
  });
  const durationMs = elapsedMs(rt.nowMs, started);
  await remember(lane, 'fix', outcome);
  if (outcome.result.status !== 'ok') {
    const headAfter = await rt.safeHead(worktree, headBefore);
    const detail = outcome.result.evidence.join('\n') || `fixer ${outcome.result.status}`;
    rt.recordFailure(lane, 'fix', outcome.result.status, detail);
    await rt.recordReceipt(lane, {
      stage: 'fix',
      role: 'fixer',
      model,
      status: outcome.result.status,
      durationMs,
      tokens: outcome.tokens,
      headBefore,
      headAfter,
      checkExit: null,
      excerpt: detail,
    });
    return blockOrRecover(rt, lane, `fixer failed (${failureCause(outcome, timeoutSec)})`);
  }
  lane.head = await rt.git.commitAll(worktree, `ss: fix #${issue.number} round ${lane.fixRound}`.slice(0, 72));
  await rt.recordReceipt(lane, {
    stage: 'fix',
    role: 'fixer',
    model,
    status: outcome.result.status,
    durationMs,
    tokens: outcome.tokens,
    headBefore,
    headAfter: lane.head,
    checkExit: null,
    excerpt: outcome.result.evidence.join('\n'),
  });
  lane.reviewedHead = null;
  lane.stage = 'local-check';
  lane.lastLog = `fixer round ${lane.fixRound} committed`;
  return 'continue';
}
