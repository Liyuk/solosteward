// rt-bench scoring (docs/autonomy-benchmark.md section 7). Pure: no clock, no I/O.
// Staleness is judged against the `now` epoch-ms value passed in by the caller.

const DAY_MS = 24 * 60 * 60 * 1000;
// Owner-proposed L6-L8 (docs/autonomy-benchmark.md section 4) are reported but not scored until the owner approves.
const UNSCORED = new Set(['L6', 'L7', 'L8']);

// A sub-metric without a finite source timestamp, or with one older than 24 h (or marked measurable: false),
// is not measurable at level 0.
export function measure({ id, level, source, measurable }, now) {
  const fresh = Number.isFinite(source?.asOf) && now - source.asOf <= DAY_MS;
  const isMeasurable = measurable === undefined ? fresh : fresh && measurable;
  return { id, level: isMeasurable ? level : 0, measurable: isMeasurable, source };
}

export function dimensionScore(levels) {
  if (!levels.length) return null;
  const mean = levels.reduce((sum, level) => sum + level, 0) / levels.length;
  return Math.min(Math.floor(mean), Math.min(...levels) + 1);
}

// Sub-metric ids start with their dimension letter (U, D, Q, I, C; legacy L when includeLegacyL is set).
// Unmeasured sub-metrics are excluded from dimension scores rather than treated as 0; a dimension with no
// measurable sub-metrics scores null (displayed as n/m).
// Overall score is min(U, D, Q) when Q is measurable, falling back to min(U, D) when Q has insufficient history.
// I and C (and legacy L when requested) are reported for diagnostics without zeroing out overall.
// Veto cap (section 12): a veto row with `at` in (now - 7 d, now] caps overall at 0. Dimensions are unchanged.
export function score(results, now, vetoes = [], { includeLegacyL = false } = {}) {
  const dims = includeLegacyL ? ['U', 'L', 'I', 'D', 'Q', 'C'] : ['U', 'D', 'Q', 'I', 'C'];
  const scores = {};
  for (const dim of dims) {
    const levels = results
      .filter((r) => r.id[0] === dim && !UNSCORED.has(r.id))
      .map((r) => measure(r, now))
      .filter((m) => m.measurable)
      .map((m) => m.level);
    scores[dim] = dimensionScore(levels);
  }
  const vetoed = vetoes.some(({ at }) => Date.parse(at) > now - 7 * DAY_MS && Date.parse(at) <= now);
  if (vetoed) {
    scores.overall = 0;
  } else if (scores.U === null || scores.D === null) {
    scores.overall = null;
  } else {
    scores.overall = scores.Q !== null ? Math.min(scores.U, scores.D, scores.Q) : Math.min(scores.U, scores.D);
  }
  return scores;
}
