import { appendFile, mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import {
  createHarness,
  runWithPolicy,
  type FallbackCandidate,
  type FallbackSwitch,
  type HarnessOutcome,
  type HarnessRequest,
} from '../harness.ts';
import { stripHtmlComments } from '../intake.ts';
import type { LaneRoleName, ProjectConfig } from '../project-config.ts';
import { oneLine } from '../redact.ts';
import { appendProjectLog, projectDir, type LaneState } from '../registry.ts';
import { resolveProfileRole, selectLaneProfile } from '../routing.ts';
import { BudgetCircuitBreakerError, checkBudgetLimits, recordDailyBudgetUsage } from '../safety.ts';
import { CAPTURE_STDIO, closeChildStdin, type ProcessSpawn } from '../types.ts';
import type { IssueCard, LaneForge, LaneGit, LaneRuntime, PullCard } from './types.ts';

export function prSignOff(env: NodeJS.ProcessEnv = process.env): string {
  return (env.RT_PR_SIGN_OFF ?? '').trim();
}

export function laneBranch(issue: number): string {
  return `ss/${issue}`;
}

export function legacyLaneBranch(issue: number): string {
  return `rt/${issue}`;
}

export function pullRequestBody(issue: number, env: NodeJS.ProcessEnv = process.env): string {
  const signOff = prSignOff(env);
  return signOff ? `Closes #${issue}\n\n${signOff}\n` : `Closes #${issue}\n`;
}

export function blockedNote(reason: string): string {
  return `<!-- ss:note -->\n${oneLine(reason, 1200)}\n`;
}

export function displayStage(lane: LaneState): string {
  if (lane.stage === 'fix') {
    const round = Number.isFinite(lane.fixRound) ? Math.max(1, Math.floor(lane.fixRound)) : 1;
    return `fix ${round}`;
  }
  return lane.stage;
}

export function isTestPath(path: string): boolean {
  return /(^|\/)test\/.+\.(mjs|cjs|js|ts)$/.test(path) || /\.(test|spec)\.(mjs|cjs|js|ts|tsx)$/.test(path);
}

function isValidPathToken(path: string): boolean {
  return path.length > 0 && !path.split('/').some((seg) => seg.length === 0 || /^\.+$/.test(seg));
}

export function listedPaths(body: string): string[] {
  const text = stripHtmlComments(body);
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
  if (pr.mergeable != null) {
    if (pr.mergeable === false) return false;
    if (typeof pr.mergeable === 'string' && pr.mergeable.trim().toUpperCase() === 'CONFLICTING') return false;
  }
  if (pr.mergeStateStatus != null) {
    const status = pr.mergeStateStatus.trim().toUpperCase();
    if (status === 'DIRTY' || status === 'DRAFT' || status === 'UNSTABLE') return false;
  }
  return true;
}

export function hasLabel(issue: IssueCard, name: string): boolean {
  return Array.isArray(issue?.labels) && issue.labels.includes(name);
}

export function hasStateLabel(issue: IssueCard, tag: string): boolean {
  return hasLabel(issue, `ss:${tag}`) || hasLabel(issue, `rt:${tag}`);
}

export async function findLanePull(forge: LaneForge, issue: number): Promise<PullCard | null> {
  return (await forge.findPull(laneBranch(issue))) ?? (await forge.findPull(legacyLaneBranch(issue)));
}

export async function activeLaneBranch(forge: LaneForge, issue: number): Promise<string> {
  const pr = await findLanePull(forge, issue);
  const branch = pr?.branch?.trim();
  return branch || laneBranch(issue);
}

export function byAge(a: IssueCard, b: IssueCard): number {
  if (a.createdAt && b.createdAt) {
    const ta = Date.parse(a.createdAt);
    const tb = Date.parse(b.createdAt);
    if (Number.isFinite(ta) && Number.isFinite(tb)) {
      if (ta !== tb) return ta - tb;
      return a.number - b.number;
    }
    if (a.createdAt !== b.createdAt) return a.createdAt < b.createdAt ? -1 : 1;
  }
  return a.number - b.number;
}

export function promptFor(role: string, issue: IssueCard, extra: string): string {
  const paths = listedPaths(issue.body);
  const files = paths.length ? `Target files:\n${paths.map((p) => `- ${p}`).join('\n')}\n` : '';
  return [
    `Role: ${role}`,
    `Issue #${issue.number}`,
    issue.title,
    stripHtmlComments(issue.body),
    files,
    extra,
  ].filter(Boolean).join('\n\n');
}

export async function resumeContext(
  git: LaneGit,
  lane: LaneState,
  worktree: string,
  timeoutSec: number,
): Promise<string> {
  if (!lane.lastFailure && (!Number.isFinite(lane.failedRounds) || lane.failedRounds <= 0)) return '';
  let status: { dirty: string[]; stat: string };
  try {
    status = git.status ? await git.status(worktree) : { dirty: [], stat: '' };
  } catch {
    return '';
  }
  if (!status.dirty.length && !status.stat) return '';
  const prevStatus = lane.lastFailure?.kind === 'timeout' ? `timeout after ${timeoutSec}s` : 'error';
  const parts = [`Previous attempt status: ${prevStatus}`];
  if (status.dirty.length) parts.push(`Uncommitted files:\n${status.dirty.join('\n')}`);
  if (status.stat) parts.push(`Diff stat:\n${status.stat}`);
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
  const makeHarness = input.makeHarness ?? createHarness;
  return (input.config.fallbackChain ?? []).map((entry) => ({
    adapter: makeHarness({
      role: entry,
      spawn: input.spawn,
      sensitivePaths: input.config.sensitivePaths,
      env: input.env,
    }),
    harness: entry.harness,
    model: entry.model,
    effort: entry.effort,
  }));
}

export async function recordLaneFallbackSwitch(
  rt: LaneRuntime,
  lane: LaneState,
  stage: string,
  role: LaneRoleName,
  sw: FallbackSwitch,
): Promise<void> {
  const note = `lane ${lane.id} ${stage} fallback switch: ${sw.fromHarness}/${sw.fromModel} -> ${sw.toHarness}/${sw.toModel} (${oneLine(sw.reason, 120)})`;
  rt.log(note);
  if (!rt.deps.home || !rt.deps.slug) return;
  const rawNow = rt.nowMs();
  const safeNow = Number.isFinite(rawNow) && Math.abs(rawNow) <= 8.64e15 ? rawNow : Date.now();
  const at = new Date(safeNow).toISOString();
  try {
    await appendProjectLog(rt.deps.home, rt.deps.slug, note);
  } catch {
    // Best-effort journal logging.
  }
  try {
    const dir = join(projectDir(rt.deps.home, rt.deps.slug), 'state');
    await mkdir(dir, { recursive: true });
    const row = {
      at,
      scope: 'lane',
      slug: rt.deps.slug,
      issue: lane.issue,
      lane: lane.id,
      stage,
      role,
      fromHarness: sw.fromHarness,
      fromModel: sw.fromModel,
      toHarness: sw.toHarness,
      toModel: sw.toModel,
      reason: oneLine(sw.reason, 200),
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
  const budget = checkBudgetLimits({
    lane,
    state: rt.state,
    config: rt.config,
    nowMs: rt.nowMs(),
  });
  if (budget.tripped) {
    throw new BudgetCircuitBreakerError(budget.reason, budget.scope, budget.metric, budget.used, budget.limit);
  }
  const profile = selectLaneProfile({
    failedRounds: lane.failedRounds,
    currentProfile: lane.profile,
  });
  lane.profile = profile;
  const roleConfig = resolveProfileRole(rt.config, role, profile);
  const fallbackChain = buildFallbackCandidates({
    config: rt.config,
    spawn: rt.deps.spawn,
    env: rt.deps.env,
    makeHarness: rt.deps.createHarness,
  });
  let model = rt.effectiveModel(role, lane.failedRounds, profile);
  const hasProfileModelOverride = Boolean(roleConfig.model && roleConfig.model !== rt.config.roles[role].model);
  const effectiveRequest: HarnessRequest = {
    ...request,
    model: roleConfig.model || request.model,
    effort: roleConfig.effort ?? request.effort,
  };
  const outcome = await runWithPolicy(rt.harnessFor(role, profile), effectiveRequest, {
    fallbackModel: rt.config.fallbackModel,
    escalationModel: hasProfileModelOverride ? undefined : rt.config.escalationModel,
    failedRounds: lane.failedRounds,
    fallbackChain,
    onSwitch: async (sw) => {
      model = sw.toModel;
      await recordLaneFallbackSwitch(rt, lane, stage, role, sw);
    },
  });
  recordDailyBudgetUsage(rt.state, outcome.tokens, rt.nowMs());
  if (outcome.effectiveModel) model = outcome.effectiveModel;
  return { outcome, model };
}

export async function remember(lane: LaneState, stage: string, outcome: HarnessOutcome): Promise<void> {
  lane.tokens.push({ step: stage, ...outcome.tokens });
  const runId = typeof outcome.result.runId === 'string' ? outcome.result.runId.trim() || null : null;
  if (roleWrites(stage)) lane.writerRunId = runId;
  if (stage === 'review') lane.reviewRunId = runId;
}

export function failureCause(outcome: HarnessOutcome, timeoutSec: number): string {
  const status = outcome.result.status;
  if (status === 'timeout') return `last: timeout after ${timeoutSec}s`;
  const detail = oneLine(outcome.result.evidence.join('; '), 160);
  return detail ? `last: ${status}: ${detail}` : `last: ${status}`;
}

export type Collected = { code: number; stdout: string; stderr: string };

const MAX_TIMEOUT_MS = 2_147_483_647;
const DEFAULT_TIMEOUT_MS = 600_000;

function boundTimeoutMs(timeoutSec: number): number {
  if (timeoutSec === Infinity) return MAX_TIMEOUT_MS;
  if (!Number.isFinite(timeoutSec)) return DEFAULT_TIMEOUT_MS;
  return Math.min(MAX_TIMEOUT_MS, Math.max(1000, Math.round(timeoutSec * 1000)));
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
    const finish = (code: number) => {
      if (settled) return;
      settled = true;
      resolve({ code, stdout, stderr });
    };
    let child: ReturnType<ProcessSpawn>;
    try {
      child = spawn(command, args, { cwd, env, stdio: CAPTURE_STDIO });
      closeChildStdin(child);
    } catch {
      finish(1);
      return;
    }
    const timer = setTimeout(() => {
      try { child.kill('SIGKILL'); } catch { /* gone */ }
      finish(124);
    }, boundTimeoutMs(timeoutSec));
    child.stdout?.on('data', (chunk) => { stdout += chunk.toString(); });
    child.stderr?.on('data', (chunk) => { stderr += chunk.toString(); });
    child.on('error', () => { clearTimeout(timer); finish(1); });
    child.on('close', (code) => { clearTimeout(timer); finish(code ?? 1); });
  });
}

const DEFAULT_WORKTREE_PRUNE_INTERVAL_MS = 15 * 60 * 1000;
const lastWorktreePruneAt = new WeakMap<LaneGit, number>();

export async function cleanupLaneWorktree(rt: LaneRuntime, issue: number, branch?: string): Promise<void> {
  if (!rt.git?.removeWorktree) return;
  try {
    await rt.git.removeWorktree(issue, branch);
  } catch (err) {
    rt.log(`lane worktree cleanup failed for #${issue}: ${oneLine(err instanceof Error ? err.message : String(err))}`);
  }
}

export async function maybePruneStaleWorktrees(
  git: LaneGit,
  lanes: LaneState[],
  nowMs: () => number,
  log: (line: string) => void,
  intervalMs: number = DEFAULT_WORKTREE_PRUNE_INTERVAL_MS,
): Promise<number> {
  if (!git.pruneWorktrees) return 0;
  const rawNow = nowMs();
  const now = Number.isFinite(rawNow) ? rawNow : Date.now();
  const safeInterval = Number.isFinite(intervalMs) && intervalMs >= 0 ? intervalMs : DEFAULT_WORKTREE_PRUNE_INTERVAL_MS;
  const prev = lastWorktreePruneAt.get(git);
  if (prev != null && now >= prev && now - prev < safeInterval) return 0;
  lastWorktreePruneAt.set(git, now);
  const activeIssues = new Set(
    lanes.map((lane) => lane.issue).filter((issue): issue is number => issue != null),
  );
  try {
    const removed = await git.pruneWorktrees(activeIssues);
    if (removed > 0) log(`pruned ${removed} stale worktree${removed === 1 ? '' : 's'}`);
    return removed;
  } catch (err) {
    log(`stale worktree prune failed: ${oneLine(err instanceof Error ? err.message : String(err))}`);
    return 0;
  }
}
