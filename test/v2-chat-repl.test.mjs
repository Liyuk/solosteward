import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';

import { main } from '../runtime/cli.ts';
import { createSupervisorChatContext, runSupervisorChat, stringField } from '../runtime/cli/chat.ts';
import { outboxPath } from '../runtime/outbox.ts';
import {
  addProject,
  addSupervisor,
  bindProjectSupervisor,
  emptyState,
  loadSupervisorSession,
  saveState,
  supervisorConfigPath,
  supervisorDir,
} from '../runtime/registry.ts';

function gitInit(dir) {
  execFileSync('git', ['init', '-b', 'main'], { cwd: dir, stdio: 'ignore' });
}

function makeTempDirs(t) {
  const home = mkdtempSync(join(tmpdir(), 'rt-repl-home-'));
  const wsA = mkdtempSync(join(tmpdir(), 'rt-repl-wsa-'));
  const wsB = mkdtempSync(join(tmpdir(), 'rt-repl-wsb-'));
  gitInit(wsA);
  gitInit(wsB);
  t.after(() => {
    rmSync(home, { recursive: true, force: true });
    rmSync(wsA, { recursive: true, force: true });
    rmSync(wsB, { recursive: true, force: true });
  });
  return { home, wsA, wsB };
}

function createStreams(isTTY = true) {
  const stdin = new PassThrough();
  stdin.isTTY = isTTY;
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  let out = '';
  let err = '';
  stdout.on('data', (chunk) => {
    out += chunk.toString('utf8');
  });
  stderr.on('data', (chunk) => {
    err += chunk.toString('utf8');
  });
  return {
    stdin,
    stdout,
    stderr,
    getOut: () => out,
    getErr: () => err,
  };
}

function mockAdapter(handler) {
  const calls = [];
  const adapter = {
    name: 'mock',
    supportsJsonSchema: false,
    async run() {
      throw new Error('run() not expected in session mode');
    },
    async runSession(opts) {
      calls.push({
        sessionId: opts.sessionId,
        prompt: opts.prompt,
        worktree: opts.worktree,
      });
      return handler(opts, calls.length);
    },
  };
  return { adapter, calls };
}

function mockForge(initialIssues = []) {
  const issues = initialIssues.map((row) => ({ ...row, labels: [...(row.labels ?? [])] }));
  const created = [];
  let nextNum = 200;
  return {
    issues,
    created,
    async listIssues() {
      return issues.map((row) => ({ ...row, labels: [...row.labels] }));
    },
    async createIssue({ title, body, labels }) {
      const number = nextNum++;
      const row = { number, title, body, state: 'open', labels: [...labels] };
      issues.push(row);
      created.push(row);
      return { number };
    },
    async addLabels(num, labels) {
      const hit = issues.find((r) => r.number === num);
      if (hit) {
        for (const l of labels) {
          if (!hit.labels.includes(l)) hit.labels.push(l);
        }
      }
    },
    async removeLabels(num, labels) {
      const hit = issues.find((r) => r.number === num);
      if (hit) hit.labels = hit.labels.filter((l) => !labels.includes(l));
    },
    async comment() {},
    async listComments() {
      return [];
    },
    async closeIssue(num) {
      const hit = issues.find((r) => r.number === num);
      if (hit) hit.state = 'closed';
    },
    async findPull() {
      return null;
    },
    async defaultBranch() {
      return 'main';
    },
    async checks() {
      return [];
    },
    async failedLog() {
      return '';
    },
  };
}

test('roundtable chat (no args) and supervisor --status print status without reading stdin even when isTTY is true', async (t) => {
  const { home, wsA } = makeTempDirs(t);
  await addProject(home, {
    slug: 'acme__alpha',
    owner: 'acme',
    repo: 'alpha',
    checkout: wsA,
  });
  const state = emptyState(1);
  state.lanes[0].issue = 12;
  state.lanes[0].title = 'Ship status';
  state.lanes[0].stage = 'implementing';
  await saveState(home, 'acme__alpha', state);

  const { adapter, calls } = mockAdapter(async () => ({
    ok: true,
    sessionId: 'conv-unused',
    text: 'unused',
    retryable: false,
    timedOut: false,
    tokens: {},
  }));

  for (const argv of [['chat'], ['supervisor', '--status']]) {
    const io = createStreams(true);
    let stdinRead = false;
    io.stdin.on('data', () => {
      stdinRead = true;
    });
    const code = await main(argv, {
      home,
      cwd: wsA,
      stdin: io.stdin,
      stdout: io.stdout,
      stderr: io.stderr,
      isTTY: true,
      supervisorAdapter: adapter,
    });
    assert.equal(code, 0, io.getErr());
    assert.equal(stdinRead, false);
    assert.match(io.getOut(), /^supervisor session: /m);
    assert.match(io.getOut(), /^acme\/alpha$/m);
    io.stdin.destroy();
  }
  assert.equal(calls.length, 0);
});

