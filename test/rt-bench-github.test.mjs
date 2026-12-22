import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { dailyFromGitHub, deploysFromGitHub, deriveRepo, handPatchesFromGit, mergesFromGitHub, outcomesFromGitHub, readGitHub } from '../scripts/rt-bench/github.mjs';
import { computeC } from '../scripts/rt-bench/metrics-cost.mjs';
import { computeLI } from '../scripts/rt-bench/metrics-li.mjs';
import { computeLSelf } from '../scripts/rt-bench/metrics-l-self.mjs';
import { collect, main } from '../scripts/rt-bench.mjs';

const NOW_ISO = '2026-11-17T00:00:00.000Z';
const NOW = Date.parse(NOW_ISO);

function memoryIo(files = {}, githubRun) {
  const io = {
    files: { ...files },
    out: '',
    err: '',
    githubRun,
    async readText(path) {
      return path in io.files ? io.files[path] : null;
    },
    async appendText(path, text) {
      io.files[path] = (io.files[path] ?? '') + text;
    },
    stdout(text) {
      io.out += text;
    },
    stderr(text) {
      io.err += text;
    },
  };
  return io;
}

const FIXTURE_ISSUES = [
  {
    number: 10,
    createdAt: '2026-11-15T10:00:00Z',
    closedAt: '2026-11-16T10:00:00Z',
    stateReason: 'COMPLETED',
    labels: [{ name: 'rt:self' }, { name: 'bug' }],
    body: 'Self issue body',
  },
  {
    number: 11,
    createdAt: '2026-11-15T12:00:00Z',
    closedAt: null,
    stateReason: null,
    labels: [],
    body: null,
  },
];

const FIXTURE_PRS = [
  {
    number: 20,
    title: 'Fix issue 10',
    mergedAt: '2026-11-16T10:00:00Z',
    headRefName: 'rt/issue-10',
    author: { login: 'loop-agent', is_bot: false },
    closingIssuesReferences: [{ number: 10 }],
    body: 'Closes #10',
  },
  {
    number: 21,
    title: 'Revert "Bad change"',
    mergedAt: '2026-11-16T11:00:00Z',
    headRefName: 'fix/revert-19',
    author: { login: 'octocat', is_bot: false },
    closingIssuesReferences: [],
    body: 'Some context\nRevert of #19\n',
  },
  {
    number: 22,
    title: 'Roll back #18',
    mergedAt: '2026-11-16T12:00:00Z',
    headRefName: null,
    author: { login: 'dependabot[bot]', is_bot: true },
    closingIssuesReferences: [{ number: 11 }],
    body: 'revertOf: #18',
  },
];

function fakeRunner(issues = FIXTURE_ISSUES, prs = FIXTURE_PRS, calls = []) {
  return async (args) => {
    calls.push(args);
    if (args[0] === 'issue') return issues;
    if (args[0] === 'pr') return prs;
    throw new Error(`unexpected gh args: ${args.join(' ')}`);
  };
}

