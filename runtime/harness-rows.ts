import type { RoleName } from './pipeline.ts';

export type HarnessBuildInput = {
  prompt: string;
  promptFile: string;
  systemPromptFile: string;
  cwd: string;
  model: string;
  maxTurns: number;
  role: RoleName;
  safetyPaths: string[];
  rolePrompt: string;
};

export type HarnessRow = {
  command: string;
  buildArgs: (input: HarnessBuildInput) => string[];
};

const ROLES: Record<string, true> = Object.freeze(Object.assign(Object.create(null), {
  implementer: true,
  reviewer: true,
  fixer: true,
}));

function assertObjectInput(input: unknown): Record<string, unknown> {
  if (input === null || typeof input !== 'object' || Array.isArray(input)) {
    throw new Error('buildArgs requires an object input');
  }
  return input as Record<string, unknown>;
}

function readOwn(input: Record<string, unknown>, key: string): unknown {
  try {
    if (!Object.hasOwn(input, key)) return undefined;
    return input[key];
  } catch (err) {
    if (err instanceof Error && err.name !== 'TypeError') throw err;
    throw new Error(`buildArgs could not read ${key}`);
  }
}

function requireRole(value: unknown): RoleName {
  if (typeof value !== 'string' || !Object.hasOwn(ROLES, value)) {
    throw new Error('buildArgs requires role to be implementer, reviewer, or fixer');
  }
  return value as RoleName;
}

function requireModel(value: unknown): string {
  if (typeof value !== 'string' || value.trim() === '' || /[\0\r\n]/.test(value)) {
    throw new Error('buildArgs requires a non-empty model without NUL or line breaks');
  }
  return value;
}

function requireNonEmptyNoNul(value: unknown, name: string): string {
  if (typeof value !== 'string' || value.trim() === '' || value.includes('\0')) {
    throw new Error(`buildArgs requires a non-empty ${name} without NUL bytes`);
  }
  return value;
}

function requirePrompt(value: unknown): string {
  if (typeof value !== 'string' || value.trim() === '' || value.includes('\0')) {
    throw new Error('buildArgs requires a non-empty prompt without NUL bytes');
  }
  return value;
}

function requireRolePrompt(value: unknown): string {
  if (typeof value !== 'string' || value.includes('\0')) {
    throw new Error('buildArgs requires rolePrompt to be a string without NUL bytes');
  }
  return value;
}

function requireMaxTurns(value: unknown): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value <= 0) {
    throw new Error('buildArgs requires a positive safe integer maxTurns');
  }
  return value;
}

function requireSafetyPaths(value: unknown): string[] {
  if (!Array.isArray(value)) {
    throw new Error('buildArgs requires safetyPaths to be an array of non-empty strings without NUL bytes');
  }
  for (const path of value) {
    if (typeof path !== 'string' || path.trim() === '' || path.includes('\0')) {
      throw new Error('buildArgs requires safetyPaths to be an array of non-empty strings without NUL bytes');
    }
  }
  return value;
}

function buildGrokArgs(input: HarnessBuildInput): string[] {
  const value = assertObjectInput(input);
  const role = requireRole(readOwn(value, 'role'));
  const model = requireModel(readOwn(value, 'model'));
  const cwd = requireNonEmptyNoNul(readOwn(value, 'cwd'), 'cwd');
  const promptFile = requireNonEmptyNoNul(readOwn(value, 'promptFile'), 'promptFile');
  const systemPromptFile = requireNonEmptyNoNul(readOwn(value, 'systemPromptFile'), 'systemPromptFile');
  const maxTurns = requireMaxTurns(readOwn(value, 'maxTurns'));
  const args = [
    '--prompt-file', promptFile,
    '--system-prompt-file', systemPromptFile,
    '--cwd', cwd,
    '--output-format', 'json',
    '-m', model,
    '--max-turns', String(maxTurns),
    '--no-memory',
  ];

  if (role === 'reviewer') {
    args.push('--permission-mode', 'auto', '--sandbox', 'enabled');
  } else {
    // Headless grok cannot approve shell commands, so writers bypass the prompt.
    // Deny rules still apply under bypassPermissions.
    args.push('--permission-mode', 'bypassPermissions');
    for (const path of requireSafetyPaths(readOwn(value, 'safetyPaths'))) args.push('--deny', path);
  }

  return args;
}

function buildCodexArgs(input: HarnessBuildInput): string[] {
  const value = assertObjectInput(input);
  const role = requireRole(readOwn(value, 'role'));
  const model = requireModel(readOwn(value, 'model'));
  const cwd = requireNonEmptyNoNul(readOwn(value, 'cwd'), 'cwd');
  const prompt = requirePrompt(readOwn(value, 'prompt'));
  const rolePrompt = requireRolePrompt(readOwn(value, 'rolePrompt'));
  return [
    'exec',
    '--json',
    '-m', model,
    '-C', cwd,
    '-s', role === 'reviewer' ? 'read-only' : 'workspace-write',
    '--', `${rolePrompt}\n\n${prompt}`,
  ];
}

function buildClaudeArgs(input: HarnessBuildInput): string[] {
  const value = assertObjectInput(input);
  const role = requireRole(readOwn(value, 'role'));
  const model = requireModel(readOwn(value, 'model'));
  const prompt = requirePrompt(readOwn(value, 'prompt'));
  const rolePrompt = requireRolePrompt(readOwn(value, 'rolePrompt'));
  const maxTurns = requireMaxTurns(readOwn(value, 'maxTurns'));
  return [
    '-p', prompt,
    '--append-system-prompt', rolePrompt,
    '--output-format', 'json',
    '--model', model,
    '--max-turns', String(maxTurns),
    '--permission-mode', role === 'reviewer' ? 'plan' : 'bypassPermissions',
  ];
}

function buildPiArgs(input: HarnessBuildInput): string[] {
  const value = assertObjectInput(input);
  const model = requireModel(readOwn(value, 'model'));
  const prompt = requirePrompt(readOwn(value, 'prompt'));
  const rolePrompt = requireRolePrompt(readOwn(value, 'rolePrompt'));
  return [
    '--no-session',
    '--model', model,
    '-p', `${rolePrompt}\n\n${prompt}`,
  ];
}

function frozenRow(command: string, buildArgs: HarnessRow['buildArgs']): HarnessRow {
  return Object.freeze({ command, buildArgs });
}

export const HARNESS_ROWS: Record<string, HarnessRow> = Object.freeze(Object.assign(Object.create(null), {
  grok: frozenRow('grok', buildGrokArgs),
  codex: frozenRow('codex', buildCodexArgs),
  'claude-code': frozenRow('claude', buildClaudeArgs),
  pi: frozenRow('pi', buildPiArgs),
}));
