import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { pathToFileURL } from 'node:url';

import { createForgeClient } from '../../runtime/forge-github.ts';
import { countStartsLastHour, formatHeartbeatBody, heartbeatStatePath, maybeWriteHeartbeat } from '../../runtime/heartbeat.ts';
import { CONFIG_REFUSAL, doctor, runLoop } from '../../runtime/pipeline.ts';
import { writeActiveSha } from '../../runtime/upgrade.ts';

function captureStream() {
  const stream = new PassThrough();
  let text = '';
  stream.on('data', (chunk) => { text += chunk.toString(); });
  return { stream, text: () => text };
}

function makeLayout(t) {
  const root = mkdtempSync(join(tmpdir(), 'rt-heartbeat-'));
  const workspace = join(root, 'workspace');
  const releases = join(root, 'releases');
  const binDir = join(releases, 'sha1234', 'bin');
  const pathBin = join(root, 'bin');
  mkdirSync(join(workspace, '.roundtable', 'state'), { recursive: true });
  mkdirSync(binDir, { recursive: true });
  mkdirSync(pathBin, { recursive: true });
  const entryPath = join(binDir, 'roundtable.ts');
  writeFileSync(entryPath, '// entry\n');
  writeFileSync(join(pathBin, 'grok'), '#!/bin/sh\nexit 0\n');
  chmodSync(join(pathBin, 'grok'), 0o755);
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return { root, workspace, releases, entryPath, pathEntries: [pathBin] };
}

function baseSettings(overrides = {}) {
  const role = { mode: 'dispatch', harness: 'grok', model: 'composer-2.5' };
  return {
    version: 1,
    e2e: { command: 'node -e 0', timeoutMs: 600000, checkName: 'e2e' },
    roles: { implementer: role, reviewer: role, fixer: role },
    limits: {
      usageCap: 100000, acceptanceRounds: 3, reviewTimeoutMs: 600000, localCheckMs: 600000,
      pollMs: 300000, cycleDeadlineMs: 3600000, maxTurns: 8, usagePausePercent: 90, implementerAttempts: 3,
    },
    merge: { autoPaths: [], testGlobs: ['test/**'], safetyPaths: [], requiredChecks: ['ci'] },
    upgrade: { follow: false },
    ...overrides,
  };
}

function makeForge(opts = {}) {
  const updates = [];
  return {
    updates,
    async listOpenIssues() { return opts.issues ?? []; },
    async getIssue(number) { return (opts.issues ?? []).find((i) => i.number === number) ?? null; },
    async addComment() {},
    async findPullRequestForBranch() { return null; },
    async createPullRequest() { return { number: 1 }; },
    async updateIssueBody(number, body) {
      if (opts.failWith) throw opts.failWith;
      updates.push({ number, body });
    },
  };
}

test('doctor accepts optional heartbeat.issue and rejects invalid values', async (t) => {
  const layout = makeLayout(t);
  await doctor({
    workspace: layout.workspace,
    entryPath: layout.entryPath,
    settings: baseSettings(),
    pathEntries: layout.pathEntries,
  });
  await doctor({
    workspace: layout.workspace,
    entryPath: layout.entryPath,
    settings: baseSettings({ heartbeat: { issue: 42 } }),
    pathEntries: layout.pathEntries,
  });
  await assert.rejects(
    doctor({
      workspace: layout.workspace,
      entryPath: layout.entryPath,
      settings: baseSettings({ heartbeat: { issue: 0 } }),
      pathEntries: layout.pathEntries,
    }),
    (err) => err.code === CONFIG_REFUSAL,
  );
});

test('when heartbeat.issue is unset, runLoop does nothing', async (t) => {
  const layout = makeLayout(t);
  const forge = makeForge();
  const code = await runLoop({
    workspace: layout.workspace,
    entryPath: layout.entryPath,
    settings: baseSettings(),
    pathEntries: layout.pathEntries,
    forge,
    usagePercent: async () => 12,
    usagePauseAt: new Date('2026-12-08T00:00:00.000Z'),
    stdout: captureStream().stream,
    stderr: captureStream().stream,
  });
  assert.equal(code, 0);
  assert.equal(forge.updates.length, 0);
  assert.equal(existsSync(join(layout.workspace, '.roundtable', 'state', 'heartbeat.json')), false);
});

test('heartbeat writes exact 6-line body with pin, last_poll, eligible, claim, usage, and starts_last_hour', async (t) => {
  const layout = makeLayout(t);
  await writeActiveSha(layout.releases, 'deadbeef1234');
  const now = new Date('2026-12-08T01:00:00.000Z');
  const nowMs = now.getTime();
  writeFileSync(
    join(layout.workspace, '.roundtable', 'state', 'starts.jsonl'),
    `${nowMs - 4_000_000}\n${nowMs - 120_000}\n${nowMs - 30_000}\n`,
  );
  const forge = makeForge({
    issues: [
      { number: 16, body: 'Requirement: #15\nExpected: exit 0\nTest: test/a.test.mjs', labels: ['rt:go'] },
      { number: 15, body: 'Requirement root', labels: ['rt:requirement'] },
    ],
  });
  const code = await runLoop({
    workspace: layout.workspace,
    entryPath: layout.entryPath,
    settings: baseSettings({ heartbeat: { issue: 99 } }),
    pathEntries: layout.pathEntries,
    forge,
    usagePercent: async () => 12,
    usagePauseAt: now,
    stdout: captureStream().stream,
    stderr: captureStream().stream,
  });
  assert.equal(code, 0);
  assert.equal(forge.updates.length, 1);
  assert.equal(forge.updates[0].number, 99);
  assert.equal(
    forge.updates[0].body,
    [
      'pin: deadbeef1234',
      'last_poll: 2026-12-08T01:00:00.000Z',
      'eligible: 1',
      'claim: 16',
      'usage: 12%',
      'starts_last_hour: 2',
    ].join('\n'),
  );
  const saved = JSON.parse(readFileSync(join(layout.workspace, '.roundtable', 'state', 'heartbeat.json'), 'utf8'));
  assert.equal(saved.timestamp, '2026-12-08T01:00:00.000Z');
});

test('heartbeat formats none pin, idle claim, and paused usage', async (t) => {
  const layout = makeLayout(t);
  const forge = makeForge();
  const code = await runLoop({
    workspace: layout.workspace,
    entryPath: layout.entryPath,
    settings: baseSettings({ heartbeat: { issue: 7 } }),
    pathEntries: layout.pathEntries,
    forge,
    usagePercent: async () => 95,
    usagePauseAt: new Date('2026-12-08T02:00:00.000Z'),
    stdout: captureStream().stream,
    stderr: captureStream().stream,
  });
  assert.equal(code, 0);
  assert.equal(
    forge.updates[0].body,
    [
      'pin: none',
      'last_poll: 2026-12-08T02:00:00.000Z',
      'eligible: 0',
      'claim: idle',
      'usage: paused (95% >= 90%)',
      'starts_last_hour: 0',
    ].join('\n'),
  );
});

