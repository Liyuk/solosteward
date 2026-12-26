import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { ROLE_RESULT_CONTRACT as HARNESS_CONTRACT } from '../../runtime/harness.ts';
import { openInbox } from '../../runtime/inbox.ts';
import {
  CONFIG_REFUSAL,
  ROLE_PROMPTS,
  ROLE_RESULT_CONTRACT,
  roleResultContract,
  roleResultSchema,
  runLoop,
  selectClaimIssueNumber,
} from '../../runtime/pipeline.ts';

const repoRoot = fileURLToPath(new URL('../..', import.meta.url));

test('ROLE_RESULT_CONTRACT names every required key and every status/verdict enum value', () => {
  const schema = roleResultSchema();
  assert.equal(HARNESS_CONTRACT, ROLE_RESULT_CONTRACT);
  assert.match(ROLE_RESULT_CONTRACT, /^Reply with only a RoleResult JSON object/);

  for (const key of schema.required) {
    assert.equal(ROLE_RESULT_CONTRACT.includes(`${key} (`), true, `missing required key ${key}`);
  }
  for (const statusValue of schema.properties.status.enum) {
    assert.equal(
      ROLE_RESULT_CONTRACT.includes(JSON.stringify(statusValue)),
      true,
      `missing status enum value ${statusValue}`,
    );
  }
  const verdictEnum = schema.properties.verdict.anyOf.find((branch) => Array.isArray(branch.enum))?.enum ?? [];
  assert.ok(verdictEnum.length > 0);
  for (const verdictValue of verdictEnum) {
    assert.equal(
      ROLE_RESULT_CONTRACT.includes(JSON.stringify(verdictValue)),
      true,
      `missing verdict enum value ${verdictValue}`,
    );
  }
});

test('runtime/*.ts contains exactly one occurrence of "Reply with only a RoleResult"', () => {
  const runtimeDir = join(repoRoot, 'runtime');
  const files = readdirSync(runtimeDir).filter((name) => name.endsWith('.ts'));
  let count = 0;
  for (const file of files) {
    const source = readFileSync(join(runtimeDir, file), 'utf8');
    const matches = source.match(/Reply with only a RoleResult/g);
    if (matches) count += matches.length;
  }
  assert.equal(count, 1);
});

test('adding a key to a cloned schema changes the generated contract', () => {
  const cloned = structuredClone(roleResultSchema());
  cloned.required.push('extraKey');
  cloned.properties.extraKey = { type: 'boolean' };

  const derived = roleResultContract(cloned);
  assert.notEqual(derived, ROLE_RESULT_CONTRACT);
  assert.equal(derived.includes('extraKey (boolean)'), true);
});

const NULLISH = [null, undefined];
const PRIMITIVES = [0, 1, '', 'schema', false, true, Symbol('schema'), 1n];

function contractOf(schema) {
  return roleResultContract(schema);
}

test('roleResultContract does not throw on nullish, primitive, function, or array schemas', () => {
  assert.equal(roleResultContract(undefined), ROLE_RESULT_CONTRACT);
  assert.equal(roleResultContract(), ROLE_RESULT_CONTRACT);
  for (const schema of [...NULLISH, ...PRIMITIVES, () => {}, []] ) {
    const text = contractOf(schema);
    assert.equal(typeof text, 'string');
    assert.match(text, /^Reply with only a RoleResult JSON object/);
    if (schema !== undefined) assert.equal(text.endsWith('Keys: .'), true, `schema=${String(schema)}`);
  }
});

test('roleResultContract guards malformed properties and falls back when required is absent or invalid', () => {
  for (const properties of [...NULLISH, ...PRIMITIVES, [], () => {}]) {
    const text = contractOf({ required: ['runId'], properties });
    assert.equal(text.includes('runId (unknown)'), true, `properties=${Object.prototype.toString.call(properties)}`);
  }

  const props = { runId: { type: 'string' }, status: { type: 'number' } };
  for (const required of [undefined, null, 'runId', { length: 1, 0: 'runId' }, [], [''], ['runId', ''], [1, 'runId'], ['ok', Symbol('k')]]) {
    const text = contractOf({ required, properties: props });
    assert.equal(text.includes('runId (string)'), true);
    assert.equal(text.includes('status (number)'), true);
  }

  const onlyRequired = contractOf({ required: ['status'], properties: props });
  assert.equal(onlyRequired.includes('status (number)'), true);
  assert.equal(onlyRequired.includes('runId ('), false);
});

