import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { cpSync, chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { classifyProbeResult, collectMacosTccWarnings } from '../scripts/doctor.mjs';
import { HARNESSES } from '../runtime/harness-config.ts';

const root = fileURLToPath(new URL('..', import.meta.url));

const cli = fileURLToPath(new URL('../scripts/doctor.mjs', import.meta.url));
const installer = fileURLToPath(new URL('../scripts/install.mjs', import.meta.url));
const run = (script, args, env) => JSON.parse(execFileSync(process.execPath, [script, ...args, '--json'], { encoding: 'utf8', env }));

test('classifyProbeResult distinguishes host outcomes and preserves successful status with error', () => {
  assert.deepEqual(classifyProbeResult({ status: 0, stdout: 'v1\n' }), { status: 'ok', available: true, reason: null });
  assert.deepEqual(classifyProbeResult({ status: null, error: { code: 'ENOENT' } }), { status: 'not-found', available: false, reason: 'not found on PATH' });
  assert.deepEqual(classifyProbeResult({ status: 3 }), { status: 'failed', available: false, reason: 'exited with code 3' });
  assert.deepEqual(classifyProbeResult({ status: null, error: { code: 'ETIMEDOUT' } }), { status: 'timeout', available: false, reason: 'timed out after 5s' });
  assert.deepEqual(classifyProbeResult({ status: 0, error: { code: 'ETIMEDOUT' } }), { status: 'timeout', available: false, reason: 'timed out after 5s' });
  assert.deepEqual(classifyProbeResult({ status: 0, stdout: 'v1\n', error: { code: 'EPERM' } }), { status: 'ok', available: true, reason: null });
});

test('doctor reports observed executables without asserting runtime capability', () => {
  const result = run(cli, []);
  assert.equal(result.schemaVersion, 2);
  assert.ok(result.hosts.some((host) => host.name === 'node' && host.available));
  assert.ok(result.hosts.some((host) => host.name === 'claude'));
  assert.ok(result.hosts.every((host) => typeof host.available === 'boolean'));
  assert.equal(result.backgroundWakeup, 'unverified');
  assert.equal(result.persistentDelegation, 'unverified');
  assert.equal(result.modelAuthentication, 'not-checked');
  assert.equal(result.installation, undefined);
});

test('doctor --target reports what the installer put in a workspace', (t) => {
  const iso = mkdtempSync(join(tmpdir(), 'rtw-doctor-iso-'));
  t.after(() => rmSync(iso, { recursive: true, force: true }));
  const env = { ...process.env, HOME: join(iso, 'home'), XDG_CONFIG_HOME: join(iso, 'config'), XDG_STATE_HOME: join(iso, 'state'), RTW_CONFIG_DIR: join(iso, 'rtd-config'), RTW_STATE_DIR: join(iso, 'rtd-state') };
  const target = mkdtempSync(join(tmpdir(), 'rtw-doctor-'));
  t.after(() => rmSync(target, { recursive: true, force: true }));
  execFileSync('git', ['init', '-q', target]);
  assert.ok(run(cli, ['--target', target], env).installation.skills.every((s) => !s.installed));
  run(installer, ['--target', target, '--workspace-skill'], env);
  const inst = run(cli, ['--target', target], env).installation;
  assert.ok(inst.skills.every((s) => s.installed && s.current));
  assert.deepEqual(inst.config, { team: false, policy: false });
  assert.equal(inst.installedVersion, inst.sourceVersion);
});

test('doctor host status distinguishes ok / not-found / failed / timeout (fake commands on PATH)', { skip: process.platform === 'win32' }, (t) => {
  const bin = mkdtempSync(join(tmpdir(), 'rtw-fakebin-'));
  t.after(() => rmSync(bin, { recursive: true, force: true }));
  const fake = (name, body) => { const f = join(bin, name); writeFileSync(f, `#!/bin/sh\n${body}\n`); chmodSync(f, 0o755); };
  fake('claude', 'echo "claude fake 1.2.3"');
  fake('codex', 'exit 3');
  const sleepBin = execFileSync('/bin/sh', ['-c', 'command -v sleep'], { encoding: 'utf8' }).trim(); // PATH below hides sleep
  fake('pi', `exec ${sleepBin} 30`);
  // dsh is intentionally absent; PATH contains only the fake dir, so git is absent too.
  const env = { ...process.env, PATH: `${bin}:/nonexistent` };
  const opts = { encoding: 'utf8', env };
  const json = JSON.parse(execFileSync(process.execPath, [cli, '--json'], opts));
  const by = Object.fromEntries(json.hosts.map((h) => [h.name, h]));
  assert.deepEqual(by.claude, { name: 'claude', available: true, version: 'claude fake 1.2.3', status: 'ok' });
  assert.deepEqual(by.codex, { name: 'codex', available: false, version: null, status: 'failed' });
  assert.deepEqual(by.pi, { name: 'pi', available: false, version: null, status: 'timeout' });
  assert.deepEqual(by.dsh, { name: 'dsh', available: false, version: null, status: 'not-found' });
  assert.ok(json.hosts.every((h) => ['ok', 'not-found', 'failed', 'timeout'].includes(h.status)));
  const text = execFileSync(process.execPath, [cli], opts);
  assert.match(text, /codex: failed \(exited with code 3\)/);
  assert.match(text, /pi: timeout \(timed out after 5s\)/);
  assert.match(text, /dsh: not available/);
});

test('doctor adapters mirror HARNESSES, reusing the host probe (fake binaries on PATH)', { skip: process.platform === 'win32' }, (t) => {
  const bin = mkdtempSync(join(tmpdir(), 'rtw-adapters-'));
  t.after(() => rmSync(bin, { recursive: true, force: true }));
  const fake = (name, body) => { const f = join(bin, name); writeFileSync(f, `#!/bin/sh\n${body}\n`); chmodSync(f, 0o755); };
  fake('pi', 'exit 0');
  fake('codex', 'exit 3');
  const opts = { encoding: 'utf8', env: { ...process.env, PATH: `${bin}:/nonexistent` } };
  const json = JSON.parse(execFileSync(process.execPath, [cli, '--json'], opts));
  const by = Object.fromEntries(json.adapters.map((a) => [a.name, a]));
  assert.equal(json.schemaVersion, 2);
  assert.equal(json.adapters.length, Object.keys(HARNESSES).length);
  assert.equal(by.pi.available, true);
  assert.equal(by.codex.available, false);
  assert.equal(by['host-agent'].available, false);
  assert.equal(by['host-agent'].status, 'no-binary');
  for (const name of Object.keys(HARNESSES)) assert.deepEqual(by[name].capabilities, HARNESSES[name].capabilities);
  const text = execFileSync(process.execPath, [cli], opts);
  assert.match(text, /^ {2}adapter pi: available$/m);
  assert.match(text, /^ {2}adapter codex: not available$/m);
  assert.match(text, /^ {2}adapter host-agent: not available/m);
});

test('doctor reports a broken settings table with a specific failure and no paths', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'rtw-doctor-cfg-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const runtimeDir = join(dir, 'runtime');
  for (const file of ['harness.config.json', 'e2e.config.json', 'defaults/autonomy.json']) {
    mkdirSync(join(runtimeDir, file, '..'), { recursive: true });
    cpSync(join(root, 'runtime', file), join(runtimeDir, file));
  }
  const table = JSON.parse(readFileSync(join(runtimeDir, 'harness.config.json'), 'utf8'));
  table.roles.developer = { mode: 'dispatch', harness: 'host-agent', model: 'm' };
  writeFileSync(join(runtimeDir, 'harness.config.json'), JSON.stringify(table));
  const d = spawnSync(process.execPath, [cli, '--json', '--runtime-dir', runtimeDir], { encoding: 'utf8' });
  assert.equal(d.status, 1);
  const bad = JSON.parse(d.stdout).configFiles.find((c) => c.file === 'runtime/harness.config.json');
  assert.equal(bad.ok, false);
  assert.match(bad.message, /host-agent/);
  assert.doesNotMatch(d.stdout, new RegExp(dir.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  const text = spawnSync(process.execPath, [cli, '--runtime-dir', runtimeDir], { encoding: 'utf8' });
  assert.match(text.stdout, /^ {2}config runtime\/harness\.config\.json: INVALID/m);
});

test('collectMacosTccWarnings warns on TCC-protected paths and Cellar plist on darwin', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'rtw-doctor-tcc-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));

  const ssDir = join(home, '.solosteward');
  mkdirSync(ssDir, { recursive: true });
  writeFileSync(
    join(ssDir, 'registry.json'),
    JSON.stringify({
      projects: [
        {
          slug: 'octocat__demo',
          owner: 'octocat',
          repo: 'demo',
          checkout: join(home, 'Downloads', 'demo'),
          addedAt: '2026-01-01T00:00:00Z',
        },
      ],
    }),
  );
  mkdirSync(join(home, 'Library', 'LaunchAgents'), { recursive: true });
  writeFileSync(
    join(home, 'Library', 'LaunchAgents', 'io.solosteward.supervisor.plist'),
    '<?xml version="1.0" encoding="UTF-8"?><plist version="1.0"><dict><key>ProgramArguments</key><array><string>/usr/local/Cellar/node@24/24.20.0/bin/node</string><string>/opt/pins/current/bin/solosteward.ts</string></array></dict></plist>\n',
  );

  const warnings = await collectMacosTccWarnings({
    home,
    platform: 'darwin',
    target: join(home, 'Documents', 'target-repo'),
  });
  assert.equal(warnings.length, 3);
  assert.ok(warnings.some((w) => w.includes('~/Documents')));
  assert.ok(warnings.some((w) => w.includes('~/Downloads')));
  assert.ok(warnings.some((w) => w.includes('Cellar')));
  assert.ok(warnings.every((w) => w.includes("log show --predicate 'subsystem == \"com.apple.TCC\"' --last 10m")));

  const linuxWarnings = await collectMacosTccWarnings({
    home,
    platform: 'linux',
    target: join(home, 'Documents', 'target-repo'),
  });
  assert.deepEqual(linuxWarnings, []);
});

test('doctor reports a broken workspace intake table', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'rtw-doctor-intake-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const runtimeDir = join(dir, 'runtime');
  for (const file of ['harness.config.json', 'e2e.config.json', 'defaults/autonomy.json']) {
    mkdirSync(join(runtimeDir, file, '..'), { recursive: true });
    cpSync(join(root, 'runtime', file), join(runtimeDir, file));
  }
  const workspace = join(dir, 'workspace');
  mkdirSync(join(workspace, 'runtime'), { recursive: true });
  writeFileSync(join(workspace, 'runtime', 'intake-sources.config.json'), JSON.stringify({ sources: [{ name: 'news' }] }));
  const d = spawnSync(process.execPath, [cli, '--json', '--target', workspace, '--runtime-dir', runtimeDir], { encoding: 'utf8' });
  assert.equal(d.status, 1);
  const bad = JSON.parse(d.stdout).configFiles.find((c) => c.file === 'runtime/intake-sources.config.json');
  assert.equal(bad.ok, false);
});
