import test from 'node:test';
import assert from 'node:assert/strict';
import {
  commentsRecordOperatorExamPass,
  extractDependenciesSection,
  parseDependencyIssues,
  parseUnpassedOperatorOrExamPrerequisites,
} from '../../runtime/supervisor-control/dependencies.ts';

const NON_STRINGS = [
  null,
  undefined,
  42,
  0,
  true,
  false,
  {},
  [],
  Symbol('body'),
  Object.create(null),
];

function hostileSelfIssue() {
  return {
    valueOf() {
      throw new TypeError('selfIssue valueOf');
    },
    toString() {
      throw new TypeError('selfIssue toString');
    },
  };
}

test('extractDependenciesSection reads heading and inline Dependencies sections', () => {
  assert.equal(extractDependenciesSection(), '');
  assert.equal(extractDependenciesSection(''), '');
  assert.equal(extractDependenciesSection('no dependency section'), '');
  assert.equal(
    extractDependenciesSection('# Dependencies\n- #12\n- operator-run\n\n## Notes\nignore #99\n**Dependencies**: #3'),
    '- #12\n- operator-run',
  );
  assert.equal(
    extractDependenciesSection('### Dependencies (local)\r\nBlocked by #8\r\n\r\n# Plan\r\nnope'),
    'Blocked by #8',
  );
  assert.equal(extractDependenciesSection('note\n  Dependencies: #9 and #10\n'), '#9 and #10');
  assert.equal(extractDependenciesSection('__Dependencies__: #7'), '#7');
  assert.equal(extractDependenciesSection('**Dependencies**: #34, #56'), '#34, #56');
});

test('extractDependenciesSection returns empty for malformed non-string bodies', () => {
  for (const body of NON_STRINGS) {
    assert.equal(extractDependenciesSection(body), '');
  }
});

test('parseDependencyIssues collects Depends on and Blocked by refs, section refs, and excludes self', () => {
  const body = [
    'See file#11 and https://example.test/issues/10 before starting.',
    '- [ ] Depends on #12, #13',
    '**Blocked by:** #14 and #12',
    '## Dependencies',
    '- #15, #0, and #13',
    '',
    '## Notes',
    'Depends on #16',
  ].join('\n');
  assert.deepEqual(parseDependencyIssues(body, 12), [13, 14, 16, 15]);
  assert.deepEqual(parseDependencyIssues('**Dependencies**: #34, #56, #34', 56), [34]);
  assert.deepEqual(parseDependencyIssues('Depends on #7'), [7]);
});

test('parseDependencyIssues ignores unsafe issue numbers and malformed bodies or selfIssue values', () => {
  const maxSafe = Number.MAX_SAFE_INTEGER;
  const overSafe = '9'.repeat(40);
  const body = [
    `Depends on #1, #0, #${overSafe}, #${maxSafe + 1}, #${maxSafe}, #-2`,
    '## Dependencies',
    `- #2 and #${overSafe}`,
  ].join('\n');
  assert.deepEqual(parseDependencyIssues(body, maxSafe), [1, 2]);
  assert.deepEqual(parseDependencyIssues(body, 1), [maxSafe, 2]);

  for (const badBody of NON_STRINGS) {
    assert.deepEqual(parseDependencyIssues(badBody, 1), []);
    assert.deepEqual(parseDependencyIssues(badBody, Symbol('self')), []);
  }
  for (const badSelf of [null, undefined, '12', 12.5, Number.NaN, Number.POSITIVE_INFINITY, 0, -3, Symbol('12'), Object.create(null), hostileSelfIssue(), {}, []]) {
    assert.deepEqual(parseDependencyIssues('Depends on #12 and #4', badSelf), [12, 4]);
  }
  assert.deepEqual(parseDependencyIssues('Depends on #12', 12), []);
});

