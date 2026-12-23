import { clipRedacted, oneLine } from '../redact.ts';
import { detectWorktreeMutation } from '../safety.ts';
import type { CheckCard, LaneForge, LaneGit } from './types.ts';

export { detectWorktreeMutation };

export async function snapshotWorktreeStatus(git: LaneGit, worktree: string): Promise<string[]> {
  if (git.porcelainStatus) {
    return git.porcelainStatus(worktree);
  }
  if (git.status) {
    return (await git.status(worktree)).dirty;
  }
  return [];
}

export const MAX_CI_RERUNS = 3;

/** Exact name, or GitHub Actions matrix suffix (`check` ↔ `check (ubuntu-latest)`). */
export function matchesRequiredCheck(checkName: string, required: string): boolean {
  if (typeof checkName !== 'string' || typeof required !== 'string') return false;
  const trimmed = required.trim();
  if (!trimmed) return false;
  return checkName === trimmed || checkName.startsWith(`${trimmed} (`);
}

/** True when GitHub cancelled or failed a job before a hosted runner picked it up (empty runner name / 0 steps). */
export function isUnassignedCancelled(check: CheckCard): boolean {
  if (check.status !== 'completed') return false;
  if (check.conclusion !== 'cancelled' && check.conclusion !== 'failure') return false;
  const runnerName = typeof check.runnerName === 'string' ? check.runnerName.trim() : check.runnerName;
  if (runnerName && runnerName.length > 0) return false;
  if (check.stepsCount != null && check.stepsCount > 0) return false;
  return runnerName === '' || runnerName === null || check.stepsCount === 0;
}

export function checksPhase(checks: CheckCard[], required: readonly string[]): 'pending' | 'red' | 'green' {
  const activeRequired = Array.isArray(required)
    ? required.filter((name): name is string => typeof name === 'string' && name.trim().length > 0)
    : [];
  if (!activeRequired.length) return 'green';
  const checkList = Array.isArray(checks) ? checks : [];
  let pending = false;
  for (const name of activeRequired) {
    const hits = checkList.filter((check) => matchesRequiredCheck(check.name, name));
    if (!hits.length) {
      pending = true;
      continue;
    }
    if (hits.some((check) => check.status === 'completed' && check.conclusion !== 'success' && !isUnassignedCancelled(check))) {
      return 'red';
    }
    if (hits.some((check) => check.status !== 'completed' || isUnassignedCancelled(check))) {
      pending = true;
    }
  }
  return pending ? 'pending' : 'green';
}

export async function describeFailedChecks(
  checks: CheckCard[],
  required: readonly string[],
  forge: LaneForge,
): Promise<{ summary: string; brief: string }> {
  const activeRequired = Array.isArray(required)
    ? required.filter((name): name is string => typeof name === 'string' && name.trim().length > 0)
    : [];
  const checkList = Array.isArray(checks) ? checks : [];
  const failing = checkList.filter((check) =>
    activeRequired.some((req) => matchesRequiredCheck(check.name, req))
    && check.status === 'completed'
    && check.conclusion !== 'success'
    && !isUnassignedCancelled(check),
  );
  if (!failing.length) return { summary: 'required CI failed', brief: 'required CI failed' };
  const entries: string[] = [];
  let firstExcerpt = '';
  for (const check of failing) {
    let excerpt = '';
    const runId = typeof check.runId === 'string' ? check.runId.trim() : '';
    if (runId) {
      try {
        excerpt = clipRedacted(await forge.failedLog(runId));
      } catch {
        excerpt = '';
      }
    }
    if (excerpt && !firstExcerpt) firstExcerpt = excerpt;
    const label = `${check.name} (${check.conclusion ?? 'failed'})`;
    entries.push(excerpt ? `Check ${label}:\n${excerpt}` : `Check ${label}`);
  }
  const names = failing.map((check) => check.name).join(', ');
  const brief = firstExcerpt ? `${names}: ${oneLine(firstExcerpt, 160)}` : names;
  return { summary: entries.join('\n\n'), brief };
}

export const MAX_REVIEW_DIFF_BYTES = 100 * 1024;

