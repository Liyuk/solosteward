import test from 'node:test';
import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import { defaultProjectConfig } from '../../runtime/project-config.ts';
import { childBody, parseSplitPayload, splitOpenRequirements } from '../../runtime/split.ts';

function roleResult(evidence) {
  return {
    runId: 'run-1',
    status: 'ok',
    verdict: 'pass',
    head: null,
    artifacts: [],
    evidence,
    usage: null,
  };
}

test('parseSplitPayload scans evidence for the first valid non-array JSON object', () => {
  const payload = parseSplitPayload(
    roleResult([
      '{not valid json}',
      '["array", "should", "be", "skipped"]',
      'null',
      '123',
      '  {"children":[{"title":"  First child  ","body":"  Details  ","files":["  a.ts ","   ","b.ts"],"acceptance":"  npm test passes  "}],"ask":null}  ',
      '{"children":[{"title":"Second payload ignored"}],"ask":null}',
    ]),
  );

  assert.deepEqual(payload, {
    children: [
      {
        title: 'First child',
        body: 'Details',
        files: ['a.ts', 'b.ts'],
        acceptance: 'npm test passes',
      },
    ],
    ask: null,
  });
});

test('parseSplitPayload returns empty result when evidence has only arrays, invalid JSON, or primitives', () => {
  assert.deepEqual(
    parseSplitPayload(roleResult(['{bad}', '[1, 2, 3]', '"hello"', 'true'])),
    { children: [], ask: null },
  );
  assert.deepEqual(parseSplitPayload(roleResult([])), { children: [], ask: null });
});

test('parseSplitPayload ignores array child items, trims files, drops blank files, and omits blank acceptance', () => {
  const payload = parseSplitPayload(
    roleResult([
      JSON.stringify({
        children: [
          ['array', 'child'],
          null,
          { title: '   ', body: 'missing title', files: ['x.ts'] },
          {
            title: '  Valid child  ',
            body: '  Body text  ',
            files: [' ', '  src/1.ts ', 42, 'src/2.ts', '', 'src/3.ts', 'src/4.ts', 'src/5.ts', 'src/6.ts'],
            acceptance: '   ',
          },
        ],
        ask: null,
      }),
    ]),
  );

  assert.deepEqual(payload, {
    children: [
      {
        title: 'Valid child',
        body: 'Body text',
        files: ['src/1.ts', 'src/2.ts', 'src/3.ts', 'src/4.ts', 'src/5.ts'],
      },
    ],
    ask: null,
  });
  assert.equal('acceptance' in payload.children[0], false);
});

test('parseSplitPayload ignores array ask values and trims ask fields with 24h timeout fallback', () => {
  const arrayAsk = parseSplitPayload(
    roleResult([
      JSON.stringify({
        children: [],
        ask: ['not', 'an', 'object'],
      }),
    ]),
  );
  assert.deepEqual(arrayAsk, { children: [], ask: null });

  const blankQuestion = parseSplitPayload(
    roleResult([
      JSON.stringify({
        children: [],
        ask: { question: '   ', options: ['a'], default: 'a', timeout: '1h' },
      }),
    ]),
  );
  assert.deepEqual(blankQuestion, { children: [], ask: null });

  const blankDefault = parseSplitPayload(
    roleResult([
      JSON.stringify({
        children: [],
        ask: { question: 'Which option?', options: ['a'], default: '  ', timeout: '1h' },
      }),
    ]),
  );
  assert.deepEqual(blankDefault, { children: [], ask: null });

  const validAskWithBlankTimeout = parseSplitPayload(
    roleResult([
      JSON.stringify({
        children: [],
        ask: {
          question: '  Choose storage?  ',
          options: ['  sqlite  ', '   ', 123, ' postgres '],
          default: '  sqlite  ',
          timeout: '   ',
        },
      }),
    ]),
  );
  assert.deepEqual(validAskWithBlankTimeout, {
    children: [],
    ask: {
      question: 'Choose storage?',
      options: ['sqlite', 'postgres'],
      defaultOption: 'sqlite',
      timeout: '24h',
    },
  });

  const validAskWithTimeout = parseSplitPayload(
    roleResult([
      JSON.stringify({
        children: [],
        ask: {
          question: 'Proceed?',
          options: ['yes', 'no'],
          default: 'yes',
          timeout: '  12h  ',
        },
      }),
    ]),
  );
  assert.equal(validAskWithTimeout.ask?.timeout, '12h');
});

test('childBody renders preserved acceptance line when present', () => {
  const rendered = childBody(1431, {
    title: 'Child',
    body: 'Implement change',
    files: ['runtime/split.ts'],
    acceptance: 'npm test passes',
  });
  assert.equal(
    rendered,
    'Parent: #1431\nFiles: runtime/split.ts\nAcceptance: npm test passes\nImplement change',
  );
});

