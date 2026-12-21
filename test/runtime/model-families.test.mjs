import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { HARNESS_CONFIG, loadHarnessConfig, roleFamily, roleMode } from '../../runtime/harness-config.ts';
import { ROLES } from '../../runtime/routing.ts';

const withDir = (fn) => async () => {
  const dir = await mkdtemp(join(tmpdir(), 'rt-families-'));
  try { await fn(dir); } finally { await rm(dir, { recursive: true, force: true }); }
};

const tableFile = async (dir, table) => {
  const file = join(dir, 'harness.config.json');
  await writeFile(file, JSON.stringify(table));
  return file;
};
const base = (extra = {}) => ({ version: 1, defaultMode: 'native', mainSession: 'host-agent', roles: {}, implementerRole: 'developer', deny: [], ...extra });
const dispatch = (harness, model) => ({ mode: 'dispatch', harness, model, family: harness === 'codex' ? 'codex' : 'haiku' });

test('the repo default resolves chief and researcher to design, and the execution roles to execution', async () => {
  const config = await loadHarnessConfig(HARNESS_CONFIG);
  for (const role of ['chief', 'researcher']) assert.deepEqual(roleFamily(config, role), { family: 'design' });
  for (const role of ['developer', 'fixer', 'reviewer', 'verifier', 'security']) assert.deepEqual(roleFamily(config, role), { family: 'execution' });
  assert.deepEqual(Object.keys(config.families).sort(), [...ROLES].sort());
});

test('the family map applies to native and dispatch rows alike', withDir(async (dir) => {
  const config = await loadHarnessConfig(await tableFile(dir, base({ roles: { developer: dispatch('pi', 'model-execution-fake'), chief: { mode: 'native' } } })));
  assert.equal(roleMode(config, 'developer').mode, 'dispatch');
  assert.equal(roleMode(config, 'chief').mode, 'native');
  assert.equal(roleFamily(config, 'developer').family, 'execution');
  assert.equal(roleFamily(config, 'chief').family, 'design');
}));

test('legacy aliases inherit the target role family, with no implicit design escalation for the fixer', withDir(async (dir) => {
  const config = await loadHarnessConfig(await tableFile(dir, base()));
  const expected = { 'opus-fix': 'execution', xcheck: 'execution', crosscheck: 'execution', 'cross-reviewer': 'execution', decider: 'execution', acceptor: 'execution', tester: 'execution', threat: 'execution', exploit: 'execution', 'threat-modeler': 'execution', 'red-teamer': 'execution' };
  for (const [alias, family] of Object.entries(expected)) assert.equal(roleFamily(config, alias).family, family, alias);
}));

test('a legacy family key is canonicalized, and an alias entry applies to its target role', withDir(async (dir) => {
  const config = await loadHarnessConfig(await tableFile(dir, base({ families: { 'opus-fix': { family: 'execution' } } })));
  assert.equal(Object.hasOwn(config.families, 'opus-fix'), false);
  assert.deepEqual(roleFamily(config, 'fixer'), { family: 'execution' });
}));

test('an implicit leftover that puts chief or researcher on execution is rejected', withDir(async (dir) => {
  await assert.rejects(loadHarnessConfig(await tableFile(dir, base({ families: { chief: { family: 'execution' } } }))), /role "chief" would start on family "execution" but its family is "design"/);
  await assert.rejects(loadHarnessConfig(await tableFile(dir, base({ families: { researcher: { family: 'execution' } } }))), /role "researcher" would start on family "execution"/);
}));

test('an implicit leftover that puts an execution role on design is rejected, including through an alias', withDir(async (dir) => {
  await assert.rejects(loadHarnessConfig(await tableFile(dir, base({ families: { developer: { family: 'design' } } }))), /role "developer" would start on family "design" but its family is "execution"/);
  await assert.rejects(loadHarnessConfig(await tableFile(dir, base({ families: { 'opus-fix': { family: 'design' } } }))), /role "fixer" would start on family "design"/);
}));

test('a dispatch row cannot slip a wrong-family role through: the family check is on the role, in either mode', withDir(async (dir) => {
  await assert.rejects(loadHarnessConfig(await tableFile(dir, base({ roles: { chief: dispatch('pi', 'model-execution-fake') }, families: { chief: { family: 'execution' } } }))), /role "chief" would start on family "execution"/);
}));

test('an explicit override is accepted, and recorded in the resolved table', withDir(async (dir) => {
  const reason = 'owner 2026-12-01: hard-problem fixer escalation on design for one round';
  const config = await loadHarnessConfig(await tableFile(dir, base({ families: { 'opus-fix': { family: 'design', override: reason } } })));
  assert.deepEqual(roleFamily(config, 'fixer'), { family: 'design', override: reason });
  assert.deepEqual(roleFamily(config, 'opus-fix'), { family: 'design', override: reason });
  assert.deepEqual(roleFamily(config, 'developer'), { family: 'execution' });
}));

test('an override without a reason is still a wrong family', withDir(async (dir) => {
  await assert.rejects(loadHarnessConfig(await tableFile(dir, base({ families: { fixer: { family: 'design', override: '' } } }))), /role "fixer" would start on family "design"/);
}));

test('an unknown family label, an unknown role, or two keys for one role fail closed', withDir(async (dir) => {
  await assert.rejects(loadHarnessConfig(await tableFile(dir, base({ families: { chief: { family: 'opus' } } }))), /role "chief" has unknown family "opus"/);
  await assert.rejects(loadHarnessConfig(await tableFile(dir, base({ families: { owner: { family: 'execution' } } }))), /unknown role "owner" in families/);
  await assert.rejects(loadHarnessConfig(await tableFile(dir, base({ families: { reviewer: { family: 'execution' }, crosscheck: { family: 'execution' } } }))), /more than one key for role "reviewer"/);
  await assert.rejects(loadHarnessConfig(await tableFile(dir, base({ families: { developer: 'execution' } }))), /family for role "developer" must be an object/);
}));
