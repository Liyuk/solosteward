import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { main } from '../runtime/cli.ts';
import { ingestInboundMessage, startInboundWebhookServer } from '../runtime/inbox-ingest.ts';
import { dataRoot } from '../runtime/registry.ts';
import { loadInboundWebhookConfig, supervise, UPGRADE_RESTART_EXIT } from '../runtime/supervisor.ts';
import { openSupervisorInbox } from '../runtime/supervisor-inbox.ts';

function makeHome(t, prefix = 'rt-sup-inbox-serve-') {
  const home = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  return home;
}

function fakeBinding() {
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
        text: 'Noted.\n```roundtable-directives\n{"actions":[{"type":"hold","reason":"ok"}]}\n```\n',
        retryable: false,
        timedOut: false,
        tokens: { input: 1, output: 1, thinking: 0, cacheRead: 0, total: 2 },
      };
    },
  };
  return { calls, binding: { adapter, model: 'fake-model', worktree: tmpdir() } };
}

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

test('supervise wakes immediately from cycleMs sleep when inbound webhook receives a new message', async () => {
  const home = mkdtempSync(join(tmpdir(), 'rt-sup-inbox-wake-'));
  try {
    let now = 1_700_000_000_000;
    let serverUrl = '';
    const serverReady = deferred();
    const firstDeliver = deferred();
    const secondDeliver = deferred();
    let deliverCount = 0;

    const supervisePromise = supervise({
      home,
      cycleMs: 60_000,
      now: () => {
        now += 1000;
        return now;
      },
      env: { SOLOSTEWARD_INBOX_PORT: '0' },
      onNote: (line) => {
        const match = line.match(/^inbound webhook listening on (.+):(\d+)$/);
        if (match) {
          serverUrl = `http://${match[1]}:${match[2]}`;
          serverReady.resolve();
        }
      },
      session: {
        async ensureAlive() {},
        async deliver() {
          deliverCount += 1;
          if (deliverCount === 1) {
            firstDeliver.resolve();
            return;
          }
          if (deliverCount === 2) {
            secondDeliver.resolve();
            return { restart: true };
          }
        },
      },
    });

    await serverReady.promise;
    await firstDeliver.promise;

    const startedAt = Date.now();
    const res = await fetch(`${serverUrl}/inbound`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        channel: 'slack',
        sender: 'alice',
        externalId: 'msg-wake-1',
        text: 'Deploy release?',
      }),
    });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.ok, true);
    assert.equal(body.deduplicated, false);

    await secondDeliver.promise;
    const elapsedMs = Date.now() - startedAt;
    assert.ok(elapsedMs < 5000, `expected immediate wake, took ${elapsedMs}ms`);

    const code = await supervisePromise;
    assert.equal(code, UPGRADE_RESTART_EXIT);
    assert.equal(deliverCount, 2);

    const stored = openSupervisorInbox(home).list({ kind: 'message' });
    assert.equal(stored.length, 1);
    assert.equal(stored[0].externalId, 'msg-wake-1');
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('supervise ignores duplicate webhook deliveries (deduplicated: true) and only wakes on new externalId', async () => {
  const home = mkdtempSync(join(tmpdir(), 'rt-sup-inbox-dup-'));
  try {
    let now = 1_700_000_000_000;
    let serverUrl = '';
    const serverReady = deferred();
    const firstDeliver = deferred();
    const secondDeliver = deferred();
    const thirdDeliver = deferred();
    let deliverCount = 0;

    const supervisePromise = supervise({
      home,
      cycleMs: 60_000,
      now: () => {
        now += 1000;
        return now;
      },
      env: { SOLOSTEWARD_INBOX_PORT: '0' },
      onNote: (line) => {
        const match = line.match(/^inbound webhook listening on (.+):(\d+)$/);
        if (match) {
          serverUrl = `http://${match[1]}:${match[2]}`;
          serverReady.resolve();
        }
      },
      session: {
        async ensureAlive() {},
        async deliver() {
          deliverCount += 1;
          if (deliverCount === 1) firstDeliver.resolve();
          if (deliverCount === 2) secondDeliver.resolve();
          if (deliverCount === 3) {
            thirdDeliver.resolve();
            return { restart: true };
          }
        },
      },
    });

    await serverReady.promise;
    await firstDeliver.promise;

    // First delivery wakes immediately.
    const res1 = await fetch(`${serverUrl}/inbound`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        channel: 'slack',
        sender: 'alice',
        externalId: 'dup-1',
        text: 'Hello once',
      }),
    });
    assert.equal(res1.status, 200);
    assert.equal((await res1.json()).deduplicated, false);
    await secondDeliver.promise;

    // Duplicate delivery with same externalId must NOT trigger another wake.
    const res2 = await fetch(`${serverUrl}/inbound`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        channel: 'slack',
        sender: 'alice',
        externalId: 'dup-1',
        text: 'Hello once',
      }),
    });
    assert.equal(res2.status, 200);
    assert.equal((await res2.json()).deduplicated, true);

    await new Promise((resolve) => setTimeout(resolve, 60));
    assert.equal(deliverCount, 2);

    // A new externalId wakes immediately and exits on restart.
    const res3 = await fetch(`${serverUrl}/inbound`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        channel: 'slack',
        sender: 'alice',
        externalId: 'dup-2',
        text: 'Second message',
      }),
    });
    assert.equal(res3.status, 200);
    assert.equal((await res3.json()).deduplicated, false);
    await thirdDeliver.promise;

    const code = await supervisePromise;
    assert.equal(code, UPGRADE_RESTART_EXIT);
    assert.equal(deliverCount, 3);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('supervise preserves deps.sleep override and ignores onMessage wakes in deps.once mode', async () => {
  const home = mkdtempSync(join(tmpdir(), 'rt-sup-inbox-deps-'));
  try {
    let now = 1_700_000_000_000;
    const sleeps = [];
    let capturedOnMessage;
    let closedCount = 0;
    let deliverCount = 0;
    const secondSleepStarted = deferred();

    const supervisePromise = supervise({
      home,
      cycleMs: 4321,
      env: { SOLOSTEWARD_INBOX_PORT: '0' },
      now: () => {
        now += 1000;
        return now;
      },
      sleep: async (ms) => {
        sleeps.push(ms);
        if (sleeps.length === 1) {
          // Normal custom sleep resolves on its own.
          return;
        }
        secondSleepStarted.resolve();
        // Hang until woken by onMessage.
        await new Promise(() => {});
      },
      startWebhookServer: async (options) => {
        capturedOnMessage = options.onMessage;
        return {
          server: {},
          host: options.host ?? '127.0.0.1',
          port: 0,
          url: 'http://127.0.0.1:0',
          close: async () => {
            closedCount += 1;
          },
        };
      },
      session: {
        async ensureAlive() {},
        async deliver() {
          deliverCount += 1;
          if (deliverCount === 2) {
            return { restart: true };
          }
        },
      },
    });

    await secondSleepStarted.promise;
    assert.deepEqual(sleeps, [4321, 4321]);
    assert.equal(deliverCount, 1);

    // Deduplicated message must not wake the pending custom sleep.
    await capturedOnMessage({
      deduplicated: true,
      notice: { id: 'n1', kind: 'message', text: 'dup', createdAt: new Date(now).toISOString() },
      message: { text: 'dup' },
    });
    await new Promise((resolve) => setTimeout(resolve, 40));
    assert.equal(deliverCount, 1);
    assert.equal(sleeps.length, 2);

    // Non-deduplicated message wakes the pending custom sleep immediately.
    const ingested = ingestInboundMessage(home, {
      text: 'fresh',
      channel: 'slack',
      sender: 'alice',
      externalId: 'fresh-1',
    }, { now: () => now });
    await capturedOnMessage({
      deduplicated: ingested.deduplicated,
      notice: ingested.notice,
      message: { text: 'fresh' },
    });

    const code = await supervisePromise;
    assert.equal(code, UPGRADE_RESTART_EXIT);
    assert.equal(deliverCount, 2);
    assert.equal(closedCount, 1);

    // deps.once mode: onMessage during deliver does not cause an extra cycle or leak server.
    let onceDeliverCount = 0;
    let onceClosed = 0;
    let onceOnMessage;
    const onceCode = await supervise({
      home,
      once: true,
      env: { SOLOSTEWARD_INBOX_PORT: '0' },
      now: () => now + 10_000,
      startWebhookServer: async (options) => {
        onceOnMessage = options.onMessage;
        return {
          server: {},
          host: '127.0.0.1',
          port: 0,
          url: 'http://127.0.0.1:0',
          close: async () => {
            onceClosed += 1;
          },
        };
      },
      session: {
        async ensureAlive() {},
        async deliver() {
          onceDeliverCount += 1;
          await onceOnMessage?.({
            deduplicated: false,
            notice: { id: 'n3', kind: 'message', text: 'once', createdAt: new Date(now).toISOString() },
            message: { text: 'once' },
          });
        },
      },
    });
    assert.equal(onceCode, 0);
    assert.equal(onceDeliverCount, 1);
    assert.equal(onceClosed, 1);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('startInboundWebhookServer ingests deduplicated messages, validates payloads, and enforces secret', async (t) => {
  const home = makeHome(t);
  const topAuth = 'top-secret';
  const bearerScheme = 'Bearer';
  const server = await startInboundWebhookServer({
    home,
    host: '127.0.0.1',
    port: 0,
    ['secret']: topAuth,
    now: () => 1_700_000_000_000,
  });
  t.after(() => server.close());

  const healthRes = await fetch(`${server.url}/health`);
  assert.equal(healthRes.status, 200);
  assert.deepEqual(await healthRes.json(), { ok: true });

  const unauthRes = await fetch(`${server.url}/inbound`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ text: 'hello' }),
  });
  assert.equal(unauthRes.status, 401);

  const badMethodRes = await fetch(`${server.url}/inbound`, { method: 'GET' });
  assert.equal(badMethodRes.status, 405);

  const badBodyRes = await fetch(`${server.url}/inbound`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: `${bearerScheme} ${topAuth}`,
    },
    body: JSON.stringify({ channel: 'slack' }),
  });
  assert.equal(badBodyRes.status, 400);

  const firstRes = await fetch(`${server.url}/inbound`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: `${bearerScheme} ${topAuth}`,
    },
    body: JSON.stringify({
      channel: 'slack',
      sender: 'alice',
      text: 'Ship #967',
      externalId: 'ext-1',
    }),
  });
  assert.equal(firstRes.status, 200);
  const firstJson = await firstRes.json();
  assert.equal(firstJson.ok, true);
  assert.equal(firstJson.deduplicated, false);

  const dupRes = await fetch(`${server.url}/inbound`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-roundtable-secret': 'top-secret',
    },
    body: JSON.stringify({
      channel: 'slack',
      sender: 'alice',
      text: 'Ship #967',
      externalId: 'ext-1',
    }),
  });
  assert.equal(dupRes.status, 200);
  const dupJson = await dupRes.json();
  assert.equal(dupJson.ok, true);
  assert.equal(dupJson.deduplicated, true);
  assert.equal(dupJson.id, firstJson.id);

  const entries = openSupervisorInbox(home).list({ kind: 'message' });
  assert.equal(entries.length, 1);
  assert.equal(entries[0].reason, 'Ship #967');
});

