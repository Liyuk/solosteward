import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

import {
  loadRollbackUnitTemplate,
  loadUnitTemplate,
  main,
  renderGlobalLaunchdPlist,
  renderGlobalSystemdUnit,
  renderLaunchdPlist,
  renderSystemdUnit,
} from '../runtime/cli.ts';
import { CURRENT_LINK, PACKAGE_BIN } from '../runtime/upgrade.ts';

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
  assert.match(unit, /^Environment="PATH=\/usr\/local\/bin:\/usr\/bin:\/bin:\/usr\/sbin:\/sbin"$/m);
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
    /^Environment="PATH=\/opt\/node \\"bin\\"\\\\dir'100%%:\/usr\/bin:\/bin:\/usr\/sbin:\/sbin"$/m,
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

test('renderGlobalLaunchdPlist and renderLaunchdPlist reject empty paths and invalid XML 1.0 control characters', () => {
  for (const bad of ['', '   ', '/bad\u0000', '/bad\u0008', '/bad\u000b', '/bad\u000c', '/bad\u000e', '/bad\u001f']) {
    assert.throws(() => renderGlobalLaunchdPlist({ releasesRoot: bad, logDir: '/var/log/ss', nodePath: '/usr/bin/node' }));
    assert.throws(() => renderGlobalLaunchdPlist({ releasesRoot: '/opt/pins', logDir: bad, nodePath: '/usr/bin/node' }));
    assert.throws(() => renderGlobalLaunchdPlist({ releasesRoot: '/opt/pins', logDir: '/var/log/ss', nodePath: bad }));

    assert.throws(() => renderLaunchdPlist({ workspace: bad, releasesRoot: '/opt/pins', nodePath: '/usr/bin/node' }));
    assert.throws(() => renderLaunchdPlist({ workspace: '/ws', releasesRoot: bad, nodePath: '/usr/bin/node' }));
    assert.throws(() => renderLaunchdPlist({ workspace: '/ws', releasesRoot: '/opt/pins', nodePath: bad }));
  }
});
