import { access, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { constants } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { delimiter, join, relative, resolve } from 'node:path';
import { HARNESS_ROWS } from './harness-rows.ts';

import {
  buildPrompt,
  implementerFailsSinceReset,
  implementerGeneration,
  INBOX_KIND,
  poll,
  pollMergeRequiredCheckNames,
  releaseClaimsForIssue,
  type ForgeClient,
  type ForgeIssue,
  type GitClient,
  type PollContext,
} from './intake.ts';
import {
  releasesRootForEntry,
  resolvePinnedSha,
  runUpgradeOneShot,
  UPGRADE_RESTART_EXIT,
  type UpgradeForge,
  type UpgradeHooks,
} from './upgrade.ts';
import { openInbox, type InboxRow } from './inbox.ts';
import { maybeWriteHeartbeat } from './heartbeat.ts';
import {
  CAPTURE_STDIO,
  closeChildStdin,
  type AdapterNativeRunner,
  type CreateAdapterDeps,
  type HarnessAdapter,
  type RoleRequest,
  type RoleResult,
  type ProcessSpawn,
  type SpawnHandle,
} from './types.ts';

export const CONFIG_REFUSAL = 78;

export type RoleName = 'implementer' | 'reviewer' | 'fixer';

export interface RoleRow {
  mode: 'dispatch' | 'native';
  harness?: string;
  model?: string;
}

export interface Settings {
  version: number;
  e2e: { command: string; timeoutMs: number; checkName: string };
  roles: Record<RoleName, RoleRow>;
  limits: {
    usageCap: number;
    acceptanceRounds: number;
    reviewTimeoutMs: number;
    localCheckMs: number;
    pollMs: number;
    cycleDeadlineMs: number;
    maxTurns: number;
    usagePausePercent: number;
    implementerAttempts: number;
  };
  merge: {
    autoPaths: string[];
    silentPaths: string[];
    testGlobs: string[];
    safetyPaths: string[];
    requiredChecks: string[];
  };
  upgrade: { follow: boolean };
  heartbeat?: { issue?: number };
}

export interface NativeRunner {
  run(request: unknown): Promise<unknown>;
}

export interface DoctorDeps {
  workspace: string;
  entryPath: string;
  settings: Settings;
  native?: NativeRunner | null;
  pathEntries?: string[];
  realpathFn?: (p: string) => Promise<string>;
}

export type RunContext = DoctorDeps & PollContext & {
  upgradeHooks?: UpgradeHooks;
  upgradeForge?: UpgradeForge;
  usagePercent?: () => Promise<number | null>;
  /** Test hook: fixed pause-window key instead of parsing usage JSON or the ISO week. */
  usagePauseWindowKey?: string;
  /** Test hook: clock for ISO-week pause keys when usage JSON has no reset date. */
  usagePauseAt?: Date;
  usageSpawn?: ProcessSpawn;
  spawn?: ProcessSpawn;
  git?: GitClient;
  parentEnv?: NodeJS.ProcessEnv;
  stdout?: NodeJS.WriteStream;
  stderr?: NodeJS.WriteStream;
  heartbeatFirstCycle?: boolean;
};

const SOLOSTEWARD_GIT_NAME = 'solosteward';
const SOLOSTEWARD_GIT_EMAIL = 'solosteward@users.noreply.github.com';

const FORBIDDEN_ENV_EXACT = new Set([
  'GH_TOKEN',
  'GITHUB_TOKEN',
  'GH_ENTERPRISE_TOKEN',
  'GITHUB_ENTERPRISE_TOKEN',
  'GH_HOST',
  'GH_CONFIG_DIR',
  'SSH_AUTH_SOCK',
  'GIT_ASKPASS',
  'SSH_ASKPASS',
]);

export function spawnChildEnv(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  return Object.fromEntries(
    Object.entries(env).filter(([key]) => {
      if (FORBIDDEN_ENV_EXACT.has(key)) return false;
      if (key.startsWith('GH_') || key.startsWith('GITHUB_')) return false;
      if (key.endsWith('_TOKEN')) return false;
      return true;
    }),
  );
}

export async function isolatedChildEnv(
  parentEnv: NodeJS.ProcessEnv = process.env,
): Promise<{ env: NodeJS.ProcessEnv; cleanup: () => Promise<void> }> {
  const ghConfigDir = await mkdtemp(join(tmpdir(), 'rt-gh-config-'));
  const gitConfigDir = await mkdtemp(join(tmpdir(), 'rt-git-config-'));
  const gitConfigGlobal = join(gitConfigDir, 'gitconfig');
  await writeFile(gitConfigGlobal, '', 'utf8');
  const env: NodeJS.ProcessEnv = {
    ...spawnChildEnv(parentEnv),
    GH_CONFIG_DIR: ghConfigDir,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: gitConfigGlobal,
    GIT_TERMINAL_PROMPT: '0',
    GIT_AUTHOR_NAME: SOLOSTEWARD_GIT_NAME,
    GIT_AUTHOR_EMAIL: SOLOSTEWARD_GIT_EMAIL,
    GIT_COMMITTER_NAME: SOLOSTEWARD_GIT_NAME,
    GIT_COMMITTER_EMAIL: SOLOSTEWARD_GIT_EMAIL,
  };
  return {
    env,
    cleanup: async () => {
      await rm(ghConfigDir, { recursive: true, force: true });
      await rm(gitConfigDir, { recursive: true, force: true });
    },
  };
}

export function issueBranchName(issueNumber: number): string {
  return `rt/${issueNumber}`;
}

type InboxHandle = ReturnType<typeof openInbox>;

export async function runJournalStep(
  inbox: InboxHandle,
  row: InboxRow,
  effect: () => void | Promise<void>,
): Promise<void> {
  if (inbox.applied(row.id)) return;
  if (!inbox.row(row.id)) inbox.append(row);
  await effect();
  if (!inbox.applied(row.id)) inbox.markApplied(row.id);
}

export function usagePauseJournalId(windowKey: string): string {
  return `usage_pause:${windowKey}`;
}

export function isoWeekKey(at: Date): string {
  const d = new Date(Date.UTC(at.getFullYear(), at.getMonth(), at.getDate()));
  const dayNum = d.getUTCDay() || 7;
  d.setUTCDate(d.getUTCDate() + 4 - dayNum);
  const yearStart = new Date(Date.UTC(d.getUTCFullYear(), 0, 1));
  const weekNo = Math.ceil((((d.getTime() - yearStart.getTime()) / 86_400_000) + 1) / 7);
  return `${d.getUTCFullYear()}-W${String(weekNo).padStart(2, '0')}`;
}

export function weeklyUsagePauseWindowKey(usageValue: unknown, at = new Date()): string {
  const reset = parseWeeklyUsageResetKey(usageValue);
  if (reset) return reset;
  return isoWeekKey(at);
}

const USAGE_RESET_KEYS = ['resetsAt', 'weeklyResetAt', 'resetAt', 'resetDate', 'weeklyReset', 'reset'] as const;

function readUsageResetFromRecord(record: Record<string, unknown>): string | null {
  for (const key of USAGE_RESET_KEYS) {
    const candidate = record[key];
    if (typeof candidate === 'string' && candidate.trim()) return candidate.trim();
  }
  return null;
}

export function parseWeeklyUsageResetKey(value: unknown): string | null {
  if (!value || typeof value !== 'object') return null;
  const root = value as Record<string, unknown>;
  const top = readUsageResetFromRecord(root);
  if (top) return top;
  const plan = root.plan;
  if (!plan || typeof plan !== 'object') return null;
  const weeklyLimit = (plan as Record<string, unknown>).weeklyLimit;
  if (!weeklyLimit || typeof weeklyLimit !== 'object') return null;
  return readUsageResetFromRecord(weeklyLimit as Record<string, unknown>);
}

export function parseWeeklyUsagePercent(value: unknown): number | null {
  if (!value || typeof value !== 'object') return null;
  const root = value as Record<string, unknown>;
  const usedPercent = root.usedPercent;
  if (typeof usedPercent === 'number' && !Number.isNaN(usedPercent)) return usedPercent;
  const plan = root.plan;
  if (!plan || typeof plan !== 'object') return null;
  const weeklyLimit = (plan as Record<string, unknown>).weeklyLimit;
  if (!weeklyLimit || typeof weeklyLimit !== 'object') return null;
  const percent = (weeklyLimit as Record<string, unknown>).percent;
  if (typeof percent !== 'number' || Number.isNaN(percent)) return null;
  return percent;
}

export function weeklyUsagePauseReason(
  percent: number | null,
  threshold: number,
  paused: boolean,
): string {
  if (!paused) {
    return percent === null ? 'unknown' : `${percent}%`;
  }
  if (percent === null) return 'paused (weekly limit unknown)';
  if (percent >= threshold) return `paused (${percent}% >= ${threshold}%)`;
  return `paused (${percent}%)`;
}

export function usageShouldPause(percent: number | null, threshold: number): boolean {
  return percent === null || percent >= threshold;
}

async function readGrokUsageStdout(
  spawn: ProcessSpawn,
  grokCommand: string,
  cwd: string,
): Promise<string> {
  return new Promise((resolve) => {
    let stdout = '';
    const child = spawn(grokCommand, ['usage', '--json'], { cwd, stdio: CAPTURE_STDIO });
    closeChildStdin(child);
    child.stdout?.on('data', (chunk) => { stdout += chunk.toString(); });
    child.on('error', () => resolve(''));
    child.on('close', (code) => resolve(code === 0 ? stdout : ''));
  });
}

export type WeeklyUsageSnapshot = { percent: number | null; windowKey: string };

export type WeeklyUsageUnknownReason =
  | 'missing_spawn'
  | 'grok_missing'
  | 'spawn_failed'
  | 'empty_output'
  | 'invalid_json'
  | 'missing_percent';

export function describeWeeklyUsageUnknown(reason: WeeklyUsageUnknownReason): string {
  switch (reason) {
    case 'missing_spawn': return 'no grok usage spawn configured';
    case 'grok_missing': return 'grok not found on PATH';
    case 'spawn_failed': return 'grok usage spawn failed';
    case 'empty_output': return 'grok usage failed or returned empty output';
    case 'invalid_json': return 'grok usage JSON invalid';
    default: return 'grok usage JSON missing weekly percent';
  }
}

function finishWeeklyUsageRead(
  ctx: RunContext,
  percent: number | null,
  windowKey: string,
  unknownReason?: WeeklyUsageUnknownReason,
): WeeklyUsageSnapshot {
  if (percent === null && unknownReason && !ctx.usagePercent) {
    const errStream = ctx.stderr ?? process.stderr;
    errStream.write(`solosteward: ${describeWeeklyUsageUnknown(unknownReason)}\n`);
  }
  return { percent, windowKey };
}

export async function readWeeklyUsage(ctx: RunContext): Promise<WeeklyUsageSnapshot> {
  const at = ctx.usagePauseAt ?? new Date();
  const windowFromAt = ctx.usagePauseWindowKey ?? weeklyUsagePauseWindowKey(null, at);
  if (ctx.usagePercent) {
    return {
      percent: await ctx.usagePercent(),
      windowKey: windowFromAt,
    };
  }
  const spawn = ctx.usageSpawn;
  if (!spawn) {
    return finishWeeklyUsageRead(ctx, null, windowFromAt, 'missing_spawn');
  }
  const pathDirs = ctx.pathEntries ?? splitPath(process.env.PATH);
  if (!(await executableOnPath('grok', pathDirs))) {
    return finishWeeklyUsageRead(ctx, null, windowFromAt, 'grok_missing');
  }
  let stdout = '';
  try {
    stdout = await readGrokUsageStdout(spawn, 'grok', ctx.workspace ?? '');
  } catch {
    return finishWeeklyUsageRead(ctx, null, windowFromAt, 'spawn_failed');
  }
  const windowFallback = ctx.usagePauseWindowKey ?? weeklyUsagePauseWindowKey(null, at);
  if (!stdout.trim()) {
    return finishWeeklyUsageRead(ctx, null, windowFallback, 'empty_output');
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    return finishWeeklyUsageRead(ctx, null, windowFallback, 'invalid_json');
  }
  const percent = parseWeeklyUsagePercent(parsed);
  const windowKey = ctx.usagePauseWindowKey ?? weeklyUsagePauseWindowKey(parsed, at);
  if (percent === null) {
    return finishWeeklyUsageRead(ctx, null, windowKey, 'missing_percent');
  }
  return { percent, windowKey };
}

export async function readWeeklyUsagePercent(ctx: RunContext): Promise<number | null> {
  return (await readWeeklyUsage(ctx)).percent;
}

export function usageResumeJournalId(windowKey: string): string {
  return `usage_resume:${windowKey}`;
}

function syncUsagePauseJournal(
  workspace: string,
  windowKey: string,
  paused: boolean,
  percent: number | null,
): void {
  const inbox = openInbox(workspace);
  const pauseId = usagePauseJournalId(windowKey);
  if (paused) {
    if (!inbox.row(pauseId)) {
      inbox.append({ id: pauseId, kind: 'usage_pause', body: { percent, window: windowKey } });
    }
    return;
  }
  const prefix = 'usage_pause:';
  for (const row of inbox.rows()) {
    if (row.kind !== 'usage_pause' || !row.id.startsWith(prefix)) continue;
    const key = row.id.slice(prefix.length);
    const resumeId = usageResumeJournalId(key);
    if (!inbox.row(resumeId)) {
      inbox.append({ id: resumeId, kind: 'usage_resume', body: { percent, window: key } });
    }
  }
}

export function formatPollCycleLine(
  at: Date,
  eligibleCount: number,
  claimedIssue: number | null,
  usage: WeeklyUsageSnapshot,
  paused: boolean,
  threshold: number,
): string {
  const claim = claimedIssue == null ? 'idle' : String(claimedIssue);
  const usageText = weeklyUsagePauseReason(usage.percent, threshold, paused);
  return `${at.toISOString()} eligible=${eligibleCount} claim=${claim} usage=${usageText}`;
}

export class ConfigRefusal extends Error {
  readonly code = CONFIG_REFUSAL;
  constructor(message: string) {
    super(message);
    this.name = 'ConfigRefusal';
  }
}

function refuse(message: string): never {
  throw new ConfigRefusal(message);
}

const ROLE_NAMES: RoleName[] = ['implementer', 'reviewer', 'fixer'];

export async function loadSettings(workspace: string): Promise<Settings> {
  const file = join(workspace, '.roundtable', 'settings.json');
  let raw: string;
  try {
    raw = await readFile(file, 'utf8');
  } catch {
    refuse('missing .roundtable/settings.json');
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    refuse('invalid .roundtable/settings.json');
  }
  return normalizeSettings(parsed as Settings);
}

const DEFAULT_SILENT_PATHS = ['docs/**'];
const DEFAULT_IMPLEMENTER_ATTEMPTS = 3;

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

async function executableOnPath(name: string, dirs: string[]): Promise<boolean> {
  for (const dir of dirs) {
    if (!dir) continue;
    const file = join(dir, name);
    try {
      await access(file, constants.X_OK);
      return true;
    } catch {
      /* try next PATH entry */
    }
  }
  return false;
}

function splitPath(pathEnv: string | undefined): string[] {
  if (!pathEnv) return [];
  return pathEnv.split(delimiter).filter(Boolean);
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

export async function runLoop(ctx: RunContext): Promise<number> {
  try {
    await doctor(ctx);
  } catch (err) {
    if (err instanceof ConfigRefusal) return CONFIG_REFUSAL;
    throw err;
  }

  if (
    ctx.settings.upgrade.follow
    && ctx.workspace
    && ctx.upgradeHooks
    && ctx.upgradeForge
    && ctx.entryPath
  ) {
    const releasesRoot = releasesRootForEntry(ctx.entryPath);
    const pinnedSha = await resolvePinnedSha(ctx.entryPath, releasesRoot);
    const upgradeOutcome = await runUpgradeOneShot({
      workspace: ctx.workspace,
      entryPath: ctx.entryPath,
      settings: ctx.settings,
      releasesRoot,
      pinnedSha,
      forge: ctx.upgradeForge,
      hooks: ctx.upgradeHooks,
    });
    if (upgradeOutcome === 'upgraded') return UPGRADE_RESTART_EXIT;
  }

  const usage = await readWeeklyUsage(ctx);
  const paused = usageShouldPause(usage.percent, ctx.settings.limits.usagePausePercent);
  const usagePaused = ctx.usagePaused ?? { value: false };
  usagePaused.value = paused;
  ctx.usagePaused = usagePaused;
  if (ctx.workspace) {
    syncUsagePauseJournal(ctx.workspace, usage.windowKey, paused, usage.percent);
  }

  const pollStats = await poll(ctx);
  const pollAt = ctx.usagePauseAt ?? new Date();
  const out = ctx.stdout ?? process.stdout;
  out.write(`${formatPollCycleLine(pollAt, pollStats.eligibleCount, pollStats.claimedIssue, usage, paused, ctx.settings.limits.usagePausePercent)}\n`);
  await maybeWriteHeartbeat(ctx, { at: pollAt, eligibleCount: pollStats.eligibleCount, claimedIssue: pollStats.claimedIssue, usage, paused });

  if (ctx.workspace && ctx.forge && ctx.git && ctx.spawn && ctx.native) {
    const inbox = openInbox(ctx.workspace);
    const claim = inbox
      .rows()
      .find((row) => row.kind === 'claim' && !inbox.applied(row.id));
    const issueNumber = claim?.body?.issue;
    if (typeof issueNumber === 'number') {
      await runImplementerPullRequest(ctx, issueNumber);
    }
  }

  return 0;
}

const IMPLEMENTER_BLOCK_COMMENT = 'SoloSteward: the implementer failed repeatedly. This issue is ss:blocked until owner intervention.';
const REVIEW_BLOCK_COMMENT = 'SoloSteward: the reviewer failed repeatedly. This issue is ss:blocked until owner intervention.';
const FIXER_BLOCK_COMMENT = 'SoloSteward: fixer rounds for red checks are exhausted. This issue is ss:blocked until owner intervention.';

async function blockLabeled(ctx: RunContext, issueNumber: number, blockId: string, kind: string, body: Record<string, unknown>, comment: string): Promise<void> {
  const forge = ctx.forge as ForgeClient & { addLabels?(number: number, labels: string[]): Promise<void> };
  const inbox = openInbox(ctx.workspace as string);
  if (!inbox.row(blockId)) {
    inbox.append({ id: blockId, kind, body });
    await forge.addComment(issueNumber, comment);
    if (forge.addLabels) await forge.addLabels(issueNumber, ['ss:blocked']);
  }
  releaseClaimsForIssue(inbox, issueNumber);
}

function implementerStepId(issueNumber: number, generation: number): string {
  return generation === 0 ? `implementer:issue:${issueNumber}` : `implementer:issue:${issueNumber}:${generation}`;
}

function implementerFailRowId(issueNumber: number, generation: number, n: number): string {
  return generation === 0 ? `implementer:fail:${issueNumber}:${n}` : `implementer:fail:${issueNumber}:${generation}:${n}`;
}

function implementerBlockId(issueNumber: number, generation: number): string {
  return generation === 0 ? `block:implementer:${issueNumber}` : `block:implementer:${issueNumber}:${generation}`;
}

async function blockImplementerAtCap(
  ctx: RunContext,
  issueNumber: number,
  cap: number,
  generation: number,
): Promise<void> {
  const workspace = ctx.workspace as string;
  const inbox = openInbox(workspace);
  await blockLabeled(
    ctx,
    issueNumber,
    implementerBlockId(issueNumber, generation),
    'implementer_blocked',
    { issue: issueNumber, cap, generation },
    IMPLEMENTER_BLOCK_COMMENT,
  );
  inbox.markApplied(implementerStepId(issueNumber, generation));
}

export async function runImplementerPullRequest(ctx: RunContext, issueNumber: number): Promise<void> {
  const workspace = ctx.workspace;
  const forge = ctx.forge as ForgeClient;
  const git = ctx.git as GitClient;
  const spawn = ctx.spawn as ProcessSpawn;
  const native = ctx.native as AdapterNativeRunner;
  if (!workspace) return;

  const inbox = openInbox(workspace);
  const branch = issueBranchName(issueNumber);
  const generation = implementerGeneration(inbox, issueNumber);
  const pushId = generation === 0 ? `push:${branch}` : `push:${branch}:${generation}`;
  const skipImplementer = inbox.row(pushId) !== undefined;

  let worktreePath = '';
  await runJournalStep(
    inbox,
    { id: `worktree:issue:${issueNumber}`, kind: 'worktree', body: { issue: issueNumber, branch } },
    async () => {
      worktreePath = await git.ensureWorktree(issueNumber, branch);
    },
  );
  if (!worktreePath) {
    worktreePath = await git.ensureWorktree(issueNumber, branch);
  }

  if (generation > 0 && git.resetToDefaultHead) {
    const reset = git.resetToDefaultHead;
    await runJournalStep(
      inbox,
      { id: `worktree:reset:${issueNumber}:${generation}`, kind: 'worktree_reset', body: { issue: issueNumber, branch, generation } },
      async () => { worktreePath = await reset(issueNumber, branch); },
    );
  }

  const settings = ctx.settings;
  const cap = settings.limits.implementerAttempts ?? DEFAULT_IMPLEMENTER_ATTEMPTS;
  const implId = implementerStepId(issueNumber, generation);

  if (!skipImplementer) {
    const failsBeforeRun = implementerFailsSinceReset(inbox, issueNumber);
    if (failsBeforeRun >= cap) {
      await blockImplementerAtCap(ctx, issueNumber, cap, generation);
      return;
    }

    const issue = await forge.getIssue(issueNumber);
    if (!issue) return;
    const adapter = createAdapter({
      settings,
      native,
      spawn,
      grokCommand: 'grok',
      parentEnv: ctx.parentEnv,
    });

    if (!inbox.applied(implId)) {
      if (!inbox.row(implId)) {
        inbox.append({ id: implId, kind: 'implementer', body: { issue: issueNumber, branch } });
      }
      const result = await adapter.run({
        role: 'implementer',
        prompt: buildPrompt(issue),
        worktree: worktreePath,
        timeoutMs: settings.limits.cycleDeadlineMs,
        maxTurns: settings.limits.maxTurns,
        write: true,
      });
      if (result.status !== 'ok') {
        const priorFails = implementerFailsSinceReset(inbox, issueNumber);
        inbox.append({
          id: implementerFailRowId(issueNumber, generation, priorFails + 1),
          kind: INBOX_KIND.implementerFail,
          body: implementerFailBody(issueNumber, result),
        });
        if (priorFails + 1 >= cap) {
          await blockImplementerAtCap(ctx, issueNumber, cap, generation);
        }
        return;
      }
      const implementerRunRowId = `implementer:run:${issueNumber}`;
      if (!inbox.row(implementerRunRowId)) {
        inbox.append({
          id: implementerRunRowId,
          kind: INBOX_KIND.implementerRun,
          body: implementerRunBody(issueNumber, result),
        });
      }
      inbox.markApplied(implId);
    }
  }

  if (!inbox.applied(implId)) return;

  await runJournalStep(inbox, { id: pushId, kind: 'push', body: { branch, issue: issueNumber } }, async () => {
    await git.pushBranch(branch, worktreePath);
  });

  await runJournalStep(inbox, { id: `pr:${branch}`, kind: 'pr', body: { branch, issue: issueNumber } }, async () => {
    const existing = await forge.findPullRequestForBranch(branch);
    if (existing) return;
    await forge.createPullRequest({
      branch,
      title: `Issue #${issueNumber}`,
      body: `Closes #${issueNumber}`,
    });
  });

  const fixerOutcome = await runFixerForRedHead(ctx, issueNumber, worktreePath);
  if (fixerOutcome === 'blocked' || fixerOutcome === 'failed') return;

  await runReviewerPullRequest(ctx, issueNumber);
}

export function reviewJournalId(head: string): string {
  return `review:${head}`;
}

export function implementerRunBody(issueNumber: number, result: RoleResult): Record<string, unknown> {
  return {
    issue: issueNumber,
    runId: result.runId,
    head: result.head,
    usage: result.usage,
  };
}

export function implementerFailBody(issueNumber: number, result: RoleResult): Record<string, unknown> {
  const body: Record<string, unknown> = {
    issue: issueNumber,
    status: result.status,
    runId: result.runId,
    usage: result.usage,
  };
  const detail = (result as { detail?: unknown }).detail;
  if (typeof detail === 'string' && detail.length > 0) body.detail = detail;
  return body;
}

export function reviewJournalBody(
  issueNumber: number,
  input: { branch: string; head: string },
  result: RoleResult,
  implementerRunIdValue: string | null,
): Record<string, unknown> {
  return {
    issue: issueNumber,
    branch: input.branch,
    head: input.head,
    status: result.status,
    verdict: result.verdict,
    runId: result.runId,
    implementerRunId: implementerRunIdValue,
    usage: result.usage,
  };
}

export function reviewIsTerminal(row: InboxRow | undefined): boolean {
  if (!row || row.kind !== INBOX_KIND.review) return false;
  const status = row.body.status;
  if (status === 'timeout') return true;
  if (status === 'ok' && row.body.verdict != null) return true;
  return false;
}

export function implementerRunId(inbox: InboxHandle, issueNumber: number): string | null {
  const runRow = inbox.row(`implementer:run:${issueNumber}`);
  const runId = runRow?.body?.runId;
  return typeof runId === 'string' && runId.length > 0 ? runId : null;
}

export function reviewPassesMergeGate(
  row: InboxRow | undefined,
  implementerId: string | null,
  fixerId: string | null = null,
): boolean {
  if (!row || row.kind !== INBOX_KIND.review) return false;
  if (row.body.status !== 'ok' || row.body.verdict !== 'pass') return false;
  const runId = row.body.runId;
  if (typeof runId !== 'string' || runId.length === 0) return false;
  if (implementerId && runId === implementerId) return false;
  if (fixerId && runId === fixerId) return false;
  return true;
}

function reviewFailCount(inbox: InboxHandle, head: string): number {
  return inbox.rows().filter((row) => row.kind === INBOX_KIND.reviewFail && row.body.head === head).length;
}

type HeadCheck = { name: string; status: string; conclusion: string | null; runId?: string };
type RedCheckForge = ForgeClient & {
  listCheckRuns?(headSha: string): Promise<HeadCheck[]>;
  getFailedCheckLog?(runId: string): Promise<string>;
};

async function pushRecordedHead(
  inbox: InboxHandle,
  git: GitClient,
  issueNumber: number,
  branch: string,
  worktreePath: string,
  head: string,
): Promise<void> {
  await runJournalStep(
    inbox,
    { id: `push:${branch}:${head}`, kind: 'push', body: { branch, issue: issueNumber, head } },
    () => git.pushBranch(branch, worktreePath),
  );
}

async function runFixerForRedHead(
  ctx: RunContext,
  issueNumber: number,
  worktreePath: string,
): Promise<'fixed' | 'blocked' | 'failed' | 'skipped'> {
  const workspace = ctx.workspace;
  const forge = ctx.forge as RedCheckForge;
  const git = ctx.git as GitClient;
  if (!workspace || !forge.listCheckRuns || !worktreePath) return 'skipped';
  const branch = issueBranchName(issueNumber);
  const head = (await forge.findPullRequestForBranch(branch))?.headSha;
  if (!head) return 'skipped';
  const inbox = openInbox(workspace);
  const fixerRows = inbox.rows().filter((row) => row.body.issue === issueNumber && (
    row.kind === INBOX_KIND.fixerRun || row.kind === INBOX_KIND.fixerFail
  ));
  const pending = [...fixerRows].reverse().find((row) => row.kind === INBOX_KIND.fixerRun && typeof row.body.head === 'string' && row.body.head);
  const pendingHead = typeof pending?.body.head === 'string' ? pending.body.head : '';
  if (pendingHead && !inbox.applied(`push:${branch}:${pendingHead}`)) {
    await pushRecordedHead(inbox, git, issueNumber, branch, worktreePath, pendingHead);
    return 'fixed';
  }
  const required = pollMergeRequiredCheckNames(ctx.settings);
  const failing = (await forge.listCheckRuns(head)).filter((check) => (
    required.includes(check.name) && check.status === 'completed' && check.conclusion === 'failure'
  ));
  if (!failing.length) return 'skipped';
  const cap = ctx.settings.limits.acceptanceRounds;
  const blockId = `block:fixer:${issueNumber}`;
  if (fixerRows.length >= cap || inbox.row(blockId)) {
    await blockLabeled(ctx, issueNumber, blockId, 'fixer_blocked', { issue: issueNumber, cap }, FIXER_BLOCK_COMMENT);
    return 'blocked';
  }
  const issue = await forge.getIssue(issueNumber);
  if (!issue) return 'skipped';
  const logs: string[] = [];
  for (const check of failing) {
    if (!check.runId || !forge.getFailedCheckLog) continue;
    try {
      const excerpt = clipRedacted(await forge.getFailedCheckLog(check.runId));
      if (excerpt) logs.push(`Check ${check.name} log:\n${excerpt}`);
    } catch { /* the check name is still in the prompt */ }
  }
  const prompt = [
    `Required checks failed on branch ${branch} at head ${head}: ${failing.map((check) => check.name).join(', ')}.`,
    'Fix the failures in the current worktree.',
    ...logs,
    buildPrompt(issue),
  ].join('\n\n');
  await git.checkoutHead(worktreePath, head);
  const result = await createAdapter({
    settings: ctx.settings,
    native: ctx.native as AdapterNativeRunner,
    spawn: ctx.spawn as ProcessSpawn,
    grokCommand: 'grok',
    parentEnv: ctx.parentEnv,
  }).run({
    role: 'fixer',
    prompt,
    worktree: worktreePath,
    timeoutMs: ctx.settings.limits.cycleDeadlineMs,
    maxTurns: ctx.settings.limits.maxTurns,
    write: true,
  });
  const n = fixerRows.length + 1;
  if (result.status !== 'ok') {
    inbox.append({
      id: `fixer:fail:${issueNumber}:${n}`,
      kind: INBOX_KIND.fixerFail,
      body: { ...implementerFailBody(issueNumber, result), head },
    });
    if (n >= cap) {
      await blockLabeled(ctx, issueNumber, blockId, 'fixer_blocked', { issue: issueNumber, cap }, FIXER_BLOCK_COMMENT);
    }
    return 'failed';
  }
  inbox.append({
    id: `fixer:run:${issueNumber}:${n}`,
    kind: INBOX_KIND.fixerRun,
    body: { issue: issueNumber, head: result.head, runId: result.runId, usage: result.usage },
  });
  if (typeof result.head === 'string' && result.head.length > 0) {
    await pushRecordedHead(inbox, git, issueNumber, branch, worktreePath, result.head);
  }
  return 'fixed';
}

function buildReviewPrompt(issue: ForgeIssue, input: { branch: string; head: string }): string {
  return [
    `Review the open pull request on branch ${input.branch} at head ${input.head}.`,
    'Reply with a JSON RoleResult; set verdict to pass, reject, or block.',
    buildPrompt(issue),
  ].join('\n\n');
}

export async function runReviewerPullRequest(ctx: RunContext, issueNumber: number): Promise<void> {
  const workspace = ctx.workspace;
  const forge = ctx.forge as ForgeClient;
  const git = ctx.git as GitClient;
  const spawn = ctx.spawn as ProcessSpawn;
  const native = ctx.native as AdapterNativeRunner;
  if (!workspace) return;

  const branch = issueBranchName(issueNumber);
  const pr = await forge.findPullRequestForBranch(branch);
  if (!pr) return;

  const head = pr.headSha;
  if (!head) return;

  const inbox = openInbox(workspace);
  const reviewId = reviewJournalId(head);
  if (reviewIsTerminal(inbox.row(reviewId))) return;

  const issue = await forge.getIssue(issueNumber);
  if (!issue) return;

  const settings = ctx.settings;
  const cap = settings.limits.implementerAttempts ?? DEFAULT_IMPLEMENTER_ATTEMPTS;
  const reviewBlock = `block:review:${head}`;
  if (reviewFailCount(inbox, head) >= cap || inbox.row(reviewBlock)) {
    await blockLabeled(ctx, issueNumber, reviewBlock, 'review_blocked', { issue: issueNumber, head, cap }, REVIEW_BLOCK_COMMENT);
    return;
  }

  const adapter = createAdapter({
    settings,
    native,
    spawn,
    grokCommand: 'grok',
    parentEnv: ctx.parentEnv,
  });

  const worktreePath = await git.ensureWorktree(issueNumber, branch);
  await git.checkoutHead(worktreePath, head);
  const result = await adapter.run({
    role: 'reviewer',
    prompt: buildReviewPrompt(issue, { branch, head }),
    worktree: worktreePath,
    timeoutMs: settings.limits.reviewTimeoutMs,
    maxTurns: settings.limits.maxTurns,
    write: false,
  });

  const body = reviewJournalBody(
    issueNumber,
    { branch, head },
    result,
    implementerRunId(inbox, issueNumber),
  );

  if (!reviewIsTerminal({ id: reviewId, kind: INBOX_KIND.review, body } as InboxRow)) {
    const prior = reviewFailCount(inbox, head);
    inbox.append({
      id: `review:fail:${head}:${prior + 1}`,
      kind: INBOX_KIND.reviewFail,
      body: { ...implementerFailBody(issueNumber, result), head },
    });
    if (prior + 1 >= cap) {
      await blockLabeled(ctx, issueNumber, reviewBlock, 'review_blocked', { issue: issueNumber, head, cap }, REVIEW_BLOCK_COMMENT);
    }
    return;
  }
  if (!inbox.row(reviewId)) {
    inbox.append({ id: reviewId, kind: INBOX_KIND.review, body });
  }
}

const SHIPPED_HARNESS = 'grok';

const ROLE_RESULT_SCHEMA = {
  type: 'object',
  required: ['runId', 'status', 'verdict', 'head', 'artifacts', 'evidence', 'usage'],
  properties: {
    runId: { type: 'string' },
    status: { enum: ['ok', 'timeout', 'error', 'budget'] },
    verdict: { anyOf: [{ enum: ['pass', 'reject', 'block'] }, { type: 'null' }] },
    head: { anyOf: [{ type: 'string' }, { type: 'null' }] },
    artifacts: { type: 'array', items: { type: 'string' } },
    evidence: { type: 'array', items: { type: 'string' } },
    usage: { anyOf: [{ type: 'null' }, {
      type: 'object',
      required: ['input', 'output', 'parseOk'],
      properties: { input: { type: 'number' }, output: { type: 'number' }, parseOk: { type: 'boolean' } },
    }] },
  },
};

export const roleResultSchema = () => ROLE_RESULT_SCHEMA;

const schemaTypeText = (n: Record<string, unknown>): string =>
  Array.isArray(n.enum) ? n.enum.map((v) => JSON.stringify(v)).join(' | ')
  : Array.isArray(n.anyOf) ? n.anyOf.map((b) => schemaTypeText(b as Record<string, unknown>)).join(' | ')
  : n.type === 'array' ? `${n.items ? schemaTypeText(n.items as Record<string, unknown>) : 'unknown'}[]`
  : n.type === 'object' ? `{ ${Object.entries((n.properties ?? {}) as Record<string, Record<string, unknown>>).map(([k, v]) => `${k}: ${schemaTypeText(v)}`).join(', ')} }`
  : typeof n.type === 'string' ? n.type : 'unknown';

export function roleResultContract(schema: { required?: readonly string[]; properties?: Record<string, Record<string, unknown>> } = ROLE_RESULT_SCHEMA): string {
  const props = schema.properties ?? {};
  const keys = schema.required?.length ? schema.required : Object.keys(props);
  return `Reply with only a RoleResult JSON object, no prose and no code fence.\nKeys: ${keys.map((k) => `${k} (${schemaTypeText(props[k] ?? {})})`).join(', ')}.`;
}
export const ROLE_RESULT_CONTRACT = roleResultContract(ROLE_RESULT_SCHEMA);

const WRITER_TASK = [
  'Implement the issue in the current worktree.',
  'Run the test named on the issue\'s Test: line, and run `node scripts/run-tests.mjs` if it is fast.',
  'Commit all changes on the current branch with an English message.',
  'Do not push. Do not open pull requests.',
  'Then reply with only the RoleResult JSON. Set status to "ok" and set head to the output of `git rev-parse HEAD`.',
].join('\n');

const ROLE_PROMPTS: Record<RoleName, string> = {
  implementer: `You are the implementer for SoloSteward.\n${WRITER_TASK}\n${ROLE_RESULT_CONTRACT}`,
  reviewer: `You are the reviewer for SoloSteward.\n${ROLE_RESULT_CONTRACT}`,
  fixer: `You are the fixer for SoloSteward.\n${WRITER_TASK}\n${ROLE_RESULT_CONTRACT}`,
};

const CAPTURE_LIMIT_BYTES = 1024 * 1024;

export function appendCaptured(current: string, chunk: Buffer): string {
  const next = current + chunk.toString();
  if (next.length <= CAPTURE_LIMIT_BYTES) return next;
  return next.slice(-CAPTURE_LIMIT_BYTES);
}

function isWeeklyLimit(text: string): boolean {
  return /weekly[- ]limit|weekly limit/i.test(text);
}

function bareError(runId = ''): RoleResult {
  return {
    runId: runId || randomUUID(),
    status: 'error',
    verdict: null,
    head: null,
    artifacts: [],
    evidence: [],
    usage: null,
  };
}

function withAdapterRunId(runId: string, result: RoleResult): RoleResult {
  return { ...result, runId };
}

function isString(value: unknown): value is string {
  return typeof value === 'string';
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((v) => typeof v === 'string');
}

function isRoleUsage(value: unknown): value is NonNullable<RoleResult['usage']> {
  if (!value || typeof value !== 'object') return false;
  const u = value as Record<string, unknown>;
  return typeof u.input === 'number' && typeof u.output === 'number' && typeof u.parseOk === 'boolean';
}

export function validateRoleResult(value: unknown): value is RoleResult {
  if (!value || typeof value !== 'object') return false;
  const r = value as Record<string, unknown>;
  if (!isString(r.runId)) return false;
  if (!['ok', 'timeout', 'error', 'budget'].includes(String(r.status))) return false;
  if (r.verdict !== null && !['pass', 'reject', 'block'].includes(String(r.verdict))) return false;
  if (r.head !== null && !isString(r.head)) return false;
  if (!isStringArray(r.artifacts) || !isStringArray(r.evidence)) return false;
  if (r.usage !== null && !isRoleUsage(r.usage)) return false;
  return true;
}

function resolveRoleRow(settings: Settings, role: RoleName): RoleRow {
  const row = settings.roles[role];
  if (!row) throw new Error(`unknown role: ${role}`);
  return row;
}

export function assertDispatchTarget(
  settings: Settings,
  role: RoleName,
  attempt: { harness?: string; model?: string } = {},
): { harness: string; model: string } {
  const row = resolveRoleRow(settings, role);
  if (row.mode !== 'dispatch') throw new Error(`role "${role}" is not dispatch`);
  const harness = row.harness ?? '';
  const model = row.model ?? '';
  if (attempt.harness !== undefined && attempt.harness !== harness) {
    throw new Error(`role "${role}" is dispatched to harness "${harness}"; refusing "${attempt.harness}"`);
  }
  if (attempt.model !== undefined && attempt.model !== model) {
    throw new Error(`role "${role}" is dispatched to model "${model}"; refusing "${attempt.model}"`);
  }
  if (!Object.hasOwn(HARNESS_ROWS, harness)) {
    throw new Error(`unsupported harness: ${harness}`);
  }
  if (!model) throw new Error('dispatch row requires a model');
  return { harness, model };
}

const EXCERPT_LIMIT = 500;

function redactSecrets(text: string): string {
  return text
    .replace(/\bgithub_pat_[A-Za-z0-9_]+/g, '[redacted]')
    .replace(/\bgh[pousr]_[A-Za-z0-9_]+/g, '[redacted]')
    .replace(/\bsk-[A-Za-z0-9_-]{8,}/g, '[redacted]')
    .replace(/\bAKIA[0-9A-Z]{16}\b/g, '[redacted]')
    .replace(/\bBearer\s+\S+/gi, '[redacted]')
    .replace(/\b(?:token|secret|password|api[_-]?key)\s*[:=]\s*["']?\S+/gi, '[redacted]');
}

function clipRedacted(text: string, max = EXCERPT_LIMIT): string {
  const clean = redactSecrets(text).trim();
  return clean.length <= max ? clean : clean.slice(-max);
}

function failureExcerpt(input: {
  code: number | null;
  stderr: string;
  stopReason?: string;
  message?: string;
}): string {
  const parts = [`exit ${input.code ?? 'null'}`];
  if (input.stopReason) parts.push(`stopReason=${input.stopReason}`);
  if (input.message) parts.push(clipRedacted(input.message));
  const stderr = clipRedacted(input.stderr);
  if (stderr) parts.push(stderr);
  return parts.join('\n').slice(0, EXCERPT_LIMIT * 3);
}

function asRecord(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

function scanJsonObjectEnd(text: string, start: number): number {
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = start; i < text.length; i += 1) {
    const ch = text[i];
    if (inString) {
      if (escaped) {
        escaped = false;
        continue;
      }
      if (ch === '\\') {
        escaped = true;
        continue;
      }
      if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') {
      inString = true;
      continue;
    }
    if (ch === '{') depth += 1;
    else if (ch === '}') {
      depth -= 1;
      if (depth === 0) return i + 1;
    }
  }
  return -1;
}

function extractLastJsonObject(text: string): Record<string, unknown> | null {
  const candidates: string[] = [];
  for (let i = 0; i < text.length; i += 1) {
    if (text.startsWith('```', i)) {
      i += 2;
      continue;
    }
    if (text[i] !== '{') continue;
    const end = scanJsonObjectEnd(text, i);
    if (end <= i) continue;
    candidates.push(text.slice(i, end));
    i = end - 1;
  }
  for (let n = candidates.length - 1; n >= 0; n -= 1) {
    try {
      const value = asRecord(JSON.parse(candidates[n]));
      if (value) return value;
    } catch {
      // The last well-formed object wins; skip fragments.
    }
  }
  return null;
}

function extractReplyObject(env: Record<string, unknown>): Record<string, unknown> | null {
  for (const source of [env.text, env.result]) {
    if (typeof source === 'string' && source.trim()) {
      const extracted = extractLastJsonObject(source);
      if (extracted) return extracted;
    } else {
      const record = asRecord(source);
      if (record) return record;
    }
  }
  return null;
}

function applyEnvelopeUsage(role: Record<string, unknown>, usage: unknown): void {
  const reported = asRecord(role.usage);
  const input = reported?.input;
  const output = reported?.output;
  const missingOrZero = reported == null
    || typeof input !== 'number' || typeof output !== 'number'
    || (input === 0 && output === 0);
  if (!missingOrZero) return;
  const record = asRecord(usage);
  if (!record || typeof record.input_tokens !== 'number' || typeof record.output_tokens !== 'number') return;
  role.usage = { input: record.input_tokens, output: record.output_tokens, parseOk: true };
}

function stdoutRecord(stdout: string): Record<string, unknown> | null {
  try {
    return asRecord(JSON.parse(stdout));
  } catch {
    return null;
  }
}

function envelopeFailure(stdout: string): { stopReason?: string; message?: string } | null {
  const env = stdoutRecord(stdout);
  if (!env || validateRoleResult(env)) return null;
  const stopReason = typeof env.stopReason === 'string' ? env.stopReason : undefined;
  const isError = env.is_error === true;
  const badStop = stopReason !== undefined && stopReason !== 'end_turn';
  if (!isError && !badStop) return null;
  let message: string | undefined;
  if (typeof env.message === 'string' && env.message.trim()) message = env.message.trim();
  else if (typeof env.text === 'string' && env.text.trim()) message = env.text.trim();
  else if (typeof env.result === 'string' && env.result.trim()) message = env.result.trim();
  return { stopReason, message };
}

function roleResultFromOutput(stdout: string): RoleResult | null {
  const env = stdoutRecord(stdout);
  if (!env) return null;
  if (validateRoleResult(env)) return env;
  const reply = extractReplyObject(env);
  if (!reply) return null;
  applyEnvelopeUsage(reply, env.usage);
  return validateRoleResult(reply) ? reply : null;
}

function errorResult(runId: string, status: RoleResult['status'], detail: string): RoleResult {
  const result = withAdapterRunId(runId, { ...bareError(), status });
  if (detail) Object.assign(result, { detail });
  return result;
}

async function runGrokProcess(
  spawn: CreateAdapterDeps['spawn'],
  command: string,
  args: string[],
  cwd: string,
  timeoutMs: number,
  parentEnv?: NodeJS.ProcessEnv,
): Promise<{ code: number | null; stdout: string; stderr: string; timedOut: boolean }> {
  const { env, cleanup } = await isolatedChildEnv(parentEnv ?? process.env);
  try {
    return await new Promise((resolve, reject) => {
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let child: SpawnHandle | null = null;
    const timer = setTimeout(() => {
      timedOut = true;
      child?.kill('SIGTERM');
    }, timeoutMs);

    child = spawn(command, args, { cwd, env, stdio: CAPTURE_STDIO });
    closeChildStdin(child);
    child.stdout?.on('data', (chunk) => { stdout = appendCaptured(stdout, chunk); });
    child.stderr?.on('data', (chunk) => { stderr = appendCaptured(stderr, chunk); });
    child.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr, timedOut });
    });
  });
  } finally {
    await cleanup();
  }
}

