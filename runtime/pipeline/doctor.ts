import { readFile, realpath } from 'node:fs/promises';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { executableOnPath, splitPath } from './env.ts';
import { refuse, ROLE_NAMES, type DoctorDeps, type Settings } from './types.ts';

const DEFAULT_SILENT_PATHS = ['docs/**'];
export const DEFAULT_IMPLEMENTER_ATTEMPTS = 3;
/** Cap dense walks so a hostile length cannot hang doctor on sparse holes. */
const MAX_DENSE = 100_000;

type Field = { state: 'missing' | 'unreadable' | 'value'; value?: unknown };
type RealpathFn = (p: string) => Promise<string>;

export async function loadSettings(workspace: string): Promise<Settings> {
  if (!isNonBlankPath(workspace)) refuse('invalid workspace');
  let primary: string;
  let legacy: string;
  try {
    primary = join(workspace, '.solosteward', 'settings.json');
    legacy = join(workspace, '.roundtable', 'settings.json');
  } catch {
    refuse('invalid workspace');
  }
  let raw: unknown;
  try {
    raw = await readFile(primary, 'utf8');
  } catch {
    try {
      raw = await readFile(legacy, 'utf8');
    } catch {
      refuse('missing .solosteward/settings.json');
    }
  }
  if (typeof raw !== 'string') refuse('invalid .solosteward/settings.json');
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    refuse('invalid .solosteward/settings.json');
  }
  return normalizeSettings(parsed as Settings);
}

/** Plain data or a null-prototype dictionary. Revoked proxies and class instances are not. */
function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null) return false;
  try {
    if (Array.isArray(value)) return false;
    const proto = Object.getPrototypeOf(value);
    return proto === Object.prototype || proto === null;
  } catch {
    return false;
  }
}

function isArray(value: unknown): value is unknown[] {
  try {
    return Array.isArray(value);
  } catch {
    return false;
  }
}

/** Own-property read. Inherited keys stay invisible; a throwing getter is unreadable, never a TypeError. */
function readField(record: object, key: string): Field {
  try {
    if (!Object.hasOwn(record, key)) return { state: 'missing' };
  } catch {
    return { state: 'unreadable' };
  }
  try {
    return { state: 'value', value: (record as Record<string, unknown>)[key] };
  } catch {
    return { state: 'unreadable' };
  }
}

function readRequired(record: object, key: string, message: string): unknown {
  const field = readField(record, key);
  if (field.state !== 'value') refuse(message);
  return field.value;
}

function requirePlain(record: object, key: string, message: string): Record<string, unknown> {
  const value = readRequired(record, key, message);
  if (!isPlainObject(value)) refuse(message);
  return value;
}

function writeOwn(record: object, key: string, value: unknown): boolean {
  try {
    (record as Record<string, unknown>)[key] = value;
    return true;
  } catch {
    return false;
  }
}

function arrayLength(value: object): number | undefined {
  let length: unknown;
  try {
    length = (value as { length?: unknown }).length;
  } catch {
    return undefined;
  }
  if (typeof length !== 'number' || !Number.isInteger(length) || length < 0 || length > MAX_DENSE) return undefined;
  return length;
}

function isNonBlankPath(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  try {
    return value.trim() !== '' && !value.includes('\0');
  } catch {
    return false;
  }
}

function nonBlankString(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  try {
    return value.trim().length > 0;
  } catch {
    return false;
  }
}

function isRequiredCheck(value: unknown): boolean {
  if (typeof value !== 'string') return false;
  try {
    return value.trim().length > 0 && !value.includes('\0');
  } catch {
    return false;
  }
}

/**
 * Own indexes in order. Holes and inherited indexes are omitted.
 * A throwing element getter or unreadable length fails the whole read so callers can refuse.
 */
function ownDense(value: unknown): unknown[] | undefined {
  if (!isArray(value)) return undefined;
  const length = arrayLength(value);
  if (length === undefined) return undefined;
  const out: unknown[] = [];
  for (let i = 0; i < length; i++) {
    const field = readField(value, String(i));
    if (field.state === 'unreadable') return undefined;
    if (field.state !== 'value') continue;
    out.push(field.value);
  }
  return out;
}

/** Silent-path entries that throw, are holes, or are not usable strings are dropped, never leaked. */
function collectSilentPaths(value: unknown): string[] {
  if (!isArray(value)) return [];
  const length = arrayLength(value);
  if (length === undefined) return [];
  const out: string[] = [];
  for (let i = 0; i < length; i++) {
    const field = readField(value, String(i));
    if (field.state === 'value' && isNonBlankPath(field.value)) out.push(field.value);
  }
  return out;
}

