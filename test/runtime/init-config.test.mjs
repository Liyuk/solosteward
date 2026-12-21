import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { checkConfigFiles, harnessTable, imTables, tightenAutonomy } from '../../runtime/init-config.ts';

const defaults = JSON.parse(readFileSync(new URL('../../runtime/defaults/autonomy.json', import.meta.url), 'utf8'));
const shipped = JSON.parse(readFileSync(new URL('../../runtime/harness.config.json', import.meta.url), 'utf8'));

test('the shipped runtime tables validate (read-only check of the tracked files)', async () => {
  const files = await checkConfigFiles({});
  assert.deepEqual(files.map((f) => f.file), ['runtime/harness.config.json', 'runtime/e2e.config.json', 'runtime/defaults/autonomy.json']);
  assert.ok(files.every((f) => f.ok), JSON.stringify(files));
});

test('a harness role may name an execution-tier model: the table validator accepts any non-empty model id', () => {
  const table = harnessTable(shipped, ['developer=dispatch:pi:tokenarmy/example-execution-model']);
  assert.deepEqual(table.roles.developer, { mode: 'dispatch', harness: 'pi', family: 'haiku', model: 'tokenarmy/example-execution-model' });
});

test('a role spec that dispatches to the in-process host or names an unknown mode is refused', () => {
  assert.throws(() => harnessTable(shipped, ['developer=dispatch:host-agent:m']), /host-agent/);
  assert.throws(() => harnessTable(shipped, ['developer=host']), /mode/);
});

test('an IM channel value that is not an environment variable name is refused without echoing it', () => {
  const current = { channels: {}, routes: {} };
  assert.throws(() => imTables(current, { channels: ['ops=webhook:https://hooks.example.invalid/x'], routes: [] }), (err) => {
    assert.match(err.message, /ops/);
    assert.doesNotMatch(err.message, /hooks\.example|https/);
    return true;
  });
  const ok = imTables(current, { channels: ['ops=telegram:TG_TOKEN_ENV:TG_CHAT_ENV'], routes: ['digest=ops'] });
  assert.deepEqual(ok.channels.ops, { type: 'telegram', tokenEnv: 'TG_TOKEN_ENV', chatEnv: 'TG_CHAT_ENV' });
});

test('tighten: lists intersect with the defaults, the TTL takes the minimum, loose values are listed as ignored', () => {
  const { host, ignored } = tightenAutonomy(defaults, {}, ['kinds=merge,deploy-prod', 'notifyTtlDays=30', 'safetyApprover=owner']);
  assert.deepEqual(host, { kinds: ['merge'], notifyTtlDays: 7, safetyApprover: 'owner' });
  assert.deepEqual(ignored, ['kinds:deploy-prod', 'notifyTtlDays: looser than current']);
});

test('a broken host override is reported under its label, without the file path', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'rtw-init-pure-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const host = join(dir, 'autonomy.json');
  writeFileSync(host, '{not json');
  const [result] = (await checkConfigFiles({ autonomyHost: host })).filter((f) => f.file === 'autonomy host override');
  assert.equal(result.ok, false);
  assert.doesNotMatch(result.message, new RegExp(dir.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
});

