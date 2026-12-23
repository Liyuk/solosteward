import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { openInterventions, recordIntervention } from '../../runtime/interventions.ts';
import { runLaneCycle } from '../../runtime/lanes.ts';
import { defaultProjectConfig } from '../../runtime/project-config.ts';
import { addProject, emptyState, projectDir } from '../../runtime/registry.ts';
import { executeSupervisorActions } from '../../runtime/supervisor-control.ts';
import { collect } from '../../scripts/rt-bench.mjs';

const realIo = {
  async readText(path) {
    try {
      return await readFile(path, 'utf8');
    } catch (err) {
      if (err && err.code === 'ENOENT') return null;
      throw err;
    }
  },
};

function makeForge(issues = [], extra = {}) {
  return {
    listIssues: async () => issues,
    addLabels: async () => {},
    removeLabels: async () => {},
    comment: async () => {},
    listComments: async () => [],
    closeIssue: async () => {},
    findPull: async () => null,
    openPull: async () => ({ number: 1 }),
    checks: async () => [],
    failedLog: async () => '',
    merge: async () => {},
    defaultBranch: async () => 'main',
    defaultHead: async () => 'abc123',
    createIssue: async () => ({ number: 1 }),
    diff: async () => '',
    ...extra,
  };
}

function makeGit() {
  return {
    ensureWorktree: async () => '/tmp/wt',
    head: async () => 'headsha',
    ahead: async () => false,
    changedFiles: async () => [],
    commitAll: async () => 'headsha',
    diff: async () => '',
    pushLane: async () => {},
    updateFromDefault: async () => ({ status: 'clean', head: 'headsha' }),
    status: async () => ({ dirty: [], stat: '' }),
  };
}

