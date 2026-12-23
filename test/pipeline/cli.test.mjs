import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, rmSync, writeFileSync } from 'node:fs';
import { execFileSync, spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

import {
  CONFIG_REFUSAL,
  runLoop,
} from '../../runtime/pipeline.ts';
import {
  collapseHomebrewNodePath,
  DEFAULT_SETTINGS,
  loadUnitTemplate,
  main,
  productionUsageSpawn,
  refusedMarkerPath,
  renderLaunchdPlist,
  renderSystemdUnit,
} from '../../runtime/cli.ts';
import {
  defaultProjectConfig,
  writeProjectConfig,
} from '../../runtime/project-config.ts';
import {
  CURRENT_LINK,
  PACKAGE_BIN,
  readActiveSha,
  readPreviousSha,
} from '../../runtime/upgrade.ts';

const repoRoot = fileURLToPath(new URL('../..', import.meta.url));
const BIN = join(repoRoot, 'bin/solosteward.ts');

const VALID_SETTINGS = {
  ...DEFAULT_SETTINGS,
  e2e: { command: 'node scripts/run-tests.mjs', timeoutMs: 600000, checkName: 'e2e' },
  merge: { ...DEFAULT_SETTINGS.merge, requiredChecks: ['check'] },
};

function gitInit(dir) {
  execFileSync('git', ['init', '-q'], { cwd: dir });
  execFileSync('git', ['-c', 'user.email=t@example.invalid', '-c', 'user.name=t', 'commit', '-q', '--allow-empty', '-m', 'init'], { cwd: dir });
}

function installGrok() {
  const bin = mkdtempSync(join(tmpdir(), 'rt-cli-grok-'));
  const grok = join(bin, 'grok');
  writeFileSync(grok, '#!/bin/sh\nexit 0\n');
  chmodSync(grok, 0o755);
  return bin;
}

function pinLayout(t) {
  const workspace = mkdtempSync(join(tmpdir(), 'rt-cli-ws-'));
  const install = mkdtempSync(join(tmpdir(), 'rt-cli-pin-'));
  gitInit(workspace);
  mkdirSync(join(install, 'bin'), { recursive: true });
  const entryPath = join(install, 'bin', 'roundtable');
  writeFileSync(entryPath, '#!/usr/bin/env node\n');
  const grokBin = installGrok();
  mkdirSync(join(workspace, '.roundtable', 'state'), { recursive: true });
  writeFileSync(join(workspace, '.roundtable', 'settings.json'), JSON.stringify(VALID_SETTINGS));
  t.after(() => {
    rmSync(workspace, { recursive: true, force: true });
    rmSync(install, { recursive: true, force: true });
    rmSync(grokBin, { recursive: true, force: true });
  });
  return { workspace, entryPath, pathEntries: [grokBin] };
}

test('the v2 bin and cli do not import runtime/lib/cli.mjs', () => {
  const source = readFileSync(BIN, 'utf8');
  assert.doesNotMatch(source, /cli\.mjs/);
  const cliSource = readFileSync(join(repoRoot, 'runtime/cli.ts'), 'utf8');
  assert.doesNotMatch(cliSource, /import\s*\(\s*['"]\.\/lib\/cli\.mjs['"]\s*\)/);
});

test('unknown command prints v2 usage and exits non-zero without legacy fallback', async () => {
  const err = [];
  const code = await main(['unknown-legacy-command'], {
    stderr: { write: (text) => err.push(text) },
  });
  assert.equal(code, 2);
  const output = err.join('');
  assert.match(output, /solosteward: unknown command: unknown-legacy-command/);
  assert.match(output, /usage: solosteward <command>/);
});

test('rendered systemd unit uses on-failure restart, hourly burst of five, and skips exit 78', async () => {
  const template = await loadUnitTemplate();
  const unit = renderSystemdUnit({ workspace: '/ws', entry: '/pin/bin/solosteward' }, template);
  assert.match(unit, /^Restart=on-failure$/m);
  assert.match(unit, /^StartLimitIntervalSec=3600$/m);
  assert.match(unit, /^StartLimitBurst=5$/m);
  assert.match(unit, /^RestartPreventExitStatus=78$/m);
});

test('launchd plist starts with node, sets PATH, logs, supervisor env, and keep-alive', () => {
  const nodePath = process.execPath;
  const expectedNodePath = collapseHomebrewNodePath(nodePath);
  const releases = '/opt/pins';
  const workspace = '/ws';
  const plist = renderLaunchdPlist({ workspace, releasesRoot: releases, nodePath });
  const entry = `${releases}/current/${PACKAGE_BIN}`;
  const argsBlock = plist.split('<key>ProgramArguments</key>')[1].split('</array>')[0];
  assert.ok(argsBlock.includes(`<string>${expectedNodePath}</string>`));
  assert.ok(argsBlock.includes(`<string>${entry}</string>`));
  assert.match(plist, /<key>Label<\/key>\s*<string>io\.solosteward\.drainer<\/string>/);
  assert.match(plist, /<key>PATH<\/key>\s*<string>[^<]+\/usr\/bin:\/bin:\/usr\/sbin:\/sbin<\/string>/);
  assert.match(plist, /<key>StandardOutPath<\/key>\s*<string>\/ws\/\.solosteward\/state\/solosteward\.out\.log<\/string>/);
  assert.match(plist, /<key>StandardErrorPath<\/key>\s*<string>\/ws\/\.solosteward\/state\/solosteward\.err\.log<\/string>/);
  assert.match(plist, /<key>KeepAlive<\/key>/);
  assert.match(plist, /<key>SuccessfulExit<\/key>\s*<false\/>/);
  assert.match(plist, /<key>ThrottleInterval<\/key>\s*<integer>720<\/integer>/);
  assert.match(plist, /<key>SOLOSTEWARD_SUPERVISOR<\/key>\s*<string>launchd<\/string>/);
});

test('launchd supervisor turns config refusal into exit 78 and a refused marker', async (t) => {
  const layout = pinLayout(t);
  writeFileSync(
    join(layout.workspace, '.roundtable', 'settings.json'),
    JSON.stringify({ ...VALID_SETTINGS, e2e: { command: '', timeoutMs: 600000, checkName: 'e2e' } }),
  );
  const code = await main(['doctor', '--workspace', layout.workspace], {
    entryPath: layout.entryPath,
    env: {
      ...process.env,
      SOLOSTEWARD_SUPERVISOR: 'launchd',
      PATH: `${layout.pathEntries.join(':')}:${process.env.PATH}`,
    },
    stderr: { write: () => {} },
  });
  assert.equal(code, CONFIG_REFUSAL);
  const marker = readFileSync(refusedMarkerPath(layout.workspace), 'utf8');
  assert.match(marker, /empty end-to-end command/);
});

test('install extracts a pin, updates active previous and current, and repeat is a no-op', async (t) => {
  const repo = mkdtempSync(join(tmpdir(), 'rt-install-repo-'));
  const releases = mkdtempSync(join(tmpdir(), 'rt-install-rel-'));
  gitInit(repo);
  writeFileSync(join(repo, 'marker.txt'), 'v1\n');
  execFileSync('git', ['-c', 'user.email=t@example.invalid', '-c', 'user.name=t', 'add', 'marker.txt'], { cwd: repo });
  execFileSync('git', ['-c', 'user.email=t@example.invalid', '-c', 'user.name=t', 'commit', '-q', '-m', 'add marker'], { cwd: repo });
  const sha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repo, encoding: 'utf8' }).trim();
  writeFileSync(join(repo, 'marker.txt'), 'v2\n');
  execFileSync('git', ['-c', 'user.email=t@example.invalid', '-c', 'user.name=t', 'add', 'marker.txt'], { cwd: repo });
  execFileSync('git', ['-c', 'user.email=t@example.invalid', '-c', 'user.name=t', 'commit', '-q', '-m', 'v2'], { cwd: repo });
  const sha2 = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repo, encoding: 'utf8' }).trim();
  t.after(() => {
    rmSync(repo, { recursive: true, force: true });
    rmSync(releases, { recursive: true, force: true });
  });
  const stdout = { write: () => {} };
  assert.equal(await main(['install', '--sha', sha, '--repo', repo, '--releases', releases], { stdout }), 0);
  assert.equal(readFileSync(join(releases, sha, 'marker.txt'), 'utf8'), 'v1\n');
  assert.equal(await readActiveSha(releases), sha);
  assert.equal(readlinkSync(join(releases, CURRENT_LINK)), sha);
  assert.equal(await main(['install', '--sha', sha2, '--repo', repo, '--releases', releases], { stdout }), 0);
  assert.equal(await readActiveSha(releases), sha2);
  assert.equal(await readPreviousSha(releases), sha);
  assert.equal(readlinkSync(join(releases, CURRENT_LINK)), sha2);
  assert.equal(await main(['install', '--sha', sha2, '--repo', repo, '--releases', releases], { stdout }), 0);
});

