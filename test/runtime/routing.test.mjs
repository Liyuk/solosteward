import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  LANE_PROFILES, ROLE_ALIASES, ROLES, TIERS, RoutingError, activeWindow, canonicalizeRoles, createModelRouter, escalationAttemptBudget, formatRoutingFacts, loadRouting, renderRolePrompt, resolveProfileRole, resolveRole, routingFacts, selectLaneProfile, validateRouting,
} from '../../runtime/routing.ts';


const env = {
  RT_MODEL: 'vendor/standard-7',
  RT_REVIEWER_MODEL: 'vendor/reviewer-7',
  RT_DECIDER_MODEL: 'vendor/escalation-7',
  RT_CROSSCHECK_MODEL: 'vendor/audit-7',
  RT_ALLOWED_MODELS: 'vendor/standard-7,vendor/reviewer-7,vendor/escalation-7,vendor/audit-7',
};

test('routes each work type through its configured model', () => {
  const route = createModelRouter(env);
  assert.deepEqual(Object.fromEntries(['chief', 'development', 'review', 'verification', 'escalation', 'cross-check'].map(type => [type, route(type)])), {
    chief: 'vendor/standard-7', development: 'vendor/standard-7', review: 'vendor/reviewer-7',
    verification: 'vendor/standard-7', escalation: 'vendor/escalation-7', 'cross-check': 'vendor/audit-7',
  });
});

test('rejects malformed or missing configured model routes', () => {
  assert.throws(() => createModelRouter({ ...env, RT_DECIDER_MODEL: 'not a model' }), /RT_DECIDER_MODEL/);
  assert.throws(() => createModelRouter({ ...env, RT_CROSSCHECK_MODEL: '' }), /RT_CROSSCHECK_MODEL/);
});

test('rejects syntactically valid but unknown model identifiers', () => {
  assert.throws(() => createModelRouter({ ...env, RT_DECIDER_MODEL: 'garbage' }), /RT_DECIDER_MODEL/);
  assert.throws(() => createModelRouter({ ...env, RT_ALLOWED_MODELS: 'not a model' }), /RT_ALLOWED_MODELS/);
});

test('routes deployment models only when they are explicitly allowed', () => {
  const route = createModelRouter({ RT_MODEL: 'gpt-6-luna', RT_REVIEWER_MODEL: 'deepseek-v4-pro',
    RT_DECIDER_MODEL: 'gpt-6.1-terra', RT_CROSSCHECK_MODEL: 'gpt-6.1-terra',
    RT_ALLOWED_MODELS: 'gpt-6-luna,deepseek-v4-pro,gpt-6.1-terra' });
  assert.equal(route('chief'), 'gpt-6-luna');
  assert.equal(route('review'), 'deepseek-v4-pro');
  assert.equal(route('escalation'), 'gpt-6.1-terra');
});

test('has no default allowed models: routing without RT_ALLOWED_MODELS is rejected', () => {
  const models = { RT_MODEL: 'gpt-6-luna', RT_REVIEWER_MODEL: 'gpt-6-luna', RT_DECIDER_MODEL: 'gpt-6-luna', RT_CROSSCHECK_MODEL: 'gpt-6-luna' };
  assert.throws(() => createModelRouter(models), /RT_ALLOWED_MODELS/);
});

test('rejects unknown work types instead of silently selecting a route', () => {
  const route = createModelRouter(env);
  assert.throws(() => route('deployment'), /work type/);
});

test('reads and validates the durable escalation attempt budget', () => {
  assert.equal(escalationAttemptBudget({ RT_DECIDE_MAX: '3' }), 3);
  assert.equal(escalationAttemptBudget({}), 2);
  assert.throws(() => escalationAttemptBudget({ RT_DECIDE_MAX: '0' }), /RT_DECIDE_MAX/);
});

const NOW = new Date('2026-11-13T12:00:00.000Z');
const WINDOW = { id: '2026-11', from: '2026-11-01T00:00:00.000Z', to: '2026-12-01T00:00:00.000Z' };
const entry = (model, tier = 'standard', harness = 'pi') => ({ harness, model, tier });
const roles = () => ({
  chief: entry('model-chief'),
  developer: entry('model-dev'),
  fixer: entry('model-fix'),
  reviewer: entry('model-review-strong', 'strong'),
  researcher: entry('model-research'),
  verifier: entry('model-verify'),
  security: entry('model-security', 'strong'),
});
const table = () => ({ version: 1, windows: [{ ...WINDOW, roles: roles() }] });

