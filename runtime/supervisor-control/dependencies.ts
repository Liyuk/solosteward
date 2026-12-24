const DEPENDENCY_LINE_RE = /^\s*(?:(?:[-+*]|\d+[.)])\s+(?:\[[ xX]\]\s+)?)?(?:\*\*|__|\*|_)?(?:depends on:?|blocked by:?)(?:\*\*|__|\*|_)?\s+(.+)$/i;
const PREREQUISITE_LINE_RE = /^\s*(?:(?:[-+*]|\d+[.)])\s+(?:\[[ xX]\]\s+)?)(?:\*\*|__|\*|_)?(?:depends on|blocked by|prerequisite(?:s)?|requires?)\b|\b(?:depends on|blocked by|prerequisite(?:s)?|requires?)\b|^\s*(?:[-+*]|\d+[.)])\s+\[[ xX]\]\s+/i;
const OPERATOR_EXAM_RE = /\b(?:operator[- ]run|exam)\b/i;
const PASS_NEGATION_RE = /\b(?:not(?:\s+yet)?|no|never|un|hasn't|haven't|didn't|did\s+not|cannot|can't|won't|will\s+not)\s*pass(?:ed)?\b|\bunpassed\b|\bfail(?:ed)?\b/i;
const CHECKED_TASK_RE = /^\s*(?:[-+*]|\d+[.)])\s+\[[xX]\]\s+/;

/** Extract the Dependencies section (or inline Dependencies line) from an issue body. */
export function extractDependenciesSection(body = ''): string {
  if (typeof body !== 'string') return '';
  const headingMatch = /^#{1,6}\s+Dependencies\b[^\r\n]*\r?\n([\s\S]*?)(?=^#{1,6}\s+|(?![\s\S]))/im.exec(body);
  if (headingMatch?.[1]?.trim()) return headingMatch[1].trim();
  const inlineMatch = /^[ \t]*(?:\*\*|__)?Dependencies(?:\*\*|__)?\s*:\s*(.+)$/im.exec(body);
  if (inlineMatch?.[1]?.trim()) return inlineMatch[1].trim();
  return '';
}

function positiveSafeIssue(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : undefined;
}

/** Parse local `#N` dependency issue numbers from `Depends on` / `Blocked by` lines and the Dependencies section. */
export function parseDependencyIssues(body = '', selfIssue?: number): number[] {
  if (typeof body !== 'string') return [];
  const excluded = positiveSafeIssue(selfIssue);
  const found = new Set<number>();
  const collectRefs = (text: string) => {
    for (const match of text.matchAll(/(?<![\w./-])#(\d+)/g)) {
      const num = positiveSafeIssue(Number(match[1]));
      if (num !== undefined && num !== excluded) found.add(num);
    }
  };
  for (const line of body.split(/\r?\n/)) {
    const match = DEPENDENCY_LINE_RE.exec(line);
    if (match) collectRefs(match[1]);
  }
  const section = extractDependenciesSection(body);
  if (section) collectRefs(section);
  return [...found];
}

function lineRecordsPass(line: string, requireOperatorExamWord: boolean): boolean {
  if (PASS_NEGATION_RE.test(line)) return false;
  if (CHECKED_TASK_RE.test(line)) {
    return !requireOperatorExamWord || OPERATOR_EXAM_RE.test(line);
  }
  const hasPassMarker = /\bpassed\b/i.test(line)
    || /(?:status|verdict|result|operator[- ]run|exam)\s*:\s*pass(?:ed)?\b/i.test(line)
    || /\(\s*pass(?:ed)?\s*\)/i.test(line);
  if (!hasPassMarker) return false;
  return !requireOperatorExamWord || OPERATOR_EXAM_RE.test(line);
}

/** Return operator-run or exam prerequisite lines from the body that have no pass recorded on the line itself. */
export function parseUnpassedOperatorOrExamPrerequisites(body = ''): string[] {
  if (typeof body !== 'string') return [];
  const candidates = new Set<string>();
  const section = extractDependenciesSection(body);
  for (const line of section.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed && OPERATOR_EXAM_RE.test(trimmed)) candidates.add(trimmed);
  }
  for (const line of body.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed && PREREQUISITE_LINE_RE.test(trimmed) && OPERATOR_EXAM_RE.test(trimmed)) {
      candidates.add(trimmed);
    }
  }
  return [...candidates].filter((line) => !lineRecordsPass(line, false));
}

function commentBody(comment: unknown): string | undefined {
  if (!comment || typeof comment !== 'object') return undefined;
  try {
    const body = (comment as { body?: unknown }).body;
    return typeof body === 'string' ? body : undefined;
  } catch {
    return undefined;
  }
}

export function commentsRecordOperatorExamPass(comments: Array<{ body?: unknown }> | null | undefined): boolean {
  if (!Array.isArray(comments)) return false;
  for (const comment of comments) {
    const body = commentBody(comment);
    if (body === undefined) continue;
    for (const line of body.split(/\r?\n/)) {
      if (lineRecordsPass(line, true)) return true;
    }
  }
  return false;
}
