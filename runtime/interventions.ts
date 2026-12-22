import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { dirname, join } from 'node:path';
import { legacyStateDir } from './state-dir.ts';

const CATEGORIES = ['liveness', 'self-repair', 'resource', 'decision', 'merge', 'backlog', 'self-review', 'reporting', 'owner-only'] as const;
const INTERNALIZED = ['yes', 'partial', 'no'] as const;
const SOURCES = ['owner', 'external', 'self'] as const;
const KINDS = ['pause', 'resume'] as const;
const REF = /^(?:#\d+|patch:\S+|rt:\S+|none)$/;
const AT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/;
const ONE_LINE = /^[^\x00-\x1f\x7f]+$/;
const SENSITIVE = [
  /\/home\/|\/Users\/|\/root\/|~\//,
  /\b(?:\d{1,3}\.){3}\d{1,3}\b/,
  /(?:password|token|secret)=/i,
  /gh[pousr]_[A-Za-z0-9]/,
  /\bsk-[A-Za-z0-9]/,
  /AKIA[0-9A-Z]{8,}/,
];
const REASON_MAX = 300;

export interface InterventionEntry {
  at?: string;
  category: string;
  ref: string;
  reason: string;
  internalized: string;
  source: string;
  kind?: string;
  followUp?: string;
}

export interface InterventionRecord extends InterventionEntry {
  v: 1;
  id: string;
  at: string;
}

/** Open the append-only intervention ledger under the state dir (default `<root>/<IN_REPO_DIR>/state`): `interventions.jsonl`. */
export function openInterventions(root: string, { stateDir = legacyStateDir(root) }: { stateDir?: string } = {}) {
  const file = join(stateDir, 'interventions.jsonl');
  const read = (): { entries: InterventionRecord[]; skipped: number[] } => {
    if (!existsSync(file)) return { entries: [], skipped: [] };
    const entries: InterventionRecord[] = [];
    const skipped: number[] = [];
    readFileSync(file, 'utf8').split('\n').forEach((line, index) => {
      if (line === '') return;
      try {
        const parsed: unknown = JSON.parse(line);
        if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
          skipped.push(index + 1);
          return;
        }
        entries.push(parsed as InterventionRecord);
      } catch {
        skipped.push(index + 1);
      }
    });
    return { entries, skipped };
  };
  return {
    append(entry: InterventionEntry, { key }: { key?: string } = {}): { id: string; added: boolean } {
      const record = toRecord(entry, key);
      if (read().entries.some((existing) => existing.id === record.id)) return { id: record.id, added: false };
      mkdirSync(dirname(file), { recursive: true });
      appendFileSync(file, JSON.stringify(record) + '\n');
      return { id: record.id, added: true };
    },
    entries: read,
    view(): Record<string, string> {
      const latest: Record<string, string> = {};
      for (const entry of read().entries) latest[entry.ref] = entry.internalized;
      return latest;
    },
  };
}

function toRecord(entry: InterventionEntry, key: unknown): InterventionRecord {
  if (typeof key !== 'string' || key === '') throw new TypeError('key must be a non-empty string');
  const at = entry.at ?? new Date().toISOString();
  if (typeof at !== 'string' || !AT.test(at)) throw new TypeError('at must be an ISO UTC timestamp');
  oneOf('category', entry.category, CATEGORIES);
  if (typeof entry.ref !== 'string' || !REF.test(entry.ref)) throw new TypeError('ref must be #<n>, patch:<tag>, rt:<command>, or none');
  if (typeof entry.reason !== 'string' || !ONE_LINE.test(entry.reason)) throw new TypeError('reason must be one line of text');
  if (SENSITIVE.some((pattern) => pattern.test(entry.reason))) throw new TypeError('reason contains a path, address, or credential-like token');
  oneOf('internalized', entry.internalized, INTERNALIZED);
  oneOf('source', entry.source, SOURCES);
  if (entry.kind !== undefined) oneOf('kind', entry.kind, KINDS);
  if (entry.followUp !== undefined && typeof entry.followUp !== 'string') throw new TypeError('followUp must be a string');
  const id = 'iv:' + createHash('sha256').update(JSON.stringify([entry.source, entry.category, entry.ref, key])).digest('hex').slice(0, 16);
  return {
    v: 1,
    id,
    at,
    category: entry.category,
    ref: entry.ref,
    reason: Array.from(entry.reason).slice(0, REASON_MAX).join(''),
    internalized: entry.internalized,
    source: entry.source,
    kind: entry.kind,
    followUp: entry.followUp,
  };
}

function oneOf(field: string, value: unknown, allowed: readonly string[]): void {
  if (typeof value !== 'string' || !allowed.includes(value)) throw new TypeError(`${field} must be one of ${allowed.join(', ')}`);
}

function sanitizeReason(raw: unknown): string {
  const clean = String(raw ?? '')
    .replace(/[\x00-\x1f\x7f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/\/(?:home|Users|root)\/\S*|~\/\S*/g, '[path]')
    .replace(/\b(?:\d{1,3}\.){3}\d{1,3}\b/g, '[ip]')
    .replace(/(?:password|token|secret)=\S*/gi, '[redacted]')
    .replace(/gh[pousr]_[A-Za-z0-9]+/g, '[redacted]')
    .replace(/\bsk-[A-Za-z0-9]+/g, '[redacted]')
    .replace(/AKIA[0-9A-Z]{8,}/g, '[redacted]');
  return clean ? Array.from(clean).slice(0, REASON_MAX).join('') : 'unspecified';
}

/** Best-effort helper to append one sanitized intervention row under `stateDir/interventions.jsonl`. */
export function recordIntervention({
  stateDir,
  category,
  ref,
  reason,
  source,
  kind,
  internalized = 'no',
  at,
  key,
  followUp,
}: {
  stateDir: string;
  category: string;
  ref: string;
  reason?: string;
  source: string;
  kind?: string;
  internalized?: string;
  at?: string;
  key?: string;
  followUp?: string;
}): { id: string; added: boolean } | null {
  try {
    const stamp = at ?? new Date().toISOString();
    const dedupeKey = key ?? `${kind ?? 'event'}:${stamp}`;
    return openInterventions(stateDir, { stateDir }).append({
      at: stamp,
      category,
      ref,
      reason: sanitizeReason(reason),
      internalized,
      source,
      kind,
      followUp,
    }, { key: dedupeKey });
  } catch {
    return null;
  }
}
