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

type OwnField = { state: 'missing' | 'unreadable' | 'value'; value?: unknown };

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
  try {
    if (Array.isArray(value)) return false;
    const proto = Object.getPrototypeOf(value);
    return proto === Object.prototype || proto === null;
  } catch {
    return false;
  }
}

function isPresentObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null) return false;
  try {
    return !Array.isArray(value);
  } catch {
    return false;
  }
}

/** Own-property read. Inherited keys and throwing getters are missing or unreadable, never a TypeError. */
function readField(record: object, key: string): OwnField {
  try {
    if (!Object.hasOwn(record, key)) return { state: 'missing' };
  } catch {
    return { state: 'unreadable' };
  }
  try {
    return { state: 'value', value: (record as Record<string, unknown>)[key] };
  } catch {
    return { state: 'unreadable' };
  }
}

function hasFunctions(value: object, names: readonly string[]): boolean {
  for (const name of names) {
    try {
      if (typeof (value as Record<string, unknown>)[name] !== 'function') return false;
    } catch {
      return false;
    }
  }
  return true;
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

function failureResult(): RoleResult {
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

function ownValue(record: object, key: string): unknown {
  const field = readField(record, key);
  return field.state === 'value' ? field.value : undefined;
}

/**
 * Accepts null-prototype role results. Prototype-inherited `status` and throwing
 * `status` getters are non-ok failures, and the returned object is a plain snapshot
 * so later `result.status` reads cannot throw.
 */
function adapterResultOrFailure(value: unknown): RoleResult {
  if (!isPresentObject(value)) return failureResult();
  const status = readField(value, 'status');
  if (status.state !== 'value') return failureResult();
  const normalized = {
    runId: ownValue(value, 'runId'),
    status: status.value,
    verdict: ownValue(value, 'verdict'),
    head: ownValue(value, 'head'),
    artifacts: ownValue(value, 'artifacts'),
    evidence: ownValue(value, 'evidence'),
    usage: ownValue(value, 'usage'),
  } as RoleResult;
  const detail = readField(value, 'detail');
  if (detail.state === 'value') (normalized as { detail?: unknown }).detail = detail.value;
  return normalized;
}

function normalizedRunCtx(fields: {
  workspace: string;
  forge: unknown;
  git: unknown;
  settings: unknown;
  spawn: unknown;
  native: unknown;
  parentEnv: unknown;
}): RunContext {
  return {
    workspace: fields.workspace,
    forge: fields.forge,
    git: fields.git,
    settings: fields.settings,
    spawn: fields.spawn,
    native: fields.native,
    parentEnv: fields.parentEnv,
  } as RunContext;
}

async function blockImplementerAtCap(
  ctx: RunContext,
  issueNumber: number,
  cap: number,
  generation: number,
): Promise<void> {
  if (!isPlainObject(ctx)) return;
  const workspaceField = readField(ctx, 'workspace');
  if (workspaceField.state !== 'value' || typeof workspaceField.value !== 'string') return;
  if (workspaceField.value.includes('\0')) return;
  const workspace = workspaceField.value.trim();
  if (!workspace) return;
  const forgeField = readField(ctx, 'forge');
  if (forgeField.state !== 'value' || !isPresentObject(forgeField.value)) return;
  const inbox = openInbox(workspace);
  await blockLabeled(
    { workspace, forge: forgeField.value } as unknown as RunContext,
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
  if (typeof issueNumber !== 'number' || !Number.isSafeInteger(issueNumber) || issueNumber < 1) return;

  const workspaceField = readField(ctx, 'workspace');
  if (workspaceField.state !== 'value' || typeof workspaceField.value !== 'string') return;
  if (workspaceField.value.includes('\0')) return;
  const workspace = workspaceField.value.trim();
  if (!workspace) return;

  const forgeField = readField(ctx, 'forge');
  const gitField = readField(ctx, 'git');
  const settingsField = readField(ctx, 'settings');
  const spawnField = readField(ctx, 'spawn');
  const nativeField = readField(ctx, 'native');
  const parentEnvField = readField(ctx, 'parentEnv');
  if (
    forgeField.state !== 'value'
    || gitField.state !== 'value'
    || settingsField.state !== 'value'
    || spawnField.state === 'unreadable'
    || nativeField.state === 'unreadable'
    || parentEnvField.state === 'unreadable'
  ) return;
  if (!isPresentObject(forgeField.value) || !hasFunctions(forgeField.value, FORGE_METHODS)) return;
  if (!isPresentObject(gitField.value) || !hasFunctions(gitField.value, GIT_METHODS)) return;
  if (!isPresentObject(settingsField.value)) return;

  const limitsField = readField(settingsField.value, 'limits');
  if (limitsField.state !== 'value' || !isPresentObject(limitsField.value)) return;
  const attemptsField = readField(limitsField.value, 'implementerAttempts');
  const deadlineField = readField(limitsField.value, 'cycleDeadlineMs');
  const turnsField = readField(limitsField.value, 'maxTurns');
  if (attemptsField.state === 'unreadable' || deadlineField.state === 'unreadable' || turnsField.state === 'unreadable') {
    return;
  }
  const cap = resolveImplementerAttempts(attemptsField.state === 'value' ? attemptsField.value : undefined);
  if (cap == null) return;
  const cycleDeadlineMs = deadlineField.state === 'value' ? deadlineField.value : undefined;
  const maxTurns = turnsField.state === 'value' ? turnsField.value : undefined;

  const spawn = spawnField.state === 'value' ? spawnField.value : undefined;
  const native = nativeField.state === 'value' ? nativeField.value : undefined;
  const parentEnv = parentEnvField.state === 'value' ? parentEnvField.value : undefined;
  const runCtx = normalizedRunCtx({
    workspace,
    forge: forgeField.value,
    git: gitField.value,
    settings: settingsField.value,
    spawn,
    native,
    parentEnv,
  });
  const forge = forgeField.value as unknown as ForgeClient;
  const git = gitField.value as unknown as GitClient;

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

  if (generation > 0) {
    let resetFn: unknown;
    try {
      resetFn = (git as unknown as Record<string, unknown>).resetToDefaultHead;
    } catch {
      return;
    }
    if (typeof resetFn === 'function') {
      const reset = resetFn as (this: unknown, issue: number, branchName: string) => Promise<unknown>;
      const resetId = `worktree:reset:${issueNumber}:${generation}`;
      if (!inbox.applied(resetId)) {
        if (!inbox.row(resetId)) {
          inbox.append({
            id: resetId,
            kind: 'worktree_reset',
            body: { issue: issueNumber, branch, generation },
          });
        }
        const nextPath = normalizeWorktreePath(await reset.call(git, issueNumber, branch));
        if (!nextPath) return;
        worktreePath = nextPath;
        inbox.markApplied(resetId);
      }
    }
  }

  const implId = implementerStepId(issueNumber, generation);

  if (!skipImplementer) {
    const failsBeforeRun = implementerFailsSinceReset(inbox, issueNumber);
    if (failsBeforeRun >= cap) {
      await blockImplementerAtCap(runCtx, issueNumber, cap, generation);
      return;
    }

    if (!inbox.applied(implId) && (!isPositiveFinite(cycleDeadlineMs) || !isPositiveFinite(maxTurns))) return;

    const issue = await forge.getIssue(issueNumber);
    if (!isUsableIssue(issue)) return;
    if (typeof spawn !== 'function' || !isPresentObject(native) || !hasFunctions(native, ['run'])) return;
    const adapter = createAdapter({
      settings: settingsField.value as unknown as RunContext['settings'],
      native: native as unknown as AdapterNativeRunner,
      spawn: spawn as ProcessSpawn,
      grokCommand: 'grok',
      parentEnv: parentEnv as NodeJS.ProcessEnv | undefined,
    });

    if (!inbox.applied(implId)) {
      if (!isPositiveFinite(cycleDeadlineMs) || !isPositiveFinite(maxTurns)) return;
      if (!inbox.row(implId)) {
        inbox.append({ id: implId, kind: 'implementer', body: { issue: issueNumber, branch } });
      }
      const result = adapterResultOrFailure(await adapter.run({
        role: 'implementer',
        prompt: buildPrompt(issue),
        worktree: worktreePath,
        timeoutMs: cycleDeadlineMs,
        maxTurns,
        write: true,
      }));
      const status = readField(result, 'status');
      if (status.state !== 'value' || status.value !== 'ok') {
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
  // Caps were read once above so a later throwing getter cannot surface here.
  if (!isPositiveFinite(cycleDeadlineMs) || !isPositiveFinite(maxTurns)) return;

  const fixerOutcome = await runFixerForRedHead(runCtx, issueNumber, worktreePath);
  if (fixerOutcome === 'blocked' || fixerOutcome === 'failed') return;

  await runReviewerPullRequest(runCtx, issueNumber);
}