test('install without --releases defaults to global share releases dir and not dirname(repo)/releases', async (t) => {
  const base = mkdtempSync(join(tmpdir(), 'rt-install-default-'));
  const repo = join(base, 'repo');
  const home = mkdtempSync(join(tmpdir(), 'rt-install-home-'));
  const xdg = mkdtempSync(join(tmpdir(), 'rt-install-xdg-'));
  mkdirSync(repo, { recursive: true });
  gitInit(repo);
  writeFileSync(join(repo, 'marker.txt'), 'v1\n');
  execFileSync('git', ['-c', 'user.email=t@example.invalid', '-c', 'user.name=t', 'add', 'marker.txt'], { cwd: repo });
  execFileSync('git', ['-c', 'user.email=t@example.invalid', '-c', 'user.name=t', 'commit', '-q', '-m', 'add marker'], { cwd: repo });
  const sha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repo, encoding: 'utf8' }).trim();
  t.after(() => {
    rmSync(base, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
    rmSync(xdg, { recursive: true, force: true });
  });
  const stdout = { write: () => {} };
  assert.equal(await main(['install', '--sha', sha, '--repo', repo], { home, env: { ...process.env, XDG_DATA_HOME: '' }, stdout }), 0);
  const defaultRoot = join(home, '.local', 'share', 'solosteward', 'releases');
  assert.equal(await readActiveSha(defaultRoot), sha);
  assert.equal(existsSync(join(base, 'releases')), false);

  assert.equal(await main(['install', '--sha', sha, '--repo', repo], { home, env: { ...process.env, XDG_DATA_HOME: xdg }, stdout }), 0);
  const xdgRoot = join(xdg, 'solosteward', 'releases');
  assert.equal(await readActiveSha(xdgRoot), sha);
});

