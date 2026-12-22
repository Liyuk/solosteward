import assert from 'node:assert/strict';
import { execFileSync, spawn as nodeSpawn } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { formatAsk, parseAsk, postAsk, settleAsks } from '../../runtime/ask.ts';
import { createForgeClient } from '../../runtime/forge-github.ts';
import { assertLanePush, createGitClient } from '../../runtime/git-github.ts';
import {
  collect,
  createHarness,
  parseAgyUsage,
  parseHarnessStdout,
  parseSessionStdout,
  quotaDecision,
  ROLE_RESULT_CONTRACT,
  runWithPolicy,
} from '../../runtime/harness.ts';
import { parseSupervisorDirectives } from '../../runtime/supervisor-directives.ts';
import { listedPaths, pullRequestBody, runLaneCycle } from '../../runtime/lanes.ts';
import { byAge, runSpawn } from '../../runtime/lanes/helpers.ts';
import { loadProjectConfig, defaultProjectConfig, formatProjectConfig, writeProjectConfig } from '../../runtime/project-config.ts';
import { appendRunReceipt, emptyState, projectDir, writePendingPin } from '../../runtime/registry.ts';
import { childBody, splitOpenRequirements } from '../../runtime/split.ts';
import { main } from '../../runtime/cli.ts';
import { recordSupervisedStart, readActiveSha, writeActiveSha, writePreviousSha } from '../../runtime/upgrade.ts';
import { supervise, UPGRADE_RESTART_EXIT } from '../../runtime/supervisor.ts';
import { fileURLToPath } from 'node:url';

const repoRoot = fileURLToPath(new URL('../..', import.meta.url));

function okResult(extra = {}) {
  return {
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
    usage: { input_tokens: 4, output_tokens: 5, thinking_tokens: 6, cache_read_tokens: 7, total_tokens: 22 },
    ...extra,
  };
}

function fakeSpawn(script) {
  const calls = [];
  const spawn = (command, args, options = {}) => {
    calls.push({ command, args, options });
    const answer = script(calls.at(-1));
    const handle = {
      stdout: { on(event, fn) { if (event === 'data') handle.onOut = fn; } },
      stderr: { on(event, fn) { if (event === 'data') handle.onErr = fn; } },
      on(event, fn) { if (event === 'close') handle.onClose = fn; },
      kill() {},
    };
    queueMicrotask(() => {
      if (answer.stderr) handle.onErr?.(Buffer.from(answer.stderr));
      if (answer.stdout) handle.onOut?.(Buffer.from(answer.stdout));
      handle.onClose?.(answer.code ?? 0, null);
    });
    return handle;
  };
  spawn.calls = calls;
  return spawn;
}

test('agy usage lines and the quota pause are generic', () => {
  const probe = parseAgyUsage([
    'Gemini Models\tFive Hour Limit Remaining\t19%\t2026-12-08T00:00:00.000Z',
    'Gemini Models\tWeekly Limit Remaining\t40%\t2026-12-14T00:00:00.000Z',
  ].join('\n'));
  assert.equal(probe.fiveHourRemaining, 19);
  assert.equal(probe.weeklyRemaining, 40);
  const now = Date.parse('2026-12-07T00:00:00.000Z');
  const decision = quotaDecision(probe, { fiveHourMin: 20, weeklyMin: 15 }, now);
  assert.equal(decision.pause, true);
  assert.match(decision.reason, /five-hour remaining 19%/);
  assert.equal(decision.until, '2026-12-08T00:00:00.000Z');
  const open = quotaDecision(
    { fiveHourRemaining: 50, weeklyRemaining: 40, fiveHourReset: null, weeklyReset: null },
    { fiveHourMin: 20, weeklyMin: 15 },
    now,
  );
  assert.equal(open.pause, false);
});

test('agy accepts any model id, passes the verified flags, and retries once', async () => {
  let n = 0;
  const spawn = fakeSpawn(() => {
    n += 1;
    if (n === 1) {
      return { code: 0, stdout: JSON.stringify({ status: 'ERROR', error: 'model not found: demo-model' }), stderr: 'AGY_ERROR: retryable=true\n' };
    }
    return { code: 0, stdout: JSON.stringify(okResult()) };
  });
  const adapter = createHarness({
    role: { harness: 'agy', model: 'demo-model', effort: 'medium' },
    spawn,
  });
  const outcome = await runWithPolicy(adapter, {
    role: 'reviewer',
    prompt: 'review',
    worktree: tmpdir(),
    write: false,
    model: 'demo-model',
    timeoutSec: 30,
  }, { failedRounds: 0 });
  assert.equal(outcome.result.status, 'ok');
  assert.equal(outcome.tokens.thinking, 6);
  assert.equal(spawn.calls.length, 2);
  const args = spawn.calls[0].args;
  assert.ok(args.includes('--model'));
  assert.ok(args.includes('demo-model'));
  assert.ok(args.includes('--effort'));
  assert.ok(args.includes('--output-format'));
  assert.ok(args.includes('json'));
  assert.ok(args.includes('--json-schema'));
  assert.ok(args.includes('--dangerously-skip-permissions'));
  assert.ok(args.includes('--print-timeout'));
  assert.equal(args[args.indexOf('--print-timeout') + 1], '30s');
  assert.ok(args.includes('--mode'));
  assert.ok(args.includes('plan'));
});

test('a retryable failure falls back to the configured model', async () => {
  const spawn = fakeSpawn(() => ({
    code: 0,
    stdout: JSON.stringify({ status: 'ERROR', error: 'overloaded' }),
    stderr: 'AGY_ERROR: {"retryable":true}\n',
  }));
  const adapter = createHarness({ role: { harness: 'agy', model: 'first', effort: 'low' }, spawn });
  const outcome = await runWithPolicy(adapter, {
    role: 'implementer',
    prompt: 'go',
    worktree: tmpdir(),
    write: true,
    model: 'first',
    timeoutSec: 15,
  }, { fallbackModel: 'second', failedRounds: 2, escalationModel: 'third' });
  assert.equal(outcome.result.status, 'error');
  assert.deepEqual(spawn.calls.map((call) => call.args[call.args.indexOf('--model') + 1]), ['third', 'third', 'second']);
});

test('the command adapter passes a free model id and puts the contract in the prompt', async () => {
  const spawn = fakeSpawn((call) => {
    const prompt = call.options.env.SOLOSTEWARD_PROMPT;
    assert.match(prompt, /RoleResult/);
    assert.equal(prompt.includes(ROLE_RESULT_CONTRACT.slice(0, 20)), true);
    return { code: 0, stdout: JSON.stringify(okResult().structured_output) };
  });
  const adapter = createHarness({
    role: { harness: 'command', model: 'composer-2.5', command: 'fake-cli --model {model}', jsonSchema: false },
    spawn,
  });
  const outcome = await adapter.run({
    role: 'implementer',
    prompt: 'implement',
    worktree: tmpdir(),
    write: true,
    model: 'composer-2.5',
    timeoutSec: 10,
  });
  assert.equal(outcome.result.status, 'ok');
  assert.equal(spawn.calls[0].command, 'fake-cli');
  assert.deepEqual(spawn.calls[0].args, ['--model', 'composer-2.5']);
  assert.equal(spawn.calls[0].options.env.SOLOSTEWARD_MODE, 'write');
});

