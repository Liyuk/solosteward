/** Pure directive schema registry and parser/validation helpers for supervisor sessions. */
import { oneLine, redactSecrets } from './redact.ts';
import type { ChildSpec } from './split.ts';

export const MEMORY_NOTE_MAX_CHARS = 500;

export function cleanMemoryNote(text: unknown, max: unknown = MEMORY_NOTE_MAX_CHARS): string {
  if (typeof text !== 'string') return '';
  if (typeof max !== 'number') return '';
  if (!Number.isFinite(max) || max <= 0) return '';
  const limit = Math.floor(max);
  if (limit <= 0) return '';
  const clean = redactSecrets(text).replace(/\s+/g, ' ').trim();
  if (clean.length <= limit) return clean;
  let end = limit;
  const lastCode = clean.charCodeAt(end - 1);
  if (lastCode >= 0xd800 && lastCode <= 0xdbff) {
    end -= 1;
  }
  return clean.slice(0, end).trimEnd();
}

export type SupervisorAction =
  | { type: 'advance' }
  | { type: 'hold'; reason?: string }
  | { type: 'unblock'; issue: number; project?: string; slug?: string; reply: string; by: string }
  | { type: 'block'; issue: number; project?: string; slug?: string; reply: string; by: string }
  | { type: 'create'; title: string; body: string; files: string[]; acceptance?: string; project?: string; slug?: string }
  | { type: 'split'; issue: number; project?: string; slug?: string; children: ChildSpec[] }
  | { type: 'promote'; issue: number; project?: string; slug?: string }
  | { type: 'close'; issue: number; project?: string; slug?: string; reason: string }
  | { type: 'remember'; note: string }
  | { type: 'replace_memory'; notes: string[] }
  | { type: 'upgrade'; sha: string; checkout?: string }
  | { type: 'restart' };

export type DirectiveMeta = {
  shape: string;
  summary: string;
};

function frozenMeta(shape: string, summary: string): DirectiveMeta {
  const entry: DirectiveMeta = Object.assign(Object.create(null), { shape, summary });
  return Object.freeze(entry);
}

const DIRECTIVE_TABLE = {
  advance: frozenMeta(
    '{"type":"advance"}',
    'run one lane cycle (claim, check, review, merge)',
  ),
  hold: frozenMeta(
    '{"type":"hold","reason":"..."}',
    'do not run a lane cycle this turn',
  ),
  unblock: frozenMeta(
    '{"type":"unblock","issue":123,"project":"owner__repo","reply":"...","by":"self|owner"}',
    'resume lane; "by":"self" for retry/rerun, else owner',
  ),
  block: frozenMeta(
    '{"type":"block","issue":123,"project":"owner__repo","reply":"...","by":"owner"}',
    'keep lane parked and mirror ss:blocked',
  ),
  split: frozenMeta(
    '{"type":"split","issue":123,"project":"owner__repo","children":[{"title":"...","body":"...","files":["path"],"acceptance":"..."}]}',
    'split parent issue into ss:go child issues',
  ),
  create: frozenMeta(
    '{"type":"create","project":"owner__repo","title":"...","body":"...","files":["path"],"acceptance":"..."}',
    'create standalone ss:go feature or bug issue',
  ),
  promote: frozenMeta(
    '{"type":"promote","issue":123,"project":"owner__repo"}',
    'add ss:go to an existing open feature issue',
  ),
  close: frozenMeta(
    '{"type":"close","issue":123,"project":"owner__repo","reason":"..."}',
    'comment reason and close superseded/completed open issue',
  ),
  remember: frozenMeta(
    '{"type":"remember","note":"..."}',
    'persist durable note to memory.md across sessions',
  ),
  replace_memory: frozenMeta(
    '{"type":"replace_memory","notes":["..."]}',
    'rewrite memory.md with a cleaned list of notes',
  ),
  upgrade: frozenMeta(
    '{"type":"upgrade","sha":"<commit>","checkout":"<repo>"}',
    'install pin after pinAfterMerge merge when idle',
  ),
  restart: frozenMeta(
    '{"type":"restart"}',
    'exit wrapper so launchd starts the new pin',
  ),
} as const satisfies Record<SupervisorAction['type'], DirectiveMeta>;

