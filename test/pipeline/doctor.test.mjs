import test from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { CONFIG_REFUSAL, ConfigRefusal, doctor, loadSettings, normalizeSettings, runLoop } from '../../runtime/pipeline.ts';
import { executableOnPath, spawnChildEnv } from '../../runtime/pipeline/env.ts';

const repoRoot = fileURLToPath(new URL('../..', import.meta.url));

const MODULES = [
  'runtime/intake.ts',
  'runtime/inbox.ts',
  'runtime/pipeline.ts',
  'runtime/completion.ts',
  'runtime/outbox.ts',
];

function countLines(path) {
  return readFileSync(path, 'utf8').split('\n').length;
}

function validSettings(overrides = {}) {
  return {
    version: 1,
    e2e: { command: 'node scripts/run-tests.mjs', timeoutMs: 600000, checkName: 'e2e' },
    roles: {
      implementer: { mode: 'dispatch', harness: 'grok', model: 'composer-2.5' },
      reviewer: { mode: 'dispatch', harness: 'grok', model: 'composer-2.5' },
      fixer: { mode: 'dispatch', harness: 'grok', model: 'composer-2.5' },
    },
    limits: {
      usageCap: 100000,
      acceptanceRounds: 3,
      reviewTimeoutMs: 600000,
      localCheckMs: 600000,
      pollMs: 300000,
      cycleDeadlineMs: 3600000,
      maxTurns: 8,
      usagePausePercent: 90,
    },
    merge: { autoPaths: [], testGlobs: ['test/**'], safetyPaths: [], requiredChecks: ['check'] },
    upgrade: { follow: false },
    ...overrides,
  };
}

function writeProjectSettings(workspace, settings) {
  mkdirSync(join(workspace, '.roundtable'), { recursive: true });
  writeFileSync(join(workspace, '.roundtable', 'settings.json'), JSON.stringify(settings));
}

function installGrokOnPath() {
  const bin = mkdtempSync(join(tmpdir(), 'rt-grok-'));
  const grok = join(bin, 'grok');
  writeFileSync(grok, '#!/bin/sh\nexit 0\n');
  chmodSync(grok, 0o755);
  return bin;
}

async function runWith(layout, settings, extra = {}) {
  writeProjectSettings(layout.workspace, settings);
  const polled = { value: false };
  const code = await runLoop({
    workspace: layout.workspace,
    entryPath: layout.entryPath,
    settings,
    pathEntries: layout.pathEntries,
    polled,
    ...extra,
  });
  return { code, polled };
}

test('the five module files exist and their non-test line count is at most 3,000', () => {
  let total = 0;
  for (const rel of MODULES) {
    const path = join(repoRoot, rel);
    assert.ok(readFileSync(path, 'utf8').length > 0, rel);
    total += countLines(path);
  }
  assert.ok(total <= 3000, `module lines ${total}`);
});

test('empty merge.requiredChecks exits 78 and does not poll', async (t) => {
  const layout = layoutFor(t);
  const settings = validSettings({
    merge: { autoPaths: [], testGlobs: ['test/**'], safetyPaths: [], requiredChecks: [] },
  });
  const { code, polled } = await runWith(layout, settings);
  assert.equal(code, CONFIG_REFUSAL);
  assert.equal(polled.value, false);
});

test('empty end-to-end command exits 78 and does not poll', async (t) => {
  const layout = layoutFor(t);
  const settings = validSettings({ e2e: { command: '', timeoutMs: 600000, checkName: 'e2e' } });
  const { code, polled } = await runWith(layout, settings);
  assert.equal(code, CONFIG_REFUSAL);
  assert.equal(polled.value, false);
});

test('a missing grok binary when a role dispatches to it exits 78 and does not poll', async (t) => {
  const layout = layoutFor(t);
  layout.pathEntries = [];
  const { code, polled } = await runWith(layout, validSettings());
  assert.equal(code, CONFIG_REFUSAL);
  assert.equal(polled.value, false);
});

test('a missing native runner when a role is native exits 78 and does not poll', async (t) => {
  const layout = layoutFor(t);
  const settings = validSettings({
    roles: {
      implementer: { mode: 'native' },
      reviewer: { mode: 'dispatch', harness: 'grok', model: 'composer-2.5' },
      fixer: { mode: 'dispatch', harness: 'grok', model: 'composer-2.5' },
    },
  });
  const { code, polled } = await runWith(layout, settings, { native: null });
  assert.equal(code, CONFIG_REFUSAL);
  assert.equal(polled.value, false);
});

test('a resolved entry inside the project checkout exits 78 and does not poll', async (t) => {
  const layout = layoutFor(t);
  const entryPath = join(layout.workspace, 'bin', 'roundtable');
  mkdirSync(join(layout.workspace, 'bin'), { recursive: true });
  writeFileSync(entryPath, '#!/usr/bin/env node\n');
  layout.entryPath = entryPath;
  const { code, polled } = await runWith(layout, validSettings());
  assert.equal(code, CONFIG_REFUSAL);
  assert.equal(polled.value, false);
});

test('doctor pass enters the loop once and polls', async (t) => {
  const layout = layoutFor(t);
  const { code, polled } = await runWith(layout, validSettings());
  assert.equal(code, 0);
  assert.equal(polled.value, true);
});

