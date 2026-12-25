import test from 'node:test';
import assert from 'node:assert/strict';
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  HARNESS_CONFIG,
  applyDeny,
  buildCandidates,
  dispatchTarget,
  familyOverridesOf,
  implementerLaunch,
  inRepoHarnessIgnored,
  loadHarnessConfig,
  nativeLaunch,
  nativeTarget,
  resolveHarnessConfigFile,
  roleFamily,
  roleMode,
  selectHarness,
  validateCandidates,
  validateModes,
} from '../../runtime/harness-config.ts';
import { ROLES, validateRouting } from '../../runtime/routing.ts';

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

const sym = Symbol('bad');
const nil = Object.create(null);
const protoKeys = ['toString', 'constructor', '__proto__'];

function closed(pattern) {
  return (err) => {
    assert.ok(err instanceof Error, err);
    assert.equal(err instanceof TypeError, false, err.message);
    assert.equal(err instanceof RangeError, false, err.message);
    assert.doesNotMatch(err.message, /Cannot convert a Symbol|Cannot convert object to primitive|Cannot read properties of null|Cannot read properties of undefined| is not a function|ERR_INVALID_ARG/);
    if (pattern) assert.match(err.message, pattern);
    return true;
  };
}

const baseConfig = (extra = {}) => ({
  version: 1,
  defaultMode: 'native',
  mainSession: 'host-agent',
  implementerRole: 'developer',
  roles: {},
  ...extra,
});

const dispatchDeveloper = {
  mode: 'dispatch',
  harness: 'pi',
  family: 'haiku',
  model: 'vendor/developer-model',
};

const routing = validateRouting({
  version: 1,
  windows: [{
    id: 'w',
    from: '2020-01-01T00:00:00Z',
    to: '2100-01-01T00:00:00Z',
    roles: Object.fromEntries(ROLES.map((role) => [role, { harness: 'host-agent', model: 'model-host', tier: 'strong' }])),
  }],
});

function validRoles() {
  return Object.fromEntries(ROLES.map((role) => [role, [{ harness: 'host-agent', model: 'model-host' }]]));
}

