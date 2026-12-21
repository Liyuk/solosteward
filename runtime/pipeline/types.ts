import type { GitClient, PollContext } from '../intake.ts';
import type { UpgradeForge, UpgradeHooks } from '../upgrade.ts';
import type { ProcessSpawn } from '../types.ts';

export const CONFIG_REFUSAL = 78;

export type RoleName = 'implementer' | 'reviewer' | 'fixer';

export const ROLE_NAMES: RoleName[] = ['implementer', 'reviewer', 'fixer'];

export interface RoleRow {
  mode: 'dispatch' | 'native';
  harness?: string;
  model?: string;
}

export interface Settings {
  version: number;
  e2e: { command: string; timeoutMs: number; checkName: string };
  roles: Record<RoleName, RoleRow>;
  limits: {
    usageCap: number;
    acceptanceRounds: number;
    reviewTimeoutMs: number;
    localCheckMs: number;
    pollMs: number;
    cycleDeadlineMs: number;
    maxTurns: number;
    usagePausePercent: number;
    implementerAttempts: number;
  };
  merge: {
    autoPaths: string[];
    silentPaths: string[];
    testGlobs: string[];
    safetyPaths: string[];
    requiredChecks: string[];
  };
  upgrade: { follow: boolean };
  heartbeat?: { issue?: number };
}

export interface NativeRunner {
  run(request: unknown): Promise<unknown>;
}

export interface DoctorDeps {
  workspace: string;
  entryPath: string;
  settings: Settings;
  native?: NativeRunner | null;
  pathEntries?: string[];
  realpathFn?: (p: string) => Promise<string>;
}

export type RunContext = DoctorDeps & PollContext & {
  upgradeHooks?: UpgradeHooks;
  upgradeForge?: UpgradeForge;
  usagePercent?: () => Promise<number | null>;
  /** Test hook: fixed pause-window key instead of parsing usage JSON or the ISO week. */
  usagePauseWindowKey?: string;
  /** Test hook: clock for ISO-week pause keys when usage JSON has no reset date. */
  usagePauseAt?: Date;
  usageSpawn?: ProcessSpawn;
  spawn?: ProcessSpawn;
  git?: GitClient;
  parentEnv?: NodeJS.ProcessEnv;
  stdout?: NodeJS.WriteStream;
  stderr?: NodeJS.WriteStream;
  heartbeatFirstCycle?: boolean;
};

export class ConfigRefusal extends Error {
  readonly code = CONFIG_REFUSAL;
  constructor(message: string) {
    super(message);
    this.name = 'ConfigRefusal';
  }
}

export function refuse(message: string): never {
  throw new ConfigRefusal(message);
}