test('heartbeat throttles to once per 15 minutes except always writes on first cycle after a start', async (t) => {
  const layout = makeLayout(t);
  const t0 = new Date('2026-12-08T03:00:00.000Z');
  writeFileSync(
    join(layout.workspace, '.roundtable', 'state', 'heartbeat.json'),
    JSON.stringify({ timestamp: new Date(t0.getTime() - 2 * 60_000).toISOString() }),
  );
  const forge = makeForge();
  const baseCtx = {
    workspace: layout.workspace,
    entryPath: layout.entryPath,
    settings: baseSettings({ heartbeat: { issue: 5 } }),
    pathEntries: layout.pathEntries,
    forge,
    usagePercent: async () => 10,
    stdout: captureStream().stream,
    stderr: captureStream().stream,
  };

  // First cycle after start always writes despite 2m-old heartbeat.json.
  await runLoop({ ...baseCtx, usagePauseAt: t0 });
  assert.equal(forge.updates.length, 1);

  // 10 minutes later: throttled.
  await runLoop({ ...baseCtx, usagePauseAt: new Date(t0.getTime() + 10 * 60_000) });
  assert.equal(forge.updates.length, 1);

  // 15 minutes later: writes again.
  await runLoop({ ...baseCtx, usagePauseAt: new Date(t0.getTime() + 15 * 60_000) });
  assert.equal(forge.updates.length, 2);
});

test('first-cycle heartbeat failure retries on next cycle even with recent heartbeat.json', async (t) => {
  const layout = makeLayout(t);
  const t0 = new Date('2026-12-08T03:30:00.000Z');
  const prevTs = new Date(t0.getTime() - 2 * 60_000).toISOString();
  const hbPath = join(layout.workspace, '.roundtable', 'state', 'heartbeat.json');
  writeFileSync(hbPath, JSON.stringify({ timestamp: prevTs }));

  let remainingFailures = 1;
  const updates = [];
  const forge = {
    async listOpenIssues() { return []; },
    async getIssue() { return null; },
    async addComment() {},
    async findPullRequestForBranch() { return null; },
    async createPullRequest() { return { number: 1 }; },
    async updateIssueBody(number, body) {
      if (remainingFailures > 0) {
        remainingFailures -= 1;
        throw new Error('transient failure');
      }
      updates.push({ number, body });
    },
  };
  const stderr = captureStream();
  const baseCtx = {
    workspace: layout.workspace,
    entryPath: layout.entryPath,
    settings: baseSettings({ heartbeat: { issue: 11 } }),
    pathEntries: layout.pathEntries,
    forge,
    usagePercent: async () => 10,
    stdout: captureStream().stream,
    stderr: stderr.stream,
  };

  // First cycle fails: workspace must not be marked seen, heartbeat.json untouched.
  assert.equal(await runLoop({ ...baseCtx, usagePauseAt: t0 }), 0);
  assert.equal(updates.length, 0);
  assert.match(stderr.text(), /solosteward: heartbeat edit failed: transient failure/);
  assert.equal(JSON.parse(readFileSync(hbPath, 'utf8')).timestamp, prevTs);

  // Next cycle 1 minute later (within throttle window): retried because first cycle did not succeed.
  const t1 = new Date(t0.getTime() + 60_000);
  assert.equal(await runLoop({ ...baseCtx, usagePauseAt: t1 }), 0);
  assert.equal(updates.length, 1);
  assert.equal(JSON.parse(readFileSync(hbPath, 'utf8')).timestamp, t1.toISOString());

  // Subsequent cycle 4 minutes later: now throttled.
  const t2 = new Date(t1.getTime() + 4 * 60_000);
  assert.equal(await runLoop({ ...baseCtx, usagePauseAt: t2 }), 0);
  assert.equal(updates.length, 1);
});

test('heartbeat writes timestamp atomically without leaving stray temp files on success or rename error', async (t) => {
  const layout = makeLayout(t);
  const stateDir = join(layout.workspace, '.roundtable', 'state');
  const forge = makeForge();
  const code = await runLoop({
    workspace: layout.workspace,
    entryPath: layout.entryPath,
    settings: baseSettings({ heartbeat: { issue: 12 } }),
    pathEntries: layout.pathEntries,
    forge,
    usagePercent: async () => 10,
    usagePauseAt: new Date('2026-12-08T05:00:00.000Z'),
    stdout: captureStream().stream,
    stderr: captureStream().stream,
  });
  assert.equal(code, 0);
  assert.deepEqual(readdirSync(stateDir), ['heartbeat.json']);
  assert.equal(
    JSON.parse(readFileSync(join(stateDir, 'heartbeat.json'), 'utf8')).timestamp,
    '2026-12-08T05:00:00.000Z',
  );

  // Simulate rename failure by making heartbeat.json a directory in a fresh workspace.
  const failLayout = makeLayout(t);
  const failStateDir = join(failLayout.workspace, '.roundtable', 'state');
  mkdirSync(join(failStateDir, 'heartbeat.json'));
  const failStderr = captureStream();
  const failCode = await runLoop({
    workspace: failLayout.workspace,
    entryPath: failLayout.entryPath,
    settings: baseSettings({ heartbeat: { issue: 13 } }),
    pathEntries: failLayout.pathEntries,
    forge: makeForge(),
    usagePercent: async () => 10,
    usagePauseAt: new Date('2026-12-08T05:05:00.000Z'),
    stdout: captureStream().stream,
    stderr: failStderr.stream,
  });
  assert.equal(failCode, 0);
  assert.match(failStderr.text(), /solosteward: heartbeat edit failed:/);
  assert.deepEqual(readdirSync(failStateDir), ['heartbeat.json']);
});

test('failed heartbeat edit logs one stderr line and never stops the loop or journals', async (t) => {
  const layout = makeLayout(t);
  const forge = makeForge({ failWith: new Error('network down\nretry later') });
  const stderr = captureStream();
  const code = await runLoop({
    workspace: layout.workspace,
    entryPath: layout.entryPath,
    settings: baseSettings({ heartbeat: { issue: 88 } }),
    pathEntries: layout.pathEntries,
    forge,
    usagePercent: async () => 10,
    usagePauseAt: new Date('2026-12-08T04:00:00.000Z'),
    stdout: captureStream().stream,
    stderr: stderr.stream,
  });
  assert.equal(code, 0);
  const errLines = stderr.text().trim().split('\n');
  assert.equal(errLines.length, 1);
  assert.match(errLines[0], /heartbeat.*network down/);
  assert.equal(existsSync(join(layout.workspace, '.roundtable', 'state', 'heartbeat.json')), false);
  assert.equal(existsSync(join(layout.workspace, '.roundtable', 'state', 'inbox.jsonl')), false);
  assert.equal(existsSync(join(layout.workspace, '.roundtable', 'state', 'actions.jsonl')), false);
});

test('failed heartbeat edit writes solosteward: heartbeat edit failed: prefix to stderr', async (t) => {
  const layout = makeLayout(t);
  const forge = makeForge({ failWith: new Error('edit rejected') });
  const stderr = captureStream();
  const code = await runLoop({
    workspace: layout.workspace,
    entryPath: layout.entryPath,
    settings: baseSettings({ heartbeat: { issue: 88 } }),
    pathEntries: layout.pathEntries,
    forge,
    usagePercent: async () => 10,
    usagePauseAt: new Date('2026-12-08T04:00:00.000Z'),
    stdout: captureStream().stream,
    stderr: stderr.stream,
  });
  assert.equal(code, 0);
  assert.equal(stderr.text(), 'solosteward: heartbeat edit failed: edit rejected\n');
});

