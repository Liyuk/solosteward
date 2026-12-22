import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import {
  defaultBranchPhase,
  mergeJournalId,
  mergeShaJournalId,
  openActions,
  rerunJournalId,
  redIncidentId,
  revertJournalId,
  runCompletionMerge,
  runRedDefaultBranchRevert,
} from '../../runtime/completion.ts';
import { openInbox } from '../../runtime/inbox.ts';
import { issueBranchName, reviewJournalId } from '../../runtime/pipeline.ts';
import {
  INBOX_KIND,
  poll,
  roleUsageTokens,
  usageCapSpent,
  usageTokensSpent,
} from '../../runtime/intake.ts';

const E2E = 'e2e';
const REQ = 825;
const ISSUE = 835;
const BRANCH = issueBranchName(ISSUE);
const MERGE_HEAD = 'aa11bb22cc33dd44ee55ff6677889900aa11bb22';
const MERGE_SHA = 'feedfacefeedfacefeedfacefeedfacefeedface';
const REVERT_HEAD = 'revert00revert00revert00revert00revert00re';
const MERGE_HEAD2 = 'bb22cc33dd44ee55ff6677889900aa11bb22cc33';
const MERGE_SHA2 = 'deadbeefdeadbeefdeadbeefdeadbeefdeadbeef';
const REVERT_HEAD2 = '2222222222222222222222222222222222222222';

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
    testGlobs: ['test/**'],
    safetyPaths: [],
    requiredChecks: ['ci'],
  },
  upgrade: { follow: false },
};

function pinWorkspace(t) {
  const workspace = mkdtempSync(join(tmpdir(), 'rt-revert-ws-'));
  mkdirSync(join(workspace, '.roundtable', 'state'), { recursive: true });
  writeFileSync(join(workspace, '.roundtable', 'settings.json'), JSON.stringify(SETTINGS));
  t.after(() => rmSync(workspace, { recursive: true, force: true }));
  return workspace;
}

function greenChecks() {
  return [
    { name: 'ci', status: 'completed', conclusion: 'success' },
    { name: E2E, status: 'completed', conclusion: 'success' },
  ];
}

function cancelledChecks(runId = 'run-cancel-1') {
  return [
    { name: 'ci', status: 'completed', conclusion: 'cancelled', runId },
    { name: E2E, status: 'completed', conclusion: 'cancelled', runId: 'run-cancel-e2e' },
  ];
}

function primeMergeJournal(workspace) {
  const actions = openActions(workspace);
  actions.append({
    id: mergeJournalId(MERGE_HEAD),
    kind: 'merge',
    body: { issue: ISSUE, head: MERGE_HEAD, pull: 7001, tier: 'auto-silent' },
  });
  actions.append({
    id: mergeShaJournalId(MERGE_HEAD),
    kind: 'merge_sha',
    body: { head: MERGE_HEAD, mergeSha: MERGE_SHA, pull: 7001 },
  });
  actions.setState(mergeJournalId(MERGE_HEAD), 'settled');
}

function primeInboxForMerge(workspace) {
  const inbox = openInbox(workspace);
  inbox.append({ id: `claim:issue:${ISSUE}`, kind: 'claim', body: { issue: ISSUE } });
  inbox.append({
    id: `implementer:run:${ISSUE}`,
    kind: 'implementer_run',
    body: { issue: ISSUE, runId: 'impl-835', head: MERGE_HEAD },
  });
  inbox.append({
    id: reviewJournalId(MERGE_HEAD),
    kind: 'review',
    body: {
      issue: ISSUE,
      branch: BRANCH,
      head: MERGE_HEAD,
      status: 'ok',
      verdict: 'pass',
      runId: 'review-835',
      implementerRunId: 'impl-835',
    },
  });
}

