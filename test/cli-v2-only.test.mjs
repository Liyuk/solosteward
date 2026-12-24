import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

import { main } from '../runtime/cli.ts';

const repoRoot = fileURLToPath(new URL('..', import.meta.url));

test('runtime/cli.ts does not import ./lib/cli.mjs', () => {
  const cliSource = readFileSync(join(repoRoot, 'runtime/cli.ts'), 'utf8');
  assert.doesNotMatch(cliSource, /import\s*\(\s*['"]\.\/lib\/cli\.mjs['"]\s*\)/);
  assert.doesNotMatch(cliSource, /from\s+['"]\.\/lib\/cli\.mjs['"]/);
});

test('unknown command prints unknown-command message and USAGE to stderr and returns 2', async () => {
  const out = [];
  const err = [];
  const code = await main(['not-a-v2-command'], {
    stdout: { write: (text) => { out.push(text); return true; } },
    stderr: { write: (text) => { err.push(text); return true; } },
  });
  assert.equal(code, 2);
  assert.equal(out.join(''), '');
  const stderrText = err.join('');
  assert.match(stderrText, /^solosteward: unknown command: not-a-v2-command\n/);
  assert.match(stderrText, /usage: solosteward <command>/);
});

test('missing command prints USAGE to stderr and returns 2', async () => {
  const out = [];
  const err = [];
  const code = await main([], {
    stdout: { write: (text) => { out.push(text); return true; } },
    stderr: { write: (text) => { err.push(text); return true; } },
  });
  assert.equal(code, 2);
  assert.equal(out.join(''), '');
  const stderrText = err.join('');
  assert.doesNotMatch(stderrText, /unknown command:/);
  assert.match(stderrText, /^usage: solosteward <command>/);
});

function captureStreams() {
  const out = [];
  const err = [];
  return {
    out,
    err,
    stdout: { write: (text) => { out.push(text); return true; } },
    stderr: { write: (text) => { err.push(text); return true; } },
  };
}

for (const home of ['', '/']) {
  test(`doctor on a non-git cwd with home ${JSON.stringify(home)} exits 2 with uncorrupted stderr`, async (t) => {
    const cwd = mkdtempSync(join(tmpdir(), 'ss-cli-nongit-'));
    t.after(() => rmSync(cwd, { recursive: true, force: true }));
    const streams = captureStreams();
    const code = await main(['doctor'], {
      cwd,
      home,
      stdout: streams.stdout,
      stderr: streams.stderr,
    });
    assert.equal(code, 2);
    assert.equal(streams.out.join(''), '');
    assert.equal(streams.err.join(''), 'solosteward: not a git work tree\n');
  });
}

test('handler errors redact a normal home prefix and exit 1', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'ss-cli-home-'));
  const cwd = join(home, 'repo');
  mkdirSync(join(cwd, '.git'), { recursive: true });
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const streams = captureStreams();
  const code = await main(['status', '--workspace', cwd], {
    cwd,
    home,
    stdout: streams.stdout,
    stderr: streams.stderr,
    examScorerOutput: async () => {
      throw new Error(`failed under ${home}/state/score`);
    },
  });
  assert.equal(code, 1);
  const stderrText = streams.err.join('');
  assert.equal(stderrText, 'solosteward status: failed under ~/state/score\n');
  assert.equal(stderrText.includes(home), false);
});
