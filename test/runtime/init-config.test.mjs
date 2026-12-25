import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  RUNTIME_DIR,
  checkConfigFiles,
  e2eTable,
  harnessTable,
  imTables,
  intakeTable,
  readJson,
  tightenAutonomy,
  validateE2e,
  validateIm,
  validateIntake,
  writeJson,
} from '../../runtime/init-config.ts';

const defaults = JSON.parse(readFileSync(new URL('../../runtime/defaults/autonomy.json', import.meta.url), 'utf8'));
const shipped = JSON.parse(readFileSync(new URL('../../runtime/harness.config.json', import.meta.url), 'utf8'));

test('the shipped runtime tables validate (read-only check of the tracked files)', async () => {
  const files = await checkConfigFiles({});
  assert.deepEqual(files.map((f) => f.file), ['runtime/harness.config.json', 'runtime/e2e.config.json', 'runtime/defaults/autonomy.json']);
  assert.ok(files.every((f) => f.ok), JSON.stringify(files));
});

test('a harness role may name an execution-tier model: the table validator accepts any non-empty model id', () => {
  const table = harnessTable(shipped, ['developer=dispatch:pi:tokenarmy/example-execution-model']);
  assert.deepEqual(table.roles.developer, { mode: 'dispatch', harness: 'pi', family: 'haiku', model: 'tokenarmy/example-execution-model' });
});

test('a role spec that dispatches to the in-process host or names an unknown mode is refused', () => {
  assert.throws(() => harnessTable(shipped, ['developer=dispatch:host-agent:m']), /host-agent/);
  assert.throws(() => harnessTable(shipped, ['developer=host']), /mode/);
});

test('an IM channel value that is not an environment variable name is refused without echoing it', () => {
  const current = { channels: {}, routes: {} };
  assert.throws(() => imTables(current, { channels: ['ops=webhook:https://hooks.example.invalid/x'], routes: [] }), (err) => {
    assert.match(err.message, /ops/);
    assert.doesNotMatch(err.message, /hooks\.example|https/);
    return true;
  });
  const ok = imTables(current, { channels: ['ops=telegram:TG_TOKEN_ENV:TG_CHAT_ENV'], routes: ['digest=ops'] });
  assert.deepEqual(ok.channels.ops, { type: 'telegram', tokenEnv: 'TG_TOKEN_ENV', chatEnv: 'TG_CHAT_ENV' });
});

test('tighten: lists intersect with the defaults, the TTL takes the minimum, loose values are listed as ignored', () => {
  const { host, ignored } = tightenAutonomy(defaults, {}, ['kinds=merge,deploy-prod', 'notifyTtlDays=30', 'safetyApprover=owner']);
  assert.deepEqual(host, { kinds: ['merge'], notifyTtlDays: 7, safetyApprover: 'owner' });
  assert.deepEqual(ignored, ['kinds:deploy-prod', 'notifyTtlDays: looser than current']);
});

