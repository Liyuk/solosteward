import { createHarness, quotaDecision, type UsageProbe } from '../harness.ts';
import { recordIntervention } from '../interventions.ts';
import { oneLine } from '../redact.ts';
import { appendSchedLogEvent, resolveSupervisorForSlug, type LaneState, type ProjectState } from '../registry.ts';
import { selectLaneProfile } from '../routing.ts';
import { openSupervisorInbox, type SupervisorInbox } from '../supervisor-inbox.ts';
import { blockedNote, hasLabel, hasStateLabel } from './helpers.ts';
import type { IssueCard, LaneCycleDeps, LaneForge } from './types.ts';

const MAX_DATE_MS = 8.64e15;
const USAGE_CACHE_MS = 5 * 60 * 1000;

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function readOwn(record: object, key: string): unknown {
  try {
    return (record as Record<string, unknown>)[key];
  } catch {
    return undefined;
  }
}

function writeOwn(record: object, key: string, value: unknown): void {
  try {
    (record as Record<string, unknown>)[key] = value;
  } catch {
    // Hostile setters must not surface TypeError into a lane cycle.
  }
}

function deleteOwn(record: object, key: string): void {
  try {
    delete (record as Record<string, unknown>)[key];
  } catch {
    // Hostile objects must not surface TypeError into a lane cycle.
  }
}

function describe(value: unknown): string {
  try {
    if (typeof value === 'string') return value;
    if (typeof value === 'symbol') return Symbol.prototype.toString.call(value);
    if (value === null) return 'null';
    if (value === undefined) return 'undefined';
    if (typeof value === 'number') return Number.isFinite(value) ? String(value) : 'number';
    if (typeof value === 'boolean' || typeof value === 'bigint') return String(value);
    return Object.prototype.toString.call(value);
  } catch {
    return 'unknown';
  }
}

function errorText(err: unknown): string {
  try {
    if (err instanceof Error) {
      const message = err.message;
      if (typeof message === 'string' && message) return message;
    }
  } catch {
    return 'unknown';
  }
  return describe(err);
}

function isOperationalError(err: unknown): err is Error {
  return err instanceof Error && !(err instanceof TypeError) && !(err instanceof RangeError);
}

function positiveIssue(value: unknown): number | undefined {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value <= 0) return undefined;
  return value;
}

/** Non-blank strings without NUL. Blank and non-strings are unusable; the original text is preserved. */
function usableString(value: unknown): string | undefined {
  if (typeof value !== 'string' || value.includes('\0') || value.trim() === '') return undefined;
  return value;
}

function stringList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  try {
    const out: string[] = [];
    for (const item of value) {
      if (typeof item === 'string') out.push(item);
    }
    return out;
  } catch {
    return [];
  }
}

function finiteTimestamp(value: unknown): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value) || Math.abs(value) > MAX_DATE_MS) return undefined;
  try {
    const date = new Date(value);
    return Number.isFinite(date.getTime()) ? value : undefined;
  } catch {
    return undefined;
  }
}

function toIsoTimestamp(now: unknown): string | undefined {
  const ms = finiteTimestamp(now);
  if (ms === undefined) return undefined;
  try {
    return new Date(ms).toISOString();
  } catch {
    return undefined;
  }
}

function isoFromMs(ms: number): string {
  try {
    return new Date(ms).toISOString();
  } catch {
    return new Date().toISOString();
  }
}

function clockNow(nowMs: unknown): number {
  if (typeof nowMs !== 'function') return Date.now();
  try {
    const raw: unknown = Reflect.apply(nowMs, undefined, []);
    const ms = finiteTimestamp(raw);
    if (ms !== undefined) return ms;
  } catch {
    // Throwing or non-finite clocks fall back to the wall clock.
  }
  return Date.now();
}

function safeClock(nowMs: unknown): () => number {
  return () => clockNow(nowMs);
}

function safeLog(log: unknown): (line: string) => void {
  if (typeof log !== 'function') return () => {};
  return (line: string) => {
    try {
      Reflect.apply(log, undefined, [line]);
    } catch {
      // Logging must not stall claiming or quota checks.
    }
  };
}

