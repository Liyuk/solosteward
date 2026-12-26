import { appendFile, mkdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';

import { shouldRetrySession, type SessionTurnOutcome } from '../harness.ts';
import { oneLine } from '../redact.ts';
import { assertSafeSupervisorName, supervisorDir } from '../registry.ts';
import { DIRECTIVES, parseSupervisorDirectives } from '../supervisor-directives.ts';
import { openSupervisorInbox, type SupervisorNotice } from '../supervisor-inbox.ts';
import { createSupervisorSessionRunner, type SupervisorTurnResult } from '../supervisor-session.ts';
import { executeSupervisorActions } from './actions.ts';
import { loadSupervisorBinding } from './binding.ts';
import { emitToOutbox, noticeOutboxEntries } from './decisions.ts';
import {
  appendTranscript,
  clearSupervisorMemoryFeedback,
  compactSupervisorMemory,
  formatTranscript,
  readSupervisorMemory,
  readSupervisorMemoryFeedback,
  readTranscript,
} from './memory.ts';
import { collectSupervisorSnapshot, formatActiveLaneNextCheck, formatQueueStatus } from './snapshot.ts';
import {
  MAX_NEW_GO_PER_WAKE,
  MEMORY_MAX_CHARS,
  MEMORY_WARN_CHARS,
  type ActiveLaneInfo,
  type ChatResult,
  type ControlDeps,
  type ControlWakeResult,
  type MemoryCompactionContext,
  type SupervisorBinding,
  type SupervisorFallbackCandidate,
  type SupervisorSnapshot,
} from './types.ts';

const ROLE_URL = new URL('../prompts/supervisor-session.md', import.meta.url);
const HOME_ERROR = 'home must be a non-blank string without NUL bytes';
const SUPERVISOR_ERROR = 'supervisor must be a string without NUL bytes';
const ZERO_TOKENS = { input: 0, output: 0, thinking: 0, cacheRead: 0, total: 0 };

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
    if (!Object.hasOwn(record, key)) return undefined;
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
    if (typeof value === 'number') return Number.isFinite(value) ? String(value) : String(value);
    if (typeof value === 'boolean' || typeof value === 'bigint') return String(value);
    return Object.prototype.toString.call(value);
  } catch {
    return 'unknown';
  }
}

function formatScalar(value: unknown): string {
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean' || typeof value === 'bigint') {
    try {
      return String(value);
    } catch {
      return describe(value);
    }
  }
  if (value === null) return 'null';
  if (value === undefined) return 'undefined';
  return describe(value);
}

function errorText(err: unknown): string {
  try {
    if (err instanceof Error) {
      const message = err.message;
      if (typeof message === 'string' && message) return message;
      return describe(err);
    }
  } catch {
    return 'unknown';
  }
  return describe(err);
}

function assertPlain(value: unknown, label: string): asserts value is Record<string, unknown> {
  if (!isPlainObject(value)) throw new Error(`${label} must be a plain object`);
}

function assertHome(home: unknown): asserts home is string {
  if (typeof home !== 'string' || home.trim() === '' || home.includes('\0')) {
    throw new Error(HOME_ERROR);
  }
}

function resolveSupervisor(primary: unknown, fallback: unknown): string | undefined {
  const raw = primary === undefined || primary === null ? fallback : primary;
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== 'string' || raw.includes('\0')) throw new Error(SUPERVISOR_ERROR);
  return assertSafeSupervisorName(raw);
}

function safeNowMs(now: () => number): number {
  try {
    const raw = now();
    if (typeof raw === 'number' && Number.isFinite(raw)) {
      const date = new Date(raw);
      if (Number.isFinite(date.getTime())) return date.getTime();
    }
  } catch {
    // hostile or non-finite clock
  }
  return Date.now();
}

function safeNowFn(now: unknown): () => number {
  if (typeof now !== 'function') return () => Date.now();
  return () => safeNowMs(now as () => number);
}

function safeIsoNow(now: () => number): string {
  try {
    return new Date(safeNowMs(now)).toISOString();
  } catch {
    return new Date().toISOString();
  }
}

function safeOnNote(onNote: unknown): ((line: string) => void | Promise<void>) | undefined {
  if (typeof onNote !== 'function') return undefined;
  return (line: string) => {
    try {
      return Promise.resolve(onNote(line)).catch(() => undefined);
    } catch {
      return undefined;
    }
  };
}

function isPositiveSafeInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

function rethrowUnlessHostile(err: unknown): never {
  if (err instanceof TypeError || err instanceof RangeError) throw new Error(errorText(err));
  throw err;
}

function serializeEventBody(body: unknown): string {
  if (body === undefined) return '';
  try {
    const json = JSON.stringify(body);
    return json === undefined ? '' : oneLine(json, 400);
  } catch {
    try {
      return oneLine(String(body), 400);
    } catch {
      return oneLine(describe(body), 400);
    }
  }
}

function forEachItem(value: unknown, fn: (item: unknown) => void): void {
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i += 1) {
      try {
        fn(value[i]);
      } catch {
        // hostile element
      }
    }
    return;
  }
  if (value == null || typeof value === 'string' || (typeof value !== 'object' && typeof value !== 'function')) return;
  let iterator: Iterator<unknown> | undefined;
  try {
    const method = (value as { [Symbol.iterator]?: unknown })[Symbol.iterator];
    if (typeof method !== 'function') return;
    iterator = method.call(value) as Iterator<unknown>;
  } catch {
    return;
  }
  if (!iterator || typeof iterator.next !== 'function') return;
  for (;;) {
    let step: IteratorResult<unknown>;
    try {
      step = iterator.next();
    } catch {
      break;
    }
    if (!step || step.done) break;
    try {
      fn(step.value);
    } catch {
      // hostile element
    }
  }
}

