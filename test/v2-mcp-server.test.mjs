import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { PassThrough } from 'node:stream';
import test from 'node:test';

import { main } from '../runtime/cli.ts';
import {
  JSONRPC_INTERNAL_ERROR,
  JSONRPC_INVALID_PARAMS,
  JSONRPC_INVALID_REQUEST,
  JSONRPC_METHOD_NOT_FOUND,
  JSONRPC_PARSE_ERROR,
  MCP_PROTOCOL_VERSION,
  MCP_TOOLS,
  createMcpRequestHandler,
  runMcpServer,
} from '../runtime/mcp-server.ts';
import { addProject } from '../runtime/registry.ts';
import { openSupervisorInbox } from '../runtime/supervisor-inbox.ts';

function makeStreamWriter() {
  const chunks = [];
  const stream = new PassThrough();
  stream.on('data', (chunk) => chunks.push(chunk.toString('utf8')));
  return {
    stream,
    text: () => chunks.join(''),
    lines: () => chunks.join('').split('\n').filter(Boolean).map((line) => JSON.parse(line)),
  };
}

async function withTempHome(fn) {
  const root = await mkdtemp(join(tmpdir(), 'solosteward-mcp-test-'));
  const home = join(root, 'home');
  const repo = join(root, 'repo');
  await mkdir(home, { recursive: true });
  await mkdir(join(repo, '.git'), { recursive: true });
  await mkdir(join(repo, '.roundtable'), { recursive: true });
  await writeFile(join(repo, '.solosteward.yml'), 'lanes: 1\n', 'utf8');
  await addProject(home, {
    slug: 'owner__repo',
    owner: 'owner',
    repo: 'repo',
    checkout: repo,
  });
  try {
    await fn({ root, home, repo });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

test('MCP request handler handles initialize, notifications/initialized, ping, and tools/list', async () => {
  await withTempHome(async ({ home }) => {
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const handle = createMcpRequestHandler({ home, stdin, stdout, version: '9.9.9' });

    const initRes = await handle(JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: MCP_PROTOCOL_VERSION,
        capabilities: {},
        clientInfo: { name: 'test-client', version: '1.0.0' },
      },
    }));
    assert.equal(initRes?.jsonrpc, '2.0');
    assert.equal(initRes?.id, 1);
    assert.deepEqual(initRes?.result, {
      protocolVersion: MCP_PROTOCOL_VERSION,
      capabilities: { tools: {} },
      serverInfo: { name: 'solosteward', version: '9.9.9' },
    });

    const notifRes = await handle(JSON.stringify({
      jsonrpc: '2.0',
      method: 'notifications/initialized',
    }));
    assert.equal(notifRes, null);

    const pingRes = await handle(JSON.stringify({
      jsonrpc: '2.0',
      id: 'ping-1',
      method: 'ping',
    }));
    assert.deepEqual(pingRes, { jsonrpc: '2.0', id: 'ping-1', result: {} });

    const listRes = await handle(JSON.stringify({
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/list',
    }));
    const tools = listRes?.result?.tools;
    assert.ok(Array.isArray(tools));
    assert.deepEqual(
      tools.map((t) => t.name),
      ['solosteward_status', 'solosteward_queue', 'solosteward_inbox_send', 'solosteward_chat'],
    );
    for (const tool of tools) {
      assert.equal(typeof tool.description, 'string');
      assert.equal(tool.inputSchema?.type, 'object');
    }
  });
});

