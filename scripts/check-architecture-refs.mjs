// Reference check for the module-status catalog in docs/architecture.md. Every code path of a module must exist in the
// tree, and every issue number must name an issue (or pull request) of this repository. CI runs it on pull requests and
// on main.
//
//   GITHUB_REPOSITORY=owner/repo [GITHUB_TOKEN=...] node scripts/check-architecture-refs.mjs
//
// Issue existence is read from the GitHub GraphQL API in batches when GITHUB_TOKEN is set (CI passes its own
// read-only GITHUB_TOKEN; no secret is added), falling back to the REST API when no token is provided.
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isEntry } from './entry.mjs';
import { parseModuleStatus } from './build-site.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));

/** Problems found in the catalog's references; empty when all resolve. Throws when the catalog cannot be parsed. */
export async function checkArchitectureRefs({ doc, root, issueExists, issuesExist }) {
  const problems = [];
  const modules = parseModuleStatus(doc);
  if (issuesExist) {
    const distinctIssues = [...new Set(modules.flatMap((m) => m.issues))];
    const known = distinctIssues.length > 0 ? await issuesExist(distinctIssues) : new Map();
    for (const m of modules) {
      for (const path of m.code) if (!existsSync(join(root, path))) problems.push(`${m.id}: missing file ${path}`);
      for (const n of m.issues) {
        const exists = known instanceof Map ? known.get(n) : known?.[n];
        if (!exists) problems.push(`${m.id}: issue #${n} does not exist`);
      }
    }
    return problems;
  }
  const known = new Map();
  for (const m of modules) {
    for (const path of m.code) if (!existsSync(join(root, path))) problems.push(`${m.id}: missing file ${path}`);
    for (const n of m.issues) {
      if (!known.has(n)) {
        if (!issueExists) throw new Error('issueExists or issuesExist callback is required');
        known.set(n, await issueExists(n));
      }
      if (!known.get(n)) problems.push(`${m.id}: issue #${n} does not exist`);
    }
  }
  return problems;
}

const MAX_RETRY_AFTER_MS = 10_000;
const GRAPHQL_BATCH_SIZE = 50;
const RETRY_BACKOFF_MS = [1000, 2000];

function getHeader(res, name) {
  const h = res?.headers;
  if (!h) return null;
  if (typeof h.get === 'function') return h.get(name);
  const key = Object.keys(h).find((k) => k.toLowerCase() === name.toLowerCase());
  return key ? h[key] : null;
}

async function isRateLimited(res) {
  if (res.status === 429) return true;
  if (res.status !== 403) return false;
  const retryAfter = getHeader(res, 'retry-after');
  if (retryAfter !== null && String(retryAfter).trim() !== '') return true;
  if (String(getHeader(res, 'x-ratelimit-remaining') ?? '').trim() === '0') return true;
  if (typeof res.text === 'function') {
    try {
      if (/rate limit/i.test(await res.text())) return true;
    } catch {
      // ignore body read failures
    }
  }
  return false;
}

function retryDelayMs(res, fallbackMs) {
  const raw = getHeader(res, 'retry-after');
  if (raw !== null && String(raw).trim() !== '') {
    const seconds = Number(raw);
    if (Number.isFinite(seconds) && seconds >= 0) return Math.min(seconds * 1000, MAX_RETRY_AFTER_MS);
  }
  return fallbackMs;
}

/**
 * True when `#n` exists in `repo`. A 404 is false; any other non-rate-limit HTTP error throws. Network-level failures
 * (fetch rejects), HTTP 429, and rate-limited HTTP 403 responses are retried using Retry-After (capped) or a 1 s / 2 s
 * backoff, at most 3 attempts in total, then rethrown, so an outage or rate limit is never read as a pass.
 */
export async function githubIssueExists(repo, n, token = process.env.GITHUB_TOKEN, fetchFn = fetch, wait = (ms) => new Promise((r) => setTimeout(r, ms))) {
  const init = {
    headers: {
      Accept: 'application/vnd.github+json',
      'User-Agent': 'solosteward',
      ...(token && { Authorization: ['Bearer', token].join(' ') }),
    },
  };
  const backoff = RETRY_BACKOFF_MS;
  for (let i = 0; ; i++) {
    let res;
    try {
      res = await fetchFn(`https://api.github.com/repos/${repo}/issues/${n}`, init);
    } catch (err) {
      if (i === backoff.length) throw err;
      await wait(backoff[i]);
      continue;
    }
    if (res.status === 404) return false;
    if (res.ok) return true;
    if (i < backoff.length && (await isRateLimited(res))) {
      await wait(retryDelayMs(res, backoff[i]));
      continue;
    }
    throw new Error(`issue #${n}: GitHub answered ${res.status}`);
  }
}

/**
 * Batched GraphQL lookup for issue/PR existence in `repo`. Queries `issueOrPullRequest(number: <n>)` in chunks of
 * up to 50 aliases per request and returns a `Map<number, boolean>`. Missing issues (`null` or `NOT_FOUND` for that
 * alias) resolve to `false`. Network failures, HTTP 429, rate-limited HTTP 403, and GraphQL `RATE_LIMITED` errors are
 * retried up to 3 attempts total; auth, HTTP, or unexpected GraphQL errors throw.
 */
