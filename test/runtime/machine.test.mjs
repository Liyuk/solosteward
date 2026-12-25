import test from 'node:test';
import assert from 'node:assert/strict';
import {
  ASK_CATEGORIES, DECISIONS, IllegalTransitionError, decide, classifyPause, validPause, resumeFromPause, pickQueue,
} from '../../runtime/machine.ts';

const ready = { decision: 'done', pr: 42, ciGreen: true, reviewAccepted: true };

test('closed ask list and decision set are exactly the policy values (no merge category)', () => {
  assert.deepEqual([...ASK_CATEGORIES], ['scope', 'credentials', 'destructive', 'direction', 'production']);
  assert.deepEqual([...DECISIONS], ['continue', 'wait', 'ask', 'done', 'stop']);
  assert.equal(ASK_CATEGORIES.includes('merge'), false);
});

test('done is accepted only with PR, green CI and accepted review', () => {
  assert.deepEqual(decide(ready), { decision: 'done', pr: 42, ciGreen: true, reviewAccepted: true });
  for (const missing of [{ pr: null }, { ciGreen: false }, { reviewAccepted: false }]) {
    assert.throws(() => decide({ ...ready, ...missing }), IllegalTransitionError);
  }
});

test('ask accepts only categories on the closed list, and rejects merge', () => {
  assert.equal(decide({ decision: 'ask', category: 'scope', question: 'widen?' }).category, 'scope');
  for (const category of ['merge', 'deploy', '']) {
    assert.throws(() => decide({ decision: 'ask', category, question: 'q' }), (e) => e instanceof IllegalTransitionError && e.code === 'ILLEGAL_ASK_CATEGORY');
  }
});

test('wait needs an event binding and an unblock/retry timestamp', () => {
  const at = '2026-11-15T00:00:00Z';
  assert.deepEqual(decide({ decision: 'wait', event: 'ci:done', unblockAt: at }), { decision: 'wait', event: 'ci:done', unblockAt: at });
  assert.throws(() => decide({ decision: 'wait', unblockAt: at }), IllegalTransitionError);
  assert.throws(() => decide({ decision: 'wait', event: 'ci:done' }), IllegalTransitionError);
  assert.throws(() => decide({ decision: 'wait', event: 'ci:done', unblockAt: 'soon' }), IllegalTransitionError);
});

test('stop needs a budget or policy reason; continue is always accepted; unknown decisions are rejected', () => {
  assert.deepEqual(decide({ decision: 'stop', reason: 'budget' }), { decision: 'stop', reason: 'budget' });
  assert.throws(() => decide({ decision: 'stop', reason: 'bored' }), IllegalTransitionError);
  assert.deepEqual(decide({ decision: 'continue' }), { decision: 'continue' });
  assert.throws(() => decide({ decision: 'merge' }), IllegalTransitionError);
  assert.throws(() => decide(null), TypeError);
});

test('production is detected by label, body pattern, or diff path; otherwise continue', () => {
  assert.deepEqual(classifyPause({ labels: ['deploy'], body: '', diffPaths: [] }).category, 'production');
  assert.deepEqual(classifyPause({ labels: ['live'], body: '', diffPaths: [] }).decision, 'ask');
  assert.equal(classifyPause({ labels: ['bug'], body: 'deploy the thing', diffPaths: [] }).decision, 'continue');
  assert.equal(classifyPause({ labels: [], body: 'Rotate prod key', diffPaths: [] }, { bodyPatterns: ['\\bprod\\b'] }).category, 'production');
  assert.equal(classifyPause({ labels: [], body: 'Rotate prod key', diffPaths: [] }).decision, 'continue');
  assert.equal(classifyPause({ labels: [], body: '', diffPaths: ['live/app.yaml'] }, { diffPrefixes: ['live/'] }).decision, 'ask');
  assert.equal(classifyPause({ labels: [], body: '', diffPaths: ['src/a.mjs'] }, { diffPrefixes: ['live/'] }).decision, 'continue');
});