function stripCr(line: string): string {
  return line.endsWith('\r') ? line.slice(0, -1) : line;
}

function isDeletedFileBlock(block: string): boolean {
  for (const rawLine of block.split(/\r?\n/)) {
    const line = stripCr(rawLine);
    if (line.startsWith('@@ ')) break;
    if (line.startsWith('deleted file mode ') || line === '+++ /dev/null') return true;
  }
  return false;
}

function summarizeDeletedFileBlock(block: string): string {
  const lines = block.split(/\r?\n/);
  const header = stripCr(lines[0] ?? '');
  let inHunk = false;
  let deletedLines = 0;
  for (let i = 1; i < lines.length; i += 1) {
    const line = stripCr(lines[i]);
    if (line.startsWith('@@ ')) {
      inHunk = true;
      continue;
    }
    if (inHunk && line.startsWith('-')) {
      deletedLines += 1;
    }
  }
  return `${header}\n[deleted file hunk collapsed (${deletedLines} deleted lines); inspect in worktree via \`git diff\`]\n`;
}

function unquoteGitPath(escaped: string): string {
  const simple: Record<string, number> = {
    a: 0x07,
    b: 0x08,
    t: 0x09,
    n: 0x0a,
    v: 0x0b,
    f: 0x0c,
    r: 0x0d,
    '"': 0x22,
    '\\': 0x5c,
  };
  const bytes: number[] = [];
  for (let i = 0; i < escaped.length; ) {
    const cp = escaped.codePointAt(i)!;
    const ch = String.fromCodePoint(cp);
    const step = ch.length;
    if (ch !== '\\' || i + step >= escaped.length) {
      bytes.push(...Buffer.from(ch, 'utf8'));
      i += step;
      continue;
    }
    const next = escaped[i + step];
    if (next >= '0' && next <= '7') {
      const oct = escaped.slice(i + step, i + step + 3);
      if (/^[0-7]{3}$/.test(oct)) {
        bytes.push(parseInt(oct, 8));
        i += step + 3;
        continue;
      }
    }
    if (Object.hasOwn(simple, next)) {
      bytes.push(simple[next]);
      i += step + 1;
    } else {
      bytes.push(...Buffer.from(ch, 'utf8'));
      i += step;
    }
  }
  return Buffer.from(bytes).toString('utf8');
}

function readQuotedToken(text: string, start: number): { value: string; end: number } | null {
  if (text[start] !== '"') return null;
  let i = start + 1;
  while (i < text.length) {
    if (text[i] === '\\') {
      i += 2;
      continue;
    }
    if (text[i] === '"') {
      return { value: unquoteGitPath(text.slice(start + 1, i)), end: i + 1 };
    }
    i += 1;
  }
  return null;
}

function extractDiffStatFile(headerLine: string | undefined): string {
  const line = headerLine !== undefined ? stripCr(headerLine) : undefined;
  if (!line?.startsWith('diff --git ')) return 'unknown';
  const rest = line.slice('diff --git '.length);
  if (rest.startsWith('"')) {
    const first = readQuotedToken(rest, 0);
    if (!first || rest[first.end] !== ' ') return 'unknown';
    const secondStart = first.end + 1;
    if (rest[secondStart] === '"') {
      const second = readQuotedToken(rest, secondStart);
      if (!second || second.end !== rest.length) return 'unknown';
      return second.value.startsWith('b/') ? second.value.slice(2) : 'unknown';
    }
    return rest.slice(secondStart).startsWith('b/') ? rest.slice(secondStart + 2) : 'unknown';
  }
  const quoteIdx = rest.indexOf(' "b/');
  if (quoteIdx !== -1 && rest.startsWith('a/')) {
    const second = readQuotedToken(rest, quoteIdx + 1);
    if (second && second.end === rest.length) {
      return second.value.startsWith('b/') ? second.value.slice(2) : 'unknown';
    }
  }
  const unquoted = rest.match(/^a\/(.+?) b\/(.+)$/);
  return unquoted ? unquoted[2] : 'unknown';
}