function makeForge(t, init = {}) {
  const state = {
    defaultGreen: false,
    defaultHead: MERGE_SHA,
    onDefault: new Set([MERGE_SHA]),
    defaultChecks: cancelledChecks(),
    workSquashCount: 0,
    revertSquashCount: 0,
    revertPrOpen: false,
    revertMerged: false,
    revertHead: REVERT_HEAD,
    reruns: [],
    prCreates: 0,
    prepareCalls: 0,
    comments: [],
    activeMergeSha: MERGE_SHA,
    revertHead: REVERT_HEAD,
    openRevertBranches: new Set(),
    mergedRevertBranches: new Set(),
    ...init,
  };

  if (init.revertHead) state.revertHead = init.revertHead;
  if (init.activeMergeSha) state.activeMergeSha = init.activeMergeSha;

  const revertBranchFor = (mergeSha) => `ss/revert-${mergeSha.slice(0, 7)}`;

  const forge = {
    listOpenIssues: async () => [],
    getIssue: async () => ({ number: ISSUE, body: '', labels: [] }),
    addComment: async (n, body) => { state.comments.push({ n, body }); },
    findPullRequestForBranch: async (branch) => {
      if (branch === BRANCH) {
        return { number: 9002, headSha: MERGE_HEAD };
      }
      if (state.revertPrOpen && branch === revertBranchFor(MERGE_SHA)) {
        return { number: 9100, headSha: state.revertHead };
      }
      if (state.openRevertBranches.has(branch)) {
        return {
          number: branch === revertBranchFor(MERGE_SHA) ? 9100 : 9200,
          headSha: branch === revertBranchFor(MERGE_SHA2) ? REVERT_HEAD2 : state.revertHead,
        };
      }
      return null;
    },
    createPullRequest: async ({ branch }) => {
      state.prCreates += 1;
      state.openRevertBranches.add(branch);
      if (branch === revertBranchFor(MERGE_SHA)) state.revertPrOpen = true;
      return { number: branch === revertBranchFor(MERGE_SHA2) ? 9200 : 9100 };
    },
    getPullRequest: async (number) => {
      if (number === 9002) {
        return {
          number: 9002,
          headSha: MERGE_HEAD,
          headRef: BRANCH,
          draft: false,
          merged: true,
          body: `Closes #${ISSUE}`,
        };
      }
      if (number === 9100) {
        return {
          number: 9100,
          headSha: state.revertHead,
          headRef: revertBranchFor(MERGE_SHA),
          draft: false,
          merged: state.revertMerged || state.mergedRevertBranches.has(revertBranchFor(MERGE_SHA)),
          body: 'Revert PR',
        };
      }
      if (number === 9200) {
        return {
          number: 9200,
          headSha: REVERT_HEAD2,
          headRef: revertBranchFor(MERGE_SHA2),
          draft: false,
          merged: state.mergedRevertBranches.has(revertBranchFor(MERGE_SHA2)),
          body: 'Revert PR 2',
        };
      }
      return null;
    },
    getPullRequestDiff: async () => '+ok',
    listPullRequestFiles: async () => ['docs/design/v2.md'],
    listCheckRuns: async (head) => (
      head === state.revertHead ? greenChecks() : greenChecks()
    ),
    listDefaultBranchCheckRuns: async () => [...state.defaultChecks],
    isDefaultBranchGreen: async () => state.defaultGreen,
    isPullRequestMerged: async (n) => {
      if (n === 9100) {
        return state.revertMerged || state.mergedRevertBranches.has(revertBranchFor(MERGE_SHA));
      }
      if (n === 9200) return state.mergedRevertBranches.has(revertBranchFor(MERGE_SHA2));
      return true;
    },
    fileExistsOnDefaultBranch: async () => false,
    defaultBranchContains: async (sha) => state.onDefault.has(sha),
    getSquashCommitSha: async () => MERGE_SHA,
    prepareRevertBranch: async (mergeSha) => {
      state.prepareCalls += 1;
      const branch = revertBranchFor(mergeSha);
      const headSha = mergeSha === MERGE_SHA2 ? REVERT_HEAD2 : state.revertHead;
      return { branch, headSha };
    },
    rerunWorkflowRun: async (id) => { state.reruns.push(id); },
    squashMerge: async (number, expectedHead) => {
      if (number === 9002) {
        state.workSquashCount += 1;
        return;
      }
      if (number === 9100 || number === 9200) {
        const branch = number === 9200 ? revertBranchFor(MERGE_SHA2) : revertBranchFor(MERGE_SHA);
        state.revertSquashCount += 1;
        state.mergedRevertBranches.add(branch);
        if (number === 9100) state.revertMerged = true;
        state.defaultGreen = true;
        state.defaultChecks = greenChecks();
        state.onDefault.delete(state.activeMergeSha);
        return;
      }
      throw new Error(`unexpected squash ${number}`);
    },
  };

  return { forge, state };
}

function deps(workspace, forge) {
  return {
    workspace,
    settings: SETTINGS,
    forge,
    scanSecrets: async () => true,
    requirementIssue: REQ,
  };
}

