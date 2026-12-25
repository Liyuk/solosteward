import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { openInbox } from '../../runtime/inbox.ts';
import { poll } from '../../runtime/intake.ts';
import {
  assertDispatchTarget,
  appendCaptured,
  createAdapter,
  implementerFailBody,
  ROLE_PROMPTS,
  runImplementerPullRequest,
  validateRoleResult,
} from '../../runtime/pipeline.ts';
import { applyEnvelopeUsage, clipRedacted, HARNESS_ROWS } from '../../runtime/pipeline/adapter.ts';

const BASE_SETTINGS = {
  version: 1,
  roles: {
    implementer: { mode: 'dispatch', harness: 'grok', model: 'composer-2.5' },
    reviewer: { mode: 'dispatch', harness: 'grok', model: 'composer-2.5' },
    fixer: { mode: 'dispatch', harness: 'grok', model: 'composer-2.5' },
  },
  merge: {
    safetyPaths: ['docs/design/v2.md'],
  },
};

const REQUIRED_FLAGS = [
  '--prompt-file',
  '--system-prompt-file',
  '--cwd',
  '--output-format',
  'json',
  '-m',
  '--max-turns',
  '--no-memory',
];

const ENVELOPE_KEYS = [
  'cwd', 'duration_api_ms', 'duration_ms', 'is_error', 'modelUsage', 'num_turns',
  'requestId', 'request_id', 'result', 'sessionId', 'session_id', 'stopReason',
  'subtype', 'text', 'thought', 'type', 'usage',
];

function grokEnvelope(text, patch = {}) {
  return {
    cwd: '/work',
    duration_api_ms: 3,
    duration_ms: 5,
    is_error: false,
    modelUsage: {},
    num_turns: 1,
    requestId: 'req-1',
    request_id: 'req-1',
    result: text,
    sessionId: 'sess-1',
    session_id: 'sess-1',
    stopReason: 'end_turn',
    subtype: 'success',
    text,
    thought: '',
    type: 'result',
    usage: { input_tokens: 11, output_tokens: 7 },
    ...patch,
  };
}

function validResult(overrides = {}) {
  return {
    runId: 'run-1',
    status: 'ok',
    verdict: 'pass',
    head: 'abc123',
    artifacts: [],
    evidence: [],
    usage: { input: 1, output: 2, parseOk: true },
    ...overrides,
  };
}

async function makeWorktree() {
  const dir = await mkdtemp(join(tmpdir(), 'rt-adapter-wt-'));
  await mkdir(join(dir, '.roundtable'), { recursive: true });
  return dir;
}

function mockSpawn(handler) {
  return (command, args, options) => {
    const listeners = { close: [], error: [] };
    const stdoutListeners = [];
    const stderrListeners = [];
    const child = {
      stdout: { on: (event, fn) => { if (event === 'data') stdoutListeners.push(fn); } },
      stderr: { on: (event, fn) => { if (event === 'data') stderrListeners.push(fn); } },
      on(event, fn) {
        listeners[event]?.push(fn);
      },
      kill() {},
    };
    queueMicrotask(async () => {
      try {
        const result = await handler({ command, args, options, emitStdout: (t) => stdoutListeners.forEach((fn) => fn(Buffer.from(t))), emitStderr: (t) => stderrListeners.forEach((fn) => fn(Buffer.from(t))) });
        for (const fn of listeners.close) fn(result.code ?? 0, null);
      } catch (err) {
        for (const fn of listeners.error) fn(err);
      }
    });
    return child;
  };
}

function defaultRequest(worktree, overrides = {}) {
  return {
    role: 'implementer',
    prompt: 'Issue prompt body',
    worktree,
    timeoutMs: 30_000,
    maxTurns: 4,
    write: true,
    ...overrides,
  };
}

test('grok dispatch passes required argv and omits --worktree', async () => {
  const worktree = await makeWorktree();
  let captured;
  const spawn = mockSpawn(async (ctx) => {
    captured = ctx;
    ctx.emitStdout(JSON.stringify(validResult()));
    return { code: 0 };
  });
  const adapter = createAdapter({ settings: BASE_SETTINGS, native: { run: async () => validResult() }, spawn, grokCommand: 'grok' });
  const result = await adapter.run(defaultRequest(worktree));
  assert.equal(result.status, 'ok');
  assert.ok(captured, 'spawn was called');
  assert.equal(captured.command, 'grok');
  for (const flag of REQUIRED_FLAGS) {
    assert.ok(captured.args.includes(flag), `missing ${flag}`);
  }
  assert.ok(!captured.args.includes('--worktree'));
  assert.ok(!captured.args.includes('--worktree-ref'));
  assert.ok(!captured.args.includes('--json-schema'));
  assert.ok(!captured.args.includes('-p'));
  assert.ok(!captured.args.includes('--reasoning-effort'));
  assert.ok(!captured.args.includes('--rules'));
  assert.equal(captured.options.cwd, worktree);
  const promptIdx = captured.args.indexOf('--prompt-file');
  const promptPath = captured.args[promptIdx + 1];
  assert.ok(promptPath, 'prompt file path recorded');
  assert.ok(!promptPath.startsWith(worktree), 'prompt files are outside the worktree');
});

test('appendCaptured keeps at most the last 1 MiB', () => {
  const chunk = Buffer.alloc(512 * 1024, 'a');
  let s = '';
  s = appendCaptured(s, chunk);
  s = appendCaptured(s, chunk);
  s = appendCaptured(s, chunk);
  assert.equal(s.length, 1024 * 1024);
  assert.ok(s.endsWith('a'.repeat(1024)));
});

test('chatty stderr is capped and weekly-limit text at the tail still yields budget', async () => {
  const worktree = await makeWorktree();
  const spawn = mockSpawn(async (ctx) => {
    ctx.emitStderr(`${'n'.repeat(2 * 1024 * 1024)}plan weekly-limit reached`);
    return { code: 2 };
  });
  const adapter = createAdapter({ settings: BASE_SETTINGS, native: { run: async () => validResult() }, spawn, grokCommand: 'grok' });
  const result = await adapter.run(defaultRequest(worktree));
  assert.equal(result.status, 'budget');
});

test('schema-valid JSON yields ok', async () => {
  const worktree = await makeWorktree();
  const payload = validResult({ runId: 'valid-run' });
  const spawn = mockSpawn(async (ctx) => {
    ctx.emitStdout(JSON.stringify(payload));
    return { code: 0 };
  });
  const adapter = createAdapter({ settings: BASE_SETTINGS, native: { run: async () => validResult() }, spawn, grokCommand: 'grok' });
  const result = await adapter.run(defaultRequest(worktree));
  assert.equal(result.status, 'ok');
  assert.notEqual(result.runId, 'valid-run');
  assert.equal(validateRoleResult(result), true);
});

test('each grok dispatch gets a parent runId even when the model echoes the same value', async () => {
  const worktree = await makeWorktree();
  const payload = validResult({ runId: 'same' });
  const spawn = mockSpawn(async (ctx) => {
    ctx.emitStdout(JSON.stringify(payload));
    return { code: 0 };
  });
  const adapter = createAdapter({ settings: BASE_SETTINGS, native: { run: async () => validResult() }, spawn, grokCommand: 'grok' });
  const first = await adapter.run(defaultRequest(worktree));
  const second = await adapter.run(defaultRequest(worktree));
  assert.notEqual(first.runId, 'same');
  assert.notEqual(second.runId, 'same');
  assert.notEqual(first.runId, second.runId);
});

