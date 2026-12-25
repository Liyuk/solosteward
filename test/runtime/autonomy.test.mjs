import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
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
  for (const invalidHost of [null, undefined, [], 'str', 42, true, new Date(), Symbol('host'), Object.create(Date.prototype)]) {
    assert.throws(() => mergeAutonomy(baseConfig, invalidHost), (err) => {
      assert.match(err.message, /plain object/i);
      assert.equal(err.message.includes('Symbol'), false);
      return true;
    });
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

test('mergeAutonomy validates defaults schema and names only the key on error', () => {
  for (const key of ['kinds', 'silentKinds', 'silentPaths']) {
    const missing = { ...baseConfig };
    delete missing[key];
    assert.throws(() => mergeAutonomy(missing, {}), (err) => {
      assert.match(err.message, new RegExp(`array of strings: ${key}$`));
      return true;
    });

    for (const invalidValue of [null, 'secret-val', 42, {}, [123], ['ok', 'secret-val', null]]) {
      const bad = { ...baseConfig, [key]: invalidValue };
      assert.throws(() => mergeAutonomy(bad, {}), (err) => {
        assert.match(err.message, new RegExp(`array of strings: ${key}$`));
        assert.doesNotMatch(err.message, /secret-val/);
        return true;
      });
    }
  }

  const missingTtl = { ...baseConfig };
  delete missingTtl.notifyTtlDays;
  assert.throws(() => mergeAutonomy(missingTtl, {}), /finite number >= 0: notifyTtlDays$/);

  for (const invalidTtl of [null, '7', NaN, Infinity, -Infinity, -1, -0.1, {}]) {
    assert.throws(
      () => mergeAutonomy({ ...baseConfig, notifyTtlDays: invalidTtl }, {}),
      /finite number >= 0: notifyTtlDays$/,
    );
  }

  const missingApprover = { ...baseConfig };
  delete missingApprover.safetyApprover;
  assert.throws(() => mergeAutonomy(missingApprover, {}), /non-empty string: safetyApprover$/);

  for (const invalidApprover of [null, 42, '', '   ', [], {}]) {
    assert.throws(
      () => mergeAutonomy({ ...baseConfig, safetyApprover: invalidApprover }, {}),
      /non-empty string: safetyApprover$/,
    );
  }
});

test('loadAutonomy rejects defaults JSON with invalid schema fields', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'rtw-autonomy-schema-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const missingHost = join(dir, 'missing-host.json');
  const invalidCases = [
    [{ ...baseConfig, kinds: undefined }, /array of strings: kinds$/],
    [{ ...baseConfig, silentKinds: 'merge' }, /array of strings: silentKinds$/],
    [{ ...baseConfig, silentPaths: ['docs/**', 99] }, /array of strings: silentPaths$/],
    [{ ...baseConfig, notifyTtlDays: -5 }, /finite number >= 0: notifyTtlDays$/],
    [{ ...baseConfig, safetyApprover: '' }, /non-empty string: safetyApprover$/],
  ];

  for (const [payload, pattern] of invalidCases) {
    const defaultsPath = join(dir, 'defaults.json');
    writeFileSync(defaultsPath, JSON.stringify(payload));
    await assert.rejects(
      () => loadAutonomy({ defaultsPath, hostPath: missingHost }),
      pattern,
    );
  }
});

test('autonomyTier fails closed on non-array labels', () => {
  for (const badLabels of [null, 'rt:tier-approve', 'other', 123, true, {}]) {
    assert.deepEqual(
      autonomyTier({ ...lowRiskMerge(['docs/a.md']), labels: badLabels }, baseConfig),
      { tier: 'approve-first', reasons: ['invalid-labels'] },
    );
  }

  assert.deepEqual(
    autonomyTier({ ...lowRiskMerge(['docs/a.md']), labels: undefined }, baseConfig),
    { tier: 'auto-silent', reasons: [] },
  );
  assert.deepEqual(
    autonomyTier({ ...lowRiskMerge(['docs/a.md']), labels: ['rt:tier-approve'] }, baseConfig),
    { tier: 'approve-first', reasons: ['owner-override'] },
  );
});