function addFinite(set: Set<number>, item: unknown): void {
  if (typeof item === 'number' && Number.isFinite(item)) set.add(item);
}

function numberSet(value: unknown): Set<number> {
  const out = new Set<number>();
  forEachItem(value, (item) => addFinite(out, item));
  return out;
}

function closedTitles(value: unknown): Record<number, string> {
  const out: Record<number, string> = {};
  if (value instanceof Map) {
    try {
      for (const [key, title] of value) {
        if (typeof key === 'number' && Number.isFinite(key) && typeof title === 'string') out[key] = title;
      }
    } catch {
      return out;
    }
    return out;
  }
  if (!isRecord(value)) return out;
  let keys: string[] = [];
  try {
    keys = Object.keys(value);
  } catch {
    return out;
  }
  for (const key of keys) {
    if (!/^(?:0|[1-9]\d*)$/.test(key)) continue;
    const num = Number(key);
    if (!Number.isSafeInteger(num)) continue;
    const raw = readOwn(value, key);
    if (typeof raw === 'string') out[num] = raw;
  }
  return out;
}

function emptyContext(): MemoryCompactionContext {
  return {
    openIssues: new Set(),
    closedIssues: new Set(),
    closedIssueTitles: {},
    activeIssues: new Set(),
    activePrs: new Set(),
    openBlockerIssues: new Set(),
    allProjectsListed: false,
  };
}

function emptySnapshot(): SupervisorSnapshot {
  return {
    fingerprint: '',
    allLanesIdle: true,
    idleLanes: 0,
    goCount: 0,
    queuedRtGoCount: 0,
    queueEmpty: true,
    hasCiWaitLanes: false,
    activeLanes: [],
    candidates: [],
    stalledLanes: [],
    autoCreate: true,
    createDisabledProjects: [],
  };
}

export async function loadSupervisorRolePrompt(): Promise<string> {
  const template = await readFile(ROLE_URL, 'utf8');
  const directives = Object.values(DIRECTIVES)
    .map((entry) => `- \`${entry.shape}\` — ${entry.summary}.`)
    .join('\n');
  return template
    .replaceAll('{{DIRECTIVES}}', directives)
    .replaceAll('{{MAX_NEW_GO}}', String(MAX_NEW_GO_PER_WAKE));
}

export function compactionContextFromSnapshot(snapshot: unknown): MemoryCompactionContext {
  if (!isRecord(snapshot)) return emptyContext();
  const activeIssues = new Set<number>();
  forEachItem(readOwn(snapshot, 'activeLanes'), (lane) => {
    if (!isRecord(lane)) return;
    addFinite(activeIssues, readOwn(lane, 'issue'));
  });
  const openBlockerIssues = new Set<number>();
  forEachItem(readOwn(snapshot, 'openBlockers'), (blocker) => {
    if (!isRecord(blocker)) return;
    addFinite(openBlockerIssues, readOwn(blocker, 'issue'));
  });
  return {
    openIssues: numberSet(readOwn(snapshot, 'openIssues')),
    closedIssues: numberSet(readOwn(snapshot, 'closedIssues')),
    closedIssueTitles: closedTitles(readOwn(snapshot, 'closedIssueTitles')),
    activeIssues,
    activePrs: numberSet(readOwn(snapshot, 'activePrs')),
    openBlockerIssues,
    allProjectsListed: readOwn(snapshot, 'allProjectsListed') === true,
  };
}

function formatEvents(events: unknown): string {
  if (!Array.isArray(events) || events.length === 0) return '(none)';
  const lines: string[] = [];
  for (const event of events) {
    if (!isRecord(event)) continue;
    try {
      lines.push(`${event.id} ${event.kind} ${serializeEventBody(readOwn(event, 'body'))}`.trimEnd());
    } catch {
      lines.push(`${formatScalar(readOwn(event, 'id'))} ${formatScalar(readOwn(event, 'kind'))}`.trimEnd());
    }
  }
  return lines.length ? lines.join('\n') : '(none)';
}

function formatNotice(entry: object): string {
  try {
    const raw = entry as {
      id?: unknown;
      kind?: unknown;
      issue?: unknown;
      reason?: unknown;
      title?: unknown;
      channel?: { trim: () => string };
      sender?: { trim: () => string };
      ask?: { question: string; defaultOption: unknown };
    };
    const ask = raw.ask ? ` question=${oneLine(raw.ask.question, 200)} default=${raw.ask.defaultOption}` : '';
    const channel = raw.channel?.trim();
    const sender = raw.sender?.trim();
    const source = channel || sender
      ? ` [${[channel, sender].filter(Boolean).join(':')}]`
      : '';
    const nextCheck = raw.kind === 'ask'
      ? (raw.ask ? `await owner reply (default: ${raw.ask.defaultOption}) or escalate` : 'await owner reply or escalate')
      : raw.kind === 'block'
        ? 'self-unblock if recoverable from logs/CI, else escalate to owner'
        : '';
    const nextSuffix = nextCheck ? ` | next: ${nextCheck}` : '';
    const detail = raw.reason ?? raw.title ?? '';
    return `${raw.id} ${raw.kind}${source} #${raw.issue} ${oneLine(typeof detail === 'string' ? detail : '')}${ask}${nextSuffix}`;
  } catch {
    const id = formatScalar(readOwn(entry, 'id'));
    const kind = formatScalar(readOwn(entry, 'kind'));
    return `${id} ${kind}`.trimEnd();
  }
}

