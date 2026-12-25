import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { DEFAULT_LANES } from '../runtime/project-config.ts';
import {
  addProject,
  addSupervisor,
  appendDecisionEvent,
  appendOutcomeEvent,
  appendProjectLog,
  appendQueueSnapshot,
  appendRunReceipt,
  appendSchedLogEvent,
  appendVetoEvent,
  assertSafeSupervisorName,
  bindProjectSupervisor,
  clearSupervisorSession,
  dataRoot,
  emptyLane,
  emptyState,
  findProject,
  groupProjectsBySupervisor,
  hasSupervisor,
  listSupervisors,
  loadRegistry,
  loadState,
  loadSupervisorSession,
  pendingPinPath,
  projectDir,
  projectsForSupervisor,
  readPendingPin,
  registryPath,
  resizeLanes,
  resolveProjectSupervisor,
  resolveSupervisorForSlug,
  resolveSupervisorForSlugSync,
  saveRegistry,
  saveState,
  saveSupervisorSession,
  slugFor,
  slugFromRemote,
  supervisorConfigPath,
  supervisorDir,
  supervisorSessionDir,
  supervisorSessionPath,
  unbindProjectSupervisor,
  writePendingPin,
} from '../runtime/registry.ts';

function throwsNotTypeError(fn, pattern) {
  assert.throws(fn, (err) => {
    assert.equal(err instanceof TypeError, false, err && err.stack);
    if (pattern) assert.match(String(err && err.message), pattern);
    return true;
  });
}

async function rejectsNotTypeError(fn, pattern) {
  await assert.rejects(fn, (err) => {
    assert.equal(err instanceof TypeError, false, err && err.stack);
    if (pattern) assert.match(String(err && err.message), pattern);
    return true;
  });
}

function withTmpHome(fn) {
  const home = mkdtempSync(join(tmpdir(), 'rt-registry-'));
  return Promise.resolve()
    .then(() => fn(home))
    .finally(() => rmSync(home, { recursive: true, force: true }));
}

function findTmpFiles(dir) {
  if (!existsSync(dir)) return [];
  const results = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...findTmpFiles(full));
    } else if (entry.name.includes('.tmp')) {
      results.push(full);
    }
  }
  return results;
}

test('saveRegistry and loadRegistry round-trip without leftover tmp files', async () => {
  await withTmpHome(async (home) => {
    assert.deepEqual(await loadRegistry(home), { projects: [] });

    const registry = {
      projects: [
        {
          slug: 'acme__demo',
          owner: 'acme',
          repo: 'demo',
          checkout: '/tmp/acme-demo',
          addedAt: '2026-01-01T00:00:00.000Z',
          supervisor: 'alpha',
        },
      ],
      supervisors: [{ name: 'alpha', addedAt: '2026-01-01T00:00:00.000Z' }],
    };

    await saveRegistry(home, registry);
    assert.deepEqual(await loadRegistry(home), registry);
    assert.equal(resolveSupervisorForSlugSync(home, 'acme__demo'), 'alpha');
    assert.deepEqual(findTmpFiles(dataRoot(home)), []);

    const updated = {
      ...registry,
      projects: [
        ...registry.projects,
        {
          slug: 'acme__other',
          owner: 'acme',
          repo: 'other',
          checkout: '/tmp/acme-other',
          addedAt: '2026-01-02T00:00:00.000Z',
        },
      ],
    };
    await saveRegistry(home, updated);
    assert.deepEqual(await loadRegistry(home), updated);
    assert.deepEqual(findTmpFiles(dataRoot(home)), []);
  });
});

test('saveState and loadState round-trip without leftover tmp files', async () => {
  await withTmpHome(async (home) => {
    const slug = 'acme__demo';
    assert.deepEqual(await loadState(home, slug), emptyState());

    const state = emptyState(2);
    state.lanes[0].issue = 42;
    state.lanes[0].title = 'Fix atomic writes';
    state.lanes[0].stage = 'implement';
    state.pauseReason = 'none';
    state.pendingPin = 'deadbeef';
    state.pendingPinIssue = 42;

    await saveState(home, slug, state);
    assert.deepEqual(await loadState(home, slug, { lanes: 2 }), state);
    assert.deepEqual(findTmpFiles(projectDir(home, slug)), []);
  });
});

test('writePendingPin and readPendingPin round-trip including null clear without leftover tmp files', async () => {
  await withTmpHome(async (home) => {
    assert.equal(await readPendingPin(home), null);

    const pin = { sha: 'abc1234', slug: 'acme__demo', issue: 99 };
    await writePendingPin(home, pin);
    assert.deepEqual(await readPendingPin(home), pin);
    assert.deepEqual(findTmpFiles(dataRoot(home)), []);

    await writePendingPin(home, null);
    assert.equal(await readPendingPin(home), null);
    assert.equal(readFileSync(pendingPinPath(home), 'utf8'), '{}\n');
    assert.deepEqual(findTmpFiles(dataRoot(home)), []);
  });
});

