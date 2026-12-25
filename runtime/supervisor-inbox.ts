/** Supervisor-session inbox: lane blocks and asks the owner answers in the session. */
import { randomUUID } from 'node:crypto';
import { closeSync, fsyncSync, mkdirSync, openSync, writeSync } from 'node:fs';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

import type { Ask } from './ask.ts';
import { readJsonlJournal } from './inbox.ts';
import type { LaneForge } from './lanes.ts';
import { supervisorSessionDir } from './registry.ts';

export type InboxEntryKind = 'block' | 'ask' | 'message';
export type InboxEntryStatus = 'pending' | 'resolved';

export type SupervisorInboxResolution = {
  by: string;
  reply: string;
  action: 'resume' | 'block';
  resolvedAt: string;
};

export type SupervisorNotice = {
  id: string;
  kind: InboxEntryKind;
  status: InboxEntryStatus;
  issue: number;
  slug?: string;
  laneId?: string;
  title?: string;
  reason?: string;
  ask?: Ask;
  channel?: string;
  sender?: string;
  externalId?: string;
  createdAt: string;
  resolution?: SupervisorInboxResolution;
  appliedAt?: string;
};

export type EnqueueNotice = {
  kind: InboxEntryKind;
  issue: number;
  slug?: string;
  laneId?: string;
  title?: string;
  reason?: string;
  ask?: Ask;
  channel?: string;
  sender?: string;
  externalId?: string;
  createdAt?: string;
};

export type NoticeFilter = {
  status?: InboxEntryStatus;
  kind?: InboxEntryKind;
  issue?: number;
  slug?: string;
  unappliedOnly?: boolean;
};

export type ReplyTarget = string | { id?: string; issue?: number; slug?: string };

export type ReplyNotice = {
  reply: string;
  by?: string;
  action?: 'resume' | 'block';
  resolvedAt?: string;
};

export type SupervisorInbox = {
  path: string | null;
  enqueue(input: EnqueueNotice): SupervisorNotice;
  list(filter?: NoticeFilter): SupervisorNotice[];
  pending(slug?: string): SupervisorNotice[];
  hasPending(issue: number, slug?: string): boolean;
  get(id: string): SupervisorNotice | undefined;
  reply(target: ReplyTarget, input: ReplyNotice): SupervisorNotice | null;
  markApplied(id: string, appliedAt?: string): boolean;
};

type JournalLine =
  | { type: 'enqueue'; entry: SupervisorNotice }
  | { type: 'resolve'; id: string; resolution: SupervisorInboxResolution }
  | { type: 'applied'; id: string; appliedAt: string };

export type SupervisorInboxCursor = {
  lastId?: string | null;
  updatedAt: string;
  [key: string]: unknown;
};

const MAX_DATE_MS = 8.64e15;
const LABEL_PREFIXES = ['ss:', 'rt:'] as const;
const NOTICE_STRING_FIELDS = ['slug', 'laneId', 'title', 'reason', 'channel', 'sender', 'externalId', 'appliedAt'] as const;
const ASK_STRING_FIELDS = ['question', 'defaultOption', 'timeout'] as const;

/** Object.prototype or null-prototype dictionaries only. Built-ins and class instances are not plain. */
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
  return (typeof value === 'object' && value !== null) || typeof value === 'function';
}

function hasOwn(record: object, key: string): boolean {
  try {
    return Object.hasOwn(record, key);
  } catch {
    return false;
  }
}

/** Own-property read. Inherited keys and throwing getters are missing fields, never an unhandled TypeError. */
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

function ownKeys(record: object): string[] {
  try {
    return Object.keys(record);
  } catch {
    return [];
  }
}

/** Symbol, Object.create(null), and throwing toString/valueOf must not throw. */
function safeString(value: unknown): string {
  try {
    if (typeof value === 'string') return value;
    if (typeof value === 'number' || typeof value === 'boolean' || typeof value === 'bigint' || typeof value === 'undefined') {
      return String(value);
    }
    if (typeof value === 'symbol') return Symbol.prototype.toString.call(value);
    if (value === null) return 'null';
    return Object.prototype.toString.call(value);
  } catch {
    return 'unknown';
  }
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function isValidKind(value: unknown): value is InboxEntryKind {
  return value === 'block' || value === 'ask' || value === 'message';
}

function isValidStatus(value: unknown): value is InboxEntryStatus {
  return value === 'pending' || value === 'resolved';
}

function isSafeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value);
}

function invokeNow(now: unknown): number | undefined {
  if (typeof now !== 'function') return undefined;
  try {
    const value: unknown = Reflect.apply(now, undefined, []);
    return typeof value === 'number' ? value : undefined;
  } catch {
    return undefined;
  }
}

