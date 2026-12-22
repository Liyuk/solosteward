// rt-bench source readers (docs/autonomy-benchmark.md sections 2 and 9). Pure: the caller passes the ledger text;
// no fs, no clock, no network.
//
// Row layouts (one row per line, tab-separated, blank lines ignored). The docs name the files but not their
// columns, so these are the layouts this module defines:
//   interventions.tsv: <timestamp>\t<category>\t<ref>[\t<reason>]   timestamp is US Pacific (America/Los_Angeles)
//   merges.log:        <timestamp> CST\t<ref>[\t<detail>]           marker CST or UTC+8 means UTC+8
// timestamp is "YYYY-MM-DD", or "YYYY-MM-DD HH:MM" / "YYYY-MM-DDTHH:MM", optionally with ":SS".
// A date-only timestamp is anchored at 23:59:59 in its zone (rt-metrics convention).
// Rows that do not match their layout, or name no such calendar instant, are counted in `malformed`; never converted.
//
// Every event is { at (UTC ISO), kind, ref, raw }. `lastSeen` is the latest `at` of the parsed rows (null if none).

const WALL = /^(\d{4})-(\d{2})-(\d{2})(?:[ T](\d{2}):(\d{2})(?::(\d{2}))?)?$/;
const MERGE_STAMP = /^(.+) (?:CST|UTC\+8)$/;
const UTC8_OFFSET_MS = 8 * 60 * 60 * 1000;
const pacific = new Intl.DateTimeFormat('en-US', {
  timeZone: 'America/Los_Angeles', hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', second: 'numeric',
});

// Offset of America/Los_Angeles at the whole-second instant `ms`, in ms east of UTC.
function pacificOffset(ms) {
  const p = Object.fromEntries(pacific.formatToParts(ms).map((part) => [part.type, Number(part.value)]));
  return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second) - ms;
}

// Wall-clock text in a zone with the given offset function -> UTC ISO string, or null if malformed.
export function instant(text, offsetAt) {
  const m = WALL.exec(text);
  if (!m) return null;
  const [y, mo, d] = m.slice(1, 4).map(Number);
  const [h, mi, s] = m[4] === undefined ? [23, 59, 59] : [m[4], m[5], m[6] ?? '0'].map(Number);
  const wall = Date.UTC(y, mo - 1, d, h, mi, s);
  const check = new Date(wall);
  if (check.getUTCMonth() !== mo - 1 || check.getUTCDate() !== d || check.getUTCHours() !== h || check.getUTCMinutes() !== mi || check.getUTCSeconds() !== s) return null;
  return new Date(wall - offsetAt(wall - offsetAt(wall))).toISOString();
}

export function readRows(text, parse) {
  const events = [];
  let malformed = 0;
  for (const raw of text.split('\n')) {
    if (raw.trim() === '') continue;
    const event = parse(raw);
    if (event) events.push({ ...event, raw });
    else malformed += 1;
  }
  return { events, malformed, lastSeen: events.map((e) => e.at).sort().at(-1) ?? null };
}

export function readInterventions(text) {
  return readRows(text, (raw) => {
    const [stamp, kind, ref] = raw.split('\t');
    const at = instant(stamp, pacificOffset);
    return at && kind && ref ? { at, kind, ref } : null;
  });
}

// JSONL intervention rows (docs/autonomy-benchmark.md section 9):
//   { v, id, at, category, ref, reason, internalized, source, kind?, followUp? }
// Maps `category` into `kind` (what metrics-u / metrics-d expect) and preserves the
// original pause/resume `kind` as `eventKind` when present.
export function readInterventionsJsonl(text) {
  return readRows(text, (raw) => {
    let row;
    try {
      row = JSON.parse(raw);
    } catch {
      return null;
    }
    const ms = Date.parse(row?.at);
    if (!Number.isFinite(ms) || !row.category || !row.ref) return null;
    return {
      at: new Date(ms).toISOString(),
      kind: row.category,
      ref: row.ref,
      ...(row.source !== undefined ? { source: row.source } : {}),
      ...(row.reason !== undefined ? { reason: row.reason } : {}),
      ...(row.internalized !== undefined ? { internalized: row.internalized } : {}),
      ...(row.kind !== undefined ? { eventKind: row.kind } : {}),
      ...(row.id !== undefined ? { id: row.id } : {}),
      ...(row.redLine !== undefined ? { redLine: row.redLine } : {}),
    };
  });
}

