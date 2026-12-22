import { spawnSync } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { exists, harnessDirs, skillSource, skillVersion } from './install.mjs';
import { isEntry } from './entry.mjs';
import { askConsent, checkSkills, loadManifest, MANIFEST } from './skill-deps.mjs';
import { CANDIDATES_FILE, HARNESS_CONFIG, HARNESSES, loadHarnessConfig, validateCandidates } from '../runtime/harness-config.ts';
import { checkConfigFiles } from '../runtime/init-config.ts';
import { loadRegistry, projectDir, supervisorConfigPath } from '../runtime/registry.ts';
import { loadRouting } from '../runtime/routing.ts';
import { IN_REPO_DIR } from '../runtime/project-paths.ts';
import { checkMacosTccWarnings } from '../runtime/service-units.ts';

export function classifyProbeResult(run, timeoutMs = 5000) {
  // A timed-out probe can still surface status 0 in sandboxes that report
  // an error alongside a successful exit; timeout must win over that artifact.
  if (run.error?.code === 'ETIMEDOUT') return { status: 'timeout', available: false, reason: `timed out after ${timeoutMs / 1000}s` };
  if (run.status === 0) return { status: 'ok', available: true, reason: null };
  if (run.error?.code === 'ENOENT') return { status: 'not-found', available: false, reason: 'not found on PATH' };
  if (run.error) return { status: 'failed', available: false, reason: `could not run: ${run.error.code || run.error.message}` };
  return {
    status: 'failed',
    available: false,
    reason: run.signal ? `killed by ${run.signal}` : `exited with code ${run.status}`,
  };
}

export async function collectMacosTccWarnings({
  home = process.env.HOME || homedir(),
  platform = process.platform,
  target,
  plistPath,
} = {}) {
  if (platform !== 'darwin') return [];
  const paths = [];
  if (target) {
    paths.push({ label: 'target checkout', path: resolve(target) });
  }
  const registry = await loadRegistry(home);
  for (const project of registry.projects) {
    paths.push({ label: `repo checkout (${project.slug})`, path: project.checkout });
    paths.push({ label: `supervisor worktree (${project.slug})`, path: join(projectDir(home, project.slug), 'worktrees') });
  }
  const supervisorNames = [undefined, ...(registry.supervisors ?? []).map((s) => s.name)];
  for (const name of supervisorNames) {
    try {
      const cfg = JSON.parse(await readFile(supervisorConfigPath(home, name), 'utf8'));
      if (typeof cfg?.worktree === 'string' && cfg.worktree.trim()) {
        paths.push({ label: `supervisor worktree (${name ?? 'default'})`, path: cfg.worktree.trim() });
      }
    } catch { /* no supervisor.json or unreadable */ }
  }
  return checkMacosTccWarnings({ home, platform, paths, plistPath });
}

