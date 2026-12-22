import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { DEFAULT_SETTINGS } from '../../runtime/cli/project.ts';
import {
  approveJournalId,
  mergeGatesPass,
  mergeJournalId,
  mergeRequiredCheckNames,
  openActions,
  requiredChecksPass,
  runCompletionMerge,
} from '../../runtime/completion.ts';
import { openInbox } from '../../runtime/inbox.ts';
import { bodyHasField, mergeTier, pathMatches } from '../../runtime/intake.ts';
import { issueBranchName, reviewJournalId } from '../../runtime/pipeline.ts';

const E2E = 'e2e';

const SETTINGS = {
  version: 1,
  e2e: { command: 'node scripts/run-tests.mjs', timeoutMs: 600000, checkName: E2E },
  roles: {
    implementer: { mode: 'dispatch', harness: 'grok', model: 'composer-2.5' },
    reviewer: { mode: 'dispatch', harness: 'grok', model: 'composer-2.5' },
    fixer: { mode: 'dispatch', harness: 'grok', model: 'composer-2.5' },
  },
  limits: {
    usageCap: 100000,
    acceptanceRounds: 3,
    reviewTimeoutMs: 600000,
    localCheckMs: 600000,
    pollMs: 300000,
    cycleDeadlineMs: 3600000,
    maxTurns: 8,
    usagePausePercent: 90,
  },
  merge: {
    autoPaths: ['docs/**'],
    testGlobs: ['test/**', '**/*.test.*', '**/*.spec.*'],
    safetyPaths: ['runtime/completion.ts'],
    requiredChecks: ['ci'],
  },
  upgrade: { follow: false },
};

const ISSUE = 834;
const BRANCH = issueBranchName(ISSUE);
const HEAD = 'c0ffee00';
const IMPL_RUN = 'impl-run-834';
const REVIEW_RUN = 'review-run-834';

function pinWorkspace(t) {
  const workspace = mkdtempSync(join(tmpdir(), 'rt-tier-ws-'));
  mkdirSync(join(workspace, '.roundtable', 'state'), { recursive: true });
  writeFileSync(join(workspace, '.roundtable', 'settings.json'), JSON.stringify(SETTINGS));
  t.after(() => rmSync(workspace, { recursive: true, force: true }));
  return workspace;
}

function greenChecks(extra = []) {
  return [
    { name: 'ci', status: 'completed', conclusion: 'success' },
    { name: E2E, status: 'completed', conclusion: 'success' },
    ...extra,
  ];
}

function primeInbox(workspace, { review = true } = {}) {
  const inbox = openInbox(workspace);
  inbox.append({ id: `claim:issue:${ISSUE}`, kind: 'claim', body: { issue: ISSUE } });
  inbox.append({
    id: `implementer:run:${ISSUE}`,
    kind: 'implementer_run',
    body: { issue: ISSUE, runId: IMPL_RUN, head: HEAD },
  });
  if (review) {
    inbox.append({
      id: reviewJournalId(HEAD),
      kind: 'review',
      body: {
        issue: ISSUE,
        branch: BRANCH,
        head: HEAD,
        status: 'ok',
        verdict: 'pass',
        runId: REVIEW_RUN,
        implementerRunId: IMPL_RUN,
      },
    });
  }
}

