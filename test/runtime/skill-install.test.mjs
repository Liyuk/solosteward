import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { lstat, mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { IN_REPO_DIR } from '../../runtime/project-paths.ts';
import { installSkill, missingDirs, readManifest, uninstallSkill } from '../../runtime/skill-install.ts';

const MANIFEST_REL = join('.claude/skills/roundtable-work', `${IN_REPO_DIR}-manifest.json`);

async function withTempRoot(fn) {
  const base = await mkdtemp(join(tmpdir(), 'rt-skill-install-'));
  try {
    return await fn(base);
  } finally {
    await rm(base, { recursive: true, force: true });
  }
}

async function writeManifest(skillRoot, content) {
  const path = join(skillRoot, MANIFEST_REL);
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, typeof content === 'string' ? content : JSON.stringify(content));
  return path;
}

test('readManifest returns null when manifest is missing', async () => {
  await withTempRoot(async (root) => {
    assert.equal(await readManifest(root), null);
  });
});

test('readManifest rejects invalid JSON and non-object or malformed manifests', async () => {
  const badPayloads = [
    '{not-json',
    'null',
    '[]',
    '"hello"',
    '42',
    'true',
    {},
    { version: 1, files: 'not-an-array', dirs: [] },
    { version: 1, files: [], dirs: 'not-an-array' },
    { version: 1, files: [123], dirs: [] },
    { version: 1, files: [], dirs: [null] },
    { version: 1, files: ['a'] },
    { version: 1, dirs: ['a'] },
  ];

  for (const payload of badPayloads) {
    await withTempRoot(async (root) => {
      await writeManifest(root, payload);
      await assert.rejects(
        () => readManifest(root),
        /malformed skill install manifest/,
        `expected rejection for payload: ${JSON.stringify(payload)}`,
      );
    });
  }
});

test('readManifest accepts valid manifest shape', async () => {
  await withTempRoot(async (root) => {
    await writeManifest(root, { version: 1, files: ['a.txt'], dirs: ['sub'] });
    const manifest = await readManifest(root);
    assert.deepEqual(manifest, { version: 1, files: ['a.txt'], dirs: ['sub'] });
  });
});

test('installSkill and uninstallSkill round-trip cleanly', async () => {
  await withTempRoot(async (base) => {
    const skillRoot = join(base, 'project');
    const shippedThin = join(base, 'shipped-thin');
    const shippedAgents = join(base, 'shipped-agents');
    const shippedSolosteward = join(base, 'shipped-solosteward');
    await mkdir(skillRoot, { recursive: true });
    await mkdir(join(shippedThin, 'nested'), { recursive: true });
    await mkdir(shippedAgents, { recursive: true });
    await mkdir(shippedSolosteward, { recursive: true });
    await writeFile(join(shippedThin, 'SKILL.md'), 'skill\n');
    await writeFile(join(shippedThin, 'nested', 'helper.md'), 'helper\n');
    await writeFile(join(shippedAgents, 'rt-worker.md'), 'agent\n');
    await writeFile(join(shippedSolosteward, 'SKILL.md'), 'solosteward\n');

    const installed = await installSkill({
      skillRoot,
      withAgents: true,
      shipped: { thinDir: shippedThin, agentsDir: shippedAgents, solostewardDir: shippedSolosteward },
    });
    assert.ok(installed.written.length > 0);
    assert.equal(await readFile(join(skillRoot, '.claude/skills/roundtable-work/SKILL.md'), 'utf8'), 'skill\n');
    assert.equal(await readFile(join(skillRoot, '.agents/skills/roundtable-work/SKILL.md'), 'utf8'), 'skill\n');
    assert.equal(await readFile(join(skillRoot, '.claude/skills/solosteward/SKILL.md'), 'utf8'), 'solosteward\n');
    assert.equal(await readFile(join(skillRoot, '.agents/skills/solosteward/SKILL.md'), 'utf8'), 'solosteward\n');
    assert.equal(await readFile(join(skillRoot, '.claude/agents/rt-worker.md'), 'utf8'), 'agent\n');

    const uninstalled = await uninstallSkill({ skillRoot });
    assert.ok(uninstalled.removed.length > 0);
    assert.equal(existsSync(join(skillRoot, '.claude')), false);
    assert.equal(existsSync(join(skillRoot, '.agents')), false);
    assert.equal(existsSync(skillRoot), true);
  });
});

