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

export async function emitToOutbox(
  outbox: OutboxSink | undefined,
  entries: OutboxEntry[],
  onNote?: (line: string) => void | Promise<void>,
): Promise<void> {
  if (!outbox || !entries.length) return;
  for (const entry of entries) {
    try {
      await Promise.resolve(outbox.enqueue(entry));
    } catch (err) {
      const msg = oneLine(err instanceof Error ? err.message : String(err), 240);
      try {
        await onNote?.(`outbox enqueue failed (${entry.id}): ${msg}`);
      } catch {
        // best-effort logging must never stall execution
      }
    }
  }
  if (outbox.flush) {
    try {
      await outbox.flush();
    } catch (err) {
      const msg = oneLine(err instanceof Error ? err.message : String(err), 240);
      try {
        await onNote?.(`outbox flush failed: ${msg}`);
      } catch {
        // best-effort logging must never stall execution
      }
    }
  }
}

function normalizeChannel(channel: string | undefined): string {
  const trimmed = typeof channel === 'string' ? channel.trim() : '';
  return trimmed || 'default';
}

function normalizeNowMs(raw: unknown): { now: number; nowIso: string } {
  const candidate = typeof raw === 'number' && Number.isFinite(raw) ? raw : Date.now();
  const date = new Date(candidate);
  if (Number.isNaN(date.getTime())) {
    const fallback = Date.now();
    return { now: fallback, nowIso: new Date(fallback).toISOString() };
  }
  return { now: candidate, nowIso: date.toISOString() };
}

