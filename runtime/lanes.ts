/** One lane takes an issue from claim through squash merge. GitHub is the resume authority. */
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { stripHtmlComments } from './intake.ts';
import { createHarness, quotaDecision, runWithPolicy, type HarnessAdapter, type HarnessOutcome } from './harness.ts';
import type { ProjectConfig } from './project-config.ts';
import { appendOutcomeEvent, appendRunReceipt, appendSchedLogEvent, appendVetoEvent, projectDir, resolveSupervisorForSlug, writePendingPin, type LaneState, type ProjectState, type RunReceipt } from './registry.ts';
import { recordIntervention } from './lib/interventions.mjs';
import { clipRedacted, diffHasSecret, failureSignature, failureSignatureLine, oneLine, redactDiff } from './redact.ts';
import { assertLanePush } from './git-github.ts';
import { settleAsks } from './ask.ts';
import { splitOpenRequirements } from './split.ts';
import { applyInboxResolutions, openSupervisorInbox, type SupervisorInbox } from './supervisor-inbox.ts';
import { CAPTURE_STDIO, closeChildStdin, type ProcessSpawn } from './types.ts';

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
  if (lane.stage === 'fix') return `fix ${Math.max(1, lane.fixRound)}`;
  return lane.stage;
}

export function isTestPath(path: string): boolean {
  return /(^|\/)test\/.+\.(mjs|cjs|js|ts)$/.test(path) || /\.(test|spec)\.(mjs|cjs|js|ts|tsx)$/.test(path);
}