test('childBody falls back to listedPaths when files are blank-only and omits Files when none remain', () => {
  const fallback = childBody(1523, {
    title: 'Fallback child',
    body: 'Update runtime/split.ts and test/runtime/split.test.mjs',
    files: ['   ', '', '\r\n'],
  });
  assert.equal(
    fallback,
    'Parent: #1523\nFiles: runtime/split.ts, test/runtime/split.test.mjs\nUpdate runtime/split.ts and test/runtime/split.test.mjs',
  );

  const noFiles = childBody(1523, {
    title: 'No files child',
    body: 'Document behavior',
    files: ['  ', '\n'],
  });
  assert.equal(noFiles, 'Parent: #1523\nDocument behavior');
});

test('childBody sanitizes embedded newlines in files and acceptance and deduplicates files', () => {
  const rendered = childBody(1523, {
    title: 'Hardened child',
    body: 'Keep headers single-line',
    files: ['  runtime/split.ts\r\n', '   ', 'runtime/split.ts', 'test/runtime/\nsplit.test.mjs'],
    acceptance: 'line 1\r\nline 2\nline 3',
  });
  assert.equal(
    rendered,
    'Parent: #1523\nFiles: runtime/split.ts, test/runtime/ split.test.mjs\nAcceptance: line 1 line 2 line 3\nKeep headers single-line',
  );
});

test('parseSplitPayload sanitizes embedded newlines in single-line fields and preserves multiline body', () => {
  const payload = parseSplitPayload(
    roleResult([
      JSON.stringify({
        children: [
          {
            title: '  \r\n\n  ',
            body: 'ignored',
            files: ['a.ts'],
          },
          {
            title: 'Fix\r\nheader\ninjection',
            body: 'line 1\nline 2',
            files: ['\n  ', 'runtime/\nsplit.ts', 'test/runtime/split.test.mjs\r\n'],
            acceptance: 'first\r\nsecond\nthird',
          },
          {
            title: 'Empty acceptance after newline',
            body: 'body text',
            files: ['a.ts'],
            acceptance: '\r\n  \n',
          },
        ],
        ask: {
          question: 'Pick\r\none\noption?',
          options: ['\r\n', 'opt\none', 'opt\r\ntwo'],
          default: 'opt\none',
          timeout: '12\nh',
        },
      }),
    ]),
  );

  assert.deepEqual(payload, {
    children: [
      {
        title: 'Fix header injection',
        body: 'line 1\nline 2',
        files: ['runtime/ split.ts', 'test/runtime/split.test.mjs'],
        acceptance: 'first second third',
      },
      {
        title: 'Empty acceptance after newline',
        body: 'body text',
        files: ['a.ts'],
      },
    ],
    ask: {
      question: 'Pick one option?',
      options: ['opt one', 'opt two'],
      defaultOption: 'opt one',
      timeout: '12 h',
    },
  });
  assert.equal('acceptance' in payload.children[1], false);

  const newlineOnlyAsk = parseSplitPayload(
    roleResult([
      JSON.stringify({
        children: [],
        ask: {
          question: '\r\n  \n',
          options: ['a'],
          default: 'a',
          timeout: '\r\n',
        },
      }),
    ]),
  );
  assert.deepEqual(newlineOnlyAsk, { children: [], ask: null });

  const newlineOnlyTimeout = parseSplitPayload(
    roleResult([
      JSON.stringify({
        children: [],
        ask: {
          question: 'Continue?',
          options: ['yes'],
          default: 'yes',
          timeout: '\r\n \n',
        },
      }),
    ]),
  );
  assert.equal(newlineOnlyTimeout.ask?.timeout, '24h');
});

test('parseSplitPayload returns empty payload on null, non-object result, or non-array evidence', () => {
  for (const bad of [null, undefined, 'string', 42, true]) {
    assert.deepEqual(parseSplitPayload(bad), { children: [], ask: null });
  }
  for (const badEvidence of [null, undefined, 'not-array', { 0: '{}' }, 123]) {
    assert.deepEqual(parseSplitPayload({ ...roleResult([]), evidence: badEvidence }), {
      children: [],
      ask: null,
    });
  }
});

test('parseSplitPayload skips non-string evidence entries before parsing JSON', () => {
  const payload = parseSplitPayload(
    roleResult([
      null,
      undefined,
      42,
      true,
      { children: [{ title: 'Should not be read directly' }] },
      ['array-entry'],
      JSON.stringify({
        children: [{ title: 'Recovered child', body: 'ok', files: ['runtime/split.ts'] }],
        ask: null,
      }),
    ]),
  );
  assert.deepEqual(payload, {
    children: [{ title: 'Recovered child', body: 'ok', files: ['runtime/split.ts'] }],
    ask: null,
  });
});

