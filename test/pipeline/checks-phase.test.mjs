import assert from 'node:assert/strict';
import test from 'node:test';

import { checksPhase, matchesRequiredCheck } from '../../runtime/lanes.ts';
import { describeFailedChecks } from '../../runtime/lanes/checks.ts';

test('matchesRequiredCheck accepts exact and matrix-suffixed names', () => {
  assert.equal(matchesRequiredCheck('check', 'check'), true);
  assert.equal(matchesRequiredCheck('check (ubuntu-latest)', 'check'), true);
  assert.equal(matchesRequiredCheck('check (macos-latest)', 'check'), true);
  assert.equal(matchesRequiredCheck('check-lint', 'check'), false);
  assert.equal(matchesRequiredCheck('checkout', 'check'), false);
  assert.equal(matchesRequiredCheck('check (ubuntu-latest)', 'check (ubuntu-latest)'), true);
});

test('checksPhase is green when every matrix variant of a required name succeeded', () => {
  assert.equal(checksPhase([
    { name: 'check (ubuntu-latest)', status: 'completed', conclusion: 'success' },
    { name: 'check (macos-latest)', status: 'completed', conclusion: 'success' },
  ], ['check']), 'green');
});

test('checksPhase is red when any matrix variant failed', () => {
  assert.equal(checksPhase([
    { name: 'check (ubuntu-latest)', status: 'completed', conclusion: 'failure' },
    { name: 'check (macos-latest)', status: 'completed', conclusion: 'success' },
  ], ['check']), 'red');
});

test('checksPhase stays pending when a matrix variant is still running or missing', () => {
  assert.equal(checksPhase([
    { name: 'check (macos-latest)', status: 'completed', conclusion: 'success' },
    { name: 'check (ubuntu-latest)', status: 'in_progress', conclusion: null },
  ], ['check']), 'pending');
  assert.equal(checksPhase([
    { name: 'Validate and build', status: 'completed', conclusion: 'failure' },
  ], ['check']), 'pending');
});

test('checksPhase still matches a non-matrix required name exactly', () => {
  assert.equal(checksPhase([
    { name: 'ci', status: 'completed', conclusion: 'success' },
  ], ['ci']), 'green');
  assert.equal(checksPhase([
    { name: 'ci (extra)', status: 'completed', conclusion: 'success' },
  ], ['ci']), 'green');
  assert.equal(checksPhase([
    { name: 'ci-nightly', status: 'completed', conclusion: 'success' },
  ], ['ci']), 'pending');
});

test('matchesRequiredCheck returns false for non-string or blank required names', () => {
  assert.equal(matchesRequiredCheck('check', ''), false);
  assert.equal(matchesRequiredCheck('check', '   '), false);
  assert.equal(matchesRequiredCheck('check', '\t\n'), false);
  assert.equal(matchesRequiredCheck('check', null), false);
  assert.equal(matchesRequiredCheck('check', undefined), false);
  assert.equal(matchesRequiredCheck('check', 123), false);
  assert.equal(matchesRequiredCheck(null, 'check'), false);
  assert.equal(matchesRequiredCheck(undefined, 'check'), false);
  assert.equal(matchesRequiredCheck(123, 'check'), false);
});

test('checksPhase ignores blank/non-string required entries and guards non-array inputs', () => {
  assert.equal(checksPhase([], ['', '   ', null, undefined, 42]), 'green');
  assert.equal(checksPhase([
    { name: 'ci', status: 'completed', conclusion: 'success' },
  ], ['', 'ci', '   ', null]), 'green');
  assert.equal(checksPhase([
    { name: 'ci', status: 'completed', conclusion: 'failure' },
  ], ['', 'ci', '   ']), 'red');
  assert.equal(checksPhase(null, ['ci']), 'pending');
  assert.equal(checksPhase([{ name: 'ci', status: 'completed', conclusion: 'success' }], null), 'green');
});

test('describeFailedChecks ignores blank/non-string required entries and guards non-array inputs', async () => {
  const forge = { async failedLog() { return 'boom'; } };
  const res1 = await describeFailedChecks([
    { name: 'ci', status: 'completed', conclusion: 'failure', runId: '1' },
  ], ['', '   ', null], forge);
  assert.deepEqual(res1, { summary: 'required CI failed', brief: 'required CI failed' });

  const res2 = await describeFailedChecks([
    { name: 'ci', status: 'completed', conclusion: 'failure', runId: '1' },
  ], ['', 'ci', '   '], forge);
  assert.equal(res2.brief, 'ci: boom');

  const res3 = await describeFailedChecks(null, ['ci'], forge);
  assert.deepEqual(res3, { summary: 'required CI failed', brief: 'required CI failed' });

  const res4 = await describeFailedChecks([
    { name: 'ci', status: 'completed', conclusion: 'failure', runId: '1' },
  ], null, forge);
  assert.deepEqual(res4, { summary: 'required CI failed', brief: 'required CI failed' });
});