test('saveSupervisorSession and loadSupervisorSession round-trip without leftover tmp files', async () => {
  await withTmpHome(async (home) => {
    assert.equal(await loadSupervisorSession(home), null);
    assert.equal(await loadSupervisorSession(home, 'alpha'), null);

    const defaultSession = {
      sessionId: 'sess-default-1',
      lastTurnAt: '2026-01-01T00:05:00.000Z',
      status: 'idle',
      createdAt: '2026-01-01T00:00:00.000Z',
      turnCount: 3,
      harness: 'codex',
      model: 'gpt-5',
      lastError: null,
      contextTokens: 1200,
    };
    const alphaSession = {
      sessionId: 'sess-alpha-1',
      lastTurnAt: null,
      status: 'running',
      createdAt: '2026-01-01T01:00:00.000Z',
      turnCount: 1,
    };

    await saveSupervisorSession(home, defaultSession);
    await saveSupervisorSession(home, alphaSession, 'alpha');

    assert.deepEqual(await loadSupervisorSession(home), defaultSession);
    assert.deepEqual(await loadSupervisorSession(home, 'alpha'), alphaSession);
    assert.deepEqual(findTmpFiles(supervisorDir(home)), []);
    assert.deepEqual(findTmpFiles(supervisorDir(home, 'alpha')), []);
  });
});

test('atomic writes clean up temp files when rename fails', async () => {
  await withTmpHome(async (home) => {
    const slug = 'acme__demo';
    mkdirSync(registryPath(home), { recursive: true });
    await assert.rejects(() => saveRegistry(home, { projects: [] }));
    assert.deepEqual(findTmpFiles(dataRoot(home)), []);

    mkdirSync(join(projectDir(home, slug), 'state.json'), { recursive: true });
    await assert.rejects(() => saveState(home, slug, emptyState()));
    assert.deepEqual(findTmpFiles(projectDir(home, slug)), []);

    mkdirSync(pendingPinPath(home), { recursive: true });
    await assert.rejects(() => writePendingPin(home, { sha: 'abc', slug, issue: 1 }));
    assert.deepEqual(findTmpFiles(dataRoot(home)), []);

    mkdirSync(supervisorSessionPath(home, 'alpha'), { recursive: true });
    await assert.rejects(() =>
      saveSupervisorSession(
        home,
        {
          sessionId: 'sess-fail',
          lastTurnAt: null,
          status: 'idle',
          createdAt: '2026-01-01T00:00:00.000Z',
          turnCount: 0,
        },
        'alpha',
      ),
    );
    assert.deepEqual(findTmpFiles(supervisorDir(home, 'alpha')), []);
  });
});

test('concurrent reads during repeated writes never observe torn JSON', async () => {
  await withTmpHome(async (home) => {
    const slug = 'acme__concurrent';
    const iterations = 40;

    await saveRegistry(home, {
      projects: [
        {
          slug,
          owner: 'acme',
          repo: 'concurrent',
          checkout: '/tmp/acme-concurrent',
          addedAt: '2026-01-01T00:00:00.000Z',
          supervisor: 'alpha',
        },
      ],
    });
    const initialState = emptyState(2);
    initialState.lanes[0].issue = 1;
    await saveState(home, slug, initialState);
    await writePendingPin(home, { sha: 'sha-0', slug, issue: 1 });
    await saveSupervisorSession(home, {
      sessionId: 'sess-0',
      lastTurnAt: null,
      status: 'idle',
      createdAt: '2026-01-01T00:00:00.000Z',
      turnCount: 0,
    });

    let writing = true;
    const writer = (async () => {
      for (let i = 1; i <= iterations; i++) {
        const reg = {
          projects: [
            {
              slug,
              owner: 'acme',
              repo: 'concurrent',
              checkout: `/tmp/acme-concurrent-${i}`,
              addedAt: '2026-01-01T00:00:00.000Z',
              supervisor: 'alpha',
              extraPadding: 'x'.repeat(256),
            },
          ],
        };
        const st = emptyState(2);
        st.lanes[0].issue = i;
        st.lanes[0].title = `Iteration ${i} ${'y'.repeat(256)}`;

        await Promise.all([
          saveRegistry(home, reg),
          saveState(home, slug, st),
          writePendingPin(home, { sha: `sha-${i}`, slug, issue: i }),
          saveSupervisorSession(home, {
            sessionId: `sess-${i}`,
            lastTurnAt: '2026-01-01T00:00:00.000Z',
            status: 'running',
            createdAt: '2026-01-01T00:00:00.000Z',
            turnCount: i,
          }),
        ]);
      }
      writing = false;
    })();

    const reader = (async () => {
      let reads = 0;
      while (writing || reads < 20) {
        const [reg, regRaw, st, stRaw, pin, pinRaw, sess, sessRaw] = await Promise.all([
          loadRegistry(home),
          readFile(registryPath(home), 'utf8'),
          loadState(home, slug, { lanes: 2 }),
          readFile(join(projectDir(home, slug), 'state.json'), 'utf8'),
          readPendingPin(home),
          readFile(pendingPinPath(home), 'utf8'),
          loadSupervisorSession(home),
          readFile(supervisorSessionPath(home), 'utf8'),
        ]);

        assert.equal(reg.projects.length, 1);
        assert.equal(resolveSupervisorForSlugSync(home, slug), 'alpha');
        assert.equal(JSON.parse(regRaw).projects.length, 1);

        assert.equal(typeof st.lanes[0].issue, 'number');
        assert.equal(JSON.parse(stRaw).lanes.length, 2);

        assert.ok(pin !== null && typeof pin.issue === 'number');
        assert.equal(JSON.parse(pinRaw).slug, slug);

        assert.ok(sess !== null && sess.sessionId.startsWith('sess-'));
        assert.ok(JSON.parse(sessRaw).sessionId.startsWith('sess-'));

        reads++;
      }
    })();

    await Promise.all([writer, reader]);
    assert.deepEqual(findTmpFiles(dataRoot(home)), []);
  });
});

