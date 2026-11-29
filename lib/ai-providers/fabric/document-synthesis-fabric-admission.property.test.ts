import assert from 'node:assert/strict';
import test from 'node:test';
import fc from 'fast-check';
import {
    admitDocumentSynthesisFabric,
    beginDocumentSynthesisFabricExecution,
    disposeDocumentSynthesisFabricAdmission,
    resolveDocumentSynthesisFabricExecutionHandoff,
} from './document-synthesis-fabric-admission.ts';

const DEFAULT_SEED = 2026112983;
const SEED = process.env.MEDIFLOW_PROPERTY_SEED === 'random'
    ? Date.now()
    : Number(process.env.MEDIFLOW_PROPERTY_SEED ?? DEFAULT_SEED);
const NUM_RUNS = Number(process.env.MEDIFLOW_PROPERTY_NUM_RUNS ?? 60);

const invalidAdmissionInputArb: fc.Arbitrary<unknown> = fc.oneof(
    fc.constant(null),
    fc.constant(undefined),
    fc.string({ minLength: 0, maxLength: 20 }),
    fc.integer({ min: -50, max: 50 }),
    fc.boolean(),
    fc.constant([]),
    fc.constant({ owner: {}, session: {}, capsule: {}, providerToken: {} }),
    fc.constant(Object.freeze({ owner: {}, session: {}, capsule: {} })),
    fc.constant(Object.freeze({ owner: {}, session: {}, capsule: {}, providerToken: null })),
    fc.constant(Object.freeze({ owner: {}, session: {}, capsule: {}, providerToken: {}, extra: 1 })),
    fc.constant(new Proxy(Object.freeze({ owner: {}, session: {}, capsule: {}, providerToken: {} }), {})),
);

test('property (AI fabric contract): admitDocumentSynthesisFabric denies every invalid input fail-closed with reviewOnly and zero writes', () => {
    fc.assert(
        fc.property(invalidAdmissionInputArb, (input) => {
            const res = admitDocumentSynthesisFabric(input);
            assert.equal(res.status, 'denied');
            assert.equal(res.token, null);
            assert.equal(res.reviewOnly, true);
            assert.equal(res.writesPerformed, 0);
            assert.equal(res.applyPolicy, 'none');
            assert.equal(res.fallback, 'denied_by_contract');
            assert.equal(Object.isFrozen(res), true);
        }),
        { seed: SEED, numRuns: NUM_RUNS, interruptAfterTimeLimit: 5000 },
    );
});

test('property (AI fabric contract): opaque handoff and disposal operations fail closed on arbitrary unknown tokens', () => {
    const unknownTokenArb: fc.Arbitrary<unknown> = fc.oneof(
        fc.constant(null),
        fc.constant(undefined),
        fc.string({ minLength: 0, maxLength: 16 }),
        fc.integer(),
        fc.constant({}),
        fc.constant(Object.freeze(Object.create(null))),
        fc.constant(new Proxy({}, {})),
    );
    fc.assert(
        fc.property(unknownTokenArb, (token) => {
            assert.equal(beginDocumentSynthesisFabricExecution(token), null);
            assert.equal(resolveDocumentSynthesisFabricExecutionHandoff(token), null);
            assert.doesNotThrow(() => disposeDocumentSynthesisFabricAdmission(token));
        }),
        { seed: SEED + 1, numRuns: NUM_RUNS, interruptAfterTimeLimit: 5000 },
    );
});
