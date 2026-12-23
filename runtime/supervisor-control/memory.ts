import { randomUUID } from 'node:crypto';
import { appendFile, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

import { oneLine, redactSecrets } from '../redact.ts';
import { supervisorSessionDir } from '../registry.ts';
import { cleanMemoryNote } from '../supervisor-directives.ts';
import {
  MEMORY_MAX_CHARS,
  type MemoryCompactionContext,
  type MemoryCompactionResult,
  type MemoryWriteResult,
  type TranscriptLine,
} from './types.ts';

const TRANSCRIPT_LIMIT = 12;

type MemoryFeedbackEntry = {
  reason: string;
  rejected: string;
};

function transcriptPath(home: string, supervisor?: string): string {
  return join(supervisorSessionDir(home, supervisor), 'transcript.jsonl');
}

function resolveTimestamp(now?: (() => number) | number): number {
  const raw = typeof now === 'function' ? now() : typeof now === 'number' ? now : Date.now();
  if (typeof raw !== 'number' || !Number.isFinite(raw)) return Date.now();
  return Number.isNaN(new Date(raw).getTime()) ? Date.now() : raw;
}

function formatLocalDate(ms: number): string {
  const d = new Date(resolveTimestamp(ms));
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

type AtomicWriteOps = {
  writeFile: typeof writeFile;
  rename: typeof rename;
  rm: typeof rm;
};

export async function atomicWriteFile(
  path: string,
  content: string,
  ops: AtomicWriteOps = { writeFile, rename, rm },
): Promise<void> {
  const tmpPath = `${path}.tmp-${process.pid}-${randomUUID()}`;
  try {
    await ops.writeFile(tmpPath, content, 'utf8');
    await ops.rename(tmpPath, path);
  } catch (err) {
    await ops.rm(tmpPath, { force: true }).catch(() => undefined);
    throw err;
  }
}

export function supervisorMemoryPath(home: string, supervisor?: string): string {
  return join(supervisorSessionDir(home, supervisor), 'memory.md');
}

export function supervisorMemoryBackupPath(home: string, supervisor?: string): string {
  return join(dirname(supervisorMemoryPath(home, supervisor)), 'memory.md.bak');
}

export function supervisorMemoryFeedbackPath(home: string, supervisor?: string): string {
  return join(dirname(supervisorMemoryPath(home, supervisor)), 'memory-feedback.json');
}

export async function readSupervisorMemory(home: string, supervisor?: string): Promise<string> {
  try {
    return (await readFile(supervisorMemoryPath(home, supervisor), 'utf8')).trim();
  } catch {
    return '';
  }
}

export async function appendSupervisorMemory(
  home: string,
  note: string,
  now?: (() => number) | number,
  supervisor?: string,
): Promise<MemoryWriteResult> {
  if (typeof note !== 'string') return { ok: true };
  const cleaned = cleanMemoryNote(note);
  if (!cleaned) return { ok: true };
  const path = supervisorMemoryPath(home, supervisor);
  await mkdir(dirname(path), { recursive: true });
  let existing = '';
  try {
    existing = await readFile(path, 'utf8');
  } catch {
    existing = '';
  }
  const existingNotes = new Set(
    existing
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line.startsWith('- '))
      .map((line) => line.replace(/^- (?:\[\d{4}-\d{2}-\d{2}\]\s+)?/, '')),
  );
  if (existingNotes.has(cleaned)) return { ok: true };
  const date = formatLocalDate(resolveTimestamp(now));
  const entry = `- [${date}] ${cleaned}\n`;
  const nextContent = !existing.trim()
    ? `# Supervisor Memory\n\n${entry}`
    : `${existing}${existing.endsWith('\n') ? '' : '\n'}${entry}`;
  if (nextContent.length > MEMORY_MAX_CHARS) {
    return {
      ok: false,
      reason: `remember refused: memory.md would be ${nextContent.length}/${MEMORY_MAX_CHARS} chars (exceeds cap)`,
      rejected: cleaned,
    };
  }
  await atomicWriteFile(path, nextContent);
  return { ok: true };
}

export async function replaceSupervisorMemory(
  home: string,
  notes: readonly string[],
  now?: (() => number) | number,
  supervisor?: string,
): Promise<MemoryWriteResult> {
  const path = supervisorMemoryPath(home, supervisor);
  await mkdir(dirname(path), { recursive: true });
  let existing = '';
  let existed = false;
  try {
    existing = await readFile(path, 'utf8');
    existed = true;
  } catch {
    existing = '';
    existed = false;
  }
  const defaultDate = formatLocalDate(resolveTimestamp(now));
  const seen = new Set<string>();
  const lines: string[] = [];
  const noteList = Array.isArray(notes) ? notes : [];
  for (const entry of noteList) {
    if (typeof entry !== 'string') continue;
    const cleaned = cleanMemoryNote(entry);
    if (!cleaned) continue;
    const withoutBullet = cleaned.replace(/^-+\s*/, '').trim();
    if (!withoutBullet) continue;
    const dateMatch = withoutBullet.match(/^\[(\d{4}-\d{2}-\d{2})\](?:\s+(.*))?$/);
    const entryDate = dateMatch ? dateMatch[1] : defaultDate;
    const body = (dateMatch ? (dateMatch[2] ?? '') : withoutBullet).trim();
    if (!body) continue;
    if (seen.has(body)) continue;
    seen.add(body);
    lines.push(`- [${entryDate}] ${body}`);
  }
  if (!lines.length) {
    if (existing.trim()) {
      return {
        ok: false,
        reason: 'replace_memory refused: empty notes list cannot overwrite non-empty memory.md',
        rejected: '(empty notes list)',
      };
    }
    return { ok: true };
  }
  const nextContent = `# Supervisor Memory\n\n${lines.join('\n')}\n`;
  if (nextContent.length > MEMORY_MAX_CHARS) {
    return {
      ok: false,
      reason: `replace_memory refused: memory.md would be ${nextContent.length}/${MEMORY_MAX_CHARS} chars (exceeds cap)`,
      rejected: lines.join('\n'),
    };
  }
  if (existed) {
    await atomicWriteFile(supervisorMemoryBackupPath(home, supervisor), existing);
  }
  await atomicWriteFile(path, nextContent);
  return { ok: true };
}

export async function readSupervisorMemoryFeedback(home: string, supervisor?: string): Promise<string> {
  try {
    const raw = await readFile(supervisorMemoryFeedbackPath(home, supervisor), 'utf8');
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return '';
    const lines: string[] = [];
    for (const item of parsed) {
      if (!item || typeof item !== 'object') continue;
      const reason = typeof (item as MemoryFeedbackEntry).reason === 'string'
        ? redactSecrets((item as MemoryFeedbackEntry).reason).trim()
        : '';
      const rejected = typeof (item as MemoryFeedbackEntry).rejected === 'string'
        ? redactSecrets((item as MemoryFeedbackEntry).rejected).trim()
        : '';
      if (!reason) continue;
      lines.push(rejected ? `${reason}\nRejected: ${rejected}` : reason);
    }
    return lines.join('\n\n');
  } catch {
    return '';
  }
}

export async function appendSupervisorMemoryFeedback(
  home: string,
  reason: string,
  rejected: string,
  supervisor?: string,
): Promise<void> {
  const cleanedReason = typeof reason === 'string' ? redactSecrets(reason).trim() : '';
  if (!cleanedReason) return;
  const cleanedRejected = typeof rejected === 'string' ? redactSecrets(rejected).trim() : '';
  const path = supervisorMemoryFeedbackPath(home, supervisor);
  await mkdir(dirname(path), { recursive: true });
  let entries: MemoryFeedbackEntry[] = [];
  try {
    const parsed = JSON.parse(await readFile(path, 'utf8')) as unknown;
    if (Array.isArray(parsed)) {
      entries = parsed.filter(
        (item): item is MemoryFeedbackEntry =>
          Boolean(item) && typeof item === 'object' && !Array.isArray(item),
      );
    }
  } catch {
    entries = [];
  }
  entries.push({
    reason: cleanedReason,
    rejected: cleanedRejected,
  });
  await atomicWriteFile(path, JSON.stringify(entries, null, 2));
}

export async function clearSupervisorMemoryFeedback(home: string, supervisor?: string): Promise<void> {
  await rm(supervisorMemoryFeedbackPath(home, supervisor), { force: true }).catch(() => undefined);
}

const COMPACTED_CLOSED_RE = /^#(\d+)\s+\[closed\](?:\s+(.*))?$/i;
const NON_ISSUE_PREFIX_RE = /\b(?:discussion|step|item|lane|phase|rule|section|chapter|line|part|version|v)\s*$/i;
const ISSUE_REF_RE = /(?:^|[\s(\[,;:])(?:(issue|pr|pull(?:\s+request)?)\s+)?#(\d+)\b/gi;
const CLOSED_SUMMARY_MAX_CHARS = 120;

function lookupClosedTitle(num: number, context: MemoryCompactionContext): string | undefined {
  const titles = context.closedIssueTitles;
  if (!titles) return undefined;
  const raw = titles instanceof Map
    ? titles.get(num)
    : Object.hasOwn(titles, num)
      ? (titles as Record<number, string>)[num]
      : undefined;
  return typeof raw === 'string' && raw.trim() ? raw.trim() : undefined;
}

function isClosedRef(num: number, context: MemoryCompactionContext): boolean {
  if (
    context.activeIssues?.has(num)
    || context.activePrs?.has(num)
    || context.openBlockerIssues?.has(num)
    || context.openIssues?.has(num)
  ) {
    return false;
  }
  if (context.closedIssues?.has(num)) return true;
  if (context.allProjectsListed === true && context.openIssues !== undefined) return true;
  return false;
}

function extractIssueRefs(body: string): Array<{ num: number; isPr: boolean }> {
  const refs: Array<{ num: number; isPr: boolean }> = [];
  const seen = new Set<number>();
  ISSUE_REF_RE.lastIndex = 0;
  for (const match of body.matchAll(ISSUE_REF_RE)) {
    const kind = match[1]?.toLowerCase();
    const num = Number(match[2]);
    if (!Number.isSafeInteger(num) || num <= 0) continue;
    if (!kind) {
      const idx = match.index ?? 0;
      const before = body.slice(0, idx + (match[0].length - match[2].length - 1));
      if (NON_ISSUE_PREFIX_RE.test(before)) continue;
    }
    if (seen.has(num)) continue;
    seen.add(num);
    refs.push({ num, isPr: kind === 'pr' || (kind?.startsWith('pull') ?? false) });
  }
  return refs;
}

function deriveClosedSummary(num: number, body: string, context: MemoryCompactionContext): string {
  const title = lookupClosedTitle(num, context);
  if (title) {
    return oneLine(redactSecrets(title), CLOSED_SUMMARY_MAX_CHARS) || 'closed';
  }
  const stripped = body
    .replace(new RegExp(`^(?:(?:issue|pr|pull(?:\\s+request)?)\\s+)?#${num}\\b(?:\\s*[:\\-—,;]\\s*|\\s+)?`, 'i'), '')
    .trim();
  const summary = oneLine(redactSecrets(stripped || body), CLOSED_SUMMARY_MAX_CHARS);
  return summary || 'closed';
}

export function compactSupervisorMemoryContent(
  content: string,
  context: MemoryCompactionContext = {},
  now?: (() => number) | number,
): MemoryCompactionResult {
  if (typeof content !== 'string' || !content.trim()) {
    return { changed: false, compactedCount: 0, content: '' };
  }
  const defaultDate = formatLocalDate(resolveTimestamp(now));

  type OutputEntry =
    | { kind: 'raw'; line: string }
    | { kind: 'note'; line: string }
    | { kind: 'closed'; num: number; date: string; summary: string; fromVerbose: boolean };

  const entries: OutputEntry[] = [];
  const closedIndexByNum = new Map<number, number>();
  let compactedCount = 0;

  for (const rawLine of content.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed === '# Supervisor Memory') continue;

    const bareCompacted = trimmed.match(COMPACTED_CLOSED_RE);
    const isBullet = trimmed.startsWith('-');
    if (!isBullet && !bareCompacted) {
      entries.push({ kind: 'raw', line: trimmed });
      continue;
    }

    const withoutBullet = isBullet ? trimmed.replace(/^-+\s*/, '').trim() : trimmed;
    if (!withoutBullet) continue;
    const dateMatch = withoutBullet.match(/^\[(\d{4}-\d{2}-\d{2})\](?:\s+(.*))?$/);
    const entryDate = dateMatch ? dateMatch[1] : defaultDate;
    const body = (dateMatch ? (dateMatch[2] ?? '') : withoutBullet).trim();
    if (!body) continue;

    const alreadyCompacted = body.match(COMPACTED_CLOSED_RE);
    if (alreadyCompacted) {
      const num = Number(alreadyCompacted[1]);
      if (Number.isSafeInteger(num) && num > 0) {
        const summary = oneLine(redactSecrets((alreadyCompacted[2] ?? '').trim() || 'closed'), CLOSED_SUMMARY_MAX_CHARS) || 'closed';
        const existingIdx = closedIndexByNum.get(num);
        if (existingIdx !== undefined) {
          const existing = entries[existingIdx] as Extract<OutputEntry, { kind: 'closed' }>;
          if (entryDate > existing.date) existing.date = entryDate;
          if (!existing.summary || existing.summary === 'closed') existing.summary = summary;
          compactedCount += 1;
        } else {
          closedIndexByNum.set(num, entries.length);
          entries.push({ kind: 'closed', num, date: entryDate, summary, fromVerbose: false });
        }
        continue;
      }
    }

    const refs = extractIssueRefs(body);
    if (refs.length > 0 && refs.every((ref) => isClosedRef(ref.num, context))) {
      const primary =
        refs.find((ref) => lookupClosedTitle(ref.num, context) !== undefined)
        ?? refs.find((ref) => !ref.isPr)
        ?? refs[0]!;
      const summary = deriveClosedSummary(primary.num, body, context);
      const existingIdx = closedIndexByNum.get(primary.num);
      compactedCount += 1;
      if (existingIdx !== undefined) {
        const existing = entries[existingIdx] as Extract<OutputEntry, { kind: 'closed' }>;
        if (entryDate >= existing.date) {
          existing.date = entryDate;
          if (existing.fromVerbose || !existing.summary || existing.summary === 'closed') {
            existing.summary = summary;
          }
        }
      } else {
        closedIndexByNum.set(primary.num, entries.length);
        entries.push({ kind: 'closed', num: primary.num, date: entryDate, summary, fromVerbose: true });
      }
      continue;
    }

    entries.push({
      kind: 'note',
      line: dateMatch ? `- [${entryDate}] ${body}` : rawLine.trimEnd(),
    });
  }

  if (!entries.length || compactedCount === 0) {
    return { changed: false, compactedCount: 0, content };
  }

  const outLines = entries.map((entry) => {
    if (entry.kind === 'closed') {
      return `- [${entry.date}] #${entry.num} [closed] ${entry.summary}`;
    }
    return entry.line;
  });
  const nextContent = `# Supervisor Memory\n\n${outLines.join('\n')}\n`;
  const normalizedInput = content.endsWith('\n') ? content : `${content}\n`;
  const changed = nextContent !== normalizedInput;
  return {
    changed,
    compactedCount: changed ? compactedCount : 0,
    content: changed ? nextContent : content,
  };
}

export async function compactSupervisorMemory(
  home: string,
  context: MemoryCompactionContext = {},
  now?: (() => number) | number,
  supervisor?: string,
): Promise<MemoryCompactionResult> {
  const path = supervisorMemoryPath(home, supervisor);
  let existing = '';
  try {
    existing = await readFile(path, 'utf8');
  } catch {
    return { changed: false, compactedCount: 0, content: '' };
  }
  if (!existing.trim()) {
    return { changed: false, compactedCount: 0, content: '' };
  }
  const result = compactSupervisorMemoryContent(existing, context, now);
  if (!result.changed) {
    return result;
  }
  await atomicWriteFile(supervisorMemoryBackupPath(home, supervisor), existing);
  await atomicWriteFile(path, result.content);
  return result;
}

export async function readTranscript(home: string, supervisor?: string): Promise<TranscriptLine[]> {
  try {
    const text = await readFile(transcriptPath(home, supervisor), 'utf8');
    const lines: TranscriptLine[] = [];
    for (const line of text.split('\n')) {
      if (!line.trim()) continue;
      try {
        const parsed = JSON.parse(line) as TranscriptLine;
        if ((parsed.role === 'owner' || parsed.role === 'supervisor') && typeof parsed.text === 'string') {
          const at = typeof parsed.at === 'string' ? parsed.at.trim() : '';
          lines.push({
            ...(at ? { at } : {}),
            role: parsed.role,
            text: parsed.text,
          });
        }
      } catch {
        // torn or foreign line: skip, the journal is append-only
      }
    }
    return lines;
  } catch {
    return [];
  }
}

export async function appendTranscript(
  home: string,
  role: TranscriptLine['role'],
  text: string,
  supervisor?: string,
): Promise<void> {
  const path = transcriptPath(home, supervisor);
  await mkdir(dirname(path), { recursive: true });
  await appendFile(path, `${JSON.stringify({ at: new Date().toISOString(), role, text: oneLine(text, 2000) })}\n`);
}

export function formatTranscript(lines: TranscriptLine[]): string[] {
  return lines.slice(-TRANSCRIPT_LIMIT).map((line) => `${line.role}: ${oneLine(line.text, 500)}`);
}

function formatLocalTimestamp(at?: string): string {
  if (!at) return '-';
  const d = new Date(at);
  if (Number.isNaN(d.getTime())) return oneLine(at) || '-';
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

export function formatChatHistory(lines: TranscriptLine[]): string {
  if (!lines.length) return '';
  let lastValidMs = 0;
  const indexed = lines.map((line, index) => {
    const parsed = line.at ? Date.parse(line.at) : Number.NaN;
    const sortMs = Number.isFinite(parsed) ? parsed : lastValidMs;
    if (Number.isFinite(parsed)) lastValidMs = parsed;
    return { line, index, sortMs };
  });
  indexed.sort((a, b) => a.sortMs - b.sortMs || a.index - b.index);
  return indexed
    .map(({ line }) => `[${formatLocalTimestamp(line.at)}] ${line.role}: ${line.text}`)
    .join('\n');
}
