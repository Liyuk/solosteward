import { openInbox, type InboxRow } from '../inbox.ts';
import {
  buildPrompt,
  INBOX_KIND,
  pollMergeRequiredCheckNames,
  type ForgeIssue,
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
type AnyFn = (...args: unknown[]) => unknown;
type OwnRead = { present: boolean; value: unknown; threw: boolean };
type CallableRead = { fn: AnyFn | null; threw: boolean };
type Ready = {
  ctx: object;
  issueNumber: number;
  workspace: string;
  forge: object;
  git: object;
  settings: object;
  limits: object;
};

const FAILING_CHECK_CONCLUSIONS = new Set(['failure', 'timed_out']);
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;

function isDataObject(value: unknown): value is object {
  if (typeof value !== 'object' || value === null) return false;
  try {
    return !Array.isArray(value);
  } catch {
    return false;
  }
}

/** Plain objects and `Object.create(null)` dictionaries. Arrays and class instances are not. */
function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (!isDataObject(value)) return false;
  try {
    const proto = Object.getPrototypeOf(value);
    return proto === Object.prototype || proto === null;
  } catch {
    return false;
  }
}

function isPositiveSafeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

function isPositiveFinite(value: unknown): value is number {
  return isFiniteNumber(value) && value > 0;
}

function isArray(value: unknown): value is object {
  try {
    return Array.isArray(value);
  } catch {
    return false;
  }
}

function isArrayIndex(key: string): boolean {
  const index = Number(key);
  return key.length > 0
    && key.length <= 10
    && Number.isInteger(index)
    && index >= 0
    && index < 2 ** 32 - 1
    && String(index) === key;
}

/** Present indexes only, so a sparse array cannot force a walk of every hole. */
function arrayIndexes(rows: object): string[] {
  try {
    return Object.getOwnPropertyNames(rows).filter(isArrayIndex).sort((a, b) => Number(a) - Number(b));
  } catch {
    return [];
  }
}

function ownItems(value: unknown): unknown[] {
  if (!isArray(value)) return [];
  const out: unknown[] = [];
  for (const index of arrayIndexes(value)) {
    const read = readOwn(value, index);
    if (!read.present || read.threw) continue;
    out.push(read.value);
  }
  return out;
}

/** Own data only. Inherited keys and throwing getters are missing, never an unhandled TypeError. */
function readOwn(record: object, key: string): OwnRead {
  try {
    if (!Object.hasOwn(record, key)) return { present: false, value: undefined, threw: false };
  } catch {
    return { present: false, value: undefined, threw: true };
  }
  try {
    return { present: true, value: (record as Record<string, unknown>)[key], threw: false };
  } catch {
    return { present: true, value: undefined, threw: true };
  }
}

function ownValue(record: object, key: string): unknown {
  const read = readOwn(record, key);
  return read.present && !read.threw ? read.value : undefined;
}

/** Inherited methods stay visible. A throwing getter is absent. */
function readCallable(record: object, key: string): CallableRead {
  try {
    const value = (record as Record<string, unknown>)[key];
    return typeof value === 'function' ? { fn: value as AnyFn, threw: false } : { fn: null, threw: false };
  } catch {
    return { fn: null, threw: true };
  }
}

function usablePath(value: unknown): string {
  if (typeof value !== 'string') return '';
  try {
    if (value.includes('\0')) return '';
    return value.trim();
  } catch {
    return '';
  }
}

function usableHead(value: unknown): string {
  if (typeof value !== 'string') return '';
  try {
    if (value.includes('\0')) return '';
    const trimmed = value.trim();
    if (!trimmed || CONTROL_CHAR_RE.test(trimmed)) return '';
    return trimmed;
  } catch {
    return '';
  }
}

function usableRunId(value: unknown): string {
  if (typeof value !== 'string') return '';
  try {
    if (value.includes('\0')) return '';
    return value.trim();
  } catch {
    return '';
  }
}

/** Non-finite, non-integer, inherited, or unreadable caps must not loop forever or block immediately. */
function normalizeAttemptCap(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || !Number.isInteger(value) || value < 1) {
    return DEFAULT_IMPLEMENTER_ATTEMPTS;
  }
  return value;
}

function jsonUsage(value: unknown): RoleResult['usage'] {
  if (value == null || !isPlainObject(value)) return null;
  try {
    const cloned = JSON.parse(JSON.stringify(value)) as unknown;
    return isPlainObject(cloned) ? cloned as unknown as RoleResult['usage'] : null;
  } catch {
    return null;
  }
}

