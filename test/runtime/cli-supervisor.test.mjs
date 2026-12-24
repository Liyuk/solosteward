import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { handleSupervise, handleSupervisor, resolveProjectSlug } from '../../runtime/cli/supervisor.ts';
import {
  addProject,
  dataRoot,
  listSupervisors,
  registryPath,
  supervisorConfigPath,
} from '../../runtime/registry.ts';
import { readActiveSha, recordSupervisedStart, UPGRADE_RESTART_EXIT } from '../../runtime/upgrade.ts';

const NON_STRINGS = [null, 1, false, Symbol('flag'), Object.create(null), [], {}];

function makeHome(t) {
  const home = mkdtempSync(join(tmpdir(), 'rt-cli-supervisor-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  return home;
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

function baseCtx(home, values = {}, positionals = ['supervisor', 'list'], extra = {}) {
  const io = capture();
  return {
    io,
    ctx: {
      cmd: positionals[0],
      parsed: { positionals, values },
      home,
      cwd: home,
      env: {},
      stdout: io.stdout,
      stderr: io.stderr,
      deps: {},
      ...extra,
    },
  };
}

function binding(worktree) {
  return {
    adapter: {
      name: 'fake',
      supportsJsonSchema: false,
      async run() {
        return { ok: true, exitCode: 0, stdout: '', stderr: '', text: '' };
      },
      async runSession(req) {
        return { ok: true, exitCode: 0, stdout: '', stderr: '', text: '', sessionId: req.sessionId ?? 's' };
      },
    },
    model: 'fake-model',
    worktree,
  };
}

test('handleSupervise and handleSupervisor reject malformed context without throwing', async () => {
  for (const handler of [handleSupervise, handleSupervisor]) {
    for (const ctx of [null, undefined, 'ctx', 1, true, Symbol('ctx'), Object.create(null)]) {
      assert.equal(await handler(ctx), 2);
    }
    const missingStderr = capture();
    assert.equal(await handler({ stdout: missingStderr.stdout, parsed: { positionals: [], values: {} }, deps: {} }), 2);

    const badStdout = capture();
    if (handler === handleSupervisor) {
      for (const stdout of [undefined, null, 'out', { write: 'nope' }, Object.create(null)]) {
        const code = await handler({
          stdout,
          stderr: badStdout.stderr,
          parsed: { positionals: ['supervisor', 'list'], values: {} },
          home: '/tmp/home',
          env: {},
          deps: {},
        });
        assert.equal(code, 2);
      }
      assert.match(badStdout.err, /stdout must be a writable stream/);
    }

    const badArgs = capture();
    for (const parsed of [undefined, null, 'parsed', [], Object.create(null), { positionals: 'supervisor', values: {} }, { positionals: ['supervisor'], values: null }, { positionals: ['supervisor'], values: [] }]) {
      const code = await handler({
        stdout: badArgs.stdout,
        stderr: badArgs.stderr,
        parsed,
        home: '/tmp/home',
        env: {},
        deps: {},
      });
      assert.equal(code, 2);
    }
    assert.match(badArgs.err, /invalid arguments/);

    for (const deps of [undefined, null, 'deps', 1, [], Symbol('deps')]) {
      const io = capture();
      const code = await handler({
        stdout: io.stdout,
        stderr: io.stderr,
        parsed: { positionals: ['supervisor', 'list'], values: {} },
        home: '/tmp/home',
        env: {},
        deps,
      });
      assert.equal(code, 2);
      assert.match(io.err, /invalid context/);
    }
  }

  const throwing = {
    stdout: { write() { return true; } },
    stderr: { write() { throw new TypeError('stderr broke'); } },
    parsed: { positionals: ['supervisor', 'list', 'extra'], values: {} },
    home: '/tmp/home',
    env: {},
    deps: {},
  };
  assert.equal(await handleSupervisor(throwing), 2);
  assert.equal(await handleSupervise({
    ...throwing,
    parsed: { positionals: ['supervise'], values: { releases: '' } },
  }), 2);
});

test('handleSupervise rejects non-string, blank, and NUL --releases instead of resolving cwd', async (t) => {
  const home = makeHome(t);
  for (const bad of ['', '   ', '\0', 'rel\0', ...NON_STRINGS]) {
    const { io, ctx } = baseCtx(home, { releases: bad }, ['supervise'], { cwd: home, deps: { runOnce: true } });
    assert.equal(await handleSupervise(ctx), 2, `expected exit 2 for ${typeof bad}`);
    if (typeof bad === 'string' && bad.includes('\0')) assert.match(io.err, /--releases must not contain NUL/);
    else if (typeof bad === 'string') assert.match(io.err, /--releases must not be empty/);
    else assert.match(io.err, /--releases must be a string/);
    if (typeof bad === 'symbol') assert.match(io.err, /Symbol\(flag\)/);
    if (bad && typeof bad === 'object' && !Array.isArray(bad) && Object.getPrototypeOf(bad) === null) {
      assert.match(io.err, /\[object Object\]/);
    }
  }
  for (const cwd of ['', '   ', '\0', 'bad\0cwd', null, 1, Symbol('cwd'), Object.create(null)]) {
    const { io, ctx } = baseCtx(home, { releases: 'rel' }, ['supervise'], { cwd, deps: { runOnce: true } });
    assert.equal(await handleSupervise(ctx), 2);
    assert.match(io.err, /cwd must be a non-empty string without NUL/);
  }
});

test('handleSupervise resolves relative --releases against cwd and completes a once cycle', async (t) => {
  const home = makeHome(t);
  const cwd = mkdtempSync(join(tmpdir(), 'rt-cli-supervisor-cwd-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const relDirName = 'custom-releases';
  const relRoot = join(cwd, relDirName);
  const oldSha = 'a'.repeat(40);
  const newSha = 'b'.repeat(40);
  mkdirSync(join(relRoot, oldSha), { recursive: true });
  mkdirSync(join(relRoot, newSha), { recursive: true });
  writeFileSync(join(relRoot, 'previous'), `${oldSha}\n`);
  writeFileSync(join(relRoot, 'active'), `${newSha}\n`);
  const startsAt = join(dataRoot(home), 'supervisor-starts');
  const now = Date.now();
  for (let i = 0; i < 6; i += 1) await recordSupervisedStart(startsAt, now);

  const rolled = capture();
  const rolledCode = await handleSupervise({
    cmd: 'supervise',
    parsed: { positionals: ['supervise'], values: { releases: relDirName } },
    home,
    cwd,
    env: { SOLOSTEWARD_SUPERVISOR: 'launchd' },
    stdout: rolled.stdout,
    stderr: rolled.stderr,
    deps: { runOnce: true },
    entryPath: '',
  });
  assert.equal(rolledCode, UPGRADE_RESTART_EXIT, rolled.err);
  assert.equal(await readActiveSha(relRoot), oldSha);

  const io = capture();
  const code = await handleSupervise({
    cmd: 'supervise',
    parsed: { positionals: ['supervise'], values: {} },
    home,
    cwd,
    env: {},
    stdout: io.stdout,
    stderr: io.stderr,
    deps: { runOnce: true, supervisorBinding: binding(cwd) },
  });
  assert.equal(code, 0, io.err);
});

test('handleSupervise accepts process.env instead of rejecting it as invalid context', async (t) => {
  const home = makeHome(t);
  const cwd = mkdtempSync(join(tmpdir(), 'rt-cli-supervisor-env-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const hostLike = Object.create(Object.getPrototypeOf(process.env));
  for (const env of [process.env, hostLike]) {
    const io = capture();
    const code = await handleSupervise({
      cmd: 'supervise',
      parsed: { positionals: ['supervise'], values: {} },
      home,
      cwd,
      env,
      stdout: io.stdout,
      stderr: io.stderr,
      deps: { runOnce: true, supervisorBinding: binding(cwd) },
    });
    assert.equal(code, 0, io.err);
    assert.doesNotMatch(io.err, /invalid context/);
  }
  const { io, ctx } = baseCtx(home, {}, ['supervise'], {
    cwd,
    env: new (class NotEnv {})(),
    deps: { runOnce: true, supervisorBinding: binding(cwd) },
  });
  assert.equal(await handleSupervise(ctx), 2);
  assert.match(io.err, /invalid context/);
});

test('supervisor commands reject non-string, blank, and NUL positionals without throwing', async (t) => {
  const home = makeHome(t);
  const cases = [
    ['add', 2, /supervisor name/],
    ['bind', 2, /project/],
    ['unbind', 2, /project/],
  ];
  for (const [sub, index, pattern] of cases) {
    for (const bad of [undefined, '', '   ', '\0', 'bad\0name', ...NON_STRINGS]) {
      const positionals = ['supervisor', sub];
      positionals[index] = bad;
      const { io, ctx } = baseCtx(home, {}, positionals);
      assert.equal(await handleSupervisor(ctx), 2, `${sub} ${typeof bad}`);
      assert.match(io.err, pattern);
      if (typeof bad === 'string' && bad.includes('\0')) assert.match(io.err, /must not contain NUL/);
      if (typeof bad === 'symbol') assert.match(io.err, /Symbol\(flag\)/);
      if (bad && typeof bad === 'object' && !Array.isArray(bad) && Object.getPrototypeOf(bad) === null) {
        assert.match(io.err, /\[object Object\]/);
      }
    }
  }

  for (const [sub, index] of [['add', 3], ['list', 2], ['bind', 4], ['unbind', 3]]) {
    for (const extra of ['extra', Symbol('extra'), Object.create(null), 1]) {
      const positionals = ['supervisor', sub, 'alpha'];
      if (sub === 'bind') positionals[3] = 'beta';
      positionals[index] = extra;
      const io = capture();
      const code = await handleSupervisor({
        cmd: 'supervisor',
        parsed: { positionals, values: Object.create(null) },
        home,
        cwd: home,
        env: {},
        stdout: io.stdout,
        stderr: io.stderr,
        deps: {},
      });
      assert.equal(code, 2, `${sub} extra ${typeof extra}`);
      assert.match(io.err, new RegExp(`supervisor ${sub}: unexpected positional argument`));
      if (typeof extra === 'symbol') assert.match(io.err, /Symbol\(extra\)/);
      if (extra && typeof extra === 'object' && Object.getPrototypeOf(extra) === null) {
        assert.match(io.err, /\[object Object\]/);
      }
      if (extra === 'extra') assert.match(io.err, /unexpected positional argument "extra"/);
    }
  }

  for (const bad of ['', '   ', '\0', 'bad\0', Symbol('sup'), Object.create(null), 1]) {
    const { io, ctx } = baseCtx(home, {}, ['supervisor', 'bind', 'org/repo', bad]);
    assert.equal(await handleSupervisor(ctx), 2);
    if (typeof bad === 'string' && bad.includes('\0')) assert.match(io.err, /supervisor name must not contain NUL/);
    else if (typeof bad === 'string') assert.match(io.err, /supervisor name must not be empty/);
    else assert.match(io.err, /supervisor name must be a string/);
  }

  const symbolSub = capture();
  assert.equal(await handleSupervisor({
    ...baseCtx(home, {}, ['supervisor', Symbol('add')]).ctx,
    stdout: symbolSub.stdout,
    stderr: symbolSub.stderr,
  }), 2);
  assert.match(symbolSub.err, /subcommand must be a string \(Symbol\(add\)\)/);
  const nulSub = capture();
  assert.equal(await handleSupervisor({
    cmd: 'supervisor',
    parsed: { positionals: ['supervisor', 'add\0'], values: {} },
    home,
    cwd: home,
    env: {},
    stdout: nulSub.stdout,
    stderr: nulSub.stderr,
    deps: {},
  }), 2);
  assert.match(nulSub.err, /subcommand must not contain NUL/);
});

test('supervisor add rejects non-string and NUL config flags and formats non-Error name throws', async (t) => {
  const home = makeHome(t);
  const flags = ['harness', 'model', 'effort', 'worktree', 'webhook-url'];
  for (const flag of flags) {
    for (const bad of ['', '   ', '\0', 'bad\0value', ...NON_STRINGS]) {
      const values = Object.create(null);
      values[flag] = bad;
      const io = capture();
      const code = await handleSupervisor({
        cmd: 'supervisor',
        parsed: { positionals: ['supervisor', 'add', 'alpha'], values },
        home,
        cwd: home,
        env: {},
        stdout: io.stdout,
        stderr: io.stderr,
        deps: {},
      });
      assert.equal(code, 2, `${flag} ${typeof bad}`);
      if (typeof bad === 'string' && bad.includes('\0')) assert.match(io.err, new RegExp(`--${flag} must not contain NUL`));
      else if (typeof bad === 'string') assert.match(io.err, new RegExp(`--${flag} must not be empty`));
      else assert.match(io.err, new RegExp(`--${flag} must be a string`));
      if (typeof bad === 'symbol') assert.match(io.err, /Symbol\(flag\)/);
    }
  }
  assert.deepEqual(await listSupervisors(home), []);

  for (const thrown of [Symbol('boom'), Object.create(null), 'plain failure', 12]) {
    const io = capture();
    const code = await handleSupervisor({
      cmd: 'supervisor',
      parsed: { positionals: ['supervisor', 'add', 'alpha'], values: {} },
      home,
      cwd: home,
      env: {},
      stdout: io.stdout,
      stderr: io.stderr,
      deps: {
        assertSafeSupervisorName() {
          throw thrown;
        },
      },
    });
    assert.equal(code, 2);
    if (typeof thrown === 'symbol') assert.match(io.err, /Symbol\(boom\)/);
    else if (thrown && typeof thrown === 'object') assert.match(io.err, /\[object Object\]/);
    else if (typeof thrown === 'string') assert.match(io.err, /plain failure/);
    else assert.match(io.err, /12/);
  }
  const unsafe = capture();
  assert.equal(await handleSupervisor({
    cmd: 'supervisor',
    parsed: { positionals: ['supervisor', 'add', '../escape'], values: {} },
    home,
    cwd: home,
    env: {},
    stdout: unsafe.stdout,
    stderr: unsafe.stderr,
    deps: {},
  }), 2);
  assert.match(unsafe.err, /invalid supervisor name/);
  assert.deepEqual(await listSupervisors(home), []);
});

test('supervisor add merges config without prototype pollution', async (t) => {
  const home = makeHome(t);
  const cwd = mkdtempSync(join(tmpdir(), 'rt-cli-supervisor-wt-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const cfgPath = supervisorConfigPath(home, 'alpha');
  mkdirSync(join(cfgPath, '..'), { recursive: true });
  writeFileSync(cfgPath, '{"__proto__":{"polluted":true},"constructor":{"x":1},"prototype":{"y":2},"effort":"low","note":"keep"}\n');
  const inherited = 'inherited-harness';
  Object.prototype.harness = inherited;
  try {
    const io = capture();
    const code = await handleSupervisor({
      cmd: 'supervisor',
      parsed: {
        positionals: ['supervisor', 'add', 'alpha'],
        values: { harness: '  agy  ', model: 'gemini', worktree: 'repo', 'webhook-url': ' https://hooks.example.test/a ', json: true },
      },
      home,
      cwd,
      env: {},
      stdout: io.stdout,
      stderr: io.stderr,
      deps: {},
    });
    assert.equal(code, 0, io.err);
    const parsed = JSON.parse(io.out);
    assert.equal(parsed.name, 'alpha');
    assert.equal(Object.hasOwn(parsed.config, 'harness'), true);
    assert.equal(parsed.config.harness, 'agy');
    assert.equal(parsed.config.model, 'gemini');
    assert.equal(parsed.config.effort, 'low');
    assert.equal(parsed.config.note, 'keep');
    assert.equal(parsed.config.worktree, join(cwd, 'repo'));
    assert.equal(parsed.config.webhookUrl, 'https://hooks.example.test/a');
    assert.equal(parsed.config.polluted, undefined);
    assert.equal(Object.prototype.polluted, undefined);
    const saved = JSON.parse(readFileSync(cfgPath, 'utf8'));
    assert.equal(Object.hasOwn(saved, '__proto__'), false);
    assert.equal(Object.hasOwn(saved, 'constructor'), false);
    assert.equal(Object.hasOwn(saved, 'prototype'), false);
    const copy = {};
    Object.assign(copy, saved);
    assert.equal(Object.getPrototypeOf(copy), Object.prototype);
    assert.equal(Object.hasOwn(copy, 'harness'), true);
    assert.equal(copy.harness, 'agy');
    assert.notEqual(copy.harness, inherited);
  } finally {
    delete Object.prototype.harness;
  }
});

test('supervisor list, bind, and unbind happy paths resolve slug, owner/repo, and checkout', async (t) => {
  const home = makeHome(t);
  const checkout = mkdtempSync(join(tmpdir(), 'rt-cli-supervisor-repo-'));
  t.after(() => rmSync(checkout, { recursive: true, force: true }));
  await addProject(home, { slug: 'org__repo', owner: 'org', repo: 'repo', checkout });

  const empty = capture();
  assert.equal(await handleSupervisor({
    cmd: 'supervisor',
    parsed: { positionals: ['supervisor', 'list'], values: {} },
    home,
    cwd: home,
    env: {},
    stdout: empty.stdout,
    stderr: empty.stderr,
    deps: {},
  }), 0);
  assert.match(empty.out, /default  projects=org__repo/);

  const added = capture();
  assert.equal(await handleSupervisor({
    cmd: 'supervisor',
    parsed: { positionals: ['supervisor', 'add', 'beta'], values: {} },
    home,
    cwd: home,
    env: {},
    stdout: added.stdout,
    stderr: added.stderr,
    deps: {},
  }), 0, added.err);
  assert.equal(added.out, 'added supervisor beta\n');

  for (const project of ['org__repo', 'org/repo', checkout]) {
    const unbound = capture();
    assert.equal(await handleSupervisor({
      cmd: 'supervisor',
      parsed: { positionals: ['supervisor', 'unbind', project], values: {} },
      home,
      cwd: home,
      env: {},
      stdout: unbound.stdout,
      stderr: unbound.stderr,
      deps: {},
    }), 0, unbound.err);
    const bound = capture();
    assert.equal(await handleSupervisor({
      cmd: 'supervisor',
      parsed: { positionals: ['supervisor', 'bind', project, 'beta'], values: { json: true } },
      home,
      cwd: home,
      env: {},
      stdout: bound.stdout,
      stderr: bound.stderr,
      deps: {},
    }), 0, bound.err);
    assert.equal(JSON.parse(bound.out).supervisor, 'beta');
  }

  const listed = capture();
  assert.equal(await handleSupervisor({
    cmd: 'supervisor',
    parsed: { positionals: ['supervisor', 'list'], values: { json: true } },
    home,
    cwd: home,
    env: {},
    stdout: listed.stdout,
    stderr: listed.stderr,
    deps: {},
  }), 0, listed.err);
  const rows = JSON.parse(listed.out);
  assert.equal(rows.find((row) => row.name === 'beta').projects[0], 'org__repo');

  await assert.rejects(
    () => handleSupervisor({
      cmd: 'supervisor',
      parsed: { positionals: ['supervisor', 'bind', 'missing'], values: {} },
      home,
      cwd: home,
      env: {},
      stdout: capture().stdout,
      stderr: capture().stderr,
      deps: {},
    }),
    (err) => err instanceof Error && !(err instanceof TypeError) && /unknown project/.test(err.message),
  );
});

test('resolveProjectSlug guards bad targets, cwd, and malformed registry rows', async (t) => {
  const home = makeHome(t);
  const checkout = join(home, 'repo');
  mkdirSync(checkout);
  const good = { slug: 'org__repo', owner: 'org', repo: 'repo', checkout };
  const registry = {
    projects: [
      null,
      'nope',
      1,
      Symbol('row'),
      Object.create(null),
      { slug: Symbol('slug'), owner: 'nope', repo: 'repo', checkout },
      { slug: 'bad\0slug', owner: 'nope', repo: 'repo', checkout },
      { slug: 'org__other', owner: Symbol('owner'), repo: Object.create(null), checkout: Object.create(null) },
      { slug: 'skip', owner: 'other', repo: 'repo', checkout: 'bad\0path' },
      good,
    ],
  };
  for (const target of [null, undefined, 1, Symbol('target'), Object.create(null), '', '   ', '\0', 'bad\0']) {
    assert.equal(await resolveProjectSlug(home, home, target, registry), '');
  }
  assert.equal(await resolveProjectSlug(home, Symbol('cwd'), 'org__repo', registry), 'org__repo');
  assert.equal(await resolveProjectSlug(home, '\0', 'org/repo', registry), 'org__repo');
  assert.equal(await resolveProjectSlug(home, home, checkout, registry), 'org__repo');
  assert.equal(await resolveProjectSlug(Symbol('home'), Object.create(null), 'missing', registry), 'missing');
  assert.equal(await resolveProjectSlug(home, home, 'missing', { projects: null }), 'missing');
  assert.equal(await resolveProjectSlug(home, home, 'missing', Object.create(null)), 'missing');

  mkdirSync(dataRoot(home), { recursive: true });
  writeFileSync(registryPath(home), `${JSON.stringify({
    projects: [null, { slug: 1 }, { slug: 'org__repo', owner: 'org', repo: 'repo', checkout }, good],
  })}\n`);
  const io = capture();
  assert.equal(await handleSupervisor({
    cmd: 'supervisor',
    parsed: { positionals: ['supervisor', 'list'], values: {} },
    home,
    cwd: home,
    env: {},
    stdout: io.stdout,
    stderr: io.stderr,
    deps: {},
  }), 0, io.err);
  assert.match(io.out, /org__repo/);
  assert.equal(await resolveProjectSlug('\0', home, 'org/repo'), 'org/repo');
});
