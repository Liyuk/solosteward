import { appendFile, mkdir } from 'node:fs/promises';
import { join } from 'node:path';

import type { LaneForge } from '../lanes.ts';
import { recordIntervention } from '../interventions.ts';
import { oneLine } from '../redact.ts';
import {
  appendDecisionEvent,
  assertSafeSupervisorName,
  DEFAULT_SUPERVISOR,
  projectDir,
  projectsForSupervisor,
  supervisorDir,
  type ProjectRecord,
} from '../registry.ts';
import type { SupervisorAction } from '../supervisor-directives.ts';
import {
  applyInboxResolutions,
  hasLabel,
  matchingLabels,
  openSupervisorInbox,
  type SupervisorNotice,
} from '../supervisor-inbox.ts';
import { defaultForge } from './binding.ts';
import type { OutboxEntry, OutboxSink } from './types.ts';

const HOME_ERROR = 'home must be a non-blank string without NUL bytes';

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** Plain data objects, including null-prototype dictionaries. Arrays and class instances are not plain. */
function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (!isRecord(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function readOwn(record: object, key: string): unknown {
  try {
    return (record as Record<string, unknown>)[key];
  } catch {
    return undefined;
  }
}

/** Format untrusted values, including Symbol and null-prototype objects, without throwing. */
function describe(value: unknown): string {
  try {
    if (typeof value === 'string') return value;
    if (typeof value === 'symbol') return Symbol.prototype.toString.call(value);
    if (value === null) return 'null';
    if (value === undefined) return 'undefined';
    if (typeof value === 'number') return Number.isFinite(value) ? String(value) : 'number';
    if (typeof value === 'boolean' || typeof value === 'bigint') return String(value);
    return Object.prototype.toString.call(value);
  } catch {
    return 'unknown';
  }
}

function safeText(value: unknown): string {
  if (typeof value === 'string') return value;
  if (value === null || value === undefined) return '';
  return describe(value);
}

function errorText(err: unknown): string {
  try {
    if (err instanceof Error) {
      const message = err.message;
      if (typeof message === 'string' && message) return message;
      return String(err);
    }
  } catch {
    return 'unknown';
  }
  return describe(err);
}

function assertHome(home: unknown): asserts home is string {
  if (typeof home !== 'string' || home.trim() === '' || home.includes('\0')) {
    throw new Error(HOME_ERROR);
  }
}

function requireSupervisor(value: unknown): string {
  if (typeof value !== 'string' || value.includes('\0')) {
    throw new Error('supervisor must be a string without NUL bytes');
  }
  return assertSafeSupervisorName(value);
}

function asNote(value: unknown): ((line: string) => void | Promise<void>) | undefined {
  return typeof value === 'function' ? value as (line: string) => void | Promise<void> : undefined;
}

function assertPlain(value: unknown, label: string): asserts value is Record<string, unknown> {
  if (!isPlainObject(value)) throw new Error(`${label} must be a plain object`);
}

async function noteFailure(onNote: unknown, line: string): Promise<void> {
  const note = asNote(onNote);
  if (!note) return;
  try {
    await note(line);
  } catch {
    // best-effort logging must never stall execution
  }
}

function stringList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const out: string[] = [];
  for (const item of value) {
    if (typeof item === 'string') out.push(item);
  }
  return out;
}

function usableProject(project: unknown): project is ProjectRecord {
  if (!isRecord(project)) return false;
  const slug = readOwn(project, 'slug');
  const owner = readOwn(project, 'owner');
  const repo = readOwn(project, 'repo');
  const checkout = readOwn(project, 'checkout');
  if (typeof slug !== 'string' || slug.trim() === '' || slug.includes('\0')) return false;
  if (typeof owner !== 'string' || owner.includes('\0')) return false;
  if (typeof repo !== 'string' || repo.includes('\0')) return false;
  if (typeof checkout !== 'string' || checkout.includes('\0')) return false;
  return true;
}

function projectMatches(project: ProjectRecord, target: string): boolean {
  return project.slug === target || `${project.owner}/${project.repo}` === target;
}

export async function emitToOutbox(
  outbox: OutboxSink | undefined,
  entries: OutboxEntry[],
  onNote?: (line: string) => void | Promise<void>,
): Promise<void> {
  const sink: unknown = outbox;
  const list: unknown = entries;
  if (!isRecord(sink) || typeof readOwn(sink, 'enqueue') !== 'function') return;
  if (!Array.isArray(list) || list.length === 0) return;
  const enqueue = readOwn(sink, 'enqueue') as (entry: unknown) => unknown;
  for (const entry of list) {
    if (!isRecord(entry)) continue;
    const id = safeText(readOwn(entry, 'id')) || 'unknown';
    try {
      await Promise.resolve(enqueue.call(sink, entry));
    } catch (err) {
      const msg = oneLine(errorText(err), 240);
      await noteFailure(onNote, `outbox enqueue failed (${id}): ${msg}`);
    }
  }
  const flush = readOwn(sink, 'flush');
  if (typeof flush !== 'function') return;
  try {
    await Promise.resolve(flush.call(sink));
  } catch (err) {
    const msg = oneLine(errorText(err), 240);
    await noteFailure(onNote, `outbox flush failed: ${msg}`);
  }
}

function normalizeChannel(channel: unknown): string {
  const trimmed = typeof channel === 'string' ? channel.trim() : '';
  return trimmed || 'default';
}

function normalizeNowMs(raw: unknown): { now: number; nowIso: string } {
  try {
    const candidate = typeof raw === 'number' && Number.isFinite(raw) ? raw : Date.now();
    const date = new Date(candidate);
    if (Number.isNaN(date.getTime())) {
      const fallback = Date.now();
      return { now: fallback, nowIso: new Date(fallback).toISOString() };
    }
    return { now: candidate, nowIso: date.toISOString() };
  } catch {
    const fallback = Date.now();
    return { now: fallback, nowIso: new Date(fallback).toISOString() };
  }
}

function readNow(input: object): unknown {
  const now = readOwn(input, 'now');
  if (typeof now === 'function') {
    try {
      return now.call(input);
    } catch {
      return Date.now();
    }
  }
  if (typeof now === 'number') return now;
  return Date.now();
}

function optionalText(value: unknown): string | undefined {
  return typeof value === 'string' && value ? value : undefined;
}

export function noticeOutboxEntries(pending: SupervisorNotice[]): OutboxEntry[] {
  if (!Array.isArray(pending)) return [];
  const entries: OutboxEntry[] = [];
  for (const notice of pending) {
    if (!isRecord(notice)) continue;
    const id = readOwn(notice, 'id');
    if (typeof id !== 'string' || id.trim() === '') continue;
    const kind = readOwn(notice, 'kind');
    if (kind !== 'ask' && kind !== 'block') continue;
    const issue = readOwn(notice, 'issue');
    const createdAt = readOwn(notice, 'createdAt');
    const slug = optionalText(readOwn(notice, 'slug'));
    const laneId = optionalText(readOwn(notice, 'laneId'));
    const title = optionalText(readOwn(notice, 'title'));
    const reason = optionalText(readOwn(notice, 'reason'));
    const ask = readOwn(notice, 'ask');
    entries.push({
      id: `notice:${id}`,
      channel: normalizeChannel(readOwn(notice, 'channel')),
      kind,
      payload: {
        noticeId: id,
        kind,
        ...(typeof issue === 'number' ? { issue } : {}),
        ...(slug ? { slug } : {}),
        ...(laneId ? { laneId } : {}),
        ...(title ? { title } : {}),
        ...(reason ? { reason } : {}),
        ...(isRecord(ask) ? { ask } : {}),
        ...(typeof createdAt === 'string' ? { createdAt } : {}),
      },
    });
  }
  return entries;
}

export async function recordPromoteSkip(
  home: string,
  reason: string,
  onNote?: (line: string) => void | Promise<void>,
  supervisor?: string,
): Promise<void> {
  const line = oneLine(safeText(reason), 500);
  if (!line) return;
  if (typeof onNote === 'function') {
    await onNote(line);
    return;
  }
  assertHome(home);
  const supervisorName = supervisor === undefined ? undefined : requireSupervisor(supervisor);
  const dir = join(supervisorDir(home, supervisorName), 'logs');
  await mkdir(dir, { recursive: true });
  await appendFile(join(dir, 'supervisor.log'), `${line}\n`);
}

export async function resolveActionProjects(
  home: string,
  action: { type: SupervisorAction['type']; project?: string; slug?: string; issue?: number },
  options: { supervisor?: string; onNote?: (line: string) => void | Promise<void> } = {},
): Promise<{ projects: ProjectRecord[]; skippedReason?: string }> {
  assertHome(home);
  assertPlain(action, 'action');
  assertPlain(options, 'options');
  const supervisorRaw = readOwn(options, 'supervisor');
  const supName = supervisorRaw === undefined ? DEFAULT_SUPERVISOR : requireSupervisor(supervisorRaw);
  const onNote = asNote(readOwn(options, 'onNote'));
  const listed = await projectsForSupervisor(home, supName);
  const owned = (Array.isArray(listed) ? listed : []).filter(usableProject);
  const rawProject = typeof readOwn(action, 'project') === 'string' ? (readOwn(action, 'project') as string).trim() : '';
  const rawSlug = typeof readOwn(action, 'slug') === 'string' ? (readOwn(action, 'slug') as string).trim() : '';
  const typeLabel = (() => {
    const type = readOwn(action, 'type');
    return typeof type === 'string' && type.trim() && !type.includes('\0') ? type.trim() : describe(type);
  })();
  const issue = readOwn(action, 'issue');
  const issueLabel = typeof issue === 'number' && Number.isSafeInteger(issue) && issue > 0 ? ` #${issue}` : '';

  const refuse = async (reason: string): Promise<{ projects: ProjectRecord[]; skippedReason: string }> => {
    const sanitized = oneLine(reason, 500);
    await recordPromoteSkip(home, sanitized, onNote, supName);
    return { projects: [], skippedReason: sanitized };
  };

  if (rawProject && rawSlug && rawProject !== rawSlug) {
    const byProject = owned.filter((project) => projectMatches(project, rawProject));
    const bySlug = owned.filter((project) => projectMatches(project, rawSlug));
    if (byProject.length !== 1 || bySlug.length !== 1 || byProject[0].slug !== bySlug[0].slug) {
      return refuse(`${typeLabel}${issueLabel} refused: conflicting project "${rawProject}" and slug "${rawSlug}"`);
    }
  }

  const target = rawProject || rawSlug;
  if (target) {
    const matches = owned.filter((project) => projectMatches(project, target));
    if (matches.length === 1) return { projects: matches };
    if (matches.length > 1) return refuse(`${typeLabel}${issueLabel} refused: ambiguous project "${target}"`);
    return refuse(`${typeLabel}${issueLabel} refused: project "${target}" is not owned by supervisor "${supName}"`);
  }

  if (owned.length === 0) {
    return refuse(`${typeLabel}${issueLabel} skipped: supervisor "${supName}" owns no projects`);
  }
  if (owned.length === 1) return { projects: owned };
  return refuse(`${typeLabel}${issueLabel} refused: supervisor "${supName}" owns ${owned.length} projects; specify "project"`);
}

function decisionAction(action: object): {
  type: 'unblock' | 'block';
  issue: number;
  reply: string;
  by: string;
  project?: string;
  slug?: string;
} | { skippedReason: string } {
  const type = readOwn(action, 'type');
  if (type !== 'unblock' && type !== 'block') {
    return { skippedReason: `${describe(type)} skipped: action type must be unblock or block` };
  }
  const issue = readOwn(action, 'issue');
  if (typeof issue !== 'number' || !Number.isSafeInteger(issue) || issue <= 0) {
    return { skippedReason: `${type} skipped: issue must be a positive safe integer` };
  }
  const project = readOwn(action, 'project');
  const slug = readOwn(action, 'slug');
  return {
    type,
    issue,
    reply: safeText(readOwn(action, 'reply')),
    by: safeText(readOwn(action, 'by')),
    ...(typeof project === 'string' ? { project } : {}),
    ...(typeof slug === 'string' ? { slug } : {}),
  };
}

export async function applySessionDecision(
  home: string,
  action: Extract<SupervisorAction, { type: 'unblock' | 'block' }>,
  input: {
    supervisor?: string;
    now?: () => number;
    openForge?: (project: ProjectRecord) => Promise<LaneForge>;
    env?: NodeJS.ProcessEnv;
    onNote?: (line: string) => void | Promise<void>;
    outbox?: OutboxSink;
  },
): Promise<{ skippedReason?: string }> {
  assertHome(home);
  assertPlain(action, 'action');
  assertPlain(input, 'input');
  const parsed = decisionAction(action);
  if ('skippedReason' in parsed) return parsed;
  const supervisorRaw = readOwn(input, 'supervisor');
  const supervisor = supervisorRaw === undefined ? undefined : requireSupervisor(supervisorRaw);
  const onNote = asNote(readOwn(input, 'onNote'));
  const scope = await resolveActionProjects(home, parsed, { supervisor, onNote });
  if (!scope.projects.length) return { skippedReason: scope.skippedReason };
  const openForgeRaw = readOwn(input, 'openForge');
  if (openForgeRaw !== undefined && typeof openForgeRaw !== 'function') {
    const reason = `${parsed.type} #${parsed.issue} skipped: openForge must be a function`;
    await recordPromoteSkip(home, reason, onNote, supervisor);
    return { skippedReason: reason };
  }
  const envRaw = readOwn(input, 'env');
  const env = isPlainObject(envRaw) ? envRaw as NodeJS.ProcessEnv : undefined;
  const openForge = typeof openForgeRaw === 'function'
    ? openForgeRaw as (project: ProjectRecord) => Promise<LaneForge>
    : (project: ProjectRecord) => defaultForge(home, project, env);
  const opened: Array<{ project: ProjectRecord; forge: LaneForge }> = [];
  let lastForgeError: unknown;
  for (const project of scope.projects) {
    try {
      const forge = await openForge(project);
      if (!isRecord(forge) || typeof readOwn(forge, 'listIssues') !== 'function') {
        lastForgeError = new Error('openForge returned an invalid forge');
        continue;
      }
      opened.push({ project, forge: forge as LaneForge });
    } catch (err) {
      lastForgeError = err;
    }
  }
  if (!opened.length) {
    const msg = oneLine(errorText(lastForgeError), 240);
    const reason = `${parsed.type} #${parsed.issue} skipped: openForge failed (${msg})`;
    await recordPromoteSkip(home, reason, onNote, supervisor);
    return { skippedReason: reason };
  }
  const targetProject = opened[0].project;
  const { now, nowIso } = normalizeNowMs(readNow(input));
  const inbox = openSupervisorInbox(home, { now: () => now, supervisor });
  const resolved = inbox.reply(
    { issue: parsed.issue, slug: targetProject.slug },
    {
      reply: parsed.reply,
      by: parsed.by,
      action: parsed.type === 'unblock' ? 'resume' : 'block',
      resolvedAt: nowIso,
    },
  );
  let applied = false;
  for (const { project, forge } of opened) {
    let projectApplied = false;
    if (resolved) {
      try {
        const outcome = await applyInboxResolutions({
          inbox,
          forge,
          slug: project.slug,
          now,
        });
        projectApplied = outcome.resumed.includes(parsed.issue) || outcome.blocked.includes(parsed.issue);
      } catch (err) {
        if (!isBenignForgeFailure(err)) throw err;
        projectApplied = false;
      }
    } else if (parsed.type === 'unblock') {
      projectApplied = await mirrorUnblock(forge, parsed);
    } else {
      projectApplied = await mirrorBlock(forge, parsed);
    }
    if (projectApplied) {
      applied = true;
      const source = interventionSource(parsed.by);
      recordIntervention({
        stateDir: join(projectDir(home, project.slug), 'state'),
        category: 'decision',
        ref: `#${parsed.issue}`,
        reason: parsed.reply,
        source,
        kind: parsed.type === 'unblock' ? 'resume' : 'pause',
        internalized: 'no',
        at: nowIso,
      });
      if (parsed.type === 'block' || source === 'self') {
        await appendDecisionEvent(home, project.slug, {
          at: nowIso,
          verdict: parsed.type === 'unblock' ? 'resolve' : 'ask-owner',
          ref: `#${parsed.issue}`,
          reason: parsed.reply,
        });
      }
    }
  }
  if (!applied && !resolved) {
    throw new Error(`no pending supervisor notice for #${parsed.issue}`);
  }
  const replyId = resolved
    ? `reply:${resolved.id}`
    : `reply:${parsed.type}:${targetProject.slug}:${parsed.issue}`;
  const outbox = readOwn(input, 'outbox');
  await emitToOutbox(outbox as OutboxSink | undefined, [{
    id: replyId,
    channel: normalizeChannel(resolved?.channel),
    kind: 'reply',
    payload: {
      issue: parsed.issue,
      slug: targetProject.slug,
      action: parsed.type,
      by: parsed.by,
      reply: parsed.reply,
      ...(resolved ? { noticeId: resolved.id } : {}),
    },
  }], onNote);
  return {};
}

function interventionSource(by: unknown): 'owner' | 'external' | 'self' {
  const normalized = safeText(by).trim().toLowerCase();
  if (normalized === 'self') return 'self';
  if (normalized === 'external') return 'external';
  return 'owner';
}

async function invokeForge(forge: object, method: string, args: unknown[]): Promise<boolean> {
  const fn = readOwn(forge, method);
  if (typeof fn !== 'function') return false;
  try {
    await Promise.resolve(Reflect.apply(fn, forge, args));
    return true;
  } catch (err) {
    if (!isBenignForgeFailure(err)) throw err;
    return false;
  }
}

function isBenignForgeFailure(err: unknown): boolean {
  return err instanceof TypeError || err instanceof RangeError || !(err instanceof Error);
}

async function findOpenIssue(forge: LaneForge, issue: number): Promise<{ number: number; labels: string[] } | null> {
  if (!isRecord(forge) || typeof readOwn(forge, 'listIssues') !== 'function') return null;
  let payload: unknown;
  try {
    payload = await Promise.resolve(Reflect.apply(readOwn(forge, 'listIssues') as (...args: unknown[]) => unknown, forge, []));
  } catch (err) {
    if (!isBenignForgeFailure(err)) throw err;
    return null;
  }
  if (!Array.isArray(payload)) return null;
  for (const row of payload) {
    if (!isRecord(row)) continue;
    if (readOwn(row, 'number') !== issue || readOwn(row, 'state') !== 'open') continue;
    return { number: issue, labels: stringList(readOwn(row, 'labels')) };
  }
  return null;
}

async function mirrorUnblock(forge: LaneForge, action: { type: 'unblock' | 'block'; issue: number; by: string; reply: string }): Promise<boolean> {
  const issue = await findOpenIssue(forge, action.issue);
  if (!issue || !isRecord(forge)) return false;
  const toRemove = matchingLabels(issue.labels, ['blocked', 'ask']);
  if (!toRemove.length && hasLabel(issue.labels, 'go')) return false;
  if (toRemove.length && !await invokeForge(forge, 'removeLabels', [issue.number, toRemove])) return false;
  if (!hasLabel(issue.labels, 'go') && !await invokeForge(forge, 'addLabels', [issue.number, ['ss:go']])) return false;
  if (!await invokeForge(forge, 'comment', [issue.number, `Resolved: ${action.by}\n${action.reply}`])) return false;
  return true;
}

async function mirrorBlock(forge: LaneForge, action: { type: 'unblock' | 'block'; issue: number; by: string; reply: string }): Promise<boolean> {
  const issue = await findOpenIssue(forge, action.issue);
  if (!issue || !isRecord(forge)) return false;
  const toRemove = matchingLabels(issue.labels, ['ask', 'wip', 'go']);
  if (toRemove.length && !await invokeForge(forge, 'removeLabels', [issue.number, toRemove])) return false;
  if (!hasLabel(issue.labels, 'blocked') && !await invokeForge(forge, 'addLabels', [issue.number, ['ss:blocked']])) return false;
  if (!await invokeForge(forge, 'comment', [issue.number, `Resolved: ${action.by}\n${action.reply}`])) return false;
  return true;
}
