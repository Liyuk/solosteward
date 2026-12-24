/**
 * Decision state machine (RT-4, issue #29). Pure and deterministic: no I/O, no network, no GitHub calls,
 * and no merge transition. `decide` validates an untrusted decision input and returns it normalized;
 * `classifyPause` applies the rule-based `production` detection; pause provenance is checked by
 * `validPause` / `resumeFromPause`; `pickQueue` drops `rt:proposed` items. Standalone: nothing imports it yet.
 */

/** The closed ask list (policy). `merge` is deliberately not a category: merge is automatic. */
export const ASK_CATEGORIES = Object.freeze(['scope', 'credentials', 'destructive', 'direction', 'production'] as const);
export const DECISIONS = Object.freeze(['continue', 'wait', 'ask', 'done', 'stop'] as const);
const STOP_REASONS = Object.freeze(['budget', 'policy'] as const);
const DEFAULT_PRODUCTION_LABELS = Object.freeze(['deploy', 'production', 'live']);
const PROPOSED_LABELS = new Set(['rt:proposed', 'ss:proposed']);

const isNonEmptyString = (value: unknown): value is string => typeof value === 'string' && value.trim().length > 0;
const normalizePath = (p: string): string => p.replace(/\\/g, '/').replace(/^(\.\/)+/, '');

export type AskCategory = (typeof ASK_CATEGORIES)[number];
export type DecisionName = (typeof DECISIONS)[number];

export class IllegalTransitionError extends Error {
  code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = 'IllegalTransitionError';
    this.code = code;
  }
}

export type DecisionResult =
  | { decision: 'done'; pr: unknown; ciGreen: true; reviewAccepted: true }
  | { decision: 'ask'; category: string; question: unknown }
  | { decision: 'wait'; event: unknown; unblockAt: string }
  | { decision: 'stop'; reason: string }
  | { decision: 'continue' };

/** Validate an untrusted decision input and return it normalized, or throw. */
export function decide(input: unknown): DecisionResult {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) {
    throw new TypeError('Decision input must be an object');
  }
  const data = input as Record<string, unknown>;
  switch (data.decision) {
    case 'done': {
      const validPr = typeof data.pr === 'number'
        ? Number.isSafeInteger(data.pr) && data.pr > 0
        : typeof data.pr === 'string' && data.pr.trim().length > 0;
      if (!validPr || data.ciGreen !== true || data.reviewAccepted !== true) {
        throw new IllegalTransitionError('DONE_NOT_READY', 'done needs a PR, green CI and an accepted review');
      }
      return { decision: 'done', pr: data.pr, ciGreen: true, reviewAccepted: true };
    }
    case 'ask':
      if (!ASK_CATEGORIES.includes(data.category as AskCategory)) {
        throw new IllegalTransitionError('ILLEGAL_ASK_CATEGORY', `ask category must be one of ${ASK_CATEGORIES.join(', ')}`);
      }
      return { decision: 'ask', category: data.category as string, question: data.question };
    case 'wait': {
      if (!data.event || (typeof data.event === 'string' && !data.event.trim())) {
        throw new IllegalTransitionError('WAIT_NO_EVENT', 'wait needs an event binding');
      }
      const unblockAt = typeof data.unblockAt === 'string' ? data.unblockAt.trim() : '';
      if (!unblockAt || !Number.isFinite(Date.parse(unblockAt))) {
        throw new IllegalTransitionError('WAIT_NO_UNBLOCK', 'wait needs an unblock/retry timestamp');
      }
      return { decision: 'wait', event: data.event, unblockAt };
    }
    case 'stop':
      if (!STOP_REASONS.includes(data.reason as (typeof STOP_REASONS)[number])) {
        throw new IllegalTransitionError('ILLEGAL_STOP_REASON', 'stop reason must be budget or policy');
      }
      return { decision: 'stop', reason: data.reason as string };
    case 'continue':
      return { decision: 'continue' };
    default:
      throw new IllegalTransitionError('UNKNOWN_DECISION', `Unknown decision ${String(data.decision)}`);
  }
}

/**
 * Rule-based `production` detection. Config (per repo, optional): `productionLabels` (default deploy/production/live),
 * `bodyPatterns` (regex sources), `diffPrefixes` (path prefixes). A match yields `ask`/`production`, otherwise `continue`.
 */
