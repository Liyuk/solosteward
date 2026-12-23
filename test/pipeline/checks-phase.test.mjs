import assert from 'node:assert/strict';
import test from 'node:test';

import { checksPhase, matchesRequiredCheck } from '../../runtime/lanes.ts';
import {
  boundReviewDiff,
  describeFailedChecks,
  isUnassignedCancelled,
  MAX_REVIEW_DIFF_BYTES,
  summarizeDiffStat,
} from '../../runtime/lanes/checks.ts';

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

test('matchesRequiredCheck trims required and never matches blank against " (" prefix', () => {
  assert.equal(matchesRequiredCheck('check', '  check  '), true);
  assert.equal(matchesRequiredCheck('check (ubuntu-latest)', '  check  '), true);
  assert.equal(matchesRequiredCheck(' (ubuntu-latest)', ''), false);
  assert.equal(matchesRequiredCheck(' (ubuntu-latest)', '   '), false);
  assert.equal(checksPhase([
    { name: ' (ubuntu-latest)', status: 'completed', conclusion: 'failure' },
  ], ['   ']), 'green');
  assert.equal(checksPhase([
    { name: 'ci (linux)', status: 'completed', conclusion: 'success' },
  ], ['  ci  ']), 'green');
});

test('isUnassignedCancelled treats whitespace-only runnerName as unassigned', () => {
  assert.equal(isUnassignedCancelled({
    name: 'ci',
    status: 'completed',
    conclusion: 'cancelled',
    runnerName: '   ',
  }), true);
  assert.equal(isUnassignedCancelled({
    name: 'ci',
    status: 'completed',
    conclusion: 'failure',
    runnerName: '\t  ',
    stepsCount: 0,
  }), true);
  assert.equal(isUnassignedCancelled({
    name: 'ci',
    status: 'completed',
    conclusion: 'cancelled',
    runnerName: '   ',
    stepsCount: 2,
  }), false);
  assert.equal(isUnassignedCancelled({
    name: 'ci',
    status: 'completed',
    conclusion: 'cancelled',
    runnerName: 'ubuntu-latest',
    stepsCount: 0,
  }), false);
});

test('describeFailedChecks trims runId and skips forge.failedLog when blank', async () => {
  const calls = [];
  const forge = {
    async failedLog(runId) {
      calls.push(runId);
      return `log for ${runId}`;
    },
  };
  const res = await describeFailedChecks([
    { name: 'lint', status: 'completed', conclusion: 'failure', runId: '   ' },
    { name: 'build', status: 'completed', conclusion: 'failure', runId: '  42  ' },
    { name: 'unit', status: 'completed', conclusion: 'failure', runId: '' },
  ], ['lint', 'build', 'unit'], forge);

  assert.deepEqual(calls, ['42']);
  assert.equal(res.summary, 'Check lint (failure)\n\nCheck build (failure):\nlog for 42\n\nCheck unit (failure)');
  assert.equal(res.brief, 'lint, build, unit: log for 42');
});

test('summarizeDiffStat handles CRLF diffs including binary patches', () => {
  const crlfDiff = [
    'diff --git a/src/app.ts b/src/app.ts',
    'index 1111111..2222222 100644',
    '--- a/src/app.ts',
    '+++ b/src/app.ts',
    '@@ -1,2 +1,3 @@',
    ' const a = 1;',
    '-const b = 2;',
    '+const b = 3;',
    '+const c = 4;',
    'diff --git a/assets/logo.bin b/assets/logo.bin',
    'GIT binary patch',
    'literal 10',
    'abc',
    '',
  ].join('\r\n');

  const stat = summarizeDiffStat(crlfDiff);
  assert.equal(
    stat,
    [
      ' src/app.ts | 3 (+2/-1)',
      ' assets/logo.bin | Bin',
      ' 2 files changed, 2 insertions(+), 1 deletions(-)',
    ].join('\n'),
  );
});

test('boundReviewDiff collapses deleted files in CRLF diffs', () => {
  const deletedLines = Array.from({ length: 40 }, (_, i) => `-line ${i + 1}`);
  const crlfDiff = [
    'diff --git a/old.txt b/old.txt',
    'index 1111111..0000000',
    '--- a/old.txt',
    '+++ /dev/null',
    '@@ -1,40 +0,0 @@',
    ...deletedLines,
    '',
  ].join('\r\n');

  const bounded = boundReviewDiff(crlfDiff, 250);
  assert.match(bounded, /^diff --git a\/old\.txt b\/old\.txt\n/);
  assert.match(bounded, /\[deleted file hunk collapsed \(40 deleted lines\)/);
});

test('boundReviewDiff handles non-finite, non-positive, and fractional maxBytes', () => {
  const smallDiff = 'diff --git a/a.ts b/a.ts\n@@ -1 +1 @@\n-a\n+b\n';
  assert.equal(boundReviewDiff(smallDiff, 0), '');
  assert.equal(boundReviewDiff(smallDiff, -1), '');
  assert.equal(boundReviewDiff(smallDiff, -100), '');
  assert.equal(boundReviewDiff(smallDiff, 0.9), '');

  const bigDiff = 'diff --git a/big.txt b/big.txt\n@@ -1 +1 @@\n' + '+x\n'.repeat(MAX_REVIEW_DIFF_BYTES / 2);
  for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
    const out = boundReviewDiff(bigDiff, bad);
    assert.ok(out.includes(`exceeded ${MAX_REVIEW_DIFF_BYTES} byte inline limit`), `expected fallback limit for ${bad}`);
    assert.ok(Buffer.byteLength(out, 'utf8') <= MAX_REVIEW_DIFF_BYTES);
  }

  const tiny = boundReviewDiff(smallDiff, 10.9);
  assert.ok(Buffer.byteLength(tiny, 'utf8') <= 10);
});