test('a broken host override is reported under its label, without the file path', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'rtw-init-pure-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const host = join(dir, 'autonomy.json');
  writeFileSync(host, '{not json');
  const [result] = (await checkConfigFiles({ autonomyHost: host })).filter((f) => f.file === 'autonomy host override');
  assert.equal(result.ok, false);
  assert.doesNotMatch(result.message, new RegExp(dir.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
});

test('validateIntake rejects malformed configs and non-object source entries without throwing TypeError', () => {
  const assertValidationError = (fn, pattern) => {
    assert.throws(fn, (err) => {
      assert.equal(err instanceof Error, true);
      assert.equal(err instanceof TypeError, false, `expected descriptive Error, got TypeError: ${err.message}`);
      assert.match(err.message, pattern);
      return true;
    });
  };
  for (const bad of [null, undefined, 'str', 42, true, []]) {
    assertValidationError(() => validateIntake(bad), /plain object/);
  }
  assertValidationError(() => validateIntake({ sources: 'not-array' }), /sources must be an array/);
  const arrayWithProps = Object.assign([], { name: 'gh', module: './gh.mjs' });
  for (const badSource of [null, undefined, 'gh', 123, arrayWithProps, { name: 'gh' }, { module: './gh.mjs' }, { name: '   ', module: './gh.mjs' }, { name: 'gh', module: '  \t ' }]) {
    assertValidationError(() => validateIntake({ sources: [badSource] }), /each intake source needs a name and a module/);
  }
  const ok = validateIntake({ sources: [{ name: 'gh', module: './gh.mjs' }] });
  assert.deepEqual(ok, { sources: [{ name: 'gh', module: './gh.mjs' }] });
});

test('validateIm rejects malformed configs, channels, and routes without throwing TypeError', () => {
  const assertValidationError = (fn, pattern) => {
    assert.throws(fn, (err) => {
      assert.equal(err instanceof Error, true);
      assert.equal(err instanceof TypeError, false, `expected descriptive Error, got TypeError: ${err.message}`);
      assert.match(err.message, pattern);
      return true;
    });
  };
  for (const bad of [null, undefined, 'str', 42, true, []]) {
    assertValidationError(() => validateIm(bad), /plain object/);
  }
  for (const badChannels of [null, 'str', 42, true, []]) {
    assertValidationError(() => validateIm({ channels: badChannels }), /IM channels must be a plain object/);
  }
  for (const badEntry of [null, undefined, 'webhook', 42, []]) {
    assertValidationError(() => validateIm({ channels: { ops: badEntry } }), /IM channel ops must be a plain object/);
  }
  for (const badName of ['', '   ', '\t\n']) {
    assertValidationError(() => validateIm({ channels: { [badName]: { type: 'webhook', urlEnv: 'OPS_URL' } } }), /IM channel name must be a non-empty string/);
  }
  for (const badRoutes of [null, 'str', 42, true, []]) {
    assertValidationError(() => validateIm({ channels: {}, routes: badRoutes }), /IM routes must be a plain object/);
  }
  assertValidationError(() => validateIm({ channels: {}, routes: { digest: 'ops' } }), /IM route digest must be an array/);
  const nullProtoChannels = Object.create(null);
  nullProtoChannels.ops = { type: 'webhook', urlEnv: 'OPS_URL' };
  const nullProtoRoutes = Object.create(null);
  nullProtoRoutes.digest = ['ops'];
  assert.doesNotThrow(() => validateIm({ channels: nullProtoChannels, routes: nullProtoRoutes }));
});

test('validateE2e rejects malformed configs and unsafe or non-positive timeoutMs', () => {
  const assertValidationError = (fn, pattern) => {
    assert.throws(fn, (err) => {
      assert.equal(err instanceof Error, true);
      assert.equal(err instanceof TypeError, false, `expected descriptive Error, got TypeError: ${err.message}`);
      assert.match(err.message, pattern);
      return true;
    });
  };
  for (const bad of [null, undefined, 'str', 42, true, []]) {
    assertValidationError(() => validateE2e(bad), /e2e config must be a plain object/);
  }
  for (const badE2e of [null, undefined, 'str', 42, true, []]) {
    assertValidationError(() => validateE2e({ e2e: badE2e }), /e2e must be a plain object/);
  }
  for (const badTimeout of [Number.MAX_SAFE_INTEGER + 1, 1e20, Infinity, -Infinity, NaN, 0, -1, 1.5, '100', null]) {
    assertValidationError(() => validateE2e({ e2e: { command: null, timeoutMs: badTimeout } }), /safe integer/);
  }
  assertValidationError(() => validateE2e({ e2e: { command: '   ', timeoutMs: 1000 } }), /e2e\.command/);
  const ok = validateE2e({ e2e: { command: 'npm test', timeoutMs: 60000 } });
  assert.deepEqual(ok, { e2e: { command: 'npm test', timeoutMs: 60000 } });
});

test('prototype keys are rejected in harnessTable, imTables, and tightenAutonomy', () => {
  const forbidden = ['__proto__', 'constructor', 'prototype', 'toString'];
  const emptyIm = { channels: {}, routes: {} };
  for (const key of forbidden) {
    assert.throws(() => harnessTable(shipped, [`${key}=native`]), /invalid role key/);
    assert.throws(() => imTables(emptyIm, { channels: [`${key}=webhook:OPS_URL`] }), /invalid IM channel key/);
    assert.throws(() => imTables(emptyIm, { routes: [`${key}=ops`] }), /invalid IM route key/);
    assert.throws(() => tightenAutonomy(defaults, {}, [`${key}=value`]), /invalid autonomy key/);
  }
  assert.equal(({}).polluted, undefined);
});

test('tightenAutonomy rejects unknown keys and blank, whitespace, or non-finite numeric values', () => {
  assert.throws(() => tightenAutonomy(defaults, {}, ['unknownKey=foo']), /unknown autonomy key/);
  for (const bad of ['', '   ', 'abc', 'NaN', 'Infinity', '-Infinity']) {
    assert.throws(() => tightenAutonomy(defaults, {}, [`notifyTtlDays=${bad}`]), /finite number/);
  }
  assert.throws(() => tightenAutonomy(defaults, {}, ['notifyTtlDays=-1']), /number >= 0/);
  const { host, ignored } = tightenAutonomy(defaults, {}, ['notifyTtlDays=0']);
  assert.deepEqual(host, { notifyTtlDays: 0 });
  assert.deepEqual(ignored, []);
});

test('writeJson rejects non-serializable values, writes atomically, and cleans up temp files on failure', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'rtw-init-write-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const target = join(dir, 'nested', 'cfg.json');

  for (const bad of [undefined, () => {}, Symbol('x')]) {
    await assert.rejects(() => writeJson(target, bad), /non-JSON-serializable/);
  }
  assert.deepEqual(readdirSync(dir), []);

  assert.equal(await writeJson(target, { ok: true }), 'written');
  assert.equal(readFileSync(target, 'utf8'), '{\n  "ok": true\n}\n');
  assert.equal(await writeJson(target, { ok: true }), 'unchanged');
  assert.deepEqual(readdirSync(join(dir, 'nested')), ['cfg.json']);

  const dirTarget = join(dir, 'already-a-dir');
  mkdirSync(dirTarget);
  await assert.rejects(() => writeJson(dirTarget, { ok: true }));
  assert.deepEqual(readdirSync(dir), ['already-a-dir', 'nested']);
});

