/** Poll GitHub for admissible work and claim one admitted issue when usage allows. */
import { createHash } from 'node:crypto';
import { posix } from 'node:path';

import type { Settings } from './pipeline.ts';
import { hasActiveClaim, openInbox, type InboxRow } from './inbox.ts';

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  try {
    const proto = Object.getPrototypeOf(value);
    return proto === Object.prototype || proto === null;
  } catch {
    return false;
  }
}

function isHost(value: unknown): value is object {
  return typeof value === 'object' && value !== null;
}

/** Own data only. Inherited keys and throwing getters are missing, never an unhandled TypeError. */
function readOwn(record: object, key: string): unknown {
  try {
    if (!Object.hasOwn(record, key)) return undefined;
    return (record as Record<string, unknown>)[key];
  } catch {
    return undefined;
  }
}

/** Inherited methods stay visible. A throwing getter is absent. */
function readCallable(record: object, key: string): ((...args: unknown[]) => unknown) | null {
  try {
    const value = (record as Record<string, unknown>)[key];
    return typeof value === 'function' ? value as (...args: unknown[]) => unknown : null;
  } catch {
    return null;
  }
}

function assignHookValue(hook: object, value: unknown): void {
  try { (hook as { value: unknown }).value = value; } catch { /* throwing setter */ }
}