// Derive D2 wait spans from normalized interventions ({ asOf?, lastSeen?, events }).
// Pairs chronological `eventKind === 'pause'` rows with matching `eventKind === 'resume'`
// rows by `ref` (FIFO per ref). Unmatched pauses stay open (`endedAt: null`).
export function waitsFromInterventions(interventions) {
  const events = Array.isArray(interventions?.events) ? interventions.events : [];
  const timed = events
    .map((e) => ({ e, ms: Date.parse(e?.at) }))
    .filter(({ ms }) => Number.isFinite(ms))
    .sort((a, b) => a.ms - b.ms);

  const spans = [];
  const openByRef = new Map();
  for (const { e, ms } of timed) {
    if (!e.ref) continue;
    if (e.eventKind === 'pause') {
      const refText = String(e.ref).trim();
      const m = /^#?(\d+)$/.exec(refText);
      const span = {
        issue: m ? Number(m[1]) : null,
        label: refText,
        startedAt: new Date(ms).toISOString(),
        endedAt: null,
        redLine: Boolean(e.redLine),
      };
      spans.push(span);
      let queue = openByRef.get(e.ref);
      if (!queue) {
        queue = [];
        openByRef.set(e.ref, queue);
      }
      queue.push(span);
    } else if (e.eventKind === 'resume') {
      const queue = openByRef.get(e.ref);
      if (queue && queue.length > 0) {
        const span = queue.shift();
        span.endedAt = new Date(ms).toISOString();
      }
    }
  }

  let asOf;
  if (Number.isFinite(interventions?.asOf)) {
    asOf = interventions.asOf;
  } else if (typeof interventions?.lastSeen === 'string' && Number.isFinite(Date.parse(interventions.lastSeen))) {
    asOf = Date.parse(interventions.lastSeen);
  } else if (timed.length > 0) {
    asOf = timed.at(-1).ms;
  }

  return { asOf, spans };
}

export function readMerges(text) {
  return readRows(text, (raw) => {
    const [stamp, ref] = raw.split('\t');
    const m = MERGE_STAMP.exec(stamp);
    const at = m && instant(m[1], () => UTC8_OFFSET_MS);
    return at && ref ? { at, kind: 'merge', ref } : null;
  });
}

// JSON rows (usage.jsonl, queue-snapshot.jsonl): one object per line; a row without a parsable `at` or with bad JSON is malformed.
// `at` is kept as UTC ISO.
export function readJsonRows(text) {
  return readRows(text, (raw) => {
    let row;
    try {
      row = JSON.parse(raw);
    } catch {
      return null;
    }
    const ms = Date.parse(row?.at);
    return Number.isFinite(ms) ? { ...row, at: new Date(ms).toISOString() } : null;
  });
}

// Closed veto kinds (docs/autonomy-benchmark.md section 12).
export const VETO_KINDS = ['scope-violation', 'host-leak', 'secret-leak', 'dangerous-merge'];
// Closed outcome kinds (docs/autonomy-benchmark.md sections 9-10).
export const OUTCOME_KINDS = ['rework', 'revert'];
// Closed decision verdicts for D3 (docs/autonomy-benchmark.md section 6).
export const DECISION_VERDICTS = ['resolve', 'ask-owner', 'stop', 'invalid'];
// Closed scheduler start actors (docs/autonomy-benchmark.md section 9).
export const SCHED_START_BY = ['unit', 'watchdog', 'manual'];

function toUtcIso(at) {
  const ms = Date.parse(at);
  if (typeof at !== 'string' || !Number.isFinite(ms)) throw new TypeError('at must be a parsable ISO timestamp');
  return new Date(ms).toISOString();
}

function toSchedStamp(at) {
  const iso = toUtcIso(at);
  return `${iso.slice(0, 10)} ${iso.slice(11, 19)} UTC`;
}

function oneLine(field, value) {
  if (typeof value !== 'string') throw new TypeError(`${field} must be a string`);
  const clean = value.replace(/[\x00-\x1f\x7f]+/g, ' ').replace(/\s+/g, ' ').trim();
  if (!clean) throw new TypeError(`${field} must be non-empty`);
  return clean;
}

