import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';

import { openInterventions, recordIntervention } from '../../runtime/interventions.ts';
import { legacyStateDir } from '../../runtime/state-dir.ts';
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

function validEntry(ref = '#1') {
  return {
    at: '2026-12-11T23:20:00.000Z',
    category: 'decision',
    ref,
    reason: 'path guard check',
    internalized: 'no',
    source: 'owner',
  };
}

test('openInterventions rejects non-plain options and blank/NUL/non-string root or stateDir, and trims padded paths', () => {
  const root = mkdtempSync(join(tmpdir(), 'rt-iv-root-'));
  const stateDir = mkdtempSync(join(tmpdir(), 'rt-iv-statedir-'));
  try {
    for (const bad of [null, 1, 'x', true, [], () => {}]) {
      assert.throws(
        () => openInterventions(root, bad),
        { name: 'TypeError', message: /options must be a plain object/ },
      );
    }

    for (const bad of [undefined, null, 1, '', '   ', '\t\n', 'dir\0name', '\0']) {
      assert.throws(
        () => openInterventions(bad),
        { name: 'TypeError', message: /root must be a non-empty string without NUL/ },
      );
      assert.throws(
        () => openInterventions(bad, {}),
        { name: 'TypeError', message: /root must be a non-empty string without NUL/ },
      );
      assert.throws(
        () => openInterventions(bad, { stateDir: undefined }),
        { name: 'TypeError', message: /root must be a non-empty string without NUL/ },
      );
    }

    for (const bad of [null, 1, false, '', '   ', '\t', 'ok\0dir', { toString() { return stateDir; } }]) {
      assert.throws(
        () => openInterventions('', { stateDir: bad }),
        { name: 'TypeError', message: /stateDir must be a non-empty string without NUL/ },
      );
    }

    const viaStateDir = openInterventions('not-used', { stateDir: ` ${stateDir} ` });
    const paddedState = viaStateDir.append(validEntry('#2'), { key: 'pad-state' });
    assert.equal(paddedState.added, true);
    assert.equal(existsSync(join(stateDir, 'interventions.jsonl')), true);

    const viaRoot = openInterventions(` ${root} `);
    const paddedRoot = viaRoot.append(validEntry('#3'), { key: 'pad-root' });
    assert.equal(paddedRoot.added, true);
    assert.equal(existsSync(join(legacyStateDir(root), 'interventions.jsonl')), true);

    const explicitUndefined = openInterventions(` ${root} `, { stateDir: undefined });
    const again = explicitUndefined.append(validEntry('#4'), { key: 'pad-root-2' });
    assert.equal(again.added, true);
    assert.equal(existsSync(join(legacyStateDir(root.trim()), 'interventions.jsonl')), true);
  } finally {
    rmSync(root, { recursive: true, force: true });
    rmSync(stateDir, { recursive: true, force: true });
  }
});

test('append accepts ss: refs, rejects control-character refs, and treats null options as a missing key', () => {
  const stateDir = mkdtempSync(join(tmpdir(), 'rt-iv-ref-'));
  try {
    const ledger = openInterventions(stateDir, { stateDir });
    const base = validEntry('#8');
    const refError = {
      name: 'TypeError',
      message: 'ref must be #<n>, patch:<tag>, ss:<command>, rt:<command>, or none',
    };

    for (const ref of ['ss:advance', 'rt:advance', 'ss:tier-approve', 'patch:tag/ok', 'none']) {
      const res = ledger.append({ ...base, ref }, { key: `ok-${ref}` });
      assert.equal(res.added, true, ref);
    }

    for (const [index, ref] of [
      'ss:',
      'rt:',
      'patch:',
      'ss:foo bar',
      'rt:foo\nbar',
      'patch:a\tb',
      'ss:bad\x00',
      'rt:bad\x1f',
      'patch:bad\x7f',
      'ss:\x00cmd',
    ].entries()) {
      assert.throws(() => ledger.append({ ...base, ref }, { key: `bad-ref-${index}` }), refError);
    }

    for (const badOptions of [null, 1, 'x', true]) {
      assert.throws(
        () => ledger.append(base, badOptions),
        (err) => {
          assert.equal(err.name, 'TypeError');
          assert.match(err.message, /key must be a non-empty string/);
          assert.doesNotMatch(err.message, /destructure/);
          return true;
        },
      );
    }

    const { entries, skipped } = ledger.entries();
    assert.deepEqual(skipped, []);
    assert.deepEqual(
      entries.map((e) => e.ref),
      ['ss:advance', 'rt:advance', 'ss:tier-approve', 'patch:tag/ok', 'none'],
    );

    const file = join(stateDir, 'interventions.jsonl');
    const loaded = {
      v: 1,
      id: 'iv:ss-load',
      at: '2026-12-11T23:21:00.000Z',
      category: 'decision',
      ref: 'ss:load-ok',
      reason: 'loaded ss ref',
      internalized: 'yes',
      source: 'self',
    };
    const nulRef = { ...loaded, id: 'iv:nul-ref', ref: 'rt:bad\u0000' };
    writeFileSync(file, `${JSON.stringify(loaded)}\n${JSON.stringify(nulRef)}\n`, { flag: 'a' });
    const reread = ledger.entries();
    assert.equal(reread.entries.some((e) => e.ref === 'ss:load-ok'), true);
    assert.equal(reread.entries.some((e) => e.id === 'iv:nul-ref'), false);
    assert.ok(reread.skipped.length >= 1);
  } finally {
    rmSync(stateDir, { recursive: true, force: true });
  }
});

