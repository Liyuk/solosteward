/** v2 CLI: init, doctor, run, supervise, chat, and status. */
import { spawn, type StdioOptions } from 'node:child_process';
import { access, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { accessSync, constants } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { createInterface } from 'node:readline/promises';

import { INBOX_KIND } from './intake.ts';
import { openInbox } from './inbox.ts';
import type { GitClient } from './intake.ts';
import type { HarnessAdapter } from './harness.ts';
import type { InboundWebhookServer } from './inbox-ingest.ts';
import {
  CONFIG_REFUSAL,
  ConfigRefusal,
  loadSettings,
  doctor as pipelineDoctor,
  runLoop,
  type NativeRunner,
  type RunContext,
  type Settings,
} from './pipeline.ts';
import type { LaneForge } from './lanes.ts';
import type { WebhookFetch } from './outbox.ts';
import type { ProjectRecord, SupervisorSession } from './registry.ts';
import type { ControlWakeResult, OutboxSink, SupervisorAction, SupervisorBinding } from './supervisor-control.ts';
import { CAPTURE_STDIO, closeChildStdin, type ProcessSpawn } from './types.ts';
import {
  activateInstalledPin,
  candidateInstallDir,
  defaultReleasesRoot,
  extractPinFromGitArchive,
  pinInstallIsCurrent,
  recordSupervisedStart,
  releasesRootForEntry,
  resetSupervisedStarts,
  resolvePinnedSha,
  resolveRunningPin,
  runPinRollback,
  supervisedStartLimitExceeded,
  UPGRADE_RESTART_EXIT,
  type UpgradeForge,
  type UpgradeHooks,
} from './upgrade.ts';
import {
  LAUNCHD_SUPERVISOR,
  loadRollbackUnitTemplate,
  loadUnitTemplate,
  renderGlobalLaunchdPlist,
  renderGlobalSystemdUnit,
  renderLaunchdPlist,
  renderSystemdUnit,
  type GlobalServiceUnitInput,
  type LaunchdPlistInput,
  type UnitInput,
} from './service-units.ts';

export {
  LAUNCHD_SUPERVISOR,
  loadRollbackUnitTemplate,
  loadUnitTemplate,
  renderGlobalLaunchdPlist,
  renderGlobalSystemdUnit,
  renderLaunchdPlist,
  renderSystemdUnit,
  type GlobalServiceUnitInput,
  type LaunchdPlistInput,
  type UnitInput,
};

const V2_COMMANDS = new Set(['init', 'doctor', 'run', 'status', 'rollback', 'install', 'launchd-plist', 'systemd-unit', 'add', 'supervise', 'chat', 'supervisor', 'inbox', 'outbox']);

const USAGE = `usage: solosteward <command> [--workspace <path>]
  init [--workspace <path>] [--e2e-command <cmd>] [--required-check <name>]...
                                  write .roundtable/settings.json and an empty state directory
  add <repo-path-or-owner/repo> [--supervisor <name>]
                                  register a project and migrate settings once
  install --sha <sha> --repo <checkout> [--releases <dir>]
                                  extract a pin and point current/active at it (idempotent)
  launchd-plist --workspace <ws> [--releases <dir>]
                                  print a LaunchAgent plist to stdout (does not call launchctl)
  launchd-plist --global --log-dir <dir> [--releases <dir>]
                                  print the machine supervisor plist
  systemd-unit --global --log-dir <dir> [--releases <dir>]
                                  print the machine supervisor systemd --user unit
  doctor [--workspace <path>]     validate settings, harness, and production dependencies (exit 78 on failure)
  run [--workspace <path>]        doctor, then the queue-draining daemon
  supervise                       keep the supervisor session alive (liveness, crash-restart, pin upgrade)
  chat [<message>] [--supervisor <name>] [--workspace <path>] [--harness <name>] [--model <name>] [--effort <level>] [--reset] [--stop] [--history] [--status]
                                  open, resume, or message the persistent supervisor session
  supervisor [<message>] [--supervisor <name>] [--status] [--reset] [--stop] [--history]
                                  interactive TTY supervisor picker and chat REPL (or one-shot / status)
  supervisor add <name> [--harness <name>] [--model <name>] [--effort <level>] [--worktree <path>] [--webhook-url <url>]
                                  register a named supervisor and optionally write its config
  supervisor list [--json]        list registered supervisors and their bound projects
  supervisor bind <project> [<supervisor>]
                                  bind a registered project to a supervisor
  supervisor unbind <project>     unbind a project back to the default supervisor
  inbox serve [--host <ip>] [--port <n>] [--secret <s|env>]
                                  run the local HTTP webhook receiver for supervisor-inbox
  inbox send --text <msg> [--supervisor <name>] [--channel <ch>] [--sender <id>] [--external-id <id>] [--issue <n>] [--slug <name>] [--json]
                                  record a deduplicated inbound message in the supervisor inbox
  inbox list [--supervisor <name>] [--pending] [--json]
                                  list supervisor inbox notices
  outbox list [--supervisor <name>] [--status <pending|delivered|dead_letter>] [--channel <ch>] [--json]
                                  list supervisor outbox entries
  outbox flush [--supervisor <name>] [--channel <ch>]
                                  deliver pending supervisor outbox entries via configured webhooks
  rollback [--workspace <path>]   restore the previous pin after a failed upgrade (oneshot)
  status [--supervisor <name>]    list every project and lane
  status [--workspace <path>]     print the pinned version, the last journal record, and counters (starts no role)
`;

export const REFUSED_MARKER = 'refused';

const FORGE_MODULE = new URL('./forge-github.ts', import.meta.url);
const GIT_MODULE = new URL('./git-github.ts', import.meta.url);

export const DEFAULT_SETTINGS: Settings = {
  version: 1,
  e2e: { command: '', timeoutMs: 600000, checkName: 'e2e' },
  roles: {
    implementer: { mode: 'dispatch', harness: 'grok', model: 'composer-2.5' },
    reviewer: { mode: 'dispatch', harness: 'grok', model: 'composer-2.5' },
    fixer: { mode: 'dispatch', harness: 'grok', model: 'composer-2.5' },
  },
  limits: {
    usageCap: 100000,
    acceptanceRounds: 3,
    reviewTimeoutMs: 600000,
    localCheckMs: 600000,
    pollMs: 300000,
    cycleDeadlineMs: 3600000,
    maxTurns: 60,
    usagePausePercent: 90,
    implementerAttempts: 3,
  },
  merge: {
    autoPaths: [],
    silentPaths: [],
    testGlobs: ['test/**', '**/*.test.*', '**/*.spec.*'],
    safetyPaths: ['runtime/intake.ts', 'runtime/inbox.ts', 'runtime/pipeline.ts', 'runtime/completion.ts', 'runtime/outbox.ts', 'bin/solosteward.ts', 'bin/roundtable.ts', '.github/workflows/', 'scripts/rt-bench.mjs', 'scripts/rt-bench/', 'docs/autonomy-benchmark.md', 'docs/design/v2.md'],
    requiredChecks: [],
  },
  upgrade: { follow: false },
};

export type CliDeps = {
  env?: NodeJS.ProcessEnv;
  cwd?: string;
  home?: string;
  stdin?: NodeJS.ReadableStream & { isTTY?: boolean };
  stdout?: NodeJS.WriteStream;
  stderr?: NodeJS.WriteStream;
  isTTY?: boolean;
  entryPath?: string;
  spawnFn?: ProcessSpawn;
  /** Test hook: override exam scorer output instead of spawning scripts/v2-exam-scorer.mjs. */
  examScorerOutput?: (workspace: string, packageRoot: string) => Promise<string>;
  runLoop?: typeof runLoop;
  /** Test hook: skip a second daemon cycle. */
  runOnce?: boolean;
  forge?: RunContext['forge'];
  git?: GitClient;
  native?: NativeRunner | null;
  resolveProductionClients?: typeof resolveProductionClients;
  /** Test hook: supervisor harness for `chat` and `supervise`. */
  supervisorBinding?: SupervisorBinding;
  supervisorAdapter?: HarnessAdapter;
  openForge?: (project: ProjectRecord) => Promise<LaneForge>;
  outbox?: OutboxSink;
  fetch?: WebhookFetch;
  now?: () => number;
  abortSignal?: AbortSignal;
  onInboxServerReady?: (server: InboundWebhookServer) => void | Promise<void>;
};

export function refusedMarkerPath(workspace: string): string {
  return join(workspace, '.roundtable', 'state', REFUSED_MARKER);
}

export async function writeRefusedMarker(workspace: string, reason: string): Promise<void> {
  const file = refusedMarkerPath(workspace);
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, `${reason.trim()}\n`, 'utf8');
}