test('MCP tools/call executes status, queue, inbox_send, and chat reusing runtime modules', async () => {
  await withTempHome(async ({ home, repo }) => {
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    let chatPrompts = [];

    const stubBinding = {
      model: 'stub-model',
      worktree: repo,
      adapter: {
        name: 'stub',
        async runSession(input) {
          chatPrompts.push(input.prompt);
          return {
            ok: true,
            sessionId: 'sess-mcp-1',
            text: 'All lanes healthy.\n[DIRECTIVE: remember note="mcp check ok"]',
            exitCode: 0,
          };
        },
      },
    };

    const handle = createMcpRequestHandler({
      home,
      cwd: repo,
      stdin,
      stdout,
      now: () => Date.parse('2026-04-01T12:00:00.000Z'),
      openForge: async () => ({
        async listIssues() {
          return [
            { number: 42, title: 'Queued go issue', body: 'Files: runtime/mcp-server.ts\n', labels: ['ss:go'], state: 'open' },
            { number: 43, title: 'Candidate issue', body: 'Files: runtime/cli.ts\n', labels: ['enhancement'], state: 'open' },
          ];
        },
        async listPulls() {
          return [];
        },
      }),
      supervisorBinding: stubBinding,
    });

    const statusRes = await handle(JSON.stringify({
      jsonrpc: '2.0',
      id: 10,
      method: 'tools/call',
      params: { name: 'solosteward_status', arguments: {} },
    }));
    assert.equal(statusRes?.result?.isError, undefined);
    assert.match(statusRes?.result?.content?.[0]?.text ?? '', /owner\/repo/);
    assert.match(statusRes?.result?.content?.[0]?.text ?? '', /lane 1\s+idle/);

    const queueRes = await handle(JSON.stringify({
      jsonrpc: '2.0',
      id: 11,
      method: 'tools/call',
      params: { name: 'solosteward_queue', arguments: {} },
    }));
    assert.equal(queueRes?.result?.isError, undefined);
    const queuePayload = JSON.parse(queueRes?.result?.content?.[0]?.text ?? '{}');
    assert.equal(queuePayload.allLanesIdle, true);
    assert.equal(queuePayload.idleLanes, 1);
    assert.equal(queuePayload.queuedRtGoCount, 1);
    assert.equal(queuePayload.candidates.length, 1);
    assert.equal(queuePayload.candidates[0].number, 43);

    const inboxRes1 = await handle(JSON.stringify({
      jsonrpc: '2.0',
      id: 12,
      method: 'tools/call',
      params: {
        name: 'solosteward_inbox_send',
        arguments: {
          text: 'Please prioritize #42',
          channel: 'cursor',
          sender: 'alice',
          externalId: 'ext-123',
          issue: 42,
        },
      },
    }));
    assert.equal(inboxRes1?.result?.isError, undefined);
    const inboxPayload1 = JSON.parse(inboxRes1?.result?.content?.[0]?.text ?? '{}');
    assert.equal(inboxPayload1.deduplicated, false);
    assert.equal(inboxPayload1.channel, 'cursor');
    assert.equal(inboxPayload1.issue, 42);

    const inboxRes2 = await handle(JSON.stringify({
      jsonrpc: '2.0',
      id: 13,
      method: 'tools/call',
      params: {
        name: 'solosteward_inbox_send',
        arguments: {
          text: 'Please prioritize #42',
          channel: 'cursor',
          sender: 'alice',
          externalId: 'ext-123',
          issue: 42,
        },
      },
    }));
    const inboxPayload2 = JSON.parse(inboxRes2?.result?.content?.[0]?.text ?? '{}');
    assert.equal(inboxPayload2.deduplicated, true);
    assert.equal(openSupervisorInbox(home).pending().length, 1);

    const chatRes = await handle(JSON.stringify({
      jsonrpc: '2.0',
      id: 14,
      method: 'tools/call',
      params: {
        name: 'solosteward_chat',
        arguments: { message: 'What is the queue status?' },
      },
    }));
    assert.equal(chatRes?.result?.isError, undefined);
    const chatPayload = JSON.parse(chatRes?.result?.content?.[0]?.text ?? '{}');
    assert.equal(chatPayload.sessionId, 'sess-mcp-1');
    assert.equal(chatPayload.turnCount, 1);
    assert.match(chatPayload.text, /All lanes healthy/);
    assert.equal(chatPrompts.length, 1);
  });
});

test('MCP request handler returns JSON-RPC errors and tool isError results on invalid inputs', async () => {
  await withTempHome(async ({ home }) => {
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const handle = createMcpRequestHandler({ home, stdin, stdout });

    const parseErr = await handle('{not-json');
    assert.equal(parseErr?.id, null);
    assert.equal(parseErr?.error?.code, JSONRPC_PARSE_ERROR);

    const invalidReq = await handle(JSON.stringify({ jsonrpc: '1.0', id: 1, method: 'ping' }));
    assert.equal(invalidReq?.id, 1);
    assert.equal(invalidReq?.error?.code, JSONRPC_INVALID_REQUEST);

    const unknownMethod = await handle(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'resources/list' }));
    assert.equal(unknownMethod?.id, 2);
    assert.equal(unknownMethod?.error?.code, JSONRPC_METHOD_NOT_FOUND);

    const missingToolName = await handle(JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: {} }));
    assert.equal(missingToolName?.error?.code, JSONRPC_INVALID_PARAMS);

    const unknownTool = await handle(JSON.stringify({
      jsonrpc: '2.0',
      id: 4,
      method: 'tools/call',
      params: { name: 'solosteward_nope', arguments: {} },
    }));
    assert.equal(unknownTool?.error?.code, JSONRPC_INVALID_PARAMS);

    const badArgsType = await handle(JSON.stringify({
      jsonrpc: '2.0',
      id: 5,
      method: 'tools/call',
      params: { name: 'solosteward_status', arguments: ['bad'] },
    }));
    assert.equal(badArgsType?.error?.code, JSONRPC_INVALID_PARAMS);

    const missingText = await handle(JSON.stringify({
      jsonrpc: '2.0',
      id: 6,
      method: 'tools/call',
      params: { name: 'solosteward_inbox_send', arguments: { text: '   ' } },
    }));
    assert.equal(missingText?.result?.isError, true);
    assert.match(missingText?.result?.content?.[0]?.text ?? '', /text must be a non-empty string/);

    const unsafeSup = await handle(JSON.stringify({
      jsonrpc: '2.0',
      id: 7,
      method: 'tools/call',
      params: { name: 'solosteward_status', arguments: { supervisor: '../evil' } },
    }));
    assert.equal(unsafeSup?.result?.isError, true);

    const unknownSupChat = await handle(JSON.stringify({
      jsonrpc: '2.0',
      id: 8,
      method: 'tools/call',
      params: { name: 'solosteward_chat', arguments: { message: 'hi', supervisor: 'missing-sup' } },
    }));
    assert.equal(unknownSupChat?.result?.isError, true);
    assert.match(unknownSupChat?.result?.content?.[0]?.text ?? '', /unknown supervisor/);
  });
});

