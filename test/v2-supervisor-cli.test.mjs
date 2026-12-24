import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';

import { main } from '../runtime/cli.ts';
import { loadSupervisorBinding } from '../runtime/supervisor-control.ts';
import { openOutbox, outboxPath } from '../runtime/outbox.ts';
import {
  addProject,
  dataRoot,
  listSupervisors,
  loadState,
  loadSupervisorSession,
  saveState,
  saveSupervisorSession,
  supervisorConfigPath,
} from '../runtime/registry.ts';
import {
  readActiveSha,
  recordSupervisedStart,
  UPGRADE_RESTART_EXIT,
} from '../runtime/upgrade.ts';
import { openSupervisorInbox } from '../runtime/supervisor-inbox.ts';

function makeHome(t) {
  const base = mkdtempSync(join(tmpdir(), 'rt-sup-cli-'));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const home = join(base, 'home');
  mkdirSync(home, { recursive: true });
  return { base, home };
}

function makeRepo(base, name, remoteSlug) {
  const dir = join(base, name);
  mkdirSync(dir, { recursive: true });
  execFileSync('git', ['init', '-q'], { cwd: dir });
  execFileSync('git', ['remote', 'add', 'origin', `https://github.com/${remoteSlug}.git`], { cwd: dir });
  return dir;
}

function captureStreams() {
  let out = '';
  let err = '';
  return {
    stdout: { write: (chunk) => { out += String(chunk); return true; } },
    stderr: { write: (chunk) => { err += String(chunk); return true; } },
    get out() { return out; },
    get err() { return err; },
  };
}

function makeFakeAdapter(name, replyPrefix) {
  let turnSeq = 0;
  const prompts = [];
  return {
    name,
    prompts,
    async runSession(req) {
      turnSeq += 1;
      prompts.push(req.prompt);
      const text = `${replyPrefix} #${turnSeq}`;
      return {
        ok: true,
        exitCode: 0,
        stdout: text,
        stderr: '',
        text,
        sessionId: req.sessionId,
      };
    },
  };
}