/** Deeply frozen null-prototype map so callers cannot mutate entries or match Object.prototype keys. */
export const DIRECTIVES: typeof DIRECTIVE_TABLE = Object.freeze(
  Object.assign(Object.create(null), DIRECTIVE_TABLE),
);

/** Object.prototype or null prototype. Arrays, Date, Map, and class instances are not plain. */
function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  try {
    const proto = Object.getPrototypeOf(value);
    return proto === Object.prototype || proto === null;
  } catch {
    return false;
  }
}

/** Own-property read. Inherited keys and throwing getters are missing fields, never an unhandled TypeError. */
function readOwn(record: object, key: string): unknown {
  try {
    if (!Object.hasOwn(record, key)) return undefined;
    return (record as Record<string, unknown>)[key];
  } catch {
    return undefined;
  }
}

export function parseSupervisorDirectives(text: unknown): SupervisorAction[] {
  if (typeof text !== 'string') return [];
  const openFence = /```(?:solosteward|roundtable)-directives\s*/g;
  let lastActions: SupervisorAction[] | null = null;
  let minIndex = 0;

  for (const match of text.matchAll(openFence)) {
    const matchIndex = match.index ?? 0;
    if (matchIndex < minIndex) continue;

    const contentStart = matchIndex + match[0].length;
    const closeIndex = findClosingFence(text, contentStart);
    if (closeIndex < 0) continue;

    let parsed: unknown;
    try {
      parsed = JSON.parse(text.slice(contentStart, closeIndex));
    } catch {
      continue;
    }

    const raw = actionList(parsed);
    if (!raw) continue;

    const actions: SupervisorAction[] = [];
    for (const item of raw) {
      const action = normalizeAction(item);
      if (action) actions.push(action);
    }
    lastActions = actions;
    minIndex = closeIndex + 3;
  }

  return lastActions ?? [];
}

function actionList(parsed: unknown): unknown[] | null {
  if (Array.isArray(parsed)) return parsed;
  if (!isPlainObject(parsed) || !Object.hasOwn(parsed, 'actions')) return null;
  const actions = readOwn(parsed, 'actions');
  return Array.isArray(actions) ? actions : null;
}

function findClosingFence(text: string, start: number): number {
  let inString = false;
  let escaped = false;
  for (let i = start; i < text.length; i += 1) {
    const ch = text[i];
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
      continue;
    }
    if (text.startsWith('```', i)) {
      return i;
    }
  }
  return -1;
}

function optionalTrimmedString(value: unknown): string | undefined {
  if (typeof value !== 'string' || /[\r\n\0]/.test(value)) return undefined;
  const trimmed = value.trim();
  return trimmed ? trimmed : undefined;
}

