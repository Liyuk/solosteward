import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { autonomyTier, globMatches, loadAutonomy, mergeAutonomy } from '../../runtime/autonomy.ts';

const baseConfig = {
  kinds: ['merge', 'label', 'comment'],
  silentKinds: ['merge'],
  silentPaths: ['docs/**', 'test/**', 'README.md'],
  notifyTtlDays: 7,
  safetyApprover: 'decider',
};

const lowRiskMerge = (paths) => ({
  kind: 'merge',
  risk: 'risk:low',
  paths,
});

test('autonomyTier rejects traversal and absolute paths from auto-silent under silentPaths', () => {
  for (const badPath of [
    'docs/../runtime/cli.ts',
    'docs/../docs/a.md',
    '../docs/a.md',
    'docs/..',
    '/docs/a.md',
    '//server/docs/a.md',
    'C:/docs/a.md',
    'C:\\docs\\a.md',
    '',
    '.',
    './',
    '///',
    'docs/a.md\0',
  ]) {
    assert.equal(globMatches(badPath, 'docs/**'), false, `expected globMatches(${JSON.stringify(badPath)}, 'docs/**') to be false`);
    assert.equal(globMatches(badPath, '**'), false, `expected globMatches(${JSON.stringify(badPath)}, '**') to be false`);
    assert.deepEqual(autonomyTier(lowRiskMerge([badPath]), baseConfig), {
      tier: 'auto-notify',
      reasons: [],
    });
  }
});

test('autonomyTier and globMatches match normalized safe paths consistently', () => {
  for (const safePath of [
    'docs/a.md',
    './docs/a.md',
    'docs\\a.md',
    'docs\\sub\\a.md',
    'docs//sub/./a.md',
    'docs/..hidden/a.md',
  ]) {
    assert.equal(globMatches(safePath, 'docs/**'), true, `expected globMatches(${JSON.stringify(safePath)}, 'docs/**') to be true`);
    assert.deepEqual(autonomyTier(lowRiskMerge([safePath]), baseConfig), {
      tier: 'auto-silent',
      reasons: [],
    });
  }

  assert.equal(globMatches('./README.md', 'README.md'), true);
  assert.equal(globMatches('docs/a.md', './docs/**'), true);
  assert.equal(globMatches('docs/a.md', 'docs\\**'), true);
  assert.equal(globMatches('docs/a.md', '/docs/**'), false);
  assert.equal(globMatches('docs/a.md', '../docs/**'), false);
});

test('globMatches handles repeated ** segments in polynomial time without exponential backtracking', () => {
  const repeatedStars = `${Array(50).fill('**').join('/')}/target.md`;
  const deepPath = `${Array(40).fill('dir').join('/')}/other.md`;

  const start = performance.now();
  assert.equal(globMatches(deepPath, repeatedStars), false);
  assert.equal(globMatches(`${Array(40).fill('dir').join('/')}/target.md`, repeatedStars), true);

  const alternating = `${Array(30).fill('**/a').join('/')}/b`;
  const nonMatching = `${Array(35).fill('a').join('/')}/c`;
  assert.equal(globMatches(nonMatching, alternating), false);
  const elapsedMs = performance.now() - start;

  assert.ok(elapsedMs < 200, `expected polynomial glob matching, took ${elapsedMs.toFixed(1)}ms`);
  assert.equal(globMatches('docs/a.md', 'docs/**/a.md'), true);
  assert.equal(globMatches('docs/x/y/a.md', 'docs/**/a.md'), true);
  assert.equal(globMatches('docs/file.test.md', 'docs/file****.md'), true);
});

test('mergeAutonomy clones default list arrays when omitted from host', () => {
  const defaults = {
    kinds: ['merge', 'label'],
    silentKinds: ['merge'],
    silentPaths: ['docs/**'],
    notifyTtlDays: 7,
    safetyApprover: 'decider',
  };

  const { autonomy, ignored } = mergeAutonomy(defaults, {});
  assert.deepEqual(ignored, []);
  assert.notEqual(autonomy.kinds, defaults.kinds);
  assert.notEqual(autonomy.silentKinds, defaults.silentKinds);
  assert.notEqual(autonomy.silentPaths, defaults.silentPaths);

  autonomy.kinds.push('mutated');
  autonomy.silentKinds.push('mutated');
  autonomy.silentPaths.push('mutated/**');

  assert.deepEqual(defaults.kinds, ['merge', 'label']);
  assert.deepEqual(defaults.silentKinds, ['merge']);
  assert.deepEqual(defaults.silentPaths, ['docs/**']);
});

test('mergeAutonomy rejects non-object host inputs and deduplicates ignored list entries', () => {
  for (const invalidHost of [null, undefined, [], 'str', 42, true, new Date()]) {
    assert.throws(() => mergeAutonomy(baseConfig, invalidHost), /plain object/i);
  }

  const { autonomy, ignored } = mergeAutonomy(baseConfig, {
    kinds: ['merge', 'unknown-a', 'unknown-a', 'unknown-b', 'unknown-a'],
    silentPaths: ['docs/**', 'extra/**', 'extra/**'],
    extraKey: 123,
  });

  assert.deepEqual(autonomy.kinds, ['merge']);
  assert.deepEqual(autonomy.silentPaths, ['docs/**']);
  assert.deepEqual(ignored, [
    'kinds:unknown-a',
    'kinds:unknown-b',
    'silentPaths:extra/**',
    'extraKey',
  ]);
});

test('loadAutonomy rejects non-object defaults JSON and invalid defaults JSON', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'rtw-autonomy-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const missingHost = join(dir, 'missing-host.json');

  for (const raw of ['[]', 'null', '"string"', '123', 'true']) {
    const defaultsPath = join(dir, 'defaults.json');
    writeFileSync(defaultsPath, raw);
    await assert.rejects(
      () => loadAutonomy({ defaultsPath, hostPath: missingHost }),
      /JSON object/,
    );
  }

  const badJsonPath = join(dir, 'bad-defaults.json');
  writeFileSync(badJsonPath, '{not json');
  await assert.rejects(
    () => loadAutonomy({ defaultsPath: badJsonPath, hostPath: missingHost }),
    /not valid JSON/,
  );

  const validDefaultsPath = join(dir, 'valid-defaults.json');
  writeFileSync(validDefaultsPath, JSON.stringify(baseConfig));
  const loaded = await loadAutonomy({ defaultsPath: validDefaultsPath, hostPath: missingHost });
  assert.deepEqual(loaded.autonomy, baseConfig);
  assert.deepEqual(loaded.ignored, []);
});
