import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';

import { defaultProjectConfig, writeProjectConfig } from '../runtime/project-config.ts';
import { addProject, emptyState, saveState, supervisorDir } from '../runtime/registry.ts';
import {
  collectSupervisorSnapshot,
  executeSupervisorActions,
} from '../runtime/supervisor-control.ts';
import {
  applySessionDecision,
  noticeOutboxEntries,
  recordPromoteSkip,
  resolveActionProjects,
} from '../runtime/supervisor-control/decisions.ts';
import {
  applyInboxResolutions,
  clearSupervisorInboxCursor,
  createInMemorySupervisorInbox,
  hasLabel,
  loadSupervisorInboxCursor,
  matchingLabels,
  openSupervisorInbox,
  parseJournalLine,
  resolveClosedIssueNotices,
  saveSupervisorInboxCursor,
  supervisorInboxCursorPath,
  supervisorInboxPath,
} from '../runtime/supervisor-inbox.ts';

function mockForge(initialIssues, options = {}) {
  const issues = initialIssues.map((row) => ({ ...row, labels: [...row.labels] }));
  const removed = [];
  const added = [];
  const comments = [];
  const closed = [];
  return {
    issues,
    removed,
    added,
    comments,
    closed,
    forge: {
      async listIssues() {
        if (options.listIssuesError) throw options.listIssuesError;
        return issues.map((row) => ({ ...row, labels: [...row.labels] }));
      },
      async removeLabels(issue, labels) {
        removed.push({ issue, labels });
        const row = issues.find((item) => item.number === issue);
        if (row) row.labels = row.labels.filter((l) => !labels.includes(l));
      },
      async addLabels(issue, labels) {
        added.push({ issue, labels });
        const row = issues.find((item) => item.number === issue);
        if (row) row.labels = [...row.labels, ...labels];
      },
      async comment(issue, body) {
        comments.push({ issue, body });
      },
      async closeIssue(issue) {
        closed.push(issue);
        const row = issues.find((item) => item.number === issue);
        if (row) row.state = 'closed';
      },
      async listComments() { return []; },
      async findPull() { return null; },
      async defaultBranch() { return 'main'; },
      async defaultHead() { return 'abc'; },
      async checks() { return []; },
      async failedLog() { return ''; },
      async merge() {},
      async openPull() { return { number: 1 }; },
      async createIssue() { return { number: 999 }; },
      async diff() { return ''; },
    },
  };
}

test('applyInboxResolutions emits ss:blocked and strips both ss:* and legacy rt:* labels on block', async () => {
  let now = 1_700_000_000_000;
  const inbox = createInMemorySupervisorInbox({ now: () => now++ });
  const n1 = inbox.enqueue({ kind: 'ask', issue: 10, slug: 'acme__widget', reason: 'Need input' });
  inbox.reply(n1.id, { by: 'owner', reply: 'Hold on this', action: 'block' });
  const n2 = inbox.enqueue({ kind: 'ask', issue: 11, slug: 'acme__widget', reason: 'Legacy ask' });
  inbox.reply(n2.id, { by: 'owner', reply: 'Block legacy', action: 'block' });

  const mock = mockForge([
    { number: 10, title: 'SS issue', state: 'open', labels: ['ss:ask', 'ss:wip', 'ss:go', 'type:bug'], body: '' },
    { number: 11, title: 'Legacy issue', state: 'open', labels: ['rt:ask', 'rt:wip', 'rt:go', 'ss:ask'], body: '' },
  ]);

  const result = await applyInboxResolutions({ inbox, forge: mock.forge, slug: 'acme__widget', now });
  assert.deepEqual(result, { resumed: [], blocked: [10, 11] });
  assert.deepEqual(mock.issues[0].labels, ['type:bug', 'ss:blocked']);
  assert.deepEqual(mock.issues[1].labels, ['ss:blocked']);
  assert.deepEqual(mock.added, [
    { issue: 10, labels: ['ss:blocked'] },
    { issue: 11, labels: ['ss:blocked'] },
  ]);
  assert.equal(mock.comments.length, 2);
});

test('applyInboxResolutions emits ss:go and strips both ss:* and legacy rt:* labels on resume', async () => {
  let now = 1_700_000_000_000;
  const inbox = createInMemorySupervisorInbox({ now: () => now++ });
  const n1 = inbox.enqueue({ kind: 'block', issue: 20, slug: 'acme__widget', reason: 'Blocked' });
  inbox.reply(n1.id, { by: 'owner', reply: 'Proceed', action: 'resume' });
  const n2 = inbox.enqueue({ kind: 'ask', issue: 21, slug: 'acme__widget', reason: 'Legacy blocked' });
  inbox.reply(n2.id, { by: 'owner', reply: 'Resume legacy', action: 'resume' });

  const mock = mockForge([
    { number: 20, title: 'SS blocked', state: 'open', labels: ['ss:blocked', 'ss:ask', 'enhancement'], body: '' },
    { number: 21, title: 'Legacy blocked', state: 'open', labels: ['rt:blocked', 'rt:ask', 'ss:blocked'], body: '' },
  ]);

  const result = await applyInboxResolutions({ inbox, forge: mock.forge, slug: 'acme__widget', now });
  assert.deepEqual(result, { resumed: [20, 21], blocked: [] });
  assert.deepEqual(mock.issues[0].labels, ['enhancement', 'ss:go']);
  assert.deepEqual(mock.issues[1].labels, ['ss:go']);
  assert.deepEqual(mock.added, [
    { issue: 20, labels: ['ss:go'] },
    { issue: 21, labels: ['ss:go'] },
  ]);
  assert.equal(mock.comments.length, 2);
});

test('applyInboxResolutions carries same-issue label changes across notices without mutating the listIssues row', async () => {
  const run = async (actions, startLabels) => {
    let now = 1_700_000_000_000;
    const inbox = createInMemorySupervisorInbox({ now: () => now++ });
    for (const action of actions) {
      const notice = inbox.enqueue({
        kind: action === 'block' ? 'ask' : 'block',
        issue: 70,
        slug: 'acme__widget',
        reason: action,
      });
      inbox.reply(notice.id, { by: 'owner', reply: action, action });
    }
    const snapshotLabels = Object.freeze([...startLabels]);
    const row = { number: 70, state: 'open', labels: snapshotLabels };
    const live = [...startLabels];
    const removed = [];
    const added = [];
    const forge = {
      async listIssues() {
        return [row];
      },
      async removeLabels(issue, labels) {
        removed.push({ issue, labels: [...labels] });
        for (const label of labels) {
          const index = live.indexOf(label);
          if (index >= 0) live.splice(index, 1);
        }
      },
      async addLabels(issue, labels) {
        added.push({ issue, labels: [...labels] });
        live.push(...labels);
      },
      async comment() {},
    };
    const result = await applyInboxResolutions({ inbox, forge, slug: 'acme__widget', now });
    return { result, row, live, removed, added };
  };

  const resumeThenBlock = await run(['resume', 'block'], ['ss:blocked', 'type:bug']);
  assert.deepEqual(resumeThenBlock.result, { resumed: [70], blocked: [70] });
  assert.deepEqual(resumeThenBlock.row.labels, ['ss:blocked', 'type:bug']);
  assert.equal(Object.isFrozen(resumeThenBlock.row.labels), true);
  assert.deepEqual(resumeThenBlock.live, ['type:bug', 'ss:blocked']);
  assert.deepEqual(resumeThenBlock.removed, [
    { issue: 70, labels: ['ss:blocked'] },
    { issue: 70, labels: ['ss:go'] },
  ]);
  assert.deepEqual(resumeThenBlock.added, [
    { issue: 70, labels: ['ss:go'] },
    { issue: 70, labels: ['ss:blocked'] },
  ]);
  assert.equal(resumeThenBlock.live.includes('ss:go') && resumeThenBlock.live.includes('ss:blocked'), false);

  const blockThenResume = await run(['block', 'resume'], ['ss:go', 'enhancement']);
  assert.deepEqual(blockThenResume.result, { resumed: [70], blocked: [70] });
  assert.deepEqual(blockThenResume.row.labels, ['ss:go', 'enhancement']);
  assert.equal(Object.isFrozen(blockThenResume.row.labels), true);
  assert.deepEqual(blockThenResume.live, ['enhancement', 'ss:go']);
  assert.deepEqual(blockThenResume.removed, [
    { issue: 70, labels: ['ss:go'] },
    { issue: 70, labels: ['ss:blocked'] },
  ]);
  assert.deepEqual(blockThenResume.added, [
    { issue: 70, labels: ['ss:blocked'] },
    { issue: 70, labels: ['ss:go'] },
  ]);
  assert.equal(blockThenResume.live.includes('ss:go') && blockThenResume.live.includes('ss:blocked'), false);
});

