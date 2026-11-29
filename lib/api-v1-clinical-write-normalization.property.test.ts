import assert from 'node:assert/strict';
import test from 'node:test';
import fc from 'fast-check';
import {
    normalizeCheckupCreateInput,
    normalizeEntryCreateInput,
    normalizeTherapyCreateInput,
} from './api-v1-clinical-write-normalization.ts';

const DEFAULT_SEED = 2026112940;
const SEED = process.env.MEDIFLOW_PROPERTY_SEED === 'random'
    ? Date.now()
    : Number(process.env.MEDIFLOW_PROPERTY_SEED ?? DEFAULT_SEED);
const NUM_RUNS = Number(process.env.MEDIFLOW_PROPERTY_NUM_RUNS ?? 120);

const coercedNonDateArb: fc.Arbitrary<unknown> = fc.oneof(
    fc.constant(true),
    fc.constant(false),
    fc.constant({}),
    fc.constant([]),
    fc.constant([2026]),
    fc.constant({ toString: () => '2026-01-01' }),
);

const validIsoDateArb = fc
    .integer({ min: Date.UTC(2020, 0, 1), max: Date.UTC(2035, 11, 31) })
    .map((ms) => new Date(ms).toISOString());

const FIXED_NOW = new Date('2026-11-29T00:30:00.000Z');
const SYNTH_CONTEXT = { id: 'synth-id', patientId: 'synth-patient', now: FIXED_NOW };

test('property: clinical write normalizers reject coerced non-date input types instead of turning them into 1970 timestamps', () => {
    fc.assert(
        fc.property(coercedNonDateArb, (badDate) => {
            const checkup = normalizeCheckupCreateInput(
                { title: 'Controllo sintetico', date: badDate },
                SYNTH_CONTEXT,
            );
            assert.equal(checkup.ok, false);

            const entry = normalizeEntryCreateInput(
                { type: 'visit', date: badDate, content: 'Nota sintetica' },
                SYNTH_CONTEXT,
            );
            assert.equal(entry.ok, false);

            const therapy = normalizeTherapyCreateInput(
                { drugName: 'Farmaco sintetico', dosage: '10 mg', startDate: badDate },
                SYNTH_CONTEXT,
            );
            assert.equal(therapy.ok, false);
        }),
        { seed: SEED, numRuns: NUM_RUNS, interruptAfterTimeLimit: 5000 },
    );
});

test('property: clinical write normalizers accept valid ISO dates across leap years and preserve exact timestamps', () => {
    fc.assert(
        fc.property(validIsoDateArb, (isoDate) => {
            const expectedMs = new Date(isoDate).getTime();
            const checkup = normalizeCheckupCreateInput(
                { title: 'Controllo sintetico', date: isoDate },
                SYNTH_CONTEXT,
            );
            assert.equal(checkup.ok, true);
            if (checkup.ok) assert.equal(checkup.values.date.getTime(), expectedMs);
        }),
        { seed: SEED + 1, numRuns: NUM_RUNS, interruptAfterTimeLimit: 5000 },
    );
});
