import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { boundReviewDiff, MAX_REVIEW_DIFF_BYTES, runLaneCycle, summarizeDiffStat } from '../../runtime/lanes.ts';
import { defaultProjectConfig } from '../../runtime/project-config.ts';
import { emptyState } from '../../runtime/registry.ts';

function deletedFileDiff(path, lineCount) {
  const removed = Array.from({ length: lineCount }, (_, i) => `-deleted line ${i} ${'x'.repeat(80)}`).join('\n');
  return [
    `diff --git a/${path} b/${path}`,
    'deleted file mode 100644',
    'index 1111111..0000000',
    `--- a/${path}`,
    '+++ /dev/null',
    `@@ -1,${lineCount} +0,0 @@`,
    removed,
    '',
  ].join('\n');
}

function modifiedFileDiff(path, lineCount, char = 'a') {
  const added = Array.from({ length: lineCount }, (_, i) => `+added line ${i} ${char.repeat(80)}`).join('\n');
  return [
    `diff --git a/${path} b/${path}`,
    'index 1111111..2222222 100644',
    `--- a/${path}`,
    `+++ b/${path}`,
    `@@ -1,1 +1,${lineCount} @@`,
    added,
    '',
  ].join('\n');
}

test('boundReviewDiff returns small diffs unchanged', () => {
  const small = modifiedFileDiff('src/app.ts', 5);
  assert.equal(boundReviewDiff(small), small);
});

test('boundReviewDiff collapses deleted-file hunks when diff exceeds limit', () => {
  const bigDeleted = deletedFileDiff('legacy/huge-deleted.txt', 2500);
  const kept = modifiedFileDiff('src/kept.ts', 3);
  const combined = bigDeleted + kept;
  assert.ok(Buffer.byteLength(combined, 'utf8') > MAX_REVIEW_DIFF_BYTES);

  const bounded = boundReviewDiff(combined);
  assert.ok(Buffer.byteLength(bounded, 'utf8') <= MAX_REVIEW_DIFF_BYTES);
  assert.match(bounded, /deleted file hunk collapsed \(2500 deleted lines\)/);
  assert.match(bounded, /git diff/);
  assert.ok(bounded.includes('diff --git a/src/kept.ts b/src/kept.ts'));
  assert.ok(bounded.includes('+added line 0'));
});

test('boundReviewDiff truncates oversized non-deleted diffs and multi-byte UTF-8 within maxBytes', () => {
  const bigAdded = modifiedFileDiff('src/generated.ts', 3000, '€');
  assert.ok(Buffer.byteLength(bigAdded, 'utf8') > MAX_REVIEW_DIFF_BYTES);

  const bounded = boundReviewDiff(bigAdded);
  assert.ok(Buffer.byteLength(bounded, 'utf8') <= MAX_REVIEW_DIFF_BYTES);
  assert.match(bounded, /\[diff truncated: \d+ bytes exceeded \d+ byte inline limit\. Inspect the full diff in the worktree via `git diff`\.\]/);
});

test('boundReviewDiff does not collapse modified files adding ++ /dev/null and counts --- hunk lines in deleted files', () => {
  const deletedSql = [
    'diff --git a/legacy/old.sql b/legacy/old.sql',
    'deleted file mode 100644',
    'index 1111111..0000000',
    '--- a/legacy/old.sql',
    '+++ /dev/null',
    '@@ -1,3 +0,0 @@',
    '--- header comment',
    '-SELECT 1;',
    '--- trailing comment',
    '',
  ].join('\n');
  const modifiedPlusPlus = [
    'diff --git a/docs/notes.txt b/docs/notes.txt',
    'index 1111111..2222222 100644',
    '--- a/docs/notes.txt',
    '+++ b/docs/notes.txt',
    '@@ -1,1 +1,3 @@',
    ' existing',
    '+++ /dev/null',
    '+deleted file mode 100644',
    '',
  ].join('\n');
  const combined = deletedSql + modifiedPlusPlus;
  const maxBytes = Buffer.byteLength(combined, 'utf8') - 1;

  const bounded = boundReviewDiff(combined, maxBytes);
  assert.ok(Buffer.byteLength(bounded, 'utf8') <= maxBytes);
  assert.match(bounded, /deleted file hunk collapsed \(3 deleted lines\)/);
  assert.ok(bounded.includes('diff --git a/docs/notes.txt b/docs/notes.txt'));
  assert.ok(bounded.includes('+++ /dev/null'));
  assert.ok(bounded.includes('+deleted file mode 100644'));
});