test('commandAdapter.runSession keeps pi-style Markdown with a fenced directives block', async () => {
  const stdout = [
    'Holding is unnecessary; the queue can move.',
    '',
    '```solosteward-directives',
    '{"actions":[{"type":"advance"}]}',
    '```',
    '',
  ].join('\n');
  const spawn = fakeSpawn(() => ({ code: 0, stdout }));
  const adapter = createHarness({
    role: { harness: 'command', model: 'pi-model', command: 'pi -p --model {model}' },
    spawn,
  });
  const outcome = await adapter.runSession({
    sessionId: 'pi-sess-1',
    resume: true,
    prompt: 'Decide the next step',
    worktree: tmpdir(),
    write: false,
    model: 'pi-model',
    timeoutSec: 10,
  });
  assert.equal(outcome.ok, true);
  assert.equal(outcome.sessionId, 'pi-sess-1');
  assert.equal(outcome.text, stdout.trim());
  assert.match(outcome.text, /```solosteward-directives/);
  assert.match(outcome.text, /"type":"advance"/);
  assert.deepEqual(parseSupervisorDirectives(outcome.text), [{ type: 'advance' }]);

  const parsed = parseSessionStdout(stdout, '', 'pi-sess-1', 0);
  assert.equal(parsed.ok, true);
  assert.equal(parsed.text, stdout.trim());
});

test('commandAdapter.runSession still unwraps a JSON session envelope', async () => {
  const spawn = fakeSpawn(() => ({
    code: 0,
    stdout: JSON.stringify({
      status: 'SUCCESS',
      session_id: 'cmd-env-7',
      response: 'Envelope supervisor reply',
      usage: { input_tokens: 11, output_tokens: 6, total_tokens: 17 },
    }),
  }));
  const adapter = createHarness({
    role: { harness: 'command', model: 'json-model', command: 'json-cli --model {model}' },
    spawn,
  });
  const outcome = await adapter.runSession({
    sessionId: 'fallback-sess',
    resume: false,
    prompt: 'Status?',
    worktree: tmpdir(),
    write: false,
    model: 'json-model',
    timeoutSec: 10,
  });
  assert.equal(outcome.ok, true);
  assert.equal(outcome.sessionId, 'cmd-env-7');
  assert.equal(outcome.text, 'Envelope supervisor reply');
  assert.equal(outcome.tokens.input, 11);
  assert.equal(outcome.tokens.output, 6);
  assert.equal(outcome.tokens.total, 17);
});

test('commandAdapter.run accepts pi-style plain text with a fenced RoleResult', async () => {
  const roleResult = {
    runId: 'pi-worker',
    status: 'ok',
    verdict: null,
    head: 'abc123',
    artifacts: [],
    evidence: ['runtime/harness.ts'],
    usage: { input: 2, output: 3, parseOk: true },
  };
  const stdout = [
    'Implemented the harness parse fix.',
    '',
    '```json',
    JSON.stringify(roleResult, null, 2),
    '```',
    '',
  ].join('\n');
  const spawn = fakeSpawn(() => ({ code: 0, stdout }));
  const adapter = createHarness({
    role: { harness: 'command', model: 'pi-model', command: 'pi -p --model {model}', jsonSchema: false },
    spawn,
  });
  const outcome = await adapter.run({
    role: 'implementer',
    prompt: 'implement',
    worktree: tmpdir(),
    write: true,
    model: 'pi-model',
    timeoutSec: 10,
  });
  assert.equal(outcome.result.status, 'ok');
  assert.equal(outcome.result.head, 'abc123');
  assert.deepEqual(outcome.result.evidence, ['runtime/harness.ts']);

  const withEarlierFence = [
    'Schema example:',
    '```json',
    '{"files":["runtime/harness.ts"]}',
    '```',
    '',
    '```json',
    JSON.stringify(roleResult),
    '```',
  ].join('\n');
  const recovered = parseHarnessStdout(withEarlierFence, '');
  assert.equal(recovered.result.status, 'ok');
  assert.equal(recovered.result.head, 'abc123');
});

test('command harness does not hang when the child waits for stdin EOF', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'rt-stdin-eof-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const script = join(root, 'wait-stdin.mjs');
  writeFileSync(script, `
    process.stdin.resume();
    process.stdin.on('end', () => {
      process.stdout.write(JSON.stringify({
        runId: 'stdin-eof',
        status: 'ok',
        verdict: null,
        head: null,
        artifacts: [],
        evidence: ['stdin-eof'],
        usage: { input: 1, output: 1, parseOk: true },
      }));
    });
  `);
  // Match the pre-fix production spawn: default pipes leave stdin open unless the harness closes it.
  const spawn = (command, args, options = {}) => nodeSpawn(command, args, {
    cwd: options.cwd,
    env: options.env,
  });
  const adapter = createHarness({
    role: { harness: 'command', model: 'any-model', command: `${process.execPath} ${script}` },
    spawn,
  });
  const started = Date.now();
  const outcome = await adapter.run({
    role: 'implementer',
    prompt: 'implement',
    worktree: root,
    write: true,
    model: 'any-model',
    timeoutSec: 5,
  });
  assert.equal(outcome.result.status, 'ok');
  assert.deepEqual(outcome.result.evidence, ['stdin-eof']);
  const session = await adapter.runSession({
    prompt: 'supervise',
    worktree: root,
    write: false,
    model: 'any-model',
    timeoutSec: 5,
  });
  assert.equal(session.timedOut, false);
  assert.equal(session.ok, true);
  assert.ok(Date.now() - started < 4000, 'child waiting on stdin EOF must not sit until the harness timeout');
});

test('lane push refuses the default branch and any branch other than ss/<n> or rt/<n>', () => {
  assert.doesNotThrow(() => assertLanePush('ss/12', 'main'));
  assert.doesNotThrow(() => assertLanePush('rt/12', 'main'));
  assert.throws(() => assertLanePush('main', 'main'), /default branch/);
  assert.throws(() => assertLanePush('feature', 'main'), /ss\/<issue> or rt\/<issue>/);
});

test('pull request body closes the issue and uses RT_PR_SIGN_OFF when set', () => {
  const prev = process.env.RT_PR_SIGN_OFF;
  try {
    delete process.env.RT_PR_SIGN_OFF;
    assert.equal(pullRequestBody(12), 'Closes #12\n');
    process.env.RT_PR_SIGN_OFF = '  — Example  ';
    const body = pullRequestBody(12);
    assert.equal(body, 'Closes #12\n\n— Example\n');
    assert.equal(body.trim().split('\n').at(-1), '— Example');
  } finally {
    if (prev === undefined) delete process.env.RT_PR_SIGN_OFF;
    else process.env.RT_PR_SIGN_OFF = prev;
  }
});

test('listed paths come from a Files line and from path tokens', () => {
  const paths = listedPaths('<!-- secret -->\nFiles: runtime/a.ts, test/a.test.mjs\nSee `docs/design/v2.md`.');
  assert.ok(paths.includes('runtime/a.ts'));
  assert.ok(paths.includes('test/a.test.mjs'));
  assert.ok(paths.includes('docs/design/v2.md'));
});

test('listedPaths strips repeated wrappers/punctuation, matches parens/quotes, and omits trailing periods and dot placeholders', () => {
  const body = [
    'Files: [`runtime/a.ts`], (\'runtime/b.ts\'), ["runtime/c.ts"], runtime/d.ts., runtime/e.ts;, a/..., b/...',
    'See (runtime/foo.ts), "runtime/bar.ts", [runtime/baz.ts], and runtime/qux.ts.',
    'Ignore diff placeholders a/..., b/..., and a/.../skip.ts.',
  ].join('\n');
  const paths = listedPaths(body);
  assert.deepEqual(paths, [
    'runtime/a.ts',
    'runtime/b.ts',
    'runtime/c.ts',
    'runtime/d.ts',
    'runtime/e.ts',
    'runtime/foo.ts',
    'runtime/bar.ts',
    'runtime/baz.ts',
    'runtime/qux.ts',
  ]);
});

test('byAge orders ISO-8601 timestamps by epoch time across timezone offsets with string and number fallbacks', () => {
  const earlierUtc = {
    number: 2,
    title: 'Earlier in UTC',
    body: '',
    labels: [],
    state: 'open',
    createdAt: '2026-12-22T01:00:00+02:00',
  };
  const laterUtc = {
    number: 1,
    title: 'Later in UTC',
    body: '',
    labels: [],
    state: 'open',
    createdAt: '2026-12-22T00:00:00Z',
  };
  assert.ok(byAge(earlierUtc, laterUtc) < 0);
  assert.ok(byAge(laterUtc, earlierUtc) > 0);
  assert.deepEqual([laterUtc, earlierUtc].sort(byAge).map((i) => i.number), [2, 1]);

  const sameInstantA = { ...earlierUtc, number: 10, createdAt: '2026-12-22T02:00:00+02:00' };
  const sameInstantB = { ...laterUtc, number: 5, createdAt: '2026-12-22T00:00:00Z' };
  assert.ok(byAge(sameInstantA, sameInstantB) > 0);

  const invalidA = { ...earlierUtc, number: 9, createdAt: 'alpha' };
  const invalidB = { ...laterUtc, number: 3, createdAt: 'beta' };
  assert.ok(byAge(invalidA, invalidB) < 0);
  assert.ok(byAge({ ...invalidA, createdAt: 'same' }, { ...invalidB, createdAt: 'same' }) > 0);
});

test('runSpawn clamps non-finite and >32-bit timeoutSec values so setTimeout does not fire immediately', async () => {
  const origSetTimeout = globalThis.setTimeout;
  const delays = [];
  globalThis.setTimeout = (fn, ms, ...args) => {
    delays.push(ms);
    return origSetTimeout(fn, ms, ...args);
  };
  try {
    const delayedSpawn = () => {
      let killed = false;
      const handle = {
        stdin: { end() {}, destroyed: false },
        stdout: { on() {} },
        stderr: { on() {} },
        on(event, fn) {
          if (event === 'close') handle.onClose = fn;
        },
        kill() {
          killed = true;
          handle.onClose?.(null, 'SIGKILL');
        },
      };
      origSetTimeout(() => {
        if (!killed) handle.onClose?.(0, null);
      }, 25);
      return handle;
    };

    for (const timeoutSec of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, 1e9, -5, 0]) {
      const res = await runSpawn(delayedSpawn, 'fake', [], tmpdir(), timeoutSec);
      assert.equal(res.code, 0, `expected child to exit 0 for timeoutSec=${timeoutSec}`);
    }

    assert.equal(delays.length, 6);
    for (const ms of delays) {
      assert.equal(Number.isFinite(ms), true);
      assert.ok(ms >= 1000 && ms <= 2_147_483_647, `delay ${ms} out of safe bounds`);
    }
  } finally {
    globalThis.setTimeout = origSetTimeout;
  }
});

