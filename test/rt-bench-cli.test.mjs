import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, mkdir, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { appendDecision, collect, main, runBench, snapshot, summaryTable } from '../scripts/rt-bench.mjs';
import { computeD } from '../scripts/rt-bench/metrics-d.mjs';

// Fixture window: production start 2026-11-11T08:00Z, NOW 2026-11-17T00:00Z, so the window is 136 h.
const NOW = '2026-11-17T00:00:00.000Z';
const WS = '/fixture/ws';
const STATE = join(WS, '.roundtable', 'state');
const METRICS = '/fixture/metrics';
const IDS = [
  'U1', 'U2', 'U3', 'U4', 'U5', 'U6',
  'L1', 'L2', 'L3', 'L4', 'L5', 'L6', 'L7', 'L8',
  'I1', 'I2', 'I3', 'I4', 'I5',
  'D1', 'D2', 'D3', 'D4', 'D5',
  'Q1', 'Q2', 'Q3',
  'C1', 'C2', 'C3',
];

// Pacific (PST) decisions on 11-12, 11-14, 11-16: three episodes, more than 30 min apart.
const INTERVENTIONS = ['2026-11-12 10:00\tdecision\t#10', '2026-11-14 12:00\tdecision\t#11', '2026-11-16 06:00\tdecision\t#12'].join('\n') + '\n';
// CST (UTC+8) scheduler log: three live starts (one first, two manual), one timed-out stage (rc 124), one clean stage.
const SCHED = [
  '2026-11-12 10:00:00 CST rt-sched start pid=101 dry=False once=False',
  '2026-11-13 09:00:00 CST rt-sched start pid=102 dry=False once=False',
  '2026-11-14 09:00:00 CST rt-sched start pid=103 dry=False once=False',
  '2026-11-15 10:00:00 CST spawned worker #1 slot=1',
  '2026-11-15 10:30:00 CST worker #1 exited rc=124 state=timeout',
  '2026-11-15 11:00:00 CST spawned worker #2 slot=1',
  '2026-11-15 11:20:00 CST worker #2 exited rc=0 state=done',
  '2026-11-16 20:00:00 CST rt-sched poll ok',
].join('\n') + '\n';