test('recordIntervention returns null for nullish, non-object, array, and blank/NUL stateDir without writing files', () => {
  const scratch = mkdtempSync(join(tmpdir(), 'rt-iv-record-cwd-'));
  const stateDir = mkdtempSync(join(tmpdir(), 'rt-iv-record-ok-'));
  const helper = join(scratch, 'check.mjs');
  const moduleUrl = pathToFileURL(join(process.cwd(), 'runtime/interventions.ts')).href;
  try {
    for (const bad of [null, undefined, 'x', 1, false, Symbol('s'), 1n, []]) {
      assert.equal(recordIntervention(bad), null);
    }
    writeFileSync(helper, `
      import { readdirSync } from 'node:fs';
      import { recordIntervention } from ${JSON.stringify(moduleUrl)};
      const stateDir = process.argv[2];
      if (recordIntervention({ category: 'decision', ref: '#1', source: 'owner' }) !== null) {
        throw new Error('missing stateDir should return null');
      }
      for (const badDir of ['', '   ', '\\t\\n', 'dir\\0name', 1, null, false]) {
        const res = recordIntervention({
          stateDir: badDir,
          category: 'decision',
          ref: '#1',
          reason: 'should not persist',
          source: 'owner',
          key: 'bad',
        });
        if (res !== null) throw new Error('expected null for stateDir ' + JSON.stringify(String(badDir)));
      }
      const written = readdirSync('.').filter((name) => name !== 'check.mjs');
      if (written.length !== 0) throw new Error('wrote files: ' + written.join(','));
      const saved = recordIntervention({
        stateDir: ' ' + stateDir + ' ',
        category: 'decision',
        ref: 'ss:advance',
        reason: 'padded state dir',
        source: 'self',
        at: '2026-12-11T23:30:00.000Z',
        key: 'pad-record',
      });
      if (!saved || !saved.added) throw new Error('expected padded stateDir to persist');
    `);
    const run = spawnSync(process.execPath, [helper, stateDir], { cwd: scratch, encoding: 'utf8' });
    assert.equal(run.status, 0, run.stderr || run.stdout);
    assert.equal(existsSync(join(scratch, 'interventions.jsonl')), false);
    const rows = readLedger(join(stateDir, 'interventions.jsonl'));
    assert.equal(rows.length, 1);
    assert.equal(rows[0].ref, 'ss:advance');
  } finally {
    rmSync(scratch, { recursive: true, force: true });
    rmSync(stateDir, { recursive: true, force: true });
  }
});

function nullProto(fields) {
  return Object.assign(Object.create(null), fields);
}