export async function clearRefusedMarker(workspace: string): Promise<void> {
  try {
    await rm(refusedMarkerPath(workspace));
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
  }
}

function readEnvString(env: NodeJS.ProcessEnv, primary: string, fallback: string): string {
  const primaryVal = typeof env[primary] === 'string' ? env[primary].trim() : '';
  if (primaryVal) return primaryVal;
  return typeof env[fallback] === 'string' ? env[fallback].trim() : '';
}

export async function finishConfigRefusal(workspace: string, env: NodeJS.ProcessEnv, reason: string): Promise<number> {
  if (readEnvString(env, 'SOLOSTEWARD_SUPERVISOR', 'ROUNDTABLE_SUPERVISOR') === LAUNCHD_SUPERVISOR) {
    await writeRefusedMarker(workspace, reason);
  }
  return CONFIG_REFUSAL;
}

export async function resolveProductionClients(
  workspace: string,
): Promise<{ forge: NonNullable<RunContext['forge']>; git: GitClient }> {
  const exists = async (url: URL) => {
    try { await access(fileURLToPath(url), constants.F_OK); return true; } catch { return false; }
  };
  if (!(await exists(FORGE_MODULE))) throw new ConfigRefusal('missing v2 forge client (runtime/forge-github.ts)');
  if (!(await exists(GIT_MODULE))) throw new ConfigRefusal('missing v2 git client (runtime/git-github.ts)');
  const forgeMod = await import('./forge-github.ts');
  const gitMod = await import('./git-github.ts');
  return {
    forge: await forgeMod.createForgeClient({ workspace }),
    git: await gitMod.createGitClient({ workspace }),
  };
}

function childSpawn(parent: ProcessSpawn | undefined, env: NodeJS.ProcessEnv): ProcessSpawn {
  if (parent) return parent;
  return (command, args, options) => {
    const stdio = (options.stdio ? (Array.isArray(options.stdio) ? [...options.stdio] : options.stdio) : CAPTURE_STDIO) as StdioOptions;
    return spawn(command, args, {
      ...options,
      env: options.env ?? env,
      // Default pipes leave stdin open; CLIs such as `pi -p` then wait for EOF until the harness timeout.
      stdio,
    });
  };
}

export function productionUsageSpawn(workspace: string, spawnFn: ProcessSpawn): ProcessSpawn {
  return (command, args, options = {}) => spawnFn(command, args, { ...options, cwd: workspace });
}

const SMOKE_TEST = 'test/pipeline/prove.test.mjs';

export function buildUpgradeHooks(workspace: string, spawnFn: ProcessSpawn): UpgradeHooks {
  return {
    async installCandidate(sha, destDir) {
      await extractPinFromGitArchive(workspace, sha, destDir, spawnFn);
    },
    async runDoctor(entryPath, ws) {
      const code = await new Promise<number>((resolveCode) => {
        spawn(process.execPath, [entryPath, 'doctor', '--workspace', ws], { stdio: 'inherit' })
          .on('exit', (c) => resolveCode(c ?? 1));
      });
      if (code === CONFIG_REFUSAL || code !== 0) {
        throw new Error(`doctor: exit ${code}`);
      }
    },
    async runSmoke(entryPath) {
      const installRoot = dirname(dirname(entryPath));
      const code = await new Promise<number>((resolveCode) => {
        spawn(process.execPath, ['--test', SMOKE_TEST], { cwd: installRoot, stdio: 'inherit' })
          .on('exit', (c) => resolveCode(c ?? 1));
      });
      if (code !== 0) throw new Error(`smoke: exit ${code}`);
    },
    async removeCandidate(destDir) {
      await rm(destDir, { recursive: true, force: true });
    },
  };
}

function upgradeForgeFromClients(
  forge: NonNullable<RunContext['forge']>,
): UpgradeForge | null {
  const headFn = (forge as { defaultBranchHead?: UpgradeForge['defaultBranchHead'] }).defaultBranchHead;
  const createIssue = (forge as { createIssue?: UpgradeForge['createIssue'] }).createIssue;
  if (typeof headFn !== 'function' || typeof createIssue !== 'function') return null;
  return {
    defaultBranchHead: () => headFn.call(forge),
    createIssue: (input) => createIssue.call(forge, input),
  };
}

async function resolveAddCheckout(cwd: string, arg: string): Promise<string> {
  const candidate = resolve(cwd, arg);
  try {
    await access(join(candidate, '.git'), constants.F_OK);
    return candidate;
  } catch { /* owner/repo, or the checkout is cwd */ }
  try {
    await access(join(cwd, '.git'), constants.F_OK);
    return cwd;
  } catch {
    throw new Error('not a git work tree');
  }
}

async function resolveWorkspace(cwd: string, flag: string | undefined): Promise<string> {
  const workspace = resolve(cwd, flag ?? '.');
  try {
    await access(join(workspace, '.git'), constants.F_OK);
  } catch {
    throw new Error('not a git work tree');
  }
  return workspace;
}

export async function buildProductionRunContext(
  workspace: string,
  entryPath: string,
  deps: CliDeps,
): Promise<RunContext> {
  const env = deps.env ?? process.env;
  const settings = await loadSettings(workspace);
  const spawnFn = childSpawn(deps.spawnFn, env);
  const pathEntries = (env.PATH ?? '').split(delimiter).filter(Boolean);

  const native: NativeRunner = deps.native ?? { run: async () => { throw new ConfigRefusal('missing native runner'); } };

  const clients = deps.forge && deps.git
    ? { forge: deps.forge, git: deps.git }
    : await (deps.resolveProductionClients ?? resolveProductionClients)(workspace);

  const adapterSpawn = productionUsageSpawn(workspace, spawnFn);

  const upgradeHooks = buildUpgradeHooks(workspace, spawnFn);
  const upgradeForge = upgradeForgeFromClients(clients.forge);

  return {
    workspace,
    entryPath,
    settings,
    pathEntries,
    native,
    forge: clients.forge,
    git: clients.git,
    spawn: adapterSpawn,
    usageSpawn: productionUsageSpawn(workspace, spawnFn),
    parentEnv: env,
    upgradeHooks,
    upgradeForge: upgradeForge ?? undefined,
  };
}

export function examScorerScriptPath(packageRoot: string): string {
  return join(packageRoot, 'scripts/v2-exam-scorer.mjs');
}

export function resolvePackageRoot(entryPath: string): string {
  const installRoot = dirname(dirname(entryPath));
  try {
    accessSync(examScorerScriptPath(installRoot), constants.F_OK);
    return installRoot;
  } catch {
    return fileURLToPath(new URL('..', import.meta.url));
  }
}

function runExamScorerViaSpawn(
  workspace: string,
  packageRoot: string,
  spawnFn: ProcessSpawn,
): Promise<string> {
  const script = examScorerScriptPath(packageRoot);
  return new Promise((resolve, reject) => {
    const child = spawnFn(process.execPath, [script, '--workspace', workspace], { cwd: packageRoot });
    closeChildStdin(child);
    let out = '';
    let err = '';
    child.stdout?.on('data', (chunk) => { out += String(chunk); });
    child.stderr?.on('data', (chunk) => { err += String(chunk); });
    child.on('error', reject);
    child.on('close', (code) => {
      if (code !== 0) reject(new Error(err.trim() || `exam scorer exited ${code}`));
      else resolve(out);
    });
  });
}

