import assert from 'node:assert/strict';
import test from 'node:test';
import fc from 'fast-check';
import {
    attachmentCreateSchema,
    attachmentDeleteSchema,
    attachmentUpdateSchema,
} from './attachments.ts';

const DEFAULT_SEED = 2026112951;
const SEED = process.env.MEDIFLOW_PROPERTY_SEED === 'random'
    ? Date.now()
    : Number(process.env.MEDIFLOW_PROPERTY_SEED ?? DEFAULT_SEED);
const NUM_RUNS = Number(process.env.MEDIFLOW_PROPERTY_NUM_RUNS ?? 120);

const HEX64_ARB = fc
    .array(fc.constantFrom(...'0123456789abcdef'.split('')), { minLength: 64, maxLength: 64 })
    .map((chars) => chars.join(''));

const invalidIdArb: fc.Arbitrary<unknown> = fc.oneof(
    fc.constant(''),
    fc.integer({ min: 1, max: 6 }).map((n) => ' '.repeat(n)),
    fc.constant(null),
    fc.integer({ min: -10, max: 10 }),
    fc.boolean(),
    fc.constant([]),
    fc.constant({}),
);

const invalidExpectedArb: fc.Arbitrary<unknown> = fc.oneof(
    fc.constant(undefined),
    fc.constant(null),
    fc.constant({}),
    fc.constant({ sourceRef: 'not-hex', revision: 1, freshnessEpoch: 1 }),
    HEX64_ARB.map((sourceRef) => ({ sourceRef, revision: 0, freshnessEpoch: 1 })),
    HEX64_ARB.map((sourceRef) => ({ sourceRef, revision: 1, freshnessEpoch: 0 })),
    HEX64_ARB.map((sourceRef) => ({ sourceRef, revision: 1.5, freshnessEpoch: 1 })),
);

test('property: attachmentCreateSchema rejects empty or non-string explicit IDs and admits valid synthetic payloads', () => {
    fc.assert(
        fc.property(
            invalidIdArb,
            fc.string({ minLength: 1, maxLength: 24 }).filter((s) => s.trim().length > 0),
            fc.integer({ min: 0, max: 10_000_000 }),
            (badId, goodId, size) => {
                const base = {
                    patientId: 'synth-patient',
                    name: 'referto-sintetico.pdf',
                    type: 'application/pdf',
                    size,
                };
                assert.equal(attachmentCreateSchema.safeParse({ ...base, id: badId }).success, false);
                assert.equal(attachmentCreateSchema.safeParse({ ...base, id: goodId }).success, true);
            },
        ),
        { seed: SEED, numRuns: NUM_RUNS, interruptAfterTimeLimit: 5000 },
    );
});

test('property: attachmentUpdateSchema and attachmentDeleteSchema require valid observed currentness preconditions', () => {
    fc.assert(
        fc.property(
            invalidExpectedArb,
            HEX64_ARB,
            fc.integer({ min: 1, max: 1000 }),
            fc.integer({ min: 1, max: 1000 }),
            (badExpected, sourceRef, revision, freshnessEpoch) => {
                assert.equal(
                    attachmentUpdateSchema.safeParse({ patientId: 'synth-patient', expected: badExpected }).success,
                    false,
                );
                assert.equal(
                    attachmentDeleteSchema.safeParse({ patientId: 'synth-patient', expected: badExpected }).success,
                    false,
                );
                const validExpected = { sourceRef, revision, freshnessEpoch };
                assert.equal(
                    attachmentUpdateSchema.safeParse({ patientId: 'synth-patient', expected: validExpected }).success,
                    true,
                );
                assert.equal(
                    attachmentDeleteSchema.safeParse({ patientId: 'synth-patient', expected: validExpected }).success,
                    true,
                );
            },
        ),
        { seed: SEED + 1, numRuns: NUM_RUNS, interruptAfterTimeLimit: 5000 },
    );
});
