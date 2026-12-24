import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { adoptOrphans, applyQuota, assign, block, claimFree, release, resolveCycleInbox } from '../../runtime/lanes/claim.ts';

const NON_OBJECTS = [null, undefined, 'lane', 1, true, false, Symbol('value')];
const BAD_ISSUES = [undefined, null, 0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, Number.MAX_SAFE_INTEGER + 1, '7', true, Symbol('issue'), Object.create(null)];
const BAD_STRINGS = [undefined, null, '', '   ', 'bad\0', '\0', Symbol('text'), 1, true, Object.create(null)];

function makeLane(overrides = {}) {
  return {
    id: 0,
    issue: 42,
    title: 'Test issue',
    stage: 'implement',
    fixRound: 1,
    failedRounds: 0,
    startedAt: '2026-01-01T00:00:00.000Z',
    lastLog: '',
    alive: true,
    pr: null,
    head: null,
    reviewedHead: null,
    writerRunId: null,
    reviewRunId: null,
    tokens: [],
    ciReruns: 0,
    ciRerunHead: null,
    ...overrides,
  };
}

function makeForge(overrides = {}) {
  const calls = { added: [], removed: [], comments: [] };
  const forge = {
    async listIssues() { return []; },
    async addLabels(issue, labels) { calls.added.push({ issue, labels }); },
    async removeLabels(issue, labels) { calls.removed.push({ issue, labels }); },
    async comment(issue, body) { calls.comments.push({ issue, body }); },
    async listComments() { return []; },
    async closeIssue() {},
    async findPull() { return null; },
    async openPull() { return { number: 1 }; },
    async checks() { return []; },
    async failedLog() { return ''; },
    async merge() {},
    async defaultBranch() { return 'main'; },
    async defaultHead() { return 'abc123'; },
    async createIssue() { return { number: 1 }; },
    async diff() { return ''; },
    ...overrides,
  };
  return { forge, calls };
}

function makeState(lanes) {
  return {
    lanes,
    pauseReason: null,
    pauseUntil: null,
    usageCache: null,
    usageCheckedAt: null,
  };
}

function makeQuotaDeps(state, createHarnessImpl) {
  return {
    config: {
      roles: { implementer: { backend: 'mock', model: 'mock-1' } },
      sensitivePaths: [],
      quotaFiveHourMin: 10,
      quotaWeeklyMin: 10,
    },
    forge: makeForge().forge,
    git: {},
    spawn: async () => ({ code: 0, stdout: '', stderr: '' }),
    state,
    save: async () => {},
    createHarness: createHarnessImpl,
  };
}

test('block() does not throw RangeError for invalid or out-of-range now and resets the lane', async () => {
  const invalidValues = [NaN, Infinity, -Infinity, 8.64e15 + 1, -8.64e15 - 1];
  const stateDir = await mkdtemp(join(tmpdir(), 'ss-claim-block-'));
  try {
    for (let i = 0; i < invalidValues.length; i += 1) {
      const badNow = invalidValues[i];
      const issueNum = 42 + i;
      const { forge, calls } = makeForge();
      const lane = makeLane({ issue: issueNum, stage: 'implement' });
      const enqueued = [];
      const inbox = { enqueue: (item) => enqueued.push(item) };

      await block(forge, lane, 'stuck', inbox, 'owner/repo', badNow, stateDir);

      assert.equal(lane.issue, null);
      assert.equal(lane.stage, 'idle');
      assert.equal(calls.added.length, 1);
      assert.deepEqual(calls.added[0], { issue: issueNum, labels: ['ss:blocked'] });
      assert.equal(calls.comments.length, 1);
      assert.equal(enqueued.length, 1);
      assert.equal(enqueued[0].createdAt, undefined);
    }

    const logContent = await readFile(join(stateDir, 'interventions.jsonl'), 'utf8');
    const entries = logContent.trim().split('\n').map((line) => JSON.parse(line));
    assert.equal(entries.length, invalidValues.length);
  } finally {
    await rm(stateDir, { recursive: true, force: true });
  }
});

