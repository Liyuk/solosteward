/** Poll GitHub for admissible work and claim one admitted issue when usage allows. */
import { createHash } from 'node:crypto';
import { posix } from 'node:path';

import type { Settings } from './pipeline.ts';
import { hasActiveClaim, openInbox, type InboxRow } from './inbox.ts';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function nonEmptyCheckName(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

/** Inbox row kinds the v2 pipeline writes; exams and usage caps read these strings. */
export const INBOX_KIND = {
  implementerRun: 'implementer_run',
  implementerFail: 'implementer_fail',
  review: 'review',
  reviewFail: 'review_fail',
  fixerRun: 'fixer_run',
  fixerFail: 'fixer_fail',
  restartBudgetExhaustion: 'restart_budget_exhaustion',
} as const;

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

export function pollMergeRequiredCheckNames(settings: Settings | unknown): string[] {
  const names: string[] = [];
  const merge = isRecord(settings) && isRecord(settings.merge) ? settings.merge : null;
  const required = merge && Array.isArray(merge.requiredChecks) ? merge.requiredChecks : [];
  for (const name of required) {
    if (nonEmptyCheckName(name)) names.push(name);
  }
  const e2e = isRecord(settings) && isRecord(settings.e2e) ? settings.e2e.checkName : undefined;
  if (nonEmptyCheckName(e2e) && !names.includes(e2e)) names.push(e2e);
  return names;
}

function usableChecks(checks: readonly unknown[]): DefaultBranchCheck[] {
  const runs: DefaultBranchCheck[] = [];
  for (const check of checks) {
    if (!isRecord(check) || typeof check.name !== 'string') continue;
    runs.push(check as DefaultBranchCheck);
  }
  return runs;
}

function requiredChecksAllGreen(checks: DefaultBranchCheck[], required: readonly unknown[]): boolean {
  const byName = new Map<unknown, DefaultBranchCheck>(checks.map((c) => [c.name, c]));
  for (const name of required) {
    const run = byName.get(name);
    if (!run || run.status !== 'completed' || run.conclusion !== 'success') return false;
  }
  for (const run of checks) {
    if (required.includes(run.name)) continue;
    if (run.status === 'completed' && (run.conclusion === 'failure' || run.conclusion === 'timed_out')) {
      return false;
    }
  }
  return true;
}

export type DefaultBranchPhase = 'green' | 'pending' | 'red';

export function defaultBranchPhase(
  checks: DefaultBranchCheck[],
  required: readonly string[],
): DefaultBranchPhase {
  if (!Array.isArray(checks) || !Array.isArray(required)) return 'pending';
  const runs = usableChecks(checks);
  if (requiredChecksAllGreen(runs, required)) return 'green';
  const byName = new Map<unknown, DefaultBranchCheck>(runs.map((c) => [c.name, c]));
  for (const name of required) {
    const run = byName.get(name);
    if (!run) return 'pending';
    if (run.status === 'queued' || run.status === 'in_progress') return 'pending';
    if (run.status !== 'completed') return 'pending';
  }
  for (const name of required) {
    const run = byName.get(name);
    if (!run) return 'pending';
    if (run.conclusion === 'failure' || run.conclusion === 'timed_out') return 'red';
  }
  for (const run of runs) {
    if (required.includes(run.name)) continue;
    if (run.status === 'completed' && (run.conclusion === 'failure' || run.conclusion === 'timed_out')) {
      return 'red';
    }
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

export type PollCycleStats = {
  eligibleCount: number;
  claimedIssue: number | null;
};

export type PollContext = PollHook & {
  workspace?: string;
  settings?: Settings;
  forge?: ForgeClient;
};

const REFUSE_MISSING_TEST =
  'SoloSteward refused this issue: the body must include a `Test:` line with a repository-relative test path.';

export function issueLabels(issue: ForgeIssue): string[] {
  if (!isRecord(issue) || !Array.isArray(issue.labels)) return [];
  const names: string[] = [];
  for (const label of issue.labels) {
    if (typeof label === 'string') names.push(label);
  }
  return names;
}

export function issueHasLabel(issue: ForgeIssue, name: string): boolean {
  if (typeof name !== 'string') return false;
  return issueLabels(issue).includes(name);
}

function issueHasTag(issue: ForgeIssue, tag: string): boolean { return issueHasLabel(issue, `ss:${tag}`) || issueHasLabel(issue, `rt:${tag}`); }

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
  if (!isRecord(issue)) return false;
  const body = stripHtmlComments(issue.body);
  if (!issueHasTag(issue, 'go')) return false;
  if (issueHasTag(issue, 'hold') || issueHasTag(issue, 'ask') || issueHasTag(issue, 'blocked')) return false;
  if (!bodyHasField(body, 'Requirement:') || !bodyHasField(body, 'Expected:') || !bodyHasField(body, 'Test:')) {
    return false;
  }
  const parentNum = parseRequirementNumber(body);
  if (parentNum == null || !isRecord(parent)) return false;
  if (parent.number !== parentNum) return false;
  return issueHasTag(parent, 'requirement');
}

function inboxRows(inbox: unknown): readonly unknown[] | null {
  if (!isRecord(inbox) || typeof inbox.rows !== 'function') return null;
  const listed = inbox.rows();
  return Array.isArray(listed) ? listed : null;
}

function rowBody(row: unknown): Record<string, unknown> | null {
  if (!isRecord(row) || !isRecord(row.body)) return null;
  return row.body;
}

function rowKind(row: unknown): string | null {
  if (!isRecord(row) || typeof row.kind !== 'string') return null;
  return row.kind;
}

function rowIssue(row: unknown): number | null {
  const body = rowBody(row);
  return body && typeof body.issue === 'number' ? body.issue : null;
}

function issueNumberKey(issueNumber: unknown): string {
  return typeof issueNumber === 'number' && Number.isFinite(issueNumber) ? String(issueNumber) : 'invalid';
}

export function implementerGeneration(
  inbox: { rows(): readonly InboxRow[] },
  issueNumber: number,
): number {
  const rows = inboxRows(inbox);
  if (!rows) return 0;
  let generation = 0;
  for (const row of rows) {
    if (rowKind(row) !== 'implementer_reset' || rowIssue(row) !== issueNumber) continue;
    const value = rowBody(row)?.generation;
    if (typeof value === 'number' && Number.isInteger(value) && value > generation) generation = value;
  }
  return generation;
}

export function implementerFailsSinceReset(
  inbox: { rows(): readonly InboxRow[] },
  issueNumber: number,
): number {
  const rows = inboxRows(inbox);
  if (!rows) return 0;
  let resetAt = -1;
  for (let i = 0; i < rows.length; i += 1) {
    if (rowKind(rows[i]) === 'implementer_reset' && rowIssue(rows[i]) === issueNumber) resetAt = i;
  }
  let count = 0;
  for (let i = resetAt + 1; i < rows.length; i += 1) {
    if (rowKind(rows[i]) === INBOX_KIND.implementerFail && rowIssue(rows[i]) === issueNumber) count += 1;
  }
  return count;
}

export function claimIdForIssue(
  inbox: { rows(): readonly InboxRow[] },
  issueNumber: number,
): string {
  const generation = implementerGeneration(inbox, issueNumber);
  const key = issueNumberKey(issueNumber);
  return generation === 0 ? `claim:issue:${key}` : `claim:issue:${key}:${generation}`;
}

export function releaseClaimsForIssue(
  inbox: {
    rows(): readonly InboxRow[];
    applied(id: string): boolean;
    markApplied(id: string): void;
  },
  issueNumber: number,
): void {
  if (!isRecord(inbox) || typeof inbox.applied !== 'function' || typeof inbox.markApplied !== 'function') return;
  const rows = inboxRows(inbox);
  if (!rows) return;
  for (const row of rows) {
    if (rowKind(row) !== 'claim' || rowIssue(row) !== issueNumber) continue;
    if (!isRecord(row) || typeof row.id !== 'string' || row.id.length === 0) continue;
    if (!inbox.applied(row.id)) inbox.markApplied(row.id);
  }
}

/** Owner removed ss:blocked after an implementer cap. Append one reset generation. */
export function noteOwnerImplementerReset(
  inbox: { rows(): readonly InboxRow[]; append(row: InboxRow): boolean },
  issueNumber: number,
): void {
  if (!isRecord(inbox) || typeof inbox.append !== 'function') return;
  if (typeof issueNumber !== 'number' || !Number.isFinite(issueNumber)) return;
  const rows = inboxRows(inbox);
  if (!rows) return;
  let lastBlock = -1;
  let lastReset = -1;
  let resets = 0;
  for (let i = 0; i < rows.length; i += 1) {
    if (rowIssue(rows[i]) !== issueNumber) continue;
    const kind = rowKind(rows[i]);
    if (kind === 'implementer_blocked') lastBlock = i;
    if (kind === 'implementer_reset') {
      lastReset = i;
      resets += 1;
    }
  }
  if (lastBlock < 0 || lastReset > lastBlock) return;
  const generation = resets + 1;
  inbox.append({
    id: `implementer_reset:${issueNumber}:${generation}`,
    kind: 'implementer_reset',
    body: { issue: issueNumber, generation },
  });
}

export async function poll(ctx: PollContext = {}): Promise<PollCycleStats> {
  const stats: PollCycleStats = { eligibleCount: 0, claimedIssue: null };
  if (!isRecord(ctx)) return stats;
  if (isRecord(ctx.polled)) ctx.polled.value = true;
  const forge = ctx.forge;
  const workspace = ctx.workspace;
  if (
    !isRecord(forge)
    || typeof workspace !== 'string'
    || workspace.trim() === ''
    || workspace.includes('\0')
    || typeof forge.listOpenIssues !== 'function'
  ) {
    return stats;
  }

  const inbox = openInbox(workspace);
  const listed = await forge.listOpenIssues();
  if (!Array.isArray(listed)) return stats;
  const issues = listed.filter((issue): issue is ForgeIssue => isRecord(issue) && Number.isSafeInteger(issue.number));
  issues.sort((a, b) => a.number - b.number);

  for (const issue of issues) {
    if (!issueHasTag(issue, 'go') || issueHasTag(issue, 'blocked')) continue;
    const body = stripHtmlComments(issue.body);
    if (!bodyHasField(body, 'Test:')) {
      const refuseId = `refuse:issue:${issue.number}:missing-test`;
      if (
        inbox.append({
          id: refuseId,
          kind: 'refused',
          body: { issue: issue.number, reason: 'missing_test' },
        })
      ) {
        if (typeof forge.addComment === 'function') {
          await forge.addComment(issue.number, REFUSE_MISSING_TEST);
        }
      }
      continue;
    }

    if (isRecord(ctx.usagePaused) && ctx.usagePaused.value) continue;
    // Claims pause only while the default branch phase is red; pending CI does not block claims.
    if (ctx.settings && typeof forge.listDefaultBranchCheckRuns === 'function') {
      const phase = defaultBranchPhase(
        await forge.listDefaultBranchCheckRuns(),
        pollMergeRequiredCheckNames(ctx.settings),
      );
      if (phase === 'red') return stats;
    }

    const reqNum = parseRequirementNumber(body);
    const parent = reqNum == null || typeof forge.getIssue !== 'function' ? null : await forge.getIssue(reqNum);
    if (!isAdmittedChild(issue, parent)) continue;
    stats.eligibleCount += 1;
    if (hasActiveClaim(inbox)) return stats;

    noteOwnerImplementerReset(inbox, issue.number);
    const claimId = claimIdForIssue(inbox, issue.number);
    if (
      inbox.append({
        id: claimId,
        kind: 'claim',
        body: { issue: issue.number },
      })
    ) {
      stats.claimedIssue = issue.number;
      if (isRecord(ctx.claimIssue)) ctx.claimIssue.value = issue.number;
      return stats;
    }
  }
  return stats;
}

export type MergeTier = "auto-silent" | "approve-first";

export interface IntakeComment {
  body: string;
}

export interface IntakeIssue {
  body: string;
  labels: readonly string[];
  comments?: readonly IntakeComment[];
}

export interface IntakeSettings {
  merge: {
    autoPaths: readonly string[];
    safetyPaths: readonly string[];
  };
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
    if (end === -1) {
      break;
    }
    i = end + 3;
  }
  return out;
}

/** Build role prompt text from an issue. Labels and tier are not read from this string. */
export function buildPrompt(issue: IntakeIssue): string {
  if (!isRecord(issue)) return "";
  const parts: string[] = [];
  if (typeof issue.body === "string") parts.push(issue.body);
  if (Array.isArray(issue.comments)) {
    for (const comment of issue.comments) {
      if (!isRecord(comment) || typeof comment.body !== "string") continue;
      parts.push(comment.body);
    }
  }
  return stripHtmlComments(parts.join("\n\n"))
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function normalizeRepoPath(raw: unknown): string | null {
  if (typeof raw !== 'string' || raw.includes('\0')) return null;
  let value = raw.trim().replace(/\\/g, '/');
  if (!value) return null;
  while (value.startsWith('/') || value.startsWith('./')) {
    value = value.startsWith('/') ? value.slice(1) : value.slice(2);
  }
  if (!value) return null;
  let normalized = posix.normalize(value);
  while (normalized.startsWith('/') || normalized.startsWith('./')) {
    normalized = normalized.startsWith('/') ? normalized.slice(1) : normalized.slice(2);
  }
  if (!normalized || normalized === '.' || normalized === '..' || normalized.startsWith('../')) {
    return null;
  }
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
  if (normalizedPattern.endsWith('/')) {
    return normalizedFile.startsWith(normalizedPattern);
  }
  return normalizedFile === normalizedPattern;
}

/** Minimal path-derived tier for D4; full tier rules land in D9. */
export function mergeTier(
  changedPaths: readonly string[],
  settings: IntakeSettings,
): MergeTier {
  if (!Array.isArray(changedPaths) || changedPaths.length === 0) {
    return "approve-first";
  }
  const merge = isRecord(settings) && isRecord(settings.merge) ? settings.merge : null;
  const autoPaths = merge?.autoPaths;
  const safetyPaths = merge?.safetyPaths;
  if (!Array.isArray(autoPaths) || !Array.isArray(safetyPaths)) {
    return "approve-first";
  }
  const normalizedFiles: string[] = [];
  for (const filePath of changedPaths) {
    const normalized = normalizeRepoPath(filePath);
    if (!normalized) {
      return "approve-first";
    }
    normalizedFiles.push(normalized);
  }
  for (const filePath of normalizedFiles) {
    if (safetyPaths.some((p) => pathMatches(p, filePath))) {
      return "approve-first";
    }
  }
  for (const filePath of normalizedFiles) {
    if (!autoPaths.some((p) => pathMatches(p, filePath))) {
      return "approve-first";
    }
  }
  return "auto-silent";
}

export function intakeSnapshot(
  issue: IntakeIssue,
  opts: { changedPaths: readonly string[]; settings: IntakeSettings },
): { prompt: string; labels: string[]; tier: MergeTier } {
  const labels = isRecord(issue) && Array.isArray(issue.labels)
    ? issue.labels.filter((label): label is string => typeof label === "string")
    : [];
  const changedPaths = isRecord(opts) && Array.isArray(opts.changedPaths) ? opts.changedPaths : [];
  const settings = isRecord(opts) ? opts.settings : undefined;
  return {
    prompt: buildPrompt(issue),
    labels,
    tier: mergeTier(changedPaths, settings as IntakeSettings),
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
  const list = Array.isArray(failures) ? failures : [];
  const normalized: { name: string; message: string }[] = [];
  for (const failure of list) {
    if (!isRecord(failure) || typeof failure.name !== 'string' || typeof failure.message !== 'string') continue;
    normalized.push({ name: failure.name, message: normalizeFailureMessage(failure.message) });
  }
  normalized.sort((a, b) => a.name.localeCompare(b.name) || a.message.localeCompare(b.message));
  return createHash('sha256').update(JSON.stringify(normalized)).digest('hex').slice(0, 16);
}

export function roleUsageTokens(body: Record<string, unknown>): number {
  if (!isRecord(body)) return 0;
  const usage = body.usage;
  if (!isRecord(usage) || Array.isArray(usage)) return 0;
  const row = usage as Record<string, unknown>;
  if (row.parseOk !== true) return 0;
  const input = row.input;
  const output = row.output;
  if (typeof input !== 'number' || typeof output !== 'number') return 0;
  if (!Number.isFinite(input) || !Number.isFinite(output)) return 0;
  if (input < 0 || output < 0) return 0;
  return input + output || 0;
}

/** Sum token usage from role journal rows with parseOk usage reports. */
export function usageTokensSpent(rows: readonly InboxRow[]): number {
  if (!Array.isArray(rows)) return 0;
  let sum = 0;
  for (const row of rows) {
    if (!isRecord(row) || typeof row.kind !== 'string' || !isRecord(row.body)) continue;
    if (USAGE_INBOX_KINDS.has(row.kind)) {
      sum += roleUsageTokens(row.body);
    }
  }
  return sum;
}

export function usageCapSpent(inbox: Pick<ReturnType<typeof openInbox>, 'rows'>, cap: number): boolean {
  if (typeof cap !== 'number' || !Number.isFinite(cap) || cap <= 0) return false;
  if (!isRecord(inbox) || typeof inbox.rows !== 'function') return false;
  const rows = inbox.rows();
  return usageTokensSpent(Array.isArray(rows) ? rows : []) >= cap;
}