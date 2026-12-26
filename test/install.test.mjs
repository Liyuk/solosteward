import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { apply, exists, formatInstallError, harnessDirs, plan, runInstall, skillSource, skillVersion } from '../scripts/install.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
const installer = fileURLToPath(new URL('../scripts/install.mjs', import.meta.url));
const sandbox = mkdtempSync(join(tmpdir(), 'rtw-install-env-'));
after(() => rmSync(sandbox, { recursive: true, force: true }));
// Private HOME, XDG and RTW dirs for every child, so the default install never touches the real home.
const env = {
  ...process.env,
  HOME: join(sandbox, 'home'),
  XDG_CONFIG_HOME: join(sandbox, 'config'),
  XDG_STATE_HOME: join(sandbox, 'state'),
  RTW_CONFIG_DIR: join(sandbox, 'rtw-config'),
  RTW_STATE_DIR: join(sandbox, 'rtw-state'),
};
const install = (...args) => JSON.parse(execFileSync(process.execPath, [installer, ...args, '--json'], { encoding: 'utf8', env }));
// The default install resolves the project from git, so every target is a fixture repo with one commit.
const workspace = (t) => {
  const target = mkdtempSync(join(tmpdir(), 'rtw-install-'));
  t.after(() => rmSync(target, { recursive: true, force: true }));
  execFileSync('git', ['init', '-q'], { cwd: target });
  execFileSync('git', ['-c', 'user.email=t@example.invalid', '-c', 'user.name=t', 'commit', '-q', '--allow-empty', '-m', 'init'], { cwd: target });
  return target;
};

test('dry run plans the install but writes nothing', (t) => {
  const target = workspace(t);
  const result = install('--target', target, '--workspace-skill', '--dry-run');
  assert.equal(result.dryRun, true);
  assert.ok(result.summary.create > 0);
  assert.equal(existsSync(join(target, '.roundtable')), false);
  assert.equal(existsSync(join(target, '.claude')), false);
});

test('--workspace-skill installs a self-contained skill for both harnesses', (t) => {
  const target = workspace(t);
  install('--target', target, '--workspace-skill');
  for (const dir of ['.claude/skills/roundtable-work', '.agents/skills/roundtable-work']) {
    assert.ok(existsSync(join(target, dir, 'SKILL.md')), `${dir}/SKILL.md`);
  }
  for (const path of ['install.json', 'state', 'tickets', 'memory']) assert.equal(existsSync(join(target, '.roundtable', path)), false, path);
});

test('--workspace-skill prints the deprecation line to stdout', (t) => {
  const target = workspace(t);
  const out = execFileSync(process.execPath, [installer, '--target', target, '--workspace-skill'], { encoding: 'utf8', env });
  assert.match(out, /^DEPRECATED: --workspace-skill writes into the repository$/m);
});

test('--harness codex installs only the Agent Skills directory', (t) => {
  const target = workspace(t);
  install('--target', target, '--workspace-skill', '--harness', 'codex');
  assert.ok(existsSync(join(target, '.agents/skills/roundtable-work/SKILL.md')));
  assert.equal(existsSync(join(target, '.claude')), false);
});

test('rerunning is idempotent', (t) => {
  const target = workspace(t);
  install('--target', target, '--workspace-skill');
  const second = install('--target', target, '--workspace-skill', '--update');
  assert.equal(second.summary.create ?? 0, 0);
  assert.equal(second.summary.update ?? 0, 0);
});

test('edited skill files are kept unless --update is given', (t) => {
  const target = workspace(t);
  install('--target', target, '--workspace-skill', '--harness', 'claude');
  const skillFile = join(target, '.claude/skills/roundtable-work/SKILL.md');
  writeFileSync(skillFile, 'local edit\n');
  install('--target', target, '--workspace-skill', '--harness', 'claude');
  assert.equal(readFileSync(skillFile, 'utf8'), 'local edit\n');
  install('--target', target, '--workspace-skill', '--harness', 'claude', '--update');
  assert.notEqual(readFileSync(skillFile, 'utf8'), 'local edit\n');
});

test('rejects missing target and unknown harness', (t) => {
  assert.equal(spawnSync(process.execPath, [installer]).status, 2);
  assert.equal(spawnSync(process.execPath, [installer, '--target', workspace(t), '--harness', 'cursor']).status, 1);
});

const labelOf = (value) => {
  if (typeof value === 'symbol') return value.toString();
  if (value === null) return 'null';
  if (value === undefined) return 'undefined';
  if (typeof value === 'bigint') return `${value}n`;
  if (typeof value === 'object') return Object.prototype.toString.call(value);
  return String(value);
};