test('installSkill with default SHIPPED installs both solosteward and roundtable-work', async () => {
  await withTempRoot(async (skillRoot) => {
    await installSkill({ skillRoot });
    assert.equal(existsSync(join(skillRoot, '.claude/skills/solosteward/SKILL.md')), true);
    assert.equal(existsSync(join(skillRoot, '.agents/skills/solosteward/SKILL.md')), true);
    assert.equal(existsSync(join(skillRoot, '.claude/skills/roundtable-work/SKILL.md')), true);
    assert.equal(existsSync(join(skillRoot, '.agents/skills/roundtable-work/SKILL.md')), true);

    await uninstallSkill({ skillRoot });
    assert.equal(existsSync(join(skillRoot, '.claude')), false);
    assert.equal(existsSync(join(skillRoot, '.agents')), false);
  });
});

test('uninstallSkill rejects absolute paths, .. escapes, and ./empty entries without deleting anything', async () => {
  const badEntries = [
    { kind: 'files', value: '' },
    { kind: 'files', value: '.' },
    { kind: 'files', value: './' },
    { kind: 'files', value: 'sub/..' },
    { kind: 'files', value: '..' },
    { kind: 'files', value: '../outside.txt' },
    { kind: 'files', value: 'sub/../../outside.txt' },
    { kind: 'dirs', value: '' },
    { kind: 'dirs', value: '.' },
    { kind: 'dirs', value: './' },
    { kind: 'dirs', value: '..' },
    { kind: 'dirs', value: '../outside-dir' },
  ];

  for (const { kind, value } of badEntries) {
    await withTempRoot(async (base) => {
      const skillRoot = join(base, 'skill-root');
      const outsideFile = join(base, 'outside.txt');
      const outsideDir = join(base, 'outside-dir');
      const validFile = join(skillRoot, 'keep.txt');
      await mkdir(skillRoot, { recursive: true });
      await mkdir(outsideDir, { recursive: true });
      await writeFile(outsideFile, 'outside\n');
      await writeFile(validFile, 'keep\n');

      const manifest = {
        version: 1,
        files: kind === 'files' ? ['keep.txt', value] : ['keep.txt'],
        dirs: kind === 'dirs' ? [value] : [],
      };
      await writeManifest(skillRoot, manifest);

      await assert.rejects(() => uninstallSkill({ skillRoot }), /invalid manifest entry|escapes skillRoot/);
      assert.equal(existsSync(outsideFile), true, `outside file must remain for ${kind}=${JSON.stringify(value)}`);
      assert.equal(existsSync(outsideDir), true, `outside dir must remain for ${kind}=${JSON.stringify(value)}`);
      assert.equal(existsSync(validFile), true, `valid file must remain untouched before validation passes for ${kind}=${JSON.stringify(value)}`);
      assert.equal(existsSync(skillRoot), true);
    });
  }

  // Also test absolute paths (both outside and inside skillRoot).
  await withTempRoot(async (base) => {
    const skillRoot = join(base, 'skill-root');
    const outsideFile = join(base, 'outside.txt');
    const insideFile = join(skillRoot, 'inside.txt');
    await mkdir(skillRoot, { recursive: true });
    await writeFile(outsideFile, 'outside\n');
    await writeFile(insideFile, 'inside\n');

    for (const abs of [outsideFile, insideFile]) {
      await writeManifest(skillRoot, { version: 1, files: ['inside.txt', abs], dirs: [] });
      await assert.rejects(() => uninstallSkill({ skillRoot }), /invalid manifest entry/);
      assert.equal(existsSync(outsideFile), true);
      assert.equal(existsSync(insideFile), true);

      await writeManifest(skillRoot, { version: 1, files: ['inside.txt'], dirs: [abs] });
      await assert.rejects(() => uninstallSkill({ skillRoot }), /invalid manifest entry/);
      assert.equal(existsSync(outsideFile), true);
      assert.equal(existsSync(insideFile), true);
    }
  });
});