test('deriveRepo uses explicit --repo, then <owner>__<repo> basename, then stateDir parent, else null', () => {
  assert.equal(deriveRepo({ repo: 'acme/widget' }), 'acme/widget');
  assert.equal(deriveRepo({ repo: 'acme/widget', projectDir: '/x/other__proj' }), 'acme/widget');
  assert.equal(deriveRepo({ repo: 'acme/widget', stateDir: '/tmp/Liyuk__roundtable-work/state' }), 'acme/widget');
  assert.equal(deriveRepo({ projectDir: '/Users/dev/.roundtable/projects/Liyuk__roundtable-work' }), 'Liyuk/roundtable-work');
  assert.equal(
    deriveRepo({
      projectDir: '/Users/dev/.roundtable/projects/acme__widget',
      stateDir: '/tmp/Liyuk__roundtable-work/state',
    }),
    'acme/widget',
  );
  assert.equal(
    deriveRepo({
      projectDir: '/tmp/plain',
      stateDir: '/tmp/Liyuk__roundtable-work/state',
    }),
    'Liyuk/roundtable-work',
  );
  assert.equal(deriveRepo({ stateDir: '/tmp/Liyuk__roundtable-work/state' }), 'Liyuk/roundtable-work');
  assert.equal(deriveRepo({ stateDir: '/tmp/Liyuk__roundtable-work/state/' }), 'Liyuk/roundtable-work');
  assert.equal(deriveRepo({ stateDir: '/tmp/Liyuk__roundtable-work/state///' }), 'Liyuk/roundtable-work');
  assert.equal(deriveRepo({ stateDir: '/tmp/plain/state' }), null);
  assert.equal(deriveRepo({ stateDir: '/tmp/rt-bench-proj-1234/state/' }), null);
  assert.equal(deriveRepo({ projectDir: '/tmp/rt-bench-proj-1234' }), null);
  assert.equal(deriveRepo({ repo: 'not-a-repo', projectDir: '/tmp/plain' }), null);
  assert.equal(deriveRepo({}), null);
});

test('readGitHub calls fixed gh commands and normalizes issues and PRs', async () => {
  const calls = [];
  const result = await readGitHub({
    repo: 'acme/widget',
    run: fakeRunner(FIXTURE_ISSUES, FIXTURE_PRS, calls),
    now: () => NOW,
  });

  assert.deepEqual(calls, [
    ['issue', 'list', '--repo', 'acme/widget', '--state', 'all', '--limit', '1000', '--json', 'number,createdAt,closedAt,stateReason,labels,body,author'],
    ['pr', 'list', '--repo', 'acme/widget', '--state', 'merged', '--limit', '1000', '--json', 'number,title,mergedAt,closingIssuesReferences,body,headRefName,author'],
  ]);
  assert.equal(result.asOf, NOW);
  assert.deepEqual(result.issues, [
    { number: 10, createdAt: '2026-11-15T10:00:00Z', closedAt: '2026-11-16T10:00:00Z', stateReason: 'completed', labels: ['rt:self', 'bug'], body: 'Self issue body', author: { login: null, isBot: false } },
    { number: 11, createdAt: '2026-11-15T12:00:00Z', closedAt: null, stateReason: null, labels: [], body: '', author: { login: null, isBot: false } },
  ]);
  assert.deepEqual(result.prs, [
    { number: 20, title: 'Fix issue 10', mergedAt: '2026-11-16T10:00:00Z', headRefName: 'rt/issue-10', author: { login: 'loop-agent', isBot: false }, closes: [10], revertOf: undefined },
    { number: 21, title: 'Revert "Bad change"', mergedAt: '2026-11-16T11:00:00Z', headRefName: 'fix/revert-19', author: { login: 'octocat', isBot: false }, closes: [], revertOf: 19 },
    { number: 22, title: 'Roll back #18', mergedAt: '2026-11-16T12:00:00Z', headRefName: null, author: { login: 'dependabot[bot]', isBot: true }, closes: [11], revertOf: 18 },
  ]);
});

test('readGitHub normalizes issue stateReason to lowercase or null', async () => {
  const issues = [
    { number: 1, createdAt: '2026-11-15T10:00:00Z', closedAt: '2026-11-16T10:00:00Z', stateReason: 'NOT_PLANNED', labels: [], body: '' },
    { number: 2, createdAt: '2026-11-15T10:00:00Z', closedAt: '2026-11-16T10:00:00Z', stateReason: 'COMPLETED', labels: [], body: '' },
    { number: 3, createdAt: '2026-11-15T10:00:00Z', closedAt: null, stateReason: null, labels: [], body: '' },
    { number: 4, createdAt: '2026-11-15T10:00:00Z', closedAt: null, labels: [], body: '' },
    { number: 5, createdAt: '2026-11-15T10:00:00Z', closedAt: null, stateReason: '', labels: [], body: '' },
  ];
  const calls = [];
  const result = await readGitHub({
    repo: 'acme/widget',
    run: fakeRunner(issues, [], calls),
    now: () => NOW,
  });

  const issueArgs = calls.find((c) => c[0] === 'issue');
  assert.ok(issueArgs[issueArgs.indexOf('--json') + 1].split(',').includes('stateReason'));
  assert.deepEqual(
    result.issues.map((i) => [i.number, i.stateReason]),
    [
      [1, 'not_planned'],
      [2, 'completed'],
      [3, null],
      [4, null],
      [5, null],
    ],
  );
});

