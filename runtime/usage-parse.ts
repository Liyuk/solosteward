// Per-harness token usage parsers. Pure: string or Buffer in, `{ inputTokens, cachedInputTokens, outputTokens }` or null out.
// Choice: usage is summed over every reporting event, because each codex `turn.completed` and each pi assistant
// `message_end` carries that turn's own usage, not a running total.
// Non-JSON lines are skipped: harness stdout is external data and may mix plain text with JSON events.
// Non-string harness names and non-string/non-Buffer output return null. Coercing those values through
// Object.hasOwn or String() throws on Symbol and null-proto objects, and ['codex'] would match a parser.

export interface ParsedUsage {
  inputTokens: number;
  cachedInputTokens: number;
  outputTokens: number;
}

const jsonEvents = (output: string): unknown[] => output.split('\n').flatMap((line) => {
  try { return [JSON.parse(line)]; } catch { return []; }
});

const isPlainObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

const readTokenCount = (u: unknown, field: unknown): number => {
  // Blank includes whitespace-only names; String(field) would also throw on Symbol.
  if (typeof field !== 'string' || field.trim().length === 0) return 0;
  if (!isPlainObject(u) || !Object.hasOwn(u, field)) return 0;
  const v = u[field];
  return typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : 0;
};

const zeroUsage = (): ParsedUsage => ({ inputTokens: 0, cachedInputTokens: 0, outputTokens: 0 });

export const sumUsage = (usages: unknown, fields: unknown): ParsedUsage => {
  if (!Array.isArray(usages) || !isPlainObject(fields)) return zeroUsage();
  return usages.reduce<ParsedUsage>((sum, u) => ({
    inputTokens: sum.inputTokens + readTokenCount(u, fields.input),
    cachedInputTokens: sum.cachedInputTokens + readTokenCount(u, fields.cached),
    outputTokens: sum.outputTokens + readTokenCount(u, fields.output),
  }), zeroUsage());
};

// codex exec --json: `{"type":"turn.completed","usage":{"input_tokens","cached_input_tokens","output_tokens"}}`
function parseCodex(output: string): ParsedUsage | null {
  const usages = jsonEvents(output)
    .filter((e): e is { type: string; usage: Record<string, unknown> } =>
      isPlainObject(e) && e.type === 'turn.completed' && isPlainObject(e.usage))
    .map((e) => e.usage);
  return usages.length ? sumUsage(usages, { input: 'input_tokens', cached: 'cached_input_tokens', output: 'output_tokens' }) : null;
}

// pi --mode json: `{"type":"message_end","message":{"role":"assistant","usage":{"input","output","cacheRead"}}}`
function parsePi(output: string): ParsedUsage | null {
  const usages = jsonEvents(output)
    .filter((e): e is { type: string; message: { role: string; usage: Record<string, unknown> } } =>
      isPlainObject(e)
      && e.type === 'message_end'
      && isPlainObject(e.message)
      && e.message.role === 'assistant'
      && isPlainObject(e.message.usage))
    .map((e) => e.message.usage);
  return usages.length ? sumUsage(usages, { input: 'input', cached: 'cacheRead', output: 'output' }) : null;
}

const PARSERS: Record<string, (output: string) => ParsedUsage | null> = Object.freeze({ codex: parseCodex, pi: parsePi });

const outputText = (output: unknown): string | null => {
  if (typeof output === 'string') return output;
  if (Buffer.isBuffer(output)) return output.toString('utf8');
  return null;
};

/** Usage for one call's stdout, or null when the harness reported none (or has no parser, e.g. host-agent). */
export function parseUsage(harness: string, output: unknown): ParsedUsage | null {
  if (typeof harness !== 'string') return null;
  const text = outputText(output);
  if (text == null) return null;
  return Object.hasOwn(PARSERS, harness) ? PARSERS[harness](text) : null;
}