test('autonomyTier fails closed on non-object or array action and autonomy', () => {
  const validAction = lowRiskMerge(['docs/a.md']);
  for (const invalid of [null, undefined, 'merge', 42, true, false, Symbol('action'), () => {}, []] ) {
    assert.deepEqual(autonomyTier(invalid, baseConfig), {
      tier: 'approve-first',
      reasons: ['invalid-action'],
    });
    assert.deepEqual(autonomyTier(validAction, invalid), {
      tier: 'approve-first',
      reasons: ['invalid-autonomy'],
    });
  }

  assert.deepEqual(autonomyTier([], []), {
    tier: 'approve-first',
    reasons: ['invalid-action'],
  });
});

test('autonomyTier fails closed on missing, non-array, or non-string paths before safety classification', () => {
  for (const paths of [undefined, null, 'docs/a.md', 42, {}, new Set(['docs/a.md'])]) {
    assert.deepEqual(
      autonomyTier({ ...lowRiskMerge(['docs/a.md']), paths }, baseConfig),
      { tier: 'approve-first', reasons: ['invalid-paths'] },
    );
  }

  for (const badEntry of [null, undefined, 1, true, {}, ['docs/a.md'], Symbol('path')]) {
    assert.deepEqual(
      autonomyTier({
        kind: 'merge',
        risk: 'risk:low',
        labels: ['ss:tier-approve'],
        paths: ['runtime/goals.json', badEntry],
      }, baseConfig),
      { tier: 'approve-first', reasons: ['invalid-paths'] },
    );
  }

  assert.deepEqual(
    autonomyTier({ kind: 'merge', risk: 'risk:low' }, baseConfig),
    { tier: 'approve-first', reasons: ['invalid-paths'] },
  );
  assert.deepEqual(
    autonomyTier(lowRiskMerge([]), baseConfig),
    { tier: 'auto-notify', reasons: [] },
  );
});

test('autonomyTier treats ss:tier-approve as an owner override', () => {
  for (const labels of [
    ['ss:tier-approve'],
    ['other', 'ss:tier-approve'],
    ['rt:tier-approve', 'ss:tier-approve'],
  ]) {
    assert.deepEqual(
      autonomyTier({ ...lowRiskMerge(['docs/a.md']), labels }, baseConfig),
      { tier: 'approve-first', reasons: ['owner-override'] },
    );
  }

  assert.deepEqual(
    autonomyTier({ ...lowRiskMerge(['docs/a.md']), labels: ['ss:tier-approve '] }, baseConfig),
    { tier: 'auto-silent', reasons: [] },
  );
});