function formatMessage(entry: object): string {
  try {
    const raw = entry as {
      id?: unknown;
      issue?: unknown;
      reason?: unknown;
      title?: unknown;
      channel?: { trim: () => string };
      sender?: { trim: () => string };
    };
    const channel = raw.channel?.trim() || 'default';
    const sender = raw.sender?.trim();
    const source = `[${[channel, sender].filter(Boolean).join(':')}]`;
    const issueRef = isPositiveSafeInt(raw.issue) ? ` (#${raw.issue})` : '';
    const detail = raw.reason ?? raw.title ?? '';
    const body = typeof detail === 'string' ? detail.trim() : '';
    return `${raw.id} ${source}${issueRef} ${body}`.trim();
  } catch {
    return formatScalar(readOwn(entry, 'id'));
  }
}

function formatLaneLine(lane: unknown): string | null {
  if (!isRecord(lane)) return null;
  try {
    const parts = [`${lane.repo} ${lane.laneId}: #${lane.issue}`];
    if (lane.title) parts.push(oneLine(lane.title as string, 80));
    const meta: string[] = [];
    if (lane.stage) meta.push(`stage=${lane.stage}`);
    if (isPositiveSafeInt(lane.pr)) meta.push(`pr=#${lane.pr}`);
    if (lane.ciPhase) meta.push(`ci=${lane.ciPhase}`);
    if (lane.stalled) meta.push('stalled=true');
    const metaSuffix = meta.length ? ` | ${meta.join(' ')}` : '';
    return `${parts.join(' ')}${metaSuffix} | next: ${formatActiveLaneNextCheck(lane as ActiveLaneInfo)}`;
  } catch {
    return `${formatScalar(readOwn(lane, 'repo'))} ${formatScalar(readOwn(lane, 'laneId'))}: #${formatScalar(readOwn(lane, 'issue'))}`;
  }
}

function transcriptText(value: unknown): string {
  if (!Array.isArray(value) || value.length === 0) return '(none)';
  const lines: string[] = [];
  for (const item of value) {
    if (typeof item === 'string') lines.push(item);
  }
  return lines.length ? lines.join('\n') : '(none)';
}

export function buildSupervisorPrompt(input: unknown): string {
  const record = isRecord(input) ? input : {};
  const role = readOwn(record, 'role');
  const status = readOwn(record, 'status');
  const queueStatus = readOwn(record, 'queueStatus');
  const memory = readOwn(record, 'memory');
  const memoryFeedback = readOwn(record, 'memoryFeedback');
  const ownerMessage = readOwn(record, 'ownerMessage');
  const mode = readOwn(record, 'mode');
  const events = formatEvents(readOwn(record, 'events'));
  const pendingRaw = readOwn(record, 'pending');
  const pendingList = Array.isArray(pendingRaw) ? pendingRaw : [];
  const noticeLines: string[] = [];
  const messageLines: string[] = [];
  for (const entry of pendingList) {
    if (!isRecord(entry)) continue;
    if (readOwn(entry, 'kind') === 'message') messageLines.push(formatMessage(entry));
    else noticeLines.push(formatNotice(entry));
  }
  const pending = noticeLines.length ? noticeLines.join('\n') : '(none)';
  const transcript = transcriptText(readOwn(record, 'transcript'));
  const owner = typeof ownerMessage === 'string' && ownerMessage.trim() ? ownerMessage.trim() : '(none)';
  const sections = [
    typeof role === 'string' ? role.trim() : '',
    '',
    `Mode: ${typeof mode === 'string' ? mode : formatScalar(mode)}`,
    '',
    'Lane status:',
    typeof status === 'string' ? (status.trim() || '(no projects)') : '(no projects)',
  ];
  const lanes = readOwn(record, 'activeLanes');
  if (Array.isArray(lanes) && lanes.length) {
    const activeLines = lanes.map(formatLaneLine).filter((line): line is string => Boolean(line));
    if (activeLines.length) sections.push('', 'Active lanes:', ...activeLines);
  }
  if (typeof queueStatus === 'string' && queueStatus.trim()) {
    sections.push('', 'Queue status:', queueStatus.trim());
  }
  sections.push(
    '',
    'Events this wake:',
    events,
    '',
    'Pending blocks and asks:',
    pending,
  );
  if (messageLines.length) {
    sections.push('', 'Inbound IM messages:', messageLines.join('\n'));
  }
  const memoryText = typeof memory === 'string' ? memory.trim() : '';
  const memoryChars = memoryText.length;
  const memoryLines = [memoryText || '(none)'];
  if (memoryChars >= MEMORY_WARN_CHARS) {
    memoryLines.push('Memory is near the cap; merge duplicates or drop stale notes with replace_memory.');
  }
  sections.push('', `Persistent memory (${memoryChars}/${MEMORY_MAX_CHARS} chars):`, ...memoryLines);
  if (readOwn(record, 'memoryReview')) {
    sections.push(
      '',
      'Memory review:',
      'New session started. Review Persistent memory: drop finished or stale notes and merge duplicates with replace_memory.',
    );
  }
  if (typeof memoryFeedback === 'string' && memoryFeedback.trim()) {
    sections.push('', 'Memory feedback:', memoryFeedback.trim());
  }
  sections.push(
    '',
    'Recent session transcript:',
    transcript,
    '',
    'Owner message:',
    owner,
  );
  return sections.join('\n');
}

