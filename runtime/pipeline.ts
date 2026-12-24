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

function isSchemaRecord(value: unknown): value is Record<string, unknown> {
  return value != null && typeof value === 'object' && !Array.isArray(value);
}

function readOwn(record: object, key: string): unknown {
  try {
    if (!Object.hasOwn(record, key)) return undefined;
    return (record as Record<string, unknown>)[key];
  } catch {
    return undefined;
  }
}

function ownKeys(record: object): string[] {
  try {
    return Object.keys(record);
  } catch {
    return [];
  }
}

function ownEntries(record: object): Array<[string, unknown]> {
  const entries: Array<[string, unknown]> = [];
  for (const key of ownKeys(record)) {
    entries.push([key, readOwn(record, key)]);
  }
  return entries;
}

function schemaProps(value: unknown): Record<string, unknown> {
  return isSchemaRecord(value) ? value : {};
}

function formatEnumValue(value: unknown): string {
  try {
    const text = JSON.stringify(value);
    if (typeof text === 'string') return text;
  } catch {
    // Symbol, BigInt, circular objects, and throwing toJSON are not JSON-safe.
  }
  if (typeof value === 'bigint') return value.toString();
  if (typeof value === 'symbol') {
    try {
      return value.toString();
    } catch {
      return 'Symbol()';
    }
  }
  if (typeof value === 'function') return '[function]';
  if (typeof value === 'undefined') return 'undefined';
  try {
    return String(value);
  } catch {
    return 'unknown';
  }
}

function schemaTypeText(node: unknown, seen: WeakSet<object> = new WeakSet()): string {
  if (!isSchemaRecord(node) && !Array.isArray(node)) return 'unknown';
  if (seen.has(node)) return 'unknown';
  seen.add(node);
  try {
    const enumerated = readOwn(node, 'enum');
    if (Array.isArray(enumerated)) return enumerated.map((value) => formatEnumValue(value)).join(' | ');
    const anyOf = readOwn(node, 'anyOf');
    if (Array.isArray(anyOf)) return anyOf.map((branch) => schemaTypeText(branch, seen)).join(' | ');
    const type = readOwn(node, 'type');
    if (type === 'array') {
      const items = readOwn(node, 'items');
      const itemText = items != null && typeof items === 'object' ? schemaTypeText(items, seen) : 'unknown';
      return `${itemText}[]`;
    }
    if (type === 'object') {
      const parts = ownEntries(schemaProps(readOwn(node, 'properties'))).map(([key, value]) => `${key}: ${schemaTypeText(value, seen)}`);
      return `{ ${parts.join(', ')} }`;
    }
    return typeof type === 'string' ? type : 'unknown';
  } finally {
    seen.delete(node);
  }
}

function contractKeys(schema: unknown, props: Record<string, unknown>): string[] {
  const required = isSchemaRecord(schema) ? readOwn(schema, 'required') : undefined;
  if (!Array.isArray(required) || required.length === 0) return ownKeys(props);
  if (!required.every((key) => typeof key === 'string' && key.length > 0)) return ownKeys(props);
  return required;
}

