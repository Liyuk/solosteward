import assert from 'node:assert/strict';
import test from 'node:test';

import {
  boundReviewDiff,
  checksPhase,
  describeFailedChecks,
  isUnassignedCancelled,
  MAX_REVIEW_DIFF_BYTES,
  matchesRequiredCheck,
  snapshotWorktreeStatus,
  summarizeDiffStat,
} from '../../runtime/lanes/checks.ts';

const NON_OBJECTS = [null, undefined, 'git', 1, true, false, Symbol('value'), 1n];
const BAD_STRINGS = [undefined, null, '', '   ', '\t\n', 'bad\0', '\0', Symbol('text'), 1, true, false, 1n, Object.create(null)];

function completed(name, conclusion, extra = {}) {
  return { name, status: 'completed', conclusion, ...extra };
}

test('snapshotWorktreeStatus prefers porcelainStatus and falls back to status.dirty', async () => {
  const porcelainCalls = [];
  const porcelainGit = {
    async porcelainStatus(worktree) {
      porcelainCalls.push(worktree);
      return [` M ${worktree}`];
    },
    async status() {
      throw new Error('status should not be called');
    },
  };
  assert.deepEqual(await snapshotWorktreeStatus(porcelainGit, '/wt'), [' M /wt']);
  assert.deepEqual(porcelainCalls, ['/wt']);

  const nullProto = Object.create(null);
  nullProto.status = async () => ({ dirty: ['?? new.ts'] });
  assert.deepEqual(await snapshotWorktreeStatus(nullProto, '/wt'), ['?? new.ts']);

  assert.deepEqual(await snapshotWorktreeStatus({ porcelainStatus: null, status: 1 }, '/wt'), []);
  assert.deepEqual(await snapshotWorktreeStatus({}, '/wt'), []);
});

test('snapshotWorktreeStatus guards malformed git, worktree, and status payloads', async () => {
  for (const git of NON_OBJECTS) {
    assert.deepEqual(await snapshotWorktreeStatus(git, '/wt'), []);
  }
  const calls = [];
  const git = {
    async porcelainStatus(worktree) {
      calls.push(worktree);
      return [' M a.ts'];
    },
  };
  for (const worktree of BAD_STRINGS) {
    assert.deepEqual(await snapshotWorktreeStatus(git, worktree), []);
  }
  assert.deepEqual(calls, []);

  const proto = { porcelainStatus: async () => ['inherited'], status: async () => ({ dirty: ['inherited'] }) };
  assert.deepEqual(await snapshotWorktreeStatus(Object.create(proto), '/wt'), []);

  const hostile = Object.create(null);
  Object.defineProperty(hostile, 'porcelainStatus', { get() { throw new TypeError('getter'); } });
  hostile.status = async () => ({ dirty: [' M fallback.ts'] });
  assert.deepEqual(await snapshotWorktreeStatus(hostile, '/wt'), [' M fallback.ts']);

  const mixed = {
    async porcelainStatus() {
      return [' M ok.ts', 1, null, undefined, 'bad\0', Symbol('line'), '?? also.ts'];
    },
  };
  assert.deepEqual(await snapshotWorktreeStatus(mixed, '/wt'), [' M ok.ts', '?? also.ts']);

  const badPayloads = [
    async () => ' M a.ts',
    async () => null,
    async () => ({ dirty: ['nope'] }),
    async () => Symbol('status'),
  ];
  for (const porcelainStatus of badPayloads) {
    assert.deepEqual(await snapshotWorktreeStatus({ porcelainStatus }, '/wt'), []);
  }

  const dirtyProto = { dirty: ['inherited'] };
  assert.deepEqual(await snapshotWorktreeStatus({
    async status() { return Object.create(dirtyProto); },
  }, '/wt'), []);
  assert.deepEqual(await snapshotWorktreeStatus({
    async status() { return null; },
  }, '/wt'), []);
  assert.deepEqual(await snapshotWorktreeStatus({
    async status() { return { stat: 'only' }; },
  }, '/wt'), []);

  assert.deepEqual(await snapshotWorktreeStatus({
    async porcelainStatus() { throw new TypeError('bad payload'); },
  }, '/wt'), []);
  assert.deepEqual(await snapshotWorktreeStatus({
    async porcelainStatus() { throw 'nope'; },
  }, '/wt'), []);
  assert.deepEqual(await snapshotWorktreeStatus({
    async porcelainStatus() { throw new RangeError('range'); },
  }, '/wt'), []);
  await assert.rejects(
    () => snapshotWorktreeStatus({ async porcelainStatus() { throw new Error('git failed'); } }, '/wt'),
    /git failed/,
  );
});