test('intakeTable guards table shape and rejects blank or whitespace-only specs', () => {
  const assertDescriptive = (fn, pattern) => {
    assert.throws(fn, (err) => {
      assert.equal(err instanceof Error, true);
      assert.equal(err instanceof TypeError, false, `expected descriptive Error, got TypeError: ${err.message}`);
      assert.match(err.message, pattern);
      return true;
    });
  };
  for (const bad of [null, undefined, 'str', 42, true, []]) {
    assertDescriptive(() => intakeTable(bad, ['gh=./gh.mjs']), /plain object/);
  }
  for (const badSources of [null, undefined, 'str', 42, {}]) {
    assertDescriptive(() => intakeTable({ sources: badSources }, ['gh=./gh.mjs']), /sources must be an array/);
  }
  for (const badSpec of ['=./gh.mjs', '   =./gh.mjs', 'gh=', 'gh=   ', '  =  ']) {
    assertDescriptive(() => intakeTable({ sources: [] }, [badSpec]), /intake source must be name=module/);
  }
  assert.deepEqual(intakeTable({ sources: [] }, ['gh=./gh.mjs']), { sources: [{ name: 'gh', module: './gh.mjs' }] });
});

test('harnessTable, imTables, and e2eTable fail closed on non-plain-object tables and nested containers', () => {
  const assertDescriptive = (fn, pattern) => {
    assert.throws(fn, (err) => {
      assert.equal(err instanceof Error, true);
      assert.equal(err instanceof TypeError, false, `expected descriptive Error, got TypeError: ${err.message}`);
      assert.match(err.message, pattern);
      return true;
    });
  };
  const nonPlain = [null, undefined, 'str', 42, true, []];
  const nonPlainDefined = [null, 'str', 42, true, []];

  for (const bad of nonPlain) {
    assertDescriptive(() => harnessTable(bad, []), /harness config must be a plain object/);
    assertDescriptive(() => imTables(bad, {}), /IM config must be a plain object/);
    assertDescriptive(() => e2eTable(bad, {}), /e2e config must be a plain object/);
  }
  for (const bad of nonPlainDefined) {
    assertDescriptive(() => harnessTable({ ...shipped, roles: bad }, []), /harness roles must be a plain object/);
    assertDescriptive(() => harnessTable({ ...shipped, families: bad }, []), /harness families must be a plain object/);
    assertDescriptive(() => imTables({ channels: bad, routes: {} }, {}), /IM channels must be a plain object/);
    assertDescriptive(() => imTables({ channels: {}, routes: bad }, {}), /IM routes must be a plain object/);
    assertDescriptive(() => e2eTable({ e2e: bad }, {}), /e2e must be a plain object/);
  }
});

test('imTables trims comma-separated route channel names and rejects blank entries', () => {
  const base = { channels: { ops: { type: 'webhook', urlEnv: 'OPS_URL' }, alerts: { type: 'webhook', urlEnv: 'ALERTS_URL' } }, routes: {} };
  const ok = imTables(base, { routes: ['digest= ops , alerts '] });
  assert.deepEqual(ok.routes.digest, ['ops', 'alerts']);

  for (const badRoute of ['digest=ops,,', 'digest=,ops', 'digest=ops,   ', 'digest=   ', 'digest=']) {
    assert.throws(() => imTables(base, { routes: [badRoute] }), /IM route must be subtype=channel/);
  }
});

test('tightenAutonomy rejects non-plain-object host and trims comma-separated list entries', () => {
  for (const bad of [null, undefined, 'str', 42, true, []]) {
    assert.throws(() => tightenAutonomy(defaults, bad, []), (err) => {
      assert.equal(err instanceof TypeError, false);
      assert.match(err.message, /autonomy host must be a plain object/);
      return true;
    });
  }
  const { host, ignored } = tightenAutonomy(defaults, {}, ['kinds= merge ,   , deploy-prod ']);
  assert.deepEqual(host, { kinds: ['merge'] });
  assert.deepEqual(ignored, ['kinds:deploy-prod']);
});

const assertDescriptive = (fn, pattern) => {
  assert.throws(fn, (err) => {
    assert.equal(err instanceof Error, true);
    assert.equal(err instanceof TypeError, false, `expected descriptive Error, got TypeError: ${err.message}`);
    assert.match(err.message, pattern);
    return true;
  });
};

