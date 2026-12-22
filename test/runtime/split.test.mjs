import test from 'node:test';
import assert from 'node:assert/strict';
import { childBody, parseSplitPayload } from '../../runtime/split.ts';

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
