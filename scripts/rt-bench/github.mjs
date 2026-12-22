// rt-bench GitHub source reader. Fetches issues and merged PRs via `gh` (execFile, no shell)
// and normalizes them to the shape expected by metrics-li.mjs, metrics-l-self.mjs, metrics-q.mjs, metrics-d.mjs and metrics-cost.mjs.
import { execFile } from 'node:child_process';
import { basename, dirname, resolve } from 'node:path';
import { promisify } from 'node:util';

const exec = promisify(execFile);
const runGh = async (args) => JSON.parse((await exec('gh', args, { maxBuffer: 16 * 1024 * 1024 })).stdout);
const runGit = async (args, cwd) => (await exec('git', args, { cwd, maxBuffer: 16 * 1024 * 1024 })).stdout;

const REPO_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const PROJECT_DIR_REPO_RE = /^([A-Za-z0-9_.-]+)__([A-Za-z0-9_.-]+)$/;
const REVERT_LINE = /^\s*(?:Revert of|revertOf:)\s+#(\d+)\b/im;
const PR_COMMIT_RE = /\(#(\d+)\)\s*$/;
const MERGE_COMMIT_RE = /^Merge (?:pull request #\d+|branch |remote-tracking branch )/i;

export function emptyGitHub() {
  return { asOf: undefined, issues: [], prs: [] };
}

export function deriveRepo({ repo, projectDir, stateDir } = {}) {
  if (typeof repo === 'string' && REPO_RE.test(repo)) return repo;
  if (typeof projectDir === 'string') {
    const match = PROJECT_DIR_REPO_RE.exec(basename(projectDir));
    if (match) return `${match[1]}/${match[2]}`;
  }
  if (typeof stateDir === 'string') {
    const match = PROJECT_DIR_REPO_RE.exec(basename(dirname(resolve(stateDir))));
    if (match) return `${match[1]}/${match[2]}`;
  }
  return null;
}

function parseRevertOf(body) {
  if (typeof body !== 'string') return undefined;
  const match = REVERT_LINE.exec(body);
  if (!match) return undefined;
  const num = Number(match[1]);
  return Number.isSafeInteger(num) && num > 0 ? num : undefined;
}

function normalizeIssue(issue) {
  return {
    number: issue.number,
    createdAt: issue.createdAt,
    closedAt: issue.closedAt ?? null,
    stateReason: typeof issue.stateReason === 'string' && issue.stateReason.length > 0
      ? issue.stateReason.toLowerCase()
      : null,
    labels: Array.isArray(issue.labels)
      ? issue.labels.map((l) => (typeof l === 'string' ? l : l?.name)).filter((n) => typeof n === 'string')
      : [],
    body: typeof issue.body === 'string' ? issue.body : '',
    author: normalizeAuthor(issue.author),
  };
}

function normalizeAuthor(author) {
  return {
    login: typeof author?.login === 'string' ? author.login : null,
    isBot: author?.is_bot === true || author?.isBot === true,
  };
}

function normalizePr(pr) {
  return {
    number: pr.number,
    title: typeof pr.title === 'string' ? pr.title : '',
    mergedAt: pr.mergedAt ?? null,
    headRefName: typeof pr.headRefName === 'string' ? pr.headRefName : null,
    author: normalizeAuthor(pr.author),
    closes: Array.isArray(pr.closingIssuesReferences)
      ? pr.closingIssuesReferences
        .map((r) => (typeof r === 'number' ? r : r?.number))
        .filter((n) => Number.isSafeInteger(n) && n > 0)
      : [],
    revertOf: parseRevertOf(pr.body),
  };
}

function classifyMergeBy(pr) {
  if (typeof pr.headRefName === 'string' && (pr.headRefName.startsWith('ss/') || pr.headRefName.startsWith('rt/'))) return 'loop';
  const login = typeof pr.author?.login === 'string' ? pr.author.login : '';
  if (pr.author?.isBot === true || pr.author?.is_bot === true || login.endsWith('[bot]')) return 'bot';
  return 'human';
}

export function mergesFromGitHub(github) {
  const prs = Array.isArray(github?.prs) ? github.prs : [];
  const events = [];
  for (const pr of prs) {
    if (pr?.mergedAt == null) continue;
    const event = {
      at: pr.mergedAt,
      pr: pr.number,
      by: classifyMergeBy(pr),
    };
    if (pr.revertOf !== undefined) {
      event.revertOf = pr.revertOf;
    }
    events.push(event);
  }
  return { asOf: github?.asOf, events };
}

export function outcomesFromGitHub(github, existingOutcomes = { asOf: undefined, events: [] }) {
  const existingEvents = Array.isArray(existingOutcomes?.events) ? existingOutcomes.events : [];
  const prs = Array.isArray(github?.prs) ? github.prs : [];
  const seen = new Set(existingEvents.map((e) => `${e.pr}:${e.kind}`));
  const derived = [];
  for (const pr of prs) {
    if (!pr?.mergedAt || pr.revertOf === undefined) continue;
    const key = `${pr.revertOf}:revert`;
    if (seen.has(key)) continue;
    seen.add(key);
    derived.push({ at: pr.mergedAt, pr: pr.revertOf, kind: 'revert', ref: `pr#${pr.number}` });
  }
  const events = [...existingEvents, ...derived];
  const asOf = Number.isFinite(github?.asOf)
    ? (Number.isFinite(existingOutcomes?.asOf) ? Math.max(github.asOf, existingOutcomes.asOf) : github.asOf)
    : existingOutcomes?.asOf;
  return { asOf, events };
}

export function isHandPatchCommit(commit) {
  const subject = typeof commit?.subject === 'string' ? commit.subject.trim() : '';
  if (!subject) return false;
  if (PR_COMMIT_RE.test(subject)) return false;
  if (MERGE_COMMIT_RE.test(subject)) return false;
  return true;
}

export function deploysFromGitHub(github, gitCommits = []) {
  const prs = Array.isArray(github?.prs) ? github.prs : [];
  const commits = Array.isArray(gitCommits) ? gitCommits : [];
  const events = [];
  const seenPrs = new Set();
  for (const pr of prs) {
    if (!pr?.mergedAt || pr.revertOf !== undefined || /^Revert/.test(pr.title ?? '')) continue;
    events.push({ at: pr.mergedAt, kind: 'pr', pr: pr.number });
    seenPrs.add(pr.number);
  }
  for (const c of commits) {
    if (!c?.at || !Number.isFinite(Date.parse(c.at))) continue;
    if (isHandPatchCommit(c)) {
      events.push({ at: new Date(Date.parse(c.at)).toISOString(), kind: 'hand', tag: c.sha });
    } else if (!Number.isFinite(github?.asOf)) {
      const m = PR_COMMIT_RE.exec(c.subject ?? '');
      const num = m ? Number(m[1]) : null;
      if (num && !seenPrs.has(num)) {
        seenPrs.add(num);
        events.push({ at: new Date(Date.parse(c.at)).toISOString(), kind: 'pr', pr: num });
      }
    }
  }
  return { asOf: github?.asOf, events };
}

export function handPatchesFromGit(gitCommits = [], asOf = undefined) {
  const commits = Array.isArray(gitCommits) ? gitCommits : [];
  const events = [];
  for (const c of commits) {
    if (!c?.at || !Number.isFinite(Date.parse(c.at))) continue;
    if (isHandPatchCommit(c)) {
      events.push({ at: new Date(Date.parse(c.at)).toISOString(), tag: c.sha });
    }
  }
  return { asOf, events };
}

export function dailyFromGitHub(github, outcomes = { events: [] }) {
  const prs = Array.isArray(github?.prs) ? github.prs : [];
  const outcomeEvents = Array.isArray(outcomes?.events) ? outcomes.events : [];
  const reverted = new Set(prs.filter((p) => p?.mergedAt && p.revertOf !== undefined).map((p) => p.revertOf));
  const flagged = new Set(outcomeEvents.map((e) => e.pr));
  const byDay = new Map();
  for (const pr of prs) {
    if (!pr?.mergedAt || pr.revertOf !== undefined || /^Revert/.test(pr.title ?? '')) continue;
    const ms = Date.parse(pr.mergedAt);
    if (!Number.isFinite(ms)) continue;
    const day = new Date(ms).toISOString().slice(0, 10);
    const row = byDay.get(day) ?? { day, first_pass_n: 0, rework_n: 0 };
    if (reverted.has(pr.number) || flagged.has(pr.number)) row.rework_n += 1;
    else row.first_pass_n += 1;
    byDay.set(day, row);
  }
  const events = [...byDay.values()].sort((a, b) => a.day.localeCompare(b.day));
  return { asOf: github?.asOf, events };
}

export async function readGitCommits({ cwd, limit = 500, run = runGit } = {}) {
  const text = await run(['log', '--first-parent', `--format=%H%x09%aI%x09%s`, '-n', String(limit)], cwd);
  const commits = [];
  for (const line of String(text ?? '').split('\n')) {
    if (!line.trim()) continue;
    const [sha, at, ...rest] = line.split('\t');
    const subject = rest.join('\t');
    if (sha && at && Number.isFinite(Date.parse(at))) {
      commits.push({ sha, at: new Date(Date.parse(at)).toISOString(), subject });
    }
  }
  return commits;
}

export async function readGitHub({ repo, run = runGh, now = () => Date.now() } = {}) {
  if (typeof repo !== 'string' || !REPO_RE.test(repo)) {
    throw new TypeError(`Invalid repo: ${repo}`);
  }
  const [rawIssues, rawPrs] = await Promise.all([
    run(['issue', 'list', '--repo', repo, '--state', 'all', '--limit', '1000', '--json', 'number,createdAt,closedAt,stateReason,labels,body,author']),
    run(['pr', 'list', '--repo', repo, '--state', 'merged', '--limit', '1000', '--json', 'number,title,mergedAt,closingIssuesReferences,body,headRefName,author']),
  ]);
  if (!Array.isArray(rawIssues) || !Array.isArray(rawPrs)) {
    throw new TypeError('Invalid GitHub response: expected arrays');
  }
  return {
    asOf: now(),
    issues: rawIssues.map(normalizeIssue),
    prs: rawPrs.map(normalizePr),
  };
}