test('openInterventions and append reject Symbol, non-plain, and control-character inputs without coercion errors', () => {
  const root = mkdtempSync(join(tmpdir(), 'rt-iv-guard-root-'));
  const stateDir = mkdtempSync(join(tmpdir(), 'rt-iv-guard-state-'));
  try {
    for (const bad of [Symbol('root'), Object.create(null), new Date(), new Map(), /root/]) {
      assert.throws(
        () => openInterventions(bad),
        (err) => {
          assert.equal(err.name, 'TypeError');
          assert.match(err.message, /root must be a non-empty string without NUL/);
          assert.doesNotMatch(err.message, /convert|Symbol/);
          return true;
        },
      );
    }

    for (const bad of [Symbol('opts'), new Date(), new Map(), /opts/, Object.create({ stateDir })]) {
      assert.throws(
        () => openInterventions(root, bad),
        { name: 'TypeError', message: /options must be a plain object/ },
      );
    }

    assert.throws(
      () => openInterventions(root, { stateDir: Symbol('dir') }),
      (err) => {
        assert.equal(err.name, 'TypeError');
        assert.match(err.message, /stateDir must be a non-empty string without NUL/);
        assert.doesNotMatch(err.message, /Symbol/);
        return true;
      },
    );
    assert.throws(
      () => openInterventions('', { stateDir: Object.create(null) }),
      { name: 'TypeError', message: /stateDir must be a non-empty string without NUL/ },
    );

    const viaNullProto = openInterventions('ignored', nullProto({ stateDir }));
    const base = validEntry('#30');
    const saved = viaNullProto.append(nullProto({ ...base, followUp: 'own follow-up' }), nullProto({ key: 'null-proto-entry' }));
    assert.equal(saved.added, true);
    const loaded = viaNullProto.entries();
    assert.deepEqual(loaded.skipped, []);
    assert.equal(loaded.entries[0].followUp, 'own follow-up');
    assert.equal(viaNullProto.view()['#30'], 'no');

    const ledger = openInterventions(stateDir, { stateDir });
    for (const badEntry of [new Date(), new Map(), new Set(), /entry/, Object.create({ category: 'decision' })]) {
      assert.throws(
        () => ledger.append(badEntry, { key: 'non-plain-entry' }),
        { name: 'TypeError', message: /entry must be a non-null object/ },
      );
    }
    for (const badOptions of [new Date(), new Map(), [], /opts/, Object.create({ key: 'inherited' })]) {
      assert.throws(
        () => ledger.append(base, badOptions),
        { name: 'TypeError', message: /options must be a plain object/ },
      );
    }
    for (const badKey of [Symbol('key'), 'bad\x00key', 'has\nline', 'del\x7f', '\x00', '   \x1f']) {
      assert.throws(
        () => ledger.append(base, { key: badKey }),
        (err) => {
          assert.equal(err.name, 'TypeError');
          assert.match(err.message, /key must be a non-empty string/);
          assert.doesNotMatch(err.message, /convert|Symbol/);
          return true;
        },
      );
    }
    assert.throws(
      () => ledger.append({ ...base, reason: Symbol('because') }, { key: 'sym-reason' }),
      { name: 'TypeError', message: /reason must be one line of text/ },
    );

    const blankAfterCut = `${' '.repeat(300)}visible`;
    assert.throws(
      () => ledger.append({ ...base, reason: blankAfterCut }, { key: 'blank-cut' }),
      { name: 'TypeError', message: /reason must be one line of text/ },
    );
    const credentialTail = ['tok', 'en', '=', 'abc'].join('');
    assert.throws(
      () => ledger.append({ ...base, reason: `${'a'.repeat(300)}${credentialTail}` }, { key: 'credential-tail' }),
      { name: 'TypeError', message: /reason contains a path, address, or credential-like token/ },
    );

    const long = ledger.append({ ...base, ref: '#31', reason: 'a'.repeat(301) }, { key: 'long-reason' });
    assert.equal(long.added, true);
    const emoji = ledger.append({ ...base, ref: '#32', reason: '\u{1F600}'.repeat(301) }, { key: 'emoji-reason' });
    assert.equal(emoji.added, true);
    const rows = ledger.entries().entries;
    assert.equal(rows.find((row) => row.ref === '#31').reason, 'a'.repeat(300));
    assert.equal(rows.find((row) => row.ref === '#32').reason, '\u{1F600}'.repeat(300));
    assert.equal(existsSync(join(stateDir, 'interventions.jsonl')), true);
    const again = ledger.append({ ...base, ref: '#31', reason: 'a'.repeat(301) }, { key: 'long-reason' });
    assert.equal(again.added, false);
    assert.equal(again.id, long.id);
  } finally {
    rmSync(root, { recursive: true, force: true });
    rmSync(stateDir, { recursive: true, force: true });
  }
});