test('invalid JSON on exit 0 yields error', async () => {
  const worktree = await makeWorktree();
  const spawn = mockSpawn(async (ctx) => {
    ctx.emitStdout(JSON.stringify({ runId: 'x', status: 'ok', verdict: null, head: null, artifacts: 'nope' }));
    return { code: 0 };
  });
  const adapter = createAdapter({ settings: BASE_SETTINGS, native: { run: async () => validResult() }, spawn, grokCommand: 'grok' });
  const result = await adapter.run(defaultRequest(worktree));
  assert.equal(result.status, 'error');
});

test('adapter kill at timeoutMs yields timeout', async () => {
  const worktree = await makeWorktree();
  const spawn = (command, args, options) => {
    const listeners = { close: [], error: [] };
    let killed = false;
    const child = {
      stdout: { on() {} },
      stderr: { on() {} },
      on(event, fn) { listeners[event]?.push(fn); },
      kill() { killed = true; },
    };
    setTimeout(() => {
      assert.equal(killed, true);
      for (const fn of listeners.close) fn(null, 'SIGTERM');
    }, 5);
    return child;
  };
  const adapter = createAdapter({ settings: BASE_SETTINGS, native: { run: async () => validResult() }, spawn, grokCommand: 'grok' });
  const result = await adapter.run(defaultRequest(worktree, { timeoutMs: 5 }));
  assert.equal(result.status, 'timeout');
});

test('weekly-limit non-zero exit yields budget', async () => {
  const worktree = await makeWorktree();
  const spawn = mockSpawn(async (ctx) => {
    ctx.emitStderr('plan weekly-limit reached');
    return { code: 2 };
  });
  const adapter = createAdapter({ settings: BASE_SETTINGS, native: { run: async () => validResult() }, spawn, grokCommand: 'grok' });
  const result = await adapter.run(defaultRequest(worktree));
  assert.equal(result.status, 'budget');
});

test('dispatch onto an unshipped harness throws', async () => {
  const worktree = await makeWorktree();
  const settings = structuredClone(BASE_SETTINGS);
  settings.roles.implementer = { mode: 'dispatch', harness: 'unshipped-harness', model: 'composer-2.5' };
  const adapter = createAdapter({
    settings,
    native: { run: async () => validResult() },
    spawn: mockSpawn(async () => ({ code: 0 })),
    grokCommand: 'grok',
  });
  await assert.rejects(() => adapter.run(defaultRequest(worktree)), /unsupported harness: unshipped-harness/);
});

test('dispatch onto a model the row does not name throws', () => {
  assert.throws(
    () => assertDispatchTarget(BASE_SETTINGS, 'implementer', { model: 'other-model' }),
    /refusing "other-model"/,
  );
});

test('dispatch onto a harness the row does not name throws', () => {
  assert.throws(
    () => assertDispatchTarget(BASE_SETTINGS, 'implementer', { harness: 'codex' }),
    /refusing "codex"/,
  );
});

test('dispatch row without model throws', async () => {
  const worktree = await makeWorktree();
  const settings = structuredClone(BASE_SETTINGS);
  settings.roles.implementer = { mode: 'dispatch', harness: 'grok', model: '' };
  const adapter = createAdapter({
    settings,
    native: { run: async () => validResult() },
    spawn: mockSpawn(async () => ({ code: 0 })),
    grokCommand: 'grok',
  });
  await assert.rejects(() => adapter.run(defaultRequest(worktree)), /requires a model/);
});

test('native mode does not spawn grok', async () => {
  const worktree = await makeWorktree();
  let spawnCalls = 0;
  const adapter = createAdapter({
    settings: {
      ...BASE_SETTINGS,
      roles: { ...BASE_SETTINGS.roles, implementer: { mode: 'native' } },
    },
    native: { run: async () => validResult({ runId: 'native-run' }) },
    spawn: () => { spawnCalls += 1; throw new Error('should not spawn'); },
    grokCommand: 'grok',
  });
  const result = await adapter.run(defaultRequest(worktree));
  assert.equal(spawnCalls, 0);
  assert.equal(result.runId, 'native-run');
});