const asRecord = (value: unknown): Record<string, unknown> =>
  typeof value === 'object' && value !== null ? value as Record<string, unknown> : {};

const asList = (value: unknown): readonly unknown[] => (Array.isArray(value) ? value : []);

export function classifyPause(
  input: { labels?: string[]; body?: string; diffPaths?: string[] } = {},
  config: { productionLabels?: readonly string[]; bodyPatterns?: string[]; diffPrefixes?: string[] } = {},
): { decision: 'ask'; category: 'production'; rule: string } | { decision: 'continue' } {
  const safeInput = asRecord(input);
  const safeConfig = asRecord(config);
  const labels = asList(safeInput.labels);
  const body = typeof safeInput.body === 'string' ? safeInput.body : '';
  const diffPaths = asList(safeInput.diffPaths);
  const productionLabels = safeConfig.productionLabels === undefined
    ? DEFAULT_PRODUCTION_LABELS
    : asList(safeConfig.productionLabels);
  const bodyPatterns = asList(safeConfig.bodyPatterns);
  const diffPrefixes = asList(safeConfig.diffPrefixes);
  const activeLabels = productionLabels.filter(isNonEmptyString);
  const label = labels.find((entry): entry is string => typeof entry === 'string' && activeLabels.includes(entry));
  if (label !== undefined) return { decision: 'ask', category: 'production', rule: `label:${label}` };
  const pattern = bodyPatterns.find((entry): entry is string => {
    if (!isNonEmptyString(entry)) return false;
    try {
      return new RegExp(entry).test(body);
    } catch {
      return false;
    }
  });
  if (pattern !== undefined) return { decision: 'ask', category: 'production', rule: `body:${pattern}` };
  const normalizedPrefixes = diffPrefixes
    .filter(isNonEmptyString)
    .map(normalizePath)
    .filter((prefix) => prefix.length > 0);
  const path = diffPaths.find((entry): entry is string => {
    if (typeof entry !== 'string') return false;
    const normalized = normalizePath(entry);
    return normalizedPrefixes.some((prefix) => normalized.startsWith(prefix));
  });
  if (path !== undefined) return { decision: 'ask', category: 'production', rule: `path:${path}` };
  return { decision: 'continue' };
}

export interface PauseProvenance {
  runnerId?: unknown;
  runId?: unknown;
  at?: unknown;
  issueUpdatedAt?: unknown;
}

/** A pause is valid only with complete provenance and when the issue has not changed since it was recorded. */
export function validPause<T extends PauseProvenance>(pause: T | null | undefined, issue: { updatedAt?: unknown } | null | undefined): T | null {
  if (typeof pause !== 'object' || pause === null || Array.isArray(pause)) return null;
  const proto = Object.getPrototypeOf(pause);
  if (proto !== Object.prototype && proto !== null) return null;
  const { runnerId, runId, at, issueUpdatedAt } = pause;
  if (!isNonEmptyString(runnerId) || !isNonEmptyString(runId) || !isNonEmptyString(at) || !isNonEmptyString(issueUpdatedAt)) {
    return null;
  }
  return issue?.updatedAt === issueUpdatedAt ? pause : null;
}

/** A void pause re-queues the issue to `continue`; a valid one is kept as-is. */
export function resumeFromPause<T extends PauseProvenance>(pause: T | null | undefined, issue: { updatedAt?: unknown } | null | undefined): T | { decision: 'continue' } {
  return validPause(pause, issue) ?? { decision: 'continue' };
}

const isRunnableIssue = (issue: unknown): issue is { labels?: unknown } => {
  if (issue === null || issue === undefined || Array.isArray(issue)) return false;
  const kind = typeof issue;
  return kind === 'object' || kind === 'function';
};

/** Queue picker: `rt:proposed` and `ss:proposed` items are never runnable (with or without `rt:approved`). Order is preserved. */
export function pickQueue<T extends { labels?: string[] }>(issues: T[]): T[] {
  if (!Array.isArray(issues)) return [];
  return issues.filter((issue): issue is T => {
    if (!isRunnableIssue(issue)) return false;
    if (!Array.isArray(issue.labels)) return true;
    return !issue.labels.some((label) => typeof label === 'string' && PROPOSED_LABELS.has(label.trim()));
  });
}