test('validateModes guards Symbol, null-prototype, blank, and NUL values without a conversion TypeError', () => {
  assert.throws(() => validateModes(null), closed(/must be an object/));
  assert.throws(() => validateModes(sym), closed(/must be an object/));
  assert.throws(() => validateModes([]), closed(/must be an object/));
  assert.throws(() => validateModes(baseConfig({ mainSession: sym })), closed(/mainSession must name a known harness/));
  assert.throws(() => validateModes(baseConfig({ mainSession: nil })), closed(/mainSession must name a known harness/));
  assert.throws(() => validateModes(baseConfig({ mainSession: 'host-agent\0' })), closed(/mainSession must name a known harness/));
  assert.throws(() => validateModes(baseConfig({ mainSession: '   ' })), closed(/mainSession must name a known harness/));
  assert.throws(() => validateModes(baseConfig({ implementerRole: sym })), closed(/implementerRole/));
  assert.throws(() => validateModes(baseConfig({ implementerRole: '   ' })), closed(/implementerRole/));
  assert.throws(() => validateModes(baseConfig({ implementerRole: 'developer\0' })), closed(/implementerRole/));
  assert.throws(() => validateModes(baseConfig({ implementerRole: 'toString' })), closed(/implementerRole/));
  assert.throws(() => validateModes(baseConfig({ implementerRole: nil })), closed(/implementerRole/));
  assert.throws(() => validateModes(baseConfig({ roles: { developer: { mode: sym } } })), closed(/unknown mode/));
  assert.throws(() => validateModes(baseConfig({ roles: { developer: { mode: nil } } })), closed(/unknown mode/));
  assert.throws(() => validateModes(baseConfig({ roles: { developer: { mode: 'dispatch', harness: 'pi\0', family: 'haiku', model: 'm' } } })), closed(/non-empty harness/));
  assert.throws(() => validateModes(baseConfig({ roles: { developer: { mode: 'dispatch', harness: '   ', family: 'haiku', model: 'm' } } })), closed(/non-empty harness/));
  assert.throws(() => validateModes(baseConfig({ roles: { developer: { mode: 'native', family: sym } } })), closed(/unknown family/));
  assert.throws(() => validateModes(baseConfig({ roles: { developer: { mode: 'native', family: nil } } })), closed(/unknown family/));
  assert.throws(() => validateModes(baseConfig({ roles: { developer: { mode: 'native', familyOverride: 'reason\0' } } })), closed(/familyOverride/));
  assert.throws(() => validateModes(baseConfig({ roles: { developer: { mode: 'native', familyOverride: '   ' } } })), closed(/familyOverride/));
  assert.throws(() => validateModes(baseConfig({ families: { developer: { family: sym } } })), closed(/unknown family/));
  assert.throws(() => validateModes(baseConfig({ families: { developer: { family: nil } } })), closed(/unknown family/));
  assert.throws(() => validateModes(baseConfig({ families: { developer: { family: 'execution', override: '\0reason' } } })), closed(/override/));
  assert.throws(() => validateModes(baseConfig({ families: null })), closed(/families must be an object/));
  assert.throws(() => validateModes(baseConfig({ families: ['design'] })), closed(/families must be an object/));
  assert.throws(() => validateModes(baseConfig({ roles: null })), closed(/roles must be an object/));
  for (const key of protoKeys) {
    const roles = Object.create(null);
    roles[key] = { mode: 'native' };
    assert.throws(() => validateModes(baseConfig({ roles })), closed(new RegExp(`unknown role`)), key);
    const families = Object.create(null);
    families[key] = { family: 'execution' };
    assert.throws(() => validateModes(baseConfig({ families })), closed(/unknown role/), key);
  }
  const missing = baseConfig();
  delete missing.implementerRole;
  assert.equal(validateModes(missing).defaultMode, 'native');
  const alias = validateModes(baseConfig({ implementerRole: 'opus-fix' }));
  assert.equal(alias.implementerRole, 'fixer');
  const nullProto = Object.create(null);
  Object.assign(nullProto, baseConfig({ roles: Object.create(null) }));
  const loaded = validateModes(nullProto);
  assert.equal(loaded.mainSession, 'host-agent');
  assert.equal(loaded.families.developer.family, 'execution');
  assert.equal(Object.hasOwn(loaded.families, 'toString'), false);
  const extra = baseConfig({ deny: ['blocked'] });
  Object.defineProperty(extra, 'extra', { enumerable: true, get() { throw new TypeError('extra getter'); } });
  assert.throws(() => validateModes(extra), closed(/extra getter/));
  assert.deepEqual(validateModes(baseConfig({ deny: ['blocked'] })).deny, ['blocked']);
});