function readDeps(input: object): Record<string, unknown> {
  const deps = readOwn(input, 'deps');
  if (deps === undefined || deps === null) return {};
  if (!isPlainObject(deps)) throw new Error('deps must be a plain object');
  return deps;
}

function controlDepsFrom(input: object): {
  home: string;
  supervisor?: string;
  deps: ControlDeps;
  now: () => number;
  onNote?: (line: string) => void | Promise<void>;
} {
  assertPlain(input, 'input');
  const rawDeps = readDeps(input);
  assertHome(readOwn(input, 'home'));
  const home = readOwn(input, 'home') as string;
  const supervisor = resolveSupervisor(readOwn(input, 'supervisor'), readOwn(rawDeps, 'supervisor'));
  const now = safeNowFn(readOwn(rawDeps, 'now'));
  const onNote = safeOnNote(readOwn(rawDeps, 'onNote'));
  const deps: ControlDeps = { now };
  if (supervisor !== undefined) deps.supervisor = supervisor;
  const spawn = readOwn(rawDeps, 'spawn');
  if (typeof spawn === 'function') deps.spawn = spawn as ControlDeps['spawn'];
  const env = readOwn(rawDeps, 'env');
  if (isRecord(env)) deps.env = env as NodeJS.ProcessEnv;
  const stallMs = readOwn(rawDeps, 'stallMs');
  if (typeof stallMs === 'number') deps.stallMs = stallMs;
  if (Object.hasOwn(rawDeps, 'binding')) deps.binding = readOwn(rawDeps, 'binding') as SupervisorBinding;
  const openForge = readOwn(rawDeps, 'openForge');
  if (typeof openForge === 'function') deps.openForge = openForge as ControlDeps['openForge'];
  const advance = readOwn(rawDeps, 'advance');
  if (typeof advance === 'function') deps.advance = advance as ControlDeps['advance'];
  if (onNote) deps.onNote = onNote;
  if (Object.hasOwn(rawDeps, 'outbox')) deps.outbox = readOwn(rawDeps, 'outbox') as ControlDeps['outbox'];
  const threshold = readOwn(rawDeps, 'contextThresholdTokens');
  if (typeof threshold === 'number') deps.contextThresholdTokens = threshold;
  return { home, supervisor, deps, now, onNote };
}

function stringField(record: object, key: string): string {
  const value = readOwn(record, key);
  return typeof value === 'string' ? value : '';
}

function channelOf(entry: object): string {
  const channel = readOwn(entry, 'channel');
  if (typeof channel !== 'string') return 'default';
  return channel.trim() || 'default';
}

export async function runSupervisorChat(input: unknown): Promise<ChatResult> {
  try {
    return await runSupervisorChatInner(input);
  } catch (err) {
    rethrowUnlessHostile(err);
  }
}

async function runSupervisorChatInner(input: unknown): Promise<ChatResult> {
  const prepared = controlDepsFrom(isRecord(input) ? input : input as object);
  const { home, supervisor, deps, now } = prepared;
  const binding = await loadSupervisorBinding(home, deps);
  const runner = createSupervisorSessionRunner({
    home,
    supervisor,
    adapter: binding.adapter,
    worktree: binding.worktree,
    model: binding.model,
    effort: binding.effort,
    timeoutSec: binding.timeoutSec,
    contextThresholdTokens: deps.contextThresholdTokens ?? binding.contextThresholdTokens,
    env: deps.env,
    onNote: deps.onNote,
    now,
    write: true,
  });
  const opened = await runner.startOrResume();
  const inbox = openSupervisorInbox(home, { now, supervisor });
  const message = stringField(input as object, 'message').trim();
  if (!message) {
    const session = await runner.getSession();
    const pending = inbox.pending();
    return {
      sessionId: opened.session.sessionId,
      resumed: opened.resumed,
      turnCount: session?.turnCount ?? opened.session.turnCount,
      text: '',
      actions: [],
      pending: Array.isArray(pending) ? pending : [],
      wake: {},
    };
  }
  await appendTranscript(home, 'owner', message, supervisor);
  const role = await loadSupervisorRolePrompt();
  const prior = await readTranscript(home, supervisor);
  const memory = await readSupervisorMemory(home, supervisor);
  const memoryFeedback = await readSupervisorMemoryFeedback(home, supervisor);
  const memoryReview = Boolean(memory.trim()) && (await runner.willStartFreshSession());
  const prompt = buildSupervisorPrompt({
    role,
    status: stringField(input as object, 'status'),
    memory,
    memoryFeedback,
    memoryReview,
    events: [],
    pending: inbox.pending(),
    transcript: formatTranscript(prior),
    ownerMessage: message,
    mode: 'owner',
  });
  const turn = await sendTurnWithFallback({
    home,
    supervisor,
    binding,
    runner,
    prompt,
    deps,
    now,
  });
  return finishTurn(home, turn, deps, 'owner');
}

export async function deliverSupervisorWake(input: unknown): Promise<ControlWakeResult> {
  try {
    return await deliverSupervisorWakeInner(input);
  } catch (err) {
    rethrowUnlessHostile(err);
  }
}

