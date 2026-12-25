import test from 'node:test';
import assert from 'node:assert/strict';
import { ROLES } from '../../runtime/routing.ts';
import { FAMILY_MODEL, nativeSubagentSpec } from '../../runtime/claude-code-native.ts';
import { HARNESS_CONFIG, dispatchTarget, loadHarnessConfig, nativeLaunch, roleFamily, validateModes } from '../../runtime/harness-config.ts';

// Settings tables are validated in memory: the seams under test are validateModes, dispatchTarget and nativeLaunch.
const base = (roles = {}, mainSession = 'claude-code', extra = {}) => ({ version: 1, defaultMode: 'native', mainSession, roles, implementerRole: 'developer', deny: [], ...extra });
const CAPABLE = { nativeSubagents: true };
const NO_PATH = { PATH: '' };
const DESIGN = FAMILY_MODEL.design;
const EXEC = FAMILY_MODEL.execution;
const DESIGN_ROLES = ['chief', 'researcher'];

test('a native role on a Claude Code main session is launched as a subagent spec: role, model family, prompt', () => {
  const config = validateModes(base());
  assert.deepEqual(nativeLaunch({ config, role: 'chief', prompt: 'P', capability: CAPABLE }), { role: 'chief', model: DESIGN, prompt: 'P' });
  assert.deepEqual(nativeLaunch({ config, role: 'developer', prompt: 'Q', capability: CAPABLE }), { role: 'developer', model: EXEC, prompt: 'Q' });
});

test('default model families come from the settings table: chief and researcher on design, the other roles on execution', async () => {
  const config = validateModes({ ...await loadHarnessConfig(HARNESS_CONFIG), mainSession: 'claude-code' });
  assert.notEqual(DESIGN, EXEC);
  for (const role of ROLES) {
    const family = DESIGN_ROLES.includes(role) ? 'design' : 'execution';
    assert.equal(roleFamily(config, role).family, family, role);
    assert.equal(nativeLaunch({ config, role, prompt: 'P', capability: CAPABLE }).model, FAMILY_MODEL[family], role);
  }
});

test('an explicit model in a native row overrides the family default', () => {
  const config = validateModes(base({ developer: { mode: 'native', model: 'model-override' } }));
  assert.equal(nativeLaunch({ config, role: 'developer', prompt: 'P', capability: CAPABLE }).model, 'model-override');
  assert.equal(nativeLaunch({ config, role: 'chief', prompt: 'P', capability: CAPABLE }).model, DESIGN);
});

test('a family set in the table with an override changes the model for that role', () => {
  const config = validateModes(base({}, 'claude-code', { families: { developer: { family: 'design', override: 'owner: design escalation for one round' } } }));
  assert.equal(nativeLaunch({ config, role: 'developer', prompt: 'P', capability: CAPABLE }).model, DESIGN);
  assert.equal(nativeLaunch({ config, role: 'fixer', prompt: 'P', capability: CAPABLE }).model, EXEC);
});

test('a native row may override the model only under a Claude Code main session; it may never name a harness', () => {
  assert.throws(() => validateModes(base({ developer: { mode: 'native', model: '' } })), /native model must be a non-empty model family/);
  assert.throws(() => validateModes(base({ developer: { mode: 'native', harness: 'pi' } })), /is native and must not name a harness or model/);
  assert.throws(() => validateModes(base({ developer: { mode: 'native', model: 'model-exec' } }, 'host-agent')), /is native and must not name a harness or model/);
});

test('a dispatch role is refused by the native adapter and spawns nothing', () => {
  const config = validateModes(base({ developer: { mode: 'dispatch', harness: 'pi', family: 'haiku', model: 'model-dev' } }));
  assert.throws(() => nativeLaunch({ config, role: 'developer', prompt: 'P', capability: CAPABLE }), /role "developer" is dispatch/);
});

test('an undeclared dispatch is still a hard error: a native role cannot be dispatched, and no row can dispatch to Claude Code', () => {
  const config = validateModes(base());
  assert.throws(() => dispatchTarget(config, 'developer', {}, { env: NO_PATH }), /role "developer" is native/);
  assert.throws(() => validateModes(base({ developer: { mode: 'dispatch', harness: 'claude-code', model: 'model-exec' } })), /in-process claude-code; use mode native/);
});

test('missing native capability fails closed: an unreported or false capability, or a host without a native adapter', () => {
  const config = validateModes(base());
  assert.throws(() => nativeLaunch({ config, role: 'chief', prompt: 'P' }), /Claude Code reports no native subagent capability/);
  assert.throws(() => nativeLaunch({ config, role: 'chief', prompt: 'P', capability: { nativeSubagents: false } }), /Claude Code reports no native subagent capability/);
  const host = validateModes(base({}, 'host-agent'));
  assert.throws(() => nativeLaunch({ config: host, role: 'chief', prompt: 'P', capability: CAPABLE }), /main session "host-agent" has no native subagent adapter/);
});

