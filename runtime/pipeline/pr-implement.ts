import { openInbox } from '../inbox.ts';
import {
  buildPrompt,
  implementerFailsSinceReset,
  implementerGeneration,
  INBOX_KIND,
  type ForgeClient,
  type ForgeIssue,
  type GitClient,
} from '../intake.ts';
import type { AdapterNativeRunner, ProcessSpawn, RoleResult } from '../types.ts';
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

const FORGE_METHODS = ['getIssue', 'findPullRequestForBranch', 'createPullRequest'] as const;
const GIT_METHODS = ['ensureWorktree', 'pushBranch'] as const;

function implementerStepId(issueNumber: number, generation: number): string {
  return generation === 0 ? `implementer:issue:${issueNumber}` : `implementer:issue:${issueNumber}:${generation}`;
}

function implementerFailRowId(issueNumber: number, generation: number, n: number): string {
  return generation === 0 ? `implementer:fail:${issueNumber}:${n}` : `implementer:fail:${issueNumber}:${generation}:${n}`;
}

function implementerBlockId(issueNumber: number, generation: number): string {
  return generation === 0 ? `block:implementer:${issueNumber}` : `block:implementer:${issueNumber}:${generation}`;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function isPresentObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function hasFunctions(value: Record<string, unknown>, names: readonly string[]): boolean {
  return names.every((name) => typeof value[name] === 'function');
}

/** Undefined means "use the default". Any other non-positive-safe-integer is rejected. */
function resolveImplementerAttempts(raw: unknown): number | null {
  if (raw === undefined) return DEFAULT_IMPLEMENTER_ATTEMPTS;
  if (typeof raw !== 'number' || !Number.isSafeInteger(raw) || raw < 1) return null;
  return raw;
}

function isPositiveFinite(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0;
}

function normalizeWorktreePath(value: unknown): string {
  if (typeof value !== 'string' || value.includes('\0')) return '';
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : '';
}

function isUsableIssue(value: unknown): value is ForgeIssue {
  return isPresentObject(value);
}

function adapterResultOrFailure(value: unknown): RoleResult {
  if (isPresentObject(value)) return value as unknown as RoleResult;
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

async function blockImplementerAtCap(
  ctx: RunContext,
  issueNumber: number,
  cap: number,
  generation: number,
): Promise<void> {
  if (typeof ctx.workspace !== 'string') return;
  const workspace = ctx.workspace.trim();
  if (!workspace) return;
  const inbox = openInbox(workspace);
  await blockLabeled(
    { ...ctx, workspace },
    issueNumber,
    implementerBlockId(issueNumber, generation),
    'implementer_blocked',
    { issue: issueNumber, cap, generation },
    IMPLEMENTER_BLOCK_COMMENT,
  );
  inbox.markApplied(implementerStepId(issueNumber, generation));
}

export async function runImplementerPullRequest(ctx: RunContext, issueNumber: number): Promise<void> {
  if (!isPlainObject(ctx)) return;
  if (!Number.isSafeInteger(issueNumber) || issueNumber < 1) return;
  const rawWorkspace = ctx.workspace;
  if (typeof rawWorkspace !== 'string' || rawWorkspace.includes('\0')) return;
  const workspace = rawWorkspace.trim();
  if (!workspace) return;

  const forgeRaw = ctx.forge;
  const gitRaw = ctx.git;
  const settingsRaw = ctx.settings;
  if (!isPresentObject(forgeRaw) || !hasFunctions(forgeRaw, FORGE_METHODS)) return;
  if (!isPresentObject(gitRaw) || !hasFunctions(gitRaw, GIT_METHODS)) return;
  if (!isPresentObject(settingsRaw)) return;
  const limits = settingsRaw.limits;
  if (!isPresentObject(limits)) return;
  const cap = resolveImplementerAttempts(limits.implementerAttempts);
  if (cap == null) return;

  const runCtx = (workspace === rawWorkspace ? ctx : { ...ctx, workspace }) as RunContext;
  const forge = forgeRaw as unknown as ForgeClient;
  const git = gitRaw as unknown as GitClient;
  const spawn = runCtx.spawn as ProcessSpawn;
  const native = runCtx.native as AdapterNativeRunner;
  const settings = runCtx.settings;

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
      worktreePath = normalizeWorktreePath(await git.ensureWorktree(issueNumber, branch));
    },
  );
  if (!worktreePath) {
    worktreePath = normalizeWorktreePath(await git.ensureWorktree(issueNumber, branch));
  }
  if (!worktreePath) return;

  if (generation > 0 && typeof git.resetToDefaultHead === 'function') {
    const reset = git.resetToDefaultHead;
    const resetId = `worktree:reset:${issueNumber}:${generation}`;
    if (!inbox.applied(resetId)) {
      if (!inbox.row(resetId)) {
        inbox.append({
          id: resetId,
          kind: 'worktree_reset',
          body: { issue: issueNumber, branch, generation },
        });
      }
      const nextPath = normalizeWorktreePath(await reset(issueNumber, branch));
      if (!nextPath) return;
      worktreePath = nextPath;
      inbox.markApplied(resetId);
    }
  }

  const implId = implementerStepId(issueNumber, generation);

  if (!skipImplementer) {
    const failsBeforeRun = implementerFailsSinceReset(inbox, issueNumber);
    if (failsBeforeRun >= cap) {
      await blockImplementerAtCap(runCtx, issueNumber, cap, generation);
      return;
    }

    if (!inbox.applied(implId)) {
      if (!isPositiveFinite(limits.cycleDeadlineMs) || !isPositiveFinite(limits.maxTurns)) return;
    }

    const issue = await forge.getIssue(issueNumber);
    if (!isUsableIssue(issue)) return;
    const adapter = createAdapter({
      settings,
      native,
      spawn,
      grokCommand: 'grok',
      parentEnv: runCtx.parentEnv,
    });

    if (!inbox.applied(implId)) {
      if (!inbox.row(implId)) {
        inbox.append({ id: implId, kind: 'implementer', body: { issue: issueNumber, branch } });
      }
      const result = adapterResultOrFailure(await adapter.run({
        role: 'implementer',
        prompt: buildPrompt(issue),
        worktree: worktreePath,
        timeoutMs: settings.limits.cycleDeadlineMs,
        maxTurns: settings.limits.maxTurns,
        write: true,
      }));
      if (result.status !== 'ok') {
        const priorFails = implementerFailsSinceReset(inbox, issueNumber);
        inbox.append({
          id: implementerFailRowId(issueNumber, generation, priorFails + 1),
          kind: INBOX_KIND.implementerFail,
          body: implementerFailBody(issueNumber, result),
        });
        if (priorFails + 1 >= cap) {
          await blockImplementerAtCap(runCtx, issueNumber, cap, generation);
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

  // Fixer and reviewer both pass these caps into adapter.run. An already-applied
  // implementer must still fail closed instead of throwing on a non-positive cap.
  if (!isPositiveFinite(limits.cycleDeadlineMs) || !isPositiveFinite(limits.maxTurns)) return;

  const fixerOutcome = await runFixerForRedHead(runCtx, issueNumber, worktreePath);
  if (fixerOutcome === 'blocked' || fixerOutcome === 'failed') return;

  await runReviewerPullRequest(runCtx, issueNumber);
}