test('roleResultContract ignores prototype keys and throwing property getters', () => {
  const proto = {};
  Object.defineProperty(proto, 'toString', { get() { throw new TypeError('proto toString'); } });
  Object.defineProperty(proto, 'constructor', { value: { type: 'number' }, enumerable: true });
  const properties = Object.create(proto);
  properties.runId = { type: 'string' };
  const text = contractOf({ required: ['toString', 'constructor', 'runId'], properties });
  assert.equal(text.includes('toString (unknown)'), true);
  assert.equal(text.includes('constructor (unknown)'), true);
  assert.equal(text.includes('constructor (number)'), false);
  assert.equal(text.includes('runId (string)'), true);

  const ownNull = Object.create(null);
  ownNull.toString = { type: 'boolean' };
  assert.equal(contractOf({ required: ['toString'], properties: ownNull }).includes('toString (boolean)'), true);

  const exploding = {};
  Object.defineProperty(exploding, 'boom', {
    enumerable: true,
    get() { throw new TypeError('boom'); },
  });
  exploding.ok = { type: 'string' };
  const exploded = contractOf({ properties: exploding });
  assert.equal(exploded.includes('ok (string)'), true);
  assert.equal(exploded.includes('boom (unknown)'), true);

  const schema = {};
  Object.defineProperty(schema, 'properties', { get() { throw new TypeError('properties'); } });
  Object.defineProperty(schema, 'required', { get() { throw new TypeError('required'); } });
  assert.equal(contractOf(schema).endsWith('Keys: .'), true);
});

test('schemaTypeText guards nodes, anyOf, items, properties, unsafe enums, and cyclic schemas', () => {
  const circular = {};
  circular.self = circular;
  const symbol = Symbol('status');
  const text = contractOf({
    required: ['status', 'branch', 'list', 'obj', 'plain'],
    properties: {
      status: { enum: [symbol, 1n, circular, undefined, () => {}, { toJSON() { throw new Error('toJSON'); } }] },
      branch: { anyOf: [null, 1, 'string', { type: 'boolean' }, { type: 'null' }] },
      list: { type: 'array', items: 'string' },
      obj: { type: 'object', properties: null },
      plain: { type: 'string' },
    },
  });
  assert.equal(text.includes('plain (string)'), true);
  assert.equal(text.includes('list (unknown[])'), true);
  assert.equal(text.includes('obj ({  })'), true);
  assert.equal(text.includes('branch (unknown | unknown | unknown | boolean | null)'), true);
  assert.match(text, /Symbol\(status\)/);
  assert.match(text, /1/);
  assert.doesNotMatch(text, /undefined \| undefined/);

  const cycle = { type: 'object', properties: {} };
  cycle.properties.self = cycle;
  const cyclic = contractOf({ required: ['cycle'], properties: { cycle } });
  assert.equal(cyclic.includes('cycle ({ self: unknown })'), true);

  const anyCycle = { anyOf: [] };
  anyCycle.anyOf.push(anyCycle, { type: 'string' });
  assert.equal(contractOf({ required: ['a'], properties: { a: anyCycle } }).includes('a (unknown | string)'), true);

  const arrayCycle = { type: 'array' };
  arrayCycle.items = arrayCycle;
  assert.equal(contractOf({ required: ['a'], properties: { a: arrayCycle } }).includes('a (unknown[])'), true);

  const shared = { type: 'number' };
  const diamond = contractOf({
    required: ['a', 'b'],
    properties: {
      a: { anyOf: [shared, { type: 'null' }] },
      b: shared,
    },
  });
  assert.equal(diamond.includes('a (number | null)'), true);
  assert.equal(diamond.includes('b (number)'), true);

  const throwingNode = { type: 'object' };
  Object.defineProperty(throwingNode, 'properties', { get() { throw new TypeError('node properties'); } });
  Object.defineProperty(throwingNode, 'enum', { get() { throw new TypeError('enum'); } });
  assert.equal(contractOf({ required: ['a'], properties: { a: throwingNode } }).includes('a ({  })'), true);
});

