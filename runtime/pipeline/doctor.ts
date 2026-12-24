import { readFile, realpath } from 'node:fs/promises';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { executableOnPath, splitPath } from './env.ts';
import { refuse, ROLE_NAMES, type DoctorDeps, type Settings } from './types.ts';

const DEFAULT_SILENT_PATHS = ['docs/**'];
export const DEFAULT_IMPLEMENTER_ATTEMPTS = 3;

export async function loadSettings(workspace: string): Promise<Settings> {
  if (typeof workspace !== 'string' || workspace.includes('\0') || workspace.trim() === '') {
    refuse('invalid workspace');
  }
  const primary = join(workspace, '.solosteward', 'settings.json');
  const legacy = join(workspace, '.roundtable', 'settings.json');
  let raw: string;
  try {
    raw = await readFile(primary, 'utf8');
  } catch {
    try {
      raw = await readFile(legacy, 'utf8');
    } catch {
      refuse('missing .solosteward/settings.json');
    }
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    refuse('invalid .solosteward/settings.json');
  }
  return normalizeSettings(parsed as Settings);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function assertSettingsShape(settings: unknown): asserts settings is Settings {
  if (!isPlainObject(settings)) refuse('invalid .solosteward/settings.json');
  for (const section of ['e2e', 'merge', 'limits', 'roles'] as const) {
    if (!Object.hasOwn(settings, section) || !isPlainObject(settings[section])) {
      refuse(`missing or invalid settings.${section}`);
    }
  }
}

function formatMode(mode: unknown): string {
  if (mode === null) return 'null';
  switch (typeof mode) {
    case 'string':
    case 'number':
    case 'boolean':
    case 'bigint':
    case 'undefined':
      return String(mode);
    case 'symbol':
      return Symbol.prototype.toString.call(mode);
    case 'function':
      return '[function]';
    default:
      try {
        return Object.prototype.toString.call(mode);
      } catch {
        return '[unknown]';
      }
  }
}

export function normalizeSettings(settings: Settings): Settings {
  assertSettingsShape(settings);
  const silentPaths = Array.isArray(settings.merge.silentPaths)
    ? settings.merge.silentPaths.filter(
        (p): p is string => typeof p === 'string' && !p.includes('\0') && p.trim().length > 0,
      )
    : [];
  settings.merge.silentPaths = silentPaths.length ? silentPaths : [...DEFAULT_SILENT_PATHS];
  if (settings.limits.implementerAttempts == null) {
    settings.limits.implementerAttempts = DEFAULT_IMPLEMENTER_ATTEMPTS;
  }
  return settings;
}

function pathInside(child: string, root: string): boolean {
  const c = resolve(child);
  const r = resolve(root);
  if (c === r) return true;
  const rel = relative(r, c);
  return (
    rel !== '' &&
    !isAbsolute(rel) &&
    rel !== '..' &&
    !rel.startsWith('..' + sep) &&
    !rel.startsWith('../') &&
    !rel.startsWith('..\\')
  );
}

export async function doctor(deps: DoctorDeps): Promise<void> {
  if (!isPlainObject(deps)) refuse('invalid doctor deps');
  normalizeSettings(deps.settings);
  const { settings, workspace, entryPath } = deps;
  if (deps.realpathFn !== undefined && typeof deps.realpathFn !== 'function') refuse('invalid realpathFn');
  if (deps.pathEntries !== undefined && !Array.isArray(deps.pathEntries)) refuse('invalid pathEntries');
  const realpathFn = deps.realpathFn ?? realpath;

  if (typeof settings.e2e.command !== 'string' || !settings.e2e.command.trim()) {
    refuse('empty end-to-end command');
  }
  if (typeof settings.e2e.checkName !== 'string' || !settings.e2e.checkName.trim()) {
    refuse('empty end-to-end check name');
  }
  if (
    !Array.isArray(settings.merge.requiredChecks) ||
    settings.merge.requiredChecks.length === 0 ||
    settings.merge.requiredChecks.some((c) => typeof c !== 'string' || !c.trim())
  ) {
    refuse('empty merge.requiredChecks');
  }

  const limits = settings.limits;
  if (typeof limits.usageCap !== 'number' || !Number.isFinite(limits.usageCap) || limits.usageCap < 0) {
    refuse('invalid usage cap');
  }
  if (
    typeof limits.acceptanceRounds !== 'number' ||
    !Number.isFinite(limits.acceptanceRounds) ||
    limits.acceptanceRounds < 1
  ) {
    refuse('acceptanceRounds must be a finite number >= 1');
  }
  if (typeof limits.maxTurns !== 'number' || !Number.isFinite(limits.maxTurns) || limits.maxTurns < 1) {
    refuse('maxTurns must be a finite number >= 1');
  }
  if (
    typeof limits.implementerAttempts !== 'number' ||
    !Number.isFinite(limits.implementerAttempts) ||
    limits.implementerAttempts < 1
  ) {
    refuse('implementerAttempts must be a finite number >= 1');
  }
  const pause = limits.usagePausePercent;
  if (typeof pause !== 'number' || !Number.isFinite(pause) || pause < 1 || pause > 99) {
    refuse('usagePausePercent outside 1–99');
  }
  if (Object.hasOwn(settings, 'heartbeat') && settings.heartbeat !== undefined) {
    if (!isPlainObject(settings.heartbeat)) refuse('invalid heartbeat');
    if (Object.hasOwn(settings.heartbeat, 'issue')) {
      const issue = settings.heartbeat.issue;
      if (typeof issue !== 'number' || !Number.isSafeInteger(issue) || issue < 1) refuse('invalid heartbeat.issue');
    }
  }

  const pathDirs = deps.pathEntries ?? splitPath(process.env.PATH);

  for (const role of ROLE_NAMES) {
    const row = Object.hasOwn(settings.roles, role) ? settings.roles[role] : undefined;
    if (!isPlainObject(row)) refuse(`missing role ${role}`);
    if (row.mode === 'dispatch') {
      if (typeof row.model !== 'string' || !row.model.trim()) {
        refuse(`empty model for dispatch role ${role}`);
      }
      if (row.harness === 'grok') {
        const ok = await executableOnPath('grok', pathDirs);
        if (!ok) refuse('missing grok binary for dispatch role');
      }
    } else if (row.mode === 'native') {
      if (!deps.native) refuse('missing native runner for native role');
    } else {
      refuse(`unknown mode for role ${role}: ${formatMode((row as { mode?: unknown }).mode)}`);
    }
  }

  if (typeof entryPath !== 'string' || entryPath.includes('\0') || !entryPath.trim()) {
    refuse('unresolvable entry path');
  }
  if (typeof workspace !== 'string' || workspace.includes('\0') || !workspace.trim()) {
    refuse('unresolvable workspace');
  }

  let resolvedEntry: string;
  try {
    resolvedEntry = await realpathFn(entryPath);
  } catch {
    refuse('unresolvable entry path');
  }
  let resolvedWorkspace: string;
  try {
    resolvedWorkspace = await realpathFn(workspace);
  } catch {
    refuse('unresolvable workspace');
  }
  if (pathInside(resolvedEntry, resolvedWorkspace)) {
    refuse('resolved entry inside project checkout');
  }
}
