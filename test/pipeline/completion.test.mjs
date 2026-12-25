import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import {
  ACTION_KIND,
  acceptFixJournalId,
  acceptRoundActionBody,
  acceptRoundJournalId,
  acceptanceTestLine,
  approveJournalId,
  completionTier,
  isCancelledOnlyRed,
  mergeActionBody,
  mergeGatesPass,
  mergeJournalId,
  mergeRequiredCheckNames,
  mergeShaJournalId,
  openActions,
  parseSuiteState,
  redIncidentId,
  requiredChecksPass,
  rerunJournalId,
  revertJournalId,
  runCompletionMerge,
  runRedDefaultBranchRevert,
  runRequirementAcceptance,
  suiteJournalId,
  suiteStateFail,
  suiteStatePass,
} from '../../runtime/completion.ts';
import { openInbox } from '../../runtime/inbox.ts';
import { issueBranchName, reviewJournalId } from '../../runtime/pipeline.ts';

const E2E = 'e2e';
const REQ = 1173;
const ISSUE = 1174;
const HEAD = '1111111111111111111111111111111111111111';
const MERGE_SHA = '2222222222222222222222222222222222222222';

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
    acceptanceRounds: 1,
    reviewTimeoutMs: 600000,
    localCheckMs: 600000,
    pollMs: 300000,
    cycleDeadlineMs: 3600000,
    maxTurns: 8,
    usagePausePercent: 90,
  },
  merge: {
    autoPaths: ['docs/**', 'runtime/status.ts', 'test/**'],
    testGlobs: ['test/**'],
    safetyPaths: ['runtime/completion.ts'],
    requiredChecks: ['ci'],
  },
  upgrade: { follow: false },
};