async function deliverSupervisorWakeInner(input: unknown): Promise<ControlWakeResult> {
  const prepared = controlDepsFrom(isRecord(input) ? input : input as object);
  const { home, supervisor, deps, now, onNote } = prepared;
  const binding = await loadSupervisorBinding(home, deps);
  const runner = createSupervisorSessionRunner({
    home,
    supervisor,
    adapter: binding.adapter,
    worktree: binding.worktree,
    model: binding.model,
    effort: binding.effort,
    timeoutSec: binding.timeoutSec,
    contextThresholdTokens: deps.contextThresholdTokens ?? binding.contextThresholdTokens,
    env: deps.env,
    onNote,
    now,
    write: true,
  });
  await runner.startOrResume();
  const inbox = openSupervisorInbox(home, { now, supervisor });
  const role = await loadSupervisorRolePrompt();
  let snapshot: SupervisorSnapshot;
  try {
    snapshot = await collectSupervisorSnapshot(home, deps);
  } catch (err) {
    if (err instanceof TypeError || err instanceof RangeError) snapshot = emptySnapshot();
    else throw err;
  }
  await compactSupervisorMemory(home, compactionContextFromSnapshot(snapshot), now, supervisor);
  const queueRaw = isRecord(input) ? readOwn(input, 'queueStatus') : undefined;
  const queueStatus = queueRaw == null
    ? formatQueueStatus(snapshot)
    : (typeof queueRaw === 'string' ? queueRaw : undefined);
  const memory = await readSupervisorMemory(home, supervisor);
  const memoryFeedback = await readSupervisorMemoryFeedback(home, supervisor);
  const memoryReview = Boolean(memory.trim()) && (await runner.willStartFreshSession());
  const pendingRaw = inbox.pending();
  const pending = Array.isArray(pendingRaw) ? pendingRaw : [];
  const inboundMessages = pending.filter((entry) => isRecord(entry) && readOwn(entry, 'kind') === 'message');
  await emitToOutbox(deps.outbox, noticeOutboxEntries(pending), onNote);
  const prompt = buildSupervisorPrompt({
    role,
    status: isRecord(input) ? stringField(input, 'status') : '',
    queueStatus,
    activeLanes: snapshot.activeLanes,
    memory,
    memoryFeedback,
    memoryReview,
    events: isRecord(input) ? readOwn(input, 'events') : [],
    pending,
    transcript: formatTranscript(await readTranscript(home, supervisor)),
    mode: 'wake',
  });
  const turn = await sendTurnWithFallback({
    home,
    supervisor,
    binding,
    runner,
    prompt,
    deps,
    now,
  });
  const finished = await finishTurn(home, turn, deps, 'wake');
  if (inboundMessages.length) {
    const resolvedAt = safeIsoNow(now);
    const ackInbox = openSupervisorInbox(home, { now, supervisor });
    for (const msg of inboundMessages) {
      const id = readOwn(msg, 'id');
      if (typeof id !== 'string' || !id) continue;
      try {
        ackInbox.reply(id, {
          reply: finished.text,
          by: 'supervisor',
          resolvedAt,
        });
        ackInbox.markApplied(id, resolvedAt);
      } catch (err) {
        if (err instanceof TypeError || err instanceof RangeError) continue;
        throw err;
      }
    }
    if (finished.text.trim()) {
      const channels = [...new Set(inboundMessages.map((msg) => channelOf(msg)))];
      await emitToOutbox(
        deps.outbox,
        channels.map((channel) => ({
          id: `reply:${finished.sessionId}:${finished.turnCount}:${channel}`,
          channel,
          kind: 'reply',
          payload: {
            sessionId: finished.sessionId,
            turnCount: finished.turnCount,
            text: finished.text,
            messageIds: inboundMessages
              .filter((msg) => channelOf(msg) === channel)
              .map((msg) => readOwn(msg, 'id'))
              .filter((id): id is string => typeof id === 'string'),
          },
        })),
        onNote,
      );
    }
  }
  if (!finished.actions.length) {
    try {
      await Promise.resolve(onNote?.('supervisor session returned no directive; holding')).catch(() => undefined);
    } catch {
      // throwing notes must not fail the wake
    }
  }
  return finished.wake;
}

function labelOf(value: unknown): string {
  return typeof value === 'string' ? value : formatScalar(value);
}

function bindingField(binding: unknown, key: string): string {
  if (!isRecord(binding)) return 'unknown';
  if (key === 'name') {
    const adapter = readOwn(binding, 'adapter');
    if (!isRecord(adapter)) return 'unknown';
    const name = readOwn(adapter, 'name');
    return typeof name === 'string' ? name : 'unknown';
  }
  const value = readOwn(binding, key);
  return typeof value === 'string' ? value : 'unknown';
}

function usableCandidate(value: unknown): SupervisorFallbackCandidate | null {
  if (!isRecord(value)) return null;
  const adapter = readOwn(value, 'adapter');
  if (!isRecord(adapter) || typeof readOwn(adapter, 'runSession') !== 'function') return null;
  const harness = readOwn(value, 'harness');
  const model = readOwn(value, 'model');
  if (typeof harness !== 'string' || harness.trim() === '' || harness.includes('\0')) return null;
  if (typeof model !== 'string' || model.trim() === '' || model.includes('\0')) return null;
  const effort = readOwn(value, 'effort');
  const candidate: SupervisorFallbackCandidate = {
    adapter: adapter as SupervisorFallbackCandidate['adapter'],
    harness,
    model,
  };
  if (typeof effort === 'string' && !effort.includes('\0')) candidate.effort = effort;
  return candidate;
}