test('this repo config loads and does not pin a vendor check in the loader', async () => {
  const config = await loadProjectConfig(repoRoot);
  assert.equal(config.lanes, 3);
  assert.equal(config.pinAfterMerge, true);
  assert.equal(config.checkCommand, 'node scripts/check.mjs');
  const validHarness = new Set(['agy', 'grok', 'command']);
  for (const role of ['implementer', 'reviewer', 'fixer', 'splitter']) {
    const row = config.roles[role];
    assert.ok(row, `${role} is configured`);
    assert.equal(typeof row.harness, 'string');
    assert.ok(row.harness.trim(), `${role} harness is non-empty`);
    assert.equal(validHarness.has(row.harness), true, `${role} harness ${row.harness} is supported`);
    assert.equal(typeof row.model, 'string');
    assert.ok(row.model.trim(), `${role} model is non-empty`);
    if (row.harness === 'command') {
      assert.equal(typeof row.command, 'string');
      assert.ok(row.command.trim(), `${role} command is non-empty`);
    }
  }
  assert.equal(typeof config.fallbackModel, 'string');
  assert.ok(config.fallbackModel.trim(), 'fallbackModel is a non-empty string');
  assert.equal(typeof config.escalationModel, 'string');
  assert.ok(config.escalationModel.trim(), 'escalationModel is a non-empty string');
});

test('squash merge is gh pr merge --squash with an empty body', async () => {
  const root = mkdtempSync(join(tmpdir(), 'rt-merge-'));
  const log = join(root, 'gh.log');
  const gh = join(root, 'gh');
  writeFileSync(gh, `#!/usr/bin/env node
import { appendFileSync } from 'node:fs';
appendFileSync(process.env.FAKE_GH_LOG, JSON.stringify(process.argv.slice(2)) + '\\n');
process.exit(0);
`);
  writeFileSync(gh, readFileSync(gh, 'utf8'), { mode: 0o755 });
  const { chmodSync } = await import('node:fs');
  chmodSync(gh, 0o755);
  const forge = await createForgeClient({ workspace: root, gh, env: { ...process.env, FAKE_GH_LOG: log } });
  await forge.squashMergeEmpty(7);
  const row = JSON.parse(readFileSync(log, 'utf8').trim());
  assert.deepEqual(row, ['pr', 'merge', '7', '--squash', '--body', '']);
  rmSync(root, { recursive: true, force: true });
});

test('add migrates settings once and registers the project', async () => {
  const home = mkdtempSync(join(tmpdir(), 'rt-add-home-'));
  const repo = mkdtempSync(join(tmpdir(), 'rt-add-repo-'));
  mkdirSync(join(repo, '.roundtable'), { recursive: true });
  execFileSync('git', ['init', '-q'], { cwd: repo });
  execFileSync('git', ['remote', 'add', 'origin', 'https://github.com/acme/widget.git'], { cwd: repo });
  writeFileSync(join(repo, '.roundtable', 'settings.json'), JSON.stringify({
    version: 1,
    e2e: { command: 'node scripts/check.mjs', timeoutMs: 1, checkName: 'e2e' },
    roles: {
      implementer: { mode: 'dispatch', harness: 'grok', model: 'composer-2.5' },
      reviewer: { mode: 'dispatch', harness: 'grok', model: 'composer-2.5' },
      fixer: { mode: 'dispatch', harness: 'grok', model: 'composer-2.5' },
    },
    merge: { safetyPaths: ['docs/design/v2.md'], requiredChecks: ['check'] },
  }));
  const lines = [];
  const code = await main(['add', repo], {
    home,
    cwd: repo,
    stdout: { write: (text) => { lines.push(String(text)); } },
    stderr: { write: () => {} },
  });
  assert.equal(code, 0, lines.join(''));
  assert.match(lines.join(''), /registered acme\/widget/);
  assert.match(lines.join(''), /wrote \.solosteward\.yml/);
  const yml = readFileSync(join(repo, '.solosteward.yml'), 'utf8');
  assert.match(yml, /node scripts\/check\.mjs/);
  assert.match(yml, /composer-2\.5/);
  const registry = JSON.parse(readFileSync(join(home, '.solosteward', 'registry.json'), 'utf8'));
  assert.equal(registry.projects[0].slug, 'acme__widget');
  assert.equal(registry.projects[0].checkout.includes(repo) || registry.projects[0].checkout === repo, true);
  rmSync(home, { recursive: true, force: true });
  rmSync(repo, { recursive: true, force: true });
});