function pinWorkspace(t) {
  const workspace = mkdtempSync(join(tmpdir(), 'ss-completion-ws-'));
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

function redChecks() {
  return [
    { name: 'ci', status: 'completed', conclusion: 'failure' },
    { name: E2E, status: 'completed', conclusion: 'success' },
  ];
}

function makeForge(state, overrides = {}) {
  return {
    listOpenIssues: async () => [],
    getIssue: async (n) => (
      n === REQ ? { number: REQ, body: '', labels: ['ss:requirement'], open: true } : null
    ),
    addComment: async (issue, body) => {
      state.comments.push({ issue, body });
    },
    listDefaultBranchCheckRuns: async () => [...state.defaultChecks],
    listChildIssues: async () => [{ number: ISSUE, open: false }],
    closeIssue: async () => {},
    createIssue: async () => ({ number: 9999 }),
    addLabels: async (issue, labels) => {
      state.labels.push({ issue, labels: [...labels] });
    },
    findPullRequestForBranch: async () => ({
      number: 55,
      headSha: HEAD,
      headRef: issueBranchName(ISSUE),
      baseRef: 'main',
      state: 'open',
      draft: false,
      merged: false,
      mergeable: true,
      body: `Closes #${ISSUE}`,
    }),
    createPullRequest: async () => ({ number: 56 }),
    getPullRequest: async () => ({
      number: 55,
      headSha: HEAD,
      headRef: issueBranchName(ISSUE),
      baseRef: 'main',
      state: 'open',
      draft: false,
      merged: false,
      mergeable: true,
      body: `Closes #${ISSUE}`,
    }),
    listPullRequestFiles: async () => [...state.prFiles],
    listCheckRuns: async () => greenChecks(),
    isDefaultBranchGreen: async () => true,
    getPullRequestDiff: async () => 'diff --git a/x b/x\n',
    squashMerge: async () => {
      state.squashed += 1;
    },
    isPullRequestMerged: async () => false,
    getSquashCommitSha: async () => MERGE_SHA,
    commitExistsOnDefaultBranch: async () => false,
    fileExistsOnDefaultBranch: async () => true,
    rerunWorkflowRun: async () => {},
    ...overrides,
  };
}

function primePrInbox(workspace) {
  const inbox = openInbox(workspace);
  inbox.append({ id: `claim:issue:${ISSUE}`, kind: 'claim', body: { issue: ISSUE } });
  inbox.append({
    id: `implementer:run:${ISSUE}`,
    kind: 'implementer_run',
    body: { issue: ISSUE, runId: 'imp-1' },
  });
  inbox.append({
    id: reviewJournalId(HEAD),
    kind: 'review',
    body: { head: HEAD, status: 'ok', verdict: 'pass', runId: 'rev-1', cards: [] },
  });
}

test('SoloSteward: prefix on unattributed red default branch question', async (t) => {
  const workspace = pinWorkspace(t);
  const state = { comments: [], labels: [], defaultChecks: redChecks(), prFiles: [], squashed: 0 };

  const outcome = await runRedDefaultBranchRevert({
    workspace,
    settings: SETTINGS,
    forge: makeForge(state),
    scanSecrets: async () => true,
    requirementIssue: REQ,
  });

  assert.equal(outcome, 'question');
  assert.equal(state.comments.length, 1);
  assert.equal(state.comments[0].issue, REQ);
  assert.equal(
    state.comments[0].body,
    'SoloSteward: the default branch is red and no squash commit recorded by this process is on the branch. Owner input is required.',
  );
  assert.equal(state.comments[0].body.startsWith('Roundtable:'), false);
});

test('SoloSteward: prefix on unhealed revert question', async (t) => {
  const workspace = pinWorkspace(t);
  const actions = openActions(workspace);
  actions.append({ id: redIncidentId(MERGE_SHA), kind: 'red_incident', body: { mergeSha: MERGE_SHA } });
  actions.append({ id: revertJournalId(MERGE_SHA), kind: 'revert', body: { mergeSha: MERGE_SHA } });
  actions.setState(revertJournalId(MERGE_SHA), 'settled');

  const state = { comments: [], labels: [], defaultChecks: redChecks(), prFiles: [], squashed: 0 };
  const outcome = await runRedDefaultBranchRevert({
    workspace,
    settings: SETTINGS,
    forge: makeForge(state),
    scanSecrets: async () => true,
    requirementIssue: REQ,
  });

  assert.equal(outcome, 'question');
  assert.equal(state.comments.length, 1);
  assert.equal(state.comments[0].issue, REQ);
  assert.equal(
    state.comments[0].body,
    'SoloSteward: the revert pull request merged but the default branch is still red. No further reverts will run until owner input.',
  );
  assert.equal(state.comments[0].body.startsWith('Roundtable:'), false);
});

test('SoloSteward: prefix on approve-first comment and actionsPath stays .roundtable/state/actions.jsonl', async (t) => {
  const workspace = pinWorkspace(t);
  primePrInbox(workspace);
  const state = {
    comments: [],
    labels: [],
    defaultChecks: greenChecks(),
    prFiles: ['runtime/completion.ts', 'test/pipeline/completion.test.mjs'],
    squashed: 0,
  };

  const outcome = await runCompletionMerge(
    {
      workspace,
      settings: SETTINGS,
      forge: makeForge(state),
      scanSecrets: async () => true,
      requirementIssue: REQ,
    },
    ISSUE,
  );

  assert.equal(outcome, 'approve-first');
  assert.equal(state.comments.length, 1);
  assert.equal(state.comments[0].issue, ISSUE);
  assert.equal(
    state.comments[0].body,
    'SoloSteward: this change needs owner approval before merge. The claim slot is released for the next issue.',
  );
  assert.equal(state.comments[0].body.startsWith('Roundtable:'), false);
  assert.equal(existsSync(join(workspace, '.roundtable', 'state', 'actions.jsonl')), true);
});

test('SoloSteward: prefix on auto-notify merge-completed notice', async (t) => {
  const workspace = pinWorkspace(t);
  primePrInbox(workspace);
  const notices = [];
  const state = {
    comments: [],
    labels: [],
    defaultChecks: greenChecks(),
    prFiles: ['runtime/status.ts', 'test/pipeline/status.test.mjs'],
    squashed: 0,
  };

  const outcome = await runCompletionMerge(
    {
      workspace,
      settings: SETTINGS,
      forge: makeForge(state, { fileExistsOnDefaultBranch: async () => false }),
      scanSecrets: async () => true,
      requirementIssue: REQ,
      enqueueNotice: async (issue, body) => {
        notices.push({ issue, body });
      },
    },
    ISSUE,
  );

  assert.equal(outcome, 'merged');
  assert.equal(state.squashed, 1);
  assert.equal(notices.length, 1);
  assert.equal(notices[0].issue, ISSUE);
  assert.equal(notices[0].body, 'SoloSteward: merge completed; pending owner confirmation.');
  assert.equal(notices[0].body.startsWith('Roundtable:'), false);
});

test('SoloSteward: prefix on acceptance cap question', async (t) => {
  const workspace = pinWorkspace(t);
  const state = { comments: [], labels: [], defaultChecks: greenChecks(), prFiles: [], squashed: 0 };

  const outcome = await runRequirementAcceptance({
    workspace,
    settings: {
      ...SETTINGS,
      limits: { ...SETTINGS.limits, acceptanceRounds: 0 },
    },
    forge: makeForge(state),
    scanSecrets: async () => true,
    requirementIssue: REQ,
    suiteRunner: {
      run: async () => ({
        exitCode: 1,
        failures: [{ name: 'accept-case', message: 'failed' }],
      }),
    },
  });

  assert.equal(outcome, 'question');
  assert.equal(state.comments.length, 1);
  assert.equal(state.comments[0].issue, REQ);
  assert.equal(
    state.comments[0].body,
    'SoloSteward: requirement acceptance exhausted its round or usage budget. Owner input is required.',
  );
  assert.equal(state.comments[0].body.startsWith('Roundtable:'), false);
});

test('parseActionLine rejects non-object JSONL rows with TypeError', (t) => {
  const nonObjects = ['null', '42', '"hello"', 'true', '[]', '["row"]'];
  for (const raw of nonObjects) {
    const workspace = pinWorkspace(t);
    writeFileSync(join(workspace, '.roundtable', 'state', 'actions.jsonl'), `${raw}\n`);
    assert.throws(() => openActions(workspace), TypeError, `expected TypeError for ${raw}`);
  }
});

test('parseActionLine rejects malformed row and state records with TypeError', (t) => {
  const malformed = [
    JSON.stringify({ type: 'unknown' }),
    JSON.stringify({ type: 'row', kind: 'merge', body: {}, at: 1 }),
    JSON.stringify({ type: 'row', id: '', kind: 'merge', body: {}, at: 1 }),
    JSON.stringify({ type: 'row', id: 123, kind: 'merge', body: {}, at: 1 }),
    JSON.stringify({ type: 'row', id: 'a1', body: {}, at: 1 }),
    JSON.stringify({ type: 'row', id: 'a1', kind: '', body: {}, at: 1 }),
    JSON.stringify({ type: 'row', id: 'a1', kind: 42, body: {}, at: 1 }),
    JSON.stringify({ type: 'row', id: 'a1', kind: 'merge', at: 1 }),
    JSON.stringify({ type: 'row', id: 'a1', kind: 'merge', body: null, at: 1 }),
    JSON.stringify({ type: 'row', id: 'a1', kind: 'merge', body: [], at: 1 }),
    JSON.stringify({ type: 'row', id: 'a1', kind: 'merge', body: 'str', at: 1 }),
    JSON.stringify({ type: 'row', id: 'a1', kind: 'merge', body: {} }),
    JSON.stringify({ type: 'row', id: 'a1', kind: 'merge', body: {}, at: null }),
    JSON.stringify({ type: 'row', id: 'a1', kind: 'merge', body: {}, at: '1' }),
    '{"type":"row","id":"a1","kind":"merge","body":{},"at":1e309}',
    JSON.stringify({ type: 'state', state: 'settled', at: 1 }),
    JSON.stringify({ type: 'state', id: '', state: 'settled', at: 1 }),
    JSON.stringify({ type: 'state', id: 99, state: 'settled', at: 1 }),
    JSON.stringify({ type: 'state', id: 'a1', at: 1 }),
    JSON.stringify({ type: 'state', id: 'a1', state: '', at: 1 }),
    JSON.stringify({ type: 'state', id: 'a1', state: 42, at: 1 }),
    JSON.stringify({ type: 'state', id: 'a1', state: 'settled' }),
    JSON.stringify({ type: 'state', id: 'a1', state: 'settled', at: null }),
    JSON.stringify({ type: 'state', id: 'a1', state: 'settled', at: '1' }),
    '{"type":"state","id":"a1","state":"settled","at":1e309}',
  ];
  for (const raw of malformed) {
    const workspace = pinWorkspace(t);
    writeFileSync(join(workspace, '.roundtable', 'state', 'actions.jsonl'), `${raw}\n`);
    assert.throws(() => openActions(workspace), TypeError, `expected TypeError for ${raw}`);
  }
});

test('openActions preserves first-write-wins for duplicate row records on reload', (t) => {
  const workspace = pinWorkspace(t);
  const first = { type: 'row', id: 'dup:1', kind: 'merge', body: { seq: 1 }, at: 10 };
  const middle = { type: 'row', id: 'mid:1', kind: 'approve', body: { seq: 'mid' }, at: 15 };
  const duplicate = { type: 'row', id: 'dup:1', kind: 'revert', body: { seq: 2 }, at: 20 };
  const s1 = { type: 'state', id: 'dup:1', state: 'pending', at: 25 };
  const s2 = { type: 'state', id: 'dup:1', state: 'settled', at: 30 };
  writeFileSync(
    join(workspace, '.roundtable', 'state', 'actions.jsonl'),
    `${JSON.stringify(first)}\n${JSON.stringify(middle)}\n${JSON.stringify(duplicate)}\n${JSON.stringify(s1)}\n${JSON.stringify(s2)}\n`,
  );
  const actions = openActions(workspace);
  assert.deepEqual(actions.row('dup:1'), { id: 'dup:1', kind: 'merge', body: { seq: 1 } });
  assert.deepEqual(actions.rows(), [
    { id: 'dup:1', kind: 'merge', body: { seq: 1 } },
    { id: 'mid:1', kind: 'approve', body: { seq: 'mid' } },
  ]);
  assert.equal(actions.state('dup:1'), 'settled');
});

test('openActions append and setState reject invalid arguments without writing to disk', (t) => {
  const workspace = pinWorkspace(t);
  const actions = openActions(workspace);

  const badRows = [
    null,
    undefined,
    [],
    'row',
    { kind: 'merge', body: {} },
    { id: '', kind: 'merge', body: {} },
    { id: 123, kind: 'merge', body: {} },
    { id: 'a1', body: {} },
    { id: 'a1', kind: '', body: {} },
    { id: 'a1', kind: 42, body: {} },
    { id: 'a1', kind: 'merge' },
    { id: 'a1', kind: 'merge', body: null },
    { id: 'a1', kind: 'merge', body: [] },
    { id: 'a1', kind: 'merge', body: 'str' },
  ];
  for (const bad of badRows) {
    assert.throws(() => actions.append(bad), TypeError);
  }

  for (const badId of ['', null, undefined, 123, {}]) {
    assert.throws(() => actions.setState(badId, 'settled'), TypeError);
  }
  for (const badState of ['', null, undefined, 123, {}]) {
    assert.throws(() => actions.setState('a1', badState), TypeError);
  }

  assert.equal(existsSync(actions.path), false);
});

test('parseActionLine and openActions reject whitespace-only id, kind, and state', (t) => {
  const whitespace = [' ', '   ', '\t', '\n', ' \t\n '];
  for (const ws of whitespace) {
    const records = [
      JSON.stringify({ type: 'row', id: ws, kind: 'merge', body: {}, at: 1 }),
      JSON.stringify({ type: 'row', id: 'a1', kind: ws, body: {}, at: 1 }),
      JSON.stringify({ type: 'state', id: ws, state: 'settled', at: 1 }),
      JSON.stringify({ type: 'state', id: 'a1', state: ws, at: 1 }),
    ];
    for (const raw of records) {
      const workspace = pinWorkspace(t);
      writeFileSync(join(workspace, '.roundtable', 'state', 'actions.jsonl'), `${raw}\n`);
      assert.throws(() => openActions(workspace), TypeError, `expected TypeError for ${raw}`);
    }

    const workspace = pinWorkspace(t);
    const actions = openActions(workspace);
    assert.throws(() => actions.append({ id: ws, kind: 'merge', body: {} }), TypeError);
    assert.throws(() => actions.append({ id: 'a1', kind: ws, body: {} }), TypeError);
    assert.throws(() => actions.setState(ws, 'settled'), TypeError);
    assert.throws(() => actions.setState('a1', ws), TypeError);
    assert.equal(existsSync(actions.path), false);
  }
});

test('openActions shallow-clones row.body on append, row, and rows', (t) => {
  const workspace = pinWorkspace(t);
  const actions = openActions(workspace);
  const inputBody = { issue: 1, meta: 'original' };

  assert.equal(actions.append({ id: 'm:1', kind: 'merge', body: inputBody }), true);
  inputBody.issue = 999;
  assert.deepEqual(actions.row('m:1')?.body, { issue: 1, meta: 'original' });

  const got = actions.row('m:1');
  got.body.issue = 888;
  assert.deepEqual(actions.row('m:1')?.body, { issue: 1, meta: 'original' });

  const listed = actions.rows();
  listed[0].body.meta = 'mutated';
  assert.deepEqual(actions.row('m:1')?.body, { issue: 1, meta: 'original' });
});

test('requiredChecksPass and isCancelledOnlyRed treat timed_out non-required checks as red', () => {
  const baseRequired = ['ci', E2E];
  const passingRequired = [
    { name: 'ci', status: 'completed', conclusion: 'success' },
    { name: E2E, status: 'completed', conclusion: 'success' },
  ];
  assert.equal(requiredChecksPass(passingRequired, baseRequired), true);
  assert.equal(
    requiredChecksPass(
      [...passingRequired, { name: 'lint', status: 'completed', conclusion: 'timed_out' }],
      baseRequired,
    ),
    false,
  );
  assert.equal(
    requiredChecksPass(
      [...passingRequired, { name: 'lint', status: 'in_progress', conclusion: 'timed_out' }],
      baseRequired,
    ),
    true,
  );

  const cancelledRequired = [
    { name: 'ci', status: 'completed', conclusion: 'cancelled' },
    { name: E2E, status: 'completed', conclusion: 'cancelled' },
  ];
  assert.equal(isCancelledOnlyRed(cancelledRequired, baseRequired), true);
  assert.equal(
    isCancelledOnlyRed(
      [...cancelledRequired, { name: 'lint', status: 'completed', conclusion: 'timed_out' }],
      baseRequired,
    ),
    false,
  );
});

test('mergeRequiredCheckNames skips blank and whitespace-only check names', () => {
  const names = mergeRequiredCheckNames({
    ...SETTINGS,
    e2e: { ...SETTINGS.e2e, checkName: '   ' },
    merge: { ...SETTINGS.merge, requiredChecks: ['', 'ci', ' \t ', 'build', 'ci'] },
  });
  assert.deepEqual(names, ['ci', 'build', 'ci']);

  const withE2e = mergeRequiredCheckNames({
    ...SETTINGS,
    e2e: { ...SETTINGS.e2e, checkName: 'e2e' },
    merge: { ...SETTINGS.merge, requiredChecks: ['', '  ', 'ci'] },
  });
  assert.deepEqual(withE2e, ['ci', 'e2e']);
});

test('completionTier/globMatches normalizes backslashes, leading ./, and redundant slashes', async () => {
  const exists = async () => true;
  const settingsWith = (testGlobs) => ({
    ...SETTINGS,
    merge: { ...SETTINGS.merge, autoPaths: ['docs/**', 'runtime/**', 'test/**'], testGlobs },
  });

  // /** pattern
  assert.equal(
    await completionTier(['.\\test\\\\pipeline//foo.test.mjs'], settingsWith(['test/**']), exists),
    'approve-first',
  );
  assert.equal(
    await completionTier(['././test//sub/a.mjs'], settingsWith(['.\\test\\\\**']), exists),
    'approve-first',
  );

  // **/*.test.* and **/*.spec.* patterns
  assert.equal(
    await completionTier(['.\\runtime\\\\foo.test.ts'], settingsWith(['**/*.test.*']), exists),
    'approve-first',
  );
  assert.equal(
    await completionTier(['././runtime//bar.spec.ts'], settingsWith(['**\\*.spec.*']), exists),
    'approve-first',
  );

  // exact path pattern
  assert.equal(
    await completionTier(['./runtime//status.ts'], settingsWith(['.\\runtime\\status.ts']), exists),
    'approve-first',
  );
  assert.equal(
    await completionTier(['runtime/other.ts'], settingsWith(['.\\runtime\\status.ts']), exists),
    'auto-notify',
  );
});

test('parseSuiteState rejects blank and whitespace-only fail signatures', () => {
  assert.deepEqual(parseSuiteState('pass'), { exitCode: 0, signature: null });
  assert.deepEqual(parseSuiteState('fail:abc123'), { exitCode: 1, signature: 'abc123' });
  assert.equal(parseSuiteState('fail:'), null);
  assert.equal(parseSuiteState('fail:   '), null);
  assert.equal(parseSuiteState('fail:\t\n'), null);
  assert.equal(parseSuiteState(''), null);
  assert.equal(parseSuiteState(undefined), null);
  assert.equal(parseSuiteState('other'), null);
});

test('runRequirementAcceptance escapes regex metacharacters in Failure-Signature lookup', async (t) => {
  const workspace = pinWorkspace(t);
  const actions = openActions(workspace);
  const specialSig = 'err.[foo]+(bar)?$^*';
  const suiteId = suiteJournalId(REQ, 1);
  actions.append({ id: suiteId, kind: 'suite', body: { requirement: REQ, round: 1 } });
  actions.setState(suiteId, suiteStateFail(specialSig));

  let created = 0;
  const state = { comments: [], labels: [], defaultChecks: greenChecks(), prFiles: [], squashed: 0 };
  const outcome = await runRequirementAcceptance({
    workspace,
    settings: { ...SETTINGS, limits: { ...SETTINGS.limits, acceptanceRounds: 3 } },
    forge: makeForge(state, {
      listOpenIssues: async () => [
        {
          number: 777,
          labels: ['ss:go'],
          open: true,
          body: `Requirement: #${REQ}\nFailure-Signature: errXfoo(bar)`,
        },
        {
          number: 888,
          labels: ['ss:go'],
          open: true,
          body: `Requirement: #${REQ}\nFailure-Signature: ${specialSig}`,
        },
      ],
      createIssue: async () => {
        created += 1;
        return { number: 999 };
      },
    }),
    scanSecrets: async () => true,
    requirementIssue: REQ,
    suiteRunner: { run: async () => ({ exitCode: 1, failures: [] }) },
  });

  assert.equal(outcome, 'fix-filed');
  assert.equal(created, 0);
  assert.equal(openActions(workspace).row(acceptFixJournalId(REQ, specialSig))?.body.issue, 888);
});

test('mergeGatesPass/closesIssue rejects non-positive-safe-integer issue numbers', (t) => {
  const workspace = pinWorkspace(t);
  primePrInbox(workspace);
  const inbox = openInbox(workspace);
  const reviewRow = inbox.row(reviewJournalId(HEAD));

  const baseInput = {
    branch: issueBranchName(ISSUE),
    pr: {
      number: 55,
      headSha: HEAD,
      headRef: issueBranchName(ISSUE),
      draft: false,
      merged: false,
      body: `Closes #${ISSUE}`,
    },
    changedPaths: ['docs/a.md'],
    checks: greenChecks(),
    defaultGreen: true,
    secretsClean: true,
    reviewRow,
    implementerId: 'imp-1',
    fixerId: null,
    tier: 'auto-silent',
    requiredChecks: ['ci', E2E],
  };

  assert.equal(mergeGatesPass({ ...baseInput, issueNumber: ISSUE }), true);

  for (const badIssue of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, Number.MAX_SAFE_INTEGER + 1]) {
    assert.equal(
      mergeGatesPass({
        ...baseInput,
        issueNumber: badIssue,
        pr: { ...baseInput.pr, body: `Closes #${badIssue}` },
      }),
      false,
      `expected false for issueNumber=${String(badIssue)}`,
    );
  }
});

