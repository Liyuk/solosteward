import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkArchitectureRefs, githubIssueExists } from '../scripts/check-architecture-refs.mjs';

// The reference check reads the module-status catalog of docs/architecture.md: every code path must exist in the tree
// and every issue must exist. Issue lookups are injected here, so the tests never reach the network.

const root = fileURLToPath(new URL('..', import.meta.url));
const doc = readFileSync(join(root, 'docs', 'architecture.md'), 'utf8');
const allIssuesExist = async () => true;

function replaceOnce(text, from, to) {
  assert.equal(text.split(from).length, 2, `"${from}" must occur once in the catalog`);
  return text.replace(from, to);
}

test('a valid catalog has no problems', async () => {
  assert.deepEqual(await checkArchitectureRefs({ doc, root, issueExists: allIssuesExist }), []);
});

test('a code path that is not in the tree is reported with its module', async () => {
  const stale = replaceOnce(doc, '"code": ["runtime/outbox.ts", ', '"code": ["runtime/no-such-module.ts", ');
  const problems = await checkArchitectureRefs({ doc: stale, root, issueExists: allIssuesExist });
  assert.deepEqual(problems, ['outbox: missing file runtime/no-such-module.ts']);
});

test('an issue that does not exist is reported with its module', async () => {
  const problems = await checkArchitectureRefs({ doc, root, issueExists: async (n) => n !== 377 });
  assert.deepEqual(problems, ['daemon: issue #377 does not exist']);
});

test('an issue lookup is made once per distinct issue number', async () => {
  const asked = [];
  await checkArchitectureRefs({ doc, root, issueExists: async (n) => { asked.push(n); return true; } });
  assert.equal(asked.length, new Set(asked).size);
  assert.ok(asked.includes(377));
});

test('a catalog that cannot be parsed is an error, not a pass', async () => {
  await assert.rejects(checkArchitectureRefs({ doc: '# no catalog', root, issueExists: allIssuesExist }), /no rt:module-status block/);
});

const noWait = async () => {};
const reset = () => Object.assign(new TypeError('fetch failed'), { cause: new Error('other side closed') });
const reply = (status, headers, body) => ({
  status,
  ok: status >= 200 && status < 300,
  ...(headers && { headers: new Headers(headers) }),
  ...(body !== undefined && { text: async () => body }),
});

test('a network reset is retried and a later answer is used', async () => {
  let calls = 0;
  const fetchImpl = async () => (++calls === 1 ? Promise.reject(reset()) : reply(200));
  assert.equal(await githubIssueExists('o/r', 683, '', fetchImpl, noWait), true);
  assert.equal(calls, 2);
});

test('a persistent network failure throws after three attempts', async () => {
  let calls = 0;
  const fetchImpl = async () => { calls++; throw reset(); };
  await assert.rejects(githubIssueExists('o/r', 683, '', fetchImpl, noWait), /fetch failed/);
  assert.equal(calls, 3);
});

test('an HTTP 500 is not retried and throws', async () => {
  let calls = 0;
  const fetchImpl = async () => { calls++; return reply(500); };
  await assert.rejects(githubIssueExists('o/r', 683, '', fetchImpl, noWait), /issue #683: GitHub answered 500/);
  assert.equal(calls, 1);
});

test('a 404 is false and a 2xx is true, without retry', async () => {
  let calls = 0;
  assert.equal(await githubIssueExists('o/r', 683, '', async () => { calls++; return reply(404); }, noWait), false);
  assert.equal(await githubIssueExists('o/r', 683, '', async () => { calls++; return reply(200); }, noWait), true);
  assert.equal(calls, 2);
});

test('githubIssueExists sends a User-Agent header', async () => {
  let seenHeaders;
  const fetchImpl = async (_url, init) => {
    seenHeaders = init?.headers;
    return reply(200);
  };
  assert.equal(await githubIssueExists('o/r', 683, 'tok', fetchImpl, noWait), true);
  assert.ok(seenHeaders?.['User-Agent'], 'expected User-Agent header');
  assert.equal(seenHeaders?.Authorization, ['Bearer', 'tok'].join(' '));
});

test('HTTP 429 is retried and a later answer is used', async () => {
  let calls = 0;
  const waits = [];
  const fetchImpl = async () => (++calls === 1 ? reply(429) : reply(200));
  assert.equal(await githubIssueExists('o/r', 683, '', fetchImpl, async (ms) => waits.push(ms)), true);
  assert.equal(calls, 2);
  assert.deepEqual(waits, [1000]);
});

test('rate-limited HTTP 403 is retried (header and body) and succeeds', async () => {
  for (const res of [
    reply(403, { 'x-ratelimit-remaining': '0' }),
    reply(403, { 'Retry-After': '2' }),
    reply(403, {}, JSON.stringify({ message: 'You have exceeded a secondary rate limit.' })),
  ]) {
    let calls = 0;
    const fetchImpl = async () => (++calls === 1 ? res : reply(200));
    assert.equal(await githubIssueExists('o/r', 683, '', fetchImpl, noWait), true);
    assert.equal(calls, 2);
  }
});

test('exhausted 429 and rate-limited 403 retries throw after three attempts', async () => {
  let calls429 = 0;
  await assert.rejects(
    githubIssueExists('o/r', 683, '', async () => { calls429++; return reply(429); }, noWait),
    /issue #683: GitHub answered 429/,
  );
  assert.equal(calls429, 3);

  let calls403 = 0;
  await assert.rejects(
    githubIssueExists('o/r', 683, '', async () => { calls403++; return reply(403, { 'x-ratelimit-remaining': '0' }); }, noWait),
    /issue #683: GitHub answered 403/,
  );
  assert.equal(calls403, 3);
});

test('Retry-After header is honored, capped, and falls back to backoff when invalid', async () => {
  const waits = [];
  let calls = 0;
  const responses = [
    reply(429, { 'Retry-After': '4' }),
    reply(429, { 'Retry-After': '120' }),
    reply(200),
  ];
  await githubIssueExists('o/r', 683, '', async () => responses[calls++], async (ms) => waits.push(ms));
  assert.deepEqual(waits, [4000, 10_000]);

  const fallbackWaits = [];
  let fallbackCalls = 0;
  const fallbackResponses = [
    reply(429, { 'Retry-After': 'Wed, 21 Oct 2015 07:28:00 GMT' }),
    reply(200),
  ];
  await githubIssueExists('o/r', 683, '', async () => fallbackResponses[fallbackCalls++], async (ms) => fallbackWaits.push(ms));
  assert.deepEqual(fallbackWaits, [1000]);
});

test('non-rate-limited HTTP 403 is not retried and throws', async () => {
  let calls = 0;
  const fetchImpl = async () => { calls++; return reply(403, { 'x-ratelimit-remaining': '59' }, '{"message":"Forbidden"}'); };
  await assert.rejects(githubIssueExists('o/r', 683, '', fetchImpl, noWait), /issue #683: GitHub answered 403/);
  assert.equal(calls, 1);
});