function formatIsoTimestamp(value: unknown): string {
  const ms = typeof value === 'number' && Number.isFinite(value) && Math.abs(value) <= MAX_DATE_MS
    ? value
    : Date.now();
  try {
    const date = new Date(ms);
    const time = date.getTime();
    if (!Number.isFinite(time) || Math.abs(time) > MAX_DATE_MS) return new Date().toISOString();
    return date.toISOString();
  } catch {
    try {
      return new Date().toISOString();
    } catch {
      return '1970-01-01T00:00:00.000Z';
    }
  }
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
      if (!Object.hasOwn(value, i)) {
        out.push(undefined);
        continue;
      }
      out.push(value[i]);
    } catch {
      out.push(undefined);
    }
  }
  return out;
}

function readStringArray(value: unknown): string[] | null {
  const list = readList(value);
  if (!list) return null;
  const out: string[] = [];
  for (const item of list) {
    if (typeof item !== 'string') return null;
    out.push(item);
  }
  return out;
}

function optionalOwnString(record: object, key: string, label: string): string | undefined {
  if (!hasOwn(record, key)) return undefined;
  const value = readOwn(record, key);
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'string') {
    throw new TypeError(`${label} must be a string (${safeString(value)})`);
  }
  return value;
}

function readAsk(value: unknown, label: string): Ask | undefined {
  if (value === undefined || value === null) return undefined;
  if (!isPlainObject(value) || !hasOwn(value, 'options')) {
    throw new TypeError(`${label} must be a plain object with string[] options`);
  }
  const options = readStringArray(readOwn(value, 'options'));
  if (!options) {
    throw new TypeError(`${label} must be a plain object with string[] options`);
  }
  const ask = { options: [...options] } as Ask;
  for (const key of ASK_STRING_FIELDS) {
    if (!hasOwn(value, key)) continue;
    const field = readOwn(value, key);
    if (field === undefined) continue;
    if (typeof field !== 'string') {
      throw new TypeError(`${label}.${key} must be a string (${safeString(field)})`);
    }
    ask[key] = field;
  }
  return ask;
}

function isValidResolution(value: unknown): value is SupervisorInboxResolution {
  if (!isPlainObject(value)) return false;
  if (typeof readOwn(value, 'by') !== 'string') return false;
  if (typeof readOwn(value, 'reply') !== 'string') return false;
  const action = readOwn(value, 'action');
  if (action !== 'resume' && action !== 'block') return false;
  if (!isNonEmptyString(readOwn(value, 'resolvedAt'))) return false;
  return true;
}

function copyResolution(value: object): SupervisorInboxResolution {
  return {
    by: readOwn(value, 'by') as string,
    reply: readOwn(value, 'reply') as string,
    action: readOwn(value, 'action') as 'resume' | 'block',
    resolvedAt: readOwn(value, 'resolvedAt') as string,
  };
}

function sessionDir(home: unknown, supervisor: unknown): string {
  try {
    return supervisorSessionDir(home as string, supervisor as string | undefined);
  } catch (err) {
    if (err instanceof TypeError || err instanceof RangeError) {
      throw new Error(`invalid supervisor inbox path (${safeString(err)})`);
    }
    throw err;
  }
}

export function supervisorInboxPath(home: string, supervisor?: string): string {
  return join(sessionDir(home, supervisor), 'inbox.jsonl');
}

export function supervisorInboxCursorPath(home: string, supervisor?: string): string {
  return join(sessionDir(home, supervisor), 'inbox-cursor.json');
}

function cursorFromRecord(record: object): SupervisorInboxCursor | null {
  const updatedAt = readOwn(record, 'updatedAt');
  if (!isNonEmptyString(updatedAt)) return null;
  const cursor: SupervisorInboxCursor = { updatedAt };
  if (hasOwn(record, 'lastId')) {
    const lastId = readOwn(record, 'lastId');
    if (lastId !== null && typeof lastId !== 'string') return null;
    cursor.lastId = lastId as string | null;
  }
  for (const key of ownKeys(record)) {
    if (key === 'updatedAt' || key === 'lastId') continue;
    const value = readOwn(record, key);
    if (value !== undefined) cursor[key] = value;
  }
  return cursor;
}

export async function loadSupervisorInboxCursor(
  home: string,
  supervisor?: string,
): Promise<SupervisorInboxCursor | null> {
  try {
    const parsed: unknown = JSON.parse(await readFile(supervisorInboxCursorPath(home, supervisor), 'utf8'));
    if (!isPlainObject(parsed)) return null;
    return cursorFromRecord(parsed);
  } catch (err) {
    if (err instanceof TypeError || err instanceof RangeError) return null;
    if (err instanceof Error && /invalid supervisor name|home must be a non-blank string|invalid supervisor inbox path/.test(err.message)) {
      throw err;
    }
    return null;
  }
}

function assertCursor(cursor: unknown): SupervisorInboxCursor {
  if (!isPlainObject(cursor)) {
    throw new TypeError(`supervisor inbox cursor must be a plain object (${safeString(cursor)})`);
  }
  const normalized = cursorFromRecord(cursor);
  if (!normalized) {
    throw new TypeError('supervisor inbox cursor updatedAt must be a non-empty string and lastId must be a string or null');
  }
  return normalized;
}

