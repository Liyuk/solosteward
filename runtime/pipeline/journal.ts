import { openInbox, type InboxRow } from '../inbox.ts';
import { INBOX_KIND, releaseClaimsForIssue, type ForgeClient } from '../intake.ts';
import type { RoleResult } from '../types.ts';
import type { RunContext } from './types.ts';

export type InboxHandle = ReturnType<typeof openInbox>;

export const IMPLEMENTER_BLOCK_COMMENT = 'SoloSteward: the implementer failed repeatedly. This issue is ss:blocked until owner intervention.';
export const REVIEW_BLOCK_COMMENT = 'SoloSteward: the reviewer failed repeatedly. This issue is ss:blocked until owner intervention.';
export const FIXER_BLOCK_COMMENT = 'SoloSteward: fixer rounds for red checks are exhausted. This issue is ss:blocked until owner intervention.';

const TERMINAL_REVIEW_VERDICTS = new Set(['pass', 'reject', 'block']);
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;
const NUL_OR_LINE_BREAK_RE = /[\0\r\n]/;
const JOURNAL_INBOX_METHODS = ['applied', 'row', 'append', 'markApplied'] as const;

type LabelForge = ForgeClient & {
  addLabels?: (number: number, labels: string[]) => Promise<void>;
};

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function isPositiveSafeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

function formatValue(value: unknown): string {
  if (typeof value === 'string') return JSON.stringify(value);
  if (typeof value === 'symbol') return value.description ? `Symbol(${value.description})` : 'Symbol()';
  if (typeof value === 'bigint' || typeof value === 'number' || typeof value === 'boolean' || value == null) {
    return String(value);
  }
  if (typeof value === 'function') return '[function]';
  try {
    return Object.prototype.toString.call(value);
  } catch {
    return typeof value;
  }
}

function assertPositiveIssue(issueNumber: unknown): asserts issueNumber is number {
  if (!isPositiveSafeInteger(issueNumber)) {
    throw new TypeError(`Expected a positive safe integer issue number, got ${formatValue(issueNumber)}`);
  }
}

function assertObject(value: unknown, name: string): asserts value is Record<string, unknown> {
  if (!isObject(value)) throw new TypeError(`${name} must be an object`);
}

function assertNonEmptyString(value: unknown, name: string): asserts value is string {
  if (!isNonEmptyString(value)) throw new TypeError(`${name} must be a non-empty string`);
}

function assertJournalInbox(inbox: unknown): asserts inbox is InboxHandle {
  if (!isObject(inbox)) throw new TypeError('inbox must be an object');
  for (const name of JOURNAL_INBOX_METHODS) {
    if (typeof inbox[name] !== 'function') throw new TypeError(`inbox.${name} must be a function`);
  }
}

function assertJournalRow(row: unknown): asserts row is InboxRow {
  if (!isPlainObject(row)) throw new TypeError('row must be a plain object');
  assertNonEmptyString(row.id, 'row.id');
}

function assertBlockContext(ctx: unknown): asserts ctx is RunContext & { forge: LabelForge } {
  if (!isPlainObject(ctx)) throw new TypeError('ctx must be a plain object');
  const workspace = ctx.workspace;
  if (typeof workspace !== 'string' || workspace.includes('\0') || workspace.trim() === '') {
    throw new TypeError('ctx.workspace must be a non-empty string without NUL');
  }
  const forge = ctx.forge;
  if (!isObject(forge) || typeof forge.addComment !== 'function') {
    throw new TypeError('ctx.forge.addComment must be a function');
  }
}