const SETTINGS = {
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
};

function layoutFor(t) {
  const workspace = mkdtempSync(join(tmpdir(), 'rt-contract-ws-'));
  const install = mkdtempSync(join(tmpdir(), 'rt-contract-pin-'));
  mkdirSync(join(install, 'bin'), { recursive: true });
  const entryPath = join(install, 'bin', 'solosteward');
  writeFileSync(entryPath, '#!/usr/bin/env node\n');
  const grokBin = mkdtempSync(join(tmpdir(), 'rt-contract-grok-'));
  const grok = join(grokBin, 'grok');
  writeFileSync(grok, '#!/bin/sh\nexit 0\n');
  chmodSync(grok, 0o755);
  t.after(() => {
    rmSync(workspace, { recursive: true, force: true });
    rmSync(install, { recursive: true, force: true });
    rmSync(grokBin, { recursive: true, force: true });
  });
  return { workspace, entryPath, pathEntries: [grokBin] };
}

function baseCtx(layout, extra = {}) {
  return {
    workspace: layout.workspace,
    entryPath: layout.entryPath,
    settings: structuredClone(SETTINGS),
    pathEntries: layout.pathEntries,
    usagePercent: async () => 12,
    usagePauseWindowKey: 'contract-window',
    ...extra,
  };
}

test('runLoop refuses nullish and non-object contexts instead of throwing', async () => {
  for (const ctx of [null, undefined, 1, 'ctx', true, Symbol('ctx'), []]) {
    assert.equal(await runLoop(ctx), CONFIG_REFUSAL, `ctx=${Object.prototype.toString.call(ctx)}`);
  }
});

test('runLoop guards missing or throwing upgrade and usagePausePercent lookups', async (t) => {
  const layout = layoutFor(t);
  const hooks = { called: false, async beforeSwitch() { hooks.called = true; } };
  for (const upgrade of [undefined, null, 1, 'yes', [], { follow: false }]) {
    const settings = structuredClone(SETTINGS);
    if (upgrade === undefined) delete settings.upgrade;
    else settings.upgrade = upgrade;
    assert.equal(await runLoop(baseCtx(layout, { settings, upgradeHooks: hooks, upgradeForge: {} })), 0);
  }
  const throwing = structuredClone(SETTINGS);
  Object.defineProperty(throwing, 'upgrade', {
    enumerable: true,
    get() { throw new TypeError('upgrade'); },
  });
  assert.equal(await runLoop(baseCtx(layout, { settings: throwing, upgradeHooks: hooks, upgradeForge: {} })), 0);
  assert.equal(hooks.called, false);

  const limited = structuredClone(SETTINGS);
  let reads = 0;
  Object.defineProperty(limited.limits, 'usagePausePercent', {
    configurable: true,
    enumerable: true,
    get() {
      reads += 1;
      if (reads > 1) throw new TypeError('usagePausePercent');
      return 90;
    },
  });
  assert.equal(await runLoop(baseCtx(layout, { settings: limited })), 0);
  assert.ok(reads >= 2);
});

