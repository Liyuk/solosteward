/** v2 inbox journal: append-only rows in `.roundtable/state/inbox.jsonl`, deduped by id, with replayed effects. */
import {
  closeSync,
  existsSync,
  ftruncateSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  writeSync,
} from 'node:fs';
import { dirname, join } from 'node:path';

export const INBOX_MODULE = 'inbox' as const;
export const STATE_DIR = '.roundtable/state';
export const INBOX_FILE = 'inbox.jsonl';

export type InboxRow = {
  id: string;
  kind: string;
  body: Record<string, unknown>;
};

type StoredRow = InboxRow & { at: number };
type Line =
  | { type: 'row'; id: string; kind: string; body: Record<string, unknown>; at: number }
  | { type: 'applied'; id: string; at: number };
type OwnRead = { present: boolean; value: unknown; threw: boolean };

const THREW = Symbol('threw');
const objectToString = Object.prototype.toString;
const symbolToString = Symbol.prototype.toString;

export function inboxPath(root: string, stateDir?: string): string {
  requirePath(root, 'root');
  const dir = arguments.length < 2 ? defaultStateDir(root) : requirePath(stateDir, 'stateDir');
  return join(dir, INBOX_FILE);
}

export function defaultStateDir(root: string): string {
  return join(requirePath(root, 'root'), STATE_DIR);
}

export function hasActiveClaim(inbox: unknown): boolean {
  try {
    if (typeof inbox !== 'object' || inbox === null) return false;
    const rowsFn = safeGet(inbox, 'rows');
    const appliedFn = safeGet(inbox, 'applied');
    if (rowsFn === THREW || appliedFn === THREW) return false;
    if (typeof rowsFn !== 'function' || typeof appliedFn !== 'function') return false;
    const listed = invoke(() => (rowsFn as () => unknown)());
    if (listed === THREW || !Array.isArray(listed)) return false;
    for (const row of listed) {
      if (!isPlainObject(row)) continue;
      const kind = readOwn(row, 'kind');
      const id = readOwn(row, 'id');
      const claimId = id.value;
      if (kind.threw || id.threw || kind.value !== 'claim' || typeof claimId !== 'string') continue;
      const active = invoke(() => (appliedFn as (id: string) => unknown)(claimId));
      if (active === THREW) return false;
      if (!active) return true;
    }
    return false;
  } catch {
    return false;
  }
}

export type InboxHandle = ReturnType<typeof openInbox>;

export function openInbox(root: string, options?: { stateDir?: string }) {
  if (options !== undefined && !isPlainObject(options)) {
    throw new TypeError('options must be a plain object');
  }
  let stateDir: string | undefined;
  if (options !== undefined) {
    const read = readOwn(options, 'stateDir');
    if (read.threw) throw new TypeError('stateDir must be a non-empty string without NUL');
    if (read.present && read.value !== undefined) stateDir = requirePath(read.value, 'stateDir');
  }
  const file = stateDir === undefined ? inboxPath(root) : inboxPath(root, stateDir);
  const rows = new Map<string, StoredRow>();
  const applied = new Set<string>();

  for (const line of readJsonlJournal(file, parseInboxLine)) {
    if (line.type === 'row') {
      if (!rows.has(line.id)) rows.set(line.id, { id: line.id, kind: line.kind, body: line.body, at: line.at });
    } else {
      applied.add(line.id);
    }
  }

  const appendLine = (record: Line) => {
    mkdirSync(dirname(file), { recursive: true });
    const fd = openSync(file, 'a');
    try {
      writeSync(fd, `${JSON.stringify(record)}\n`);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
  };

  const append = (row: InboxRow): boolean => {
    if (!isPlainObject(row)) throw new TypeError('row must be a plain object');
    const id = ownString(row, 'id', 'id');
    const kind = ownString(row, 'kind', 'kind');
    const body = cloneRecord(ownObject(row, 'body', 'body'));
    if (rows.has(id)) return false;
    const stored: StoredRow = { id, kind, body, at: Date.now() };
    appendLine({ type: 'row', ...stored });
    rows.set(stored.id, stored);
    return true;
  };

  const markApplied = (id: string) => {
    if (!isNonEmptyString(id)) throw new TypeError('id must be a non-empty string');
    if (applied.has(id)) return;
    appendLine({ type: 'applied', id, at: Date.now() });
    applied.add(id);
  };

  const replay = (effect: (row: InboxRow) => void | Promise<void>): Promise<void> => {
    if (typeof effect !== 'function') throw new TypeError('effect must be a function');
    return replayPending(effect);
  };

  const replayPending = async (effect: (row: InboxRow) => void | Promise<void>) => {
    const pending = [...rows.values()].filter((row) => !applied.has(row.id)).sort((a, b) => a.at - b.at);
    for (const row of pending) {
      await effect({ id: row.id, kind: row.kind, body: structuredClone(row.body) });
      markApplied(row.id);
    }
  };

  return {
    append,
    replay,
    markApplied,
    row: (id: string) => {
      if (typeof id !== 'string') return undefined;
      const hit = rows.get(id);
      return hit ? { id: hit.id, kind: hit.kind, body: structuredClone(hit.body) } : undefined;
    },
    rows: () =>
      [...rows.values()]
        .sort((a, b) => a.at - b.at)
        .map((row) => ({ id: row.id, kind: row.kind, body: structuredClone(row.body) })),
    applied: (id: string) => (typeof id === 'string' ? applied.has(id) : false),
    path: file,
  };
}

/** Load a JSONL journal, truncating a torn final line; corrupt middle lines throw. */
export function readJsonlJournal<T>(file: string, parseLine: (slice: Buffer) => T): T[] {
  const path = requirePath(file, 'file');
  if (typeof parseLine !== 'function') throw new TypeError('parseLine must be a function');
  if (!existsSync(path)) return [];
  const buf = readFileSync(path);
  if (buf.length === 0) return [];

  const out: T[] = [];
  let start = 0;
  let validEnd = 0;
  while (start < buf.length) {
    const newline = buf.indexOf(0x0a, start);
    if (newline === -1) break;
    let end = newline;
    if (end > start && buf[end - 1] === 0x0d) end -= 1;
    const slice = buf.subarray(start, end);
    start = newline + 1;
    if (slice.length === 0) {
      validEnd = start;
      continue;
    }
    out.push(parseLine(slice));
    validEnd = start;
  }
  if (validEnd < buf.length) truncateJsonlFile(path, validEnd);
  return out;
}

function requirePath(value: unknown, name: string): string {
  if (typeof value !== 'string' || value.includes('\0') || value.trim() === '') {
    throw new TypeError(`${name} must be a non-empty string without NUL`);
  }
  return value.trim();
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null) return false;
  try {
    const proto = Object.getPrototypeOf(value);
    return proto === Object.prototype || proto === null;
  } catch {
    return false;
  }
}