test('slugFromRemote refuses filesystem URLs/paths and non-strings while parsing standard remotes', () => {
  // Non-string and blank inputs
  assert.equal(slugFromRemote(null), null);
  assert.equal(slugFromRemote(undefined), null);
  assert.equal(slugFromRemote(123), null);
  assert.equal(slugFromRemote({}), null);
  assert.equal(slugFromRemote(''), null);
  assert.equal(slugFromRemote('   '), null);

  // Refused filesystem URLs and paths
  assert.equal(slugFromRemote('file:///tmp/owner/repo'), null);
  assert.equal(slugFromRemote('FILE:///tmp/owner/repo.git'), null);
  assert.equal(slugFromRemote('File://localhost/tmp/owner/repo/'), null);
  assert.equal(slugFromRemote('C:\\owner\\repo'), null);
  assert.equal(slugFromRemote('C:/owner/repo'), null);
  assert.equal(slugFromRemote('c:\\Users\\dev\\repo.git'), null);
  assert.equal(slugFromRemote('/tmp/owner/repo'), null);
  assert.equal(slugFromRemote('./owner/repo'), null);
  assert.equal(slugFromRemote('../owner/repo'), null);
  assert.equal(slugFromRemote('foo/bar'), null);
  assert.equal(slugFromRemote('foo/bar.git'), null);

  // Valid HTTPS / SSH / SCP remotes with or without trailing slashes and .git
  assert.deepEqual(slugFromRemote('https://github.com/owner/repo'), { owner: 'owner', repo: 'repo' });
  assert.deepEqual(slugFromRemote('https://github.com/owner/repo.git'), { owner: 'owner', repo: 'repo' });
  assert.deepEqual(slugFromRemote('https://github.com/owner/repo/'), { owner: 'owner', repo: 'repo' });
  assert.deepEqual(slugFromRemote('https://github.com/owner/repo.git/'), { owner: 'owner', repo: 'repo' });
  assert.deepEqual(slugFromRemote('ssh://git@github.com/owner/repo.git/'), { owner: 'owner', repo: 'repo' });
  assert.deepEqual(slugFromRemote('ssh://git@github.com:22/owner/repo/'), { owner: 'owner', repo: 'repo' });
  assert.deepEqual(slugFromRemote('git@github.com:owner/repo'), { owner: 'owner', repo: 'repo' });
  assert.deepEqual(slugFromRemote('git@github.com:owner/repo.git'), { owner: 'owner', repo: 'repo' });
  assert.deepEqual(slugFromRemote('git@github.com:owner/repo/'), { owner: 'owner', repo: 'repo' });
  assert.deepEqual(slugFromRemote('git@github.com:owner/repo.git/'), { owner: 'owner', repo: 'repo' });
  assert.equal(slugFromRemote('https://github.com/owner'), null);
});

test('emptyState normalizes NaN, Infinity, negative, and fractional lane counts safely', () => {
  // Non-finite values fall back to DEFAULT_LANES
  assert.equal(emptyState(NaN).lanes.length, DEFAULT_LANES);
  assert.equal(emptyState(Infinity).lanes.length, DEFAULT_LANES);
  assert.equal(emptyState(-Infinity).lanes.length, DEFAULT_LANES);

  // Negative values clamp to 0
  assert.deepEqual(emptyState(-1).lanes, []);
  assert.deepEqual(emptyState(-0.5).lanes, []);
  assert.deepEqual(emptyState(0).lanes, []);

  // Fractional positive values floor cleanly
  const floored = emptyState(2.9);
  assert.equal(floored.lanes.length, 2);
  assert.deepEqual(floored.lanes.map((l) => l.id), ['1', '2']);
});

test('resizeLanes bounds NaN, Infinity, negative, and fractional lane counts safely', () => {
  const initial = emptyState(3);
  initial.lanes[0].issue = 10;

  // Non-finite values fall back to DEFAULT_LANES
  assert.equal(resizeLanes(initial, NaN).lanes.length, DEFAULT_LANES);
  assert.equal(resizeLanes(initial, Infinity).lanes.length, DEFAULT_LANES);
  assert.equal(resizeLanes(initial, -Infinity).lanes.length, DEFAULT_LANES);
  assert.equal(resizeLanes(initial, NaN).lanes[0].issue, 10);

  // Negative values clamp to 0 without slicing from the end
  assert.deepEqual(resizeLanes(initial, -1).lanes, []);
  assert.deepEqual(resizeLanes(initial, -0.5).lanes, []);
  assert.deepEqual(resizeLanes(initial, 0).lanes, []);

  // Fractional positive values floor cleanly
  const floored = resizeLanes(initial, 2.9);
  assert.equal(floored.lanes.length, 2);
  assert.equal(floored.lanes[0].issue, 10);

  const grown = resizeLanes(initial, 5.7);
  assert.equal(grown.lanes.length, 5);
  assert.equal(grown.lanes[4].id, '5');
});

