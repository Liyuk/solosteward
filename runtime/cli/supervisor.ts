import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';

import { resolveSupervisorFlag, type CliContext } from './args.ts';
import { handleChat, readSupervisorConfigRow } from './chat.ts';

async function resolveProjectSlug(home: string, cwd: string, target: string): Promise<string> {
  const { loadRegistry, slugFor } = await import('../registry.ts');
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

export async function handleSupervise(ctx: CliContext): Promise<number> {
  const { parsed, home, cwd, env, spawnFn, entryPath, deps, stderr } = ctx;
  let releasesRoot: string | undefined;
  if (parsed.values.releases !== undefined) {
    const releasesRaw = parsed.values.releases.trim();
    if (!releasesRaw) {
      stderr.write('solosteward supervise: --releases must not be empty\n');
      return 2;
    }
    releasesRoot = resolve(cwd, releasesRaw);
  }
  const { supervise: runSupervisor } = await import('../supervisor.ts');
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
    releasesRoot,
  });
}

export async function handleSupervisor(ctx: CliContext): Promise<number> {
  const { cmd, parsed, home, cwd, stdout, stderr } = ctx;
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
    const { addSupervisor, assertSafeSupervisorName, supervisorConfigPath } = await import('../registry.ts');
    let safeName: string;
    try {
      safeName = assertSafeSupervisorName(name);
    } catch (err) {
      stderr.write(`solosteward supervisor add: ${err instanceof Error ? err.message : String(err)}\n`);
      return 2;
    }
    const configFlags = [
      ['--harness', parsed.values.harness],
      ['--model', parsed.values.model],
      ['--effort', parsed.values.effort],
      ['--worktree', parsed.values.worktree],
      ['--webhook-url', parsed.values['webhook-url']],
    ] as const;
    for (const [flag, raw] of configFlags) {
      if (raw !== undefined && !raw.trim()) {
        stderr.write(`solosteward supervisor add: ${flag} must not be empty\n`);
        return 2;
      }
    }
    const harness = parsed.values.harness?.trim();
    const model = parsed.values.model?.trim();
    const effort = parsed.values.effort?.trim();
    const worktreeRaw = parsed.values.worktree?.trim();
    const webhookUrl = parsed.values['webhook-url']?.trim();
    const record = await addSupervisor(home, safeName);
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
    const { DEFAULT_SUPERVISOR, groupProjectsBySupervisor, listSupervisors } = await import('../registry.ts');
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
    const supFlag = await resolveSupervisorFlag(parsed.values.supervisor, cmd, stderr);
    if (!supFlag.ok) return supFlag.code;
    const { DEFAULT_SUPERVISOR, assertSafeSupervisorName, bindProjectSupervisor, resolveProjectSupervisor } = await import('../registry.ts');
    let posSupervisor: string | undefined;
    if (parsed.positionals[3] !== undefined) {
      const trimmedPos = parsed.positionals[3].trim();
      if (!trimmedPos) {
        stderr.write('solosteward supervisor bind: supervisor name must not be empty\n');
        return 2;
      }
      try {
        posSupervisor = assertSafeSupervisorName(trimmedPos);
      } catch (err) {
        stderr.write(`solosteward supervisor bind: ${err instanceof Error ? err.message : String(err)}\n`);
        return 2;
      }
      if (supFlag.supervisor !== undefined && supFlag.supervisor !== posSupervisor) {
        stderr.write(
          `solosteward supervisor bind: conflicting supervisor targets "${posSupervisor}" and "${supFlag.supervisor}"\n`,
        );
        return 2;
      }
    }
    const targetSupervisor = posSupervisor ?? supFlag.supervisor ?? DEFAULT_SUPERVISOR;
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
    const { unbindProjectSupervisor } = await import('../registry.ts');
    const slug = await resolveProjectSlug(home, cwd, projectArg);
    const updated = await unbindProjectSupervisor(home, slug);
    if (parsed.values.json) {
      stdout.write(`${JSON.stringify(updated)}\n`);
    } else {
      stdout.write(`unbound ${updated.owner}/${updated.repo}\n`);
    }
    return 0;
  }
  return handleChat(ctx);
}
