import test from 'node:test';
import assert from 'node:assert/strict';
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  OUTBOX_MODULE,
  createWebhookAdapter,
  openOutbox,
  outboxPath,
} from '../runtime/outbox.ts';

const withTmpDir = async (fn) => {
  const dir = mkdtempSync(join(tmpdir(), 'v2-outbox-test-'));
  try {
    await fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
};

const readJsonl = (file) =>
  readFileSync(file, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line));

test('exports OUTBOX_MODULE and default outboxPath under <home>/.solosteward/supervisor-session/outbox.jsonl', () => {
  assert.equal(OUTBOX_MODULE, 'outbox');
  assert.equal(
    outboxPath('/Users/example'),
    join('/Users/example', '.solosteward', 'supervisor-session', 'outbox.jsonl'),
  );
});

test('in-memory mode enqueue is idempotent by id and isolates caller payload mutations', () => {
  let now = 1_700_000_000_000;
  const outbox = openOutbox(null, { now: () => now });
  assert.equal(outbox.path, null);

  const payload = { text: 'hello', meta: { issue: 953 } };
  const first = outbox.enqueue({
    id: 'msg-1',
    channel: 'feishu',
    kind: 'notify',
    payload,
  });

  payload.text = 'mutated';
  payload.meta.issue = 999;

  assert.equal(first.id, 'msg-1');
  assert.equal(first.channel, 'feishu');
  assert.equal(first.kind, 'notify');
  assert.equal(first.status, 'pending');
  assert.equal(first.attempts, 0);
  assert.equal(first.createdAt, new Date(now).toISOString());
  assert.deepEqual(first.payload, { text: 'hello', meta: { issue: 953 } });

  now += 5000;
  const duplicate = outbox.enqueue({
    id: 'msg-1',
    channel: 'slack',
    kind: 'other',
    payload: { text: 'different' },
  });

  assert.deepEqual(duplicate, first);
  assert.equal(outbox.list().length, 1);
  assert.equal(outbox.pending().length, 1);
});

test('enqueue validates required fields and rejects non-object input', () => {
  const outbox = openOutbox(null);
  assert.throws(() => outbox.enqueue(null), TypeError);
  assert.throws(() => outbox.enqueue(undefined), TypeError);
  assert.throws(() => outbox.enqueue(42), TypeError);
  assert.throws(() => outbox.enqueue('bad'), TypeError);
  assert.throws(() => outbox.enqueue([]), TypeError);
  assert.throws(
    () => outbox.enqueue({ id: '', channel: 'slack', kind: 'notify', payload: {} }),
    TypeError,
  );
  assert.throws(
    () => outbox.enqueue({ id: '1', channel: '', kind: 'notify', payload: {} }),
    TypeError,
  );
  assert.throws(
    () => outbox.enqueue({ id: '1', channel: 'slack', kind: '', payload: {} }),
    TypeError,
  );
  assert.throws(
    () => outbox.enqueue({ id: '1', channel: 'slack', kind: 'notify', payload: null }),
    TypeError,
  );
  assert.throws(
    () => outbox.enqueue({ id: '1', channel: 'slack', kind: 'notify', payload: [] }),
    TypeError,
  );
});

test('JSONL persistence, reload, idempotency across restarts, and torn final line recovery', async () => {
  await withTmpDir(async (dir) => {
    const file = join(dir, 'supervisor-session', 'outbox.jsonl');
    let now = 1_700_000_000_000;
    const ob1 = openOutbox(file, { now: () => now });
    assert.equal(ob1.path, file);

    ob1.enqueue({
      id: 'n-1',
      channel: 'slack',
      kind: 'alert',
      payload: { msg: 'one' },
    });
    ob1.enqueue({
      id: 'n-2',
      channel: 'discord',
      kind: 'digest',
      payload: { msg: 'two' },
      createdAt: '2026-01-01T00:00:00.000Z',
    });

    // Duplicate enqueue does not append a third line.
    ob1.enqueue({ id: 'n-1', channel: 'slack', kind: 'alert', payload: { msg: 'dup' } });
    assert.equal(readJsonl(file).length, 2);

    const flushRes = await ob1.flush(
      {
        slack: { send: async () => ({ ok: true, externalId: 'slk-42' }) },
        discord: { send: async () => ({ ok: false, error: 'rate limited' }) },
      },
      { now, baseBackoffMs: 1000 },
    );
    assert.deepEqual(flushRes.delivered, ['n-1']);
    assert.deepEqual(flushRes.retried, ['n-2']);

    // Simulate crash leaving a torn final JSONL line.
    appendFileSync(file, '{"type":"enqueue","entry":{"id":"torn"');

    const ob2 = openOutbox(file, { now: () => now });
    const e1 = ob2.get('n-1');
    const e2 = ob2.get('n-2');

    assert.equal(e1?.status, 'delivered');
    assert.equal(e1?.attempts, 1);
    assert.equal(e1?.externalId, 'slk-42');
    assert.equal(e1?.deliveredAt, new Date(now).toISOString());

    assert.equal(e2?.status, 'pending');
    assert.equal(e2?.attempts, 1);
    assert.equal(e2?.lastError, 'rate limited');
    assert.equal(e2?.nextAttemptAt, new Date(now + 1000).toISOString());

    // Duplicate id after reload still returns existing delivered entry.
    const dupAfterReload = ob2.enqueue({
      id: 'n-1',
      channel: 'slack',
      kind: 'alert',
      payload: { msg: 'new' },
    });
    assert.equal(dupAfterReload.status, 'delivered');
    assert.equal(ob2.list().length, 2);
  });
});

test('exponential backoff retries and eventual delivery', async () => {
  let now = 1_700_000_000_000;
  const outbox = openOutbox(null, { now: () => now });
  outbox.enqueue({
    id: 'retry-1',
    channel: 'telegram',
    kind: 'notify',
    payload: { text: 'ping' },
  });

  let callCount = 0;
  const adapter = {
    async send() {
      callCount += 1;
      if (callCount < 4) {
        return { ok: false, error: `fail-${callCount}` };
      }
      return { ok: true, externalId: 'tg-99' };
    },
  };

  // Attempt 1 fails -> backoff = 1000ms * 2^0 = 1000ms
  let res = await outbox.flush({ telegram: adapter }, { now, baseBackoffMs: 1000 });
  assert.deepEqual(res.retried, ['retry-1']);
  assert.equal(callCount, 1);
  assert.equal(outbox.get('retry-1')?.nextAttemptAt, new Date(now + 1000).toISOString());

  // Too early (at +999ms) -> skipped
  now += 999;
  res = await outbox.flush({ telegram: adapter }, { now, baseBackoffMs: 1000 });
  assert.deepEqual(res.skipped, ['retry-1']);
  assert.equal(callCount, 1);

  // Attempt 2 at +1000ms fails -> backoff = 1000ms * 2^1 = 2000ms
  now += 1;
  res = await outbox.flush({ telegram: adapter }, { now, baseBackoffMs: 1000 });
  assert.deepEqual(res.retried, ['retry-1']);
  assert.equal(callCount, 2);
  assert.equal(outbox.get('retry-1')?.nextAttemptAt, new Date(now + 2000).toISOString());

  // Attempt 3 at +2000ms fails -> backoff = 1000ms * 2^2 = 4000ms
  now += 2000;
  res = await outbox.flush({ telegram: adapter }, { now, baseBackoffMs: 1000 });
  assert.deepEqual(res.retried, ['retry-1']);
  assert.equal(callCount, 3);
  assert.equal(outbox.get('retry-1')?.nextAttemptAt, new Date(now + 4000).toISOString());

  // Attempt 4 at +4000ms succeeds
  now += 4000;
  res = await outbox.flush({ telegram: adapter }, { now, baseBackoffMs: 1000 });
  assert.deepEqual(res.delivered, ['retry-1']);
  assert.equal(callCount, 4);

  const entry = outbox.get('retry-1');
  assert.equal(entry?.status, 'delivered');
  assert.equal(entry?.attempts, 4);
  assert.equal(entry?.externalId, 'tg-99');
  assert.equal(entry?.nextAttemptAt, undefined);
  assert.equal(entry?.lastError, undefined);
});

