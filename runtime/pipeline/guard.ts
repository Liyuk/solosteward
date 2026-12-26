/** Shared own-property and dense-array guards for the pipeline entry module. */

/** Cap dense walks so a hostile length cannot hang schema or claim scans on sparse holes. */
export const MAX_DENSE = 100_000;

export function deepFreeze<T>(value: T): T {
  if (value == null || typeof value !== 'object' || Object.isFrozen(value)) return value;
  for (const key of Object.getOwnPropertyNames(value)) {
    const child = (value as Record<string, unknown>)[key];
    if (child != null && typeof child === 'object') deepFreeze(child);
  }
  return Object.freeze(value);
}

export function isHost(value: unknown): value is object {
  return (typeof value === 'object' && value !== null) || typeof value === 'function';
}

/** Own-property read. Inherited keys and throwing getters are missing, never a TypeError. */
export function readOwn(record: object, key: string): unknown {
  try {
    if (!Object.hasOwn(record, key)) return undefined;
    return (record as Record<string, unknown>)[key];
  } catch {
    return undefined;
  }
}

export function nestedOwn(root: unknown, ...keys: string[]): unknown {
  let current = root;
  for (const key of keys) {
    if (!isHost(current)) return undefined;
    current = readOwn(current, key);
  }
  return current;
}

/** Prototype-visible method read. A throwing getter is absent. */
export function readMethod(record: object, key: string): unknown {
  try {
    return (record as Record<string, unknown>)[key];
  } catch {
    return undefined;
  }
}

function isArrayIndex(key: string): boolean {
  if (key.length === 0 || key.length > 10) return false;
  const index = Number(key);
  return Number.isInteger(index) && index >= 0 && index < 2 ** 32 - 1 && String(index) === key;
}

export function arrayLength(value: object): number | null {
  let length: unknown;
  try {
    length = (value as { length?: unknown }).length;
  } catch {
    return null;
  }
  if (typeof length !== 'number' || !Number.isInteger(length) || length < 0 || length > MAX_DENSE) return null;
  return length;
}

/** Present canonical indexes only, so a sparse array cannot force a walk of every hole. */
export function ownArrayIndexes(value: object): string[] | null {
  let names: string[];
  try {
    names = Object.getOwnPropertyNames(value);
  } catch {
    return null;
  }
  const indexes: string[] = [];
  for (const name of names) {
    if (!isArrayIndex(name)) continue;
    indexes.push(name);
    if (indexes.length > MAX_DENSE) return null;
  }
  indexes.sort((a, b) => Number(a) - Number(b));
  return indexes;
}

/**
 * Own dense elements. Holes, inherited indexes, throwing getters, and a hostile length
 * fail closed (null) instead of letting `.map` / `.every` skip holes or throw.
 */
export function denseItems(value: unknown): unknown[] | null {
  if (!Array.isArray(value)) return null;
  const length = arrayLength(value);
  const indexes = ownArrayIndexes(value);
  if (length == null || !indexes || indexes.length !== length) return null;
  const items: unknown[] = [];
  for (let i = 0; i < length; i++) {
    if (indexes[i] !== String(i)) return null;
    let item: unknown;
    try {
      item = (value as unknown as Record<string, unknown>)[i];
    } catch {
      return null;
    }
    items.push(item);
  }
  return items;
}

export function validDate(value: unknown): Date | null {
  try {
    if (!(value instanceof Date)) return null;
    const time = value.getTime();
    return typeof time === 'number' && Number.isFinite(time) ? value : null;
  } catch {
    return null;
  }
}

export function writeLine(stdout: unknown, line: string): void {
  const customWrite = isHost(stdout) ? readMethod(stdout, 'write') : undefined;
  if (typeof customWrite === 'function') {
    try {
      customWrite.call(stdout, line);
      return;
    } catch {
      if (customWrite === process.stdout.write) return;
    }
  }
  try {
    process.stdout.write(line);
  } catch {
    // A throwing process.stdout.write must not fail the cycle.
  }
}

/** Copy own fields and install a writable clock. A Proxy get trap violates invariants on frozen dates. */
export function usageReadContext(ctx: object, pauseAt: Date, rawPauseAt: unknown): object {
  if (validDate(rawPauseAt)) return ctx;
  const view: Record<string, unknown> = {};
  let names: string[] = [];
  try {
    names = Object.getOwnPropertyNames(ctx);
  } catch {
    names = [];
  }
  for (const key of names) {
    if (key === 'usagePauseAt') continue;
    try {
      view[key] = (ctx as Record<string, unknown>)[key];
    } catch {
      // Throwing getters are omitted; readWeeklyUsage treats them as missing.
    }
  }
  view.usagePauseAt = pauseAt;
  return view;
}

export function readPollStats(stats: unknown): { eligibleCount: unknown; claimedIssue: unknown } {
  if (!isHost(stats) || Array.isArray(stats)) return { eligibleCount: 0, claimedIssue: null };
  return { eligibleCount: readOwn(stats, 'eligibleCount'), claimedIssue: readOwn(stats, 'claimedIssue') };
}

function positiveSafeIssue(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

function readClaim(row: unknown): { id: string; issue: unknown } | null {
  if (row == null || typeof row !== 'object') return null;
  const kind = readOwn(row, 'kind');
  const id = readOwn(row, 'id');
  if (kind !== 'claim' || typeof id !== 'string' || id.trim() === '') return null;
  const body = readOwn(row, 'body');
  const issue = body != null && typeof body === 'object' ? readOwn(body, 'issue') : undefined;
  return { id, issue };
}

export function selectClaimIssueNumber(rows: unknown, applied: (id: string) => unknown): number | null {
  if (!Array.isArray(rows) || typeof applied !== 'function') return null;
  const indexes = ownArrayIndexes(rows);
  if (!indexes) return null;
  const length = arrayLength(rows);
  for (const index of indexes) {
    if (length != null && Number(index) >= length) continue;
    const claim = readClaim(readOwn(rows, index));
    if (!claim) continue;
    let isApplied: unknown;
    try {
      isApplied = applied(claim.id);
    } catch {
      continue;
    }
    if (isApplied || !positiveSafeIssue(claim.issue)) continue;
    return claim.issue;
  }
  return null;
}
