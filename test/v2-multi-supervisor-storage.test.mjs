import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import {
  createDefaultOutboxSink,
  loadWebhookAdapters,
  openOutbox,
  outboxPath,
} from '../runtime/outbox.ts';
import {
  DEFAULT_SUPERVISOR,
  addProject,
  addSupervisor,
  assertSafeSupervisorName,
  bindProjectSupervisor,
  clearSupervisorSession,
  dataRoot,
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
  resolveProjectSupervisor,
  resolveSupervisorForSlug,
  resolveSupervisorForSlugSync,
  saveRegistry,
  saveState,
  saveSupervisorSession,
  supervisorConfigPath,
  supervisorDir,
  supervisorSessionDir,
  supervisorSessionPath,
  unbindProjectSupervisor,
  writePendingPin,
} from '../runtime/registry.ts';
import {
  clearSupervisorInboxCursor,
  loadSupervisorInboxCursor,
  openSupervisorInbox,
  saveSupervisorInboxCursor,
  supervisorInboxCursorPath,
  supervisorInboxPath,
} from '../runtime/supervisor-inbox.ts';
import {
  createSupervisorSessionRunner,
  resetSupervisorSession,
  turnLockDir,
} from '../runtime/supervisor-session.ts';

function withTmpHome(fn) {
  const home = mkdtempSync(join(tmpdir(), 'rt-multi-sup-'));
  return Promise.resolve()
    .then(() => fn(home))
    .finally(() => rmSync(home, { recursive: true, force: true }));
}

test('assertSafeSupervisorName accepts safe names and rejects unsafe paths/characters', () => {
  assert.equal(DEFAULT_SUPERVISOR, 'default');
  assert.equal(assertSafeSupervisorName('default'), 'default');
  assert.equal(assertSafeSupervisorName('alpha'), 'alpha');
  assert.equal(assertSafeSupervisorName('team-1_eu.west'), 'team-1_eu.west');

  for (const bad of ['', '   ', '.', '..', 'a..b', '../evil', 'a/b', 'a\\b', '-lead', '_lead', 'has space']) {
    assert.throws(() => assertSafeSupervisorName(bad), /invalid supervisor name/);
  }

  assert.throws(() => supervisorDir('/tmp/x', '../evil'), /invalid supervisor name/);
  assert.throws(() => supervisorInboxPath('/tmp/x', 'a/b'), /invalid supervisor name/);
  assert.throws(() => outboxPath('/tmp/x', ''), /invalid supervisor name/);
  assert.throws(() => turnLockDir('/tmp/x', '..'), /invalid supervisor name/);
});

test('path helpers default to ~/.solosteward, fall back to ~/.roundtable, and isolate named supervisors under supervisors/<name>/', () => {
  const home = '/Users/example';

  assert.equal(supervisorDir(home), join(home, '.solosteward'));
  assert.equal(supervisorDir(home, 'default'), join(home, '.solosteward'));
  assert.equal(supervisorConfigPath(home), join(home, '.solosteward', 'supervisor.json'));
  assert.equal(supervisorSessionPath(home), join(home, '.solosteward', 'supervisor-session.json'));
  assert.equal(turnLockDir(home), join(home, '.solosteward', 'supervisor-session.lock'));
  assert.equal(supervisorSessionDir(home), join(home, '.solosteward', 'supervisor-session'));
  assert.equal(supervisorInboxPath(home), join(home, '.solosteward', 'supervisor-session', 'inbox.jsonl'));
  assert.equal(supervisorInboxCursorPath(home), join(home, '.solosteward', 'supervisor-session', 'inbox-cursor.json'));
  assert.equal(outboxPath(home), join(home, '.solosteward', 'supervisor-session', 'outbox.jsonl'));

  assert.equal(supervisorDir(home, 'alpha'), join(home, '.solosteward', 'supervisors', 'alpha'));
  assert.equal(supervisorConfigPath(home, 'alpha'), join(home, '.solosteward', 'supervisors', 'alpha', 'supervisor.json'));
  assert.equal(supervisorSessionPath(home, 'alpha'), join(home, '.solosteward', 'supervisors', 'alpha', 'supervisor-session.json'));
  assert.equal(turnLockDir(home, 'alpha'), join(home, '.solosteward', 'supervisors', 'alpha', 'supervisor-session.lock'));
  assert.equal(supervisorSessionDir(home, 'alpha'), join(home, '.solosteward', 'supervisors', 'alpha'));
  assert.equal(supervisorInboxPath(home, 'alpha'), join(home, '.solosteward', 'supervisors', 'alpha', 'inbox.jsonl'));
  assert.equal(supervisorInboxCursorPath(home, 'alpha'), join(home, '.solosteward', 'supervisors', 'alpha', 'inbox-cursor.json'));
  assert.equal(outboxPath(home, 'alpha'), join(home, '.solosteward', 'supervisors', 'alpha', 'outbox.jsonl'));

  const legacyHome = mkdtempSync(join(tmpdir(), 'rt-legacy-home-'));
  try {
    mkdirSync(join(legacyHome, '.roundtable'), { recursive: true });
    assert.equal(dataRoot(legacyHome, {}), join(legacyHome, '.roundtable'));
    mkdirSync(join(legacyHome, '.solosteward'), { recursive: true });
    assert.equal(dataRoot(legacyHome, {}), join(legacyHome, '.solosteward'));
    assert.equal(
      dataRoot(legacyHome, { SOLOSTEWARD_HOME: '/tmp/ss-home', ROUNDTABLE_HOME: '/tmp/rt-home' }),
      '/tmp/ss-home',
    );
    assert.equal(dataRoot(legacyHome, { ROUNDTABLE_HOME: '/tmp/rt-home' }), '/tmp/rt-home');
  } finally {
    rmSync(legacyHome, { recursive: true, force: true });
  }
});

