import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { main } from '../runtime/cli.ts';
import { openOutbox, outboxPath } from '../runtime/outbox.ts';
import { addProject, dataRoot, emptyState, saveState, supervisorConfigPath } from '../runtime/registry.ts';
import { supervise } from '../runtime/supervisor.ts';
import { openSupervisorInbox } from '../runtime/supervisor-inbox.ts';
import { createDefaultOutboxSink, loadWebhookAdapters } from '../runtime/supervisor-outbox.ts';

function fakeBinding(decide = () => 'Noted.\n```roundtable-directives\n{"actions":[{"type":"hold","reason":"ok"}]}\n```\n') {
  const calls = [];
  const adapter = {
    name: 'fake',
    supportsJsonSchema: false,
    async run() {
      throw new Error('lane harness should not run inside supervisor');
    },
    async runSession(request) {
      calls.push(request);
      return {
        ok: true,
        sessionId: request.sessionId,
        text: decide(request, calls.length),
        retryable: false,
        timedOut: false,
        tokens: { input: 1, output: 1, thinking: 0, cacheRead: 0, total: 2 },
      };
    },
  };
  return { calls, binding: { adapter, model: 'fake-model', worktree: tmpdir() } };
}

async function startWebhookServer(handler) {
  const received = [];
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const raw = Buffer.concat(chunks).toString('utf8');
    const body = raw ? JSON.parse(raw) : null;
    received.push({ url: req.url, method: req.method, headers: req.headers, body });
    if (handler) {
      await handler(req, res, body);
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end('{"ok":true}');
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  const baseUrl = `http://127.0.0.1:${address.port}`;
  return {
    baseUrl,
    received,
    close: () => new Promise((resolve, reject) => server.close((err) => (err ? reject(err) : resolve()))),
  };
}

function captureStream() {
  let text = '';
  return {
    stream: {
      write(chunk) {
        text += String(chunk);
        return true;
      },
    },
    text: () => text,
  };
}

test('openOutbox persists idempotently and flush leaves unconfigured channels queued', async () => {
  const home = mkdtempSync(join(tmpdir(), 'rt-outbox-unit-'));
  try {
    let now = 1_700_000_000_000;
    const outbox = openOutbox(outboxPath(home), { now: () => now });
    const first = outbox.enqueue({ id: 'n1', channel: 'slack', kind: 'ask', payload: { issue: 1 } });
    assert.equal(first.id, 'n1');
    assert.equal(first.status, 'pending');
    const dup = outbox.enqueue({ id: 'n1', channel: 'slack', kind: 'ask', payload: { issue: 1 } });
    assert.equal(dup.id, 'n1');
    assert.equal(outbox.list().length, 1);
    const second = outbox.enqueue({ id: 'n2', channel: 'telegram', kind: 'block', payload: { issue: 2 } });
    assert.equal(second.id, 'n2');

    const reopened = openOutbox(outboxPath(home), { now: () => now + 1000 });
    assert.equal(reopened.list().length, 2);
    assert.equal(reopened.pending().length, 2);

    const deliveredIds = [];
    const flushRes = await reopened.flush({
      slack: {
        async send(entry) {
          deliveredIds.push(entry.id);
          return { ok: true };
        },
      },
    });
    assert.deepEqual(deliveredIds, ['n1']);
    assert.deepEqual(flushRes.delivered, ['n1']);
    assert.deepEqual(flushRes.skipped, ['n2']);
    assert.deepEqual(flushRes.retried, []);
    assert.deepEqual(flushRes.deadLettered, []);

    const afterReopen = openOutbox(outboxPath(home));
    assert.equal(afterReopen.get('n1')?.status, 'delivered');
    assert.equal(afterReopen.get('n2')?.status, 'pending');
    assert.deepEqual(afterReopen.pending().map((e) => e.id), ['n2']);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('supervise wires default openOutbox and flushes via SOLOSTEWARD_WEBHOOK_URL idempotently', async () => {
  const home = mkdtempSync(join(tmpdir(), 'rt-sup-outbox-env-'));
  const webhook = await startWebhookServer();
  try {
    await addProject(home, { slug: 'acme__app', owner: 'acme', repo: 'app', checkout: home });
    const inbox = openSupervisorInbox(home, { now: () => 1_700_000_000_000 });
    const ask = inbox.enqueue({
      kind: 'ask',
      issue: 12,
      slug: 'acme__app',
      channel: 'slack',
      ask: { question: 'Deploy?', options: ['yes', 'no'], defaultOption: 'yes', reason: 'gate' },
    });
    const block = inbox.enqueue({
      kind: 'block',
      issue: 13,
      slug: 'acme__app',
      reason: 'conflict',
    });

    const harness = fakeBinding();
    const code = await supervise({
      home,
      once: true,
      env: { SOLOSTEWARD_WEBHOOK_URL: `${webhook.baseUrl}/hook` },
      now: () => 1_700_000_001_000,
      supervisorBinding: harness.binding,
    });
    assert.equal(code, 0);
    assert.equal(webhook.received.length, 2);
    assert.deepEqual(
      webhook.received.map((r) => r.body.id),
      [`notice:${ask.id}`, `notice:${block.id}`],
    );

    const stored = openOutbox(outboxPath(home));
    assert.equal(stored.list().length, 2);
    assert.equal(stored.pending().length, 0);

    // Second wake with same pending notices must not re-send to webhook
    const code2 = await supervise({
      home,
      once: true,
      env: { SOLOSTEWARD_WEBHOOK_URL: `${webhook.baseUrl}/hook` },
      now: () => 1_700_000_002_000,
      supervisorBinding: harness.binding,
    });
    assert.equal(code2, 0);
    assert.equal(webhook.received.length, 2);
  } finally {
    await webhook.close();
    rmSync(home, { recursive: true, force: true });
  }
});

test('supervise routes channel webhooks from supervisor.json and leaves unconfigured channels queued', async () => {
  const home = mkdtempSync(join(tmpdir(), 'rt-sup-outbox-cfg-'));
  const slackHook = await startWebhookServer();
  try {
    await addProject(home, { slug: 'acme__app', owner: 'acme', repo: 'app', checkout: home });
    writeFileSync(
      join(dataRoot(home), 'supervisor.json'),
      JSON.stringify({
        channels: {
          slack: {
            url: `${slackHook.baseUrl}/slack`,
            headers: { 'x-rt-token': 'secret-1' },
          },
        },
      }),
    );

    const inbox = openSupervisorInbox(home, { now: () => 1_700_000_000_000 });
    const slackNotice = inbox.enqueue({
      kind: 'ask',
      issue: 21,
      slug: 'acme__app',
      channel: 'slack',
      ask: { question: 'Merge?', options: ['yes', 'no'], defaultOption: 'yes', reason: 'review' },
    });
    const defaultNotice = inbox.enqueue({
      kind: 'block',
      issue: 22,
      slug: 'acme__app',
      reason: 'ci failed',
    });

    const harness = fakeBinding();
    const code = await supervise({
      home,
      once: true,
      env: {},
      now: () => 1_700_000_001_000,
      supervisorBinding: harness.binding,
    });
    assert.equal(code, 0);
    assert.equal(slackHook.received.length, 1);
    assert.equal(slackHook.received[0].body.id, `notice:${slackNotice.id}`);
    assert.equal(slackHook.received[0].headers['x-rt-token'], 'secret-1');

    const stored = openOutbox(outboxPath(home));
    assert.equal(stored.get(`notice:${slackNotice.id}`)?.status, 'delivered');
    assert.equal(stored.get(`notice:${defaultNotice.id}`)?.status, 'pending');
    assert.deepEqual(stored.pending().map((e) => e.id), [`notice:${defaultNotice.id}`]);
  } finally {
    await slackHook.close();
    rmSync(home, { recursive: true, force: true });
  }
});

test('supervise flush is best-effort on webhook errors and retries on next wake', async () => {
  const home = mkdtempSync(join(tmpdir(), 'rt-sup-outbox-retry-'));
  let failMode = true;
  const webhook = await startWebhookServer((_req, res) => {
    if (failMode) {
      res.writeHead(502);
      res.end('bad gateway');
      return;
    }
    res.writeHead(200);
    res.end('ok');
  });
  try {
    await addProject(home, { slug: 'acme__app', owner: 'acme', repo: 'app', checkout: home });
    const inbox = openSupervisorInbox(home, { now: () => 1_700_000_000_000 });
    const block = inbox.enqueue({
      kind: 'block',
      issue: 31,
      slug: 'acme__app',
      reason: 'stuck',
    });

    const notes = [];
    const harness = fakeBinding();
    const code1 = await supervise({
      home,
      once: true,
      env: { SOLOSTEWARD_WEBHOOK_URL: `${webhook.baseUrl}/hook` },
      now: () => 1_700_000_001_000,
      supervisorBinding: harness.binding,
      onNote: (line) => { notes.push(line); },
    });
    assert.equal(code1, 0);
    assert.equal(webhook.received.length, 1);
    assert.ok(notes.some((n) => n.includes('outbox delivery failed') && n.includes('HTTP 502')));
    assert.equal(openOutbox(outboxPath(home)).pending().length, 1);

    // Network error via injected fetch also never throws
    const codeNetErr = await supervise({
      home,
      once: true,
      env: { SOLOSTEWARD_WEBHOOK_URL: `${webhook.baseUrl}/hook` },
      now: () => 1_700_000_002_000,
      supervisorBinding: harness.binding,
      fetch: async () => {
        throw new Error('ECONNREFUSED');
      },
      onNote: (line) => { notes.push(line); },
    });
    assert.equal(codeNetErr, 0);
    assert.ok(notes.some((n) => n.includes('ECONNREFUSED')));
    assert.equal(openOutbox(outboxPath(home)).pending().length, 1);

    // Recovery on next wake delivers the pending entry
    failMode = false;
    const code2 = await supervise({
      home,
      once: true,
      env: { SOLOSTEWARD_WEBHOOK_URL: `${webhook.baseUrl}/hook` },
      now: () => 1_700_000_005_000,
      supervisorBinding: harness.binding,
    });
    assert.equal(code2, 0);
    assert.equal(webhook.received.length, 2);
    assert.equal(webhook.received[1].body.id, `notice:${block.id}`);
    assert.equal(openOutbox(outboxPath(home)).pending().length, 0);
  } finally {
    await webhook.close();
    rmSync(home, { recursive: true, force: true });
  }
});

test('cli supervise and status work cleanly with no webhook configured', async () => {
  const home = mkdtempSync(join(tmpdir(), 'rt-cli-outbox-nowebhook-'));
  try {
    const project = await addProject(home, { slug: 'acme__app', owner: 'acme', repo: 'app', checkout: home });
    await saveState(home, project.slug, emptyState(1));
    const inbox = openSupervisorInbox(home, { now: () => 1_700_000_000_000 });
    const notice = inbox.enqueue({
      kind: 'block',
      issue: 41,
      slug: project.slug,
      reason: 'waiting on owner',
    });

    const harness = fakeBinding();
    const stdout = captureStream();
    const stderr = captureStream();
    const superviseCode = await main(['supervise'], {
      home,
      cwd: home,
      env: {},
      runOnce: true,
      now: () => 1_700_000_001_000,
      supervisorBinding: harness.binding,
      stdout: stdout.stream,
      stderr: stderr.stream,
    });
    assert.equal(superviseCode, 0);
    assert.equal(stderr.text(), '');

    const outbox = openOutbox(outboxPath(home));
    assert.deepEqual(outbox.pending().map((e) => e.id), [`notice:${notice.id}`]);

    const statusOut = captureStream();
    const statusErr = captureStream();
    const statusCode = await main(['status'], {
      home,
      cwd: home,
      env: {},
      stdout: statusOut.stream,
      stderr: statusErr.stream,
    });
    assert.equal(statusCode, 0);
    assert.equal(statusErr.text(), '');
    assert.match(statusOut.text(), /acme\/app/);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('loadWebhookAdapters skips invalid channel, webhookUrl, and env URLs with best-effort onNote', async () => {
  const home = mkdtempSync(join(tmpdir(), 'rt-outbox-invalid-url-'));
  try {
    const root = dataRoot(home);
    mkdirSync(root, { recursive: true });
    writeFileSync(
      join(root, 'supervisor.json'),
      JSON.stringify({
        webhookUrl: 'ftp://invalid.example.com/default',
        channels: {
          slack: 'https://hooks.example.com/slack',
          broken: 'not-a-valid-url',
          default: 'https://hooks.example.com/default',
        },
      }),
    );

    const notes = [];
    const adapters = await loadWebhookAdapters(
      home,
      { SOLOSTEWARD_WEBHOOK_URL: '://malformed-env-url' },
      {
        onNote: (line) => {
          notes.push(line);
        },
      },
    );

    assert.ok(adapters.slack);
    assert.ok(adapters.default);
    assert.equal(adapters.broken, undefined);
    assert.ok(notes.some((n) => n.includes('channel broken')));
    assert.ok(notes.some((n) => n.includes('SOLOSTEWARD_WEBHOOK_URL')));

    // Swallows errors thrown by onNote and skips invalid webhookUrl
    writeFileSync(
      join(root, 'supervisor.json'),
      JSON.stringify({
        webhookUrl: 'ftp://invalid.example.com/default',
        channels: {
          slack: 'https://hooks.example.com/slack',
        },
      }),
    );
    const adaptersWithThrowingNote = await loadWebhookAdapters(
      home,
      {},
      {
        onNote: () => {
          throw new Error('note sink failed');
        },
      },
    );
    assert.ok(adaptersWithThrowingNote.slack);
    assert.equal(adaptersWithThrowingNote.default, undefined);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('createDefaultOutboxSink().flush() skips invalid webhook URLs and still delivers valid channels', async () => {
  const home = mkdtempSync(join(tmpdir(), 'rt-outbox-flush-invalid-url-'));
  const slackHook = await startWebhookServer();
  try {
    mkdirSync(dataRoot(home), { recursive: true });
    writeFileSync(
      join(dataRoot(home), 'supervisor.json'),
      JSON.stringify({
        channels: {
          slack: `${slackHook.baseUrl}/slack`,
          broken: 'not-a-valid-url',
        },
      }),
    );

    const notes = [];
    const sink = createDefaultOutboxSink(home, {
      env: { SOLOSTEWARD_WEBHOOK_URL: 'ftp://unsupported.example.com/hook' },
      now: () => 1_700_000_000_000,
      onNote: (line) => {
        notes.push(line);
      },
    });

    sink.enqueue({ id: 'n-slack', channel: 'slack', kind: 'ask', payload: { issue: 1 } });
    sink.enqueue({ id: 'n-broken', channel: 'broken', kind: 'block', payload: { issue: 2 } });

    const res = await sink.flush();
    assert.deepEqual(res.delivered, ['n-slack']);
    assert.deepEqual(res.skipped, ['n-broken']);
    assert.deepEqual(res.retried, []);
    assert.deepEqual(res.deadLettered, []);
    assert.equal(slackHook.received.length, 1);
    assert.equal(slackHook.received[0].body.id, 'n-slack');
    assert.ok(notes.some((n) => n.includes('channel broken')));
    assert.ok(notes.some((n) => n.includes('SOLOSTEWARD_WEBHOOK_URL')));

    const stored = openOutbox(outboxPath(home));
    assert.equal(stored.get('n-slack')?.status, 'delivered');
    assert.equal(stored.get('n-broken')?.status, 'pending');
  } finally {
    await slackHook.close();
    rmSync(home, { recursive: true, force: true });
  }
});

test('loadWebhookAdapters uses null-prototype map and guards __proto__ channels and headers', async () => {
  const home = mkdtempSync(join(tmpdir(), 'rt-outbox-proto-load-'));
  const sent = [];
  try {
    mkdirSync(dataRoot(home), { recursive: true });
    writeFileSync(
      join(dataRoot(home), 'supervisor.json'),
      '{"channels":{"__proto__":"https://hooks.example.com/proto","slack":{"url":"https://hooks.example.com/slack","headers":{"__proto__":"polluted-value","x-token":"abc"}}}}',
    );

    const adapters = await loadWebhookAdapters(
      home,
      {},
      {
        fetch: async (url, init) => {
          sent.push({ url, headers: init.headers });
          return { ok: true, status: 200 };
        },
      },
    );

    assert.equal(Object.getPrototypeOf(adapters), null);
    assert.equal(Object.hasOwn(adapters, '__proto__'), true);
    assert.equal(Object.hasOwn(adapters, 'toString'), false);
    assert.equal(({}).polluted, undefined);

    const dummyEntry = {
      id: 'e1',
      channel: 'slack',
      kind: 'ask',
      payload: {},
      status: 'pending',
      attempts: 0,
      createdAt: new Date(0).toISOString(),
    };
    await adapters.slack.send(dummyEntry);
    await adapters['__proto__'].send({ ...dummyEntry, id: 'e2', channel: '__proto__' });

    assert.equal(sent.length, 2);
    assert.equal(sent[0].url, 'https://hooks.example.com/slack');
    assert.equal(sent[0].headers['x-token'], 'abc');
    assert.equal(Object.getPrototypeOf(sent[0].headers), Object.prototype);
    assert.equal(sent[1].url, 'https://hooks.example.com/proto');
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('createDefaultOutboxSink().flush() falls back to default for Object.prototype and __proto__ channels', async () => {
  const home = mkdtempSync(join(tmpdir(), 'rt-outbox-proto-fallback-'));
  const delivered = [];
  try {
    mkdirSync(dataRoot(home), { recursive: true });
    writeFileSync(
      join(dataRoot(home), 'supervisor.json'),
      JSON.stringify({
        channels: {
          default: 'https://hooks.example.com/default',
        },
      }),
    );

    const sink = createDefaultOutboxSink(home, {
      now: () => 1_700_000_000_000,
      fetch: async (url, init) => {
        delivered.push({ url, body: JSON.parse(init.body) });
        return { ok: true, status: 200 };
      },
    });

    sink.enqueue({ id: 'n-toString', channel: 'toString', kind: 'ask', payload: { issue: 1 } });
    sink.enqueue({ id: 'n-constructor', channel: 'constructor', kind: 'ask', payload: { issue: 2 } });
    sink.enqueue({ id: 'n-proto', channel: '__proto__', kind: 'ask', payload: { issue: 3 } });

    const res = await sink.flush();
    assert.deepEqual(res.delivered, ['n-toString', 'n-constructor', 'n-proto']);
    assert.deepEqual(res.skipped, []);
    assert.deepEqual(res.retried, []);
    assert.deepEqual(res.deadLettered, []);
    assert.deepEqual(
      delivered.map((d) => [d.url, d.body.channel]),
      [
        ['https://hooks.example.com/default', 'toString'],
        ['https://hooks.example.com/default', 'constructor'],
        ['https://hooks.example.com/default', '__proto__'],
      ],
    );
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('loadWebhookAdapters trims header keys, drops blank and CR/LF headers, and omits empty headers', async () => {
  const home = mkdtempSync(join(tmpdir(), 'rt-outbox-headers-sanitize-'));
  const sent = [];
  try {
    mkdirSync(dataRoot(home), { recursive: true });
    writeFileSync(
      join(dataRoot(home), 'supervisor.json'),
      JSON.stringify({
        channels: {
          clean: {
            url: 'https://hooks.example.com/clean',
            headers: {
              ' x-trimmed ': 'ok-value',
              '   ': 'blank-key',
              'x-bad-key\r\n': 'v1',
              'x-bad\nkey': 'v2',
              'x-bad-val-lf': 'line1\nline2',
              'x-bad-val-cr': 'line1\rline2',
            },
          },
          allBad: {
            url: 'https://hooks.example.com/all-bad',
            headers: {
              '   ': 'blank',
              'x-crlf': 'a\r\nb',
            },
          },
        },
      }),
    );

    const adapters = await loadWebhookAdapters(
      home,
      {},
      {
        fetch: async (url, init) => {
          sent.push({ url, headers: init.headers });
          return { ok: true, status: 200 };
        },
      },
    );

    const baseEntry = {
      id: 'h1',
      channel: 'clean',
      kind: 'ask',
      payload: {},
      status: 'pending',
      attempts: 0,
      createdAt: new Date(0).toISOString(),
    };
    await adapters.clean.send(baseEntry);
    await adapters.allBad.send({ ...baseEntry, id: 'h2', channel: 'allBad' });

    assert.equal(sent.length, 2);
    assert.equal(sent[0].headers['x-trimmed'], 'ok-value');
    assert.equal(sent[0].headers[' x-trimmed '], undefined);
    assert.equal(sent[0].headers['   '], undefined);
    assert.equal(sent[0].headers['x-bad-key\r\n'], undefined);
    assert.equal(sent[0].headers['x-bad\nkey'], undefined);
    assert.equal(sent[0].headers['x-bad-val-lf'], undefined);
    assert.equal(sent[0].headers['x-bad-val-cr'], undefined);
    assert.equal(sent[1].headers['   '], undefined);
    assert.equal(sent[1].headers['x-crlf'], undefined);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('loadWebhookAdapters trims channel names, ignores blank channels, and respects trimmed default', async () => {
  const home = mkdtempSync(join(tmpdir(), 'rt-outbox-channel-trim-'));
  const sent = [];
  try {
    mkdirSync(dataRoot(home), { recursive: true });
    writeFileSync(
      join(dataRoot(home), 'supervisor.json'),
      JSON.stringify({
        webhookUrl: 'https://hooks.example.com/fallback-url',
        channels: {
          '   ': 'https://hooks.example.com/blank',
          ' default ': 'https://hooks.example.com/padded-default',
          ' slack ': 'https://hooks.example.com/padded-slack',
        },
      }),
    );

    const adapters = await loadWebhookAdapters(
      home,
      {},
      {
        fetch: async (url) => {
          sent.push(url);
          return { ok: true, status: 200 };
        },
      },
    );

    assert.equal(Object.hasOwn(adapters, ''), false);
    assert.equal(Object.hasOwn(adapters, '   '), false);
    assert.equal(Object.hasOwn(adapters, ' default '), false);
    assert.equal(Object.hasOwn(adapters, ' slack '), false);
    assert.ok(adapters.default);
    assert.ok(adapters.slack);

    const entry = {
      id: 'c1',
      channel: 'default',
      kind: 'ask',
      payload: {},
      status: 'pending',
      attempts: 0,
      createdAt: new Date(0).toISOString(),
    };
    await adapters.default.send(entry);
    await adapters.slack.send({ ...entry, id: 'c2', channel: 'slack' });

    assert.deepEqual(sent, [
      'https://hooks.example.com/padded-default',
      'https://hooks.example.com/padded-slack',
    ]);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('loadWebhookAdapters and createDefaultOutboxSink ignore blank supervisor overrides and invalid timeoutMs', async () => {
  const home = mkdtempSync(join(tmpdir(), 'rt-outbox-sup-timeout-'));
  try {
    mkdirSync(dataRoot(home), { recursive: true });
    writeFileSync(
      join(dataRoot(home), 'supervisor.json'),
      JSON.stringify({
        channels: {
          default: 'https://hooks.example.com/default',
        },
      }),
    );
    const opsConfigPath = supervisorConfigPath(home, 'ops');
    mkdirSync(join(opsConfigPath, '..'), { recursive: true });
    writeFileSync(
      opsConfigPath,
      JSON.stringify({
        channels: {
          ops: 'https://hooks.example.com/ops',
        },
      }),
    );

    const signals = [];
    for (const badTimeout of [0, -50, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
      const adapters = await loadWebhookAdapters(
        home,
        {},
        {
          supervisor: '   ',
          timeoutMs: badTimeout,
          fetch: async (_url, init) => {
            signals.push(init.signal);
            return { ok: true, status: 200 };
          },
        },
      );
      assert.ok(adapters.default);
      assert.equal(adapters.ops, undefined);
      await adapters.default.send({
        id: `t-${String(badTimeout)}`,
        channel: 'default',
        kind: 'ask',
        payload: {},
        status: 'pending',
        attempts: 0,
        createdAt: new Date(0).toISOString(),
      });
    }
    assert.equal(signals.length, 5);
    for (const sig of signals) {
      assert.ok(sig instanceof AbortSignal);
    }

    // Padded supervisor override trims and loads ops config
    const opsAdapters = await loadWebhookAdapters(home, {}, { supervisor: ' ops ' });
    assert.ok(opsAdapters.ops);

    // Blank supervisor on createDefaultOutboxSink uses the default outbox path
    const sink = createDefaultOutboxSink(home, {
      supervisor: '   ',
      timeoutMs: -1,
      now: () => 1_700_000_000_000,
      fetch: async () => ({ ok: true, status: 200 }),
    });
    sink.enqueue({ id: 'n-blank-sup', channel: 'default', kind: 'ask', payload: { issue: 7 } });
    const defaultOutbox = openOutbox(outboxPath(home));
    assert.equal(defaultOutbox.get('n-blank-sup')?.status, 'pending');
    const res = await sink.flush();
    assert.deepEqual(res.delivered, ['n-blank-sup']);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('onNote messages for invalid webhook labels and delivery failures are sanitized to one line', async () => {
  const home = mkdtempSync(join(tmpdir(), 'rt-outbox-oneline-notes-'));
  try {
    mkdirSync(dataRoot(home), { recursive: true });
    writeFileSync(
      join(dataRoot(home), 'supervisor.json'),
      JSON.stringify({
        channels: {
          'bad\nchan\r\nname': 'not-a-valid-url',
          default: 'https://hooks.example.com/default',
        },
      }),
    );

    const notes = [];
    const sink = createDefaultOutboxSink(home, {
      now: () => 1_700_000_000_000,
      fetch: async () => {
        throw new Error('line1\nline2\r\nline3');
      },
      onNote: (line) => {
        notes.push(line);
      },
    });
    sink.enqueue({
      id: 'id-1\nline2',
      channel: 'ch-1\r\nline2',
      kind: 'block',
      payload: { issue: 99 },
    });

    const res = await sink.flush();
    assert.deepEqual(res.retried, ['id-1\nline2']);
    assert.ok(notes.length >= 2);
    for (const note of notes) {
      assert.doesNotMatch(note, /[\r\n]/);
    }
    assert.ok(notes.some((n) => n.includes('channel bad chan name')));
    assert.ok(notes.some((n) => n.includes('id-1 line2 -> ch-1 line2') && n.includes('line1 line2 line3')));
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