test('supervisor add, list, bind, and unbind manage supervisors and 1:M project bindings', async (t) => {
  const { base, home } = makeHome(t);
  const worktree = makeRepo(base, 'repo-alpha', 'org/alpha-repo');
  const repoBeta = makeRepo(base, 'repo-beta', 'org/beta-repo');

  // Empty list
  {
    const io = captureStreams();
    assert.equal(await main(['supervisor', 'list'], { home, stdout: io.stdout, stderr: io.stderr }), 0);
    assert.equal(io.out, 'supervisors: none\n');
  }

  // Validation: missing supervisor name
  {
    const io = captureStreams();
    assert.equal(await main(['supervisor', 'add'], { home, stdout: io.stdout, stderr: io.stderr }), 2);
    assert.match(io.err, /supervisor name is required/);
  }

  // Add named supervisor with config flags
  {
    const io = captureStreams();
    const code = await main(
      [
        'supervisor',
        'add',
        'alpha',
        '--harness',
        'agy',
        '--model',
        'gemini-2.5-pro',
        '--effort',
        'high',
        '--worktree',
        worktree,
        '--webhook-url',
        'https://hooks.example.test/alpha',
        '--json',
      ],
      { home, cwd: base, stdout: io.stdout, stderr: io.stderr },
    );
    assert.equal(code, 0, io.err);
    const parsed = JSON.parse(io.out);
    assert.equal(parsed.name, 'alpha');
    assert.equal(parsed.config.harness, 'agy');
    assert.equal(parsed.config.model, 'gemini-2.5-pro');
    assert.equal(parsed.config.effort, 'high');
    assert.equal(parsed.config.worktree, worktree);
    assert.equal(parsed.config.webhookUrl, 'https://hooks.example.test/alpha');
  }

  const savedCfg = JSON.parse(readFileSync(supervisorConfigPath(home, 'alpha'), 'utf8'));
  assert.equal(savedCfg.webhookUrl, 'https://hooks.example.test/alpha');

  // Add second supervisor
  {
    const io = captureStreams();
    assert.equal(await main(['supervisor', 'add', 'beta'], { home, stdout: io.stdout, stderr: io.stderr }), 0);
    assert.equal(io.out, 'added supervisor beta\n');
  }

  // Register projects: one via `add --supervisor alpha`, one via default then `supervisor bind`
  {
    const io = captureStreams();
    assert.equal(
      await main(['add', worktree, '--supervisor', 'alpha'], { home, cwd: base, stdout: io.stdout, stderr: io.stderr }),
      0,
      io.err,
    );
    assert.match(io.out, /registered org\/alpha-repo/);
  }
  {
    const io = captureStreams();
    assert.equal(
      await main(['add', repoBeta, '--supervisor', 'missing'], { home, cwd: base, stdout: io.stdout, stderr: io.stderr }),
      1,
    );
    assert.match(io.err, /unknown supervisor: missing/);
  }
  {
    const io = captureStreams();
    assert.equal(await main(['add', repoBeta], { home, cwd: base, stdout: io.stdout, stderr: io.stderr }), 0, io.err);
  }

  // List shows alpha with org__alpha-repo, beta with none, and default with org__beta-repo
  {
    const io = captureStreams();
    assert.equal(await main(['supervisor', 'list', '--json'], { home, stdout: io.stdout, stderr: io.stderr }), 0);
    const rows = JSON.parse(io.out);
    assert.deepEqual(
      rows.map((r) => ({ name: r.name, projects: r.projects })),
      [
        { name: 'default', projects: ['org__beta-repo'] },
        { name: 'alpha', projects: ['org__alpha-repo'] },
        { name: 'beta', projects: [] },
      ],
    );
  }

  // Bind org/beta-repo to beta
  {
    const io = captureStreams();
    assert.equal(
      await main(['supervisor', 'bind', 'org/beta-repo', 'beta'], { home, stdout: io.stdout, stderr: io.stderr }),
      0,
      io.err,
    );
    assert.equal(io.out, 'bound org/beta-repo to supervisor beta\n');
  }

  // Strict 1:M: cannot bind directly to alpha without unbinding first
  {
    const io = captureStreams();
    assert.equal(
      await main(['supervisor', 'bind', 'org__beta-repo', 'alpha'], { home, stdout: io.stdout, stderr: io.stderr }),
      1,
    );
    assert.match(io.err, /already bound to supervisor "beta"/);
  }

  // Unbind org/beta-repo, then bind without [<supervisor>] defaults to default
  {
    const io = captureStreams();
    assert.equal(
      await main(['supervisor', 'unbind', 'org/beta-repo'], { home, stdout: io.stdout, stderr: io.stderr }),
      0,
      io.err,
    );
    assert.equal(io.out, 'unbound org/beta-repo\n');
  }
  {
    const io = captureStreams();
    assert.equal(
      await main(['supervisor', 'bind', 'org__beta-repo'], { home, stdout: io.stdout, stderr: io.stderr }),
      0,
      io.err,
    );
    assert.equal(io.out, 'bound org/beta-repo to supervisor default\n');
  }
});

