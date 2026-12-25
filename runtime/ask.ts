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
const POST_FORGE_ERROR = 'forge must be an object with callable comment and addLabels methods';
const SETTLE_FORGE_ERROR = 'forge must be an object with callable listIssues, listComments, comment, addLabels, and removeLabels methods';
const ISSUE_ERROR = 'issue must be a positive safe integer';

function sanitizeSingleLine(value: unknown): string {
  return typeof value === 'string' ? value.replace(/[\r\n]+/g, ' ').trim() : '';
}

function isOwnerReplyComment(body: unknown): boolean {
  if (typeof body !== 'string') return false;
  const trimmed = body.trimStart();
  if (!trimmed) return false;
  return !SYSTEM_COMMENT_PREFIXES.some((prefix) => trimmed.startsWith(prefix));
}

/** Plain objects and `Object.create(null)` dictionaries. Built-ins and class instances are not. */
function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  try {
    const proto = Object.getPrototypeOf(value);
    return proto === Object.prototype || proto === null;
  } catch {
    return false;
  }
}

/** Own-property read. A throwing getter is a missing field, never an unhandled TypeError. */
function readOwn(record: object, key: string): unknown {
  try {
    if (!Object.hasOwn(record, key)) return undefined;
    return (record as Record<string, unknown>)[key];
  } catch {
    return undefined;
  }
}

function readProperty(record: object, key: string): unknown {
  try {
    return (record as Record<string, unknown>)[key];
  } catch {
    return undefined;
  }
}

function isHost(value: unknown): value is object {
  return (typeof value === 'object' && value !== null) || typeof value === 'function';
}

function hasCallable(record: object, key: string): boolean {
  return typeof readProperty(record, key) === 'function';
}

function isPositiveSafeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

function cleanOptionList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  let length: unknown;
  try {
    length = value.length;
  } catch {
    return [];
  }
  if (typeof length !== 'number' || !Number.isSafeInteger(length) || length < 0) return [];
  const out: string[] = [];
  for (let i = 0; i < length; i += 1) {
    let item: unknown;
    try {
      if (!Object.hasOwn(value, i)) continue;
      item = value[i];
    } catch {
      continue;
    }
    const clean = sanitizeSingleLine(item);
    if (clean) out.push(clean);
  }
  return out;
}

function ownStringList(value: unknown): string[] | null {
  if (!Array.isArray(value)) return null;
  let length: unknown;
  try {
    length = value.length;
  } catch {
    return null;
  }
  if (typeof length !== 'number' || !Number.isSafeInteger(length) || length < 0) return null;
  const out: string[] = [];
  for (let i = 0; i < length; i += 1) {
    let item: unknown;
    try {
      if (!Object.hasOwn(value, i)) continue;
      item = value[i];
    } catch {
      continue;
    }
    if (typeof item === 'string') out.push(item);
  }
  return out;
}

function readList(value: unknown): unknown[] | null {
  if (!Array.isArray(value)) return null;
  let length: unknown;
  try {
    length = value.length;
  } catch {
    return null;
  }
  if (typeof length !== 'number' || !Number.isSafeInteger(length) || length < 0) return null;
  const out: unknown[] = [];
  for (let i = 0; i < length; i += 1) {
    try {
      out.push(value[i]);
    } catch {
      out.push(undefined);
    }
  }
  return out;
}

/** Same sanitized ask that formatAsk posts and postAsk enqueues. */
function normalizeAsk(ask: Ask): Ask {
  if (!isPlainObject(ask)) throw new TypeError('ask must be a plain object');
  const question = sanitizeSingleLine(readOwn(ask, 'question'));
  const defaultOption = sanitizeSingleLine(readOwn(ask, 'defaultOption'));
  const cleanOptions = cleanOptionList(readOwn(ask, 'options'));
  const options = cleanOptions.length ? cleanOptions : (defaultOption ? [defaultOption] : []);
  const timeout = sanitizeSingleLine(readOwn(ask, 'timeout')) || DEFAULT_ASK_TIMEOUT;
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
  if (!isPlainObject(value)) return null;
  if (readOwn(value, 'state') !== 'open') return null;
  const labels = ownStringList(readOwn(value, 'labels'));
  const number = readOwn(value, 'number');
  if (!labels || !isPositiveSafeInteger(number)) return null;
  const body = readOwn(value, 'body');
  return {
    number,
    body: typeof body === 'string' ? body : '',
    state: 'open',
    labels,
  };
}

