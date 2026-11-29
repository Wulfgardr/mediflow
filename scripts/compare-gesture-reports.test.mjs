import assert from 'node:assert/strict';
import test from 'node:test';
import { compareGestureReports } from './compare-gesture-reports.mjs';

function report(summary) {
  return { runs: 20, finishedAt: '2026-01-01T00:00:00.000Z', cohorts: [{
    patients: 3000, samples: { web: { unlockList: [{ ms: 200 }] } }, summary: { web: summary },
  }] };
}

test('a short gesture must fit both its median and p95 thresholds', () => {
  const before = report({ search: { n: 20, median: 12, p95: 15 } });
  const after = report({ search: { n: 20, median: 14, p95: 18 } });
  assert.deepEqual(compareGestureReports(before, after).map(row => [row.metric, row.toleranceMs, row.regression]), [
    ['median', 2, false], ['p95', 2.25, true],
  ]);
});

test('a long Web gesture keeps its original median tolerance', () => {
  const before = report({ unlockList: { n: 20, median: 100, p95: 120 } });
  const after = report({ unlockList: { n: 20, median: 116, p95: 142 } });
  assert.deepEqual(compareGestureReports(before, after).map(row => [row.metric, row.toleranceMs, row.regression]), [
    ['median', 16.7, false],
  ]);
});

test('a baseline below five milliseconds compares only the median', () => {
  const before = report({ search: { n: 20, median: 4.9, p95: 5 } });
  const after = report({ search: { n: 20, median: 5.5, p95: 18 } });
  assert.deepEqual(compareGestureReports(before, after).map(row => [row.metric, row.regression]), [['median', false]]);
  const boundary = report({ search: { n: 20, median: 5, p95: 5 } });
  assert.equal(compareGestureReports(boundary, after).at(-1).regression, true);
});