export function listedPaths(body: string): string[] {
  const text = stripHtmlComments(body);
  const found = new Set<string>();
  const filesLine = text.match(/^Files:\s*(.+)$/im);
  if (filesLine) {
    for (const part of filesLine[1].split(/[\s,]+/)) {
      const cleaned = part.replace(/^[`'"[]|[`'"\]]$/g, '');
      if (cleaned.includes('/') || /\.[A-Za-z0-9]+$/.test(cleaned)) found.add(cleaned);
    }
  }
  for (const match of text.matchAll(/(?:^|[\s`'])((?:[\w.-]+\/)+[\w.-]+\.[\w.-]+)/g)) found.add(match[1]);
  return [...found];
}

export type IssueCard = {
  number: number;
  title: string;
  body: string;
  labels: string[];
  state: 'open' | 'closed';
  createdAt?: string;
};

export type PullCard = {
  number: number;
  branch: string;
  headSha: string;
  merged: boolean;
  body: string;
  mergeable?: string | boolean;
  mergeStateStatus?: string;
};

export type CheckCard = {
  name: string;
  status: 'queued' | 'in_progress' | 'completed';
  conclusion: 'success' | 'failure' | 'cancelled' | 'skipped' | 'timed_out' | null;
  runId?: string;
  jobId?: string;
  workflowRunId?: string;
  runnerName?: string | null;
  stepsCount?: number;
};

export type LaneForge = {
  listIssues(): Promise<IssueCard[]>;
  addLabels(issue: number, labels: string[]): Promise<void>;
  removeLabels(issue: number, labels: string[]): Promise<void>;
  comment(issue: number, body: string): Promise<void>;
  listComments(issue: number): Promise<Array<{ body: string; createdAt: string }>>;
  closeIssue(issue: number): Promise<void>;
  findPull(branch: string): Promise<PullCard | null>;
  openPull(input: { branch: string; title: string; body: string }): Promise<{ number: number }>;
  checks(sha: string): Promise<CheckCard[]>;
  failedLog(runId: string): Promise<string>;
  rerunWorkflowRun?(runId: string): Promise<void>;
  merge(pr: number): Promise<void>;
  defaultBranch(): Promise<string>;
  defaultHead(): Promise<string>;
  createIssue(input: { title: string; body: string; labels: string[] }): Promise<{ number: number }>;
  diff(pr: number): Promise<string>;
};

export type LaneGit = {
  ensureWorktree(issue: number, branch: string): Promise<string>;
  head(worktree: string): Promise<string>;
  ahead(worktree: string, baseRef: string): Promise<boolean>;
  changedFiles(worktree: string, baseRef: string): Promise<string[]>;
  commitAll(worktree: string, message: string): Promise<string>;
  diff(worktree: string, baseRef: string): Promise<string>;
  pushLane(branch: string, worktree: string): Promise<void>;
  updateFromDefault(worktree: string): Promise<{ status: 'clean' | 'conflict'; head: string }>;
  status(worktree: string): Promise<{ dirty: string[]; stat: string }>;
};

export class LaneCrashed extends Error {
  constructor() { super('lane process died'); }
}

type Step = 'continue' | 'pause' | 'stop';

export type LaneCycleDeps = {
  config: ProjectConfig;
  forge: LaneForge;
  git: LaneGit;
  spawn: ProcessSpawn;
  state: ProjectState;
  save: () => Promise<void>;
  now?: () => number;
  log?: (line: string) => void;
  home?: string;
  slug?: string;
  inbox?: SupervisorInbox;
  crashAfter?: (lane: LaneState, finishedStage: string) => boolean;
  installPin?: (sha: string) => Promise<void>;
  beforeClaim?: () => Promise<void>;
  env?: NodeJS.ProcessEnv;
  execPath?: string;
  createHarness?: typeof createHarness;
};

export function isPullMergeable(pr: PullCard): boolean {
  if (pr.mergeable != null && (pr.mergeable === false || pr.mergeable === 'CONFLICTING')) return false;
  if (pr.mergeStateStatus != null) {
    const status = pr.mergeStateStatus.toUpperCase();
    if (status === 'DIRTY' || status === 'DRAFT' || status === 'UNSTABLE') return false;
  }
  return true;
}

function hasLabel(issue: IssueCard, name: string): boolean {
  return issue.labels.includes(name);
}

export function hasStateLabel(issue: IssueCard, tag: string): boolean {
  return hasLabel(issue, `ss:${tag}`) || hasLabel(issue, `rt:${tag}`);
}

export async function findLanePull(forge: LaneForge, issue: number): Promise<PullCard | null> {
  return (await forge.findPull(laneBranch(issue))) ?? (await forge.findPull(legacyLaneBranch(issue)));
}

async function activeLaneBranch(forge: LaneForge, issue: number): Promise<string> {
  const pr = await findLanePull(forge, issue);
  return pr?.branch || laneBranch(issue);
}

function byAge(a: IssueCard, b: IssueCard): number {
  if (a.createdAt && b.createdAt && a.createdAt !== b.createdAt) return a.createdAt < b.createdAt ? -1 : 1;
  return a.number - b.number;
}

export const MAX_CI_RERUNS = 3;

/** Exact name, or GitHub Actions matrix suffix (`check` ↔ `check (ubuntu-latest)`). */
export function matchesRequiredCheck(checkName: string, required: string): boolean {
  return checkName === required || checkName.startsWith(`${required} (`);
}

/** True when GitHub cancelled or failed a job before a hosted runner picked it up (empty runner name / 0 steps). */
export function isUnassignedCancelled(check: CheckCard): boolean {
  if (check.status !== 'completed') return false;
  if (check.conclusion !== 'cancelled' && check.conclusion !== 'failure') return false;
  if (check.runnerName && check.runnerName.length > 0) return false;
  if (check.stepsCount != null && check.stepsCount > 0) return false;
  return check.runnerName === '' || check.runnerName === null || check.stepsCount === 0;
}

export function checksPhase(checks: CheckCard[], required: readonly string[]): 'pending' | 'red' | 'green' {
  if (!required.length) return 'green';
  let pending = false;
  for (const name of required) {
    const hits = checks.filter((check) => matchesRequiredCheck(check.name, name));
    if (!hits.length) {
      pending = true;
      continue;
    }
    if (hits.some((check) => check.status === 'completed' && check.conclusion !== 'success' && !isUnassignedCancelled(check))) {
      return 'red';
    }
    if (hits.some((check) => check.status !== 'completed' || isUnassignedCancelled(check))) {
      pending = true;
    }
  }
  return pending ? 'pending' : 'green';
}

async function describeFailedChecks(
  checks: CheckCard[],
  required: readonly string[],
  forge: LaneForge,
): Promise<{ summary: string; brief: string }> {
  const failing = checks.filter((check) =>
    required.some((req) => matchesRequiredCheck(check.name, req))
    && check.status === 'completed'
    && check.conclusion !== 'success'
    && !isUnassignedCancelled(check),
  );
  if (!failing.length) return { summary: 'required CI failed', brief: 'required CI failed' };
  const entries: string[] = [];
  let firstExcerpt = '';
  for (const check of failing) {
    let excerpt = '';
    if (check.runId) {
      try {
        excerpt = clipRedacted(await forge.failedLog(check.runId));
      } catch {
        excerpt = '';
      }
    }
    if (excerpt && !firstExcerpt) firstExcerpt = excerpt;
    const label = `${check.name} (${check.conclusion ?? 'failed'})`;
    entries.push(excerpt ? `Check ${label}:\n${excerpt}` : `Check ${label}`);
  }
  const names = failing.map((check) => check.name).join(', ');
  const brief = firstExcerpt ? `${names}: ${oneLine(firstExcerpt, 160)}` : names;
  return { summary: entries.join('\n\n'), brief };
}

function assign(lane: LaneState, issue: IssueCard, now: string): void {
  lane.issue = issue.number;
  lane.title = issue.title;
  lane.stage = 'implement';
  lane.fixRound = 0;
  lane.failedRounds = 0;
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

async function release(forge: LaneForge, lane: LaneState): Promise<void> {
  if (lane.issue != null) {
    try { await forge.removeLabels(lane.issue, ['ss:wip']); } catch { /* already gone */ }
    try { await forge.removeLabels(lane.issue, ['rt:wip']); } catch { /* legacy cleanup */ }
  }
  lane.issue = null;
  lane.title = '';
  lane.stage = 'idle';
  lane.pr = null;
  lane.head = null;
  lane.alive = false;
  lane.ciReruns = 0;
  lane.ciRerunHead = null;
  delete lane.lastFailure;
  delete lane.failureSigs;
  delete lane.lastLocalCheck;
}

async function block(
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
  lane.lastLog = oneLine(reason);
  lane.stage = 'blocked';
  if (issue != null) {
    await forge.addLabels(issue, ['ss:blocked']);
    try { await forge.removeLabels(issue, ['ss:wip', 'ss:go']); } catch { /* already gone */ }
    for (const legacy of ['rt:wip', 'rt:go']) {
      try { await forge.removeLabels(issue, [legacy]); } catch { /* legacy cleanup */ }
    }
    await forge.comment(issue, blockedNote(reason));
    inbox?.enqueue({
      kind: 'block',
      issue,
      slug,
      laneId,
      title,
      reason: oneLine(reason),
      createdAt: now != null ? new Date(now).toISOString() : undefined,
    });
    if (stateDir) {
      recordIntervention({
        stateDir,
        category,
        ref: `#${issue}`,
        reason,
        source: 'self',
        kind: 'pause',
        internalized: 'no',
        at: now != null ? new Date(now).toISOString() : undefined,
      });
    }
  }
  lane.issue = null;
  lane.title = '';
  lane.stage = 'idle';
  lane.alive = false;
  lane.pr = null;
  delete lane.lastFailure;
  delete lane.failureSigs;
  delete lane.lastLocalCheck;
}

function promptFor(role: string, issue: IssueCard, extra: string): string {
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

async function resumeContext(
  git: LaneGit,
  lane: LaneState,
  worktree: string,
  timeoutSec: number,
): Promise<string> {
  if (!lane.lastFailure && lane.failedRounds <= 0) return '';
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

export const MAX_REVIEW_DIFF_BYTES = 100 * 1024;

function isDeletedFileBlock(block: string): boolean {
  return /^deleted file mode /m.test(block) || /^\+\+\+ \/dev\/null$/m.test(block);
}

function summarizeDeletedFileBlock(block: string): string {
  const lines = block.split('\n');
  const header = lines[0] ?? '';
  const deletedLines = lines.filter((line) => line.startsWith('-') && !line.startsWith('--- ')).length;
  return `${header}\n[deleted file hunk collapsed (${deletedLines} deleted lines); inspect in worktree via \`git diff\`]\n`;
}

export function summarizeDiffStat(diff: string): string {
  if (!diff.trim()) return '0 files changed';
  const blocks = diff.split(/(?=^diff --git )/m).filter((b) => b.startsWith('diff --git '));
  if (!blocks.length) return '0 files changed';
  const stats: Array<{ file: string; adds: number; dels: number; binary: boolean }> = [];
  let totalAdds = 0;
  let totalDels = 0;
  for (const block of blocks) {
    const lines = block.split('\n');
    const headerMatch = lines[0]?.match(/^diff --git a\/(.+?) b\/(.+)$/);
    const file = headerMatch ? headerMatch[2] : 'unknown';
    let adds = 0;
    let dels = 0;
    let binary = false;
    for (let i = 1; i < lines.length; i += 1) {
      const line = lines[i];
      if (line.startsWith('Binary files ') || line === 'GIT binary patch') {
        binary = true;
        continue;
      }
      if (line.startsWith('+') && !line.startsWith('+++ ')) adds += 1;
      else if (line.startsWith('-') && !line.startsWith('--- ')) dels += 1;
    }
    totalAdds += adds;
    totalDels += dels;
    stats.push({ file, adds, dels, binary });
  }
  const maxFiles = 10;
  const shown = stats.slice(0, maxFiles).map((s) =>
    s.binary ? ` ${s.file} | Bin` : ` ${s.file} | ${s.adds + s.dels} (+${s.adds}/-${s.dels})`,
  );
  if (stats.length > maxFiles) shown.push(` ... (${stats.length - maxFiles} more files)`);
  const summary = ` ${stats.length} file${stats.length === 1 ? '' : 's'} changed, ${totalAdds} insertions(+), ${totalDels} deletions(-)`;
  return [...shown, summary].join('\n');
}

/**
 * Bound a PR diff for inline inclusion in the reviewer prompt so the spawned
 * harness CLI stays well below ARG_MAX. Collapses deleted-file hunks first and
 * truncates any remaining excess with a clear note pointing to `git diff`.
 */
export function boundReviewDiff(diff: string, maxBytes = MAX_REVIEW_DIFF_BYTES): string {
  const originalBytes = Buffer.byteLength(diff, 'utf8');
  if (originalBytes <= maxBytes) return diff;

  const blocks = diff.split(/(?=^diff --git )/m);
  let collapsed = false;
  const processed = blocks.map((block) => {
    if (block && isDeletedFileBlock(block)) {
      collapsed = true;
      return summarizeDeletedFileBlock(block);
    }
    return block;
  }).join('');

  if (Buffer.byteLength(processed, 'utf8') <= maxBytes) {
    if (!collapsed) return processed;
    const note = `\n[note: deleted-file hunks were collapsed to keep the prompt bounded; inspect the full diff in the worktree via \`git diff\`]\n`;
    if (Buffer.byteLength(processed + note, 'utf8') <= maxBytes) {
      return processed + note;
    }
    return processed;
  }

  const note = `\n\n[diff truncated: ${originalBytes} bytes exceeded ${maxBytes} byte inline limit. Inspect the full diff in the worktree via \`git diff\`.]\n`;
  const noteBytes = Buffer.byteLength(note, 'utf8');
  const budget = Math.max(0, maxBytes - noteBytes);
  if (budget === 0) {
    return note.slice(0, maxBytes);
  }

  let lo = 0;
  let hi = Math.min(processed.length, budget);
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (Buffer.byteLength(processed.slice(0, mid), 'utf8') <= budget) {
      lo = mid;
    } else {
      hi = mid - 1;
    }
  }
  let head = processed.slice(0, lo);
  const lastNewline = head.lastIndexOf('\n');
  if (lastNewline > 0) {
    head = head.slice(0, lastNewline);
  }
  return head + note;
}

async function remember(lane: LaneState, stage: string, outcome: HarnessOutcome): Promise<void> {
  lane.tokens.push({ step: stage, ...outcome.tokens });
  if (roleWrites(stage)) lane.writerRunId = outcome.result.runId;
  if (stage === 'review') lane.reviewRunId = outcome.result.runId;
}

function roleWrites(stage: string): boolean {
  return stage === 'implement' || stage === 'fix';
}

function failureCause(outcome: HarnessOutcome, timeoutSec: number): string {
  const status = outcome.result.status;
  if (status === 'timeout') return `last: timeout after ${timeoutSec}s`;
  const detail = oneLine(outcome.result.evidence.join('; '), 160);
  return detail ? `last: ${status}: ${detail}` : `last: ${status}`;
}

type Collected = { code: number; stdout: string; stderr: string };

function runSpawn(spawn: ProcessSpawn, command: string, args: string[], cwd: string, timeoutSec: number, env?: NodeJS.ProcessEnv): Promise<Collected> {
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
    } catch (err) {
      finish(1);
      return;
    }
    const timer = setTimeout(() => {
      try { child.kill('SIGKILL'); } catch { /* gone */ }
      finish(124);
    }, Math.max(1, timeoutSec) * 1000);
    child.stdout?.on('data', (chunk) => { stdout += chunk.toString(); });
    child.stderr?.on('data', (chunk) => { stderr += chunk.toString(); });
    child.on('error', () => { clearTimeout(timer); finish(1); });
    child.on('close', (code) => { clearTimeout(timer); finish(code ?? 1); });
  });
}

async function resolveCycleInbox(deps: Pick<LaneCycleDeps, 'inbox' | 'home' | 'slug' | 'now'>): Promise<SupervisorInbox | undefined> {
  if (deps.inbox) return deps.inbox;
  if (!deps.home) return undefined;
  const supervisor = deps.slug ? await resolveSupervisorForSlug(deps.home, deps.slug) : undefined;
  return openSupervisorInbox(deps.home, { now: deps.now, supervisor });
}

export async function runLaneCycle(deps: LaneCycleDeps): Promise<{ restart: boolean }> {
  const nowMs = () => deps.now?.() ?? Date.now();
  const log = (line: string) => deps.log?.(oneLine(line));
  const { config, forge, git, state } = deps;
  const inbox = await resolveCycleInbox(deps);
  const interventionStateDir = deps.home && deps.slug ? join(projectDir(deps.home, deps.slug), 'state') : undefined;
  const blockLane = (lane: LaneState, reason: string, category: 'liveness' | 'decision' = 'liveness') => (
    block(forge, lane, reason, inbox, deps.slug, nowMs(), interventionStateDir, category)
  );
  let saving: Promise<void> = Promise.resolve();
  const save = () => {
    saving = saving.then(() => deps.save());
    return saving;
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
  const effectiveModel = (role: keyof ProjectConfig['roles'], failedRounds: number): string => (
    failedRounds >= 2 && config.escalationModel ? config.escalationModel : config.roles[role].model
  );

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

  const pause = await applyQuota(deps, nowMs, log);
  const issues = await forge.listIssues();
  const open = issues.filter((issue) => issue.state === 'open').sort(byAge);
  await adoptOrphans(forge, state, open, new Date(nowMs()).toISOString(), inbox, deps.slug);
  if (!pause && config.checkCommand) await claimFree(forge, state, open, new Date(nowMs()).toISOString(), log, inbox, deps.slug, deps.home);
  else if (pause) log(state.pauseReason ?? 'quota pause');
  else if (!config.checkCommand) log('skipping claims: check command is empty');
  await save();

  const makeHarness = deps.createHarness ?? createHarness;
  const harnesses = new Map<string, HarnessAdapter>();
  const harnessFor = (role: keyof ProjectConfig['roles']) => {
    const cached = harnesses.get(role);
    if (cached) return cached;
    const created = makeHarness({
      role: config.roles[role],
      spawn: deps.spawn,
      sensitivePaths: config.sensitivePaths,
      env: deps.env,
    });
    harnesses.set(role, created);
    return created;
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

  if (config.pinAfterMerge && state.pendingPin && state.lanes.every((lane) => !lane.alive) && deps.installPin) {
    const sha = state.pendingPin;
    const issue = state.pendingPinIssue;
    if (deps.home && deps.slug && issue != null) {
      await writePendingPin(deps.home, { sha, slug: deps.slug, issue });
    }
    await deps.installPin(sha);
    state.pendingPin = null;
    await save();
    log(`installed pin ${sha}`);
    return { restart: true };
  }
  return { restart: false };

  async function advance(lane: LaneState): Promise<void> {
    lane.alive = true;
    await save();
    await reconcile(lane);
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
    lane.alive = false;
    await save();
  }

  async function reconcile(lane: LaneState): Promise<void> {
    if (lane.issue == null) return;
    const issue = (await forge.listIssues()).find((row) => row.number === lane.issue);
    if (!issue || issue.state === 'closed') {
      await release(forge, lane);
      return;
    }
    const pr = await findLanePull(forge, lane.issue);
    const branch = pr?.branch || laneBranch(lane.issue);
    if (pr?.merged) {
      await release(forge, lane);
      return;
    }
    if (pr) {
      lane.pr = pr.number;
      lane.head = pr.headSha;
      const checks = await forge.checks(pr.headSha);
      const phase = checksPhase(checks, config.requiredChecks);
      if (phase === 'pending') { lane.stage = 'ci-wait'; return; }
      if (phase === 'red') {
        const failure = await describeFailedChecks(checks, config.requiredChecks, forge);
        if (lane.stage === 'fix' && lane.fixRound > 0) {
          recordFailure(lane, 'ci-wait', 'ci-red', failure.summary);
          return;
        }
        const { sig, repeated } = recordCheckFailure(lane, 'ci-wait', 'ci-red', failure.summary);
        if (lane.fixRound >= config.maxFixRounds) {
          await blockLane(lane, `CI stayed red after ${config.maxFixRounds} fixer rounds (${failure.brief})`);
          return;
        }
        if (repeated) {
          await blockOrRecover(lane, sameFailureReason(lane.fixRound, sig));
          return;
        }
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
    const base = await forge.defaultBranch();
    const worktree = await git.ensureWorktree(lane.issue, branch);
    const ahead = await git.ahead(worktree, `origin/${base}`);
    if (ahead && (lane.stage === 'implement' || lane.stage === 'idle')) lane.stage = 'local-check';
    else if (lane.stage === 'idle') lane.stage = 'implement';
  }

  async function step(lane: LaneState): Promise<Step> {
    if (lane.stage === 'implement') return implement(lane);
    if (lane.stage === 'local-check') return localCheck(lane);
    if (lane.stage === 'pr') return openPr(lane);
    if (lane.stage === 'review') return review(lane);
    if (lane.stage === 'merge') return merge(lane);
    if (lane.stage === 'fix' && lane.fixRound > 0) return fix(lane);
    return ciWait(lane);
  }

  async function tryRecoverGreenPull(lane: LaneState): Promise<Step | null> {
    if (lane.issue == null) return null;
    const pr = await findLanePull(forge, lane.issue);
    if (!pr) return null;
    if (pr.merged) {
      await release(forge, lane);
      return 'stop';
    }
    if (!pr.headSha) return null;
    lane.pr = pr.number;
    lane.head = pr.headSha;
    const phase = checksPhase(await forge.checks(pr.headSha), config.requiredChecks);
    if (phase !== 'green' || !isPullMergeable(pr)) return null;
    if (lane.reviewedHead === pr.headSha) {
      lane.stage = 'merge';
      delete lane.lastFailure;
    } else {
      lane.stage = 'review';
    }
    lane.lastLog = `recovered green PR #${pr.number}`;
    return 'continue';
  }

  async function blockOrRecover(lane: LaneState, reason: string): Promise<Step> {
    const recovered = await tryRecoverGreenPull(lane);
    if (recovered) return recovered;
    await blockLane(lane, reason);
    return 'stop';
  }

  async function worktreeFor(lane: LaneState): Promise<string> {
    const branch = await activeLaneBranch(forge, lane.issue as number);
    return git.ensureWorktree(lane.issue as number, branch);
  }

  async function implement(lane: LaneState): Promise<Step> {
    const issue = await needIssue(lane);
    if (!issue) return 'stop';
    const worktree = await worktreeFor(lane);
    const timeoutSec = config.implementTimeoutSec ?? config.checkTimeoutSec;
    const resume = await resumeContext(git, lane, worktree, timeoutSec);
    const extra = [
      'Implement the issue in this worktree. Commit on the current branch. Do not push.',
      resume,
    ].filter(Boolean).join('\n\n');
    const headBefore = await safeHead(worktree, lane.head);
    const started = nowMs();
    const outcome = await runWithPolicy(harnessFor('implementer'), {
      role: 'implementer',
      prompt: promptFor('implementer', issue, extra),
      worktree,
      write: true,
      model: config.roles.implementer.model,
      effort: config.roles.implementer.effort,
      timeoutSec,
    }, { fallbackModel: config.fallbackModel, escalationModel: config.escalationModel, failedRounds: lane.failedRounds });
    const durationMs = Math.max(0, nowMs() - started);
    const model = effectiveModel('implementer', lane.failedRounds);
    await remember(lane, 'implement', outcome);
    if (outcome.result.status !== 'ok') {
      const headAfter = await safeHead(worktree, headBefore);
      const detail = outcome.result.evidence.join('\n') || `implementer ${outcome.result.status}`;
      recordFailure(lane, 'implement', outcome.result.status, detail);
      await recordReceipt(lane, {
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
      if (lane.failedRounds >= config.maxFixRounds) {
        return blockOrRecover(lane, `implementer failed after the retry budget (${failureCause(outcome, timeoutSec)})`);
      }
      return 'pause';
    }
    const base = await forge.defaultBranch();
    lane.head = await git.commitAll(worktree, `ss: ${issue.title}`.slice(0, 72));
    await recordReceipt(lane, {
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
    lane.stage = (await git.ahead(worktree, `origin/${base}`)) ? 'local-check' : 'implement';
    if (lane.stage === 'implement') {
      recordFailure(lane, 'implement', 'no-commit', 'implementer produced no commit');
      return blockOrRecover(lane, 'implementer produced no commit');
    }
    return 'continue';
  }

  async function localCheck(lane: LaneState): Promise<Step> {
    const worktree = await worktreeFor(lane);
    const base = await forge.defaultBranch();
    const files = await git.changedFiles(worktree, `origin/${base}`);
    const tests = files.filter((file) => isTestPath(file) && existsSync(join(worktree, file)));
    const timeout = config.checkTimeoutSec;
    const headBefore = await safeHead(worktree, lane.head);
    const started = nowMs();
    const commands: string[] = [];
    if (tests.length) commands.push(`node --test ${tests.join(' ')}`);
    if (config.checkCommand) commands.push(config.checkCommand);
    const checkSummaryCommand = commands.length ? commands.join(' && ') : 'none';
    let lastExit = 0;
    if (tests.length) {
      const run = await runSpawn(deps.spawn, deps.execPath ?? process.execPath, ['--test', ...tests], worktree, timeout, deps.env);
      lastExit = run.code;
      if (run.code !== 0) {
        const msg = `local tests failed\n${run.stdout}\n${run.stderr}`;
        lane.lastLocalCheck = { command: checkSummaryCommand, exit: run.code, head: headBefore };
        await recordReceipt(lane, {
          stage: 'local-check',
          role: 'local-check',
          model: null,
          status: run.code === 124 ? 'timeout' : 'error',
          durationMs: Math.max(0, nowMs() - started),
          tokens: null,
          headBefore,
          headAfter: headBefore,
          checkExit: run.code,
          excerpt: msg,
          signature: failureSignature(redactDiff(msg, config.sensitivePaths)),
        });
        return failCheck(lane, msg);
      }
    }
    if (config.checkCommand) {
      const run = await runSpawn(deps.spawn, 'sh', ['-c', config.checkCommand], worktree, timeout, deps.env);
      lastExit = run.code;
      if (run.code !== 0) {
        const msg = `check command failed\n${run.stdout}\n${run.stderr}`;
        lane.lastLocalCheck = { command: checkSummaryCommand, exit: run.code, head: headBefore };
        await recordReceipt(lane, {
          stage: 'local-check',
          role: 'local-check',
          model: null,
          status: run.code === 124 ? 'timeout' : 'error',
          durationMs: Math.max(0, nowMs() - started),
          tokens: null,
          headBefore,
          headAfter: headBefore,
          checkExit: run.code,
          excerpt: msg,
          signature: failureSignature(redactDiff(msg, config.sensitivePaths)),
        });
        return failCheck(lane, msg);
      }
    }
    lane.lastLocalCheck = { command: checkSummaryCommand, exit: lastExit, head: headBefore };
    await recordReceipt(lane, {
      stage: 'local-check',
      role: 'local-check',
      model: null,
      status: 'ok',
      durationMs: Math.max(0, nowMs() - started),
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

  async function failCheck(lane: LaneState, output: string): Promise<Step> {
    const { sig, repeated } = recordCheckFailure(lane, 'local-check', 'local-check', output);
    if (lane.fixRound >= config.maxFixRounds) {
      return blockOrRecover(lane, `local check stayed red (${oneLine(output, 160)})`);
    }
    if (repeated) {
      return blockOrRecover(lane, sameFailureReason(lane.fixRound, sig));
    }
    lane.fixRound += 1;
    lane.failedRounds = lane.fixRound - 1;
    lane.stage = 'fix';
    lane.lastLog = 'local check failed';
    return 'continue';
  }

  async function openPr(lane: LaneState): Promise<Step> {
    const issue = await needIssue(lane);
    if (!issue) return 'stop';
    let pr = await findLanePull(forge, issue.number);
    const branch = pr?.branch || laneBranch(issue.number);
    const base = await forge.defaultBranch();
    assertLanePush(branch, base);
    const worktree = await git.ensureWorktree(issue.number, branch);
    const diff = await git.diff(worktree, `origin/${base}`);
    if (diffHasSecret(diff)) {
      if (deps.home && deps.slug) {
        try {
          await appendVetoEvent(deps.home, deps.slug, {
            at: new Date().toISOString(),
            kind: 'secret-leak',
            ref: lane.pr ? `pr:${lane.pr}` : `issue:${issue.number}`,
            reason: 'secret scan refused the diff',
          });
        } catch {
          // Best-effort telemetry: never block or fail a lane cycle.
        }
      }
      const { sig, repeated } = recordCheckFailure(lane, 'pr', 'secret-scan', 'secret scan refused the diff');
      if (lane.fixRound >= config.maxFixRounds) {
        await blockLane(lane, 'secret scan refused the diff', 'decision');
        return 'stop';
      }
      if (repeated) {
        return blockOrRecover(lane, sameFailureReason(lane.fixRound, sig));
      }
      lane.fixRound += 1;
      lane.failedRounds = lane.fixRound - 1;
      lane.stage = 'fix';
      lane.lastLog = 'secret scan refused the diff';
      return 'continue';
    }
    await git.pushLane(branch, worktree);
    lane.head = await git.head(worktree);
    pr = await findLanePull(forge, issue.number);
    if (!pr) {
      const opened = await forge.openPull({ branch, title: issue.title, body: pullRequestBody(issue.number) });
      pr = await findLanePull(forge, issue.number);
      lane.pr = opened.number;
    } else {
      lane.pr = pr.number;
    }
    if (pr?.headSha) lane.head = pr.headSha;
    lane.stage = 'ci-wait';
    lane.lastLog = `opened pull request for #${issue.number}`;
    return 'continue';
  }

  async function ciWait(lane: LaneState): Promise<Step> {
    if (!lane.head) {
      lane.stage = 'pr';
      return 'continue';
    }
    const checks = await forge.checks(lane.head);
    const phase = checksPhase(checks, config.requiredChecks);
    if (phase === 'pending') {
      const unassignedCancelled = checks.filter((check) =>
        config.requiredChecks.some((req) => matchesRequiredCheck(check.name, req))
        && isUnassignedCancelled(check),
      );
      if (unassignedCancelled.length) {
        if (lane.ciRerunHead !== lane.head) {
          lane.ciReruns = 0;
          lane.ciRerunHead = lane.head;
        }
        const names = unassignedCancelled.map((check) => check.name).join(', ');
        const used = lane.ciReruns ?? 0;
        if (used < MAX_CI_RERUNS && forge.rerunWorkflowRun) {
          const rerunIds = [...new Set(
            unassignedCancelled
              .map((check) => check.workflowRunId ?? check.runId)
              .filter((id): id is string => Boolean(id)),
          )];
          for (const id of rerunIds) {
            try { await forge.rerunWorkflowRun(id); } catch { /* stay in ci-wait */ }
          }
          lane.ciReruns = used + 1;
          lane.stage = 'ci-wait';
          lane.lastLog = oneLine(`reran unassigned cancelled CI (${lane.ciReruns}/${MAX_CI_RERUNS}): ${names}`);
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
      const failure = await describeFailedChecks(checks, config.requiredChecks, forge);
      const { sig, repeated } = recordCheckFailure(lane, 'ci-wait', 'ci-red', failure.summary);
      if (lane.fixRound >= config.maxFixRounds) {
        return blockOrRecover(lane, `CI stayed red after ${config.maxFixRounds} fixer rounds (${failure.brief})`);
      }
      if (repeated) {
        return blockOrRecover(lane, sameFailureReason(lane.fixRound, sig));
      }
      lane.fixRound += 1;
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

  async function fix(lane: LaneState): Promise<Step> {
    const issue = await needIssue(lane);
    if (!issue) return 'stop';
    const worktree = await worktreeFor(lane);
    const rawExcerpt = excerpts.get(lane.id) ?? lane.lastFailure?.excerpt ?? '';
    const excerpt = clipRedacted(redactDiff(rawExcerpt, config.sensitivePaths), 2000);
    const timeoutSec = config.fixTimeoutSec ?? config.checkTimeoutSec;
    const resume = await resumeContext(git, lane, worktree, timeoutSec);
    const extra = [
      `Fix the failure below. Commit on the current branch. Do not push.\n\n${excerpt}`,
      resume,
    ].filter(Boolean).join('\n\n');
    const headBefore = await safeHead(worktree, lane.head);
    const started = nowMs();
    const outcome = await runWithPolicy(harnessFor('fixer'), {
      role: 'fixer',
      prompt: promptFor('fixer', issue, extra),
      worktree,
      write: true,
      model: config.roles.fixer.model,
      effort: config.roles.fixer.effort,
      timeoutSec,
    }, { fallbackModel: config.fallbackModel, escalationModel: config.escalationModel, failedRounds: lane.failedRounds });
    const durationMs = Math.max(0, nowMs() - started);
    const model = effectiveModel('fixer', lane.failedRounds);
    await remember(lane, 'fix', outcome);
    if (outcome.result.status !== 'ok') {
      const headAfter = await safeHead(worktree, headBefore);
      const detail = outcome.result.evidence.join('\n') || `fixer ${outcome.result.status}`;
      recordFailure(lane, 'fix', outcome.result.status, detail);
      await recordReceipt(lane, {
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
      return blockOrRecover(lane, `fixer failed (${failureCause(outcome, timeoutSec)})`);
    }
    lane.head = await git.commitAll(worktree, `ss: fix #${issue.number} round ${lane.fixRound}`.slice(0, 72));
    await recordReceipt(lane, {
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

  async function review(lane: LaneState): Promise<Step> {
    const issue = await needIssue(lane);
    if (!issue || lane.pr == null) return 'stop';
    const rawDiff = redactDiff(await forge.diff(lane.pr), config.sensitivePaths);
    const diff = boundReviewDiff(rawDiff);
    const worktree = await worktreeFor(lane);
    const timeoutSec = config.reviewTimeoutSec ?? config.checkTimeoutSec;

    const localCheckLine = lane.lastLocalCheck
      ? `${oneLine(lane.lastLocalCheck.command, 200)} (exit ${lane.lastLocalCheck.exit})`
      : `${oneLine(config.checkCommand || 'none', 200)} (not recorded)`;
    const checks = lane.head ? await forge.checks(lane.head) : [];
    const checkParts: string[] = [];
    if (config.requiredChecks.length) {
      for (const req of config.requiredChecks) {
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
      const base = await forge.defaultBranch();
      const changed = await git.changedFiles(worktree, `origin/${base}`);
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

    const runReviewer = async () => {
      const headBefore = await safeHead(worktree, lane.head);
      const started = nowMs();
      const outcome = await runWithPolicy(harnessFor('reviewer'), {
        role: 'reviewer',
        prompt: reviewPrompt,
        worktree,
        write: false,
        model: config.roles.reviewer.model,
        effort: config.roles.reviewer.effort,
        timeoutSec,
      }, { fallbackModel: config.fallbackModel, escalationModel: config.escalationModel, failedRounds: lane.failedRounds });
      const durationMs = Math.max(0, nowMs() - started);
      const model = effectiveModel('reviewer', lane.failedRounds);
      await remember(lane, 'review', outcome);
      await recordReceipt(lane, {
        stage: 'review',
        role: 'reviewer',
        model,
        status: outcome.result.status,
        durationMs,
        tokens: outcome.tokens,
        headBefore,
        headAfter: headBefore,
        checkExit: null,
        excerpt: outcome.result.evidence.join('\n'),
      });
      return outcome;
    };
    const hasEvidence = (outcome: HarnessOutcome): boolean =>
      outcome.result.evidence.some((line) => line.trim().length > 0);
    const isEmptyReject = (outcome: HarnessOutcome): boolean =>
      outcome.result.status === 'ok' && outcome.result.verdict === 'reject' && !hasEvidence(outcome);
    const isEmptyPass = (outcome: HarnessOutcome): boolean =>
      outcome.result.status === 'ok' && outcome.result.verdict === 'pass' && !hasEvidence(outcome);
    const isSelfReview = (outcome: HarnessOutcome): boolean =>
      Boolean(lane.writerRunId && outcome.result.runId === lane.writerRunId);
    let outcome = await runReviewer();
    if (isEmptyReject(outcome) || isEmptyPass(outcome) || isSelfReview(outcome)) {
      outcome = await runReviewer();
    }
    if (outcome.result.status !== 'ok' || outcome.result.verdict === 'block') {
      const reason = outcome.result.verdict === 'block'
        ? 'reviewer blocked'
        : `reviewer failed (${failureCause(outcome, timeoutSec)})`;
      recordFailure(
        lane,
        'review',
        outcome.result.status !== 'ok' ? outcome.result.status : 'block',
        outcome.result.evidence.join('\n') || reason,
      );
      await blockLane(lane, reason, 'decision');
      return 'stop';
    }
    if (isSelfReview(outcome)) {
      const reason = `self-review collision: reviewer runId matched writer runId (${lane.writerRunId})`;
      recordFailure(lane, 'review', 'self-review', reason);
      await blockLane(lane, reason, 'decision');
      return 'stop';
    }
    if (isEmptyReject(outcome)) {
      recordFailure(lane, 'review', 'empty-reject', 'reviewer rejected without evidence');
      await blockLane(lane, 'reviewer rejected without evidence', 'decision');
      return 'stop';
    }
    if (isEmptyPass(outcome)) {
      recordFailure(lane, 'review', 'empty-pass', 'reviewer passed without evidence');
      await blockLane(lane, 'reviewer passed without evidence', 'decision');
      return 'stop';
    }
    if (outcome.result.verdict !== 'pass') {
      if (deps.home && deps.slug && Number.isInteger(lane.pr) && lane.pr > 0) {
        const firstEvidence = outcome.result.evidence.find((line) => line.trim().length > 0);
        const reason = (firstEvidence && oneLine(firstEvidence)) || 'review-reject';
        try {
          await appendOutcomeEvent(deps.home, deps.slug, {
            at: new Date(nowMs()).toISOString(),
            pr: lane.pr,
            kind: 'rework',
            issue: lane.issue,
            reason,
          });
        } catch {
          // Best-effort telemetry: never block or fail a lane cycle.
        }
      }
      recordFailure(lane, 'review', 'review-reject', outcome.result.evidence.join('\n') || 'review rejected');
      if (lane.fixRound >= config.maxFixRounds) {
        await blockLane(lane, 'review rejected after 3 fixer rounds', 'decision');
        return 'stop';
      }
      lane.fixRound += 1;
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

  async function merge(lane: LaneState): Promise<Step> {
    if (lane.issue == null || lane.pr == null) return 'stop';
    const branch = await activeLaneBranch(forge, lane.issue);
    const base = await forge.defaultBranch();
    assertLanePush(branch, base);
    const worktree = await git.ensureWorktree(lane.issue, branch);
    const before = await git.head(worktree);
    const updated = await git.updateFromDefault(worktree);
    if (updated.status === 'conflict') {
      recordFailure(lane, 'merge', 'conflict', 'merge from the default branch conflicted');
      if (lane.fixRound >= config.maxFixRounds) {
        await blockLane(lane, 'update from the default branch conflicted');
        return 'stop';
      }
      lane.fixRound += 1;
      lane.failedRounds = lane.fixRound - 1;
      lane.stage = 'fix';
      lane.lastLog = 'conflict with default branch';
      return 'continue';
    }
    if (updated.head !== before) {
      await git.pushLane(branch, worktree);
      lane.head = updated.head;
      lane.reviewedHead = null;
      lane.stage = 'ci-wait';
      lane.lastLog = 'updated from default branch';
      return 'continue';
    }
    const issue = lane.issue;
    await forge.merge(lane.pr);
    lane.lastLog = `merged #${issue}`;
    if (config.pinAfterMerge) {
      state.pendingPin = await forge.defaultHead();
      state.pendingPinIssue = issue;
    }
    await release(forge, lane);
    return 'stop';
  }

  async function needIssue(lane: LaneState): Promise<IssueCard | null> {
    if (lane.issue == null) return null;
    const issue = (await forge.listIssues()).find((row) => row.number === lane.issue);
    if (!issue || issue.state === 'closed') {
      await release(forge, lane);
      return null;
    }
    return issue;
  }
}

async function applyQuota(deps: LaneCycleDeps, nowMs: () => number, log: (line: string) => void): Promise<boolean> {
  const { config, state } = deps;
  const now = nowMs();
  if (state.pauseUntil && Date.parse(state.pauseUntil) > now) return true;
  const cacheMs = 5 * 60 * 1000;
  const fresh = state.usageCheckedAt && now - Date.parse(state.usageCheckedAt) < cacheMs;
  let probe = fresh ? state.usageCache : null;
  if (!fresh) {
    try {
      const adapter = createHarness({
        role: config.roles.implementer,
        spawn: deps.spawn,
        sensitivePaths: config.sensitivePaths,
        env: deps.env,
      });
      probe = adapter.usage ? await adapter.usage() : null;
    } catch (err) {
      const reason = `usage probe failed: ${err instanceof Error ? err.message : String(err)}`;
      state.pauseReason = reason;
      state.usageCheckedAt = new Date(now).toISOString();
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
  const reason = `quota pause: ${decision.reason}`;
  if (state.pauseReason !== reason) log(reason);
  state.pauseReason = reason;
  state.pauseUntil = decision.until;
  return true;
}

async function adoptOrphans(
  forge: LaneForge,
  state: ProjectState,
  issues: IssueCard[],
  now: string,
  inbox?: SupervisorInbox,
  slug?: string,
): Promise<void> {
  const held = new Set(state.lanes.map((lane) => lane.issue).filter((issue): issue is number => issue != null));
  for (const issue of issues) {
    if (!hasStateLabel(issue, 'wip') || !hasStateLabel(issue, 'go')) continue;
    if (hasStateLabel(issue, 'blocked') || hasStateLabel(issue, 'ask') || hasStateLabel(issue, 'requirement') || inbox?.hasPending(issue.number, slug)) continue;
    if (held.has(issue.number)) continue;
    const free = state.lanes.find((lane) => lane.issue == null);
    if (!free) return;
    assign(free, issue, now);
    const wipLabel = hasLabel(issue, 'ss:wip') ? 'ss:wip' : 'rt:wip';
    free.lastLog = `resumed #${issue.number} from ${wipLabel}`;
    held.add(issue.number);
  }
}

async function claimFree(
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
    if (!hasStateLabel(issue, 'go')) continue;
    if (hasStateLabel(issue, 'blocked') || hasStateLabel(issue, 'ask') || hasStateLabel(issue, 'requirement') || inbox?.hasPending(issue.number, slug)) continue;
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
    issue.labels = [...issue.labels, 'ss:wip'];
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

/** Run one supervisor-directed project cycle: split open requirements, settle timed-out asks, and advance lanes. */
export async function runProjectCycle(deps: LaneCycleDeps & { checkout: string }): Promise<{ restart: boolean }> {
  const prior = deps.beforeClaim;
  const inbox = await resolveCycleInbox(deps);
  const splitter = createHarness({
    role: deps.config.roles.splitter.harness ? deps.config.roles.splitter : deps.config.roles.implementer,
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
      });
      await settleAsks(deps.forge, deps.now?.() ?? Date.now());
      if (prior) await prior();
    },
  });
}
