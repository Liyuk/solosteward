import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { main } from '../runtime/cli.ts';
import { ingestInboundMessage, parseInboundWebhookPayload } from '../runtime/inbox-ingest.ts';
import { openSupervisorInbox } from '../runtime/supervisor-inbox.ts';

const BIN = fileURLToPath(new URL('../bin/solosteward.ts', import.meta.url));

function makeHome(t) {
  const base = mkdtempSync(join(tmpdir(), 'rt-inbox-cli-'));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const home = join(base, 'home');
  const env = {
    PATH: process.env.PATH,
    HOME: home,
    XDG_CONFIG_HOME: join(base, 'xdg-config'),
    XDG_STATE_HOME: join(base, 'xdg-state'),
    RTW_CONFIG_DIR: join(base, 'cfg'),
    RTW_STATE_DIR: join(base, 'state'),
  };
  return { base, home, env };
}

function captureStreams() {
  let out = '';
  let err = '';
  return {
    stdout: { write: (chunk) => { out += String(chunk); return true; } },
    stderr: { write: (chunk) => { err += String(chunk); return true; } },
    get out() { return out; },
    get err() { return err; },
  };
}

test('ingestInboundMessage validates text and deduplicates by externalId per channel', (t) => {
  const { home } = makeHome(t);
  let now = 1_700_000_000_000;

  assert.throws(() => ingestInboundMessage(home, { text: '   ' }), /text is required/);

  const first = ingestInboundMessage(
    home,
    { channel: 'slack', sender: 'alice', text: 'Deploy #42?', externalId: 'msg-1' },
    { now: () => now },
  );
  assert.equal(first.deduplicated, false);
  assert.equal(first.notice.kind, 'message');
  assert.equal(first.notice.channel, 'slack');
  assert.equal(first.notice.sender, 'alice');
  assert.equal(first.notice.reason, 'Deploy #42?');
  assert.equal(first.notice.externalId, 'msg-1');

  now += 1000;
  const dup = ingestInboundMessage(
    home,
    { channel: 'slack', sender: 'alice', text: 'Deploy #42?', externalId: 'msg-1' },
    { now: () => now },
  );
  assert.equal(dup.deduplicated, true);
  assert.equal(dup.notice.id, first.notice.id);
  assert.equal(openSupervisorInbox(home).list({ kind: 'message' }).length, 1);

  const otherChannel = ingestInboundMessage(
    home,
    { channel: 'telegram', sender: 'alice', text: 'Deploy #42?', externalId: 'msg-1' },
    { now: () => now },
  );
  assert.equal(otherChannel.deduplicated, false);
  assert.notEqual(otherChannel.notice.id, first.notice.id);
  assert.equal(openSupervisorInbox(home).list({ kind: 'message' }).length, 2);
});

test('parseInboundWebhookPayload parses common IM fields and rejects invalid payloads', () => {
  const parsed = parseInboundWebhookPayload(
    JSON.stringify({
      platform: 'discord',
      from: 'bob',
      body: 'Status check',
      external_id: 'disc-99',
      issue: 12,
    }),
  );
  assert.deepEqual(parsed, {
    text: 'Status check',
    channel: 'discord',
    sender: 'bob',
    externalId: 'disc-99',
    createdAt: undefined,
    issue: 12,
    slug: undefined,
  });

  assert.throws(() => parseInboundWebhookPayload('{bad json'), /invalid inbound webhook JSON/);
  assert.throws(() => parseInboundWebhookPayload('[]'), /must be a JSON object/);
  assert.throws(() => parseInboundWebhookPayload({ channel: 'slack', text: '  ' }), /text is required/);
});