test('runRequirementAcceptance/suiteRowsForRequirement ignores non-positive-safe-integer rounds', async (t) => {
  const workspace = pinWorkspace(t);
  const actions = openActions(workspace);
  const badRounds = [0, -2, 1.5, Number.MAX_SAFE_INTEGER + 1, '1', null];
  for (let i = 0; i < badRounds.length; i += 1) {
    actions.append({
      id: `suite:${REQ}:bad-${i}`,
      kind: 'suite',
      body: { requirement: REQ, round: badRounds[i] },
    });
  }

  const state = { comments: [], labels: [], defaultChecks: greenChecks(), prFiles: [], squashed: 0 };
  const outcome = await runRequirementAcceptance({
    workspace,
    settings: { ...SETTINGS, limits: { ...SETTINGS.limits, acceptanceRounds: 3 } },
    forge: makeForge(state),
    scanSecrets: async () => true,
    requirementIssue: REQ,
    suiteRunner: { run: async () => ({ exitCode: 0, failures: [] }) },
  });

  assert.equal(outcome, 'closed');
  assert.ok(openActions(workspace).row(suiteJournalId(REQ, 1)));
});

const BAD = [
  undefined,
  null,
  0,
  1,
  1.5,
  Number.NaN,
  Number.POSITIVE_INFINITY,
  Number.MAX_SAFE_INTEGER + 2,
  true,
  false,
  '',
  '   ',
  'a\0b',
  Symbol('bad'),
  1n,
  Object.create(null),
  [],
  {},
  new Date(),
  /re/,
  new Map(),
  () => {},
];