function outcomeOf(turn: unknown): Record<string, unknown> | null {
  if (!isRecord(turn)) return null;
  const outcome = readOwn(turn, 'outcome');
  return isRecord(outcome) ? outcome : null;
}

function outcomeError(turn: unknown): string | undefined {
  const outcome = outcomeOf(turn);
  if (!outcome) return undefined;
  const error = readOwn(outcome, 'error');
  return typeof error === 'string' ? error : undefined;
}

function retryableTurn(turn: unknown): boolean {
  const outcome = outcomeOf(turn);
  if (!outcome || outcome.ok === true) return false;
  try {
    return shouldRetrySession(outcome as SessionTurnOutcome);
  } catch (err) {
    if (err instanceof TypeError || err instanceof RangeError) return false;
    throw err;
  }
}

function shouldAttemptFallback(turn: unknown, binding: unknown): boolean {
  if (!retryableTurn(turn) || !isRecord(binding)) return false;
  const chain = readOwn(binding, 'fallbackChain');
  if (!Array.isArray(chain) || chain.length === 0) return false;
  return chain.some((item) => usableCandidate(item) !== null);
}

function failedTurn(error: string): SupervisorTurnResult {
  return {
    session: {
      sessionId: '',
      lastTurnAt: null,
      status: 'error',
      createdAt: new Date().toISOString(),
      turnCount: 0,
      lastError: error,
    },
    outcome: {
      ok: false,
      sessionId: null,
      text: '',
      retryable: false,
      timedOut: false,
      tokens: { ...ZERO_TOKENS },
      error,
    },
    resumed: false,
    rotated: false,
  };
}

function isWellFormedTurn(turn: unknown): turn is SupervisorTurnResult {
  const outcome = outcomeOf(turn);
  if (!outcome || !isRecord(turn)) return false;
  const session = readOwn(turn, 'session');
  if (!isRecord(session)) return false;
  if (typeof outcome.ok !== 'boolean') return false;
  if (typeof session.sessionId !== 'string') return false;
  if (typeof session.turnCount !== 'number' || !Number.isFinite(session.turnCount)) return false;
  if (outcome.text != null && typeof outcome.text !== 'string') return false;
  if (outcome.error != null && typeof outcome.error !== 'string') return false;
  return true;
}

function ensureTurn(turn: unknown): SupervisorTurnResult {
  if (isWellFormedTurn(turn)) return turn;
  const outcome = outcomeOf(turn);
  const session = isRecord(turn) ? readOwn(turn, 'session') : undefined;
  const sessionRec = isRecord(session) ? session : {};
  const ok = outcome?.ok === true;
  const text = outcome && typeof outcome.text === 'string' ? outcome.text : '';
  const error = outcome && typeof outcome.error === 'string' ? outcome.error : 'supervisor turn failed';
  const sessionId = typeof sessionRec.sessionId === 'string' ? sessionRec.sessionId : '';
  const turnCount = typeof sessionRec.turnCount === 'number' && Number.isFinite(sessionRec.turnCount)
    ? sessionRec.turnCount
    : 0;
  if (!ok) return failedTurn(error);
  return {
    session: {
      sessionId,
      lastTurnAt: null,
      status: 'idle',
      createdAt: new Date().toISOString(),
      turnCount,
      lastError: null,
    },
    outcome: {
      ok: true,
      sessionId: sessionId || null,
      text,
      retryable: false,
      timedOut: false,
      tokens: { ...ZERO_TOKENS },
    },
    resumed: isRecord(turn) && readOwn(turn, 'resumed') === true,
    rotated: isRecord(turn) && readOwn(turn, 'rotated') === true,
  };
}

async function invokeSendTurn(runner: unknown, prompt: string): Promise<unknown> {
  if (!isRecord(runner)) return failedTurn('supervisor session runner is unavailable');
  const send = readOwn(runner, 'sendTurn');
  if (typeof send !== 'function') return failedTurn('supervisor session runner is unavailable');
  try {
    return await (send as (prompt: string) => Promise<unknown>).call(runner, prompt);
  } catch (err) {
    if (err instanceof TypeError || err instanceof RangeError) return failedTurn(errorText(err));
    throw err;
  }
}

export async function recordSupervisorFallbackSwitch(input: unknown): Promise<void> {
  try {
    const record = isRecord(input) ? input : {};
    const now = safeNowFn(readOwn(record, 'now'));
    const at = safeIsoNow(now);
    const fromHarness = labelOf(readOwn(record, 'fromHarness'));
    const fromModel = labelOf(readOwn(record, 'fromModel'));
    const toHarness = labelOf(readOwn(record, 'toHarness'));
    const toModel = labelOf(readOwn(record, 'toModel'));
    const reasonRaw = readOwn(record, 'reason');
    const reason = typeof reasonRaw === 'string' ? reasonRaw : formatScalar(reasonRaw);
    const note = `supervisor fallback switch: ${fromHarness}/${fromModel} -> ${toHarness}/${toModel} (${oneLine(reason, 120)})`;
    const onNote = safeOnNote(readOwn(record, 'onNote'));
    try {
      await Promise.resolve(onNote?.(note)).catch(() => undefined);
    } catch {
      // notes are best-effort
    }
    const home = readOwn(record, 'home');
    if (typeof home !== 'string' || home.trim() === '' || home.includes('\0')) return;
    const supervisorRaw = readOwn(record, 'supervisor');
    let supervisor: string | undefined;
    if (supervisorRaw !== undefined && supervisorRaw !== null) {
      if (typeof supervisorRaw !== 'string' || supervisorRaw.includes('\0')) return;
      try {
        supervisor = assertSafeSupervisorName(supervisorRaw);
      } catch {
        return;
      }
    }
    const dir = supervisorDir(home, supervisor);
    await mkdir(dir, { recursive: true });
    if (!onNote) {
      await appendFile(join(dir, 'supervisor.log'), `${note}\n`);
    }
    const row = {
      at,
      scope: 'supervisor',
      supervisor: supervisor ?? 'default',
      fromHarness,
      fromModel,
      toHarness,
      toModel,
      reason: oneLine(reason, 200),
    };
    await appendFile(join(dir, 'fallback-switches.jsonl'), `${JSON.stringify(row)}\n`);
  } catch {
    // Best-effort journal logging: never block supervisor failover.
  }
}

