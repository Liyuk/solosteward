import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  ROLES, RoutingError, activeWindow, createModelRouter, escalationAttemptBudget, formatRoutingFacts, loadRouting, resolveProfileRole, resolveRole, routingFacts, selectLaneProfile, validateRouting,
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