test('launchd-plist uses global default releases root unless --releases overrides it', async (t) => {
  const base = mkdtempSync(join(tmpdir(), 'rt-plist-default-'));
  const ws = join(base, 'repo');
  const home = mkdtempSync(join(tmpdir(), 'rt-plist-home-'));
  const customReleases = join(base, 'custom-releases');
  mkdirSync(ws, { recursive: true });
  gitInit(ws);
  t.after(() => {
    rmSync(base, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
  });

  let out = '';
  const stdout = { write: (s) => { out += s; } };
  assert.equal(await main(['launchd-plist', '--workspace', ws], { home, env: { ...process.env, XDG_DATA_HOME: '' }, stdout }), 0);
  assert.ok(out.includes(join(home, '.local', 'share', 'solosteward', 'releases', CURRENT_LINK, PACKAGE_BIN)));
  assert.equal(out.includes(join(base, 'releases')), false);

  out = '';
  assert.equal(await main(['launchd-plist', '--workspace', ws, '--releases', customReleases], { home, env: { ...process.env, XDG_DATA_HOME: '' }, stdout }), 0);
  assert.ok(out.includes(join(customReleases, CURRENT_LINK, PACKAGE_BIN)));

  out = '';
  assert.equal(await main(['launchd-plist', '--global', '--log-dir', join(home, 'logs')], { home, env: { ...process.env, XDG_DATA_HOME: '' }, stdout }), 0);
  assert.ok(out.includes(join(home, '.local', 'share', 'solosteward', 'releases', CURRENT_LINK, PACKAGE_BIN)));
});

test('init flags seed e2e command and required checks', async (t) => {
  const workspace = mkdtempSync(join(tmpdir(), 'rt-cli-init-flags-'));
  gitInit(workspace);
  t.after(() => rmSync(workspace, { recursive: true, force: true }));
  const code = await main([
    'init',
    '--workspace', workspace,
    '--e2e-command', 'node scripts/run-tests.mjs',
    '--required-check', 'ci',
    '--required-check', 'e2e',
  ], { stdout: { write: () => {} } });
  assert.equal(code, 0);
  const settings = JSON.parse(readFileSync(join(workspace, '.roundtable', 'settings.json'), 'utf8'));
  assert.equal(settings.e2e.command, 'node scripts/run-tests.mjs');
  assert.deepEqual(settings.merge.requiredChecks, ['ci', 'e2e']);
});

test('launchd run records a start even when context build throws', async (t) => {
  const layout = pinLayout(t);
  const code = await main(['run', '--workspace', layout.workspace], {
    entryPath: layout.entryPath,
    env: {
      ...process.env,
      SOLOSTEWARD_SUPERVISOR: 'launchd',
      PATH: `${layout.pathEntries.join(':')}:${process.env.PATH}`,
    },
    resolveProductionClients: async () => {
      throw new Error('context build failed');
    },
    stderr: { write: () => {} },
  });
  assert.equal(code, 1);
  const starts = readFileSync(join(layout.workspace, '.roundtable', 'state', 'starts.jsonl'), 'utf8')
    .trim()
    .split('\n');
  assert.equal(starts.length, 1);
});

test('launchd run refusal exits non-zero and still records a supervised start', async (t) => {
  const layout = pinLayout(t);
  writeFileSync(
    join(layout.workspace, '.roundtable', 'settings.json'),
    JSON.stringify({ ...VALID_SETTINGS, e2e: { command: '', timeoutMs: 600000, checkName: 'e2e' } }),
  );
  const code = await main(['run', '--workspace', layout.workspace], {
    entryPath: layout.entryPath,
    env: {
      ...process.env,
      SOLOSTEWARD_SUPERVISOR: 'launchd',
      PATH: `${layout.pathEntries.join(':')}:${process.env.PATH}`,
    },
    stderr: { write: () => {} },
  });
  assert.equal(code, CONFIG_REFUSAL);
  assert.ok(existsSync(join(layout.workspace, '.roundtable', 'state', 'starts.jsonl')));
});

test('doctor success removes a prior launchd refused marker', async (t) => {
  const layout = pinLayout(t);
  writeFileSync(refusedMarkerPath(layout.workspace), 'stale refusal\n');
  const stubClients = async () => ({
    forge: { listOpenIssues: async () => [], getIssue: async () => null, addComment: async () => {}, findPullRequestForBranch: async () => null, createPullRequest: async () => ({ number: 1 }) },
    git: { ensureWorktree: async () => '/wt', pushBranch: async () => {}, checkoutHead: async () => {} },
  });
  const code = await main(['doctor', '--workspace', layout.workspace], {
    entryPath: layout.entryPath,
    env: { ...process.env, PATH: `${layout.pathEntries.join(':')}:${process.env.PATH}` },
    resolveProductionClients: stubClients,
    stdout: { write: () => {} },
    stderr: { write: () => {} },
  });
  assert.equal(code, 0);
  assert.equal(existsSync(refusedMarkerPath(layout.workspace)), false);
});

test('init writes settings.json and an empty state directory', async (t) => {
  const workspace = mkdtempSync(join(tmpdir(), 'rt-cli-init-'));
  gitInit(workspace);
  t.after(() => rmSync(workspace, { recursive: true, force: true }));
  const stdout = { write: (text) => { logs.push(text); } };
  const logs = [];
  const code = await main(['init', '--workspace', workspace], { stdout });
  assert.equal(code, 0);
  const settings = JSON.parse(readFileSync(join(workspace, '.roundtable', 'settings.json'), 'utf8'));
  assert.equal(settings.version, 1);
  assert.equal(settings.limits.maxTurns, 60);
  assert.ok(existsSync(join(workspace, '.roundtable', 'state')));
});

test('doctor no longer refuses for missing production client modules', async (t) => {
  const layout = pinLayout(t);
  const stderr = { write: (text) => { lines.push(text); } };
  const lines = [];
  const stubClients = async () => ({
    forge: { listOpenIssues: async () => [], getIssue: async () => null, addComment: async () => {}, findPullRequestForBranch: async () => null, createPullRequest: async () => ({ number: 1 }) },
    git: { ensureWorktree: async () => '/wt', pushBranch: async () => {}, checkoutHead: async () => {} },
  });
  const code = await main(['doctor', '--workspace', layout.workspace], {
    entryPath: layout.entryPath,
    env: { ...process.env, PATH: `${layout.pathEntries.join(':')}:${process.env.PATH}` },
    resolveProductionClients: stubClients,
    stderr,
  });
  assert.equal(code, 0);
  assert.doesNotMatch(lines.join(''), /missing v2 (forge|git) client/);
});

test('production usage spawn passes the project root as cwd', () => {
  const calls = [];
  const base = (command, args, options) => {
    calls.push({ command, args, options });
    return { on: () => {}, kill() {}, stdout: { on: () => {} } };
  };
  const wrapped = productionUsageSpawn('/project/root', base);
  wrapped('grok', ['usage', '--json'], {});
  assert.equal(calls.length, 1);
  assert.equal(calls[0].options.cwd, '/project/root');
  assert.deepEqual(calls[0].args, ['usage', '--json']);
});

test('run does not start the host scheduler or legacy rtd entry', async (t) => {
  const layout = pinLayout(t);
  const spawns = [];
  const forge = { listOpenIssues: async () => [], getIssue: async () => null, addComment: async () => {}, findPullRequestForBranch: async () => null, createPullRequest: async () => ({ number: 1 }) };
  const git = { ensureWorktree: async () => '/wt', pushBranch: async () => {}, checkoutHead: async () => {} };
  const spawnFn = (command, args, options) => {
    spawns.push({ command, args, options });
    if (command === 'grok' && args[0] === 'usage') {
      return {
        on(event, fn) {
          if (event === 'close') fn(0, null);
        },
        stdout: { on(event, fn) { if (event === 'data') fn(Buffer.from(JSON.stringify({ plan: { weeklyLimit: { percent: 1 } } }))); } },
        kill() {},
      };
    }
    throw new Error(`unexpected spawn ${command}`);
  };
  const code = await main(['run', '--workspace', layout.workspace], {
    entryPath: layout.entryPath,
    env: { ...process.env, PATH: `${layout.pathEntries.join(':')}:${process.env.PATH}` },
    runOnce: true,
    forge,
    git,
    spawnFn,
    runLoop,
  });
  assert.equal(code, 0);
  for (const call of spawns) {
    const text = [call.command, ...call.args].join(' ');
    assert.doesNotMatch(text, /rt-sched\.py|rt-work\.sh|rtd\.mjs|cli\.mjs/);
  }
  assert.ok(spawns.some((c) => c.command === 'grok' && c.args[0] === 'usage'));
  assert.equal(spawns.find((c) => c.command === 'grok' && c.args[0] === 'usage').options.cwd, layout.workspace);
});

test('status prints version, last journal record, and counters without spawning roles', async (t) => {
  const layout = pinLayout(t);
  const { openInbox } = await import('../../runtime/inbox.ts');
  const inbox = openInbox(layout.workspace);
  inbox.append({ id: 'poll:1', kind: 'poll', body: {} });
  const stdout = { write: (text) => { lines.push(text); } };
  const lines = [];
  const code = await main(['status', '--workspace', layout.workspace], {
    entryPath: layout.entryPath,
    stdout,
  });
  assert.equal(code, 0);
  const out = lines.join('');
  assert.match(out, /^version: /m);
  assert.match(out, /^lastJournal: poll poll:1/m);
  assert.match(out, /merges per day:/);
  assert.match(out, /first-pass rate:/);
});

test('node runs the package bin and prints v2 usage', () => {
  const r = spawnSync(process.execPath, [BIN], { encoding: 'utf8' });
  assert.equal(r.status, 2);
  assert.match(r.stderr, /usage: solosteward/);
  assert.match(r.stderr, /\binit\b/);
  assert.match(r.stderr, /\bdoctor\b/);
  assert.match(r.stderr, /\brun\b/);
  assert.match(r.stderr, /\bstatus\b/);
  assert.match(r.stderr, /\bchat\b/);
});

test('chat opens, messages, resumes, stops, and resets the persistent supervisor session', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'rt-cli-chat-home-'));
  const workspace = mkdtempSync(join(tmpdir(), 'rt-cli-chat-ws-'));
  gitInit(workspace);
  t.after(() => {
    rmSync(home, { recursive: true, force: true });
    rmSync(workspace, { recursive: true, force: true });
  });

  const { addProject, emptyState, loadSupervisorSession, saveState } = await import('../../runtime/registry.ts');
  await addProject(home, {
    slug: 'acme__widget',
    owner: 'acme',
    repo: 'widget',
    checkout: workspace,
  });
  const state = emptyState(2);
  state.lanes[0].issue = 42;
  state.lanes[0].title = 'Fix lane status';
  state.lanes[0].stage = 'implementing';
  await saveState(home, 'acme__widget', state);

  const spawnCalls = [];
  const spawnFn = (command, args, options) => {
    spawnCalls.push({ command, args, options });
    const turn = spawnCalls.length;
    const handle = {
      stdout: { on(event, fn) { if (event === 'data') handle.onOut = fn; } },
      stderr: { on(event, fn) { if (event === 'data') handle.onErr = fn; } },
      on(event, fn) { if (event === 'close') handle.onClose = fn; },
      kill() {},
    };
    queueMicrotask(() => {
      handle.onOut?.(Buffer.from(JSON.stringify({
        status: 'SUCCESS',
        conversation_id: 'sup-conv-891',
        response: `Supervisor reply #${turn}`,
        usage: { input_tokens: 5, output_tokens: 3, total_tokens: 8 },
      })));
      handle.onClose?.(0, null);
    });
    return handle;
  };

  // 1. Open/attach with no message: creates session and prints project/lane status.
  const openOut = [];
  assert.equal(await main(['chat'], {
    home,
    cwd: workspace,
    spawnFn,
    stdout: { write: (text) => openOut.push(text) },
    stderr: { write: () => {} },
  }), 0);
  const openText = openOut.join('');
  assert.match(openText, /^supervisor session: .+ \(opened,/m);
  assert.match(openText, /^acme\/widget$/m);
  assert.match(openText, /^lane 1\s+#42\s+Fix lane status/m);
  assert.equal(spawnCalls.length, 0);

  // 2. First natural-language turn: no --conversation yet, updates sessionId from harness reply.
  const turn1Out = [];
  assert.equal(await main(['chat', 'Check', 'lane', '1'], {
    home,
    cwd: workspace,
    spawnFn,
    stdout: { write: (text) => turn1Out.push(text) },
    stderr: { write: () => {} },
  }), 0);
  assert.equal(turn1Out.join('').trim(), 'Supervisor reply #1');
  assert.equal(spawnCalls[0].command, 'agy');
  assert.equal(spawnCalls[0].args.includes('--conversation'), false);
  assert.equal((await loadSupervisorSession(home))?.sessionId, 'sup-conv-891');

  // 3. Second turn via `supervisor` alias: resumes the persisted conversation.
  const turn2Out = [];
  assert.equal(await main(['supervisor', '-m', 'Prioritize #42'], {
    home,
    cwd: workspace,
    spawnFn,
    stdout: { write: (text) => turn2Out.push(text) },
    stderr: { write: () => {} },
  }), 0);
  assert.equal(turn2Out.join('').trim(), 'Supervisor reply #2');
  const convIdx = spawnCalls[1].args.indexOf('--conversation');
  assert.notEqual(convIdx, -1);
  assert.equal(spawnCalls[1].args[convIdx + 1], 'sup-conv-891');
  assert.equal((await loadSupervisorSession(home))?.turnCount, 2);

  // 4. Stop and reset commands manage session lifecycle.
  const stopOut = [];
  assert.equal(await main(['chat', '--stop'], {
    home,
    cwd: workspace,
    spawnFn,
    stdout: { write: (text) => stopOut.push(text) },
    stderr: { write: () => {} },
  }), 0);
  assert.match(stopOut.join(''), /supervisor session sup-conv-891 stopped/);
  assert.equal((await loadSupervisorSession(home))?.status, 'stopped');

  const resetOut = [];
  assert.equal(await main(['chat', '--reset'], {
    home,
    cwd: workspace,
    spawnFn,
    stdout: { write: (text) => resetOut.push(text) },
    stderr: { write: () => {} },
  }), 0);
  assert.match(resetOut.join(''), /supervisor session reset/);
  assert.equal(await loadSupervisorSession(home), null);
});