test('registry enforces strict 1:M supervisor ownership, bind/unbind, and slug resolution', async () => {
  await withTmpHome(async (home) => {
    assert.deepEqual(await listSupervisors(home), []);
    assert.equal(await hasSupervisor(home, 'default'), true);
    assert.equal(await hasSupervisor(home, 'alpha'), false);

    const alpha = await addSupervisor(home, { name: 'alpha', addedAt: '2026-12-10T00:00:00.000Z' });
    const alphaAgain = await addSupervisor(home, 'alpha');
    assert.deepEqual(alphaAgain, alpha);
    const beta = await addSupervisor(home, 'beta');
    assert.equal(beta.name, 'beta');
    assert.equal(await hasSupervisor(home, 'alpha'), true);
    assert.equal((await listSupervisors(home)).length, 2);

    const p1 = await addProject(home, { slug: 'org__repo1', owner: 'org', repo: 'repo1', checkout: '/tmp/r1' });
    const p2 = await addProject(home, { slug: 'org__repo2', owner: 'org', repo: 'repo2', checkout: '/tmp/r2' });
    const p3 = await addProject(home, { slug: 'org__repo3', owner: 'org', repo: 'repo3', checkout: '/tmp/r3' });

    assert.equal(resolveProjectSupervisor(p1), 'default');
    assert.equal(await resolveSupervisorForSlug(home, p1.slug), 'default');
    assert.equal(resolveSupervisorForSlugSync(home, p1.slug), 'default');
    assert.equal(resolveSupervisorForSlugSync(home, 'missing__slug'), 'default');

    await assert.rejects(() => bindProjectSupervisor(home, p1.slug, 'unknown-sup'), /unknown supervisor/);
    await assert.rejects(() => bindProjectSupervisor(home, 'missing__slug', 'alpha'), /unknown project/);
    await assert.rejects(() => unbindProjectSupervisor(home, 'missing__slug'), /unknown project/);

    const bound = await bindProjectSupervisor(home, p1.slug, 'alpha');
    assert.equal(bound.supervisor, 'alpha');
    assert.equal((await findProject(home, p1.slug))?.supervisor, 'alpha');
    assert.equal(await resolveSupervisorForSlug(home, p1.slug), 'alpha');
    assert.equal(resolveSupervisorForSlugSync(home, p1.slug), 'alpha');

    // Idempotent re-bind to the same supervisor succeeds.
    await bindProjectSupervisor(home, p1.slug, 'alpha');

    // Strict 1:M: cannot bind directly to another supervisor without unbinding first.
    await assert.rejects(() => bindProjectSupervisor(home, p1.slug, 'beta'), /already bound to supervisor "alpha"/);
    await assert.rejects(() => bindProjectSupervisor(home, p1.slug, 'default'), /already bound to supervisor "alpha"/);

    // Re-adding project preserves its existing supervisor binding.
    await addProject(home, { slug: p1.slug, owner: 'org', repo: 'repo1', checkout: '/tmp/r1-new' });
    assert.equal(await resolveSupervisorForSlug(home, p1.slug), 'alpha');

    // Bind p2 to alpha; leave p3 on default.
    await bindProjectSupervisor(home, p2.slug, 'alpha');
    assert.deepEqual((await projectsForSupervisor(home, 'alpha')).map((p) => p.slug), ['org__repo1', 'org__repo2']);
    assert.deepEqual((await projectsForSupervisor(home, 'default')).map((p) => p.slug), ['org__repo3']);
    assert.deepEqual(await projectsForSupervisor(home, 'beta'), []);

    const grouped = await groupProjectsBySupervisor(home);
    assert.deepEqual(grouped.get('alpha')?.map((p) => p.slug), ['org__repo1', 'org__repo2']);
    assert.deepEqual(grouped.get('beta'), []);
    assert.deepEqual(grouped.get('default')?.map((p) => p.slug), ['org__repo3']);

    // Unbind then re-bind to beta.
    const unbound = await unbindProjectSupervisor(home, p1.slug);
    assert.equal(unbound.supervisor, undefined);
    assert.equal(await resolveSupervisorForSlug(home, p1.slug), 'default');
    const rebound = await bindProjectSupervisor(home, p1.slug, 'beta');
    assert.equal(rebound.supervisor, 'beta');
    assert.equal(resolveSupervisorForSlugSync(home, p1.slug), 'beta');
  });
});

