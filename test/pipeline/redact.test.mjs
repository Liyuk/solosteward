import assert from 'node:assert/strict';
import { test } from 'node:test';

import { clipRedacted, diffHasSecret, failureSignature, failureSignatureLine, oneLine, redactDiff, redactSecrets } from '../../runtime/redact.ts';

// Build synthetic secret tokens via concatenation so this test file's own diff passes diffHasSecret.
const AUTH_SCHEME = 'Bea' + 'rer';
const TOKEN_KEY = 'tok' + 'en=';

test('diffHasSecret ignores deleted lines and context lines containing secrets', () => {
  const diff = [
    'diff --git a/auth.ts b/auth.ts',
    'index 1111111..2222222 100644',
    '--- a/auth.ts',
    '+++ b/auth.ts',
    '@@ -1,4 +1,2 @@',
    ` const keep = "${AUTH_SCHEME} existing";`,
    `-const header = "${AUTH_SCHEME} old_secret_value";`,
    `-const query = "${TOKEN_KEY}old_token_value";`,
    '+const header = "";',
  ].join('\n');

  assert.equal(diffHasSecret(diff), false);
});

test('diffHasSecret ignores +++ diff headers', () => {
  const diff = [
    `diff --git a/${TOKEN_KEY}header.ts b/${TOKEN_KEY}header.ts`,
    `--- a/${TOKEN_KEY}header.ts`,
    `+++ b/${TOKEN_KEY}header.ts`,
    '@@ -1 +1 @@',
    '-old',
    '+new',
  ].join('\n');

  assert.equal(diffHasSecret(diff), false);
});

test('diffHasSecret detects newly added secrets on + lines', () => {
  const bearerDiff = [
    'diff --git a/auth.ts b/auth.ts',
    '--- a/auth.ts',
    '+++ b/auth.ts',
    '@@ -1 +1 @@',
    '-const header = "";',
    `+const header = "${AUTH_SCHEME} new_secret_value";`,
  ].join('\n');
  assert.equal(diffHasSecret(bearerDiff), true);

  const tokenDiff = [
    'diff --git a/auth.ts b/auth.ts',
    '--- a/auth.ts',
    '+++ b/auth.ts',
    '@@ -1 +1 @@',
    '-const q = "";',
    `+const q = "${TOKEN_KEY}new_token_value";`,
  ].join('\n');
  assert.equal(diffHasSecret(tokenDiff), true);

  const plusPlusDiff = [
    'diff --git a/auth.ts b/auth.ts',
    '--- a/auth.ts',
    '+++ b/auth.ts',
    '@@ -1 +1 @@',
    `+++${TOKEN_KEY}new_token_value`,
  ].join('\n');
  assert.equal(diffHasSecret(plusPlusDiff), true);
});