test('configured production labels replace the defaults', () => {
  const cfg = { productionLabels: ['prod-only'] };
  assert.equal(classifyPause({ labels: ['deploy'], body: '', diffPaths: [] }, cfg).decision, 'continue');
  assert.equal(classifyPause({ labels: ['prod-only'], body: '', diffPaths: [] }, cfg).decision, 'ask');
});

test('a pause with complete provenance matching the issue updatedAt is kept', () => {
  const pause = { runnerId: 'r1', runId: 'run-9', at: '2026-11-14T10:00:00Z', issueUpdatedAt: '2026-11-14T09:59:00Z', decision: 'ask' };
  const issue = { updatedAt: '2026-11-14T09:59:00Z' };
  assert.equal(validPause(pause, issue), pause);
  assert.equal(resumeFromPause(pause, issue), pause);
});

test('a stale pause (issue updated since) is void and the issue is re-queued to continue', () => {
  const pause = { runnerId: 'r1', runId: 'run-9', at: '2026-11-14T10:00:00Z', issueUpdatedAt: '2026-11-14T09:59:00Z', decision: 'ask' };
  const issue = { updatedAt: '2026-11-14T11:00:00Z' };
  assert.equal(validPause(pause, issue), null);
  assert.deepEqual(resumeFromPause(pause, issue), { decision: 'continue' });
});

test('a pause missing any provenance field is void', () => {
  const full = { runnerId: 'r1', runId: 'run-9', at: '2026-11-14T10:00:00Z', issueUpdatedAt: 'U', decision: 'blocked' };
  const issue = { updatedAt: 'U' };
  for (const field of ['runnerId', 'runId', 'at', 'issueUpdatedAt']) {
    const pause = { ...full, [field]: undefined };
    assert.equal(validPause(pause, issue), null, field);
    assert.deepEqual(resumeFromPause(pause, issue), { decision: 'continue' }, field);
  }
});

test('pickQueue never returns rt:proposed items, with or without rt:approved', () => {
  const issues = [
    { id: 1, labels: ['rt:proposed'] },
    { id: 2, labels: ['rt:proposed', 'rt:approved'] },
    { id: 3, labels: ['rt:approved'] },
    { id: 4, labels: [] },
  ];
  assert.deepEqual(pickQueue(issues).map((i) => i.id), [3, 4]);
});

test('the machine exposes no merge action', async () => {
  const mod = await import('../../runtime/machine.ts');
  assert.equal(Object.keys(mod).some((k) => /merge/i.test(k)), false);
});

test('decide rejects array inputs with TypeError', () => {
  assert.throws(() => decide([]), TypeError);
  assert.throws(() => decide([{ decision: 'continue' }]), TypeError);
});

test('decide rejects whitespace-only wait event and trims unblockAt', () => {
  const at = '2026-11-15T00:00:00Z';
  for (const event of ['', '   ', '\t\n']) {
    assert.throws(
      () => decide({ decision: 'wait', event, unblockAt: at }),
      (e) => e instanceof IllegalTransitionError && e.code === 'WAIT_NO_EVENT',
    );
  }
  assert.deepEqual(
    decide({ decision: 'wait', event: 'ci:done', unblockAt: `  ${at}  ` }),
    { decision: 'wait', event: 'ci:done', unblockAt: at },
  );
  assert.throws(
    () => decide({ decision: 'wait', event: 'ci:done', unblockAt: '   ' }),
    (e) => e instanceof IllegalTransitionError && e.code === 'WAIT_NO_UNBLOCK',
  );
});

