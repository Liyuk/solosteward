import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';

import { main } from '../../runtime/cli.ts';
import { createHarness, parseSessionStdout } from '../../runtime/harness.ts';
import {
  formatProjectConfig,
  loadGlobalConfig,
  loadProjectConfig,
  projectConfigFromSettings,
  resolveSupervisorRole,
} from '../../runtime/project-config.ts';
import {
  clearSupervisorSession,
  loadSupervisorSession,
  saveSupervisorSession,
  supervisorConfigPath,
  supervisorSessionPath,
} from '../../runtime/registry.ts';
import {
  acquireTurnLock,
  createSupervisorSessionRunner,
  resetSupervisorSession,
  runSupervisorTurn,
  turnLockDir,
} from '../../runtime/supervisor-session.ts';

function fakeSpawn(script) {
  const calls = [];
  const spawn = (command, args, options = {}) => {
    const call = { command, args, options };
    calls.push(call);
    const answer = script(call, calls.length);
    const handle = {
      stdout: { on(event, fn) { if (event === 'data') handle.onOut = fn; } },
      stderr: { on(event, fn) { if (event === 'data') handle.onErr = fn; } },
      on(event, fn) { if (event === 'close') handle.onClose = fn; },
      kill() {},
    };
    const emit = () => {
      if (answer.stderr) handle.onErr?.(Buffer.from(answer.stderr));
      if (answer.stdout) handle.onOut?.(Buffer.from(answer.stdout));
      handle.onClose?.(answer.code ?? 0, null);
    };
    if (answer.delayMs) setTimeout(emit, answer.delayMs);
    else queueMicrotask(emit);
    return handle;
  };
  spawn.calls = calls;
  return spawn;
}

