import assert from 'node:assert/strict';
import test from 'node:test';
import fc from 'fast-check';
import { patientDiaryRegistration } from './patient-diary-metadata.ts';
import {
    LEGACY_LOCKED_DATA_PLACEHOLDER,
    LOCKED_DATA_PLACEHOLDER,
    isEncryptedFieldValue,
    isLockedDataPlaceholder,
} from './locked-field-guard.ts';

const DEFAULT_SEED = 2026112943;
const SEED = process.env.MEDIFLOW_PROPERTY_SEED === 'random'
    ? Date.now()
    : Number(process.env.MEDIFLOW_PROPERTY_SEED ?? DEFAULT_SEED);
const NUM_RUNS = Number(process.env.MEDIFLOW_PROPERTY_NUM_RUNS ?? 120);

const optionalCreatedAtArb = fc.option(
    fc.integer({ min: Date.UTC(2022, 0, 1), max: Date.UTC(2030, 11, 31) }).map((ms) => new Date(ms)),
    { nil: null },
);

const absentAuthorArb = fc.oneof(
    fc.constant(undefined),
    fc.constant(null),
    fc.constant(''),
    fc.integer({ min: 1, max: 6 }).map((n) => ' '.repeat(n)),
);

const unreadableAuthorArb = fc.oneof(
    fc.constant(LOCKED_DATA_PLACEHOLDER),
    fc.constant(LEGACY_LOCKED_DATA_PLACEHOLDER),
    fc.constant(`  ${LOCKED_DATA_PLACEHOLDER}  `),
    fc.constant(`  ${LEGACY_LOCKED_DATA_PLACEHOLDER}  `),
    fc.string({ minLength: 1, maxLength: 32 }).map((tail) => `ENC:${tail}`),
    fc.string({ minLength: 1, maxLength: 32 }).map((tail) => `ENC2:${tail}`),
    fc.string({ minLength: 1, maxLength: 32 }).map((tail) => `  ENC:${tail}  `),
);

const readableAuthorArb = fc
    .tuple(
        fc.constantFrom('Dott. Alfa', 'Dott.ssa Beta', 'Medico Sintetico', 'Operatore Test'),
        fc.integer({ min: 1, max: 99 }),
    )
    .map(([prefix, num]) => `${prefix} ${num}`)
    .filter((value) => !isEncryptedFieldValue(value) && !isLockedDataPlaceholder(value));

test('property (D22): Web patientDiaryRegistration omits absent authors with or without createdAt', () => {
    fc.assert(
        fc.property(absentAuthorArb, optionalCreatedAtArb, (recordedBy, createdAt) => {
            const label = patientDiaryRegistration({ recordedBy, createdAt });
            assert.ok(label.startsWith('Registrata'));
            assert.equal(label.includes(' da '), false);
            if (createdAt === null) {
                assert.equal(label, 'Registrata');
            }
        }),
        { seed: SEED, numRuns: NUM_RUNS, interruptAfterTimeLimit: 5000 },
    );
});

test('property (D22): Web patientDiaryRegistration omits unreadable placeholders and ciphertext with or without createdAt', () => {
    fc.assert(
        fc.property(unreadableAuthorArb, optionalCreatedAtArb, (recordedBy, createdAt) => {
            const label = patientDiaryRegistration({ recordedBy, createdAt });
            assert.ok(label.startsWith('Registrata'));
            assert.equal(label.includes(' da '), false);
            assert.equal(label.includes('LOCKED'), false);
            assert.equal(label.includes('ENC:'), false);
            assert.equal(label.includes('ENC2:'), false);
            assert.equal(label.includes(LOCKED_DATA_PLACEHOLDER), false);
            if (createdAt === null) {
                assert.equal(label, 'Registrata');
            }
        }),
        { seed: SEED + 1, numRuns: NUM_RUNS, interruptAfterTimeLimit: 5000 },
    );
});

test('property (D22): Web patientDiaryRegistration renders trimmed readable authors consistently', () => {
    fc.assert(
        fc.property(readableAuthorArb, optionalCreatedAtArb, (author, createdAt) => {
            const label = patientDiaryRegistration({ recordedBy: `  ${author}  `, createdAt });
            assert.ok(label.startsWith(`Registrata da ${author}`));
        }),
        { seed: SEED + 2, numRuns: NUM_RUNS, interruptAfterTimeLimit: 5000 },
    );
});
