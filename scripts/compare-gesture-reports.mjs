import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

function tolerance(surface, gesture, short, first, second) {
  const floor = short ? 2 : surface === 'web' ? 16.7 : gesture === 'search' ? 0.1 : 0.75;
  return Math.max(floor, 0.15 * Math.min(first, second));
}

export function compareGestureReports(reference, candidate) {
  assert(reference.finishedAt && candidate.finishedAt, 'Both benchmark runs must be complete');
  assert(!reference.profiled && !candidate.profiled, 'Compare benchmark runs without probes');
  for (const key of ['node', 'cpu', 'os', 'release', 'chrome', 'runs', 'pdfBytes']) {
    assert.deepEqual(candidate[key], reference[key], `Different benchmark ${key}`);
  }
  assert.equal(candidate.cohorts.length, reference.cohorts.length, 'Different benchmark volumes');
  const comparisons = [];
  for (const before of reference.cohorts) {
    const after = candidate.cohorts.find(cohort => cohort.patients === before.patients);
    assert(after, `Missing ${before.patients}-patient cohort`);
    for (const cohort of [before, after]) {
      assert(!cohort.samples.web.unlockList.some(sample => sample.unlockCounters), 'Compare benchmark runs without a counter budget');
      assert(!cohort.samples.web.openPatient?.some(sample => sample.openPatientCounters), 'Compare benchmark runs without a counter budget');
    }
    for (const key of ['fixtureSha256', 'cardinalities', 'audit']) {
      assert.deepEqual(after[key], before[key], `Different ${key} at ${before.patients} patients`);
    }
    assert.deepEqual(Object.keys(after.summary).sort(), Object.keys(before.summary).sort());
    for (const [surface, gestures] of Object.entries(before.summary)) {
      assert.deepEqual(Object.keys(after.summary[surface]).sort(), Object.keys(gestures).sort());
      for (const [gesture, first] of Object.entries(gestures)) {
        const second = after.summary[surface][gesture];
        assert.equal(first.n, reference.runs, `Incomplete reference ${surface}/${gesture}`);
        assert.equal(second.n, candidate.runs, `Incomplete candidate ${surface}/${gesture}`);
        const short = first.median < 50;
        for (const metric of short ? ['median', 'p95'] : ['median']) {
          assert(Number.isFinite(first[metric]) && Number.isFinite(second[metric]), `Invalid ${metric} for ${surface}/${gesture}`);
          const limit = tolerance(surface, gesture, short, first[metric], second[metric]);
          const change = second[metric] - first[metric];
          comparisons.push({ patients: before.patients, surface, gesture, metric, beforeMs: first[metric],
            afterMs: second[metric], changeMs: change, toleranceMs: limit, regression: change > limit });
        }
      }
    }
  }
  return comparisons;
}

if (import.meta.main) {
  const [reference, candidate] = process.argv.slice(2);
  assert(reference && candidate && process.argv.length === 4, 'Usage: npm run benchmark:gestures:compare -- reference.json candidate.json');
  const [before, after] = await Promise.all([reference, candidate].map(async file => JSON.parse(await readFile(file, 'utf8'))));
  const comparisons = compareGestureReports(before, after);
  process.stdout.write(JSON.stringify({ comparisons }, null, 2) + '\n');
  if (comparisons.some(row => row.regression)) process.exitCode = 1;
}
