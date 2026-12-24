import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { clipRedacted } from '../../runtime/redact.ts';
import { defaultProjectConfig, writeProjectConfig } from '../../runtime/project-config.ts';
import { addProject, emptyState, loadSupervisorSession, saveState } from '../../runtime/registry.ts';
import { openSupervisorInbox } from '../../runtime/supervisor-inbox.ts';
import {
  appendSupervisorMemoryFeedback,
  appendTranscript,
  atomicWriteFile,
  clearSupervisorMemoryFeedback,
  formatChatHistory,
  formatTranscript,
  readSupervisorMemoryFeedback,
  readTranscript,
  supervisorMemoryFeedbackPath,
} from '../../runtime/supervisor-control/memory.ts';
import {
  MEMORY_MAX_CHARS,
  MEMORY_WARN_CHARS,
  appendSupervisorMemory,
  buildSupervisorPrompt,
  compactSupervisorMemory,
  compactSupervisorMemoryContent,
  deliverSupervisorWake,
  executeSupervisorActions,
  loadSupervisorRolePrompt,
  parseSupervisorDirectives,
  readSupervisorMemory,
  replaceSupervisorMemory,
  runSupervisorChat,
  supervisorMemoryBackupPath,
  supervisorMemoryPath,
} from '../../runtime/supervisor-control.ts';

function fakeForge() {
  return {
    listIssues: async () => [],
    addLabels: async () => undefined,
    removeLabels: async () => undefined,
    comment: async () => undefined,
    createIssue: async () => ({ number: 1, title: '', body: '', labels: [], state: 'open' }),
    closeIssue: async () => undefined,
    openPullRequest: async () => ({ number: 1, url: '', head: '', base: '' }),
    listPullRequests: async () => [],
    mergePullRequest: async () => undefined,
    listChecks: async () => [],
    failedLog: async () => '',
  };
}

function fence(actions) {
  return ['```roundtable-directives', JSON.stringify({ actions }), '```'].join('\n');
}

function makeHarness(responder) {
  const calls = [];
  let seq = 0;
  return {
    calls,
    binding: {
      model: 'fake-model',
      worktree: process.cwd(),
      contextThresholdTokens: 1000,
      adapter: {
        name: 'fake',
        run: async () => ({ ok: true, code: 0, stdout: '', stderr: '' }),
        runSession: async (req) => {
          seq += 1;
          calls.push({ prompt: req.prompt, resume: req.resume, sessionId: req.sessionId });
          const reply = responder(req, seq);
          if (typeof reply === 'object' && reply.ok === false) {
            return {
              ok: false,
              sessionId: req.sessionId,
              error: reply.error,
              tokens: { input: 0, output: 0, total: 0 },
            };
          }
          return {
            ok: true,
            sessionId: req.sessionId,
            text: reply,
            tokens: { input: 200, output: 100, total: 300 },
          };
        },
      },
    },
  };
}