test('transitions to dead_letter after default maxAttempts (5) and stops retrying', async () => {
  let now = 1_700_000_000_000;
  const outbox = openOutbox(null, { now: () => now });
  outbox.enqueue({
    id: 'dlq-1',
    channel: 'feishu',
    kind: 'notify',
    payload: { text: 'will fail' },
  });

  let attempts = 0;
  const failingAdapter = {
    async send() {
      attempts += 1;
      return { ok: false, error: `err-${attempts}` };
    },
  };

  for (let i = 0; i < 4; i++) {
    const res = await outbox.flush({ feishu: failingAdapter }, { now, baseBackoffMs: 100 });
    assert.deepEqual(res.retried, ['dlq-1']);
    assert.equal(outbox.get('dlq-1')?.status, 'pending');
    now += 100 * 2 ** i;
  }

  // 5th attempt transitions to dead_letter
  const finalRes = await outbox.flush({ feishu: failingAdapter }, { now, baseBackoffMs: 100 });
  assert.deepEqual(finalRes.deadLettered, ['dlq-1']);
  assert.equal(attempts, 5);

  const dead = outbox.get('dlq-1');
  assert.equal(dead?.status, 'dead_letter');
  assert.equal(dead?.attempts, 5);
  assert.equal(dead?.lastError, 'err-5');
  assert.equal(dead?.deadLetteredAt, new Date(now).toISOString());
  assert.equal(dead?.nextAttemptAt, undefined);
  assert.equal(outbox.pending().length, 0);

  // Subsequent flush does not call adapter again
  now += 1_000_000;
  const after = await outbox.flush({ feishu: failingAdapter }, { now, baseBackoffMs: 100 });
  assert.deepEqual(after, { delivered: [], retried: [], deadLettered: [], skipped: [] });
  assert.equal(attempts, 5);
});

test('channel isolation: failing or throwing channel never blocks other channels or throws out of flush', async () => {
  const outbox = openOutbox(null);
  outbox.enqueue({ id: 'bad-1', channel: 'bad', kind: 'notify', payload: { n: 1 } });
  outbox.enqueue({ id: 'good-1', channel: 'good', kind: 'notify', payload: { n: 2 } });
  outbox.enqueue({ id: 'good-2', channel: 'good', kind: 'notify', payload: { n: 3 } });
  outbox.enqueue({ id: 'unwired-1', channel: 'unwired', kind: 'notify', payload: { n: 4 } });

  const deliveredOrder = [];
  const res = await outbox.flush({
    bad: {
      async send() {
        throw new Error('boom');
      },
    },
    good: {
      async send(entry) {
        deliveredOrder.push(entry.id);
        return { ok: true };
      },
    },
  });

  assert.deepEqual(deliveredOrder, ['good-1', 'good-2']);
  assert.deepEqual(res.delivered, ['good-1', 'good-2']);
  assert.deepEqual(res.retried, ['bad-1']);
  assert.deepEqual(res.skipped, ['unwired-1']);
  assert.equal(outbox.get('bad-1')?.lastError, 'boom');
  assert.equal(outbox.get('unwired-1')?.attempts, 0);
});

test('createWebhookAdapter sends JSON POST, supports custom headers/formatBody, and handles HTTP & network errors', async () => {
  const calls = [];
  const mockFetch = async (url, init) => {
    calls.push({ url, init });
    if (url.includes('/ok-id')) {
      return {
        ok: true,
        status: 200,
        json: async () => ({ id: 'ext-123' }),
      };
    }
    if (url.includes('/ok-empty')) {
      return {
        ok: true,
        status: 204,
        json: async () => {
          throw new SyntaxError('empty body');
        },
      };
    }
    if (url.includes('/fail-http')) {
      return { ok: false, status: 502 };
    }
    throw new Error('ECONNREFUSED');
  };

  const outbox = openOutbox(null);
  const e1 = outbox.enqueue({
    id: 'wh-1',
    channel: 'feishu',
    kind: 'notify',
    payload: { text: 'hello' },
  });

  const okWithId = createWebhookAdapter('https://example.test/ok-id', {
    headers: { 'x-custom-header': 'custom-value' },
    formatBody: (entry) => ({ msg_type: 'text', content: entry.payload }),
    fetch: mockFetch,
  });
  const r1 = await okWithId.send(e1);
  assert.deepEqual(r1, { ok: true, externalId: 'ext-123' });
  assert.equal(calls[0].init.method, 'POST');
  assert.equal(calls[0].init.headers['content-type'], 'application/json');
  assert.equal(calls[0].init.headers['x-custom-header'], 'custom-value');
  assert.deepEqual(JSON.parse(calls[0].init.body), {
    msg_type: 'text',
    content: { text: 'hello' },
  });

  const okEmpty = createWebhookAdapter('https://example.test/ok-empty', { fetch: mockFetch });
  const r2 = await okEmpty.send(e1);
  assert.deepEqual(r2, { ok: true });
  assert.deepEqual(JSON.parse(calls[1].init.body), {
    id: e1.id,
    channel: e1.channel,
    kind: e1.kind,
    payload: e1.payload,
    createdAt: e1.createdAt,
  });

  const failHttp = createWebhookAdapter('https://example.test/fail-http', { fetch: mockFetch });
  const r3 = await failHttp.send(e1);
  assert.deepEqual(r3, { ok: false, error: 'HTTP 502' });

  const failNet = createWebhookAdapter('https://example.test/net-err', { fetch: mockFetch });
  const r4 = await failNet.send(e1);
  assert.deepEqual(r4, { ok: false, error: 'ECONNREFUSED' });
});

test('failed disk append does not mutate in-memory state on enqueue or flush', async () => {
  await withTmpDir(async (dir) => {
    // 1. enqueue failure when parent path is a file (mkdirSync throws)
    const blocker = join(dir, 'not-a-dir');
    writeFileSync(blocker, 'block');
    const badOutbox = openOutbox(join(blocker, 'outbox.jsonl'));

    assert.throws(() =>
      badOutbox.enqueue({
        id: 'fail-enqueue',
        channel: 'slack',
        kind: 'notify',
        payload: { text: 'should not persist' },
      }),
    );
    assert.equal(badOutbox.get('fail-enqueue'), undefined);
    assert.deepEqual(badOutbox.list(), []);
    assert.deepEqual(badOutbox.pending(), []);

    // 2. flush delivery record append failure when journal path becomes unwritable (openSync throws EISDIR)
    const file = join(dir, 'outbox.jsonl');
    const outbox = openOutbox(file);
    outbox.enqueue({
      id: 'fail-flush',
      channel: 'slack',
      kind: 'notify',
      payload: { text: 'pending' },
    });

    rmSync(file);
    mkdirSync(file);

    await outbox.flush({
      slack: { send: async () => ({ ok: true, externalId: 'ext-1' }) },
    });

    const entry = outbox.get('fail-flush');
    assert.equal(entry?.status, 'pending');
    assert.equal(entry?.attempts, 0);
    assert.equal(entry?.deliveredAt, undefined);
    assert.equal(outbox.pending().length, 1);
  });
});

