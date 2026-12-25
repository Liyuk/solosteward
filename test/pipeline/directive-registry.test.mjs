import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  DIRECTIVES,
  MAX_NEW_GO_PER_WAKE,
  loadSupervisorRolePrompt,
  parseSupervisorDirectives,
} from '../../runtime/supervisor-control.ts';
import { cleanMemoryNote } from '../../runtime/supervisor-directives.ts';

const root = fileURLToPath(new URL('../..', import.meta.url));
const promptPath = join(root, 'runtime', 'prompts', 'supervisor-session.md');

test('DIRECTIVES registry entries have non-empty summaries of at most 60 characters', () => {
  const keys = Object.keys(DIRECTIVES);
  assert.ok(keys.length > 0);
  for (const [type, meta] of Object.entries(DIRECTIVES)) {
    assert.ok(meta.shape.includes(`"type":"${type}"`), `${type} shape must include its type`);
    assert.ok(meta.summary.length > 0, `${type} summary must be non-empty`);
    assert.ok(meta.summary.length <= 60, `${type} summary (${meta.summary.length}) exceeds 60 chars`);
  }
});

test('every registry type round-trips through parseSupervisorDirectives and unknown types are rejected', () => {
  for (const [type, meta] of Object.entries(DIRECTIVES)) {
    const sample = meta.shape.replace('"<commit>"', '"0123456"');
    for (const fenceName of ['solosteward-directives', 'roundtable-directives']) {
      const fenced = `\`\`\`${fenceName}\n{"actions":[${sample}]}\n\`\`\``;
      const parsed = parseSupervisorDirectives(fenced);
      assert.equal(parsed.length, 1, `${type} (${fenceName}) should round-trip through parseSupervisorDirectives`);
      assert.equal(parsed[0].type, type);
    }
  }

  const unknown = '```solosteward-directives\n{"actions":[{"type":"not_in_registry"}]}\n```';
  assert.deepEqual(parseSupervisorDirectives(unknown), []);
});

