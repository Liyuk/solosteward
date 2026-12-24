import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { access } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  buildProductionRunContext,
  buildUpgradeHooks,
  clearRefusedMarker,
  finishConfigRefusal,
  handleDoctor,
  handleLaunchdPlist,
  handleMcp,
  handleRollback,
  handleRun,
  handleSystemdUnit,
  productionUsageSpawn,
  REFUSED_MARKER,
  refusedMarkerPath,
  resolveProductionClients,
  writeRefusedMarker,
} from '../../runtime/cli/daemon.ts';
import { CONFIG_REFUSAL } from '../../runtime/pipeline.ts';
import { UPGRADE_RESTART_EXIT } from '../../runtime/upgrade.ts';

const repoRoot = fileURLToPath(new URL('../..', import.meta.url));
const BAD_PATHS = ['', '   ', '\t', '\0', 'bad\0path', null, undefined, 1, false, Symbol('path'), Object.create(null), [], {}];
const NON_OBJECTS = [null, undefined, 'ctx', 1, true, Symbol('ctx')];

function gitInit(dir) {
  execFileSync('git', ['init', '-q'], { cwd: dir });
  execFileSync('git', ['-c', 'user.email=t@example.invalid', '-c', 'user.name=t', 'commit', '-q', '--allow-empty', '-m', 'init'], { cwd: dir });
}

