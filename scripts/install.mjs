import { copyFile, mkdir, readdir, readFile, realpath, stat, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join, resolve, sep } from 'node:path';
import { parseArgs } from 'node:util';
import { isEntry } from './entry.mjs';
import { ensureProjectRoots, IN_REPO_DIR, resolveProjectPaths } from '../runtime/project-paths.ts';
import { installSkill } from '../runtime/skill-install.ts';

const root = resolve(import.meta.dirname, '..');
export const skillSource = join(root, '.agents', 'skills', 'roundtable-work');
// Null prototype so inherited keys (`toString`, `constructor`) cannot resolve as harness directories.
export const harnessDirs = Object.freeze(Object.assign(Object.create(null), {
  claude: join('.claude', 'skills', 'roundtable-work'),
  codex: join('.agents', 'skills', 'roundtable-work'),
}));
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

/** Format untrusted values, including Symbol and null-prototype objects, without throwing. */
function describe(value) {
  try {
    if (typeof value === 'string') return JSON.stringify(value);
    if (typeof value === 'symbol') return Symbol.prototype.toString.call(value);
    if (value === null) return 'null';
    if (value === undefined) return 'undefined';
    if (Array.isArray(value)) return 'array';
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

/** Reads `.message` without stringifying Symbol or invoking a throwing getter into an unhandled TypeError. */
function errorMessage(err) {
  try {
    if (typeof err === 'string') return err;
    if (typeof err === 'symbol') return Symbol.prototype.toString.call(err);
    if (err !== null && typeof err === 'object') {
      const message = err.message;
      if (typeof message === 'string') return message;
    }
  } catch {
    return 'unknown error';
  }
  return describe(err);
}

function isBlankOrNul(value) {
  return value.trim().length === 0 || value.includes('\0');
}

/** Plain objects and null-prototype dictionaries. Arrays, Date, Map, and RegExp are not plain. */
function isPlainObject(value) {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  try {
    const proto = Object.getPrototypeOf(value);
    return proto === Object.prototype || proto === null;
  } catch {
    return false;
  }
}

function assertPlainObject(value, label) {
  if (!isPlainObject(value)) throw new TypeError(`${label} must be a plain object, got ${describe(value)}`);
  return value;
}

/** Own-property read. A throwing getter becomes a clear TypeError, never an unhandled throw. */
function readOwn(record, key) {
  try {
    if (!Object.hasOwn(record, key)) return undefined;
    return record[key];
  } catch (err) {
    throw new TypeError(`${key} is malformed (${errorMessage(err)})`);
  }
}

function assertPathString(value, label) {
  if (typeof value !== 'string' || isBlankOrNul(value)) {
    throw new TypeError(`${label} must be a non-empty string without NUL bytes, got ${describe(value)}`);
  }
  return value.trim();
}

function isUsablePath(value) {
  return typeof value === 'string' && !isBlankOrNul(value);
}

function assertCliString(value, flag) {
  if (typeof value !== 'string' || isBlankOrNul(value)) {
    throw new Error(`${flag} must be a non-blank string without NUL bytes`);
  }
  return value.trim();
}

function isKnownHarness(name) {
  return typeof name === 'string' && Object.hasOwn(harnessDirs, name) && typeof harnessDirs[name] === 'string' && !isBlankOrNul(harnessDirs[name]);
}

function knownHarnessDir(name) {
  if (!isKnownHarness(name)) {
    throw new TypeError(`unknown harness: ${typeof name === 'string' ? name : describe(name)}; use claude and/or codex`);
  }
  return harnessDirs[name];
}

function assertDenseList(value, label) {
  if (!Array.isArray(value)) throw new TypeError(`${label} must be an array, got ${describe(value)}`);
  let length;
  try {
    length = value.length;
  } catch (err) {
    throw new TypeError(`${label} is malformed (${errorMessage(err)})`);
  }
  if (!Number.isInteger(length) || length < 0) throw new TypeError(`${label} is malformed (invalid length)`);
  const items = [];
  for (let i = 0; i < length; i++) {
    try {
      if (!Object.hasOwn(value, i)) throw new TypeError(`${label}[${i}] is missing (sparse array)`);
      items.push(value[i]);
    } catch (err) {
      if (err instanceof TypeError && String(err.message).includes('sparse array')) throw err;
      throw new TypeError(`${label}[${i}] is malformed (${errorMessage(err)})`);
    }
  }
  return items;
}

function assertJsonValue(value, label, seen) {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return;
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new TypeError(`${label} is not JSON-serializable (${describe(value)})`);
    return;
  }
  if (typeof value !== 'object') throw new TypeError(`${label} is not JSON-serializable (${describe(value)})`);
  if (seen.has(value)) throw new TypeError(`${label} is not JSON-serializable (circular)`);
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      const items = assertDenseList(value, label);
      items.forEach((item, index) => assertJsonValue(item, `${label}[${index}]`, seen));
      return;
    }
    if (!isPlainObject(value)) throw new TypeError(`${label} is not JSON-serializable (${describe(value)})`);
    let symbols;
    try {
      symbols = Object.getOwnPropertySymbols(value);
    } catch (err) {
      throw new TypeError(`${label} is malformed (${errorMessage(err)})`);
    }
    if (symbols.length) throw new TypeError(`${label} must not contain symbol keys`);
    let keys;
    try {
      keys = Object.keys(value);
    } catch (err) {
      throw new TypeError(`${label} is malformed (${errorMessage(err)})`);
    }
    for (const key of keys) {
      if (key.includes('\0')) throw new TypeError(`${label} keys must not contain NUL bytes`);
      assertJsonValue(readOwn(value, key), `${label}.${key}`, seen);
    }
  } finally {
    seen.delete(value);
  }
}

