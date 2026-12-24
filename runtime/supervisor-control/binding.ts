import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

import { createHarness } from '../harness.ts';
import type { LaneForge } from '../lanes.ts';
import {
  applyHarnessPreset,
  loadGlobalConfig,
  loadProjectConfig,
  parseFallbackChain,
  resolveSupervisorRole,
  type FallbackChainEntry,
  type GlobalConfig,
  type ProjectConfig,
  type RoleConfig,
} from '../project-config.ts';
import {
  assertSafeSupervisorName,
  DEFAULT_SUPERVISOR,
  projectDir,
  projectsForSupervisor,
  supervisorConfigPath,
  type ProjectRecord,
} from '../registry.ts';
import type { ProcessSpawn } from '../types.ts';
import type { ControlDeps, SupervisorBinding, SupervisorFallbackCandidate } from './types.ts';

const HOME_ERROR = 'home must be a non-blank string without NUL bytes';

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** Plain data objects, including null-prototype dictionaries. Arrays and class instances are not plain. */
function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (!isRecord(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function readOwn(record: object, key: string): unknown {
  try {
    return (record as Record<string, unknown>)[key];
  } catch {
    return undefined;
  }
}

/** Format untrusted values, including Symbol and null-prototype objects, without throwing. */
function describe(value: unknown): string {
  try {
    if (typeof value === 'string') return value;
    if (typeof value === 'symbol') return Symbol.prototype.toString.call(value);
    if (value === null) return 'null';
    if (value === undefined) return 'undefined';
    if (typeof value === 'number') return Number.isFinite(value) ? String(value) : 'number';
    if (typeof value === 'boolean' || typeof value === 'bigint') return String(value);
    return Object.prototype.toString.call(value);
  } catch {
    return 'unknown';
  }
}

function unsupportedHarness(name: unknown): Error {
  return new Error(`harness "${describe(name)}" does not support resumable sessions`);
}

function assertHome(home: unknown): asserts home is string {
  if (typeof home !== 'string' || home.trim() === '' || home.includes('\0')) {
    throw new Error(HOME_ERROR);
  }
}

function assertNonBlank(value: unknown, label: string, rejectNul: boolean): asserts value is string {
  if (typeof value !== 'string' || value.trim() === '' || (rejectNul && value.includes('\0'))) {
    throw new Error(`${label} must be a non-blank string${rejectNul ? ' without NUL bytes' : ''}`);
  }
}

function controlDeps(deps: unknown): ControlDeps {
  if (deps === undefined) return {};
  if (!isPlainObject(deps)) throw new Error('deps must be a plain object');
  return deps as ControlDeps;
}

function supervisorName(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || value.includes('\0')) {
    throw new Error('supervisor must be a string without NUL bytes');
  }
  return assertSafeSupervisorName(value);
}

function validatedBinding(value: unknown): SupervisorBinding {
  if (!isPlainObject(value)) throw new Error('deps.binding must be a plain object');
  const adapter = readOwn(value, 'adapter');
  if (!isRecord(adapter)) throw new Error('deps.binding.adapter must be an object');
  if (typeof readOwn(adapter, 'runSession') !== 'function') {
    throw unsupportedHarness(readOwn(adapter, 'name'));
  }
  assertNonBlank(readOwn(value, 'model'), 'deps.binding.model', true);
  assertNonBlank(readOwn(value, 'worktree'), 'deps.binding.worktree', true);
  return value as SupervisorBinding;
}

function projectEntries(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function readCheckout(project: unknown): string {
  if (!isRecord(project)) return '';
  const checkout = readOwn(project, 'checkout');
  if (typeof checkout !== 'string') return '';
  if (checkout.includes('\0')) throw new Error('project checkout must not contain NUL bytes');
  return checkout.trim();
}

function assertSelectedWorktree(worktree: string): void {
  if (worktree.includes('\0')) throw new Error('worktree must be a non-blank string without NUL bytes');
}

function rolesConfig(config: unknown): ProjectConfig | undefined {
  if (!isRecord(config) || !isRecord(readOwn(config, 'roles'))) return undefined;
  return config as ProjectConfig;
}

function asRole(role: unknown): RoleConfig | undefined {
  if (!isRecord(role)) return undefined;
  const harness = typeof role.harness === 'string' ? role.harness : '';
  const model = typeof role.model === 'string' ? role.model : '';
  return applyHarnessPreset({ ...(role as RoleConfig), harness, model });
}

async function readSupervisorConfigRow(path: string): Promise<Record<string, unknown> | null> {
  try {
    const parsed = JSON.parse(await readFile(path, 'utf8')) as unknown;
    return isPlainObject(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

export async function loadSupervisorBinding(home: string, deps: ControlDeps = {}): Promise<SupervisorBinding> {
  assertHome(home);
  const resolved = controlDeps(deps);
  const injected = readOwn(resolved, 'binding');
  if (injected) return validatedBinding(injected);
  const supervisor = supervisorName(readOwn(resolved, 'supervisor'));
  const fromFile = await bindingFromFile(home, resolved, supervisor);
  if (fromFile) return fromFile;
  const fromProject = await bindingFromProjects(home, resolved, supervisor);
  if (fromProject) return fromProject;
  throw new Error(
    'supervisor session harness is not configured. Write ~/.solosteward/supervisor.json '
    + '({ "harness", "model", "worktree" }) using agy or command. '
    + 'solosteward supervise will not claim lanes on its own.',
  );
}

async function bindingFromFile(
  home: string,
  deps: ControlDeps,
  supervisor?: string,
): Promise<SupervisorBinding | null> {
  const baseRow = await readSupervisorConfigRow(supervisorConfigPath(home, DEFAULT_SUPERVISOR));
  const isNamed = supervisor !== undefined && supervisor !== DEFAULT_SUPERVISOR;
  const overrideRow = isNamed ? await readSupervisorConfigRow(supervisorConfigPath(home, supervisor)) : null;
  if (!baseRow && !overrideRow) return null;

  const str = (row: Record<string, unknown> | null, key: string) =>
    row && Object.hasOwn(row, key) && typeof row[key] === 'string' ? (row[key] as string).trim() : '';
  const posNum = (row: Record<string, unknown> | null, key: string) => {
    if (!row || !Object.hasOwn(row, key)) return undefined;
    const value = row[key];
    return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : undefined;
  };

  const harness = str(overrideRow, 'harness') || str(baseRow, 'harness');
  const model = str(overrideRow, 'model') || str(baseRow, 'model');
  const owned = projectEntries(await projectsForSupervisor(home, supervisor));
  const ownedWorktree = owned.map(readCheckout).find(Boolean) ?? '';
  const worktree = isNamed
    ? str(overrideRow, 'worktree') || ownedWorktree || str(baseRow, 'worktree')
    : str(baseRow, 'worktree') || ownedWorktree;

  if (!harness || !model || !worktree) {
    throw new Error('supervisor.json requires harness, model, and worktree');
  }
  assertSelectedWorktree(worktree);
  const role: RoleConfig = { harness, model };
  const effort = str(overrideRow, 'effort') || str(baseRow, 'effort');
  if (effort) role.effort = effort;
  const command = str(overrideRow, 'command') || str(baseRow, 'command');
  if (command) role.command = command;
  const jsonSchema = overrideRow && Object.hasOwn(overrideRow, 'jsonSchema') && typeof overrideRow.jsonSchema === 'boolean'
    ? overrideRow.jsonSchema
    : baseRow !== null && Object.hasOwn(baseRow, 'jsonSchema') && baseRow.jsonSchema === true;
  if (jsonSchema) role.jsonSchema = true;

  const timeoutSec = posNum(overrideRow, 'timeoutSec') ?? posNum(baseRow, 'timeoutSec');
  const binding = bindingFromRole(role, worktree, deps, timeoutSec);
  const threshold = posNum(overrideRow, 'contextThresholdTokens') ?? posNum(baseRow, 'contextThresholdTokens');
  if (threshold !== undefined) {
    binding.contextThresholdTokens = threshold;
  }
  const rawChain = overrideRow && Object.hasOwn(overrideRow, 'fallbackChain') && Array.isArray(overrideRow.fallbackChain)
    ? overrideRow.fallbackChain
    : baseRow && Object.hasOwn(baseRow, 'fallbackChain') && Array.isArray(baseRow.fallbackChain)
      ? baseRow.fallbackChain
      : undefined;
  const chainEntries = parseFallbackChain(rawChain);
  if (chainEntries?.length) {
    binding.fallbackChain = buildSupervisorFallbackChain(chainEntries, worktree, deps, timeoutSec, true);
  }
  return binding;
}

async function bindingFromProjects(
  home: string,
  deps: ControlDeps,
  supervisor?: string,
): Promise<SupervisorBinding | null> {
  const projects = projectEntries(await projectsForSupervisor(home, supervisor));
  const loadedGlobal = await loadGlobalConfig(home).catch(() => undefined);
  const globalConfig: GlobalConfig = isRecord(loadedGlobal) ? loadedGlobal as GlobalConfig : {};
  let fallback: { role: RoleConfig; worktree: string } | null = null;
  for (const project of projects) {
    const worktree = readCheckout(project);
    if (!worktree) continue;
    let loaded: unknown;
    try {
      loaded = await loadProjectConfig(worktree);
    } catch {
      loaded = undefined;
    }
    const config = rolesConfig(loaded);
    const resolvedSupervisor = resolveSupervisorRole(config, globalConfig);
    const projectChain = config && Array.isArray(config.fallbackChain) ? config.fallbackChain : undefined;
    const globalChain = Array.isArray(globalConfig.fallbackChain) ? globalConfig.fallbackChain : undefined;
    const chainEntries = projectChain ?? globalChain;
    const supervisorRole = asRole(resolvedSupervisor);
    const supervisorHarness = supervisorRole?.harness.trim() ?? '';
    const supervisorModel = supervisorRole?.model.trim() ?? '';
    if (supervisorRole && supervisorHarness && supervisorModel) {
      try {
        const binding = bindingFromRole(
          { ...supervisorRole, harness: supervisorHarness, model: supervisorModel },
          worktree,
          deps,
        );
        if (chainEntries?.length) {
          const chain = buildSupervisorFallbackChain(chainEntries, worktree, deps, undefined, false);
          if (chain.length) binding.fallbackChain = chain;
        }
        return binding;
      } catch (err) {
        if (err instanceof Error && err.message.includes('does not support resumable sessions')) continue;
        throw err;
      }
    }
    const implRole = asRole(config ? readOwn(config.roles, 'implementer') : undefined);
    const implHarness = implRole?.harness.trim() ?? '';
    const implModel = implRole?.model.trim() ?? '';
    if (!fallback && implRole && implHarness && implModel) {
      fallback = { role: { ...implRole, harness: implHarness, model: implModel }, worktree };
    }
  }
  if (!fallback) return null;
  try {
    return bindingFromRole(fallback.role, fallback.worktree, deps);
  } catch (err) {
    if (err instanceof Error && err.message.includes('does not support resumable sessions')) return null;
    throw err;
  }
}

function buildSupervisorFallbackChain(
  entries: FallbackChainEntry[],
  worktree: string,
  deps: ControlDeps,
  timeoutSec: number | undefined,
  strict: boolean,
): SupervisorFallbackCandidate[] {
  if (!Array.isArray(entries)) return [];
  const chain: SupervisorFallbackCandidate[] = [];
  for (const entry of entries) {
    try {
      const candidate = bindingFromRole(entry, worktree, deps, timeoutSec);
      chain.push({
        adapter: candidate.adapter,
        harness: candidate.adapter.name,
        model: candidate.model,
        effort: candidate.effort,
      });
    } catch (err) {
      if (!strict && err instanceof Error && err.message.includes('does not support resumable sessions')) continue;
      throw err;
    }
  }
  return chain;
}

function bindingFromRole(role: RoleConfig, worktree: string, deps: ControlDeps, timeoutSec?: number): SupervisorBinding {
  const spawn = isRecord(deps) ? readOwn(deps, 'spawn') : undefined;
  if (typeof spawn !== 'function') throw new Error('supervise requires spawn');
  const env = readOwn(deps, 'env');
  if (env !== undefined && !isRecord(env)) throw new Error('deps.env must be a plain object');
  assertNonBlank(worktree, 'worktree', true);
  const resolvedRole = asRole(role);
  if (!resolvedRole) throw new Error('role must be a plain object');
  const adapter = createHarness({
    role: resolvedRole,
    spawn: spawn as ProcessSpawn,
    ...(env === undefined ? {} : { env: env as NodeJS.ProcessEnv }),
  });
  if (!isRecord(adapter) || typeof readOwn(adapter, 'runSession') !== 'function') {
    throw unsupportedHarness(isRecord(adapter) ? readOwn(adapter, 'name') : undefined);
  }
  const normalizedTimeout = typeof timeoutSec === 'number' && Number.isFinite(timeoutSec) && timeoutSec > 0
    ? timeoutSec
    : undefined;
  return {
    adapter,
    model: resolvedRole.model,
    effort: resolvedRole.effort,
    worktree,
    timeoutSec: normalizedTimeout,
  };
}

export async function defaultForge(home: string, project: ProjectRecord, env?: NodeJS.ProcessEnv): Promise<LaneForge> {
  assertHome(home);
  if (!isPlainObject(project)) throw new Error('project must be a plain object');
  assertNonBlank(readOwn(project, 'checkout'), 'project.checkout', true);
  assertNonBlank(readOwn(project, 'slug'), 'project.slug', true);
  if (env !== undefined && !isRecord(env)) throw new Error('env must be a plain object');
  const checkout = readOwn(project, 'checkout') as string;
  const slug = readOwn(project, 'slug') as string;
  const { createLaneServices } = await import('../lane-host.ts');
  const services = await createLaneServices(checkout, join(projectDir(home, slug), 'worktrees'), env);
  if (!isRecord(services) || !isRecord(services.forge)) throw new Error('lane services did not return a forge');
  return services.forge as LaneForge;
}
