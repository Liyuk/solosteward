import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import {
  dataRoot,
  emptyState,
  loadRegistry,
  loadState,
  loadSupervisorSession,
  pendingPinPath,
  projectDir,
  readPendingPin,
  registryPath,
  resolveSupervisorForSlugSync,
  saveRegistry,
  saveState,
  saveSupervisorSession,
  supervisorDir,
  supervisorSessionPath,
  writePendingPin,
} from '../runtime/registry.ts';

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
