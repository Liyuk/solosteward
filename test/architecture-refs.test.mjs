import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkArchitectureRefs, githubIssueExists, githubIssuesExist, main } from '../scripts/check-architecture-refs.mjs';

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

const jsonReply = (status, data, headers) => ({
  status,
  ok: status >= 200 && status < 300,
  ...(headers && { headers: new Headers(headers) }),
  json: async () => data,
  text: async () => JSON.stringify(data),
});

test('checkArchitectureRefs batches distinct issues via issuesExist callback', async () => {
  const batches = [];
  const problems = await checkArchitectureRefs({
    doc,
    root,
    issuesExist: async (numbers) => {
      batches.push(numbers);
      const map = new Map(numbers.map((n) => [n, n !== 377]));
      return map;
    },
  });
  assert.equal(batches.length, 1);
  assert.equal(batches[0].length, new Set(batches[0]).size);
  assert.ok(batches[0].includes(377));
  assert.deepEqual(problems, ['daemon: issue #377 does not exist']);
});

test('checkArchitectureRefs throws when neither issueExists nor issuesExist is provided', async () => {
  await assert.rejects(checkArchitectureRefs({ doc, root }), /issueExists or issuesExist callback is required/);
});

test('githubIssuesExist returns empty Map without fetching when numbers is empty', async () => {
  let calls = 0;
  const result = await githubIssuesExist('o/r', [], 'tok', async () => { calls++; return jsonReply(200, {}); }, noWait);
  assert.deepEqual(result, new Map());
  assert.equal(calls, 0);
});

test('githubIssuesExist queries GraphQL in chunks and handles existing, null, and NOT_FOUND issues', async () => {
  const numbers = Array.from({ length: 55 }, (_, idx) => idx + 1);
  const requests = [];
  const fetchImpl = async (url, init) => {
    requests.push({ url, init, body: JSON.parse(init.body) });
    const isFirst = requests.length === 1;
    const chunk = isFirst ? numbers.slice(0, 50) : numbers.slice(50);
    const repository = {};
    for (const n of chunk) {
      if (n === 2) repository[`i${n}`] = null;
      else if (n === 53) repository[`i${n}`] = null;
      else repository[`i${n}`] = { __typename: n % 2 === 0 ? 'PullRequest' : 'Issue' };
    }
    const errors = isFirst
      ? [{ type: 'NOT_FOUND', path: ['repository', 'i2'], message: 'Could not resolve to an issue or pull request with the number of 2.' }]
      : [];
    return jsonReply(200, { data: { repository }, ...(errors.length && { errors }) });
  };

  const result = await githubIssuesExist('o/r', [...numbers, 1, 2], 'tok', fetchImpl, noWait);
  assert.equal(requests.length, 2);
  assert.equal(requests[0].url, 'https://api.github.com/graphql');
  assert.equal(requests[0].init.method, 'POST');
  assert.equal(requests[0].init.headers.Authorization, ['Bearer', 'tok'].join(' '));
  assert.equal(requests[0].init.headers['User-Agent'], 'solosteward');
  assert.deepEqual(requests[0].body.variables, { owner: 'o', name: 'r' });
  assert.match(requests[0].body.query, /i1: issueOrPullRequest\(number: 1\) \{ __typename \}/);
  assert.equal(result.size, 55);
  assert.equal(result.get(1), true);
  assert.equal(result.get(2), false);
  assert.equal(result.get(4), true);
  assert.equal(result.get(53), false);
  assert.equal(result.get(55), true);
});

