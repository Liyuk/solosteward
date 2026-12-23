import { findLanePull, listedPaths, type LaneForge } from '../lanes.ts';
import { loadProjectConfig } from '../project-config.ts';
import { oneLine } from '../redact.ts';
import {
  assertSafeSupervisorName,
  loadState,
  type ProjectRecord,
} from '../registry.ts';
import { childBody, type ChildSpec } from '../split.ts';
import type { SupervisorAction } from '../supervisor-directives.ts';
import {
  hasLabel,
  matchingLabels,
  openSupervisorInbox,
  resolveClosedIssueNotices,
} from '../supervisor-inbox.ts';
import { defaultForge } from './binding.ts';
import { applySessionDecision, recordPromoteSkip, resolveActionProjects } from './decisions.ts';
import {
  commentsRecordOperatorExamPass,
  parseDependencyIssues,
  parseUnpassedOperatorOrExamPrerequisites,
} from './dependencies.ts';
import { appendSupervisorMemory, appendSupervisorMemoryFeedback, replaceSupervisorMemory } from './memory.ts';
import {
  MAX_NEW_GO_PER_WAKE,
  type ControlWakeResult,
  type OutboxSink,
} from './types.ts';

const SPLIT_BLOCKED_LABELS = new Set([
  'ss:deferred', 'ss:ask', 'ss:blocked',
  'rt:deferred', 'rt:ask', 'rt:blocked',
]);
const PROMOTE_BLOCKED_LABELS = new Set([
  'ss:deferred', 'ss:ask', 'ss:blocked', 'ss:hold', 'ss:wip', 'ss:go',
  'rt:deferred', 'rt:ask', 'rt:blocked', 'rt:hold', 'rt:wip', 'rt:go',
]);

export async function executeSupervisorActions(
  actions: SupervisorAction[],
  input: {
    home: string;
    supervisor?: string;
    now?: () => number;
    advance?: () => Promise<{ restart: boolean; failed?: boolean }>;
    openForge?: (project: ProjectRecord) => Promise<LaneForge>;
    env?: NodeJS.ProcessEnv;
    maxNewGo?: number;
    onNote?: (line: string) => void | Promise<void>;
    outbox?: OutboxSink;
  },
): Promise<ControlWakeResult> {
  const supervisor = input.supervisor === undefined ? undefined : assertSafeSupervisorName(input.supervisor);
  let restart = false;
  let advanceFailed = false;
  let upgradeSha: string | undefined;
  let upgradeCheckout: string | undefined;
  const rawMaxNewGo = input.maxNewGo;
  const maxNewGo = typeof rawMaxNewGo === 'number' && Number.isFinite(rawMaxNewGo)
    ? Math.max(0, Math.floor(rawMaxNewGo))
    : MAX_NEW_GO_PER_WAKE;
  let newGoCount = 0;
  const skippedPromotes: Array<{ issue: number; reason: string }> = [];
  const skippedCloses: Array<{ issue: number; reason: string }> = [];
  const skippedActions: Array<{ type: SupervisorAction['type']; issue?: number; reason: string }> = [];

  for (const action of actions) {
    if (action.type === 'hold') continue;
    if (action.type === 'remember') {
      const res = await appendSupervisorMemory(input.home, action.note, input.now, supervisor);
      if (!res.ok) {
        await appendSupervisorMemoryFeedback(input.home, res.reason, res.rejected, supervisor);
        skippedActions.push({ type: action.type, reason: res.reason });
      }
    }
    if (action.type === 'replace_memory') {
      const res = await replaceSupervisorMemory(input.home, action.notes, input.now, supervisor);
      if (!res.ok) {
        await appendSupervisorMemoryFeedback(input.home, res.reason, res.rejected, supervisor);
        skippedActions.push({ type: action.type, reason: res.reason });
      }
    }
    if (action.type === 'restart') restart = true;
    if (action.type === 'upgrade') {
      const sha = action.sha.trim();
      if (!sha) {
        const reason = 'upgrade skipped: blank sha';
        await recordPromoteSkip(input.home, reason, input.onNote, supervisor);
        skippedActions.push({ type: action.type, reason });
      } else {
        upgradeSha = sha;
        upgradeCheckout = (action.checkout ?? '').trim();
      }
    }
    if (action.type === 'advance' && input.advance) {
      const outcome = await input.advance();
      if (outcome.restart) restart = true;
      if (outcome.failed) advanceFailed = true;
    }
    if (action.type === 'unblock' || action.type === 'block') {
      const outcome = await applySessionDecision(input.home, action, { ...input, supervisor });
      if (outcome.skippedReason) {
        skippedActions.push({ type: action.type, issue: action.issue, reason: outcome.skippedReason });
      }
    }
    if (action.type === 'create') {
      const outcome = await applyCreate(input.home, action, { ...input, supervisor }, maxNewGo - newGoCount);
      newGoCount += outcome.created;
      if (outcome.skippedReason) {
        skippedActions.push({ type: 'create', reason: outcome.skippedReason });
      }
    }
    if (action.type === 'split') {
      const outcome = await applySplit(input.home, action, { ...input, supervisor }, maxNewGo - newGoCount);
      newGoCount += outcome.created;
      if (outcome.skippedReason) {
        skippedActions.push({ type: 'split', issue: action.issue, reason: outcome.skippedReason });
      }
    }
    if (action.type === 'promote') {
      const outcome = await applyPromote(input.home, action, { ...input, supervisor }, maxNewGo - newGoCount);
      newGoCount += outcome.promoted;
      if (outcome.skippedReason) {
        skippedPromotes.push({ issue: action.issue, reason: outcome.skippedReason });
        skippedActions.push({ type: 'promote', issue: action.issue, reason: outcome.skippedReason });
      }
    }
    if (action.type === 'close') {
      const outcome = await applyClose(input.home, action, { ...input, supervisor });
      if (outcome.skippedReason) {
        skippedCloses.push({ issue: action.issue, reason: outcome.skippedReason });
        skippedActions.push({ type: 'close', issue: action.issue, reason: outcome.skippedReason });
      }
    }
  }
  return {
    ...(restart ? { restart } : {}),
    ...(advanceFailed ? { advanceFailed } : {}),
    ...(upgradeSha ? { upgradeSha, upgradeCheckout: upgradeCheckout ?? '' } : {}),
    ...(skippedPromotes.length ? { skippedPromotes } : {}),
    ...(skippedCloses.length ? { skippedCloses } : {}),
    ...(skippedActions.length ? { skippedActions } : {}),
  };
}

