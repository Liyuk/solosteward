import test from 'node:test';
import assert from 'node:assert/strict';
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadHarnessConfig, implementerLaunch, HARNESS_CONFIG } from '../../runtime/harness-config.ts';
import { ROLES } from '../../runtime/routing.ts';

const withDir = (fn) => async () => {
  const dir = await mkdtemp(join(tmpdir(), 'rt303-harness-'));
  try { await fn(dir); } finally { await rm(dir, { recursive: true, force: true }); }
};

// Fake binary that appends its argv to a log file.
async function fakeBinary(dir, name) {
  const log = join(dir, `${name}.log`);
  const bin = join(dir, name);
  await writeFile(bin, `#!/usr/bin/env node
import { appendFileSync } from 'node:fs';
appendFileSync(${JSON.stringify(log)}, JSON.stringify({ argv: process.argv.slice(2) }) + '\\n');
`);
  await chmod(bin, 0o755);
  return { bin, log };
}

// A settings table whose developer is a dispatch row on `harness`; other roles are native (omitted).
const tableWith = (dir, developer, chief) => {
  const file = join(dir, `harness.config.json`);
  const family = (harness, label) => (harness === 'codex' ? {} : { family: label });
  const roles = { developer: { mode: 'dispatch', harness: developer, ...family(developer, 'haiku'), model: 'vendor/developer-model' } };
  if (chief) roles.chief = { mode: 'dispatch', harness: chief, ...family(chief, 'sonnet'), model: 'vendor/chief-model', ...(chief === 'codex' && { familyOverride: 'test fixture: chief on codex for launch-argv check' }) };
  const table = { version: 1, defaultMode: 'native', mainSession: 'host-agent', roles, implementerRole: 'developer', deny: [] };
  return writeFile(file, JSON.stringify(table)).then(() => file);
};

const facts = {
  window: 'w1',
  roles: Object.fromEntries(ROLES.map((role) => [role, { harness: 'pi', model: `vendor/${role}-model`, tier: 'standard' }])),
};

test('the in-repo config is native for every role, with no dispatch rows, and routes the implementer to developer', async () => {
  const config = await loadHarnessConfig(HARNESS_CONFIG);
  assert.equal(config.defaultMode, 'native');
  assert.deepEqual(config.roles, {});
  assert.equal(config.implementerRole, 'developer');
});

test('the config accepts a legacy role key and canonicalizes it to the new name', withDir(async (dir) => {
  const file = join(dir, 'harness.config.json');
  const table = JSON.parse(await readFile(await tableWith(dir, 'pi'), 'utf8'));
  table.roles = { crosscheck: { mode: 'dispatch', harness: 'pi', family: 'haiku', model: 'vendor/reviewer-model' } };
  await writeFile(file, JSON.stringify(table));
  const loaded = await loadHarnessConfig(file);
  assert.equal(loaded.roles.reviewer.harness, 'pi');
  assert.equal(Object.hasOwn(loaded.roles, 'crosscheck'), false);
}));

test('an unknown harness name in the config fails closed, naming the harness', withDir(async (dir) => {
  await assert.rejects(loadHarnessConfig(await tableWith(dir, 'deepseek')), /unknown harness: deepseek/);
}));

test('a dispatch row with a missing harness fails closed instead of defaulting to pi', withDir(async (dir) => {
  const file = join(dir, 'harness.config.json');
  await writeFile(file, JSON.stringify({ version: 1, defaultMode: 'native', mainSession: 'host-agent', roles: { developer: { mode: 'dispatch', model: 'm' } } }));
  await assert.rejects(loadHarnessConfig(file), /role "developer" dispatch requires a non-empty harness/);
}));

test('switching the implementer harness from pi to codex changes the launched args, with no role-code change', withDir(async (dir) => {
  const env = { PATH: process.env.PATH };
  const fakePi = await fakeBinary(dir, 'pi');
  const fakeCodex = await fakeBinary(dir, 'codex');
  const piConfig = await loadHarnessConfig(await tableWith(dir, 'pi'));
  const codexConfig = await loadHarnessConfig(await tableWith(dir, 'codex'));

  const pi = implementerLaunch({ config: piConfig, facts, command: fakePi.bin, spawnFn: spawn, env });
  const codex = implementerLaunch({ config: codexConfig, facts, command: fakeCodex.bin, spawnFn: spawn, env });
  assert.equal(await pi.launch({ workspace: dir, sessionId: 's1', resume: false, prompt: 'P', model: 'vendor/developer-model' }), 0);
  assert.equal(await codex.launch({ workspace: dir, sessionId: 's1', resume: false, prompt: 'P', model: 'vendor/developer-model' }), 0);

  assert.deepEqual(JSON.parse((await readFile(fakePi.log, 'utf8')).trim()).argv, ['--session-id', 's1', '--model', 'vendor/developer-model', '-p', 'P']);
  assert.deepEqual(JSON.parse((await readFile(fakeCodex.log, 'utf8')).trim()).argv, ['exec', '-m', 'vendor/developer-model', '-C', dir, '-s', 'workspace-write', '--', 'P']);
}));

test('the implementer model is the developer dispatch row', withDir(async (dir) => {
  const fake = await fakeBinary(dir, 'codex');
  const config = await loadHarnessConfig(await tableWith(dir, 'codex'));
  const { model } = implementerLaunch({ config, facts: { roles: { developer: { model: 'vendor/developer-model' } } }, command: fake.bin, spawnFn: spawn, env: { PATH: process.env.PATH } });
  assert.equal(model, 'vendor/developer-model');
}));

test('an implementer configured with the in-process host is refused when the table loads', withDir(async (dir) => {
  await assert.rejects(loadHarnessConfig(await tableWith(dir, 'host-agent')), /in-process host-agent; use mode native/);
}));