function normalizeAction(item: unknown): SupervisorAction | null {
  if (!isPlainObject(item)) return null;
  const type = readOwn(item, 'type');
  if (typeof type !== 'string' || !Object.hasOwn(DIRECTIVES, type)) return null;
  if (type === 'advance') return { type: 'advance' };
  if (type === 'restart') return { type: 'restart' };
  if (type === 'hold') {
    const reasonValue = readOwn(item, 'reason');
    const reason = typeof reasonValue === 'string' ? oneLine(reasonValue, 240) : '';
    return reason ? { type: 'hold', reason } : { type: 'hold' };
  }
  const project = optionalTrimmedString(readOwn(item, 'project'));
  const slug = optionalTrimmedString(readOwn(item, 'slug'));
  const projectScope = {
    ...(project ? { project } : {}),
    ...(slug ? { slug } : {}),
  };
  if (type === 'unblock' || type === 'block') {
    const issue = positiveInt(readOwn(item, 'issue'));
    if (issue == null) return null;
    const replyValue = readOwn(item, 'reply');
    const byValue = readOwn(item, 'by');
    const reply = typeof replyValue === 'string' && replyValue.trim() ? oneLine(replyValue, 500) : type;
    const by = typeof byValue === 'string' && byValue.trim() ? oneLine(byValue, 80) : 'owner';
    return {
      type,
      issue,
      reply,
      by,
      ...projectScope,
    };
  }
  if (type === 'promote') {
    const issue = positiveInt(readOwn(item, 'issue'));
    if (issue == null) return null;
    return {
      type: 'promote',
      issue,
      ...projectScope,
    };
  }
  if (type === 'close') {
    const issue = positiveInt(readOwn(item, 'issue'));
    const reasonValue = readOwn(item, 'reason');
    const reason = typeof reasonValue === 'string' && reasonValue.trim() ? oneLine(reasonValue, 500) : '';
    if (issue == null || !reason) return null;
    return {
      type: 'close',
      issue,
      reason,
      ...projectScope,
    };
  }
  if (type === 'create') {
    const spec = normalizeIssueSpec(item);
    if (!spec) return null;
    return {
      type: 'create',
      ...spec,
      ...projectScope,
    };
  }
  if (type === 'remember') {
    const noteValue = readOwn(item, 'note');
    const note = typeof noteValue === 'string' && noteValue.trim() ? cleanMemoryNote(noteValue) : '';
    if (!note) return null;
    return { type: 'remember', note };
  }
  if (type === 'replace_memory') {
    const notesValue = readOwn(item, 'notes');
    if (!Array.isArray(notesValue)) return null;
    const notes: string[] = [];
    for (const entry of notesValue) {
      if (typeof entry !== 'string') continue;
      const cleaned = cleanMemoryNote(entry);
      if (cleaned) notes.push(cleaned);
    }
    return { type: 'replace_memory', notes };
  }
  if (type === 'split') {
    const issue = positiveInt(readOwn(item, 'issue'));
    const childrenValue = readOwn(item, 'children');
    if (issue == null || !Array.isArray(childrenValue)) return null;
    const children: ChildSpec[] = [];
    for (const entry of childrenValue) {
      const spec = normalizeIssueSpec(entry);
      if (spec) children.push(spec);
    }
    if (!children.length) return null;
    return {
      type: 'split',
      issue,
      children,
      ...projectScope,
    };
  }
  if (type === 'upgrade') {
    const shaValue = readOwn(item, 'sha');
    if (typeof shaValue !== 'string' || /[\r\n\0]/.test(shaValue)) return null;
    const sha = trimHorizontal(shaValue);
    if (!/^[0-9a-f]{7,64}$/i.test(sha)) return null;
    const checkout = optionalTrimmedString(readOwn(item, 'checkout'));
    return {
      type: 'upgrade',
      sha,
      ...(checkout ? { checkout } : {}),
    };
  }
  return null;
}

function collapseWhitespace(value: string): string {
  return value.replace(/\s+/g, ' ').trim();
}

function trimHorizontal(value: string): string {
  return value.replace(/^[\t \u00A0\u1680\u2000-\u200A\u202F\u205F\u3000]+|[\t \u00A0\u1680\u2000-\u200A\u202F\u205F\u3000]+$/g, '');
}

function normalizeFiles(files: unknown): string[] {
  if (typeof files !== 'string' && !Array.isArray(files)) return [];
  const entries = Array.isArray(files)
    ? files.filter((file): file is string => typeof file === 'string')
    : files.split(',');
  const normalized: string[] = [];
  const seen = new Set<string>();
  for (const entry of entries) {
    if (entry.includes('\0')) continue;
    const file = collapseWhitespace(entry);
    if (!file || seen.has(file)) continue;
    seen.add(file);
    normalized.push(file);
  }
  return normalized.slice(0, 8);
}

function normalizeIssueSpec(row: unknown): ChildSpec | null {
  if (!isPlainObject(row)) return null;
  const titleValue = readOwn(row, 'title');
  const bodyValue = readOwn(row, 'body');
  const acceptanceValue = readOwn(row, 'acceptance');
  const title = typeof titleValue === 'string' ? oneLine(titleValue, 200) : '';
  const body = typeof bodyValue === 'string' ? bodyValue.trim() : '';
  const rawAcceptance = typeof acceptanceValue === 'string' ? collapseWhitespace(acceptanceValue) : '';
  const acceptance = rawAcceptance || undefined;
  if (!title || (!body && !acceptance)) return null;
  const files = normalizeFiles(readOwn(row, 'files'));
  return { title, body, files, ...(acceptance ? { acceptance } : {}) };
}

function positiveInt(value: unknown): number | null {
  if (typeof value === 'symbol' || (value !== null && typeof value === 'object')) return null;
  const n = typeof value === 'number' ? value : typeof value === 'string' && /^\d+$/.test(value) ? Number(value) : NaN;
  if (!Number.isSafeInteger(n) || n <= 0) return null;
  return n;
}
