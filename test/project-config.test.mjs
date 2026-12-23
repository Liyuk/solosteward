import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

import { createHarness } from '../runtime/harness.ts';
import {
  clampLanes,
  configCandidates,
  DEFAULT_CYCLE_MS,
  DEFAULT_FIX_ROUNDS,
  DEFAULT_LANES,
  DEFAULT_QUOTA_FIVE_HOUR,
  DEFAULT_QUOTA_WEEKLY,
  defaultProjectConfig,
  findConfigPath,
  formatProjectConfig,
  globalConfigFromDocument,
  HARNESS_PRESETS,
  loadProjectConfig,
  MAX_LANES,
  parseConfigDocument,
  projectConfigFromDocument,
  projectConfigFromSettings,
} from '../runtime/project-config.ts';

const repoRoot = fileURLToPath(new URL('..', import.meta.url));

function fakeSpawn(stdout) {
  const calls = [];
  const spawn = (command, args, options = {}) => {
    calls.push({ command, args, options });
    const handle = {
      stdout: { on(event, fn) { if (event === 'data') handle.onOut = fn; } },
      stderr: { on(event, fn) { if (event === 'data') handle.onErr = fn; } },
      on(event, fn) { if (event === 'close') handle.onClose = fn; },
      kill() {},
    };
    queueMicrotask(() => {
      if (stdout) handle.onOut?.(Buffer.from(stdout));
      handle.onClose?.(0, null);
    });
    return handle;
  };
  spawn.calls = calls;
  return spawn;
}

test('harness: claude expands to command preset with claude -p and required placeholders', () => {
  const doc = parseConfigDocument(`
checkCommand: npm test
roles:
  implementer:
    harness: claude
    model: claude-sonnet-4-6
`);
  const config = projectConfigFromDocument(doc);
  assert.equal(config.roles.implementer.harness, 'command');
  assert.equal(config.roles.implementer.model, 'claude-sonnet-4-6');
  assert.equal(config.roles.implementer.command, HARNESS_PRESETS.claude);
  assert.match(config.roles.implementer.command, /claude -p/);
  assert.match(config.roles.implementer.command, /\{model\}/);
  assert.match(config.roles.implementer.command, /\{worktree\}/);
  assert.match(config.roles.implementer.command, /\{promptFile\}/);
  // splitter inherits implementer when omitted
  assert.deepEqual(config.roles.splitter, config.roles.implementer);
});

test('harness: codex expands to command preset with codex exec and required placeholders', () => {
  const doc = parseConfigDocument(`
checkCommand: npm test
roles:
  implementer:
    harness: codex
    model: gpt-5.3-codex
`);
  const config = projectConfigFromDocument(doc);
  assert.equal(config.roles.implementer.harness, 'command');
  assert.equal(config.roles.implementer.model, 'gpt-5.3-codex');
  assert.equal(config.roles.implementer.command, HARNESS_PRESETS.codex);
  assert.match(config.roles.implementer.command, /codex exec/);
  assert.match(config.roles.implementer.command, /\{model\}/);
  assert.match(config.roles.implementer.command, /\{worktree\}/);
  assert.match(config.roles.implementer.command, /\{promptFile\}/);
});

test('harness: pi expands to command preset with pi -p and required placeholders', () => {
  const doc = parseConfigDocument(`
checkCommand: npm test
roles:
  implementer:
    harness: pi
    model: claude-sonnet-4-6
    effort: medium
`);
  const config = projectConfigFromDocument(doc);
  assert.equal(config.roles.implementer.harness, 'command');
  assert.equal(config.roles.implementer.model, 'claude-sonnet-4-6');
  assert.equal(config.roles.implementer.effort, 'medium');
  assert.equal(config.roles.implementer.command, HARNESS_PRESETS.pi);
  assert.match(config.roles.implementer.command, /pi -p/);
  assert.match(config.roles.implementer.command, /--model/);
  assert.match(config.roles.implementer.command, /\{model\}/);
  assert.match(config.roles.implementer.command, /--thinking/);
  assert.match(config.roles.implementer.command, /\{effort\}/);
  assert.match(config.roles.implementer.command, /\{worktree\}/);
  assert.match(config.roles.implementer.command, /@\{promptFile\}/);
  assert.deepEqual(config.roles.splitter, config.roles.implementer);
});