test('matchesRequiredCheck accepts exact and matrix names and rejects malformed inputs', () => {
  assert.equal(matchesRequiredCheck('check', 'check'), true);
  assert.equal(matchesRequiredCheck('check (ubuntu-latest)', 'check'), true);
  assert.equal(matchesRequiredCheck('check (ubuntu-latest)', '  check  '), true);
  assert.equal(matchesRequiredCheck('check-lint', 'check'), false);
  assert.equal(matchesRequiredCheck('checkout', 'check'), false);

  for (const value of BAD_STRINGS) {
    assert.equal(matchesRequiredCheck(value, 'check'), false);
    assert.equal(matchesRequiredCheck('check', value), false);
    assert.equal(matchesRequiredCheck(value, value), false);
  }
  assert.equal(matchesRequiredCheck('check\0 (ubuntu)', 'check'), false);
  assert.equal(matchesRequiredCheck('check', 'check\0'), false);
  assert.equal(matchesRequiredCheck(' (ubuntu-latest)', '   '), false);
});

test('isUnassignedCancelled guards malformed checks and non-finite steps', () => {
  assert.equal(isUnassignedCancelled(completed('ci', 'cancelled', { runnerName: '', stepsCount: 0 })), true);
  assert.equal(isUnassignedCancelled(completed('ci', 'failure', { runnerName: '   ', stepsCount: 0 })), true);
  assert.equal(isUnassignedCancelled(completed('ci', 'cancelled', { runnerName: null })), true);
  assert.equal(isUnassignedCancelled(completed('ci', 'cancelled', { runnerName: 'ubuntu', stepsCount: 0 })), false);
  assert.equal(isUnassignedCancelled(completed('ci', 'cancelled', { runnerName: '', stepsCount: 2 })), false);
  assert.equal(isUnassignedCancelled(completed('ci', 'success', { runnerName: '' })), false);
  assert.equal(isUnassignedCancelled(completed('ci', 'cancelled', { runnerName: '', stepsCount: Number.POSITIVE_INFINITY })), false);

  for (const check of NON_OBJECTS) {
    assert.equal(isUnassignedCancelled(check), false);
  }
  const nullProto = Object.create(null);
  nullProto.status = 'completed';
  nullProto.conclusion = 'cancelled';
  nullProto.runnerName = '';
  nullProto.stepsCount = 0;
  assert.equal(isUnassignedCancelled(nullProto), true);

  const inherited = Object.create({
    status: 'completed',
    conclusion: 'cancelled',
    runnerName: '',
    stepsCount: 0,
  });
  assert.equal(isUnassignedCancelled(inherited), false);

  const throwing = Object.create(null);
  Object.defineProperty(throwing, 'status', { get() { throw new TypeError('status'); } });
  assert.equal(isUnassignedCancelled(throwing), false);

  for (const stepsCount of [Symbol('steps'), 1n, '0', Number.NaN, -1, Object.create(null), null]) {
    assert.equal(isUnassignedCancelled(completed('ci', 'cancelled', { runnerName: '', stepsCount })), true);
  }
  assert.equal(isUnassignedCancelled(completed('ci', 'cancelled', { runnerName: Symbol('runner'), stepsCount: 0 })), true);
  assert.equal(isUnassignedCancelled(completed('ci', 'cancelled', { runnerName: 'bad\0', stepsCount: 0 })), true);
  assert.equal(isUnassignedCancelled(completed('ci', 'cancelled', { runnerName: 4, stepsCount: 3 })), false);
});

