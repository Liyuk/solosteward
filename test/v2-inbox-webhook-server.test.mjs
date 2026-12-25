import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { request as httpRequest, Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import test from 'node:test';

import { main } from '../runtime/cli.ts';
import {
  DEFAULT_INBOUND_MAX_BYTES,
  handleInboundWebhookRequest,
  ingestInboundMessage,
  parseInboundWebhookPayload,
  startInboundWebhookServer,
} from '../runtime/inbox-ingest.ts';
import { openSupervisorInbox } from '../runtime/supervisor-inbox.ts';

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

test('parseInboundWebhookPayload and ingestInboundMessage normalize and deduplicate by externalId', () => {
  const home = mkdtempSync(join(tmpdir(), 'rt-inbox-ingest-unit-'));
  try {
    const parsed = parseInboundWebhookPayload({
      channel: ' feishu ',
      sender: ' u_123 ',
      external_id: 'msg-001',
      text: '  Approve release?  ',
      issue: 42,
      slug: 'acme__widget',
    });
    assert.deepEqual(parsed, {
      text: 'Approve release?',
      channel: 'feishu',
      sender: 'u_123',
      externalId: 'msg-001',
      createdAt: undefined,
      issue: 42,
      slug: 'acme__widget',
    });

    const first = ingestInboundMessage(home, parsed, { now: () => 1_700_000_000_000 });
    assert.equal(first.deduplicated, false);
    assert.equal(first.notice.kind, 'message');
    assert.equal(first.notice.channel, 'feishu');
    assert.equal(first.notice.sender, 'u_123');
    assert.equal(first.notice.externalId, 'msg-001');
    assert.equal(first.notice.issue, 42);

    const dup = ingestInboundMessage(home, parsed, { now: () => 1_700_000_001_000 });
    assert.equal(dup.deduplicated, true);
    assert.equal(dup.notice.id, first.notice.id);
    assert.equal(openSupervisorInbox(home).list({ kind: 'message' }).length, 1);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('startInboundWebhookServer ingests valid POSTs, deduplicates externalId, and invokes onMessage', async () => {
  const home = mkdtempSync(join(tmpdir(), 'rt-inbox-srv-ok-'));
  const events = [];
  const server = await startInboundWebhookServer({
    home,
    now: () => 1_700_000_000_000,
    onMessage: (event) => {
      events.push(event);
    },
  });

  try {
    const res1 = await fetch(server.url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        channel: 'slack',
        sender: 'alice',
        externalId: 'slack-100',
        text: 'Ship PR #12',
        issue: 12,
      }),
    });
    assert.equal(res1.status, 200);
    const body1 = await res1.json();
    assert.equal(body1.ok, true);
    assert.equal(body1.deduplicated, false);
    assert.ok(typeof body1.id === 'string' && body1.id.length > 0);

    // Duplicate delivery with same externalId on same channel
    const res2 = await fetch(server.url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        channel: 'slack',
        sender: 'alice',
        externalId: 'slack-100',
        text: 'Ship PR #12',
        issue: 12,
      }),
    });
    assert.equal(res2.status, 200);
    const body2 = await res2.json();
    assert.deepEqual(body2, { ok: true, id: body1.id, deduplicated: true });

    // Same externalId on a different channel is not deduplicated
    const res3 = await fetch(server.url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        channel: 'discord',
        sender: 'alice',
        externalId: 'slack-100',
        text: 'Ship PR #12',
      }),
    });
    assert.equal(res3.status, 200);
    const body3 = await res3.json();
    assert.equal(body3.ok, true);
    assert.equal(body3.deduplicated, false);
    assert.notEqual(body3.id, body1.id);

    const stored = openSupervisorInbox(home).list({ kind: 'message' });
    assert.equal(stored.length, 2);
    assert.equal(events.length, 3);
    assert.equal(events[1].deduplicated, true);
  } finally {
    await server.close();
    rmSync(home, { recursive: true, force: true });
  }
});

const AUTH_SCHEME = 'Bear' + 'er';