test('status without --workspace still reports registered projects and lanes', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'rt-cli-reg-status-'));
  const workspace = mkdtempSync(join(tmpdir(), 'rt-cli-reg-ws-'));
  gitInit(workspace);
  t.after(() => {
    rmSync(home, { recursive: true, force: true });
    rmSync(workspace, { recursive: true, force: true });
  });

  const { addProject, emptyState, saveState, saveSupervisorSession } = await import('../../runtime/registry.ts');
  await addProject(home, {
    slug: 'acme__demo',
    owner: 'acme',
    repo: 'demo',
    checkout: workspace,
  });
  const state = emptyState(2);
  state.lanes[0].issue = 99;
  state.lanes[0].title = 'Keep status intact';
  state.lanes[0].stage = 'reviewing';
  await saveState(home, 'acme__demo', state);
  await saveSupervisorSession(home, {
    sessionId: 'sess-keep-status',
    lastTurnAt: '2026-12-08T10:00:00.000Z',
    status: 'idle',
    createdAt: '2026-12-08T09:55:00.000Z',
    turnCount: 3,
    harness: 'agy',
    model: 'gemini-2.5-pro',
    lastError: null,
  });

  const lines = [];
  const code = await main(['status'], {
    home,
    stdout: { write: (text) => lines.push(text) },
    stderr: { write: () => {} },
  });
  assert.equal(code, 0);
  const out = lines.join('');
  assert.match(out, /^acme\/demo$/m);
  assert.match(out, /^lane 1\s+#99\s+Keep status intact/m);
  assert.match(out, /^lane 2\s+idle$/m);
  assert.match(out, /^supervisor\s+idle\s+sess-keep-status\s+turns=3$/m);
});