test('harnessDirs is a frozen null-prototype map', () => {
  assert.equal(Object.getPrototypeOf(harnessDirs), null);
  assert.equal(Object.isFrozen(harnessDirs), true);
  assert.deepEqual(Object.keys(harnessDirs), ['claude', 'codex']);
  for (const key of ['toString', 'constructor', 'valueOf', 'hasOwnProperty', '__proto__']) {
    assert.equal(Object.hasOwn(harnessDirs, key), false, key);
    assert.equal(harnessDirs[key], undefined, key);
  }
  assert.throws(() => { harnessDirs.claude = 'mutated'; }, TypeError);
  assert.equal(harnessDirs.claude, join('.claude', 'skills', 'roundtable-work'));
});

test('rejects prototype-key harnesses instead of throwing a raw TypeError', (t) => {
  const target = workspace(t);
  for (const name of ['toString', 'constructor', 'valueOf', 'hasOwnProperty', '__proto__']) {
    for (const args of [
      ['--target', target, '--harness', name],
      ['--target', target, '--workspace-skill', '--dry-run', '--harness', name],
    ]) {
      const result = spawnSync(process.execPath, [installer, ...args], { encoding: 'utf8', env });
      assert.equal(result.status, 1, `${name} ${args.join(' ')} status ${result.status}\n${result.stderr}`);
      assert.ok(result.stderr.includes(`unknown harness: ${name}`), result.stderr);
      assert.doesNotMatch(result.stderr, /TypeError|Received type function|path argument/);
    }
  }
});

test('rejects empty and whitespace CLI flags', (t) => {
  const target = workspace(t);
  const blanks = ['', '   ', '\t', '\n', ' \t\n '];
  for (const value of blanks) {
    const cases = [
      ['--target', value],
      ['--target', target, '--skill-root', value, '--dry-run'],
      ['--target', target, '--routing', value, '--dry-run'],
      ['--target', target, '--harness', value, '--dry-run'],
    ];
    for (const args of cases) {
      const flag = ['--skill-root', '--routing', '--harness'].find((name) => args.includes(name)) ?? '--target';
      const result = spawnSync(process.execPath, [installer, ...args], { encoding: 'utf8', env });
      assert.notEqual(result.status, 0, `${flag}=${JSON.stringify(value)} status ${result.status} stderr ${result.stderr}`);
      assert.ok((result.stderr ?? '').includes(flag), result.stderr);
      assert.doesNotMatch(result.stderr ?? '', /must be a string without null bytes|The "path" argument/);
    }
  }
  assert.equal(existsSync(join(root, '.claude')), false);
});

test('rejects NUL CLI flags before resolving paths', async (t) => {
  const target = workspace(t);
  const prev = process.exitCode;
  try {
    await assert.rejects(() => runInstall(['--target', '']), /--target must be a non-blank string without NUL bytes/);
    await assert.rejects(() => runInstall(['--target', '   ']), /--target/);
    await assert.rejects(() => runInstall(['--target', '\0']), /--target/);
    await assert.rejects(() => runInstall(['--target', 'bad\0path']), /--target must be a non-blank string without NUL bytes/);
    await assert.rejects(() => runInstall(['--target', target, '--skill-root', '']), /--skill-root/);
    await assert.rejects(() => runInstall(['--target', target, '--skill-root', '   ']), /--skill-root/);
    await assert.rejects(() => runInstall(['--target', target, '--skill-root', '\0']), /--skill-root/);
    await assert.rejects(() => runInstall(['--target', target, '--skill-root', '/tmp/x\0y']), /--skill-root/);
    await assert.rejects(() => runInstall(['--target', target, '--routing', '']), /--routing/);
    await assert.rejects(() => runInstall(['--target', target, '--routing', ' \0 ']), /--routing/);
    await assert.rejects(() => runInstall(['--target', target, '--harness', '']), /--harness/);
    await assert.rejects(() => runInstall(['--target', target, '--harness', 'claude\0codex']), /--harness/);
    await assert.rejects(() => runInstall(['--target', target, '--harness', 'toString']), /unknown harness: toString/);
  } finally {
    process.exitCode = prev;
  }
});