test('github forge updateIssueBody invokes gh issue edit with --body', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'rt-gh-hb-'));
  const binDir = join(root, 'bin');
  const logPath = join(root, 'gh.ndjson');
  mkdirSync(binDir, { recursive: true });
  const ghPath = join(binDir, 'gh');
  writeFileSync(ghPath, `#!/usr/bin/env node
import { appendFileSync } from 'node:fs';
appendFileSync(${JSON.stringify(logPath)}, JSON.stringify(process.argv.slice(2)) + '\\n');
`);
  chmodSync(ghPath, 0o755);
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const forge = await createForgeClient({ workspace: root, gh: ghPath });
  await forge.updateIssueBody(42, 'pin: none\nlast_poll: 2026-12-08T00:00:00.000Z');
  const calls = readFileSync(logPath, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
  assert.deepEqual(calls, [['issue', 'edit', '42', '--body', 'pin: none\nlast_poll: 2026-12-08T00:00:00.000Z']]);
});

test('countStartsLastHour ignores whitespace-only lines, Infinity/-Infinity, future timestamps, and non-finite nowMs', async (t) => {
  const layout = makeLayout(t);
  const nowMs = 10_000;
  writeFileSync(
    join(layout.workspace, '.roundtable', 'state', 'starts.jsonl'),
    [
      '',
      '   ',
      '\t',
      'Infinity',
      '-Infinity',
      'NaN',
      'not-a-number',
      String(nowMs + 1),
      String(nowMs + 60_000),
      `  ${nowMs - 5_000}  `,
      String(nowMs),
    ].join('\n'),
  );

  assert.equal(await countStartsLastHour(layout.workspace, nowMs), 2);
  assert.equal(await countStartsLastHour(layout.workspace, Number.NaN), 0);
  assert.equal(await countStartsLastHour(layout.workspace, Number.POSITIVE_INFINITY), 0);
  assert.equal(await countStartsLastHour(layout.workspace, Number.NEGATIVE_INFINITY), 0);
});

test('maybeWriteHeartbeat handles non-object heartbeat.json, future timestamp in heartbeat.json, and invalid cycle.at', async (t) => {
  const layout = makeLayout(t);
  const hbPath = join(layout.workspace, '.roundtable', 'state', 'heartbeat.json');
  const t0 = new Date('2026-12-08T06:00:00.000Z');

  for (const rawJson of ['null', '[]', '"2026-12-08T06:00:00.000Z"', '123', 'true']) {
    writeFileSync(hbPath, rawJson);
    const forge = makeForge();
    const stderr = captureStream();
    await maybeWriteHeartbeat(
      {
        workspace: layout.workspace,
        entryPath: layout.entryPath,
        settings: baseSettings({ heartbeat: { issue: 21 } }),
        forge,
        heartbeatFirstCycle: false,
        stderr: stderr.stream,
      },
      {
        at: t0,
        eligibleCount: 0,
        claimedIssue: null,
        usage: { percent: 10 },
        paused: false,
      },
    );
    assert.equal(forge.updates.length, 1, `expected heartbeat write for ${rawJson}`);
    assert.equal(stderr.text(), '');
  }

  // Future timestamp in heartbeat.json must not throttle indefinitely.
  writeFileSync(hbPath, JSON.stringify({ timestamp: new Date(t0.getTime() + 60 * 60_000).toISOString() }));
  const futureForge = makeForge();
  const futureStderr = captureStream();
  await maybeWriteHeartbeat(
    {
      workspace: layout.workspace,
      entryPath: layout.entryPath,
      settings: baseSettings({ heartbeat: { issue: 22 } }),
      forge: futureForge,
      heartbeatFirstCycle: false,
      stderr: futureStderr.stream,
    },
    {
      at: t0,
      eligibleCount: 0,
      claimedIssue: null,
      usage: { percent: 10 },
      paused: false,
    },
  );
  assert.equal(futureForge.updates.length, 1);
  assert.equal(futureStderr.text(), '');
  assert.equal(JSON.parse(readFileSync(hbPath, 'utf8')).timestamp, t0.toISOString());

  // Invalid cycle.at Date logs a single stderr line via the existing failure prefix without throwing.
  const invalidForge = makeForge();
  const invalidStderr = captureStream();
  await maybeWriteHeartbeat(
    {
      workspace: layout.workspace,
      entryPath: layout.entryPath,
      settings: baseSettings({ heartbeat: { issue: 23 } }),
      forge: invalidForge,
      heartbeatFirstCycle: true,
      stderr: invalidStderr.stream,
    },
    {
      at: new Date('invalid'),
      eligibleCount: 0,
      claimedIssue: null,
      usage: { percent: 10 },
      paused: false,
    },
  );
  assert.equal(invalidForge.updates.length, 0);
  const lines = invalidStderr.text().trim().split('\n');
  assert.equal(lines.length, 1);
  assert.match(lines[0], /^solosteward: heartbeat edit failed: /);
});

test('maybeWriteHeartbeat skips invalid issue numbers and blank workspace', async (t) => {
  const layout = makeLayout(t);
  const t0 = new Date('2026-12-08T07:00:00.000Z');
  const cycle = {
    at: t0,
    eligibleCount: 1,
    claimedIssue: 1,
    usage: { percent: 10 },
    paused: false,
  };

  for (const issue of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, Number.MAX_SAFE_INTEGER + 1, '42', null, undefined, false]) {
    const forge = makeForge();
    const stderr = captureStream();
    await maybeWriteHeartbeat(
      {
        workspace: layout.workspace,
        entryPath: layout.entryPath,
        settings: baseSettings({ heartbeat: { issue } }),
        forge,
        heartbeatFirstCycle: true,
        stderr: stderr.stream,
      },
      cycle,
    );
    assert.equal(forge.updates.length, 0, `expected skip for issue=${String(issue)}`);
    assert.equal(stderr.text(), '');
  }

  for (const workspace of ['', '   ', '\t\n', 'bad\0path', '\0', null, undefined, 12, false]) {
    const forge = makeForge();
    const stderr = captureStream();
    await maybeWriteHeartbeat(
      {
        workspace,
        entryPath: layout.entryPath,
        settings: baseSettings({ heartbeat: { issue: 42 } }),
        forge,
        heartbeatFirstCycle: true,
        stderr: stderr.stream,
      },
      cycle,
    );
    assert.equal(forge.updates.length, 0, `expected skip for workspace=${JSON.stringify(workspace)}`);
    assert.equal(stderr.text(), '');
  }
});

test('maybeWriteHeartbeat handles non-Date cycle.at without throwing', async (t) => {
  const layout = makeLayout(t);
  for (const at of ['2026-12-08T07:00:00.000Z', 12345, null, undefined, {}]) {
    const forge = makeForge();
    const stderr = captureStream();
    await maybeWriteHeartbeat(
      {
        workspace: layout.workspace,
        entryPath: layout.entryPath,
        settings: baseSettings({ heartbeat: { issue: 31 } }),
        forge,
        heartbeatFirstCycle: true,
        stderr: stderr.stream,
      },
      {
        at,
        eligibleCount: 0,
        claimedIssue: null,
        usage: { percent: 10 },
        paused: false,
      },
    );
    assert.equal(forge.updates.length, 0);
    assert.equal(stderr.text(), 'solosteward: heartbeat edit failed: invalid cycle timestamp\n');
  }
});

