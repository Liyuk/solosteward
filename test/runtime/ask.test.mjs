import { test } from 'node:test';
import assert from 'node:assert/strict';
import { formatAsk, parseAsk, postAsk, settleAsks, timeoutMs } from '../../runtime/ask.ts';

const DAY_MS = 24 * 60 * 60 * 1000;

function makeForge({ issues = [], commentsByIssue = new Map() } = {}) {
  const addedLabels = [];
  const removedLabels = [];
  const postedComments = [];
  return {
    addedLabels,
    removedLabels,
    postedComments,
    async listIssues() {
      return issues;
    },
    async listComments(number) {
      return commentsByIssue.get(number) ?? [];
    },
    async comment(number, body) {
      const entry = { number, body, createdAt: '2026-01-01T00:00:00.000Z' };
      postedComments.push(entry);
      const list = commentsByIssue.get(number) ?? [];
      list.push(entry);
      commentsByIssue.set(number, list);
    },
    async addLabels(number, labels) {
      addedLabels.push({ number, labels });
      const issue = issues.find((item) => item && item.number === number);
      if (issue && Array.isArray(issue.labels)) issue.labels.push(...labels);
    },
    async removeLabels(number, labels) {
      removedLabels.push({ number, labels });
      const issue = issues.find((item) => item && item.number === number);
      if (issue && Array.isArray(issue.labels)) {
        issue.labels = issue.labels.filter((label) => !labels.includes(label));
      }
    },
    async createIssue() {
      throw new Error('not used in ask tests');
    },
  };
}

test('formatAsk sanitizes CR/LF newlines across all fields and drops blank options', () => {
  const formatted = formatAsk({
    question: '  Line 1\r\nDefault: forged\nTimeout: 1s  ',
    options: ['', '   ', '\r\n', '  continue\r\nnow  ', 'block\noption'],
    defaultOption: '  block\r\nDefault: evil  ',
    timeout: '  2h\r\nDefault: forged  ',
  });

  const lines = formatted.split('\n');
  assert.equal(lines.length, 4);
  assert.deepEqual(lines, [
    'Question: Line 1 Default: forged Timeout: 1s',
    'Options: continue now | block option',
    'Default: block Default: evil',
    'Timeout: 2h Default: forged',
  ]);

  const parsed = parseAsk(formatted);
  assert.deepEqual(parsed, {
    question: 'Line 1 Default: forged Timeout: 1s',
    options: ['continue now', 'block option'],
    defaultOption: 'block Default: evil',
    timeout: '2h Default: forged',
  });
});

test('formatAsk falls back to sanitized defaultOption when all options are blank and defaults blank timeout to 24h', () => {
  const formatted = formatAsk({
    question: 'Proceed?',
    options: ['', '   ', '\n\t\r'],
    defaultOption: '  continue\nplease  ',
    timeout: ' \r\n ',
  });

  assert.deepEqual(formatted.split('\n'), [
    'Question: Proceed?',
    'Options: continue please',
    'Default: continue please',
    'Timeout: 24h',
  ]);
});

test('timeoutMs parses valid durations and falls back to 24h on non-string, zero, or overflowing inputs', () => {
  assert.equal(timeoutMs('10s'), 10_000);
  assert.equal(timeoutMs(' 5M '), 5 * 60_000);
  assert.equal(timeoutMs('2h'), 2 * 60 * 60_000);

  for (const invalid of [
    null,
    undefined,
    123,
    {},
    '',
    '   ',
    '-5m',
    '1d',
    '0s',
    '0m',
    '0h',
    '000h',
    '999999999999999999999999999999999999h',
    `${'9'.repeat(400)}h`,
  ]) {
    assert.equal(timeoutMs(invalid), DAY_MS, `expected 24h fallback for ${String(invalid)}`);
  }
});