test('doctor with dispatch grok roles never invokes the native runner', async (t) => {
  const layout = layoutFor(t);
  const settings = validSettings();
  let nativeCalled = false;
  const native = {
    run: async () => {
      nativeCalled = true;
      throw new Error('native stub must not run for dispatch roles');
    },
  };
  await doctor({
    workspace: layout.workspace,
    entryPath: layout.entryPath,
    settings,
    pathEntries: layout.pathEntries,
    native,
  });
  assert.equal(nativeCalled, false);
});

test('doctor refuses entries inside workspace when a segment contains ..', async (t) => {
  for (const relEntry of ['v1..v2/entry.mjs', '..entry/cli.mjs', 'v1..v2/roundtable']) {
    const layout = layoutFor(t);
    const entryPath = join(layout.workspace, relEntry);
    mkdirSync(join(entryPath, '..'), { recursive: true });
    writeFileSync(entryPath, '#!/usr/bin/env node\n');
    layout.entryPath = entryPath;
    const { code, polled } = await runWith(layout, validSettings());
    assert.equal(code, CONFIG_REFUSAL, `expected refusal for ${relEntry}`);
    assert.equal(polled.value, false, `must not poll for ${relEntry}`);
  }
});

test('doctor allows an entry outside workspace in a sibling directory containing ..', async (t) => {
  const layout = layoutFor(t);
  const sibling = `${layout.workspace}..sibling`;
  const entryPath = join(sibling, 'roundtable');
  mkdirSync(sibling, { recursive: true });
  writeFileSync(entryPath, '#!/usr/bin/env node\n');
  t.after(() => rmSync(sibling, { recursive: true, force: true }));
  layout.entryPath = entryPath;
  const { code, polled } = await runWith(layout, validSettings());
  assert.equal(code, 0);
  assert.equal(polled.value, true);
});

test('loadSettings, normalizeSettings, and doctor refuse non-object settings and missing sections', async (t) => {
  const invalidValues = [null, 'str', 42, true, []];
  for (const bad of invalidValues) {
    const layout = layoutFor(t);
    writeProjectSettings(layout.workspace, bad);
    await assert.rejects(
      () => loadSettings(layout.workspace),
      (err) => err instanceof ConfigRefusal && err.code === CONFIG_REFUSAL,
    );
    assert.throws(
      () => normalizeSettings(bad),
      (err) => err instanceof ConfigRefusal && err.code === CONFIG_REFUSAL,
    );
    const code = await runLoop({
      workspace: layout.workspace,
      entryPath: layout.entryPath,
      settings: bad,
      pathEntries: layout.pathEntries,
      polled: { value: false },
    });
    assert.equal(code, CONFIG_REFUSAL);
  }

  for (const section of ['e2e', 'merge', 'limits', 'roles']) {
    for (const badSection of [undefined, null, 'str', 42, []]) {
      const layout = layoutFor(t);
      const settings = validSettings();
      if (badSection === undefined) {
        delete settings[section];
      } else {
        settings[section] = badSection;
      }
      writeProjectSettings(layout.workspace, settings);
      await assert.rejects(
        () => loadSettings(layout.workspace),
        (err) => err instanceof ConfigRefusal && err.code === CONFIG_REFUSAL,
        `loadSettings ${section}=${JSON.stringify(badSection)}`,
      );
      const code = await runLoop({
        workspace: layout.workspace,
        entryPath: layout.entryPath,
        settings,
        pathEntries: layout.pathEntries,
        polled: { value: false },
      });
      assert.equal(code, CONFIG_REFUSAL, `runLoop ${section}=${JSON.stringify(badSection)}`);
    }
  }
});

test('doctor refuses non-finite, non-number, and out-of-range numeric limits', async (t) => {
  const cases = [
    ['usageCap', -1],
    ['usageCap', NaN],
    ['usageCap', Infinity],
    ['usageCap', -Infinity],
    ['usageCap', '100'],
    ['usageCap', ''],
    ['usageCap', true],
    ['usageCap', false],
    ['usageCap', null],
    ['usageCap', undefined],
    ['acceptanceRounds', 0],
    ['acceptanceRounds', NaN],
    ['acceptanceRounds', Infinity],
    ['acceptanceRounds', -Infinity],
    ['acceptanceRounds', undefined],
    ['acceptanceRounds', '3'],
    ['maxTurns', 0],
    ['maxTurns', NaN],
    ['maxTurns', Infinity],
    ['maxTurns', -Infinity],
    ['maxTurns', undefined],
    ['maxTurns', '8'],
    ['implementerAttempts', 0],
    ['implementerAttempts', -2],
    ['implementerAttempts', NaN],
    ['implementerAttempts', Infinity],
    ['implementerAttempts', -Infinity],
    ['implementerAttempts', '3'],
    ['usagePausePercent', 0],
    ['usagePausePercent', 100],
    ['usagePausePercent', NaN],
    ['usagePausePercent', Infinity],
    ['usagePausePercent', -Infinity],
    ['usagePausePercent', undefined],
    ['usagePausePercent', '90'],
  ];

  for (const [key, value] of cases) {
    const layout = layoutFor(t);
    const settings = validSettings();
    settings.limits[key] = value;
    const { code, polled } = await runWith(layout, settings);
    assert.equal(code, CONFIG_REFUSAL, `expected refusal for limits.${key}=${String(value)}`);
    assert.equal(polled.value, false, `must not poll for limits.${key}=${String(value)}`);
  }

  // Boundary valid case: usageCap === 0 is allowed
  const layout = layoutFor(t);
  const settings = validSettings();
  settings.limits.usageCap = 0;
  const { code, polled } = await runWith(layout, settings);
  assert.equal(code, 0);
  assert.equal(polled.value, true);
});

