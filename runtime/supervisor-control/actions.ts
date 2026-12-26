import { listedPaths, type LaneForge } from '../lanes.ts';
import { loadProjectConfig, type ProjectConfig } from '../project-config.ts';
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

const HOME_ERROR = 'home must be a non-blank string without NUL bytes';
const SPLIT_BLOCKED_LABELS = new Set([
  'ss:deferred', 'ss:ask', 'ss:blocked',
  'rt:deferred', 'rt:ask', 'rt:blocked',
]);
const PROMOTE_BLOCKED_LABELS = new Set([
  'ss:deferred', 'ss:ask', 'ss:blocked', 'ss:hold', 'ss:wip', 'ss:go',
  'rt:deferred', 'rt:ask', 'rt:blocked', 'rt:hold', 'rt:wip', 'rt:go',
]);
const ACTION_TYPES = new Set<SupervisorAction['type']>([
  'advance', 'hold', 'unblock', 'block', 'create', 'split', 'promote', 'close',
  'remember', 'replace_memory', 'upgrade', 'restart',
]);

type ActionInput = {
  home: string;
  supervisor?: string;
  now: () => number;
  openForge?: (project: ProjectRecord) => Promise<LaneForge>;
  openForgeInvalid: boolean;
  env?: NodeJS.ProcessEnv;
  onNote?: (line: string) => void | Promise<void>;
  outbox?: OutboxSink;
};

type IssueRow = {
  number: number;
  title: string;
  body: string;
  labels: string[];
  state: string;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** Plain data objects, including null-prototype dictionaries. Arrays and class instances are not plain. */
function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (!isRecord(value)) return false;
  try {
    const proto = Object.getPrototypeOf(value);
    return proto === Object.prototype || proto === null;
  } catch {
    return false;
  }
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
  if (typeof value !== 'function') return undefined;
  return async (line: string) => {
    try {
      await Promise.resolve(Reflect.apply(value, undefined, [line]));
    } catch {
      // best-effort logging must never stall execution
    }
  };
}

function safeNow(raw: unknown): () => number {
  if (typeof raw !== 'function') return () => Date.now();
  return () => {
    try {
      const value: unknown = Reflect.apply(raw, undefined, []);
      if (typeof value === 'number' && Number.isFinite(value)) {
        const date = new Date(value);
        if (!Number.isNaN(date.getTime())) return value;
      }
    } catch {
      // throwing or non-finite clocks fall back to the wall clock
    }
    return Date.now();
  };
}

function positiveIssue(value: unknown): number | undefined {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value <= 0) return undefined;
  return value;
}

function stringList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const out: string[] = [];
  for (const item of value) {
    if (typeof item === 'string') out.push(item);
  }
  return out;
}

function actionType(action: object): SupervisorAction['type'] | undefined {
  const type = readOwn(action, 'type');
  return typeof type === 'string' && ACTION_TYPES.has(type as SupervisorAction['type'])
    ? type as SupervisorAction['type']
    : undefined;
}

function usableTitle(value: unknown): string | undefined {
  if (typeof value !== 'string' || value.includes('\0')) return undefined;
  const title = value.trim();
  return title ? value : undefined;
}

function normalizedTitle(value: string): string {
  return value.trim().toLowerCase();
}

function cleanReason(value: unknown): string {
  if (typeof value !== 'string' || value.includes('\0')) return '';
  return value.trim();
}

function normalizeMaxNewGo(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value)
    ? Math.max(0, Math.floor(value))
    : MAX_NEW_GO_PER_WAKE;
}

function standaloneIssueBody(spec: unknown): string {
  const record = isRecord(spec) ? spec : {};
  const files = stringList(readOwn(record, 'files'));
  const bodyRaw = readOwn(record, 'body');
  const body = typeof bodyRaw === 'string' ? bodyRaw : '';
  const listed = files.length ? files.join(', ') : listedPaths(body).join(', ');
  const acceptanceRaw = readOwn(record, 'acceptance');
  const acceptance = typeof acceptanceRaw === 'string' && !acceptanceRaw.includes('\0')
    ? acceptanceRaw.trim()
    : '';
  return [
    listed ? `Files: ${listed}` : '',
    acceptance ? `Acceptance: ${acceptance}` : '',
    body,
  ].filter((line) => line !== '').join('\n');
}

async function recordForgeOpenSkip(
  home: string,
  label: string,
  err: unknown,
  input: { supervisor?: string; onNote?: (line: string) => void | Promise<void> },
): Promise<string> {
  const msg = oneLine(errorText(err), 240);
  const reason = `${label} skipped: openForge failed (${msg})`;
  await recordPromoteSkip(home, reason, input.onNote, input.supervisor);
  return reason;
}