export function roleResultContract(schema: unknown = ROLE_RESULT_SCHEMA): string {
  const props = isSchemaRecord(schema) ? schemaProps(readOwn(schema, 'properties')) : {};
  const keys = contractKeys(schema, props);
  const rendered = keys.map((key) => {
    let node: unknown = {};
    try {
      if (Object.hasOwn(props, key)) node = readOwn(props, key);
    } catch {
      node = {};
    }
    return `${key} (${schemaTypeText(node ?? {})})`;
  }).join(', ');
  return `Reply with only a RoleResult JSON object, no prose and no code fence.\nKeys: ${rendered}.`;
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

function readField(record: object, key: string): unknown {
  try {
    return (record as Record<string, unknown>)[key];
  } catch {
    return undefined;
  }
}

function nestedGet(root: unknown, ...keys: string[]): unknown {
  let current = root;
  for (const key of keys) {
    if (current == null || (typeof current !== 'object' && typeof current !== 'function')) return undefined;
    current = readField(current, key);
  }
  return current;
}

function usablePath(value: unknown): string | null {
  if (typeof value !== 'string' || value.includes('\0') || value.trim() === '') return null;
  return value;
}

function validDate(value: unknown): Date | null {
  if (!(value instanceof Date) || !Number.isFinite(value.getTime())) return null;
  return value;
}

function writableStdout(value: unknown): { write: (chunk: string) => unknown } | null {
  if (value == null || (typeof value !== 'object' && typeof value !== 'function')) return null;
  const write = readField(value, 'write');
  return typeof write === 'function' ? value as { write: (chunk: string) => unknown } : null;
}

function pauseThreshold(ctx: RunContext): number {
  const raw = nestedGet(ctx, 'settings', 'limits', 'usagePausePercent');
  return typeof raw === 'number' ? raw : Number.NaN;
}

function assignUsagePaused(ctx: RunContext, paused: boolean): void {
  const current = readField(ctx, 'usagePaused');
  if (current != null && typeof current === 'object') {
    try {
      (current as { value: boolean }).value = paused;
      return;
    } catch {
      // Frozen objects and throwing setters fall back to a fresh record.
    }
  }
  try {
    ctx.usagePaused = { value: paused };
  } catch {
    // A sealed context cannot store the pause flag; the cycle can still finish.
  }
}

function positiveSafeIssue(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

function readClaim(row: unknown): { id: string; issue: unknown } | null {
  if (row == null || typeof row !== 'object') return null;
  const kind = readOwn(row, 'kind');
  const id = readOwn(row, 'id');
  if (kind !== 'claim' || typeof id !== 'string' || id.trim() === '') return null;
  const body = readOwn(row, 'body');
  const issue = body != null && typeof body === 'object' ? readOwn(body, 'issue') : undefined;
  return { id, issue };
}

export function selectClaimIssueNumber(rows: unknown, applied: (id: string) => unknown): number | null {
  if (!Array.isArray(rows) || typeof applied !== 'function') return null;
  for (const row of rows) {
    const claim = readClaim(row);
    if (!claim) continue;
    let isApplied: unknown;
    try {
      isApplied = applied(claim.id);
    } catch {
      continue;
    }
    if (isApplied) continue;
    if (!positiveSafeIssue(claim.issue)) continue;
    return claim.issue;
  }
  return null;
}

export async function runLoop(ctx: RunContext): Promise<number> {
  try {
    await doctor(ctx);
  } catch (err) {
    if (err instanceof ConfigRefusal) return CONFIG_REFUSAL;
    throw err;
  }

  const workspace = usablePath(readField(ctx, 'workspace'));
  const entryPath = usablePath(readField(ctx, 'entryPath'));
  const follow = nestedGet(ctx, 'settings', 'upgrade', 'follow');
  if (follow && workspace && ctx.upgradeHooks && ctx.upgradeForge && entryPath) {
    const releasesRoot = releasesRootForEntry(entryPath);
    const pinnedSha = await resolvePinnedSha(entryPath, releasesRoot);
    const upgradeOutcome = await runUpgradeOneShot({
      workspace,
      entryPath,
      settings: ctx.settings,
      releasesRoot,
      pinnedSha,
      forge: ctx.upgradeForge,
      hooks: ctx.upgradeHooks,
    });
    if (upgradeOutcome === 'upgraded') return UPGRADE_RESTART_EXIT;
  }

  const rawPauseAt = readField(ctx, 'usagePauseAt');
  const pauseAt = validDate(rawPauseAt) ?? new Date();
  const usageCtx = validDate(rawPauseAt)
    ? ctx
    : new Proxy(ctx, {
        get(target, prop, receiver) {
          if (prop === 'usagePauseAt') return pauseAt;
          return Reflect.get(target, prop, receiver);
        },
      });
  const usage = await readWeeklyUsage(usageCtx);
  const threshold = pauseThreshold(ctx);
  const paused = usageShouldPause(usage.percent, threshold);
  assignUsagePaused(ctx, paused);
  if (workspace) {
    syncUsagePauseJournal(workspace, usage.windowKey, paused, usage.percent);
  }

  const pollStats = await poll(ctx);
  const out = writableStdout(readField(ctx, 'stdout')) ?? process.stdout;
  out.write(`${formatPollCycleLine(pauseAt, pollStats.eligibleCount, pollStats.claimedIssue, usage, paused, threshold)}\n`);
  await maybeWriteHeartbeat(ctx, { at: pauseAt, eligibleCount: pollStats.eligibleCount, claimedIssue: pollStats.claimedIssue, usage, paused });

  if (workspace && ctx.forge && ctx.git && ctx.spawn && ctx.native) {
    const inbox = openInbox(workspace);
    let rows: unknown;
    try {
      rows = inbox.rows();
    } catch {
      rows = null;
    }
    const issueNumber = selectClaimIssueNumber(rows, (id) => {
      try {
        return inbox.applied(id);
      } catch {
        return true;
      }
    });
    if (issueNumber != null) {
      await runImplementerPullRequest(ctx, issueNumber);
    }
  }

  return 0;
}