test('entries and view skip tampered JSONL rows with control characters in id', () => {
  const stateDir = mkdtempSync(join(tmpdir(), 'rt-iv-tamper-'));
  try {
    const file = join(stateDir, 'interventions.jsonl');
    const base = {
      v: 1,
      id: 'iv:valid',
      at: '2026-12-11T23:00:00.000Z',
      category: 'decision',
      ref: '#44',
      reason: 'valid entry',
      internalized: 'yes',
      source: 'owner',
    };
    const tampered = [
      { ...base, id: 'iv:bad\u0000' },
      { ...base, id: 'iv:bad\u0001x' },
      { ...base, id: 'iv:bad\u001f' },
      { ...base, id: 'iv:bad\u007f' },
      { ...base, id: 'iv:\nbad' },
      { ...base, reason: 'has\u0000nul' },
      { __proto__: { v: 1, id: 'iv:inherited', at: base.at, category: 'decision', ref: '#45', reason: 'nope', internalized: 'no', source: 'self' } },
    ];
    writeFileSync(file, [JSON.stringify(base), ...tampered.map((row) => JSON.stringify(row)), ''].join('\n'));

    const ledger = openInterventions(stateDir, { stateDir });
    const { entries, skipped } = ledger.entries();
    assert.equal(entries.length, 1);
    assert.equal(entries[0].id, 'iv:valid');
    assert.deepEqual(skipped, tampered.map((_, i) => i + 2));
    const view = ledger.view();
    assert.equal(Object.getPrototypeOf(view), null);
    assert.equal(view['#44'], 'yes');
    assert.equal(view['#45'], undefined);
    assert.equal('toString' in view, false);
  } finally {
    rmSync(stateDir, { recursive: true, force: true });
  }
});

test('recordIntervention guards Symbol, null-prototype, non-plain, and inherited inputs without failing closed on optional text', () => {
  const stateDir = mkdtempSync(join(tmpdir(), 'rt-iv-record-guard-'));
  const evil = mkdtempSync(join(tmpdir(), 'rt-iv-record-evil-'));
  try {
    for (const bad of [new Date(), new Map(), new Set(), /input/, Object.create({ stateDir: evil })]) {
      assert.equal(recordIntervention(bad), null);
    }
    assert.equal(existsSync(join(evil, 'interventions.jsonl')), false);
    assert.equal(recordIntervention({ stateDir: Symbol('dir'), category: 'decision', ref: '#1', source: 'owner', key: 'sym-dir' }), null);
    assert.equal(recordIntervention(nullProto({ stateDir: Object.create(null), category: 'decision', ref: '#1', source: 'owner' })), null);
    assert.equal(recordIntervention(nullProto({
      stateDir,
      category: 'decision',
      ref: '#1',
      source: 'owner',
      reason: 'should not persist',
      key: 'bad\x00key',
    })), null);

    const symbolText = recordIntervention({
      stateDir,
      category: 'decision',
      ref: '#51',
      source: 'owner',
      reason: Symbol('because'),
      followUp: Symbol('later'),
      kind: Symbol('pause'),
      key: Symbol('ignored'),
      at: '2026-12-11T23:40:00.000Z',
    });
    assert.ok(symbolText && symbolText.added);

    const nullProtoText = recordIntervention(nullProto({
      stateDir,
      category: 'decision',
      ref: '#52',
      source: 'self',
      reason: Object.create(null),
      followUp: Object.create(null),
      kind: new Date(),
      key: Object.create(null),
      at: '2026-12-11T23:41:00.000Z',
    }));
    assert.ok(nullProtoText && nullProtoText.added);

    const deduped = recordIntervention({
      stateDir,
      category: 'decision',
      ref: '#53',
      source: 'external',
      reason: 'same event',
      kind: 'pause',
      at: '2026-12-11T23:42:00.000Z',
    });
    const dedupedAgain = recordIntervention({
      stateDir,
      category: 'decision',
      ref: '#53',
      source: 'external',
      reason: 'same event again',
      kind: 'pause',
      at: '2026-12-11T23:42:00.000Z',
    });
    assert.ok(deduped && deduped.added);
    assert.deepEqual(dedupedAgain, { id: deduped.id, added: false });
    assert.equal(recordIntervention({
      stateDir,
      category: 'decision',
      ref: '#54',
      source: 'owner',
      reason: 'bad kind',
      kind: 'stop',
      key: 'bad-kind',
    }), null);

    const rows = readLedger(join(stateDir, 'interventions.jsonl'));
    assert.equal(rows.length, 3);
    assert.equal(rows[0].reason, 'unspecified');
    assert.equal('followUp' in rows[0], false);
    assert.equal('kind' in rows[0], false);
    assert.equal(rows[1].reason, 'unspecified');
    assert.equal('followUp' in rows[1], false);
    assert.equal('kind' in rows[1], false);
    assert.equal(rows[2].kind, 'pause');
    assert.equal(rows[2].reason, 'same event');
  } finally {
    rmSync(stateDir, { recursive: true, force: true });
    rmSync(evil, { recursive: true, force: true });
  }
});