test('block() preserves valid ISO timestamp when now is valid', async () => {
  const { forge } = makeForge();
  const lane = makeLane({ issue: 7, stage: 'review' });
  const enqueued = [];
  const inbox = { enqueue: (item) => enqueued.push(item) };
  const ts = Date.UTC(2026, 3, 1, 12, 0, 0);

  await block(forge, lane, 'needs help', inbox, 'owner/repo', ts);

  assert.equal(lane.issue, null);
  assert.equal(lane.stage, 'idle');
  assert.equal(enqueued[0].createdAt, '2026-04-01T12:00:00.000Z');
});

test('applyQuota() falls back to Date.now() when nowMs() is non-finite or out-of-range', async () => {
  const invalidValues = [NaN, Infinity, -Infinity, 8.64e15 + 1, -8.64e15 - 1];
  for (const badNow of invalidValues) {
    const state = makeState([makeLane({ issue: null, stage: 'idle' })]);
    let probeCalls = 0;
    const deps = makeQuotaDeps(state, () => ({
      usage: async () => {
        probeCalls += 1;
        return null;
      },
    }));

    const before = Date.now();
    const paused = await applyQuota(deps, () => badNow, () => {});
    const after = Date.now();

    assert.equal(paused, false);
    assert.equal(probeCalls, 1);
    assert.ok(state.usageCheckedAt);
    const parsed = Date.parse(state.usageCheckedAt);
    assert.ok(Number.isFinite(parsed));
    assert.ok(parsed >= before && parsed <= after);
  }
});

test('applyQuota() ignores future or invalid usageCheckedAt instead of treating cache as fresh', async () => {
  const now = Date.UTC(2026, 3, 1, 12, 0, 0);
  const cases = [
    new Date(now + 60_000).toISOString(),
    'not-a-valid-date',
  ];

  for (const checkedAt of cases) {
    const state = makeState([makeLane({ issue: null, stage: 'idle' })]);
    state.usageCheckedAt = checkedAt;
    state.usageCache = { fiveHourRemaining: 1, weeklyRemaining: 1 };
    let probeCalls = 0;
    const deps = makeQuotaDeps(state, () => ({
      usage: async () => {
        probeCalls += 1;
        return null;
      },
    }));

    const paused = await applyQuota(deps, () => now, () => {});
    assert.equal(paused, false);
    assert.equal(probeCalls, 1, `expected probe refresh for usageCheckedAt=${checkedAt}`);
    assert.equal(state.usageCheckedAt, new Date(now).toISOString());
  }
});

test('applyQuota() treats recent past usageCheckedAt as fresh', async () => {
  const now = Date.UTC(2026, 3, 1, 12, 0, 0);
  const state = makeState([makeLane({ issue: null, stage: 'idle' })]);
  state.usageCheckedAt = new Date(now - 60_000).toISOString();
  state.usageCache = null;
  let probeCalls = 0;
  const deps = makeQuotaDeps(state, () => ({
    usage: async () => {
      probeCalls += 1;
      return null;
    },
  }));

  const paused = await applyQuota(deps, () => now, () => {});
  assert.equal(paused, false);
  assert.equal(probeCalls, 0);
});

test('applyQuota() redacts secrets and collapses newlines in usage probe failed error', async () => {
  const now = Date.UTC(2026, 3, 1, 12, 0, 0);
  const state = makeState([makeLane({ issue: null, stage: 'idle' })]);
  const logs = [];
  const secretToken = 'ghp' + '_1234567890abcdefghijklmnop';
  const authHeader = `Authorization: ${'Bear'}er ${secretToken}`;
  const deps = makeQuotaDeps(state, () => ({
    usage: async () => {
      throw new Error(`boom line 1\n${authHeader}\nline 3`);
    },
  }));

  const paused = await applyQuota(deps, () => now, (line) => logs.push(line));
  assert.equal(paused, true);
  assert.equal(state.usageCheckedAt, null);
  assert.equal(state.usageCache, null);
  assert.equal(logs.length, 1);
  assert.equal(state.pauseReason, logs[0]);
  assert.ok(!logs[0].includes('\n'));
  assert.ok(!logs[0].includes(secretToken));
  assert.ok(logs[0].includes('[redacted]'));
  assert.ok(logs[0].length <= 240);
});