test('a main session without native subagent capability still fails at config load', () => {
  assert.throws(() => validateModes({ ...base(), mainSession: 'pi' }), /mainSession "pi" has no native subagent capability/);
});

test('nativeSubagentSpec rejects null, undefined, array, and non-object rows with a descriptive Error', () => {
  for (const row of [null, undefined, [], 'native', 42, true]) {
    assert.throws(
      () => nativeSubagentSpec({ role: 'developer', row, family: 'execution', prompt: 'P', capability: CAPABLE }),
      (err) => err instanceof Error && !(err instanceof TypeError) && /invalid settings row/.test(err.message),
      `row=${JSON.stringify(row)}`,
    );
  }
});

test('nativeSubagentSpec validates role and prompt as non-blank strings and trims role', () => {
  const row = { mode: 'native' };
  for (const role of ['', '   ', '\t\n', null, undefined, 123]) {
    assert.throws(
      () => nativeSubagentSpec({ role, row, family: 'execution', prompt: 'P', capability: CAPABLE }),
      /role must be a non-blank string/,
      `role=${JSON.stringify(role)}`,
    );
  }
  for (const prompt of ['', '   ', '\t\n', null, undefined, 123]) {
    assert.throws(
      () => nativeSubagentSpec({ role: 'developer', row, family: 'execution', prompt, capability: CAPABLE }),
      /prompt must be a non-blank string/,
      `prompt=${JSON.stringify(prompt)}`,
    );
  }
  assert.deepEqual(
    nativeSubagentSpec({ role: '  developer  ', row, family: '  execution  ', prompt: '  P  ', capability: CAPABLE }),
    { role: 'developer', model: EXEC, prompt: '  P  ' },
  );
});

test('nativeSubagentSpec validates row.model when provided and trims it', () => {
  for (const model of ['', '   ', '\n', null, 123, {}]) {
    assert.throws(
      () => nativeSubagentSpec({ role: 'developer', row: { mode: 'native', model }, family: 'execution', prompt: 'P', capability: CAPABLE }),
      /model must be a non-blank string/,
      `model=${JSON.stringify(model)}`,
    );
  }
  assert.deepEqual(
    nativeSubagentSpec({ role: 'developer', row: { mode: 'native', model: '  custom-model  ' }, family: 'unknown', prompt: 'P', capability: CAPABLE }),
    { role: 'developer', model: 'custom-model', prompt: 'P' },
  );
});

test('nativeSubagentSpec guards FAMILY_MODEL lookup against prototype keys, blank families, and unknown families', () => {
  const row = { mode: 'native' };
  for (const family of ['toString', 'constructor', 'valueOf', '__proto__', 'hasOwnProperty', '', '   ', 'unknown', null, undefined]) {
    assert.throws(
      () => nativeSubagentSpec({ role: 'developer', row, family, prompt: 'P', capability: CAPABLE }),
      /unknown model family/,
      `family=${JSON.stringify(family)}`,
    );
  }
});

function safeLabel(value) {
  if (typeof value === 'string') return JSON.stringify(value).replaceAll('\\u0000', '\\0');
  if (typeof value === 'symbol') return Symbol.prototype.toString.call(value);
  if (value === null) return 'null';
  if (value === undefined) return 'undefined';
  if (typeof value === 'bigint' || typeof value === 'number' || typeof value === 'boolean') return String(value);
  if (typeof value === 'function') return '[function]';
  try {
    if (typeof value === 'object' && Object.getPrototypeOf(value) === null) return 'Object.create(null)';
    return Object.prototype.toString.call(value);
  } catch {
    return typeof value;
  }
}

function rejectsClean(fn, pattern) {
  assert.throws(fn, (err) => {
    assert.ok(err instanceof Error, 'expected Error');
    assert.equal(err instanceof TypeError, false, err.message);
    assert.equal(String(err.message).includes('Cannot convert a Symbol'), false, err.message);
    if (pattern) assert.match(err.message, pattern);
    return true;
  });
}

function throwing(key, thrown) {
  const spec = {
    role: 'developer',
    row: { mode: 'native' },
    family: 'execution',
    prompt: 'P',
    capability: { nativeSubagents: true },
  };
  Object.defineProperty(spec, key, {
    enumerable: true,
    get() { throw thrown; },
  });
  return spec;
}

