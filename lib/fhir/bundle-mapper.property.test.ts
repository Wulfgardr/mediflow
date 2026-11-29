import assert from 'node:assert/strict';
import test from 'node:test';
import fc from 'fast-check';
import { buildFhirBundleFromRecords } from './bundle-mapper.ts';

const DEFAULT_SEED = 2026112996;
const seed = process.env.MEDIFLOW_PROPERTY_SEED === 'random'
    ? Date.now()
    : Number(process.env.MEDIFLOW_PROPERTY_SEED ?? DEFAULT_SEED);
const numRuns = Number(process.env.MEDIFLOW_PROPERTY_NUM_RUNS ?? 100);

test('property: FHIR bundles preserve the supplied export instant across UTC and local offsets', () => {
    const instant = fc.integer({ min: Date.UTC(2000, 0, 1), max: Date.UTC(2050, 0, 1) });
    const offset = fc.constantFrom(-8, -4, 0, 1, 2, 5, 10);
    const records = {
        patient: {
            id: 'synthetic-patient', firstName: 'Sintetico', lastName: 'Esempio',
            taxCode: '', birthDate: '1980-01-01T00:00:00.000Z', address: '', phone: '', isArchived: false,
        },
        entries: [], therapies: [], checkups: [], observations: [],
    };
    fc.assert(fc.property(instant, offset, (utcMillis, hours) => {
        const date = new Date(utcMillis);
        const zone = `${hours < 0 ? '-' : '+'}${String(Math.abs(hours)).padStart(2, '0')}:00`;
        const local = new Date(utcMillis + hours * 3_600_000).toISOString().replace(/Z$/, zone);
        const fromDate = buildFhirBundleFromRecords({ ...records, generatedAt: date });
        const fromLocal = buildFhirBundleFromRecords({ ...records, generatedAt: local });
        assert.equal(fromDate.timestamp, date.toISOString());
        assert.equal(fromLocal.timestamp, date.toISOString());
    }), { seed, numRuns, interruptAfterTimeLimit: 5000 });
});