test('readGitHub normalizes missing headRefName and author fields', async () => {
  const prs = [
    { number: 30, title: 'No branch or author', mergedAt: '2026-11-16T13:00:00Z' },
    { number: 31, title: 'CamelCase isBot', mergedAt: '2026-11-16T14:00:00Z', headRefName: 'deps/bump', author: { isBot: true } },
  ];
  const result = await readGitHub({
    repo: 'acme/widget',
    run: fakeRunner([], prs),
    now: () => NOW,
  });
  assert.deepEqual(result.prs, [
    { number: 30, title: 'No branch or author', mergedAt: '2026-11-16T13:00:00Z', headRefName: null, author: { login: null, isBot: false }, closes: [], revertOf: undefined },
    { number: 31, title: 'CamelCase isBot', mergedAt: '2026-11-16T14:00:00Z', headRefName: 'deps/bump', author: { login: null, isBot: true }, closes: [], revertOf: undefined },
  ]);
});

test('mergesFromGitHub classifies loop, bot, and human merges, skips unmerged PRs, and preserves revertOf', () => {
  const github = {
    asOf: NOW,
    prs: [
      { number: 40, mergedAt: '2026-11-16T10:00:00Z', headRefName: 'rt/40-fix', author: { login: 'bot[bot]', isBot: true }, revertOf: undefined },
      { number: 41, mergedAt: '2026-11-16T11:00:00Z', headRefName: 'deps/foo', author: { login: 'renovate', isBot: true }, revertOf: undefined },
      { number: 42, mergedAt: '2026-11-16T12:00:00Z', headRefName: 'deps/bar', author: { login: 'dependabot[bot]', isBot: false }, revertOf: 39 },
      { number: 43, mergedAt: '2026-11-16T13:00:00Z', headRefName: 'feat/human', author: { login: 'alice', isBot: false }, revertOf: 40 },
      { number: 44, mergedAt: '2026-11-16T14:00:00Z', headRefName: null, author: { login: null, isBot: false } },
      { number: 45, mergedAt: null, headRefName: 'rt/45-open', author: { login: 'alice', isBot: false } },
    ],
  };

  const merges = mergesFromGitHub(github);
  assert.deepEqual(merges, {
    asOf: NOW,
    events: [
      { at: '2026-11-16T10:00:00Z', pr: 40, by: 'loop' },
      { at: '2026-11-16T11:00:00Z', pr: 41, by: 'bot' },
      { at: '2026-11-16T12:00:00Z', pr: 42, by: 'bot', revertOf: 39 },
      { at: '2026-11-16T13:00:00Z', pr: 43, by: 'human', revertOf: 40 },
      { at: '2026-11-16T14:00:00Z', pr: 44, by: 'human' },
    ],
  });
  assert.equal('revertOf' in merges.events[0], false);
  assert.deepEqual(mergesFromGitHub(undefined), { asOf: undefined, events: [] });
});