function assertNotTypeOrSyntax(err) {
  assert.equal(err instanceof TypeError, false, err);
  assert.equal(err instanceof SyntaxError, false, err);
  assert.doesNotMatch(String(err && err.message), /Cannot convert a Symbol|Cannot read properties of null|Cannot read properties of undefined|Invalid regular expression/);
  return true;
}

function assertGuardedThrow(fn) {
  assert.throws(fn, assertNotTypeOrSyntax);
}

test('ACTION_KIND is a frozen null-prototype map', () => {
  assert.equal(Object.isFrozen(ACTION_KIND), true);
  assert.equal(Object.getPrototypeOf(ACTION_KIND), null);
  assert.equal(ACTION_KIND.merge, 'merge');
  assert.equal(ACTION_KIND.acceptRound, 'accept_round');
  assert.equal('toString' in ACTION_KIND, false);
  assert.equal(Object.hasOwn(ACTION_KIND, 'constructor'), false);
  assert.throws(() => {
    ACTION_KIND.merge = 'other';
  }, TypeError);
});

test('openActions rejects non-string, blank, NUL, and Symbol roots without an engine TypeError', () => {
  for (const root of [undefined, null, 1, true, '', '   ', 'a\0b', Symbol('root'), Object.create(null), new Date(), /root/]) {
    assert.throws(() => openActions(root), (err) => {
      assert.ok(err instanceof TypeError, err);
      assert.doesNotMatch(String(err.message), /Cannot convert a Symbol|Cannot read properties/);
      return true;
    });
  }
});