test('readJson and writeJson reject non-string, blank, and NUL paths', async () => {
  for (const bad of [null, undefined, 42, true, {}, [], '', '   ', 'cfg\0.json', 'a\0b']) {
    await assert.rejects(() => readJson(bad, {}), (err) => {
      assert.equal(err instanceof TypeError, false);
      assert.match(err.message, /file must be a non-empty string without NUL/);
      return true;
    });
    await assert.rejects(() => writeJson(bad, { ok: true }), (err) => {
      assert.equal(err instanceof TypeError, false);
      assert.match(err.message, /file must be a non-empty string without NUL/);
      return true;
    });
  }
});

test('readJson guards non-object throws before reading .code and still honors ENOENT fallbacks', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'rtw-init-read-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const missing = join(dir, 'missing.json');
  const broken = join(dir, 'broken.json');
  writeFileSync(broken, '{');

  assert.deepEqual(await readJson(missing, { fallback: true }), { fallback: true });
  await assert.rejects(() => readJson(missing), (err) => err && err.code === 'ENOENT');
  await assert.rejects(() => readJson(broken), /not valid JSON/);

  const enoent = Object.assign(new Error('missing'), { code: 'ENOENT' });
  assert.deepEqual(await readJson('virtual.json', { ok: 1 }, async () => { throw enoent; }), { ok: 1 });
  assert.deepEqual(await readJson('virtual.json', { ok: 1 }, async () => { throw { code: 'ENOENT' }; }), { ok: 1 });

  for (const thrown of [null, undefined, 'boom', 1, Symbol('x')]) {
    await assert.rejects(() => readJson('virtual.json', { ok: 1 }, async () => { throw thrown; }), (err) => err === thrown);
  }
  await assert.rejects(() => readJson('virtual.json', undefined, 'not-a-reader'), /readJson reader must be a function/);
});

test('writeJson does not write literal undefined and rejects circular values without a TypeError', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'rtw-init-write-guard-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const target = join(dir, 'cfg.json');
  const circular = {};
  circular.self = circular;
  await assert.rejects(() => writeJson(target, circular), (err) => {
    assert.equal(err instanceof TypeError, false);
    assert.match(err.message, /non-JSON-serializable/);
    return true;
  });
  assert.equal(readdirSync(dir).length, 0);
});

test('harnessTable rejects non-string specs and blank role names, and ignores inherited family keys', () => {
  for (const bad of [null, undefined, 'developer=native', { 0: 'developer=native' }, [1], ['developer=native', null]]) {
    assertDescriptive(() => harnessTable(shipped, bad), /harness specs must be an array of strings/);
  }
  for (const bad of ['=native', '   =native', '\t=native']) {
    assertDescriptive(() => harnessTable(shipped, [bad]), /role spec must be role=/);
  }
  const families = Object.create(null);
  families.developer = { family: 'execution' };
  const table = harnessTable({ ...shipped, families }, ['developer=dispatch:pi:tokenarmy/example-execution-model']);
  assert.equal(table.roles.developer.family, 'haiku');
});

test('intakeTable rejects non-string specs and malformed existing source entries', () => {
  for (const bad of [null, 'gh=./gh.mjs', [1], ['gh=./gh.mjs', null]]) {
    assertDescriptive(() => intakeTable({ sources: [] }, bad), /intake specs must be an array of strings/);
  }
  for (const badSource of [null, 'gh', { name: '   ', module: './gh.mjs' }, { name: 'gh', module: 1 }]) {
    assertDescriptive(() => intakeTable({ sources: [badSource] }, []), /each intake source needs a name and a module/);
  }
});

test('imTables and validateIm reject bad options, non-string specs, and prototype keys without TypeError', () => {
  const base = { channels: {}, routes: {} };
  for (const bad of [null, 'opts', 1, []]) {
    assertDescriptive(() => imTables(base, bad), /IM options must be a plain object/);
  }
  assert.deepEqual(imTables(base), base);
  assert.deepEqual(imTables(base, undefined), base);
  for (const bad of [null, 'ops=webhook:OPS_URL', [1], ['ops=webhook:OPS_URL', null]]) {
    assertDescriptive(() => imTables(base, { channels: bad }), /IM channel specs must be an array of strings/);
    assertDescriptive(() => imTables(base, { routes: bad }), /IM route specs must be an array of strings/);
  }
  assertDescriptive(() => imTables(base, { channels: ['   =webhook:OPS_URL'] }), /IM channel must be name=/);
  assertDescriptive(() => imTables(base, { routes: ['   =ops'] }), /IM route must be subtype=channel/);
  for (const key of ['__proto__', 'constructor', 'prototype']) {
    assertDescriptive(() => validateIm({ channels: { [key]: { type: 'webhook', urlEnv: 'OPS_URL' } }, routes: {} }), /invalid IM channel key/);
    assertDescriptive(() => validateIm({ channels: {}, routes: { [key]: ['ops'] } }), /invalid IM route key/);
  }
  assertDescriptive(() => validateIm({ channels: {}, routes: { digest: ['', 'ops'] } }), /must be an array of channel names/);
  assertDescriptive(() => validateIm({ channels: {}, routes: { nope: ['ops'] } }), /unknown subtype/);
});

