import assert from 'node:assert/strict';
import test from 'node:test';
import fc from 'fast-check';
import { classifyCheckupPill, mapCheckupsForKree8 } from './patient-workspace.ts';

const DEFAULT_SEED = 2026112993;
const seed = process.env.MEDIFLOW_PROPERTY_SEED === 'random'
    ? Date.now()
    : Number(process.env.MEDIFLOW_PROPERTY_SEED ?? DEFAULT_SEED);
const numRuns = Number(process.env.MEDIFLOW_PROPERTY_NUM_RUNS ?? 100);

test('property: identical times and titles retain distinct appointment identities', (context) => {
    context.mock.timers.enable({ apis: ['Date'], now: Date.UTC(2026, 0, 1) });
    fc.assert(fc.property(
        fc.uniqueArray(fc.uuid(), { minLength: 2, maxLength: 8 }),
        fc.integer({ min: 2, max: 31 }),
        fc.constantFrom('Controllo', 'Visita sintetica'),
        (ids, day, title) => {
            const date = new Date(Date.UTC(2026, 0, day, 10)).toISOString();
            const { rows } = mapCheckupsForKree8(ids.map((id, index) => ({
                id, title, date, patientId: `synthetic-${index}`,
            })), []);
            assert.deepEqual(rows.map((row) => row.id), ids.slice(0, 6));
        },
    ), { seed, numRuns, interruptAfterTimeLimit: 5000 });
});

test('property: appointment completion and cancellation consistently map to distinct semantic signals', () => {
    fc.assert(fc.property(fc.uuid(), fc.integer({ min: 1, max: 28 }), (id, day) => {
        const date = new Date(Date.UTC(2026, 0, day)).toISOString();
        const appointment = { id, date, patientId: 'synthetic-patient', title: 'Controllo' };
        assert.equal(classifyCheckupPill({ ...appointment, status: 'completed' }).pill, 'success');
        assert.equal(classifyCheckupPill({ ...appointment, status: 'cancelled' }).pill, 'neutral');
    }), { seed: seed + 1, numRuns, interruptAfterTimeLimit: 5000 });
});
