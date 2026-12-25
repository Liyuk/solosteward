/** One superagent call turns an ss:requirement + ss:go issue into child issues. */
import { runWithPolicy, type FallbackCandidate, type HarnessAdapter } from './harness.ts';
import { listedPaths, type LaneForge } from './lanes.ts';
import type { ProjectConfig } from './project-config.ts';
import { postAsk, type Ask } from './ask.ts';
import type { SupervisorInbox } from './supervisor-inbox.ts';
import type { RoleResult } from './types.ts';

export type ChildSpec = { title: string; body: string; files: string[]; acceptance?: string };

type AnyFn = (...args: unknown[]) => unknown;

type OwnRead = { present: boolean; value: unknown; threw: boolean };

function isPositiveSafeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

/** Plain objects and `Object.create(null)` dictionaries. Arrays, dates, and class instances are not. */
function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  try {
    const proto = Object.getPrototypeOf(value);
    return proto === Object.prototype || proto === null;
  } catch {
    return false;
  }
}

/** Collaborator bags may be class instances, but not arrays, functions, or primitives. */
function isCollaborator(value: unknown): value is object {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Format untrusted values without `String()` / `ToPrimitive`.
 * Symbol, `Object.create(null)`, and throwing `toString`/`valueOf` must not throw.
 */
function describe(value: unknown): string {
  if (typeof value === 'string') return value.includes('\0') ? value.split('\0').join('\\0') : value;
  if (value === undefined) return 'undefined';
  if (value === null) return 'null';
  if (typeof value === 'symbol') {
    try {
      return Symbol.prototype.toString.call(value);
    } catch {
      return 'Symbol()';
    }
  }
  if (typeof value === 'number') {
    if (Number.isNaN(value)) return 'NaN';
    if (value === Infinity) return 'Infinity';
    if (value === -Infinity) return '-Infinity';
    return String(value);
  }
  if (typeof value === 'boolean' || typeof value === 'bigint') {
    try {
      return String(value);
    } catch {
      return typeof value;
    }
  }
  if (typeof value === 'function') return '[function]';
  try {
    return Object.prototype.toString.call(value);
  } catch {
    return 'unknown';
  }
}

/** Own-property read. A throwing getter or `Object.hasOwn` is a missing/failed read, never an unhandled TypeError. */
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

function ownValue(record: object, key: string): unknown {
  const read = readOwn(record, key);
  return read.threw ? undefined : read.value;
}

function requirePlainOwn(record: object, key: string, message: string): Record<string, unknown> {
  const read = readOwn(record, key);
  if (read.threw || !read.present || !isPlainObject(read.value)) throw new TypeError(message);
  return read.value;
}

function requireCollaborator(record: object, key: string, message: string): object {
  const read = readOwn(record, key);
  if (read.threw || !read.present || !isCollaborator(read.value)) throw new TypeError(message);
  return read.value;
}

function requireFn(record: object, key: string, message: string): AnyFn {
  const read = readOwn(record, key);
  if (read.threw || !read.present || typeof read.value !== 'function') throw new TypeError(message);
  return read.value as AnyFn;
}

function finiteNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function sanitizeSingleLine(value: unknown): string {
  return typeof value === 'string' ? value.replace(/\s+/g, ' ').trim() : '';
}

function asText(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

function sanitizedLines(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  try {
    return [...value].map(sanitizeSingleLine).filter((line) => line.length > 0);
  } catch {
    return [];
  }
}

function sanitizedFiles(value: unknown, limit?: number): string[] {
  const files: string[] = [];
  const seen = new Set<string>();
  for (const file of sanitizedLines(value)) {
    if (seen.has(file)) continue;
    seen.add(file);
    files.push(file);
    if (limit !== undefined && files.length >= limit) break;
  }
  return files;
}

function readTimeoutSec(config: object): number | undefined {
  const implement = readOwn(config, 'implementTimeoutSec');
  if (implement.present && !implement.threw && implement.value != null) return finiteNumber(implement.value);
  const check = readOwn(config, 'checkTimeoutSec');
  if (check.threw || !check.present) return undefined;
  return finiteNumber(check.value);
}

function readModel(splitter: object): string | undefined {
  const read = readOwn(splitter, 'model');
  if (read.threw || !read.present || typeof read.value !== 'string' || read.value.includes('\0')) return undefined;
  return read.value;
}

function readEffort(splitter: object): string | undefined {
  const read = readOwn(splitter, 'effort');
  if (read.threw || !read.present || read.value == null || read.value === '') return undefined;
  if (typeof read.value !== 'string' || read.value.includes('\0')) return undefined;
  return read.value;
}

function readOptionalString(record: object, key: string, message: string): string | undefined {
  const read = readOwn(record, key);
  if (!read.present || read.value == null) {
    if (read.threw) throw new TypeError(message);
    return undefined;
  }
  if (typeof read.value !== 'string' || read.value.includes('\0')) throw new TypeError(message);
  return read.value;
}

function readWorktree(input: object): string {
  const read = readOwn(input, 'worktree');
  if (
    read.threw
    || !read.present
    || typeof read.value !== 'string'
    || read.value.includes('\0')
    || read.value.trim() === ''
  ) {
    throw new TypeError('split input.worktree must be a non-blank string without NUL bytes');
  }
  return read.value;
}

function readInbox(input: object): object | undefined {
  const read = readOwn(input, 'inbox');
  if (!read.present || read.value == null) {
    if (read.threw) throw new TypeError('split input.inbox must be an object');
    return undefined;
  }
  if (!isCollaborator(read.value)) throw new TypeError('split input.inbox must be an object');
  requireFn(read.value, 'hasPending', 'split input.inbox.hasPending must be a function');
  return read.value;
}

function isPending(inbox: object | undefined, issue: number, slug: string | undefined): boolean {
  if (!inbox) return false;
  const fn = readOwn(inbox, 'hasPending');
  if (fn.threw || typeof fn.value !== 'function') return true;
  try {
    return Reflect.apply(fn.value as AnyFn, inbox, [issue, slug]) === true;
  } catch {
    return true;
  }
}

export function parseSplitPayload(result: RoleResult): { children: ChildSpec[]; ask: Ask | null } {
  const raw: unknown = result;
  if (!isPlainObject(raw)) return { children: [], ask: null };
  const evidenceRead = readOwn(raw, 'evidence');
  if (evidenceRead.threw || !Array.isArray(evidenceRead.value)) return { children: [], ask: null };
  let lines: unknown[];
  try {
    lines = [...evidenceRead.value];
  } catch {
    return { children: [], ask: null };
  }
  let parsed: Record<string, unknown> | null = null;
  for (const line of lines) {
    if (typeof line !== 'string') continue;
    try {
      const candidate: unknown = JSON.parse(line);
      if (isPlainObject(candidate)) {
        parsed = candidate;
        break;
      }
    } catch {
      // keep scanning evidence for a valid JSON object
    }
  }
  if (!parsed) return { children: [], ask: null };
  const children: ChildSpec[] = [];
  const childrenRead = readOwn(parsed, 'children');
  if (!childrenRead.threw && Array.isArray(childrenRead.value)) {
    let rows: unknown[] = [];
    try {
      rows = [...childrenRead.value];
    } catch {
      rows = [];
    }
    for (const row of rows) {
      if (!isPlainObject(row)) continue;
      const title = sanitizeSingleLine(ownValue(row, 'title'));
      const bodyRaw = ownValue(row, 'body');
      const body = typeof bodyRaw === 'string' ? bodyRaw.trim() : '';
      const files = sanitizedFiles(ownValue(row, 'files'), 5);
      const acceptance = sanitizeSingleLine(ownValue(row, 'acceptance'));
      if (!title) continue;
      children.push(acceptance ? { title, body, files, acceptance } : { title, body, files });
    }
  }
  let ask: Ask | null = null;
  const askRead = readOwn(parsed, 'ask');
  if (!askRead.threw && isPlainObject(askRead.value)) {
    const row = askRead.value;
    const question = sanitizeSingleLine(ownValue(row, 'question'));
    const defaultOption = sanitizeSingleLine(ownValue(row, 'default'));
    const trimmedTimeout = sanitizeSingleLine(ownValue(row, 'timeout'));
    const timeout = trimmedTimeout || '24h';
    const options = sanitizedLines(ownValue(row, 'options'));
    if (question && defaultOption) ask = { question, options, defaultOption, timeout };
  }
  return { children, ask };
}

export function childBody(parent: number, child: ChildSpec): string {
  if (!isPositiveSafeInteger(parent)) {
    throw new Error(`Invalid parent issue number: ${describe(parent)}`);
  }
  const rawChild: unknown = child;
  if (!isPlainObject(rawChild)) throw new TypeError('child must be a plain object');
  const bodyRaw = ownValue(rawChild, 'body');
  const body = typeof bodyRaw === 'string' ? bodyRaw : '';
  const cleanFiles = sanitizedFiles(ownValue(rawChild, 'files'));
  const fallbackFiles = sanitizedFiles(listedPaths(body));
  const files = (cleanFiles.length ? cleanFiles : fallbackFiles).join(', ');
  const acceptance = sanitizeSingleLine(ownValue(rawChild, 'acceptance'));
  return [
    `Parent: #${parent}`,
    files ? `Files: ${files}` : '',
    acceptance ? `Acceptance: ${acceptance}` : '',
    body,
  ].filter((line) => line !== '').join('\n');
}

export async function splitOpenRequirements(input: {
  config: ProjectConfig;
  forge: LaneForge;
  harness: HarnessAdapter;
  worktree: string;
  inbox?: SupervisorInbox;
  slug?: string;
  fallbackChain?: FallbackCandidate[];
}): Promise<number> {
  const raw: unknown = input;
  if (!isPlainObject(raw)) throw new TypeError('split input must be a plain object');
  const config = requirePlainOwn(raw, 'config', 'split input.config must be a plain object');
  const roles = requirePlainOwn(config, 'roles', 'split input.config.roles must be a plain object');
  const splitter = requirePlainOwn(roles, 'splitter', 'split input.config.roles.splitter must be a plain object');
  const forge = requireCollaborator(raw, 'forge', 'split input.forge must be an object');
  const listIssues = requireFn(forge, 'listIssues', 'split input.forge.listIssues must be a function');
  const createIssue = requireFn(forge, 'createIssue', 'split input.forge.createIssue must be a function');
  const removeLabels = requireFn(forge, 'removeLabels', 'split input.forge.removeLabels must be a function');
  const harness = requireCollaborator(raw, 'harness', 'split input.harness must be an object');
  requireFn(harness, 'run', 'split input.harness.run must be a function');
  const worktree = readWorktree(raw);
  const inbox = readInbox(raw);
  const slug = readOptionalString(raw, 'slug', 'split input.slug must be a string without NUL bytes');
  const chainRead = readOwn(raw, 'fallbackChain');
  const fallbackChain = !chainRead.threw && Array.isArray(chainRead.value)
    ? chainRead.value as FallbackCandidate[]
    : undefined;
  const model = readModel(splitter);
  const effort = readEffort(splitter);
  const timeoutSec = readTimeoutSec(config);
  const fallbackModel = ownValue(config, 'fallbackModel');
  const escalationModel = ownValue(config, 'escalationModel');

  let filed = 0;
  const issues = await Reflect.apply(listIssues, forge, []);
  if (!Array.isArray(issues)) return 0;
  let cards: unknown[];
  try {
    cards = [...issues];
  } catch {
    return 0;
  }
  for (const issue of cards) {
    if (!isPlainObject(issue)) continue;
    const state = readOwn(issue, 'state');
    const number = readOwn(issue, 'number');
    if (state.threw || number.threw || state.value !== 'open' || !isPositiveSafeInteger(number.value)) continue;
    const labelsRead = readOwn(issue, 'labels');
    const labels = !labelsRead.threw && Array.isArray(labelsRead.value)
      ? labelsRead.value.filter((label): label is string => typeof label === 'string')
      : [];
    const hasTag = (tag: string): boolean => {
      const ss = `ss:${tag}`.toLowerCase();
      const rt = `rt:${tag}`.toLowerCase();
      return labels.some((label) => {
        const lower = label.toLowerCase();
        return lower === ss || lower === rt;
      });
    };
    if (!hasTag('requirement') || !hasTag('go')) continue;
    if (hasTag('ask') || hasTag('blocked') || isPending(inbox, number.value, slug)) continue;
    if (model === undefined || timeoutSec === undefined) continue;
    let outcome: unknown;
    try {
      outcome = await runWithPolicy(harness as HarnessAdapter, {
        role: 'splitter',
        prompt: splitterPrompt(number.value, ownValue(issue, 'title'), ownValue(issue, 'body')),
        worktree,
        write: true,
        model,
        ...(effort ? { effort } : {}),
        timeoutSec,
      }, {
        ...(typeof fallbackModel === 'string' ? { fallbackModel } : {}),
        ...(typeof escalationModel === 'string' ? { escalationModel } : {}),
        failedRounds: 0,
        ...(fallbackChain ? { fallbackChain } : {}),
      });
    } catch (err) {
      if (isPayloadTypeError(err)) continue;
      throw err;
    }
    if (!isCollaborator(outcome)) continue;
    const resultRead = readOwn(outcome, 'result');
    if (resultRead.threw || !isPlainObject(resultRead.value)) continue;
    if (ownValue(resultRead.value, 'status') !== 'ok') continue;
    const payload = parseSplitPayload(resultRead.value as unknown as RoleResult);
    if (payload.ask && !payload.children.length) {
      requireFn(forge, 'comment', 'split input.forge.comment must be a function');
      requireFn(forge, 'addLabels', 'split input.forge.addLabels must be a function');
      await postAsk(forge as LaneForge, number.value, payload.ask, {
        inbox: inbox as SupervisorInbox | undefined,
        slug,
        title: asText(ownValue(issue, 'title')),
      });
      continue;
    }
    for (const child of payload.children) {
      await Reflect.apply(createIssue, forge, [{
        title: child.title,
        body: childBody(number.value, child),
        labels: ['ss:go'],
      }]);
      filed += 1;
    }
    if (payload.children.length) {
      const goLabels = [...new Set(labels.filter((label) => {
        const lower = label.toLowerCase();
        return lower === 'ss:go' || lower === 'rt:go';
      }))];
      if (goLabels.length) await Reflect.apply(removeLabels, forge, [number.value, goLabels]);
    }
  }
  return filed;
}

function isPayloadTypeError(err: unknown): boolean {
  try {
    return err instanceof TypeError;
  } catch {
    return false;
  }
}

function splitterPrompt(number: number, title: unknown, body: unknown): string {
  return [
    'Role: splitter',
    `Issue #${number}`,
    'Split this requirement into small child issues. Do not implement code.',
    'Each child names the target files and is small enough for one lane.',
    'Reply with a RoleResult whose evidence[0] is JSON: {"children":[{"title":"","body":"","files":["path"]}],"ask":null}.',
    'Set ask only for an irreversible choice. ask is {"question","options","default","timeout"}.',
    asText(title),
    asText(body),
  ].join('\n\n');
}
