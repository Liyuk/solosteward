import { copyFile, mkdir, readdir, readFile, realpath, stat, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join, resolve, sep } from 'node:path';
import { parseArgs } from 'node:util';
import { isEntry } from './entry.mjs';
import { ensureProjectRoots, IN_REPO_DIR, resolveProjectPaths } from '../runtime/project-paths.ts';
import { installSkill } from '../runtime/skill-install.ts';

const root = resolve(import.meta.dirname, '..');
export const skillSource = join(root, '.agents', 'skills', 'roundtable-work');
export const harnessDirs = {
  claude: join('.claude', 'skills', 'roundtable-work'),
  codex: join('.agents', 'skills', 'roundtable-work'),
};
const DEPRECATED = 'DEPRECATED: --workspace-skill writes into the repository';
const usage = `Usage: node scripts/install.mjs --target <repo> [--in-repo] [--skill-root <dir>] [--dry-run] [--json]

Installs the Roundtable Work skill into the user skill dirs (default: the home directory) and creates the
external project roots for the repository. Writes nothing into the repository.
  --in-repo          also writes ${IN_REPO_DIR}/project.json (the project id pin)
  --skill-root <dir> install the user skill dirs under <dir> instead of the home directory
  --dry-run          print the plan without writing
  --workspace-skill  deprecated: also copies the skill, rt-*.md and ${IN_REPO_DIR}/{team,policy}.md into the repository
  --harness          with --workspace-skill: claude -> .claude/skills + .claude/agents/rt-*.md; codex -> .agents/skills (default: both)
  --update           with --workspace-skill: refresh skill files and rt-* subagents that differ from this version
  --routing          with --workspace-skill: routing table JSON; writes ${IN_REPO_DIR}/harness-candidates.json
User-owned files in ${IN_REPO_DIR}/ are never overwritten.`;

export async function exists(path) {
  try { await stat(path); return true; } catch { return false; }
}

export async function skillVersion(dir) {
  try {
    const text = await readFile(join(dir, 'SKILL.md'), 'utf8');
    return text.match(/^\s*version:\s*"?([\w.-]+)"?\s*$/m)?.[1] ?? null;
  } catch { return null; }
}

async function listFiles(dir, prefix = '') {
  const files = [];
  for (const entry of await readdir(join(dir, prefix), { withFileTypes: true })) {
    const rel = join(prefix, entry.name);
    if (entry.isDirectory()) files.push(...await listFiles(dir, rel));
    else if (entry.isFile()) files.push(rel);
  }
  return files.sort();
}

async function sameContent(a, b) {
  try { return (await readFile(a)).equals(await readFile(b)); } catch { return false; }
}

async function planFile(from, to, { update, owned }) {
  if (!await exists(to)) return { op: 'create', from, to };
  if (await sameContent(from, to)) return { op: 'unchanged', to };
  if (update && owned) return { op: 'update', from, to };
  return { op: 'skip', to, reason: owned ? 'differs; rerun with --update to refresh' : 'user-owned; not overwritten' };
}

// Deprecated --workspace-skill plan: everything it writes is inside the repository.
export async function plan({ target, harnesses, update, candidates }) {
  const actions = [];
  const version = await skillVersion(skillSource);
  const sourceReal = await realpath(skillSource);
  for (const harness of harnesses) {
    const dest = join(target, harnessDirs[harness]);
    if (await exists(dest) && await realpath(dest) === sourceReal) {
      actions.push({ op: 'skip', to: dest, reason: 'this is the source skill' });
    } else {
      const installed = await skillVersion(dest);
      if (installed && installed !== version && !update) {
        actions.push({ op: 'skip', to: dest, reason: `installed version ${installed}; rerun with --update for ${version}` });
      } else {
        for (const file of await listFiles(skillSource)) {
          actions.push(await planFile(join(skillSource, file), join(dest, file), { update, owned: true }));
        }
      }
    }
    if (harness === 'claude') {
      const agentDir = join(skillSource, 'agents', 'claude');
      if (await exists(agentDir)) {
        for (const file of await listFiles(agentDir)) {
          actions.push(await planFile(join(agentDir, file), join(target, '.claude', 'agents', file), { update, owned: true }));
        }
      }
    }
  }
  const templates = join(skillSource, 'templates');
  if (await exists(templates)) {
    for (const file of ['team.md', 'policy.md']) {
      actions.push(await planFile(join(templates, file), join(target, IN_REPO_DIR, file), { update: false, owned: false }));
    }
  }
  if (candidates) actions.push({ op: 'write', to: candidates.file, content: `${JSON.stringify(candidates.table, null, 2)}\n` });
  return { actions };
}

export async function apply(actions) {
  for (const action of actions) {
    if (action.op === 'create' || action.op === 'update') {
      await mkdir(dirname(action.to), { recursive: true });
      await copyFile(action.from, action.to);
    } else if (action.op === 'write') {
      await mkdir(dirname(action.to), { recursive: true });
      await writeFile(action.to, action.content);
    }
  }
}

