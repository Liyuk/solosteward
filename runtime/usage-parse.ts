// Per-harness token usage parsers. Pure: string or Buffer in, `{ inputTokens, cachedInputTokens, outputTokens }` or null out.
// Choice: usage is summed over every reporting event, because each codex `turn.completed` and each pi assistant
// `message_end` carries that turn's own usage, not a running total.
// Non-JSON lines are skipped: harness stdout is external data and may mix plain text with JSON events.
// Non-string harness names and non-string/non-Buffer output return null. Symbol, Object.create(null), and
// array harness names must not be coerced: Object.hasOwn and String() throw on some of those, and ['codex']
// would match a parser. A Buffer whose toString is overridden or throws is null, not an unhandled TypeError.

export interface ParsedUsage {
  inputTokens: number;
  cachedInputTokens: number;
  outputTokens: number;
}

const jsonEvents = (output: string): unknown[] => {
  let lines: string[];
  try {
    lines = output.split('\n');
  } catch {
    return [];
  }
  return lines.flatMap((line) => {
    try { return [JSON.parse(line)]; } catch { return []; }
  });
};

/** Plain data or a null-prototype dictionary. Class instances, built-ins, arrays, and functions are not. */
const isPlainObject = (v: unknown): v is Record<string, unknown> => {
  if (typeof v !== 'object' || v === null || Array.isArray(v)) return false;
  try {
    const proto = Object.getPrototypeOf(v);
    return proto === Object.prototype || proto === null;
  } catch {
    return false;
  }
};

/** Own-property read. Inherited keys and throwing getters are missing, never an unhandled TypeError. */
const readOwn = (record: object, key: string): unknown => {
  try {
    if (!Object.hasOwn(record, key)) return undefined;
    return (record as Record<string, unknown>)[key];
  } catch {
    return undefined;
  }
};

const isArrayIndex = (key: string): boolean => {
  if (key.length === 0 || key.length > 10) return false;
  const index = Number(key);
  return Number.isInteger(index) && index >= 0 && index < 2 ** 32 - 1 && String(index) === key;
};

/** Present indexes only, so a sparse array cannot force a walk of every hole. */
const arrayIndexes = (rows: object): string[] => {
  try {
    return Object.getOwnPropertyNames(rows).filter(isArrayIndex).sort((a, b) => Number(a) - Number(b));
  } catch {
    return [];
  }
};

const readTokenCount = (u: unknown, field: unknown): number => {
  // Blank includes whitespace-only names; String(field) would also throw on Symbol.
  if (typeof field !== 'string' || field.trim().length === 0) return 0;
  if (!isPlainObject(u)) return 0;
  const v = readOwn(u, field);
  return typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : 0;
};

const zeroUsage = (): ParsedUsage => ({ inputTokens: 0, cachedInputTokens: 0, outputTokens: 0 });

export const sumUsage = (usages: unknown, fields: unknown): ParsedUsage => {
  if (!Array.isArray(usages) || !isPlainObject(fields)) return zeroUsage();
  // Snapshot once so inherited keys, throwing getters, and later mutations cannot leak or throw.
  const input = readOwn(fields, 'input');
  const cached = readOwn(fields, 'cached');
  const output = readOwn(fields, 'output');
  let inputTokens = 0;
  let cachedInputTokens = 0;
  let outputTokens = 0;
  for (const index of arrayIndexes(usages)) {
    const row = readOwn(usages, index);
    inputTokens += readTokenCount(row, input);
    cachedInputTokens += readTokenCount(row, cached);
    outputTokens += readTokenCount(row, output);
  }
  return { inputTokens, cachedInputTokens, outputTokens };
};

// codex exec --json: `{"type":"turn.completed","usage":{"input_tokens","cached_input_tokens","output_tokens"}}`
function parseCodex(output: string): ParsedUsage | null {
  const usages: unknown[] = [];
  for (const event of jsonEvents(output)) {
    if (!isPlainObject(event)) continue;
    if (readOwn(event, 'type') !== 'turn.completed') continue;
    const usage = readOwn(event, 'usage');
    if (!isPlainObject(usage)) continue;
    usages.push(usage);
  }
  return usages.length ? sumUsage(usages, { input: 'input_tokens', cached: 'cached_input_tokens', output: 'output_tokens' }) : null;
}

// pi --mode json: `{"type":"message_end","message":{"role":"assistant","usage":{"input","output","cacheRead"}}}`
function parsePi(output: string): ParsedUsage | null {
  const usages: unknown[] = [];
  for (const event of jsonEvents(output)) {
    if (!isPlainObject(event)) continue;
    if (readOwn(event, 'type') !== 'message_end') continue;
    const message = readOwn(event, 'message');
    if (!isPlainObject(message)) continue;
    if (readOwn(message, 'role') !== 'assistant') continue;
    const usage = readOwn(message, 'usage');
    if (!isPlainObject(usage)) continue;
    usages.push(usage);
  }
  return usages.length ? sumUsage(usages, { input: 'input', cached: 'cacheRead', output: 'output' }) : null;
}

export const PARSERS: Record<string, (output: string) => ParsedUsage | null> = Object.freeze(Object.assign(Object.create(null), {
  codex: parseCodex,
  pi: parsePi,
}));

const isBuffer = (value: unknown): value is Buffer => {
  try {
    return Buffer.isBuffer(value);
  } catch {
    return false;
  }
};

const outputText = (output: unknown): string | null => {
  if (typeof output === 'string') return output;
  if (!isBuffer(output)) return null;
  try {
    // Instance toString may be overridden or a throwing getter. Do not call it.
    if (output.toString !== Buffer.prototype.toString) return null;
    const text = Buffer.prototype.toString.call(output, 'utf8');
    return typeof text === 'string' ? text : null;
  } catch {
    return null;
  }
};

/** Usage for one call's stdout, or null when the harness reported none (or has no parser, e.g. host-agent). */
export function parseUsage(harness: string, output: unknown): ParsedUsage | null {
  if (typeof harness !== 'string') return null;
  const text = outputText(output);
  if (text == null) return null;
  try {
    if (!Object.hasOwn(PARSERS, harness)) return null;
    const parser = PARSERS[harness];
    return typeof parser === 'function' ? parser(text) : null;
  } catch {
    return null;
  }
}