test('decide rejects whitespace-only string pr and non-positive or non-finite numeric pr', () => {
  for (const pr of ['', '   ', '\t', 0, -1, -42, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
    assert.throws(
      () => decide({ ...ready, pr }),
      (e) => e instanceof IllegalTransitionError && e.code === 'DONE_NOT_READY',
    );
  }
  assert.deepEqual(
    decide({ ...ready, pr: 'https://github.com/org/repo/pull/42' }),
    { decision: 'done', pr: 'https://github.com/org/repo/pull/42', ciGreen: true, reviewAccepted: true },
  );
});

test('classifyPause ignores blank entries, skips invalid regexes, and normalizes paths', () => {
  assert.equal(
    classifyPause({ labels: ['', '   ', 'bug'], body: 'normal change', diffPaths: ['src/index.ts'] }, {
      productionLabels: ['', '   ', 'deploy'],
      bodyPatterns: ['', '   ', '[invalid-regex', 'prod-only'],
      diffPrefixes: ['', '   ', './', 'infra/'],
    }).decision,
    'continue',
  );

  // Invalid regex is skipped while a subsequent valid regex still matches
  assert.equal(
    classifyPause({ labels: [], body: 'touching prod cluster', diffPaths: [] }, {
      bodyPatterns: ['[unclosed', '\\bprod\\b'],
    }).rule,
    'body:\\bprod\\b',
  );

  // Normalizes backslashes and leading ./ in both diffPaths and diffPrefixes
  assert.deepEqual(
    classifyPause({ labels: [], body: '', diffPaths: ['.\\live\\app.yaml'] }, {
      diffPrefixes: ['live/'],
    }),
    { decision: 'ask', category: 'production', rule: 'path:.\\live\\app.yaml' },
  );
  assert.deepEqual(
    classifyPause({ labels: [], body: '', diffPaths: ['././live/app.yaml'] }, {
      diffPrefixes: ['.\\live\\'],
    }),
    { decision: 'ask', category: 'production', rule: 'path:././live/app.yaml' },
  );
});

test('validPause rejects non-plain objects and non-string or whitespace-only provenance fields', () => {
  const full = { runnerId: 'r1', runId: 'run-9', at: '2026-11-14T10:00:00Z', issueUpdatedAt: 'U', decision: 'ask' };
  const issue = { updatedAt: 'U' };
  for (const nonPlain of [null, undefined, 'pause', 42, true, [], new Date(), new Map()]) {
    assert.equal(validPause(nonPlain, issue), null);
    assert.deepEqual(resumeFromPause(nonPlain, issue), { decision: 'continue' });
  }
  for (const field of ['runnerId', 'runId', 'at', 'issueUpdatedAt']) {
    for (const bad of ['', '   ', '\n', 123, true, {}, []]) {
      const pause = { ...full, [field]: bad };
      assert.equal(validPause(pause, issue), null, `${field}=${String(bad)}`);
      assert.deepEqual(resumeFromPause(pause, issue), { decision: 'continue' }, `${field}=${String(bad)}`);
    }
  }
});

test('pickQueue safely handles missing/non-array labels and filters rt:proposed and ss:proposed (trimmed)', () => {
  const issues = [
    { id: 1, labels: ['rt:proposed'] },
    { id: 2, labels: [' ss:proposed '] },
    { id: 3, labels: ['  rt:proposed\t', 'rt:approved'] },
    { id: 4, labels: ['ss:proposed', 'rt:approved'] },
    { id: 5, labels: ['rt:approved'] },
    { id: 6 },
    { id: 7, labels: 'rt:proposed' },
    { id: 8, labels: null },
    { id: 9, labels: [null, 42, 'bug'] },
  ];
  assert.deepEqual(pickQueue(issues).map((i) => i.id), [5, 6, 7, 8, 9]);
});

test('decide rejects non-integer, unsafe, and non-number/non-string pr values', () => {
  for (const pr of [1.5, 0.1, Number.MAX_SAFE_INTEGER + 2, true, false, {}, [], 42n, Symbol('pr'), () => 1]) {
    assert.throws(
      () => decide({ ...ready, pr }),
      (e) => e instanceof IllegalTransitionError && e.code === 'DONE_NOT_READY',
      `pr=${typeof pr === 'symbol' ? pr.toString() : String(pr)}`,
    );
  }
  assert.deepEqual(decide({ ...ready, pr: 1 }), { decision: 'done', pr: 1, ciGreen: true, reviewAccepted: true });
  assert.deepEqual(
    decide({ ...ready, pr: Number.MAX_SAFE_INTEGER }),
    { decision: 'done', pr: Number.MAX_SAFE_INTEGER, ciGreen: true, reviewAccepted: true },
  );
  assert.deepEqual(
    decide({ ...ready, pr: '  https://github.com/org/repo/pull/7  ' }),
    { decision: 'done', pr: '  https://github.com/org/repo/pull/7  ', ciGreen: true, reviewAccepted: true },
  );
});

test('classifyPause tolerates null, non-object, and non-array inputs without throwing or coercing', () => {
  const production = { decision: 'ask', category: 'production', rule: 'label:deploy' };
  for (const input of [null, undefined, 1, 'deploy', true, false]) {
    assert.deepEqual(classifyPause(input), { decision: 'continue' });
    assert.deepEqual(classifyPause(input, null), { decision: 'continue' });
    assert.deepEqual(classifyPause({ labels: ['deploy'] }, input), production);
  }
  for (const config of [null, undefined, 1, 'deploy', true, false]) {
    assert.deepEqual(classifyPause({ labels: ['deploy'] }, config), production);
  }

  assert.equal(classifyPause({ labels: 'deploy', body: 1, diffPaths: 'live/app.yaml' }).decision, 'continue');
  assert.equal(
    classifyPause({ labels: [1, null, {}, 'deploy'], body: null, diffPaths: [1, null] }).rule,
    'label:deploy',
  );
  assert.equal(
    classifyPause({ labels: [null, 42], body: 123, diffPaths: ['live/app.yaml'] }, {
      productionLabels: 'deploy',
      bodyPatterns: '123',
      diffPrefixes: 'live/',
    }).decision,
    'continue',
  );
  assert.equal(
    classifyPause({ labels: ['bug'], body: null, diffPaths: [] }, { bodyPatterns: ['null'] }).decision,
    'continue',
  );
  assert.equal(
    classifyPause({ labels: ['bug'], body: true, diffPaths: [] }, { bodyPatterns: ['true'] }).decision,
    'continue',
  );
  assert.equal(
    classifyPause({ labels: ['deploy'] }, { productionLabels: null }).decision,
    'continue',
  );
  assert.equal(
    classifyPause({ labels: ['deploy'] }, { productionLabels: undefined }).rule,
    'label:deploy',
  );
  assert.equal(
    classifyPause({ labels: [], body: 'touching prod', diffPaths: 'live/app.yaml' }, {
      bodyPatterns: ['\\bprod\\b'],
      diffPrefixes: null,
    }).rule,
    'body:\\bprod\\b',
  );
});

test('pickQueue returns [] for non-arrays and skips null, primitive, and array entries', () => {
  for (const issues of [null, undefined, {}, 'issues', 1, true, { length: 1, 0: { id: 1 } }]) {
    assert.deepEqual(pickQueue(issues), []);
  }
  const kept = { id: 2, labels: ['bug'] };
  const proposed = { id: 3, labels: ['rt:proposed'] };
  assert.deepEqual(
    pickQueue([null, undefined, 1, 'issue', true, 9n, Symbol('issue'), [], ['rt:approved'], kept, proposed]).map((i) => i.id),
    [2],
  );
});

const sym = Symbol('decision');
const nil = Object.create(null);

function illegal(code) {
  return (err) => {
    assert.ok(err instanceof IllegalTransitionError, err);
    assert.equal(err instanceof TypeError, false);
    assert.equal(err.code, code);
    assert.doesNotMatch(err.message, /Cannot convert a Symbol|Cannot convert object to primitive|Cannot read properties of null|Cannot read properties of undefined/);
    return true;
  };
}

test('decide rejects non-plain objects and accepts null-prototype decision records', () => {
  class DecisionBox {
    constructor() {
      this.decision = 'continue';
    }
  }
  const inherited = Object.create({ decision: 'continue' });
  for (const input of [
    undefined, 0, 1, 'continue', true, false, sym, 1n,
    new Date(), new Map(), new Set(), new DecisionBox(), inherited,
    new String('continue'), new Number(1), () => ({ decision: 'continue' }),
  ]) {
    assert.throws(() => decide(input), TypeError);
  }

  const cont = Object.assign(Object.create(null), { decision: 'continue' });
  assert.deepEqual(decide(cont), { decision: 'continue' });
  const asked = Object.assign(Object.create(null), { decision: 'ask', category: 'scope', question: 'widen?' });
  assert.deepEqual(decide(asked), { decision: 'ask', category: 'scope', question: 'widen?' });
  const stopped = Object.assign(Object.create(null), { decision: 'stop', reason: 'policy' });
  assert.deepEqual(decide(stopped), { decision: 'stop', reason: 'policy' });
  const at = '2026-11-15T00:00:00Z';
  const waiting = Object.assign(Object.create(null), { decision: 'wait', event: 'ci:done', unblockAt: `  ${at}  ` });
  assert.deepEqual(decide(waiting), { decision: 'wait', event: 'ci:done', unblockAt: at });
  const done = Object.assign(Object.create(null), ready);
  assert.deepEqual(decide(done), { decision: 'done', pr: 42, ciGreen: true, reviewAccepted: true });
});

test('decide formats Symbol and null-prototype unknown decisions without TypeError', () => {
  assert.throws(() => decide({ decision: sym }), illegal('UNKNOWN_DECISION'));
  assert.throws(() => decide({ decision: Symbol('merge') }), (err) => {
    assert.equal(illegal('UNKNOWN_DECISION')(err), true);
    assert.match(err.message, /Symbol\(merge\)/);
    return true;
  });
  assert.throws(() => decide({ decision: nil }), (err) => {
    assert.equal(illegal('UNKNOWN_DECISION')(err), true);
    assert.match(err.message, /\[object Object\]/);
    return true;
  });
  const hostile = {
    toString() { throw new TypeError('Cannot convert object to primitive value'); },
    valueOf() { throw new TypeError('Cannot convert object to primitive value'); },
  };
  assert.throws(() => decide({ decision: hostile }), illegal('UNKNOWN_DECISION'));
  assert.throws(
    () => decide(Object.assign(Object.create(null), { decision: nil })),
    illegal('UNKNOWN_DECISION'),
  );
});

test('decide rejects non-string category, reason, and unblockAt with policy codes', () => {
  const at = '2026-11-15T00:00:00Z';
  for (const category of [1, null, undefined, true, sym, nil, ['scope'], { toString() { return 'scope'; } }, new String('scope')]) {
    assert.throws(() => decide({ decision: 'ask', category, question: 'q' }), illegal('ILLEGAL_ASK_CATEGORY'));
  }
  for (const reason of [1, null, undefined, true, sym, nil, ['budget'], { toString() { return 'budget'; } }, ' budget ', '']) {
    assert.throws(() => decide({ decision: 'stop', reason }), illegal('ILLEGAL_STOP_REASON'));
  }
  for (const unblockAt of [1, Date.parse(at), null, undefined, true, sym, nil, new Date(at), '', '   ', 'soon', { toString() { return at; } }]) {
    assert.throws(
      () => decide({ decision: 'wait', event: 'ci:done', unblockAt }),
      illegal('WAIT_NO_UNBLOCK'),
    );
  }
});

test('classifyPause accepts null-prototype records and ignores arrays, symbols, and invalid regexes', () => {
  const production = { decision: 'ask', category: 'production', rule: 'label:deploy' };
  for (const input of [[], ['deploy'], sym, 1n, () => {}, new Date(), new Map()]) {
    assert.deepEqual(classifyPause(input), { decision: 'continue' });
    assert.deepEqual(classifyPause({ labels: ['deploy'] }, input), production);
  }

  const nullInput = Object.assign(Object.create(null), { labels: ['deploy'], body: sym, diffPaths: 'live/app.yaml' });
  assert.deepEqual(classifyPause(nullInput, Object.create(null)), production);

  const nullConfig = Object.assign(Object.create(null), {
    productionLabels: ['custom'],
    bodyPatterns: [sym, '', '[unclosed', '\\bprod\\b'],
    diffPrefixes: ['', '   ', './', sym],
  });
  assert.equal(classifyPause(Object.assign(Object.create(null), { labels: ['deploy'], body: '', diffPaths: [] }), nullConfig).decision, 'continue');
  assert.equal(
    classifyPause(Object.assign(Object.create(null), { labels: [], body: 'touching prod', diffPaths: ['src/a.ts'] }), nullConfig).rule,
    'body:\\bprod\\b',
  );
  assert.equal(
    classifyPause({ labels: [sym, null, 'custom'], body: sym, diffPaths: [sym, null, ''] }, nullConfig).rule,
    'label:custom',
  );
  assert.equal(
    classifyPause({ labels: [], body: 'plain', diffPaths: ['anywhere.yaml'] }, { diffPrefixes: [''] }).decision,
    'continue',
  );
  assert.equal(
    classifyPause({ labels: [], body: Symbol('prod'), diffPaths: [] }, { bodyPatterns: ['Symbol', '('] }).decision,
    'continue',
  );
});

test('validPause and resumeFromPause reject non-plain issues and accept null-prototype records', () => {
  const pause = { runnerId: 'r1', runId: 'run-9', at: '2026-11-14T10:00:00Z', issueUpdatedAt: 'U', decision: 'ask' };
  const arrayIssue = [];
  arrayIssue.updatedAt = 'U';
  const dated = new Date();
  dated.updatedAt = 'U';
  class IssueBox { updatedAt = 'U'; }
  for (const issue of [null, undefined, 'U', 1, true, sym, 1n, arrayIssue, dated, new IssueBox(), new Map(), () => {}]) {
    assert.equal(validPause(pause, issue), null);
    assert.deepEqual(resumeFromPause(pause, issue), { decision: 'continue' });
  }
  assert.equal(validPause(sym, { updatedAt: 'U' }), null);
  assert.deepEqual(resumeFromPause(nil, { updatedAt: 'U' }), { decision: 'continue' });

  const nullPause = Object.assign(Object.create(null), {
    runnerId: 'r1', runId: 'run-9', at: '2026-11-14T10:00:00Z', issueUpdatedAt: 'U', decision: 'ask',
  });
  const nullIssue = Object.assign(Object.create(null), { updatedAt: 'U' });
  assert.equal(validPause(nullPause, nullIssue), nullPause);
  assert.equal(resumeFromPause(nullPause, nullIssue), nullPause);
  assert.equal(validPause(nullPause, Object.assign(Object.create(null), { updatedAt: 'other' })), null);
  assert.deepEqual(resumeFromPause(pause, Object.assign(Object.create(null), {})), { decision: 'continue' });
});

test('pickQueue ignores non-arrays, non-objects, symbols, and non-array labels without substring matches', () => {
  for (const issues of [sym, 1n, () => {}, Object.create(null), new Map(), new Date()]) {
    assert.deepEqual(pickQueue(issues), []);
  }
  const fn = () => {};
  fn.id = 9;
  fn.labels = ['bug'];
  const nullIssue = Object.assign(Object.create(null), { id: 1, labels: ['bug'] });
  const proposedNull = Object.assign(Object.create(null), { id: 2, labels: [' rt:proposed '] });
  const substring = { id: 3, labels: 'xxrt:proposedyy' };
  const stringObject = { id: 4, labels: new String('rt:proposed') };
  const includesObj = { id: 5, labels: { includes: () => true, 0: 'rt:proposed', length: 1 } };
  const symLabels = { id: 6, labels: sym };
  const symbolInList = { id: 7, labels: [sym, 'bug'] };
  const proposedWithSymbol = { id: 8, labels: [sym, 'ss:proposed'] };
  assert.deepEqual(
    pickQueue([fn, null, sym, nullIssue, proposedNull, substring, stringObject, includesObj, symLabels, symbolInList, proposedWithSymbol]).map((i) => i.id),
    [1, 3, 4, 5, 6, 7],
  );
});