test('collect populates github source and computeC returns measurable C1 and C2', async () => {
  const proj = '/fixture/acme__widget';
  const usageLine = JSON.stringify({
    at: '2026-11-16T09:00:00.000Z',
    issue: 10,
    inTok: 40000,
    outTok: 10000,
    parseOk: true,
    cost: 0.15,
  });
  const io = memoryIo({
    [join(proj, 'state', 'usage.jsonl')]: `${usageLine}\n`,
  });

  const before = Date.now();
  const sources = await collect(io, proj, {
    projectDir: proj,
    githubRun: fakeRunner(),
  });
  const after = Date.now();

  assert.ok(sources.github.asOf >= before && sources.github.asOf <= after);
  assert.equal(sources.github.issues.length, 2);
  assert.equal(sources.github.prs.length, 3);

  const [c1, c2] = computeC({ now: NOW, sources });
  assert.equal(c1.id, 'C1');
  assert.equal(c1.measurable, true);
  assert.equal(c1.value, 50000);
  assert.equal(c2.id, 'C2');
  assert.equal(c2.measurable, true);
  assert.equal(c2.value, 0.15);
});

test('failing gh runner logs one stderr line and --summary still exits 0', async () => {
  const proj = '/fixture/acme__widget';
  const failingRun = async () => {
    throw new Error('gh auth required');
  };
  const io = memoryIo({}, failingRun);

  const code = await main(['--summary', '--project-dir', proj, '--now', NOW_ISO], io);
  assert.equal(code, 0);
  const errLines = io.err.trimEnd().split('\n').filter(Boolean);
  assert.equal(errLines.length, 1);
  assert.match(errLines[0], /github reader failed/);
  assert.match(io.out, /^\| Dim \| Sub-metric \| Current value \| Level \| Level-5 target \|/m);
  assert.match(io.out, /Scores: U (?:\d|n\/m) · L (?:\d|n\/m) · I (?:\d|n\/m) · D (?:\d|n\/m) · Q (?:\d|n\/m) · C (?:\d|n\/m) · overall (?:\d|n\/m)/);
});

test('--no-github skips the runner even when --repo is provided', async () => {
  const calls = [];
  const io = memoryIo({}, fakeRunner(FIXTURE_ISSUES, FIXTURE_PRS, calls));

  const code = await main(['--summary', '--repo', 'acme/widget', '--no-github', '--now', NOW_ISO], io);
  assert.equal(code, 0);
  assert.equal(calls.length, 0);
  assert.equal(io.err, '');
});

test('collect derives repo from stateDir parent when repo and projectDir are absent', async () => {
  const calls = [];
  const stateDir = '/tmp/Liyuk__roundtable-work/state';
  const io = memoryIo({});

  const sources = await collect(io, '/tmp/unrelated', {
    stateDir,
    githubRun: fakeRunner(FIXTURE_ISSUES, FIXTURE_PRS, calls),
  });

  assert.equal(calls.length, 2);
  assert.equal(calls[0][calls[0].indexOf('--repo') + 1], 'Liyuk/roundtable-work');
  assert.equal(calls[1][calls[1].indexOf('--repo') + 1], 'Liyuk/roundtable-work');
  assert.equal(sources.github.issues.length, 2);
  assert.equal(sources.github.prs.length, 3);
});

test('mergesFromGitHub classifies ss/ branches as loop alongside legacy rt/ branches', () => {
  const github = {
    asOf: NOW,
    prs: [
      { number: 50, mergedAt: '2026-11-16T10:00:00Z', headRefName: 'ss/50-fix', author: { login: 'alice', isBot: false } },
      { number: 51, mergedAt: '2026-11-16T11:00:00Z', headRefName: 'rt/51-fix', author: { login: 'alice', isBot: false } },
      { number: 52, mergedAt: '2026-11-16T12:00:00Z', headRefName: 'feat/ss-lookalike', author: { login: 'alice', isBot: false } },
    ],
  };

  assert.deepEqual(mergesFromGitHub(github), {
    asOf: NOW,
    events: [
      { at: '2026-11-16T10:00:00Z', pr: 50, by: 'loop' },
      { at: '2026-11-16T11:00:00Z', pr: 51, by: 'loop' },
      { at: '2026-11-16T12:00:00Z', pr: 52, by: 'human' },
    ],
  });
});

