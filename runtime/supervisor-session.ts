/** Persistent supervisor session runner backed by ~/.solosteward/supervisor-session.json. */
import { randomUUID } from 'node:crypto';
import { mkdirSync, rmSync, statSync } from 'node:fs';
import { appendFile, mkdir, readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

import { contextTokensFromUsage, type HarnessAdapter, type SessionTurnOutcome } from './harness.ts';
import {
  assertSafeSupervisorName,
  clearSupervisorSession,
  DEFAULT_SUPERVISOR,
  loadSupervisorSession,
  saveSupervisorSession,
  supervisorConfigPath,
  supervisorDir,
  type SupervisorSession,
} from './registry.ts';

const TURN_LOCK_STALE_MS = 20 * 60 * 1000;
export const DEFAULT_CONTEXT_THRESHOLD_TOKENS = 100_000;

function positiveThreshold(value: unknown): number | undefined {
  if (typeof value === 'number') {
    return Number.isFinite(value) && value > 0 ? value : undefined;
  }
  if (typeof value === 'string' && value.trim()) {
    const parsed = Number(value.trim());
    return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined;
  }
  return undefined;
}

function positiveTimeoutSec(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : undefined;
}

function nonNegativeFinite(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : 0;
}

function trimmedNonEmpty(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed || undefined;
}

function resolvedHome(home: string | undefined): string {
  if (typeof home === 'string' && home.trim()) return home;
  return homedir();
}

async function readContextThresholdFromConfig(path: string): Promise<number | undefined> {
  try {
    const parsed: unknown = JSON.parse(await readFile(path, 'utf8'));
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      return undefined;
    }
    if (!Object.hasOwn(parsed, 'contextThresholdTokens')) {
      return undefined;
    }
    return positiveThreshold((parsed as Record<string, unknown>).contextThresholdTokens);
  } catch {
    return undefined;
  }
}

async function resolveContextThreshold(
  home: string,
  explicit?: number,
  env: NodeJS.ProcessEnv = process.env,
  supervisor?: string,
): Promise<number> {
  const fromOption = positiveThreshold(explicit);
  if (fromOption !== undefined) return fromOption;
  const fromEnv =
    positiveThreshold(env.SOLOSTEWARD_SUPERVISOR_CONTEXT_THRESHOLD)
    ?? positiveThreshold(env.ROUNDTABLE_SUPERVISOR_CONTEXT_THRESHOLD);
  if (fromEnv !== undefined) return fromEnv;
  const fromSupervisor = await readContextThresholdFromConfig(supervisorConfigPath(home, supervisor));
  if (fromSupervisor !== undefined) return fromSupervisor;
  if (supervisor && supervisor !== DEFAULT_SUPERVISOR) {
    const fromDefault = await readContextThresholdFromConfig(supervisorConfigPath(home, DEFAULT_SUPERVISOR));
    if (fromDefault !== undefined) return fromDefault;
  }
  return DEFAULT_CONTEXT_THRESHOLD_TOKENS;
}

async function logRotation(
  home: string,
  line: string,
  onNote?: (line: string) => void | Promise<void>,
  supervisor?: string,
): Promise<void> {
  if (onNote) {
    await Promise.resolve(onNote(line)).catch(() => undefined);
    return;
  }
  try {
    const dir = supervisorDir(home, supervisor);
    await mkdir(dir, { recursive: true });
    await appendFile(join(dir, 'supervisor.log'), `${line.replace(/\s+/g, ' ').trim()}\n`);
  } catch { /* best-effort audit logging */ }
}

export function turnLockDir(home: string, supervisor?: string): string {
  return join(supervisorDir(home, supervisor), 'supervisor-session.lock');
}