export async function sendTurnWithFallback(input: unknown): Promise<SupervisorTurnResult> {
  try {
    return await sendTurnWithFallbackInner(input);
  } catch (err) {
    rethrowUnlessHostile(err);
  }
}

async function sendTurnWithFallbackInner(input: unknown): Promise<SupervisorTurnResult> {
  const record = isRecord(input) ? input : {};
  const prompt = typeof readOwn(record, 'prompt') === 'string' ? readOwn(record, 'prompt') as string : '';
  const binding = readOwn(record, 'binding');
  const deps = isRecord(readOwn(record, 'deps')) ? readOwn(record, 'deps') as ControlDeps : {};
  const now = safeNowFn(readOwn(record, 'now') ?? deps.now);
  const onNote = safeOnNote(readOwn(deps, 'onNote'));
  let turn = await invokeSendTurn(readOwn(record, 'runner'), prompt);
  if (!shouldAttemptFallback(turn, binding)) return ensureTurn(turn);
  const chain = isRecord(binding) && Array.isArray(readOwn(binding, 'fallbackChain'))
    ? readOwn(binding, 'fallbackChain') as unknown[]
    : [];
  let fromHarness = bindingField(binding, 'name');
  let fromModel = bindingField(binding, 'model');
  const home = typeof readOwn(record, 'home') === 'string' ? readOwn(record, 'home') as string : '';
  const supervisor = readOwn(record, 'supervisor');
  const worktree = isRecord(binding) && typeof readOwn(binding, 'worktree') === 'string'
    ? readOwn(binding, 'worktree') as string
    : '';
  for (const raw of chain) {
    const candidate = usableCandidate(raw);
    if (!candidate) continue;
    const reason = outcomeError(turn) ?? 'retryable supervisor failure';
    if (home.trim() === '' || home.includes('\0') || worktree.trim() === '' || worktree.includes('\0')) {
      continue;
    }
    await recordSupervisorFallbackSwitch({
      home,
      supervisor: typeof supervisor === 'string' ? supervisor : undefined,
      fromHarness,
      fromModel,
      toHarness: candidate.harness,
      toModel: candidate.model,
      reason,
      now,
      onNote,
    });
    try {
      const fallbackRunner = createSupervisorSessionRunner({
        home,
        supervisor: typeof supervisor === 'string' ? supervisor : undefined,
        adapter: candidate.adapter,
        worktree,
        model: candidate.model,
        effort: candidate.effort ?? (isRecord(binding) && typeof readOwn(binding, 'effort') === 'string'
          ? readOwn(binding, 'effort') as string
          : undefined),
        timeoutSec: isRecord(binding) && typeof readOwn(binding, 'timeoutSec') === 'number'
          ? readOwn(binding, 'timeoutSec') as number
          : undefined,
        contextThresholdTokens: deps.contextThresholdTokens
          ?? (isRecord(binding) && typeof readOwn(binding, 'contextThresholdTokens') === 'number'
            ? readOwn(binding, 'contextThresholdTokens') as number
            : undefined),
        env: deps.env,
        onNote,
        now,
        write: true,
      });
      turn = await invokeSendTurn(fallbackRunner, prompt);
    } catch (err) {
      if (err instanceof TypeError || err instanceof RangeError) {
        turn = failedTurn(errorText(err));
      } else {
        throw err;
      }
    }
    if (!retryableTurn(turn)) return ensureTurn(turn);
    fromHarness = candidate.harness;
    fromModel = candidate.model;
  }
  return ensureTurn(turn);
}

export async function finishTurn(
  home: unknown,
  turn: unknown,
  deps: unknown,
  mode: unknown,
): Promise<ChatResult> {
  try {
    return await finishTurnInner(home, turn, deps, mode);
  } catch (err) {
    rethrowUnlessHostile(err);
  }
}