test('settleAsks does not expire asks on non-finite now and still settles valid owner replies', async () => {
  const askBody = formatAsk({
    question: 'Proceed?',
    options: ['continue', 'block'],
    defaultOption: 'block',
    timeout: '1h',
  });

  for (const badNow of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
    const issue = { number: 1, title: 'Ask', body: '', labels: ['ss:ask', 'ss:go'], state: 'open' };
    const commentsByIssue = new Map([
      [1, [{ number: 1, body: askBody, createdAt: '2020-01-01T00:00:00.000Z' }]],
    ]);
    const forge = makeForge({ issues: [issue], commentsByIssue });

    assert.equal(await settleAsks(forge, badNow), 0);
    assert.equal(issue.labels.includes('ss:ask'), true);
    assert.equal(issue.labels.includes('ss:blocked'), false);
    assert.equal(forge.postedComments.length, 0);
  }

  const replyIssue = { number: 2, title: 'Ask reply', body: '', labels: ['ss:ask'], state: 'open' };
  const replyComments = new Map([
    [
      2,
      [
        { number: 2, body: askBody, createdAt: '2020-01-01T00:00:00.000Z' },
        { number: 2, body: '  continue  ', createdAt: '2020-01-01T00:05:00.000Z' },
      ],
    ],
  ]);
  const replyForge = makeForge({ issues: [replyIssue], commentsByIssue: replyComments });
  assert.equal(await settleAsks(replyForge, Number.NaN), 1);
  assert.equal(replyIssue.labels.includes('ss:ask'), false);
  assert.equal(replyForge.postedComments.length, 0);
});

test('settleAsks ignores whitespace-only comments and leading-whitespace system comments', async () => {
  const askBody = formatAsk({
    question: 'Proceed?',
    options: ['continue', 'block'],
    defaultOption: 'continue',
    timeout: '1h',
  });

  const issue = { number: 10, title: 'System comments', body: '', labels: ['ss:ask'], state: 'open' };
  const commentsByIssue = new Map([
    [
      10,
      [
        { number: 10, body: askBody, createdAt: '2026-01-01T00:00:00.000Z' },
        { number: 10, body: '', createdAt: '2026-01-01T00:05:00.000Z' },
        { number: 10, body: '   \n\t  ', createdAt: '2026-01-01T00:10:00.000Z' },
        { number: 10, body: '  Question: nested', createdAt: '2026-01-01T00:15:00.000Z' },
        { number: 10, body: '\nResolved: default\ncontinue', createdAt: '2026-01-01T00:20:00.000Z' },
        { number: 10, body: '  <!-- ss:note -->\nignore', createdAt: '2026-01-01T00:25:00.000Z' },
        { number: 10, body: '\t<!-- rt:note -->\nignore', createdAt: '2026-01-01T00:30:00.000Z' },
      ],
    ],
  ]);
  const forge = makeForge({ issues: [issue], commentsByIssue });

  // Before timeout: none of the whitespace/system comments count as owner replies.
  assert.equal(await settleAsks(forge, Date.parse('2026-01-01T00:45:00.000Z')), 0);
  assert.equal(issue.labels.includes('ss:ask'), true);

  // After timeout: expires to defaultOption.
  assert.equal(await settleAsks(forge, Date.parse('2026-01-01T01:00:00.000Z')), 1);
  assert.equal(issue.labels.includes('ss:ask'), false);
  assert.equal(forge.postedComments.at(-1)?.body, 'Resolved: default\ncontinue');
});

test('postAsk handles non-finite now() without throwing and forwards finite timestamps', async () => {
  const ask = { question: 'Proceed?', options: ['continue', 'block'], defaultOption: 'block', timeout: '1h' };

  for (const badNow of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, 1e20]) {
    const issue = { number: 21, title: 'Post ask', body: '', labels: [], state: 'open' };
    const forge = makeForge({ issues: [issue] });
    const enqueued = [];
    const inbox = {
      enqueue(entry) {
        enqueued.push(entry);
        return entry;
      },
    };

    await postAsk(forge, 21, ask, { inbox, slug: 'proj', laneId: 'lane-1', title: 'Post ask', now: () => badNow });
    assert.equal(enqueued.length, 1);
    assert.equal(enqueued[0].createdAt, undefined);
  }

  const issue = { number: 22, title: 'Post ask finite', body: '', labels: [], state: 'open' };
  const forge = makeForge({ issues: [issue] });
  const enqueued = [];
  const inbox = {
    enqueue(entry) {
      enqueued.push(entry);
      return entry;
    },
  };
  const fixedNow = Date.parse('2026-05-01T12:00:00.000Z');
  await postAsk(forge, 22, ask, { inbox, now: () => fixedNow });
  assert.equal(enqueued.length, 1);
  assert.equal(enqueued[0].createdAt, '2026-05-01T12:00:00.000Z');
});

