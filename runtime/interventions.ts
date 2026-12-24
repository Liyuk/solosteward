import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { dirname, join } from 'node:path';
import { legacyStateDir } from './state-dir.ts';

const CATEGORIES = ['liveness', 'self-repair', 'resource', 'decision', 'merge', 'backlog', 'self-review', 'reporting', 'owner-only'] as const;
const INTERNALIZED = ['yes', 'partial', 'no'] as const;
const SOURCES = ['owner', 'external', 'self'] as const;
const KINDS = ['pause', 'resume'] as const;
const REF = /^(?:#[1-9]\d*|patch:[^\s\x00-\x1f\x7f]+|(?:ss|rt):[^\s\x00-\x1f\x7f]+|none)$/;
const AT = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d+)?Z$/;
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

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function requireLedgerDir(name: 'root' | 'stateDir', value: unknown): string {
  if (typeof value !== 'string' || value.includes('\0') || value.trim() === '') {
    throw new TypeError(`${name} must be a non-empty string without NUL`);
  }
  return value.trim();
}

/** Open the append-only intervention ledger under the state dir (default `<root>/<IN_REPO_DIR>/state`): `interventions.jsonl`. */
export function openInterventions(root: string, options: { stateDir?: string } = {}) {
  if (!isPlainObject(options)) throw new TypeError('options must be a plain object');
  const stateDir = options.stateDir !== undefined
    ? requireLedgerDir('stateDir', options.stateDir)
    : legacyStateDir(requireLedgerDir('root', root));
  const file = join(stateDir, 'interventions.jsonl');
  const read = (): { entries: InterventionRecord[]; skipped: number[] } => {
    if (!existsSync(file)) return { entries: [], skipped: [] };
    const entries: InterventionRecord[] = [];
    const skipped: number[] = [];
    readFileSync(file, 'utf8').split(/\r?\n/).forEach((line, index) => {
      if (line === '') return;
      try {
        const parsed: unknown = JSON.parse(line);
        if (!isValidRecord(parsed)) {
          skipped.push(index + 1);
          return;
        }
        entries.push(parsed);
      } catch {
        skipped.push(index + 1);
      }
    });
    return { entries, skipped };
  };
  return {
    append(entry: InterventionEntry, options: { key?: string } | null = {}): { id: string; added: boolean } {
      const key = options !== null && typeof options === 'object' ? options.key : undefined;
      const record = toRecord(entry, key);
      if (read().entries.some((existing) => existing.id === record.id)) return { id: record.id, added: false };
      mkdirSync(dirname(file), { recursive: true });
      appendFileSync(file, JSON.stringify(record) + '\n');
      return { id: record.id, added: true };
    },
    entries: read,
    view(): Record<string, string> {
      const latest: Record<string, string> = Object.create(null);
      for (const entry of read().entries) latest[entry.ref] = entry.internalized;
      return latest;
    },
  };
}

function toRecord(entry: InterventionEntry, key: unknown): InterventionRecord {
  if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) {
    throw new TypeError('entry must be a non-null object');
  }
  if (typeof key !== 'string' || key.trim() === '') throw new TypeError('key must be a non-empty string');
  const at = entry.at ?? new Date().toISOString();
  if (!isValidIsoUtc(at)) throw new TypeError('at must be an ISO UTC timestamp');
  oneOf('category', entry.category, CATEGORIES);
  if (typeof entry.ref !== 'string' || !REF.test(entry.ref)) throw new TypeError('ref must be #<n>, patch:<tag>, ss:<command>, rt:<command>, or none');
  if (typeof entry.reason !== 'string' || entry.reason.trim() === '' || !ONE_LINE.test(entry.reason)) throw new TypeError('reason must be one line of text');
  if (SENSITIVE.some((pattern) => pattern.test(entry.reason))) throw new TypeError('reason contains a path, address, or credential-like token');
  oneOf('internalized', entry.internalized, INTERNALIZED);
  oneOf('source', entry.source, SOURCES);
  if (entry.kind !== undefined) oneOf('kind', entry.kind, KINDS);
  if (entry.followUp !== undefined) {
    const followUp = entry.followUp;
    if (typeof followUp !== 'string' || followUp.trim() === '' || !ONE_LINE.test(followUp)) {
      throw new TypeError('followUp must be one line of text');
    }
    if (SENSITIVE.some((pattern) => pattern.test(followUp))) {
      throw new TypeError('followUp contains a path, address, or credential-like token');
    }
  }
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

function isValidIsoUtc(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  const match = AT.exec(value);
  if (!match) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = Number(match[6]);
  const date = new Date(Date.UTC(year, month - 1, day, hour, minute, second));
  date.setUTCFullYear(year, month - 1, day);
  return (
    !Number.isNaN(date.getTime()) &&
    date.getUTCFullYear() === year &&
    date.getUTCMonth() + 1 === month &&
    date.getUTCDate() === day &&
    date.getUTCHours() === hour &&
    date.getUTCMinutes() === minute &&
    date.getUTCSeconds() === second
  );
}

function isValidRecord(value: unknown): value is InterventionRecord {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  if (record.v !== 1) return false;
  if (typeof record.id !== 'string' || record.id.trim() === '') return false;
  if (!isValidIsoUtc(record.at)) return false;
  if (typeof record.category !== 'string' || !(CATEGORIES as readonly string[]).includes(record.category)) return false;
  if (typeof record.ref !== 'string' || !REF.test(record.ref)) return false;
  if (typeof record.reason !== 'string' || record.reason.trim() === '' || !ONE_LINE.test(record.reason)) return false;
  if (typeof record.internalized !== 'string' || !(INTERNALIZED as readonly string[]).includes(record.internalized)) return false;
  if (typeof record.source !== 'string' || !(SOURCES as readonly string[]).includes(record.source)) return false;
  if (record.kind !== undefined && (typeof record.kind !== 'string' || !(KINDS as readonly string[]).includes(record.kind))) return false;
  if (
    record.followUp !== undefined &&
    (typeof record.followUp !== 'string' || record.followUp.trim() === '' || !ONE_LINE.test(record.followUp))
  ) {
    return false;
  }
  return true;
}

function sanitizeText(raw: unknown): string {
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
  return clean ? Array.from(clean).slice(0, REASON_MAX).join('') : '';
}

function sanitizeReason(raw: unknown): string {
  return sanitizeText(raw) || 'unspecified';
}

/** Best-effort helper to append one sanitized intervention row under `stateDir/interventions.jsonl`. */
export function recordIntervention(input?: {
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
} | null): { id: string; added: boolean } | null {
  try {
    if (input == null || typeof input !== 'object' || Array.isArray(input)) return null;
    const {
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
    } = input;
    const stamp = typeof at === 'string' && at.trim() !== '' && isValidIsoUtc(at) ? at : new Date().toISOString();
    const dedupeKey = typeof key === 'string' && key.trim() !== '' ? key : `${kind ?? 'event'}:${stamp}`;
    const cleanFollowUp = followUp === undefined ? undefined : sanitizeText(followUp) || undefined;
    return openInterventions(stateDir, { stateDir }).append({
      at: stamp,
      category,
      ref,
      reason: sanitizeReason(reason),
      internalized,
      source,
      kind,
      followUp: cleanFollowUp,
    }, { key: dedupeKey });
  } catch {
    return null;
  }
}