/** One turn at a time across processes. A lock older than the turn budget is discarded. */
export function acquireTurnLock(
  home: string,
  supervisor?: string,
  mkdirFn: typeof mkdirSync = mkdirSync,
): void {
  const dir = turnLockDir(home, supervisor);
  mkdirFn(dirname(dir), { recursive: true });
  try {
    mkdirFn(dir);
    return;
  } catch (err) {
    const code = err && typeof err === 'object' && 'code' in err ? err.code : undefined;
    if (code !== 'EEXIST') throw err;
  }
  let stale = false;
  try {
    stale = Date.now() - statSync(dir).mtimeMs > TURN_LOCK_STALE_MS;
  } catch {
    stale = true;
  }
  if (!stale) throw new Error('supervisor session turn already in progress');
  rmSync(dir, { recursive: true, force: true });
  try {
    mkdirFn(dir);
  } catch (err) {
    const code = err && typeof err === 'object' && 'code' in err ? err.code : undefined;
    if (code === 'EEXIST') throw new Error('supervisor session turn already in progress');
    throw err;
  }
}

function releaseTurnLock(home: string, supervisor?: string): void {
  rmSync(turnLockDir(home, supervisor), { recursive: true, force: true });
}

export type SupervisorSessionOptions = {
  home?: string;
  supervisor?: string;
  adapter: HarnessAdapter;
  worktree: string;
  model: string;
  effort?: string;
  write?: boolean;
  timeoutSec?: number;
  contextThresholdTokens?: number;
  env?: NodeJS.ProcessEnv;
  onNote?: (line: string) => void | Promise<void>;
  now?: () => number;
  newId?: () => string;
};

export type SupervisorTurnOverrides = {
  write?: boolean;
  timeoutSec?: number;
  model?: string;
  effort?: string;
};

export type SupervisorTurnResult = {
  session: SupervisorSession;
  outcome: SessionTurnOutcome;
  resumed: boolean;
  rotated: boolean;
};

export type SupervisorSessionRunner = {
  startOrResume(): Promise<{ session: SupervisorSession; resumed: boolean }>;
  willStartFreshSession(): Promise<boolean>;
  sendTurn(prompt: string, overrides?: SupervisorTurnOverrides): Promise<SupervisorTurnResult>;
  stop(): Promise<SupervisorSession | null>;
  getSession(): Promise<SupervisorSession | null>;
};