test('supervise leaves inbound webhook server disabled by default and skips uninjected once runs', async (t) => {
  const home = makeHome(t);
  const harness = fakeBinding();
  let startCalls = 0;

  const codeDefault = await supervise({
    home,
    once: true,
    env: {},
    supervisorBinding: harness.binding,
    startWebhookServer: async () => {
      startCalls += 1;
      throw new Error('should not start');
    },
  });
  assert.equal(codeDefault, 0);
  assert.equal(startCalls, 0);

  // Invalid port values remain disabled
  const codeInvalidPort = await supervise({
    home,
    once: true,
    env: { SOLOSTEWARD_INBOX_PORT: 'not-a-port' },
    supervisorBinding: harness.binding,
    startWebhookServer: async () => {
      startCalls += 1;
      throw new Error('should not start');
    },
  });
  assert.equal(codeInvalidPort, 0);
  assert.equal(startCalls, 0);

  // When once=true and startWebhookServer is NOT injected, real server does not bind even if port is set
  assert.deepEqual(
    await loadInboundWebhookConfig(home, { SOLOSTEWARD_INBOX_PORT: '0' }),
    { host: '127.0.0.1', port: 0, ['secret']: undefined },
  );
  const notes = [];
  const codeOnceNoHook = await supervise({
    home,
    once: true,
    env: { SOLOSTEWARD_INBOX_PORT: '0' },
    supervisorBinding: harness.binding,
    onNote: (line) => { notes.push(line); },
  });
  assert.equal(codeOnceNoHook, 0);
  assert.equal(notes.some((n) => n.includes('inbound webhook listening')), false);
});