test('cancelled-only red reruns once per run id and starts no revert', async (t) => {
  const workspace = pinWorkspace(t);
  primeMergeJournal(workspace);
  const { forge, state } = makeForge(t);
  const d = deps(workspace, forge);
  const first = await runRedDefaultBranchRevert(d);
  assert.equal(first, 'reran');
  assert.deepEqual(state.reruns, ['run-cancel-1']);
  assert.ok(openActions(workspace).row(rerunJournalId('run-cancel-1')));
  assert.equal(state.prCreates, 0);
  const second = await runRedDefaultBranchRevert(d);
  assert.equal(second, 'reran');
  assert.equal(state.reruns.length, 2);
  assert.equal(state.prCreates, 0);
  const third = await runRedDefaultBranchRevert(d);
  assert.equal(third, 'pending');
  assert.equal(state.prCreates, 0);
});

test('unattributed red posts one question and reverts nothing', async (t) => {
  const workspace = pinWorkspace(t);
  const { forge, state } = makeForge(t, {
    onDefault: new Set(),
    defaultChecks: [
      { name: 'ci', status: 'completed', conclusion: 'failure' },
      { name: E2E, status: 'completed', conclusion: 'failure' },
    ],
  });
  const d = deps(workspace, forge);
  assert.equal(await runRedDefaultBranchRevert(d), 'question');
  assert.equal(state.prCreates, 0);
  assert.ok(openInbox(workspace).row('question:red-default'));
  assert.equal(state.comments.length, 1);
  assert.match(state.comments[0].body, /^SoloSteward:/);
  await runRedDefaultBranchRevert(d);
  assert.equal(state.comments.length, 1);
});

test('red default with a recorded merge opens one revert and squash-merges it', async (t) => {
  const workspace = pinWorkspace(t);
  primeMergeJournal(workspace);
  const { forge, state } = makeForge(t, {
    defaultChecks: [
      { name: 'ci', status: 'completed', conclusion: 'failure' },
      { name: E2E, status: 'completed', conclusion: 'failure' },
    ],
  });
  const d = deps(workspace, forge);
  assert.equal(await runRedDefaultBranchRevert(d), 'green');
  assert.equal(state.prCreates, 1);
  const actions = openActions(workspace);
  assert.ok(actions.row(revertJournalId(MERGE_SHA)));
  assert.equal(state.revertSquashCount, 1);
  assert.equal(actions.state(revertJournalId(MERGE_SHA)), 'settled');
  assert.equal(await runRedDefaultBranchRevert(d), 'green');
});

test('restart reuses the revert pull request and does not open a second one', async (t) => {
  const workspace = pinWorkspace(t);
  primeMergeJournal(workspace);
  const { forge, state } = makeForge(t, {
    defaultChecks: [
      { name: 'ci', status: 'completed', conclusion: 'failure' },
      { name: E2E, status: 'completed', conclusion: 'failure' },
    ],
    revertPrOpen: true,
  });
  const actions = openActions(workspace);
  actions.append({
    id: revertJournalId(MERGE_SHA),
    kind: 'revert',
    body: { mergeSha: MERGE_SHA, mergeHead: MERGE_HEAD, issue: ISSUE, pull: 9100 },
  });
  const d = deps(workspace, forge);
  await runRedDefaultBranchRevert(d);
  assert.equal(state.prCreates, 0);
  assert.equal(state.prepareCalls, 0);
  assert.equal(state.revertSquashCount, 1);
});

test('a second pass with an open revert PR does not call prepareRevertBranch', async (t) => {
  const workspace = pinWorkspace(t);
  primeMergeJournal(workspace);
  const redChecks = [
    { name: 'ci', status: 'completed', conclusion: 'failure' },
    { name: E2E, status: 'completed', conclusion: 'failure' },
  ];
  const { forge, state } = makeForge(t, { defaultChecks: redChecks, revertPrOpen: true });
  openActions(workspace).append({
    id: revertJournalId(MERGE_SHA),
    kind: 'revert',
    body: { mergeSha: MERGE_SHA, mergeHead: MERGE_HEAD, issue: ISSUE, pull: 9100 },
  });
  state.openRevertBranches.add(`rt/revert-${MERGE_SHA.slice(0, 7)}`);
  const d = deps(workspace, forge);
  state.prepareCalls = 0;
  await runRedDefaultBranchRevert(d);
  assert.equal(state.prepareCalls, 0);
  assert.equal(state.prCreates, 0);
  await runRedDefaultBranchRevert(d);
  assert.equal(state.prepareCalls, 0);
});