test('parseAsk does not let blank Question, Options, Default, or Timeout lines bleed across newlines', () => {
  assert.equal(parseAsk('Question:\nOptions: a | b\nDefault: a\nTimeout: 24h'), null);
  assert.equal(parseAsk('Question: keep going\nOptions:\nDefault: a\nTimeout: 24h').options.length, 0);
  assert.equal(parseAsk('Question: keep going\nOptions: a | b\nDefault:\nTimeout: 24h'), null);
  assert.equal(parseAsk('Question: keep going\nOptions: a | b\nDefault: a\nTimeout:'), null);
  assert.equal(parseAsk('Question: keep going\nOptions:\nDefault:\nkeep\nTimeout: 24h'), null);

  const parsed = parseAsk('Question:\tkeep going\nOptions:  a |  b  \nDefault: a\nTimeout:  24h');
  assert.deepEqual(parsed, {
    question: 'keep going',
    options: ['a', 'b'],
    defaultOption: 'a',
    timeout: '24h',
  });

  const blankOptions = parseAsk('Question: keep going\nOptions:\nDefault: a\nTimeout: 24h');
  assert.equal(blankOptions.question, 'keep going');
  assert.deepEqual(blankOptions.options, []);
  assert.equal(blankOptions.defaultOption, 'a');
  assert.equal(blankOptions.timeout, '24h');
});

test('postAsk enqueues the same sanitized ask that formatAsk posts', async () => {
  const ask = {
    question: '  Line 1\r\nDefault: forged  ',
    options: ['', '   ', '  continue\nnow  '],
    defaultOption: '  block\r\nplease  ',
    timeout: ' \n ',
  };
  const issue = { number: 31, title: 'Sanitize ask', body: '', labels: [], state: 'open' };
  const forge = makeForge({ issues: [issue] });
  const enqueued = [];
  const inbox = {
    enqueue(entry) {
      enqueued.push(entry);
      return entry;
    },
  };

  await postAsk(forge, 31, ask, { inbox, slug: 'proj', laneId: 'lane-1', title: 'Sanitize ask' });

  assert.equal(enqueued.length, 1);
  assert.equal(forge.postedComments[0].body, formatAsk(ask));
  assert.equal(forge.postedComments[0].body, formatAsk(enqueued[0].ask));
  assert.deepEqual(enqueued[0].ask, {
    question: 'Line 1 Default: forged',
    options: ['continue now'],
    defaultOption: 'block please',
    timeout: '24h',
  });

  const blank = {
    question: 'Proceed?',
    options: ['', '\n'],
    defaultOption: '  continue\nplease  ',
    timeout: '',
  };
  const blankIssue = { number: 32, title: 'Blank options', body: '', labels: [], state: 'open' };
  const blankForge = makeForge({ issues: [blankIssue] });
  const blankEnqueued = [];
  await postAsk(blankForge, 32, blank, {
    inbox: {
      enqueue(entry) {
        blankEnqueued.push(entry);
        return entry;
      },
    },
  });
  assert.deepEqual(blankEnqueued[0].ask.options, ['continue please']);
  assert.equal(blankEnqueued[0].ask.timeout, '24h');
  assert.equal(blankForge.postedComments[0].body, formatAsk(blankEnqueued[0].ask));
});

