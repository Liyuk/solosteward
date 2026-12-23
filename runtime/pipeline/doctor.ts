import { readFile, realpath } from 'node:fs/promises';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { executableOnPath, splitPath } from './env.ts';
import { refuse, ROLE_NAMES, type DoctorDeps, type Settings } from './types.ts';

const DEFAULT_SILENT_PATHS = ['docs/**'];
export const DEFAULT_IMPLEMENTER_ATTEMPTS = 3;

export async function loadSettings(workspace: string): Promise<Settings> {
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
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function assertSettingsShape(settings: unknown): asserts settings is Settings {
  if (!isPlainObject(settings)) refuse('invalid .solosteward/settings.json');
  for (const section of ['e2e', 'merge', 'limits', 'roles'] as const) {
    if (!isPlainObject(settings[section])) refuse(`missing or invalid settings.${section}`);
  }
}

export function normalizeSettings(settings: Settings): Settings {
  assertSettingsShape(settings);
  if (!settings.merge.silentPaths?.length) {
    settings.merge.silentPaths = [...DEFAULT_SILENT_PATHS];
  }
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
  return rel !== '' && rel !== '..' && !rel.startsWith('..' + sep) && !isAbsolute(rel);
}

export async function doctor(deps: DoctorDeps): Promise<void> {
  normalizeSettings(deps.settings);
  const { settings, workspace, entryPath } = deps;
  const realpathFn = deps.realpathFn ?? realpath;

  if (!settings.e2e.command?.trim()) refuse('empty end-to-end command');
  if (!settings.e2e.checkName?.trim()) refuse('empty end-to-end check name');
  if (!settings.merge.requiredChecks?.length) refuse('empty merge.requiredChecks');

  const limits = settings.limits;
  if (!Number.isFinite(limits.usageCap) || limits.usageCap < 0) {
    refuse('invalid usage cap');
  }
  if (!Number.isFinite(limits.acceptanceRounds) || limits.acceptanceRounds < 1) {
    refuse('acceptanceRounds must be a finite number >= 1');
  }
  if (!Number.isFinite(limits.maxTurns) || limits.maxTurns < 1) {
    refuse('maxTurns must be a finite number >= 1');
  }
  if (!Number.isFinite(limits.implementerAttempts) || limits.implementerAttempts < 1) {
    refuse('implementerAttempts must be a finite number >= 1');
  }
  const pause = limits.usagePausePercent;
  if (!Number.isFinite(pause) || pause < 1 || pause > 99) {
    refuse('usagePausePercent outside 1–99');
  }
  if (settings.heartbeat?.issue !== undefined && (!Number.isInteger(settings.heartbeat.issue) || settings.heartbeat.issue < 1)) refuse('invalid heartbeat.issue');

  const pathDirs = deps.pathEntries ?? splitPath(process.env.PATH);

  for (const role of ROLE_NAMES) {
    const row = settings.roles[role];
    if (!row) refuse(`missing role ${role}`);
    if (row.mode === 'dispatch') {
      if (!row.model?.trim()) refuse(`empty model for dispatch role ${role}`);
      if (row.harness === 'grok') {
        const ok = await executableOnPath('grok', pathDirs);
        if (!ok) refuse('missing grok binary for dispatch role');
      }
    } else if (row.mode === 'native') {
      if (!deps.native) refuse('missing native runner for native role');
    } else {
      refuse(`unknown mode for role ${role}: ${String((row as { mode?: unknown }).mode)}`);
    }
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
