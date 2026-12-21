import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readProjectId } from '../../runtime/project-paths.ts';

const setup = async (t) => {
  const base = await mkdtemp(join(tmpdir(), 'rt-state-root-'));
  t.after(() => rm(base, { recursive: true, force: true }));
  return { base };
};

const writeProjectFile = async (base, name, content) => {
  const dir = join(base, name);
  await mkdir(join(dir, '.roundtable'), { recursive: true });
  await writeFile(join(dir, '.roundtable', 'project.json'), content);
  return dir;
};

test('readProjectId returns undefined without a project file and the id when present', async (t) => {
  const { base } = await setup(t);
  assert.equal(await readProjectId(join(base, 'none')), undefined);
  assert.equal(await readProjectId(await writeProjectFile(base, 'a', JSON.stringify({ projectId: 'alpha' }))), 'alpha');
  assert.equal(await readProjectId(await writeProjectFile(base, 'empty', JSON.stringify({}))), undefined);
});

test('readProjectId rejects malformed or non-object project files', async (t) => {
  const { base } = await setup(t);
  const badJson = await writeProjectFile(base, 'bad-json', '{not json');
  const arrayFile = await writeProjectFile(base, 'array', '[]');
  const nullFile = await writeProjectFile(base, 'null', 'null');
  await assert.rejects(() => readProjectId(badJson), /^Error: Invalid project file$/);
  await assert.rejects(() => readProjectId(arrayFile), /^Error: Invalid project file$/);
  await assert.rejects(() => readProjectId(nullFile), /^Error: Invalid project file$/);
});
