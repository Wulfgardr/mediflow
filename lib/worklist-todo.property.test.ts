import assert from 'node:assert/strict';
import test from 'node:test';
import fc from 'fast-check';
import { projectWorklistTodos } from './worklist-todo.ts';

const DEFAULT_SEED = 2026112902;
const SEED = process.env.MEDIFLOW_PROPERTY_SEED === 'random'
    ? Date.now()
    : Number(process.env.MEDIFLOW_PROPERTY_SEED ?? DEFAULT_SEED);
const NUM_RUNS = Number(process.env.MEDIFLOW_PROPERTY_NUM_RUNS ?? 150);

const patientIdArb = fc.constantFrom('p-synth-1', 'p-synth-2', 'p-synth-3', 'p-synth-4', 'p-synth-5');
const validStatusArb = fc.constantFrom('pending', 'completed', 'cancelled');

const validIsoDateArb = fc
    .integer({ min: Date.UTC(2020, 0, 1), max: Date.UTC(2035, 11, 31) })
    .map((ms) => new Date(ms).toISOString());

const validControlArb = fc
    .tuple(fc.uuid(), patientIdArb, validStatusArb, validIsoDateArb, fc.boolean())
    .map(([id, patientId, status, date, deleted]) => ({
        id,
        patientId,
        title: `Controllo sintetico ${id.slice(0, 6)}`,
        status,
        date,
        deletedAt: deleted ? '2026-01-01T00:00:00.000Z' : null,
    }));

const coercedInvalidDateArb: fc.Arbitrary<unknown> = fc.oneof(
    fc.integer({ min: -10_000_000, max: 10_000_000 }),
    fc.boolean(),
    fc.constant(null),
    fc.constant(undefined),
    fc.constant({}),
    fc.constant([]),
    fc.constantFrom('invalid-date', '2026-13-45', 'not-a-timestamp', ''),
);

test('property: any pending control with a coerced non-date or invalid date fails closed as unavailable', () => {
    fc.assert(
        fc.property(
            fc.array(validControlArb, { minLength: 0, maxLength: 15 }),
            patientIdArb,
            coercedInvalidDateArb,
            (validControls, patientId, badDate) => {
                const malformed = {
                    id: 'bad-control-synthetic',
                    patientId,
                    title: 'Controllo con data corrotta',
                    status: 'pending',
                    date: badDate as string,
                    deletedAt: null,
                };
                const result = projectWorklistTodos({
                    loading: false,
                    error: null,
                    data: [...validControls, malformed],
                });
                assert.equal(result.status, 'unavailable');
            },
        ),
        { seed: SEED, numRuns: NUM_RUNS, interruptAfterTimeLimit: 5000 },
    );
});

test('property: valid worklist controls conserve pending counts per patient and pick the earliest due date', () => {
    fc.assert(
        fc.property(
            fc.array(validControlArb, { minLength: 0, maxLength: 25 }),
            (controls) => {
                const result = projectWorklistTodos({
                    loading: false,
                    error: null,
                    data: controls,
                });
                assert.equal(result.status, 'ready');
                if (result.status !== 'ready') return;

                const activePending = controls.filter(
                    (item) => !item.deletedAt && item.status === 'pending',
                );
                let totalProjected = 0;
                for (const [patientId, group] of result.byPatient.entries()) {
                    const patientPending = activePending.filter((item) => item.patientId === patientId);
                    assert.equal(group.count, patientPending.length);
                    totalProjected += group.count;
                    const chosenTime = new Date(group.next.date).getTime();
                    for (const item of patientPending) {
                        assert.ok(chosenTime <= new Date(item.date).getTime());
                    }
                }
                assert.equal(totalProjected, activePending.length);
            },
        ),
        { seed: SEED + 1, numRuns: NUM_RUNS, interruptAfterTimeLimit: 5000 },
    );
});