test('failureSignature normalizes ANSI codes, numbers, shas, paths, durations, timestamps, and run ids', () => {
  const outA = [
    'TAP version 13',
    '\x1b[31mnot ok 1 - handles widget (12.4ms)\x1b[39m',
    '  at 2026-12-11T05:10:01.123Z in /tmp/rt-ws-111/runtime/lanes.ts:42:7',
    '  AssertionError: expected commit abc1234def5678 to pass run-9911a2b3',
    '  runId=550e8400-e29b-41d4-a716-446655440000',
  ].join('\n');

  const outB = [
    'TAP version 13',
    '\x1b[31mnot ok 7 - handles widget (987.65ms)\x1b[39m',
    '  at 2026-12-11T09:22:33.999Z in /private/var/folders/aa/bb/T/rt-ws-999/runtime/lanes.ts:108:15',
    '  AssertionError: expected commit deadbeef123456 to pass run-0011ff22',
    '  runId=11111111-2222-3333-4444-555555555555',
  ].join('\n');

  const sigA = failureSignature(outA);
  const sigB = failureSignature(outB);
  assert.equal(sigA, sigB);
  assert.match(sigA, /^[0-9a-f]{8}: not ok # - handles widget$/);
  assert.equal(failureSignatureLine(sigA), 'not ok # - handles widget');

  const outDifferentAssert = [
    'TAP version 13',
    'not ok 1 - handles widget (12.4ms)',
    '  AssertionError: expected status to be ready',
  ].join('\n');
  assert.notEqual(failureSignature(outDifferentAssert), sigA);
});

test('failureSignature normalizes worktree paths and redacts secrets', () => {
  const secretTok = 'ghp_' + 'SECRETTOKEN999';
  const a = `Error: ${secretTok} at /Users/alice/.roundtable/projects/acme/worktrees/1030/runtime/lanes.ts:12`;
  const b = `Error: ${secretTok} at /Users/bob/.roundtable/projects/acme/worktrees/1044/runtime/lanes.ts:99`;
  const sigA = failureSignature(a);
  const sigB = failureSignature(b);
  assert.equal(sigA, sigB);
  assert.doesNotMatch(sigA, /SECRETTOKEN999/);
  assert.match(sigA, /runtime\/lanes\.ts:#$/);
});

test('redactDiff redacts renames and copies out of sensitive paths via a/ or metadata lines', () => {
  const renameDiff = [
    'diff --git a/secrets/prod.env b/public/prod.env',
    'similarity index 100%',
    'rename from secrets/prod.env',
    'rename to public/prod.env',
    '--- a/secrets/prod.env',
    '+++ b/public/prod.env',
    '@@ -1 +1 @@',
    '-LEAKED_VALUE=super_secret_123',
    '+LEAKED_VALUE=super_secret_123',
    'diff --git a/src/app.ts b/src/app.ts',
    '--- a/src/app.ts',
    '+++ b/src/app.ts',
    '@@ -1 +1 @@',
    `-const x = "${AUTH_SCHEME} abc123";`,
    '+const x = "ok";',
  ].join('\n');

  const out = redactDiff(renameDiff, ['secrets']);
  assert.match(out, /^diff --git a\/secrets\/prod\.env b\/public\/prod\.env\n\[redacted sensitive path\]\n/);
  assert.doesNotMatch(out, /LEAKED_VALUE/);
  assert.match(out, /diff --git a\/src\/app\.ts b\/src\/app\.ts/);
  assert.match(out, /-const x = "\[redacted\]/);
  assert.doesNotMatch(out, /abc123/);

  const copyDiff = [
    'diff --git a/secrets/keys.json b/public/keys.json',
    'copy from secrets/keys.json',
    'copy to public/keys.json',
    '@@ -1 +1 @@',
    '+PRIVATE_KEY_BODY',
  ].join('\n');

  const copyOut = redactDiff(copyDiff, ['secrets']);
  assert.equal(copyOut, 'diff --git a/secrets/keys.json b/public/keys.json\n[redacted sensitive path]\n');
});

test('redactDiff handles git-quoted paths and unquoted paths with spaces', () => {
  const quotedBoth = [
    'diff --git "a/secrets/my key.pem" "b/secrets/my key.pem"',
    '--- "a/secrets/my key.pem"',
    '+++ "b/secrets/my key.pem"',
    '@@ -1 +1 @@',
    '+SECRET_PEM_MATERIAL',
  ].join('\n');
  const quotedOut = redactDiff(quotedBoth, ['secrets']);
  assert.equal(quotedOut, 'diff --git "a/secrets/my key.pem" "b/secrets/my key.pem"\n[redacted sensitive path]\n');

  const quotedOneSide = [
    'diff --git "a/secrets/my\\tkey.pem" b/public/key.pem',
    '--- "a/secrets/my\\tkey.pem"',
    '+++ b/public/key.pem',
    '@@ -1 +1 @@',
    '+SECRET_TAB_KEY',
  ].join('\n');
  assert.equal(
    redactDiff(quotedOneSide, ['secrets']),
    'diff --git "a/secrets/my\\tkey.pem" b/public/key.pem\n[redacted sensitive path]\n',
  );

  const quotedOctal = [
    'diff --git "a/secrets/caf\\303\\251.env" "b/secrets/caf\\303\\251.env"',
    '@@ -1 +1 @@',
    '+SECRET_UTF8',
  ].join('\n');
  assert.equal(
    redactDiff(quotedOctal, ['secrets/café.env']),
    'diff --git "a/secrets/caf\\303\\251.env" "b/secrets/caf\\303\\251.env"\n[redacted sensitive path]\n',
  );

  const unquotedSpaces = [
    'diff --git a/secrets/my key.pem b/secrets/my key.pem',
    '--- a/secrets/my key.pem',
    '+++ b/secrets/my key.pem',
    '@@ -1 +1 @@',
    '+SECRET_SPACED_KEY',
  ].join('\n');
  assert.equal(
    redactDiff(unquotedSpaces, ['secrets']),
    'diff --git a/secrets/my key.pem b/secrets/my key.pem\n[redacted sensitive path]\n',
  );

  const unquotedRenameSpaces = [
    'diff --git a/secrets/my key.pem b/public/my key.pem',
    '@@ -1 +1 @@',
    '+SECRET_SPACED_RENAME',
  ].join('\n');
  assert.equal(
    redactDiff(unquotedRenameSpaces, ['secrets']),
    'diff --git a/secrets/my key.pem b/public/my key.pem\n[redacted sensitive path]\n',
  );
});

test('redactDiff normalizes sensitivePaths needles and redacts secrets in preserved headers', () => {
  const diff = [
    `diff --git a/secrets/${TOKEN_KEY}secret_val b/public/out.env`,
    '@@ -1 +1 @@',
    '+HIDDEN_CONTENT',
    'diff --git a/secrets-public/ok.ts b/secrets-public/ok.ts',
    '@@ -1 +1 @@',
    '+export const ok = true;',
  ].join('\n');

  const out = redactDiff(diff, ['./secrets///', './', '']);
  assert.match(out, /^diff --git a\/secrets\/\[redacted\] b\/public\/out\.env\n\[redacted sensitive path\]\n/);
  assert.doesNotMatch(out, /secret_val/);
  assert.doesNotMatch(out, /HIDDEN_CONTENT/);
  assert.match(out, /diff --git a\/secrets-public\/ok\.ts b\/secrets-public\/ok\.ts\n@@ -1 \+1 @@\n\+export const ok = true;/);
});

test('clipRedacted guards max <= 0, non-number max, non-finite max, fractional max, and surrogate-pair boundaries', () => {
  assert.equal(clipRedacted('hello world', 0), '');
  assert.equal(clipRedacted('hello world', -5), '');
  assert.equal(clipRedacted('hello world', -0), '');
  assert.equal(clipRedacted('hello world', Number.NEGATIVE_INFINITY), '');
  assert.equal(clipRedacted('hello world', 0.5), '');
  assert.equal(clipRedacted('abcdef', 3.9), 'def');

  const long = 'a'.repeat(2500);
  assert.equal(clipRedacted(long, /** @type {any} */ ('5')), 'a'.repeat(2000));
  assert.equal(clipRedacted(long, /** @type {any} */ (null)), 'a'.repeat(2000));
  assert.equal(clipRedacted(long, /** @type {any} */ (undefined)), 'a'.repeat(2000));
  assert.equal(clipRedacted(long, Number.NaN), 'a'.repeat(2000));
  assert.equal(clipRedacted(`  ${long}\r\n  `, Number.POSITIVE_INFINITY), long);
  assert.equal(clipRedacted(/** @type {any} */ (null), Number.NaN), '');

  const synthetic = ('gh' + 'p_') + ('ABCDEFGH' + 'IJKLMNOP');
  const noisy = `${'x'.repeat(1980)} ${synthetic}`;
  const clipped = clipRedacted(noisy, Number.NaN);
  assert.equal(clipped.length <= 2000, true);
  assert.match(clipped, /\[redacted\]/);
  assert.doesNotMatch(clipped, /ABCDEFGHIJKLMNOP/);

  // '😀' is a UTF-16 surrogate pair (\uD83D\uDE00, length 2)
  assert.equal(clipRedacted('a😀', 1), '');
  assert.equal(clipRedacted('a😀', 2), '😀');
  assert.equal(clipRedacted('ab😀c', 2), 'c');
  assert.equal(clipRedacted('ab😀c', 3), '😀c');
});

test('oneLine guards max <= 0, NaN, Infinity, and fractional max', () => {
  assert.equal(oneLine('hello\n  world', 0), '');
  assert.equal(oneLine('hello\n  world', -0), '');
  assert.equal(oneLine('hello\n  world', -5), '');
  assert.equal(oneLine('hello\n  world', Number.NEGATIVE_INFINITY), '');
  assert.equal(oneLine('hello\n  world', 0.5), '');
  assert.equal(oneLine('hello\n  world', 5.9), 'world');
  assert.equal(oneLine('hello\n  world', Number.NaN), 'hello world');
  assert.equal(oneLine(/** @type {any} */ (1), 20), '');

  const long = 'a'.repeat(400);
  assert.equal(oneLine(long, Number.NaN), 'a'.repeat(240));
  assert.equal(oneLine(long, /** @type {any} */ (null)), 'a'.repeat(240));
  assert.equal(oneLine(long, /** @type {any} */ ('240')), 'a'.repeat(240));
  assert.equal(oneLine(`  ${long}  `, Number.POSITIVE_INFINITY), long);
});

test('redactDiff normalizes backslashes, repeated slashes, and dot segments in diff paths', () => {
  const dotDotEnv = [
    'diff --git a/foo/../.env b/foo/../.env',
    '@@ -1 +1 @@',
    '+SECRET_ENV_VALUE',
  ].join('\n');
  assert.equal(
    redactDiff(dotDotEnv, ['.env']),
    'diff --git a/foo/../.env b/foo/../.env\n[redacted sensitive path]\n',
  );

  const doubleSlash = [
    'diff --git a/secrets//key.pem b/secrets//key.pem',
    '@@ -1 +1 @@',
    '+PRIVATE_PEM_BODY',
  ].join('\n');
  assert.equal(
    redactDiff(doubleSlash, ['secrets']),
    'diff --git a/secrets//key.pem b/secrets//key.pem\n[redacted sensitive path]\n',
  );

  const backslash = [
    'diff --git a/secrets\\key.pem b/secrets\\key.pem',
    '@@ -1 +1 @@',
    '+WINDOWS_SECRET_KEY',
  ].join('\n');
  assert.equal(
    redactDiff(backslash, ['secrets/key.pem']),
    'diff --git a/secrets\\key.pem b/secrets\\key.pem\n[redacted sensitive path]\n',
  );

  const leadingParent = [
    'diff --git a/../.env b/../.env',
    '@@ -1 +1 @@',
    '+PARENT_SECRET_ENV',
  ].join('\n');
  assert.equal(
    redactDiff(leadingParent, ['./.env']),
    'diff --git a/../.env b/../.env\n[redacted sensitive path]\n',
  );

  const needleNormalized = [
    'diff --git a/secrets/sub/key.pem b/secrets/sub/key.pem',
    '@@ -1 +1 @@',
    '+NESTED_SECRET',
  ].join('\n');
  assert.equal(
    redactDiff(needleNormalized, ['foo/../secrets\\']),
    'diff --git a/secrets/sub/key.pem b/secrets/sub/key.pem\n[redacted sensitive path]\n',
  );
});

test('redactDiff matches sensitivePaths with backslashes, leading /, duplicate //, and inner /./ segments', () => {
  const diff = [
    'diff --git a/secrets/prod.env b/secrets/prod.env',
    '@@ -1 +1 @@',
    '+SECRET_PROD_VALUE',
    'diff --git a/src/app.ts b/src/app.ts',
    '@@ -1 +1 @@',
    '+export const ok = true;',
  ].join('\n');

  for (const needle of ['secrets\\prod.env', '/secrets', 'secrets//prod.env', 'secrets/./prod.env', '  .\\secrets\\  ', '  secrets//prod.env  ']) {
    const out = redactDiff(diff, [needle]);
    assert.match(out, /^diff --git a\/secrets\/prod\.env b\/secrets\/prod\.env\n\[redacted sensitive path\]\n/, needle);
    assert.doesNotMatch(out, /SECRET_PROD_VALUE/, needle);
    assert.match(out, /diff --git a\/src\/app\.ts b\/src\/app\.ts\n@@ -1 \+1 @@\n\+export const ok = true;/, needle);
  }

  for (const ignored of ['', '   ', '/', '///', '.', './']) {
    assert.equal(redactDiff(diff, [ignored]), diff, `ignored needle ${JSON.stringify(ignored)}`);
  }
});

test('redactSecrets does not match auth scheme or key/value patterns across newlines', () => {
  const bearerNewline = `${AUTH_SCHEME}\nnext_line_value`;
  assert.equal(redactSecrets(bearerNewline), bearerNewline);

  const bearerCrLf = `${AUTH_SCHEME}\r\nnext_line_value`;
  assert.equal(redactSecrets(bearerCrLf), bearerCrLf);

  const bearerSameLine = `${AUTH_SCHEME}\tinline_secret_value\nkeep_me`;
  assert.equal(redactSecrets(bearerSameLine), '[redacted]\nkeep_me');

  const keyColonNewline = `${'tok' + 'en'}:\nnext_line_word`;
  assert.equal(redactSecrets(keyColonNewline), keyColonNewline);

  const keyBeforeColonNewline = `${'sec' + 'ret'}\n:value`;
  assert.equal(redactSecrets(keyBeforeColonNewline), keyBeforeColonNewline);

  const keyEqNewline = `${TOKEN_KEY}\nnext_line_word`;
  assert.equal(redactSecrets(keyEqNewline), keyEqNewline);

  const apiKeySameLine = `${'api' + '_key'}:\tinline_key_val\nkeep_me`;
  assert.equal(redactSecrets(apiKeySameLine), '[redacted]\nkeep_me');
});

test('redaction and signature helpers guard non-string inputs and malformed sensitivePaths', () => {
  const unknown = failureSignature('');
  assert.match(unknown, /^[0-9a-f]{8}: unknown failure$/);
  assert.equal(failureSignatureLine(unknown), 'unknown failure');

  for (const bad of [null, undefined, 0, 1, false, true, {}, [], /** @type {any} */ (Symbol('x'))]) {
    assert.equal(redactSecrets(bad), '');
    assert.equal(clipRedacted(bad), '');
    assert.equal(clipRedacted(bad, 20), '');
    assert.equal(oneLine(bad), '');
    assert.equal(oneLine(bad, 20), '');
    assert.equal(diffHasSecret(bad), false);
    assert.equal(redactDiff(bad, ['secrets']), '');
    assert.equal(failureSignature(bad), unknown);
    assert.equal(failureSignatureLine(bad), '');
  }

  const diff = [
    'diff --git a/src/app.ts b/src/app.ts',
    '@@ -1 +1 @@',
    '+export const ok = true;',
  ].join('\n');
  assert.equal(redactDiff(diff, null), diff);
  assert.equal(redactDiff(diff, undefined), diff);
  assert.equal(redactDiff(diff, 'secrets'), diff);
  assert.equal(redactDiff(diff, { length: 1, 0: 'secrets' }), diff);
  assert.equal(redactDiff(diff, [null, undefined, 1, false, {}, 'secrets']), diff);

  const secretLine = `+const header = "${AUTH_SCHEME} leaked_value";`;
  const secretDiff = [
    'diff --git a/src/app.ts b/src/app.ts',
    '@@ -1 +1 @@',
    secretLine,
  ].join('\n');
  for (const paths of [null, undefined, 'secrets', [null, 1, false]]) {
    const out = redactDiff(secretDiff, paths);
    assert.match(out, /\[redacted\]/);
    assert.doesNotMatch(out, /leaked_value/);
  }

  const sensitive = [
    'diff --git a/secrets/prod.env b/secrets/prod.env',
    '@@ -1 +1 @@',
    '+SECRET_PROD_VALUE',
    diff,
  ].join('\n');
  const mixed = redactDiff(sensitive, [null, 'secrets', 1, undefined]);
  assert.match(mixed, /^diff --git a\/secrets\/prod\.env b\/secrets\/prod\.env\n\[redacted sensitive path\]\n/);
  assert.doesNotMatch(mixed, /SECRET_PROD_VALUE/);
  assert.match(mixed, /\+export const ok = true;/);
});

test('diffHasSecret does not match auth scheme or key/value patterns across newlines', () => {
  const diff = [
    'diff --git a/doc.md b/doc.md',
    '--- a/doc.md',
    '+++ b/doc.md',
    '@@ -1 +1,4 @@',
    `+${AUTH_SCHEME}`,
    '+ordinary next line',
    `+${'tok' + 'en'}:`,
    '+another ordinary line',
  ].join('\n');
  assert.equal(diffHasSecret(diff), false);
});