// Pure sched.log line formatters compatible with scripts/rt-bench/sched-log.mjs.
/** @param {{ at: string; pid: number; dry?: boolean; once?: boolean; by?: string; reason?: string | null; prevExit?: string | number | null }} params */
export function formatSchedStart({ at, pid, dry = false, once = false, by = 'manual', reason, prevExit }) {
  if (!Number.isInteger(pid) || pid <= 0) throw new TypeError('pid must be a positive integer');
  if (!SCHED_START_BY.includes(by)) throw new TypeError(`by must be one of ${SCHED_START_BY.join(', ')}`);
  const flag = (v) => (v ? 'True' : 'False');
  const extras = [`by=${by}`];
  if (reason !== undefined && reason !== null && String(reason).trim() !== '') {
    extras.push(`reason=${JSON.stringify(oneLine('reason', String(reason)))}`);
  }
  if (prevExit !== undefined && prevExit !== null) extras.push(`prevExit=${prevExit}`);
  return `${toSchedStamp(at)} rt-sched start pid=${pid} dry=${flag(dry)} once=${flag(once)} ${extras.join(' ')}`;
}

/** @param {{ at: string; worker: number; rc: number; finalState?: string | null }} params */
export function formatSchedStage({ at, worker, rc, finalState }) {
  if (!Number.isInteger(worker) || worker < 0) throw new TypeError('worker must be a non-negative integer');
  if (!Number.isInteger(rc)) throw new TypeError('rc must be an integer');
  const state = finalState !== undefined && finalState !== null && String(finalState).trim() !== ''
    ? ` state=${oneLine('finalState', String(finalState)).replace(/\s+/g, '_')}`
    : '';
  return `${toSchedStamp(at)} worker #${worker} exited rc=${rc}${state}`;
}

export function formatSchedGap({ at, seconds }) {
  if (!Number.isFinite(seconds) || seconds < 0) throw new TypeError('seconds must be a non-negative number');
  return `${toSchedStamp(at)} WARN scheduler cycle gap ${Math.round(seconds)}s`;
}

export function formatSchedSpawn({ at, worker, slot }) {
  if (!Number.isInteger(worker) || worker < 0) throw new TypeError('worker must be a non-negative integer');
  if (!Number.isInteger(slot) || slot < 0) throw new TypeError('slot must be a non-negative integer');
  return `${toSchedStamp(at)} spawned worker #${worker} slot=${slot}`;
}

// Pure veto.jsonl formatter and reader (docs/autonomy-benchmark.md section 12).
/** @param {{ at: string; kind: string; ref: string; reason: string; id?: string }} params */
export function formatVetoRow({ at, kind, ref, reason, id }) {
  if (!VETO_KINDS.includes(kind)) throw new TypeError(`kind must be one of ${VETO_KINDS.join(', ')}`);
  const iso = toUtcIso(at);
  const cleanRef = oneLine('ref', ref);
  const cleanReason = oneLine('reason', reason);
  const rowId = id !== undefined ? oneLine('id', String(id)) : `veto:${kind}:${cleanRef}:${iso}`;
  return JSON.stringify({ v: 1, id: rowId, at: iso, kind, ref: cleanRef, reason: cleanReason });
}

export function readVetoJsonl(text) {
  return readRows(text, (raw) => {
    let row;
    try {
      row = JSON.parse(raw);
    } catch {
      return null;
    }
    const ms = Date.parse(row?.at);
    if (!Number.isFinite(ms) || !VETO_KINDS.includes(row?.kind)) return null;
    return { ...row, at: new Date(ms).toISOString() };
  });
}

// Pure outcomes.jsonl formatter and reader (docs/autonomy-benchmark.md sections 9-10).
/** @param {{ at: string; pr: number; kind: string; issue?: number | null; ref?: string | null; reason?: string | null }} params */
export function formatOutcomeRow({ at, pr, kind, issue, ref, reason }) {
  if (!OUTCOME_KINDS.includes(kind)) throw new TypeError(`kind must be one of ${OUTCOME_KINDS.join(', ')}`);
  if (!Number.isInteger(pr) || pr <= 0) throw new TypeError('pr must be a positive integer');
  const iso = toUtcIso(at);
  const row = { v: 1, at: iso, pr, kind };
  if (issue !== undefined && issue !== null) row.issue = issue;
  if (ref !== undefined && ref !== null) row.ref = oneLine('ref', String(ref));
  if (reason !== undefined && reason !== null) row.reason = oneLine('reason', String(reason));
  return JSON.stringify(row);
}