test('chat --history prints transcript entries in chronological order with local timestamp, role, and text', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'rt-cli-chat-history-'));
  t.after(() => {
    rmSync(home, { recursive: true, force: true });
  });

  const spawnCalls = [];
  const spawnFn = (...args) => {
    spawnCalls.push(args);
    throw new Error('chat --history must not spawn a harness');
  };

  // Empty/missing transcript reports empty without error.
  const emptyOut = [];
  assert.equal(await main(['chat', '--history'], {
    home,
    spawnFn,
    stdout: { write: (text) => emptyOut.push(text) },
    stderr: { write: () => {} },
  }), 0);
  assert.equal(emptyOut.join('').trim(), 'supervisor session history: (empty)');

  // Write out-of-order entries + a torn line + an unknown role line.
  const sessionDir = join(home, '.roundtable', 'supervisor-session');
  mkdirSync(sessionDir, { recursive: true });
  const t1 = '2026-12-09T08:05:00.000Z';
  const t2 = '2026-12-09T08:06:30.000Z';
  const t3 = '2026-12-09T08:07:45.000Z';
  writeFileSync(join(sessionDir, 'transcript.jsonl'), [
    JSON.stringify({ at: t2, role: 'supervisor', text: 'Working on lane 1' }),
    '{broken json line',
    JSON.stringify({ at: t1, role: 'owner', text: 'Check lane 1' }),
    JSON.stringify({ at: t1, role: 'system', text: 'Ignored foreign role' }),
    JSON.stringify({ at: t3, role: 'owner', text: 'Thanks' }),
  ].join('\n') + '\n');

  const localTs = (iso) => {
    const d = new Date(iso);
    const pad = (n) => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
  };

  const out = [];
  assert.equal(await main(['chat', '--history'], {
    home,
    spawnFn,
    stdout: { write: (text) => out.push(text) },
    stderr: { write: () => {} },
  }), 0);

  assert.deepEqual(out.join('').trimEnd().split('\n'), [
    `[${localTs(t1)}] owner: Check lane 1`,
    `[${localTs(t2)}] supervisor: Working on lane 1`,
    `[${localTs(t3)}] owner: Thanks`,
  ]);

  // Alias `supervisor --history` behaves the same.
  const aliasOut = [];
  assert.equal(await main(['supervisor', '--history'], {
    home,
    spawnFn,
    stdout: { write: (text) => aliasOut.push(text) },
    stderr: { write: () => {} },
  }), 0);
  assert.equal(aliasOut.join(''), out.join(''));
  assert.equal(spawnCalls.length, 0);
});

