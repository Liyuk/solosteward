import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';

import { resolveSupervisorFlag, type CliContext } from './args.ts';
import { handleChat, readSupervisorConfigRow } from './chat.ts';
import type { SuperviseDeps } from '../supervisor.ts';

type Writer = { write(chunk: string): unknown };

type CommandIo = {
  command: string;
  cmd: string;
  stderr: Writer;
  stdout: Writer | undefined;
  ctx: object;
  deps: object;
  positionals: unknown[];
  values: object;
};

const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

function isTypeError(err: unknown): boolean {
  try {
    return err instanceof TypeError;
  } catch {
    return false;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  try {
    const proto = Object.getPrototypeOf(value);
    return proto === Object.prototype || proto === null;
  } catch {
    return false;
  }
}

/**
 * Node's process.env is a host object whose prototype is neither Object.prototype
 * nor null. Production `main()` passes that object when `deps.env` is unset.
 */
function isEnv(value: unknown): value is object {
  if (isRecord(value)) return true;
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  try {
    return Object.getPrototypeOf(value) === Object.getPrototypeOf(process.env);
  } catch {
    return false;
  }
}

function quote(value: unknown): string {
  try {
    if (typeof value === 'string') return JSON.stringify(value);
    if (typeof value === 'symbol') return Symbol.prototype.toString.call(value);
    if (value === null) return 'null';
    if (value === undefined) return 'undefined';
    if (typeof value === 'number' || typeof value === 'boolean' || typeof value === 'bigint') return String(value);
    return Object.prototype.toString.call(value);
  } catch {
    return 'unknown';
  }
}

function formatThrown(err: unknown): string {
  try {
    if (typeof err === 'string') return err;
    if (typeof err === 'symbol') return Symbol.prototype.toString.call(err);
    if (typeof err === 'number' || typeof err === 'boolean' || typeof err === 'bigint' || typeof err === 'undefined') {
      return String(err);
    }
    if (err === null) return 'null';
    if (err && typeof err === 'object') {
      let message: unknown;
      try {
        message = (err as { message?: unknown }).message;
      } catch {
        message = undefined;
      }
      const errorLike = isTypeError(err) || err instanceof Error || Object.prototype.toString.call(err) === '[object Error]';
      if (errorLike && typeof message === 'string' && message.length > 0) return message;
      return Object.prototype.toString.call(err);
    }
    return 'unknown error';
  } catch {
    return 'unknown error';
  }
}

function fail(stderr: Writer, message: string): number {
  try {
    stderr.write(`${message}\n`);
  } catch {
    // A broken stderr must not become an unhandled TypeError.
  }
  return 2;
}

function writerFrom(value: unknown): Writer | undefined {
  try {
    if (!value || typeof value !== 'object') return undefined;
    if (typeof (value as { write?: unknown }).write !== 'function') return undefined;
    return value as Writer;
  } catch {
    return undefined;
  }
}

function readOwn(record: object, key: string): unknown {
  try {
    if (!Object.hasOwn(record, key)) return undefined;
    return (record as Record<string, unknown>)[key];
  } catch {
    return undefined;
  }
}

function readIndex(list: unknown[], index: number): unknown {
  try {
    return list[index];
  } catch {
    return undefined;
  }
}

function commandLabel(cmd: unknown, fallback: string): string {
  return typeof cmd === 'string' && cmd.trim() !== '' && !cmd.includes('\0') ? cmd.trim() : fallback;
}

function isSafePathString(value: unknown): value is string {
  return typeof value === 'string' && value.trim() !== '' && !value.includes('\0');
}

function jsonEnabled(raw: unknown): boolean {
  if (raw === true) return true;
  if (typeof raw === 'string') return raw.trim() !== '' && !raw.includes('\0');
  if (typeof raw === 'number') return Number.isFinite(raw) && raw !== 0;
  return false;
}

function openCommand(command: string, ctx: unknown, requireStdout: boolean): CommandIo | number {
  let stderr: Writer | undefined;
  try {
    if (ctx && typeof ctx === 'object') stderr = writerFrom((ctx as { stderr?: unknown }).stderr);
  } catch {
    stderr = undefined;
  }
  if (!ctx || typeof ctx !== 'object') {
    return stderr ? fail(stderr, `solosteward ${command}: invalid context`) : 2;
  }
  if (!stderr) return 2;
  try {
    const parsed = (ctx as { parsed?: unknown }).parsed;
    if (!isRecord(parsed) || !Array.isArray(parsed.positionals) || !isRecord(parsed.values)) {
      return fail(stderr, `solosteward ${command}: invalid arguments`);
    }
    const stdout = writerFrom((ctx as { stdout?: unknown }).stdout);
    if (requireStdout && !stdout) return fail(stderr, `solosteward ${command}: stdout must be a writable stream`);
    const deps = (ctx as { deps?: unknown }).deps;
    if (!isRecord(deps)) return fail(stderr, `solosteward ${command}: invalid context`);
    return {
      command,
      cmd: commandLabel((ctx as { cmd?: unknown }).cmd, command),
      stderr,
      stdout,
      ctx,
      deps,
      positionals: parsed.positionals,
      values: parsed.values,
    };
  } catch (err) {
    if (isTypeError(err)) return fail(stderr, `solosteward ${command}: invalid arguments`);
    throw err;
  }
}

function requireHome(stderr: Writer, prefix: string, home: unknown): string | number {
  if (!isSafePathString(home)) {
    return fail(stderr, `${prefix}: home must be a non-empty string without NUL (${quote(home)})`);
  }
  return home;
}

function requireCwd(stderr: Writer, prefix: string, cwd: unknown): string | number {
  if (!isSafePathString(cwd)) {
    return fail(stderr, `${prefix}: cwd must be a non-empty string without NUL (${quote(cwd)})`);
  }
  return cwd;
}

function requireEnv(stderr: Writer, prefix: string, env: unknown): object | number {
  if (!isEnv(env)) return fail(stderr, `${prefix}: invalid context`);
  return env;
}

function rejectUnexpected(stderr: Writer, positionals: unknown[], index: number, prefix: string): number | undefined {
  if (positionals.length <= index) return undefined;
  return fail(stderr, `${prefix}: unexpected positional argument ${quote(readIndex(positionals, index))}`);
}

function requireTextPositional(
  stderr: Writer,
  raw: unknown,
  prefix: string,
  noun: string,
  missingMessage: string,
): { ok: true; value: string } | { ok: false; code: number } {
  if (typeof raw !== 'string') {
    if (raw === undefined) return { ok: false, code: fail(stderr, missingMessage) };
    return { ok: false, code: fail(stderr, `${prefix}: ${noun} must be a string (${quote(raw)})`) };
  }
  if (raw.includes('\0')) return { ok: false, code: fail(stderr, `${prefix}: ${noun} must not contain NUL`) };
  const trimmed = raw.trim();
  if (!trimmed) return { ok: false, code: fail(stderr, missingMessage) };
  return { ok: true, value: trimmed };
}

function optionalTextPositional(
  stderr: Writer,
  raw: unknown,
  prefix: string,
  noun: string,
  emptyMessage: string,
): { ok: true; value: string | undefined } | { ok: false; code: number } {
  if (raw === undefined) return { ok: true, value: undefined };
  if (typeof raw !== 'string') {
    return { ok: false, code: fail(stderr, `${prefix}: ${noun} must be a string (${quote(raw)})`) };
  }
  if (raw.includes('\0')) return { ok: false, code: fail(stderr, `${prefix}: ${noun} must not contain NUL`) };
  const trimmed = raw.trim();
  if (!trimmed) return { ok: false, code: fail(stderr, emptyMessage) };
  return { ok: true, value: trimmed };
}

function optionalFlag(
  stderr: Writer,
  prefix: string,
  flag: string,
  raw: unknown,
): { ok: true; value: string | undefined } | { ok: false; code: number } {
  if (raw === undefined) return { ok: true, value: undefined };
  if (typeof raw !== 'string') {
    return { ok: false, code: fail(stderr, `${prefix}: --${flag} must be a string (${quote(raw)})`) };
  }
  if (raw.includes('\0')) return { ok: false, code: fail(stderr, `${prefix}: --${flag} must not contain NUL`) };
  const trimmed = raw.trim();
  if (!trimmed) return { ok: false, code: fail(stderr, `${prefix}: --${flag} must not be empty`) };
  return { ok: true, value: trimmed };
}

async function checkedSupervisorName(
  deps: object,
  stderr: Writer,
  prefix: string,
  name: string,
): Promise<string | number> {
  try {
    const custom = readOwn(deps, 'assertSafeSupervisorName');
    const assertName = typeof custom === 'function'
      ? custom as (value: string) => string
      : (await import('../registry.ts')).assertSafeSupervisorName;
    const safe = assertName(name);
    if (typeof safe !== 'string' || safe.includes('\0') || safe.trim() === '') {
      return fail(stderr, `${prefix}: invalid supervisor name (${quote(safe)})`);
    }
    return safe;
  } catch (err) {
    return fail(stderr, `${prefix}: ${formatThrown(err)}`);
  }
}

function copyConfig(source: unknown): Record<string, unknown> {
  const out: Record<string, unknown> = Object.create(null);
  if (!isRecord(source)) return out;
  let keys: string[] = [];
  try {
    keys = Object.keys(source);
  } catch {
    return out;
  }
  for (const key of keys) {
    if (FORBIDDEN_KEYS.has(key)) continue;
    try {
      const desc = Object.getOwnPropertyDescriptor(source, key);
      if (!desc || !Object.hasOwn(desc, 'value')) continue;
      out[key] = desc.value;
    } catch {
      // Skip unreadable or accessor fields so a polluted prototype cannot be copied.
    }
  }
  return out;
}

function publicRecord(record: object, config?: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = Object.create(null);
  for (const key of Object.keys(record)) {
    if (FORBIDDEN_KEYS.has(key)) continue;
    try {
      out[key] = (record as Record<string, unknown>)[key];
    } catch {
      // Ignore unreadable record fields.
    }
  }
  if (config) out.config = config;
  return out;
}

function projectLabel(project: object): string {
  const owner = readOwn(project, 'owner');
  const repo = readOwn(project, 'repo');
  return `${typeof owner === 'string' ? owner : ''}/${typeof repo === 'string' ? repo : ''}`;
}

function projectSlugs(projects: unknown): string[] {
  if (!Array.isArray(projects)) return [];
  const slugs: string[] = [];
  for (const project of projects) {
    if (!isRecord(project)) continue;
    const slug = readOwn(project, 'slug');
    if (typeof slug === 'string' && slug.trim() !== '' && !slug.includes('\0')) slugs.push(slug);
  }
  return slugs;
}

function stringField(entry: object, key: string): string | undefined {
  const value = readOwn(entry, key);
  return typeof value === 'string' ? value : undefined;
}

function projectEntries(registry: unknown): object[] {
  if (!isRecord(registry)) return [];
  const projects = readOwn(registry, 'projects');
  if (!Array.isArray(projects)) return [];
  const entries: object[] = [];
  for (const entry of projects) {
    if (isRecord(entry)) entries.push(entry);
  }
  return entries;
}

function entrySlug(entry: object): string | undefined {
  const slug = stringField(entry, 'slug');
  if (!slug || slug.trim() === '' || slug.includes('\0')) return undefined;
  return slug;
}

/**
 * Resolve a project slug from a registry target without throwing TypeError on
 * malformed context, paths, or registry rows. Invalid targets return ''.
 * `registryOverride` is a test seam for rows `loadRegistry` would otherwise drop.
 */
export async function resolveProjectSlug(
  home: string,
  cwd: string,
  target: string,
  registryOverride?: unknown,
): Promise<string> {
  if (typeof target !== 'string' || target.includes('\0') || target.trim() === '') return '';
  const trimmedTarget = target.trim();
  let registry: unknown = registryOverride;
  if (arguments.length < 4) {
    if (!isSafePathString(home)) return trimmedTarget;
    try {
      const { loadRegistry } = await import('../registry.ts');
      registry = await loadRegistry(home);
    } catch (err) {
      if (isTypeError(err)) return trimmedTarget;
      throw err;
    }
  }
  const projects = projectEntries(registry);
  for (const entry of projects) {
    try {
      const slug = entrySlug(entry);
      if (slug && slug === trimmedTarget) return slug;
    } catch (err) {
      if (isTypeError(err)) continue;
      throw err;
    }
  }
  const slashIdx = trimmedTarget.indexOf('/');
  if (slashIdx > 0 && slashIdx < trimmedTarget.length - 1 && !trimmedTarget.includes('\\')) {
    const owner = trimmedTarget.slice(0, slashIdx);
    const repo = trimmedTarget.slice(slashIdx + 1);
    let candidate: string | undefined;
    try {
      const { slugFor } = await import('../registry.ts');
      candidate = slugFor(owner, repo);
    } catch (err) {
      if (!isTypeError(err)) throw err;
    }
    for (const entry of projects) {
      try {
        const slug = entrySlug(entry);
        if (!slug) continue;
        if (candidate && slug === candidate) return slug;
        const rowOwner = stringField(entry, 'owner');
        const rowRepo = stringField(entry, 'repo');
        if (
          rowOwner !== undefined
          && rowRepo !== undefined
          && !rowOwner.includes('\0')
          && !rowRepo.includes('\0')
          && `${rowOwner}/${rowRepo}` === trimmedTarget
        ) {
          return slug;
        }
      } catch (err) {
        if (isTypeError(err)) continue;
        throw err;
      }
    }
  }
  if (isSafePathString(cwd)) {
    let abs: string | undefined;
    try {
      abs = resolve(cwd, trimmedTarget);
    } catch (err) {
      if (!isTypeError(err)) throw err;
    }
    if (abs !== undefined) {
      for (const entry of projects) {
        try {
          const slug = entrySlug(entry);
          const checkout = stringField(entry, 'checkout');
          if (!slug || !checkout || checkout.includes('\0') || checkout.trim() === '') continue;
          if (resolve(checkout) === abs) return slug;
        } catch (err) {
          if (isTypeError(err)) continue;
          throw err;
        }
      }
    }
  }
  return trimmedTarget;
}

async function resolveReleases(
  io: CommandIo,
): Promise<{ ok: true; releasesRoot?: string } | { ok: false; code: number }> {
  const raw = readOwn(io.values, 'releases');
  if (raw === undefined) return { ok: true, releasesRoot: undefined };
  if (typeof raw !== 'string') {
    return { ok: false, code: fail(io.stderr, `solosteward ${io.command}: --releases must be a string (${quote(raw)})`) };
  }
  if (raw.includes('\0')) {
    return { ok: false, code: fail(io.stderr, `solosteward ${io.command}: --releases must not contain NUL`) };
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    return { ok: false, code: fail(io.stderr, `solosteward ${io.command}: --releases must not be empty`) };
  }
  const cwd = requireCwd(io.stderr, `solosteward ${io.command}`, readOwn(io.ctx, 'cwd'));
  if (typeof cwd === 'number') return { ok: false, code: cwd };
  try {
    return { ok: true, releasesRoot: resolve(cwd, trimmed) };
  } catch (err) {
    if (isTypeError(err)) {
      return { ok: false, code: fail(io.stderr, `solosteward ${io.command}: --releases is not a valid path`) };
    }
    throw err;
  }
}

async function runSupervise(io: CommandIo): Promise<number> {
  const releases = await resolveReleases(io);
  if (!releases.ok) return releases.code;
  const prefix = `solosteward ${io.command}`;
  const home = requireHome(io.stderr, prefix, readOwn(io.ctx, 'home'));
  if (typeof home === 'number') return home;
  const env = requireEnv(io.stderr, prefix, readOwn(io.ctx, 'env'));
  if (typeof env === 'number') return env;
  const input: SuperviseDeps = {
    home,
    env: env as NodeJS.ProcessEnv,
  };
  if (releases.releasesRoot) input.releasesRoot = releases.releasesRoot;
  const spawnFn = readOwn(io.ctx, 'spawnFn');
  if (typeof spawnFn === 'function') input.spawn = spawnFn as SuperviseDeps['spawn'];
  const entryPath = readOwn(io.ctx, 'entryPath');
  if (typeof entryPath === 'string' && !entryPath.includes('\0')) input.entryPath = entryPath;
  const once = readOwn(io.deps, 'runOnce');
  if (typeof once === 'boolean') input.once = once;
  const now = readOwn(io.deps, 'now');
  if (typeof now === 'function') input.now = now as () => number;
  const supervisorBinding = readOwn(io.deps, 'supervisorBinding');
  if (isRecord(supervisorBinding)) input.supervisorBinding = supervisorBinding as SuperviseDeps['supervisorBinding'];
  const openForge = readOwn(io.deps, 'openForge');
  if (typeof openForge === 'function') input.openForge = openForge as SuperviseDeps['openForge'];
  const outbox = readOwn(io.deps, 'outbox');
  if (isRecord(outbox)) input.outbox = outbox as unknown as SuperviseDeps['outbox'];
  const fetchImpl = readOwn(io.deps, 'fetch');
  if (typeof fetchImpl === 'function') input.fetch = fetchImpl as SuperviseDeps['fetch'];
  const { supervise: runSupervisor } = await import('../supervisor.ts');
  return runSupervisor(input);
}

async function resolveSupervisor(
  raw: unknown,
  cmd: string,
  stderr: Writer,
): Promise<{ ok: true; supervisor?: string } | { ok: false; code: number }> {
  if (raw !== undefined && typeof raw !== 'string') {
    return { ok: false, code: fail(stderr, `solosteward ${cmd}: --supervisor must be a string (${quote(raw)})`) };
  }
  if (typeof raw === 'string' && raw.includes('\0')) {
    return { ok: false, code: fail(stderr, `solosteward ${cmd}: --supervisor must not contain NUL`) };
  }
  return resolveSupervisorFlag(raw, cmd, stderr as NodeJS.WriteStream);
}

async function runAdd(io: CommandIo): Promise<number> {
  const prefix = 'solosteward supervisor add';
  const name = requireTextPositional(
    io.stderr,
    readIndex(io.positionals, 2),
    prefix,
    'supervisor name',
    `${prefix}: supervisor name is required`,
  );
  if (!name.ok) return name.code;
  const unexpected = rejectUnexpected(io.stderr, io.positionals, 3, prefix);
  if (unexpected !== undefined) return unexpected;
  const safeName = await checkedSupervisorName(io.deps, io.stderr, prefix, name.value);
  if (typeof safeName === 'number') return safeName;
  const flagNames = ['harness', 'model', 'effort', 'worktree', 'webhook-url'] as const;
  const flags: Record<string, string | undefined> = Object.create(null);
  for (const flag of flagNames) {
    const parsed = optionalFlag(io.stderr, prefix, flag, readOwn(io.values, flag));
    if (!parsed.ok) return parsed.code;
    flags[flag] = parsed.value;
  }
  const home = requireHome(io.stderr, prefix, readOwn(io.ctx, 'home'));
  if (typeof home === 'number') return home;
  const worktreeRaw = flags['worktree'];
  let worktree: string | undefined;
  if (worktreeRaw) {
    const cwd = requireCwd(io.stderr, prefix, readOwn(io.ctx, 'cwd'));
    if (typeof cwd === 'number') return cwd;
    worktree = resolve(cwd, worktreeRaw);
  }
  const { addSupervisor, supervisorConfigPath } = await import('../registry.ts');
  const record = await addSupervisor(home, safeName);
  const harness = flags.harness;
  const model = flags.model;
  const effort = flags.effort;
  const webhookUrl = flags['webhook-url'];
  const hasConfigFlags = Boolean(harness || model || effort || worktree || webhookUrl);
  let savedConfig: Record<string, unknown> | undefined;
  if (hasConfigFlags) {
    const cfgPath = supervisorConfigPath(home, safeName);
    const existing = copyConfig(await readSupervisorConfigRow(cfgPath));
    if (harness) existing.harness = harness;
    if (model) existing.model = model;
    if (effort) existing.effort = effort;
    if (worktree) existing.worktree = worktree;
    if (webhookUrl) existing.webhookUrl = webhookUrl;
    await mkdir(dirname(cfgPath), { recursive: true });
    await writeFile(cfgPath, `${JSON.stringify(existing, null, 2)}\n`);
    savedConfig = existing;
  }
  if (!io.stdout) return fail(io.stderr, 'solosteward supervisor: stdout must be a writable stream');
  if (jsonEnabled(readOwn(io.values, 'json'))) {
    io.stdout.write(`${JSON.stringify(publicRecord(record, savedConfig))}\n`);
  } else {
    io.stdout.write(`added supervisor ${typeof record.name === 'string' ? record.name : safeName}\n`);
  }
  return 0;
}

async function runList(io: CommandIo): Promise<number> {
  const prefix = 'solosteward supervisor list';
  const unexpected = rejectUnexpected(io.stderr, io.positionals, 2, prefix);
  if (unexpected !== undefined) return unexpected;
  const home = requireHome(io.stderr, prefix, readOwn(io.ctx, 'home'));
  if (typeof home === 'number') return home;
  const { DEFAULT_SUPERVISOR, groupProjectsBySupervisor, listSupervisors } = await import('../registry.ts');
  const [supervisors, grouped] = await Promise.all([
    listSupervisors(home),
    groupProjectsBySupervisor(home),
  ]);
  const rows = supervisors.map((s) => ({
    name: s.name,
    addedAt: s.addedAt,
    projects: projectSlugs(grouped.get(s.name) ?? []),
  }));
  if (grouped.has(DEFAULT_SUPERVISOR) && !rows.some((r) => r.name === DEFAULT_SUPERVISOR)) {
    rows.unshift({
      name: DEFAULT_SUPERVISOR,
      addedAt: '',
      projects: projectSlugs(grouped.get(DEFAULT_SUPERVISOR)),
    });
  }
  if (!io.stdout) return fail(io.stderr, 'solosteward supervisor: stdout must be a writable stream');
  if (jsonEnabled(readOwn(io.values, 'json'))) {
    io.stdout.write(`${JSON.stringify(rows)}\n`);
    return 0;
  }
  if (!rows.length) {
    io.stdout.write('supervisors: none\n');
    return 0;
  }
  for (const row of rows) {
    const projectsLabel = row.projects.length ? row.projects.join(',') : 'none';
    io.stdout.write(`${row.name}  projects=${projectsLabel}\n`);
  }
  return 0;
}

async function runBind(io: CommandIo): Promise<number> {
  const prefix = 'solosteward supervisor bind';
  const project = requireTextPositional(
    io.stderr,
    readIndex(io.positionals, 2),
    prefix,
    'project',
    `${prefix}: project is required`,
  );
  if (!project.ok) return project.code;
  const unexpected = rejectUnexpected(io.stderr, io.positionals, 4, prefix);
  if (unexpected !== undefined) return unexpected;
  const supFlag = await resolveSupervisor(readOwn(io.values, 'supervisor'), io.cmd, io.stderr);
  if (!supFlag.ok) return supFlag.code;
  const positional = optionalTextPositional(
    io.stderr,
    readIndex(io.positionals, 3),
    prefix,
    'supervisor name',
    `${prefix}: supervisor name must not be empty`,
  );
  if (!positional.ok) return positional.code;
  let posSupervisor: string | undefined;
  if (positional.value !== undefined) {
    const safe = await checkedSupervisorName(io.deps, io.stderr, prefix, positional.value);
    if (typeof safe === 'number') return safe;
    posSupervisor = safe;
    if (supFlag.supervisor !== undefined && supFlag.supervisor !== posSupervisor) {
      return fail(
        io.stderr,
        `${prefix}: conflicting supervisor targets "${posSupervisor}" and "${supFlag.supervisor}"`,
      );
    }
  }
  const home = requireHome(io.stderr, prefix, readOwn(io.ctx, 'home'));
  if (typeof home === 'number') return home;
  const cwd = requireCwd(io.stderr, prefix, readOwn(io.ctx, 'cwd'));
  if (typeof cwd === 'number') return cwd;
  const { DEFAULT_SUPERVISOR, bindProjectSupervisor, resolveProjectSupervisor } = await import('../registry.ts');
  const targetSupervisor = posSupervisor ?? supFlag.supervisor ?? DEFAULT_SUPERVISOR;
  const slug = await resolveProjectSlug(home, cwd, project.value);
  if (!slug) return fail(io.stderr, `${prefix}: project is required`);
  const updated = await bindProjectSupervisor(home, slug, targetSupervisor);
  if (!io.stdout) return fail(io.stderr, 'solosteward supervisor: stdout must be a writable stream');
  if (jsonEnabled(readOwn(io.values, 'json'))) {
    io.stdout.write(`${JSON.stringify(publicRecord(updated))}\n`);
  } else {
    io.stdout.write(`bound ${projectLabel(updated)} to supervisor ${resolveProjectSupervisor(updated)}\n`);
  }
  return 0;
}

async function runUnbind(io: CommandIo): Promise<number> {
  const prefix = 'solosteward supervisor unbind';
  const project = requireTextPositional(
    io.stderr,
    readIndex(io.positionals, 2),
    prefix,
    'project',
    `${prefix}: project is required`,
  );
  if (!project.ok) return project.code;
  const unexpected = rejectUnexpected(io.stderr, io.positionals, 3, prefix);
  if (unexpected !== undefined) return unexpected;
  const home = requireHome(io.stderr, prefix, readOwn(io.ctx, 'home'));
  if (typeof home === 'number') return home;
  const cwd = requireCwd(io.stderr, prefix, readOwn(io.ctx, 'cwd'));
  if (typeof cwd === 'number') return cwd;
  const { unbindProjectSupervisor } = await import('../registry.ts');
  const slug = await resolveProjectSlug(home, cwd, project.value);
  if (!slug) return fail(io.stderr, `${prefix}: project is required`);
  const updated = await unbindProjectSupervisor(home, slug);
  if (!io.stdout) return fail(io.stderr, 'solosteward supervisor: stdout must be a writable stream');
  if (jsonEnabled(readOwn(io.values, 'json'))) {
    io.stdout.write(`${JSON.stringify(publicRecord(updated))}\n`);
  } else {
    io.stdout.write(`unbound ${projectLabel(updated)}\n`);
  }
  return 0;
}

export async function handleSupervise(ctx: CliContext): Promise<number> {
  const opened = openCommand('supervise', ctx, false);
  if (typeof opened === 'number') return opened;
  try {
    return await runSupervise(opened);
  } catch (err) {
    if (!isTypeError(err)) throw err;
    return fail(opened.stderr, `solosteward supervise: ${formatThrown(err)}`);
  }
}

export async function handleSupervisor(ctx: CliContext): Promise<number> {
  const opened = openCommand('supervisor', ctx, true);
  if (typeof opened === 'number') return opened;
  const sub = readIndex(opened.positionals, 1);
  if (sub !== 'add' && sub !== 'list' && sub !== 'bind' && sub !== 'unbind') {
    if (sub !== undefined && typeof sub !== 'string') {
      return fail(opened.stderr, `solosteward supervisor: subcommand must be a string (${quote(sub)})`);
    }
    if (typeof sub === 'string' && sub.includes('\0')) {
      return fail(opened.stderr, 'solosteward supervisor: subcommand must not contain NUL');
    }
    return handleChat(ctx);
  }
  try {
    if (sub === 'add') return await runAdd(opened);
    if (sub === 'list') return await runList(opened);
    if (sub === 'bind') return await runBind(opened);
    return await runUnbind(opened);
  } catch (err) {
    if (!isTypeError(err)) throw err;
    return fail(opened.stderr, `solosteward supervisor: ${formatThrown(err)}`);
  }
}