function parseTime(value: unknown): number {
  if (typeof value !== 'string' || value.includes('\0')) return NaN;
  const parsed = Date.parse(value);
  return typeof parsed === 'number' && Number.isFinite(parsed) ? parsed : NaN;
}

function finiteOr(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

function finiteOrNull(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function optionalText(value: unknown): string | null {
  return typeof value === 'string' && !value.includes('\0') ? value : null;
}

function sanitizeProbe(value: unknown): UsageProbe | null {
  if (!isRecord(value)) return null;
  return {
    fiveHourRemaining: finiteOrNull(readOwn(value, 'fiveHourRemaining')),
    weeklyRemaining: finiteOrNull(readOwn(value, 'weeklyRemaining')),
    fiveHourReset: optionalText(readOwn(value, 'fiveHourReset')),
    weeklyReset: optionalText(readOwn(value, 'weeklyReset')),
  };
}

function normalizeReason(reason: unknown): string {
  if (typeof reason !== 'string') return 'blocked';
  return oneLine(reason.replace(/\0/g, ' ')) || 'blocked';
}

function blockCategory(value: unknown): 'liveness' | 'decision' {
  return value === 'decision' ? 'decision' : 'liveness';
}

function laneLabel(lane: object): string {
  const id = readOwn(lane, 'id');
  if (typeof id === 'string' && !id.includes('\0')) return id;
  if (typeof id === 'number' && Number.isFinite(id)) return String(id);
  return '?';
}

function asArray(value: unknown): unknown[] | undefined {
  return Array.isArray(value) ? value : undefined;
}

async function invoke(target: unknown, key: string, args: unknown[], rethrowOperational: boolean): Promise<void> {
  if (!isRecord(target)) return;
  const fn = readOwn(target, key);
  if (typeof fn !== 'function') return;
  try {
    await Reflect.apply(fn, target, args);
  } catch (err) {
    if (rethrowOperational && isOperationalError(err)) throw err;
  }
}

function resetLane(lane: object): void {
  writeOwn(lane, 'issue', null);
  writeOwn(lane, 'title', '');
  writeOwn(lane, 'stage', 'idle');
  writeOwn(lane, 'fixRound', 0);
  writeOwn(lane, 'failedRounds', 0);
  writeOwn(lane, 'startedAt', null);
  writeOwn(lane, 'alive', false);
  writeOwn(lane, 'pr', null);
  writeOwn(lane, 'head', null);
  writeOwn(lane, 'reviewedHead', null);
  writeOwn(lane, 'writerRunId', null);
  writeOwn(lane, 'reviewRunId', null);
  writeOwn(lane, 'tokens', []);
  writeOwn(lane, 'ciReruns', 0);
  writeOwn(lane, 'ciRerunHead', null);
  deleteOwn(lane, 'lastFailure');
  deleteOwn(lane, 'failureSigs');
  deleteOwn(lane, 'lastLocalCheck');
  deleteOwn(lane, 'profile');
}

function assignInner(lane: unknown, issue: unknown, now: unknown): void {
  if (!isRecord(lane) || !isRecord(issue)) return;
  const number = positiveIssue(readOwn(issue, 'number'));
  const stamp = usableString(now);
  if (number === undefined || stamp === undefined) return;
  const titleRaw = readOwn(issue, 'title');
  const title = typeof titleRaw === 'string' ? titleRaw : '';
  const labels = stringList(readOwn(issue, 'labels'));
  writeOwn(lane, 'issue', number);
  writeOwn(lane, 'title', title);
  writeOwn(lane, 'stage', 'implement');
  writeOwn(lane, 'fixRound', 0);
  writeOwn(lane, 'failedRounds', 0);
  writeOwn(lane, 'profile', selectLaneProfile({ labels, failedRounds: 0 }));
  writeOwn(lane, 'startedAt', stamp);
  writeOwn(lane, 'lastLog', `claimed #${number}`);
  writeOwn(lane, 'alive', false);
  writeOwn(lane, 'pr', null);
  writeOwn(lane, 'head', null);
  writeOwn(lane, 'reviewedHead', null);
  writeOwn(lane, 'writerRunId', null);
  writeOwn(lane, 'reviewRunId', null);
  writeOwn(lane, 'tokens', []);
  writeOwn(lane, 'ciReruns', 0);
  writeOwn(lane, 'ciRerunHead', null);
  deleteOwn(lane, 'lastFailure');
  deleteOwn(lane, 'failureSigs');
  deleteOwn(lane, 'lastLocalCheck');
}

export function assign(lane: LaneState, issue: IssueCard, now: string): void {
  try {
    assignInner(lane, issue, now);
  } catch (err) {
    if (isOperationalError(err)) throw err;
  }
}

export async function release(forge: LaneForge, lane: LaneState): Promise<void> {
  try {
    if (!isRecord(lane)) return;
    const issue = positiveIssue(readOwn(lane, 'issue'));
    if (issue !== undefined) {
      await invoke(forge, 'removeLabels', [issue, ['ss:wip']], false);
      await invoke(forge, 'removeLabels', [issue, ['rt:wip']], false);
    }
    resetLane(lane);
  } catch (err) {
    if (isOperationalError(err)) throw err;
  }
}

function enqueueBlock(
  inbox: unknown,
  input: { issue: number; reason: string; createdAt: string | undefined; slug: unknown; laneId: unknown; title: unknown },
): void {
  if (!isRecord(inbox)) return;
  const enqueue = readOwn(inbox, 'enqueue');
  if (typeof enqueue !== 'function') return;
  const payload: Record<string, unknown> = {
    kind: 'block',
    issue: input.issue,
    reason: input.reason,
    createdAt: input.createdAt,
  };
  const slug = usableString(input.slug);
  if (slug) payload.slug = slug;
  const laneId = usableString(input.laneId);
  if (laneId) payload.laneId = laneId;
  if (typeof input.title === 'string') payload.title = input.title;
  try {
    Reflect.apply(enqueue, inbox, [payload]);
  } catch (err) {
    if (isOperationalError(err)) throw err;
  }
}

export async function block(
  forge: LaneForge,
  lane: LaneState,
  reason: string,
  inbox?: SupervisorInbox,
  slug?: string,
  now?: number,
  stateDir?: string,
  category: 'liveness' | 'decision' = 'liveness',
): Promise<void> {
  try {
    if (!isRecord(lane)) return;
    const normalizedReason = normalizeReason(reason);
    writeOwn(lane, 'lastLog', normalizedReason);
    writeOwn(lane, 'stage', 'blocked');
    const issue = positiveIssue(readOwn(lane, 'issue'));
    if (issue !== undefined) {
      await invoke(forge, 'addLabels', [issue, ['ss:blocked']], true);
      for (const label of ['ss:wip', 'ss:go', 'rt:wip', 'rt:go']) {
        await invoke(forge, 'removeLabels', [issue, [label]], false);
      }
      await invoke(forge, 'comment', [issue, blockedNote(normalizedReason)], true);
      const at = toIsoTimestamp(now);
      enqueueBlock(inbox, {
        issue,
        reason: normalizedReason,
        createdAt: at,
        slug,
        laneId: readOwn(lane, 'id'),
        title: readOwn(lane, 'title'),
      });
      const dir = usableString(stateDir);
      if (dir) {
        recordIntervention({
          stateDir: dir,
          category: blockCategory(category),
          ref: `#${issue}`,
          reason: normalizedReason,
          source: 'self',
          kind: 'pause',
          internalized: 'no',
          at,
        });
      }
    }
    resetLane(lane);
  } catch (err) {
    if (isOperationalError(err)) throw err;
  }
}

export async function resolveCycleInbox(
  deps: Pick<LaneCycleDeps, 'inbox' | 'home' | 'slug' | 'now'>,
): Promise<SupervisorInbox | undefined> {
  try {
    if (!isRecord(deps)) return undefined;
    const inbox = readOwn(deps, 'inbox');
    if (isRecord(inbox)) return inbox as SupervisorInbox;
    const home = usableString(readOwn(deps, 'home'));
    if (!home) return undefined;
    const slug = usableString(readOwn(deps, 'slug'));
    let supervisor: string | undefined;
    if (slug) {
      try {
        const resolved = await resolveSupervisorForSlug(home, slug);
        if (typeof resolved === 'string' && resolved.trim() !== '' && !resolved.includes('\0')) supervisor = resolved;
      } catch (err) {
        if (isOperationalError(err)) supervisor = undefined;
      }
    }
    const nowFn = readOwn(deps, 'now');
    const options: { now?: () => number; supervisor?: string } = {};
    if (typeof nowFn === 'function') options.now = safeClock(nowFn);
    if (supervisor) options.supervisor = supervisor;
    return openSupervisorInbox(home, options);
  } catch (err) {
    if (isOperationalError(err)) return undefined;
    return undefined;
  }
}

function clearPause(state: object): void {
  writeOwn(state, 'pauseReason', null);
  writeOwn(state, 'pauseUntil', null);
}

function markProbeFailure(state: object, log: (line: string) => void, detail: string): boolean {
  const reason = oneLine(`usage probe failed: ${detail}`, 240) || 'usage probe failed';
  writeOwn(state, 'pauseReason', reason);
  writeOwn(state, 'usageCheckedAt', null);
  writeOwn(state, 'usageCache', null);
  log(reason);
  return true;
}

async function invokeUsage(makeHarness: unknown, role: unknown, deps: object, config: object): Promise<unknown> {
  if (typeof makeHarness !== 'function' || !isRecord(role)) throw new Error('usage adapter unavailable');
  const spawn = readOwn(deps, 'spawn');
  const env = readOwn(deps, 'env');
  const adapter: unknown = await Reflect.apply(makeHarness, undefined, [{
    role,
    spawn: typeof spawn === 'function' ? spawn : undefined,
    sensitivePaths: stringList(readOwn(config, 'sensitivePaths')),
    env: isRecord(env) ? env : undefined,
  }]);
  if (adapter == null || typeof adapter === 'symbol') throw new Error('usage adapter missing');
  if (typeof adapter !== 'object' && typeof adapter !== 'function') return null;
  const usage = readOwn(adapter, 'usage');
  if (typeof usage !== 'function') return null;
  return await Reflect.apply(usage, adapter, []);
}

function harnessFactory(deps: object): unknown {
  try {
    if (!Object.prototype.hasOwnProperty.call(deps, 'createHarness') && !('createHarness' in deps)) {
      return createHarness;
    }
  } catch {
    return undefined;
  }
  let value: unknown;
  try {
    value = (deps as Record<string, unknown>).createHarness;
  } catch {
    return undefined;
  }
  return value === undefined ? createHarness : value;
}

export async function applyQuota(deps: LaneCycleDeps, nowMs: () => number, log: (line: string) => void): Promise<boolean> {
  try {
    if (!isRecord(deps)) return true;
    const state = readOwn(deps, 'state');
    if (!isRecord(state)) return true;
    const config = readOwn(deps, 'config');
    const write = safeLog(log);
    const now = clockNow(nowMs);
    const pauseUntilMs = parseTime(readOwn(state, 'pauseUntil'));
    if (Number.isFinite(pauseUntilMs) && pauseUntilMs > now) return true;

    const checkedMs = parseTime(readOwn(state, 'usageCheckedAt'));
    const fresh = Number.isFinite(checkedMs) && checkedMs <= now && now - checkedMs < USAGE_CACHE_MS;
    let probe: UsageProbe | null = null;
    if (fresh) {
      probe = sanitizeProbe(readOwn(state, 'usageCache'));
    } else {
      if (!isRecord(config)) return markProbeFailure(state, write, 'config unavailable');
      const roles = readOwn(config, 'roles');
      if (!isRecord(roles)) return markProbeFailure(state, write, 'config.roles unavailable');
      const makeHarness = harnessFactory(deps);
      if (typeof makeHarness !== 'function') return markProbeFailure(state, write, 'createHarness unavailable');
      try {
        probe = sanitizeProbe(await invokeUsage(makeHarness, readOwn(roles, 'implementer'), deps, config));
      } catch (err) {
        return markProbeFailure(state, write, errorText(err));
      }
      writeOwn(state, 'usageCache', probe);
      writeOwn(state, 'usageCheckedAt', isoFromMs(now));
    }
    if (!probe) {
      clearPause(state);
      return false;
    }
    if (!isRecord(config)) return markProbeFailure(state, write, 'config unavailable');
    const limits = {
      fiveHourMin: finiteOr(readOwn(config, 'quotaFiveHourMin'), Number.POSITIVE_INFINITY),
      weeklyMin: finiteOr(readOwn(config, 'quotaWeeklyMin'), Number.POSITIVE_INFINITY),
    };
    let decision: { pause?: unknown; until?: unknown; reason?: unknown };
    try {
      decision = quotaDecision(probe, limits, now);
    } catch (err) {
      return markProbeFailure(state, write, errorText(err));
    }
    if (!isRecord(decision) || decision.pause !== true) {
      clearPause(state);
      return false;
    }
    const decisionReason = typeof decision.reason === 'string' ? decision.reason : 'usage limit';
    const chain = readOwn(config, 'fallbackChain');
    const makeHarness = harnessFactory(deps);
    if (Array.isArray(chain) && chain.length && typeof makeHarness === 'function') {
      for (const entry of chain) {
        if (!isRecord(entry)) continue;
        try {
          const fbRaw = await invokeUsage(makeHarness, entry, deps, config);
          if (fbRaw != null && !isRecord(fbRaw)) continue;
          const fbProbe = fbRaw == null ? null : sanitizeProbe(fbRaw);
          const fbDecision = quotaDecision(fbProbe, limits, now);
          if (!isRecord(fbDecision) || fbDecision.pause !== true) {
            write(`quota pause bypassed via fallbackChain (${decisionReason})`);
            clearPause(state);
            return false;
          }
        } catch {
          // Ignore broken fallback probes and check the next candidate.
        }
      }
    }
    const reason = `quota pause: ${decisionReason}`;
    if (readOwn(state, 'pauseReason') !== reason) write(reason);
    writeOwn(state, 'pauseReason', reason);
    const until = optionalText(decision.until);
    writeOwn(state, 'pauseUntil', until);
    return true;
  } catch (err) {
    if (isOperationalError(err)) throw err;
    return true;
  }
}

function laneIssue(lane: unknown): number | null | undefined {
  if (!isRecord(lane)) return undefined;
  const issue = readOwn(lane, 'issue');
  if (issue == null) return null;
  return positiveIssue(issue);
}

function heldIssues(lanes: unknown): Set<number> {
  const held = new Set<number>();
  const rows = asArray(lanes);
  if (!rows) return held;
  for (const lane of rows) {
    const issue = laneIssue(lane);
    if (typeof issue === 'number') held.add(issue);
  }
  return held;
}

function isFreeLane(lane: unknown): lane is Record<string, unknown> {
  return laneIssue(lane) === null;
}

function safeHasState(issue: object, tag: string): boolean {
  try {
    return hasStateLabel(issue as IssueCard, tag);
  } catch {
    return false;
  }
}

function hasPending(inbox: unknown, issue: number, slug: unknown): boolean {
  if (!isRecord(inbox)) return false;
  const fn = readOwn(inbox, 'hasPending');
  if (typeof fn !== 'function') return false;
  const safeSlug = usableString(slug);
  try {
    return Boolean(Reflect.apply(fn, inbox, [issue, safeSlug]));
  } catch {
    return true;
  }
}

function blockedForClaim(issue: object, inbox: unknown, slug: unknown): boolean {
  return safeHasState(issue, 'blocked')
    || safeHasState(issue, 'ask')
    || safeHasState(issue, 'requirement')
    || safeHasState(issue, 'hold')
    || safeHasState(issue, 'deferred')
    || hasPending(inbox, positiveIssue(readOwn(issue, 'number')) ?? 0, slug);
}

function labelsWithWip(issue: object): string[] {
  const labels = readOwn(issue, 'labels');
  const base = Array.isArray(labels) ? stringList(labels) : [];
  return [...base, 'ss:wip'];
}

export async function adoptOrphans(
  _forge: LaneForge,
  state: ProjectState,
  issues: IssueCard[],
  now: string,
  inbox?: SupervisorInbox,
  slug?: string,
): Promise<void> {
  try {
    if (!isRecord(state) || !usableString(now)) return;
    const lanes = asArray(readOwn(state, 'lanes'));
    const rows = asArray(issues);
    if (!lanes || !rows) return;
    const held = heldIssues(lanes);
    for (const issue of rows) {
      if (!isRecord(issue) || readOwn(issue, 'state') === 'closed') continue;
      if (!safeHasState(issue, 'wip') || !safeHasState(issue, 'go')) continue;
      const number = positiveIssue(readOwn(issue, 'number'));
      if (number === undefined || blockedForClaim(issue, inbox, slug) || held.has(number)) continue;
      const free = lanes.find((lane) => isFreeLane(lane));
      if (!free || !isRecord(free)) return;
      assign(free as LaneState, issue as IssueCard, now);
      let wipLabel = 'ss:wip';
      try {
        wipLabel = hasLabel(issue as IssueCard, 'ss:wip') ? 'ss:wip' : 'rt:wip';
      } catch {
        wipLabel = 'ss:wip';
      }
      writeOwn(free, 'lastLog', `resumed #${number} from ${wipLabel}`);
      held.add(number);
    }
  } catch (err) {
    if (isOperationalError(err)) throw err;
  }
}

async function recordClaim(home: unknown, slug: unknown, now: string, worker: number, slot: number): Promise<void> {
  const safeHome = usableString(home);
  const safeSlug = usableString(slug);
  if (!safeHome || !safeSlug) return;
  try {
    await appendSchedLogEvent(safeHome, safeSlug, {
      kind: 'spawn',
      at: now,
      worker,
      slot,
    });
  } catch {
    // Best-effort telemetry: never block claiming or fail a lane cycle.
  }
}

export async function claimFree(
  forge: LaneForge,
  state: ProjectState,
  issues: IssueCard[],
  now: string,
  log: (line: string) => void,
  inbox?: SupervisorInbox,
  slug?: string,
  home?: string,
): Promise<void> {
  try {
    const write = safeLog(log);
    if (!isRecord(state) || !usableString(now)) return;
    const lanes = asArray(readOwn(state, 'lanes'));
    const rows = asArray(issues);
    if (!lanes || !rows) return;
    if (!isRecord(forge) || typeof readOwn(forge, 'addLabels') !== 'function') {
      write('claim skipped: forge.addLabels unavailable');
      return;
    }
    const held = heldIssues(lanes);
    for (const issue of rows) {
      if (!isRecord(issue) || readOwn(issue, 'state') === 'closed') continue;
      if (!safeHasState(issue, 'go') || safeHasState(issue, 'wip')) continue;
      const number = positiveIssue(readOwn(issue, 'number'));
      if (number === undefined || blockedForClaim(issue, inbox, slug) || held.has(number)) continue;
      const slot = lanes.findIndex((lane) => isFreeLane(lane));
      if (slot === -1) return;
      const free = lanes[slot];
      if (!isRecord(free)) return;
      try {
        await Reflect.apply(readOwn(forge, 'addLabels') as (...args: unknown[]) => unknown, forge, [number, ['ss:wip']]);
      } catch (err) {
        write(oneLine(`lane ${laneLabel(free)} failed to claim #${number}: ${errorText(err)}`) || 'claim failed');
        continue;
      }
      writeOwn(issue, 'labels', labelsWithWip(issue));
      assign(free as LaneState, issue as IssueCard, now);
      held.add(number);
      write(`lane ${laneLabel(free)} claimed #${number}`);
      await recordClaim(home, slug, now, number, slot);
    }
  } catch (err) {
    if (isOperationalError(err)) throw err;
  }
}