async function printStatus(
  workspace: string,
  entryPath: string,
  stdout: NodeJS.WriteStream,
  deps: Pick<CliDeps, 'spawnFn' | 'examScorerOutput' | 'env'>,
): Promise<number> {
  const inbox = openInbox(workspace);
  const rows = inbox.rows();
  const last = rows.length ? rows[rows.length - 1] : null;
  const packageRoot = resolvePackageRoot(entryPath);
  let version = 'unknown';
  try {
    const pkg = JSON.parse(await readFile(join(packageRoot, 'package.json'), 'utf8'));
    if (typeof pkg?.version === 'string') version = pkg.version;
  } catch { /* unknown pin label */ }
  const pin = (await resolveRunningPin(entryPath)) ?? 'none';
  const spawnFn = childSpawn(deps.spawnFn, deps.env ?? process.env);
  const examText = deps.examScorerOutput
    ? await deps.examScorerOutput(workspace, packageRoot)
    : await runExamScorerViaSpawn(workspace, packageRoot, spawnFn);
  stdout.write(`pin: ${pin}\n`);
  stdout.write(`version: ${version}\n`);
  stdout.write(`lastJournal: ${last ? `${last.kind} ${last.id}` : 'none'}\n`);
  stdout.write(examText.endsWith('\n') ? examText : `${examText}\n`);
  return 0;
}

function pickSupervisorRole(
  config: import('./project-config.ts').ProjectConfig | undefined,
  globalConfig?: import('./project-config.ts').GlobalConfig,
) {
  const explicit = config?.roles.supervisor ?? globalConfig?.supervisor;
  if (explicit && (explicit.harness === 'agy' || explicit.harness === 'command' || Boolean(explicit.command))) {
    return explicit;
  }
  if (!config) return undefined;
  for (const name of ['splitter', 'implementer'] as const) {
    const role = config.roles[name];
    if (role.harness === 'agy' || role.harness === 'command' || Boolean(role.command)) return role;
  }
  return undefined;
}

type SupervisorChatOptions = {
  home: string;
  cwd: string;
  env: NodeJS.ProcessEnv;
  stdin: NodeJS.ReadableStream & { isTTY?: boolean };
  stdout: NodeJS.WriteStream;
  stderr: NodeJS.WriteStream;
  isTTY: boolean;
  spawnFn: ProcessSpawn;
  supervisor?: string;
  workspaceFlag?: string;
  status?: boolean;
  prompt: string;
  harness?: string;
  model?: string;
  effort?: string;
  reset?: boolean;
  stop?: boolean;
  history?: boolean;
  abortSignal?: AbortSignal;
  supervisorAdapter?: HarnessAdapter;
  supervisorBinding?: SupervisorBinding;
  openForge?: (project: ProjectRecord) => Promise<LaneForge>;
  outbox?: OutboxSink;
  fetch?: WebhookFetch;
};

async function readSupervisorConfigRow(path: string): Promise<Record<string, unknown> | null> {
  try {
    const parsed = JSON.parse(await readFile(path, 'utf8')) as unknown;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? parsed as Record<string, unknown>
      : null;
  } catch {
    return null;
  }
}

function stringField(row: Record<string, unknown> | null, key: string): string {
  return row && typeof row[key] === 'string' ? (row[key] as string).trim() : '';
}

async function resolveProjectSlug(home: string, cwd: string, target: string): Promise<string> {
  const { loadRegistry, slugFor } = await import('./registry.ts');
  const registry = await loadRegistry(home);
  const bySlug = registry.projects.find((p) => p.slug === target);
  if (bySlug) return bySlug.slug;
  const slashIdx = target.indexOf('/');
  if (slashIdx > 0 && slashIdx < target.length - 1 && !target.includes('\\')) {
    const [owner, repo] = [target.slice(0, slashIdx), target.slice(slashIdx + 1)];
    const candidate = slugFor(owner, repo);
    const byOwnerRepo = registry.projects.find((p) => p.slug === candidate || `${p.owner}/${p.repo}` === target);
    if (byOwnerRepo) return byOwnerRepo.slug;
  }
  const abs = resolve(cwd, target);
  const byCheckout = registry.projects.find((p) => resolve(p.checkout) === abs);
  if (byCheckout) return byCheckout.slug;
  return target;
}

type SupervisorSummary = {
  name: string;
  projects: string[];
  session: SupervisorSession | null;
};

async function listAvailableSupervisors(home: string): Promise<SupervisorSummary[]> {
  const {
    DEFAULT_SUPERVISOR,
    listSupervisors,
    loadRegistry,
    loadSupervisorSession,
    resolveProjectSupervisor,
  } = await import('./registry.ts');
  const [registry, registered] = await Promise.all([
    loadRegistry(home),
    listSupervisors(home),
  ]);
  const names: string[] = [];
  const seen = new Set<string>();
  const addName = (name: string) => {
    if (!seen.has(name)) {
      seen.add(name);
      names.push(name);
    }
  };

  const defaultProjects = registry.projects.filter((p) => resolveProjectSupervisor(p) === DEFAULT_SUPERVISOR);
  const defaultSession = await loadSupervisorSession(home, DEFAULT_SUPERVISOR);
  if (registered.length === 0 || defaultProjects.length > 0 || defaultSession !== null) {
    addName(DEFAULT_SUPERVISOR);
  }
  for (const sup of registered) addName(sup.name);
  for (const project of registry.projects) addName(resolveProjectSupervisor(project));

  const summaries: SupervisorSummary[] = [];
  for (const name of names) {
    const projects = registry.projects
      .filter((p) => resolveProjectSupervisor(p) === name)
      .map((p) => p.slug);
    const session = name === DEFAULT_SUPERVISOR
      ? defaultSession
      : await loadSupervisorSession(home, name);
    summaries.push({ name, projects, session });
  }
  return summaries;
}

function formatAppliedAction(action: SupervisorAction): string {
  if (action.type === 'unblock' || action.type === 'block') {
    return `applied ${action.type} #${action.issue} by ${action.by}`;
  }
  if (action.type === 'create') return `applied create ${action.title}`;
  if (action.type === 'split') return `applied split #${action.issue} (${action.children.length} children)`;
  if (action.type === 'promote') return `applied promote #${action.issue}`;
  if (action.type === 'close') return `applied close #${action.issue}`;
  if (action.type === 'upgrade') return `applied upgrade ${action.sha}`;
  return `applied ${action.type}`;
}

function writeActionNotes(
  stdout: NodeJS.WriteStream,
  actions: SupervisorAction[],
  skippedActions: ControlWakeResult['skippedActions'],
): void {
  const remainingSkips = [...(skippedActions ?? [])];
  for (const action of actions) {
    const actionIssue = 'issue' in action ? action.issue : undefined;
    const skipIdx = remainingSkips.findIndex(
      (skip) => skip.type === action.type && skip.issue === actionIssue,
    );
    if (skipIdx !== -1) {
      const [skip] = remainingSkips.splice(skipIdx, 1);
      const issueLabel = skip.issue !== undefined ? ` #${skip.issue}` : '';
      stdout.write(`skipped ${skip.type}${issueLabel}: ${skip.reason}\n`);
    } else {
      stdout.write(`${formatAppliedAction(action)}\n`);
    }
  }
}

async function createSupervisorChatContext(opts: SupervisorChatOptions, supervisor?: string) {
  const { createSupervisorSessionRunner } = await import('./supervisor-session.ts');
  const {
    DEFAULT_SUPERVISOR,
    loadRegistry,
    loadSupervisorSession,
    projectsForSupervisor,
    supervisorConfigPath,
  } = await import('./registry.ts');
  const { loadGlobalConfig, loadProjectConfig } = await import('./project-config.ts');
  const { createHarness } = await import('./harness.ts');

  const isNamed = supervisor !== undefined && supervisor !== DEFAULT_SUPERVISOR;
  const [existing, registry, ownedProjects, globalConfig, baseConfigRow, namedConfigRow] = await Promise.all([
    loadSupervisorSession(opts.home, supervisor),
    loadRegistry(opts.home),
    projectsForSupervisor(opts.home, supervisor),
    loadGlobalConfig(opts.home).catch(() => ({})),
    readSupervisorConfigRow(supervisorConfigPath(opts.home, DEFAULT_SUPERVISOR)),
    isNamed ? readSupervisorConfigRow(supervisorConfigPath(opts.home, supervisor)) : Promise.resolve(null),
  ]);
  const configWorktree = (isNamed ? stringField(namedConfigRow, 'worktree') : '') || stringField(baseConfigRow, 'worktree');
  const worktree = opts.workspaceFlag
    ? await resolveWorkspace(opts.cwd, opts.workspaceFlag)
    : (ownedProjects[0]?.checkout || configWorktree || registry.projects[0]?.checkout || opts.cwd);

  let projectConfig;
  try {
    projectConfig = await loadProjectConfig(worktree);
  } catch {
    projectConfig = undefined;
  }

  const roleConfig = pickSupervisorRole(projectConfig, globalConfig);
  const configHarness = stringField(namedConfigRow, 'harness') || stringField(baseConfigRow, 'harness');
  const configModel = stringField(namedConfigRow, 'model') || stringField(baseConfigRow, 'model');
  const configEffort = stringField(namedConfigRow, 'effort') || stringField(baseConfigRow, 'effort');
  const configCommand = stringField(namedConfigRow, 'command') || stringField(baseConfigRow, 'command');
  const harness = opts.harness?.trim() || existing?.harness || configHarness || roleConfig?.harness || 'agy';
  const model = opts.model?.trim() || existing?.model || configModel || roleConfig?.model || 'gemini-2.5-pro';
  const effort = opts.effort?.trim() || configEffort || roleConfig?.effort;
  const adapter = opts.supervisorBinding?.adapter ?? opts.supervisorAdapter ?? createHarness({
    role: { harness, model, effort, command: configCommand || roleConfig?.command, jsonSchema: roleConfig?.jsonSchema },
    spawn: opts.spawnFn,
    env: opts.env,
  });

  const runner = createSupervisorSessionRunner({
    home: opts.home,
    supervisor,
    adapter,
    worktree,
    model,
    effort,
  });
  const binding: SupervisorBinding = opts.supervisorBinding ?? { adapter, model, effort, worktree };

  return { runner, binding, harness, model };
}

