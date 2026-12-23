import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { loadSupervisorBinding } from '../../runtime/supervisor-control/binding.ts';
import { saveRegistry, supervisorConfigPath } from '../../runtime/registry.ts';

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