test('runLoop rejects blank or NUL workspace and entryPath before upgrade, journal, or inbox use', async (t) => {
  const layout = layoutFor(t);
  for (const workspace of ['', '   ', 'bad\0path', 1, null]) {
    assert.equal(await runLoop(baseCtx(layout, { workspace })), CONFIG_REFUSAL);
  }
  for (const entryPath of ['', '  ', 'bin\0solosteward', 1, null]) {
    assert.equal(await runLoop(baseCtx(layout, { entryPath })), CONFIG_REFUSAL);
  }

  let workspaceReads = 0;
  let entryReads = 0;
  const hooks = { called: false, async beforeSwitch() { hooks.called = true; } };
  const ctx = baseCtx(layout, {
    settings: { ...structuredClone(SETTINGS), upgrade: { follow: true } },
    upgradeHooks: hooks,
    upgradeForge: {},
  });
  Object.defineProperty(ctx, 'workspace', {
    enumerable: true,
    configurable: true,
    get() {
      workspaceReads += 1;
      return workspaceReads === 1 ? layout.workspace : 'bad\0ws';
    },
  });
  Object.defineProperty(ctx, 'entryPath', {
    enumerable: true,
    configurable: true,
    get() {
      entryReads += 1;
      return entryReads === 1 ? layout.entryPath : '   ';
    },
  });
  assert.equal(await runLoop(ctx), 0);
  assert.equal(hooks.called, false);
  assert.equal(workspaceReads >= 2, true);
  assert.equal(entryReads >= 2, true);
});

test('runLoop guards usagePaused, invalid usagePauseAt, and stdout without write', async (t) => {
  const layout = layoutFor(t);
  const pausedFlag = { value: false };
  const ctx = baseCtx(layout, { usagePaused: pausedFlag });
  assert.equal(await runLoop(ctx), 0);
  assert.equal(ctx.usagePaused, pausedFlag);
  assert.equal(pausedFlag.value, false);

  for (const usagePaused of [null, undefined, 1, 'pause', false, Symbol('pause'), Object.freeze({ value: false })]) {
    const next = baseCtx(layout, { usagePaused });
    assert.equal(await runLoop(next), 0, `usagePaused=${Object.prototype.toString.call(usagePaused)}`);
    assert.equal(next.usagePaused?.value, false);
    if (usagePaused != null && typeof usagePaused === 'object' && !Object.isFrozen(usagePaused)) {
      assert.equal(next.usagePaused, usagePaused);
    }
  }
  const arrayPaused = [];
  const arrayCtx = baseCtx(layout, { usagePaused: arrayPaused });
  assert.equal(await runLoop(arrayCtx), 0);
  assert.equal(arrayPaused.value, false);

  const lines = [];
  const at = new Date('2026-02-02T03:04:05.000Z');
  const dated = baseCtx(layout, {
    usagePauseAt: at,
    stdout: { write(chunk) { lines.push(String(chunk)); return true; } },
  });
  assert.equal(await runLoop(dated), 0);
  assert.match(lines[0], /^2026-02-02T03:04:05.000Z /);

  const invalidAt = [new Date(NaN), new Date('nope'), '2026-01-01', 123, null, { getTime() { return 1; } }, Symbol('at')];
  for (const usagePauseAt of invalidAt) {
    const captured = [];
    const next = baseCtx(layout, {
      usagePauseAt,
      stdout: { write(chunk) { captured.push(String(chunk)); return true; } },
    });
    assert.equal(await runLoop(next), 0, `usagePauseAt=${Object.prototype.toString.call(usagePauseAt)}`);
    assert.match(captured[0], /^\d{4}-\d{2}-\d{2}T/);
    assert.doesNotMatch(captured[0], /Invalid Date/);
  }

  const originalWrite = process.stdout.write;
  let fallback = 0;
  process.stdout.write = function write(chunk, encoding, cb) {
    fallback += 1;
    if (typeof encoding === 'function') encoding();
    if (typeof cb === 'function') cb();
    return true;
  };
  try {
    for (const stdout of [null, undefined, 1, 'stdout', { write: 'no' }, { write: null }, Symbol('out')]) {
      assert.equal(
        await runLoop(baseCtx(layout, { stdout })),
        0,
        `stdout=${Object.prototype.toString.call(stdout)}`,
      );
    }
    assert.ok(fallback >= 1);
  } finally {
    process.stdout.write = originalWrite;
  }
});