function asRoleResult(value: unknown): RoleResult {
  const result: RoleResult & { detail?: string } = {
    runId: '',
    status: 'error',
    verdict: null,
    head: null,
    artifacts: [],
    evidence: [],
    usage: null,
  };
  if (!isDataObject(value)) return result;
  const status = ownValue(value, 'status');
  const verdict = ownValue(value, 'verdict');
  const head = ownValue(value, 'head');
  const runId = ownValue(value, 'runId');
  const detail = ownValue(value, 'detail');
  if (typeof status === 'string') result.status = status as RoleResult['status'];
  if (verdict === null || typeof verdict === 'string') result.verdict = verdict as RoleResult['verdict'];
  if (typeof head === 'string') result.head = head;
  if (typeof runId === 'string') result.runId = runId;
  result.usage = jsonUsage(ownValue(value, 'usage'));
  if (typeof detail === 'string' && detail.trim().length > 0) result.detail = detail;
  return result;
}

function prepare(ctx: unknown, issueNumber: unknown): Ready | undefined {
  if (!isPlainObject(ctx) || !isPositiveSafeInteger(issueNumber)) return undefined;
  const workspaceRead = readOwn(ctx, 'workspace');
  if (workspaceRead.threw) return undefined;
  const workspace = usablePath(workspaceRead.value);
  if (!workspace) return undefined;
  const forge = readOwn(ctx, 'forge');
  const git = readOwn(ctx, 'git');
  const settings = readOwn(ctx, 'settings');
  if (forge.threw || git.threw || settings.threw) return undefined;
  if (!isDataObject(forge.value) || !isDataObject(git.value) || !isDataObject(settings.value)) return undefined;
  const limits = readOwn(settings.value, 'limits');
  if (limits.threw || !isDataObject(limits.value)) return undefined;
  return {
    ctx,
    issueNumber,
    workspace,
    forge: forge.value,
    git: git.value,
    settings: settings.value,
    limits: limits.value,
  };
}

function loadInbox(workspace: string): InboxHandle | undefined {
  let inbox: unknown;
  try {
    inbox = openInbox(workspace);
  } catch (err) {
    if (err instanceof TypeError) return undefined;
    throw err;
  }
  if (!isDataObject(inbox)) return undefined;
  for (const name of ['rows', 'row', 'append', 'applied'] as const) {
    const method = readCallable(inbox, name);
    if (method.threw || !method.fn) return undefined;
  }
  return inbox as InboxHandle;
}

function listedRows(inbox: InboxHandle): unknown {
  if (!isDataObject(inbox)) return [];
  const rows = readCallable(inbox, 'rows');
  if (rows.threw || !rows.fn) return [];
  try {
    return rows.fn.call(inbox);
  } catch (err) {
    if (err instanceof TypeError) return [];
    throw err;
  }
}

export function collectFixerRows(listed: unknown, issueNumber: number): InboxRow[] {
  if (!isPositiveSafeInteger(issueNumber)) return [];
  const rows: InboxRow[] = [];
  for (const row of ownItems(listed)) {
    if (!isDataObject(row)) continue;
    const id = ownValue(row, 'id');
    const kind = ownValue(row, 'kind');
    const body = ownValue(row, 'body');
    if (typeof id !== 'string' || typeof kind !== 'string' || !isDataObject(body)) continue;
    if (ownValue(body, 'issue') !== issueNumber) continue;
    if (kind !== INBOX_KIND.fixerRun && kind !== INBOX_KIND.fixerFail) continue;
    rows.push({ id, kind, body: body as Record<string, unknown> });
  }
  return rows;
}

function pendingFixerHead(rows: readonly InboxRow[]): string {
  for (let i = rows.length - 1; i >= 0; i -= 1) {
    const row = rows[i];
    if (!isDataObject(row) || ownValue(row, 'kind') !== INBOX_KIND.fixerRun) continue;
    const body = ownValue(row, 'body');
    if (!isDataObject(body)) continue;
    const head = usableHead(ownValue(body, 'head'));
    if (head) return head;
  }
  return '';
}

function failingChecks(checkRuns: unknown, required: readonly string[]): HeadCheck[] {
  const failing: HeadCheck[] = [];
  for (const check of ownItems(checkRuns)) {
    if (!isDataObject(check)) continue;
    const name = ownValue(check, 'name');
    const status = ownValue(check, 'status');
    const conclusion = ownValue(check, 'conclusion');
    const runId = ownValue(check, 'runId');
    if (typeof name !== 'string' || !required.includes(name)) continue;
    if (status !== 'completed' || typeof conclusion !== 'string') continue;
    if (!FAILING_CHECK_CONCLUSIONS.has(conclusion)) continue;
    const copied: HeadCheck = { name, status, conclusion };
    if (typeof runId === 'string') copied.runId = runId;
    failing.push(copied);
  }
  return failing;
}

