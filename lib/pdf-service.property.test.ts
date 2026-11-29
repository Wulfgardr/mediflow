import assert from 'node:assert/strict';
import test from 'node:test';
import fc from 'fast-check';
import { parsePatientData } from './pdf-service.ts';

const DEFAULT_SEED = 2026112990;
const seed = process.env.MEDIFLOW_PROPERTY_SEED === 'random'
    ? Date.now()
    : Number(process.env.MEDIFLOW_PROPERTY_SEED ?? DEFAULT_SEED);
const numRuns = Number(process.env.MEDIFLOW_PROPERTY_NUM_RUNS ?? 100);
const dob = fc.record({
    label: fc.constantFrom('Nato', 'Nata'),
    year: fc.integer({ min: 1940, max: 2005 }),
    month: fc.integer({ min: 1, max: 12 }),
    day: fc.integer({ min: 1, max: 28 }),
    divider: fc.constantFrom('/', '-', '.'),
});
const place = fc.constantFrom('Città Sintetica', 'Borgo Fittizio', 'Località Dimostrativa');

test('property: labelled birth dates with a place keep the exact UTC civil day', () => {
    fc.assert(fc.property(dob, place, ({ label, year, month, day, divider }, city) => {
        const text = `${label} a ${city} il ${[day, month, year].join(divider)}`;
        assert.equal(parsePatientData(text).birthDate?.getTime(), Date.UTC(year, month - 1, day));
    }), { seed, numRuns, interruptAfterTimeLimit: 5000 });
});

test('property: an impossible birth day is never rolled into the following month', () => {
    fc.assert(fc.property(
        fc.integer({ min: 1940, max: 2005 }),
        fc.constantFrom(4, 6, 9, 11),
        (year, month) => {
            assert.equal(parsePatientData(`Nascita: 31/${month}/${year}`).birthDate, undefined);
        },
    ), { seed: seed + 1, numRuns, interruptAfterTimeLimit: 5000 });
});

test('property: birth labels do not borrow a later report or checkup date', () => {
    fc.assert(fc.property(dob, place, fc.constantFrom('referto emesso', 'controllo avvenuto'),
        ({ label, year, month, day, divider }, city, report) => {
            const text = `${label} a ${city} il ${report} il ${[day, month, year].join(divider)}`;
            assert.equal(parsePatientData(text).birthDate, undefined);
        },
    ), { seed: seed + 2, numRuns, interruptAfterTimeLimit: 5000 });
});

test('property: two consecutive date markers do not act as one birth-date marker', () => {
    fc.assert(fc.property(dob, place, ({ label, year, month, day, divider }, city) => {
        const text = `${label} a ${city} il il ${[day, month, year].join(divider)}`;
        assert.equal(parsePatientData(text).birthDate, undefined);
    }), { seed: seed + 3, numRuns, interruptAfterTimeLimit: 5000 });
});
