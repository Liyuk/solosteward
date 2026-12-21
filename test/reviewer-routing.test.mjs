import test from 'node:test';
import assert from 'node:assert/strict';
import { createModelRouter, routingFacts, validateRouting } from '../runtime/routing.ts';

const ALLOWED = 'vendor/standard-7,vendor/developer-7,vendor/reviewer-7';
const ESCALATION = { RT_DECIDER_MODEL: 'vendor/standard-7', RT_CROSSCHECK_MODEL: 'vendor/standard-7' };
const entry = (model, tier = 'standard') => ({ harness: 'pi', model, tier });

test('reviewer and developer routes resolve to their own configured models', () => {
  const route = createModelRouter({ ...ESCALATION, RT_MODEL: 'vendor/standard-7', RT_DEVELOPER_MODEL: 'vendor/developer-7', RT_REVIEWER_MODEL: 'vendor/reviewer-7', RT_ALLOWED_MODELS: ALLOWED });
  assert.equal(route('development'), 'vendor/developer-7');
  assert.equal(route('review'), 'vendor/reviewer-7');
  assert.notEqual(route('review'), route('development'));
});

test('reviewer and developer fall back to RT_MODEL when unset', () => {
  const route = createModelRouter({ ...ESCALATION, RT_MODEL: 'vendor/standard-7', RT_ALLOWED_MODELS: ALLOWED });
  assert.equal(route('development'), 'vendor/standard-7');
  assert.equal(route('review'), 'vendor/standard-7');
});

test('the routing window gives the reviewer a harness and model separate from the developer', () => {
  const window = { id: 'w', from: '2000-01-01T00:00:00Z', to: '2100-01-01T00:00:00Z', roles: {
    chief: entry('m-chief'), researcher: entry('m-research'), developer: entry('m-dev'), fixer: entry('m-fix'),
    reviewer: entry('m-review', 'strong'), verifier: entry('m-verify'), security: entry('m-sec', 'strong'),
  } };
  const facts = routingFacts(validateRouting({ version: 1, windows: [window] }), new Date('2026-01-01T00:00:00Z'));
  assert.equal(facts.roles.reviewer.model, 'm-review');
  assert.notEqual(facts.roles.reviewer.model, facts.roles.developer.model);
});