test('openActions guards Symbol, non-plain, NUL, and invalid JSON journal inputs', (t) => {
  const workspace = pinWorkspace(t);
  writeFileSync(join(workspace, '.roundtable', 'state', 'actions.jsonl'), '{not-json}\n');
  assert.throws(() => openActions(workspace), (err) => {
    assert.ok(err instanceof TypeError, err);
    assert.equal(err instanceof SyntaxError, false);
    return true;
  });

  const actions = openActions(pinWorkspace(t));
  for (const bad of [null, undefined, [], 'row', new Date(), /re/, Symbol('row'), Object.create(null)]) {
    if (bad && Object.getPrototypeOf(bad) === null && !Array.isArray(bad) && typeof bad === 'object') continue;
    assert.throws(() => actions.append(bad), TypeError);
  }
  const nullRow = Object.assign(Object.create(null), {
    id: 'null:1',
    kind: 'merge',
    body: Object.assign(Object.create(null), { issue: 4 }),
  });
  assert.equal(actions.append(nullRow), true);
  assert.deepEqual(actions.row('null:1'), { id: 'null:1', kind: 'merge', body: { issue: 4 } });

  for (const bad of ['', '   ', 'a\0b', Symbol('id'), 1, null, undefined, new Date()]) {
    assert.throws(() => actions.append({ id: bad, kind: 'merge', body: {} }), TypeError);
    assert.throws(() => actions.append({ id: 'ok', kind: bad, body: {} }), TypeError);
    assert.throws(() => actions.setState(bad, 'settled'), TypeError);
    assert.throws(() => actions.setState('ok', bad), TypeError);
    assert.throws(() => actions.row(bad), TypeError);
    assert.throws(() => actions.state(bad), TypeError);
  }
  assert.throws(() => actions.append({ id: 'd', kind: 'merge', body: new Date() }), TypeError);
  assert.throws(() => actions.append({ id: 'r', kind: 'merge', body: /re/ }), TypeError);
  assert.equal(existsSync(join(actions.path)), true);
});