function makeForge(t, overrides = {}) {
  const state = {
    squashCount: 0,
    merged: false,
    headSha: HEAD,
    squashHeads: [],
    changedFiles: ['docs/design/v2.md'],
    checks: greenChecks(),
    defaultGreen: true,
    baseFiles: new Set(['test/pipeline/tier.test.mjs']),
    comments: [],
    prDiff: '+secret-free diff',
    killOnSquash: false,
    prBody: `Closes #${ISSUE}`,
    draft: false,
    headAtSquash: HEAD,
    ...overrides.state,
  };

  const pr = () => ({
    number: 9001,
    headSha: state.headSha,
    headRef: BRANCH,
    draft: state.draft,
    merged: state.merged,
    body: state.prBody,
  });

  const forge = {
    listOpenIssues: async () => [],
    getIssue: async () => ({ number: ISSUE, body: '', labels: [] }),
    addComment: async (n, body) => { state.comments.push({ n, body }); },
    findPullRequestForBranch: async (branch) => (
      branch === BRANCH ? { number: 9001, headSha: state.headSha } : null
    ),
    createPullRequest: async () => ({ number: 9001 }),
    getPullRequest: async () => pr(),
    getPullRequestDiff: async () => state.prDiff,
    listPullRequestFiles: async () => [...state.changedFiles],
    listCheckRuns: async () => [...state.checks],
    isDefaultBranchGreen: async () => state.defaultGreen,
    isPullRequestMerged: async () => state.merged,
    fileExistsOnDefaultBranch: async (path) => state.baseFiles.has(path),
    squashMerge: async (_number, expectedHead) => {
      if (state.headSha !== expectedHead) {
        throw new Error('head does not match expected commit');
      }
      state.squashHeads.push(expectedHead);
      state.squashCount += 1;
      state.merged = true;
      if (state.killOnSquash) throw new Error('kill during squash');
    },
    listDefaultBranchCheckRuns: async () => [],
    defaultBranchContains: async () => true,
    getSquashCommitSha: async () => 'feedfacefeedfacefeedfacefeedfacefeedface',
    prepareRevertBranch: async () => ({ branch: 'rt/revert-feedfac', headSha: 'reverthead' }),
    rerunWorkflowRun: async () => {},
  };

  return { forge, state };
}

function deps(workspace, forge, scanSecrets) {
  return {
    workspace,
    settings: SETTINGS,
    forge,
    scanSecrets: scanSecrets ?? (async () => true),
  };
}

test('path outside autoPaths refuses merge', async (t) => {
  const workspace = pinWorkspace(t);
  primeInbox(workspace);
  const { forge, state } = makeForge(t, { state: { changedFiles: ['lib/extra.mjs'] } });
  const outcome = await runCompletionMerge(deps(workspace, forge), ISSUE);
  assert.equal(outcome, 'approve-first');
  assert.equal(state.squashCount, 0);
});

test('secret scan uses diff text and refuses on a hit', async (t) => {
  const workspace = pinWorkspace(t);
  primeInbox(workspace);
  const { forge, state } = makeForge(t);
  let seen = null;
  const outcome = await runCompletionMerge(
    deps(workspace, forge, async (input) => {
      seen = input;
      return false;
    }),
    ISSUE,
  );
  assert.equal(outcome, 'refused');
  assert.equal(state.squashCount, 0);
  assert.equal(seen.diff, '+secret-free diff');
  assert.deepEqual([...seen.paths], ['docs/design/v2.md']);
});

test('secret scan error refuses merge', async (t) => {
  const workspace = pinWorkspace(t);
  primeInbox(workspace);
  const { forge, state } = makeForge(t);
  const outcome = await runCompletionMerge(
    deps(workspace, forge, async () => { throw new Error('scanner down'); }),
    ISSUE,
  );
  assert.equal(outcome, 'refused');
  assert.equal(state.squashCount, 0);
});

test('missing review verdict refuses merge', async (t) => {
  const workspace = pinWorkspace(t);
  primeInbox(workspace, { review: false });
  const { forge, state } = makeForge(t);
  const outcome = await runCompletionMerge(deps(workspace, forge), ISSUE);
  assert.equal(outcome, 'refused');
  assert.equal(state.squashCount, 0);
});

test('required checks without the end-to-end name refuse merge', async (t) => {
  const workspace = pinWorkspace(t);
  primeInbox(workspace);
  const { forge, state } = makeForge(t, {
    state: { checks: [{ name: 'ci', status: 'completed', conclusion: 'success' }] },
  });
  const outcome = await runCompletionMerge(deps(workspace, forge), ISSUE);
  assert.equal(outcome, 'refused');
  assert.equal(state.squashCount, 0);
});

test('skipped optional checks do not block merge', async (t) => {
  const required = mergeRequiredCheckNames(SETTINGS);
  assert.ok(requiredChecksPass(greenChecks([
    { name: 'Pages / Deploy to GitHub Pages', status: 'completed', conclusion: 'skipped' },
  ]), required));
  const workspace = pinWorkspace(t);
  primeInbox(workspace);
  const { forge, state } = makeForge(t, {
    state: {
      checks: greenChecks([
        { name: 'Pages / Deploy to GitHub Pages', status: 'completed', conclusion: 'skipped' },
      ]),
    },
  });
  const outcome = await runCompletionMerge(deps(workspace, forge), ISSUE);
  assert.equal(outcome, 'merged');
  assert.equal(state.squashCount, 1);
});