test('MCP request handler rejects malformed objects without id and non-object params on standard methods', async () => {
  await withTempHome(async ({ home }) => {
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const handle = createMcpRequestHandler({ home, stdin, stdout });

    for (const badObj of [
      {},
      { jsonrpc: '1.0', method: 'ping' },
      { jsonrpc: '2.0', method: 123 },
      { jsonrpc: '2.0', method: '   ' },
    ]) {
      const res = await handle(JSON.stringify(badObj));
      assert.equal(res?.id, null);
      assert.equal(res?.error?.code, JSONRPC_INVALID_REQUEST);
    }

    const badNotifParams = await handle(JSON.stringify({
      jsonrpc: '2.0',
      method: 'notifications/initialized',
      params: 'bad',
    }));
    assert.equal(badNotifParams?.id, null);
    assert.equal(badNotifParams?.error?.code, JSONRPC_INVALID_PARAMS);

    const validNotifWithParams = await handle(JSON.stringify({
      jsonrpc: '2.0',
      method: 'notifications/initialized',
      params: {},
    }));
    assert.equal(validNotifWithParams, null);

    for (const [idx, method, params] of [
      [1, 'initialize', 'bad'],
      [2, 'initialize', []],
      [3, 'ping', 42],
      [4, 'tools/list', null],
    ]) {
      const res = await handle(JSON.stringify({ jsonrpc: '2.0', id: idx, method, params }));
      assert.equal(res?.id, idx);
      assert.equal(res?.error?.code, JSONRPC_INVALID_PARAMS);
    }
  });
});

test('MCP tools reject unknown arguments per additionalProperties: false and guard empty home redaction', async () => {
  await withTempHome(async ({ home }) => {
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const handle = createMcpRequestHandler({ home, stdin, stdout });

    const cases = [
      ['solosteward_status', { extra: 1 }, ['extra']],
      ['solosteward_queue', { foo: 'bar', baz: 2 }, ['foo', 'baz']],
      ['solosteward_inbox_send', { text: 'hello', unknownKey: true }, ['unknownKey']],
      ['solosteward_chat', { message: 'hello', bogus: 'val' }, ['bogus']],
    ];
    for (const [idx, [name, args, expectedKeys]] of cases.entries()) {
      const res = await handle(JSON.stringify({
        jsonrpc: '2.0',
        id: idx + 1,
        method: 'tools/call',
        params: { name, arguments: args },
      }));
      assert.equal(res?.result?.isError, true);
      const text = res?.result?.content?.[0]?.text ?? '';
      for (const key of expectedKeys) {
        assert.match(text, new RegExp(key));
      }
    }

    // Empty home must not insert '~' between every character in error or status strings.
    const emptyHomeHandle = createMcpRequestHandler({ home: '', stdin, stdout });
    const errRes = await emptyHomeHandle(JSON.stringify({
      jsonrpc: '2.0',
      id: 99,
      method: 'tools/call',
      params: { name: 'solosteward_inbox_send', arguments: { text: '' } },
    }));
    assert.equal(errRes?.result?.isError, true);
    assert.equal(errRes?.result?.content?.[0]?.text, 'text must be a non-empty string');

    // optionalNonNegativeInt rejects unsafe integers (> Number.MAX_SAFE_INTEGER).
    for (const unsafeIssue of [Number.MAX_SAFE_INTEGER + 1, 1e20, 1e25, -1, 1.5]) {
      const issueErr = await handle(JSON.stringify({
        jsonrpc: '2.0',
        id: 100,
        method: 'tools/call',
        params: { name: 'solosteward_inbox_send', arguments: { text: 'hello', issue: unsafeIssue } },
      }));
      assert.equal(issueErr?.result?.isError, true);
      assert.match(issueErr?.result?.content?.[0]?.text ?? '', /issue must be a non-negative integer/);
    }

    const safeIssueRes = await handle(JSON.stringify({
      jsonrpc: '2.0',
      id: 101,
      method: 'tools/call',
      params: { name: 'solosteward_inbox_send', arguments: { text: 'hello safe', issue: Number.MAX_SAFE_INTEGER } },
    }));
    assert.equal(safeIssueRes?.result?.isError, undefined);
    const safeIssuePayload = JSON.parse(safeIssueRes?.result?.content?.[0]?.text ?? '{}');
    assert.equal(safeIssuePayload.issue, Number.MAX_SAFE_INTEGER);
  });
});

