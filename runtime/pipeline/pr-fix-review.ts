import { openInbox, type InboxRow } from '../inbox.ts';
import {
  buildPrompt,
  INBOX_KIND,
  pollMergeRequiredCheckNames,
  type ForgeClient,
  type ForgeIssue,
  type GitClient,
} from '../intake.ts';
import type { AdapterNativeRunner, ProcessSpawn, RoleResult } from '../types.ts';
import { clipRedacted, createAdapter } from './adapter.ts';
import { DEFAULT_IMPLEMENTER_ATTEMPTS } from './doctor.ts';
import {
  blockLabeled,
  FIXER_BLOCK_COMMENT,
  implementerFailBody,
  implementerRunId,
  issueBranchName,
  REVIEW_BLOCK_COMMENT,
  reviewFailCount,
  reviewIsTerminal,
  reviewJournalBody,
  reviewJournalId,
  runJournalStep,
  type InboxHandle,
} from './journal.ts';
import type { RunContext } from './types.ts';

type HeadCheck = { name: string; status: string; conclusion: string | null; runId?: string };
type RedCheckForge = ForgeClient & {
  listCheckRuns?(headSha: string): Promise<HeadCheck[]>;
  getFailedCheckLog?(runId: string): Promise<string>;
};

const FAILING_CHECK_CONCLUSIONS = new Set(['failure', 'timed_out']);
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (!isRecord(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function isPositiveSafeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

function usablePath(value: unknown): string {
  if (typeof value !== 'string' || value.includes('\0')) return '';
  return value.trim();
}

function usableHead(value: unknown): string {
  if (typeof value !== 'string' || value.includes('\0')) return '';
  const trimmed = value.trim();
  if (!trimmed || CONTROL_CHAR_RE.test(trimmed)) return '';
  return trimmed;
}

function usableRunId(value: unknown): string {
  if (typeof value !== 'string' || value.includes('\0')) return '';
  return value.trim();
}

/** Non-finite, non-integer, or non-positive caps must not loop forever or block immediately. */
function normalizeAttemptCap(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || !Number.isInteger(value) || value < 1) {
    return DEFAULT_IMPLEMENTER_ATTEMPTS;
  }
  return value;
}

function asRoleResult(value: unknown): RoleResult {
  if (!isRecord(value)) {
    return {
      runId: '',
      status: 'error',
      verdict: null,
      head: null,
      artifacts: [],
      evidence: [],
      usage: null,
    };
  }
  return value as unknown as RoleResult;
}

function pipelineReady(ctx: unknown, issueNumber: unknown): ctx is RunContext {
  if (!isRecord(ctx) || !isPositiveSafeInteger(issueNumber)) return false;
  if (!usablePath(ctx.workspace)) return false;
  if (!isRecord(ctx.forge) || !isRecord(ctx.git)) return false;
  if (!isRecord(ctx.settings) || !isRecord(ctx.settings.limits)) return false;
  return true;
}

function withWorkspace(ctx: RunContext, workspace: string): RunContext {
  if (isPlainObject(ctx) && ctx.workspace === workspace) return ctx;
  return { ...ctx, workspace };
}

function loadInbox(workspace: string): InboxHandle | undefined {
  try {
    const inbox = openInbox(workspace);
    if (
      !isRecord(inbox)
      || typeof inbox.rows !== 'function'
      || typeof inbox.row !== 'function'
      || typeof inbox.append !== 'function'
      || typeof inbox.applied !== 'function'
    ) {
      return undefined;
    }
    return inbox as InboxHandle;
  } catch (err) {
    if (err instanceof TypeError) return undefined;
    throw err;
  }
}

function listedRows(inbox: InboxHandle): unknown[] {
  try {
    const listed = inbox.rows();
    return Array.isArray(listed) ? listed : [];
  } catch (err) {
    if (err instanceof TypeError) return [];
    throw err;
  }
}

export function collectFixerRows(listed: unknown, issueNumber: number): InboxRow[] {
  if (!Array.isArray(listed) || !isPositiveSafeInteger(issueNumber)) return [];
  const rows: InboxRow[] = [];
  for (const row of listed) {
    if (!isRecord(row) || !isRecord(row.body)) continue;
    if (typeof row.id !== 'string' || typeof row.kind !== 'string') continue;
    if (row.body.issue !== issueNumber) continue;
    if (row.kind !== INBOX_KIND.fixerRun && row.kind !== INBOX_KIND.fixerFail) continue;
    rows.push({ id: row.id, kind: row.kind, body: row.body });
  }
  return rows;
}

function pendingFixerHead(rows: readonly InboxRow[]): string {
  for (let i = rows.length - 1; i >= 0; i -= 1) {
    const row = rows[i];
    if (row?.kind !== INBOX_KIND.fixerRun) continue;
    const head = usableHead(row.body?.head);
    if (head) return head;
  }
  return '';
}

function failingChecks(checkRuns: unknown, required: readonly string[]): HeadCheck[] {
  if (!Array.isArray(checkRuns)) return [];
  const failing: HeadCheck[] = [];
  for (const check of checkRuns) {
    if (!isRecord(check)) continue;
    if (typeof check.name !== 'string' || !required.includes(check.name)) continue;
    if (check.status !== 'completed' || typeof check.conclusion !== 'string') continue;
    if (!FAILING_CHECK_CONCLUSIONS.has(check.conclusion)) continue;
    failing.push(check as HeadCheck);
  }
  return failing;
}

function adapterReady(ctx: RunContext): boolean {
  if (typeof ctx.spawn !== 'function' || !isRecord(ctx.native) || typeof ctx.native.run !== 'function') return false;
  if (!isRecord(ctx.settings.roles)) return false;
  return true;
}

async function pushRecordedHead(
  inbox: InboxHandle,
  git: GitClient,
  issueNumber: number,
  branch: string,
  worktreePath: string,
  head: string,
): Promise<boolean> {
  const cleanHead = usableHead(head);
  const cleanWorktree = usablePath(worktreePath);
  if (!cleanHead || !cleanWorktree || !isPositiveSafeInteger(issueNumber)) return false;
  if (!isRecord(git) || typeof git.pushBranch !== 'function') return false;
  await runJournalStep(
    inbox,
    { id: `push:${branch}:${cleanHead}`, kind: 'push', body: { branch, issue: issueNumber, head: cleanHead } },
    () => git.pushBranch(branch, cleanWorktree),
  );
  return true;
}

async function blockIfPossible(
  ctx: RunContext,
  issueNumber: number,
  blockId: string,
  kind: string,
  body: Record<string, unknown>,
  comment: string,
): Promise<void> {
  const forge = ctx.forge as { addComment?: unknown };
  if (!isRecord(forge) || typeof forge.addComment !== 'function') return;
  await blockLabeled(ctx, issueNumber, blockId, kind, body, comment);
}

export async function runFixerForRedHead(
  ctx: RunContext,
  issueNumber: number,
  worktreePath: string,
): Promise<'fixed' | 'blocked' | 'failed' | 'skipped'> {
  if (!pipelineReady(ctx, issueNumber)) return 'skipped';
  const workspace = usablePath(ctx.workspace);
  const worktree = usablePath(worktreePath);
  if (!workspace || !worktree) return 'skipped';
  const forge = ctx.forge as RedCheckForge;
  const git = ctx.git as GitClient;
  if (typeof forge.findPullRequestForBranch !== 'function' || typeof forge.listCheckRuns !== 'function') {
    return 'skipped';
  }
  const runCtx = withWorkspace(ctx, workspace);
  const branch = issueBranchName(issueNumber);
  const rawHead = (await forge.findPullRequestForBranch(branch))?.headSha;
  const head = usableHead(rawHead);
  if (!head) return 'skipped';
  const inbox = loadInbox(workspace);
  if (!inbox) return 'skipped';
  const fixerRows = collectFixerRows(listedRows(inbox), issueNumber);
  const pendingHead = pendingFixerHead(fixerRows);
  if (pendingHead && !inbox.applied(`push:${branch}:${pendingHead}`)) {
    const pushed = await pushRecordedHead(inbox, git, issueNumber, branch, worktree, pendingHead);
    return pushed ? 'fixed' : 'skipped';
  }
  const required = pollMergeRequiredCheckNames(runCtx.settings);
  const failing = failingChecks(await forge.listCheckRuns(head), required);
  if (!failing.length) return 'skipped';
  const cap = normalizeAttemptCap(runCtx.settings.limits.acceptanceRounds);
  const blockId = `block:fixer:${issueNumber}`;
  if (fixerRows.length >= cap || inbox.row(blockId)) {
    await blockIfPossible(runCtx, issueNumber, blockId, 'fixer_blocked', { issue: issueNumber, cap }, FIXER_BLOCK_COMMENT);
    return 'blocked';
  }
  if (typeof forge.getIssue !== 'function') return 'skipped';
  const issue = await forge.getIssue(issueNumber);
  if (!issue) return 'skipped';
  const logs: string[] = [];
  for (const check of failing) {
    const runId = usableRunId(check.runId);
    if (!runId || typeof forge.getFailedCheckLog !== 'function') continue;
    try {
      const excerpt = clipRedacted(await forge.getFailedCheckLog(runId));
      if (excerpt) logs.push(`Check ${check.name} log:\n${excerpt}`);
    } catch { /* the check name is still in the prompt */ }
  }
  const prompt = [
    `Required checks failed on branch ${branch} at head ${head}: ${failing.map((check) => check.name).join(', ')}.`,
    'Fix the failures in the current worktree.',
    ...logs,
    buildPrompt(issue),
  ].join('\n\n');
  if (typeof git.checkoutHead !== 'function' || !adapterReady(runCtx)) return 'skipped';
  await git.checkoutHead(worktree, head);
  const result = asRoleResult(await createAdapter({
    settings: runCtx.settings,
    native: runCtx.native as AdapterNativeRunner,
    spawn: runCtx.spawn as ProcessSpawn,
    grokCommand: 'grok',
    parentEnv: runCtx.parentEnv,
  }).run({
    role: 'fixer',
    prompt,
    worktree,
    timeoutMs: runCtx.settings.limits.cycleDeadlineMs,
    maxTurns: runCtx.settings.limits.maxTurns,
    write: true,
  }));
  const n = fixerRows.length + 1;
  if (result.status !== 'ok') {
    inbox.append({
      id: `fixer:fail:${issueNumber}:${n}`,
      kind: INBOX_KIND.fixerFail,
      body: { ...implementerFailBody(issueNumber, result), head },
    });
    if (n >= cap) {
      await blockIfPossible(runCtx, issueNumber, blockId, 'fixer_blocked', { issue: issueNumber, cap }, FIXER_BLOCK_COMMENT);
    }
    return 'failed';
  }
  const nextHead = usableHead(result.head);
  inbox.append({
    id: `fixer:run:${issueNumber}:${n}`,
    kind: INBOX_KIND.fixerRun,
    body: { issue: issueNumber, head: nextHead || null, runId: result.runId, usage: result.usage },
  });
  if (nextHead) {
    await pushRecordedHead(inbox, git, issueNumber, branch, worktree, nextHead);
  }
  return 'fixed';
}

function buildReviewPrompt(issue: ForgeIssue, input: { branch: string; head: string }): string {
  return [
    `Review the open pull request on branch ${input.branch} at head ${input.head}.`,
    'Reply with a JSON RoleResult; set verdict to pass, reject, or block.',
    buildPrompt(issue),
  ].join('\n\n');
}

export async function runReviewerPullRequest(ctx: RunContext, issueNumber: number): Promise<void> {
  if (!pipelineReady(ctx, issueNumber)) return;
  const workspace = usablePath(ctx.workspace);
  if (!workspace) return;
  const forge = ctx.forge as ForgeClient;
  const git = ctx.git as GitClient;
  if (typeof forge.findPullRequestForBranch !== 'function' || typeof forge.getIssue !== 'function') return;
  if (typeof git.ensureWorktree !== 'function' || typeof git.checkoutHead !== 'function') return;

  const runCtx = withWorkspace(ctx, workspace);
  const branch = issueBranchName(issueNumber);
  const pr = await forge.findPullRequestForBranch(branch);
  if (!isRecord(pr)) return;
  const head = usableHead(pr.headSha);
  if (!head) return;

  const inbox = loadInbox(workspace);
  if (!inbox) return;
  const reviewId = reviewJournalId(head);
  if (reviewIsTerminal(inbox.row(reviewId))) return;

  const issue = await forge.getIssue(issueNumber);
  if (!isRecord(issue)) return;

  const cap = normalizeAttemptCap(runCtx.settings.limits.implementerAttempts);
  const reviewBlock = `block:review:${head}`;
  if (reviewFailCount(inbox, head) >= cap || inbox.row(reviewBlock)) {
    await blockIfPossible(
      runCtx,
      issueNumber,
      reviewBlock,
      'review_blocked',
      { issue: issueNumber, head, cap },
      REVIEW_BLOCK_COMMENT,
    );
    return;
  }

  if (!adapterReady(runCtx)) return;
  const ensured = await git.ensureWorktree(issueNumber, branch);
  const worktreePath = usablePath(ensured);
  if (!worktreePath) return;
  await git.checkoutHead(worktreePath, head);
  const result = asRoleResult(await createAdapter({
    settings: runCtx.settings,
    native: runCtx.native as AdapterNativeRunner,
    spawn: runCtx.spawn as ProcessSpawn,
    grokCommand: 'grok',
    parentEnv: runCtx.parentEnv,
  }).run({
    role: 'reviewer',
    prompt: buildReviewPrompt(issue as ForgeIssue, { branch, head }),
    worktree: worktreePath,
    timeoutMs: runCtx.settings.limits.reviewTimeoutMs,
    maxTurns: runCtx.settings.limits.maxTurns,
    write: false,
  }));

  const body = reviewJournalBody(
    issueNumber,
    { branch, head },
    result,
    implementerRunId(inbox, issueNumber),
  );

  if (!reviewIsTerminal({ id: reviewId, kind: INBOX_KIND.review, body } as InboxRow)) {
    const prior = reviewFailCount(inbox, head);
    inbox.append({
      id: `review:fail:${head}:${prior + 1}`,
      kind: INBOX_KIND.reviewFail,
      body: { ...implementerFailBody(issueNumber, result), head },
    });
    if (prior + 1 >= cap) {
      await blockIfPossible(
        runCtx,
        issueNumber,
        reviewBlock,
        'review_blocked',
        { issue: issueNumber, head, cap },
        REVIEW_BLOCK_COMMENT,
      );
    }
    return;
  }
  if (!inbox.row(reviewId)) {
    inbox.append({ id: reviewId, kind: INBOX_KIND.review, body });
  }
}