test('supervisor sessions, locks, and rotation logs are isolated per supervisor', async () => {
  await withTmpHome(async (home) => {
    await saveSupervisorSession(home, {
      sessionId: 'sess-default',
      lastTurnAt: null,
      status: 'idle',
      createdAt: '2026-12-10T00:00:00.000Z',
      turnCount: 1,
    });
    await saveSupervisorSession(home, {
      sessionId: 'sess-alpha',
      lastTurnAt: null,
      status: 'idle',
      createdAt: '2026-12-10T00:00:00.000Z',
      turnCount: 2,
    }, 'alpha');
    await saveSupervisorSession(home, {
      sessionId: 'sess-beta',
      lastTurnAt: null,
      status: 'idle',
      createdAt: '2026-12-10T00:00:00.000Z',
      turnCount: 3,
    }, 'beta');

    assert.equal((await loadSupervisorSession(home))?.sessionId, 'sess-default');
    assert.equal((await loadSupervisorSession(home, 'alpha'))?.sessionId, 'sess-alpha');
    assert.equal((await loadSupervisorSession(home, 'beta'))?.sessionId, 'sess-beta');

    await resetSupervisorSession(home, 'alpha');
    assert.equal(await loadSupervisorSession(home, 'alpha'), null);
    assert.equal((await loadSupervisorSession(home))?.sessionId, 'sess-default');
    assert.equal((await loadSupervisorSession(home, 'beta'))?.sessionId, 'sess-beta');

    await clearSupervisorSession(home, 'beta');
    assert.equal(await loadSupervisorSession(home, 'beta'), null);

    // Concurrent turn lock on alpha does not block beta, and rotation logs stay isolated.
    mkdirSync(supervisorDir(home, 'alpha'), { recursive: true });
    writeFileSync(supervisorConfigPath(home, 'alpha'), JSON.stringify({ contextThresholdTokens: 50 }));

    let releaseAlpha;
    const alphaGate = new Promise((resolve) => { releaseAlpha = resolve; });
    let alphaTurnCount = 0;
    const alphaRunner = createSupervisorSessionRunner({
      home,
      supervisor: 'alpha',
      worktree: '/tmp',
      model: 'm-alpha',
      newId: () => `alpha-${++alphaTurnCount}`,
      adapter: {
        name: 'fake',
        async runSession(req) {
          if (alphaTurnCount === 1) await alphaGate;
          return { ok: true, sessionId: req.sessionId, text: 'ok', tokens: { input: 60, output: 10 } };
        },
      },
    });
    const betaRunner = createSupervisorSessionRunner({
      home,
      supervisor: 'beta',
      worktree: '/tmp',
      model: 'm-beta',
      newId: () => 'beta-1',
      adapter: {
        name: 'fake',
        async runSession(req) {
          return { ok: true, sessionId: req.sessionId, text: 'ok' };
        },
      },
    });

    const alphaInFlight = alphaRunner.sendTurn('first');
    await assert.rejects(() => alphaRunner.sendTurn('concurrent'), /already in progress/);
    const betaRes = await betaRunner.sendTurn('beta turn');
    assert.equal(betaRes.session.sessionId, 'beta-1');
    assert.equal(existsSync(turnLockDir(home, 'alpha')), true);
    assert.equal(existsSync(turnLockDir(home, 'beta')), false);

    releaseAlpha();
    await alphaInFlight;
    assert.equal(existsSync(turnLockDir(home, 'alpha')), false);

    // Second alpha turn exceeds alpha's 50-token threshold and logs to alpha's supervisor.log.
    const rotated = await alphaRunner.sendTurn('second');
    assert.equal(rotated.rotated, true);
    const alphaLog = readFileSync(join(supervisorDir(home, 'alpha'), 'supervisor.log'), 'utf8');
    assert.match(alphaLog, /supervisor session rotated/);
    assert.equal(existsSync(join(dataRoot(home), 'supervisor.log')), false);
  });
});