test('a window missing a role is a RoutingError naming the window and role', () => {
  const config = table();
  delete config.windows[0].roles.fixer;
  assert.throws(() => validateRouting(config), (error) => (
    error instanceof RoutingError
    && error.code === 'ROUTING_INVALID'
    && /^routing /.test(error.message)
    && error.message.includes('2026-11')
    && error.message.includes('fixer')
  ));
});

test('an empty harness or model is rejected', () => {
  for (const field of ['harness', 'model']) {
    for (const value of ['', '   ']) {
      const config = table();
      config.windows[0].roles.developer[field] = value;
      assert.throws(() => validateRouting(config), (error) => (
        error instanceof RoutingError && error.message.includes('developer') && error.message.includes(field)
      ));
    }
  }
});

test('windows must be sorted and must not overlap', () => {
  const unsorted = { version: 1, windows: [
    { ...WINDOW, roles: roles() },
    { id: '2026-10', from: '2026-10-01T00:00:00.000Z', to: '2026-11-01T00:00:00.000Z', roles: roles() },
  ] };
  assert.throws(() => validateRouting(unsorted), /sorted/);
  const overlap = { version: 1, windows: [
    { ...WINDOW, roles: roles() },
    { id: '2026-11b', from: '2026-11-15T00:00:00.000Z', to: '2026-12-15T00:00:00.000Z', roles: roles() },
  ] };
  assert.throws(() => validateRouting(overlap), /overlap/);
});

test('reviewer and fixer tiers must be at least the developer tier', () => {
  for (const role of ['reviewer', 'fixer']) {
    const config = table();
    config.windows[0].roles[role].tier = 'economy';
    assert.throws(() => validateRouting(config), (error) => (
      error instanceof RoutingError && error.message.includes(role) && error.message.includes('developer')
    ));
  }
});

test('reviewer tier standard is rejected with the window and role', () => {
  const config = table();
  config.windows[0].roles.reviewer.tier = 'standard';
  assert.throws(() => validateRouting(config), (error) => (
    error instanceof RoutingError && error.message.includes('2026-11')
    && error.message.includes('reviewer') && error.message.includes('strong')
  ));
});

test('reviewer tier strong is accepted', () => {
  const config = table();
  assert.equal(validateRouting(config), config);
});

test('ROLES is the seven canonical names in order', () => {
  assert.deepEqual(ROLES, ['chief', 'researcher', 'developer', 'fixer', 'reviewer', 'verifier', 'security']);
});

test('each legacy alias resolves to its canonical role', () => {
  assert.equal(resolveRole('opus-fix'), 'fixer');
  assert.equal(resolveRole('xcheck'), 'reviewer');
  assert.equal(resolveRole('crosscheck'), 'reviewer');
  assert.equal(resolveRole('cross-reviewer'), 'reviewer');
  assert.equal(resolveRole('decider'), 'verifier');
  assert.equal(resolveRole('acceptor'), 'verifier');
  assert.equal(resolveRole('tester'), 'verifier');
  assert.equal(resolveRole('threat'), 'security');
  assert.equal(resolveRole('exploit'), 'security');
  assert.equal(resolveRole('threat-modeler'), 'security');
  assert.equal(resolveRole('red-teamer'), 'security');
});

test('canonical role names resolve to themselves', () => {
  for (const role of ROLES) assert.equal(resolveRole(role), role);
});

test('unknown and prototype role names are a ROUTING_INVALID RoutingError', () => {
  for (const name of ['deployer', 'toString', 'constructor', '__proto__']) {
    assert.throws(() => resolveRole(name), (error) => error instanceof RoutingError && error.code === 'ROUTING_INVALID');
  }
});

test('the routing facts block lists exactly the seven canonical roles', () => {
  const lines = formatRoutingFacts(routingFacts(validateRouting(table()), NOW)).split('\n').filter((line) => line.startsWith('- '));
  assert.deepEqual(lines.map((line) => line.slice(2).split(':')[0]), ['chief', 'researcher', 'developer', 'fixer', 'reviewer', 'verifier', 'security']);
});

test('legacy role keys are canonicalized in place and the same object is returned', () => {
  const config = table();
  const roles = config.windows[0].roles;
  roles.crosscheck = roles.reviewer; delete roles.reviewer;
  roles['threat-modeler'] = roles.security; delete roles.security;
  assert.equal(validateRouting(config), config);
  assert.equal(roles.reviewer.model, 'model-review-strong');
  assert.equal(roles.security.model, 'model-security');
  assert.deepEqual(Object.keys(roles).sort(), [...ROLES].sort());
});