export function noticeOutboxEntries(pending: SupervisorNotice[]): OutboxEntry[] {
  const entries: OutboxEntry[] = [];
  for (const notice of pending) {
    if (notice.kind !== 'ask' && notice.kind !== 'block') continue;
    entries.push({
      id: `notice:${notice.id}`,
      channel: normalizeChannel(notice.channel),
      kind: notice.kind,
      payload: {
        noticeId: notice.id,
        kind: notice.kind,
        issue: notice.issue,
        ...(notice.slug ? { slug: notice.slug } : {}),
        ...(notice.laneId ? { laneId: notice.laneId } : {}),
        ...(notice.title ? { title: notice.title } : {}),
        ...(notice.reason ? { reason: notice.reason } : {}),
        ...(notice.ask ? { ask: notice.ask } : {}),
        createdAt: notice.createdAt,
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
  const line = oneLine(reason, 500);
  if (!line) return;
  if (onNote) {
    await onNote(line);
    return;
  }
  const dir = join(supervisorDir(home, supervisor), 'logs');
  await mkdir(dir, { recursive: true });
  await appendFile(join(dir, 'supervisor.log'), `${line}\n`);
}

export async function resolveActionProjects(
  home: string,
  action: { type: SupervisorAction['type']; project?: string; slug?: string; issue?: number },
  options: { supervisor?: string; onNote?: (line: string) => void | Promise<void> } = {},
): Promise<{ projects: ProjectRecord[]; skippedReason?: string }> {
  const supName = options.supervisor === undefined ? DEFAULT_SUPERVISOR : assertSafeSupervisorName(options.supervisor);
  const owned = await projectsForSupervisor(home, supName);
  const rawProject = typeof action.project === 'string' ? action.project.trim() : '';
  const rawSlug = typeof action.slug === 'string' ? action.slug.trim() : '';
  const issueLabel =
    typeof action.issue === 'number' && Number.isSafeInteger(action.issue) && action.issue > 0
      ? ` #${action.issue}`
      : '';

  const refuse = async (reason: string): Promise<{ projects: ProjectRecord[]; skippedReason: string }> => {
    const sanitized = oneLine(reason, 500);
    await recordPromoteSkip(home, sanitized, options.onNote, supName);
    return { projects: [], skippedReason: sanitized };
  };

  if (rawProject && rawSlug && rawProject !== rawSlug) {
    const byProject = owned.filter((p) => p.slug === rawProject || `${p.owner}/${p.repo}` === rawProject);
    const bySlug = owned.filter((p) => p.slug === rawSlug || `${p.owner}/${p.repo}` === rawSlug);
    if (byProject.length !== 1 || bySlug.length !== 1 || byProject[0].slug !== bySlug[0].slug) {
      return refuse(`${action.type}${issueLabel} refused: conflicting project "${rawProject}" and slug "${rawSlug}"`);
    }
  }

  const target = rawProject || rawSlug;
  if (target) {
    const matches = owned.filter((p) => p.slug === target || `${p.owner}/${p.repo}` === target);
    if (matches.length === 1) {
      return { projects: matches };
    }
    if (matches.length > 1) {
      return refuse(`${action.type}${issueLabel} refused: ambiguous project "${target}"`);
    }
    return refuse(`${action.type}${issueLabel} refused: project "${target}" is not owned by supervisor "${supName}"`);
  }

  if (owned.length === 0) {
    return refuse(`${action.type}${issueLabel} skipped: supervisor "${supName}" owns no projects`);
  }
  if (owned.length === 1) {
    return { projects: owned };
  }
  return refuse(`${action.type}${issueLabel} refused: supervisor "${supName}" owns ${owned.length} projects; specify "project"`);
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
  const scope = await resolveActionProjects(home, action, { supervisor: input.supervisor, onNote: input.onNote });
  if (!scope.projects.length) return { skippedReason: scope.skippedReason };
  const openForge = input.openForge ?? ((project: ProjectRecord) => defaultForge(home, project, input.env));
  const opened: Array<{ project: ProjectRecord; forge: LaneForge }> = [];
  let lastForgeError: unknown;
  for (const project of scope.projects) {
    try {
      const forge = await openForge(project);
      opened.push({ project, forge });
    } catch (err) {
      lastForgeError = err;
    }
  }
  if (!opened.length) {
    const msg = oneLine(lastForgeError instanceof Error ? (lastForgeError.message || String(lastForgeError)) : String(lastForgeError), 240);
    const reason = `${action.type} #${action.issue} skipped: openForge failed (${msg})`;
    await recordPromoteSkip(home, reason, input.onNote, input.supervisor);
    return { skippedReason: reason };
  }
  const targetProject = opened[0].project;
  const rawNow = typeof input.now === 'function' ? input.now() : typeof input.now === 'number' ? input.now : Date.now();
  const { now, nowIso } = normalizeNowMs(rawNow);
  const inbox = openSupervisorInbox(home, { now: () => now, supervisor: input.supervisor });
  const resolved = inbox.reply(
    { issue: action.issue, slug: targetProject.slug },
    {
      reply: action.reply,
      by: action.by,
      action: action.type === 'unblock' ? 'resume' : 'block',
      resolvedAt: nowIso,
    },
  );
  let applied = false;
  for (const { project, forge } of opened) {
    let projectApplied = false;
    if (resolved) {
      const outcome = await applyInboxResolutions({
        inbox,
        forge,
        slug: project.slug,
        now,
      });
      projectApplied = outcome.resumed.includes(action.issue) || outcome.blocked.includes(action.issue);
    } else if (action.type === 'unblock') {
      projectApplied = await mirrorUnblock(forge, action);
    } else {
      projectApplied = await mirrorBlock(forge, action);
    }
    if (projectApplied) {
      applied = true;
      const source = interventionSource(action.by);
      recordIntervention({
        stateDir: join(projectDir(home, project.slug), 'state'),
        category: 'decision',
        ref: `#${action.issue}`,
        reason: action.reply,
        source,
        kind: action.type === 'unblock' ? 'resume' : 'pause',
        internalized: 'no',
        at: nowIso,
      });
      if (action.type === 'block' || source === 'self') {
        await appendDecisionEvent(home, project.slug, {
          at: nowIso,
          verdict: action.type === 'unblock' ? 'resolve' : 'ask-owner',
          ref: `#${action.issue}`,
          reason: action.reply,
        });
      }
    }
  }
  if (!applied && !resolved) {
    throw new Error(`no pending supervisor notice for #${action.issue}`);
  }
  const replyId = resolved
    ? `reply:${resolved.id}`
    : `reply:${action.type}:${targetProject.slug}:${action.issue}`;
  await emitToOutbox(input.outbox, [{
    id: replyId,
    channel: normalizeChannel(resolved?.channel),
    kind: 'reply',
    payload: {
      issue: action.issue,
      slug: targetProject.slug,
      action: action.type,
      by: action.by,
      reply: action.reply,
      ...(resolved ? { noticeId: resolved.id } : {}),
    },
  }], input.onNote);
  return {};
}

function interventionSource(by: string): 'owner' | 'external' | 'self' {
  const normalized = by.trim().toLowerCase();
  if (normalized === 'self') return 'self';
  if (normalized === 'external') return 'external';
  return 'owner';
}

async function mirrorUnblock(forge: LaneForge, action: Extract<SupervisorAction, { type: 'unblock' }>): Promise<boolean> {
  const issue = (await forge.listIssues()).find((row) => row.number === action.issue && row.state === 'open');
  if (!issue) return false;
  const toRemove = matchingLabels(issue.labels, ['blocked', 'ask']);
  if (!toRemove.length && hasLabel(issue.labels, 'go')) return false;
  if (toRemove.length) await forge.removeLabels(issue.number, toRemove);
  if (!hasLabel(issue.labels, 'go')) await forge.addLabels(issue.number, ['ss:go']);
  await forge.comment(issue.number, `Resolved: ${action.by}\n${action.reply}`);
  return true;
}

async function mirrorBlock(forge: LaneForge, action: Extract<SupervisorAction, { type: 'block' }>): Promise<boolean> {
  const issue = (await forge.listIssues()).find((row) => row.number === action.issue && row.state === 'open');
  if (!issue) return false;
  const toRemove = matchingLabels(issue.labels, ['ask', 'wip', 'go']);
  if (toRemove.length) await forge.removeLabels(issue.number, toRemove);
  if (!hasLabel(issue.labels, 'blocked')) await forge.addLabels(issue.number, ['ss:blocked']);
  await forge.comment(issue.number, `Resolved: ${action.by}\n${action.reply}`);
  return true;
}
