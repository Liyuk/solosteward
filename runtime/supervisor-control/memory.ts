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
const HOME_ERROR = 'home must be a non-empty string without NUL';
const SUPERVISOR_ERROR = 'supervisor must be a string without NUL';
const ATOMIC_PATH_ERROR = 'atomicWriteFile path must be a non-empty string without NUL';
const ATOMIC_CONTENT_ERROR = 'atomicWriteFile content must be a string';
const ATOMIC_OPS_ERROR = 'atomicWriteFile ops must be an object with callable writeFile, rename, and rm';

type MemoryFeedbackEntry = {
  reason: string;
  rejected: string;
};

type CompactionSets = {
  activeIssues: unknown;
  activePrs: unknown;
  openBlockerIssues: unknown;
  openIssues: unknown;
  closedIssues: unknown;
  closedIssueTitles: unknown;
  allProjectsListed: boolean;
};

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  try {
    const proto = Object.getPrototypeOf(value);
    return proto === Object.prototype || proto === null;
  } catch {
    return false;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function readOwn(record: object, key: string): unknown {
  try {
    if (!Object.hasOwn(record, key)) return undefined;
    return (record as Record<string, unknown>)[key];
  } catch {
    return undefined;
  }
}

function sessionDir(home: unknown, supervisor?: unknown): string {
  if (typeof home !== 'string' || home.includes('\0') || home.trim() === '') {
    throw new TypeError(HOME_ERROR);
  }
  if (supervisor !== undefined && (typeof supervisor !== 'string' || supervisor.includes('\0'))) {
    throw new TypeError(SUPERVISOR_ERROR);
  }
  return supervisorSessionDir(home.trim(), supervisor as string | undefined);
}

function trySessionDir(home: unknown, supervisor?: unknown): string | null {
  try {
    return sessionDir(home, supervisor);
  } catch (err) {
    if (err instanceof TypeError) return null;
    throw err;
  }
}

function resolveTimestamp(now?: (() => number) | number): number {
  let raw: unknown = Date.now();
  try {
    if (typeof now === 'function') raw = now();
    else if (typeof now === 'number') raw = now;
  } catch {
    return Date.now();
  }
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

function readCallable(ops: object, key: string): ((...args: never[]) => unknown) | null {
  try {
    const value = (ops as Record<string, unknown>)[key];
    return typeof value === 'function' ? value as (...args: never[]) => unknown : null;
  } catch {
    return null;
  }
}

function resolveAtomicOps(ops: unknown): AtomicWriteOps {
  const source = ops === undefined ? { writeFile, rename, rm } : ops;
  if (source === null || typeof source !== 'object') throw new TypeError(ATOMIC_OPS_ERROR);
  const write = readCallable(source, 'writeFile');
  const move = readCallable(source, 'rename');
  const remove = readCallable(source, 'rm');
  if (!write || !move || !remove) throw new TypeError(ATOMIC_OPS_ERROR);
  return {
    writeFile: write as AtomicWriteOps['writeFile'],
    rename: move as AtomicWriteOps['rename'],
    rm: remove as AtomicWriteOps['rm'],
  };
}

async function cleanupTemp(remove: AtomicWriteOps['rm'], tmpPath: string): Promise<void> {
  try {
    await remove(tmpPath, { force: true });
  } catch {
    // Sync throws and rejected cleanups must not mask or replace the original write error.
  }
}

export async function atomicWriteFile(
  path: string,
  content: string,
  ops?: AtomicWriteOps,
): Promise<void> {
  if (typeof path !== 'string' || path.trim() === '' || path.includes('\0')) {
    throw new TypeError(ATOMIC_PATH_ERROR);
  }
  if (typeof content !== 'string') throw new TypeError(ATOMIC_CONTENT_ERROR);
  const resolved = resolveAtomicOps(ops);
  const tmpPath = `${path}.tmp-${process.pid}-${randomUUID()}`;
  try {
    await resolved.writeFile(tmpPath, content, 'utf8');
    await resolved.rename(tmpPath, path);
  } catch (err) {
    await cleanupTemp(resolved.rm, tmpPath);
    throw err;
  }
}

export function supervisorMemoryPath(home: string, supervisor?: string): string {
  return join(sessionDir(home, supervisor), 'memory.md');
}

export function supervisorMemoryBackupPath(home: string, supervisor?: string): string {
  return join(dirname(supervisorMemoryPath(home, supervisor)), 'memory.md.bak');
}

export function supervisorMemoryFeedbackPath(home: string, supervisor?: string): string {
  return join(dirname(supervisorMemoryPath(home, supervisor)), 'memory-feedback.json');
}

export async function readSupervisorMemory(home: string, supervisor?: string): Promise<string> {
  const dir = trySessionDir(home, supervisor);
  if (!dir) return '';
  try {
    return (await readFile(join(dir, 'memory.md'), 'utf8')).trim();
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
  const dir = trySessionDir(home, supervisor);
  if (!dir) return { ok: true };
  const path = join(dir, 'memory.md');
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
  const dir = trySessionDir(home, supervisor);
  if (!dir) return { ok: true };
  const path = join(dir, 'memory.md');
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
    await atomicWriteFile(join(dir, 'memory.md.bak'), existing);
  }
  await atomicWriteFile(path, nextContent);
  return { ok: true };
}

function feedbackEntry(item: unknown): MemoryFeedbackEntry | null {
  if (!isPlainObject(item)) return null;
  try {
    if (!Object.hasOwn(item, 'reason')) return null;
    const reasonRaw = item.reason;
    if (typeof reasonRaw !== 'string') return null;
    const reason = redactSecrets(reasonRaw).trim();
    if (!reason) return null;
    let rejected = '';
    if (Object.hasOwn(item, 'rejected') && typeof item.rejected === 'string') {
      rejected = redactSecrets(item.rejected).trim();
    }
    return { reason, rejected };
  } catch {
    return null;
  }
}

export async function readSupervisorMemoryFeedback(home: string, supervisor?: string): Promise<string> {
  const dir = trySessionDir(home, supervisor);
  if (!dir) return '';
  try {
    const raw = await readFile(join(dir, 'memory-feedback.json'), 'utf8');
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return '';
    const lines: string[] = [];
    for (const item of parsed) {
      const entry = feedbackEntry(item);
      if (!entry) continue;
      lines.push(entry.rejected ? `${entry.reason}\nRejected: ${entry.rejected}` : entry.reason);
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
  const dir = trySessionDir(home, supervisor);
  if (!dir) return;
  const path = join(dir, 'memory-feedback.json');
  await mkdir(dirname(path), { recursive: true });
  let entries: MemoryFeedbackEntry[] = [];
  try {
    const parsed = JSON.parse(await readFile(path, 'utf8')) as unknown;
    if (Array.isArray(parsed)) {
      entries = parsed.flatMap((item) => {
        const entry = feedbackEntry(item);
        return entry ? [entry] : [];
      });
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
  const dir = trySessionDir(home, supervisor);
  if (!dir) return;
  try {
    await rm(join(dir, 'memory-feedback.json'), { force: true });
  } catch {
    // Missing files and non-Error rm failures are a successful clear.
  }
}

const COMPACTED_CLOSED_RE = /^#(\d+)\s+\[closed\](?:\s+(.*))?$/i;
const NON_ISSUE_PREFIX_RE = /\b(?:discussion|step|item|lane|phase|rule|section|chapter|line|part|version|v)\s*$/i;
const ISSUE_REF_RE = /(?:^|[\s(\[,;:])(?:(issue|pr|pull(?:\s+request)?)\s+)?#(\d+)\b/gi;
const CLOSED_SUMMARY_MAX_CHARS = 120;

function cleanTitle(raw: unknown): string | undefined {
  return typeof raw === 'string' && raw.trim() ? raw.trim() : undefined;
}

function compactionSets(context: unknown): CompactionSets {
  const empty: CompactionSets = {
    activeIssues: undefined,
    activePrs: undefined,
    openBlockerIssues: undefined,
    openIssues: undefined,
    closedIssues: undefined,
    closedIssueTitles: undefined,
    allProjectsListed: false,
  };
  if (context === null || typeof context !== 'object') return empty;
  return {
    activeIssues: readOwn(context, 'activeIssues'),
    activePrs: readOwn(context, 'activePrs'),
    openBlockerIssues: readOwn(context, 'openBlockerIssues'),
    openIssues: readOwn(context, 'openIssues'),
    closedIssues: readOwn(context, 'closedIssues'),
    closedIssueTitles: readOwn(context, 'closedIssueTitles'),
    allProjectsListed: readOwn(context, 'allProjectsListed') === true,
  };
}

function setHas(set: unknown, num: number): boolean {
  if (set == null || (typeof set !== 'object' && typeof set !== 'function')) return false;
  try {
    const has = (set as { has?: unknown }).has;
    if (typeof has !== 'function') return false;
    return has.call(set, num) === true;
  } catch {
    return false;
  }
}

function isSetLike(set: unknown): boolean {
  if (set == null || (typeof set !== 'object' && typeof set !== 'function')) return false;
  try {
    return typeof (set as { has?: unknown }).has === 'function';
  } catch {
    return false;
  }
}

function lookupClosedTitle(num: number, context: CompactionSets): string | undefined {
  const titles = context.closedIssueTitles;
  if (titles == null || typeof titles !== 'object') return undefined;
  try {
    if (titles instanceof Map) return cleanTitle(titles.get(num));
  } catch {
    return undefined;
  }
  try {
    if (!Object.hasOwn(titles, num)) return undefined;
    return cleanTitle((titles as Record<number, unknown>)[num]);
  } catch {
    return undefined;
  }
}

function isClosedRef(num: number, context: CompactionSets): boolean {
  if (
    setHas(context.activeIssues, num)
    || setHas(context.activePrs, num)
    || setHas(context.openBlockerIssues, num)
    || setHas(context.openIssues, num)
  ) {
    return false;
  }
  if (setHas(context.closedIssues, num)) return true;
  if (context.allProjectsListed && isSetLike(context.openIssues)) return true;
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

function deriveClosedSummary(num: number, body: string, context: CompactionSets): string {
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
  const sets = compactionSets(context);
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
    if (refs.length > 0 && refs.every((ref) => isClosedRef(ref.num, sets))) {
      const primary =
        refs.find((ref) => lookupClosedTitle(ref.num, sets) !== undefined)
        ?? refs.find((ref) => !ref.isPr)
        ?? refs[0]!;
      const summary = deriveClosedSummary(primary.num, body, sets);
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
  const dir = trySessionDir(home, supervisor);
  if (!dir) return { changed: false, compactedCount: 0, content: '' };
  const path = join(dir, 'memory.md');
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
  await atomicWriteFile(join(dir, 'memory.md.bak'), existing);
  await atomicWriteFile(path, result.content);
  return result;
}

function normalizeTranscriptLine(entry: unknown): TranscriptLine | null {
  if (!isRecord(entry)) return null;
  try {
    const role = readOwn(entry, 'role');
    const text = readOwn(entry, 'text');
    if ((role !== 'owner' && role !== 'supervisor') || typeof text !== 'string') return null;
    const atRaw = readOwn(entry, 'at');
    const at = typeof atRaw === 'string' ? atRaw.trim() : '';
    return {
      ...(at ? { at } : {}),
      role,
      text,
    };
  } catch {
    return null;
  }
}

function normalizeTranscriptLines(lines: unknown): TranscriptLine[] {
  if (!Array.isArray(lines)) return [];
  const out: TranscriptLine[] = [];
  for (const entry of lines) {
    const line = normalizeTranscriptLine(entry);
    if (line) out.push(line);
  }
  return out;
}

export async function readTranscript(home: string, supervisor?: string): Promise<TranscriptLine[]> {
  const dir = trySessionDir(home, supervisor);
  if (!dir) return [];
  try {
    const text = await readFile(join(dir, 'transcript.jsonl'), 'utf8');
    if (typeof text !== 'string') return [];
    const lines: TranscriptLine[] = [];
    for (const line of text.split('\n')) {
      if (!line.trim()) continue;
      try {
        const parsed = normalizeTranscriptLine(JSON.parse(line) as unknown);
        if (parsed) lines.push(parsed);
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
  if (role !== 'owner' && role !== 'supervisor') return;
  if (typeof text !== 'string') return;
  const dir = trySessionDir(home, supervisor);
  if (!dir) return;
  const path = join(dir, 'transcript.jsonl');
  await mkdir(dirname(path), { recursive: true });
  await appendFile(path, `${JSON.stringify({ at: new Date().toISOString(), role, text: oneLine(text, 2000) })}\n`);
}

export function formatTranscript(lines: TranscriptLine[]): string[] {
  return normalizeTranscriptLines(lines)
    .slice(-TRANSCRIPT_LIMIT)
    .map((line) => `${line.role}: ${oneLine(line.text, 500)}`);
}

function formatLocalTimestamp(at: unknown): string {
  if (typeof at !== 'string') return '-';
  const trimmed = at.trim();
  if (!trimmed) return '-';
  const d = new Date(trimmed);
  if (Number.isNaN(d.getTime())) return oneLine(trimmed) || '-';
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

export function formatChatHistory(lines: TranscriptLine[]): string {
  const normalized = normalizeTranscriptLines(lines);
  if (!normalized.length) return '';
  let lastValidMs = 0;
  const indexed = normalized.map((line, index) => {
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