test('loadRegistry filters malformed project/supervisor entries and handles non-array supervisors', async () => {
  await withTmpHome(async (home) => {
    mkdirSync(dataRoot(home), { recursive: true });

    // Non-object root payload
    await writeFile(registryPath(home), '[]', 'utf8');
    assert.deepEqual(await loadRegistry(home), { projects: [] });

    // Malformed elements and non-array supervisors
    const validProject = {
      slug: 'acme__demo',
      owner: 'acme',
      repo: 'demo',
      checkout: '/tmp/acme-demo',
      addedAt: '2026-01-01T00:00:00.000Z',
    };
    await writeFile(
      registryPath(home),
      JSON.stringify({
        projects: [
          null,
          'bad',
          [],
          { slug: '', owner: 'a', repo: 'b', checkout: '/tmp/x' },
          { slug: '   ', owner: 'a', repo: 'b', checkout: '/tmp/x' },
          { slug: 'a__b', owner: 'a', repo: 'b', checkout: '/tmp/x', supervisor: 123 },
          { slug: 'a__b', owner: 'a', repo: 'b', checkout: '/tmp/x', supervisor: '' },
          { slug: 'a__b', owner: 'a', repo: 'b', checkout: '/tmp/x', supervisor: '../escape' },
          { slug: 'a__b', owner: 'a', repo: 'b', checkout: '/tmp/x', supervisor: 'bad/name' },
          { slug: 'a__b', owner: 'a', repo: 'b', checkout: '/tmp/x', supervisor: 'a..b' },
          { slug: 'a__b', owner: 'a', repo: 'b', checkout: '/tmp/x', supervisor: '.hidden' },
          validProject,
        ],
        supervisors: 'not-an-array',
      }),
      'utf8',
    );

    const loaded = await loadRegistry(home);
    assert.deepEqual(loaded, { projects: [validProject] });
    assert.deepEqual(await listSupervisors(home), []);
    assert.equal(await hasSupervisor(home, 'alpha'), false);
    assert.equal((await findProject(home, 'acme__demo'))?.slug, 'acme__demo');
    assert.equal((await projectsForSupervisor(home)).length, 1);
    assert.equal((await groupProjectsBySupervisor(home)).get('default')?.length, 1);

    // Array supervisors with malformed entries
    await writeFile(
      registryPath(home),
      JSON.stringify({
        projects: [validProject],
        supervisors: [
          null,
          42,
          [],
          { name: '' },
          { name: '   ' },
          { name: '../escape' },
          { name: 'bad/name' },
          { name: 'a..b' },
          { name: '.hidden' },
          { name: 'alpha', addedAt: '2026-01-01T00:00:00.000Z' },
        ],
      }),
      'utf8',
    );
    const withSups = await loadRegistry(home);
    assert.deepEqual(withSups, {
      projects: [validProject],
      supervisors: [{ name: 'alpha', addedAt: '2026-01-01T00:00:00.000Z' }],
    });
    assert.equal(await hasSupervisor(home, 'alpha'), true);
    const added = await addSupervisor(home, 'beta');
    assert.equal(added.name, 'beta');
  });
});

test('readPendingPin rejects malformed, blank, non-string, and invalid issue values', async () => {
  await withTmpHome(async (home) => {
    mkdirSync(dataRoot(home), { recursive: true });

    const invalidPayloads = [
      '[]',
      'null',
      '"pin"',
      JSON.stringify({ sha: 123, slug: 'acme__demo', issue: 1 }),
      JSON.stringify({ sha: true, slug: 'acme__demo', issue: 1 }),
      JSON.stringify({ sha: '   ', slug: 'acme__demo', issue: 1 }),
      JSON.stringify({ sha: 'abc', slug: 456, issue: 1 }),
      JSON.stringify({ sha: 'abc', slug: '   ', issue: 1 }),
      JSON.stringify({ sha: 'abc', slug: 'acme__demo', issue: 0 }),
      JSON.stringify({ sha: 'abc', slug: 'acme__demo', issue: -5 }),
      JSON.stringify({ sha: 'abc', slug: 'acme__demo', issue: 1.5 }),
      JSON.stringify({ sha: 'abc', slug: 'acme__demo', issue: '1' }),
      JSON.stringify({ sha: 'abc', slug: 'acme__demo', issue: Number.MAX_SAFE_INTEGER + 1 }),
    ];

    for (const payload of invalidPayloads) {
      await writeFile(pendingPinPath(home), payload, 'utf8');
      assert.equal(await readPendingPin(home), null, `expected null for ${payload}`);
    }

    await writeFile(
      pendingPinPath(home),
      JSON.stringify({ sha: 'abc123', slug: 'acme__demo', issue: 42, extra: 'ignored' }),
      'utf8',
    );
    assert.deepEqual(await readPendingPin(home), { sha: 'abc123', slug: 'acme__demo', issue: 42 });
  });
});

test('appendProjectLog replaces CR and LF with spaces and skips non-string lines', async () => {
  await withTmpHome(async (home) => {
    const slug = 'acme__demo';
    const logPath = join(projectDir(home, slug), 'logs', 'supervisor.log');

    await appendProjectLog(home, slug, null);
    await appendProjectLog(home, slug, undefined);
    await appendProjectLog(home, slug, 7);
    await appendProjectLog(home, slug, { forged: 'line' });
    assert.equal(existsSync(logPath), false);

    await appendProjectLog(home, slug, 'before\rforged line\r\nand\nmore');
    const raw = readFileSync(logPath, 'utf8');
    assert.equal(raw, 'before forged line and more\n');
    assert.equal(raw.includes('\r'), false);
    assert.equal(raw.endsWith('\n'), true);
    assert.equal(raw.slice(0, -1).includes('\n'), false);
  });
});