test('selectHarness, path resolution, and loadHarnessConfig guard names, paths, callbacks, and non-Error throws', async () => {
  assert.throws(() => selectHarness(sym), closed(/unknown harness/));
  assert.throws(() => selectHarness(nil), closed(/unknown harness/));
  assert.throws(() => selectHarness(''), closed(/unknown harness/));
  assert.throws(() => selectHarness('   '), closed(/unknown harness/));
  assert.throws(() => selectHarness('pi\0'), closed(/NUL/));
  assert.throws(() => selectHarness('toString'), closed(/unknown harness/));
  assert.equal(selectHarness('pi').name, 'pi');

  const badPaths = [null, sym, [], 'paths'];
  for (const paths of badPaths) {
    await assert.rejects(resolveHarnessConfigFile(paths), closed(/paths must be an object/));
    assert.throws(() => inRepoHarnessIgnored(paths), closed(/paths must be an object/));
  }
  const missing = { projectConfigDir: '/no/such/overlay', configRoot: '/no/such/global', inRepoDir: '/no/such/repo' };
  await assert.rejects(resolveHarnessConfigFile({ ...missing, projectConfigDir: sym }), closed(/projectConfigDir/));
  await assert.rejects(resolveHarnessConfigFile({ ...missing, projectConfigDir: '' }), closed(/projectConfigDir/));
  await assert.rejects(resolveHarnessConfigFile({ ...missing, projectConfigDir: 'dir\0' }), closed(/projectConfigDir/));
  await assert.rejects(resolveHarnessConfigFile({ ...missing, configRoot: nil }), closed(/configRoot/));
  assert.throws(() => inRepoHarnessIgnored({ inRepoDir: sym }), closed(/inRepoDir/));
  assert.throws(() => inRepoHarnessIgnored({ inRepoDir: '   ' }), closed(/inRepoDir/));
  assert.throws(() => inRepoHarnessIgnored({ inRepoDir: 'repo\0' }), closed(/inRepoDir/));
  const nullPaths = Object.create(null);
  nullPaths.projectConfigDir = missing.projectConfigDir;
  nullPaths.configRoot = missing.configRoot;
  nullPaths.inRepoDir = missing.inRepoDir;
  assert.equal((await resolveHarnessConfigFile(nullPaths)).table, 'shipped');
  assert.equal(inRepoHarnessIgnored(nullPaths), false);

  await assert.rejects(loadHarnessConfig(sym), closed(/harness config file/));
  await assert.rejects(loadHarnessConfig(''), closed(/harness config file/));
  await assert.rejects(loadHarnessConfig('   '), closed(/harness config file/));
  await assert.rejects(loadHarnessConfig('file\0.json'), closed(/NUL/));
  await assert.rejects(loadHarnessConfig(HARNESS_CONFIG, null), closed(/read must be a function/));
  await assert.rejects(loadHarnessConfig(HARNESS_CONFIG, sym), closed(/read must be a function/));
  await assert.rejects(loadHarnessConfig(HARNESS_CONFIG, 'read'), closed(/read must be a function/));
  await assert.rejects(loadHarnessConfig(HARNESS_CONFIG, async () => { throw sym; }), closed(/cannot be loaded[\s\S]*Symbol/));
  await assert.rejects(loadHarnessConfig(HARNESS_CONFIG, async () => { throw 'plain failure'; }), closed(/cannot be loaded[\s\S]*plain failure/));
  await assert.rejects(loadHarnessConfig(HARNESS_CONFIG, async () => { throw nil; }), closed(/cannot be loaded/));
  await assert.rejects(loadHarnessConfig(HARNESS_CONFIG, async () => sym), closed(/did not return a string/));
});