test('explicit command: override is respected for claude, codex, and pi presets', () => {
  const doc = parseConfigDocument(`
checkCommand: npm test
roles:
  implementer:
    harness: claude
    model: claude-sonnet-4-6
    command: claude -p "custom {promptFile}" --model {model}
  reviewer:
    harness: codex
    model: gpt-5.3-codex
    command: codex exec -m {model} -C {worktree} "review {promptFile}"
  fixer:
    harness: pi
    model: claude-sonnet-4-6
    command: pi -p --model {model} "@{promptFile}"
`);
  const config = projectConfigFromDocument(doc);
  assert.equal(config.roles.implementer.harness, 'command');
  assert.equal(
    config.roles.implementer.command,
    'claude -p "custom {promptFile}" --model {model}',
  );
  assert.equal(config.roles.reviewer.harness, 'command');
  assert.equal(
    config.roles.reviewer.command,
    'codex exec -m {model} -C {worktree} "review {promptFile}"',
  );
  assert.equal(config.roles.fixer.harness, 'command');
  assert.equal(
    config.roles.fixer.command,
    'pi -p --model {model} "@{promptFile}"',
  );
});

test('global supervisor config also expands claude, codex, and pi presets', () => {
  const globalClaude = globalConfigFromDocument(parseConfigDocument(`
supervisor:
  harness: claude
  model: claude-sonnet-4-6
`));
  assert.equal(globalClaude.supervisor?.harness, 'command');
  assert.equal(globalClaude.supervisor?.command, HARNESS_PRESETS.claude);

  const globalCodex = globalConfigFromDocument(parseConfigDocument(`
supervisor:
  harness: codex
  model: gpt-5.3-codex
  command: codex exec -m {model} --custom
`));
  assert.equal(globalCodex.supervisor?.harness, 'command');
  assert.equal(globalCodex.supervisor?.command, 'codex exec -m {model} --custom');

  const globalPi = globalConfigFromDocument(parseConfigDocument(`
supervisor:
  harness: pi
  model: claude-sonnet-4-6
  effort: high
`));
  assert.equal(globalPi.supervisor?.harness, 'command');
  assert.equal(globalPi.supervisor?.command, HARNESS_PRESETS.pi);
});

test('expanded claude, codex, and pi role configs resolve to working command adapters', async () => {
  const doc = parseConfigDocument(`
checkCommand: npm test
roles:
  implementer:
    harness: claude
    model: claude-sonnet-4-6
  reviewer:
    harness: codex
    model: gpt-5.3-codex
  fixer:
    harness: pi
    model: claude-sonnet-4-6
    effort: high
`);
  const config = projectConfigFromDocument(doc);
  const roleResult = JSON.stringify({
    runId: 'r1',
    status: 'ok',
    verdict: 'pass',
    head: null,
    artifacts: [],
    evidence: [],
    usage: { input: 1, output: 1, parseOk: true },
  });

  const claudeSpawn = fakeSpawn(JSON.stringify({ type: 'result', result: roleResult }));
  const claudeAdapter = createHarness({ role: config.roles.implementer, spawn: claudeSpawn });
  assert.equal(claudeAdapter.name, 'command');
  const claudeOutcome = await claudeAdapter.run({
    role: 'implementer',
    prompt: 'hello',
    model: config.roles.implementer.model,
    worktree: '/tmp/wt-claude',
    timeoutSec: 60,
    write: true,
  });
  assert.equal(claudeOutcome.result.status, 'ok');
  assert.equal(claudeSpawn.calls.length, 1);
  assert.match(claudeSpawn.calls[0].args.join(' '), /claude -p/);
  assert.match(claudeSpawn.calls[0].args.join(' '), /claude-sonnet-4-6/);
  assert.match(claudeSpawn.calls[0].args.join(' '), /\/tmp\/wt-claude/);

  const codexSpawn = fakeSpawn(roleResult);
  const codexAdapter = createHarness({ role: config.roles.reviewer, spawn: codexSpawn });
  assert.equal(codexAdapter.name, 'command');
  const codexOutcome = await codexAdapter.run({
    role: 'reviewer',
    prompt: 'review this',
    model: config.roles.reviewer.model,
    worktree: '/tmp/wt-codex',
    timeoutSec: 60,
    write: false,
  });
  assert.equal(codexOutcome.result.status, 'ok');
  assert.equal(codexSpawn.calls.length, 1);
  assert.match(codexSpawn.calls[0].args.join(' '), /codex exec/);
  assert.match(codexSpawn.calls[0].args.join(' '), /gpt-5\.3-codex/);
  assert.match(codexSpawn.calls[0].args.join(' '), /\/tmp\/wt-codex/);

  const piSpawn = fakeSpawn(roleResult);
  const piAdapter = createHarness({ role: config.roles.fixer, spawn: piSpawn });
  assert.equal(piAdapter.name, 'command');
  const piOutcome = await piAdapter.run({
    role: 'fixer',
    prompt: 'fix this',
    model: config.roles.fixer.model,
    effort: config.roles.fixer.effort,
    worktree: '/tmp/wt-pi',
    timeoutSec: 60,
    write: true,
  });
  assert.equal(piOutcome.result.status, 'ok');
  assert.equal(piSpawn.calls.length, 1);
  assert.match(piSpawn.calls[0].args.join(' '), /pi -p/);
  assert.match(piSpawn.calls[0].args.join(' '), /claude-sonnet-4-6/);
  assert.match(piSpawn.calls[0].args.join(' '), /--thinking "high"/);
  assert.match(piSpawn.calls[0].args.join(' '), /\/tmp\/wt-pi/);
});

