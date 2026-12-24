/** Pure directive schema registry and parser/validation helpers for supervisor sessions. */
import { oneLine, redactSecrets } from './redact.ts';
import type { ChildSpec } from './split.ts';

export const MEMORY_NOTE_MAX_CHARS = 500;

export function cleanMemoryNote(text: string, max = MEMORY_NOTE_MAX_CHARS): string {
  if (typeof text !== 'string') return '';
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

export const DIRECTIVES = {
  advance: {
    shape: '{"type":"advance"}',
    summary: 'run one lane cycle (claim, check, review, merge)',
  },
  hold: {
    shape: '{"type":"hold","reason":"..."}',
    summary: 'do not run a lane cycle this turn',
  },
  unblock: {
    shape: '{"type":"unblock","issue":123,"project":"owner__repo","reply":"...","by":"self|owner"}',
    summary: 'resume lane; "by":"self" for retry/rerun, else owner',
  },
  block: {
    shape: '{"type":"block","issue":123,"project":"owner__repo","reply":"...","by":"owner"}',
    summary: 'keep lane parked and mirror ss:blocked',
  },
  split: {
    shape: '{"type":"split","issue":123,"project":"owner__repo","children":[{"title":"...","body":"...","files":["path"],"acceptance":"..."}]}',
    summary: 'split parent issue into ss:go child issues',
  },
  create: {
    shape: '{"type":"create","project":"owner__repo","title":"...","body":"...","files":["path"],"acceptance":"..."}',
    summary: 'create standalone ss:go feature or bug issue',
  },
  promote: {
    shape: '{"type":"promote","issue":123,"project":"owner__repo"}',
    summary: 'add ss:go to an existing open feature issue',
  },
  close: {
    shape: '{"type":"close","issue":123,"project":"owner__repo","reason":"..."}',
    summary: 'comment reason and close superseded/completed open issue',
  },
  remember: {
    shape: '{"type":"remember","note":"..."}',
    summary: 'persist durable note to memory.md across sessions',
  },
  replace_memory: {
    shape: '{"type":"replace_memory","notes":["..."]}',
    summary: 'rewrite memory.md with a cleaned list of notes',
  },
  upgrade: {
    shape: '{"type":"upgrade","sha":"<commit>","checkout":"<repo>"}',
    summary: 'install pin after pinAfterMerge merge when idle',
  },
  restart: {
    shape: '{"type":"restart"}',
    summary: 'exit wrapper so launchd starts the new pin',
  },
} as const satisfies Record<SupervisorAction['type'], DirectiveMeta>;

export function parseSupervisorDirectives(text: string): SupervisorAction[] {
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

    const record = parsed && typeof parsed === 'object' ? parsed as { actions?: unknown } : null;
    const raw = Array.isArray(parsed) ? parsed : record && Array.isArray(record.actions) ? record.actions : null;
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
  if (!item || typeof item !== 'object' || Array.isArray(item)) return null;
  const row = item as Record<string, unknown>;
  if (typeof row.type !== 'string' || !Object.hasOwn(DIRECTIVES, row.type)) return null;
  if (row.type === 'advance') return { type: 'advance' };
  if (row.type === 'restart') return { type: 'restart' };
  if (row.type === 'hold') {
    const reason = typeof row.reason === 'string' ? oneLine(row.reason, 240) : '';
    return reason ? { type: 'hold', reason } : { type: 'hold' };
  }
  const project = optionalTrimmedString(row.project);
  const slug = optionalTrimmedString(row.slug);
  const projectScope = {
    ...(project ? { project } : {}),
    ...(slug ? { slug } : {}),
  };
  if (row.type === 'unblock' || row.type === 'block') {
    const issue = positiveInt(row.issue);
    if (issue == null) return null;
    const reply = typeof row.reply === 'string' && row.reply.trim() ? oneLine(row.reply, 500) : row.type;
    const by = typeof row.by === 'string' && row.by.trim() ? oneLine(row.by, 80) : 'owner';
    return {
      type: row.type,
      issue,
      reply,
      by,
      ...projectScope,
    };
  }
  if (row.type === 'promote') {
    const issue = positiveInt(row.issue);
    if (issue == null) return null;
    return {
      type: 'promote',
      issue,
      ...projectScope,
    };
  }
  if (row.type === 'close') {
    const issue = positiveInt(row.issue);
    const reason = typeof row.reason === 'string' && row.reason.trim() ? oneLine(row.reason, 500) : '';
    if (issue == null || !reason) return null;
    return {
      type: 'close',
      issue,
      reason,
      ...projectScope,
    };
  }
  if (row.type === 'create') {
    const spec = normalizeIssueSpec(row);
    if (!spec) return null;
    return {
      type: 'create',
      ...spec,
      ...projectScope,
    };
  }
  if (row.type === 'remember') {
    const note = typeof row.note === 'string' && row.note.trim() ? cleanMemoryNote(row.note) : '';
    if (!note) return null;
    return { type: 'remember', note };
  }
  if (row.type === 'replace_memory') {
    if (!Array.isArray(row.notes)) return null;
    const notes: string[] = [];
    for (const entry of row.notes) {
      if (typeof entry !== 'string') continue;
      const cleaned = cleanMemoryNote(entry);
      if (cleaned) notes.push(cleaned);
    }
    return { type: 'replace_memory', notes };
  }
  if (row.type === 'split') {
    const issue = positiveInt(row.issue);
    if (issue == null || !Array.isArray(row.children)) return null;
    const children: ChildSpec[] = [];
    for (const entry of row.children) {
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
      const spec = normalizeIssueSpec(entry as Record<string, unknown>);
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
  if (row.type === 'upgrade') {
    if (typeof row.sha !== 'string' || /[\r\n\0]/.test(row.sha)) return null;
    const sha = trimHorizontal(row.sha);
    if (!/^[0-9a-f]{7,64}$/i.test(sha)) return null;
    const checkout = optionalTrimmedString(row.checkout);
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
  const entries = Array.isArray(files)
    ? files.filter((file): file is string => typeof file === 'string')
    : typeof files === 'string'
      ? files.split(',')
      : [];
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

function normalizeIssueSpec(row: Record<string, unknown>): ChildSpec | null {
  const title = typeof row.title === 'string' ? oneLine(row.title, 200) : '';
  const body = typeof row.body === 'string' ? row.body.trim() : '';
  const rawAcceptance = typeof row.acceptance === 'string' ? collapseWhitespace(row.acceptance) : '';
  const acceptance = rawAcceptance || undefined;
  if (!title || (!body && !acceptance)) return null;
  const files = normalizeFiles(row.files);
  return { title, body, files, ...(acceptance ? { acceptance } : {}) };
}

function positiveInt(value: unknown): number | null {
  const n = typeof value === 'number' ? value : typeof value === 'string' && /^\d+$/.test(value) ? Number(value) : NaN;
  if (!Number.isSafeInteger(n) || n <= 0) return null;
  return n;
}
