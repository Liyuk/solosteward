import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';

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

function assertHomeTypeError(err) {
  assert.equal(err instanceof TypeError, true);
  assert.match(err.message, /home must be a non-empty string without NUL/);
  return true;
}

function assertOptionsTypeError(err) {
  assert.equal(err instanceof TypeError, true);
  assert.match(err.message, /options must be a plain object/);
  return true;
}

test('loadWebhookAdapters and createDefaultOutboxSink reject bad home and trim padded home', async () => {
  const home = mkdtempSync(join(tmpdir(), 'rt-outbox-home-guard-'));
  const padded = `  ${home}  `;
  try {
    mkdirSync(dataRoot(home), { recursive: true });
    writeFileSync(
      join(dataRoot(home), 'supervisor.json'),
      JSON.stringify({ channels: { slack: 'https://hooks.example.com/slack' } }),
    );

    for (const bad of [undefined, null, 1, false, '', '   ', '\t\n', '\0', ' \0 ', `ok\0`, [], {}, new Date(), Symbol('home'), Object.create(null)]) {
      await assert.rejects(() => loadWebhookAdapters(bad, {}, {}), assertHomeTypeError);
      assert.throws(() => createDefaultOutboxSink(bad, {}), assertHomeTypeError);
    }

    const adapters = await loadWebhookAdapters(padded, {}, {});
    assert.ok(adapters.slack);
    assert.equal(existsSync(supervisorConfigPath(padded)), false);

    const sink = createDefaultOutboxSink(padded, {
      now: () => 1_700_000_000_000,
      fetch: async () => ({ ok: true, status: 200 }),
    });
    sink.enqueue({ id: 'n-padded', channel: 'slack', kind: 'ask', payload: { issue: 1 } });
    assert.equal(openOutbox(outboxPath(home)).get('n-padded')?.status, 'pending');
    assert.equal(existsSync(outboxPath(padded)), false);
    const res = await sink.flush();
    assert.deepEqual(res.delivered, ['n-padded']);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('loadWebhookAdapters and createDefaultOutboxSink reject null and non-plain options', async () => {
  const home = mkdtempSync(join(tmpdir(), 'rt-outbox-options-guard-'));
  try {
    const badOptions = [null, 1, 'opts', true, [], new Date(), /re/, new Map(), new Set(), () => {}, Symbol('opts')];
    for (const options of badOptions) {
      await assert.rejects(() => loadWebhookAdapters(home, {}, options), assertOptionsTypeError);
      assert.throws(() => createDefaultOutboxSink(home, options), assertOptionsTypeError);
      assert.equal(existsSync(outboxPath(home)), false);
    }

    const nullProto = Object.create(null);
    nullProto.timeoutMs = 50;
    const adapters = await loadWebhookAdapters(home, {}, nullProto);
    assert.deepEqual(adapters, Object.create(null));
    const sink = createDefaultOutboxSink(home, Object.assign(Object.create(null), {
      now: () => 1_700_000_000_000,
    }));
    sink.enqueue({ id: 'n-null-proto', channel: 'slack', kind: 'ask', payload: { issue: 1 } });
    assert.equal(openOutbox(outboxPath(home)).get('n-null-proto')?.id, 'n-null-proto');
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('loadWebhookAdapters treats bad env as empty, ignores inherited urls, and defaults undefined to process.env', async () => {
  const home = mkdtempSync(join(tmpdir(), 'rt-outbox-env-guard-'));
  const soloKey = 'SOLOSTEWARD_WEBHOOK_URL';
  const roundKey = 'ROUNDTABLE_WEBHOOK_URL';
  try {
    mkdirSync(dataRoot(home), { recursive: true });
    const calls = [];
    const fetch = async (url) => {
      calls.push(url);
      return { ok: true, status: 200 };
    };
    const entry = {
      id: 'e1',
      channel: 'default',
      kind: 'ask',
      payload: {},
      status: 'pending',
      attempts: 0,
      createdAt: new Date(0).toISOString(),
    };

    for (const env of [null, 1, 'env', true, [], new Date(), /re/, new Map(), new Set(), Symbol('env'), Object.create(null)]) {
      const adapters = await loadWebhookAdapters(home, env, { fetch });
      assert.equal(adapters.default, undefined);
    }
    const inherited = Object.create({ [soloKey]: 'https://hooks.example.com/inherited' });
    inherited[roundKey] = 'https://hooks.example.com/should-not-read-non-plain';
    const inheritedAdapters = await loadWebhookAdapters(home, inherited, { fetch });
    assert.equal(inheritedAdapters.default, undefined);

    const nullProto = Object.create(null);
    nullProto[soloKey] = '  https://hooks.example.com/null-proto  ';
    nullProto[roundKey] = 'https://hooks.example.com/ignored-roundtable';
    const nullProtoAdapters = await loadWebhookAdapters(home, nullProto, { fetch });
    await nullProtoAdapters.default.send(entry);
    assert.equal(calls.at(-1), 'https://hooks.example.com/null-proto');

    const ownRound = { [soloKey]: 12, [roundKey]: '  https://hooks.example.com/round  ' };
    const roundAdapters = await loadWebhookAdapters(home, ownRound, { fetch });
    await roundAdapters.default.send({ ...entry, id: 'e2' });
    assert.equal(calls.at(-1), 'https://hooks.example.com/round');

    const moduleUrl = pathToFileURL(join(import.meta.dirname, '../runtime/supervisor-outbox.ts')).href;
    const code = `
import { loadWebhookAdapters } from ${JSON.stringify(moduleUrl)};
process.env.SOLOSTEWARD_WEBHOOK_URL = 'https://hooks.example.com/from-process';
delete process.env.ROUNDTABLE_WEBHOOK_URL;
const calls = [];
const fetch = async (url) => {
  calls.push(url);
  return { ok: true, status: 200 };
};
const entry = {
  id: 'e3',
  channel: 'default',
  kind: 'ask',
  payload: {},
  status: 'pending',
  attempts: 0,
  createdAt: new Date(0).toISOString(),
};
const fromDefault = await loadWebhookAdapters(${JSON.stringify(home)}, undefined, { fetch });
await fromDefault.default.send(entry);
const fromOmitted = await loadWebhookAdapters(${JSON.stringify(home)});
if (calls.at(-1) !== 'https://hooks.example.com/from-process' || !fromOmitted.default) {
  console.error('process.env default was not read', calls);
  process.exit(1);
}
const polluted = {};
Object.defineProperty(Object.prototype, 'SOLOSTEWARD_WEBHOOK_URL', {
  value: 'https://hooks.example.com/inherited',
  configurable: true,
});
try {
  delete process.env.SOLOSTEWARD_WEBHOOK_URL;
  const inheritedOnly = await loadWebhookAdapters(${JSON.stringify(home)}, polluted, { fetch });
  if (inheritedOnly.default) {
    console.error('inherited webhook URL was injected');
    process.exit(1);
  }
} finally {
  delete Object.prototype.SOLOSTEWARD_WEBHOOK_URL;
}
console.log('ok');
`;
    const result = spawnSync(process.execPath, ['--input-type=module', '-e', code], { encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr || result.stdout);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('loadWebhookAdapters drops NUL header keys and values and ignores non-plain header objects', async () => {
  const home = mkdtempSync(join(tmpdir(), 'rt-outbox-nul-headers-'));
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
              'x-good': 'kept',
              'x-nul-key\u0000': 'nope',
              'x-nul-val': 'bad\u0000value',
              ' \u0000 ': 'padded-nul-key',
              'x-ok-trim': ' still-kept ',
            },
          },
          arrayHeaders: {
            url: 'https://hooks.example.com/array',
            headers: ['not', 'a', 'map'],
          },
        },
      }),
    );

    const adapters = await loadWebhookAdapters(home, {}, {
      fetch: async (url, init) => {
        sent.push({ url, headers: init.headers });
        return { ok: true, status: 200 };
      },
    });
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
    await adapters.arrayHeaders.send({ ...baseEntry, id: 'h2', channel: 'arrayHeaders' });

    assert.equal(sent[0].headers['x-good'], 'kept');
    assert.equal(sent[0].headers['x-ok-trim'], ' still-kept ');
    assert.equal(sent[0].headers['x-nul-key\u0000'], undefined);
    assert.equal(sent[0].headers['x-nul-val'], undefined);
    assert.equal(Object.keys(sent[0].headers).some((key) => key.includes('\0')), false);
    assert.equal(Object.values(sent[0].headers).some((value) => String(value).includes('\0')), false);
    assert.equal(sent[1].headers['0'], undefined);
    assert.equal(sent[1].headers['content-type'], 'application/json');
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('non-function fetch is rejected eagerly and non-function onNote is ignored', async () => {
  const home = mkdtempSync(join(tmpdir(), 'rt-outbox-fetch-onnote-'));
  try {
    mkdirSync(dataRoot(home), { recursive: true });
    writeFileSync(
      join(dataRoot(home), 'supervisor.json'),
      JSON.stringify({
        channels: {
          slack: 'https://hooks.example.com/slack',
          broken: 'not-a-valid-url',
        },
      }),
    );

    for (const fetch of [null, 1, 'fetch', {}, [], new Date()]) {
      const notes = [];
      await assert.rejects(
        () => loadWebhookAdapters(home, {}, { fetch, onNote: (line) => notes.push(line) }),
        (err) => {
          assert.equal(err instanceof TypeError, true);
          assert.match(err.message, /options\.fetch must be a function/);
          assert.doesNotMatch(err.message, /webhook/);
          return true;
        },
      );
      assert.deepEqual(notes, []);
      assert.throws(() => createDefaultOutboxSink(home, { fetch }), (err) => {
        assert.equal(err instanceof TypeError, true);
        assert.match(err.message, /options\.fetch must be a function/);
        return true;
      });
    }

    const adapters = await loadWebhookAdapters(home, {}, { onNote: 'not-a-function', fetch: undefined });
    assert.ok(adapters.slack);
    assert.equal(adapters.broken, undefined);

    const sink = createDefaultOutboxSink(home, {
      now: () => 1_700_000_000_000,
      onNote: { call: true },
      fetch: async () => ({ ok: true, status: 200 }),
    });
    sink.enqueue({ id: 'n-note', channel: 'slack', kind: 'ask', payload: { issue: 1 } });
    const res = await sink.flush();
    assert.deepEqual(res.delivered, ['n-note']);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('tryBuildWebhookAdapter formats Symbol and Object.create(null) throws without throwing', () => {
  const home = mkdtempSync(join(tmpdir(), 'rt-outbox-thrown-'));
  try {
    mkdirSync(dataRoot(home), { recursive: true });
    writeFileSync(
      join(dataRoot(home), 'supervisor.json'),
      JSON.stringify({
        channels: {
          sym: 'https://hooks.example.com/symbol-throw',
          nil: 'https://hooks.example.com/nullproto-throw',
        },
      }),
    );
    const moduleUrl = pathToFileURL(join(import.meta.dirname, '../runtime/supervisor-outbox.ts')).href;
    const code = `
import { loadWebhookAdapters } from ${JSON.stringify(moduleUrl)};
const Original = globalThis.URL;
globalThis.URL = class extends Original {
  constructor(input, base) {
    const value = String(input);
    if (value.includes('symbol-throw')) throw Symbol('boom');
    if (value.includes('nullproto-throw')) throw Object.create(null);
    super(input, base);
  }
};
const notes = [];
const adapters = await loadWebhookAdapters(${JSON.stringify(home)}, {}, {
  onNote(line) { notes.push(line); },
});
if (adapters.sym || adapters.nil) {
  console.error('expected invalid adapters to be skipped');
  process.exit(1);
}
if (!notes.some((line) => line.includes('channel sym') && line.includes('Symbol(boom)'))) {
  console.error('missing symbol note', JSON.stringify(notes));
  process.exit(1);
}
if (!notes.some((line) => line.includes('channel nil') && line.includes('[object Object]'))) {
  console.error('missing null-prototype note', JSON.stringify(notes));
  process.exit(1);
}
if (notes.some((line) => /[\\r\\n]/.test(line))) {
  console.error('note was not one line');
  process.exit(1);
}
console.log('ok');
`;
    const result = spawnSync(process.execPath, ['--input-type=module', '-e', code], { encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr || result.stdout);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('createDefaultOutboxSink rejects non-function options.now including Symbol and Object.create(null)', () => {
  const home = mkdtempSync(join(tmpdir(), 'rt-outbox-now-guard-'));
  try {
    const badNow = [
      null,
      1,
      0,
      false,
      '',
      'now',
      Symbol('now'),
      Object.create(null),
      [],
      new Date(),
      /re/,
      new Map(),
      { call: true },
    ];
    for (const now of badNow) {
      assert.throws(() => createDefaultOutboxSink(home, { now }), (err) => {
        assert.equal(err instanceof TypeError, true);
        assert.equal(err.message, 'options.now must be a function');
        return true;
      });
      assert.equal(existsSync(outboxPath(home)), false);
    }

    const sink = createDefaultOutboxSink(home, {
      now: () => 1_700_000_000_000,
      onNote: 'still-ignored',
    });
    sink.enqueue({ id: 'n-now', channel: 'slack', kind: 'ask', payload: { issue: 1 } });
    assert.equal(openOutbox(outboxPath(home)).get('n-now')?.createdAt, new Date(1_700_000_000_000).toISOString());
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('malformed supervisor values do not throw and stay on the default outbox', async () => {
  const home = mkdtempSync(join(tmpdir(), 'rt-outbox-bad-supervisor-'));
  try {
    mkdirSync(dataRoot(home), { recursive: true });
    writeFileSync(
      join(dataRoot(home), 'supervisor.json'),
      JSON.stringify({ channels: { slack: 'https://hooks.example.com/default-slack' } }),
    );
    const opsConfigPath = supervisorConfigPath(home, 'ops');
    mkdirSync(join(opsConfigPath, '..'), { recursive: true });
    writeFileSync(
      opsConfigPath,
      JSON.stringify({ channels: { ops: 'https://hooks.example.com/ops' } }),
    );

    const supervisors = [Symbol('ops'), Object.create(null), 'ops\0', '\0', ' \0ops ', 1, null, false];
    for (let i = 0; i < supervisors.length; i += 1) {
      const supervisor = supervisors[i];
      const adapters = await loadWebhookAdapters(home, {}, { supervisor });
      assert.ok(adapters.slack);
      assert.equal(adapters.ops, undefined);
      const sink = createDefaultOutboxSink(home, {
        supervisor,
        now: () => 1_700_000_000_000,
      });
      const id = `n-bad-sup-${i}`;
      sink.enqueue({ id, channel: 'slack', kind: 'ask', payload: { issue: 1 } });
      assert.equal(openOutbox(outboxPath(home)).get(id)?.status, 'pending');
      assert.equal(existsSync(outboxPath(home, 'ops')), false);
    }
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('createDefaultOutboxSink snapshots options so later mutations do not affect flush', async () => {
  const home = mkdtempSync(join(tmpdir(), 'rt-outbox-option-snapshot-'));
  const calls = [];
  const notes = [];
  const mutatedNotes = [];
  try {
    mkdirSync(dataRoot(home), { recursive: true });
    writeFileSync(
      join(dataRoot(home), 'supervisor.json'),
      JSON.stringify({
        channels: {
          slack: 'https://hooks.example.com/slack',
          broken: 'not-a-valid-url',
        },
      }),
    );
    const opsConfigPath = supervisorConfigPath(home, 'ops');
    mkdirSync(join(opsConfigPath, '..'), { recursive: true });
    writeFileSync(
      opsConfigPath,
      JSON.stringify({ channels: { ops: 'https://hooks.example.com/ops' } }),
    );

    const options = {
      supervisor: 'ops',
      env: { SOLOSTEWARD_WEBHOOK_URL: 'https://hooks.example.com/from-env' },
      now: () => 1_700_000_000_000,
      timeoutMs: 25,
      fetch: async (url) => {
        calls.push(url);
        return { ok: false, status: 500 };
      },
      onNote: (line) => {
        notes.push(line);
      },
    };
    const sink = createDefaultOutboxSink(home, options);
    options.supervisor = 'other';
    options.env = { SOLOSTEWARD_WEBHOOK_URL: 'https://hooks.example.com/mutated' };
    options.now = () => 9;
    options.timeoutMs = -1;
    options.fetch = async () => {
      throw new Error('mutated fetch');
    };
    options.onNote = (line) => {
      mutatedNotes.push(line);
    };

    sink.enqueue({ id: 'n-ops', channel: 'ops', kind: 'ask', payload: { issue: 1 } });
    sink.enqueue({ id: 'n-fallback', channel: 'telegram', kind: 'ask', payload: { issue: 2 } });
    const res = await sink.flush();
    assert.deepEqual(res.retried.sort(), ['n-fallback', 'n-ops']);
    assert.deepEqual(calls.sort(), [
      'https://hooks.example.com/from-env',
      'https://hooks.example.com/ops',
    ]);
    assert.equal(openOutbox(outboxPath(home, 'ops')).get('n-ops')?.lastAttemptAt, new Date(1_700_000_000_000).toISOString());
    assert.ok(notes.some((line) => line.includes('n-ops')));
    assert.deepEqual(mutatedNotes, []);
    assert.equal(existsSync(outboxPath(home)), false);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('throwing getters and proxies on options and env are missing values', async () => {
  const home = mkdtempSync(join(tmpdir(), 'rt-outbox-throwing-getters-'));
  try {
    mkdirSync(dataRoot(home), { recursive: true });
    writeFileSync(
      join(dataRoot(home), 'supervisor.json'),
      JSON.stringify({ channels: { slack: 'https://hooks.example.com/slack' } }),
    );
    const opsConfigPath = supervisorConfigPath(home, 'ops');
    mkdirSync(join(opsConfigPath, '..'), { recursive: true });
    writeFileSync(
      opsConfigPath,
      JSON.stringify({ channels: { ops: 'https://hooks.example.com/ops' } }),
    );

    const env = {};
    Object.defineProperty(env, 'SOLOSTEWARD_WEBHOOK_URL', {
      enumerable: true,
      get() {
        throw new Error('solo getter');
      },
    });
    Object.defineProperty(env, 'ROUNDTABLE_WEBHOOK_URL', {
      enumerable: true,
      get() {
        throw new Error('round getter');
      },
    });
    const options = {};
    for (const key of ['fetch', 'timeoutMs', 'supervisor', 'onNote', 'now', 'env']) {
      Object.defineProperty(options, key, {
        enumerable: true,
        get() {
          throw new Error(`${key} getter`);
        },
      });
    }

    const adapters = await loadWebhookAdapters(home, env, options);
    assert.ok(adapters.slack);
    assert.equal(adapters.ops, undefined);
    assert.equal(adapters.default, undefined);

    const sink = createDefaultOutboxSink(home, options);
    sink.enqueue({ id: 'n-throw', channel: 'slack', kind: 'ask', payload: { issue: 1 } });
    assert.equal(openOutbox(outboxPath(home)).get('n-throw')?.status, 'pending');

    const proxy = new Proxy({}, {
      get() {
        throw new Error('get');
      },
      getOwnPropertyDescriptor() {
        throw new Error('desc');
      },
    });
    const proxyAdapters = await loadWebhookAdapters(home, proxy, proxy);
    assert.ok(proxyAdapters.slack);
    assert.equal(proxyAdapters.default, undefined);
    assert.doesNotThrow(() => createDefaultOutboxSink(home, proxy));
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('inherited option, env, and config properties cannot configure webhooks', async () => {
  const home = mkdtempSync(join(tmpdir(), 'rt-outbox-inherited-'));
  try {
    mkdirSync(dataRoot(home), { recursive: true });
    writeFileSync(
      join(dataRoot(home), 'supervisor.json'),
      JSON.stringify({
        channels: {
          slack: { url: 'https://hooks.example.com/own-slack' },
          bare: {},
          broken: 'not-a-valid-url',
        },
        webhookUrl: 'https://hooks.example.com/own-webhook',
      }),
    );
    const opsConfigPath = supervisorConfigPath(home, 'ops');
    mkdirSync(join(opsConfigPath, '..'), { recursive: true });
    writeFileSync(
      opsConfigPath,
      JSON.stringify({ channels: { ops: 'https://hooks.example.com/ops' } }),
    );
    const moduleUrl = pathToFileURL(join(import.meta.dirname, '../runtime/supervisor-outbox.ts')).href;
    const code = `
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createDefaultOutboxSink, loadWebhookAdapters } from ${JSON.stringify(moduleUrl)};
const home = ${JSON.stringify(home)};
const inheritedNotes = [];
delete process.env.SOLOSTEWARD_WEBHOOK_URL;
delete process.env.ROUNDTABLE_WEBHOOK_URL;
const keys = ['fetch', 'timeoutMs', 'supervisor', 'onNote', 'now', 'env', 'url', 'headers', 'webhookUrl', 'outbox', 'channels', 'SOLOSTEWARD_WEBHOOK_URL', 'ROUNDTABLE_WEBHOOK_URL'];
const previous = new Map();
for (const key of keys) previous.set(key, Object.getOwnPropertyDescriptor(Object.prototype, key));
Object.defineProperty(Object.prototype, 'fetch', { value: 'inherited-fetch', configurable: true });
Object.defineProperty(Object.prototype, 'timeoutMs', { value: 1, configurable: true });
Object.defineProperty(Object.prototype, 'supervisor', { value: 'ops', configurable: true });
Object.defineProperty(Object.prototype, 'onNote', { value: () => inheritedNotes.push('inherited'), configurable: true });
Object.defineProperty(Object.prototype, 'now', { value: 1, configurable: true });
Object.defineProperty(Object.prototype, 'env', {
  value: { SOLOSTEWARD_WEBHOOK_URL: 'https://inherited.example/env' },
  configurable: true,
});
Object.defineProperty(Object.prototype, 'url', { value: 'https://inherited.example/url', configurable: true });
Object.defineProperty(Object.prototype, 'headers', { value: { 'x-inherited': 'nope' }, configurable: true });
Object.defineProperty(Object.prototype, 'webhookUrl', { value: 'https://inherited.example/webhook', configurable: true });
Object.defineProperty(Object.prototype, 'outbox', {
  value: { webhookUrl: 'https://inherited.example/outbox', channels: { inherited: 'https://inherited.example/ch' } },
  configurable: true,
});
Object.defineProperty(Object.prototype, 'channels', {
  value: { proto: 'https://inherited.example/proto' },
  configurable: true,
});
Object.defineProperty(Object.prototype, 'SOLOSTEWARD_WEBHOOK_URL', {
  value: 'https://inherited.example/solo',
  configurable: true,
});
Object.defineProperty(Object.prototype, 'ROUNDTABLE_WEBHOOK_URL', {
  value: 'https://inherited.example/round',
  configurable: true,
});
try {
  const calls = [];
  const adapters = await loadWebhookAdapters(home, {}, {
    fetch: async (url, init) => {
      calls.push({ url, headers: init.headers });
      return { ok: true, status: 200 };
    },
  });
  if (!adapters.slack || adapters.bare || adapters.proto || adapters.inherited || adapters.ops || !adapters.default) {
    console.error('inherited config leaked', Object.keys(adapters));
    process.exit(1);
  }
  if (inheritedNotes.length !== 0) {
    console.error('inherited onNote was called', inheritedNotes);
    process.exit(1);
  }
  const entry = {
    id: 'e1',
    channel: 'slack',
    kind: 'ask',
    payload: {},
    status: 'pending',
    attempts: 0,
    createdAt: new Date(0).toISOString(),
  };
  await adapters.slack.send(entry);
  await adapters.default.send({ ...entry, id: 'e2', channel: 'default' });
  if (calls[0].url !== 'https://hooks.example.com/own-slack' || calls[0].headers['x-inherited']) {
    console.error('slack adapter used inherited fields', calls[0]);
    process.exit(1);
  }
  if (calls[1].url !== 'https://hooks.example.com/own-webhook') {
    console.error('own webhookUrl lost to inherited value', calls[1]);
    process.exit(1);
  }
  const envCalls = [];
  const envAdapters = await loadWebhookAdapters(home, {}, {
    fetch: async (url) => {
      envCalls.push(url);
      return { ok: true, status: 200 };
    },
  });
  await envAdapters.default.send(entry);
  if (envCalls.at(-1) !== 'https://hooks.example.com/own-webhook') {
    console.error('inherited env url replaced own webhookUrl', envCalls);
    process.exit(1);
  }
  const sinkCalls = [];
  const sink = createDefaultOutboxSink(home, {
    fetch: async (url) => {
      sinkCalls.push(url);
      return { ok: true, status: 200 };
    },
  });
  sink.enqueue({ id: 'n-own', channel: 'slack', kind: 'ask', payload: { issue: 1 } });
  sink.enqueue({ id: 'n-missing', channel: 'missing', kind: 'ask', payload: { issue: 3 } });
  const flushed = await sink.flush();
  if (flushed.delivered.slice().sort().join(',') !== 'n-missing,n-own' || inheritedNotes.length !== 0) {
    console.error('inherited options affected sink', flushed, inheritedNotes, sinkCalls);
    process.exit(1);
  }
  if (sinkCalls.some((url) => String(url).includes('inherited.example'))) {
    console.error('sink used inherited webhook', sinkCalls);
    process.exit(1);
  }
  const throwing = {};
  Object.defineProperty(throwing, 'env', { get() { throw new Error('env getter'); } });
  Object.defineProperty(throwing, 'now', { get() { throw new Error('now getter'); } });
  Object.defineProperty(throwing, 'fetch', { get() { throw new Error('fetch getter'); } });
  const empty = mkdtempSync(join(tmpdir(), 'rt-outbox-throwing-'));
  const throwingSink = createDefaultOutboxSink(empty, throwing);
  throwingSink.enqueue({ id: 'n-skip', channel: 'missing', kind: 'ask', payload: { issue: 2 } });
  const skipped = await throwingSink.flush();
  if (skipped.skipped.join(',') !== 'n-skip') {
    console.error('throwing option getters escaped', skipped);
    process.exit(1);
  }
} finally {
  for (const key of keys) {
    const descriptor = previous.get(key);
    if (descriptor) Object.defineProperty(Object.prototype, key, descriptor);
    else delete Object.prototype[key];
  }
}
console.log('ok');
`;
    const result = spawnSync(process.execPath, ['--input-type=module', '-e', code], { encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr || result.stdout);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
