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
    if (typeof row.updatedAt !== 'string') return null;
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

function parseJournalLine(slice: Buffer): JournalLine {
  const line = JSON.parse(slice.toString('utf8')) as JournalLine;
  if (line.type !== 'enqueue' && line.type !== 'resolve' && line.type !== 'applied') {
    throw new TypeError(`unknown supervisor inbox record: ${(line as { type?: string }).type}`);
  }
  return line;
}

function createStore(file: string | null, initial: JournalLine[], nowMs: () => number): SupervisorInbox {
  const entries = new Map<string, SupervisorNotice>();
  const order: string[] = [];
  let seq = 0;

  const applyRecord = (line: JournalLine) => {
    if (line.type === 'enqueue') {
      if (!entries.has(line.entry.id)) order.push(line.entry.id);
      entries.set(line.entry.id, cloneNotice(line.entry));
      const tail = Number(line.entry.id.split(':').pop());
      seq = Math.max(seq, Number.isInteger(tail) ? tail : seq);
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
      if (input.kind !== 'message') {
        const existing = list({ status: 'pending', kind: input.kind, issue: input.issue, slug: input.slug })[0];
        if (existing) return existing;
      }
      const at = input.createdAt ?? new Date(nowMs()).toISOString();
      const nextSeq = seq + 1;
      const id = `${input.kind}:${input.slug ?? 'default'}:${input.issue}:${nextSeq}`;
      const entry: SupervisorNotice = {
        id,
        kind: input.kind,
        status: 'pending',
        issue: input.issue,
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
        resolvedAt: input.resolvedAt ?? new Date(nowMs()).toISOString(),
      };
      appendRecord({ type: 'resolve', id: hit.id, resolution });
      return cloneNotice(entries.get(hit.id)!);
    },
    markApplied(id, appliedAt) {
      const hit = entries.get(id);
      if (!hit || hit.appliedAt) return false;
      appendRecord({ type: 'applied', id, appliedAt: appliedAt ?? new Date(nowMs()).toISOString() });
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
  const at = new Date(input.now ?? Date.now()).toISOString();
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
  const appliedAt = new Date(input.now ?? Date.now()).toISOString();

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