export async function githubIssuesExist(
  repo,
  numbers,
  authToken = process.env.GITHUB_TOKEN,
  fetchFn = fetch,
  wait = (ms) => new Promise((r) => setTimeout(r, ms)),
) {
  const parts = String(repo ?? '').split('/');
  if (parts.length !== 2 || !parts[0] || !parts[1]) {
    throw new Error(`invalid repository: ${repo}`);
  }
  const [owner, name] = parts;
  const unique = [...new Set(numbers)];
  const results = new Map();
  if (unique.length === 0) return results;
  if (!authToken) throw new Error('GITHUB_TOKEN is required for GitHub GraphQL API');
  for (const n of unique) {
    if (!Number.isInteger(n) || n <= 0) throw new Error(`invalid issue number: ${n}`);
  }

  for (let offset = 0; offset < unique.length; offset += GRAPHQL_BATCH_SIZE) {
    const chunk = unique.slice(offset, offset + GRAPHQL_BATCH_SIZE);
    const fields = chunk.map((n) => `i${n}: issueOrPullRequest(number: ${n}) { __typename }`).join('\n    ');
    const query = `query($owner: String!, $name: String!) {\n  repository(owner: $owner, name: $name) {\n    ${fields}\n  }\n}`;
    const init = {
      method: 'POST',
      headers: {
        Accept: 'application/vnd.github+json',
        'Content-Type': 'application/json',
        'User-Agent': 'solosteward',
        Authorization: ['Bearer', authToken].join(' '),
      },
      body: JSON.stringify({ query, variables: { owner, name } }),
    };
    const chunkAliases = new Set(chunk.map((n) => `i${n}`));

    for (let i = 0; ; i++) {
      let res;
      try {
        res = await fetchFn('https://api.github.com/graphql', init);
      } catch (err) {
        if (i === RETRY_BACKOFF_MS.length) throw err;
        await wait(RETRY_BACKOFF_MS[i]);
        continue;
      }

      if (!res.ok) {
        if (i < RETRY_BACKOFF_MS.length && (await isRateLimited(res))) {
          await wait(retryDelayMs(res, RETRY_BACKOFF_MS[i]));
          continue;
        }
        throw new Error(`GitHub GraphQL answered ${res.status}`);
      }

      let payload;
      try {
        payload = typeof res.json === 'function' ? await res.json() : JSON.parse(await res.text());
      } catch (err) {
        throw new Error(`GitHub GraphQL returned invalid JSON: ${err instanceof Error ? err.message : String(err)}`);
      }

      const notFoundAliases = new Set();
      const unexpectedErrors = [];
      for (const err of Array.isArray(payload?.errors) ? payload.errors : []) {
        const isMissingIssue =
          err?.type === 'NOT_FOUND' &&
          Array.isArray(err.path) &&
          err.path.length === 2 &&
          err.path[0] === 'repository' &&
          typeof err.path[1] === 'string' &&
          chunkAliases.has(err.path[1]);
        if (isMissingIssue) notFoundAliases.add(err.path[1]);
        else unexpectedErrors.push(err);
      }

      if (unexpectedErrors.length > 0) {
        const isGraphqlRateLimit = unexpectedErrors.some(
          (err) => err?.type === 'RATE_LIMITED' || /rate limit/i.test(String(err?.message ?? '')),
        );
        if (isGraphqlRateLimit && i < RETRY_BACKOFF_MS.length) {
          await wait(retryDelayMs(res, RETRY_BACKOFF_MS[i]));
          continue;
        }
        const summary = unexpectedErrors.map((e) => e?.message || e?.type || JSON.stringify(e)).join('; ');
        throw new Error(`GitHub GraphQL error: ${summary}`);
      }

      const repoData = payload?.data?.repository;
      if (!repoData || typeof repoData !== 'object') {
        throw new Error('GitHub GraphQL response missing repository data');
      }

      for (const n of chunk) {
        const alias = `i${n}`;
        if (notFoundAliases.has(alias) || repoData[alias] === null) {
          results.set(n, false);
        } else if (repoData[alias] && typeof repoData[alias] === 'object') {
          results.set(n, true);
        } else {
          throw new Error(`GitHub GraphQL response missing ${alias}`);
        }
      }
      break;
    }
  }
  return results;
}

export async function main({
  repo = process.env.GITHUB_REPOSITORY,
  authToken = process.env.GITHUB_TOKEN,
  fetchFn = fetch,
  wait,
} = {}) {
  if (!repo) throw new Error('set GITHUB_REPOSITORY=owner/repo');
  const doc = readFileSync(join(root, 'docs', 'architecture.md'), 'utf8');
  const problems = await checkArchitectureRefs({
    doc,
    root,
    ...(authToken
      ? { issuesExist: (numbers) => githubIssuesExist(repo, numbers, authToken, fetchFn, wait) }
      : { issueExists: (n) => githubIssueExists(repo, n, authToken, fetchFn, wait) }),
  });
  if (problems.length) {
    console.error(`Architecture reference check failed:\n${problems.map((p) => `  - ${p}`).join('\n')}`);
    process.exitCode = 1;
  } else console.log('Architecture reference check passed: every code path exists and every issue exists.');
}

if (isEntry(import.meta.url)) main();