test('concurrent flush() delivers each pending entry once, skips in-flight duplicates, and clears inFlight on completion', async () => {
  let now = 1_700_000_000_000;
  const outbox = openOutbox(null, { now: () => now });
  outbox.enqueue({ id: 'c-1', channel: 'slack', kind: 'notify', payload: { n: 1 } });
  outbox.enqueue({ id: 'c-2', channel: 'slack', kind: 'notify', payload: { n: 2 } });

  let releaseFirst;
  let startedResolve;
  const started = new Promise((resolve) => {
    startedResolve = resolve;
  });
  const gate = new Promise((resolve) => {
    releaseFirst = resolve;
  });

  const sendCounts = new Map();
  let failOnce = true;
  const adapter = {
    async send(entry) {
      sendCounts.set(entry.id, (sendCounts.get(entry.id) ?? 0) + 1);
      if (entry.id === 'c-1') {
        startedResolve();
        await gate;
        if (failOnce) {
          failOnce = false;
          return { ok: false, error: 'transient' };
        }
      }
      return { ok: true, externalId: `ext-${entry.id}` };
    },
  };

  const flush1Promise = outbox.flush({ slack: adapter }, { now, baseBackoffMs: 100 });
  await started;

  // Overlapping flush while c-1 is in-flight and c-2 is queued in flush1
  const flush2Result = await outbox.flush({ slack: adapter }, { now, baseBackoffMs: 100 });
  assert.deepEqual(flush2Result, {
    delivered: [],
    retried: [],
    deadLettered: [],
    skipped: ['c-1', 'c-2'],
  });

  releaseFirst();
  const flush1Result = await flush1Promise;
  assert.deepEqual(flush1Result, {
    delivered: ['c-2'],
    retried: ['c-1'],
    deadLettered: [],
    skipped: [],
  });

  assert.equal(sendCounts.get('c-1'), 1);
  assert.equal(sendCounts.get('c-2'), 1);

  // c-1 should be removed from inFlight in finally, so after backoff it can be delivered
  now += 100;
  const flush3Result = await outbox.flush({ slack: adapter }, { now, baseBackoffMs: 100 });
  assert.deepEqual(flush3Result, {
    delivered: ['c-1'],
    retried: [],
    deadLettered: [],
    skipped: [],
  });
  assert.equal(sendCounts.get('c-1'), 2);
  assert.equal(outbox.get('c-1')?.status, 'delivered');
  assert.equal(outbox.get('c-2')?.status, 'delivered');
});

test('openOutbox rejects non-object JSONL rows and malformed enqueue/transition records with TypeError', async () => {
  await withTmpDir(async (dir) => {
    const file = join(dir, 'malformed.jsonl');
    const validEntry = {
      id: 'ok-1',
      channel: 'slack',
      kind: 'notify',
      payload: { text: 'hi' },
      status: 'pending',
      attempts: 0,
      createdAt: '2026-01-01T00:00:00.000Z',
    };
    const badRows = [
      'null',
      '42',
      '"hello"',
      'true',
      '[]',
      '{"type":"unknown"}',
      '{"type":"enqueue"}',
      '{"type":"enqueue","entry":null}',
      '{"type":"enqueue","entry":[]}',
      '{"type":"enqueue","entry":{}}',
      '{"type":"enqueue","entry":{"id":""}}',
      '{"type":"enqueue","entry":{"id":123}}',
      JSON.stringify({ type: 'enqueue', entry: { ...validEntry, channel: '' } }),
      JSON.stringify({ type: 'enqueue', entry: { ...validEntry, kind: '' } }),
      JSON.stringify({ type: 'enqueue', entry: { ...validEntry, createdAt: '' } }),
      JSON.stringify({ type: 'enqueue', entry: { ...validEntry, payload: null } }),
      JSON.stringify({ type: 'enqueue', entry: { ...validEntry, payload: [] } }),
      JSON.stringify({ type: 'enqueue', entry: { ...validEntry, status: 'unknown' } }),
      JSON.stringify({ type: 'enqueue', entry: { ...validEntry, attempts: -1 } }),
      JSON.stringify({ type: 'enqueue', entry: { ...validEntry, attempts: 1.5 } }),
      JSON.stringify({ type: 'enqueue', entry: { ...validEntry, attempts: '0' } }),
      '{"type":"delivered"}',
      '{"type":"delivered","id":""}',
      '{"type":"delivered","id":"1","attempts":-1,"at":"2026-01-01T00:00:00.000Z"}',
      '{"type":"delivered","id":"1","attempts":1.5,"at":"2026-01-01T00:00:00.000Z"}',
      '{"type":"delivered","id":"1","attempts":1,"at":""}',
      '{"type":"delivered","id":"1","attempts":1,"at":"2026-01-01T00:00:00.000Z","externalId":123}',
      '{"type":"retry","id":null}',
      '{"type":"retry","id":"1","attempts":-1,"at":"2026-01-01T00:00:00.000Z","nextAttemptAt":"2026-01-01T00:00:01.000Z","error":"err"}',
      '{"type":"retry","id":"1","attempts":1,"at":"","nextAttemptAt":"2026-01-01T00:00:01.000Z","error":"err"}',
      '{"type":"retry","id":"1","attempts":1,"at":"2026-01-01T00:00:00.000Z","nextAttemptAt":"","error":"err"}',
      '{"type":"retry","id":"1","attempts":1,"at":"2026-01-01T00:00:00.000Z","nextAttemptAt":"2026-01-01T00:00:01.000Z","error":null}',
      '{"type":"dead_letter","id":[]}',
      '{"type":"dead_letter","id":"1","attempts":-1,"at":"2026-01-01T00:00:00.000Z","error":"err"}',
      '{"type":"dead_letter","id":"1","attempts":1,"at":"","error":"err"}',
      '{"type":"dead_letter","id":"1","attempts":1,"at":"2026-01-01T00:00:00.000Z","error":42}',
    ];

    for (const row of badRows) {
      writeFileSync(file, `${row}\n`);
      assert.throws(() => openOutbox(file), TypeError, `expected TypeError for row: ${row}`);
    }
  });
});

test('flush() treats non-object adapter.send() results as failed deliveries that retry and dead-letter', async () => {
  let now = 1_700_000_000_000;
  const outbox = openOutbox(null, { now: () => now, maxAttempts: 2, baseBackoffMs: 100 });
  const badResults = [null, undefined, 'ok', 42, []];

  for (let i = 0; i < badResults.length; i++) {
    outbox.enqueue({
      id: `bad-res-${i}`,
      channel: 'slack',
      kind: 'notify',
      payload: { i },
    });
  }

  let idx = 0;
  const adapter = {
    async send(entry) {
      const i = Number(entry.id.replace('bad-res-', ''));
      idx += 1;
      return badResults[i % badResults.length];
    },
  };

  const first = await outbox.flush({ slack: adapter }, { now });
  assert.equal(first.retried.length, badResults.length);
  assert.equal(first.delivered.length, 0);
  assert.equal(first.deadLettered.length, 0);
  for (let i = 0; i < badResults.length; i++) {
    const entry = outbox.get(`bad-res-${i}`);
    assert.equal(entry?.status, 'pending');
    assert.equal(entry?.attempts, 1);
    assert.equal(entry?.lastError, 'invalid adapter response');
  }

  now += 100;
  const second = await outbox.flush({ slack: adapter }, { now });
  assert.equal(second.deadLettered.length, badResults.length);
  for (let i = 0; i < badResults.length; i++) {
    const entry = outbox.get(`bad-res-${i}`);
    assert.equal(entry?.status, 'dead_letter');
    assert.equal(entry?.attempts, 2);
    assert.equal(entry?.lastError, 'invalid adapter response');
  }
  assert.equal(idx, badResults.length * 2);
});