function makeTemp(t, prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function capture() {
  let out = '';
  let err = '';
  return {
    stdout: { write(chunk) { out += String(chunk); return true; } },
    stderr: { write(chunk) { err += String(chunk); return true; } },
    get out() { return out; },
    get err() { return err; },
  };
}

function nullProto(entries = {}) {
  const value = Object.create(null);
  for (const [key, entry] of Object.entries(entries)) value[key] = entry;
  return value;
}

function baseCtx(extra = {}) {
  const io = capture();
  return {
    io,
    ctx: {
      cmd: 'doctor',
      parsed: { positionals: ['doctor'], values: {} },
      workspaceFlag: undefined,
      home: '/tmp/home',
      cwd: '/tmp',
      env: {},
      stdin: { on() { return this; } },
      stdout: io.stdout,
      stderr: io.stderr,
      entryPath: '/opt/pins/current/bin/solosteward.ts',
      spawnFn: () => { throw new Error('spawn should not run'); },
      deps: {},
      ...extra,
    },
  };
}

function writeMinimalSettings(workspace, pollMs = 10) {
  mkdirSync(join(workspace, '.roundtable'), { recursive: true });
  writeFileSync(join(workspace, '.roundtable', 'settings.json'), JSON.stringify({
    e2e: { command: 'true', timeoutMs: 1000, checkName: 'e2e' },
    merge: { silentPaths: ['docs/**'], requiredChecks: ['check'] },
    limits: {
      usageCap: 1,
      acceptanceRounds: 1,
      reviewTimeoutMs: 1,
      localCheckMs: 1,
      pollMs,
      cycleDeadlineMs: 1,
      maxTurns: 1,
      usagePausePercent: 50,
      implementerAttempts: 1,
    },
    roles: {
      implementer: { mode: 'native' },
      reviewer: { mode: 'native' },
      fixer: { mode: 'native' },
    },
    upgrade: { follow: false },
  }));
}

function doctorLayout(t) {
  const parent = makeTemp(t, 'rt-daemon-');
  const workspace = join(parent, 'ws');
  mkdirSync(workspace);
  gitInit(workspace);
  const install = join(parent, 'install');
  mkdirSync(join(install, 'bin'), { recursive: true });
  const entryPath = join(install, 'bin', 'solosteward.ts');
  writeFileSync(entryPath, '#!/usr/bin/env node\n');
  writeMinimalSettings(workspace);
  return { parent, workspace, entryPath };
}

function assertPathTypeError(err) {
  assert.equal(err instanceof TypeError, true);
  assert.match(err.message, /must be a non-blank string without NUL bytes/);
  return true;
}

describe('cli daemon guards', { concurrency: false }, () => {
  test('refusedMarkerPath rejects blank, NUL, and non-string workspaces', () => {
    const workspace = join(tmpdir(), 'rt-marker-ws');
    assert.equal(refusedMarkerPath(workspace), join(workspace, '.roundtable', 'state', REFUSED_MARKER));
    for (const bad of BAD_PATHS) {
      assert.throws(() => refusedMarkerPath(bad), assertPathTypeError);
    }
  });

  test('writeRefusedMarker trims string reasons and rejects non-strings', async (t) => {
    const workspace = makeTemp(t, 'rt-refused-write-');
    await writeRefusedMarker(workspace, '  empty end-to-end command  ');
    assert.equal(readFileSync(refusedMarkerPath(workspace), 'utf8'), 'empty end-to-end command\n');
    await writeRefusedMarker(workspace, '');
    assert.equal(readFileSync(refusedMarkerPath(workspace), 'utf8'), '\n');

    for (const bad of BAD_PATHS) {
      await assert.rejects(() => writeRefusedMarker(bad, 'reason'), assertPathTypeError);
    }
    for (const reason of [null, undefined, 1, false, Symbol('reason'), Object.create(null), ['reason'], {}]) {
      await assert.rejects(() => writeRefusedMarker(workspace, reason), (err) => {
        assert.equal(err instanceof TypeError, true);
        assert.match(err.message, /reason must be a string/);
        if (typeof reason === 'symbol') assert.match(err.message, /Symbol\(reason\)/);
        if (reason && typeof reason === 'object' && Object.getPrototypeOf(reason) === null) {
          assert.match(err.message, /\[object Object\]/);
        }
        return true;
      });
    }
  });

  test('clearRefusedMarker ignores ENOENT, rethrows other errors, and wraps non-Error throws', async (t) => {
    const workspace = makeTemp(t, 'rt-refused-clear-');
    await clearRefusedMarker(workspace);
    await writeRefusedMarker(workspace, 'stale');
    await clearRefusedMarker(workspace);
    await assert.rejects(() => access(refusedMarkerPath(workspace)), (err) => err.code === 'ENOENT');

    for (const bad of BAD_PATHS) {
      await assert.rejects(() => clearRefusedMarker(bad), assertPathTypeError);
    }

    const enoent = Object.create(null);
    enoent.code = 'ENOENT';
    await clearRefusedMarker(workspace, async () => { throw enoent; });
    await clearRefusedMarker(workspace, async () => { throw Object.assign(new Error('missing'), { code: 'ENOENT' }); });

    const denied = Object.assign(new Error('denied'), { code: 'EACCES' });
    await assert.rejects(() => clearRefusedMarker(workspace, async () => { throw denied; }), (err) => err === denied);

    for (const thrown of [null, undefined, 'boom', 0, false, Symbol('boom'), Object.create(null)]) {
      await assert.rejects(() => clearRefusedMarker(workspace, async () => { throw thrown; }), (err) => {
        assert.equal(err instanceof Error, true);
        assert.equal(err instanceof TypeError, false);
        if (typeof thrown === 'symbol') assert.match(err.message, /Symbol\(boom\)/);
        if (thrown === null) assert.equal(err.message, 'null');
        return true;
      });
    }
  });

  test('finishConfigRefusal validates workspace, ignores bad env, and writes only for launchd', async (t) => {
    const workspace = makeTemp(t, 'rt-finish-refusal-');
    assert.equal(await finishConfigRefusal(workspace, {}, 'nope'), CONFIG_REFUSAL);
    assert.equal(await access(refusedMarkerPath(workspace)).then(() => true, () => false), false);
    assert.equal(await finishConfigRefusal(workspace, Symbol('env'), Symbol('reason')), CONFIG_REFUSAL);
    assert.equal(await finishConfigRefusal(workspace, null, null), CONFIG_REFUSAL);

    const env = Object.create(null);
    env.SOLOSTEWARD_SUPERVISOR = '  launchd  ';
    assert.equal(await finishConfigRefusal(workspace, env, '  refused  '), CONFIG_REFUSAL);
    assert.equal(readFileSync(refusedMarkerPath(workspace), 'utf8'), 'refused\n');

    for (const bad of BAD_PATHS) {
      await assert.rejects(() => finishConfigRefusal(bad, env, 'reason'), assertPathTypeError);
    }
    await assert.rejects(() => finishConfigRefusal(workspace, env, Object.create(null)), /reason must be a string/);
  });

  test('resolveProductionClients rejects malformed workspaces and returns clients for a real path', async (t) => {
    for (const bad of BAD_PATHS) {
      await assert.rejects(() => resolveProductionClients(bad), assertPathTypeError);
    }
    const workspace = makeTemp(t, 'rt-clients-');
    const clients = await resolveProductionClients(workspace);
    assert.equal(typeof clients.forge.listOpenIssues, 'function');
    assert.equal(typeof clients.git.ensureWorktree, 'function');
  });

  test('productionUsageSpawn validates spawnFn and ignores non-object options', () => {
    for (const bad of BAD_PATHS) {
      assert.throws(() => productionUsageSpawn(bad, () => ({})), assertPathTypeError);
    }
    for (const spawnFn of [null, undefined, 1, 'spawn', Symbol('spawn'), Object.create(null), {}]) {
      assert.throws(() => productionUsageSpawn('/ws', spawnFn), (err) => {
        assert.equal(err instanceof TypeError, true);
        assert.match(err.message, /spawnFn must be a function/);
        return true;
      });
    }

    const calls = [];
    const wrapped = productionUsageSpawn('/project/root', (command, args, options) => {
      calls.push({ command, args, options });
      return { on() {} };
    });
    const nullProtoOptions = Object.create(null);
    nullProtoOptions.env = { A: '1' };
    nullProtoOptions.stdio = 'ignore';
    for (const options of [undefined, null, 1, 'opts', Symbol('opts'), Object.create(null), [], nullProtoOptions]) {
      wrapped('grok', ['usage'], options);
    }
    assert.equal(calls.length, 8);
    assert.ok(calls.every((call) => call.options.cwd === '/project/root'));
    assert.equal(calls[7].options.env, nullProtoOptions.env);
    assert.equal(calls[7].options.stdio, 'ignore');
    assert.equal(calls[2].options.env, undefined);

    const throwing = productionUsageSpawn('/ws', () => { throw Symbol('boom'); });
    assert.throws(() => throwing('node', [], {}), (err) => err instanceof Error && /Symbol\(boom\)/.test(err.message) && !(err instanceof TypeError));
    const typed = productionUsageSpawn('/ws', () => { throw new TypeError('bad spawn'); });
    assert.throws(() => typed('node', [], null), (err) => err instanceof TypeError && err.message === 'bad spawn');
  });

  test('buildUpgradeHooks validates paths and spawnFn, and settles spawn failures once', async () => {
    for (const bad of BAD_PATHS) {
      assert.throws(() => buildUpgradeHooks(bad, () => ({})), assertPathTypeError);
    }
    assert.throws(() => buildUpgradeHooks('/ws', Symbol('spawn')), /spawnFn must be a function/);
    const hooks = buildUpgradeHooks('/ws', async () => ({ code: 0, stdout: '', stderr: '' }));
    await assert.rejects(() => hooks.runDoctor(Symbol('entry'), '/ws'), /entryPath must be a non-blank string without NUL bytes/);
    await assert.rejects(() => hooks.runDoctor('/opt/bin/solosteward.ts', Object.create(null)), /workspace must be a non-blank string without NUL bytes/);
    await assert.rejects(() => hooks.runDoctor('  \0  ', '/ws'), /entryPath must be a non-blank string without NUL bytes/);
    await assert.rejects(() => hooks.runSmoke(''), /entryPath must be a non-blank string without NUL bytes/);
    await assert.rejects(() => hooks.installCandidate('a'.repeat(40), Symbol('dest')), /destDir must be a non-blank string without NUL bytes/);
    await assert.rejects(() => hooks.removeCandidate(null), /destDir must be a non-blank string without NUL bytes/);

    const unhandled = [];
    const onUnhandled = (err) => { unhandled.push(err); };
    process.on('unhandledRejection', onUnhandled);
    let spawns = 0;
    const nodeSpawn = () => {
      spawns += 1;
      const handlers = Object.create(null);
      const child = {
        on(event, fn) {
          handlers[event] = fn;
          return child;
        },
      };
      queueMicrotask(() => {
        handlers.error?.(Object.assign(new Error('spawn failed'), { code: 'ENOENT' }));
        handlers.exit?.(1);
        handlers.error?.(Symbol('late'));
      });
      return child;
    };
    const hooked = buildUpgradeHooks('/ws', async () => ({ code: 0, stdout: '', stderr: '' }), nodeSpawn);
    try {
      await assert.rejects(() => hooked.runDoctor('/opt/bin/solosteward.ts', '/ws'), (err) => err instanceof Error && err.code === 'ENOENT');
      await assert.rejects(() => hooked.runSmoke('/opt/current/bin/solosteward.ts'), (err) => err instanceof Error && err.code === 'ENOENT');
      await new Promise((resolve) => setTimeout(resolve, 20));
      assert.equal(spawns, 2);
      assert.deepEqual(unhandled, []);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }

    const broken = buildUpgradeHooks('/ws', async () => ({ code: 0, stdout: '', stderr: '' }), () => {
      throw Object.create(null);
    });
    await assert.rejects(() => broken.runDoctor('/opt/bin/solosteward.ts', '/ws'), (err) => {
      assert.equal(err instanceof Error, true);
      assert.match(err.message, /\[object Object\]/);
      return true;
    });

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
  });

  test('buildProductionRunContext guards deps, PATH, clients, and paths', async (t) => {
    const { workspace, entryPath } = doctorLayout(t);
    const spawnFn = () => ({ on() {} });
    const forge = {
      defaultBranchHead: async () => 'abc',
      createIssue: async () => ({ number: 1 }),
    };
    const git = { ensureWorktree: async () => '/wt', pushBranch: async () => {}, checkoutHead: async () => {} };
    for (const bad of BAD_PATHS) {
      await assert.rejects(() => buildProductionRunContext(bad, entryPath, { spawnFn, forge, git }), assertPathTypeError);
      await assert.rejects(() => buildProductionRunContext(workspace, bad, { spawnFn, forge, git }), assertPathTypeError);
    }
    for (const deps of [null, undefined, 'deps', 1, Symbol('deps'), []]) {
      await assert.rejects(() => buildProductionRunContext(workspace, entryPath, deps), /deps must be an object/);
    }
    await assert.rejects(
      () => buildProductionRunContext(workspace, entryPath, { forge, git }),
      /spawnFn must be a function/,
    );

    const env = Object.create(null);
    env.PATH = 12;
    const numericPath = await buildProductionRunContext(workspace, entryPath, { spawnFn, forge, git, env });
    assert.deepEqual(numericPath.pathEntries, []);
    env.PATH = ' /usr/bin::/bin ';
    const stringPath = await buildProductionRunContext(workspace, entryPath, { spawnFn, forge, git, env });
    assert.deepEqual(stringPath.pathEntries, [' /usr/bin', '/bin ']);
    assert.equal(typeof stringPath.upgradeForge.defaultBranchHead, 'function');

    const bareForge = await buildProductionRunContext(workspace, entryPath, {
      spawnFn,
      forge: Object.create(null),
      git,
      env: { PATH: '' },
    });
    assert.equal(bareForge.upgradeForge, undefined);

    await assert.rejects(
      () => buildProductionRunContext(workspace, entryPath, {
        spawnFn,
        resolveProductionClients: async () => null,
      }),
      (err) => err instanceof Error && /missing v2 forge client/.test(err.message),
    );
    await assert.rejects(
      () => buildProductionRunContext(workspace, entryPath, {
        spawnFn,
        resolveProductionClients: async () => { throw Symbol('clients'); },
      }),
      (err) => err instanceof Error && /Symbol\(clients\)/.test(err.message),
    );
    await assert.rejects(
      () => buildProductionRunContext(workspace, entryPath, {
        spawnFn,
        resolveProductionClients: Object.create(null),
      }),
      /resolveProductionClients must be a function/,
    );
  });

  test('service-unit handlers reject malformed context and invalid flags', async (t) => {
    const cwd = makeTemp(t, 'rt-unit-cwd-');
    const home = makeTemp(t, 'rt-unit-home-');
    for (const handler of [handleLaunchdPlist, handleSystemdUnit]) {
      for (const ctx of NON_OBJECTS) assert.equal(await handler(ctx), 2);
      const missingStderr = capture();
      assert.equal(await handler({ stdout: missingStderr.stdout, parsed: { positionals: [], values: {} }, deps: {} }), 2);
      const badStdout = capture();
      for (const stdout of [undefined, null, 'out', { write: 'nope' }, Object.create(null)]) {
        assert.equal(await handler({
          stdout,
          stderr: badStdout.stderr,
          parsed: { positionals: ['cmd'], values: {} },
          deps: {},
        }), 2);
      }
      assert.match(badStdout.err, /stdout must be a writable stream/);
      const badArgs = capture();
      for (const parsed of [undefined, null, 'parsed', [], Object.create(null), { positionals: 'cmd', values: {} }, { positionals: ['cmd'], values: null }, { positionals: ['cmd'], values: [] }]) {
        assert.equal(await handler({
          stdout: badArgs.stdout,
          stderr: badArgs.stderr,
          parsed,
          deps: {},
        }), 2);
      }
      assert.match(badArgs.err, /invalid arguments/);
      const badDeps = capture();
      for (const deps of [undefined, null, 'deps', 1, [], Symbol('deps')]) {
        assert.equal(await handler({
          stdout: badDeps.stdout,
          stderr: badDeps.stderr,
          parsed: { positionals: ['cmd'], values: {} },
          deps,
        }), 2);
      }
      assert.match(badDeps.err, /deps must be an object/);
    }

    const throwing = {
      stdout: { write() { return true; } },
      stderr: { write() { throw new TypeError('stderr broke'); } },
      parsed: null,
      deps: {},
    };
    assert.equal(await handleLaunchdPlist(throwing), 2);
    assert.equal(await handleSystemdUnit(throwing), 2);

    for (const blank of ['', '   ', '\t']) {
      const launchd = baseCtx({
        cmd: 'launchd-plist',
        cwd,
        home,
        workspaceFlag: blank,
        parsed: { positionals: ['launchd-plist'], values: { global: true, 'log-dir': 'logs' } },
      });
      assert.equal(await handleLaunchdPlist(launchd.ctx), 2);
      assert.match(launchd.io.err, /--workspace is required/);

      const systemd = baseCtx({
        cmd: 'systemd-unit',
        cwd,
        home,
        workspaceFlag: blank,
        parsed: { positionals: ['systemd-unit'], values: { global: true, 'log-dir': 'logs' } },
      });
      assert.equal(await handleSystemdUnit(systemd.ctx), 2);
      assert.match(systemd.io.err, /--workspace is required/);
    }

    for (const bad of [Symbol('ws'), Object.create(null), 1, 'ws\0']) {
      const launchd = baseCtx({ cmd: 'launchd-plist', cwd, home, workspaceFlag: bad, parsed: { positionals: ['launchd-plist'], values: { global: true, 'log-dir': 'logs' } } });
      assert.equal(await handleLaunchdPlist(launchd.ctx), 2);
      assert.match(launchd.io.err, /--workspace must/);
      const systemd = baseCtx({ cmd: 'systemd-unit', cwd, home, workspaceFlag: bad, parsed: { positionals: ['systemd-unit'], values: { global: true, 'log-dir': 'logs' } } });
      assert.equal(await handleSystemdUnit(systemd.ctx), 2);
      assert.match(systemd.io.err, /--workspace must/);
    }

    for (const global of [undefined, false, 1, 'true', 'false', Symbol('global'), Object.create(null)]) {
      const systemd = baseCtx({
        cmd: 'systemd-unit',
        cwd,
        home,
        parsed: { positionals: ['systemd-unit'], values: { global, 'log-dir': 'logs' } },
      });
      assert.equal(await handleSystemdUnit(systemd.ctx), 2);
      assert.match(systemd.io.err, /--global is required/);
      const launchd = baseCtx({
        cmd: 'launchd-plist',
        cwd,
        home,
        parsed: { positionals: ['launchd-plist'], values: { global, 'log-dir': 'logs' } },
      });
      assert.equal(await handleLaunchdPlist(launchd.ctx), 2);
      assert.match(launchd.io.err, /--workspace is required/);
    }

    for (const logDir of [undefined, null, '', '   ', '\t']) {
      const systemd = baseCtx({ cmd: 'systemd-unit', cwd, home, parsed: { positionals: ['systemd-unit'], values: { global: true, 'log-dir': logDir } } });
      assert.equal(await handleSystemdUnit(systemd.ctx), 2);
      assert.match(systemd.io.err, /--global requires --log-dir/);
    }
    for (const logDir of [1, Symbol('log'), Object.create(null), 'bad\0dir']) {
      const launchd = baseCtx({ cmd: 'launchd-plist', cwd, home, parsed: { positionals: ['launchd-plist'], values: nullProto({ global: true, 'log-dir': logDir }) } });
      assert.equal(await handleLaunchdPlist(launchd.ctx), 2);
      assert.match(launchd.io.err, /--log-dir must/);
    }

    for (const releases of ['', '   ']) {
      const systemd = baseCtx({ cmd: 'systemd-unit', cwd, home, parsed: { positionals: ['systemd-unit'], values: { global: true, 'log-dir': 'logs', releases } } });
      assert.equal(await handleSystemdUnit(systemd.ctx), 2);
      assert.match(systemd.io.err, /--releases must not be empty/);
    }
    for (const releases of [Symbol('rel'), Object.create(null), 1, 'rel\0']) {
      const launchd = baseCtx({ cmd: 'launchd-plist', cwd, home, parsed: { positionals: ['launchd-plist'], values: { global: true, 'log-dir': 'logs', releases } } });
      assert.equal(await handleLaunchdPlist(launchd.ctx), 2);
      assert.match(launchd.io.err, /--releases must/);
    }

    for (const badCwd of ['', '   ', '\0', Symbol('cwd'), Object.create(null)]) {
      const systemd = baseCtx({ cmd: 'systemd-unit', cwd: badCwd, home, parsed: { positionals: ['systemd-unit'], values: { global: true, 'log-dir': 'logs' } } });
      assert.equal(await handleSystemdUnit(systemd.ctx), 2);
      assert.match(systemd.io.err, /cwd must be a non-blank string without NUL/);
    }
    const badHome = baseCtx({ cmd: 'launchd-plist', cwd, home: 'bad\0home', parsed: { positionals: ['launchd-plist'], values: { global: true, 'log-dir': 'logs' } } });
    assert.equal(await handleLaunchdPlist(badHome.ctx), 2);
    assert.match(badHome.io.err, /home must be a string without NUL/);
    const badEnv = baseCtx({ cmd: 'systemd-unit', cwd, home, env: Symbol('env'), parsed: { positionals: ['systemd-unit'], values: { global: true, 'log-dir': 'logs' } } });
    assert.equal(await handleSystemdUnit(badEnv.ctx), 2);
    assert.match(badEnv.io.err, /env must be an object/);

    const systemdOk = baseCtx({
      cmd: 'systemd-unit',
      cwd,
      home,
      env: nullProto({ XDG_DATA_HOME: join(home, 'xdg') }),
      parsed: { positionals: ['systemd-unit'], values: nullProto({ global: true, 'log-dir': '  rel-logs  ', releases: '  rel-releases  ' }) },
    });
    assert.equal(await handleSystemdUnit(systemdOk.ctx), 0, systemdOk.io.err);
    assert.match(systemdOk.io.out, /rel-releases\/current\/bin\/solosteward\.ts/);
    assert.match(systemdOk.io.out, new RegExp(join(cwd, 'rel-logs', 'supervisor.out.log').replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));

    const launchdOk = baseCtx({
      cmd: 'launchd-plist',
      cwd,
      home,
      env: {},
      parsed: { positionals: ['launchd-plist'], values: { global: true, 'log-dir': 'rel-logs' } },
    });
    assert.equal(await handleLaunchdPlist(launchdOk.ctx), 0, launchdOk.io.err);
    assert.match(launchdOk.io.out, /<key>Label<\/key>/);

    const workspacePlist = baseCtx({
      cmd: 'launchd-plist',
      cwd,
      home,
      workspaceFlag: repoRoot,
      parsed: { positionals: ['launchd-plist'], values: { global: false, releases: 'rel-releases' } },
    });
    assert.equal(await handleLaunchdPlist(workspacePlist.ctx), 0, workspacePlist.io.err);
    assert.match(workspacePlist.io.out, /rel-releases\/current\/bin\/solosteward\.ts/);
  });

  test('doctor, rollback, run, and mcp reject malformed context and unsafe inputs', async (t) => {
    const handlers = [handleDoctor, handleRollback, handleRun, handleMcp];
    for (const handler of handlers) {
      for (const ctx of [...NON_OBJECTS, Object.create(null)]) assert.equal(await handler(ctx), 2);
    }

    const { workspace, entryPath } = doctorLayout(t);
    const native = { run: async () => ({}) };
    const git = { ensureWorktree: async () => '/wt', pushBranch: async () => {}, checkoutHead: async () => {} };
    const forge = { defaultBranchHead: async () => 'abc', createIssue: async () => ({ number: 1 }) };

    const doctor = baseCtx({
      cwd: workspace,
      workspaceFlag: undefined,
      entryPath,
      env: Object.create(null),
      deps: { native, resolveProductionClients: async () => ({ forge, git }) },
    });
    doctor.ctx.env.PATH = 4;
    assert.equal(await handleDoctor(doctor.ctx), 0, doctor.io.err);
    assert.match(doctor.io.out, /solosteward doctor: ok \(e2e\)/);

    const badClients = baseCtx({
      cwd: workspace,
      entryPath,
      env: { PATH: '' },
      deps: { native, resolveProductionClients: async () => Object.create(null) },
    });
    assert.equal(await handleDoctor(badClients.ctx), CONFIG_REFUSAL);
    assert.match(badClients.io.err, /missing v2 forge client/);

    const symbolClients = baseCtx({
      cwd: workspace,
      entryPath,
      env: { PATH: '' },
      deps: { native, resolveProductionClients: async () => { throw Symbol('clients'); } },
    });
    assert.equal(await handleDoctor(symbolClients.ctx), 1);
    assert.match(symbolClients.io.err, /Symbol\(clients\)/);

    for (const bad of ['', '   ', 'ws\0', Symbol('ws'), Object.create(null)]) {
      const refused = baseCtx({ cwd: workspace, workspaceFlag: bad, entryPath, deps: { native } });
      assert.equal(await handleDoctor(refused.ctx), 2);
      assert.match(refused.io.err, /--workspace/);
    }

    const rollback = baseCtx({
      cmd: 'rollback',
      cwd: workspace,
      entryPath,
      deps: { resolveProductionClients: async () => null },
    });
    assert.equal(await handleRollback(rollback.ctx), 1);
    assert.match(rollback.io.err, /missing forge client/);

    const symbolRollback = baseCtx({
      cmd: 'rollback',
      cwd: workspace,
      entryPath,
      deps: { resolveProductionClients: async () => { throw Object.create(null); } },
    });
    assert.equal(await handleRollback(symbolRollback.ctx), 1);
    assert.match(symbolRollback.io.err, /\[object Object\]/);

    const runBadSpawn = baseCtx({ cmd: 'run', cwd: workspace, entryPath, spawnFn: Symbol('spawn'), deps: {} });
    assert.equal(await handleRun(runBadSpawn.ctx), 2);
    assert.match(runBadSpawn.io.err, /spawnFn must be a function/);

    const calls = [];
    const run = baseCtx({
      cmd: 'run',
      cwd: workspace,
      entryPath,
      env: { PATH: '', SOLOSTEWARD_SUPERVISOR: '' },
      spawnFn: (command, args, options) => {
        calls.push({ command, args, options });
        return { on() {} };
      },
      deps: {
        native,
        forge,
        git,
        runOnce: true,
        runLoop: async (runCtx) => {
          assert.throws(() => runCtx.spawn(Symbol('cmd'), ['ok']), /command must be a string/);
          assert.throws(() => runCtx.spawn(Object.create(null), ['ok']), /command must be a string/);
          assert.throws(() => runCtx.spawn('node', Symbol('args')), /args must be an array of strings/);
          assert.throws(() => runCtx.spawn('node', Object.create(null)), /args must be an array of strings/);
          assert.throws(() => runCtx.spawn('node', ['ok', Symbol('a')]), /args must be an array of strings/);
          assert.throws(() => runCtx.spawn('node', ['ok', Object.create(null)]), /args must be an array of strings/);
          assert.throws(() => runCtx.spawn('rt-sched.py', []), /refusing to start host scheduler path: rt-sched\.py/);
          assert.throws(() => runCtx.spawn('node', ['runtime/lib/cli.mjs']), /refusing to start host scheduler path/);
          runCtx.usageSpawn('grok', ['usage'], null);
          runCtx.spawn('node', ['-e', '0'], { cwd: '/keep', stdio: 'ignore' });
          return 0;
        },
      },
    });
    assert.equal(await handleRun(run.ctx), 0, run.io.err);
    assert.equal(calls[0].options.cwd, workspace);
    assert.equal(calls[1].options.cwd, '/keep');
    assert.equal(calls[1].options.stdio, 'ignore');

    const home = join(workspace, 'home');
    const mcp = baseCtx({
      cmd: 'mcp',
      cwd: workspace,
      home,
      parsed: { positionals: ['mcp'], values: { supervisor: Symbol('sup') } },
      deps: {},
    });
    assert.equal(await handleMcp(mcp.ctx), 2);
    assert.match(mcp.io.err, /--supervisor must be a string/);

    const mcpStdin = baseCtx({
      cmd: 'mcp',
      cwd: workspace,
      home,
      stdin: null,
      parsed: { positionals: ['mcp'], values: {} },
      deps: { abortSignal: AbortSignal.abort() },
    });
    assert.equal(await handleMcp(mcpStdin.ctx), 2);
    assert.match(mcpStdin.io.err, /stdin must be a readable stream/);

    const mcpOk = baseCtx({
      cmd: 'mcp',
      cwd: workspace,
      home,
      parsed: { positionals: ['mcp'], values: Object.create(null) },
      deps: { abortSignal: AbortSignal.abort(), now: Symbol('now'), fetch: Object.create(null) },
    });
    assert.equal(await handleMcp(mcpOk.ctx), 0, mcpOk.io.err);
  });

  test('handleRun clamps non-finite and negative pollMs without throwing', async (t) => {
    const { workspace, entryPath } = doctorLayout(t);
    const native = { run: async () => ({}) };
    const forge = { defaultBranchHead: async () => 'abc', createIssue: async () => ({ number: 1 }) };
    const git = { ensureWorktree: async () => '/wt', pushBranch: async () => {}, checkoutHead: async () => {} };

    let negativeCalls = 0;
    const negative = baseCtx({
      cmd: 'run',
      cwd: workspace,
      entryPath,
      env: { PATH: '' },
      spawnFn: () => ({ on() {} }),
      deps: {
        native,
        forge,
        git,
        runLoop: async (runCtx) => {
          negativeCalls += 1;
          if (negativeCalls === 1) {
            runCtx.settings.limits.pollMs = -25;
            return 0;
          }
          return 4;
        },
      },
    });
    assert.equal(await handleRun(negative.ctx), 4);
    assert.equal(negativeCalls, 2);

    const delays = [];
    const originalSetTimeout = globalThis.setTimeout;
    globalThis.setTimeout = ((fn, ms, ...args) => {
      delays.push(ms);
      return originalSetTimeout(fn, 0, ...args);
    });
    let infiniteCalls = 0;
    const infinite = baseCtx({
      cmd: 'run',
      cwd: workspace,
      entryPath,
      env: { PATH: '' },
      spawnFn: () => ({ on() {} }),
      deps: {
        native,
        forge,
        git,
        runLoop: async (runCtx) => {
          infiniteCalls += 1;
          if (infiniteCalls === 1) {
            runCtx.settings.limits.pollMs = Number.POSITIVE_INFINITY;
            return 0;
          }
          if (infiniteCalls === 2) {
            runCtx.settings.limits.pollMs = Number.NaN;
            return 0;
          }
          if (infiniteCalls === 3) {
            runCtx.settings.limits = null;
            return 0;
          }
          return 9;
        },
      },
    });
    try {
      assert.equal(await handleRun(infinite.ctx), 9);
    } finally {
      globalThis.setTimeout = originalSetTimeout;
    }
    assert.equal(infiniteCalls, 4);
    assert.deepEqual(delays, [300_000, 300_000, 300_000]);
  });

  test('real child spawn still rejects a missing executable', async () => {
    const hooks = buildUpgradeHooks('/tmp/unused-ws', () => ({ on() {} }));
    const originalExecPath = process.execPath;
    process.execPath = '/nonexistent/solosteward-missing-node-binary';
    try {
      await assert.rejects(
        () => hooks.runSmoke(join(tmpdir(), `ss-missing-install-root-${Date.now()}`, 'current', 'bin', 'solosteward.ts')),
        (err) => err && err.code === 'ENOENT',
      );
    } finally {
      process.execPath = originalExecPath;
    }
    assert.equal(typeof spawn, 'function');
  });
});
