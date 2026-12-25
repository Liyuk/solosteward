import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ASK_CATEGORIES, type AskCategory } from './machine.ts';
import { safetyFiles } from './safety.ts';

const DEFAULTS_PATH = fileURLToPath(new URL('./defaults/autonomy.json', import.meta.url));
const HOST_PATH = join(homedir(), '.config', 'rtd', 'autonomy.json');
const LIST_KEYS = ['kinds', 'silentKinds', 'silentPaths'] as const;

export interface AutonomyConfig {
  kinds: string[];
  silentKinds: string[];
  silentPaths: string[];
  notifyTtlDays: number;
  safetyApprover: string;
  [key: string]: unknown;
}

export interface AutonomyAction {
  kind: string;
  category?: string;
  production?: string;
  revert?: boolean;
  revertOf?: unknown;
  labels?: string[];
  risk?: string;
  paths: string[];
}

export interface AutonomyTierResult {
  tier: 'approve-first' | 'auto-silent' | 'auto-notify';
  reasons: string[];
  approver?: string;
}

type ReadText = (filePath: string) => Promise<string>;
type Field = { state: 'missing' | 'unreadable' | 'value'; value?: unknown };
type StringListState = 'strings' | 'not-array' | 'bad-entries';

/** Plain data or a null-prototype dictionary. Arrays, classes, and primitives are not records. */
const isPlainObject = (value: unknown): value is Record<string, unknown> => {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  try {
    const proto = Object.getPrototypeOf(value);
    return proto === Object.prototype || proto === null;
  } catch {
    return false;
  }
};

/** Own-property read. A throwing getter is unreadable, never an unhandled TypeError. */
function readField(record: object, key: string): Field {
  try {
    if (!Object.hasOwn(record, key)) return { state: 'missing' };
    return { state: 'value', value: (record as Record<string, unknown>)[key] };
  } catch {
    return { state: 'unreadable' };
  }
}

function readOwn(record: object, key: string): unknown {
  const field = readField(record, key);
  return field.state === 'value' ? field.value : undefined;
}

const isStringArray = (value: unknown): value is string[] => stringListState(value) === 'strings';

function stringListState(value: unknown): StringListState {
  if (!Array.isArray(value)) return 'not-array';
  try {
    const length = value.length;
    if (typeof length !== 'number' || !Number.isFinite(length) || length < 0) return 'bad-entries';
    for (let i = 0; i < length; i++) {
      if (!Object.hasOwn(value, i) || typeof value[i] !== 'string') return 'bad-entries';
    }
    return 'strings';
  } catch {
    return 'bad-entries';
  }
}

function assertAutonomyFilePath(name: 'defaultsPath' | 'hostPath', value: unknown): asserts value is string {
  if (typeof value !== 'string' || value.trim().length === 0 || value.includes('\0')) {
    throw new TypeError(`${name} must be a non-empty string`);
  }
}

/** Reads `.code` only from non-null objects so a null, Symbol, or primitive throw cannot become a TypeError. */
function errnoCode(err: unknown): string | undefined {
  try {
    if (err == null || typeof err !== 'object') return undefined;
    if (!Object.hasOwn(err, 'code')) return undefined;
    const code = (err as { code?: unknown }).code;
    return typeof code === 'string' ? code : undefined;
  } catch {
    return undefined;
  }
}

const defaultReadText: ReadText = (filePath) => readFile(filePath, 'utf8');

async function readAutonomyText(read: ReadText, filePath: string, label: 'Defaults' | 'Host'): Promise<string> {
  const text = await read(filePath);
  if (typeof text !== 'string') throw new Error(`${label} autonomy file is not valid JSON: ${filePath}`);
  return text;
}

// Errors name only the key or the file path, never host values or file content.
async function readHost(path: string, read: ReadText): Promise<Record<string, unknown>> {
  let text: string;
  try { text = await readAutonomyText(read, path, 'Host'); }
  catch (err: unknown) {
    if (errnoCode(err) === 'ENOENT') return {};
    throw err;
  }
  let host: unknown;
  try { host = JSON.parse(text); }
  catch { throw new Error(`Host autonomy file is not valid JSON: ${path}`); }
  if (!isPlainObject(host)) throw new Error(`Host autonomy file must contain a JSON object: ${path}`);
  return host;
}