test('an ask times out to the default and a split files linked children', async () => {
  const ask = { question: 'Ship the migration?', options: ['continue', 'block'], defaultOption: 'block', timeout: '1h' };
  const text = formatAsk(ask);
  assert.deepEqual(text.split('\n'), [
    'Question: Ship the migration?',
    'Options: continue | block',
    'Default: block',
    'Timeout: 1h',
  ]);
  assert.deepEqual(parseAsk(text).defaultOption, 'block');
  const issue = {
    number: 20,
    title: 'Split me',
    body: 'Parent requirement',
    labels: ['rt:requirement', 'rt:go', 'rt:ask'],
    state: 'open',
  };
  const comments = [{ number: 20, body: text, createdAt: '2020-01-01T00:00:00.000Z' }];
  const forge = {
    async listIssues() { return [issue]; },
    async listComments(number) { return comments.filter((row) => row.number === number); },
    async comment(_number, body) { comments.push({ number: 20, body, createdAt: '2026-01-01T00:00:00.000Z' }); },
    async addLabels(_number, labels) { issue.labels.push(...labels); },
    async removeLabels(_number, labels) { issue.labels = issue.labels.filter((label) => !labels.includes(label)); },
    async createIssue() { throw new Error('not in this test'); },
  };
  const settled = await settleAsks(forge, Date.parse('2026-06-01T00:00:00.000Z'));
  assert.equal(settled, 1);
  assert.equal(issue.labels.includes('rt:ask'), false);
  assert.equal(issue.labels.includes('ss:blocked'), true);
  assert.match(comments.at(-1).body, /Resolved: default/);

  const parent = {
    number: 30,
    title: 'Requirement',
    body: 'Split the queue',
    labels: ['rt:requirement', 'rt:go'],
    state: 'open',
  };
  const created = [];
  const payload = JSON.stringify({
    children: [{ title: 'Child A', body: 'Do the small change.', files: ['runtime/a.ts'] }],
  });
  const splitForge = {
    async listIssues() { return [parent, ...created]; },
    async createIssue(input) {
      const child = { number: 31, title: input.title, body: input.body, labels: [...input.labels], state: 'open' };
      created.push(child);
      return { number: 31 };
    },
    async removeLabels(_number, labels) { parent.labels = parent.labels.filter((label) => !labels.includes(label)); },
    async addLabels() {},
    async comment() {},
    async listComments() { return []; },
  };
  const harness = {
    name: 'command',
    supportsJsonSchema: false,
    async run() {
      return {
        result: {
          runId: 'split-1',
          status: 'ok',
          verdict: null,
          head: null,
          artifacts: [],
          evidence: [payload],
          usage: { input: 1, output: 1, parseOk: true },
        },
        retryable: false,
        tokens: { input: 1, output: 1, thinking: 0, cacheRead: 0, total: 2 },
      };
    },
  };
  const config = defaultProjectConfig();
  config.roles.splitter = { harness: 'command', model: 'any-model', command: 'fake' };
  const filed = await splitOpenRequirements({ config, forge: splitForge, harness, worktree: tmpdir() });
  assert.equal(filed, 1);
  assert.equal(parent.labels.includes('rt:go'), false);
  assert.equal(parent.labels.includes('rt:requirement'), true);
  assert.equal(created[0].labels.includes('ss:go'), true);
  assert.match(created[0].body, /Parent: #30/);
  assert.match(created[0].body, /runtime\/a\.ts/);
  assert.match(childBody(30, { title: 'Child A', body: 'x', files: ['runtime/a.ts'] }), /Files: runtime\/a\.ts/);
});

test('a pin that fails its start budget rolls back and reports the merged issue', async () => {
  const home = mkdtempSync(join(tmpdir(), 'rt-pin-home-'));
  const releases = join(home, 'releases');
  mkdirSync(join(releases, 'bbbb', 'bin'), { recursive: true });
  writeFileSync(join(releases, 'bbbb', 'bin', 'roundtable.ts'), '#!/usr/bin/env node\n');
  await writePreviousSha(releases, 'aaaa');
  await writeActiveSha(releases, 'bbbb');
  await writePendingPin(home, { sha: 'bbbb', slug: 'acme__widget', issue: 11 });
  const startsAt = join(home, '.solosteward', 'supervisor-starts');
  for (let i = 0; i < 5; i += 1) await recordSupervisedStart(startsAt);
  const seen = [];
  const env = { ...process.env, SOLOSTEWARD_SUPERVISOR: 'launchd' };
  const code = await supervise({
    home,
    env,
    entryPath: join(releases, 'bbbb', 'bin', 'roundtable.ts'),
    releasesRoot: releases,
    once: true,
    upgradeForge: {
      async defaultBranchHead() { return 'aaaa'; },
      async createIssue() { return { number: 99 }; },
    },
    onRollback: async (pending) => { seen.push(pending); },
  });
  assert.equal(code, UPGRADE_RESTART_EXIT);
  assert.equal(seen[0].issue, 11);
  assert.equal(await readActiveSha(releases), 'aaaa');
  rmSync(home, { recursive: true, force: true });
});

function makeHarnessConfig(overrides = {}) {
  const config = defaultProjectConfig();
  config.checkCommand = '';
  config.lanes = 1;
  config.maxFixRounds = 3;
  config.checkTimeoutSec = 600;
  config.requiredChecks = ['ci'];
  for (const name of ['implementer', 'reviewer', 'fixer', 'splitter']) {
    config.roles[name] = { harness: 'command', model: 'fake-model', command: 'fake-harness', effort: 'low' };
  }
  return { ...config, ...overrides };
}

test('lane in fix stage with persisted lastFailure passes saved excerpt to fixer in a fresh runLaneCycle', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'rt-last-failure-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const state = emptyState(1);
  const config = makeHarnessConfig();
  const issue = {
    number: 1029,
    title: 'Persist failure context',
    body: 'Fix the failing check.',
    labels: ['rt:go', 'rt:wip'],
    state: 'open',
    createdAt: '2026-12-11T00:00:00.000Z',
  };
  state.lanes[0] = {
    ...state.lanes[0],
    issue: 1029,
    title: issue.title,
    stage: 'fix',
    fixRound: 1,
    failedRounds: 0,
    startedAt: '2026-12-11T00:00:00.000Z',
    pr: null,
    head: 'sha-before',
    reviewedHead: null,
    lastFailure: {
      stage: 'local-check',
      kind: 'local-check',
      excerpt: 'AssertionError: expected 42 to equal 43',
      head: 'sha-before',
      at: '2026-12-11T00:00:00.000Z',
    },
  };

  const prompts = [];
  let openedPull = false;
  const forge = {
    async listIssues() { return [issue]; },
    async addLabels() {},
    async removeLabels() {},
    async comment() {},
    async listComments() { return []; },
    async closeIssue() {},
    async findPull() {
      if (!openedPull) return null;
      return { number: 1030, branch: 'rt/1029', headSha: 'sha-fixed', merged: false, body: 'Closes #1029\n' };
    },
    async openPull() { openedPull = true; return { number: 1030 }; },
    async checks() { return [{ name: 'ci', status: 'queued', conclusion: null, runId: 'ci-1' }]; },
    async failedLog() { return ''; },
    async merge() {},
    async defaultBranch() { return 'main'; },
    async defaultHead() { return 'sha-main'; },
    async createIssue() { throw new Error('unexpected createIssue'); },
    async diff() { return ''; },
  };
  const git = {
    async ensureWorktree() { return root; },
    async head() { return 'sha-fixed'; },
    async ahead() { return true; },
    async changedFiles() { return []; },
    async commitAll() { return 'sha-fixed'; },
    async diff() { return 'diff --git a/a.ts b/a.ts\n+ok\n'; },
    async pushLane() {},
    async updateFromDefault() { return { status: 'clean', head: 'sha-fixed' }; },
  };
  const spawn = fakeSpawn((call) => {
    prompts.push(call.options.env.SOLOSTEWARD_PROMPT);
    return { code: 0, stdout: JSON.stringify(okResult().structured_output) };
  });

  await runLaneCycle({ config, forge, git, spawn, state, save: async () => {} });

  assert.equal(prompts.length, 1);
  assert.match(prompts[0], /AssertionError: expected 42 to equal 43/);
});

test('reconcile() of an open PR with red CI and fixRound > 0 passes failed-check summary to fixer', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'rt-reconcile-red-'));
  const home = mkdtempSync(join(tmpdir(), 'rt-reconcile-home-'));
  t.after(() => {
    rmSync(root, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
  });

  const state = emptyState(1);
  const config = makeHarnessConfig();
  const issue = {
    number: 1031,
    title: 'Reconcile red CI',
    body: 'Fix red CI.',
    labels: ['rt:go', 'rt:wip'],
    state: 'open',
    createdAt: '2026-12-11T00:00:00.000Z',
  };
  state.lanes[0] = {
    ...state.lanes[0],
    issue: 1031,
    title: issue.title,
    stage: 'ci-wait',
    fixRound: 1,
    failedRounds: 0,
    startedAt: '2026-12-11T00:00:00.000Z',
    pr: 1032,
    head: 'sha-old',
    reviewedHead: null,
  };

  const prompts = [];
  let headSha = 'sha-old';
  const forge = {
    async listIssues() { return [issue]; },
    async addLabels() {},
    async removeLabels() {},
    async comment() {},
    async listComments() { return []; },
    async closeIssue() {},
    async findPull() {
      return { number: 1032, branch: 'rt/1031', headSha, merged: false, body: 'Closes #1031\n' };
    },
    async openPull() { throw new Error('unexpected openPull'); },
    async checks(sha) {
      if (sha === 'sha-old') return [{ name: 'ci', status: 'completed', conclusion: 'failure', runId: 'run-red-1' }];
      return [{ name: 'ci', status: 'queued', conclusion: null, runId: 'run-2' }];
    },
    async failedLog() {
      return `${'pass'}word=hunter2\n${'ghp_'}SECRETTOKEN123456\nTypeError: boom at line 9`;
    },
    async merge() {},
    async defaultBranch() { return 'main'; },
    async defaultHead() { return 'sha-main'; },
    async createIssue() { throw new Error('unexpected createIssue'); },
    async diff() { return ''; },
  };
  const git = {
    async ensureWorktree() { return root; },
    async head() { return headSha; },
    async ahead() { return true; },
    async changedFiles() { return []; },
    async commitAll() { headSha = 'sha-fixed'; return headSha; },
    async diff() { return 'diff --git a/a.ts b/a.ts\n+ok\n'; },
    async pushLane() {},
    async updateFromDefault() { return { status: 'clean', head: headSha }; },
  };
  const spawn = fakeSpawn((call) => {
    prompts.push(call.options.env.SOLOSTEWARD_PROMPT);
    return { code: 0, stdout: JSON.stringify(okResult().structured_output) };
  });

  await runLaneCycle({
    config,
    forge,
    git,
    spawn,
    state,
    save: async () => {},
    home,
    slug: 'acme__widget',
  });

  assert.equal(prompts.length, 1);
  assert.match(prompts[0], /TypeError: boom at line 9/);
  assert.doesNotMatch(prompts[0], /hunter2/);
  assert.doesNotMatch(prompts[0], new RegExp(`${'ghp_'}SECRETTOKEN123456`));
  const runsText = readFileSync(join(projectDir(home, 'acme__widget'), 'logs', 'runs.jsonl'), 'utf8');
  assert.doesNotMatch(runsText, /hunter2/);
  assert.doesNotMatch(runsText, new RegExp(`${'ghp_'}SECRETTOKEN123456`));
});