async function noteSkip(
  home: string,
  reason: string,
  input: { supervisor?: string; onNote?: (line: string) => void | Promise<void> },
): Promise<string> {
  await recordPromoteSkip(home, reason, input.onNote, input.supervisor);
  return reason;
}

function childSpec(child: object): ChildSpec {
  const acceptance = readOwn(child, 'acceptance');
  return {
    title: typeof readOwn(child, 'title') === 'string' ? readOwn(child, 'title') as string : '',
    body: typeof readOwn(child, 'body') === 'string' ? readOwn(child, 'body') as string : '',
    files: stringList(readOwn(child, 'files')),
    ...(typeof acceptance === 'string' && !acceptance.includes('\0') ? { acceptance } : {}),
  };
}

function readIssueRows(payload: unknown): IssueRow[] | undefined {
  if (!Array.isArray(payload)) return undefined;
  const rows: IssueRow[] = [];
  for (const row of payload) {
    if (!isRecord(row)) continue;
    const number = positiveIssue(readOwn(row, 'number'));
    if (number === undefined) continue;
    const title = readOwn(row, 'title');
    const body = readOwn(row, 'body');
    const state = readOwn(row, 'state');
    rows.push({
      number,
      title: typeof title === 'string' ? title : '',
      body: typeof body === 'string' ? body : '',
      labels: stringList(readOwn(row, 'labels')),
      state: typeof state === 'string' ? state : '',
    });
  }
  return rows;
}

async function callMethod(
  forge: object,
  method: string,
  args: unknown[],
): Promise<{ ok: true; value: unknown } | { ok: false; error: unknown }> {
  const fn = readOwn(forge, method);
  if (typeof fn !== 'function') {
    return { ok: false, error: new Error(`forge.${method} must be a function`) };
  }
  try {
    return { ok: true, value: await Promise.resolve(Reflect.apply(fn, forge, args)) };
  } catch (err) {
    return { ok: false, error: err };
  }
}

function createdNumber(value: unknown): number | undefined {
  if (!isRecord(value)) return undefined;
  return positiveIssue(readOwn(value, 'number'));
}

async function openProjectForge(
  opener: (project: ProjectRecord) => Promise<LaneForge>,
  project: ProjectRecord,
): Promise<{ forge?: object; error?: unknown }> {
  try {
    const opened: unknown = await Promise.resolve(Reflect.apply(opener, undefined, [project]));
    if (!isRecord(opened)) return { error: new Error('openForge returned an invalid forge') };
    return { forge: opened };
  } catch (err) {
    return { error: err };
  }
}

function forgeOpener(home: string, input: ActionInput): (project: ProjectRecord) => Promise<LaneForge> {
  return input.openForge ?? ((project: ProjectRecord) => defaultForge(home, project, input.env));
}