test('SOLOSTEWARD_SUPERVISOR=launchd writes refused marker and run start, and SOLOSTEWARD_SUPERVISOR overrides ROUNDTABLE_SUPERVISOR', async (t) => {
  const layout1 = pinLayout(t);
  writeFileSync(
    join(layout1.workspace, '.roundtable', 'settings.json'),
    JSON.stringify({ ...VALID_SETTINGS, e2e: { command: '', timeoutMs: 600000, checkName: 'e2e' } }),
  );
  const doctorCode = await main(['doctor', '--workspace', layout1.workspace], {
    entryPath: layout1.entryPath,
    env: {
      ...process.env,
      SOLOSTEWARD_SUPERVISOR: 'launchd',
      PATH: `${layout1.pathEntries.join(':')}:${process.env.PATH}`,
    },
    stderr: { write: () => {} },
  });
  assert.equal(doctorCode, CONFIG_REFUSAL);
  assert.match(readFileSync(refusedMarkerPath(layout1.workspace), 'utf8'), /empty end-to-end command/);

  const runCode = await main(['run', '--workspace', layout1.workspace], {
    entryPath: layout1.entryPath,
    env: {
      ...process.env,
      SOLOSTEWARD_SUPERVISOR: 'launchd',
      PATH: `${layout1.pathEntries.join(':')}:${process.env.PATH}`,
    },
    resolveProductionClients: async () => {
      throw new Error('context build failed');
    },
    stderr: { write: () => {} },
  });
  assert.equal(runCode, 1);
  assert.equal(
    readFileSync(join(layout1.workspace, '.roundtable', 'state', 'starts.jsonl'), 'utf8').trim().split('\n').length,
    1,
  );

  // When both are set, SOLOSTEWARD_SUPERVISOR takes precedence over ROUNDTABLE_SUPERVISOR.
  const layout2 = pinLayout(t);
  writeFileSync(
    join(layout2.workspace, '.roundtable', 'settings.json'),
    JSON.stringify({ ...VALID_SETTINGS, e2e: { command: '', timeoutMs: 600000, checkName: 'e2e' } }),
  );
  const overrideDoctorCode = await main(['doctor', '--workspace', layout2.workspace], {
    entryPath: layout2.entryPath,
    env: {
      ...process.env,
      SOLOSTEWARD_SUPERVISOR: 'systemd',
      ROUNDTABLE_SUPERVISOR: 'launchd',
      PATH: `${layout2.pathEntries.join(':')}:${process.env.PATH}`,
    },
    stderr: { write: () => {} },
  });
  assert.equal(overrideDoctorCode, CONFIG_REFUSAL);
  assert.equal(existsSync(refusedMarkerPath(layout2.workspace)), false);

  const overrideRunCode = await main(['run', '--workspace', layout2.workspace], {
    entryPath: layout2.entryPath,
    env: {
      ...process.env,
      SOLOSTEWARD_SUPERVISOR: 'systemd',
      ROUNDTABLE_SUPERVISOR: 'launchd',
      PATH: `${layout2.pathEntries.join(':')}:${process.env.PATH}`,
    },
    resolveProductionClients: async () => {
      throw new Error('context build failed');
    },
    stderr: { write: () => {} },
  });
  assert.equal(overrideRunCode, 1);
  assert.equal(existsSync(join(layout2.workspace, '.roundtable', 'state', 'starts.jsonl')), false);
});