test('completion and gate helpers fail closed on malformed, Symbol, and null-prototype inputs', async () => {
  for (const paths of BAD) {
    assert.equal(await completionTier(paths, SETTINGS, async () => false), 'approve-first');
  }
  assert.equal(await completionTier(['docs/a.md'], Symbol('settings'), async () => false), 'approve-first');
  assert.equal(await completionTier(['docs/a.md'], Object.create(null), Symbol('exists')), 'approve-first');
  assert.equal(await completionTier(['docs/a\0.md'], SETTINGS, async () => false), 'approve-first');
  const nullSettings = Object.assign(Object.create(null), {
    merge: Object.assign(Object.create(null), {
      autoPaths: ['docs/**'],
      safetyPaths: [],
      testGlobs: ['test/**'],
      silentPaths: ['docs/**'],
      requiredChecks: ['ci', '', '  ', 'a\0b'],
    }),
    e2e: Object.assign(Object.create(null), { checkName: 'e2e', command: 'npm test' }),
  });
  assert.equal(await completionTier(['docs/a.md'], nullSettings, async () => false), 'auto-silent');
  assert.deepEqual(mergeRequiredCheckNames(nullSettings), ['ci', 'e2e']);
  for (const settings of [null, undefined, Symbol('s'), Object.create(null), new Date(), []]) {
    assert.deepEqual(mergeRequiredCheckNames(settings), []);
  }

  const nullCheck = Object.assign(Object.create(null), { name: 'ci', status: 'completed', conclusion: 'success' });
  assert.equal(requiredChecksPass([nullCheck], ['ci']), true);
  assert.equal(isCancelledOnlyRed([
    Object.assign(Object.create(null), { name: 'ci', status: 'completed', conclusion: 'cancelled' }),
  ], ['ci']), true);
  const hostile = {};
  Object.defineProperty(hostile, 'name', { get() { throw new TypeError('boom'); } });
  for (const checks of [null, undefined, Symbol('c'), Object.create(null), 'ci', hostile, [hostile], [null]]) {
    assert.equal(requiredChecksPass(checks, ['ci']), false);
    assert.equal(isCancelledOnlyRed(checks, ['ci']), false);
  }
  assert.equal(requiredChecksPass([nullCheck], Symbol('req')), false);
  assert.equal(isCancelledOnlyRed([nullCheck], Object.create(null)), false);

  assert.equal(parseSuiteState(Symbol('state')), null);
  assert.equal(parseSuiteState(Object.create(null)), null);
  assert.equal(parseSuiteState(1), null);
  assert.equal(parseSuiteState('fail:ab\0c'), null);
  assert.equal(suiteStatePass(), 'pass');
  assert.deepEqual(parseSuiteState(suiteStatePass()), { exitCode: 0, signature: null });
  assert.equal(acceptanceTestLine(Symbol('body'), SETTINGS), SETTINGS.e2e.command);
  assert.equal(acceptanceTestLine('Test: node ok.test.mjs', Symbol('settings')), 'node ok.test.mjs');
  assert.equal(acceptanceTestLine('nope', null), '');
  assert.equal(acceptanceTestLine('nope', Object.assign(Object.create(null), {
    e2e: Object.assign(Object.create(null), { command: 'npm test' }),
  })), 'npm test');
});