function blockedLabels(labels: string[], blocked: Set<string>): string[] {
  return labels.filter((label) => blocked.has(label.trim().toLowerCase()));
}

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
  const rawActions: unknown = actions;
  const rawInput: unknown = input;
  if (!isPlainObject(rawInput)) throw new Error('input must be a plain object');
  assertHome(readOwn(rawInput, 'home'));
  const home = readOwn(rawInput, 'home') as string;
  const supervisorRaw = readOwn(rawInput, 'supervisor');
  const supervisor = supervisorRaw === undefined ? undefined : requireSupervisor(supervisorRaw);
  const onNote = asNote(readOwn(rawInput, 'onNote'));
  const advance = readOwn(rawInput, 'advance');
  const advanceFn = typeof advance === 'function' ? advance : undefined;
  const openForgeRaw = readOwn(rawInput, 'openForge');
  const openForgeInvalid = openForgeRaw != null && typeof openForgeRaw !== 'function';
  const openForge = typeof openForgeRaw === 'function'
    ? openForgeRaw as (project: ProjectRecord) => Promise<LaneForge>
    : undefined;
  const envRaw = readOwn(rawInput, 'env');
  const env = isPlainObject(envRaw) ? envRaw as NodeJS.ProcessEnv : undefined;
  const now = safeNow(readOwn(rawInput, 'now'));
  const outboxRaw = readOwn(rawInput, 'outbox');
  const outbox = isRecord(outboxRaw) ? outboxRaw as unknown as OutboxSink : undefined;
  const maxNewGo = normalizeMaxNewGo(readOwn(rawInput, 'maxNewGo'));
  const actionInput: ActionInput = {
    home,
    supervisor,
    now,
    openForge,
    openForgeInvalid,
    env,
    onNote,
    outbox,
  };

  let restart = false;
  let advanceFailed = false;
  let upgradeSha: string | undefined;
  let upgradeCheckout: string | undefined;
  let newGoCount = 0;
  const skippedPromotes: Array<{ issue: number; reason: string }> = [];
  const skippedCloses: Array<{ issue: number; reason: string }> = [];
  const skippedActions: Array<{ type: SupervisorAction['type']; issue?: number; reason: string }> = [];
  const list = Array.isArray(rawActions) ? rawActions : [];

  for (const entry of list) {
    if (!isRecord(entry)) continue;
    const type = actionType(entry);
    if (!type || type === 'hold') continue;
    if (type === 'remember') {
      const res = await appendSupervisorMemory(home, readOwn(entry, 'note') as string, now, supervisor);
      if (!res.ok) {
        await appendSupervisorMemoryFeedback(home, res.reason, res.rejected, supervisor);
        skippedActions.push({ type, reason: res.reason });
      }
    }
    if (type === 'replace_memory') {
      const notes = readOwn(entry, 'notes');
      const res = await replaceSupervisorMemory(home, Array.isArray(notes) ? notes as string[] : [], now, supervisor);
      if (!res.ok) {
        await appendSupervisorMemoryFeedback(home, res.reason, res.rejected, supervisor);
        skippedActions.push({ type, reason: res.reason });
      }
    }
    if (type === 'restart') restart = true;
    if (type === 'upgrade') {
      const shaRaw = readOwn(entry, 'sha');
      const sha = typeof shaRaw === 'string' && !shaRaw.includes('\0') ? shaRaw.trim() : '';
      if (!sha) {
        const reason = 'upgrade skipped: blank sha';
        await noteSkip(home, reason, actionInput);
        skippedActions.push({ type, reason });
      } else {
        const checkoutRaw = readOwn(entry, 'checkout');
        upgradeSha = sha;
        upgradeCheckout = typeof checkoutRaw === 'string' && !checkoutRaw.includes('\0') ? checkoutRaw.trim() : '';
      }
    }
    if (type === 'advance' && advanceFn) {
      try {
        const outcome: unknown = await Promise.resolve(Reflect.apply(advanceFn, undefined, []));
        if (isRecord(outcome)) {
          if (readOwn(outcome, 'restart')) restart = true;
          if (readOwn(outcome, 'failed')) advanceFailed = true;
        }
      } catch (err) {
        if (err instanceof TypeError || err instanceof RangeError || !(err instanceof Error)) {
          advanceFailed = true;
        } else {
          throw err;
        }
      }
    }
    if (type === 'unblock' || type === 'block') {
      const outcome = await applySessionDecision(home, entry as Extract<SupervisorAction, { type: 'unblock' | 'block' }>, {
        supervisor,
        now,
        ...(openForge ? { openForge } : {}),
        ...(openForgeInvalid ? { openForge: openForgeRaw as (project: ProjectRecord) => Promise<LaneForge> } : {}),
        ...(env ? { env } : {}),
        ...(onNote ? { onNote } : {}),
        ...(outbox ? { outbox } : {}),
      });
      if (outcome.skippedReason) {
        const issue = positiveIssue(readOwn(entry, 'issue'));
        skippedActions.push({
          type,
          ...(issue !== undefined ? { issue } : {}),
          reason: outcome.skippedReason,
        });
      }
    }
    if (type === 'create') {
      const outcome = await applyCreate(home, entry, actionInput, maxNewGo - newGoCount);
      newGoCount += outcome.created;
      if (outcome.skippedReason) skippedActions.push({ type: 'create', reason: outcome.skippedReason });
    }
    if (type === 'split') {
      const outcome = await applySplit(home, entry, actionInput, maxNewGo - newGoCount);
      newGoCount += outcome.created;
      if (outcome.skippedReason) {
        skippedActions.push({
          type: 'split',
          ...(outcome.issue !== undefined ? { issue: outcome.issue } : {}),
          reason: outcome.skippedReason,
        });
      }
    }
    if (type === 'promote') {
      const outcome = await applyPromote(home, entry, actionInput, maxNewGo - newGoCount);
      newGoCount += outcome.promoted;
      if (outcome.skippedReason) {
        if (outcome.issue !== undefined) skippedPromotes.push({ issue: outcome.issue, reason: outcome.skippedReason });
        skippedActions.push({
          type: 'promote',
          ...(outcome.issue !== undefined ? { issue: outcome.issue } : {}),
          reason: outcome.skippedReason,
        });
      }
    }
    if (type === 'close') {
      const outcome = await applyClose(home, entry, actionInput);
      if (outcome.skippedReason) {
        if (outcome.issue !== undefined) skippedCloses.push({ issue: outcome.issue, reason: outcome.skippedReason });
        skippedActions.push({
          type: 'close',
          ...(outcome.issue !== undefined ? { issue: outcome.issue } : {}),
          reason: outcome.skippedReason,
        });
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

async function projectAutoCreateEnabled(project: ProjectRecord): Promise<boolean> {
  const checkout = readOwn(project, 'checkout');
  if (typeof checkout !== 'string' || checkout.includes('\0')) return true;
  try {
    const config = await loadProjectConfig(checkout);
    return readOwn(config, 'autoCreate') !== false;
  } catch {
    return true;
  }
}

async function applyCreate(
  home: string,
  action: object,
  input: ActionInput,
  remainingCap: number,
): Promise<{ created: number; skippedReason?: string }> {
  const title = usableTitle(readOwn(action, 'title'));
  if (!title) {
    const reason = 'create skipped: blank title';
    await noteSkip(home, reason, input);
    return { created: 0, skippedReason: reason };
  }
  if (remainingCap <= 0) {
    const reason = `create skipped: maxNewGo cap reached ("${oneLine(title, 80)}")`;
    await noteSkip(home, reason, input);
    return { created: 0, skippedReason: reason };
  }
  if (input.openForgeInvalid) {
    const reason = 'create skipped: openForge must be a function';
    await noteSkip(home, reason, input);
    return { created: 0, skippedReason: reason };
  }
  const resolved = await resolveActionProjects(home, action as { type: SupervisorAction['type'] }, {
    supervisor: input.supervisor,
    onNote: input.onNote,
  });
  if (!resolved.projects.length) return { created: 0, skippedReason: resolved.skippedReason };
  const allowedProjects: ProjectRecord[] = [];
  for (const project of resolved.projects) {
    if (await projectAutoCreateEnabled(project)) allowedProjects.push(project);
  }
  if (!allowedProjects.length) {
    const reason = 'create skipped: autoCreate is disabled';
    await noteSkip(home, reason, input);
    return { created: 0, skippedReason: reason };
  }
  const opener = forgeOpener(home, input);
  let openedAny = false;
  let lastForgeError: unknown;
  let sawValidList = false;
  let sawMalformedList = false;
  let lastListError: unknown;
  for (const project of allowedProjects) {
    const opened = await openProjectForge(opener, project);
    if (!opened.forge) {
      lastForgeError = opened.error;
      continue;
    }
    openedAny = true;
    const listed = await callMethod(opened.forge, 'listIssues', []);
    if (!listed.ok) {
      lastListError = listed.error;
      continue;
    }
    const rows = readIssueRows(listed.value);
    if (!rows) {
      sawMalformedList = true;
      continue;
    }
    sawValidList = true;
    const normalized = normalizedTitle(title);
    const existing = rows.find((row) => row.state === 'open' && normalizedTitle(row.title) === normalized);
    if (existing) {
      const reason = `create skipped: open issue #${existing.number} already exists with matching title`;
      await noteSkip(home, reason, input);
      return { created: 0, skippedReason: reason };
    }
    const created = await callMethod(opened.forge, 'createIssue', [{
      title: title.trim(),
      body: standaloneIssueBody(action),
      labels: ['ss:go'],
    }]);
    if (!created.ok) {
      const reason = `create skipped: createIssue failed (${oneLine(errorText(created.error), 240)})`;
      await noteSkip(home, reason, input);
      return { created: 0, skippedReason: reason };
    }
    const number = createdNumber(created.value);
    if (number === undefined) {
      const reason = 'create skipped: malformed createIssue result';
      await noteSkip(home, reason, input);
      return { created: 0, skippedReason: reason };
    }
    await input.onNote?.(`created #${number}: ${oneLine(title, 120)}`);
    return { created: 1 };
  }
  if (!openedAny) {
    const reason = await recordForgeOpenSkip(home, 'create', lastForgeError, input);
    return { created: 0, skippedReason: reason };
  }
  if (!sawValidList && lastListError) {
    const reason = `create skipped: listIssues failed (${oneLine(errorText(lastListError), 240)})`;
    await noteSkip(home, reason, input);
    return { created: 0, skippedReason: reason };
  }
  if (!sawValidList && sawMalformedList) {
    const reason = 'create skipped: malformed listIssues payload';
    await noteSkip(home, reason, input);
    return { created: 0, skippedReason: reason };
  }
  return { created: 0 };
}

async function applySplit(
  home: string,
  action: object,
  input: ActionInput,
  remainingCap: number,
): Promise<{ created: number; skippedReason?: string; issue?: number }> {
  const issue = positiveIssue(readOwn(action, 'issue'));
  if (issue === undefined) {
    const reason = 'split skipped: issue must be a positive safe integer';
    await noteSkip(home, reason, input);
    return { created: 0, skippedReason: reason };
  }
  if (remainingCap <= 0) {
    const reason = `split #${issue} skipped: maxNewGo cap reached`;
    await noteSkip(home, reason, input);
    return { created: 0, skippedReason: reason, issue };
  }
  const childrenRaw = readOwn(action, 'children');
  if (!Array.isArray(childrenRaw)) {
    const reason = `split #${issue} skipped: children must be an array`;
    await noteSkip(home, reason, input);
    return { created: 0, skippedReason: reason, issue };
  }
  if (input.openForgeInvalid) {
    const reason = `split #${issue} skipped: openForge must be a function`;
    await noteSkip(home, reason, input);
    return { created: 0, skippedReason: reason, issue };
  }
  const resolved = await resolveActionProjects(home, action as { type: SupervisorAction['type'] }, {
    supervisor: input.supervisor,
    onNote: input.onNote,
  });
  if (!resolved.projects.length) return { created: 0, skippedReason: resolved.skippedReason, issue };
  const opener = forgeOpener(home, input);
  let openedAny = false;
  let lastForgeError: unknown;
  let sawClosedParentState: string | undefined;
  let sawValidList = false;
  let sawMalformedList = false;
  let lastListError: unknown;
  for (const project of resolved.projects) {
    const opened = await openProjectForge(opener, project);
    if (!opened.forge) {
      lastForgeError = opened.error;
      continue;
    }
    openedAny = true;
    const listed = await callMethod(opened.forge, 'listIssues', []);
    if (!listed.ok) {
      lastListError = listed.error;
      continue;
    }
    const rows = readIssueRows(listed.value);
    if (!rows) {
      sawMalformedList = true;
      continue;
    }
    sawValidList = true;
    const parent = rows.find((row) => row.number === issue);
    if (!parent) continue;
    if (parent.state !== 'open') {
      sawClosedParentState = parent.state || 'closed';
      continue;
    }
    const blocked = blockedLabels(parent.labels, SPLIT_BLOCKED_LABELS);
    if (blocked.length) {
      const reason = `split #${parent.number} skipped: parent has blocked label ${blocked.join(', ')}`;
      await noteSkip(home, reason, input);
      return { created: 0, skippedReason: reason, issue };
    }
    const openByTitle = new Map<string, number>();
    for (const row of rows) {
      if (row.state !== 'open') continue;
      const key = normalizedTitle(row.title);
      if (key && !openByTitle.has(key)) openByTitle.set(key, row.number);
    }
    const created: number[] = [];
    const skipped: string[] = [];
    let blankTitleSkipped = 0;
    let malformedSkipped = 0;
    let capSkipped = 0;
    let createFailed = 0;
    let malformedResult = 0;
    for (const child of childrenRaw) {
      if (!isPlainObject(child)) {
        malformedSkipped += 1;
        continue;
      }
      const rawTitle = usableTitle(readOwn(child, 'title'));
      const key = rawTitle ? normalizedTitle(rawTitle) : '';
      if (!key) {
        blankTitleSkipped += 1;
        continue;
      }
      if (created.length >= remainingCap) {
        capSkipped += 1;
        continue;
      }
      const existingNumber = openByTitle.get(key);
      if (existingNumber !== undefined) {
        skipped.push(`#${existingNumber} ("${oneLine(rawTitle ?? '', 80)}")`);
        continue;
      }
      let body = '';
      try {
        body = childBody(parent.number, childSpec(child));
      } catch (err) {
        if (err instanceof TypeError || err instanceof RangeError || !(err instanceof Error)) {
          malformedSkipped += 1;
          continue;
        }
        throw err;
      }
      const res = await callMethod(opened.forge, 'createIssue', [{
        title: rawTitle,
        body,
        labels: ['ss:go'],
      }]);
      if (!res.ok) {
        createFailed += 1;
        continue;
      }
      const number = createdNumber(res.value);
      if (number === undefined) {
        malformedResult += 1;
        continue;
      }
      created.push(number);
      openByTitle.set(key, number);
    }
    if (created.length) {
      if (!hasLabel(parent.labels, 'hold')) {
        await callMethod(opened.forge, 'addLabels', [parent.number, ['ss:hold']]);
      }
      const parentGo = matchingLabels(parent.labels, ['go']);
      if (parentGo.length) await callMethod(opened.forge, 'removeLabels', [parent.number, parentGo]);
      await callMethod(opened.forge, 'comment', [
        parent.number,
        `Split into child issues: ${created.map((n) => `#${n}`).join(', ')}.`,
      ]);
    }
    const skipReasons: string[] = [];
    if (blankTitleSkipped > 0) {
      skipReasons.push(
        `split #${parent.number} skipped ${blankTitleSkipped} child issue${blankTitleSkipped === 1 ? '' : 's'}: blank title`,
      );
    }
    if (malformedSkipped > 0) {
      skipReasons.push(
        `split #${parent.number} skipped ${malformedSkipped} child issue${malformedSkipped === 1 ? '' : 's'}: malformed child spec`,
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
    if (createFailed > 0) {
      skipReasons.push(
        `split #${parent.number} skipped ${createFailed} child issue${createFailed === 1 ? '' : 's'}: createIssue failed`,
      );
    }
    if (malformedResult > 0) {
      skipReasons.push(
        `split #${parent.number} skipped ${malformedResult} child issue${malformedResult === 1 ? '' : 's'}: malformed createIssue result`,
      );
    }
    let skippedReason: string | undefined;
    if (skipReasons.length) {
      skippedReason = skipReasons.join('; ');
      await noteSkip(home, skippedReason, input);
    }
    return { created: created.length, ...(skippedReason ? { skippedReason } : {}), issue };
  }
  if (!openedAny) {
    const reason = await recordForgeOpenSkip(home, `split #${issue}`, lastForgeError, input);
    return { created: 0, skippedReason: reason, issue };
  }
  if (!sawValidList && lastListError) {
    const reason = `split #${issue} skipped: listIssues failed (${oneLine(errorText(lastListError), 240)})`;
    await noteSkip(home, reason, input);
    return { created: 0, skippedReason: reason, issue };
  }
  if (!sawValidList && sawMalformedList) {
    const reason = `split #${issue} skipped: malformed listIssues payload`;
    await noteSkip(home, reason, input);
    return { created: 0, skippedReason: reason, issue };
  }
  const reason = sawClosedParentState
    ? `split #${issue} skipped: parent issue is ${sawClosedParentState}`
    : `split #${issue} skipped: parent issue not found`;
  await noteSkip(home, reason, input);
  return { created: 0, skippedReason: reason, issue };
}

async function safeFindPull(
  forge: object,
  issue: number,
): Promise<{ ok: true; pull: Record<string, unknown> | null } | { ok: false; error: unknown }> {
  const findPull = readOwn(forge, 'findPull');
  if (typeof findPull !== 'function') {
    return { ok: false, error: new Error('forge.findPull must be a function') };
  }
  try {
    const first: unknown = await Promise.resolve(Reflect.apply(findPull, forge, [`ss/${issue}`]));
    const pull: unknown = first ?? await Promise.resolve(Reflect.apply(findPull, forge, [`rt/${issue}`]));
    if (pull == null) return { ok: true, pull: null };
    if (!isRecord(pull)) return { ok: false, error: new Error('forge.findPull returned a malformed pull') };
    return { ok: true, pull };
  } catch (err) {
    return { ok: false, error: err };
  }
}

async function applyPromote(
  home: string,
  action: object,
  input: ActionInput,
  remainingCap: number,
): Promise<{ promoted: number; skippedReason?: string; issue?: number }> {
  const issue = positiveIssue(readOwn(action, 'issue'));
  if (issue === undefined) {
    const reason = 'promote skipped: issue must be a positive safe integer';
    await noteSkip(home, reason, input);
    return { promoted: 0, skippedReason: reason };
  }
  if (remainingCap <= 0) {
    const reason = `promote #${issue} skipped: maxNewGo cap reached`;
    await noteSkip(home, reason, input);
    return { promoted: 0, skippedReason: reason, issue };
  }
  if (input.openForgeInvalid) {
    const reason = `promote #${issue} skipped: openForge must be a function`;
    await noteSkip(home, reason, input);
    return { promoted: 0, skippedReason: reason, issue };
  }
  const resolved = await resolveActionProjects(home, action as { type: SupervisorAction['type'] }, {
    supervisor: input.supervisor,
    onNote: input.onNote,
  });
  if (!resolved.projects.length) return { promoted: 0, skippedReason: resolved.skippedReason, issue };
  const opener = forgeOpener(home, input);
  let openedAny = false;
  let lastForgeError: unknown;
  let sawClosedIssueState: string | undefined;
  let sawValidList = false;
  let sawMalformedList = false;
  let lastListError: unknown;
  for (const project of resolved.projects) {
    const opened = await openProjectForge(opener, project);
    if (!opened.forge) {
      lastForgeError = opened.error;
      continue;
    }
    openedAny = true;
    const listed = await callMethod(opened.forge, 'listIssues', []);
    if (!listed.ok) {
      lastListError = listed.error;
      continue;
    }
    const rows = readIssueRows(listed.value);
    if (!rows) {
      sawMalformedList = true;
      continue;
    }
    sawValidList = true;
    const candidate = rows.find((row) => row.number === issue);
    if (!candidate) continue;
    if (candidate.state !== 'open') {
      sawClosedIssueState = candidate.state || 'closed';
      continue;
    }
    const blocked = blockedLabels(candidate.labels, PROMOTE_BLOCKED_LABELS);
    if (blocked.length) {
      const reason = `promote #${candidate.number} skipped: blocked label ${blocked.join(', ')}`;
      await noteSkip(home, reason, input);
      return { promoted: 0, skippedReason: reason, issue };
    }
    const found = await safeFindPull(opened.forge, candidate.number);
    if (!found.ok) {
      const reason = `promote #${candidate.number} skipped: findPull failed (${oneLine(errorText(found.error), 240)})`;
      await noteSkip(home, reason, input);
      return { promoted: 0, skippedReason: reason, issue };
    }
    if (found.pull && !readOwn(found.pull, 'merged')) {
      const prNumber = readOwn(found.pull, 'number');
      const prLabel = typeof prNumber === 'number' || typeof prNumber === 'string' ? `#${prNumber}` : '#undefined';
      const reason = `promote #${candidate.number} skipped: open PR ${prLabel} already exists`;
      await noteSkip(home, reason, input);
      return { promoted: 0, skippedReason: reason, issue };
    }
    const deps = parseDependencyIssues(candidate.body, candidate.number);
    if (deps.length) {
      const openNumbers = new Set(rows.filter((row) => row.state === 'open').map((row) => row.number));
      const openDeps = deps.filter((dep) => openNumbers.has(dep));
      if (openDeps.length) {
        const reason = `promote #${candidate.number} skipped: open dependency ${openDeps.map((n) => `#${n}`).join(', ')}`;
        await noteSkip(home, reason, input);
        return { promoted: 0, skippedReason: reason, issue };
      }
    }
    const unpassedPrereqs = parseUnpassedOperatorOrExamPrerequisites(candidate.body);
    if (unpassedPrereqs.length) {
      const comments = await callMethod(opened.forge, 'listComments', [candidate.number]);
      const payload = comments.ok && Array.isArray(comments.value) ? comments.value : [];
      if (!commentsRecordOperatorExamPass(payload)) {
        const reason = `promote #${candidate.number} skipped: unpassed operator-run/exam prerequisite (${oneLine(unpassedPrereqs[0], 120)})`;
        await noteSkip(home, reason, input);
        return { promoted: 0, skippedReason: reason, issue };
      }
    }
    const labeled = await callMethod(opened.forge, 'addLabels', [candidate.number, ['ss:go']]);
    if (!labeled.ok) {
      const reason = `promote #${candidate.number} skipped: addLabels failed (${oneLine(errorText(labeled.error), 240)})`;
      await noteSkip(home, reason, input);
      return { promoted: 0, skippedReason: reason, issue };
    }
    return { promoted: 1, issue };
  }
  if (!openedAny) {
    const reason = await recordForgeOpenSkip(home, `promote #${issue}`, lastForgeError, input);
    return { promoted: 0, skippedReason: reason, issue };
  }
  if (!sawValidList && lastListError) {
    const reason = `promote #${issue} skipped: listIssues failed (${oneLine(errorText(lastListError), 240)})`;
    await noteSkip(home, reason, input);
    return { promoted: 0, skippedReason: reason, issue };
  }
  if (!sawValidList && sawMalformedList) {
    const reason = `promote #${issue} skipped: malformed listIssues payload`;
    await noteSkip(home, reason, input);
    return { promoted: 0, skippedReason: reason, issue };
  }
  const reason = sawClosedIssueState
    ? `promote #${issue} skipped: issue is ${sawClosedIssueState}`
    : `promote #${issue} skipped: issue not found`;
  await noteSkip(home, reason, input);
  return { promoted: 0, skippedReason: reason, issue };
}

async function laneHoldsIssue(home: string, project: ProjectRecord, issue: number): Promise<boolean> {
  const checkout = readOwn(project, 'checkout');
  const slug = readOwn(project, 'slug');
  if (typeof checkout !== 'string' || typeof slug !== 'string' || checkout.includes('\0') || slug.includes('\0')) {
    return false;
  }
  let config: ProjectConfig | undefined;
  try {
    config = await loadProjectConfig(checkout);
  } catch {
    config = undefined;
  }
  let lanes: unknown = [];
  try {
    const state = await loadState(home, slug, config);
    lanes = isRecord(state) ? readOwn(state, 'lanes') : [];
  } catch (err) {
    if (err instanceof TypeError || err instanceof RangeError || !(err instanceof Error)) return false;
    throw err;
  }
  if (!Array.isArray(lanes)) return false;
  return lanes.some((lane) => isRecord(lane) && readOwn(lane, 'issue') === issue);
}

async function resolveCloseNotices(
  home: string,
  project: ProjectRecord,
  issue: number,
  reply: string,
  input: ActionInput,
): Promise<void> {
  const slug = readOwn(project, 'slug');
  if (typeof slug !== 'string' || slug.includes('\0')) return;
  try {
    const inbox = openSupervisorInbox(home, { now: input.now, supervisor: input.supervisor });
    resolveClosedIssueNotices({
      inbox,
      issue,
      slug,
      by: 'supervisor',
      reply: reply || 'Issue closed',
      now: input.now(),
    });
  } catch (err) {
    if (err instanceof TypeError || err instanceof RangeError || !(err instanceof Error)) return;
    throw err;
  }
}

async function applyClose(
  home: string,
  action: object,
  input: ActionInput,
): Promise<{ skippedReason?: string; issue?: number }> {
  const issue = positiveIssue(readOwn(action, 'issue'));
  if (issue === undefined) {
    const reason = 'close skipped: issue must be a positive safe integer';
    await noteSkip(home, reason, input);
    return { skippedReason: reason };
  }
  const reasonText = cleanReason(readOwn(action, 'reason'));
  if (input.openForgeInvalid) {
    const reason = `close #${issue} skipped: openForge must be a function`;
    await noteSkip(home, reason, input);
    return { skippedReason: reason, issue };
  }
  const resolved = await resolveActionProjects(home, action as { type: SupervisorAction['type'] }, {
    supervisor: input.supervisor,
    onNote: input.onNote,
  });
  if (!resolved.projects.length) return { skippedReason: resolved.skippedReason, issue };
  const opener = forgeOpener(home, input);
  let openedAny = false;
  let lastForgeError: unknown;
  let sawValidList = false;
  let sawMalformedList = false;
  let lastListError: unknown;
  for (const project of resolved.projects) {
    const opened = await openProjectForge(opener, project);
    if (!opened.forge) {
      lastForgeError = opened.error;
      continue;
    }
    openedAny = true;
    const listed = await callMethod(opened.forge, 'listIssues', []);
    if (!listed.ok) {
      lastListError = listed.error;
      continue;
    }
    const rows = readIssueRows(listed.value);
    if (!rows) {
      sawMalformedList = true;
      continue;
    }
    sawValidList = true;
    const found = rows.find((row) => row.number === issue);
    if (!found) continue;
    if (found.state !== 'open') {
      await resolveCloseNotices(home, project, found.number, reasonText, input);
      return { issue };
    }
    if (await laneHoldsIssue(home, project, issue)) {
      const reason = `close #${found.number} refused: active lane holds issue`;
      await noteSkip(home, reason, input);
      return { skippedReason: reason, issue };
    }
    if (reasonText) {
      const commented = await callMethod(opened.forge, 'comment', [found.number, reasonText]);
      if (!commented.ok) {
        const reason = `close #${found.number} skipped: comment failed (${oneLine(errorText(commented.error), 240)})`;
        await noteSkip(home, reason, input);
        return { skippedReason: reason, issue };
      }
    }
    const closed = await callMethod(opened.forge, 'closeIssue', [found.number]);
    if (!closed.ok) {
      const reason = `close #${found.number} skipped: closeIssue failed (${oneLine(errorText(closed.error), 240)})`;
      await noteSkip(home, reason, input);
      return { skippedReason: reason, issue };
    }
    await resolveCloseNotices(home, project, found.number, reasonText, input);
    return { issue };
  }
  if (!openedAny) {
    const reason = await recordForgeOpenSkip(home, `close #${issue}`, lastForgeError, input);
    return { skippedReason: reason, issue };
  }
  if (!sawValidList && lastListError) {
    const reason = `close #${issue} skipped: listIssues failed (${oneLine(errorText(lastListError), 240)})`;
    await noteSkip(home, reason, input);
    return { skippedReason: reason, issue };
  }
  if (!sawValidList && sawMalformedList) {
    const reason = `close #${issue} skipped: malformed listIssues payload`;
    await noteSkip(home, reason, input);
    return { skippedReason: reason, issue };
  }
  const reason = `close #${issue} skipped: issue not found`;
  await noteSkip(home, reason, input);
  return { skippedReason: reason, issue };
}
