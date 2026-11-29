import assert from 'node:assert/strict';
import test from 'node:test';
import fc from 'fast-check';
import { toFhirCondition, toFhirObservation } from './clinical-adapter.ts';
import type { FhirClinicalEntryInput, FhirDiagnosisInput } from './types.ts';

const DEFAULT_SEED = 2026112936;
const SEED = process.env.MEDIFLOW_PROPERTY_SEED === 'random'
    ? Date.now()
    : Number(process.env.MEDIFLOW_PROPERTY_SEED ?? DEFAULT_SEED);
const NUM_RUNS = Number(process.env.MEDIFLOW_PROPERTY_NUM_RUNS ?? 120);

const SUPPORTED_SYSTEM_URIS: Record<'ICD-9' | 'ICD-10' | 'ICD-11', string> = {
    'ICD-9': 'http://hl7.org/fhir/sid/icd-9',
    'ICD-10': 'http://hl7.org/fhir/sid/icd-10',
    'ICD-11': 'http://id.who.int/icd/release/11/mms',
};

const nonIntegerScoreArb: fc.Arbitrary<unknown> = fc.oneof(
    fc.double({ min: -1000, max: 1000, noNaN: true, noDefaultInfinity: true }).filter((n) => !Number.isInteger(n)),
    fc.constantFrom(NaN, Infinity, -Infinity, '3.5', '12.75', '   ', '', 'not-a-number', null, undefined),
    fc.integer({ min: 2147483648, max: 2147483900 }),
);

const validInt32ScoreArb = fc.integer({ min: -2147483648, max: 2147483647 });

const unsupportedSystemArb = fc
    .string({ minLength: 1, maxLength: 24 })
    .filter((value) => value !== 'ICD-9' && value !== 'ICD-10' && value !== 'ICD-11');

function syntheticScaleEntry(score: unknown): FhirClinicalEntryInput {
    return {
        id: 'scale-synthetic-1',
        patientId: 'synth-1',
        type: 'scale',
        date: '2026-05-10T09:00:00.000Z',
        content: 'Scala sintetica',
        metadata: { title: 'Scala sintetica', score },
    };
}

test('property: toFhirObservation rejects every non-integer scale score', () => {
    fc.assert(
        fc.property(nonIntegerScoreArb, (badScore) => {
            assert.throws(
                () => toFhirObservation(syntheticScaleEntry(badScore), 'Patient/synth-1'),
                (err: unknown) => err instanceof Error && (err as { code?: string }).code === 'INVALID_SCALE_SCORE',
            );
        }),
        { seed: SEED, numRuns: NUM_RUNS, interruptAfterTimeLimit: 5000 },
    );
});

test('property: toFhirObservation preserves every valid int32 scale score including zero', () => {
    fc.assert(
        fc.property(fc.oneof(fc.constant(0), validInt32ScoreArb), (goodScore) => {
            const obs = toFhirObservation(syntheticScaleEntry(goodScore), 'Patient/synth-1');
            assert.ok(obs !== null);
            assert.equal(obs.resourceType, 'Observation');
            assert.equal(obs.valueInteger, goodScore);
            assert.equal(Number.isInteger(obs.valueInteger), true);
        }),
        { seed: SEED + 2, numRuns: NUM_RUNS, interruptAfterTimeLimit: 5000 },
    );
});

test('property: toFhirCondition omits code.coding for unsupported diagnosis systems and emits coding only for ICD-9/10/11', () => {
    fc.assert(
        fc.property(
            unsupportedSystemArb,
            fc.constantFrom<'ICD-9' | 'ICD-10' | 'ICD-11'>('ICD-9', 'ICD-10', 'ICD-11'),
            fc.string({ minLength: 1, maxLength: 16 }),
            fc.string({ minLength: 1, maxLength: 40 }),
            (badSystem, goodSystem, code, description) => {
                const unsupportedDiagnosis: FhirDiagnosisInput = {
                    id: 'diag-unsupported',
                    system: badSystem,
                    code,
                    description,
                    date: '2026-05-10T09:00:00.000Z',
                };
                const condUnsupported = toFhirCondition(unsupportedDiagnosis, 'Patient/synth-1', 0);
                assert.equal(condUnsupported.code?.coding, undefined);
                assert.equal(condUnsupported.code?.text, description);

                const supportedDiagnosis: FhirDiagnosisInput = {
                    id: 'diag-supported',
                    system: goodSystem,
                    code,
                    description,
                    date: '2026-05-10T09:00:00.000Z',
                };
                const condSupported = toFhirCondition(supportedDiagnosis, 'Patient/synth-1', 0);
                assert.equal(condSupported.code?.coding?.length, 1);
                assert.equal(condSupported.code?.coding?.[0]?.system, SUPPORTED_SYSTEM_URIS[goodSystem]);
                assert.equal(condSupported.code?.coding?.[0]?.code, code);
            },
        ),
        { seed: SEED + 1, numRuns: NUM_RUNS, interruptAfterTimeLimit: 5000 },
    );
});