export function summarizeDiffStat(diff: string): string {
  if (!diff.trim()) return '0 files changed';
  const blocks = diff.split(/(?=^diff --git )/m).filter((b) => b.startsWith('diff --git '));
  if (!blocks.length) return '0 files changed';
  const stats: Array<{ file: string; adds: number; dels: number; binary: boolean }> = [];
  let totalAdds = 0;
  let totalDels = 0;
  for (const block of blocks) {
    const lines = block.split(/\r?\n/);
    const file = extractDiffStatFile(lines[0]);
    let adds = 0;
    let dels = 0;
    let binary = false;
    let inHunk = false;
    for (let i = 1; i < lines.length; i += 1) {
      const line = stripCr(lines[i]);
      if (line.startsWith('@@ ')) {
        inHunk = true;
        continue;
      }
      if (!inHunk) {
        if (line.startsWith('Binary files ') || line === 'GIT binary patch') {
          binary = true;
        }
        continue;
      }
      if (line.startsWith('+')) adds += 1;
      else if (line.startsWith('-')) dels += 1;
    }
    totalAdds += adds;
    totalDels += dels;
    stats.push({ file, adds, dels, binary });
  }
  const maxFiles = 10;
  const shown = stats.slice(0, maxFiles).map((s) =>
    s.binary ? ` ${s.file} | Bin` : ` ${s.file} | ${s.adds + s.dels} (+${s.adds}/-${s.dels})`,
  );
  if (stats.length > maxFiles) shown.push(` ... (${stats.length - maxFiles} more files)`);
  const summary = ` ${stats.length} file${stats.length === 1 ? '' : 's'} changed, ${totalAdds} insertions(+), ${totalDels} deletions(-)`;
  return [...shown, summary].join('\n');
}

/**
 * Bound a PR diff for inline inclusion in the reviewer prompt so the spawned
 * harness CLI stays well below ARG_MAX. Collapses deleted-file hunks first and
 * truncates any remaining excess with a clear note pointing to `git diff`.
 */
export function boundReviewDiff(diff: string, maxBytes = MAX_REVIEW_DIFF_BYTES): string {
  const effectiveMax = Number.isFinite(maxBytes) ? maxBytes : MAX_REVIEW_DIFF_BYTES;
  if (effectiveMax <= 0) return '';
  const limit = Math.floor(effectiveMax);
  if (limit <= 0) return '';

  const originalBytes = Buffer.byteLength(diff, 'utf8');
  if (originalBytes <= limit) return diff;

  const blocks = diff.split(/(?=^diff --git )/m);
  let collapsed = false;
  const processed = blocks.map((block) => {
    if (block && isDeletedFileBlock(block)) {
      collapsed = true;
      return summarizeDeletedFileBlock(block);
    }
    return block;
  }).join('');

  if (Buffer.byteLength(processed, 'utf8') <= limit) {
    if (!collapsed) return processed;
    const note = `\n[note: deleted-file hunks were collapsed to keep the prompt bounded; inspect the full diff in the worktree via \`git diff\`]\n`;
    if (Buffer.byteLength(processed + note, 'utf8') <= limit) {
      return processed + note;
    }
    return processed;
  }

  const note = `\n\n[diff truncated: ${originalBytes} bytes exceeded ${limit} byte inline limit. Inspect the full diff in the worktree via \`git diff\`.]\n`;
  const noteBytes = Buffer.byteLength(note, 'utf8');
  const budget = Math.max(0, limit - noteBytes);
  if (budget === 0) {
    return note.slice(0, limit);
  }

  let lo = 0;
  let hi = Math.min(processed.length, budget);
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (Buffer.byteLength(processed.slice(0, mid), 'utf8') <= budget) {
      lo = mid;
    } else {
      hi = mid - 1;
    }
  }
  if (lo > 0 && lo < processed.length) {
    const prev = processed.charCodeAt(lo - 1);
    const next = processed.charCodeAt(lo);
    if (prev >= 0xd800 && prev <= 0xdbff && next >= 0xdc00 && next <= 0xdfff) {
      lo -= 1;
    }
  }
  let head = processed.slice(0, lo);
  const lastNewline = head.lastIndexOf('\n');
  if (lastNewline > 0) {
    head = head.slice(0, lastNewline);
  }
  return head + note;
}