test('projectDir and addProject reject escaping slugs before any write', async () => {
  await withTmpHome(async (home) => {
    const unsafe = [
      null,
      undefined,
      1,
      '',
      '   ',
      '\t',
      '.',
      '..',
      '.hidden',
      '../x',
      'a/b',
      'a\\b',
      'a..b',
      'ok\0slug',
      'has\nnewline',
      ' has-space',
      `${'a'.repeat(129)}`,
    ];
    for (const slug of unsafe) {
      assert.throws(() => projectDir(home, slug), /invalid project slug/);
      await assert.rejects(
        () => addProject(home, { slug, owner: 'acme', repo: 'demo', checkout: '/tmp/acme' }),
        /invalid project slug/,
      );
      await assert.rejects(() => loadState(home, slug), /invalid project slug/);
      await assert.rejects(() => saveState(home, slug, emptyState()), /invalid project slug/);
      await assert.rejects(() => appendProjectLog(home, slug, 'forged\rline'), /invalid project slug/);
    }

    assert.equal(existsSync(registryPath(home)), false);
    assert.equal(existsSync(join(dataRoot(home), 'x')), false);
    assert.equal(existsSync(join(dataRoot(home), 'projects')), false);
    assert.equal(projectDir(home, 'acme__demo'), join(dataRoot(home), 'projects', 'acme__demo'));
    assert.equal(projectDir(home, 'Liyuk__solosteward'), join(dataRoot(home), 'projects', 'Liyuk__solosteward'));
  });
});

test('loadSupervisorSession rejects whitespace-only sessionId and sanitizes invalid turnCount/contextTokens', async () => {
  await withTmpHome(async (home) => {
    mkdirSync(supervisorDir(home), { recursive: true });
    const path = supervisorSessionPath(home);

    // Blank / whitespace-only sessionId returns null
    for (const sessionId of ['', '   ', '\t\n']) {
      await writeFile(
        path,
        JSON.stringify({ sessionId, status: 'idle', createdAt: '2026-01-01T00:00:00.000Z', turnCount: 1 }),
        'utf8',
      );
      assert.equal(await loadSupervisorSession(home), null);
    }

    // Invalid turnCount falls back to 0 and negative contextTokens is omitted
    for (const turnCount of [-2, 1.5, NaN, Infinity, '3']) {
      await writeFile(
        path,
        JSON.stringify({
          sessionId: 'sess-valid',
          status: 'idle',
          createdAt: '2026-01-01T00:00:00.000Z',
          lastTurnAt: null,
          turnCount,
          contextTokens: -50,
        }),
        'utf8',
      );
      const loaded = await loadSupervisorSession(home);
      assert.deepEqual(loaded, {
        sessionId: 'sess-valid',
        lastTurnAt: null,
        status: 'idle',
        createdAt: '2026-01-01T00:00:00.000Z',
        turnCount: 0,
      });
      assert.equal('contextTokens' in loaded, false);
    }

    // Zero values are accepted
    await writeFile(
      path,
      JSON.stringify({
        sessionId: 'sess-zero',
        status: 'idle',
        createdAt: '2026-01-01T00:00:00.000Z',
        lastTurnAt: null,
        turnCount: 0,
        contextTokens: 0,
      }),
      'utf8',
    );
    assert.deepEqual(await loadSupervisorSession(home), {
      sessionId: 'sess-zero',
      lastTurnAt: null,
      status: 'idle',
      createdAt: '2026-01-01T00:00:00.000Z',
      turnCount: 0,
      contextTokens: 0,
    });
  });
});

const MALFORMED = [null, undefined, '', '   ', '\0', 'bad\0value', 1, Symbol('bad'), Object.create(null)];

test('assertSafeSupervisorName and slug helpers reject Symbol, null-prototype, blank, and NUL inputs', () => {
  assert.equal(assertSafeSupervisorName('alpha'), 'alpha');
  for (const bad of [null, undefined, '', '   ', '\0', 'a\0b', Symbol('sup'), Object.create(null), 1, []] ) {
    throwsNotTypeError(() => assertSafeSupervisorName(bad), /invalid supervisor name/);
  }

  assert.equal(slugFor('acme', 'demo'), 'acme__demo');
  assert.equal(slugFor('a b', 'c/d'), 'a_b__c_d');
  for (const bad of MALFORMED) {
    throwsNotTypeError(() => slugFor(bad, 'repo'), /owner must be a non-blank string without NUL/);
    throwsNotTypeError(() => slugFor('owner', bad), /repo must be a non-blank string without NUL/);
  }

  assert.equal(slugFromRemote(Symbol('url')), null);
  assert.equal(slugFromRemote(Object.create(null)), null);
  assert.equal(slugFromRemote('https://github.com/acme/demo\0'), null);

  assert.equal(emptyLane('1').id, '1');
  for (const bad of MALFORMED) {
    throwsNotTypeError(() => emptyLane(bad), /invalid lane id/);
  }

  assert.equal(emptyState(Symbol('lanes')).lanes.length, DEFAULT_LANES);
  assert.equal(emptyState(Object.create(null)).lanes.length, DEFAULT_LANES);
  assert.equal(emptyState(null).lanes.length, DEFAULT_LANES);
});

