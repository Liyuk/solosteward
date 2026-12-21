import { maybeWriteHeartbeat } from './heartbeat.ts';
import { openInbox } from './inbox.ts';
import { poll } from './intake.ts';
import {
  releasesRootForEntry,
  resolvePinnedSha,
  runUpgradeOneShot,
  UPGRADE_RESTART_EXIT,
} from './upgrade.ts';
import { doctor } from './pipeline/doctor.ts';
import { runImplementerPullRequest } from './pipeline/pr-implement.ts';
import { ConfigRefusal, CONFIG_REFUSAL, type RoleName, type RunContext } from './pipeline/types.ts';
import { formatPollCycleLine, readWeeklyUsage, syncUsagePauseJournal, usageShouldPause } from './pipeline/usage.ts';

export {
  CONFIG_REFUSAL,
  ConfigRefusal,
  type DoctorDeps,
  type NativeRunner,
  type RoleName,
  type RoleRow,
  type RunContext,
  type Settings,
} from './pipeline/types.ts';
export { isolatedChildEnv, spawnChildEnv } from './pipeline/env.ts';
export {
  describeWeeklyUsageUnknown,
  formatPollCycleLine,
  isoWeekKey,
  parseWeeklyUsagePercent,
  parseWeeklyUsageResetKey,
  readWeeklyUsage,
  readWeeklyUsagePercent,
  usagePauseJournalId,
  usageResumeJournalId,
  usageShouldPause,
  weeklyUsagePauseReason,
  weeklyUsagePauseWindowKey,
  type WeeklyUsageSnapshot,
  type WeeklyUsageUnknownReason,
} from './pipeline/usage.ts';
export { doctor, loadSettings, normalizeSettings } from './pipeline/doctor.ts';
export {
  implementerFailBody,
  implementerRunBody,
  implementerRunId,
  issueBranchName,
  reviewIsTerminal,
  reviewJournalBody,
  reviewJournalId,
  reviewPassesMergeGate,
  runJournalStep,
} from './pipeline/journal.ts';
export { runImplementerPullRequest } from './pipeline/pr-implement.ts';
export { runReviewerPullRequest } from './pipeline/pr-fix-review.ts';
export {
  appendCaptured,
  assertDispatchTarget,
  createAdapter,
  HARNESS_ROWS,
  SHIPPED_HARNESS,
  validateRoleResult,
} from './pipeline/adapter.ts';

const ROLE_RESULT_SCHEMA = {
  type: 'object',
  required: ['runId', 'status', 'verdict', 'head', 'artifacts', 'evidence', 'usage'],
  properties: {
    runId: { type: 'string' },
    status: { enum: ['ok', 'timeout', 'error', 'budget'] },
    verdict: { anyOf: [{ enum: ['pass', 'reject', 'block'] }, { type: 'null' }] },
    head: { anyOf: [{ type: 'string' }, { type: 'null' }] },
    artifacts: { type: 'array', items: { type: 'string' } },
    evidence: { type: 'array', items: { type: 'string' } },
    usage: { anyOf: [{ type: 'null' }, {
      type: 'object',
      required: ['input', 'output', 'parseOk'],
      properties: { input: { type: 'number' }, output: { type: 'number' }, parseOk: { type: 'boolean' } },
    }] },
  },
};

export const roleResultSchema = () => ROLE_RESULT_SCHEMA;

const schemaTypeText = (n: Record<string, unknown>): string =>
  Array.isArray(n.enum) ? n.enum.map((v) => JSON.stringify(v)).join(' | ')
  : Array.isArray(n.anyOf) ? n.anyOf.map((b) => schemaTypeText(b as Record<string, unknown>)).join(' | ')
  : n.type === 'array' ? `${n.items ? schemaTypeText(n.items as Record<string, unknown>) : 'unknown'}[]`
  : n.type === 'object' ? `{ ${Object.entries((n.properties ?? {}) as Record<string, Record<string, unknown>>).map(([k, v]) => `${k}: ${schemaTypeText(v)}`).join(', ')} }`
  : typeof n.type === 'string' ? n.type : 'unknown';