function cursorJson(cursor: SupervisorInboxCursor): string {
  try {
    const text = JSON.stringify(cursor, null, 2);
    if (typeof text !== 'string') {
      throw new TypeError('supervisor inbox cursor is not JSON-serializable');
    }
    return `${text}\n`;
  } catch (err) {
    if (err instanceof TypeError && err.message === 'supervisor inbox cursor is not JSON-serializable') throw err;
    throw new TypeError(`supervisor inbox cursor is not JSON-serializable (${safeString(err)})`);
  }
}

export async function saveSupervisorInboxCursor(
  home: string,
  cursor: SupervisorInboxCursor,
  supervisor?: string,
): Promise<void> {
  const payload = assertCursor(cursor);
  const path = supervisorInboxCursorPath(home, supervisor);
  await mkdir(dirname(path), { recursive: true });
  const tmp = `${path}.${randomUUID()}.tmp`;
  try {
    await writeFile(tmp, cursorJson(payload));
    await rename(tmp, path);
  } catch (err) {
    await rm(tmp, { force: true }).catch(() => {});
    throw err;
  }
}

export async function clearSupervisorInboxCursor(home: string, supervisor?: string): Promise<void> {
  await rm(supervisorInboxCursorPath(home, supervisor), { force: true });
}

function cloneNotice(entry: SupervisorNotice): SupervisorNotice {
  try {
    const ask = entry.ask;
    const resolution = entry.resolution;
    return {
      ...entry,
      ask: ask ? { ...ask, options: Array.isArray(ask.options) ? [...ask.options] : [] } : undefined,
      resolution: resolution ? { ...resolution } : undefined,
    };
  } catch {
    return {
      id: entry.id,
      kind: entry.kind,
      status: entry.status,
      issue: entry.issue,
      createdAt: entry.createdAt,
    };
  }
}

function slugMatches(entrySlug: string | undefined, filterSlug: unknown): boolean {
  if (!filterSlug || !entrySlug) return true;
  return entrySlug === filterSlug;
}

function journalText(slice: unknown): string | object {
  if (isPlainObject(slice)) return slice;
  if (typeof slice === 'string') return slice;
  if (Buffer.isBuffer(slice) || slice instanceof Uint8Array) {
    try {
      return Buffer.from(slice).toString('utf8');
    } catch (err) {
      throw new TypeError(`supervisor inbox record must be a Buffer or string (${safeString(err)})`);
    }
  }
  throw new TypeError(`supervisor inbox record must be a Buffer or string (${safeString(slice)})`);
}

function noticeFromEntry(entry: object): SupervisorNotice {
  const id = readOwn(entry, 'id');
  if (!isNonEmptyString(id)) {
    throw new TypeError('supervisor inbox enqueue entry.id must be a non-empty string');
  }
  const kind = readOwn(entry, 'kind');
  if (!isValidKind(kind)) {
    throw new TypeError(`supervisor inbox enqueue entry.kind is invalid: ${safeString(kind)}`);
  }
  const status = readOwn(entry, 'status');
  if (!isValidStatus(status)) {
    throw new TypeError(`supervisor inbox enqueue entry.status is invalid: ${safeString(status)}`);
  }
  const issue = readOwn(entry, 'issue');
  if (!isSafeInteger(issue)) {
    throw new TypeError('supervisor inbox enqueue entry.issue must be a safe integer');
  }
  const createdAt = readOwn(entry, 'createdAt');
  if (!isNonEmptyString(createdAt)) {
    throw new TypeError('supervisor inbox enqueue entry.createdAt must be a non-empty string');
  }
  const ask = hasOwn(entry, 'ask') ? readAsk(readOwn(entry, 'ask'), 'supervisor inbox enqueue entry.ask') : undefined;
  if (hasOwn(entry, 'ask') && readOwn(entry, 'ask') !== undefined && !ask) {
    throw new TypeError('supervisor inbox enqueue entry.ask must be a plain object with string[] options');
  }
  const resolutionValue = hasOwn(entry, 'resolution') ? readOwn(entry, 'resolution') : undefined;
  if (resolutionValue !== undefined && !isValidResolution(resolutionValue)) {
    throw new TypeError('supervisor inbox enqueue entry.resolution is invalid');
  }
  const notice: SupervisorNotice = {
    id,
    kind,
    status,
    issue,
    createdAt,
    ...(ask ? { ask } : {}),
    ...(resolutionValue ? { resolution: copyResolution(resolutionValue) } : {}),
  };
  for (const key of NOTICE_STRING_FIELDS) {
    const value = optionalOwnString(entry, key, `supervisor inbox enqueue entry.${key}`);
    if (value !== undefined) notice[key] = value;
  }
  return notice;
}