test('exists and skillVersion ignore malformed, nullish, Symbol, sparse, and throwing inputs', async () => {
  const version = await skillVersion(skillSource);
  assert.match(version, /^\d+\.\d+\.\d+$/);
  assert.equal(await exists(skillSource), true);
  assert.equal(await exists(join(skillSource, 'missing-not-there')), false);
  assert.equal(await skillVersion(join(skillSource, 'missing-not-there')), null);
  const hostile = {};
  Object.defineProperty(hostile, 'toString', { get() { throw new Error('boom'); } });
  Object.defineProperty(hostile, Symbol.toPrimitive, { get() { throw new Error('boom'); } });
  const bad = [
    undefined, null, 0, 1, false, true, {}, [], '', '   ', '\t\n', '\0', 'bad\0dir', ' \0 ',
    Symbol('dir'), 1n, new Date(), new Map(), Object.create(null), /x/, () => skillSource, [,'sparse'], hostile,
  ];
  for (const value of bad) {
    assert.equal(await exists(value), false, labelOf(value));
    assert.equal(await skillVersion(value), null, labelOf(value));
  }
});

test('plan guards malformed inputs and accepts null-prototype options', async (t) => {
  const target = mkdtempSync(join(tmpdir(), 'rtw-plan-'));
  t.after(() => rmSync(target, { recursive: true, force: true }));
  await assert.rejects(() => plan(undefined), TypeError);
  await assert.rejects(() => plan(null), /plain object/);
  await assert.rejects(() => plan('claude'), TypeError);
  await assert.rejects(() => plan([]), TypeError);
  await assert.rejects(() => plan(Object.create({ target, harnesses: ['claude'] })), /plain object/);
  const throwing = {};
  Object.defineProperty(throwing, 'target', { enumerable: true, get() { throw new Error('boom'); } });
  throwing.harnesses = ['claude'];
  await assert.rejects(() => plan(throwing), /target is malformed/);
  await assert.rejects(() => plan({ target: 'bad\0', harnesses: ['claude'] }), /NUL/);
  await assert.rejects(() => plan({ target: '   ', harnesses: ['claude'] }), /target/);
  await assert.rejects(() => plan({ target, harnesses: ['toString'] }), /unknown harness: toString/);
  await assert.rejects(() => plan({ target, harnesses: ['constructor'] }), /unknown harness: constructor/);
  await assert.rejects(() => plan({ target, harnesses: ['__proto__'] }), /unknown harness/);
  await assert.rejects(() => plan({ target, harnesses: [,'claude'] }), /sparse/);
  await assert.rejects(() => plan({ target, harnesses: ['claude', Symbol('codex')] }), /Symbol/);
  const sparseHarnesses = ['claude'];
  Object.defineProperty(sparseHarnesses, 1, { enumerable: true, get() { throw new Error('boom'); } });
  await assert.rejects(() => plan({ target, harnesses: sparseHarnesses }), /malformed/);
  await assert.rejects(() => plan({ target, harnesses: Object.create(null) }), /array/);
  const inheritedCandidates = Object.create({ file: join(target, 'inherited.json'), table: { version: 1 } });
  await assert.rejects(() => plan({ target, harnesses: ['claude'], candidates: inheritedCandidates }), /plain object/);
  const nulFile = Object.assign(Object.create(null), { file: 'bad\0file', table: { version: 1 } });
  await assert.rejects(() => plan({ target, harnesses: ['claude'], candidates: nulFile }), /NUL/);
  const badTable = {};
  Object.defineProperty(badTable, 'version', { enumerable: true, get() { throw new Error('nope'); } });
  await assert.rejects(() => plan({ target, harnesses: ['claude'], candidates: { file: join(target, 'c.json'), table: badTable } }), /malformed/);
  const symbolTable = { version: Symbol('v') };
  await assert.rejects(() => plan({ target, harnesses: ['claude'], candidates: { file: join(target, 'c.json'), table: symbolTable } }), /JSON-serializable|Symbol/);
  const sparseTable = { roles: [,] };
  await assert.rejects(() => plan({ target, harnesses: ['claude'], candidates: { file: join(target, 'c.json'), table: sparseTable } }), /sparse/);
  const symbolKey = { version: 1 };
  symbolKey[Symbol('extra')] = true;
  await assert.rejects(() => plan({ target, harnesses: ['claude'], candidates: { file: join(target, 'c.json'), table: symbolKey } }), /symbol keys/);

  const file = join(target, 'harness-candidates.json');
  const table = { version: 1, roles: { developer: [{ harness: 'codex', model: 'gpt' }] } };
  const planned = await plan({ target, harnesses: ['codex'], candidates: { file, table } });
  const write = planned.actions.find((action) => action.op === 'write');
  assert.equal(write.to, file);
  assert.equal(write.content, `${JSON.stringify(table, null, 2)}\n`);

  const opts = Object.create(null);
  opts.target = target;
  opts.harnesses = ['claude'];
  opts.update = false;
  const candidates = Object.create(null);
  candidates.file = file;
  candidates.table = Object.assign(Object.create(null), { version: 1 });
  opts.candidates = candidates;
  const nullProto = await plan(opts);
  assert.ok(nullProto.actions.some((action) => action.op === 'create'));
  assert.equal(nullProto.actions.find((action) => action.op === 'write').content, `${JSON.stringify({ version: 1 }, null, 2)}\n`);
});

