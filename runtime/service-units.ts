/** Pure launchd plist and systemd unit rendering and placeholder-validation helpers. */
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

import { unitEntryPath } from './upgrade.ts';

export const LAUNCHD_SUPERVISOR = 'launchd';
export const LAUNCHD_SUPERVISOR_LABEL = 'io.solosteward.supervisor';
export const SYSTEMD_UNIT_NAME = 'solosteward.service';
export const TCC_PROTECTED_DIRS = Object.freeze(['Documents', 'Desktop', 'Downloads'] as const);
export const TCC_DIAGNOSTIC_COMMAND = 'log show --predicate \'subsystem == "com.apple.TCC"\' --last 10m';

const HOMEBREW_CELLAR_NODE_RE = /^(\/opt\/homebrew|\/usr\/local)\/Cellar\/([^/]+)\/[^/]+\/bin\/node$/;

const UNIT_TEMPLATE_URL = new URL('../deploy/systemd/user/solosteward.service', import.meta.url);
const ROLLBACK_UNIT_TEMPLATE_URL = new URL('../deploy/systemd/user/solosteward-rollback.service', import.meta.url);

export type UnitInput = { workspace: string; entry: string };

export type LaunchdPlistInput = { workspace: string; releasesRoot: string; nodePath?: string; home?: string };

export type GlobalServiceUnitInput = {
  releasesRoot: string;
  logDir: string;
  nodePath?: string;
  workingDirectory?: string;
  home?: string;
};

const INVALID_XML_CONTROL_RE = /[\u0000-\u0008\u000B\u000C\u000E-\u001F]/;

const HOME_CONTROL_RE = /[\r\n\0]/;

/** Format untrusted values, including Symbol and null-prototype objects, without throwing. */
function describe(value: unknown): string {
  try {
    if (typeof value === 'string') return value.includes('\0') ? value.split('\0').join('\\0') : value;
    if (typeof value === 'symbol') return Symbol.prototype.toString.call(value);
    if (value === null) return 'null';
    if (value === undefined) return 'undefined';
    if (typeof value === 'number') {
      if (Number.isNaN(value)) return 'NaN';
      if (value === Infinity) return 'Infinity';
      if (value === -Infinity) return '-Infinity';
      return String(value);
    }
    if (typeof value === 'boolean' || typeof value === 'bigint') return String(value);
    if (typeof value === 'function') return '[function]';
    return Object.prototype.toString.call(value);
  } catch {
    return 'unknown';
  }
}

/** Format thrown values, including Symbol, null, and null-prototype objects, without throwing. */
function errorText(err: unknown): string {
  try {
    if (err instanceof Error) {
      const message = err.message;
      if (typeof message === 'string') return message.includes('\0') ? message.split('\0').join('\\0') : message;
      return describe(message);
    }
  } catch {
    return describe(err);
  }
  return describe(err);
}

/** Plain data or a null-prototype dictionary. Arrays, class instances, and exotics are rejected. */
function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  try {
    const proto = Object.getPrototypeOf(value);
    return proto === Object.prototype || proto === null;
  } catch {
    return false;
  }
}

function readOwn(record: object, key: string): unknown {
  try {
    return (record as Record<string, unknown>)[key];
  } catch (err) {
    throw new Error(`${key} is malformed (${errorText(err)})`);
  }
}

function plainInput(input: unknown): Record<string, unknown> {
  if (!isPlainRecord(input)) {
    throw new Error(`input must be an object (${describe(input)})`);
  }
  return input;
}

function assertValidPath(name: string, value: unknown): string {
  if (typeof value !== 'string') {
    throw new Error(`${name} must be a non-blank string without CR, LF, or NUL (${describe(value)})`);
  }
  if (!value.trim()) {
    throw new Error(`${name} must not be empty`);
  }
  if (HOME_CONTROL_RE.test(value)) {
    throw new Error(`${name} must not contain CR, LF, or NUL characters`);
  }
  return value;
}

function optionalPath(value: unknown, fallback: string): unknown {
  return value == null ? fallback : value;
}

/** Blank, whitespace-only, NUL, or non-string home falls back to `homedir()`; padded home is trimmed. */
function normalizedHome(home: unknown): string {
  if (typeof home !== 'string' || !home.trim() || home.includes('\0')) return homedir();
  return home.trim();
}

function serviceLocalBin(home: unknown): string | undefined {
  if (typeof home === 'symbol') {
    throw new Error(`home must be a string without CR, LF, or NUL (${describe(home)})`);
  }
  if (typeof home !== 'string') return undefined;
  if (HOME_CONTROL_RE.test(home)) {
    throw new Error('home must not contain CR, LF, or NUL characters');
  }
  const trimmed = home.trim();
  return trimmed ? join(trimmed, '.local', 'bin') : undefined;
}

