import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { EventEmitter } from 'node:events';

import {
  defaultProjectConfig,
  formatProjectConfig,
  HARNESS_PRESETS,
  parseConfigDocument,
  projectConfigFromDocument,
} from '../runtime/project-config.ts';
import {
  createHarness,
  isQuotaExhausted,
  runWithPolicy,
} from '../runtime/harness.ts';
import { runLaneCycle } from '../runtime/lanes.ts';
import { projectDir, supervisorConfigPath, supervisorDir } from '../runtime/registry.ts';
import { deliverSupervisorWake, loadSupervisorBinding, runSupervisorChat } from '../runtime/supervisor-control.ts';

function fakeSpawn(handler) {
  const calls = [];
  const spawn = (command, args, options) => {
    const call = { command, args, options };
    calls.push(call);
    const handle = new EventEmitter();
    handle.stdout = new EventEmitter();
    handle.stderr = new EventEmitter();
    handle.stdin = { end() {} };
    handle.kill = () => {};
    queueMicrotask(async () => {
      try {
        const res = await handler(call, calls.length);
        if (res.stdout) handle.stdout.emit('data', Buffer.from(res.stdout));
        if (res.stderr) handle.stderr.emit('data', Buffer.from(res.stderr));
        handle.emit('close', res.code ?? 0);
      } catch (err) {
        handle.emit('error', err);
      }
    });
    return handle;
  };
  spawn.calls = calls;
  return spawn;
}

function okRoleResult(evidence = ['implemented']) {
  return {
    runId: 'r-1',
    status: 'ok',
    verdict: null,
    head: 'abc1234',
    artifacts: [],
    evidence,
    usage: { input: 10, output: 5, parseOk: true },
  };
}

function mockForge(issues = []) {
  return {
    async listIssues() { return issues; },
    async addLabels() {},
    async removeLabels() {},
    async comment() {},
    async listComments() { return []; },
    async closeIssue() {},
    async findPull() { return null; },
    async openPull() { return { number: 1 }; },
    async checks() { return []; },
    async failedLog() { return ''; },
    async merge() {},
    async defaultBranch() { return 'main'; },
    async defaultHead() { return 'main-sha'; },
    async createIssue() { return { number: 99 }; },
    async diff() { return ''; },
  };
}

function mockGit(worktree) {
  let committed = false;
  return {
    async ensureWorktree() { return worktree; },
    async head() { return committed ? 'head-2' : 'head-1'; },
    async ahead() { return committed; },
    async changedFiles() { return ['runtime/harness.ts']; },
    async commitAll() { committed = true; return 'head-2'; },
    async diff() { return ''; },
    async pushLane() {},
    async updateFromDefault() { return { status: 'clean', head: 'head-1' }; },
    async status() { return { dirty: [], stat: '' }; },
  };
}

test('YAML fallbackChain parses ordered entries, expands presets, skips invalid items, and round-trips', () => {
  const doc = parseConfigDocument(`
checkCommand: npm test
fallbackModel: legacy-fallback
escalationModel: legacy-escalation
sensitivePaths:
  - "foo: bar"
fallbackChain:
  - harness: claude
    model: claude-sonnet-4-5
    effort: medium
  - harness: codex
    model: gpt-5.3-codex
  - harness: pi
    model: gemini-2.5-pro
    command: pi -p --model {model} "@{promptFile}"
    jsonSchema: true
  - harness: ""
    model: missing-harness
roles:
  implementer:
    harness: agy
    model: primary-model
`);
  const config = projectConfigFromDocument(doc);
  assert.equal(config.fallbackModel, 'legacy-fallback');
  assert.equal(config.escalationModel, 'legacy-escalation');
  assert.deepEqual(config.sensitivePaths, ['foo: bar']);
  assert.equal(config.fallbackChain?.length, 3);
  assert.equal(config.fallbackChain?.[0].harness, 'command');
  assert.equal(config.fallbackChain?.[0].model, 'claude-sonnet-4-5');
  assert.equal(config.fallbackChain?.[0].effort, 'medium');
  assert.equal(config.fallbackChain?.[0].command, HARNESS_PRESETS.claude);
  assert.equal(config.fallbackChain?.[1].harness, 'command');
  assert.equal(config.fallbackChain?.[1].model, 'gpt-5.3-codex');
  assert.equal(config.fallbackChain?.[1].command, HARNESS_PRESETS.codex);
  assert.equal(config.fallbackChain?.[2].harness, 'command');
  assert.equal(config.fallbackChain?.[2].command, 'pi -p --model {model} "@{promptFile}"');
  assert.equal(config.fallbackChain?.[2].jsonSchema, true);

  const formatted = formatProjectConfig(config);
  const roundTripped = projectConfigFromDocument(parseConfigDocument(formatted));
  assert.deepEqual(roundTripped.fallbackChain, config.fallbackChain);
  assert.equal(roundTripped.fallbackModel, 'legacy-fallback');
  assert.equal(roundTripped.escalationModel, 'legacy-escalation');
});