test('flush() handles non-finite or negative backoff options without NaN or RangeError', async () => {
  const now = 1_700_000_000_000;
  const cases = [
    { baseBackoffMs: NaN, maxBackoffMs: 5000 },
    { baseBackoffMs: Infinity, maxBackoffMs: 5000 },
    { baseBackoffMs: -Infinity, maxBackoffMs: 5000 },
    { baseBackoffMs: -100, maxBackoffMs: 5000 },
    { baseBackoffMs: 1000, maxBackoffMs: NaN },
    { baseBackoffMs: 1000, maxBackoffMs: Infinity },
    { baseBackoffMs: 1000, maxBackoffMs: -1 },
  ];

  for (let i = 0; i < cases.length; i++) {
    const outbox = openOutbox(null, { now: () => now, ...cases[i] });
    outbox.enqueue({ id: `b-${i}`, channel: 'slack', kind: 'notify', payload: {} });
    const res = await outbox.flush(
      { slack: { send: async () => ({ ok: false, error: 'fail' }) } },
      { now, ...cases[i] },
    );
    assert.deepEqual(res.retried, [`b-${i}`]);
    const entry = outbox.get(`b-${i}`);
    assert.equal(entry?.nextAttemptAt, new Date(now).toISOString());
  }
});

test('createWebhookAdapter safely handles non-finite, negative, and out-of-range timeoutMs without throwing', async () => {
  const entry = {
    id: 'wh-timeout',
    channel: 'slack',
    kind: 'notify',
    payload: { ok: true },
    status: 'pending',
    attempts: 0,
    createdAt: '2026-01-01T00:00:00.000Z',
  };

  for (const timeoutMs of [NaN, Infinity, -Infinity, -100, 0, 1e15]) {
    let seenInit;
    const adapter = createWebhookAdapter('https://example.test/hook', {
      timeoutMs,
      fetch: async (_url, init) => {
        seenInit = init;
        return { ok: true, status: 200 };
      },
    });
    const res = await adapter.send(entry);
    assert.deepEqual(res, { ok: true });
    assert.equal(seenInit.signal, undefined);
  }

  let validInit;
  const validAdapter = createWebhookAdapter('https://example.test/hook', {
    timeoutMs: 2500,
    fetch: async (_url, init) => {
      validInit = init;
      return { ok: true, status: 200 };
    },
  });
  const validRes = await validAdapter.send(entry);
  assert.deepEqual(validRes, { ok: true });
  assert.ok(validInit.signal instanceof AbortSignal);
});

test('flush() skips Object.prototype channel names when not own properties on adapters', async () => {
  const outbox = openOutbox(null);
  outbox.enqueue({ id: 'proto-1', channel: 'toString', kind: 'notify', payload: { n: 1 } });
  outbox.enqueue({ id: 'proto-2', channel: 'constructor', kind: 'notify', payload: { n: 2 } });
  outbox.enqueue({ id: 'proto-3', channel: 'hasOwnProperty', kind: 'notify', payload: { n: 3 } });
  outbox.enqueue({ id: 'real-1', channel: 'slack', kind: 'notify', payload: { n: 4 } });

  const res = await outbox.flush({
    slack: { send: async () => ({ ok: true, externalId: 'slk-1' }) },
  });

  assert.deepEqual(res.delivered, ['real-1']);
  assert.deepEqual(res.retried, []);
  assert.deepEqual(res.deadLettered, []);
  assert.deepEqual(res.skipped, ['proto-1', 'proto-2', 'proto-3']);

  for (const id of ['proto-1', 'proto-2', 'proto-3']) {
    const entry = outbox.get(id);
    assert.equal(entry?.status, 'pending');
    assert.equal(entry?.attempts, 0);
  }

  // Own property with prototype key name is still invoked when explicitly provided.
  const resOwn = await outbox.flush({
    toString: { send: async () => ({ ok: true, externalId: 'own-1' }) },
  });
  assert.deepEqual(resOwn.delivered, ['proto-1']);
  assert.deepEqual(resOwn.skipped, ['proto-2', 'proto-3']);
  assert.equal(outbox.get('proto-1')?.status, 'delivered');
});

test('enqueue rejects empty or non-string createdAt with TypeError', async () => {
  await withTmpDir(async (dir) => {
    const file = join(dir, 'outbox.jsonl');
    const outbox = openOutbox(file);
    for (const badCreatedAt of ['', null, 123, true, {}, []]) {
      assert.throws(
        () =>
          outbox.enqueue({
            id: `bad-ts-${String(badCreatedAt)}`,
            channel: 'slack',
            kind: 'notify',
            payload: {},
            createdAt: badCreatedAt,
          }),
        TypeError,
        `expected TypeError for createdAt=${JSON.stringify(badCreatedAt)}`,
      );
    }
    assert.equal(outbox.list().length, 0);

    // undefined and valid non-empty string are accepted and reload cleanly.
    const e1 = outbox.enqueue({
      id: 'ok-default',
      channel: 'slack',
      kind: 'notify',
      payload: {},
      createdAt: undefined,
    });
    const e2 = outbox.enqueue({
      id: 'ok-explicit',
      channel: 'slack',
      kind: 'notify',
      payload: {},
      createdAt: '2026-01-01T00:00:00.000Z',
    });
    assert.ok(e1.createdAt.length > 0);
    assert.equal(e2.createdAt, '2026-01-01T00:00:00.000Z');

    const reloaded = openOutbox(file);
    assert.equal(reloaded.list().length, 2);
  });
});

