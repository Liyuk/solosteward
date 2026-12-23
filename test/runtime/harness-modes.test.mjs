import test from 'node:test';
import assert from 'node:assert/strict';
import { chmod, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { HARNESS_CONFIG, HARNESSES, MODES, buildCandidates, dispatchTarget, implementerLaunch, loadHarnessConfig, nativeTarget, roleMode, selectHarness, validateCandidates, validateModes } from '../../runtime/harness-config.ts';
import { ROLES, validateRouting } from '../../runtime/routing.ts';

const withDir = (fn) => async () => {
  const dir = await mkdtemp(join(tmpdir(), 'rt-modes-'));
  try { await fn(dir); } finally { await rm(dir, { recursive: true, force: true }); }
};

// Fake binary: appends its argv to a log file, so a test can tell whether anything was spawned.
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
const spawned = async (log) => (await readFile(log, 'utf8').catch(() => '')).trim().split('\n').filter(Boolean);

// Writes a settings table into `dir` and returns its path. `table` is used as given.
async function tableFile(dir, table) {
  const file = join(dir, 'harness.config.json');
  await writeFile(file, typeof table === 'string' ? table : JSON.stringify(table));
  return file;
}
const base = (roles = {}) => ({ version: 1, defaultMode: 'native', mainSession: 'host-agent', roles, implementerRole: 'developer', deny: [] });
const dispatch = (harness, model) => ({ mode: 'dispatch', harness, model, family: harness === 'codex' ? 'codex' : 'haiku' });

const ROUTED = (model = 'model-dev') => ({ window: 'w1', roles: Object.fromEntries(ROLES.map((role) => [role, { harness: 'pi', model: role === 'developer' ? model : `vendor/${role}`, tier: 'standard' }])) });

test('modes are native and dispatch only; neither is a harness id', () => {
  assert.deepEqual(MODES, ['native', 'dispatch']);
  assert.equal(Object.hasOwn(HARNESSES, 'native') || Object.hasOwn(HARNESSES, 'dispatch'), false);
});

test('the repo default is native for every role with no dispatch rows', async () => {
  const config = await loadHarnessConfig(HARNESS_CONFIG);
  assert.equal(config.defaultMode, 'native');
  assert.deepEqual(Object.values(config.roles), []);
  for (const role of ROLES) assert.deepEqual(roleMode(config, role), { mode: 'native' });
});

test('a native role is refused as a process launch and spawns nothing', withDir(async (dir) => {
  const fake = await fakeBinary(dir, 'pi');
  const config = await loadHarnessConfig(await tableFile(dir, base()));
  assert.throws(() => implementerLaunch({ config, facts: ROUTED(), command: fake.bin, spawnFn: spawn, env: { PATH: process.env.PATH } }), /role "developer" is native/);
  assert.deepEqual(await spawned(fake.log), []);
}));

test('a declared dispatch row launches that role on the named installed harness and model', withDir(async (dir) => {
  const fake = await fakeBinary(dir, 'pi');
  const config = await loadHarnessConfig(await tableFile(dir, base({ developer: dispatch('pi', 'model-dev') })));
  const { launch, model } = implementerLaunch({ config, facts: ROUTED('model-dev'), command: fake.bin, spawnFn: spawn, env: { PATH: process.env.PATH } });
  assert.equal(model, 'model-dev');
  assert.equal(await launch({ workspace: dir, sessionId: 's1', resume: false, prompt: 'P', model: 'model-dev' }), 0);
  assert.deepEqual(await spawned(fake.log), [JSON.stringify({ argv: ['--session-id', 's1', '--model', 'model-dev', '-p', 'P'] })]);
}));

test('undeclared dispatch is rejected: a launch naming another harness or model, or a native role, starts nothing', withDir(async (dir) => {
  const fake = await fakeBinary(dir, 'codex');
  const config = await loadHarnessConfig(await tableFile(dir, base({ developer: dispatch('pi', 'model-dev') })));
  assert.throws(() => dispatchTarget(config, 'developer', { harness: 'codex' }, { env: { PATH: process.env.PATH } }), /dispatched to harness "pi"; refusing a launch on "codex"/);
  assert.throws(() => dispatchTarget(config, 'developer', { model: 'model-other' }, { env: { PATH: process.env.PATH } }), /dispatched to model "model-dev"; refusing a launch on "model-other"/);
  assert.throws(() => dispatchTarget(config, 'chief', {}, { env: { PATH: process.env.PATH } }), /role "chief" is native/);
  assert.deepEqual(await spawned(fake.log), []);
}));

test('no implicit fallback: a dispatch row without a harness or model is invalid', withDir(async (dir) => {
  await assert.rejects(loadHarnessConfig(await tableFile(dir, base({ developer: { mode: 'dispatch', model: 'model-dev' } }))), /role "developer" dispatch requires a non-empty harness/);
  await assert.rejects(loadHarnessConfig(await tableFile(dir, base({ developer: { mode: 'dispatch', harness: 'pi' } }))), /role "developer" dispatch requires a non-empty model/);
}));

test('a dispatch row cannot name an unknown harness, the in-process host, or a mode as a harness', withDir(async (dir) => {
  await assert.rejects(loadHarnessConfig(await tableFile(dir, base({ developer: dispatch('deepseek', 'm') }))), /unknown harness: deepseek/);
  await assert.rejects(loadHarnessConfig(await tableFile(dir, base({ developer: dispatch('host-agent', 'm') }))), /in-process host-agent; use mode native/);
  await assert.rejects(loadHarnessConfig(await tableFile(dir, base({ developer: dispatch('native', 'm') }))), /unknown harness: native/);
}));

test('a native row must not name a harness or model', withDir(async (dir) => {
  await assert.rejects(loadHarnessConfig(await tableFile(dir, base({ chief: { mode: 'native', harness: 'pi' } }))), /role "chief" is native and must not name a harness or model/);
  await assert.rejects(loadHarnessConfig(await tableFile(dir, base({ chief: { mode: 'native', model: 'm' } }))), /must not name a harness or model/);
}));

test('malformed settings fail closed with a clear error', withDir(async (dir) => {
  await assert.rejects(loadHarnessConfig(join(dir, 'missing.json')), /harness config .*cannot be loaded/);
  await assert.rejects(loadHarnessConfig(await tableFile(dir, '{ not json')), /harness config .*cannot be loaded/);
  await assert.rejects(loadHarnessConfig(await tableFile(dir, { ...base(), version: 2 })), /version must be 1/);
  await assert.rejects(loadHarnessConfig(await tableFile(dir, { ...base(), defaultMode: 'dispatch' })), /defaultMode must be "native"/);
  await assert.rejects(loadHarnessConfig(await tableFile(dir, { ...base(), defaultMode: 'pi' })), /defaultMode must be "native"/);
  await assert.rejects(loadHarnessConfig(await tableFile(dir, base({ owner: { mode: 'native' } }))), /unknown role "owner"/);
  await assert.rejects(loadHarnessConfig(await tableFile(dir, base({ developer: { mode: 'host-agent' } }))), /role "developer" has unknown mode "host-agent"/);
  await assert.rejects(loadHarnessConfig(await tableFile(dir, base({ crosscheck: { mode: 'native' }, reviewer: { mode: 'native' } }))), /more than one key for role "reviewer"/);
}));

test('omitted roles inherit defaultMode; a legacy role key is canonicalized', withDir(async (dir) => {
  const config = await loadHarnessConfig(await tableFile(dir, base({ crosscheck: dispatch('pi', 'model-review') })));
  assert.deepEqual(roleMode(config, 'reviewer'), dispatch('pi', 'model-review'));
  assert.deepEqual(roleMode(config, 'chief'), { mode: 'native' });
  assert.equal(Object.hasOwn(config.roles, 'crosscheck'), false);
}));

test('a declared dispatch harness that is not installed fails closed with a clear error', withDir(async (dir) => {
  const config = await loadHarnessConfig(await tableFile(dir, base({ developer: dispatch('codex', 'model-dev') })));
  assert.throws(() => dispatchTarget(config, 'developer', {}, { env: { PATH: dir } }), /dispatch harness "codex" for role "developer" is not installed/);
  await fakeBinary(dir, 'codex');
  assert.equal(dispatchTarget(config, 'developer', {}, { env: { PATH: dir } }).model, 'model-dev');
}));

test('a configured executable path counts as the installed binary, and a missing path fails closed', withDir(async (dir) => {
  const config = await loadHarnessConfig(await tableFile(dir, base({ developer: dispatch('pi', 'model-dev') })));
  const fake = await fakeBinary(dir, 'custom');
  assert.equal(dispatchTarget(config, 'developer', {}, { env: { PATH: '' }, command: fake.bin }).command, fake.bin);
  assert.throws(() => dispatchTarget(config, 'developer', {}, { env: { PATH: '' }, command: join(dir, 'nope') }), /is not installed/);
}));

test('native needs a main-session harness with native subagent capability', withDir(async (dir) => {
  await assert.rejects(loadHarnessConfig(await tableFile(dir, { ...base(), mainSession: 'pi' })), /mainSession "pi" has no native subagent capability \(subSession: true\)/);
  await assert.rejects(loadHarnessConfig(await tableFile(dir, { ...base(), mainSession: undefined })), /mainSession must name a known harness/);
  await assert.rejects(loadHarnessConfig(await tableFile(dir, { ...base(), mainSession: 'toString' })), /mainSession must name a known harness/);
}));

test('a native role resolves to the main session; a dispatch role never takes the native path', withDir(async (dir) => {
  const config = await loadHarnessConfig(await tableFile(dir, base({ developer: dispatch('pi', 'model-dev') })));
  assert.deepEqual(nativeTarget(config, 'chief', 'model-chief'), { harness: 'host-agent', model: 'model-chief' });
  assert.throws(() => nativeTarget(config, 'developer', 'model-dev'), /role "developer" is dispatch/);
}));

test('candidates: a native role lists the main session, a dispatch role its declared harness and model, then the host model', withDir(async (dir) => {
  const config = await loadHarnessConfig(await tableFile(dir, base({ developer: dispatch('pi', 'model-dev') })));
  const routing = validateRouting({ version: 1, windows: [{ id: 'w', from: '2020-01-01T00:00:00Z', to: '2100-01-01T00:00:00Z', roles: Object.fromEntries(ROLES.map((role) => [role, { harness: 'host-agent', model: role === 'developer' ? 'model-dev' : 'model-host', tier: 'strong' }])) }] });
  const candidates = buildCandidates({ config, routing, now: Date.parse('2026-06-01T00:00:00Z') });
  assert.deepEqual(candidates.developer, [{ harness: 'pi', model: 'model-dev' }, { harness: 'host-agent', model: 'model-host' }]);
  assert.deepEqual(candidates.chief, [{ harness: 'host-agent', model: 'model-host' }]);
}));

test('strict string harness checks reject non-string values in validateModes and selectHarness', () => {
  assert.throws(() => validateModes({ ...base(), mainSession: ['host-agent'] }), /mainSession must name a known harness/);
  assert.throws(() => validateModes({ ...base(), mainSession: 123 }), /mainSession must name a known harness/);
  assert.throws(() => selectHarness(['pi']), /unknown harness/);
  assert.throws(() => selectHarness({ toString: () => 'pi' }), /unknown harness/);
});

test('validateModes rejects explicit roles: null, arrays, and non-objects', () => {
  assert.throws(() => validateModes({ ...base(), roles: null }), /roles must be an object/);
  assert.throws(() => validateModes({ ...base(), roles: [] }), /roles must be an object/);
  assert.throws(() => validateModes({ ...base(), roles: 'invalid' }), /roles must be an object/);
});

test('roleMode falls back to defaultMode for inherited property names', async () => {
  const config = await loadHarnessConfig(HARNESS_CONFIG);
  assert.deepEqual(roleMode(config, 'toString'), { mode: config.defaultMode });
  assert.deepEqual(roleMode(config, 'constructor'), { mode: config.defaultMode });
  assert.deepEqual(roleMode(config, '__proto__'), { mode: config.defaultMode });
});

test('dispatchTarget rejects empty/whitespace command, directories, and non-executable files; accepts executable files and symlinks', withDir(async (dir) => {
  const config = await loadHarnessConfig(await tableFile(dir, base({ developer: dispatch('pi', 'model-dev') })));

  // Empty and whitespace commands
  assert.throws(() => dispatchTarget(config, 'developer', {}, { env: { PATH: dir }, command: '' }), /is not installed/);
  assert.throws(() => dispatchTarget(config, 'developer', {}, { env: { PATH: dir }, command: '   ' }), /is not installed/);

  // Directory on PATH and as explicit path
  const subDir = join(dir, 'pi');
  await mkdir(subDir);
  assert.throws(() => dispatchTarget(config, 'developer', {}, { env: { PATH: dir } }), /is not installed/);
  assert.throws(() => dispatchTarget(config, 'developer', {}, { env: { PATH: '' }, command: subDir }), /is not installed/);

  // Non-executable regular file on PATH and as explicit path
  const nonExecDir = join(dir, 'nonexec');
  await mkdir(nonExecDir);
  const nonExec = join(nonExecDir, 'pi');
  await writeFile(nonExec, '#!/usr/bin/env node\n');
  await chmod(nonExec, 0o644);
  assert.throws(() => dispatchTarget(config, 'developer', {}, { env: { PATH: nonExecDir } }), /is not installed/);
  assert.throws(() => dispatchTarget(config, 'developer', {}, { env: { PATH: '' }, command: nonExec }), /is not installed/);

  // Executable regular file
  const execDir = join(dir, 'exec');
  await mkdir(execDir);
  const fake = await fakeBinary(execDir, 'real-pi');
  assert.equal(dispatchTarget(config, 'developer', {}, { env: { PATH: '' }, command: fake.bin }).command, fake.bin);

  // Symlink to executable regular file
  const linkDir = join(dir, 'links');
  await mkdir(linkDir);
  const linkPath = join(linkDir, 'pi');
  await symlink(fake.bin, linkPath);
  assert.equal(dispatchTarget(config, 'developer', {}, { env: { PATH: linkDir } }).command, 'pi');
  assert.equal(dispatchTarget(config, 'developer', {}, { env: { PATH: '' }, command: linkPath }).command, linkPath);

  // Broken symlink is rejected
  const brokenLink = join(linkDir, 'broken-pi');
  await symlink(join(dir, 'does-not-exist'), brokenLink);
  assert.throws(() => dispatchTarget(config, 'developer', {}, { env: { PATH: '' }, command: brokenLink }), /is not installed/);
}));

test('validateCandidates fails closed on non-object tables/entries and non-string harness/model fields', () => {
  const routing = validateRouting({
    version: 1,
    windows: [{
      id: 'w',
      from: '2020-01-01T00:00:00Z',
      to: '2100-01-01T00:00:00Z',
      roles: Object.fromEntries(ROLES.map((role) => [role, { harness: 'host-agent', model: 'model-host', tier: 'strong' }])),
    }],
  });
  const validRoles = () => Object.fromEntries(ROLES.map((role) => [role, [{ harness: 'host-agent', model: 'model-host' }]]));

  // Non-object table
  assert.throws(() => validateCandidates(null, { routing }), /candidates table must be an object/);
  assert.throws(() => validateCandidates([], { routing }), /candidates table must be an object/);
  assert.throws(() => validateCandidates('bad', { routing }), /candidates table must be an object/);

  // Non-object table.roles
  assert.throws(() => validateCandidates({ roles: null }, { routing }), /candidates roles must be an object/);
  assert.throws(() => validateCandidates({ roles: [] }, { routing }), /candidates roles must be an object/);
  assert.throws(() => validateCandidates({}, { routing }), /candidates roles must be an object/);

  // Non-object table.fallbackChain (when defined)
  assert.throws(() => validateCandidates({ roles: validRoles(), fallbackChain: null }, { routing }), /candidates fallbackChain must be an object/);
  assert.throws(() => validateCandidates({ roles: validRoles(), fallbackChain: [] }, { routing }), /candidates fallbackChain must be an object/);
  assert.throws(() => validateCandidates({ roles: validRoles(), fallbackChain: 'bad' }, { routing }), /candidates fallbackChain must be an object/);

  // Non-object entry
  const withBadEntry = validRoles();
  withBadEntry.developer = [null];
  assert.throws(() => validateCandidates({ roles: withBadEntry }, { routing }), /candidates for role "developer" must be objects/);
  withBadEntry.developer = [['host-agent', 'model-host']];
  assert.throws(() => validateCandidates({ roles: withBadEntry }, { routing }), /candidates for role "developer" must be objects/);

  // Non-string harness / model
  const withBadHarness = validRoles();
  withBadHarness.developer = [{ harness: ['host-agent'], model: 'model-host' }];
  assert.throws(() => validateCandidates({ roles: withBadHarness }, { routing }), /candidates for role "developer" must have a string harness/);

  const withBadModel = validRoles();
  withBadModel.developer = [{ harness: 'host-agent', model: ['model-host'] }];
  assert.throws(() => validateCandidates({ roles: withBadModel }, { routing }), /candidates for role "developer" must have a string model/);

  // Fallback chain entry validation
  assert.throws(
    () => validateCandidates({ roles: validRoles(), fallbackChain: { developer: [{ harness: 'host-agent', model: 42 }] } }, { routing }),
    /fallback chain entries for role "developer" must have a string model/,
  );
  assert.throws(
    () => validateCandidates({ roles: validRoles(), fallbackChain: { developer: [null] } }, { routing }),
    /fallback chain entries for role "developer" must be objects/,
  );

  // Valid table passes
  const validTable = { roles: validRoles(), fallbackChain: { developer: [{ harness: 'host-agent', model: 'model-host' }] } };
  assert.equal(validateCandidates(validTable, { routing }), validTable);
});