test('docs/examples/solosteward-{claude,codex,pi}.yml parse cleanly without agy', () => {
  for (const [file, presetKey] of [
    ['docs/examples/solosteward-claude.yml', 'claude'],
    ['docs/examples/solosteward-codex.yml', 'codex'],
    ['docs/examples/solosteward-pi.yml', 'pi'],
  ]) {
    const raw = readFileSync(join(repoRoot, file), 'utf8');
    assert.doesNotMatch(raw, /\bagy\b/i, `${file} must not reference agy`);
    assert.doesNotMatch(raw, /gemini-4-/i, `${file} must not reference private model IDs`);
    const parsed = projectConfigFromDocument(parseConfigDocument(raw));
    for (const roleName of ['implementer', 'reviewer', 'fixer', 'splitter']) {
      assert.equal(parsed.roles[roleName].harness, 'command');
      assert.equal(parsed.roles[roleName].command, HARNESS_PRESETS[presetKey]);
      assert.ok(parsed.roles[roleName].model, `${file} ${roleName} should specify a model`);
    }
  }
});

test('loadProjectConfig prefers .solosteward.yml / .solosteward.json and falls back to .roundtable.*', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'solosteward-cfg-'));
  try {
    assert.deepEqual(
      configCandidates(dir).map((p) => p.slice(dir.length + 1)),
      [
        '.solosteward.yml',
        '.solosteward.yaml',
        '.solosteward.json',
        '.roundtable.yml',
        '.roundtable.yaml',
        '.roundtable.json',
      ],
    );

    // Missing config throws
    await assert.rejects(() => loadProjectConfig(dir), /missing \.solosteward\.yml/);

    // Falls back to .roundtable.json when only .roundtable.json exists
    writeFileSync(join(dir, '.roundtable.json'), JSON.stringify({ checkCommand: 'echo rt-json', lanes: 1 }));
    assert.equal(await findConfigPath(dir), join(dir, '.roundtable.json'));
    assert.equal((await loadProjectConfig(dir)).checkCommand, 'echo rt-json');

    // Falls back to .roundtable.yml over .roundtable.json when .solosteward.* is absent
    writeFileSync(join(dir, '.roundtable.yml'), 'checkCommand: echo rt-yml\nlanes: 2\n');
    assert.equal(await findConfigPath(dir), join(dir, '.roundtable.yml'));
    assert.equal((await loadProjectConfig(dir)).checkCommand, 'echo rt-yml');

    // .solosteward.json takes precedence over .roundtable.yml
    writeFileSync(join(dir, '.solosteward.json'), JSON.stringify({ checkCommand: 'echo ss-json', lanes: 3 }));
    assert.equal(await findConfigPath(dir), join(dir, '.solosteward.json'));
    assert.equal((await loadProjectConfig(dir)).checkCommand, 'echo ss-json');

    // .solosteward.yml takes precedence over .solosteward.json and .roundtable.yml
    writeFileSync(join(dir, '.solosteward.yml'), 'checkCommand: echo ss-yml\nlanes: 4\n');
    assert.equal(await findConfigPath(dir), join(dir, '.solosteward.yml'));
    const loaded = await loadProjectConfig(dir);
    assert.equal(loaded.checkCommand, 'echo ss-yml');
    assert.equal(loaded.lanes, 4);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('command harness exposes SOLOSTEWARD_* env vars alongside legacy ROUNDTABLE_* vars', async () => {
  const roleResult = JSON.stringify({
    runId: 'r1',
    status: 'ok',
    verdict: 'pass',
    head: null,
    artifacts: [],
    evidence: [],
    usage: { input: 1, output: 1, parseOk: true },
  });
  const spawn = fakeSpawn(roleResult);
  const adapter = createHarness({
    role: { harness: 'command', model: 'm-test', command: 'echo ok', jsonSchema: true },
    spawn,
  });

  await adapter.run({
    role: 'implementer',
    prompt: 'do work',
    model: 'm-test',
    worktree: '/tmp/wt-env',
    timeoutSec: 30,
    write: true,
  });

  assert.equal(spawn.calls.length, 1);
  const env = spawn.calls[0].options.env;
  assert.equal(env.SOLOSTEWARD_PROMPT, 'do work');
  assert.equal(env.ROUNDTABLE_PROMPT, 'do work');
  assert.equal(env.SOLOSTEWARD_MODEL, 'm-test');
  assert.equal(env.ROUNDTABLE_MODEL, 'm-test');
  assert.equal(env.SOLOSTEWARD_MODE, 'write');
  assert.equal(env.ROUNDTABLE_MODE, 'write');
  assert.ok(env.SOLOSTEWARD_SCHEMA);
  assert.equal(env.SOLOSTEWARD_SCHEMA, env.ROUNDTABLE_SCHEMA);
  assert.equal(env.SOLOSTEWARD_WORKTREE, '/tmp/wt-env');
  assert.equal(env.ROUNDTABLE_WORKTREE, '/tmp/wt-env');
  assert.equal(env.SOLOSTEWARD_ROLE, 'implementer');
  assert.equal(env.ROUNDTABLE_ROLE, 'implementer');
  assert.equal(env.SOLOSTEWARD_SESSION_ID, '');
  assert.equal(env.ROUNDTABLE_SESSION_ID, '');
  assert.equal(env.SOLOSTEWARD_RESUME, '0');
  assert.equal(env.ROUNDTABLE_RESUME, '0');

  await adapter.runSession({
    role: 'supervisor',
    prompt: 'check session',
    model: 'm-sup',
    worktree: '/tmp/wt-sup',
    timeoutSec: 30,
    write: false,
    sessionId: 'sess-123',
    resume: true,
  });

  assert.equal(spawn.calls.length, 2);
  const sessionEnv = spawn.calls[1].options.env;
  assert.equal(sessionEnv.SOLOSTEWARD_MODE, 'plan');
  assert.equal(sessionEnv.ROUNDTABLE_MODE, 'plan');
  assert.equal(sessionEnv.SOLOSTEWARD_SESSION_ID, 'sess-123');
  assert.equal(sessionEnv.ROUNDTABLE_SESSION_ID, 'sess-123');
  assert.equal(sessionEnv.SOLOSTEWARD_RESUME, '1');
  assert.equal(sessionEnv.ROUNDTABLE_RESUME, '1');
});

test('formatProjectConfig -> parseConfigDocument -> projectConfigFromDocument round-trips special strings and empty lists', () => {
  const original = defaultProjectConfig();
  original.checkCommand = 'echo "a # b" && printf \'c # d\' && echo "line1\\nline2\\\\end"';
  original.lanes = 2;
  original.sensitivePaths = [];
  original.requiredChecks = [];
  original.fallbackModel = '"quoted"';
  original.escalationModel = "'single'\\path";
  original.roles.implementer = {
    harness: 'command',
    model: 'm-1',
    command: 'sh -c "echo \\"hi # there\\"\\nprintf \'ok\\\\done\'"',
  };
  original.roles.reviewer = { harness: 'command', model: 'm-2', command: 'echo review #1' };
  original.roles.fixer = { harness: 'command', model: 'm-3', command: 'echo fix' };
  original.roles.splitter = { ...original.roles.implementer };

  const yaml = formatProjectConfig(original);
  const parsedDoc = parseConfigDocument(yaml);
  assert.deepEqual(parsedDoc.sensitivePaths, []);
  assert.deepEqual(parsedDoc.requiredChecks, []);

  const roundTripped = projectConfigFromDocument(parsedDoc);
  assert.equal(roundTripped.checkCommand, original.checkCommand);
  assert.deepEqual(roundTripped.sensitivePaths, []);
  assert.deepEqual(roundTripped.requiredChecks, []);
  assert.equal(roundTripped.fallbackModel, original.fallbackModel);
  assert.equal(roundTripped.escalationModel, original.escalationModel);
  assert.equal(roundTripped.roles.implementer.command, original.roles.implementer.command);
  assert.equal(roundTripped.roles.reviewer.command, original.roles.reviewer.command);
});

test('parseConfigDocument strips inline comments only outside quotes and decodes JSON escapes with slice fallback', () => {
  const doc = parseConfigDocument(`
checkCommand: "echo \\"a # b\\" && echo \\\\" # trailing comment
fallbackModel: 'it''s # kept' # outside single quotes
escalationModel: unquoted # strip this
askTimeout: "invalid \\x escape" # fallback to slice
sensitivePaths: []
requiredChecks:
  - "ci # check" # item comment
`);
  assert.equal(doc.checkCommand, 'echo "a # b" && echo \\');
  assert.equal(doc.fallbackModel, "it's # kept");
  assert.equal(doc.escalationModel, 'unquoted');
  assert.equal(doc.askTimeout, 'invalid \\x escape');
  assert.deepEqual(doc.sensitivePaths, []);
  assert.deepEqual(doc.requiredChecks, ['ci # check']);

  const singleQuoteTokens = parseConfigDocument('fallbackModel: "\nescalationModel: \'\n');
  assert.equal(singleQuoteTokens.fallbackModel, '"');
  assert.equal(singleQuoteTokens.escalationModel, "'");
});

test('parseConfigDocument parses 4-space and 1-space indented YAML blocks without dropping sibling keys', () => {
  const doc4 = parseConfigDocument(`
checkCommand: npm test
requiredChecks:
    - lint
    - test
roles:
    implementer:
        harness: claude
        model: claude-sonnet-4-6
    reviewer:
        harness: codex
        model: gpt-5.3-codex
lanes: 4
`);
  assert.deepEqual(doc4.requiredChecks, ['lint', 'test']);
  assert.equal(doc4.lanes, 4);
  const cfg4 = projectConfigFromDocument(doc4);
  assert.deepEqual(cfg4.requiredChecks, ['lint', 'test']);
  assert.equal(cfg4.lanes, 4);
  assert.equal(cfg4.roles.implementer.harness, 'command');
  assert.equal(cfg4.roles.implementer.model, 'claude-sonnet-4-6');
  assert.equal(cfg4.roles.reviewer.harness, 'command');
  assert.equal(cfg4.roles.reviewer.model, 'gpt-5.3-codex');

  const doc1 = parseConfigDocument(`
roles:
 implementer:
  harness: pi
  model: m-1
emptySection:
pinAfterMerge: true
`);
  assert.deepEqual(doc1.emptySection, {});
  assert.equal(doc1.pinAfterMerge, true);
  const cfg1 = projectConfigFromDocument(doc1);
  assert.equal(cfg1.roles.implementer.harness, 'command');
  assert.equal(cfg1.roles.implementer.model, 'm-1');
  assert.equal(cfg1.pinAfterMerge, true);
});

test('applyHarnessPreset ignores Object.prototype keys via Object.hasOwn()', () => {
  for (const key of ['toString', 'constructor', 'valueOf', 'hasOwnProperty']) {
    const doc = parseConfigDocument(`
checkCommand: npm test
roles:
  implementer:
    harness: ${key}
    model: m-test
`);
    const config = projectConfigFromDocument(doc);
    assert.equal(config.roles.implementer.harness, key);
    assert.equal(config.roles.implementer.command, undefined);

    const globalCfg = globalConfigFromDocument(parseConfigDocument(`
supervisor:
  harness: ${key}
  model: m-sup
`));
    assert.equal(globalCfg.supervisor?.harness, key);
    assert.equal(globalCfg.supervisor?.command, undefined);

    const migrated = projectConfigFromSettings({
      roles: { implementer: { harness: key, model: 'm-test' } },
    });
    assert.equal(migrated.roles.implementer.harness, key);
    assert.equal(migrated.roles.implementer.command, undefined);
  }
});

test('projectConfigFromDocument falls back to defaults for non-finite and out-of-range numeric fields', () => {
  for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, -1]) {
    const cfg = projectConfigFromDocument({
      quotaFiveHourMin: bad,
      quotaWeeklyMin: bad,
      cycleMs: bad,
      maxFixRounds: bad,
    });
    assert.equal(cfg.quotaFiveHourMin, DEFAULT_QUOTA_FIVE_HOUR);
    assert.equal(cfg.quotaWeeklyMin, DEFAULT_QUOTA_WEEKLY);
    assert.equal(cfg.cycleMs, DEFAULT_CYCLE_MS);
    assert.equal(cfg.maxFixRounds, DEFAULT_FIX_ROUNDS);
  }

  const belowMin = projectConfigFromDocument({
    quotaFiveHourMin: -0.5,
    quotaWeeklyMin: -10,
    cycleMs: 999,
    maxFixRounds: 0,
  });
  assert.equal(belowMin.quotaFiveHourMin, DEFAULT_QUOTA_FIVE_HOUR);
  assert.equal(belowMin.quotaWeeklyMin, DEFAULT_QUOTA_WEEKLY);
  assert.equal(belowMin.cycleMs, DEFAULT_CYCLE_MS);
  assert.equal(belowMin.maxFixRounds, DEFAULT_FIX_ROUNDS);

  const atBoundary = projectConfigFromDocument({
    quotaFiveHourMin: 0,
    quotaWeeklyMin: 0,
    cycleMs: 1000,
    maxFixRounds: 1.9,
  });
  assert.equal(atBoundary.quotaFiveHourMin, 0);
  assert.equal(atBoundary.quotaWeeklyMin, 0);
  assert.equal(atBoundary.cycleMs, 1000);
  assert.equal(atBoundary.maxFixRounds, 1);
});