test('runs.jsonl records implement, local-check, fix, review receipts and timeout block reason', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'rt-receipts-ws-'));
  const home = mkdtempSync(join(tmpdir(), 'rt-receipts-home-'));
  t.after(() => {
    rmSync(root, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
  });

  const config = makeHarnessConfig({ checkCommand: 'fake-check' });
  const issue = {
    number: 1033,
    title: 'Receipt lifecycle',
    body: 'Track all receipts.',
    labels: ['rt:go'],
    state: 'open',
    createdAt: '2026-12-11T00:00:00.000Z',
  };
  const state = emptyState(1);

  let clock = Date.parse('2026-12-11T00:00:00.000Z');
  const now = () => {
    clock += 25;
    return clock;
  };

  let currentHead = 'sha-base';
  let prOpened = false;
  let prMerged = false;
  const comments = [];
  const forge = {
    async listIssues() { return [issue]; },
    async addLabels(_n, labels) { for (const l of labels) if (!issue.labels.includes(l)) issue.labels.push(l); },
    async removeLabels(_n, labels) { issue.labels = issue.labels.filter((l) => !labels.includes(l)); },
    async comment(_n, body) { comments.push(body); },
    async listComments() { return []; },
    async closeIssue() {},
    async findPull() {
      if (!prOpened) return null;
      return {
        number: 1034,
        branch: 'rt/1033',
        headSha: currentHead,
        merged: prMerged,
        body: 'Closes #1033\n',
        mergeable: 'MERGEABLE',
        mergeStateStatus: 'CLEAN',
      };
    },
    async openPull() { prOpened = true; return { number: 1034 }; },
    async checks() { return [{ name: 'ci', status: 'completed', conclusion: 'success', runId: 'ci-1' }]; },
    async failedLog() { return ''; },
    async merge() { prMerged = true; issue.state = 'closed'; },
    async defaultBranch() { return 'main'; },
    async defaultHead() { return 'sha-main'; },
    async createIssue() { throw new Error('unexpected createIssue'); },
    async diff() { return 'diff --git a/a.ts b/a.ts\n+ok\n'; },
  };
  const git = {
    async ensureWorktree() { return root; },
    async head() { return currentHead; },
    async ahead() { return currentHead !== 'sha-base'; },
    async changedFiles() { return []; },
    async commitAll(_wt, msg) {
      currentHead = msg.includes('fix') ? 'sha-fix' : 'sha-impl';
      return currentHead;
    },
    async diff() { return 'diff --git a/a.ts b/a.ts\n+ok\n'; },
    async pushLane() {},
    async updateFromDefault() { return { status: 'clean', head: currentHead }; },
  };

  let stepNum = 0;
  const spawn = fakeSpawn((call) => {
    stepNum += 1;
    if (call.command === 'sh') {
      // First local-check fails with secret in output, second passes
      const firstCheck = stepNum === 3;
      return firstCheck
        ? { code: 2, stdout: `${'Bearer'} super-secret-token\ntest failed`, stderr: '' }
        : { code: 0, stdout: 'ok', stderr: '' };
    }
    const prompt = call.options.env.SOLOSTEWARD_PROMPT;
    if (prompt.startsWith('Role: implementer') && stepNum === 1) {
      return {
        code: 0,
        stdout: JSON.stringify({
          ...okResult().structured_output,
          runId: 'impl-fail',
          status: 'error',
          verdict: null,
          evidence: [`${'sk-'}secretvalue12345 failed`],
        }),
      };
    }
    if (prompt.startsWith('Role: implementer')) {
      return { code: 0, stdout: JSON.stringify({ ...okResult().structured_output, runId: 'impl-ok', verdict: null }) };
    }
    if (prompt.startsWith('Role: fixer')) {
      return { code: 0, stdout: JSON.stringify({ ...okResult().structured_output, runId: 'fix-ok', verdict: null }) };
    }
    return { code: 0, stdout: JSON.stringify({ ...okResult().structured_output, runId: 'rev-ok', verdict: 'pass', evidence: ['runtime/lanes.ts:1 checked'] }) };
  });

  // Cycle 1: implementer errors -> pauses
  await runLaneCycle({ config, forge, git, spawn, state, save: async () => {}, now, home, slug: 'acme__widget' });
  assert.equal(state.lanes[0].lastFailure?.stage, 'implement');
  assert.equal(state.lanes[0].lastFailure?.kind, 'error');

  // Cycle 2: implementer ok -> local-check fails -> fixer ok -> local-check ok -> PR -> CI green -> review pass -> merge -> release
  await runLaneCycle({ config, forge, git, spawn, state, save: async () => {}, now, home, slug: 'acme__widget' });
  assert.equal(state.lanes[0].lastFailure, undefined);

  const lines = readFileSync(join(projectDir(home, 'acme__widget'), 'logs', 'runs.jsonl'), 'utf8')
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line));
  assert.equal(lines.length, 6);
  assert.deepEqual(
    lines.map((row) => [row.stage, row.role, row.status, row.headBefore, row.headAfter, row.checkExit]),
    [
      ['implement', 'implementer', 'error', 'sha-base', 'sha-base', null],
      ['implement', 'implementer', 'ok', 'sha-base', 'sha-impl', null],
      ['local-check', 'local-check', 'error', 'sha-impl', 'sha-impl', 2],
      ['fix', 'fixer', 'ok', 'sha-impl', 'sha-fix', null],
      ['local-check', 'local-check', 'ok', 'sha-fix', 'sha-fix', 0],
      ['review', 'reviewer', 'ok', 'sha-fix', 'sha-fix', null],
    ],
  );
  for (const row of lines) {
    assert.equal(typeof row.durationMs, 'number');
    assert.ok(row.durationMs >= 0);
    assert.ok(row.excerpt.length <= 500);
    assert.equal(row.slug, 'acme__widget');
    assert.equal(row.issue, 1033);
  }
  const rawJsonl = readFileSync(join(projectDir(home, 'acme__widget'), 'logs', 'runs.jsonl'), 'utf8');
  assert.doesNotMatch(rawJsonl, new RegExp(`${'sk-'}secretvalue12345`));
  assert.doesNotMatch(rawJsonl, /super-secret-token/);

  // Timeout 3 times -> blocked note includes timeout
  const timeoutIssue = {
    number: 1035,
    title: 'Timeout issue',
    body: 'Times out.',
    labels: ['rt:go'],
    state: 'open',
    createdAt: '2026-12-11T00:00:00.000Z',
  };
  const timeoutState = emptyState(1);
  const timeoutComments = [];
  const timeoutForge = {
    ...forge,
    async listIssues() { return [timeoutIssue]; },
    async addLabels(_n, labels) { for (const l of labels) if (!timeoutIssue.labels.includes(l)) timeoutIssue.labels.push(l); },
    async removeLabels(_n, labels) { timeoutIssue.labels = timeoutIssue.labels.filter((l) => !labels.includes(l)); },
    async comment(_n, body) { timeoutComments.push(body); },
    async findPull() { return null; },
  };
  const timeoutGit = {
    ...git,
    async head() { return 'sha-base'; },
    async ahead() { return false; },
  };
  const timeoutSpawn = fakeSpawn(() => ({
    code: 0,
    stdout: JSON.stringify({
      ...okResult().structured_output,
      runId: 'impl-timeout',
      status: 'timeout',
      verdict: null,
      evidence: ['timed out'],
    }),
  }));

  for (let i = 0; i < 3; i += 1) {
    await runLaneCycle({
      config,
      forge: timeoutForge,
      git: timeoutGit,
      spawn: timeoutSpawn,
      state: timeoutState,
      save: async () => {},
      now,
      home,
      slug: 'acme__timeout',
    });
  }
  assert.equal(timeoutComments.length, 1);
  assert.match(timeoutComments[0], /^<!-- ss:note -->/);
  assert.match(timeoutComments[0], /timeout after 600s/);
  const timeoutRuns = readFileSync(join(projectDir(home, 'acme__timeout'), 'logs', 'runs.jsonl'), 'utf8')
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line));
  assert.equal(timeoutRuns.length, 3);
  assert.ok(timeoutRuns.every((row) => row.status === 'timeout' && row.role === 'implementer' && row.checkExit === null));

  // appendRunReceipt never throws when logs path cannot be created
  const badHome = mkdtempSync(join(tmpdir(), 'rt-bad-receipt-'));
  t.after(() => rmSync(badHome, { recursive: true, force: true }));
  mkdirSync(projectDir(badHome, 'bad__slug'), { recursive: true });
  writeFileSync(join(projectDir(badHome, 'bad__slug'), 'logs'), 'not-a-directory');
  await appendRunReceipt(badHome, 'bad__slug', timeoutRuns[0]);
});

