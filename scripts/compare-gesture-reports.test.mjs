import assert from 'node:assert/strict';
import test from 'node:test';
import { publicGestureReport } from '../e2e/reporters/gestures.mjs';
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

test('the published Web measurements exclude patient labels, events and unknown fields', () => {
  const item = { id: '1', modo: 'tastiera', gesti: 2, clic: 1, tasti: 4, comandi: 1, fermateDataOra: 0, rispostaPeggioreMs: 12.5 };
  const label = 'Caso ' + crypto.randomUUID();
  const raw = { ...item, percorso: [label], eventi: [{ target: label }], other: label };
  const report = { durationMs: 74, condizioni: { source: label }, measurements: [raw] };
  assert.deepEqual(publicGestureReport(report), { durationMs: 74, measurements: [item] });
  for (const key of Object.keys(item)) {
    const invalid = { ...report, measurements: [{ ...raw, [key]: label }] };
    assert.throws(() => publicGestureReport(invalid), { message: 'Invalid gesture measurements' });
  }
  assert.throws(() => publicGestureReport({ ...report, durationMs: label }), { message: 'Invalid gesture measurements' });
});