test('selectClaimIssueNumber skips malformed rows, bad ids, and non-positive-safe-integer issues', () => {
  const applied = new Set();
  const lookup = (rows) => selectClaimIssueNumber(rows, (id) => applied.has(id));
  assert.equal(lookup(null), null);
  assert.equal(lookup({}), null);
  assert.equal(selectClaimIssueNumber([], null), null);
  assert.equal(lookup([
    null,
    undefined,
    1,
    'row',
    [],
    { kind: 'note', id: 'n', body: { issue: 1 } },
    { kind: 'claim', id: 4, body: { issue: 4 } },
    { kind: 'claim', id: '', body: { issue: 4 } },
    { kind: 'claim', id: '   ', body: { issue: 4 } },
    { kind: 'claim', id: 'bad-zero', body: { issue: 0 } },
    { kind: 'claim', id: 'bad-neg', body: { issue: -3 } },
    { kind: 'claim', id: 'bad-float', body: { issue: 1.5 } },
    { kind: 'claim', id: 'bad-nan', body: { issue: Number.NaN } },
    { kind: 'claim', id: 'bad-inf', body: { issue: Number.POSITIVE_INFINITY } },
    { kind: 'claim', id: 'bad-unsafe', body: { issue: Number.MAX_SAFE_INTEGER + 1 } },
    { kind: 'claim', id: 'bad-str', body: { issue: '8' } },
    { kind: 'claim', id: 'bad-bool', body: { issue: true } },
    { kind: 'claim', id: 'bad-null', body: null },
    { kind: 'claim', id: 'applied', body: { issue: 9 } },
    { kind: 'claim', id: 'ok', body: { issue: 6 } },
  ].map((row, index) => {
    if (index === 18) applied.add('applied');
    return row;
  })), 6);

  const inherited = Object.create({ kind: 'claim', id: 'proto', body: { issue: 3 } });
  assert.equal(lookup([inherited, { kind: 'claim', id: 'own', body: { issue: 7 } }]), 7);

  const throwing = {};
  Object.defineProperty(throwing, 'kind', { get() { throw new TypeError('kind'); } });
  const throwingBody = { kind: 'claim', id: 'throw-body', body: {} };
  Object.defineProperty(throwingBody.body, 'issue', { get() { throw new TypeError('issue'); } });
  let appliedThrows = 0;
  assert.equal(selectClaimIssueNumber([
    throwing,
    throwingBody,
    { kind: 'claim', id: 'throws-applied', body: { issue: 2 } },
    { kind: 'claim', id: 'later', body: { issue: Number.MAX_SAFE_INTEGER } },
  ], (id) => {
    if (id === 'throws-applied') {
      appliedThrows += 1;
      throw new TypeError('applied');
    }
    return false;
  }), Number.MAX_SAFE_INTEGER);
  assert.equal(appliedThrows, 1);
});

test('ROLE_RESULT_SCHEMA is deeply frozen and ROLE_PROMPTS is a frozen null-prototype record', () => {
  const schema = roleResultSchema();
  assert.equal(schema, roleResultSchema());
  assert.equal(Object.isFrozen(schema), true);
  assert.equal(Object.isFrozen(schema.required), true);
  assert.equal(Object.isFrozen(schema.properties), true);
  assert.equal(Object.isFrozen(schema.properties.status), true);
  assert.equal(Object.isFrozen(schema.properties.status.enum), true);
  assert.equal(Object.isFrozen(schema.properties.verdict.anyOf), true);
  assert.equal(Object.isFrozen(schema.properties.usage.anyOf), true);
  assert.equal(Object.isFrozen(schema.properties.usage.anyOf[1]), true);
  assert.equal(Object.isFrozen(schema.properties.usage.anyOf[1].properties), true);
  assert.throws(() => { schema.required.push('extra'); }, TypeError);
  assert.throws(() => { schema.properties.status.enum.push('nope'); }, TypeError);
  assert.throws(() => { schema.properties.extra = { type: 'string' }; }, TypeError);

  assert.equal(Object.getPrototypeOf(ROLE_PROMPTS), null);
  assert.equal(Object.isFrozen(ROLE_PROMPTS), true);
  assert.equal(Object.hasOwn(ROLE_PROMPTS, 'toString'), false);
  assert.equal(Object.hasOwn(ROLE_PROMPTS, 'constructor'), false);
  assert.equal(ROLE_PROMPTS.toString, undefined);
  assert.equal(ROLE_PROMPTS.hasOwnProperty, undefined);
  assert.equal(Object.prototype.hasOwnProperty.call(ROLE_PROMPTS, 'implementer'), true);
  assert.equal(typeof ROLE_PROMPTS.implementer, 'string');
  assert.equal(typeof ROLE_PROMPTS.reviewer, 'string');
  assert.equal(typeof ROLE_PROMPTS.fixer, 'string');
  assert.match(ROLE_PROMPTS.implementer, /RoleResult/);
  assert.throws(() => { ROLE_PROMPTS.implementer = 'mutated'; }, TypeError);
  assert.throws(() => { ROLE_PROMPTS.toString = 'x'; }, TypeError);
});