test('non-TTY supervisor (no args) prints status and exits 0 without reading stdin', async (t) => {
  const { home, wsA } = makeTempDirs(t);
  await addProject(home, {
    slug: 'acme__alpha',
    owner: 'acme',
    repo: 'alpha',
    checkout: wsA,
  });

  const { adapter } = mockAdapter(async () => ({
    ok: true,
    sessionId: 'conv-unused',
    text: 'unused',
    retryable: false,
    timedOut: false,
    tokens: {},
  }));

  const io = createStreams(false);
  const code = await main(['supervisor'], {
    home,
    cwd: wsA,
    stdin: io.stdin,
    stdout: io.stdout,
    stderr: io.stderr,
    isTTY: false,
    supervisorAdapter: adapter,
  });
  assert.equal(code, 0, io.getErr());
  assert.match(io.getOut(), /^supervisor session: /m);
  assert.match(io.getOut(), /^acme\/alpha$/m);
  io.stdin.destroy();
});

test('TTY supervisor with one supervisor confirms directly, reuses session across turns, executes directives, and handles /status /history /exit', async (t) => {
  const { home, wsA } = makeTempDirs(t);
  await addProject(home, {
    slug: 'acme__solo',
    owner: 'acme',
    repo: 'solo',
    checkout: wsA,
  });
  const forge = mockForge([
    { number: 10, title: 'Open dep', state: 'open', labels: ['rt:go'] },
    { number: 11, title: 'Blocked by #10', body: 'Depends on #10', state: 'open', labels: ['rt:ready'] },
  ]);

  const { adapter, calls } = mockAdapter(async (_opts, turn) => {
    if (turn === 1) {
      return {
        ok: true,
        sessionId: 'sess-solo-1',
        text: [
          'Creating follow-up issue.',
          '```roundtable-directives',
          JSON.stringify([{ type: 'create', title: 'Add health check', body: 'Check /health', ready: true }]),
          '```',
        ].join('\n'),
        retryable: false,
        timedOut: false,
        tokens: {},
      };
    }
    return {
      ok: true,
      sessionId: 'sess-solo-1',
      text: [
        'Trying to promote #11.',
        '```roundtable-directives',
        JSON.stringify([{ type: 'promote', issue: 11 }]),
        '```',
      ].join('\n'),
      retryable: false,
      timedOut: false,
      tokens: {},
    };
  });

  const io = createStreams(true);
  io.stdin.end([
    'y',
    'create a health check',
    'promote #11',
    '/status',
    '/history',
    '/exit',
  ].join('\n') + '\n');

  const code = await main(['supervisor'], {
    home,
    cwd: wsA,
    stdin: io.stdin,
    stdout: io.stdout,
    stderr: io.stderr,
    isTTY: true,
    supervisorAdapter: adapter,
    openForge: async () => forge,
  });

  assert.equal(code, 0, io.getErr());
  const out = io.getOut();
  assert.match(out, /Available supervisors:/);
  assert.match(out, /Confirm supervisor "default"\? \[Y\/n\]/);
  assert.doesNotMatch(out, /Select supervisor \[/);
  assert.match(out, /supervisor session \(default\): .+ \(opened,/);
  assert.match(out, /applied create Add health check/);
  assert.match(out, /skipped promote #11:/);
  assert.match(out, /acme\/solo/);
  assert.match(out, /owner: create a health check/);
  assert.match(out, /supervisor: Creating follow-up issue\./);

  assert.equal(calls.length, 2);
  assert.ok(calls[0].sessionId);
  assert.equal(calls[1].sessionId, 'sess-solo-1');
  assert.equal(forge.created.length, 1);
  assert.equal(forge.created[0].title, 'Add health check');

  const saved = await loadSupervisorSession(home);
  assert.equal(saved?.sessionId, 'sess-solo-1');
  assert.equal(saved?.turnCount, 2);
});

test('TTY supervisor with multiple supervisors prompts to pick and confirm, recovers from failed turn, and exits on EOF', async (t) => {
  const { home, wsA, wsB } = makeTempDirs(t);
  await addSupervisor(home, 'alpha');
  await addSupervisor(home, 'beta');
  await addProject(home, {
    slug: 'acme__alpha',
    owner: 'acme',
    repo: 'alpha',
    checkout: wsA,
  });
  await bindProjectSupervisor(home, 'acme__alpha', 'alpha');
  await addProject(home, {
    slug: 'acme__beta',
    owner: 'acme',
    repo: 'beta',
    checkout: wsB,
  });
  await bindProjectSupervisor(home, 'acme__beta', 'beta');

  const { adapter, calls } = mockAdapter(async (_opts, turn) => {
    if (turn === 1) {
      return {
        ok: false,
        sessionId: 'sess-beta-1',
        text: '',
        retryable: true,
        timedOut: false,
        tokens: {},
        error: 'transient failure',
      };
    }
    return {
      ok: true,
      sessionId: 'sess-beta-1',
      text: 'Recovered on turn 2',
      retryable: false,
      timedOut: false,
      tokens: {},
    };
  });

  const io = createStreams(true);
  io.stdin.end([
    '99',     // invalid choice -> re-prompts
    '2',      // pick beta
    'y',      // confirm beta
    '   ',    // blank line ignored
    'first try',
    'second try',
  ].join('\n') + '\n'); // EOF after second try

  const code = await main(['supervisor'], {
    home,
    cwd: wsA,
    stdin: io.stdin,
    stdout: io.stdout,
    stderr: io.stderr,
    isTTY: true,
    supervisorAdapter: adapter,
  });

  assert.equal(code, 0);
  const out = io.getOut();
  const err = io.getErr();
  assert.match(out, /1\. alpha\s+projects: acme__alpha/);
  assert.match(out, /2\. beta\s+projects: acme__beta/);
  assert.match(out, /Invalid supervisor selection "99"\./);
  assert.match(out, /Confirm supervisor "beta"\? \[Y\/n\]/);
  assert.match(out, /supervisor session \(beta\):/);
  assert.match(err, /solosteward supervisor: /);
  assert.match(out, /Recovered on turn 2/);
  assert.equal(calls.length, 2);

  const betaSession = await loadSupervisorSession(home, 'beta');
  assert.equal(betaSession?.sessionId, 'sess-beta-1');
  assert.equal(betaSession?.turnCount, 1);
  assert.equal(await loadSupervisorSession(home, 'alpha'), null);
});

test('TTY supervisor with --supervisor flag and abortSignal exits cleanly', async (t) => {
  const { home, wsA, wsB } = makeTempDirs(t);
  await addSupervisor(home, 'alpha');
  await addSupervisor(home, 'beta');
  await addProject(home, {
    slug: 'acme__alpha',
    owner: 'acme',
    repo: 'alpha',
    checkout: wsA,
  });
  await bindProjectSupervisor(home, 'acme__alpha', 'alpha');
  await addProject(home, {
    slug: 'acme__beta',
    owner: 'acme',
    repo: 'beta',
    checkout: wsB,
  });
  await bindProjectSupervisor(home, 'acme__beta', 'beta');

  const { adapter } = mockAdapter(async () => ({
    ok: true,
    sessionId: 'sess-alpha-1',
    text: 'Alpha online',
    retryable: false,
    timedOut: false,
    tokens: {},
  }));

  const io = createStreams(true);
  const ac = new AbortController();
  io.stdin.write('y\n');
  setTimeout(() => ac.abort(), 50);

  const code = await main(['supervisor', '--supervisor', 'alpha'], {
    home,
    cwd: wsA,
    stdin: io.stdin,
    stdout: io.stdout,
    stderr: io.stderr,
    isTTY: true,
    abortSignal: ac.signal,
    supervisorAdapter: adapter,
  });

  assert.equal(code, 0, io.getErr());
  assert.match(io.getOut(), /Confirm supervisor "alpha"\? \[Y\/n\]/);
  assert.match(io.getOut(), /supervisor session \(alpha\):/);
  io.stdin.destroy();
});

test('TTY supervisor REPL routes outbox and webhooks by selected supervisor', async (t) => {
  const { home, wsA, wsB } = makeTempDirs(t);
  await addSupervisor(home, 'alpha');
  await addSupervisor(home, 'beta');
  await addProject(home, {
    slug: 'acme__alpha',
    owner: 'acme',
    repo: 'alpha',
    checkout: wsA,
  });
  await bindProjectSupervisor(home, 'acme__alpha', 'alpha');
  await addProject(home, {
    slug: 'acme__beta',
    owner: 'acme',
    repo: 'beta',
    checkout: wsB,
  });
  await bindProjectSupervisor(home, 'acme__beta', 'beta');

  mkdirSync(supervisorDir(home, 'beta'), { recursive: true });
  writeFileSync(
    supervisorConfigPath(home, 'beta'),
    JSON.stringify({ webhookUrl: 'https://beta.example/webhook' }),
  );
  writeFileSync(
    supervisorConfigPath(home),
    JSON.stringify({ webhookUrl: 'https://global.example/webhook' }),
  );

  const fetchCalls = [];
  const fakeFetch = async (url, init) => {
    fetchCalls.push({ url, body: JSON.parse(init.body) });
    return { ok: true, status: 200, async json() { return { id: 'ok' }; } };
  };

  const { adapter } = mockAdapter(async () => ({
    ok: true,
    sessionId: 'sess-beta-outbox',
    text: 'Beta reply via webhook',
    retryable: false,
    timedOut: false,
    tokens: {},
  }));

  const io = createStreams(true);
  io.stdin.end([
    '2',
    'y',
    'ping beta',
    '/exit',
  ].join('\n') + '\n');

  const code = await main(['supervisor'], {
    home,
    cwd: wsA,
    stdin: io.stdin,
    stdout: io.stdout,
    stderr: io.stderr,
    isTTY: true,
    env: {},
    fetch: fakeFetch,
    supervisorAdapter: adapter,
  });

  assert.equal(code, 0, io.getErr());
  assert.deepEqual(fetchCalls.map((c) => c.url), ['https://beta.example/webhook']);
  assert.equal(fetchCalls[0].body.payload.text, 'Beta reply via webhook');
  assert.equal(existsSync(outboxPath(home, 'beta')), true);
  assert.equal(existsSync(outboxPath(home)), false);
});

test('chat rejects blank or whitespace flags with exit code 2 and trims valid values', async (t) => {
  const { home, wsA } = makeTempDirs(t);
  await addProject(home, {
    slug: 'acme__alpha',
    owner: 'acme',
    repo: 'alpha',
    checkout: wsA,
  });

  const { adapter, calls } = mockAdapter(async () => ({
    ok: true,
    sessionId: 'sess-chat-1',
    text: 'ok',
    retryable: false,
    timedOut: false,
    tokens: {},
  }));

  const invalidCases = [
    ['--workspace', '   '],
    ['--workspace', ''],
    ['--harness', '   '],
    ['--model', '  \t '],
    ['--effort', '   '],
    ['--message', '   '],
    ['-m', ''],
  ];

  for (const [flag, value] of invalidCases) {
    const io = createStreams(false);
    const code = await main(['chat', flag, value], {
      home,
      cwd: wsA,
      stdin: io.stdin,
      stdout: io.stdout,
      stderr: io.stderr,
      isTTY: false,
      supervisorAdapter: adapter,
    });
    const expectedFlag = flag === '-m' ? '--message' : flag;
    assert.equal(code, 2, `expected exit 2 for ${flag} ${JSON.stringify(value)}`);
    assert.match(io.getErr(), new RegExp(`solosteward chat: ${expectedFlag} must not be empty`));
    io.stdin.destroy();
  }
  assert.equal(calls.length, 0);

  const ioValid = createStreams(false);
  const code = await main([
    'chat',
    '--workspace', `  ${wsA}  `,
    '--harness', '  agy  ',
    '--model', '  gemini-2.5-pro  ',
    '--effort', '  high  ',
    '--message', '  hello supervisor  ',
  ], {
    home,
    cwd: tmpdir(),
    stdin: ioValid.stdin,
    stdout: ioValid.stdout,
    stderr: ioValid.stderr,
    isTTY: false,
    supervisorAdapter: adapter,
  });
  assert.equal(code, 0, ioValid.getErr());
  assert.equal(calls.length, 1);
  assert.match(calls[0].prompt, /hello supervisor/);
  assert.equal(calls[0].worktree, wsA);
  ioValid.stdin.destroy();
});

test('createSupervisorChatContext trims workspaceFlag and rejects blank workspaceFlag', async (t) => {
  const { home, wsA } = makeTempDirs(t);
  const { adapter } = mockAdapter(async () => ({
    ok: true,
    sessionId: 'sess-ctx',
    text: 'ok',
    retryable: false,
    timedOut: false,
    tokens: {},
  }));
  const io = createStreams(false);

  await assert.rejects(
    () => createSupervisorChatContext({
      home,
      cwd: wsA,
      env: {},
      stdin: io.stdin,
      stdout: io.stdout,
      stderr: io.stderr,
      isTTY: false,
      spawnFn: () => { throw new Error('unexpected spawn'); },
      workspaceFlag: '   ',
      prompt: 'hi',
      supervisorAdapter: adapter,
    }),
    /--workspace must not be empty/,
  );

  const ctx = await createSupervisorChatContext({
    home,
    cwd: tmpdir(),
    env: {},
    stdin: io.stdin,
    stdout: io.stdout,
    stderr: io.stderr,
    isTTY: false,
    spawnFn: () => { throw new Error('unexpected spawn'); },
    workspaceFlag: `  ${wsA}  `,
    prompt: 'hi',
    supervisorAdapter: adapter,
  });
  assert.equal(ctx.binding.worktree, wsA);
  io.stdin.destroy();
});

test('stringField guards prototype property lookups with Object.hasOwn', () => {
  const proto = { inherited: '  from-proto  ' };
  const row = Object.create(proto);
  row.own = '  from-own  ';
  row.num = 42;

  assert.equal(stringField(row, 'own'), 'from-own');
  assert.equal(stringField(row, 'inherited'), '');
  assert.equal(stringField(row, 'toString'), '');
  assert.equal(stringField(row, 'num'), '');
  assert.equal(stringField(null, 'own'), '');
});

test('runSupervisorChat forwards normalized explicitSupervisor to createDefaultOutboxSink', async (t) => {
  const { home, wsA } = makeTempDirs(t);
  await addSupervisor(home, 'beta');
  await addProject(home, {
    slug: 'acme__beta',
    owner: 'acme',
    repo: 'beta',
    checkout: wsA,
  });
  await bindProjectSupervisor(home, 'acme__beta', 'beta');

  mkdirSync(supervisorDir(home, 'beta'), { recursive: true });
  writeFileSync(
    supervisorConfigPath(home, 'beta'),
    JSON.stringify({ webhookUrl: 'https://beta.example/webhook' }),
  );
  writeFileSync(
    supervisorConfigPath(home),
    JSON.stringify({ webhookUrl: 'https://global.example/webhook' }),
  );

  const fetchCalls = [];
  const fakeFetch = async (url, init) => {
    fetchCalls.push({ url, body: JSON.parse(init.body) });
    return { ok: true, status: 200, async json() { return { id: 'ok' }; } };
  };

  const { adapter } = mockAdapter(async () => ({
    ok: true,
    sessionId: 'sess-beta-norm',
    text: 'Normalized supervisor reply',
    retryable: false,
    timedOut: false,
    tokens: {},
  }));

  const io = createStreams(false);
  const code = await runSupervisorChat('chat', {
    home,
    cwd: wsA,
    env: {},
    stdin: io.stdin,
    stdout: io.stdout,
    stderr: io.stderr,
    isTTY: false,
    spawnFn: () => { throw new Error('unexpected spawn'); },
    supervisor: '  beta  ',
    prompt: 'ping beta',
    fetch: fakeFetch,
    supervisorAdapter: adapter,
  });

  assert.equal(code, 0, io.getErr());
  assert.deepEqual(fetchCalls.map((c) => c.url), ['https://beta.example/webhook']);
  assert.equal(existsSync(outboxPath(home, 'beta')), true);
  assert.equal(existsSync(outboxPath(home)), false);
  io.stdin.destroy();
});