test('runMcpServer skips queued execution and stdout writes after abortSignal fires', async () => {
  await withTempHome(async ({ home, repo }) => {
    const stdin = new PassThrough();
    const stdout = makeStreamWriter();
    const stderr = makeStreamWriter();
    const controller = new AbortController();

    let firstStarted;
    const firstStartedPromise = new Promise((resolve) => { firstStarted = resolve; });
    let releaseFirst;
    const firstGate = new Promise((resolve) => { releaseFirst = resolve; });
    let calls = 0;

    const exitPromise = runMcpServer({
      home,
      cwd: repo,
      stdin,
      stdout: stdout.stream,
      stderr: stderr.stream,
      abortSignal: controller.signal,
      supervisorBinding: {
        model: 'stub-model',
        worktree: repo,
        adapter: {
          name: 'stub',
          async runSession() {
            calls += 1;
            if (calls === 1) {
              firstStarted();
              await firstGate;
            }
            return { ok: true, sessionId: `sess-${calls}`, text: 'ok', exitCode: 0 };
          },
        },
      },
    });

    stdin.write(
      `${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'solosteward_chat', arguments: { message: 'first' } } })}\n` +
      `${JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'solosteward_chat', arguments: { message: 'second' } } })}\n` +
      `${JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'ping' })}\n`,
    );

    await firstStartedPromise;
    controller.abort();
    releaseFirst();

    const code = await exitPromise;
    assert.equal(code, 0);
    assert.equal(stderr.text(), '');
    assert.equal(calls, 1);
    assert.deepEqual(stdout.lines(), []);
  });
});

test('runMcpServer bounds line buffer and recovers cleanly after oversized lines', async () => {
  await withTempHome(async ({ home }) => {
    const stdin = new PassThrough();
    const stdout = makeStreamWriter();
    const stderr = makeStreamWriter();

    const exitPromise = runMcpServer({
      home,
      stdin,
      stdout: stdout.stream,
      stderr: stderr.stream,
      maxLineBytes: 128,
    });

    // 1. Oversized line split across two chunks without newline until the end.
    stdin.write('x'.repeat(80));
    stdin.write('y'.repeat(80));
    stdin.write('\n');
    // 2. Valid request immediately after oversized line.
    stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' })}\n`);
    // 3. Single-chunk oversized line with newline.
    stdin.write(`${'z'.repeat(200)}\n`);
    // 4. Valid request after single-chunk oversized line.
    stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'ping' })}\n`);
    // 5. Oversized line without trailing newline before EOF.
    stdin.write('w'.repeat(150));
    stdin.end();

    const code = await exitPromise;
    assert.equal(code, 0);
    assert.equal(stderr.text(), '');

    const responses = stdout.lines();
    assert.equal(responses.length, 5);
    assert.equal(responses[0].id, null);
    assert.equal(responses[0].error.code, JSONRPC_INVALID_REQUEST);
    assert.deepEqual(responses[1], { jsonrpc: '2.0', id: 1, result: {} });
    assert.equal(responses[2].id, null);
    assert.equal(responses[2].error.code, JSONRPC_INVALID_REQUEST);
    assert.deepEqual(responses[3], { jsonrpc: '2.0', id: 2, result: {} });
    assert.equal(responses[4].id, null);
    assert.equal(responses[4].error.code, JSONRPC_INVALID_REQUEST);
  });
});

test('runMcpServer falls back to DEFAULT_MAX_LINE_BYTES on non-finite or non-positive maxLineBytes', async () => {
  await withTempHome(async ({ home }) => {
    for (const invalidMax of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
      const stdin = new PassThrough();
      const stdout = makeStreamWriter();
      const stderr = makeStreamWriter();

      const exitPromise = runMcpServer({
        home,
        stdin,
        stdout: stdout.stream,
        stderr: stderr.stream,
        maxLineBytes: invalidMax,
      });

      stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' })}\n`);
      stdin.end();

      const code = await exitPromise;
      assert.equal(code, 0);
      assert.equal(stderr.text(), '');
      assert.deepEqual(stdout.lines(), [{ jsonrpc: '2.0', id: 1, result: {} }]);
    }
  });
});

test('solosteward mcp CLI streams newline-delimited JSON-RPC over stdio and exits 0 on EOF', async () => {
  await withTempHome(async ({ home, repo }) => {
    const stdin = new PassThrough();
    const stdout = makeStreamWriter();
    const stderr = makeStreamWriter();

    const exitPromise = main(['mcp'], {
      home,
      cwd: repo,
      stdin,
      stdout: stdout.stream,
      stderr: stderr.stream,
    });

    // Send a split chunk across two writes + a notification + a tool call.
    const initMsg = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize' });
    stdin.write(initMsg.slice(0, 15));
    stdin.write(`${initMsg.slice(15)}\n`);
    stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);
    stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'solosteward_status', arguments: {} } })}\n`);
    stdin.end();

    const code = await exitPromise;
    assert.equal(code, 0);
    assert.equal(stderr.text(), '');

    const responses = stdout.lines();
    assert.equal(responses.length, 2);
    assert.equal(responses[0].id, 1);
    assert.equal(responses[0].result.serverInfo.name, 'solosteward');
    assert.equal(responses[1].id, 2);
    assert.match(responses[1].result.content[0].text, /owner\/repo/);
  });
});

test('bin/solosteward.ts mcp executes end-to-end over real process stdio', async () => {
  await withTempHome(async ({ home }) => {
    const entry = resolve('bin/solosteward.ts');
    const child = spawn(process.execPath, [entry, 'mcp'], {
      env: { ...process.env, HOME: home },
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    let out = '';
    let err = '';
    child.stdout.on('data', (chunk) => { out += chunk.toString('utf8'); });
    child.stderr.on('data', (chunk) => { err += chunk.toString('utf8'); });

    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize' })}\n`);
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' })}\n`);
    child.stdin.end();

    const code = await new Promise((resolveCode) => child.on('exit', resolveCode));
    assert.equal(code, 0, err);
    assert.equal(err, '');

    const lines = out.trim().split('\n').map((line) => JSON.parse(line));
    assert.equal(lines.length, 2);
    assert.equal(lines[0].id, 1);
    assert.equal(lines[1].id, 2);
    assert.equal(lines[1].result.tools.length, 4);
  });
});