test('supervise starts and closes webhook server from env and supervisor.json config', async (t) => {
  const home = makeHome(t);
  const harness = fakeBinding();
  const started = [];
  let closedCount = 0;

  // 1) Env config
  const codeEnv = await supervise({
    home,
    once: true,
    env: {
      SOLOSTEWARD_INBOX_PORT: '8787',
      SOLOSTEWARD_INBOX_HOST: '0.0.0.0',
      SOLOSTEWARD_INBOX_SECRET: 'env-secret',
    },
    supervisorBinding: harness.binding,
    startWebhookServer: async (opts) => {
      started.push(opts);
      return {
        port: opts.port ?? 8787,
        host: opts.host ?? '0.0.0.0',
        url: `http://${opts.host}:${opts.port}`,
        async close() {
          closedCount += 1;
        },
      };
    },
  });
  assert.equal(codeEnv, 0);
  assert.equal(started.length, 1);
  assert.equal(started[0].host, '0.0.0.0');
  assert.equal(started[0].port, 8787);
  assert.equal(started[0].secret, 'env-secret');
  assert.equal(closedCount, 1);

  // 2) supervisor.json config (and env override precedence)
  mkdirSync(dataRoot(home), { recursive: true });
  writeFileSync(
    join(dataRoot(home), 'supervisor.json'),
    JSON.stringify({
      inboxPort: 9191,
      inboxHost: '127.0.0.2',
      inboxSecret: 'file-secret',
    }),
  );

  const codeFile = await supervise({
    home,
    once: true,
    env: {},
    supervisorBinding: harness.binding,
    startWebhookServer: async (opts) => {
      started.push(opts);
      return {
        port: opts.port ?? 9191,
        host: opts.host ?? '127.0.0.2',
        url: `http://${opts.host}:${opts.port}`,
        async close() {
          closedCount += 1;
        },
      };
    },
  });
  assert.equal(codeFile, 0);
  assert.equal(started.length, 2);
  assert.equal(started[1].host, '127.0.0.2');
  assert.equal(started[1].port, 9191);
  assert.equal(started[1].secret, 'file-secret');
  assert.equal(closedCount, 2);
});

