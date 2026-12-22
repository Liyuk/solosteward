/** Pure launchd plist and systemd unit rendering and placeholder-validation helpers. */
import { readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { unitEntryPath } from './upgrade.ts';

export const LAUNCHD_SUPERVISOR = 'launchd';
export const LAUNCHD_SUPERVISOR_LABEL = 'io.solosteward.supervisor';
export const SYSTEMD_UNIT_NAME = 'solosteward.service';

const UNIT_TEMPLATE_URL = new URL('../deploy/systemd/user/solosteward.service', import.meta.url);
const LEGACY_UNIT_TEMPLATE_URL = new URL('../deploy/systemd/user/roundtable.service', import.meta.url);
const ROLLBACK_UNIT_TEMPLATE_URL = new URL('../deploy/systemd/user/solosteward-rollback.service', import.meta.url);
const LEGACY_ROLLBACK_UNIT_TEMPLATE_URL = new URL('../deploy/systemd/user/roundtable-rollback.service', import.meta.url);

export type UnitInput = { workspace: string; entry: string };

export type LaunchdPlistInput = { workspace: string; releasesRoot: string; nodePath?: string };

export type GlobalServiceUnitInput = { releasesRoot: string; logDir: string; nodePath?: string };

const INVALID_XML_CONTROL_RE = /[\u0000-\u0008\u000B\u000C\u000E-\u001F]/;

function assertNonEmptyPath(name: string, value: string): void {
  if (typeof value !== 'string' || !value.trim()) {
    throw new Error(`${name} must not be empty`);
  }
}

function assertValidSystemdPath(name: string, value: string): void {
  assertNonEmptyPath(name, value);
  if (/[\r\n\0]/.test(value)) {
    throw new Error(`${name} must not contain CR, LF, or NUL characters`);
  }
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

function defaultServicePath(nodePath: string): string {
  return `${dirname(nodePath)}:/usr/bin:/bin:/usr/sbin:/sbin`;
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
  assertValidSystemdPath('workspace', input.workspace);
  assertValidSystemdPath('entry', input.entry);
  const body = template || '';
  const content = body
    .replaceAll('<workspace>', input.workspace)
    .replaceAll('<entry>', input.entry);
  assertNoUnresolvedPlaceholders(content);
  return content;
}

async function readTemplateWithFallback(primary: URL, fallback: URL): Promise<string> {
  try {
    return await readFile(fileURLToPath(primary), 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      return readFile(fileURLToPath(fallback), 'utf8');
    }
    throw err;
  }
}

/** Load the shipped systemd user unit template. */
export async function loadUnitTemplate(): Promise<string> {
  return readTemplateWithFallback(UNIT_TEMPLATE_URL, LEGACY_UNIT_TEMPLATE_URL);
}

/** Load the shipped systemd rollback unit template. */
export async function loadRollbackUnitTemplate(): Promise<string> {
  return readTemplateWithFallback(ROLLBACK_UNIT_TEMPLATE_URL, LEGACY_ROLLBACK_UNIT_TEMPLATE_URL);
}

/** Render the global machine supervisor systemd --user unit. */
export function renderGlobalSystemdUnit(input: GlobalServiceUnitInput): string {
  const nodePath = input.nodePath ?? process.execPath;
  assertValidSystemdPath('releasesRoot', input.releasesRoot);
  assertValidSystemdPath('logDir', input.logDir);
  assertValidSystemdPath('nodePath', nodePath);
  const entry = unitEntryPath(input.releasesRoot);
  const pathValue = defaultServicePath(nodePath);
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

/** Render the global machine supervisor LaunchAgent plist. */
export function renderGlobalLaunchdPlist(input: GlobalServiceUnitInput): string {
  const nodePath = input.nodePath ?? process.execPath;
  assertNonEmptyPath('releasesRoot', input.releasesRoot);
  assertNonEmptyPath('logDir', input.logDir);
  assertNonEmptyPath('nodePath', nodePath);
  const entry = unitEntryPath(input.releasesRoot);
  return renderLaunchdPlistXml({
    label: LAUNCHD_SUPERVISOR_LABEL,
    args: [nodePath, entry, 'supervise'],
    stdoutPath: join(input.logDir, 'supervisor.out.log'),
    stderrPath: join(input.logDir, 'supervisor.err.log'),
    throttleInterval: 10,
    pathValue: defaultServicePath(nodePath),
  });
}

/** Render the per-workspace LaunchAgent plist. */
export function renderLaunchdPlist(input: LaunchdPlistInput): string {
  const nodePath = input.nodePath ?? process.execPath;
  assertNonEmptyPath('workspace', input.workspace);
  assertNonEmptyPath('releasesRoot', input.releasesRoot);
  assertNonEmptyPath('nodePath', nodePath);
  const entry = unitEntryPath(input.releasesRoot);
  const logDir = join(input.workspace, '.solosteward', 'state');
  return renderLaunchdPlistXml({
    label: 'io.solosteward.drainer',
    args: [nodePath, entry, 'run', '--workspace', input.workspace],
    workingDirectory: input.workspace,
    stdoutPath: join(logDir, 'solosteward.out.log'),
    stderrPath: join(logDir, 'solosteward.err.log'),
    throttleInterval: 720,
    pathValue: defaultServicePath(nodePath),
  });
}