function standaloneIssueBody(spec: ChildSpec): string {
  const files = spec.files.length ? spec.files.join(', ') : listedPaths(spec.body).join(', ');
  const acceptance = spec.acceptance?.trim() ?? '';
  return [
    files ? `Files: ${files}` : '',
    acceptance ? `Acceptance: ${acceptance}` : '',
    spec.body,
  ].filter((line) => line !== '').join('\n');
}

async function recordForgeOpenSkip(
  home: string,
  label: string,
  err: unknown,
  input: { supervisor?: string; onNote?: (line: string) => void | Promise<void> },
): Promise<string> {
  const msg = oneLine(err instanceof Error ? (err.message || String(err)) : String(err), 240);
  const reason = `${label} skipped: openForge failed (${msg})`;
  await recordPromoteSkip(home, reason, input.onNote, input.supervisor);
  return reason;
}

async function applyCreate(
  home: string,
  action: Extract<SupervisorAction, { type: 'create' }>,
  input: {
    supervisor?: string;
    openForge?: (project: ProjectRecord) => Promise<LaneForge>;
    env?: NodeJS.ProcessEnv;
    onNote?: (line: string) => void | Promise<void>;
  },
  remainingCap: number,
): Promise<{ created: number; skippedReason?: string }> {
  const title = action.title.trim();
  if (!title) {
    const reason = 'create skipped: blank title';
    await recordPromoteSkip(home, reason, input.onNote, input.supervisor);
    return { created: 0, skippedReason: reason };
  }
  if (remainingCap <= 0) {
    const reason = `create skipped: maxNewGo cap reached ("${oneLine(title, 80)}")`;
    await recordPromoteSkip(home, reason, input.onNote, input.supervisor);
    return { created: 0, skippedReason: reason };
  }
  const resolved = await resolveActionProjects(home, action, { supervisor: input.supervisor, onNote: input.onNote });
  if (!resolved.projects.length) return { created: 0, skippedReason: resolved.skippedReason };
  const openForge = input.openForge ?? ((project: ProjectRecord) => defaultForge(home, project, input.env));
  let openedAny = false;
  let lastForgeError: unknown;
  for (const project of resolved.projects) {
    let forge: LaneForge;
    try {
      forge = await openForge(project);
      openedAny = true;
    } catch (err) {
      lastForgeError = err;
      continue;
    }
    const normalizedTitle = title.toLowerCase();
    const existing = (await forge.listIssues()).find(
      (row) => row.state === 'open' && row.title.trim().toLowerCase() === normalizedTitle,
    );
    if (existing) {
      const reason = `create skipped: open issue #${existing.number} already exists with matching title`;
      await recordPromoteSkip(home, reason, input.onNote, input.supervisor);
      return { created: 0, skippedReason: reason };
    }
    const res = await forge.createIssue({
      title,
      body: standaloneIssueBody(action),
      labels: ['ss:go'],
    });
    await input.onNote?.(`created #${res.number}: ${oneLine(title, 120)}`);
    return { created: 1 };
  }
  if (!openedAny) {
    const reason = await recordForgeOpenSkip(home, 'create', lastForgeError, input);
    return { created: 0, skippedReason: reason };
  }
  return { created: 0 };
}