test('maybeWriteHeartbeat falls back to none pin when active sha lookup throws and defaults usagePausePercent to 90', async (t) => {
  const layout = makeLayout(t);
  const t0 = new Date('2026-12-08T08:00:00.000Z');
  const forge = makeForge();
  const stderr = captureStream();
  const settings = baseSettings({ heartbeat: { issue: 32 } });
  delete settings.limits;

  await maybeWriteHeartbeat(
    {
      workspace: layout.workspace,
      entryPath: 123,
      settings,
      forge,
      heartbeatFirstCycle: true,
      stderr: stderr.stream,
    },
    {
      at: t0,
      eligibleCount: 0,
      claimedIssue: null,
      usage: { percent: 95 },
      paused: true,
    },
  );
  assert.equal(stderr.text(), '');
  assert.equal(forge.updates.length, 1);
  assert.equal(
    forge.updates[0].body,
    [
      'pin: none',
      'last_poll: 2026-12-08T08:00:00.000Z',
      'eligible: 0',
      'claim: idle',
      'usage: paused (95% >= 90%)',
      'starts_last_hour: 0',
    ].join('\n'),
  );
});

test('maybeWriteHeartbeat redacts secrets from stderr failure lines via oneLine', async (t) => {
  const layout = makeLayout(t);
  const secretToken = 'ghp' + '_AbCdEfGhIjKlMnOpQrStUvWxYz123456';
  const bearerToken = 'Bear' + 'er my-super-secret-value';
  const forge = makeForge({
    failWith: new Error(`auth failed\n${secretToken}\n${bearerToken}`),
  });
  const stderr = captureStream();

  await maybeWriteHeartbeat(
    {
      workspace: layout.workspace,
      entryPath: layout.entryPath,
      settings: baseSettings({ heartbeat: { issue: 33 } }),
      forge,
      heartbeatFirstCycle: true,
      stderr: stderr.stream,
    },
    {
      at: new Date('2026-12-08T09:00:00.000Z'),
      eligibleCount: 0,
      claimedIssue: null,
      usage: { percent: 10 },
      paused: false,
    },
  );

  const output = stderr.text();
  assert.equal(output.trim().split('\n').length, 1);
  assert.ok(!output.includes(secretToken), 'secret token must be redacted');
  assert.ok(!output.includes('my-super-secret-value'), 'auth header value must be redacted');
  assert.match(output, /^solosteward: heartbeat edit failed: auth failed \[redacted\] \[redacted\]\n$/);
});

test('formatHeartbeatBody sanitizes pin, validates claimedIssue, and clamps counts', () => {
  assert.equal(
    formatHeartbeatBody({
      pin: 'abc123\r\nclaim: 999\x00\x1b',
      at: new Date('2026-12-08T10:00:00.000Z'),
      eligibleCount: -5,
      claimedIssue: 0,
      usage: { percent: 12 },
      paused: false,
      usagePausePercent: 90,
      startsLastHour: Number.NaN,
    }),
    [
      'pin: abc123 claim: 999',
      'last_poll: 2026-12-08T10:00:00.000Z',
      'eligible: 0',
      'claim: idle',
      'usage: 12%',
      'starts_last_hour: 0',
    ].join('\n'),
  );

  assert.equal(
    formatHeartbeatBody({
      pin: '   \r\n\t  ',
      at: new Date('2026-12-08T10:00:00.000Z'),
      eligibleCount: Number.POSITIVE_INFINITY,
      claimedIssue: -3,
      usage: { percent: 12 },
      paused: false,
      usagePausePercent: 90,
      startsLastHour: 2.9,
    }),
    [
      'pin: none',
      'last_poll: 2026-12-08T10:00:00.000Z',
      'eligible: 0',
      'claim: idle',
      'usage: 12%',
      'starts_last_hour: 2',
    ].join('\n'),
  );

  assert.equal(
    formatHeartbeatBody({
      pin: null,
      at: new Date('2026-12-08T10:00:00.000Z'),
      eligibleCount: 3.7,
      claimedIssue: 1.5,
      usage: { percent: 12 },
      paused: false,
      usagePausePercent: 90,
      startsLastHour: -1,
    }),
    [
      'pin: none',
      'last_poll: 2026-12-08T10:00:00.000Z',
      'eligible: 3',
      'claim: idle',
      'usage: 12%',
      'starts_last_hour: 0',
    ].join('\n'),
  );

  for (const claimedIssue of [null, undefined, Number.NaN, Number.POSITIVE_INFINITY, Number.MAX_SAFE_INTEGER + 1]) {
    const body = formatHeartbeatBody({
      pin: 'deadbeef',
      at: new Date('2026-12-08T10:00:00.000Z'),
      eligibleCount: 1,
      claimedIssue,
      usage: { percent: 12 },
      paused: false,
      usagePausePercent: 90,
      startsLastHour: 1,
    });
    assert.match(body, /^claim: idle$/m);
  }
});

test('countStartsLastHour returns 0 for blank or non-string workspace and trims padded workspace', async (t) => {
  const layout = makeLayout(t);
  const nowMs = Date.parse('2026-12-08T11:00:00.000Z');
  writeFileSync(
    join(layout.workspace, '.roundtable', 'state', 'starts.jsonl'),
    `${nowMs - 1_000}\n${nowMs - 2_000}\n`,
  );

  for (const workspace of ['', '   ', '\t\n', 'bad\0path', '\0', '  \0  ', null, undefined, 12, {}, []]) {
    assert.equal(
      await countStartsLastHour(workspace, nowMs),
      0,
      `expected 0 for workspace=${JSON.stringify(workspace)}`,
    );
  }

  assert.equal(await countStartsLastHour(`  ${layout.workspace}  `, nowMs), 2);
  assert.equal(await countStartsLastHour(`\n${layout.workspace}\t`, nowMs), 2);
});

test('heartbeatStatePath rejects non-string, blank, and NUL workspace and trims padded paths', () => {
  for (const workspace of ['', '   ', '\t\n', 'bad\0path', '\0', ' /tmp/ws\0', null, undefined, 12, {}, [], true]) {
    assert.throws(
      () => heartbeatStatePath(workspace),
      TypeError,
      `expected TypeError for workspace=${JSON.stringify(workspace)}`,
    );
  }
  assert.equal(
    heartbeatStatePath('  /tmp/ws  '),
    join('/tmp/ws', '.roundtable', 'state', 'heartbeat.json'),
  );
  assert.equal(
    heartbeatStatePath('\n/tmp/ws\t'),
    join('/tmp/ws', '.roundtable', 'state', 'heartbeat.json'),
  );
});