test('writeProjectConfig writes .solosteward.yml', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'ss-write-config-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const cfg = defaultProjectConfig();
  cfg.checkCommand = 'npm test';
  const writtenPath = await writeProjectConfig(dir, cfg);

  assert.equal(writtenPath, join(dir, '.solosteward.yml'));
  assert.equal(existsSync(join(dir, '.solosteward.yml')), true);
  assert.equal(existsSync(join(dir, '.roundtable.yml')), false);
});

test('solosteward add writes .solosteward.yml on migration and prints wrote .solosteward.yml', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'ss-add-migrate-'));
  const home = mkdtempSync(join(tmpdir(), 'ss-add-home-'));
  t.after(() => {
    rmSync(dir, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
  });

  gitInit(dir);
  execFileSync('git', ['remote', 'add', 'origin', 'https://github.com/octocat/hello-world.git'], { cwd: dir });
  mkdirSync(join(dir, '.roundtable'), { recursive: true });
  writeFileSync(join(dir, '.roundtable', 'settings.json'), JSON.stringify(VALID_SETTINGS));

  let out = '';
  let err = '';
  const code = await main(['add', dir], {
    home,
    cwd: dir,
    stdout: { write: (s) => { out += s; } },
    stderr: { write: (s) => { err += s; } },
  });

  assert.equal(code, 0, err);
  assert.equal(existsSync(join(dir, '.solosteward.yml')), true);
  assert.equal(existsSync(join(dir, '.roundtable.yml')), false);
  assert.match(out, /^wrote \.solosteward\.yml\nregistered octocat\/hello-world\n$/);
});

test('solosteward add warns on macOS when checkout is inside ~/Documents, ~/Desktop, or ~/Downloads', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'ss-add-tcc-home-'));
  t.after(() => {
    rmSync(home, { recursive: true, force: true });
  });

  const docsRepo = join(home, 'Documents', 'my-repo');
  mkdirSync(docsRepo, { recursive: true });
  gitInit(docsRepo);
  execFileSync('git', ['remote', 'add', 'origin', 'https://github.com/octocat/tcc-repo.git'], { cwd: docsRepo });

  let out = '';
  let err = '';
  const code = await main(['add', docsRepo], {
    home,
    cwd: home,
    platform: 'darwin',
    stdout: { write: (s) => { out += s; } },
    stderr: { write: (s) => { err += s; } },
  });

  assert.equal(code, 0);
  assert.match(out, /registered octocat\/tcc-repo/);
  assert.match(err, /~\/Documents/);
  assert.match(err, /log show --predicate 'subsystem == "com\.apple\.TCC"' --last 10m/);

  err = '';
  const linuxCode = await main(['add', docsRepo], {
    home,
    cwd: home,
    platform: 'linux',
    stdout: { write: () => {} },
    stderr: { write: (s) => { err += s; } },
  });
  assert.equal(linuxCode, 0);
  assert.equal(err, '');
});