test('doctor refuses unknown role modes', async (t) => {
  for (const mode of ['invalid', '', undefined, null, 123]) {
    const layout = layoutFor(t);
    const settings = validSettings({
      roles: {
        implementer: { mode, harness: 'grok', model: 'composer-2.5' },
        reviewer: { mode: 'dispatch', harness: 'grok', model: 'composer-2.5' },
        fixer: { mode: 'dispatch', harness: 'grok', model: 'composer-2.5' },
      },
    });
    const { code, polled } = await runWith(layout, settings);
    assert.equal(code, CONFIG_REFUSAL, `expected refusal for role mode=${String(mode)}`);
    assert.equal(polled.value, false, `must not poll for role mode=${String(mode)}`);
  }
});

test('normalizeSettings defaults blank-only or non-array merge.silentPaths to docs/**', () => {
  for (const silentPaths of [undefined, null, 'docs/**', 123, {}, [], ['', '   '], [42, '']]) {
    const settings = validSettings({
      merge: { autoPaths: [], testGlobs: ['test/**'], safetyPaths: [], requiredChecks: ['check'], silentPaths },
    });
    const normalized = normalizeSettings(settings);
    assert.deepEqual(normalized.merge.silentPaths, ['docs/**'], `silentPaths=${JSON.stringify(silentPaths)}`);
  }
  const mixed = validSettings({
    merge: {
      autoPaths: [],
      testGlobs: ['test/**'],
      safetyPaths: [],
      requiredChecks: ['check'],
      silentPaths: ['  ', 'README.md', 42, 'docs/**'],
    },
  });
  assert.deepEqual(normalizeSettings(mixed).merge.silentPaths, ['README.md', 'docs/**']);
});

test('doctor refuses non-array, blank, or non-string merge.requiredChecks and non-string e2e fields', async (t) => {
  for (const requiredChecks of ['check', 123, {}, ['', '   '], ['check', '   '], ['check', 42]]) {
    const layout = layoutFor(t);
    const settings = validSettings({
      merge: { autoPaths: [], testGlobs: ['test/**'], safetyPaths: [], requiredChecks },
    });
    const { code, polled } = await runWith(layout, settings);
    assert.equal(code, CONFIG_REFUSAL, `requiredChecks=${JSON.stringify(requiredChecks)}`);
    assert.equal(polled.value, false);
  }
  for (const badField of [123, {}, '   ']) {
    const layout = layoutFor(t);
    const settingsCmd = validSettings({ e2e: { command: badField, timeoutMs: 600000, checkName: 'e2e' } });
    assert.equal((await runWith(layout, settingsCmd)).code, CONFIG_REFUSAL);
    const settingsName = validSettings({ e2e: { command: 'echo ok', timeoutMs: 600000, checkName: badField } });
    assert.equal((await runWith(layout, settingsName)).code, CONFIG_REFUSAL);
  }
});

test('doctor refuses inherited, non-object, or non-string-model role entries', async (t) => {
  for (const badRole of [null, true, 'dispatch', 123, []]) {
    const layout = layoutFor(t);
    const settings = validSettings({
      roles: {
        implementer: badRole,
        reviewer: { mode: 'dispatch', harness: 'grok', model: 'composer-2.5' },
        fixer: { mode: 'dispatch', harness: 'grok', model: 'composer-2.5' },
      },
    });
    await assert.rejects(
      () =>
        doctor({
          workspace: layout.workspace,
          entryPath: layout.entryPath,
          settings,
          pathEntries: layout.pathEntries,
        }),
      (err) => err instanceof ConfigRefusal && err.code === CONFIG_REFUSAL,
      `badRole=${JSON.stringify(badRole)}`,
    );
  }

  const layout = layoutFor(t);
  const protoRoles = Object.create({
    implementer: { mode: 'dispatch', harness: 'grok', model: 'composer-2.5' },
  });
  protoRoles.reviewer = { mode: 'dispatch', harness: 'grok', model: 'composer-2.5' };
  protoRoles.fixer = { mode: 'dispatch', harness: 'grok', model: 'composer-2.5' };
  await assert.rejects(
    () =>
      doctor({
        workspace: layout.workspace,
        entryPath: layout.entryPath,
        settings: validSettings({ roles: protoRoles }),
        pathEntries: layout.pathEntries,
      }),
    (err) => err instanceof ConfigRefusal && err.code === CONFIG_REFUSAL,
  );

  await assert.rejects(
    () =>
      doctor({
        workspace: layout.workspace,
        entryPath: layout.entryPath,
        settings: validSettings({
          roles: {
            implementer: { mode: 'dispatch', harness: 'grok', model: 123 },
            reviewer: { mode: 'dispatch', harness: 'grok', model: 'composer-2.5' },
            fixer: { mode: 'dispatch', harness: 'grok', model: 'composer-2.5' },
          },
        }),
        pathEntries: layout.pathEntries,
      }),
    (err) => err instanceof ConfigRefusal && err.code === CONFIG_REFUSAL,
  );
});

test('doctor refuses blank or non-string entryPath and workspace', async (t) => {
  const layout = layoutFor(t);
  for (const badPath of ['', '   ', null, undefined, 123]) {
    await assert.rejects(
      () =>
        doctor({
          workspace: layout.workspace,
          entryPath: badPath,
          settings: validSettings(),
          pathEntries: layout.pathEntries,
        }),
      (err) => err instanceof ConfigRefusal && err.code === CONFIG_REFUSAL,
      `entryPath=${String(badPath)}`,
    );
    await assert.rejects(
      () =>
        doctor({
          workspace: badPath,
          entryPath: layout.entryPath,
          settings: validSettings(),
          pathEntries: layout.pathEntries,
        }),
      (err) => err instanceof ConfigRefusal && err.code === CONFIG_REFUSAL,
      `workspace=${String(badPath)}`,
    );
  }
});