function adapterReady(ctx: object, settings: object, role: string): boolean {
  const spawn = readOwn(ctx, 'spawn');
  const native = readOwn(ctx, 'native');
  if (spawn.threw || typeof spawn.value !== 'function') return false;
  if (native.threw || !isDataObject(native.value)) return false;
  const run = readCallable(native.value, 'run');
  if (run.threw || !run.fn) return false;
  const roles = readOwn(settings, 'roles');
  if (roles.threw || !isDataObject(roles.value)) return false;
  const row = readOwn(roles.value, role);
  if (row.threw || !isDataObject(row.value)) return false;
  const mode = readOwn(row.value, 'mode');
  if (mode.threw || (mode.value !== 'native' && mode.value !== 'dispatch')) return false;
  if (mode.value === 'dispatch') {
    const merge = readOwn(settings, 'merge');
    if (merge.threw) return false;
  }
  return true;
}

function parentEnvOf(ctx: object): object | undefined {
  const read = readOwn(ctx, 'parentEnv');
  if (!read.present || read.threw || !isDataObject(read.value)) return undefined;
  return read.value;
}

function adapterDeps(ctx: object, settings: object): {
  settings: object;
  native: AdapterNativeRunner;
  spawn: ProcessSpawn;
  parentEnv: object | undefined;
} | undefined {
  if (!isDataObject(ctx) || !isDataObject(settings)) return undefined;
  const spawn = readOwn(ctx, 'spawn');
  const native = readOwn(ctx, 'native');
  if (spawn.threw || typeof spawn.value !== 'function') return undefined;
  if (native.threw || !isDataObject(native.value) || !readCallable(native.value, 'run').fn) return undefined;
  return {
    settings,
    native: native.value as AdapterNativeRunner,
    spawn: spawn.value as ProcessSpawn,
    parentEnv: parentEnvOf(ctx),
  };
}

function headFromPr(pr: unknown): string {
  if (!isDataObject(pr)) return '';
  const read = readOwn(pr, 'headSha');
  if (!read.present || read.threw) return '';
  return usableHead(read.value);
}

function runLimits(limits: object, timeoutKey: 'cycleDeadlineMs' | 'reviewTimeoutMs'): { timeoutMs: number; maxTurns: number } | undefined {
  const timeout = readOwn(limits, timeoutKey);
  const maxTurns = readOwn(limits, 'maxTurns');
  if (timeout.threw || maxTurns.threw) return undefined;
  if (!isPositiveFinite(timeout.value) || !isFiniteNumber(maxTurns.value)) return undefined;
  return { timeoutMs: timeout.value, maxTurns: maxTurns.value };
}

async function pushRecordedHead(
  inbox: InboxHandle,
  git: object,
  issueNumber: number,
  branch: string,
  worktreePath: string,
  head: string,
): Promise<boolean> {
  const cleanHead = usableHead(head);
  const cleanWorktree = usablePath(worktreePath);
  if (!cleanHead || !cleanWorktree || !isPositiveSafeInteger(issueNumber)) return false;
  if (!isDataObject(git)) return false;
  const push = readCallable(git, 'pushBranch');
  if (push.threw || !push.fn) return false;
  await runJournalStep(
    inbox,
    { id: `push:${branch}:${cleanHead}`, kind: 'push', body: { branch, issue: issueNumber, head: cleanHead } },
    () => push.fn!.call(git, branch, cleanWorktree) as Promise<void>,
  );
  return true;
}

async function blockIfPossible(
  ctx: object,
  issueNumber: number,
  blockId: string,
  kind: string,
  body: Record<string, unknown>,
  comment: string,
): Promise<void> {
  if (!isDataObject(ctx)) return;
  const workspace = usablePath(ownValue(ctx, 'workspace'));
  const forgeRead = readOwn(ctx, 'forge');
  if (!workspace || forgeRead.threw || !isDataObject(forgeRead.value)) return;
  const forge = forgeRead.value;
  const addComment = readCallable(forge, 'addComment');
  if (addComment.threw || !addComment.fn) return;
  const addLabels = readCallable(forge, 'addLabels');
  if (addLabels.threw) {
    const commentFn = addComment.fn;
    await blockLabeled(
      {
        workspace,
        forge: { addComment: (...args: unknown[]) => commentFn.call(forge, ...args) },
      } as RunContext,
      issueNumber,
      blockId,
      kind,
      body,
      comment,
    );
    return;
  }
  await blockLabeled({ workspace, forge } as RunContext, issueNumber, blockId, kind, body, comment);
}