test('a legacy key beside its canonical key, or two keys for one role, is a RoutingError', () => {
  const both = table();
  both.windows[0].roles.crosscheck = entry('model-cc', 'strong');
  assert.throws(() => validateRouting(both), (error) => error instanceof RoutingError && error.message.includes('reviewer'));
  const twoLegacy = table();
  delete twoLegacy.windows[0].roles.reviewer;
  twoLegacy.windows[0].roles.crosscheck = entry('model-cc', 'strong');
  twoLegacy.windows[0].roles.xcheck = entry('model-x', 'strong');
  assert.throws(() => validateRouting(twoLegacy), (error) => error instanceof RoutingError && error.message.includes('reviewer'));
});

test('a valid table is returned unchanged and produces the routing facts block', () => {
  const source = table();
  const validated = validateRouting(source);
  assert.equal(validated, source);
  const facts = routingFacts(validated, NOW);
  assert.equal(facts.window, '2026-11');
  const block = formatRoutingFacts(facts);
  assert.match(block, /^## Routing for this run\n/);
  for (const role of ROLES) assert.match(block, new RegExp(`- ${role}: harness=\\S+ model=\\S+ tier=(?:economy|standard|strong)`));
  assert.match(block, /model-review-strong/);
  assert.match(block, /expected and allowed/);
  assert.match(block, /do not stop, ask, or refuse/);
});

test('no routing window covering now is a RoutingError', () => {
  const validated = validateRouting(table());
  assert.throws(() => activeWindow(validated, new Date('2027-01-01T00:00:00.000Z')), (error) => (
    error instanceof RoutingError && error.code === 'ROUTING_INVALID' && /no routing window/.test(error.message)
  ));
  assert.throws(() => routingFacts(validated, new Date('2026-10-01T00:00:00.000Z')), RoutingError);
});

test('loadRouting reads and validates a JSON table', async () => {
  const root = await mkdtemp(join(process.cwd(), 'rt174-routing-'));
  try {
    const file = join(root, 'routing.json');
    await writeFile(file, JSON.stringify(table()));
    assert.equal((await loadRouting(file)).windows[0].id, '2026-11');
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('activeWindow throws RoutingError (not RangeError) on invalid timestamps', () => {
  const validated = validateRouting(table());
  for (const invalid of [Number.NaN, 'not-a-date', new Date('invalid')]) {
    assert.throws(() => activeWindow(validated, invalid), (error) => (
      error instanceof RoutingError
      && error.code === 'ROUTING_INVALID'
      && !(error instanceof RangeError)
    ));
  }
});

test('selectLaneProfile ignores non-finite failedRounds', () => {
  for (const failedRounds of [Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, Number.NaN]) {
    assert.equal(selectLaneProfile({ failedRounds }), 'standard');
  }
  assert.equal(selectLaneProfile({ failedRounds: 2 }), 'deep');
});

test('resolveProfileRole falls back past whitespace-only harness/model/effort/command overrides and trims values', () => {
  const baseConfig = {
    roles: {
      implementer: { harness: 'base-harness', model: 'base-model', effort: 'low', command: 'base-cmd' },
      reviewer: { harness: 'rev-harness', model: 'rev-model' },
      fixer: { harness: 'fix-harness', model: 'fix-model' },
      splitter: { harness: 'split-harness', model: 'split-model' },
    },
    profiles: {
      deep: {
        harness: '  top-harness  ',
        model: '   ',
        effort: '  high  ',
        command: '\t\n',
        roles: {
          implementer: {
            harness: '   ',
            model: '  role-model  ',
            effort: '   ',
            command: '   ',
          },
        },
      },
    },
  };
  assert.deepEqual(resolveProfileRole(baseConfig, 'implementer', 'deep'), {
    harness: 'top-harness',
    model: 'role-model',
    effort: 'high',
    command: 'base-cmd',
  });

  const allBlankOverrides = {
    ...baseConfig,
    profiles: {
      deep: {
        harness: '   ',
        model: '   ',
        effort: '   ',
        command: '   ',
        roles: {
          implementer: {
            harness: ' ',
            model: ' ',
            effort: ' ',
            command: ' ',
          },
        },
      },
    },
  };
  assert.deepEqual(resolveProfileRole(allBlankOverrides, 'implementer', 'deep'), {
    harness: 'base-harness',
    model: 'base-model',
    effort: 'low',
    command: 'base-cmd',
  });
});

test('validateRouting uses Object.hasOwn for required roles and rejects duplicate trimmed window IDs', () => {
  const protoConfig = table();
  const baseRoles = protoConfig.windows[0].roles;
  const proto = { fixer: baseRoles.fixer };
  const inheritedRoles = Object.create(proto);
  for (const [k, v] of Object.entries(baseRoles)) {
    if (k !== 'fixer') inheritedRoles[k] = v;
  }
  protoConfig.windows[0].roles = inheritedRoles;
  assert.throws(() => validateRouting(protoConfig), (error) => (
    error instanceof RoutingError && error.message.includes('fixer')
  ));

  const dupTrimmed = {
    version: 1,
    windows: [
      { id: '2026-11', from: '2026-11-01T00:00:00.000Z', to: '2026-12-01T00:00:00.000Z', roles: roles() },
      { id: ' 2026-11 ', from: '2026-12-01T00:00:00.000Z', to: '2027-01-01T00:00:00.000Z', roles: roles() },
    ],
  };
  assert.throws(() => validateRouting(dupTrimmed), (error) => (
    error instanceof RoutingError && error.message.includes('duplicated')
  ));
});

test('createModelRouter trims route env values consistently with RT_ALLOWED_MODELS while rejecting blank values', () => {
  const route = createModelRouter({
    RT_MODEL: '  vendor/standard-7  ',
    RT_REVIEWER_MODEL: ' vendor/reviewer-7 ',
    RT_DECIDER_MODEL: ' vendor/escalation-7\t',
    RT_CROSSCHECK_MODEL: '\nvendor/audit-7 ',
    RT_ALLOWED_MODELS: ' vendor/standard-7 , vendor/reviewer-7 , vendor/escalation-7 , vendor/audit-7 ',
  });
  assert.equal(route('chief'), 'vendor/standard-7');
  assert.equal(route('review'), 'vendor/reviewer-7');
  assert.equal(route('escalation'), 'vendor/escalation-7');
  assert.equal(route('cross-check'), 'vendor/audit-7');

  assert.throws(() => createModelRouter({ ...env, RT_DECIDER_MODEL: '   ' }), /RT_DECIDER_MODEL/);
  assert.throws(() => createModelRouter({ ...env, RT_CROSSCHECK_MODEL: '\t\n' }), /RT_CROSSCHECK_MODEL/);
});

const routingError = (error) => error instanceof RoutingError && error.code === 'ROUTING_INVALID' && !(error instanceof TypeError);

test('selectLaneProfile returns standard for nullish or non-object input and ignores non-array labels', () => {
  for (const input of [null, undefined, 0, 1, false, true, 'ss:complex', Symbol('input'), () => {}]) {
    assert.equal(selectLaneProfile(input), 'standard');
  }
  assert.equal(selectLaneProfile({ labels: 'ss:complex' }), 'standard');
  assert.equal(selectLaneProfile({ labels: { some() { return true; }, length: 1 } }), 'standard');
  assert.equal(selectLaneProfile({ labels: ['other'], failedRounds: '2' }), 'standard');
  assert.equal(selectLaneProfile(Object.assign(Object.create(null), { labels: ['ss:complex'] })), 'deep');
  assert.equal(selectLaneProfile({ labels: ['rt:complex'] }), 'deep');
  assert.equal(selectLaneProfile({ currentProfile: 'deep' }), 'deep');
});

test('resolveProfileRole rejects malformed config and ignores prototype profile or role keys', () => {
  const base = { harness: 'base-harness', model: 'base-model', effort: 'low', command: 'base-cmd' };
  for (const config of [null, undefined, 0, 1, false, true, 'config', Symbol('config'), [], () => {}]) {
    assert.throws(() => resolveProfileRole(config, 'implementer'), (error) => (
      error instanceof TypeError && /config must be an object/.test(error.message)
    ));
  }
  for (const roles of [null, undefined, 'roles', 1, [], () => {}]) {
    assert.throws(() => resolveProfileRole({ roles }, 'implementer'), (error) => (
      error instanceof TypeError && /config\.roles must be an object/.test(error.message)
    ));
  }
  assert.throws(() => resolveProfileRole({ roles: { reviewer: base } }, 'implementer'), (error) => (
    error instanceof TypeError && /missing role/.test(error.message) && /implementer/.test(error.message)
  ));
  assert.throws(() => resolveProfileRole({ roles: Object.create({ implementer: base }) }, 'implementer'), TypeError);
  assert.throws(() => resolveProfileRole({ roles: { implementer: 'not-a-role' } }, 'implementer'), TypeError);
  assert.throws(() => resolveProfileRole({ roles: { implementer: base } }, Symbol('implementer')), (error) => (
    error instanceof TypeError && !/Cannot convert/.test(error.message)
  ));

  const profiles = Object.create({
    toString: { harness: 'evil-harness', model: 'evil-model' },
    constructor: { harness: 'evil-harness', model: 'evil-model' },
    deep: { harness: 'proto-harness', model: 'proto-model' },
  });
  const config = { roles: { implementer: base }, profiles };
  assert.deepEqual(resolveProfileRole(config, 'implementer', 'toString'), { ...base });
  assert.deepEqual(resolveProfileRole(config, 'implementer', 'constructor'), { ...base });
  assert.deepEqual(resolveProfileRole(config, 'implementer', 'deep'), { ...base });

  const roleProto = Object.create({
    implementer: { harness: 'evil-harness', model: 'evil-model', effort: 'evil' },
    constructor: { harness: 'evil-harness', model: 'evil-model' },
  });
  assert.deepEqual(resolveProfileRole({
    roles: { implementer: base },
    profiles: { deep: { harness: 'top-harness', model: 'top-model', roles: roleProto } },
  }, 'implementer', 'deep'), {
    harness: 'top-harness',
    model: 'top-model',
    effort: 'low',
    command: 'base-cmd',
  });

  const nullProfiles = Object.create(null);
  nullProfiles.deep = Object.create(null);
  nullProfiles.deep.harness = 'null-harness';
  nullProfiles.deep.model = 'null-model';
  nullProfiles.deep.roles = Object.create(null);
  nullProfiles.deep.roles.implementer = { effort: 'max' };
  assert.deepEqual(resolveProfileRole({ roles: { implementer: base }, profiles: nullProfiles }, 'implementer', 'deep'), {
    harness: 'null-harness',
    model: 'null-model',
    effort: 'max',
    command: 'base-cmd',
  });
});

test('resolveRole and canonicalizeRoles reject non-strings, nullish values, primitives, and arrays', () => {
  for (const name of [null, undefined, 1, false, Symbol('fixer'), Object.create(null), { toString() { return 'fixer'; } }, ['fixer']]) {
    assert.throws(() => resolveRole(name), (error) => (
      routingError(error) && /unknown role/.test(error.message) && !/Cannot convert/.test(error.message)
    ));
  }
  for (const roles of [null, undefined, 1, 'roles', false, Symbol('roles'), ['fixer'], () => {}]) {
    assert.throws(() => canonicalizeRoles(roles, 'window "t"'), (error) => (
      routingError(error) && /roles must be an object/.test(error.message)
    ));
  }
  const empty = Object.create(null);
  assert.equal(canonicalizeRoles(empty, 'window "t"'), empty);
  const duplicated = Object.create(null);
  duplicated.fixer = { harness: 'h' };
  duplicated['opus-fix'] = { harness: 'other' };
  assert.throws(() => canonicalizeRoles(duplicated, 'window "t"'), (error) => (
    routingError(error) && /fixer/.test(error.message)
  ));
});

test('loadRouting rejects non-string, blank, and NUL paths and formats read failures', async () => {
  for (const file of [null, undefined, 1, false, Symbol('file'), Object.create(null), '', '   ', '\0', 'bad\0path', '\n\t']) {
    await assert.rejects(() => loadRouting(file), (error) => (
      routingError(error) && /path must be a non-empty string without NUL/.test(error.message)
    ));
  }
  await assert.rejects(() => loadRouting(join(process.cwd(), 'missing-routing-1736.json')), (error) => (
    routingError(error) && /cannot read/.test(error.message) && !/Cannot convert/.test(error.message)
  ));
  const root = await mkdtemp(join(process.cwd(), 'rt1736-routing-'));
  try {
    const file = join(root, 'bad.json');
    await writeFile(file, '{');
    await assert.rejects(() => loadRouting(file), (error) => (
      routingError(error) && /invalid JSON/.test(error.message) && error.message.includes(file)
    ));
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('activeWindow rejects malformed config and unsafe timestamps', () => {
  const validated = validateRouting(table());
  for (const config of [null, undefined, 0, 'config', true, Symbol('config'), [], () => {}]) {
    assert.throws(() => activeWindow(config, NOW), (error) => (
      routingError(error) && /configuration must be an object/.test(error.message)
    ));
  }
  for (const windows of [null, undefined, {}, 'windows', 1, Symbol('windows')]) {
    assert.throws(() => activeWindow({ windows }, NOW), (error) => (
      routingError(error) && /windows must be an array/.test(error.message)
    ));
  }
  assert.throws(() => activeWindow(Object.create(null), NOW), (error) => (
    routingError(error) && /windows must be an array/.test(error.message)
  ));
  for (const now of [Symbol('now'), Object.create(null), Number.NaN, 'not-a-date', new Date('invalid'), 1n]) {
    assert.throws(() => activeWindow(validated, now), (error) => (
      routingError(error) && /invalid timestamp/.test(error.message) && !/Cannot convert/.test(error.message)
    ));
  }
});

test('formatRoutingFacts and renderRolePrompt reject malformed facts and non-string prompts', () => {
  for (const facts of [null, undefined, 1, 'facts', [], Symbol('facts'), Object.create(null)]) {
    assert.throws(() => formatRoutingFacts(facts), routingError);
  }
  const facts = routingFacts(validateRouting(table()), NOW);
  assert.throws(() => formatRoutingFacts({ ...facts, roles: null }), routingError);
  assert.throws(() => formatRoutingFacts({ ...facts, roles: [] }), routingError);
  const inherited = Object.create({ chief: facts.roles.chief });
  for (const role of ROLES) if (role !== 'chief') inherited[role] = facts.roles[role];
  assert.throws(() => formatRoutingFacts({ window: facts.window, roles: inherited }), (error) => (
    routingError(error) && /chief/.test(error.message)
  ));
  const broken = { window: facts.window, roles: { ...facts.roles, developer: { harness: Symbol('h'), model: 'm', tier: 'standard' } } };
  assert.throws(() => formatRoutingFacts(broken), (error) => (
    routingError(error) && /developer/.test(error.message) && !/Cannot convert/.test(error.message)
  ));
  const nullFacts = Object.create(null);
  nullFacts.window = facts.window;
  nullFacts.roles = Object.assign(Object.create(null), facts.roles);
  assert.match(formatRoutingFacts(nullFacts), /model-dev/);

  for (const promptText of [null, undefined, 1, false, Symbol('prompt'), Object.create(null), { trimEnd() { return 'nope'; } }]) {
    assert.throws(() => renderRolePrompt(promptText, facts), (error) => (
      error instanceof TypeError && /promptText must be a string/.test(error.message)
    ));
  }
  assert.match(renderRolePrompt('Hello  ', facts), /^Hello\n\n## Routing for this run\n/);
});

test('escalationAttemptBudget and createModelRouter guard env values and unsafe work types', () => {
  assert.equal(escalationAttemptBudget(null), 2);
  assert.equal(escalationAttemptBudget(1), 2);
  assert.equal(escalationAttemptBudget('env'), 2);
  assert.equal(escalationAttemptBudget(Symbol('env')), 2);
  assert.equal(escalationAttemptBudget([]), 2);
  assert.equal(escalationAttemptBudget(Object.create({ RT_DECIDE_MAX: '9' })), 2);
  const nullBudget = Object.create(null);
  nullBudget.RT_DECIDE_MAX = '4';
  assert.equal(escalationAttemptBudget(nullBudget), 4);
  for (const value of [true, false, null, 3, { n: 2 }, [], Symbol('max'), Object.create(null)]) {
    assert.throws(() => escalationAttemptBudget({ RT_DECIDE_MAX: value }), (error) => (
      error instanceof TypeError && error.message === 'RT_DECIDE_MAX must be a positive integer'
    ));
  }

  for (const badEnv of [null, 1, 'env', true, Symbol('env'), [], new Date()]) {
    assert.throws(() => createModelRouter(badEnv), (error) => (
      error instanceof TypeError && error.message === 'RT_ALLOWED_MODELS must contain valid model identifiers'
    ));
  }
  for (const value of [true, false, null, 1, { length: 1 }, [], Symbol('models'), Object.create(null)]) {
    assert.throws(() => createModelRouter({ ...env, RT_ALLOWED_MODELS: value }), (error) => (
      error instanceof TypeError && error.message === 'RT_ALLOWED_MODELS must contain valid model identifiers'
    ));
  }
  const inherited = Object.create({
    RT_ALLOWED_MODELS: env.RT_ALLOWED_MODELS,
    RT_MODEL: env.RT_MODEL,
    RT_REVIEWER_MODEL: env.RT_REVIEWER_MODEL,
    RT_DECIDER_MODEL: env.RT_DECIDER_MODEL,
    RT_CROSSCHECK_MODEL: env.RT_CROSSCHECK_MODEL,
  });
  assert.throws(() => createModelRouter(inherited), /RT_ALLOWED_MODELS must contain valid model identifiers/);
  const nullEnv = Object.create(null);
  Object.assign(nullEnv, env);
  const route = createModelRouter(nullEnv);
  assert.equal(route('chief'), 'vendor/standard-7');
  assert.throws(() => route(Symbol('deployment')), (error) => (
    error instanceof TypeError && error.message === 'Unknown work type: Symbol(deployment)'
  ));
  assert.throws(() => route(Object.create(null)), (error) => (
    error instanceof TypeError && error.message === 'Unknown work type: [object Object]' && !/Cannot convert/.test(error.message)
  ));
  assert.throws(() => route({ toString() { return 'chief'; } }), (error) => (
    error instanceof TypeError && /Unknown work type:/.test(error.message)
  ));
});

const NON_PLAIN = [
  new Date(),
  /re/,
  new Map(),
  new Set(),
  ['standard'],
  Object(1),
  Object('standard'),
  Object(true),
  Object(1n),
];

test('LANE_PROFILES, ROLES, TIERS, and ROLE_ALIASES are frozen and ROLE_ALIASES is null-prototype', () => {
  assert.equal(Object.isFrozen(LANE_PROFILES), true);
  assert.equal(Object.isFrozen(ROLES), true);
  assert.equal(Object.isFrozen(TIERS), true);
  assert.equal(Object.isFrozen(ROLE_ALIASES), true);
  assert.equal(Object.getPrototypeOf(ROLE_ALIASES), null);
  assert.equal(Object.hasOwn(ROLE_ALIASES, 'toString'), false);
  assert.equal(Object.hasOwn(ROLE_ALIASES, 'constructor'), false);
  assert.deepEqual([...LANE_PROFILES], ['standard', 'deep']);
  assert.deepEqual([...TIERS], ['economy', 'standard', 'strong']);
  for (const role of ROLES) assert.equal(ROLE_ALIASES[role], role);
  assert.equal(ROLE_ALIASES['opus-fix'], 'fixer');
  assert.throws(() => { LANE_PROFILES.push('wide'); }, TypeError);
  assert.throws(() => { ROLES.push('deployer'); }, TypeError);
  assert.throws(() => { TIERS.push('max'); }, TypeError);
  assert.throws(() => { ROLE_ALIASES.fixer = 'chief'; }, TypeError);
});

test('routing guards non-plain built-ins, inherited properties, Symbol, and Object.create(null)', () => {
  for (const input of NON_PLAIN) assert.equal(selectLaneProfile(input), 'standard');
  const inheritedLane = Object.create({
    labels: ['ss:complex'],
    failedRounds: 9,
    currentProfile: 'deep',
  });
  assert.equal(selectLaneProfile(inheritedLane), 'standard');
  const nullLane = Object.create(null);
  nullLane.labels = ['rt:complex'];
  assert.equal(selectLaneProfile(nullLane), 'deep');

  for (const config of NON_PLAIN) {
    assert.throws(() => resolveProfileRole(config, 'implementer'), (error) => (
      error instanceof TypeError && /config must be an object/.test(error.message)
    ));
  }
  const base = { harness: 'base-harness', model: 'base-model', effort: 'low', command: 'base-cmd', jsonSchema: true };
  assert.throws(() => resolveProfileRole({ roles: new Date() }, 'implementer'), /config\.roles must be an object/);
  assert.throws(() => resolveProfileRole({ roles: { implementer: new Map([['harness', 'h']]) } }, 'implementer'), /missing role/);
  const inheritedFields = Object.create({ harness: 'evil', model: 'evil', effort: 'evil', command: 'evil', jsonSchema: true });
  assert.deepEqual(resolveProfileRole({ roles: { implementer: inheritedFields } }, 'implementer'), {});
  const poisonedProfile = Object.create({ harness: 'evil', jsonSchema: 'yes', model: 'evil' });
  assert.deepEqual(resolveProfileRole({
    roles: { implementer: base },
    profiles: { deep: poisonedProfile },
  }, 'implementer', 'deep'), {
    harness: 'base-harness',
    model: 'base-model',
    effort: 'low',
    command: 'base-cmd',
    jsonSchema: true,
  });
  assert.equal(resolveProfileRole({
    roles: { implementer: { harness: 'h', model: 'm', jsonSchema: 'yes' } },
    profiles: { deep: { jsonSchema: 1, roles: { implementer: { jsonSchema: Symbol('j') } } } },
  }, 'implementer', 'deep').jsonSchema, undefined);
  assert.equal(resolveProfileRole({
    roles: { implementer: { harness: 'h', model: 'm' } },
    profiles: { deep: { jsonSchema: true } },
  }, 'implementer', 'deep').jsonSchema, true);
  assert.equal(resolveProfileRole({
    roles: { reviewer: { harness: 'h', model: 'm' } },
    profiles: { deep: { jsonSchema: true } },
  }, 'reviewer', 'deep').jsonSchema, undefined);
  const nullRole = Object.create(null);
  nullRole.harness = 'null-h';
  nullRole.model = 'null-m';
  nullRole.jsonSchema = false;
  assert.equal(resolveProfileRole({ roles: { implementer: nullRole } }, 'implementer').jsonSchema, false);

  for (const roles of NON_PLAIN) {
    assert.throws(() => canonicalizeRoles(roles, Symbol('where')), (error) => (
      routingError(error) && /Symbol\(where\) roles must be an object/.test(error.message) && !/Cannot convert/.test(error.message)
    ));
  }
  const frozenRoles = Object.freeze({ fixer: { harness: 'h' }, reviewer: { harness: 'r' } });
  assert.throws(() => canonicalizeRoles(frozenRoles, Object.create(null)), (error) => (
    routingError(error) && /\[object Object\] roles must be an object/.test(error.message)
  ));
  const hostileWhere = { toString() { throw new Error('boom'); } };
  assert.throws(() => canonicalizeRoles(null, hostileWhere), (error) => (
    routingError(error) && /roles must be an object/.test(error.message) && !/boom/.test(error.message) && !/Cannot convert/.test(error.message)
  ));

  const symbolError = new RoutingError(Symbol('bad'));
  assert.equal(symbolError instanceof RoutingError, true);
  assert.equal(symbolError.message, 'routing Symbol(bad)');
  assert.equal(symbolError.code, 'ROUTING_INVALID');
  const nullMessage = new RoutingError(Object.create(null));
  assert.equal(nullMessage.message, 'routing [object Object]');
  assert.equal(new RoutingError({ toString() { throw new Error('nope'); } }).message, 'routing [object Object]');

  for (const config of NON_PLAIN) {
    assert.throws(() => validateRouting(config), (error) => (
      routingError(error) && /configuration must be an object/.test(error.message)
    ));
    assert.throws(() => activeWindow(config, NOW), (error) => (
      routingError(error) && /configuration must be an object/.test(error.message)
    ));
    assert.throws(() => routingFacts(config, NOW), routingError);
    assert.throws(() => formatRoutingFacts(config), (error) => (
      routingError(error) && /routing facts must be an object/.test(error.message)
    ));
  }
  const inheritedVersion = Object.create({ version: 1, windows: table().windows });
  assert.throws(() => validateRouting(inheritedVersion), /version must be 1/);
  const inheritedWindows = Object.assign(Object.create({ windows: table().windows }), { version: 1 });
  assert.throws(() => validateRouting(inheritedWindows), /windows must be a non-empty array/);
  const symbolWindow = table();
  symbolWindow.windows[0].id = Symbol('id');
  assert.throws(() => validateRouting(symbolWindow), (error) => (
    routingError(error) && /non-empty id/.test(error.message) && !/Cannot convert/.test(error.message)
  ));
  const dateEntry = table();
  dateEntry.windows[0].roles.developer = new Date();
  assert.throws(() => validateRouting(dateEntry), /developer/);
  const inheritedTier = table();
  inheritedTier.windows[0].roles.developer = Object.assign(Object.create({ tier: 'standard', harness: 'pi', model: 'm' }), {});
  assert.throws(() => validateRouting(inheritedTier), /developer/);

  const validated = validateRouting(table());
  const inheritedTimes = {
    windows: [Object.assign(Object.create({ from: WINDOW.from, to: WINDOW.to }), { id: 'inherited-times', roles: roles() })],
  };
  assert.throws(() => activeWindow(inheritedTimes, NOW), /no routing window/);
  assert.throws(() => routingFacts(inheritedTimes, NOW), routingError);
  const inheritedId = {
    windows: [Object.assign(Object.create({ id: 'proto-id', roles: roles() }), { from: WINDOW.from, to: WINDOW.to })],
  };
  assert.throws(() => routingFacts(inheritedId, NOW), (error) => (
    routingError(error) && /id and roles/.test(error.message)
  ));
  const nullWindow = Object.assign(Object.create(null), { ...WINDOW, roles: Object.assign(Object.create(null), roles()) });
  const nullConfig = Object.assign(Object.create(null), { version: 1, windows: [nullWindow] });
  assert.equal(validateRouting(nullConfig).windows[0].id, '2026-11');
  assert.equal(routingFacts(nullConfig, NOW).window, '2026-11');

  const facts = routingFacts(validated, NOW);
  const inheritedHarness = Object.create({ harness: 'pi', model: 'model-dev', tier: 'standard' });
  assert.throws(() => formatRoutingFacts({
    window: facts.window,
    roles: { ...facts.roles, developer: inheritedHarness },
  }), (error) => routingError(error) && /developer/.test(error.message));
  assert.throws(() => renderRolePrompt('hello', new Date()), routingError);
  assert.throws(() => renderRolePrompt('hello', Symbol('facts')), routingError);

  for (const env of [new Map(), new Set(), /re/, Object('env'), Object(1), new Date()]) {
    assert.equal(escalationAttemptBudget(env), 2);
    assert.throws(() => createModelRouter(env), (error) => (
      error instanceof TypeError && error.message === 'RT_ALLOWED_MODELS must contain valid model identifiers'
    ));
  }
  const inheritedBudget = Object.create({ RT_DECIDE_MAX: '8' });
  inheritedBudget.other = '1';
  assert.equal(escalationAttemptBudget(inheritedBudget), 2);
});