test('loadSettings refuses non-string, blank, and NUL workspaces', async () => {
  for (const workspace of [null, undefined, 42, true, {}, [], '', '   ', '\t\n', 'ws\0path', '\0']) {
    await assert.rejects(
      () => loadSettings(workspace),
      (err) => err instanceof ConfigRefusal && err.code === CONFIG_REFUSAL && !(err instanceof TypeError),
      `workspace=${typeof workspace === 'string' ? JSON.stringify(workspace) : String(workspace)}`,
    );
  }
});

test('normalizeSettings rejects non-plain settings and sections and drops NUL silentPaths', () => {
  for (const bad of [new Date(), /re/, new Map(), new Set(), Object.create({ e2e: {} }), new (class Box {})()]) {
    assert.throws(
      () => normalizeSettings(bad),
      (err) => err instanceof ConfigRefusal && err.message === 'invalid .solosteward/settings.json',
      `settings=${Object.prototype.toString.call(bad)}`,
    );
  }

  for (const badSection of [new Date(), /re/, new Map(), new Set(), Object.create({ command: 'echo ok' })]) {
    for (const section of ['e2e', 'merge', 'limits', 'roles']) {
      const settings = validSettings();
      settings[section] = badSection;
      assert.throws(
        () => normalizeSettings(settings),
        (err) => err instanceof ConfigRefusal && err.message === `missing or invalid settings.${section}`,
        `${section}=${Object.prototype.toString.call(badSection)}`,
      );
    }
  }

  const nullProtoSection = validSettings();
  nullProtoSection.limits = Object.create(null);
  nullProtoSection.limits.usageCap = 1;
  assert.equal(normalizeSettings(nullProtoSection).limits.usageCap, 1);

  const nulOnly = validSettings({
    merge: {
      autoPaths: [],
      testGlobs: ['test/**'],
      safetyPaths: [],
      requiredChecks: ['check'],
      silentPaths: ['docs\0/**', '\0', 'a\0b'],
    },
  });
  assert.deepEqual(normalizeSettings(nulOnly).merge.silentPaths, ['docs/**']);

  const mixedNul = validSettings({
    merge: {
      autoPaths: [],
      testGlobs: ['test/**'],
      safetyPaths: [],
      requiredChecks: ['check'],
      silentPaths: ['README.md', 'bad\0path', '   ', 'docs/**'],
    },
  });
  assert.deepEqual(normalizeSettings(mixedNul).merge.silentPaths, ['README.md', 'docs/**']);
});

test('doctor refuses null and non-plain deps, malformed heartbeat, realpathFn, and pathEntries', async (t) => {
  const layout = layoutFor(t);
  const base = {
    workspace: layout.workspace,
    entryPath: layout.entryPath,
    settings: validSettings(),
    pathEntries: layout.pathEntries,
  };

  for (const deps of [null, undefined, 'deps', 42, [], new Date(), new Map(), new Set(), Object.create({ ...base })]) {
    await assert.rejects(
      () => doctor(deps),
      (err) => err instanceof ConfigRefusal && err.message === 'invalid doctor deps' && !(err instanceof TypeError),
      `deps=${Object.prototype.toString.call(deps)}`,
    );
  }

  await doctor({
    ...base,
    settings: validSettings({ heartbeat: Object.create(null) }),
  });
  await doctor({
    ...base,
    settings: validSettings({ heartbeat: { issue: Number.MAX_SAFE_INTEGER } }),
  });

  for (const heartbeat of [null, 'beat', 1, [], new Date(), /re/, new Map(), new Set(), Object.create({ issue: 1 })]) {
    await assert.rejects(
      () => doctor({ ...base, settings: validSettings({ heartbeat }) }),
      (err) => err instanceof ConfigRefusal && err.message === 'invalid heartbeat',
      `heartbeat=${Object.prototype.toString.call(heartbeat)}`,
    );
  }

  for (const issue of [0, -1, 1.5, Number.NaN, Infinity, -Infinity, 2 ** 53, '1', true, null]) {
    await assert.rejects(
      () => doctor({ ...base, settings: validSettings({ heartbeat: { issue } }) }),
      (err) => err instanceof ConfigRefusal && err.message === 'invalid heartbeat.issue',
      `issue=${String(issue)}`,
    );
  }

  for (const realpathFn of [null, 1, 'fn', {}, new Date()]) {
    await assert.rejects(
      () => doctor({ ...base, realpathFn }),
      (err) => err instanceof ConfigRefusal && err.message === 'invalid realpathFn',
      `realpathFn=${Object.prototype.toString.call(realpathFn)}`,
    );
  }

  let sawRealpath = false;
  await doctor({
    ...base,
    realpathFn: async (p) => {
      sawRealpath = true;
      return p;
    },
  });
  assert.equal(sawRealpath, true);

  for (const pathEntries of [null, 'not-an-array', { 0: layout.pathEntries[0], length: 1 }, 1]) {
    await assert.rejects(
      () => doctor({ ...base, pathEntries }),
      (err) => err instanceof ConfigRefusal && err.message === 'invalid pathEntries',
      `pathEntries=${Object.prototype.toString.call(pathEntries)}`,
    );
  }
});