test('inboxes, inbox-cursor.json, and outboxes are isolated per supervisor', async () => {
  await withTmpHome(async (home) => {
    const defInbox = openSupervisorInbox(home);
    const alphaInbox = openSupervisorInbox(home, { supervisor: 'alpha' });
    const betaInbox = openSupervisorInbox(home, { supervisor: 'beta' });

    defInbox.enqueue({ kind: 'ask', issue: 1, slug: 'org__def', title: 'default ask' });
    alphaInbox.enqueue({ kind: 'ask', issue: 2, slug: 'org__alpha', title: 'alpha ask' });
    betaInbox.enqueue({ kind: 'block', issue: 3, slug: 'org__beta', reason: 'beta block' });

    assert.deepEqual(openSupervisorInbox(home).pending().map((e) => e.issue), [1]);
    assert.deepEqual(openSupervisorInbox(home, { supervisor: 'alpha' }).pending().map((e) => e.issue), [2]);
    assert.deepEqual(openSupervisorInbox(home, { supervisor: 'beta' }).pending().map((e) => e.issue), [3]);

    assert.equal(await loadSupervisorInboxCursor(home, 'alpha'), null);
    await saveSupervisorInboxCursor(home, { lastId: 'ask:org__alpha:2:1', updatedAt: '2026-12-10T01:00:00.000Z' }, 'alpha');
    await saveSupervisorInboxCursor(home, { lastId: 'block:org__beta:3:1', updatedAt: '2026-12-10T02:00:00.000Z' }, 'beta');

    assert.equal((await loadSupervisorInboxCursor(home, 'alpha'))?.lastId, 'ask:org__alpha:2:1');
    assert.equal((await loadSupervisorInboxCursor(home, 'beta'))?.lastId, 'block:org__beta:3:1');
    assert.equal(await loadSupervisorInboxCursor(home), null);

    await clearSupervisorInboxCursor(home, 'alpha');
    assert.equal(await loadSupervisorInboxCursor(home, 'alpha'), null);
    assert.equal((await loadSupervisorInboxCursor(home, 'beta'))?.lastId, 'block:org__beta:3:1');

    const defOutbox = openOutbox(undefined, { home });
    const alphaOutbox = openOutbox(undefined, { home, supervisor: 'alpha' });
    defOutbox.enqueue({ id: 'd-1', channel: 'slack', kind: 'notify', payload: { text: 'def' } });
    alphaOutbox.enqueue({ id: 'a-1', channel: 'feishu', kind: 'notify', payload: { text: 'alpha' } });

    assert.deepEqual(openOutbox(outboxPath(home)).list().map((e) => e.id), ['d-1']);
    assert.deepEqual(openOutbox(outboxPath(home, 'alpha')).list().map((e) => e.id), ['a-1']);
    assert.deepEqual(openOutbox(outboxPath(home, 'beta')).list(), []);
  });
});

