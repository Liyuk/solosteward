import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { defaultProjectConfig, writeProjectConfig } from '../runtime/project-config.ts';
import { addProject, emptyState, saveState, supervisorDir } from '../runtime/registry.ts';
import {
  collectSupervisorSnapshot,
  deliverSupervisorWake,
  executeSupervisorActions,
  formatChatResult,
  formatQueueStatus,
  loadSupervisorRolePrompt,
} from '../runtime/supervisor-control.ts';
import { openSupervisorInbox } from '../runtime/supervisor-inbox.ts';

function mockForge(issues) {
  return {
    async listIssues() { return issues; },
    async addLabels() {},
    async removeLabels() {},
    async comment() {},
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
  };
}

test('formatQueueStatus surfaces top-up guidance and active lane Files: when idleLanes > queuedRtGoCount', async () => {
  const home = mkdtempSync(join(tmpdir(), 'rt-sup-topup-partial-'));
  try {
    const cfg = defaultProjectConfig({ owner: 'acme', repo: 'widget', checkout: home });
    cfg.lanes = 2;
    await writeProjectConfig(home, cfg);
    await addProject(home, { slug: 'acme__widget', owner: 'acme', repo: 'widget', checkout: home });

    const state = emptyState(2);
    state.lanes[0].issue = 10;
    state.lanes[0].stage = 'implement';
    await saveState(home, 'acme__widget', state);

    const issues = [
      {
        number: 10,
        title: 'Active lane work',
        body: '## Scope\nFiles: runtime/supervisor-control.ts, runtime/lanes.ts\n',
        labels: ['rt:go', 'rt:wip'],
        state: 'open',
      },
      {
        number: 11,
        title: 'Non-overlapping candidate',
        body: 'Files: docs/guide.md\n',
        labels: ['enhancement'],
        state: 'open',
      },
      {
        number: 12,
        title: 'Overlapping candidate',
        body: 'Files: runtime/supervisor-control.ts\n',
        labels: ['bug'],
        state: 'open',
      },
    ];

    const snapshot = await collectSupervisorSnapshot(home, { openForge: async () => mockForge(issues) });
    assert.equal(snapshot.allLanesIdle, false);
    assert.equal(snapshot.idleLanes, 1);
    assert.equal(snapshot.queuedRtGoCount, 0);
    assert.equal(snapshot.queueEmpty, false);

    const queueStatus = formatQueueStatus(snapshot);
    assert.ok(queueStatus, 'expected queueStatus when 1 lane is idle and 0 ss:go issues are queued');
    assert.match(queueStatus, /1 idle lane\(s\) outnumber 0 queued ss:go issue\(s\)/);
    assert.match(queueStatus, /up to 1 new ss:go issue\(s\) \(cap 3 per wake\)/);
    assert.match(queueStatus, /Active lanes \(avoid overlapping Files:\):/);
    assert.match(queueStatus, /acme\/widget 1: #10 Active lane work \| Files: runtime\/supervisor-control\.ts, runtime\/lanes\.ts/);
    assert.match(queueStatus, /Candidate open issues:/);
    assert.match(queueStatus, /acme\/widget #11 \[enhancement\] Non-overlapping candidate/);
    assert.match(queueStatus, /Files: docs\/guide\.md/);
    assert.match(queueStatus, /acme\/widget #12 \[bug\] Overlapping candidate/);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('formatQueueStatus returns undefined when queuedRtGoCount >= idleLanes or no lanes are idle', async () => {
  const home = mkdtempSync(join(tmpdir(), 'rt-sup-topup-full-'));
  try {
    const cfg = defaultProjectConfig({ owner: 'acme', repo: 'widget', checkout: home });
    cfg.lanes = 2;
    await writeProjectConfig(home, cfg);
    await addProject(home, { slug: 'acme__widget', owner: 'acme', repo: 'widget', checkout: home });

    const state = emptyState(2);
    state.lanes[0].issue = 10;
    state.lanes[0].stage = 'implement';
    await saveState(home, 'acme__widget', state);

    const issues = [
      { number: 10, title: 'Active', body: '', labels: ['rt:go', 'rt:wip'], state: 'open' },
      { number: 11, title: 'Queued for idle lane', body: '', labels: ['rt:go'], state: 'open' },
      { number: 12, title: 'Candidate', body: '', labels: ['enhancement'], state: 'open' },
    ];

    const snapBalanced = await collectSupervisorSnapshot(home, { openForge: async () => mockForge(issues) });
    assert.equal(snapBalanced.idleLanes, 1);
    assert.equal(snapBalanced.queuedRtGoCount, 1);
    assert.equal(formatQueueStatus(snapBalanced), undefined);

    state.lanes[1].issue = 11;
    state.lanes[1].stage = 'implement';
    await saveState(home, 'acme__widget', state);

    const snapNoIdle = await collectSupervisorSnapshot(home, { openForge: async () => mockForge(issues) });
    assert.equal(snapNoIdle.idleLanes, 0);
    assert.equal(formatQueueStatus(snapNoIdle), undefined);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('formatQueueStatus prefers promote/split, allows hold, and curbs low-ROI create when autoCreate is true', () => {
  const text = formatQueueStatus({
    fingerprint: 'fp',
    allLanesIdle: true,
    idleLanes: 3,
    goCount: 0,
    queuedRtGoCount: 0,
    queueEmpty: true,
    autoCreate: true,
    createDisabledProjects: [],
    activeLanes: [],
    candidates: [],
    stalledLanes: [],
  });
  assert.ok(text);
  assert.match(text, /The ss:go queue is empty and all 3 lane\(s\) are idle/);
  assert.match(text, /Prefer `promote` or `split` from real existing backlog candidates first/);
  assert.match(text, /Use `create` only for genuinely high-ROI work/);
  assert.match(text, /low-ROI defensive micro-hardening/);
  assert.match(text, /throwing getters/);
  assert.match(text, /`hold` instead of inventing work/);
  assert.doesNotMatch(text, /instead of `hold`/);
  assert.doesNotMatch(text, /autoCreate: false/);
});

test('formatQueueStatus tells the supervisor create is disabled when autoCreate is false', async () => {
  const home = mkdtempSync(join(tmpdir(), 'rt-sup-topup-autocreate-off-'));
  try {
    const cfg = defaultProjectConfig({ owner: 'acme', repo: 'widget', checkout: home });
    cfg.lanes = 2;
    cfg.autoCreate = false;
    await writeProjectConfig(home, cfg);
    await addProject(home, { slug: 'acme__widget', owner: 'acme', repo: 'widget', checkout: home });
    await saveState(home, 'acme__widget', emptyState(2));

    const snapshot = await collectSupervisorSnapshot(home, {
      openForge: async () => mockForge([
        { number: 21, title: 'Real backlog candidate', body: 'Files: docs/guide.md\n', labels: ['enhancement'], state: 'open' },
      ]),
    });
    assert.equal(snapshot.autoCreate, false);
    assert.deepEqual(snapshot.createDisabledProjects, ['acme/widget']);

    const text = formatQueueStatus(snapshot);
    assert.ok(text);
    assert.match(text, /`create` is disabled for acme\/widget \(autoCreate: false\)/);
    assert.match(text, /Only `promote` or `split` existing candidates, or `hold` if none remain/);
    assert.doesNotMatch(text, /Use `create` only for genuinely high-ROI work/);
    assert.match(text, /#21 \[enhancement\] Real backlog candidate/);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('formatQueueStatus caps suggested top-up at 3 new ss:go per wake', () => {
  const text = formatQueueStatus({
    fingerprint: 'fp',
    allLanesIdle: false,
    idleLanes: 5,
    goCount: 1,
    queuedRtGoCount: 0,
    queueEmpty: false,
    activeLanes: [
      { slug: 'acme__widget', repo: 'acme/widget', laneId: 'lane-1', issue: 10, title: 'Busy', files: ['a.ts'] },
    ],
    candidates: [],
    stalledLanes: [],
  });
  assert.ok(text);
  assert.match(text, /up to 3 new ss:go issue\(s\) \(cap 3 per wake\)/);
});

test('deliverSupervisorWake includes Queue status when idleLanes > queuedRtGoCount while a lane is busy', async () => {
  const home = mkdtempSync(join(tmpdir(), 'rt-sup-topup-wake-'));
  try {
    const cfg = defaultProjectConfig({ owner: 'acme', repo: 'widget', checkout: home });
    cfg.lanes = 2;
    await writeProjectConfig(home, cfg);
    await addProject(home, { slug: 'acme__widget', owner: 'acme', repo: 'widget', checkout: home });

    const state = emptyState(2);
    state.lanes[0].issue = 10;
    state.lanes[0].stage = 'review';
    await saveState(home, 'acme__widget', state);

    const issues = [
      { number: 10, title: 'In review', body: 'Files: runtime/lanes.ts\n', labels: ['rt:go', 'rt:wip'], state: 'open' },
      { number: 15, title: 'Ready candidate', body: 'Files: scripts/check.mjs\n', labels: ['enhancement'], state: 'open' },
    ];

    const prompts = [];
    await deliverSupervisorWake({
      home,
      events: [{ id: 'tick:1', kind: 'tick', body: { at: '2026-12-10T00:00:00Z' } }],
      status: 'acme/widget: lane-1=#10 review, lane-2=idle',
      deps: {
        openForge: async () => mockForge(issues),
        binding: {
          model: 'fake',
          worktree: home,
          adapter: {
            name: 'fake',
            async runSession(opts) {
              prompts.push(opts.prompt);
              return { ok: true, text: '```solosteward-directives\n{"actions":[{"type":"advance"}]}\n```', sessionId: 's1' };
            },
          },
        },
      },
    });

    assert.equal(prompts.length, 1);
    assert.match(prompts[0], /Queue status:/);
    assert.match(prompts[0], /1 idle lane\(s\) outnumber 0 queued ss:go issue\(s\)/);
    assert.match(prompts[0], /acme\/widget 1: #10 In review \| Files: runtime\/lanes\.ts/);
    assert.match(prompts[0], /Candidate open issues:/);
    assert.match(prompts[0], /#15 \[enhancement\] Ready candidate/);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('supervisor-session.md lists directive format and action types', async () => {
  const prompt = await loadSupervisorRolePrompt();
  assert.match(prompt, /solosteward-directives/);
  assert.match(prompt, /"type":"split"/);
  assert.match(prompt, /"type":"create"/);
  assert.match(prompt, /"type":"promote"/);
});

test('executeSupervisorActions reports skippedReason and logs when openForge throws for create, split, promote, or close', async () => {
  const home = mkdtempSync(join(tmpdir(), 'rt-sup-openforge-fail-'));
  try {
    const cfg = defaultProjectConfig({ owner: 'acme', repo: 'widget', checkout: home });
    await writeProjectConfig(home, cfg);
    await addProject(home, { slug: 'acme__widget', owner: 'acme', repo: 'widget', checkout: home });

    const actions = [
      { type: 'create', title: 'New task', body: 'Do the thing', files: ['a.ts'] },
      { type: 'split', issue: 10, children: [{ title: 'Child task', body: 'Part 1', files: ['b.ts'] }] },
      { type: 'promote', issue: 20 },
      { type: 'close', issue: 30, reason: 'obsolete' },
    ];

    const notes = [];
    const resWithNote = await executeSupervisorActions(actions, {
      home,
      onNote: (line) => { notes.push(line); },
      openForge: async () => {
        throw new Error('gh auth token missing');
      },
    });

    assert.equal(resWithNote.skippedActions?.length, 4);
    assert.deepEqual(resWithNote.skippedActions?.map((a) => a.type), ['create', 'split', 'promote', 'close']);
    assert.equal(resWithNote.skippedActions?.[0].issue, undefined);
    assert.equal(resWithNote.skippedActions?.[1].issue, 10);
    assert.equal(resWithNote.skippedActions?.[2].issue, 20);
    assert.equal(resWithNote.skippedActions?.[3].issue, 30);
    for (const entry of resWithNote.skippedActions ?? []) {
      assert.match(entry.reason, /openForge failed \(gh auth token missing\)/);
    }
    assert.equal(resWithNote.skippedPromotes?.length, 1);
    assert.equal(resWithNote.skippedPromotes?.[0].issue, 20);
    assert.match(resWithNote.skippedPromotes?.[0].reason ?? '', /openForge failed/);
    assert.equal(resWithNote.skippedCloses?.length, 1);
    assert.equal(resWithNote.skippedCloses?.[0].issue, 30);
    assert.match(resWithNote.skippedCloses?.[0].reason ?? '', /openForge failed/);
    assert.equal(notes.length, 4);
    for (const note of notes) {
      assert.match(note, /openForge failed \(gh auth token missing\)/);
    }

    const resWithLog = await executeSupervisorActions(actions, {
      home,
      openForge: async () => {
        throw new Error('network timeout');
      },
    });
    assert.equal(resWithLog.skippedActions?.length, 4);
    const logContent = readFileSync(join(supervisorDir(home), 'logs', 'supervisor.log'), 'utf8');
    assert.match(logContent, /create skipped: openForge failed \(network timeout\)/);
    assert.match(logContent, /split #10 skipped: openForge failed \(network timeout\)/);
    assert.match(logContent, /promote #20 skipped: openForge failed \(network timeout\)/);
    assert.match(logContent, /close #30 skipped: openForge failed \(network timeout\)/);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('executeSupervisorActions deduplicates create against existing open issue by normalized title', async () => {
  const home = mkdtempSync(join(tmpdir(), 'rt-sup-create-dedup-'));
  try {
    const cfg = defaultProjectConfig({ owner: 'acme', repo: 'widget', checkout: home });
    await writeProjectConfig(home, cfg);
    await addProject(home, { slug: 'acme__widget', owner: 'acme', repo: 'widget', checkout: home });

    const issues = [
      {
        number: 42,
        title: '  Fix: Handle Null Input  ',
        body: 'Existing open issue',
        labels: ['ss:go'],
        state: 'open',
      },
      {
        number: 17,
        title: 'Old closed task',
        body: 'Already closed',
        labels: [],
        state: 'closed',
      },
    ];
    const createdCalls = [];
    const notes = [];
    let nextNumber = 100;
    const forge = {
      ...mockForge(issues),
      async createIssue(input) {
        const number = nextNumber++;
        createdCalls.push({ number, ...input });
        issues.push({ number, title: input.title, body: input.body, labels: input.labels, state: 'open' });
        return { number };
      },
    };

    const result = await executeSupervisorActions(
      [
        {
          type: 'create',
          title: 'fix: handle null input',
          body: 'Duplicate create from rotated supervisor session.',
          files: ['runtime/a.ts'],
          acceptance: 'Handles null.',
        },
        {
          type: 'create',
          title: '  OLD CLOSED TASK ',
          body: 'Should be created because #17 is closed.',
          files: ['runtime/b.ts'],
          acceptance: 'Works.',
        },
      ],
      {
        home,
        openForge: async () => forge,
        onNote: (line) => { notes.push(line); },
      },
    );

    assert.equal(createdCalls.length, 1);
    assert.equal(createdCalls[0].title, 'OLD CLOSED TASK');
    assert.equal(result.skippedActions?.length, 1);
    assert.equal(result.skippedActions?.[0].type, 'create');
    assert.match(result.skippedActions?.[0].reason ?? '', /#42/);
    assert.ok(notes.some((n) => n.includes('#42') && n.includes('skipped')));
    assert.ok(notes.some((n) => n.includes('created #100')));
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('executeSupervisorActions deduplicates split children against existing open issues by normalized title', async () => {
  const home = mkdtempSync(join(tmpdir(), 'rt-sup-split-dedup-'));
  try {
    const cfg = defaultProjectConfig({ owner: 'acme', repo: 'widget', checkout: home });
    await writeProjectConfig(home, cfg);
    await addProject(home, { slug: 'acme__widget', owner: 'acme', repo: 'widget', checkout: home });

    const issues = [
      {
        number: 10,
        title: 'Parent Epic',
        body: 'Large task to split',
        labels: ['ss:go'],
        state: 'open',
      },
      {
        number: 42,
        title: '  Fix: Handle Null Input  ',
        body: 'Existing open child',
        labels: ['ss:go'],
        state: 'open',
      },
      {
        number: 17,
        title: 'Old closed child',
        body: 'Already closed',
        labels: [],
        state: 'closed',
      },
    ];
    const createdCalls = [];
    const addedLabels = [];
    const removedLabels = [];
    const comments = [];
    const notes = [];
    let nextNumber = 100;
    const forge = {
      ...mockForge(issues),
      async createIssue(input) {
        const number = nextNumber++;
        createdCalls.push({ number, ...input });
        issues.push({ number, title: input.title, body: input.body, labels: input.labels, state: 'open' });
        return { number };
      },
      async addLabels(issue, labels) {
        addedLabels.push({ issue, labels });
      },
      async removeLabels(issue, labels) {
        removedLabels.push({ issue, labels });
      },
      async comment(issue, body) {
        comments.push({ issue, body });
      },
    };

    // Partial skip: one duplicate open child (#42), one closed-title child (should create)
    const partialResult = await executeSupervisorActions(
      [
        {
          type: 'split',
          issue: 10,
          children: [
            {
              title: 'fix: handle null input',
              body: 'Duplicate child from rotated supervisor session.',
              files: ['runtime/a.ts'],
              acceptance: 'Handles null.',
            },
            {
              title: '  OLD CLOSED CHILD ',
              body: 'Should be created because #17 is closed.',
              files: ['runtime/b.ts'],
              acceptance: 'Works.',
            },
          ],
        },
      ],
      {
        home,
        openForge: async () => forge,
        onNote: (line) => { notes.push(line); },
      },
    );

    assert.equal(createdCalls.length, 1);
    assert.equal(createdCalls[0].title, '  OLD CLOSED CHILD ');
    assert.deepEqual(addedLabels, [{ issue: 10, labels: ['ss:hold'] }]);
    assert.deepEqual(removedLabels, [{ issue: 10, labels: ['ss:go'] }]);
    assert.equal(comments.length, 1);
    assert.equal(comments[0].issue, 10);
    assert.match(comments[0].body, /#100/);
    assert.equal(partialResult.skippedActions?.length, 1);
    assert.equal(partialResult.skippedActions?.[0].type, 'split');
    assert.equal(partialResult.skippedActions?.[0].issue, 10);
    assert.match(partialResult.skippedActions?.[0].reason ?? '', /#42/);
    assert.ok(notes.some((n) => n.includes('split #10') && n.includes('#42') && n.includes('skipped')));

    // All-skipped case without onNote: logs to supervisor.log and does not hold/comment parent
    createdCalls.length = 0;
    addedLabels.length = 0;
    removedLabels.length = 0;
    comments.length = 0;
    const allSkippedResult = await executeSupervisorActions(
      [
        {
          type: 'split',
          issue: 10,
          children: [
            {
              title: 'FIX: HANDLE NULL INPUT',
              body: 'Still open as #42.',
              files: ['runtime/a.ts'],
            },
          ],
        },
      ],
      {
        home,
        openForge: async () => forge,
      },
    );

    assert.equal(createdCalls.length, 0);
    assert.equal(addedLabels.length, 0);
    assert.equal(removedLabels.length, 0);
    assert.equal(comments.length, 0);
    assert.equal(allSkippedResult.skippedActions?.length, 1);
    assert.equal(allSkippedResult.skippedActions?.[0].type, 'split');
    assert.equal(allSkippedResult.skippedActions?.[0].issue, 10);
    assert.match(allSkippedResult.skippedActions?.[0].reason ?? '', /#42/);
    const logContent = readFileSync(join(supervisorDir(home), 'logs', 'supervisor.log'), 'utf8');
    assert.match(logContent, /split #10 skipped 1 child issue:.*#42/);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('formatChatResult outputs applied close #<issue> for close actions', () => {
  const output = formatChatResult({
    sessionId: 'sess-1',
    resumed: false,
    turnCount: 1,
    text: 'Closing duplicate issue.',
    actions: [
      { type: 'close', issue: 42, reason: 'duplicate' },
    ],
    pending: [],
    wake: {},
  });
  assert.match(output, /^applied close #42$/m);
});

test('executeSupervisorActions records skippedReason when maxNewGo cap is reached for create, split, and promote', async () => {
  const home = mkdtempSync(join(tmpdir(), 'rt-sup-cap-skip-'));
  try {
    const cfg = defaultProjectConfig({ owner: 'acme', repo: 'widget', checkout: home });
    await writeProjectConfig(home, cfg);
    await addProject(home, { slug: 'acme__widget', owner: 'acme', repo: 'widget', checkout: home });

    const issues = [
      { number: 10, title: 'Parent', body: 'To split', labels: [], state: 'open' },
      { number: 20, title: 'Ready 1', body: 'Promote me', labels: [], state: 'open' },
      { number: 21, title: 'Ready 2', body: 'Over cap', labels: [], state: 'open' },
    ];
    let nextNumber = 100;
    const createdTitles = [];
    const promotedIssues = [];
    const forge = {
      ...mockForge(issues),
      async createIssue(input) {
        const number = nextNumber++;
        createdTitles.push(input.title);
        issues.push({ number, title: input.title, body: input.body, labels: input.labels, state: 'open' });
        return { number };
      },
      async addLabels(issue, labels) {
        if (labels.includes('ss:go')) promotedIssues.push(issue);
      },
    };

    const notes = [];
    const res = await executeSupervisorActions(
      [
        { type: 'promote', issue: 20 },
        { type: 'create', title: 'New beyond cap', body: 'Body', files: ['a.ts'] },
        { type: 'split', issue: 10, children: [{ title: 'Child beyond cap', body: 'Body', files: ['b.ts'] }] },
        { type: 'promote', issue: 21 },
      ],
      {
        home,
        maxNewGo: 1,
        openForge: async () => forge,
        onNote: (line) => { notes.push(line); },
      },
    );

    assert.deepEqual(promotedIssues, [20]);
    assert.deepEqual(createdTitles, []);
    assert.equal(res.skippedActions?.length, 3);
    assert.deepEqual(res.skippedActions?.map((a) => a.type), ['create', 'split', 'promote']);
    assert.equal(res.skippedActions?.[0].issue, undefined);
    assert.match(res.skippedActions?.[0].reason ?? '', /create skipped: maxNewGo cap reached/);
    assert.equal(res.skippedActions?.[1].issue, 10);
    assert.match(res.skippedActions?.[1].reason ?? '', /split #10 skipped: maxNewGo cap reached/);
    assert.equal(res.skippedActions?.[2].issue, 21);
    assert.match(res.skippedActions?.[2].reason ?? '', /promote #21 skipped: maxNewGo cap reached/);
    assert.equal(res.skippedPromotes?.length, 1);
    assert.equal(res.skippedPromotes?.[0].issue, 21);
    assert.match(res.skippedPromotes?.[0].reason ?? '', /promote #21 skipped: maxNewGo cap reached/);
    assert.equal(notes.length, 3);
    for (const note of notes) {
      assert.match(note, /maxNewGo cap reached/);
    }

    // Without onNote, cap-limited skips are written to supervisor.log
    const logRes = await executeSupervisorActions(
      [
        { type: 'create', title: 'Logged create cap', body: 'Body', files: ['c.ts'] },
        { type: 'split', issue: 10, children: [{ title: 'Logged split cap', body: 'Body', files: ['d.ts'] }] },
        { type: 'promote', issue: 21 },
      ],
      {
        home,
        maxNewGo: 0,
        openForge: async () => forge,
      },
    );
    assert.equal(logRes.skippedActions?.length, 3);
    assert.equal(logRes.skippedPromotes?.length, 1);
    const logContent = readFileSync(join(supervisorDir(home), 'logs', 'supervisor.log'), 'utf8');
    assert.match(logContent, /create skipped: maxNewGo cap reached \("Logged create cap"\)/);
    assert.match(logContent, /split #10 skipped: maxNewGo cap reached/);
    assert.match(logContent, /promote #21 skipped: maxNewGo cap reached/);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('executeSupervisorActions records skippedReason when split children are truncated by remainingCap', async () => {
  const home = mkdtempSync(join(tmpdir(), 'rt-sup-split-cap-truncate-'));
  try {
    const cfg = defaultProjectConfig({ owner: 'acme', repo: 'widget', checkout: home });
    await writeProjectConfig(home, cfg);
    await addProject(home, { slug: 'acme__widget', owner: 'acme', repo: 'widget', checkout: home });

    const issues = [
      { number: 10, title: 'Parent Epic', body: 'To split', labels: ['ss:go'], state: 'open' },
    ];
    let nextNumber = 100;
    const createdTitles = [];
    const forge = {
      ...mockForge(issues),
      async createIssue(input) {
        const number = nextNumber++;
        createdTitles.push(input.title);
        issues.push({ number, title: input.title, body: input.body, labels: input.labels, state: 'open' });
        return { number };
      },
    };

    const notes = [];
    const res = await executeSupervisorActions(
      [
        {
          type: 'split',
          issue: 10,
          children: [
            { title: 'Child 1', body: 'First', files: ['a.ts'] },
            { title: 'Child 2', body: 'Second', files: ['b.ts'] },
            { title: 'Child 3', body: 'Third', files: ['c.ts'] },
          ],
        },
      ],
      {
        home,
        maxNewGo: 1,
        openForge: async () => forge,
        onNote: (line) => { notes.push(line); },
      },
    );

    assert.deepEqual(createdTitles, ['Child 1']);
    assert.equal(res.skippedActions?.length, 1);
    assert.equal(res.skippedActions?.[0].type, 'split');
    assert.equal(res.skippedActions?.[0].issue, 10);
    assert.match(res.skippedActions?.[0].reason ?? '', /split #10 skipped 2 child issues: maxNewGo cap reached/);
    assert.ok(notes.some((n) => /split #10 skipped 2 child issues: maxNewGo cap reached/.test(n)));
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('formatChatResult formats skippedActions as skipped with reason instead of applied', () => {
  const output = formatChatResult({
    sessionId: 'sess-2',
    resumed: true,
    turnCount: 3,
    text: 'Attempted several actions.',
    actions: [
      { type: 'create', title: 'Duplicate issue', body: 'Already exists' },
      { type: 'create', title: 'Fresh issue', body: 'New work' },
      { type: 'promote', issue: 20 },
      { type: 'close', issue: 30, reason: 'obsolete' },
      { type: 'close', issue: 31, reason: 'done' },
      { type: 'advance' },
    ],
    pending: [],
    wake: {
      skippedActions: [
        { type: 'create', reason: 'duplicate of #42' },
        { type: 'promote', issue: 20, reason: 'openForge failed (gh auth token missing)' },
        { type: 'close', issue: 30, reason: 'openForge failed (gh auth token missing)' },
      ],
    },
  });
  assert.match(output, /^skipped create: duplicate of #42$/m);
  assert.match(output, /^applied create Fresh issue$/m);
  assert.doesNotMatch(output, /^applied create Duplicate issue$/m);
  assert.match(output, /^skipped promote #20: openForge failed \(gh auth token missing\)$/m);
  assert.doesNotMatch(output, /^applied promote #20$/m);
  assert.match(output, /^skipped close #30: openForge failed \(gh auth token missing\)$/m);
  assert.doesNotMatch(output, /^applied close #30$/m);
  assert.match(output, /^applied close #31$/m);
  assert.match(output, /^applied advance$/m);
});

test('executeSupervisorActions records skippedActions when remember or replace_memory is rejected and formatChatResult reports them as skipped', async () => {
  const home = mkdtempSync(join(tmpdir(), 'rt-sup-memory-skip-'));
  try {
    const seedNotes = Array.from({ length: 20 }, (_, i) => `Seed note ${i}: ${'a'.repeat(290)}`);
    const actions = [
      { type: 'replace_memory', notes: seedNotes.slice(0, 18) },
      { type: 'remember', note: `Overflow note: ${'b'.repeat(400)}` },
      { type: 'replace_memory', notes: [] },
      { type: 'replace_memory', notes: [...seedNotes, `Extra note: ${'c'.repeat(300)}`] },
    ];

    const wake = await executeSupervisorActions(actions, { home });
    assert.equal(wake.skippedActions?.length, 3);
    assert.equal(wake.skippedActions?.[0].type, 'remember');
    assert.match(wake.skippedActions?.[0].reason ?? '', /remember refused:.*exceeds cap/);
    assert.equal(wake.skippedActions?.[1].type, 'replace_memory');
    assert.match(wake.skippedActions?.[1].reason ?? '', /replace_memory refused: empty notes list/);
    assert.equal(wake.skippedActions?.[2].type, 'replace_memory');
    assert.match(wake.skippedActions?.[2].reason ?? '', /replace_memory refused:.*exceeds cap/);

    const formatted = formatChatResult({
      sessionId: 'sess-mem',
      resumed: false,
      turnCount: 1,
      text: 'Updating memory.',
      actions,
      pending: [],
      wake,
    });
    assert.match(formatted, /^applied replace_memory$/m);
    assert.match(formatted, /^skipped remember: remember refused:.*exceeds cap/m);
    assert.match(formatted, /^skipped replace_memory: replace_memory refused: empty notes list/m);
    assert.match(formatted, /^skipped replace_memory: replace_memory refused:.*exceeds cap/m);
    assert.doesNotMatch(formatted, /^applied remember$/m);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('executeSupervisorActions reports skippedReason and logs when split, promote, or close skips for blocked labels, open PR, or missing/closed issue', async () => {
  const home = mkdtempSync(join(tmpdir(), 'rt-sup-skip-reasons-'));
  try {
    const cfg = defaultProjectConfig({ owner: 'acme', repo: 'widget', checkout: home });
    await writeProjectConfig(home, cfg);
    await addProject(home, { slug: 'acme__widget', owner: 'acme', repo: 'widget', checkout: home });

    const issues = [
      { number: 10, title: 'Blocked split parent', body: 'Body', labels: ['ss:deferred'], state: 'open' },
      { number: 11, title: 'Closed split parent', body: 'Body', labels: [], state: 'closed' },
      { number: 20, title: 'Blocked promote issue', body: 'Body', labels: ['ss:hold'], state: 'open' },
      { number: 21, title: 'Open PR promote issue', body: 'Body', labels: [], state: 'open' },
      { number: 22, title: 'Closed promote issue', body: 'Body', labels: [], state: 'closed' },
    ];
    const forge = {
      ...mockForge(issues),
      async findPull(branch) {
        if (branch === 'ss/21') {
          return { number: 77, branch: 'ss/21', headSha: 'deadbeef', merged: false, body: '' };
        }
        return null;
      },
    };

    const actions = [
      { type: 'split', issue: 10, children: [{ title: 'Child A', body: 'Work', files: ['a.ts'] }] },
      { type: 'split', issue: 11, children: [{ title: 'Child B', body: 'Work', files: ['b.ts'] }] },
      { type: 'split', issue: 12, children: [{ title: 'Child C', body: 'Work', files: ['c.ts'] }] },
      { type: 'promote', issue: 20 },
      { type: 'promote', issue: 21 },
      { type: 'promote', issue: 22 },
      { type: 'promote', issue: 23 },
      { type: 'close', issue: 30, reason: 'no longer needed' },
    ];

    const notes = [];
    const resWithNote = await executeSupervisorActions(actions, {
      home,
      openForge: async () => forge,
      onNote: (line) => { notes.push(line); },
    });

    assert.equal(resWithNote.skippedActions?.length, 8);
    assert.deepEqual(
      resWithNote.skippedActions?.map((a) => ({ type: a.type, issue: a.issue })),
      [
        { type: 'split', issue: 10 },
        { type: 'split', issue: 11 },
        { type: 'split', issue: 12 },
        { type: 'promote', issue: 20 },
        { type: 'promote', issue: 21 },
        { type: 'promote', issue: 22 },
        { type: 'promote', issue: 23 },
        { type: 'close', issue: 30 },
      ],
    );
    assert.match(resWithNote.skippedActions?.[0].reason ?? '', /split #10 skipped: parent has blocked label ss:deferred/);
    assert.match(resWithNote.skippedActions?.[1].reason ?? '', /split #11 skipped: parent issue is closed/);
    assert.match(resWithNote.skippedActions?.[2].reason ?? '', /split #12 skipped: parent issue not found/);
    assert.match(resWithNote.skippedActions?.[3].reason ?? '', /promote #20 skipped: blocked label ss:hold/);
    assert.match(resWithNote.skippedActions?.[4].reason ?? '', /promote #21 skipped: open PR #77 already exists/);
    assert.match(resWithNote.skippedActions?.[5].reason ?? '', /promote #22 skipped: issue is closed/);
    assert.match(resWithNote.skippedActions?.[6].reason ?? '', /promote #23 skipped: issue not found/);
    assert.match(resWithNote.skippedActions?.[7].reason ?? '', /close #30 skipped: issue not found/);

    assert.equal(resWithNote.skippedPromotes?.length, 4);
    assert.deepEqual(resWithNote.skippedPromotes?.map((p) => p.issue), [20, 21, 22, 23]);
    assert.equal(resWithNote.skippedCloses?.length, 1);
    assert.equal(resWithNote.skippedCloses?.[0].issue, 30);
    assert.equal(notes.length, 8);

    const formatted = formatChatResult({
      sessionId: 'sess-skips',
      resumed: false,
      turnCount: 1,
      text: 'Checked actions.',
      actions,
      pending: [],
      wake: resWithNote,
    });
    assert.match(formatted, /^skipped split #10: split #10 skipped: parent has blocked label ss:deferred$/m);
    assert.match(formatted, /^skipped split #11: split #11 skipped: parent issue is closed$/m);
    assert.match(formatted, /^skipped split #12: split #12 skipped: parent issue not found$/m);
    assert.match(formatted, /^skipped promote #20: promote #20 skipped: blocked label ss:hold$/m);
    assert.match(formatted, /^skipped promote #21: promote #21 skipped: open PR #77 already exists$/m);
    assert.match(formatted, /^skipped promote #22: promote #22 skipped: issue is closed$/m);
    assert.match(formatted, /^skipped promote #23: promote #23 skipped: issue not found$/m);
    assert.match(formatted, /^skipped close #30: close #30 skipped: issue not found$/m);
    assert.doesNotMatch(formatted, /^applied /m);

    // Without onNote, skips are written to supervisor.log
    await executeSupervisorActions(actions, {
      home,
      openForge: async () => forge,
    });
    const logContent = readFileSync(join(supervisorDir(home), 'logs', 'supervisor.log'), 'utf8');
    assert.match(logContent, /split #10 skipped: parent has blocked label ss:deferred/);
    assert.match(logContent, /split #11 skipped: parent issue is closed/);
    assert.match(logContent, /split #12 skipped: parent issue not found/);
    assert.match(logContent, /promote #20 skipped: blocked label ss:hold/);
    assert.match(logContent, /promote #21 skipped: open PR #77 already exists/);
    assert.match(logContent, /promote #22 skipped: issue is closed/);
    assert.match(logContent, /promote #23 skipped: issue not found/);
    assert.match(logContent, /close #30 skipped: issue not found/);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('collectSupervisorSnapshot excludes hold, deferred, and pending-inbox ss:go/rt:go issues from queuedRtGoCount and claimable', async () => {
  const home = mkdtempSync(join(tmpdir(), 'rt-sup-topup-unclaimable-'));
  try {
    const cfg = defaultProjectConfig({ owner: 'acme', repo: 'widget', checkout: home });
    cfg.lanes = 3;
    await writeProjectConfig(home, cfg);
    await addProject(home, { slug: 'acme__widget', owner: 'acme', repo: 'widget', checkout: home });

    const state = emptyState(3);
    state.lanes[0].issue = 10;
    state.lanes[0].stage = 'implement';
    await saveState(home, 'acme__widget', state);

    const inbox = openSupervisorInbox(home, { now: () => 1_700_000_000_000 });
    inbox.enqueue({
      kind: 'block',
      issue: 15,
      slug: 'acme__widget',
      laneId: 'lane-1',
      title: 'Pending block',
      reason: 'needs decision',
    });
    inbox.enqueue({
      kind: 'ask',
      issue: 16,
      slug: 'acme__widget',
      laneId: 'lane-2',
      title: 'Pending ask',
      reason: 'clarify scope',
    });

    const issues = [
      { number: 10, title: 'Active lane work', body: '', labels: ['ss:go', 'ss:wip'], state: 'open' },
      { number: 11, title: 'Held ss', body: '', labels: ['ss:go', 'ss:hold'], state: 'open' },
      { number: 12, title: 'Deferred ss', body: '', labels: ['ss:go', 'ss:deferred'], state: 'open' },
      { number: 13, title: 'Held rt', body: '', labels: ['ss:go', 'rt:hold'], state: 'open' },
      { number: 14, title: 'Deferred rt', body: '', labels: ['rt:go', 'rt:deferred'], state: 'open' },
      { number: 15, title: 'Pending block', body: '', labels: ['ss:go'], state: 'open' },
      { number: 16, title: 'Pending ask', body: '', labels: ['ss:go'], state: 'open' },
      { number: 17, title: 'Truly claimable', body: '', labels: ['ss:go'], state: 'open' },
      { number: 18, title: 'Candidate for promotion', body: 'Files: runtime/a.ts\n', labels: ['enhancement'], state: 'open' },
    ];

    const snapshot = await collectSupervisorSnapshot(home, { openForge: async () => mockForge(issues) });
    assert.equal(snapshot.idleLanes, 2);
    assert.equal(snapshot.goCount, 8);
    assert.equal(snapshot.queuedRtGoCount, 1);
    assert.equal(snapshot.queueSnapshots?.[0].snapshot.claimable, 1);

    const queueStatus = formatQueueStatus(snapshot);
    assert.ok(queueStatus, 'expected top-up guidance when 2 idle lanes outnumber 1 truly claimable ss:go issue');
    assert.match(queueStatus, /2 idle lane\(s\) outnumber 1 queued ss:go issue\(s\)/);
    assert.match(queueStatus, /up to 1 new ss:go issue\(s\)/);
    assert.match(queueStatus, /#18 \[enhancement\] Candidate for promotion/);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('executeSupervisorActions normalizes non-finite, negative, and fractional maxNewGo values', async () => {
  const home = mkdtempSync(join(tmpdir(), 'rt-sup-maxnewgo-norm-'));
  try {
    const cfg = defaultProjectConfig({ owner: 'acme', repo: 'widget', checkout: home });
    await writeProjectConfig(home, cfg);
    await addProject(home, { slug: 'acme__widget', owner: 'acme', repo: 'widget', checkout: home });

    const makeForge = () => {
      const created = [];
      let nextNumber = 100;
      return {
        created,
        forge: {
          ...mockForge([]),
          async createIssue(input) {
            const number = nextNumber++;
            created.push({ number, ...input });
            return { number };
          },
        },
      };
    };

    const makeCreates = (prefix, count) =>
      Array.from({ length: count }, (_, i) => ({
        type: 'create',
        title: `${prefix} ${i + 1}`,
        body: 'Body',
        files: [`f${i}.ts`],
      }));

    // NaN, Infinity, -Infinity fall back to MAX_NEW_GO_PER_WAKE (3)
    for (const nonFinite of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
      const { created, forge } = makeForge();
      const res = await executeSupervisorActions(makeCreates('nf', 4), {
        home,
        maxNewGo: nonFinite,
        openForge: async () => forge,
      });
      assert.equal(created.length, 3, `expected fallback cap of 3 for maxNewGo=${String(nonFinite)}`);
      assert.equal(res.skippedActions?.length, 1);
      assert.match(res.skippedActions?.[0].reason ?? '', /maxNewGo cap reached/);
    }

    // Negative clamps to 0
    {
      const { created, forge } = makeForge();
      const res = await executeSupervisorActions(makeCreates('neg', 2), {
        home,
        maxNewGo: -2,
        openForge: async () => forge,
      });
      assert.equal(created.length, 0);
      assert.equal(res.skippedActions?.length, 2);
    }

    // Fractional floors to integer
    {
      const { created, forge } = makeForge();
      const res = await executeSupervisorActions(makeCreates('frac', 3), {
        home,
        maxNewGo: 1.9,
        openForge: async () => forge,
      });
      assert.equal(created.length, 1);
      assert.equal(res.skippedActions?.length, 2);
    }
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('executeSupervisorActions skips blank upgrade.sha and trims upgrade.sha and upgrade.checkout', async () => {
  const home = mkdtempSync(join(tmpdir(), 'rt-sup-upgrade-trim-'));
  try {
    const notes = [];
    const skippedRes = await executeSupervisorActions(
      [{ type: 'upgrade', sha: '   \t\n  ', checkout: '  /tmp/repo  ' }],
      { home, onNote: (line) => { notes.push(line); } },
    );
    assert.equal(skippedRes.upgradeSha, undefined);
    assert.equal(skippedRes.upgradeCheckout, undefined);
    assert.equal(skippedRes.skippedActions?.length, 1);
    assert.equal(skippedRes.skippedActions?.[0].type, 'upgrade');
    assert.match(skippedRes.skippedActions?.[0].reason ?? '', /upgrade skipped: blank sha/);
    assert.ok(notes.some((n) => n.includes('upgrade skipped: blank sha')));

    const trimmedRes = await executeSupervisorActions(
      [{ type: 'upgrade', sha: '  abc123def  ', checkout: '  /tmp/repo  ' }],
      { home },
    );
    assert.equal(trimmedRes.upgradeSha, 'abc123def');
    assert.equal(trimmedRes.upgradeCheckout, '/tmp/repo');
    assert.equal(trimmedRes.skippedActions, undefined);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('executeSupervisorActions guards blank titles in create/split and sanitizes create onNote', async () => {
  const home = mkdtempSync(join(tmpdir(), 'rt-sup-blank-titles-'));
  try {
    const cfg = defaultProjectConfig({ owner: 'acme', repo: 'widget', checkout: home });
    await writeProjectConfig(home, cfg);
    await addProject(home, { slug: 'acme__widget', owner: 'acme', repo: 'widget', checkout: home });

    const issues = [
      { number: 10, title: 'Parent', body: 'Split me', labels: ['ss:go'], state: 'open' },
    ];
    const createdCalls = [];
    let nextNumber = 100;
    const forge = {
      ...mockForge(issues),
      async createIssue(input) {
        const number = nextNumber++;
        createdCalls.push({ number, ...input });
        issues.push({ number, title: input.title, body: input.body, labels: input.labels, state: 'open' });
        return { number };
      },
    };

    const notes = [];
    const multilineLongTitle = `  First line\nSecond line ${'x'.repeat(130)}  `;
    const res = await executeSupervisorActions(
      [
        { type: 'create', title: '   \n\t  ', body: 'Blank title', files: ['a.ts'] },
        { type: 'create', title: multilineLongTitle, body: 'Valid body', files: ['b.ts'] },
        {
          type: 'split',
          issue: 10,
          children: [
            { title: '   ', body: 'Blank child', files: ['c.ts'] },
            { title: '\t\n', body: 'Another blank child', files: ['d.ts'] },
            { title: 'Valid child', body: 'Real work', files: ['e.ts'] },
          ],
        },
      ],
      {
        home,
        openForge: async () => forge,
        onNote: (line) => { notes.push(line); },
      },
    );

    assert.equal(createdCalls.length, 2);
    assert.equal(createdCalls[0].title, multilineLongTitle.trim());
    assert.equal(createdCalls[1].title, 'Valid child');

    const createdNote = notes.find((n) => n.startsWith('created #100: '));
    assert.ok(createdNote, 'expected onNote for created #100');
    assert.ok(!createdNote.includes('\n'), 'expected single-line sanitized onNote');
    const noteTitle = createdNote.slice('created #100: '.length);
    assert.ok(noteTitle.length <= 120, `expected note title <= 120 chars, got ${noteTitle.length}`);

    assert.equal(res.skippedActions?.length, 2);
    assert.equal(res.skippedActions?.[0].type, 'create');
    assert.match(res.skippedActions?.[0].reason ?? '', /create skipped: blank title/);
    assert.equal(res.skippedActions?.[1].type, 'split');
    assert.equal(res.skippedActions?.[1].issue, 10);
    assert.match(res.skippedActions?.[1].reason ?? '', /split #10 skipped 2 child issues: blank title/);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('executeSupervisorActions matches blocked labels case-insensitively with trimming in split and promote', async () => {
  const home = mkdtempSync(join(tmpdir(), 'rt-sup-blocked-case-'));
  try {
    const cfg = defaultProjectConfig({ owner: 'acme', repo: 'widget', checkout: home });
    await writeProjectConfig(home, cfg);
    await addProject(home, { slug: 'acme__widget', owner: 'acme', repo: 'widget', checkout: home });

    const issues = [
      { number: 10, title: 'Blocked split', body: 'Body', labels: ['  SS:Deferred '], state: 'open' },
      { number: 20, title: 'Blocked promote', body: 'Body', labels: [' RT:Hold '], state: 'open' },
    ];
    const forge = mockForge(issues);

    const res = await executeSupervisorActions(
      [
        { type: 'split', issue: 10, children: [{ title: 'Child', body: 'Work', files: ['a.ts'] }] },
        { type: 'promote', issue: 20 },
      ],
      { home, openForge: async () => forge },
    );

    assert.equal(res.skippedActions?.length, 2);
    assert.match(res.skippedActions?.[0].reason ?? '', /split #10 skipped: parent has blocked label   SS:Deferred /);
    assert.match(res.skippedActions?.[1].reason ?? '', /promote #20 skipped: blocked label  RT:Hold /);
    assert.equal(res.skippedPromotes?.length, 1);
    assert.equal(res.skippedPromotes?.[0].issue, 20);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('executeSupervisorActions trims close reason, skips blank comments, and falls back to Issue closed', async () => {
  const home = mkdtempSync(join(tmpdir(), 'rt-sup-close-blank-'));
  try {
    const cfg = defaultProjectConfig({ owner: 'acme', repo: 'widget', checkout: home });
    await writeProjectConfig(home, cfg);
    await addProject(home, { slug: 'acme__widget', owner: 'acme', repo: 'widget', checkout: home });

    const inbox = openSupervisorInbox(home, { now: () => 1_700_000_000_000 });
    inbox.enqueue({ kind: 'ask', issue: 40, slug: 'acme__widget', laneId: 'lane-1', title: 'Open blank', reason: 'q' });
    inbox.enqueue({ kind: 'ask', issue: 41, slug: 'acme__widget', laneId: 'lane-1', title: 'Closed blank', reason: 'q' });
    inbox.enqueue({ kind: 'ask', issue: 42, slug: 'acme__widget', laneId: 'lane-1', title: 'Open trimmed', reason: 'q' });

    const issues = [
      { number: 40, title: 'Open blank', body: '', labels: [], state: 'open' },
      { number: 41, title: 'Closed blank', body: '', labels: [], state: 'closed' },
      { number: 42, title: 'Open trimmed', body: '', labels: [], state: 'open' },
    ];
    const comments = [];
    const closed = [];
    const forge = {
      ...mockForge(issues),
      async comment(issue, body) { comments.push({ issue, body }); },
      async closeIssue(issue) { closed.push(issue); },
    };

    const res = await executeSupervisorActions(
      [
        { type: 'close', issue: 40, reason: '   \t\n  ' },
        { type: 'close', issue: 41, reason: '   ' },
        { type: 'close', issue: 42, reason: '  duplicate of #10  ' },
      ],
      { home, openForge: async () => forge, now: () => 1_700_000_000_500 },
    );

    assert.equal(res.skippedActions, undefined);
    assert.deepEqual(closed, [40, 42]);
    assert.deepEqual(comments, [{ issue: 42, body: 'duplicate of #10' }]);

    const notices = openSupervisorInbox(home).list();
    const byIssue = new Map(notices.map((n) => [n.issue, n]));
    assert.equal(byIssue.get(40)?.status, 'resolved');
    assert.equal(byIssue.get(40)?.resolution?.reply, 'Issue closed');
    assert.equal(byIssue.get(41)?.status, 'resolved');
    assert.equal(byIssue.get(41)?.resolution?.reply, 'Issue closed');
    assert.equal(byIssue.get(42)?.status, 'resolved');
    assert.equal(byIssue.get(42)?.resolution?.reply, 'duplicate of #10');
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