function resolveReadText(readText: unknown): ReadText {
  const read = readText ?? defaultReadText;
  if (typeof read !== 'function') throw new TypeError('autonomy reader must be a function');
  return read as ReadText;
}

function optionPath(options: object, name: 'defaultsPath' | 'hostPath', fallback: string): string {
  const field = readField(options, name);
  if (field.state === 'unreadable') throw new TypeError(`${name} must be a non-empty string`);
  const value = field.state === 'missing' || field.value === undefined ? fallback : field.value;
  assertAutonomyFilePath(name, value);
  return value;
}

/**
 * Load defaults and the optional host override.
 * `readText` is an optional reader so tests can inject non-Error throws without replacing `node:fs`.
 */
export async function loadAutonomy(
  options?: { defaultsPath?: string; hostPath?: string } | null,
  readText?: unknown,
): Promise<{ autonomy: AutonomyConfig; ignored: string[] }> {
  if (options != null && !isPlainObject(options)) throw new TypeError('autonomy options must be a plain object');
  const read = resolveReadText(readText);
  const resolved = options ?? {};
  const defaultsPath = optionPath(resolved, 'defaultsPath', DEFAULTS_PATH);
  const hostPath = optionPath(resolved, 'hostPath', HOST_PATH);
  const text = await readAutonomyText(read, defaultsPath, 'Defaults');
  let defaults: unknown;
  try { defaults = JSON.parse(text); }
  catch { throw new Error(`Defaults autonomy file is not valid JSON: ${defaultsPath}`); }
  if (!isPlainObject(defaults)) throw new Error(`Defaults autonomy file must contain a JSON object: ${defaultsPath}`);
  return mergeAutonomy(defaults as AutonomyConfig, await readHost(hostPath, read));
}

function requireDefaultList(defaults: object, key: (typeof LIST_KEYS)[number]): string[] {
  const value = readOwn(defaults, key);
  if (!isStringArray(value)) throw new Error(`Defaults autonomy list must be an array of strings: ${key}`);
  return value;
}

function hostKeys(host: object): string[] {
  try {
    return Object.keys(host);
  } catch {
    throw new Error('Host autonomy config must be a plain object');
  }
}

// Tighten-only merge: lists intersect with the defaults, the TTL takes the minimum, and the approver may only move to owner.
// Entries the host adds beyond the defaults are ignored and listed. Null-prototype objects are plain config.
/** The tighten-only merge itself, shared with `solosteward init` so written overrides follow the same rules. */
export function mergeAutonomy(
  defaults: AutonomyConfig,
  host: Record<string, unknown>,
): { autonomy: AutonomyConfig; ignored: string[] } {
  if (!isPlainObject(defaults)) throw new Error('Defaults autonomy config must be a plain object');
  if (!isPlainObject(host)) throw new Error('Host autonomy config must be a plain object');
  const kinds = requireDefaultList(defaults, 'kinds');
  const silentKinds = requireDefaultList(defaults, 'silentKinds');
  const silentPaths = requireDefaultList(defaults, 'silentPaths');
  const notifyTtlDays = readOwn(defaults, 'notifyTtlDays');
  if (typeof notifyTtlDays !== 'number' || !Number.isFinite(notifyTtlDays) || notifyTtlDays < 0) {
    throw new Error('Defaults autonomy value must be a finite number >= 0: notifyTtlDays');
  }
  const safetyApprover = readOwn(defaults, 'safetyApprover');
  if (typeof safetyApprover !== 'string' || safetyApprover.trim().length === 0 || safetyApprover.includes('\0')) {
    throw new Error('Defaults autonomy value must be a non-empty string: safetyApprover');
  }
  let copied: Record<string, unknown>;
  try {
    copied = { ...defaults };
  } catch {
    throw new Error('Defaults autonomy config must be a plain object');
  }
  const autonomy: AutonomyConfig = {
    ...copied,
    kinds: [...kinds],
    silentKinds: [...silentKinds],
    silentPaths: [...silentPaths],
    notifyTtlDays,
    safetyApprover,
  };
  const ignored = new Set<string>();
  for (const key of hostKeys(host)) {
    const value = readOwn(host, key);
    if ((LIST_KEYS as readonly string[]).includes(key)) {
      if (!isStringArray(value)) {
        throw new Error(`Host autonomy list must be an array of strings: ${key}`);
      }
      const defaultList = key === 'kinds' ? kinds : key === 'silentKinds' ? silentKinds : silentPaths;
      autonomy[key] = defaultList.filter((entry) => value.includes(entry));
      for (const entry of value) {
        if (!defaultList.includes(entry)) ignored.add(`${key}:${entry}`);
      }
    } else if (key === 'notifyTtlDays') {
      if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) throw new Error(`Host autonomy value must be a number >= 0: ${key}`);
      autonomy[key] = Math.min(notifyTtlDays, value);
    } else if (key === 'safetyApprover') {
      if (typeof value !== 'string' || value.includes('\0')) throw new Error(`Host autonomy value must be a string: ${key}`);
      if (value === 'owner' && safetyApprover === 'decider') autonomy[key] = value;
      else ignored.add(key);
    } else {
      ignored.add(key);
    }
  }
  return { autonomy, ignored: [...ignored] };
}