test('loadSupervisorBinding expands HARNESS_PRESETS for primary supervisor and fallbackChain', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'ss-fb-binding-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const worktree = join(home, 'repo');
  mkdirSync(join(home, '.solosteward'), { recursive: true });
  mkdirSync(worktree, { recursive: true });

  writeFileSync(
    supervisorConfigPath(home),
    JSON.stringify({
      harness: 'claude',
      model: 'claude-sonnet-4-5',
      worktree,
      fallbackChain: [
        { harness: 'codex', model: 'gpt-5.3-codex' },
        { harness: 'pi', model: 'gemini-2.5-pro', effort: 'high' },
      ],
    }),
  );

  const spawn = fakeSpawn(() => ({ code: 0, stdout: 'ok', stderr: '' }));
  const binding = await loadSupervisorBinding(home, { spawn });
  assert.equal(binding.adapter.name, 'command');
  assert.equal(binding.model, 'claude-sonnet-4-5');
  assert.equal(binding.fallbackChain?.length, 2);
  assert.equal(binding.fallbackChain?.[0].harness, 'command');
  assert.equal(binding.fallbackChain?.[0].model, 'gpt-5.3-codex');
  assert.equal(binding.fallbackChain?.[1].harness, 'command');
  assert.equal(binding.fallbackChain?.[1].model, 'gemini-2.5-pro');
  assert.equal(binding.fallbackChain?.[1].effort, 'high');

  const outcome = await binding.adapter.runSession({
    prompt: 'hello',
    worktree,
    write: false,
    model: binding.model,
    timeoutSec: 10,
  });
  assert.equal(outcome.ok, true);
  assert.match(spawn.calls[0].args.join(' '), /claude -p/);
});

