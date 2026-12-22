import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { PassThrough } from 'node:stream';
import test from 'node:test';

import { main } from '../runtime/cli.ts';
import {
  JSONRPC_INVALID_PARAMS,
  JSONRPC_INVALID_REQUEST,
  JSONRPC_METHOD_NOT_FOUND,
  JSONRPC_PARSE_ERROR,
  MCP_PROTOCOL_VERSION,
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