test('e2eTable rejects nullish and non-plain options', () => {
  const table = { e2e: { command: null, timeoutMs: 1000 } };
  for (const bad of [null, undefined, 'opts', 1, []]) {
    assertDescriptive(() => e2eTable(table, bad), /e2e options must be a plain object/);
  }
  assert.equal(e2eTable(table, {}).e2e.timeoutMs, 1000);
});

test('tightenAutonomy rejects non-plain defaults, non-string specs, and blank keys', () => {
  for (const bad of [null, undefined, 'defaults', 1, []]) {
    assertDescriptive(() => tightenAutonomy(bad, {}, []), /autonomy defaults must be a plain object/);
  }
  for (const bad of [null, 'notifyTtlDays=1', [1], ['notifyTtlDays=1', null]]) {
    assertDescriptive(() => tightenAutonomy(defaults, {}, bad), /autonomy specs must be an array of strings/);
  }
  for (const bad of ['=1', '   =1', '\t=1']) {
    assertDescriptive(() => tightenAutonomy(defaults, {}, [bad]), /invalid autonomy key/);
  }
  const inherited = Object.create({ notifyTtlDays: 1 });
  Object.assign(inherited, defaults);
  assertDescriptive(() => tightenAutonomy(inherited, {}, ['notifyTtlDays=1']), /autonomy defaults must be a plain object/);
});

test('checkConfigFiles defaults options, rejects bad paths, and formats non-Error throws', async () => {
  const files = await checkConfigFiles();
  assert.ok(files.every((f) => f.ok), JSON.stringify(files));

  for (const bad of [null, 'opts', 1, []]) {
    await assert.rejects(() => checkConfigFiles(bad), (err) => {
      assert.equal(err instanceof TypeError, false);
      assert.match(err.message, /config check options must be a plain object/);
      return true;
    });
  }
  await assert.rejects(() => checkConfigFiles({}, 'not-a-reader'), /config check reader must be a function/);

  for (const [key, sample] of [['runtimeDir', ''], ['workspace', '   '], ['autonomyHost', 'host\0.json'], ['runtimeDir', 1], ['workspace', null]]) {
    await assert.rejects(() => checkConfigFiles({ [key]: sample }), (err) => {
      assert.equal(err instanceof TypeError, false);
      assert.match(err.message, new RegExp(`${key} must be a non-empty string without NUL`));
      return true;
    });
  }

  const e2ePath = join(RUNTIME_DIR, 'e2e.config.json');
  const thrown = [`broken ${e2ePath}`, null, { message: e2ePath }, Symbol('boom')];
  for (const value of thrown) {
    const results = await checkConfigFiles({}, async () => { throw value; });
    const e2e = results.find((f) => f.file === 'runtime/e2e.config.json');
    assert.equal(e2e.ok, false);
    assert.equal(typeof e2e.message, 'string');
    assert.doesNotMatch(e2e.message, /\0/);
    if (typeof value === 'string') assert.equal(e2e.message, 'broken runtime/e2e.config.json');
    else assert.doesNotThrow(() => e2e.message.replaceAll('x', 'y'));
  }
});

const assertNotTypeError = (fn, pattern) => {
  assert.throws(fn, (err) => {
    assert.equal(err instanceof Error, true);
    assert.equal(err instanceof TypeError, false, `expected descriptive Error, got TypeError: ${err && err.message}`);
    if (pattern) assert.match(err.message, pattern);
    return true;
  });
};

const throwingGetter = (key, thrown) => {
  const obj = {};
  Object.defineProperty(obj, key, {
    enumerable: true,
    get() {
      throw thrown;
    },
  });
  return obj;
};

const withPrototype = (key, value, fn) => {
  Object.defineProperty(Object.prototype, key, { configurable: true, enumerable: true, value });
  try {
    return fn();
  } finally {
    delete Object.prototype[key];
  }
};