test('writer roles use bypassPermissions, deny paths, and the RoleResult contract', async () => {
  const worktree = await makeWorktree();
  for (const role of ['implementer', 'fixer']) {
    let args;
    let prompt = '';
    const spawn = mockSpawn(async (ctx) => {
      args = ctx.args;
      const promptAt = ctx.args.indexOf('--system-prompt-file');
      prompt = await readFile(ctx.args[promptAt + 1], 'utf8');
      ctx.emitStdout(JSON.stringify(validResult()));
      return { code: 0 };
    });
    const adapter = createAdapter({ settings: BASE_SETTINGS, native: { run: async () => validResult() }, spawn, grokCommand: 'grok' });
    await adapter.run(defaultRequest(worktree, { role }));
    assert.equal(args.includes('--json-schema'), false, role);
    assert.ok(args.includes('bypassPermissions'), role);
    assert.equal(args.includes('acceptEdits'), false, role);
    const denyAt = args.indexOf('--deny');
    assert.equal(args[denyAt + 1], 'docs/design/v2.md', role);
    assert.equal(prompt, ROLE_PROMPTS[role]);
    assert.ok(prompt.startsWith(`You are the ${role} for SoloSteward.`), role);
    assert.match(prompt, /Test:/);
    assert.match(prompt, /node scripts\/run-tests\.mjs/);
    assert.match(prompt, /English message/);
    assert.match(prompt, /Do not push/);
    assert.match(prompt, /Do not open pull requests/);
    assert.match(prompt, /git rev-parse HEAD/);
    assert.match(prompt, /status \("ok"/);
  }
});

test('reviewer argv uses auto and sandbox enabled without deny write', async () => {
  const worktree = await makeWorktree();
  let args;
  let prompt = '';
  const spawn = mockSpawn(async (ctx) => {
    args = ctx.args;
    const promptAt = ctx.args.indexOf('--system-prompt-file');
    prompt = await readFile(ctx.args[promptAt + 1], 'utf8');
    ctx.emitStdout(JSON.stringify(validResult()));
    return { code: 0 };
  });
  const adapter = createAdapter({ settings: BASE_SETTINGS, native: { run: async () => validResult() }, spawn, grokCommand: 'grok' });
  await adapter.run(defaultRequest(worktree, { role: 'reviewer', write: false }));
  assert.equal(prompt, ROLE_PROMPTS.reviewer);
  assert.ok(prompt.startsWith('You are the reviewer for SoloSteward.'));
  const modeAt = args.indexOf('--permission-mode');
  assert.equal(args[modeAt + 1], 'auto');
  const sandboxAt = args.indexOf('--sandbox');
  assert.equal(args[sandboxAt + 1], 'enabled');
  assert.equal(args.includes('dontAsk'), false);
  assert.equal(args.includes('bypassPermissions'), false);
  const writeDeny = args.indexOf('--deny');
  assert.equal(writeDeny, -1, 'reviewer does not pass --deny');
});

test('grok envelope text is the RoleResult and envelope usage fills a null report', async () => {
  const worktree = await makeWorktree();
  const bare = validResult({ usage: null, head: 'from-text' });
  const envelope = grokEnvelope(JSON.stringify(bare));
  assert.deepEqual(Object.keys(envelope).sort(), [...ENVELOPE_KEYS].sort());
  const spawn = mockSpawn(async (ctx) => {
    ctx.emitStdout(JSON.stringify(envelope));
    return { code: 0 };
  });
  const adapter = createAdapter({ settings: BASE_SETTINGS, native: { run: async () => validResult() }, spawn, grokCommand: 'grok' });
  const result = await adapter.run(defaultRequest(worktree));
  assert.equal(result.status, 'ok');
  assert.equal(result.head, 'from-text');
  assert.deepEqual(result.usage, { input: 11, output: 7, parseOk: true });
  assert.equal(validateRoleResult(result), true);
});

test('envelope usage replaces model-reported zeros', async () => {
  const worktree = await makeWorktree();
  const bare = validResult({ usage: { input: 0, output: 0, parseOk: true }, head: 'from-text' });
  const envelope = grokEnvelope(JSON.stringify(bare));
  const spawn = mockSpawn(async (ctx) => {
    ctx.emitStdout(JSON.stringify(envelope));
    return { code: 0 };
  });
  const adapter = createAdapter({ settings: BASE_SETTINGS, native: { run: async () => validResult() }, spawn, grokCommand: 'grok' });
  const result = await adapter.run(defaultRequest(worktree));
  assert.equal(result.status, 'ok');
  assert.deepEqual(result.usage, { input: 11, output: 7, parseOk: true });
});

test('a fenced reply keeps model usage and the last top-level object', async () => {
  const worktree = await makeWorktree();
  const earlier = validResult({ head: 'earlier', usage: null });
  const later = validResult({ head: 'later', usage: { input: 3, output: 4, parseOk: true } });
  const text = `${JSON.stringify(earlier)}\n\`\`\`json\n${JSON.stringify(later)}\n\`\`\``;
  const spawn = mockSpawn(async (ctx) => {
    ctx.emitStdout(JSON.stringify(grokEnvelope(text, { result: '' })));
    return { code: 0 };
  });
  const adapter = createAdapter({ settings: BASE_SETTINGS, native: { run: async () => validResult() }, spawn, grokCommand: 'grok' });
  const result = await adapter.run(defaultRequest(worktree));
  assert.equal(result.head, 'later');
  assert.deepEqual(result.usage, { input: 3, output: 4, parseOk: true });
});

test('envelope is_error or a non-end_turn stopReason is an error', async () => {
  const worktree = await makeWorktree();
  const spawn = mockSpawn(async (ctx) => {
    ctx.emitStdout(JSON.stringify(grokEnvelope(JSON.stringify(validResult()), {
      is_error: true,
      stopReason: 'cancelled',
    })));
    return { code: 0 };
  });
  const adapter = createAdapter({ settings: BASE_SETTINGS, native: { run: async () => validResult() }, spawn, grokCommand: 'grok' });
  const result = await adapter.run(defaultRequest(worktree));
  assert.equal(result.status, 'error');
  assert.match(result.detail, /stopReason=cancelled/);
});

test('child env carries the roundtable git identity', async () => {
  const worktree = await makeWorktree();
  let env;
  const spawn = mockSpawn(async (ctx) => {
    env = ctx.options.env;
    ctx.emitStdout(JSON.stringify(validResult()));
    return { code: 0 };
  });
  const adapter = createAdapter({
    settings: BASE_SETTINGS,
    native: { run: async () => validResult() },
    spawn,
    grokCommand: 'grok',
    parentEnv: {
      PATH: '/usr/bin',
      GIT_AUTHOR_NAME: 'someone',
      GIT_AUTHOR_EMAIL: 'someone@example.invalid',
    },
  });
  await adapter.run(defaultRequest(worktree));
  assert.equal(env.GIT_AUTHOR_NAME, 'solosteward');
  assert.equal(env.GIT_AUTHOR_EMAIL, 'solosteward@users.noreply.github.com');
  assert.equal(env.GIT_COMMITTER_NAME, 'solosteward');
  assert.equal(env.GIT_COMMITTER_EMAIL, 'solosteward@users.noreply.github.com');
});

test('a failed run stores a redacted excerpt on the fail body', async () => {
  const worktree = await makeWorktree();
  const spawn = mockSpawn(async (ctx) => {
    ctx.emitStderr('password=hunter2\nghp_THISISASECRETTOKEN\n');
    ctx.emitStdout(JSON.stringify(grokEnvelope(
      'permission required: Execute was not run, as a headless run cannot ask for approval',
      { is_error: true, stopReason: 'cancelled' },
    )));
    return { code: 1 };
  });
  const adapter = createAdapter({ settings: BASE_SETTINGS, native: { run: async () => validResult() }, spawn, grokCommand: 'grok' });
  const result = await adapter.run(defaultRequest(worktree));
  assert.equal(result.status, 'error');
  const body = implementerFailBody(7, result);
  assert.equal(body.status, 'error');
  assert.equal(body.usage, null);
  assert.match(body.detail, /exit 1/);
  assert.match(body.detail, /stopReason=cancelled/);
  assert.match(body.detail, /permission required/);
  assert.doesNotMatch(body.detail, /hunter2/);
  assert.doesNotMatch(body.detail, /THISISASECRETTOKEN/);
});

test('owner unblock resets the fail count, reclaims once, and journals a redacted excerpt', async () => {
  const workspace = await mkdtemp(join(tmpdir(), 'rt-reset-'));
  await mkdir(join(workspace, '.roundtable'), { recursive: true });
  const worktree = await makeWorktree();
  const issue = {
    number: 40,
    body: 'Requirement: #39\nExpected: exit 0\nTest: test/pipeline/adapter.test.mjs\n\nChild 40',
    labels: ['rt:go', 'rt:blocked'],
  };
  const parent = { number: 39, body: 'Requirement root', labels: ['rt:requirement'] };
  const seed = openInbox(workspace);
  seed.append({ id: 'claim:issue:40', kind: 'claim', body: { issue: 40 } });
  seed.markApplied('claim:issue:40');
  seed.append({ id: 'implementer:issue:40', kind: 'implementer', body: { issue: 40 } });
  seed.markApplied('implementer:issue:40');
  for (let n = 1; n <= 3; n += 1) {
    seed.append({
      id: `implementer:fail:40:${n}`,
      kind: 'implementer_fail',
      body: { issue: 40, status: 'error', runId: `old-${n}`, usage: null },
    });
  }
  seed.append({ id: 'block:implementer:40', kind: 'implementer_blocked', body: { issue: 40, cap: 3 } });

  const forge = {
    listOpenIssues: async () => [issue, parent],
    getIssue: async (n) => (n === 40 ? issue : n === 39 ? parent : null),
    addComment: async () => {},
    addLabels: async (_n, labels) => { issue.labels.push(...labels); },
    findPullRequestForBranch: async () => null,
    createPullRequest: async () => {
      throw new Error('must not open a PR');
    },
  };
  await poll({ workspace, forge });
  assert.equal(openInbox(workspace).row('implementer_reset:40:1'), undefined);

  issue.labels = ['rt:go'];
  const claimed = await poll({ workspace, forge });
  assert.equal(claimed.claimedIssue, 40);
  let inbox = openInbox(workspace);
  assert.ok(inbox.row('implementer_reset:40:1'));
  assert.equal(inbox.applied('claim:issue:40'), true);
  assert.equal(inbox.applied('claim:issue:40:1'), false);
  await poll({ workspace, forge });
  inbox = openInbox(workspace);
  assert.equal(inbox.row('implementer_reset:40:2'), undefined);
  assert.equal(inbox.rows().filter((row) => row.kind === 'claim' && !inbox.applied(row.id)).length, 1);

  let runs = 0;
  const spawn = mockSpawn(async (ctx) => {
    runs += 1;
    ctx.emitStderr('password=hunter2\nghp_THISISASECRETTOKEN\n');
    ctx.emitStdout(JSON.stringify(grokEnvelope(
      'permission required: Execute was not run, as a headless run cannot ask for approval',
      { is_error: true, stopReason: 'cancelled' },
    )));
    return { code: 1 };
  });
  await runImplementerPullRequest({
    workspace,
    settings: {
      ...BASE_SETTINGS,
      limits: { implementerAttempts: 3, cycleDeadlineMs: 30_000, maxTurns: 2, reviewTimeoutMs: 30_000 },
    },
    forge,
    git: {
      ensureWorktree: async () => worktree,
      pushBranch: async () => { throw new Error('must not push'); },
      checkoutHead: async () => {},
    },
    spawn,
    native: { run: async () => { throw new Error('native must not run'); } },
  }, 40);

  assert.equal(runs, 1);
  assert.equal(issue.labels.includes('rt:blocked'), false);
  inbox = openInbox(workspace);
  const fresh = inbox.row('implementer:fail:40:1:1');
  assert.equal(fresh.body.status, 'error');
  assert.match(fresh.body.detail, /exit 1/);
  assert.match(fresh.body.detail, /stopReason=cancelled/);
  assert.match(fresh.body.detail, /permission required/);
  assert.doesNotMatch(fresh.body.detail, /hunter2/);
  assert.doesNotMatch(fresh.body.detail, /THISISASECRETTOKEN/);
  assert.equal(implementerFailBody(40, { ...validResult(), status: 'error', detail: fresh.body.detail }).detail, fresh.body.detail);
});

test('validateRoleResult rejects arrays, non-string status/verdict, and non-finite or negative usage', () => {
  const arr = Object.assign([], validResult());
  assert.equal(validateRoleResult(arr), false);

  const arrUsage = Object.assign([], { input: 1, output: 2, parseOk: true });
  assert.equal(validateRoleResult(validResult({ usage: arrUsage })), false);

  assert.equal(validateRoleResult(validResult({ status: ['ok'] })), false);
  assert.equal(validateRoleResult(validResult({ status: { toString: () => 'ok' } })), false);
  assert.equal(validateRoleResult(validResult({ verdict: ['pass'] })), false);
  assert.equal(validateRoleResult(validResult({ verdict: { toString: () => 'pass' } })), false);

  for (const bad of [NaN, Infinity, -Infinity, -1]) {
    assert.equal(validateRoleResult(validResult({ usage: { input: bad, output: 2, parseOk: true } })), false, `input=${bad}`);
    assert.equal(validateRoleResult(validResult({ usage: { input: 1, output: bad, parseOk: true } })), false, `output=${bad}`);
  }

  assert.equal(validateRoleResult(validResult({ usage: { input: 0, output: 0, parseOk: true } })), true);
});

test('assertDispatchTarget and createAdapter().run reject inherited prototype role names', async () => {
  const worktree = await makeWorktree();
  const adapter = createAdapter({
    settings: BASE_SETTINGS,
    native: { run: async () => validResult() },
    spawn: mockSpawn(async () => ({ code: 0 })),
    grokCommand: 'grok',
  });
  for (const role of ['toString', 'constructor']) {
    assert.throws(() => assertDispatchTarget(BASE_SETTINGS, role), /unknown role/);
    await assert.rejects(() => adapter.run(defaultRequest(worktree, { role })), /unknown role/);
  }
});

test('clipRedacted handles bounds and does not redact across newlines', () => {
  const text = '  hello world  ';
  assert.equal(clipRedacted(text, 0), '');
  assert.equal(clipRedacted(text, -5), '');
  assert.equal(clipRedacted(text, -Infinity), '');
  assert.equal(clipRedacted(text, 0.5), '');
  assert.equal(clipRedacted(text, NaN), 'hello world');
  assert.equal(clipRedacted(text, Infinity), 'hello world');
  assert.equal(clipRedacted(text, 5.9), 'world');

  const long = `${'a'.repeat(600)}TAIL`;
  assert.equal(clipRedacted(long, NaN).length, 500);
  assert.ok(clipRedacted(long, NaN).endsWith('TAIL'));
  assert.equal(clipRedacted(long, Infinity).length, 500);
  assert.ok(clipRedacted(long, Infinity).endsWith('TAIL'));

  assert.equal(clipRedacted('Bearer\nnextline', Infinity), 'Bearer\nnextline');
  assert.equal(clipRedacted(['Bearer', ' \tsecret-token ok'].join(''), Infinity), '[redacted] ok');
  assert.equal(clipRedacted('token\n: value', Infinity), 'token\n: value');
  const passwordNewline = ['password ', '=\nvalue'].join('');
  assert.equal(clipRedacted(passwordNewline, Infinity), passwordNewline);
  assert.equal(clipRedacted('api_key\t:\t"my-secret" ok', Infinity), '[redacted] ok');
});

test('assertDispatchTarget trims harness/model and rejects blank model', () => {
  const settings = structuredClone(BASE_SETTINGS);
  settings.roles.implementer = { mode: 'dispatch', harness: '  grok  ', model: '  composer-2.5  ' };
  assert.deepEqual(assertDispatchTarget(settings, 'implementer'), {
    harness: 'grok',
    model: 'composer-2.5',
  });

  settings.roles.implementer = { mode: 'dispatch', harness: 'grok', model: '   \t  ' };
  assert.throws(() => assertDispatchTarget(settings, 'implementer'), /requires a model/);
});

test('dispatchRole falls back to row.command when grokCommand is blank', async () => {
  const worktree = await makeWorktree();
  let capturedCommand;
  const spawn = mockSpawn(async (ctx) => {
    capturedCommand = ctx.command;
    ctx.emitStdout(JSON.stringify(validResult()));
    return { code: 0 };
  });
  const adapter = createAdapter({
    settings: BASE_SETTINGS,
    native: { run: async () => validResult() },
    spawn,
    grokCommand: '   \t ',
  });
  const result = await adapter.run(defaultRequest(worktree));
  assert.equal(result.status, 'ok');
  assert.equal(capturedCommand, HARNESS_ROWS.grok.command);
});

test('dispatchRole rejects --worktree and --worktree-ref exact and prefix forms', async () => {
  const worktree = await makeWorktree();
  assert.throws(() => {
    HARNESS_ROWS.grok.buildArgs = () => ['--worktree'];
  }, TypeError);

  for (const badFlag of ['--worktree', '--worktree=/tmp/wt', '--worktree-ref', '--worktree-ref=HEAD']) {
    const settings = structuredClone(BASE_SETTINGS);
    settings.roles.implementer.model = badFlag;
    const adapter = createAdapter({
      settings,
      native: { run: async () => validResult() },
      spawn: mockSpawn(async () => ({ code: 0 })),
      grokCommand: 'grok',
    });
    await assert.rejects(
      () => adapter.run(defaultRequest(worktree)),
      /worktree flags are not allowed/,
      `expected rejection for ${badFlag}`,
    );
  }
});

test('envelope usage ignores negative counts and replaces negative reported usage', async () => {
  const worktree = await makeWorktree();
  const adapter = createAdapter({
    settings: BASE_SETTINGS,
    native: { run: async () => validResult() },
    spawn: mockSpawn(async (ctx) => {
      const bare = validResult({ usage: null, head: 'neg-env' });
      ctx.emitStdout(JSON.stringify(grokEnvelope(JSON.stringify(bare), {
        usage: { input_tokens: -1, output_tokens: 7 },
      })));
      return { code: 0 };
    }),
    grokCommand: 'grok',
  });
  const negEnvResult = await adapter.run(defaultRequest(worktree));
  assert.equal(negEnvResult.status, 'ok');
  assert.equal(negEnvResult.usage, null);

  const replaceAdapter = createAdapter({
    settings: BASE_SETTINGS,
    native: { run: async () => validResult() },
    spawn: mockSpawn(async (ctx) => {
      const bare = validResult({ usage: { input: -5, output: 2, parseOk: true }, head: 'neg-reported' });
      ctx.emitStdout(JSON.stringify(grokEnvelope(JSON.stringify(bare), {
        usage: { input_tokens: 13, output_tokens: 8 },
      })));
      return { code: 0 };
    }),
    grokCommand: 'grok',
  });
  const replaced = await replaceAdapter.run(defaultRequest(worktree));
  assert.equal(replaced.status, 'ok');
  assert.deepEqual(replaced.usage, { input: 13, output: 8, parseOk: true });

  const badBothAdapter = createAdapter({
    settings: BASE_SETTINGS,
    native: { run: async () => validResult() },
    spawn: mockSpawn(async (ctx) => {
      const bare = validResult({ usage: { input: -5, output: 2, parseOk: true }, head: 'neg-both' });
      ctx.emitStdout(JSON.stringify(grokEnvelope(JSON.stringify(bare), {
        usage: { input_tokens: 13, output_tokens: -1 },
      })));
      return { code: 0 };
    }),
    grokCommand: 'grok',
  });
  const badBoth = await badBothAdapter.run(defaultRequest(worktree));
  assert.equal(badBoth.status, 'error');
});

function activeTimeouts() {
  return process.getActiveResourcesInfo().filter((name) => name === 'Timeout').length;
}

function throwsNoTypeError(fn) {
  try {
    fn();
    return null;
  } catch (err) {
    assert.equal(err instanceof TypeError, false, err && err.message);
    assert.doesNotMatch(String(err && err.message), /Cannot convert/);
    return err;
  }
}

test('appendCaptured ignores malformed chunks and non-string currents', () => {
  assert.equal(appendCaptured(undefined, null), '');
  assert.equal(appendCaptured(null, undefined), '');
  assert.equal(appendCaptured(1, { toString() { throw new TypeError('nope'); } }), '');
  assert.equal(appendCaptured(Symbol('x'), Buffer.from('no')), 'no');
  assert.equal(appendCaptured(Object.create(null), 'kept'), 'kept');
  assert.equal(appendCaptured('ab', null), 'ab');
  assert.equal(appendCaptured('ab', undefined), 'ab');
  assert.equal(appendCaptured('ab', 12), 'ab');
  assert.equal(appendCaptured('ab', { toString() { return 'zz'; } }), 'ab');
  assert.equal(appendCaptured('ab', Symbol('chunk')), 'ab');
  assert.equal(appendCaptured('ab', 'cd'), 'abcd');
  assert.equal(appendCaptured('ab', Buffer.from('cd')), 'abcd');
  assert.equal(appendCaptured('ab', Uint8Array.from(Buffer.from('cd'))), 'abcd');
  assert.equal(appendCaptured('ab', new Uint8Array()), 'ab');
  const huge = 'x'.repeat(1024 * 1024 + 10);
  assert.equal(appendCaptured(huge, null).length, 1024 * 1024);
  assert.equal(appendCaptured('ab', 'c'.repeat(1024 * 1024)).length, 1024 * 1024);
});

test('validateRoleResult rejects arrays, non-plain objects, symbols, and coercible values', () => {
  assert.equal(validateRoleResult(null), false);
  assert.equal(validateRoleResult(undefined), false);
  assert.equal(validateRoleResult('ok'), false);
  assert.equal(validateRoleResult(1), false);
  assert.equal(validateRoleResult(Symbol('ok')), false);
  assert.doesNotThrow(() => validateRoleResult(Symbol('ok')));
  assert.equal(validateRoleResult(Object.create(null)), false);
  assert.doesNotThrow(() => validateRoleResult(Object.assign(Object.create(null), validResult())));
  assert.equal(validateRoleResult(Object.assign(Object.create(null), validResult())), false);

  class Box {}
  assert.equal(validateRoleResult(Object.assign(new Box(), validResult())), false);

  const nullUsage = Object.assign(Object.create(null), { input: 1, output: 2, parseOk: true });
  assert.equal(validateRoleResult(validResult({ usage: nullUsage })), false);
  assert.equal(validateRoleResult(validResult({ usage: new Box() })), false);
  assert.equal(validateRoleResult(validResult({ status: Symbol('ok') })), false);
  assert.equal(validateRoleResult(validResult({ status: Object.create(null) })), false);
  assert.equal(validateRoleResult(validResult({ verdict: Symbol('pass') })), false);
  assert.equal(validateRoleResult(validResult({ verdict: Object.create(null) })), false);
  assert.equal(validateRoleResult(validResult({ verdict: { valueOf() { return 'pass'; } } })), false);
  assert.equal(validateRoleResult(validResult({ usage: { input: Number.NaN, output: 1, parseOk: true } })), false);
  assert.equal(validateRoleResult(validResult({ usage: { input: -0.1, output: 1, parseOk: true } })), false);
  assert.equal(validateRoleResult(validResult({ usage: { input: '1', output: 2, parseOk: true } })), false);
  assert.equal(validateRoleResult(validResult()), true);
});

test('assertDispatchTarget rejects malformed settings, roles, attempts, and row fields', () => {
  const badSettings = [null, undefined, 1, 'settings', Symbol('settings'), [], Object.create(null)];
  for (const settings of badSettings) {
    const err = throwsNoTypeError(() => assertDispatchTarget(settings, 'implementer'));
    assert.match(err.message, /unknown role/);
  }

  const rolesBad = [null, undefined, 1, 'roles', Symbol('roles'), []];
  for (const roles of rolesBad) {
    const err = throwsNoTypeError(() => assertDispatchTarget({ ...BASE_SETTINGS, roles }, 'implementer'));
    assert.match(err.message, /unknown role/);
  }

  const nullRoles = Object.create(null);
  nullRoles.roles = Object.create(null);
  const missing = throwsNoTypeError(() => assertDispatchTarget(nullRoles, 'implementer'));
  assert.match(missing.message, /unknown role/);

  const protoRoles = Object.create({ implementer: { mode: 'dispatch', harness: 'grok', model: 'composer-2.5' } });
  const inherited = throwsNoTypeError(() => assertDispatchTarget({ ...BASE_SETTINGS, roles: protoRoles }, 'implementer'));
  assert.match(inherited.message, /unknown role/);

  for (const role of [Symbol('implementer'), Object.create(null), 1, null, undefined, ['implementer']]) {
    const err = throwsNoTypeError(() => assertDispatchTarget(BASE_SETTINGS, role));
    assert.match(err.message, /unknown role/);
  }

  for (const attempt of [null, 1, 'attempt', Symbol('attempt'), []]) {
    const err = throwsNoTypeError(() => assertDispatchTarget(BASE_SETTINGS, 'implementer', attempt));
    assert.match(err.message, /invalid dispatch attempt/);
  }

  const symbolAttempt = throwsNoTypeError(() => assertDispatchTarget(BASE_SETTINGS, 'implementer', { harness: Symbol('codex') }));
  assert.match(symbolAttempt.message, /refusing/);
  const dictAttempt = throwsNoTypeError(() => assertDispatchTarget(BASE_SETTINGS, 'implementer', { model: Object.create(null) }));
  assert.match(dictAttempt.message, /refusing/);

  const dictRoles = Object.assign(Object.create(null), {
    implementer: { mode: 'dispatch', harness: 'grok', model: 'composer-2.5' },
  });
  assert.deepEqual(assertDispatchTarget({ roles: dictRoles }, 'implementer'), {
    harness: 'grok',
    model: 'composer-2.5',
  });

  for (const harness of [1, Symbol('grok'), Object.create(null), '', '   ', null]) {
    const settings = structuredClone(BASE_SETTINGS);
    settings.roles.implementer = { mode: 'dispatch', harness, model: 'composer-2.5' };
    const err = throwsNoTypeError(() => assertDispatchTarget(settings, 'implementer'));
    assert.match(err.message, /requires a harness/);
  }
  for (const model of [1, Symbol('m'), Object.create(null), '', '\t', null]) {
    const settings = structuredClone(BASE_SETTINGS);
    settings.roles.implementer = { mode: 'dispatch', harness: 'grok', model };
    const err = throwsNoTypeError(() => assertDispatchTarget(settings, 'implementer'));
    assert.match(err.message, /requires a model/);
  }

  const native = structuredClone(BASE_SETTINGS);
  native.roles.implementer = { mode: 'native' };
  assert.throws(() => assertDispatchTarget(native, 'implementer'), /is not dispatch/);
});

test('clipRedacted rejects non-string text and non-numeric max without throwing', () => {
  for (const text of [null, undefined, 1, Symbol('x'), Object.create(null), Buffer.from('not-text'), ['not-a-string']]) {
    assert.equal(clipRedacted(text, 10), '');
    assert.doesNotThrow(() => clipRedacted(text, 0));
  }
  assert.equal(clipRedacted('  hello  ', 0), '');
  assert.equal(clipRedacted('hello', '3'), 'hello');
  assert.equal(clipRedacted('hello', null), 'hello');
  assert.equal(clipRedacted('hello', undefined), 'hello');
  assert.equal(clipRedacted('hello', { valueOf() { return 1; } }), 'hello');
  assert.equal(clipRedacted('hello', Number.NaN), 'hello');
  assert.equal(clipRedacted('hello', Number.POSITIVE_INFINITY), 'hello');
});

test('applyEnvelopeUsage treats non-finite or negative reported usage as missing', () => {
  const filled = validResult({ usage: { input: Number.NaN, output: 2, parseOk: false } });
  applyEnvelopeUsage(filled, { input_tokens: 9, output_tokens: 4 });
  assert.deepEqual(filled.usage, { input: 9, output: 4, parseOk: true });

  const infinite = validResult({ usage: { input: Number.POSITIVE_INFINITY, output: -1, parseOk: true } });
  applyEnvelopeUsage(infinite, { input_tokens: 3, output_tokens: 1 });
  assert.deepEqual(infinite.usage, { input: 3, output: 1, parseOk: true });

  const kept = validResult({ usage: { input: 5, output: 6, parseOk: false } });
  applyEnvelopeUsage(kept, { input_tokens: 1, output_tokens: 1 });
  assert.deepEqual(kept.usage, { input: 5, output: 6, parseOk: false });

  const zeros = validResult({ usage: { input: 0, output: 0, parseOk: false } });
  applyEnvelopeUsage(zeros, { input_tokens: 8, output_tokens: 2 });
  assert.deepEqual(zeros.usage, { input: 8, output: 2, parseOk: true });

  for (const usage of [null, undefined, [], 1, Symbol('u'), Object.create(null), { input_tokens: -1, output_tokens: 4 }, { input_tokens: Number.NaN, output_tokens: 4 }, { input_tokens: 2, output_tokens: Number.POSITIVE_INFINITY }, { input_tokens: '2', output_tokens: 4 }]) {
    const role = validResult({ usage: null });
    assert.doesNotThrow(() => applyEnvelopeUsage(role, usage));
    assert.equal(role.usage, null);
  }

  assert.doesNotThrow(() => applyEnvelopeUsage(null, { input_tokens: 1, output_tokens: 1 }));
  assert.doesNotThrow(() => applyEnvelopeUsage(Object.create(null), { input_tokens: 1, output_tokens: 1 }));
  const inherited = Object.create({ input_tokens: 9, output_tokens: 9 });
  const missingOwn = validResult({ usage: null });
  applyEnvelopeUsage(missingOwn, inherited);
  assert.equal(missingOwn.usage, null);
});

test('createAdapter and run reject malformed deps and requests without timer leaks', async () => {
  const worktree = await makeWorktree();
  const native = { run: async () => validResult() };
  const spawn = mockSpawn(async () => ({ code: 0 }));
  for (const deps of [null, undefined, 1, 'deps', Symbol('deps'), [], Object.create(null)]) {
    const err = throwsNoTypeError(() => createAdapter(deps));
    assert.match(err.message, /requires deps|requires spawn|requires settings|requires native/);
  }
  assert.throws(() => createAdapter({ settings: BASE_SETTINGS, native, grokCommand: 'grok' }), /requires spawn/);
  assert.throws(() => createAdapter({ settings: BASE_SETTINGS, native, spawn: 'nope' }), /requires spawn/);
  assert.throws(() => createAdapter({ settings: BASE_SETTINGS, native, spawn: {} }), /requires spawn/);
  assert.throws(() => createAdapter({ spawn, native }), /requires settings/);
  assert.throws(() => createAdapter({ settings: null, native, spawn }), /requires settings/);
  assert.throws(() => createAdapter({ settings: [], native, spawn }), /requires settings/);
  assert.throws(() => createAdapter({ settings: BASE_SETTINGS, spawn }), /requires native/);
  assert.throws(() => createAdapter({ settings: BASE_SETTINGS, spawn, native: {} }), /requires native\.run/);
  assert.throws(() => createAdapter({ settings: BASE_SETTINGS, spawn, native: { run: 'nope' } }), /requires native\.run/);

  const adapter = createAdapter({ settings: BASE_SETTINGS, native, spawn, grokCommand: 'grok' });
  let nativeCalls = 0;
  const nativeAdapter = createAdapter({
    settings: {
      ...BASE_SETTINGS,
      roles: { ...BASE_SETTINGS.roles, implementer: { mode: 'native' } },
    },
    native: { run: async () => { nativeCalls += 1; return validResult(); } },
    spawn,
  });
  for (const request of [null, undefined, 1, 'req', Symbol('req'), []]) {
    await assert.rejects(() => adapter.run(request), /request object/);
  }
  await assert.rejects(() => adapter.run(Object.create(null)), /prompt must be a string/);
  await assert.rejects(() => adapter.run(defaultRequest(worktree, { prompt: 1 })), /prompt must be a string/);
  await assert.rejects(() => adapter.run(defaultRequest(worktree, { prompt: Object.create(null) })), /prompt must be a string/);
  await assert.rejects(() => adapter.run(defaultRequest(worktree, { prompt: Symbol('p') })), /prompt must be a string/);
  await assert.rejects(() => nativeAdapter.run(defaultRequest(worktree, { worktree: '   ' })), /worktree/);
  await assert.rejects(() => nativeAdapter.run(defaultRequest(worktree, { worktree: 'ok\0no' })), /NUL/);
  await assert.rejects(() => nativeAdapter.run(defaultRequest(worktree, { worktree: 4 })), /worktree/);
  for (const timeoutMs of [0, -1, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, '30', null, Symbol('t')]) {
    await assert.rejects(() => adapter.run(defaultRequest(worktree, { timeoutMs })), /timeoutMs/);
  }
  await assert.rejects(() => adapter.run(defaultRequest(worktree, { maxTurns: Symbol('n') })), /maxTurns/);
  await assert.rejects(() => adapter.run(defaultRequest(worktree, { maxTurns: Number.NaN })), /maxTurns/);
  assert.equal(nativeCalls, 0);

  const before = activeTimeouts();
  const throwing = createAdapter({
    settings: BASE_SETTINGS,
    native,
    spawn: () => { throw new Error('spawn failed'); },
    grokCommand: 'grok',
  });
  await assert.rejects(() => throwing.run(defaultRequest(worktree, { timeoutMs: 60_000 })), /spawn failed/);
  const nullSpawn = createAdapter({
    settings: BASE_SETTINGS,
    native,
    spawn: () => null,
    grokCommand: 'grok',
  });
  await assert.rejects(() => nullSpawn.run(defaultRequest(worktree, { timeoutMs: 60_000 })), /invalid handle/);
  const bareSpawn = createAdapter({
    settings: BASE_SETTINGS,
    native,
    spawn: () => ({}),
    grokCommand: 'grok',
  });
  await assert.rejects(() => bareSpawn.run(defaultRequest(worktree, { timeoutMs: 60_000 })), /invalid handle/);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(activeTimeouts(), before);

  let killed = false;
  const huge = createAdapter({
    settings: BASE_SETTINGS,
    native,
    spawn: () => {
      const listeners = { close: [], error: [] };
      const stdoutListeners = [];
      const child = {
        stdout: { on(event, fn) { if (event === 'data') stdoutListeners.push(fn); } },
        stderr: { on() {} },
        on(event, fn) { listeners[event]?.push(fn); },
        kill() { killed = true; },
      };
      setTimeout(() => {
        for (const fn of stdoutListeners) fn(Buffer.from(JSON.stringify(validResult())));
        for (const fn of listeners.close) fn(0, null);
      }, 30);
      return child;
    },
    grokCommand: 'grok',
  });
  const hugeResult = await huge.run(defaultRequest(worktree, { timeoutMs: 2 ** 40 }));
  assert.equal(hugeResult.status, 'ok');
  assert.equal(killed, false);
});

function throwingGetter(message = 'boom') {
  return { get() { throw new TypeError(message); } };
}

test('appendCaptured ignores Object.create(null), Symbol, and throwing chunk conversions', () => {
  assert.equal(appendCaptured('ab', Object.create(null)), 'ab');
  assert.equal(appendCaptured('ab', Symbol.iterator), 'ab');
  const hostile = { toString() { throw new TypeError('nope'); }, valueOf() { throw new TypeError('nope'); } };
  assert.equal(appendCaptured(hostile, hostile), '');
});

test('validateRoleResult rejects sparse arrays, inherited fields, and throwing getters', () => {
  assert.equal(validateRoleResult(validResult({ artifacts: new Array(2) })), false);
  assert.equal(validateRoleResult(validResult({ evidence: new Array(2) })), false);
  const hole = ['ok'];
  hole.length = 3;
  assert.equal(validateRoleResult(validResult({ artifacts: hole })), false);
  const huge = [];
  huge.length = 1_000_000_000;
  assert.equal(validateRoleResult(validResult({ artifacts: huge })), false);
  assert.equal(validateRoleResult(validResult({ evidence: huge })), false);

  for (const key of ['runId', 'status', 'verdict', 'head', 'artifacts', 'evidence', 'usage']) {
    const value = validResult();
    Object.defineProperty(value, key, throwingGetter(key));
    assert.equal(validateRoleResult(value), false, key);
    assert.doesNotThrow(() => validateRoleResult(value), key);
  }
  const artifacts = ['ok'];
  Object.defineProperty(artifacts, '0', throwingGetter('artifact'));
  assert.equal(validateRoleResult(validResult({ artifacts })), false);
  const usage = { input: 1, output: 2, parseOk: true };
  Object.defineProperty(usage, 'input', throwingGetter('input'));
  assert.equal(validateRoleResult(validResult({ usage })), false);

  Object.defineProperty(Object.prototype, 'runId', { value: 'inherited', configurable: true });
  try {
    const inherited = validResult();
    delete inherited.runId;
    assert.equal(validateRoleResult(inherited), false);
  } finally {
    delete Object.prototype.runId;
  }
  assert.equal(validateRoleResult(validResult({ artifacts: ['ok'], evidence: ['seen'] })), true);
});

test('assertDispatchTarget guards throwing getters, inherited overrides, Symbol, and null-prototype rows', () => {
  const settings = structuredClone(BASE_SETTINGS);
  Object.defineProperty(settings, 'roles', throwingGetter('roles'));
  const rolesErr = throwsNoTypeError(() => assertDispatchTarget(settings, 'implementer'));
  assert.match(rolesErr.message, /unknown role/);

  const rowSettings = structuredClone(BASE_SETTINGS);
  Object.defineProperty(rowSettings.roles, 'implementer', throwingGetter('row'));
  const rowErr = throwsNoTypeError(() => assertDispatchTarget(rowSettings, 'implementer'));
  assert.match(rowErr.message, /unknown role/);

  const modeSettings = structuredClone(BASE_SETTINGS);
  Object.defineProperty(modeSettings.roles.implementer, 'mode', throwingGetter('mode'));
  const modeErr = throwsNoTypeError(() => assertDispatchTarget(modeSettings, 'implementer'));
  assert.match(modeErr.message, /is not dispatch/);

  const harnessSettings = structuredClone(BASE_SETTINGS);
  Object.defineProperty(harnessSettings.roles.implementer, 'harness', throwingGetter('harness'));
  const harnessErr = throwsNoTypeError(() => assertDispatchTarget(harnessSettings, 'implementer'));
  assert.match(harnessErr.message, /requires a harness/);

  const attempt = {};
  Object.defineProperty(attempt, 'model', throwingGetter('model'));
  const attemptErr = throwsNoTypeError(() => assertDispatchTarget(BASE_SETTINGS, 'implementer', attempt));
  assert.match(attemptErr.message, /invalid dispatch attempt/);

  const inheritedAttempt = Object.create({ harness: 'codex', model: 'other' });
  assert.deepEqual(assertDispatchTarget(BASE_SETTINGS, 'implementer', inheritedAttempt), {
    harness: 'grok',
    model: 'composer-2.5',
  });

  const nullRow = Object.assign(Object.create(null), {
    mode: 'dispatch',
    harness: 'grok',
    model: 'composer-2.5',
  });
  const nullRoles = Object.assign(Object.create(null), { implementer: nullRow });
  assert.deepEqual(assertDispatchTarget(Object.assign(Object.create(null), { roles: nullRoles }), 'implementer'), {
    harness: 'grok',
    model: 'composer-2.5',
  });
  const symbolRole = throwsNoTypeError(() => assertDispatchTarget(BASE_SETTINGS, Symbol('implementer')));
  assert.match(symbolRole.message, /unknown role/);
  assert.doesNotMatch(symbolRole.message, /Cannot convert/);
});

test('clipRedacted ignores throwing text and non-positive max without slice surprises', () => {
  const throwing = { toString() { throw new TypeError('text'); }, valueOf() { throw new TypeError('text'); } };
  const tokenText = '  ' + 'tok' + 'en=' + 'hunter2  ';
  const passwordText = 'pass' + 'word=' + 'hunter2 tail';
  assert.equal(clipRedacted(throwing, 10), '');
  assert.equal(clipRedacted(Symbol('label'), -0), '');
  assert.equal(clipRedacted(tokenText, -0), '');
  assert.equal(clipRedacted(tokenText, 0), '');
  assert.equal(clipRedacted(passwordText, 4), 'tail');
  assert.equal(throwsNoTypeError(() => clipRedacted(Object.create(null), Object.create(null))), null);
});

test('createAdapter and run guard throwing getters, inherited methods, sparse safetyPaths, NUL, Symbol, and non-Error throws', async () => {
  const worktree = await makeWorktree();
  const native = { run: async () => validResult() };
  const spawn = mockSpawn(async (ctx) => {
    ctx.emitStdout(JSON.stringify(validResult()));
    return { code: 0 };
  });

  const throwingSpawn = {};
  Object.defineProperty(throwingSpawn, 'spawn', throwingGetter('spawn'));
  throwingSpawn.settings = BASE_SETTINGS;
  throwingSpawn.native = native;
  const spawnErr = throwsNoTypeError(() => createAdapter(throwingSpawn));
  assert.match(spawnErr.message, /requires spawn/);

  const inheritedSpawn = Object.create({ spawn });
  inheritedSpawn.settings = BASE_SETTINGS;
  inheritedSpawn.native = native;
  const inheritedErr = throwsNoTypeError(() => createAdapter(inheritedSpawn));
  assert.match(inheritedErr.message, /requires spawn/);

  const throwingRun = {};
  Object.defineProperty(throwingRun, 'run', throwingGetter('run'));
  const runErr = throwsNoTypeError(() => createAdapter({ settings: BASE_SETTINGS, native: throwingRun, spawn }));
  assert.match(runErr.message, /native\.run/);

  const inheritedNative = Object.create({ run: async () => validResult() });
  const inheritedNativeErr = throwsNoTypeError(() => createAdapter({
    settings: BASE_SETTINGS,
    native: inheritedNative,
    spawn,
  }));
  assert.match(inheritedNativeErr.message, /native\.run/);

  let nativeCalls = 0;
  const nativeAdapter = createAdapter({
    settings: {
      ...BASE_SETTINGS,
      roles: {
        ...BASE_SETTINGS.roles,
        implementer: Object.create({ mode: 'native', harness: 'grok', model: 'composer-2.5' }),
      },
    },
    native: { run: async () => { nativeCalls += 1; return validResult(); } },
    spawn,
  });
  await assert.rejects(() => nativeAdapter.run(defaultRequest(worktree)), /is not dispatch|unknown role/);
  assert.equal(nativeCalls, 0);

  const adapter = createAdapter({ settings: BASE_SETTINGS, native, spawn, grokCommand: 'grok' });
  const request = defaultRequest(worktree);
  Object.defineProperty(request, 'prompt', throwingGetter('prompt'));
  await assert.rejects(() => adapter.run(request), (err) => {
    assert.equal(err instanceof TypeError, false);
    assert.match(err.message, /prompt must be a string/);
    return true;
  });
  const roleRequest = defaultRequest(worktree, { role: Symbol('implementer') });
  await assert.rejects(() => adapter.run(roleRequest), (err) => {
    assert.equal(err instanceof TypeError, false);
    assert.match(err.message, /unknown role/);
    assert.doesNotMatch(err.message, /Cannot convert/);
    return true;
  });
  await assert.rejects(() => adapter.run(defaultRequest(worktree, { role: Object.create(null) })), /unknown role/);

  const inheritedPrompt = Object.create({ prompt: 'inherited', worktree, timeoutMs: 30, maxTurns: 1, role: 'implementer' });
  await assert.rejects(() => adapter.run(inheritedPrompt), /prompt must be a string/);

  const nullProtoSettings = Object.assign(Object.create(null), {
    roles: Object.assign(Object.create(null), {
      implementer: { mode: 'dispatch', harness: 'grok', model: 'composer-2.5' },
    }),
    merge: Object.assign(Object.create(null), { safetyPaths: ['docs/design/v2.md', 1, 'docs/other.md'] }),
  });
  let denyArgs;
  const nullProtoAdapter = createAdapter({
    settings: nullProtoSettings,
    native,
    spawn: mockSpawn(async (ctx) => {
      denyArgs = ctx.args;
      ctx.emitStdout(JSON.stringify(validResult()));
      return { code: 0 };
    }),
    grokCommand: 'grok',
  });
  const nullProtoResult = await nullProtoAdapter.run(defaultRequest(worktree));
  assert.equal(nullProtoResult.status, 'ok');
  assert.ok(denyArgs.includes('docs/design/v2.md'));
  assert.ok(denyArgs.includes('docs/other.md'));

  const sparseSettings = structuredClone(BASE_SETTINGS);
  const sparsePaths = [];
  sparsePaths.length = 1_000_000_000;
  sparsePaths[0] = 'docs/design/v2.md';
  sparseSettings.merge.safetyPaths = sparsePaths;
  let sparseDeny;
  const sparseAdapter = createAdapter({
    settings: sparseSettings,
    native,
    spawn: mockSpawn(async (ctx) => {
      sparseDeny = ctx.args;
      ctx.emitStdout(JSON.stringify(validResult()));
      return { code: 0 };
    }),
    grokCommand: 'grok',
  });
  const sparseResult = await sparseAdapter.run(defaultRequest(worktree));
  assert.equal(sparseResult.status, 'ok');
  assert.equal(sparseDeny[sparseDeny.indexOf('--deny') + 1], 'docs/design/v2.md');

  const nulSettings = structuredClone(BASE_SETTINGS);
  nulSettings.merge.safetyPaths = ['docs/design/v2.md', 'bad\0path'];
  const nulAdapter = createAdapter({
    settings: nulSettings,
    native,
    spawn,
    grokCommand: 'grok',
  });
  await assert.rejects(() => nulAdapter.run(defaultRequest(worktree)), (err) => {
    assert.equal(err instanceof TypeError, false);
    assert.match(err.message, /NUL|safetyPaths/);
    return true;
  });

  const boomPaths = ['docs/design/v2.md'];
  Object.defineProperty(boomPaths, '1', throwingGetter('path'));
  const boomSettings = structuredClone(BASE_SETTINGS);
  boomSettings.merge.safetyPaths = boomPaths;
  const boomAdapter = createAdapter({ settings: boomSettings, native, spawn, grokCommand: 'grok' });
  await assert.rejects(() => boomAdapter.run(defaultRequest(worktree)), (err) => {
    assert.equal(err instanceof TypeError, false);
    assert.match(err.message, /safetyPaths/);
    assert.doesNotMatch(err.message, /Cannot convert/);
    return true;
  });

  const constructorSettings = structuredClone(BASE_SETTINGS);
  constructorSettings.roles.constructor = { mode: 'dispatch', harness: 'grok', model: 'composer-2.5' };
  const constructorAdapter = createAdapter({
    settings: constructorSettings,
    native,
    spawn,
    grokCommand: 'grok',
  });
  await assert.rejects(
    () => constructorAdapter.run(defaultRequest(worktree, { role: 'constructor' })),
    /unknown role/,
  );

  const before = activeTimeouts();
  const symbolSpawn = createAdapter({
    settings: BASE_SETTINGS,
    native,
    spawn: () => { throw Symbol('nope'); },
    grokCommand: 'grok',
  });
  await assert.rejects(() => symbolSpawn.run(defaultRequest(worktree, { timeoutMs: 60_000 })), (err) => {
    assert.equal(err instanceof Error, true);
    assert.equal(err instanceof TypeError, false);
    assert.match(err.message, /Symbol\(nope\)/);
    return true;
  });
  const stringNative = createAdapter({
    settings: {
      ...BASE_SETTINGS,
      roles: { ...BASE_SETTINGS.roles, implementer: { mode: 'native' } },
    },
    native: { run: async () => { throw 'boom'; } },
    spawn,
  });
  await assert.rejects(() => stringNative.run(defaultRequest(worktree)), (err) => {
    assert.equal(err instanceof Error, true);
    assert.equal(err instanceof TypeError, false);
    assert.match(err.message, /boom/);
    return true;
  });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(activeTimeouts(), before);
});