import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { defaultProjectConfig, writeProjectConfig } from '../runtime/project-config.ts';
import { addProject, emptyState, saveState, supervisorDir } from '../runtime/registry.ts';
import {
  collectSupervisorSnapshot,
  executeSupervisorActions,
} from '../runtime/supervisor-control.ts';
import {
  applyInboxResolutions,
  createInMemorySupervisorInbox,
  openSupervisorInbox,
  resolveClosedIssueNotices,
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
    inbox.enqueue({ kind: 'block', issue: 70, slug: 'acme__widget', reason: 'Blocked' });
    inbox.enqueue({ kind: 'ask', issue: 71, slug: 'acme__widget', reason: 'Question' });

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
