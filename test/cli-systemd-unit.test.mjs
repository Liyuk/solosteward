import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

import {
  buildUpgradeHooks,
  checkMacosTccWarnings,
  collapseHomebrewNodePath,
  findTccProtectedFolder,
  loadRollbackUnitTemplate,
  loadUnitTemplate,
  main,
  renderGlobalLaunchdPlist,
  renderGlobalSystemdUnit,
  renderLaunchdPlist,
  renderSystemdUnit,
} from '../runtime/cli.ts';
import { CURRENT_LINK, PACKAGE_BIN } from '../runtime/upgrade.ts';
import {
  defaultWorkingDirectory,
  extractPlistProgramArguments,
  installedSupervisorPlistPath,
  isHomebrewCellarNodePath,
} from '../runtime/service-units.ts';

const repoRoot = fileURLToPath(new URL('..', import.meta.url));

test('renderGlobalSystemdUnit renders a systemd --user unit with supervise, restart policy, logs, and no placeholders', () => {
  const unit = renderGlobalSystemdUnit({
    releasesRoot: '/opt/pins',
    logDir: '/var/log/roundtable',
    nodePath: '/usr/local/bin/node',
  });
  const entry = `/opt/pins/${CURRENT_LINK}/${PACKAGE_BIN}`;
  assert.match(unit, /^\[Unit\]$/m);
  assert.match(unit, /^\[Service\]$/m);
  assert.match(unit, /^\[Install\]$/m);
  assert.match(unit, new RegExp(`^ExecStart=/usr/local/bin/node ${entry.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')} supervise$`, 'm'));
  assert.match(unit, /^Restart=always$/m);
  assert.match(unit, /^RestartSec=5$/m);
  assert.match(unit, /^StandardOutput=append:\/var\/log\/roundtable\/supervisor\.out\.log$/m);
  assert.match(unit, /^StandardError=append:\/var\/log\/roundtable\/supervisor\.err\.log$/m);
  assert.match(unit, /^Environment=SOLOSTEWARD_SUPERVISOR=systemd$/m);
  assert.match(unit, /^Environment=ROUNDTABLE_SUPERVISOR=systemd$/m);
  assert.match(
    unit,
    new RegExp(`^Environment="PATH=/usr/local/bin:${join(homedir(), '.local', 'bin').replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}:/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin:/sbin"$`, 'm'),
  );
  assert.match(unit, /^WantedBy=default\.target$/m);
  assert.doesNotMatch(unit, /<[a-z-]+>/);
});