test('adoptOrphans() skips closed issues and adopts open matching issues', async () => {
  const { forge } = makeForge();
  const state = makeState([makeLane({ id: 0, issue: null, stage: 'idle' })]);
  const issues = [
    { number: 10, title: 'Closed orphan', body: '', labels: ['ss:wip', 'ss:go'], state: 'closed' },
    { number: 11, title: 'Open orphan', body: '', labels: ['ss:wip', 'ss:go'], state: 'open' },
  ];

  await adoptOrphans(forge, state, issues, '2026-04-01T12:00:00.000Z');
  assert.equal(state.lanes[0].issue, 11);
  assert.equal(state.lanes[0].lastLog, 'resumed #11 from ss:wip');
});

test('claimFree() skips closed issues and claims open matching issues', async () => {
  const { forge, calls } = makeForge();
  const state = makeState([makeLane({ id: 0, issue: null, stage: 'idle' })]);
  const logs = [];
  const issues = [
    { number: 20, title: 'Closed ready', body: '', labels: ['ss:go'], state: 'closed' },
    { number: 21, title: 'Open ready', body: '', labels: ['ss:go'], state: 'open' },
  ];

  await claimFree(forge, state, issues, '2026-04-01T12:00:00.000Z', (line) => logs.push(line));
  assert.equal(state.lanes[0].issue, 21);
  assert.deepEqual(calls.added, [{ issue: 21, labels: ['ss:wip'] }]);
  assert.deepEqual(logs, ['lane 0 claimed #21']);
  assert.deepEqual(issues[1].labels, ['ss:go', 'ss:wip']);
});

function readyIssue(number, overrides = {}) {
  return { number, title: `Issue ${number}`, body: '', labels: ['ss:go'], state: 'open', ...overrides };
}

test('assign() claims a valid issue and ignores malformed lane, issue, number, title, now, and labels', () => {
  const now = '2026-04-01T12:00:00.000Z';
  const lane = makeLane({ issue: null, stage: 'idle', lastFailure: { kind: 'x' }, title: 'old' });
  assign(lane, { number: 9, title: 'Complex', body: '', labels: ['ss:complex', Symbol('label')], state: 'open' }, now);
  assert.equal(lane.issue, 9);
  assert.equal(lane.title, 'Complex');
  assert.equal(lane.stage, 'implement');
  assert.equal(lane.profile, 'deep');
  assert.equal(lane.startedAt, now);
  assert.equal(lane.lastLog, 'claimed #9');
  assert.equal(lane.lastFailure, undefined);
  assert.equal(lane.alive, false);

  const nullLane = Object.create(null);
  const nullIssue = Object.create(null);
  nullIssue.number = 4;
  nullIssue.title = 'Null proto';
  nullIssue.labels = ['ss:go'];
  assign(nullLane, nullIssue, now);
  assert.equal(nullLane.issue, 4);
  assert.equal(nullLane.title, 'Null proto');
  assert.equal(nullLane.profile, 'standard');

  for (const badLane of [...NON_OBJECTS, []]) {
    assert.doesNotThrow(() => assign(badLane, readyIssue(1), now));
  }
  for (const badIssue of [...NON_OBJECTS, []]) {
    const untouched = makeLane({ issue: null, stage: 'idle', title: 'keep' });
    assert.doesNotThrow(() => assign(untouched, badIssue, now));
    assert.equal(untouched.issue, null);
    assert.equal(untouched.title, 'keep');
  }
  for (const badNumber of BAD_ISSUES) {
    const untouched = makeLane({ issue: null, stage: 'idle', title: 'keep' });
    assert.doesNotThrow(() => assign(untouched, readyIssue(1, { number: badNumber }), now));
    assert.equal(untouched.issue, null);
    assert.equal(untouched.title, 'keep');
  }
  const titled = makeLane({ issue: null, stage: 'idle' });
  assign(titled, readyIssue(3, { title: Symbol('title'), labels: 'ss:go' }), now);
  assert.equal(titled.issue, 3);
  assert.equal(titled.title, '');
  assert.equal(titled.profile, 'standard');

  for (const badNow of [...BAD_STRINGS, Number.NaN, Number.POSITIVE_INFINITY, Number.MAX_SAFE_INTEGER + 1]) {
    const untouched = makeLane({ issue: null, stage: 'idle', startedAt: 'keep' });
    assert.doesNotThrow(() => assign(untouched, readyIssue(8), badNow));
    assert.equal(untouched.issue, null);
    assert.equal(untouched.startedAt, 'keep');
  }
});