function nonEmptyCheckName(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function isArrayIndex(key: string): boolean {
  if (key.length === 0 || key.length > 10) return false;
  const index = Number(key);
  return Number.isInteger(index) && index >= 0 && index < 2 ** 32 - 1 && String(index) === key;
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
  if (!Array.isArray(value)) return [];
  return arrayIndexes(value).map((index) => readOwn(value, index));
}

function arrayLength(rows: readonly unknown[]): number | null {
  try {
    const length = (rows as { length: unknown }).length;
    return typeof length === 'number' && Number.isInteger(length) && length >= 0 && length < 2 ** 32 ? length : null;
  } catch {
    return null;
  }
}

/** Inbox row kinds the v2 pipeline writes; exams and usage caps read these strings. */
export const INBOX_KIND = Object.freeze(Object.assign(Object.create(null), {
  implementerRun: 'implementer_run',
  implementerFail: 'implementer_fail',
  review: 'review',
  reviewFail: 'review_fail',
  fixerRun: 'fixer_run',
  fixerFail: 'fixer_fail',
  restartBudgetExhaustion: 'restart_budget_exhaustion',
})) as {
  readonly implementerRun: 'implementer_run';
  readonly implementerFail: 'implementer_fail';
  readonly review: 'review';
  readonly reviewFail: 'review_fail';
  readonly fixerRun: 'fixer_run';
  readonly fixerFail: 'fixer_fail';
  readonly restartBudgetExhaustion: 'restart_budget_exhaustion';
};

const USAGE_INBOX_KINDS = new Set<string>([
  INBOX_KIND.implementerRun,
  INBOX_KIND.implementerFail,
  INBOX_KIND.review,
  INBOX_KIND.reviewFail,
  INBOX_KIND.fixerRun,
  INBOX_KIND.fixerFail,
]);

export type DefaultBranchCheck = {
  name: string;
  status: 'queued' | 'in_progress' | 'completed';
  conclusion: 'success' | 'failure' | 'cancelled' | 'skipped' | 'timed_out' | null;
  runId?: string;
};

type CheckRun = { name: string; status: string | undefined; conclusion: string | undefined };

export function pollMergeRequiredCheckNames(settings: Settings | unknown): string[] {
  const names: string[] = [];
  if (!isPlainObject(settings)) return names;
  const merge = readOwn(settings, 'merge');
  for (const name of ownItems(isPlainObject(merge) ? readOwn(merge, 'requiredChecks') : undefined)) {
    if (nonEmptyCheckName(name)) names.push(name);
  }
  const e2e = readOwn(settings, 'e2e');
  const checkName = isPlainObject(e2e) ? readOwn(e2e, 'checkName') : undefined;
  if (nonEmptyCheckName(checkName) && !names.includes(checkName)) names.push(checkName);
  return names;
}

function usableChecks(checks: readonly unknown[]): CheckRun[] {
  const runs: CheckRun[] = [];
  for (const check of ownItems(checks)) {
    if (!isPlainObject(check)) continue;
    const name = readOwn(check, 'name');
    if (typeof name !== 'string') continue;
    const status = readOwn(check, 'status');
    const conclusion = readOwn(check, 'conclusion');
    runs.push({
      name,
      status: typeof status === 'string' ? status : undefined,
      conclusion: typeof conclusion === 'string' ? conclusion : undefined,
    });
  }
  return runs;
}

function requiredChecksAllGreen(checks: readonly CheckRun[], required: readonly unknown[]): boolean {
  const byName = new Map<unknown, CheckRun>(checks.map((check) => [check.name, check]));
  for (const name of required) {
    const run = byName.get(name);
    if (!run || run.status !== 'completed' || run.conclusion !== 'success') return false;
  }
  for (const run of checks) {
    if (required.includes(run.name)) continue;
    if (run.status === 'completed' && (run.conclusion === 'failure' || run.conclusion === 'timed_out')) return false;
  }
  return true;
}

export type DefaultBranchPhase = 'green' | 'pending' | 'red';

export function defaultBranchPhase(checks: DefaultBranchCheck[], required: readonly string[]): DefaultBranchPhase {
  if (!Array.isArray(checks) || !Array.isArray(required)) return 'pending';
  const runs = usableChecks(checks);
  const names = ownItems(required);
  if (requiredChecksAllGreen(runs, names)) return 'green';
  const byName = new Map<unknown, CheckRun>(runs.map((check) => [check.name, check]));
  for (const name of names) {
    const run = byName.get(name);
    if (!run || run.status === 'queued' || run.status === 'in_progress' || run.status !== 'completed') return 'pending';
  }
  for (const name of names) {
    const run = byName.get(name);
    if (!run) return 'pending';
    if (run.conclusion === 'failure' || run.conclusion === 'timed_out') return 'red';
  }
  for (const run of runs) {
    if (names.includes(run.name)) continue;
    if (run.status === 'completed' && (run.conclusion === 'failure' || run.conclusion === 'timed_out')) return 'red';
  }
  return 'pending';
}

export interface PollHook {
  polled?: { value: boolean };
  usagePaused?: { value: boolean };
  claimIssue?: { value: number | null };
}

export interface ForgeIssue {
  number: number;
  body: string;
  labels: readonly string[];
}

export interface ForgeClient {
  listOpenIssues(): Promise<ForgeIssue[]>;
  getIssue(number: number): Promise<ForgeIssue | null>;
  addComment(number: number, body: string): Promise<void>;
  findPullRequestForBranch(branch: string): Promise<{ number: number; headSha: string } | null>;
  createPullRequest(input: { branch: string; title: string; body: string }): Promise<{ number: number }>;
  listDefaultBranchCheckRuns?(): Promise<DefaultBranchCheck[]>;
  updateIssueBody?(number: number, body: string): Promise<void>;
}

export interface GitClient {
  ensureWorktree(issue: number, branch: string): Promise<string>;
  pushBranch(branch: string, worktree: string): Promise<void>;
  checkoutHead(worktree: string, head: string): Promise<void>;
  resetToDefaultHead?(issue: number, branch: string): Promise<string>;
}

export type PollCycleStats = { eligibleCount: number; claimedIssue: number | null };

export type PollContext = PollHook & {
  workspace?: string;
  settings?: Settings;
  forge?: ForgeClient;
};

const REFUSE_MISSING_TEST =
  'SoloSteward refused this issue: the body must include a `Test:` line with a repository-relative test path.';

export function issueLabels(issue: ForgeIssue): string[] {
  if (!isPlainObject(issue)) return [];
  return ownItems(readOwn(issue, 'labels')).filter((label): label is string => typeof label === 'string');
}

export function issueHasLabel(issue: ForgeIssue, name: string): boolean {
  return typeof name === 'string' && issueLabels(issue).includes(name);
}

function issueHasTag(issue: ForgeIssue, tag: string): boolean {
  return issueHasLabel(issue, `ss:${tag}`) || issueHasLabel(issue, `rt:${tag}`);
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function bodyHasField(body: string, field: string): boolean {
  if (typeof body !== 'string' || typeof field !== 'string') return false;
  const trimmed = field.trim();
  const name = (trimmed.endsWith(':') ? trimmed.slice(0, -1) : trimmed).trim();
  if (!name) return false;
  return new RegExp(`^${escapeRegExp(name)}\\s*:`, 'mi').test(body);
}

export function parseRequirementNumber(body: string): number | null {
  if (typeof body !== 'string') return null;
  const match = body.match(/^Requirement:\s*#(\d+)\s*$/im);
  if (!match) return null;
  const num = Number(match[1]);
  return Number.isSafeInteger(num) && num > 0 ? num : null;
}

export function parseTestField(body: string): string | null {
  if (typeof body !== 'string') return null;
  const match = stripHtmlComments(body).match(/^Test:\s*(.+)$/im);
  const value = match?.[1]?.trim();
  return value || null;
}

export function isAdmittedChild(issue: ForgeIssue, parent: ForgeIssue | null): boolean {
  if (!isPlainObject(issue)) return false;
  const body = stripHtmlComments(readOwn(issue, 'body') as string);
  if (!issueHasTag(issue, 'go')) return false;
  if (issueHasTag(issue, 'hold') || issueHasTag(issue, 'ask') || issueHasTag(issue, 'blocked')) return false;
  if (!bodyHasField(body, 'Requirement:') || !bodyHasField(body, 'Expected:') || !bodyHasField(body, 'Test:')) return false;
  const parentNum = parseRequirementNumber(body);
  if (parentNum == null || !isPlainObject(parent) || readOwn(parent, 'number') !== parentNum) return false;
  return issueHasTag(parent, 'requirement');
}

function inboxRows(inbox: unknown): readonly unknown[] | null {
  if (!isHost(inbox)) return null;
  const rowsFn = readCallable(inbox, 'rows');
  if (!rowsFn) return null;
  const listed = rowsFn.call(inbox);
  return Array.isArray(listed) ? listed : null;
}

function presentEntries(rows: readonly unknown[]): { index: number; row: unknown }[] {
  return arrayIndexes(rows).map((index) => ({ index: Number(index), row: readOwn(rows, index) }));
}

function rowBody(row: unknown): Record<string, unknown> | null {
  if (!isPlainObject(row)) return null;
  const body = readOwn(row, 'body');
  return isPlainObject(body) ? body : null;
}

function rowKind(row: unknown): string | null {
  if (!isPlainObject(row)) return null;
  const kind = readOwn(row, 'kind');
  return typeof kind === 'string' ? kind : null;
}

function rowIssue(row: unknown): number | null {
  const body = rowBody(row);
  if (!body) return null;
  const issue = readOwn(body, 'issue');
  return typeof issue === 'number' ? issue : null;
}

function rowId(row: unknown): string | null {
  if (!isPlainObject(row)) return null;
  const id = readOwn(row, 'id');
  return typeof id === 'string' && id.length > 0 ? id : null;
}

function issueNumberKey(issueNumber: unknown): string {
  return typeof issueNumber === 'number' && Number.isFinite(issueNumber) ? String(issueNumber) : 'invalid';
}

export function implementerGeneration(inbox: { rows(): readonly InboxRow[] }, issueNumber: number): number {
  const rows = inboxRows(inbox);
  if (!rows) return 0;
  let generation = 0;
  for (const entry of presentEntries(rows)) {
    if (rowKind(entry.row) !== 'implementer_reset' || rowIssue(entry.row) !== issueNumber) continue;
    const body = rowBody(entry.row);
    const value = body ? readOwn(body, 'generation') : undefined;
    if (typeof value === 'number' && Number.isInteger(value) && value > generation) generation = value;
  }
  return generation;
}

export function implementerFailsSinceReset(inbox: { rows(): readonly InboxRow[] }, issueNumber: number): number {
  const rows = inboxRows(inbox);
  if (!rows) return 0;
  const entries = presentEntries(rows);
  let resetAt = -1;
  for (const entry of entries) {
    if (rowKind(entry.row) === 'implementer_reset' && rowIssue(entry.row) === issueNumber) resetAt = entry.index;
  }
  let count = 0;
  for (const entry of entries) {
    if (entry.index <= resetAt) continue;
    if (rowKind(entry.row) === INBOX_KIND.implementerFail && rowIssue(entry.row) === issueNumber) count += 1;
  }
  return count;
}

export function claimIdForIssue(inbox: { rows(): readonly InboxRow[] }, issueNumber: number): string {
  const generation = implementerGeneration(inbox, issueNumber);
  const key = issueNumberKey(issueNumber);
  return generation === 0 ? `claim:issue:${key}` : `claim:issue:${key}:${generation}`;
}

export function releaseClaimsForIssue(
  inbox: { rows(): readonly InboxRow[]; applied(id: string): boolean; markApplied(id: string): void },
  issueNumber: number,
): void {
  if (!isHost(inbox)) return;
  const applied = readCallable(inbox, 'applied');
  const markApplied = readCallable(inbox, 'markApplied');
  if (!applied || !markApplied) return;
  const rows = inboxRows(inbox);
  if (!rows) return;
  for (const entry of presentEntries(rows)) {
    if (rowKind(entry.row) !== 'claim' || rowIssue(entry.row) !== issueNumber) continue;
    const id = rowId(entry.row);
    if (id && !applied.call(inbox, id)) markApplied.call(inbox, id);
  }
}

/** Owner removed ss:blocked after an implementer cap. Append one reset generation. */
export function noteOwnerImplementerReset(
  inbox: { rows(): readonly InboxRow[]; append(row: InboxRow): boolean },
  issueNumber: number,
): void {
  if (!isHost(inbox)) return;
  const append = readCallable(inbox, 'append');
  if (!append || typeof issueNumber !== 'number' || !Number.isFinite(issueNumber)) return;
  const rows = inboxRows(inbox);
  if (!rows) return;
  let lastBlock = -1;
  let lastReset = -1;
  let resets = 0;
  for (const entry of presentEntries(rows)) {
    if (rowIssue(entry.row) !== issueNumber) continue;
    const kind = rowKind(entry.row);
    if (kind === 'implementer_blocked') lastBlock = entry.index;
    if (kind === 'implementer_reset') { lastReset = entry.index; resets += 1; }
  }
  if (lastBlock < 0 || lastReset > lastBlock) return;
  const generation = resets + 1;
  append.call(inbox, {
    id: `implementer_reset:${issueNumber}:${generation}`,
    kind: 'implementer_reset',
    body: { issue: issueNumber, generation },
  });
}

export async function poll(ctx: PollContext = {}): Promise<PollCycleStats> {
  const stats: PollCycleStats = { eligibleCount: 0, claimedIssue: null };
  if (!isPlainObject(ctx)) return stats;
  const polled = readOwn(ctx, 'polled');
  if (isHost(polled)) assignHookValue(polled, true);
  const forge = readOwn(ctx, 'forge');
  const workspace = readOwn(ctx, 'workspace');
  if (!isHost(forge) || typeof workspace !== 'string' || workspace.trim() === '' || workspace.includes('\0')) {
    return stats;
  }
  const listOpenIssues = readCallable(forge, 'listOpenIssues');
  if (!listOpenIssues) return stats;
  const inbox = openInbox(workspace);
  const listed = await listOpenIssues.call(forge);
  if (!Array.isArray(listed)) return stats;
  const issues: { number: number; issue: object }[] = [];
  for (const issue of ownItems(listed)) {
    if (!isPlainObject(issue)) continue;
    const number = readOwn(issue, 'number');
    if (typeof number === 'number' && Number.isSafeInteger(number)) issues.push({ number, issue });
  }
  issues.sort((a, b) => a.number - b.number);
  const usagePaused = readOwn(ctx, 'usagePaused');
  const claimIssue = readOwn(ctx, 'claimIssue');
  const settings = readOwn(ctx, 'settings');
  const listChecks = readCallable(forge, 'listDefaultBranchCheckRuns');
  const addComment = readCallable(forge, 'addComment');
  const getIssue = readCallable(forge, 'getIssue');
  for (const item of issues) {
    const issue = item.issue as ForgeIssue;
    if (!issueHasTag(issue, 'go') || issueHasTag(issue, 'blocked')) continue;
    const body = stripHtmlComments(readOwn(item.issue, 'body') as string);
    if (!bodyHasField(body, 'Test:')) {
      const refused = inbox.append({
        id: `refuse:issue:${item.number}:missing-test`,
        kind: 'refused',
        body: { issue: item.number, reason: 'missing_test' },
      });
      if (refused && addComment) await addComment.call(forge, item.number, REFUSE_MISSING_TEST);
      continue;
    }
    if (isHost(usagePaused) && readOwn(usagePaused, 'value')) continue;
    // Claims pause only while the default branch phase is red; pending CI does not block claims.
    if (settings && listChecks) {
      const phase = defaultBranchPhase(
        await listChecks.call(forge) as DefaultBranchCheck[],
        pollMergeRequiredCheckNames(settings),
      );
      if (phase === 'red') return stats;
    }
    const reqNum = parseRequirementNumber(body);
    const parent = reqNum == null || !getIssue ? null : await getIssue.call(forge, reqNum);
    if (!isAdmittedChild(issue, parent as ForgeIssue | null)) continue;
    stats.eligibleCount += 1;
    if (hasActiveClaim(inbox)) return stats;
    noteOwnerImplementerReset(inbox, item.number);
    if (inbox.append({ id: claimIdForIssue(inbox, item.number), kind: 'claim', body: { issue: item.number } })) {
      stats.claimedIssue = item.number;
      if (isHost(claimIssue)) assignHookValue(claimIssue, item.number);
      return stats;
    }
  }
  return stats;
}

export type MergeTier = "auto-silent" | "approve-first";

export interface IntakeComment { body: string; }

export interface IntakeIssue {
  body: string;
  labels: readonly string[];
  comments?: readonly IntakeComment[];
}

export interface IntakeSettings {
  merge: { autoPaths: readonly string[]; safetyPaths: readonly string[]; };
}

/** Remove HTML comments (`<!--` … `-->`) from issue text before any prompt is built. */
export function stripHtmlComments(text: string): string {
  if (typeof text !== "string") return "";
  let out = "";
  let i = 0;
  while (i < text.length) {
    const start = text.indexOf("<!--", i);
    if (start === -1) {
      out += text.slice(i);
      break;
    }
    out += text.slice(i, start);
    const end = text.indexOf("-->", start + 4);
    if (end === -1) break;
    i = end + 3;
  }
  return out;
}

/** Build role prompt text from an issue. Labels and tier are not read from this string. */
export function buildPrompt(issue: IntakeIssue): string {
  if (!isPlainObject(issue)) return "";
  const parts: string[] = [];
  const body = readOwn(issue, "body");
  if (typeof body === "string") parts.push(body);
  for (const comment of ownItems(readOwn(issue, "comments"))) {
    if (!isPlainObject(comment)) continue;
    const text = readOwn(comment, "body");
    if (typeof text === "string") parts.push(text);
  }
  return stripHtmlComments(parts.join("\n\n")).replace(/\n{3,}/g, "\n\n").trim();
}

function normalizeRepoPath(raw: unknown): string | null {
  if (typeof raw !== 'string' || raw.includes('\0')) return null;
  let value = raw.trim().replace(/\\/g, '/');
  if (!value) return null;
  while (value.startsWith('/') || value.startsWith('./')) value = value.startsWith('/') ? value.slice(1) : value.slice(2);
  if (!value) return null;
  let normalized = posix.normalize(value);
  while (normalized.startsWith('/') || normalized.startsWith('./')) {
    normalized = normalized.startsWith('/') ? normalized.slice(1) : normalized.slice(2);
  }
  if (!normalized || normalized === '.' || normalized === '..' || normalized.startsWith('../')) return null;
  return normalized;
}

export function pathMatches(pattern: string, filePath: string): boolean {
  const normalizedPattern = normalizeRepoPath(pattern);
  const normalizedFile = normalizeRepoPath(filePath);
  if (!normalizedPattern || !normalizedFile) return false;
  if (normalizedPattern.endsWith('/**')) {
    const prefix = normalizedPattern.slice(0, -3);
    return normalizedFile === prefix || normalizedFile.startsWith(`${prefix}/`);
  }
  if (normalizedPattern.endsWith('/')) return normalizedFile.startsWith(normalizedPattern);
  return normalizedFile === normalizedPattern;
}

function somePathMatch(patterns: unknown, filePath: string): boolean {
  return ownItems(patterns).some((pattern) => pathMatches(pattern as string, filePath));
}

/** Minimal path-derived tier for D4; full tier rules land in D9. */
export function mergeTier(changedPaths: readonly string[], settings: IntakeSettings): MergeTier {
  if (!Array.isArray(changedPaths)) return "approve-first";
  const length = arrayLength(changedPaths);
  if (length == null || length === 0 || arrayIndexes(changedPaths).length !== length) return "approve-first";
  const merge = isPlainObject(settings) ? readOwn(settings, "merge") : undefined;
  const autoPaths = isPlainObject(merge) ? readOwn(merge, "autoPaths") : undefined;
  const safetyPaths = isPlainObject(merge) ? readOwn(merge, "safetyPaths") : undefined;
  if (!Array.isArray(autoPaths) || !Array.isArray(safetyPaths)) return "approve-first";
  const normalizedFiles: string[] = [];
  for (const filePath of ownItems(changedPaths)) {
    const normalized = normalizeRepoPath(filePath);
    if (!normalized) return "approve-first";
    normalizedFiles.push(normalized);
  }
  for (const filePath of normalizedFiles) {
    if (somePathMatch(safetyPaths, filePath)) return "approve-first";
  }
  for (const filePath of normalizedFiles) {
    if (!somePathMatch(autoPaths, filePath)) return "approve-first";
  }
  return "auto-silent";
}

export function intakeSnapshot(
  issue: IntakeIssue,
  opts: { changedPaths: readonly string[]; settings: IntakeSettings },
): { prompt: string; labels: string[]; tier: MergeTier } {
  const labels = isPlainObject(issue)
    ? ownItems(readOwn(issue, "labels")).filter((label): label is string => typeof label === "string")
    : [];
  const changedPaths = isPlainObject(opts) ? readOwn(opts, "changedPaths") : undefined;
  const settings = isPlainObject(opts) ? readOwn(opts, "settings") : undefined;
  return {
    prompt: buildPrompt(issue),
    labels,
    tier: mergeTier(Array.isArray(changedPaths) ? changedPaths as readonly string[] : [], settings as IntakeSettings),
  };
}

export type SuiteFailure = { name: string; message: string };

/** Strip volatile timing, timestamps, and temp paths from assertion text. */
export function normalizeFailureMessage(message: string): string {
  if (typeof message !== 'string') return '';
  return message
    .replace(/\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?/g, '')
    .replace(/\(\d+(?:\.\d+)?m?s\)/gi, '')
    .replace(/\b\d+(?:\.\d+)?m?s\b/gi, '')
    .replace(/(?:\/tmp\/|\/var\/folders\/)[^\s'"),]+/g, '<tmp>')
    .replace(/\s+/g, ' ')
    .trim();
}

export function failureSignature(failures: readonly SuiteFailure[]): string {
  const normalized: { name: string; message: string }[] = [];
  for (const failure of ownItems(failures)) {
    if (!isPlainObject(failure)) continue;
    const name = readOwn(failure, 'name');
    const message = readOwn(failure, 'message');
    if (typeof name !== 'string' || typeof message !== 'string') continue;
    normalized.push({ name, message: normalizeFailureMessage(message) });
  }
  normalized.sort((a, b) => a.name.localeCompare(b.name) || a.message.localeCompare(b.message));
  return createHash('sha256').update(JSON.stringify(normalized)).digest('hex').slice(0, 16);
}

type TokenAmount = number | 'overflow';

function roleUsageAmount(body: unknown): TokenAmount {
  if (!isPlainObject(body)) return 0;
  const usage = readOwn(body, 'usage');
  if (!isPlainObject(usage) || readOwn(usage, 'parseOk') !== true) return 0;
  const input = readOwn(usage, 'input');
  const output = readOwn(usage, 'output');
  if (typeof input !== 'number' || typeof output !== 'number') return 0;
  if (!Number.isFinite(input) || !Number.isFinite(output) || input < 0 || output < 0) return 0;
  const sum = input + output;
  return Number.isFinite(sum) ? sum : 'overflow';
}

export function roleUsageTokens(body: Record<string, unknown>): number {
  const amount = roleUsageAmount(body);
  return amount === 'overflow' ? 0 : amount;
}

function sumRoleUsage(rows: readonly unknown[]): { spent: number; overflow: boolean } {
  if (!Array.isArray(rows)) return { spent: 0, overflow: false };
  let spent = 0;
  for (const row of ownItems(rows)) {
    if (!isPlainObject(row)) continue;
    const kind = readOwn(row, 'kind');
    const body = readOwn(row, 'body');
    if (typeof kind !== 'string' || !USAGE_INBOX_KINDS.has(kind) || !isPlainObject(body)) continue;
    const amount = roleUsageAmount(body);
    if (amount === 'overflow') return { spent: 0, overflow: true };
    const next = spent + amount;
    if (!Number.isFinite(next)) return { spent: 0, overflow: true };
    spent = next;
  }
  return { spent, overflow: false };
}

/** Sum token usage from role journal rows with parseOk usage reports. */
export function usageTokensSpent(rows: readonly InboxRow[]): number {
  return sumRoleUsage(rows).spent;
}

export function usageCapSpent(inbox: Pick<ReturnType<typeof openInbox>, 'rows'>, cap: number): boolean {
  if (typeof cap !== 'number' || !Number.isFinite(cap) || cap <= 0 || !isHost(inbox)) return false;
  const rowsFn = readCallable(inbox, 'rows');
  if (!rowsFn) return false;
  const rows = rowsFn.call(inbox);
  const total = sumRoleUsage(Array.isArray(rows) ? rows : []);
  return total.overflow || total.spent >= cap;
}