test('journal id helpers and action bodies reject unsafe inputs without TypeError or SyntaxError', () => {
  assert.equal(mergeJournalId('a+b(c).*'), 'merge:a+b(c).*');
  assert.equal(approveJournalId('head[1]'), 'approve:head[1]');
  assert.equal(revertJournalId('sha$^'), 'revert:sha$^');
  assert.equal(mergeShaJournalId('(unclosed'), 'merge_sha:(unclosed');
  assert.equal(rerunJournalId('run+id'), 'rerun:run+id');
  assert.equal(redIncidentId('sha.*'), 'red_incident:sha.*');
  assert.equal(suiteJournalId(REQ, 2), `suite:${REQ}:2`);
  assert.equal(acceptRoundJournalId(REQ, 2), `round:${REQ}:2`);
  assert.equal(acceptFixJournalId(REQ, '(unclosed+.*'), `fix:${REQ}:(unclosed+.*`);
  assert.equal(suiteStateFail('a+b(c)'), 'fail:a+b(c)');
  assert.deepEqual(mergeActionBody(ISSUE, 55), { issue: ISSUE, pull: 55 });
  assert.deepEqual(acceptRoundActionBody(REQ, 1), { requirement: REQ, round: 1 });

  const stringIds = [mergeJournalId, approveJournalId, revertJournalId, mergeShaJournalId, rerunJournalId, redIncidentId, suiteStateFail];
  for (const fn of stringIds) {
    for (const bad of [undefined, null, 1, '', '   ', 'a\0b', Symbol('id'), Object.create(null), new Date(), []]) {
      assertGuardedThrow(() => fn(bad));
    }
  }
  for (const fn of [suiteJournalId, acceptRoundJournalId, mergeActionBody, acceptRoundActionBody]) {
    for (const bad of [undefined, null, 0, -1, 1.5, Number.NaN, Symbol('n'), Object.create(null), '1']) {
      assertGuardedThrow(() => fn(bad, 1));
      assertGuardedThrow(() => fn(1, bad));
    }
  }
  for (const bad of [undefined, null, '', 'a\0b', Symbol('sig'), Object.create(null)]) {
    assertGuardedThrow(() => acceptFixJournalId(REQ, bad));
    assertGuardedThrow(() => acceptFixJournalId(bad, 'sig'));
  }
});