test('roleResultContract rejects sparse required arrays and throwing index getters', () => {
  const props = { runId: { type: 'string' }, status: { type: 'number' } };
  const sparse = ['status'];
  sparse.length = 3;
  const sparseText = contractOf({ required: sparse, properties: props });
  assert.equal(sparseText.includes('runId (string)'), true);
  assert.equal(sparseText.includes('status (number)'), true);

  const hole = [];
  hole[0] = 'runId';
  hole[2] = 'status';
  const holeText = contractOf({ required: hole, properties: props });
  assert.equal(holeText.includes('runId (string)'), true);
  assert.equal(holeText.includes('status (number)'), true);

  const throwing = ['runId', 'status'];
  Object.defineProperty(throwing, '1', {
    enumerable: true,
    configurable: true,
    get() { throw new TypeError('required index'); },
  });
  assert.doesNotThrow(() => contractOf({ required: throwing, properties: props }));
  const thrownText = contractOf({ required: throwing, properties: props });
  assert.equal(thrownText.includes('runId (string)'), true);
  assert.equal(thrownText.includes('status (number)'), true);

  const huge = ['runId'];
  huge.length = 1_000_000_000;
  const hugeText = contractOf({ required: huge, properties: props });
  assert.equal(hugeText.includes('runId (string)'), true);
  assert.equal(hugeText.includes('status (number)'), true);

  const inherited = [];
  const proto = Object.create(Array.prototype);
  Object.defineProperty(proto, '0', { value: 'runId', enumerable: true, configurable: true });
  Object.setPrototypeOf(inherited, proto);
  inherited.length = 1;
  const inheritedText = contractOf({ required: inherited, properties: props });
  assert.equal(inheritedText.includes('runId (string)'), true);
  assert.equal(inheritedText.includes('status (number)'), true);
});

test('schemaTypeText guards sparse and throwing enum and anyOf indexes', () => {
  const sparseEnum = ['ok'];
  sparseEnum.length = 2;
  const throwingEnum = ['ok', 'error'];
  Object.defineProperty(throwingEnum, '0', {
    enumerable: true,
    configurable: true,
    get() { throw new TypeError('enum index'); },
  });
  const hugeEnum = ['ok'];
  hugeEnum.length = 1_000_000_000;
  const sparseAny = [{ type: 'string' }];
  sparseAny.length = 2;
  const throwingAny = [{ type: 'boolean' }, { type: 'null' }];
  Object.defineProperty(throwingAny, '1', {
    enumerable: true,
    configurable: true,
    get() { throw new TypeError('anyOf index'); },
  });
  const brokenEnum = ['ok', 'error'];
  Object.defineProperty(brokenEnum, Symbol.iterator, { value() { throw new TypeError('enum iter'); } });

  const text = contractOf({
    required: ['sparse', 'throwing', 'huge', 'anySparse', 'anyThrow', 'broken', 'dense'],
    properties: {
      sparse: { enum: sparseEnum },
      throwing: { enum: throwingEnum },
      huge: { enum: hugeEnum },
      anySparse: { anyOf: sparseAny },
      anyThrow: { anyOf: throwingAny },
      broken: { enum: brokenEnum },
      dense: { enum: ['ok', 'error'] },
    },
  });
  assert.equal(text.includes('sparse (unknown)'), true);
  assert.equal(text.includes('throwing (unknown)'), true);
  assert.equal(text.includes('huge (unknown)'), true);
  assert.equal(text.includes('anySparse (unknown)'), true);
  assert.equal(text.includes('anyThrow (unknown)'), true);
  assert.equal(text.includes('broken ("ok" | "error")'), true);
  assert.equal(text.includes('dense ("ok" | "error")'), true);

  const nullEnum = Object.assign(Object.create(null), { enum: ['ok'] });
  Object.setPrototypeOf(nullEnum.enum, null);
  assert.equal(contractOf({ required: ['a'], properties: { a: nullEnum } }).includes('a ("ok")'), true);
});