test('doctor refuses NUL entryPath and workspace and formats exotic role modes', async (t) => {
  const layout = layoutFor(t);
  const base = {
    workspace: layout.workspace,
    entryPath: layout.entryPath,
    settings: validSettings(),
    pathEntries: layout.pathEntries,
    polled: { value: false },
  };

  for (const entryPath of [`${layout.entryPath}\0`, 'bin\0roundtable', '\0']) {
    await assert.rejects(
      () => doctor({ ...base, entryPath }),
      (err) => err instanceof ConfigRefusal && err.message === 'unresolvable entry path' && !(err instanceof TypeError),
    );
    assert.equal(await runLoop({ ...base, entryPath }), CONFIG_REFUSAL);
  }
  for (const workspace of [`${layout.workspace}\0`, 'ws\0', '\0']) {
    await assert.rejects(
      () => doctor({ ...base, workspace }),
      (err) => err instanceof ConfigRefusal && err.message === 'unresolvable workspace' && !(err instanceof TypeError),
    );
    assert.equal(await runLoop({ ...base, workspace }), CONFIG_REFUSAL);
  }

  for (const mode of [Object.create(null), Symbol('dispatch'), Symbol()]) {
    const settings = validSettings({
      roles: {
        implementer: { mode, harness: 'grok', model: 'composer-2.5' },
        reviewer: { mode: 'dispatch', harness: 'grok', model: 'composer-2.5' },
        fixer: { mode: 'dispatch', harness: 'grok', model: 'composer-2.5' },
      },
    });
    await assert.rejects(
      () => doctor({ ...base, settings }),
      (err) =>
        err instanceof ConfigRefusal &&
        err.message.startsWith('unknown mode for role implementer: ') &&
        !(err instanceof TypeError),
      `mode=${Object.prototype.toString.call(mode)}`,
    );
    assert.equal(await runLoop({ ...base, settings }), CONFIG_REFUSAL);
  }
});

test('spawnChildEnv returns an empty object for null and non-object env', () => {
  for (const env of [null, 1, 'PATH=/bin', false, Symbol('env')]) {
    assert.deepEqual(spawnChildEnv(env), {}, `env=${String(env)}`);
  }
  const scrubbed = Object.create(null);
  scrubbed.PATH = '/usr/bin';
  scrubbed.GH_TOKEN = 'secret';
  assert.deepEqual(spawnChildEnv(scrubbed), { PATH: '/usr/bin' });
  assert.equal(spawnChildEnv().PATH, process.env.PATH);
});

test('executableOnPath returns false for non-array dirs and skips NUL dirs', async (t) => {
  const grokBin = installGrokOnPath();
  t.after(() => rmSync(grokBin, { recursive: true, force: true }));

  for (const dirs of [null, undefined, 'not-an-array', grokBin, { 0: grokBin, length: 1 }, 1]) {
    assert.equal(await executableOnPath('grok', dirs), false, `dirs=${Object.prototype.toString.call(dirs)}`);
  }
  assert.equal(await executableOnPath('grok', [`${grokBin}\0`, grokBin]), true);
  assert.equal(await executableOnPath('grok', ['\0', `${grokBin}\0bad`]), false);
});

test('executableOnPath returns false for directories and skips to later executable file', async (t) => {
  const dirOnly = mkdtempSync(join(tmpdir(), 'rt-path-dir-'));
  const grokDir = join(dirOnly, 'grok');
  mkdirSync(grokDir, { recursive: true });
  chmodSync(grokDir, 0o755);
  t.after(() => rmSync(dirOnly, { recursive: true, force: true }));

  assert.equal(await executableOnPath('grok', [dirOnly]), false);

  const grokBin = installGrokOnPath();
  t.after(() => rmSync(grokBin, { recursive: true, force: true }));
  assert.equal(await executableOnPath('grok', [dirOnly, grokBin]), true);

  const layout = layoutFor(t);
  layout.pathEntries = [dirOnly];
  const { code, polled } = await runWith(layout, validSettings());
  assert.equal(code, CONFIG_REFUSAL);
  assert.equal(polled.value, false);
});

function refusal(err) {
  return err instanceof ConfigRefusal && err.code === CONFIG_REFUSAL && !(err instanceof TypeError);
}

function throwingGet(value) {
  const record = {};
  for (const [key, thrown] of Object.entries(value)) {
    Object.defineProperty(record, key, {
      enumerable: true,
      configurable: true,
      get() {
        throw thrown;
      },
    });
  }
  return record;
}

function sparseArray(entries) {
  const array = [];
  for (const [index, value] of entries) array[index] = value;
  return array;
}

function inheritIndex(value, length) {
  const proto = Object.create(Array.prototype);
  Object.defineProperty(proto, '0', { value, enumerable: true, configurable: true });
  const array = [];
  Object.setPrototypeOf(array, proto);
  array.length = length;
  return array;
}

test('loadSettings refuses Symbol, Object.create(null), revoked proxies, and other non-paths', async () => {
  const { proxy, revoke } = Proxy.revocable({ workspace: '/tmp/ws' }, {});
  revoke();
  for (const workspace of [Symbol('ws'), Symbol(), Object.create(null), proxy, 1n, () => '/tmp', new String('/tmp')]) {
    await assert.rejects(() => loadSettings(workspace), refusal, `workspace=${typeof workspace}`);
  }
});