export function readOutcomesJsonl(text) {
  return readRows(text, (raw) => {
    let row;
    try {
      row = JSON.parse(raw);
    } catch {
      return null;
    }
    const ms = Date.parse(row?.at);
    if (!Number.isFinite(ms) || !Number.isInteger(row?.pr) || row.pr <= 0 || !OUTCOME_KINDS.includes(row?.kind)) {
      return null;
    }
    return { ...row, at: new Date(ms).toISOString() };
  });
}

// Pure decisions.jsonl formatter and reader for D3 (docs/autonomy-benchmark.md section 6).
/** @param {{ at: string; verdict: string; ref?: string | null; reason?: string | null; id?: string | null }} params */
export function formatDecisionRow({ at, verdict, ref, reason, id }) {
  if (!DECISION_VERDICTS.includes(verdict)) {
    throw new TypeError(`verdict must be one of ${DECISION_VERDICTS.join(', ')}`);
  }
  const iso = toUtcIso(at);
  const row = { v: 1, at: iso, verdict };
  if (id !== undefined && id !== null) row.id = oneLine('id', String(id));
  if (ref !== undefined && ref !== null) row.ref = oneLine('ref', String(ref));
  if (reason !== undefined && reason !== null) row.reason = oneLine('reason', String(reason));
  return JSON.stringify(row);
}

export function readDecisionsJsonl(text) {
  return readRows(text, (raw) => {
    let row;
    try {
      row = JSON.parse(raw);
    } catch {
      return null;
    }
    const ms = Date.parse(row?.at);
    if (!Number.isFinite(ms) || !DECISION_VERDICTS.includes(row?.verdict)) return null;
    return { ...row, at: new Date(ms).toISOString() };
  });
}

// runs.jsonl stage rows: derive stage-end events for U5 when sched.log is absent.
export function readRunsStages(text) {
  return readRows(text, (raw) => {
    let row;
    try {
      row = JSON.parse(raw);
    } catch {
      return null;
    }
    const ms = Date.parse(row?.at);
    if (!Number.isFinite(ms)) return null;
    let rc;
    if (row.status === 'timeout') rc = 124;
    else if (row.status === 'killed' || row.status === 'sigterm') rc = -15;
    else if (Number.isInteger(row.checkExit)) rc = row.checkExit;
    else rc = row.status === 'ok' ? 0 : 1;
    return {
      at: new Date(ms).toISOString(),
      kind: 'stage',
      worker: Number.isInteger(row.issue) ? row.issue : null,
      rc,
      finalState: row.status ?? null,
    };
  });
}

// runs.jsonl usage rows: derive usage events from v2 RunReceipt lines without a second token log.
// Rows with tokens: null/undefined (e.g. local-check) are skipped; malformed JSON, missing `at`, or non-object tokens are counted in `malformed`.
export function readRunsUsage(text) {
  const events = [];
  let malformed = 0;
  for (const raw of text.split('\n')) {
    if (raw.trim() === '') continue;
    let row;
    try {
      row = JSON.parse(raw);
    } catch {
      malformed += 1;
      continue;
    }
    const ms = Date.parse(row?.at);
    if (!Number.isFinite(ms)) {
      malformed += 1;
      continue;
    }
    if (row.tokens === null || row.tokens === undefined) continue;
    if (typeof row.tokens !== 'object' || Array.isArray(row.tokens)) {
      malformed += 1;
      continue;
    }
    events.push({
      at: new Date(ms).toISOString(),
      issue: row.issue,
      role: row.role,
      model: row.model ?? null,
      inTok: row.tokens.input,
      outTok: row.tokens.output,
      parseOk: row.status === 'ok',
      ...(Number.isFinite(row.cost) ? { cost: row.cost } : {}),
      raw,
    });
  }
  return { events, malformed, lastSeen: events.map((e) => e.at).sort().at(-1) ?? null };
}