test('resolveClosedIssueNotices resolves pending block/ask notices for closed issues, marks applied, and skips messages', async () => {
  let now = 1_700_000_000_000;
  const inbox = createInMemorySupervisorInbox({ now: () => now++ });
  const b1 = inbox.enqueue({ kind: 'block', issue: 30, slug: 'acme__widget', reason: 'Stuck' });
  const a1 = inbox.enqueue({ kind: 'ask', issue: 30, slug: 'acme__widget', reason: 'Question' });
  const m1 = inbox.enqueue({ kind: 'message', issue: 30, slug: 'acme__widget', reason: 'Owner note' });
  const openAsk = inbox.enqueue({ kind: 'ask', issue: 31, slug: 'acme__widget', reason: 'Still open' });

  const resolved = resolveClosedIssueNotices({
    inbox,
    openIssues: new Set([31]),
    slug: 'acme__widget',
    now,
  });

  assert.deepEqual(resolved.map((entry) => entry.id), [b1.id, a1.id]);
  for (const id of [b1.id, a1.id]) {
    const entry = inbox.get(id);
    assert.equal(entry?.status, 'resolved');
    assert.ok(entry?.appliedAt);
  }
  assert.equal(inbox.get(m1.id)?.status, 'pending');
  assert.equal(inbox.get(openAsk.id)?.status, 'pending');
  assert.deepEqual(inbox.list({ status: 'resolved', unappliedOnly: true }), []);
});