test('selectClaimIssueNumber ignores sparse holes, throwing indexes, broken iterators, and inherited indexes', () => {
  const claim = (id, issue) => ({ kind: 'claim', id, body: { issue } });
  const lookup = (rows) => selectClaimIssueNumber(rows, () => false);

  const sparse = [];
  sparse[2] = claim('later', 4);
  assert.equal(lookup(sparse), 4);

  const throwing = [];
  Object.defineProperty(throwing, '0', {
    enumerable: true,
    configurable: true,
    get() { throw new TypeError('row index'); },
  });
  throwing[1] = claim('ok', 5);
  assert.equal(lookup(throwing), 5);

  const broken = [claim('ok', 8)];
  Object.defineProperty(broken, Symbol.iterator, {
    value() { throw new TypeError('rows iterator'); },
  });
  assert.equal(lookup(broken), 8);

  const inherited = [];
  const proto = Object.create(Array.prototype);
  Object.defineProperty(proto, '0', {
    value: claim('leak', 3),
    enumerable: true,
    configurable: true,
  });
  Object.setPrototypeOf(inherited, proto);
  inherited.length = 1;
  assert.equal(lookup(inherited), null);

  const huge = [];
  huge[0] = claim('huge', 2);
  huge.length = 1_000_000_000;
  assert.equal(lookup(huge), 2);

  const nullRow = Object.assign(Object.create(null), {
    kind: 'claim',
    id: 'np',
    body: Object.assign(Object.create(null), { issue: 9 }),
  });
  assert.equal(lookup([nullRow, Symbol('row')]), 9);
  assert.equal(selectClaimIssueNumber(Object.create(null), () => false), null);
  assert.equal(selectClaimIssueNumber([claim('sym', 1)], Symbol('applied')), null);

  const lengthThrow = new Proxy([claim('len', 6)], {
    get(target, prop, receiver) {
      if (prop === 'length') throw new TypeError('length');
      return Reflect.get(target, prop, receiver);
    },
  });
  assert.equal(lookup(lengthThrow), 6);
});