test('systemd-unit --global uses default releases root unless --releases overrides it', async (t) => {
  const base = mkdtempSync(join(tmpdir(), 'rt-systemd-base-'));
  const home = mkdtempSync(join(tmpdir(), 'rt-systemd-home-'));
  const customReleases = join(base, 'custom-releases');
  const logDir = join(home, 'logs');
  t.after(() => {
    rmSync(base, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
  });

  let out = '';
  const stdout = { write: (s) => { out += s; } };
  const codeDefault = await main(['systemd-unit', '--global', '--log-dir', logDir], {
    home,
    env: { ...process.env, XDG_DATA_HOME: '' },
    stdout,
  });
  assert.equal(codeDefault, 0);
  const defaultEntry = join(home, '.local', 'share', 'solosteward', 'releases', CURRENT_LINK, PACKAGE_BIN);
  assert.ok(out.includes(defaultEntry));
  assert.ok(out.includes(`StandardOutput=append:${join(logDir, 'supervisor.out.log')}`));
  assert.ok(out.includes(`StandardError=append:${join(logDir, 'supervisor.err.log')}`));
  assert.doesNotMatch(out, /<[a-z-]+>/);

  out = '';
  const codeCustom = await main(['systemd-unit', '--global', '--log-dir', logDir, '--releases', customReleases], {
    home,
    env: { ...process.env, XDG_DATA_HOME: '' },
    stdout,
  });
  assert.equal(codeCustom, 0);
  assert.ok(out.includes(join(customReleases, CURRENT_LINK, PACKAGE_BIN)));
  assert.doesNotMatch(out, /<[a-z-]+>/);
});

test('systemd-unit validates required --global and --log-dir flags', async () => {
  let err = '';
  const stderr = { write: (s) => { err += s; } };
  assert.equal(await main(['systemd-unit'], { stderr }), 2);
  assert.match(err, /--global is required/);

  err = '';
  assert.equal(await main(['systemd-unit', '--global'], { stderr }), 2);
  assert.match(err, /--global requires --log-dir/);
});

test('usage help and deploy docs document systemd-unit and systemd --user setup', async () => {
  let err = '';
  const code = await main(['unknown-command'], { stderr: { write: (s) => { err += s; } } });
  assert.equal(code, 2);
  assert.match(err, /systemd-unit --global --log-dir <dir> \[--releases <dir>\]/);

  const deployDoc = readFileSync(join(repoRoot, 'docs/deploy.md'), 'utf8');
  assert.match(deployDoc, /solosteward systemd-unit --global --log-dir/);
  assert.match(deployDoc, /systemctl --user enable --now/);
  assert.match(deployDoc, /loginctl enable-linger/);
});

test('loadUnitTemplate and loadRollbackUnitTemplate prefer solosteward templates and render cleanly', async () => {
  const executableLines = (unit) => unit.split('\n').filter((l) => l.trim() && !l.trimStart().startsWith('#')).join('\n');

  const unitTemplate = await loadUnitTemplate();
  assert.match(unitTemplate, /^Description=SoloSteward queue drainer$/m);
  assert.match(unitTemplate, /^OnFailure=solosteward-rollback\.service$/m);
  const renderedUnit = renderSystemdUnit(
    { workspace: '/ws', entry: `/opt/pins/${CURRENT_LINK}/${PACKAGE_BIN}` },
    unitTemplate,
  );
  assert.match(renderedUnit, /^WorkingDirectory=\/ws$/m);
  assert.match(renderedUnit, new RegExp(`^ExecStart=/opt/pins/${CURRENT_LINK}/${PACKAGE_BIN} run --workspace /ws$`, 'm'));
  assert.doesNotMatch(executableLines(renderedUnit), /<[a-z-]+>/);

  const rollbackTemplate = await loadRollbackUnitTemplate();
  assert.match(rollbackTemplate, /^Description=SoloSteward pin rollback after unit failure$/m);
  assert.match(rollbackTemplate, /^ExecStartPost=systemctl --user reset-failed solosteward\.service$/m);
  assert.match(rollbackTemplate, /^ExecStartPost=systemctl --user start solosteward\.service$/m);
  const renderedRollback = renderSystemdUnit(
    { workspace: '/ws', entry: `/opt/pins/${CURRENT_LINK}/${PACKAGE_BIN}` },
    rollbackTemplate,
  );
  assert.match(renderedRollback, new RegExp(`^ExecStart=/opt/pins/${CURRENT_LINK}/${PACKAGE_BIN} rollback --workspace /ws$`, 'm'));
  assert.doesNotMatch(executableLines(renderedRollback), /<[a-z-]+>/);
});

test('renderSystemdUnit rejects empty paths and CR/LF/NUL control characters', async () => {
  const unitTemplate = await loadUnitTemplate();
  for (const bad of ['', '   ', '/ws\nExecStart=/bin/evil', '/ws\r', '/ws\0']) {
    assert.throws(() => renderSystemdUnit({ workspace: bad, entry: '/opt/pins/current/bin/solosteward.ts' }, unitTemplate));
    assert.throws(() => renderSystemdUnit({ workspace: '/ws', entry: bad }, unitTemplate));
  }
});

test('renderGlobalSystemdUnit rejects empty paths and CR/LF/NUL control characters', () => {
  for (const bad of ['', '   ', '/bad\nDir', '/bad\rDir', '/bad\0Dir']) {
    assert.throws(() => renderGlobalSystemdUnit({ releasesRoot: bad, logDir: '/var/log/ss', nodePath: '/usr/bin/node' }));
    assert.throws(() => renderGlobalSystemdUnit({ releasesRoot: '/opt/pins', logDir: bad, nodePath: '/usr/bin/node' }));
    assert.throws(() => renderGlobalSystemdUnit({ releasesRoot: '/opt/pins', logDir: '/var/log/ss', nodePath: bad }));
  }
});

test('renderGlobalSystemdUnit quotes/escapes ExecStart args, Environment PATH, and % specifiers', () => {
  const unit = renderGlobalSystemdUnit({
    releasesRoot: `/opt/my "pins"\\'100%`,
    logDir: '/var/log/100%logs',
    nodePath: `/opt/node "bin"\\dir'100%/node`,
  });

  const expectedNodeArg = `"/opt/node \\"bin\\"\\\\dir'100%%/node"`;
  const expectedEntryArg = `"/opt/my \\"pins\\"\\\\'100%%/${CURRENT_LINK}/${PACKAGE_BIN}"`;
  assert.match(
    unit,
    new RegExp(`^ExecStart=${expectedNodeArg.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')} ${expectedEntryArg.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')} supervise$`, 'm'),
  );
  assert.match(unit, /^StandardOutput=append:\/var\/log\/100%%logs\/supervisor\.out\.log$/m);
  assert.match(unit, /^StandardError=append:\/var\/log\/100%%logs\/supervisor\.err\.log$/m);
  assert.match(
    unit,
    new RegExp(`^Environment="PATH=/opt/node \\\\"bin\\\\"\\\\\\\\dir'100%%:${join(homedir(), '.local', 'bin').replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin"$`, 'm'),
  );
});

test('renderGlobalSystemdUnit escapes % specifiers in unquoted ExecStart args', () => {
  const unit = renderGlobalSystemdUnit({
    releasesRoot: '/opt/100%pins',
    logDir: '/var/log/ss',
    nodePath: '/opt/99%node/bin/node',
  });
  assert.match(
    unit,
    new RegExp(`^ExecStart=/opt/99%%node/bin/node /opt/100%%pins/${CURRENT_LINK}/${PACKAGE_BIN} supervise$`, 'm'),
  );
});

test('renderGlobalLaunchdPlist and renderLaunchdPlist reject empty paths, CR/LF, and invalid XML 1.0 control characters', () => {
  for (const bad of ['', '   ', '/bad\r', '/bad\n', '/bad\r\nDir', '/bad\u0000', '/bad\u0008', '/bad\u000b', '/bad\u000c', '/bad\u000e', '/bad\u001f']) {
    assert.throws(() => renderGlobalLaunchdPlist({ releasesRoot: bad, logDir: '/var/log/ss', nodePath: '/usr/bin/node', workingDirectory: '/Users/test/.solosteward' }));
    assert.throws(() => renderGlobalLaunchdPlist({ releasesRoot: '/opt/pins', logDir: bad, nodePath: '/usr/bin/node', workingDirectory: '/Users/test/.solosteward' }));
    assert.throws(() => renderGlobalLaunchdPlist({ releasesRoot: '/opt/pins', logDir: '/var/log/ss', nodePath: bad, workingDirectory: '/Users/test/.solosteward' }));
    assert.throws(() => renderGlobalLaunchdPlist({ releasesRoot: '/opt/pins', logDir: '/var/log/ss', nodePath: '/usr/bin/node', workingDirectory: bad }));

    assert.throws(() => renderLaunchdPlist({ workspace: bad, releasesRoot: '/opt/pins', nodePath: '/usr/bin/node' }));
    assert.throws(() => renderLaunchdPlist({ workspace: '/ws', releasesRoot: bad, nodePath: '/usr/bin/node' }));
    assert.throws(() => renderLaunchdPlist({ workspace: '/ws', releasesRoot: '/opt/pins', nodePath: bad }));
  }
});

test('renderSystemdUnit substitutes <workspace> and <entry> in a single pass without cross-substitution', () => {
  const template = 'WorkingDirectory=<workspace>\nExecStart=<entry> run --workspace <workspace>\n';
  const rendered = renderSystemdUnit(
    { workspace: '/tmp/<entry>', entry: '/opt/<workspace>/bin/solosteward.ts' },
    template,
  );
  assert.equal(
    rendered,
    'WorkingDirectory=/tmp/<entry>\nExecStart=/opt/<workspace>/bin/solosteward.ts run --workspace /tmp/<entry>\n',
  );
  assert.throws(() => renderSystemdUnit(
    { workspace: '/ws', entry: '/opt/pins/current/bin/solosteward.ts' },
    `${template}Environment=<unknown>\n`,
  ), /unresolved systemd unit placeholder/);
});

test('renderSystemdUnit escapes % specifiers and quotes ExecStart args with spaces, quotes, and backslashes', () => {
  const template = 'WorkingDirectory=<workspace>\nExecStart=<entry> run --workspace <workspace>\n';
  const rendered = renderSystemdUnit(
    {
      workspace: `/tmp/my "ws"\\100%`,
      entry: `/opt/my "pins"\\50%/bin/solosteward.ts`,
    },
    template,
  );
  assert.equal(
    rendered,
    [
      `WorkingDirectory=/tmp/my "ws"\\100%%`,
      `ExecStart="/opt/my \\"pins\\"\\\\50%%/bin/solosteward.ts" run --workspace "/tmp/my \\"ws\\"\\\\100%%"`,
      '',
    ].join('\n'),
  );

  const percentOnly = renderSystemdUnit(
    { workspace: '/tmp/100%ws', entry: '/opt/50%pins/bin/solosteward.ts' },
    template,
  );
  assert.equal(
    percentOnly,
    'WorkingDirectory=/tmp/100%%ws\nExecStart=/opt/50%%pins/bin/solosteward.ts run --workspace /tmp/100%%ws\n',
  );
});

test('extractPlistProgramArguments decodes XML entities in a single pass and handles hex, quotes, astral, and out-of-range code points', () => {
  const plist = [
    '<?xml version="1.0" encoding="UTF-8"?><plist version="1.0"><dict>',
    '<key>ProgramArguments</key><array>',
    '<string>&#38;lt;not-double-decoded&#38;gt;</string>',
    '<string>&#x26;lt;hex-amp&#X26;gt;</string>',
    '<string>&amp;lt;named-amp&amp;gt;</string>',
    '<string>&quot;quoted&quot; &amp; &apos;apos&apos;</string>',
    '<string>&#65;&#x42;&#X43;&#x63;</string>',
    '<string>&#128512; &#x1F600; &#X1F600;</string>',
    '<string>&#x110000; &#X110000; &#999999999999999999999; &unknown;</string>',
    '</array></dict></plist>',
  ].join('\n');

  assert.deepEqual(extractPlistProgramArguments(plist), [
    '&lt;not-double-decoded&gt;',
    '&lt;hex-amp&gt;',
    '&lt;named-amp&gt;',
    '"quoted" & \'apos\'',
    'ABCc',
    '😀 😀 😀',
    '&#x110000; &#X110000; &#999999999999999999999; &unknown;',
  ]);

  assert.deepEqual(extractPlistProgramArguments(null), []);
  assert.deepEqual(extractPlistProgramArguments(undefined), []);
  assert.deepEqual(extractPlistProgramArguments(123), []);
  assert.deepEqual(extractPlistProgramArguments({}), []);
});

test('collapseHomebrewNodePath collapses Cellar paths to opt or bin symlinks and preserves non-Cellar paths', () => {
  assert.equal(
    collapseHomebrewNodePath(
      '/opt/homebrew/Cellar/node@24/24.20.0/bin/node',
      (p) => p === '/opt/homebrew/opt/node@24/bin/node' || p === '/opt/homebrew/bin/node',
    ),
    '/opt/homebrew/opt/node@24/bin/node',
  );
  assert.equal(
    collapseHomebrewNodePath(
      '/opt/homebrew/Cellar/node@24/24.20.0/bin/node',
      (p) => p === '/opt/homebrew/bin/node',
    ),
    '/opt/homebrew/bin/node',
  );
  assert.equal(
    collapseHomebrewNodePath(
      '/usr/local/Cellar/node/24.1.0/bin/node',
      (p) => p === '/usr/local/opt/node/bin/node',
    ),
    '/usr/local/opt/node/bin/node',
  );
  assert.equal(
    collapseHomebrewNodePath('/opt/homebrew/Cellar/node@24/24.20.0/bin/node', () => false),
    '/opt/homebrew/opt/node@24/bin/node',
  );
  assert.equal(collapseHomebrewNodePath('/usr/bin/node'), '/usr/bin/node');
  assert.equal(collapseHomebrewNodePath('/Users/me/.nvm/versions/node/v24.0.0/bin/node'), '/Users/me/.nvm/versions/node/v24.0.0/bin/node');
});

test('renderGlobalLaunchdPlist collapses Cellar node paths, emits WorkingDirectory, and targets bin/solosteward.ts', async (t) => {
  const plist = renderGlobalLaunchdPlist({
    releasesRoot: '/opt/pins',
    logDir: '/var/log/ss',
    nodePath: '/opt/homebrew/Cellar/node@24/24.20.0/bin/node',
    workingDirectory: '/Users/test/.solosteward',
  });
  assert.doesNotMatch(plist, /\/Cellar\//);
  assert.match(plist, /<string>\/opt\/homebrew\/opt\/node@24\/bin\/node<\/string>|<string>\/opt\/homebrew\/bin\/node<\/string>/);
  assert.match(plist, /<string>\/opt\/pins\/current\/bin\/solosteward\.ts<\/string>/);
  assert.doesNotMatch(plist, /bin\/roundtable\.ts/);
  assert.match(plist, /<key>WorkingDirectory<\/key>\s*<string>\/Users\/test\/\.solosteward<\/string>/);

  const home = mkdtempSync(join(tmpdir(), 'ss-plist-home-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  let out = '';
  const code = await main(['launchd-plist', '--global', '--log-dir', join(home, 'logs')], {
    home,
    env: { ...process.env, SOLOSTEWARD_HOME: '', ROUNDTABLE_HOME: '', XDG_DATA_HOME: '' },
    stdout: { write: (s) => { out += s; } },
  });
  assert.equal(code, 0);
  assert.match(out, new RegExp(`<key>WorkingDirectory</key>\\s*<string>${join(home, '.solosteward').replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}</string>`));
  assert.doesNotMatch(out, /\/Cellar\//);
});

test('findTccProtectedFolder and checkMacosTccWarnings detect TCC folders and Cellar plist paths on darwin', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'ss-tcc-unit-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));

  assert.equal(findTccProtectedFolder(join(home, 'Documents', 'repo'), home), '~/Documents');
  assert.equal(findTccProtectedFolder(join(home, 'Desktop', 'repo'), home), '~/Desktop');
  assert.equal(findTccProtectedFolder(join(home, 'Downloads', 'repo'), home), '~/Downloads');
  assert.equal(findTccProtectedFolder(join(home, 'Documents2', 'repo'), home), null);
  assert.equal(findTccProtectedFolder(join(home, 'src', 'repo'), home), null);
  assert.equal(findTccProtectedFolder('', home), null);
  assert.equal(findTccProtectedFolder('   ', home), null);
  assert.equal(findTccProtectedFolder(join(home, 'Documents', 'repo'), ''), null);
  assert.equal(findTccProtectedFolder(join(home, 'Documents', 'repo'), '   '), null);
  assert.equal(findTccProtectedFolder(null, home), null);
  assert.equal(findTccProtectedFolder(join(home, 'Documents', 'repo'), null), null);

  const launchAgents = join(home, 'Library', 'LaunchAgents');
  mkdirSync(launchAgents, { recursive: true });
  const plistPath = join(launchAgents, 'io.solosteward.supervisor.plist');
  writeFileSync(
    plistPath,
    '<?xml version="1.0" encoding="UTF-8"?><plist version="1.0"><dict><key>ProgramArguments</key><array><string>/opt/homebrew/Cellar/node@24/24.20.0/bin/node</string><string>/opt/pins/current/bin/solosteward.ts</string></array></dict></plist>\n',
  );

  const warnings = await checkMacosTccWarnings({
    home,
    platform: 'darwin',
    paths: [
      { label: 'repo checkout', path: join(home, 'Desktop', 'proj') },
      { label: 'supervisor worktree', path: join(home, 'src', 'wt') },
    ],
  });
  assert.equal(warnings.length, 2);
  assert.match(warnings[0], /~\/Desktop/);
  assert.match(warnings[0], /log show --predicate 'subsystem == "com\.apple\.TCC"' --last 10m/);
  assert.match(warnings[1], /Cellar/);
  assert.match(warnings[1], /log show --predicate 'subsystem == "com\.apple\.TCC"' --last 10m/);

  const linuxWarnings = await checkMacosTccWarnings({
    home,
    platform: 'linux',
    paths: [{ label: 'repo checkout', path: join(home, 'Desktop', 'proj') }],
  });
  assert.deepEqual(linuxWarnings, []);
});

test('launchd plist and systemd unit PATH include Homebrew and ~/.local/bin and deduplicate entries', () => {
  const extractPlistPath = (xml) => {
    const match = /<key>PATH<\/key>\s*<string>([^<]+)<\/string>/.exec(xml);
    assert.ok(match, 'expected PATH entry in plist');
    return match[1].split(':');
  };
  const extractSystemdPath = (unit) => {
    const match = /^Environment="PATH=([^"]+)"$/m.exec(unit);
    assert.ok(match, 'expected PATH entry in systemd unit');
    return match[1].split(':');
  };
  const assertUnique = (entries) => {
    assert.equal(new Set(entries).size, entries.length, `expected unique PATH entries, got: ${entries.join(':')}`);
  };

  const home = '/Users/tester';
  const localBin = join(home, '.local', 'bin');

  // Custom node dir: all standard dirs appended in order, no duplicates.
  const globalPlistCustom = extractPlistPath(renderGlobalLaunchdPlist({
    releasesRoot: '/opt/pins',
    logDir: '/var/log/ss',
    nodePath: '/opt/node/bin/node',
    workingDirectory: join(home, '.solosteward'),
    home,
  }));
  assert.deepEqual(globalPlistCustom, [
    '/opt/node/bin',
    localBin,
    '/opt/homebrew/bin',
    '/usr/local/bin',
    '/usr/bin',
    '/bin',
    '/usr/sbin',
    '/sbin',
  ]);
  assertUnique(globalPlistCustom);

  // Per-workspace launchd plist also includes the same dirs.
  const workspacePlist = extractPlistPath(renderLaunchdPlist({
    workspace: '/ws',
    releasesRoot: '/opt/pins',
    nodePath: '/opt/homebrew/bin/node',
    home,
  }));
  assert.deepEqual(workspacePlist, [
    '/opt/homebrew/bin',
    localBin,
    '/usr/local/bin',
    '/usr/bin',
    '/bin',
    '/usr/sbin',
    '/sbin',
  ]);
  assertUnique(workspacePlist);

  // Node in ~/.local/bin deduplicates localBin.
  const plistLocalNode = extractPlistPath(renderGlobalLaunchdPlist({
    releasesRoot: '/opt/pins',
    logDir: '/var/log/ss',
    nodePath: join(localBin, 'node'),
    workingDirectory: join(home, '.solosteward'),
    home,
  }));
  assert.deepEqual(plistLocalNode, [
    localBin,
    '/opt/homebrew/bin',
    '/usr/local/bin',
    '/usr/bin',
    '/bin',
    '/usr/sbin',
    '/sbin',
  ]);
  assertUnique(plistLocalNode);

  // Node in /usr/local/bin deduplicates in systemd unit as well.
  const systemdUnit = extractSystemdPath(renderGlobalSystemdUnit({
    releasesRoot: '/opt/pins',
    logDir: '/var/log/ss',
    nodePath: '/usr/local/bin/node',
    home,
  }));
  assert.deepEqual(systemdUnit, [
    '/usr/local/bin',
    localBin,
    '/opt/homebrew/bin',
    '/usr/bin',
    '/bin',
    '/usr/sbin',
    '/sbin',
  ]);
  assertUnique(systemdUnit);

  // Cellar node path is normalized before PATH construction and keeps Homebrew/local bins.
  const cellarPlist = extractPlistPath(renderGlobalLaunchdPlist({
    releasesRoot: '/opt/pins',
    logDir: '/var/log/ss',
    nodePath: '/opt/homebrew/Cellar/node@24/24.20.0/bin/node',
    workingDirectory: join(home, '.solosteward'),
    home,
  }));
  assert.ok(cellarPlist.every((p) => !p.includes('/Cellar/')));
  assert.ok(cellarPlist.includes('/opt/homebrew/bin'));
  assert.ok(cellarPlist.includes('/usr/local/bin'));
  assert.ok(cellarPlist.includes(localBin));
  assertUnique(cellarPlist);
});

test('launchd-plist and systemd-unit reject blank/whitespace --log-dir, --releases, and --workspace', async (t) => {
  const cwd = mkdtempSync(join(tmpdir(), 'ss-cli-validate-cwd-'));
  const home = mkdtempSync(join(tmpdir(), 'ss-cli-validate-home-'));
  t.after(() => {
    rmSync(cwd, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
  });

  const run = async (args) => {
    let out = '';
    let err = '';
    const code = await main(args, {
      cwd,
      home,
      env: { ...process.env, SOLOSTEWARD_HOME: '', ROUNDTABLE_HOME: '', XDG_DATA_HOME: '' },
      stdout: { write: (s) => { out += s; } },
      stderr: { write: (s) => { err += s; } },
    });
    return { code, out, err };
  };

  for (const blank of ['', '   ', '\t']) {
    // whitespace/empty --log-dir
    const sysLog = await run(['systemd-unit', '--global', '--log-dir', blank]);
    assert.equal(sysLog.code, 2);
    assert.match(sysLog.err, /--global requires --log-dir/);

    const launchdLog = await run(['launchd-plist', '--global', '--log-dir', blank]);
    assert.equal(launchdLog.code, 2);
    assert.match(launchdLog.err, /--global requires --log-dir/);

    // blank/whitespace --releases
    const sysRel = await run(['systemd-unit', '--global', '--log-dir', 'logs', '--releases', blank]);
    assert.equal(sysRel.code, 2);
    assert.match(sysRel.err, /--releases must not be empty/);

    const launchdGlobalRel = await run(['launchd-plist', '--global', '--log-dir', 'logs', '--releases', blank]);
    assert.equal(launchdGlobalRel.code, 2);
    assert.match(launchdGlobalRel.err, /--releases must not be empty/);

    const launchdWsRel = await run(['launchd-plist', '--workspace', repoRoot, '--releases', blank]);
    assert.equal(launchdWsRel.code, 2);
    assert.match(launchdWsRel.err, /--releases must not be empty/);

    // blank/whitespace --workspace for non-global launchd-plist and systemd-unit
    const launchdWs = await run(['launchd-plist', '--workspace', blank]);
    assert.equal(launchdWs.code, 2);
    assert.match(launchdWs.err, /--workspace is required/);

    const launchdGlobalWs = await run(['launchd-plist', '--global', '--log-dir', 'logs', '--workspace', blank]);
    assert.equal(launchdGlobalWs.code, 2);
    assert.match(launchdGlobalWs.err, /--workspace is required/);

    const sysWs = await run(['systemd-unit', '--global', '--log-dir', 'logs', '--workspace', blank]);
    assert.equal(sysWs.code, 2);
    assert.match(sysWs.err, /--workspace is required/);
  }
});

test('launchd-plist and systemd-unit resolve relative --log-dir and --releases against ctx.cwd', async (t) => {
  const cwd = mkdtempSync(join(tmpdir(), 'ss-cli-rel-cwd-'));
  const home = mkdtempSync(join(tmpdir(), 'ss-cli-rel-home-'));
  t.after(() => {
    rmSync(cwd, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
  });

  const expectedLogDir = join(cwd, 'rel-logs');
  const expectedReleases = join(cwd, 'rel-releases');
  const expectedEntry = join(expectedReleases, CURRENT_LINK, PACKAGE_BIN);

  const run = async (args) => {
    let out = '';
    let err = '';
    const code = await main(args, {
      cwd,
      home,
      env: { ...process.env, SOLOSTEWARD_HOME: '', ROUNDTABLE_HOME: '', XDG_DATA_HOME: '' },
      stdout: { write: (s) => { out += s; } },
      stderr: { write: (s) => { err += s; } },
    });
    return { code, out, err };
  };

  const sys = await run(['systemd-unit', '--global', '--log-dir', '  rel-logs  ', '--releases', '  rel-releases  ']);
  assert.equal(sys.code, 0, sys.err);
  assert.ok(sys.out.includes(expectedEntry), `expected ${expectedEntry} in:\n${sys.out}`);
  assert.ok(sys.out.includes(`StandardOutput=append:${join(expectedLogDir, 'supervisor.out.log')}`));
  assert.ok(sys.out.includes(`StandardError=append:${join(expectedLogDir, 'supervisor.err.log')}`));

  const launchdGlobal = await run(['launchd-plist', '--global', '--log-dir', 'rel-logs', '--releases', 'rel-releases']);
  assert.equal(launchdGlobal.code, 0, launchdGlobal.err);
  assert.ok(launchdGlobal.out.includes(expectedEntry));
  assert.ok(launchdGlobal.out.includes(join(expectedLogDir, 'supervisor.out.log')));
  assert.ok(launchdGlobal.out.includes(join(expectedLogDir, 'supervisor.err.log')));

  const launchdWs = await run(['launchd-plist', '--workspace', repoRoot, '--releases', 'rel-releases']);
  assert.equal(launchdWs.code, 0, launchdWs.err);
  assert.ok(launchdWs.out.includes(expectedEntry));
});

test('buildUpgradeHooks rejects cleanly on child spawn errors in runDoctor and runSmoke', async () => {
  const hooks = buildUpgradeHooks('/tmp/unused-ws', async () => ({ code: 0, stdout: '', stderr: '' }));
  const originalExecPath = process.execPath;
  process.execPath = '/nonexistent/solosteward-missing-node-binary';
  try {
    await assert.rejects(
      () => hooks.runDoctor('/nonexistent/releases/current/bin/solosteward.ts', '/tmp/unused-ws'),
      (err) => err && err.code === 'ENOENT',
    );
  } finally {
    process.execPath = originalExecPath;
  }

  // installRoot is dirname(dirname(entryPath)); a missing cwd must reject, not hang.
  const missingEntry = join(tmpdir(), `ss-missing-install-root-${Date.now()}`, 'current', 'bin', 'solosteward.ts');
  await assert.rejects(
    () => hooks.runSmoke(missingEntry),
    (err) => err && err.code === 'ENOENT',
  );
});

function extractSystemdPathEntries(unit) {
  const match = /^Environment="PATH=([^"]+)"$/m.exec(unit);
  assert.ok(match, 'expected PATH entry in systemd unit');
  return match[1].split(':');
}

function extractPlistPathEntries(xml) {
  const match = /<key>PATH<\/key>\s*<string>([^<]+)<\/string>/.exec(xml);
  assert.ok(match, 'expected PATH entry in plist');
  return match[1].split(':');
}

test('service unit renderers reject CR/LF/NUL in home and omit or trim blank, padded, and non-string home', () => {
  const base = {
    releasesRoot: '/opt/pins',
    logDir: '/var/log/ss',
    nodePath: '/usr/bin/node',
  };
  const homeError = /home must not contain CR, LF, or NUL/;
  for (const bad of ['/Users/me\nEnvironment=EVIL=1', '/Users/me\r', '/Users/me\0bin', '  \n  ', '\0']) {
    assert.throws(() => renderGlobalSystemdUnit({ ...base, home: bad }), homeError);
    assert.throws(() => renderGlobalLaunchdPlist({ ...base, workingDirectory: '/Users/test/.solosteward', home: bad }), homeError);
    assert.throws(() => renderLaunchdPlist({ workspace: '/ws', releasesRoot: '/opt/pins', nodePath: '/usr/bin/node', home: bad }), homeError);
  }

  const omitted = ['', '   ', '\t', null, undefined, 1, { toString() { return '/Users/injected'; } }];
  for (const home of omitted) {
    if (home === undefined) continue;
    const unit = renderGlobalSystemdUnit({ ...base, home });
    const globalPlist = renderGlobalLaunchdPlist({ ...base, workingDirectory: '/Users/test/.solosteward', home });
    const workspacePlist = renderLaunchdPlist({ workspace: '/ws', releasesRoot: '/opt/pins', nodePath: '/usr/bin/node', home });
    for (const entries of [extractSystemdPathEntries(unit), extractPlistPathEntries(globalPlist), extractPlistPathEntries(workspacePlist)]) {
      assert.equal(entries.includes(join(homedir(), '.local', 'bin')), false);
      assert.ok(entries.every((entry) => !entry.includes('.local') && !/[\r\n\0]/.test(entry)));
    }
  }

  const undefinedUnit = renderGlobalSystemdUnit(base);
  assert.ok(extractSystemdPathEntries(undefinedUnit).includes(join(homedir(), '.local', 'bin')));

  const padded = '  /Users/tester  ';
  const localBin = '/Users/tester/.local/bin';
  assert.ok(extractSystemdPathEntries(renderGlobalSystemdUnit({ ...base, home: padded })).includes(localBin));
  assert.ok(extractPlistPathEntries(renderGlobalLaunchdPlist({
    ...base,
    workingDirectory: '/Users/test/.solosteward',
    home: padded,
  })).includes(localBin));
  assert.ok(extractPlistPathEntries(renderLaunchdPlist({
    workspace: '/ws',
    releasesRoot: '/opt/pins',
    nodePath: '/usr/bin/node',
    home: padded,
  })).includes(localBin));
});

test('installedSupervisorPlistPath and defaultWorkingDirectory fall back on blank home, trim padding, and keep env overrides', (t) => {
  const home = mkdtempSync(join(tmpdir(), 'ss-home-guard-'));
  mkdirSync(join(home, '.roundtable'));
  t.after(() => rmSync(home, { recursive: true, force: true }));

  const plistName = 'io.solosteward.supervisor.plist';
  const expectedPlist = join(homedir(), 'Library', 'LaunchAgents', plistName);
  assert.equal(installedSupervisorPlistPath(), expectedPlist);
  assert.equal(installedSupervisorPlistPath(undefined), expectedPlist);
  for (const bad of ['', '   ', '\t', null, 0, false, { toString() { return 'Library'; } }]) {
    assert.equal(installedSupervisorPlistPath(bad), expectedPlist);
    const working = defaultWorkingDirectory(bad, {});
    assert.ok(
      working === join(homedir(), '.solosteward') || working === join(homedir(), '.roundtable'),
      `expected homedir fallback, got ${working}`,
    );
    assert.equal(working.startsWith(homedir()), true);
  }
  assert.equal(
    installedSupervisorPlistPath(`  ${home}  `),
    join(home, 'Library', 'LaunchAgents', plistName),
  );
  assert.equal(defaultWorkingDirectory(`  ${home}  `, {}), join(home, '.roundtable'));
  assert.equal(defaultWorkingDirectory(home, {}), join(home, '.roundtable'));

  assert.equal(
    defaultWorkingDirectory('', { SOLOSTEWARD_HOME: '  /override/solo  ', ROUNDTABLE_HOME: '/override/rt' }),
    '/override/solo',
  );
  assert.equal(
    defaultWorkingDirectory(home, { SOLOSTEWARD_HOME: '   ', ROUNDTABLE_HOME: '  /override/rt  ' }),
    '/override/rt',
  );
  assert.equal(defaultWorkingDirectory(null, { ROUNDTABLE_HOME: '/override/rt' }), '/override/rt');
  assert.equal(typeof defaultWorkingDirectory(home, null), 'string');
  assert.equal(typeof defaultWorkingDirectory(null, null), 'string');
  assert.doesNotThrow(() => defaultWorkingDirectory(home, undefined));
  assert.doesNotThrow(() => defaultWorkingDirectory());
});

test('homebrew node path helpers reject non-string inputs without coercion', () => {
  const coerced = {
    toString() { return '/opt/homebrew/Cellar/node/1.0.0/bin/node'; },
    valueOf() { return '/opt/homebrew/Cellar/node/1.0.0/bin/node'; },
  };
  for (const bad of [null, undefined, 1, false, coerced, ['/opt/homebrew/Cellar/node/1.0.0/bin/node']]) {
    assert.equal(isHomebrewCellarNodePath(bad), false);
    assert.equal(collapseHomebrewNodePath(bad, () => { throw new Error('exists should not be called'); }), '');
  }
  assert.equal(isHomebrewCellarNodePath('/opt/homebrew/Cellar/node/1.0.0/bin/node'), true);
  assert.equal(isHomebrewCellarNodePath('/usr/bin/node'), false);
});

test('checkMacosTccWarnings tolerates omitted, malformed options, blank home, and bad path entries', async (t) => {
  assert.ok(Array.isArray(await checkMacosTccWarnings()));
  assert.ok(Array.isArray(await checkMacosTccWarnings(undefined)));
  for (const bad of [null, 'darwin', 1, true, false]) {
    assert.ok(Array.isArray(await checkMacosTccWarnings(bad)));
  }

  const home = mkdtempSync(join(tmpdir(), 'ss-tcc-guard-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const missingPlist = join(home, 'missing.plist');
  const desktop = join(homedir(), 'Desktop', 'ss-tcc-probe');
  const blankHomeWarnings = await checkMacosTccWarnings({
    home: '   ',
    platform: 'darwin',
    paths: [{ label: 'repo checkout', path: desktop }],
    plistPath: missingPlist,
  });
  assert.equal(blankHomeWarnings.length, 1);
  assert.match(blankHomeWarnings[0], /~\/Desktop/);

  const nonStringHomeWarnings = await checkMacosTccWarnings({
    home: null,
    platform: 'darwin',
    paths: [{ label: 'repo checkout', path: join(homedir(), 'Downloads', 'x') }],
    plistPath: missingPlist,
  });
  assert.match(nonStringHomeWarnings[0], /~\/Downloads/);

  const paddedHomeWarnings = await checkMacosTccWarnings({
    home: `  ${home}  `,
    platform: 'darwin',
    paths: [{ label: 'repo checkout', path: join(home, 'Documents', 'repo') }],
    plistPath: missingPlist,
  });
  assert.equal(paddedHomeWarnings.length, 1);
  assert.match(paddedHomeWarnings[0], /~\/Documents/);

  const ignored = await checkMacosTccWarnings({
    home,
    platform: 'darwin',
    paths: { label: 'repo checkout', path: join(home, 'Desktop', 'proj') },
    plistPath: missingPlist,
  });
  assert.deepEqual(ignored, []);
  const ignoredStringPaths = await checkMacosTccWarnings({
    home,
    platform: 'darwin',
    paths: join(home, 'Desktop', 'proj'),
    plistPath: missingPlist,
  });
  assert.deepEqual(ignoredStringPaths, []);

  const malformed = await checkMacosTccWarnings({
    home,
    platform: 'darwin',
    paths: [
      null,
      undefined,
      'nope',
      1,
      { label: 'missing path' },
      { label: 'blank', path: '   ' },
      { label: 'empty', path: '' },
      { path: 12 },
      { label: 'ok', path: join(home, 'Desktop', 'proj') },
    ],
    plistPath: missingPlist,
  });
  assert.equal(malformed.length, 1);
  assert.match(malformed[0], /~\/Desktop/);
  assert.match(malformed[0], /ok/);

  const launchAgents = join(home, 'Library', 'LaunchAgents');
  mkdirSync(launchAgents, { recursive: true });
  const installed = join(launchAgents, 'io.solosteward.supervisor.plist');
  const cellarXml = '<?xml version="1.0" encoding="UTF-8"?><plist version="1.0"><dict><key>ProgramArguments</key><array><string>/opt/homebrew/Cellar/node@24/24.20.0/bin/node</string></array></dict></plist>\n';
  writeFileSync(installed, cellarXml);
  const blankPlistWarnings = await checkMacosTccWarnings({
    home,
    platform: 'darwin',
    paths: [],
    plistPath: '   ',
  });
  assert.equal(blankPlistWarnings.length, 1);
  assert.match(blankPlistWarnings[0], /Cellar/);
  assert.ok(blankPlistWarnings[0].includes(installed));

  const nonStringPlistWarnings = await checkMacosTccWarnings({
    home,
    platform: 'darwin',
    plistPath: null,
  });
  assert.ok(nonStringPlistWarnings[0].includes(installed));

  const customPlist = join(home, 'custom.plist');
  writeFileSync(customPlist, cellarXml);
  const paddedPlistWarnings = await checkMacosTccWarnings({
    home,
    platform: 'darwin',
    paths: 'not-an-array',
    plistPath: `  ${customPlist}  `,
  });
  assert.equal(paddedPlistWarnings.length, 1);
  assert.ok(paddedPlistWarnings[0].includes(customPlist));
  assert.equal(paddedPlistWarnings[0].includes(`  ${customPlist}`), false);
});