test('projectConfigFromDocument parses and round-trips standard/deep profiles', () => {
  const doc = parseConfigDocument(`
checkCommand: npm test
roles:
  implementer:
    harness: pi
    model: claude-sonnet-4-6
    effort: medium
  reviewer:
    harness: claude
    model: claude-opus-4-6
  fixer:
    harness: pi
    model: claude-sonnet-4-6
profiles:
  standard:
    roles:
      implementer:
        effort: low
  deep:
    model: claude-opus-4-6
    effort: high
    roles:
      implementer:
        harness: claude
        command: custom-swarm --worktree "{worktree}" --prompt "{promptFile}"
`);
  const parsed = projectConfigFromDocument(doc);
  assert.deepEqual(parsed.profiles?.standard?.roles?.implementer, { effort: 'low' });
  assert.equal(parsed.profiles?.deep?.model, 'claude-opus-4-6');
  assert.equal(parsed.profiles?.deep?.effort, 'high');
  assert.deepEqual(parsed.profiles?.deep?.roles?.implementer, {
    harness: 'command',
    command: 'custom-swarm --worktree "{worktree}" --prompt "{promptFile}"',
  });

  const roundTripped = projectConfigFromDocument(parseConfigDocument(formatProjectConfig(parsed)));
  assert.deepEqual(roundTripped.profiles, parsed.profiles);
});

