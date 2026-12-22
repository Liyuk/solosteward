import { readFile, realpath } from 'node:fs/promises';
import { join, relative, resolve } from 'node:path';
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

export function normalizeSettings(settings: Settings): Settings {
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
  return rel !== '' && !rel.startsWith('..') && !rel.includes('..');
}

export async function doctor(deps: DoctorDeps): Promise<void> {
  normalizeSettings(deps.settings);
  const { settings, workspace, entryPath } = deps;
  const realpathFn = deps.realpathFn ?? realpath;

  if (!settings.e2e.command?.trim()) refuse('empty end-to-end command');
  if (!settings.e2e.checkName?.trim()) refuse('empty end-to-end check name');
  if (!settings.merge.requiredChecks?.length) refuse('empty merge.requiredChecks');

  const limits = settings.limits;
  if (limits.usageCap == null || Number.isNaN(Number(limits.usageCap))) {
    refuse('missing usage cap');
  }
  if (limits.acceptanceRounds < 1) refuse('acceptanceRounds below 1');
  if (limits.maxTurns < 1) refuse('maxTurns below 1');
  if (limits.implementerAttempts == null || limits.implementerAttempts < 1) {
    refuse('implementerAttempts below 1');
  }
  const pause = limits.usagePausePercent;
  if (pause < 1 || pause > 99) refuse('usagePausePercent outside 1–99');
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