test('FAMILY_MODEL is a frozen null-prototype map and ignores prototype keys', () => {
  assert.equal(Object.getPrototypeOf(FAMILY_MODEL), null);
  assert.equal(Object.isFrozen(FAMILY_MODEL), true);
  assert.equal(FAMILY_MODEL.design, 'sonnet');
  assert.equal(FAMILY_MODEL.execution, 'haiku');
  assert.deepEqual(Object.keys(FAMILY_MODEL).sort(), ['design', 'execution']);
  for (const key of ['toString', 'constructor', 'valueOf', '__proto__', 'hasOwnProperty', 'isPrototypeOf']) {
    assert.equal(Object.hasOwn(FAMILY_MODEL, key), false, key);
    assert.equal(key in FAMILY_MODEL, false, key);
    assert.equal(FAMILY_MODEL[key], undefined, key);
  }
  assert.equal(FAMILY_MODEL.toString, undefined);
  assert.throws(() => { FAMILY_MODEL.design = 'opus'; }, TypeError);
  assert.throws(() => { FAMILY_MODEL.extra = 'x'; }, TypeError);
  assert.equal(FAMILY_MODEL.design, 'sonnet');
});

test('nativeSubagentSpec rejects nullish, non-object, array, Symbol, and exotic specs without TypeError', () => {
  const badSpecs = [
    null,
    undefined,
    [],
    'spec',
    '',
    '   ',
    'bad\0spec',
    0,
    1,
    true,
    false,
    1n,
    Symbol('spec'),
    () => {},
    new Date(),
    new Map(),
    new Set(),
    Object.create({ role: 'developer' }),
  ];
  for (const spec of badSpecs) {
    rejectsClean(() => nativeSubagentSpec(spec), /plain object/);
  }
});

test('nativeSubagentSpec accepts a null-prototype spec, row, and capability with own fields', () => {
  const row = Object.assign(Object.create(null), { mode: 'native', model: '  from-null-proto  ' });
  const capability = Object.assign(Object.create(null), { nativeSubagents: true });
  const spec = Object.assign(Object.create(null), {
    role: '  developer  ',
    row,
    family: Symbol('ignored-when-model-set'),
    prompt: '  P  ',
    capability,
  });
  assert.deepEqual(nativeSubagentSpec(spec), { role: 'developer', model: 'from-null-proto', prompt: '  P  ' });
  const familySpec = Object.assign(Object.create(null), {
    role: 'developer',
    row: Object.assign(Object.create(null), { mode: 'native' }),
    family: '  execution  ',
    prompt: 'P',
    capability: Object.assign(Object.create(null), { nativeSubagents: true }),
  });
  assert.deepEqual(nativeSubagentSpec(familySpec), { role: 'developer', model: EXEC, prompt: 'P' });
});

test('nativeSubagentSpec rejects Symbol, NUL, blank, and non-string role, prompt, model, and family without TypeError', () => {
  const row = { mode: 'native' };
  const badStrings = [
    '',
    '   ',
    '\t\n',
    '\0',
    'bad\0value',
    '  bad\0  ',
    null,
    undefined,
    123,
    1n,
    true,
    Symbol('field'),
    Object.create(null),
    [],
    {},
  ];
  for (const role of badStrings) {
    rejectsClean(
      () => nativeSubagentSpec({ role, row, family: 'execution', prompt: 'P', capability: CAPABLE }),
      /role must be a non-blank string/,
    );
  }
  for (const prompt of badStrings) {
    rejectsClean(
      () => nativeSubagentSpec({ role: 'developer', row, family: 'execution', prompt, capability: CAPABLE }),
      /prompt must be a non-blank string/,
    );
  }
  for (const model of badStrings.filter((model) => model !== undefined)) {
    rejectsClean(
      () => nativeSubagentSpec({ role: 'developer', row: { mode: 'native', model }, family: 'execution', prompt: 'P', capability: CAPABLE }),
      /model must be a non-blank string/,
    );
  }
  assert.deepEqual(
    nativeSubagentSpec({ role: 'developer', row: { mode: 'native', model: undefined }, family: 'execution', prompt: 'P', capability: CAPABLE }),
    { role: 'developer', model: EXEC, prompt: 'P' },
  );
  for (const family of [...badStrings, 'toString', 'constructor', 'valueOf', '__proto__', 'hasOwnProperty', 'unknown']) {
    rejectsClean(
      () => nativeSubagentSpec({ role: 'developer', row, family, prompt: 'P', capability: CAPABLE }),
      /unknown model family/,
    );
  }
});