function assertCleanThrow(fn, pattern) {
  assert.throws(fn, (err) => {
    assert.equal(err instanceof TypeError, false, err);
    assert.equal(err instanceof SyntaxError, false, err);
    assert.doesNotMatch(String(err && err.message), /Cannot convert a Symbol|Cannot convert object to primitive|Cannot read properties of/);
    if (pattern) assert.match(String(err && err.message), pattern);
    return true;
  });
}

async function assertCleanReject(promise, pattern) {
  await assert.rejects(promise, (err) => {
    assert.equal(err instanceof TypeError, false, err);
    assert.equal(err instanceof SyntaxError, false, err);
    assert.doesNotMatch(String(err && err.message), /Cannot convert a Symbol|Cannot convert object to primitive|Cannot read properties of/);
    if (pattern) assert.match(String(err && err.message), pattern);
    return true;
  });
}

function walkFrozen(value, path) {
  if (value === null || typeof value !== 'object') return;
  assert.equal(Object.isFrozen(value), true, path);
  for (const key of Object.keys(value)) walkFrozen(value[key], `${path}.${key}`);
}

test('MCP_TOOLS and nested schemas are deeply frozen', () => {
  walkFrozen(MCP_TOOLS, 'MCP_TOOLS');
  assert.deepEqual(MCP_TOOLS.map((tool) => tool.name), [
    'solosteward_status',
    'solosteward_queue',
    'solosteward_inbox_send',
    'solosteward_chat',
  ]);
  assert.throws(() => { MCP_TOOLS.push({ name: 'hacked' }); }, TypeError);
  assert.throws(() => { MCP_TOOLS[0].name = 'hacked'; }, TypeError);
  assert.throws(() => { MCP_TOOLS[0].inputSchema.properties.supervisor.type = 'number'; }, TypeError);
  assert.throws(() => { MCP_TOOLS[2].inputSchema.required.push('nope'); }, TypeError);
  assert.equal(MCP_TOOLS[0].name, 'solosteward_status');
  assert.equal(MCP_TOOLS[0].inputSchema.properties.supervisor.type, 'string');
  assert.deepEqual(MCP_TOOLS[2].inputSchema.required, ['text']);
});

test('createMcpRequestHandler and runMcpServer reject malformed opts without TypeError', async () => {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const badOpts = [null, undefined, 0, 1, true, false, 'opts', '', Symbol('opts'), Symbol(), 1n, [], () => {}, new Date(), new Map()];
  for (const opts of badOpts) {
    assertCleanThrow(() => createMcpRequestHandler(opts), /opts must be an object/);
    await assertCleanReject(runMcpServer(opts), /opts must be an object/);
  }

  const missing = Object.create(null);
  assertCleanThrow(() => createMcpRequestHandler(missing), /home must be a string/);
  await assertCleanReject(runMcpServer(missing), /home must be a string/);

  for (const home of [1, true, Symbol('home'), Symbol(), Object.create(null), [], {}, () => {}]) {
    assertCleanThrow(() => createMcpRequestHandler({ home, stdin, stdout }), /home must be a string/);
    await assertCleanReject(runMcpServer({ home, stdin, stdout }), /home must be a string/);
  }
  assertCleanThrow(() => createMcpRequestHandler({ home: '/tmp/\0home', stdin, stdout }), /home must not contain NUL/);
  assertCleanThrow(() => createMcpRequestHandler({ home: '/tmp', stdin: Symbol('in'), stdout }), /stdin/);
  assertCleanThrow(() => createMcpRequestHandler({ home: '/tmp', stdin: null, stdout }), /stdin/);
  assertCleanThrow(() => createMcpRequestHandler({ home: '/tmp', stdin, stdout: null }), /stdout/);
  assertCleanThrow(() => createMcpRequestHandler({ home: '/tmp', stdin, stdout: { write: 'nope' } }), /stdout/);
  assertCleanThrow(() => createMcpRequestHandler({ home: '/tmp', stdin, stdout, cwd: Symbol('cwd') }), /cwd must be a string/);
  assertCleanThrow(() => createMcpRequestHandler({ home: '/tmp', stdin, stdout, cwd: 'bad\0' }), /cwd must not contain NUL/);
  assertCleanThrow(() => createMcpRequestHandler({ home: '/tmp', stdin, stdout, supervisor: Object.create(null) }), /supervisor must be a string/);
  assertCleanThrow(() => createMcpRequestHandler({ home: '/tmp', stdin, stdout, workspaceFlag: 'ws\0' }), /workspaceFlag must not contain NUL/);

  const throwing = { stdout };
  Object.defineProperty(throwing, 'home', { enumerable: true, get() { throw Symbol('home'); } });
  Object.defineProperty(throwing, 'stdin', { enumerable: true, get() { return stdin; } });
  assertCleanThrow(() => createMcpRequestHandler(throwing), /home is malformed \(Symbol\(home\)\)/);

  const throwingStdin = { home: '/tmp', stdout };
  Object.defineProperty(throwingStdin, 'stdin', { enumerable: true, get() { throw Object.create(null); } });
  assertCleanThrow(() => createMcpRequestHandler(throwingStdin), /stdin is malformed/);
});