test('release() removes wip labels and resets the lane, including malformed forge, lane, and issue', async () => {
  const { forge, calls } = makeForge();
  const lane = makeLane({ issue: 15, stage: 'review', profile: 'deep', lastFailure: { kind: 'x' } });
  await release(forge, lane);
  assert.deepEqual(calls.removed, [
    { issue: 15, labels: ['ss:wip'] },
    { issue: 15, labels: ['rt:wip'] },
  ]);
  assert.equal(lane.issue, null);
  assert.equal(lane.stage, 'idle');
  assert.equal(lane.profile, undefined);
  assert.equal(lane.lastFailure, undefined);

  for (const badLane of [...NON_OBJECTS, []]) {
    await release(makeForge().forge, badLane);
    await release(null, badLane);
  }
  for (const badForge of [...NON_OBJECTS, Object.create(null), { removeLabels: 'nope' }]) {
    const held = makeLane({ issue: 4, stage: 'implement' });
    await release(badForge, held);
    assert.equal(held.issue, null);
    assert.equal(held.stage, 'idle');
  }
  for (const badIssue of BAD_ISSUES) {
    const { forge: next, calls: nextCalls } = makeForge();
    const held = makeLane({ issue: badIssue, stage: 'implement' });
    await release(next, held);
    assert.equal(nextCalls.removed.length, 0);
    assert.equal(held.issue, null);
  }
  const throwing = makeForge({
    async removeLabels() { throw Symbol('gone'); },
  });
  const symbolLane = makeLane({ issue: 6 });
  await release(throwing.forge, symbolLane);
  assert.equal(symbolLane.issue, null);
  const nullThrow = makeForge({
    async removeLabels() { throw Object.create(null); },
  });
  const nullLane = makeLane({ issue: 7 });
  await release(nullThrow.forge, nullLane);
  assert.equal(nullLane.stage, 'idle');
});

test('block() guards malformed forge, lane, inbox, reason, slug, stateDir, category, and now', async () => {
  const ts = Date.UTC(2026, 3, 1, 12, 0, 0);
  for (const badLane of [...NON_OBJECTS, []]) {
    await block(makeForge().forge, badLane, 'stuck', { enqueue() {} }, 'slug', ts, '/tmp', 'liveness');
  }

  const enqueued = [];
  const bare = makeLane({ issue: 8, stage: 'implement' });
  await block(null, bare, '   ', { enqueue: (item) => enqueued.push(item) }, Symbol('slug'), Number.NaN, Symbol('dir'), Symbol('cat'));
  assert.equal(bare.issue, null);
  assert.equal(bare.stage, 'idle');
  assert.equal(enqueued.length, 1);
  assert.equal(enqueued[0].reason, 'blocked');
  assert.equal(enqueued[0].createdAt, undefined);
  assert.equal(enqueued[0].slug, undefined);

  const missing = makeLane({ issue: 5 });
  await block(Object.create(null), missing, Symbol('why'), { enqueue: 'nope' }, 'bad\0slug', Number.POSITIVE_INFINITY, 'bad\0dir', 'nope');
  assert.equal(missing.issue, null);

  let attempts = 0;
  const { forge } = makeForge({
    async addLabels() { attempts += 1; throw Symbol('add'); },
    async comment() { throw Object.create(null); },
    async removeLabels() { throw new RangeError('Invalid time value'); },
  });
  const lane = makeLane({ issue: 6 });
  await block(forge, lane, 'bad\0reason', { enqueue() { throw Symbol('enq'); } }, 'owner/repo', 8.64e15 + 1, '   ', 'decision');
  assert.equal(attempts, 1);
  assert.equal(lane.issue, null);
  assert.equal(lane.stage, 'idle');

  const stateDir = await mkdtemp(join(tmpdir(), 'ss-claim-block-cat-'));
  try {
    const recorded = makeLane({ issue: 9 });
    await block(makeForge().forge, recorded, 'needs decision', undefined, 'owner/repo', ts, stateDir, Symbol('category'));
    const entries = (await readFile(join(stateDir, 'interventions.jsonl'), 'utf8')).trim().split('\n').map((line) => JSON.parse(line));
    assert.equal(entries.length, 1);
    assert.equal(entries[0].category, 'liveness');
    assert.equal(entries[0].ref, '#9');
  } finally {
    await rm(stateDir, { recursive: true, force: true });
  }
});

