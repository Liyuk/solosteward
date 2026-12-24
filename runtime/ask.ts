/** Rare owner questions. One comment, four lines, default on timeout. */
import { issueHasLabel } from './intake.ts';
import type { LaneForge } from './lanes.ts';
import { DEFAULT_ASK_TIMEOUT } from './project-config.ts';
import type { SupervisorInbox } from './supervisor-inbox.ts';

export type Ask = {
  question: string;
  options: string[];
  defaultOption: string;
  timeout: string;
};

const DEFAULT_TIMEOUT_MS = 24 * 60 * 60 * 1000;
const MAX_DATE_MS = 8.64e15;
const SYSTEM_COMMENT_PREFIXES = ['Question:', 'Resolved:', '<!-- ss:', '<!-- rt:'] as const;

function sanitizeSingleLine(value: unknown): string {
  return typeof value === 'string' ? value.replace(/[\r\n]+/g, ' ').trim() : '';
}

function isOwnerReplyComment(body: unknown): boolean {
  if (typeof body !== 'string') return false;
  const trimmed = body.trimStart();
  if (!trimmed) return false;
  return !SYSTEM_COMMENT_PREFIXES.some((prefix) => trimmed.startsWith(prefix));
}

function isRow(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** Same sanitized ask that formatAsk posts and postAsk enqueues. */
function normalizeAsk(ask: Ask): Ask {
  if (!isRow(ask)) throw new TypeError('ask must be a plain object');
  const question = sanitizeSingleLine(ask.question);
  const defaultOption = sanitizeSingleLine(ask.defaultOption);
  const cleanOptions = (Array.isArray(ask.options) ? ask.options : [])
    .map(sanitizeSingleLine)
    .filter(Boolean);
  const options = cleanOptions.length ? cleanOptions : (defaultOption ? [defaultOption] : []);
  const timeout = sanitizeSingleLine(ask.timeout) || DEFAULT_ASK_TIMEOUT;
  return { question, options, defaultOption, timeout };
}

export function formatAsk(ask: Ask): string {
  const normalized = normalizeAsk(ask);
  return [
    `Question: ${normalized.question}`,
    `Options: ${normalized.options.join(' | ')}`,
    `Default: ${normalized.defaultOption}`,
    `Timeout: ${normalized.timeout}`,
  ].join('\n');
}

function sameLineField(body: string, label: string): string | undefined {
  return body.match(new RegExp(`^${label}:[ \t]*([^\r\n]+)`, 'm'))?.[1]?.trim();
}

export function parseAsk(body: unknown): Ask | null {
  if (typeof body !== 'string') return null;
  const question = sameLineField(body, 'Question');
  const options = sameLineField(body, 'Options')?.split('|').map((part) => part.trim()).filter(Boolean) ?? [];
  const defaultOption = sameLineField(body, 'Default');
  const timeout = sameLineField(body, 'Timeout');
  if (!question || !defaultOption || !timeout) return null;
  return { question, options, defaultOption, timeout };
}

export function timeoutMs(text: string): number {
  if (typeof text !== 'string') return DEFAULT_TIMEOUT_MS;
  const match = text.trim().match(/^(\d+)\s*(h|m|s)$/i);
  if (!match) return DEFAULT_TIMEOUT_MS;
  const n = Number(match[1]);
  if (!Number.isFinite(n) || n <= 0) return DEFAULT_TIMEOUT_MS;
  const unit = match[2].toLowerCase();
  const ms = unit === 'h' ? n * 60 * 60 * 1000 : unit === 'm' ? n * 60 * 1000 : n * 1000;
  return Number.isFinite(ms) && ms > 0 && ms <= Number.MAX_SAFE_INTEGER ? ms : DEFAULT_TIMEOUT_MS;
}

type AskIssue = {
  number: number;
  body: string;
  state: string;
  labels: string[];
};

type AskComment = {
  body?: unknown;
  createdAt?: unknown;
};

function asAskIssue(value: unknown): AskIssue | null {
  if (!isRow(value) || value.state !== 'open' || !Array.isArray(value.labels)) return null;
  if (typeof value.number !== 'number' || !Number.isFinite(value.number)) return null;
  return value as AskIssue;
}

function asAskComment(value: unknown): AskComment | null {
  return isRow(value) ? value as AskComment : null;
}

export async function postAsk(
  forge: LaneForge,
  issue: number,
  ask: Ask,
  options?: { inbox?: SupervisorInbox; slug?: string; laneId?: string; title?: string; now?: () => number },
): Promise<void> {
  const normalized = normalizeAsk(ask);
  await forge.comment(issue, formatAsk(normalized));
  await forge.addLabels(issue, ['ss:ask']);
  const now = options?.now;
  const nowMs = typeof now === 'function' ? now() : undefined;
  const createdAt = typeof nowMs === 'number' && Number.isFinite(nowMs) && Math.abs(nowMs) <= MAX_DATE_MS
    ? new Date(nowMs).toISOString()
    : undefined;
  const inbox = options?.inbox;
  if (inbox && typeof inbox.enqueue === 'function') {
    inbox.enqueue({
      kind: 'ask',
      issue,
      slug: options?.slug,
      laneId: options?.laneId,
      title: options?.title,
      ask: normalized,
      createdAt,
    });
  }
}

export async function settleAsks(forge: LaneForge, now: number): Promise<number> {
  let settled = 0;
  const issues = await forge.listIssues();
  if (!Array.isArray(issues)) return settled;
  for (const rawIssue of issues) {
    const issue = asAskIssue(rawIssue);
    if (!issue || (!issueHasLabel(issue, 'ss:ask') && !issueHasLabel(issue, 'rt:ask'))) continue;
    const listed = await forge.listComments(issue.number);
    if (!Array.isArray(listed)) continue;
    const comments = listed.map(asAskComment);
    const askIndex = comments.findLastIndex((comment) => comment !== null && parseAsk(comment.body));
    if (askIndex < 0) continue;
    const askComment = comments[askIndex];
    if (!askComment) continue;
    const ask = parseAsk(askComment.body);
    if (!ask) continue;
    const later = comments.slice(askIndex + 1).filter((comment) => comment !== null && isOwnerReplyComment(comment.body));
    if (later.length) {
      const askLabels = ['ss:ask', 'rt:ask'].filter((label) => issueHasLabel(issue, label));
      if (askLabels.length) await forge.removeLabels(issue.number, askLabels);
      settled += 1;
      continue;
    }
    if (!Number.isFinite(now)) continue;
    if (typeof askComment.createdAt !== 'string') continue;
    const due = Date.parse(askComment.createdAt) + timeoutMs(ask.timeout);
    if (!Number.isFinite(due) || due > now) continue;
    await forge.comment(issue.number, `Resolved: default\n${ask.defaultOption}`);
    const askLabels = ['ss:ask', 'rt:ask'].filter((label) => issueHasLabel(issue, label));
    if (askLabels.length) await forge.removeLabels(issue.number, askLabels);
    if (ask.defaultOption === 'block') {
      await forge.addLabels(issue.number, ['ss:blocked']);
      const goLabels = ['ss:go', 'rt:go'].filter((label) => issueHasLabel(issue, label));
      if (goLabels.length) await forge.removeLabels(issue.number, goLabels);
    }
    settled += 1;
  }
  return settled;
}
