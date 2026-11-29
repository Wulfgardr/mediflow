import assert from 'node:assert/strict';
import test from 'node:test';
import fc from 'fast-check';
import {
    normalizeCheckupCreateInput,
    normalizeEntryCreateInput,
    normalizeTherapyCreateInput,
} from './api-v1-clinical-write-normalization.ts';
import {
    buildPopulationDemographics,
    parsePopulationDemographicsQuery,
    type DemographicsPatient,
} from './population-demographics.ts';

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

test('property: population demographics conserve active patient counts across civil time zones and age ranges', () => {
    const timeZoneArb = fc.constantFrom('Europe/Rome', 'UTC', 'America/New_York', 'Asia/Tokyo');
    const birthDateArb = fc.option(
        fc.integer({ min: Date.UTC(1930, 0, 1), max: Date.UTC(2025, 11, 31) }).map((ms) => new Date(ms)),
        { nil: null },
    );
    const patientArb: fc.Arbitrary<DemographicsPatient> = fc
        .tuple(birthDateArb, fc.boolean(), fc.boolean())
        .map(([birthDate, isAdi, isArchived]) => ({ birthDate, isAdi, isArchived }));

    fc.assert(
        fc.property(
            fc.array(patientArb, { minLength: 0, maxLength: 30 }),
            fc.integer({ min: 0, max: 120 }),
            fc.integer({ min: 0, max: 120 }),
            timeZoneArb,
            (patients, a, b, timeZone) => {
                const minAge = Math.min(a, b);
                const maxAge = Math.max(a, b);
                const url = new URL(`http://127.0.0.1/api?minAge=${minAge}&maxAge=${maxAge}&timeZone=${encodeURIComponent(timeZone)}`);
                const query = parsePopulationDemographicsQuery(url);
                assert.ok(query !== null);
                const stats = buildPopulationDemographics(patients, query, FIXED_NOW);
                const activeCount = patients.filter((p) => !p.isArchived).length;
                assert.equal(stats.withBirthDate + stats.withoutBirthDate, activeCount);
                assert.ok(stats.totalInRange >= 0 && stats.totalInRange <= stats.withBirthDate);
                const distTotal = Object.values(stats.ageDist).reduce((sum, count) => sum + count, 0);
                assert.equal(distTotal, stats.totalInRange);
            },
        ),
        { seed: SEED + 2, numRuns: NUM_RUNS, interruptAfterTimeLimit: 5000 },
    );
});