test('registry persists, loads, and clears supervisor session under dataRoot(home)', async () => {
  const home = mkdtempSync(join(tmpdir(), 'rt-sup-reg-'));
  try {
    assert.equal(await loadSupervisorSession(home), null);

    const session = {
      sessionId: 'sess-123',
      lastTurnAt: '2026-12-08T10:00:00.000Z',
      status: 'idle',
      createdAt: '2026-12-08T09:55:00.000Z',
      turnCount: 2,
      harness: 'agy',
      model: 'gemini-test',
      lastError: null,
    };
    await saveSupervisorSession(home, session);

    const raw = JSON.parse(readFileSync(supervisorSessionPath(home), 'utf8'));
    assert.equal(raw.sessionId, 'sess-123');
    assert.equal(raw.status, 'idle');
    assert.equal(raw.lastTurnAt, '2026-12-08T10:00:00.000Z');

    const loaded = await loadSupervisorSession(home);
    assert.deepEqual(loaded, session);

    writeFileSync(supervisorSessionPath(home), '{not-valid-json');
    assert.equal(await loadSupervisorSession(home), null);

    writeFileSync(supervisorSessionPath(home), JSON.stringify({ sessionId: 'x', status: 'bogus' }));
    assert.equal(await loadSupervisorSession(home), null);

    await saveSupervisorSession(home, session);
    await clearSupervisorSession(home);
    assert.equal(await loadSupervisorSession(home), null);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('agyAdapter.runSession sends natural-language turns and passes --conversation only when resuming', async () => {
  const spawn = fakeSpawn((_call, index) => {
    if (index === 1) {
      return {
        code: 0,
        stdout: JSON.stringify({
          status: 'SUCCESS',
          conversation_id: 'agy-conv-1',
          response: 'First supervisor reply',
          usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 },
        }),
      };
    }
    return {
      code: 0,
      stdout: JSON.stringify({
        status: 'SUCCESS',
        conversation_id: 'agy-conv-1',
        response: 'Resumed supervisor reply',
        usage: { input_tokens: 8, output_tokens: 4, total_tokens: 12 },
      }),
    };
  });

  const adapter = createHarness({
    role: { harness: 'agy', model: 'demo-model', effort: 'medium' },
    spawn,
  });

  const first = await adapter.runSession({
    sessionId: 'local-1',
    resume: false,
    prompt: 'Check lane status',
    worktree: tmpdir(),
    write: false,
    model: 'demo-model',
    timeoutSec: 30,
  });
  assert.equal(first.ok, true);
  assert.equal(first.sessionId, 'agy-conv-1');
  assert.equal(first.text, 'First supervisor reply');
  assert.equal(first.tokens.total, 15);
  assert.equal(spawn.calls[0].args.includes('--conversation'), false);
  assert.equal(spawn.calls[0].args.includes('--json-schema'), false);
  assert.equal(spawn.calls[0].args.includes('--mode'), true);

  const second = await adapter.runSession({
    sessionId: 'agy-conv-1',
    resume: true,
    prompt: 'Follow up on #42',
    worktree: tmpdir(),
    write: true,
    model: 'demo-model',
    timeoutSec: 30,
  });
  assert.equal(second.ok, true);
  assert.equal(second.text, 'Resumed supervisor reply');
  const convIdx = spawn.calls[1].args.indexOf('--conversation');
  assert.notEqual(convIdx, -1);
  assert.equal(spawn.calls[1].args[convIdx + 1], 'agy-conv-1');
  assert.equal(spawn.calls[1].args.includes('--mode'), false);

  // One-shot lane worker call remains unchanged and uses --json-schema without --conversation.
  spawn.calls.length = 0;
  const workerSpawn = fakeSpawn(() => ({
    code: 0,
    stdout: JSON.stringify({
      status: 'SUCCESS',
      structured_output: {
        runId: 'r1',
        status: 'ok',
        verdict: 'pass',
        head: null,
        artifacts: [],
        evidence: [],
        usage: { input: 1, output: 1, parseOk: true },
      },
    }),
  }));
  const workerAdapter = createHarness({
    role: { harness: 'agy', model: 'demo-model', effort: 'medium' },
    spawn: workerSpawn,
  });
  const workerOutcome = await workerAdapter.run({
    role: 'implementer',
    prompt: 'Implement #42',
    worktree: tmpdir(),
    write: true,
    model: 'demo-model',
    timeoutSec: 30,
  });
  assert.equal(workerOutcome.result.status, 'ok');
  assert.equal(workerSpawn.calls[0].args.includes('--json-schema'), true);
  assert.equal(workerSpawn.calls[0].args.includes('--conversation'), false);
});

test('commandAdapter.runSession passes session placeholders and supports plain-text replies', async () => {
  const spawn = fakeSpawn((call) => {
    assert.equal(call.options.env.SOLOSTEWARD_SESSION_ID, 'cmd-sess-9');
    assert.equal(call.options.env.SOLOSTEWARD_RESUME, '1');
    assert.equal(call.options.env.SOLOSTEWARD_PROMPT, 'Summarize status');
    assert.equal(call.options.env.SOLOSTEWARD_PROMPT.includes('RoleResult'), false);
    assert.deepEqual(call.args, ['--session', 'cmd-sess-9', '--resume', '1']);
    return { code: 0, stdout: 'All lanes idle.\n' };
  });

  const adapter = createHarness({
    role: {
      harness: 'command',
      model: 'custom-model',
      command: 'my-agent --session {sessionId} --resume {resume}',
    },
    spawn,
  });

  const outcome = await adapter.runSession({
    sessionId: 'cmd-sess-9',
    resume: true,
    prompt: 'Summarize status',
    worktree: tmpdir(),
    write: false,
    model: 'custom-model',
    timeoutSec: 30,
  });
  assert.equal(outcome.ok, true);
  assert.equal(outcome.sessionId, 'cmd-sess-9');
  assert.equal(outcome.text, 'All lanes idle.');
});

test('supervisor session persists across simulated restarts and resumes the same sessionId', async () => {
  const home = mkdtempSync(join(tmpdir(), 'rt-sup-runner-'));
  let clock = Date.parse('2026-12-08T10:00:00.000Z');
  const spawn = fakeSpawn((call, index) => ({
    code: 0,
    stdout: JSON.stringify({
      status: 'SUCCESS',
      conversation_id: index === 1 ? 'persisted-conv-77' : call.args[call.args.indexOf('--conversation') + 1],
      response: `Reply #${index}`,
      usage: { input_tokens: 3, output_tokens: 2, total_tokens: 5 },
    }),
  }));

  try {
    const adapter1 = createHarness({ role: { harness: 'agy', model: 'm1', effort: 'medium' }, spawn });
    const runner1 = createSupervisorSessionRunner({
      home,
      adapter: adapter1,
      worktree: tmpdir(),
      model: 'm1',
      now: () => clock,
      newId: () => 'seed-id-1',
    });

    const turn1 = await runner1.sendTurn('Start supervising');
    assert.equal(turn1.resumed, false);
    assert.equal(turn1.outcome.ok, true);
    assert.equal(turn1.outcome.text, 'Reply #1');
    assert.equal(turn1.session.sessionId, 'persisted-conv-77');
    assert.equal(turn1.session.status, 'idle');
    assert.equal(turn1.session.turnCount, 1);
    assert.equal(turn1.session.lastTurnAt, '2026-12-08T10:00:00.000Z');
    assert.equal(spawn.calls[0].args.includes('--conversation'), false);

    // Simulate process restart with a brand-new runner and adapter.
    clock += 60_000;
    const adapter2 = createHarness({ role: { harness: 'agy', model: 'm1', effort: 'medium' }, spawn });
    const turn2 = await runSupervisorTurn({
      home,
      adapter: adapter2,
      worktree: tmpdir(),
      model: 'm1',
      prompt: 'Check open PRs',
      now: () => clock,
      newId: () => 'should-not-be-used',
    });

    assert.equal(turn2.resumed, true);
    assert.equal(turn2.outcome.ok, true);
    assert.equal(turn2.outcome.text, 'Reply #2');
    assert.equal(turn2.session.sessionId, 'persisted-conv-77');
    assert.equal(turn2.session.turnCount, 2);
    assert.equal(turn2.session.status, 'idle');
    assert.equal(turn2.session.lastTurnAt, '2026-12-08T10:01:00.000Z');
    const convIdx = spawn.calls[1].args.indexOf('--conversation');
    assert.equal(spawn.calls[1].args[convIdx + 1], 'persisted-conv-77');

    const runner3 = createSupervisorSessionRunner({
      home,
      adapter: adapter2,
      worktree: tmpdir(),
      model: 'm1',
      now: () => clock,
    });
    const stopped = await runner3.stop();
    assert.equal(stopped?.status, 'stopped');
    assert.equal((await runner3.getSession())?.status, 'stopped');

    await resetSupervisorSession(home);
    assert.equal(await runner3.getSession(), null);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('failed turns record error status without advancing turnCount and concurrent turns are rejected', async () => {
  const home = mkdtempSync(join(tmpdir(), 'rt-sup-err-'));
  let mode = 'slow';
  const spawn = fakeSpawn(() => {
    if (mode === 'slow') {
      return {
        delayMs: 40,
        code: 0,
        stdout: JSON.stringify({ status: 'ERROR', error: 'model overloaded' }),
        stderr: 'AGY_ERROR: retryable=true\n',
      };
    }
    return {
      code: 0,
      stdout: JSON.stringify({ status: 'SUCCESS', conversation_id: 'recovered-1', response: 'Recovered' }),
    };
  });

  try {
    const adapter = createHarness({ role: { harness: 'agy', model: 'm1' }, spawn });
    const runner = createSupervisorSessionRunner({
      home,
      adapter,
      worktree: tmpdir(),
      model: 'm1',
      newId: () => 'init-1',
    });

    const firstPromise = runner.sendTurn('First attempt');
    await assert.rejects(runner.sendTurn('Concurrent attempt'), /already in progress/);
    const first = await firstPromise;
    assert.equal(first.outcome.ok, false);
    assert.equal(first.outcome.retryable, true);
    assert.equal(first.session.status, 'error');
    assert.equal(first.session.turnCount, 0);
    assert.match(first.session.lastError ?? '', /model overloaded/);

    mode = 'ok';
    const second = await runner.sendTurn('Retry attempt');
    assert.equal(second.resumed, true);
    assert.equal(second.outcome.ok, true);
    assert.equal(second.session.status, 'idle');
    assert.equal(second.session.turnCount, 1);
    assert.equal(second.session.sessionId, 'recovered-1');
    // Since turnCount was 0 after the failed first turn, retry did not pass --conversation.
    assert.equal(spawn.calls[1].args.includes('--conversation'), false);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('parseSessionStdout handles error envelopes and unsupported harnesses reject cleanly', async () => {
  const errOut = parseSessionStdout(JSON.stringify({ is_error: true, error: 'bad request' }), '', 'fallback-id', 1);
  assert.equal(errOut.ok, false);
  assert.equal(errOut.sessionId, 'fallback-id');
  assert.equal(errOut.error, 'bad request');

  const home = mkdtempSync(join(tmpdir(), 'rt-sup-unsup-'));
  try {
    const grok = createHarness({
      role: { harness: 'grok', model: 'grok-x' },
      spawn: fakeSpawn(() => ({ code: 0, stdout: '' })),
    });
    await assert.rejects(
      runSupervisorTurn({ home, adapter: grok, worktree: tmpdir(), model: 'grok-x', prompt: 'hi' }),
      /does not support resumable sessions/,
    );
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('project and global configs support optional supervisor role configuration', async () => {
  const home = mkdtempSync(join(tmpdir(), 'rt-sup-cfg-home-'));
  const checkout = mkdtempSync(join(tmpdir(), 'rt-sup-cfg-repo-'));
  try {
    // Missing global config returns empty object.
    assert.deepEqual(await loadGlobalConfig(home), {});

    // Global config under ~/.solosteward/config.yml with roles.supervisor.
    mkdirSync(join(home, '.solosteward'), { recursive: true });
    writeFileSync(join(home, '.solosteward', 'config.yml'), [
      'roles:',
      '  supervisor:',
      '    harness: agy',
      '    model: gemini-global-sup',
      '    effort: high',
      '',
    ].join('\n'));
    const globalCfg = await loadGlobalConfig(home);
    assert.deepEqual(globalCfg.supervisor, {
      harness: 'agy',
      model: 'gemini-global-sup',
      effort: 'high',
    });

    // Project config without roles.supervisor leaves it undefined and resolves to global.
    writeFileSync(join(checkout, '.solosteward.yml'), [
      'checkCommand: npm test',
      'lanes: 2',
      'roles:',
      '  implementer:',
      '    harness: agy',
      '    model: gemini-impl',
      '',
    ].join('\n'));
    const withoutSup = await loadProjectConfig(checkout);
    assert.equal(withoutSup.roles.supervisor, undefined);
    assert.deepEqual(resolveSupervisorRole(withoutSup, globalCfg), globalCfg.supervisor);

    // Project config with roles.supervisor overrides global and round-trips through formatProjectConfig.
    writeFileSync(join(checkout, '.solosteward.yml'), [
      'checkCommand: npm test',
      'lanes: 2',
      'roles:',
      '  implementer:',
      '    harness: agy',
      '    model: gemini-impl',
      '  supervisor:',
      '    harness: command',
      '    model: sup-custom',
      '    command: "my-sup --session {sessionId}"',
      '',
    ].join('\n'));
    const withSup = await loadProjectConfig(checkout);
    assert.deepEqual(withSup.roles.supervisor, {
      harness: 'command',
      model: 'sup-custom',
      command: 'my-sup --session {sessionId}',
    });
    assert.deepEqual(resolveSupervisorRole(withSup, globalCfg), withSup.roles.supervisor);

    const formatted = formatProjectConfig(withSup);
    assert.match(formatted, /supervisor:/);
    writeFileSync(join(checkout, '.solosteward.yml'), formatted);
    const reparsed = await loadProjectConfig(checkout);
    assert.deepEqual(reparsed.roles.supervisor, withSup.roles.supervisor);

    // Settings migration preserves optional supervisor role.
    const migrated = projectConfigFromSettings({
      roles: {
        implementer: { harness: 'agy', model: 'm-impl' },
        supervisor: { harness: 'agy', model: 'm-sup' },
      },
    });
    assert.deepEqual(migrated.roles.supervisor, { harness: 'agy', model: 'm-sup' });

    // CLI chat picks roles.supervisor over implementer/splitter.
    const spawn = fakeSpawn(() => ({ code: 0, stdout: 'Supervisor online.' }));
    const out = [];
    const code = await main(['chat', 'Status?'], {
      home,
      cwd: checkout,
      spawnFn: spawn,
      stdout: { write: (s) => out.push(s) },
      stderr: { write: () => {} },
    });
    assert.equal(code, 0);
    assert.equal(spawn.calls[0].command, 'my-sup');
    assert.equal(spawn.calls[0].options.env.SOLOSTEWARD_MODEL, 'sup-custom');
    assert.equal(out.join('').trim(), 'Supervisor online.');
  } finally {
    rmSync(home, { recursive: true, force: true });
    rmSync(checkout, { recursive: true, force: true });
  }
});

test('switching harnesses between turns starts a fresh session and logs rotation', async () => {
  const home = mkdtempSync(join(tmpdir(), 'rt-sup-harness-switch-'));
  const notes = [];
  const agySpawn = fakeSpawn(() => ({
    code: 0,
    stdout: JSON.stringify({
      status: 'SUCCESS',
      conversation_id: 'agy-conv-1',
      response: 'Agy reply',
      usage: { input_tokens: 100, output_tokens: 20, total_tokens: 120 },
    }),
  }));
  const cmdSpawn = fakeSpawn(() => ({ code: 0, stdout: 'Command reply\n' }));

  try {
    const agyAdapter = createHarness({ role: { harness: 'agy', model: 'm-agy' }, spawn: agySpawn });
    const runner1 = createSupervisorSessionRunner({
      home,
      adapter: agyAdapter,
      worktree: tmpdir(),
      model: 'm-agy',
      newId: () => 'agy-seed-1',
      onNote: (line) => notes.push(line),
    });

    const turn1 = await runner1.sendTurn('First turn on agy');
    assert.equal(turn1.resumed, false);
    assert.equal(turn1.rotated, false);
    assert.equal(turn1.session.sessionId, 'agy-conv-1');
    assert.equal(turn1.session.harness, 'agy');
    assert.equal(turn1.session.turnCount, 1);

    const cmdAdapter = createHarness({
      role: {
        harness: 'command',
        model: 'm-cmd',
        command: 'my-sup --session {sessionId} --resume {resume}',
      },
      spawn: cmdSpawn,
    });
    const runner2 = createSupervisorSessionRunner({
      home,
      adapter: cmdAdapter,
      worktree: tmpdir(),
      model: 'm-cmd',
      newId: () => 'cmd-fresh-1',
      onNote: (line) => notes.push(line),
    });

    assert.equal(await runner2.willStartFreshSession(), true);

    const turn2 = await runner2.sendTurn('Second turn on command');
    assert.equal(turn2.resumed, false);
    assert.equal(turn2.rotated, true);
    assert.equal(turn2.outcome.ok, true);
    assert.equal(turn2.outcome.text, 'Command reply');
    assert.equal(turn2.session.sessionId, 'cmd-fresh-1');
    assert.equal(turn2.session.harness, 'command');
    assert.equal(turn2.session.turnCount, 1);
    assert.equal(cmdSpawn.calls[0].options.env.SOLOSTEWARD_RESUME, '0');
    assert.equal(cmdSpawn.calls[0].options.env.SOLOSTEWARD_SESSION_ID, 'cmd-fresh-1');
    assert.equal(notes.length, 1);
    assert.match(notes[0], /supervisor session rotated:.*old=agy-conv-1.*new=cmd-fresh-1.*agy.*command/);
    assert.equal(await runner2.willStartFreshSession(), false);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('acquireTurnLock handles contention, stale-lock recovery, and stale-lock EEXIST race', async () => {
  const home = mkdtempSync(join(tmpdir(), 'rt-sup-lock-'));
  const lockDir = turnLockDir(home);
  const spawn = fakeSpawn(() => ({ code: 0, stdout: 'Turn ok\n' }));
  const adapter = createHarness({
    role: { harness: 'command', model: 'm-cmd', command: 'my-sup' },
    spawn,
  });

  try {
    // Active lock rejects with standard contention error.
    mkdirSync(lockDir, { recursive: true });
    assert.throws(() => acquireTurnLock(home), /already in progress/);
    const runner = createSupervisorSessionRunner({ home, adapter, worktree: tmpdir(), model: 'm-cmd' });
    await assert.rejects(runner.sendTurn('Blocked turn'), /already in progress/);

    // Stale lock (>20m old) is removed and recovered.
    const staleDate = new Date(Date.now() - 21 * 60 * 1000);
    utimesSync(lockDir, staleDate, staleDate);
    const recovered = await runner.sendTurn('Recovered turn');
    assert.equal(recovered.outcome.ok, true);
    assert.equal(existsSync(lockDir), false);

    // Concurrent EEXIST on the second mkdirSync after stale-lock cleanup normalizes to contention error.
    mkdirSync(lockDir, { recursive: true });
    utimesSync(lockDir, staleDate, staleDate);
    let nonRecursiveCalls = 0;
    const racingMkdir = (target, opts) => {
      if (opts && typeof opts === 'object' && opts.recursive) {
        return mkdirSync(target, opts);
      }
      nonRecursiveCalls += 1;
      if (nonRecursiveCalls === 1) {
        return mkdirSync(target);
      }
      throw Object.assign(new Error(`EEXIST: file already exists, mkdir '${target}'`), { code: 'EEXIST' });
    };
    assert.throws(() => acquireTurnLock(home, undefined, racingMkdir), /already in progress/);
    assert.equal(nonRecursiveCalls, 2);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('non-finite options.now() falls back to Date.now() including in sendTurn error catch path', async () => {
  const home = mkdtempSync(join(tmpdir(), 'rt-sup-now-'));
  try {
    for (const badNow of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
      await resetSupervisorSession(home);
      const throwingAdapter = {
        name: 'command',
        async run() {
          throw new Error('unused');
        },
        async runSession() {
          throw new Error('boom from runSession');
        },
      };
      const runner = createSupervisorSessionRunner({
        home,
        adapter: throwingAdapter,
        worktree: tmpdir(),
        model: 'm1',
        now: () => badNow,
        newId: () => 'seed-now-1',
      });

      await assert.rejects(runner.sendTurn('Trigger error'), /boom from runSession/);
      const saved = await runner.getSession();
      assert.equal(saved?.status, 'error');
      assert.equal(saved?.lastError, 'boom from runSession');
      assert.equal(Number.isFinite(Date.parse(saved?.createdAt ?? '')), true);
      assert.equal(Number.isFinite(Date.parse(saved?.lastTurnAt ?? '')), true);
    }

    await resetSupervisorSession(home);
    const okAdapter = {
      name: 'command',
      async run() {
        throw new Error('unused');
      },
      async runSession(opts) {
        return { ok: true, sessionId: opts.sessionId, text: 'ok' };
      },
    };
    const okRunner = createSupervisorSessionRunner({
      home,
      adapter: okAdapter,
      worktree: tmpdir(),
      model: 'm1',
      now: () => Number.NaN,
      newId: () => 'seed-now-ok',
    });
    const res = await okRunner.sendTurn('Success with NaN now');
    assert.equal(res.outcome.ok, true);
    assert.equal(Number.isFinite(Date.parse(res.session.createdAt)), true);
    assert.equal(Number.isFinite(Date.parse(res.session.lastTurnAt ?? '')), true);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('non-positive or non-finite timeoutSec falls back to next valid value or 300', async () => {
  const home = mkdtempSync(join(tmpdir(), 'rt-sup-timeout-'));
  const seenTimeouts = [];
  const adapter = {
    name: 'command',
    async run() {
      throw new Error('unused');
    },
    async runSession(opts) {
      seenTimeouts.push(opts.timeoutSec);
      return { ok: true, sessionId: opts.sessionId, text: 'ok' };
    },
  };

  try {
    const runnerWithValidOpt = createSupervisorSessionRunner({
      home,
      adapter,
      worktree: tmpdir(),
      model: 'm1',
      timeoutSec: 120,
    });
    await runnerWithValidOpt.sendTurn('t1', { timeoutSec: 0 });
    await runnerWithValidOpt.sendTurn('t2', { timeoutSec: -5 });
    await runnerWithValidOpt.sendTurn('t3', { timeoutSec: Number.NaN });
    await runnerWithValidOpt.sendTurn('t4', { timeoutSec: Number.POSITIVE_INFINITY });
    await runnerWithValidOpt.sendTurn('t5', { timeoutSec: 45 });

    const runnerWithInvalidOpt = createSupervisorSessionRunner({
      home,
      adapter,
      worktree: tmpdir(),
      model: 'm1',
      timeoutSec: -10,
    });
    await runnerWithInvalidOpt.sendTurn('t6', { timeoutSec: 0 });
    await runnerWithInvalidOpt.sendTurn('t7', { timeoutSec: Number.NEGATIVE_INFINITY });
    await runnerWithInvalidOpt.sendTurn('t8', { timeoutSec: 90 });

    assert.deepEqual(seenTimeouts, [120, 120, 120, 120, 45, 300, 300, 90]);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('whitespace-only outcome.sessionId does not overwrite session.sessionId', async () => {
  const home = mkdtempSync(join(tmpdir(), 'rt-sup-blank-sid-'));
  let nextOutcomeSid = '   \t\n  ';
  const adapter = {
    name: 'command',
    async run() {
      throw new Error('unused');
    },
    async runSession() {
      return { ok: true, sessionId: nextOutcomeSid, text: 'ok' };
    },
  };

  try {
    const runner = createSupervisorSessionRunner({
      home,
      adapter,
      worktree: tmpdir(),
      model: 'm1',
      newId: () => 'keep-this-id',
    });

    const t1 = await runner.sendTurn('First');
    assert.equal(t1.session.sessionId, 'keep-this-id');

    nextOutcomeSid = '  trimmed-new-id  ';
    const t2 = await runner.sendTurn('Second');
    assert.equal(t2.session.sessionId, 'trimmed-new-id');
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('readContextThresholdFromConfig requires a plain object with own contextThresholdTokens', async () => {
  const home = mkdtempSync(join(tmpdir(), 'rt-sup-cfg-shape-'));
  const cfgPath = supervisorConfigPath(home);
  const adapter = {
    name: 'command',
    async run() {
      throw new Error('unused');
    },
    async runSession(opts) {
      return { ok: true, sessionId: opts.sessionId, text: 'ok' };
    },
  };

  try {
    await saveSupervisorSession(home, {
      sessionId: 'sess-cfg',
      lastTurnAt: '2026-12-08T10:00:00.000Z',
      status: 'idle',
      createdAt: '2026-12-08T09:55:00.000Z',
      turnCount: 1,
      harness: 'command',
      model: 'm1',
      lastError: null,
      contextTokens: 500,
    });

    const runner = createSupervisorSessionRunner({
      home,
      adapter,
      worktree: tmpdir(),
      model: 'm1',
    });

    mkdirSync(join(home, 'supervisors', 'default'), { recursive: true });
    for (const raw of ['null', '[]', '[100]', '"50"', '123', '{}']) {
      writeFileSync(cfgPath, raw);
      assert.equal(await runner.willStartFreshSession(), false, `expected no rotation for config ${raw}`);
    }

    writeFileSync(cfgPath, JSON.stringify({ contextThresholdTokens: 100 }));
    assert.equal(await runner.willStartFreshSession(), true);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('non-finite or negative turnCount and contextTokens normalize to 0', async () => {
  const home = mkdtempSync(join(tmpdir(), 'rt-sup-norm-'));
  const seenResume = [];
  const adapter = {
    name: 'command',
    async run() {
      throw new Error('unused');
    },
    async runSession(opts) {
      seenResume.push(opts.resume);
      return { ok: true, sessionId: opts.sessionId, text: 'ok' };
    },
  };

  try {
    const runner = createSupervisorSessionRunner({
      home,
      adapter,
      worktree: tmpdir(),
      model: 'm1',
      contextThresholdTokens: 100,
    });

    // Negative turnCount and negative contextTokens normalize to 0.
    await saveSupervisorSession(home, {
      sessionId: 'sess-neg',
      lastTurnAt: '2026-12-08T10:00:00.000Z',
      status: 'idle',
      createdAt: '2026-12-08T09:55:00.000Z',
      turnCount: -3,
      harness: 'command',
      model: 'm1',
      lastError: null,
      contextTokens: -500,
    });

    assert.equal(await runner.willStartFreshSession(), true);
    const t1 = await runner.sendTurn('After negative turnCount');
    assert.equal(seenResume[0], false);
    assert.equal(t1.rotated, false);
    assert.equal(t1.session.turnCount, 1);
    assert.equal(t1.session.contextTokens, 0);

    // Non-finite (serialized as null in JSON) turnCount and contextTokens also normalize to 0.
    writeFileSync(
      supervisorSessionPath(home),
      JSON.stringify({
        sessionId: 'sess-nan',
        lastTurnAt: '2026-12-08T10:00:00.000Z',
        status: 'idle',
        createdAt: '2026-12-08T09:55:00.000Z',
        turnCount: null,
        harness: 'command',
        model: 'm1',
        lastError: null,
        contextTokens: null,
      }),
    );

    assert.equal(await runner.willStartFreshSession(), true);
    const t2 = await runner.sendTurn('After null turnCount');
    assert.equal(seenResume[1], false);
    assert.equal(t2.rotated, false);
    assert.equal(t2.session.turnCount, 1);
    assert.equal(t2.session.contextTokens, 0);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

function commandAdapter(onSession) {
  return {
    name: 'command',
    async run() {
      throw new Error('unused');
    },
    async runSession(opts) {
      return onSession(opts);
    },
  };
}

test('out-of-range finite options.now() falls back without throwing RangeError', async () => {
  const home = mkdtempSync(join(tmpdir(), 'rt-sup-now-range-'));
  try {
    for (const badNow of [1e20, -1e20]) {
      await resetSupervisorSession(home);
      const throwingAdapter = commandAdapter(() => {
        throw new Error('boom from runSession');
      });
      const runner = createSupervisorSessionRunner({
        home,
        adapter: throwingAdapter,
        worktree: tmpdir(),
        model: 'm1',
        now: () => badNow,
        newId: () => 'seed-range-err',
      });

      await assert.rejects(runner.sendTurn('Trigger error'), /boom from runSession/);
      const saved = await runner.getSession();
      assert.equal(saved?.status, 'error');
      assert.equal(saved?.lastError, 'boom from runSession');
      assert.equal(Number.isFinite(Date.parse(saved?.createdAt ?? '')), true);
      assert.equal(Number.isFinite(Date.parse(saved?.lastTurnAt ?? '')), true);
    }

    await resetSupervisorSession(home);
    const okRunner = createSupervisorSessionRunner({
      home,
      adapter: commandAdapter((opts) => ({ ok: true, sessionId: opts.sessionId, text: 'ok' })),
      worktree: tmpdir(),
      model: 'm1',
      now: () => 1e20,
      newId: () => 'seed-range-ok',
    });
    const res = await okRunner.sendTurn('Success with out-of-range now');
    assert.equal(res.outcome.ok, true);
    assert.equal(Number.isFinite(Date.parse(res.session.createdAt)), true);
    assert.equal(Number.isFinite(Date.parse(res.session.lastTurnAt ?? '')), true);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('whitespace-only model and effort overrides fall back to trimmed options', async () => {
  const home = mkdtempSync(join(tmpdir(), 'rt-sup-blank-model-'));
  const seen = [];
  const adapter = commandAdapter((opts) => {
    seen.push({ model: opts.model, effort: opts.effort });
    return { ok: true, sessionId: opts.sessionId, text: 'ok' };
  });

  try {
    const runner = createSupervisorSessionRunner({
      home,
      adapter,
      worktree: tmpdir(),
      model: '  opt-model  ',
      effort: '  opt-effort  ',
      newId: () => 'id-model-1',
    });
    const t1 = await runner.sendTurn('normal', { model: '   ', effort: '\t' });
    assert.equal(t1.session.model, 'opt-model');
    assert.equal(seen[0].model, 'opt-model');
    assert.equal(seen[0].effort, 'opt-effort');

    await resetSupervisorSession(home);
    const blankEffort = createSupervisorSessionRunner({
      home,
      adapter,
      worktree: tmpdir(),
      model: '  opt-model  ',
      effort: '   ',
      newId: () => 'id-model-2',
    });
    const t2 = await blankEffort.sendTurn('blank effort', { model: '  override-model  ', effort: '  ' });
    assert.equal(t2.session.model, 'override-model');
    assert.equal(seen[1].model, 'override-model');
    assert.equal(seen[1].effort, undefined);

    await saveSupervisorSession(home, {
      sessionId: 'old-rot',
      lastTurnAt: '2026-12-08T10:00:00.000Z',
      status: 'idle',
      createdAt: '2026-12-08T09:55:00.000Z',
      turnCount: 2,
      harness: 'command',
      model: 'old-model',
      lastError: null,
      contextTokens: 500,
    });
    const rotated = createSupervisorSessionRunner({
      home,
      adapter,
      worktree: tmpdir(),
      model: '  rotated-model  ',
      effort: '  high  ',
      contextThresholdTokens: 10,
      newId: () => 'rotated-id',
    });
    const t3 = await rotated.sendTurn('rotate', { model: ' \n ', effort: '   ' });
    assert.equal(t3.rotated, true);
    assert.equal(t3.session.model, 'rotated-model');
    assert.equal(seen[2].model, 'rotated-model');
    assert.equal(seen[2].effort, 'high');
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('blank failed outcome.error falls back to supervisor turn failed', async () => {
  const home = mkdtempSync(join(tmpdir(), 'rt-sup-blank-err-'));
  let error = '   ';
  const adapter = commandAdapter(() => ({ ok: false, sessionId: 'keep', text: '', error }));

  try {
    const runner = createSupervisorSessionRunner({
      home,
      adapter,
      worktree: tmpdir(),
      model: 'm1',
      newId: () => 'err-id',
    });

    const blank = await runner.sendTurn('blank error');
    assert.equal(blank.session.status, 'error');
    assert.equal(blank.session.turnCount, 0);
    assert.equal(blank.session.lastError, 'supervisor turn failed');

    error = '';
    const empty = await runner.sendTurn('empty error');
    assert.equal(empty.session.lastError, 'supervisor turn failed');

    error = undefined;
    const missing = await runner.sendTurn('missing error');
    assert.equal(missing.session.lastError, 'supervisor turn failed');

    error = '  real failure  ';
    const trimmed = await runner.sendTurn('trimmed error');
    assert.equal(trimmed.session.lastError, 'real failure');
    assert.equal(trimmed.session.turnCount, 0);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('blank home falls back to homedir() in createSupervisorSessionRunner and resetSupervisorSession', async () => {
  const supervisor = 'ss1684blankhome';
  const sessionPath = supervisorSessionPath(homedir(), supervisor);
  const relativeJunk = [
    join('', '.solosteward'),
    join('   ', '.solosteward'),
    join('\t\n', '.solosteward'),
  ];
  try {
    for (const blank of ['', '   ', '\t\n']) {
      await resetSupervisorSession(blank, supervisor);
      assert.equal(existsSync(sessionPath), false);

      const runner = createSupervisorSessionRunner({
        home: blank,
        supervisor,
        adapter: commandAdapter((opts) => ({ ok: true, sessionId: opts.sessionId, text: 'ok' })),
        worktree: tmpdir(),
        model: 'm1',
        newId: () => 'blank-home-id',
      });
      const started = await runner.startOrResume();
      assert.equal(started.session.sessionId, 'blank-home-id');
      assert.equal(existsSync(sessionPath), true);
      assert.equal((await runner.getSession())?.sessionId, 'blank-home-id');

      await resetSupervisorSession(blank, supervisor);
      assert.equal(existsSync(sessionPath), false);
      assert.equal(await runner.getSession(), null);
    }
    for (const junk of relativeJunk) {
      assert.equal(existsSync(junk), false);
    }
  } finally {
    rmSync(dirname(sessionPath), { recursive: true, force: true });
    for (const junk of relativeJunk) rmSync(junk, { recursive: true, force: true });
  }
});