async function runSupervisorRepl(
  cmd: string,
  opts: SupervisorChatOptions,
  explicitSupervisor?: string,
): Promise<number> {
  const rl = createInterface({ input: opts.stdin, output: opts.stdout, crlfDelay: Infinity });
  let rlClosed = false;
  let interrupted = false;
  const lineQueue: string[] = [];
  let waitingResolver: ((line: string | null) => void) | null = null;

  const wakeWaiter = (value: string | null) => {
    const resolve = waitingResolver;
    waitingResolver = null;
    resolve?.(value);
  };

  const onLine = (line: string) => {
    if (waitingResolver) {
      wakeWaiter(line);
    } else {
      lineQueue.push(line);
    }
  };
  const onClose = () => {
    rlClosed = true;
    wakeWaiter(null);
  };
  const onSigint = () => {
    interrupted = true;
    wakeWaiter(null);
    rl.close();
  };
  const onExternalAbort = () => {
    interrupted = true;
    wakeWaiter(null);
    rl.close();
  };

  rl.on('line', onLine);
  rl.on('close', onClose);
  rl.on('SIGINT', onSigint);
  opts.abortSignal?.addEventListener('abort', onExternalAbort, { once: true });

  const askLine = async (prompt: string): Promise<string | null> => {
    if (interrupted || opts.abortSignal?.aborted) return null;
    opts.stdout.write(prompt);
    if (lineQueue.length > 0) {
      return lineQueue.shift()!;
    }
    if (rlClosed) return null;
    return new Promise<string | null>((resolve) => {
      waitingResolver = resolve;
    });
  };

  try {
    const available = await listAvailableSupervisors(opts.home);
    opts.stdout.write('Available supervisors:\n');
    for (let i = 0; i < available.length; i++) {
      const sup = available[i];
      const projText = sup.projects.length ? sup.projects.join(', ') : '(none)';
      const sessText = sup.session
        ? `${sup.session.status} (${sup.session.sessionId}, turns=${sup.session.turnCount})`
        : 'none';
      opts.stdout.write(`  ${i + 1}. ${sup.name}  projects: ${projText}  session: ${sessText}\n`);
    }

    let selected: string | undefined = explicitSupervisor;
    if (!selected && available.length === 1) {
      selected = available[0].name;
    }

    if (selected) {
      const confirm = await askLine(`Confirm supervisor "${selected}"? [Y/n] `);
      if (confirm === null || /^n(o)?$/i.test(confirm.trim())) {
        return 0;
      }
    } else {
      while (!selected) {
        const choice = await askLine(`Select supervisor [1-${available.length} or name]: `);
        if (choice === null) return 0;
        const trimmed = choice.trim();
        if (!trimmed) continue;
        const byIndex = /^\d+$/.test(trimmed) ? available[Number(trimmed) - 1] : undefined;
        const byName = available.find((s) => s.name === trimmed);
        const match = byIndex ?? byName;
        if (!match) {
          opts.stdout.write(`Invalid supervisor selection "${trimmed}".\n`);
          continue;
        }
        const confirm = await askLine(`Confirm supervisor "${match.name}"? [Y/n] `);
        if (confirm === null || /^n(o)?$/i.test(confirm.trim())) {
          return 0;
        }
        selected = match.name;
      }
    }

    const { runner, binding, harness, model } = await createSupervisorChatContext(opts, selected);
    const { session, resumed } = await runner.startOrResume();
    opts.stdout.write(
      `supervisor session (${selected}): ${session.sessionId} (${resumed ? 'resumed' : 'opened'}, status=${session.status}, turns=${session.turnCount}, harness=${session.harness ?? harness}, model=${session.model ?? model})\n`,
    );

    const { createDefaultOutboxSink } = await import('./outbox.ts');
    const { formatChatHistory, readTranscript, runSupervisorChat: talk } = await import('./supervisor-control.ts');
    const { formatRegistryStatus } = await import('./supervisor.ts');
    const outbox = opts.outbox ?? createDefaultOutboxSink(opts.home, {
      supervisor: selected,
      env: opts.env,
      fetch: opts.fetch,
    });

    while (!interrupted && !opts.abortSignal?.aborted) {
      const line = await askLine(`supervisor[${selected}]> `);
      if (line === null) break;
      const trimmed = line.trim();
      if (!trimmed) continue;
      if (trimmed === '/exit' || trimmed === '/quit' || trimmed === '.exit' || trimmed === '.quit') {
        break;
      }
      if (trimmed === '/status') {
        const statusText = await formatRegistryStatus(opts.home, { supervisor: selected });
        opts.stdout.write(statusText.replaceAll(opts.home, '~'));
        continue;
      }
      if (trimmed === '/history') {
        const history = formatChatHistory(await readTranscript(opts.home, selected));
        opts.stdout.write(history ? `${history}\n` : 'supervisor session history: (empty)\n');
        continue;
      }
      try {
        const result = await talk({
          home: opts.home,
          supervisor: selected,
          message: trimmed,
          status: await formatRegistryStatus(opts.home, { supervisor: selected }),
          deps: {
            binding,
            spawn: opts.spawnFn,
            env: opts.env,
            openForge: opts.openForge,
            outbox,
            advance: async () => {
              const { runRegisteredCycles } = await import('./supervisor.ts');
              return runRegisteredCycles(opts.home, {
                home: opts.home,
                env: opts.env,
                spawn: opts.spawnFn,
                supervisor: selected,
              });
            },
          },
        });
        if (result.text) {
          opts.stdout.write(result.text.endsWith('\n') ? result.text : `${result.text}\n`);
        }
        writeActionNotes(opts.stdout, result.actions, result.wake.skippedActions);
      } catch (err) {
        opts.stderr.write(`solosteward ${cmd}: ${err instanceof Error ? err.message : String(err)}\n`);
      }
    }
    return 0;
  } finally {
    rl.off('line', onLine);
    rl.off('close', onClose);
    rl.off('SIGINT', onSigint);
    opts.abortSignal?.removeEventListener('abort', onExternalAbort);
    rl.close();
  }
}