async function main() {
  const { values } = parseArgs({
    options: {
      target: { type: 'string' },
      harness: { type: 'string', default: 'claude,codex' },
      'dry-run': { type: 'boolean', default: false },
      update: { type: 'boolean', default: false },
      json: { type: 'boolean', default: false },
      routing: { type: 'string' },
      'in-repo': { type: 'boolean', default: false },
      'workspace-skill': { type: 'boolean', default: false },
      'skill-root': { type: 'string' },
      help: { type: 'boolean', default: false },
    },
  });
  if (values.help || !values.target) {
    console.log(usage);
    if (!values.help) process.exitCode = 2;
    return;
  }
  const target = resolve(values.target);
  if (!await exists(target) || !(await stat(target)).isDirectory()) throw new Error(`target is not a directory: ${target}`);
  const harnesses = [...new Set(values.harness.split(',').map((h) => h.trim()).filter(Boolean))];
  const unknown = harnesses.filter((h) => !harnessDirs[h]);
  if (unknown.length || !harnesses.length) throw new Error(`unknown harness: ${unknown.join(', ') || '(none)'}; use claude and/or codex`);
  if (values.routing && !values['workspace-skill']) throw new Error('--routing needs --workspace-skill');

  const workspace = values['workspace-skill'];
  const dryRun = values['dry-run'];
  const skillRoot = resolve(values['skill-root'] ?? homedir());
  const paths = await resolveProjectPaths({ workspace: target });
  let candidates;
  if (values.routing) {
    // Loaded lazily: the runtime is only needed for candidate generation, and the installer may run without it.
    const { applyDeny, buildCandidates, CANDIDATES_FILE, HARNESS_CONFIG, loadHarnessConfig, validateCandidates } = await import('../runtime/harness-config.ts');
    const { loadRouting } = await import('../runtime/routing.ts');
    const config = await loadHarnessConfig(HARNESS_CONFIG);
    const routing = await loadRouting(resolve(values.routing));
    const table = { version: 1, roles: applyDeny(buildCandidates({ config, routing, now: Date.now() }), config.deny), ...(config.fallbackChain && { fallbackChain: config.fallbackChain }) };
    candidates = { file: join(target, CANDIDATES_FILE), table: validateCandidates(table, { routing, deny: config.deny }) };
  }
  const { actions } = workspace ? await plan({ target, harnesses, update: values.update, candidates }) : { actions: [] };
  let rootFiles = [];
  if (!dryRun) {
    await installSkill({ skillRoot });
    ({ written: rootFiles } = await ensureProjectRoots(paths, { inRepo: values['in-repo'] }));
    await apply(actions);
  }
  const version = await skillVersion(skillSource);
  const summary = actions.reduce((acc, a) => ({ ...acc, [a.op]: (acc[a.op] ?? 0) + 1 }), {});
  if (values.json) {
    console.log(JSON.stringify({ schemaVersion: 1, target, version, harnesses, dryRun, skillRoot, layout: paths.layout, projectRoots: rootFiles, deprecated: workspace ? DEPRECATED : undefined, summary, actions: actions.map(({ content, from, ...a }) => a) }, null, 2));
    return;
  }
  if (workspace) console.log(DEPRECATED);
  console.log(`Roundtable Work ${version} → ${skillRoot} (user skill dirs)${dryRun ? ' (dry run, nothing written)' : ''}`);
  console.log(`  project ${paths.layout} ${paths.stateDir}${values['in-repo'] ? `; pin ${IN_REPO_DIR}/project.json` : ''}`);
  // Collapse per-file skill actions into one line per skill directory and operation.
  const lines = new Map();
  for (const a of actions) {
    if (a.op === 'unchanged') continue;
    let path = a.to.slice(target.length + 1);
    const skillDir = Object.values(harnessDirs).find((dir) => path.startsWith(dir + sep));
    if (skillDir && !a.reason) path = `${skillDir}${sep}`;
    const key = `${a.op} ${path} ${a.reason ?? ''}`;
    const line = lines.get(key) ?? { op: a.op, path, reason: a.reason, count: 0 };
    line.count++;
    lines.set(key, line);
  }
  for (const { op, path, reason, count } of lines.values()) {
    const detail = [count > 1 ? `${count} files` : '', reason ?? ''].filter(Boolean).join('; ');
    console.log(`  ${op.padEnd(9)} ${path}${detail ? `  (${detail})` : ''}`);
  }
  if (workspace) console.log(`Summary: ${Object.entries(summary).map(([k, v]) => `${k} ${v}`).join(', ')}`);
  if (!dryRun) {
    console.log('Next: run `node scripts/doctor.mjs --target <workspace>`.');
    console.log('This installs instructions and config only; it does not start agents or verify background wake-up.');
  }
}

if (isEntry(import.meta.url)) {
  main().catch((error) => { console.error(`install: ${error.message}`); process.exitCode = 1; });
}
