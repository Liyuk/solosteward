import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { supervisorDir } from '../../runtime/registry.ts';
import {
  buildSupervisorPrompt,
  compactionContextFromSnapshot,
  deliverSupervisorWake,
  finishTurn,
  formatChatResult,
  recordSupervisorFallbackSwitch,
  runSupervisorChat,
  sendTurnWithFallback,
} from '../../runtime/supervisor-control/wake.ts';

const BAD_HOMES = [undefined, null, '', '   ', 'bad\0home', '\0', Symbol('home'), Object.create(null), 1, true, ['/tmp']];
const NON_OBJECTS = [null, undefined, 'wake', 1, true, Symbol('value'), false];

function tokens() {
  return { input: 1, output: 1, thinking: 0, cacheRead: 0, total: 2 };
}

function throwingGetter(message = 'getter') {
  const record = {};
  for (const key of ['openIssues', 'closedIssues', 'activePrs', 'activeLanes', 'openBlockers', 'closedIssueTitles', 'events', 'pending', 'transcript', 'role', 'now', 'onNote', 'fallbackChain', 'outcome', 'session', 'text', 'actions', 'children', 'enqueue']) {
    Object.defineProperty(record, key, { get() { throw new TypeError(message); } });
  }
  return record;
}

async function withHome(fn) {
  const home = await mkdtemp(join(tmpdir(), 'ss-wake-'));
  try {
    await fn(home);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
}

async function rejectsError(fn, pattern) {
  await assert.rejects(fn, (err) => {
    assert.ok(err instanceof Error, `expected Error, got ${err && err.constructor && err.constructor.name}`);
    assert.equal(err instanceof TypeError, false, err && err.message);
    assert.equal(err instanceof RangeError, false, err && err.message);
    if (pattern) assert.match(err.message, pattern);
    return true;
  });
}

function holdText() {
  return 'Holding.\n```solosteward-directives\n{"actions":[{"type":"hold"}]}\n```';
}

function adapter(name, runSession) {
  return {
    name,
    supportsJsonSchema: false,
    async run() { throw new Error('lane harness should not run'); },
    runSession,
  };
}

test('compactionContextFromSnapshot guards nullish, non-object, null-prototype, and hostile collections', () => {
  for (const snapshot of [...NON_OBJECTS, [], throwingGetter('snapshot')]) {
    const ctx = compactionContextFromSnapshot(snapshot);
    assert.equal(ctx.openIssues.size, 0);
    assert.equal(ctx.closedIssues.size, 0);
    assert.equal(ctx.activeIssues.size, 0);
    assert.equal(ctx.activePrs.size, 0);
    assert.equal(ctx.openBlockerIssues.size, 0);
    assert.equal(ctx.allProjectsListed, false);
    assert.deepEqual(ctx.closedIssueTitles, {});
  }

  const empty = compactionContextFromSnapshot(Object.create(null));
  assert.equal(empty.activeIssues.size, 0);
  assert.deepEqual(empty.closedIssueTitles, {});

  const proto = { 1: 'inherited title' };
  const titles = Object.create(proto);
  titles[2] = 'own title';
  titles[3] = Symbol('title');
  titles.nope = 'not a number';
  const listed = Object.create(null);
  listed.openIssues = [1, '2', null, Number.NaN, Number.POSITIVE_INFINITY, 4];
  listed.closedIssues = new Set([8, Symbol('closed')]);
  listed.activePrs = '12';
  listed.activeLanes = [
    null,
    1,
    Symbol('lane'),
    Object.create(null),
    { issue: '9' },
    { issue: 9 },
    throwingGetter('lane'),
  ];
  listed.openBlockers = { length: 1, 0: { issue: 5 } };
  listed.closedIssueTitles = titles;
  listed.allProjectsListed = 1;
  const ctx = compactionContextFromSnapshot(listed);
  assert.deepEqual([...ctx.openIssues].sort((a, b) => a - b), [1, 4]);
  assert.deepEqual([...ctx.closedIssues], [8]);
  assert.deepEqual([...ctx.activeIssues], [9]);
  assert.equal(ctx.activePrs.size, 0);
  assert.equal(ctx.openBlockerIssues.size, 0);
  assert.equal(ctx.allProjectsListed, false);
  assert.equal(ctx.closedIssueTitles[1], undefined);
  assert.equal(ctx.closedIssueTitles[2], 'own title');
  assert.equal(ctx.closedIssueTitles[3], undefined);

  const valid = compactionContextFromSnapshot({
    activeLanes: [{ issue: 9, repo: 'acme/widget', laneId: '1', files: [] }],
    openIssues: [1, 2],
    closedIssues: [3],
    closedIssueTitles: { 3: 'Done' },
    activePrs: [4],
    openBlockers: [{ issue: 5 }],
    allProjectsListed: true,
  });
  assert.deepEqual([...valid.openIssues], [1, 2]);
  assert.deepEqual([...valid.closedIssues], [3]);
  assert.deepEqual([...valid.activeIssues], [9]);
  assert.deepEqual([...valid.activePrs], [4]);
  assert.deepEqual([...valid.openBlockerIssues], [5]);
  assert.equal(valid.closedIssueTitles[3], 'Done');
  assert.equal(valid.allProjectsListed, true);
});

test('buildSupervisorPrompt guards malformed fields, events, notices, lanes, and transcript entries', () => {
  for (const input of [...NON_OBJECTS, throwingGetter('prompt')]) {
    const prompt = buildSupervisorPrompt(input);
    assert.equal(typeof prompt, 'string');
    assert.match(prompt, /Lane status:/);
    assert.match(prompt, /Events this wake:\n\(none\)/);
    assert.match(prompt, /Pending blocks and asks:\n\(none\)/);
    assert.doesNotMatch(prompt, /TypeError|RangeError/);
  }

  const nullProto = Object.create(null);
  nullProto.role = 'Role';
  nullProto.status = 'idle';
  nullProto.mode = 'wake';
  nullProto.events = [];
  nullProto.pending = [];
  nullProto.transcript = [];
  assert.match(buildSupervisorPrompt(nullProto), /^Role\n\nMode: wake/m);

  const circular = { name: 'loop' };
  circular.self = circular;
  const ask = Object.create(null);
  ask.question = Symbol('ship');
  ask.defaultOption = Symbol('yes');
  const lane = Object.create(null);
  lane.repo = Symbol('repo');
  lane.laneId = 'lane';
  lane.issue = Symbol('issue');
  const prompt = buildSupervisorPrompt({
    role: Symbol('role'),
    status: Object.create(null),
    queueStatus: Symbol('queue'),
    memory: Symbol('memory'),
    memoryFeedback: Object.create(null),
    ownerMessage: Symbol('owner'),
    mode: Symbol('mode'),
    memoryReview: Symbol('review'),
    events: [
      null,
      'event',
      Symbol('event'),
      { id: 'ev-circ', kind: 'loop', body: circular },
      { id: 'ev-big', kind: 'big', body: { count: 123n } },
      { id: 'ev-sym', kind: 'sym', body: Symbol('body') },
      { id: Symbol('id'), kind: Object.create(null), body: 1n },
    ],
    pending: [
      null,
      1,
      Symbol('notice'),
      Object.create(null),
      { id: 'n1', kind: 'ask', issue: Symbol('issue'), channel: Symbol('slack'), sender: Object.create(null), ask: Symbol('ask'), reason: Symbol('why') },
      { id: 'n2', kind: 'block', issue: 4, ask },
      { id: 'm1', kind: 'message', issue: Symbol('issue'), channel: 12, sender: Symbol('bob'), reason: Object.create(null) },
    ],
    activeLanes: Symbol('lanes'),
    transcript: Symbol('transcript'),
  });
  assert.match(prompt, /ev-circ loop \[object Object\]/);
  assert.match(prompt, /ev-big big \[object Object\]/);
  assert.match(prompt, /ev-sym sym$/m);
  assert.match(prompt, /Owner message:\n\(none\)/);
  assert.doesNotMatch(prompt, /Queue status:/);
  assert.doesNotMatch(prompt, /TypeError/);

  const hostileLanes = buildSupervisorPrompt({
    role: 'Role',
    status: 'idle',
    mode: 'wake',
    events: 'not-an-array',
    pending: { length: 1, 0: { id: 'n', kind: 'ask' } },
    transcript: [Symbol('line'), Object.create(null), 4, 'owner: hi'],
    activeLanes: [null, Symbol('lane'), lane, { repo: 'acme/widget', laneId: '1', issue: 9, title: 'Keep', files: [] }],
  });
  assert.match(hostileLanes, /Events this wake:\n\(none\)/);
  assert.match(hostileLanes, /Pending blocks and asks:\n\(none\)/);
  assert.match(hostileLanes, /owner: hi/);
  assert.match(hostileLanes, /acme\/widget 1: #9 Keep/);
  assert.doesNotMatch(hostileLanes, /Symbol\(line\)/);
});

test('buildSupervisorPrompt preserves valid wake prompt formatting', () => {
  const prompt = buildSupervisorPrompt({
    role: ' Role ',
    status: ' idle ',
    queueStatus: ' q ',
    activeLanes: [{
      slug: 'acme__widget',
      repo: 'acme/widget',
      laneId: '1',
      issue: 202,
      title: 'Add metrics',
      files: [],
      stage: 'ci-wait',
      pr: 203,
      ciPhase: 'pending',
    }],
    memory: 'note',
    memoryFeedback: 'fb',
    memoryReview: true,
    events: [{ id: 'e1', kind: 'tick', body: { n: 1 } }],
    pending: [
      {
        id: 'n1',
        kind: 'ask',
        issue: 7,
        reason: 'why',
        channel: ' slack ',
        sender: 'ada',
        ask: { question: 'Ship?', defaultOption: 'yes' },
      },
      {
        id: 'm1',
        kind: 'message',
        issue: 8,
        reason: 'hello',
        channel: 'telegram',
        sender: 'bob',
      },
    ],
    transcript: ['owner: hi'],
    ownerMessage: ' go ',
    mode: 'owner',
  });
  assert.match(prompt, /^Role\n\nMode: owner\n\nLane status:\nidle/);
  assert.match(prompt, /acme\/widget 1: #202 Add metrics \| stage=ci-wait pr=#203 ci=pending \| next: wait for CI checks/);
  assert.match(prompt, /Queue status:\nq/);
  assert.match(prompt, /e1 tick \{"n":1\}/);
  assert.match(prompt, /n1 ask \[slack:ada\] #7 why question=Ship\? default=yes \| next: await owner reply \(default: yes\) or escalate/);
  assert.match(prompt, /m1 \[telegram:bob\] \(#8\) hello/);
  assert.match(prompt, /Persistent memory \(4\/6000 chars\):\nnote/);
  assert.match(prompt, /Memory review:/);
  assert.match(prompt, /Memory feedback:\nfb/);
  assert.match(prompt, /Owner message:\ngo/);
});

test('runSupervisorChat and deliverSupervisorWake reject malformed input, home, supervisor, and deps without TypeError', async () => {
  for (const input of NON_OBJECTS) {
    await rejectsError(() => runSupervisorChat(input), /input must be a plain object/);
    await rejectsError(() => deliverSupervisorWake(input), /input must be a plain object/);
  }
  await withHome(async (home) => {
    for (const badHome of BAD_HOMES) {
      await rejectsError(() => runSupervisorChat({ home: badHome }), /home must be a non-blank string without NUL bytes/);
      await rejectsError(() => deliverSupervisorWake({ home: badHome, events: [], status: 'idle' }), /home must be a non-blank string without NUL bytes/);
    }
    for (const supervisor of [Symbol('sup'), Object.create(null), 1, 'bad\0name', '', '   ', 'bad name']) {
      await rejectsError(
        () => runSupervisorChat({ home, supervisor }),
        /supervisor must be a string without NUL bytes|invalid supervisor name/,
      );
    }
    for (const deps of [1, 'deps', Symbol('deps'), [], true]) {
      await rejectsError(() => runSupervisorChat({ home, deps }), /deps must be a plain object/);
      await rejectsError(() => deliverSupervisorWake({ home, events: [], status: 'idle', deps }), /deps must be a plain object/);
    }
    const nullDeps = Object.create(null);
    nullDeps.home = home;
    await rejectsError(() => runSupervisorChat(nullDeps), /supervisor session harness is not configured|deps\.binding|supervise requires spawn/);
  });
});

test('runSupervisorChat and deliverSupervisorWake tolerate hostile now, onNote, turn payloads, and fallback candidates', async () => {
  await withHome(async (home) => {
    const calls = [];
    const binding = {
      adapter: adapter('primary', async () => {
        calls.push('primary');
        return { ok: false, sessionId: null, text: '', retryable: true, timedOut: false, tokens: tokens(), error: '429 rate limit' };
      }),
      model: 'primary-model',
      worktree: home,
      fallbackChain: [
        null,
        'bad',
        Symbol('candidate'),
        { harness: Symbol('h'), model: 'm', adapter: {} },
        { harness: '', model: 'm', adapter: { runSession() {} } },
        { harness: 'bad\0', model: 'm', adapter: { async runSession() { return { ok: true, text: 'no', sessionId: 'x', retryable: false, timedOut: false, tokens: tokens() }; } } },
        {
          harness: 'fallback',
          model: 'fb-model',
          adapter: adapter('fallback', async (request) => {
            calls.push('fallback');
            return {
              ok: true,
              sessionId: request.sessionId,
              text: holdText(),
              retryable: false,
              timedOut: false,
              tokens: tokens(),
            };
          }),
        },
      ],
    };
    const notes = [];
    const wake = await deliverSupervisorWake({
      home,
      events: [{ id: 'tick', kind: 'tick', body: { n: 1n } }, null],
      status: Symbol('status'),
      queueStatus: Object.create(null),
      deps: {
        binding,
        now() { throw new RangeError('clock'); },
        onNote() { throw new TypeError('note'); },
      },
    });
    assert.deepEqual(wake, {});
    assert.deepEqual(calls, ['primary', 'fallback']);
    assert.equal(notes.length, 0);

    const symbolTurn = await runSupervisorChat({
      home,
      message: 'status?',
      deps: {
        binding: {
          adapter: adapter('fake', async (request) => ({
            ok: true,
            sessionId: request.sessionId,
            text: Symbol('text'),
            retryable: false,
            timedOut: false,
            tokens: tokens(),
          })),
          model: 'fake-model',
          worktree: home,
        },
        now: () => Number.POSITIVE_INFINITY,
        onNote: Symbol('note'),
      },
    });
    assert.equal(symbolTurn.text, '');
    assert.equal(typeof symbolTurn.sessionId, 'string');

    await rejectsError(
      () => runSupervisorChat({
        home,
        message: 'fail',
        deps: {
          binding: {
            adapter: adapter('fake', async () => null),
            model: 'fake-model',
            worktree: home,
          },
          now: () => Number.NaN,
          onNote: Object.create(null),
        },
      }),
      /./,
    );

    await rejectsError(
      () => deliverSupervisorWake({
        home,
        events: [],
        status: 'idle',
        deps: {
          binding: {
            adapter: adapter('fake', async () => ({
              ok: false,
              error: Symbol('boom'),
              retryable: false,
              timedOut: false,
              tokens: tokens(),
            })),
            model: 'fake-model',
            worktree: home,
            fallbackChain: [null, { harness: 'x', model: 'y' }],
          },
          now: () => 1e20,
          onNote() { throw new RangeError('unused'); },
        },
      }),
      /supervisor turn failed|Cannot|Symbol/,
    );
  });
});

test('sendTurnWithFallback, recordSupervisorFallbackSwitch, and finishTurn guard malformed payloads', async () => {
  await withHome(async (home) => {
    const missing = await sendTurnWithFallback(null);
    assert.equal(missing.outcome.ok, false);
    const symbolPrompt = await sendTurnWithFallback({
      home: Symbol('home'),
      supervisor: Object.create(null),
      binding: Object.create(null),
      runner: { async sendTurn() { return null; } },
      prompt: Symbol('prompt'),
      deps: Symbol('deps'),
      now() { throw new RangeError('now'); },
    });
    assert.equal(symbolPrompt.outcome.ok, false);

    const switched = [];
    const turn = await sendTurnWithFallback({
      home,
      binding: {
        adapter: { name: Symbol('primary'), runSession() {} },
        model: Object.create(null),
        worktree: home,
        fallbackChain: [
          null,
          { harness: 'fallback', model: 'fb', adapter: adapter('fallback', async () => ({ ok: true, sessionId: 'fb', text: 'ok', retryable: false, timedOut: false, tokens: tokens() })) },
        ],
      },
      runner: {
        async sendTurn() {
          return { outcome: { ok: false, error: '429 rate limit', retryable: true }, session: { sessionId: 's', turnCount: 1 } };
        },
      },
      prompt: 'go',
      deps: { onNote() { throw new TypeError('switch note'); } },
      now: () => Number.NaN,
    });
    assert.equal(turn.outcome.ok, true);
    assert.equal(turn.outcome.text, 'ok');
    assert.equal(switched.length, 0);
    const journal = await readFile(join(supervisorDir(home), 'fallback-switches.jsonl'), 'utf8');
    assert.match(journal, /fallback/);
    assert.equal(Number.isFinite(Date.parse(JSON.parse(journal.trim()).at)), true);

    await recordSupervisorFallbackSwitch(null);
    await recordSupervisorFallbackSwitch({
      home: Symbol('home'),
      supervisor: 'bad\0',
      fromHarness: Symbol('a'),
      fromModel: Object.create(null),
      toHarness: 1n,
      toModel: undefined,
      reason: Symbol('why'),
      now: () => Number.POSITIVE_INFINITY,
      onNote() { throw new TypeError('note'); },
    });
    await recordSupervisorFallbackSwitch({
      home,
      fromHarness: 'agy',
      fromModel: 'm1',
      toHarness: 'command',
      toModel: 'm2',
      reason: '429',
      now: () => 1_700_000_000_000,
    });
    const rows = (await readFile(join(supervisorDir(home), 'fallback-switches.jsonl'), 'utf8')).trim().split('\n').map((line) => JSON.parse(line));
    assert.equal(rows.at(-1).fromHarness, 'agy');
    assert.equal(rows.at(-1).toModel, 'm2');
    assert.equal(rows.at(-1).at, new Date(1_700_000_000_000).toISOString());

    await rejectsError(() => finishTurn(null, { outcome: { ok: true, text: 'x' }, session: { sessionId: 's', turnCount: 1 } }, {}, 'owner'), /home must be a non-blank string without NUL bytes/);
    await rejectsError(() => finishTurn(home, null, Symbol('deps'), 'wake'), /supervisor turn failed/);
    await rejectsError(
      () => finishTurn(home, { outcome: { ok: false, error: Symbol('e') }, session: null }, { now() { throw new RangeError('now'); }, onNote: Symbol('note') }, 'owner'),
      /supervisor turn failed/,
    );
    const finished = await finishTurn(
      home,
      { outcome: { ok: true, text: Symbol('t') }, session: Object.create(null), resumed: Symbol('no') },
      { supervisor: undefined, now() { throw new TypeError('now'); }, onNote() { throw new TypeError('note'); }, outbox: Object.create(null) },
      Symbol('mode'),
    );
    assert.equal(finished.text, '');
    assert.equal(finished.sessionId, '');
    assert.equal(finished.turnCount, 0);
    assert.deepEqual(finished.actions, []);
  });
});

test('formatChatResult guards nullish results, symbol text, and malformed actions', () => {
  for (const result of [...NON_OBJECTS, throwingGetter('result')]) {
    const formatted = formatChatResult(result);
    assert.equal(typeof formatted, 'string');
    assert.match(formatted, /^session /);
    assert.match(formatted, /\n$/);
  }

  const nullProto = Object.create(null);
  nullProto.sessionId = Symbol('sess');
  nullProto.resumed = Object.create(null);
  nullProto.turnCount = Symbol('turns');
  nullProto.text = Symbol('text');
  nullProto.pending = Symbol('pending');
  nullProto.actions = [
    null,
    1,
    Symbol('action'),
    Object.create(null),
    { type: 'split', issue: Symbol('issue'), children: Symbol('kids') },
    { type: 'split', issue: 3, children: null },
    { type: 'create', title: Symbol('title') },
    { type: 'hold' },
  ];
  nullProto.wake = Object.create(null);
  nullProto.wake.skippedActions = Symbol('skips');
  const formatted = formatChatResult(nullProto);
  assert.match(formatted, /Symbol\(sess\)/);
  assert.match(formatted, /applied split #Symbol\(issue\) \(0 children\)/);
  assert.match(formatted, /applied split #3 \(0 children\)/);
  assert.match(formatted, /applied hold/);
  assert.doesNotMatch(formatted, /^---$/m);

  const valid = formatChatResult({
    sessionId: 'sess-1',
    resumed: false,
    turnCount: 1,
    text: 'done\n',
    pending: [{ id: 'p1', kind: 'block', issue: 5, reason: 'bad\nline' }],
    actions: [
      { type: 'split', issue: 10, children: [{ title: 'a' }, { title: 'b' }] },
      { type: 'upgrade', sha: 'abc' },
      { type: 'restart' },
    ],
    wake: {},
  });
  assert.match(valid, /^session sess-1\nresumed false\nturns 1\n/);
  assert.match(valid, /^  block #5 bad line$/m);
  assert.match(valid, /^applied split #10 \(2 children\)$/m);
  assert.match(valid, /^applied upgrade abc$/m);
  assert.match(valid, /^applied restart$/m);
});