async function runSupervisorChat(cmd: string, opts: SupervisorChatOptions): Promise<number> {
  let explicitSupervisor: string | undefined;
  if (opts.supervisor !== undefined) {
    const { assertSafeSupervisorName, hasSupervisor } = await import('./registry.ts');
    try {
      explicitSupervisor = assertSafeSupervisorName(opts.supervisor);
    } catch (err) {
      opts.stderr.write(`solosteward ${cmd}: ${err instanceof Error ? err.message : String(err)}\n`);
      return 2;
    }
    if (!(await hasSupervisor(opts.home, explicitSupervisor))) {
      opts.stderr.write(`solosteward ${cmd}: unknown supervisor "${explicitSupervisor}"\n`);
      return 2;
    }
  }

  if (opts.history) {
    const { formatChatHistory, readTranscript } = await import('./supervisor-control.ts');
    const history = formatChatHistory(await readTranscript(opts.home, explicitSupervisor));
    opts.stdout.write(history ? `${history}\n` : 'supervisor session history: (empty)\n');
    return 0;
  }
  const { resetSupervisorSession } = await import('./supervisor-session.ts');
  if (opts.reset) {
    await resetSupervisorSession(opts.home, explicitSupervisor);
    opts.stdout.write('supervisor session reset\n');
    return 0;
  }

  if (opts.status) {
    const { loadSupervisorSession } = await import('./registry.ts');
    const session = await loadSupervisorSession(opts.home, explicitSupervisor);
    const { formatRegistryStatus } = await import('./supervisor.ts');
    if (session) {
      opts.stdout.write(
        `supervisor session: ${session.sessionId} (status=${session.status}, turns=${session.turnCount}, harness=${session.harness ?? 'unknown'}, model=${session.model ?? 'unknown'})\n`,
      );
    } else {
      opts.stdout.write('supervisor session: none\n');
    }
    opts.stdout.write(
      (await formatRegistryStatus(opts.home, explicitSupervisor !== undefined ? { supervisor: explicitSupervisor } : {}))
        .replaceAll(opts.home, '~'),
    );
    return 0;
  }

  if (cmd === 'supervisor' && opts.isTTY && !opts.prompt && !opts.status && !opts.stop) {
    return runSupervisorRepl(cmd, opts, explicitSupervisor);
  }

  const { runner, binding, harness, model } = await createSupervisorChatContext(opts, explicitSupervisor);

  if (opts.stop) {
    const stopped = await runner.stop();
    opts.stdout.write(stopped ? `supervisor session ${stopped.sessionId} stopped\n` : 'supervisor session: none\n');
    return 0;
  }

  if (!opts.prompt) {
    const { session, resumed } = await runner.startOrResume();
    const { formatRegistryStatus } = await import('./supervisor.ts');
    opts.stdout.write(
      `supervisor session: ${session.sessionId} (${resumed ? 'resumed' : 'opened'}, status=${session.status}, turns=${session.turnCount}, harness=${session.harness ?? harness}, model=${session.model ?? model})\n`,
    );
    opts.stdout.write(
      (await formatRegistryStatus(opts.home, explicitSupervisor !== undefined ? { supervisor: explicitSupervisor } : {}))
        .replaceAll(opts.home, '~'),
    );
    return 0;
  }

  const { createDefaultOutboxSink } = await import('./outbox.ts');
  const { runSupervisorChat: talk } = await import('./supervisor-control.ts');
  const { formatRegistryStatus } = await import('./supervisor.ts');
  const outbox = opts.outbox ?? createDefaultOutboxSink(opts.home, {
    supervisor: opts.supervisor,
    env: opts.env,
    fetch: opts.fetch,
  });
  try {
    const result = await talk({
      home: opts.home,
      supervisor: explicitSupervisor,
      message: opts.prompt,
      status: await formatRegistryStatus(opts.home, explicitSupervisor !== undefined ? { supervisor: explicitSupervisor } : {}),
      deps: {
        binding,
        supervisor: explicitSupervisor,
        spawn: opts.spawnFn,
        env: opts.env,
        openForge: opts.openForge,
        outbox,
        advance: async () => {
          const { runRegisteredCycles } = await import('./supervisor.ts');
          return runRegisteredCycles(opts.home, {
            home: opts.home,
            supervisor: explicitSupervisor,
            env: opts.env,
            spawn: opts.spawnFn,
          });
        },
      },
    });
    if (result.text) {
      opts.stdout.write(result.text.endsWith('\n') ? result.text : `${result.text}\n`);
    }
    return 0;
  } catch (err) {
    opts.stderr.write(`solosteward ${cmd}: ${err instanceof Error ? err.message : String(err)}\n`);
    return 1;
  }
}