test('runLoop guards throwing ctx accessors, frozen usagePauseAt, null-prototype ctx, and hostile stdout', async (t) => {
  const layout = layoutFor(t);
  const hooks = { called: false, async beforeSwitch() { hooks.called = true; } };
  const seen = [];
  const dispatch = {
    forge: {
      getIssue: async () => ({}),
      findPullRequestForBranch: async () => null,
      createPullRequest: async () => ({}),
      listOpenIssues: async () => { throw new TypeError('poll list'); },
    },
    git: { ensureWorktree: async (issue) => { seen.push(issue); return ''; }, pushBranch: async () => {} },
    spawn: () => ({}),
    native: { run: async () => ({}) },
    upgradeHooks: hooks,
    upgradeForge: { defaultBranchHead: async () => { throw new TypeError('head'); } },
  };

  for (const key of ['settings', 'upgradeHooks', 'upgradeForge', 'forge', 'git', 'spawn', 'native', 'usagePauseAt', 'usagePaused', 'stdout']) {
    const ctx = baseCtx(layout, { ...dispatch });
    Object.defineProperty(ctx, key, {
      configurable: true,
      enumerable: true,
      get() { throw new TypeError(key); },
    });
    const code = await runLoop(ctx);
    assert.equal(code === 0 || code === CONFIG_REFUSAL, true, `throwing ${key} returned ${code}`);
  }
  assert.equal(hooks.called, false);
  assert.deepEqual(seen, []);

  const frozenAt = baseCtx(layout, {
    stdout: { write() { return true; } },
  });
  Object.defineProperty(frozenAt, 'usagePauseAt', {
    value: new Date(NaN),
    writable: false,
    configurable: false,
  });
  assert.equal(await runLoop(frozenAt), 0);

  const sealed = baseCtx(layout);
  sealed.settings.limits.implementerAttempts = 3;
  sealed.settings.merge.silentPaths = ['docs/**'];
  const hostileDate = new Date();
  Object.defineProperty(hostileDate, 'getTime', {
    value() { throw new TypeError('getTime'); },
  });
  sealed.usagePauseAt = hostileDate;
  Object.freeze(sealed);
  assert.equal(await runLoop(sealed), 0);

  const nullCtx = Object.assign(Object.create(null), baseCtx(layout, {
    settings: Object.assign(Object.create(null), structuredClone(SETTINGS)),
    stdout: { write() { return true; } },
  }));
  assert.equal(await runLoop(nullCtx), 0);
  assert.equal(await runLoop(Object.create(null)), CONFIG_REFUSAL);

  const inheritedFollow = baseCtx(layout, { upgradeHooks: hooks, upgradeForge: {} });
  const upgrade = Object.create({ follow: true });
  inheritedFollow.settings.upgrade = upgrade;
  assert.equal(await runLoop(inheritedFollow), 0);
  assert.equal(hooks.called, false);

  const inheritedCtx = Object.assign(Object.create({
    forge: dispatch.forge,
    git: dispatch.git,
    spawn: dispatch.spawn,
    native: dispatch.native,
  }), baseCtx(layout));
  assert.equal(await runLoop(inheritedCtx), CONFIG_REFUSAL);
  assert.deepEqual(seen, []);

  const lines = [];
  const originalWrite = process.stdout.write;
  process.stdout.write = function write(chunk, encoding, cb) {
    lines.push(String(chunk));
    if (typeof encoding === 'function') encoding();
    if (typeof cb === 'function') cb();
    return true;
  };
  try {
    const throwingWrite = {};
    Object.defineProperty(throwingWrite, 'write', {
      enumerable: true,
      get() { throw new TypeError('write getter'); },
    });
    assert.equal(await runLoop(baseCtx(layout, { stdout: throwingWrite })), 0);
    const throwingCall = {
      write() { throw new TypeError('write call'); },
    };
    assert.equal(await runLoop(baseCtx(layout, { stdout: throwingCall })), 0);
    const setterCtx = baseCtx(layout);
    Object.defineProperty(setterCtx, 'usagePaused', {
      configurable: true,
      enumerable: true,
      get() { return Object.freeze({ value: false }); },
      set() { throw new TypeError('usagePaused setter'); },
    });
    assert.equal(await runLoop(setterCtx), 0);
  } finally {
    process.stdout.write = originalWrite;
  }
  assert.ok(lines.length >= 1);
});

test('runLoop does not call runImplementerPullRequest for non-positive-safe-integer claim issues', async (t) => {
  const layout = layoutFor(t);
  const seen = [];
  const git = {
    ensureWorktree: async (issue) => { seen.push(issue); return ''; },
    pushBranch: async () => {},
  };
  const deps = {
    forge: {
      getIssue: async () => ({}),
      findPullRequestForBranch: async () => null,
      createPullRequest: async () => ({}),
    },
    git,
    spawn: () => ({}),
    native: { run: async () => ({}) },
  };
  const inbox = openInbox(layout.workspace);
  inbox.append({ id: 'claim:bad', kind: 'claim', body: { issue: 0 } });
  inbox.append({ id: 'claim:str', kind: 'claim', body: { issue: '4' } });
  inbox.append({ id: 'claim:float', kind: 'claim', body: { issue: 1.5 } });
  assert.equal(await runLoop(baseCtx(layout, deps)), 0);
  assert.deepEqual(seen, []);

  inbox.append({ id: 'claim:ok', kind: 'claim', body: { issue: 11 } });
  assert.equal(await runLoop(baseCtx(layout, deps)), 0);
  assert.deepEqual(seen, [11, 11]);
});