test('chat --supervisor routes sessions, transcripts, and cycles per supervisor while preserving supervisor alias', async (t) => {
  const { base, home } = makeHome(t);
  const repoA = makeRepo(base, 'repo-a', 'org/repo-a');
  const repoB = makeRepo(base, 'repo-b', 'org/repo-b');
  await main(['supervisor', 'add', 'alpha'], { home, stdout: captureStreams().stdout, stderr: captureStreams().stderr });
  await addProject(home, { slug: 'org__repo-a', owner: 'org', repo: 'repo-a', checkout: repoA, supervisor: 'alpha' });
  await addProject(home, { slug: 'org__repo-b', owner: 'org', repo: 'repo-b', checkout: repoB });

  const alphaAdapter = makeFakeAdapter('agy', 'Alpha reply');
  const defaultAdapter = makeFakeAdapter('agy', 'Default reply');

  // Open named supervisor session
  {
    const io = captureStreams();
    const code = await main(['chat', '--supervisor', 'alpha'], {
      home,
      cwd: base,
      supervisorAdapter: alphaAdapter,
      stdout: io.stdout,
      stderr: io.stderr,
    });
    assert.equal(code, 0, io.err);
    assert.match(io.out, /supervisor session: .+ \(opened,/);
    assert.match(io.out, /org\/repo-a/);
    assert.doesNotMatch(io.out, /org\/repo-b/);
  }

  // Message named supervisor
  {
    const io = captureStreams();
    const code = await main(['chat', '--supervisor', 'alpha', '-m', 'Status of repo-a?'], {
      home,
      cwd: base,
      supervisorAdapter: alphaAdapter,
      stdout: io.stdout,
      stderr: io.stderr,
    });
    assert.equal(code, 0, io.err);
    assert.match(io.out, /Alpha reply #1/);
  }

  // Preserved `supervisor` chat alias operates on default supervisor without colliding with alpha
  {
    const io = captureStreams();
    const code = await main(['supervisor', '-m', 'Status of repo-b?'], {
      home,
      cwd: base,
      supervisorAdapter: defaultAdapter,
      stdout: io.stdout,
      stderr: io.stderr,
    });
    assert.equal(code, 0, io.err);
    assert.match(io.out, /Default reply #1/);
  }

  assert.equal((await loadSupervisorSession(home, 'alpha'))?.turnCount, 1);
  assert.equal((await loadSupervisorSession(home))?.turnCount, 1);

  // `supervisor --history` and `chat --supervisor alpha --history` are isolated
  {
    const io = captureStreams();
    assert.equal(await main(['chat', '--supervisor', 'alpha', '--history'], { home, stdout: io.stdout, stderr: io.stderr }), 0);
    assert.match(io.out, /Status of repo-a\?/);
    assert.doesNotMatch(io.out, /Status of repo-b\?/);
  }
  {
    const io = captureStreams();
    assert.equal(await main(['supervisor', '--history'], { home, stdout: io.stdout, stderr: io.stderr }), 0);
    assert.match(io.out, /Status of repo-b\?/);
    assert.doesNotMatch(io.out, /Status of repo-a\?/);
  }

  // `supervisor --status` (boolean) and `chat --supervisor alpha --status`
  {
    const io = captureStreams();
    assert.equal(await main(['supervisor', '--status'], { home, stdout: io.stdout, stderr: io.stderr }), 0, io.err);
    assert.match(io.out, /supervisor session: .+status=idle, turns=1/);
  }
  {
    const io = captureStreams();
    assert.equal(await main(['chat', '--supervisor', 'alpha', '--status'], { home, stdout: io.stdout, stderr: io.stderr }), 0, io.err);
    assert.match(io.out, /supervisor session: .+status=idle, turns=1/);
    assert.match(io.out, /org\/repo-a/);
  }

  // `supervisor --stop` and `supervisor --reset`
  {
    const io = captureStreams();
    assert.equal(
      await main(['supervisor', '--stop'], { home, supervisorAdapter: defaultAdapter, stdout: io.stdout, stderr: io.stderr }),
      0,
    );
    assert.match(io.out, /stopped/);
    assert.equal((await loadSupervisorSession(home))?.status, 'stopped');
    assert.equal((await loadSupervisorSession(home, 'alpha'))?.status, 'idle');
  }
  {
    const io = captureStreams();
    assert.equal(await main(['supervisor', '--reset'], { home, stdout: io.stdout, stderr: io.stderr }), 0);
    assert.equal(io.out, 'supervisor session reset\n');
    assert.equal(await loadSupervisorSession(home), null);
    assert.notEqual(await loadSupervisorSession(home, 'alpha'), null);
  }
});

test('inbox and outbox --supervisor route entries and webhooks per supervisor', async (t) => {
  const { home } = makeHome(t);
  let now = 1_700_000_000_000;

  await main(
    ['supervisor', 'add', 'alpha', '--webhook-url', 'https://hooks.example.test/alpha'],
    { home, stdout: captureStreams().stdout, stderr: captureStreams().stderr },
  );
  await main(
    ['supervisor', 'add', 'beta', '--webhook-url', 'https://hooks.example.test/beta'],
    { home, stdout: captureStreams().stdout, stderr: captureStreams().stderr },
  );

  // Inbox send + list isolation
  {
    const io = captureStreams();
    const code = await main(
      ['inbox', 'send', '--supervisor', 'alpha', '--text', 'ping alpha', '--channel', 'slack', '--external-id', 'm1'],
      { home, now: () => now, stdout: io.stdout, stderr: io.stderr },
    );
    assert.equal(code, 0, io.err);
    assert.match(io.out, /\(enqueued\).*ping alpha/);
  }
  {
    const io = captureStreams();
    const code = await main(['inbox', 'list', '--supervisor', 'alpha', '--json'], {
      home,
      now: () => now,
      stdout: io.stdout,
      stderr: io.stderr,
    });
    assert.equal(code, 0, io.err);
    const items = JSON.parse(io.out);
    assert.equal(items.length, 1);
    assert.equal(items[0].reason, 'ping alpha');
  }
  {
    const io = captureStreams();
    const code = await main(['inbox', 'list', '--supervisor', 'beta'], {
      home,
      now: () => now,
      stdout: io.stdout,
      stderr: io.stderr,
    });
    assert.equal(code, 0, io.err);
    assert.equal(io.out, 'inbox: empty\n');
  }
  assert.equal(openSupervisorInbox(home, { supervisor: 'alpha' }).pending().length, 1);
  assert.equal(openSupervisorInbox(home).pending().length, 0);

  // Outbox list + flush isolation
  openOutbox(outboxPath(home, 'alpha'), { now: () => now, supervisor: 'alpha' }).enqueue({
    id: 'out-alpha-1',
    kind: 'reply',
    channel: 'slack',
    payload: { text: 'hello from alpha' },
  });
  openOutbox(outboxPath(home, 'beta'), { now: () => now, supervisor: 'beta' }).enqueue({
    id: 'out-beta-1',
    kind: 'reply',
    channel: 'slack',
    payload: { text: 'hello from beta' },
  });

  {
    const io = captureStreams();
    const code = await main(['outbox', 'list', '--supervisor', 'alpha', '--status', 'pending', '--json'], {
      home,
      stdout: io.stdout,
      stderr: io.stderr,
    });
    assert.equal(code, 0, io.err);
    const entries = JSON.parse(io.out);
    assert.deepEqual(entries.map((e) => e.id), ['out-alpha-1']);
  }

  const deliveredUrls = [];
  const fakeFetch = async (url) => {
    deliveredUrls.push(String(url));
    return { ok: true, status: 200, text: async () => 'ok' };
  };

  {
    const io = captureStreams();
    const code = await main(['outbox', 'flush', '--supervisor', 'alpha'], {
      home,
      env: {},
      fetch: fakeFetch,
      now: () => now,
      stdout: io.stdout,
      stderr: io.stderr,
    });
    assert.equal(code, 0, io.err);
    assert.match(io.out, /delivered=1/);
  }
  assert.deepEqual(deliveredUrls, ['https://hooks.example.test/alpha']);
  assert.equal(openOutbox(outboxPath(home, 'beta'), { supervisor: 'beta' }).pending().length, 1);
});

test('status groups projects by supervisor and supports --supervisor filtering', async (t) => {
  const { base, home } = makeHome(t);
  const repoA = makeRepo(base, 'repo-a', 'org/repo-a');
  const repoB = makeRepo(base, 'repo-b', 'org/repo-b');

  await main(['supervisor', 'add', 'alpha'], { home, stdout: captureStreams().stdout, stderr: captureStreams().stderr });
  await addProject(home, { slug: 'org__repo-a', owner: 'org', repo: 'repo-a', checkout: repoA, supervisor: 'alpha' });
  await addProject(home, { slug: 'org__repo-b', owner: 'org', repo: 'repo-b', checkout: repoB });

  const stateA = await loadState(home, 'org__repo-a');
  stateA.lanes[0].issue = 11;
  stateA.lanes[0].title = 'Alpha task';
  await saveState(home, 'org__repo-a', stateA);

  const stateB = await loadState(home, 'org__repo-b');
  stateB.lanes[0].issue = 22;
  stateB.lanes[0].title = 'Default task';
  await saveState(home, 'org__repo-b', stateB);

  await saveSupervisorSession(home, {
    sessionId: 'sess-alpha',
    lastTurnAt: null,
    status: 'idle',
    createdAt: '2026-12-10T00:00:00.000Z',
    turnCount: 2,
  }, 'alpha');
  await saveSupervisorSession(home, {
    sessionId: 'sess-default',
    lastTurnAt: null,
    status: 'idle',
    createdAt: '2026-12-10T00:00:00.000Z',
    turnCount: 5,
  });

  // Grouped status
  {
    const io = captureStreams();
    assert.equal(await main(['status'], { home, stdout: io.stdout, stderr: io.stderr }), 0, io.err);
    assert.match(io.out, /^supervisor: alpha$/m);
    assert.match(io.out, /^org\/repo-a$/m);
    assert.match(io.out, /#11\s+Alpha task/);
    assert.match(io.out, /^supervisor\s+idle\s+sess-alpha\s+turns=2$/m);
    assert.match(io.out, /^supervisor: default$/m);
    assert.match(io.out, /^org\/repo-b$/m);
    assert.match(io.out, /#22\s+Default task/);
    assert.match(io.out, /^supervisor\s+idle\s+sess-default\s+turns=5$/m);
  }

  // Filtered status --supervisor alpha
  {
    const io = captureStreams();
    assert.equal(await main(['status', '--supervisor', 'alpha'], { home, stdout: io.stdout, stderr: io.stderr }), 0, io.err);
    assert.match(io.out, /org\/repo-a/);
    assert.match(io.out, /sess-alpha/);
    assert.doesNotMatch(io.out, /org\/repo-b/);
    assert.doesNotMatch(io.out, /sess-default/);
  }
});

test('loadSupervisorBinding reports solosteward paths when supervisor harness is unconfigured', async (t) => {
  const { home } = makeHome(t);
  await assert.rejects(
    () => loadSupervisorBinding(home),
    (err) => {
      assert.ok(err instanceof Error);
      assert.match(err.message, /~\/\.solosteward\/supervisor\.json/);
      assert.match(err.message, /solosteward supervise will not claim lanes on its own\./);
      assert.doesNotMatch(err.message, /roundtable/);
      return true;
    },
  );
});

test('supervise rejects blank --releases and resolves relative --releases against cwd', async (t) => {
  const { base, home } = makeHome(t);

  for (const raw of ['', '   ']) {
    const io = captureStreams();
    const code = await main(['supervise', '--releases', raw], {
      home,
      cwd: base,
      stdout: io.stdout,
      stderr: io.stderr,
    });
    assert.equal(code, 2, `expected exit 2 for --releases=${JSON.stringify(raw)}`);
    assert.match(io.err, /--releases must not be empty/);
  }

  // Relative --releases should resolve against ctx.cwd, not process.cwd()
  const relDirName = 'custom-releases';
  const relRoot = join(base, relDirName);
  const oldSha = 'a'.repeat(40);
  const newSha = 'b'.repeat(40);
  mkdirSync(join(relRoot, oldSha), { recursive: true });
  mkdirSync(join(relRoot, newSha), { recursive: true });
  writeFileSync(join(relRoot, 'previous'), `${oldSha}\n`);
  writeFileSync(join(relRoot, 'active'), `${newSha}\n`);

  const startsAt = join(dataRoot(home), 'supervisor-starts');
  const now = Date.now();
  for (let i = 0; i < 6; i += 1) {
    await recordSupervisedStart(startsAt, now);
  }

  const io = captureStreams();
  const code = await main(['supervise', '--releases', relDirName], {
    home,
    cwd: base,
    env: { SOLOSTEWARD_SUPERVISOR: 'launchd' },
    entryPath: '',
    stdout: io.stdout,
    stderr: io.stderr,
  });
  assert.equal(code, UPGRADE_RESTART_EXIT, io.err);
  assert.equal(await readActiveSha(relRoot), oldSha);
});

test('supervisor add rejects blank or whitespace config flags without creating the supervisor', async (t) => {
  const { base, home } = makeHome(t);
  const flags = ['--harness', '--model', '--effort', '--worktree', '--webhook-url'];

  for (const flag of flags) {
    for (const raw of ['', '   ']) {
      const name = `sup-${flag.slice(2)}-${raw.length}`;
      const io = captureStreams();
      const code = await main(['supervisor', 'add', name, flag, raw], {
        home,
        cwd: base,
        stdout: io.stdout,
        stderr: io.stderr,
      });
      assert.equal(code, 2, `expected exit 2 for ${flag}=${JSON.stringify(raw)}`);
      assert.match(io.err, new RegExp(`${flag} must not be empty`));
    }
  }

  assert.deepEqual(await listSupervisors(home), []);
});

test('supervisor bind validates positional supervisor name and rejects conflicting --supervisor', async (t) => {
  const { base, home } = makeHome(t);
  const repo = makeRepo(base, 'repo-bind', 'org/repo-bind');

  assert.equal(await main(['supervisor', 'add', 'alpha'], { home, stdout: captureStreams().stdout, stderr: captureStreams().stderr }), 0);
  assert.equal(await main(['supervisor', 'add', 'beta'], { home, stdout: captureStreams().stdout, stderr: captureStreams().stderr }), 0);
  assert.equal(await main(['add', repo], { home, cwd: base, stdout: captureStreams().stdout, stderr: captureStreams().stderr }), 0);

  // Blank/whitespace positional supervisor must not fall back to default
  for (const raw of ['', '   ']) {
    const io = captureStreams();
    const code = await main(['supervisor', 'bind', 'org/repo-bind', raw], {
      home,
      cwd: base,
      stdout: io.stdout,
      stderr: io.stderr,
    });
    assert.equal(code, 2, `expected exit 2 for positional=${JSON.stringify(raw)}`);
    assert.match(io.err, /supervisor name must not be empty/);
  }

  // Unsafe positional supervisor name
  for (const bad of ['../escape', 'bad/name', 'bad name']) {
    const io = captureStreams();
    const code = await main(['supervisor', 'bind', 'org/repo-bind', bad], {
      home,
      cwd: base,
      stdout: io.stdout,
      stderr: io.stderr,
    });
    assert.equal(code, 2, `expected exit 2 for positional=${JSON.stringify(bad)}`);
    assert.match(io.err, /supervisor/);
  }

  // Conflicting positional and --supervisor
  {
    const io = captureStreams();
    const code = await main(['supervisor', 'bind', 'org/repo-bind', 'alpha', '--supervisor', 'beta'], {
      home,
      cwd: base,
      stdout: io.stdout,
      stderr: io.stderr,
    });
    assert.equal(code, 2);
    assert.match(io.err, /conflicting supervisor targets "alpha" and "beta"/);
  }

  // Matching positional and --supervisor succeeds
  {
    const io = captureStreams();
    const code = await main(['supervisor', 'bind', 'org/repo-bind', 'alpha', '--supervisor', 'alpha'], {
      home,
      cwd: base,
      stdout: io.stdout,
      stderr: io.stderr,
    });
    assert.equal(code, 0, io.err);
    assert.equal(io.out, 'bound org/repo-bind to supervisor alpha\n');
  }
});

function gitInit(dir) {
  execFileSync('git', ['init', '-q'], { cwd: dir });
}

function runStatusWithDataHome(displayHome, dataHome, cwd) {
  const cliUrl = pathToFileURL(join(import.meta.dirname, '../runtime/cli.ts')).href;
  const code = `
    import { main } from ${JSON.stringify(cliUrl)};
    const status = await main(['status'], {
      home: process.env.SS_TEST_HOME,
      cwd: process.env.SS_TEST_CWD,
      stdout: process.stdout,
      stderr: process.stderr,
    });
    process.exit(status ?? 1);
  `;
  return spawnSync(process.execPath, ['--input-type=module', '-e', code], {
    encoding: 'utf8',
    cwd,
    env: {
      ...process.env,
      SOLOSTEWARD_HOME: dataHome,
      ROUNDTABLE_HOME: '',
      SS_TEST_HOME: displayHome,
      SS_TEST_CWD: cwd,
    },
  });
}

test('install rejects blank --repo/--releases and resolves relative --releases against cwd', async (t) => {
  const { base } = makeHome(t);
  const repo = join(base, 'repo');
  mkdirSync(repo, { recursive: true });
  gitInit(repo);
  writeFileSync(join(repo, 'marker.txt'), 'v1\n');
  execFileSync('git', ['-c', 'user.email=t@example.invalid', '-c', 'user.name=t', 'add', 'marker.txt'], { cwd: repo });
  execFileSync('git', ['-c', 'user.email=t@example.invalid', '-c', 'user.name=t', 'commit', '-q', '-m', 'add marker'], { cwd: repo });
  const sha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repo, encoding: 'utf8' }).trim();

  for (const raw of ['', '   ']) {
    const io = captureStreams();
    const code = await main(['install', '--sha', sha, '--repo', raw], {
      cwd: repo,
      stdout: io.stdout,
      stderr: io.stderr,
    });
    assert.equal(code, 2, `expected exit 2 for --repo=${JSON.stringify(raw)}`);
    assert.match(io.err, /solosteward install: --repo must not be empty/);
  }

  for (const raw of ['', '   ']) {
    const io = captureStreams();
    const code = await main(['install', '--sha', sha, '--repo', repo, '--releases', raw], {
      cwd: base,
      stdout: io.stdout,
      stderr: io.stderr,
    });
    assert.equal(code, 2, `expected exit 2 for --releases=${JSON.stringify(raw)}`);
    assert.match(io.err, /solosteward install: --releases must not be empty/);
  }

  const io = captureStreams();
  const code = await main(['install', '--sha', sha, '--repo', '  repo  ', '--releases', '  rel-dir  '], {
    cwd: base,
    stdout: io.stdout,
    stderr: io.stderr,
  });
  assert.equal(code, 0, io.err);
  assert.match(io.out, new RegExp(`active pin ${sha}`));
  assert.equal(await readActiveSha(join(base, 'rel-dir')), sha);
  assert.equal(existsSync(join(process.cwd(), 'rel-dir')), false);
});

test('add rejects whitespace-only positional target with exit code 2', async (t) => {
  const { base, home } = makeHome(t);
  const repo = makeRepo(base, 'repo-add', 'org/repo-add');
  const io = captureStreams();
  const code = await main(['add', '   '], {
    home,
    cwd: repo,
    stdout: io.stdout,
    stderr: io.stderr,
  });
  assert.equal(code, 2);
  assert.match(io.err, /solosteward add: repository path or owner\/repo is required/);
  assert.equal(io.out, '');
});

test('init and status do not corrupt output when home is empty or root', async (t) => {
  const { base, home } = makeHome(t);
  const repo = makeRepo(base, 'repo-home', 'org/repo-home');
  await addProject(home, { slug: 'org__repo-home', owner: 'org', repo: 'repo-home', checkout: repo });
  const dataHome = dataRoot(home);

  {
    const workspace = join(base, 'ws-normal');
    mkdirSync(workspace);
    gitInit(workspace);
    const io = captureStreams();
    const code = await main(['init', '--workspace', workspace], {
      home: base,
      cwd: workspace,
      stdout: io.stdout,
      stderr: io.stderr,
    });
    assert.equal(code, 0, io.err);
    const settingsPath = join(workspace, '.roundtable', 'settings.json');
    assert.equal(io.out, `wrote ${settingsPath.replaceAll(base, '~')}\n`);
    assert.match(io.out, /^wrote ~\//);
  }

  for (const badHome of ['', '/']) {
    const label = badHome === '' ? 'empty' : 'root';
    const workspace = join(base, `ws-${label}`);
    mkdirSync(workspace);
    gitInit(workspace);
    const io = captureStreams();
    const code = await main(['init', '--workspace', workspace], {
      home: badHome,
      cwd: workspace,
      stdout: io.stdout,
      stderr: io.stderr,
    });
    assert.equal(code, 0, io.err);
    const settingsPath = join(workspace, '.roundtable', 'settings.json');
    assert.equal(io.out, `wrote ${settingsPath}\n`, `init output corrupted for home=${JSON.stringify(badHome)}`);
    assert.doesNotMatch(io.out, /~/);

    const status = runStatusWithDataHome(badHome, dataHome, base);
    assert.equal(status.status, 0, status.stderr);
    assert.match(status.stdout, /org\/repo-home/);
    assert.doesNotMatch(status.stdout, /org~repo-home/);
    assert.doesNotMatch(status.stdout, /o~r~g/);
  }
});