test('parseUnpassedOperatorOrExamPrerequisites keeps unpassed lines and drops passed ones', () => {
  const body = [
    '## Dependencies',
    '- operator-run must complete',
    '- [x] exam already done',
    '- exam passed',
    '- exam has not passed',
    '',
    '## Notes',
    '- [ ] requires operator-run before promote',
    'Blocked by exam review',
    'This mentions exam but is narrative only',
    '- [ ] unrelated checkbox',
    'Operator-run: passed',
  ].join('\n');
  assert.deepEqual(parseUnpassedOperatorOrExamPrerequisites(body), [
    '- operator-run must complete',
    '- exam has not passed',
    '- [ ] requires operator-run before promote',
    'Blocked by exam review',
  ]);
  assert.deepEqual(
    parseUnpassedOperatorOrExamPrerequisites("- [ ] Operator exam won't pass\n- [x] Operator exam passed"),
    ["- [ ] Operator exam won't pass"],
  );
});

test('parseUnpassedOperatorOrExamPrerequisites returns empty for malformed bodies', () => {
  for (const body of NON_STRINGS) {
    assert.deepEqual(parseUnpassedOperatorOrExamPrerequisites(body), []);
  }
  assert.deepEqual(parseUnpassedOperatorOrExamPrerequisites(''), []);
  assert.deepEqual(parseUnpassedOperatorOrExamPrerequisites('Depends on #4'), []);
});

test('commentsRecordOperatorExamPass detects genuine operator-run or exam passes', () => {
  assert.equal(commentsRecordOperatorExamPass([{ body: 'Operator exam passed' }]), true);
  assert.equal(commentsRecordOperatorExamPass([{ body: 'exam: pass' }]), true);
  assert.equal(commentsRecordOperatorExamPass([{ body: 'Exam (passed)' }]), true);
  assert.equal(commentsRecordOperatorExamPass([{ body: '- [x] operator-run verified' }]), true);
  assert.equal(commentsRecordOperatorExamPass([{ body: 'note\r\nstatus: passed for the operator-run' }]), true);
  assert.equal(commentsRecordOperatorExamPass([
    { body: 'Exam failed' },
    { body: 'unrelated passed' },
    { body: 'Operator exam passed' },
  ]), true);
  for (const body of [
    'Operator exam has not yet passed',
    "Operator exam hasn't passed",
    "Operator exam haven't passed",
    "Operator exam didn't pass",
    'Operator exam did not pass',
    'Operator exam cannot pass',
    "Operator exam won't pass",
    'Operator exam will not pass',
    'Exam failed',
    'Operator exam unpassed',
    'unrelated passed',
    '- [x] checkbox without the keyword',
  ]) {
    assert.equal(commentsRecordOperatorExamPass([{ body }]), false, body);
  }
});

test('commentsRecordOperatorExamPass rejects non-arrays and malformed comment entries', () => {
  for (const comments of [null, undefined, 'Operator exam passed', 123, {}, true, Symbol('comments'), Object.create(null)]) {
    assert.equal(commentsRecordOperatorExamPass(comments), false);
  }
  const nullProto = Object.create(null);
  const throwing = {};
  Object.defineProperty(throwing, 'body', {
    get() {
      throw new TypeError('comment body');
    },
  });
  assert.equal(commentsRecordOperatorExamPass([
    null,
    undefined,
    'not an object',
    42,
    Symbol('entry'),
    nullProto,
    throwing,
    {},
    { body: null },
    { body: 123 },
    { body: Symbol('passed') },
    { body: Object.create(null) },
    { body: ['Operator exam passed'] },
  ]), false);
  const passedOnNullProto = Object.create(null);
  passedOnNullProto.body = 'Operator exam passed';
  assert.equal(commentsRecordOperatorExamPass([throwing, passedOnNullProto]), true);
  assert.equal(commentsRecordOperatorExamPass([
    null,
    { body: 123 },
    { body: 'Operator exam passed' },
  ]), true);
});