test('install rejects blank or whitespace --repo and --releases and resolves relative --releases against ctx.cwd', async (t) => {
  const base = mkdtempSync(join(tmpdir(), 'rt-install-hardening-'));
  const repo = join(base, 'repo');
  mkdirSync(repo, { recursive: true });
  gitInit(repo);
  writeFileSync(join(repo, 'marker.txt'), 'v1\n');
  execFileSync('git', ['-c', 'user.email=t@example.invalid', '-c', 'user.name=t', 'add', 'marker.txt'], { cwd: repo });
  execFileSync('git', ['-c', 'user.email=t@example.invalid', '-c', 'user.name=t', 'commit', '-q', '-m', 'add marker'], { cwd: repo });
  const sha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repo, encoding: 'utf8' }).trim();
  t.after(() => rmSync(base, { recursive: true, force: true }));

  for (const blank of ['', '   ']) {
    let err = '';
    const code = await main(['install', '--sha', sha, '--repo', blank], {
      cwd: repo,
      stdout: { write: () => {} },
      stderr: { write: (s) => { err += s; } },
    });
    assert.equal(code, 2);
    assert.match(err, /solosteward install: --repo must not be empty/);
  }

  for (const blank of ['', '   ']) {
    let err = '';
    const code = await main(['install', '--sha', sha, '--repo', repo, '--releases', blank], {
      cwd: base,
      stdout: { write: () => {} },
      stderr: { write: (s) => { err += s; } },
    });
    assert.equal(code, 2);
    assert.match(err, /solosteward install: --releases must not be empty/);
  }

  let out = '';
  let err = '';
  const code = await main(['install', '--sha', sha, '--repo', '  repo  ', '--releases', '  rel-dir  '], {
    cwd: base,
    stdout: { write: (s) => { out += s; } },
    stderr: { write: (s) => { err += s; } },
  });
  assert.equal(code, 0, err);
  assert.match(out, new RegExp(`active pin ${sha}`));
  const expectedReleases = join(base, 'rel-dir');
  assert.equal(await readActiveSha(expectedReleases), sha);
  assert.equal(existsSync(join(process.cwd(), 'rel-dir')), false);
});

test('add rejects whitespace-only positional target with exit code 2', async (t) => {
  const repo = mkdtempSync(join(tmpdir(), 'rt-add-blank-'));
  const home = mkdtempSync(join(tmpdir(), 'rt-add-blank-home-'));
  gitInit(repo);
  t.after(() => {
    rmSync(repo, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
  });

  let err = '';
  const code = await main(['add', '   '], {
    home,
    cwd: repo,
    stdout: { write: () => {} },
    stderr: { write: (s) => { err += s; } },
  });
  assert.equal(code, 2);
  assert.match(err, /solosteward add: repository path or owner\/repo is required/);
});

test('init trims --e2e-command and --required-check values written to settings.json', async (t) => {
  const workspace = mkdtempSync(join(tmpdir(), 'rt-cli-init-trim-'));
  gitInit(workspace);
  t.after(() => rmSync(workspace, { recursive: true, force: true }));

  const code = await main([
    'init',
    '--workspace', workspace,
    '--e2e-command', '  npm test  ',
    '--required-check', '  ci  ',
    '--required-check', '   ',
    '--required-check', '  e2e\t',
  ], { stdout: { write: () => {} } });
  assert.equal(code, 0);
  const settings = JSON.parse(readFileSync(join(workspace, '.roundtable', 'settings.json'), 'utf8'));
  assert.equal(settings.e2e.command, 'npm test');
  assert.deepEqual(settings.merge.requiredChecks, ['ci', 'e2e']);
});

test('status rejects blank or whitespace --workspace with exit code 2 and trims non-blank value', async (t) => {
  const layout = pinLayout(t);
  for (const blank of ['', '   ']) {
    let err = '';
    const code = await main(['status', '--workspace', blank], {
      entryPath: layout.entryPath,
      stdout: { write: () => {} },
      stderr: { write: (s) => { err += s; } },
    });
    assert.equal(code, 2);
    assert.match(err, /solosteward status: --workspace must not be empty/);
  }

  let out = '';
  const code = await main(['status', '--workspace', `  ${layout.workspace}  `], {
    entryPath: layout.entryPath,
    stdout: { write: (s) => { out += s; } },
    stderr: { write: () => {} },
  });
  assert.equal(code, 0);
  assert.match(out, /^version: /m);
});