test('summarizeDiffStat counts +++ / --- hunk lines accurately and parses git-quoted headers', () => {
  const diff = [
    'diff --git "a/path with spaces.txt" "b/path with spaces.txt"',
    'index 1111111..2222222 100644',
    '--- "a/path with spaces.txt"',
    '+++ "b/path with spaces.txt"',
    '@@ -1,2 +1,2 @@',
    '--- old SQL comment',
    '+++ ++ new marker',
    '+normal addition',
    'diff --git "a/dir/\\"quoted\\"\\\\file.txt" "b/dir/\\"quoted\\"\\\\file.txt"',
    'index 1111111..2222222 100644',
    '--- "a/dir/\\"quoted\\"\\\\file.txt"',
    '+++ "b/dir/\\"quoted\\"\\\\file.txt"',
    '@@ -1,0 +1,1 @@',
    '+hello',
    'diff --git "a/caf\\303\\251.txt" "b/caf\\303\\251.txt"',
    'index 1111111..2222222 100644',
    '--- "a/caf\\303\\251.txt"',
    '+++ "b/caf\\303\\251.txt"',
    '@@ -1,1 +1,0 @@',
    '-bye',
    'diff --git a/plain.txt "b/with\\"quote.txt"',
    'similarity index 100%',
    'rename from plain.txt',
    'rename to "with\\"quote.txt"',
    'diff --git "a/with\\"quote.txt" b/plain2.txt',
    'similarity index 100%',
    'rename from "with\\"quote.txt"',
    'rename to plain2.txt',
    '',
  ].join('\n');

  const stat = summarizeDiffStat(diff);
  assert.equal(stat, [
    ' path with spaces.txt | 3 (+2/-1)',
    ' dir/"quoted"\\file.txt | 1 (+1/-0)',
    ' café.txt | 1 (+0/-1)',
    ' with"quote.txt | 0 (+0/-0)',
    ' plain2.txt | 0 (+0/-0)',
    ' 5 files changed, 3 insertions(+), 2 deletions(-)',
  ].join('\n'));
});

test('boundReviewDiff handles non-positive, NaN, Infinity, and fractional maxBytes', () => {
  const sample = modifiedFileDiff('src/app.ts', 5);
  assert.equal(boundReviewDiff(sample, 0), '');
  assert.equal(boundReviewDiff(sample, -1), '');
  assert.equal(boundReviewDiff(sample, -100), '');
  assert.equal(boundReviewDiff(sample, -Infinity), sample);
  assert.equal(boundReviewDiff(sample, NaN), sample);
  assert.equal(boundReviewDiff(sample, 0.9), '');
  assert.equal(boundReviewDiff(sample, Infinity), sample);

  const longLine = 'a'.repeat(500);
  const fractionalLimit = 200.9;
  const bounded = boundReviewDiff(longLine, fractionalLimit);
  assert.ok(Buffer.byteLength(bounded, 'utf8') <= Math.floor(fractionalLimit));
  assert.match(bounded, /exceeded 200 byte inline limit/);
});

test('summarizeDiffStat preserves non-BMP characters in quoted git paths', () => {
  const diff = [
    'diff --git "a/dir/😀 rocket 🚀.txt" "b/dir/😀 rocket 🚀.txt"',
    'index 1111111..2222222 100644',
    '--- "a/dir/😀 rocket 🚀.txt"',
    '+++ "b/dir/😀 rocket 🚀.txt"',
    '@@ -1,0 +1,1 @@',
    '+hello',
    '',
  ].join('\n');

  const stat = summarizeDiffStat(diff);
  assert.equal(stat, [
    ' dir/😀 rocket 🚀.txt | 1 (+1/-0)',
    ' 1 file changed, 1 insertions(+), 0 deletions(-)',
  ].join('\n'));
});

