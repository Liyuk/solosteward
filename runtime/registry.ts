/** Global project registry and per-project runtime data. Nothing here is written into a repo. */
import { access, mkdir, readFile, rename, rm, writeFile, appendFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { constants, existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

import { DEFAULT_LANES, type ProjectConfig } from './project-config.ts';
import type { UsageProbe } from './harness.ts';
import type { LaneProfile } from './routing.ts';
import {
  formatDecisionRow,
  formatOutcomeRow,
  formatSchedGap,
  formatSchedSpawn,
  formatSchedStage,
  formatSchedStart,
  formatVetoRow,
} from '../scripts/rt-bench/sources.mjs';

export const DEFAULT_SUPERVISOR = 'default';

const SAFE_SUPERVISOR_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const SAFE_PROJECT_SLUG_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

function isSafeSupervisorName(value: unknown): value is string {
  return typeof value === 'string' && SAFE_SUPERVISOR_RE.test(value) && !value.includes('..');
}

function assertSafeProjectSlug(slug: unknown): string {
  if (typeof slug !== 'string' || !SAFE_PROJECT_SLUG_RE.test(slug) || slug.includes('..')) {
    throw new Error(`invalid project slug: ${typeof slug === 'string' ? slug : typeof slug}`);
  }
  return slug;
}

export function assertSafeSupervisorName(name: string): string {
  if (!isSafeSupervisorName(name)) {
    throw new Error(`invalid supervisor name: ${String(name)}`);
  }
  return name;
}

function resolveSupervisorName(supervisor?: string): string {
  if (supervisor === undefined) return DEFAULT_SUPERVISOR;
  return assertSafeSupervisorName(supervisor);
}

export type SupervisorRecord = {
  name: string;
  addedAt: string;
};

export type ProjectRecord = {
  slug: string;
  owner: string;
  repo: string;
  checkout: string;
  addedAt: string;
  supervisor?: string;
};

export type RegistryFile = {
  projects: ProjectRecord[];
  supervisors?: SupervisorRecord[];
};

export type TokenUse = {
  step: string;
  input: number;
  output: number;
  thinking: number;
  cacheRead: number;
  total: number;
};

export type LaneFailure = {
  stage: string;
  kind: string;
  excerpt: string;
  head: string | null;
  at: string;
};

export type LocalCheckRecord = {
  command: string;
  exit: number;
  head: string | null;
};

export type RunReceipt = {
  at: string;
  slug: string;
  issue: number | null;
  lane: string;
  stage: string;
  role: string;
  model: string | null;
  status: string;
  durationMs: number;
  tokens: Omit<TokenUse, 'step'> | null;
  headBefore: string | null;
  headAfter: string | null;
  checkExit: number | null;
  excerpt: string;
  signature?: string | null;
};

export type QueueSnapshot = {
  at: string;
  running: number;
  claimable: number;
  depBlocked: number;
  mainRed: boolean;
  quotaWait: boolean;
  frozen: boolean;
};

export type SchedLogEvent =
  | {
      kind: 'start';
      at: string;
      pid: number;
      dry?: boolean;
      once?: boolean;
      by?: 'unit' | 'watchdog' | 'manual';
      reason?: string | null;
      prevExit?: number | string | null;
    }
  | {
      kind: 'stage';
      at: string;
      worker: number;
      rc: number;
      finalState?: string | null;
    }
  | {
      kind: 'gap';
      at: string;
      seconds: number;
    }
  | {
      kind: 'spawn';
      at: string;
      worker: number;
      slot: number;
    };

export type VetoEvent = {
  at: string;
  kind: 'scope-violation' | 'host-leak' | 'secret-leak' | 'dangerous-merge';
  ref: string;
  reason: string;
  id?: string;
};

export type OutcomeEvent = {
  at: string;
  pr: number;
  kind: 'rework' | 'revert';
  issue?: number | null;
  ref?: string | null;
  reason?: string | null;
};

export type DecisionEvent = {
  at: string;
  verdict: 'resolve' | 'ask-owner' | 'stop' | 'invalid';
  id?: string | null;
  ref?: string | null;
  reason?: string | null;
};

export type LaneState = {
  id: string;
  issue: number | null;
  title: string;
  stage: string;
  fixRound: number;
  failedRounds: number;
  profile?: LaneProfile;
  startedAt: string | null;
  lastLog: string;
  alive: boolean;
  pr: number | null;
  head: string | null;
  reviewedHead: string | null;
  writerRunId: string | null;
  reviewRunId: string | null;
  tokens: TokenUse[];
  ciReruns?: number;
  ciRerunHead?: string | null;
  lastFailure?: LaneFailure;
  failureSigs?: string[];
  lastLocalCheck?: LocalCheckRecord;
};

export type DailyBudgetUsage = {
  date: string;
  invocations: number;
  tokens: number;
};

export type ProjectState = {
  lanes: LaneState[];
  pauseUntil: string | null;
  pauseReason: string | null;
  pendingPin: string | null;
  pendingPinIssue: number | null;
  usageCheckedAt: string | null;
  usageCache: UsageProbe | null;
  dailyBudget?: DailyBudgetUsage;
};

export type PendingPin = {
  sha: string;
  slug: string;
  issue: number;
};

export type SupervisorSessionStatus = 'idle' | 'running' | 'stopped' | 'error';

export type SupervisorSession = {
  sessionId: string;
  lastTurnAt: string | null;
  status: SupervisorSessionStatus;
  createdAt: string;
  turnCount: number;
  harness?: string;
  model?: string;
  lastError?: string | null;
  contextTokens?: number;
};

export function dataRoot(home: string, env: NodeJS.ProcessEnv = process.env): string {
  const override = env.SOLOSTEWARD_HOME?.trim() || env.ROUNDTABLE_HOME?.trim();
  if (override) return override;
  const next = join(home, '.solosteward');
  const legacy = join(home, '.roundtable');
  if (!existsSync(next) && existsSync(legacy)) return legacy;
  return next;
}

export function registryPath(home: string): string {
  return join(dataRoot(home), 'registry.json');
}

export function projectDir(home: string, slug: string): string {
  return join(dataRoot(home), 'projects', assertSafeProjectSlug(slug));
}

export function pendingPinPath(home: string): string {
  return join(dataRoot(home), 'pending-pin.json');
}

export function supervisorDir(home: string, supervisor?: string): string {
  const name = resolveSupervisorName(supervisor);
  return name === DEFAULT_SUPERVISOR
    ? dataRoot(home)
    : join(dataRoot(home), 'supervisors', name);
}

export function supervisorSessionDir(home: string, supervisor?: string): string {
  const name = resolveSupervisorName(supervisor);
  return name === DEFAULT_SUPERVISOR
    ? join(dataRoot(home), 'supervisor-session')
    : join(dataRoot(home), 'supervisors', name);
}

export function supervisorConfigPath(home: string, supervisor?: string): string {
  return join(supervisorDir(home, supervisor), 'supervisor.json');
}

export function supervisorSessionPath(home: string, supervisor?: string): string {
  return join(supervisorDir(home, supervisor), 'supervisor-session.json');
}

export function slugFor(owner: string, repo: string): string {
  const clean = (value: string) => value.replace(/[^A-Za-z0-9._-]/g, '_');
  return `${clean(owner)}__${clean(repo)}`;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

/** Parse an origin URL into owner and repo. Filesystem paths are refused. */
export function slugFromRemote(url: string): { owner: string; repo: string } | null {
  if (typeof url !== 'string') return null;
  const trimmed = url.trim().replace(/\/+$/, '').replace(/\.git$/, '');
  if (!trimmed || trimmed.startsWith('/') || trimmed.startsWith('.')) return null;
  if (/^file:/i.test(trimmed) || /^[A-Za-z]:/.test(trimmed)) return null;

  if (/^[A-Za-z][A-Za-z0-9+.-]*:\/\//.test(trimmed)) {
    try {
      const parsed = new URL(trimmed);
      if (!parsed.hostname) return null;
      const segments = parsed.pathname.split('/').filter(Boolean);
      if (segments.length < 2) return null;
      const repo = segments[segments.length - 1];
      const owner = segments[segments.length - 2];
      if (!owner || !repo || owner.includes('@')) return null;
      return { owner, repo };
    } catch {
      return null;
    }
  }

  const scp = trimmed.match(/^([^\s/:\\]+):(.+)$/);
  if (!scp) return null;
  const segments = scp[2].split('/').filter(Boolean);
  if (segments.length < 2) return null;
  const repo = segments[segments.length - 1];
  const owner = segments[segments.length - 2];
  if (!owner || !repo || owner.includes('@')) return null;
  return { owner, repo };
}

export function emptyLane(id: string): LaneState {
  return {
    id,
    issue: null,
    title: '',
    stage: 'idle',
    fixRound: 0,
    failedRounds: 0,
    startedAt: null,
    lastLog: '',
    alive: false,
    pr: null,
    head: null,
    reviewedHead: null,
    writerRunId: null,
    reviewRunId: null,
    tokens: [],
  };
}

function normalizeLaneCount(lanes: number): number {
  return !Number.isFinite(lanes) ? DEFAULT_LANES : Math.max(0, Math.floor(lanes));
}

export function emptyState(lanes = DEFAULT_LANES): ProjectState {
  const count = normalizeLaneCount(lanes);
  return {
    lanes: Array.from({ length: count }, (_, i) => emptyLane(String(i + 1))),
    pauseUntil: null,
    pauseReason: null,
    pendingPin: null,
    pendingPinIssue: null,
    usageCheckedAt: null,
    usageCache: null,
  };
}

export function resizeLanes(state: ProjectState, lanes: number): ProjectState {
  const target = normalizeLaneCount(lanes);
  const next = state.lanes.slice(0, target);
  while (next.length < target) next.push(emptyLane(String(next.length + 1)));
  return { ...state, lanes: next };
}

async function exists(path: string): Promise<boolean> {
  try {
    await access(path, constants.F_OK);
    return true;
  } catch {
    return false;
  }
}

async function writeJsonAtomic(path: string, content: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  const tmp = `${path}.${randomUUID()}.tmp`;
  try {
    await writeFile(tmp, content, 'utf8');
    await rename(tmp, path);
  } catch (err) {
    await rm(tmp, { force: true }).catch(() => undefined);
    throw err;
  }
}

function isValidProjectRecord(value: unknown): value is ProjectRecord {
  if (!isPlainObject(value)) return false;
  if (
    !isNonEmptyString(value.slug) ||
    !isNonEmptyString(value.owner) ||
    !isNonEmptyString(value.repo) ||
    !isNonEmptyString(value.checkout)
  ) {
    return false;
  }
  if (value.supervisor !== undefined && !isSafeSupervisorName(value.supervisor)) {
    return false;
  }
  return true;
}

function isValidSupervisorRecord(value: unknown): value is SupervisorRecord {
  return isPlainObject(value) && isSafeSupervisorName(value.name);
}

export async function loadRegistry(home: string): Promise<RegistryFile> {
  try {
    const parsed: unknown = JSON.parse(await readFile(registryPath(home), 'utf8'));
    if (!isPlainObject(parsed) || !Array.isArray(parsed.projects)) return { projects: [] };
    const projects = parsed.projects.filter(isValidProjectRecord);
    if (Array.isArray(parsed.supervisors)) {
      return {
        projects,
        supervisors: parsed.supervisors.filter(isValidSupervisorRecord),
      };
    }
    return { projects };
  } catch {
    return { projects: [] };
  }
}

export async function saveRegistry(home: string, registry: RegistryFile): Promise<void> {
  await writeJsonAtomic(registryPath(home), `${JSON.stringify(registry, null, 2)}\n`);
}

export async function addProject(home: string, record: Omit<ProjectRecord, 'addedAt'> & { addedAt?: string }): Promise<ProjectRecord> {
  const slug = assertSafeProjectSlug(record.slug);
  const registry = await loadRegistry(home);
  const existing = registry.projects.find((row) => row.slug === slug);
  const supervisor = record.supervisor !== undefined
    ? assertSafeSupervisorName(record.supervisor)
    : existing?.supervisor;
  const saved: ProjectRecord = {
    slug,
    owner: record.owner,
    repo: record.repo,
    checkout: record.checkout,
    addedAt: existing?.addedAt ?? record.addedAt ?? new Date().toISOString(),
    ...(supervisor && supervisor !== DEFAULT_SUPERVISOR ? { supervisor } : {}),
  };
  if (existing) {
    existing.checkout = saved.checkout;
    existing.owner = saved.owner;
    existing.repo = saved.repo;
    if (saved.supervisor) existing.supervisor = saved.supervisor;
    else delete existing.supervisor;
  } else {
    registry.projects.push(saved);
  }
  await saveRegistry(home, registry);
  await mkdir(join(projectDir(home, saved.slug), 'logs'), { recursive: true });
  await mkdir(join(projectDir(home, saved.slug), 'worktrees'), { recursive: true });
  await mkdir(join(projectDir(home, saved.slug), 'lanes'), { recursive: true });
  return saved;
}

export function resolveProjectSupervisor(project?: Pick<ProjectRecord, 'supervisor'> | null): string {
  if (!project?.supervisor) return DEFAULT_SUPERVISOR;
  return assertSafeSupervisorName(project.supervisor);
}

export async function listSupervisors(home: string): Promise<SupervisorRecord[]> {
  const registry = await loadRegistry(home);
  return (registry.supervisors ?? []).map((row) => ({ ...row }));
}

export async function hasSupervisor(home: string, name: string): Promise<boolean> {
  const safe = assertSafeSupervisorName(name);
  if (safe === DEFAULT_SUPERVISOR) return true;
  const registry = await loadRegistry(home);
  return (registry.supervisors ?? []).some((row) => row.name === safe);
}

export async function addSupervisor(
  home: string,
  nameOrRecord: string | (Omit<SupervisorRecord, 'addedAt'> & { addedAt?: string }),
): Promise<SupervisorRecord> {
  const rawName = typeof nameOrRecord === 'string' ? nameOrRecord : nameOrRecord.name;
  const name = assertSafeSupervisorName(rawName);
  const addedAt = typeof nameOrRecord === 'string' ? undefined : nameOrRecord.addedAt;
  const registry = await loadRegistry(home);
  const supervisors = registry.supervisors ?? [];
  const existing = supervisors.find((row) => row.name === name);
  if (existing) return { ...existing };
  const created: SupervisorRecord = {
    name,
    addedAt: addedAt ?? new Date().toISOString(),
  };
  registry.supervisors = [...supervisors, created];
  await saveRegistry(home, registry);
  return { ...created };
}

export async function findProject(home: string, slug: string): Promise<ProjectRecord | undefined> {
  const registry = await loadRegistry(home);
  const hit = registry.projects.find((row) => row.slug === slug);
  return hit ? { ...hit } : undefined;
}

export async function bindProjectSupervisor(home: string, slug: string, supervisor: string): Promise<ProjectRecord> {
  const target = assertSafeSupervisorName(supervisor);
  const registry = await loadRegistry(home);
  const project = registry.projects.find((row) => row.slug === slug);
  if (!project) {
    throw new Error(`unknown project: ${slug}`);
  }
  if (target !== DEFAULT_SUPERVISOR && !(registry.supervisors ?? []).some((row) => row.name === target)) {
    throw new Error(`unknown supervisor: ${target}`);
  }
  const current = resolveProjectSupervisor(project);
  if (current !== DEFAULT_SUPERVISOR && current !== target) {
    throw new Error(`project "${slug}" is already bound to supervisor "${current}"`);
  }
  if (target === DEFAULT_SUPERVISOR) {
    delete project.supervisor;
  } else {
    project.supervisor = target;
  }
  await saveRegistry(home, registry);
  return { ...project };
}

export async function unbindProjectSupervisor(home: string, slug: string): Promise<ProjectRecord> {
  const registry = await loadRegistry(home);
  const project = registry.projects.find((row) => row.slug === slug);
  if (!project) {
    throw new Error(`unknown project: ${slug}`);
  }
  delete project.supervisor;
  await saveRegistry(home, registry);
  return { ...project };
}

export async function projectsForSupervisor(home: string, supervisor?: string): Promise<ProjectRecord[]> {
  const target = resolveSupervisorName(supervisor);
  const registry = await loadRegistry(home);
  return registry.projects
    .filter((project) => resolveProjectSupervisor(project) === target)
    .map((project) => ({ ...project }));
}

export async function groupProjectsBySupervisor(home: string): Promise<Map<string, ProjectRecord[]>> {
  const registry = await loadRegistry(home);
  const grouped = new Map<string, ProjectRecord[]>();
  for (const sup of registry.supervisors ?? []) {
    if (!grouped.has(sup.name)) grouped.set(sup.name, []);
  }
  for (const project of registry.projects) {
    const sup = resolveProjectSupervisor(project);
    const list = grouped.get(sup) ?? [];
    list.push({ ...project });
    grouped.set(sup, list);
  }
  return grouped;
}

export async function resolveSupervisorForSlug(home: string, slug: string): Promise<string> {
  const project = await findProject(home, slug);
  return resolveProjectSupervisor(project);
}

export function resolveSupervisorForSlugSync(home: string, slug: string): string {
  try {
    const parsed = JSON.parse(readFileSync(registryPath(home), 'utf8')) as RegistryFile;
    if (!parsed || !Array.isArray(parsed.projects)) return DEFAULT_SUPERVISOR;
    const hit = parsed.projects.find((row) => row.slug === slug);
    return resolveProjectSupervisor(hit);
  } catch {
    return DEFAULT_SUPERVISOR;
  }
}

export async function loadState(home: string, slug: string, config?: ProjectConfig): Promise<ProjectState> {
  const path = join(projectDir(home, slug), 'state.json');
  const lanes = config?.lanes ?? DEFAULT_LANES;
  if (!(await exists(path))) return emptyState(lanes);
  try {
    const parsed = JSON.parse(await readFile(path, 'utf8')) as ProjectState;
    if (!parsed || !Array.isArray(parsed.lanes)) return emptyState(lanes);
    return resizeLanes({ ...emptyState(lanes), ...parsed, lanes: parsed.lanes }, lanes);
  } catch {
    return emptyState(lanes);
  }
}

export async function saveState(home: string, slug: string, state: ProjectState): Promise<void> {
  await writeJsonAtomic(join(projectDir(home, slug), 'state.json'), `${JSON.stringify(state, null, 2)}\n`);
}

export async function appendProjectLog(home: string, slug: string, line: string): Promise<void> {
  if (typeof line !== 'string') return;
  const dir = join(projectDir(home, slug), 'logs');
  await mkdir(dir, { recursive: true });
  await appendFile(join(dir, 'supervisor.log'), `${line.replace(/[\r\n]+/g, ' ')}\n`);
}

export async function appendRunReceipt(home: string, slug: string, receipt: RunReceipt): Promise<void> {
  try {
    const dir = join(projectDir(home, slug), 'logs');
    await mkdir(dir, { recursive: true });
    await appendFile(join(dir, 'runs.jsonl'), `${JSON.stringify(receipt)}\n`);
  } catch {
    // Never throw if the append fails.
  }
}

export async function appendQueueSnapshot(home: string, slug: string, snapshot: QueueSnapshot): Promise<void> {
  try {
    const dir = join(projectDir(home, slug), 'state');
    await mkdir(dir, { recursive: true });
    await appendFile(join(dir, 'queue-snapshot.jsonl'), `${JSON.stringify(snapshot)}\n`);
  } catch {
    // Never throw if the append fails.
  }
}

export async function appendSchedLogEvent(home: string, slug: string, event: SchedLogEvent): Promise<void> {
  try {
    let line: string;
    switch (event.kind) {
      case 'start':
        line = formatSchedStart(event);
        break;
      case 'stage':
        line = formatSchedStage(event);
        break;
      case 'gap':
        line = formatSchedGap(event);
        break;
      case 'spawn':
        line = formatSchedSpawn(event);
        break;
      default:
        return;
    }
    const dir = join(projectDir(home, slug), 'state');
    await mkdir(dir, { recursive: true });
    await appendFile(join(dir, 'sched.log'), `${line}\n`);
  } catch {
    // Never throw if formatting or append fails.
  }
}

export async function appendVetoEvent(home: string, slug: string, event: VetoEvent): Promise<void> {
  try {
    const line = formatVetoRow(event);
    const dir = join(projectDir(home, slug), 'state');
    await mkdir(dir, { recursive: true });
    await appendFile(join(dir, 'veto.jsonl'), `${line}\n`);
  } catch {
    // Never throw if formatting or append fails.
  }
}

export async function appendOutcomeEvent(home: string, slug: string, event: OutcomeEvent): Promise<void> {
  try {
    const line = formatOutcomeRow(event);
    const dir = join(projectDir(home, slug), 'state');
    await mkdir(dir, { recursive: true });
    await appendFile(join(dir, 'outcomes.jsonl'), `${line}\n`);
  } catch {
    // Never throw if formatting or append fails.
  }
}

export async function appendDecisionEvent(home: string, slug: string, event: DecisionEvent): Promise<void> {
  try {
    const line = formatDecisionRow(event);
    const dir = join(projectDir(home, slug), 'state');
    await mkdir(dir, { recursive: true });
    await appendFile(join(dir, 'decisions.jsonl'), `${line}\n`);
  } catch {
    // Never throw if formatting or append fails.
  }
}

export async function readPendingPin(home: string): Promise<PendingPin | null> {
  try {
    const parsed: unknown = JSON.parse(await readFile(pendingPinPath(home), 'utf8'));
    if (!isPlainObject(parsed)) return null;
    if (!isNonEmptyString(parsed.sha) || !isNonEmptyString(parsed.slug)) return null;
    if (typeof parsed.issue !== 'number' || !Number.isSafeInteger(parsed.issue) || parsed.issue <= 0) {
      return null;
    }
    return { sha: parsed.sha, slug: parsed.slug, issue: parsed.issue };
  } catch {
    return null;
  }
}

export async function writePendingPin(home: string, pending: PendingPin | null): Promise<void> {
  await writeJsonAtomic(pendingPinPath(home), pending ? `${JSON.stringify(pending)}\n` : '{}\n');
}

const VALID_SESSION_STATUSES = new Set<SupervisorSessionStatus>(['idle', 'running', 'stopped', 'error']);

export async function loadSupervisorSession(home: string, supervisor?: string): Promise<SupervisorSession | null> {
  try {
    const parsed = JSON.parse(await readFile(supervisorSessionPath(home, supervisor), 'utf8')) as Partial<SupervisorSession>;
    if (!parsed || !isNonEmptyString(parsed.sessionId)) return null;
    if (typeof parsed.status !== 'string' || !VALID_SESSION_STATUSES.has(parsed.status as SupervisorSessionStatus)) return null;
    return {
      sessionId: parsed.sessionId,
      lastTurnAt: typeof parsed.lastTurnAt === 'string' ? parsed.lastTurnAt : null,
      status: parsed.status as SupervisorSessionStatus,
      createdAt: typeof parsed.createdAt === 'string' ? parsed.createdAt : new Date(0).toISOString(),
      turnCount:
        typeof parsed.turnCount === 'number' && Number.isInteger(parsed.turnCount) && parsed.turnCount >= 0
          ? parsed.turnCount
          : 0,
      ...(typeof parsed.harness === 'string' ? { harness: parsed.harness } : {}),
      ...(typeof parsed.model === 'string' ? { model: parsed.model } : {}),
      ...(parsed.lastError !== undefined ? { lastError: typeof parsed.lastError === 'string' ? parsed.lastError : null } : {}),
      ...(typeof parsed.contextTokens === 'number' && Number.isFinite(parsed.contextTokens) && parsed.contextTokens >= 0
        ? { contextTokens: parsed.contextTokens }
        : {}),
    };
  } catch {
    return null;
  }
}

export async function saveSupervisorSession(home: string, session: SupervisorSession, supervisor?: string): Promise<void> {
  await writeJsonAtomic(supervisorSessionPath(home, supervisor), `${JSON.stringify(session, null, 2)}\n`);
}

export async function clearSupervisorSession(home: string, supervisor?: string): Promise<void> {
  await rm(supervisorSessionPath(home, supervisor), { force: true });
}
