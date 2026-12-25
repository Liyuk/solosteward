import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { access } from 'node:fs/promises';
import { execFileSync, spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { homedir, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { PassThrough, Writable } from 'node:stream';
import test from 'node:test';

import { openInbox } from '../../runtime/inbox.ts';
import {
  DEFAULT_SETTINGS,
  loadRollbackUnitTemplate,
  loadUnitTemplate,
  main,
  renderGlobalLaunchdPlist,
  renderSystemdUnit,
} from '../../runtime/cli.ts';
import {
  activateInstalledPin,
  candidateEntryPath,
  candidateInstallDir,
  CURRENT_LINK,
  defaultReleasesRoot,
  extractPinFromGitArchive,
  isSafeReleaseSha,
  LAUNCHD_START_BURST,
  PACKAGE_BIN,
  pinInstallIsCurrent,
  pruneOldReleases,
  readActiveSha,
  readPreviousSha,
  recordSupervisedStart,
  releasesRootForEntry,
  resetSupervisedStarts,
  resolvePinnedSha,
  resolveRunningPin,
  rollbackJournalId,
  supervisedStartsPath,
  runPinRollback,
  runUpgradeOneShot,
  supervisedStartLimitExceeded,
  swapCurrentSymlink,
  unitEntryPath,
  upgradeJournalId,
  UPGRADE_RESTART_EXIT,
  writeActiveSha,
  writePreviousSha,
} from '../../runtime/upgrade.ts';
import { CONFIG_REFUSAL, runLoop } from '../../runtime/pipeline.ts';

const VALID_SETTINGS = {
  ...DEFAULT_SETTINGS,
  e2e: { command: 'node scripts/run-tests.mjs', timeoutMs: 600000, checkName: 'e2e' },
  merge: { ...DEFAULT_SETTINGS.merge, requiredChecks: ['check'] },
};

function gitInit(dir) {
  execFileSync('git', ['init', '-q'], { cwd: dir });
  execFileSync(
    'git',
    ['-c', 'user.email=t@example.invalid', '-c', 'user.name=t', 'commit', '-q', '--allow-empty', '-m', 'init'],
    { cwd: dir },
  );
}

function installGrok(binDir) {
  const grok = join(binDir, 'grok');
  writeFileSync(grok, '#!/bin/sh\nexit 0\n');
  chmodSync(grok, 0o755);
  return binDir;
}

function pinTree(t, { currentSha, previousSha = null } = {}) {
  const workspace = mkdtempSync(join(tmpdir(), 'rt-up-ws-'));
  const grokBin = installGrok(mkdtempSync(join(tmpdir(), 'rt-up-grok-')));
  const releases = mkdtempSync(join(tmpdir(), 'rt-up-rel-'));
  const currentInstall = join(releases, currentSha);
  const entryPath = unitEntryPath(releases);
  mkdirSync(join(currentInstall, 'bin'), { recursive: true });
  writeFileSync(join(currentInstall, PACKAGE_BIN), '#!/usr/bin/env node\n');
  symlinkSync(currentSha, join(releases, CURRENT_LINK));
  writeFileSync(join(releases, 'active'), `${currentSha}\n`);
  if (previousSha) writeFileSync(join(releases, 'previous'), `${previousSha}\n`);
  gitInit(workspace);
  mkdirSync(join(workspace, '.roundtable', 'state'), { recursive: true });
  writeFileSync(
    join(workspace, '.roundtable', 'settings.json'),
    JSON.stringify({ ...VALID_SETTINGS, upgrade: { follow: true } }),
  );
  t.after(() => {
    rmSync(workspace, { recursive: true, force: true });
    rmSync(releases, { recursive: true, force: true });
    rmSync(grokBin, { recursive: true, force: true });
  });
  return { workspace, entryPath, releases, grokBin, currentSha };
}

function forgeStub(state) {
  return {
    async defaultBranchHead() {
      return state.head;
    },
    async createIssue(input) {
      state.issues.push(input);
      return { number: state.issues.length + 8000 };
    },
    async listOpenIssues() { return []; },
    async getIssue() { return null; },
    async addComment() {},
    async findPullRequestForBranch() { return null; },
    async createPullRequest() { return { number: 1 }; },
  };
}

function hooksStub(state) {
  return {
    async installCandidate(sha, destDir) {
      state.installs.push({ sha, destDir });
      mkdirSync(join(destDir, 'bin'), { recursive: true });
      writeFileSync(join(destDir, PACKAGE_BIN), '#!/usr/bin/env node\n');
    },
    async runDoctor() {
      if (state.doctorOk === false) throw new Error('doctor: refused');
    },
    async runSmoke() {
      if (state.smokeOk === false) throw new Error('smoke: prove failed');
    },
    async removeCandidate(destDir) {
      state.removed.push(destDir);
      rmSync(destDir, { recursive: true, force: true });
    },
  };
}

test('a good candidate becomes the pointer only after doctor and smoke', async (t) => {
  const layout = pinTree(t, { currentSha: 'aaa1111', previousSha: 'zzz0000' });
  const state = { head: 'bbb2222', doctorOk: true, smokeOk: true, installs: [], removed: [], issues: [] };
  const inbox = openInbox(layout.workspace);

  const order = [];
  const hooks = hooksStub(state);
  const origDoctor = hooks.runDoctor;
  hooks.runDoctor = async (...args) => { order.push('doctor'); return origDoctor(...args); };
  const origSmoke = hooks.runSmoke;
  hooks.runSmoke = async (...args) => { order.push('smoke'); return origSmoke(...args); };

  const outcome = await runUpgradeOneShot({
    workspace: layout.workspace,
    entryPath: layout.entryPath,
    settings: { ...VALID_SETTINGS, upgrade: { follow: true } },
    releasesRoot: layout.releases,
    pinnedSha: layout.currentSha,
    forge: forgeStub(state),
    hooks,
    inbox,
  });

  assert.equal(outcome, 'upgraded');
  assert.deepEqual(order, ['doctor', 'smoke']);
  assert.equal(await readActiveSha(layout.releases), 'bbb2222');
  assert.equal(await readPreviousSha(layout.releases), 'aaa1111');
  assert.equal(readlinkSync(join(layout.releases, CURRENT_LINK)), 'bbb2222');
  assert.equal(candidateEntryPath(layout.releases, 'bbb2222'), join(layout.releases, 'bbb2222', PACKAGE_BIN));
  assert.equal(state.removed.length, 0);
  assert.equal(state.issues.length, 0);
  assert.ok(inbox.applied(upgradeJournalId('bbb2222')));
});

test('a bad candidate leaves the pointer, is removed, and one issue is posted', async (t) => {
  const layout = pinTree(t, { currentSha: 'aaa1111' });
  const state = { head: 'ccc3333', doctorOk: false, smokeOk: true, installs: [], removed: [], issues: [] };
  const dest = candidateInstallDir(layout.releases, 'ccc3333');
  const beforeLink = readlinkSync(join(layout.releases, CURRENT_LINK));

  const outcome = await runUpgradeOneShot({
    workspace: layout.workspace,
    entryPath: layout.entryPath,
    settings: { ...VALID_SETTINGS, upgrade: { follow: true } },
    releasesRoot: layout.releases,
    pinnedSha: layout.currentSha,
    forge: forgeStub(state),
    hooks: hooksStub(state),
  });

  assert.equal(outcome, 'failed');
  assert.equal(await readActiveSha(layout.releases), 'aaa1111');
  assert.equal(readlinkSync(join(layout.releases, CURRENT_LINK)), beforeLink);
  assert.equal(state.issues.length, 1);
  assert.equal(state.issues[0].title, 'SoloSteward pin upgrade refused');
  assert.match(state.issues[0].body, /^SoloSteward pin upgrade failed checks and the candidate was removed\./);
  assert.match(state.issues[0].body, /doctor/i);
  assert.deepEqual(state.issues[0].labels, ['type:bug', 'ss:self']);
  assert.equal(state.removed.length, 1);
  assert.equal(state.removed[0], dest);
  await assert.rejects(access(dest), /ENOENT/);
});

test('exhausting the start limit on the new pin restores the previous pin and posts one issue', async (t) => {
  const layout = pinTree(t, { currentSha: 'newbad99', previousSha: 'good8888' });
  const state = { issues: [] };

  const rolled = await runPinRollback({
    workspace: layout.workspace,
    releasesRoot: layout.releases,
    failedSha: 'newbad99',
    forge: forgeStub({ ...state, head: 'ignored' }),
  });

  assert.equal(rolled, true);
  assert.equal(await readActiveSha(layout.releases), 'good8888');
  assert.equal(readlinkSync(join(layout.releases, CURRENT_LINK)), 'good8888');
  assert.equal(state.issues.length, 1);
  assert.equal(state.issues[0].title, 'SoloSteward pin rolled back after restart budget');
  assert.deepEqual(state.issues[0].labels, ['type:bug', 'ss:self']);

  const again = await runPinRollback({
    workspace: layout.workspace,
    releasesRoot: layout.releases,
    failedSha: 'newbad99',
    forge: forgeStub({ ...state, head: 'ignored' }),
  });
  assert.equal(again, false);
  assert.equal(state.issues.length, 1);
});

test('a second distinct failedSha can roll back to the same previous pin while duplicate rollback stays idempotent', async (t) => {
  const layout = pinTree(t, { currentSha: 'badpinB', previousSha: 'goodpinA' });
  const state = { issues: [] };

  const first = await runPinRollback({
    workspace: layout.workspace,
    releasesRoot: layout.releases,
    failedSha: 'badpinB',
    forge: forgeStub({ ...state, head: 'ignored' }),
  });
  assert.equal(first, true);
  assert.equal(await readActiveSha(layout.releases), 'goodpinA');
  assert.equal(readlinkSync(join(layout.releases, CURRENT_LINK)), 'goodpinA');
  assert.equal(state.issues.length, 1);

  // Duplicate rollback of the same failedSha remains idempotent
  const duplicateFirst = await runPinRollback({
    workspace: layout.workspace,
    releasesRoot: layout.releases,
    failedSha: 'badpinB',
    forge: forgeStub({ ...state, head: 'ignored' }),
  });
  assert.equal(duplicateFirst, false);
  assert.equal(state.issues.length, 1);

  // Subsequent upgrade to a different bad pin C that also rolls back to A succeeds
  const second = await runPinRollback({
    workspace: layout.workspace,
    releasesRoot: layout.releases,
    failedSha: 'badpinC',
    forge: forgeStub({ ...state, head: 'ignored' }),
  });
  assert.equal(second, true);
  assert.equal(await readActiveSha(layout.releases), 'goodpinA');
  assert.equal(readlinkSync(join(layout.releases, CURRENT_LINK)), 'goodpinA');
  assert.equal(state.issues.length, 2);

  // Duplicate rollback of the second failedSha remains idempotent
  const duplicateSecond = await runPinRollback({
    workspace: layout.workspace,
    releasesRoot: layout.releases,
    failedSha: 'badpinC',
    forge: forgeStub({ ...state, head: 'ignored' }),
  });
  assert.equal(duplicateSecond, false);
  assert.equal(state.issues.length, 2);

  assert.equal(rollbackJournalId('goodpinA'), 'upgrade:rollback:goodpinA');
  assert.equal(rollbackJournalId('goodpinA', 'badpinB'), 'upgrade:rollback:badpinB->goodpinA');
});

test('runLoop exits 75 after a successful pin switch', async (t) => {
  const layout = pinTree(t, { currentSha: 'aaa1111' });
  const state = { head: 'bbb2222', doctorOk: true, smokeOk: true, installs: [], removed: [], issues: [] };
  const code = await runLoop({
    workspace: layout.workspace,
    entryPath: layout.entryPath,
    settings: { ...VALID_SETTINGS, upgrade: { follow: true } },
    pathEntries: [layout.grokBin],
    native: { run: async () => { throw new Error('no native'); } },
    forge: forgeStub(state),
    git: { ensureWorktree: async () => '/wt', pushBranch: async () => {}, checkoutHead: async () => {} },
    spawn: () => ({
      on(event, fn) { if (event === 'close') fn(0, null); },
      stdout: { on(event, fn) { if (event === 'data') fn(Buffer.from(JSON.stringify({ plan: { weeklyLimit: { percent: 1 } } }))); } },
      kill() {},
    }),
    upgradeForge: forgeStub(state),
    upgradeHooks: hooksStub(state),
    polled: { value: false },
    usagePauseWindowKey: 'test-window',
    usagePauseAt: new Date('2026-01-15T12:00:00Z'),
  });
  assert.equal(code, UPGRADE_RESTART_EXIT);
  assert.notEqual(code, CONFIG_REFUSAL);
});

test('releasesRootForEntry and resolvePinnedSha read the install layout', async (t) => {
  const layout = pinTree(t, { currentSha: 'sha12345' });
  const root = releasesRootForEntry(layout.entryPath);
  assert.equal(root, layout.releases);
  assert.equal(await resolvePinnedSha(layout.entryPath, root), 'sha12345');
});

test('defaultReleasesRoot returns ~/.local/share/solosteward/releases with legacy fallback and honors XDG_DATA_HOME and env overrides', () => {
  const missingHome = mkdtempSync(join(tmpdir(), 'rt-rel-missing-'));
  const legacyHome = mkdtempSync(join(tmpdir(), 'rt-rel-legacy-'));
  const bothHome = mkdtempSync(join(tmpdir(), 'rt-rel-both-'));
  try {
    mkdirSync(join(legacyHome, '.local', 'share', 'roundtable-v2'), { recursive: true });
    mkdirSync(join(bothHome, '.local', 'share', 'roundtable-v2'), { recursive: true });
    mkdirSync(join(bothHome, '.local', 'share', 'solosteward'), { recursive: true });

    assert.equal(
      defaultReleasesRoot(missingHome, {}),
      join(missingHome, '.local', 'share', 'solosteward', 'releases'),
    );
    assert.equal(
      defaultReleasesRoot(missingHome, { XDG_DATA_HOME: '' }),
      join(missingHome, '.local', 'share', 'solosteward', 'releases'),
    );
    assert.equal(
      defaultReleasesRoot(missingHome, { XDG_DATA_HOME: '/var/data' }),
      join('/var/data', 'solosteward', 'releases'),
    );
    assert.equal(
      defaultReleasesRoot(legacyHome, {}),
      join(legacyHome, '.local', 'share', 'roundtable-v2', 'releases'),
    );
    assert.equal(
      defaultReleasesRoot(bothHome, {}),
      join(bothHome, '.local', 'share', 'solosteward', 'releases'),
    );
    assert.equal(
      defaultReleasesRoot(missingHome, {
        SOLOSTEWARD_RELEASES_DIR: '/opt/ss/releases',
        ROUNDTABLE_RELEASES_DIR: '/opt/rt/releases',
      }),
      '/opt/ss/releases',
    );
    assert.equal(
      defaultReleasesRoot(missingHome, { ROUNDTABLE_RELEASES_DIR: '/opt/rt/releases' }),
      '/opt/rt/releases',
    );
    assert.equal(defaultReleasesRoot('', {}), defaultReleasesRoot(homedir(), {}));
    assert.equal(
      defaultReleasesRoot('  \t\n  ', {
        XDG_DATA_HOME: '  ',
        SOLOSTEWARD_RELEASES_DIR: '',
        ROUNDTABLE_RELEASES_DIR: '   ',
      }),
      defaultReleasesRoot(homedir(), {}),
    );
    assert.equal(
      defaultReleasesRoot(`  ${missingHome}  `, {}),
      defaultReleasesRoot(missingHome, {}),
    );
    assert.equal(
      defaultReleasesRoot('   ', { XDG_DATA_HOME: '/var/data' }),
      join('/var/data', 'solosteward', 'releases'),
    );
    assert.equal(
      defaultReleasesRoot('', { SOLOSTEWARD_RELEASES_DIR: '/opt/ss/releases' }),
      '/opt/ss/releases',
    );
    assert.equal(
      defaultReleasesRoot(`  ${legacyHome}  `, {}),
      join(legacyHome, '.local', 'share', 'roundtable-v2', 'releases'),
    );
  } finally {
    rmSync(missingHome, { recursive: true, force: true });
    rmSync(legacyHome, { recursive: true, force: true });
    rmSync(bothHome, { recursive: true, force: true });
  }
});

test('systemd unit template documents current entry and does not suppress upgrade restart exit', async () => {
  const template = await loadUnitTemplate();
  assert.match(template, /current\/bin\/solosteward\.ts/);
  assert.match(template, /^RestartPreventExitStatus=78$/m);
  assert.match(template, /^OnFailure=solosteward-rollback\.service$/m);
  assert.doesNotMatch(template, /RestartPreventExitStatus=.*\b75\b/);
});

test('rollback unit runs rollback and clears the main unit failure state', async () => {
  const template = await loadRollbackUnitTemplate();
  const unit = renderSystemdUnit(
    { workspace: '/ws', entry: '/rel/current/bin/solosteward.ts' },
    template,
  );
  assert.match(unit, /rollback --workspace \/ws/);
  assert.match(unit, /reset-failed solosteward\.service/);
  assert.match(unit, /start solosteward\.service/);
});

test('rollback command restores the previous pin and exits 0', async (t) => {
  const layout = pinTree(t, { currentSha: 'fail1111', previousSha: 'prev2222' });
  const state = { issues: [], head: 'ignored' };
  const stubClients = async () => ({
    forge: forgeStub(state),
    git: { ensureWorktree: async () => '/wt', pushBranch: async () => {}, checkoutHead: async () => {} },
  });
  const code = await main(['rollback', '--workspace', layout.workspace], {
    entryPath: layout.entryPath,
    resolveProductionClients: stubClients,
    stdout: { write: () => {} },
    stderr: { write: () => {} },
  });
  assert.equal(code, 0);
  assert.equal(await readActiveSha(layout.releases), 'prev2222');
  assert.equal(readlinkSync(join(layout.releases, CURRENT_LINK)), 'prev2222');
  assert.equal(state.issues.length, 1);
});

test('launchd start counting rolls back on the sixth start within an hour', async (t) => {
  const layout = pinTree(t, { currentSha: 'bad0001', previousSha: 'old0002' });
  const state = { issues: [], head: 'ignored' };
  const base = Date.now() - 1000;
  for (let i = 0; i < LAUNCHD_START_BURST; i += 1) {
    await recordSupervisedStart(layout.workspace, base + i);
  }
  assert.equal(supervisedStartLimitExceeded(LAUNCHD_START_BURST + 1), true);
  const stubClients = async () => ({
    forge: forgeStub(state),
    git: { ensureWorktree: async () => '/wt', pushBranch: async () => {}, checkoutHead: async () => {} },
  });
  const spawnFn = (command, args) => {
    if (command === 'grok' && args[0] === 'usage') {
      return {
        on(event, fn) { if (event === 'close') fn(0, null); },
        stdout: { on(event, fn) { if (event === 'data') fn(Buffer.from(JSON.stringify({ plan: { weeklyLimit: { percent: 1 } } }))); } },
        kill() {},
      };
    }
    throw new Error(`unexpected spawn ${command}`);
  };
  const code = await main(['run', '--workspace', layout.workspace], {
    entryPath: layout.entryPath,
    env: { ...process.env, SOLOSTEWARD_SUPERVISOR: 'launchd', PATH: `${layout.grokBin}:${process.env.PATH}` },
    resolveProductionClients: stubClients,
    spawnFn,
    stderr: { write: () => {} },
  });
  assert.equal(code, UPGRADE_RESTART_EXIT);
  assert.equal(await readActiveSha(layout.releases), 'old0002');
  assert.equal(state.issues.length, 1);
  await assert.rejects(access(supervisedStartsPath(layout.workspace)), /ENOENT/);
  const startsAfter = await recordSupervisedStart(layout.workspace);
  assert.equal(startsAfter, 1);
  assert.equal(supervisedStartLimitExceeded(startsAfter), false);
  const inbox = openInbox(layout.workspace);
  assert.ok(inbox.rows().some((row) => row.kind === 'restart_budget_exhaustion'));
});

test('resetSupervisedStarts clears the rolling window', async (t) => {
  const workspace = mkdtempSync(join(tmpdir(), 'rt-starts-reset-'));
  t.after(() => rmSync(workspace, { recursive: true, force: true }));
  const base = Date.now();
  for (let i = 0; i < LAUNCHD_START_BURST; i += 1) {
    await recordSupervisedStart(workspace, base + i);
  }
  await resetSupervisedStarts(workspace);
  await assert.rejects(access(supervisedStartsPath(workspace)), /ENOENT/);
  assert.equal(await recordSupervisedStart(workspace, base + 10_000), 1);
});

test('extractPinFromGitArchive fetches an un-fetched remote sha before archiving', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'rt-pin-fetch-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const origin = join(root, 'origin.git');
  const pusher = join(root, 'pusher');
  const local = join(root, 'local');
  const destDir = join(root, 'releases', 'candidate');

  execFileSync('git', ['init', '--bare', '-b', 'main', origin]);
  execFileSync('git', ['clone', '-q', origin, pusher]);
  writeFileSync(join(pusher, 'marker.txt'), 'v1\n');
  execFileSync('git', ['-C', pusher, '-c', 'user.email=t@example.invalid', '-c', 'user.name=t', 'add', 'marker.txt']);
  execFileSync('git', ['-C', pusher, '-c', 'user.email=t@example.invalid', '-c', 'user.name=t', 'commit', '-q', '-m', 'v1']);
  execFileSync('git', ['-C', pusher, 'push', '-q', 'origin', 'main']);

  execFileSync('git', ['clone', '-q', origin, local]);

  writeFileSync(join(pusher, 'marker.txt'), 'v2\n');
  execFileSync('git', ['-C', pusher, '-c', 'user.email=t@example.invalid', '-c', 'user.name=t', 'add', 'marker.txt']);
  execFileSync('git', ['-C', pusher, '-c', 'user.email=t@example.invalid', '-c', 'user.name=t', 'commit', '-q', '-m', 'v2']);
  const newSha = execFileSync('git', ['-C', pusher, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
  execFileSync('git', ['-C', pusher, 'push', '-q', 'origin', 'main']);

  await extractPinFromGitArchive(local, newSha, destDir, spawn);
  assert.equal(readFileSync(join(destDir, 'marker.txt'), 'utf8'), 'v2\n');
});

test('extractPinFromGitArchive fails cleanly without leaving an empty release dir when object is missing', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'rt-pin-missing-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const origin = join(root, 'origin.git');
  const local = join(root, 'local');
  const missingSha = 'deadbeefdeadbeefdeadbeefdeadbeefdeadbeef';
  const destDir = join(root, 'releases', missingSha);

  execFileSync('git', ['init', '--bare', '-b', 'main', origin]);
  execFileSync('git', ['init', '-q', '-b', 'main', local]);
  execFileSync('git', ['-C', local, 'remote', 'add', 'origin', origin]);
  writeFileSync(join(local, 'marker.txt'), 'v1\n');
  execFileSync('git', ['-C', local, '-c', 'user.email=t@example.invalid', '-c', 'user.name=t', 'add', 'marker.txt']);
  execFileSync('git', ['-C', local, '-c', 'user.email=t@example.invalid', '-c', 'user.name=t', 'commit', '-q', '-m', 'v1']);
  execFileSync('git', ['-C', local, 'push', '-q', 'origin', 'main']);

  mkdirSync(destDir, { recursive: true });
  await assert.rejects(
    extractPinFromGitArchive(local, missingSha, destDir, spawn),
    /install: git object .* not found/,
  );
  await assert.rejects(access(destDir), /ENOENT/);
});

test('renderGlobalLaunchdPlist configures io.solosteward.supervisor for liveness and prompt pin restarts', () => {
  const plist = renderGlobalLaunchdPlist({
    releasesRoot: '/opt/releases',
    logDir: '/var/log/solosteward',
    nodePath: '/usr/local/bin/node',
  });
  assert.match(plist, /<key>Label<\/key>\s*<string>io\.solosteward\.supervisor<\/string>/);
  assert.match(plist, /<string>supervise<\/string>/);
  assert.match(plist, /<key>SuccessfulExit<\/key>\s*<false\/>/);
  assert.match(plist, /<key>SOLOSTEWARD_SUPERVISOR<\/key>\s*<string>launchd<\/string>/);
  assert.match(plist, /<key>ThrottleInterval<\/key>\s*<integer>10<\/integer>/);
});

test('runPinRollback restores the previous pin even without a forge client', async (t) => {
  const layout = pinTree(t, { currentSha: 'badpin99', previousSha: 'goodpin1' });
  const rolled = await runPinRollback({
    workspace: layout.workspace,
    releasesRoot: layout.releases,
    failedSha: 'badpin99',
  });
  assert.equal(rolled, true);
  assert.equal(await readActiveSha(layout.releases), 'goodpin1');
  assert.equal(readlinkSync(join(layout.releases, CURRENT_LINK)), 'goodpin1');
});

test('launchd supervise rolls back to previous pin on sixth start within an hour without forge', async (t) => {
  const layout = pinTree(t, { currentSha: 'bad0001', previousSha: 'old0002' });
  const home = mkdtempSync(join(tmpdir(), 'rt-sup-cli-home-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const startsAt = join(home, '.roundtable', 'supervisor-starts');
  const base = Date.now() - 1000;
  for (let i = 0; i < LAUNCHD_START_BURST; i += 1) {
    await recordSupervisedStart(startsAt, base + i);
  }
  const code = await main(['supervise', '--releases', layout.releases], {
    home,
    entryPath: layout.entryPath,
    env: { ...process.env, SOLOSTEWARD_SUPERVISOR: 'launchd' },
    runOnce: true,
    stderr: { write: () => {} },
  });
  assert.equal(code, UPGRADE_RESTART_EXIT);
  assert.equal(await readActiveSha(layout.releases), 'old0002');
  assert.equal(readlinkSync(join(layout.releases, CURRENT_LINK)), 'old0002');
  await assert.rejects(access(supervisedStartsPath(startsAt)), /ENOENT/);
});

test('extractPinFromGitArchive handles early tar exit (EPIPE) without crashing and removes destDir', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'rt-pin-epipe-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const destDir = join(root, 'releases', 'candidate');

  const spawnFn = (command, args) => {
    if (command === 'git' && args.includes('cat-file')) {
      const child = new EventEmitter();
      child.stdout = new PassThrough();
      child.stderr = new PassThrough();
      child.kill = () => {};
      queueMicrotask(() => child.emit('close', 0, null));
      return child;
    }
    if (command === 'tar') {
      const child = new EventEmitter();
      child.stdin = new Writable({
        write(_chunk, _enc, cb) {
          cb();
        },
      });
      child.kill = () => {};
      queueMicrotask(() => {
        const epipe = Object.assign(new Error('write EPIPE'), { code: 'EPIPE' });
        child.stdin.emit('error', epipe);
        child.emit('close', 1, null);
      });
      return child;
    }
    if (command === 'git' && args.includes('archive')) {
      const child = new EventEmitter();
      child.stdout = new PassThrough();
      child.kill = () => {};
      setImmediate(() => {
        child.stdout.write(Buffer.from('archive-chunk'));
        child.stdout.end();
        child.emit('close', 0, null);
      });
      return child;
    }
    throw new Error(`unexpected spawn ${command}`);
  };

  await assert.rejects(
    extractPinFromGitArchive(root, 'deadbeefdeadbeefdeadbeefdeadbeefdeadbeef', destDir, spawnFn),
    /install: tar exit 1/,
  );
  await assert.rejects(access(destDir), /ENOENT/);
});

test('extractPinFromGitArchive cleans up sibling child, tar.stdin, and destDir on spawn error', async (t) => {
  for (const failingChild of ['git', 'tar']) {
    const root = mkdtempSync(join(tmpdir(), `rt-pin-spawn-${failingChild}-`));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const destDir = join(root, 'releases', 'candidate');

    let tarKilled = false;
    let gitKilled = false;
    let tarStdinEnded = false;
    let tarStdinDestroyed = false;

    const spawnFn = (command, args) => {
      if (command === 'git' && args.includes('cat-file')) {
        const child = new EventEmitter();
        child.stdout = new PassThrough();
        child.stderr = new PassThrough();
        child.kill = () => {};
        queueMicrotask(() => child.emit('close', 0, null));
        return child;
      }
      if (command === 'tar') {
        const child = new EventEmitter();
        const stdin = new Writable({
          write(_chunk, _enc, cb) {
            cb();
          },
        });
        const origEnd = stdin.end.bind(stdin);
        stdin.end = (...endArgs) => {
          tarStdinEnded = true;
          return origEnd(...endArgs);
        };
        const origDestroy = stdin.destroy.bind(stdin);
        stdin.destroy = (...destroyArgs) => {
          tarStdinDestroyed = true;
          return origDestroy(...destroyArgs);
        };
        child.stdin = stdin;
        child.kill = () => { tarKilled = true; };
        if (failingChild === 'tar') {
          setImmediate(() => child.emit('error', Object.assign(new Error('spawn tar ENOENT'), { code: 'ENOENT' })));
        }
        return child;
      }
      if (command === 'git' && args.includes('archive')) {
        const child = new EventEmitter();
        child.stdout = new PassThrough();
        child.kill = () => { gitKilled = true; };
        if (failingChild === 'git') {
          setImmediate(() => child.emit('error', Object.assign(new Error('spawn git ENOENT'), { code: 'ENOENT' })));
        }
        return child;
      }
      throw new Error(`unexpected spawn ${command}`);
    };

    await assert.rejects(
      extractPinFromGitArchive(root, 'deadbeefdeadbeefdeadbeefdeadbeefdeadbeef', destDir, spawnFn),
      new RegExp(`spawn ${failingChild} ENOENT`),
    );

    assert.equal(tarStdinEnded, true);
    assert.equal(tarStdinDestroyed, true);
    if (failingChild === 'git') {
      assert.equal(tarKilled, true);
      assert.equal(gitKilled, false);
    } else {
      assert.equal(gitKilled, true);
      assert.equal(tarKilled, false);
    }
    await assert.rejects(access(destDir), /ENOENT/);
  }
});

test('runPinRollback returns false when previous === failedSha', async (t) => {
  const layout = pinTree(t, { currentSha: 'same1111', previousSha: 'same1111' });
  const state = { issues: [] };
  const inbox = openInbox(layout.workspace);

  const rolled = await runPinRollback({
    workspace: layout.workspace,
    releasesRoot: layout.releases,
    failedSha: 'same1111',
    forge: forgeStub({ ...state, head: 'ignored' }),
    inbox,
  });

  assert.equal(rolled, false);
  assert.equal(state.issues.length, 0);
  assert.equal(inbox.rows().some((row) => row.kind === 'upgrade_rollback'), false);
});

test('symlink-swap failure preserves active and previous in activateInstalledPin, runUpgradeOneShot, and runPinRollback', async (t) => {
  // 1. activateInstalledPin
  {
    const releases = mkdtempSync(join(tmpdir(), 'rt-swap-fail-act-'));
    t.after(() => rmSync(releases, { recursive: true, force: true }));
    await writeActiveSha(releases, 'aaa1111');
    // Force rename(tmp, current) to fail by making current a non-empty directory
    mkdirSync(join(releases, CURRENT_LINK, 'blocker'), { recursive: true });

    await assert.rejects(activateInstalledPin(releases, 'bbb2222'));
    assert.equal(await readActiveSha(releases), 'aaa1111');
    assert.equal(await readPreviousSha(releases), null);
    assert.deepEqual(
      readdirSync(releases).filter((name) => name.startsWith('.current.tmp-')),
      [],
    );
  }

  // 2. runUpgradeOneShot
  {
    const layout = pinTree(t, { currentSha: 'aaa1111' });
    // Replace current symlink with a non-empty directory so swapCurrentSymlink fails
    rmSync(join(layout.releases, CURRENT_LINK), { force: true });
    mkdirSync(join(layout.releases, CURRENT_LINK, 'blocker'), { recursive: true });
    const state = { head: 'bbb2222', doctorOk: true, smokeOk: true, installs: [], removed: [], issues: [] };
    const dest = candidateInstallDir(layout.releases, 'bbb2222');

    const outcome = await runUpgradeOneShot({
      workspace: layout.workspace,
      entryPath: layout.entryPath,
      settings: { ...VALID_SETTINGS, upgrade: { follow: true } },
      releasesRoot: layout.releases,
      pinnedSha: layout.currentSha,
      forge: forgeStub(state),
      hooks: hooksStub(state),
    });

    assert.equal(outcome, 'failed');
    assert.equal(await readActiveSha(layout.releases), 'aaa1111');
    assert.equal(await readPreviousSha(layout.releases), null);
    assert.equal(state.removed.length, 1);
    assert.equal(state.removed[0], dest);
    await assert.rejects(access(dest), /ENOENT/);
    assert.deepEqual(
      readdirSync(layout.releases).filter((name) => name.startsWith('.current.tmp-')),
      [],
    );
  }

  // 3. runPinRollback
  {
    const layout = pinTree(t, { currentSha: 'newbad99', previousSha: 'good8888' });
    rmSync(join(layout.releases, CURRENT_LINK), { force: true });
    mkdirSync(join(layout.releases, CURRENT_LINK, 'blocker'), { recursive: true });

    await assert.rejects(runPinRollback({
      workspace: layout.workspace,
      releasesRoot: layout.releases,
      failedSha: 'newbad99',
    }));
    assert.equal(await readActiveSha(layout.releases), 'newbad99');
    assert.deepEqual(
      readdirSync(layout.releases).filter((name) => name.startsWith('.current.tmp-')),
      [],
    );
  }
});

test('atomic writes leave no temp files on success or failure and concurrent swapCurrentSymlink calls do not collide', async (t) => {
  const releases = mkdtempSync(join(tmpdir(), 'rt-atomic-rel-'));
  const workspace = mkdtempSync(join(tmpdir(), 'rt-atomic-ws-'));
  t.after(() => {
    rmSync(releases, { recursive: true, force: true });
    rmSync(workspace, { recursive: true, force: true });
  });

  // Success paths leave no temp files
  await writeActiveSha(releases, 'sha1111');
  await writePreviousSha(releases, 'sha0000');
  assert.equal(await readActiveSha(releases), 'sha1111');
  assert.equal(await readPreviousSha(releases), 'sha0000');
  assert.deepEqual(
    readdirSync(releases).filter((name) => name.includes('.tmp-')),
    [],
  );

  const count = await recordSupervisedStart(workspace, Date.now());
  assert.equal(count, 1);
  assert.deepEqual(
    readdirSync(dirname(supervisedStartsPath(workspace))).filter((name) => name.includes('.tmp-')),
    [],
  );

  // Concurrent swapCurrentSymlink calls in the same process do not collide
  await Promise.all([
    swapCurrentSymlink(releases, 'sha1111'),
    swapCurrentSymlink(releases, 'sha2222'),
    swapCurrentSymlink(releases, 'sha3333'),
  ]);
  assert.ok(['sha1111', 'sha2222', 'sha3333'].includes(readlinkSync(join(releases, CURRENT_LINK))));
  assert.deepEqual(
    readdirSync(releases).filter((name) => name.includes('.tmp-')),
    [],
  );

  // Failure paths clean up temp files
  const failRoot = mkdtempSync(join(tmpdir(), 'rt-atomic-fail-'));
  t.after(() => rmSync(failRoot, { recursive: true, force: true }));
  mkdirSync(join(failRoot, 'active', 'blocker'), { recursive: true });
  mkdirSync(join(failRoot, 'previous', 'blocker'), { recursive: true });
  await assert.rejects(writeActiveSha(failRoot, 'sha9999'));
  await assert.rejects(writePreviousSha(failRoot, 'sha8888'));
  assert.deepEqual(
    readdirSync(failRoot).filter((name) => name.includes('.tmp-')),
    [],
  );

  const failWs = mkdtempSync(join(tmpdir(), 'rt-atomic-ws-fail-'));
  t.after(() => rmSync(failWs, { recursive: true, force: true }));
  const startsFile = supervisedStartsPath(failWs);
  mkdirSync(join(startsFile, 'blocker'), { recursive: true });
  await assert.rejects(recordSupervisedStart(failWs, Date.now()));
  assert.deepEqual(
    readdirSync(dirname(startsFile)).filter((name) => name.includes('.tmp-')),
    [],
  );
});

test('unsafe release SHAs are rejected by release helpers and ignored on read', async (t) => {
  const releases = mkdtempSync(join(tmpdir(), 'rt-unsafe-sha-'));
  const destDir = join(releases, 'keep-me');
  mkdirSync(destDir, { recursive: true });
  t.after(() => rmSync(releases, { recursive: true, force: true }));

  const unsafeShas = [
    '',
    '   ',
    '.',
    '..',
    CURRENT_LINK,
    'a/b',
    'a\\b',
    '../evil',
    'sha\0nul',
    'sha space',
    'sha\nnewline',
    '-u',
    '--upload-pack=evil',
  ];

  let spawnCalled = false;
  const neverSpawn = () => {
    spawnCalled = true;
    throw new Error('spawn should not be called');
  };

  for (const bad of unsafeShas) {
    assert.throws(() => candidateInstallDir(releases, bad), /unsafe release sha/);
    await assert.rejects(swapCurrentSymlink(releases, bad), /unsafe release sha/);
    await assert.rejects(writeActiveSha(releases, bad), /unsafe release sha/);
    await assert.rejects(writePreviousSha(releases, bad), /unsafe release sha/);
    await assert.rejects(activateInstalledPin(releases, bad), /unsafe release sha/);
    await assert.rejects(extractPinFromGitArchive(releases, bad, destDir, neverSpawn), /unsafe release sha/);

    writeFileSync(join(releases, 'active'), `${bad}\n`);
    writeFileSync(join(releases, 'previous'), `${bad}\n`);
    assert.equal(await readActiveSha(releases), null);
    assert.equal(await readPreviousSha(releases), null);
  }

  assert.equal(spawnCalled, false);
  await access(destDir);
});

test('runUpgradeOneShot returns skipped on unsafe defaultBranchHead without mutating files or journal', async (t) => {
  for (const badHead of ['', '   ', '.', '..', CURRENT_LINK, '../evil', 'a/b', 'a\\b', 'bad\0sha', 'bad sha', '-flag']) {
    const layout = pinTree(t, { currentSha: 'good8888', previousSha: 'prev0000' });
    const state = { head: badHead, doctorOk: true, smokeOk: true, installs: [], removed: [], issues: [] };
    const inbox = openInbox(layout.workspace);

    const outcome = await runUpgradeOneShot({
      workspace: layout.workspace,
      entryPath: layout.entryPath,
      settings: { ...VALID_SETTINGS, upgrade: { follow: true } },
      releasesRoot: layout.releases,
      pinnedSha: layout.currentSha,
      forge: forgeStub(state),
      hooks: hooksStub(state),
      inbox,
    });

    assert.equal(outcome, 'skipped');
    assert.equal(state.installs.length, 0);
    assert.equal(state.removed.length, 0);
    assert.equal(state.issues.length, 0);
    assert.equal(inbox.rows().length, 0);
    assert.equal(await readActiveSha(layout.releases), 'good8888');
    assert.equal(await readPreviousSha(layout.releases), 'prev0000');
    assert.equal(readlinkSync(join(layout.releases, CURRENT_LINK)), 'good8888');
  }
});

test('recordSupervisedStart ignores whitespace-only and non-finite lines and rejects non-finite now', async (t) => {
  const workspace = mkdtempSync(join(tmpdir(), 'rt-starts-finite-'));
  t.after(() => rmSync(workspace, { recursive: true, force: true }));
  const startsFile = supervisedStartsPath(workspace);
  mkdirSync(dirname(startsFile), { recursive: true });

  const now = 1_000_000;
  writeFileSync(
    startsFile,
    [
      '',
      '   ',
      '\t',
      'Infinity',
      '-Infinity',
      'NaN',
      'not-a-number',
      `  ${now - 10_000}  `,
    ].join('\n'),
  );

  const count = await recordSupervisedStart(workspace, now);
  assert.equal(count, 2);
  assert.equal(readFileSync(startsFile, 'utf8'), `${now - 10_000}\n${now}\n`);

  for (const badNow of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
    await assert.rejects(recordSupervisedStart(workspace, badNow), /non-finite timestamp/);
  }
  assert.equal(readFileSync(startsFile, 'utf8'), `${now - 10_000}\n${now}\n`);
});

test('runUpgradeOneShot skips writePreviousSha for unsafe pinnedSha and restores current symlink on post-swap failure', async (t) => {
  // 1. Unsafe pinnedSha values do not throw or overwrite previous
  for (const unsafePinned of ['', CURRENT_LINK, '../escape']) {
    const layout = pinTree(t, { currentSha: 'aaa1111', previousSha: 'zzz0000' });
    const state = { head: 'bbb2222', doctorOk: true, smokeOk: true, installs: [], removed: [], issues: [] };
    const outcome = await runUpgradeOneShot({
      workspace: layout.workspace,
      entryPath: layout.entryPath,
      settings: { ...VALID_SETTINGS, upgrade: { follow: true } },
      releasesRoot: layout.releases,
      pinnedSha: unsafePinned,
      forge: forgeStub(state),
      hooks: hooksStub(state),
    });

    assert.equal(outcome, 'upgraded');
    assert.equal(await readActiveSha(layout.releases), 'bbb2222');
    assert.equal(await readPreviousSha(layout.releases), 'zzz0000');
    assert.equal(readlinkSync(join(layout.releases, CURRENT_LINK)), 'bbb2222');
  }

  // 2. Post-swap activation failure (writeActiveSha fails) restores current symlink before removing destDir
  {
    const layout = pinTree(t, { currentSha: 'aaa1111', previousSha: 'zzz0000' });
    // Replace active file with a non-empty directory so writeActiveSha fails after swapCurrentSymlink
    rmSync(join(layout.releases, 'active'), { force: true });
    mkdirSync(join(layout.releases, 'active', 'blocker'), { recursive: true });
    const state = { head: 'bbb2222', doctorOk: true, smokeOk: true, installs: [], removed: [], issues: [] };
    const dest = candidateInstallDir(layout.releases, 'bbb2222');

    const outcome = await runUpgradeOneShot({
      workspace: layout.workspace,
      entryPath: layout.entryPath,
      settings: { ...VALID_SETTINGS, upgrade: { follow: true } },
      releasesRoot: layout.releases,
      pinnedSha: layout.currentSha,
      forge: forgeStub(state),
      hooks: hooksStub(state),
    });

    assert.equal(outcome, 'failed');
    assert.equal(readlinkSync(join(layout.releases, CURRENT_LINK)), 'aaa1111');
    assert.equal(state.removed.length, 1);
    assert.equal(state.removed[0], dest);
    await assert.rejects(access(dest), /ENOENT/);
    assert.equal(state.issues.length, 1);
  }
});

test('recordSupervisedStart drops future timestamps strictly greater than now', async (t) => {
  const workspace = mkdtempSync(join(tmpdir(), 'rt-starts-future-'));
  t.after(() => rmSync(workspace, { recursive: true, force: true }));
  const startsFile = supervisedStartsPath(workspace);
  mkdirSync(dirname(startsFile), { recursive: true });

  const now = 2_000_000;
  writeFileSync(
    startsFile,
    [
      now - 10_000,
      now,
      now + 1,
      now + 60_000,
    ].join('\n') + '\n',
  );

  const count = await recordSupervisedStart(workspace, now);
  assert.equal(count, 3);
  assert.equal(readFileSync(startsFile, 'utf8'), `${now - 10_000}\n${now}\n${now}\n`);
});

test('extractPinFromGitArchive preserves slash-containing default branch name from origin/HEAD', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'rt-pin-slash-branch-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const destDir = join(root, 'releases', 'candidate');
  const targetSha = 'abcdef0123456789abcdef0123456789abcdef01';
  const fetchedBranches = [];

  const spawnFn = (command, args) => {
    const child = new EventEmitter();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.kill = () => {};

    if (command === 'git' && args.includes('cat-file')) {
      queueMicrotask(() => child.emit('close', 1, null));
      return child;
    }
    if (command === 'git' && args.includes('symbolic-ref')) {
      queueMicrotask(() => {
        child.stdout.write('refs/remotes/origin/release/v1\n');
        child.stdout.end();
        child.emit('close', 0, null);
      });
      return child;
    }
    if (command === 'git' && args.includes('fetch')) {
      const ref = args[args.length - 1];
      fetchedBranches.push(ref);
      queueMicrotask(() => child.emit('close', 1, null));
      return child;
    }
    throw new Error(`unexpected spawn ${command} ${args.join(' ')}`);
  };

  await assert.rejects(
    extractPinFromGitArchive(root, targetSha, destDir, spawnFn),
    /install: git object .* not found/,
  );
  assert.deepEqual(fetchedBranches, [targetSha, 'release/v1']);
});

test('resolvePinnedSha and pinInstallIsCurrent reject unsafe current symlink basenames', async (t) => {
  const releases = mkdtempSync(join(tmpdir(), 'rt-pin-symlink-'));
  t.after(() => rmSync(releases, { recursive: true, force: true }));
  const entryPath = unitEntryPath(releases);
  const sha = 'abc1234';
  mkdirSync(join(releases, sha, 'bin'), { recursive: true });
  writeFileSync(join(releases, sha, PACKAGE_BIN), '#!/usr/bin/env node\n');

  for (const bad of [null, undefined, '', '   ', '.', '..', CURRENT_LINK, '-flag', 'sha space', 'a/b', 'sha\nname']) {
    assert.equal(await pinInstallIsCurrent(releases, bad), false);
  }

  writeFileSync(join(releases, 'active'), `${sha}\n`);
  for (const badTarget of ['.', '..', CURRENT_LINK, '-evil', '/tmp/-flag', 'nested/current', 'sha space']) {
    rmSync(join(releases, CURRENT_LINK), { force: true });
    symlinkSync(badTarget, join(releases, CURRENT_LINK));
    assert.equal(await resolvePinnedSha(entryPath, releases), sha);
    rmSync(join(releases, 'active'), { force: true });
    assert.equal(await resolvePinnedSha(entryPath, releases), CURRENT_LINK);
    assert.equal(await pinInstallIsCurrent(releases, sha), false);
    writeFileSync(join(releases, 'active'), `${sha}\n`);
    assert.equal(await pinInstallIsCurrent(releases, sha), false);
  }

  rmSync(join(releases, CURRENT_LINK), { force: true });
  symlinkSync(`nested/${sha}`, join(releases, CURRENT_LINK));
  rmSync(join(releases, 'active'), { force: true });
  assert.equal(await resolvePinnedSha(entryPath, releases), sha);
  writeFileSync(join(releases, 'active'), `${sha}\n`);
  assert.equal(await pinInstallIsCurrent(releases, sha), true);
});

test('extractPinFromGitArchive ignores blank or unsafe default branch names', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'rt-pin-unsafe-branch-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const targetSha = 'abcdef0123456789abcdef0123456789abcdef01';
  let caseId = 0;

  async function fetchedBranch(explicit, symbolicStdout, symbolicCode = 0) {
    const calls = [];
    const destDir = join(root, 'dest', String(caseId++));
    const spawnFn = (command, args) => {
      calls.push([command, ...args]);
      const child = new EventEmitter();
      child.stdout = new PassThrough();
      child.stderr = new PassThrough();
      child.kill = () => {};
      if (command === 'git' && args.includes('cat-file')) {
        queueMicrotask(() => child.emit('close', 1, null));
        return child;
      }
      if (command === 'git' && args.includes('symbolic-ref')) {
        queueMicrotask(() => {
          if (symbolicStdout != null) {
            child.stdout.write(symbolicStdout);
            child.stdout.end();
          }
          child.emit('close', symbolicCode, null);
        });
        return child;
      }
      if (command === 'git' && args.includes('fetch')) {
        queueMicrotask(() => child.emit('close', 1, null));
        return child;
      }
      throw new Error(`unexpected spawn ${command} ${args.join(' ')}`);
    };
    await assert.rejects(
      extractPinFromGitArchive(root, targetSha, destDir, spawnFn, { defaultBranch: explicit }),
      /install: git object .* not found/,
    );
    const fetches = calls.filter((args) => args[0] === 'git' && args.includes('fetch')).map((args) => args.at(-1));
    return {
      fetches,
      sawSymbolic: calls.some((args) => args.includes('symbolic-ref')),
    };
  }

  const slash = await fetchedBranch('   ', 'refs/remotes/origin/release/v1\n');
  assert.equal(slash.sawSymbolic, true);
  assert.deepEqual(slash.fetches, [targetSha, 'release/v1']);

  for (const explicit of ['-evil', '--upload-pack=evil', 'bad branch', 'bad\nbranch', 'bad\u0001name', '\t']) {
    const fallen = await fetchedBranch(explicit, 'refs/remotes/origin/release/v1\n');
    assert.equal(fallen.sawSymbolic, true, explicit);
    assert.deepEqual(fallen.fetches, [targetSha, 'release/v1']);
  }

  const trimmed = await fetchedBranch('  release/v1  ', 'refs/remotes/origin/main\n');
  assert.equal(trimmed.sawSymbolic, false);
  assert.deepEqual(trimmed.fetches, [targetSha, 'release/v1']);

  for (const symbolic of [
    'refs/remotes/origin/-evil\n',
    'refs/remotes/origin/--upload-pack=evil\n',
    'refs/remotes/origin/bad name\n',
    'refs/remotes/origin/bad\nname\n',
    'refs/remotes/origin/bad\u0001name\n',
    'refs/remotes/origin/\n',
    '-evil\n',
    'refs/heads/-evil\n',
    '',
  ]) {
    const fallen = await fetchedBranch(undefined, symbolic);
    assert.equal(fallen.sawSymbolic, true, JSON.stringify(symbolic));
    assert.deepEqual(fallen.fetches, [targetSha, 'main']);
  }

  const missingSym = await fetchedBranch('   ', '', 1);
  assert.equal(missingSym.sawSymbolic, true);
  assert.deepEqual(missingSym.fetches, [targetSha, 'main']);
});
const BAD_PATHS = [undefined, null, '', '   ', '\t\n', 'bad\0path', '\0', Symbol('path'), 1, true, false, 1n, Object.create(null)];
const BAD_SHAS = [undefined, null, '', '   ', '.', '..', CURRENT_LINK, '-flag', 'sha\0nul', 'a/b', 'sha space', Symbol('sha'), 1n, 1, true, Object.create(null)];
const SAFE_SHA = 'abc1234';

function assertUnsafeSha(err) {
  assert.equal(err instanceof Error, true);
  assert.equal(err instanceof TypeError, false);
  assert.match(err.message, /unsafe release sha/);
  assert.equal(err.message.includes('\0'), false);
  return true;
}

test('release sha helpers format Symbol, BigInt, and null-prototype values without throwing', () => {
  assert.equal(isSafeReleaseSha(SAFE_SHA), true);
  assert.equal(isSafeReleaseSha('a'.repeat(40)), true);
  for (const bad of BAD_SHAS) {
    assert.equal(isSafeReleaseSha(bad), false);
    assert.throws(() => upgradeJournalId(bad), assertUnsafeSha);
    assert.throws(() => rollbackJournalId(bad), assertUnsafeSha);
    if (bad != null) assert.throws(() => rollbackJournalId(SAFE_SHA, bad), assertUnsafeSha);
    assert.throws(() => candidateInstallDir('/tmp/releases', bad), assertUnsafeSha);
  }
  assert.equal(upgradeJournalId(SAFE_SHA), `upgrade:${SAFE_SHA}`);
  assert.equal(rollbackJournalId(SAFE_SHA), `upgrade:rollback:${SAFE_SHA}`);
  assert.equal(rollbackJournalId(SAFE_SHA, null), `upgrade:rollback:${SAFE_SHA}`);
  assert.equal(rollbackJournalId(SAFE_SHA, undefined), `upgrade:rollback:${SAFE_SHA}`);
});

test('path helpers reject non-string, blank, NUL, and Symbol inputs before touching git or the filesystem', async (t) => {
  const releases = mkdtempSync(join(tmpdir(), 'rt-up-paths-'));
  t.after(() => rmSync(releases, { recursive: true, force: true }));
  const marker = join(releases, 'keep');
  writeFileSync(marker, 'stay');

  for (const bad of BAD_PATHS) {
    assert.throws(() => releasesRootForEntry(bad), /entryPath must be a non-blank string without NUL/);
    assert.throws(() => unitEntryPath(bad), /releasesRoot must be a non-blank string without NUL/);
    assert.throws(() => candidateInstallDir(bad, SAFE_SHA), /releasesRoot must be a non-blank string without NUL/);
    assert.throws(() => candidateEntryPath(bad, SAFE_SHA), /releasesRoot must be a non-blank string without NUL/);
    assert.throws(() => supervisedStartsPath(bad), /workspace must be a non-blank string without NUL/);
    await assert.rejects(readActiveSha(bad), /releasesRoot must be a non-blank string without NUL/);
    await assert.rejects(readPreviousSha(bad), /releasesRoot must be a non-blank string without NUL/);
    await assert.rejects(writeActiveSha(bad, SAFE_SHA), /releasesRoot must be a non-blank string without NUL/);
    await assert.rejects(writePreviousSha(bad, SAFE_SHA), /releasesRoot must be a non-blank string without NUL/);
    await assert.rejects(resolvePinnedSha(bad, releases), /entryPath must be a non-blank string without NUL/);
    await assert.rejects(resolvePinnedSha(join(releases, 'current', PACKAGE_BIN), bad), /releasesRoot must be a non-blank string without NUL/);
    await assert.rejects(resolveRunningPin(bad), /entryPath must be a non-blank string without NUL/);
    await assert.rejects(swapCurrentSymlink(bad, SAFE_SHA), /releasesRoot must be a non-blank string without NUL/);
    await assert.rejects(pinInstallIsCurrent(bad, SAFE_SHA), /releasesRoot must be a non-blank string without NUL/);
    await assert.rejects(pinInstallIsCurrent(bad, null), /releasesRoot must be a non-blank string without NUL/);
    await assert.rejects(pruneOldReleases(bad), /releasesRoot must be a non-blank string without NUL/);
    await assert.rejects(activateInstalledPin(bad, SAFE_SHA), /releasesRoot must be a non-blank string without NUL/);
    await assert.rejects(recordSupervisedStart(bad, 1), /workspace must be a non-blank string without NUL/);
    await assert.rejects(resetSupervisedStarts(bad), /workspace must be a non-blank string without NUL/);
    await assert.rejects(extractPinFromGitArchive(bad, SAFE_SHA, join(releases, 'dest'), () => {}), /repoRoot must be a non-blank string without NUL/);
    await assert.rejects(extractPinFromGitArchive(releases, SAFE_SHA, bad, () => {}), /destDir must be a non-blank string without NUL/);
  }

  assert.equal(readFileSync(marker, 'utf8'), 'stay');
  assert.equal(await pinInstallIsCurrent(releases, null), false);
  assert.equal(await pinInstallIsCurrent(releases, undefined), false);
  assert.equal(await pinInstallIsCurrent(releases, Symbol('sha')), false);
  assert.equal(await pinInstallIsCurrent(releases, Object.create(null)), false);
  assert.equal(await pinInstallIsCurrent(releases, 1n), false);
});

test('defaultReleasesRoot ignores nullish env, non-strings, and NUL overrides', () => {
  const missingHome = mkdtempSync(join(tmpdir(), 'rt-rel-guard-'));
  try {
    const expected = defaultReleasesRoot(missingHome, {});
    for (const env of [null, 'env', 1, true, Symbol('env'), 1n, []]) {
      assert.equal(defaultReleasesRoot(missingHome, env), expected);
    }
    const nullProto = Object.create(null);
    nullProto.SOLOSTEWARD_RELEASES_DIR = '/opt/from-null-proto';
    assert.equal(defaultReleasesRoot(missingHome, nullProto), '/opt/from-null-proto');

    const throwing = {};
    Object.defineProperty(throwing, 'SOLOSTEWARD_RELEASES_DIR', {
      get() { throw Symbol('env'); },
    });
    throwing.ROUNDTABLE_RELEASES_DIR = '/opt/rt/fallback';
    assert.equal(defaultReleasesRoot(missingHome, throwing), '/opt/rt/fallback');

    assert.equal(
      defaultReleasesRoot(missingHome, {
        SOLOSTEWARD_RELEASES_DIR: 'bad\0dir',
        ROUNDTABLE_RELEASES_DIR: 12,
        XDG_DATA_HOME: Symbol('xdg'),
      }),
      expected,
    );
    assert.equal(
      defaultReleasesRoot(missingHome, { XDG_DATA_HOME: '/var/data\0' }),
      expected,
    );
    assert.equal(
      defaultReleasesRoot(missingHome, { SOLOSTEWARD_RELEASES_DIR: '  /opt/ss/releases  ' }),
      '/opt/ss/releases',
    );
    for (const home of [null, undefined, Symbol('home'), 1, Object.create(null), 'bad\0home', '', '   ']) {
      assert.equal(defaultReleasesRoot(home, {}), defaultReleasesRoot(homedir(), {}));
    }
  } finally {
    rmSync(missingHome, { recursive: true, force: true });
  }
});

test('pruneOldReleases accepts nullish and null-prototype options and rejects non-objects', async (t) => {
  const releases = mkdtempSync(join(tmpdir(), 'rt-prune-guard-'));
  t.after(() => rmSync(releases, { recursive: true, force: true }));
  assert.deepEqual(await pruneOldReleases(releases, null), []);
  assert.deepEqual(await pruneOldReleases(releases, undefined), []);
  const nullProto = Object.create(null);
  nullProto.keepRecent = 1;
  assert.deepEqual(await pruneOldReleases(releases, nullProto), []);
  const symbolKeep = Object.create(null);
  symbolKeep.keepRecent = Symbol('keep');
  assert.deepEqual(await pruneOldReleases(releases, symbolKeep), []);
  const hostile = Object.create(null);
  Object.defineProperty(hostile, 'keepRecent', { get() { throw Symbol('keep'); } });
  await assert.rejects(pruneOldReleases(releases, hostile), /keepRecent is malformed/);
  for (const options of [Symbol('opts'), 1, 'opts', true, 1n]) {
    await assert.rejects(pruneOldReleases(releases, options), /options must be an object/);
  }
});

test('extractPinFromGitArchive rejects unsafe repo, dest, spawn, and branch args before deleting dest', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'rt-extract-guard-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const destDir = join(root, 'dest');
  mkdirSync(destDir, { recursive: true });
  writeFileSync(join(destDir, 'keep'), 'stay');
  const sha = 'abcdef0123456789abcdef0123456789abcdef01';
  let spawned = false;
  const spawnFn = () => {
    spawned = true;
    throw new Error('spawn should not be called');
  };

  await assert.rejects(extractPinFromGitArchive('-repo', sha, destDir, spawnFn), /repoRoot must not start with a dash/);
  await assert.rejects(extractPinFromGitArchive(root, sha, '-dest', spawnFn), /destDir must not start with a dash/);
  await assert.rejects(extractPinFromGitArchive(`${root}\n../evil`, sha, destDir, spawnFn), /repoRoot must not start with a dash or contain control/);
  await assert.rejects(extractPinFromGitArchive(root, sha, destDir, null), /spawnFn must be a function/);
  await assert.rejects(extractPinFromGitArchive(root, sha, destDir, Symbol('spawn')), /spawnFn must be a function/);
  await assert.rejects(extractPinFromGitArchive(root, sha, destDir, spawnFn, Symbol('opts')), /options must be an object/);
  await assert.rejects(extractPinFromGitArchive(root, sha, destDir, spawnFn, 1), /options must be an object/);
  const nullProto = Object.create(null);
  nullProto.defaultBranch = Symbol('branch');
  await assert.rejects(
    extractPinFromGitArchive(root, sha, destDir, spawnFn, nullProto),
    /options\.defaultBranch must be a string/,
  );
  await assert.rejects(
    extractPinFromGitArchive(root, sha, destDir, spawnFn, { defaultBranch: 1n }),
    /options\.defaultBranch must be a string/,
  );
  assert.equal(spawned, false);
  assert.equal(readFileSync(join(destDir, 'keep'), 'utf8'), 'stay');

  const calls = [];
  const fallingSpawn = (command, args) => {
    calls.push([command, ...args]);
    const child = new EventEmitter();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.kill = () => {};
    child.on = child.on.bind(child);
    if (command === 'git' && args.includes('cat-file')) {
      queueMicrotask(() => child.emit('close', 1, null));
      return child;
    }
    if (command === 'git' && args.includes('symbolic-ref')) {
      queueMicrotask(() => {
        child.stdout.write('refs/remotes/origin/release/v1\n');
        child.stdout.end();
        child.emit('close', 0, null);
      });
      return child;
    }
    if (command === 'git' && args.includes('fetch')) {
      queueMicrotask(() => child.emit('close', 1, null));
      return child;
    }
    throw new Error(`unexpected spawn ${command}`);
  };
  const branchOpts = Object.create(null);
  branchOpts.defaultBranch = '  release/v1  ';
  await assert.rejects(
    extractPinFromGitArchive(root, sha, join(root, 'out'), fallingSpawn, branchOpts),
    /install: git object .* not found/,
  );
  const fetches = calls.filter((args) => args.includes('fetch')).map((args) => args.at(-1));
  assert.deepEqual(fetches, [sha, 'release/v1']);
  assert.equal(calls.some((args) => args[1] === '-C' && args[2] === root), true);
  assert.equal(calls.some((args) => args.includes('--upload-pack=evil') || args.includes('-evil')), false);
});