test('readJson and writeJson guard Symbol, Object.create(null), throwing code getters, and non-Error throws', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'rtw-init-guard-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const target = join(dir, 'cfg.json');

  for (const bad of [Symbol('file'), Object.create(null), 1n]) {
    await assert.rejects(() => readJson(bad, {}), (err) => {
      assert.equal(err instanceof TypeError, false);
      assert.match(err.message, /file must be a non-empty string without NUL/);
      return true;
    });
    await assert.rejects(() => writeJson(bad, { ok: true }), (err) => {
      assert.equal(err instanceof TypeError, false);
      assert.match(err.message, /file must be a non-empty string without NUL/);
      return true;
    });
  }

  const syntax = new SyntaxError('bad json');
  Object.defineProperty(syntax, 'message', {
    get() {
      throw Symbol('syntax');
    },
  });
  await assert.rejects(() => readJson('virtual.json', { ok: 1 }, async () => { throw syntax; }), (err) => {
    assert.equal(err instanceof TypeError, false);
    assert.match(err.message, /not valid JSON/);
    assert.doesNotMatch(err.message, /Symbol/);
    return true;
  });
  await assert.rejects(() => readJson('virtual.json', undefined, async () => Symbol('text')), /not valid JSON/);
  await assert.rejects(() => readJson('virtual.json', undefined, async () => Object.create(null)), /not valid JSON/);

  const throwingCode = new Error('disk');
  Object.defineProperty(throwingCode, 'code', {
    get() {
      throw new TypeError('code');
    },
  });
  await assert.rejects(() => readJson('virtual.json', { ok: 1 }, async () => { throw throwingCode; }), (err) => err === throwingCode);
  const symbolCode = {};
  Object.defineProperty(symbolCode, 'code', {
    get() {
      throw Symbol('code');
    },
  });
  await assert.rejects(() => readJson('virtual.json', { ok: 1 }, async () => { throw symbolCode; }), (err) => err === symbolCode);
  const nullProtoThrow = Object.create(null);
  await assert.rejects(() => readJson('virtual.json', { ok: 1 }, async () => { throw nullProtoThrow; }), (err) => err === nullProtoThrow);

  const toJson = { toJSON() { throw Object.create(null); } };
  await assert.rejects(() => writeJson(target, toJson), (err) => {
    assert.equal(err instanceof TypeError, false);
    assert.match(err.message, /non-JSON-serializable/);
    return true;
  });
  assert.equal(await writeJson(target, Object.create(null)), 'written');
  assert.equal(readFileSync(target, 'utf8'), '{}\n');
});

test('harnessTable guards throwing getters, sparse specs, Symbol, Object.create(null), and inherited families', () => {
  for (const thrown of [new TypeError('roles'), Symbol('roles'), Object.create(null)]) {
    assertNotTypeError(() => harnessTable(throwingGetter('roles', thrown), []), /harness roles must be a plain object/);
    assertNotTypeError(() => harnessTable(throwingGetter('families', thrown), []), /harness families must be a plain object/);
  }
  const sparse = [];
  sparse[2] = 'developer=native';
  const huge = [];
  huge[1_000_000_000] = 'developer=native';
  for (const bad of [sparse, huge, [Symbol('developer=native')], [Object.create(null)], ['developer=native', undefined]]) {
    assertNotTypeError(() => harnessTable(shipped, bad), /harness specs must be an array of strings/);
  }
  const element = ['developer=native'];
  Object.defineProperty(element, '0', { enumerable: true, get() { throw Symbol('spec'); } });
  assertNotTypeError(() => harnessTable(shipped, element), /harness specs must be an array of strings/);

  const inheritedFamily = {};
  Object.defineProperty(Object.prototype, 'family', { configurable: true, enumerable: true, value: 'design' });
  try {
    assertNotTypeError(() => harnessTable({ ...shipped, families: { developer: inheritedFamily } }, ['developer=dispatch:pi:m']), /family/);
  } finally {
    delete Object.prototype.family;
  }
  assert.equal(({}).developer, undefined);
  assert.equal(({}).family, undefined);
});

test('validateIntake and intakeTable guard throwing getters, sparse arrays, inherited fields, Symbol, and Object.create(null)', () => {
  for (const thrown of [new TypeError('sources'), Symbol('sources'), Object.create(null)]) {
    assertNotTypeError(() => validateIntake(throwingGetter('sources', thrown)), /sources must be an array/);
    assertNotTypeError(() => intakeTable(throwingGetter('sources', thrown), []), /sources must be an array/);
  }
  const sparse = [];
  sparse[2] = { name: 'gh', module: './gh.mjs' };
  assertNotTypeError(() => validateIntake({ sources: sparse }), /sources must be an array/);
  const badElement = [{}];
  Object.defineProperty(badElement, '0', { enumerable: true, get() { throw Symbol('source'); } });
  assertNotTypeError(() => validateIntake({ sources: badElement }), /sources must be an array/);

  withPrototype('name', 'gh', () => {
    withPrototype('module', './gh.mjs', () => {
      assertNotTypeError(() => validateIntake({ sources: [{}] }), /each intake source needs a name and a module/);
      assertNotTypeError(() => intakeTable({ sources: [{}] }, []), /each intake source needs a name and a module/);
    });
  });
  const symbolSource = { name: Symbol('gh'), module: './gh.mjs' };
  const nullName = { name: Object.create(null), module: './gh.mjs' };
  assertNotTypeError(() => validateIntake({ sources: [symbolSource] }), /each intake source needs a name and a module/);
  assertNotTypeError(() => validateIntake({ sources: [nullName] }), /each intake source needs a name and a module/);
  const nullSource = Object.create(null);
  nullSource.name = 'gh';
  nullSource.module = './gh.mjs';
  const accepted = validateIntake({ sources: [nullSource] }).sources[0];
  assert.equal(accepted.name, 'gh');
  assert.equal(accepted.module, './gh.mjs');

  const sparseSpecs = [];
  sparseSpecs[1] = 'gh=./gh.mjs';
  for (const bad of [sparseSpecs, [Symbol('gh=./gh.mjs')], [Object.create(null)]]) {
    assertNotTypeError(() => intakeTable({ sources: [] }, bad), /intake specs must be an array of strings/);
  }
  const throwingName = {};
  Object.defineProperty(throwingName, 'name', { enumerable: true, get() { throw Symbol('name'); } });
  Object.defineProperty(throwingName, 'module', { enumerable: true, value: './gh.mjs' });
  assertNotTypeError(() => intakeTable({ sources: [throwingName] }, []), /each intake source needs a name and a module/);
});