test('per-role timeouts fall back to checkTimeoutSec and override independently', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'rt-role-timeouts-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const makeForge = (issue, stateRef) => ({
    async listIssues() { return [issue]; },
    async addLabels(_n, labels) { for (const l of labels) if (!issue.labels.includes(l)) issue.labels.push(l); },
    async removeLabels(_n, labels) { issue.labels = issue.labels.filter((l) => !labels.includes(l)); },
    async comment() {},
    async listComments() { return []; },
    async closeIssue() { issue.state = 'closed'; },
    async findPull() {
      if (!stateRef.prOpened) return null;
      return {
        number: 55,
        branch: `ss/${issue.number}`,
        headSha: stateRef.head,
        merged: stateRef.merged,
        body: `Closes #${issue.number}\n`,
        mergeable: 'MERGEABLE',
        mergeStateStatus: 'CLEAN',
      };
    },
    async openPull() { stateRef.prOpened = true; return { number: 55 }; },
    async checks() { return [{ name: 'ci', status: 'completed', conclusion: 'success', runId: 'ci-1' }]; },
    async failedLog() { return ''; },
    async merge() { stateRef.merged = true; },
    async defaultBranch() { return 'main'; },
    async defaultHead() { return 'sha-main'; },
    async createIssue() { return { number: 99 }; },
    async diff() { return 'diff --git a/a.ts b/a.ts\n+ok\n'; },
  });

  const makeGit = (stateRef) => ({
    async ensureWorktree() { return root; },
    async head() { return stateRef.head; },
    async ahead() { return stateRef.head !== 'sha-base'; },
    async changedFiles() { return []; },
    async commitAll(_wt, msg) {
      stateRef.head = msg.includes('fix') ? 'sha-fix' : 'sha-impl';
      return stateRef.head;
    },
    async diff() { return 'diff --git a/a.ts b/a.ts\n+ok\n'; },
    async pushLane() {},
    async updateFromDefault() { return { status: 'clean', head: stateRef.head }; },
    async status() { return { dirty: [], stat: '' }; },
  });

  // 1. Only checkTimeoutSec: 600 configured -> all roles get 600s
  {
    const stateRef = { head: 'sha-base', prOpened: false, merged: false };
    const issue = {
      number: 101,
      title: 'Default timeouts',
      body: 'Files: a.ts',
      labels: ['rt:go'],
      state: 'open',
      createdAt: '2026-12-11T00:00:00.000Z',
    };
    const state = emptyState(1);
    const config = makeHarnessConfig({ checkCommand: 'true', checkTimeoutSec: 600 });
    for (const name of ['implementer', 'reviewer', 'fixer', 'splitter']) {
      config.roles[name] = { ...config.roles[name], command: 'fake-harness --timeout {timeout}' };
    }
    const timeouts = [];
    let checkCallCount = 0;
    const spawn = fakeSpawn((call) => {
      if (call.command === 'sh') {
        checkCallCount += 1;
        return checkCallCount === 1 ? { code: 1, stdout: 'fail', stderr: '' } : { code: 0, stdout: 'ok', stderr: '' };
      }
      const prompt = call.options.env.SOLOSTEWARD_PROMPT;
      const role = prompt.startsWith('Role: implementer')
        ? 'implementer'
        : prompt.startsWith('Role: fixer')
          ? 'fixer'
          : 'reviewer';
      const timeoutIdx = call.args.indexOf('--timeout');
      timeouts.push([role, timeoutIdx >= 0 ? call.args[timeoutIdx + 1] : undefined]);
      return {
        code: 0,
        stdout: JSON.stringify({
          ...okResult().structured_output,
          runId: role === 'reviewer' ? 'rev-1' : `${role}-1`,
          verdict: role === 'reviewer' ? 'pass' : null,
          evidence: role === 'reviewer' ? ['a.ts:1 checked'] : [],
        }),
      };
    });
    await runLaneCycle({ config, forge: makeForge(issue, stateRef), git: makeGit(stateRef), spawn, state, save: async () => {} });
    assert.deepEqual(timeouts, [
      ['implementer', '600'],
      ['fixer', '600'],
      ['reviewer', '600'],
    ]);

    const splitIssue = {
      number: 102,
      title: 'Split default timeout',
      body: 'Split me',
      labels: ['rt:requirement', 'rt:go'],
      state: 'open',
      createdAt: '2026-12-11T00:00:00.000Z',
    };
    const splitTimeouts = [];
    const splitSpawn = fakeSpawn((call) => {
      const timeoutIdx = call.args.indexOf('--timeout');
      splitTimeouts.push(timeoutIdx >= 0 ? call.args[timeoutIdx + 1] : undefined);
      return {
        code: 0,
        stdout: JSON.stringify({
          ...okResult().structured_output,
          verdict: null,
          evidence: [JSON.stringify({ children: [], ask: null })],
        }),
      };
    });
    const splitAdapter = createHarness({ role: config.roles.splitter, spawn: splitSpawn });
    await splitOpenRequirements({
      config,
      forge: { ...makeForge(splitIssue, stateRef), listIssues: async () => [splitIssue] },
      harness: splitAdapter,
      worktree: root,
    });
    assert.deepEqual(splitTimeouts, ['600']);
  }

  // 2. Role timeouts configured -> implementer gets 1800, fixer gets 900, reviewer gets 300, localCheck keeps 600
  {
    const stateRef = { head: 'sha-base', prOpened: false, merged: false };
    const issue = {
      number: 103,
      title: 'Custom role timeouts',
      body: 'Files: a.ts',
      labels: ['rt:go'],
      state: 'open',
      createdAt: '2026-12-11T00:00:00.000Z',
    };
    const state = emptyState(1);
    const config = makeHarnessConfig({
      checkCommand: 'true',
      checkTimeoutSec: 600,
      implementTimeoutSec: 1800,
      fixTimeoutSec: 900,
      reviewTimeoutSec: 300,
    });
    for (const name of ['implementer', 'reviewer', 'fixer', 'splitter']) {
      config.roles[name] = { ...config.roles[name], command: 'fake-harness --timeout {timeout}' };
    }
    const timeouts = [];
    let checkCallCount = 0;
    const origSetTimeout = globalThis.setTimeout;
    const checkSetTimeoutMs = [];
    globalThis.setTimeout = (fn, ms, ...args) => {
      if (ms === 600_000) checkSetTimeoutMs.push(ms);
      return origSetTimeout(fn, ms, ...args);
    };
    try {
      const spawn = fakeSpawn((call) => {
        if (call.command === 'sh') {
          checkCallCount += 1;
          return checkCallCount === 1 ? { code: 1, stdout: 'fail', stderr: '' } : { code: 0, stdout: 'ok', stderr: '' };
        }
        const prompt = call.options.env.SOLOSTEWARD_PROMPT;
        const role = prompt.startsWith('Role: implementer')
          ? 'implementer'
          : prompt.startsWith('Role: fixer')
            ? 'fixer'
            : 'reviewer';
        const timeoutIdx = call.args.indexOf('--timeout');
        timeouts.push([role, timeoutIdx >= 0 ? call.args[timeoutIdx + 1] : undefined]);
        return {
          code: 0,
          stdout: JSON.stringify({
            ...okResult().structured_output,
            runId: role === 'reviewer' ? 'rev-2' : `${role}-2`,
            verdict: role === 'reviewer' ? 'pass' : null,
            evidence: role === 'reviewer' ? ['a.ts:1 checked'] : [],
          }),
        };
      });
      await runLaneCycle({ config, forge: makeForge(issue, stateRef), git: makeGit(stateRef), spawn, state, save: async () => {} });
    } finally {
      globalThis.setTimeout = origSetTimeout;
    }
    assert.deepEqual(timeouts, [
      ['implementer', '1800'],
      ['fixer', '900'],
      ['reviewer', '300'],
    ]);
    assert.ok(checkSetTimeoutMs.length >= 2, 'localCheck must still use checkTimeoutSec (600s)');
  }
});

test('implementer retry carries dirty worktree context after timeout and stays unchanged when clean', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'rt-resume-dirty-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const runAttemptPair = async (dirtyStatus) => {
    const issue = {
      number: 1031,
      title: 'Carry dirty edits',
      body: 'Files: runtime/lanes.ts',
      labels: ['rt:go'],
      state: 'open',
      createdAt: '2026-12-11T00:00:00.000Z',
    };
    const state = emptyState(1);
    const config = makeHarnessConfig({ checkCommand: 'true', implementTimeoutSec: 1800 });
    let head = 'sha-base';
    const prompts = [];
    const forge = {
      async listIssues() { return [issue]; },
      async addLabels(_n, labels) { for (const l of labels) if (!issue.labels.includes(l)) issue.labels.push(l); },
      async removeLabels(_n, labels) { issue.labels = issue.labels.filter((l) => !labels.includes(l)); },
      async comment() {},
      async listComments() { return []; },
      async closeIssue() {},
      async findPull() { return null; },
      async openPull() { return { number: 1 }; },
      async checks() { return [{ name: 'ci', status: 'queued', conclusion: null, runId: 'ci-1' }]; },
      async failedLog() { return ''; },
      async merge() {},
      async defaultBranch() { return 'main'; },
      async defaultHead() { return 'sha-main'; },
      async createIssue() { throw new Error('unexpected'); },
      async diff() { return ''; },
    };
    const git = {
      async ensureWorktree() { return root; },
      async head() { return head; },
      async ahead() { return head !== 'sha-base'; },
      async changedFiles() { return []; },
      async commitAll() { head = 'sha-impl'; return head; },
      async diff() { return ''; },
      async pushLane() {},
      async updateFromDefault() { return { status: 'clean', head }; },
      async status() { return dirtyStatus; },
    };
    const spawn = fakeSpawn((call) => {
      if (call.command === 'sh') return { code: 0, stdout: 'ok', stderr: '' };
      const prompt = call.options.env.SOLOSTEWARD_PROMPT;
      if (prompt.startsWith('Role: implementer')) {
        prompts.push(prompt);
        if (prompts.length === 1) {
          return {
            code: 0,
            stdout: JSON.stringify({
              ...okResult().structured_output,
              runId: 'impl-timeout',
              status: 'timeout',
              verdict: null,
              evidence: ['timed out'],
            }),
          };
        }
        return { code: 0, stdout: JSON.stringify({ ...okResult().structured_output, runId: 'impl-ok', verdict: null }) };
      }
      return { code: 0, stdout: JSON.stringify({ ...okResult().structured_output, runId: 'rev-ok', verdict: 'pass', evidence: ['runtime/lanes.ts:1 checked'] }) };
    });

    await runLaneCycle({ config, forge, git, spawn, state, save: async () => {} });
    await runLaneCycle({ config, forge, git, spawn, state, save: async () => {} });
    return prompts;
  };

  const dirtyPrompts = await runAttemptPair({
    dirty: [' M runtime/lanes.ts', '?? runtime/new-helper.ts'],
    stat: ' runtime/lanes.ts | 12 +++++++-----\n 1 file changed, 7 insertions(+), 5 deletions(-)',
  });
  assert.equal(dirtyPrompts.length, 2);
  assert.match(dirtyPrompts[1], /timeout after 1800s/);
  assert.match(dirtyPrompts[1], /runtime\/lanes\.ts/);
  assert.match(dirtyPrompts[1], /runtime\/new-helper\.ts/);
  assert.match(dirtyPrompts[1], /Continue from the existing worktree changes\. Do not start over\./);

  const cleanPrompts = await runAttemptPair({ dirty: [], stat: '' });
  assert.equal(cleanPrompts.length, 2);
  assert.equal(cleanPrompts[1], cleanPrompts[0]);
});

