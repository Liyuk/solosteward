import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { resolveProductionClients } from '../../runtime/cli.ts';
import { createForgeClient } from '../../runtime/forge-github.ts';
import { createGitClient } from '../../runtime/git-github.ts';
import { spawnChildEnv } from '../../runtime/pipeline.ts';

const GIT = '/usr/bin/git';

function git(args, cwd) {
  execFileSync(GIT, args, { cwd, stdio: 'pipe' });
}

function writeExecutable(path, source) {
  writeFileSync(path, source);
  chmodSync(path, 0o755);
}

function writeFakeGit(binDir) {
  const script = `#!/usr/bin/env node
import { appendFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
const log = process.env.FAKE_GIT_LOG;
const args = process.argv.slice(2);
appendFileSync(log, JSON.stringify(args) + '\\n');
const r = spawnSync(${JSON.stringify(GIT)}, args, { stdio: 'inherit', env: process.env });
process.exit(r.status ?? 1);
`;
  writeExecutable(join(binDir, 'git'), script);
}

function readLog(logPath) {
  return readFileSync(logPath, 'utf8').trim().split('\n').filter(Boolean).map((line) => JSON.parse(line));
}

async function workspaceWithBareRemote(t, { ghBody = null } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'rt-clients-'));
  const bare = join(root, 'remote.git');
  const workspace = join(root, 'ws');
  mkdirSync(bare, { recursive: true });
  mkdirSync(workspace, { recursive: true });
  git(['init', '-q', '--bare', '-b', 'main'], bare);
  git(['init', '-q', '-b', 'main'], workspace);
  git(['remote', 'add', 'origin', bare], workspace);
  git(['-c', 'user.email=t@example.invalid', '-c', 'user.name=t', 'commit', '-q', '--allow-empty', '-m', 'init'], workspace);
  git(['push', '-u', 'origin', 'main'], workspace);
  git(['fetch', 'origin'], workspace);
  git(['symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/main'], workspace);
  await mkdir(join(workspace, '.roundtable', 'state'), { recursive: true });
  await writeFile(join(workspace, '.roundtable', 'settings.json'), JSON.stringify({
    version: 1,
    e2e: { command: 'node -e 0', timeoutMs: 600000, checkName: 'e2e' },
    roles: {
      implementer: { mode: 'dispatch', harness: 'grok', model: 'composer-2.5' },
      reviewer: { mode: 'dispatch', harness: 'grok', model: 'composer-2.5' },
      fixer: { mode: 'dispatch', harness: 'grok', model: 'composer-2.5' },
    },
    limits: { usageCap: 1, acceptanceRounds: 1, reviewTimeoutMs: 1, localCheckMs: 1, pollMs: 1, cycleDeadlineMs: 1, maxTurns: 1, usagePausePercent: 90, implementerAttempts: 1 },
    merge: { autoPaths: [], silentPaths: [], testGlobs: ['test/**'], safetyPaths: [], requiredChecks: ['ci'] },
    upgrade: { follow: false },
  }));
  const binDir = join(root, 'bin');
  mkdirSync(binDir);
  const ghLog = join(root, 'gh-log.ndjson');
  const gitLog = join(root, 'git-log.ndjson');
  writeExecutable(join(binDir, 'gh'), ghBody ?? baseFakeGh());
  writeFakeGit(binDir);
  const parentEnv = {
    ...process.env,
    PATH: `${binDir}:/usr/bin:${process.env.PATH ?? ''}`,
    GITHUB_TOKEN: 'parent-token-must-not-leak',
    FAKE_GH_LOG: ghLog,
    FAKE_GIT_LOG: gitLog,
  };
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return { workspace, bare, ghLog, gitLog, parentEnv, ghPath: join(binDir, 'gh'), binDir, root };
}

function baseFakeGh() {
  return `#!/usr/bin/env node
import { appendFileSync, writeFileSync } from 'node:fs';
const log = process.env.FAKE_GH_LOG;
const args = process.argv.slice(2);
appendFileSync(log, JSON.stringify(args) + '\\n');
const sub = args[0] + ' ' + args[1];
if (sub === 'repo view') {
  writeFileSync(1, JSON.stringify({ nameWithOwner: 'o/r', defaultBranchRef: { name: 'main' } }));
  process.exit(0);
}
process.stderr.write('unhandled base: ' + sub + '\\n');
process.exit(1);
`;
}

test('resolveProductionClients loads forge and git modules', async (t) => {
  const { workspace } = await workspaceWithBareRemote(t);
  const { forge, git: gitClient } = await resolveProductionClients(workspace);
  assert.equal(typeof forge.listOpenIssues, 'function');
  assert.equal(typeof gitClient.ensureWorktree, 'function');
});

test('fileExistsOnDefaultBranch uses GET, encodes path segments, 404 is false, other errors propagate', async (t) => {
  const ghBody = `#!/usr/bin/env node
import { appendFileSync, writeFileSync } from 'node:fs';
const log = process.env.FAKE_GH_LOG;
const args = process.argv.slice(2);
appendFileSync(log, JSON.stringify(args) + '\\n');
if (args[0] === 'repo' && args[1] === 'view') {
  writeFileSync(1, JSON.stringify({ nameWithOwner: 'o/r', defaultBranchRef: { name: 'main' } }));
  process.exit(0);
}
if (args[0] === 'api') {
  const methodIdx = args.indexOf('--method');
  const method = methodIdx >= 0 ? args[methodIdx + 1] : 'GET';
  const path = args[1];
  if (method !== 'GET') {
    process.stderr.write('wrong method');
    process.exit(2);
  }
  if (path.includes('a%20file.test.mjs')) { writeFileSync(1, '{}'); process.exit(0); }
  if (path.includes('missing.mjs')) { process.stderr.write('gh: HTTP 404: Not Found'); process.exit(1); }
  if (path.includes('boom.mjs')) { process.stderr.write('gh: HTTP 500'); process.exit(1); }
}
process.exit(1);
`;
  const { workspace, ghLog, parentEnv, ghPath } = await workspaceWithBareRemote(t, { ghBody });
  const forge = await createForgeClient({ workspace, gh: ghPath, env: parentEnv });
  assert.equal(await forge.fileExistsOnDefaultBranch('docs/a file.test.mjs'), true);
  assert.equal(await forge.fileExistsOnDefaultBranch('docs/missing.mjs'), false);
  await assert.rejects(() => forge.fileExistsOnDefaultBranch('docs/boom.mjs'), /500/);
  const api = readLog(ghLog).find((row) => row[0] === 'api' && row[1].includes('contents/'));
  assert.ok(api);
  assert.equal(api.includes('--method'), true);
  assert.equal(api[api.indexOf('--method') + 1], 'GET');
  assert.match(api[1], /a%20file\.test\.mjs\?ref=main/);
});

test('isDefaultBranchGreen follows check runs when legacy commit status is pending', async (t) => {
  const ghBody = `#!/usr/bin/env node
import { appendFileSync, writeFileSync } from 'node:fs';
const log = process.env.FAKE_GH_LOG;
const args = process.argv.slice(2);
appendFileSync(log, JSON.stringify(args) + '\\n');
if (args[0] === 'repo' && args[1] === 'view') {
  writeFileSync(1, JSON.stringify({ nameWithOwner: 'o/r', defaultBranchRef: { name: 'main' } }));
  process.exit(0);
}
if (args[0] === 'api') {
  const p = args[1];
  if (p.includes('/git/ref/')) { writeFileSync(1, JSON.stringify({ object: { oid: 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb' } })); process.exit(0); }
  if (p.includes('/status')) { writeFileSync(1, JSON.stringify({ state: 'pending' })); process.exit(0); }
  if (p.includes('/check-runs')) {
    writeFileSync(1, JSON.stringify({ check_runs: [
      { name: 'ci', status: 'completed', conclusion: 'success', id: 1, started_at: '2026-01-01T00:00:00Z' },
      { name: 'e2e', status: 'completed', conclusion: 'success', id: 2, started_at: '2026-01-01T00:00:01Z' },
    ] }));
    process.exit(0);
  }
}
process.exit(1);
`;
  const { workspace, parentEnv, ghPath } = await workspaceWithBareRemote(t, { ghBody });
  const forge = await createForgeClient({ workspace, gh: ghPath, env: parentEnv });
  assert.equal(await forge.isDefaultBranchGreen(), true);
});

test('defaultBranchHead and listDefaultBranchCheckRuns read REST object.sha', async (t) => {
  const sha = '0123456789abcdef0123456789abcdef01234567';
  const ghBody = `#!/usr/bin/env node
import { appendFileSync, writeFileSync } from 'node:fs';
const log = process.env.FAKE_GH_LOG;
const args = process.argv.slice(2);
appendFileSync(log, JSON.stringify(args) + '\\n');
if (args[0] === 'repo' && args[1] === 'view') {
  writeFileSync(1, JSON.stringify({ nameWithOwner: 'o/r', defaultBranchRef: { name: 'main' } }));
  process.exit(0);
}
if (args[0] === 'api') {
  const p = args[1];
  if (p.includes('/git/ref/')) {
    writeFileSync(1, JSON.stringify({ ref: 'refs/heads/main', object: { sha: '${sha}', type: 'commit' } }));
    process.exit(0);
  }
  if (p.includes('/check-runs')) {
    writeFileSync(1, JSON.stringify({ check_runs: [] }));
    process.exit(0);
  }
}
process.exit(1);
`;
  const { workspace, ghLog, parentEnv, ghPath } = await workspaceWithBareRemote(t, { ghBody });
  const forge = await createForgeClient({ workspace, gh: ghPath, env: parentEnv });
  assert.equal(await forge.defaultBranchHead(), sha);
  await forge.listDefaultBranchCheckRuns();
  const checks = readLog(ghLog).filter((row) => row[0] === 'api' && String(row[1]).includes('check-runs'));
  assert.equal(checks.length >= 1, true);
  assert.match(checks[0][1], new RegExp(`commits/${sha}/check-runs`));
});

test('listCheckRuns paginates and keeps the newest run per check name', async (t) => {
  const ghBody = `#!/usr/bin/env node
import { appendFileSync, writeFileSync } from 'node:fs';
const log = process.env.FAKE_GH_LOG;
const args = process.argv.slice(2);
appendFileSync(log, JSON.stringify(args) + '\\n');
if (args[0] === 'repo' && args[1] === 'view') {
  writeFileSync(1, JSON.stringify({ nameWithOwner: 'o/r', defaultBranchRef: { name: 'main' } }));
  process.exit(0);
}
if (args[0] === 'api' && args[1].includes('/check-runs')) {
  const page = /[?&]page=(\\d+)/.exec(args[1])?.[1] ?? '1';
  if (page === '1') {
    const runs = [
      { name: 'ci', status: 'completed', conclusion: 'failure', id: 10, started_at: '2026-01-01T00:00:00Z' },
      { name: 'dup', id: 1, status: 'completed', conclusion: 'success', started_at: '2026-01-01T00:00:00Z' },
    ];
    for (let i = 0; i < 98; i += 1) runs.push({ name: 'pad-' + i, status: 'completed', conclusion: 'success', id: i + 100, started_at: '2026-01-01T00:00:00Z' });
    writeFileSync(1, JSON.stringify({ check_runs: runs }));
    process.exit(0);
  }
  writeFileSync(1, JSON.stringify({ check_runs: [
    { name: 'ci', status: 'completed', conclusion: 'success', id: 99, started_at: '2026-01-02T00:00:00Z' },
    { name: 'dup', id: 50, status: 'completed', conclusion: 'success', started_at: '2026-01-02T00:00:00Z' },
  ] }));
  process.exit(0);
}
process.exit(1);
`;
  const { workspace, ghLog, parentEnv, ghPath } = await workspaceWithBareRemote(t, { ghBody });
  const forge = await createForgeClient({ workspace, gh: ghPath, env: parentEnv });
  const checks = await forge.listCheckRuns('headsha');
  const ci = checks.find((c) => c.name === 'ci');
  const dup = checks.find((c) => c.name === 'dup');
  assert.equal(ci.runId, '99');
  assert.equal(dup.runId, '50');
  const pages = readLog(ghLog).filter((row) => row[0] === 'api' && row[1].includes('check-runs'));
  assert.ok(pages.length >= 2, `expected paginated api calls, got ${pages.length}`);
  assert.ok(pages.some((row) => row.join(' ').includes('per_page=100')));
  assert.ok(pages.some((row) => row.join(' ').includes('page=2')));
});

