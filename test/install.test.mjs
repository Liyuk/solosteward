import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const installer = fileURLToPath(new URL('../scripts/install.mjs', import.meta.url));
const sandbox = mkdtempSync(join(tmpdir(), 'rtw-install-env-'));
after(() => rmSync(sandbox, { recursive: true, force: true }));
// Private HOME, XDG and RTW dirs for every child, so the default install never touches the real home.
const env = {
  ...process.env,
  HOME: join(sandbox, 'home'),
  XDG_CONFIG_HOME: join(sandbox, 'config'),
  XDG_STATE_HOME: join(sandbox, 'state'),
  RTW_CONFIG_DIR: join(sandbox, 'rtw-config'),
  RTW_STATE_DIR: join(sandbox, 'rtw-state'),
};
const install = (...args) => JSON.parse(execFileSync(process.execPath, [installer, ...args, '--json'], { encoding: 'utf8', env }));
// The default install resolves the project from git, so every target is a fixture repo with one commit.
const workspace = (t) => {
  const target = mkdtempSync(join(tmpdir(), 'rtw-install-'));
  t.after(() => rmSync(target, { recursive: true, force: true }));
  execFileSync('git', ['init', '-q'], { cwd: target });
  execFileSync('git', ['-c', 'user.email=t@example.invalid', '-c', 'user.name=t', 'commit', '-q', '--allow-empty', '-m', 'init'], { cwd: target });
  return target;
};

test('dry run plans the install but writes nothing', (t) => {
  const target = workspace(t);
  const result = install('--target', target, '--workspace-skill', '--dry-run');
  assert.equal(result.dryRun, true);
  assert.ok(result.summary.create > 0);
  assert.equal(existsSync(join(target, '.roundtable')), false);
  assert.equal(existsSync(join(target, '.claude')), false);
});

test('--workspace-skill installs a self-contained skill for both harnesses', (t) => {
  const target = workspace(t);
  install('--target', target, '--workspace-skill');
  for (const dir of ['.claude/skills/roundtable-work', '.agents/skills/roundtable-work']) {
    assert.ok(existsSync(join(target, dir, 'SKILL.md')), `${dir}/SKILL.md`);
  }
  for (const path of ['install.json', 'state', 'tickets', 'memory']) assert.equal(existsSync(join(target, '.roundtable', path)), false, path);
});

test('--workspace-skill prints the deprecation line to stdout', (t) => {
  const target = workspace(t);
  const out = execFileSync(process.execPath, [installer, '--target', target, '--workspace-skill'], { encoding: 'utf8', env });
  assert.match(out, /^DEPRECATED: --workspace-skill writes into the repository$/m);
});

test('--harness codex installs only the Agent Skills directory', (t) => {
  const target = workspace(t);
  install('--target', target, '--workspace-skill', '--harness', 'codex');
  assert.ok(existsSync(join(target, '.agents/skills/roundtable-work/SKILL.md')));
  assert.equal(existsSync(join(target, '.claude')), false);
});

test('rerunning is idempotent', (t) => {
  const target = workspace(t);
  install('--target', target, '--workspace-skill');
  const second = install('--target', target, '--workspace-skill', '--update');
  assert.equal(second.summary.create ?? 0, 0);
  assert.equal(second.summary.update ?? 0, 0);
});

test('edited skill files are kept unless --update is given', (t) => {
  const target = workspace(t);
  install('--target', target, '--workspace-skill', '--harness', 'claude');
  const skillFile = join(target, '.claude/skills/roundtable-work/SKILL.md');
  writeFileSync(skillFile, 'local edit\n');
  install('--target', target, '--workspace-skill', '--harness', 'claude');
  assert.equal(readFileSync(skillFile, 'utf8'), 'local edit\n');
  install('--target', target, '--workspace-skill', '--harness', 'claude', '--update');
  assert.notEqual(readFileSync(skillFile, 'utf8'), 'local edit\n');
});

test('rejects missing target and unknown harness', (t) => {
  assert.equal(spawnSync(process.execPath, [installer]).status, 2);
  assert.equal(spawnSync(process.execPath, [installer, '--target', workspace(t), '--harness', 'cursor']).status, 1);
});

test('package, lockfile and skill versions agree', () => {
  const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).version;
  const lock = JSON.parse(readFileSync(join(root, 'package-lock.json'), 'utf8')).version;
  const skill = readFileSync(join(root, '.agents/skills/roundtable-work/SKILL.md'), 'utf8').match(/^metadata:\n\s+version: "([^"]+)"/m)[1];
  const primarySkill = readFileSync(join(root, '.agents/skills/solosteward/SKILL.md'), 'utf8').match(/^metadata:\n\s+version: "([^"]+)"/m)[1];
  assert.deepEqual([pkg, lock, skill, primarySkill], ['0.4.0', '0.4.0', '0.4.0', '0.4.0']);
});