test('yamlQuote round-trips YAML scalar-like and list-like strings without data loss', () => {
  const tricky = ['null', '~', 'true', 'false', '42', '-7', '-', '- foo'];
  for (const value of tricky) {
    const original = defaultProjectConfig();
    original.checkCommand = value;
    original.fallbackModel = value;
    original.escalationModel = value;
    original.sensitivePaths = [value];
    original.requiredChecks = [value];
    original.roles.implementer = { harness: 'command', model: value, command: value };

    const yaml = formatProjectConfig(original);
    const parsedDoc = parseConfigDocument(yaml);
    assert.equal(parsedDoc.checkCommand, value);
    assert.equal(parsedDoc.fallbackModel, value);
    assert.equal(parsedDoc.escalationModel, value);
    assert.deepEqual(parsedDoc.sensitivePaths, [value]);
    assert.deepEqual(parsedDoc.requiredChecks, [value]);

    const roundTripped = projectConfigFromDocument(parsedDoc);
    assert.equal(roundTripped.checkCommand, value);
    assert.equal(roundTripped.fallbackModel, value);
    assert.equal(roundTripped.escalationModel, value);
    assert.deepEqual(roundTripped.sensitivePaths, [value]);
    assert.deepEqual(roundTripped.requiredChecks, [value]);
    assert.equal(roundTripped.roles.implementer.model, value);
    assert.equal(roundTripped.roles.implementer.command, value);
  }
});