test('runWithPolicy walks fallbackChain on quota exhaustion and stops on non-retryable failure', async () => {
  assert.equal(isQuotaExhausted('HTTP 429 rate limit exceeded'), true);
  assert.equal(isQuotaExhausted('insufficient_quota for project'), true);
  assert.equal(isQuotaExhausted('syntax error in file.ts'), false);

  const primarySpawn = fakeSpawn(() => ({
    code: 1,
    stdout: '',
    stderr: 'Error: 429 Too Many Requests - quota exceeded',
  }));
  const fb1Spawn = fakeSpawn(() => ({
    code: 1,
    stdout: JSON.stringify({ status: 'ERROR', error: 'rate_limit reached' }),
    stderr: '',
  }));
  const fb2Spawn = fakeSpawn(() => ({
    code: 0,
    stdout: JSON.stringify(okRoleResult(['done-via-fb2'])),
    stderr: '',
  }));

  const primary = createHarness({
    role: { harness: 'agy', model: 'primary-m' },
    spawn: primarySpawn,
  });
  const fb1 = createHarness({
    role: { harness: 'command', model: 'fb1-m', command: 'fb1 --model {model}' },
    spawn: fb1Spawn,
  });
  const fb2 = createHarness({
    role: { harness: 'command', model: 'fb2-m', command: 'fb2 --model {model}' },
    spawn: fb2Spawn,
  });

  const switches = [];
  const outcome = await runWithPolicy(primary, {
    role: 'implementer',
    prompt: 'implement',
    worktree: tmpdir(),
    write: true,
    model: 'primary-m',
    timeoutSec: 10,
  }, {
    failedRounds: 2,
    escalationModel: 'esc-m',
    fallbackModel: 'legacy-fb-m',
    fallbackChain: [
      { adapter: fb1, harness: 'claude', model: 'fb1-m' },
      { adapter: fb2, harness: 'codex', model: 'fb2-m', effort: 'high' },
    ],
    onSwitch: (sw) => { switches.push(sw); },
  });

  assert.equal(outcome.result.status, 'ok');
  assert.equal(outcome.effectiveModel, 'fb2-m');
  assert.equal(outcome.effectiveHarness, 'codex');
  assert.equal(primarySpawn.calls.length, 3); // esc-m, esc-m (retry), legacy-fb-m
  assert.equal(fb1Spawn.calls.length, 1);
  assert.equal(fb2Spawn.calls.length, 1);
  assert.equal(switches.length, 3);
  assert.equal(switches[0].toModel, 'legacy-fb-m');
  assert.equal(switches[1].toHarness, 'claude');
  assert.equal(switches[2].toHarness, 'codex');

  // Non-retryable failure on first fallback stops chain walk
  const nonRetrySpawn = fakeSpawn(() => ({
    code: 0,
    stdout: JSON.stringify({ status: 'ERROR', error: 'invalid repository state' }),
    stderr: '',
  }));
  const untouchedSpawn = fakeSpawn(() => ({
    code: 0,
    stdout: JSON.stringify(okRoleResult()),
    stderr: '',
  }));
  const nonRetryOutcome = await runWithPolicy(primary, {
    role: 'implementer',
    prompt: 'implement',
    worktree: tmpdir(),
    write: true,
    model: 'primary-m',
    timeoutSec: 10,
  }, {
    failedRounds: 0,
    fallbackChain: [
      { adapter: createHarness({ role: { harness: 'command', model: 'nr-m', command: 'nr' }, spawn: nonRetrySpawn }), harness: 'claude', model: 'nr-m' },
      { adapter: createHarness({ role: { harness: 'command', model: 'u-m', command: 'u' }, spawn: untouchedSpawn }), harness: 'codex', model: 'u-m' },
    ],
  });
  assert.equal(nonRetryOutcome.result.status, 'error');
  assert.equal(untouchedSpawn.calls.length, 0);
});