test('a failed optional check refuses merge', () => {
  const required = mergeRequiredCheckNames(SETTINGS);
  assert.equal(requiredChecksPass(greenChecks([
    { name: 'lint', status: 'completed', conclusion: 'failure' },
  ]), required), false);
});

test('editing an existing test file is approve-first and does not squash', async (t) => {
  const workspace = pinWorkspace(t);
  primeInbox(workspace);
  const { forge, state } = makeForge(t, {
    state: { changedFiles: ['docs/a.md', 'test/pipeline/tier.test.mjs'] },
  });
  const outcome = await runCompletionMerge(deps(workspace, forge), ISSUE);
  assert.equal(outcome, 'approve-first');
  assert.equal(state.squashCount, 0);
  assert.equal(state.comments.length, 1);
  assert.ok(openActions(workspace).row(approveJournalId(HEAD)));
});

test('approve-first comments once per head across loops', async (t) => {
  const workspace = pinWorkspace(t);
  primeInbox(workspace);
  const { forge, state } = makeForge(t, { state: { changedFiles: ['lib/extra.mjs'] } });
  const d = deps(workspace, forge);
  assert.equal(await runCompletionMerge(d, ISSUE), 'approve-first');
  assert.equal(await runCompletionMerge(d, ISSUE), 'approve-first');
  assert.equal(state.comments.length, 1);
});

test('auto tier merges once and journals the head', async (t) => {
  const workspace = pinWorkspace(t);
  primeInbox(workspace);
  const { forge, state } = makeForge(t);
  const outcome = await runCompletionMerge(deps(workspace, forge), ISSUE);
  assert.equal(outcome, 'merged');
  assert.equal(state.squashCount, 1);
  assert.deepEqual(state.squashHeads, [HEAD]);
  const actions = openActions(workspace);
  assert.ok(actions.row(mergeJournalId(HEAD)));
  assert.equal(actions.state(mergeJournalId(HEAD)), 'settled');
});

test('a moved head after gates refuses squash', async (t) => {
  const workspace = pinWorkspace(t);
  primeInbox(workspace);
  const { forge, state } = makeForge(t);
  let prReads = 0;
  const origGet = forge.getPullRequest;
  forge.getPullRequest = async () => {
    prReads += 1;
    if (prReads >= 4) state.headSha = 'deadbeef01';
    return origGet();
  };
  const outcome = await runCompletionMerge(deps(workspace, forge), ISSUE);
  assert.equal(outcome, 'refused');
  assert.equal(state.squashCount, 0);
});

test('kill during squash leaves squash count at 1 on restart', async (t) => {
  const workspace = pinWorkspace(t);
  primeInbox(workspace);
  const { forge, state } = makeForge(t, { state: { killOnSquash: true } });
  await assert.rejects(() => runCompletionMerge(deps(workspace, forge), ISSUE), /kill/);
  assert.equal(state.squashCount, 1);
  assert.ok(openActions(workspace).row(mergeJournalId(HEAD)));
  state.killOnSquash = false;
  const outcome = await runCompletionMerge(deps(workspace, forge), ISSUE);
  assert.equal(outcome, 'merged');
  assert.equal(state.squashCount, 1);
});

test('mergeGatesPass fails closed when any input is unknown', () => {
  const base = {
    issueNumber: ISSUE,
    branch: BRANCH,
    pr: {
      number: 1,
      headSha: HEAD,
      headRef: BRANCH,
      draft: false,
      merged: false,
      body: `Closes #${ISSUE}`,
    },
    changedPaths: ['docs/a.md'],
    checks: greenChecks(),
    defaultGreen: true,
    secretsClean: true,
    reviewRow: {
      id: reviewJournalId(HEAD),
      kind: 'review',
      body: { status: 'ok', verdict: 'pass', runId: REVIEW_RUN },
    },
    implementerId: IMPL_RUN,
    fixerId: null,
    tier: 'auto-silent',
    requiredChecks: mergeRequiredCheckNames(SETTINGS),
  };
  assert.equal(mergeGatesPass(base), true);
  assert.equal(mergeGatesPass({ ...base, secretsClean: false }), false);
  assert.equal(mergeGatesPass({ ...base, tier: 'approve-first' }), false);
});