test('enqueue and flush fall back to Date.now() for NaN, non-finite, and out-of-range timestamps', async () => {
  const MAX_DATE_MS = 8_640_000_000_000_000;
  const invalidTimes = [NaN, Infinity, -Infinity, 1e20, -1e20, MAX_DATE_MS + 1, -(MAX_DATE_MS + 1)];

  for (let i = 0; i < invalidTimes.length; i++) {
    const badNow = invalidTimes[i];
    const before = Date.now();
    const outbox = openOutbox(null, { now: () => badNow });
    const entry = outbox.enqueue({
      id: `ts-${i}`,
      channel: 'slack',
      kind: 'notify',
      payload: {},
    });
    const afterEnqueue = Date.now();
    const createdMs = Date.parse(entry.createdAt);
    assert.ok(
      createdMs >= before && createdMs <= afterEnqueue,
      `expected createdAt near Date.now() for badNow=${String(badNow)}, got ${entry.createdAt}`,
    );

    // Both numeric flushOpts.now and function flushOpts.now
    const flushBefore = Date.now();
    const res = await outbox.flush(
      { slack: { send: async () => ({ ok: false, error: 'boom' }) } },
      { now: badNow, baseBackoffMs: 1000 },
    );
    const flushAfter = Date.now();
    assert.deepEqual(res.retried, [`ts-${i}`]);
    const updated = outbox.get(`ts-${i}`);
    const lastAttemptMs = Date.parse(updated.lastAttemptAt);
    const nextAttemptMs = Date.parse(updated.nextAttemptAt);
    assert.ok(lastAttemptMs >= flushBefore && lastAttemptMs <= flushAfter);
    assert.equal(nextAttemptMs, lastAttemptMs + 1000);
  }

  // MAX_DATE_MS + backoffMs must not throw RangeError when formatting nextAttemptAt.
  const edgeOutbox = openOutbox(null, { now: () => MAX_DATE_MS });
  edgeOutbox.enqueue({ id: 'edge-1', channel: 'slack', kind: 'notify', payload: {} });
  const edgeRes = await edgeOutbox.flush(
    { slack: { send: async () => ({ ok: false, error: 'boom' }) } },
    { now: MAX_DATE_MS, baseBackoffMs: 10_000 },
  );
  assert.deepEqual(edgeRes.retried, ['edge-1']);
  assert.equal(edgeOutbox.get('edge-1')?.nextAttemptAt, new Date(MAX_DATE_MS).toISOString());
});

test('invalid maxAttempts falls back safely instead of retrying forever or dead-lettering early', async () => {
  const failing = { send: async () => ({ ok: false, error: 'fail' }) };

  // Store-level invalid opts.maxAttempts falls back to default (5).
  for (const badMax of [NaN, Infinity, -Infinity, 0, -3, 0.5]) {
    let now = 1_700_000_000_000;
    const outbox = openOutbox(null, { now: () => now, maxAttempts: badMax });
    outbox.enqueue({ id: 'm-1', channel: 'slack', kind: 'notify', payload: {} });
    for (let i = 0; i < 4; i++) {
      const r = await outbox.flush({ slack: failing }, { now, baseBackoffMs: 10 });
      assert.deepEqual(r.retried, ['m-1'], `expected retry on attempt ${i + 1} for maxAttempts=${badMax}`);
      now += 10 * 2 ** i;
    }
    const last = await outbox.flush({ slack: failing }, { now, baseBackoffMs: 10 });
    assert.deepEqual(last.deadLettered, ['m-1'], `expected dead_letter on attempt 5 for maxAttempts=${badMax}`);
  }

  // Flush-level invalid flushOpts.maxAttempts falls back to store maxAttempts (2).
  for (const badMax of [NaN, Infinity, -Infinity, 0, -1, 0.9]) {
    let now = 1_700_000_000_000;
    const outbox = openOutbox(null, { now: () => now, maxAttempts: 2 });
    outbox.enqueue({ id: 'f-1', channel: 'slack', kind: 'notify', payload: {} });
    const r1 = await outbox.flush({ slack: failing }, { now, maxAttempts: badMax, baseBackoffMs: 10 });
    assert.deepEqual(r1.retried, ['f-1']);
    now += 10;
    const r2 = await outbox.flush({ slack: failing }, { now, maxAttempts: badMax, baseBackoffMs: 10 });
    assert.deepEqual(r2.deadLettered, ['f-1']);
  }

  // Fractional maxAttempts >= 1 is floored to integer (2.9 -> 2).
  let now = 1_700_000_000_000;
  const outbox = openOutbox(null, { now: () => now, maxAttempts: 2.9 });
  outbox.enqueue({ id: 'frac-1', channel: 'slack', kind: 'notify', payload: {} });
  const r1 = await outbox.flush({ slack: failing }, { now, baseBackoffMs: 10 });
  assert.deepEqual(r1.retried, ['frac-1']);
  now += 10;
  const r2 = await outbox.flush({ slack: failing }, { now, baseBackoffMs: 10 });
  assert.deepEqual(r2.deadLettered, ['frac-1']);
});

test('createWebhookAdapter does not duplicate content-type header when opts.headers provides Content-Type in another case', async () => {
  const entry = {
    id: 'wh-ct',
    channel: 'slack',
    kind: 'notify',
    payload: { ok: true },
    status: 'pending',
    attempts: 0,
    createdAt: '2026-01-01T00:00:00.000Z',
  };

  for (const headerName of ['Content-Type', 'CONTENT-TYPE', 'content-type']) {
    let seenHeaders;
    const adapter = createWebhookAdapter('https://example.test/hook', {
      headers: { [headerName]: 'application/json; charset=utf-8', 'X-Trace': '1' },
      fetch: async (_url, init) => {
        seenHeaders = init.headers;
        return { ok: true, status: 200 };
      },
    });
    const res = await adapter.send(entry);
    assert.deepEqual(res, { ok: true });
    const ctKeys = Object.keys(seenHeaders).filter((k) => k.toLowerCase() === 'content-type');
    assert.deepEqual(ctKeys, [headerName]);
    assert.equal(seenHeaders[headerName], 'application/json; charset=utf-8');
    assert.equal(seenHeaders['X-Trace'], '1');
  }

  // Without a custom content-type header, the default lowercase header is added.
  let defaultHeaders;
  const defaultAdapter = createWebhookAdapter('https://example.test/hook', {
    headers: { 'X-Trace': '2' },
    fetch: async (_url, init) => {
      defaultHeaders = init.headers;
      return { ok: true, status: 200 };
    },
  });
  await defaultAdapter.send(entry);
  assert.equal(defaultHeaders['content-type'], 'application/json');
  assert.equal(defaultHeaders['X-Trace'], '2');
});

test('openOutbox rejects non-string, blank, NUL paths and non-plain-object options', async () => {
  for (const badPath of [0, 1, false, true, {}, [], new Date(), new Map(), Symbol('p')]) {
    assert.throws(() => openOutbox(badPath), TypeError);
    assert.throws(() => openOutbox(badPath, {}), TypeError);
  }
  for (const badPath of ['', ' ', '\t', '\n', '  \n\t ', '\0', 'a\0b', ' \0 ']) {
    assert.throws(() => openOutbox(badPath), TypeError, `expected TypeError for path ${JSON.stringify(badPath)}`);
  }

  class Opts {}
  for (const badOpts of [null, 1, 'opts', [], new Date(), new Map(), new Set(), /re/, new Opts()]) {
    assert.throws(() => openOutbox(null, badOpts), TypeError);
  }

  const nullProto = openOutbox(null, Object.create(null));
  assert.equal(nullProto.path, null);
  const entry = nullProto.enqueue({
    id: 'null-proto',
    channel: 'slack',
    kind: 'notify',
    payload: Object.assign(Object.create(null), { ok: true }),
  });
  assert.equal(entry.payload.ok, true);

  await withTmpDir(async (dir) => {
    const file = join(dir, 'outbox.jsonl');
    const outbox = openOutbox(file, { home: dir });
    assert.equal(outbox.path, file);
    assert.equal(openOutbox(undefined, { home: dir }).path, outboxPath(dir));
  });
});

test('enqueue rejects Date, RegExp, Map, and Set input or payload, and non-string createdAt', () => {
  const outbox = openOutbox(null);
  const exotic = [new Date(), /re/, new Map(), new Set()];
  for (const value of exotic) {
    assert.throws(() => outbox.enqueue(value), TypeError);
    assert.throws(
      () => outbox.enqueue({ id: 'x', channel: 'slack', kind: 'notify', payload: value }),
      TypeError,
    );
    assert.throws(
      () => outbox.enqueue({ id: 'x', channel: 'slack', kind: 'notify', payload: {}, createdAt: value }),
      TypeError,
    );
  }
  assert.throws(
    () => outbox.enqueue({ id: 'x', channel: 'slack', kind: 'notify', payload: {}, createdAt: '' }),
    TypeError,
  );
  assert.equal(outbox.list().length, 0);
});