test('checksPhase classifies valid checks and skips malformed entries', () => {
  assert.equal(checksPhase([
    completed('check (ubuntu-latest)', 'success'),
    completed('check (macos-latest)', 'success'),
  ], ['check']), 'green');
  assert.equal(checksPhase([
    completed('check (ubuntu-latest)', 'failure'),
    completed('check (macos-latest)', 'success'),
  ], ['check']), 'red');
  assert.equal(checksPhase([
    completed('check (macos-latest)', 'success'),
    { name: 'check (ubuntu-latest)', status: 'in_progress', conclusion: null },
  ], ['check']), 'pending');
  assert.equal(checksPhase([
    completed('ci', 'cancelled', { runnerName: '', stepsCount: 0 }),
  ], ['ci']), 'pending');
  assert.equal(checksPhase([], ['', '   ', null, undefined, 42, 'bad\0', Symbol('req')]), 'green');
  assert.equal(checksPhase(null, ['ci']), 'pending');
  assert.equal(checksPhase([{ name: 'ci', status: 'completed', conclusion: 'success' }], null), 'green');

  assert.equal(checksPhase([
    null,
    undefined,
    'ci',
    1,
    Symbol('check'),
    Object.create(null),
    Object.create({ name: 'ci', status: 'completed', conclusion: 'failure' }),
    completed('ci', 'success'),
  ], ['ci', null, '', Symbol('x')]), 'green');

  const nullProto = Object.create(null);
  nullProto.name = 'ci';
  nullProto.status = 'completed';
  nullProto.conclusion = 'failure';
  assert.equal(checksPhase([nullProto], ['  ci  ']), 'red');

  const throwing = [];
  throwing[Symbol.iterator] = function* () { throw new TypeError('checks'); };
  assert.equal(checksPhase(throwing, ['ci']), 'pending');
  const badRequired = ['ci'];
  badRequired[Symbol.iterator] = function* () { throw new TypeError('required'); };
  assert.equal(checksPhase([completed('ci', 'success')], badRequired), 'pending');
});

test('describeFailedChecks summarizes failures and guards forge payloads', async () => {
  const calls = [];
  const forge = {
    async failedLog(runId) {
      calls.push(runId);
      return `log for ${runId}`;
    },
  };
  const described = await describeFailedChecks([
    completed('lint', 'failure', { runId: '   ' }),
    completed('build', 'failure', { runId: '  42  ' }),
    null,
    { name: Symbol('unit'), status: 'completed', conclusion: 'failure', runId: '9' },
    completed('unit', 'cancelled', { runnerName: '', stepsCount: 0, runId: '7' }),
  ], ['lint', 'build', 'unit', '', null, 'bad\0'], forge);
  assert.deepEqual(calls, ['42']);
  assert.equal(described.summary, 'Check lint (failure)\n\nCheck build (failure):\nlog for 42');
  assert.equal(described.brief, 'lint, build: log for 42');

  const quiet = await describeFailedChecks([
    completed('ci', 'failure', { runId: '1' }),
  ], ['', '   ', null], forge);
  assert.deepEqual(quiet, { summary: 'required CI failed', brief: 'required CI failed' });
  assert.deepEqual(await describeFailedChecks(null, ['ci'], forge), quiet);
  assert.deepEqual(await describeFailedChecks([completed('ci', 'failure', { runId: '1' })], null, forge), quiet);

  const nullForge = Object.create(null);
  nullForge.failedLog = async (runId) => `from ${runId}`;
  const nullProto = await describeFailedChecks([completed('ci', 'failure', { runId: '8' })], ['ci'], nullForge);
  assert.equal(nullProto.brief, 'ci: from 8');

  const inherited = Object.create({ async failedLog() { return 'inherited'; } });
  const skipped = await describeFailedChecks([completed('ci', 'failure', { runId: '8' })], ['ci'], inherited);
  assert.equal(skipped.summary, 'Check ci (failure)');

  for (const badForge of [null, undefined, 'forge', 1, Symbol('forge'), Object.create(null)]) {
    const res = await describeFailedChecks([completed('ci', 'failure', { runId: '8' })], ['ci'], badForge);
    assert.equal(res.summary, 'Check ci (failure)');
    assert.equal(res.brief, 'ci');
  }

  const weirdLogs = [null, undefined, 1, Symbol('log'), Object.create(null)];
  for (const log of weirdLogs) {
    const res = await describeFailedChecks(
      [completed('ci', 'failure', { runId: '8' })],
      ['ci'],
      { async failedLog() { return log; } },
    );
    assert.equal(res.summary, 'Check ci (failure)');
  }
  for (const thrown of ['nope', Symbol('throw'), 1, Object.create(null), new TypeError('log'), new RangeError('log')]) {
    const res = await describeFailedChecks(
      [completed('ci', 'failure', { runId: '8' })],
      ['ci'],
      { async failedLog() { throw thrown; } },
    );
    assert.equal(res.brief, 'ci');
  }
  assert.equal((await describeFailedChecks(
    [completed('ci', 'failure', { runId: 'bad\0' })],
    ['ci'],
    { async failedLog() { throw new Error('should not be called'); } },
  )).summary, 'Check ci (failure)');
});

