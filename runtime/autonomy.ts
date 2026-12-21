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

// Errors name only the key or the file path, never host values or file content.
async function readHost(path: string): Promise<Record<string, unknown>> {
  let text: string;
  try { text = await readFile(path, 'utf8'); }
  catch (err: unknown) { if ((err as NodeJS.ErrnoException).code === 'ENOENT') return {}; throw err; }
  let host: unknown;
  try { host = JSON.parse(text); }
  catch { throw new Error(`Host autonomy file is not valid JSON: ${path}`); }
  if (host === null || typeof host !== 'object' || Array.isArray(host)) throw new Error(`Host autonomy file must contain a JSON object: ${path}`);
  return host as Record<string, unknown>;
}

// Tighten-only merge: lists intersect with the defaults, the TTL takes the minimum, and the approver may only move to owner.
// Entries the host adds beyond the defaults are ignored and listed.
export async function loadAutonomy({
  defaultsPath = DEFAULTS_PATH,
  hostPath = HOST_PATH,
}: { defaultsPath?: string; hostPath?: string } = {}): Promise<{ autonomy: AutonomyConfig; ignored: string[] }> {
  const defaults = JSON.parse(await readFile(defaultsPath, 'utf8')) as AutonomyConfig;
  return mergeAutonomy(defaults, await readHost(hostPath));
}

/** The tighten-only merge itself, shared with `roundtable init` so written overrides follow the same rules. */
export function mergeAutonomy(
  defaults: AutonomyConfig,
  host: Record<string, unknown>,
): { autonomy: AutonomyConfig; ignored: string[] } {
  const autonomy: AutonomyConfig = { ...defaults };
  const ignored: string[] = [];
  for (const [key, value] of Object.entries(host)) {
    if ((LIST_KEYS as readonly string[]).includes(key)) {
      if (!Array.isArray(value) || !value.every((entry): entry is string => typeof entry === 'string')) {
        throw new Error(`Host autonomy list must be an array of strings: ${key}`);
      }
      const defaultList = defaults[key] as string[];
      autonomy[key] = defaultList.filter((entry) => value.includes(entry));
      ignored.push(...value.filter((entry) => !defaultList.includes(entry)).map((entry) => `${key}:${entry}`));
    } else if (key === 'notifyTtlDays') {
      if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) throw new Error(`Host autonomy value must be a number >= 0: ${key}`);
      autonomy[key] = Math.min(defaults[key], value);
    } else if (key === 'safetyApprover') {
      if (typeof value !== 'string') throw new Error(`Host autonomy value must be a string: ${key}`);
      if (value === 'owner' && defaults[key] === 'decider') autonomy[key] = value;
      else ignored.push(key);
    } else {
      ignored.push(key);
    }
  }
  return { autonomy, ignored };
}

// Glob segments: `**` matches any depth (including zero segments), `*` matches within one segment.
const segmentMatches = (pattern: string, segment: string): boolean =>
  new RegExp(`^${pattern.split('*').map((part) => part.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('[^/]*')}$`).test(segment);

function matchSegments(patterns: string[], segments: string[]): boolean {
  if (patterns.length === 0) return segments.length === 0;
  if (patterns[0] === '**') return matchSegments(patterns.slice(1), segments) || (segments.length > 0 && matchSegments(patterns, segments.slice(1)));
  return segments.length > 0 && segmentMatches(patterns[0], segments[0]) && matchSegments(patterns.slice(1), segments.slice(1));
}

const globMatches = (path: string, glob: string): boolean => matchSegments(glob.split('/'), path.split('/'));

const approve = (reasons: string[]): AutonomyTierResult => ({ tier: 'approve-first', reasons });

/** Pure tier function: first matching rule wins. Safety files are derived from the live paths only. */
export function autonomyTier(action: AutonomyAction, autonomy: AutonomyConfig): AutonomyTierResult {
  const { kind, category, production, revert, revertOf, labels = [], risk, paths } = action;
  if (!autonomy.kinds.includes(kind)) return approve(['kind-not-allowed']);
  if (category && ASK_CATEGORIES.includes(category as AskCategory)) return approve([`closed-category:${category}`]);
  if (production) return approve([`production:${production}`]);
  if (revert === false) return approve(['irreversible']);
  const files = safetyFiles(paths);
  if (files.length > 0) return { ...approve(files.map((path) => `safety-file:${path}`)), approver: autonomy.safetyApprover };
  if (labels.includes('rt:tier-approve')) return approve(['owner-override']);
  if (risk === 'risk:high') return approve(['risk-high']);
  const silent = autonomy.silentKinds.includes(kind) && risk === 'risk:low' && paths.length > 0 && !revertOf &&
    paths.every((path) => autonomy.silentPaths.some((glob) => globMatches(path, glob)));
  return { tier: silent ? 'auto-silent' : 'auto-notify', reasons: [] };
}