test('computeLI treats ss:self and ss:followup identically to legacy rt:self and rt:followup', () => {
  const productionStart = NOW - 7 * 24 * 60 * 60 * 1000;
  const issues = [
    { number: 1, createdAt: '2026-11-14T10:00:00Z', closedAt: '2026-11-15T10:00:00Z', labels: ['ss:self'], body: 'SoloSteward self issue' },
    { number: 2, createdAt: '2026-11-14T12:00:00Z', closedAt: '2026-11-16T12:00:00Z', labels: ['rt:self'], body: 'Legacy self issue' },
    { number: 3, createdAt: '2026-11-14T14:00:00Z', closedAt: '2026-11-16T14:00:00Z', labels: ['ss:self'], body: 'Parent: #1\nChild issue' },
    { number: 4, createdAt: '2026-11-15T08:00:00Z', closedAt: null, labels: ['ss:followup'], body: '' },
    { number: 5, createdAt: '2026-11-15T09:00:00Z', closedAt: null, labels: ['rt:followup'], body: '' },
    { number: 6, createdAt: '2026-11-15T10:00:00Z', closedAt: null, labels: ['bug'], body: 'External bug' },
  ];
  const prs = [
    { number: 101, title: 'Fix #1', mergedAt: '2026-11-15T10:00:00Z', closes: [1] },
    { number: 102, title: 'Fix #2', mergedAt: '2026-11-16T12:00:00Z', closes: [2] },
    { number: 103, title: 'Fix #3', mergedAt: '2026-11-16T14:00:00Z', closes: [3] },
  ];

  const metrics = Object.fromEntries(
    computeLI({ now: NOW, productionStart, sources: { github: { asOf: NOW, issues, prs } } }).map((m) => [m.id, m]),
  );

  // L1: two distinct 24h slices (2026-11-15 and 2026-11-16) from #1 (ss:self) and #2 (rt:self); #3 excluded by Parent: #1.
  assert.equal(metrics.L1.value, 2);
  // L2: both #1 (ss:self) and #2 (rt:self) closed with merged PRs -> 100%.
  assert.equal(metrics.L2.value, 100);
  // L3: 2 self merges (#1, #2) out of 3 loop merges (#1, #2, #3).
  assert.equal(metrics.L3.value, (200) / 3);
  // L4: only #6 is external (ss:self, rt:self, ss:followup, rt:followup are all excluded) -> 1 / 7 days.
  assert.equal(metrics.L4.value, 1 / 7);
});

test('computeLSelf recognizes ss:self alongside legacy rt:self', () => {
  const productionStart = NOW - 7 * 24 * 60 * 60 * 1000;
  const issues = [
    {
      number: 1,
      createdAt: '2026-11-14T10:00:00Z',
      closedAt: '2026-11-15T10:00:00Z',
      stateReason: 'completed',
      labels: ['ss:self'],
      body: 'Bench: L1 target\n',
    },
    {
      number: 2,
      createdAt: '2026-11-14T12:00:00Z',
      closedAt: '2026-11-15T12:00:00Z',
      stateReason: 'not_planned',
      labels: ['rt:self'],
      body: 'Bench: L2 target\n',
    },
    {
      number: 3,
      createdAt: '2026-11-14T14:00:00Z',
      closedAt: null,
      stateReason: null,
      labels: ['ss:self'],
      body: 'Parent: #1\nBench: L1 child\n',
    },
  ];
  const prs = [
    { number: 201, title: 'Fix #1', mergedAt: '2026-11-15T10:00:00Z', closes: [1] },
  ];

  const metrics = Object.fromEntries(
    computeLSelf({ now: NOW, productionStart, sources: { github: { asOf: NOW, issues, prs } }, lowestIds: ['L1'] }).map((m) => [m.id, m]),
  );

  // Cohort has #1 (ss:self) and #2 (rt:self); #3 excluded by Parent: #1.
  // L6: #1 targets L1 (1 of 2 -> 50%).
  assert.equal(metrics.L6.value, 50);
  // L7: #1 completed with merged PR (1 of 2 -> 50%).
  assert.equal(metrics.L7.value, 50);
  // L8: #2 closed as not_planned (1 of 2 -> 50%).
  assert.equal(metrics.L8.value, 50);
});

