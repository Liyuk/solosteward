import type { RoleName, Settings } from './pipeline.ts';

export type RoleStatus = 'ok' | 'timeout' | 'error' | 'budget';

export type Verdict = 'pass' | 'reject' | 'block' | null;

export interface RoleUsage {
  input: number;
  output: number;
  parseOk: boolean;
}

export interface RoleResult {
  runId: string;
  status: RoleStatus;
  verdict: Verdict;
  head: string | null;
  artifacts: string[];
  evidence: string[];
  usage: RoleUsage | null;
}

export interface RoleRequest {
  role: RoleName;
  prompt: string;
  worktree: string;
  timeoutMs: number;
  maxTurns: number;
  write: boolean;
}

export interface AdapterNativeRunner {
  run(request: RoleRequest): Promise<RoleResult>;
}

export interface HarnessAdapter {
  run(request: RoleRequest): Promise<RoleResult>;
}

export interface SpawnHandle {
  on(event: 'close', listener: (code: number | null, signal: NodeJS.Signals | null) => void): void;
  on(event: 'error', listener: (err: Error) => void): void;
  stdin?: { end(): void } | null;
  stdout?: { on(event: 'data', listener: (chunk: Buffer) => void): void } | null;
  stderr?: { on(event: 'data', listener: (chunk: Buffer) => void): void } | null;
  kill(signal?: NodeJS.Signals): void;
}

export type ProcessSpawnOptions = {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  stdio?: 'ignore' | 'pipe' | 'inherit' | ReadonlyArray<'ignore' | 'pipe' | 'inherit' | null | undefined>;
};

export type ProcessSpawn = (
  command: string,
  args: string[],
  options: ProcessSpawnOptions,
) => SpawnHandle;

/** Capture stdout/stderr and give the child immediate stdin EOF. */
export const CAPTURE_STDIO: ['ignore', 'pipe', 'pipe'] = ['ignore', 'pipe', 'pipe'];

/** End a piped child stdin so CLIs that wait for EOF can exit. */
export function closeChildStdin(child: SpawnHandle): void {
  try {
    child.stdin?.end();
  } catch {
    /* stdin already closed or ignored */
  }
}

export interface CreateAdapterDeps {
  settings: Settings;
  native: AdapterNativeRunner;
  spawn: ProcessSpawn;
  grokCommand?: string;
  parentEnv?: NodeJS.ProcessEnv;
}