function parseRecord(raw: unknown): JournalLine {
  if (!isPlainObject(raw)) {
    throw new TypeError('supervisor inbox record must be a plain object');
  }
  const type = readOwn(raw, 'type');
  if (type === 'enqueue') {
    const entry = readOwn(raw, 'entry');
    if (!isPlainObject(entry)) {
      throw new TypeError('supervisor inbox enqueue record must have a plain-object entry');
    }
    return { type: 'enqueue', entry: noticeFromEntry(entry) };
  }
  if (type === 'resolve') {
    const id = readOwn(raw, 'id');
    if (!isNonEmptyString(id)) {
      throw new TypeError('supervisor inbox resolve id must be a non-empty string');
    }
    const resolution = readOwn(raw, 'resolution');
    if (!isValidResolution(resolution)) {
      throw new TypeError('supervisor inbox resolve resolution is invalid');
    }
    return { type: 'resolve', id, resolution: copyResolution(resolution) };
  }
  if (type === 'applied') {
    const id = readOwn(raw, 'id');
    if (!isNonEmptyString(id)) {
      throw new TypeError('supervisor inbox applied id must be a non-empty string');
    }
    const appliedAt = readOwn(raw, 'appliedAt');
    if (!isNonEmptyString(appliedAt)) {
      throw new TypeError('supervisor inbox applied appliedAt must be a non-empty string');
    }
    return { type: 'applied', id, appliedAt };
  }
  throw new TypeError(`unknown supervisor inbox record: ${safeString(type)}`);
}

export function parseJournalLine(slice: Buffer): JournalLine {
  const decoded = journalText(slice);
  if (typeof decoded !== 'string') return parseRecord(decoded);
  let raw: unknown;
  try {
    raw = JSON.parse(decoded);
  } catch (err) {
    if (err instanceof SyntaxError) throw err;
    throw new TypeError(`supervisor inbox record is invalid JSON (${safeString(err)})`);
  }
  return parseRecord(raw);
}

