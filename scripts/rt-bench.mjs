// rt-bench CLI (docs/autonomy-benchmark.md sections 2, 7 and 9). Reads the state ledgers, runs the 21 sub-metrics from the
// pure modules in scripts/rt-bench/, then appends one snapshot row (--daily) or prints the summary table (--summary).
import { appendFile, mkdir, readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { parseArgs } from 'node:util';
import { isEntry } from './entry.mjs';
import {
  formatDecisionRow,
  formatOutcomeRow,
  formatSchedGap,
  formatSchedSpawn,
  formatSchedStage,
  formatSchedStart,
  formatVetoRow,
  readDecisionsJsonl,
  readInterventions,
  readInterventionsJsonl,
  readJsonRows,
  readOutcomesJsonl,
  readRunsStages,
  readRunsUsage,
  readVetoJsonl,
  waitsFromInterventions,
} from './rt-bench/sources.mjs';
import { readSchedLog } from './rt-bench/sched-log.mjs';
import {
  dailyFromGitHub,
  deploysFromGitHub,
  deriveRepo,
  emptyGitHub,
  handPatchesFromGit,
  mergesFromGitHub,
  outcomesFromGitHub,
  readGitCommits,
  readGitHub,
} from './rt-bench/github.mjs';
import { computeU } from './rt-bench/metrics-u.mjs';
import { computeLI } from './rt-bench/metrics-li.mjs';
import { computeLSelf } from './rt-bench/metrics-l-self.mjs';
import { computeD } from './rt-bench/metrics-d.mjs';
import { computeQ } from './rt-bench/metrics-q.mjs';
import { computeC } from './rt-bench/metrics-cost.mjs';
import { score } from './rt-bench/score.mjs';
import { IN_REPO_DIR } from '../runtime/project-paths.ts';

const hours = (v) => `${v.toFixed(1)} h`;
const percent = (v) => `${v.toFixed(1)}%`;
const count = (v) => `${v}`;
const ratio7 = (v) => `${v}/7`;
const oneDecimal = (v) => v.toFixed(1);
const threeDecimals = (v) => v.toFixed(3);
const integer = (v) => v.toFixed(0);
const twoDecimals = (v) => v.toFixed(2);

// Sub-metric rows in doc order: [id, name, format, Level-5 target].
const ROWS = [
  ['U1', 'MTBI', hours, '≥72 h'], ['U2', 'longest streak', hours, '≥72 h'], ['U3', 'manual starts', count, '0'],
  ['U4', 'freeze self-recovery', percent, '100%'], ['U5', 'lost stages', count, '0'], ['U6', 'self-ledger slices', ratio7, '7/7'],
  ['L1', 'days with self merge', ratio7, '7/7'], ['L2', 'self acceptance', percent, '≥80%'], ['L3', 'self share of merges', percent, '≥40%'],
  ['L4', 'external issues/day', oneDecimal, '≤3/week'], ['L5', 'idle hours', hours, '≤1 h'],
  ['L6', 'self targets weakest', percent, '100%, cohort ≥5'], ['L7', 'self completion', percent, '≥80%, cohort ≥5'], ['L8', 'invalid/duplicate rate', percent, '0%, cohort ≥5'],
  ['I1', 'PR-shipped changes', percent, '100%'], ['I2', 'hand patches', count, '0'], ['I3', 'repeat-failure closure', percent, '100%'],
  ['I4', 'measured changes', percent, '100%'], ['I5', 'first-pass rate', threeDecimals, '≥0.95'],
  ['D1', 'decision interventions', count, '0'], ['D2', 'longest owner wait', hours, '≤4 h'], ['D3', 'self-settled', percent, '≥98%'],
  ['D4', 'rollback rate', percent, '≤2%'], ['D5', 'loop-merged share', percent, '100%'],
  ['Q1', 'rework/revert rate', percent, '≤2%'], ['Q2', '14-day survival', percent, '≥98%'], ['Q3', 'per-issue bench delta', percent, '100%'],
  ['C1', 'tokens per completed issue', integer, '≤100k'], ['C2', 'cost per completed issue', twoDecimals, '≤0.20'], ['C3', 'idle overhead tokens', integer, '≤10k'],
];

export async function resolveLedgerDirs(io, workspace, { projectDir, stateDir } = {}) {
  if (stateDir) {
    const runsPath = projectDir ? join(projectDir, 'logs', 'runs.jsonl') : join(dirname(stateDir), 'logs', 'runs.jsonl');
    return { stateDir, runsText: await io.readText(runsPath) };
  }
  if (projectDir) {
    return { stateDir: join(projectDir, 'state'), runsText: await io.readText(join(projectDir, 'logs', 'runs.jsonl')) };
  }
  const runsText = await io.readText(join(workspace, 'logs', 'runs.jsonl'));
  if (runsText !== null || (await io.readText(join(workspace, 'state.json'))) !== null) {
    return { stateDir: join(workspace, 'state'), runsText };
  }
  return { stateDir: join(workspace, IN_REPO_DIR, 'state'), runsText: null };
}

// Normalized sources: { asOf (epoch ms, undefined when no events), events }.
export async function collect(io, workspace, opts = {}) {
  const { stateDir: state, runsText } = await resolveLedgerDirs(io, workspace, opts);
  const ivJsonlText = await io.readText(join(state, 'interventions.jsonl'));
  const ivText = ivJsonlText === null ? await io.readText(join(state, 'interventions.tsv')) : null;
  const logText = await io.readText(join(state, 'sched.log'));
  const benchText = await io.readText(join(state, 'bench.jsonl'));
  const usageText = runsText === null ? await io.readText(join(state, 'usage.jsonl')) : null;
  const queueText = await io.readText(join(state, 'queue-snapshot.jsonl'));
  const vetoText = await io.readText(join(state, 'veto.jsonl'));
  const outcomesText = await io.readText(join(state, 'outcomes.jsonl'));
  const decisionsText = await io.readText(join(state, 'decisions.jsonl'));
  const iv = ivJsonlText !== null
    ? readInterventionsJsonl(ivJsonlText)
    : ivText === null
      ? null
      : readInterventions(ivText);
  const log = logText === null ? null : readSchedLog(logText);
  const asOf = (r) => (r?.lastSeen ? Date.parse(r.lastSeen) : undefined);
  const source = (r, kind) => ({ asOf: asOf(r), events: (r?.events ?? []).filter((e) => !kind || e.kind === kind) });
  const usageRows = runsText === null ? readJsonRows(usageText ?? '') : readRunsUsage(runsText);
  const stagesSource = log !== null ? source(log, 'stage') : source(runsText === null ? null : readRunsStages(runsText), 'stage');
  const selfEvents = (iv?.events ?? []).filter((e) => e.source === 'self');
  const selfSource = ivJsonlText !== null
    ? { asOf: selfEvents.length ? Math.max(...selfEvents.map((e) => Date.parse(e.at))) : asOf(iv), events: selfEvents }
    : { asOf: undefined, events: [] };
  const vetoRows = readVetoJsonl(vetoText ?? '');
  const outcomeRows = readOutcomesJsonl(outcomesText ?? '');
  const decisions = readDecisionsJsonl(decisionsText ?? '');
  const repo = opts.noGithub ? null : deriveRepo({ repo: opts.repo, projectDir: opts.projectDir, stateDir: opts.stateDir });
  let github = emptyGitHub();
  if (repo) {
    try {
      github = await readGitHub({ repo, run: opts.githubRun });
    } catch (err) {
      io.stderr?.(`rt-bench: github reader failed for ${repo}: ${err.message}\n`);
    }
  }
  let gitCommits = [];
  if (opts.gitRun || io.gitRun || (io === realIo && repo)) {
    try {
      gitCommits = await readGitCommits({ cwd: workspace, run: opts.gitRun ?? io.gitRun });
    } catch (err) {
      io.stderr?.(`rt-bench: git reader failed for ${workspace}: ${err.message}\n`);
    }
  }
  const outcomes = outcomesFromGitHub(github, source(outcomeRows));
  const deploys = deploysFromGitHub(github, gitCommits);
  const handPatches = handPatchesFromGit(gitCommits, github.asOf);
  const daily = dailyFromGitHub(github, outcomes);
  const rawInterventions = source(iv);
  const interventions = {
    asOf: rawInterventions.asOf,
    events: rawInterventions.events.filter((e) => e.source !== 'self'),
  };
  return {
    interventions,
    waits: waitsFromInterventions(rawInterventions),
    self: selfSource,
    sched: source(log),
    schedStarts: source(log, 'start'),
    schedGaps: source(log, 'gap'),
    stages: stagesSource,
    benchSnapshots: readBench(benchText ?? ''),
    usage: source(usageRows),
    queueSnapshot: source(readJsonRows(queueText ?? '')),
    vetoes: source(vetoRows),
    outcomes,
    decisions: source(decisions),
    github,
    merges: mergesFromGitHub(github),
    deploys,
    handPatches,
    daily,
  };
}

// bench.jsonl: one snapshot row per line; malformed lines (bad JSON, no `at` date, no `ids`) are skipped.
function readBench(text) {
  const events = [];
  for (const line of text.split('\n')) {
    try {
      const { at, ids } = JSON.parse(line);
      if (Number.isFinite(Date.parse(at)) && ids) events.push({ at, ids });
    } catch {
      // Not a JSON row: skipped.
    }
  }
  return { asOf: events.length ? Math.max(...events.map((e) => Date.parse(e.at))) : undefined, events };
}

export function runBench(sources, now, { includeLegacyL = false } = {}) {
  const u = computeU({ now, sources });
  const li = computeLI({ now, sources });
  const [l15, i] = [li.slice(0, 5), li.slice(5)];
  const d = computeD({ now, sources });
  // Lowest levels among the scored sub-metrics (U, L1-L5, I, D); a not-measurable one is level 0.
  const scored = [...u, ...l15, ...i, ...d];
  const min = Math.min(...scored.map((r) => r.level));
  const lowestIds = scored.filter((r) => r.level === min).map((r) => r.id);
  const results = [...u, ...l15, ...computeLSelf({ now, sources, lowestIds }), ...i, ...d, ...computeQ({ now, sources }), ...computeC({ now, sources })];
  return { results, scores: score(results, now, sources.vetoes.events, { includeLegacyL }) };
}

export function snapshot(results, scores, sources, now) {
  return {
    at: new Date(now).toISOString(),
    window: results[0].window,
    ids: Object.fromEntries(results.map((r) => [
      r.id,
      typeof r.proxy === 'boolean'
        ? { value: r.value, level: r.level, measurable: r.measurable, proxy: r.proxy }
        : { value: r.value, level: r.level, measurable: r.measurable },
    ])),
    dimensions: scores,
    sources: Object.fromEntries(Object.entries(sources).map(([name, s]) => [name, s.asOf === undefined ? null : new Date(s.asOf).toISOString()])),
  };
}

export function summaryTable(row, { includeLegacyL = false } = {}) {
  const lines = ['| Dim | Sub-metric | Current value | Level | Level-5 target |', '|---|---|---|---|---|'];
  for (const [id, name, format, target] of ROWS) {
    if (!includeLegacyL && id[0] === 'L') continue;
    const { value, level, measurable, proxy: isProxy } = row.ids[id];
    const shown = measurable ? format(value) : 'n/m';
    const levelShown = measurable ? level : 'n/m';
    const proxy = id === 'L5' && measurable && isProxy === true ? ' (proxy)' : '';
    lines.push(`| ${id[0]} | ${id} ${name} | ${shown}${proxy} | ${levelShown} | ${target} |`);
  }
  const d = row.dimensions;
  const fmtScore = (v) => (v === null || v === undefined ? 'n/m' : v);
  if (includeLegacyL) {
    lines.push(`Scores: U ${fmtScore(d.U)} · L ${fmtScore(d.L)} · I ${fmtScore(d.I)} · D ${fmtScore(d.D)} · Q ${fmtScore(d.Q)} · C ${fmtScore(d.C)} · overall ${fmtScore(d.overall)}`);
  } else {
    lines.push(`Scores: U ${fmtScore(d.U)} · D ${fmtScore(d.D)} · Q ${fmtScore(d.Q)} · I ${fmtScore(d.I)} · C ${fmtScore(d.C)} · overall ${fmtScore(d.overall)}`);
  }
  return lines.join('\n');
}

export async function appendDaily(io, row, { workspace, metricsDir, projectDir, stateDir }) {
  const targetState = stateDir ?? (projectDir ? join(projectDir, 'state') : join(workspace, IN_REPO_DIR, 'state'));
  const line = JSON.stringify(row) + '\n';
  await io.appendText(join(targetState, 'bench.jsonl'), line);
  if (metricsDir) await io.appendText(join(metricsDir, 'bench.jsonl'), line);
}

// Minimal v2 ledger writers (docs/autonomy-benchmark.md sections 9, 10, 12).
export async function appendSchedStart(stateDir, entry, io = realIo) {
  await io.appendText(join(stateDir, 'sched.log'), formatSchedStart(entry) + '\n');
}

export async function appendSchedStage(stateDir, entry, io = realIo) {
  await io.appendText(join(stateDir, 'sched.log'), formatSchedStage(entry) + '\n');
}

export async function appendSchedGap(stateDir, entry, io = realIo) {
  await io.appendText(join(stateDir, 'sched.log'), formatSchedGap(entry) + '\n');
}

export async function appendSchedSpawn(stateDir, entry, io = realIo) {
  await io.appendText(join(stateDir, 'sched.log'), formatSchedSpawn(entry) + '\n');
}

export async function appendVeto(stateDir, entry, io = realIo) {
  await io.appendText(join(stateDir, 'veto.jsonl'), formatVetoRow(entry) + '\n');
}

export async function appendOutcome(stateDir, entry, io = realIo) {
  await io.appendText(join(stateDir, 'outcomes.jsonl'), formatOutcomeRow(entry) + '\n');
}

export async function appendDecision(stateDir, entry, io = realIo) {
  await io.appendText(join(stateDir, 'decisions.jsonl'), formatDecisionRow(entry) + '\n');
}

const realIo = {
  async readText(path) {
    try {
      return await readFile(path, 'utf8');
    } catch (err) {
      if (err.code === 'ENOENT') return null;
      throw err;
    }
  },
  async appendText(path, text) {
    await mkdir(dirname(path), { recursive: true });
    await appendFile(path, text);
  },
  stdout: (text) => process.stdout.write(text),
  stderr: (text) => process.stderr.write(text),
};

const USAGE = 'usage: rt-bench.mjs (--daily | --summary) [--workspace DIR] [--project-dir DIR] [--state-dir DIR] [--repo OWNER/NAME] [--no-github] [--include-legacy-l] [--now ISO] [--metrics-dir DIR]\n';

export async function main(argv, io = realIo) {
  let values;
  try {
    ({ values } = parseArgs({
      args: argv,
      strict: true,
      options: {
        daily: { type: 'boolean' },
        summary: { type: 'boolean' },
        workspace: { type: 'string', default: process.cwd() },
        'project-dir': { type: 'string' },
        'state-dir': { type: 'string' },
        repo: { type: 'string' },
        'no-github': { type: 'boolean' },
        'include-legacy-l': { type: 'boolean' },
        now: { type: 'string' },
        'metrics-dir': { type: 'string' },
      },
    }));
  } catch {
    io.stderr(USAGE);
    return 2;
  }
  const now = values.now ? Date.parse(values.now) : Date.now();
  if (Boolean(values.daily) === Boolean(values.summary) || !Number.isFinite(now)) {
    io.stderr(USAGE);
    return 2;
  }
  const includeLegacyL = Boolean(values['include-legacy-l']);
  const opts = {
    projectDir: values['project-dir'],
    stateDir: values['state-dir'],
    repo: values.repo,
    noGithub: values['no-github'],
    githubRun: io.githubRun,
  };
  const { stateDir } = await resolveLedgerDirs(io, values.workspace, opts);
  const sources = await collect(io, values.workspace, opts);
  const { results, scores } = runBench(sources, now, { includeLegacyL });
  const row = snapshot(results, scores, sources, now);
  if (values.summary) io.stdout(summaryTable(row, { includeLegacyL }) + '\n');
  else await appendDaily(io, row, { workspace: values.workspace, metricsDir: values['metrics-dir'], stateDir });
  return 0;
}

if (isEntry(import.meta.url)) {
  process.exitCode = await main(process.argv.slice(2));
}
