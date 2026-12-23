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

export function supervisorInboxPath(home: string, supervisor?: string): string {
  return join(supervisorSessionDir(home, supervisor), 'inbox.jsonl');
}

export function supervisorInboxCursorPath(home: string, supervisor?: string): string {
  return join(supervisorSessionDir(home, supervisor), 'inbox-cursor.json');
}

export async function loadSupervisorInboxCursor(
  home: string,
  supervisor?: string,
): Promise<SupervisorInboxCursor | null> {
  try {
    const parsed = JSON.parse(await readFile(supervisorInboxCursorPath(home, supervisor), 'utf8')) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    const row = parsed as Record<string, unknown>;
    if (typeof row.updatedAt !== 'string' || row.updatedAt.trim().length === 0) return null;
    if (row.lastId !== undefined && row.lastId !== null && typeof row.lastId !== 'string') return null;
    return { ...row, updatedAt: row.updatedAt } as SupervisorInboxCursor;
  } catch {
    return null;
  }
}

export async function saveSupervisorInboxCursor(
  home: string,
  cursor: SupervisorInboxCursor,
  supervisor?: string,
): Promise<void> {
  const path = supervisorInboxCursorPath(home, supervisor);
  await mkdir(dirname(path), { recursive: true });
  const tmp = `${path}.${randomUUID()}.tmp`;
  try {
    await writeFile(tmp, `${JSON.stringify(cursor, null, 2)}\n`);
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
  return {
    ...entry,
    ask: entry.ask ? { ...entry.ask, options: [...entry.ask.options] } : undefined,
    resolution: entry.resolution ? { ...entry.resolution } : undefined,
  };
}

function slugMatches(entrySlug: string | undefined, filterSlug: string | undefined): boolean {
  if (!filterSlug || !entrySlug) return true;
  return entrySlug === filterSlug;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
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

function isValidResolution(value: unknown): value is SupervisorInboxResolution {
  if (!isPlainObject(value)) return false;
  if (typeof value.by !== 'string') return false;
  if (typeof value.reply !== 'string') return false;
  if (value.action !== 'resume' && value.action !== 'block') return false;
  if (!isNonEmptyString(value.resolvedAt)) return false;
  return true;
}

function formatIsoTimestamp(value: number | undefined): string {
  const ms = typeof value === 'number' && Number.isFinite(value) ? value : Date.now();
  const date = new Date(ms);
  return Number.isNaN(date.getTime()) ? new Date().toISOString() : date.toISOString();
}

export function parseJournalLine(slice: Buffer): JournalLine {
  const raw: unknown = JSON.parse(slice.toString('utf8'));
  if (!isPlainObject(raw)) {
    throw new TypeError('supervisor inbox record must be a plain object');
  }
  if (raw.type === 'enqueue') {
    const entry = raw.entry;
    if (!isPlainObject(entry)) {
      throw new TypeError('supervisor inbox enqueue record must have a plain-object entry');
    }
    if (!isNonEmptyString(entry.id)) {
      throw new TypeError('supervisor inbox enqueue entry.id must be a non-empty string');
    }
    if (!isValidKind(entry.kind)) {
      throw new TypeError(`supervisor inbox enqueue entry.kind is invalid: ${String(entry.kind)}`);
    }
    if (!isValidStatus(entry.status)) {
      throw new TypeError(`supervisor inbox enqueue entry.status is invalid: ${String(entry.status)}`);
    }
    if (typeof entry.issue !== 'number' || !Number.isSafeInteger(entry.issue)) {
      throw new TypeError('supervisor inbox enqueue entry.issue must be a safe integer');
    }
    if (!isNonEmptyString(entry.createdAt)) {
      throw new TypeError('supervisor inbox enqueue entry.createdAt must be a non-empty string');
    }
    if (entry.ask !== undefined) {
      if (
        !isPlainObject(entry.ask)
        || !Array.isArray(entry.ask.options)
        || !entry.ask.options.every((opt) => typeof opt === 'string')
      ) {
        throw new TypeError('supervisor inbox enqueue entry.ask must be a plain object with string[] options');
      }
    }
    if (entry.resolution !== undefined && !isValidResolution(entry.resolution)) {
      throw new TypeError('supervisor inbox enqueue entry.resolution is invalid');
    }
    return { type: 'enqueue', entry: entry as SupervisorNotice };
  }
  if (raw.type === 'resolve') {
    if (!isNonEmptyString(raw.id)) {
      throw new TypeError('supervisor inbox resolve id must be a non-empty string');
    }
    if (!isValidResolution(raw.resolution)) {
      throw new TypeError('supervisor inbox resolve resolution is invalid');
    }
    return { type: 'resolve', id: raw.id, resolution: raw.resolution };
  }
  if (raw.type === 'applied') {
    if (!isNonEmptyString(raw.id)) {
      throw new TypeError('supervisor inbox applied id must be a non-empty string');
    }
    if (!isNonEmptyString(raw.appliedAt)) {
      throw new TypeError('supervisor inbox applied appliedAt must be a non-empty string');
    }
    return { type: 'applied', id: raw.id, appliedAt: raw.appliedAt };
  }
  throw new TypeError(`unknown supervisor inbox record: ${String(raw.type)}`);
}

function createStore(file: string | null, initial: JournalLine[], nowMs: () => number): SupervisorInbox {
  const entries = new Map<string, SupervisorNotice>();
  const order: string[] = [];
  let seq = 0;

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

  const list = (filter: NoticeFilter = {}): SupervisorNotice[] => {
    const out: SupervisorNotice[] = [];
    for (const id of order) {
      const entry = entries.get(id);
      if (!entry) continue;
      if (filter.status && entry.status !== filter.status) continue;
      if (filter.kind && entry.kind !== filter.kind) continue;
      if (filter.issue != null && entry.issue !== filter.issue) continue;
      if (!slugMatches(entry.slug, filter.slug)) continue;
      if (filter.unappliedOnly && entry.appliedAt) continue;
      out.push(cloneNotice(entry));
    }
    return out;
  };

  const findTarget = (target: ReplyTarget): SupervisorNotice | undefined => {
    if (typeof target === 'string' || target.id) {
      const id = typeof target === 'string' ? target : target.id;
      const hit = id ? entries.get(id) : undefined;
      return hit?.status === 'pending' ? hit : undefined;
    }
    for (let i = order.length - 1; i >= 0; i -= 1) {
      const hit = entries.get(order[i]);
      if (!hit || hit.status !== 'pending') continue;
      if (hit.kind !== 'block' && hit.kind !== 'ask') continue;
      if (target.issue != null && hit.issue !== target.issue) continue;
      if (!slugMatches(hit.slug, target.slug)) continue;
      return hit;
    }
    return undefined;
  };

  return {
    path: file,

    enqueue(input) {
      if (!isValidKind(input.kind)) {
        throw new TypeError(`supervisor inbox enqueue input.kind is invalid: ${String(input.kind)}`);
      }
      if (input.externalId) {
        for (const id of order) {
          const hit = entries.get(id);
          if (
            hit
            && hit.externalId === input.externalId
            && (!input.channel || !hit.channel || hit.channel === input.channel)
          ) {
            return cloneNotice(hit);
          }
        }
      }
      const issue = typeof input.issue === 'number' && Number.isSafeInteger(input.issue) ? input.issue : 0;
      if (input.kind !== 'message') {
        const existing = list({ status: 'pending', kind: input.kind, issue, slug: input.slug })[0];
        if (existing) return existing;
      }
      const at = isNonEmptyString(input.createdAt) ? input.createdAt : formatIsoTimestamp(nowMs());
      const nextSeq = seq + 1;
      const id = `${input.kind}:${input.slug ?? 'default'}:${issue}:${nextSeq}`;
      const entry: SupervisorNotice = {
        id,
        kind: input.kind,
        status: 'pending',
        issue,
        ...(input.slug ? { slug: input.slug } : {}),
        ...(input.laneId ? { laneId: input.laneId } : {}),
        ...(input.title ? { title: input.title } : {}),
        ...(input.reason ? { reason: input.reason } : {}),
        ...(input.ask ? { ask: { ...input.ask, options: [...input.ask.options] } } : {}),
        ...(input.channel ? { channel: input.channel } : {}),
        ...(input.sender ? { sender: input.sender } : {}),
        ...(input.externalId ? { externalId: input.externalId } : {}),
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
      const hit = entries.get(id);
      return hit ? cloneNotice(hit) : undefined;
    },
    reply(target, input) {
      const hit = findTarget(target);
      if (!hit) return null;
      const normalized = input.reply.trim().toLowerCase();
      const action: 'resume' | 'block' = input.action ?? (hit.kind === 'ask' && normalized === 'block' ? 'block' : 'resume');
      const resolution: SupervisorInboxResolution = {
        by: input.by?.trim() || 'owner',
        reply: input.reply,
        action,
        resolvedAt: isNonEmptyString(input.resolvedAt) ? input.resolvedAt : formatIsoTimestamp(nowMs()),
      };
      appendRecord({ type: 'resolve', id: hit.id, resolution });
      return cloneNotice(entries.get(hit.id)!);
    },
    markApplied(id, appliedAt) {
      const hit = entries.get(id);
      if (!hit || hit.appliedAt) return false;
      appendRecord({ type: 'applied', id, appliedAt: isNonEmptyString(appliedAt) ? appliedAt : formatIsoTimestamp(nowMs()) });
      return true;
    },
  };
}

export function openSupervisorInbox(
  home: string,
  options: { now?: () => number; supervisor?: string } = {},
): SupervisorInbox {
  const file = supervisorInboxPath(home, options.supervisor);
  const lines = readJsonlJournal(file, parseJournalLine);
  return createStore(file, lines, options.now ?? Date.now);
}

export function createInMemorySupervisorInbox(options: { now?: () => number } = {}): SupervisorInbox {
  return createStore(null, [], options.now ?? Date.now);
}

const LABEL_PREFIXES = ['ss:', 'rt:'] as const;

export function hasLabel(labels: readonly string[], name: string): boolean {
  return LABEL_PREFIXES.some((prefix) => labels.includes(`${prefix}${name}`));
}

export function matchingLabels(labels: readonly string[], names: readonly string[]): string[] {
  const wanted = new Set(names.flatMap((name) => LABEL_PREFIXES.map((prefix) => `${prefix}${name}`)));
  return labels.filter((label) => wanted.has(label));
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
  if (input.issue == null && !input.openIssues) return [];
  const pending = input.inbox.list({
    status: 'pending',
    ...(input.issue != null ? { issue: input.issue } : {}),
  });
  const at = formatIsoTimestamp(input.now);
  const by = input.by?.trim() || 'system';
  const reply = input.reply ?? 'Issue closed';
  const resolved: SupervisorNotice[] = [];

  for (const entry of pending) {
    if (entry.kind !== 'block' && entry.kind !== 'ask') continue;
    if (input.onlyUnspecifiedSlug) {
      if (entry.slug) continue;
    } else if (input.slug) {
      if (input.matchUnspecifiedSlug === false) {
        if (entry.slug !== input.slug) continue;
      } else if (!slugMatches(entry.slug, input.slug)) {
        continue;
      }
    }
    if (input.issue != null) {
      if (entry.issue !== input.issue) continue;
    } else if (input.openIssues?.has(entry.issue)) {
      continue;
    }
    const next = input.inbox.reply(entry.id, {
      by,
      reply,
      action: 'resume',
      resolvedAt: at,
    });
    if (next) {
      input.inbox.markApplied(next.id, at);
      resolved.push(input.inbox.get(next.id) ?? next);
    }
  }
  return resolved;
}

/** Apply resolved notices: clear mirrored labels and re-queue, or keep the block mirror. */
export async function applyInboxResolutions(input: {
  inbox: SupervisorInbox;
  forge: LaneForge;
  slug?: string;
  mirrorLabels?: boolean;
  now?: number;
}): Promise<{ resumed: number[]; blocked: number[] }> {
  const pendingApply = input.inbox
    .list({ status: 'resolved', unappliedOnly: true, slug: input.slug })
    .filter((entry) => entry.kind === 'block' || entry.kind === 'ask');
  const resumed: number[] = [];
  const blocked: number[] = [];
  if (!pendingApply.length) return { resumed, blocked };

  const mirrorLabels = input.mirrorLabels ?? true;
  const issues = await input.forge.listIssues();
  const appliedAt = formatIsoTimestamp(input.now);

  for (const entry of pendingApply) {
    const issue = issues.find((row) => row.number === entry.issue);
    if (!issue) {
      if (!input.slug || entry.slug === input.slug) {
        input.inbox.markApplied(entry.id, appliedAt);
      }
      continue;
    }
    if (issue.state !== 'open') {
      input.inbox.markApplied(entry.id, appliedAt);
      continue;
    }
    const action = entry.resolution?.action ?? 'resume';
    const by = entry.resolution?.by ?? 'owner';
    const reply = entry.resolution?.reply ?? '';
    if (action === 'block') {
      const toRemove = matchingLabels(issue.labels, ['ask', 'wip', 'go']);
      if (toRemove.length) await input.forge.removeLabels(issue.number, toRemove);
      issue.labels = issue.labels.filter((label) => !toRemove.includes(label));
      if (mirrorLabels && !hasLabel(issue.labels, 'blocked')) {
        await input.forge.addLabels(issue.number, ['ss:blocked']);
        issue.labels = [...issue.labels, 'ss:blocked'];
      }
      blocked.push(issue.number);
    } else {
      const toRemove = matchingLabels(issue.labels, ['blocked', 'ask']);
      if (toRemove.length) await input.forge.removeLabels(issue.number, toRemove);
      issue.labels = issue.labels.filter((label) => !toRemove.includes(label));
      if (!hasLabel(issue.labels, 'go')) {
        await input.forge.addLabels(issue.number, ['ss:go']);
        issue.labels = [...issue.labels, 'ss:go'];
      }
      resumed.push(issue.number);
    }
    if (mirrorLabels && reply) {
      await input.forge.comment(issue.number, `Resolved: ${by}\n${reply}`);
    }
    input.inbox.markApplied(entry.id, appliedAt);
  }
  return { resumed, blocked };
}

export {
  ingestInboundMessage,
  parseInboundWebhookPayload,
  type InboundMessageInput,
  type IngestMessageResult,
} from './inbox-ingest.ts';