test('openInterventions, append, and recordIntervention ignore prototype-inherited fields', () => {
  const root = mkdtempSync(join(tmpdir(), 'rt-iv-inherit-root-'));
  const stateDir = mkdtempSync(join(tmpdir(), 'rt-iv-inherit-state-'));
  const evil = mkdtempSync(join(tmpdir(), 'rt-iv-inherit-evil-'));
  const proto = Object.prototype;
  const keys = ['stateDir', 'key', 'category', 'reason', 'followUp', 'kind', 'source', 'ref', 'internalized'];
  const previous = new Map(keys.map((key) => [key, Object.getOwnPropertyDescriptor(proto, key)]));
  try {
    for (const key of keys) delete proto[key];
    Object.defineProperty(proto, 'stateDir', { configurable: true, writable: true, value: evil });
    const viaRoot = openInterventions(root);
    const rooted = viaRoot.append(validEntry('#60'), { key: 'root-not-inherited' });
    assert.equal(rooted.added, true);
    assert.equal(existsSync(join(legacyStateDir(root), 'interventions.jsonl')), true);
    assert.equal(existsSync(join(evil, 'interventions.jsonl')), false);
    assert.equal(recordIntervention({
      category: 'decision',
      ref: '#61',
      source: 'owner',
      reason: 'missing own stateDir',
      key: 'no-inherited-dir',
    }), null);
    assert.equal(existsSync(join(evil, 'interventions.jsonl')), false);

    delete proto.stateDir;
    Object.defineProperty(proto, 'key', { configurable: true, writable: true, value: 'inherited-key' });
    const ledger = openInterventions(stateDir, { stateDir });
    assert.throws(
      () => ledger.append(validEntry('#62'), {}),
      { name: 'TypeError', message: /key must be a non-empty string/ },
    );

    delete proto.key;
    Object.defineProperty(proto, 'category', { configurable: true, writable: true, value: 'decision' });
    Object.defineProperty(proto, 'reason', { configurable: true, writable: true, value: 'inherited /Users/alice secret' });
    Object.defineProperty(proto, 'followUp', { configurable: true, writable: true, value: 'inherited follow-up' });
    Object.defineProperty(proto, 'kind', { configurable: true, writable: true, value: 'pause' });
    const entry = {
      at: '2026-12-11T23:50:00.000Z',
      ref: '#63',
      internalized: 'no',
      source: 'owner',
    };
    assert.throws(
      () => ledger.append(entry, { key: 'missing-own-category' }),
      { name: 'TypeError', message: /category must be one of/ },
    );
    const own = ledger.append({ ...entry, category: 'decision', reason: 'own reason' }, { key: 'own-over-inherited' });
    assert.equal(own.added, true);
    const row = ledger.entries().entries.find((item) => item.ref === '#63');
    assert.equal(row.reason, 'own reason');
    assert.equal(row.category, 'decision');
    assert.equal(Object.hasOwn(row, 'followUp'), false);
    assert.equal(Object.hasOwn(row, 'kind'), false);

    const recorded = recordIntervention({
      stateDir,
      category: 'decision',
      ref: '#64',
      source: 'self',
      at: '2026-12-11T23:51:00.000Z',
      key: 'record-ignores-inherited',
    });
    assert.ok(recorded && recorded.added);
    const recordedRow = readLedger(join(stateDir, 'interventions.jsonl')).find((item) => item.ref === '#64');
    assert.equal(recordedRow.reason, 'unspecified');
    assert.equal(Object.hasOwn(recordedRow, 'followUp'), false);
    assert.equal(Object.hasOwn(recordedRow, 'kind'), false);
    assert.equal(existsSync(join(evil, 'interventions.jsonl')), false);
  } finally {
    for (const [key, desc] of previous) {
      if (desc) Object.defineProperty(proto, key, desc);
      else delete proto[key];
    }
    rmSync(root, { recursive: true, force: true });
    rmSync(stateDir, { recursive: true, force: true });
    rmSync(evil, { recursive: true, force: true });
  }
});
