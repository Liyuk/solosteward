import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import test from 'node:test';

import { executableOnPath, isolatedChildEnv, splitPath, spawnChildEnv } from '../../runtime/pipeline/env.ts';

test('spawnChildEnv scrubs forbidden GitHub, SSH, and token env vars case-insensitively', () => {
  const result = spawnChildEnv({
    GH_TOKEN: 'upper-gh',
    gh_token: 'lower-gh',
    GitHub_Token: 'mixed-github',
    gh_host: 'example.ghe.com',
    ssh_auth_sock: '/tmp/agent.sock',
    Git_AskPass: '/bin/false',
    ssh_askpass: '/bin/false',
    Gh_Config_Dir: '/tmp/gh',
    gh_custom_flag: '1',
    github_api_url: 'https://api.example.com',
    api_token: 'secret-api',
    My_Secret_Token: 'secret-mixed',
    PATH: '/usr/bin',
    HOME: '/home/test',
    TOKEN_PREFIX: 'keep-me',
  });

  assert.deepEqual(result, {
    PATH: '/usr/bin',
    HOME: '/home/test',
    TOKEN_PREFIX: 'keep-me',
  });
});

test('isolatedChildEnv creates isolated config dirs, scrubs mixed-case secrets, and cleans up', async () => {
  const { env, cleanup } = await isolatedChildEnv({
    github_token: 'secret',
    gh_host: 'example.com',
    api_token: 'secret-2',
    PATH: '/usr/bin',
  });

  assert.equal(env.github_token, undefined);
  assert.equal(env.gh_host, undefined);
  assert.equal(env.api_token, undefined);
  assert.equal(env.PATH, '/usr/bin');
  assert.ok(env.GH_CONFIG_DIR && existsSync(env.GH_CONFIG_DIR));
  assert.ok(env.GIT_CONFIG_GLOBAL && existsSync(env.GIT_CONFIG_GLOBAL));
  assert.equal(env.GIT_CONFIG_NOSYSTEM, '1');
  assert.equal(env.GIT_TERMINAL_PROMPT, '0');

  const ghDir = env.GH_CONFIG_DIR;
  const gitGlobal = env.GIT_CONFIG_GLOBAL;
  await cleanup();
  assert.equal(existsSync(ghDir), false);
  assert.equal(existsSync(gitGlobal), false);
});

test('isolatedChildEnv cleans up created temp dirs if setup fails', async (t) => {
  const fakeTmp = mkdtempSync(join(tmpdir(), 'rt-env-fail-'));
  const prevTmpdir = process.env.TMPDIR;
  process.env.TMPDIR = fakeTmp;
  t.after(() => {
    if (prevTmpdir === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = prevTmpdir;
    rmSync(fakeTmp, { recursive: true, force: true });
  });

  const boom = new Error('env enumeration failed');
  const throwingEnv = new Proxy(
    {},
    {
      ownKeys() {
        throw boom;
      },
    },
  );

  await assert.rejects(() => isolatedChildEnv(throwingEnv), (err) => err === boom);
  assert.deepEqual(readdirSync(fakeTmp), []);
});

test('executableOnPath rejects blank, dot, NUL, and path-separator names and skips blank/non-string dirs', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'rt-exec-path-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const binDir = join(root, 'bin');
  const nestedDir = join(binDir, 'sub');
  mkdirSync(nestedDir, { recursive: true });

  const toolPath = join(binDir, 'mytool');
  writeFileSync(toolPath, '#!/bin/sh\nexit 0\n', 'utf8');
  chmodSync(toolPath, 0o755);

  const nestedToolPath = join(nestedDir, 'nestedtool');
  writeFileSync(nestedToolPath, '#!/bin/sh\nexit 0\n', 'utf8');
  chmodSync(nestedToolPath, 0o755);

  assert.equal(await executableOnPath('mytool', ['', '   ', '\t', null, undefined, 123, binDir]), true);
  assert.equal(await executableOnPath('missing', [binDir]), false);

  for (const invalidName of [null, undefined, 123, '', '   ', '\t\n', '.', '..', '../mytool', 'sub/nestedtool', 'sub\\nestedtool', 'mytool\0']) {
    assert.equal(await executableOnPath(invalidName, [nestedDir, binDir]), false);
  }
});

test('splitPath handles non-string inputs and filters blank entries', () => {
  assert.deepEqual(splitPath(undefined), []);
  assert.deepEqual(splitPath(null), []);
  assert.deepEqual(splitPath(123), []);
  assert.deepEqual(splitPath({}), []);
  assert.deepEqual(splitPath(''), []);
  assert.deepEqual(splitPath(['', '   ', '\t', '/usr/bin', ' /opt/bin ', '/bin'].join(delimiter)), [
    '/usr/bin',
    ' /opt/bin ',
    '/bin',
  ]);
});