test('non-function now callbacks and non-finite timestamps fall back without RangeError', async () => {
  const before = Date.now();
  for (const badNow of [NaN, Infinity, -Infinity, 1, 'now', null, {}, () => NaN, () => Infinity, () => -Infinity]) {
    const outbox = openOutbox(null, { now: badNow });
    const entry = outbox.enqueue({ id: 'n-1', channel: 'slack', kind: 'notify', payload: {} });
    const createdMs = Date.parse(entry.createdAt);
    assert.ok(Number.isFinite(createdMs), `createdAt not finite for now=${String(badNow)}`);
    assert.ok(createdMs >= before);

    const res = await outbox.flush(
      { slack: { send: async () => ({ ok: false, error: 'fail' }) } },
      { now: badNow, baseBackoffMs: 25 },
    );
    assert.deepEqual(res.retried, ['n-1']);
    const updated = outbox.get('n-1');
    assert.ok(Number.isFinite(Date.parse(updated.lastAttemptAt)));
    assert.ok(Number.isFinite(Date.parse(updated.nextAttemptAt)));
  }
});

test('list and flush tolerate nullish or non-object filter and flush options', async () => {
  const outbox = openOutbox(null);
  outbox.enqueue({ id: 'keep', channel: 'slack', kind: 'notify', payload: { n: 1 } });

  for (const filter of [null, undefined, 0, 1, 'pending', false, true]) {
    assert.equal(outbox.list(filter).length, 1);
    assert.equal(outbox.list(filter)[0].id, 'keep');
  }
  assert.deepEqual(outbox.list({ status: 'delivered' }), []);
  assert.equal(outbox.list({ status: 'pending' })[0].id, 'keep');

  const adapter = { send: async () => ({ ok: true, externalId: 'ok' }) };
  for (const flushOpts of [null, undefined, 0, 1, 'opts', false]) {
    const fresh = openOutbox(null);
    fresh.enqueue({ id: 'keep', channel: 'slack', kind: 'notify', payload: {} });
    const res = await fresh.flush({ slack: adapter }, flushOpts);
    assert.deepEqual(res.delivered, ['keep']);
  }
});

test('flush skips non-object adapter maps and adapters without a send function', async () => {
  const outbox = openOutbox(null);
  outbox.enqueue({ id: 'a-1', channel: 'slack', kind: 'notify', payload: {} });
  outbox.enqueue({ id: 'a-2', channel: 'other', kind: 'notify', payload: {} });

  for (const adapters of [null, undefined, 0, 1, 'slack', false, true]) {
    const res = await outbox.flush(adapters);
    assert.deepEqual(res.skipped, ['a-1', 'a-2']);
    assert.equal(outbox.get('a-1')?.attempts, 0);
  }

  const malformed = await outbox.flush({
    slack: { send: 'nope' },
    other: null,
    extra: { send: 1 },
    fn: () => ({ ok: true }),
  });
  assert.deepEqual(malformed.skipped, ['a-1', 'a-2']);
  assert.equal(outbox.get('a-1')?.status, 'pending');

  const nullProto = Object.create(null);
  nullProto.slack = { send: async () => ({ ok: true, externalId: 'np' }) };
  const delivered = await outbox.flush(nullProto);
  assert.deepEqual(delivered.delivered, ['a-1']);
  assert.deepEqual(delivered.skipped, ['a-2']);

  const exotic = openOutbox(null, { maxAttempts: 2, baseBackoffMs: 1 });
  exotic.enqueue({ id: 'ex-1', channel: 'slack', kind: 'notify', payload: {} });
  const badResponses = [new Date(), /re/, new Map(), new Set()];
  let i = 0;
  const first = await exotic.flush({
    slack: {
      async send() {
        return badResponses[i++];
      },
    },
  });
  assert.deepEqual(first.retried, ['ex-1']);
  assert.equal(exotic.get('ex-1')?.lastError, 'invalid adapter response');
});

test('createWebhookAdapter rejects non-plain options and unsafe URLs, and sanitizes method and headers', async () => {
  for (const badUrl of [null, undefined, 1, {}, [], ' ', '\t', '\n', '\0', 'https://example.test/\0hook', ' \0 ']) {
    assert.throws(() => createWebhookAdapter(badUrl), TypeError);
  }
  class Opts {}
  for (const badOpts of [null, 1, 'opts', [], new Date(), new Map(), new Set(), /re/, new Opts()]) {
    assert.throws(() => createWebhookAdapter('https://example.test/hook', badOpts), TypeError);
  }

  const entry = {
    id: 'wh-safe',
    channel: 'slack',
    kind: 'notify',
    payload: { ok: true },
    status: 'pending',
    attempts: 0,
    createdAt: '2026-01-01T00:00:00.000Z',
  };
  const cases = [
    { method: null, headers: null },
    { method: 1, headers: [] },
    { method: '', headers: 'nope' },
    { method: '   ', headers: new Date() },
    { method: '\0POST', headers: new Map([['X-A', '1']]) },
    { method: ' PUT ', headers: { 'X-N': 1, 'X-Ok': 'yes', 'content-type': 2 } },
  ];
  for (const opts of cases) {
    let seen;
    const adapter = createWebhookAdapter('https://example.test/hook', {
      ...opts,
      fetch: async (_url, init) => {
        seen = init;
        return { ok: true, status: 200 };
      },
    });
    const res = await adapter.send(entry);
    assert.deepEqual(res, { ok: true });
    assert.equal(typeof seen.method, 'string');
    assert.ok(seen.method.trim().length > 0);
    assert.equal(seen.method.includes('\0'), false);
    assert.equal(typeof seen.headers['content-type'], 'string');
    for (const value of Object.values(seen.headers)) {
      assert.equal(typeof value, 'string');
    }
  }

  let putInit;
  const putAdapter = createWebhookAdapter('https://example.test/hook', {
    method: ' PUT ',
    headers: { 'X-N': 1, 'X-Ok': 'yes' },
    fetch: async (_url, init) => {
      putInit = init;
      return { ok: true, status: 200 };
    },
  });
  await putAdapter.send(entry);
  assert.equal(putInit.method, 'PUT');
  assert.equal(putInit.headers['content-type'], 'application/json');
  assert.equal(putInit.headers['X-Ok'], 'yes');
  assert.equal(putInit.headers['X-N'], undefined);
});

const sampleEntry = {
  id: 'guard-1',
  channel: 'slack',
  kind: 'notify',
  payload: { ok: true },
  status: 'pending',
  attempts: 0,
  createdAt: '2026-01-01T00:00:00.000Z',
};

const throwingToString = () => ({
  toString() {
    throw new Error('toString');
  },
  valueOf() {
    throw new Error('valueOf');
  },
});

async function withInherited(key, value, run) {
  const descriptor = Object.getOwnPropertyDescriptor(Object.prototype, key);
  Object.defineProperty(Object.prototype, key, { value, configurable: true, enumerable: false });
  try {
    return await run();
  } finally {
    if (descriptor) Object.defineProperty(Object.prototype, key, descriptor);
    else delete Object.prototype[key];
  }
}