function serializeTable(table) {
  if (!isPlainObject(table)) throw new TypeError(`candidates.table must be a plain object, got ${describe(table)}`);
  assertJsonValue(table, 'candidates.table', new Set());
  let text;
  try {
    text = JSON.stringify(table, null, 2);
  } catch (err) {
    throw new TypeError(`candidates.table is not JSON-serializable (${errorMessage(err)})`);
  }
  if (typeof text !== 'string') throw new TypeError('candidates.table is not JSON-serializable');
  return `${text}\n`;
}

function normalizeCandidates(candidates) {
  const record = assertPlainObject(candidates, 'candidates');
  if (!Object.hasOwn(record, 'file')) throw new TypeError('candidates.file is required');
  if (!Object.hasOwn(record, 'table')) throw new TypeError('candidates.table is required');
  return {
    op: 'write',
    to: assertPathString(readOwn(record, 'file'), 'candidates.file'),
    content: serializeTable(readOwn(record, 'table')),
  };
}

function normalizeAction(action, index) {
  const record = assertPlainObject(action, `actions[${index}]`);
  const op = readOwn(record, 'op');
  if (typeof op !== 'string' || isBlankOrNul(op)) {
    throw new TypeError(`actions[${index}].op must be a non-blank string without NUL bytes, got ${describe(op)}`);
  }
  if (op !== 'create' && op !== 'update' && op !== 'write') return null;
  if (op === 'write') {
    const content = readOwn(record, 'content');
    if (typeof content !== 'string') {
      throw new TypeError(`actions[${index}].content must be a string, got ${describe(content)}`);
    }
    return { op, to: assertPathString(readOwn(record, 'to'), `actions[${index}].to`), content };
  }
  return {
    op,
    from: assertPathString(readOwn(record, 'from'), `actions[${index}].from`),
    to: assertPathString(readOwn(record, 'to'), `actions[${index}].to`),
  };
}

export async function exists(path) {
  if (!isUsablePath(path)) return false;
  try { await stat(path); return true; } catch { return false; }
}

export async function skillVersion(dir) {
  if (!isUsablePath(dir)) return null;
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
export async function plan(options) {
  const record = assertPlainObject(options, 'plan options');
  const target = assertPathString(readOwn(record, 'target'), 'target');
  const harnesses = assertDenseList(readOwn(record, 'harnesses'), 'harnesses').map((harness, index) => {
    if (typeof harness !== 'string' || isBlankOrNul(harness)) {
      throw new TypeError(`harnesses[${index}] must be a non-empty string without NUL bytes, got ${describe(harness)}`);
    }
    const name = harness.trim();
    if (!isKnownHarness(name)) throw new TypeError(`unknown harness: ${name}; use claude and/or codex`);
    return name;
  });
  const update = Boolean(readOwn(record, 'update'));
  const candidates = readOwn(record, 'candidates');
  const actions = [];
  const version = await skillVersion(skillSource);
  const sourceReal = await realpath(skillSource);
  for (const harness of harnesses) {
    const dest = join(target, knownHarnessDir(harness));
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
  if (candidates !== undefined && candidates !== null) actions.push(normalizeCandidates(candidates));
  return { actions };
}

export async function apply(actions) {
  const planned = assertDenseList(actions, 'actions').map((action, index) => normalizeAction(action, index)).filter(Boolean);
  for (const action of planned) {
    if (action.op === 'create' || action.op === 'update') {
      await mkdir(dirname(action.to), { recursive: true });
      await copyFile(action.from, action.to);
    } else if (action.op === 'write') {
      await mkdir(dirname(action.to), { recursive: true });
      await writeFile(action.to, action.content);
    }
  }
}

export async function runInstall(argv = process.argv.slice(2)) {
  const { values } = parseArgs({
    args: argv,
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
  if (values.help) {
    console.log(usage);
    return;
  }
  if (values.target === undefined) {
    console.log(usage);
    process.exitCode = 2;
    return;
  }
  const targetArg = assertCliString(values.target, '--target');
  const harnessArg = assertCliString(values.harness, '--harness');
  const skillRootArg = values['skill-root'] === undefined ? undefined : assertCliString(values['skill-root'], '--skill-root');
  const routingArg = values.routing === undefined ? undefined : assertCliString(values.routing, '--routing');
  const target = resolve(targetArg);
  if (!await exists(target) || !(await stat(target)).isDirectory()) throw new Error(`target is not a directory: ${target}`);
  const harnesses = [...new Set(harnessArg.split(',').map((h) => h.trim()).filter(Boolean))];
  const unknown = harnesses.filter((h) => !isKnownHarness(h));
  if (unknown.length || !harnesses.length) throw new Error(`unknown harness: ${unknown.join(', ') || '(none)'}; use claude and/or codex`);
  if (routingArg && !values['workspace-skill']) throw new Error('--routing needs --workspace-skill');

  const workspace = values['workspace-skill'];
  const dryRun = values['dry-run'];
  const skillRoot = resolve(skillRootArg ?? homedir());
  const paths = await resolveProjectPaths({ workspace: target });
  let candidates;
  if (routingArg) {
    // Loaded lazily: the runtime is only needed for candidate generation, and the installer may run without it.
    const { applyDeny, buildCandidates, CANDIDATES_FILE, HARNESS_CONFIG, loadHarnessConfig, validateCandidates } = await import('../runtime/harness-config.ts');
    const { loadRouting } = await import('../runtime/routing.ts');
    const config = await loadHarnessConfig(HARNESS_CONFIG);
    const routing = await loadRouting(resolve(routingArg));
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

export function formatInstallError(error) {
  return errorMessage(error);
}

if (isEntry(import.meta.url)) {
  runInstall().catch((error) => { console.error(`install: ${formatInstallError(error)}`); process.exitCode = 1; });
}