test('replace_memory rewrites memory.md, writes memory.md.bak, preserves existing dates, and redacts secrets', async () => {
  const home = mkdtempSync(join(tmpdir(), 'rt-sup-mem-replace-'));
  try {
    const day1 = new Date(2026, 11, 8, 12, 0, 0).getTime();
    const day2 = new Date(2026, 11, 11, 12, 0, 0).getTime();
    await appendSupervisorMemory(home, 'Old stale note', day1);
    await appendSupervisorMemory(home, 'Keep this rule', day1);

    const memPath = supervisorMemoryPath(home);
    const bakPath = supervisorMemoryBackupPath(home);
    const before = readFileSync(memPath, 'utf8');

    const fakeToken = ['ghp', 'secret1234567890'].join('_');
    const fakeAssign = ['token', fakeToken].join('=');
    const res = await replaceSupervisorMemory(
      home,
      [
        '[2026-12-08] Keep this rule',
        `New decision with ${fakeAssign}`,
      ],
      day2,
    );
    assert.deepEqual(res, { ok: true });
    assert.equal(readFileSync(bakPath, 'utf8'), before);

    const after = readFileSync(memPath, 'utf8');
    assert.doesNotMatch(after, /Old stale note/);
    assert.match(after, /- \[2026-12-08\] Keep this rule/);
    assert.match(after, /- \[2026-12-11\] New decision with \[redacted\]/);
    assert.equal(after.includes(fakeToken), false);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('empty replace_memory on non-empty memory is refused and surfaces Memory feedback once', async () => {
  const home = mkdtempSync(join(tmpdir(), 'rt-sup-mem-empty-'));
  try {
    await addProject(home, { slug: 'acme__widget', owner: 'acme', repo: 'widget', checkout: home });
    const day = new Date(2026, 11, 11, 12, 0, 0).getTime();
    await appendSupervisorMemory(home, 'Owner rule: never force push.', day);
    const before = readFileSync(supervisorMemoryPath(home), 'utf8');

    const harness = makeHarness((_req, callIndex) => {
      if (callIndex === 1) return fence([{ type: 'replace_memory', notes: [] }]);
      return fence([{ type: 'hold' }]);
    });

    await deliverSupervisorWake({
      home,
      events: [{ id: 'tick:1', kind: 'tick', body: {} }],
      status: 'idle',
      deps: { binding: harness.binding, openForge: async () => fakeForge(), now: () => day },
    });

    assert.equal(readFileSync(supervisorMemoryPath(home), 'utf8'), before);
    assert.equal(existsSync(supervisorMemoryBackupPath(home)), false);

    // Turn 2 receives Memory feedback
    await deliverSupervisorWake({
      home,
      events: [{ id: 'tick:2', kind: 'tick', body: {} }],
      status: 'idle',
      deps: { binding: harness.binding, openForge: async () => fakeForge(), now: () => day },
    });
    assert.match(harness.calls[1].prompt, /Memory feedback:/);
    assert.match(harness.calls[1].prompt, /empty notes list/);

    // Turn 3 no longer receives Memory feedback
    await deliverSupervisorWake({
      home,
      events: [{ id: 'tick:3', kind: 'tick', body: {} }],
      status: 'idle',
      deps: { binding: harness.binding, openForge: async () => fakeForge(), now: () => day },
    });
    assert.doesNotMatch(harness.calls[2].prompt, /Memory feedback:/);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('writes exceeding 6000 chars are refused, leave file unchanged, and inject Memory feedback once', async () => {
  const home = mkdtempSync(join(tmpdir(), 'rt-sup-mem-cap-'));
  try {
    await addProject(home, { slug: 'acme__widget', owner: 'acme', repo: 'widget', checkout: home });
    const day = new Date(2026, 11, 11, 12, 0, 0).getTime();
    // Fill memory close to 6000 chars using 13 notes of ~450 chars each (~5850 chars)
    const seedNotes = Array.from({ length: 13 }, (_, i) => `Note ${i}: ` + 'a'.repeat(420));
    const seedRes = await replaceSupervisorMemory(home, seedNotes, day);
    assert.deepEqual(seedRes, { ok: true });
    const before = readFileSync(supervisorMemoryPath(home), 'utf8');
    assert.ok(before.length > 5500 && before.length <= MEMORY_MAX_CHARS);

    const rejectedText = 'This extra note will push memory over the 6000 char cap: ' + 'z'.repeat(300);
    const harness = makeHarness((_req, callIndex) => {
      if (callIndex === 1) return fence([{ type: 'remember', note: rejectedText }]);
      return fence([{ type: 'hold' }]);
    });

    await runSupervisorChat({
      home,
      message: 'Save that note',
      deps: { binding: harness.binding, openForge: async () => fakeForge(), now: () => day },
    });

    // File is unchanged
    assert.equal(readFileSync(supervisorMemoryPath(home), 'utf8'), before);

    // Next turn sees Memory feedback with reason and rejected text
    await deliverSupervisorWake({
      home,
      events: [{ id: 'tick:1', kind: 'tick', body: {} }],
      status: 'idle',
      deps: { binding: harness.binding, openForge: async () => fakeForge(), now: () => day },
    });
    assert.match(harness.calls[1].prompt, /Memory feedback:/);
    assert.match(harness.calls[1].prompt, /exceeds cap/);
    assert.match(harness.calls[1].prompt, /This extra note will push memory over the 6000 char cap/);

    // Following turn no longer shows Memory feedback
    await deliverSupervisorWake({
      home,
      events: [{ id: 'tick:2', kind: 'tick', body: {} }],
      status: 'idle',
      deps: { binding: harness.binding, openForge: async () => fakeForge(), now: () => day },
    });
    assert.doesNotMatch(harness.calls[2].prompt, /Memory feedback:/);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('replace_memory and remember in the same turn execute in output order', async () => {
  const home = mkdtempSync(join(tmpdir(), 'rt-sup-mem-order-'));
  try {
    const day = new Date(2026, 11, 11, 12, 0, 0).getTime();
    await appendSupervisorMemory(home, 'Stale note', day);

    const parsed = parseSupervisorDirectives(fence([
      { type: 'replace_memory', notes: ['Kept note'] },
      { type: 'remember', note: 'Appended note' },
    ]));
    await executeSupervisorActions(parsed, { home, now: () => day });

    const mem1 = await readSupervisorMemory(home);
    assert.doesNotMatch(mem1, /Stale note/);
    assert.match(mem1, /Kept note/);
    assert.match(mem1, /Appended note/);

    // Reverse order: remember first, then replace_memory overwrites it
    const reversed = parseSupervisorDirectives(fence([
      { type: 'remember', note: 'Dropped by replace' },
      { type: 'replace_memory', notes: ['Final note'] },
    ]));
    await executeSupervisorActions(reversed, { home, now: () => day });

    const mem2 = await readSupervisorMemory(home);
    assert.doesNotMatch(mem2, /Dropped by replace/);
    assert.match(mem2, /Final note/);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('buildSupervisorPrompt shows usage heading and adds cleanup hint at >= 4800 chars', () => {
  const under = buildSupervisorPrompt({
    role: 'Role',
    status: 'idle',
    memory: 'x'.repeat(MEMORY_WARN_CHARS - 1),
    events: [],
    pending: [],
    transcript: [],
    mode: 'wake',
  });
  assert.match(under, new RegExp(`Persistent memory \\(${MEMORY_WARN_CHARS - 1}/${MEMORY_MAX_CHARS} chars\\):`));
  assert.doesNotMatch(under, /replace_memory/);

  const atLimit = buildSupervisorPrompt({
    role: 'Role',
    status: 'idle',
    memory: 'x'.repeat(MEMORY_WARN_CHARS),
    events: [],
    pending: [],
    transcript: [],
    mode: 'wake',
  });
  assert.match(atLimit, new RegExp(`Persistent memory \\(${MEMORY_WARN_CHARS}/${MEMORY_MAX_CHARS} chars\\):`));
  assert.match(atLimit, /replace_memory/);
});

test('first turn after rotation includes Memory review: and later turns do not (and failed first turn retains it)', async () => {
  const home = mkdtempSync(join(tmpdir(), 'rt-sup-mem-review-'));
  try {
    await addProject(home, { slug: 'acme__widget', owner: 'acme', repo: 'widget', checkout: home });
    const day = new Date(2026, 11, 11, 12, 0, 0).getTime();
    await appendSupervisorMemory(home, 'Keep PRs small.', day);

    let failNext = false;
    let tokensToReturn = 1500;
    const calls = [];
    const binding = {
      model: 'fake-model',
      worktree: process.cwd(),
      contextThresholdTokens: 1000,
      adapter: {
        name: 'fake',
        run: async () => ({ ok: true, code: 0, stdout: '', stderr: '' }),
        runSession: async (req) => {
          calls.push(req.prompt);
          if (failNext) {
            failNext = false;
            return {
              ok: false,
              sessionId: req.sessionId,
              error: 'transient failure',
              tokens: { input: 0, output: 0, total: 0 },
            };
          }
          return {
            ok: true,
            sessionId: req.sessionId,
            text: fence([{ type: 'hold' }]),
            tokens: { input: tokensToReturn, output: 10, total: tokensToReturn + 10 },
          };
        },
      },
    };

    // Turn 1 (fresh session with memory): includes Memory review:, returns 1510 tokens (> 1000 threshold)
    await deliverSupervisorWake({
      home,
      events: [{ id: 'tick:1', kind: 'tick', body: {} }],
      status: 'idle',
      deps: { binding, openForge: async () => fakeForge(), now: () => day },
    });
    assert.match(calls[0], /Memory review:/);

    // Turn 2: contextTokens (1510) > threshold (1000) -> rotates! Simulate failed first turn after rotation.
    failNext = true;
    await assert.rejects(
      deliverSupervisorWake({
        home,
        events: [{ id: 'tick:2', kind: 'tick', body: {} }],
        status: 'idle',
        deps: { binding, openForge: async () => fakeForge(), now: () => day },
      }),
      /transient failure/,
    );
    assert.match(calls[1], /Memory review:/);
    const failedSession = await loadSupervisorSession(home);
    assert.equal(failedSession?.turnCount, 0);

    // Retry first turn of rotated session -> still has Memory review:, returns low tokens (300)
    tokensToReturn = 290;
    await deliverSupervisorWake({
      home,
      events: [{ id: 'tick:3', kind: 'tick', body: {} }],
      status: 'idle',
      deps: { binding, openForge: async () => fakeForge(), now: () => day },
    });
    assert.match(calls[2], /Memory review:/);

    // Turn 2 of rotated session -> does NOT include Memory review:
    await deliverSupervisorWake({
      home,
      events: [{ id: 'tick:4', kind: 'tick', body: {} }],
      status: 'idle',
      deps: { binding, openForge: async () => fakeForge(), now: () => day },
    });
    assert.doesNotMatch(calls[3], /Memory review:/);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('memory notes over 500 chars keep the beginning while global clipRedacted keeps the tail', async () => {
  const home = mkdtempSync(join(tmpdir(), 'rt-sup-mem-clip-'));
  try {
    const longNote = 'START_MARKER ' + 'm'.repeat(520) + ' END_MARKER';
    assert.match(clipRedacted(longNote, 500), /END_MARKER$/);
    assert.doesNotMatch(clipRedacted(longNote, 500), /^START_MARKER/);

    const parsed = parseSupervisorDirectives(fence([{ type: 'remember', note: longNote }]));
    assert.equal(parsed.length, 1);
    assert.equal(parsed[0].type, 'remember');
    if (parsed[0].type === 'remember') {
      assert.match(parsed[0].note, /^START_MARKER/);
      assert.doesNotMatch(parsed[0].note, /END_MARKER/);
      assert.ok(parsed[0].note.length <= 500);
    }

    await appendSupervisorMemory(home, longNote, new Date(2026, 11, 11, 12, 0, 0).getTime());
    const stored = await readSupervisorMemory(home);
    assert.match(stored, /START_MARKER/);
    assert.doesNotMatch(stored, /END_MARKER/);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('memory dates use local date instead of UTC (after 16:00 Pacific)', () => {
  const home = mkdtempSync(join(tmpdir(), 'rt-sup-mem-tz-'));
  try {
    // 2026-12-11T17:00:00-08:00 is 2026-12-12T01:00:00Z in UTC
    const ms = Date.parse('2026-12-11T17:00:00-08:00');
    const script = `
      import { appendSupervisorMemory, readSupervisorMemory } from './runtime/supervisor-control.ts';
      await appendSupervisorMemory(${JSON.stringify(home)}, 'Evening Pacific note', ${ms});
      console.log(await readSupervisorMemory(${JSON.stringify(home)}));
    `;
    const output = execFileSync(process.execPath, ['--input-type=module', '-e', script], {
      cwd: process.cwd(),
      env: { ...process.env, TZ: 'America/Los_Angeles' },
      encoding: 'utf8',
    });
    assert.match(output, /- \[2026-12-11\] Evening Pacific note/);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('supervisor-session.md includes memory rules', async () => {
  const prompt = await loadSupervisorRolePrompt();
  assert.match(prompt, /owner decisions, bans, preferences/i);
  assert.match(prompt, /Never edit `memory\.md` with shell tools/i);
  assert.match(prompt, /never delete rules the owner set as long-term/i);
});

test('atomicWriteFile cleans up temp file on writeFile or rename error', async () => {
  const home = mkdtempSync(join(tmpdir(), 'rt-sup-mem-atomic-'));
  try {
    const target = join(home, 'memory.md');
    await assert.rejects(
      atomicWriteFile(target, 'hello', {
        writeFile: async (tmpPath, data, enc) => {
          await writeFile(tmpPath, data, enc);
          throw new Error('simulated write failure');
        },
        rename,
        rm,
      }),
      /simulated write failure/,
    );
    assert.deepEqual(readdirSync(home), []);

    // Real rename failure: memory.md is a directory
    const memPath = supervisorMemoryPath(home);
    mkdirSync(memPath, { recursive: true });
    await assert.rejects(appendSupervisorMemory(home, 'Should fail on rename'));
    const leftovers = readdirSync(dirname(memPath)).filter((name) => name.includes('.tmp-'));
    assert.deepEqual(leftovers, []);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('replaceSupervisorMemory ignores bullet-only and date-only entries without wiping non-empty memory', async () => {
  const home = mkdtempSync(join(tmpdir(), 'rt-sup-mem-blank-'));
  try {
    const day = new Date(2026, 11, 11, 12, 0, 0).getTime();
    await appendSupervisorMemory(home, 'Keep this rule', day);
    const before = readFileSync(supervisorMemoryPath(home), 'utf8');

    const refused = await replaceSupervisorMemory(
      home,
      ['-', '---', '[2026-12-10]', '- [2026-12-10]', '   '],
      day,
    );
    assert.equal(refused.ok, false);
    assert.match(refused.reason, /empty notes list/);
    assert.equal(readFileSync(supervisorMemoryPath(home), 'utf8'), before);
    assert.equal(existsSync(supervisorMemoryBackupPath(home)), false);

    const accepted = await replaceSupervisorMemory(
      home,
      ['-', '- [2026-12-10]', 'Valid surviving note', '[2026-12-09]'],
      day,
    );
    assert.deepEqual(accepted, { ok: true });
    const after = readFileSync(supervisorMemoryPath(home), 'utf8');
    assert.equal(after, '# Supervisor Memory\n\n- [2026-12-11] Valid surviving note\n');
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('replaceSupervisorMemory deduplicates notes ignoring [YYYY-MM-DD] date prefixes and preserves first date', async () => {
  const home = mkdtempSync(join(tmpdir(), 'rt-sup-mem-dedup-'));
  try {
    const day2 = new Date(2026, 11, 11, 12, 0, 0).getTime();
    const res = await replaceSupervisorMemory(
      home,
      [
        '[2026-12-08] Shared rule',
        '- [2026-12-10] Shared rule',
        'Shared rule',
        'Undated first',
        '[2026-12-05] Undated first',
      ],
      day2,
    );
    assert.deepEqual(res, { ok: true });
    const stored = readFileSync(supervisorMemoryPath(home), 'utf8');
    assert.equal(
      stored,
      '# Supervisor Memory\n\n- [2026-12-08] Shared rule\n- [2026-12-11] Undated first\n',
    );
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('compactSupervisorMemoryContent compacts closed issues/PRs into single-line entries idempotently while keeping active lanes and blockers', () => {
  const input = [
    '# Supervisor Memory',
    '',
    '- [2026-12-08] Always hold releases on Fridays.',
    '- [2026-12-08] Discussion #1430: reference message IDs instead of full history.',
    '- [2026-12-09] #101 is blocked on flaky CI; waiting for rerun.',
    '- [2026-12-10] #101 retry succeeded and PR merged.',
    '- [2026-12-10] PR #102 merged for hotfix.',
    '- [2026-12-10] #202 active lane in review (PR #203); next: check CI.',
    '- [2026-12-10] #303 open blocker awaiting owner approval.',
    '- [2026-12-10] #101 and #202 share a dependency.',
  ].join('\n');

  const ctx = {
    openIssues: new Set([202, 303]),
    closedIssues: new Set([101]),
    closedIssueTitles: { 101: 'Fix auth token refresh' },
    activeIssues: new Set([202]),
    activePrs: new Set([203]),
    openBlockerIssues: new Set([303]),
    allProjectsListed: true,
  };

  const first = compactSupervisorMemoryContent(input, ctx, Date.UTC(2026, 11, 11));
  assert.equal(first.changed, true);
  assert.equal(first.compactedCount, 3);
  assert.equal(
    first.content,
    [
      '# Supervisor Memory',
      '',
      '- [2026-12-08] Always hold releases on Fridays.',
      '- [2026-12-08] Discussion #1430: reference message IDs instead of full history.',
      '- [2026-12-10] #101 [closed] Fix auth token refresh',
      '- [2026-12-10] #102 [closed] merged for hotfix.',
      '- [2026-12-10] #202 active lane in review (PR #203); next: check CI.',
      '- [2026-12-10] #303 open blocker awaiting owner approval.',
      '- [2026-12-10] #101 and #202 share a dependency.',
      '',
    ].join('\n'),
  );

  // Second run is strictly idempotent.
  const second = compactSupervisorMemoryContent(first.content, ctx, Date.UTC(2026, 11, 11));
  assert.equal(second.changed, false);
  assert.equal(second.compactedCount, 0);
  assert.equal(second.content, first.content);
});

test('compactSupervisorMemory persists across reloads and deliverSupervisorWake keeps active lanes and blockers structured', async () => {
  const home = mkdtempSync(join(tmpdir(), 'rt-sup-mem-compact-'));
  try {
    const day1 = new Date(2026, 11, 9, 12, 0, 0).getTime();
    const day2 = new Date(2026, 11, 10, 12, 0, 0).getTime();
    const cfg = defaultProjectConfig({ owner: 'acme', repo: 'widget', checkout: home });
    cfg.requiredChecks = ['ci'];
    await writeProjectConfig(home, cfg);
    await addProject(home, { slug: 'acme__widget', owner: 'acme', repo: 'widget', checkout: home });
    const state = emptyState(1);
    state.lanes[0].issue = 202;
    state.lanes[0].stage = 'ci-wait';
    state.lanes[0].pr = 203;
    state.lanes[0].head = 'abc1234';
    await saveState(home, 'acme__widget', state);

    const inbox = openSupervisorInbox(home, { now: () => day1 });
    inbox.enqueue({ kind: 'block', issue: 303, slug: 'acme__widget', reason: 'Needs deploy key' });

    await appendSupervisorMemory(home, '#101 blocked on CI; waiting for rerun.', day1);
    await appendSupervisorMemory(home, '#101 PR opened and merged.', day2);
    await appendSupervisorMemory(home, '#202 lane-1 in ci-wait (PR #203).', day2);
    await appendSupervisorMemory(home, '#303 blocked on deploy key.', day2);
    await appendSupervisorMemory(home, 'Owner rule: always squash merge.', day1);

    const forge = {
      ...fakeForge(),
      listIssues: async () => [
        { number: 101, title: 'Fix login redirect', body: '', labels: [], state: 'closed' },
        { number: 202, title: 'Add metrics endpoint', body: 'Files: runtime/metrics.ts\n', labels: ['ss:go', 'ss:wip'], state: 'open' },
        { number: 303, title: 'Configure deploy key', body: '', labels: ['ss:blocked'], state: 'open' },
      ],
      checks: async () => [{ name: 'ci', status: 'in_progress', conclusion: null }],
    };

    const harness1 = makeHarness(() => fence([{ type: 'hold', reason: 'monitoring' }]));
    await deliverSupervisorWake({
      home,
      events: [{ id: 'tick:1', kind: 'tick', body: {} }],
      status: 'acme/widget lane 1: #202 ci-wait',
      deps: { binding: harness1.binding, openForge: async () => forge, now: () => day2 },
    });

    // Prompt received compacted memory, structured active lane, and structured open blocker context.
    assert.match(harness1.calls[0].prompt, /- \[2026-12-10\] #101 \[closed\] Fix login redirect/);
    assert.doesNotMatch(harness1.calls[0].prompt, /#101 blocked on CI/);
    assert.match(harness1.calls[0].prompt, /Active lanes:\nacme\/widget 1: #202 Add metrics endpoint \| stage=ci-wait pr=#203 ci=pending \| next: wait for CI checks/);
    assert.match(harness1.calls[0].prompt, /#303 Needs deploy key \| next: self-unblock if recoverable from logs\/CI, else escalate to owner/);

    // Compacted state is persisted on disk and survives a fresh reload / restart.
    const persisted = await readSupervisorMemory(home);
    assert.match(persisted, /- \[2026-12-10\] #101 \[closed\] Fix login redirect/);
    assert.match(persisted, /- \[2026-12-10\] #202 lane-1 in ci-wait \(PR #203\)\./);
    assert.match(persisted, /- \[2026-12-10\] #303 blocked on deploy key\./);
    assert.match(persisted, /- \[2026-12-09\] Owner rule: always squash merge\./);
    assert.equal(existsSync(supervisorMemoryBackupPath(home)), true);

    // Re-running compaction directly is idempotent and does not rewrite memory.md.
    const secondCompact = await compactSupervisorMemory(home, {
      openIssues: new Set([202, 303]),
      closedIssues: new Set([101]),
      closedIssueTitles: { 101: 'Fix login redirect' },
      activeIssues: new Set([202]),
      activePrs: new Set([203]),
      openBlockerIssues: new Set([303]),
      allProjectsListed: true,
    }, day2);
    assert.equal(secondCompact.changed, false);
    assert.equal(secondCompact.compactedCount, 0);

    // Simulated supervisor restart (fresh harness / new wake): reads persisted compacted memory.
    const harness2 = makeHarness(() => fence([{ type: 'hold', reason: 'still monitoring' }]));
    await deliverSupervisorWake({
      home,
      events: [{ id: 'tick:2', kind: 'tick', body: {} }],
      status: 'acme/widget lane 1: #202 ci-wait',
      deps: { binding: harness2.binding, openForge: async () => forge, now: () => day2 + 60_000 },
    });
    assert.match(harness2.calls[0].prompt, /- \[2026-12-10\] #101 \[closed\] Fix login redirect/);
    assert.equal(await readSupervisorMemory(home), persisted);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('appendSupervisorMemory, replaceSupervisorMemory, and compactSupervisorMemoryContent fall back from invalid timestamps', async () => {
  const home = mkdtempSync(join(tmpdir(), 'rt-sup-mem-bad-ts-'));
  try {
    const invalidTimes = [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, 1e16];
    for (const [idx, badNow] of invalidTimes.entries()) {
      await appendSupervisorMemory(home, `Appended note ${idx}`, badNow);
    }
    const appended = await readSupervisorMemory(home);
    assert.doesNotMatch(appended, /NaN-NaN-NaN/);
    assert.match(appended, /^- \[\d{4}-\d{2}-\d{2}\] Appended note 0$/m);
    assert.match(appended, /^- \[\d{4}-\d{2}-\d{2}\] Appended note 3$/m);

    for (const [idx, badNow] of invalidTimes.entries()) {
      const res = await replaceSupervisorMemory(home, [`Replaced note ${idx}`], () => badNow);
      assert.deepEqual(res, { ok: true });
      const stored = await readSupervisorMemory(home);
      assert.doesNotMatch(stored, /NaN-NaN-NaN/);
      assert.match(stored, new RegExp(`^- \\[\\d{4}-\\d{2}-\\d{2}\\] Replaced note ${idx}$`, 'm'));
    }

    for (const badNow of invalidTimes) {
      const compacted = compactSupervisorMemoryContent(
        '# Supervisor Memory\n\n- #101 merged.',
        { closedIssues: new Set([101]), closedIssueTitles: { 101: 'Fix bug' } },
        () => badNow,
      );
      assert.equal(compacted.changed, true);
      assert.doesNotMatch(compacted.content, /NaN-NaN-NaN/);
      assert.match(compacted.content, /^- \[\d{4}-\d{2}-\d{2}\] #101 \[closed\] Fix bug$/m);
    }
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('compactSupervisorMemoryContent rejects #0 and unsafe integer issue refs in extractIssueRefs and alreadyCompacted', () => {
  const input = [
    '# Supervisor Memory',
    '',
    '- [2026-12-08] #0 [closed] zero entry one',
    '- [2026-12-09] #0 [closed] zero entry two',
    '- [2026-12-08] #99999999999999999999 [closed] huge entry one',
    '- [2026-12-09] #99999999999999999998 [closed] huge entry two',
    '- [2026-12-10] #0 fake zero note',
    '- [2026-12-10] #99999999999999999999 huge note',
  ].join('\n');

  const res = compactSupervisorMemoryContent(
    input,
    { allProjectsListed: true, openIssues: new Set(), closedIssues: new Set([0]) },
    Date.UTC(2026, 11, 11),
  );
  assert.equal(res.changed, false);
  assert.equal(res.compactedCount, 0);
  assert.equal(res.content, input);
});

test('compactSupervisorMemoryContent uses Object.hasOwn when looking up closedIssueTitles on plain objects', () => {
  const proto = { 101: 'Inherited proto title' };
  const titles = Object.create(proto);
  titles[102] = 'Own title';

  const input = [
    '# Supervisor Memory',
    '',
    '- [2026-12-10] #101 fixed login timeout.',
    '- [2026-12-10] #102 fixed logout redirect.',
  ].join('\n');

  const res = compactSupervisorMemoryContent(
    input,
    { closedIssues: new Set([101, 102]), closedIssueTitles: titles },
    Date.UTC(2026, 11, 11),
  );
  assert.equal(res.changed, true);
  assert.match(res.content, /- \[2026-12-10\] #101 \[closed\] fixed login timeout\./);
  assert.doesNotMatch(res.content, /Inherited proto title/);
  assert.match(res.content, /- \[2026-12-10\] #102 \[closed\] Own title/);
});

test('appendSupervisorMemoryFeedback ignores blank reasons', async () => {
  const home = mkdtempSync(join(tmpdir(), 'rt-sup-mem-blank-fb-'));
  try {
    await appendSupervisorMemoryFeedback(home, '   \n\t  ', 'some rejected text');
    assert.equal(existsSync(supervisorMemoryFeedbackPath(home)), false);

    await appendSupervisorMemoryFeedback(home, 'Real refusal reason', 'bad note');
    const before = readFileSync(supervisorMemoryFeedbackPath(home), 'utf8');
    await appendSupervisorMemoryFeedback(home, '', 'another note');
    await appendSupervisorMemoryFeedback(home, '  ', 'third note');
    assert.equal(readFileSync(supervisorMemoryFeedbackPath(home), 'utf8'), before);
    assert.equal(await readSupervisorMemoryFeedback(home), 'Real refusal reason\nRejected: bad note');
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('readTranscript trims at and formatChatHistory sanitizes unparseable multiline timestamps', async () => {
  const home = mkdtempSync(join(tmpdir(), 'rt-sup-mem-transcript-ts-'));
  try {
    const dir = dirname(supervisorMemoryPath(home));
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, 'transcript.jsonl'),
      [
        JSON.stringify({ at: '  2026-12-11T12:00:00.000Z  ', role: 'owner', text: 'trimmed iso' }),
        JSON.stringify({ at: '   ', role: 'supervisor', text: 'blank ts' }),
        JSON.stringify({ at: 'bad\nline\t ts', role: 'owner', text: 'multiline bad ts' }),
      ].join('\n') + '\n',
      'utf8',
    );

    const lines = await readTranscript(home);
    assert.equal(lines.length, 3);
    assert.equal(lines[0].at, '2026-12-11T12:00:00.000Z');
    assert.equal('at' in lines[1], false);
    assert.equal(lines[2].at, 'bad\nline\t ts');

    const formatted = formatChatHistory([
      ...lines,
      { at: '\n\t', role: 'supervisor', text: 'whitespace only bad ts' },
    ]);
    const formattedLines = formatted.split('\n');
    assert.equal(formattedLines.length, 4);
    assert.match(formattedLines[0], /^\[\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}\] owner: trimmed iso$/);
    assert.equal(formattedLines[1], '[-] supervisor: blank ts');
    assert.equal(formattedLines[2], '[bad line ts] owner: multiline bad ts');
    assert.equal(formattedLines[3], '[-] supervisor: whitespace only bad ts');
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('memory helpers guard non-string and malformed inputs without throwing TypeError', async () => {
  const home = mkdtempSync(join(tmpdir(), 'rt-sup-mem-non-string-'));
  try {
    const day = new Date(2026, 11, 11, 12, 0, 0).getTime();

    // appendSupervisorMemory ignores non-string note
    for (const bad of [null, undefined, 42, { text: 'obj' }, ['arr']]) {
      const res = await appendSupervisorMemory(home, bad, day);
      assert.deepEqual(res, { ok: true });
    }
    assert.equal(existsSync(supervisorMemoryPath(home)), false);

    // replaceSupervisorMemory treats non-array notes as empty
    for (const bad of [null, undefined, 'not-an-array', 123, {}]) {
      const res = await replaceSupervisorMemory(home, bad, day);
      assert.deepEqual(res, { ok: true });
    }
    assert.equal(existsSync(supervisorMemoryPath(home)), false);

    // replaceSupervisorMemory skips non-string entries and keeps valid strings
    const replaced = await replaceSupervisorMemory(home, [null, 123, 'Valid note', undefined, { a: 1 }], day);
    assert.deepEqual(replaced, { ok: true });
    assert.equal(readFileSync(supervisorMemoryPath(home), 'utf8'), '# Supervisor Memory\n\n- [2026-12-11] Valid note\n');

    // replaceSupervisorMemory with non-array notes refuses to overwrite non-empty memory
    const refused = await replaceSupervisorMemory(home, null, day);
    assert.equal(refused.ok, false);
    assert.match(refused.reason, /empty notes list/);

    // compactSupervisorMemoryContent handles non-string content
    for (const bad of [null, undefined, 123, {}, []]) {
      assert.deepEqual(compactSupervisorMemoryContent(bad, {}, day), {
        changed: false,
        compactedCount: 0,
        content: '',
      });
    }

    // appendSupervisorMemoryFeedback handles non-string reason/rejected and filters malformed existing entries
    const fbPath = supervisorMemoryFeedbackPath(home);
    mkdirSync(dirname(fbPath), { recursive: true });
    writeFileSync(
      fbPath,
      JSON.stringify([null, 42, 'bad', ['nested'], { reason: 'Kept reason', rejected: 'kept rejected' }]),
      'utf8',
    );

    await appendSupervisorMemoryFeedback(home, null, 'ignored');
    await appendSupervisorMemoryFeedback(home, 123, 'ignored');
    await appendSupervisorMemoryFeedback(home, 'New reason', null);

    const parsed = JSON.parse(readFileSync(fbPath, 'utf8'));
    assert.deepEqual(parsed, [
      { reason: 'Kept reason', rejected: 'kept rejected' },
      { reason: 'New reason', rejected: '' },
    ]);
    assert.equal(
      await readSupervisorMemoryFeedback(home),
      'Kept reason\nRejected: kept rejected\n\nNew reason',
    );
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

function describeBad(value) {
  if (typeof value === 'symbol') return value.toString();
  if (value === null) return 'null';
  if (typeof value === 'object' && Object.getPrototypeOf(value) === null) return 'Object.create(null)';
  try {
    return JSON.stringify(value);
  } catch {
    return Object.prototype.toString.call(value);
  }
}

const BAD_HOMES = [null, undefined, '', '   ', '\t\n', 'bad\0path', '\0', 0, 1, false, true, Symbol('home'), Object.create(null), [], {}];
const BAD_SUPERVISORS = [null, 1, false, Symbol('supervisor'), Object.create(null), 'bad\0name'];

test('atomicWriteFile rejects malformed path, content, and ops and ignores rm cleanup throws', async () => {
  const home = mkdtempSync(join(tmpdir(), 'rt-sup-mem-atomic-guard-'));
  try {
    const target = join(home, 'memory.md');
    const badPaths = [null, undefined, '', '   ', '\n\t', 'bad\0path', '\0', 1, Symbol('path'), Object.create(null), {}];
    for (const path of badPaths) {
      await assert.rejects(
        atomicWriteFile(path, 'hello'),
        { name: 'TypeError', message: 'atomicWriteFile path must be a non-empty string without NUL' },
        `path ${describeBad(path)}`,
      );
    }
    const badContents = [null, undefined, 1, false, Symbol('content'), Object.create(null), {}, []];
    for (const content of badContents) {
      let writes = 0;
      await assert.rejects(
        atomicWriteFile(target, content, {
          writeFile() { writes += 1; },
          rename,
          rm,
        }),
        { name: 'TypeError', message: 'atomicWriteFile content must be a string' },
        `content ${describeBad(content)}`,
      );
      assert.equal(writes, 0, describeBad(content));
    }

    const badOps = [
      null,
      1,
      'ops',
      Symbol('ops'),
      [],
      Object.create(null),
      { writeFile, rename },
      { writeFile: Symbol('write'), rename, rm },
      { writeFile: null, rename, rm },
      { writeFile, rename: 'no', rm },
      { writeFile, rename, rm: Object.create(null) },
    ];
    for (const ops of badOps) {
      await assert.rejects(
        atomicWriteFile(target, 'hello', ops),
        { name: 'TypeError', message: 'atomicWriteFile ops must be an object with callable writeFile, rename, and rm' },
        `ops ${describeBad(ops)}`,
      );
    }
    const throwingOps = { rename, rm };
    Object.defineProperty(throwingOps, 'writeFile', {
      get() {
        throw Symbol('writeFile');
      },
    });
    await assert.rejects(
      atomicWriteFile(target, 'hello', throwingOps),
      /callable writeFile, rename, and rm/,
    );

    const nullProtoOps = Object.create(null);
    nullProtoOps.writeFile = writeFile;
    nullProtoOps.rename = rename;
    nullProtoOps.rm = rm;
    await atomicWriteFile(target, 'from null proto ops', nullProtoOps);
    assert.equal(readFileSync(target, 'utf8'), 'from null proto ops');

    for (const thrown of [new Error('rm'), Symbol('rm'), Object.create(null), 'rm', 12n]) {
      let cleaned = 0;
      await assert.rejects(
        atomicWriteFile(target, 'next', {
          writeFile() {
            throw new Error('write failed');
          },
          rename,
          rm() {
            cleaned += 1;
            throw thrown;
          },
        }),
        (err) => err instanceof Error && err.message === 'write failed',
        `sync rm throw ${describeBad(thrown)}`,
      );
      assert.equal(cleaned, 1);

      await assert.rejects(
        atomicWriteFile(target, 'next', {
          async writeFile() {
            throw new Error('async write failed');
          },
          rename,
          rm() {
            return Promise.reject(thrown);
          },
        }),
        (err) => err instanceof Error && err.message === 'async write failed',
      );
    }
    assert.equal(readFileSync(target, 'utf8'), 'from null proto ops');
    assert.deepEqual(readdirSync(home).filter((name) => name.includes('.tmp-')), []);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('path helpers reject blank, NUL, non-string, Symbol, and null-prototype homes', () => {
  for (const home of BAD_HOMES) {
    for (const fn of [supervisorMemoryPath, supervisorMemoryBackupPath, supervisorMemoryFeedbackPath]) {
      assert.throws(
        () => fn(home),
        { name: 'TypeError', message: 'home must be a non-empty string without NUL' },
        `${fn.name} ${describeBad(home)}`,
      );
    }
  }
  const home = mkdtempSync(join(tmpdir(), 'rt-sup-mem-path-'));
  try {
    assert.equal(supervisorMemoryPath(`  ${home}  `), supervisorMemoryPath(home));
    assert.equal(supervisorMemoryBackupPath(`\n${home}\t`), supervisorMemoryBackupPath(home));
    for (const supervisor of BAD_SUPERVISORS) {
      assert.throws(
        () => supervisorMemoryPath(home, supervisor),
        { name: 'TypeError', message: 'supervisor must be a string without NUL' },
        describeBad(supervisor),
      );
      assert.throws(
        () => supervisorMemoryFeedbackPath(home, supervisor),
        /supervisor must be a string without NUL/,
      );
    }
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('memory read/write/feedback/compaction helpers no-op on invalid home and supervisor', async () => {
  const day = new Date(2026, 11, 11, 12, 0, 0).getTime();
  for (const home of BAD_HOMES) {
    assert.equal(await readSupervisorMemory(home), '', describeBad(home));
    assert.deepEqual(await appendSupervisorMemory(home, 'should not write', day), { ok: true });
    assert.deepEqual(await replaceSupervisorMemory(home, ['should not write'], day), { ok: true });
    assert.equal(await readSupervisorMemoryFeedback(home), '');
    await appendSupervisorMemoryFeedback(home, 'reason', 'rejected');
    await clearSupervisorMemoryFeedback(home);
    assert.deepEqual(await compactSupervisorMemory(home, { closedIssues: new Set([1]) }, day), {
      changed: false,
      compactedCount: 0,
      content: '',
    });
    assert.deepEqual(await readTranscript(home), []);
    await appendTranscript(home, 'owner', 'hello');
  }

  const home = mkdtempSync(join(tmpdir(), 'rt-sup-mem-bad-sup-'));
  try {
    for (const supervisor of BAD_SUPERVISORS) {
      assert.equal(await readSupervisorMemory(home, supervisor), '');
      assert.deepEqual(await appendSupervisorMemory(home, 'skip', day, supervisor), { ok: true });
      assert.deepEqual(await replaceSupervisorMemory(home, ['skip'], day, supervisor), { ok: true });
      assert.equal(await readSupervisorMemoryFeedback(home, supervisor), '');
      await appendSupervisorMemoryFeedback(home, 'reason', 'rejected', supervisor);
      await clearSupervisorMemoryFeedback(home, supervisor);
      assert.deepEqual(await compactSupervisorMemory(home, {}, day, supervisor), {
        changed: false,
        compactedCount: 0,
        content: '',
      });
      assert.deepEqual(await readTranscript(home, supervisor), []);
      await appendTranscript(home, 'owner', 'hello', supervisor);
    }
    assert.equal(existsSync(supervisorMemoryPath(home)), false);
    assert.equal(existsSync(supervisorMemoryFeedbackPath(home)), false);
    assert.equal(existsSync(join(dirname(supervisorMemoryPath(home)), 'transcript.jsonl')), false);

    await appendSupervisorMemory(`  ${home}  `, 'padded home note', day);
    assert.match(await readSupervisorMemory(home), /padded home note/);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('resolveTimestamp falls back when now() throws a non-Error', async () => {
  const home = mkdtempSync(join(tmpdir(), 'rt-sup-mem-throwing-now-'));
  try {
    const thrown = [new Error('now'), 'now', Symbol('now'), Object.create(null), 12n];
    for (const [index, value] of thrown.entries()) {
      const appended = await appendSupervisorMemory(home, `Thrown now ${index}`, () => {
        throw value;
      });
      assert.deepEqual(appended, { ok: true });
      const replaced = await replaceSupervisorMemory(home, [`Replaced thrown now ${index}`], () => {
        throw value;
      });
      assert.deepEqual(replaced, { ok: true });
      const stored = await readSupervisorMemory(home);
      assert.doesNotMatch(stored, /NaN-NaN-NaN/);
      assert.match(stored, new RegExp(`^- \\[\\d{4}-\\d{2}-\\d{2}\\] Replaced thrown now ${index}$`, 'm'));

      const compacted = compactSupervisorMemoryContent(
        '# Supervisor Memory\n\n- #101 merged.',
        { closedIssues: new Set([101]), closedIssueTitles: { 101: 'Fix bug' } },
        () => {
          throw value;
        },
      );
      assert.equal(compacted.changed, true);
      assert.match(compacted.content, /^- \[\d{4}-\d{2}-\d{2}\] #101 \[closed\] Fix bug$/m);
    }

    const persisted = await compactSupervisorMemory(home, null, () => {
      throw Symbol('compact now');
    });
    assert.equal(persisted.changed, false);
    assert.match(await readSupervisorMemory(home), /Replaced thrown now 4/);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('compactSupervisorMemoryContent guards malformed context, sets, and titles', () => {
  const input = '# Supervisor Memory\n\n- [2026-12-10] #101 merged after review.\n';
  const day = Date.UTC(2026, 11, 11);
  for (const context of [null, undefined, 0, 1, 'ctx', false, true, Symbol('ctx'), Object.create(null), []]) {
    const res = compactSupervisorMemoryContent(input, context, day);
    assert.equal(res.changed, false, describeBad(context));
    assert.equal(res.content, input);
  }

  const badSets = [
    null,
    undefined,
    0,
    'set',
    true,
    Symbol('set'),
    Object.create(null),
    [],
    {},
    { has: 'no' },
    { has: null },
    { has: Symbol('has') },
    { has() { throw Symbol('has'); } },
    { has() { throw Object.create(null); } },
  ];
  for (const bad of badSets) {
    assert.doesNotThrow(() => compactSupervisorMemoryContent(input, {
      activeIssues: bad,
      activePrs: bad,
      openBlockerIssues: bad,
      openIssues: bad,
      closedIssues: bad,
      allProjectsListed: true,
    }, day), describeBad(bad));
  }

  for (const titles of [null, undefined, 0, 'title', true, Symbol('titles'), Object.create(null), []]) {
    const res = compactSupervisorMemoryContent(input, {
      closedIssues: new Set([101]),
      closedIssueTitles: titles,
    }, day);
    assert.equal(res.changed, true, describeBad(titles));
    assert.match(res.content, /#101 \[closed\] merged after review/);
  }

  const throwingTitles = new Map();
  throwingTitles.get = () => {
    throw Symbol('title');
  };
  const fromThrowingMap = compactSupervisorMemoryContent(input, {
    closedIssues: new Set([101]),
    closedIssueTitles: throwingTitles,
  }, day);
  assert.equal(fromThrowingMap.changed, true);
  assert.match(fromThrowingMap.content, /#101 \[closed\] merged after review/);

  const throwingContext = {};
  Object.defineProperty(throwingContext, 'closedIssues', {
    get() {
      throw Symbol('closed');
    },
  });
  Object.defineProperty(throwingContext, 'closedIssueTitles', {
    get() {
      throw Object.create(null);
    },
  });
  Object.defineProperty(throwingContext, 'openIssues', {
    get() {
      throw 'open';
    },
  });
  assert.equal(compactSupervisorMemoryContent(input, throwingContext, day).changed, false);

  const nullProto = Object.create(null);
  nullProto.closedIssues = new Set([101]);
  nullProto.closedIssueTitles = Object.create(null);
  nullProto.closedIssueTitles[101] = '  Null proto title  ';
  nullProto.allProjectsListed = true;
  const fromNullProto = compactSupervisorMemoryContent(input, nullProto, day);
  assert.match(fromNullProto.content, /#101 \[closed\] Null proto title/);
});

test('transcript helpers guard non-array lines, invalid roles, and non-string fields', async () => {
  const home = mkdtempSync(join(tmpdir(), 'rt-sup-mem-transcript-guard-'));
  try {
    for (const role of [null, undefined, 'owner ', 'neither', 1, Symbol('owner'), Object.create(null)]) {
      await appendTranscript(home, role, 'ignored');
    }
    for (const text of [null, undefined, 1, Symbol('text'), Object.create(null), {}]) {
      await appendTranscript(home, 'owner', text);
    }
    assert.equal(existsSync(join(dirname(supervisorMemoryPath(home)), 'transcript.jsonl')), false);

    await appendTranscript(home, 'owner', 'kept line');
    const lines = await readTranscript(home);
    assert.equal(lines.length, 1);
    assert.equal(lines[0].text, 'kept line');

    const dir = dirname(supervisorMemoryPath(home));
    writeFileSync(
      join(dir, 'transcript.jsonl'),
      [
        'null',
        '1',
        '"str"',
        '{}',
        JSON.stringify({ role: 'other', text: 'nope' }),
        JSON.stringify({ role: 'owner', text: 1 }),
        JSON.stringify({ role: 'owner', text: 'ok', at: 1 }),
        JSON.stringify({ role: 'supervisor', text: 'ok2', at: null }),
        JSON.stringify({ role: 'owner', text: 'trimmed', at: '  2026-12-11T12:00:00.000Z  ' }),
      ].join('\n') + '\n',
      'utf8',
    );
    const read = await readTranscript(home);
    assert.deepEqual(read.map((line) => ({ role: line.role, text: line.text, at: line.at })), [
      { role: 'owner', text: 'ok', at: undefined },
      { role: 'supervisor', text: 'ok2', at: undefined },
      { role: 'owner', text: 'trimmed', at: '2026-12-11T12:00:00.000Z' },
    ]);

    const badLines = [null, undefined, 'lines', 1, Symbol('lines'), Object.create(null), {}, { length: 1 }];
    for (const candidate of badLines) {
      assert.deepEqual(formatTranscript(candidate), [], describeBad(candidate));
      assert.equal(formatChatHistory(candidate), '', describeBad(candidate));
    }

    const nullProto = Object.create(null);
    nullProto.role = 'supervisor';
    nullProto.text = 'null proto line';
    nullProto.at = Object.create(null);
    const formatted = formatChatHistory([
      null,
      1,
      'x',
      Symbol('entry'),
      Object.create(null),
      { role: 'nope', text: 'bad role' },
      { role: Symbol('owner'), text: 'symbol role' },
      { role: 'owner', text: Symbol('text') },
      { role: 'owner', text: Object.create(null) },
      { role: 'owner', text: 'symbol at', at: Symbol('at') },
      nullProto,
    ]);
    assert.equal(formatted, '[-] owner: symbol at\n[-] supervisor: null proto line');
    assert.deepEqual(formatTranscript([
      { role: 'owner', text: Symbol('text') },
      { role: 'supervisor', text: 'visible' },
    ]), ['supervisor: visible']);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('memory feedback helpers skip malformed entries without throwing', async () => {
  const home = mkdtempSync(join(tmpdir(), 'rt-sup-mem-feedback-guard-'));
  try {
    for (const reason of [null, undefined, 1, Symbol('reason'), Object.create(null), {}, '   ']) {
      await appendSupervisorMemoryFeedback(home, reason, 'rejected');
    }
    await appendSupervisorMemoryFeedback(home, 'real reason', Symbol('rejected'));
    assert.equal(await readSupervisorMemoryFeedback(home), 'real reason');

    const fbPath = supervisorMemoryFeedbackPath(home);
    writeFileSync(
      fbPath,
      JSON.stringify([
        null,
        1,
        'str',
        ['nested'],
        { reason: 1 },
        { reason: '   ' },
        { rejected: 'only rejected' },
        { reason: 'Kept', rejected: { bad: true } },
        { reason: 'Second', rejected: 'nope' },
      ]),
      'utf8',
    );
    assert.equal(await readSupervisorMemoryFeedback(home), 'Kept\n\nSecond\nRejected: nope');

    writeFileSync(fbPath, '{"not":"an array"}', 'utf8');
    assert.equal(await readSupervisorMemoryFeedback(home), '');
    await appendSupervisorMemoryFeedback(home, 'After object', null);
    assert.deepEqual(JSON.parse(readFileSync(fbPath, 'utf8')), [
      { reason: 'After object', rejected: '' },
    ]);

    writeFileSync(fbPath, 'not-json', 'utf8');
    assert.equal(await readSupervisorMemoryFeedback(home), '');
    await clearSupervisorMemoryFeedback(home);
    assert.equal(existsSync(fbPath), false);
    await clearSupervisorMemoryFeedback(home);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