test('dataRoot rejects bad home and ignores nullish, non-object, blank, and NUL env overrides', () => {
  const home = mkdtempSync(join(tmpdir(), 'rt-registry-root-'));
  try {
    assert.equal(dataRoot(home, null), join(home, '.solosteward'));
    assert.equal(dataRoot(home, Symbol('env')), join(home, '.solosteward'));
    assert.equal(dataRoot(home, Object.create(null)), join(home, '.solosteward'));
    assert.equal(dataRoot(home, { SOLOSTEWARD_HOME: 12, ROUNDTABLE_HOME: '' }), join(home, '.solosteward'));
    assert.equal(
      dataRoot(home, { SOLOSTEWARD_HOME: '   ', ROUNDTABLE_HOME: join(home, 'override') }),
      join(home, 'override'),
    );
    assert.equal(
      dataRoot(home, { SOLOSTEWARD_HOME: 'bad\0path', ROUNDTABLE_HOME: '  /tmp/rt-home  ' }),
      '/tmp/rt-home',
    );

    const throwing = {};
    Object.defineProperty(throwing, 'SOLOSTEWARD_HOME', {
      get() {
        throw new TypeError('env getter');
      },
    });
    assert.equal(dataRoot(home, throwing), join(home, '.solosteward'));

    assert.equal(dataRoot('', { SOLOSTEWARD_HOME: '/tmp/override' }), '/tmp/override');
    assert.equal(dataRoot(null, { SOLOSTEWARD_HOME: '  /tmp/override  ' }), '/tmp/override');
    assert.equal(dataRoot(Symbol('home'), { SOLOSTEWARD_HOME: '/tmp/override' }), '/tmp/override');
    assert.equal(dataRoot(Object.create(null), { ROUNDTABLE_HOME: '/tmp/legacy-override' }), '/tmp/legacy-override');
    for (const bad of [null, undefined, '', '   ', '\t', 'bad\0home', Symbol('home'), Object.create(null), 1]) {
      throwsNotTypeError(() => dataRoot(bad, {}), /home must be a non-blank string without NUL/);
      throwsNotTypeError(
        () => dataRoot(bad, { SOLOSTEWARD_HOME: '   ', ROUNDTABLE_HOME: 'bad\0' }),
        /home must be a non-blank string without NUL/,
      );
      throwsNotTypeError(() => registryPath(bad), /home must be a non-blank string without NUL/);
      throwsNotTypeError(() => pendingPinPath(bad), /home must be a non-blank string without NUL/);
      throwsNotTypeError(() => projectDir(bad, 'acme__demo'), /home must be a non-blank string without NUL/);
      throwsNotTypeError(() => supervisorDir(bad), /home must be a non-blank string without NUL/);
      throwsNotTypeError(() => supervisorSessionDir(bad, 'alpha'), /home must be a non-blank string without NUL/);
      throwsNotTypeError(() => supervisorConfigPath(bad, 'alpha'), /home must be a non-blank string without NUL/);
      throwsNotTypeError(() => supervisorSessionPath(bad), /home must be a non-blank string without NUL/);
    }
    throwsNotTypeError(() => supervisorDir(home, Symbol('sup')), /invalid supervisor name/);
    throwsNotTypeError(() => supervisorDir(home, Object.create(null)), /invalid supervisor name/);
    throwsNotTypeError(() => supervisorSessionPath(home, Symbol('sup')), /invalid supervisor name/);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('resizeLanes rejects nullish, non-plain, and non-array lane state without TypeError', () => {
  const initial = emptyState(2);
  for (const bad of [null, undefined, Symbol('state'), Object.create(null), [], 'state', 1]) {
    throwsNotTypeError(() => resizeLanes(bad, 1), /state must be a plain object/);
  }
  throwsNotTypeError(() => resizeLanes({}, 1), /state\.lanes must be an array/);
  throwsNotTypeError(() => resizeLanes({ lanes: null }, 1), /state\.lanes must be an array/);
  throwsNotTypeError(() => resizeLanes({ lanes: 'nope' }, Symbol('n')), /state\.lanes must be an array/);
  assert.equal(resizeLanes(initial, Symbol('n')).lanes.length, DEFAULT_LANES);
  assert.equal(resizeLanes(initial, Object.create(null)).lanes.length, DEFAULT_LANES);
  assert.equal(resizeLanes(initial, 1).lanes[0].id, '1');
});

test('registry mutations reject malformed records, slugs, and supervisor inputs', async () => {
  await withTmpHome(async (home) => {
    for (const bad of [null, undefined, [], Symbol('rec'), Object.create(null), 'nope', 1]) {
      await rejectsNotTypeError(() => addProject(home, bad), /project record must be a plain object/);
    }
    await rejectsNotTypeError(
      () => addProject(home, { slug: 'acme__demo', owner: '', repo: 'demo', checkout: '/tmp/acme' }),
      /owner must be a non-blank string without NUL/,
    );
    await rejectsNotTypeError(
      () => addProject(home, { slug: 'acme__demo', owner: 'a\0b', repo: 'demo', checkout: '/tmp/acme' }),
      /owner must be a non-blank string without NUL/,
    );
    await rejectsNotTypeError(
      () => addProject(home, { slug: 'acme__demo', owner: 'acme', repo: '   ', checkout: '/tmp/acme' }),
      /repo must be a non-blank string without NUL/,
    );
    await rejectsNotTypeError(
      () => addProject(home, { slug: 'acme__demo', owner: 'acme', repo: 'demo', checkout: '/tmp/acme\0' }),
      /checkout must be a non-blank string without NUL/,
    );
    await rejectsNotTypeError(
      () => addProject(home, { slug: 'acme__demo', owner: 'acme', repo: 'demo', checkout: '/tmp/acme', addedAt: 1 }),
      /addedAt must be a non-blank string without NUL/,
    );
    await rejectsNotTypeError(
      () => addProject(home, { slug: 'a..b', owner: 'acme', repo: 'demo', checkout: '/tmp/acme' }),
      /invalid project slug/,
    );
    assert.equal(existsSync(registryPath(home)), false);

    for (const bad of [null, undefined, 1, Symbol('sup'), Object.create(null), []]) {
      await rejectsNotTypeError(() => addSupervisor(home, bad), /supervisor must be a string or plain object/);
    }
    await rejectsNotTypeError(() => addSupervisor(home, { name: 'alpha', addedAt: 1 }), /addedAt must be a non-blank string without NUL/);
    await rejectsNotTypeError(
      () => addSupervisor(home, { name: 'alpha', addedAt: 'bad\0at' }),
      /addedAt must be a non-blank string without NUL/,
    );
    await rejectsNotTypeError(() => addSupervisor(home, { name: Symbol('n') }), /invalid supervisor name/);
    await rejectsNotTypeError(() => addSupervisor(home, {}), /invalid supervisor name/);

    await rejectsNotTypeError(() => bindProjectSupervisor(home, Symbol('slug'), 'alpha'), /invalid project slug/);
    await rejectsNotTypeError(() => bindProjectSupervisor(home, Object.create(null), 'alpha'), /invalid project slug/);
    await rejectsNotTypeError(() => bindProjectSupervisor(home, 'acme__demo', Symbol('sup')), /invalid supervisor name/);
    await rejectsNotTypeError(() => bindProjectSupervisor(home, 'acme__demo', Object.create(null)), /invalid supervisor name/);
    await rejectsNotTypeError(() => unbindProjectSupervisor(home, Symbol('slug')), /invalid project slug/);
    await rejectsNotTypeError(() => unbindProjectSupervisor(home, Object.create(null)), /invalid project slug/);
    await rejectsNotTypeError(() => hasSupervisor(home, Symbol('sup')), /invalid supervisor name/);
    await rejectsNotTypeError(() => projectsForSupervisor(home, Object.create(null)), /invalid supervisor name/);
    await rejectsNotTypeError(() => clearSupervisorSession(home, Symbol('sup')), /invalid supervisor name/);

    assert.equal(resolveProjectSupervisor(Symbol('p')), 'default');
    assert.equal(resolveProjectSupervisor(Object.create(null)), 'default');
    assert.equal(resolveProjectSupervisor(null), 'default');
    assert.equal(resolveProjectSupervisor({ supervisor: 'alpha' }), 'alpha');
    throwsNotTypeError(() => resolveProjectSupervisor({ supervisor: '../x' }), /invalid supervisor name/);
    assert.equal(await findProject(home, Symbol('slug')), undefined);
    assert.equal(await resolveSupervisorForSlug(home, Object.create(null)), 'default');
    assert.deepEqual(await listSupervisors(Symbol('home')), []);
    assert.equal((await groupProjectsBySupervisor(null)).size, 0);
  });
});

test('loadRegistry and sync slug resolution tolerate tampered project rows', async () => {
  await withTmpHome(async (home) => {
    mkdirSync(dataRoot(home), { recursive: true });
    const validProject = {
      slug: 'acme__demo',
      owner: 'acme',
      repo: 'demo',
      checkout: '/tmp/acme-demo',
      addedAt: '2026-01-01T00:00:00.000Z',
      supervisor: 'alpha',
    };
    await writeFile(
      registryPath(home),
      JSON.stringify({
        projects: [
          null,
          'bad',
          { slug: 'a..b', owner: 'acme', repo: 'demo', checkout: '/tmp/x' },
          { slug: '../x', owner: 'acme', repo: 'demo', checkout: '/tmp/x' },
          { slug: 'a/b', owner: 'acme', repo: 'demo', checkout: '/tmp/x' },
          { slug: 'acme__nul', owner: 'acme', repo: 'demo', checkout: '/tmp/acme\0demo' },
          { slug: 'acme__blank', owner: '   ', repo: 'demo', checkout: '/tmp/x' },
          validProject,
        ],
        supervisors: [{ name: 'alpha', addedAt: '2026-01-01T00:00:00.000Z' }],
      }),
      'utf8',
    );

    assert.deepEqual(await loadRegistry(home), {
      projects: [validProject],
      supervisors: [{ name: 'alpha', addedAt: '2026-01-01T00:00:00.000Z' }],
    });
    assert.equal(resolveSupervisorForSlugSync(home, 'acme__demo'), 'alpha');
    assert.equal(resolveSupervisorForSlugSync(home, null), 'default');
    assert.equal(resolveSupervisorForSlugSync(Symbol('home'), 'acme__demo'), 'default');
    assert.deepEqual(await loadRegistry(Object.create(null)), { projects: [] });
  });
});

test('state, pending pin, and session persistence reject malformed payloads and tampered records', async () => {
  await withTmpHome(async (home) => {
    const slug = 'acme__demo';
    mkdirSync(projectDir(home, slug), { recursive: true });
    const statePath = join(projectDir(home, slug), 'state.json');

    for (const payload of ['null', '[]', '"x"', '1', 'true', JSON.stringify({ lanes: 'no' }), JSON.stringify({ lanes: { id: '1' } })]) {
      await writeFile(statePath, payload, 'utf8');
      assert.deepEqual(await loadState(home, slug), emptyState());
      assert.deepEqual(await loadState(home, slug, Symbol('cfg')), emptyState());
      assert.deepEqual(await loadState(home, slug, Object.create(null)), emptyState());
    }

    await writeFile(
      statePath,
      JSON.stringify({ lanes: [{ id: '9', issue: 3 }, null, 'bad'], pauseReason: 'kept' }),
      'utf8',
    );
    const loaded = await loadState(home, slug, { lanes: 1 });
    assert.equal(loaded.lanes.length, 1);
    assert.equal(loaded.pauseReason, 'kept');
    assert.equal(loaded.lanes[0].issue, 3);

    await rejectsNotTypeError(() => saveRegistry(home, null), /registry must be a plain object/);
    await rejectsNotTypeError(() => saveRegistry(home, Object.create(null)), /registry must be a plain object/);
    await rejectsNotTypeError(() => saveRegistry(home, []), /registry must be a plain object/);
    await rejectsNotTypeError(() => saveRegistry(home, Symbol('reg')), /registry must be a plain object/);
    await rejectsNotTypeError(() => saveRegistry(Symbol('home'), { projects: [] }), /home must be a non-blank string without NUL/);
    const circular = { projects: [] };
    circular.self = circular;
    await rejectsNotTypeError(() => saveRegistry(home, circular), /not JSON-serializable/);

    await rejectsNotTypeError(() => saveState(home, slug, null), /state must be a plain object/);
    await rejectsNotTypeError(() => saveState(home, slug, Object.create(null)), /state must be a plain object/);
    await rejectsNotTypeError(() => saveState(home, slug, Symbol('state')), /state must be a plain object/);
    await rejectsNotTypeError(() => saveState(Symbol('home'), slug, emptyState()), /home must be a non-blank string without NUL/);

    await rejectsNotTypeError(() => writePendingPin(home, undefined), /pending pin must be a plain object or null/);
    await rejectsNotTypeError(() => writePendingPin(home, Object.create(null)), /pending pin must be a plain object or null/);
    await rejectsNotTypeError(() => writePendingPin(home, []), /pending pin must be a plain object or null/);
    await rejectsNotTypeError(() => writePendingPin(home, Symbol('pin')), /pending pin must be a plain object or null/);
    await writePendingPin(home, null);
    assert.equal(readFileSync(pendingPinPath(home), 'utf8'), '{}\n');

    mkdirSync(dataRoot(home), { recursive: true });
    const invalidPins = [
      JSON.stringify({ sha: 'abc\u0000def', slug: 'acme__demo', issue: 1 }),
      JSON.stringify({ sha: '\u0000', slug: 'acme__demo', issue: 1 }),
      JSON.stringify({ sha: '   ', slug: 'acme__demo', issue: 1 }),
      JSON.stringify({ sha: 'abc', slug: 'a..b', issue: 1 }),
      JSON.stringify({ sha: 'abc', slug: '../x', issue: 1 }),
      JSON.stringify({ sha: 'abc', slug: 'a/b', issue: 1 }),
      JSON.stringify({ sha: 'abc', slug: '.hidden', issue: 1 }),
    ];
    for (const payload of invalidPins) {
      await writeFile(pendingPinPath(home), payload, 'utf8');
      assert.equal(await readPendingPin(home), null, payload);
    }

    const sessionPath = supervisorSessionPath(home);
    mkdirSync(supervisorDir(home), { recursive: true });
    for (const payload of ['[]', 'null', '"sess"', '1', 'true']) {
      await writeFile(sessionPath, payload, 'utf8');
      assert.equal(await loadSupervisorSession(home), null);
    }
    await writeFile(
      sessionPath,
      JSON.stringify({ sessionId: 'bad\u0000id', status: 'idle', createdAt: '2026-01-01T00:00:00.000Z', turnCount: 1 }),
      'utf8',
    );
    assert.equal(await loadSupervisorSession(home), null);
    assert.equal(await loadSupervisorSession(Symbol('home')), null);
    assert.equal(await loadSupervisorSession(home, Symbol('sup')), null);

    await rejectsNotTypeError(() => saveSupervisorSession(home, null), /supervisor session must be a plain object/);
    await rejectsNotTypeError(() => saveSupervisorSession(home, Object.create(null)), /supervisor session must be a plain object/);
    await rejectsNotTypeError(() => saveSupervisorSession(home, Symbol('sess')), /supervisor session must be a plain object/);
    await rejectsNotTypeError(
      () => saveSupervisorSession(home, { sessionId: 'sess', status: 'idle', createdAt: '2026-01-01T00:00:00.000Z', turnCount: 0 }, Object.create(null)),
      /invalid supervisor name/,
    );

    await appendProjectLog(home, slug, Symbol('line'));
    await appendProjectLog(home, slug, Object.create(null));
    await appendRunReceipt(home, slug, Symbol('receipt'));
    await appendRunReceipt(home, Symbol('slug'), { at: 'x' });
    await appendQueueSnapshot(home, slug, null);
    await appendSchedLogEvent(home, slug, Object.create(null));
    await appendVetoEvent(home, slug, Symbol('veto'));
    await appendOutcomeEvent(home, slug, null);
    await appendDecisionEvent(home, slug, Object.create(null));
    await appendDecisionEvent(Symbol('home'), slug, { kind: 'nope' });
  });
});