test('githubIssuesExist retries network resets, HTTP 429, rate-limited 403, and GraphQL RATE_LIMITED errors', async () => {
  let netCalls = 0;
  const netResult = await githubIssuesExist(
    'o/r',
    [10],
    'tok',
    async () => (++netCalls === 1 ? Promise.reject(reset()) : jsonReply(200, { data: { repository: { i10: { __typename: 'Issue' } } } })),
    noWait,
  );
  assert.equal(netCalls, 2);
  assert.equal(netResult.get(10), true);

  let rate429Calls = 0;
  const rate429Result = await githubIssuesExist(
    'o/r',
    [10],
    'tok',
    async () => (++rate429Calls === 1 ? reply(429) : jsonReply(200, { data: { repository: { i10: { __typename: 'Issue' } } } })),
    noWait,
  );
  assert.equal(rate429Calls, 2);
  assert.equal(rate429Result.get(10), true);

  let rate403Calls = 0;
  const rate403Result = await githubIssuesExist(
    'o/r',
    [10],
    'tok',
    async () => (++rate403Calls === 1
      ? reply(403, { 'x-ratelimit-remaining': '0' })
      : jsonReply(200, { data: { repository: { i10: { __typename: 'Issue' } } } })),
    noWait,
  );
  assert.equal(rate403Calls, 2);
  assert.equal(rate403Result.get(10), true);

  let gqlRateCalls = 0;
  const gqlRateResult = await githubIssuesExist(
    'o/r',
    [10],
    'tok',
    async () => (++gqlRateCalls === 1
      ? jsonReply(200, { data: null, errors: [{ type: 'RATE_LIMITED', message: 'API rate limit exceeded' }] })
      : jsonReply(200, { data: { repository: { i10: { __typename: 'Issue' } } } })),
    noWait,
  );
  assert.equal(gqlRateCalls, 2);
  assert.equal(gqlRateResult.get(10), true);
});

test('githubIssuesExist throws without retrying on auth, HTTP 500, and unexpected GraphQL errors', async () => {
  let calls401 = 0;
  await assert.rejects(
    githubIssuesExist('o/r', [10], 'tok', async () => { calls401++; return reply(401); }, noWait),
    /GitHub GraphQL answered 401/,
  );
  assert.equal(calls401, 1);

  let calls500 = 0;
  await assert.rejects(
    githubIssuesExist('o/r', [10], 'tok', async () => { calls500++; return reply(500); }, noWait),
    /GitHub GraphQL answered 500/,
  );
  assert.equal(calls500, 1);

  let callsRepoNotFound = 0;
  await assert.rejects(
    githubIssuesExist(
      'o/r',
      [10],
      'tok',
      async () => {
        callsRepoNotFound++;
        return jsonReply(200, { data: { repository: null }, errors: [{ type: 'NOT_FOUND', path: ['repository'], message: 'Could not resolve to a Repository' }] });
      },
      noWait,
    ),
    /GitHub GraphQL error: Could not resolve to a Repository/,
  );
  assert.equal(callsRepoNotFound, 1);

  await assert.rejects(githubIssuesExist('o/r', [10], '', async () => jsonReply(200, {}), noWait), /GITHUB_TOKEN is required/);
});

test('main() batches via GraphQL when token is set and falls back to REST when token is unset', async () => {
  const prevExitCode = process.exitCode;
  try {
    const graphqlUrls = [];
    await main({
      repo: 'o/r',
      authToken: 'tok',
      wait: noWait,
      fetchFn: async (url, init) => {
        graphqlUrls.push(url);
        const { query } = JSON.parse(init.body);
        const repository = {};
        for (const match of query.matchAll(/\b(i\d+):/g)) {
          repository[match[1]] = { __typename: 'Issue' };
        }
        return jsonReply(200, { data: { repository } });
      },
    });
    assert.ok(graphqlUrls.length >= 1 && graphqlUrls.length <= 2);
    assert.ok(graphqlUrls.every((u) => u === 'https://api.github.com/graphql'));

    const restUrls = [];
    await main({
      repo: 'o/r',
      authToken: '',
      wait: noWait,
      fetchFn: async (url) => {
        restUrls.push(url);
        return reply(200);
      },
    });
    assert.ok(restUrls.length > 10);
    assert.ok(restUrls.every((u) => u.startsWith('https://api.github.com/repos/o/r/issues/')));
  } finally {
    process.exitCode = prevExitCode;
  }
});