test('mergeGatesPass guards regex, Symbol, null-prototype, and hostile issue numbers', (t) => {
  const workspace = pinWorkspace(t);
  primePrInbox(workspace);
  const reviewRow = openInbox(workspace).row(reviewJournalId(HEAD));
  const pr = Object.assign(Object.create(null), {
    number: 55,
    headSha: HEAD,
    headRef: issueBranchName(ISSUE),
    draft: false,
    merged: false,
    body: `Closes #${ISSUE} (unclosed+.*`,
  });
  const input = Object.assign(Object.create(null), {
    issueNumber: ISSUE,
    branch: issueBranchName(ISSUE),
    pr,
    changedPaths: ['docs/a.md'],
    checks: greenChecks().map((check) => Object.assign(Object.create(null), check)),
    defaultGreen: true,
    secretsClean: true,
    reviewRow,
    implementerId: 'imp-1',
    fixerId: null,
    tier: 'auto-silent',
    requiredChecks: ['ci', E2E],
  });
  assert.equal(mergeGatesPass(input), true);
  const hostile = {
    valueOf() { throw new TypeError('Cannot convert object to primitive value'); },
    toString() { throw new TypeError('Cannot convert object to primitive value'); },
  };
  for (const bad of [null, undefined, Symbol('gate'), [], new Date(), 1, 'gate']) {
    assert.equal(mergeGatesPass(bad), false);
  }
  assert.equal(mergeGatesPass({ ...input, issueNumber: Symbol('n') }), false);
  assert.equal(mergeGatesPass({ ...input, issueNumber: hostile }), false);
  assert.equal(mergeGatesPass({ ...input, pr: Symbol('pr') }), false);
  assert.equal(mergeGatesPass({ ...input, pr: { ...pr, body: Symbol('body') } }), false);
  assert.equal(mergeGatesPass({ ...input, checks: Symbol('checks') }), false);
  assert.equal(mergeGatesPass({ ...input, requiredChecks: '(unclosed' }), false);
});

test('completion runners guard malformed deps, Symbol ids, and forge/runner payloads', async (t) => {
  const workspace = pinWorkspace(t);
  const state = { comments: [], labels: [], defaultChecks: redChecks(), prFiles: [], squashed: 0 };
  for (const deps of [null, undefined, 1, 'deps', Symbol('deps'), Object.create(null), new Date(), []]) {
    assert.equal(await runCompletionMerge(deps, ISSUE), 'refused');
    assert.equal(await runRedDefaultBranchRevert(deps), 'pending');
    assert.equal(await runRequirementAcceptance(deps), 'idle');
  }
  const base = {
    workspace,
    settings: SETTINGS,
    forge: makeForge(state),
    scanSecrets: async () => true,
    requirementIssue: REQ,
  };
  assert.equal(await runCompletionMerge(base, Symbol('issue')), 'refused');
  assert.equal(await runCompletionMerge(base, 1.5), 'refused');
  assert.equal(await runCompletionMerge({ ...base, workspace: 'a\0b' }, ISSUE), 'refused');
  assert.equal(await runCompletionMerge({
    ...base,
    forge: makeForge(state, { listDefaultBranchCheckRuns: async () => Symbol('checks') }),
  }, ISSUE), 'refused');
  assert.equal(await runCompletionMerge({
    ...base,
    forge: makeForge(state, {
      listDefaultBranchCheckRuns: async () => greenChecks(),
      listPullRequestFiles: async () => Symbol('files'),
    }),
  }, ISSUE), 'refused');
  assert.equal(await runRedDefaultBranchRevert({
    ...base,
    forge: makeForge(state, { listDefaultBranchCheckRuns: async () => 'not-an-array' }),
  }), 'pending');
  assert.equal(await runRequirementAcceptance({ ...base, requirementIssue: Symbol('req') }), 'idle');
  assert.equal(await runRequirementAcceptance({
    ...base,
    forge: makeForge(state, { getIssue: async () => Symbol('issue') }),
    suiteRunner: { run: async () => ({ exitCode: 0, failures: [] }) },
  }), 'idle');
  assert.equal(await runRequirementAcceptance({
    ...base,
    settings: { ...SETTINGS, limits: { ...SETTINGS.limits, acceptanceRounds: 3 } },
    forge: makeForge(state, { listDefaultBranchCheckRuns: async () => greenChecks() }),
    suiteRunner: { run: async () => Symbol('result') },
  }), 'pending');
  assert.equal(await runRequirementAcceptance({
    ...base,
    settings: { ...SETTINGS, limits: { ...SETTINGS.limits, acceptanceRounds: 3 } },
    forge: makeForge(state, {
      listDefaultBranchCheckRuns: async () => greenChecks(),
      listChildIssues: async () => Object.create(null),
    }),
    suiteRunner: { run: async () => ({ exitCode: 1, failures: [{ name: 'n', message: 'm' }] }) },
  }), 'pending');

  const nullDeps = Object.assign(Object.create(null), {
    workspace,
    settings: SETTINGS,
    forge: Object.assign(Object.create(null), makeForge(state)),
    scanSecrets: async () => true,
    requirementIssue: REQ,
  });
  const outcome = await runRedDefaultBranchRevert(nullDeps);
  assert.equal(outcome, 'question');
  assert.match(state.comments[0].body, /^SoloSteward:/);
});