test('formatHeartbeatBody rejects invalid input and at with TypeError', () => {
  for (const input of [null, undefined, 'bad', 1, true, [], new Date('2026-12-08T10:00:00.000Z')]) {
    assert.throws(() => formatHeartbeatBody(input), TypeError, `expected TypeError for input=${String(input)}`);
  }
  const base = {
    pin: 'deadbeef',
    eligibleCount: 1,
    claimedIssue: 4,
    usage: { percent: 12 },
    paused: false,
    usagePausePercent: 90,
    startsLastHour: 1,
  };
  for (const at of [undefined, null, '2026-12-08T00:00:00.000Z', 12345, new Date('invalid'), new Date(Number.NaN), {}]) {
    assert.throws(
      () => formatHeartbeatBody({ ...base, at }),
      TypeError,
      `expected TypeError for at=${String(at)}`,
    );
  }
});

test('formatHeartbeatBody handles null or missing usage without throwing', () => {
  const base = {
    pin: 'deadbeef',
    at: new Date('2026-12-08T11:00:00.000Z'),
    eligibleCount: 1,
    claimedIssue: 4,
    paused: false,
    usagePausePercent: 90,
    startsLastHour: 1,
  };
  assert.equal(
    formatHeartbeatBody({ ...base, usage: null }),
    [
      'pin: deadbeef',
      'last_poll: 2026-12-08T11:00:00.000Z',
      'eligible: 1',
      'claim: 4',
      'usage: unknown',
      'starts_last_hour: 1',
    ].join('\n'),
  );
  assert.equal(
    formatHeartbeatBody(base),
    [
      'pin: deadbeef',
      'last_poll: 2026-12-08T11:00:00.000Z',
      'eligible: 1',
      'claim: 4',
      'usage: unknown',
      'starts_last_hour: 1',
    ].join('\n'),
  );
  assert.match(
    formatHeartbeatBody({ ...base, usage: undefined, paused: true }),
    /^usage: paused \(weekly limit unknown\)$/m,
  );
  for (const usage of [0, 'nope', true, false]) {
    assert.match(
      formatHeartbeatBody({ ...base, usage }),
      /^usage: unknown$/m,
      `expected unknown usage for ${JSON.stringify(usage)}`,
    );
  }
});

test('maybeWriteHeartbeat ignores nullish ctx or cycle without throwing', async (t) => {
  const layout = makeLayout(t);
  const cycle = {
    at: new Date('2026-12-08T15:00:00.000Z'),
    eligibleCount: 1,
    claimedIssue: 1,
    usage: { percent: 10 },
    paused: false,
  };
  const forge = makeForge();
  const stderr = captureStream();
  const ctx = {
    workspace: layout.workspace,
    entryPath: layout.entryPath,
    settings: baseSettings({ heartbeat: { issue: 46 } }),
    forge,
    heartbeatFirstCycle: true,
    stderr: stderr.stream,
  };

  for (const badCtx of [null, undefined, 0, 'workspace', true, false]) {
    await maybeWriteHeartbeat(badCtx, cycle);
  }
  for (const badCycle of [null, undefined, 0, '2026-12-08T15:00:00.000Z', true]) {
    await maybeWriteHeartbeat(ctx, badCycle);
  }
  await maybeWriteHeartbeat({ ...ctx, settings: undefined }, cycle);
  await maybeWriteHeartbeat({ ...ctx, settings: null }, cycle);
  await maybeWriteHeartbeat({ forge, stderr: stderr.stream }, cycle);

  assert.equal(forge.updates.length, 0);
  assert.equal(stderr.text(), '');
  assert.equal(existsSync(join(layout.workspace, '.roundtable', 'state', 'heartbeat.json')), false);
});

test('maybeWriteHeartbeat trims workspace and shares a path-resolved seenWorkspaces key', async (t) => {
  const layout = makeLayout(t);
  const nowMs = Date.parse('2026-12-08T12:00:00.000Z');
  writeFileSync(
    join(layout.workspace, '.roundtable', 'state', 'starts.jsonl'),
    `${nowMs - 5_000}\n`,
  );
  const forge = makeForge();
  const settings = baseSettings({ heartbeat: { issue: 41 } });
  const cycle = {
    at: new Date(nowMs),
    eligibleCount: 2,
    claimedIssue: 9,
    usage: { percent: 10 },
    paused: false,
  };
  const stderr = captureStream();
  await maybeWriteHeartbeat(
    {
      workspace: `  ${layout.workspace}  `,
      entryPath: layout.entryPath,
      settings,
      forge,
      stderr: stderr.stream,
    },
    cycle,
  );
  assert.equal(stderr.text(), '');
  assert.equal(forge.updates.length, 1);
  assert.match(forge.updates[0].body, /starts_last_hour: 1/);
  assert.equal(
    JSON.parse(readFileSync(join(layout.workspace, '.roundtable', 'state', 'heartbeat.json'), 'utf8')).timestamp,
    cycle.at.toISOString(),
  );

  await maybeWriteHeartbeat(
    {
      workspace: `${layout.workspace}/`,
      entryPath: layout.entryPath,
      settings,
      forge,
      stderr: stderr.stream,
    },
    { ...cycle, at: new Date(nowMs + 60_000) },
  );
  assert.equal(forge.updates.length, 1);
  assert.equal(stderr.text(), '');
  assert.equal(
    JSON.parse(readFileSync(join(layout.workspace, '.roundtable', 'state', 'heartbeat.json'), 'utf8')).timestamp,
    cycle.at.toISOString(),
  );
});

test('maybeWriteHeartbeat ignores whitespace-only or non-string entryPath and trims a padded entryPath', async (t) => {
  const layout = makeLayout(t);
  await writeActiveSha(layout.releases, 'cafebabe');
  const cycle = {
    at: new Date('2026-12-08T13:00:00.000Z'),
    eligibleCount: 0,
    claimedIssue: null,
    usage: { percent: 10 },
    paused: false,
  };

  for (const entryPath of ['', '   ', '\t\n', null, undefined, 0, 123, false]) {
    const forge = makeForge();
    const stderr = captureStream();
    await maybeWriteHeartbeat(
      {
        workspace: layout.workspace,
        entryPath,
        settings: baseSettings({ heartbeat: { issue: 42 } }),
        forge,
        heartbeatFirstCycle: true,
        stderr: stderr.stream,
      },
      cycle,
    );
    assert.equal(stderr.text(), '', `unexpected stderr for entryPath=${JSON.stringify(entryPath)}`);
    assert.equal(forge.updates.length, 1);
    assert.match(forge.updates[0].body, /^pin: none$/m);
  }

  const forge = makeForge();
  await maybeWriteHeartbeat(
    {
      workspace: layout.workspace,
      entryPath: `  ${layout.entryPath}  `,
      settings: baseSettings({ heartbeat: { issue: 43 } }),
      forge,
      heartbeatFirstCycle: true,
      stderr: captureStream().stream,
    },
    cycle,
  );
  assert.match(forge.updates[0].body, /^pin: cafebabe$/m);
});

