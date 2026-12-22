import assert from 'node:assert/strict';
import test from 'node:test';
import fc from 'fast-check';
import { buildPatientReviewQueueSummary } from './patient-review-queue-summary.ts';

const DEFAULT_SEED = 2026112997;
const seed = process.env.MEDIFLOW_PROPERTY_SEED === 'random'
    ? Date.now()
    : Number(process.env.MEDIFLOW_PROPERTY_SEED ?? DEFAULT_SEED);
const numRuns = Number(process.env.MEDIFLOW_PROPERTY_NUM_RUNS ?? 100);

test('property: review queue counts agree with the singular or plural across document rows', () => {
    fc.assert(fc.property(fc.integer({ min: 2, max: 50 }), (many) => {
        for (const count of [1, many]) {
            const { rows } = buildPatientReviewQueueSummary({
                evidence: Array.from({ length: count }, () => ({
                    qualityLevel: 'yellow',
                    appliedDiagnosesCount: 0,
                })),
                archive: { attachmentsCount: count, missingTextCount: count },
            });
            const evidence = count === 1 ? 'referto' : 'referti';
            const attachment = count === 1 ? 'allegato' : 'allegati';
            assert.equal(rows.find((row) => row.id === 'evidence')?.detail.split(' su ')[0], `${count} ${evidence}`);
            assert.equal(rows.find((row) => row.id === 'archive')?.detail.split(' su ')[0], `${count} ${attachment}`);
        }
    }), { seed, numRuns, interruptAfterTimeLimit: 5000 });
});
