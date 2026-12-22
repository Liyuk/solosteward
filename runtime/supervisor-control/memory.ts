import { randomUUID } from 'node:crypto';
import { appendFile, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

import { oneLine, redactSecrets } from '../redact.ts';
import { supervisorSessionDir } from '../registry.ts';
import { cleanMemoryNote } from '../supervisor-directives.ts';
import { MEMORY_MAX_CHARS, type MemoryWriteResult, type TranscriptLine } from './types.ts';

const TRANSCRIPT_LIMIT = 12;

type MemoryFeedbackEntry = {
  reason: string;
  rejected: string;
};

function transcriptPath(home: string, supervisor?: string): string {
  return join(supervisorSessionDir(home, supervisor), 'transcript.jsonl');
}

function formatLocalDate(ms: number): string {
  const d = new Date(ms);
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
  const ms = typeof now === 'function' ? now() : typeof now === 'number' ? now : Date.now();
  const date = formatLocalDate(ms);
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
  const ms = typeof now === 'function' ? now() : typeof now === 'number' ? now : Date.now();
  const defaultDate = formatLocalDate(ms);
  const seen = new Set<string>();
  const lines: string[] = [];
  for (const entry of notes) {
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
  const path = supervisorMemoryFeedbackPath(home, supervisor);
  await mkdir(dirname(path), { recursive: true });
  let entries: MemoryFeedbackEntry[] = [];
  try {
    const parsed = JSON.parse(await readFile(path, 'utf8')) as unknown;
    if (Array.isArray(parsed)) entries = parsed as MemoryFeedbackEntry[];
  } catch {
    entries = [];
  }
  entries.push({
    reason: redactSecrets(reason).trim(),
    rejected: redactSecrets(rejected).trim(),
  });
  await atomicWriteFile(path, JSON.stringify(entries, null, 2));
}

export async function clearSupervisorMemoryFeedback(home: string, supervisor?: string): Promise<void> {
  await rm(supervisorMemoryFeedbackPath(home, supervisor), { force: true }).catch(() => undefined);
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
          lines.push({
            ...(typeof parsed.at === 'string' && parsed.at.trim() ? { at: parsed.at } : {}),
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
  if (Number.isNaN(d.getTime())) return at;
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