test('uninstallSkill allows valid relative filenames starting with ..', async () => {
  await withTempRoot(async (base) => {
    const skillRoot = join(base, 'skill-root');
    await mkdir(skillRoot, { recursive: true });
    const dotdotFile = join(skillRoot, '..hidden');
    await writeFile(dotdotFile, 'ok\n');
    await writeManifest(skillRoot, { version: 1, files: ['..hidden', MANIFEST_REL], dirs: [] });

    const res = await uninstallSkill({ skillRoot });
    assert.deepEqual(res.removed, [resolve(skillRoot, '..hidden'), resolve(skillRoot, MANIFEST_REL)]);
    assert.equal(existsSync(dotdotFile), false);
  });
});

test('missingDirs terminates cleanly at filesystem roots', () => {
  const root = resolve('/');
  const target = join(root, 'nonexistent-a', 'nonexistent-b');
  const dirs = missingDirs(target, () => false);
  assert.deepEqual(dirs, [root, join(root, 'nonexistent-a'), target]);

  const stopAtRoot = missingDirs(target, (p) => p === root);
  assert.deepEqual(stopAtRoot, [join(root, 'nonexistent-a'), target]);
});

test('installSkill into a not-yet-existing skillRoot records only confined dirs and round-trips', async () => {
  await withTempRoot(async (base) => {
    const skillRoot = join(base, 'missing-parent', 'skill-root');
    const shippedThin = join(base, 'shipped-thin');
    const shippedAgents = join(base, 'shipped-agents');
    await mkdir(shippedThin, { recursive: true });
    await mkdir(shippedAgents, { recursive: true });
    await writeFile(join(shippedThin, 'SKILL.md'), 'skill\n');

    await installSkill({
      skillRoot,
      shipped: { thinDir: shippedThin, agentsDir: shippedAgents },
    });

    const manifest = await readManifest(skillRoot);
    assert.ok(manifest);
    assert.ok(manifest.dirs.length > 0);
    for (const dir of manifest.dirs) {
      assert.ok(dir !== '' && dir !== '.' && dir !== '..' && !dir.startsWith('../'), `unexpected dir entry: ${JSON.stringify(dir)}`);
    }

    await uninstallSkill({ skillRoot });
    assert.equal(existsSync(join(skillRoot, '.claude')), false);
    assert.equal(existsSync(join(skillRoot, '.agents')), false);
    assert.equal(existsSync(skillRoot), true);
  });
});

test('installSkill with empty thinDir creates manifest directory and round-trips', async () => {
  await withTempRoot(async (base) => {
    const skillRoot = join(base, 'project');
    const shippedThin = join(base, 'empty-thin');
    const shippedAgents = join(base, 'empty-agents');
    await mkdir(shippedThin, { recursive: true });
    await mkdir(shippedAgents, { recursive: true });

    const installed = await installSkill({
      skillRoot,
      shipped: { thinDir: shippedThin, agentsDir: shippedAgents },
    });
    assert.deepEqual(installed.written, [join(skillRoot, MANIFEST_REL)]);
    assert.equal(existsSync(join(skillRoot, MANIFEST_REL)), true);

    const manifest = await readManifest(skillRoot);
    assert.ok(manifest);
    assert.deepEqual(manifest.files, [MANIFEST_REL]);
    assert.deepEqual(manifest.dirs, ['.claude', '.claude/skills', '.claude/skills/roundtable-work']);

    await uninstallSkill({ skillRoot });
    assert.equal(existsSync(join(skillRoot, '.claude')), false);
    assert.equal(existsSync(skillRoot), true);
  });
});

test('uninstallSkill removes nested empty directories even when manifest.dirs is out of order', async () => {
  await withTempRoot(async (skillRoot) => {
    const deepest = join(skillRoot, 'a', 'b', 'c');
    await mkdir(deepest, { recursive: true });
    // Deliberately unordered: parent precedes child, and includes duplicates with different spellings.
    await writeManifest(skillRoot, {
      version: 1,
      files: [MANIFEST_REL],
      dirs: ['a', 'a/b/c', 'a/b', 'a/b/', 'a/./b/c', '.claude', '.claude/skills/roundtable-work', '.claude/skills'],
    });

    await uninstallSkill({ skillRoot });
    assert.equal(existsSync(join(skillRoot, 'a')), false);
    assert.equal(existsSync(join(skillRoot, '.claude')), false);
    assert.equal(existsSync(skillRoot), true);
  });
});