test('childBody throws on non-positive or unsafe parent issue numbers', () => {
  for (const badParent of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, Number.MAX_SAFE_INTEGER + 1, '12']) {
    assert.throws(
      () => childBody(badParent, { title: 'Child', body: 'Body', files: ['runtime/split.ts'] }),
      /Invalid parent issue number/,
    );
  }
});

test('childBody collapses internal whitespace in files and handles non-string body', () => {
  const collapsed = childBody(1650, {
    title: 'Whitespace child',
    body: 'Keep\nsingle-line headers',
    files: ['  runtime/\t\nsplit.ts  ', '  test/runtime/   split.test.mjs\r\n'],
    acceptance: 'line 1\r\n  line 2\tline 3',
  });
  assert.equal(
    collapsed,
    'Parent: #1650\nFiles: runtime/ split.ts, test/runtime/ split.test.mjs\nAcceptance: line 1 line 2 line 3\nKeep\nsingle-line headers',
  );

  for (const badBody of [null, undefined, 123, { text: 'nope' }]) {
    const rendered = childBody(1650, {
      title: 'Non-string body',
      body: badBody,
      files: ['  '],
    });
    assert.equal(rendered, 'Parent: #1650');
  }
});

test('splitOpenRequirements skips invalid issue numbers and preserves original go label casing on removal', async () => {
  const removedCalls = [];
  const created = [];
  const issues = [
    { number: 0, state: 'open', title: 'Zero', body: 'bad', labels: ['ss:requirement', 'ss:go'] },
    { number: -5, state: 'open', title: 'Negative', body: 'bad', labels: ['ss:requirement', 'ss:go'] },
    { number: 1.5, state: 'open', title: 'Float', body: 'bad', labels: ['ss:requirement', 'ss:go'] },
    { number: Number.NaN, state: 'open', title: 'NaN', body: 'bad', labels: ['ss:requirement', 'ss:go'] },
    { number: Number.MAX_SAFE_INTEGER + 1, state: 'open', title: 'Unsafe', body: 'bad', labels: ['ss:requirement', 'ss:go'] },
    {
      number: 1650,
      state: 'open',
      title: 'Upper SS',
      body: 'Split me',
      labels: ['SS:REQUIREMENT', 'SS:GO', 'RT:GO'],
    },
  ];
  const forge = {
    async listIssues() {
      return issues;
    },
    async createIssue(input) {
      created.push(input);
      return { number: 2000 + created.length, ...input };
    },
    async removeLabels(issueNumber, labels) {
      removedCalls.push({ issueNumber, labels });
    },
  };
  const seenPrompts = [];
  const harness = {
    async run(req) {
      seenPrompts.push(req.prompt);
      return {
        result: {
          runId: 'split-1650',
          status: 'ok',
          verdict: null,
          head: null,
          artifacts: [],
          evidence: [JSON.stringify({ children: [{ title: 'Child 1650', body: 'Do it', files: ['runtime/split.ts'] }], ask: null })],
          usage: { input: 1, output: 1, parseOk: true },
        },
        retryable: false,
        tokens: { input: 1, output: 1, thinking: 0, cacheRead: 0, total: 2 },
      };
    },
  };
  const config = defaultProjectConfig();
  config.roles.splitter = { harness: 'command', model: 'any-model', command: 'fake' };

  const filed = await splitOpenRequirements({ config, forge, harness, worktree: tmpdir() });
  assert.equal(filed, 1);
  assert.equal(seenPrompts.length, 1);
  assert.match(seenPrompts[0], /Issue #1650/);
  assert.equal(created.length, 1);
  assert.deepEqual(removedCalls, [{ issueNumber: 1650, labels: ['SS:GO', 'RT:GO'] }]);
});

test('parseSplitPayload deduplicates sanitized files before slicing to 5', () => {
  const payload = parseSplitPayload(
    roleResult([
      JSON.stringify({
        children: [
          {
            title: 'Deduped files',
            body: 'Keep distinct paths',
            files: [
              '  a.ts  ',
              'a.ts',
              'a.ts\n',
              '  a.ts',
              'src/\tfoo.ts',
              'src/ foo.ts',
              'b.ts',
              ' b.ts ',
              'c.ts',
              'd.ts',
              'e.ts',
              'f.ts',
            ],
          },
        ],
        ask: null,
      }),
    ]),
  );

  assert.deepEqual(payload.children[0].files, ['a.ts', 'src/ foo.ts', 'b.ts', 'c.ts', 'd.ts']);
});

test('childBody rejects non-plain-object child with TypeError', () => {
  class ChildBag {}
  for (const badChild of [
    null,
    undefined,
    'child',
    1,
    0,
    false,
    true,
    Symbol('child'),
    1n,
    [],
    ['runtime/split.ts'],
    () => {},
    new Date(),
    new ChildBag(),
    new Map(),
  ]) {
    assert.throws(
      () => childBody(1722, badChild),
      (err) => err instanceof TypeError && err.message === 'child must be a plain object' && !/Cannot read properties/.test(err.message),
    );
  }

  const rendered = childBody(1722, Object.assign(Object.create(null), {
    body: 'Null proto child',
    files: ['runtime/split.ts'],
  }));
  assert.equal(rendered, 'Parent: #1722\nFiles: runtime/split.ts\nNull proto child');
});

test('splitOpenRequirements rejects nullish and non-plain-object input with TypeError', async () => {
  class InputBag {}
  for (const badInput of [
    null,
    undefined,
    0,
    1,
    '',
    'input',
    false,
    true,
    Symbol('input'),
    1n,
    [],
    ['forge'],
    () => {},
    new Date(),
    new InputBag(),
    new Map(),
  ]) {
    await assert.rejects(
      () => splitOpenRequirements(badInput),
      (err) => err instanceof TypeError && err.message === 'split input must be a plain object',
    );
  }
});

test('splitOpenRequirements returns 0 when listIssues is not an array and ignores non-string labels and fields', async () => {
  const config = defaultProjectConfig();
  config.roles.splitter = { harness: 'command', model: 'any-model', command: 'fake' };
  const harness = {
    async run() {
      throw new Error('harness should not run');
    },
  };
  for (const listed of [null, undefined, {}, 'issues', 0, true, Symbol('issues'), { length: 1 }]) {
    const filed = await splitOpenRequirements({
      config,
      forge: {
        async listIssues() {
          return listed;
        },
      },
      harness,
      worktree: tmpdir(),
    });
    assert.equal(filed, 0);
  }

  const prompts = [];
  const enqueued = [];
  const comments = [];
  const hostileLabel = {
    toString() {
      throw new Error('label toString');
    },
  };
  const forge = {
    async listIssues() {
      return [
        null,
        'open',
        12,
        [],
        {
          number: 1722,
          state: 'open',
          title: Symbol('title'),
          body: Object.create(null),
          labels: [
            Symbol('ss:requirement'),
            Object.create(null),
            hostileLabel,
            1,
            { toString() { return 'ss:requirement'; } },
            'ss:requirement',
            'SS:GO',
          ],
        },
        {
          number: 1723,
          state: 'open',
          title: { toString() { return 'object title'; } },
          body: 42,
          labels: ['rt:requirement', 'rt:go'],
        },
      ];
    },
    async createIssue() {
      throw new Error('createIssue should not run');
    },
    async removeLabels() {
      throw new Error('removeLabels should not run');
    },
    async comment(issue, body) {
      comments.push({ issue, body });
    },
    async addLabels() {},
  };
  const askEvidence = JSON.stringify({
    children: [],
    ask: { question: 'Proceed?', options: ['yes', 'no'], default: 'yes', timeout: '1h' },
  });
  const seen = [];
  const safeHarness = {
    async run(req) {
      prompts.push(req.prompt);
      seen.push(req.prompt);
      return {
        result: {
          runId: 'split-hostile',
          status: 'ok',
          verdict: null,
          head: null,
          artifacts: [],
          evidence: [askEvidence],
          usage: null,
        },
        retryable: false,
        tokens: { input: 1, output: 1, thinking: 0, cacheRead: 0, total: 2 },
      };
    },
  };
  const inbox = {
    hasPending() {
      return false;
    },
    enqueue(input) {
      enqueued.push(input);
      return input;
    },
  };

  const filed = await splitOpenRequirements({
    config,
    forge,
    harness: safeHarness,
    worktree: tmpdir(),
    inbox,
    slug: 'split-hostile',
  });
  assert.equal(filed, 0);
  assert.equal(prompts.length, 2);
  assert.match(prompts[0], /Issue #1722/);
  assert.match(prompts[1], /Issue #1723/);
  for (const prompt of prompts) {
    assert.equal(prompt.endsWith('\n\n\n\n'), true);
    assert.doesNotMatch(prompt, /object title|\[object Object\]|Symbol\(/);
  }
  assert.equal(enqueued.length, 2);
  assert.deepEqual(enqueued.map((entry) => entry.title), ['', '']);
  assert.equal(comments.length, 2);
  assert.deepEqual(seen.map((prompt) => prompt.includes('Proceed?')), [false, false]);
});