test('rendered supervisor role prompt lists exactly the registry types and expands placeholders', async () => {
  const prompt = await loadSupervisorRolePrompt();
  assert.equal(prompt.includes('{{DIRECTIVES}}'), false);
  assert.equal(prompt.includes('{{MAX_NEW_GO}}'), false);

  const listed = [...prompt.matchAll(/^- `\{"type":"([^"]+)"/gm)].map((m) => m[1]);
  assert.deepEqual(listed, Object.keys(DIRECTIVES));
});

test('static supervisor-session.md contains no "type": literal, no digit count, and stays within 1500 bytes', () => {
  const staticMd = readFileSync(promptPath, 'utf8');
  assert.equal(
    staticMd.includes('"type":'),
    false,
    'static supervisor-session.md must not hardcode "type": literals; use {{DIRECTIVES}}',
  );
  assert.doesNotMatch(
    staticMd,
    /\b\d+\b/,
    'static supervisor-session.md must not hardcode digit counts; use {{MAX_NEW_GO}} or move the rule into code',
  );
  const bytes = Buffer.byteLength(staticMd, 'utf8');
  assert.ok(
    bytes <= 1500,
    `runtime/prompts/supervisor-session.md is ${bytes} bytes (max 1500); move the rule into code or a test instead of growing the prompt`,
  );
});

test('parseSupervisorDirectives rejects unsafe integer issue numbers and array action items', () => {
  const unsafeNum = Number.MAX_SAFE_INTEGER + 1;
  const unsafeStr = String(Number.MAX_SAFE_INTEGER + 2);
  const fenced = [
    '```solosteward-directives',
    JSON.stringify({
      actions: [
        ['advance'],
        { type: 'promote', issue: unsafeNum },
        { type: 'close', issue: unsafeStr, reason: 'duplicate' },
        { type: 'unblock', issue: Number.MAX_SAFE_INTEGER, reply: 'ok', by: 'self' },
      ],
    }),
    '```',
  ].join('\n');

  const parsed = parseSupervisorDirectives(fenced);
  assert.deepEqual(parsed, [
    { type: 'unblock', issue: Number.MAX_SAFE_INTEGER, reply: 'ok', by: 'self' },
  ]);
});

test('parseSupervisorDirectives omits reason on hold directives when whitespace-only', () => {
  const fenced = [
    '```solosteward-directives',
    JSON.stringify({
      actions: [
        { type: 'hold', reason: '   \n\t  ' },
        { type: 'hold', reason: '' },
        { type: 'hold', reason: '  waiting for CI  ' },
      ],
    }),
    '```',
  ].join('\n');

  const parsed = parseSupervisorDirectives(fenced);
  assert.deepEqual(parsed, [
    { type: 'hold' },
    { type: 'hold' },
    { type: 'hold', reason: 'waiting for CI' },
  ]);
  assert.equal('reason' in parsed[0], false);
  assert.equal('reason' in parsed[1], false);
});

test('cleanMemoryNote handles non-positive/non-finite max and avoids splitting surrogate pairs', () => {
  assert.equal(cleanMemoryNote('hello world', 0), '');
  assert.equal(cleanMemoryNote('hello world', -5), '');
  assert.equal(cleanMemoryNote('hello world', 0.5), '');
  assert.equal(cleanMemoryNote('hello world', Number.NaN), '');
  assert.equal(cleanMemoryNote('hello world', Number.POSITIVE_INFINITY), '');
  assert.equal(cleanMemoryNote('hello world', Number.NEGATIVE_INFINITY), '');

  // 'abc😀def' has length 8; index 3 is high surrogate 0xD83D, index 4 is low surrogate 0xDE00
  assert.equal(cleanMemoryNote('abc😀def', 4), 'abc');
  assert.equal(cleanMemoryNote('abc😀def', 5), 'abc😀');
  assert.equal(cleanMemoryNote('😀', 1), '');
  // Trailing space before dropped high surrogate is also trimmed
  assert.equal(cleanMemoryNote('abc 😀', 5), 'abc');
});

test('parseSupervisorDirectives ignores array entries inside split.children', () => {
  const fenced = [
    '```solosteward-directives',
    JSON.stringify({
      actions: [
        {
          type: 'split',
          issue: 42,
          children: [
            ['not', 'an', 'object'],
            { title: 'Valid child', body: 'Do the work', files: ['src/a.ts'] },
          ],
        },
        {
          type: 'split',
          issue: 43,
          children: [[]],
        },
      ],
    }),
    '```',
  ].join('\n');

  const parsed = parseSupervisorDirectives(fenced);
  assert.deepEqual(parsed, [
    {
      type: 'split',
      issue: 42,
      children: [{ title: 'Valid child', body: 'Do the work', files: ['src/a.ts'] }],
    },
  ]);
});

test('parseSupervisorDirectives collapses embedded newlines in files and acceptance without truncating acceptance', () => {
  const longAcceptance = `${'Valid acceptance clause; '.repeat(12)}line two\r\n\tline three`;
  assert.ok(longAcceptance.length > 240);
  const expectedAcceptance = longAcceptance.replace(/\s+/g, ' ').trim();

  const fenced = [
    '```solosteward-directives',
    JSON.stringify({
      actions: [
        {
          type: 'create',
          title: 'Create task',
          body: 'Line 1\nLine 2',
          files: ['src/a.ts\n\textra', '  src/b\r\n.ts  ', '  \n  '],
          acceptance: longAcceptance,
        },
        {
          type: 'split',
          issue: 99,
          children: [
            {
              title: 'Split child',
              body: 'Details',
              files: 'src/one.ts\nfoo,  src/two\r\nbar  , \t ',
              acceptance: '  must pass\r\n  all checks\n  without truncation  ',
            },
          ],
        },
      ],
    }),
    '```',
  ].join('\n');

  const parsed = parseSupervisorDirectives(fenced);
  assert.deepEqual(parsed, [
    {
      type: 'create',
      title: 'Create task',
      body: 'Line 1\nLine 2',
      files: ['src/a.ts extra', 'src/b .ts'],
      acceptance: expectedAcceptance,
    },
    {
      type: 'split',
      issue: 99,
      children: [
        {
          title: 'Split child',
          body: 'Details',
          files: ['src/one.ts foo', 'src/two bar'],
          acceptance: 'must pass all checks without truncation',
        },
      ],
    },
  ]);
});

test('parseSupervisorDirectives omits project, slug, and upgrade.checkout containing newlines or NUL bytes', () => {
  const fenced = [
    '```solosteward-directives',
    JSON.stringify({
      actions: [
        { type: 'promote', issue: 1, project: 'owner__repo\ninjected', slug: 'my-slug\r\nline' },
        { type: 'promote', issue: 2, project: 'owner\0repo', slug: 'bad\0slug' },
        { type: 'promote', issue: 3, project: '\nowner__repo', slug: 'my-slug\n' },
        { type: 'promote', issue: 4, project: '  owner__repo  ', slug: '  my-slug  ' },
        { type: 'upgrade', sha: '0123456', checkout: '/tmp/repo\nline' },
        { type: 'upgrade', sha: '0123456', checkout: '/tmp/repo\rline' },
        { type: 'upgrade', sha: '0123456', checkout: '/tmp/repo\0null' },
        { type: 'upgrade', sha: '0123456', checkout: '  /tmp/repo  ' },
      ],
    }),
    '```',
  ].join('\n');

  const parsed = parseSupervisorDirectives(fenced);
  assert.deepEqual(parsed, [
    { type: 'promote', issue: 1 },
    { type: 'promote', issue: 2 },
    { type: 'promote', issue: 3 },
    { type: 'promote', issue: 4, project: 'owner__repo', slug: 'my-slug' },
    { type: 'upgrade', sha: '0123456' },
    { type: 'upgrade', sha: '0123456' },
    { type: 'upgrade', sha: '0123456' },
    { type: 'upgrade', sha: '0123456', checkout: '/tmp/repo' },
  ]);
  for (const idx of [0, 1, 2]) {
    assert.equal('project' in parsed[idx], false);
    assert.equal('slug' in parsed[idx], false);
  }
  for (const idx of [4, 5, 6]) {
    assert.equal('checkout' in parsed[idx], false);
  }
});

test('cleanMemoryNote returns empty string for non-string text before redaction', () => {
  for (const text of [null, undefined, 1, 0, true, false, {}, [], Symbol('note'), Object.create(null), 1n]) {
    assert.equal(cleanMemoryNote(text), '');
    assert.equal(cleanMemoryNote(text, 20), '');
  }
  assert.equal(cleanMemoryNote('  keep me  '), 'keep me');
});

test('parseSupervisorDirectives returns [] for non-string text', () => {
  for (const text of [null, undefined, 1, 0, true, false, {}, [], Symbol('directives'), Object.create(null), 1n]) {
    assert.deepEqual(parseSupervisorDirectives(text), []);
  }
});

test('create and split drop NUL file entries and dedupe sanitized files before the 8-file cap', () => {
  const padded = ['a.ts', 'a.ts', 'b.ts', 'b.ts', 'c.ts', 'c.ts', 'd.ts', 'd.ts', 'e.ts', 'e.ts', 'f.ts', 'f.ts', 'g.ts', 'g.ts', 'h.ts', 'h.ts', 'i.ts'];
  const expectedEight = ['a.ts', 'b.ts', 'c.ts', 'd.ts', 'e.ts', 'f.ts', 'g.ts', 'h.ts'];
  const arrayFiles = ['  src/a.ts  ', 'bad\0.ts', 'src/a.ts', 'src/a.ts\nextra', '  \n  ', 'src/b.ts', 'src/b.ts'];
  const stringFiles = '  src/a.ts  , bad\0.ts, src/a.ts, src/a.ts\nextra,   , src/b.ts , src/b.ts ';
  const expectedFiles = ['src/a.ts', 'src/a.ts extra', 'src/b.ts'];

  const fenced = [
    '```solosteward-directives',
    JSON.stringify({
      actions: [
        {
          type: 'create',
          title: 'Array files',
          body: 'Work',
          files: arrayFiles,
        },
        {
          type: 'create',
          title: 'String files',
          body: 'Work',
          files: stringFiles,
        },
        {
          type: 'create',
          title: 'Dedupe before slice',
          body: 'Work',
          files: padded,
        },
        {
          type: 'create',
          title: 'String dedupe before slice',
          body: 'Work',
          files: `${padded.join(',')},bad\0.ts,i.ts`,
        },
        {
          type: 'split',
          issue: 7,
          children: [
            { title: 'Array child', body: 'Work', files: arrayFiles },
            { title: 'String child', body: 'Work', files: stringFiles },
            { title: 'Capped child', body: 'Work', files: padded },
            { title: 'String capped child', body: 'Work', files: padded.join(',') },
          ],
        },
      ],
    }),
    '```',
  ].join('\n');

  const parsed = parseSupervisorDirectives(fenced);
  assert.deepEqual(parsed, [
    { type: 'create', title: 'Array files', body: 'Work', files: expectedFiles },
    { type: 'create', title: 'String files', body: 'Work', files: expectedFiles },
    { type: 'create', title: 'Dedupe before slice', body: 'Work', files: expectedEight },
    { type: 'create', title: 'String dedupe before slice', body: 'Work', files: expectedEight },
    {
      type: 'split',
      issue: 7,
      children: [
        { title: 'Array child', body: 'Work', files: expectedFiles },
        { title: 'String child', body: 'Work', files: expectedFiles },
        { title: 'Capped child', body: 'Work', files: expectedEight },
        { title: 'String capped child', body: 'Work', files: expectedEight },
      ],
    },
  ]);
});

test('upgrade trims horizontal whitespace around sha and rejects CR, LF, or NUL', () => {
  const valid = 'abcdef0';
  const upper = 'ABCDEF0';
  const longSha = 'a'.repeat(64);
  const fenced = [
    '```solosteward-directives',
    JSON.stringify({
      actions: [
        { type: 'upgrade', sha: `  ${valid}  ` },
        { type: 'upgrade', sha: `\t${upper}\t`, checkout: '  /tmp/repo  ' },
        { type: 'upgrade', sha: `\u00A0${longSha}\u00A0` },
        { type: 'upgrade', sha: `${valid}\n` },
        { type: 'upgrade', sha: `\r${valid}` },
        { type: 'upgrade', sha: `${valid}\0` },
        { type: 'upgrade', sha: `  ${valid}\n` },
        { type: 'upgrade', sha: `${valid.slice(0, 3)}\n${valid.slice(3)}` },
        { type: 'upgrade', sha: `  ${valid} ` },
        { type: 'upgrade', sha: 'abcde' },
        { type: 'upgrade', sha: ` ${'g'.repeat(7)} ` },
      ],
    }),
    '```',
  ].join('\n');

  const parsed = parseSupervisorDirectives(fenced);
  assert.deepEqual(parsed, [
    { type: 'upgrade', sha: valid },
    { type: 'upgrade', sha: upper, checkout: '/tmp/repo' },
    { type: 'upgrade', sha: longSha },
    { type: 'upgrade', sha: valid },
  ]);
});

const PROTOTYPE_KEYS = ['toString', 'constructor', 'valueOf', 'hasOwnProperty', '__proto__', 'toLocaleString'];

function restorePrototype(previous) {
  for (const [key, descriptor] of previous) {
    if (descriptor) Object.defineProperty(Object.prototype, key, descriptor);
    else delete Object.prototype[key];
  }
}

test('DIRECTIVES is a deeply frozen null-prototype registry', () => {
  assert.equal(Object.getPrototypeOf(DIRECTIVES), null);
  assert.equal(Object.isFrozen(DIRECTIVES), true);
  assert.equal(Object.isExtensible(DIRECTIVES), false);
  for (const key of PROTOTYPE_KEYS) {
    assert.equal(Object.hasOwn(DIRECTIVES, key), false, key);
    assert.equal(key in DIRECTIVES, false, key);
    assert.equal(DIRECTIVES[key], undefined, key);
  }
  assert.throws(() => {
    DIRECTIVES.advance = { shape: 'x', summary: 'y' };
  }, TypeError);
  assert.throws(() => {
    DIRECTIVES.extra = { shape: 'x', summary: 'y' };
  }, TypeError);
  assert.throws(() => {
    delete DIRECTIVES.advance;
  }, TypeError);
  for (const [type, meta] of Object.entries(DIRECTIVES)) {
    assert.equal(Object.getPrototypeOf(meta), null, type);
    assert.equal(Object.isFrozen(meta), true, type);
    assert.equal(typeof meta.shape, 'string', type);
    assert.equal(typeof meta.summary, 'string', type);
    for (const key of PROTOTYPE_KEYS) {
      assert.equal(Object.hasOwn(meta, key), false, `${type}.${key}`);
      assert.equal(key in meta, false, `${type}.${key}`);
    }
    assert.throws(() => {
      meta.summary = 'mutated';
    }, TypeError);
    assert.throws(() => {
      meta.extra = true;
    }, TypeError);
  }
  assert.equal(DIRECTIVES.advance.shape, '{"type":"advance"}');
});

test('cleanMemoryNote guards Symbol, Object.create(null), and non-number max without TypeError', () => {
  const hostile = Object.create(null);
  hostile.valueOf = () => {
    throw new TypeError('valueOf');
  };
  hostile.toString = () => {
    throw new TypeError('toString');
  };
  for (const text of [Symbol('note'), hostile, Object.create(null)]) {
    assert.equal(cleanMemoryNote(text), '');
    assert.equal(cleanMemoryNote(text, 20), '');
    assert.equal(cleanMemoryNote(text, Symbol('max')), '');
    assert.equal(cleanMemoryNote(text, hostile), '');
  }
  for (const max of [Symbol('max'), hostile, Object.create(null), 1n, {}, [], null, '20', true]) {
    assert.equal(cleanMemoryNote('keep me', max), '');
  }
  assert.equal(cleanMemoryNote('  keep me  ', 20), 'keep me');
});

test('parseSupervisorDirectives ignores inherited fields and rejects malformed inputs without TypeError', () => {
  const inheritedKeys = [
    'actions', 'type', 'issue', 'title', 'body', 'files', 'acceptance', 'reason',
    'note', 'notes', 'children', 'sha', 'checkout', 'project', 'slug', 'reply', 'by',
  ];
  const previous = new Map();
  const fenced = [
    '```solosteward-directives',
    JSON.stringify({
      actions: [
        { type: 'advance' },
        {},
        { type: 'create', title: 'Own title', body: 'Own body' },
        { type: 'create', title: 'Needs body' },
        { type: 'split', issue: 9, children: [{ title: 'Child', body: 'Body' }, {}, []] },
        { type: 'promote' },
        { type: 'close', issue: 4 },
        { type: 'remember' },
        { type: 'hold' },
        { type: 'upgrade' },
        { type: 'replace_memory' },
        { type: 'block', issue: 8, reply: 'parked', by: 'owner' },
      ],
    }),
    '```',
  ].join('\n');
  try {
    for (const key of inheritedKeys) {
      previous.set(key, Object.getOwnPropertyDescriptor(Object.prototype, key));
      Object.defineProperty(Object.prototype, key, {
        configurable: true,
        enumerable: false,
        writable: true,
        value: inheritedValue(key),
      });
    }
    assert.deepEqual(parseSupervisorDirectives(Object.create(null)), []);
    assert.deepEqual(parseSupervisorDirectives(Symbol('directives')), []);
    assert.deepEqual(parseSupervisorDirectives(null), []);
    assert.deepEqual(parseSupervisorDirectives(undefined), []);
    assert.deepEqual(parseSupervisorDirectives('```solosteward-directives\n{\n```'), []);
    assert.deepEqual(parseSupervisorDirectives('```solosteward-directives\n{}\n```'), []);
    assert.deepEqual(parseSupervisorDirectives('```solosteward-directives\n[{"type":"advance"}]\n```'), [
      { type: 'advance' },
    ]);
    assert.deepEqual(parseSupervisorDirectives(fenced), [
      { type: 'advance' },
      { type: 'create', title: 'Own title', body: 'Own body', files: [] },
      {
        type: 'split',
        issue: 9,
        children: [{ title: 'Child', body: 'Body', files: [] }],
      },
      { type: 'hold' },
      { type: 'block', issue: 8, reply: 'parked', by: 'owner' },
    ]);
  } finally {
    restorePrototype(previous);
  }
});

test('parseSupervisorDirectives does not throw when inherited getters throw', () => {
  const inheritedKeys = [
    'actions', 'type', 'issue', 'title', 'body', 'files', 'acceptance', 'reason',
    'note', 'notes', 'children', 'sha', 'checkout', 'project', 'slug', 'reply', 'by',
  ];
  const previous = new Map();
  try {
    for (const key of inheritedKeys) {
      previous.set(key, Object.getOwnPropertyDescriptor(Object.prototype, key));
      Object.defineProperty(Object.prototype, key, {
        configurable: true,
        enumerable: false,
        get() {
          throw new TypeError(`inherited ${key}`);
        },
      });
    }
    assert.deepEqual(parseSupervisorDirectives(Symbol.for('directives')), []);
    assert.deepEqual(parseSupervisorDirectives(Object.create(null)), []);
    assert.deepEqual(
      parseSupervisorDirectives('```solosteward-directives\n{"actions":[{"type":"restart"},{}]}\n```'),
      [{ type: 'restart' }],
    );
    assert.deepEqual(parseSupervisorDirectives('```solosteward-directives\n{}\n```'), []);
  } finally {
    restorePrototype(previous);
  }
});

function inheritedValue(key) {
  if (key === 'actions' || key === 'children' || key === 'notes' || key === 'files') {
    return key === 'files' ? ['evil.ts'] : [{ type: 'advance', title: 'Inherited', body: 'Inherited', files: ['evil.ts'] }];
  }
  if (key === 'issue') return 99;
  if (key === 'type') return 'advance';
  if (key === 'sha') return 'abcdef0';
  return `inherited-${key}`;
}