test('validateIm and imTables guard throwing getters, sparse specs, inherited fields, Symbol, and Object.create(null)', () => {
  const base = { channels: {}, routes: {} };
  for (const thrown of [new TypeError('channels'), Symbol('channels'), Object.create(null)]) {
    assertNotTypeError(() => validateIm(throwingGetter('channels', thrown)), /IM channels must be a plain object/);
    assertNotTypeError(() => validateIm(throwingGetter('routes', thrown)), /IM routes must be a plain object/);
    assertNotTypeError(() => imTables(throwingGetter('channels', thrown), {}), /IM channels must be a plain object/);
  }
  const throwingType = {};
  Object.defineProperty(throwingType, 'type', { enumerable: true, get() { throw Symbol('type'); } });
  Object.defineProperty(throwingType, 'urlEnv', { enumerable: true, value: 'OPS_URL' });
  assertNotTypeError(() => validateIm({ channels: { ops: throwingType }, routes: {} }), /unknown type/);
  const throwingEnv = { type: 'webhook' };
  Object.defineProperty(throwingEnv, 'urlEnv', { enumerable: true, get() { throw Object.create(null); } });
  assertNotTypeError(() => validateIm({ channels: { ops: throwingEnv }, routes: {} }), /urlEnv/);

  withPrototype('type', 'webhook', () => {
    withPrototype('urlEnv', 'OPS_URL', () => {
      assertNotTypeError(() => validateIm({ channels: { ops: {} }, routes: {} }), /unknown type/);
    });
  });

  const sparseNames = [];
  sparseNames[2] = 'ops';
  assertNotTypeError(() => validateIm({ channels: {}, routes: { digest: sparseNames } }), /must be an array of channel names/);
  const throwingName = ['ops'];
  Object.defineProperty(throwingName, '0', { enumerable: true, get() { throw Symbol('name'); } });
  assertNotTypeError(() => validateIm({ channels: {}, routes: { digest: throwingName } }), /must be an array of channel names/);

  const nullOpts = Object.create(null);
  assert.deepEqual(imTables(base, nullOpts), base);
  const sparseSpecs = [];
  sparseSpecs[1] = 'ops=webhook:OPS_URL';
  for (const bad of [sparseSpecs, [Symbol('ops=webhook:OPS_URL')], [Object.create(null)]]) {
    assertNotTypeError(() => imTables(base, { channels: bad }), /IM channel specs must be an array of strings/);
    assertNotTypeError(() => imTables(base, { routes: bad }), /IM route specs must be an array of strings/);
  }
  assertNotTypeError(() => imTables(base, throwingGetter('channels', Symbol('specs'))), /IM channel specs must be an array of strings/);
  assertNotTypeError(() => imTables(base, throwingGetter('routes', new TypeError('specs'))), /IM route specs must be an array of strings/);
  const nullChannel = Object.create(null);
  nullChannel.type = 'webhook';
  nullChannel.urlEnv = 'OPS_URL';
  const nullChannels = Object.create(null);
  nullChannels.ops = nullChannel;
  assert.doesNotThrow(() => validateIm({ channels: nullChannels, routes: {} }));
});

test('validateE2e and e2eTable guard throwing getters, inherited command/timeoutMs, Symbol, and Object.create(null)', () => {
  for (const thrown of [new TypeError('e2e'), Symbol('e2e'), Object.create(null)]) {
    assertNotTypeError(() => validateE2e(throwingGetter('e2e', thrown)), /e2e must be a plain object/);
    assertNotTypeError(() => e2eTable(throwingGetter('e2e', thrown), {}), /e2e must be a plain object/);
  }
  const throwingCommand = { timeoutMs: 1000 };
  Object.defineProperty(throwingCommand, 'command', { enumerable: true, get() { throw Symbol('command'); } });
  assertNotTypeError(() => validateE2e({ e2e: throwingCommand }), /e2e\.command/);
  const throwingTimeout = { command: null };
  Object.defineProperty(throwingTimeout, 'timeoutMs', { enumerable: true, get() { throw Object.create(null); } });
  assertNotTypeError(() => validateE2e({ e2e: throwingTimeout }), /safe integer/);
  assertNotTypeError(() => validateE2e({ e2e: { command: null, timeoutMs: Symbol('ms') } }), /safe integer/);
  assertNotTypeError(() => validateE2e({ e2e: { command: null, timeoutMs: Object.create(null) } }), /safe integer/);

  withPrototype('command', 'npm test', () => {
    withPrototype('timeoutMs', 1000, () => {
      assertNotTypeError(() => validateE2e({ e2e: {} }), /e2e\.command/);
    });
  });
  const opts = {};
  Object.defineProperty(opts, 'command', { enumerable: true, get() { throw new TypeError('command'); } });
  assertNotTypeError(() => e2eTable({ e2e: { command: null, timeoutMs: 1000 } }, opts), /e2e\.command/);

  const e2e = Object.create(null);
  e2e.command = null;
  e2e.timeoutMs = 1000;
  const config = Object.create(null);
  config.e2e = e2e;
  assert.equal(validateE2e(config).e2e.timeoutMs, 1000);
  assert.equal(e2eTable({ e2e: { command: 'npm test', timeoutMs: 1000 } }, Object.create(null)).e2e.command, 'npm test');
});

