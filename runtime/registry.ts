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

/** Prototype must be Object.prototype. Null-prototype objects and arrays are not plain. */
function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  try {
    return Object.getPrototypeOf(value) === Object.prototype;
  } catch {
    return false;
  }
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0 && !value.includes('\0');
}

/** Own-property read. A throwing getter is a missing field, never an unhandled TypeError. */
function readOwn(record: object, key: string): unknown {
  try {
    if (!Object.hasOwn(record, key)) return undefined;
    return (record as Record<string, unknown>)[key];
  } catch {
    return undefined;
  }
}

function assertPlainObject(value: unknown, label: string): Record<string, unknown> {
  if (!isPlainObject(value)) {
    throw new Error(`${label} must be a plain object (${describe(value)})`);
  }
  return value;
}

function assertHome(home: unknown): string {
  if (typeof home !== 'string' || home.trim() === '' || home.includes('\0')) {
    throw new Error(`home must be a non-blank string without NUL (${describe(home)})`);
  }
  return home;
}

function readEnvOverride(env: unknown, key: string): string | undefined {
  if (env === null || typeof env !== 'object') return undefined;
  let value: unknown;
  try {
    value = (env as Record<string, unknown>)[key];
  } catch {
    return undefined;
  }
  if (typeof value !== 'string' || value.includes('\0')) return undefined;
  const trimmed = value.trim();
  return trimmed || undefined;
}

function jsonLine(value: unknown, space?: number): string {
  try {
    const text = space === undefined ? JSON.stringify(value) : JSON.stringify(value, null, space);
    if (typeof text !== 'string') {
      throw new Error(`payload is not JSON-serializable (${describe(value)})`);
    }
    return `${text}\n`;
  } catch (err) {
    if (err instanceof Error && err.message.includes('not JSON-serializable')) throw err;
    throw new Error(`payload is not JSON-serializable (${describe(value)})`);
  }
}

function isSafeSupervisorName(value: unknown): value is string {
  return typeof value === 'string' && !value.includes('\0') && SAFE_SUPERVISOR_RE.test(value) && !value.includes('..');
}

function isSafeProjectSlug(value: unknown): value is string {
  return typeof value === 'string' && SAFE_PROJECT_SLUG_RE.test(value) && !value.includes('..') && !value.includes('\0');
}

function assertSafeProjectSlug(slug: unknown): string {
  if (!isSafeProjectSlug(slug)) {
    throw new Error(`invalid project slug: ${typeof slug === 'string' ? slug.split('\0').join('\\0') : typeof slug}`);
  }
  return slug;
}

export function assertSafeSupervisorName(name: unknown): string {
  if (!isSafeSupervisorName(name)) {
    throw new Error(`invalid supervisor name: ${describe(name)}`);
  }
  return name;
}

function resolveSupervisorName(supervisor?: unknown): string {
  if (supervisor === undefined) return DEFAULT_SUPERVISOR;
  return assertSafeSupervisorName(supervisor);
}

function assertSlugPart(value: unknown, label: string): string {
  if (!isNonEmptyString(value)) {
    throw new Error(`${label} must be a non-blank string without NUL (${describe(value)})`);
  }
  return value;
}