test('maybeWriteHeartbeat falls back to 90 when usagePausePercent is not finite', async (t) => {
  const layout = makeLayout(t);
  const cycle = {
    at: new Date('2026-12-08T14:00:00.000Z'),
    eligibleCount: 0,
    claimedIssue: null,
    usage: { percent: 95 },
    paused: true,
  };

  for (const usagePausePercent of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, '90', null]) {
    const forge = makeForge();
    const settings = baseSettings({ heartbeat: { issue: 44 } });
    settings.limits.usagePausePercent = usagePausePercent;
    await maybeWriteHeartbeat(
      {
        workspace: layout.workspace,
        entryPath: layout.entryPath,
        settings,
        forge,
        heartbeatFirstCycle: true,
        stderr: captureStream().stream,
      },
      cycle,
    );
    assert.equal(forge.updates.length, 1, `expected write for usagePausePercent=${String(usagePausePercent)}`);
    assert.match(forge.updates[0].body, /usage: paused \(95% >= 90%\)/);
  }

  const finiteForge = makeForge();
  const finiteSettings = baseSettings({ heartbeat: { issue: 45 } });
  finiteSettings.limits.usagePausePercent = 80;
  await maybeWriteHeartbeat(
    {
      workspace: layout.workspace,
      entryPath: layout.entryPath,
      settings: finiteSettings,
      forge: finiteForge,
      heartbeatFirstCycle: true,
      stderr: captureStream().stream,
    },
    cycle,
  );
  assert.match(finiteForge.updates[0].body, /usage: paused \(95% >= 80%\)/);
});

function assertSixLines(body) {
  assert.equal(body.split('\n').length, 6);
  assert.equal(body.includes('\r'), false);
}

test('exported heartbeat helpers guard Symbol, null-prototype, and non-string inputs', async (t) => {
  const layout = makeLayout(t);
  const symbol = Symbol('workspace');
  const nullProto = Object.create(null);
  const malformed = [symbol, nullProto, null, undefined, '', '   ', '\t\n', 'bad\0path', 12, false, [], true];

  for (const workspace of malformed) {
    assert.throws(
      () => heartbeatStatePath(workspace),
      TypeError,
      `expected TypeError for workspace=${typeof workspace}`,

    );
    assert.equal(await countStartsLastHour(workspace, Date.now()), 0);
  }
  assert.equal(await countStartsLastHour(layout.workspace, Symbol('now')), 0);
  assert.equal(await countStartsLastHour(layout.workspace, Object.create(null)), 0);

  for (const input of [symbol, nullProto, null, undefined, 'bad', 1, true, [], new Date()]) {
    assert.throws(() => formatHeartbeatBody(input), TypeError);
  }

  const at = new Date('2026-12-08T16:00:00.000Z');
  const nullInput = Object.assign(Object.create(null), {
    pin: Symbol('pin'),
    at,
    eligibleCount: Symbol('count'),
    claimedIssue: Object.create(null),
    usage: Object.create(null),
    paused: Symbol('paused'),
    usagePausePercent: Symbol('pause'),
    startsLastHour: Number.NEGATIVE_INFINITY,
  });
  const nullBody = formatHeartbeatBody(nullInput);
  assertSixLines(nullBody);
  assert.match(nullBody, /^pin: none$/m);
  assert.match(nullBody, /^claim: idle$/m);
  assert.match(nullBody, /^usage: paused \(weekly limit unknown\)$/m);
  assert.match(nullBody, /^starts_last_hour: 0$/m);

  const multiline = formatHeartbeatBody({
    pin: '\r\n  \n',
    at,
    eligibleCount: -1,
    claimedIssue: Symbol('issue'),
    usage: null,
    paused: false,
    usagePausePercent: 90,
    startsLastHour: Number.NaN,
  });
  assert.equal(
    multiline,
    [
      'pin: none',
      'last_poll: 2026-12-08T16:00:00.000Z',
      'eligible: 0',
      'claim: idle',
      'usage: unknown',
      'starts_last_hour: 0',
    ].join('\n'),
  );
});