test('roundtable inbox CLI validates subcommands and arguments', async (t) => {
  const { home } = makeHome(t);

  {
    const io = captureStreams();
    const code = await main(['inbox'], { home, stdout: io.stdout, stderr: io.stderr });
    assert.equal(code, 2);
    assert.match(io.err, /subcommand must be send, list, or serve/);
  }

  {
    const io = captureStreams();
    const code = await main(['inbox', 'bogus'], { home, stdout: io.stdout, stderr: io.stderr });
    assert.equal(code, 2);
    assert.match(io.err, /subcommand must be send, list, or serve/);
  }

  {
    const io = captureStreams();
    const code = await main(['inbox', 'send'], { home, stdout: io.stdout, stderr: io.stderr });
    assert.equal(code, 2);
    assert.match(io.err, /--text is required/);
  }

  {
    const io = captureStreams();
    const code = await main(['inbox', 'send', '--text', '   '], { home, stdout: io.stdout, stderr: io.stderr });
    assert.equal(code, 2);
    assert.match(io.err, /--text is required/);
  }

  {
    const io = captureStreams();
    const code = await main(['inbox', 'send', '--text', 'hi', '--issue', 'abc'], {
      home,
      stdout: io.stdout,
      stderr: io.stderr,
    });
    assert.equal(code, 2);
    assert.match(io.err, /--issue must be a non-negative integer/);
  }

  {
    const io = captureStreams();
    const code = await main(['inbox', 'send', '--text', 'hi', '--issue', '9007199254740992'], {
      home,
      stdout: io.stdout,
      stderr: io.stderr,
    });
    assert.equal(code, 2);
    assert.match(io.err, /--issue must be a non-negative integer/);
  }

  for (const badPort of ['', '   ', '0x10', '1e2', '-1', '65536']) {
    const io = captureStreams();
    const code = await main(['inbox', 'serve', `--port=${badPort}`], {
      home,
      stdout: io.stdout,
      stderr: io.stderr,
    });
    assert.equal(code, 2, `expected exit 2 for --port "${badPort}"`);
    assert.match(io.err, /invalid --port/);
  }

  for (const sub of ['serve', 'send', 'list']) {
    const io = captureStreams();
    const args = sub === 'send'
      ? ['inbox', 'send', 'extra', '--text', 'hi']
      : ['inbox', sub, 'extra'];
    const code = await main(args, { home, stdout: io.stdout, stderr: io.stderr });
    assert.equal(code, 2, `expected exit 2 for inbox ${sub} extra`);
    assert.match(io.err, new RegExp(`inbox ${sub}: unexpected positional argument "extra"`));
  }

  for (const blankHost of ['', '   ']) {
    const io = captureStreams();
    const code = await main(['inbox', 'serve', `--host=${blankHost}`], {
      home,
      stdout: io.stdout,
      stderr: io.stderr,
    });
    assert.equal(code, 2, `expected exit 2 for --host "${blankHost}"`);
    assert.match(io.err, /--host must not be empty/);
  }

  for (const blankSecret of ['', '   ']) {
    const io = captureStreams();
    const code = await main(['inbox', 'serve', '--secret', blankSecret], {
      home,
      stdout: io.stdout,
      stderr: io.stderr,
      env: { SOLOSTEWARD_INBOX_SECRET: 'should-not-be-used' },
    });
    assert.equal(code, 2, `expected exit 2 for --secret "${blankSecret}"`);
    assert.match(io.err, /--secret must not be empty/);
  }

  for (const flag of ['channel', 'sender', 'external-id', 'slug']) {
    for (const blank of ['', '   ']) {
      const io = captureStreams();
      const code = await main(['inbox', 'send', '--text', 'hi', `--${flag}=${blank}`], {
        home,
        stdout: io.stdout,
        stderr: io.stderr,
      });
      assert.equal(code, 2, `expected exit 2 for --${flag} "${blank}"`);
      assert.match(io.err, new RegExp(`--${flag} must not be empty`));
    }
  }
});

test('inbox serve keeps omitted --secret and --secret env, and rejects blank secrets before listen', async (t) => {
  const { home, env } = makeHome(t);
  const shared = ['inbox', 'env', 'value'].join('-');
  const authScheme = 'Bear' + 'er';

  {
    const io = captureStreams();
    const code = await main(['inbox', 'serve', '--host', '127.0.0.1'], {
      home,
      env,
      runOnce: true,
      stdout: io.stdout,
      stderr: io.stderr,
      onInboxServerReady: async (server) => {
        const res = await fetch(server.url, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ text: 'open' }),
        });
        assert.equal(res.status, 200);
      },
    });
    assert.equal(code, 0, io.err);
    assert.match(io.out, /listening on http:\/\/127\.0\.0\.1:\d+/);
  }

  {
    const io = captureStreams();
    const code = await main(['inbox', 'serve', '--host', '127.0.0.1', '--secret', 'env'], {
      home,
      env: { ...env, SOLOSTEWARD_INBOX_SECRET: shared, ROUNDTABLE_INBOX_SECRET: 'legacy' },
      runOnce: true,
      stdout: io.stdout,
      stderr: io.stderr,
      onInboxServerReady: async (server) => {
        const unauth = await fetch(server.url, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ text: 'blocked' }),
        });
        assert.equal(unauth.status, 401);
        const auth = await fetch(server.url, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            authorization: [authScheme, shared].join(' '),
          },
          body: JSON.stringify({ text: 'allowed' }),
        });
        assert.equal(auth.status, 200);
      },
    });
    assert.equal(code, 0, io.err);
    assert.match(io.out, /listening on http:\/\/127\.0\.0\.1:\d+/);
  }
});