test('openOutbox and outboxPath throw TypeError for Symbol, NUL, and non-string home or supervisor', () => {
  for (const bad of [Symbol('home'), 1, null, {}, [], Object.create(null), 'a\0b', '\0']) {
    assert.throws(() => outboxPath(bad), TypeError);
    assert.throws(() => openOutbox(undefined, { home: bad }), TypeError);
    assert.throws(() => openOutbox(null, { home: bad }), TypeError);
  }
  for (const bad of [Symbol('sup'), 1, null, {}, [], Object.create(null), 'a\0b', '\0']) {
    assert.throws(() => outboxPath('/tmp/outbox-home', bad), TypeError);
    assert.throws(() => openOutbox(undefined, { home: '/tmp/outbox-home', supervisor: bad }), TypeError);
  }
  assert.throws(() => outboxPath('/tmp/outbox-home', ''), /invalid supervisor name/);
});

test('get and pending tolerate Symbol and non-string ids without throwing', () => {
  const outbox = openOutbox(null);
  outbox.enqueue({ id: 'keep', channel: 'slack', kind: 'notify', payload: { n: 1 } });
  for (const id of [Symbol('id'), 1, null, undefined, {}, [], Object.create(null), true]) {
    assert.equal(outbox.get(id), undefined);
  }
  assert.equal(outbox.get('keep')?.id, 'keep');
  for (const channel of [Symbol('c'), 1, {}, [], Object.create(null), true]) {
    assert.deepEqual(outbox.pending(channel), []);
  }
  assert.equal(outbox.pending().length, 1);
  assert.equal(outbox.pending('').length, 1);
  assert.equal(outbox.pending('slack')[0].id, 'keep');
  assert.deepEqual(outbox.pending('other'), []);
});

test('list and flush ignore non-plain filters and options, including Symbol and inherited fields', async () => {
  const outbox = openOutbox(null);
  outbox.enqueue({ id: 'keep', channel: 'slack', kind: 'notify', payload: { n: 1 } });
  const inheritedFilter = Object.create({ status: 'delivered', channel: 'nope', kind: 'nope' });
  const exotic = [inheritedFilter, [], new Date(), new Map(), new Set(), /re/, Symbol('f'), 1, 'pending', null];
  for (const filter of exotic) {
    assert.equal(outbox.list(filter).length, 1, `filter ${Object.prototype.toString.call(filter)}`);
  }
  const nullFilter = Object.assign(Object.create(null), { status: 'delivered' });
  assert.deepEqual(outbox.list(nullFilter), []);
  const nullKeep = Object.assign(Object.create(null), { status: 'pending', channel: 'slack', kind: 'notify' });
  assert.equal(outbox.list(nullKeep)[0].id, 'keep');

  const adapter = { send: async () => ({ ok: true, externalId: 'ok' }) };
  for (const flushOpts of [inheritedFilter, [], new Date(), new Map(), Symbol('o'), 1, 'opts']) {
    const fresh = openOutbox(null);
    fresh.enqueue({ id: 'keep', channel: 'slack', kind: 'notify', payload: {} });
    const res = await fresh.flush({ slack: adapter }, flushOpts);
    assert.deepEqual(res.delivered, ['keep']);
  }

  const scoped = openOutbox(null);
  scoped.enqueue({ id: 'keep', channel: 'slack', kind: 'notify', payload: {} });
  scoped.enqueue({ id: 'other', channel: 'other', kind: 'notify', payload: {} });
  const nullOpts = Object.assign(Object.create(null), { channel: 'slack' });
  const scopedRes = await scoped.flush({ slack: adapter, other: adapter }, nullOpts);
  assert.deepEqual(scopedRes.delivered, ['keep']);
  assert.deepEqual(scopedRes.skipped, []);
  assert.equal(scoped.get('other')?.status, 'pending');
  assert.equal(scoped.get('other')?.attempts, 0);
});

test('enqueue and options ignore prototype-inherited fields and accept Object.create(null)', async () => {
  const outbox = openOutbox(null);
  const inherited = Object.create({
    id: 'inherited',
    channel: 'slack',
    kind: 'notify',
    payload: { stolen: true },
    createdAt: '2020-01-01T00:00:00.000Z',
  });
  assert.throws(() => outbox.enqueue(inherited), TypeError);

  const nullInput = Object.assign(Object.create(null), {
    id: 'null-1',
    channel: 'slack',
    kind: 'notify',
    payload: Object.assign(Object.create(null), { ok: true }),
    createdAt: '2026-02-02T00:00:00.000Z',
  });
  const entry = outbox.enqueue(nullInput);
  assert.equal(entry.id, 'null-1');
  assert.equal(entry.createdAt, '2026-02-02T00:00:00.000Z');
  assert.equal(entry.payload.ok, true);

  const throwingId = {
    get id() {
      throw new TypeError('getter');
    },
    channel: 'slack',
    kind: 'notify',
    payload: {},
  };
  assert.throws(() => outbox.enqueue(throwingId), (err) => err instanceof TypeError && err.message === 'id must be a non-empty string');

  await withInherited('maxAttempts', 1, async () => {
    const guarded = openOutbox(null, {});
    guarded.enqueue({ id: 'm', channel: 'slack', kind: 'notify', payload: {} });
    const res = await guarded.flush({ slack: { send: async () => ({ ok: false, error: 'nope' }) } });
    assert.deepEqual(res.retried, ['m']);
    assert.equal(guarded.get('m')?.status, 'pending');
  });

  const nullOpts = Object.assign(Object.create(null), { maxAttempts: 1, baseBackoffMs: 5, maxBackoffMs: 5 });
  const nullOutbox = openOutbox(null, nullOpts);
  nullOutbox.enqueue({ id: 'n', channel: 'slack', kind: 'notify', payload: {} });
  const dead = await nullOutbox.flush({ slack: { send: async () => ({ ok: false, error: 'nope' }) } });
  assert.deepEqual(dead.deadLettered, ['n']);
});

