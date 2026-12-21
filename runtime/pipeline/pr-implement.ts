import { openInbox } from '../inbox.ts';
import {
  buildPrompt,
  implementerFailsSinceReset,
  implementerGeneration,
  INBOX_KIND,
  type ForgeClient,
  type GitClient,
} from '../intake.ts';
import type { AdapterNativeRunner, ProcessSpawn } from '../types.ts';
import { createAdapter } from './adapter.ts';
import { DEFAULT_IMPLEMENTER_ATTEMPTS } from './doctor.ts';
import {
  blockLabeled,
  IMPLEMENTER_BLOCK_COMMENT,
  implementerFailBody,
  implementerRunBody,
  issueBranchName,
  runJournalStep,
} from './journal.ts';
import { runFixerForRedHead, runReviewerPullRequest } from './pr-fix-review.ts';
import type { RunContext } from './types.ts';

function implementerStepId(issueNumber: number, generation: number): string {
  return generation === 0 ? `implementer:issue:${issueNumber}` : `implementer:issue:${issueNumber}:${generation}`;
}

function implementerFailRowId(issueNumber: number, generation: number, n: number): string {
  return generation === 0 ? `implementer:fail:${issueNumber}:${n}` : `implementer:fail:${issueNumber}:${generation}:${n}`;
}

function implementerBlockId(issueNumber: number, generation: number): string {
  return generation === 0 ? `block:implementer:${issueNumber}` : `block:implementer:${issueNumber}:${generation}`;
}

async function blockImplementerAtCap(
  ctx: RunContext,
  issueNumber: number,
  cap: number,
  generation: number,
): Promise<void> {
  const workspace = ctx.workspace as string;
  const inbox = openInbox(workspace);
  await blockLabeled(
    ctx,
    issueNumber,
    implementerBlockId(issueNumber, generation),
    'implementer_blocked',
    { issue: issueNumber, cap, generation },
    IMPLEMENTER_BLOCK_COMMENT,
  );
  inbox.markApplied(implementerStepId(issueNumber, generation));
}

export async function runImplementerPullRequest(ctx: RunContext, issueNumber: number): Promise<void> {
  const workspace = ctx.workspace;
  const forge = ctx.forge as ForgeClient;
  const git = ctx.git as GitClient;
  const spawn = ctx.spawn as ProcessSpawn;
  const native = ctx.native as AdapterNativeRunner;
  if (!workspace) return;

  const inbox = openInbox(workspace);
  const branch = issueBranchName(issueNumber);
  const generation = implementerGeneration(inbox, issueNumber);
  const pushId = generation === 0 ? `push:${branch}` : `push:${branch}:${generation}`;
  const skipImplementer = inbox.row(pushId) !== undefined;

  let worktreePath = '';
  await runJournalStep(
    inbox,
    { id: `worktree:issue:${issueNumber}`, kind: 'worktree', body: { issue: issueNumber, branch } },
    async () => {
      worktreePath = await git.ensureWorktree(issueNumber, branch);
    },
  );
  if (!worktreePath) {
    worktreePath = await git.ensureWorktree(issueNumber, branch);
  }

  if (generation > 0 && git.resetToDefaultHead) {
    const reset = git.resetToDefaultHead;
    await runJournalStep(
      inbox,
      { id: `worktree:reset:${issueNumber}:${generation}`, kind: 'worktree_reset', body: { issue: issueNumber, branch, generation } },
      async () => { worktreePath = await reset(issueNumber, branch); },
    );
  }

  const settings = ctx.settings;
  const cap = settings.limits.implementerAttempts ?? DEFAULT_IMPLEMENTER_ATTEMPTS;
  const implId = implementerStepId(issueNumber, generation);

  if (!skipImplementer) {
    const failsBeforeRun = implementerFailsSinceReset(inbox, issueNumber);
    if (failsBeforeRun >= cap) {
      await blockImplementerAtCap(ctx, issueNumber, cap, generation);
      return;
    }

    const issue = await forge.getIssue(issueNumber);
    if (!issue) return;
    const adapter = createAdapter({
      settings,
      native,
      spawn,
      grokCommand: 'grok',
      parentEnv: ctx.parentEnv,
    });

    if (!inbox.applied(implId)) {
      if (!inbox.row(implId)) {
        inbox.append({ id: implId, kind: 'implementer', body: { issue: issueNumber, branch } });
      }
      const result = await adapter.run({
        role: 'implementer',
        prompt: buildPrompt(issue),
        worktree: worktreePath,
        timeoutMs: settings.limits.cycleDeadlineMs,
        maxTurns: settings.limits.maxTurns,
        write: true,
      });
      if (result.status !== 'ok') {
        const priorFails = implementerFailsSinceReset(inbox, issueNumber);
        inbox.append({
          id: implementerFailRowId(issueNumber, generation, priorFails + 1),
          kind: INBOX_KIND.implementerFail,
          body: implementerFailBody(issueNumber, result),
        });
        if (priorFails + 1 >= cap) {
          await blockImplementerAtCap(ctx, issueNumber, cap, generation);
        }
        return;
      }
      const implementerRunRowId = `implementer:run:${issueNumber}`;
      if (!inbox.row(implementerRunRowId)) {
        inbox.append({
          id: implementerRunRowId,
          kind: INBOX_KIND.implementerRun,
          body: implementerRunBody(issueNumber, result),
        });
      }
      inbox.markApplied(implId);
    }
  }

  if (!inbox.applied(implId)) return;

  await runJournalStep(inbox, { id: pushId, kind: 'push', body: { branch, issue: issueNumber } }, async () => {
    await git.pushBranch(branch, worktreePath);
  });

  await runJournalStep(inbox, { id: `pr:${branch}`, kind: 'pr', body: { branch, issue: issueNumber } }, async () => {
    const existing = await forge.findPullRequestForBranch(branch);
    if (existing) return;
    await forge.createPullRequest({
      branch,
      title: `Issue #${issueNumber}`,
      body: `Closes #${issueNumber}`,
    });
  });

  const fixerOutcome = await runFixerForRedHead(ctx, issueNumber, worktreePath);
  if (fixerOutcome === 'blocked' || fixerOutcome === 'failed') return;

  await runReviewerPullRequest(ctx, issueNumber);
}
