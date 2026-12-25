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

/** Object.prototype or null prototype. Arrays, Date, Map, and RegExp are not plain. */
function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  try {
    const proto = Object.getPrototypeOf(value);
    return proto === Object.prototype || proto === null;
  } catch {
    return false;
  }
}

/** Own-property read. A throwing getter is a missing field, never an unhandled TypeError. */
function readOwn(record: object, key: string): unknown {
  try {
    if (!Object.hasOwn(record, key)) return undefined;
    return (record as Record<string, unknown>)[key];
  } catch {
    return undefined;
  }
}

function requireLedgerDir(name: 'root' | 'stateDir', value: unknown): string {
  if (typeof value !== 'string' || value.includes('\0') || value.trim() === '') {
    throw new TypeError(`${name} must be a non-empty string without NUL`);
  }
  return value.trim();
}

function resolveStateDir(root: unknown, options: object): string {
  let hasStateDir = false;
  let stateDirValue: unknown;
  try {
    hasStateDir = Object.hasOwn(options, 'stateDir');
    if (hasStateDir) stateDirValue = (options as Record<string, unknown>).stateDir;
  } catch {
    throw new TypeError('stateDir must be a non-empty string without NUL');
  }
  if (!hasStateDir || stateDirValue === undefined) return legacyStateDir(requireLedgerDir('root', root));
  return requireLedgerDir('stateDir', stateDirValue);
}

/** Null and non-objects keep the missing-key path. Other non-plain values are rejected. */
function appendKey(options: unknown): unknown {
  if (options == null || typeof options !== 'object') return undefined;
  if (!isPlainObject(options)) throw new TypeError('options must be a plain object');
  return readOwn(options, 'key');
}

/** Open the append-only intervention ledger under the state dir (default `<root>/<IN_REPO_DIR>/state`): `interventions.jsonl`. */
export function openInterventions(root: string, options: { stateDir?: string } = {}) {
  if (!isPlainObject(options)) throw new TypeError('options must be a plain object');
  const stateDir = resolveStateDir(root, options);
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
      const key = appendKey(options);
      const record = toRecord(entry, key);
      if (read().entries.some((existing) => existing.id === record.id)) return { id: record.id, added: false };
      mkdirSync(dirname(file), { recursive: true });
      appendFileSync(file, JSON.stringify(record) + '\n');
      return { id: record.id, added: true };
    },
    entries: read,
    view(): Record<string, string> {
      const latest: Record<string, string> = Object.create(null);
      for (const entry of read().entries) {
        const ref = readOwn(entry, 'ref');
        const internalized = readOwn(entry, 'internalized');
        if (typeof ref === 'string' && typeof internalized === 'string') latest[ref] = internalized;
      }
      return latest;
    },
  };
}

function toRecord(entry: unknown, key: unknown): InterventionRecord {
  if (!isPlainObject(entry)) {
    throw new TypeError('entry must be a non-null object');
  }
  if (typeof key !== 'string' || key.trim() === '' || !ONE_LINE.test(key)) {
    throw new TypeError('key must be a non-empty string');
  }
  const atValue = readOwn(entry, 'at');
  const at = atValue === undefined ? new Date().toISOString() : atValue;
  if (!isValidIsoUtc(at)) throw new TypeError('at must be an ISO UTC timestamp');
  const category = readOwn(entry, 'category');
  oneOf('category', category, CATEGORIES);
  const ref = readOwn(entry, 'ref');
  if (typeof ref !== 'string' || !REF.test(ref)) throw new TypeError('ref must be #<n>, patch:<tag>, ss:<command>, rt:<command>, or none');
  const reasonValue = readOwn(entry, 'reason');
  if (typeof reasonValue !== 'string' || reasonValue.trim() === '' || !ONE_LINE.test(reasonValue)) {
    throw new TypeError('reason must be one line of text');
  }
  if (SENSITIVE.some((pattern) => pattern.test(reasonValue))) throw new TypeError('reason contains a path, address, or credential-like token');
  const reason = Array.from(reasonValue).slice(0, REASON_MAX).join('');
  if (reason.trim() === '' || !ONE_LINE.test(reason)) throw new TypeError('reason must be one line of text');
  const internalized = readOwn(entry, 'internalized');
  oneOf('internalized', internalized, INTERNALIZED);
  const source = readOwn(entry, 'source');
  oneOf('source', source, SOURCES);
  const kind = optionalKind(readOwn(entry, 'kind'));
  const followUp = optionalFollowUp(readOwn(entry, 'followUp'));
  const id = 'iv:' + createHash('sha256').update(JSON.stringify([source, category, ref, key])).digest('hex').slice(0, 16);
  return {
    v: 1,
    id,
    at,
    category,
    ref,
    reason,
    internalized,
    source,
    kind,
    followUp,
  };
}