function assertSettingsShape(settings: unknown): asserts settings is Settings {
  if (!isPlainObject(settings)) refuse('invalid .solosteward/settings.json');
  for (const section of ['e2e', 'merge', 'limits', 'roles'] as const) {
    const field = readField(settings, section);
    if (field.state !== 'value' || !isPlainObject(field.value)) refuse(`missing or invalid settings.${section}`);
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
  const merge = requirePlain(settings, 'merge', 'missing or invalid settings.merge');
  const silentField = readField(merge, 'silentPaths');
  if (silentField.state === 'unreadable') refuse('missing or invalid settings.merge');
  const silentPaths = silentField.state === 'value' ? collectSilentPaths(silentField.value) : [];
  const nextSilent = silentPaths.length ? silentPaths : [...DEFAULT_SILENT_PATHS];
  if (!writeOwn(merge, 'silentPaths', nextSilent)) refuse('missing or invalid settings.merge');

  const limits = requirePlain(settings, 'limits', 'missing or invalid settings.limits');
  const attemptsField = readField(limits, 'implementerAttempts');
  if (attemptsField.state === 'unreadable') refuse('missing or invalid settings.limits');
  const attempts = attemptsField.state === 'value' ? attemptsField.value : undefined;
  if (attempts == null && !writeOwn(limits, 'implementerAttempts', DEFAULT_IMPLEMENTER_ATTEMPTS)) {
    refuse('missing or invalid settings.limits');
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

function requireResolved(value: unknown, message: string): string {
  if (!isNonBlankPath(value)) refuse(message);
  return value;
}

function validateRequiredChecks(value: unknown): void {
  const message = 'empty merge.requiredChecks';
  if (!isArray(value)) refuse(message);
  const length = arrayLength(value);
  // Holes must fail: Array.prototype.some skips them, so `[,]` would otherwise pass.
  if (length === undefined || length === 0) refuse(message);
  for (let i = 0; i < length; i++) {
    const field = readField(value, String(i));
    if (field.state !== 'value' || !isRequiredCheck(field.value)) refuse(message);
  }
}

function pathDirsFrom(value: unknown[] | undefined): string[] {
  if (value === undefined) return splitPath(process.env.PATH);
  const items = ownDense(value);
  if (items === undefined) refuse('invalid pathEntries');
  const dirs: string[] = [];
  for (const entry of items) {
    if (!isNonBlankPath(entry)) continue;
    dirs.push(entry);
  }
  return dirs;
}

export async function doctor(deps: DoctorDeps): Promise<void> {
  if (!isPlainObject(deps)) refuse('invalid doctor deps');

  const settingsField = readField(deps, 'settings');
  if (settingsField.state === 'unreadable') refuse('invalid doctor deps');
  const settings = normalizeSettings((settingsField.state === 'value' ? settingsField.value : undefined) as Settings);

  const realpathField = readField(deps, 'realpathFn');
  if (realpathField.state === 'unreadable') refuse('invalid realpathFn');
  const realpathValue = realpathField.state === 'value' ? realpathField.value : undefined;
  if (realpathValue !== undefined && typeof realpathValue !== 'function') refuse('invalid realpathFn');
  const realpathFn: RealpathFn = typeof realpathValue === 'function' ? (realpathValue as RealpathFn) : realpath;

  const pathField = readField(deps, 'pathEntries');
  if (pathField.state === 'unreadable') refuse('invalid pathEntries');
  const pathValue = pathField.state === 'value' ? pathField.value : undefined;
  if (pathValue !== undefined && !isArray(pathValue)) refuse('invalid pathEntries');
  const pathDirs = pathDirsFrom(pathValue === undefined ? undefined : pathValue);

  const e2e = requirePlain(settings, 'e2e', 'missing or invalid settings.e2e');
  if (!nonBlankString(readRequired(e2e, 'command', 'empty end-to-end command'))) refuse('empty end-to-end command');
  if (!nonBlankString(readRequired(e2e, 'checkName', 'empty end-to-end check name'))) {
    refuse('empty end-to-end check name');
  }

  const merge = requirePlain(settings, 'merge', 'missing or invalid settings.merge');
  validateRequiredChecks(readRequired(merge, 'requiredChecks', 'empty merge.requiredChecks'));

  const limits = requirePlain(settings, 'limits', 'missing or invalid settings.limits');
  const usageCap = readRequired(limits, 'usageCap', 'invalid usage cap');
  if (typeof usageCap !== 'number' || !Number.isFinite(usageCap) || usageCap < 0) refuse('invalid usage cap');
  const acceptanceRounds = readRequired(limits, 'acceptanceRounds', 'acceptanceRounds must be a finite number >= 1');
  if (typeof acceptanceRounds !== 'number' || !Number.isFinite(acceptanceRounds) || acceptanceRounds < 1) {
    refuse('acceptanceRounds must be a finite number >= 1');
  }
  const maxTurns = readRequired(limits, 'maxTurns', 'maxTurns must be a finite number >= 1');
  if (typeof maxTurns !== 'number' || !Number.isFinite(maxTurns) || maxTurns < 1) {
    refuse('maxTurns must be a finite number >= 1');
  }
  const implementerAttempts = readRequired(limits, 'implementerAttempts', 'implementerAttempts must be a finite number >= 1');
  if (typeof implementerAttempts !== 'number' || !Number.isFinite(implementerAttempts) || implementerAttempts < 1) {
    refuse('implementerAttempts must be a finite number >= 1');
  }
  const pause = readRequired(limits, 'usagePausePercent', 'usagePausePercent outside 1–99');
  if (typeof pause !== 'number' || !Number.isFinite(pause) || pause < 1 || pause > 99) {
    refuse('usagePausePercent outside 1–99');
  }

  const heartbeatField = readField(settings, 'heartbeat');
  if (heartbeatField.state === 'unreadable') refuse('invalid heartbeat');
  if (heartbeatField.state === 'value' && heartbeatField.value !== undefined) {
    if (!isPlainObject(heartbeatField.value)) refuse('invalid heartbeat');
    const issueField = readField(heartbeatField.value, 'issue');
    if (issueField.state === 'unreadable') refuse('invalid heartbeat.issue');
    if (issueField.state === 'value') {
      const issue = issueField.value;
      if (typeof issue !== 'number' || !Number.isSafeInteger(issue) || issue < 1) refuse('invalid heartbeat.issue');
    }
  }

  const roles = requirePlain(settings, 'roles', 'missing or invalid settings.roles');
  for (const role of ROLE_NAMES) {
    const rowField = readField(roles, role);
    if (rowField.state !== 'value' || !isPlainObject(rowField.value)) refuse(`missing role ${role}`);
    const row = rowField.value;
    const modeField = readField(row, 'mode');
    if (modeField.state === 'unreadable') refuse(`unknown mode for role ${role}: [unknown]`);
    const mode = modeField.state === 'value' ? modeField.value : undefined;
    if (mode === 'dispatch') {
      const model = readField(row, 'model');
      if (model.state !== 'value' || !nonBlankString(model.value)) refuse(`empty model for dispatch role ${role}`);
      const harness = readField(row, 'harness');
      if (harness.state === 'unreadable') refuse(`missing role ${role}`);
      if (harness.state === 'value' && harness.value === 'grok') {
        let ok = false;
        try {
          ok = await executableOnPath('grok', pathDirs);
        } catch {
          ok = false;
        }
        if (!ok) refuse('missing grok binary for dispatch role');
      }
    } else if (mode === 'native') {
      const nativeField = readField(deps, 'native');
      if (nativeField.state === 'unreadable' || nativeField.state !== 'value' || !nativeField.value) {
        refuse('missing native runner for native role');
      }
    } else {
      refuse(`unknown mode for role ${role}: ${formatMode(mode)}`);
    }
  }

  const entryField = readField(deps, 'entryPath');
  if (entryField.state === 'unreadable' || entryField.state !== 'value' || !isNonBlankPath(entryField.value)) {
    refuse('unresolvable entry path');
  }
  const workspaceField = readField(deps, 'workspace');
  if (workspaceField.state === 'unreadable' || workspaceField.state !== 'value' || !isNonBlankPath(workspaceField.value)) {
    refuse('unresolvable workspace');
  }

  let resolvedEntry: unknown;
  try {
    resolvedEntry = await realpathFn(entryField.value);
  } catch {
    refuse('unresolvable entry path');
  }
  let resolvedWorkspace: unknown;
  try {
    resolvedWorkspace = await realpathFn(workspaceField.value);
  } catch {
    refuse('unresolvable workspace');
  }
  const safeEntry = requireResolved(resolvedEntry, 'unresolvable entry path');
  const safeWorkspace = requireResolved(resolvedWorkspace, 'unresolvable workspace');
  let inside = false;
  try {
    inside = pathInside(safeEntry, safeWorkspace);
  } catch {
    refuse('unresolvable entry path');
  }
  if (inside) refuse('resolved entry inside project checkout');
}
