#!/usr/bin/env node
// Export a git commit into <base>/releases/<sha>, optionally pointing <base>/current at it.
// Dry-run unless --apply is given.
import { spawn, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { lstat, mkdir, rename, rm } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { assertCurrentReplaceable, replaceCurrentLink } from '../runtime/release.ts';

const FULL_SHA = /^[0-9a-f]{40}$/;

const defaultBase = () => {
  const xdg = process.env.XDG_DATA_HOME;
  if (typeof xdg === 'string' && xdg.trim() !== '' && !xdg.includes('\0')) return join(xdg, 'rtd');
  return join(homedir(), '.local', 'share', 'rtd');
};

function rejectUnsafe(value, label) {
  if (typeof value !== 'string' || value.trim() === '' || value.includes('\0')) {
    throw new Error(`${label} must be a non-empty string without NUL`);
  }
}

function formatError(err) {
  if (err instanceof Error) return typeof err.message === 'string' ? err.message : err.name;
  if (typeof err === 'string') return err;
  if (typeof err === 'symbol') return err.toString();
  try {
    return String(err);
  } catch {
    return 'unknown failure';
  }
}

function fullSha(rev) {
  rejectUnsafe(rev, '--sha');
  if (rev.startsWith('-')) throw new Error('--sha must not start with a dash');
  const res = spawnSync('git', ['rev-parse', '--verify', '--quiet', '--end-of-options', `${rev}^{commit}`], { encoding: 'utf8' });
  if (res.error) throw new Error(`git rev-parse failed: ${res.error.message}`);
  if (res.status !== 0) throw new Error(`unknown revision: ${rev}`);
  const sha = typeof res.stdout === 'string' ? res.stdout.trim() : '';
  if (!FULL_SHA.test(sha)) throw new Error(`git rev-parse returned a non-sha: ${sha}`);
  return sha;
}

function settle(child) {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (code) => {
      if (settled) return;
      settled = true;
      resolve(code);
    };
    child.on('error', () => finish(1));
    child.on('close', (code, signal) => finish(signal ? 1 : (code ?? 1)));
  });
}

async function exportTree(sha, dest, base) {
  if (!FULL_SHA.test(sha)) throw new Error(`refusing to export a non-sha revision: ${sha}`);
  const tmp = join(base, 'releases', `.${sha}.tmp-${process.pid}-${randomUUID()}`);
  let archive;
  let untar;
  const killBoth = () => {
    for (const child of [archive, untar]) {
      try { child?.kill(); } catch { /* already gone */ }
    }
  };
  let pipeError = null;
  const notePipe = (err) => {
    if (!pipeError) pipeError = err instanceof Error ? err : new Error(formatError(err));
    killBoth();
  };
  try {
    await mkdir(tmp);
    archive = spawn('git', ['archive', '--format=tar', '--end-of-options', sha], { stdio: ['ignore', 'pipe', 'inherit'] });
    untar = spawn('tar', ['-x', '-C', tmp], { stdio: ['pipe', 'inherit', 'inherit'] });
    archive.on('error', notePipe);
    untar.on('error', notePipe);
    archive.stdout?.on('error', notePipe);
    untar.stdin?.on('error', notePipe);
    if (archive.stdout && untar.stdin) archive.stdout.pipe(untar.stdin);
    const [archiveCode, untarCode] = await Promise.all([
      settle(archive),
      settle(untar).then((code) => { if (code) archive.kill(); return code; }),
    ]);
    if (pipeError) throw pipeError;
    if (archiveCode || untarCode) throw new Error(`export failed (git archive ${archiveCode}, tar ${untarCode})`);
    await rename(tmp, dest);
  } catch (err) {
    killBoth();
    await rm(tmp, { recursive: true, force: true }).catch(() => {});
    throw err;
  }
}

async function assertReleaseAbsent(release) {
  try {
    await lstat(release);
  } catch (err) {
    if (err && typeof err === 'object' && err.code === 'ENOENT') return;
    throw err;
  }
  throw new Error(`${release} already exists`);
}

async function main() {
  const { values } = parseArgs({
    options: {
      base: { type: 'string' },
      sha: { type: 'string', default: 'HEAD' },
      apply: { type: 'boolean', default: false },
      'point-current': { type: 'boolean', default: false },
    },
  });
  if (values.base !== undefined) rejectUnsafe(values.base, '--base');
  const base = resolve(values.base ?? defaultBase());
  const sha = fullSha(values.sha);
  const release = join(base, 'releases', sha);

  if (!values.apply) {
    console.log(`plan: export ${sha} to ${release}`);
    if (values['point-current']) console.log(`plan: point ${join(base, 'current')} at ${release}`);
    console.log('dry-run: pass --apply to write');
    return;
  }

  if (values['point-current']) await assertCurrentReplaceable(base);
  await mkdir(join(base, 'releases'), { recursive: true });
  await assertReleaseAbsent(release);
  await exportTree(sha, release, base);
  console.log(`exported ${sha} to ${release}`);
  if (values['point-current']) {
    const current = await replaceCurrentLink(base, sha);
    console.log(`current -> ${current.sha}`);
  }
}

main().catch((err) => {
  console.error(`release: ${formatError(err)}`);
  process.exit(1);
});
