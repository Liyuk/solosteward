import { openInbox, type InboxRow } from '../inbox.ts';
import { INBOX_KIND, releaseClaimsForIssue, type ForgeClient } from '../intake.ts';
import type { RoleResult } from '../types.ts';
import type { RunContext } from './types.ts';

export type InboxHandle = ReturnType<typeof openInbox>;

export const IMPLEMENTER_BLOCK_COMMENT = 'SoloSteward: the implementer failed repeatedly. This issue is ss:blocked until owner intervention.';
export const REVIEW_BLOCK_COMMENT = 'SoloSteward: the reviewer failed repeatedly. This issue is ss:blocked until owner intervention.';
export const FIXER_BLOCK_COMMENT = 'SoloSteward: fixer rounds for red checks are exhausted. This issue is ss:blocked until owner intervention.';

export function issueBranchName(issueNumber: number): string {
  return `rt/${issueNumber}`;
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
  return `review:${head}`;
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
  if (typeof detail === 'string' && detail.length > 0) body.detail = detail;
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
  if (status === 'ok' && row.body.verdict != null) return true;
  return false;
}

export function implementerRunId(inbox: InboxHandle, issueNumber: number): string | null {
  const runRow = inbox.row(`implementer:run:${issueNumber}`);
  const runId = runRow?.body?.runId;
  return typeof runId === 'string' && runId.length > 0 ? runId : null;
}

export function reviewPassesMergeGate(
  row: InboxRow | undefined,
  implementerId: string | null,
  fixerId: string | null = null,
): boolean {
  if (!row || row.kind !== INBOX_KIND.review) return false;
  if (row.body.status !== 'ok' || row.body.verdict !== 'pass') return false;
  const runId = row.body.runId;
  if (typeof runId !== 'string' || runId.length === 0) return false;
  if (implementerId && runId === implementerId) return false;
  if (fixerId && runId === fixerId) return false;
  return true;
}

export function reviewFailCount(inbox: InboxHandle, head: string): number {
  return inbox.rows().filter((row) => row.kind === INBOX_KIND.reviewFail && row.body.head === head).length;
}
