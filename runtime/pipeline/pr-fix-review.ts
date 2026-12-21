import { openInbox, type InboxRow } from '../inbox.ts';
import {
  buildPrompt,
  INBOX_KIND,
  pollMergeRequiredCheckNames,
  type ForgeClient,
  type ForgeIssue,
  type GitClient,
} from '../intake.ts';
import type { AdapterNativeRunner, ProcessSpawn } from '../types.ts';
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

async function pushRecordedHead(
  inbox: InboxHandle,
  git: GitClient,
  issueNumber: number,
  branch: string,
  worktreePath: string,
  head: string,
): Promise<void> {
  await runJournalStep(
    inbox,
    { id: `push:${branch}:${head}`, kind: 'push', body: { branch, issue: issueNumber, head } },
    () => git.pushBranch(branch, worktreePath),
  );
}

export async function runFixerForRedHead(
  ctx: RunContext,
  issueNumber: number,
  worktreePath: string,
): Promise<'fixed' | 'blocked' | 'failed' | 'skipped'> {
  const workspace = ctx.workspace;
  const forge = ctx.forge as RedCheckForge;
  const git = ctx.git as GitClient;
  if (!workspace || !forge.listCheckRuns || !worktreePath) return 'skipped';
  const branch = issueBranchName(issueNumber);
  const head = (await forge.findPullRequestForBranch(branch))?.headSha;
  if (!head) return 'skipped';
  const inbox = openInbox(workspace);
  const fixerRows = inbox.rows().filter((row) => row.body.issue === issueNumber && (
    row.kind === INBOX_KIND.fixerRun || row.kind === INBOX_KIND.fixerFail
  ));
  const pending = [...fixerRows].reverse().find((row) => row.kind === INBOX_KIND.fixerRun && typeof row.body.head === 'string' && row.body.head);
  const pendingHead = typeof pending?.body.head === 'string' ? pending.body.head : '';
  if (pendingHead && !inbox.applied(`push:${branch}:${pendingHead}`)) {
    await pushRecordedHead(inbox, git, issueNumber, branch, worktreePath, pendingHead);
    return 'fixed';
  }
  const required = pollMergeRequiredCheckNames(ctx.settings);
  const failing = (await forge.listCheckRuns(head)).filter((check) => (
    required.includes(check.name) && check.status === 'completed' && check.conclusion === 'failure'
  ));
  if (!failing.length) return 'skipped';
  const cap = ctx.settings.limits.acceptanceRounds;
  const blockId = `block:fixer:${issueNumber}`;
  if (fixerRows.length >= cap || inbox.row(blockId)) {
    await blockLabeled(ctx, issueNumber, blockId, 'fixer_blocked', { issue: issueNumber, cap }, FIXER_BLOCK_COMMENT);
    return 'blocked';
  }
  const issue = await forge.getIssue(issueNumber);
  if (!issue) return 'skipped';
  const logs: string[] = [];
  for (const check of failing) {
    if (!check.runId || !forge.getFailedCheckLog) continue;
    try {
      const excerpt = clipRedacted(await forge.getFailedCheckLog(check.runId));
      if (excerpt) logs.push(`Check ${check.name} log:\n${excerpt}`);
    } catch { /* the check name is still in the prompt */ }
  }
  const prompt = [
    `Required checks failed on branch ${branch} at head ${head}: ${failing.map((check) => check.name).join(', ')}.`,
    'Fix the failures in the current worktree.',
    ...logs,
    buildPrompt(issue),
  ].join('\n\n');
  await git.checkoutHead(worktreePath, head);
  const result = await createAdapter({
    settings: ctx.settings,
    native: ctx.native as AdapterNativeRunner,
    spawn: ctx.spawn as ProcessSpawn,
    grokCommand: 'grok',
    parentEnv: ctx.parentEnv,
  }).run({
    role: 'fixer',
    prompt,
    worktree: worktreePath,
    timeoutMs: ctx.settings.limits.cycleDeadlineMs,
    maxTurns: ctx.settings.limits.maxTurns,
    write: true,
  });
  const n = fixerRows.length + 1;
  if (result.status !== 'ok') {
    inbox.append({
      id: `fixer:fail:${issueNumber}:${n}`,
      kind: INBOX_KIND.fixerFail,
      body: { ...implementerFailBody(issueNumber, result), head },
    });
    if (n >= cap) {
      await blockLabeled(ctx, issueNumber, blockId, 'fixer_blocked', { issue: issueNumber, cap }, FIXER_BLOCK_COMMENT);
    }
    return 'failed';
  }
  inbox.append({
    id: `fixer:run:${issueNumber}:${n}`,
    kind: INBOX_KIND.fixerRun,
    body: { issue: issueNumber, head: result.head, runId: result.runId, usage: result.usage },
  });
  if (typeof result.head === 'string' && result.head.length > 0) {
    await pushRecordedHead(inbox, git, issueNumber, branch, worktreePath, result.head);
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
  const workspace = ctx.workspace;
  const forge = ctx.forge as ForgeClient;
  const git = ctx.git as GitClient;
  const spawn = ctx.spawn as ProcessSpawn;
  const native = ctx.native as AdapterNativeRunner;
  if (!workspace) return;

  const branch = issueBranchName(issueNumber);
  const pr = await forge.findPullRequestForBranch(branch);
  if (!pr) return;

  const head = pr.headSha;
  if (!head) return;

  const inbox = openInbox(workspace);
  const reviewId = reviewJournalId(head);
  if (reviewIsTerminal(inbox.row(reviewId))) return;

  const issue = await forge.getIssue(issueNumber);
  if (!issue) return;

  const settings = ctx.settings;
  const cap = settings.limits.implementerAttempts ?? DEFAULT_IMPLEMENTER_ATTEMPTS;
  const reviewBlock = `block:review:${head}`;
  if (reviewFailCount(inbox, head) >= cap || inbox.row(reviewBlock)) {
    await blockLabeled(ctx, issueNumber, reviewBlock, 'review_blocked', { issue: issueNumber, head, cap }, REVIEW_BLOCK_COMMENT);
    return;
  }

  const adapter = createAdapter({
    settings,
    native,
    spawn,
    grokCommand: 'grok',
    parentEnv: ctx.parentEnv,
  });

  const worktreePath = await git.ensureWorktree(issueNumber, branch);
  await git.checkoutHead(worktreePath, head);
  const result = await adapter.run({
    role: 'reviewer',
    prompt: buildReviewPrompt(issue, { branch, head }),
    worktree: worktreePath,
    timeoutMs: settings.limits.reviewTimeoutMs,
    maxTurns: settings.limits.maxTurns,
    write: false,
  });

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
      await blockLabeled(ctx, issueNumber, reviewBlock, 'review_blocked', { issue: issueNumber, head, cap }, REVIEW_BLOCK_COMMENT);
    }
    return;
  }
  if (!inbox.row(reviewId)) {
    inbox.append({ id: reviewId, kind: INBOX_KIND.review, body });
  }
}