function readOwn(record: object, key: string): OwnRead {
  try {
    if (!Object.hasOwn(record, key)) return { present: false, value: undefined, threw: false };
  } catch {
    return { present: false, value: undefined, threw: true };
  }
  try {
    return { present: true, value: (record as Record<string, unknown>)[key], threw: false };
  } catch {
    return { present: true, value: undefined, threw: true };
  }
}

function safeGet(record: object, key: string): unknown {
  try {
    return (record as Record<string, unknown>)[key];
  } catch {
    return THREW;
  }
}

function invoke(fn: () => unknown): unknown {
  try {
    return fn();
  } catch {
    return THREW;
  }
}

function isInstance(err: unknown, ctor: new (...args: never[]) => Error): boolean {
  try {
    return err instanceof ctor;
  } catch {
    return false;
  }
}

function describe(value: unknown): string {
  try {
    if (typeof value === 'string') return value;
    if (typeof value === 'symbol') {
      try {
        return symbolToString.call(value);
      } catch {
        return 'Symbol()';
      }
    }
    if (value == null || typeof value === 'number' || typeof value === 'boolean' || typeof value === 'bigint') {
      return String(value);
    }
    if (typeof value === 'function') return '[function]';
    return objectToString.call(value);
  } catch {
    return 'unknown';
  }
}

function ownString(record: object, key: string, label: string): string {
  const read = readOwn(record, key);
  if (read.threw || !isNonEmptyString(read.value)) throw new TypeError(`${label} must be a non-empty string`);
  return read.value;
}

function ownObject(record: object, key: string, label: string): Record<string, unknown> {
  const read = readOwn(record, key);
  if (read.threw || !isPlainObject(read.value)) throw new TypeError(`${label} must be a plain object`);
  return read.value;
}

function ownFinite(record: object, key: string, label: string): number {
  const read = readOwn(record, key);
  if (read.threw || !isFiniteNumber(read.value)) throw new TypeError(`${label} must be a finite number`);
  return read.value;
}

function cloneRecord(value: Record<string, unknown>): Record<string, unknown> {
  try {
    const cloned = structuredClone(value);
    if (!isPlainObject(cloned)) throw new TypeError('body must be a plain object');
    return cloned;
  } catch (err) {
    if (isInstance(err, TypeError)) throw err;
    throw new TypeError('body must be a plain object');
  }
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

function parseInboxLine(slice: Buffer): Line {
  let raw: unknown;
  try {
    raw = JSON.parse(slice.toString('utf8'));
  } catch (err) {
    if (isInstance(err, SyntaxError) || isInstance(err, TypeError)) throw err;
    throw new TypeError('inbox record must be valid JSON');
  }
  if (!isPlainObject(raw)) throw new TypeError('inbox record must be a plain object');
  const type = readOwn(raw, 'type');
  if (!type.threw && type.value === 'row') {
    return {
      type: 'row',
      id: ownString(raw, 'id', 'inbox row id'),
      kind: ownString(raw, 'kind', 'inbox row kind'),
      body: ownObject(raw, 'body', 'inbox row body'),
      at: ownFinite(raw, 'at', 'inbox row at'),
    };
  }
  if (!type.threw && type.value === 'applied') {
    return {
      type: 'applied',
      id: ownString(raw, 'id', 'inbox applied id'),
      at: ownFinite(raw, 'at', 'inbox applied at'),
    };
  }
  throw new TypeError(`unknown inbox record type: ${type.threw ? 'unreadable' : describe(type.value)}`);
}

function truncateJsonlFile(file: string, length: number) {
  const fd = openSync(file, 'r+');
  try {
    ftruncateSync(fd, length);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}
