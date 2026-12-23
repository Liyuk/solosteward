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

export function issueBranchName(issueNumber: number): string {
  if (!Number.isSafeInteger(issueNumber) || issueNumber <= 0) {
    throw new RangeError(`Expected a positive safe integer issue number, got ${String(issueNumber)}`);
  }
  return `ss/${issueNumber}`;
}

export async function runJournalStep(
  inbox: InboxHandle,
  row: InboxRow,
  effect: () => void | Promise<void>,
): Promise<void> {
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
  const forge = ctx.forge as ForgeClient & { addLabels?(number: number, labels: string[]): Promise<void> };
  const inbox = openInbox(ctx.workspace as string);
  if (!inbox.row(blockId)) {
    inbox.append({ id: blockId, kind, body });
    await forge.addComment(issueNumber, comment);
    if (forge.addLabels) await forge.addLabels(issueNumber, ['ss:blocked']);
  }
  releaseClaimsForIssue(inbox, issueNumber);
}

export function reviewJournalId(head: string): string {
  const trimmed = head.trim();
  if (trimmed.length === 0 || CONTROL_CHAR_RE.test(trimmed)) {
    throw new TypeError(`Invalid review head: ${JSON.stringify(head)}`);
  }
  return `review:${trimmed}`;
}

export function implementerRunBody(issueNumber: number, result: RoleResult): Record<string, unknown> {
  return {
    issue: issueNumber,
    runId: result.runId,
    head: result.head,
    usage: result.usage,
  };
}

export function implementerFailBody(issueNumber: number, result: RoleResult): Record<string, unknown> {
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
  if (!row || row.kind !== INBOX_KIND.review) return false;
  const status = row.body.status;
  if (status === 'timeout') return true;
  if (status === 'ok' && typeof row.body.verdict === 'string' && TERMINAL_REVIEW_VERDICTS.has(row.body.verdict)) {
    return true;
  }
  return false;
}

export function implementerRunId(inbox: InboxHandle, issueNumber: number): string | null {
  if (!Number.isSafeInteger(issueNumber) || issueNumber <= 0) return null;
  const runRow = inbox.row(`implementer:run:${issueNumber}`);
  const runId = runRow?.body?.runId;
  if (typeof runId !== 'string') return null;
  const trimmed = runId.trim();
  return trimmed.length > 0 ? trimmed : null;
}

export function reviewPassesMergeGate(
  row: InboxRow | undefined,
  implementerId: string | null,
  fixerId: string | null = null,
): boolean {
  if (!row || row.kind !== INBOX_KIND.review) return false;
  if (row.body.status !== 'ok' || row.body.verdict !== 'pass') return false;
  const runId = row.body.runId;
  if (typeof runId !== 'string') return false;
  const trimmedRunId = runId.trim();
  if (trimmedRunId.length === 0) return false;
  const trimmedImplementerId = typeof implementerId === 'string' ? implementerId.trim() : '';
  const trimmedFixerId = typeof fixerId === 'string' ? fixerId.trim() : '';
  if (trimmedImplementerId.length > 0 && trimmedRunId === trimmedImplementerId) return false;
  if (trimmedFixerId.length > 0 && trimmedRunId === trimmedFixerId) return false;
  return true;
}

export function reviewFailCount(inbox: InboxHandle, head: string): number {
  const trimmed = head.trim();
  if (trimmed.length === 0) return 0;
  return inbox.rows().filter((row) => row.kind === INBOX_KIND.reviewFail && row.body.head === trimmed).length;
}