export function createSupervisorSessionRunner(options: SupervisorSessionOptions): SupervisorSessionRunner {
  const home = resolvedHome(options.home);
  const supervisor = options.supervisor === undefined ? undefined : assertSafeSupervisorName(options.supervisor);
  const now = options.now ?? Date.now;
  const newId = options.newId ?? randomUUID;
  const nowIso = () => {
    const ms = now();
    const d = new Date(Number.isFinite(ms) ? ms : Date.now());
    return Number.isNaN(d.getTime()) ? new Date().toISOString() : d.toISOString();
  };
  let inFlight = false;

  async function startOrResume(): Promise<{ session: SupervisorSession; resumed: boolean }> {
    const existing = await loadSupervisorSession(home, supervisor);
    if (existing) return { session: existing, resumed: true };
    const created: SupervisorSession = {
      sessionId: newId(),
      lastTurnAt: null,
      status: 'idle',
      createdAt: nowIso(),
      turnCount: 0,
      harness: options.adapter.name,
      model: options.model,
      lastError: null,
    };
    await saveSupervisorSession(home, created, supervisor);
    return { session: created, resumed: false };
  }

  return {
    startOrResume,

    async willStartFreshSession() {
      const session = await loadSupervisorSession(home, supervisor);
      if (!session) return true;
      const turnCount = nonNegativeFinite(session.turnCount);
      if (turnCount === 0) return true;
      if (session.harness !== options.adapter.name) return true;
      const threshold = await resolveContextThreshold(home, options.contextThresholdTokens, options.env, supervisor);
      const contextTokens = nonNegativeFinite(session.contextTokens);
      return contextTokens > threshold;
    },

    async sendTurn(prompt, overrides) {
      if (inFlight) throw new Error('supervisor session turn already in progress');
      if (!options.adapter.runSession) {
        throw new Error(`harness "${options.adapter.name}" does not support resumable sessions`);
      }
      inFlight = true;
      let current: SupervisorSession | null = null;
      let locked = false;
      try {
        acquireTurnLock(home, supervisor);
        locked = true;
        const threshold = await resolveContextThreshold(home, options.contextThresholdTokens, options.env, supervisor);
        const loaded = await startOrResume();
        let session = loaded.session;
        session.turnCount = nonNegativeFinite(session.turnCount);
        const contextTokens = nonNegativeFinite(session.contextTokens);
        if (session.contextTokens !== undefined) {
          session.contextTokens = contextTokens;
        }
        let resumed = loaded.resumed;
        let rotatedFrom: {
          sessionId: string;
          contextTokens: number;
          reason: 'harness' | 'context';
          oldHarness: string;
        } | null = null;
        const harnessChanged = session.turnCount > 0 && session.harness !== options.adapter.name;
        const contextExceeded = session.turnCount > 0 && contextTokens > threshold;
        const model = trimmedNonEmpty(overrides?.model) ?? trimmedNonEmpty(options.model) ?? '';
        const effort = trimmedNonEmpty(overrides?.effort) ?? trimmedNonEmpty(options.effort);
        if (harnessChanged || contextExceeded) {
          rotatedFrom = {
            sessionId: session.sessionId,
            contextTokens,
            reason: harnessChanged ? 'harness' : 'context',
            oldHarness: session.harness ?? 'unknown',
          };
          session = {
            sessionId: newId(),
            lastTurnAt: null,
            status: 'idle',
            createdAt: nowIso(),
            turnCount: 0,
            harness: options.adapter.name,
            model,
            lastError: null,
            contextTokens: 0,
          };
          resumed = false;
        }
        current = session;
        const shouldResume = session.turnCount > 0;
        session.status = 'running';
        session.harness = options.adapter.name;
        session.model = model;
        await saveSupervisorSession(home, session, supervisor);

        const outcome = await options.adapter.runSession({
          sessionId: session.sessionId,
          resume: shouldResume,
          prompt,
          worktree: options.worktree,
          write: overrides?.write ?? options.write ?? true,
          model,
          effort,
          timeoutSec: positiveTimeoutSec(overrides?.timeoutSec) ?? positiveTimeoutSec(options.timeoutSec) ?? 300,
          role: 'supervisor',
        });

        session.lastTurnAt = nowIso();
        const nextSessionId = typeof outcome.sessionId === 'string' ? outcome.sessionId.trim() : '';
        if (nextSessionId) session.sessionId = nextSessionId;
        if (outcome.ok) {
          session.status = 'idle';
          session.turnCount = nonNegativeFinite(session.turnCount) + 1;
          session.lastError = null;
          session.contextTokens = nonNegativeFinite(contextTokensFromUsage(outcome.tokens));
        } else {
          session.status = 'error';
          session.lastError = trimmedNonEmpty(outcome.error) ?? 'supervisor turn failed';
        }
        await saveSupervisorSession(home, session, supervisor);
        if (rotatedFrom) {
          const detail = rotatedFrom.reason === 'harness'
            ? `reason=harness oldHarness=${rotatedFrom.oldHarness} newHarness=${options.adapter.name}`
            : `size=${rotatedFrom.contextTokens} threshold=${threshold}`;
          await logRotation(
            home,
            `supervisor session rotated: old=${rotatedFrom.sessionId} new=${session.sessionId} ${detail}`,
            options.onNote,
            supervisor,
          );
        }
        return { session: { ...session }, outcome, resumed, rotated: rotatedFrom !== null };
      } catch (err) {
        if (current) {
          current.status = 'error';
          current.lastTurnAt = nowIso();
          current.lastError = err instanceof Error ? err.message : String(err);
          await saveSupervisorSession(home, current, supervisor).catch(() => undefined);
        }
        throw err;
      } finally {
        if (locked) releaseTurnLock(home, supervisor);
        inFlight = false;
      }
    },

    async stop() {
      const existing = await loadSupervisorSession(home, supervisor);
      if (!existing) return null;
      const stopped: SupervisorSession = { ...existing, status: 'stopped' };
      await saveSupervisorSession(home, stopped, supervisor);
      return stopped;
    },

    getSession() {
      return loadSupervisorSession(home, supervisor);
    },
  };
}

export async function runSupervisorTurn(
  options: SupervisorSessionOptions & { prompt: string },
): Promise<SupervisorTurnResult> {
  const runner = createSupervisorSessionRunner(options);
  return runner.sendTurn(options.prompt);
}

export async function resetSupervisorSession(home = homedir(), supervisor?: string): Promise<void> {
  await clearSupervisorSession(resolvedHome(home), supervisor);
}