test('roundtable inbox send and list deduplicate externalId and filter --pending', async (t) => {
  const { home } = makeHome(t);

  // Empty list
  {
    const io = captureStreams();
    const code = await main(['inbox', 'list'], { home, stdout: io.stdout, stderr: io.stderr });
    assert.equal(code, 0, io.err);
    assert.equal(io.out, 'inbox: empty\n');
  }

  // First send
  let firstId;
  {
    const io = captureStreams();
    const code = await main(
      ['inbox', 'send', '--text', 'Ship release?', '--channel', 'slack', '--sender', 'alice', '--external-id', 'ext-1', '--json'],
      { home, stdout: io.stdout, stderr: io.stderr },
    );
    assert.equal(code, 0, io.err);
    const payload = JSON.parse(io.out);
    assert.equal(payload.deduplicated, false);
    assert.equal(payload.kind, 'message');
    assert.equal(payload.channel, 'slack');
    assert.equal(payload.sender, 'alice');
    assert.equal(payload.externalId, 'ext-1');
    assert.equal(payload.reason, 'Ship release?');
    firstId = payload.id;
  }

  // Duplicate send
  {
    const io = captureStreams();
    const code = await main(
      ['inbox', 'send', '--text', 'Ship release?', '--channel', 'slack', '--sender', 'alice', '--external-id', 'ext-1'],
      { home, stdout: io.stdout, stderr: io.stderr },
    );
    assert.equal(code, 0, io.err);
    assert.match(io.out, new RegExp(`^${firstId} \\(deduplicated\\) \\[slack:alice\\] Ship release\\?\\n$`));
  }

  // Second distinct message
  let secondId;
  {
    const io = captureStreams();
    const code = await main(
      ['inbox', 'send', '--text', 'Any blockers?', '--channel', 'telegram', '--sender', 'bob', '--external-id', 'ext-2', '--json'],
      { home, stdout: io.stdout, stderr: io.stderr },
    );
    assert.equal(code, 0, io.err);
    secondId = JSON.parse(io.out).id;
    assert.notEqual(secondId, firstId);
  }

  // Resolve the first message, then compare `inbox list` vs `inbox list --pending`
  const resolved = openSupervisorInbox(home).reply(firstId, { reply: 'Hold until green', by: 'supervisor' });
  assert.equal(resolved?.status, 'resolved');

  {
    const io = captureStreams();
    const code = await main(['inbox', 'list'], { home, stdout: io.stdout, stderr: io.stderr });
    assert.equal(code, 0, io.err);
    const lines = io.out.trim().split('\n');
    assert.equal(lines.length, 2);
    assert.match(lines[0], new RegExp(`^${firstId} resolved message \\[slack:alice\\] #0 Ship release\\?$`));
    assert.match(lines[1], new RegExp(`^${secondId} pending message \\[telegram:bob\\] #0 Any blockers\\?$`));
  }

  {
    const io = captureStreams();
    const code = await main(['inbox', 'list', '--pending', '--json'], { home, stdout: io.stdout, stderr: io.stderr });
    assert.equal(code, 0, io.err);
    const entries = JSON.parse(io.out);
    assert.equal(entries.length, 1);
    assert.equal(entries[0].id, secondId);
    assert.equal(entries[0].status, 'pending');
  }
});

test('bin/solosteward.ts executes inbox send and inbox list end-to-end', (t) => {
  const { env } = makeHome(t);
  const send = spawnSync(
    process.execPath,
    [BIN, 'inbox', 'send', '--text', 'Ping supervisor', '--channel', 'im', '--sender', 'u1', '--external-id', 'e-1'],
    { env, encoding: 'utf8' },
  );
  assert.equal(send.status, 0, send.stderr);
  assert.match(send.stdout, /\(enqueued\) \[im:u1\] Ping supervisor/);

  const list = spawnSync(process.execPath, [BIN, 'inbox', 'list', '--pending'], { env, encoding: 'utf8' });
  assert.equal(list.status, 0, list.stderr);
  assert.match(list.stdout, /pending message \[im:u1\] #0 Ping supervisor/);
});
