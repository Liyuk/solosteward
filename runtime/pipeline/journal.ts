import { openInbox, type InboxRow } from '../inbox.ts';
import { INBOX_KIND, releaseClaimsForIssue } from '../intake.ts';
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
const symbolToString = Symbol.prototype.toString;
const objectToString = Object.prototype.toString;

type OwnRead = { present: boolean; value: unknown; threw: boolean };
type AnyFn = (...args: unknown[]) => unknown;

/** Plain objects and `Object.create(null)` dictionaries. Arrays, dates, and class instances are not. */
function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  try {
    const proto = Object.getPrototypeOf(value);
    return proto === Object.prototype || proto === null;
  } catch {
    return false;
  }
}

function isObject(value: unknown): value is object {
  return typeof value === 'object' && value !== null;
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function isPositiveSafeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

function isArrayIndex(key: string): boolean {
  const index = Number(key);
  return key.length > 0 && key.length <= 10 && Number.isInteger(index) && index >= 0 && index < 2 ** 32 - 1 && String(index) === key;
}

/** Present indexes only, so a sparse array cannot force a walk of every hole. */
function arrayIndexes(rows: object): string[] {
  try {
    return Object.getOwnPropertyNames(rows).filter(isArrayIndex).sort((a, b) => Number(a) - Number(b));
  } catch {
    return [];
  }
}

/** Own data only. Inherited keys and throwing getters are a failed read, never an unhandled throw. */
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

function ownData(record: object, key: string): unknown {
  const read = readOwn(record, key);
  return read.present && !read.threw ? read.value : undefined;
}

/** Inherited methods stay visible. A throwing getter is absent. */
function readCallable(record: object, key: string): { fn: AnyFn | null; threw: boolean } {
  try {
    const value = (record as Record<string, unknown>)[key];
    return typeof value === 'function' ? { fn: value as AnyFn, threw: false } : { fn: null, threw: false };
  } catch {
    return { fn: null, threw: true };
  }
}

function formatValue(value: unknown): string {
  try {
    if (typeof value === 'string') return JSON.stringify(value);
    if (typeof value === 'symbol') {
      try {
        return symbolToString.call(value);
      } catch {
        return 'Symbol()';
      }
    }
    if (typeof value === 'bigint' || typeof value === 'number' || typeof value === 'boolean' || value == null) {
      return String(value);
    }
    if (typeof value === 'function') return '[function]';
    return objectToString.call(value);
  } catch {
    return typeof value;
  }
}

function assertPositiveIssue(issueNumber: unknown): asserts issueNumber is number {
  if (!isPositiveSafeInteger(issueNumber)) {
    throw new TypeError(`Expected a positive safe integer issue number, got ${formatValue(issueNumber)}`);
  }
}

function assertObject(value: unknown, name: string): asserts value is object {
  if (!isObject(value)) throw new TypeError(`${name} must be an object`);
}

function assertNonEmptyString(value: unknown, name: string): asserts value is string {
  if (!isNonEmptyString(value)) throw new TypeError(`${name} must be a non-empty string`);
}

function requireOwnString(record: object, key: string, label: string): string {
  const read = readOwn(record, key);
  if (read.threw || !isNonEmptyString(read.value)) throw new TypeError(`${label} must be a non-empty string`);
  return read.value;
}

type JournalMethods = {
  applied: AnyFn;
  row: AnyFn;
  append: AnyFn;
  markApplied: AnyFn;
};

function journalMethods(inbox: object): JournalMethods {
  const methods = {} as JournalMethods;
  for (const name of JOURNAL_INBOX_METHODS) {
    const read = readCallable(inbox, name);
    if (read.threw || !read.fn) throw new TypeError(`inbox.${name} must be a function`);
    methods[name] = read.fn;
  }
  return methods;
}

function stableRow(row: object, id: string): InboxRow {
  const kind = readOwn(row, 'kind');
  const body = readOwn(row, 'body');
  if (kind.threw || body.threw) throw new TypeError('row must be a plain object');
  return { id, kind: kind.value as string, body: body.value as Record<string, unknown> };
}

function workspaceOf(ctx: object): string {
  const read = readOwn(ctx, 'workspace');
  if (read.threw || typeof read.value !== 'string' || read.value.includes('\0') || read.value.trim() === '') {
    throw new TypeError('ctx.workspace must be a non-empty string without NUL');
  }
  return read.value;
}

function forgeOf(ctx: object): { forge: object; addComment: AnyFn; addLabels: AnyFn | null } {
  const read = readOwn(ctx, 'forge');
  if (read.threw || !isObject(read.value)) throw new TypeError('ctx.forge.addComment must be a function');
  const addComment = readCallable(read.value, 'addComment');
  if (addComment.threw || !addComment.fn) throw new TypeError('ctx.forge.addComment must be a function');
  const addLabels = readCallable(read.value, 'addLabels');
  if (addLabels.threw) throw new TypeError('ctx.forge.addLabels must be a function');
  return { forge: read.value, addComment: addComment.fn, addLabels: addLabels.fn };
}

function trimmedId(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

function callOrNull(fn: AnyFn, receiver: object, arg: unknown): unknown {
  try {
    return fn.call(receiver, arg);
  } catch {
    return undefined;
  }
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
  if (!isObject(inbox)) throw new TypeError('inbox must be an object');
  const methods = journalMethods(inbox);
  if (!isPlainObject(row)) throw new TypeError('row must be a plain object');
  const id = requireOwnString(row, 'id', 'row.id');
  if (typeof effect !== 'function') throw new TypeError('effect must be a function');
  if (methods.applied.call(inbox, id)) return;
  if (!methods.row.call(inbox, id)) methods.append.call(inbox, stableRow(row, id));
  await effect();
  if (!methods.applied.call(inbox, id)) methods.markApplied.call(inbox, id);
}

export async function blockLabeled(
  ctx: RunContext,
  issueNumber: number,
  blockId: string,
  kind: string,
  body: Record<string, unknown>,
  comment: string,
): Promise<void> {
  if (!isPlainObject(ctx)) throw new TypeError('ctx must be a plain object');
  const workspace = workspaceOf(ctx);
  const forge = forgeOf(ctx);
  assertPositiveIssue(issueNumber);
  assertNonEmptyString(blockId, 'blockId');
  assertNonEmptyString(kind, 'kind');
  if (!isPlainObject(body)) throw new TypeError('body must be a plain object');
  assertNonEmptyString(comment, 'comment');
  const inbox = openInbox(workspace);
  if (!inbox.row(blockId)) {
    inbox.append({ id: blockId, kind, body });
    await forge.addComment.call(forge.forge, issueNumber, comment);
    if (forge.addLabels) await forge.addLabels.call(forge.forge, issueNumber, ['ss:blocked']);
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
    runId: ownData(result, 'runId'),
    head: ownData(result, 'head'),
    usage: ownData(result, 'usage'),
  };
}

export function implementerFailBody(issueNumber: number, result: RoleResult): Record<string, unknown> {
  assertPositiveIssue(issueNumber);
  assertObject(result, 'result');
  const body: Record<string, unknown> = {
    issue: issueNumber,
    status: ownData(result, 'status'),
    runId: ownData(result, 'runId'),
    usage: ownData(result, 'usage'),
  };
  const detail = ownData(result, 'detail');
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
  const branch = ownData(input, 'branch');
  const head = ownData(input, 'head');
  assertNonEmptyString(branch, 'input.branch');
  assertNonEmptyString(head, 'input.head');
  assertObject(result, 'result');
  return {
    issue: issueNumber,
    branch,
    head,
    status: ownData(result, 'status'),
    verdict: ownData(result, 'verdict'),
    runId: ownData(result, 'runId'),
    implementerRunId: implementerRunIdValue,
    usage: ownData(result, 'usage'),
  };
}

export function reviewIsTerminal(row: InboxRow | undefined): boolean {
  if (!isObject(row) || ownData(row, 'kind') !== INBOX_KIND.review) return false;
  const body = ownData(row, 'body');
  if (!isObject(body)) return false;
  const status = ownData(body, 'status');
  if (status === 'timeout') return true;
  if (status === 'ok') {
    const verdict = ownData(body, 'verdict');
    if (typeof verdict === 'string' && TERMINAL_REVIEW_VERDICTS.has(verdict)) return true;
  }
  return false;
}

export function implementerRunId(inbox: InboxHandle, issueNumber: number): string | null {
  if (!isObject(inbox) || !isPositiveSafeInteger(issueNumber)) return null;
  const rowFn = readCallable(inbox, 'row');
  if (rowFn.threw || !rowFn.fn) return null;
  const runRow = callOrNull(rowFn.fn, inbox, `implementer:run:${issueNumber}`);
  if (!isObject(runRow)) return null;
  const body = ownData(runRow, 'body');
  if (!isObject(body)) return null;
  const runId = ownData(body, 'runId');
  if (typeof runId !== 'string') return null;
  const trimmed = runId.trim();
  return trimmed.length > 0 ? trimmed : null;
}

export function reviewPassesMergeGate(
  row: InboxRow | undefined,
  implementerId: string | null,
  fixerId: string | null = null,
): boolean {
  if (!isObject(row) || ownData(row, 'kind') !== INBOX_KIND.review) return false;
  const body = ownData(row, 'body');
  if (!isObject(body)) return false;
  if (ownData(body, 'status') !== 'ok' || ownData(body, 'verdict') !== 'pass') return false;
  const runId = ownData(body, 'runId');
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
  if (!isObject(inbox)) return 0;
  const rowsFn = readCallable(inbox, 'rows');
  if (rowsFn.threw || !rowsFn.fn) return 0;
  let listed: unknown;
  try {
    listed = rowsFn.fn.call(inbox);
  } catch {
    return 0;
  }
  if (!Array.isArray(listed)) return 0;
  let count = 0;
  for (const index of arrayIndexes(listed)) {
    const row = ownData(listed, index);
    if (!isObject(row) || ownData(row, 'kind') !== INBOX_KIND.reviewFail) continue;
    const body = ownData(row, 'body');
    if (!isObject(body)) continue;
    if (ownData(body, 'head') === trimmed) count += 1;
  }
  return count;
}