test('resolveCycleInbox() returns a provided inbox and ignores malformed deps, home, slug, and now', async () => {
  const given = { enqueue() {}, hasPending() { return false; } };
  assert.equal(await resolveCycleInbox({ inbox: given, home: 'bad\0', slug: Symbol('slug'), now: 1 }), given);
  for (const deps of [...NON_OBJECTS, []]) {
    assert.equal(await resolveCycleInbox(deps), undefined);
  }
  for (const home of BAD_STRINGS) {
    assert.equal(await resolveCycleInbox({ home, slug: 'acme', now: Symbol('now') }), undefined);
  }
  const home = await mkdtemp(join(tmpdir(), 'ss-claim-inbox-'));
  try {
    for (const slug of [Symbol('slug'), 'bad\0slug', '', '   ', Object.create(null)]) {
      const inbox = await resolveCycleInbox({ home, slug, now: 'not-a-function' });
      assert.equal(typeof inbox?.enqueue, 'function');
    }
    const nullProto = Object.create(null);
    nullProto.home = home;
    nullProto.now = () => { throw new RangeError('Invalid time value'); };
    nullProto.slug = 'acme__widget';
    const opened = await resolveCycleInbox(nullProto);
    assert.equal(typeof opened.enqueue, 'function');
    const ignored = await resolveCycleInbox({ inbox: 1, home, now: Symbol('clock') });
    assert.notEqual(ignored, 1);
    assert.equal(typeof ignored.enqueue, 'function');
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test('applyQuota() guards malformed deps, clocks, logs, cache fields, harness results, and fallback chains', async () => {
  assert.equal(await applyQuota(null, () => Date.now(), () => {}), true);
  assert.equal(await applyQuota(undefined, () => Date.now(), () => {}), true);
  assert.equal(await applyQuota(Object.create(null), () => Date.now(), () => {}), true);
  assert.equal(await applyQuota({ config: {}, state: null }, () => Date.now(), () => {}), true);
  assert.equal(await applyQuota({ config: Symbol('cfg'), state: Symbol('state') }, () => Date.now(), () => {}), true);

  const brokenConfig = makeState([makeLane({ issue: null, stage: 'idle' })]);
  const missingRoles = makeQuotaDeps(brokenConfig, () => ({ usage: async () => null }));
  missingRoles.config.roles = null;
  assert.equal(await applyQuota(missingRoles, () => Date.now(), () => {}), true);
  assert.equal(typeof brokenConfig.pauseReason, 'string');

  const now = Date.UTC(2026, 3, 1, 12, 0, 0);
  const pausedState = makeState([makeLane({ issue: null, stage: 'idle' })]);
  pausedState.pauseUntil = new Date(now + 60_000).toISOString();
  let earlyProbes = 0;
  const early = makeQuotaDeps(pausedState, () => { earlyProbes += 1; return { usage: async () => null }; });
  assert.equal(await applyQuota(early, () => now, () => {}), true);
  assert.equal(earlyProbes, 0);

  const symbolPause = makeState([makeLane({ issue: null, stage: 'idle' })]);
  symbolPause.pauseUntil = Symbol('until');
  symbolPause.usageCheckedAt = Object.create(null);
  let symbolProbes = 0;
  const symbolDeps = makeQuotaDeps(symbolPause, () => {
    symbolProbes += 1;
    return { usage: async () => null };
  });
  assert.equal(await applyQuota(symbolDeps, Symbol('clock'), Symbol('log')), false);
  assert.equal(symbolProbes, 1);

  for (const badNow of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, 8.64e15 + 1, Number.MAX_SAFE_INTEGER + 1]) {
    const state = makeState([makeLane({ issue: null, stage: 'idle' })]);
    const deps = makeQuotaDeps(state, () => ({ usage: async () => null }));
    const before = Date.now();
    const paused = await applyQuota(deps, () => badNow, () => { throw new RangeError('Invalid time value'); });
    const after = Date.now();
    assert.equal(paused, false);
    const parsed = Date.parse(state.usageCheckedAt);
    assert.ok(parsed >= before && parsed <= after);
  }

  const thrown = makeState([makeLane({ issue: null, stage: 'idle' })]);
  const throwDeps = makeQuotaDeps(thrown, () => ({ usage: async () => { throw Object.create(null); } }));
  const paused = await applyQuota(throwDeps, () => { throw Symbol('now'); }, () => { throw new RangeError('log'); });
  assert.equal(paused, true);
  assert.equal(typeof thrown.pauseReason, 'string');
  assert.equal(thrown.usageCheckedAt, null);
  assert.equal(thrown.usageCache, null);

  const symbolThrow = makeState([makeLane({ issue: null, stage: 'idle' })]);
  const symbolThrowDeps = makeQuotaDeps(symbolThrow, () => ({ usage: async () => { throw Symbol('probe'); } }));
  assert.equal(await applyQuota(symbolThrowDeps, () => now, () => {}), true);
  assert.match(symbolThrow.pauseReason, /Symbol\(probe\)/);

  const missingAdapter = makeState([makeLane({ issue: null, stage: 'idle' })]);
  assert.equal(await applyQuota(makeQuotaDeps(missingAdapter, () => null), () => now, () => {}), true);
  const symbolAdapter = makeState([makeLane({ issue: null, stage: 'idle' })]);
  assert.equal(await applyQuota(makeQuotaDeps(symbolAdapter, () => Symbol('adapter')), () => now, () => {}), true);
  const noUsage = makeState([makeLane({ issue: null, stage: 'idle' })]);
  const noUsageDeps = makeQuotaDeps(noUsage, () => ({ usage: 'nope' }));
  assert.equal(await applyQuota(noUsageDeps, () => now, () => {}), false);

  const badFactory = makeState([makeLane({ issue: null, stage: 'idle' })]);
  const badFactoryDeps = makeQuotaDeps(badFactory, () => null);
  badFactoryDeps.createHarness = Symbol('factory');
  assert.equal(await applyQuota(badFactoryDeps, () => now, () => {}), true);

  const low = makeState([makeLane({ issue: null, stage: 'idle' })]);
  const lowDeps = makeQuotaDeps(low, () => ({ usage: async () => ({ fiveHourRemaining: 1, weeklyRemaining: 1, fiveHourReset: Symbol('reset') }) }));
  lowDeps.config.fallbackChain = 'not-an-array';
  assert.equal(await applyQuota(lowDeps, () => now, () => {}), true);
  assert.match(low.pauseReason, /quota pause/);

  const bypassed = makeState([makeLane({ issue: null, stage: 'idle' })]);
  const logs = [];
  const bypassDeps = makeQuotaDeps(bypassed, (input) => {
    if (input.role?.model === 'bad') throw Object.create(null);
    if (input.role?.model === 'sym') throw Symbol('fb');
    if (input.role?.model === 'fallback') return { usage: async () => ({ fiveHourRemaining: 90, weeklyRemaining: 90 }) };
    return { usage: async () => ({ fiveHourRemaining: 1, weeklyRemaining: 1 }) };
  });
  bypassDeps.config.fallbackChain = [Symbol('entry'), null, 'x', Object.create(null), { model: 'bad' }, { model: 'sym' }, { model: 'fallback' }];
  assert.equal(await applyQuota(bypassDeps, () => now, (line) => logs.push(line)), false);
  assert.equal(bypassed.pauseUntil, null);
  assert.match(logs[0], /quota pause bypassed via fallbackChain/);
});

test('adoptOrphans() and claimFree() guard malformed forge, state, issues, inbox, callbacks, and paths', async () => {
  const now = '2026-04-01T12:00:00.000Z';
  await adoptOrphans(null, null, null, null);
  await adoptOrphans(Symbol('forge'), Object.create(null), Symbol('issues'), '   ', Symbol('inbox'), Symbol('slug'));
  await claimFree(null, null, null, Symbol('now'), Symbol('log'), Object.create(null), 'bad\0', 'bad\0');

  const adopted = makeState([null, makeLane({ id: 1, issue: null, stage: 'idle' })]);
  await adoptOrphans(Symbol('forge'), adopted, [
    null,
    1,
    Symbol('issue'),
    { number: Number.MAX_SAFE_INTEGER + 1, title: 'unsafe', labels: ['ss:wip', 'ss:go'], state: 'open' },
    { number: 12, title: 'string labels', labels: 'ss:wip', state: 'open' },
    { number: 13, title: 'array-like', labels: { length: 2, 0: 'ss:wip', 1: 'ss:go' }, state: 'open' },
    { number: 14, title: 'closed', labels: ['ss:wip', 'ss:go'], state: 'closed' },
    { number: 11, title: 'Open orphan', body: '', labels: ['rt:wip', 'rt:go'], state: 'open' },
  ], now, { hasPending() { return false; } }, 'bad\0slug');
  assert.equal(adopted.lanes[1].issue, 11);
  assert.equal(adopted.lanes[1].lastLog, 'resumed #11 from rt:wip');

  const blockedByThrow = makeState([makeLane({ id: 0, issue: null, stage: 'idle' })]);
  await adoptOrphans(null, blockedByThrow, [
    { number: 11, title: 'Open', body: '', labels: ['ss:wip', 'ss:go'], state: 'open' },
  ], now, { hasPending() { throw Object.create(null); } }, 'slug');
  assert.equal(blockedByThrow.lanes[0].issue, null);

  const state = makeState([makeLane({ id: 0, issue: null, stage: 'idle' }), { issue: Symbol('held') }]);
  const logs = [];
  const { forge, calls } = makeForge();
  await claimFree(forge, state, [
    null,
    Symbol('issue'),
    readyIssue(1, { number: '21' }),
    readyIssue(2, { number: 1.5 }),
    readyIssue(3, { labels: 'ss:go' }),
    readyIssue(4, { labels: { length: 1, 0: 'ss:go' } }),
    readyIssue(5, { state: 'closed' }),
    readyIssue(21),
  ], now, (line) => logs.push(line), { hasPending: 'nope' }, Symbol('slug'), 'bad\0home');
  assert.equal(state.lanes[0].issue, 21);
  assert.deepEqual(calls.added, [{ issue: 21, labels: ['ss:wip'] }]);
  assert.deepEqual(logs, ['lane 0 claimed #21']);

  const skipped = [];
  await claimFree(null, makeState([makeLane({ id: 0, issue: null, stage: 'idle' })]), [readyIssue(30)], now, (line) => skipped.push(line));
  assert.deepEqual(skipped, ['claim skipped: forge.addLabels unavailable']);

  const pendingThrow = makeState([makeLane({ id: 0, issue: null, stage: 'idle' })]);
  await claimFree(makeForge().forge, pendingThrow, [readyIssue(31)], now, () => {}, { hasPending() { throw Symbol('pending'); } });
  assert.equal(pendingThrow.lanes[0].issue, null);

  const failed = makeState([makeLane({ id: 0, issue: null, stage: 'idle' })]);
  const failLogs = [];
  const failing = makeForge({ async addLabels() { throw Object.create(null); } });
  await claimFree(failing.forge, failed, [readyIssue(34)], now, (line) => failLogs.push(line));
  assert.equal(failed.lanes[0].issue, null);
  assert.match(failLogs[0], /failed to claim #34/);

  const symbolFail = makeForge({ async addLabels() { throw Symbol('add'); } });
  const symbolLogs = [];
  const symbolState = makeState([makeLane({ id: 0, issue: null, stage: 'idle' })]);
  await claimFree(symbolFail.forge, symbolState, [readyIssue(32)], now, (line) => symbolLogs.push(line));
  assert.equal(symbolState.lanes[0].issue, null);
  assert.match(symbolLogs[0], /Symbol\(add\)/);

  const blankNow = makeState([makeLane({ id: 0, issue: null, stage: 'idle' })]);
  await claimFree(makeForge().forge, blankNow, [readyIssue(35)], 'bad\0now', () => {});
  assert.equal(blankNow.lanes[0].issue, null);

  const claimedDespiteLog = makeState([makeLane({ id: 0, issue: null, stage: 'idle' })]);
  await claimFree(makeForge().forge, claimedDespiteLog, [readyIssue(33)], now, () => { throw Object.create(null); }, {}, '', '   ');
  assert.equal(claimedDespiteLog.lanes[0].issue, 33);
});