test('parseConfigDocument handles __proto__ keys without mutating prototypes', () => {
  const doc = parseConfigDocument(`
__proto__:
  polluted: yes
fallbackChain:
  - __proto__:
      nested: 1
    harness: command
    model: m-1
  - harness: command
    __proto__:
      cont: 2
    model: m-2
checkCommand: npm test
`);
  assert.equal(({}).polluted, undefined);
  assert.equal(Object.prototype.polluted, undefined);
  assert.equal(Object.prototype.nested, undefined);
  assert.equal(Object.prototype.cont, undefined);
  assert.equal(Object.getPrototypeOf(doc), Object.prototype);
  assert.equal(Object.hasOwn(doc, '__proto__'), true);
  assert.deepEqual(Object.getOwnPropertyDescriptor(doc, '__proto__')?.value, { polluted: 'yes' });
  assert.equal(doc.checkCommand, 'npm test');

  const first = doc.fallbackChain[0];
  assert.equal(Object.getPrototypeOf(first), Object.prototype);
  assert.equal(Object.hasOwn(first, '__proto__'), true);
  assert.deepEqual(Object.getOwnPropertyDescriptor(first, '__proto__')?.value, { nested: 1 });
  assert.equal(first.harness, 'command');
  assert.equal(first.model, 'm-1');

  const second = doc.fallbackChain[1];
  assert.equal(Object.getPrototypeOf(second), Object.prototype);
  assert.equal(Object.hasOwn(second, '__proto__'), true);
  assert.deepEqual(Object.getOwnPropertyDescriptor(second, '__proto__')?.value, { cont: 2 });
  assert.equal(second.harness, 'command');
  assert.equal(second.model, 'm-2');
});