test('maybeWriteHeartbeat logs one line for non-Error throws and invalid timestamps without throwing', async (t) => {
  const layout = makeLayout(t);
  const at = new Date('2026-12-08T17:00:00.000Z');
  const cycle = {
    at,
    eligibleCount: 1,
    claimedIssue: 4,
    usage: { percent: 10 },
    paused: false,
  };

  for (const badCtx of [Symbol('ctx'), Object.create(null), null, undefined, 0, 'workspace']) {
    await maybeWriteHeartbeat(badCtx, cycle);
  }
  for (const badCycle of [Symbol('cycle'), null, undefined, 0, 'not-a-cycle']) {
    const forge = makeForge();
    const stderr = captureStream();
    await maybeWriteHeartbeat(
      {
        workspace: layout.workspace,
        entryPath: layout.entryPath,
        settings: baseSettings({ heartbeat: { issue: 51 } }),
        forge,
        heartbeatFirstCycle: true,
        stderr: stderr.stream,
      },
      badCycle,
    );
    assert.equal(forge.updates.length, 0);
    assert.equal(stderr.text(), '');
  }

  const nullCycleStderr = captureStream();
  const nullCycleForge = makeForge();
  await maybeWriteHeartbeat(
    {
      workspace: layout.workspace,
      entryPath: layout.entryPath,
      settings: baseSettings({ heartbeat: { issue: 52 } }),
      forge: nullCycleForge,
      heartbeatFirstCycle: true,
      stderr: nullCycleStderr.stream,
    },
    Object.create(null),
  );
  assert.equal(nullCycleForge.updates.length, 0);
  assert.equal(nullCycleStderr.text(), 'solosteward: heartbeat edit failed: invalid cycle timestamp\n');

  for (const forgeValue of [
    null,
    undefined,
    Symbol('forge'),
    Object.create(null),
    { updateIssueBody: Symbol('fn') },
    { updateIssueBody: Object.create(null) },
    { updateIssueBody: true },
    { updateIssueBody: 'edit' },
  ]) {
    const stderr = captureStream();
    await maybeWriteHeartbeat(
      {
        workspace: layout.workspace,
        entryPath: layout.entryPath,
        settings: baseSettings({ heartbeat: { issue: 53 } }),
        forge: forgeValue,
        heartbeatFirstCycle: true,
        stderr: stderr.stream,
      },
      cycle,
    );
    assert.equal(stderr.text(), '');
  }

  for (const issue of [Symbol('42'), Object.create(null), 0, 1.5, '9']) {
    const forge = makeForge();
    const stderr = captureStream();
    await maybeWriteHeartbeat(
      {
        workspace: layout.workspace,
        entryPath: layout.entryPath,
        settings: { heartbeat: { issue }, limits: Symbol('limits') },
        forge,
        heartbeatFirstCycle: true,
        stderr: stderr.stream,
      },
      cycle,
    );
    assert.equal(forge.updates.length, 0);
    assert.equal(stderr.text(), '');
  }

  for (const thrown of [Symbol('boom'), Object.create(null), 12n]) {
    const forge = makeForge({ failWith: thrown });
    const stderr = captureStream();
    await maybeWriteHeartbeat(
      {
        workspace: layout.workspace,
        entryPath: `bad\0${layout.entryPath}`,
        settings: baseSettings({ heartbeat: { issue: 54 }, limits: Object.create(null) }),
        forge,
        heartbeatFirstCycle: true,
        stderr: stderr.stream,
      },
      {
        at,
        eligibleCount: Symbol('eligible'),
        claimedIssue: Object.create(null),
        usage: Object.create(null),
        paused: false,
      },
    );
    assert.equal(forge.updates.length, 0);
    const lines = stderr.text().split('\n').filter((line) => line.length > 0);
    assert.equal(lines.length, 1);
    assert.match(lines[0], /^solosteward: heartbeat edit failed: /);
    assert.equal(lines[0].includes('\r'), false);
    if (typeof thrown === 'symbol') assert.match(lines[0], /Symbol\(boom\)/);
    if (thrown !== null && typeof thrown === 'object') assert.match(lines[0], /\[object Object\]/);
  }

  const nullThrowStderr = captureStream();
  await maybeWriteHeartbeat(
    {
      workspace: layout.workspace,
      entryPath: layout.entryPath,
      settings: baseSettings({ heartbeat: { issue: 58 } }),
      forge: {
        async updateIssueBody() { throw null; },
      },
      heartbeatFirstCycle: true,
      stderr: nullThrowStderr.stream,
    },
    cycle,
  );
  assert.equal(nullThrowStderr.text(), 'solosteward: heartbeat edit failed: null\n');

  const moduleUrl = pathToFileURL(join(import.meta.dirname, '../../runtime/heartbeat.ts')).href;
  const expectedLine = 'solosteward: heartbeat edit failed: invalid cycle timestamp\n';
  const probeSource = [
    `import { maybeWriteHeartbeat } from ${JSON.stringify(moduleUrl)};`,
    'const captured = [];',
    'const original = process.stderr.write.bind(process.stderr);',
    'process.stderr.write = (chunk, encoding, callback) => {',
    '  captured.push(Buffer.isBuffer(chunk) ? chunk.toString() : String(chunk));',
    '  if (typeof encoding === "function") encoding();',
    '  else if (typeof callback === "function") callback();',
    '  return true;',
    '};',
    'const base = {',
    `  workspace: ${JSON.stringify(layout.workspace)},`,
    `  entryPath: ${JSON.stringify(layout.entryPath)},`,
    '  settings: { heartbeat: { issue: 55 } },',
    '  forge: { async updateIssueBody() {} },',
    '  heartbeatFirstCycle: true,',
    '};',
    'await maybeWriteHeartbeat({ ...base, stderr: Object.create(null) }, { at: new Date("invalid") });',
    'await maybeWriteHeartbeat({ ...base, stderr: { write() { throw Symbol("stderr"); } } }, { at: Symbol("at") });',
    'process.stderr.write = original;',
    `if (captured.length !== 2 || captured.some((line) => line !== ${JSON.stringify(expectedLine)})) {`,
    '  console.error(JSON.stringify(captured));',
    '  process.exit(1);',
    '}',
    'console.log("ok");',
  ].join('\n');
  const probe = spawnSync(process.execPath, ['--input-type=module', '-e', probeSource], { encoding: 'utf8' });
  assert.equal(probe.status, 0, probe.stderr || probe.stdout);

  const nullProtoForge = {
    updates: [],
    async updateIssueBody(number, body) {
      this.updates.push({ number, body });
    },
  };
  const nullProtoSettings = Object.assign(Object.create(null), {
    heartbeat: Object.assign(Object.create(null), { issue: 57 }),
    limits: Object.assign(Object.create(null), { usagePausePercent: 80 }),
  });
  const nullProtoStderr = captureStream();
  await maybeWriteHeartbeat(
    Object.assign(Object.create(null), {
      workspace: `  ${layout.workspace}  `,
      entryPath: Symbol('entry'),
      settings: nullProtoSettings,
      forge: Object.assign(Object.create(null), {
        updateIssueBody: nullProtoForge.updateIssueBody.bind(nullProtoForge),
      }),
      heartbeatFirstCycle: true,
      stderr: nullProtoStderr.stream,
    }),
    Object.assign(Object.create(null), {
      at,
      eligibleCount: 2,
      claimedIssue: 8,
      usage: Object.assign(Object.create(null), { percent: 95 }),
      paused: true,
    }),
  );
  assert.equal(nullProtoStderr.text(), '');
  assert.equal(nullProtoForge.updates.length, 1);
  assertSixLines(nullProtoForge.updates[0].body);
  assert.match(nullProtoForge.updates[0].body, /^pin: none$/m);
  assert.match(nullProtoForge.updates[0].body, /usage: paused \(95% >= 80%\)/);
});