test('loadWebhookAdapters and createDefaultOutboxSink support per-supervisor outbox/webhookUrl/channels overrides', async () => {
  await withTmpHome(async (home) => {
    mkdirSync(dataRoot(home), { recursive: true });
    writeFileSync(
      supervisorConfigPath(home),
      JSON.stringify({
        webhookUrl: 'https://base.example/default',
        channels: {
          feishu: 'https://base.example/feishu',
          slack: { url: 'https://base.example/slack', headers: { 'x-base': '1' } },
        },
      }),
    );

    mkdirSync(supervisorDir(home, 'alpha'), { recursive: true });
    writeFileSync(
      supervisorConfigPath(home, 'alpha'),
      JSON.stringify({
        channels: {
          feishu: 'https://alpha.example/top-feishu',
        },
        outbox: {
          webhookUrl: 'https://alpha.example/default',
          channels: {
            feishu: 'https://alpha.example/outbox-feishu',
            telegram: 'https://alpha.example/telegram',
          },
        },
      }),
    );

    const calls = [];
    const fakeFetch = async (url, init) => {
      calls.push({ url, headers: init.headers, body: JSON.parse(init.body) });
      return { ok: true, status: 200, async json() { return { id: 'ok' }; } };
    };

    const alphaAdapters = await loadWebhookAdapters(home, {}, { supervisor: 'alpha', fetch: fakeFetch });
    await alphaAdapters.default.send({ id: '1', channel: 'default', kind: 'notify', payload: {}, status: 'pending', attempts: 0, createdAt: '2026-12-10T00:00:00.000Z' });
    await alphaAdapters.feishu.send({ id: '2', channel: 'feishu', kind: 'notify', payload: {}, status: 'pending', attempts: 0, createdAt: '2026-12-10T00:00:00.000Z' });
    await alphaAdapters.telegram.send({ id: '3', channel: 'telegram', kind: 'notify', payload: {}, status: 'pending', attempts: 0, createdAt: '2026-12-10T00:00:00.000Z' });
    await alphaAdapters.slack.send({ id: '4', channel: 'slack', kind: 'notify', payload: {}, status: 'pending', attempts: 0, createdAt: '2026-12-10T00:00:00.000Z' });

    assert.deepEqual(
      calls.map((c) => c.url),
      [
        'https://alpha.example/default',
        'https://alpha.example/outbox-feishu',
        'https://alpha.example/telegram',
        'https://base.example/slack',
      ],
    );

    // Beta has no override file and inherits base supervisor.json.
    calls.length = 0;
    const betaAdapters = await loadWebhookAdapters(home, {}, { supervisor: 'beta', fetch: fakeFetch });
    await betaAdapters.default.send({ id: '5', channel: 'default', kind: 'notify', payload: {}, status: 'pending', attempts: 0, createdAt: '2026-12-10T00:00:00.000Z' });
    await betaAdapters.feishu.send({ id: '6', channel: 'feishu', kind: 'notify', payload: {}, status: 'pending', attempts: 0, createdAt: '2026-12-10T00:00:00.000Z' });
    assert.deepEqual(calls.map((c) => c.url), ['https://base.example/default', 'https://base.example/feishu']);

    // ROUNDTABLE_WEBHOOK_URL env still overrides default channel as fallback.
    calls.length = 0;
    const envAdapters = await loadWebhookAdapters(
      home,
      { ROUNDTABLE_WEBHOOK_URL: 'https://env.example/override' },
      { supervisor: 'alpha', fetch: fakeFetch },
    );
    await envAdapters.default.send({ id: '7', channel: 'default', kind: 'notify', payload: {}, status: 'pending', attempts: 0, createdAt: '2026-12-10T00:00:00.000Z' });
    assert.deepEqual(calls.map((c) => c.url), ['https://env.example/override']);

    // SOLOSTEWARD_WEBHOOK_URL takes precedence over ROUNDTABLE_WEBHOOK_URL.
    calls.length = 0;
    const preferredEnvAdapters = await loadWebhookAdapters(
      home,
      {
        SOLOSTEWARD_WEBHOOK_URL: 'https://solosteward.example/override',
        ROUNDTABLE_WEBHOOK_URL: 'https://env.example/override',
      },
      { supervisor: 'alpha', fetch: fakeFetch },
    );
    await preferredEnvAdapters.default.send({ id: '8', channel: 'default', kind: 'notify', payload: {}, status: 'pending', attempts: 0, createdAt: '2026-12-10T00:00:00.000Z' });
    assert.deepEqual(calls.map((c) => c.url), ['https://solosteward.example/override']);

    // Blank SOLOSTEWARD_WEBHOOK_URL falls back to ROUNDTABLE_WEBHOOK_URL.
    calls.length = 0;
    const fallbackEnvAdapters = await loadWebhookAdapters(
      home,
      {
        SOLOSTEWARD_WEBHOOK_URL: '   ',
        ROUNDTABLE_WEBHOOK_URL: 'https://env.example/fallback',
      },
      { supervisor: 'alpha', fetch: fakeFetch },
    );
    await fallbackEnvAdapters.default.send({ id: '9', channel: 'default', kind: 'notify', payload: {}, status: 'pending', attempts: 0, createdAt: '2026-12-10T00:00:00.000Z' });
    assert.deepEqual(calls.map((c) => c.url), ['https://env.example/fallback']);

    // createDefaultOutboxSink routes to isolated supervisor outbox and merged adapters.
    calls.length = 0;
    const alphaSink = createDefaultOutboxSink(home, { supervisor: 'alpha', env: {}, fetch: fakeFetch });
    alphaSink.enqueue({ id: 'sink-1', channel: 'telegram', kind: 'notify', payload: { text: 'hi' } });
    const flushed = await alphaSink.flush();
    assert.deepEqual(flushed.delivered, ['sink-1']);
    assert.deepEqual(calls.map((c) => c.url), ['https://alpha.example/telegram']);
    assert.equal(existsSync(outboxPath(home, 'alpha')), true);
    assert.equal(existsSync(outboxPath(home)), false);
  });
});

