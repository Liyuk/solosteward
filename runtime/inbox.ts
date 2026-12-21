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

export function inboxPath(root: string, stateDir = defaultStateDir(root)): string {
  return join(stateDir, INBOX_FILE);
}

export function defaultStateDir(root: string): string {
  return join(root, STATE_DIR);
}

export function hasActiveClaim(
  inbox: Pick<ReturnType<typeof openInbox>, 'rows' | 'applied'>,
): boolean {
  return inbox.rows().some((row) => row.kind === 'claim' && !inbox.applied(row.id));
}

type Line =
  | { type: 'row'; id: string; kind: string; body: Record<string, unknown>; at: number }
  | { type: 'applied'; id: string; at: number };

export type InboxHandle = ReturnType<typeof openInbox>;

export function openInbox(root: string, { stateDir = defaultStateDir(root) } = {}) {
  const file = inboxPath(root, stateDir);
  const rows = new Map<string, StoredRow>();
  const applied = new Set<string>();

  for (const line of readJsonlJournal(file, parseInboxLine)) {
    if (line.type === 'row') {
      rows.set(line.id, { id: line.id, kind: line.kind, body: line.body, at: line.at });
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
    if (typeof row.id !== 'string' || row.id.length === 0) {
      throw new TypeError('id must be a non-empty string');
    }
    if (typeof row.kind !== 'string' || row.kind.length === 0) {
      throw new TypeError('kind must be a non-empty string');
    }
    if (typeof row.body !== 'object' || row.body === null || Array.isArray(row.body)) {
      throw new TypeError('body must be a plain object');
    }
    if (rows.has(row.id)) return false;
    const stored: StoredRow = { id: row.id, kind: row.kind, body: row.body, at: Date.now() };
    appendLine({ type: 'row', ...stored });
    rows.set(stored.id, stored);
    return true;
  };

  const markApplied = (id: string) => {
    if (applied.has(id)) return;
    appendLine({ type: 'applied', id, at: Date.now() });
    applied.add(id);
  };

  const replay = async (effect: (row: InboxRow) => void | Promise<void>) => {
    const pending = [...rows.values()]
      .filter((row) => !applied.has(row.id))
      .sort((a, b) => a.at - b.at);
    for (const row of pending) {
      await effect({ id: row.id, kind: row.kind, body: row.body });
      markApplied(row.id);
    }
  };

  return {
    append,
    replay,
    markApplied,
    row: (id: string) => {
      const hit = rows.get(id);
      return hit ? { id: hit.id, kind: hit.kind, body: hit.body } : undefined;
    },
    rows: () =>
      [...rows.values()]
        .sort((a, b) => a.at - b.at)
        .map((row) => ({ id: row.id, kind: row.kind, body: row.body })),
    applied: (id: string) => applied.has(id),
    path: file,
  };
}

/** Load a JSONL journal, truncating a torn final line; corrupt middle lines throw. */
export function readJsonlJournal<T>(file: string, parseLine: (slice: Buffer) => T): T[] {
  if (!existsSync(file)) return [];
  const buf = readFileSync(file);
  if (buf.length === 0) return [];

  const out: T[] = [];
  let start = 0;
  let validEnd = 0;

  while (start < buf.length) {
    const newline = buf.indexOf(0x0a, start);
    if (newline === -1) break;
    const slice = buf.subarray(start, newline);
    start = newline + 1;
    if (slice.length === 0) {
      validEnd = start;
      continue;
    }
    out.push(parseLine(slice));
    validEnd = start;
  }

  if (validEnd < buf.length) {
    truncateJsonlFile(file, validEnd);
  }
  return out;
}

function parseInboxLine(slice: Buffer): Line {
  const line = JSON.parse(slice.toString('utf8')) as Line;
  if (line.type !== 'row' && line.type !== 'applied') {
    throw new TypeError(`unknown inbox record type: ${(line as { type?: string }).type}`);
  }
  return line;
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