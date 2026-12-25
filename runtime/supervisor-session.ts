/** Persistent supervisor session runner backed by ~/.solosteward/supervisor-session.json. */
import { randomUUID } from 'node:crypto';
import { mkdirSync, rmSync, statSync } from 'node:fs';
import { appendFile, mkdir, readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

import {
  contextTokensFromUsage,
  type HarnessAdapter,
  type SessionTurnOutcome,
  type SessionTurnRequest,
} from './harness.ts';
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

const ENV_THRESHOLD_KEYS = [
  'SOLOSTEWARD_SUPERVISOR_CONTEXT_THRESHOLD',
  'ROUNDTABLE_SUPERVISOR_CONTEXT_THRESHOLD',
] as const;

/** Format untrusted values, including Symbol and null-prototype objects, without throwing. */
function describe(value: unknown): string {
  try {
    if (typeof value === 'string') return value.includes('\0') ? value.split('\0').join('\\0') : value;
    if (typeof value === 'symbol') return Symbol.prototype.toString.call(value);
    if (value === null) return 'null';
    if (value === undefined) return 'undefined';
    if (typeof value === 'number') {
      if (Number.isNaN(value)) return 'NaN';
      if (value === Infinity) return 'Infinity';
      if (value === -Infinity) return '-Infinity';
      return String(value);
    }
    if (typeof value === 'boolean' || typeof value === 'bigint') return String(value);
    if (typeof value === 'function') return '[function]';
    return Object.prototype.toString.call(value);
  } catch {
    return 'unknown';
  }
}

/** Format thrown values, including Symbol and null-prototype objects, without String(). */
function errorText(err: unknown): string {
  try {
    if (err instanceof Error) {
      const message = err.message;
      if (typeof message === 'string') {
        return message.includes('\0') ? message.split('\0').join('\\0') : message;
      }
      return describe(message);
    }
  } catch {
    return describe(err);
  }
  return describe(err);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function assertRecord(value: unknown, label: string): Record<string, unknown> {
  if (!isRecord(value)) {
    throw new Error(`${label} must be an object (${describe(value)})`);
  }
  return value;
}

/** Own-property read. A throwing getter is a missing field, never an unhandled TypeError. */
function readOwn(record: object, key: string): unknown {
  try {
    if (!Object.hasOwn(record, key)) return undefined;
    return (record as Record<string, unknown>)[key];
  } catch {
    return undefined;
  }
}

function errnoCode(err: unknown): string | undefined {
  try {
    if (!isRecord(err) || !Object.hasOwn(err, 'code')) return undefined;
    const code = err.code;
    return typeof code === 'string' ? code : undefined;
  } catch {
    return undefined;
  }
}

function positiveThreshold(value: unknown): number | undefined {
  if (typeof value === 'number') {
    return Number.isFinite(value) && value > 0 ? value : undefined;
  }
  if (typeof value === 'string' && value.trim() && !value.includes('\0')) {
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
  if (typeof value !== 'string' || value.includes('\0')) return undefined;
  const trimmed = value.trim();
  return trimmed || undefined;
}

function assertPath(value: unknown, label: string): string {
  if (typeof value !== 'string' || value.trim() === '' || value.includes('\0')) {
    throw new Error(`${label} must be a non-blank string without NUL (${describe(value)})`);
  }
  return value;
}

/** Blank, non-string, or NUL home is ignored. Valid paths are returned unchanged. */
function resolvedHome(home: unknown): string {
  if (typeof home !== 'string' || home.includes('\0') || home.trim() === '') return homedir();
  return home;
}

function optionalSupervisor(supervisor: unknown): string | undefined {
  if (supervisor === undefined) return undefined;
  if (typeof supervisor !== 'string' || supervisor.includes('\0')) {
    throw new Error(`invalid supervisor name: ${describe(supervisor)}`);
  }
  return assertSafeSupervisorName(supervisor);
}

function assertPrompt(value: unknown): string {
  if (typeof value !== 'string' || value.includes('\0')) {
    throw new Error(`prompt must be a string without NUL (${describe(value)})`);
  }
  return value;
}

function assertOverrides(value: unknown): Record<string, unknown> | undefined {
  if (value === undefined || value === null) return undefined;
  return assertRecord(value, 'overrides');
}

function pickWrite(primary: unknown, fallback: unknown): boolean {
  if (typeof primary === 'boolean') return primary;
  if (typeof fallback === 'boolean') return fallback;
  return true;
}

function readEnvValue(env: unknown, key: string): unknown {
  if (!isRecord(env)) return undefined;
  return readOwn(env, key);
}

type RunSession = (this: object, request: SessionTurnRequest) => Promise<unknown>;

function readAdapter(adapter: unknown, requireRunSession: boolean): { adapter: object; name: string; runSession?: RunSession } {
  const record = assertRecord(adapter, 'adapter');
  const name = trimmedNonEmpty(readOwn(record, 'name'));
  if (!name) {
    throw new Error(`adapter.name must be a non-blank string without NUL (${describe(readOwn(record, 'name'))})`);
  }
  const runSession = readOwn(record, 'runSession');
  if (typeof runSession === 'function') {
    return { adapter: record, name, runSession: runSession as RunSession };
  }
  if (runSession !== undefined || requireRunSession) {
    if (runSession !== undefined && typeof runSession !== 'function') {
      throw new Error(`adapter.runSession must be a function (${describe(runSession)})`);
    }
    throw new Error(`harness "${name}" does not support resumable sessions`);
  }
  return { adapter: record, name };
}

function resolveNowIso(factory: unknown): () => string {
  const fn = typeof factory === 'function' ? factory as () => unknown : null;
  return () => {
    let ms: unknown;
    if (fn) {
      try {
        ms = fn();
      } catch {
        ms = undefined;
      }
    }
    const n = typeof ms === 'number' && Number.isFinite(ms) ? ms : Date.now();
    try {
      const d = new Date(n);
      return Number.isNaN(d.getTime()) ? new Date().toISOString() : d.toISOString();
    } catch {
      return new Date().toISOString();
    }
  };
}

function resolveNewId(factory: unknown): () => string {
  const fn = typeof factory === 'function' ? factory as () => unknown : null;
  return () => {
    if (!fn) return randomUUID();
    try {
      const value = fn();
      if (typeof value === 'string' && value.trim() && !value.includes('\0')) return value;
    } catch { /* fall back */ }
    return randomUUID();
  };
}

function asOutcome(value: unknown): Record<string, unknown> {
  if (!isRecord(value)) {
    throw new Error(`supervisor turn returned a malformed outcome (${describe(value)})`);
  }
  return value;
}

async function readContextThresholdFromConfig(path: string): Promise<number | undefined> {
  try {
    const parsed: unknown = JSON.parse(await readFile(path, 'utf8'));
    if (!isRecord(parsed) || !Object.hasOwn(parsed, 'contextThresholdTokens')) return undefined;
    return positiveThreshold(readOwn(parsed, 'contextThresholdTokens'));
  } catch {
    return undefined;
  }
}

async function resolveContextThreshold(
  home: string,
  explicit?: unknown,
  env: unknown = process.env,
  supervisor?: string,
): Promise<number> {
  const fromOption = positiveThreshold(explicit);
  if (fromOption !== undefined) return fromOption;
  const record = isRecord(env) ? env : undefined;
  const fromEnv = record
    ? positiveThreshold(readEnvValue(record, ENV_THRESHOLD_KEYS[0]))
      ?? positiveThreshold(readEnvValue(record, ENV_THRESHOLD_KEYS[1]))
    : undefined;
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
  onNote?: unknown,
  supervisor?: string,
): Promise<void> {
  if (typeof onNote === 'function') {
    try {
      await onNote(line);
    } catch { /* best-effort audit logging, including synchronous throws */ }
    return;
  }
  try {
    const dir = supervisorDir(home, supervisor);
    await mkdir(dir, { recursive: true });
    await appendFile(join(dir, 'supervisor.log'), `${line.replace(/\s+/g, ' ').trim()}\n`);
  } catch { /* best-effort audit logging */ }
}

export function turnLockDir(home: string, supervisor?: string): string {
  return join(supervisorDir(assertPath(home, 'home'), optionalSupervisor(supervisor)), 'supervisor-session.lock');
}

/** One turn at a time across processes. A lock older than the turn budget is discarded. */
export function acquireTurnLock(
  home: string,
  supervisor?: string,
  mkdirFn: typeof mkdirSync = mkdirSync,
): void {
  if (typeof mkdirFn !== 'function') {
    throw new Error(`mkdirFn must be a function (${describe(mkdirFn)})`);
  }
  const dir = turnLockDir(home, supervisor);
  mkdirFn(dirname(dir), { recursive: true });
  try {
    mkdirFn(dir);
    return;
  } catch (err) {
    if (errnoCode(err) !== 'EEXIST') throw err;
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
    if (errnoCode(err) === 'EEXIST') throw new Error('supervisor session turn already in progress');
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
  const opts = assertRecord(options, 'options');
  const home = resolvedHome(readOwn(opts, 'home'));
  const supervisor = optionalSupervisor(readOwn(opts, 'supervisor'));
  const worktree = assertPath(readOwn(opts, 'worktree'), 'worktree');
  const boundAdapter = assertRecord(readOwn(opts, 'adapter'), 'adapter');
  readAdapter(boundAdapter, false);
  const nowIso = resolveNowIso(readOwn(opts, 'now'));
  const newId = resolveNewId(readOwn(opts, 'newId'));
  let inFlight = false;

  async function startOrResume(): Promise<{ session: SupervisorSession; resumed: boolean }> {
    const { name } = readAdapter(boundAdapter, false);
    const existing = await loadSupervisorSession(home, supervisor);
    if (existing) return { session: existing, resumed: true };
    const created: SupervisorSession = {
      sessionId: newId(),
      lastTurnAt: null,
      status: 'idle',
      createdAt: nowIso(),
      turnCount: 0,
      harness: name,
      model: trimmedNonEmpty(readOwn(opts, 'model')) ?? '',
      lastError: null,
    };
    await saveSupervisorSession(home, created, supervisor);
    return { session: created, resumed: false };
  }

  return {
    startOrResume,

    async willStartFreshSession() {
      const { name } = readAdapter(boundAdapter, false);
      const session = await loadSupervisorSession(home, supervisor);
      if (!session) return true;
      const turnCount = nonNegativeFinite(session.turnCount);
      if (turnCount === 0) return true;
      if (session.harness !== name) return true;
      const threshold = await resolveContextThreshold(home, readOwn(opts, 'contextThresholdTokens'), readOwn(opts, 'env'), supervisor);
      const contextTokens = nonNegativeFinite(session.contextTokens);
      return contextTokens > threshold;
    },

    async sendTurn(prompt, overrides) {
      if (inFlight) throw new Error('supervisor session turn already in progress');
      const safePrompt = assertPrompt(prompt);
      const overrideRecord = assertOverrides(overrides);
      const { name, runSession } = readAdapter(boundAdapter, true);
      if (typeof runSession !== 'function') {
        throw new Error(`harness "${name}" does not support resumable sessions`);
      }
      inFlight = true;
      let current: SupervisorSession | null = null;
      let locked = false;
      try {
        acquireTurnLock(home, supervisor);
        locked = true;
        const threshold = await resolveContextThreshold(
          home,
          readOwn(opts, 'contextThresholdTokens'),
          readOwn(opts, 'env'),
          supervisor,
        );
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
        const harnessChanged = session.turnCount > 0 && session.harness !== name;
        const contextExceeded = session.turnCount > 0 && contextTokens > threshold;
        const model = trimmedNonEmpty(overrideRecord ? readOwn(overrideRecord, 'model') : undefined)
          ?? trimmedNonEmpty(readOwn(opts, 'model'))
          ?? '';
        const effort = trimmedNonEmpty(overrideRecord ? readOwn(overrideRecord, 'effort') : undefined)
          ?? trimmedNonEmpty(readOwn(opts, 'effort'));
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
            harness: name,
            model,
            lastError: null,
            contextTokens: 0,
          };
          resumed = false;
        }
        current = session;
        const shouldResume = session.turnCount > 0;
        session.status = 'running';
        session.harness = name;
        session.model = model;
        await saveSupervisorSession(home, session, supervisor);

        const outcome = asOutcome(await runSession.call(boundAdapter, {
          sessionId: session.sessionId,
          resume: shouldResume,
          prompt: safePrompt,
          worktree,
          write: pickWrite(
            overrideRecord ? readOwn(overrideRecord, 'write') : undefined,
            readOwn(opts, 'write'),
          ),
          model,
          effort,
          timeoutSec: positiveTimeoutSec(overrideRecord ? readOwn(overrideRecord, 'timeoutSec') : undefined)
            ?? positiveTimeoutSec(readOwn(opts, 'timeoutSec'))
            ?? 300,
          role: 'supervisor',
        }));

        session.lastTurnAt = nowIso();
        const nextSessionId = trimmedNonEmpty(readOwn(outcome, 'sessionId'));
        if (nextSessionId) session.sessionId = nextSessionId;
        if (readOwn(outcome, 'ok')) {
          session.status = 'idle';
          session.turnCount = nonNegativeFinite(session.turnCount) + 1;
          session.lastError = null;
          session.contextTokens = nonNegativeFinite(contextTokensFromUsage(readOwn(outcome, 'tokens') as SessionTurnOutcome['tokens']));
        } else {
          session.status = 'error';
          session.lastError = trimmedNonEmpty(readOwn(outcome, 'error')) ?? 'supervisor turn failed';
        }
        await saveSupervisorSession(home, session, supervisor);
        if (rotatedFrom) {
          const detail = rotatedFrom.reason === 'harness'
            ? `reason=harness oldHarness=${rotatedFrom.oldHarness} newHarness=${name}`
            : `size=${rotatedFrom.contextTokens} threshold=${threshold}`;
          await logRotation(
            home,
            `supervisor session rotated: old=${rotatedFrom.sessionId} new=${session.sessionId} ${detail}`,
            readOwn(opts, 'onNote'),
            supervisor,
          );
        }
        return { session: { ...session }, outcome: outcome as SessionTurnOutcome, resumed, rotated: rotatedFrom !== null };
      } catch (err) {
        if (current) {
          current.status = 'error';
          current.lastTurnAt = nowIso();
          current.lastError = errorText(err);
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
  const opts = assertRecord(options, 'options');
  const prompt = assertPrompt(readOwn(opts, 'prompt'));
  const runner = createSupervisorSessionRunner(options);
  return runner.sendTurn(prompt);
}

export async function resetSupervisorSession(home: unknown = homedir(), supervisor?: unknown): Promise<void> {
  await clearSupervisorSession(resolvedHome(home), optionalSupervisor(supervisor));
}