export async function main(argv: string[], deps: CliDeps = {}): Promise<number> {
  const env = deps.env ?? process.env;
  const cwd = deps.cwd ?? process.cwd();
  const home = deps.home ?? homedir();
  const stdin = deps.stdin ?? process.stdin;
  const stdout = deps.stdout ?? process.stdout;
  const stderr = deps.stderr ?? process.stderr;
  const isTTY = deps.isTTY ?? Boolean((stdin as { isTTY?: boolean }).isTTY);
  const entryPath = deps.entryPath ?? fileURLToPath(new URL('../bin/solosteward.ts', import.meta.url));
  const spawnFn = childSpawn(deps.spawnFn, env);
  const runLoopFn = deps.runLoop ?? runLoop;

  const cmd = argv[0];
  if (!cmd || !V2_COMMANDS.has(cmd)) {
    if (cmd) stderr.write(`solosteward: unknown command: ${cmd}\n`);
    stderr.write(USAGE);
    return 2;
  }

  const parsed = (() => {
    try {
      return parseArgs({
        args: argv,
        options: {
          workspace: { type: 'string' },
          repo: { type: 'string' },
          releases: { type: 'string' },
          sha: { type: 'string' },
          'e2e-command': { type: 'string' },
          'required-check': { type: 'string', multiple: true },
          global: { type: 'boolean', default: false },
          'log-dir': { type: 'string' },
          harness: { type: 'string' },
          model: { type: 'string' },
          effort: { type: 'string' },
          supervisor: { type: 'string' },
          worktree: { type: 'string' },
          'webhook-url': { type: 'string' },
          message: { type: 'string', short: 'm' },
          reset: { type: 'boolean', default: false },
          stop: { type: 'boolean', default: false },
          history: { type: 'boolean', default: false },
          host: { type: 'string' },
          port: { type: 'string' },
          ['secret']: { type: 'string' },
          text: { type: 'string' },
          channel: { type: 'string' },
          sender: { type: 'string' },
          'external-id': { type: 'string' },
          issue: { type: 'string' },
          slug: { type: 'string' },
          pending: { type: 'boolean', default: false },
          status: cmd === 'chat' || cmd === 'supervisor'
            ? { type: 'boolean', default: false }
            : { type: 'string' },
          json: { type: 'boolean', default: false },
        },
        allowPositionals: true,
        strict: true,
      });
    } catch (err) {
      stderr.write(`solosteward: ${err instanceof Error ? err.message : String(err)}\n${USAGE}`);
      return null;
    }
  })();
  if (!parsed) return 2;

  const parsedValues = parsed.values;
  const workspaceFlag = parsedValues.workspace ?? parsedValues.repo;

  async function resolveSupervisorFlag(): Promise<{ ok: true; supervisor?: string } | { ok: false; code: number }> {
    const raw = parsedValues.supervisor;
    if (raw === undefined) return { ok: true, supervisor: undefined };
    const trimmed = raw.trim();
    if (!trimmed) {
      stderr.write(`solosteward ${cmd}: --supervisor must not be empty\n`);
      return { ok: false, code: 2 };
    }
    try {
      const { assertSafeSupervisorName } = await import('./registry.ts');
      return { ok: true, supervisor: assertSafeSupervisorName(trimmed) };
    } catch (err) {
      stderr.write(`solosteward ${cmd}: ${err instanceof Error ? err.message : String(err)}\n`);
      return { ok: false, code: 2 };
    }
  }

  const commands: Record<string, () => Promise<number>> = {
    async init() {
      const workspace = await resolveWorkspace(cwd, workspaceFlag);
      const root = join(workspace, '.roundtable');
      await mkdir(join(root, 'state'), { recursive: true });
      const settingsPath = join(root, 'settings.json');
      try {
        await access(settingsPath, constants.F_OK);
        stderr.write('solosteward init: settings already exist\n');
        return 1;
      } catch {
        const settings = structuredClone(DEFAULT_SETTINGS);
        const e2eCommand = parsed.values['e2e-command'];
        if (typeof e2eCommand === 'string' && e2eCommand.trim()) {
          settings.e2e.command = e2eCommand;
        }
        const required = parsed.values['required-check'];
        const checks = Array.isArray(required) ? required.filter((n) => typeof n === 'string' && n.trim()) : [];
        if (checks.length) settings.merge.requiredChecks = checks;
        await writeFile(settingsPath, `${JSON.stringify(settings, null, 2)}\n`);
      }
      stdout.write(`wrote ${settingsPath.replaceAll(home, '~')}\n`);
      return 0;
    },
    async install() {
      const sha = parsed.values.sha?.trim();
      if (!sha) {
        stderr.write('solosteward install: --sha is required\n');
        return 2;
      }
      const repoRoot = resolve(cwd, parsed.values.repo ?? '.');
      try {
        await access(join(repoRoot, '.git'), constants.F_OK);
      } catch {
        stderr.write('solosteward install: not a git work tree\n');
        return 2;
      }
      const releasesRoot = resolve(parsed.values.releases ?? defaultReleasesRoot(home, env));
      if (await pinInstallIsCurrent(releasesRoot, sha)) {
        stdout.write(`solosteward install: ${sha} already active\n`);
        return 0;
      }
      const destDir = candidateInstallDir(releasesRoot, sha);
      await extractPinFromGitArchive(repoRoot, sha, destDir, spawnFn);
      await activateInstalledPin(releasesRoot, sha);
      stdout.write(`solosteward install: active pin ${sha}\n`);
      return 0;
    },
    async add() {
      const arg = parsed.positionals[1];
      if (!arg) {
        stderr.write('solosteward add: repository path or owner/repo is required\n');
        return 2;
      }
      const supFlag = await resolveSupervisorFlag();
      if (!supFlag.ok) return supFlag.code;
      const checkout = await resolveAddCheckout(cwd, arg);
      const { execFile } = await import('node:child_process');
      const { promisify } = await import('node:util');
      let remote = '';
      try {
        remote = (await promisify(execFile)('git', ['-C', checkout, 'remote', 'get-url', 'origin'])).stdout.trim();
      } catch {
        stderr.write('solosteward add: origin remote is required\n');
        return 1;
      }
      const { slugFromRemote, slugFor, addProject, hasSupervisor } = await import('./registry.ts');
      if (supFlag.supervisor && !(await hasSupervisor(home, supFlag.supervisor))) {
        stderr.write(`solosteward add: unknown supervisor: ${supFlag.supervisor}\n`);
        return 1;
      }
      const { migrateWorkspaceSettings } = await import('./project-config.ts');
      const names = slugFromRemote(remote);
      if (!names) {
        stderr.write('solosteward add: origin must be owner/repo\n');
        return 1;
      }
      const migrated = await migrateWorkspaceSettings(checkout);
      await addProject(home, {
        slug: slugFor(names.owner, names.repo),
        owner: names.owner,
        repo: names.repo,
        checkout,
        ...(supFlag.supervisor ? { supervisor: supFlag.supervisor } : {}),
      });
      if (migrated) stdout.write('wrote .solosteward.yml\n');
      stdout.write(`registered ${names.owner}/${names.repo}\n`);
      return 0;
    },
    async supervise() {
      const { supervise: runSupervisor } = await import('./supervisor.ts');
      return runSupervisor({
        home,
        env,
        spawn: spawnFn,
        entryPath,
        once: deps.runOnce,
        now: deps.now,
        supervisorBinding: deps.supervisorBinding,
        openForge: deps.openForge,
        outbox: deps.outbox,
        fetch: deps.fetch,
        releasesRoot: parsed.values.releases ? resolve(parsed.values.releases) : undefined,
      });
    },
    async chat() {
      const supFlag = await resolveSupervisorFlag();
      if (!supFlag.ok) return supFlag.code;
      return runSupervisorChat(cmd, {
        home,
        cwd,
        env,
        stdin,
        stdout,
        stderr,
        isTTY,
        spawnFn,
        supervisor: supFlag.supervisor,
        workspaceFlag,
        status: parsed.values.status === true,
        prompt: (parsed.values.message ?? parsed.positionals.slice(1).join(' ')).trim(),
        harness: parsed.values.harness,
        model: parsed.values.model,
        effort: parsed.values.effort,
        reset: parsed.values.reset,
        stop: parsed.values.stop,
        history: parsed.values.history,
        abortSignal: deps.abortSignal,
        supervisorAdapter: deps.supervisorAdapter,
        supervisorBinding: deps.supervisorBinding,
        openForge: deps.openForge,
        outbox: deps.outbox,
        fetch: deps.fetch,
      });
    },
    async supervisor() {
      const sub = parsed.positionals[1];
      if (sub === 'add') {
        const name = parsed.positionals[2]?.trim();
        if (!name) {
          stderr.write('solosteward supervisor add: supervisor name is required\n');
          return 2;
        }
        if (parsed.positionals.length > 3) {
          stderr.write(`solosteward supervisor add: unexpected positional argument "${parsed.positionals[3]}"\n`);
          return 2;
        }
        const { addSupervisor, assertSafeSupervisorName, supervisorConfigPath } = await import('./registry.ts');
        let safeName: string;
        try {
          safeName = assertSafeSupervisorName(name);
        } catch (err) {
          stderr.write(`solosteward supervisor add: ${err instanceof Error ? err.message : String(err)}\n`);
          return 2;
        }
        const record = await addSupervisor(home, safeName);
        const harness = parsed.values.harness?.trim();
        const model = parsed.values.model?.trim();
        const effort = parsed.values.effort?.trim();
        const worktreeRaw = parsed.values.worktree?.trim();
        const webhookUrl = parsed.values['webhook-url']?.trim();
        const hasConfigFlags = Boolean(harness || model || effort || worktreeRaw || webhookUrl);
        let savedConfig: Record<string, unknown> | undefined;
        if (hasConfigFlags) {
          const cfgPath = supervisorConfigPath(home, safeName);
          const existing = (await readSupervisorConfigRow(cfgPath)) ?? {};
          if (harness) existing.harness = harness;
          if (model) existing.model = model;
          if (effort) existing.effort = effort;
          if (worktreeRaw) existing.worktree = resolve(cwd, worktreeRaw);
          if (webhookUrl) existing.webhookUrl = webhookUrl;
          await mkdir(dirname(cfgPath), { recursive: true });
          await writeFile(cfgPath, `${JSON.stringify(existing, null, 2)}\n`);
          savedConfig = existing;
        }
        if (parsed.values.json) {
          stdout.write(`${JSON.stringify({ ...record, ...(savedConfig ? { config: savedConfig } : {}) })}\n`);
        } else {
          stdout.write(`added supervisor ${record.name}\n`);
        }
        return 0;
      }
      if (sub === 'list') {
        if (parsed.positionals.length > 2) {
          stderr.write(`solosteward supervisor list: unexpected positional argument "${parsed.positionals[2]}"\n`);
          return 2;
        }
        const { DEFAULT_SUPERVISOR, groupProjectsBySupervisor, listSupervisors } = await import('./registry.ts');
        const [supervisors, grouped] = await Promise.all([
          listSupervisors(home),
          groupProjectsBySupervisor(home),
        ]);
        const rows = supervisors.map((s) => ({
          name: s.name,
          addedAt: s.addedAt,
          projects: (grouped.get(s.name) ?? []).map((p) => p.slug),
        }));
        if (grouped.has(DEFAULT_SUPERVISOR) && !rows.some((r) => r.name === DEFAULT_SUPERVISOR)) {
          rows.unshift({
            name: DEFAULT_SUPERVISOR,
            addedAt: '',
            projects: grouped.get(DEFAULT_SUPERVISOR)!.map((p) => p.slug),
          });
        }
        if (parsed.values.json) {
          stdout.write(`${JSON.stringify(rows)}\n`);
          return 0;
        }
        if (!rows.length) {
          stdout.write('supervisors: none\n');
          return 0;
        }
        for (const row of rows) {
          const projectsLabel = row.projects.length ? row.projects.join(',') : 'none';
          stdout.write(`${row.name}  projects=${projectsLabel}\n`);
        }
        return 0;
      }
      if (sub === 'bind') {
        const projectArg = parsed.positionals[2]?.trim();
        if (!projectArg) {
          stderr.write('solosteward supervisor bind: project is required\n');
          return 2;
        }
        if (parsed.positionals.length > 4) {
          stderr.write(`solosteward supervisor bind: unexpected positional argument "${parsed.positionals[4]}"\n`);
          return 2;
        }
        const supFlag = await resolveSupervisorFlag();
        if (!supFlag.ok) return supFlag.code;
        const { DEFAULT_SUPERVISOR, bindProjectSupervisor, resolveProjectSupervisor } = await import('./registry.ts');
        const targetSupervisor = parsed.positionals[3]?.trim() || supFlag.supervisor || DEFAULT_SUPERVISOR;
        const slug = await resolveProjectSlug(home, cwd, projectArg);
        const updated = await bindProjectSupervisor(home, slug, targetSupervisor);
        if (parsed.values.json) {
          stdout.write(`${JSON.stringify(updated)}\n`);
        } else {
          stdout.write(`bound ${updated.owner}/${updated.repo} to supervisor ${resolveProjectSupervisor(updated)}\n`);
        }
        return 0;
      }
      if (sub === 'unbind') {
        const projectArg = parsed.positionals[2]?.trim();
        if (!projectArg) {
          stderr.write('solosteward supervisor unbind: project is required\n');
          return 2;
        }
        if (parsed.positionals.length > 3) {
          stderr.write(`solosteward supervisor unbind: unexpected positional argument "${parsed.positionals[3]}"\n`);
          return 2;
        }
        const { unbindProjectSupervisor } = await import('./registry.ts');
        const slug = await resolveProjectSlug(home, cwd, projectArg);
        const updated = await unbindProjectSupervisor(home, slug);
        if (parsed.values.json) {
          stdout.write(`${JSON.stringify(updated)}\n`);
        } else {
          stdout.write(`unbound ${updated.owner}/${updated.repo}\n`);
        }
        return 0;
      }
      return commands.chat();
    },
    async inbox() {
      const sub = parsed.positionals[1];
      if (sub === 'serve') {
        const host = parsed.values.host?.trim() || '127.0.0.1';
        let port = 0;
        if (parsed.values.port !== undefined) {
          const parsedPort = Number(parsed.values.port);
          if (!Number.isInteger(parsedPort) || parsedPort < 0 || parsedPort > 65535) {
            stderr.write(`solosteward inbox serve: invalid --port "${parsed.values.port}"\n`);
            return 2;
          }
          port = parsedPort;
        }
        const rawSecret = parsed.values.secret;
        const sharedSecret = (rawSecret === undefined || rawSecret === 'env'
          ? readEnvString(env, 'SOLOSTEWARD_INBOX_SECRET', 'ROUNDTABLE_INBOX_SECRET')
          : rawSecret)?.trim() || undefined;

        const { startInboundWebhookServer } = await import('./inbox-ingest.ts');
        const server = await startInboundWebhookServer({
          home,
          host,
          port,
          ['secret']: sharedSecret,
          now: deps.now,
        });
        stdout.write(`solosteward inbox: listening on ${server.url}\n`);
        try {
          await deps.onInboxServerReady?.(server);
          if (deps.runOnce) return 0;
          if (!deps.abortSignal?.aborted) {
            await new Promise<void>((resolveWait) => {
              const onStop = () => {
                process.off('SIGINT', onStop);
                process.off('SIGTERM', onStop);
                deps.abortSignal?.removeEventListener('abort', onStop);
                resolveWait();
              };
              process.once('SIGINT', onStop);
              process.once('SIGTERM', onStop);
              deps.abortSignal?.addEventListener('abort', onStop, { once: true });
            });
          }
          return 0;
        } finally {
          await server.close();
        }
      }
      if (sub === 'send') {
        const supFlag = await resolveSupervisorFlag();
        if (!supFlag.ok) return supFlag.code;
        const text = parsed.values.text?.trim() ?? '';
        if (!text) {
          stderr.write('solosteward inbox send: --text is required\n');
          return 2;
        }
        let issue: number | undefined;
        if (parsed.values.issue !== undefined) {
          if (!/^\d+$/.test(parsed.values.issue.trim())) {
            stderr.write('solosteward inbox send: --issue must be a non-negative integer\n');
            return 2;
          }
          issue = Number(parsed.values.issue.trim());
        }
        const { ingestInboundMessage } = await import('./inbox-ingest.ts');
        const result = ingestInboundMessage(
          home,
          {
            text,
            channel: parsed.values.channel,
            sender: parsed.values.sender,
            externalId: parsed.values['external-id'],
            issue,
            slug: parsed.values.slug,
            ...(supFlag.supervisor ? { supervisor: supFlag.supervisor } : {}),
          },
          { now: deps.now, ...(supFlag.supervisor ? { supervisor: supFlag.supervisor } : {}) },
        );
        if (parsed.values.json) {
          stdout.write(`${JSON.stringify({ ...result.notice, deduplicated: result.deduplicated })}\n`);
        } else {
          const source = [result.notice.channel, result.notice.sender].filter(Boolean).join(':');
          const sourceLabel = source ? ` [${source}]` : '';
          const state = result.deduplicated ? 'deduplicated' : 'enqueued';
          stdout.write(`${result.notice.id} (${state})${sourceLabel} ${result.notice.reason ?? ''}\n`);
        }
        return 0;
      }
      if (sub === 'list') {
        const supFlag = await resolveSupervisorFlag();
        if (!supFlag.ok) return supFlag.code;
        const { openSupervisorInbox } = await import('./supervisor-inbox.ts');
        const inbox = openSupervisorInbox(home, {
          now: deps.now,
          ...(supFlag.supervisor ? { supervisor: supFlag.supervisor } : {}),
        });
        const entries = inbox.list(parsed.values.pending ? { status: 'pending' } : {});
        if (parsed.values.json) {
          stdout.write(`${JSON.stringify(entries)}\n`);
          return 0;
        }
        if (!entries.length) {
          stdout.write('inbox: empty\n');
          return 0;
        }
        for (const entry of entries) {
          const source = [entry.channel, entry.sender].filter(Boolean).join(':');
          const sourceLabel = source ? ` [${source}]` : '';
          const body = entry.reason ?? entry.title ?? '';
          stdout.write(`${entry.id} ${entry.status} ${entry.kind}${sourceLabel} #${entry.issue} ${body}`.trimEnd() + '\n');
        }
        return 0;
      }
      stderr.write('solosteward inbox: subcommand must be send, list, or serve\n');
      return 2;
    },
    async outbox() {
      const sub = parsed.positionals[1];
      if (sub !== 'list' && sub !== 'flush') {
        stderr.write('solosteward outbox: subcommand must be list or flush\n');
        return 2;
      }
      if (parsed.positionals.length > 2) {
        stderr.write(`solosteward outbox ${sub}: unexpected positional argument "${parsed.positionals[2]}"\n`);
        return 2;
      }

      const supFlag = await resolveSupervisorFlag();
      if (!supFlag.ok) return supFlag.code;

      let channel: string | undefined;
      if (parsed.values.channel !== undefined) {
        channel = parsed.values.channel.trim();
        if (!channel) {
          stderr.write(`solosteward outbox ${sub}: --channel must not be empty\n`);
          return 2;
        }
      }

      const { loadWebhookAdapters, openOutbox, outboxPath } = await import('./outbox.ts');
      const outbox = openOutbox(outboxPath(home, supFlag.supervisor), {
        now: deps.now,
        ...(supFlag.supervisor ? { supervisor: supFlag.supervisor } : {}),
      });

      if (sub === 'list') {
        let status: 'pending' | 'delivered' | 'dead_letter' | undefined;
        if (typeof parsed.values.status === 'string') {
          const rawStatus = parsed.values.status.trim();
          if (rawStatus !== 'pending' && rawStatus !== 'delivered' && rawStatus !== 'dead_letter') {
            stderr.write(
              `solosteward outbox list: invalid --status "${parsed.values.status}" (expected pending, delivered, or dead_letter)\n`,
            );
            return 2;
          }
          status = rawStatus;
        }

        const entries = outbox.list({
          ...(status ? { status } : {}),
          ...(channel ? { channel } : {}),
        });
        if (parsed.values.json) {
          stdout.write(`${JSON.stringify(entries)}\n`);
          return 0;
        }
        if (!entries.length) {
          stdout.write('outbox: empty\n');
          return 0;
        }
        for (const entry of entries) {
          const errorLabel = entry.lastError ? ` error=${entry.lastError}` : '';
          stdout.write(
            `${entry.id} ${entry.status} [${entry.channel}] ${entry.kind} attempts=${entry.attempts}${errorLabel}\n`,
          );
        }
        return 0;
      }

      if (parsed.values.status !== undefined) {
        stderr.write('solosteward outbox flush: --status is not supported for flush\n');
        return 2;
      }

      const adapters = await loadWebhookAdapters(home, env, {
        fetch: deps.fetch,
        ...(supFlag.supervisor ? { supervisor: supFlag.supervisor } : {}),
      });
      const resolvedAdapters: Record<string, (typeof adapters)[string]> = { ...adapters };
      if (adapters.default) {
        for (const entry of outbox.pending(channel)) {
          if (!resolvedAdapters[entry.channel]) {
            resolvedAdapters[entry.channel] = adapters.default;
          }
        }
      }
      const result = await outbox.flush(resolvedAdapters, {
        now: deps.now,
        ...(channel ? { channel } : {}),
      });
      if (parsed.values.json) {
        stdout.write(`${JSON.stringify(result)}\n`);
        return 0;
      }
      stdout.write(
        `outbox flush: delivered=${result.delivered.length} retried=${result.retried.length} dead_lettered=${result.deadLettered.length} skipped=${result.skipped.length}\n`,
      );
      return 0;
    },
    async 'launchd-plist'() {
      if (parsed.values.global) {
        const logDir = parsed.values['log-dir'];
        if (!logDir) {
          stderr.write('solosteward launchd-plist: --global requires --log-dir\n');
          return 2;
        }
        stdout.write(renderGlobalLaunchdPlist({
          releasesRoot: resolve(parsed.values.releases ?? defaultReleasesRoot(home, env)),
          logDir: resolve(logDir),
          nodePath: process.execPath,
        }));
        return 0;
      }
      if (!workspaceFlag) {
        stderr.write('solosteward launchd-plist: --workspace is required\n');
        return 2;
      }
      const workspace = await resolveWorkspace(cwd, workspaceFlag);
      const releasesRoot = resolve(parsed.values.releases ?? defaultReleasesRoot(home, env));
      stdout.write(renderLaunchdPlist({
        workspace,
        releasesRoot,
        nodePath: process.execPath,
      }));
      return 0;
    },
    async 'systemd-unit'() {
      if (!parsed.values.global) {
        stderr.write('solosteward systemd-unit: --global is required\n');
        return 2;
      }
      const logDir = parsed.values['log-dir'];
      if (!logDir) {
        stderr.write('solosteward systemd-unit: --global requires --log-dir\n');
        return 2;
      }
      stdout.write(renderGlobalSystemdUnit({
        releasesRoot: resolve(parsed.values.releases ?? defaultReleasesRoot(home, env)),
        logDir: resolve(logDir),
        nodePath: process.execPath,
      }));
      return 0;
    },
    async doctor() {
      const workspace = await resolveWorkspace(cwd, workspaceFlag);
      try {
        const settings = await loadSettings(workspace);
        const pathEntries = (env.PATH ?? '').split(delimiter).filter(Boolean);
        const native: NativeRunner = deps.native ?? { run: async () => { throw new ConfigRefusal('missing native runner'); } };
        await pipelineDoctor({
          workspace,
          entryPath,
          settings,
          pathEntries,
          native,
        });
        await (deps.resolveProductionClients ?? resolveProductionClients)(workspace);
        await clearRefusedMarker(workspace);
        stdout.write(`solosteward doctor: ok (${settings.e2e.checkName})\n`);
        return 0;
      } catch (err) {
        if (err instanceof ConfigRefusal) {
          stderr.write(`solosteward doctor: ${err.message}\n`);
          return await finishConfigRefusal(workspace, env, err.message);
        }
        throw err;
      }
    },
    async rollback() {
      const workspace = await resolveWorkspace(cwd, workspaceFlag);
      const releasesRoot = releasesRootForEntry(entryPath);
      const failedSha = await resolvePinnedSha(entryPath, releasesRoot);
      const clients = deps.forge && deps.git
        ? { forge: deps.forge }
        : await (deps.resolveProductionClients ?? resolveProductionClients)(workspace);
      const upgradeForge = upgradeForgeFromClients(clients.forge);
      if (!upgradeForge) {
        stderr.write('solosteward rollback: missing forge client\n');
        return 1;
      }
      const ok = await runPinRollback({
        workspace,
        releasesRoot,
        failedSha,
        forge: upgradeForge,
      });
      if (!ok) {
        stderr.write('solosteward rollback: no previous pin to restore\n');
        return 1;
      }
      stdout.write('solosteward rollback: restored previous pin\n');
      return 0;
    },
    async run() {
      const workspace = await resolveWorkspace(cwd, workspaceFlag);
      if (readEnvString(env, 'SOLOSTEWARD_SUPERVISOR', 'ROUNDTABLE_SUPERVISOR') === LAUNCHD_SUPERVISOR) {
        const starts = await recordSupervisedStart(workspace);
        if (supervisedStartLimitExceeded(starts)) {
          const releasesRoot = releasesRootForEntry(entryPath);
          const failedSha = await resolvePinnedSha(entryPath, releasesRoot);
          const clients = deps.forge && deps.git
            ? { forge: deps.forge }
            : await (deps.resolveProductionClients ?? resolveProductionClients)(workspace);
          const upgradeForge = upgradeForgeFromClients(clients.forge);
          if (upgradeForge) {
            const inbox = openInbox(workspace);
            inbox.append({
              id: `restart_budget:${failedSha}`,
              kind: INBOX_KIND.restartBudgetExhaustion,
              body: { failedSha },
            });
            await runPinRollback({
              workspace,
              releasesRoot,
              failedSha,
              forge: upgradeForge,
            });
            await resetSupervisedStarts(workspace);
          }
          return UPGRADE_RESTART_EXIT;
        }
      }
      let ctx: RunContext;
      try {
        ctx = await buildProductionRunContext(workspace, entryPath, { ...deps, spawnFn });
      } catch (err) {
        if (err instanceof ConfigRefusal) {
          stderr.write(`solosteward run: ${err.message}\n`);
          return await finishConfigRefusal(workspace, env, err.message);
        }
        throw err;
      }
      // Config refusal exits 78; launchd restarts after ThrottleInterval (720s), so at most
      // five starts per hour — below the sixth-start rollback threshold.
      try {
        const pathEntries = (env.PATH ?? '').split(delimiter).filter(Boolean);
        const native: NativeRunner = deps.native ?? { run: async () => { throw new ConfigRefusal('missing native runner'); } };
        await pipelineDoctor({
          workspace,
          entryPath,
          settings: ctx.settings,
          pathEntries,
          native,
        });
      } catch (err) {
        if (err instanceof ConfigRefusal) {
          stderr.write(`solosteward run: ${err.message}\n`);
          return await finishConfigRefusal(workspace, env, err.message);
        }
        throw err;
      }
      const blocked = ['rt-sched.py', 'rt-work.sh', 'runtime/rtd.mjs', 'runtime/lib/cli.mjs'];
      const guardSpawn: ProcessSpawn = (command, args, options) => {
        const joined = [command, ...args].join(' ');
        for (const frag of blocked) {
          if (joined.includes(frag)) {
            throw new Error(`refusing to start host scheduler path: ${frag}`);
          }
        }
        return spawnFn(command, args, options);
      };
      ctx.spawn = guardSpawn;
      ctx.usageSpawn = productionUsageSpawn(workspace, guardSpawn);

      const delay = (ms: number) => new Promise<void>((resolveDelay) => { setTimeout(resolveDelay, ms); });
      for (;;) {
        const code = await runLoopFn({ ...ctx, spawn: guardSpawn, usageSpawn: ctx.usageSpawn });
        if (code === CONFIG_REFUSAL) {
          return await finishConfigRefusal(workspace, env, 'configuration refused');
        }
        if (code === UPGRADE_RESTART_EXIT) return code;
        if (code !== 0) return code;
        if (deps.runOnce) return 0;
        await delay(ctx.settings.limits.pollMs);
      }
    },
    async status() {
      if (!workspaceFlag) {
        const supFlag = await resolveSupervisorFlag();
        if (!supFlag.ok) return supFlag.code;
        const { formatRegistryStatus } = await import('./supervisor.ts');
        stdout.write(
          (await formatRegistryStatus(home, supFlag.supervisor ? { supervisor: supFlag.supervisor } : {})).replaceAll(home, '~'),
        );
        return 0;
      }
      const workspace = await resolveWorkspace(cwd, workspaceFlag);
      return printStatus(workspace, entryPath, stdout, deps);
    },
  };

  try {
    return await commands[cmd]();
  } catch (err) {
    const message = String(err instanceof Error ? err.message : err).replaceAll(home, '~');
    if (message.includes('not a git work tree')) {
      stderr.write(`solosteward: not a git work tree\n`);
      return 2;
    }
    stderr.write(`solosteward ${cmd}: ${message}\n`);
    return 1;
  }
}