test('role, family, and launch helpers use own properties and reject malformed arguments before filesystem checks', () => {
  const config = validateModes(baseConfig({ roles: { developer: dispatchDeveloper } }));
  const inheritedRoles = Object.create(config.roles);
  assert.deepEqual(roleMode({ ...config, roles: inheritedRoles }, 'developer'), { mode: 'native' });
  assert.deepEqual(roleMode(config, 'toString'), { mode: 'native' });
  assert.deepEqual(roleMode(config, 'constructor'), { mode: 'native' });
  assert.deepEqual(roleMode(config, '__proto__'), { mode: 'native' });
  assert.throws(() => roleMode(null, 'developer'), closed(/config must be an object/));
  assert.throws(() => roleMode(config, sym), closed(/role must be a non-blank string/));
  assert.throws(() => roleMode(config, nil), closed(/role must be a non-blank string/));
  assert.throws(() => roleMode(config, ''), closed(/role must be a non-blank string/));
  assert.throws(() => roleMode(config, 'developer\0'), closed(/NUL/));
  assert.throws(() => roleMode({ ...config, roles: null }, 'developer'), closed(/roles must be an object/));

  const inheritedFamilies = Object.create(config.families);
  assert.throws(() => roleFamily({ ...config, families: inheritedFamilies }, 'developer'), closed(/missing role/));
  assert.throws(() => roleFamily(null, 'developer'), closed(/config must be an object/));
  assert.throws(() => roleFamily(config, sym), closed(/role must be a non-blank string/));
  assert.throws(() => roleFamily(config, '   '), closed(/role must be a non-blank string/));
  assert.equal(roleFamily(config, 'developer').family, 'execution');
  assert.equal(roleFamily(config, 'opus-fix').family, 'execution');
  assert.throws(() => familyOverridesOf(null), closed(/must be an object/));
  assert.throws(() => familyOverridesOf(sym), closed(/must be an object/));
  assert.throws(() => familyOverridesOf({ ...config, families: inheritedFamilies }), closed(/missing role/));
  assert.deepEqual(familyOverridesOf(config), []);
  const famFamilies = { ...config.families };
  Object.defineProperty(famFamilies, 'developer', { enumerable: true, get() { throw new TypeError('fam getter'); } });
  assert.throws(() => roleFamily({ ...config, families: famFamilies }, 'developer'), closed(/fam getter/));
  assert.throws(() => familyOverridesOf({ ...config, roles: {}, families: famFamilies }), closed(/fam getter/));
  const roleRoles = {};
  Object.defineProperty(roleRoles, 'developer', { enumerable: true, get() { throw new TypeError('role getter'); } });
  assert.throws(() => familyOverridesOf({ ...config, roles: roleRoles }), closed(/role getter/));
  const familyRow = { mode: 'native' };
  Object.defineProperty(familyRow, 'family', { enumerable: true, get() { throw new TypeError('family getter'); } });
  assert.throws(() => familyOverridesOf({ ...config, roles: { developer: familyRow } }), closed(/family getter/));
  const overrideRow = { family: 'opus' };
  Object.defineProperty(overrideRow, 'familyOverride', { enumerable: true, get() { throw new TypeError('familyOverride getter'); } });
  assert.throws(() => familyOverridesOf({ ...config, roles: { developer: overrideRow } }), closed(/familyOverride getter/));

  const attempt = Object.create({ harness: 'codex', model: 'other-model' });
  const launched = dispatchTarget(config, 'developer', attempt, { env: { PATH: '' }, command: process.execPath });
  assert.equal(launched.command, process.execPath);
  assert.equal(launched.model, 'vendor/developer-model');
  assert.throws(() => dispatchTarget(null, 'developer'), closed(/config must be an object/));
  assert.throws(() => dispatchTarget(config, sym), closed(/role must be a non-blank string/));
  assert.throws(() => dispatchTarget(config, 'developer', null), closed(/attempt must be an object/));
  assert.throws(() => dispatchTarget(config, 'developer', sym), closed(/attempt must be an object/));
  assert.throws(() => dispatchTarget(config, 'developer', {}, null), closed(/options must be an object/));
  assert.throws(() => dispatchTarget(config, 'developer', {}, { command: 12 }), closed(/command must be a string/));
  assert.throws(() => dispatchTarget(config, 'developer', { harness: sym }), closed(/launch harness/));
  assert.throws(() => dispatchTarget(config, 'developer', { harness: '' }), closed(/launch harness/));
  assert.throws(() => dispatchTarget(config, 'developer', { harness: 'pi\0' }), closed(/NUL/));
  assert.throws(() => dispatchTarget(config, 'developer', { model: nil }), closed(/launch model/));
  assert.throws(() => dispatchTarget(config, 'developer', {}, { command: sym, env: { PATH: '' } }), closed(/command must be a string/));
  assert.throws(() => dispatchTarget(config, 'developer', {}, { command: 'pi\0', env: { PATH: '' } }), closed(/NUL/));
  assert.throws(() => dispatchTarget(config, 'developer', {}, { command: '   ', env: { PATH: '' } }), closed(/is not installed/));
  assert.throws(() => dispatchTarget(config, 'developer', {}, { command: process.execPath, env: null }), closed(/env must be an object/));
  assert.throws(() => dispatchTarget(config, 'developer', {}, { command: process.execPath, env: { PATH: sym } }), closed(/env\.PATH/));
  assert.throws(() => dispatchTarget(config, 'developer', {}, { command: process.execPath, env: { PATH: 'bin\0' } }), closed(/env\.PATH/));
  assert.throws(() => dispatchTarget(config, 'developer', {}, { command: process.execPath, env: [] }), closed(/env must be an object/));

  assert.throws(() => nativeTarget(null, 'chief', 'model'), closed(/config must be an object/));
  assert.throws(() => nativeTarget(config, sym, 'model'), closed(/role must be a non-blank string/));
  assert.throws(() => nativeTarget(config, 'chief', sym), closed(/model must be a non-blank string/));
  assert.throws(() => nativeTarget(config, 'chief', ''), closed(/model must be a non-blank string/));
  assert.throws(() => nativeTarget(config, 'chief', 'model\0'), closed(/NUL/));
  assert.deepEqual(nativeTarget(config, 'chief', 'model-chief'), { harness: 'host-agent', model: 'model-chief' });

  const claude = validateModes(baseConfig({ mainSession: 'claude-code' }));
  const inheritedCapability = Object.create({ nativeSubagents: true });
  assert.throws(() => nativeLaunch(null), closed(/native launch options/));
  assert.throws(() => nativeLaunch(sym), closed(/native launch options/));
  assert.throws(() => nativeLaunch({ config: null, role: 'chief', prompt: 'P' }), closed(/config must be an object/));
  assert.throws(() => nativeLaunch({ config: claude, role: sym, prompt: 'P' }), closed(/role must be a non-blank string/));
  assert.throws(() => nativeLaunch({ config: claude, role: 'chief', prompt: sym }), closed(/prompt/));
  assert.throws(() => nativeLaunch({ config: claude, role: 'chief', prompt: 'P\0', capability: { nativeSubagents: true } }), closed(/NUL/));
  assert.throws(() => nativeLaunch({ config: claude, role: 'chief', prompt: 'P', capability: sym }), closed(/capability/));
  assert.throws(() => nativeLaunch({ config: claude, role: 'chief', prompt: 'P', capability: inheritedCapability }), /native subagent capability/);
  const leakedRow = Object.create({ model: 'leaked-from-prototype' });
  leakedRow.mode = 'native';
  const leakedSpec = nativeLaunch({ config: { ...claude, roles: { chief: leakedRow } }, role: 'chief', prompt: 'P', capability: { nativeSubagents: true } });
  assert.equal(leakedSpec.model, 'sonnet');
  assert.equal(leakedSpec.model.includes('leaked'), false);
  const throwingModel = Object.defineProperty({ mode: 'native' }, 'model', {
    enumerable: true,
    get() { throw new TypeError('model getter'); },
  });
  assert.throws(() => nativeLaunch({ config: { ...claude, roles: { chief: throwingModel } }, role: 'chief', prompt: 'P', capability: { nativeSubagents: true } }), closed(/model/));
  assert.throws(() => implementerLaunch(null), closed(/implementer launch options/));
  assert.throws(() => implementerLaunch({ config: null, facts }), closed(/config must be an object/));
  assert.throws(() => implementerLaunch({ config, facts: null }), closed(/facts must be an object/));
  assert.throws(() => implementerLaunch({ config, facts: sym }), closed(/facts must be an object/));
  assert.throws(() => implementerLaunch({ config, facts: { roles: null } }), closed(/facts\.roles must be an object/));
  const inheritedFacts = Object.create({ model: 'vendor/developer-model' });
  assert.throws(() => implementerLaunch({ config, facts: { roles: { developer: inheritedFacts } }, command: process.execPath }), closed(/model must be a non-blank string/));
  assert.throws(() => implementerLaunch({ config, facts, command: process.execPath, workRoot: '' }), closed(/workRoot/));
  assert.throws(() => implementerLaunch({ config, facts, command: process.execPath, workRoot: 'root\0' }), closed(/workRoot/));
  assert.throws(() => implementerLaunch({ config, facts, command: process.execPath, workRoot: sym }), closed(/workRoot/));
  assert.throws(() => implementerLaunch({ config, facts, command: process.execPath, env: sym }), closed(/env must be an object/));
  assert.throws(() => implementerLaunch({ config, facts, command: process.execPath, spawnFn: 'nope' }), closed(/spawnFn/));
  const throwingFacts = { ...facts.roles };
  Object.defineProperty(throwingFacts, 'developer', { enumerable: true, get() { throw new TypeError('role getter'); } });
  assert.throws(() => implementerLaunch({ config, facts: { roles: throwingFacts } }), closed(/role getter/));
});