test('runLaneCycle bypasses quota pause via fallbackChain, fails over on quota error, and records journal switches', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'ss-fb-lane-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const worktree = join(home, 'wt');
  mkdirSync(worktree, { recursive: true });

  const config = defaultProjectConfig();
  config.checkCommand = 'true';
  config.roles.implementer = { harness: 'agy', model: 'agy-primary' };
  config.roles.reviewer = { harness: 'agy', model: 'agy-primary' };
  config.roles.fixer = { harness: 'agy', model: 'agy-primary' };
  config.roles.splitter = { harness: 'agy', model: 'agy-primary' };
  config.fallbackChain = [
    { harness: 'command', model: 'codex-fb', command: 'codex-cli --model {model}' },
  ];

  const state = {
    lanes: [{
      id: 'lane-1',
      issue: 42,
      title: 'Add fallback',
      stage: 'implement',
      alive: false,
      fixRound: 0,
      failedRounds: 0,
      startedAt: new Date(1_700_000_000_000).toISOString(),
      lastLog: '',
      head: 'head-1',
      reviewedHead: null,
      pr: null,
      ciReruns: 0,
      writerRunId: null,
      reviewRunId: null,
      tokens: [],
    }],
    pauseUntil: null,
    pauseReason: null,
    usageCheckedAt: null,
    usageCache: null,
  };

  const spawn = fakeSpawn((call) => {
    if (call.command === 'agy' && call.args[0] === 'usage') {
      return { code: 0, stdout: '1\tFive Hour\t5%\t2099-01-01T00:00:00Z\n', stderr: '' };
    }
    if (call.command === 'agy') {
      return { code: 1, stdout: '', stderr: 'quota exhausted (429)' };
    }
    if (call.command === 'codex-cli') {
      return { code: 0, stdout: JSON.stringify(okRoleResult(['implemented via fallback'])), stderr: '' };
    }
    return { code: 0, stdout: '', stderr: '' };
  });

  const logs = [];
  await runLaneCycle({
    config,
    forge: mockForge([{ number: 42, title: 'Add fallback', body: '', state: 'open', labels: ['ss:go', 'ss:wip'] }]),
    git: mockGit(worktree),
    spawn,
    state,
    save: async () => {},
    now: () => 1_700_000_000_000,
    log: (line) => logs.push(line),
    home,
    slug: 'acme__demo',
    crashAfter: (_lane, finishedStage) => finishedStage === 'implement',
  });

  assert.equal(state.pauseReason, null);
  assert.equal(state.lanes[0].stage, 'local-check');
  assert.ok(logs.some((line) => line.includes('quota pause bypassed via fallbackChain')));
  assert.ok(logs.some((line) => line.includes('fallback switch: agy/agy-primary -> command/codex-fb')));

  const switchJournal = join(projectDir(home, 'acme__demo'), 'state', 'fallback-switches.jsonl');
  assert.equal(existsSync(switchJournal), true);
  const switchRows = readFileSync(switchJournal, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.equal(switchRows.length, 1);
  assert.equal(switchRows[0].fromHarness, 'agy');
  assert.equal(switchRows[0].toHarness, 'command');
  assert.equal(switchRows[0].toModel, 'codex-fb');

  const runsPath = join(projectDir(home, 'acme__demo'), 'logs', 'runs.jsonl');
  const runRows = readFileSync(runsPath, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.equal(runRows[0].model, 'codex-fb');
  assert.equal(runRows[0].status, 'ok');
});

test('supervisor wake and chat fail over through fallbackChain and record switches in journal', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'ss-fb-sup-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const worktree = join(home, 'repo');
  mkdirSync(join(home, '.solosteward'), { recursive: true });
  mkdirSync(worktree, { recursive: true });

  writeFileSync(
    supervisorConfigPath(home),
    JSON.stringify({
      harness: 'agy',
      model: 'agy-sup',
      worktree,
      fallbackChain: [
        { harness: 'command', model: 'claude-sup', command: 'claude-cli --model {model}' },
      ],
    }),
  );

  let agyCalls = 0;
  const spawn = fakeSpawn((call) => {
    if (call.command === 'agy') {
      agyCalls += 1;
      if (agyCalls === 1) {
        return {
          code: 0,
          stdout: JSON.stringify({
            session_id: 'agy-sess-1',
            response: 'Holding.\n```solosteward-directives\n{"actions":[{"type":"hold"}]}\n```',
          }),
          stderr: '',
        };
      }
      return { code: 1, stdout: '', stderr: 'Error: 429 rate limit exceeded' };
    }
    return {
      code: 0,
      stdout: JSON.stringify({
        session_id: 'fb-sess-1',
        response: 'Holding.\n```solosteward-directives\n{"actions":[{"type":"hold"}]}\n```',
      }),
      stderr: '',
    };
  });

  const notes = [];
  // First wake succeeds on agy (turnCount becomes 1)
  await deliverSupervisorWake({
    home,
    events: [],
    status: 'idle',
    deps: {
      spawn,
      now: () => 1_700_000_000_000,
      onNote: (line) => { notes.push(line); },
    },
  });
  // Second wake hits 429 on agy and fails over to command/claude-sup with session rotation
  const wakeRes = await deliverSupervisorWake({
    home,
    events: [],
    status: 'idle',
    deps: {
      spawn,
      now: () => 1_700_000_001_000,
      onNote: (line) => { notes.push(line); },
    },
  });
  assert.deepEqual(wakeRes, {});
  assert.ok(notes.some((line) => line.includes('supervisor fallback switch: agy/agy-sup -> command/claude-sup')));
  assert.ok(notes.some((line) => line.includes('supervisor session rotated:') && line.includes('reason=harness')));

  const switchJournal = join(supervisorDir(home), 'fallback-switches.jsonl');
  assert.equal(existsSync(switchJournal), true);
  const rows = readFileSync(switchJournal, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.equal(rows.length, 1);
  assert.equal(rows[0].fromHarness, 'agy');
  assert.equal(rows[0].toHarness, 'command');
  assert.equal(rows[0].toModel, 'claude-sup');

  const chatRes = await runSupervisorChat({
    home,
    message: 'status?',
    status: 'idle',
    deps: {
      spawn,
      now: () => 1_700_000_001_000,
      onNote: (line) => { notes.push(line); },
    },
  });
  assert.equal(chatRes.sessionId, 'fb-sess-1');
  assert.equal(rows.length, 1);
});