test('version falls back when blank, NUL, or non-string and valid strings are trimmed', async () => {
  await withTempHome(async ({ home }) => {
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const init = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize' });
    for (const version of ['', '   ', '1.2.3\0', '\0', 1, true, Symbol('v'), Symbol(), Object.create(null), null, [], () => {}]) {
      const handle = createMcpRequestHandler({ home, stdin, stdout, version });
      const res = await handle(init);
      assert.equal(res?.result?.serverInfo?.version, '0.4.0');
    }
    const throwing = { home, stdin, stdout };
    Object.defineProperty(throwing, 'version', { enumerable: true, get() { throw Symbol('ver'); } });
    const thrown = await createMcpRequestHandler(throwing)(init);
    assert.equal(thrown?.result?.serverInfo?.version, '0.4.0');

    const trimmed = await createMcpRequestHandler({ home, stdin, stdout, version: '  9.9.9  ' })(init);
    assert.equal(trimmed?.result?.serverInfo?.version, '9.9.9');

    const nullProto = Object.assign(Object.create(null), { home, stdin, stdout, version: '1.2.3' });
    const nullRes = await createMcpRequestHandler(nullProto)(init);
    assert.equal(nullRes?.result?.serverInfo?.version, '1.2.3');
  });
});

test('blank optional strings are ignored and hostile callbacks do not throw on ping', async () => {
  await withTempHome(async ({ home }) => {
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const handle = createMcpRequestHandler({
      home: `  ${home}  `,
      cwd: '   ',
      stdin,
      stdout,
      supervisor: '   ',
      workspaceFlag: '',
      now: Symbol('now'),
      openForge: Object.create(null),
      spawnFn: 1,
      abortSignal: Symbol('abort'),
      fetch: 'nope',
    });
    const ping = await handle(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }));
    assert.deepEqual(ping, { jsonrpc: '2.0', id: 1, result: {} });

    const status = await handle(JSON.stringify({
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: { name: 'solosteward_status', arguments: {} },
    }));
    assert.equal(status?.result?.isError, undefined);
    assert.match(status?.result?.content?.[0]?.text ?? '', /owner\/repo/);
  });
});

test('root and drive-root homes do not corrupt paths, and real homes are redacted', async () => {
  await withTempHome(async ({ home }) => {
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const callStatus = (handle) => handle(JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'solosteward_status', arguments: {} },
    }));

    const rooted = createMcpRequestHandler({
      home: '/',
      stdin,
      stdout,
      now: () => { throw new Error('clock failed at /state'); },
    });
    const rootRes = await callStatus(rooted);
    assert.equal(rootRes?.result?.isError, true);
    assert.equal(rootRes?.result?.content?.[0]?.text, 'clock failed at /state');

    const slashOnly = createMcpRequestHandler({
      home: '//',
      stdin,
      stdout,
      now: () => { throw new Error('clock failed at //state'); },
    });
    const slashRes = await callStatus(slashOnly);
    assert.equal(slashRes?.result?.content?.[0]?.text, 'clock failed at //state');

    for (const drive of ['C:', 'C:\\', 'C:/', 'd:\\']) {
      const handle = createMcpRequestHandler({
        home: drive,
        stdin,
        stdout,
        now: () => { throw new Error(`clock failed at ${drive}state`); },
      });
      const res = await callStatus(handle);
      assert.equal(res?.result?.isError, true, drive);
      assert.equal(res?.result?.content?.[0]?.text, `clock failed at ${drive}state`, drive);
    }

    const unsafe = createMcpRequestHandler({ home: '/', stdin, stdout });
    const unsafeRes = await unsafe(JSON.stringify({
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: { name: 'solosteward_status', arguments: { supervisor: '../evil' } },
    }));
    assert.equal(unsafeRes?.result?.content?.[0]?.text, 'invalid supervisor name: ../evil');

    const redacted = createMcpRequestHandler({
      home,
      stdin,
      stdout,
      now: () => { throw new Error(`clock failed at ${home}/state`); },
    });
    const redactedRes = await callStatus(redacted);
    assert.equal(redactedRes?.result?.content?.[0]?.text, 'clock failed at ~/state');
    assert.doesNotMatch(redactedRes?.result?.content?.[0]?.text ?? '', /secret|var\/folders/);
  });
});

