import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { appendFileSync, chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

import {
  acceptRoundActionBody,
  ACTION_KIND,
  mergeActionBody,
} from '../../runtime/completion.ts';
import { DEFAULT_SETTINGS, examScorerScriptPath, main } from '../../runtime/cli.ts';
import { openInbox } from '../../runtime/inbox.ts';
import { INBOX_KIND, roleUsageTokens, usageTokensSpent } from '../../runtime/intake.ts';
import {
  implementerFailBody,
  implementerRunBody,
  reviewJournalBody,
  runLoop,
  usagePauseJournalId,
  usageResumeJournalId,
} from '../../runtime/pipeline.ts';
import {
  formatExamCounters,
  scoreExamCounters,
} from '../../scripts/v2-exam-scorer.mjs';

const repoRoot = fileURLToPath(new URL('../..', import.meta.url));
const SCORER = examScorerScriptPath(repoRoot);

function adapterResult(overrides = {}) {
  return {
    runId: 'run-1',
    status: 'ok',
    verdict: 'pass',
    head: 'abc123',
    artifacts: [],
    evidence: [],
    usage: { input: 1, output: 2, parseOk: true },
    ...overrides,
  };
}

function gitInit(dir) {
  execFileSync('git', ['init', '-q'], { cwd: dir });
  execFileSync('git', ['-c', 'user.email=t@example.invalid', '-c', 'user.name=t', 'commit', '-q', '--allow-empty', '-m', 'init'], { cwd: dir });
}

function pinLayout(t) {
  const workspace = mkdtempSync(join(tmpdir(), 'rt-status-ws-'));
  gitInit(workspace);
  const install = mkdtempSync(join(tmpdir(), 'rt-status-pin-'));
  mkdirSync(join(install, 'bin'), { recursive: true });
  const entryPath = join(install, 'bin', 'roundtable');
  writeFileSync(entryPath, '#!/usr/bin/env node\n');
  const grokBin = mkdtempSync(join(tmpdir(), 'rt-status-grok-'));
  const grok = join(grokBin, 'grok');
  writeFileSync(grok, '#!/bin/sh\nexit 0\n');
  chmodSync(grok, 0o755);
  mkdirSync(join(workspace, '.roundtable', 'state'), { recursive: true });
  writeFileSync(join(workspace, '.roundtable', 'settings.json'), JSON.stringify({ version: 1 }));
  t.after(() => {
    rmSync(workspace, { recursive: true, force: true });
    rmSync(install, { recursive: true, force: true });
    rmSync(grokBin, { recursive: true, force: true });
  });
  return { workspace, entryPath, pathEntries: [grokBin] };
}

function appendInboxRow(workspace, row, at) {
  const file = join(workspace, '.roundtable', 'state', 'inbox.jsonl');
  appendFileSync(file, `${JSON.stringify({ type: 'row', ...row, at })}\n`);
}

function appendActionRow(workspace, row, at) {
  const file = join(workspace, '.roundtable', 'state', 'actions.jsonl');
  appendFileSync(file, `${JSON.stringify({ type: 'row', ...row, at })}\n`);
}

test('exam scorer formats the five counter labels', () => {
  const text = formatExamCounters({
    mergesPerDay: 'none',
    firstPassRate: 'n/a',
    tokensPerMergedPr: 'n/a',
    restartBudgetExhaustions: 0,
    acceptanceRounds: 'none',
  });
  assert.match(text, /merges per day:/);
  assert.match(text, /first-pass rate:/);
  assert.match(text, /tokens per merged pull request:/);
  assert.match(text, /restart-budget exhaustions:/);
  assert.match(text, /acceptance rounds per requirement:/);
});

test('adapter usage on journal bodies sums in intake and the exam scorer', () => {
  const usage = { input: 40, output: 10, parseOk: true };
  const result = adapterResult({ runId: 'run-cap', usage });
  const body = implementerRunBody(7, result);
  assert.equal(roleUsageTokens(body), 50);
  const rows = [{ id: 'implementer:run:7', kind: INBOX_KIND.implementerRun, body, at: 1 }];
  assert.equal(usageTokensSpent(rows), 50);
  const scores = scoreExamCounters({
    inboxRows: rows,
    actionRows: [{ id: 'merge:m7', kind: ACTION_KIND.merge, body: mergeActionBody(7, 9), at: 2 }],
  });
  assert.equal(scores.tokensPerMergedPr, '50');
});

test('exam scorer scores merges, first-pass, tokens, restart budget, and acceptance rounds', () => {
  const t0 = Date.parse('2026-12-07T12:00:00.000Z');
  const t1 = Date.parse('2026-12-07T18:00:00.000Z');
  const t2 = Date.parse('2026-12-08T10:00:00.000Z');
  const run10 = adapterResult({ runId: 'r10', usage: { input: 100, output: 50, parseOk: true } });
  const run11 = adapterResult({ runId: 'r11', usage: { input: 200, output: 100, parseOk: true } });
  const rejectReview = adapterResult({ runId: 'rev12', verdict: 'reject', head: 'head12' });
  const fail13 = adapterResult({
    runId: 'f13',
    status: 'error',
    verdict: null,
    head: null,
    usage: { input: 10, output: 5, parseOk: true },
  });
  const scores = scoreExamCounters({
    inboxRows: [
      {
        id: 'implementer:run:10',
        kind: INBOX_KIND.implementerRun,
        body: implementerRunBody(10, run10),
        at: t0 - 1000,
      },
      {
        id: 'implementer:run:11',
        kind: INBOX_KIND.implementerRun,
        body: implementerRunBody(11, run11),
        at: t0,
      },
      {
        id: 'review:head12',
        kind: INBOX_KIND.review,
        body: reviewJournalBody(12, { branch: 'rt/12-issue', head: 'head12' }, rejectReview, 'r10'),
        at: t0,
      },
      {
        id: 'implementer:fail:13:1',
        kind: INBOX_KIND.implementerFail,
        body: implementerFailBody(13, fail13),
        at: t0,
      },
      {
        id: 'restart:1',
        kind: INBOX_KIND.restartBudgetExhaustion,
        body: { failedSha: 'abcd' },
        at: t0,
      },
    ],
    actionRows: [
      { id: 'merge:a', kind: ACTION_KIND.merge, body: mergeActionBody(10, 1), at: t0 },
      { id: 'merge:b', kind: ACTION_KIND.merge, body: mergeActionBody(11, 2), at: t1 },
      { id: 'merge:c', kind: ACTION_KIND.merge, body: mergeActionBody(12, 3), at: t2 },
      { id: 'merge:d', kind: ACTION_KIND.merge, body: mergeActionBody(13, 4), at: t2 },
      {
        id: 'round:100:1',
        kind: ACTION_KIND.acceptRound,
        body: acceptRoundActionBody(100, 1),
        at: t0,
      },
      {
        id: 'round:100:2',
        kind: ACTION_KIND.acceptRound,
        body: acceptRoundActionBody(100, 2),
        at: t1,
      },
      {
        id: 'round:200:1',
        kind: ACTION_KIND.acceptRound,
        body: acceptRoundActionBody(200, 1),
        at: t2,
      },
    ],
  });
  assert.equal(scores.mergesPerDay, '2026-12-07=2, 2026-12-08=2');
  assert.equal(scores.firstPassRate, '0.500 (2/4)');
  assert.equal(scores.tokensPerMergedPr, '117');
  assert.equal(scores.restartBudgetExhaustions, 1);
  assert.equal(scores.acceptanceRounds, '#100=2, #200=1');
});

test('roundtable status shells out to the exam scorer and prints its counters', async (t) => {
  const layout = pinLayout(t);
  const day = Date.parse('2026-12-07T00:00:00.000Z');
  const result = adapterResult({ usage: { input: 40, output: 10, parseOk: true } });
  appendInboxRow(layout.workspace, {
    id: 'implementer:run:7',
    kind: INBOX_KIND.implementerRun,
    body: implementerRunBody(7, result),
  }, day);
  appendInboxRow(layout.workspace, { id: 'poll:1', kind: 'poll', body: {} }, day + 1);
  appendActionRow(layout.workspace, {
    id: 'merge:head7',
    kind: ACTION_KIND.merge,
    body: mergeActionBody(7, 9),
  }, day);

  const spawns = [];
  const stdout = { write: (text) => { lines.push(text); } };
  const lines = [];
  const code = await main(['status', '--workspace', layout.workspace], {
    entryPath: layout.entryPath,
    stdout,
    spawnFn: (command, args, options) => {
      spawns.push({ command, args, options });
      assert.equal(command, process.execPath);
      assert.equal(args[0], SCORER);
      assert.equal(args[1], '--workspace');
      assert.equal(args[2], layout.workspace);
      return {
        on(event, fn) {
          if (event === 'close') {
            fn(0, null);
          }
        },
        stdout: {
          on(event, fn) {
            if (event === 'data') {
              fn(Buffer.from(formatExamCounters({
                mergesPerDay: '2026-12-07=1',
                firstPassRate: '1.000 (1/1)',
                tokensPerMergedPr: '50',
                restartBudgetExhaustions: 0,
                acceptanceRounds: 'none',
              }) + '\n'));
            }
          },
        },
      };
    },
  });
  assert.equal(code, 0);
  const out = lines.join('');
  assert.match(out, /^pin: none\nversion: /m);
  assert.match(out, /^lastJournal: poll poll:1/m);
  assert.match(out, /merges per day:/);
  assert.match(out, /first-pass rate:/);
  assert.match(out, /tokens per merged pull request:/);
  assert.match(out, /restart-budget exhaustions:/);
  assert.match(out, /acceptance rounds per requirement:/);
  assert.equal(spawns.length, 1);
});

test('roundtable status uses the real scorer on fixture journals', async (t) => {
  const layout = pinLayout(t);
  const at = Date.parse('2026-12-06T08:00:00.000Z');
  const result = adapterResult({ usage: { input: 30, output: 20, parseOk: true } });
  appendInboxRow(layout.workspace, {
    id: 'implementer:run:3',
    kind: INBOX_KIND.implementerRun,
    body: implementerRunBody(3, result),
  }, at - 10);
  appendActionRow(layout.workspace, {
    id: 'merge:h3',
    kind: ACTION_KIND.merge,
    body: mergeActionBody(3, 30),
  }, at);
  appendActionRow(layout.workspace, {
    id: 'accept:9:1',
    kind: ACTION_KIND.acceptRound,
    body: acceptRoundActionBody(9, 1),
  }, at + 10);

  const lines = [];
  const code = await main(['status', '--workspace', layout.workspace], {
    entryPath: join(repoRoot, 'bin/solosteward.ts'),
    stdout: { write: (text) => { lines.push(text); } },
  });
  assert.equal(code, 0);
  const out = lines.join('');
  assert.match(out, /merges per day: 2026-12-06=1/);
  assert.match(out, /first-pass rate: 1\.000 \(1\/1\)/);
  assert.match(out, /tokens per merged pull request: 50/);
  assert.match(out, /restart-budget exhaustions: 0/);
  assert.match(out, /acceptance rounds per requirement: #9=1/);
});

test('roundtable status prints pin sha from releases active file and keeps version second', async (t) => {
  const layout = pinLayout(t);
  const releases = mkdtempSync(join(tmpdir(), 'rt-status-rel-'));
  t.after(() => rmSync(releases, { recursive: true, force: true }));
  const sha = 'deadbeef1234';
  mkdirSync(join(releases, sha, 'bin'), { recursive: true });
  writeFileSync(join(releases, sha, 'package.json'), JSON.stringify({ version: '0.3.0' }));
  writeFileSync(join(releases, sha, 'bin', 'roundtable.ts'), '#!/usr/bin/env node\n');
  symlinkSync(sha, join(releases, 'current'));
  writeFileSync(join(releases, 'active'), `${sha}\n`);

  const lines = [];
  const code = await main(['status', '--workspace', layout.workspace], {
    entryPath: join(releases, 'current', 'bin', 'roundtable.ts'),
    stdout: { write: (text) => { lines.push(text); } },
    examScorerOutput: async () => 'merges per day: none\n',
  });
  assert.equal(code, 0);
  const out = lines.join('');
  assert.match(out, /^pin: deadbeef1234\nversion: 0\.4\.0\nlastJournal: none\n/);
});

test('unpaused poll resolves stale usage_pause rows under older window keys idempotently', async (t) => {
  const layout = pinLayout(t);
  const settings = {
    ...DEFAULT_SETTINGS,
    e2e: { command: 'node scripts/run-tests.mjs', timeoutMs: 600000, checkName: 'e2e' },
    merge: { ...DEFAULT_SETTINGS.merge, requiredChecks: ['check'] },
  };
  const inbox = openInbox(layout.workspace);
  inbox.append({
    id: usagePauseJournalId('2026-W49'),
    kind: 'usage_pause',
    body: { percent: null, window: '2026-W49' },
  });
  inbox.append({
    id: usagePauseJournalId('2026-W50'),
    kind: 'usage_pause',
    body: { percent: null, window: '2026-W50' },
  });

  const pollOpts = {
    workspace: layout.workspace,
    entryPath: layout.entryPath,
    pathEntries: layout.pathEntries,
    settings,
    forge: { listOpenIssues: async () => [], getIssue: async () => null, addComment: async () => {} },
    stdout: { write: () => {} },
    usagePauseWindowKey: '2026-12-14T00:00:00Z',
    usagePauseAt: new Date('2026-12-07T12:00:00Z'),
    usagePercent: async () => 18,
    native: { run: async () => { throw new Error('must not run role'); } },
  };

  assert.equal(await runLoop(pollOpts), 0);
  assert.equal(await runLoop(pollOpts), 0);

  const after = openInbox(layout.workspace);
  const rows = after.rows();
  const pauses = rows.filter((row) => row.kind === 'usage_pause');
  const resumes = rows.filter((row) => row.kind === 'usage_resume');
  assert.equal(pauses.length, 2);
  assert.equal(resumes.length, 2);
  assert.ok(after.row(usageResumeJournalId('2026-W49')));
  assert.ok(after.row(usageResumeJournalId('2026-W50')));

  const lines = [];
  const code = await main(['status', '--workspace', layout.workspace], {
    entryPath: layout.entryPath,
    stdout: { write: (text) => { lines.push(text); } },
    examScorerOutput: async () => 'merges per day: none\n',
  });
  assert.equal(code, 0);
  assert.match(lines.join(''), /^lastJournal: usage_resume usage_resume:2026-W50$/m);
});