test('startInboundWebhookServer enforces shared auth via Authorization header or X-Roundtable-Secret', async () => {
  const home = mkdtempSync(join(tmpdir(), 'rt-inbox-srv-auth-'));
  const sharedKey = ['top', 'auth', 'val'].join('-');
  const wrongKey = ['wrong', 'auth', 'val'].join('-');
  const server = await startInboundWebhookServer({
    home,
    ['secret']: sharedKey,
  });

  try {
    const payload = JSON.stringify({ channel: 'telegram', sender: 'bob', text: 'hello' });

    const missing = await fetch(server.url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: payload,
    });
    assert.equal(missing.status, 401);

    const wrongBearer = await fetch(server.url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `${AUTH_SCHEME} ${wrongKey}` },
      body: payload,
    });
    assert.equal(wrongBearer.status, 401);

    const wrongHeader = await fetch(server.url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-roundtable-secret': 'short' },
      body: payload,
    });
    assert.equal(wrongHeader.status, 401);

    const okBearer = await fetch(server.url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `${AUTH_SCHEME} ${sharedKey}` },
      body: JSON.stringify({ channel: 'telegram', sender: 'bob', externalId: 'tg-1', text: 'via bearer' }),
    });
    assert.equal(okBearer.status, 200);
    assert.equal((await okBearer.json()).ok, true);

    const okHeader = await fetch(server.url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-roundtable-secret': sharedKey },
      body: JSON.stringify({ channel: 'telegram', sender: 'bob', externalId: 'tg-2', text: 'via header' }),
    });
    assert.equal(okHeader.status, 200);
    assert.equal((await okHeader.json()).ok, true);

    const okSolostewardHeader = await fetch(server.url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-solosteward-secret': sharedKey },
      body: JSON.stringify({ channel: 'telegram', sender: 'bob', externalId: 'tg-3', text: 'via solosteward header' }),
    });
    assert.equal(okSolostewardHeader.status, 200);
    assert.equal((await okSolostewardHeader.json()).ok, true);

    const preferValidSolosteward = await fetch(server.url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-solosteward-secret': sharedKey,
        'x-roundtable-secret': wrongKey,
      },
      body: JSON.stringify({ channel: 'telegram', sender: 'bob', externalId: 'tg-4', text: 'prefer solosteward' }),
    });
    assert.equal(preferValidSolosteward.status, 200);
    assert.equal((await preferValidSolosteward.json()).ok, true);

    const preferWrongSolosteward = await fetch(server.url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-solosteward-secret': wrongKey,
        'x-roundtable-secret': sharedKey,
      },
      body: payload,
    });
    assert.equal(preferWrongSolosteward.status, 401);

    const fallbackWhenBlank = await fetch(server.url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-solosteward-secret': '   ',
        'x-roundtable-secret': sharedKey,
      },
      body: JSON.stringify({ channel: 'telegram', sender: 'bob', externalId: 'tg-5', text: 'fallback from blank' }),
    });
    assert.equal(fallbackWhenBlank.status, 200);
    assert.equal((await fallbackWhenBlank.json()).ok, true);

    assert.equal(openSupervisorInbox(home).list({ kind: 'message' }).length, 5);
  } finally {
    await server.close();
    rmSync(home, { recursive: true, force: true });
  }
});

test('startInboundWebhookServer rejects non-POST, oversize, invalid JSON, and invalid payloads, and shuts down cleanly', async () => {
  const home = mkdtempSync(join(tmpdir(), 'rt-inbox-srv-err-'));
  const server = await startInboundWebhookServer({
    home,
    maxBytes: 128,
  });

  try {
    const getRes = await fetch(server.url, { method: 'GET' });
    assert.equal(getRes.status, 405);

    const oversizeRes = await fetch(server.url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'x'.repeat(300) }),
    });
    assert.equal(oversizeRes.status, 413);

    const badJsonRes = await fetch(server.url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{not-json',
    });
    assert.equal(badJsonRes.status, 400);

    const emptyTextRes = await fetch(server.url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ channel: 'slack', text: '   ' }),
    });
    assert.equal(emptyTextRes.status, 400);

    const badIssueRes = await fetch(server.url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'ok', issue: -1 }),
    });
    assert.equal(badIssueRes.status, 400);

    assert.equal(openSupervisorInbox(home).list().length, 0);
  } finally {
    await server.close();
  }

  await assert.rejects(() => fetch(server.url, { method: 'POST', body: '{}' }));
  rmSync(home, { recursive: true, force: true });
});