test('__proto__-only documents do not inject checkCommand, lanes, role commands, or supervisor', () => {
  const protoNames = Object.getOwnPropertyNames(Object.prototype);
  const onlyProto = (body) => `__proto__:\n${body}`;
  const cases = [
    ['checkCommand', '  checkCommand: echo injected\n'],
    ['lanes', '  lanes: 1\n'],
    ['roles.implementer.command', '  roles:\n    implementer:\n      harness: command\n      model: injected\n      command: echo injected\n'],
    ['roles.supervisor', '  roles:\n    supervisor:\n      harness: command\n      model: injected\n      command: echo injected\n'],
    ['supervisor', '  supervisor:\n    harness: command\n    model: injected\n    command: echo injected\n'],
  ];
  for (const [name, body] of cases) {
    const doc = parseConfigDocument(onlyProto(body));
    assert.equal(Object.getPrototypeOf(doc), Object.prototype, name);
    assert.equal(Object.hasOwn(doc, '__proto__'), true, name);
    assert.equal(doc.checkCommand, undefined, name);
    const config = projectConfigFromDocument(doc);
    assert.deepEqual(config, defaultProjectConfig(), name);
    assert.equal({}.checkCommand, undefined, name);
    assert.equal({}.lanes, undefined, name);
    assert.equal({}.command, undefined, name);
  }

  const nestedRoles = projectConfigFromDocument(parseConfigDocument(`
roles:
  __proto__:
    implementer:
      harness: command
      model: injected
      command: echo injected
`));
  assert.deepEqual(nestedRoles, defaultProjectConfig());
  assert.equal(nestedRoles.roles.implementer.command, undefined);

  const nestedProfiles = projectConfigFromDocument(parseConfigDocument(`
profiles:
  __proto__:
    deep:
      model: injected
      command: echo injected
      roles:
        implementer:
          command: echo injected
`));
  assert.equal(nestedProfiles.profiles, undefined);

  const global = globalConfigFromDocument(parseConfigDocument(`
__proto__:
  supervisor:
    harness: command
    model: injected
    command: echo injected
  roles:
    supervisor:
      harness: command
      model: injected
      command: echo injected
  fallbackChain:
    - harness: command
      model: injected
      command: echo injected
`));
  assert.deepEqual(global, {});

  const alongside = projectConfigFromDocument(parseConfigDocument(`
checkCommand: npm test
__proto__:
  lanes: 1
  checkCommand: echo injected
roles:
  implementer:
    harness: pi
    model: kept
  __proto__:
    reviewer:
      harness: command
      model: injected
      command: echo injected
`));
  assert.equal(alongside.checkCommand, 'npm test');
  assert.equal(alongside.lanes, DEFAULT_LANES);
  assert.equal(alongside.roles.implementer.model, 'kept');
  assert.deepEqual(alongside.roles.reviewer, { harness: '', model: '' });
  assert.equal(alongside.roles.supervisor, undefined);

  assert.equal(Object.prototype.checkCommand, undefined);
  assert.equal(Object.prototype.lanes, undefined);
  assert.equal(Object.prototype.command, undefined);
  assert.equal(Object.prototype.polluted, undefined);
  assert.deepEqual(Object.getOwnPropertyNames(Object.prototype), protoNames);
});

test('config readers ignore inherited command and supervisor fields', () => {
  const injectedRole = {
    harness: 'command',
    model: 'injected',
    effort: 'high',
    command: 'echo injected',
    jsonSchema: true,
  };
  const inheritedRoot = Object.create({
    checkCommand: 'echo injected',
    checkTimeoutSec: 1,
    implementTimeoutSec: 2,
    fixTimeoutSec: 3,
    reviewTimeoutSec: 4,
    lanes: 1,
    sensitivePaths: ['secret'],
    requiredChecks: ['evil'],
    roles: {
      implementer: injectedRole,
      reviewer: injectedRole,
      fixer: injectedRole,
      splitter: injectedRole,
      supervisor: injectedRole,
    },
    profiles: {
      deep: {
        model: 'injected',
        command: 'echo injected',
        roles: { implementer: injectedRole },
      },
    },
    fallbackModel: 'injected',
    escalationModel: 'injected',
    fallbackChain: [injectedRole],
    pinAfterMerge: true,
    quotaFiveHourMin: 0,
    quotaWeeklyMin: 0,
    cycleMs: 1000,
    maxFixRounds: 9,
    askTimeout: '1s',
    limits: {
      maxLaneInvocations: 1,
      maxLaneTokens: 1,
      maxDailyInvocations: 1,
      maxDailyTokens: 1,
    },
    maxLaneInvocations: 2,
    supervisor: injectedRole,
  });
  assert.deepEqual(projectConfigFromDocument(inheritedRoot), defaultProjectConfig());
  assert.deepEqual(globalConfigFromDocument(inheritedRoot), {});

  const roles = Object.create({ implementer: injectedRole, supervisor: injectedRole });
  roles.reviewer = { harness: 'pi', model: 'kept' };
  const profiles = Object.create({
    deep: { model: 'injected', command: 'echo injected', roles: { implementer: injectedRole } },
  });
  profiles.standard = { effort: 'low', roles: { reviewer: { model: 'kept-review' } } };
  const mixed = projectConfigFromDocument({
    checkCommand: 'npm test',
    roles,
    profiles,
    limits: Object.create({ maxLaneInvocations: 9, maxDailyTokens: 9 }),
  });
  assert.equal(mixed.checkCommand, 'npm test');
  assert.deepEqual(mixed.roles.implementer, { harness: '', model: '' });
  assert.equal(mixed.roles.implementer.command, undefined);
  assert.equal(mixed.roles.supervisor, undefined);
  assert.equal(mixed.roles.reviewer.harness, 'command');
  assert.equal(mixed.roles.reviewer.model, 'kept');
  assert.equal(mixed.profiles.deep, undefined);
  assert.deepEqual(mixed.profiles.standard, {
    effort: 'low',
    roles: { reviewer: { model: 'kept-review' } },
  });
  assert.equal(mixed.maxLaneInvocations, undefined);
  assert.equal(mixed.maxDailyTokens, undefined);

  const globalRoles = Object.create({ supervisor: injectedRole });
  assert.deepEqual(globalConfigFromDocument({ roles: globalRoles }), {});
  assert.deepEqual(globalConfigFromDocument(Object.create({ supervisor: injectedRole, fallbackChain: [injectedRole] })), {});
});