function createStore(file: string | null, initial: JournalLine[], nowSource: unknown): SupervisorInbox {
  const entries = new Map<string, SupervisorNotice>();
  const order: string[] = [];
  let seq = 0;
  const clock = () => formatIsoTimestamp(invokeNow(nowSource));

  const applyRecord = (line: JournalLine) => {
    if (line.type === 'enqueue') {
      if (!entries.has(line.entry.id)) {
        order.push(line.entry.id);
        entries.set(line.entry.id, cloneNotice(line.entry));
      }
      const tail = Number(line.entry.id.split(':').pop());
      if (Number.isSafeInteger(tail) && tail > 0) {
        seq = Math.max(seq, tail);
      }
      return;
    }
    const existing = entries.get(line.id);
    if (!existing) return;
    if (line.type === 'resolve') {
      existing.status = 'resolved';
      existing.resolution = { ...line.resolution };
      return;
    }
    existing.appliedAt = line.appliedAt;
  };

  for (const line of initial) applyRecord(line);

  const appendRecord = (record: JournalLine) => {
    if (file) {
      mkdirSync(dirname(file), { recursive: true });
      const fd = openSync(file, 'a');
      try {
        writeSync(fd, `${JSON.stringify(record)}\n`);
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
    }
    applyRecord(record);
  };

  const list = (filter?: NoticeFilter): SupervisorNotice[] => {
    const record = isPlainObject(filter) ? filter : null;
    const status = record && hasOwn(record, 'status') ? readOwn(record, 'status') : undefined;
    const kind = record && hasOwn(record, 'kind') ? readOwn(record, 'kind') : undefined;
    const issue = record && hasOwn(record, 'issue') ? readOwn(record, 'issue') : undefined;
    const slug = record && hasOwn(record, 'slug') ? readOwn(record, 'slug') : undefined;
    const unappliedOnly = record && hasOwn(record, 'unappliedOnly') ? readOwn(record, 'unappliedOnly') : undefined;
    const out: SupervisorNotice[] = [];
    for (const id of order) {
      const entry = entries.get(id);
      if (!entry) continue;
      if (status && entry.status !== status) continue;
      if (kind && entry.kind !== kind) continue;
      if (issue != null && entry.issue !== issue) continue;
      if (!slugMatches(entry.slug, slug)) continue;
      if (unappliedOnly && entry.appliedAt) continue;
      out.push(cloneNotice(entry));
    }
    return out;
  };

  const findTarget = (target: unknown): SupervisorNotice | undefined => {
    if (typeof target === 'string') {
      if (!target) return undefined;
      const hit = entries.get(target);
      return hit?.status === 'pending' ? hit : undefined;
    }
    if (!isPlainObject(target)) return undefined;
    const id = hasOwn(target, 'id') ? readOwn(target, 'id') : undefined;
    if (id) {
      if (typeof id !== 'string') return undefined;
      const hit = entries.get(id);
      return hit?.status === 'pending' ? hit : undefined;
    }
    const issue = hasOwn(target, 'issue') ? readOwn(target, 'issue') : undefined;
    const slug = hasOwn(target, 'slug') ? readOwn(target, 'slug') : undefined;
    for (let i = order.length - 1; i >= 0; i -= 1) {
      const hit = entries.get(order[i]);
      if (!hit || hit.status !== 'pending') continue;
      if (hit.kind !== 'block' && hit.kind !== 'ask') continue;
      if (issue != null && hit.issue !== issue) continue;
      if (!slugMatches(hit.slug, slug)) continue;
      return hit;
    }
    return undefined;
  };

  return {
    path: file,

    enqueue(input) {
      if (!isPlainObject(input)) {
        throw new TypeError(`supervisor inbox enqueue input must be a plain object (${safeString(input)})`);
      }
      const kind = hasOwn(input, 'kind') ? readOwn(input, 'kind') : undefined;
      if (!isValidKind(kind)) {
        throw new TypeError(`supervisor inbox enqueue input.kind is invalid: ${safeString(kind)}`);
      }
      const slug = optionalOwnString(input, 'slug', 'supervisor inbox enqueue input.slug');
      const laneId = optionalOwnString(input, 'laneId', 'supervisor inbox enqueue input.laneId');
      const title = optionalOwnString(input, 'title', 'supervisor inbox enqueue input.title');
      const reason = optionalOwnString(input, 'reason', 'supervisor inbox enqueue input.reason');
      const channel = optionalOwnString(input, 'channel', 'supervisor inbox enqueue input.channel');
      const sender = optionalOwnString(input, 'sender', 'supervisor inbox enqueue input.sender');
      const externalId = optionalOwnString(input, 'externalId', 'supervisor inbox enqueue input.externalId');
      const ask = hasOwn(input, 'ask') ? readAsk(readOwn(input, 'ask'), 'supervisor inbox enqueue input.ask') : undefined;
      const issueRaw = hasOwn(input, 'issue') ? readOwn(input, 'issue') : undefined;
      const issue = isSafeInteger(issueRaw) ? issueRaw : 0;
      if (externalId) {
        for (const id of order) {
          const hit = entries.get(id);
          if (
            hit
            && hit.externalId === externalId
            && (!channel || !hit.channel || hit.channel === channel)
          ) {
            return cloneNotice(hit);
          }
        }
      }
      if (kind !== 'message') {
        const existing = list({ status: 'pending', kind, issue, slug })[0];
        if (existing) return existing;
      }
      const createdAtRaw = hasOwn(input, 'createdAt') ? readOwn(input, 'createdAt') : undefined;
      const at = isNonEmptyString(createdAtRaw) ? createdAtRaw : clock();
      const nextSeq = seq + 1;
      const id = `${kind}:${slug ?? 'default'}:${issue}:${nextSeq}`;
      const entry: SupervisorNotice = {
        id,
        kind,
        status: 'pending',
        issue,
        ...(slug ? { slug } : {}),
        ...(laneId ? { laneId } : {}),
        ...(title ? { title } : {}),
        ...(reason ? { reason } : {}),
        ...(ask ? { ask } : {}),
        ...(channel ? { channel } : {}),
        ...(sender ? { sender } : {}),
        ...(externalId ? { externalId } : {}),
        createdAt: at,
      };
      appendRecord({ type: 'enqueue', entry });
      return cloneNotice(entries.get(id)!);
    },

    list,
    pending(slug) {
      return list({ status: 'pending', slug });
    },
    hasPending(issue, slug) {
      return list({ status: 'pending', issue, slug }).some(
        (entry) => entry.kind === 'block' || entry.kind === 'ask',
      );
    },
    get(id) {
      if (typeof id !== 'string' || !id) return undefined;
      const hit = entries.get(id);
      return hit ? cloneNotice(hit) : undefined;
    },
    reply(target, input) {
      const hit = findTarget(target);
      if (!hit) return null;
      if (!isPlainObject(input)) {
        throw new TypeError(`supervisor inbox reply input must be a plain object (${safeString(input)})`);
      }
      const replyText = hasOwn(input, 'reply') ? readOwn(input, 'reply') : undefined;
      if (typeof replyText !== 'string') {
        throw new TypeError(`supervisor inbox reply input.reply must be a string (${safeString(replyText)})`);
      }
      const actionRaw = hasOwn(input, 'action') ? readOwn(input, 'action') : undefined;
      if (actionRaw !== undefined && actionRaw !== null && actionRaw !== 'resume' && actionRaw !== 'block') {
        throw new TypeError(`supervisor inbox reply input.action is invalid: ${safeString(actionRaw)}`);
      }
      const normalized = replyText.trim().toLowerCase();
      const action: 'resume' | 'block' = actionRaw === 'resume' || actionRaw === 'block'
        ? actionRaw
        : (hit.kind === 'ask' && normalized === 'block' ? 'block' : 'resume');
      const byRaw = hasOwn(input, 'by') ? readOwn(input, 'by') : undefined;
      const by = typeof byRaw === 'string' && byRaw.trim() ? byRaw.trim() : 'owner';
      const resolvedAtRaw = hasOwn(input, 'resolvedAt') ? readOwn(input, 'resolvedAt') : undefined;
      const resolution: SupervisorInboxResolution = {
        by,
        reply: replyText,
        action,
        resolvedAt: isNonEmptyString(resolvedAtRaw) ? resolvedAtRaw : clock(),
      };
      appendRecord({ type: 'resolve', id: hit.id, resolution });
      return cloneNotice(entries.get(hit.id)!);
    },
    markApplied(id, appliedAt) {
      if (typeof id !== 'string' || !id) return false;
      const hit = entries.get(id);
      if (!hit || hit.appliedAt) return false;
      const at = isNonEmptyString(appliedAt) ? appliedAt : clock();
      appendRecord({ type: 'applied', id, appliedAt: at });
      return true;
    },
  };
}

function optionRecord(options: unknown): object | null {
  return isPlainObject(options) ? options : null;
}

export function openSupervisorInbox(
  home: string,
  options: { now?: () => number; supervisor?: string } = {},
): SupervisorInbox {
  const record = optionRecord(options);
  const supervisor = record && hasOwn(record, 'supervisor') ? readOwn(record, 'supervisor') : undefined;
  const now = record && hasOwn(record, 'now') ? readOwn(record, 'now') : Date.now;
  const file = supervisorInboxPath(home, supervisor as string | undefined);
  const lines = readJsonlJournal(file, parseJournalLine);
  return createStore(file, lines, now);
}

export function createInMemorySupervisorInbox(options: { now?: () => number } = {}): SupervisorInbox {
  const record = optionRecord(options);
  const now = record && hasOwn(record, 'now') ? readOwn(record, 'now') : Date.now;
  return createStore(null, [], now);
}

export function hasLabel(labels: readonly string[], name: string): boolean {
  const list = readList(labels);
  if (!list || typeof name !== 'string') return false;
  return LABEL_PREFIXES.some((prefix) => list.includes(`${prefix}${name}`));
}

export function matchingLabels(labels: readonly string[], names: readonly string[]): string[] {
  const labelList = readList(labels);
  const nameList = readList(names);
  if (!labelList || !nameList) return [];
  const wanted = new Set<string>();
  for (const name of nameList) {
    if (typeof name !== 'string') continue;
    for (const prefix of LABEL_PREFIXES) wanted.add(`${prefix}${name}`);
  }
  return labelList.filter((label): label is string => typeof label === 'string' && wanted.has(label));
}

function callable(record: object, key: string): ((...args: unknown[]) => unknown) | null {
  const fn = readProperty(record, key);
  return typeof fn === 'function' ? fn as (...args: unknown[]) => unknown : null;
}

function readOpenIssues(value: unknown): { has(issue: number): boolean } | null {
  if (value instanceof Set) {
    return {
      has(issue: number) {
        try {
          return value.has(issue);
        } catch {
          return false;
        }
      },
    };
  }
  const list = readList(value);
  if (list) {
    const numbers = new Set(list.filter((item): item is number => typeof item === 'number'));
    return { has: (issue) => numbers.has(issue) };
  }
  if (!isHost(value)) return null;
  const has = readProperty(value, 'has');
  if (typeof has !== 'function') return null;
  return {
    has(issue: number) {
      try {
        return Boolean(Reflect.apply(has, value, [issue]));
      } catch {
        return false;
      }
    },
  };
}

function asNotice(value: unknown): SupervisorNotice | null {
  if (!isPlainObject(value)) return null;
  const id = readOwn(value, 'id');
  const kind = readOwn(value, 'kind');
  const issue = readOwn(value, 'issue');
  if (!isNonEmptyString(id) || !isValidKind(kind) || !isSafeInteger(issue)) return null;
  const slug = readOwn(value, 'slug');
  return {
    id,
    kind,
    issue,
    status: readOwn(value, 'status') === 'resolved' ? 'resolved' : 'pending',
    createdAt: typeof readOwn(value, 'createdAt') === 'string' ? readOwn(value, 'createdAt') as string : '',
    ...(typeof slug === 'string' ? { slug } : {}),
  };
}

/** Auto-resolve pending block/ask notices for closed issues and mark them applied. */
export function resolveClosedIssueNotices(input: {
  inbox: SupervisorInbox;
  issue?: number;
  openIssues?: ReadonlySet<number>;
  slug?: string;
  matchUnspecifiedSlug?: boolean;
  onlyUnspecifiedSlug?: boolean;
  by?: string;
  reply?: string;
  now?: number;
}): SupervisorNotice[] {
  if (!isPlainObject(input)) return [];
  const inbox = readOwn(input, 'inbox');
  if (!isHost(inbox)) return [];
  const list = callable(inbox, 'list');
  const reply = callable(inbox, 'reply');
  const markApplied = callable(inbox, 'markApplied');
  const get = callable(inbox, 'get');
  if (!list || !reply || !markApplied || !get) return [];

  const issue = hasOwn(input, 'issue') ? readOwn(input, 'issue') : undefined;
  const openIssues = readOpenIssues(hasOwn(input, 'openIssues') ? readOwn(input, 'openIssues') : undefined);
  if (issue == null && !openIssues) return [];
  const slug = hasOwn(input, 'slug') ? readOwn(input, 'slug') : undefined;
  const onlyUnspecifiedSlug = hasOwn(input, 'onlyUnspecifiedSlug') ? readOwn(input, 'onlyUnspecifiedSlug') : undefined;
  const matchUnspecifiedSlug = hasOwn(input, 'matchUnspecifiedSlug') ? readOwn(input, 'matchUnspecifiedSlug') : undefined;
  const byRaw = hasOwn(input, 'by') ? readOwn(input, 'by') : undefined;
  const replyRaw = hasOwn(input, 'reply') ? readOwn(input, 'reply') : undefined;
  const now = hasOwn(input, 'now') ? readOwn(input, 'now') : undefined;

  let pendingRaw: unknown;
  try {
    pendingRaw = Reflect.apply(list, inbox, [{
      status: 'pending',
      ...(issue != null ? { issue: typeof issue === 'number' ? issue : Number.NaN } : {}),
    }]);
  } catch (err) {
    if (err instanceof TypeError || err instanceof RangeError) return [];
    throw err;
  }
  const pending = readList(pendingRaw);
  if (!pending) return [];

  const at = formatIsoTimestamp(now);
  const by = typeof byRaw === 'string' && byRaw.trim() ? byRaw.trim() : 'system';
  const replyText = typeof replyRaw === 'string' ? replyRaw : 'Issue closed';
  const resolved: SupervisorNotice[] = [];

  for (const raw of pending) {
    const entry = asNotice(raw);
    if (!entry || (entry.kind !== 'block' && entry.kind !== 'ask')) continue;
    if (onlyUnspecifiedSlug) {
      if (entry.slug) continue;
    } else if (slug) {
      if (matchUnspecifiedSlug === false) {
        if (entry.slug !== slug) continue;
      } else if (!slugMatches(entry.slug, slug)) {
        continue;
      }
    }
    if (issue != null) {
      if (entry.issue !== issue) continue;
    } else if (openIssues?.has(entry.issue)) {
      continue;
    }
    let next: unknown;
    try {
      next = Reflect.apply(reply, inbox, [entry.id, {
        by,
        reply: replyText,
        action: 'resume',
        resolvedAt: at,
      }]);
    } catch (err) {
      if (err instanceof TypeError || err instanceof RangeError) continue;
      throw err;
    }
    if (!isPlainObject(next)) continue;
    const nextId = readOwn(next, 'id');
    if (typeof nextId !== 'string' || !nextId) continue;
    try {
      Reflect.apply(markApplied, inbox, [nextId, at]);
      const loaded = Reflect.apply(get, inbox, [nextId]);
      if (isPlainObject(loaded) && typeof readOwn(loaded, 'id') === 'string') {
        resolved.push(loaded as SupervisorNotice);
        continue;
      }
      if (isPlainObject(next) && typeof readOwn(next, 'id') === 'string') {
        resolved.push({ ...(next as SupervisorNotice), appliedAt: at });
      }
    } catch (err) {
      if (err instanceof TypeError || err instanceof RangeError) continue;
      throw err;
    }
  }
  return resolved;
}

function issueRow(value: unknown): { number: number; state: unknown; labels: string[] } | null {
  if (!isPlainObject(value)) return null;
  const number = readOwn(value, 'number');
  if (!isSafeInteger(number)) return null;
  const labels = readList(readOwn(value, 'labels'));
  return {
    number,
    state: readOwn(value, 'state'),
    labels: labels ? labels.filter((label): label is string => typeof label === 'string') : [],
  };
}

async function callForge(forge: object, method: string, args: unknown[]): Promise<boolean> {
  const fn = readProperty(forge, method);
  if (typeof fn !== 'function') return false;
  await Reflect.apply(fn, forge, args);
  return true;
}

/** Apply resolved notices: clear mirrored labels and re-queue, or keep the block mirror. */
export async function applyInboxResolutions(input: {
  inbox: SupervisorInbox;
  forge: LaneForge;
  slug?: string;
  mirrorLabels?: boolean;
  now?: number;
}): Promise<{ resumed: number[]; blocked: number[] }> {
  const empty = { resumed: [] as number[], blocked: [] as number[] };
  if (!isPlainObject(input)) return empty;
  const inbox = readOwn(input, 'inbox');
  if (!isHost(inbox) || typeof readProperty(inbox, 'list') !== 'function' || typeof readProperty(inbox, 'markApplied') !== 'function') {
    return empty;
  }
  const slug = hasOwn(input, 'slug') ? readOwn(input, 'slug') : undefined;
  const mirrorRaw = hasOwn(input, 'mirrorLabels') ? readOwn(input, 'mirrorLabels') : undefined;
  const mirrorLabels = mirrorRaw ?? true;
  const now = hasOwn(input, 'now') ? readOwn(input, 'now') : undefined;

  let listed: unknown;
  try {
    listed = Reflect.apply(readProperty(inbox, 'list') as (...args: unknown[]) => unknown, inbox, [{
      status: 'resolved',
      unappliedOnly: true,
      slug,
    }]);
  } catch (err) {
    if (err instanceof TypeError || err instanceof RangeError) return empty;
    throw err;
  }
  const pendingApply = (readList(listed) ?? []).filter((entry) => {
    if (!isPlainObject(entry)) return false;
    const kind = readOwn(entry, 'kind');
    return kind === 'block' || kind === 'ask';
  });
  const resumed: number[] = [];
  const blocked: number[] = [];
  if (!pendingApply.length) return { resumed, blocked };

  const forge = readOwn(input, 'forge');
  if (!isHost(forge) || typeof readProperty(forge, 'listIssues') !== 'function') {
    return { resumed, blocked };
  }
  let issuesRaw: unknown;
  try {
    issuesRaw = await Reflect.apply(readProperty(forge, 'listIssues') as (...args: unknown[]) => unknown, forge, []);
  } catch (err) {
    if (err instanceof TypeError || err instanceof RangeError) return { resumed, blocked };
    throw err;
  }
  if (!Array.isArray(issuesRaw)) return { resumed, blocked };
  const issues = readList(issuesRaw) ?? [];
  const appliedAt = formatIsoTimestamp(now);
  const markApplied = readProperty(inbox, 'markApplied') as (id: string, at: string) => unknown;
  // Later notices in this batch must see labels earlier notices added or removed.
  // Keep that on a local copy so the shared listIssues row is never mutated.
  const carriedLabels = new Map<number, readonly string[]>();

  for (const rawEntry of pendingApply) {
    if (!isPlainObject(rawEntry)) continue;
    const entryId = readOwn(rawEntry, 'id');
    const entryIssue = readOwn(rawEntry, 'issue');
    const entrySlug = readOwn(rawEntry, 'slug');
    if (typeof entryId !== 'string' || !entryId || !isSafeInteger(entryIssue)) continue;
    const issue = issues.map(issueRow).find((row) => row?.number === entryIssue) ?? null;
    if (!issue) {
      if (!slug || entrySlug === slug) {
        try {
          Reflect.apply(markApplied, inbox, [entryId, appliedAt]);
        } catch (err) {
          if (err instanceof TypeError || err instanceof RangeError) continue;
          throw err;
        }
      }
      continue;
    }
    if (issue.state !== 'open') {
      try {
        Reflect.apply(markApplied, inbox, [entryId, appliedAt]);
      } catch (err) {
        if (err instanceof TypeError || err instanceof RangeError) continue;
        throw err;
      }
      continue;
    }
    const resolution = readOwn(rawEntry, 'resolution');
    const action = isPlainObject(resolution) && (readOwn(resolution, 'action') === 'block' || readOwn(resolution, 'action') === 'resume')
      ? readOwn(resolution, 'action')
      : 'resume';
    const by = isPlainObject(resolution) && typeof readOwn(resolution, 'by') === 'string' ? readOwn(resolution, 'by') as string : 'owner';
    const replyText = isPlainObject(resolution) && typeof readOwn(resolution, 'reply') === 'string' ? readOwn(resolution, 'reply') as string : '';
    let labels = [...(carriedLabels.get(issue.number) ?? issue.labels)];
    const remember = () => {
      carriedLabels.set(issue.number, labels);
    };
    const applyLabels = async (): Promise<boolean> => {
      if (action === 'block') {
        const toRemove = matchingLabels(labels, ['ask', 'wip', 'go']);
        if (toRemove.length && !await callForge(forge, 'removeLabels', [issue.number, toRemove])) return false;
        if (toRemove.length) {
          labels = labels.filter((label) => !toRemove.includes(label));
          remember();
        }
        if (mirrorLabels && !hasLabel(labels, 'blocked')) {
          if (!await callForge(forge, 'addLabels', [issue.number, ['ss:blocked']])) return false;
          labels = [...labels, 'ss:blocked'];
          remember();
        }
        return true;
      }
      const toRemove = matchingLabels(labels, ['blocked', 'ask']);
      if (toRemove.length && !await callForge(forge, 'removeLabels', [issue.number, toRemove])) return false;
      if (toRemove.length) {
        labels = labels.filter((label) => !toRemove.includes(label));
        remember();
      }
      if (!hasLabel(labels, 'go')) {
        if (!await callForge(forge, 'addLabels', [issue.number, ['ss:go']])) return false;
        labels = [...labels, 'ss:go'];
        remember();
      }
      return true;
    };
    try {
      if (!await applyLabels()) continue;
      if (mirrorLabels && replyText) {
        if (!await callForge(forge, 'comment', [issue.number, `Resolved: ${by}\n${replyText}`])) continue;
      }
      Reflect.apply(markApplied, inbox, [entryId, appliedAt]);
      if (action === 'block') blocked.push(issue.number);
      else resumed.push(issue.number);
    } catch (err) {
      if (err instanceof TypeError || err instanceof RangeError) continue;
      throw err;
    }
  }
  return { resumed, blocked };
}

export {
  ingestInboundMessage,
  parseInboundWebhookPayload,
  type InboundMessageInput,
  type IngestMessageResult,
} from './inbox-ingest.ts';