test('apply guards malformed actions and writes valid null-prototype entries', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'rtw-apply-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const dest = join(dir, 'out.txt');
  const src = join(dir, 'src.txt');
  writeFileSync(src, 'hello\n');
  for (const bad of [undefined, null, {}, 'create', Object.create(null), new Map(), Symbol('actions')]) {
    await assert.rejects(() => apply(bad), TypeError, labelOf(bad));
  }
  await assert.rejects(() => apply([,]), /sparse/);
  await assert.rejects(() => apply([null]), /plain object/);
  await assert.rejects(() => apply([Symbol('op')]), TypeError);
  const inherited = Object.create({ op: 'write', to: dest, content: 'nope\n' });
  await assert.rejects(() => apply([inherited]), TypeError);
  assert.equal(existsSync(dest), false);
  const throwing = { op: 'create', from: src };
  Object.defineProperty(throwing, 'to', { enumerable: true, get() { throw new Error('boom'); } });
  await assert.rejects(() => apply([throwing]), /malformed/);
  assert.equal(existsSync(dest), false);
  await assert.rejects(() => apply([{ op: 'write', to: `bad\0${dest}`, content: 'x' }]), /NUL/);
  await assert.rejects(() => apply([{ op: 'write', to: '   ', content: 'x' }]), /non-empty/);
  await assert.rejects(() => apply([{ op: 'create', from: src, to: dest }, { op: 'write', to: join(dir, 'later.txt'), content: Symbol('x') }]), /content/);
  assert.equal(existsSync(dest), false, 'invalid later action writes nothing');
  const action = Object.create(null);
  action.op = 'write';
  action.to = dest;
  action.content = 'ok\n';
  await apply([action]);
  assert.equal(readFileSync(dest, 'utf8'), 'ok\n');
  const copyTo = join(dir, 'nested', 'copy.txt');
  await apply([{ op: 'create', from: src, to: copyTo }, { op: 'skip', to: join(dir, 'skipped.txt') }, { op: 'unchanged', to: dest }]);
  assert.equal(readFileSync(copyTo, 'utf8'), 'hello\n');
  assert.equal(existsSync(join(dir, 'skipped.txt')), false);
  writeFileSync(copyTo, 'stale\n');
  await apply([{ op: 'update', from: src, to: copyTo }]);
  assert.equal(readFileSync(copyTo, 'utf8'), 'hello\n');
});

test('formats non-Error and throwing-getter failures without throwing', () => {
  assert.equal(formatInstallError(null), 'null');
  assert.equal(formatInstallError(undefined), 'undefined');
  assert.equal(formatInstallError('plain'), 'plain');
  assert.equal(formatInstallError(Symbol('boom')), 'Symbol(boom)');
  assert.equal(formatInstallError(new Error('nope')), 'nope');
  const throwing = {};
  Object.defineProperty(throwing, 'message', { get() { throw new Error('getter'); } });
  assert.equal(formatInstallError(throwing), 'unknown error');
  const nullProto = Object.create(null);
  nullProto.message = 'from-null-proto';
  assert.equal(formatInstallError(nullProto), 'from-null-proto');
});

test('package, lockfile and skill versions agree', () => {
  const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).version;
  const lock = JSON.parse(readFileSync(join(root, 'package-lock.json'), 'utf8')).version;
  const skill = readFileSync(join(root, '.agents/skills/roundtable-work/SKILL.md'), 'utf8').match(/^metadata:\n\s+version: "([^"]+)"/m)[1];
  const primarySkill = readFileSync(join(root, '.agents/skills/solosteward/SKILL.md'), 'utf8').match(/^metadata:\n\s+version: "([^"]+)"/m)[1];
  assert.deepEqual([pkg, lock, skill, primarySkill], ['0.4.0', '0.4.0', '0.4.0', '0.4.0']);
});
