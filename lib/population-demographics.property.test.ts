import assert from 'node:assert/strict';
import test from 'node:test';
import fc from 'fast-check';
import {
    buildPopulationDemographics,
    parsePopulationDemographicsQuery,
    type DemographicsPatient,
} from './population-demographics.ts';

const DEFAULT_SEED = 2026112942;
const SEED = process.env.MEDIFLOW_PROPERTY_SEED === 'random'
    ? Date.now()
    : Number(process.env.MEDIFLOW_PROPERTY_SEED ?? DEFAULT_SEED);
const NUM_RUNS = Number(process.env.MEDIFLOW_PROPERTY_NUM_RUNS ?? 120);
const FIXED_NOW = new Date('2026-11-29T00:30:00.000Z');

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
        { seed: SEED, numRuns: NUM_RUNS, interruptAfterTimeLimit: 5000 },
    );
});