test('prepareRevertBranch uses a state-dir worktree and reuses an existing remote branch', async (t) => {
  const { workspace, bare, parentEnv, ghPath } = await workspaceWithBareRemote(t, { ghBody: baseFakeGh() });
  const mergeSha = execFileSync(GIT, ['-C', workspace, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
  const branch = `ss/revert-${mergeSha.slice(0, 7)}`;
  git(['branch', branch, 'main'], workspace);
  git(['push', 'origin', branch], workspace);
  const beforeBranch = execFileSync(GIT, ['-C', workspace, 'branch', '--show-current'], { encoding: 'utf8' }).trim();
  const forge = await createForgeClient({ workspace, gh: ghPath, env: parentEnv });
  const reused = await forge.prepareRevertBranch(mergeSha);
  assert.equal(reused.branch, branch);
  const afterBranch = execFileSync(GIT, ['-C', workspace, 'branch', '--show-current'], { encoding: 'utf8' }).trim();
  assert.equal(afterBranch, beforeBranch);
  assert.equal(existsSync(join(workspace, '.roundtable', 'state', 'revert-prep', branch.replace(/\//g, '_'))), false);
});

test('prepareRevertBranch builds revert in a temporary worktree under state', async (t) => {
  const { workspace, bare, parentEnv, ghPath, root } = await workspaceWithBareRemote(t, { ghBody: baseFakeGh() });
  writeFileSync(join(workspace, 'tracked.txt'), 'v1\n');
  git(['-c', 'user.email=t@example.invalid', '-c', 'user.name=t', '-C', workspace, 'add', 'tracked.txt'], workspace);
  git(['-c', 'user.email=t@example.invalid', '-c', 'user.name=t', '-C', workspace, 'commit', '-q', '-m', 'second'], workspace);
  writeFileSync(join(workspace, 'tracked.txt'), 'v2\n');
  git(['-c', 'user.email=t@example.invalid', '-c', 'user.name=t', '-C', workspace, 'commit', '-q', '-a', '-m', 'third'], workspace);
  git(['push', 'origin', 'main'], workspace);
  const mergeSha = execFileSync(GIT, ['-C', workspace, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
  const beforeBranch = execFileSync(GIT, ['-C', workspace, 'branch', '--show-current'], { encoding: 'utf8' }).trim();
  const forge = await createForgeClient({ workspace, gh: ghPath, env: parentEnv });
  const out = await forge.prepareRevertBranch(mergeSha);
  assert.match(out.branch, /^ss\/revert-/);
  assert.ok(out.headSha);
  assert.equal(execFileSync(GIT, ['-C', workspace, 'branch', '--show-current'], { encoding: 'utf8' }).trim(), beforeBranch);
  const remoteHead = execFileSync(GIT, ['-C', bare, 'rev-parse', `refs/heads/${out.branch}`], { encoding: 'utf8' }).trim();
  assert.equal(remoteHead, out.headSha);
});

test('resetToDefaultHead moves a diverged issue branch onto current origin/main', async (t) => {
  const { workspace, bare, parentEnv } = await workspaceWithBareRemote(t);
  const gitClient = await createGitClient({ workspace, env: parentEnv });
  const branch = 'rt/9';
  const wt = await gitClient.ensureWorktree(9, branch);
  git(['-c', 'user.email=t@example.invalid', '-c', 'user.name=t', '-C', wt, 'commit', '-q', '--allow-empty', '-m', 'old'], workspace);
  await gitClient.pushBranch(branch, wt);
  const oldHead = execFileSync(GIT, ['-C', wt, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
  git(['-c', 'user.email=t@example.invalid', '-c', 'user.name=t', '-C', workspace, 'commit', '-q', '--allow-empty', '-m', 'main2'], workspace);
  git(['push', 'origin', 'main'], workspace);
  const mainHead = execFileSync(GIT, ['-C', workspace, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
  assert.notEqual(oldHead, mainHead);
  const resetPath = await gitClient.resetToDefaultHead(9, branch);
  assert.equal(resetPath, wt);
  const headWt = execFileSync(GIT, ['-C', wt, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
  const headRemote = execFileSync(GIT, ['-C', bare, 'rev-parse', `refs/heads/${branch}`], { encoding: 'utf8' }).trim();
  assert.equal(headWt, mainHead);
  assert.equal(headRemote, mainHead);
  assert.equal(execFileSync(GIT, ['-C', wt, 'branch', '--show-current'], { encoding: 'utf8' }).trim(), branch);
});

test('getFailedCheckLog reads the actions job log for a check run', async (t) => {
  const ghBody = `#!/usr/bin/env node
import { appendFileSync, writeFileSync } from 'node:fs';
const log = process.env.FAKE_GH_LOG;
const args = process.argv.slice(2);
appendFileSync(log, JSON.stringify(args) + '\\n');
if (args[0] === 'repo' && args[1] === 'view') {
  writeFileSync(1, JSON.stringify({ nameWithOwner: 'o/r', defaultBranchRef: { name: 'main' } }));
  process.exit(0);
}
if (args[0] === 'api' && String(args[1]).includes('check-runs/99') && !String(args[1]).includes('annotations')) {
  writeFileSync(1, JSON.stringify({
    details_url: '/actions/runs/7/job/55',
    output: { title: 'unused' },
  }));
  process.exit(0);
}
if (args[0] === 'api' && String(args[1]).includes('actions/jobs/55/logs')) {
  writeFileSync(1, 'AssertionError: expected green\\n');
  process.exit(0);
}
process.stderr.write('unhandled ' + args.join(' ') + '\\n');
process.exit(1);
`;
  const { workspace, ghLog, parentEnv, ghPath } = await workspaceWithBareRemote(t, { ghBody });
  const forge = await createForgeClient({ workspace, gh: ghPath, env: parentEnv });
  const text = await forge.getFailedCheckLog('99');
  assert.equal(text, 'AssertionError: expected green\n');
  const calls = readLog(ghLog).filter((row) => row[0] === 'api');
  assert.ok(calls.some((row) => String(row[1]).endsWith('check-runs/99')));
  assert.ok(calls.some((row) => String(row[1]).endsWith('actions/jobs/55/logs')));
});

test('git ensureWorktree checks out branch; pushBranch updates head ref and refuses main', async (t) => {
  const { workspace, gitLog, bare, parentEnv } = await workspaceWithBareRemote(t, { ghBody: baseFakeGh() });
  const gitClient = await createGitClient({ workspace, env: parentEnv });
  const branch = 'rt/9';
  const wt = await gitClient.ensureWorktree(9, branch);
  assert.ok(wt.includes(join('.roundtable', 'state', 'worktrees', '9')));
  const checked = execFileSync(GIT, ['-C', wt, 'branch', '--show-current'], { encoding: 'utf8' }).trim();
  assert.equal(checked, branch);
  git(['-c', 'user.email=t@example.invalid', '-c', 'user.name=t', '-C', wt, 'commit', '-q', '--allow-empty', '-m', 'wt'], workspace);
  await gitClient.pushBranch(branch, wt);
  const headWt = execFileSync(GIT, ['-C', wt, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
  const headRemote = execFileSync(GIT, ['-C', bare, 'rev-parse', `refs/heads/${branch}`], { encoding: 'utf8' }).trim();
  assert.equal(headWt, headRemote);
  const push = readLog(gitLog).find((args) => args.includes('push') && args.includes(`HEAD:refs/heads/${branch}`));
  assert.ok(push);
  await assert.rejects(() => gitClient.pushBranch('main', wt), /default branch/);
});

test('forge squashMerge uses --match-head-commit; child env omits token', async (t) => {
  const ghBody = `#!/usr/bin/env node
import { appendFileSync } from 'node:fs';
const log = process.env.FAKE_GH_LOG;
appendFileSync(log, JSON.stringify(process.argv.slice(2)) + '\\n');
process.exit(0);
`;
  const { workspace, ghLog, parentEnv, ghPath } = await workspaceWithBareRemote(t, { ghBody });
  const forge = await createForgeClient({ workspace, gh: ghPath, env: parentEnv });
  await forge.squashMerge(44, 'abc12345');
  const merge = readLog(ghLog)[0];
  assert.equal(merge[0], 'pr');
  assert.equal(merge[1], 'merge');
  assert.ok(merge.includes('--match-head-commit'));
  assert.equal(merge.includes('--admin'), false);
  const child = spawnChildEnv(parentEnv);
  assert.equal(child.GITHUB_TOKEN, undefined);
});

test('listChildIssues searches Requirement and Parent in body with pagination', async (t) => {
  const ghBody = `#!/usr/bin/env node
import { appendFileSync, writeFileSync } from 'node:fs';
const log = process.env.FAKE_GH_LOG;
const args = process.argv.slice(2);
appendFileSync(log, JSON.stringify(args) + '\\n');
if (args[0] === 'issue' && args[1] === 'list') {
  const searchIdx = args.indexOf('--search');
  const search = searchIdx >= 0 ? args[searchIdx + 1] : '';
  if (search.includes('Requirement: #1')) {
    writeFileSync(1, JSON.stringify([
      { number: 9, body: 'Requirement: #1\\nExpected: x\\nTest: t.mjs', state: 'OPEN' },
      { number: 99, body: 'Requirement: #2\\nExpected: x\\nTest: t.mjs', state: 'OPEN' },
    ]));
    process.exit(0);
  }
  if (search.includes('Parent: #1')) {
    writeFileSync(1, JSON.stringify([
      { number: 3, body: 'Parent: #1\\n', state: 'CLOSED' },
    ]));
    process.exit(0);
  }
}
if (args[0] === 'repo' && args[1] === 'view') {
  writeFileSync(1, JSON.stringify({ nameWithOwner: 'o/r', defaultBranchRef: { name: 'main' } }));
  process.exit(0);
}
process.exit(1);
`;
  const { workspace, ghLog, parentEnv, ghPath } = await workspaceWithBareRemote(t, { ghBody });
  const forge = await createForgeClient({ workspace, gh: ghPath, env: parentEnv });
  const children = (await forge.listChildIssues(1)).sort((a, b) => a.number - b.number);
  assert.deepEqual(children, [
    { number: 3, open: false },
    { number: 9, open: true },
  ]);
  const searches = readLog(ghLog).filter((row) => row[0] === 'issue' && row[1] === 'list');
  assert.equal(searches.length, 2);
  assert.ok(searches.every((row) => !row.includes('--paginate')));
  assert.ok(searches.every((row) => {
    const idx = row.indexOf('--limit');
    return idx >= 0 && row[idx + 1] === '1000';
  }));
});

test('findPullRequestForBranch tries bare branch first and falls back to owner:branch', async (t) => {
  const ghBody = `#!/usr/bin/env node
import { appendFileSync, writeFileSync } from 'node:fs';
const log = process.env.FAKE_GH_LOG;
const args = process.argv.slice(2);
appendFileSync(log, JSON.stringify(args) + '\\n');
if (args[0] === 'repo' && args[1] === 'view') {
  writeFileSync(1, JSON.stringify({ nameWithOwner: 'o/r', defaultBranchRef: { name: 'main' } }));
  process.exit(0);
}
if (args[0] === 'pr' && args[1] === 'list') {
  const head = args[args.indexOf('--head') + 1];
  if (head === 'rt/865') {
    writeFileSync(1, JSON.stringify([{ number: 876, headRefOid: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa' }]));
    process.exit(0);
  }
  if (head === 'rt/866') {
    writeFileSync(1, JSON.stringify([]));
    process.exit(0);
  }
  if (head === 'o:rt/866') {
    writeFileSync(1, JSON.stringify([{ number: 879, headRefOid: 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb' }]));
    process.exit(0);
  }
  writeFileSync(1, JSON.stringify([]));
  process.exit(0);
}
process.exit(1);
`;
  const { workspace, ghLog, parentEnv, ghPath } = await workspaceWithBareRemote(t, { ghBody });
  const forge = await createForgeClient({ workspace, gh: ghPath, env: parentEnv });

  const sameRepo = await forge.findPullRequestForBranch('rt/865');
  assert.deepEqual(sameRepo, { number: 876, headSha: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa' });
  assert.equal(readLog(ghLog).filter((r) => r[0] === 'pr' && r[1] === 'list').length, 1);

  const qualified = await forge.findPullRequestForBranch('rt/866');
  assert.deepEqual(qualified, { number: 879, headSha: 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb' });
  const heads = readLog(ghLog)
    .filter((r) => r[0] === 'pr' && r[1] === 'list')
    .map((r) => r[r.indexOf('--head') + 1]);
  assert.deepEqual(heads, ['rt/865', 'rt/866', 'o:rt/866']);

  assert.equal(await forge.findPullRequestForBranch('rt/999'), null);
});

test('createPullRequest adopts existing PR on already-exists and rethrows other errors', async (t) => {
  const ghBody = `#!/usr/bin/env node
import { appendFileSync, writeFileSync } from 'node:fs';
const log = process.env.FAKE_GH_LOG;
const args = process.argv.slice(2);
appendFileSync(log, JSON.stringify(args) + '\\n');
if (args[0] === 'repo' && args[1] === 'view') {
  writeFileSync(1, JSON.stringify({ nameWithOwner: 'o/r', defaultBranchRef: { name: 'main' } }));
  process.exit(0);
}
if (args[0] === 'pr' && args[1] === 'create') {
  const head = args[args.indexOf('--head') + 1];
  if (head === 'rt/865') {
    process.stderr.write('a pull request for branch "rt/865" into branch "main" already exists:\\nhttps://github.com/o/r/pull/876\\n');
    process.exit(1);
  }
  if (head === 'rt/866') {
    process.stderr.write('a pull request for branch "rt/866" into branch "main" already exists\\n');
    process.exit(1);
  }
  if (head === 'rt/500') {
    process.stderr.write('GraphQL: Resource not accessible by integration (createPullRequest)\\n');
    process.exit(1);
  }
}
if (args[0] === 'pr' && args[1] === 'list') {
  const head = args[args.indexOf('--head') + 1];
  if (head === 'rt/866') {
    writeFileSync(1, JSON.stringify([{ number: 879, headRefOid: 'cccccccccccccccccccccccccccccccccccccccc' }]));
    process.exit(0);
  }
  writeFileSync(1, JSON.stringify([]));
  process.exit(0);
}
process.exit(1);
`;
  const { workspace, ghLog, parentEnv, ghPath } = await workspaceWithBareRemote(t, { ghBody });
  const forge = await createForgeClient({ workspace, gh: ghPath, env: parentEnv });

  const adoptedFromErr = await forge.createPullRequest({ branch: 'rt/865', title: 't', body: 'b' });
  assert.deepEqual(adoptedFromErr, { number: 876 });
  assert.equal(readLog(ghLog).filter((r) => r[0] === 'pr' && r[1] === 'list').length, 0);

  const adoptedFromLookup = await forge.createPullRequest({ branch: 'rt/866', title: 't', body: 'b' });
  assert.deepEqual(adoptedFromLookup, { number: 879 });
  assert.equal(readLog(ghLog).filter((r) => r[0] === 'pr' && r[1] === 'list').length, 1);

  await assert.rejects(
    () => forge.createPullRequest({ branch: 'rt/500', title: 't', body: 'b' }),
    /Resource not accessible by integration/,
  );
});

test('git commitAll uses solosteward author name and email', async (t) => {
  const { workspace, gitLog, parentEnv } = await workspaceWithBareRemote(t, { ghBody: baseFakeGh() });
  const gitClient = await createGitClient({ workspace, env: parentEnv });
  const wt = await gitClient.ensureWorktree(1186, 'rt/1186');
  writeFileSync(join(wt, 'change.txt'), 'hello\n');
  const sha = await gitClient.commitAll(wt, 'test commit');
  assert.match(sha, /^[0-9a-f]{40}$/);
  const commitCall = readLog(gitLog).find((args) => args.includes('commit'));
  assert.ok(commitCall);
  assert.ok(commitCall.includes('user.email=solosteward@invalid'));
  assert.ok(commitCall.includes('user.name=solosteward'));
  const author = execFileSync(GIT, ['-C', wt, 'log', '-1', '--format=%an <%ae>'], { encoding: 'utf8' }).trim();
  assert.equal(author, 'solosteward <solosteward@invalid>');
});

test('forge prepareRevertBranch uses solosteward author name and email', async (t) => {
  const { workspace, bare, gitLog, parentEnv, ghPath } = await workspaceWithBareRemote(t, { ghBody: baseFakeGh() });
  writeFileSync(join(workspace, 'revert-me.txt'), 'content\n');
  git(['-c', 'user.email=t@example.invalid', '-c', 'user.name=t', '-C', workspace, 'add', 'revert-me.txt'], workspace);
  git(['-c', 'user.email=t@example.invalid', '-c', 'user.name=t', '-C', workspace, 'commit', '-q', '-m', 'add file'], workspace);
  const mergeSha = execFileSync(GIT, ['-C', workspace, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
  git(['-C', workspace, 'push', '-q', 'origin', 'main'], workspace);

  const forge = await createForgeClient({ workspace, gh: ghPath, env: parentEnv });
  const { branch, headSha } = await forge.prepareRevertBranch(mergeSha);
  assert.match(headSha, /^[0-9a-f]{40}$/);

  const revertCall = readLog(gitLog).find((args) => args.includes('revert'));
  assert.ok(revertCall);
  assert.ok(revertCall.includes('user.email=solosteward@invalid'));
  assert.ok(revertCall.includes('user.name=solosteward'));

  const pushCall = readLog(gitLog).find((args) => args.includes('push') && args.includes(`HEAD:refs/heads/${branch}`));
  assert.ok(pushCall);
  assert.ok(pushCall.includes('user.email=solosteward@invalid'));
  assert.ok(pushCall.includes('user.name=solosteward'));

  const author = execFileSync(GIT, ['-C', bare, 'log', '-1', '--format=%an <%ae>', headSha], { encoding: 'utf8' }).trim();
  assert.equal(author, 'solosteward <solosteward@invalid>');
});

test('ensureWorktree passes --no-track from remote refs and pushLaneBranch pushes without -u', async (t) => {
  const { workspace, gitLog, bare, parentEnv } = await workspaceWithBareRemote(t, { ghBody: baseFakeGh() });
  const gitClient = await createGitClient({ workspace, env: parentEnv });

  // 1. New branch from origin/main
  const wtNew = await gitClient.ensureWorktree(1327, 'ss/1327');
  const addNew = readLog(gitLog).find((args) => args.includes('worktree') && args.includes('add') && args.includes('ss/1327'));
  assert.ok(addNew);
  assert.ok(addNew.includes('--no-track'), `expected --no-track in ${JSON.stringify(addNew)}`);
  assert.ok(addNew.includes('origin/main'));

  // Push new lane branch without -u
  git(['-c', 'user.email=t@example.invalid', '-c', 'user.name=t', '-C', wtNew, 'commit', '-q', '--allow-empty', '-m', 'lane commit'], workspace);
  await gitClient.pushLaneBranch('ss/1327', wtNew);
  const pushNew = readLog(gitLog).find((args) => args.includes('push') && args.includes('HEAD:refs/heads/ss/1327'));
  assert.ok(pushNew);
  assert.equal(pushNew.includes('-u'), false, `expected no -u in ${JSON.stringify(pushNew)}`);
  const remoteHead = execFileSync(GIT, ['-C', bare, 'rev-parse', 'refs/heads/ss/1327'], { encoding: 'utf8' }).trim();
  const wtHead = execFileSync(GIT, ['-C', wtNew, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
  assert.equal(remoteHead, wtHead);

  // 2. Existing remote branch origin/<branch>
  git(['branch', 'ss/1328', 'main'], workspace);
  git(['push', '-q', 'origin', 'ss/1328'], workspace);
  git(['branch', '-D', 'ss/1328'], workspace);
  git(['fetch', '-q', 'origin'], workspace);
  const wtRemote = await gitClient.ensureWorktree(1328, 'ss/1328');
  const addRemote = readLog(gitLog).find((args) => args.includes('worktree') && args.includes('add') && args.includes('ss/1328'));
  assert.ok(addRemote);
  assert.ok(addRemote.includes('--no-track'), `expected --no-track in ${JSON.stringify(addRemote)}`);
  assert.ok(addRemote.includes('origin/ss/1328'));
  assert.ok(existsSync(wtRemote));

  // Neither branch should have upstream tracking config in .git/config
  const gitConfig = readFileSync(join(workspace, '.git', 'config'), 'utf8');
  assert.equal(gitConfig.includes('[branch "ss/1327"]'), false);
  assert.equal(gitConfig.includes('[branch "ss/1328"]'), false);
});

test('resetToDefaultHead passes --no-track when adding worktree and resetting branch', async (t) => {
  const { workspace, gitLog, parentEnv } = await workspaceWithBareRemote(t, { ghBody: baseFakeGh() });
  const gitClient = await createGitClient({ workspace, env: parentEnv });
  const branch = 'ss/1329';

  const wt = await gitClient.resetToDefaultHead(1329, branch);
  assert.ok(existsSync(wt));

  const logs = readLog(gitLog);
  const worktreeAdd = logs.find((args) => args.includes('worktree') && args.includes('add') && args.includes(branch));
  assert.ok(worktreeAdd);
  assert.ok(worktreeAdd.includes('--no-track'), `expected --no-track in ${JSON.stringify(worktreeAdd)}`);

  const checkoutReset = logs.find((args) => args.includes('checkout') && args.includes('-B') && args.includes(branch));
  assert.ok(checkoutReset);
  assert.ok(checkoutReset.includes('--no-track'), `expected --no-track in ${JSON.stringify(checkoutReset)}`);

  const gitConfig = readFileSync(join(workspace, '.git', 'config'), 'utf8');
  assert.equal(gitConfig.includes(`[branch "${branch}"]`), false);
});

function envWithoutGitIdentity(parentEnv, root) {
  const env = {
    ...parentEnv,
    HOME: root,
    XDG_CONFIG_HOME: join(root, 'xdg'),
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_SYSTEM: '/dev/null',
    GIT_CONFIG_NOSYSTEM: '1',
  };
  delete env.GIT_AUTHOR_NAME;
  delete env.GIT_AUTHOR_EMAIL;
  delete env.GIT_COMMITTER_NAME;
  delete env.GIT_COMMITTER_EMAIL;
  delete env.EMAIL;
  return env;
}

test('updateFromDefault succeeds on non-fast-forward merge without global git identity', async (t) => {
  const { workspace, gitLog, parentEnv, root } = await workspaceWithBareRemote(t, { ghBody: baseFakeGh() });
  const isolatedEnv = envWithoutGitIdentity(parentEnv, root);
  const gitClient = await createGitClient({ workspace, env: isolatedEnv });

  const wt = await gitClient.ensureWorktree(1356, 'ss/1356');
  writeFileSync(join(wt, 'lane.txt'), 'lane\n');
  await gitClient.commitAll(wt, 'lane commit');

  writeFileSync(join(workspace, 'main.txt'), 'main\n');
  git(['-c', 'user.email=t@example.invalid', '-c', 'user.name=t', '-C', workspace, 'add', 'main.txt'], workspace);
  git(['-c', 'user.email=t@example.invalid', '-c', 'user.name=t', '-C', workspace, 'commit', '-q', '-m', 'main commit'], workspace);
  git(['push', '-q', 'origin', 'main'], workspace);

  const res = await gitClient.updateFromDefault(wt);
  assert.equal(res.status, 'clean');
  assert.match(res.head, /^[0-9a-f]{40}$/);
  assert.equal(res.head, await gitClient.head(wt));

  const mergeCall = readLog(gitLog).find((args) => args.includes('merge') && args.includes('--no-edit'));
  assert.ok(mergeCall);
  assert.ok(mergeCall.includes('user.email=solosteward@invalid'));
  assert.ok(mergeCall.includes('user.name=solosteward'));

  const author = execFileSync(GIT, ['-C', wt, 'log', '-1', '--format=%an <%ae>'], { encoding: 'utf8', env: isolatedEnv }).trim();
  assert.equal(author, 'solosteward <solosteward@invalid>');
  assert.equal(readFileSync(join(wt, 'lane.txt'), 'utf8'), 'lane\n');
  assert.equal(readFileSync(join(wt, 'main.txt'), 'utf8'), 'main\n');
});

test('updateFromDefault aborts and returns conflict on genuine merge conflict without global git identity', async (t) => {
  const { workspace, parentEnv, root } = await workspaceWithBareRemote(t, { ghBody: baseFakeGh() });
  writeFileSync(join(workspace, 'shared.txt'), 'base\n');
  git(['-c', 'user.email=t@example.invalid', '-c', 'user.name=t', '-C', workspace, 'add', 'shared.txt'], workspace);
  git(['-c', 'user.email=t@example.invalid', '-c', 'user.name=t', '-C', workspace, 'commit', '-q', '-m', 'base commit'], workspace);
  git(['push', '-q', 'origin', 'main'], workspace);

  const isolatedEnv = envWithoutGitIdentity(parentEnv, root);
  const gitClient = await createGitClient({ workspace, env: isolatedEnv });

  const wt = await gitClient.ensureWorktree(1357, 'ss/1357');
  writeFileSync(join(wt, 'shared.txt'), 'lane\n');
  const headBefore = await gitClient.commitAll(wt, 'lane conflict commit');

  writeFileSync(join(workspace, 'shared.txt'), 'main\n');
  git(['-c', 'user.email=t@example.invalid', '-c', 'user.name=t', '-C', workspace, 'add', 'shared.txt'], workspace);
  git(['-c', 'user.email=t@example.invalid', '-c', 'user.name=t', '-C', workspace, 'commit', '-q', '-m', 'main conflict commit'], workspace);
  git(['push', '-q', 'origin', 'main'], workspace);

  const res = await gitClient.updateFromDefault(wt);
  assert.equal(res.status, 'conflict');
  assert.equal(res.head, headBefore);
  assert.equal(execFileSync(GIT, ['-C', wt, 'status', '--porcelain'], { encoding: 'utf8', env: isolatedEnv }).trim(), '');
});

test('listCheckRuns breaks same-timestamp started_at ties by higher id', async (t) => {
  const ghBody = `#!/usr/bin/env node
import { appendFileSync, writeFileSync } from 'node:fs';
const log = process.env.FAKE_GH_LOG;
const args = process.argv.slice(2);
appendFileSync(log, JSON.stringify(args) + '\\n');
if (args[0] === 'repo' && args[1] === 'view') {
  writeFileSync(1, JSON.stringify({ nameWithOwner: 'o/r', defaultBranchRef: { name: 'main' } }));
  process.exit(0);
}
if (args[0] === 'api' && args[1].includes('/check-runs')) {
  writeFileSync(1, JSON.stringify({ check_runs: [
    { name: 'ci', status: 'completed', conclusion: 'failure', id: 100, started_at: '2026-01-01T00:00:00Z' },
    { name: 'ci', status: 'completed', conclusion: 'success', id: 200, started_at: '2026-01-01T00:00:00Z' },
    { name: 'lint', status: 'completed', conclusion: 'success', id: 300, started_at: '2026-01-01T00:00:00Z' },
    { name: 'lint', status: 'completed', conclusion: 'failure', id: 150, started_at: '2026-01-01T00:00:00Z' },
  ] }));
  process.exit(0);
}
process.exit(1);
`;
  const { workspace, parentEnv, ghPath } = await workspaceWithBareRemote(t, { ghBody });
  const forge = await createForgeClient({ workspace, gh: ghPath, env: parentEnv });
  const checks = await forge.listCheckRuns('headsha');
  const ci = checks.find((c) => c.name === 'ci');
  const lint = checks.find((c) => c.name === 'lint');
  assert.equal(ci.runId, '200');
  assert.equal(ci.conclusion, 'success');
  assert.equal(lint.runId, '300');
  assert.equal(lint.conclusion, 'success');
});

test('listOpenIssues passes --limit 200', async (t) => {
  const ghBody = `#!/usr/bin/env node
import { appendFileSync, writeFileSync } from 'node:fs';
const log = process.env.FAKE_GH_LOG;
const args = process.argv.slice(2);
appendFileSync(log, JSON.stringify(args) + '\\n');
if (args[0] === 'issue' && args[1] === 'list') {
  writeFileSync(1, JSON.stringify([
    { number: 42, body: 'issue body', labels: [{ name: 'bug' }] },
  ]));
  process.exit(0);
}
process.exit(1);
`;
  const { workspace, ghLog, parentEnv, ghPath } = await workspaceWithBareRemote(t, { ghBody });
  const forge = await createForgeClient({ workspace, gh: ghPath, env: parentEnv });
  const issues = await forge.listOpenIssues();
  assert.deepEqual(issues, [{ number: 42, body: 'issue body', labels: ['bug'] }]);
  const calls = readLog(ghLog).filter((row) => row[0] === 'issue' && row[1] === 'list');
  assert.equal(calls.length, 1);
  const limitIdx = calls[0].indexOf('--limit');
  assert.ok(limitIdx >= 0, `expected --limit in ${JSON.stringify(calls[0])}`);
  assert.equal(calls[0][limitIdx + 1], '200');
});

test('ensureWorktree fetches origin base before creating a new branch from origin/<base>', async (t) => {
  const { workspace, bare, gitLog, parentEnv, root } = await workspaceWithBareRemote(t, { ghBody: baseFakeGh() });
  const staleHead = execFileSync(GIT, ['-C', workspace, 'rev-parse', 'refs/remotes/origin/main'], { encoding: 'utf8' }).trim();

  // Advance origin/main from a separate clone so workspace's origin/main ref is stale.
  const other = join(root, 'other');
  git(['clone', '-q', bare, other], root);
  git(['-c', 'user.email=t@example.invalid', '-c', 'user.name=t', '-C', other, 'commit', '-q', '--allow-empty', '-m', 'remote advance'], other);
  git(['-C', other, 'push', '-q', 'origin', 'main'], other);
  const currentRemoteHead = execFileSync(GIT, ['-C', other, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
  assert.notEqual(staleHead, currentRemoteHead);

  const gitClient = await createGitClient({ workspace, env: parentEnv });
  const wt = await gitClient.ensureWorktree(1390, 'ss/1390');
  const wtHead = execFileSync(GIT, ['-C', wt, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
  assert.equal(wtHead, currentRemoteHead);

  const logs = readLog(gitLog);
  const fetchIdx = logs.findIndex((args) => args[0] === 'fetch' && args[1] === 'origin' && args[2] === 'main');
  const addIdx = logs.findIndex((args) => args[0] === 'worktree' && args[1] === 'add' && args.includes('ss/1390'));
  assert.ok(fetchIdx >= 0, 'expected git fetch origin main');
  assert.ok(addIdx > fetchIdx, 'expected git fetch origin main before git worktree add');
});

test('resetToDefaultHead rejects default and non-lane branches via assertLanePush before resetting or pushing', async (t) => {
  const { workspace, gitLog, parentEnv } = await workspaceWithBareRemote(t, { ghBody: baseFakeGh() });
  git(['branch', 'feature/non-lane', 'main'], workspace);
  git(['push', '-q', 'origin', 'feature/non-lane'], workspace);

  const gitClient = await createGitClient({ workspace, env: parentEnv });
  await assert.rejects(() => gitClient.resetToDefaultHead(1391, 'main'), /default branch/);
  await assert.rejects(() => gitClient.resetToDefaultHead(1392, 'feature/non-lane'), /ss\/<issue> or rt\/<issue>/);

  const logs = readLog(gitLog);
  assert.equal(logs.some((args) => args.includes('push')), false);
  assert.equal(logs.some((args) => args.includes('worktree') && args.includes('add')), false);
  assert.equal(logs.some((args) => args.includes('checkout') && args.includes('-B')), false);
});

test('listCheckRuns compares started_at numerically for fractional seconds, timezone offsets, and unparseable values', async (t) => {
  const ghBody = `#!/usr/bin/env node
import { appendFileSync, writeFileSync } from 'node:fs';
const log = process.env.FAKE_GH_LOG;
const args = process.argv.slice(2);
appendFileSync(log, JSON.stringify(args) + '\\n');
if (args[0] === 'repo' && args[1] === 'view') {
  writeFileSync(1, JSON.stringify({ nameWithOwner: 'o/r', defaultBranchRef: { name: 'main' } }));
  process.exit(0);
}
if (args[0] === 'api' && args[1].includes('/check-runs')) {
  writeFileSync(1, JSON.stringify({ check_runs: [
    // Fractional seconds: .500Z is newer than Z even though '.' < 'Z' lexicographically
    { name: 'frac', status: 'completed', conclusion: 'failure', id: 20, started_at: '2026-01-01T00:00:00Z' },
    { name: 'frac', status: 'completed', conclusion: 'success', id: 10, started_at: '2026-01-01T00:00:00.500Z' },
    // Timezone offset: 01:00:00+02:00 == 23:00:00Z (older than 00:00:00Z)
    { name: 'tz', status: 'completed', conclusion: 'failure', id: 100, started_at: '2026-01-01T01:00:00+02:00' },
    { name: 'tz', status: 'completed', conclusion: 'success', id: 50, started_at: '2026-01-01T00:00:00Z' },
    // Unparseable timestamp falls back to higher id
    { name: 'bad', status: 'completed', conclusion: 'failure', id: 1, started_at: 'not-a-date' },
    { name: 'bad', status: 'completed', conclusion: 'success', id: 2, started_at: '2026-01-01T00:00:00Z' },
  ] }));
  process.exit(0);
}
process.exit(1);
`;
  const { workspace, parentEnv, ghPath } = await workspaceWithBareRemote(t, { ghBody });
  const forge = await createForgeClient({ workspace, gh: ghPath, env: parentEnv });
  const checks = await forge.listCheckRuns('headsha');
  assert.equal(checks.find((c) => c.name === 'frac').runId, '10');
  assert.equal(checks.find((c) => c.name === 'tz').runId, '50');
  assert.equal(checks.find((c) => c.name === 'bad').runId, '2');
});

test('prepareRevertBranch rejects non-40-hex mergeSha with TypeError', async (t) => {
  const { workspace, parentEnv, ghPath, gitLog } = await workspaceWithBareRemote(t, { ghBody: baseFakeGh() });
  const forge = await createForgeClient({ workspace, gh: ghPath, env: parentEnv });
  for (const bad of ['', 'abc1234', 'not-a-sha', 'g'.repeat(40), 'a'.repeat(39), 'a'.repeat(41)]) {
    await assert.rejects(() => forge.prepareRevertBranch(bad), TypeError);
  }
  assert.equal(existsSync(gitLog), false);
});

test('prepareRevertBranch cleans stale prepDir before adding worktree', async (t) => {
  const { workspace, bare, parentEnv, ghPath } = await workspaceWithBareRemote(t, { ghBody: baseFakeGh() });
  writeFileSync(join(workspace, 'f.txt'), 'v1\n');
  git(['-c', 'user.email=t@example.invalid', '-c', 'user.name=t', '-C', workspace, 'add', 'f.txt'], workspace);
  git(['-c', 'user.email=t@example.invalid', '-c', 'user.name=t', '-C', workspace, 'commit', '-q', '-m', 'add f'], workspace);
  git(['push', 'origin', 'main'], workspace);
  const mergeSha = execFileSync(GIT, ['-C', workspace, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
  const branch = `ss/revert-${mergeSha.slice(0, 7)}`;
  const prepDir = join(workspace, '.roundtable', 'state', 'revert-prep', branch.replace(/\//g, '_'));
  mkdirSync(prepDir, { recursive: true });
  writeFileSync(join(prepDir, 'stale.txt'), 'leftover\n');

  const forge = await createForgeClient({ workspace, gh: ghPath, env: parentEnv });
  const out = await forge.prepareRevertBranch(mergeSha);
  assert.equal(out.branch, branch);
  assert.match(out.headSha, /^[0-9a-f]{40}$/);
  assert.equal(existsSync(prepDir), false);
  const remoteHead = execFileSync(GIT, ['-C', bare, 'rev-parse', `refs/heads/${branch}`], { encoding: 'utf8' }).trim();
  assert.equal(remoteHead, out.headSha);
});

test('fileExistsOnDefaultBranch returns false without calling gh for empty or slash-only paths', async (t) => {
  const { workspace, ghLog, parentEnv, ghPath } = await workspaceWithBareRemote(t, { ghBody: baseFakeGh() });
  const forge = await createForgeClient({ workspace, gh: ghPath, env: parentEnv });
  for (const p of ['', '/', '///']) {
    assert.equal(await forge.fileExistsOnDefaultBranch(p), false);
  }
  assert.equal(existsSync(ghLog), false);
});

test('defaultBranchHead encodes defaultBranch segments while preserving slashes', async (t) => {
  const sha = '0123456789abcdef0123456789abcdef01234567';
  const ghBody = `#!/usr/bin/env node
import { appendFileSync, writeFileSync } from 'node:fs';
const log = process.env.FAKE_GH_LOG;
const args = process.argv.slice(2);
appendFileSync(log, JSON.stringify(args) + '\\n');
if (args[0] === 'repo' && args[1] === 'view') {
  writeFileSync(1, JSON.stringify({ nameWithOwner: 'o/r', defaultBranchRef: { name: 'release/v1 alpha#2' } }));
  process.exit(0);
}
if (args[0] === 'api' && args[1].includes('/git/ref/heads/')) {
  writeFileSync(1, JSON.stringify({ object: { sha: '${sha}' } }));
  process.exit(0);
}
process.exit(1);
`;
  const { workspace, ghLog, parentEnv, ghPath } = await workspaceWithBareRemote(t, { ghBody });
  const forge = await createForgeClient({ workspace, gh: ghPath, env: parentEnv });
  assert.equal(await forge.defaultBranchHead(), sha);
  const apiCall = readLog(ghLog).find((row) => row[0] === 'api');
  assert.equal(apiCall[1], 'repos/o/r/git/ref/heads/release/v1%20alpha%232');
});

test('issue and PR number parsing requires positive safe integers', async (t) => {
  const unsafe = '99999999999999999999';
  const ghBody = `#!/usr/bin/env node
import { appendFileSync, writeFileSync } from 'node:fs';
const log = process.env.FAKE_GH_LOG;
const args = process.argv.slice(2);
appendFileSync(log, JSON.stringify(args) + '\\n');
if (args[0] === 'repo' && args[1] === 'view') {
  writeFileSync(1, JSON.stringify({ nameWithOwner: 'o/r', defaultBranchRef: { name: 'main' } }));
  process.exit(0);
}
if (args[0] === 'pr' && args[1] === 'create') {
  const head = args[args.indexOf('--head') + 1];
  if (head === 'zero') { writeFileSync(1, 'https://github.com/o/r/pull/0\\n'); process.exit(0); }
  if (head === 'unsafe') { writeFileSync(1, 'https://github.com/o/r/pull/${unsafe}\\n'); process.exit(0); }
  if (head === 'exists-unsafe') {
    process.stderr.write('a pull request already exists: https://github.com/o/r/pull/${unsafe}\\n');
    process.exit(1);
  }
}
if (args[0] === 'pr' && args[1] === 'list') {
  writeFileSync(1, JSON.stringify([{ number: 77, headRefOid: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa' }]));
  process.exit(0);
}
if (args[0] === 'issue' && args[1] === 'create') {
  const title = args[args.indexOf('--title') + 1];
  if (title === 'zero') { writeFileSync(1, 'https://github.com/o/r/issues/0\\n'); process.exit(0); }
  if (title === 'unsafe') { writeFileSync(1, 'https://github.com/o/r/issues/${unsafe}\\n'); process.exit(0); }
}
process.exit(1);
`;
  const { workspace, parentEnv, ghPath } = await workspaceWithBareRemote(t, { ghBody });
  const forge = await createForgeClient({ workspace, gh: ghPath, env: parentEnv });

  await assert.rejects(() => forge.createPullRequest({ branch: 'zero', title: 't', body: 'b' }), /did not return a number/);
  await assert.rejects(() => forge.createPullRequest({ branch: 'unsafe', title: 't', body: 'b' }), /did not return a number/);
  // exists-unsafe ignores the unsafe PR number in stderr and falls back to findPullRequestForBranch
  const adopted = await forge.createPullRequest({ branch: 'exists-unsafe', title: 't', body: 'b' });
  assert.deepEqual(adopted, { number: 77 });

  await assert.rejects(() => forge.createIssue({ title: 'zero', body: 'b', labels: [] }), /did not return a number/);
  await assert.rejects(() => forge.createIssue({ title: 'unsafe', body: 'b', labels: [] }), /did not return a number/);
});

test('listOpenIssues and listIssueCards tolerate null labels and skip nameless label entries', async (t) => {
  const ghBody = `#!/usr/bin/env node
import { appendFileSync, writeFileSync } from 'node:fs';
const log = process.env.FAKE_GH_LOG;
const args = process.argv.slice(2);
appendFileSync(log, JSON.stringify(args) + '\\n');
const labels = [
  null,
  'bug',
  { name: '' },
  { name: '   ' },
  { name: 1 },
  { nam: 'missing' },
  { name: 'kept' },
];
if (args[0] === 'issue' && args[1] === 'list') {
  const json = args.some((arg) => String(arg).includes('title'))
    ? [{ number: 7, title: 'card', body: 'body', labels, createdAt: '2026-01-01T00:00:00Z', state: 'OPEN' }, { number: 8, title: 'bare', body: null, state: 'OPEN' }]
    : [
        { number: 1, body: 'null labels', labels: null },
        { number: 2, body: 'missing labels' },
        { number: 3, body: 'non-array labels', labels: 'bug' },
        { number: 4, body: 'mixed labels', labels },
      ];
  writeFileSync(1, JSON.stringify(json));
  process.exit(0);
}
process.exit(1);
`;
  const { workspace, parentEnv, ghPath } = await workspaceWithBareRemote(t, { ghBody });
  const forge = await createForgeClient({ workspace, gh: ghPath, env: parentEnv });
  const issues = await forge.listOpenIssues();
  assert.deepEqual(issues, [
    { number: 1, body: 'null labels', labels: [] },
    { number: 2, body: 'missing labels', labels: [] },
    { number: 3, body: 'non-array labels', labels: [] },
    { number: 4, body: 'mixed labels', labels: ['   ', 'kept'] },
  ]);
  const cards = await forge.listIssueCards();
  assert.deepEqual(cards.map((card) => card.labels), [['   ', 'kept'], []]);
  assert.equal(cards[1].title, 'bare');
  assert.equal(cards[1].body, '');
});

test('listOpenIssues and listIssueCards throw TypeError when the issue list payload is not an array', async (t) => {
  const ghBody = `#!/usr/bin/env node
import { appendFileSync, writeFileSync } from 'node:fs';
const log = process.env.FAKE_GH_LOG;
const args = process.argv.slice(2);
appendFileSync(log, JSON.stringify(args) + '\\n');
if (args[0] === 'issue' && args[1] === 'list') {
  writeFileSync(1, JSON.stringify({ issues: [] }));
  process.exit(0);
}
process.exit(1);
`;
  const { workspace, parentEnv, ghPath } = await workspaceWithBareRemote(t, { ghBody });
  const forge = await createForgeClient({ workspace, gh: ghPath, env: parentEnv });
  await assert.rejects(() => forge.listOpenIssues(), TypeError);
  await assert.rejects(() => forge.listIssueCards(), TypeError);
});

test('listCheckRuns stops when check_runs is missing and encodes the commit path segment', async (t) => {
  const ghBody = `#!/usr/bin/env node
import { appendFileSync, writeFileSync } from 'node:fs';
const log = process.env.FAKE_GH_LOG;
const args = process.argv.slice(2);
appendFileSync(log, JSON.stringify(args) + '\\n');
if (args[0] === 'repo' && args[1] === 'view') {
  writeFileSync(1, JSON.stringify({ nameWithOwner: 'o/r', defaultBranchRef: { name: 'main' } }));
  process.exit(0);
}
if (args[0] === 'api' && args[1].includes('/check-runs')) {
  writeFileSync(1, JSON.stringify({ total_count: 1 }));
  process.exit(0);
}
process.exit(1);
`;
  const { workspace, ghLog, parentEnv, ghPath } = await workspaceWithBareRemote(t, { ghBody });
  const forge = await createForgeClient({ workspace, gh: ghPath, env: parentEnv });
  assert.deepEqual(await forge.listCheckRuns('sha/with space#1'), []);
  const pages = readLog(ghLog).filter((row) => row[0] === 'api' && String(row[1]).includes('check-runs'));
  assert.equal(pages.length, 1);
  assert.match(pages[0][1], /commits\/sha%2Fwith%20space%231\/check-runs/);
});

test('listCheckRuns caps pagination when every check_runs page is full', async (t) => {
  const ghBody = `#!/usr/bin/env node
import { appendFileSync, writeFileSync } from 'node:fs';
const log = process.env.FAKE_GH_LOG;
const args = process.argv.slice(2);
appendFileSync(log, JSON.stringify(args) + '\\n');
if (args[0] === 'repo' && args[1] === 'view') {
  writeFileSync(1, JSON.stringify({ nameWithOwner: 'o/r', defaultBranchRef: { name: 'main' } }));
  process.exit(0);
}
if (args[0] === 'api' && args[1].includes('/check-runs')) {
  const page = Number(/[?&]page=(\\d+)/.exec(args[1])?.[1] ?? '1');
  const runs = [];
  for (let i = 0; i < 100; i += 1) {
    runs.push({ name: 'ci-' + page + '-' + i, status: 'completed', conclusion: 'success', id: page * 1000 + i, started_at: '2026-01-01T00:00:00Z' });
  }
  writeFileSync(1, JSON.stringify({ check_runs: runs }));
  process.exit(0);
}
process.exit(1);
`;
  const { workspace, ghLog, parentEnv, ghPath } = await workspaceWithBareRemote(t, { ghBody });
  const forge = await createForgeClient({ workspace, gh: ghPath, env: parentEnv });
  const checks = await forge.listCheckRuns('headsha');
  assert.equal(checks.length, 2000);
  const pages = readLog(ghLog).filter((row) => row[0] === 'api' && String(row[1]).includes('check-runs'));
  assert.equal(pages.length, 20);
  assert.match(pages[0][1], /commits\/headsha\/check-runs/);
  assert.ok(pages.some((row) => String(row[1]).includes('page=20')));
  assert.equal(pages.some((row) => String(row[1]).includes('page=21')), false);
});

test('listPullRequestFiles returns [] for a missing files field and skips non-string paths', async (t) => {
  const ghBody = `#!/usr/bin/env node
import { appendFileSync, writeFileSync } from 'node:fs';
const log = process.env.FAKE_GH_LOG;
const args = process.argv.slice(2);
appendFileSync(log, JSON.stringify(args) + '\\n');
if (args[0] === 'pr' && args[1] === 'view') {
  const number = args[2];
  if (number === '1') { writeFileSync(1, JSON.stringify({})); process.exit(0); }
  if (number === '2') { writeFileSync(1, JSON.stringify({ files: null })); process.exit(0); }
  if (number === '3') {
    writeFileSync(1, JSON.stringify({ files: [{ path: 'ok.ts' }, { path: '' }, { path: 1 }, null, 'nope', { path: 'also.ts' }] }));
    process.exit(0);
  }
}
process.exit(1);
`;
  const { workspace, parentEnv, ghPath } = await workspaceWithBareRemote(t, { ghBody });
  const forge = await createForgeClient({ workspace, gh: ghPath, env: parentEnv });
  assert.deepEqual(await forge.listPullRequestFiles(1), []);
  assert.deepEqual(await forge.listPullRequestFiles(2), []);
  assert.deepEqual(await forge.listPullRequestFiles(3), ['ok.ts', 'also.ts']);
});

test('listComments treats a non-array comments field as []', async (t) => {
  const ghBody = `#!/usr/bin/env node
import { appendFileSync, writeFileSync } from 'node:fs';
const log = process.env.FAKE_GH_LOG;
const args = process.argv.slice(2);
appendFileSync(log, JSON.stringify(args) + '\\n');
if (args[0] === 'issue' && args[1] === 'view') {
  const number = args[2];
  if (number === '1') { writeFileSync(1, JSON.stringify({ comments: { body: 'nope' } })); process.exit(0); }
  if (number === '2') { writeFileSync(1, JSON.stringify({ comments: null })); process.exit(0); }
  if (number === '3') { writeFileSync(1, JSON.stringify({})); process.exit(0); }
}
process.exit(1);
`;
  const { workspace, parentEnv, ghPath } = await workspaceWithBareRemote(t, { ghBody });
  const forge = await createForgeClient({ workspace, gh: ghPath, env: parentEnv });
  assert.deepEqual(await forge.listComments(1), []);
  assert.deepEqual(await forge.listComments(2), []);
  assert.deepEqual(await forge.listComments(3), []);
});

test('listChildIssues returns [] when searchIssues payload is not an array', async (t) => {
  const ghBody = `#!/usr/bin/env node
import { appendFileSync, writeFileSync } from 'node:fs';
const log = process.env.FAKE_GH_LOG;
const args = process.argv.slice(2);
appendFileSync(log, JSON.stringify(args) + '\\n');
if (args[0] === 'issue' && args[1] === 'list') {
  writeFileSync(1, JSON.stringify({ items: [] }));
  process.exit(0);
}
process.exit(1);
`;
  const { workspace, parentEnv, ghPath } = await workspaceWithBareRemote(t, { ghBody });
  const forge = await createForgeClient({ workspace, gh: ghPath, env: parentEnv });
  assert.deepEqual(await forge.listChildIssues(1), []);
});

const SHA_A = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const SHA_B = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
const SHA_C = 'cccccccccccccccccccccccccccccccccccccccc';
const SHA_D = 'dddddddddddddddddddddddddddddddddddddddd';
const SHA_E = 'eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee';

test('findPullRequestForBranch returns null for a blank branch without calling gh and skips invalid pr hits', async (t) => {
  const ghBody = `#!/usr/bin/env node
import { appendFileSync, writeFileSync } from 'node:fs';
const log = process.env.FAKE_GH_LOG;
const args = process.argv.slice(2);
appendFileSync(log, JSON.stringify(args) + '\\n');
if (args[0] === 'repo' && args[1] === 'view') {
  writeFileSync(1, JSON.stringify({ nameWithOwner: 'o/r', defaultBranchRef: { name: 'main' } }));
  process.exit(0);
}
if (args[0] === 'pr' && args[1] === 'list') {
  const head = args[args.indexOf('--head') + 1];
  if (head === 'skip' || head === 'o:skip') {
    writeFileSync(1, JSON.stringify([
      null,
      { number: 0, headRefOid: '${SHA_A}' },
      { number: -2, headRefOid: '${SHA_A}' },
      { number: 1.5, headRefOid: '${SHA_A}' },
      { number: '3', headRefOid: '${SHA_A}' },
      { number: 4, headRefOid: 'short' },
      { number: 5, headRefOid: '${'g'.repeat(40)}' },
      { number: 6, headRefOid: '${SHA_B}' },
    ]));
    process.exit(0);
  }
  if (head === 'all-bad' || head === 'o:all-bad') {
    writeFileSync(1, JSON.stringify([{ number: 1, headRefOid: 'not-a-sha' }]));
    process.exit(0);
  }
  writeFileSync(1, 'null');
  process.exit(0);
}
process.exit(1);
`;
  const { workspace, ghLog, parentEnv, ghPath } = await workspaceWithBareRemote(t, { ghBody });
  const forge = await createForgeClient({ workspace, gh: ghPath, env: parentEnv });
  assert.equal(await forge.findPullRequestForBranch(''), null);
  assert.equal(await forge.findPullRequestForBranch('   '), null);
  assert.equal(await forge.findPullRequestForBranch('\n\t '), null);
  assert.equal(existsSync(ghLog), false);
  assert.equal(await forge.findPullRequestForBranch('not-array'), null);
  assert.equal(await forge.findPullRequestForBranch('all-bad'), null);
  assert.deepEqual(await forge.findPullRequestForBranch('skip'), { number: 6, headSha: SHA_B });
  const heads = readLog(ghLog).filter((row) => row[0] === 'pr').map((row) => row[row.indexOf('--head') + 1]);
  assert.equal(heads.includes(''), false);
  assert.equal(heads.includes('   '), false);
  assert.ok(heads.includes('not-array'));
});

test('getSquashCommitSha returns null for a null view or a non-40-hex merge oid', async (t) => {
  const ghBody = `#!/usr/bin/env node
import { appendFileSync, writeFileSync } from 'node:fs';
const log = process.env.FAKE_GH_LOG;
const args = process.argv.slice(2);
appendFileSync(log, JSON.stringify(args) + '\\n');
if (args[0] === 'pr' && args[1] === 'view') {
  const number = args[2];
  if (number === '1') { writeFileSync(1, 'null'); process.exit(0); }
  if (number === '2') { writeFileSync(1, JSON.stringify('nope')); process.exit(0); }
  if (number === '3') { writeFileSync(1, JSON.stringify({ mergeCommit: { oid: 'short' } })); process.exit(0); }
  if (number === '4') { writeFileSync(1, JSON.stringify({ mergeCommit: null })); process.exit(0); }
  if (number === '5') { writeFileSync(1, JSON.stringify({})); process.exit(0); }
  if (number === '6') { writeFileSync(1, JSON.stringify({ mergeCommit: { oid: '${SHA_C}' } })); process.exit(0); }
}
process.exit(1);
`;
  const { workspace, parentEnv, ghPath } = await workspaceWithBareRemote(t, { ghBody });
  const forge = await createForgeClient({ workspace, gh: ghPath, env: parentEnv });
  assert.equal(await forge.getSquashCommitSha(1, SHA_A), null);
  assert.equal(await forge.getSquashCommitSha(2, SHA_A), null);
  assert.equal(await forge.getSquashCommitSha(3, SHA_A), null);
  assert.equal(await forge.getSquashCommitSha(4, SHA_A), null);
  assert.equal(await forge.getSquashCommitSha(5, SHA_A), null);
  assert.equal(await forge.getSquashCommitSha(6, SHA_A), SHA_C);
});

test('defaultBranchContains rejects a non-40-hex commit without calling gh and tolerates a bad compare payload', async (t) => {
  const ghBody = `#!/usr/bin/env node
import { appendFileSync, writeFileSync } from 'node:fs';
const log = process.env.FAKE_GH_LOG;
const args = process.argv.slice(2);
appendFileSync(log, JSON.stringify(args) + '\\n');
if (args[0] === 'repo' && args[1] === 'view') {
  writeFileSync(1, JSON.stringify({ nameWithOwner: 'o/r', defaultBranchRef: { name: 'main' } }));
  process.exit(0);
}
if (args[0] === 'api' && String(args[1]).includes('/git/ref/')) {
  writeFileSync(1, JSON.stringify({ object: { sha: '${SHA_A}' } }));
  process.exit(0);
}
if (args[0] === 'api' && String(args[1]).includes('/compare/')) {
  const path = String(args[1]);
  if (path.includes('${SHA_B}')) { writeFileSync(1, 'null'); process.exit(0); }
  if (path.includes('${SHA_C}')) { writeFileSync(1, JSON.stringify({})); process.exit(0); }
  if (path.includes('${SHA_D}')) { writeFileSync(1, JSON.stringify({ status: 1 })); process.exit(0); }
  if (path.includes('${SHA_E}')) { writeFileSync(1, JSON.stringify({ status: 'behind' })); process.exit(0); }
  process.stderr.write('unexpected compare ' + path + '\\n');
  process.exit(1);
}
process.exit(1);
`;
  const { workspace, ghLog, parentEnv, ghPath } = await workspaceWithBareRemote(t, { ghBody });
  const forge = await createForgeClient({ workspace, gh: ghPath, env: parentEnv });
  assert.equal(await forge.defaultBranchContains('not-a-sha'), false);
  assert.equal(await forge.defaultBranchContains('abc'), false);
  assert.equal(await forge.defaultBranchContains('a'.repeat(39)), false);
  assert.equal(await forge.defaultBranchContains(''), false);
  assert.equal(existsSync(ghLog), false);
  assert.equal(await forge.defaultBranchContains(SHA_B), false);
  assert.equal(await forge.defaultBranchContains(SHA_C), false);
  assert.equal(await forge.defaultBranchContains(SHA_D), false);
  assert.equal(await forge.defaultBranchContains(SHA_E), true);
  const compares = readLog(ghLog).filter((row) => row[0] === 'api' && String(row[1]).includes('/compare/'));
  assert.equal(compares.length, 4);
  assert.equal(compares.some((row) => String(row[1]).includes('not-a-sha')), false);
});

test('getFailedCheckLog returns an empty string when the check-run payload is null or not an object', async (t) => {
  const ghBody = `#!/usr/bin/env node
import { appendFileSync, writeFileSync } from 'node:fs';
const log = process.env.FAKE_GH_LOG;
const args = process.argv.slice(2);
appendFileSync(log, JSON.stringify(args) + '\\n');
if (args[0] === 'repo' && args[1] === 'view') {
  writeFileSync(1, JSON.stringify({ nameWithOwner: 'o/r', defaultBranchRef: { name: 'main' } }));
  process.exit(0);
}
if (args[0] === 'api' && String(args[1]).includes('check-runs/')) {
  const path = String(args[1]);
  if (path.endsWith('check-runs/1')) { writeFileSync(1, 'null'); process.exit(0); }
  if (path.endsWith('check-runs/2')) { writeFileSync(1, JSON.stringify('nope')); process.exit(0); }
  if (path.endsWith('check-runs/3')) { writeFileSync(1, '4'); process.exit(0); }
}
process.exit(1);
`;
  const { workspace, parentEnv, ghPath } = await workspaceWithBareRemote(t, { ghBody });
  const forge = await createForgeClient({ workspace, gh: ghPath, env: parentEnv });
  assert.equal(await forge.getFailedCheckLog('1'), '');
  assert.equal(await forge.getFailedCheckLog('2'), '');
  assert.equal(await forge.getFailedCheckLog('3'), '');
});

test('listChildIssues skips rows whose body is not a string or whose number is not a positive safe integer', async (t) => {
  const ghBody = `#!/usr/bin/env node
import { appendFileSync, writeFileSync } from 'node:fs';
const log = process.env.FAKE_GH_LOG;
const args = process.argv.slice(2);
appendFileSync(log, JSON.stringify(args) + '\\n');
if (args[0] === 'issue' && args[1] === 'list') {
  const search = args[args.indexOf('--search') + 1] ?? '';
  if (search.includes('Parent: #1')) { writeFileSync(1, '[]'); process.exit(0); }
  writeFileSync(1, JSON.stringify([
    null,
    { number: 1, body: null, state: 'OPEN' },
    { number: 2, state: 'OPEN' },
    { number: 3, body: 12, state: 'OPEN' },
    { number: 0, body: 'Parent: #1\\n', state: 'OPEN' },
    { number: -4, body: 'Requirement: #1\\n', state: 'OPEN' },
    { number: 1.5, body: 'Parent: #1\\n', state: 'OPEN' },
    { number: '8', body: 'Parent: #1\\n', state: 'OPEN' },
    { number: 9, body: 'Parent: #1\\n', state: 'OPEN' },
    { number: 10, body: 'Requirement: #2\\n', state: 'OPEN' },
  ]));
  process.exit(0);
}
process.exit(1);
`;
  const { workspace, parentEnv, ghPath } = await workspaceWithBareRemote(t, { ghBody });
  const forge = await createForgeClient({ workspace, gh: ghPath, env: parentEnv });
  assert.deepEqual(await forge.listChildIssues(1), [{ number: 9, open: true }]);
});

test('repo() throws a clear error and does not cache a view when nameWithOwner or defaultBranchRef.name is invalid', async (t) => {
  const badViews = [
    null,
    'nope',
    { defaultBranchRef: { name: 'main' } },
    { nameWithOwner: '', defaultBranchRef: { name: 'main' } },
    { nameWithOwner: '   ', defaultBranchRef: { name: 'main' } },
    { nameWithOwner: 'owner', defaultBranchRef: { name: 'main' } },
    { nameWithOwner: 'o/r/extra', defaultBranchRef: { name: 'main' } },
    { nameWithOwner: 'o/', defaultBranchRef: { name: 'main' } },
    { nameWithOwner: '/r', defaultBranchRef: { name: 'main' } },
    { nameWithOwner: 'o / r', defaultBranchRef: { name: 'main' } },
    { nameWithOwner: 'o/r', defaultBranchRef: { name: '' } },
    { nameWithOwner: 'o/r', defaultBranchRef: { name: '   ' } },
    { nameWithOwner: 'o/r' },
    { nameWithOwner: 'o/r', defaultBranchRef: null },
  ];
  const ghBody = `#!/usr/bin/env node
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
const log = process.env.FAKE_GH_LOG;
const args = process.argv.slice(2);
appendFileSync(log, JSON.stringify(args) + '\\n');
const bad = ${JSON.stringify(badViews)};
if (args[0] === 'repo' && args[1] === 'view') {
  const seen = readFileSync(log, 'utf8').trim().split('\\n').filter((line) => {
    const row = JSON.parse(line);
    return row[0] === 'repo' && row[1] === 'view';
  }).length;
  const payload = seen - 1 < bad.length ? bad[seen - 1] : { nameWithOwner: 'o/r', defaultBranchRef: { name: 'main' } };
  writeFileSync(1, JSON.stringify(payload));
  process.exit(0);
}
if (args[0] === 'api' && String(args[1]).includes('/check-runs')) {
  writeFileSync(1, JSON.stringify({ check_runs: [null, 'ci', { name: 'ci', status: 'completed', conclusion: 'success', id: 7 }] }));
  process.exit(0);
}
process.exit(1);
`;
  const { workspace, ghLog, parentEnv, ghPath } = await workspaceWithBareRemote(t, { ghBody });
  const forge = await createForgeClient({ workspace, gh: ghPath, env: parentEnv });
  for (let i = 0; i < badViews.length; i += 1) {
    await assert.rejects(() => forge.listCheckRuns('abc'), /GitHub repo view/);
  }
  const checks = await forge.listCheckRuns('abc');
  assert.deepEqual(checks.map((check) => check.name), ['ci']);
  assert.deepEqual(await forge.listCheckRuns('def'), checks);
  const views = readLog(ghLog).filter((row) => row[0] === 'repo' && row[1] === 'view');
  assert.equal(views.length, badViews.length + 1);
});

test('listOpenIssues and listIssueCards skip null rows and rows whose number is not a positive safe integer', async (t) => {
  const ghBody = `#!/usr/bin/env node
import { appendFileSync, writeFileSync } from 'node:fs';
const log = process.env.FAKE_GH_LOG;
const args = process.argv.slice(2);
appendFileSync(log, JSON.stringify(args) + '\\n');
if (args[0] === 'issue' && args[1] === 'list') {
  const cards = args.some((arg) => String(arg).includes('title'));
  const rows = [
    null,
    { number: 0, title: 'zero', body: 'z', labels: [], state: 'OPEN' },
    { number: -3, title: 'neg', body: 'n', labels: [], state: 'OPEN' },
    { number: 1.5, title: 'float', body: 'f', labels: [], state: 'OPEN' },
    { number: '4', title: 'str', body: 's', labels: [], state: 'OPEN' },
    { number: 8, title: 'kept', body: 'ok', labels: [{ name: 'bug' }], createdAt: '2026-01-01T00:00:00Z', state: 'OPEN' },
  ];
  writeFileSync(1, JSON.stringify(cards ? rows : rows));
  process.exit(0);
}
process.exit(1);
`;
  const { workspace, parentEnv, ghPath } = await workspaceWithBareRemote(t, { ghBody });
  const forge = await createForgeClient({ workspace, gh: ghPath, env: parentEnv });
  assert.deepEqual(await forge.listOpenIssues(), [{ number: 8, body: 'ok', labels: ['bug'] }]);
  const cards = await forge.listIssueCards();
  assert.deepEqual(cards.map((card) => card.number), [8]);
  assert.equal(cards[0].title, 'kept');
});

function assertNoCoercion(err) {
  assert.equal(/Cannot convert/.test(String(err && err.message)), false);
  return true;
}

const BAD_IDS = [undefined, null, 0, -1, 1.5, Number.NaN, Infinity, -Infinity, Symbol('id'), Object.create(null), '1', true, 1n];
const BAD_STRINGS = [undefined, null, '', '   ', '\0', 'bad\0', '-flag', '--help', Symbol('s'), Object.create(null), 1, true, 1n];

test('createForgeClient rejects malformed opts, workspace, gh, and env', async () => {
  for (const opts of [undefined, null, 'workspace', 1, true, Symbol('opts'), [], new Date(), 1n]) {
    await assert.rejects(() => createForgeClient(opts), (err) => {
      assert.equal(err instanceof TypeError, true);
      assert.match(err.message, /opts must be a plain object/);
      return assertNoCoercion(err);
    });
  }
  const nullProto = Object.create(null);
  nullProto.workspace = '   ';
  await assert.rejects(() => createForgeClient(nullProto), /workspace must be a non-blank string/);
  for (const workspace of ['', '   ', '\t\n', '\0', 'bad\0ws', Symbol('ws'), 1, null, Object.create(null)]) {
    await assert.rejects(
      () => createForgeClient({ workspace, gh: 'gh' }),
      /workspace must be a non-blank string without NUL/,
    );
  }
  for (const gh of ['', '   ', '\0', 'gh\0', Symbol('gh'), 1, null, Object.create(null)]) {
    await assert.rejects(
      () => createForgeClient({ workspace: '/tmp/ws', gh }),
      /gh must be a non-blank string without NUL/,
    );
  }
  for (const env of [null, 'PATH=/bin', 1, Symbol('env'), [], ['PATH'], new Map(), new Date()]) {
    await assert.rejects(
      () => createForgeClient({ workspace: '/tmp/ws', env }),
      /env must be a plain object/,
    );
  }
  await assert.rejects(
    () => createForgeClient({ workspace: '/tmp/ws', env: { ...process.env, BAD: Symbol('bad') } }),
    /env\.BAD must be a string/,
  );
  await assert.rejects(
    () => createForgeClient({ workspace: '/tmp/ws', env: { ...process.env, BAD: 'a\0b' } }),
    /NUL/,
  );
  const throwingEnv = { ...process.env };
  Object.defineProperty(throwingEnv, 'EVIL', {
    enumerable: true,
    get() { throw new TypeError('env getter'); },
  });
  await assert.rejects(() => createForgeClient({ workspace: '/tmp/ws', env: throwingEnv }), /env is malformed/);
  const throwingOpts = {};
  Object.defineProperty(throwingOpts, 'workspace', {
    enumerable: true,
    get() { throw new TypeError('workspace getter'); },
  });
  await assert.rejects(() => createForgeClient(throwingOpts), /opts\.workspace is malformed/);
  await createForgeClient({ workspace: '/tmp/ws', env: process.env });
});

test('createForgeClient accepts null-prototype opts and env', async (t) => {
  const { workspace, parentEnv, ghPath } = await workspaceWithBareRemote(t);
  const opts = Object.create(null);
  opts.workspace = workspace;
  opts.gh = ghPath;
  opts.env = Object.assign(Object.create(null), parentEnv);
  const forge = await createForgeClient(opts);
  assert.equal(typeof forge.getIssue, 'function');
  assert.equal(typeof forge.listCheckRuns, 'function');
});

test('forge methods reject unsafe ids, strings, labels, and run ids before invoking gh', async (t) => {
  const { workspace, ghLog, parentEnv, ghPath } = await workspaceWithBareRemote(t);
  const forge = await createForgeClient({ workspace, gh: ghPath, env: parentEnv });
  const idCalls = [
    (id) => forge.getIssue(id),
    (id) => forge.addComment(id, 'body'),
    (id) => forge.updateIssueBody(id, 'body'),
    (id) => forge.getPullRequest(id),
    (id) => forge.getPullRequestDiff(id),
    (id) => forge.listPullRequestFiles(id),
    (id) => forge.isPullRequestMerged(id),
    (id) => forge.squashMerge(id, 'abc12345'),
    (id) => forge.getSquashCommitSha(id, 'abc12345'),
    (id) => forge.listChildIssues(id),
    (id) => forge.closeIssue(id),
    (id) => forge.addLabels(id, ['bug']),
    (id) => forge.removeLabels(id, ['bug']),
    (id) => forge.listComments(id),
    (id) => forge.squashMergeEmpty(id),
  ];
  for (const id of BAD_IDS) {
    for (const call of idCalls) {
      await assert.rejects(() => call(id), (err) => {
        assert.equal(err instanceof TypeError, true);
        assert.match(err.message, /positive safe integer/);
        return assertNoCoercion(err);
      });
    }
  }
  for (const body of BAD_STRINGS) {
    await assert.rejects(() => forge.addComment(1, body), /body/);
    await assert.rejects(() => forge.updateIssueBody(1, body), /body/);
  }
  for (const value of BAD_STRINGS) {
    await assert.rejects(() => forge.createPullRequest({ branch: value, title: 't', body: 'b' }), /branch/);
    await assert.rejects(() => forge.createPullRequest({ branch: 'rt/1', title: value, body: 'b' }), /title/);
    await assert.rejects(() => forge.createPullRequest({ branch: 'rt/1', title: 't', body: value }), /body/);
    await assert.rejects(() => forge.listCheckRuns(value), /headSha/);
    await assert.rejects(() => forge.squashMerge(1, value), /expectedHead/);
    await assert.rejects(() => forge.createIssue({ title: value, body: 'b', labels: [] }), /title/);
    await assert.rejects(() => forge.createIssue({ title: 't', body: value, labels: [] }), /body/);
  }
  for (const branch of ['rt/1 extra', 'rt/1\n', 'rt/1\t']) {
    await assert.rejects(() => forge.createPullRequest({ branch, title: 't', body: 'b' }), /whitespace/);
  }
  for (const labels of [undefined, null, 'bug', Symbol('labels'), Object.create(null), { length: 1 }, new Set(['bug'])]) {
    await assert.rejects(() => forge.addLabels(1, labels), /labels must be an array/);
    await assert.rejects(() => forge.removeLabels(1, labels), /labels must be an array/);
    await assert.rejects(() => forge.createIssue({ title: 't', body: 'b', labels }), /labels must be an array/);
  }
  for (const label of ['', '   ', '\0', 'bad\0', '-bug', Symbol('bug'), 1, Object.create(null)]) {
    await assert.rejects(() => forge.addLabels(1, [label]), /labels\[0\]/);
    await assert.rejects(() => forge.removeLabels(1, ['ok', label]), /labels\[1\]/);
  }
  for (const runId of ['', '  ', 'abc', '-1', '1.5', '1\0', Symbol('9'), Object.create(null), 99, null]) {
    await assert.rejects(() => forge.rerunWorkflowRun(runId), /runId must be a numeric string/);
    await assert.rejects(() => forge.getFailedCheckLog(runId), /runId must be a numeric string/);
  }
  for (const path of [Symbol('p'), 1, Object.create(null), null, 'bad\0', '-secret', '--force']) {
    await assert.rejects(() => forge.fileExistsOnDefaultBranch(path), /path/);
  }
  for (const input of [null, undefined, 'pr', Symbol('in'), [], new Date()]) {
    await assert.rejects(() => forge.createPullRequest(input), /plain object/);
    await assert.rejects(() => forge.createIssue(input), /plain object/);
  }
  await assert.rejects(() => forge.createPullRequest(Object.create(null)), /branch must be a string/);
  await assert.rejects(() => forge.createIssue(Object.create(null)), /title must be a string/);
  for (const sha of [Symbol('sha'), Object.create(null), 1, null]) {
    await assert.rejects(() => forge.prepareRevertBranch(sha), (err) => {
      assert.equal(err instanceof TypeError, true);
      assert.match(err.message, /40-hex/);
      return assertNoCoercion(err);
    });
  }
  assert.equal(await forge.findPullRequestForBranch('-evil'), null);
  assert.equal(await forge.findPullRequestForBranch('bad\0'), null);
  assert.equal(await forge.fileExistsOnDefaultBranch(''), false);
  assert.equal(await forge.fileExistsOnDefaultBranch('///'), false);
  assert.equal(existsSync(ghLog), false);
});

test('forge normalizes malformed issue, pull request, comment, and check payloads', async (t) => {
  const ghBody = `#!/usr/bin/env node
import { appendFileSync, writeFileSync } from 'node:fs';
const log = process.env.FAKE_GH_LOG;
const args = process.argv.slice(2);
appendFileSync(log, JSON.stringify(args) + '\\n');
if (args[0] === 'repo' && args[1] === 'view') {
  writeFileSync(1, JSON.stringify({ nameWithOwner: 'o/r', defaultBranchRef: { name: 'main' } }));
  process.exit(0);
}
if (args[0] === 'issue' && args[1] === 'view' && !args.includes('--json') === false) {
  const number = args[2];
  if (number === '1') { writeFileSync(1, 'null'); process.exit(0); }
  if (number === '2') { writeFileSync(1, JSON.stringify('nope')); process.exit(0); }
  if (number === '3') { writeFileSync(1, JSON.stringify({ number: 3, body: 12, labels: 'bug' })); process.exit(0); }
  if (number === '4') { writeFileSync(1, JSON.stringify({ number: '4', body: 'x' })); process.exit(0); }
  if (args.includes('comments')) {
    writeFileSync(1, JSON.stringify({ comments: [null, 1, { body: 2, createdAt: false }, { body: 'hi', createdAt: 't' }] }));
    process.exit(0);
  }
}
if (args[0] === 'issue' && args[1] === 'list') {
  writeFileSync(1, JSON.stringify([
    { number: 8, title: 2, body: null, labels: null, createdAt: false, state: 1 },
    { number: 9, title: 'Closed', body: 'b', labels: [], createdAt: '2026-01-01T00:00:00Z', state: 'CLOSED' },
  ]));
  process.exit(0);
}
if (args[0] === 'pr' && args[1] === 'view') {
  const number = args[2];
  if (number === '1') { writeFileSync(1, 'null'); process.exit(0); }
  if (number === '2') { writeFileSync(1, JSON.stringify([])); process.exit(0); }
  if (number === '3') { writeFileSync(1, JSON.stringify({ number: 3, body: 1, headRefName: 2, headRefOid: null, isDraft: 1, mergedAt: null })); process.exit(0); }
}
if (args[0] === 'api' && String(args[1]).includes('check-runs/9') && !String(args[1]).includes('annotations')) {
  writeFileSync(1, JSON.stringify({
    details_url: { job: 1 },
    html_url: 4,
    output: { title: 1, summary: null, text: { nope: true } },
  }));
  process.exit(0);
}
if (args[0] === 'api' && String(args[1]).includes('actions/jobs/9')) {
  writeFileSync(1, 'null');
  process.exit(0);
}
if (args[0] === 'api' && String(args[1]).includes('/check-runs') && !String(args[1]).includes('annotations')) {
  writeFileSync(1, JSON.stringify({
    check_runs: [
      null,
      'ci',
      { name: 1, id: 1, status: 'completed', conclusion: 'success' },
      { name: '', id: 2, status: 'completed', conclusion: 'success' },
      {
        name: 'lint',
        id: 4,
        status: 'completed',
        conclusion: 'failure',
        started_at: 1,
        details_url: 5,
        html_url: { url: 'nope' },
        steps_count: null,
        steps: [1, 2],
        runner_name: 9,
      },
      {
        name: 'ci',
        id: 9,
        status: 'completed',
        conclusion: 'cancelled',
        started_at: 'not-a-date',
        details_url: 'https://github.com/o/r/actions/runs/3/job/9',
      },
    ],
  }).replace('"steps_count":null', '"steps_count":1e309'));
  process.exit(0);
}
if (args[0] === 'api' && String(args[1]).includes('annotations')) {
  writeFileSync(1, JSON.stringify({ notes: [{ message: 'nope' }] }));
  process.exit(0);
}
process.stderr.write('unhandled ' + args.join(' ') + '\\n');
process.exit(1);
`;
  const { workspace, parentEnv, ghPath } = await workspaceWithBareRemote(t, { ghBody });
  const forge = await createForgeClient({ workspace, gh: ghPath, env: parentEnv });
  assert.equal(await forge.getIssue(1), null);
  assert.equal(await forge.getIssue(2), null);
  assert.deepEqual(await forge.getIssue(3), { number: 3, body: '', labels: [] });
  assert.equal(await forge.getIssue(4), null);
  assert.equal(await forge.getPullRequest(1), null);
  assert.equal(await forge.getPullRequest(2), null);
  assert.deepEqual(await forge.getPullRequest(3), {
    number: 3,
    headSha: '',
    headRef: '',
    draft: false,
    merged: false,
    body: '',
  });
  const cards = await forge.listIssueCards();
  assert.equal(cards.length, 2);
  assert.equal(cards[0].title, '');
  assert.equal(cards[0].body, '');
  assert.equal(cards[0].createdAt, '');
  assert.equal(cards[0].state, 'open');
  assert.equal(cards[1].state, 'closed');
  assert.deepEqual(await forge.listComments(5), [
    { body: '', createdAt: '' },
    { body: '', createdAt: '' },
    { body: '', createdAt: '' },
    { body: 'hi', createdAt: 't' },
  ]);
  const checks = await forge.listCheckRuns('headsha');
  assert.deepEqual(checks.map((check) => check.name).sort(), ['ci', 'lint']);
  const lint = checks.find((check) => check.name === 'lint');
  assert.equal(lint.runId, '4');
  assert.equal(lint.jobId, '4');
  assert.equal(lint.stepsCount, 2);
  assert.equal(lint.runnerName, undefined);
  const ci = checks.find((check) => check.name === 'ci');
  assert.equal(ci.runId, '9');
  assert.equal(ci.jobId, '9');
  assert.equal(ci.stepsCount, undefined);
  assert.equal(await forge.getFailedCheckLog('9'), '');
});