test('ProjectConfig round-trips role timeouts, ignores invalid values, and repo .solosteward.yml sets implementTimeoutSec', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'rt-cfg-timeouts-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const cfg = defaultProjectConfig();
  cfg.implementTimeoutSec = 1800;
  cfg.fixTimeoutSec = 900;
  cfg.reviewTimeoutSec = 300;
  await writeProjectConfig(dir, cfg);
  const loaded = await loadProjectConfig(dir);
  assert.equal(loaded.implementTimeoutSec, 1800);
  assert.equal(loaded.fixTimeoutSec, 900);
  assert.equal(loaded.reviewTimeoutSec, 300);

  writeFileSync(join(dir, '.solosteward.yml'), [
    'checkTimeoutSec: 0',
    'implementTimeoutSec: -10',
    'fixTimeoutSec: 0',
    'reviewTimeoutSec: "fast"',
    'lanes: 1',
  ].join('\n'));
  const invalidLoaded = await loadProjectConfig(dir);
  assert.equal(invalidLoaded.checkTimeoutSec, 600);
  assert.equal(invalidLoaded.implementTimeoutSec, undefined);
  assert.equal(invalidLoaded.fixTimeoutSec, undefined);
  assert.equal(invalidLoaded.reviewTimeoutSec, undefined);
  assert.doesNotMatch(formatProjectConfig(invalidLoaded), /implementTimeoutSec|fixTimeoutSec|reviewTimeoutSec/);

  const repoCfg = await loadProjectConfig(repoRoot);
  assert.equal(repoCfg.implementTimeoutSec, 1800);
  assert.equal(repoCfg.fixTimeoutSec, undefined);
  assert.equal(repoCfg.reviewTimeoutSec, undefined);
});

test('createGitClient().status reports dirty files and clipped diff stat on a real git worktree', async (t) => {
  const repo = mkdtempSync(join(tmpdir(), 'rt-git-status-'));
  t.after(() => rmSync(repo, { recursive: true, force: true }));

  execFileSync('git', ['init'], { cwd: repo });
  execFileSync('git', ['config', 'user.email', 'test@invalid'], { cwd: repo });
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repo });
  writeFileSync(join(repo, 'tracked.txt'), 'line1\n');
  execFileSync('git', ['add', 'tracked.txt'], { cwd: repo });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: repo });

  const gitClient = await createGitClient({ workspace: repo });
  const clean = await gitClient.status(repo);
  assert.deepEqual(clean, { dirty: [], stat: '' });

  writeFileSync(join(repo, 'tracked.txt'), 'line1\nline2\n');
  writeFileSync(join(repo, 'untracked.txt'), 'hello\n');
  const dirty = await gitClient.status(repo);
  assert.ok(dirty.dirty.some((line) => line.includes('tracked.txt')));
  assert.ok(dirty.dirty.some((line) => line.includes('untracked.txt')));
  assert.match(dirty.stat, /tracked\.txt/);
  assert.ok(dirty.dirty.join('\n').length <= 1500);
  assert.ok(dirty.stat.length <= 1500);
});

test('postAsk, settleAsks, and splitOpenRequirements handle ss:* labels and ignore ss:note comments', async () => {
  const issue = {
    number: 40,
    title: 'SS Ask',
    body: 'Parent requirement',
    labels: ['ss:requirement', 'ss:go', 'rt:go'],
    state: 'open',
  };
  const comments = [];
  const forge = {
    async listIssues() { return [issue]; },
    async listComments(number) { return comments.filter((row) => row.number === number); },
    async comment(number, body) { comments.push({ number, body, createdAt: '2020-01-01T00:00:00.000Z' }); },
    async addLabels(_number, labels) { issue.labels.push(...labels); },
    async removeLabels(_number, labels) { issue.labels = issue.labels.filter((label) => !labels.includes(label)); },
    async createIssue() { throw new Error('not in this test'); },
  };
  await postAsk(forge, 40, { question: 'Proceed?', options: ['continue', 'block'], defaultOption: 'block', timeout: '1h' });
  assert.equal(issue.labels.includes('ss:ask'), true);
  comments.push({ number: 40, body: '<!-- ss:note -->\nIgnored note', createdAt: '2020-01-01T00:10:00.000Z' });
  assert.equal(await settleAsks(forge, Date.parse('2020-01-01T00:30:00.000Z')), 0);
  assert.equal(await settleAsks(forge, Date.parse('2026-06-01T00:00:00.000Z')), 1);
  assert.equal(issue.labels.includes('ss:ask'), false);
  assert.equal(issue.labels.includes('ss:blocked'), true);
  assert.equal(issue.labels.includes('ss:go'), false);
  assert.equal(issue.labels.includes('rt:go'), false);

  const parent = {
    number: 41,
    title: 'SS Split',
    body: 'Split me',
    labels: ['ss:requirement', 'ss:go'],
    state: 'open',
  };
  const created = [];
  const splitForge = {
    async listIssues() { return [parent, ...created]; },
    async createIssue(input) {
      const child = { number: 42, title: input.title, body: input.body, labels: [...input.labels], state: 'open' };
      created.push(child);
      return { number: 42 };
    },
    async removeLabels(_number, labels) { parent.labels = parent.labels.filter((label) => !labels.includes(label)); },
    async addLabels() {},
    async comment() {},
    async listComments() { return []; },
  };
  const harness = {
    name: 'command',
    supportsJsonSchema: false,
    async run() {
      return {
        result: {
          runId: 'split-ss',
          status: 'ok',
          verdict: null,
          head: null,
          artifacts: [],
          evidence: [JSON.stringify({ children: [{ title: 'Child SS', body: 'Do work.', files: ['runtime/b.ts'] }] })],
          usage: { input: 1, output: 1, parseOk: true },
        },
        retryable: false,
        tokens: { input: 1, output: 1, thinking: 0, cacheRead: 0, total: 2 },
      };
    },
  };
  const config = defaultProjectConfig();
  config.roles.splitter = { harness: 'command', model: 'any-model', command: 'fake' };
  const filed = await splitOpenRequirements({ config, forge: splitForge, harness, worktree: tmpdir() });
  assert.equal(filed, 1);
  assert.equal(parent.labels.includes('ss:go'), false);
  assert.equal(created[0].labels.includes('ss:go'), true);
});

test('collect appends solosteward timeout prefix to stderr on harness timeout', async () => {
  let killedWith = null;
  const spawn = () => ({
    stdout: { on() {} },
    stderr: { on() {} },
    on() {},
    kill(signal) { killedWith = signal; },
  });
  const collected = await collect(spawn, 'fake-cli', [], {}, 1);
  assert.equal(collected.code, 124);
  assert.equal(killedWith, 'SIGKILL');
  assert.ok(collected.stderr.includes('\nsolosteward: harness timed out'));
  assert.equal(collected.stderr.includes('roundtable: harness timed out'), false);
});