test('summarizeDiffStat counts hunks and ignores malformed diffs and prototype escapes', () => {
  const diff = [
    'diff --git a/src/app.ts b/src/app.ts',
    '--- a/src/app.ts',
    '+++ b/src/app.ts',
    '@@ -1 +1,2 @@',
    '-a',
    '+b',
    '+c',
  ].join('\n');
  assert.equal(summarizeDiffStat(diff), [
    ' src/app.ts | 3 (+2/-1)',
    ' 1 file changed, 2 insertions(+), 1 deletions(-)',
  ].join('\n'));
  assert.equal(summarizeDiffStat(''), '0 files changed');
  assert.equal(summarizeDiffStat('   \n'), '0 files changed');
  for (const value of BAD_STRINGS) {
    assert.equal(summarizeDiffStat(value), '0 files changed');
  }

  const quoted = [
    'diff --git "a/foo\\tbar.txt" "b/foo\\tbar.txt"',
    '@@ -0,0 +1 @@',
    '+x',
  ].join('\n');
  assert.match(summarizeDiffStat(quoted), /foo\tbar\.txt/);

  const previous = Object.prototype.z;
  Object.prototype.z = 0x21;
  try {
    const escaped = [
      'diff --git "a/foo\\z.txt" "b/foo\\z.txt"',
      '@@ -0,0 +1 @@',
      '+x',
    ].join('\n');
    const stat = summarizeDiffStat(escaped);
    assert.match(stat, /foo\\z\.txt/);
    assert.doesNotMatch(stat, /foo!\.txt/);
  } finally {
    if (previous === undefined) delete Object.prototype.z;
    else Object.prototype.z = previous;
  }

  const lone = `diff --git "a/bad${String.fromCharCode(0xd800)}.txt" "b/bad${String.fromCharCode(0xd800)}.txt"\n@@ -0,0 +1 @@\n+x\n`;
  assert.equal(typeof summarizeDiffStat(lone), 'string');
});

test('boundReviewDiff enforces byte bounds and guards malformed diff and maxBytes', () => {
  const small = 'diff --git a/a.ts b/a.ts\n@@ -1 +1 @@\n-a\n+b\n';
  assert.equal(boundReviewDiff(small), small);
  assert.equal(boundReviewDiff(small, 0), '');
  assert.equal(boundReviewDiff(small, -1), '');
  assert.equal(boundReviewDiff(small, -0.2), '');
  assert.equal(boundReviewDiff(small, 0.9), '');

  for (const maxBytes of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, Symbol('max'), '100', Object.create(null), null, undefined]) {
    assert.equal(boundReviewDiff(small, maxBytes), small);
  }
  for (const diff of BAD_STRINGS) {
    if (typeof diff === 'string') {
      assert.equal(boundReviewDiff(diff, 32), diff);
    } else {
      assert.equal(boundReviewDiff(diff, 32), '');
    }
  }

  const emoji = `diff --git a/e.txt b/e.txt\n@@ -1 +1 @@\n+${'😀'.repeat(80)}\n`;
  const bounded = boundReviewDiff(emoji, 180);
  assert.ok(Buffer.byteLength(bounded, 'utf8') <= 180);
  assert.doesNotThrow(() => new TextDecoder('utf-8', { fatal: true }).decode(Buffer.from(bounded)));
  assert.match(bounded, /exceeded 180 byte inline limit/);

  const oversized = `+${'x'.repeat(MAX_REVIEW_DIFF_BYTES)}\n`;
  const fallback = boundReviewDiff(oversized, Symbol('limit'));
  assert.ok(Buffer.byteLength(fallback, 'utf8') <= MAX_REVIEW_DIFF_BYTES);
  assert.match(fallback, new RegExp(`exceeded ${MAX_REVIEW_DIFF_BYTES} byte inline limit`));
});
