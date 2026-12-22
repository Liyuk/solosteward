import test from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { execFileSync, spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../..', import.meta.url));
const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
const BIN = join(root, pkg.bin.solosteward);

const COMPILER_NAMES = ['tsc', 'tsx', 'ts-node', 'esbuild', 'swc'];

function compilerGuardDir(marker) {
  const dir = mkdtempSync(join(tmpdir(), 'rt-pack-guard-'));
  for (const name of COMPILER_NAMES) {
    const path = join(dir, name);
    writeFileSync(path, `#!/bin/sh\n: > "${marker}"\nexit 1\n`);
    chmodSync(path, 0o755);
  }
  return dir;
}

function tarballPaths(tarball) {
  return execFileSync('tar', ['tzf', tarball], { encoding: 'utf8' })
    .trim()
    .split('\n')
    .filter(Boolean);
}

function packFilename(stdout) {
  const parsed = JSON.parse(stdout);
  const entry = Array.isArray(parsed) ? parsed[0] : Object.values(parsed)[0];
  return entry.filename;
}

test('npm pack includes the TypeScript entry and no emit directory', () => {
  const pack = spawnSync('npm', ['pack', '--json', '--silent'], { cwd: root, encoding: 'utf8' });
  assert.equal(pack.status, 0, pack.stderr || pack.stdout);
  const filename = packFilename(pack.stdout);
  const tarball = join(root, filename);
  try {
    const files = tarballPaths(tarball);
    const main = pkg.main ?? pkg.exports?.['.'];
    assert.ok(main, 'package.json must name a TypeScript entry');
    assert.ok(main.endsWith('.ts'), 'the published entry must be TypeScript source');
    const packedMain = files.find((path) => path.endsWith(main.replace(/^\.\//, '')));
    assert.ok(packedMain, `packed files must include ${main}`);
    for (const path of files) {
      assert.ok(!/(^|\/)dist\//.test(path), `emit directory must not be packed: ${path}`);
      assert.ok(!/(^|\/)build\//.test(path), `emit directory must not be packed: ${path}`);
    }
    assert.equal(pkg.scripts?.build, undefined, 'the package must not define a build script');
    assert.equal(pkg.scripts?.prepack, undefined, 'pack must not compile the tree');
  } finally {
    rmSync(tarball, { force: true });
  }
});

test('node runs the bin without starting a compiler process', (t) => {
  const marker = join(tmpdir(), `rt-compiler-${process.pid}-${Date.now()}`);
  t.after(() => rmSync(marker, { force: true }));
  const guard = compilerGuardDir(marker);
  t.after(() => rmSync(guard, { recursive: true, force: true }));
  const env = { ...process.env, PATH: `${guard}:${process.env.PATH}` };

  const usage = spawnSync(process.execPath, [BIN], { encoding: 'utf8', env });
  assert.equal(usage.status, 2, usage.stderr);
  assert.match(usage.stderr, /usage: solosteward/);
  assert.equal(spawnSync(process.execPath, ['-e', `require('fs').accessSync(${JSON.stringify(marker)})`]).status, 1);

  const pack = spawnSync('npm', ['pack', '--json', '--silent'], { cwd: root, encoding: 'utf8' });
  assert.equal(pack.status, 0, pack.stderr || pack.stdout);
  const filename = packFilename(pack.stdout);
  const tarball = join(root, filename);
  const installRoot = mkdtempSync(join(tmpdir(), 'rt-pack-install-'));
  t.after(() => {
    rmSync(tarball, { force: true });
    rmSync(installRoot, { recursive: true, force: true });
  });
  execFileSync('tar', ['xzf', tarball, '-C', installRoot]);
  const packedRoot = join(installRoot, 'package');
  for (const binRel of [pkg.bin.solosteward, pkg.bin.steward]) {
    const packedBin = join(packedRoot, binRel);
    const packed = spawnSync(process.execPath, [packedBin], { encoding: 'utf8', env, cwd: packedRoot });
    assert.equal(packed.status, 2, packed.stderr);
    assert.match(packed.stderr, /usage: solosteward/);
    assert.equal(spawnSync(process.execPath, ['-e', `require('fs').accessSync(${JSON.stringify(marker)})`]).status, 1);
  }
});