import test from 'node:test';
import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';

import { redactHome } from '../../runtime/cli/project.ts';
import {
  REPL_HOOKS,
  formatAppliedAction,
  formatThrown,
  runSupervisorRepl,
  writeActionNotes,
} from '../../runtime/cli/chat-repl.ts';

function createStreams() {
  const stdin = new PassThrough();
  stdin.isTTY = true;
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  let out = '';
  let err = '';
  stdout.on('data', (chunk) => { out += chunk.toString('utf8'); });
  stderr.on('data', (chunk) => { err += chunk.toString('utf8'); });
  return {
    stdin,
    stdout,
    stderr,
    getOut: () => out,
    getErr: () => err,
    destroy() {
      stdin.destroy();
      stdout.destroy();
      stderr.destroy();
    },
  };
}

function baseOpts(io, extra = {}) {
  return {
    home: '/tmp/solosteward-repl-home',
    cwd: '/tmp',
    env: {},
    stdin: io.stdin,
    stdout: io.stdout,
    stderr: io.stderr,
    isTTY: true,
    spawnFn: () => { throw new Error('unexpected spawn'); },
    prompt: '',
    outbox: { enqueue() {} },
    ...extra,
  };
}

function contextHook() {
  return async () => ({
    runner: {
      async startOrResume() {
        return {
          session: { sessionId: 'sess-1', status: 'idle', turnCount: 0, harness: 'agy', model: 'm' },
          resumed: false,
        };
      },
    },
    binding: { adapter: { name: 'mock' }, model: 'm', worktree: '/tmp' },
    harness: 'agy',
    model: 'm',
  });
}

test('runSupervisorRepl rejects malformed options without a TypeError', async () => {
  const io = createStreams();
  try {
    for (const bad of [null, undefined, 'opts', 1, true, [], () => {}]) {
      await assert.rejects(() => runSupervisorRepl('supervisor', bad), (err) => {
        assert.equal(err instanceof Error, true);
        assert.equal(err instanceof TypeError, false);
        assert.match(err.message, /plain object/);
        return true;
      });
    }
    const code = await runSupervisorRepl('supervisor', {
      stderr: io.stderr,
      stdout: { write() {} },
      home: '/tmp/home',
    });
    assert.equal(code, 2);
    assert.match(io.getErr(), /stdin must be a readable stream/);

    const missingStdout = createStreams();
    const stdoutCode = await runSupervisorRepl('supervisor', {
      stdin: missingStdout.stdin,
      stderr: missingStdout.stderr,
      stdout: { write: 'nope' },
      home: '/tmp/home',
    });
    assert.equal(stdoutCode, 2);
    assert.match(missingStdout.getErr(), /stdout must be a writable stream/);
    missingStdout.destroy();

    const badStderr = { stdin: io.stdin, stdout: io.stdout, home: '/tmp/home' };
    await assert.rejects(() => runSupervisorRepl('supervisor', badStderr), /stderr must be a writable stream/);
  } finally {
    io.destroy();
  }
});

test('runSupervisorRepl rejects blank or NUL homes and unsafe commands', async () => {
  const io = createStreams();
  try {
    for (const home of ['', '   ', '\0', ' /tmp/\0 ']) {
      const code = await runSupervisorRepl('supervisor', baseOpts(io, { home }));
      assert.equal(code, 2, `home ${JSON.stringify(home)}`);
      assert.match(io.getErr(), /home must be a non-blank string without NUL bytes/);
    }
    for (const cmd of ['', '   ', '\0supervisor', 'supervisor\n', 1, null, Symbol('cmd')]) {
      const code = await runSupervisorRepl(cmd, baseOpts(io));
      assert.equal(code, 2, `cmd ${String(cmd)}`);
      assert.match(io.getErr(), /command must be a non-empty string without NUL or control characters/);
    }
    assert.doesNotMatch(io.getOut(), /Available supervisors/);
  } finally {
    io.destroy();
  }
});