function memoryIo(files = {}) {
  const io = {
    files: { ...files },
    out: '',
    err: '',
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

const fixtureFiles = {
  [join(STATE, 'interventions.tsv')]: INTERVENTIONS,
  [join(STATE, 'sched.log')]: SCHED,
};

const DEFAULT_IDS = IDS.filter((id) => !id.startsWith('L'));

test('summary table omits legacy L by default and focuses on U, D, Q, I, C', async () => {
  const io = memoryIo(fixtureFiles);
  assert.equal(await main(['--summary', '--workspace', WS, '--now', NOW], io), 0);
  const lines = io.out.trimEnd().split('\n');
  assert.equal(lines[0], '| Dim | Sub-metric | Current value | Level | Level-5 target |');
  assert.equal(lines[1], '|---|---|---|---|---|');
  const rows = lines.slice(2, 24);
  assert.equal(rows.length, 22);
  rows.forEach((row, i) => assert.match(row, new RegExp(`^\\| ${DEFAULT_IDS[i][0]} \\| ${DEFAULT_IDS[i]} [^|]+ \\| [^|]+ \\| (?:\\d|n/m) \\| [^|]+ \\|$`)));
  // Hand-derived: U1 = 136 h / 3 episodes; U3 = 3 live starts - 1 = 2; U5 = 1 timed-out stage.
  assert.equal(rows[0], '| U | U1 MTBI | 45.3 h | 4 | ≥72 h |');
  assert.equal(rows[2], '| U | U3 manual starts | 2 | 3 | 0 |');
  assert.equal(rows[4], '| U | U5 lost stages | 1 | 4 | 0 |');
  assert.match(lines[24], /^Scores: U (?:\d|n\/m) · D (?:\d|n\/m) · Q (?:\d|n\/m) · I (?:\d|n\/m) · C (?:\d|n\/m) · overall (?:\d|n\/m)$/);
  assert.equal(io.files[join(STATE, 'bench.jsonl')], undefined);
});

test('--include-legacy-l restores L1-L8 rows and L score for historical inspection', async () => {
  const io = memoryIo(fixtureFiles);
  assert.equal(await main(['--summary', '--include-legacy-l', '--workspace', WS, '--now', NOW], io), 0);
  const lines = io.out.trimEnd().split('\n');
  assert.equal(lines[0], '| Dim | Sub-metric | Current value | Level | Level-5 target |');
  assert.equal(lines[1], '|---|---|---|---|---|');
  const rows = lines.slice(2, 32);
  assert.equal(rows.length, 30);
  rows.forEach((row, i) => assert.match(row, new RegExp(`^\\| ${IDS[i][0]} \\| ${IDS[i]} [^|]+ \\| [^|]+ \\| (?:\\d|n/m) \\| [^|]+ \\|$`)));
  assert.match(lines[32], /^Scores: U (?:\d|n\/m) · L (?:\d|n\/m) · I (?:\d|n\/m) · D (?:\d|n\/m) · Q (?:\d|n\/m) · C (?:\d|n\/m) · overall (?:\d|n\/m)$/);
});

test('daily writes exactly one row with the snapshot schema and 30 ids', async () => {
  const io = memoryIo(fixtureFiles);
  assert.equal(await main(['--daily', '--workspace', WS, '--now', NOW], io), 0);
  assert.equal(io.out, '');
  const lines = io.files[join(STATE, 'bench.jsonl')].split('\n');
  assert.equal(lines.length, 2);
  assert.equal(lines[1], '');
  const row = JSON.parse(lines[0]);
  assert.deepEqual(Object.keys(row).sort(), ['at', 'dimensions', 'ids', 'sources', 'window']);
  assert.deepEqual(Object.keys(row.ids), IDS);
  for (const id of IDS) {
    assert.deepEqual(Object.keys(row.ids[id]).sort(), id === 'L5' ? ['level', 'measurable', 'proxy', 'value'] : ['level', 'measurable', 'value']);
  }
  assert.equal(row.ids.L5.proxy, true);
  assert.equal(row.at, NOW);
  assert.equal(row.ids.U3.value, 2);
  assert.equal(row.ids.U3.measurable, true);
});

test('empty state: all 30 ids not measurable at level 0 and shown as n/m', async () => {
  const io = memoryIo();
  await main(['--daily', '--workspace', WS, '--now', NOW], io);
  const row = JSON.parse(io.files[join(STATE, 'bench.jsonl')]);
  for (const id of IDS) assert.deepEqual([row.ids[id].level, row.ids[id].measurable], [0, false]);

  const summary = memoryIo();
  await main(['--summary', '--workspace', WS, '--now', NOW], summary);
  const rows = summary.out.split('\n').slice(2, 24);
  assert.equal(rows.length, 22);
  for (const row of rows) assert.match(row, /\| n\/m \| n\/m \|/);
  assert.match(summary.out, /^Scores: U n\/m · D n\/m · Q n\/m · I n\/m · C n\/m · overall n\/m$/m);
});

test('--metrics-dir also appends one line to the metrics file', async () => {
  const io = memoryIo(fixtureFiles);
  await main(['--daily', '--workspace', WS, '--now', NOW, '--metrics-dir', METRICS], io);
  assert.equal(io.files[join(STATE, 'bench.jsonl')].split('\n').length, 2);
  assert.equal(io.files[join(METRICS, 'bench.jsonl')], io.files[join(STATE, 'bench.jsonl')]);
});

test('no mode flag or both flags: usage on stderr and exit code 2', async () => {
  const none = memoryIo(fixtureFiles);
  assert.equal(await main(['--workspace', WS, '--now', NOW], none), 2);
  assert.match(none.err, /usage/);
  assert.equal(Object.keys(none.files).length, 2);

  const both = memoryIo(fixtureFiles);
  assert.equal(await main(['--daily', '--summary', '--workspace', WS, '--now', NOW], both), 2);
  assert.match(both.err, /usage/);
});

test('collect derives usage from a v2 project dir logs/runs.jsonl without .roundtable/state', async () => {
  const projectDir = await mkdtemp(join(tmpdir(), 'rt-bench-proj-'));
  try {
    await mkdir(join(projectDir, 'logs'), { recursive: true });
    const runAt = '2026-11-16T22:00:00.000Z';
    const runs = [
      JSON.stringify({
        at: runAt, slug: 'owner__repo', issue: 1030, lane: '1', stage: 'implement',
        role: 'implementer', model: 'gemini-4-hydrogen-medium', status: 'ok', durationMs: 1200,
        tokens: { input: 1200, output: 300, total: 1500 },
      }),
      JSON.stringify({
        at: '2026-11-16T22:00:01.000Z', slug: 'owner__repo', issue: 1030, lane: '1', stage: 'local-check',
        role: 'local-check', model: null, status: 'ok', durationMs: 100, tokens: null, checkExit: 0,
      }),
    ].join('\n') + '\n';
    await writeFile(join(projectDir, 'logs', 'runs.jsonl'), runs);

    const realReadIo = { readText: async (p) => readFile(p, 'utf8').catch((e) => (e.code === 'ENOENT' ? null : Promise.reject(e))) };
    const sources = await collect(realReadIo, projectDir);
    assert.equal(sources.usage.asOf, Date.parse(runAt));
    assert.equal(sources.usage.events.length, 1);
    const [ev] = sources.usage.events;
    assert.equal(ev.issue, 1030);
    assert.equal(ev.role, 'implementer');
    assert.equal(ev.model, 'gemini-4-hydrogen-medium');
    assert.equal(ev.inTok, 1200);
    assert.equal(ev.outTok, 300);
    assert.equal(ev.parseOk, true);

    assert.equal(await main(['--daily', '--project-dir', projectDir, '--now', NOW]), 0);
    const row = JSON.parse(await readFile(join(projectDir, 'state', 'bench.jsonl'), 'utf8'));
    assert.equal(row.sources.usage, runAt);
  } finally {
    await rm(projectDir, { recursive: true, force: true });
  }
});

test('--state-dir reads ledgers from explicit state dir and derives usage from sibling logs/runs.jsonl', async () => {
  const proj = '/fixture/v2-proj';
  const stateDir = join(proj, 'state');
  const runAt = '2026-11-16T21:00:00.000Z';
  const io = memoryIo({
    [join(stateDir, 'interventions.tsv')]: INTERVENTIONS,
    [join(proj, 'logs', 'runs.jsonl')]: JSON.stringify({
      at: runAt, issue: 42, role: 'implementer', model: 'm1', status: 'ok', tokens: { input: 50, output: 10 },
    }) + '\n',
  });
  assert.equal(await main(['--daily', '--state-dir', stateDir, '--now', NOW], io), 0);
  const row = JSON.parse(io.files[join(stateDir, 'bench.jsonl')]);
  assert.equal(row.sources.usage, runAt);
  assert.equal(row.ids.U1.measurable, true);
});

test('--daily with --workspace pointing at a v2 project dir writes bench.jsonl under state/', async () => {
  const proj = '/fixture/v2-ws';
  const runAt = '2026-11-16T21:30:00.000Z';
  const io = memoryIo({
    [join(proj, 'logs', 'runs.jsonl')]: JSON.stringify({
      at: runAt, issue: 7, role: 'implementer', model: 'm1', status: 'ok', tokens: { input: 25, output: 5 },
    }) + '\n',
  });
  assert.equal(await main(['--daily', '--workspace', proj, '--now', NOW], io), 0);
  assert.equal(io.files[join(proj, '.roundtable', 'state', 'bench.jsonl')], undefined);
  const row = JSON.parse(io.files[join(proj, 'state', 'bench.jsonl')]);
  assert.equal(row.sources.usage, runAt);
});

test('collect reads interventions.jsonl without TSV and feeds metrics-u and metrics-d', async () => {
  const proj = '/fixture/v2-iv-jsonl';
  const stateDir = join(proj, 'state');
  const t1 = '2026-11-16T10:00:00.000Z';
  const t2 = '2026-11-16T22:00:00.000Z';
  const ivJsonl = [
    JSON.stringify({ v: 1, id: 'iv:a', at: t1, category: 'decision', ref: '#55', reason: 'owner blocked', internalized: 'no', source: 'owner', kind: 'pause' }),
    JSON.stringify({ v: 1, id: 'iv:b', at: t2, category: 'decision', ref: '#55', reason: 'owner resumed', internalized: 'no', source: 'owner', kind: 'resume' }),
  ].join('\n') + '\n';
  const io = memoryIo({
    [join(stateDir, 'interventions.jsonl')]: ivJsonl,
  });
  const sources = await collect(io, proj, { projectDir: proj });
  assert.equal(sources.interventions.asOf, Date.parse(t2));
  assert.equal(sources.interventions.events.length, 2);
  assert.equal(sources.interventions.events[0].kind, 'decision');
  assert.equal(sources.interventions.events[0].eventKind, 'pause');
  assert.equal(sources.interventions.events[1].eventKind, 'resume');

  assert.equal(await main(['--daily', '--project-dir', proj, '--now', NOW], io), 0);
  const row = JSON.parse(io.files[join(stateDir, 'bench.jsonl')]);
  assert.equal(row.sources.interventions, t2);
  assert.equal(row.ids.U1.measurable, true);
  assert.equal(row.ids.D1.measurable, true);
  assert.equal(row.ids.D1.value, 2);
});

test('collect prefers interventions.jsonl over interventions.tsv when both exist', async () => {
  const proj = '/fixture/v2-iv-both';
  const stateDir = join(proj, 'state');
  const jsonlAt = '2026-11-16T23:00:00.000Z';
  const io = memoryIo({
    [join(stateDir, 'interventions.jsonl')]: JSON.stringify({
      v: 1, id: 'iv:new', at: jsonlAt, category: 'liveness', ref: '#99', reason: 'ci red', internalized: 'no', source: 'self', kind: 'pause',
    }) + '\n',
    [join(stateDir, 'interventions.tsv')]: INTERVENTIONS,
  });
  const sources = await collect(io, proj, { projectDir: proj });
  assert.equal(sources.interventions.asOf, Date.parse(jsonlAt));
  assert.deepEqual(sources.interventions.events, []);
  assert.deepEqual(sources.self.events.map((e) => [e.kind, e.ref]), [['liveness', '#99']]);
  assert.deepEqual(sources.waits.spans, [
    { issue: 99, label: '#99', startedAt: jsonlAt, endedAt: null, redLine: false },
  ]);
});

test('snapshot preserves boolean proxy on L5 and omits non-boolean proxy', () => {
  const window = { start: '2026-11-11T08:00:00.000Z', end: NOW };
  const makeResults = (l5Extra) => IDS.map((id) => (
    id === 'L5'
      ? { id, value: 2.5, level: 4, measurable: true, window, ...l5Extra }
      : { id, value: 0, level: 0, measurable: false, window }
  ));
  const scores = { U: 0, L: 0, I: 0, D: 0, overall: 0 };

  const withFalse = snapshot(makeResults({ proxy: false }), scores, {}, Date.parse(NOW));
  assert.equal(withFalse.ids.L5.proxy, false);

  const withTrue = snapshot(makeResults({ proxy: true }), scores, {}, Date.parse(NOW));
  assert.equal(withTrue.ids.L5.proxy, true);

  const withOmitted = snapshot(makeResults({}), scores, {}, Date.parse(NOW));
  assert.equal('proxy' in withOmitted.ids.L5, false);

  const withNonBool = snapshot(makeResults({ proxy: 'yes' }), scores, {}, Date.parse(NOW));
  assert.equal('proxy' in withNonBool.ids.L5, false);
});

test('summaryTable appends (proxy) on L5 only when proxy === true with includeLegacyL', () => {
  const makeRow = (l5) => ({
    ids: Object.fromEntries(IDS.map((id) => [id, id === 'L5' ? l5 : { value: 0, level: 0, measurable: false }])),
    dimensions: { U: 0, L: 0, I: 0, D: 0, overall: 0 },
  });
  const l5Line = (row) => summaryTable(row, { includeLegacyL: true }).split('\n').find((line) => line.includes('| L5 idle hours |'));

  assert.equal(l5Line(makeRow({ value: 2.5, level: 4, measurable: true, proxy: false })), '| L | L5 idle hours | 2.5 h | 4 | ≤1 h |');
  assert.equal(l5Line(makeRow({ value: 2.5, level: 4, measurable: true, proxy: true })), '| L | L5 idle hours | 2.5 h (proxy) | 4 | ≤1 h |');
  assert.equal(l5Line(makeRow({ value: 2.5, level: 4, measurable: true })), '| L | L5 idle hours | 2.5 h | 4 | ≤1 h |');
  assert.equal(summaryTable(makeRow({ value: 2.5, level: 4, measurable: true, proxy: true })).includes('| L5 idle hours |'), false);
});

test('daily and summary preserve proxy=false from fresh queue-snapshot.jsonl and proxy=true from sched.log fallback', async () => {
  const queueFiles = {
    ...fixtureFiles,
    [join(STATE, 'queue-snapshot.jsonl')]: [
      JSON.stringify({ at: '2026-11-16T20:00:00.000Z', running: 0, claimable: 0 }),
      JSON.stringify({ at: '2026-11-16T22:00:00.000Z', running: 1, claimable: 0 }),
    ].join('\n') + '\n',
  };

  const dailyQueue = memoryIo(queueFiles);
  assert.equal(await main(['--daily', '--workspace', WS, '--now', NOW], dailyQueue), 0);
  const queueRow = JSON.parse(dailyQueue.files[join(STATE, 'bench.jsonl')]);
  assert.equal(queueRow.ids.L5.proxy, false);

  const summaryQueue = memoryIo(queueFiles);
  assert.equal(await main(['--summary', '--include-legacy-l', '--workspace', WS, '--now', NOW], summaryQueue), 0);
  assert.equal(summaryQueue.out.split('\n').find((l) => l.includes('| L5 idle hours |')), '| L | L5 idle hours | 2.0 h | 4 | ≤1 h |');

  const summaryFallback = memoryIo(fixtureFiles);
  assert.equal(await main(['--summary', '--include-legacy-l', '--workspace', WS, '--now', NOW], summaryFallback), 0);
  assert.match(summaryFallback.out.split('\n').find((l) => l.includes('| L5 idle hours |')), /\(proxy\) \|/);
});

test('collect populates sources.merges from GitHub PRs and runBench computes measurable D4/D5', async () => {
  const proj = '/fixture/v2-gh-merges';
  const rawPrs = [
    {
      number: 101,
      title: 'feat: loop A',
      mergedAt: '2026-11-16T10:00:00.000Z',
      headRefName: 'rt/101-loop-a',
      author: { login: 'owner' },
      closingIssuesReferences: [],
      body: '',
    },
    {
      number: 102,
      title: 'feat: loop B',
      mergedAt: '2026-11-16T11:00:00.000Z',
      headRefName: 'rt/102-loop-b',
      author: { login: 'owner' },
      closingIssuesReferences: [],
      body: '',
    },
    {
      number: 103,
      title: 'revert: loop B',
      mergedAt: '2026-11-16T12:00:00.000Z',
      headRefName: 'rt/103-revert-b',
      author: { login: 'owner' },
      closingIssuesReferences: [],
      body: 'Revert of #102',
    },
    {
      number: 104,
      title: 'docs: human PR',
      mergedAt: '2026-11-16T13:00:00.000Z',
      headRefName: 'docs-fix',
      author: { login: 'alice' },
      closingIssuesReferences: [],
      body: '',
    },
    {
      number: 105,
      title: 'chore: bot PR',
      mergedAt: '2026-11-16T14:00:00.000Z',
      headRefName: 'dependabot/npm',
      author: { login: 'dependabot[bot]', is_bot: true },
      closingIssuesReferences: [],
      body: '',
    },
  ];
  const githubRun = async (args) => (args[0] === 'issue' ? [] : rawPrs);
  const io = memoryIo();
  const sources = await collect(io, proj, { repo: 'owner/repo', githubRun });

  assert.equal(typeof sources.merges.asOf, 'number');
  assert.deepEqual(sources.merges.events, [
    { at: '2026-11-16T10:00:00.000Z', pr: 101, by: 'loop' },
    { at: '2026-11-16T11:00:00.000Z', pr: 102, by: 'loop' },
    { at: '2026-11-16T12:00:00.000Z', pr: 103, by: 'loop', revertOf: 102 },
    { at: '2026-11-16T13:00:00.000Z', pr: 104, by: 'human' },
    { at: '2026-11-16T14:00:00.000Z', pr: 105, by: 'bot' },
  ]);

  // Set merges.asOf within NOW's freshness window so D4/D5 are measurable regardless of wall clock.
  const nowMs = Date.parse(NOW);
  sources.merges.asOf = nowMs - 60_000;
  const { results } = runBench(sources, nowMs);
  const d4 = results.find((r) => r.id === 'D4');
  const d5 = results.find((r) => r.id === 'D5');

  // Good merges: #101 (loop), #104 (human); #102 reverted by #103; #105 bot ignored by D4/D5.
  // D4 = 1 revert / 1 good loop merge = 100%; D5 = 1 loop / (1 loop + 1 human) = 50%.
  assert.equal(d4.measurable, true);
  assert.equal(d4.value, 100);
  assert.equal(d5.measurable, true);
  assert.equal(d5.value, 50);
});

test('collect returns empty merges when GitHub is disabled or fails', async () => {
  const proj = '/fixture/v2-gh-empty';
  const io = memoryIo();

  const disabled = await collect(io, proj, { repo: 'owner/repo', noGithub: true });
  assert.deepEqual(disabled.merges, { asOf: undefined, events: [] });

  const failed = await collect(io, proj, {
    repo: 'owner/repo',
    githubRun: async () => { throw new Error('gh unavailable'); },
  });
  assert.deepEqual(failed.merges, { asOf: undefined, events: [] });
  assert.match(io.err, /github reader failed/);
});

test('collect populates sources.waits from interventions.jsonl and computeD scores D2', async () => {
  const proj = '/fixture/v2-iv-waits';
  const stateDir = join(proj, 'state');
  const t1 = '2026-11-16T10:00:00.000Z';
  const t2 = '2026-11-16T16:00:00.000Z';
  const t3 = '2026-11-16T20:00:00.000Z';
  const ivJsonl = [
    JSON.stringify({ v: 1, id: 'iv:1', at: t1, category: 'decision', ref: '#55', reason: 'owner blocked', internalized: 'no', source: 'owner', kind: 'pause' }),
    JSON.stringify({ v: 1, id: 'iv:2', at: t2, category: 'decision', ref: '#55', reason: 'owner resumed', internalized: 'no', source: 'owner', kind: 'resume' }),
    JSON.stringify({ v: 1, id: 'iv:3', at: t3, category: 'liveness', ref: '#77', reason: 'red line', internalized: 'no', source: 'owner', kind: 'pause', redLine: true }),
  ].join('\n') + '\n';
  const io = memoryIo({
    [join(stateDir, 'interventions.jsonl')]: ivJsonl,
  });

  const sources = await collect(io, proj, { projectDir: proj, noGithub: true });
  assert.equal(sources.waits.asOf, Date.parse(t3));
  assert.deepEqual(sources.waits.spans, [
    { issue: 55, label: '#55', startedAt: t1, endedAt: t2, redLine: false },
    { issue: 77, label: '#77', startedAt: t3, endedAt: null, redLine: true },
  ]);

  const dResults = computeD({ now: Date.parse(NOW), sources });
  const d2 = dResults.find((r) => r.id === 'D2');
  // Longest non-red-line wait is #55 from 10:00Z to 16:00Z = 6 h (level 4: <= 12 h).
  assert.equal(d2.measurable, true);
  assert.equal(d2.value, 6);
  assert.equal(d2.level, 4);
});

test('collect reads decisions.jsonl and feeds normalized events to D3', async () => {
  const proj = '/fixture/v2-decisions';
  const stateDir = join(proj, 'state');
  const t1 = '2026-11-16T10:00:00.000Z';
  const t2 = '2026-11-16T12:00:00.000Z';
  const t3 = '2026-11-16T14:00:00.000Z';
  const t4 = '2026-11-16T16:00:00.000Z';
  const decisionsJsonl = [
    JSON.stringify({ at: t1, verdict: 'resolve', issue: 1 }),
    JSON.stringify({ at: t2, verdict: 'resolve', issue: 2 }),
    JSON.stringify({ at: t3, verdict: 'resolve', issue: 3 }),
    JSON.stringify({ at: t4, verdict: 'ask-owner', issue: 4 }),
    JSON.stringify({ at: '2026-11-16T18:00:00.000Z', verdict: 'fallback', issue: 5 }),
    'not-json',
  ].join('\n') + '\n';
  const io = memoryIo({
    [join(stateDir, 'decisions.jsonl')]: decisionsJsonl,
  });

  const sources = await collect(io, proj, { projectDir: proj, noGithub: true });
  assert.equal(sources.decisions.asOf, Date.parse(t4));
  assert.equal(sources.decisions.events.length, 4);
  assert.deepEqual(
    sources.decisions.events.map((e) => [e.at, e.verdict]),
    [
      [t1, 'resolve'],
      [t2, 'resolve'],
      [t3, 'resolve'],
      [t4, 'ask-owner'],
    ],
  );

  const dResults = computeD({ now: Date.parse(NOW), sources });
  const d3 = dResults.find((r) => r.id === 'D3');
  // 3 resolve / 4 counted decisions = 75% (level 1: >= 60%, < 80%).
  assert.equal(d3.measurable, true);
  assert.equal(d3.value, 75);
  assert.equal(d3.level, 1);
});

test('collect returns empty decisions source when decisions.jsonl is missing', async () => {
  const proj = '/fixture/v2-no-decisions';
  const io = memoryIo();

  const sources = await collect(io, proj, { projectDir: proj, noGithub: true });
  assert.deepEqual(sources.decisions, { asOf: undefined, events: [] });

  const dResults = computeD({ now: Date.parse(NOW), sources });
  const d3 = dResults.find((r) => r.id === 'D3');
  assert.equal(d3.measurable, false);
  assert.equal(d3.level, 0);
});

test('appendDecision appends a valid formatted row to decisions.jsonl', async () => {
  const stateDir = '/fixture/state';
  const io = memoryIo();
  const at = '2026-11-16T15:30:00.000Z';

  await appendDecision(stateDir, {
    at,
    verdict: 'resolve',
    id: 'dec:1',
    ref: '#1089',
    reason: 'self-settled decision',
  }, io);

  const text = io.files[join(stateDir, 'decisions.jsonl')];
  assert.ok(text.endsWith('\n'));
  const lines = text.split('\n');
  assert.equal(lines.length, 2);
  assert.equal(lines[1], '');
  assert.deepEqual(JSON.parse(lines[0]), {
    v: 1,
    at,
    verdict: 'resolve',
    id: 'dec:1',
    ref: '#1089',
    reason: 'self-settled decision',
  });
});

test('appendDecision rejects invalid input with TypeError without writing', async () => {
  const stateDir = '/fixture/state';
  const io = memoryIo();

  await assert.rejects(
    () => appendDecision(stateDir, { at: '2026-11-16T15:30:00.000Z', verdict: 'fallback' }, io),
    TypeError,
  );
  await assert.rejects(
    () => appendDecision(stateDir, { at: 'not-a-date', verdict: 'resolve' }, io),
    TypeError,
  );
  assert.equal(io.files[join(stateDir, 'decisions.jsonl')], undefined);
});

test('collect excludes source=self from interventions while preserving self (U6) and D2 waits', async () => {
  const proj = '/fixture/v2-iv-self';
  const stateDir = join(proj, 'state');
  const tOwner = '2026-11-16T08:00:00.000Z';
  const tSelfPause = '2026-11-16T10:00:00.000Z';
  const tSelfResume = '2026-11-16T16:00:00.000Z';
  const ivJsonl = [
    JSON.stringify({ v: 1, id: 'iv:owner', at: tOwner, category: 'decision', ref: '#10', reason: 'owner decision', internalized: 'no', source: 'owner', kind: 'pause' }),
    JSON.stringify({ v: 1, id: 'iv:self-p', at: tSelfPause, category: 'decision', ref: '#20', reason: 'self block', internalized: 'no', source: 'self', kind: 'pause' }),
    JSON.stringify({ v: 1, id: 'iv:self-r', at: tSelfResume, category: 'decision', ref: '#20', reason: 'self cleared', internalized: 'no', source: 'self', kind: 'resume' }),
  ].join('\n') + '\n';
  const io = memoryIo({
    [join(stateDir, 'interventions.jsonl')]: ivJsonl,
  });

  const sources = await collect(io, proj, { projectDir: proj, noGithub: true });
  // Only the owner row remains in counted interventions; asOf tracks the ledger.
  assert.equal(sources.interventions.asOf, Date.parse(tSelfResume));
  assert.deepEqual(sources.interventions.events.map((e) => e.id), ['iv:owner']);
  // self rows remain intact for U6.
  assert.equal(sources.self.asOf, Date.parse(tSelfResume));
  assert.deepEqual(sources.self.events.map((e) => e.id), ['iv:self-p', 'iv:self-r']);
  // Unfiltered rows feed waitsFromInterventions so self pause/resume pairs cleanly for D2.
  assert.equal(sources.waits.asOf, Date.parse(tSelfResume));
  assert.deepEqual(sources.waits.spans, [
    { issue: 10, label: '#10', startedAt: tOwner, endedAt: null, redLine: false },
    { issue: 20, label: '#20', startedAt: tSelfPause, endedAt: tSelfResume, redLine: false },
  ]);

  const { results } = runBench(sources, Date.parse(NOW));
  const byId = Object.fromEntries(results.map((r) => [r.id, r]));
  // Window is 2026-11-11T08:00Z to 2026-11-17T00:00Z (136 h).
  // U1: 1 episode (owner only) => 136 h; U2: gap before tOwner = 120 h.
  assert.equal(byId.U1.measurable, true);
  assert.equal(byId.U1.value, 136);
  assert.equal(byId.U2.measurable, true);
  assert.equal(byId.U2.value, 120);
  // U6: 1 slice has self events.
  assert.equal(byId.U6.measurable, true);
  assert.equal(byId.U6.value, 1);
  // D1: 1 counted decision intervention (owner only, not the 2 self rows).
  assert.equal(byId.D1.measurable, true);
  assert.equal(byId.D1.value, 1);
  // D2: longest open/closed wait is #10 (tOwner 08:00Z -> NOW 00:00Z = 16 h).
  assert.equal(byId.D2.measurable, true);
  assert.equal(byId.D2.value, 16);
});

const execFileAsync = promisify(execFile);

test('invoking rt-bench.mjs and v2-exam-scorer.mjs through symlinks executes main()', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'rt-bench-symlink-'));
  try {
    const rtBenchTarget = fileURLToPath(new URL('../scripts/rt-bench.mjs', import.meta.url));
    const rtBenchLink = join(dir, 'rt-bench.mjs');
    await symlink(rtBenchTarget, rtBenchLink);

    const benchRes = await execFileAsync(process.execPath, [rtBenchLink, '--summary', '--no-github', '--workspace', dir]);
    assert.match(benchRes.stdout, /^\| Dim \| Sub-metric \| Current value \| Level \| Level-5 target \|/m);
    assert.match(benchRes.stdout, /^Scores: U (?:\d|n\/m) · D (?:\d|n\/m) · Q (?:\d|n\/m) · I (?:\d|n\/m) · C (?:\d|n\/m) · overall (?:\d|n\/m)$/m);

    const scorerTarget = fileURLToPath(new URL('../scripts/v2-exam-scorer.mjs', import.meta.url));
    const scorerLink = join(dir, 'v2-exam-scorer.mjs');
    await symlink(scorerTarget, scorerLink);

    const scorerRes = await execFileAsync(process.execPath, [scorerLink, '--workspace', dir]);
    assert.ok(scorerRes.stdout.trim().length > 0);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