test('flush ignores inherited send-result fields and stringifies non-Error throws', async () => {
  const outbox = openOutbox(null, { maxAttempts: 2, baseBackoffMs: 1 });
  outbox.enqueue({ id: 'inh', channel: 'slack', kind: 'notify', payload: {} });
  const inheritedOk = Object.create({ ok: true, error: 'inherited', externalId: 'inh' });
  const first = await outbox.flush({ slack: { send: async () => inheritedOk } });
  assert.deepEqual(first.retried, ['inh']);
  assert.equal(outbox.get('inh')?.lastError, 'invalid adapter response');
  assert.equal(outbox.get('inh')?.externalId, undefined);

  await withInherited('ok', true, async () => {
    await withInherited('externalId', 'proto-ext', async () => {
      await withInherited('error', 'proto-err', async () => {
        const fresh = openOutbox(null);
        fresh.enqueue({ id: 'plain', channel: 'slack', kind: 'notify', payload: {} });
        const res = await fresh.flush({ slack: { send: async () => ({}) } });
        assert.deepEqual(res.retried, ['plain']);
        const got = fresh.get('plain');
        assert.equal(got?.status, 'pending');
        assert.equal(Object.hasOwn(got, 'externalId'), false);
        assert.equal(got?.lastError, 'delivery failed');
      });
    });
  });

  const nullOk = Object.assign(Object.create(null), { ok: true, externalId: 'np-1' });
  const own = openOutbox(null, { maxAttempts: 1 });
  own.enqueue({ id: 'own', channel: 'slack', kind: 'notify', payload: {} });
  const ownRes = await own.flush({ slack: { send: async () => nullOk } });
  assert.deepEqual(ownRes.delivered, ['own']);
  assert.equal(own.get('own')?.externalId, 'np-1');

  const truthy = openOutbox(null, { maxAttempts: 1 });
  truthy.enqueue({ id: 't', channel: 'slack', kind: 'notify', payload: {} });
  const truthyRes = await truthy.flush({ slack: { send: async () => ({ ok: 1, error: 'no' }) } });
  assert.deepEqual(truthyRes.deadLettered, ['t']);
  assert.equal(truthy.get('t')?.lastError, 'no');

  const emptyId = openOutbox(null);
  emptyId.enqueue({ id: 'e', channel: 'slack', kind: 'notify', payload: {} });
  await emptyId.flush({ slack: { send: async () => ({ ok: true, externalId: '' }) } });
  assert.equal(emptyId.get('e')?.status, 'delivered');
  assert.equal(emptyId.get('e')?.externalId, undefined);

  const throws = [
    Symbol('boom'),
    Object.create(null),
    throwingToString(),
  ];
  for (let i = 0; i < throws.length; i++) {
    const box = openOutbox(null);
    box.enqueue({ id: `throw-${i}`, channel: 'slack', kind: 'notify', payload: {} });
    const res = await box.flush({ slack: { send: async () => { throw throws[i]; } } });
    assert.deepEqual(res.retried, [`throw-${i}`]);
    const lastError = box.get(`throw-${i}`)?.lastError;
    assert.equal(typeof lastError, 'string');
    assert.ok(lastError.length > 0);
    if (typeof throws[i] === 'symbol') assert.match(lastError, /Symbol\(boom\)/);
    else assert.equal(lastError, '[object Object]');
  }
});

test('createWebhookAdapter guards formatBody, malformed entries, non-Error throws, and bad fetch responses', async () => {
  const calls = [];
  const fetch = async (url, init) => {
    calls.push({ url, init });
    return { ok: true, status: 200, json: async () => ({ id: 'ext' }) };
  };

  for (const formatBody of [1, 'fn', true, {}, []]) {
    calls.length = 0;
    const adapter = createWebhookAdapter('https://example.test/hook', { formatBody, fetch });
    const res = await adapter.send(sampleEntry);
    assert.deepEqual(res, { ok: true, externalId: 'ext' });
    assert.deepEqual(JSON.parse(calls[0].init.body), {
      id: sampleEntry.id,
      channel: sampleEntry.channel,
      kind: sampleEntry.kind,
      payload: sampleEntry.payload,
      createdAt: sampleEntry.createdAt,
    });
  }

  await withInherited('formatBody', () => ({ injected: true }), async () => {
    calls.length = 0;
    const adapter = createWebhookAdapter('https://example.test/hook', { fetch });
    await adapter.send(sampleEntry);
    assert.equal(JSON.parse(calls[0].init.body).injected, undefined);
    assert.equal(JSON.parse(calls[0].init.body).id, sampleEntry.id);
  });

  const throwingBody = createWebhookAdapter('https://example.test/hook', {
    formatBody: () => {
      throw new Error('fmt');
    },
    fetch,
  });
  assert.deepEqual(await throwingBody.send(sampleEntry), { ok: false, error: 'fmt' });

  const circular = {};
  circular.self = circular;
  const circularAdapter = createWebhookAdapter('https://example.test/hook', {
    formatBody: () => circular,
    fetch,
  });
  const circularRes = await circularAdapter.send(sampleEntry);
  assert.equal(circularRes.ok, false);
  assert.equal(typeof circularRes.error, 'string');
  assert.match(circularRes.error, /circular/i);

  const bigIntAdapter = createWebhookAdapter('https://example.test/hook', {
    formatBody: () => ({ n: 1n }),
    fetch,
  });
  const bigIntRes = await bigIntAdapter.send(sampleEntry);
  assert.equal(bigIntRes.ok, false);
  assert.equal(typeof bigIntRes.error, 'string');
  assert.match(bigIntRes.error, /BigInt|bigint/);

  const plain = createWebhookAdapter('https://example.test/hook', { fetch: async () => ({ ok: true, status: 200 }) });
  for (const entry of [null, undefined, Symbol('e'), 1, 'entry', [], new Date(), new Map()]) {
    const res = await plain.send(entry);
    assert.equal(res.ok, false);
    assert.equal(typeof res.error, 'string');
  }
  const nullEntry = Object.assign(Object.create(null), {
    id: 'np',
    channel: 'slack',
    kind: 'notify',
    payload: { ok: true },
    createdAt: '2026-01-01T00:00:00.000Z',
  });
  let nullBody;
  const nullAdapter = createWebhookAdapter('https://example.test/hook', {
    fetch: async (_url, init) => {
      nullBody = init.body;
      return { ok: true, status: 200, json: async () => Object.assign(Object.create(null), { id: 'from-null' }) };
    },
  });
  assert.deepEqual(await nullAdapter.send(nullEntry), { ok: true, externalId: 'from-null' });
  assert.equal(JSON.parse(nullBody).id, 'np');

  await withInherited('id', 'proto-id', async () => {
    const adapter = createWebhookAdapter('https://example.test/hook', {
      fetch: async () => ({ ok: true, status: 200, json: async () => ({}) }),
    });
    assert.deepEqual(await adapter.send(sampleEntry), { ok: true });
  });

  const badResponses = [
    null,
    undefined,
    1,
    'nope',
    Symbol('res'),
    { ok: false, status: Symbol('st') },
    { ok: false, status: Object.create(null) },
    { ok: false, status: throwingToString() },
  ];
  for (const response of badResponses) {
    const adapter = createWebhookAdapter('https://example.test/hook', { fetch: async () => response });
    const res = await adapter.send(sampleEntry);
    assert.equal(res.ok, false);
    assert.equal(typeof res.error, 'string');
    assert.ok(res.error.length > 0);
  }

  const throws = [Symbol('fetch'), Object.create(null), throwingToString()];
  for (const thrown of throws) {
    const adapter = createWebhookAdapter('https://example.test/hook', {
      fetch: async () => {
        throw thrown;
      },
    });
    const res = await adapter.send(sampleEntry);
    assert.equal(res.ok, false);
    assert.equal(typeof res.error, 'string');
    if (typeof thrown === 'symbol') assert.match(res.error, /Symbol\(fetch\)/);
    else assert.equal(res.error, '[object Object]');
  }

  const poisoned = JSON.parse('{"__proto__": {"polluted": "yes"}, "X-Ok": "yes"}');
  let seenHeaders;
  const headerAdapter = createWebhookAdapter('https://example.test/hook', {
    headers: poisoned,
    fetch: async (_url, init) => {
      seenHeaders = init.headers;
      return { ok: true, status: 200 };
    },
  });
  assert.deepEqual(await headerAdapter.send(sampleEntry), { ok: true });
  assert.equal(Object.getPrototypeOf(seenHeaders), Object.prototype);
  assert.equal(seenHeaders.polluted, undefined);
  assert.equal(Object.prototype.polluted, undefined);
  assert.equal(seenHeaders['X-Ok'], 'yes');
  assert.equal(seenHeaders['content-type'], 'application/json');
  assert.equal(Object.hasOwn(seenHeaders, '__proto__'), false);
});