async function runDoctor() {
const { values } = parseArgs({ options: { json: { type: 'boolean', default: false }, target: { type: 'string' }, routing: { type: 'string' }, 'runtime-dir': { type: 'string' }, 'autonomy-host': { type: 'string' } } });

const commands = [
  ['node', process.execPath, ['--version']],
  ['git', 'git', ['--version']],
  ['claude', 'claude', ['--version']],
  ['codex', 'codex', ['--version']],
  ['pi', 'pi', ['--version']],
  ['dsh', 'dsh', ['--version']],
];
const TIMEOUT_MS = 5000;
const reasons = new Map();
function probe(command, args) {
  const run = spawnSync(command, args, { encoding: 'utf8', timeout: TIMEOUT_MS, maxBuffer: 65536, windowsHide: true });
  return { ...classifyProbeResult(run, TIMEOUT_MS), run };
}
const hosts = commands.map(([name, command, args]) => {
  const probeResult = probe(command, args);
  const { status, run, reason } = probeResult;
  reasons.set(name, reason);
  const available = probeResult.available;
  return { name, available, version: available ? (run.stdout || '').trim().split('\n')[0].slice(0, 200) : null, status };
});

// Adapters reuse the host probe of the same-named binary; host-agent runs in-process and has no binary to probe.
const adapters = Object.values(HARNESSES).map(({ name, capabilities }) => {
  const host = hosts.find((h) => h.name === name);
  return host
    ? { name, available: host.available, capabilities }
    : { name, available: false, capabilities, status: 'no-binary', reason: 'runs in-process; no binary to probe' };
});

// Candidates are validated against the routing table and deny list, so an invalid file fails here rather than at wake time.
async function candidatesOf(target, routing) {
  const file = join(target, CANDIDATES_FILE);
  if (!routing || !await exists(file)) return null;
  const config = await loadHarnessConfig(HARNESS_CONFIG);
  const table = validateCandidates(JSON.parse(await readFile(file, 'utf8')), { routing, deny: config.deny });
  return Object.fromEntries(Object.entries(table.roles).map(([role, list]) => [role, list.map((e) => `${e.harness}/${e.model}`)]));
}

async function inspect(target, routing) {
  const sourceVersion = await skillVersion(skillSource);
  const skills = [];
  for (const [harness, dir] of Object.entries(harnessDirs)) {
    const path = join(target, dir);
    const version = await skillVersion(path);
    skills.push({ harness, path: dir, installed: version !== null, version, current: version === sourceVersion });
  }
  const agents = [];
  for (const role of ['developer', 'fixer', 'reviewer', 'researcher']) {
    agents.push({ name: `rt-${role}`, installed: await exists(join(target, '.claude', 'agents', `rt-${role}.md`)) });
  }
  let installRecord = null;
  try { installRecord = JSON.parse(await readFile(join(target, IN_REPO_DIR, 'install.json'), 'utf8')); } catch {}
  return {
    target,
    sourceVersion,
    skills,
    claudeAgents: agents,
    config: {
      team: await exists(join(target, IN_REPO_DIR, 'team.md')),
      policy: await exists(join(target, IN_REPO_DIR, 'policy.md')),
    },
    installedVersion: (await skillVersion(join(target, harnessDirs.claude))) ?? installRecord?.skillVersion ?? null,
    candidates: await candidatesOf(target, routing),
  };
}

const report = {
  schemaVersion: 2,
  hosts,
  adapters,
  backgroundWakeup: 'unverified',
  persistentDelegation: 'unverified',
  modelAuthentication: 'not-checked',
  configFiles: await checkConfigFiles({
    workspace: values.target && resolve(values.target),
    runtimeDir: values['runtime-dir'] && resolve(values['runtime-dir']),
    autonomyHost: values['autonomy-host'] && resolve(values['autonomy-host']),
  }),
  warnings: await collectMacosTccWarnings({ target: values.target }),
};
if (values.target) {
  report.installation = await inspect(resolve(values.target), values.routing ? await loadRouting(resolve(values.routing)) : null);
  report.skillDependencies = await checkSkills({ manifest: await loadManifest(MANIFEST), target: resolve(values.target), consent: askConsent });
}

if (report.configFiles.some((f) => !f.ok)) process.exitCode = 1;
if (values.json) console.log(JSON.stringify(report, null, 2));
else {
  console.log('Roundtable Work — read-only environment check');
  for (const host of hosts) {
    const detail = host.status === 'not-found' ? 'not available' : `${host.status} (${reasons.get(host.name)})`;
    console.log(`  ${host.name}: ${host.available ? host.version || 'available' : detail}`);
  }
  for (const a of adapters) console.log(`  adapter ${a.name}: ${a.available ? 'available' : 'not available'}`);
  const inst = report.installation;
  if (inst) {
    console.log(`Installation in ${inst.target} (source skill ${inst.sourceVersion}):`);
    for (const s of inst.skills) console.log(`  ${s.harness} skill (${s.path}): ${s.installed ? `v${s.version}${s.current ? '' : ' — outdated, rerun install with --update'}` : 'not installed'}`);
    const agents = inst.claudeAgents.filter((a) => a.installed).map((a) => a.name);
    console.log(`  Claude Code subagents: ${agents.length ? agents.join(', ') : 'none'}`);
    console.log(`  ${IN_REPO_DIR}/team.md: ${inst.config.team ? 'present' : 'missing'} · policy.md: ${inst.config.policy ? 'present' : 'missing'}`);
    if (inst.candidates) for (const [role, list] of Object.entries(inst.candidates)) console.log(`  candidates ${role}: ${list.join(' → ')}`);
  }
  const deps = report.skillDependencies;
  if (deps) {
    for (const s of deps.skills) console.log(`  skill ${s.id} (${s.requirement}): ${s.status}${s.reason ? ` — ${s.reason}` : ''}${s.install ? ` · install: ${s.install}` : ''}`);
    console.log(deps.fallbackUsed ? 'Required skills missing or unverified: fallback will be used; the loop keeps running.' : 'Required skills verified at pin.');
  }
  for (const f of report.configFiles) console.log(`  config ${f.file}: ${f.ok ? 'valid' : `INVALID — ${f.message}`}`);
  for (const w of report.warnings) console.log(`  ${w}`);
  console.log('Background wake-up and persistent delegation: not verified.');
  console.log('Model authentication: not checked. This does not install or start a team.');
}
}

if (isEntry(import.meta.url)) await runDoctor();
