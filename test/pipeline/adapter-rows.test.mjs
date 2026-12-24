import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  assertDispatchTarget,
  createAdapter,
  HARNESS_ROWS,
  ROLE_PROMPTS,
} from '../../runtime/pipeline.ts';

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

function makeSettings(harness, model = 'test-model') {
  return {
    version: 1,
    roles: {
      implementer: { mode: 'dispatch', harness, model },
      reviewer: { mode: 'dispatch', harness, model },
      fixer: { mode: 'dispatch', harness, model },
    },
    merge: {
      safetyPaths: ['docs/design/v2.md'],
    },
  };
}

async function makeWorktree() {
  const dir = await mkdtemp(join(tmpdir(), 'rt-adapter-rows-'));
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
        const result = await handler({
          command,
          args,
          options,
          emitStdout: (t) => stdoutListeners.forEach((fn) => fn(Buffer.from(t))),
          emitStderr: (t) => stderrListeners.forEach((fn) => fn(Buffer.from(t))),
        });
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

const HARNESS_IDS = ['grok', 'codex', 'claude-code', 'pi'];

function validBuildInput(overrides = {}) {
  return {
    prompt: 'Issue prompt body',
    promptFile: '/tmp/prompt.txt',
    systemPromptFile: '/tmp/system-prompt.txt',
    cwd: '/tmp/worktree',
    model: 'test-model',
    maxTurns: 4,
    role: 'implementer',
    safetyPaths: ['docs/design/v2.md'],
    rolePrompt: 'ROLE',
    ...overrides,
  };
}

function assertBuildError(fn, pattern) {
  assert.throws(fn, (err) => {
    assert.ok(err instanceof Error);
    assert.equal(err instanceof TypeError, false);
    assert.match(err.message, pattern);
    return true;
  });
}

test('HARNESS_ROWS defines grok, codex, claude-code, and pi', () => {
  assert.equal(Object.getPrototypeOf(HARNESS_ROWS), null);
  assert.equal(Object.isFrozen(HARNESS_ROWS), true);
  assert.equal(HARNESS_ROWS.toString, undefined);
  assert.equal(HARNESS_ROWS.constructor, undefined);
  assert.equal(Object.hasOwn(HARNESS_ROWS, 'toString'), false);
  assert.throws(() => {
    HARNESS_ROWS.extra = { command: 'nope', buildArgs: () => [] };
  }, TypeError);

  for (const id of HARNESS_IDS) {
    assert.ok(Object.hasOwn(HARNESS_ROWS, id), `missing harness row: ${id}`);
    assert.equal(Object.isFrozen(HARNESS_ROWS[id]), true);
    assert.equal(typeof HARNESS_ROWS[id].command, 'string');
    assert.equal(typeof HARNESS_ROWS[id].buildArgs, 'function');
    assert.throws(() => {
      HARNESS_ROWS[id].command = 'mutated';
    }, TypeError);
    assert.throws(() => {
      HARNESS_ROWS[id].buildArgs = () => [];
    }, TypeError);
  }
});

test('harness rows preserve valid argv for writer, fixer, and reviewer', () => {
  const input = validBuildInput();
  assert.deepEqual(HARNESS_ROWS.grok.buildArgs(input), [
    '--prompt-file', '/tmp/prompt.txt',
    '--system-prompt-file', '/tmp/system-prompt.txt',
    '--cwd', '/tmp/worktree',
    '--output-format', 'json',
    '-m', 'test-model',
    '--max-turns', '4',
    '--no-memory',
    '--permission-mode', 'bypassPermissions',
    '--deny', 'docs/design/v2.md',
  ]);
  assert.deepEqual(HARNESS_ROWS.grok.buildArgs(validBuildInput({ role: 'fixer', safetyPaths: [] })), [
    '--prompt-file', '/tmp/prompt.txt',
    '--system-prompt-file', '/tmp/system-prompt.txt',
    '--cwd', '/tmp/worktree',
    '--output-format', 'json',
    '-m', 'test-model',
    '--max-turns', '4',
    '--no-memory',
    '--permission-mode', 'bypassPermissions',
  ]);
  assert.deepEqual(HARNESS_ROWS.grok.buildArgs(validBuildInput({
    role: 'reviewer',
    safetyPaths: null,
  })), [
    '--prompt-file', '/tmp/prompt.txt',
    '--system-prompt-file', '/tmp/system-prompt.txt',
    '--cwd', '/tmp/worktree',
    '--output-format', 'json',
    '-m', 'test-model',
    '--max-turns', '4',
    '--no-memory',
    '--permission-mode', 'auto',
    '--sandbox', 'enabled',
  ]);

  assert.deepEqual(HARNESS_ROWS.codex.buildArgs(input), [
    'exec', '--json', '-m', 'test-model', '-C', '/tmp/worktree', '-s', 'workspace-write',
    '--', 'ROLE\n\nIssue prompt body',
  ]);
  assert.deepEqual(HARNESS_ROWS.codex.buildArgs(validBuildInput({ role: 'reviewer', rolePrompt: '' })), [
    'exec', '--json', '-m', 'test-model', '-C', '/tmp/worktree', '-s', 'read-only',
    '--', '\n\nIssue prompt body',
  ]);

  assert.deepEqual(HARNESS_ROWS['claude-code'].buildArgs(input), [
    '-p', 'Issue prompt body',
    '--append-system-prompt', 'ROLE',
    '--output-format', 'json',
    '--model', 'test-model',
    '--max-turns', '4',
    '--permission-mode', 'bypassPermissions',
  ]);
  assert.deepEqual(HARNESS_ROWS['claude-code'].buildArgs(validBuildInput({ role: 'fixer' })), [
    '-p', 'Issue prompt body',
    '--append-system-prompt', 'ROLE',
    '--output-format', 'json',
    '--model', 'test-model',
    '--max-turns', '4',
    '--permission-mode', 'bypassPermissions',
  ]);
  assert.deepEqual(HARNESS_ROWS['claude-code'].buildArgs(validBuildInput({ role: 'reviewer' })), [
    '-p', 'Issue prompt body',
    '--append-system-prompt', 'ROLE',
    '--output-format', 'json',
    '--model', 'test-model',
    '--max-turns', '4',
    '--permission-mode', 'plan',
  ]);

  assert.deepEqual(HARNESS_ROWS.pi.buildArgs(input), [
    '--no-session', '--model', 'test-model', '-p', 'ROLE\n\nIssue prompt body',
  ]);
});

test('buildArgs rejects non-object inputs without TypeError', () => {
  for (const id of HARNESS_IDS) {
    for (const input of [null, undefined, 'bad', 1, true, Symbol('role'), ['implementer']]) {
      assertBuildError(() => HARNESS_ROWS[id].buildArgs(input), /buildArgs requires an object input/);
    }
  }
});

test('permission-bearing rows reject invalid roles instead of escalating', () => {
  const inherited = Object.create({ role: 'implementer' });
  Object.assign(inherited, validBuildInput());
  delete inherited.role;

  for (const id of ['grok', 'codex', 'claude-code']) {
    for (const role of ['', '   ', 'admin', 'Implementer', 'reviewer ', null, undefined, 1, Symbol('reviewer'), true]) {
      assertBuildError(
        () => HARNESS_ROWS[id].buildArgs(validBuildInput({ role })),
        /buildArgs requires role to be implementer, reviewer, or fixer/,
      );
    }
    assertBuildError(
      () => HARNESS_ROWS[id].buildArgs(inherited),
      /buildArgs requires role to be implementer, reviewer, or fixer/,
    );
  }
});

test('buildArgs rejects malformed model, paths, prompts, maxTurns, and safetyPaths', () => {
  const badModels = ['', '   ', 'gpt\0', 'gpt\r', 'gpt\n', null, undefined, 1, Symbol('model'), Object.create(null)];
  for (const id of HARNESS_IDS) {
    for (const model of badModels) {
      assertBuildError(
        () => HARNESS_ROWS[id].buildArgs(validBuildInput({ model })),
        /buildArgs requires a non-empty model without NUL or line breaks/,
      );
    }
  }

  for (const id of ['grok', 'codex']) {
    for (const cwd of ['', '  ', '/tmp\0', null, undefined, 1, Symbol('cwd')]) {
      assertBuildError(
        () => HARNESS_ROWS[id].buildArgs(validBuildInput({ cwd })),
        /buildArgs requires a non-empty cwd without NUL bytes/,
      );
    }
  }

  for (const field of ['promptFile', 'systemPromptFile']) {
    for (const value of ['', ' \t ', '/tmp/prompt\0.txt', null, undefined, 2, Symbol(field)]) {
      assertBuildError(
        () => HARNESS_ROWS.grok.buildArgs(validBuildInput({ [field]: value })),
        new RegExp(`buildArgs requires a non-empty ${field} without NUL bytes`),
      );
    }
  }

  for (const id of ['codex', 'claude-code', 'pi']) {
    for (const prompt of ['', '  ', 'bad\0prompt', null, undefined, Symbol('prompt'), Object.create(null)]) {
      assertBuildError(
        () => HARNESS_ROWS[id].buildArgs(validBuildInput({ prompt })),
        /buildArgs requires a non-empty prompt without NUL bytes/,
      );
    }
    for (const rolePrompt of [null, undefined, 1, Symbol('role'), Object.create(null), 'role\0']) {
      assertBuildError(
        () => HARNESS_ROWS[id].buildArgs(validBuildInput({ rolePrompt })),
        /buildArgs requires rolePrompt to be a string without NUL bytes/,
      );
    }
    const kept = HARNESS_ROWS[id].buildArgs(validBuildInput({ prompt: '  keep  ', rolePrompt: 'line\nrole' }));
    assert.ok(kept.some((arg) => arg.includes('  keep  ')));
    assert.ok(kept.some((arg) => arg.includes('line\nrole')));
  }

  for (const id of ['grok', 'claude-code']) {
    for (const maxTurns of [0, -1, 1.5, NaN, Infinity, -Infinity, Number.MAX_SAFE_INTEGER + 1, '4', null, undefined, Symbol('turns'), true]) {
      assertBuildError(
        () => HARNESS_ROWS[id].buildArgs(validBuildInput({ maxTurns })),
        /buildArgs requires a positive safe integer maxTurns/,
      );
    }
  }
  assert.equal(HARNESS_ROWS.grok.buildArgs(validBuildInput({ maxTurns: 1 })).includes('1'), true);
  assert.equal(HARNESS_ROWS['claude-code'].buildArgs(validBuildInput({ maxTurns: Number.MAX_SAFE_INTEGER })).includes(String(Number.MAX_SAFE_INTEGER)), true);

  for (const safetyPaths of [null, undefined, 'docs/design/v2.md', { 0: 'docs/design/v2.md' }, 1, Symbol('paths'), [''], ['   '], ['docs\0'], [1], ['docs/design/v2.md', null]]) {
    assertBuildError(
      () => HARNESS_ROWS.grok.buildArgs(validBuildInput({ role: 'implementer', safetyPaths })),
      /buildArgs requires safetyPaths to be an array of non-empty strings without NUL bytes/,
    );
    assertBuildError(
      () => HARNESS_ROWS.grok.buildArgs(validBuildInput({ role: 'fixer', safetyPaths })),
      /buildArgs requires safetyPaths to be an array of non-empty strings without NUL bytes/,
    );
  }
});

test('codex row builds exec argv for writer and reviewer', async () => {
  const worktree = await makeWorktree();
  const captured = [];
  const spawn = mockSpawn(async (ctx) => {
    captured.push(ctx);
    ctx.emitStdout(JSON.stringify(validResult()));
    return { code: 0 };
  });
  const adapter = createAdapter({
    settings: makeSettings('codex', 'gpt-5.4'),
    native: { run: async () => validResult() },
    spawn,
  });

  await adapter.run(defaultRequest(worktree, { role: 'implementer', write: true }));
  await adapter.run(defaultRequest(worktree, { role: 'reviewer', write: false }));

  assert.equal(captured[0].command, 'codex');
  assert.deepEqual(captured[0].args.slice(0, 8), [
    'exec', '--json', '-m', 'gpt-5.4', '-C', worktree, '-s', 'workspace-write',
  ]);
  assert.equal(captured[0].args[8], '--');
  assert.match(captured[0].args[9], /Issue prompt body/);
  assert.ok(captured[0].args[9].startsWith(ROLE_PROMPTS.implementer));

  assert.equal(captured[1].command, 'codex');
  assert.deepEqual(captured[1].args.slice(0, 8), [
    'exec', '--json', '-m', 'gpt-5.4', '-C', worktree, '-s', 'read-only',
  ]);
});

test('claude-code row builds claude argv for writer and reviewer', async () => {
  const worktree = await makeWorktree();
  const captured = [];
  const spawn = mockSpawn(async (ctx) => {
    captured.push(ctx);
    ctx.emitStdout(JSON.stringify(validResult()));
    return { code: 0 };
  });
  const adapter = createAdapter({
    settings: makeSettings('claude-code', 'claude-sonnet'),
    native: { run: async () => validResult() },
    spawn,
  });

  await adapter.run(defaultRequest(worktree, { role: 'implementer', write: true }));
  await adapter.run(defaultRequest(worktree, { role: 'reviewer', write: false }));

  assert.equal(captured[0].command, 'claude');
  assert.deepEqual(captured[0].args, [
    '-p', 'Issue prompt body',
    '--append-system-prompt', ROLE_PROMPTS.implementer,
    '--output-format', 'json',
    '--model', 'claude-sonnet',
    '--max-turns', '4',
    '--permission-mode', 'bypassPermissions',
  ]);

  assert.equal(captured[1].command, 'claude');
  assert.deepEqual(captured[1].args, [
    '-p', 'Issue prompt body',
    '--append-system-prompt', ROLE_PROMPTS.reviewer,
    '--output-format', 'json',
    '--model', 'claude-sonnet',
    '--max-turns', '4',
    '--permission-mode', 'plan',
  ]);
});

test('pi row builds pi argv', async () => {
  const worktree = await makeWorktree();
  let captured;
  const spawn = mockSpawn(async (ctx) => {
    captured = ctx;
    ctx.emitStdout(JSON.stringify(validResult()));
    return { code: 0 };
  });
  const adapter = createAdapter({
    settings: makeSettings('pi', 'pi-model'),
    native: { run: async () => validResult() },
    spawn,
  });

  const result = await adapter.run(defaultRequest(worktree));
  assert.equal(result.status, 'ok');
  assert.equal(captured.command, 'pi');
  assert.deepEqual(captured.args.slice(0, 4), [
    '--no-session', '--model', 'pi-model', '-p',
  ]);
  assert.ok(captured.args[4].startsWith(ROLE_PROMPTS.implementer));
  assert.match(captured.args[4], /Issue prompt body/);
});

test('an id with no row throws', async () => {
  const worktree = await makeWorktree();
  const settings = makeSettings('no-such-harness', 'some-model');
  assert.throws(
    () => assertDispatchTarget(settings, 'implementer'),
    /unsupported harness: no-such-harness/,
  );
  const adapter = createAdapter({
    settings,
    native: { run: async () => validResult() },
    spawn: mockSpawn(async () => ({ code: 0 })),
  });
  await assert.rejects(
    () => adapter.run(defaultRequest(worktree)),
    /unsupported harness: no-such-harness/,
  );
});

test('grok argv from D2 is unchanged', async () => {
  const worktree = await makeWorktree();
  const captured = [];
  const spawn = mockSpawn(async (ctx) => {
    captured.push(ctx);
    ctx.emitStdout(JSON.stringify(validResult()));
    return { code: 0 };
  });
  const adapter = createAdapter({
    settings: makeSettings('grok', 'composer-2.5'),
    native: { run: async () => validResult() },
    spawn,
    grokCommand: 'grok',
  });

  await adapter.run(defaultRequest(worktree, { role: 'implementer', write: true }));
  await adapter.run(defaultRequest(worktree, { role: 'reviewer', write: false }));

  const writerArgs = captured[0].args;
  assert.equal(captured[0].command, 'grok');
  assert.equal(writerArgs[0], '--prompt-file');
  assert.equal(writerArgs[2], '--system-prompt-file');
  assert.deepEqual(writerArgs.slice(4), [
    '--cwd', worktree,
    '--output-format', 'json',
    '-m', 'composer-2.5',
    '--max-turns', '4',
    '--no-memory',
    '--permission-mode', 'bypassPermissions',
    '--deny', 'docs/design/v2.md',
  ]);

  const reviewerArgs = captured[1].args;
  assert.equal(captured[1].command, 'grok');
  assert.deepEqual(reviewerArgs.slice(4), [
    '--cwd', worktree,
    '--output-format', 'json',
    '-m', 'composer-2.5',
    '--max-turns', '4',
    '--no-memory',
    '--permission-mode', 'auto',
    '--sandbox', 'enabled',
  ]);
});
