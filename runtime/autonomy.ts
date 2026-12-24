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

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  value !== null &&
  typeof value === 'object' &&
  !Array.isArray(value) &&
  (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null);

const isStringArray = (value: unknown): value is string[] =>
  Array.isArray(value) && value.every((entry): entry is string => typeof entry === 'string');

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

const TIER_APPROVE_LABELS = new Set(['rt:tier-approve', 'ss:tier-approve']);

function assertAutonomyFilePath(name: 'defaultsPath' | 'hostPath', value: unknown): asserts value is string {
  if (typeof value !== 'string' || value.trim().length === 0 || value.includes('\0')) {
    throw new TypeError(`${name} must be a non-empty string`);
  }
}

// Errors name only the key or the file path, never host values or file content.
async function readHost(path: string): Promise<Record<string, unknown>> {
  let text: string;
  try { text = await readFile(path, 'utf8'); }
  catch (err: unknown) { if ((err as NodeJS.ErrnoException).code === 'ENOENT') return {}; throw err; }
  let host: unknown;
  try { host = JSON.parse(text); }
  catch { throw new Error(`Host autonomy file is not valid JSON: ${path}`); }
  if (!isPlainObject(host)) throw new Error(`Host autonomy file must contain a JSON object: ${path}`);
  return host;
}

// Tighten-only merge: lists intersect with the defaults, the TTL takes the minimum, and the approver may only move to owner.
// Entries the host adds beyond the defaults are ignored and listed.
export async function loadAutonomy(
  options?: { defaultsPath?: string; hostPath?: string } | null,
): Promise<{ autonomy: AutonomyConfig; ignored: string[] }> {
  const resolved = options ?? {};
  const defaultsPath = resolved.defaultsPath === undefined ? DEFAULTS_PATH : resolved.defaultsPath;
  const hostPath = resolved.hostPath === undefined ? HOST_PATH : resolved.hostPath;
  assertAutonomyFilePath('defaultsPath', defaultsPath);
  assertAutonomyFilePath('hostPath', hostPath);
  const text = await readFile(defaultsPath, 'utf8');
  let defaults: unknown;
  try { defaults = JSON.parse(text); }
  catch { throw new Error(`Defaults autonomy file is not valid JSON: ${defaultsPath}`); }
  if (!isPlainObject(defaults)) throw new Error(`Defaults autonomy file must contain a JSON object: ${defaultsPath}`);
  return mergeAutonomy(defaults as AutonomyConfig, await readHost(hostPath));
}

/** The tighten-only merge itself, shared with `solosteward init` so written overrides follow the same rules. */
export function mergeAutonomy(
  defaults: AutonomyConfig,
  host: Record<string, unknown>,
): { autonomy: AutonomyConfig; ignored: string[] } {
  if (!isPlainObject(defaults)) throw new Error('Defaults autonomy config must be a plain object');
  if (!isPlainObject(host)) throw new Error('Host autonomy config must be a plain object');
  for (const key of LIST_KEYS) {
    if (!isStringArray(defaults[key])) {
      throw new Error(`Defaults autonomy list must be an array of strings: ${key}`);
    }
  }
  if (typeof defaults.notifyTtlDays !== 'number' || !Number.isFinite(defaults.notifyTtlDays) || defaults.notifyTtlDays < 0) {
    throw new Error('Defaults autonomy value must be a finite number >= 0: notifyTtlDays');
  }
  if (typeof defaults.safetyApprover !== 'string' || defaults.safetyApprover.trim().length === 0) {
    throw new Error('Defaults autonomy value must be a non-empty string: safetyApprover');
  }
  const autonomy: AutonomyConfig = {
    ...defaults,
    kinds: [...defaults.kinds],
    silentKinds: [...defaults.silentKinds],
    silentPaths: [...defaults.silentPaths],
  };
  const ignored = new Set<string>();
  for (const [key, value] of Object.entries(host)) {
    if ((LIST_KEYS as readonly string[]).includes(key)) {
      if (!isStringArray(value)) {
        throw new Error(`Host autonomy list must be an array of strings: ${key}`);
      }
      const defaultList = defaults[key] as string[];
      autonomy[key] = defaultList.filter((entry) => value.includes(entry));
      for (const entry of value) {
        if (!defaultList.includes(entry)) ignored.add(`${key}:${entry}`);
      }
    } else if (key === 'notifyTtlDays') {
      if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) throw new Error(`Host autonomy value must be a number >= 0: ${key}`);
      autonomy[key] = Math.min(defaults[key], value);
    } else if (key === 'safetyApprover') {
      if (typeof value !== 'string') throw new Error(`Host autonomy value must be a string: ${key}`);
      if (value === 'owner' && defaults[key] === 'decider') autonomy[key] = value;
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
  if (typeof raw !== 'string' || raw.length === 0 || raw.includes('\0')) return null;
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

/** Pure tier function: first matching rule wins. Safety files are derived from the live paths only. */
export function autonomyTier(action: AutonomyAction, autonomy: AutonomyConfig): AutonomyTierResult {
  if (!isRecord(action)) return approve(['invalid-action']);
  if (!isRecord(autonomy)) return approve(['invalid-autonomy']);
  if (!isStringArray(action.paths)) return approve(['invalid-paths']);
  const { kind, category, production, revert, revertOf, labels, risk, paths } = action;
  if (!Array.isArray(autonomy.kinds) || !autonomy.kinds.includes(kind)) return approve(['kind-not-allowed']);
  if (category && ASK_CATEGORIES.includes(category as AskCategory)) return approve([`closed-category:${category}`]);
  if (production) return approve([`production:${production}`]);
  if (revert === false) return approve(['irreversible']);
  const files = safetyFiles(paths);
  if (files.length > 0) return { ...approve(files.map((path) => `safety-file:${path}`)), approver: autonomy.safetyApprover };
  if (labels !== undefined && !Array.isArray(labels)) return approve(['invalid-labels']);
  if (Array.isArray(labels) && labels.some((label) => TIER_APPROVE_LABELS.has(label))) return approve(['owner-override']);
  if (risk === 'risk:high') return approve(['risk-high']);
  const silent = Array.isArray(autonomy.silentKinds) && autonomy.silentKinds.includes(kind) &&
    risk === 'risk:low' && paths.length > 0 && !revertOf &&
    Array.isArray(autonomy.silentPaths) &&
    paths.every((path) => autonomy.silentPaths.some((glob) => globMatches(path, glob)));
  return { tier: silent ? 'auto-silent' : 'auto-notify', reasons: [] };
}