test('settleAsks evaluates replies against the latest ask comment rather than an earlier answered ask', async () => {
  const firstAsk = formatAsk({ question: 'First?', options: ['a', 'b'], defaultOption: 'a', timeout: '1h' });
  const secondAsk = formatAsk({ question: 'Second?', options: ['continue', 'block'], defaultOption: 'continue', timeout: '1h' });
  const issue = {
    number: 50,
    title: 'Second ask after reply',
    body: 'Body',
    labels: ['ss:go', 'ss:ask'],
    state: 'open',
  };
  const comments = [
    { number: 50, body: firstAsk, createdAt: '2026-01-01T00:00:00.000Z' },
    { number: 50, body: 'Answer to first ask', createdAt: '2026-01-01T00:10:00.000Z' },
    { number: 50, body: secondAsk, createdAt: '2026-01-01T02:00:00.000Z' },
  ];
  const forge = {
    async listIssues() { return [issue]; },
    async listComments(number) { return comments.filter((row) => row.number === number); },
    async comment(number, body) { comments.push({ number, body, createdAt: '2026-01-01T03:00:00.000Z' }); },
    async addLabels(_number, labels) { issue.labels.push(...labels); },
    async removeLabels(_number, labels) { issue.labels = issue.labels.filter((label) => !labels.includes(label)); },
    async createIssue() { throw new Error('not in this test'); },
  };

  // Old reply before the second ask must not settle the second ask.
  assert.equal(await settleAsks(forge, Date.parse('2026-01-01T02:30:00.000Z')), 0);
  assert.equal(issue.labels.includes('ss:ask'), true);

  // A new reply after the second ask settles it.
  comments.push({ number: 50, body: 'continue', createdAt: '2026-01-01T02:40:00.000Z' });
  assert.equal(await settleAsks(forge, Date.parse('2026-01-01T02:45:00.000Z')), 1);
  assert.equal(issue.labels.includes('ss:ask'), false);
  assert.equal(comments.some((c) => c.body.startsWith('Resolved:')), false);
});

test('settleAsks evaluates timeout and defaultOption against the latest ask after an earlier timed-out ask', async () => {
  const firstAsk = formatAsk({ question: 'First?', options: ['continue', 'block'], defaultOption: 'block', timeout: '1h' });
  const secondAsk = formatAsk({ question: 'Second?', options: ['continue', 'block'], defaultOption: 'continue', timeout: '2h' });
  const issue = {
    number: 51,
    title: 'Second ask after timeout',
    body: 'Body',
    labels: ['ss:go', 'ss:ask'],
    state: 'open',
  };
  const comments = [
    { number: 51, body: firstAsk, createdAt: '2026-01-01T00:00:00.000Z' },
    { number: 51, body: 'Resolved: default\nblock', createdAt: '2026-01-01T01:00:00.000Z' },
    { number: 51, body: secondAsk, createdAt: '2026-01-01T05:00:00.000Z' },
  ];
  const forge = {
    async listIssues() { return [issue]; },
    async listComments(number) { return comments.filter((row) => row.number === number); },
    async comment(number, body) { comments.push({ number, body, createdAt: '2026-01-01T07:00:00.000Z' }); },
    async addLabels(_number, labels) { issue.labels.push(...labels); },
    async removeLabels(_number, labels) { issue.labels = issue.labels.filter((label) => !labels.includes(label)); },
    async createIssue() { throw new Error('not in this test'); },
  };

  // At T+1h relative to second ask, first ask's 1h timeout must not trigger; second ask has 2h timeout.
  assert.equal(await settleAsks(forge, Date.parse('2026-01-01T06:00:00.000Z')), 0);
  assert.equal(issue.labels.includes('ss:ask'), true);

  // At T+2h relative to second ask, it times out using secondAsk's defaultOption ('continue', not 'block').
  assert.equal(await settleAsks(forge, Date.parse('2026-01-01T07:00:00.000Z')), 1);
  assert.equal(issue.labels.includes('ss:ask'), false);
  assert.equal(issue.labels.includes('ss:blocked'), false);
  assert.equal(issue.labels.includes('ss:go'), true);
  assert.equal(comments.at(-1).body, 'Resolved: default\ncontinue');
});

test('postAsk does not enqueue to inbox when forge.comment or forge.addLabels rejects', async () => {
  const ask = { question: 'Proceed?', options: ['continue', 'block'], defaultOption: 'continue', timeout: '1h' };
  const enqueued = [];
  const inbox = {
    path: null,
    enqueue(entry) {
      enqueued.push(entry);
      return entry;
    },
    list() { return []; },
    pending() { return []; },
    hasPending() { return false; },
    get() { return undefined; },
    reply() { return null; },
    markApplied() { return false; },
  };

  const commentFailForge = {
    async listIssues() { return []; },
    async listComments() { return []; },
    async comment() { throw new Error('comment failed'); },
    async addLabels() {},
    async removeLabels() {},
    async createIssue() { throw new Error('not in this test'); },
  };
  await assert.rejects(() => postAsk(commentFailForge, 52, ask, { inbox }), /comment failed/);
  assert.equal(enqueued.length, 0);

  const labelFailForge = {
    async listIssues() { return []; },
    async listComments() { return []; },
    async comment() {},
    async addLabels() { throw new Error('addLabels failed'); },
    async removeLabels() {},
    async createIssue() { throw new Error('not in this test'); },
  };
  await assert.rejects(() => postAsk(labelFailForge, 52, ask, { inbox }), /addLabels failed/);
  assert.equal(enqueued.length, 0);

  const okForge = {
    async listIssues() { return []; },
    async listComments() { return []; },
    async comment() {},
    async addLabels() {},
    async removeLabels() {},
    async createIssue() { throw new Error('not in this test'); },
  };
  await postAsk(okForge, 52, ask, { inbox });
  assert.equal(enqueued.length, 1);
  assert.equal(enqueued[0].issue, 52);
  assert.equal(enqueued[0].kind, 'ask');
});

test('parseHarnessStdout scans all embedded JSON objects inside envelope response text for RoleResult', () => {
  const roleResult = {
    runId: 'embedded-rr',
    status: 'ok',
    verdict: 'pass',
    head: 'def456',
    artifacts: ['runtime/harness.ts'],
    evidence: ['tests passed'],
    usage: { input: 3, output: 4, parseOk: true },
  };
  const withBracesAndNonRoleJson = JSON.stringify({
    status: 'SUCCESS',
    response: [
      'Checked foo({bar}) and saw {"step":"init"} before finishing.',
      JSON.stringify(roleResult),
    ].join('\n'),
  });
  const parsed = parseHarnessStdout(withBracesAndNonRoleJson, '');
  assert.equal(parsed.result.status, 'ok');
  assert.equal(parsed.result.verdict, 'pass');
  assert.equal(parsed.result.head, 'def456');
  assert.deepEqual(parsed.result.artifacts, ['runtime/harness.ts']);
  assert.deepEqual(parsed.result.evidence, ['tests passed']);
});

test('parseSessionStdout scans past leading brace logs and non-envelope JSON to find the session envelope', () => {
  const stdout = [
    '[debug] init foo({bar})',
    '{"event":"startup","ok":true}',
    JSON.stringify({
      status: 'SUCCESS',
      session_id: 'sess-after-logs',
      response: 'Session reply text',
      usage: { input_tokens: 8, output_tokens: 5, total_tokens: 13 },
    }),
  ].join('\n');
  const parsed = parseSessionStdout(stdout, '', 'fallback-id', 0);
  assert.equal(parsed.ok, true);
  assert.equal(parsed.sessionId, 'sess-after-logs');
  assert.equal(parsed.text, 'Session reply text');
  assert.equal(parsed.tokens.input, 8);
  assert.equal(parsed.tokens.output, 5);
});

test('parseHarnessStdout prefers a later object with a valid RoleResult over an earlier non-RoleResult envelope', () => {
  const roleResult = {
    runId: 'later-rr',
    status: 'ok',
    verdict: null,
    head: 'abc789',
    artifacts: [],
    evidence: ['done'],
    usage: { input: 5, output: 6, parseOk: true },
  };
  const stdout = [
    JSON.stringify({ type: 'assistant', text: 'Working on the task...' }),
    JSON.stringify({ status: 'SUCCESS', structured_output: roleResult }),
  ].join('\n');
  const parsed = parseHarnessStdout(stdout, '');
  assert.equal(parsed.result.status, 'ok');
  assert.equal(parsed.result.head, 'abc789');
  assert.deepEqual(parsed.result.evidence, ['done']);

  const errorOnlyStdout = [
    JSON.stringify({ note: 'non-envelope' }),
    JSON.stringify({ status: 'ERROR', error: 'harness failed' }),
  ].join('\n');
  const errored = parseHarnessStdout(errorOnlyStdout, '');
  assert.equal(errored.result.status, 'error');
  assert.deepEqual(errored.result.evidence, ['harness failed']);
});
