// Native subagent adapter for a Claude Code main session. A native role runs as a Claude Code subagent of that session:
// this module builds the subagent spec (role, model, prompt) for it. It spawns no process and no second product.

// Binds each family label (declared per role in the settings table) to a concrete model family. Names are strings; no host or account name is hardcoded.
// Null prototype so inherited keys (`toString`, `constructor`) cannot resolve as model names.
export const FAMILY_MODEL: Readonly<Record<string, string>> = Object.freeze(Object.assign(Object.create(null), {
  design: 'sonnet',
  execution: 'haiku',
}));

export interface NativeSubagentSpec {
  role: string;
  model: string;
  prompt: string;
}

/** Format untrusted values, including Symbol and null-prototype objects, without throwing. */
function describe(value: unknown): string {
  try {
    if (typeof value === 'string') return value.replaceAll('\0', '\\0');
    if (typeof value === 'symbol') return Symbol.prototype.toString.call(value);
    if (value == null) return String(value);
    if (typeof value === 'number') {
      if (Number.isNaN(value)) return 'NaN';
      if (!Number.isFinite(value)) return value > 0 ? 'Infinity' : '-Infinity';
      return String(value);
    }
    if (typeof value === 'boolean' || typeof value === 'bigint') return String(value);
    if (typeof value === 'function') return '[function]';
    if (value instanceof Error) {
      const message = typeof value.message === 'string' ? value.message.replaceAll('\0', '\\0') : '';
      return message ? `${value.name}: ${message}` : value.name;
    }
    return Object.prototype.toString.call(value);
  } catch {
    return 'unknown';
  }
}

/** Plain data or a null-prototype dictionary. Arrays, class instances, and exotics are rejected. */
function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  try {
    const proto = Object.getPrototypeOf(value);
    return proto === Object.prototype || proto === null;
  } catch {
    return false;
  }
}

/** Own-property read. A throwing getter or proxy is a failed read, never an unhandled TypeError. */
function readOwn(record: object, key: string): { value: unknown; threw: boolean } {
  try {
    if (!Object.hasOwn(record, key)) return { value: undefined, threw: false };
    return { value: (record as Record<string, unknown>)[key], threw: false };
  } catch {
    return { value: undefined, threw: true };
  }
}

function isNonBlankString(value: unknown): value is string {
  return typeof value === 'string' && value.trim() !== '' && !value.includes('\0');
}

function familyLabel(family: unknown): string {
  if (typeof family === 'string') return family.replaceAll('\0', '\\0');
  return describe(family);
}

/**
 * `row` is the role's resolved settings row, `family` its family label from the table. `capability` is what the Claude Code
 * host reports, `{ nativeSubagents: true }` when it can run native subagents; anything else fails closed. Returns `{ role, model, prompt }`.
 * Malformed, nullish, Symbol, NUL, and prototype-key inputs throw `Error` rather than an unhandled `TypeError`.
 */
export function nativeSubagentSpec(input: {
  role: string;
  row: { mode: string; model?: string };
  family: string;
  prompt: string;
  capability?: { nativeSubagents?: boolean } | null;
}): NativeSubagentSpec {
  if (!isPlainRecord(input)) {
    throw new Error(`nativeSubagentSpec requires a plain object (${describe(input)})`);
  }
  const role = readOwn(input, 'role');
  if (role.threw || !isNonBlankString(role.value)) {
    throw new Error('role must be a non-blank string');
  }
  const normalizedRole = role.value.trim();
  const row = readOwn(input, 'row');
  if (row.threw || !isPlainRecord(row.value)) {
    throw new Error(`role "${normalizedRole}" has invalid settings row: expected an object`);
  }
  const mode = readOwn(row.value, 'mode');
  if (mode.threw || mode.value !== 'native') {
    throw new Error(`role "${normalizedRole}" is dispatch: the Claude Code native adapter launches native roles only`);
  }
  const capability = readOwn(input, 'capability');
  const nativeFlag = !capability.threw && isPlainRecord(capability.value)
    ? readOwn(capability.value, 'nativeSubagents')
    : { value: undefined, threw: capability.threw };
  if (capability.threw || !isPlainRecord(capability.value) || nativeFlag.threw || nativeFlag.value !== true) {
    throw new Error(`role "${normalizedRole}" is native but Claude Code reports no native subagent capability`);
  }
  const prompt = readOwn(input, 'prompt');
  if (prompt.threw || !isNonBlankString(prompt.value)) {
    throw new Error(`role "${normalizedRole}" prompt must be a non-blank string`);
  }
  const override = readOwn(row.value, 'model');
  let model: string;
  if (override.threw || override.value !== undefined) {
    if (override.threw || !isNonBlankString(override.value)) {
      throw new Error(`role "${normalizedRole}" model must be a non-blank string`);
    }
    model = override.value.trim();
  } else {
    const family = readOwn(input, 'family');
    const familyKey = !family.threw && isNonBlankString(family.value) ? family.value.trim() : '';
    if (!familyKey || !Object.hasOwn(FAMILY_MODEL, familyKey)) {
      throw new Error(`role "${normalizedRole}" has unknown model family "${familyLabel(family.threw ? undefined : family.value)}"`);
    }
    model = FAMILY_MODEL[familyKey];
  }
  return { role: normalizedRole, model, prompt: prompt.value };
}