test('runUpgradeOneShot and runPinRollback guard malformed deps, callbacks, and non-Error throws', async (t) => {
  const layout = pinTree(t, { currentSha: SAFE_SHA, previousSha: 'prev0001' });
  const base = {
    workspace: layout.workspace,
    entryPath: layout.entryPath,
    settings: { ...VALID_SETTINGS, upgrade: { follow: true } },
    releasesRoot: layout.releases,
    pinnedSha: layout.currentSha,
    forge: forgeStub({ head: 'bbb2222', issues: [] }),
    hooks: hooksStub({ doctorOk: true, smokeOk: true, installs: [], removed: [] }),
  };

  for (const deps of [null, undefined, 'deps', 1, Symbol('deps'), 1n, []]) {
    await assert.rejects(runUpgradeOneShot(deps), /deps must be an object/);
    await assert.rejects(runPinRollback(deps), /deps must be an object/);
  }
  await assert.rejects(runUpgradeOneShot({ ...base, settings: null }), /deps\.settings must be an object/);
  await assert.rejects(runUpgradeOneShot({ ...base, settings: { upgrade: null } }), /deps\.settings\.upgrade must be an object/);
  await assert.rejects(runUpgradeOneShot({ ...base, settings: Object.create(null) }), /deps\.settings\.upgrade must be an object/);
  assert.equal(await runUpgradeOneShot({ ...base, settings: { upgrade: { follow: false } } }), 'skipped');
  assert.equal(await runUpgradeOneShot({ ...base, settings: { upgrade: { follow: Symbol('yes') } } }), 'skipped');
  await assert.rejects(runUpgradeOneShot({ ...base, workspace: 'bad\0' }), /workspace must be a non-blank string without NUL/);
  await assert.rejects(runUpgradeOneShot({ ...base, entryPath: Symbol('entry') }), /entryPath must be a non-blank string without NUL/);
  await assert.rejects(runUpgradeOneShot({ ...base, releasesRoot: '   ' }), /releasesRoot must be a non-blank string without NUL/);
  await assert.rejects(runUpgradeOneShot({ ...base, forge: null }), /deps\.forge must be an object/);
  await assert.rejects(runUpgradeOneShot({ ...base, forge: { createIssue() {} } }), /forge\.defaultBranchHead must be a function/);
  await assert.rejects(runUpgradeOneShot({ ...base, forge: { defaultBranchHead() {}, createIssue: Symbol('issue') } }), /forge\.createIssue must be a function/);
  await assert.rejects(runUpgradeOneShot({ ...base, hooks: Object.create(null) }), /hooks\.installCandidate must be a function/);
  await assert.rejects(runUpgradeOneShot({ ...base, inbox: { applied() {} } }), /inbox\.row must be a function/);

  const symbolState = { head: 'ccc3333', issues: [], installs: [], removed: [] };
  const symbolHooks = hooksStub({ ...symbolState, doctorOk: true, smokeOk: true });
  symbolHooks.installCandidate = async () => { throw Symbol('boom'); };
  const symbolOutcome = await runUpgradeOneShot({
    ...base,
    forge: forgeStub(symbolState),
    hooks: symbolHooks,
  });
  assert.equal(symbolOutcome, 'failed');
  assert.match(symbolState.issues[0].body, /Symbol\(boom\)/);
  assert.equal(symbolState.issues[0].body.includes('\0'), false);

  const nullProtoState = { head: 'ddd4444', issues: [], installs: [], removed: [] };
  const nullProtoHooks = hooksStub({ ...nullProtoState, doctorOk: true, smokeOk: true });
  nullProtoHooks.runDoctor = async () => { throw Object.create(null); };
  const nullProtoOutcome = await runUpgradeOneShot({
    ...base,
    forge: forgeStub(nullProtoState),
    hooks: nullProtoHooks,
  });
  assert.equal(nullProtoOutcome, 'failed');
  assert.match(nullProtoState.issues[0].body, /\[object Object\]/);

  const hostileDeps = Object.create(null);
  Object.defineProperty(hostileDeps, 'settings', { get() { throw Symbol('settings'); } });
  await assert.rejects(runUpgradeOneShot(hostileDeps), /settings is malformed/);

  assert.equal(await runPinRollback({ ...base, failedSha: Symbol('sha') }), false);
  assert.equal(await runPinRollback({ ...base, failedSha: null }), false);
  assert.equal(await runPinRollback({ ...base, failedSha: '../evil' }), false);
  assert.equal(await runPinRollback({ ...base, failedSha: '' }), false);
  assert.equal(await readActiveSha(layout.releases), SAFE_SHA);
  await assert.rejects(runPinRollback({ ...base, failedSha: 'bad9999', workspace: Symbol('ws') }), /workspace must be a non-blank string without NUL/);
  await assert.rejects(runPinRollback({ ...base, failedSha: 'bad9999', forge: { createIssue: 'nope' } }), /forge\.createIssue must be a function/);
  await assert.rejects(runPinRollback({ ...base, failedSha: 'bad9999', forge: Symbol('forge') }), /deps\.forge must be an object/);
  const rolled = await runPinRollback({
    workspace: layout.workspace,
    releasesRoot: layout.releases,
    failedSha: 'bad9999',
    forge: Object.assign(Object.create(null), forgeStub({ issues: [], head: 'ignored' })),
  });
  assert.equal(rolled, true);
  assert.equal(await readActiveSha(layout.releases), 'prev0001');
});

test('supervised start helpers reject Symbol timestamps and non-finite limits without throwing', async (t) => {
  const workspace = mkdtempSync(join(tmpdir(), 'rt-starts-guard-'));
  t.after(() => rmSync(workspace, { recursive: true, force: true }));
  for (const now of [Symbol('now'), Object.create(null), 1n, Number.NaN, Number.POSITIVE_INFINITY, '1', null]) {
    await assert.rejects(recordSupervisedStart(workspace, now), (err) => {
      assert.match(err.message, /non-finite timestamp/);
      assert.equal(err.message.includes('\0'), false);
      assert.doesNotMatch(err.message, /Cannot convert/);
      return true;
    });
  }
  assert.equal(await recordSupervisedStart(workspace, 10), 1);
  for (const starts of [Symbol('n'), Object.create(null), 1n, Number.NaN, Number.POSITIVE_INFINITY, '6', null, undefined]) {
    assert.equal(supervisedStartLimitExceeded(starts), false);
  }
  assert.equal(supervisedStartLimitExceeded(LAUNCHD_START_BURST), false);
  assert.equal(supervisedStartLimitExceeded(LAUNCHD_START_BURST + 1), true);
});