test('outcomesFromGitHub, deploysFromGitHub, handPatchesFromGit, and dailyFromGitHub wire Q/I sources', () => {
  const github = {
    asOf: NOW,
    issues: [],
    prs: [
      { number: 10, title: 'feat: a (#10)', mergedAt: '2026-11-16T01:00:00Z', closes: [1] },
      { number: 11, title: 'feat: b (#11)', mergedAt: '2026-11-16T02:00:00Z', closes: [2] },
      { number: 12, title: 'Revert "feat: b"', mergedAt: '2026-11-16T03:00:00Z', closes: [], revertOf: 11 },
    ],
  };
  const outcomes = outcomesFromGitHub(github, {
    asOf: NOW - 48 * 3600 * 1000,
    events: [{ at: '2026-11-15T00:00:00Z', pr: 9, kind: 'rework' }],
  });
  assert.equal(outcomes.asOf, NOW);
  assert.equal(outcomes.events.length, 2);
  assert.deepEqual(outcomes.events[1], { at: '2026-11-16T03:00:00Z', pr: 11, kind: 'revert', ref: 'pr#12' });

  const commits = [
    { sha: 'aaa', at: '2026-11-16T01:00:00Z', subject: 'feat: a (#10)' },
    { sha: 'bbb', at: '2026-11-16T04:00:00Z', subject: 'chore: direct tweak' },
    { sha: 'ccc', at: '2026-11-16T05:00:00Z', subject: 'Merge pull request #12 from x/y' },
  ];
  const deploys = deploysFromGitHub(github, commits);
  assert.equal(deploys.events.filter((e) => e.kind === 'pr').length, 2);
  assert.equal(deploys.events.filter((e) => e.kind === 'hand').length, 1);

  const hand = handPatchesFromGit(commits, NOW);
  assert.deepEqual(hand.events.map((e) => e.tag), ['bbb']);

  const daily = dailyFromGitHub(github, outcomes);
  assert.deepEqual(daily.events, [{ day: '2026-11-16', first_pass_n: 1, rework_n: 1 }]);
});

test('computeLI recognizes supervisor-authored defensive issues in L', () => {
  const productionStart = NOW - 30 * 24 * 3600 * 1000;
  const issues = [
    {
      number: 50,
      createdAt: '2026-11-15T10:00:00Z',
      closedAt: '2026-11-16T10:00:00Z',
      labels: ['type:bug'],
      body: 'Fingerprint: bench:U5\nDefensive fix',
      author: { login: 'owner', isBot: false },
    },
    {
      number: 51,
      createdAt: '2026-11-15T11:00:00Z',
      closedAt: '2026-11-16T11:00:00Z',
      labels: ['ss:go'],
      body: 'Regular feature',
      author: { login: 'solosteward[bot]', isBot: true },
    },
    {
      number: 52,
      createdAt: '2026-11-15T12:00:00Z',
      closedAt: null,
      labels: ['ss:go'],
      body: 'External issue',
      author: { login: 'owner', isBot: false },
    },
  ];
  const prs = [
    { number: 60, title: 'Fix #50', mergedAt: '2026-11-16T10:00:00Z', closes: [50] },
    { number: 61, title: 'Fix #51', mergedAt: '2026-11-16T11:00:00Z', closes: [51] },
  ];
  const metrics = Object.fromEntries(
    computeLI({ now: NOW, productionStart, sources: { github: { asOf: NOW, issues, prs } } }).map((m) => [m.id, m]),
  );
  assert.equal(metrics.L1.value, 1);
  assert.equal(metrics.L2.value, 100);
  assert.equal(metrics.L3.value, 100);
  assert.equal(metrics.L4.evidence.length, 1);
  assert.equal(metrics.L4.evidence[0].number, 52);
});