test('supervise hosts real inbound webhook server during run and closes cleanly on UPGRADE_RESTART_EXIT', async (t) => {
  const home = makeHome(t);
  const notes = [];
  let listeningUrl = '';

  const exitCode = await supervise({
    home,
    once: false,
    env: {
      SOLOSTEWARD_INBOX_PORT: '0',
      SOLOSTEWARD_INBOX_SECRET: 'live-secret',
    },
    onNote: (line) => {
      notes.push(line);
      const match = line.match(/^inbound webhook listening on (.+):(\d+)$/);
      if (match) {
        listeningUrl = `http://${match[1]}:${match[2]}`;
      }
    },
    session: {
      async ensureAlive() {},
      async deliver() {
        assert.ok(listeningUrl, 'webhook server should be listening before first session wake');
        const res = await fetch(`${listeningUrl}/inbound`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            authorization: `${'Bearer'} live-secret`,
          },
          body: JSON.stringify({
            channel: 'telegram',
            sender: 'bob',
            text: 'Restart after upgrade',
            externalId: 'tg-100',
          }),
        });
        assert.equal(res.status, 200);
        return { restart: true };
      },
    },
  });

  assert.equal(exitCode, UPGRADE_RESTART_EXIT);
  const entries = openSupervisorInbox(home).list({ kind: 'message' });
  assert.equal(entries.length, 1);
  assert.equal(entries[0].channel, 'telegram');
  assert.equal(entries[0].reason, 'Restart after upgrade');

  // Server must be closed after supervise() returns
  await assert.rejects(() => fetch(`${listeningUrl}/health`));
});