async function dispatchRole(
  deps: CreateAdapterDeps,
  request: RoleRequest,
): Promise<RoleResult> {
  const runId = randomUUID();
  const { harness, model } = assertDispatchTarget(deps.settings, request.role);
  const row = HARNESS_ROWS[harness];
  const command = harness === 'grok' ? (deps.grokCommand ?? row.command) : row.command;
  const safetyPaths = deps.settings.merge?.safetyPaths ?? [];
  const tmpDir = await mkdtemp(join(tmpdir(), 'rt-adapter-'));

  const promptFile = join(tmpDir, 'prompt.txt');
  const systemPromptFile = join(tmpDir, 'system-prompt.txt');

  try {
    await writeFile(promptFile, request.prompt, 'utf8');
    await writeFile(systemPromptFile, ROLE_PROMPTS[request.role], 'utf8');

    const args = row.buildArgs({
      prompt: request.prompt,
      promptFile,
      systemPromptFile,
      cwd: request.worktree,
      model,
      maxTurns: request.maxTurns,
      role: request.role,
      safetyPaths,
      rolePrompt: ROLE_PROMPTS[request.role],
    });

    if (args.some((a) => a === '--worktree' || a === '--worktree-ref')) {
      throw new Error('worktree flags are not allowed');
    }

    const outcome = await runGrokProcess(
      deps.spawn,
      command,
      args,
      request.worktree,
      request.timeoutMs,
      deps.parentEnv,
    );

    const failure = envelopeFailure(outcome.stdout);
    const detail = failureExcerpt({
      code: outcome.code,
      stderr: outcome.stderr,
      stopReason: failure?.stopReason,
      message: failure?.message,
    });

    if (outcome.timedOut) return errorResult(runId, 'timeout', detail);

    if (outcome.code !== 0) {
      if (isWeeklyLimit(`${outcome.stdout}\n${outcome.stderr}`)) {
        return errorResult(runId, 'budget', detail);
      }
      return errorResult(runId, 'error', detail);
    }

    if (failure) return errorResult(runId, 'error', detail);

    const role = roleResultFromOutput(outcome.stdout);
    if (!role) {
      return errorResult(runId, 'error', failureExcerpt({
        code: outcome.code,
        stderr: outcome.stderr,
        message: 'invalid role result',
      }));
    }

    return withAdapterRunId(runId, role);
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
}

export function createAdapter(deps: CreateAdapterDeps): HarnessAdapter {
  if (!deps.spawn) throw new Error('createAdapter requires spawn');
  if (!deps.settings) throw new Error('createAdapter requires settings');
  if (!deps.native) throw new Error('createAdapter requires native');

  return {
    async run(request: RoleRequest): Promise<RoleResult> {
      const row = resolveRoleRow(deps.settings, request.role);
      if (row.mode === 'native') {
        return deps.native.run(request);
      }
      return dispatchRole(deps, request);
    },
  };
}

export { SHIPPED_HARNESS, HARNESS_ROWS, ROLE_PROMPTS };