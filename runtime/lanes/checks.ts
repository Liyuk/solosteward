import { clipRedacted, oneLine } from '../redact.ts';
import type { CheckCard, LaneForge } from './types.ts';

export const MAX_CI_RERUNS = 3;

/** Exact name, or GitHub Actions matrix suffix (`check` ↔ `check (ubuntu-latest)`). */
export function matchesRequiredCheck(checkName: string, required: string): boolean {
  return checkName === required || checkName.startsWith(`${required} (`);
}

/** True when GitHub cancelled or failed a job before a hosted runner picked it up (empty runner name / 0 steps). */
export function isUnassignedCancelled(check: CheckCard): boolean {
  if (check.status !== 'completed') return false;
  if (check.conclusion !== 'cancelled' && check.conclusion !== 'failure') return false;
  if (check.runnerName && check.runnerName.length > 0) return false;
  if (check.stepsCount != null && check.stepsCount > 0) return false;
  return check.runnerName === '' || check.runnerName === null || check.stepsCount === 0;
}

export function checksPhase(checks: CheckCard[], required: readonly string[]): 'pending' | 'red' | 'green' {
  if (!required.length) return 'green';
  let pending = false;
  for (const name of required) {
    const hits = checks.filter((check) => matchesRequiredCheck(check.name, name));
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
  const failing = checks.filter((check) =>
    required.some((req) => matchesRequiredCheck(check.name, req))
    && check.status === 'completed'
    && check.conclusion !== 'success'
    && !isUnassignedCancelled(check),
  );
  if (!failing.length) return { summary: 'required CI failed', brief: 'required CI failed' };
  const entries: string[] = [];
  let firstExcerpt = '';
  for (const check of failing) {
    let excerpt = '';
    if (check.runId) {
      try {
        excerpt = clipRedacted(await forge.failedLog(check.runId));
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

function isDeletedFileBlock(block: string): boolean {
  return /^deleted file mode /m.test(block) || /^\+\+\+ \/dev\/null$/m.test(block);
}

function summarizeDeletedFileBlock(block: string): string {
  const lines = block.split('\n');
  const header = lines[0] ?? '';
  const deletedLines = lines.filter((line) => line.startsWith('-') && !line.startsWith('--- ')).length;
  return `${header}\n[deleted file hunk collapsed (${deletedLines} deleted lines); inspect in worktree via \`git diff\`]\n`;
}

export function summarizeDiffStat(diff: string): string {
  if (!diff.trim()) return '0 files changed';
  const blocks = diff.split(/(?=^diff --git )/m).filter((b) => b.startsWith('diff --git '));
  if (!blocks.length) return '0 files changed';
  const stats: Array<{ file: string; adds: number; dels: number; binary: boolean }> = [];
  let totalAdds = 0;
  let totalDels = 0;
  for (const block of blocks) {
    const lines = block.split('\n');
    const headerMatch = lines[0]?.match(/^diff --git a\/(.+?) b\/(.+)$/);
    const file = headerMatch ? headerMatch[2] : 'unknown';
    let adds = 0;
    let dels = 0;
    let binary = false;
    for (let i = 1; i < lines.length; i += 1) {
      const line = lines[i];
      if (line.startsWith('Binary files ') || line === 'GIT binary patch') {
        binary = true;
        continue;
      }
      if (line.startsWith('+') && !line.startsWith('+++ ')) adds += 1;
      else if (line.startsWith('-') && !line.startsWith('--- ')) dels += 1;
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
  const originalBytes = Buffer.byteLength(diff, 'utf8');
  if (originalBytes <= maxBytes) return diff;

  const blocks = diff.split(/(?=^diff --git )/m);
  let collapsed = false;
  const processed = blocks.map((block) => {
    if (block && isDeletedFileBlock(block)) {
      collapsed = true;
      return summarizeDeletedFileBlock(block);
    }
    return block;
  }).join('');

  if (Buffer.byteLength(processed, 'utf8') <= maxBytes) {
    if (!collapsed) return processed;
    const note = `\n[note: deleted-file hunks were collapsed to keep the prompt bounded; inspect the full diff in the worktree via \`git diff\`]\n`;
    if (Buffer.byteLength(processed + note, 'utf8') <= maxBytes) {
      return processed + note;
    }
    return processed;
  }

  const note = `\n\n[diff truncated: ${originalBytes} bytes exceeded ${maxBytes} byte inline limit. Inspect the full diff in the worktree via \`git diff\`.]\n`;
  const noteBytes = Buffer.byteLength(note, 'utf8');
  const budget = Math.max(0, maxBytes - noteBytes);
  if (budget === 0) {
    return note.slice(0, maxBytes);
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
  let head = processed.slice(0, lo);
  const lastNewline = head.lastIndexOf('\n');
  if (lastNewline > 0) {
    head = head.slice(0, lastNewline);
  }
  return head + note;
}