function assertLaneId(id: unknown): string {
  if (!isNonEmptyString(id)) {
    throw new Error(`invalid lane id: ${describe(id)}`);
  }
  return id;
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

/** Reject non-string, blank, or NUL home. Nullish/non-object env is ignored. Blank, non-string, or NUL overrides are ignored. */
export function dataRoot(home: string, env: NodeJS.ProcessEnv = process.env): string {
  const override = readEnvOverride(env, 'SOLOSTEWARD_HOME') || readEnvOverride(env, 'ROUNDTABLE_HOME');
  if (override) return override;
  const rootHome = assertHome(home);
  const next = join(rootHome, '.solosteward');
  const legacy = join(rootHome, '.roundtable');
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
  const safeOwner = assertSlugPart(owner, 'owner');
  const safeRepo = assertSlugPart(repo, 'repo');
  const clean = (value: string) => value.replace(/[^A-Za-z0-9._-]/g, '_');
  return `${clean(safeOwner)}__${clean(safeRepo)}`;
}

/** Parse an origin URL into owner and repo. Filesystem paths are refused. */
export function slugFromRemote(url: string): { owner: string; repo: string } | null {
  if (typeof url !== 'string' || url.includes('\0')) return null;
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
  const safeId = assertLaneId(id);
  return {
    id: safeId,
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

function normalizeLaneCount(lanes: unknown): number {
  if (typeof lanes !== 'number' || !Number.isFinite(lanes)) return DEFAULT_LANES;
  return Math.max(0, Math.floor(lanes));
}

function laneCountFromConfig(config: unknown): number {
  if (config === undefined || config === null || typeof config !== 'object') return DEFAULT_LANES;
  const value = readOwn(config, 'lanes');
  if (value === undefined) return DEFAULT_LANES;
  return normalizeLaneCount(value);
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
  if (!isPlainObject(state)) {
    throw new Error(`state must be a plain object (${describe(state)})`);
  }
  const current = readOwn(state, 'lanes');
  if (!Array.isArray(current)) {
    throw new Error(`state.lanes must be an array (${describe(current)})`);
  }
  const target = normalizeLaneCount(lanes);
  const next = current.slice(0, target);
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
    !isSafeProjectSlug(readOwn(value, 'slug')) ||
    !isNonEmptyString(readOwn(value, 'owner')) ||
    !isNonEmptyString(readOwn(value, 'repo')) ||
    !isNonEmptyString(readOwn(value, 'checkout'))
  ) {
    return false;
  }
  const supervisor = readOwn(value, 'supervisor');
  if (supervisor !== undefined && !isSafeSupervisorName(supervisor)) {
    return false;
  }
  return true;
}

function isValidSupervisorRecord(value: unknown): value is SupervisorRecord {
  return isPlainObject(value) && isSafeSupervisorName(readOwn(value, 'name'));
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
  const record = assertPlainObject(registry, 'registry');
  await writeJsonAtomic(registryPath(home), jsonLine(record, 2));
}

export async function addProject(home: string, record: Omit<ProjectRecord, 'addedAt'> & { addedAt?: string }): Promise<ProjectRecord> {
  const row = assertPlainObject(record, 'project record');
  const slug = assertSafeProjectSlug(readOwn(row, 'slug'));
  const owner = readOwn(row, 'owner');
  const repo = readOwn(row, 'repo');
  const checkout = readOwn(row, 'checkout');
  if (!isNonEmptyString(owner)) {
    throw new Error(`owner must be a non-blank string without NUL (${describe(owner)})`);
  }
  if (!isNonEmptyString(repo)) {
    throw new Error(`repo must be a non-blank string without NUL (${describe(repo)})`);
  }
  if (!isNonEmptyString(checkout)) {
    throw new Error(`checkout must be a non-blank string without NUL (${describe(checkout)})`);
  }
  const addedAtInput = readOwn(row, 'addedAt');
  if (addedAtInput !== undefined && !isNonEmptyString(addedAtInput)) {
    throw new Error(`addedAt must be a non-blank string without NUL (${describe(addedAtInput)})`);
  }
  const supervisorInput = readOwn(row, 'supervisor');
  const registry = await loadRegistry(home);
  const existing = registry.projects.find((item) => item.slug === slug);
  const supervisor = supervisorInput !== undefined
    ? assertSafeSupervisorName(supervisorInput)
    : existing?.supervisor;
  const saved: ProjectRecord = {
    slug,
    owner,
    repo,
    checkout,
    addedAt: existing?.addedAt ?? (typeof addedAtInput === 'string' ? addedAtInput : new Date().toISOString()),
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
  if (project === null || project === undefined || typeof project !== 'object') return DEFAULT_SUPERVISOR;
  const supervisor = readOwn(project, 'supervisor');
  if (typeof supervisor !== 'string' || supervisor.length === 0) return DEFAULT_SUPERVISOR;
  return assertSafeSupervisorName(supervisor);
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
  let name: string;
  let addedAt: string | undefined;
  if (typeof nameOrRecord === 'string') {
    name = assertSafeSupervisorName(nameOrRecord);
  } else if (isPlainObject(nameOrRecord)) {
    name = assertSafeSupervisorName(readOwn(nameOrRecord, 'name'));
    const rawAdded = readOwn(nameOrRecord, 'addedAt');
    if (rawAdded !== undefined && !isNonEmptyString(rawAdded)) {
      throw new Error(`addedAt must be a non-blank string without NUL (${describe(rawAdded)})`);
    }
    addedAt = typeof rawAdded === 'string' ? rawAdded : undefined;
  } else {
    throw new Error(`supervisor must be a string or plain object (${describe(nameOrRecord)})`);
  }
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
  const safeSlug = assertSafeProjectSlug(slug);
  const target = assertSafeSupervisorName(supervisor);
  const registry = await loadRegistry(home);
  const project = registry.projects.find((row) => row.slug === safeSlug);
  if (!project) {
    throw new Error(`unknown project: ${safeSlug}`);
  }
  if (target !== DEFAULT_SUPERVISOR && !(registry.supervisors ?? []).some((row) => row.name === target)) {
    throw new Error(`unknown supervisor: ${target}`);
  }
  const current = resolveProjectSupervisor(project);
  if (current !== DEFAULT_SUPERVISOR && current !== target) {
    throw new Error(`project "${safeSlug}" is already bound to supervisor "${current}"`);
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
  const safeSlug = assertSafeProjectSlug(slug);
  const registry = await loadRegistry(home);
  const project = registry.projects.find((row) => row.slug === safeSlug);
  if (!project) {
    throw new Error(`unknown project: ${safeSlug}`);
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
    const parsed: unknown = JSON.parse(readFileSync(registryPath(home), 'utf8'));
    if (!isPlainObject(parsed)) return DEFAULT_SUPERVISOR;
    const projects = readOwn(parsed, 'projects');
    if (!Array.isArray(projects)) return DEFAULT_SUPERVISOR;
    const hit = projects.find((row) => {
      if (row === null || typeof row !== 'object') return false;
      try {
        return (row as { slug?: unknown }).slug === slug;
      } catch {
        return false;
      }
    });
    return resolveProjectSupervisor(hit as ProjectRecord | undefined);
  } catch {
    return DEFAULT_SUPERVISOR;
  }
}

export async function loadState(home: string, slug: string, config?: ProjectConfig): Promise<ProjectState> {
  const path = join(projectDir(home, slug), 'state.json');
  const lanes = laneCountFromConfig(config);
  if (!(await exists(path))) return emptyState(lanes);
  try {
    const parsed: unknown = JSON.parse(await readFile(path, 'utf8'));
    if (!isPlainObject(parsed)) return emptyState(lanes);
    const parsedLanes = readOwn(parsed, 'lanes');
    if (!Array.isArray(parsedLanes)) return emptyState(lanes);
    return resizeLanes({ ...emptyState(lanes), ...parsed, lanes: parsedLanes as ProjectState['lanes'] }, lanes);
  } catch {
    return emptyState(lanes);
  }
}

export async function saveState(home: string, slug: string, state: ProjectState): Promise<void> {
  const record = assertPlainObject(state, 'state');
  await writeJsonAtomic(join(projectDir(home, slug), 'state.json'), jsonLine(record, 2));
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
    const sha = readOwn(parsed, 'sha');
    const slug = readOwn(parsed, 'slug');
    const issue = readOwn(parsed, 'issue');
    if (!isNonEmptyString(sha) || sha.includes('\0') || sha.trim() === '') return null;
    if (!isSafeProjectSlug(slug)) return null;
    if (typeof issue !== 'number' || !Number.isSafeInteger(issue) || issue <= 0) {
      return null;
    }
    return { sha, slug, issue };
  } catch {
    return null;
  }
}

export async function writePendingPin(home: string, pending: PendingPin | null): Promise<void> {
  if (pending !== null && !isPlainObject(pending)) {
    throw new Error(`pending pin must be a plain object or null (${describe(pending)})`);
  }
  await writeJsonAtomic(pendingPinPath(home), pending === null ? '{}\n' : jsonLine(pending));
}

const VALID_SESSION_STATUSES = new Set<SupervisorSessionStatus>(['idle', 'running', 'stopped', 'error']);

export async function loadSupervisorSession(home: string, supervisor?: string): Promise<SupervisorSession | null> {
  try {
    const parsed: unknown = JSON.parse(await readFile(supervisorSessionPath(home, supervisor), 'utf8'));
    if (!isPlainObject(parsed)) return null;
    const sessionId = readOwn(parsed, 'sessionId');
    const status = readOwn(parsed, 'status');
    if (!isNonEmptyString(sessionId)) return null;
    if (typeof status !== 'string' || !VALID_SESSION_STATUSES.has(status as SupervisorSessionStatus)) return null;
    const lastTurnAt = readOwn(parsed, 'lastTurnAt');
    const createdAt = readOwn(parsed, 'createdAt');
    const turnCount = readOwn(parsed, 'turnCount');
    const harness = readOwn(parsed, 'harness');
    const model = readOwn(parsed, 'model');
    const lastError = readOwn(parsed, 'lastError');
    const contextTokens = readOwn(parsed, 'contextTokens');
    return {
      sessionId,
      lastTurnAt: typeof lastTurnAt === 'string' ? lastTurnAt : null,
      status: status as SupervisorSessionStatus,
      createdAt: typeof createdAt === 'string' ? createdAt : new Date(0).toISOString(),
      turnCount: typeof turnCount === 'number' && Number.isInteger(turnCount) && turnCount >= 0 ? turnCount : 0,
      ...(typeof harness === 'string' ? { harness } : {}),
      ...(typeof model === 'string' ? { model } : {}),
      ...(Object.hasOwn(parsed, 'lastError') ? { lastError: typeof lastError === 'string' ? lastError : null } : {}),
      ...(typeof contextTokens === 'number' && Number.isFinite(contextTokens) && contextTokens >= 0
        ? { contextTokens }
        : {}),
    };
  } catch {
    return null;
  }
}

export async function saveSupervisorSession(home: string, session: SupervisorSession, supervisor?: string): Promise<void> {
  const record = assertPlainObject(session, 'supervisor session');
  await writeJsonAtomic(supervisorSessionPath(home, supervisor), jsonLine(record, 2));
}

export async function clearSupervisorSession(home: string, supervisor?: string): Promise<void> {
  await rm(supervisorSessionPath(home, supervisor), { force: true });
}