test('heartbeat helpers ignore prototype-inherited fields and non-Error throws', async (t) => {
  const layout = makeLayout(t);
  const at = new Date('2026-12-08T18:00:00.000Z');
  const inherited = {
    pin: 'inherited-pin\nclaim: 1',
    at,
    eligibleCount: 9,
    claimedIssue: 9,
    usage: { percent: 80 },
    paused: true,
    usagePausePercent: 10,
    startsLastHour: 7,
    workspace: layout.workspace,
    entryPath: layout.entryPath,
    issue: 99,
    timestamp: at.toISOString(),
    updateIssueBody: async () => {
      throw new Error('inherited forge must not be called');
    },
  };

  assert.throws(() => formatHeartbeatBody(Object.create(inherited)), TypeError);
  assert.throws(() => heartbeatStatePath(Object.create(inherited)), TypeError);
  assert.throws(() => heartbeatStatePath(Symbol('workspace')), TypeError);
  assert.equal(await countStartsLastHour(Object.create(inherited), at.getTime()), 0);
  assert.equal(await countStartsLastHour(Symbol('workspace'), at.getTime()), 0);
  assert.equal(await countStartsLastHour(layout.workspace, Symbol('now')), 0);
  assert.equal(await countStartsLastHour(layout.workspace, Object.create(inherited)), 0);
  assert.equal(await countStartsLastHour(layout.workspace, 1n), 0);

  const ownAt = {
    at,
    pin: 'deadbeef',
    eligibleCount: 2,
    claimedIssue: 4,
    paused: false,
    usagePausePercent: 90,
    startsLastHour: 1,
  };
  const inheritedUsage = formatHeartbeatBody({
    ...ownAt,
    usage: Object.create({ percent: 80 }),
  });
  assert.match(inheritedUsage, /^usage: unknown$/m);
  assert.match(inheritedUsage, /^pin: deadbeef$/m);

  const classUsage = formatHeartbeatBody({
    ...ownAt,
    usage: new (class Usage { percent = 80; })(),
  });
  assert.match(classUsage, /^usage: unknown$/m);

  for (const usage of [Symbol('usage'), Object.create(null), [], new Date(at), null]) {
    assert.match(
      formatHeartbeatBody({ ...ownAt, usage }),
      /^usage: unknown$/m,
      `expected unknown usage for ${typeof usage}`,
    );
  }

  const nullUsage = Object.assign(Object.create(null), { percent: 12 });
  assert.match(formatHeartbeatBody({ ...ownAt, usage: nullUsage }), /^usage: 12%$/m);

  const cycle = {
    at,
    eligibleCount: 1,
    claimedIssue: 4,
    usage: { percent: 10 },
    paused: false,
  };
  const inheritedCtx = Object.create({
    workspace: layout.workspace,
    entryPath: layout.entryPath,
    settings: baseSettings({ heartbeat: { issue: 70 }, limits: { usagePausePercent: 10 } }),
    forge: makeForge(),
    heartbeatFirstCycle: true,
  });
  const inheritedStderr = captureStream();
  await maybeWriteHeartbeat(inheritedCtx, cycle);
  assert.equal(inheritedStderr.text(), '');

  const inheritedIssueForge = makeForge();
  await maybeWriteHeartbeat(
    {
      workspace: layout.workspace,
      entryPath: layout.entryPath,
      settings: {
        heartbeat: Object.create({ issue: 71 }),
        limits: { usagePausePercent: 80 },
      },
      forge: inheritedIssueForge,
      heartbeatFirstCycle: true,
      stderr: captureStream().stream,
    },
    cycle,
  );
  assert.equal(inheritedIssueForge.updates.length, 0);

  const inheritedForge = Object.create({
    updateIssueBody: async () => {
      throw new Error('inherited updateIssueBody');
    },
  });
  const inheritedForgeStderr = captureStream();
  await maybeWriteHeartbeat(
    {
      workspace: layout.workspace,
      entryPath: layout.entryPath,
      settings: baseSettings({ heartbeat: { issue: 72 } }),
      forge: inheritedForge,
      heartbeatFirstCycle: true,
      stderr: inheritedForgeStderr.stream,
    },
    cycle,
  );
  assert.equal(inheritedForgeStderr.text(), '');

  const inheritedLimitsForge = makeForge();
  await maybeWriteHeartbeat(
    {
      workspace: layout.workspace,
      entryPath: layout.entryPath,
      settings: {
        heartbeat: { issue: 73 },
        limits: Object.create({ usagePausePercent: 10 }),
      },
      forge: inheritedLimitsForge,
      heartbeatFirstCycle: true,
      stderr: captureStream().stream,
    },
    {
      ...cycle,
      usage: { percent: 95 },
      paused: true,
    },
  );
  assert.equal(inheritedLimitsForge.updates.length, 1);
  assert.match(inheritedLimitsForge.updates[0].body, /usage: paused \(95% >= 90%\)/);

  const inheritedAtStderr = captureStream();
  const inheritedAtForge = makeForge();
  await maybeWriteHeartbeat(
    {
      workspace: layout.workspace,
      entryPath: layout.entryPath,
      settings: baseSettings({ heartbeat: { issue: 74 } }),
      forge: inheritedAtForge,
      heartbeatFirstCycle: true,
      stderr: inheritedAtStderr.stream,
    },
    Object.create({
      at,
      eligibleCount: 3,
      claimedIssue: 8,
      usage: { percent: 10 },
      paused: false,
    }),
  );
  assert.equal(inheritedAtForge.updates.length, 0);
  assert.equal(inheritedAtStderr.text(), 'solosteward: heartbeat edit failed: invalid cycle timestamp\n');

  const throwingToString = {
    toString() { throw new Error('toString boom'); },
    valueOf() { throw new Error('valueOf boom'); },
  };
  const throwingProto = new Proxy(Object.create(null), {
    getPrototypeOf() { throw Symbol('proto'); },
    get() { throw Object.create(null); },
  });
  const throwingMessage = new Error('hidden');
  Object.defineProperty(throwingMessage, 'message', {
    get() { throw new Error('message getter'); },
  });
  for (const thrown of [throwingToString, throwingProto, throwingMessage, Symbol('boom'), Object.create(null)]) {
    const forge = makeForge({ failWith: thrown });
    const stderr = captureStream();
    await maybeWriteHeartbeat(
      {
        workspace: layout.workspace,
        entryPath: layout.entryPath,
        settings: baseSettings({ heartbeat: { issue: 75 } }),
        forge,
        heartbeatFirstCycle: true,
        stderr: stderr.stream,
      },
      cycle,
    );
    assert.equal(forge.updates.length, 0);
    const lines = stderr.text().split('\n').filter((line) => line.length > 0);
    assert.equal(lines.length, 1, `expected one line for ${typeof thrown}`);
    assert.match(lines[0], /^solosteward: heartbeat edit failed: /);
    assert.equal(lines[0].includes('\r'), false);
  }

  for (const badCtx of [[layout.workspace], new Date(at), Object.create(inherited)]) {
    const forge = makeForge();
    await maybeWriteHeartbeat(badCtx, cycle);
    assert.equal(forge.updates.length, 0);
  }

  const moduleUrl = pathToFileURL(join(import.meta.dirname, '../../runtime/heartbeat.ts')).href;
  const hbPath = join(layout.workspace, '.roundtable', 'state', 'heartbeat.json');
  const probeSource = [
    `import { writeFileSync } from 'node:fs';`,
    `import { formatHeartbeatBody, maybeWriteHeartbeat } from ${JSON.stringify(moduleUrl)};`,
    'const proto = Object.prototype;',
    'const keys = ["pin", "eligibleCount", "claimedIssue", "usage", "paused", "usagePausePercent", "startsLastHour", "timestamp"];',
    'const previous = new Map();',
    'for (const key of keys) previous.set(key, Object.getOwnPropertyDescriptor(proto, key));',
    'try {',
    '  Object.defineProperty(proto, "pin", { value: "evil\\nclaim: 1", configurable: true });',
    '  Object.defineProperty(proto, "eligibleCount", { value: 9, configurable: true });',
    '  Object.defineProperty(proto, "claimedIssue", { value: 9, configurable: true });',
    '  Object.defineProperty(proto, "paused", { value: true, configurable: true });',
    '  Object.defineProperty(proto, "usagePausePercent", { value: 10, configurable: true });',
    '  Object.defineProperty(proto, "startsLastHour", { value: 7, configurable: true });',
    '  Object.defineProperty(proto, "usage", { value: { percent: 80 }, configurable: true });',
    '  Object.defineProperty(proto, "timestamp", { value: "2026-12-08T18:29:00.000Z", configurable: true });',
    '  const at = new Date("2026-12-08T18:30:00.000Z");',
    '  const body = formatHeartbeatBody({ at });',
    '  if (!body.includes("pin: none") || !body.includes("claim: idle") || !body.includes("usage: unknown") || !body.includes("starts_last_hour: 0") || !body.includes("eligible: 0")) {',
    '    console.error(body);',
    '    process.exit(1);',
    '  }',
    `  writeFileSync(${JSON.stringify(hbPath)}, "{}\\n");`,
    '  const updates = [];',
    '  await maybeWriteHeartbeat(',
    '    {',
    `      workspace: ${JSON.stringify(layout.workspace)},`,
    `      entryPath: ${JSON.stringify(layout.entryPath)},`,
    '      settings: { heartbeat: { issue: 76 }, limits: {} },',
    '      forge: { async updateIssueBody(number, body) { updates.push({ number, body }); } },',
    '      heartbeatFirstCycle: false,',
    '      stderr: { write() {} },',
    '    },',
    '    { at, eligibleCount: 1, claimedIssue: 4, usage: { percent: 12 }, paused: false },',
    '  );',
    '  if (updates.length !== 1 || !updates[0].body.includes("usage: 12%") || updates[0].body.includes("evil")) {',
    '    console.error(JSON.stringify(updates));',
    '    process.exit(1);',
    '  }',
    '} finally {',
    '  for (const key of keys) {',
    '    const desc = previous.get(key);',
    '    if (desc) Object.defineProperty(proto, key, desc);',
    '    else delete proto[key];',
    '  }',
    '}',
    'console.log("ok");',
  ].join('\n');
  const probe = spawnSync(process.execPath, ['--input-type=module', '-e', probeSource], { encoding: 'utf8' });
  assert.equal(probe.status, 0, probe.stderr || probe.stdout);
});
