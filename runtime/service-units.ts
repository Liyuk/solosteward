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
export const TCC_PROTECTED_DIRS = ['Documents', 'Desktop', 'Downloads'] as const;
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

function assertNonEmptyPath(name: string, value: string): void {
  if (typeof value !== 'string' || !value.trim()) {
    throw new Error(`${name} must not be empty`);
  }
}

const HOME_CONTROL_RE = /[\r\n\0]/;

function assertValidPath(name: string, value: string): void {
  assertNonEmptyPath(name, value);
  if (HOME_CONTROL_RE.test(value)) {
    throw new Error(`${name} must not contain CR, LF, or NUL characters`);
  }
}

/** Blank, whitespace-only, or non-string home falls back to `homedir()`; padded home is trimmed. */
function normalizedHome(home: unknown): string {
  if (typeof home !== 'string' || !home.trim()) return homedir();
  return home.trim();
}

function serviceLocalBin(home: unknown): string | undefined {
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

/** Render a workspace systemd unit from a template and verify no unresolved placeholders remain. */
export function renderSystemdUnit(input: UnitInput, template = ''): string {
  assertValidPath('workspace', input.workspace);
  assertValidPath('entry', input.entry);
  const body = template || '';
  assertNoUnresolvedPlaceholders(body.replace(/<workspace>|<entry>/g, ''));
  return body
    .split('\n')
    .map((line) => {
      const isExecStart = line.trimStart().startsWith('ExecStart=');
      return line.replace(/<workspace>|<entry>/g, (match) => {
        const value = match === '<workspace>' ? input.workspace : input.entry;
        return isExecStart ? quoteSystemdArg(value) : escapeSystemdSpecifiers(value);
      });
    })
    .join('\n');
}

/** Load the shipped systemd user unit template. */
export async function loadUnitTemplate(): Promise<string> {
  return readFile(fileURLToPath(UNIT_TEMPLATE_URL), 'utf8');
}

/** Load the shipped systemd rollback unit template. */
export async function loadRollbackUnitTemplate(): Promise<string> {
  return readFile(fileURLToPath(ROLLBACK_UNIT_TEMPLATE_URL), 'utf8');
}

/** Render the global machine supervisor systemd --user unit. */
export function renderGlobalSystemdUnit(input: GlobalServiceUnitInput): string {
  const nodePath = input.nodePath ?? process.execPath;
  assertValidPath('releasesRoot', input.releasesRoot);
  assertValidPath('logDir', input.logDir);
  assertValidPath('nodePath', nodePath);
  const entry = unitEntryPath(input.releasesRoot);
  const pathValue = defaultServicePath(nodePath, input.home);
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
    `StandardOutput=append:${escapeSystemdSpecifiers(join(input.logDir, 'supervisor.out.log'))}`,
    `StandardError=append:${escapeSystemdSpecifiers(join(input.logDir, 'supervisor.err.log'))}`,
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

/** Collapse Homebrew Cellar node paths to stable `/opt/<pkg>/bin/node` or `/bin/node` symlinks. */
export function collapseHomebrewNodePath(
  nodePath: string,
  exists: (path: string) => boolean = existsSync,
): string {
  if (typeof nodePath !== 'string') return '';
  const match = HOMEBREW_CELLAR_NODE_RE.exec(nodePath);
  if (!match) return nodePath;
  const [, prefix, pkg] = match;
  const optCandidate = `${prefix}/opt/${pkg}/bin/node`;
  if (exists(optCandidate)) return optCandidate;
  const binCandidate = `${prefix}/bin/node`;
  if (exists(binCandidate)) return binCandidate;
  return optCandidate;
}

/** Return true if `nodePath` points into a versioned Homebrew Cellar directory. */
export function isHomebrewCellarNodePath(nodePath: string): boolean {
  return typeof nodePath === 'string' && HOMEBREW_CELLAR_NODE_RE.test(nodePath);
}

/** Return `~/Documents`, `~/Desktop`, or `~/Downloads` when `targetPath` is inside one, else null. */
export function findTccProtectedFolder(targetPath: string, home: string = homedir()): string | null {
  if (typeof targetPath !== 'string' || !targetPath.trim()) return null;
  if (typeof home !== 'string' || !home.trim()) return null;
  const resolvedTarget = resolve(targetPath);
  for (const dir of TCC_PROTECTED_DIRS) {
    const protectedRoot = resolve(home, dir);
    if (resolvedTarget === protectedRoot || resolvedTarget.startsWith(`${protectedRoot}${sep}`)) {
      return `~/${dir}`;
    }
  }
  return null;
}

export function installedSupervisorPlistPath(home: string = homedir()): string {
  return join(normalizedHome(home), 'Library', 'LaunchAgents', `${LAUNCHD_SUPERVISOR_LABEL}.plist`);
}

const NAMED_XML_ENTITIES: Record<string, string> = {
  lt: '<',
  gt: '>',
  amp: '&',
  quot: '"',
  apos: "'",
};

function decodeBasicXmlEntities(value: string): string {
  return value.replace(/&(lt|gt|amp|quot|apos|#(\d+)|#[xX]([0-9a-fA-F]+));/g, (match, name, dec, hex) => {
    if (dec !== undefined || hex !== undefined) {
      const cp = hex !== undefined ? Number.parseInt(hex, 16) : Number.parseInt(dec, 10);
      if (cp >= 0 && cp <= 0x10ffff) {
        return String.fromCodePoint(cp);
      }
      return match;
    }
    return NAMED_XML_ENTITIES[name] ?? match;
  });
}

export function extractPlistProgramArguments(plistXml: string): string[] {
  if (typeof plistXml !== 'string') return [];
  const match = /<key>ProgramArguments<\/key>\s*<array>([\s\S]*?)<\/array>/.exec(plistXml);
  if (!match) return [];
  const args: string[] = [];
  for (const item of match[1].matchAll(/<string>([\s\S]*?)<\/string>/g)) {
    args.push(decodeBasicXmlEntities(item[1].trim()));
  }
  return args;
}

type MacosTccWarningOptions = {
  home?: string;
  platform?: NodeJS.Platform;
  paths?: Array<{ label: string; path: string }>;
  plistPath?: string;
};

function macosTccOptions(options: unknown): MacosTccWarningOptions {
  if (!options || typeof options !== 'object') return {};
  return options as MacosTccWarningOptions;
}

export async function checkMacosTccWarnings(options: MacosTccWarningOptions | null = {}): Promise<string[]> {
  const opts = macosTccOptions(options);
  const platform = opts.platform ?? process.platform;
  if (platform !== 'darwin') return [];
  const home = normalizedHome(opts.home);
  const warnings: string[] = [];
  const seen = new Set<string>();
  const paths = Array.isArray(opts.paths) ? opts.paths : [];
  for (const entry of paths) {
    if (!entry || typeof entry !== 'object') continue;
    const pathValue = entry.path;
    if (typeof pathValue !== 'string' || !pathValue.trim()) continue;
    const label = typeof entry.label === 'string' ? entry.label : '';
    const resolved = resolve(pathValue);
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
  const rawPlistPath = opts.plistPath;
  const plistPath = typeof rawPlistPath === 'string' && rawPlistPath.trim()
    ? rawPlistPath.trim()
    : installedSupervisorPlistPath(home);
  try {
    const plistXml = await readFile(plistPath, 'utf8');
    const args = extractPlistProgramArguments(plistXml);
    const nodeArg = args[0];
    if (nodeArg && isHomebrewCellarNodePath(nodeArg)) {
      warnings.push(
        `warning: ${plistPath} points to a versioned Homebrew Cellar node path (${nodeArg}); brew upgrade will invalidate macOS TCC grants. Re-render with "solosteward launchd-plist --global --log-dir ...". To inspect TCC denials: ${TCC_DIAGNOSTIC_COMMAND}`,
      );
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
      warnings.push(
        `warning: could not read ${plistPath} (${(err as Error).message}). To inspect TCC denials: ${TCC_DIAGNOSTIC_COMMAND}`,
      );
    }
  }
  return warnings;
}

export function defaultWorkingDirectory(home: string = homedir(), env: NodeJS.ProcessEnv | null = process.env): string {
  const safeEnv = env ?? process.env;
  const solo = typeof safeEnv.SOLOSTEWARD_HOME === 'string' ? safeEnv.SOLOSTEWARD_HOME.trim() : '';
  const round = typeof safeEnv.ROUNDTABLE_HOME === 'string' ? safeEnv.ROUNDTABLE_HOME.trim() : '';
  const override = solo || round;
  if (override) return override;
  const root = normalizedHome(home);
  const next = join(root, '.solosteward');
  const legacy = join(root, '.roundtable');
  if (!existsSync(next) && existsSync(legacy)) return legacy;
  return next;
}

/** Render the global machine supervisor LaunchAgent plist. */
export function renderGlobalLaunchdPlist(input: GlobalServiceUnitInput): string {
  const rawNodePath = input.nodePath ?? process.execPath;
  assertValidPath('releasesRoot', input.releasesRoot);
  assertValidPath('logDir', input.logDir);
  assertValidPath('nodePath', rawNodePath);
  const nodePath = collapseHomebrewNodePath(rawNodePath);
  const workingDirectory = input.workingDirectory ?? join(homedir(), '.solosteward');
  assertValidPath('workingDirectory', workingDirectory);
  const entry = unitEntryPath(input.releasesRoot);
  return renderLaunchdPlistXml({
    label: LAUNCHD_SUPERVISOR_LABEL,
    args: [nodePath, entry, 'supervise'],
    workingDirectory,
    stdoutPath: join(input.logDir, 'supervisor.out.log'),
    stderrPath: join(input.logDir, 'supervisor.err.log'),
    throttleInterval: 10,
    pathValue: defaultServicePath(nodePath, input.home),
  });
}

/** Render the per-workspace LaunchAgent plist. */
export function renderLaunchdPlist(input: LaunchdPlistInput): string {
  const rawNodePath = input.nodePath ?? process.execPath;
  assertValidPath('workspace', input.workspace);
  assertValidPath('releasesRoot', input.releasesRoot);
  assertValidPath('nodePath', rawNodePath);
  const nodePath = collapseHomebrewNodePath(rawNodePath);
  const entry = unitEntryPath(input.releasesRoot);
  const logDir = join(input.workspace, '.solosteward', 'state');
  return renderLaunchdPlistXml({
    label: 'io.solosteward.drainer',
    args: [nodePath, entry, 'run', '--workspace', input.workspace],
    workingDirectory: input.workspace,
    stdoutPath: join(logDir, 'solosteward.out.log'),
    stderrPath: join(logDir, 'solosteward.err.log'),
    throttleInterval: 720,
    pathValue: defaultServicePath(nodePath, input.home),
  });
}