test('loadAutonomy tolerates omitted or nullish options and rejects malformed paths before filesystem access', async (t) => {
  const shippedDefaults = JSON.parse(readFileSync(fileURLToPath(new URL('../../runtime/defaults/autonomy.json', import.meta.url)), 'utf8'));
  for (const options of [undefined, null]) {
    const loaded = await loadAutonomy(options);
    assert.deepEqual(loaded.autonomy, shippedDefaults);
    assert.deepEqual(loaded.ignored, []);
  }

  const dir = mkdtempSync(join(tmpdir(), 'rtw-autonomy-paths-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const unread = join(dir, 'unread.json');
  const validDefaults = join(dir, 'defaults.json');
  writeFileSync(validDefaults, JSON.stringify(baseConfig));

  const omittedField = await loadAutonomy({ hostPath: join(dir, 'missing-host.json') });
  assert.deepEqual(omittedField.autonomy, shippedDefaults);
  const omittedHost = await loadAutonomy({ defaultsPath: validDefaults });
  assert.deepEqual(omittedHost.autonomy, baseConfig);
  assert.deepEqual(omittedHost.ignored, []);

  const cases = [
    [{ defaultsPath: '', hostPath: dir }, 'defaultsPath'],
    [{ defaultsPath: '   ', hostPath: dir }, 'defaultsPath'],
    [{ defaultsPath: 'bad\0path', hostPath: dir }, 'defaultsPath'],
    [{ defaultsPath: null, hostPath: dir }, 'defaultsPath'],
    [{ defaultsPath: 1, hostPath: dir }, 'defaultsPath'],
    [{ defaultsPath: true, hostPath: dir }, 'defaultsPath'],
    [{ defaultsPath: {}, hostPath: dir }, 'defaultsPath'],
    [{ defaultsPath: ['path'], hostPath: dir }, 'defaultsPath'],
    [{ defaultsPath: dir, hostPath: '' }, 'hostPath'],
    [{ defaultsPath: dir, hostPath: '\t' }, 'hostPath'],
    [{ defaultsPath: dir, hostPath: 'ok\0' }, 'hostPath'],
    [{ defaultsPath: dir, hostPath: null }, 'hostPath'],
    [{ defaultsPath: dir, hostPath: 42 }, 'hostPath'],
    [{ defaultsPath: unread, hostPath: false }, 'hostPath'],
    [{ defaultsPath: Symbol('defaults'), hostPath: dir }, 'defaultsPath'],
    [{ defaultsPath: dir, hostPath: Symbol('host') }, 'hostPath'],
  ];

  for (const [options, key] of cases) {
    await assert.rejects(() => loadAutonomy(options), (err) => {
      assert.ok(err instanceof TypeError);
      assert.match(err.message, new RegExp(`${key} must be a non-empty string$`));
      assert.equal(err.message.includes('\0'), false);
      assert.equal(existsSync(unread), false);
      return true;
    });
  }
});

test('autonomyTier fails closed when autonomy list fields are missing or non-arrays', () => {
  for (const badList of [undefined, null, 'merge', 42, {}]) {
    assert.deepEqual(
      autonomyTier(lowRiskMerge(['docs/a.md']), { ...baseConfig, kinds: badList }),
      { tier: 'approve-first', reasons: ['kind-not-allowed'] },
    );

    assert.deepEqual(
      autonomyTier(lowRiskMerge(['docs/a.md']), { ...baseConfig, silentKinds: badList }),
      { tier: 'approve-first', reasons: ['invalid-silent-kinds'] },
    );

    assert.deepEqual(
      autonomyTier(lowRiskMerge(['docs/a.md']), { ...baseConfig, silentPaths: badList }),
      { tier: 'approve-first', reasons: ['invalid-silent-paths'] },
    );
  }

  for (const key of ['kinds', 'silentKinds', 'silentPaths']) {
    const autonomy = { ...baseConfig };
    delete autonomy[key];
    const reasons = key === 'kinds'
      ? ['kind-not-allowed']
      : key === 'silentKinds'
        ? ['invalid-silent-kinds']
        : ['invalid-silent-paths'];
    assert.deepEqual(
      autonomyTier(lowRiskMerge(['docs/a.md']), autonomy),
      { tier: 'approve-first', reasons },
    );
  }

  // Omitted action.labels stays optional and must not fail closed.
  assert.deepEqual(
    autonomyTier(lowRiskMerge(['docs/a.md']), baseConfig),
    { tier: 'auto-silent', reasons: [] },
  );
});

const throwingToString = () => ({
  toString() { throw new TypeError('toString'); },
  valueOf() { throw new TypeError('valueOf'); },
});

function assertCleanError(err, pattern) {
  assert.ok(err instanceof Error);
  assert.equal(err instanceof TypeError && /Symbol|null|undefined/.test(err.message), false);
  assert.match(err.message, pattern);
  assert.equal(err.message.includes('\0'), false);
  assert.equal(err.message.includes('Symbol('), false);
  return true;
}

test('globMatches rejects blank, NUL, Symbol, and non-string inputs without throwing', () => {
  for (const bad of [null, undefined, '', '   ', '\t', '\n', '\0', 'docs/a.md\0', 'bad\0glob', 0, 1, true, false, Symbol('path'), Object.create(null), [], {}, new Date(), () => {}]) {
    assert.equal(globMatches(bad, 'docs/**'), false);
    assert.equal(globMatches('docs/a.md', bad), false);
    assert.equal(globMatches(bad, bad), false);
  }
  assert.equal(globMatches('   ', '**'), false);
  assert.equal(globMatches('docs/a.md', 'docs/**'), true);
});

test('mergeAutonomy accepts null-prototype config and rejects Symbol, NUL, and throwing getters cleanly', () => {
  const defaults = Object.assign(Object.create(null), baseConfig);
  const host = Object.assign(Object.create(null), {
    kinds: ['merge', 'extra-kind'],
    notifyTtlDays: 2,
    safetyApprover: 'owner',
    extra: Symbol('secret'),
  });
  const { autonomy, ignored } = mergeAutonomy(defaults, host);
  assert.deepEqual(autonomy.kinds, ['merge']);
  assert.equal(autonomy.notifyTtlDays, 2);
  assert.equal(autonomy.safetyApprover, 'owner');
  assert.deepEqual(ignored, ['kinds:extra-kind', 'extra']);
  assert.notEqual(autonomy.kinds, defaults.kinds);

  const inherited = Object.assign(Object.create({ leaked: true }), baseConfig);
  assert.throws(() => mergeAutonomy(inherited, {}), /Defaults autonomy config must be a plain object/);
  assert.throws(() => mergeAutonomy(baseConfig, inherited), /Host autonomy config must be a plain object/);
  assert.throws(() => mergeAutonomy(Symbol('defaults'), {}), (err) => assertCleanError(err, /plain object/));

  for (const key of ['kinds', 'silentKinds', 'silentPaths']) {
    assert.throws(
      () => mergeAutonomy({ ...baseConfig, [key]: ['ok', Symbol(key)] }, {}),
      (err) => assertCleanError(err, new RegExp(`array of strings: ${key}$`)),
    );
    assert.throws(
      () => mergeAutonomy(baseConfig, { [key]: [Symbol(key)] }),
      (err) => assertCleanError(err, new RegExp(`array of strings: ${key}$`)),
    );
  }

  for (const invalidTtl of [Symbol('ttl'), Number.NaN, Object.create(null)]) {
    assert.throws(
      () => mergeAutonomy({ ...baseConfig, notifyTtlDays: invalidTtl }, {}),
      (err) => assertCleanError(err, /finite number >= 0: notifyTtlDays$/),
    );
    assert.throws(
      () => mergeAutonomy(baseConfig, { notifyTtlDays: invalidTtl }),
      (err) => assertCleanError(err, /number >= 0: notifyTtlDays$/),
    );
  }

  for (const invalidApprover of [Symbol('approver'), 'bad\0approver', Object.create(null)]) {
    assert.throws(
      () => mergeAutonomy({ ...baseConfig, safetyApprover: invalidApprover }, {}),
      (err) => assertCleanError(err, /non-empty string: safetyApprover$/),
    );
  }
  assert.throws(
    () => mergeAutonomy(baseConfig, { safetyApprover: Symbol('owner') }),
    (err) => assertCleanError(err, /must be a string: safetyApprover$/),
  );
  assert.throws(
    () => mergeAutonomy(baseConfig, { safetyApprover: 'owner\0' }),
    (err) => assertCleanError(err, /must be a string: safetyApprover$/),
  );

  const throwingKinds = { ...baseConfig };
  Object.defineProperty(throwingKinds, 'kinds', { enumerable: true, get() { throw Symbol('kinds'); } });
  assert.throws(() => mergeAutonomy(throwingKinds, {}), (err) => assertCleanError(err, /array of strings: kinds$/));

  const throwingHost = {};
  Object.defineProperty(throwingHost, 'notifyTtlDays', { enumerable: true, get() { throw null; } });
  assert.throws(() => mergeAutonomy(baseConfig, throwingHost), (err) => assertCleanError(err, /number >= 0: notifyTtlDays$/));

  const throwingExtra = { ...baseConfig };
  Object.defineProperty(throwingExtra, 'leaked', { enumerable: true, get() { throw Symbol('leaked'); } });
  assert.throws(() => mergeAutonomy(throwingExtra, {}), (err) => assertCleanError(err, /plain object/));

  const holey = ['merge'];
  Object.defineProperty(holey, 0, { get() { throw Symbol('entry'); } });
  assert.throws(() => mergeAutonomy({ ...baseConfig, silentPaths: holey }, {}), (err) => assertCleanError(err, /array of strings: silentPaths$/));
});

test('loadAutonomy guards non-plain options, Symbol paths, null-prototype options, and non-Error throws', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'rtw-autonomy-malformed-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const defaultsPath = join(dir, 'defaults.json');
  const hostPath = join(dir, 'throw-host.json');
  const missingHost = join(dir, 'missing-host.json');
  writeFileSync(defaultsPath, JSON.stringify(baseConfig));

  let readerCalled = false;
  for (const bad of [1, 'opts', true, false, 0n, Symbol('opts'), [], () => {}, new Date(), new Map(), Object.create(Date.prototype)]) {
    await assert.rejects(() => loadAutonomy(bad, async () => { readerCalled = true; return ''; }), (err) => {
      assert.ok(err instanceof TypeError);
      assert.match(err.message, /autonomy options must be a plain object$/);
      assert.equal(err.message.includes('Symbol'), false);
      return true;
    });
  }
  assert.equal(readerCalled, false);

  for (const badReader of [1, 'read', Symbol('read'), [], {}]) {
    await assert.rejects(() => loadAutonomy({ defaultsPath, hostPath: missingHost }, badReader), (err) => {
      assert.ok(err instanceof TypeError);
      assert.match(err.message, /autonomy reader must be a function$/);
      assert.equal(err.message.includes('Symbol'), false);
      return true;
    });
  }

  const nullProto = Object.create(null);
  nullProto.defaultsPath = defaultsPath;
  nullProto.hostPath = missingHost;
  const loaded = await loadAutonomy(nullProto);
  assert.deepEqual(loaded.autonomy, baseConfig);
  assert.deepEqual(loaded.ignored, []);

  const unreadable = {};
  Object.defineProperty(unreadable, 'defaultsPath', { enumerable: true, get() { throw Symbol('path'); } });
  unreadable.hostPath = missingHost;
  await assert.rejects(() => loadAutonomy(unreadable), (err) => {
    assert.ok(err instanceof TypeError);
    assert.match(err.message, /defaultsPath must be a non-empty string$/);
    assert.equal(err.message.includes('Symbol'), false);
    assert.equal(existsSync(missingHost), false);
    return true;
  });

  const readDefaults = (path) => readFile(path, 'utf8');
  for (const thrown of [null, undefined, 'nope', 1, false, Symbol('boom'), Object.create(null)]) {
    await assert.rejects(
      () => loadAutonomy({ defaultsPath, hostPath }, async (path) => {
        if (path === hostPath) throw thrown;
        return readDefaults(path);
      }),
      (err) => {
        assert.equal(err, thrown);
        return true;
      },
    );
  }

  const codeGetter = new Error('disk');
  Object.defineProperty(codeGetter, 'code', { get() { throw new TypeError('code'); } });
  await assert.rejects(
    () => loadAutonomy({ defaultsPath, hostPath }, async (path) => {
      if (path === hostPath) throw codeGetter;
      return readDefaults(path);
    }),
    (err) => err === codeGetter,
  );

  const symbolCode = new Error('symbol-code');
  symbolCode.code = Symbol('ENOENT');
  await assert.rejects(
    () => loadAutonomy({ defaultsPath, hostPath }, async (path) => {
      if (path === hostPath) throw symbolCode;
      return readDefaults(path);
    }),
    (err) => err === symbolCode,
  );

  const nullProtoEnoent = Object.create(null);
  nullProtoEnoent.code = 'ENOENT';
  const fromNullProto = await loadAutonomy({ defaultsPath, hostPath }, async (path) => {
    if (path === hostPath) throw nullProtoEnoent;
    return readDefaults(path);
  });
  assert.deepEqual(fromNullProto.autonomy, baseConfig);
  assert.deepEqual(fromNullProto.ignored, []);

  await assert.rejects(
    () => loadAutonomy({ defaultsPath, hostPath }, async (path) => {
      if (path === hostPath) return Symbol('json');
      return readDefaults(path);
    }),
    (err) => assertCleanError(err, /Host autonomy file is not valid JSON/),
  );
  await assert.rejects(
    () => loadAutonomy({ defaultsPath, hostPath }, async () => Symbol('defaults')),
    (err) => assertCleanError(err, /Defaults autonomy file is not valid JSON/),
  );
});

test('autonomyTier preserves valid rules and fails closed on Symbol, non-plain, and bad list entries', () => {
  assert.deepEqual(
    autonomyTier({ kind: 'merge', category: 'scope', risk: 'risk:low', paths: ['docs/a.md'] }, baseConfig),
    { tier: 'approve-first', reasons: ['closed-category:scope'] },
  );
  assert.deepEqual(
    autonomyTier({ kind: 'merge', production: 'api', risk: 'risk:low', paths: ['docs/a.md'] }, baseConfig),
    { tier: 'approve-first', reasons: ['production:api'] },
  );
  assert.deepEqual(
    autonomyTier({ kind: 'merge', revert: false, risk: 'risk:low', paths: ['docs/a.md'] }, baseConfig),
    { tier: 'approve-first', reasons: ['irreversible'] },
  );
  assert.deepEqual(
    autonomyTier({ kind: 'merge', risk: 'risk:high', paths: ['docs/a.md'] }, baseConfig),
    { tier: 'approve-first', reasons: ['risk-high'] },
  );
  assert.deepEqual(
    autonomyTier({ kind: 'merge', paths: ['runtime/goals.json'] }, baseConfig),
    { tier: 'approve-first', reasons: ['safety-file:runtime/goals.json'], approver: 'decider' },
  );

  const action = Object.assign(Object.create(null), lowRiskMerge(['docs/a.md']));
  const autonomy = Object.assign(Object.create(null), baseConfig);
  assert.deepEqual(autonomyTier(action, autonomy), { tier: 'auto-silent', reasons: [] });

  class Action {}
  for (const invalid of [new Date(), new Map(), new Action(), Object.create(Date.prototype)]) {
    assert.deepEqual(autonomyTier(invalid, baseConfig), { tier: 'approve-first', reasons: ['invalid-action'] });
    assert.deepEqual(autonomyTier(lowRiskMerge(['docs/a.md']), invalid), { tier: 'approve-first', reasons: ['invalid-autonomy'] });
  }

  const symbol = Symbol('tier');
  const nasty = throwingToString();
  assert.deepEqual(
    autonomyTier({ ...lowRiskMerge(['docs/a.md']), kind: symbol }, baseConfig),
    { tier: 'approve-first', reasons: ['kind-not-allowed'] },
  );
  assert.deepEqual(
    autonomyTier({ ...lowRiskMerge(['docs/a.md']), category: symbol }, baseConfig),
    { tier: 'approve-first', reasons: ['invalid-category'] },
  );
  assert.deepEqual(
    autonomyTier({ ...lowRiskMerge(['docs/a.md']), category: nasty }, baseConfig),
    { tier: 'approve-first', reasons: ['invalid-category'] },
  );
  assert.deepEqual(
    autonomyTier({ ...lowRiskMerge(['docs/a.md']), production: symbol }, baseConfig),
    { tier: 'approve-first', reasons: ['invalid-production'] },
  );
  assert.deepEqual(
    autonomyTier({ ...lowRiskMerge(['docs/a.md']), production: nasty }, baseConfig),
    { tier: 'approve-first', reasons: ['invalid-production'] },
  );
  assert.deepEqual(
    autonomyTier({ ...lowRiskMerge(['docs/a.md']), risk: symbol }, baseConfig),
    { tier: 'approve-first', reasons: ['invalid-risk'] },
  );
  assert.doesNotThrow(() => JSON.stringify(autonomyTier({ ...lowRiskMerge(['docs/a.md']), production: symbol }, baseConfig)));

  const safety = autonomyTier(
    { kind: 'merge', paths: ['runtime/goals.json'] },
    { ...baseConfig, safetyApprover: symbol },
  );
  assert.deepEqual(safety, { tier: 'approve-first', reasons: ['safety-file:runtime/goals.json'] });
  assert.equal(Object.hasOwn(safety, 'approver'), false);
  assert.doesNotThrow(() => JSON.stringify(safety));

  assert.deepEqual(
    autonomyTier({ ...lowRiskMerge(['docs/a.md']), labels: [symbol, 'ss:tier-approve'] }, baseConfig),
    { tier: 'approve-first', reasons: ['invalid-labels'] },
  );
  assert.deepEqual(
    autonomyTier(lowRiskMerge(['docs/a.md']), { ...baseConfig, kinds: ['merge', symbol] }),
    { tier: 'approve-first', reasons: ['kind-not-allowed'] },
  );
  assert.deepEqual(
    autonomyTier(lowRiskMerge(['docs/a.md']), { ...baseConfig, silentKinds: ['merge', symbol] }),
    { tier: 'approve-first', reasons: ['invalid-silent-kinds'] },
  );
  assert.deepEqual(
    autonomyTier(lowRiskMerge(['docs/a.md']), { ...baseConfig, silentPaths: ['docs/**', symbol] }),
    { tier: 'approve-first', reasons: ['invalid-silent-paths'] },
  );

  const throwingPaths = ['docs/a.md'];
  Object.defineProperty(throwingPaths, 0, { get() { throw Symbol('path'); } });
  assert.deepEqual(
    autonomyTier({ kind: 'merge', risk: 'risk:low', paths: throwingPaths }, baseConfig),
    { tier: 'approve-first', reasons: ['invalid-paths'] },
  );

  const throwingLabels = ['ss:tier-approve'];
  Object.defineProperty(throwingLabels, 0, { get() { throw Symbol('label'); } });
  assert.deepEqual(
    autonomyTier({ ...lowRiskMerge(['docs/a.md']), labels: throwingLabels }, baseConfig),
    { tier: 'approve-first', reasons: ['invalid-labels'] },
  );
});