test('handleMessage rejects non-string, Symbol, and null-prototype lines as parse errors', async () => {
  await withTempHome(async ({ home }) => {
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const handle = createMcpRequestHandler({ home, stdin, stdout });
    const hostile = {
      toString() { throw new Error('coerced'); },
      valueOf() { throw new Error('coerced'); },
    };
    const nullProto = Object.create(null);
    nullProto.toString = () => JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' });
    const badLines = [
      null,
      undefined,
      1,
      0,
      true,
      false,
      1n,
      Symbol('line'),
      Symbol(),
      Object.create(null),
      nullProto,
      hostile,
      [],
      { jsonrpc: '2.0', id: 1, method: 'ping' },
      Buffer.from(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' })),
    ];
    for (const line of badLines) {
      const res = await handle(line);
      assert.equal(res?.id, null);
      assert.equal(res?.error?.code, JSONRPC_PARSE_ERROR);
      assert.equal(res?.error?.message, 'Parse error');
    }

    const infinite = await handle('{"jsonrpc":"2.0","id":1e309,"method":"ping"}');
    assert.equal(infinite?.id, null);
    assert.equal(infinite?.error?.code, JSONRPC_INVALID_REQUEST);
    const negative = await handle('{"jsonrpc":"2.0","id":-1e309,"method":"ping"}');
    assert.equal(negative?.id, null);
    assert.equal(negative?.error?.code, JSONRPC_INVALID_REQUEST);
    const fractional = await handle('{"jsonrpc":"2.0","id":1.5,"method":"ping"}');
    assert.deepEqual(fractional, { jsonrpc: '2.0', id: 1.5, result: {} });
  });
});

test('tool string arguments reject NUL without a protocol crash', async () => {
  await withTempHome(async ({ home }) => {
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const handle = createMcpRequestHandler({ home, stdin, stdout });
    const cases = [
      ['solosteward_inbox_send', { text: 'hello\0' }, 'text'],
      ['solosteward_inbox_send', { text: 'hello', supervisor: 'a\0b' }, 'supervisor'],
      ['solosteward_inbox_send', { text: 'hello', channel: '\0' }, 'channel'],
      ['solosteward_inbox_send', { text: 'hello', sender: 'x\0' }, 'sender'],
      ['solosteward_inbox_send', { text: 'hello', externalId: '\0id' }, 'externalId'],
      ['solosteward_inbox_send', { text: 'hello', slug: 'a\0' }, 'slug'],
      ['solosteward_chat', { message: 'hi\0' }, 'message'],
      ['solosteward_chat', { message: 'hi', workspace: '/tmp\0' }, 'workspace'],
      ['solosteward_chat', { message: 'hi', harness: 'pi\0' }, 'harness'],
      ['solosteward_chat', { message: 'hi', model: 'm\0' }, 'model'],
      ['solosteward_chat', { message: 'hi', effort: 'low\0' }, 'effort'],
      ['solosteward_status', { supervisor: 'sup\0' }, 'supervisor'],
      ['solosteward_queue', { supervisor: '\0' }, 'supervisor'],
    ];
    for (const [idx, [name, args, key]] of cases.entries()) {
      const res = await handle(JSON.stringify({
        jsonrpc: '2.0',
        id: idx + 1,
        method: 'tools/call',
        params: { name, arguments: args },
      }));
      assert.equal(res?.error, undefined, name);
      assert.equal(res?.result?.isError, true, `${name}.${key}`);
      assert.match(res?.result?.content?.[0]?.text ?? '', new RegExp(`${key} must not contain NUL`));
    }
  });
});

test('Symbol and null-prototype throws are formatted without a secondary TypeError', async () => {
  await withTempHome(async ({ home }) => {
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const symbolHandle = createMcpRequestHandler({
      home,
      stdin,
      stdout,
      now: () => { throw Symbol('clock'); },
    });
    const symbolRes = await symbolHandle(JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'solosteward_status', arguments: {} },
    }));
    assert.equal(symbolRes?.result?.isError, true);
    assert.match(symbolRes?.result?.content?.[0]?.text ?? '', /Symbol\(clock\)/);

    const nullHandle = createMcpRequestHandler({
      home,
      stdin,
      stdout,
      now: () => { throw Object.create(null); },
    });
    const nullRes = await nullHandle(JSON.stringify({
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: { name: 'solosteward_status', arguments: {} },
    }));
    assert.equal(nullRes?.result?.isError, true);
    assert.equal(nullRes?.result?.content?.[0]?.text, '[object Object]');
  });
});