async function applySplit(
  home: string,
  action: Extract<SupervisorAction, { type: 'split' }>,
  input: {
    supervisor?: string;
    openForge?: (project: ProjectRecord) => Promise<LaneForge>;
    env?: NodeJS.ProcessEnv;
    onNote?: (line: string) => void | Promise<void>;
  },
  remainingCap: number,
): Promise<{ created: number; skippedReason?: string }> {
  if (remainingCap <= 0) {
    const reason = `split #${action.issue} skipped: maxNewGo cap reached`;
    await recordPromoteSkip(home, reason, input.onNote, input.supervisor);
    return { created: 0, skippedReason: reason };
  }
  const resolved = await resolveActionProjects(home, action, { supervisor: input.supervisor, onNote: input.onNote });
  if (!resolved.projects.length) return { created: 0, skippedReason: resolved.skippedReason };
  const openForge = input.openForge ?? ((project: ProjectRecord) => defaultForge(home, project, input.env));
  let openedAny = false;
  let lastForgeError: unknown;
  let sawClosedParentState: string | undefined;
  for (const project of resolved.projects) {
    let forge: LaneForge;
    try {
      forge = await openForge(project);
      openedAny = true;
    } catch (err) {
      lastForgeError = err;
      continue;
    }
    const issues = await forge.listIssues();
    const candidate = issues.find((row) => row.number === action.issue);
    if (!candidate) continue;
    if (candidate.state !== 'open') {
      sawClosedParentState = candidate.state;
      continue;
    }
    const parent = candidate;
    const blockedLabels = parent.labels.filter((label) => SPLIT_BLOCKED_LABELS.has(label.trim().toLowerCase()));
    if (blockedLabels.length) {
      const reason = `split #${parent.number} skipped: parent has blocked label ${blockedLabels.join(', ')}`;
      await recordPromoteSkip(home, reason, input.onNote, input.supervisor);
      return { created: 0, skippedReason: reason };
    }
    const openByTitle = new Map<string, number>();
    for (const row of issues) {
      if (row.state !== 'open') continue;
      const normalizedTitle = row.title.trim().toLowerCase();
      if (!openByTitle.has(normalizedTitle)) {
        openByTitle.set(normalizedTitle, row.number);
      }
    }
    const created: number[] = [];
    const skipped: string[] = [];
    let blankTitleSkipped = 0;
    let capSkipped = 0;
    for (const child of action.children) {
      const normalizedTitle = child.title.trim().toLowerCase();
      if (!normalizedTitle) {
        blankTitleSkipped += 1;
        continue;
      }
      if (created.length >= remainingCap) {
        capSkipped += 1;
        continue;
      }
      const existingNumber = openByTitle.get(normalizedTitle);
      if (existingNumber !== undefined) {
        skipped.push(`#${existingNumber} ("${oneLine(child.title, 80)}")`);
        continue;
      }
      const res = await forge.createIssue({
        title: child.title,
        body: childBody(parent.number, child),
        labels: ['ss:go'],
      });
      created.push(res.number);
      openByTitle.set(normalizedTitle, res.number);
    }
    if (created.length) {
      if (!hasLabel(parent.labels, 'hold')) {
        await forge.addLabels(parent.number, ['ss:hold']);
      }
      const parentGo = matchingLabels(parent.labels, ['go']);
      if (parentGo.length) {
        await forge.removeLabels(parent.number, parentGo);
      }
      await forge.comment(parent.number, `Split into child issues: ${created.map((n) => `#${n}`).join(', ')}.`);
    }
    const skipReasons: string[] = [];
    if (blankTitleSkipped > 0) {
      skipReasons.push(
        `split #${parent.number} skipped ${blankTitleSkipped} child issue${blankTitleSkipped === 1 ? '' : 's'}: blank title`,
      );
    }
    if (skipped.length) {
      skipReasons.push(
        `split #${parent.number} skipped ${skipped.length} child issue${skipped.length === 1 ? '' : 's'}: open issue${skipped.length === 1 ? '' : 's'} already exist${skipped.length === 1 ? 's' : ''} with matching title (${skipped.join(', ')})`,
      );
    }
    if (capSkipped > 0) {
      skipReasons.push(
        `split #${parent.number} skipped ${capSkipped} child issue${capSkipped === 1 ? '' : 's'}: maxNewGo cap reached`,
      );
    }
    let skippedReason: string | undefined;
    if (skipReasons.length) {
      skippedReason = skipReasons.join('; ');
      await recordPromoteSkip(home, skippedReason, input.onNote, input.supervisor);
    }
    return { created: created.length, ...(skippedReason ? { skippedReason } : {}) };
  }
  if (!openedAny) {
    const reason = await recordForgeOpenSkip(home, `split #${action.issue}`, lastForgeError, input);
    return { created: 0, skippedReason: reason };
  }
  const reason = sawClosedParentState
    ? `split #${action.issue} skipped: parent issue is ${sawClosedParentState}`
    : `split #${action.issue} skipped: parent issue not found`;
  await recordPromoteSkip(home, reason, input.onNote, input.supervisor);
  return { created: 0, skippedReason: reason };
}

async function applyPromote(
  home: string,
  action: Extract<SupervisorAction, { type: 'promote' }>,
  input: {
    supervisor?: string;
    openForge?: (project: ProjectRecord) => Promise<LaneForge>;
    env?: NodeJS.ProcessEnv;
    onNote?: (line: string) => void | Promise<void>;
  },
  remainingCap: number,
): Promise<{ promoted: number; skippedReason?: string }> {
  if (remainingCap <= 0) {
    const reason = `promote #${action.issue} skipped: maxNewGo cap reached`;
    await recordPromoteSkip(home, reason, input.onNote, input.supervisor);
    return { promoted: 0, skippedReason: reason };
  }
  const resolved = await resolveActionProjects(home, action, { supervisor: input.supervisor, onNote: input.onNote });
  if (!resolved.projects.length) return { promoted: 0, skippedReason: resolved.skippedReason };
  const openForge = input.openForge ?? ((project: ProjectRecord) => defaultForge(home, project, input.env));
  let openedAny = false;
  let lastForgeError: unknown;
  let sawClosedIssueState: string | undefined;
  for (const project of resolved.projects) {
    let forge: LaneForge;
    try {
      forge = await openForge(project);
      openedAny = true;
    } catch (err) {
      lastForgeError = err;
      continue;
    }
    const issues = await forge.listIssues();
    const candidate = issues.find((row) => row.number === action.issue);
    if (!candidate) continue;
    if (candidate.state !== 'open') {
      sawClosedIssueState = candidate.state;
      continue;
    }
    const issue = candidate;
    const blockedLabels = issue.labels.filter((label) => PROMOTE_BLOCKED_LABELS.has(label.trim().toLowerCase()));
    if (blockedLabels.length) {
      const reason = `promote #${issue.number} skipped: blocked label ${blockedLabels.join(', ')}`;
      await recordPromoteSkip(home, reason, input.onNote, input.supervisor);
      return { promoted: 0, skippedReason: reason };
    }
    const pr = await findLanePull(forge, issue.number);
    if (pr && !pr.merged) {
      const reason = `promote #${issue.number} skipped: open PR #${pr.number} already exists`;
      await recordPromoteSkip(home, reason, input.onNote, input.supervisor);
      return { promoted: 0, skippedReason: reason };
    }

    const deps = parseDependencyIssues(issue.body, issue.number);
    if (deps.length) {
      const openNumbers = new Set(issues.filter((row) => row.state === 'open').map((row) => row.number));
      const openDeps = deps.filter((dep) => openNumbers.has(dep));
      if (openDeps.length) {
        const reason = `promote #${issue.number} skipped: open dependency ${openDeps.map((n) => `#${n}`).join(', ')}`;
        await recordPromoteSkip(home, reason, input.onNote, input.supervisor);
        return { promoted: 0, skippedReason: reason };
      }
    }

    const unpassedPrereqs = parseUnpassedOperatorOrExamPrerequisites(issue.body);
    if (unpassedPrereqs.length) {
      let comments: Array<{ body: string }> = [];
      try {
        comments = await forge.listComments(issue.number);
      } catch {
        comments = [];
      }
      if (!commentsRecordOperatorExamPass(comments)) {
        const reason = `promote #${issue.number} skipped: unpassed operator-run/exam prerequisite (${oneLine(unpassedPrereqs[0], 120)})`;
        await recordPromoteSkip(home, reason, input.onNote, input.supervisor);
        return { promoted: 0, skippedReason: reason };
      }
    }

    await forge.addLabels(issue.number, ['ss:go']);
    return { promoted: 1 };
  }
  if (!openedAny) {
    const reason = await recordForgeOpenSkip(home, `promote #${action.issue}`, lastForgeError, input);
    return { promoted: 0, skippedReason: reason };
  }
  const reason = sawClosedIssueState
    ? `promote #${action.issue} skipped: issue is ${sawClosedIssueState}`
    : `promote #${action.issue} skipped: issue not found`;
  await recordPromoteSkip(home, reason, input.onNote, input.supervisor);
  return { promoted: 0, skippedReason: reason };
}

async function applyClose(
  home: string,
  action: Extract<SupervisorAction, { type: 'close' }>,
  input: {
    supervisor?: string;
    now?: () => number;
    openForge?: (project: ProjectRecord) => Promise<LaneForge>;
    env?: NodeJS.ProcessEnv;
    onNote?: (line: string) => void | Promise<void>;
  },
): Promise<{ skippedReason?: string }> {
  const resolved = await resolveActionProjects(home, action, { supervisor: input.supervisor, onNote: input.onNote });
  if (!resolved.projects.length) return { skippedReason: resolved.skippedReason };
  const openForge = input.openForge ?? ((project: ProjectRecord) => defaultForge(home, project, input.env));
  let openedAny = false;
  let lastForgeError: unknown;
  for (const project of resolved.projects) {
    let forge: LaneForge;
    try {
      forge = await openForge(project);
      openedAny = true;
    } catch (err) {
      lastForgeError = err;
      continue;
    }
    const issues = await forge.listIssues();
    const issue = issues.find((row) => row.number === action.issue);
    if (!issue) continue;
    const reason = action.reason.trim();
    if (issue.state !== 'open') {
      const inbox = openSupervisorInbox(home, { now: input.now, supervisor: input.supervisor });
      resolveClosedIssueNotices({
        inbox,
        issue: issue.number,
        slug: project.slug,
        by: 'supervisor',
        reply: reason || 'Issue closed',
        now: input.now?.(),
      });
      return {};
    }

    let config;
    try {
      config = await loadProjectConfig(project.checkout);
    } catch {
      config = undefined;
    }
    const state = await loadState(home, project.slug, config);
    if (state.lanes.some((lane) => lane.issue === action.issue)) {
      const reason = `close #${issue.number} refused: active lane holds issue`;
      await recordPromoteSkip(home, reason, input.onNote, input.supervisor);
      return { skippedReason: reason };
    }

    if (reason) {
      await forge.comment(issue.number, reason);
    }
    await forge.closeIssue(issue.number);
    const inbox = openSupervisorInbox(home, { now: input.now, supervisor: input.supervisor });
    resolveClosedIssueNotices({
      inbox,
      issue: issue.number,
      slug: project.slug,
      by: 'supervisor',
      reply: reason || 'Issue closed',
      now: input.now?.(),
    });
    return {};
  }
  if (!openedAny) {
    const reason = await recordForgeOpenSkip(home, `close #${action.issue}`, lastForgeError, input);
    return { skippedReason: reason };
  }
  const reason = `close #${action.issue} skipped: issue not found`;
  await recordPromoteSkip(home, reason, input.onNote, input.supervisor);
  return { skippedReason: reason };
}