function trimmedId(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

export function issueBranchName(issueNumber: number): string {
  assertPositiveIssue(issueNumber);
  return `ss/${issueNumber}`;
}

export async function runJournalStep(
  inbox: InboxHandle,
  row: InboxRow,
  effect: () => void | Promise<void>,
): Promise<void> {
  assertJournalInbox(inbox);
  assertJournalRow(row);
  if (typeof effect !== 'function') throw new TypeError('effect must be a function');
  if (inbox.applied(row.id)) return;
  if (!inbox.row(row.id)) inbox.append(row);
  await effect();
  if (!inbox.applied(row.id)) inbox.markApplied(row.id);
}

export async function blockLabeled(
  ctx: RunContext,
  issueNumber: number,
  blockId: string,
  kind: string,
  body: Record<string, unknown>,
  comment: string,
): Promise<void> {
  assertBlockContext(ctx);
  assertPositiveIssue(issueNumber);
  assertNonEmptyString(blockId, 'blockId');
  assertNonEmptyString(kind, 'kind');
  if (!isPlainObject(body)) throw new TypeError('body must be a plain object');
  assertNonEmptyString(comment, 'comment');
  const forge = ctx.forge as LabelForge;
  const inbox = openInbox(ctx.workspace);
  if (!inbox.row(blockId)) {
    inbox.append({ id: blockId, kind, body });
    await forge.addComment(issueNumber, comment);
    if (typeof forge.addLabels === 'function') await forge.addLabels(issueNumber, ['ss:blocked']);
  }
  releaseClaimsForIssue(inbox, issueNumber);
}

export function reviewJournalId(head: string): string {
  if (typeof head !== 'string' || NUL_OR_LINE_BREAK_RE.test(head)) {
    throw new TypeError(`Invalid review head: ${formatValue(head)}`);
  }
  const trimmed = head.trim();
  if (trimmed.length === 0 || CONTROL_CHAR_RE.test(trimmed)) {
    throw new TypeError(`Invalid review head: ${formatValue(head)}`);
  }
  return `review:${trimmed}`;
}

export function implementerRunBody(issueNumber: number, result: RoleResult): Record<string, unknown> {
  assertPositiveIssue(issueNumber);
  assertObject(result, 'result');
  return {
    issue: issueNumber,
    runId: result.runId,
    head: result.head,
    usage: result.usage,
  };
}

export function implementerFailBody(issueNumber: number, result: RoleResult): Record<string, unknown> {
  assertPositiveIssue(issueNumber);
  assertObject(result, 'result');
  const body: Record<string, unknown> = {
    issue: issueNumber,
    status: result.status,
    runId: result.runId,
    usage: result.usage,
  };
  const detail = (result as { detail?: unknown }).detail;
  if (typeof detail === 'string' && detail.trim().length > 0) body.detail = detail;
  return body;
}

export function reviewJournalBody(
  issueNumber: number,
  input: { branch: string; head: string },
  result: RoleResult,
  implementerRunIdValue: string | null,
): Record<string, unknown> {
  assertPositiveIssue(issueNumber);
  assertObject(input, 'input');
  assertNonEmptyString(input.branch, 'input.branch');
  assertNonEmptyString(input.head, 'input.head');
  assertObject(result, 'result');
  return {
    issue: issueNumber,
    branch: input.branch,
    head: input.head,
    status: result.status,
    verdict: result.verdict,
    runId: result.runId,
    implementerRunId: implementerRunIdValue,
    usage: result.usage,
  };
}

export function reviewIsTerminal(row: InboxRow | undefined): boolean {
  if (!isObject(row) || row.kind !== INBOX_KIND.review || !isObject(row.body)) return false;
  const status = row.body.status;
  if (status === 'timeout') return true;
  if (status === 'ok' && typeof row.body.verdict === 'string' && TERMINAL_REVIEW_VERDICTS.has(row.body.verdict)) {
    return true;
  }
  return false;
}

export function implementerRunId(inbox: InboxHandle, issueNumber: number): string | null {
  if (!isObject(inbox) || typeof inbox.row !== 'function') return null;
  if (!isPositiveSafeInteger(issueNumber)) return null;
  const runRow = inbox.row(`implementer:run:${issueNumber}`);
  if (!isObject(runRow) || !isObject(runRow.body)) return null;
  const runId = runRow.body.runId;
  if (typeof runId !== 'string') return null;
  const trimmed = runId.trim();
  return trimmed.length > 0 ? trimmed : null;
}

export function reviewPassesMergeGate(
  row: InboxRow | undefined,
  implementerId: string | null,
  fixerId: string | null = null,
): boolean {
  if (!isObject(row) || row.kind !== INBOX_KIND.review || !isObject(row.body)) return false;
  if (row.body.status !== 'ok' || row.body.verdict !== 'pass') return false;
  const runId = row.body.runId;
  if (typeof runId !== 'string') return false;
  const trimmedRunId = runId.trim();
  if (trimmedRunId.length === 0) return false;
  const trimmedImplementerId = trimmedId(implementerId);
  const trimmedFixerId = trimmedId(fixerId);
  if (trimmedImplementerId.length > 0 && trimmedRunId === trimmedImplementerId) return false;
  if (trimmedFixerId.length > 0 && trimmedRunId === trimmedFixerId) return false;
  return true;
}

export function reviewFailCount(inbox: InboxHandle, head: string): number {
  if (!isNonEmptyString(head)) return 0;
  const trimmed = head.trim();
  if (!isObject(inbox) || typeof inbox.rows !== 'function') return 0;
  const listed = inbox.rows();
  if (!Array.isArray(listed)) return 0;
  let count = 0;
  for (const row of listed) {
    if (!isObject(row) || row.kind !== INBOX_KIND.reviewFail || !isObject(row.body)) continue;
    if (row.body.head === trimmed) count += 1;
  }
  return count;
}