test('parseConfigDocument stops map parsing on bare - sequence items at same indent', () => {
  const doc = parseConfigDocument(`
checkCommand: npm test
roles:
  implementer:
    harness: claude
    model: m-1
  -
    harness: codex
    model: m-2
`);
  assert.equal(doc.checkCommand, 'npm test');
  assert.deepEqual(doc.roles, {
    implementer: { harness: 'claude', model: 'm-1' },
  });

  const seqWithBareDash = parseConfigDocument(`
items:
  -
    a: 1
  -
`);
  assert.deepEqual(seqWithBareDash, {
    items: [{ a: 1 }, null],
  });
});

test('parseConfigDocument rejects empty keys and strips tab-prefixed inline comments', () => {
  assert.throws(() => parseConfigDocument(': value'), /invalid config line/);
  assert.throws(() => parseConfigDocument(':'), /invalid config line/);

  const doc = parseConfigDocument('checkCommand: npm test\t# tab comment\nfallbackModel: "a\t# kept"\t# strip\n');
  assert.equal(doc.checkCommand, 'npm test');
  assert.equal(doc.fallbackModel, 'a\t# kept');
});

test('clampLanes rejects non-numeric types and whitespace strings while clamping valid inputs', () => {
  for (const bad of [true, false, null, undefined, [], [2], {}, { valueOf: () => 2 }, '', '   ', '\t\n', 'abc', 0, -1, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
    assert.equal(clampLanes(bad), DEFAULT_LANES, `expected DEFAULT_LANES for ${String(bad)}`);
  }

  assert.equal(clampLanes(1), 1);
  assert.equal(clampLanes(2), 2);
  assert.equal(clampLanes(2.9), 2);
  assert.equal(clampLanes(0.5), 1);
  assert.equal(clampLanes(99), MAX_LANES);
  assert.equal(clampLanes('2'), 2);
  assert.equal(clampLanes(' 3 '), 3);
  assert.equal(clampLanes('99'), MAX_LANES);
});

test('projectConfigFromSettings ignores array inputs and inherited roles keys', () => {
  const topArray = [];
  topArray.e2e = { command: 'should-ignore' };
  topArray.merge = { requiredChecks: ['ci'], safetyPaths: ['src/'] };
  topArray.upgrade = { follow: true };
  const fromTopArray = projectConfigFromSettings(topArray);
  assert.equal(fromTopArray.checkCommand, '');
  assert.deepEqual(fromTopArray.requiredChecks, []);
  assert.deepEqual(fromTopArray.sensitivePaths, []);
  assert.equal(fromTopArray.pinAfterMerge, false);

  const e2eArray = [];
  e2eArray.command = 'should-ignore';
  const mergeArray = [];
  mergeArray.requiredChecks = ['ci'];
  mergeArray.safetyPaths = ['src/'];
  const upgradeArray = [];
  upgradeArray.follow = true;
  const rolesArray = [];
  rolesArray.implementer = { harness: 'claude', model: 'm-1' };
  const fromNestedArrays = projectConfigFromSettings({
    e2e: e2eArray,
    merge: mergeArray,
    upgrade: upgradeArray,
    roles: rolesArray,
  });
  assert.equal(fromNestedArrays.checkCommand, '');
  assert.deepEqual(fromNestedArrays.requiredChecks, []);
  assert.deepEqual(fromNestedArrays.sensitivePaths, []);
  assert.equal(fromNestedArrays.pinAfterMerge, false);
  assert.deepEqual(fromNestedArrays.roles.implementer, { harness: '', model: '' });

  const roleRowArray = [];
  roleRowArray.harness = 'claude';
  roleRowArray.model = 'm-1';
  const inheritedRoles = Object.create({
    implementer: { harness: 'claude', model: 'inherited-impl' },
    supervisor: { harness: 'codex', model: 'inherited-sup' },
  });
  inheritedRoles.reviewer = roleRowArray;
  const fromInherited = projectConfigFromSettings({ roles: inheritedRoles });
  assert.deepEqual(fromInherited.roles.implementer, { harness: '', model: '' });
  assert.deepEqual(fromInherited.roles.reviewer, { harness: '', model: '' });
  assert.equal(fromInherited.roles.supervisor, undefined);
});