function readLedger(path) {
  return readFileSync(path, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
}

test('blockLane appends a pause row with ref #<n> and source self to interventions.jsonl', async () => {
  const home = mkdtempSync(join(tmpdir(), 'rt-iv-lane-'));
  try {
    const slug = 'acme__lane';
    const dir = projectDir(home, slug);
    const ivPath = join(dir, 'state', 'interventions.jsonl');
    const t0 = Date.parse('2026-12-11T20:00:00.000Z');
    const state = emptyState(1);
    const lane = state.lanes[0];
    lane.issue = 42;
    lane.title = 'Fix flaky check';
    lane.stage = 'ci-wait';
    lane.pr = 100;
    lane.head = 'headsha';
    lane.fixRound = 3;
    const config = defaultProjectConfig('acme__lane', 'main');
    config.requiredChecks = ['ci'];
    config.maxFixRounds = 3;

    await runLaneCycle({
      home,
      slug,
      config,
      state,
      save: async () => {},
      now: () => t0,
      git: makeGit(),
      spawn: () => { throw new Error('unexpected spawn'); },
      forge: makeForge(
        [{ number: 42, title: 'Fix flaky check', body: '', labels: ['rt:go', 'rt:wip'], state: 'open' }],
        {
          findPull: async () => ({ number: 100, headSha: 'headsha', state: 'open', draft: false }),
          checks: async () => [{ name: 'ci', status: 'completed', conclusion: 'failure', runId: '1' }],
          failedLog: async () => 'FAIL test/example.test.mjs',
        },
      ),
    });

    assert.equal(existsSync(ivPath), true);
    const rows = readLedger(ivPath);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].v, 1);
    assert.equal(rows[0].at, '2026-12-11T20:00:00.000Z');
    assert.equal(rows[0].ref, '#42');
    assert.equal(rows[0].kind, 'pause');
    assert.equal(rows[0].source, 'self');
    assert.equal(rows[0].category, 'liveness');
    assert.equal(rows[0].internalized, 'no');
    assert.match(rows[0].reason, /CI stayed red/);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('supervisor block and unblock append pause/resume rows readable by rt-bench collect', async () => {
  const home = mkdtempSync(join(tmpdir(), 'rt-iv-sup-'));
  const checkout = mkdtempSync(join(tmpdir(), 'rt-iv-repo-'));
  try {
    const slug = 'acme__sup';
    await addProject(home, { slug, owner: 'acme', repo: 'sup', checkout });
    const dir = projectDir(home, slug);
    const ivPath = join(dir, 'state', 'interventions.jsonl');

    let issueLabels = ['rt:go', 'rt:wip'];
    const forge = makeForge(
      [{ number: 77, title: 'Needs decision', body: '', labels: issueLabels, state: 'open' }],
      {
        listIssues: async () => [{ number: 77, title: 'Needs decision', body: '', labels: [...issueLabels], state: 'open' }],
        addLabels: async (_issue, labels) => {
          for (const l of labels) if (!issueLabels.includes(l)) issueLabels.push(l);
        },
        removeLabels: async (_issue, labels) => {
          issueLabels = issueLabels.filter((l) => !labels.includes(l));
        },
      },
    );

    const t1 = Date.parse('2026-12-11T21:00:00.000Z');
    await executeSupervisorActions(
      [{ type: 'block', issue: 77, project: slug, reply: 'wait for schema from /Users/alice/secret', by: 'owner' }],
      { home, now: () => t1, openForge: async () => forge },
    );

    const t2 = Date.parse('2026-12-11T22:00:00.000Z');
    await executeSupervisorActions(
      [{ type: 'unblock', issue: 77, project: slug, reply: 'schema agreed, proceed', by: 'external' }],
      { home, now: () => t2, openForge: async () => forge },
    );

    const rows = readLedger(ivPath);
    assert.equal(rows.length, 2);

    assert.equal(rows[0].at, '2026-12-11T21:00:00.000Z');
    assert.equal(rows[0].category, 'decision');
    assert.equal(rows[0].ref, '#77');
    assert.equal(rows[0].kind, 'pause');
    assert.equal(rows[0].source, 'owner');
    assert.equal(rows[0].reason.includes('/Users/'), false);

    assert.equal(rows[1].at, '2026-12-11T22:00:00.000Z');
    assert.equal(rows[1].category, 'decision');
    assert.equal(rows[1].ref, '#77');
    assert.equal(rows[1].kind, 'resume');
    assert.equal(rows[1].source, 'external');
    assert.equal(rows[1].reason, 'schema agreed, proceed');

    const sources = await collect(realIo, checkout, { projectDir: dir });
    assert.equal(sources.interventions.asOf, t2);
    assert.equal(sources.interventions.events.length, 2);
    assert.deepEqual(
      sources.interventions.events.map((e) => [e.kind, e.eventKind, e.ref, e.source]),
      [
        ['decision', 'pause', '#77', 'owner'],
        ['decision', 'resume', '#77', 'external'],
      ],
    );
  } finally {
    rmSync(home, { recursive: true, force: true });
    rmSync(checkout, { recursive: true, force: true });
  }
});

test('recordIntervention redacts bare path prefixes and empty secret assignments', () => {
  const stateDir = mkdtempSync(join(tmpdir(), 'rt-iv-sanitize-'));
  try {
    const cases = [
      { key: 'k1', reason: 'checked /Users/ and ~/ for files', expected: 'checked [path] and [path] for files' },
      { key: 'k2', reason: 'look in /home/ or /root/', expected: 'look in [path] or [path]' },
      {
        key: 'k3',
        reason: `missing ${['token', 'password', 'secret'].map((k) => `${k}=`).join(' and ')}`,
        expected: 'missing [redacted] and [redacted] and [redacted]',
      },
    ];

    for (const c of cases) {
      const res = recordIntervention({
        stateDir,
        category: 'decision',
        ref: '#12',
        reason: c.reason,
        source: 'owner',
        at: '2026-12-11T23:00:00.000Z',
        key: c.key,
      });
      assert.ok(res && res.added, `expected row for ${c.key} to be persisted`);
    }

    const { entries, skipped } = openInterventions(stateDir, { stateDir }).entries();
    assert.deepEqual(skipped, []);
    assert.deepEqual(entries.map((e) => e.reason), cases.map((c) => c.expected));
  } finally {
    rmSync(stateDir, { recursive: true, force: true });
  }
});

test('openInterventions skips non-object JSONL rows cleanly', () => {
  const stateDir = mkdtempSync(join(tmpdir(), 'rt-iv-corrupt-'));
  try {
    const file = join(stateDir, 'interventions.jsonl');
    const validRow = JSON.stringify({
      v: 1,
      id: 'iv:existing',
      at: '2026-12-11T23:00:00.000Z',
      category: 'decision',
      ref: '#99',
      reason: 'valid entry',
      internalized: 'partial',
      source: 'owner',
    });
    writeFileSync(
      file,
      [
        validRow,
        'null',
        '123',
        '"text"',
        '[1,2,3]',
        '{bad json',
        '',
      ].join('\n'),
    );

    const ledger = openInterventions(stateDir, { stateDir });
    const { entries, skipped } = ledger.entries();
    assert.equal(entries.length, 1);
    assert.equal(entries[0].id, 'iv:existing');
    assert.deepEqual(skipped, [2, 3, 4, 5, 6]);

    assert.deepEqual(ledger.view(), Object.assign(Object.create(null), { '#99': 'partial' }));
    const appended = ledger.append(
      {
        at: '2026-12-11T23:05:00.000Z',
        category: 'decision',
        ref: '#100',
        reason: 'new entry',
        internalized: 'yes',
        source: 'self',
      },
      { key: 'new-1' },
    );
    assert.equal(appended.added, true);
  } finally {
    rmSync(stateDir, { recursive: true, force: true });
  }
});

test('openInterventions validates loaded JSONL fields, handles CRLF blank lines, and returns null-prototype view()', () => {
  const stateDir = mkdtempSync(join(tmpdir(), 'rt-iv-validate-'));
  try {
    const file = join(stateDir, 'interventions.jsonl');
    const base = {
      v: 1,
      id: 'iv:valid1',
      at: '2026-12-11T23:00:00.000Z',
      category: 'decision',
      ref: '#10',
      reason: 'valid entry',
      internalized: 'partial',
      source: 'owner',
    };
    const validWithOptionals = {
      ...base,
      id: 'iv:valid2',
      at: '2026-12-11T23:05:00.000Z',
      internalized: 'yes',
      kind: 'resume',
      followUp: 'check status',
    };
    const invalidRows = [
      { ...base, v: 2 },
      { ...base, id: '' },
      { ...base, at: '2026-99-99T99:99:99Z' },
      { ...base, at: '2026-02-30T00:00:00Z' },
      { ...base, category: 'unknown' },
      { ...base, ref: 'bad-ref' },
      { ...base, reason: 'line1\nline2' },
      { ...base, internalized: 'maybe' },
      { ...base, source: 'bot' },
      { ...base, kind: 'stop' },
      { ...base, followUp: 42 },
      (() => { const { reason: _r, ...rest } = base; return rest; })(),
    ];

    const lines = [
      JSON.stringify(base),
      '',
      ...invalidRows.map((r) => JSON.stringify(r)),
      JSON.stringify(validWithOptionals),
      '',
    ];
    writeFileSync(file, lines.join('\r\n'));

    const ledger = openInterventions(stateDir, { stateDir });
    const { entries, skipped } = ledger.entries();
    assert.equal(entries.length, 2);
    assert.deepEqual(entries.map((e) => e.id), ['iv:valid1', 'iv:valid2']);
    assert.deepEqual(skipped, [3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14]);

    const view = ledger.view();
    assert.equal(Object.getPrototypeOf(view), null);
    assert.equal(view['#10'], 'yes');
    assert.equal('toString' in view, false);
  } finally {
    rmSync(stateDir, { recursive: true, force: true });
  }
});

test('openInterventions.append rejects non-object entries and invalid calendar timestamps', () => {
  const stateDir = mkdtempSync(join(tmpdir(), 'rt-iv-torecord-'));
  try {
    const ledger = openInterventions(stateDir, { stateDir });
    const validEntry = {
      at: '2024-02-29T00:00:00Z',
      category: 'decision',
      ref: '#50',
      reason: 'leap day check',
      internalized: 'no',
      source: 'owner',
    };

    for (const badEntry of [null, undefined, 'string', 123, []]) {
      assert.throws(
        () => ledger.append(badEntry, { key: 'k-bad-entry' }),
        { name: 'TypeError', message: /entry must be a non-null object/ },
      );
    }

    for (const badAt of [
      '2026-99-99T99:99:99Z',
      '2026-02-30T00:00:00Z',
      '2025-02-29T00:00:00Z',
      '2026-01-01T24:00:00Z',
    ]) {
      assert.throws(
        () => ledger.append({ ...validEntry, at: badAt }, { key: `k-${badAt}` }),
        { name: 'TypeError', message: /at must be an ISO UTC timestamp/ },
      );
    }

    const res = ledger.append(validEntry, { key: 'k-leap' });
    assert.equal(res.added, true);
  } finally {
    rmSync(stateDir, { recursive: true, force: true });
  }
});

test('toRecord rejects whitespace-only key/reason, #0/leading-zero refs, and invalid/sensitive followUp', () => {
  const stateDir = mkdtempSync(join(tmpdir(), 'rt-iv-strict-torecord-'));
  try {
    const ledger = openInterventions(stateDir, { stateDir });
    const base = {
      at: '2026-12-11T23:00:00.000Z',
      category: 'decision',
      ref: '#1',
      reason: 'valid reason',
      internalized: 'no',
      source: 'owner',
    };

    for (const badKey of ['', '   ', '\t']) {
      assert.throws(
        () => ledger.append(base, { key: badKey }),
        { name: 'TypeError', message: /key must be a non-empty string/ },
      );
    }

    for (const badReason of ['', '   ', '\t']) {
      assert.throws(
        () => ledger.append({ ...base, reason: badReason }, { key: 'k-reason' }),
        { name: 'TypeError', message: /reason must be one line of text/ },
      );
    }

    for (const badRef of ['#0', '#00', '#01', '#042']) {
      assert.throws(
        () => ledger.append({ ...base, ref: badRef }, { key: `k-ref-${badRef}` }),
        { name: 'TypeError', message: /ref must be/ },
      );
    }

    for (const badFollowUp of [42, '', '   ', '\t', 'line1\nline2', 'a\rb']) {
      assert.throws(
        () => ledger.append({ ...base, followUp: badFollowUp }, { key: 'k-fu-line' }),
        { name: 'TypeError', message: /followUp must be one line of text/ },
      );
    }

    for (const sensitiveFollowUp of [
      'check /Users/alice/notes',
      'hit 10.0.0.1 for details',
      `pass ${'token'}=abc123`,
      `use ${'sk'}-secretvalue`,
    ]) {
      assert.throws(
        () => ledger.append({ ...base, followUp: sensitiveFollowUp }, { key: 'k-fu-sens' }),
        { name: 'TypeError', message: /followUp contains a path, address, or credential-like token/ },
      );
    }

    const ok = ledger.append({ ...base, ref: '#42', followUp: 'check next week' }, { key: 'k-ok' });
    assert.equal(ok.added, true);
    const { entries, skipped } = ledger.entries();
    assert.deepEqual(skipped, []);
    assert.equal(entries.length, 1);
    assert.equal(entries[0].followUp, 'check next week');
  } finally {
    rmSync(stateDir, { recursive: true, force: true });
  }
});

test('isValidRecord skips whitespace-only id/reason/followUp, #0/leading-zero refs, and multiline followUp', () => {
  const stateDir = mkdtempSync(join(tmpdir(), 'rt-iv-strict-validate-'));
  try {
    const file = join(stateDir, 'interventions.jsonl');
    const base = {
      v: 1,
      id: 'iv:valid',
      at: '2026-12-11T23:00:00.000Z',
      category: 'decision',
      ref: '#1',
      reason: 'valid entry',
      internalized: 'no',
      source: 'owner',
    };
    const invalidRows = [
      { ...base, id: '   ' },
      { ...base, id: '\t' },
      { ...base, reason: '' },
      { ...base, reason: '   ' },
      { ...base, reason: '\t' },
      { ...base, ref: '#0' },
      { ...base, ref: '#01' },
      { ...base, ref: '#007' },
      { ...base, followUp: '' },
      { ...base, followUp: '   ' },
      { ...base, followUp: 'line1\nline2' },
      { ...base, followUp: 'a\tb' },
    ];
    writeFileSync(file, [JSON.stringify(base), ...invalidRows.map((r) => JSON.stringify(r)), ''].join('\n'));

    const { entries, skipped } = openInterventions(stateDir, { stateDir }).entries();
    assert.equal(entries.length, 1);
    assert.equal(entries[0].id, 'iv:valid');
    assert.deepEqual(skipped, invalidRows.map((_, i) => i + 2));
  } finally {
    rmSync(stateDir, { recursive: true, force: true });
  }
});

test('recordIntervention falls back on blank/invalid at and blank key, and sanitizes or drops followUp', () => {
  const stateDir = mkdtempSync(join(tmpdir(), 'rt-iv-fallbacks-'));
  try {
    const r1 = recordIntervention({
      stateDir,
      category: 'decision',
      ref: '#11',
      reason: 'bad timestamp fallback',
      source: 'self',
      kind: 'pause',
      at: '2026-02-30T00:00:00Z',
      key: '   ',
      followUp: `line1\nline2 /Users/alice/secret ${'token'}=abc`,
    });
    assert.ok(r1 && r1.added);

    const r2 = recordIntervention({
      stateDir,
      category: 'decision',
      ref: '#12',
      reason: 'blank timestamp and followUp',
      source: 'owner',
      at: '   ',
      key: '',
      followUp: '  \n\t  ',
    });
    assert.ok(r2 && r2.added);

    const r3 = recordIntervention({
      stateDir,
      category: 'decision',
      ref: '#13',
      reason: 'invalid format at',
      source: 'external',
      at: 'not-a-timestamp',
      key: '\t',
      followUp: 'ok follow-up',
    });
    assert.ok(r3 && r3.added);

    const { entries, skipped } = openInterventions(stateDir, { stateDir }).entries();
    assert.deepEqual(skipped, []);
    assert.equal(entries.length, 3);

    for (const e of entries) {
      assert.match(e.at, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/);
      assert.notEqual(e.at, '2026-02-30T00:00:00Z');
    }

    assert.equal(entries[0].followUp, 'line1 line2 [path] [redacted]');
    assert.equal('followUp' in entries[1], false);
    assert.equal(entries[2].followUp, 'ok follow-up');
  } finally {
    rmSync(stateDir, { recursive: true, force: true });
  }
});
