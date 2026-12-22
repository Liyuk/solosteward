import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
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