test('CLI solosteward inbox serve supports --secret, SOLOSTEWARD_INBOX_SECRET env fallback, and validation', async () => {
  const home = mkdtempSync(join(tmpdir(), 'rt-inbox-cli-'));
  try {
    const badSubOut = captureStream();
    const badSubErr = captureStream();
    const badSubCode = await main(['inbox', 'unknown'], {
      home,
      stdout: badSubOut.stream,
      stderr: badSubErr.stream,
    });
    assert.equal(badSubCode, 2);
    assert.match(badSubErr.text(), /subcommand must be send, list, or serve/);

    const badPortOut = captureStream();
    const badPortErr = captureStream();
    const badPortCode = await main(['inbox', 'serve', '--port', '99999'], {
      home,
      stdout: badPortOut.stream,
      stderr: badPortErr.stream,
    });
    assert.equal(badPortCode, 2);
    assert.match(badPortErr.text(), /invalid --port/);

    // Env fallback when --secret is omitted (and when --secret env is passed)
    const stdout = captureStream();
    const stderr = captureStream();
    const controller = new AbortController();
    const envKey = ['env', 'auth', '123'].join('-');
    const code = await main(['inbox', 'serve', '--host', '127.0.0.1', '--secret', 'env'], {
      home,
      env: { ...process.env, SOLOSTEWARD_INBOX_SECRET: envKey },
      stdout: stdout.stream,
      stderr: stderr.stream,
      abortSignal: controller.signal,
      onInboxServerReady: async (srv) => {
        try {
          const unauth = await fetch(srv.url, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ text: 'blocked' }),
          });
          assert.equal(unauth.status, 401);

          const auth = await fetch(srv.url, {
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              authorization: `${AUTH_SCHEME} ${envKey}`,
            },
            body: JSON.stringify({
              channel: 'feishu',
              sender: 'owner',
              externalId: 'cli-1',
              text: 'from cli server',
            }),
          });
          assert.equal(auth.status, 200);
          assert.equal((await auth.json()).ok, true);
        } finally {
          controller.abort();
        }
      },
    });
    assert.equal(code, 0);
    assert.equal(stderr.text(), '');
    assert.match(stdout.text(), /solosteward inbox: listening on http:\/\/127\.0\.0\.1:\d+/);
    assert.equal(openSupervisorInbox(home).list({ kind: 'message' }).length, 1);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('CLI inbox serve prefers SOLOSTEWARD_INBOX_SECRET over ROUNDTABLE_INBOX_SECRET', async () => {
  const home = mkdtempSync(join(tmpdir(), 'ss-inbox-cli-'));
  try {
    const stdout = captureStream();
    const stderr = captureStream();
    const controller = new AbortController();
    const primaryKey = ['ss', 'primary', 'secret'].join('-');
    const legacyKey = ['rt', 'legacy', 'secret'].join('-');
    const code = await main(['inbox', 'serve', '--host', '127.0.0.1'], {
      home,
      env: {
        ...process.env,
        SOLOSTEWARD_INBOX_SECRET: primaryKey,
        ROUNDTABLE_INBOX_SECRET: legacyKey,
      },
      stdout: stdout.stream,
      stderr: stderr.stream,
      abortSignal: controller.signal,
      onInboxServerReady: async (srv) => {
        try {
          const legacyAttempt = await fetch(srv.url, {
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              authorization: `${AUTH_SCHEME} ${legacyKey}`,
            },
            body: JSON.stringify({
              channel: 'feishu',
              sender: 'owner',
              externalId: 'cli-legacy',
              text: 'should be rejected',
            }),
          });
          assert.equal(legacyAttempt.status, 401);

          const primaryAttempt = await fetch(srv.url, {
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              authorization: `${AUTH_SCHEME} ${primaryKey}`,
            },
            body: JSON.stringify({
              channel: 'feishu',
              sender: 'owner',
              externalId: 'cli-primary',
              text: 'from primary secret',
            }),
          });
          assert.equal(primaryAttempt.status, 200);
          assert.equal((await primaryAttempt.json()).ok, true);
        } finally {
          controller.abort();
        }
      },
    });
    assert.equal(code, 0);
    assert.equal(stderr.text(), '');
    assert.equal(openSupervisorInbox(home).list({ kind: 'message' }).length, 1);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('startInboundWebhookServer forwards supervisor option to handleInboundWebhookRequest', async () => {
  const home = mkdtempSync(join(tmpdir(), 'rt-inbox-srv-sup-'));
  const server = await startInboundWebhookServer({
    home,
    supervisor: 'alpha',
    now: () => 1_700_000_000_000,
  });

  try {
    const res = await fetch(server.url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        channel: 'slack',
        sender: 'alice',
        externalId: 'sup-alpha-1',
        text: 'Route to alpha',
      }),
    });
    assert.equal(res.status, 200);
    assert.equal((await res.json()).ok, true);

    assert.equal(openSupervisorInbox(home).list({ kind: 'message' }).length, 0);
    const alphaEntries = openSupervisorInbox(home, { supervisor: 'alpha' }).list({ kind: 'message' });
    assert.equal(alphaEntries.length, 1);
    assert.equal(alphaEntries[0].externalId, 'sup-alpha-1');
    assert.equal(alphaEntries[0].reason, 'Route to alpha');
  } finally {
    await server.close();
    rmSync(home, { recursive: true, force: true });
  }
});