test('settleAsks skips malformed issue and comment rows and ignores non-string createdAt', async () => {
  const askBody = formatAsk({
    question: 'Proceed?',
    options: ['continue', 'block'],
    defaultOption: 'block',
    timeout: '1h',
  });
  const validIssue = { number: 41, title: 'Valid', body: '', labels: ['ss:ask', 'ss:go'], state: 'open' };
  const numericIssue = { number: 42, title: 'Numeric stamp', body: '', labels: ['rt:ask'], state: 'open' };
  const replyIssue = { number: 43, title: 'Reply among junk', body: '', labels: ['ss:ask'], state: 'open' };
  const issues = [
    null,
    1,
    'nope',
    [],
    { state: 'open', labels: ['ss:ask'] },
    { number: Number.NaN, state: 'open', labels: ['ss:ask'] },
    { number: 99, state: 'open' },
    numericIssue,
    replyIssue,
    validIssue,
  ];
  const commentsByIssue = new Map([
    [42, [null, 5, { body: 12 }, { body: askBody, createdAt: 0 }, { body: askBody, createdAt: new Date(0) }]],
    [43, [null, { body: askBody, createdAt: 0 }, { body: '  continue  ', createdAt: 1 }]],
    [41, [{ body: askBody, createdAt: '2020-01-01T00:00:00.000Z' }]],
  ]);
  const forge = makeForge({ issues, commentsByIssue });

  assert.equal(await settleAsks(forge, Date.parse('2026-06-01T00:00:00.000Z')), 2);
  assert.equal(numericIssue.labels.includes('rt:ask'), true);
  assert.equal(replyIssue.labels.includes('ss:ask'), false);
  assert.equal(validIssue.labels.includes('ss:ask'), false);
  assert.equal(validIssue.labels.includes('ss:blocked'), true);
  assert.equal(validIssue.labels.includes('ss:go'), false);
  assert.deepEqual(forge.postedComments.map((entry) => entry.number), [41]);
  assert.equal(forge.postedComments[0].body, 'Resolved: default\nblock');
});

test('formatAsk rejects nullish, primitive, and array inputs with TypeError', () => {
  const samples = [
    null,
    undefined,
    'ask',
    '',
    0,
    1,
    false,
    true,
    Symbol('ask'),
    1n,
    [],
    ['continue', 'block'],
  ];
  for (const ask of samples) {
    assert.throws(
      () => formatAsk(ask),
      (err) => err instanceof TypeError && err.message === 'ask must be a plain object' && !/Cannot read properties/.test(err.message),
      `expected TypeError for ${typeof ask}`,
    );
  }

  const nullProto = Object.assign(Object.create(null), {
    question: 'Proceed?',
    options: ['continue'],
    defaultOption: 'continue',
    timeout: '1h',
  });
  assert.equal(formatAsk(nullProto).split('\n')[0], 'Question: Proceed?');
});

test('postAsk tolerates nullish or non-object options and non-function now or enqueue', async () => {
  const ask = { question: 'Proceed?', options: ['continue', 'block'], defaultOption: 'block', timeout: '1h' };
  const badOptions = [null, undefined, 0, 1, false, true, '', 'opts', Symbol('opts'), 1n];
  for (const options of badOptions) {
    const issue = { number: 51, title: 'Bad options', body: '', labels: [], state: 'open' };
    const forge = makeForge({ issues: [issue] });
    await postAsk(forge, 51, ask, options);
    assert.equal(forge.postedComments.length, 1);
    assert.equal(issue.labels.includes('ss:ask'), true);
  }

  const nonFunctionNow = [null, undefined, 0, 1, 'now', false, {}, [], Symbol('now')];
  for (const now of nonFunctionNow) {
    const issue = { number: 52, title: 'Bad now', body: '', labels: [], state: 'open' };
    const forge = makeForge({ issues: [issue] });
    const enqueued = [];
    await postAsk(forge, 52, ask, {
      now,
      slug: 'proj',
      inbox: {
        enqueue(entry) {
          enqueued.push(entry);
          return entry;
        },
      },
    });
    assert.equal(enqueued.length, 1);
    assert.equal(enqueued[0].createdAt, undefined);
    assert.equal(enqueued[0].slug, 'proj');
    assert.equal(forge.postedComments.length, 1);
  }

  const nonFunctionEnqueue = [null, undefined, 0, 1, 'enqueue', false, {}, [], Symbol('enqueue')];
  for (const enqueue of nonFunctionEnqueue) {
    const issue = { number: 53, title: 'Bad enqueue', body: '', labels: [], state: 'open' };
    const forge = makeForge({ issues: [issue] });
    await postAsk(forge, 53, ask, {
      now: () => Date.parse('2026-05-01T12:00:00.000Z'),
      inbox: { enqueue },
    });
    assert.equal(forge.postedComments.length, 1);
    assert.equal(issue.labels.includes('ss:ask'), true);
  }

  const issue = { number: 54, title: 'Bad inbox', body: '', labels: [], state: 'open' };
  const forge = makeForge({ issues: [issue] });
  const badInboxes = [null, undefined, 0, 1, 'inbox', false, Symbol('inbox')];
  for (const inbox of badInboxes) {
    await postAsk(forge, 54, ask, { inbox, now: () => 1 });
  }
  assert.equal(forge.postedComments.length, badInboxes.length);
  assert.equal(issue.labels.includes('ss:ask'), true);
});

