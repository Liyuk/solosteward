import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { main } from '../runtime/cli.ts';
import { openOutbox, outboxPath } from '../runtime/outbox.ts';
import { dataRoot } from '../runtime/registry.ts';

const BIN = fileURLToPath(new URL('../bin/solosteward.ts', import.meta.url));

function makeHome(t) {
  const base = mkdtempSync(join(tmpdir(), 'rt-outbox-cli-'));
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

function runBin(args, env) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [BIN, ...args], { env, encoding: 'utf8' });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => { stdout += String(chunk); });
    child.stderr.on('data', (chunk) => { stderr += String(chunk); });
    child.on('error', reject);
    child.on('close', (status) => resolve({ status, stdout, stderr }));
  });
}

test('roundtable outbox CLI validates subcommands, flags, and arguments', async (t) => {
  const { home } = makeHome(t);

  for (const args of [['outbox'], ['outbox', 'bogus']]) {
    const io = captureStreams();
    const code = await main(args, { home, stdout: io.stdout, stderr: io.stderr });
    assert.equal(code, 2);
    assert.match(io.err, /subcommand must be list or flush/);
  }

  {
    const io = captureStreams();
    const code = await main(['outbox', 'list', 'extra'], { home, stdout: io.stdout, stderr: io.stderr });
    assert.equal(code, 2);
    assert.match(io.err, /unexpected positional argument "extra"/);
  }

  {
    const io = captureStreams();
    const code = await main(['outbox', 'list', '--bogus'], { home, stdout: io.stdout, stderr: io.stderr });
    assert.equal(code, 2);
    assert.match(io.err, /Unknown option '--bogus'/);
  }

  {
    const io = captureStreams();
    const code = await main(['outbox', 'list', '--status', 'invalid'], { home, stdout: io.stdout, stderr: io.stderr });
    assert.equal(code, 2);
    assert.match(io.err, /invalid --status "invalid"/);
  }

  {
    const io = captureStreams();
    const code = await main(['outbox', 'list', '--channel', '   '], { home, stdout: io.stdout, stderr: io.stderr });
    assert.equal(code, 2);
    assert.match(io.err, /--channel must not be empty/);
  }

  {
    const io = captureStreams();
    const code = await main(['outbox', 'flush', '--status', 'pending'], { home, stdout: io.stdout, stderr: io.stderr });
    assert.equal(code, 2);
    assert.match(io.err, /--status is not supported for flush/);
  }

  {
    const io = captureStreams();
    const code = await main(['outbox', 'flush', '--channel', ''], { home, stdout: io.stdout, stderr: io.stderr });
    assert.equal(code, 2);
    assert.match(io.err, /--channel must not be empty/);
  }
});

test('roundtable outbox list filters by status and channel and supports --json', async (t) => {
  const { home } = makeHome(t);
  let now = 1_700_000_000_000;

  // Empty list
  {
    const io = captureStreams();
    const code = await main(['outbox', 'list'], { home, stdout: io.stdout, stderr: io.stderr });
    assert.equal(code, 0, io.err);
    assert.equal(io.out, 'outbox: empty\n');
  }
  {
    const io = captureStreams();
    const code = await main(['outbox', 'list', '--json'], { home, stdout: io.stdout, stderr: io.stderr });
    assert.equal(code, 0, io.err);
    assert.deepEqual(JSON.parse(io.out), []);
  }

  const ob = openOutbox(outboxPath(home), { now: () => now, maxAttempts: 1 });
  ob.enqueue({ id: 'm1', channel: 'slack', kind: 'notice', payload: { text: 'delivered' } });
  ob.enqueue({ id: 'm2', channel: 'telegram', kind: 'alert', payload: { text: 'dead' } });
  await ob.flush(
    {
      slack: { send: async () => ({ ok: true, externalId: 'ext-1' }) },
      telegram: { send: async () => ({ ok: false, error: 'bad gateway' }) },
    },
    { now: () => now, maxAttempts: 1 },
  );
  now += 5000;
  ob.enqueue({ id: 'm3', channel: 'slack', kind: 'digest', payload: { text: 'pending-slack' } });
  ob.enqueue({ id: 'm4', channel: 'telegram', kind: 'notice', payload: { text: 'pending-tg' } });

  // List all (plain text)
  {
    const io = captureStreams();
    const code = await main(['outbox', 'list'], { home, stdout: io.stdout, stderr: io.stderr });
    assert.equal(code, 0, io.err);
    const lines = io.out.trim().split('\n');
    assert.equal(lines.length, 4);
    assert.equal(lines[0], 'm1 delivered [slack] notice attempts=1');
    assert.equal(lines[1], 'm2 dead_letter [telegram] alert attempts=1 error=bad gateway');
    assert.equal(lines[2], 'm3 pending [slack] digest attempts=0');
    assert.equal(lines[3], 'm4 pending [telegram] notice attempts=0');
  }

  // Filter by --status
  {
    const io = captureStreams();
    const code = await main(['outbox', 'list', '--status', 'dead_letter', '--json'], {
      home,
      stdout: io.stdout,
      stderr: io.stderr,
    });
    assert.equal(code, 0, io.err);
    const rows = JSON.parse(io.out);
    assert.deepEqual(rows.map((r) => r.id), ['m2']);
  }

  // Filter by --channel
  {
    const io = captureStreams();
    const code = await main(['outbox', 'list', '--channel', 'slack', '--json'], {
      home,
      stdout: io.stdout,
      stderr: io.stderr,
    });
    assert.equal(code, 0, io.err);
    const rows = JSON.parse(io.out);
    assert.deepEqual(rows.map((r) => r.id), ['m1', 'm3']);
  }

  // Filter by --status and --channel
  {
    const io = captureStreams();
    const code = await main(['outbox', 'list', '--status', 'pending', '--channel', 'telegram', '--json'], {
      home,
      stdout: io.stdout,
      stderr: io.stderr,
    });
    assert.equal(code, 0, io.err);
    const rows = JSON.parse(io.out);
    assert.deepEqual(rows.map((r) => r.id), ['m4']);
  }
});