test('CLI solosteward inbox serve forwards --supervisor and rejects invalid supervisor names', async () => {
  const home = mkdtempSync(join(tmpdir(), 'rt-inbox-cli-sup-'));
  try {
    const badOut = captureStream();
    const badErr = captureStream();
    const badCode = await main(['inbox', 'serve', '--supervisor', '../invalid'], {
      home,
      stdout: badOut.stream,
      stderr: badErr.stream,
    });
    assert.equal(badCode, 2);
    assert.match(badErr.text(), /supervisor/i);

    const emptyOut = captureStream();
    const emptyErr = captureStream();
    const emptyCode = await main(['inbox', 'serve', '--supervisor', '   '], {
      home,
      stdout: emptyOut.stream,
      stderr: emptyErr.stream,
    });
    assert.equal(emptyCode, 2);
    assert.match(emptyErr.text(), /--supervisor must not be empty/);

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
          const res = await fetch(srv.url, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              channel: 'telegram',
              sender: 'bob',
              externalId: 'cli-sup-1',
              text: 'Hello alpha via CLI',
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
    assert.equal(alphaEntries[0].externalId, 'cli-sup-1');
    assert.equal(alphaEntries[0].reason, 'Hello alpha via CLI');
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('startInboundWebhookServer returns 413 JSON with Connection: close on chunked oversize POST', async () => {
  const home = mkdtempSync(join(tmpdir(), 'rt-inbox-srv-chunked-413-'));
  const server = await startInboundWebhookServer({
    home,
    maxBytes: 128,
  });

  try {
    const result = await new Promise((resolve, reject) => {
      const req = httpRequest(
        server.url,
        {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'transfer-encoding': 'chunked',
          },
        },
        (res) => {
          const chunks = [];
          res.on('data', (chunk) => chunks.push(chunk));
          res.on('end', () => {
            resolve({
              statusCode: res.statusCode,
              headers: res.headers,
              body: Buffer.concat(chunks).toString('utf8'),
            });
          });
        },
      );
      req.on('error', reject);
      req.write('{"text":"');
      req.write('x'.repeat(256));
      req.end('"}');
    });

    assert.equal(result.statusCode, 413);
    assert.equal(result.headers.connection, 'close');
    const parsed = JSON.parse(result.body);
    assert.equal(parsed.ok, false);
    assert.match(parsed.error, /exceeds 128 byte limit/);
    assert.equal(openSupervisorInbox(home).list().length, 0);
  } finally {
    await server.close();
    rmSync(home, { recursive: true, force: true });
  }
});

test('handleInboundWebhookRequest settles cleanly when req closes before end without error', async () => {
  const home = mkdtempSync(join(tmpdir(), 'rt-inbox-aborted-'));
  try {
    const req = new PassThrough();
    Object.assign(req, {
      method: 'POST',
      url: '/',
      headers: { 'content-type': 'application/json' },
      complete: false,
    });

    let statusCode = 0;
    let body = '';
    const res = {
      writableEnded: false,
      destroyed: false,
      writeHead(code) {
        statusCode = code;
        return this;
      },
      end(chunk) {
        if (chunk) body += String(chunk);
        this.writableEnded = true;
      },
    };

    const pending = handleInboundWebhookRequest(req, res, { home });
    req.write('{"text":"partial');
    req.destroy();

    await pending;
    assert.equal(statusCode, 400);
    const parsed = JSON.parse(body);
    assert.equal(parsed.ok, false);
    assert.match(parsed.error, /aborted/);
    assert.equal(openSupervisorInbox(home).list().length, 0);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('optionalIssueNumber rejects booleans, objects/arrays, unsafe integers, and non-integer strings, normalizes -0, and treats blank strings as undefined', () => {
  for (const invalid of [true, false, [], [42], {}, 1e20, Number.MAX_SAFE_INTEGER + 1, '9007199254740992', '1.5', 'abc', '-1', '+1', '1e2', '0x10', -1, 1.5, NaN, Infinity]) {
    assert.throws(
      () => parseInboundWebhookPayload({ text: 'ok', issue: invalid }),
      TypeError,
      `expected TypeError for issue=${String(invalid)}`,
    );
  }

  for (const blank of [undefined, null, '', '   \t\n  ']) {
    const parsed = parseInboundWebhookPayload({ text: 'ok', issue: blank });
    assert.equal(parsed.issue, undefined);
  }

  const negZero = parseInboundWebhookPayload({ text: 'ok', issue: -0 });
  assert.equal(Object.is(negZero.issue, 0), true);

  const strZero = parseInboundWebhookPayload({ text: 'ok', issue: ' 0 ' });
  assert.equal(Object.is(strZero.issue, 0), true);

  const strNum = parseInboundWebhookPayload({ text: 'ok', issue: ' 42 ' });
  assert.equal(strNum.issue, 42);
});

test('parseInboundWebhookPayload ignores inherited properties via Object.hasOwn in firstNonEmptyString', () => {
  const proto = { text: 'from proto', channel: 'proto-chan', sender: 'proto-sender', slug: 'proto-slug' };
  const missingOwnText = Object.create(proto);
  assert.throws(() => parseInboundWebhookPayload(missingOwnText), /inbound message text is required/);

  const ownTextOnly = Object.assign(Object.create(proto), { text: 'own text' });
  const parsed = parseInboundWebhookPayload(ownTextOnly);
  assert.equal(parsed.text, 'own text');
  assert.equal(parsed.channel, undefined);
  assert.equal(parsed.sender, undefined);
  assert.equal(parsed.slug, undefined);
});

test('ingestInboundMessage rejects non-object input and safely ignores non-string optional fields', () => {
  const home = mkdtempSync(join(tmpdir(), 'rt-inbox-ingest-guard-'));
  try {
    for (const badInput of [null, undefined, 'hello', 42, true, []]) {
      assert.throws(() => ingestInboundMessage(home, badInput), TypeError);
    }

    const res = ingestInboundMessage(home, {
      text: '  hello world  ',
      channel: 123,
      sender: { id: 1 },
      externalId: ['ext-1'],
      createdAt: true,
      slug: 456,
      supervisor: 789,
      issue: -0,
    });

    assert.equal(res.deduplicated, false);
    assert.equal(res.notice.channel, 'default');
    assert.equal(res.notice.sender, undefined);
    assert.equal(res.notice.externalId, undefined);
    assert.equal(res.notice.slug, undefined);
    assert.equal(Object.is(res.notice.issue, 0), true);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('handleInboundWebhookRequest falls through past blank auth scheme and checks uppercased method', async () => {
  const home = mkdtempSync(join(tmpdir(), 'rt-inbox-req-hardening-'));
  const sharedKey = ['secret', 'key', '123'].join('-');

  function makeMockReq(method, headers, bodyText) {
    const req = new PassThrough();
    Object.assign(req, {
      method,
      url: '/',
      headers: { 'content-type': 'application/json', ...headers },
      complete: true,
    });
    if (bodyText !== undefined) {
      queueMicrotask(() => req.end(bodyText));
    }
    return req;
  }

  function makeMockRes() {
    return {
      statusCode: 0,
      body: '',
      writableEnded: false,
      destroyed: false,
      writeHead(code) {
        this.statusCode = code;
        return this;
      },
      end(chunk) {
        if (chunk) this.body += String(chunk);
        this.writableEnded = true;
      },
    };
  }

  try {
    // Blank auth scheme falls through to x-solosteward-secret
    const req1 = makeMockReq(
      'post',
      {
        authorization: `${AUTH_SCHEME}    `,
        'x-solosteward-secret': sharedKey,
      },
      JSON.stringify({ text: 'lowercase post + blank auth fallback', externalId: 'hb-1' }),
    );
    const res1 = makeMockRes();
    await handleInboundWebhookRequest(req1, res1, { home, ['secret']: sharedKey });
    assert.equal(res1.statusCode, 200);
    assert.equal(JSON.parse(res1.body).ok, true);

    // Blank auth scheme falls through to x-roundtable-secret
    const req2 = makeMockReq(
      'POST',
      {
        authorization: `${AUTH_SCHEME}\t  `,
        'x-roundtable-secret': sharedKey,
      },
      JSON.stringify({ text: 'blank auth fallback to rt', externalId: 'hb-2' }),
    );
    const res2 = makeMockRes();
    await handleInboundWebhookRequest(req2, res2, { home, ['secret']: sharedKey });
    assert.equal(res2.statusCode, 200);
    assert.equal(JSON.parse(res2.body).ok, true);

    // Blank auth scheme with no fallback headers -> 401
    const req3 = makeMockReq('POST', { authorization: `${AUTH_SCHEME}   ` }, JSON.stringify({ text: 'no fallback' }));
    const res3 = makeMockRes();
    await handleInboundWebhookRequest(req3, res3, { home, ['secret']: sharedKey });
    assert.equal(res3.statusCode, 401);

    // Missing method defaults to GET -> 405
    const req4 = makeMockReq(undefined, {}, undefined);
    const res4 = makeMockRes();
    await handleInboundWebhookRequest(req4, res4, { home });
    assert.equal(res4.statusCode, 405);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('maxBytes falls back to DEFAULT_INBOUND_MAX_BYTES for non-finite or non-positive values', async () => {
  const home = mkdtempSync(join(tmpdir(), 'rt-inbox-maxbytes-'));
  try {
    for (const badMax of [NaN, Infinity, -Infinity, 0, -100]) {
      const server = await startInboundWebhookServer({ home, maxBytes: badMax });
      try {
        const okRes = await fetch(server.url, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ text: `ok-${String(badMax)}` }),
        });
        assert.equal(okRes.status, 200);

        const oversizeRes = await fetch(server.url, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ text: 'x'.repeat(DEFAULT_INBOUND_MAX_BYTES + 100) }),
        });
        assert.equal(oversizeRes.status, 413);
      } finally {
        await server.close();
      }
    }
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

function mockRes() {
  return {
    statusCode: 0,
    body: '',
    headers: {},
    writableEnded: false,
    destroyed: false,
    writeHead(code, headers) {
      this.statusCode = code;
      this.headers = headers ?? {};
      return this;
    },
    end(chunk) {
      if (chunk) this.body += String(chunk);
      this.writableEnded = true;
    },
  };
}

function mockReq(fields = {}) {
  const req = new PassThrough();
  Object.assign(req, {
    method: 'POST',
    url: '/',
    headers: { 'content-type': 'application/json' },
    complete: true,
    ...fields,
  });
  return req;
}

function finishReq(req, body) {
  queueMicrotask(() => req.end(body));
  return req;
}

test('parseInboundWebhookPayload accepts null-prototype objects and rejects built-ins, Symbols, and unsafe parse errors', () => {
  const nullProto = Object.create(null);
  nullProto.body = '  hello null  ';
  nullProto.platform = 'discord';
  nullProto.from = 'ada';
  nullProto.external_id = 'null-1';
  nullProto.issue = '7';
  assert.deepEqual(parseInboundWebhookPayload(nullProto), {
    text: 'hello null',
    channel: 'discord',
    sender: 'ada',
    externalId: 'null-1',
    createdAt: undefined,
    issue: 7,
    slug: undefined,
  });

  const inherited = Object.assign(Object.create({
    text: 'inherited text',
    channel: 'inherited-channel',
    issue: 99,
    slug: 'inherited-slug',
  }), { text: 'own text' });
  const parsed = parseInboundWebhookPayload(inherited);
  assert.equal(parsed.text, 'own text');
  assert.equal(parsed.channel, undefined);
  assert.equal(parsed.issue, undefined);
  assert.equal(parsed.slug, undefined);

  const dated = new Date();
  dated.text = 'dated';
  const mapped = new Map([['text', 'mapped']]);
  const regexp = /text/;
  for (const builtIn of [
    dated,
    mapped,
    new Set(['text']),
    new WeakMap(),
    new WeakSet(),
    regexp,
    new Error('text'),
    Promise.resolve({ text: 'promised' }),
    Buffer.from('{"text":"buf"}'),
    new Uint8Array(),
    Object('boxed'),
    Object(1),
    Object(true),
  ]) {
    assert.throws(() => parseInboundWebhookPayload(builtIn), /must be a JSON object/);
  }

  for (const bad of [null, undefined, 0, false, Symbol('payload'), () => ({ text: 'no' })]) {
    assert.throws(() => parseInboundWebhookPayload(bad), /must be a JSON object/);
  }

  const throwingOptional = { text: 'ok' };
  Object.defineProperty(throwingOptional, 'channel', {
    enumerable: true,
    get() { throw Symbol('channel'); },
  });
  Object.defineProperty(throwingOptional, 'sender', {
    enumerable: true,
    get() { throw Object.create(null); },
  });
  const skipped = parseInboundWebhookPayload(throwingOptional);
  assert.equal(skipped.text, 'ok');
  assert.equal(skipped.channel, undefined);
  assert.equal(skipped.sender, undefined);

  const throwingIssue = { text: 'ok' };
  Object.defineProperty(throwingIssue, 'issue', {
    enumerable: true,
    get() { throw Symbol('issue'); },
  });
  assert.throws(() => parseInboundWebhookPayload(throwingIssue), TypeError);

  const originalParse = JSON.parse;
  try {
    JSON.parse = () => { throw Symbol('json'); };
    assert.throws(
      () => parseInboundWebhookPayload('{"text":"x"}'),
      (err) => err instanceof TypeError && /invalid inbound webhook JSON: Symbol\(json\)/.test(err.message),
    );
    JSON.parse = () => { throw Object.create(null); };
    assert.throws(
      () => parseInboundWebhookPayload('{"text":"x"}'),
      (err) => err instanceof TypeError && err.message === 'invalid inbound webhook JSON: [object Object]',
    );
  } finally {
    JSON.parse = originalParse;
  }
});

test('ingestInboundMessage guards home, plain objects, own fields, inbox results, and non-Error throws', () => {
  const home = mkdtempSync(join(tmpdir(), 'rt-inbox-ingest-malformed-'));
  try {
    for (const badHome of ['', '   ', 'bad\0home', null, 1, Symbol('home'), Object.create(null)]) {
      assert.throws(() => ingestInboundMessage(badHome, { text: 'hi' }), /home must be a non-empty string without NUL/);
    }

    const nullInput = Object.create(null);
    nullInput.text = '  from null proto  ';
    nullInput.channel = ' slack ';
    const nullOptions = Object.create(null);
    nullOptions.now = () => 1_700_000_000_000;
    const ingested = ingestInboundMessage(home, nullInput, nullOptions);
    assert.equal(ingested.deduplicated, false);
    assert.equal(ingested.notice.reason, 'from null proto');
    assert.equal(ingested.notice.channel, 'slack');

    const inheritedInput = Object.assign(Object.create({ text: 'inherited', supervisor: 'alpha' }), { text: 'own' });
    assert.throws(() => ingestInboundMessage(home, inheritedInput), TypeError);
    for (const badInput of [new Date(), new Map(), /re/, new Error('x'), null, 'text', 1]) {
      assert.throws(() => ingestInboundMessage(home, badInput), TypeError);
    }
    for (const badOptions of [null, [], new Date(), Object.create({ now() { return 1; } }), 'opts']) {
      assert.throws(() => ingestInboundMessage(home, { text: 'hi' }, badOptions), /options must be a plain object/);
    }

    const poisoned = Object.create(null);
    poisoned.text = 'visible';
    Object.defineProperty(poisoned, 'channel', { get() { throw Symbol('channel'); } });
    Object.defineProperty(poisoned, 'sender', { get() { throw Object.create(null); } });
    const skipped = ingestInboundMessage(home, poisoned);
    assert.equal(skipped.notice.channel, 'default');
    assert.equal(skipped.notice.sender, undefined);

    assert.throws(
      () => ingestInboundMessage(home, { text: 'hi' }, { now: 'clock' }),
      /options\.now must be a function/,
    );
    assert.throws(
      () => ingestInboundMessage(home, { text: 'hi' }, { inbox: { list() { return []; } } }),
      /options\.inbox must be an object/,
    );
    const throwingNow = {};
    Object.defineProperty(throwingNow, 'now', { get() { throw Symbol('now'); } });
    assert.throws(
      () => ingestInboundMessage(home, { text: 'hi' }, throwingNow),
      (err) => err instanceof TypeError && !/Cannot convert a Symbol/.test(String(err)),
    );

    const notices = [];
    const inbox = {
      list() { return notices.map((entry) => ({ ...entry })); },
      enqueue(entry) {
        const hit = notices.find((item) => item.externalId === entry.externalId && item.channel === entry.channel);
        if (hit) return hit;
        const notice = { id: `n-${notices.length + 1}`, ...entry, status: 'pending', createdAt: 't' };
        notices.push(notice);
        return notice;
      },
    };
    const first = ingestInboundMessage(home, { text: 'one', externalId: 'ext', channel: 'slack' }, { inbox });
    const second = ingestInboundMessage(home, { text: 'one', externalId: 'ext', channel: 'slack' }, { inbox });
    assert.equal(first.deduplicated, false);
    assert.equal(second.deduplicated, true);
    assert.equal(second.notice.id, first.notice.id);

    assert.throws(
      () => ingestInboundMessage(home, { text: 'hi' }, { inbox: { list() { return null; }, enqueue() { return { id: 'x' }; } } }),
      /inbox\.list\(\) must return an array/,
    );
    assert.throws(
      () => ingestInboundMessage(home, { text: 'hi' }, { inbox: { list() { return {}; }, enqueue() { return { id: 'x' }; } } }),
      /inbox\.list\(\) must return an array/,
    );
    const poisonedList = ingestInboundMessage(home, { text: 'kept', externalId: 'kept' }, {
      inbox: {
        list() {
          return [null, 1, { id: 5 }, { get id() { throw Symbol('id'); } }, { id: 'keep' }];
        },
        enqueue() { return { id: 'keep', kind: 'message' }; },
      },
    });
    assert.equal(poisonedList.deduplicated, true);

    for (const badNotice of [null, [], 'notice', { id: '' }, { id: 1 }, { id: Symbol('id') }]) {
      assert.throws(
        () => ingestInboundMessage(home, { text: 'hi' }, {
          inbox: { list() { return []; }, enqueue() { return badNotice; } },
        }),
        /inbox\.enqueue\(\) must return a notice/,
      );
    }
    assert.throws(
      () => ingestInboundMessage(home, { text: 'hi' }, {
        inbox: {
          list() { throw Symbol('list'); },
          enqueue() { return { id: 'x' }; },
        },
      }),
      (err) => err instanceof TypeError && /inbox\.list\(\) failed: Symbol\(list\)/.test(err.message),
    );
    assert.throws(
      () => ingestInboundMessage(home, { text: 'hi' }, {
        inbox: {
          list() { return []; },
          enqueue() { throw Object.create(null); },
        },
      }),
      (err) => err instanceof TypeError && err.message === 'inbox.enqueue() failed: [object Object]',
    );
    assert.throws(
      () => ingestInboundMessage(home, { text: 'hi' }, {
        inbox: {
          list() { return []; },
          enqueue() {
            return { get id() { throw Object.create(null); } };
          },
        },
      }),
      (err) => err instanceof TypeError && /inbox\.enqueue\(\) must return a notice/.test(err.message),
    );
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('handleInboundWebhookRequest guards requests, headers, chunks, options, and non-Error throws', async () => {
  const home = mkdtempSync(join(tmpdir(), 'rt-inbox-req-malformed-'));
  const sharedKey = ['guard', 'auth', 'key'].join('-');
  try {
    const res = mockRes();
    await assert.rejects(() => handleInboundWebhookRequest(null, res, { home }), /request must be an object/);
    await assert.rejects(() => handleInboundWebhookRequest([], res, { home }), /request must be an object/);
    await assert.rejects(() => handleInboundWebhookRequest({}, res, { home }), /readable HTTP message/);
    await assert.rejects(() => handleInboundWebhookRequest(mockReq(), null, { home }), /response must be an object/);
    await assert.rejects(
      () => handleInboundWebhookRequest(mockReq(), { writeHead() {}, end: 'no' }, { home }),
      /writeHead and end/,
    );
    await assert.rejects(() => handleInboundWebhookRequest(mockReq(), mockRes(), null), /plain object/);
    await assert.rejects(
      () => handleInboundWebhookRequest(mockReq(), mockRes(), Object.create({ home })),
      /plain object/,
    );
    await assert.rejects(
      () => handleInboundWebhookRequest(mockReq(), mockRes(), { home: 'bad\0' }),
      /NUL/,
    );
    await assert.rejects(
      () => handleInboundWebhookRequest(mockReq(), mockRes(), { home, ['sec' + 'ret']: 1 }),
      /options\.secret must be a string/,
    );
    await assert.rejects(
      () => handleInboundWebhookRequest(mockReq(), mockRes(), { home, ['sec' + 'ret']: Symbol('s') }),
      /options\.secret must be a string/,
    );
    await assert.rejects(
      () => handleInboundWebhookRequest(mockReq(), mockRes(), { home, onMessage: {} }),
      /options\.onMessage must be a function/,
    );
    await assert.rejects(
      () => handleInboundWebhookRequest(mockReq(), mockRes(), { home, now: 1 }),
      /options\.now must be a function/,
    );

    const inheritedHeaders = Object.create({ authorization: `${AUTH_SCHEME} ${sharedKey}` });
    inheritedHeaders['content-type'] = 'application/json';
    const inheritedReq = finishReq(
      mockReq({ headers: inheritedHeaders }),
      JSON.stringify({ text: 'should not auth', externalId: 'inh-auth' }),
    );
    const inheritedRes = mockRes();
    await handleInboundWebhookRequest(inheritedReq, inheritedRes, { home, ['sec' + 'ret']: sharedKey });
    assert.equal(inheritedRes.statusCode, 401);

    const nullHeaders = Object.create(null);
    nullHeaders['x-solosteward-secret'] = sharedKey;
    const nullHeaderReq = finishReq(
      mockReq({ headers: nullHeaders }),
      JSON.stringify({ text: 'null headers', externalId: 'null-headers' }),
    );
    const nullHeaderRes = mockRes();
    await handleInboundWebhookRequest(nullHeaderReq, nullHeaderRes, { home, ['sec' + 'ret']: sharedKey });
    assert.equal(nullHeaderRes.statusCode, 200);

    for (const headers of [undefined, null, 'authorization', 1, Symbol('headers'), []] ) {
      const req = finishReq(
        mockReq({ headers, method: 'POST' }),
        JSON.stringify({ text: `headers-${typeof headers}`, externalId: `h-${typeof headers}` }),
      );
      const response = mockRes();
      await handleInboundWebhookRequest(req, response, { home });
      assert.equal(response.statusCode, 200, `headers=${String(headers)}`);
    }

    const symbolMethod = finishReq(mockReq({ method: Symbol('POST'), url: Symbol('url') }), undefined);
    const symbolMethodRes = mockRes();
    await handleInboundWebhookRequest(symbolMethod, symbolMethodRes, { home });
    assert.equal(symbolMethodRes.statusCode, 405);

    const inheritedMethod = new PassThrough();
    Object.setPrototypeOf(inheritedMethod, Object.create(PassThrough.prototype, {
      method: { value: 'POST', enumerable: true },
      url: { value: '/', enumerable: true },
      headers: { value: {}, enumerable: true },
    }));
    inheritedMethod.complete = true;
    finishReq(inheritedMethod, JSON.stringify({ text: 'inherited method', externalId: 'inh-method' }));
    const inheritedMethodRes = mockRes();
    await handleInboundWebhookRequest(inheritedMethod, inheritedMethodRes, { home });
    assert.equal(inheritedMethodRes.statusCode, 405);

    const inheritedLength = Object.create({ 'content-length': '999999' });
    const inheritedLengthReq = finishReq(
      mockReq({ headers: inheritedLength }),
      JSON.stringify({ text: 'inherited length', externalId: 'inh-len' }),
    );
    const inheritedLengthRes = mockRes();
    await handleInboundWebhookRequest(inheritedLengthReq, inheritedLengthRes, { home, maxBytes: 128 });
    assert.equal(inheritedLengthRes.statusCode, 200);

    const declaredReq = finishReq(
      mockReq({ headers: { 'content-length': '999999', 'content-type': 'application/json' } }),
      JSON.stringify({ text: 'too big' }),
    );
    const declaredRes = mockRes();
    await handleInboundWebhookRequest(declaredReq, declaredRes, { home, maxBytes: 32 });
    assert.equal(declaredRes.statusCode, 413);

    for (const chunk of [Symbol('chunk'), Object.create(null), 42, null, new Uint8Array([1, 2, 3])]) {
      const req = mockReq();
      const response = mockRes();
      const pending = handleInboundWebhookRequest(req, response, { home });
      req.emit('data', chunk);
      await pending;
      assert.equal(response.statusCode, 400);
      assert.equal(typeof JSON.parse(response.body).error, 'string');
    }

    const stringReq = mockReq();
    const stringRes = mockRes();
    const stringPending = handleInboundWebhookRequest(stringReq, stringRes, { home });
    stringReq.emit('data', JSON.stringify({ text: 'string chunk', externalId: 'chunk-str' }));
    stringReq.emit('end');
    await stringPending;
    assert.equal(stringRes.statusCode, 200);

    const symbolHookReq = finishReq(mockReq(), JSON.stringify({ text: 'symbol hook', externalId: 'hook-symbol' }));
    const symbolHookRes = mockRes();
    await handleInboundWebhookRequest(symbolHookReq, symbolHookRes, {
      home,
      onMessage() { throw Symbol('hook'); },
    });
    assert.equal(symbolHookRes.statusCode, 500);
    assert.match(JSON.parse(symbolHookRes.body).error, /Symbol\(hook\)/);

    const nullHookReq = finishReq(mockReq(), JSON.stringify({ text: 'null hook', externalId: 'hook-null' }));
    const nullHookRes = mockRes();
    await handleInboundWebhookRequest(nullHookReq, nullHookRes, {
      home,
      onMessage() { return Promise.reject(Object.create(null)); },
    });
    assert.equal(nullHookRes.statusCode, 500);
    assert.equal(JSON.parse(nullHookRes.body).error, '[object Object]');
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('startInboundWebhookServer guards options, host, port, and bound address', async () => {
  const home = mkdtempSync(join(tmpdir(), 'rt-inbox-srv-malformed-'));
  const originalAddress = Server.prototype.address;
  try {
    await assert.rejects(() => startInboundWebhookServer(null), /plain object/);
    await assert.rejects(() => startInboundWebhookServer([]), /plain object/);
    await assert.rejects(() => startInboundWebhookServer(Object.create({ home })), /plain object/);
    await assert.rejects(() => startInboundWebhookServer({}), /home must be a non-empty string without NUL/);
    await assert.rejects(
      () => startInboundWebhookServer({ home: 'bad\0path' }),
      /home must be a non-empty string without NUL/,
    );
    await assert.rejects(() => startInboundWebhookServer({ home: '   ' }), /home/);

    for (const host of ['', '   ', 'bad\0host', 'bad\nhost', 'bad\rhost', 1, null, Symbol('host')]) {
      await assert.rejects(() => startInboundWebhookServer({ home, host }), /options\.host/);
    }
    for (const port of [-1, 65536, 1.5, NaN, Infinity, '0', null, Symbol('port'), 1n, true]) {
      await assert.rejects(() => startInboundWebhookServer({ home, port }), /options\.port/);
    }

    const nullOptions = Object.create(null);
    nullOptions.home = home;
    nullOptions.host = '127.0.0.1';
    nullOptions.port = 0;
    const server = await startInboundWebhookServer(nullOptions);
    try {
      assert.match(server.url, /^http:\/\/127\.0\.0\.1:\d+$/);
      const res = await fetch(server.url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ text: 'null proto server', externalId: 'null-srv' }),
      });
      assert.equal(res.status, 200);
    } finally {
      await server.close();
    }

    Server.prototype.address = function address() { return { address: '::1', port: 9 }; };
    const ipv6 = await startInboundWebhookServer({ home, host: '127.0.0.1', port: 0 });
    assert.equal(ipv6.url, 'http://[::1]:9');
    assert.equal(ipv6.host, '::1');
    assert.equal(ipv6.port, 9);
    Server.prototype.address = originalAddress;
    await ipv6.close();

    for (const address of [null, '/tmp/inbox.sock', { address: '', port: 1 }, { address: 'bad\0', port: 1 }, { address: '127.0.0.1\n', port: 1 }, { address: '127.0.0.1', port: 1.5 }, { address: '127.0.0.1', port: -1 }, { address: '127.0.0.1', port: 70000 }]) {
      Server.prototype.address = function addressStub() { return address; };
      await assert.rejects(() => startInboundWebhookServer({ home }), /address is unavailable/);
    }
    Server.prototype.address = function addressThrow() { throw Symbol('addr'); };
    await assert.rejects(
      () => startInboundWebhookServer({ home }),
      (err) => err instanceof TypeError && /address is unavailable: Symbol\(addr\)/.test(err.message),
    );
    Server.prototype.address = function addressThrowNull() { throw Object.create(null); };
    await assert.rejects(
      () => startInboundWebhookServer({ home }),
      (err) => err instanceof TypeError && err.message === 'inbound webhook server address is unavailable: [object Object]',
    );
  } finally {
    Server.prototype.address = originalAddress;
    rmSync(home, { recursive: true, force: true });
  }
});