function oneOf(field: string, value: unknown, allowed: readonly string[]): asserts value is string {
  if (typeof value !== 'string' || !allowed.includes(value)) throw new TypeError(`${field} must be one of ${allowed.join(', ')}`);
}

function optionalKind(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  oneOf('kind', value, KINDS);
  return value;
}

function optionalFollowUp(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || value.trim() === '' || !ONE_LINE.test(value)) {
    throw new TypeError('followUp must be one line of text');
  }
  if (SENSITIVE.some((pattern) => pattern.test(value))) {
    throw new TypeError('followUp contains a path, address, or credential-like token');
  }
  return value;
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
  try {
    if (!isPlainObject(value)) return false;
    if (readOwn(value, 'v') !== 1) return false;
    const id = readOwn(value, 'id');
    if (typeof id !== 'string' || id.trim() === '' || !ONE_LINE.test(id)) return false;
    if (!isValidIsoUtc(readOwn(value, 'at'))) return false;
    const category = readOwn(value, 'category');
    if (typeof category !== 'string' || !(CATEGORIES as readonly string[]).includes(category)) return false;
    const ref = readOwn(value, 'ref');
    if (typeof ref !== 'string' || !REF.test(ref)) return false;
    const reason = readOwn(value, 'reason');
    if (typeof reason !== 'string' || reason.trim() === '' || !ONE_LINE.test(reason)) return false;
    const internalized = readOwn(value, 'internalized');
    if (typeof internalized !== 'string' || !(INTERNALIZED as readonly string[]).includes(internalized)) return false;
    const source = readOwn(value, 'source');
    if (typeof source !== 'string' || !(SOURCES as readonly string[]).includes(source)) return false;
    const kind = readOwn(value, 'kind');
    if (kind !== undefined && (typeof kind !== 'string' || !(KINDS as readonly string[]).includes(kind))) return false;
    const followUp = readOwn(value, 'followUp');
    if (
      followUp !== undefined &&
      (typeof followUp !== 'string' || followUp.trim() === '' || !ONE_LINE.test(followUp))
    ) {
      return false;
    }
    return true;
  } catch {
    return false;
  }
}

/** Stringify untrusted text. Symbol and null-prototype objects must not throw or leak into the ledger. */
function inputText(raw: unknown): string {
  if (typeof raw === 'symbol') return '';
  if (raw !== null && typeof raw === 'object') {
    try {
      if (Object.getPrototypeOf(raw) === null) return '';
    } catch {
      return '';
    }
  }
  try {
    return String(raw ?? '');
  } catch {
    return '';
  }
}

function sanitizeText(raw: unknown): string {
  const clean = inputText(raw)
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
    if (!isPlainObject(input)) return null;
    const stateDir = readOwn(input, 'stateDir');
    const category = readOwn(input, 'category');
    const ref = readOwn(input, 'ref');
    const reason = readOwn(input, 'reason');
    const source = readOwn(input, 'source');
    const kind = readOwn(input, 'kind');
    const internalizedValue = readOwn(input, 'internalized');
    const internalized = internalizedValue === undefined ? 'no' : internalizedValue;
    const at = readOwn(input, 'at');
    const key = readOwn(input, 'key');
    const followUp = readOwn(input, 'followUp');
    const stamp = typeof at === 'string' && at.trim() !== '' && isValidIsoUtc(at) ? at : new Date().toISOString();
    const kindLabel = typeof kind === 'string' ? kind : 'event';
    const dedupeKey = typeof key === 'string' && key.trim() !== '' ? key : `${kindLabel}:${stamp}`;
    const cleanFollowUp = followUp === undefined ? undefined : sanitizeText(followUp) || undefined;
    const entry: InterventionEntry = {
      at: stamp,
      category: category as string,
      ref: ref as string,
      reason: sanitizeReason(reason),
      internalized: internalized as string,
      source: source as string,
      kind: typeof kind === 'string' ? kind : undefined,
      followUp: cleanFollowUp,
    };
    return openInterventions(stateDir as string, { stateDir: stateDir as string }).append(entry, { key: dedupeKey });
  } catch {
    return null;
  }
}