test('roundtable outbox flush delivers via SOLOSTEWARD_WEBHOOK_URL and supervisor.json and supports --channel', async (t) => {
  const { home, env } = makeHome(t);
  let now = 1_700_000_000_000;

  const root = dataRoot(home);
  mkdirSync(root, { recursive: true });
  writeFileSync(
    join(root, 'supervisor.json'),
    JSON.stringify({
      channels: {
        slack: { url: 'https://hooks.example.test/slack', headers: { 'x-token': 'sec' } },
      },
    }),
  );

  const ob = openOutbox(outboxPath(home), { now: () => now });
  ob.enqueue({ id: 's1', channel: 'slack', kind: 'notice', payload: { text: 'hi slack' } });
  ob.enqueue({ id: 't1', channel: 'telegram', kind: 'notice', payload: { text: 'hi tg' } });
  ob.enqueue({ id: 't2', channel: 'telegram', kind: 'notice', payload: { text: 'fail tg' } });

  const calls = [];
  const mockFetch = async (url, init) => {
    const body = JSON.parse(init.body);
    calls.push({ url, headers: init.headers, id: body.id });
    if (body.id === 't2') return { ok: false, status: 500 };
    return { ok: true, status: 200 };
  };

  // Flush only slack first
  {
    const io = captureStreams();
    const code = await main(['outbox', 'flush', '--channel', 'slack'], {
      home,
      env: { ...env, SOLOSTEWARD_WEBHOOK_URL: 'https://hooks.example.test/default' },
      fetch: mockFetch,
      now: () => now,
      stdout: io.stdout,
      stderr: io.stderr,
    });
    assert.equal(code, 0, io.err);
    assert.equal(io.out, 'outbox flush: delivered=1 retried=0 dead_lettered=0 skipped=0\n');
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, 'https://hooks.example.test/slack');
    assert.equal(calls[0].headers['x-token'], 'sec');
    assert.equal(calls[0].id, 's1');
  }

  // Flush remaining (telegram uses SOLOSTEWARD_WEBHOOK_URL default adapter)
  {
    const io = captureStreams();
    const code = await main(['outbox', 'flush'], {
      home,
      env: { ...env, SOLOSTEWARD_WEBHOOK_URL: 'https://hooks.example.test/default' },
      fetch: mockFetch,
      now: () => now,
      stdout: io.stdout,
      stderr: io.stderr,
    });
    assert.equal(code, 0, io.err);
    assert.equal(io.out, 'outbox flush: delivered=1 retried=1 dead_lettered=0 skipped=0\n');
    assert.equal(calls.length, 3);
    assert.equal(calls[1].url, 'https://hooks.example.test/default');
    assert.equal(calls[2].url, 'https://hooks.example.test/default');
  }

  const after = openOutbox(outboxPath(home));
  assert.equal(after.get('s1')?.status, 'delivered');
  assert.equal(after.get('t1')?.status, 'delivered');
  assert.equal(after.get('t2')?.status, 'pending');
  assert.equal(after.get('t2')?.attempts, 1);
});