test('nativeSubagentSpec requires an own native mode and an own nativeSubagents capability', () => {
  const inheritedMode = Object.create({ mode: 'native' });
  rejectsClean(
    () => nativeSubagentSpec({ role: 'developer', row: inheritedMode, family: 'execution', prompt: 'P', capability: CAPABLE }),
    /invalid settings row/,
  );
  const nullRow = Object.create(null);
  rejectsClean(
    () => nativeSubagentSpec({ role: 'developer', row: nullRow, family: 'execution', prompt: 'P', capability: CAPABLE }),
    /is dispatch/,
  );
  const ownButNotNative = Object.assign(Object.create(null), { mode: 'dispatch' });
  rejectsClean(
    () => nativeSubagentSpec({ role: 'developer', row: ownButNotNative, family: 'execution', prompt: 'P', capability: CAPABLE }),
    /is dispatch/,
  );
  const symbolMode = Object.assign(Object.create(null), { mode: Symbol('native') });
  rejectsClean(
    () => nativeSubagentSpec({ role: 'developer', row: symbolMode, family: 'execution', prompt: 'P', capability: CAPABLE }),
    /is dispatch/,
  );
  for (const capability of [
    null,
    undefined,
    false,
    { nativeSubagents: false },
    { nativeSubagents: 'true' },
    { nativeSubagents: 1 },
    Object.create(null),
    Object.create({ nativeSubagents: true }),
    [],
    'capable',
    Symbol('capability'),
    new Date(),
  ]) {
    rejectsClean(
      () => nativeSubagentSpec({ role: 'developer', row: { mode: 'native' }, family: 'execution', prompt: 'P', capability }),
      /no native subagent capability/,
    );
  }
  const inheritedModel = Object.assign(Object.create({ model: 'inherited' }), { mode: 'native' });
  rejectsClean(
    () => nativeSubagentSpec({ role: 'developer', row: inheritedModel, family: 'execution', prompt: 'P', capability: CAPABLE }),
    /invalid settings row/,
  );
});

test('nativeSubagentSpec turns throwing getters and non-Error throws into Error', () => {
  for (const key of ['role', 'row', 'family', 'prompt', 'capability']) {
    for (const thrown of [new TypeError(`${key} getter`), Symbol(key), Object.create(null), 'boom', 12n]) {
      rejectsClean(() => nativeSubagentSpec(throwing(key, thrown)));
    }
  }
  for (const thrown of [new TypeError('mode getter'), Symbol('mode'), Object.create(null)]) {
    const row = {};
    Object.defineProperty(row, 'mode', { enumerable: true, get() { throw thrown; } });
    rejectsClean(
      () => nativeSubagentSpec({ role: 'developer', row, family: 'execution', prompt: 'P', capability: CAPABLE }),
      /is dispatch/,
    );
  }
  for (const thrown of [new TypeError('model getter'), Symbol('model'), Object.create(null)]) {
    const row = { mode: 'native' };
    Object.defineProperty(row, 'model', { enumerable: true, get() { throw thrown; } });
    rejectsClean(
      () => nativeSubagentSpec({ role: 'developer', row, family: 'execution', prompt: 'P', capability: CAPABLE }),
      /model must be a non-blank string/,
    );
  }
  const capability = { nativeSubagents: true };
  Object.defineProperty(capability, 'nativeSubagents', {
    enumerable: true,
    get() { throw Symbol('flag'); },
  });
  rejectsClean(
    () => nativeSubagentSpec({ role: 'developer', row: { mode: 'native' }, family: 'execution', prompt: 'P', capability }),
    /no native subagent capability/,
  );
});

test('nativeSubagentSpec does not stringify Symbol fields while reporting them', () => {
  const samples = [
    Symbol('spec'),
    { role: Symbol('role'), row: { mode: 'native' }, family: 'execution', prompt: 'P', capability: CAPABLE },
    { role: 'developer', row: { mode: 'native', model: Symbol('model') }, family: 'execution', prompt: 'P', capability: CAPABLE },
    { role: 'developer', row: { mode: 'native' }, family: Symbol('family'), prompt: 'P', capability: CAPABLE },
    { role: 'developer', row: { mode: 'native' }, family: 'execution', prompt: Symbol('prompt'), capability: CAPABLE },
    { role: 'developer', row: { mode: 'native' }, family: 'execution', prompt: 'P', capability: Symbol('capability') },
    { role: 'developer', row: Symbol('row'), family: 'execution', prompt: 'P', capability: CAPABLE },
  ];
  for (const sample of samples) {
    rejectsClean(() => nativeSubagentSpec(sample));
    assert.equal(safeLabel(sample).includes('Cannot convert a Symbol'), false);
  }
});