async function failingLogs(forge: object, failing: readonly HeadCheck[]): Promise<string[]> {
  const getLog = readCallable(forge, 'getFailedCheckLog');
  if (getLog.threw || !getLog.fn) return [];
  const logs: string[] = [];
  for (const check of failing) {
    const runId = usableRunId(check.runId);
    if (!runId) continue;
    try {
      const excerpt = clipRedacted(await getLog.fn.call(forge, runId));
      if (excerpt) logs.push(`Check ${check.name} log:\n${excerpt}`);
    } catch { /* the check name is still in the prompt */ }
  }
  return logs;
}

export async function runFixerForRedHead(
  ctx: RunContext,
  issueNumber: number,
  worktreePath: string,
): Promise<'fixed' | 'blocked' | 'failed' | 'skipped'> {
  const ready = prepare(ctx, issueNumber);
  if (!ready) return 'skipped';
  const worktree = usablePath(worktreePath);
  if (!worktree) return 'skipped';
  const findPr = readCallable(ready.forge, 'findPullRequestForBranch');
  const listChecks = readCallable(ready.forge, 'listCheckRuns');
  if (findPr.threw || !findPr.fn || listChecks.threw || !listChecks.fn) return 'skipped';

  const branch = issueBranchName(ready.issueNumber);
  const head = headFromPr(await findPr.fn.call(ready.forge, branch));
  if (!head) return 'skipped';
  const inbox = loadInbox(ready.workspace);
  if (!inbox) return 'skipped';
  const fixerRows = collectFixerRows(listedRows(inbox), ready.issueNumber);
  const pendingHead = pendingFixerHead(fixerRows);
  if (pendingHead && !inbox.applied(`push:${branch}:${pendingHead}`)) {
    const pushed = await pushRecordedHead(inbox, ready.git, ready.issueNumber, branch, worktree, pendingHead);
    return pushed ? 'fixed' : 'skipped';
  }
  const required = pollMergeRequiredCheckNames(ready.settings);
  const failing = failingChecks(await listChecks.fn.call(ready.forge, head), required);
  if (!failing.length) return 'skipped';
  const rounds = readOwn(ready.limits, 'acceptanceRounds');
  const cap = normalizeAttemptCap(rounds.threw ? undefined : rounds.value);
  const blockId = `block:fixer:${ready.issueNumber}`;
  if (fixerRows.length >= cap || inbox.row(blockId)) {
    await blockIfPossible(
      ready.ctx,
      ready.issueNumber,
      blockId,
      'fixer_blocked',
      { issue: ready.issueNumber, cap },
      FIXER_BLOCK_COMMENT,
    );
    return 'blocked';
  }
  const getIssue = readCallable(ready.forge, 'getIssue');
  if (getIssue.threw || !getIssue.fn) return 'skipped';
  const issue = await getIssue.fn.call(ready.forge, ready.issueNumber);
  if (!issue) return 'skipped';
  const checkout = readCallable(ready.git, 'checkoutHead');
  if (checkout.threw || !checkout.fn || !adapterReady(ready.ctx, ready.settings, 'fixer')) return 'skipped';
  const limits = runLimits(ready.limits, 'cycleDeadlineMs');
  if (!limits) return 'skipped';
  const logs = await failingLogs(ready.forge, failing);
  const prompt = [
    `Required checks failed on branch ${branch} at head ${head}: ${failing.map((check) => check.name).join(', ')}.`,
    'Fix the failures in the current worktree.',
    ...logs,
    buildPrompt(issue as ForgeIssue),
  ].join('\n\n');
  const deps = adapterDeps(ready.ctx, ready.settings);
  if (!deps) return 'skipped';
  await checkout.fn.call(ready.git, worktree, head);
  const result = asRoleResult(await createAdapter({
    settings: deps.settings as RunContext['settings'],
    native: deps.native,
    spawn: deps.spawn,
    grokCommand: 'grok',
    parentEnv: deps.parentEnv as NodeJS.ProcessEnv | undefined,
  }).run({
    role: 'fixer',
    prompt,
    worktree,
    timeoutMs: limits.timeoutMs,
    maxTurns: limits.maxTurns,
    write: true,
  }));
  const n = fixerRows.length + 1;
  if (result.status !== 'ok') {
    inbox.append({
      id: `fixer:fail:${ready.issueNumber}:${n}`,
      kind: INBOX_KIND.fixerFail,
      body: { ...implementerFailBody(ready.issueNumber, result), head },
    });
    if (n >= cap) {
      await blockIfPossible(
        ready.ctx,
        ready.issueNumber,
        blockId,
        'fixer_blocked',
        { issue: ready.issueNumber, cap },
        FIXER_BLOCK_COMMENT,
      );
    }
    return 'failed';
  }
  const nextHead = usableHead(result.head);
  inbox.append({
    id: `fixer:run:${ready.issueNumber}:${n}`,
    kind: INBOX_KIND.fixerRun,
    body: { issue: ready.issueNumber, head: nextHead || null, runId: result.runId, usage: result.usage },
  });
  if (nextHead) {
    await pushRecordedHead(inbox, ready.git, ready.issueNumber, branch, worktree, nextHead);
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
  const ready = prepare(ctx, issueNumber);
  if (!ready) return;
  const findPr = readCallable(ready.forge, 'findPullRequestForBranch');
  const getIssue = readCallable(ready.forge, 'getIssue');
  const ensure = readCallable(ready.git, 'ensureWorktree');
  const checkout = readCallable(ready.git, 'checkoutHead');
  if (findPr.threw || !findPr.fn || getIssue.threw || !getIssue.fn) return;
  if (ensure.threw || !ensure.fn || checkout.threw || !checkout.fn) return;

  const branch = issueBranchName(ready.issueNumber);
  const head = headFromPr(await findPr.fn.call(ready.forge, branch));
  if (!head) return;

  const inbox = loadInbox(ready.workspace);
  if (!inbox) return;
  const reviewId = reviewJournalId(head);
  if (reviewIsTerminal(inbox.row(reviewId))) return;

  const issue = await getIssue.fn.call(ready.forge, ready.issueNumber);
  if (!isDataObject(issue)) return;

  const attempts = readOwn(ready.limits, 'implementerAttempts');
  const cap = normalizeAttemptCap(attempts.threw ? undefined : attempts.value);
  const reviewBlock = `block:review:${head}`;
  if (reviewFailCount(inbox, head) >= cap || inbox.row(reviewBlock)) {
    await blockIfPossible(
      ready.ctx,
      ready.issueNumber,
      reviewBlock,
      'review_blocked',
      { issue: ready.issueNumber, head, cap },
      REVIEW_BLOCK_COMMENT,
    );
    return;
  }

  if (!adapterReady(ready.ctx, ready.settings, 'reviewer')) return;
  const limits = runLimits(ready.limits, 'reviewTimeoutMs');
  if (!limits) return;
  const ensured = await ensure.fn.call(ready.git, ready.issueNumber, branch);
  const worktreePath = usablePath(ensured);
  if (!worktreePath) return;
  const deps = adapterDeps(ready.ctx, ready.settings);
  if (!deps) return;
  await checkout.fn.call(ready.git, worktreePath, head);
  const result = asRoleResult(await createAdapter({
    settings: deps.settings as RunContext['settings'],
    native: deps.native,
    spawn: deps.spawn,
    grokCommand: 'grok',
    parentEnv: deps.parentEnv as NodeJS.ProcessEnv | undefined,
  }).run({
    role: 'reviewer',
    prompt: buildReviewPrompt(issue as ForgeIssue, { branch, head }),
    worktree: worktreePath,
    timeoutMs: limits.timeoutMs,
    maxTurns: limits.maxTurns,
    write: false,
  }));

  const body = reviewJournalBody(
    ready.issueNumber,
    { branch, head },
    result,
    implementerRunId(inbox, ready.issueNumber),
  );

  if (!reviewIsTerminal({ id: reviewId, kind: INBOX_KIND.review, body } as InboxRow)) {
    const prior = reviewFailCount(inbox, head);
    inbox.append({
      id: `review:fail:${head}:${prior + 1}`,
      kind: INBOX_KIND.reviewFail,
      body: { ...implementerFailBody(ready.issueNumber, result), head },
    });
    if (prior + 1 >= cap) {
      await blockIfPossible(
        ready.ctx,
        ready.issueNumber,
        reviewBlock,
        'review_blocked',
        { issue: ready.issueNumber, head, cap },
        REVIEW_BLOCK_COMMENT,
      );
    }
    return;
  }
  if (!inbox.row(reviewId)) {
    inbox.append({ id: reviewId, kind: INBOX_KIND.review, body });
  }
}