test('DEFAULT_SETTINGS.safetyPaths includes split runtime directories and classifies edits as approve-first', async (t) => {
  const safetyPaths = DEFAULT_SETTINGS.merge.safetyPaths;
  for (const dir of ['runtime/pipeline/', 'runtime/lanes/', 'runtime/supervisor-control/']) {
    assert.ok(safetyPaths.includes(dir), `expected safetyPaths to include ${dir}`);
  }

  assert.equal(pathMatches('runtime/pipeline/', 'runtime/pipeline/adapter.ts'), true);
  assert.equal(pathMatches('runtime/pipeline/', 'runtime/pipeline-other/adapter.ts'), false);

  const permissiveSettings = {
    ...SETTINGS,
    merge: {
      ...SETTINGS.merge,
      autoPaths: ['runtime/**'],
      safetyPaths,
    },
  };

  for (const filePath of [
    'runtime/pipeline/adapter.ts',
    'runtime/lanes/claim.ts',
    'runtime/supervisor-control/actions.ts',
  ]) {
    assert.equal(mergeTier([filePath], permissiveSettings), 'approve-first');
  }

  const workspace = pinWorkspace(t);
  primeInbox(workspace);
  const { forge, state } = makeForge(t, {
    state: { changedFiles: ['runtime/pipeline/adapter.ts'] },
  });
  const outcome = await runCompletionMerge(
    { workspace, settings: permissiveSettings, forge, scanSecrets: async () => true },
    ISSUE,
  );
  assert.equal(outcome, 'approve-first');
  assert.equal(state.squashCount, 0);
});

test('bodyHasField escapes regex metacharacters and matches literally', () => {
  assert.equal(bodyHasField('Test.Case: foo', 'Test.Case'), true);
  assert.equal(bodyHasField('TestXCase: foo', 'Test.Case'), false);
  assert.equal(bodyHasField('C++: yes', 'C++'), true);
  assert.equal(bodyHasField('CCC: yes', 'C++'), false);
  assert.equal(bodyHasField('Area (main): core', 'Area (main):'), true);
  assert.equal(bodyHasField('Tag[0]: value', 'Tag[0]'), true);
  assert.equal(bodyHasField('Other: value', 'Broken('), false);
  assert.equal(bodyHasField('Other: value', 'Broken['), false);
  assert.equal(bodyHasField('Other: value', 'Broken\\'), false);
});

test('pathMatches normalizes backslashes, leading ./, repeated slashes, and dot segments', () => {
  assert.equal(pathMatches('.github/workflows/**', './.github/workflows/ci.yml'), true);
  assert.equal(pathMatches('.github/workflows/**', 'src/../.github/workflows/ci.yml'), true);
  assert.equal(pathMatches('.github/workflows/ci.yml', 'src/../.github//workflows/./ci.yml'), true);
  assert.equal(pathMatches('.\\docs\\**', 'docs\\guide\\index.md'), true);
  assert.equal(pathMatches('docs//sub/../**', './docs/readme.md'), true);
  assert.equal(pathMatches('runtime/pipeline/', 'runtime\\pipeline\\adapter.ts'), true);
  assert.equal(pathMatches('docs/**', 'docs/../../secret'), false);
});

test('mergeTier prevents non-canonical safetyPaths bypasses and keeps traversal paths out of auto-silent', () => {
  const settings = {
    merge: {
      autoPaths: ['docs/**', '../**'],
      safetyPaths: ['.github/workflows/**', 'runtime/completion.ts'],
    },
  };

  assert.equal(mergeTier(['./.github/workflows/ci.yml'], settings), 'approve-first');
  assert.equal(mergeTier(['src/../.github/workflows/ci.yml'], settings), 'approve-first');
  assert.equal(mergeTier(['runtime\\completion.ts'], settings), 'approve-first');
  assert.equal(mergeTier(['docs/../runtime/completion.ts'], settings), 'approve-first');

  assert.equal(mergeTier(['../secret'], settings), 'approve-first');
  assert.equal(mergeTier(['docs/../../secret'], settings), 'approve-first');
  assert.equal(mergeTier(['..'], settings), 'approve-first');
  assert.equal(mergeTier(['/etc/passwd'], settings), 'approve-first');

  assert.equal(mergeTier(['./docs//sub/../guide.md'], settings), 'auto-silent');
});