test('pending default-branch checks do not start a revert', async (t) => {
  const workspace = pinWorkspace(t);
  primeMergeJournal(workspace);
  const { forge, state } = makeForge(t, {
    defaultChecks: [
      { name: 'ci', status: 'in_progress', conclusion: null },
      { name: E2E, status: 'queued', conclusion: null },
    ],
  });
  assert.equal(defaultBranchPhase(state.defaultChecks, ['ci', E2E]), 'pending');
  assert.equal(await runRedDefaultBranchRevert(deps(workspace, forge)), 'pending');
  assert.equal(state.prCreates, 0);
});

test('after a settled revert while still red, one question and no further revert', async (t) => {
  const workspace = pinWorkspace(t);
  primeMergeJournal(workspace);
  const actions = openActions(workspace);
  const revId = revertJournalId(MERGE_SHA);
  actions.append({
    id: redIncidentId(MERGE_SHA),
    kind: 'red_incident',
    body: { mergeSha: MERGE_SHA },
  });
  actions.append({
    id: revId,
    kind: 'revert',
    body: { mergeSha: MERGE_SHA, mergeHead: MERGE_HEAD, issue: ISSUE, pull: 9100 },
  });
  actions.setState(revId, 'settled');
  const { forge, state } = makeForge(t, {
    revertPrOpen: true,
    revertMerged: true,
    defaultChecks: [
      { name: 'ci', status: 'completed', conclusion: 'failure' },
      { name: E2E, status: 'completed', conclusion: 'failure' },
    ],
  });
  const d = deps(workspace, forge);
  assert.equal(await runRedDefaultBranchRevert(d), 'question');
  assert.equal(state.prCreates, 0);
  assert.ok(openInbox(workspace).row('question:red-default-after-revert'));
  await runRedDefaultBranchRevert(d);
  assert.equal(state.prCreates, 0);
  const unhealedComments = state.comments.filter((c) => c.body.includes('still red'));
  assert.equal(unhealedComments.length, 1);
  assert.match(unhealedComments[0].body, /^SoloSteward:/);
});

test('while the default branch is red, completion merge and new claims refuse', async (t) => {
  const workspace = pinWorkspace(t);
  primeMergeJournal(workspace);
  primeInboxForMerge(workspace);
  const { forge, state } = makeForge(t, {
    defaultChecks: [
      { name: 'ci', status: 'completed', conclusion: 'failure' },
      { name: E2E, status: 'completed', conclusion: 'failure' },
    ],
  });
  const d = deps(workspace, forge);
  assert.equal(await runCompletionMerge(d, ISSUE), 'refused');
  assert.equal(state.workSquashCount, 0);
  const claimIssue = { value: null };
  await poll({
    workspace,
    settings: SETTINGS,
    forge,
    usagePaused: { value: false },
    claimIssue,
  });
  assert.equal(claimIssue.value, null);
  assert.equal(
    openInbox(workspace).rows().filter((row) => row.kind === 'claim' && row.id.startsWith('claim:issue:')).length,
    1,
  );
});

test('pending default branch does not block new claims', async (t) => {
  const workspace = pinWorkspace(t);
  const { forge } = makeForge(t, {
    defaultChecks: [
      { name: 'ci', status: 'in_progress', conclusion: null },
      { name: E2E, status: 'queued', conclusion: null },
    ],
  });
  forge.listOpenIssues = async () => [
    {
      number: 52,
      body: `Requirement: #${REQ}\nExpected: exit 0\nTest: test/pipeline/revert.test.mjs`,
      labels: ['rt:go'],
    },
    { number: REQ, body: 'root', labels: ['rt:requirement'] },
  ];
  forge.getIssue = async (n) => (
    n === REQ
      ? { number: REQ, body: 'root', labels: ['rt:requirement'] }
      : { number: 52, body: '', labels: ['rt:go'] }
  );
  const claimIssue = { value: null };
  await poll({
    workspace,
    settings: SETTINGS,
    forge,
    usagePaused: { value: false },
    claimIssue,
  });
  assert.equal(claimIssue.value, 52);
});