test('supervise isolates inbound webhook bind and close errors without crashing the loop', async (t) => {
  const home = makeHome(t);
  const harness = fakeBinding();
  const errors = [];
  const notes = [];

  const codeBindFail = await supervise({
    home,
    once: true,
    env: { SOLOSTEWARD_INBOX_PORT: '8787' },
    supervisorBinding: harness.binding,
    startWebhookServer: async () => {
      throw new Error('listen EADDRINUSE: address already in use');
    },
    onError: (err) => { errors.push(err); },
    onNote: (line) => { notes.push(line); },
  });

  assert.equal(codeBindFail, 0);
  assert.equal(errors.length, 1);
  assert.ok(notes.some((n) => n.includes('inbound webhook server failed') && n.includes('EADDRINUSE')));
  const logText = readFileSync(join(dataRoot(home), 'logs', 'supervisor.log'), 'utf8');
  assert.match(logText, /inbound webhook server failed: listen EADDRINUSE/);

  // Close failure in finally is also caught and logged without masking exit code
  const errorsOnClose = [];
  const notesOnClose = [];
  const codeCloseFail = await supervise({
    home,
    once: true,
    env: { SOLOSTEWARD_INBOX_PORT: '8787' },
    supervisorBinding: harness.binding,
    startWebhookServer: async () => ({
      port: 8787,
      host: '127.0.0.1',
      url: 'http://127.0.0.1:8787',
      async close() {
        throw new Error('close failed');
      },
    }),
    onError: (err) => { errorsOnClose.push(err); },
    onNote: (line) => { notesOnClose.push(line); },
  });
  assert.equal(codeCloseFail, 0);
  assert.equal(errorsOnClose.length, 1);
  assert.ok(notesOnClose.some((n) => n.includes('inbound webhook close failed: close failed')));
});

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

test('startInboundWebhookServer routes webhook POSTs without payload/query supervisor to configured supervisor inbox', async (t) => {
  const home = makeHome(t);
  const server = await startInboundWebhookServer({
    home,
    supervisor: 'alpha',
    host: '127.0.0.1',
    port: 0,
    now: () => 1_700_000_000_000,
  });
  t.after(() => server.close());

  const res = await fetch(`${server.url}/inbound`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      channel: 'slack',
      sender: 'alice',
      externalId: 'sup-srv-1',
      text: 'For alpha supervisor',
    }),
  });
  assert.equal(res.status, 200);
  assert.equal((await res.json()).ok, true);

  assert.equal(openSupervisorInbox(home).list({ kind: 'message' }).length, 0);
  const alphaEntries = openSupervisorInbox(home, { supervisor: 'alpha' }).list({ kind: 'message' });
  assert.equal(alphaEntries.length, 1);
  assert.equal(alphaEntries[0].reason, 'For alpha supervisor');
});

test('solosteward inbox serve --supervisor forwards supervisor flag and rejects invalid names', async (t) => {
  const home = makeHome(t);

  const badOut = captureStream();
  const badErr = captureStream();
  const badCode = await main(['inbox', 'serve', '--supervisor', 'bad/name'], {
    home,
    stdout: badOut.stream,
    stderr: badErr.stream,
  });
  assert.equal(badCode, 2);
  assert.match(badErr.text(), /supervisor/i);

  const stdout = captureStream();
  const stderr = captureStream();
  const controller = new AbortController();
  const code = await main(['inbox', 'serve', '--host', '127.0.0.1', '--supervisor', 'alpha'], {
    home,
    stdout: stdout.stream,
    stderr: stderr.stream,
    abortSignal: controller.signal,
    onInboxServerReady: async (srv) => {
      try {
        const res = await fetch(`${srv.url}/inbound`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            channel: 'slack',
            sender: 'bob',
            externalId: 'sup-cli-1',
            text: 'For alpha via inbox serve',
          }),
        });
        assert.equal(res.status, 200);
        assert.equal((await res.json()).ok, true);
      } finally {
        controller.abort();
      }
    },
  });
  assert.equal(code, 0);
  assert.equal(stderr.text(), '');
  assert.equal(openSupervisorInbox(home).list({ kind: 'message' }).length, 0);
  const alphaEntries = openSupervisorInbox(home, { supervisor: 'alpha' }).list({ kind: 'message' });
  assert.equal(alphaEntries.length, 1);
  assert.equal(alphaEntries[0].reason, 'For alpha via inbox serve');
});