test('roundtable outbox flush keeps an own Object.prototype channel adapter and falls back otherwise', async (t) => {
  const { home, env } = makeHome(t);
  const now = 1_700_000_000_000;
  const root = dataRoot(home);
  mkdirSync(root, { recursive: true });
  writeFileSync(
    join(root, 'supervisor.json'),
    JSON.stringify({
      webhookUrl: 'https://hooks.example.test/default',
      channels: {
        toString: { url: 'https://hooks.example.test/tostring' },
      },
    }),
  );

  const ob = openOutbox(outboxPath(home), { now: () => now });
  ob.enqueue({ id: 'own-1', channel: 'toString', kind: 'notice', payload: { text: 'own adapter' } });
  ob.enqueue({ id: 'fb-1', channel: 'constructor', kind: 'notice', payload: { text: 'fallback adapter' } });

  const calls = [];
  const mockFetch = async (url, init) => {
    const body = JSON.parse(init.body);
    calls.push({ url, id: body.id, channel: body.channel });
    return { ok: true, status: 200 };
  };

  const io = captureStreams();
  const code = await main(['outbox', 'flush'], {
    home,
    env,
    fetch: mockFetch,
    now: () => now,
    stdout: io.stdout,
    stderr: io.stderr,
  });
  assert.equal(code, 0, io.err);
  assert.equal(io.out, 'outbox flush: delivered=2 retried=0 dead_lettered=0 skipped=0\n');
  assert.deepEqual(calls, [
    { url: 'https://hooks.example.test/tostring', id: 'own-1', channel: 'toString' },
    { url: 'https://hooks.example.test/default', id: 'fb-1', channel: 'constructor' },
  ]);
});

test('roundtable outbox flush applies default adapter for Object.prototype channel names', async (t) => {
  const { home, env } = makeHome(t);
  const now = 1_700_000_000_000;

  const ob = openOutbox(outboxPath(home), { now: () => now });
  ob.enqueue({ id: 'p1', channel: 'toString', kind: 'notice', payload: { text: 'toString channel' } });
  ob.enqueue({ id: 'p2', channel: 'constructor', kind: 'notice', payload: { text: 'constructor channel' } });

  const calls = [];
  const mockFetch = async (url, init) => {
    const body = JSON.parse(init.body);
    calls.push({ url, id: body.id, channel: body.channel });
    return { ok: true, status: 200 };
  };

  const io = captureStreams();
  const code = await main(['outbox', 'flush'], {
    home,
    env: { ...env, SOLOSTEWARD_WEBHOOK_URL: 'https://hooks.example.test/default' },
    fetch: mockFetch,
    now: () => now,
    stdout: io.stdout,
    stderr: io.stderr,
  });
  assert.equal(code, 0, io.err);
  assert.equal(io.out, 'outbox flush: delivered=2 retried=0 dead_lettered=0 skipped=0\n');
  assert.deepEqual(calls, [
    { url: 'https://hooks.example.test/default', id: 'p1', channel: 'toString' },
    { url: 'https://hooks.example.test/default', id: 'p2', channel: 'constructor' },
  ]);
});

test('bin/solosteward.ts executes outbox list and outbox flush end-to-end', async (t) => {
  const { home, env } = makeHome(t);
  const received = [];
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', () => {
      received.push(JSON.parse(body));
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{"ok":true}');
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const addr = server.address();
  const webhookUrl = `http://127.0.0.1:${addr.port}/webhook`;

  // Enqueue via openOutbox using the same XDG/HOME env?
  // bin/solosteward.ts uses dataRoot(homedir()) which respects env.HOME (or XDG_STATE_HOME? Let's check: outboxPath uses dataRoot(home)).
  openOutbox(outboxPath(home)).enqueue({
    id: 'e2e-1',
    channel: 'im',
    kind: 'notification',
    payload: { text: 'hello' },
  });

  const listBefore = await runBin(['outbox', 'list', '--status', 'pending'], env);
  assert.equal(listBefore.status, 0, listBefore.stderr);
  assert.match(listBefore.stdout, /^e2e-1 pending \[im\] notification attempts=0\n$/);

  const flush = await runBin(['outbox', 'flush'], { ...env, SOLOSTEWARD_WEBHOOK_URL: webhookUrl });
  assert.equal(flush.status, 0, flush.stderr);
  assert.equal(flush.stdout, 'outbox flush: delivered=1 retried=0 dead_lettered=0 skipped=0\n');
  assert.equal(received.length, 1);
  assert.equal(received[0].id, 'e2e-1');

  const listAfter = await runBin(['outbox', 'list', '--status', 'delivered', '--json'], env);
  assert.equal(listAfter.status, 0, listAfter.stderr);
  const entries = JSON.parse(listAfter.stdout);
  assert.equal(entries.length, 1);
  assert.equal(entries[0].id, 'e2e-1');
  assert.equal(entries[0].status, 'delivered');
});
