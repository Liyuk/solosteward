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
import type { ControlDeps, SupervisorBinding, SupervisorFallbackCandidate } from './types.ts';

async function readSupervisorConfigRow(path: string): Promise<Record<string, unknown> | null> {
  try {
    const parsed = JSON.parse(await readFile(path, 'utf8')) as unknown;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as Record<string, unknown> : null;
  } catch {
    return null;
  }
}

export async function loadSupervisorBinding(home: string, deps: ControlDeps = {}): Promise<SupervisorBinding> {
  if (deps.binding) {
    if (!deps.binding.adapter.runSession) {
      throw new Error(`harness "${deps.binding.adapter.name}" does not support resumable sessions`);
    }
    return deps.binding;
  }
  const supervisor = deps.supervisor === undefined ? undefined : assertSafeSupervisorName(deps.supervisor);
  const fromFile = await bindingFromFile(home, deps, supervisor);
  if (fromFile) return fromFile;
  const fromProject = await bindingFromProjects(home, deps, supervisor);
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
    row && typeof row[key] === 'string' ? (row[key] as string).trim() : '';
  const num = (row: Record<string, unknown> | null, key: string) =>
    row && typeof row[key] === 'number' && Number.isFinite(row[key] as number) ? row[key] as number : undefined;

  const harness = str(overrideRow, 'harness') || str(baseRow, 'harness');
  const model = str(overrideRow, 'model') || str(baseRow, 'model');
  const owned = await projectsForSupervisor(home, supervisor);
  const worktree = isNamed
    ? str(overrideRow, 'worktree') || owned[0]?.checkout || str(baseRow, 'worktree')
    : str(baseRow, 'worktree') || owned[0]?.checkout || '';

  if (!harness || !model || !worktree) {
    throw new Error('supervisor.json requires harness, model, and worktree');
  }
  const role: RoleConfig = { harness, model };
  const effort = str(overrideRow, 'effort') || str(baseRow, 'effort');
  if (effort) role.effort = effort;
  const command = str(overrideRow, 'command') || str(baseRow, 'command');
  if (command) role.command = command;
  const jsonSchema = overrideRow && typeof overrideRow.jsonSchema === 'boolean'
    ? overrideRow.jsonSchema
    : baseRow?.jsonSchema === true;
  if (jsonSchema) role.jsonSchema = true;

  const timeoutSec = num(overrideRow, 'timeoutSec') ?? num(baseRow, 'timeoutSec');
  const binding = bindingFromRole(role, worktree, deps, timeoutSec);
  const threshold = num(overrideRow, 'contextThresholdTokens') ?? num(baseRow, 'contextThresholdTokens');
  if (threshold !== undefined && threshold > 0) {
    binding.contextThresholdTokens = threshold;
  }
  const rawChain = overrideRow && Array.isArray(overrideRow.fallbackChain)
    ? overrideRow.fallbackChain
    : baseRow && Array.isArray(baseRow.fallbackChain)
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
  const projects = await projectsForSupervisor(home, supervisor);
  const globalConfig = await loadGlobalConfig(home).catch((): GlobalConfig => ({}));
  let fallback: { role: RoleConfig; worktree: string } | null = null;
  for (const project of projects) {
    let config;
    try {
      config = await loadProjectConfig(project.checkout);
    } catch {
      config = undefined;
    }
    const supervisor = resolveSupervisorRole(config, globalConfig);
    const chainEntries = config?.fallbackChain ?? globalConfig.fallbackChain;
    if (supervisor?.harness && supervisor.model) {
      try {
        const binding = bindingFromRole(supervisor, project.checkout, deps);
        if (chainEntries?.length) {
          const chain = buildSupervisorFallbackChain(chainEntries, project.checkout, deps, undefined, false);
          if (chain.length) binding.fallbackChain = chain;
        }
        return binding;
      } catch (err) {
        if (err instanceof Error && err.message.includes('does not support resumable sessions')) continue;
        throw err;
      }
    }
    if (!fallback && config?.roles.implementer.harness && config.roles.implementer.model) {
      fallback = { role: config.roles.implementer, worktree: project.checkout };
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
  if (!deps.spawn) throw new Error('supervise requires spawn');
  const resolvedRole = applyHarnessPreset(role);
  const adapter = createHarness({ role: resolvedRole, spawn: deps.spawn, env: deps.env });
  if (!adapter.runSession) {
    throw new Error(`harness "${adapter.name}" does not support resumable sessions`);
  }
  return {
    adapter,
    model: resolvedRole.model,
    effort: resolvedRole.effort,
    worktree,
    timeoutSec,
  };
}

export async function defaultForge(home: string, project: ProjectRecord, env?: NodeJS.ProcessEnv): Promise<LaneForge> {
  const { createLaneServices } = await import('../lane-host.ts');
  const services = await createLaneServices(project.checkout, join(projectDir(home, project.slug), 'worktrees'), env);
  return services.forge;
}
