import test from 'node:test';
import assert from 'node:assert/strict';
import { dimensionScore, measure, score } from '../scripts/rt-bench/score.mjs';

// Scoring rules from docs/autonomy-benchmark.md section 7 and the "not measurable" rule in section 2.

const NOW = Date.parse('2026-11-17T00:00:00Z');
const DAY = 24 * 60 * 60 * 1000;
const FRESH = { asOf: NOW - 60_000 };

// Baseline sub-metric levels from the section 7 table: profile U0 L1 I1 D2, overall 0.
const BASELINE = { U: [1, 1, 0, 1, 2, 0], L: [2, 1, 1, 0, 2], I: [0, 0, 0, 0, 5], D: [1, 3, 1, 4, 3] };
const baselineResults = Object.entries(BASELINE).flatMap(([dim, levels]) =>
  levels.map((level, i) => ({ id: `${dim}${i + 1}`, level, source: FRESH })),
);

test('baseline fixture reproduces U0 D2 Q/C n/m I1, overall 0 (and L1 with includeLegacyL)', () => {
  assert.deepEqual(score(baselineResults, NOW), { U: 0, D: 2, Q: null, I: 1, C: null, overall: 0 });
  assert.deepEqual(score(baselineResults, NOW, [], { includeLegacyL: true }), { U: 0, L: 1, I: 1, D: 2, Q: null, C: null, overall: 0 });
});

test('missing source is level 0 and not measurable', () => {
  assert.deepEqual(measure({ id: 'U3', level: 4 }, NOW), { id: 'U3', level: 0, measurable: false, source: undefined });
});

test('source older than 24 h is level 0 and not measurable', () => {
  const stale = { asOf: NOW - DAY - 1 };
  assert.deepEqual(measure({ id: 'U3', level: 4, source: stale }, NOW), { id: 'U3', level: 0, measurable: false, source: stale });
});

test('source exactly 24 h old is still measurable and keeps its level', () => {
  const edge = { asOf: NOW - DAY };
  assert.deepEqual(measure({ id: 'U3', level: 4, source: edge }, NOW), { id: 'U3', level: 4, measurable: true, source: edge });
});

test('floor of the mean limits the dimension score', () => {
  assert.equal(dimensionScore([2, 2, 2, 3]), 2); // mean 2.25 -> 2; min+1 = 3
  assert.equal(dimensionScore([3, 3, 3, 3]), 3); // mean 3 exactly
});

test('weakest sub-metric plus one limits the dimension score', () => {
  assert.equal(dimensionScore([1, 4, 4, 4]), 2); // mean 3.25 -> 3; min+1 = 2 wins
  assert.equal(dimensionScore([0, 5, 5, 5]), 1); // mean 3.75 -> 3; min+1 = 1 wins
});

test('level 5 requires every sub-metric at 5', () => {
  assert.equal(dimensionScore([5, 5, 5, 5]), 5);
  assert.equal(dimensionScore([4, 5, 5, 5]), 4); // mean 4.75 -> 4
  assert.equal(dimensionScore([5, 5, 5, 5, 4]), 4); // mean 4.8 -> 4, min+1 = 5
});

test('overall is min(U, D, Q) when Q is measurable, falling back to min(U, D) when Q is null', () => {
  const all = (level) => ['U', 'L', 'I', 'D'].flatMap((d) => [1, 2, 3].map((i) => ({ id: `${d}${i}`, level, source: FRESH })));
  // Without Q, falls back to min(U, D); I (and legacy L) do not zero out overall.
  assert.deepEqual(score(all(4), NOW), { U: 4, D: 4, Q: null, I: 4, C: null, overall: 4 });
  const lowLI = all(4).map((r) => (r.id === 'L1' || r.id === 'I2' ? { ...r, level: 0 } : r));
  assert.deepEqual(score(lowLI, NOW), { U: 4, D: 4, Q: null, I: 1, C: null, overall: 4 });
  assert.deepEqual(score(lowLI, NOW, [], { includeLegacyL: true }), { U: 4, L: 1, I: 1, D: 4, Q: null, C: null, overall: 4 });
  // When Q is measurable, overall = min(U, D, Q).
  const withQ = [...all(4), { id: 'Q1', level: 2, source: FRESH }, { id: 'Q2', level: 2, source: FRESH }];
  assert.deepEqual(score(withQ, NOW), { U: 4, D: 4, Q: 2, I: 4, C: null, overall: 2 });
  // Unmeasured sub-metric (measurable: false) is excluded from its dimension score.
  const withUnmeasuredQ = [...withQ, { id: 'Q3', level: 0, measurable: false, source: FRESH }];
  assert.deepEqual(score(withUnmeasuredQ, NOW), { U: 4, D: 4, Q: 2, I: 4, C: null, overall: 2 });
});

test('a stale sub-metric is excluded from its dimension score rather than treated as 0', () => {
  const stale = baselineResults.map((r) => (r.id === 'D5' ? { ...r, source: { asOf: NOW - DAY - 1 } } : r));
  assert.equal(score(stale, NOW).D, 2); // D measured levels 1,3,1,4: mean 2.25 -> 2; min+1 = 2
});

test('L6-L8 are owner-proposed: level 0 results do not change the L dimension score', () => {
  const withSelf = [...baselineResults, ...['L6', 'L7', 'L8'].map((id) => ({ id, level: 0, source: FRESH }))];
  assert.deepEqual(score(withSelf, NOW, [], { includeLegacyL: true }), { U: 0, L: 1, I: 1, D: 2, Q: null, C: null, overall: 0 });
  assert.equal('L' in score(withSelf, NOW), false);
});

test('dimensionScore returns null when no measurable levels exist', () => {
  assert.equal(dimensionScore([]), null);
  assert.equal(score([], NOW).overall, null);
});