// Glob segments: `**` matches any depth (including zero segments), `*` matches within one segment.
const segmentMatches = (pattern: string, segment: string): boolean => {
  const collapsed = pattern.replace(/\*+/g, '*');
  return new RegExp(`^${collapsed.split('*').map((part) => part.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('[^/]*')}$`).test(segment);
};

function normalizeSegments(raw: string, collapseDoubleStar = false): string[] | null {
  if (typeof raw !== 'string' || raw.trim().length === 0 || raw.includes('\0')) return null;
  const unified = raw.replace(/\\/g, '/');
  if (unified.startsWith('/') || /^[A-Za-z]:/.test(unified)) return null;
  const segments: string[] = [];
  for (const part of unified.split('/')) {
    if (part === '' || part === '.') continue;
    if (part === '..') return null;
    if (collapseDoubleStar && part === '**' && segments[segments.length - 1] === '**') continue;
    segments.push(part);
  }
  return segments.length > 0 ? segments : null;
}

function matchSegments(patterns: string[], segments: string[]): boolean {
  let dp = new Array<boolean>(segments.length + 1).fill(false);
  dp[0] = true;
  for (const pattern of patterns) {
    const next = new Array<boolean>(segments.length + 1).fill(false);
    if (pattern === '**') {
      for (let j = 0; j <= segments.length; j++) {
        next[j] = dp[j] || (j > 0 && next[j - 1]);
      }
    } else {
      for (let j = 1; j <= segments.length; j++) {
        next[j] = dp[j - 1] && segmentMatches(pattern, segments[j - 1]);
      }
    }
    dp = next;
  }
  return dp[segments.length];
}

export function globMatches(path: string, glob: string): boolean {
  const pathSegments = normalizeSegments(path, false);
  const globSegments = normalizeSegments(glob, true);
  if (!pathSegments || !globSegments) return false;
  return matchSegments(globSegments, pathSegments);
}

const approve = (reasons: string[]): AutonomyTierResult => ({ tier: 'approve-first', reasons });

function presentString(value: unknown): 'absent' | 'string' | 'invalid' {
  // Falsy category/production values were never interpolated; only truthy non-strings can throw.
  if (value == null || value === false || value === '' || value === 0) return 'absent';
  return typeof value === 'string' ? 'string' : 'invalid';
}

const TIER_APPROVE_LABELS = new Set(['rt:tier-approve', 'ss:tier-approve']);