function escapeSystemdSpecifiers(value: string): string {
  return value.replaceAll('%', '%%');
}

function escapeSystemdDoubleQuoted(value: string): string {
  return escapeSystemdSpecifiers(value.replace(/["\\]/g, '\\$&'));
}

function quoteSystemdArg(value: string): string {
  const escaped = escapeSystemdSpecifiers(value);
  return /[\s"'\\]/.test(value) ? `"${escapeSystemdDoubleQuoted(value)}"` : escaped;
}

function assertNoUnresolvedPlaceholders(content: string): void {
  const executable = content
    .split('\n')
    .filter((line) => line.trim() && !line.trimStart().startsWith('#'))
    .join('\n');
  if (/<[a-z-]+>/.test(executable)) throw new Error('unresolved systemd unit placeholder');
}

function defaultServicePath(nodePath: string, home: unknown = homedir()): string {
  const localBin = serviceLocalBin(home);
  const candidates = [
    dirname(nodePath),
    ...(localBin ? [localBin] : []),
    '/opt/homebrew/bin',
    '/usr/local/bin',
    '/usr/bin',
    '/bin',
    '/usr/sbin',
    '/sbin',
  ];
  const seen = new Set<string>();
  const entries: string[] = [];
  for (const entry of candidates) {
    if (!entry || seen.has(entry)) continue;
    seen.add(entry);
    entries.push(entry);
  }
  return entries.join(':');
}

function escapeXml(value: string): string {
  if (INVALID_XML_CONTROL_RE.test(value)) {
    throw new Error('launchd plist value must not contain invalid XML 1.0 control characters');
  }
  return value.replace(/[<>&]/g, (c) => `&#${c.charCodeAt(0)};`);
}

function renderLaunchdPlistXml(options: {
  label: string;
  args: string[];
  workingDirectory?: string;
  stdoutPath: string;
  stderrPath: string;
  throttleInterval: number;
  pathValue: string;
}): string {
  const row = (s: string) => `\t<string>${escapeXml(s)}</string>`;
  return [
    '<?xml version="1.0" encoding="UTF-8"?><plist version="1.0"><dict>',
    '\t<key>Label</key>', row(options.label),
    '\t<key>ProgramArguments</key>', '\t<array>',
    ...options.args.map((a) => `\t\t${row(a)}`),
    '\t</array>',
    ...(options.workingDirectory ? ['\t<key>WorkingDirectory</key>', `\t${row(options.workingDirectory)}`] : []),
    '\t<key>StandardOutPath</key>', `\t${row(options.stdoutPath)}`,
    '\t<key>StandardErrorPath</key>', `\t${row(options.stderrPath)}`,
    '\t<key>RunAtLoad</key>', '\t<true/>',
    '\t<key>KeepAlive</key>',
    '\t<dict><key>SuccessfulExit</key><false/></dict>',
    '\t<key>ThrottleInterval</key>', `\t<integer>${options.throttleInterval}</integer>`,
    '\t<key>EnvironmentVariables</key>', '\t<dict>',
    `\t\t<key>SOLOSTEWARD_SUPERVISOR</key>`, `\t\t<string>${LAUNCHD_SUPERVISOR}</string>`,
    `\t\t<key>ROUNDTABLE_SUPERVISOR</key>`, `\t\t<string>${LAUNCHD_SUPERVISOR}</string>`,
    '\t\t<key>PATH</key>', `\t\t${row(options.pathValue)}`,
    '\t</dict>',
    '</dict></plist>',
  ].join('\n') + '\n';
}

function assertTemplate(template: unknown): string {
  if (typeof template !== 'string') {
    throw new Error(`template must be a string (${describe(template)})`);
  }
  return template;
}

/** Render a workspace systemd unit from a template and verify no unresolved placeholders remain. */
export function renderSystemdUnit(input: unknown, template: unknown = ''): string {
  const record = plainInput(input);
  const workspace = assertValidPath('workspace', readOwn(record, 'workspace'));
  const entry = assertValidPath('entry', readOwn(record, 'entry'));
  const body = assertTemplate(template);
  assertNoUnresolvedPlaceholders(body.replace(/<workspace>|<entry>/g, ''));
  return body
    .split('\n')
    .map((line) => {
      const isExecStart = line.trimStart().startsWith('ExecStart=');
      return line.replace(/<workspace>|<entry>/g, (match) => {
        const value = match === '<workspace>' ? workspace : entry;
        return isExecStart ? quoteSystemdArg(value) : escapeSystemdSpecifiers(value);
      });
    })
    .join('\n');
}

async function readTemplate(url: URL, label: string): Promise<string> {
  try {
    return await readFile(fileURLToPath(url), 'utf8');
  } catch (err) {
    if (err instanceof Error) throw err;
    throw new Error(`failed to load ${label} (${errorText(err)})`);
  }
}

/** Load the shipped systemd user unit template. */
export async function loadUnitTemplate(): Promise<string> {
  return readTemplate(UNIT_TEMPLATE_URL, 'unit template');
}

/** Load the shipped systemd rollback unit template. */
export async function loadRollbackUnitTemplate(): Promise<string> {
  return readTemplate(ROLLBACK_UNIT_TEMPLATE_URL, 'rollback unit template');
}

/** Render the global machine supervisor systemd --user unit. */
export function renderGlobalSystemdUnit(input: unknown): string {
  const record = plainInput(input);
  const releasesRoot = assertValidPath('releasesRoot', readOwn(record, 'releasesRoot'));
  const logDir = assertValidPath('logDir', readOwn(record, 'logDir'));
  const nodePath = assertValidPath('nodePath', optionalPath(readOwn(record, 'nodePath'), process.execPath));
  const home = readOwn(record, 'home');
  const entry = unitEntryPath(releasesRoot);
  const pathValue = defaultServicePath(nodePath, home);
  const execStart = `${quoteSystemdArg(nodePath)} ${quoteSystemdArg(entry)} supervise`;
  const content = [
    '[Unit]',
    'Description=SoloSteward supervisor',
    'After=network-online.target',
    '',
    '[Service]',
    'Type=simple',
    `ExecStart=${execStart}`,
    'Restart=always',
    'RestartSec=5',
    'KillMode=control-group',
    `StandardOutput=append:${escapeSystemdSpecifiers(join(logDir, 'supervisor.out.log'))}`,
    `StandardError=append:${escapeSystemdSpecifiers(join(logDir, 'supervisor.err.log'))}`,
    'Environment=SOLOSTEWARD_SUPERVISOR=systemd',
    'Environment=ROUNDTABLE_SUPERVISOR=systemd',
    `Environment="PATH=${escapeSystemdDoubleQuoted(pathValue)}"`,
    '',
    '[Install]',
    'WantedBy=default.target',
  ].join('\n') + '\n';
  assertNoUnresolvedPlaceholders(content);
  return content;
}

function pathExists(exists: unknown, candidate: string): boolean {
  if (typeof exists !== 'function') {
    throw new Error(`exists must be a function (${describe(exists)})`);
  }
  try {
    return Boolean(exists(candidate));
  } catch (err) {
    throw new Error(`exists callback failed (${errorText(err)})`);
  }
}

/** Collapse Homebrew Cellar node paths to stable `/opt/<pkg>/bin/node` or `/bin/node` symlinks. */
export function collapseHomebrewNodePath(nodePath: unknown, exists: unknown = existsSync): string {
  if (typeof nodePath !== 'string') return '';
  const match = HOMEBREW_CELLAR_NODE_RE.exec(nodePath);
  if (!match) return nodePath;
  const [, prefix, pkg] = match;
  const optCandidate = `${prefix}/opt/${pkg}/bin/node`;
  if (pathExists(exists, optCandidate)) return optCandidate;
  const binCandidate = `${prefix}/bin/node`;
  if (pathExists(exists, binCandidate)) return binCandidate;
  return optCandidate;
}

/** Return true if `nodePath` points into a versioned Homebrew Cellar directory. */
export function isHomebrewCellarNodePath(nodePath: unknown): boolean {
  return typeof nodePath === 'string' && !nodePath.includes('\0') && HOMEBREW_CELLAR_NODE_RE.test(nodePath);
}

/** Return `~/Documents`, `~/Desktop`, or `~/Downloads` when `targetPath` is inside one, else null. */
export function findTccProtectedFolder(targetPath: unknown, home: unknown = homedir()): string | null {
  if (typeof targetPath !== 'string' || !targetPath.trim() || targetPath.includes('\0')) return null;
  if (typeof home !== 'string' || !home.trim() || home.includes('\0')) return null;
  let resolvedTarget: string;
  try {
    resolvedTarget = resolve(targetPath);
  } catch {
    return null;
  }
  for (const dir of TCC_PROTECTED_DIRS) {
    let protectedRoot: string;
    try {
      protectedRoot = resolve(home, dir);
    } catch {
      return null;
    }
    if (resolvedTarget === protectedRoot || resolvedTarget.startsWith(`${protectedRoot}${sep}`)) {
      return `~/${dir}`;
    }
  }
  return null;
}

export function installedSupervisorPlistPath(home: unknown = homedir()): string {
  return join(normalizedHome(home), 'Library', 'LaunchAgents', `${LAUNCHD_SUPERVISOR_LABEL}.plist`);
}

const NAMED_XML_ENTITIES: Record<string, string> = {
  lt: '<',
  gt: '>',
  amp: '&',
  quot: '"',
  apos: "'",
};

function decodeNumericEntity(raw: string, radix: number, match: string): string {
  const cp = Number.parseInt(raw, radix);
  if (!Number.isInteger(cp) || cp < 0 || cp > 0x10ffff) return match;
  try {
    return String.fromCodePoint(cp);
  } catch {
    return match;
  }
}

function decodeBasicXmlEntities(value: string): string {
  return value.replace(/&(lt|gt|amp|quot|apos|#(\d+)|#[xX]([0-9a-fA-F]+));/g, (match, name, dec, hex) => {
    try {
      if (typeof hex === 'string') return decodeNumericEntity(hex, 16, match);
      if (typeof dec === 'string') return decodeNumericEntity(dec, 10, match);
      if (typeof name !== 'string') return match;
      return Object.prototype.hasOwnProperty.call(NAMED_XML_ENTITIES, name) ? NAMED_XML_ENTITIES[name] : match;
    } catch {
      return match;
    }
  });
}

export function extractPlistProgramArguments(plistXml: unknown): string[] {
  if (typeof plistXml !== 'string') return [];
  try {
    const match = /<key>ProgramArguments<\/key>\s*<array>([\s\S]*?)<\/array>/.exec(plistXml);
    if (!match?.[1]) return [];
    const args: string[] = [];
    for (const item of match[1].matchAll(/<string>([\s\S]*?)<\/string>/g)) {
      args.push(decodeBasicXmlEntities((item[1] ?? '').trim()));
    }
    return args;
  } catch {
    return [];
  }
}

type MacosTccWarningOptions = {
  home?: string;
  platform?: NodeJS.Platform;
  paths?: Array<{ label: string; path: string }>;
  plistPath?: string;
  /** Optional plist reader. Production callers omit it; tests use it to inject read failures. */
  readPlist?: (path: string, encoding?: string) => Promise<unknown> | unknown;
};

function readOption(record: object, key: string): unknown {
  try {
    return (record as Record<string, unknown>)[key];
  } catch {
    return undefined;
  }
}

function readErrorCode(err: unknown): string | undefined {
  try {
    if (err === null || typeof err !== 'object') return undefined;
    const code = (err as { code?: unknown }).code;
    return typeof code === 'string' ? code : undefined;
  } catch {
    return undefined;
  }
}

function entryLabel(value: unknown): string {
  if (typeof value !== 'string' || value.includes('\0')) return '';
  return value;
}

function entryPath(value: unknown): string | null {
  if (typeof value !== 'string' || !value.trim() || value.includes('\0')) return null;
  return value;
}

/** Blank, non-string, and NUL plist paths do not reach the filesystem. Blank and non-string fall back to the installed plist. */
function selectedPlistPath(raw: unknown, home: string): string | null {
  if (typeof raw !== 'string' || !raw.trim()) return installedSupervisorPlistPath(home);
  if (raw.includes('\0')) return null;
  return raw.trim();
}

export async function checkMacosTccWarnings(options: unknown = {}): Promise<string[]> {
  const opts = isPlainRecord(options) ? options : {};
  const platformRaw = readOption(opts, 'platform');
  const platform = platformRaw == null ? process.platform : platformRaw;
  if (platform !== 'darwin') return [];
  const home = normalizedHome(readOption(opts, 'home'));
  const warnings: string[] = [];
  const seen = new Set<string>();
  const rawPaths = readOption(opts, 'paths');
  const paths = Array.isArray(rawPaths) ? rawPaths : [];
  for (const entry of paths) {
    let pathValue: string | null = null;
    let label = '';
    try {
      if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) continue;
      pathValue = entryPath(readOption(entry, 'path'));
      label = entryLabel(readOption(entry, 'label'));
    } catch {
      continue;
    }
    if (!pathValue) continue;
    let resolved: string;
    try {
      resolved = resolve(pathValue);
    } catch {
      continue;
    }
    const key = `${label}:${resolved}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const folder = findTccProtectedFolder(resolved, home);
    if (folder) {
      warnings.push(
        `warning: ${label} (${resolved}) is inside TCC-protected ${folder}; macOS may block background launchd access or prompt repeatedly. Move it outside ${folder} (e.g. ~/src or ~/.solosteward). To inspect TCC denials: ${TCC_DIAGNOSTIC_COMMAND}`,
      );
    }
  }
  const plistPath = selectedPlistPath(readOption(opts, 'plistPath'), home);
  if (!plistPath) return warnings;
  const readerRaw = readOption(opts, 'readPlist');
  const reader = typeof readerRaw === 'function' ? readerRaw : readFile;
  try {
    const xml = await reader(plistPath, 'utf8');
    const args = extractPlistProgramArguments(xml);
    const nodeArg = args[0];
    if (nodeArg && isHomebrewCellarNodePath(nodeArg)) {
      warnings.push(
        `warning: ${plistPath} points to a versioned Homebrew Cellar node path (${nodeArg}); brew upgrade will invalidate macOS TCC grants. Re-render with "solosteward launchd-plist --global --log-dir ...". To inspect TCC denials: ${TCC_DIAGNOSTIC_COMMAND}`,
      );
    }
  } catch (err) {
    if (readErrorCode(err) !== 'ENOENT') {
      warnings.push(
        `warning: could not read ${plistPath} (${errorText(err)}). To inspect TCC denials: ${TCC_DIAGNOSTIC_COMMAND}`,
      );
    }
  }
  return warnings;
}

function envPathValue(env: object, key: string): string {
  try {
    const value = (env as Record<string, unknown>)[key];
    if (typeof value !== 'string' || value.includes('\0')) return '';
    return value.trim();
  } catch {
    return '';
  }
}

function envOverride(env: unknown): string {
  const source = env == null ? process.env : env;
  if (source === null || typeof source !== 'object' || Array.isArray(source)) return '';
  return envPathValue(source, 'SOLOSTEWARD_HOME') || envPathValue(source, 'ROUNDTABLE_HOME');
}

export function defaultWorkingDirectory(home: unknown = homedir(), env: unknown = process.env): string {
  const override = envOverride(env);
  if (override) return override;
  const root = normalizedHome(home);
  const next = join(root, '.solosteward');
  const legacy = join(root, '.roundtable');
  try {
    if (!existsSync(next) && existsSync(legacy)) return legacy;
  } catch (err) {
    throw new Error(`working directory lookup failed (${errorText(err)})`);
  }
  return next;
}

/** Render the global machine supervisor LaunchAgent plist. */
export function renderGlobalLaunchdPlist(input: unknown): string {
  const record = plainInput(input);
  const releasesRoot = assertValidPath('releasesRoot', readOwn(record, 'releasesRoot'));
  const logDir = assertValidPath('logDir', readOwn(record, 'logDir'));
  const rawNodePath = assertValidPath('nodePath', optionalPath(readOwn(record, 'nodePath'), process.execPath));
  const nodePath = collapseHomebrewNodePath(rawNodePath);
  const workingDirectory = assertValidPath(
    'workingDirectory',
    optionalPath(readOwn(record, 'workingDirectory'), join(homedir(), '.solosteward')),
  );
  const home = readOwn(record, 'home');
  const entry = unitEntryPath(releasesRoot);
  return renderLaunchdPlistXml({
    label: LAUNCHD_SUPERVISOR_LABEL,
    args: [nodePath, entry, 'supervise'],
    workingDirectory,
    stdoutPath: join(logDir, 'supervisor.out.log'),
    stderrPath: join(logDir, 'supervisor.err.log'),
    throttleInterval: 10,
    pathValue: defaultServicePath(nodePath, home),
  });
}

/** Render the per-workspace LaunchAgent plist. */
export function renderLaunchdPlist(input: unknown): string {
  const record = plainInput(input);
  const workspace = assertValidPath('workspace', readOwn(record, 'workspace'));
  const releasesRoot = assertValidPath('releasesRoot', readOwn(record, 'releasesRoot'));
  const rawNodePath = assertValidPath('nodePath', optionalPath(readOwn(record, 'nodePath'), process.execPath));
  const nodePath = collapseHomebrewNodePath(rawNodePath);
  const home = readOwn(record, 'home');
  const entry = unitEntryPath(releasesRoot);
  const logDir = join(workspace, '.solosteward', 'state');
  return renderLaunchdPlistXml({
    label: 'io.solosteward.drainer',
    args: [nodePath, entry, 'run', '--workspace', workspace],
    workingDirectory: workspace,
    stdoutPath: join(logDir, 'solosteward.out.log'),
    stderrPath: join(logDir, 'solosteward.err.log'),
    throttleInterval: 720,
    pathValue: defaultServicePath(nodePath, home),
  });
}
