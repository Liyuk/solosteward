import test from 'node:test';
import assert from 'node:assert/strict';
import {
  commentsRecordOperatorExamPass,
  extractDependenciesSection,
  parseDependencyIssues,
  parseUnpassedOperatorOrExamPrerequisites,
} from '../../runtime/supervisor-control/dependencies.ts';

test('extractDependenciesSection handles non-string body inputs safely', () => {
  for (const bad of [null, undefined, 42, {}, [], true]) {
    assert.equal(extractDependenciesSection(bad), '');
  }
  assert.equal(
    extractDependenciesSection('## Dependencies\n- #12\n\n## Notes\nignore'),
    '- #12',
  );
  assert.equal(
    extractDependenciesSection('**Dependencies**: #34, #56'),
    '#34, #56',
  );
});

test('parseDependencyIssues handles non-string body inputs safely', () => {
  for (const bad of [null, undefined, 42, {}, [], false]) {
    assert.deepEqual(parseDependencyIssues(bad), []);
  }
});

test('parseDependencyIssues ignores non-safe-integer #N refs and selfIssue', () => {
  const maxSafe = Number.MAX_SAFE_INTEGER;
  const overSafe = '999999999999999999999';
  const body = [
    `Depends on #12, #0, #${overSafe}, #${maxSafe + 1}, #${maxSafe}, #99`,
    '## Dependencies',
    `- #34 and #${overSafe}`,
  ].join('\n');
  assert.deepEqual(parseDependencyIssues(body, 99), [12, maxSafe, 34]);
});

test('parseUnpassedOperatorOrExamPrerequisites handles non-string body inputs safely', () => {
  for (const bad of [null, undefined, 42, {}, [], true]) {
    assert.deepEqual(parseUnpassedOperatorOrExamPrerequisites(bad), []);
  }
});

test('parseUnpassedOperatorOrExamPrerequisites rejects negated pass phrases', () => {
  const lines = [
    '- [ ] Operator-run exam has not yet passed',
    "- [ ] Operator exam hasn't passed",
    "- [ ] Operator exam haven't passed",
    "- [ ] Operator exam didn't pass",
    '- [ ] Operator exam did not pass',
    '- [ ] Operator exam cannot pass',
    "- [ ] Operator exam won't pass",
    '- [x] Operator exam passed',
    'Operator-run: passed',
  ];
  const body = `## Dependencies\n${lines.join('\n')}`;
  assert.deepEqual(parseUnpassedOperatorOrExamPrerequisites(body), lines.slice(0, 7));
});

test('commentsRecordOperatorExamPass rejects negated pass phrases and accepts genuine passes', () => {
  const negatedPhrases = [
    'Operator exam has not yet passed',
    "Operator exam hasn't passed",
    "Operator exam haven't passed",
    "Operator exam didn't pass",
    'Operator exam did not pass',
    'Operator exam cannot pass',
    "Operator exam won't pass",
    'Operator-run exam not yet passed',
    'Exam failed',
    'Operator exam unpassed',
  ];
  for (const body of negatedPhrases) {
    assert.equal(commentsRecordOperatorExamPass([{ body }]), false, `should reject: ${body}`);
  }
  assert.equal(commentsRecordOperatorExamPass([{ body: 'Operator exam passed' }]), true);
  assert.equal(commentsRecordOperatorExamPass([{ body: 'exam: pass' }]), true);
  assert.equal(commentsRecordOperatorExamPass([{ body: 'Exam (passed)' }]), true);
  assert.equal(commentsRecordOperatorExamPass([{ body: '- [x] operator-run verified' }]), true);
  assert.equal(commentsRecordOperatorExamPass([{ body: 'unrelated passed' }]), false);
});

test('commentsRecordOperatorExamPass handles non-array comments and malformed entries', () => {
  for (const bad of [null, undefined, 'exam passed', 123, {}]) {
    assert.equal(commentsRecordOperatorExamPass(bad), false);
  }
  assert.equal(
    commentsRecordOperatorExamPass([
      null,
      undefined,
      'not an object',
      42,
      {},
      { body: null },
      { body: 123 },
      { body: ['Operator exam passed'] },
    ]),
    false,
  );
  assert.equal(
    commentsRecordOperatorExamPass([
      null,
      { body: 123 },
      { body: 'Operator exam passed' },
    ]),
    true,
  );
});