test('applyClose auto-resolves pending block/ask notices for closed issue and marks them applied', async () => {
  const home = mkdtempSync(join(tmpdir(), 'rt-inbox-close-'));
  try {
    let now = 1_700_000_000_000;
    const cfg = defaultProjectConfig({ owner: 'acme', repo: 'widget', checkout: home });
    await writeProjectConfig(home, cfg);
    await addProject(home, { slug: 'acme__widget', owner: 'acme', repo: 'widget', checkout: home });
    await saveState(home, 'acme__widget', emptyState(1));

    const inbox = openSupervisorInbox(home, { now: () => now++ });
    const blockNotice = inbox.enqueue({ kind: 'block', issue: 40, slug: 'acme__widget', reason: 'Blocked' });
    const askNotice = inbox.enqueue({ kind: 'ask', issue: 40, slug: 'acme__widget', reason: 'Need clarification' });
    const msgNotice = inbox.enqueue({ kind: 'message', issue: 40, slug: 'acme__widget', reason: 'Inbound msg' });
    const otherNotice = inbox.enqueue({ kind: 'ask', issue: 41, slug: 'acme__widget', reason: 'Open issue' });

    const mock = mockForge([
      { number: 40, title: 'Close me', state: 'open', labels: ['ss:blocked'], body: '' },
      { number: 41, title: 'Keep open', state: 'open', labels: ['ss:ask'], body: '' },
    ]);

    await executeSupervisorActions(
      [{ type: 'close', issue: 40, reason: 'Superseded by #41' }],
      { home, now: () => now++, openForge: async () => mock.forge },
    );

    assert.deepEqual(mock.closed, [40]);
    const reopened = openSupervisorInbox(home);
    assert.equal(reopened.get(blockNotice.id)?.status, 'resolved');
    assert.ok(reopened.get(blockNotice.id)?.appliedAt);
    assert.equal(reopened.get(askNotice.id)?.status, 'resolved');
    assert.ok(reopened.get(askNotice.id)?.appliedAt);
    assert.equal(reopened.get(msgNotice.id)?.status, 'pending');
    assert.equal(reopened.get(otherNotice.id)?.status, 'pending');
    assert.deepEqual(reopened.list({ status: 'resolved', unappliedOnly: true }), []);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('applyClose does not resolve pending notices when close is refused by active lane', async () => {
  const home = mkdtempSync(join(tmpdir(), 'rt-inbox-close-refused-'));
  try {
    let now = 1_700_000_000_000;
    const cfg = defaultProjectConfig({ owner: 'acme', repo: 'widget', checkout: home });
    await writeProjectConfig(home, cfg);
    await addProject(home, { slug: 'acme__widget', owner: 'acme', repo: 'widget', checkout: home });
    const state = emptyState(1);
    state.lanes[0].issue = 45;
    state.lanes[0].stage = 'implement';
    await saveState(home, 'acme__widget', state);

    const inbox = openSupervisorInbox(home, { now: () => now++ });
    const askNotice = inbox.enqueue({ kind: 'ask', issue: 45, slug: 'acme__widget', reason: 'Active ask' });

    const mock = mockForge([
      { number: 45, title: 'Active issue', state: 'open', labels: ['ss:ask'], body: '' },
    ]);

    const res = await executeSupervisorActions(
      [{ type: 'close', issue: 45, reason: 'Try closing active' }],
      { home, now: () => now++, openForge: async () => mock.forge },
    );

    assert.equal(res.skippedCloses?.length, 1);
    assert.deepEqual(mock.closed, []);
    assert.equal(openSupervisorInbox(home).get(askNotice.id)?.status, 'pending');
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('collectSupervisorSnapshot auto-resolves pending block/ask notices for closed or absent issues and marks applied', async () => {
  const home = mkdtempSync(join(tmpdir(), 'rt-inbox-snapshot-'));
  try {
    let now = 1_700_000_000_000;
    const cfg = defaultProjectConfig({ owner: 'acme', repo: 'widget', checkout: home });
    await writeProjectConfig(home, cfg);
    await addProject(home, { slug: 'acme__widget', owner: 'acme', repo: 'widget', checkout: home });
    await saveState(home, 'acme__widget', emptyState(1));

    const inbox = openSupervisorInbox(home, { now: () => now++ });
    const closedBlock = inbox.enqueue({ kind: 'block', issue: 50, slug: 'acme__widget', reason: 'Closed in forge' });
    const absentAsk = inbox.enqueue({ kind: 'ask', issue: 51, slug: 'acme__widget', reason: 'Absent from list' });
    const openAsk = inbox.enqueue({ kind: 'ask', issue: 52, slug: 'acme__widget', reason: 'Still open' });
    const closedMsg = inbox.enqueue({ kind: 'message', issue: 50, slug: 'acme__widget', reason: 'Message stays' });

    const mock = mockForge([
      { number: 50, title: 'Closed issue', state: 'closed', labels: ['ss:blocked'], body: '' },
      { number: 52, title: 'Open issue', state: 'open', labels: ['ss:ask'], body: '' },
    ]);

    const snapshot = await collectSupervisorSnapshot(home, {
      now: () => now++,
      openForge: async () => mock.forge,
    });

    const reopened = openSupervisorInbox(home);
    assert.equal(reopened.get(closedBlock.id)?.status, 'resolved');
    assert.ok(reopened.get(closedBlock.id)?.appliedAt);
    assert.equal(reopened.get(absentAsk.id)?.status, 'resolved');
    assert.ok(reopened.get(absentAsk.id)?.appliedAt);
    assert.equal(reopened.get(openAsk.id)?.status, 'pending');
    assert.equal(reopened.get(closedMsg.id)?.status, 'pending');
    assert.deepEqual(reopened.list({ status: 'resolved', unappliedOnly: true }), []);

    const parsedFp = JSON.parse(snapshot.fingerprint);
    assert.deepEqual(parsedFp.pending, [
      `${closedMsg.id}:message:50`,
      `${openAsk.id}:ask:52`,
    ].sort());
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('collectSupervisorSnapshot leaves pending notices untouched when listIssues fails', async () => {
  const home = mkdtempSync(join(tmpdir(), 'rt-inbox-snapshot-err-'));
  try {
    let now = 1_700_000_000_000;
    const cfg = defaultProjectConfig({ owner: 'acme', repo: 'widget', checkout: home });
    await writeProjectConfig(home, cfg);
    await addProject(home, { slug: 'acme__widget', owner: 'acme', repo: 'widget', checkout: home });
    await saveState(home, 'acme__widget', emptyState(1));

    const inbox = openSupervisorInbox(home, { now: () => now++ });
    const blockNotice = inbox.enqueue({ kind: 'block', issue: 60, slug: 'acme__widget', reason: 'Blocked' });
    const askNotice = inbox.enqueue({ kind: 'ask', issue: 61, slug: 'acme__widget', reason: 'Asked' });

    const mock = mockForge([], { listIssuesError: new Error('GitHub API 503') });

    await collectSupervisorSnapshot(home, {
      now: () => now++,
      openForge: async () => mock.forge,
    });

    const reopened = openSupervisorInbox(home);
    assert.equal(reopened.get(blockNotice.id)?.status, 'pending');
    assert.equal(reopened.get(blockNotice.id)?.appliedAt, undefined);
    assert.equal(reopened.get(askNotice.id)?.status, 'pending');
    assert.equal(reopened.get(askNotice.id)?.appliedAt, undefined);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('executeSupervisorActions reports skippedReason and logs when openForge throws for unblock or block', async () => {
  const home = mkdtempSync(join(tmpdir(), 'rt-inbox-decision-openforge-fail-'));
  try {
    let now = 1_700_000_000_000;
    const cfg = defaultProjectConfig({ owner: 'acme', repo: 'widget', checkout: home });
    await writeProjectConfig(home, cfg);
    await addProject(home, { slug: 'acme__widget', owner: 'acme', repo: 'widget', checkout: home });
    await saveState(home, 'acme__widget', emptyState(1));

    const inbox = openSupervisorInbox(home, { now: () => now++ });
    const notice70 = inbox.enqueue({ kind: 'block', issue: 70, slug: 'acme__widget', reason: 'Blocked' });
    const notice71 = inbox.enqueue({ kind: 'ask', issue: 71, slug: 'acme__widget', reason: 'Question' });

    const notes = [];
    const resWithNote = await executeSupervisorActions(
      [
        { type: 'unblock', issue: 70, by: 'owner', reply: 'Proceed' },
        { type: 'block', issue: 71, by: 'owner', reply: 'Hold' },
      ],
      {
        home,
        now: () => now++,
        onNote: (line) => { notes.push(line); },
        openForge: async () => {
          throw new Error('gh auth token missing');
        },
      },
    );

    assert.equal(resWithNote.skippedActions?.length, 2);
    assert.deepEqual(resWithNote.skippedActions?.map((a) => ({ type: a.type, issue: a.issue })), [
      { type: 'unblock', issue: 70 },
      { type: 'block', issue: 71 },
    ]);
    for (const entry of resWithNote.skippedActions ?? []) {
      assert.match(entry.reason, /openForge failed \(gh auth token missing\)/);
    }
    assert.equal(notes.length, 2);
    assert.match(notes[0], /unblock #70 skipped: openForge failed \(gh auth token missing\)/);
    assert.match(notes[1], /block #71 skipped: openForge failed \(gh auth token missing\)/);
    assert.equal(openSupervisorInbox(home).get(notice70.id)?.status, 'pending');
    assert.equal(openSupervisorInbox(home).get(notice71.id)?.status, 'pending');

    const resWithoutPending = await executeSupervisorActions(
      [
        { type: 'unblock', issue: 72, by: 'owner', reply: 'Proceed without notice' },
        { type: 'block', issue: 73, by: 'owner', reply: 'Hold without notice' },
      ],
      {
        home,
        now: () => now++,
        openForge: async () => {
          throw new Error('network timeout');
        },
      },
    );

    assert.equal(resWithoutPending.skippedActions?.length, 2);
    assert.deepEqual(resWithoutPending.skippedActions?.map((a) => ({ type: a.type, issue: a.issue })), [
      { type: 'unblock', issue: 72 },
      { type: 'block', issue: 73 },
    ]);
    const logContent = readFileSync(join(supervisorDir(home), 'logs', 'supervisor.log'), 'utf8');
    assert.match(logContent, /unblock #72 skipped: openForge failed \(network timeout\)/);
    assert.match(logContent, /block #73 skipped: openForge failed \(network timeout\)/);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('applySessionDecision preserves pending inbox notice on openForge failure and resolves/applies on retry', async () => {
  const home = mkdtempSync(join(tmpdir(), 'rt-inbox-decision-retry-'));
  try {
    let now = 1_700_000_000_000;
    const cfg = defaultProjectConfig({ owner: 'acme', repo: 'widget', checkout: home });
    await writeProjectConfig(home, cfg);
    await addProject(home, { slug: 'acme__widget', owner: 'acme', repo: 'widget', checkout: home });
    await saveState(home, 'acme__widget', emptyState(1));

    const inbox = openSupervisorInbox(home, { now: () => now++ });
    const notice80 = inbox.enqueue({ kind: 'block', issue: 80, slug: 'acme__widget', reason: 'Blocked' });
    const notice81 = inbox.enqueue({ kind: 'ask', issue: 81, slug: 'acme__widget', reason: 'Need input' });

    const outboxEntries = [];
    const outbox = {
      enqueue(entry) { outboxEntries.push(entry); },
    };

    const firstAttempt = await executeSupervisorActions(
      [
        { type: 'unblock', issue: 80, by: 'owner', reply: 'Proceed now' },
        { type: 'block', issue: 81, by: 'owner', reply: 'Wait for spec' },
      ],
      {
        home,
        now: () => now++,
        outbox,
        openForge: async () => {
          throw new Error('temporary network failure');
        },
      },
    );

    assert.equal(firstAttempt.skippedActions?.length, 2);
    assert.equal(outboxEntries.length, 0);
    const afterFailureInbox = openSupervisorInbox(home);
    assert.equal(afterFailureInbox.get(notice80.id)?.status, 'pending');
    assert.equal(afterFailureInbox.get(notice81.id)?.status, 'pending');

    const mock = mockForge([
      { number: 80, title: 'Blocked issue', state: 'open', labels: ['ss:blocked'], body: '' },
      { number: 81, title: 'Ask issue', state: 'open', labels: ['ss:ask', 'ss:go'], body: '' },
    ]);

    const retryAttempt = await executeSupervisorActions(
      [
        { type: 'unblock', issue: 80, by: 'owner', reply: 'Proceed now' },
        { type: 'block', issue: 81, by: 'owner', reply: 'Wait for spec' },
      ],
      {
        home,
        now: () => now++,
        outbox,
        openForge: async () => mock.forge,
      },
    );

    assert.equal(retryAttempt.skippedActions, undefined);
    assert.deepEqual(mock.issues[0].labels, ['ss:go']);
    assert.deepEqual(mock.issues[1].labels, ['ss:blocked']);
    assert.equal(mock.comments.length, 2);
    assert.equal(outboxEntries.length, 2);
    assert.deepEqual(outboxEntries.map((e) => e.id), [`reply:${notice80.id}`, `reply:${notice81.id}`]);

    const afterRetryInbox = openSupervisorInbox(home);
    assert.equal(afterRetryInbox.get(notice80.id)?.status, 'resolved');
    assert.ok(afterRetryInbox.get(notice80.id)?.appliedAt);
    assert.equal(afterRetryInbox.get(notice81.id)?.status, 'resolved');
    assert.ok(afterRetryInbox.get(notice81.id)?.appliedAt);
    assert.deepEqual(afterRetryInbox.list({ status: 'pending' }), []);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('inbox.reply({ issue, slug }) skips message notices while explicit reply(id) still resolves messages', () => {
  let now = 1_700_000_000_000;
  const inbox = createInMemorySupervisorInbox({ now: () => now++ });
  const askNotice = inbox.enqueue({ kind: 'ask', issue: 123, slug: 'acme__widget', reason: 'Need input' });
  const msgNotice = inbox.enqueue({ kind: 'message', issue: 123, slug: 'acme__widget', reason: 'Owner IM about #123' });

  const resolvedByIssue = inbox.reply({ issue: 123, slug: 'acme__widget' }, { by: 'owner', reply: 'Proceed' });
  assert.equal(resolvedByIssue?.id, askNotice.id);
  assert.equal(inbox.get(askNotice.id)?.status, 'resolved');
  assert.equal(inbox.get(msgNotice.id)?.status, 'pending');

  // With only a pending message remaining, issue-level reply returns null
  assert.equal(inbox.reply({ issue: 123, slug: 'acme__widget' }, { by: 'owner', reply: 'Should not match' }), null);
  assert.equal(inbox.get(msgNotice.id)?.status, 'pending');

  // Explicit id reply still resolves message notices
  const resolvedById = inbox.reply(msgNotice.id, { by: 'supervisor', reply: 'Ack' });
  assert.equal(resolvedById?.id, msgNotice.id);
  assert.equal(inbox.get(msgNotice.id)?.status, 'resolved');
});

test('inbox.hasPending ignores kind=message notices', () => {
  let now = 1_700_000_000_000;
  const inbox = createInMemorySupervisorInbox({ now: () => now++ });
  inbox.enqueue({ kind: 'message', issue: 124, slug: 'acme__widget', reason: 'Inbound IM' });

  assert.equal(inbox.hasPending(124, 'acme__widget'), false);

  const blockNotice = inbox.enqueue({ kind: 'block', issue: 124, slug: 'acme__widget', reason: 'Blocked' });
  assert.equal(inbox.hasPending(124, 'acme__widget'), true);

  inbox.reply(blockNotice.id, { by: 'owner', reply: 'Unblock' });
  assert.equal(inbox.hasPending(124, 'acme__widget'), false);

  const askNotice = inbox.enqueue({ kind: 'ask', issue: 125, slug: 'acme__widget', reason: 'Question' });
  assert.equal(inbox.hasPending(125, 'acme__widget'), true);
  inbox.reply(askNotice.id, { by: 'owner', reply: 'Answer' });
  assert.equal(inbox.hasPending(125, 'acme__widget'), false);
});

test('applyInboxResolutions skips resolved kind=message entries', async () => {
  let now = 1_700_000_000_000;
  const inbox = createInMemorySupervisorInbox({ now: () => now++ });
  const msgNotice = inbox.enqueue({ kind: 'message', issue: 126, slug: 'acme__widget', reason: 'Inbound IM' });
  inbox.reply(msgNotice.id, { by: 'supervisor', reply: 'Acked message', action: 'resume' });
  const askNotice = inbox.enqueue({ kind: 'ask', issue: 127, slug: 'acme__widget', reason: 'Need input' });
  inbox.reply(askNotice.id, { by: 'owner', reply: 'Go ahead', action: 'resume' });

  const mock = mockForge([
    { number: 126, title: 'Message issue', state: 'open', labels: ['ss:wip'], body: '' },
    { number: 127, title: 'Ask issue', state: 'open', labels: ['ss:ask'], body: '' },
  ]);

  const result = await applyInboxResolutions({ inbox, forge: mock.forge, slug: 'acme__widget', now });
  assert.deepEqual(result, { resumed: [127], blocked: [] });
  assert.deepEqual(mock.issues[0].labels, ['ss:wip']);
  assert.deepEqual(mock.issues[1].labels, ['ss:go']);
  assert.deepEqual(mock.added, [{ issue: 127, labels: ['ss:go'] }]);
  assert.equal(mock.comments.length, 1);
  assert.equal(mock.comments[0].issue, 127);
  assert.equal(inbox.get(msgNotice.id)?.appliedAt, undefined);
  assert.ok(inbox.get(askNotice.id)?.appliedAt);
});

test('applyInboxResolutions marks resolved block/ask notices applied when issue is absent and slug matches', async () => {
  let now = 1_700_000_000_000;
  const inbox = createInMemorySupervisorInbox({ now: () => now++ });
  const blockNotice = inbox.enqueue({ kind: 'block', issue: 200, slug: 'acme__widget', reason: 'Blocked' });
  inbox.reply(blockNotice.id, { by: 'owner', reply: 'Resume', action: 'resume' });
  const askNotice = inbox.enqueue({ kind: 'ask', issue: 201, slug: 'acme__widget', reason: 'Need input' });
  inbox.reply(askNotice.id, { by: 'owner', reply: 'Block', action: 'block' });

  // Simulate GitHub `gh issue list --state open`: closed issues #200 and #201 are absent
  const mock = mockForge([
    { number: 202, title: 'Other open issue', state: 'open', labels: ['ss:go'], body: '' },
  ]);

  const result = await applyInboxResolutions({ inbox, forge: mock.forge, slug: 'acme__widget', now });
  assert.deepEqual(result, { resumed: [], blocked: [] });
  assert.deepEqual(mock.removed, []);
  assert.deepEqual(mock.added, []);
  assert.deepEqual(mock.comments, []);
  assert.ok(inbox.get(blockNotice.id)?.appliedAt);
  assert.ok(inbox.get(askNotice.id)?.appliedAt);
  assert.deepEqual(inbox.list({ status: 'resolved', unappliedOnly: true }), []);
});

test('applyInboxResolutions preserves unscoped absent notices when input.slug is set, and marks them applied when input.slug is undefined', async () => {
  let now = 1_700_000_000_000;
  const inbox = createInMemorySupervisorInbox({ now: () => now++ });
  const unscopedBlock = inbox.enqueue({ kind: 'block', issue: 210, reason: 'Legacy unscoped block' });
  inbox.reply(unscopedBlock.id, { by: 'owner', reply: 'Resume', action: 'resume' });
  const unscopedAsk = inbox.enqueue({ kind: 'ask', issue: 211, reason: 'Legacy unscoped ask' });
  inbox.reply(unscopedAsk.id, { by: 'owner', reply: 'Block', action: 'block' });

  const mock = mockForge([]);

  // Scoped call must not prematurely consume unscoped notices when issues are absent
  const scopedResult = await applyInboxResolutions({ inbox, forge: mock.forge, slug: 'acme__widget', now });
  assert.deepEqual(scopedResult, { resumed: [], blocked: [] });
  assert.equal(inbox.get(unscopedBlock.id)?.appliedAt, undefined);
  assert.equal(inbox.get(unscopedAsk.id)?.appliedAt, undefined);

  // Unscoped call marks them applied when issues are absent
  const unscopedResult = await applyInboxResolutions({ inbox, forge: mock.forge, now });
  assert.deepEqual(unscopedResult, { resumed: [], blocked: [] });
  assert.deepEqual(mock.removed, []);
  assert.deepEqual(mock.added, []);
  assert.deepEqual(mock.comments, []);
  assert.ok(inbox.get(unscopedBlock.id)?.appliedAt);
  assert.ok(inbox.get(unscopedAsk.id)?.appliedAt);
  assert.deepEqual(inbox.list({ status: 'resolved', unappliedOnly: true }), []);
});

test('failed journal write during enqueue, reply, and markApplied throws without mutating in-memory state', () => {
  const home = mkdtempSync(join(tmpdir(), 'rt-inbox-write-fail-'));
  try {
    let now = 1_700_000_000_000;
    const inbox = openSupervisorInbox(home, { now: () => now++ });
    const first = inbox.enqueue({ kind: 'ask', issue: 300, slug: 'acme__widget', reason: 'Pending ask' });
    const second = inbox.enqueue({ kind: 'block', issue: 301, slug: 'acme__widget', reason: 'Resolved block' });
    inbox.reply(second.id, { by: 'owner', reply: 'Proceed', action: 'resume' });

    // Replace inbox.jsonl with a directory so subsequent openSync(file, 'a') fails with EISDIR
    const file = supervisorInboxPath(home);
    rmSync(file, { force: true });
    mkdirSync(file, { recursive: true });

    assert.throws(() => {
      inbox.enqueue({ kind: 'block', issue: 302, slug: 'acme__widget', reason: 'Should fail' });
    });
    assert.equal(inbox.list().length, 2);
    assert.deepEqual(inbox.pending().map((entry) => entry.id), [first.id]);
    assert.equal(inbox.get('block:acme__widget:302:3'), undefined);

    assert.throws(() => {
      inbox.reply(first.id, { by: 'owner', reply: 'Should fail' });
    });
    assert.equal(inbox.get(first.id)?.status, 'pending');
    assert.equal(inbox.get(first.id)?.resolution, undefined);
    assert.deepEqual(inbox.pending().map((entry) => entry.id), [first.id]);
    assert.deepEqual(inbox.list({ status: 'resolved' }).map((entry) => entry.id), [second.id]);

    assert.throws(() => {
      inbox.markApplied(second.id);
    });
    assert.equal(inbox.get(second.id)?.appliedAt, undefined);
    assert.deepEqual(inbox.list({ status: 'resolved', unappliedOnly: true }).map((entry) => entry.id), [second.id]);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('saveSupervisorInboxCursor removes temp file and rejects when rename fails', async () => {
  const home = mkdtempSync(join(tmpdir(), 'rt-inbox-cursor-fail-'));
  try {
    const cursorPath = supervisorInboxCursorPath(home);
    // Make target cursor path a directory so writeFile(tmp) succeeds and rename(tmp, cursorPath) fails
    mkdirSync(cursorPath, { recursive: true });

    await assert.rejects(() =>
      saveSupervisorInboxCursor(home, {
        lastId: 'ask:acme__widget:1:1',
        updatedAt: '2026-01-01T00:00:00.000Z',
      }),
    );

    const entries = readdirSync(dirname(cursorPath));
    assert.deepEqual(entries.filter((name) => name.endsWith('.tmp')), []);
    assert.deepEqual(entries, ['inbox-cursor.json']);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('parseJournalLine rejects non-object records and malformed enqueue/resolve/applied payloads with TypeError', () => {
  const parse = (value) => parseJournalLine(Buffer.from(JSON.stringify(value), 'utf8'));

  for (const bad of [null, [], 'hello', 42, true]) {
    assert.throws(() => parse(bad), TypeError);
  }
  assert.throws(() => parse({ type: 'unknown' }), TypeError);

  const validEntry = {
    id: 'ask:acme__widget:1:1',
    kind: 'ask',
    status: 'pending',
    issue: 1,
    createdAt: '2026-01-01T00:00:00.000Z',
  };

  // Malformed enqueue records
  for (const badEntry of [
    null,
    [],
    'not-an-object',
    { ...validEntry, id: '' },
    { ...validEntry, id: '   ' },
    { ...validEntry, id: 123 },
    { ...validEntry, kind: 'other' },
    { ...validEntry, status: 'applied' },
    { ...validEntry, issue: 1.5 },
    { ...validEntry, issue: '1' },
    { ...validEntry, issue: 1e25 },
    { ...validEntry, createdAt: '' },
    { ...validEntry, createdAt: 123 },
    { ...validEntry, ask: null },
    { ...validEntry, ask: [] },
    { ...validEntry, ask: { question: 'Q', options: 'yes' } },
    { ...validEntry, ask: { question: 'Q', options: ['yes', 2] } },
    { ...validEntry, resolution: null },
    { ...validEntry, resolution: { by: 'owner', reply: 'ok', action: 'invalid', resolvedAt: '2026-01-01T00:00:00.000Z' } },
  ]) {
    assert.throws(() => parse({ type: 'enqueue', entry: badEntry }), TypeError);
  }

  // Valid enqueue with ask and resolution
  assert.doesNotThrow(() => parse({
    type: 'enqueue',
    entry: {
      ...validEntry,
      ask: { question: 'Q?', options: ['a', 'b'], defaultOption: 'a', timeout: '1h' },
      resolution: { by: '', reply: '', action: 'resume', resolvedAt: '2026-01-01T00:01:00.000Z' },
    },
  }));

  // Malformed resolve records
  for (const badResolve of [
    { type: 'resolve', id: '', resolution: { by: 'owner', reply: 'ok', action: 'resume', resolvedAt: '2026-01-01T00:00:00.000Z' } },
    { type: 'resolve', id: 123, resolution: { by: 'owner', reply: 'ok', action: 'resume', resolvedAt: '2026-01-01T00:00:00.000Z' } },
    { type: 'resolve', id: 'id:1', resolution: null },
    { type: 'resolve', id: 'id:1', resolution: { by: 1, reply: 'ok', action: 'resume', resolvedAt: '2026-01-01T00:00:00.000Z' } },
    { type: 'resolve', id: 'id:1', resolution: { by: 'owner', reply: 1, action: 'resume', resolvedAt: '2026-01-01T00:00:00.000Z' } },
    { type: 'resolve', id: 'id:1', resolution: { by: 'owner', reply: 'ok', action: 'other', resolvedAt: '2026-01-01T00:00:00.000Z' } },
    { type: 'resolve', id: 'id:1', resolution: { by: 'owner', reply: 'ok', action: 'block', resolvedAt: '   ' } },
  ]) {
    assert.throws(() => parse(badResolve), TypeError);
  }

  // Malformed applied records
  for (const badApplied of [
    { type: 'applied', id: '', appliedAt: '2026-01-01T00:00:00.000Z' },
    { type: 'applied', id: 'id:1', appliedAt: '' },
    { type: 'applied', id: 'id:1', appliedAt: '   ' },
    { type: 'applied', id: 'id:1', appliedAt: 123 },
  ]) {
    assert.throws(() => parse(badApplied), TypeError);
  }

  // openSupervisorInbox rejects corrupt journal lines on reload
  const home = mkdtempSync(join(tmpdir(), 'rt-inbox-parse-'));
  try {
    const file = supervisorInboxPath(home);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, `${JSON.stringify({ type: 'enqueue', entry: { ...validEntry, ask: { options: [1] } } })}\n`);
    assert.throws(() => openSupervisorInbox(home), TypeError);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('openSupervisorInbox preserves first-write-wins on duplicate enqueue and ignores non-safe/non-positive seq tails', () => {
  const home = mkdtempSync(join(tmpdir(), 'rt-inbox-replay-'));
  try {
    const file = supervisorInboxPath(home);
    mkdirSync(dirname(file), { recursive: true });
    const lines = [
      {
        type: 'enqueue',
        entry: {
          id: 'ask:acme__widget:10:5',
          kind: 'ask',
          status: 'pending',
          issue: 10,
          slug: 'acme__widget',
          reason: 'Original reason',
          createdAt: '2026-01-01T00:00:00.000Z',
        },
      },
      {
        type: 'resolve',
        id: 'ask:acme__widget:10:5',
        resolution: {
          by: 'owner',
          reply: 'Go ahead',
          action: 'resume',
          resolvedAt: '2026-01-01T00:01:00.000Z',
        },
      },
      {
        type: 'applied',
        id: 'ask:acme__widget:10:5',
        appliedAt: '2026-01-01T00:02:00.000Z',
      },
      // Duplicate enqueue for same id should not overwrite resolved/applied entry or duplicate in order
      {
        type: 'enqueue',
        entry: {
          id: 'ask:acme__widget:10:5',
          kind: 'ask',
          status: 'pending',
          issue: 10,
          slug: 'acme__widget',
          reason: 'Overwritten reason',
          createdAt: '2026-01-01T00:03:00.000Z',
        },
      },
      // Non-safe / non-positive / non-numeric seq tails should not corrupt seq
      {
        type: 'enqueue',
        entry: {
          id: 'message:acme__widget:11:1e25',
          kind: 'message',
          status: 'pending',
          issue: 11,
          slug: 'acme__widget',
          createdAt: '2026-01-01T00:04:00.000Z',
        },
      },
      {
        type: 'enqueue',
        entry: {
          id: 'message:acme__widget:12:-9',
          kind: 'message',
          status: 'pending',
          issue: 12,
          slug: 'acme__widget',
          createdAt: '2026-01-01T00:05:00.000Z',
        },
      },
      {
        type: 'enqueue',
        entry: {
          id: 'message:acme__widget:13:0',
          kind: 'message',
          status: 'pending',
          issue: 13,
          slug: 'acme__widget',
          createdAt: '2026-01-01T00:06:00.000Z',
        },
      },
    ];
    writeFileSync(file, `${lines.map((l) => JSON.stringify(l)).join('\n')}\n`);

    const inbox = openSupervisorInbox(home);
    assert.equal(inbox.list().length, 4);
    const first = inbox.get('ask:acme__widget:10:5');
    assert.equal(first?.status, 'resolved');
    assert.equal(first?.reason, 'Original reason');
    assert.equal(first?.appliedAt, '2026-01-01T00:02:00.000Z');
    assert.equal(first?.resolution?.reply, 'Go ahead');

    const next = inbox.enqueue({ kind: 'block', issue: 14, slug: 'acme__widget', reason: 'Next seq' });
    assert.equal(next.id, 'block:acme__widget:14:6');
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('loadSupervisorInboxCursor rejects blank updatedAt and invalid lastId types', async () => {
  const home = mkdtempSync(join(tmpdir(), 'rt-inbox-cursor-validate-'));
  try {
    const cursorPath = supervisorInboxCursorPath(home);
    mkdirSync(dirname(cursorPath), { recursive: true });

    for (const badCursor of [
      { updatedAt: '' },
      { updatedAt: '   \t\n  ' },
      { updatedAt: 12345 },
      { updatedAt: '2026-01-01T00:00:00.000Z', lastId: 123 },
      { updatedAt: '2026-01-01T00:00:00.000Z', lastId: true },
      { updatedAt: '2026-01-01T00:00:00.000Z', lastId: {} },
      { updatedAt: '2026-01-01T00:00:00.000Z', lastId: [] },
    ]) {
      writeFileSync(cursorPath, `${JSON.stringify(badCursor)}\n`);
      assert.equal(await loadSupervisorInboxCursor(home), null);
    }

    for (const goodCursor of [
      { updatedAt: '2026-01-01T00:00:00.000Z' },
      { updatedAt: '2026-01-01T00:00:00.000Z', lastId: null },
      { updatedAt: '2026-01-01T00:00:00.000Z', lastId: 'ask:acme__widget:1:1' },
    ]) {
      writeFileSync(cursorPath, `${JSON.stringify(goodCursor)}\n`);
      const loaded = await loadSupervisorInboxCursor(home);
      assert.ok(loaded);
      assert.equal(loaded.updatedAt, goodCursor.updatedAt);
    }
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('non-finite and out-of-range finite now and nowMs values fall back to Date.now() instead of throwing RangeError', async () => {
  for (const badNow of [
    Number.NaN,
    Number.POSITIVE_INFINITY,
    Number.NEGATIVE_INFINITY,
    8.64e15 + 1,
    -(8.64e15 + 1),
    1e16,
    -1e16,
    Number.MAX_SAFE_INTEGER,
    Number.MIN_SAFE_INTEGER,
  ]) {
    const inbox = createInMemorySupervisorInbox({ now: () => badNow });
    const notice = inbox.enqueue({ kind: 'ask', issue: 90, slug: 'acme__widget', reason: 'Non-finite now' });
    assert.ok(!Number.isNaN(Date.parse(notice.createdAt)));

    const resolved = inbox.reply(notice.id, { by: 'owner', reply: 'Proceed', action: 'resume' });
    assert.ok(resolved?.resolution?.resolvedAt);
    assert.ok(!Number.isNaN(Date.parse(resolved.resolution.resolvedAt)));

    assert.equal(inbox.markApplied(notice.id), true);
    const applied = inbox.get(notice.id);
    assert.ok(applied?.appliedAt);
    assert.ok(!Number.isNaN(Date.parse(applied.appliedAt)));

    const closedTarget = inbox.enqueue({ kind: 'block', issue: 91, slug: 'acme__widget', reason: 'Closed' });
    const closedResolved = resolveClosedIssueNotices({
      inbox,
      openIssues: new Set(),
      slug: 'acme__widget',
      now: badNow,
    });
    assert.equal(closedResolved.length, 1);
    assert.equal(closedResolved[0].id, closedTarget.id);
    assert.ok(!Number.isNaN(Date.parse(closedResolved[0].appliedAt)));

    const applyTarget = inbox.enqueue({ kind: 'ask', issue: 92, slug: 'acme__widget', reason: 'Apply' });
    inbox.reply(applyTarget.id, { by: 'owner', reply: 'Go', action: 'resume' });
    const mock = mockForge([{ number: 92, title: 'Open', state: 'open', labels: ['ss:ask'], body: '' }]);
    const appliedRes = await applyInboxResolutions({
      inbox,
      forge: mock.forge,
      slug: 'acme__widget',
      now: badNow,
    });
    assert.deepEqual(appliedRes, { resumed: [92], blocked: [] });
    assert.ok(!Number.isNaN(Date.parse(inbox.get(applyTarget.id).appliedAt)));
  }
});

test('blank or whitespace timestamp overrides fall back to valid ISO timestamps and reload cleanly', () => {
  const home = mkdtempSync(join(tmpdir(), 'rt-inbox-blank-ts-'));
  try {
    const fixedNow = Date.UTC(2026, 0, 2, 3, 4, 5);
    const expectedIso = new Date(fixedNow).toISOString();
    const inbox = openSupervisorInbox(home, { now: () => fixedNow });

    const n1 = inbox.enqueue({ kind: 'ask', issue: 400, slug: 'acme__widget', createdAt: '' });
    assert.equal(n1.createdAt, expectedIso);
    const r1 = inbox.reply(n1.id, { by: 'owner', reply: 'ok', resolvedAt: '   \t\n  ' });
    assert.equal(r1?.resolution?.resolvedAt, expectedIso);
    assert.equal(inbox.markApplied(n1.id, ''), true);
    assert.equal(inbox.get(n1.id)?.appliedAt, expectedIso);

    const n2 = inbox.enqueue({ kind: 'block', issue: 401, slug: 'acme__widget', createdAt: '   ' });
    assert.equal(n2.createdAt, expectedIso);
    const r2 = inbox.reply(n2.id, { by: 'owner', reply: 'ok', resolvedAt: '' });
    assert.equal(r2?.resolution?.resolvedAt, expectedIso);
    assert.equal(inbox.markApplied(n2.id, '   '), true);
    assert.equal(inbox.get(n2.id)?.appliedAt, expectedIso);

    const reloaded = openSupervisorInbox(home);
    assert.equal(reloaded.get(n1.id)?.createdAt, expectedIso);
    assert.equal(reloaded.get(n1.id)?.resolution?.resolvedAt, expectedIso);
    assert.equal(reloaded.get(n1.id)?.appliedAt, expectedIso);
    assert.equal(reloaded.get(n2.id)?.createdAt, expectedIso);
    assert.equal(reloaded.get(n2.id)?.resolution?.resolvedAt, expectedIso);
    assert.equal(reloaded.get(n2.id)?.appliedAt, expectedIso);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('enqueue throws TypeError on invalid kind without writing to journal', () => {
  const home = mkdtempSync(join(tmpdir(), 'rt-inbox-invalid-kind-'));
  try {
    const inbox = openSupervisorInbox(home);
    for (const badKind of ['note', '', 'ASK', null, undefined, 123, {}]) {
      assert.throws(() => {
        inbox.enqueue({ kind: badKind, issue: 500, slug: 'acme__widget', reason: 'Invalid kind' });
      }, TypeError);
    }
    assert.equal(inbox.list().length, 0);
    assert.equal(openSupervisorInbox(home).list().length, 0);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('applySessionDecision falls back to Date.now() on non-finite or out-of-range now without throwing RangeError', async () => {
  for (const badNow of [
    Number.NaN,
    Number.POSITIVE_INFINITY,
    Number.NEGATIVE_INFINITY,
    8.64e15 + 1,
    -(8.64e15 + 1),
  ]) {
    const home = mkdtempSync(join(tmpdir(), 'rt-decision-bad-now-'));
    try {
      const cfg = defaultProjectConfig({ owner: 'acme', repo: 'widget', checkout: home });
      await writeProjectConfig(home, cfg);
      await addProject(home, { slug: 'acme__widget', owner: 'acme', repo: 'widget', checkout: home });
      await saveState(home, 'acme__widget', emptyState(1));

      const inbox = openSupervisorInbox(home, { now: () => 1_700_000_000_000 });
      const notice = inbox.enqueue({ kind: 'ask', issue: 600, slug: 'acme__widget', reason: 'Need answer' });
      const mock = mockForge([{ number: 600, title: 'Open', state: 'open', labels: ['ss:ask'], body: '' }]);

      const before = Date.now();
      const res = await applySessionDecision(
        home,
        { type: 'block', issue: 600, by: 'owner', reply: 'Hold' },
        { now: () => badNow, openForge: async () => mock.forge },
      );
      const after = Date.now();

      assert.deepEqual(res, {});
      const resolved = openSupervisorInbox(home).get(notice.id);
      assert.equal(resolved?.status, 'resolved');
      const resolvedMs = Date.parse(resolved?.resolution?.resolvedAt ?? '');
      assert.ok(Number.isFinite(resolvedMs) && resolvedMs >= before - 1000 && resolvedMs <= after + 1000);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  }
});

test('noticeOutboxEntries and applySessionDecision trim channel and fall back to default for blank channels', async () => {
  const entries = noticeOutboxEntries([
    { id: 'n1', kind: 'ask', status: 'pending', issue: 1, channel: '', createdAt: '2026-01-01T00:00:00.000Z' },
    { id: 'n2', kind: 'block', status: 'pending', issue: 2, channel: '   \t\n  ', createdAt: '2026-01-01T00:00:00.000Z' },
    { id: 'n3', kind: 'ask', status: 'pending', issue: 3, channel: '  slack-ops  ', createdAt: '2026-01-01T00:00:00.000Z' },
    { id: 'n4', kind: 'block', status: 'pending', issue: 4, createdAt: '2026-01-01T00:00:00.000Z' },
  ]);
  assert.deepEqual(entries.map((e) => e.channel), ['default', 'default', 'slack-ops', 'default']);

  const home = mkdtempSync(join(tmpdir(), 'rt-decision-channel-'));
  try {
    let now = 1_700_000_000_000;
    const cfg = defaultProjectConfig({ owner: 'acme', repo: 'widget', checkout: home });
    await writeProjectConfig(home, cfg);
    await addProject(home, { slug: 'acme__widget', owner: 'acme', repo: 'widget', checkout: home });
    await saveState(home, 'acme__widget', emptyState(1));

    const inbox = openSupervisorInbox(home, { now: () => now++ });
    inbox.enqueue({ kind: 'ask', issue: 700, slug: 'acme__widget', reason: 'Blank', channel: '   ' });
    inbox.enqueue({ kind: 'ask', issue: 701, slug: 'acme__widget', reason: 'Padded', channel: '  telegram  ' });
    const mock = mockForge([
      { number: 700, title: 'Blank', state: 'open', labels: ['ss:ask'], body: '' },
      { number: 701, title: 'Padded', state: 'open', labels: ['ss:ask'], body: '' },
    ]);

    const emitted = [];
    const outbox = { enqueue(entry) { emitted.push(entry); } };
    await applySessionDecision(
      home,
      { type: 'unblock', issue: 700, by: 'owner', reply: 'Go' },
      { now: () => now++, openForge: async () => mock.forge, outbox },
    );
    await applySessionDecision(
      home,
      { type: 'unblock', issue: 701, by: 'owner', reply: 'Go' },
      { now: () => now++, openForge: async () => mock.forge, outbox },
    );
    assert.deepEqual(emitted.map((e) => e.channel), ['default', 'telegram']);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('recordPromoteSkip sanitizes reason with oneLine and ignores blank reasons', async () => {
  const home = mkdtempSync(join(tmpdir(), 'rt-promote-skip-'));
  try {
    const notes = [];
    await recordPromoteSkip(home, '   \n\t  ', (line) => { notes.push(line); });
    await recordPromoteSkip(home, '');
    assert.deepEqual(notes, []);
    assert.throws(() => readFileSync(join(supervisorDir(home), 'logs', 'supervisor.log'), 'utf8'));

    const rawSecret = ['token', 'supersecret'].join('=');
    const raw = `line one\nline two ${rawSecret} ${'x'.repeat(600)}`;
    await recordPromoteSkip(home, raw, (line) => { notes.push(line); });
    assert.equal(notes.length, 1);
    assert.equal(notes[0].includes('\n'), false);
    assert.ok(notes[0].length <= 500);

    await recordPromoteSkip(home, 'first\nsecond\t  third');
    const logContent = readFileSync(join(supervisorDir(home), 'logs', 'supervisor.log'), 'utf8');
    assert.equal(logContent, 'first second third\n');
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('resolveActionProjects sanitizes skippedReason and only includes issueLabel for positive safe integers', async () => {
  const home = mkdtempSync(join(tmpdir(), 'rt-resolve-action-projects-'));
  try {
    const notes = [];
    const fakeCred = ['token', 'secretvalue'].join('=');
    const multilineProject = `acme/bad\nname\t${fakeCred}`;
    const res = await resolveActionProjects(
      home,
      { type: 'block', project: multilineProject, issue: 12 },
      { onNote: (line) => { notes.push(line); } },
    );
    assert.deepEqual(res.projects, []);
    assert.ok(res.skippedReason);
    assert.equal(res.skippedReason.includes('\n'), false);
    assert.equal(res.skippedReason.includes('secretvalue'), false);
    assert.match(res.skippedReason, /\[redacted\]/);
    assert.equal(notes[0], res.skippedReason);

    for (const badIssue of [Number.NaN, Number.POSITIVE_INFINITY, 0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
      const r = await resolveActionProjects(home, { type: 'unblock', issue: badIssue });
      assert.ok(r.skippedReason);
      assert.equal(r.skippedReason.startsWith('unblock skipped:'), true, `unexpected label in: ${r.skippedReason}`);
    }
    const valid = await resolveActionProjects(home, { type: 'unblock', issue: 42 });
    assert.equal(valid.skippedReason?.startsWith('unblock #42 skipped:'), true);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

function assertNoSymbolCrash(error) {
  assert.equal(error instanceof RangeError, false);
  assert.equal(/Cannot convert a Symbol value to a string/.test(error.message), false);
  assert.equal(/Cannot read properties of/.test(error.message), false);
  return true;
}

test('path, cursor, and store helpers reject Symbol, NUL, built-ins, and inherited fields without RangeError', async () => {
  const symbol = Symbol('inbox');
  const nullHome = Object.create(null);
  for (const home of [symbol, null, undefined, 1, nullHome, new Date(), 'bad\0home', '']) {
    for (const fn of [supervisorInboxPath, supervisorInboxCursorPath]) {
      assert.throws(() => fn(home), (error) => error instanceof Error && !(error instanceof TypeError) && !(error instanceof RangeError) && assertNoSymbolCrash(error));
    }
    await assert.rejects(loadSupervisorInboxCursor(home), (error) => error instanceof Error && !(error instanceof TypeError) && assertNoSymbolCrash(error));
    await assert.rejects(clearSupervisorInboxCursor(home), (error) => error instanceof Error && !(error instanceof TypeError) && assertNoSymbolCrash(error));
  }
  assert.throws(() => supervisorInboxPath('/tmp/x', symbol), /invalid supervisor name/);
  assert.throws(() => supervisorInboxCursorPath('/tmp/x', 'a\0b'), /invalid supervisor name/);
  assert.throws(() => openSupervisorInbox(symbol), (error) => error instanceof Error && !(error instanceof TypeError) && assertNoSymbolCrash(error));

  const home = mkdtempSync(join(tmpdir(), 'rt-inbox-guard-cursor-'));
  try {
    const inherited = Object.create({ updatedAt: '2026-01-01T00:00:00.000Z', lastId: 'ask:1' });
    await assert.rejects(saveSupervisorInboxCursor(home, inherited), TypeError);
    await assert.rejects(saveSupervisorInboxCursor(home, null), TypeError);
    await assert.rejects(saveSupervisorInboxCursor(home, symbol), TypeError);
    await assert.rejects(saveSupervisorInboxCursor(home, new Date()), TypeError);
    await assert.rejects(saveSupervisorInboxCursor(home, Object.create(null)), TypeError);

    const nullCursor = Object.create(null);
    nullCursor.updatedAt = '2026-01-01T00:00:00.000Z';
    nullCursor.lastId = null;
    nullCursor.extra = 'kept';
    await saveSupervisorInboxCursor(home, nullCursor);
    const loaded = await loadSupervisorInboxCursor(home);
    assert.equal(loaded.updatedAt, nullCursor.updatedAt);
    assert.equal(loaded.lastId, null);
    assert.equal(loaded.extra, 'kept');
    await clearSupervisorInboxCursor(home);
    assert.equal(await loadSupervisorInboxCursor(home), null);

    const cursorPath = supervisorInboxCursorPath(home);
    mkdirSync(dirname(cursorPath), { recursive: true });
    writeFileSync(cursorPath, `${JSON.stringify({ updatedAt: '2026-01-01T00:00:00.000Z', lastId: symbol.description }) }\n`);
    assert.equal((await loadSupervisorInboxCursor(home)).lastId, 'inbox');
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('parseJournalLine guards non-buffer slices, throwing formatters, inherited fields, and Object.create(null)', () => {
  assert.throws(() => parseJournalLine(Symbol('slice')), (error) => error instanceof TypeError && assertNoSymbolCrash(error));
  assert.throws(() => parseJournalLine(1), TypeError);
  assert.throws(() => parseJournalLine(null), TypeError);
  assert.throws(() => parseJournalLine(new Date()), TypeError);
  class ThrowingSlice {
    toString() { throw new Error('slice-throw'); }
    valueOf() { throw new Error('slice-throw'); }
  }
  assert.throws(() => parseJournalLine(new ThrowingSlice()), (error) => (
    error instanceof TypeError && !/slice-throw/.test(error.message)
  ));

  const inherited = Object.create({
    id: 'ask:inherited:1:1',
    kind: 'ask',
    status: 'pending',
    issue: 1,
    createdAt: '2026-01-01T00:00:00.000Z',
    slug: 'inherited',
  });
  inherited.id = 'ask:own:1:1';
  assert.throws(() => parseJournalLine({ type: 'enqueue', entry: inherited }), TypeError);

  const kind = {
    toString() { throw new Error('kind-throw'); },
    valueOf() { throw new Error('kind-throw'); },
  };
  assert.throws(() => parseJournalLine({
    type: 'enqueue',
    entry: { id: 'ask:x:1:1', kind, status: 'pending', issue: 1, createdAt: '2026-01-01T00:00:00.000Z' },
  }), (error) => error instanceof TypeError && !/kind-throw/.test(error.message) && assertNoSymbolCrash(error));

  const entry = Object.create(null);
  entry.id = 'ask:acme:1:1';
  entry.kind = 'ask';
  entry.status = 'pending';
  entry.issue = 1;
  entry.createdAt = '2026-01-01T00:00:00.000Z';
  const ask = Object.create(null);
  ask.options = ['yes'];
  ask.question = 'Q?';
  entry.ask = ask;
  const parsed = parseJournalLine({ type: 'enqueue', entry });
  assert.equal(parsed.type, 'enqueue');
  assert.equal(parsed.entry.id, 'ask:acme:1:1');
  assert.deepEqual(parsed.entry.ask.options, ['yes']);
  assert.equal(parsed.entry.slug, undefined);

  const resolve = Object.create(null);
  resolve.type = 'resolve';
  resolve.id = 'ask:acme:1:1';
  resolve.resolution = Object.create({ by: 'owner', reply: 'ok', action: 'resume', resolvedAt: '2026-01-01T00:00:00.000Z' });
  assert.throws(() => parseJournalLine(resolve), TypeError);
  resolve.resolution = Object.create(null);
  resolve.resolution.by = '';
  resolve.resolution.reply = '';
  resolve.resolution.action = 'block';
  resolve.resolution.resolvedAt = '2026-01-01T00:00:00.000Z';
  assert.equal(parseJournalLine(resolve).resolution.action, 'block');
});

test('inbox methods ignore malformed filters, targets, Symbol fields, and throwing or non-function clocks', () => {
  const fixed = Date.UTC(2026, 0, 3, 4, 5, 6);
  const inbox = createInMemorySupervisorInbox(Object.create(null));
  const nullInput = Object.create(null);
  nullInput.kind = 'ask';
  nullInput.issue = 7;
  nullInput.slug = 'acme__widget';
  nullInput.reason = 'null proto';
  nullInput.createdAt = new Date(fixed).toISOString();
  const ask = Object.create(null);
  ask.question = 'Q?';
  ask.options = ['a', 'b'];
  nullInput.ask = ask;
  const notice = inbox.enqueue(nullInput);
  assert.equal(notice.kind, 'ask');
  assert.equal(notice.createdAt, nullInput.createdAt);
  assert.deepEqual(notice.ask.options, ['a', 'b']);

  const inherited = Object.create({ kind: 'block', issue: 8, slug: 'other', status: 'resolved' });
  assert.throws(() => inbox.enqueue(inherited), (error) => error instanceof TypeError && assertNoSymbolCrash(error));
  for (const bad of [null, undefined, Symbol('enqueue'), new Date(), new Map(), [], 1]) {
    assert.throws(() => inbox.enqueue(bad), (error) => error instanceof TypeError && assertNoSymbolCrash(error));
  }
  assert.throws(() => inbox.enqueue({ kind: Symbol('ask'), issue: 1 }), (error) => error instanceof TypeError && assertNoSymbolCrash(error));
  assert.throws(() => inbox.enqueue({ kind: 'ask', issue: 1, slug: Symbol('slug') }), (error) => error instanceof TypeError && assertNoSymbolCrash(error));
  assert.throws(() => inbox.enqueue({ kind: 'ask', issue: 1, ask: { options: [Symbol('opt')] } }), TypeError);
  assert.equal(inbox.list().length, 1);

  const filter = Object.create({ status: 'resolved', kind: 'message' });
  assert.deepEqual(inbox.list(filter).map((entry) => entry.id), [notice.id]);
  assert.equal(inbox.list(null).length, 1);
  assert.equal(inbox.list(Symbol('filter')).length, 1);
  assert.equal(inbox.list(new Date()).length, 1);
  assert.equal(inbox.pending(Symbol('slug')).some((entry) => entry.id === notice.id), false);
  assert.equal(inbox.pending().some((entry) => entry.id === notice.id), true);
  assert.equal(inbox.hasPending(Symbol('issue'), Object.create(null)), false);
  assert.equal(inbox.hasPending(7, 'acme__widget'), true);
  assert.equal(inbox.get(Symbol('id')), undefined);
  assert.equal(inbox.get(Object.create(null)), undefined);
  assert.equal(inbox.reply(Symbol('target'), { reply: 'nope' }), null);
  assert.equal(inbox.reply(new Date(), { reply: 'nope' }), null);
  assert.equal(inbox.reply({ id: Symbol('id'), issue: 7 }, { reply: 'nope' }), null);
  assert.equal(inbox.markApplied(Symbol('id')), false);
  assert.equal(inbox.markApplied(notice.id, Symbol('at')), true);
  assert.ok(!Number.isNaN(Date.parse(inbox.get(notice.id).appliedAt)));

  const throwing = createInMemorySupervisorInbox({ now() { throw new Error('clock-down'); } });
  const thrown = throwing.enqueue({ kind: 'message', issue: 1, reason: 'clock' });
  assert.ok(!Number.isNaN(Date.parse(thrown.createdAt)));
  const nonFunction = createInMemorySupervisorInbox({ now: Symbol('now') });
  const symbolNow = nonFunction.enqueue({ kind: 'block', issue: 2 });
  assert.ok(!Number.isNaN(Date.parse(symbolNow.createdAt)));
  const boundary = createInMemorySupervisorInbox({ now: () => 8.64e15 });
  assert.equal(boundary.enqueue({ kind: 'message', issue: 3 }).createdAt, new Date(8.64e15).toISOString());
  const negative = createInMemorySupervisorInbox({ now: () => -8.64e15 });
  assert.equal(negative.enqueue({ kind: 'message', issue: 4 }).createdAt, new Date(-8.64e15).toISOString());

  const replyInbox = createInMemorySupervisorInbox({ now: () => fixed });
  const pending = replyInbox.enqueue({ kind: 'ask', issue: 9, slug: 'acme__widget' });
  const replyInput = Object.create(null);
  replyInput.reply = '  Block  ';
  replyInput.by = '  owner  ';
  const target = Object.create(null);
  target.issue = 9;
  target.slug = 'acme__widget';
  const resolvedOwn = replyInbox.reply(target, replyInput);
  assert.equal(resolvedOwn?.id, pending.id);
  assert.equal(resolvedOwn?.resolution?.action, 'block');
  assert.equal(resolvedOwn?.resolution?.by, 'owner');
  assert.equal(resolvedOwn?.resolution?.resolvedAt, new Date(fixed).toISOString());
  assert.equal(replyInbox.reply('missing', { reply: 'x', action: Symbol('resume') }), null);
  const again = replyInbox.enqueue({ kind: 'block', issue: 10, slug: 'acme__widget' });
  assert.throws(() => replyInbox.reply(again.id, null), (error) => error instanceof TypeError && assertNoSymbolCrash(error));
  assert.throws(() => replyInbox.reply(again.id, { reply: Symbol('reply') }), (error) => error instanceof TypeError && assertNoSymbolCrash(error));
  assert.throws(() => replyInbox.reply(again.id, { reply: 'x', action: Symbol('resume') }), (error) => error instanceof TypeError && assertNoSymbolCrash(error));
  assert.equal(replyInbox.get(again.id)?.status, 'pending');
});

test('openSupervisorInbox accepts nullish and null-prototype options and ignores inherited now or supervisor', () => {
  const home = mkdtempSync(join(tmpdir(), 'rt-inbox-guard-open-'));
  try {
    assert.doesNotThrow(() => openSupervisorInbox(home, null));
    assert.doesNotThrow(() => openSupervisorInbox(home, Symbol('options')));
    const options = Object.create({ supervisor: 'nope', now: () => 1 });
    const inbox = openSupervisorInbox(home, options);
    const notice = inbox.enqueue({ kind: 'message', issue: 1, reason: 'default clock' });
    assert.equal(inbox.path, supervisorInboxPath(home));
    assert.ok(Math.abs(Date.parse(notice.createdAt) - Date.now()) < 5000);
    const memory = createInMemorySupervisorInbox(null);
    assert.equal(memory.path, null);
    assert.equal(memory.enqueue({ kind: 'ask', issue: 1 }).kind, 'ask');
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('hasLabel and matchingLabels ignore non-arrays, Symbol names, Object.create(null), and inherited indexes', () => {
  assert.equal(hasLabel(null, 'go'), false);
  assert.equal(hasLabel(undefined, 'go'), false);
  assert.equal(hasLabel('ss:go', 'go'), false);
  assert.equal(hasLabel(Symbol('labels'), 'go'), false);
  assert.equal(hasLabel(Object.create(null), 'go'), false);
  assert.equal(hasLabel(new Set(['ss:go']), 'go'), false);
  assert.equal(hasLabel(['ss:go'], Symbol('go')), false);
  assert.equal(hasLabel(['ss:go'], Object.create(null)), false);
  assert.equal(hasLabel(['ss:go', 'rt:ask'], 'go'), true);
  assert.equal(hasLabel(['rt:blocked'], 'blocked'), true);

  const inheritedLabels = [];
  inheritedLabels.length = 1;
  Object.setPrototypeOf(inheritedLabels, ['ss:go']);
  assert.equal(hasLabel(inheritedLabels, 'go'), false);

  assert.deepEqual(matchingLabels(null, ['go']), []);
  assert.deepEqual(matchingLabels(['ss:go'], Symbol('names')), []);
  assert.deepEqual(matchingLabels(['ss:go'], Object.create(null)), []);
  assert.deepEqual(matchingLabels(Symbol('labels'), ['go']), []);
  assert.deepEqual(
    matchingLabels(['ss:go', 'rt:ask', 'other', Symbol('label')], [Symbol('go'), Object.create(null), 'go', 'ask']),
    ['ss:go', 'rt:ask'],
  );
});

test('resolveClosedIssueNotices and applyInboxResolutions guard malformed inbox, forge, labels, and issue rows', async () => {
  assert.deepEqual(resolveClosedIssueNotices(null), []);
  assert.deepEqual(resolveClosedIssueNotices(Symbol('input')), []);
  assert.deepEqual(resolveClosedIssueNotices(Object.create(null)), []);
  assert.deepEqual(resolveClosedIssueNotices({ inbox: null, openIssues: new Set() }), []);
  assert.deepEqual(resolveClosedIssueNotices({ inbox: { list() { throw new TypeError('bad list'); } }, openIssues: new Set() }), []);

  const inbox = createInMemorySupervisorInbox({ now: () => 1_700_000_000_000 });
  const block = inbox.enqueue({ kind: 'block', issue: 30, slug: 'acme__widget', reason: 'Stuck' });
  const ask = inbox.enqueue({ kind: 'ask', issue: 31, slug: 'acme__widget', reason: 'Open' });
  inbox.enqueue({ kind: 'message', issue: 30, slug: 'acme__widget', reason: 'note' });
  const inheritedOpen = Object.create({ openIssues: new Set() });
  inheritedOpen.inbox = inbox;
  assert.deepEqual(resolveClosedIssueNotices(inheritedOpen), []);

  const resolved = resolveClosedIssueNotices({
    inbox,
    openIssues: [31, Symbol('31'), Object.create(null)],
    slug: 'acme__widget',
    now: 8.64e15 + 1,
    by: Symbol('by'),
    reply: Symbol('reply'),
  });
  assert.deepEqual(resolved.map((entry) => entry.id), [block.id]);
  assert.equal(resolved[0].status, 'resolved');
  assert.ok(!Number.isNaN(Date.parse(resolved[0].appliedAt)));
  assert.equal(inbox.get(ask.id)?.status, 'pending');
  assert.equal(resolved[0].resolution?.by, 'system');
  assert.equal(resolved[0].resolution?.reply, 'Issue closed');

  assert.deepEqual(await applyInboxResolutions(null), { resumed: [], blocked: [] });
  assert.deepEqual(await applyInboxResolutions(Symbol('apply')), { resumed: [], blocked: [] });
  assert.deepEqual(await applyInboxResolutions(Object.create(null)), { resumed: [], blocked: [] });
  assert.deepEqual(await applyInboxResolutions({ inbox: null, forge: null }), { resumed: [], blocked: [] });

  const applyInbox = createInMemorySupervisorInbox({ now: () => 1_700_000_000_000 });
  const pending = applyInbox.enqueue({ kind: 'ask', issue: 92, slug: 'acme__widget', reason: 'Apply' });
  applyInbox.reply(pending.id, { by: 'owner', reply: 'Go', action: 'resume' });
  const brokenForge = {
    async listIssues() { return null; },
    async removeLabels() {},
    async addLabels() {},
    async comment() {},
  };
  assert.deepEqual(await applyInboxResolutions({ inbox: applyInbox, forge: brokenForge, slug: 'acme__widget' }), { resumed: [], blocked: [] });
  assert.equal(applyInbox.get(pending.id)?.appliedAt, undefined);

  const inheritedIssue = Object.create({ number: 92, state: 'open', labels: ['ss:ask'] });
  const malformed = {
    async listIssues() {
      return [
        null,
        Symbol('row'),
        new Date(),
        inheritedIssue,
        { number: 92, state: 'open', labels: ['ss:ask', Symbol('label'), Object.create(null)] },
      ];
    },
    async removeLabels(issue, labels) { malformed.removed = { issue, labels }; },
    async addLabels(issue, labels) { malformed.added = { issue, labels }; },
    async comment(issue, body) { malformed.comment = { issue, body }; },
  };
  const applied = await applyInboxResolutions({
    inbox: applyInbox,
    forge: malformed,
    slug: 'acme__widget',
    now: Number.NaN,
    mirrorLabels: Object.create({ valueOf() { return false; } }) ? true : false,
  });
  assert.deepEqual(applied, { resumed: [92], blocked: [] });
  assert.deepEqual(malformed.removed, { issue: 92, labels: ['ss:ask'] });
  assert.deepEqual(malformed.added, { issue: 92, labels: ['ss:go'] });
  assert.ok(!Number.isNaN(Date.parse(applyInbox.get(pending.id).appliedAt)));
  assert.deepEqual(
    await applyInboxResolutions({ inbox: applyInbox, forge: Symbol('forge'), slug: 'acme__widget' }),
    { resumed: [], blocked: [] },
  );
});