export function roleResultContract(schema: { required?: readonly string[]; properties?: Record<string, Record<string, unknown>> } = ROLE_RESULT_SCHEMA): string {
  const props = schema.properties ?? {};
  const keys = schema.required?.length ? schema.required : Object.keys(props);
  return `Reply with only a RoleResult JSON object, no prose and no code fence.\nKeys: ${keys.map((k) => `${k} (${schemaTypeText(props[k] ?? {})})`).join(', ')}.`;
}
export const ROLE_RESULT_CONTRACT = roleResultContract(ROLE_RESULT_SCHEMA);

const WRITER_TASK = [
  'Implement the issue in the current worktree.',
  'Run the test named on the issue\'s Test: line, and run `node scripts/run-tests.mjs` if it is fast.',
  'Commit all changes on the current branch with an English message.',
  'Do not push. Do not open pull requests.',
  'Then reply with only the RoleResult JSON. Set status to "ok" and set head to the output of `git rev-parse HEAD`.',
].join('\n');

export const ROLE_PROMPTS: Record<RoleName, string> = {
  implementer: `You are the implementer for SoloSteward.\n${WRITER_TASK}\n${ROLE_RESULT_CONTRACT}`,
  reviewer: `You are the reviewer for SoloSteward.\n${ROLE_RESULT_CONTRACT}`,
  fixer: `You are the fixer for SoloSteward.\n${WRITER_TASK}\n${ROLE_RESULT_CONTRACT}`,
};

export async function runLoop(ctx: RunContext): Promise<number> {
  try {
    await doctor(ctx);
  } catch (err) {
    if (err instanceof ConfigRefusal) return CONFIG_REFUSAL;
    throw err;
  }

  if (
    ctx.settings.upgrade.follow
    && ctx.workspace
    && ctx.upgradeHooks
    && ctx.upgradeForge
    && ctx.entryPath
  ) {
    const releasesRoot = releasesRootForEntry(ctx.entryPath);
    const pinnedSha = await resolvePinnedSha(ctx.entryPath, releasesRoot);
    const upgradeOutcome = await runUpgradeOneShot({
      workspace: ctx.workspace,
      entryPath: ctx.entryPath,
      settings: ctx.settings,
      releasesRoot,
      pinnedSha,
      forge: ctx.upgradeForge,
      hooks: ctx.upgradeHooks,
    });
    if (upgradeOutcome === 'upgraded') return UPGRADE_RESTART_EXIT;
  }

  const usage = await readWeeklyUsage(ctx);
  const paused = usageShouldPause(usage.percent, ctx.settings.limits.usagePausePercent);
  const usagePaused = ctx.usagePaused ?? { value: false };
  usagePaused.value = paused;
  ctx.usagePaused = usagePaused;
  if (ctx.workspace) {
    syncUsagePauseJournal(ctx.workspace, usage.windowKey, paused, usage.percent);
  }

  const pollStats = await poll(ctx);
  const pollAt = ctx.usagePauseAt ?? new Date();
  const out = ctx.stdout ?? process.stdout;
  out.write(`${formatPollCycleLine(pollAt, pollStats.eligibleCount, pollStats.claimedIssue, usage, paused, ctx.settings.limits.usagePausePercent)}\n`);
  await maybeWriteHeartbeat(ctx, { at: pollAt, eligibleCount: pollStats.eligibleCount, claimedIssue: pollStats.claimedIssue, usage, paused });

  if (ctx.workspace && ctx.forge && ctx.git && ctx.spawn && ctx.native) {
    const inbox = openInbox(ctx.workspace);
    const claim = inbox
      .rows()
      .find((row) => row.kind === 'claim' && !inbox.applied(row.id));
    const issueNumber = claim?.body?.issue;
    if (typeof issueNumber === 'number') {
      await runImplementerPullRequest(ctx, issueNumber);
    }
  }

  return 0;
}