function asAskComment(value: unknown): AskComment | null {
  if (!isPlainObject(value)) return null;
  return {
    body: readOwn(value, 'body'),
    createdAt: readOwn(value, 'createdAt'),
  };
}

function assertPostForge(forge: unknown): asserts forge is Pick<LaneForge, 'comment' | 'addLabels'> {
  if (!isHost(forge) || !hasCallable(forge, 'comment') || !hasCallable(forge, 'addLabels')) {
    throw new TypeError(POST_FORGE_ERROR);
  }
}

function assertSettleForge(
  forge: unknown,
): asserts forge is Pick<LaneForge, 'listIssues' | 'listComments' | 'comment' | 'addLabels' | 'removeLabels'> {
  if (
    !isHost(forge)
    || !hasCallable(forge, 'listIssues')
    || !hasCallable(forge, 'listComments')
    || !hasCallable(forge, 'comment')
    || !hasCallable(forge, 'addLabels')
    || !hasCallable(forge, 'removeLabels')
  ) {
    throw new TypeError(SETTLE_FORGE_ERROR);
  }
}

function ownString(record: object, key: string): string | undefined {
  const value = readOwn(record, key);
  return typeof value === 'string' ? value : undefined;
}

function callableEnqueue(inbox: unknown): ((entry: unknown) => unknown) | null {
  if (!isHost(inbox)) return null;
  const enqueue = readProperty(inbox, 'enqueue');
  return typeof enqueue === 'function' ? enqueue as (entry: unknown) => unknown : null;
}

export async function postAsk(
  forge: LaneForge,
  issue: number,
  ask: Ask,
  options?: { inbox?: SupervisorInbox; slug?: string; laneId?: string; title?: string; now?: () => number },
): Promise<void> {
  assertPostForge(forge);
  if (!isPositiveSafeInteger(issue)) throw new TypeError(ISSUE_ERROR);
  const normalized = normalizeAsk(ask);
  const optionRecord = isPlainObject(options) ? options : null;
  await forge.comment(issue, formatAsk(normalized));
  await forge.addLabels(issue, ['ss:ask']);
  const now = optionRecord ? readOwn(optionRecord, 'now') : undefined;
  const nowMs = typeof now === 'function' ? now() : undefined;
  const createdAt = typeof nowMs === 'number' && Number.isFinite(nowMs) && Math.abs(nowMs) <= MAX_DATE_MS
    ? new Date(nowMs).toISOString()
    : undefined;
  const inbox = optionRecord ? readOwn(optionRecord, 'inbox') : undefined;
  const enqueue = callableEnqueue(inbox);
  if (enqueue && optionRecord) {
    enqueue.call(inbox, {
      kind: 'ask',
      issue,
      slug: ownString(optionRecord, 'slug'),
      laneId: ownString(optionRecord, 'laneId'),
      title: ownString(optionRecord, 'title'),
      ask: normalized,
      createdAt,
    });
  }
}

export async function settleAsks(forge: LaneForge, now: number): Promise<number> {
  assertSettleForge(forge);
  let settled = 0;
  const issues = readList(await forge.listIssues());
  if (!issues) return settled;
  const nowMs = typeof now === 'number' && Number.isFinite(now) ? now : null;
  for (const rawIssue of issues) {
    const issue = asAskIssue(rawIssue);
    if (!issue || (!issueHasLabel(issue, 'ss:ask') && !issueHasLabel(issue, 'rt:ask'))) continue;
    const listed = readList(await forge.listComments(issue.number));
    if (!listed) continue;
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
    if (nowMs === null) continue;
    if (typeof askComment.createdAt !== 'string') continue;
    const due = Date.parse(askComment.createdAt) + timeoutMs(ask.timeout);
    if (!Number.isFinite(due) || due > nowMs) continue;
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
