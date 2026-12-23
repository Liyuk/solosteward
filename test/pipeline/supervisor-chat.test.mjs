import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { main } from '../../runtime/cli.ts';
import { runLaneCycle } from '../../runtime/lanes.ts';
import { defaultProjectConfig } from '../../runtime/project-config.ts';
import { addProject, emptyState, saveState, supervisorDir } from '../../runtime/registry.ts';
import { supervise } from '../../runtime/supervisor.ts';
import { openSupervisorInbox } from '../../runtime/supervisor-inbox.ts';
import {
  buildSupervisorPrompt,
  deliverSupervisorWake,
  DIRECTIVES,
  executeSupervisorActions,
  formatChatResult,
  loadSupervisorRolePrompt,
  parseSupervisorDirectives,
  readSupervisorMemory,
  runSupervisorChat,
  supervisorMemoryPath,
} from '../../runtime/supervisor-control.ts';

function tokens() {
  return { input: 1, output: 1, thinking: 0, cacheRead: 0, total: 2 };
}

function binding(decide) {
  const calls = [];
  const adapter = {
    name: 'fake',
    supportsJsonSchema: false,
    async run() {
      throw new Error('lane harness should not run inside the supervisor session');
    },
    async runSession(request) {
      calls.push(request);
      return {
        ok: true,
        sessionId: request.sessionId,
        text: decide(request, calls.length),
        retryable: false,
        timedOut: false,
        tokens: tokens(),
      };
    },
  };
  return { calls, binding: { adapter, model: 'fake-model', worktree: tmpdir() } };
}

function fence(actions) {
  return `Noted.\n\`\`\`roundtable-directives\n${JSON.stringify({ actions })}\n\`\`\`\n`;
}

function quietSpawn() {
  return {
    stdout: { on() {} },
    stderr: { on() {} },
    on(event, fn) {
      if (event === 'close') queueMicrotask(() => fn(0));
    },
    kill() {},
  };
}

test('directives parse from the last fence and ignore surrounding prose', () => {
  const text = [
    'Here is the example the prompt showed:',
    '```roundtable-directives',
    '{"actions":[{"type":"hold"}]}',
    '```',
    'The owner-proxy answered.',
    '```roundtable-directives',
    '{"actions":[{"type":"unblock","issue":"12","reply":"proceed","by":"owner-proxy"},{"type":"bogus"}]}',
    '```',
  ].join('\n');
  assert.deepEqual(parseSupervisorDirectives(text), [
    { type: 'unblock', issue: 12, reply: 'proceed', by: 'owner-proxy' },
  ]);
  assert.deepEqual(parseSupervisorDirectives('no fence here'), []);
});