test('tightenAutonomy guards throwing getters, sparse specs, inherited keys, Symbol, and Object.create(null)', () => {
  for (const thrown of [new TypeError('defaults'), Symbol('host'), Object.create(null)]) {
    assertNotTypeError(() => tightenAutonomy(throwingGetter('kinds', thrown), {}, []), /plain object/);
  }
  const host = {};
  Object.defineProperty(host, 'extra', { enumerable: true, get() { throw Symbol('extra'); } });
  assertNotTypeError(() => tightenAutonomy(defaults, host, []), /autonomy host must be a plain object/);
  const sparse = [];
  sparse[2] = 'notifyTtlDays=1';
  const huge = [];
  huge[1_000_000_000] = 'notifyTtlDays=1';
  for (const bad of [sparse, huge, [Symbol('notifyTtlDays=1')], [Object.create(null)]]) {
    assertNotTypeError(() => tightenAutonomy(defaults, {}, bad), /autonomy specs must be an array of strings/);
  }
  withPrototype('extraAutonomy', 'inherited', () => {
    assertNotTypeError(() => tightenAutonomy(defaults, {}, ['extraAutonomy=1']), /unknown autonomy key/);
  });
  const throwingDefault = { ...defaults };
  Object.defineProperty(throwingDefault, 'notifyTtlDays', { enumerable: true, get() { throw Symbol('ttl'); } });
  assertNotTypeError(() => tightenAutonomy(throwingDefault, {}, ['notifyTtlDays=1']), /plain object/);
  const nullDefaults = Object.create(null);
  Object.assign(nullDefaults, defaults);
  const nullHost = Object.create(null);
  const tightened = tightenAutonomy(nullDefaults, nullHost, ['notifyTtlDays=1']);
  assert.equal(tightened.host.notifyTtlDays, 1);
  assert.equal(Object.getPrototypeOf(tightened.host), Object.prototype);
});

test('checkConfigFiles guards throwing getters, Symbol, Object.create(null), and throwing message catches without leaking paths', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'rtw-init-check-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  assert.ok((await checkConfigFiles(undefined)).every((file) => file.ok));
  assert.ok((await checkConfigFiles(Object.create(null))).every((file) => file.ok));

  for (const [key, thrown] of [['workspace', Symbol('ws')], ['runtimeDir', Object.create(null)], ['autonomyHost', new TypeError('host')]]) {
    await assert.rejects(() => checkConfigFiles(throwingGetter(key, thrown)), (err) => {
      assert.equal(err instanceof TypeError, false);
      assert.match(err.message, new RegExp(`${key} must be a non-empty string without NUL`));
      return true;
    });
    await assert.rejects(() => checkConfigFiles({ [key]: Symbol('path') }), (err) => {
      assert.equal(err instanceof TypeError, false);
      assert.match(err.message, new RegExp(`${key} must be a non-empty string without NUL`));
      assert.doesNotMatch(err.message, /Symbol/);
      return true;
    });
  }

  const e2ePath = join(RUNTIME_DIR, 'e2e.config.json');
  const throwingMessage = new Error('placeholder');
  Object.defineProperty(throwingMessage, 'message', {
    get() {
      throw Symbol(e2ePath);
    },
  });
  const results = await checkConfigFiles({}, async () => { throw throwingMessage; });
  const e2e = results.find((file) => file.file === 'runtime/e2e.config.json');
  assert.equal(e2e.ok, false);
  assert.equal(typeof e2e.message, 'string');
  assert.equal(e2e.message.includes(e2ePath), false);

  const host = join(dir, 'autonomy.json');
  writeFileSync(host, '{');
  const [hostResult] = (await checkConfigFiles({ autonomyHost: host })).filter((file) => file.file === 'autonomy host override');
  assert.equal(hostResult.ok, false);
  assert.equal(hostResult.message.includes(dir), false);
  assert.match(hostResult.message, /not valid JSON/);
});