test('runMcpServer ignores malformed chunks and non-function stderr writes', async () => {
  await withTempHome(async ({ home }) => {
    const unhandled = [];
    const onUnhandled = (err) => { unhandled.push(err); };
    process.on('unhandledRejection', onUnhandled);
    try {
      const stdin = new PassThrough();
      const stdout = makeStreamWriter();
      const stderr = makeStreamWriter();
      const exitPromise = runMcpServer({
        home,
        stdin,
        stdout: stdout.stream,
        stderr: stderr.stream,
      });

      stdin.emit('data', Symbol('chunk'));
      stdin.emit('data', Object.create(null));
      stdin.emit('data', 1);
      stdin.emit('data', { toString() { throw new Error('chunk coerce'); } });
      stdin.emit('data', Buffer.from(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' })}\n`));
      stdin.emit('data', '{"jsonrpc":"2.0","id":2,"method":"pi');
      stdin.emit('data', Symbol('mid'));
      stdin.emit('data', 'ng"}\n');
      stdin.end();

      const code = await exitPromise;
      assert.equal(code, 0);
      assert.match(stderr.text(), /ignoring malformed stdin chunk/);
      assert.deepEqual(stdout.lines(), [
        { jsonrpc: '2.0', id: 1, result: {} },
        { jsonrpc: '2.0', id: 2, result: {} },
      ]);

      const brokenStdin = new PassThrough();
      const brokenStdout = makeStreamWriter();
      const broken = runMcpServer({
        home,
        stdin: brokenStdin,
        stdout: brokenStdout.stream,
        stderr: { write: Symbol('nope') },
        abortSignal: Symbol('abort'),
      });
      brokenStdin.emit('error', Symbol('stdin'));
      assert.equal(await broken, 0);

      const nullStdin = new PassThrough();
      const nullExit = runMcpServer({
        home,
        stdin: nullStdin,
        stdout: new PassThrough(),
        stderr: { write() {} },
      });
      nullStdin.emit('error', Object.create(null));
      assert.equal(await nullExit, 0);

      const throwingStdout = new PassThrough();
      const origWrite = throwingStdout.write.bind(throwingStdout);
      let writes = 0;
      throwingStdout.write = function write(chunk, enc, cb) {
        writes += 1;
        if (writes === 1) throw Symbol('write');
        return origWrite(chunk, enc, cb);
      };
      const errChunks = [];
      const stderrStream = new PassThrough();
      stderrStream.on('data', (chunk) => errChunks.push(chunk.toString('utf8')));
      const throwStdin = new PassThrough();
      const throwExit = runMcpServer({
        home,
        stdin: throwStdin,
        stdout: throwingStdout,
        stderr: stderrStream,
      });
      throwStdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'ping' })}\n`);
      throwStdin.end();
      assert.equal(await throwExit, 0);
      assert.match(errChunks.join(''), /Symbol\(write\)/);

      const hostileStderr = {
        write() { throw Object.create(null); },
      };
      const hostileStdin = new PassThrough();
      const hostileExit = runMcpServer({
        home,
        stdin: hostileStdin,
        stdout: new PassThrough(),
        stderr: hostileStderr,
      });
      hostileStdin.emit('error', Symbol('down'));
      assert.equal(await hostileExit, 0);
      await new Promise((resolve) => setImmediate(resolve));
      assert.deepEqual(unhandled, []);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });
});

test('JSON-RPC internal errors redact home and survive Symbol and null-prototype throws', async () => {
  await withTempHome(async ({ root, home }) => {
    const script = join(root, 'internal-error-check.mjs');
    const serverHref = JSON.stringify(new URL('../runtime/mcp-server.ts', import.meta.url).href);
    const homeLiteral = JSON.stringify(home);
    await writeFile(script, `
import { PassThrough } from 'node:stream';
const home = ${homeLiteral};
const original = JSON.parse;
JSON.parse = function(text, reviver) {
  const value = original.call(JSON, text, reviver);
  if (value && typeof value === 'object' && value.explode) {
    return new Proxy(value, {
      get(target, prop, receiver) {
        if (prop === 'method') {
          if (target.explode === 'symbol') throw Symbol('boom');
          if (target.explode === 'nullproto') throw Object.create(null);
          throw new Error(target.boomMessage);
        }
        return Reflect.get(target, prop, receiver);
      },
    });
  }
  return value;
};
const { createMcpRequestHandler, JSONRPC_INTERNAL_ERROR } = await import(${serverHref});
const stdin = new PassThrough();
const stdout = new PassThrough();
async function check(serverHome, explode, id, boomMessage) {
  const handle = createMcpRequestHandler({ home: serverHome, stdin, stdout });
  const res = await handle(JSON.stringify({ jsonrpc: '2.0', id, method: 'ping', explode, boomMessage }));
  return {
    id: res && res.id,
    code: res && res.error && res.error.code,
    message: res && res.error && res.error.message,
    internal: JSONRPC_INTERNAL_ERROR,
  };
}
const out = [];
out.push(await check(home, 'error', 'home-id', 'failed at ' + home + '/state'));
out.push(await check(home, 'symbol', 'sym-id', ''));
out.push(await check(home, 'nullproto', 'null-id', ''));
out.push(await check('/', 'error', 'root-id', 'failed at /state'));
out.push(await check('C:\\\\', 'error', 'drive-id', 'failed at C:\\\\state'));
console.log(JSON.stringify(out));
`, 'utf8');

    const child = spawn(process.execPath, [script], { stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    let err = '';
    child.stdout.on('data', (chunk) => { out += chunk.toString('utf8'); });
    child.stderr.on('data', (chunk) => { err += chunk.toString('utf8'); });
    const code = await new Promise((resolveCode) => child.on('exit', resolveCode));
    assert.equal(code, 0, err || out);
    const rows = JSON.parse(out);
    assert.equal(rows[0].id, 'home-id');
    assert.equal(rows[0].code, JSONRPC_INTERNAL_ERROR);
    assert.equal(rows[0].message, 'failed at ~/state');
    assert.equal(rows[1].message, 'Symbol(boom)');
    assert.equal(rows[1].code, JSONRPC_INTERNAL_ERROR);
    assert.equal(rows[2].message, '[object Object]');
    assert.equal(rows[2].id, 'null-id');
    assert.equal(rows[3].message, 'failed at /state');
    assert.equal(rows[4].message, 'failed at C:\\state');
    assert.equal(rows[4].code, rows[4].internal);
  });
});