test('supervise holds unless the session emits advance', async () => {
  const home = mkdtempSync(join(tmpdir(), 'rt-sup-decide-'));
  try {
    await addProject(home, { slug: 'acme__widget', owner: 'acme', repo: 'widget', checkout: home });
    let mode = 'hold';
    const harness = binding(() => (mode === 'advance'
      ? fence([{ type: 'advance' }])
      : fence([{ type: 'hold', reason: 'waiting on the owner' }])));
    const advanced = [];
    const held = await supervise({
      home,
      once: true,
      now: () => 1_700_000_000_000,
      supervisorBinding: harness.binding,
      advanceProject: async (project) => {
        advanced.push(project.slug);
        return { restart: false };
      },
    });
    assert.equal(held, 0);
    assert.deepEqual(advanced, []);
    assert.equal(harness.calls.length, 1);
    assert.equal(harness.calls[0].resume, false);
    assert.match(harness.calls[0].prompt, /Mode: wake/);
    assert.match(harness.calls[0].prompt, /tick:1700000000000/);
    assert.match(harness.calls[0].prompt, /You are the persistent SoloSteward supervisor/);

    mode = 'advance';
    const ran = await supervise({
      home,
      once: true,
      now: () => 1_700_000_300_000,
      supervisorBinding: harness.binding,
      advanceProject: async (project) => {
        advanced.push(project.slug);
        return { restart: false };
      },
    });
    assert.equal(ran, 0);
    assert.deepEqual(advanced, ['acme__widget']);
    assert.equal(harness.calls[1].resume, true);
    assert.equal(harness.calls[1].sessionId, harness.calls[0].sessionId);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('a missing supervisor harness does not fall back to the lane scheduler', async () => {
  const home = mkdtempSync(join(tmpdir(), 'rt-sup-nobind-'));
  try {
    let advanced = 0;
    const code = await supervise({
      home,
      once: true,
      advanceProject: async () => {
        advanced += 1;
        return { restart: false };
      },
    });
    assert.equal(code, 1);
    assert.equal(advanced, 0);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('lane block is surfaced to the session and an owner-proxy reply resumes it', async () => {
  const home = mkdtempSync(join(tmpdir(), 'rt-sup-unblock-'));
  const checkout = mkdtempSync(join(tmpdir(), 'rt-sup-co-'));
  try {
    const project = await addProject(home, { slug: 'acme__widget', owner: 'acme', repo: 'widget', checkout });
    const state = emptyState(1);
    state.lanes[0].issue = 12;
    state.lanes[0].title = 'Need a decision';
    state.lanes[0].stage = 'implement';
    await saveState(home, project.slug, state);

    const issue = {
      number: 12,
      title: 'Need a decision',
      body: 'Choose a default.',
      labels: ['rt:go', 'rt:wip'],
      state: 'open',
      createdAt: '2026-01-01T00:00:00.000Z',
    };
    const comments = [];
    const forge = {
      async listIssues() { return [issue]; },
      async addLabels(_number, labels) {
        for (const label of labels) if (!issue.labels.includes(label)) issue.labels.push(label);
      },
      async removeLabels(_number, labels) {
        issue.labels = issue.labels.filter((label) => !labels.includes(label));
      },
      async comment(_number, body) { comments.push(body); },
      async listComments() { return []; },
      async findPull() { return null; },
      async defaultBranch() { return 'main'; },
      async checks() { return []; },
      async failedLog() { return ''; },
      async merge() {},
      async openPull() { return { number: 1 }; },
      async createIssue() { return { number: 99 }; },
    };
    const git = {
      async ensureWorktree() { return checkout; },
      async ahead() { return false; },
      async head() { return 'abc'; },
      async changedFiles() { return []; },
      async commitAll() { return 'abc'; },
      async diff() { return ''; },
      async pushLane() {},
      async updateFromDefault() { return { status: 'clean', head: 'abc' }; },
    };
    const config = defaultProjectConfig();
    config.checkCommand = 'true';
    config.maxFixRounds = 1;
    config.roles.implementer = { harness: 'command', model: 'm', command: 'fake-cli' };
    config.roles.splitter = { harness: 'command', model: 'm', command: 'fake-cli' };

    await runLaneCycle({
      config,
      forge,
      git,
      spawn: quietSpawn,
      state,
      save: async () => {},
      home,
      slug: project.slug,
    });

    assert.equal(issue.labels.includes('ss:blocked'), true);
    assert.equal(issue.labels.includes('rt:go'), false);
    const pending = openSupervisorInbox(home).pending(project.slug);
    assert.equal(pending.length, 1);
    assert.equal(pending[0].kind, 'block');
    assert.equal(pending[0].issue, 12);
    assert.match(pending[0].reason, /implementer failed/);

    const harness = binding((request) => {
      const owner = request.prompt.split('Owner message:').at(-1) ?? '';
      if (owner.includes('Unblock #12')) {
        return [
          'Resuming #12. The owner-proxy said to take the default.',
          '```roundtable-directives',
          JSON.stringify({
            actions: [{ type: 'unblock', issue: 12, reply: 'proceed with the default', by: 'owner-proxy' }],
          }),
          '```',
        ].join('\n');
      }
      return fence([{ type: 'hold' }]);
    });

    const opened = await runSupervisorChat({ home, deps: { binding: harness.binding, openForge: async () => forge } });
    assert.equal(opened.resumed, false);
    assert.equal(opened.turnCount, 0);
    assert.match(opened.pending.map((entry) => entry.reason).join('\n'), /implementer failed/);

    const replied = await runSupervisorChat({
      home,
      message: 'Unblock #12 and continue. I am the owner-proxy.',
      deps: { binding: harness.binding, openForge: async () => forge },
    });
    assert.equal(replied.resumed, true);
    assert.equal(replied.sessionId, opened.sessionId);
    assert.equal(replied.turnCount, 1);
    assert.equal(harness.calls[0].resume, false);
    assert.match(harness.calls[0].prompt, /Unblock #12/);
    assert.match(harness.calls[0].prompt, /implementer failed/);
    assert.equal(issue.labels.includes('rt:blocked'), false);
    assert.equal(issue.labels.includes('ss:go'), true);
    assert.match(comments.at(-1), /Resolved: owner-proxy/);
    assert.match(comments.at(-1), /proceed with the default/);
    assert.equal(openSupervisorInbox(home).pending().length, 0);

    const chunks = [];
    const stderr = [];
    const code = await main(['chat', 'What is waiting on me?'], {
      home,
      cwd: home,
      env: process.env,
      stdout: { write: (chunk) => { chunks.push(String(chunk)); } },
      stderr: { write: (chunk) => { stderr.push(String(chunk)); } },
      supervisorBinding: harness.binding,
      openForge: async () => forge,
    });
    assert.equal(code, 0, stderr.join(''));
    const printed = chunks.join('');
    assert.match(printed, /roundtable-directives/);
    assert.match(printed, /"type":"hold"/);
    const stored = await (await import('../../runtime/registry.ts')).loadSupervisorSession(home);
    assert.equal(stored?.sessionId, opened.sessionId);
    assert.equal(stored?.turnCount, 2);

    const statusChunks = [];
    const statusCode = await main(['status'], {
      home,
      cwd: home,
      env: process.env,
      stdout: { write: (chunk) => { statusChunks.push(String(chunk)); } },
      stderr: { write() {} },
    });
    assert.equal(statusCode, 0);
    const status = statusChunks.join('');
    assert.match(status, /acme\/widget/);
    assert.match(status, /lane 1/);
    assert.doesNotMatch(status, /session /);
  } finally {
    rmSync(home, { recursive: true, force: true });
    rmSync(checkout, { recursive: true, force: true });
  }
});

function fakeForge(initialIssues = [], pullsByBranch = {}) {
  let nextNumber = 500;
  const issues = initialIssues.map((row) => ({ ...row, labels: [...row.labels] }));
  const comments = [];
  const created = [];
  return {
    issues,
    comments,
    created,
    forge: {
      async listIssues() { return issues; },
      async addLabels(number, labels) {
        const issue = issues.find((row) => row.number === number);
        if (!issue) return;
        for (const label of labels) if (!issue.labels.includes(label)) issue.labels.push(label);
      },
      async removeLabels(number, labels) {
        const issue = issues.find((row) => row.number === number);
        if (!issue) return;
        issue.labels = issue.labels.filter((label) => !labels.includes(label));
      },
      async comment(number, body) { comments.push({ number, body }); },
      async listComments() { return []; },
      async findPull(branch) { return pullsByBranch[branch] ?? null; },
      async defaultBranch() { return 'main'; },
      async defaultHead() { return 'abc'; },
      async checks() { return []; },
      async failedLog() { return ''; },
      async merge() {},
      async openPull() { return { number: 1 }; },
      async createIssue(input) {
        const number = nextNumber++;
        const row = { number, title: input.title, body: input.body, labels: [...input.labels], state: 'open' };
        issues.push(row);
        created.push(row);
        return { number };
      },
      async diff() { return ''; },
    },
  };
}

test('split and promote directives parse and execute with guards and wake cap', async () => {
  const parsed = parseSupervisorDirectives([
    '```roundtable-directives',
    JSON.stringify({
      actions: [
        {
          type: 'split',
          issue: 864,
          children: [
            { title: 'Child 1', body: 'Do A', files: ['runtime/a.ts'], acceptance: 'test A passes' },
            { title: 'Child 2', body: 'Do B', files: ['runtime/b.ts'], acceptance: 'test B passes' },
          ],
        },
        { type: 'promote', issue: 842 },
        { type: 'promote', issue: 843 },
        { type: 'split', issue: 0, children: [{ title: 'bad', body: 'x' }] },
        { type: 'promote', issue: -1 },
      ],
    }),
    '```',
  ].join('\n'));
  assert.equal(parsed.length, 3);
  assert.equal(parsed[0].type, 'split');
  assert.equal(parsed[1].type, 'promote');
  assert.equal(parsed[2].type, 'promote');

  const home = mkdtempSync(join(tmpdir(), 'rt-sup-source-'));
  try {
    await addProject(home, { slug: 'acme__widget', owner: 'acme', repo: 'widget', checkout: home });
    const mock = fakeForge([
      { number: 864, title: 'Parent req', body: 'Big req', labels: ['rt:requirement'], state: 'open' },
      { number: 842, title: 'Feature A', body: 'Concrete', labels: ['enhancement'], state: 'open' },
      { number: 843, title: 'Feature B', body: 'Concrete', labels: ['enhancement'], state: 'open' },
      { number: 850, title: 'Held', body: 'Hold', labels: ['rt:hold'], state: 'open' },
      { number: 851, title: 'Deferred', body: 'Later', labels: ['rt:deferred'], state: 'open' },
      { number: 852, title: 'Blocked', body: 'Wait', labels: ['rt:blocked'], state: 'open' },
      { number: 853, title: 'Has PR', body: 'In flight', labels: [], state: 'open' },
    ], {
      'rt/853': { number: 99, branch: 'rt/853', headSha: 'deadbeef', merged: false, body: '' },
    });

    // Split #864 (2 children) + promote #842 (3rd new rt:go) hits cap=3; #843 is capped out.
    await executeSupervisorActions(parsed, { home, openForge: async () => mock.forge });
    assert.equal(mock.created.length, 2);
    assert.match(mock.created[0].body, /Parent: #864/);
    assert.match(mock.created[0].body, /Files: runtime\/a\.ts/);
    assert.match(mock.created[0].body, /Acceptance: test A passes/);
    assert.deepEqual(mock.created[0].labels, ['ss:go']);
    const parent = mock.issues.find((row) => row.number === 864);
    assert.equal(parent.labels.includes('ss:hold'), true);
    assert.equal(mock.issues.find((row) => row.number === 842).labels.includes('ss:go'), true);
    assert.equal(mock.issues.find((row) => row.number === 843).labels.includes('ss:go'), false);

    // Guards: skip held/deferred/blocked/open-PR for promote; hold does not block split of parent.
    await executeSupervisorActions([
      { type: 'promote', issue: 850 },
      { type: 'promote', issue: 851 },
      { type: 'promote', issue: 852 },
      { type: 'promote', issue: 853 },
    ], { home, openForge: async () => mock.forge });
    for (const num of [850, 851, 852, 853]) {
      assert.equal(mock.issues.find((row) => row.number === num).labels.includes('ss:go'), false);
    }

    await executeSupervisorActions([
      { type: 'split', issue: 850, children: [{ title: 'From held parent', body: 'Details', files: ['runtime/c.ts'] }] },
    ], { home, openForge: async () => mock.forge });
    assert.equal(mock.created.length, 3);
    assert.match(mock.created[2].body, /Parent: #850/);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('wake prompt reports empty queue and lists candidate open issues', async () => {
  const home = mkdtempSync(join(tmpdir(), 'rt-sup-emptyq-'));
  try {
    await addProject(home, { slug: 'acme__widget', owner: 'acme', repo: 'widget', checkout: home });
    const mock = fakeForge([
      { number: 864, title: 'Supervisor self-sourcing', body: 'Req', labels: ['rt:requirement'], state: 'open' },
      { number: 842, title: 'Add D17 metric', body: 'Feature', labels: ['enhancement'], state: 'open' },
      { number: 850, title: 'Deferred item', body: 'Later', labels: ['rt:deferred'], state: 'open' },
      { number: 851, title: 'Held item', body: 'Hold', labels: ['rt:hold'], state: 'open' },
    ]);
    const harness = binding(() => fence([{ type: 'promote', issue: 842 }]));
    await deliverSupervisorWake({
      home,
      events: [{ id: 'tick:1', kind: 'tick', body: {} }],
      status: 'acme/widget\nlane 1  idle',
      deps: { binding: harness.binding, openForge: async () => mock.forge },
    });
    const prompt = harness.calls[0].prompt;
    assert.match(prompt, /queue is empty/i);
    assert.match(prompt, /#864 \[rt:requirement\] Supervisor self-sourcing/);
    assert.match(prompt, /#842 \[enhancement\] Add D17 metric/);
    assert.doesNotMatch(prompt, /#850/);
    assert.doesNotMatch(prompt, /#851/);
    assert.equal(mock.issues.find((row) => row.number === 842).labels.includes('ss:go'), true);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('remember directive persists memory.md and injects it into buildSupervisorPrompt', async () => {
  const parsed = parseSupervisorDirectives([
    '```roundtable-directives',
    JSON.stringify({
      actions: [
        { type: 'remember', note: 'Owner prefers concise status updates.' },
        { type: 'remember', note: '   ' },
        { type: 'remember' },
      ],
    }),
    '```',
  ].join('\n'));
  assert.deepEqual(parsed, [{ type: 'remember', note: 'Owner prefers concise status updates.' }]);

  const withoutMemory = buildSupervisorPrompt({
    role: 'Role text',
    status: 'idle',
    memory: '   ',
    events: [],
    pending: [],
    transcript: [],
    mode: 'wake',
  });
  assert.match(withoutMemory, /Persistent memory \(0\/6000 chars\):\n\(none\)/);

  const withMemory = buildSupervisorPrompt({
    role: 'Role text',
    status: 'idle',
    memory: '- [2026-12-09] Owner prefers concise status updates.',
    events: [],
    pending: [],
    transcript: [],
    mode: 'wake',
  });
  assert.match(withMemory, /Persistent memory \(52\/6000 chars\):\n- \[2026-12-09\] Owner prefers concise status updates\./);

  const home = mkdtempSync(join(tmpdir(), 'rt-sup-mem-'));
  try {
    await addProject(home, { slug: 'acme__widget', owner: 'acme', repo: 'widget', checkout: home });
    const mock = fakeForge([]);
    const harness = binding((_req, callIndex) => {
      if (callIndex === 1) {
        return fence([
          { type: 'remember', note: 'Always hold releases on Fridays.' },
          { type: 'remember', note: 'Always hold releases on Fridays.' },
        ]);
      }
      if (callIndex === 2) {
        return fence([{ type: 'remember', note: 'Use squash merges for acme/widget.' }]);
      }
      return fence([{ type: 'hold' }]);
    });

    const chat = await runSupervisorChat({
      home,
      message: 'Remember not to release on Fridays.',
      deps: {
        binding: harness.binding,
        openForge: async () => mock.forge,
        now: () => new Date(2026, 11, 9, 12, 0, 0).getTime(),
      },
    });
    assert.deepEqual(chat.actions, [
      { type: 'remember', note: 'Always hold releases on Fridays.' },
      { type: 'remember', note: 'Always hold releases on Fridays.' },
    ]);

    const memPath = supervisorMemoryPath(home);
    const firstContent = readFileSync(memPath, 'utf8');
    assert.match(firstContent, /- \[2026-12-09\] Always hold releases on Fridays\./);
    assert.equal(firstContent.match(/Always hold releases on Fridays\./g)?.length, 1);

    await deliverSupervisorWake({
      home,
      events: [{ id: 'tick:1', kind: 'tick', body: {} }],
      status: 'acme/widget\nlane 1  idle',
      deps: {
        binding: harness.binding,
        openForge: async () => mock.forge,
        now: () => new Date(2026, 11, 10, 12, 0, 0).getTime(),
      },
    });
    assert.match(harness.calls[1].prompt, /Persistent memory \(\d+\/6000 chars\):/);
    assert.match(harness.calls[1].prompt, /Always hold releases on Fridays\./);

    const updatedMemory = await readSupervisorMemory(home);
    assert.match(updatedMemory, /- \[2026-12-09\] Always hold releases on Fridays\./);
    assert.match(updatedMemory, /- \[2026-12-10\] Use squash merges for acme\/widget\./);

    await deliverSupervisorWake({
      home,
      events: [{ id: 'tick:2', kind: 'tick', body: {} }],
      status: 'acme/widget\nlane 1  idle',
      deps: { binding: harness.binding, openForge: async () => mock.forge },
    });
    assert.match(harness.calls[2].prompt, /Use squash merges for acme\/widget\./);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('unblock directive and rendered role prompt document self-unblock authority', async () => {
  assert.doesNotMatch(DIRECTIVES.unblock.summary, /resume lane with owner or owner-proxy reply/i);
  assert.match(DIRECTIVES.unblock.summary, /"by":"self"/);
  assert.match(DIRECTIVES.unblock.summary, /retry\/rerun/i);
  assert.match(DIRECTIVES.unblock.summary, /else owner/i);
  assert.ok(DIRECTIVES.unblock.summary.length <= 60);

  const rendered = await loadSupervisorRolePrompt();
  assert.match(rendered, /"type":"unblock".*"by":"self\|owner"/);
  assert.match(rendered, /Unblocking:/);
  assert.match(rendered, /recoverable block.*logs, PR, or CI.*retry or rerun.*"by":"self"/i);
  assert.match(rendered, /Wait for the owner only for irreversible or owner-reserved decisions/i);
  assert.doesNotMatch(rendered, /resume lane with owner or owner-proxy reply/i);

  assert.deepEqual(
    parseSupervisorDirectives(fence([{ type: 'unblock', issue: 42, reply: 'retrying after transient CI failure', by: 'self' }])),
    [{ type: 'unblock', issue: 42, reply: 'retrying after transient CI failure', by: 'self' }],
  );
});

test('supervisor-control recognizes both ss:* and rt:* labels and writes ss:* labels', async () => {
  const home = mkdtempSync(join(tmpdir(), 'rt-sup-dual-labels-'));
  try {
    await addProject(home, { slug: 'acme__widget', owner: 'acme', repo: 'widget', checkout: home });
    const mock = fakeForge([
      { number: 1, title: 'SS blocked', body: 'x', labels: ['ss:blocked'], state: 'open' },
      { number: 2, title: 'RT blocked', body: 'x', labels: ['rt:blocked'], state: 'open' },
      { number: 3, title: 'SS deferred', body: 'x', labels: ['ss:deferred'], state: 'open' },
      { number: 4, title: 'SS go parent', body: 'x', labels: ['ss:go'], state: 'open' },
    ]);

    await executeSupervisorActions([
      { type: 'unblock', issue: 1, reply: 'go 1', by: 'owner' },
      { type: 'unblock', issue: 2, reply: 'go 2', by: 'owner' },
      { type: 'promote', issue: 3 },
      { type: 'split', issue: 4, children: [{ title: 'Child', body: 'Work', files: ['runtime/a.ts'] }] },
    ], { home, openForge: async () => mock.forge });

    assert.deepEqual(mock.issues.find((i) => i.number === 1).labels, ['ss:go']);
    assert.deepEqual(mock.issues.find((i) => i.number === 2).labels, ['ss:go']);
    assert.deepEqual(mock.issues.find((i) => i.number === 3).labels, ['ss:deferred']);
    assert.deepEqual(mock.issues.find((i) => i.number === 4).labels, ['ss:hold']);
    assert.deepEqual(mock.created[0].labels, ['ss:go']);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('mirrorBlock and mirrorUnblock emit ss:blocked and ss:go while cleaning up legacy rt:* labels', async () => {
  const home = mkdtempSync(join(tmpdir(), 'rt-sup-mirror-ss-'));
  try {
    await addProject(home, { slug: 'acme__widget', owner: 'acme', repo: 'widget', checkout: home });
    const mock = fakeForge([
      { number: 901, title: 'Legacy active', body: 'Work', labels: ['rt:go', 'rt:wip'], state: 'open' },
      { number: 902, title: 'Legacy blocked', body: 'Stuck', labels: ['rt:blocked', 'rt:ask'], state: 'open' },
    ]);

    await executeSupervisorActions(
      [
        { type: 'block', issue: 901, reply: 'needs input', by: 'self' },
        { type: 'unblock', issue: 902, reply: 'retry now', by: 'owner' },
      ],
      { home, openForge: async () => mock.forge },
    );

    const blocked = mock.issues.find((row) => row.number === 901);
    assert.deepEqual(blocked.labels, ['ss:blocked']);
    const unblocked = mock.issues.find((row) => row.number === 902);
    assert.deepEqual(unblocked.labels, ['ss:go']);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('buildSupervisorPrompt handles unsafe event bodies and sanitizes metadata', () => {
  const circular = { name: 'loop' };
  circular.self = circular;
  const prompt = buildSupervisorPrompt({
    role: 'Role text',
    status: 'idle',
    activeLanes: [
      { repo: 'acme/widget', laneId: 'lane-1', issue: 10, pr: 0 },
      { repo: 'acme/widget', laneId: 'lane-2', issue: 11, pr: -5 },
      { repo: 'acme/widget', laneId: 'lane-3', issue: 12, pr: 1.5 },
      { repo: 'acme/widget', laneId: 'lane-4', issue: 13, pr: Number.NaN },
      { repo: 'acme/widget', laneId: 'lane-5', issue: 14, pr: 42 },
    ],
    events: [
      { id: 'ev1', kind: 'tick', body: undefined },
      { id: 'ev2', kind: 'loop', body: circular },
      { id: 'ev3', kind: 'big', body: { count: 123n } },
    ],
    pending: [
      {
        id: 'n1',
        kind: 'block',
        issue: 20,
        channel: '   ',
        sender: '\t\n',
        reason: 'line one\nline two\n\tline three',
      },
      {
        id: 'n2',
        kind: 'ask',
        issue: 21,
        channel: ' slack ',
        sender: ' alice ',
        title: 'first\nsecond',
      },
      {
        id: 'm1',
        kind: 'message',
        issue: 0,
        channel: '   ',
        sender: '   ',
        reason: 'hello from default',
      },
      {
        id: 'm2',
        kind: 'message',
        issue: 1.5,
        channel: ' telegram ',
        sender: ' bob ',
        reason: 'fractional issue ignored',
      },
      {
        id: 'm3',
        kind: 'message',
        issue: 99,
        channel: ' discord ',
        sender: '  ',
        reason: 'valid issue kept',
      },
    ],
    transcript: [],
    mode: 'wake',
  });

  // Safe event bodies
  assert.match(prompt, /^ev1 tick$/m);
  assert.match(prompt, /^ev2 loop \[object Object\]$/m);
  assert.match(prompt, /^ev3 big \[object Object\]$/m);

  // Active lane PR validation
  assert.doesNotMatch(prompt, /lane-1: #10.*pr=#/);
  assert.doesNotMatch(prompt, /lane-2: #11.*pr=#/);
  assert.doesNotMatch(prompt, /lane-3: #12.*pr=#/);
  assert.doesNotMatch(prompt, /lane-4: #13.*pr=#/);
  assert.match(prompt, /lane-5: #14 \| pr=#42/);

  // Notice source trimming and single-line sanitization
  assert.match(prompt, /^n1 block #20 line one line two line three \| next:/m);
  assert.match(prompt, /^n2 ask \[slack:alice\] #21 first second \| next:/m);

  // Inbound message source trimming and issue validation
  assert.match(prompt, /^m1 \[default\] hello from default$/m);
  assert.match(prompt, /^m2 \[telegram:bob\] fractional issue ignored$/m);
  assert.match(prompt, /^m3 \[discord\] \(#99\) valid issue kept$/m);
});

test('deliverSupervisorWake guards invalid now() timestamps and throwing onNote', async () => {
  for (const badNow of [() => Number.NaN, () => Number.POSITIVE_INFINITY, () => 1e20]) {
    const home = mkdtempSync(join(tmpdir(), 'rt-sup-badnow-'));
    try {
      await addProject(home, { slug: 'acme__widget', owner: 'acme', repo: 'widget', checkout: home });
      const mock = fakeForge([]);
      const inbox = openSupervisorInbox(home, { now: () => 1_700_000_000_000 });
      inbox.enqueue({
        kind: 'message',
        slug: 'acme__widget',
        issue: 0,
        title: 'hi',
        reason: 'ping',
        channel: 'slack',
        sender: 'alice',
      });

      const primary = {
        name: 'primary-fail',
        supportsJsonSchema: false,
        async run() { throw new Error('unused'); },
        async runSession(request) {
          return {
            ok: false,
            sessionId: request.sessionId,
            error: 'rate limit 429',
            retryable: true,
            timedOut: false,
            tokens: tokens(),
          };
        },
      };
      const fallback = {
        name: 'fallback-ok',
        supportsJsonSchema: false,
        async run() { throw new Error('unused'); },
        async runSession(request) {
          return {
            ok: true,
            sessionId: request.sessionId,
            text: 'no directive here',
            retryable: false,
            timedOut: false,
            tokens: tokens(),
          };
        },
      };

      const wake = await deliverSupervisorWake({
        home,
        events: [{ id: 'tick:1', kind: 'tick', body: {} }],
        status: 'idle',
        deps: {
          now: badNow,
          onNote(line) {
            if (line.includes('no directive')) {
              throw new Error('onNote exploded');
            }
          },
          binding: {
            adapter: primary,
            model: 'primary-model',
            worktree: tmpdir(),
            fallbackChain: [{ harness: 'fallback-ok', model: 'fallback-model', adapter: fallback }],
          },
          openForge: async () => mock.forge,
        },
      });
      assert.deepEqual(wake, {});
      const switchLog = readFileSync(join(supervisorDir(home), 'fallback-switches.jsonl'), 'utf8').trim();
      const row = JSON.parse(switchLog);
      assert.equal(row.toHarness, 'fallback-ok');
      assert.equal(Number.isFinite(Date.parse(row.at)), true);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  }
});

test('deliverSupervisorWake ignores async rejected onNote on no-directive hold', async () => {
  const home = mkdtempSync(join(tmpdir(), 'rt-sup-onnote-reject-'));
  try {
    await addProject(home, { slug: 'acme__widget', owner: 'acme', repo: 'widget', checkout: home });
    const mock = fakeForge([]);
    const harness = binding(() => 'plain text without directives');
    const wake = await deliverSupervisorWake({
      home,
      events: [{ id: 'tick:1', kind: 'tick', body: {} }],
      status: 'idle',
      deps: {
        binding: harness.binding,
        openForge: async () => mock.forge,
        onNote: async (line) => {
          if (line.includes('no directive')) {
            throw new Error('async onNote failure');
          }
        },
      },
    });
    assert.deepEqual(wake, {});
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('formatChatResult guards invalid skip.issue and single-line sanitizes reasons', () => {
  const formatted = formatChatResult({
    sessionId: 'sess-1',
    resumed: true,
    turnCount: 2,
    text: 'done',
    pending: [
      { id: 'p1', kind: 'block', issue: 5, reason: 'bad\nmulti\nline' },
      { id: 'p2', kind: 'ask', issue: 6, title: 'title\none\ntwo' },
    ],
    actions: [
      { type: 'promote', issue: 0 },
      { type: 'promote', issue: -2 },
      { type: 'promote', issue: 1.5 },
      { type: 'promote', issue: 42 },
      { type: 'advance' },
    ],
    wake: {
      skippedActions: [
        { type: 'promote', issue: 0, reason: 'zero\nissue' },
        { type: 'promote', issue: -2, reason: 'neg\nissue' },
        { type: 'promote', issue: 1.5, reason: 'float\nissue' },
        { type: 'promote', issue: 42, reason: 'valid\nissue' },
        { type: 'advance', reason: 'no\nissue' },
      ],
    },
  });

  assert.match(formatted, /^  block #5 bad multi line$/m);
  assert.match(formatted, /^  ask #6 title one two$/m);
  assert.match(formatted, /^skipped promote: zero issue$/m);
  assert.match(formatted, /^skipped promote: neg issue$/m);
  assert.match(formatted, /^skipped promote: float issue$/m);
  assert.match(formatted, /^skipped promote #42: valid issue$/m);
  assert.match(formatted, /^skipped advance: no issue$/m);
});