async function finishTurnInner(
  home: unknown,
  turn: unknown,
  deps: unknown,
  mode: unknown,
): Promise<ChatResult> {
  assertHome(home);
  const resolved = ensureTurn(turn);
  if (!resolved.outcome.ok) {
    const error = resolved.outcome.error;
    throw new Error(typeof error === 'string' ? error : 'supervisor turn failed');
  }
  const depRecord = isPlainObject(deps) ? deps : {};
  const supervisor = resolveSupervisor(readOwn(depRecord, 'supervisor'), undefined);
  const now = safeNowFn(readOwn(depRecord, 'now'));
  const onNote = safeOnNote(readOwn(depRecord, 'onNote'));
  await clearSupervisorMemoryFeedback(home, supervisor);
  const text = typeof resolved.outcome.text === 'string' ? resolved.outcome.text : '';
  await appendTranscript(home, 'supervisor', text || '(empty)', supervisor);
  const actions = parseSupervisorDirectives(text);
  const env = readOwn(depRecord, 'env');
  const openForge = readOwn(depRecord, 'openForge');
  const advance = readOwn(depRecord, 'advance');
  const wakeRaw = await executeSupervisorActions(actions, {
    home,
    supervisor,
    now,
    advance: typeof advance === 'function' ? advance as ControlDeps['advance'] : undefined,
    openForge: typeof openForge === 'function' ? openForge as ControlDeps['openForge'] : undefined,
    env: isRecord(env) ? env as NodeJS.ProcessEnv : undefined,
    onNote,
    outbox: readOwn(depRecord, 'outbox') as ControlDeps['outbox'],
  });
  const wake = isRecord(wakeRaw) ? wakeRaw as ControlWakeResult : {};
  const sessionId = resolved.session.sessionId;
  const turnCount = resolved.session.turnCount;
  if (mode === 'owner' && text.trim()) {
    await emitToOutbox(readOwn(depRecord, 'outbox') as ControlDeps['outbox'], [{
      id: `chat:${sessionId}:${turnCount}`,
      channel: 'default',
      kind: 'reply',
      payload: {
        sessionId,
        turnCount,
        text,
      },
    }], onNote);
  }
  const pendingRaw = openSupervisorInbox(home, { now, supervisor }).pending();
  return {
    sessionId,
    resumed: resolved.resumed,
    turnCount,
    text,
    actions: Array.isArray(actions) ? actions : [],
    pending: Array.isArray(pendingRaw) ? pendingRaw : [],
    wake,
  };
}

function pushActionLine(lines: string[], action: object, remainingSkips: unknown[]): void {
  const actionType = readOwn(action, 'type');
  const actionIssue = Object.hasOwn(action, 'issue') ? readOwn(action, 'issue') : undefined;
  const skipIdx = remainingSkips.findIndex((skip) => {
    if (!isRecord(skip)) return false;
    try {
      return skip.type === actionType && skip.issue === actionIssue;
    } catch {
      return false;
    }
  });
  if (skipIdx !== -1) {
    const skip = remainingSkips.splice(skipIdx, 1)[0];
    if (!isRecord(skip)) return;
    const issueLabel = isPositiveSafeInt(skip.issue) ? ` #${skip.issue}` : '';
    const reason = readOwn(skip, 'reason');
    lines.push(`skipped ${formatScalar(skip.type)}${issueLabel}: ${oneLine(typeof reason === 'string' ? reason : '')}`);
    return;
  }
  if (actionType === 'unblock' || actionType === 'block') {
    lines.push(`applied ${actionType} #${formatScalar(readOwn(action, 'issue'))} by ${formatScalar(readOwn(action, 'by'))}`);
  } else if (actionType === 'create') lines.push(`applied create ${formatScalar(readOwn(action, 'title'))}`);
  else if (actionType === 'split') {
    const children = readOwn(action, 'children');
    const count = Array.isArray(children) ? children.length : 0;
    lines.push(`applied split #${formatScalar(readOwn(action, 'issue'))} (${count} children)`);
  } else if (actionType === 'promote') lines.push(`applied promote #${formatScalar(readOwn(action, 'issue'))}`);
  else if (actionType === 'close') lines.push(`applied close #${formatScalar(readOwn(action, 'issue'))}`);
  else if (actionType === 'remember') lines.push('applied remember');
  else if (actionType === 'replace_memory') lines.push('applied replace_memory');
  else if (actionType === 'advance') lines.push('applied advance');
  else if (actionType === 'hold') lines.push('applied hold');
  else if (actionType === 'upgrade') lines.push(`applied upgrade ${formatScalar(readOwn(action, 'sha'))}`);
  else if (actionType === 'restart') lines.push('applied restart');
}

export function formatChatResult(result: unknown): string {
  const record = isRecord(result) ? result : {};
  const lines = [
    `session ${formatScalar(readOwn(record, 'sessionId'))}`,
    `resumed ${formatScalar(readOwn(record, 'resumed'))}`,
    `turns ${formatScalar(readOwn(record, 'turnCount'))}`,
  ];
  const pending = readOwn(record, 'pending');
  if (Array.isArray(pending) && pending.length) {
    lines.push('pending');
    for (const entry of pending) {
      if (!isRecord(entry)) continue;
      try {
        const detail = readOwn(entry, 'reason') ?? readOwn(entry, 'title') ?? '';
        lines.push(`  ${entry.kind} #${entry.issue} ${oneLine(typeof detail === 'string' ? detail : '')}`.trimEnd());
      } catch {
        lines.push(`  ${formatScalar(readOwn(entry, 'kind'))} #${formatScalar(readOwn(entry, 'issue'))}`);
      }
    }
  }
  const text = readOwn(record, 'text');
  if (typeof text === 'string' && text) {
    lines.push('---');
    lines.push(text.trimEnd());
  }
  const wake = readOwn(record, 'wake');
  const skippedRaw = isRecord(wake) ? readOwn(wake, 'skippedActions') : undefined;
  const remainingSkips = Array.isArray(skippedRaw) ? [...skippedRaw] : [];
  const actions = readOwn(record, 'actions');
  if (Array.isArray(actions)) {
    for (const action of actions) {
      if (!isRecord(action)) continue;
      try {
        pushActionLine(lines, action, remainingSkips);
      } catch {
        // malformed action must not abort formatting
      }
    }
  }
  return `${lines.join('\n')}\n`;
}