/** Pure tier function: first matching rule wins. Safety files are derived from the live paths only. */
export function autonomyTier(action: AutonomyAction, autonomy: AutonomyConfig): AutonomyTierResult {
  if (!isPlainObject(action)) return approve(['invalid-action']);
  if (!isPlainObject(autonomy)) return approve(['invalid-autonomy']);
  if (readField(action, 'paths').state === 'unreadable' || readField(action, 'kind').state === 'unreadable') {
    return approve(['invalid-action']);
  }
  const paths = readOwn(action, 'paths');
  if (stringListState(paths) !== 'strings') return approve(['invalid-paths']);
  const kind = readOwn(action, 'kind');
  const kindsField = readField(autonomy, 'kinds');
  const kinds = kindsField.state === 'value' ? kindsField.value : undefined;
  if (kindsField.state === 'unreadable' || typeof kind !== 'string' || !isStringArray(kinds) || !kinds.includes(kind)) {
    return approve(['kind-not-allowed']);
  }

  const categoryField = readField(action, 'category');
  if (categoryField.state === 'unreadable') return approve(['invalid-category']);
  const categoryState = presentString(categoryField.value);
  if (categoryState === 'invalid') return approve(['invalid-category']);
  if (categoryState === 'string' && ASK_CATEGORIES.includes(categoryField.value as AskCategory)) {
    return approve([`closed-category:${categoryField.value as string}`]);
  }

  const productionField = readField(action, 'production');
  if (productionField.state === 'unreadable') return approve(['invalid-production']);
  const productionState = presentString(productionField.value);
  if (productionState === 'invalid') return approve(['invalid-production']);
  if (productionState === 'string') return approve([`production:${productionField.value as string}`]);

  if (readField(action, 'revert').state === 'unreadable') return approve(['invalid-action']);
  if (readOwn(action, 'revert') === false) return approve(['irreversible']);

  const files = safetyFiles(paths);
  if (files.length > 0) {
    const approverField = readField(autonomy, 'safetyApprover');
    const result = approve(files.map((filePath) => `safety-file:${filePath}`));
    if (approverField.state === 'value' && typeof approverField.value === 'string' && !approverField.value.includes('\0')) {
      return { ...result, approver: approverField.value };
    }
    return result;
  }

  const labelsField = readField(action, 'labels');
  if (labelsField.state === 'unreadable') return approve(['invalid-labels']);
  if (labelsField.value !== undefined) {
    if (stringListState(labelsField.value) !== 'strings') return approve(['invalid-labels']);
    const labels = labelsField.value as string[];
    if (labels.some((label) => TIER_APPROVE_LABELS.has(label))) return approve(['owner-override']);
  }

  const riskField = readField(action, 'risk');
  if (riskField.state === 'unreadable') return approve(['invalid-risk']);
  if (riskField.value != null && typeof riskField.value !== 'string') return approve(['invalid-risk']);
  if (riskField.value === 'risk:high') return approve(['risk-high']);

  const silentKindsField = readField(autonomy, 'silentKinds');
  const silentPathsField = readField(autonomy, 'silentPaths');
  if (silentKindsField.state === 'unreadable' || stringListState(silentKindsField.value) === 'bad-entries') {
    return approve(['invalid-silent-kinds']);
  }
  if (silentPathsField.state === 'unreadable' || stringListState(silentPathsField.value) === 'bad-entries') {
    return approve(['invalid-silent-paths']);
  }
  const silentKinds = silentKindsField.value;
  const silentPaths = silentPathsField.value;
  const revertOfField = readField(action, 'revertOf');
  if (revertOfField.state === 'unreadable') return approve(['invalid-action']);
  const silent = stringListState(silentKinds) === 'strings' && (silentKinds as string[]).includes(kind) &&
    riskField.value === 'risk:low' && (paths as string[]).length > 0 && !revertOfField.value &&
    stringListState(silentPaths) === 'strings' &&
    (paths as string[]).every((filePath) => (silentPaths as string[]).some((glob) => globMatches(filePath, glob)));
  return { tier: silent ? 'auto-silent' : 'auto-notify', reasons: [] };
}
