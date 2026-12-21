// Native subagent adapter for a Claude Code main session. A native role runs as a Claude Code subagent of that session:
// this module builds the subagent spec (role, model, prompt) for it. It spawns no process and no second product.

// Binds each family label (declared per role in the settings table) to a concrete model family. Names are strings; no host or account name is hardcoded.
export const FAMILY_MODEL: Readonly<Record<string, string>> = Object.freeze({ design: 'sonnet', execution: 'haiku' });

export interface NativeSubagentSpec {
  role: string;
  model: string;
  prompt: string;
}

/**
 * `row` is the role's resolved settings row, `family` its family label from the table. `capability` is what the Claude Code
 * host reports, `{ nativeSubagents: true }` when it can run native subagents; anything else fails closed. Returns `{ role, model, prompt }`.
 */
export function nativeSubagentSpec({
  role,
  row,
  family,
  prompt,
  capability,
}: {
  role: string;
  row: { mode: string; model?: string };
  family: string;
  prompt: string;
  capability?: { nativeSubagents?: boolean } | null;
}): NativeSubagentSpec {
  if (row.mode !== 'native') throw new Error(`role "${role}" is dispatch: the Claude Code native adapter launches native roles only`);
  if (capability?.nativeSubagents !== true) throw new Error(`role "${role}" is native but Claude Code reports no native subagent capability`);
  return { role, model: row.model ?? FAMILY_MODEL[family], prompt };
}