test('settleAsks returns 0 for non-array listIssues and skips non-array listComments', async () => {
  const ask = { question: 'Proceed?', options: ['continue', 'block'], defaultOption: 'block', timeout: '1h' };
  for (const issues of [null, undefined, {}, 'issues', 1, Symbol('issues'), Object.create(null)]) {
    const forge = {
      async listIssues() {
        return issues;
      },
      async listComments() {
        throw new Error('listComments should not run');
      },
      async comment() {
        throw new Error('comment should not run');
      },
      async addLabels() {
        throw new Error('addLabels should not run');
      },
      async removeLabels() {
        throw new Error('removeLabels should not run');
      },
    };
    assert.equal(await settleAsks(forge, Date.parse('2026-06-01T00:00:00.000Z')), 0);
  }

  const issue = { number: 61, title: 'Bad comments', body: '', labels: ['ss:ask'], state: 'open' };
  const forge = makeForge({ issues: [issue] });
  const listed = [null, undefined, {}, 'comments', 2, Symbol('comments'), Object.create(null), { length: 1, 0: { body: formatAsk(ask), createdAt: '2020-01-01T00:00:00.000Z' } }];
  for (const comments of listed) {
    forge.listComments = async () => comments;
    assert.equal(await settleAsks(forge, Date.parse('2026-06-01T00:00:00.000Z')), 0);
  }
  assert.equal(issue.labels.includes('ss:ask'), true);
  assert.equal(forge.postedComments.length, 0);
});

test('settleAsks does not throw when ask createdAt is a Symbol or null-prototype object', async () => {
  const askBody = formatAsk({
    question: 'Proceed?',
    options: ['continue', 'block'],
    defaultOption: 'continue',
    timeout: '1h',
  });
  const symbolIssue = { number: 71, title: 'Symbol stamp', body: '', labels: ['ss:ask'], state: 'open' };
  const nullProtoIssue = { number: 72, title: 'Null proto stamp', body: '', labels: ['rt:ask'], state: 'open' };
  const validIssue = { number: 73, title: 'Valid after junk', body: '', labels: ['ss:ask'], state: 'open' };
  const nullProtoComment = Object.assign(Object.create(null), {
    body: askBody,
    createdAt: Object.create(null),
  });
  const commentsByIssue = new Map([
    [71, [null, Object.create(null), { body: askBody, createdAt: Symbol('createdAt') }]],
    [72, [nullProtoComment, { body: Object.create(null) }]],
    [73, [{ body: askBody, createdAt: '2020-01-01T00:00:00.000Z' }]],
  ]);
  const forge = makeForge({
    issues: [null, symbolIssue, 'nope', nullProtoIssue, validIssue],
    commentsByIssue,
  });

  assert.equal(await settleAsks(forge, Date.parse('2026-06-01T00:00:00.000Z')), 1);
  assert.equal(symbolIssue.labels.includes('ss:ask'), true);
  assert.equal(nullProtoIssue.labels.includes('rt:ask'), true);
  assert.equal(validIssue.labels.includes('ss:ask'), false);
  assert.equal(forge.postedComments.length, 1);
  assert.equal(forge.postedComments[0].number, 73);
});
