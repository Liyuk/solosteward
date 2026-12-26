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
import { deepFreeze, denseItems, isHost, nestedOwn, readOwn, readPollStats, selectClaimIssueNumber, usageReadContext, validDate, writeLine } from './pipeline/guard.ts';

export { selectClaimIssueNumber } from './pipeline/guard.ts';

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

const ROLE_RESULT_SCHEMA = deepFreeze({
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
});

export const roleResultSchema = () => ROLE_RESULT_SCHEMA;

function isSchemaRecord(value: unknown): value is Record<string, unknown> {
  return value != null && typeof value === 'object' && !Array.isArray(value);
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
  try {
    if (seen.has(node)) return 'unknown';
    seen.add(node);
  } catch {
    return 'unknown';
  }
  try {
    const enumerated = readOwn(node, 'enum');
    if (Array.isArray(enumerated)) {
      const items = denseItems(enumerated);
      if (!items) return 'unknown';
      return items.map((value) => formatEnumValue(value)).join(' | ');
    }
    const anyOf = readOwn(node, 'anyOf');
    if (Array.isArray(anyOf)) {
      const branches = denseItems(anyOf);
      if (!branches) return 'unknown';
      return branches.map((branch) => schemaTypeText(branch, seen)).join(' | ');
    }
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
    try {
      seen.delete(node);
    } catch {
      // A hostile WeakSet must not escape schema rendering.
    }
  }
}

function contractKeys(schema: unknown, props: Record<string, unknown>): string[] {
  const required = isSchemaRecord(schema) ? readOwn(schema, 'required') : undefined;
  const items = denseItems(required);
  if (!items || items.length === 0) return ownKeys(props);
  const keys: string[] = [];
  for (const key of items) {
    if (typeof key !== 'string' || key.length === 0) return ownKeys(props);
    keys.push(key);
  }
  return keys;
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

export const ROLE_PROMPTS: Record<RoleName, string> = Object.freeze(Object.assign(Object.create(null), {
  implementer: `You are the implementer for SoloSteward.\n${WRITER_TASK}\n${ROLE_RESULT_CONTRACT}`,
  reviewer: `You are the reviewer for SoloSteward.\n${ROLE_RESULT_CONTRACT}`,
  fixer: `You are the fixer for SoloSteward.\n${WRITER_TASK}\n${ROLE_RESULT_CONTRACT}`,
}));

function usablePath(value: unknown): string | null {
  if (typeof value !== 'string' || value.includes('\0') || value.trim() === '') return null;
  return value;
}

function pauseThreshold(ctx: object): number {
  const raw = nestedOwn(ctx, 'settings', 'limits', 'usagePausePercent');
  return typeof raw === 'number' ? raw : Number.NaN;
}

function assignUsagePaused(ctx: object, paused: boolean): void {
  const current = readOwn(ctx, 'usagePaused');
  if (current != null && typeof current === 'object') {
    try {
      (current as { value: boolean }).value = paused;
      return;
    } catch {
      // Frozen objects and throwing setters fall back to a fresh record.
    }
  }
  try {
    (ctx as { usagePaused?: { value: boolean } }).usagePaused = { value: paused };
  } catch {
    // A sealed context cannot store the pause flag; the cycle can still finish.
  }
}

export async function runLoop(ctx: RunContext): Promise<number> {
  if (!isHost(ctx)) return CONFIG_REFUSAL;
  try {
    await doctor(ctx);
  } catch (err) {
    if (err instanceof ConfigRefusal) return CONFIG_REFUSAL;
    if (err instanceof TypeError) return CONFIG_REFUSAL;
    throw err;
  }

  const workspace = usablePath(readOwn(ctx, 'workspace'));
  const entryPath = usablePath(readOwn(ctx, 'entryPath'));
  const follow = nestedOwn(ctx, 'settings', 'upgrade', 'follow');
  const upgradeHooks = readOwn(ctx, 'upgradeHooks');
  const upgradeForge = readOwn(ctx, 'upgradeForge');
  const settings = readOwn(ctx, 'settings');
  if (follow && workspace && upgradeHooks && upgradeForge && entryPath) {
    let upgradeOutcome: unknown = 'skipped';
    try {
      const releasesRoot = releasesRootForEntry(entryPath);
      const pinnedSha = await resolvePinnedSha(entryPath, releasesRoot);
      upgradeOutcome = await runUpgradeOneShot({
        workspace,
        entryPath,
        settings,
        releasesRoot,
        pinnedSha,
        forge: upgradeForge,
        hooks: upgradeHooks,
      });
    } catch (err) {
      if (!(err instanceof TypeError)) throw err;
    }
    if (upgradeOutcome === 'upgraded') return UPGRADE_RESTART_EXIT;
  }

  const rawPauseAt = readOwn(ctx, 'usagePauseAt');
  const pauseAt = validDate(rawPauseAt) ?? new Date();
  const usageCtx = usageReadContext(ctx, pauseAt, rawPauseAt);
  let usage: Awaited<ReturnType<typeof readWeeklyUsage>>;
  try {
    usage = await readWeeklyUsage(usageCtx as RunContext);
  } catch (err) {
    if (!(err instanceof TypeError)) throw err;
    usage = { percent: null, windowKey: '0000-W00' };
  }
  const threshold = pauseThreshold(ctx);
  const paused = usageShouldPause(usage.percent, threshold);
  assignUsagePaused(ctx, paused);
  if (workspace) {
    try {
      syncUsagePauseJournal(workspace, usage.windowKey, paused, usage.percent);
    } catch (err) {
      if (!(err instanceof TypeError)) throw err;
    }
  }

  let pollStats: unknown = null;
  try {
    pollStats = await poll(ctx);
  } catch (err) {
    if (!(err instanceof TypeError)) throw err;
  }
  const cycle = readPollStats(pollStats);
  let line = '';
  try {
    line = `${formatPollCycleLine(
      pauseAt,
      cycle.eligibleCount as number,
      cycle.claimedIssue as number | null,
      usage,
      paused,
      threshold,
    )}\n`;
  } catch (err) {
    if (!(err instanceof TypeError)) throw err;
  }
  if (line) writeLine(readOwn(ctx, 'stdout'), line);
  try {
    await maybeWriteHeartbeat(ctx, {
      at: pauseAt,
      eligibleCount: cycle.eligibleCount as number,
      claimedIssue: cycle.claimedIssue as number | null,
      usage,
      paused,
    });
  } catch (err) {
    if (!(err instanceof TypeError)) throw err;
  }

  const forge = readOwn(ctx, 'forge');
  const git = readOwn(ctx, 'git');
  const spawn = readOwn(ctx, 'spawn');
  const native = readOwn(ctx, 'native');
  if (workspace && forge && git && spawn && native) {
    let inbox: ReturnType<typeof openInbox> | null = null;
    try {
      inbox = openInbox(workspace);
    } catch (err) {
      if (!(err instanceof TypeError)) throw err;
    }
    if (inbox) {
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
  }

  return 0;
}
