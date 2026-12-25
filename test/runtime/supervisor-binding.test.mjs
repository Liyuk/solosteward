import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { access } from 'node:fs/promises';

import { defaultForge, loadSupervisorBinding } from '../../runtime/supervisor-control/binding.ts';
import { loadRegistry, registryPath, saveRegistry, supervisorConfigPath } from '../../runtime/registry.ts';

async function withHome(fn) {
  const home = await mkdtemp(join(tmpdir(), 'solosteward-binding-test-'));
  try {
    await fn(home);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
}

async function writeJson(path, value) {
  await mkdir(join(path, '..'), { recursive: true });
  await writeFile(path, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
}

const dummySpawn = () => {
  throw new Error('spawn should not be called during binding resolution');
};

function sessionAdapter(name = 'fake') {
  const adapter = {
    name,
    runSession() {
      return { ok: true, sessionId: null, text: '', retryable: false, timedOut: false, tokens: {} };
    },
  };
  return adapter;
}

async function rejectsError(fn, pattern) {
  await assert.rejects(fn, (err) => {
    assert.ok(err instanceof Error, `expected Error, got ${err && err.constructor && err.constructor.name}`);
    assert.equal(err instanceof TypeError, false, err.message);
    if (pattern) assert.match(err.message, pattern);
    return true;
  });
}

function projectRecord(slug, checkout) {
  return {
    slug,
    owner: 'acme',
    repo: slug,
    checkout,
    addedAt: new Date().toISOString(),
  };
}

test('bindingFromFile ignores non-positive timeoutSec and contextThresholdTokens and falls back to baseRow', async () => {
  await withHome(async (home) => {
    await writeJson(supervisorConfigPath(home), {
      harness: 'command',
      command: 'echo ok',
      model: 'base-model',
      worktree: '/tmp/base-wt',
      timeoutSec: 120,
      contextThresholdTokens: 50000,
    });
    await writeJson(supervisorConfigPath(home, 'alpha'), {
      timeoutSec: 0,
      contextThresholdTokens: -100,
    });

    const binding = await loadSupervisorBinding(home, { spawn: dummySpawn, supervisor: 'alpha' });
    assert.equal(binding.model, 'base-model');
    assert.equal(binding.worktree, '/tmp/base-wt');
    assert.equal(binding.timeoutSec, 120);
    assert.equal(binding.contextThresholdTokens, 50000);
  });
});

test('bindingFromFile omits non-positive timeoutSec and contextThresholdTokens when no positive base exists', async () => {
  await withHome(async (home) => {
    await writeJson(supervisorConfigPath(home), {
      harness: 'command',
      command: 'echo ok',
      model: 'base-model',
      worktree: '/tmp/base-wt',
      timeoutSec: 0,
      contextThresholdTokens: 0,
      fallbackChain: [{ harness: 'command', command: 'echo fb', model: 'fb-model' }],
    });

    const binding = await loadSupervisorBinding(home, { spawn: dummySpawn });
    assert.equal(binding.timeoutSec, undefined);
    assert.equal(binding.contextThresholdTokens, undefined);
    assert.equal(binding.fallbackChain?.length, 1);
    assert.equal(binding.fallbackChain?.[0].model, 'fb-model');
  });
});

test('bindingFromFile ignores negative and non-numeric timeoutSec and contextThresholdTokens in override', async () => {
  await withHome(async (home) => {
    await writeJson(supervisorConfigPath(home), {
      harness: 'command',
      command: 'echo ok',
      model: 'base-model',
      worktree: '/tmp/base-wt',
      timeoutSec: -5,
      contextThresholdTokens: -1,
    });
    await writeJson(supervisorConfigPath(home, 'beta'), {
      timeoutSec: '90',
      contextThresholdTokens: '1000',
    });

    const binding = await loadSupervisorBinding(home, { spawn: dummySpawn, supervisor: 'beta' });
    assert.equal(binding.timeoutSec, undefined);
    assert.equal(binding.contextThresholdTokens, undefined);
  });
});

test('bindingFromFile trims owned project checkout and skips blank worktrees', async () => {
  await withHome(async (home) => {
    await saveRegistry(home, {
      projects: [
        {
          slug: 'acme__alpha',
          owner: 'acme',
          repo: 'alpha',
          checkout: '  /tmp/trimmed-checkout  ',
          addedAt: new Date().toISOString(),
        },
      ],
    });
    await writeJson(supervisorConfigPath(home), {
      harness: 'command',
      command: 'echo ok',
      model: 'base-model',
      worktree: '   ',
    });

    const binding = await loadSupervisorBinding(home, { spawn: dummySpawn });
    assert.equal(binding.worktree, '/tmp/trimmed-checkout');
  });
});

test('bindingFromFile falls back to baseRow.worktree for named supervisor when override worktree is blank and no owned project', async () => {
  await withHome(async (home) => {
    await writeJson(supervisorConfigPath(home), {
      harness: 'command',
      command: 'echo ok',
      model: 'base-model',
      worktree: '  /tmp/base-trimmed  ',
    });
    await writeJson(supervisorConfigPath(home, 'named'), {
      worktree: '   ',
    });

    const binding = await loadSupervisorBinding(home, { spawn: dummySpawn, supervisor: 'named' });
    assert.equal(binding.worktree, '/tmp/base-trimmed');
  });
});

test('bindingFromFile uses own properties for str, posNum, jsonSchema, and fallbackChain', async () => {
  await withHome(async (home) => {
    await writeJson(supervisorConfigPath(home), {
      harness: 'command',
      command: 'echo ok',
      model: 'base-model',
      worktree: '/tmp/base-wt',
      jsonSchema: true,
      timeoutSec: 60,
      fallbackChain: [{ harness: 'command', command: 'echo fb', model: 'base-fb' }],
    });
    await writeJson(supervisorConfigPath(home, 'gamma'), {
      jsonSchema: false,
      effort: 'high',
      fallbackChain: [{ harness: 'command', command: 'echo fb2', model: 'override-fb' }],
    });

    const binding = await loadSupervisorBinding(home, { spawn: dummySpawn, supervisor: 'gamma' });
    assert.equal(binding.effort, 'high');
    assert.equal(binding.timeoutSec, 60);
    assert.equal(binding.fallbackChain?.length, 1);
    assert.equal(binding.fallbackChain?.[0].model, 'override-fb');
  });
});

test('bindingFromProjects trims checkout and skips whitespace-only supervisor and implementer roles', async () => {
  await withHome(async (home) => {
    const badProjectDir = join(home, 'bad-project');
    const goodProjectDir = join(home, 'good-project');
    await mkdir(badProjectDir, { recursive: true });
    await mkdir(goodProjectDir, { recursive: true });

    await writeFile(
      join(badProjectDir, '.solosteward.yml'),
      [
        'roles:',
        '  supervisor:',
        '    harness: "   "',
        '    model: "   "',
        '  implementer:',
        '    harness: "command"',
        '    model: "   "',
      ].join('\n'),
      'utf8',
    );
    await writeFile(
      join(goodProjectDir, '.solosteward.yml'),
      [
        'roles:',
        '  supervisor:',
        '    harness: "  command  "',
        '    command: "echo ok"',
        '    model: "  sup-model  "',
        '  implementer:',
        '    harness: "command"',
        '    command: "echo impl"',
        '    model: "impl-model"',
      ].join('\n'),
      'utf8',
    );

    await saveRegistry(home, {
      projects: [
        {
          slug: 'acme__bad',
          owner: 'acme',
          repo: 'bad',
          checkout: badProjectDir,
          addedAt: new Date().toISOString(),
        },
        {
          slug: 'acme__good',
          owner: 'acme',
          repo: 'good',
          checkout: `  ${goodProjectDir}  `,
          addedAt: new Date().toISOString(),
        },
      ],
    });

    const binding = await loadSupervisorBinding(home, { spawn: dummySpawn });
    assert.equal(binding.worktree, goodProjectDir);
    assert.equal(binding.model, 'sup-model');
    assert.equal(binding.adapter.name, 'command');
  });
});

test('bindingFromProjects falls back to implementer with trimmed harness, model, and checkout', async () => {
  await withHome(async (home) => {
    const implProjectDir = join(home, 'impl-project');
    await mkdir(implProjectDir, { recursive: true });

    await writeFile(
      join(implProjectDir, '.solosteward.yml'),
      [
        'roles:',
        '  implementer:',
        '    harness: "  command  "',
        '    command: "echo impl"',
        '    model: "  impl-model  "',
      ].join('\n'),
      'utf8',
    );

    await saveRegistry(home, {
      projects: [
        {
          slug: 'acme__impl',
          owner: 'acme',
          repo: 'impl',
          checkout: `  ${implProjectDir}  `,
          addedAt: new Date().toISOString(),
        },
      ],
    });

    const binding = await loadSupervisorBinding(home, { spawn: dummySpawn });
    assert.equal(binding.worktree, implProjectDir);
    assert.equal(binding.model, 'impl-model');
    assert.equal(binding.adapter.name, 'command');
  });
});

test('loadSupervisorBinding rejects malformed home without TypeError', async () => {
  const cases = [undefined, null, 1, true, Symbol('home'), Object.create(null), '', '   ', 'ok\0no', ['/tmp'], { home: '/tmp' }];
  for (const home of cases) {
    await rejectsError(() => loadSupervisorBinding(home, { spawn: dummySpawn }), /home must be a non-blank string without NUL bytes/);
  }
});

test('loadSupervisorBinding rejects malformed deps without TypeError', async () => {
  const home = '/tmp/solosteward-binding-home';
  for (const deps of [null, 1, 'deps', true, Symbol('deps'), []]) {
    await rejectsError(() => loadSupervisorBinding(home, deps), /deps must be a plain object/);
  }
});

test('loadSupervisorBinding accepts null-prototype deps and binding records', async () => {
  const home = '/tmp/solosteward-binding-home';
  const adapter = Object.create(null);
  adapter.name = 'null-proto';
  adapter.runSession = () => ({ ok: true });
  const binding = Object.create(null);
  binding.adapter = adapter;
  binding.model = 'm';
  binding.worktree = '/tmp/wt';
  const deps = Object.create(null);
  deps.binding = binding;
  const loaded = await loadSupervisorBinding(home, deps);
  assert.equal(loaded, binding);
  assert.equal(loaded.adapter.name, 'null-proto');
});

test('loadSupervisorBinding rejects malformed deps.binding and safely formats adapter.name', async () => {
  const home = '/tmp/solosteward-binding-home';
  const symbolName = Symbol('nope');
  const nullName = Object.create(null);
  const cases = [
    ['string binding', 'binding', /deps\.binding must be a plain object/],
    ['numeric binding', 1, /deps\.binding must be a plain object/],
    ['array binding', [], /deps\.binding must be a plain object/],
    ['symbol binding', Symbol('binding'), /deps\.binding must be a plain object/],
    ['null adapter', { adapter: null, model: 'm', worktree: '/tmp' }, /deps\.binding\.adapter must be an object/],
    ['symbol adapter', { adapter: Symbol('adapter'), model: 'm', worktree: '/tmp' }, /deps\.binding\.adapter must be an object/],
    ['array adapter', { adapter: [], model: 'm', worktree: '/tmp' }, /deps\.binding\.adapter must be an object/],
    ['missing runSession', { adapter: { name: 'x' }, model: 'm', worktree: '/tmp' }, /harness "x" does not support resumable sessions/],
    ['symbol name', { adapter: { name: symbolName }, model: 'm', worktree: '/tmp' }, /harness "Symbol\(nope\)" does not support resumable sessions/],
    ['null-proto name', { adapter: { name: nullName }, model: 'm', worktree: '/tmp' }, /harness "\[object Object\]" does not support resumable sessions/],
    ['non-function runSession', { adapter: { name: 'x', runSession: 1 }, model: 'm', worktree: '/tmp' }, /does not support resumable sessions/],
    ['blank model', { adapter: sessionAdapter(), model: '   ', worktree: '/tmp' }, /deps\.binding\.model must be a non-blank string without NUL bytes/],
    ['symbol model', { adapter: sessionAdapter(), model: Symbol('model'), worktree: '/tmp' }, /deps\.binding\.model must be a non-blank string without NUL bytes/],
    ['nul model', { adapter: sessionAdapter(), model: 'm\0', worktree: '/tmp' }, /deps\.binding\.model must be a non-blank string without NUL bytes/],
    ['blank worktree', { adapter: sessionAdapter(), model: 'm', worktree: '  ' }, /deps\.binding\.worktree must be a non-blank string without NUL bytes/],
    ['nul worktree', { adapter: sessionAdapter(), model: 'm', worktree: '/tmp/\0wt' }, /deps\.binding\.worktree must be a non-blank string without NUL bytes/],
    ['symbol worktree', { adapter: sessionAdapter(), model: 'm', worktree: Symbol('wt') }, /deps\.binding\.worktree must be a non-blank string without NUL bytes/],
    ['null-proto worktree', { adapter: sessionAdapter(), model: 'm', worktree: Object.create(null) }, /deps\.binding\.worktree must be a non-blank string without NUL bytes/],
  ];
  for (const [label, binding, pattern] of cases) {
    await rejectsError(() => loadSupervisorBinding(home, { binding }), pattern);
    assert.equal(typeof label, 'string');
  }
});

test('loadSupervisorBinding rejects non-string supervisor names without TypeError', async () => {
  const home = '/tmp/solosteward-binding-home';
  for (const supervisor of [Symbol('sup'), Object.create(null), 1, null]) {
    await rejectsError(
      () => loadSupervisorBinding(home, { spawn: dummySpawn, supervisor }),
      /supervisor must be a string without NUL bytes/,
    );
  }
  await rejectsError(
    () => loadSupervisorBinding(home, { spawn: dummySpawn, supervisor: 'bad\0name' }),
    /supervisor must not contain NUL|supervisor must be a string without NUL bytes/,
  );
});

test('bindingFromRole requires a function spawn and a plain env object', async () => {
  await withHome(async (home) => {
    await writeJson(supervisorConfigPath(home), {
      harness: 'command',
      command: 'echo ok',
      model: 'base-model',
      worktree: '/tmp/base-wt',
    });
    for (const spawn of [undefined, null, 1, 'spawn', {}, []] ) {
      await rejectsError(() => loadSupervisorBinding(home, { spawn }), /supervise requires spawn/);
    }
    for (const env of [null, 1, 'PATH=1', [], Symbol('env')]) {
      await rejectsError(() => loadSupervisorBinding(home, { spawn: dummySpawn, env }), /deps\.env must be a plain object/);
    }
    const nullEnv = Object.create(null);
    nullEnv.PATH = '/usr/bin';
    const binding = await loadSupervisorBinding(home, { spawn: dummySpawn, env: nullEnv });
    assert.equal(binding.model, 'base-model');
    const withProcessEnv = await loadSupervisorBinding(home, { spawn: dummySpawn, env: process.env });
    assert.equal(withProcessEnv.worktree, '/tmp/base-wt');
  });
});

test('bindingFromFile rejects NUL worktree and NUL owned checkout before spawn', async () => {
  await withHome(async (home) => {
    await writeJson(supervisorConfigPath(home), {
      harness: 'command',
      command: 'echo ok',
      model: 'base-model',
      worktree: '/tmp/base\0wt',
    });
    await rejectsError(() => loadSupervisorBinding(home, {}), /worktree must be a non-blank string without NUL bytes/);
  });

  await withHome(async (home) => {
    await writeJson(supervisorConfigPath(home), {
      harness: 'command',
      command: 'echo ok',
      model: 'base-model',
      worktree: '   ',
    });
    await saveRegistry(home, {
      projects: [projectRecord('acme__nul', '/tmp/checkout\0bad')],
    });
    assert.deepEqual(await loadRegistry(home), { projects: [] });
    await rejectsError(() => loadSupervisorBinding(home, { spawn: dummySpawn }), /supervisor\.json requires harness, model, and worktree/);
  });

  await withHome(async (home) => {
    await writeJson(supervisorConfigPath(home), {
      harness: 'command',
      command: 'echo ok',
      model: 'base-model',
      worktree: '/tmp/base-wt',
    });
    await writeJson(supervisorConfigPath(home, 'named'), {
      worktree: '/tmp/named\0wt',
    });
    await rejectsError(
      () => loadSupervisorBinding(home, { spawn: dummySpawn, supervisor: 'named' }),
      /worktree must be a non-blank string without NUL bytes/,
    );
  });
});

test('bindingFromProjects rejects NUL checkout and skips nullish project entries and nullish roles', async () => {
  await withHome(async (home) => {
    await saveRegistry(home, {
      projects: [projectRecord('acme__nul', '/tmp/only\0checkout')],
    });
    assert.deepEqual(await loadRegistry(home), { projects: [] });
    await rejectsError(
      () => loadSupervisorBinding(home, { spawn: dummySpawn }),
      /supervisor session harness is not configured/,
    );
  });

  await withHome(async (home) => {
    const good = join(home, 'good-project');
    await mkdir(good, { recursive: true });
    await writeFile(
      join(good, '.solosteward.yml'),
      [
        'roles:',
        '  supervisor:',
        '    harness: command',
        '    command: echo ok',
        '    model: from-good',
      ].join('\n'),
      'utf8',
    );
    await mkdir(join(home, '.solosteward'), { recursive: true });
    await writeFile(
      registryPath(home),
      `${JSON.stringify({
        projects: [
          null,
          'nope',
          [],
          { slug: 1 },
          projectRecord('acme__good', `  ${good}  `),
        ],
      }, null, 2)}\n`,
      'utf8',
    );
    const binding = await loadSupervisorBinding(home, { spawn: dummySpawn });
    assert.equal(binding.worktree, good);
    assert.equal(binding.model, 'from-good');
  });

  await withHome(async (home) => {
    const badRoles = join(home, 'bad-roles');
    await mkdir(join(home, '.solosteward'), { recursive: true });
    await mkdir(badRoles, { recursive: true });
    await writeFile(
      join(home, '.solosteward', 'config.yml'),
      [
        'roles:',
        '  supervisor:',
        '    harness: "command"',
        '    command: "echo ok"',
        '    model: "from-global"',
      ].join('\n'),
      'utf8',
    );
    for (const roles of ['roles: null', 'roles: []', 'roles: "nope"', 'roles:\n  implementer: null\n  supervisor: nope']) {
      await writeFile(join(badRoles, '.solosteward.yml'), `${roles}\n`, 'utf8');
      await saveRegistry(home, { projects: [projectRecord('acme__badroles', badRoles)] });
      const binding = await loadSupervisorBinding(home, { spawn: dummySpawn });
      assert.equal(binding.model, 'from-global', roles);
      assert.equal(binding.worktree, badRoles);
    }
  });
});

test('defaultForge rejects malformed home, project, checkout, slug, and env before touching the filesystem', async () => {
  const root = await mkdtemp(join(tmpdir(), 'solosteward-forge-reject-'));
  const checkout = join(root, 'missing-checkout');
  const home = join(root, 'missing-home');
  try {
  const validProject = projectRecord('acme__alpha', checkout);
  for (const badHome of [undefined, null, '', '   ', 'home\0nul', Symbol('home'), Object.create(null), 4]) {
    await rejectsError(() => defaultForge(badHome, validProject), /home must be a non-blank string without NUL bytes/);
  }
  for (const project of [null, undefined, 1, 'project', [], Symbol('project')]) {
    await rejectsError(() => defaultForge(home, project), /project must be a plain object/);
  }
  await rejectsError(
    () => defaultForge(home, Object.create(null)),
    /project\.checkout must be a non-blank string without NUL bytes/,
  );
  for (const badCheckout of [undefined, null, '', '   ', Symbol('checkout'), Object.create(null), 'path\0nul', 3]) {
    await rejectsError(
      () => defaultForge(home, { ...validProject, checkout: badCheckout }),
      /project\.checkout must be a non-blank string without NUL bytes/,
    );
  }
  for (const badSlug of [undefined, null, '', '   ', Symbol('slug'), Object.create(null), 'slug\0nul', 9]) {
    await rejectsError(
      () => defaultForge(home, { ...validProject, slug: badSlug }),
      /project\.slug must be a non-blank string without NUL bytes/,
    );
  }
  await rejectsError(
    () => defaultForge(home, validProject, []),
    /env must be a plain object/,
  );
  await rejectsError(() => defaultForge(home, validProject, 'nope'), /env must be a plain object/);
  await rejectsError(() => defaultForge(home, validProject, Symbol('env')), /env must be a plain object/);
  await assert.rejects(access(join(checkout, '.roundtable')), { code: 'ENOENT' });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('defaultForge accepts a plain project and returns lane forge services', async () => {
  await withHome(async (home) => {
    const checkout = join(home, 'checkout');
    await mkdir(checkout, { recursive: true });
    const project = Object.assign(Object.create(null), projectRecord('acme__alpha', checkout));
    const forge = await defaultForge(home, project, process.env);
    assert.equal(typeof forge.listIssues, 'function');
    assert.equal(typeof forge.comment, 'function');
    const nullEnv = Object.create(null);
    const again = await defaultForge(home, projectRecord('acme__alpha', checkout), nullEnv);
    assert.equal(typeof again.closeIssue, 'function');
  });
});
