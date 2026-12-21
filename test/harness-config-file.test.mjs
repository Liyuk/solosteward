import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { HARNESS_CONFIG, inRepoHarnessIgnored, loadHarnessConfig, resolveHarnessConfigFile } from '../runtime/harness-config.ts';
import { resolveProjectPaths } from '../runtime/project-paths.ts';

const withFixture = (fn) => async () => {
  const dir = await mkdtemp(join(tmpdir(), 'w2b-harness-'));
  try {
    const repo = join(dir, 'repo');
    const cfg = join(dir, 'config');
    const home = join(dir, 'home');
    await mkdir(repo);
    execFileSync('git', ['init', '-q'], { cwd: repo });
    execFileSync('git', ['-c', 'user.email=t@example.invalid', '-c', 'user.name=t', 'commit', '-q', '--allow-empty', '-m', 'init'], { cwd: repo });
    const paths = await resolveProjectPaths({ workspace: repo, env: { RTW_CONFIG_DIR: cfg }, home });
    await fn({ repo, cfg, paths });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
};

// A minimal valid settings table whose developer dispatches to `harness`.
const table = (harness) => JSON.stringify({
  version: 1,
  defaultMode: 'native',
  mainSession: 'host-agent',
  roles: { developer: { mode: 'dispatch', harness, model: `vendor/${harness}-model` } },
});

async function write(file, text) {
  await mkdir(join(file, '..'), { recursive: true });
  await writeFile(file, text);
}

test('selects the overlay table when a project overlay exists', withFixture(async ({ cfg, paths }) => {
  await write(join(cfg, 'projects', paths.projectId, 'harness.json'), table('pi'));
  await write(join(cfg, 'harness.json'), table('codex'));
  assert.deepEqual(await resolveHarnessConfigFile(paths), { file: join(paths.projectConfigDir, 'harness.json'), table: 'overlay' });
}));

test('selects the global table when there is no overlay', withFixture(async ({ cfg, paths }) => {
  await write(join(cfg, 'harness.json'), table('codex'));
  assert.deepEqual(await resolveHarnessConfigFile(paths), { file: join(cfg, 'harness.json'), table: 'global' });
}));

test('falls back to the shipped table when neither overlay nor global exists', withFixture(async ({ paths }) => {
  assert.deepEqual(await resolveHarnessConfigFile(paths), { file: HARNESS_CONFIG, table: 'shipped' });
}));

test('never reads an in-repo harness.json', withFixture(async ({ repo, paths }) => {
  await write(join(repo, '.roundtable', 'harness.json'), table('codex'));
  assert.equal(await inRepoHarnessIgnored(paths), true);
  assert.deepEqual(await resolveHarnessConfigFile(paths), { file: HARNESS_CONFIG, table: 'shipped' });
}));

test('reports no in-repo harness.json when there is none', withFixture(async ({ paths }) => {
  assert.equal(await inRepoHarnessIgnored(paths), false);
}));

test('loadHarnessConfig(HARNESS_CONFIG) still loads the shipped table', async () => {
  const config = await loadHarnessConfig(HARNESS_CONFIG);
  assert.equal(config.mainSession, 'host-agent');
});

test('loadHarnessConfig with no file loads the selected table when paths are given', withFixture(async ({ cfg, paths }) => {
  await write(join(cfg, 'harness.json'), table('codex'));
  const config = await loadHarnessConfig(undefined, undefined, paths);
  assert.equal(config.roles.developer.harness, 'codex');
}));
