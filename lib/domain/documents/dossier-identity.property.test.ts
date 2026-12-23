import assert from 'node:assert/strict';
import test from 'node:test';
import fc from 'fast-check';
import { documentBirth } from './dossier-identity.ts';

const DEFAULT_SEED = 2026112990;
const seed = process.env.MEDIFLOW_PROPERTY_SEED === 'random'
    ? Date.now()
    : Number(process.env.MEDIFLOW_PROPERTY_SEED ?? DEFAULT_SEED);
const numRuns = Number(process.env.MEDIFLOW_PROPERTY_NUM_RUNS ?? 100);
const label = fc.constantFrom('Nato il', 'Nata il', 'Data di nascita:');
const dob = fc.record({
    year: fc.integer({ min: 1940, max: 2005 }),
    month: fc.integer({ min: 1, max: 12 }),
    day: fc.integer({ min: 1, max: 28 }),
    divider: fc.constantFrom('/', '-', '.'),
}).map(({ year, month, day, divider }) => ({ written: [day, month, year].join(divider), iso: new Date(Date.UTC(year, month - 1, day)).toISOString().slice(0, 10) }));

test('property: labelled birth dates keep the exact civil day', () => {
    fc.assert(fc.property(label, dob, (cue, { written, iso }) => {
        assert.equal(documentBirth(`${cue} ${written}`)?.value, iso);
    }), { seed, numRuns, interruptAfterTimeLimit: 5000 });
});

test('property: an impossible birth day is never rolled into the following month', () => {
    fc.assert(fc.property(label, fc.integer({ min: 1940, max: 2005 }), fc.constantFrom(4, 6, 9, 11), (cue, year, month) => {
        assert.equal(documentBirth(`${cue} 31/${month}/${year}`), null);
    }), { seed: seed + 1, numRuns, interruptAfterTimeLimit: 5000 });
});

test('property: birth labels do not borrow a later report or checkup date', () => {
    fc.assert(fc.property(label, dob, fc.constantFrom('referto emesso', 'controllo avvenuto'), (cue, { written }, report) => {
        assert.equal(documentBirth(`${cue} ${report} il ${written}`), null);
    }), { seed: seed + 2, numRuns, interruptAfterTimeLimit: 5000 });
});

test('property: two consecutive date markers do not act as one birth-date marker', () => {
    fc.assert(fc.property(label, dob, (cue, { written }) => {
        assert.equal(documentBirth(`${cue} il il ${written}`), null);
    }), { seed: seed + 3, numRuns, interruptAfterTimeLimit: 5000 });
});