test('readManifest, installSkill, and uninstallSkill throw TypeError for invalid skillRoot', async () => {
  const invalidValues = [undefined, null, 0, 42, {}, [], '', '   ', '\t\n'];
  await withTempRoot(async (base) => {
    const cwdBefore = process.cwd();
    process.chdir(base);
    try {
      for (const bad of invalidValues) {
        await assert.rejects(() => readManifest(bad), TypeError, `readManifest should reject ${String(bad)}`);
        await assert.rejects(() => installSkill({ skillRoot: bad }), TypeError, `installSkill should reject ${String(bad)}`);
        await assert.rejects(() => uninstallSkill({ skillRoot: bad }), TypeError, `uninstallSkill should reject ${String(bad)}`);
      }
      assert.deepEqual(await readdir(base), []);
    } finally {
      process.chdir(cwdBefore);
    }
  });
});

test('uninstallSkill unlinks dangling symlinks, skips absent files, and removes empty parent dirs', async () => {
  await withTempRoot(async (skillRoot) => {
    const dir = join(skillRoot, 'links');
    await mkdir(dir, { recursive: true });
    const dangling = join(dir, 'dangling-link');
    await symlink(join(skillRoot, 'does-not-exist'), dangling);
    const absent = join(dir, 'already-gone.txt');
    await writeManifest(skillRoot, {
      version: 1,
      files: ['links/dangling-link', 'links/already-gone.txt', MANIFEST_REL],
      dirs: ['links', '.claude', '.claude/skills', '.claude/skills/roundtable-work'],
    });

    const res = await uninstallSkill({ skillRoot });
    assert.deepEqual(res.removed, [resolve(dangling), resolve(skillRoot, MANIFEST_REL)]);
    await assert.rejects(() => lstat(dangling), { code: 'ENOENT' });
    await assert.rejects(() => lstat(absent), { code: 'ENOENT' });
    assert.equal(existsSync(dir), false);
    assert.equal(existsSync(join(skillRoot, '.claude')), false);
    assert.equal(existsSync(skillRoot), true);
  });
});

test('installSkill writes manifest atomically without leaving stray temp files', async () => {
  await withTempRoot(async (base) => {
    const skillRoot = join(base, 'project');
    const shippedThin = join(base, 'shipped-thin');
    const shippedAgents = join(base, 'shipped-agents');
    await mkdir(shippedThin, { recursive: true });
    await mkdir(shippedAgents, { recursive: true });
    await writeFile(join(shippedThin, 'SKILL.md'), 'skill\n');

    await installSkill({
      skillRoot,
      shipped: { thinDir: shippedThin, agentsDir: shippedAgents },
    });

    const manifestDir = dirname(join(skillRoot, MANIFEST_REL));
    const entries = await readdir(manifestDir);
    assert.deepEqual(
      entries.filter((name) => name.includes('.tmp-')),
      [],
    );
  });
});

test('installSkill overwrites existing manifest atomically without leaving stray temp files', async () => {
  await withTempRoot(async (base) => {
    const skillRoot = join(base, 'project');
    const shippedThin = join(base, 'shipped-thin');
    const shippedAgents = join(base, 'shipped-agents');
    const manifestPath = join(skillRoot, MANIFEST_REL);
    await mkdir(shippedThin, { recursive: true });
    await mkdir(shippedAgents, { recursive: true });
    await writeFile(join(shippedThin, 'SKILL.md'), 'skill\n');
    await installSkill({
      skillRoot,
      shipped: { thinDir: shippedThin, agentsDir: shippedAgents },
    });
    const manifestDir = dirname(manifestPath);
    await writeFile(join(shippedThin, 'SKILL.md'), 'skill-v2\n');
    await installSkill({
      skillRoot,
      shipped: { thinDir: shippedThin, agentsDir: shippedAgents },
    });
    const entries = await readdir(manifestDir);
    assert.deepEqual(
      entries.filter((name) => name.includes('.tmp-')),
      [],
    );
    assert.equal(await readFile(join(skillRoot, '.claude/skills/roundtable-work/SKILL.md'), 'utf8'), 'skill-v2\n');
  });
});
