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
        async createIssue() {
          throw new Error('createIssue should not run');
        },
        async removeLabels() {
          throw new Error('removeLabels should not run');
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

function withInherited(props, fn) {
  const prior = new Map();
  for (const [key, value] of Object.entries(props)) {
    prior.set(key, Object.getOwnPropertyDescriptor(Object.prototype, key));
    Object.defineProperty(Object.prototype, key, {
      value,
      configurable: true,
      writable: true,
      enumerable: false,
    });
  }
  const restore = () => {
    for (const [key, desc] of prior) {
      if (desc) Object.defineProperty(Object.prototype, key, desc);
      else delete Object.prototype[key];
    }
  };
  try {
    const result = fn();
    if (result && typeof result.then === 'function') return Promise.resolve(result).finally(restore);
    restore();
    return result;
  } catch (err) {
    restore();
    throw err;
  }
}

function splitterConfig() {
  const config = defaultProjectConfig();
  config.roles.splitter = { harness: 'command', model: 'any-model', command: 'fake' };
  return config;
}

function readyForge(listIssues, extra = {}) {
  return {
    async listIssues() {
      return listIssues();
    },
    async createIssue() {
      throw new Error('createIssue should not run');
    },
    async removeLabels() {
      throw new Error('removeLabels should not run');
    },
    ...extra,
  };
}

function throwingPrimitive(label) {
  return {
    toString() {
      throw new Error(`${label} toString`);
    },
    valueOf() {
      throw new Error(`${label} valueOf`);
    },
    [Symbol.toPrimitive]() {
      throw new Error(`${label} primitive`);
    },
  };
}

test('childBody formats Symbol, null-prototype, and throwing toString parents without TypeError', () => {
  const child = { body: 'Body', files: ['runtime/split.ts'] };
  for (const badParent of [Symbol('parent'), Symbol(), Object.create(null), throwingPrimitive('parent')]) {
    assert.throws(
      () => childBody(badParent, child),
      (err) => err instanceof Error
        && !(err instanceof TypeError)
        && err.message.startsWith('Invalid parent issue number:')
        && !/toString|valueOf|primitive/.test(err.message),
    );
  }
  assert.throws(
    () => childBody(Symbol('parent'), child),
    (err) => err.message.includes('Symbol(parent)'),
  );
  assert.throws(
    () => childBody(Object.create(null), child),
    (err) => err.message.includes('[object Object]'),
  );
});

test('childBody ignores prototype-inherited body, files, and acceptance, including throwing getters', () => {
  const inherited = withInherited(
    { body: 'inherited body', files: ['evil.ts'], acceptance: 'inherited acceptance' },
    () => childBody(1800, { title: 'Own' }),
  );
  assert.equal(inherited, 'Parent: #1800');

  const child = {};
  for (const key of ['body', 'files', 'acceptance']) {
    Object.defineProperty(child, key, {
      enumerable: true,
      get() {
        throw new Error(`${key} getter`);
      },
    });
  }
  assert.equal(childBody(1800, child), 'Parent: #1800');

  const proto = { body: 'proto body', files: ['proto.ts'], acceptance: 'proto acceptance' };
  assert.throws(
    () => childBody(1800, Object.create(proto)),
    (err) => err instanceof TypeError && err.message === 'child must be a plain object',
  );
});

test('parseSplitPayload rejects non-plain results and ignores inherited evidence, children, and ask fields', () => {
  class ResultBag {}
  const evidence = [JSON.stringify({
    children: [{ title: 'Leaked', body: 'no', files: ['evil.ts'], acceptance: 'nope' }],
    ask: { question: 'Leak?', options: ['yes'], default: 'yes', timeout: '1h' },
  })];
  for (const bad of [null, undefined, 'result', 1, false, Symbol('result'), 1n, [], evidence, new Date(), new ResultBag(), new Map(), throwingPrimitive('result')]) {
    assert.deepEqual(parseSplitPayload(bad), { children: [], ask: null });
  }
  const dated = new Date();
  dated.evidence = evidence;
  assert.deepEqual(parseSplitPayload(dated), { children: [], ask: null });

  const nullProto = Object.assign(Object.create(null), {
    evidence: [JSON.stringify({
      children: [{ title: 'Null proto child', body: ' kept ', files: [' runtime/split.ts ', 'runtime/split.ts'] }],
      ask: null,
    })],
  });
  assert.deepEqual(parseSplitPayload(nullProto), {
    children: [{ title: 'Null proto child', body: 'kept', files: ['runtime/split.ts'] }],
    ask: null,
  });

  const inheritedEvidence = withInherited({ evidence }, () => parseSplitPayload({ status: 'ok' }));
  assert.deepEqual(inheritedEvidence, { children: [], ask: null });

  const inheritedChildren = withInherited(
    { children: [{ title: 'Inherited child', body: 'no', files: ['evil.ts'] }] },
    () => parseSplitPayload(roleResult(['{}'])),
  );
  assert.deepEqual(inheritedChildren, { children: [], ask: null });

  const inheritedFields = withInherited(
    {
      title: 'Inherited title',
      body: 'inherited body',
      files: ['evil.ts'],
      acceptance: 'inherited acceptance',
      question: 'Inherited question?',
      default: 'yes',
      options: ['yes', 'no'],
      timeout: '1h',
    },
    () => parseSplitPayload(roleResult([JSON.stringify({
      children: [{ title: 'Own child' }, { body: 'missing own title', files: ['a.ts'] }],
      ask: { options: ['yes', 'yes'] },
    })])),
  );
  assert.deepEqual(inheritedFields, {
    children: [{ title: 'Own child', body: '', files: [] }],
    ask: null,
  });
  assert.equal('acceptance' in inheritedFields.children[0], false);
});

test('splitOpenRequirements rejects malformed collaborators, NUL worktrees, and inherited input fields', async () => {
  const config = splitterConfig();
  const harness = { async run() { throw new Error('harness should not run'); } };
  const forge = readyForge(() => { throw new Error('listIssues should not run'); });
  const worktree = tmpdir();
  const base = { config, forge, harness, worktree };

  await assert.rejects(
    () => splitOpenRequirements(Object.create({ config, forge, harness, worktree })),
    (err) => err instanceof TypeError && err.message === 'split input must be a plain object',
  );

  const throwingInput = {};
  Object.defineProperty(throwingInput, 'config', {
    enumerable: true,
    get() {
      throw new Error('config getter');
    },
  });
  await assert.rejects(
    () => splitOpenRequirements(throwingInput),
    (err) => err instanceof TypeError && err.message === 'split input.config must be a plain object' && !/config getter/.test(err.message),
  );

  await assert.rejects(
    () => withInherited({ config, forge, harness, worktree }, () => splitOpenRequirements({})),
    (err) => err instanceof TypeError && err.message === 'split input.config must be a plain object',
  );

  for (const [input, message] of [
    [{ ...base, config: null }, 'split input.config must be a plain object'],
    [{ ...base, config: [] }, 'split input.config must be a plain object'],
    [{ ...base, config: new Date() }, 'split input.config must be a plain object'],
    [{ ...base, config: { roles: null } }, 'split input.config.roles must be a plain object'],
    [{ ...base, config: { roles: { implementer: { model: 'x' } } } }, 'split input.config.roles.splitter must be a plain object'],
    [{ ...base, forge: null }, 'split input.forge must be an object'],
    [{ ...base, forge: 'forge' }, 'split input.forge must be an object'],
    [{ ...base, forge: [] }, 'split input.forge must be an object'],
    [{ ...base, forge: { createIssue() {}, removeLabels() {}, listIssues: 'no' } }, 'split input.forge.listIssues must be a function'],
    [{ ...base, forge: { listIssues() {}, removeLabels() {} } }, 'split input.forge.createIssue must be a function'],
    [{ ...base, forge: { listIssues() {}, createIssue() {} } }, 'split input.forge.removeLabels must be a function'],
    [{ ...base, harness: null }, 'split input.harness must be an object'],
    [{ ...base, harness: Object.create({ run() {} }) }, 'split input.harness.run must be a function'],
    [{ ...base, worktree: '' }, 'split input.worktree must be a non-blank string without NUL bytes'],
    [{ ...base, worktree: '   ' }, 'split input.worktree must be a non-blank string without NUL bytes'],
    [{ ...base, worktree: `ok\0bad` }, 'split input.worktree must be a non-blank string without NUL bytes'],
    [{ ...base, worktree: Symbol('path') }, 'split input.worktree must be a non-blank string without NUL bytes'],
    [{ ...base, worktree: Object.create(null) }, 'split input.worktree must be a non-blank string without NUL bytes'],
    [{ ...base, worktree: throwingPrimitive('worktree') }, 'split input.worktree must be a non-blank string without NUL bytes'],
    [{ ...base, inbox: 'inbox' }, 'split input.inbox must be an object'],
    [{ ...base, inbox: Object.create({ hasPending() { return false; } }) }, 'split input.inbox.hasPending must be a function'],
    [{ ...base, slug: Symbol('slug') }, 'split input.slug must be a string without NUL bytes'],
    [{ ...base, slug: `bad\0slug` }, 'split input.slug must be a string without NUL bytes'],
    [{ ...base, slug: throwingPrimitive('slug') }, 'split input.slug must be a string without NUL bytes'],
  ]) {
    await assert.rejects(
      () => splitOpenRequirements(input),
      (err) => err instanceof TypeError && err.message === message,
    );
  }

  const getterWorktree = { ...base };
  Object.defineProperty(getterWorktree, 'worktree', {
    enumerable: true,
    get() {
      throw new Error('worktree getter');
    },
  });
  await assert.rejects(
    () => splitOpenRequirements(getterWorktree),
    (err) => err instanceof TypeError && /without NUL bytes/.test(err.message) && !/worktree getter/.test(err.message),
  );
});

test('splitOpenRequirements guards issue cards, outcomes, and null-prototype inputs without dropping ask or label removal', async () => {
  const config = splitterConfig();
  let ran = false;
  const skipped = await splitOpenRequirements({
    config,
    forge: readyForge(() => [
      null,
      'card',
      [],
      new Date(),
      Object.create({
        state: 'open',
        number: 9,
        labels: ['ss:requirement', 'ss:go'],
        title: 'inherited title',
        body: 'inherited body',
      }),
      {
        get state() {
          throw new Error('state getter');
        },
        number: 10,
        labels: ['ss:requirement', 'ss:go'],
        title: 'throwing state',
        body: 'body',
      },
    ]),
    harness: {
      async run() {
        ran = true;
        throw new Error('harness should not run');
      },
    },
    worktree: tmpdir(),
  });
  assert.equal(skipped, 0);
  assert.equal(ran, false);

  const inheritedCard = await withInherited(
    {
      state: 'open',
      number: 11,
      labels: ['ss:requirement', 'ss:go'],
      title: 'inherited title',
      body: 'inherited body',
    },
    () => splitOpenRequirements({
      config,
      forge: readyForge(() => [{ title: 'own only' }]),
      harness: {
        async run() {
          throw new Error('inherited card should not run');
        },
      },
      worktree: tmpdir(),
    }),
  );
  assert.equal(inheritedCard, 0);

  const prompts = [];
  const created = [];
  const removed = [];
  const comments = [];
  const labelsAdded = [];
  const enqueued = [];
  const evidenceFor = (title) => JSON.stringify({
    children: [{ title, body: 'Do it', files: ['runtime/split.ts'], acceptance: 'npm test passes' }],
    ask: null,
  });
  const forge = {
    async listIssues() {
      return [
        Object.assign(Object.create(null), {
          state: 'open',
          number: 1856,
          labels: ['ss:requirement', 'SS:GO'],
          title: 'Null proto issue',
          body: 'Split from null proto',
        }),
        {
          state: 'open',
          number: 1857,
          labels: ['ss:requirement', 'rt:go', 'note'],
          get title() {
            throw new Error('title getter');
          },
          get body() {
            throw new Error('body getter');
          },
        },
      ];
    },
    async createIssue(input) {
      created.push(input);
      return { number: 3000 + created.length };
    },
    async removeLabels(issueNumber, labels) {
      removed.push({ issueNumber, labels });
    },
    async comment(issue, body) {
      comments.push({ issue, body });
    },
    async addLabels(issue, labels) {
      labelsAdded.push({ issue, labels });
    },
  };
  const filed = await splitOpenRequirements(Object.assign(Object.create(null), {
    config: Object.assign(Object.create(null), {
      checkTimeoutSec: 600,
      roles: Object.assign(Object.create(null), {
        splitter: Object.assign(Object.create(null), { model: 'any-model', effort: 'low' }),
      }),
    }),
    forge,
    harness: {
      async run(req) {
        prompts.push(req.prompt);
        const issue = req.prompt.includes('Issue #1856') ? 1856 : 1857;
        return {
          result: {
            runId: `split-${issue}`,
            status: 'ok',
            verdict: null,
            head: null,
            artifacts: [],
            evidence: [evidenceFor(`Child ${issue}`)],
            usage: null,
          },
          retryable: false,
          tokens: { input: 1, output: 1, thinking: 0, cacheRead: 0, total: 2 },
        };
      },
    },
    worktree: tmpdir(),
    inbox: Object.assign(Object.create(null), {
      hasPending() {
        return false;
      },
      enqueue(input) {
        enqueued.push(input);
        return input;
      },
    }),
    slug: 'null-proto',
  }));
  assert.equal(filed, 2);
  assert.equal(prompts.length, 2);
  assert.match(prompts[0], /Issue #1856/);
  assert.match(prompts[0], /Null proto issue/);
  assert.match(prompts[1], /Issue #1857/);
  assert.equal(prompts[1].endsWith('\n\n\n\n'), true);
  assert.doesNotMatch(prompts[1], /title getter|body getter/);
  assert.equal(created.length, 2);
  assert.match(created[0].body, /Parent: #1856/);
  assert.match(created[0].body, /Acceptance: npm test passes/);
  assert.deepEqual(removed, [
    { issueNumber: 1856, labels: ['SS:GO'] },
    { issueNumber: 1857, labels: ['rt:go'] },
  ]);

  const askForge = {
    async listIssues() {
      return [{
        state: 'open',
        number: 1858,
        labels: ['SS:REQUIREMENT', 'ss:go'],
        title: 'Need a choice',
        body: 'Ask first',
      }];
    },
    async createIssue() {
      throw new Error('createIssue should not run for ask');
    },
    async removeLabels() {
      throw new Error('removeLabels should not run for ask');
    },
    async comment(issue, body) {
      comments.length = 0;
      comments.push({ issue, body });
    },
    async addLabels(issue, labels) {
      labelsAdded.length = 0;
      labelsAdded.push({ issue, labels });
    },
  };
  const asked = await splitOpenRequirements({
    config,
    forge: askForge,
    harness: {
      async run() {
        return {
          result: {
            runId: 'split-ask',
            status: 'ok',
            verdict: null,
            head: null,
            artifacts: [],
            evidence: [JSON.stringify({
              children: [],
              ask: { question: 'Proceed?', options: ['yes', 'no'], default: 'yes', timeout: '1h' },
            })],
            usage: null,
          },
          retryable: false,
          tokens: { input: 1, output: 1, thinking: 0, cacheRead: 0, total: 2 },
        };
      },
    },
    worktree: tmpdir(),
    inbox: {
      hasPending() {
        return false;
      },
      enqueue(input) {
        enqueued.push(input);
        return input;
      },
    },
    slug: 'ask-still-works',
  });
  assert.equal(asked, 0);
  assert.equal(comments.at(-1).issue, 1858);
  assert.match(comments.at(-1).body, /Proceed\?/);
  assert.deepEqual(labelsAdded.at(-1), { issue: 1858, labels: ['ss:ask'] });
  assert.equal(enqueued.at(-1).slug, 'ask-still-works');

  let pendingCreates = 0;
  const pendingFiled = await splitOpenRequirements({
    config,
    forge: {
      async listIssues() {
        return [
          { state: 'open', number: 1859, labels: ['ss:requirement', 'ss:go'], title: 'Pending', body: 'skip' },
          { state: 'open', number: 1860, labels: ['ss:requirement', 'ss:go'], title: 'Throwing pending', body: 'skip' },
        ];
      },
      async createIssue() {
        pendingCreates += 1;
      },
      async removeLabels() {
        throw new Error('removeLabels should not run');
      },
    },
    harness: {
      async run() {
        throw new Error('pending issues should not run');
      },
    },
    worktree: tmpdir(),
    inbox: {
      hasPending(issue) {
        if (issue === 1860) throw new Error('hasPending failed');
        return issue === 1859;
      },
    },
  });
  assert.equal(pendingFiled, 0);
  assert.equal(pendingCreates, 0);

  const outcomes = [null, undefined, 'bad', { result: null }, { result: 'nope' }];
  const hostileOutcome = {};
  Object.defineProperty(hostileOutcome, 'result', {
    enumerable: true,
    get() {
      throw new Error('result getter');
    },
  });
  outcomes.push(hostileOutcome);
  const statusBomb = { retryable: false, tokens: null };
  const statusResult = {};
  Object.defineProperty(statusResult, 'status', {
    enumerable: true,
    get() {
      throw new Error('status getter');
    },
  });
  statusResult.evidence = [evidenceFor('Should not file')];
  statusBomb.result = statusResult;
  outcomes.push(statusBomb);
  let outcomeCalls = 0;
  const guarded = await splitOpenRequirements({
    config,
    forge: {
      async listIssues() {
        return outcomes.map((_, index) => ({
          state: 'open',
          number: 1900 + index,
          labels: ['ss:requirement', 'ss:go'],
          title: `Outcome ${index}`,
          body: 'guard me',
        }));
      },
      async createIssue() {
        throw new Error('createIssue should not run for malformed outcome');
      },
      async removeLabels() {
        throw new Error('removeLabels should not run for malformed outcome');
      },
    },
    harness: {
      async run() {
        const next = outcomes[outcomeCalls];
        outcomeCalls += 1;
        return next;
      },
    },
    worktree: tmpdir(),
  });
  assert.equal(guarded, 0);
  assert.equal(outcomeCalls, outcomes.length);

  const inheritedStatus = await withInherited({ status: 'ok' }, () => splitOpenRequirements({
    config,
    forge: {
      async listIssues() {
        return [{
          state: 'open',
          number: 1910,
          labels: ['ss:requirement', 'ss:go'],
          title: 'Inherited status',
          body: 'do not file',
        }];
      },
      async createIssue() {
        throw new Error('inherited status must not file');
      },
      async removeLabels() {
        throw new Error('inherited status must not remove labels');
      },
    },
    harness: {
      async run() {
        return {
          result: {
            evidence: [evidenceFor('Inherited status child')],
          },
          retryable: false,
          tokens: null,
        };
      },
    },
    worktree: tmpdir(),
  }));
  assert.equal(inheritedStatus, 0);
});