test('candidate helpers reject malformed tables, windows, deny lists, Symbol fields, and prototype keys', () => {
  const config = validateModes(baseConfig({ roles: { developer: dispatchDeveloper } }));
  assert.throws(() => buildCandidates(null), closed(/buildCandidates options/));
  assert.throws(() => buildCandidates(sym), closed(/buildCandidates options/));
  assert.throws(() => buildCandidates({ config: null, routing, now: 0 }), closed(/config must be an object/));
  assert.throws(() => buildCandidates({ config, routing: null, now: 0 }), closed(/routing must be an object/));
  assert.throws(() => buildCandidates({ config, routing: sym, now: 0 }), closed(/routing must be an object/));
  assert.throws(() => buildCandidates({ config, routing: { windows: null }, now: 0 }), closed(/routing\.windows/));
  assert.throws(() => buildCandidates({ config, routing: { windows: 'nope' }, now: 0 }), closed(/routing\.windows/));
  assert.throws(() => buildCandidates({ config, routing, now: sym }), closed(/invalid timestamp|routing facts/));
  const built = buildCandidates({ config, routing, now: Date.parse('2026-06-01T00:00:00Z') });
  assert.equal(built.developer[0].harness, 'pi');
  assert.equal(built.chief[0].harness, 'host-agent');
  const inheritedHost = Object.create({ harness: 'host-agent', model: 'leaked-host' });
  const inheritedRoutingRoles = Object.fromEntries(ROLES.map((role) => [role, { harness: 'pi', model: `model-${role}`, tier: 'strong' }]));
  inheritedRoutingRoles.developer = inheritedHost;
  const builtInherited = buildCandidates({
    config,
    routing: {
      version: 1,
      windows: [{ id: 'inherited', from: '2020-01-01T00:00:00Z', to: '2100-01-01T00:00:00Z', roles: inheritedRoutingRoles }],
    },
    now: Date.parse('2026-06-01T00:00:00Z'),
  });
  assert.equal(builtInherited.developer.length, 1);
  assert.deepEqual(builtInherited.developer[0], { harness: 'pi', model: 'vendor/developer-model' });
  for (const role of ROLES) {
    assert.equal(builtInherited[role].some((entry) => entry.model === 'leaked-host'), false, role);
  }
  const throwingHost = { tier: 'strong' };
  Object.defineProperty(throwingHost, 'harness', { enumerable: true, get() { throw new TypeError('harness getter'); } });
  Object.defineProperty(throwingHost, 'model', { enumerable: true, get() { throw new TypeError('model getter'); } });
  const throwingRoutingRoles = Object.fromEntries(ROLES.map((role) => [role, { harness: 'pi', model: `model-${role}`, tier: 'strong' }]));
  throwingRoutingRoles.chief = throwingHost;
  assert.throws(() => buildCandidates({
    config,
    routing: {
      version: 1,
      windows: [{ id: 'throw', from: '2020-01-01T00:00:00Z', to: '2100-01-01T00:00:00Z', roles: throwingRoutingRoles }],
    },
    now: Date.parse('2026-06-01T00:00:00Z'),
  }), closed(/harness|model/));

  assert.throws(() => applyDeny(null, []), closed(/candidates must be an object/));
  assert.throws(() => applyDeny([], []), closed(/candidates must be an object/));
  assert.throws(() => applyDeny({ developer: [{ harness: 'pi', model: 'm' }] }, null), closed(/deny must be an array/));
  assert.throws(() => applyDeny({ developer: [{ harness: 'pi', model: 'm' }] }, sym), closed(/deny must be an array/));
  assert.throws(() => applyDeny({ developer: [{ harness: 'pi', model: 'm' }] }, [sym]), closed(/deny entries/));
  assert.throws(() => applyDeny({ developer: 'nope' }, []), closed(/must be an array/));
  assert.throws(() => applyDeny({ developer: [{ harness: 'pi', model: sym }] }, []), closed(/string model/));
  assert.throws(() => applyDeny({ developer: [nil] }, []), closed(/string model/));
  const inheritedModel = Object.create({ model: 'secret' });
  inheritedModel.harness = 'pi';
  assert.throws(() => applyDeny({ developer: [inheritedModel] }, []), closed(/string model/));
  const nullCandidates = Object.create(null);
  nullCandidates.developer = [{ harness: 'pi', model: 'kept' }];
  assert.deepEqual(applyDeny(nullCandidates, []).developer, [{ harness: 'pi', model: 'kept' }]);
  const protoCandidates = Object.create({ toString: [{ harness: 'pi', model: 'leak' }] });
  protoCandidates.developer = [{ harness: 'pi', model: 'kept' }];
  assert.equal(Object.hasOwn(applyDeny(protoCandidates, []), 'toString'), false);

  assert.throws(() => validateCandidates(nil, { routing }), closed(/candidates roles must be an object/));
  assert.throws(() => validateCandidates({ roles: validRoles() }, null), closed(/candidates options/));
  assert.throws(() => validateCandidates({ roles: validRoles() }, sym), closed(/candidates options/));
  assert.throws(() => validateCandidates({ roles: validRoles() }, { routing: null }), closed(/routing must be an object/));
  assert.throws(() => validateCandidates({ roles: validRoles() }, { routing: { windows: sym } }), closed(/routing\.windows/));
  assert.throws(() => validateCandidates({ roles: validRoles() }, { routing, deny: sym }), closed(/deny must be an array/));
  assert.throws(() => validateCandidates({ roles: validRoles() }, { routing, deny: [nil] }), closed(/deny entries/));
  const symbolHarness = validRoles();
  symbolHarness.developer = [{ harness: sym, model: 'model-host' }];
  assert.throws(() => validateCandidates({ roles: symbolHarness }, { routing }), closed(/string harness/));
  const symbolModel = validRoles();
  symbolModel.developer = [{ harness: 'host-agent', model: sym }];
  assert.throws(() => validateCandidates({ roles: symbolModel }, { routing }), closed(/string model/));
  const blankModel = validRoles();
  blankModel.developer = [{ harness: 'host-agent', model: '   ' }];
  assert.throws(() => validateCandidates({ roles: blankModel }, { routing }), closed(/non-blank/));
  const nulModel = validRoles();
  nulModel.developer = [{ harness: 'host-agent', model: 'model\0' }];
  assert.throws(() => validateCandidates({ roles: nulModel }, { routing }), closed(/NUL/));
  const inheritedEntry = Object.create({ harness: 'host-agent', model: 'model-host' });
  const inheritedRoles = validRoles();
  inheritedRoles.developer = [inheritedEntry];
  assert.throws(() => validateCandidates({ roles: inheritedRoles }, { routing }), closed(/string harness/));
  const fallback = Object.create({ toString: [{ harness: 'host-agent', model: 'model-host' }] });
  assert.equal(validateCandidates({ roles: validRoles(), fallbackChain: fallback }, { routing }).roles.developer.length, 1);
  const ownProto = Object.create(null);
  ownProto.toString = [{ harness: 'host-agent', model: 'model-host' }];
  assert.throws(() => validateCandidates({ roles: validRoles(), fallbackChain: ownProto }, { routing }), closed(/unknown role/));
  assert.throws(() => validateCandidates({ roles: validRoles(), fallbackChain: { developer: sym } }, { routing }), closed(/empty/));
  const throwingLists = validRoles();
  Object.defineProperty(throwingLists, 'developer', { enumerable: true, get() { throw new TypeError('role getter'); } });
  assert.throws(() => validateCandidates({ roles: throwingLists }, { routing }), closed(/role getter/));
  const throwingWindowRoles = Object.fromEntries(ROLES.map((role) => [role, { harness: 'host-agent', model: 'model-host', tier: 'strong' }]));
  Object.defineProperty(throwingWindowRoles, 'chief', { enumerable: true, get() { throw new TypeError('role getter'); } });
  assert.throws(() => validateCandidates({ roles: validRoles() }, {
    routing: {
      version: 1,
      windows: [{ id: 'throw-role', from: '2020-01-01T00:00:00Z', to: '2100-01-01T00:00:00Z', roles: throwingWindowRoles }],
    },
  }), closed(/role getter/));
});