test('summarizeDiffStat and boundReviewDiff handle CRLF diffs cleanly', () => {
  const crlfDiff = [
    'diff --git a/src/plain.ts b/src/plain.ts',
    'index 1111111..2222222 100644',
    '--- a/src/plain.ts',
    '+++ b/src/plain.ts',
    '@@ -1,1 +1,2 @@',
    '-old',
    '+new',
    '+more',
    'diff --git "a/dir/with space.txt" "b/dir/with space.txt"',
    'index 1111111..2222222 100644',
    '--- "a/dir/with space.txt"',
    '+++ "b/dir/with space.txt"',
    '@@ -1,0 +1,1 @@',
    '+hi',
    'diff --git a/assets/logo.png b/assets/logo.png',
    'index 1111111..2222222 100644',
    'GIT binary patch',
    'literal 4',
    'LcmZ',
    'diff --git a/legacy/gone.txt b/legacy/gone.txt',
    'index 1111111..0000000 100644',
    '--- a/legacy/gone.txt',
    '+++ /dev/null',
    '@@ -1,2 +0,0 @@',
    '-line one',
    '-line two',
    '',
  ].join('\r\n');

  const stat = summarizeDiffStat(crlfDiff);
  assert.equal(stat, [
    ' src/plain.ts | 3 (+2/-1)',
    ' dir/with space.txt | 1 (+1/-0)',
    ' assets/logo.png | Bin',
    ' legacy/gone.txt | 2 (+0/-2)',
    ' 4 files changed, 3 insertions(+), 3 deletions(-)',
  ].join('\n'));
  assert.ok(!stat.includes('\r'));

  const deletedCrlf = [
    'diff --git a/legacy/old.txt b/legacy/old.txt',
    'index 1111111..0000000 100644',
    '--- a/legacy/old.txt',
    '+++ /dev/null',
    '@@ -1,3 +0,0 @@',
    '-first deleted line ' + 'x'.repeat(100),
    '-second deleted line ' + 'x'.repeat(100),
    '-third deleted line ' + 'x'.repeat(100),
    '',
  ].join('\r\n');
  const maxBytes = Buffer.byteLength(deletedCrlf, 'utf8') - 1;
  const bounded = boundReviewDiff(deletedCrlf, maxBytes);
  assert.ok(Buffer.byteLength(bounded, 'utf8') <= maxBytes);
  assert.match(bounded, /^diff --git a\/legacy\/old\.txt b\/legacy\/old\.txt\n\[deleted file hunk collapsed \(3 deleted lines\);/);
  assert.ok(!bounded.includes('\r'));
});

test('boundReviewDiff does not split UTF-16 surrogate pairs when truncating without newline fallback', () => {
  const emojiDiff = '😀'.repeat(100);
  const originalBytes = Buffer.byteLength(emojiDiff, 'utf8');
  for (let offset = 0; offset < 4; offset += 1) {
    const maxBytes = 200 + offset;
    const bounded = boundReviewDiff(emojiDiff, maxBytes);
    assert.ok(Buffer.byteLength(bounded, 'utf8') <= maxBytes);
    assert.equal(Buffer.from(bounded, 'utf8').toString('utf8'), bounded);
    assert.ok(!/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(bounded));
    assert.match(bounded, new RegExp(`\\[diff truncated: ${originalBytes} bytes exceeded ${maxBytes} byte inline limit\\.`));
  }
});

test('review() bounds a >1.6 MB PR diff before spawning agy reviewer', async () => {
  const root = mkdtempSync(join(tmpdir(), 'rt-review-large-diff-'));
  try {
    const state = emptyState(1);
    const config = defaultProjectConfig();
    config.lanes = 1;
    config.requiredChecks = [];
    for (const name of ['implementer', 'reviewer', 'fixer', 'splitter']) {
      config.roles[name] = { harness: 'agy', model: 'fake-model', effort: 'low' };
    }

    const issue = {
      number: 1011,
      title: 'Bound large PR diffs in review()',
      body: 'Keep reviewer prompt below ARG_MAX.',
      labels: ['rt:go', 'rt:wip'],
      state: 'open',
      createdAt: '2026-12-10T00:00:00.000Z',
    };
    const pr = {
      number: 1007,
      branch: 'rt/1011',
      headSha: 'head-1011',
      merged: false,
      body: 'Closes #1011\n',
      mergeable: 'MERGEABLE',
      mergeStateStatus: 'CLEAN',
    };

    state.lanes[0] = {
      ...state.lanes[0],
      issue: 1011,
      title: issue.title,
      stage: 'review',
      fixRound: 0,
      failedRounds: 0,
      startedAt: '2026-12-10T00:00:00.000Z',
      pr: 1007,
      head: 'head-1011',
      reviewedHead: null,
    };

    // > 1.64 MB diff (mix of deleted files + large added file)
    const hugeDiff = deletedFileDiff('old/archive.sql', 18000) + modifiedFileDiff('src/main.ts', 5000);
    assert.ok(Buffer.byteLength(hugeDiff, 'utf8') > 1_640_000);

    const spawnCalls = [];
    const spawn = (command, args) => {
      spawnCalls.push({ command, args });
      const handle = {
        stdout: { on(event, fn) { if (event === 'data') handle.onOut = fn; } },
        stderr: { on() {} },
        on(event, fn) { if (event === 'close') handle.onClose = fn; },
        kill() {},
      };
      queueMicrotask(() => {
        if (command === 'agy' && args[0] === 'usage') {
          handle.onOut?.(Buffer.from(''));
          handle.onClose?.(0, null);
          return;
        }
        handle.onOut?.(Buffer.from(JSON.stringify({
          status: 'SUCCESS',
          structured_output: {
            runId: 'rev-1011',
            status: 'ok',
            verdict: 'pass',
            head: 'head-1011',
            artifacts: [],
            evidence: ['checked'],
            usage: { input: 10, output: 5, parseOk: true },
          },
          usage: { input_tokens: 10, output_tokens: 5, thinking_tokens: 0, cache_read_tokens: 0, total_tokens: 15 },
        })));
        handle.onClose?.(0, null);
      });
      return handle;
    };

    let mergedPr = null;
    const forge = {
      async listIssues() { return [issue]; },
      async openPull() { return pr; },
      async findPull() { return pr; },
      async checks() { return []; },
      async rerunChecks() {},
      async diff() { return hugeDiff; },
      async merge(number) { mergedPr = number; },
      async comment() {},
      async block() {},
      async label() {},
      async defaultBranch() { return 'main'; },
      async defaultHead() { return 'main-sha'; },
    };

    const git = {
      async ensureWorktree() { return join(root, 'wt'); },
      async removeWorktree() {},
      async head() { return 'head-1011'; },
      async commitAll() { return 'head-1011'; },
      async pushLane() {},
      async updateFromDefault() { return { status: 'ok', head: 'head-1011' }; },
      async resetToDefault() { return 'main-sha'; },
      async diffStat() { return { files: 1, lines: 10 }; },
      async changedFiles() { return ['src/main.ts']; },
    };

    await runLaneCycle({ state, config, forge, git, spawn, save: async () => {} });

    const reviewerCall = spawnCalls.find((c) => c.command === 'agy' && c.args.includes('-p'));
    assert.ok(reviewerCall, 'expected agy reviewer spawn call');
    const promptIdx = reviewerCall.args.indexOf('-p');
    const prompt = reviewerCall.args[promptIdx + 1];
    assert.ok(Buffer.byteLength(prompt, 'utf8') <= MAX_REVIEW_DIFF_BYTES + 4096);
    assert.match(prompt, /git diff/);
    assert.equal(mergedPr, 1007);
    assert.equal(state.lanes[0].stage, 'idle');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