test('explicit supervisor ignores blank and non-strings, trims padding, and rejects control characters', async () => {
  const listed = [
    { name: 'alpha', projects: ['acme__alpha'], session: null },
    { name: 'beta', projects: ['acme__beta'], session: null },
  ];
  const run = async (explicit, lines) => {
    const io = createStreams();
    io.stdin.end(`${lines}\n`);
    const code = await runSupervisorRepl('supervisor', {
      ...baseOpts(io),
      [REPL_HOOKS]: { listSupervisors: async () => listed },
    }, explicit);
    const out = io.getOut();
    const err = io.getErr();
    io.destroy();
    return { code, out, err };
  };

  for (const explicit of ['', '   ', 1, Symbol('sup'), Object.create(null), false]) {
    const result = await run(explicit, 'n');
    assert.equal(result.code, 0, result.err);
    assert.match(result.out, /Select supervisor \[1-2 or name\]/);
    assert.doesNotMatch(result.out, /Confirm supervisor "/);
  }

  const padded = await run('  beta  ', 'n');
  assert.equal(padded.code, 0, padded.err);
  assert.match(padded.out, /Confirm supervisor "beta"\? \[Y\/n\]/);
  assert.doesNotMatch(padded.out, /Confirm supervisor "  beta  "/);

  for (const explicit of ['beta\0', 'beta\n', '\tbeta', 'be\u0007ta']) {
    const io = createStreams();
    let listedCalls = 0;
    const code = await runSupervisorRepl('supervisor', {
      ...baseOpts(io),
      [REPL_HOOKS]: { listSupervisors: async () => { listedCalls += 1; return listed; } },
    }, explicit);
    assert.equal(code, 2);
    assert.match(io.getErr(), /supervisor name must not contain NUL or control characters/);
    assert.equal(listedCalls, 0);
    assert.doesNotMatch(io.getOut(), /Available supervisors/);
    io.destroy();
  }
});

test('already-aborted and methodless abort signals return without listing or throwing', async () => {
  const io = createStreams();
  try {
    let listedCalls = 0;
    const hooks = {
      listSupervisors: async () => {
        listedCalls += 1;
        return [{ name: 'default', projects: [], session: null }];
      },
    };
    const aborted = await runSupervisorRepl('supervisor', {
      ...baseOpts(io),
      abortSignal: AbortSignal.abort(),
      [REPL_HOOKS]: hooks,
    });
    assert.equal(aborted, 0);
    assert.equal(listedCalls, 0);
    assert.equal(io.getOut(), '');

    const plainAborted = await runSupervisorRepl('supervisor', {
      ...baseOpts(io),
      abortSignal: { aborted: true },
      [REPL_HOOKS]: hooks,
    });
    assert.equal(plainAborted, 0);
    assert.equal(listedCalls, 0);

    io.stdin.end('y\n/exit\n');
    const plainLive = await runSupervisorRepl('supervisor', {
      ...baseOpts(io),
      abortSignal: { aborted: false },
      [REPL_HOOKS]: {
        listSupervisors: async () => [{ name: 'default', projects: [], session: null }],
        createContext: contextHook(),
      },
    });
    assert.equal(plainLive, 0, io.getErr());
    assert.match(io.getOut(), /Confirm supervisor "default"/);
    assert.match(io.getOut(), /supervisor session \(default\)/);
  } finally {
    io.destroy();
  }
});

test('numeric selection stays inside 1..length and an empty list does not prompt forever', async () => {
  const io = createStreams();
  try {
    io.stdin.end(['0', '3', '9007199254740993', '01', 'n'].join('\n') + '\n');
    const code = await runSupervisorRepl('supervisor', {
      ...baseOpts(io),
      [REPL_HOOKS]: {
        listSupervisors: async () => [
          { name: 'alpha', projects: [], session: null },
          { name: 'beta', projects: [], session: null },
        ],
      },
    });
    assert.equal(code, 0, io.getErr());
    const out = io.getOut();
    assert.match(out, /Invalid supervisor selection "0"/);
    assert.match(out, /Invalid supervisor selection "3"/);
    assert.match(out, /Invalid supervisor selection "9007199254740993"/);
    assert.match(out, /Confirm supervisor "alpha"\? \[Y\/n\]/);
    assert.doesNotMatch(out, /Confirm supervisor "beta"/);
  } finally {
    io.destroy();
  }

  const hanging = createStreams();
  hanging.stdin.write('1\nnope\n');
  const result = await Promise.race([
    runSupervisorRepl('supervisor', {
      ...baseOpts(hanging),
      [REPL_HOOKS]: { listSupervisors: async () => [] },
    }),
    new Promise((resolve) => setTimeout(() => resolve('hung'), 400)),
  ]);
  assert.equal(result, 1);
  assert.match(hanging.getErr(), /no supervisors available/);
  assert.doesNotMatch(hanging.getOut(), /Select supervisor \[/);
  hanging.destroy();
});

test('redactHome and /status skip empty and filesystem-root homes', async () => {
  const raw = 'STATUS_MARKER/var/tmp C:\\share\\lane\n';
  assert.equal(redactHome(raw, ''), raw);
  assert.equal(redactHome(raw, '/'), raw);
  assert.equal(redactHome(raw, '\\'), raw);
  assert.equal(redactHome('see /Users/me/proj', '/Users/me'), 'see ~/proj');
  assert.equal(redactHome(123, '/Users/me'), '');

  const runStatus = async (home) => {
    const io = createStreams();
    io.stdin.end('y\n/status\n/exit\n');
    const code = await runSupervisorRepl('supervisor', {
      ...baseOpts(io, { home }),
      [REPL_HOOKS]: {
        listSupervisors: async () => [{ name: 'default', projects: [], session: null }],
        createContext: contextHook(),
        formatStatus: async () => raw,
      },
    });
    const out = io.getOut();
    io.destroy();
    assert.equal(code, 0, io.getErr());
    assert.match(out, /STATUS_MARKER\/var\/tmp/);
    assert.match(out, /C:\\share\\lane/);
    assert.equal(out.includes(redactHome(raw, home)), true);
    return out;
  };

  const rooted = await runStatus('/');
  assert.doesNotMatch(rooted, /STATUS_MARKER~var~tmp/);
  const windowsRoot = await runStatus('\\');
  assert.match(windowsRoot, /C:\\share\\lane/);
  const normal = await runStatus('/Users/me');
  assert.match(normal, /see ~\/proj|STATUS_MARKER\/var\/tmp/);
  assert.match(normal, /STATUS_MARKER\/var\/tmp/);
  assert.equal(normal.includes('STATUS_MARKER~'), false);
});

test('/status redacts a normal home and leaves unrelated separators intact', async () => {
  const io = createStreams();
  try {
    const raw = 'checkout /Users/me/src status / still \\ here\n';
    io.stdin.end('y\n/status\n/exit\n');
    const code = await runSupervisorRepl('  supervisor  ', {
      ...baseOpts(io, { home: '/Users/me' }),
      [REPL_HOOKS]: {
        listSupervisors: async () => [{ name: 'default', projects: [], session: null }],
        createContext: contextHook(),
        formatStatus: async () => raw,
        talk: async () => { throw new Error('should not talk'); },
      },
    });
    assert.equal(code, 0, io.getErr());
    assert.match(io.getOut(), /checkout ~\/src status \/ still \\ here/);
  } finally {
    io.destroy();
  }
});

test('action notes and talk() results tolerate malformed arrays, entries, and wakes', async () => {
  assert.equal(formatAppliedAction(null), 'applied unknown action');
  assert.equal(formatAppliedAction('split'), 'applied unknown action');
  assert.equal(
    formatAppliedAction({ type: 'split', issue: 9, children: 'nope' }),
    'applied split #9 (0 children)',
  );
  assert.equal(
    formatAppliedAction({ type: 'split', issue: 7, children: [{}, {}] }),
    'applied split #7 (2 children)',
  );
  assert.equal(
    formatAppliedAction({ type: 'block', issue: 2, by: Object.create(null) }),
    'applied block #2 by unknown',
  );
  assert.equal(formatAppliedAction({ type: 'create', title: 'Add health check' }), 'applied create Add health check');

  const notes = [];
  writeActionNotes(
    { write: (line) => notes.push(line) },
    [null, { type: 'promote', issue: 11 }, { type: 'create', title: 'Add health check' }],
    [null, 'skip', { type: 'promote', issue: 11, reason: 'blocked' }],
  );
  assert.deepEqual(notes, [
    'applied unknown action\n',
    'skipped promote #11: blocked\n',
    'applied create Add health check\n',
  ]);
  const ignored = [];
  writeActionNotes({ write: (line) => ignored.push(line) }, null, 'nope');
  writeActionNotes({ write: (line) => ignored.push(line) }, { length: 1 }, Object.create(null));
  assert.deepEqual(ignored, []);

  const io = createStreams();
  const replies = [
    null,
    { text: 1, actions: { length: 2 }, wake: null },
    {
      text: 'hello',
      actions: [
        null,
        { type: 'split', issue: 9, children: Object.create(null) },
        { type: 'block', issue: 2, by: Object.create(null) },
        { type: 'create', title: 'Add health check' },
      ],
      wake: { skippedActions: null },
    },
  ];
  try {
    io.stdin.end(['y', 'one', 'two', 'three', '/exit'].join('\n') + '\n');
    const code = await runSupervisorRepl('supervisor', {
      ...baseOpts(io),
      [REPL_HOOKS]: {
        listSupervisors: async () => [{ name: 'default', projects: [], session: null }],
        createContext: contextHook(),
        talk: async () => replies.shift(),
      },
    });
    assert.equal(code, 0, io.getErr());
    assert.match(io.getErr(), /malformed supervisor reply/);
    const out = io.getOut();
    assert.match(out, /hello\n/);
    assert.match(out, /applied unknown action/);
    assert.match(out, /applied split #9 \(0 children\)/);
    assert.match(out, /applied block #2 by unknown/);
    assert.match(out, /applied create Add health check/);
    assert.doesNotMatch(out, /applied split #9 \(undefined/);
  } finally {
    io.destroy();
  }
});

test('REPL catch formats Symbol and null-prototype throws without a secondary TypeError', async () => {
  assert.equal(formatThrown(Symbol('boom')), 'Symbol(boom)');
  assert.equal(formatThrown(Object.create(null)), '[object Object]');
  assert.equal(formatThrown(new Error('plain failure')), 'plain failure');

  const io = createStreams();
  const thrown = [Symbol('boom'), Object.create(null), new Error('plain failure')];
  try {
    io.stdin.end(['y', 'one', 'two', 'three', '/exit'].join('\n') + '\n');
    const code = await runSupervisorRepl('  supervisor  ', {
      ...baseOpts(io),
      [REPL_HOOKS]: {
        listSupervisors: async () => [{ name: 'default', projects: [], session: null }],
        createContext: contextHook(),
        talk: async () => { throw thrown.shift(); },
      },
    });
    assert.equal(code, 0, io.getErr());
    const err = io.getErr();
    assert.match(err, /solosteward supervisor: Symbol\(boom\)/);
    assert.match(err, /solosteward supervisor: \[object Object\]/);
    assert.match(err, /solosteward supervisor: plain failure/);
    assert.doesNotMatch(err, /solosteward {2}supervisor/);
  } finally {
    io.destroy();
  }
});