function collectTmpFiles(dir) {
  if (!existsSync(dir)) return [];
  const hits = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      hits.push(...collectTmpFiles(full));
    } else if (entry.name.endsWith('.tmp')) {
      hits.push(full);
    }
  }
  return hits;
}

test('saveRegistry, saveState, writePendingPin, and saveSupervisorSession persist round-trip without leftover .tmp files', async () => {
  await withTmpHome(async (home) => {
    const registry = {
      projects: [
        {
          slug: 'org__demo',
          owner: 'org',
          repo: 'demo',
          checkout: '/tmp/org-demo',
          addedAt: '2026-12-10T00:00:00.000Z',
          supervisor: 'alpha',
        },
      ],
      supervisors: [{ name: 'alpha', addedAt: '2026-12-10T00:00:00.000Z' }],
    };
    await saveRegistry(home, registry);
    assert.deepEqual(await loadRegistry(home), registry);

    const state = emptyState(2);
    state.lanes[0].issue = 1394;
    state.lanes[0].title = 'Atomic writes';
    state.lanes[0].stage = 'implement';
    await saveState(home, 'org__demo', state);
    assert.deepEqual(await loadState(home, 'org__demo', { lanes: 2 }), state);

    const pin = { sha: 'deadbeef', slug: 'org__demo', issue: 1394 };
    await writePendingPin(home, pin);
    assert.deepEqual(await readPendingPin(home), pin);
    await writePendingPin(home, null);
    assert.equal(await readPendingPin(home), null);
    assert.equal(readFileSync(pendingPinPath(home), 'utf8'), '{}\n');

    const session = {
      sessionId: 'sess-atomic-1',
      lastTurnAt: '2026-12-10T01:00:00.000Z',
      status: 'idle',
      createdAt: '2026-12-10T00:00:00.000Z',
      turnCount: 2,
    };
    await saveSupervisorSession(home, session, 'alpha');
    assert.deepEqual(await loadSupervisorSession(home, 'alpha'), session);

    assert.deepEqual(collectTmpFiles(dataRoot(home)), []);
  });
});

test('atomic registry, state, pending-pin, and supervisor-session writes clean up .tmp files on rename failure', async () => {
  await withTmpHome(async (home) => {
    const slug = 'org__demo';

    mkdirSync(registryPath(home), { recursive: true });
    await assert.rejects(() => saveRegistry(home, { projects: [] }));
    assert.deepEqual(collectTmpFiles(dataRoot(home)), []);

    mkdirSync(join(projectDir(home, slug), 'state.json'), { recursive: true });
    await assert.rejects(() => saveState(home, slug, emptyState()));
    assert.deepEqual(collectTmpFiles(projectDir(home, slug)), []);

    mkdirSync(pendingPinPath(home), { recursive: true });
    await assert.rejects(() => writePendingPin(home, { sha: 'abc123', slug, issue: 1 }));
    assert.deepEqual(collectTmpFiles(dataRoot(home)), []);

    mkdirSync(supervisorSessionPath(home, 'alpha'), { recursive: true });
    await assert.rejects(() =>
      saveSupervisorSession(
        home,
        {
          sessionId: 'sess-fail',
          lastTurnAt: null,
          status: 'idle',
          createdAt: '2026-12-10T00:00:00.000Z',
          turnCount: 0,
        },
        'alpha',
      ),
    );
    assert.deepEqual(collectTmpFiles(supervisorDir(home, 'alpha')), []);
  });
});