test('loadSettings reads a legacy settings file and normalizes silent paths', async (t) => {
  const layout = layoutFor(t);
  writeProjectSettings(layout.workspace, validSettings());
  const loaded = await loadSettings(layout.workspace);
  assert.equal(loaded.e2e.command, 'node scripts/run-tests.mjs');
  assert.deepEqual(loaded.merge.silentPaths, ['docs/**']);
  assert.equal(loaded.limits.implementerAttempts, 3);
});

test('normalizeSettings guards inherited, throwing, frozen, sparse, Symbol, and null-prototype inputs', () => {
  const { proxy, revoke } = Proxy.revocable({ e2e: {}, merge: {}, limits: {}, roles: {} }, {});
  revoke();
  for (const bad of [proxy, Symbol('settings'), Symbol()]) {
    assert.throws(() => normalizeSettings(bad), refusal);
  }
  assert.throws(
    () => normalizeSettings(Object.create(null)),
    (err) => refusal(err) && err.message === 'missing or invalid settings.e2e',
  );

  const inheritedSection = validSettings();
  delete inheritedSection.e2e;
  Object.setPrototypeOf(inheritedSection, Object.assign(Object.create(Object.prototype), {
    e2e: { command: 'echo ok', checkName: 'e2e' },
  }));
  assert.throws(
    () => normalizeSettings(inheritedSection),
    (err) => refusal(err) && err.message === 'invalid .solosteward/settings.json',
  );

  const inheritedSilent = validSettings();
  inheritedSilent.merge = Object.assign(Object.create({ silentPaths: ['LEAK'] }), {
    autoPaths: [],
    testGlobs: ['test/**'],
    safetyPaths: [],
    requiredChecks: ['check'],
  });
  assert.throws(
    () => normalizeSettings(inheritedSilent),
    (err) => refusal(err) && err.message === 'missing or invalid settings.merge',
  );

  for (const section of ['e2e', 'merge', 'limits', 'roles']) {
    const settings = validSettings();
    settings[section] = throwingGet({ command: new TypeError('boom') });
    Object.defineProperty(settings, section, {
      enumerable: true,
      configurable: true,
      get() {
        throw Symbol(section);
      },
    });
    assert.throws(
      () => normalizeSettings(settings),
      (err) => refusal(err) && err.message === `missing or invalid settings.${section}`,
      section,
    );
  }

  const throwingSilent = validSettings();
  Object.defineProperty(throwingSilent.merge, 'silentPaths', {
    enumerable: true,
    configurable: true,
    get() {
      throw new TypeError('silent');
    },
  });
  assert.throws(
    () => normalizeSettings(throwingSilent),
    (err) => refusal(err) && err.message === 'missing or invalid settings.merge',
  );

  const throwingAttempts = validSettings();
  Object.defineProperty(throwingAttempts.limits, 'implementerAttempts', {
    enumerable: true,
    configurable: true,
    get() {
      throw Object.create(null);
    },
  });
  assert.throws(
    () => normalizeSettings(throwingAttempts),
    (err) => refusal(err) && err.message === 'missing or invalid settings.limits',
  );

  const frozenMerge = validSettings();
  Object.freeze(frozenMerge.merge);
  assert.throws(() => normalizeSettings(frozenMerge), (err) => refusal(err) && err.message === 'missing or invalid settings.merge');

  const nonWritable = validSettings();
  Object.defineProperty(nonWritable.merge, 'silentPaths', {
    enumerable: true,
    configurable: true,
    writable: false,
    value: ['README.md'],
  });
  assert.throws(() => normalizeSettings(nonWritable), (err) => refusal(err) && err.message === 'missing or invalid settings.merge');

  const throwingSetter = validSettings();
  let current = ['README.md'];
  Object.defineProperty(throwingSetter.merge, 'silentPaths', {
    enumerable: true,
    configurable: true,
    get() {
      return current;
    },
    set() {
      throw new TypeError('nope');
    },
  });
  assert.throws(() => normalizeSettings(throwingSetter), (err) => refusal(err) && err.message === 'missing or invalid settings.merge');

  const frozenLimits = validSettings();
  Object.defineProperty(frozenLimits.limits, 'implementerAttempts', {
    enumerable: true,
    configurable: true,
    writable: false,
    value: undefined,
  });
  Object.freeze(frozenLimits.limits);
  assert.throws(() => normalizeSettings(frozenLimits), (err) => refusal(err) && err.message === 'missing or invalid settings.limits');

  const alreadySet = validSettings();
  alreadySet.limits.implementerAttempts = 4;
  Object.freeze(alreadySet.limits);
  assert.equal(normalizeSettings(alreadySet).limits.implementerAttempts, 4);

  const sparse = sparseArray([[2, 'README.md']]);
  const sparseSettings = validSettings({
    merge: {
      autoPaths: [],
      testGlobs: ['test/**'],
      safetyPaths: [],
      requiredChecks: ['check'],
      silentPaths: sparse,
    },
  });
  assert.deepEqual(normalizeSettings(sparseSettings).merge.silentPaths, ['README.md']);

  const inheritedElement = inheritIndex('LEAK', 2);
  inheritedElement[1] = 'KEEP.md';
  const inheritedSettings = validSettings({
    merge: {
      autoPaths: [],
      testGlobs: ['test/**'],
      safetyPaths: [],
      requiredChecks: ['check'],
      silentPaths: inheritedElement,
    },
  });
  assert.deepEqual(normalizeSettings(inheritedSettings).merge.silentPaths, ['KEEP.md']);

  const throwingElement = ['DROP.md', 'KEEP.md'];
  Object.defineProperty(throwingElement, '0', {
    enumerable: true,
    configurable: true,
    get() {
      throw Symbol('path');
    },
  });
  const throwingElementSettings = validSettings({
    merge: {
      autoPaths: [],
      testGlobs: ['test/**'],
      safetyPaths: [],
      requiredChecks: ['check'],
      silentPaths: throwingElement,
    },
  });
  assert.deepEqual(normalizeSettings(throwingElementSettings).merge.silentPaths, ['KEEP.md']);

  const hostileEntries = validSettings({
    merge: {
      autoPaths: [],
      testGlobs: ['test/**'],
      safetyPaths: [],
      requiredChecks: ['check'],
      silentPaths: [Symbol('docs'), Object.create(null), 'a\0b', '   ', 'NOTES.md'],
    },
  });
  assert.deepEqual(normalizeSettings(hostileEntries).merge.silentPaths, ['NOTES.md']);

  const nullProtoArray = ['NOTES.md'];
  Object.setPrototypeOf(nullProtoArray, null);
  const nullProtoSettings = validSettings({
    merge: {
      autoPaths: [],
      testGlobs: ['test/**'],
      safetyPaths: [],
      requiredChecks: ['check'],
      silentPaths: nullProtoArray,
    },
  });
  assert.deepEqual(normalizeSettings(nullProtoSettings).merge.silentPaths, ['NOTES.md']);

  const nullSettings = Object.create(null);
  nullSettings.e2e = { command: 'echo ok', checkName: 'e2e' };
  nullSettings.merge = Object.create(null);
  nullSettings.merge.requiredChecks = ['check'];
  nullSettings.limits = Object.create(null);
  nullSettings.limits.usageCap = 1;
  nullSettings.roles = Object.create(null);
  const normalized = normalizeSettings(nullSettings);
  assert.deepEqual(normalized.merge.silentPaths, ['docs/**']);
  assert.equal(normalized.limits.implementerAttempts, 3);
});

