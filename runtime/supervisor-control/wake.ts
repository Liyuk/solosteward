import { appendFile, mkdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';

import { shouldRetrySession } from '../harness.ts';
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
  type ControlEvent,
  type ControlWakeResult,
  type MemoryCompactionContext,
  type SupervisorBinding,
  type SupervisorSnapshot,
} from './types.ts';

const ROLE_URL = new URL('../prompts/supervisor-session.md', import.meta.url);

function safeNowMs(now: () => number): number {
  const raw = now();
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    const date = new Date(raw);
    if (Number.isFinite(date.getTime())) {
      return date.getTime();
    }
  }
  return Date.now();
}

function safeIsoNow(now: () => number): string {
  return new Date(safeNowMs(now)).toISOString();
}

function isPositiveSafeInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

function serializeEventBody(body: unknown): string {
  if (body === undefined) return '';
  try {
    const json = JSON.stringify(body);
    return json === undefined ? '' : oneLine(json, 400);
  } catch {
    return oneLine(String(body), 400);
  }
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

export function compactionContextFromSnapshot(snapshot: SupervisorSnapshot): MemoryCompactionContext {
  return {
    openIssues: new Set(snapshot.openIssues ?? []),
    closedIssues: new Set(snapshot.closedIssues ?? []),
    closedIssueTitles: snapshot.closedIssueTitles ?? {},
    activeIssues: new Set(snapshot.activeLanes.map((lane) => lane.issue)),
    activePrs: new Set(snapshot.activePrs ?? []),
    openBlockerIssues: new Set((snapshot.openBlockers ?? []).map((blocker) => blocker.issue)),
    allProjectsListed: snapshot.allProjectsListed ?? false,
  };
}

export function buildSupervisorPrompt(input: {
  role: string;
  status: string;
  queueStatus?: string;
  activeLanes?: ActiveLaneInfo[];
  memory?: string;
  memoryFeedback?: string;
  memoryReview?: boolean;
  events: ControlEvent[];
  pending: SupervisorNotice[];
  transcript: string[];
  ownerMessage?: string;
  mode: 'wake' | 'owner';
}): string {
  const events = input.events.length
    ? input.events.map((event) => `${event.id} ${event.kind} ${serializeEventBody(event.body)}`.trimEnd()).join('\n')
    : '(none)';
  const noticeEntries = input.pending.filter((entry) => entry.kind !== 'message');
  const messageEntries = input.pending.filter((entry) => entry.kind === 'message');
  const pending = noticeEntries.length
    ? noticeEntries.map((entry) => {
      const ask = entry.ask ? ` question=${oneLine(entry.ask.question, 200)} default=${entry.ask.defaultOption}` : '';
      const channel = entry.channel?.trim();
      const sender = entry.sender?.trim();
      const source = channel || sender
        ? ` [${[channel, sender].filter(Boolean).join(':')}]`
        : '';
      const nextCheck = entry.kind === 'ask'
        ? (entry.ask ? `await owner reply (default: ${entry.ask.defaultOption}) or escalate` : 'await owner reply or escalate')
        : entry.kind === 'block'
          ? 'self-unblock if recoverable from logs/CI, else escalate to owner'
          : '';
      const nextSuffix = nextCheck ? ` | next: ${nextCheck}` : '';
      return `${entry.id} ${entry.kind}${source} #${entry.issue} ${oneLine(entry.reason ?? entry.title ?? '')}${ask}${nextSuffix}`;
    }).join('\n')
    : '(none)';
  const inboundMessages = messageEntries.map((entry) => {
    const channel = entry.channel?.trim() || 'default';
    const sender = entry.sender?.trim();
    const source = `[${[channel, sender].filter(Boolean).join(':')}]`;
    const issueRef = isPositiveSafeInt(entry.issue) ? ` (#${entry.issue})` : '';
    const body = (entry.reason ?? entry.title ?? '').trim();
    return `${entry.id} ${source}${issueRef} ${body}`.trim();
  });
  const transcript = input.transcript.length ? input.transcript.join('\n') : '(none)';
  const owner = input.ownerMessage?.trim() ? input.ownerMessage.trim() : '(none)';
  const sections = [
    input.role.trim(),
    '',
    `Mode: ${input.mode}`,
    '',
    'Lane status:',
    input.status.trim() || '(no projects)',
  ];
  if (input.activeLanes?.length) {
    const activeLines = input.activeLanes.map((lane) => {
      const parts = [`${lane.repo} ${lane.laneId}: #${lane.issue}`];
      if (lane.title) parts.push(oneLine(lane.title, 80));
      const meta: string[] = [];
      if (lane.stage) meta.push(`stage=${lane.stage}`);
      if (isPositiveSafeInt(lane.pr)) meta.push(`pr=#${lane.pr}`);
      if (lane.ciPhase) meta.push(`ci=${lane.ciPhase}`);
      if (lane.stalled) meta.push('stalled=true');
      const metaSuffix = meta.length ? ` | ${meta.join(' ')}` : '';
      return `${parts.join(' ')}${metaSuffix} | next: ${formatActiveLaneNextCheck(lane)}`;
    });
    sections.push('', 'Active lanes:', ...activeLines);
  }
  if (input.queueStatus?.trim()) {
    sections.push('', 'Queue status:', input.queueStatus.trim());
  }
  sections.push(
    '',
    'Events this wake:',
    events,
    '',
    'Pending blocks and asks:',
    pending,
  );
  if (inboundMessages.length) {
    sections.push('', 'Inbound IM messages:', inboundMessages.join('\n'));
  }
  const memoryText = input.memory?.trim() ?? '';
  const memoryChars = memoryText.length;
  const memoryLines = [memoryText || '(none)'];
  if (memoryChars >= MEMORY_WARN_CHARS) {
    memoryLines.push('Memory is near the cap; merge duplicates or drop stale notes with replace_memory.');
  }
  sections.push('', `Persistent memory (${memoryChars}/${MEMORY_MAX_CHARS} chars):`, ...memoryLines);
  if (input.memoryReview) {
    sections.push(
      '',
      'Memory review:',
      'New session started. Review Persistent memory: drop finished or stale notes and merge duplicates with replace_memory.',
    );
  }
  if (input.memoryFeedback?.trim()) {
    sections.push('', 'Memory feedback:', input.memoryFeedback.trim());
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

export async function runSupervisorChat(input: {
  home: string;
  supervisor?: string;
  message?: string;
  status?: string;
  deps?: ControlDeps;
}): Promise<ChatResult> {
  const deps = input.deps ?? {};
  const rawSupervisor = input.supervisor ?? deps.supervisor;
  const supervisor = rawSupervisor === undefined ? undefined : assertSafeSupervisorName(rawSupervisor);
  const scopedDeps: ControlDeps = supervisor !== undefined ? { ...deps, supervisor } : deps;
  const binding = await loadSupervisorBinding(input.home, scopedDeps);
  const now = deps.now ?? Date.now;
  const runner = createSupervisorSessionRunner({
    home: input.home,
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
  const inbox = openSupervisorInbox(input.home, { now, supervisor });
  const message = input.message?.trim() ?? '';
  if (!message) {
    const session = await runner.getSession();
    return {
      sessionId: opened.session.sessionId,
      resumed: opened.resumed,
      turnCount: session?.turnCount ?? opened.session.turnCount,
      text: '',
      actions: [],
      pending: inbox.pending(),
      wake: {},
    };
  }
  await appendTranscript(input.home, 'owner', message, supervisor);
  const role = await loadSupervisorRolePrompt();
  const prior = await readTranscript(input.home, supervisor);
  const memory = await readSupervisorMemory(input.home, supervisor);
  const memoryFeedback = await readSupervisorMemoryFeedback(input.home, supervisor);
  const memoryReview = Boolean(memory.trim()) && (await runner.willStartFreshSession());
  const prompt = buildSupervisorPrompt({
    role,
    status: input.status ?? '',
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
    home: input.home,
    supervisor,
    binding,
    runner,
    prompt,
    deps: scopedDeps,
    now,
  });
  return finishTurn(input.home, turn, scopedDeps, 'owner');
}

export async function deliverSupervisorWake(input: {
  home: string;
  supervisor?: string;
  events: ControlEvent[];
  status: string;
  queueStatus?: string;
  deps?: ControlDeps;
}): Promise<ControlWakeResult> {
  const deps = input.deps ?? {};
  const rawSupervisor = input.supervisor ?? deps.supervisor;
  const supervisor = rawSupervisor === undefined ? undefined : assertSafeSupervisorName(rawSupervisor);
  const scopedDeps: ControlDeps = supervisor !== undefined ? { ...deps, supervisor } : deps;
  const binding = await loadSupervisorBinding(input.home, scopedDeps);
  const rawNow = deps.now ?? Date.now;
  const now = () => safeNowMs(rawNow);
  const runner = createSupervisorSessionRunner({
    home: input.home,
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
  await runner.startOrResume();
  const inbox = openSupervisorInbox(input.home, { now, supervisor });
  const role = await loadSupervisorRolePrompt();
  const snapshot = await collectSupervisorSnapshot(input.home, scopedDeps);
  await compactSupervisorMemory(input.home, compactionContextFromSnapshot(snapshot), now, supervisor);
  const queueStatus = input.queueStatus ?? formatQueueStatus(snapshot);
  const memory = await readSupervisorMemory(input.home, supervisor);
  const memoryFeedback = await readSupervisorMemoryFeedback(input.home, supervisor);
  const memoryReview = Boolean(memory.trim()) && (await runner.willStartFreshSession());
  const pending = inbox.pending();
  const inboundMessages = pending.filter((entry) => entry.kind === 'message');
  await emitToOutbox(deps.outbox, noticeOutboxEntries(pending), deps.onNote);
  const prompt = buildSupervisorPrompt({
    role,
    status: input.status,
    queueStatus,
    activeLanes: snapshot.activeLanes,
    memory,
    memoryFeedback,
    memoryReview,
    events: input.events,
    pending,
    transcript: formatTranscript(await readTranscript(input.home, supervisor)),
    mode: 'wake',
  });
  const turn = await sendTurnWithFallback({
    home: input.home,
    supervisor,
    binding,
    runner,
    prompt,
    deps: scopedDeps,
    now,
  });
  const finished = await finishTurn(input.home, turn, { ...scopedDeps, now }, 'wake');
  if (inboundMessages.length) {
    const resolvedAt = safeIsoNow(now);
    const ackInbox = openSupervisorInbox(input.home, { now, supervisor });
    for (const msg of inboundMessages) {
      ackInbox.reply(msg.id, {
        reply: finished.text,
        by: 'supervisor',
        resolvedAt,
      });
      ackInbox.markApplied(msg.id, resolvedAt);
    }
    if (finished.text.trim()) {
      const channels = [...new Set(inboundMessages.map((msg) => msg.channel?.trim() || 'default'))];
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
              .filter((msg) => (msg.channel?.trim() || 'default') === channel)
              .map((msg) => msg.id),
          },
        })),
        deps.onNote,
      );
    }
  }
  if (!finished.actions.length) {
    await Promise.resolve()
      .then(() => deps.onNote?.('supervisor session returned no directive; holding'))
      .catch(() => undefined);
  }
  return finished.wake;
}

async function recordSupervisorFallbackSwitch(input: {
  home: string;
  supervisor?: string;
  fromHarness: string;
  fromModel: string;
  toHarness: string;
  toModel: string;
  reason: string;
  now: () => number;
  onNote?: (line: string) => void | Promise<void>;
}): Promise<void> {
  const at = safeIsoNow(input.now);
  const note = `supervisor fallback switch: ${input.fromHarness}/${input.fromModel} -> ${input.toHarness}/${input.toModel} (${oneLine(input.reason, 120)})`;
  await Promise.resolve(input.onNote?.(note)).catch(() => undefined);
  try {
    const dir = supervisorDir(input.home, input.supervisor);
    await mkdir(dir, { recursive: true });
    if (!input.onNote) {
      await appendFile(join(dir, 'supervisor.log'), `${note}\n`);
    }
    const row = {
      at,
      scope: 'supervisor',
      supervisor: input.supervisor ?? 'default',
      fromHarness: input.fromHarness,
      fromModel: input.fromModel,
      toHarness: input.toHarness,
      toModel: input.toModel,
      reason: oneLine(input.reason, 200),
    };
    await appendFile(join(dir, 'fallback-switches.jsonl'), `${JSON.stringify(row)}\n`);
  } catch {
    // Best-effort journal logging: never block supervisor failover.
  }
}

async function sendTurnWithFallback(input: {
  home: string;
  supervisor?: string;
  binding: SupervisorBinding;
  runner: ReturnType<typeof createSupervisorSessionRunner>;
  prompt: string;
  deps: ControlDeps;
  now: () => number;
}): Promise<SupervisorTurnResult> {
  let turn = await input.runner.sendTurn(input.prompt);
  if (turn.outcome.ok || !shouldRetrySession(turn.outcome) || !input.binding.fallbackChain?.length) {
    return turn;
  }
  let fromHarness = input.binding.adapter.name;
  let fromModel = input.binding.model;
  for (const candidate of input.binding.fallbackChain) {
    const reason = turn.outcome.error ?? 'retryable supervisor failure';
    await recordSupervisorFallbackSwitch({
      home: input.home,
      supervisor: input.supervisor,
      fromHarness,
      fromModel,
      toHarness: candidate.harness,
      toModel: candidate.model,
      reason,
      now: input.now,
      onNote: input.deps.onNote,
    });
    const fallbackRunner = createSupervisorSessionRunner({
      home: input.home,
      supervisor: input.supervisor,
      adapter: candidate.adapter,
      worktree: input.binding.worktree,
      model: candidate.model,
      effort: candidate.effort ?? input.binding.effort,
      timeoutSec: input.binding.timeoutSec,
      contextThresholdTokens: input.deps.contextThresholdTokens ?? input.binding.contextThresholdTokens,
      env: input.deps.env,
      onNote: input.deps.onNote,
      now: input.now,
      write: true,
    });
    turn = await fallbackRunner.sendTurn(input.prompt);
    if (turn.outcome.ok || !shouldRetrySession(turn.outcome)) {
      return turn;
    }
    fromHarness = candidate.harness;
    fromModel = candidate.model;
  }
  return turn;
}

async function finishTurn(
  home: string,
  turn: SupervisorTurnResult,
  deps: ControlDeps,
  mode: 'wake' | 'owner',
): Promise<ChatResult> {
  if (!turn.outcome.ok) {
    throw new Error(turn.outcome.error ?? 'supervisor turn failed');
  }
  const supervisor = deps.supervisor === undefined ? undefined : assertSafeSupervisorName(deps.supervisor);
  await clearSupervisorMemoryFeedback(home, supervisor);
  const text = turn.outcome.text ?? '';
  await appendTranscript(home, 'supervisor', text || '(empty)', supervisor);
  const actions = parseSupervisorDirectives(text);
  const wake = await executeSupervisorActions(actions, {
    home,
    supervisor,
    now: deps.now,
    advance: deps.advance,
    openForge: deps.openForge,
    env: deps.env,
    onNote: deps.onNote,
    outbox: deps.outbox,
  });
  if (mode === 'owner' && text.trim()) {
    await emitToOutbox(deps.outbox, [{
      id: `chat:${turn.session.sessionId}:${turn.session.turnCount}`,
      channel: 'default',
      kind: 'reply',
      payload: {
        sessionId: turn.session.sessionId,
        turnCount: turn.session.turnCount,
        text,
      },
    }], deps.onNote);
  }
  return {
    sessionId: turn.session.sessionId,
    resumed: turn.resumed,
    turnCount: turn.session.turnCount,
    text,
    actions,
    pending: openSupervisorInbox(home, { now: deps.now, supervisor }).pending(),
    wake,
  };
}

export function formatChatResult(result: ChatResult): string {
  const lines = [
    `session ${result.sessionId}`,
    `resumed ${result.resumed}`,
    `turns ${result.turnCount}`,
  ];
  if (result.pending.length) {
    lines.push('pending');
    for (const entry of result.pending) {
      lines.push(`  ${entry.kind} #${entry.issue} ${oneLine(entry.reason ?? entry.title ?? '')}`.trimEnd());
    }
  }
  if (result.text) {
    lines.push('---');
    lines.push(result.text.trimEnd());
  }
  const remainingSkips = [...(result.wake.skippedActions ?? [])];
  for (const action of result.actions) {
    const actionIssue = 'issue' in action ? action.issue : undefined;
    const skipIdx = remainingSkips.findIndex(
      (skip) => skip.type === action.type && skip.issue === actionIssue,
    );
    if (skipIdx !== -1) {
      const [skip] = remainingSkips.splice(skipIdx, 1);
      const issueLabel = isPositiveSafeInt(skip.issue) ? ` #${skip.issue}` : '';
      lines.push(`skipped ${skip.type}${issueLabel}: ${oneLine(skip.reason ?? '')}`);
    } else if (action.type === 'unblock' || action.type === 'block') {
      lines.push(`applied ${action.type} #${action.issue} by ${action.by}`);
    } else if (action.type === 'create') lines.push(`applied create ${action.title}`);
    else if (action.type === 'split') lines.push(`applied split #${action.issue} (${action.children.length} children)`);
    else if (action.type === 'promote') lines.push(`applied promote #${action.issue}`);
    else if (action.type === 'close') lines.push(`applied close #${action.issue}`);
    else if (action.type === 'remember') lines.push('applied remember');
    else if (action.type === 'replace_memory') lines.push('applied replace_memory');
    else if (action.type === 'advance') lines.push('applied advance');
    else if (action.type === 'hold') lines.push('applied hold');
    else if (action.type === 'upgrade') lines.push(`applied upgrade ${action.sha}`);
    else if (action.type === 'restart') lines.push('applied restart');
  }
  return `${lines.join('\n')}\n`;
}