test('after heal, a later red on a new merge reverts that merge', async (t) => {
  const workspace = pinWorkspace(t);
  const redChecks = [
    { name: 'ci', status: 'completed', conclusion: 'failure' },
    { name: E2E, status: 'completed', conclusion: 'failure' },
  ];
  primeMergeJournal(workspace);
  const { forge, state } = makeForge(t, { defaultChecks: redChecks });
  const d = deps(workspace, forge);
  assert.equal(await runRedDefaultBranchRevert(d), 'green');
  const actions = openActions(workspace);
  assert.equal(actions.state(redIncidentId(MERGE_SHA)), 'settled');

  actions.append({
    id: mergeJournalId(MERGE_HEAD2),
    kind: 'merge',
    body: { issue: ISSUE + 1, head: MERGE_HEAD2, pull: 7002, tier: 'auto-silent' },
  });
  actions.append({
    id: mergeShaJournalId(MERGE_HEAD2),
    kind: 'merge_sha',
    body: { head: MERGE_HEAD2, mergeSha: MERGE_SHA2, pull: 7002 },
  });
  state.onDefault = new Set([MERGE_SHA2]);
  state.defaultGreen = false;
  state.defaultChecks = redChecks;
  state.revertMerged = false;
  state.mergedRevertBranches.clear();
  state.revertPrOpen = false;
  state.openRevertBranches.clear();
  state.prepareCalls = 0;
  state.activeMergeSha = MERGE_SHA2;

  forge.defaultBranchContains = async (sha) => state.onDefault.has(sha);

  assert.equal(await runRedDefaultBranchRevert(d), 'green');
  assert.equal(state.prepareCalls, 1);
  const after = openActions(workspace);
  assert.ok(after.row(revertJournalId(MERGE_SHA2)));
  assert.equal(after.state(redIncidentId(MERGE_SHA2)), 'settled');
});

test('defaultBranchPhase returns red when required checks are green but a non-required check fails or times out', () => {
  for (const conclusion of ['failure', 'timed_out']) {
    const checks = [
      ...greenChecks(),
      { name: 'lint', status: 'completed', conclusion },
    ];
    assert.equal(defaultBranchPhase(checks, ['ci', E2E]), 'red');
  }

  const stillPending = [
    { name: 'ci', status: 'in_progress', conclusion: null },
    { name: E2E, status: 'completed', conclusion: 'success' },
    { name: 'lint', status: 'completed', conclusion: 'failure' },
  ];
  assert.equal(defaultBranchPhase(stillPending, ['ci', E2E]), 'pending');

  const greenWithNonReqPending = [
    ...greenChecks(),
    { name: 'lint', status: 'in_progress', conclusion: null },
  ];
  assert.equal(defaultBranchPhase(greenWithNonReqPending, ['ci', E2E]), 'green');
});

test('roleUsageTokens rejects NaN, Infinity, and negative counts so usageCapSpent cannot be poisoned', (t) => {
  const badUsages = [
    { parseOk: true, input: NaN, output: 10 },
    { parseOk: true, input: 10, output: NaN },
    { parseOk: true, input: Infinity, output: 10 },
    { parseOk: true, input: 10, output: -Infinity },
    { parseOk: true, input: -1, output: 10 },
    { parseOk: true, input: 10, output: -5 },
  ];
  for (const usage of badUsages) {
    assert.equal(roleUsageTokens({ usage }), 0);
  }
  assert.equal(roleUsageTokens({ usage: { parseOk: true, input: 60, output: 40 } }), 100);

  const workspace = pinWorkspace(t);
  const inbox = openInbox(workspace);
  inbox.append({
    id: 'usage:bad-nan',
    kind: INBOX_KIND.implementerRun,
    body: { usage: { parseOk: true, input: NaN, output: 10 } },
  });
  inbox.append({
    id: 'usage:bad-inf',
    kind: INBOX_KIND.review,
    body: { usage: { parseOk: true, input: Infinity, output: 10 } },
  });
  inbox.append({
    id: 'usage:bad-neg',
    kind: INBOX_KIND.fixerRun,
    body: { usage: { parseOk: true, input: -500, output: 10 } },
  });
  inbox.append({
    id: 'usage:good',
    kind: INBOX_KIND.implementerRun,
    body: { usage: { parseOk: true, input: 70, output: 30 } },
  });

  assert.equal(usageTokensSpent(inbox.rows()), 100);
  assert.equal(usageCapSpent(inbox, 100), true);
  assert.equal(usageCapSpent(inbox, 101), false);
});