test('doctor guards malformed deps, sparse requiredChecks, hostile paths, and throwing accessors', async (t) => {
  const layout = layoutFor(t);
  const base = {
    workspace: layout.workspace,
    entryPath: layout.entryPath,
    settings: validSettings(),
    pathEntries: layout.pathEntries,
  };

  const { proxy, revoke } = Proxy.revocable({ ...base }, {});
  revoke();
  await assert.rejects(() => doctor(proxy), (err) => refusal(err) && err.message === 'invalid doctor deps');

  const throwingProto = new Proxy(base, {
    getPrototypeOf() {
      throw new TypeError('revoked-like');
    },
  });
  await assert.rejects(() => doctor(throwingProto), (err) => refusal(err) && err.message === 'invalid doctor deps');

  const throwingHas = new Proxy({ ...base }, {
    getOwnPropertyDescriptor() {
      throw new TypeError('has');
    },
  });
  await assert.rejects(() => doctor(throwingHas), refusal);

  const nullDeps = Object.create(null);
  nullDeps.workspace = layout.workspace;
  nullDeps.entryPath = layout.entryPath;
  nullDeps.settings = validSettings();
  nullDeps.pathEntries = layout.pathEntries;
  await doctor(nullDeps);

  const inheritedDeps = Object.create({
    workspace: layout.workspace,
    entryPath: layout.entryPath,
    settings: validSettings(),
    pathEntries: layout.pathEntries,
  });
  await assert.rejects(() => doctor(inheritedDeps), (err) => refusal(err) && err.message === 'invalid doctor deps');

  const originalUsage = Object.getOwnPropertyDescriptor(Object.prototype, 'usageCap');
  Object.defineProperty(Object.prototype, 'usageCap', { configurable: true, value: 10 });
  try {
    const settings = validSettings();
    delete settings.limits.usageCap;
    await assert.rejects(
      () => doctor({ ...base, settings }),
      (err) => refusal(err) && err.message === 'invalid usage cap',
    );
  } finally {
    if (originalUsage) Object.defineProperty(Object.prototype, 'usageCap', originalUsage);
    else delete Object.prototype.usageCap;
  }

  const throwingCommand = validSettings();
  Object.defineProperty(throwingCommand.e2e, 'command', {
    enumerable: true,
    configurable: true,
    get() {
      throw Symbol('command');
    },
  });
  await assert.rejects(
    () => doctor({ ...base, settings: throwingCommand }),
    (err) => refusal(err) && err.message === 'empty end-to-end command',
  );

  const throwingChecks = validSettings();
  Object.defineProperty(throwingChecks.merge, 'requiredChecks', {
    enumerable: true,
    configurable: true,
    get() {
      throw Object.create(null);
    },
  });
  await assert.rejects(
    () => doctor({ ...base, settings: throwingChecks }),
    (err) => refusal(err) && err.message === 'empty merge.requiredChecks',
  );

  const elementThrow = ['check'];
  Object.defineProperty(elementThrow, '0', {
    enumerable: true,
    configurable: true,
    get() {
      throw new TypeError('check');
    },
  });
  for (const requiredChecks of [
    [,],
    [,'check'],
    ['check', ,],
    elementThrow,
    [Symbol('check')],
    [Object.create(null)],
    ['check\0'],
    ['\0'],
    ['   '],
    sparseArray([[0, 'check'], [2, 'other']]),
  ]) {
    await assert.rejects(
      () => doctor({
        ...base,
        settings: validSettings({
          merge: { autoPaths: [], testGlobs: ['test/**'], safetyPaths: [], requiredChecks },
        }),
      }),
      (err) => refusal(err) && err.message === 'empty merge.requiredChecks',
      `requiredChecks length=${requiredChecks.length}`,
    );
  }

  const nullProtoChecks = ['check'];
  Object.setPrototypeOf(nullProtoChecks, null);
  await doctor({
    ...base,
    settings: validSettings({
      merge: { autoPaths: [], testGlobs: ['test/**'], safetyPaths: [], requiredChecks: nullProtoChecks },
    }),
  });

  const inheritedPath = inheritIndex(layout.pathEntries[0], 1);
  await assert.rejects(
    () => doctor({ ...base, pathEntries: inheritedPath }),
    (err) => refusal(err) && err.message === 'missing grok binary for dispatch role',
  );

  const throwingPath = [];
  Object.defineProperty(throwingPath, '0', {
    enumerable: true,
    configurable: true,
    get() {
      throw Symbol('dir');
    },
  });
  const { proxy: revokedEntries, revoke: revokeEntries } = Proxy.revocable([layout.pathEntries[0]], {});
  revokeEntries();
  for (const pathEntries of [throwingPath, revokedEntries, Symbol('path'), Object.create(null)]) {
    await assert.rejects(
      () => doctor({ ...base, pathEntries }),
      (err) => refusal(err) && err.message === 'invalid pathEntries',
    );
  }

  let calls = 0;
  await assert.rejects(
    () => doctor({
      ...base,
      entryPath: `${layout.entryPath}\0`,
      realpathFn: async (p) => {
        calls += 1;
        return p;
      },
    }),
    (err) => refusal(err) && err.message === 'unresolvable entry path',
  );
  assert.equal(calls, 0);

  for (const bad of [Symbol('p'), Object.create(null), '', '   ', 'a\0b', '\0', null, undefined, 1, new String(layout.entryPath)]) {
    await assert.rejects(
      () => doctor({
        ...base,
        realpathFn: async () => bad,
      }),
      (err) => refusal(err) && (err.message === 'unresolvable entry path' || err.message === 'unresolvable workspace'),
      `resolved=${Object.prototype.toString.call(bad)}`,
    );
  }
  await assert.rejects(
    () => doctor({
      ...base,
      realpathFn: async () => {
        throw Symbol('realpath');
      },
    }),
    (err) => refusal(err) && err.message === 'unresolvable entry path',
  );
  await assert.rejects(
    () => doctor({
      ...base,
      realpathFn: async (p) => (p === layout.entryPath ? layout.entryPath : Object.create(null)),
    }),
    (err) => refusal(err) && err.message === 'unresolvable workspace',
  );

  const throwingMode = validSettings();
  Object.defineProperty(throwingMode.roles.implementer, 'mode', {
    enumerable: true,
    configurable: true,
    get() {
      throw Symbol('mode');
    },
  });
  await assert.rejects(
    () => doctor({ ...base, settings: throwingMode }),
    (err) => refusal(err) && err.message === 'unknown mode for role implementer: [unknown]',
  );

  const inheritedRow = Object.create({ mode: 'dispatch', model: 'composer-2.5', harness: 'grok' });
  const inheritedMode = validSettings();
  inheritedMode.roles.implementer = inheritedRow;
  await assert.rejects(
    () => doctor({ ...base, settings: inheritedMode }),
    (err) => refusal(err) && err.message === 'missing role implementer',
  );

  const originalMode = Object.getOwnPropertyDescriptor(Object.prototype, 'mode');
  Object.defineProperty(Object.prototype, 'mode', { configurable: true, value: 'dispatch' });
  try {
    const settings = validSettings();
    settings.roles.implementer = { harness: 'grok', model: 'composer-2.5' };
    await assert.rejects(
      () => doctor({ ...base, settings }),
      (err) => refusal(err) && err.message === 'unknown mode for role implementer: undefined',
    );
  } finally {
    if (originalMode) Object.defineProperty(Object.prototype, 'mode', originalMode);
    else delete Object.prototype.mode;
  }

  const nullRow = Object.create(null);
  nullRow.mode = 'dispatch';
  nullRow.harness = 'grok';
  nullRow.model = 'composer-2.5';
  const nullRoles = validSettings();
  nullRoles.roles.implementer = nullRow;
  await doctor({ ...base, settings: nullRoles });

  const throwingIssue = validSettings({ heartbeat: {} });
  Object.defineProperty(throwingIssue.heartbeat, 'issue', {
    enumerable: true,
    configurable: true,
    get() {
      throw new TypeError('issue');
    },
  });
  await assert.rejects(
    () => doctor({ ...base, settings: throwingIssue }),
    (err) => refusal(err) && err.message === 'invalid heartbeat.issue',
  );
});

function layoutFor(t) {
  const workspace = mkdtempSync(join(tmpdir(), 'rt-ws-'));
  const install = mkdtempSync(join(tmpdir(), 'rt-pin-'));
  mkdirSync(join(install, 'bin'), { recursive: true });
  const entryPath = join(install, 'bin', 'roundtable');
  writeFileSync(entryPath, '#!/usr/bin/env node\n');
  const grokBin = installGrokOnPath();
  t.after(() => {
    rmSync(workspace, { recursive: true, force: true });
    rmSync(install, { recursive: true, force: true });
    rmSync(grokBin, { recursive: true, force: true });
  });
  return { workspace, entryPath, pathEntries: [grokBin] };
}