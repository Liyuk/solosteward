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

export function inboxPath(root: string, stateDir?: string): string {
  requirePath(root, 'root');
  const dir = arguments.length < 2 ? defaultStateDir(root) : requirePath(stateDir, 'stateDir');
  return join(dir, INBOX_FILE);
}

export function defaultStateDir(root: string): string {
  return join(requirePath(root, 'root'), STATE_DIR);
}

export function hasActiveClaim(inbox: unknown): boolean {
  if (typeof inbox !== 'object' || inbox === null) return false;
  const candidate = inbox as { rows?: unknown; applied?: unknown };
  if (typeof candidate.rows !== 'function' || typeof candidate.applied !== 'function') return false;
  const listed = (candidate.rows as () => unknown)();
  if (!Array.isArray(listed)) return false;
  const applied = candidate.applied as (id: unknown) => unknown;
  return listed.some((row) => {
    if (!isPlainObject(row)) return false;
    return row.kind === 'claim' && !applied(row.id);
  });
}

type Line =
  | { type: 'row'; id: string; kind: string; body: Record<string, unknown>; at: number }
  | { type: 'applied'; id: string; at: number };

export type InboxHandle = ReturnType<typeof openInbox>;

export function openInbox(root: string, options?: { stateDir?: string }) {
  if (options !== undefined && !isPlainObject(options)) {
    throw new TypeError('options must be a plain object');
  }
  const stateDir = options?.stateDir === undefined ? defaultStateDir(root) : options.stateDir;
  const file = inboxPath(root, stateDir);
  const rows = new Map<string, StoredRow>();
  const applied = new Set<string>();

  for (const line of readJsonlJournal(file, parseInboxLine)) {
    if (line.type === 'row') {
      if (!rows.has(line.id)) {
        rows.set(line.id, { id: line.id, kind: line.kind, body: line.body, at: line.at });
      }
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
    if (!isPlainObject(row)) {
      throw new TypeError('row must be a plain object');
    }
    if (!isNonEmptyString(row.id)) {
      throw new TypeError('id must be a non-empty string');
    }
    if (!isNonEmptyString(row.kind)) {
      throw new TypeError('kind must be a non-empty string');
    }
    if (!isPlainObject(row.body)) {
      throw new TypeError('body must be a plain object');
    }
    if (rows.has(row.id)) return false;
    const stored: StoredRow = {
      id: row.id,
      kind: row.kind,
      body: structuredClone(row.body),
      at: Date.now(),
    };
    appendLine({ type: 'row', ...stored });
    rows.set(stored.id, stored);
    return true;
  };

  const markApplied = (id: string) => {
    if (!isNonEmptyString(id)) {
      throw new TypeError('id must be a non-empty string');
    }
    if (applied.has(id)) return;
    appendLine({ type: 'applied', id, at: Date.now() });
    applied.add(id);
  };

  const replay = (effect: (row: InboxRow) => void | Promise<void>): Promise<void> => {
    if (typeof effect !== 'function') {
      throw new TypeError('effect must be a function');
    }
    return replayPending(effect);
  };

  const replayPending = async (effect: (row: InboxRow) => void | Promise<void>) => {
    const pending = [...rows.values()]
      .filter((row) => !applied.has(row.id))
      .sort((a, b) => a.at - b.at);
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
      const hit = rows.get(id);
      return hit ? { id: hit.id, kind: hit.kind, body: structuredClone(hit.body) } : undefined;
    },
    rows: () =>
      [...rows.values()]
        .sort((a, b) => a.at - b.at)
        .map((row) => ({ id: row.id, kind: row.kind, body: structuredClone(row.body) })),
    applied: (id: string) => applied.has(id),
    path: file,
  };
}

/** Load a JSONL journal, truncating a torn final line; corrupt middle lines throw. */
export function readJsonlJournal<T>(file: string, parseLine: (slice: Buffer) => T): T[] {
  const path = requirePath(file, 'file');
  if (typeof parseLine !== 'function') {
    throw new TypeError('parseLine must be a function');
  }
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
    if (end > start && buf[end - 1] === 0x0d) {
      end -= 1;
    }
    const slice = buf.subarray(start, end);
    start = newline + 1;
    if (slice.length === 0) {
      validEnd = start;
      continue;
    }
    out.push(parseLine(slice));
    validEnd = start;
  }

  if (validEnd < buf.length) {
    truncateJsonlFile(path, validEnd);
  }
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
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

function parseInboxLine(slice: Buffer): Line {
  const raw: unknown = JSON.parse(slice.toString('utf8'));
  if (!isPlainObject(raw)) {
    throw new TypeError('inbox record must be a plain object');
  }
  if (raw.type === 'row') {
    if (!isNonEmptyString(raw.id)) {
      throw new TypeError('inbox row id must be a non-empty string');
    }
    if (!isNonEmptyString(raw.kind)) {
      throw new TypeError('inbox row kind must be a non-empty string');
    }
    if (!isPlainObject(raw.body)) {
      throw new TypeError('inbox row body must be a plain object');
    }
    if (!isFiniteNumber(raw.at)) {
      throw new TypeError('inbox row at must be a finite number');
    }
    return { type: 'row', id: raw.id, kind: raw.kind, body: raw.body, at: raw.at };
  }
  if (raw.type === 'applied') {
    if (!isNonEmptyString(raw.id)) {
      throw new TypeError('inbox applied id must be a non-empty string');
    }
    if (!isFiniteNumber(raw.at)) {
      throw new TypeError('inbox applied at must be a finite number');
    }
    return { type: 'applied', id: raw.id, at: raw.at };
  }
  throw new TypeError(`unknown inbox record type: ${String(raw.type)}`);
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