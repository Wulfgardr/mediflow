import assert from 'node:assert/strict';
import test from 'node:test';
import fc from 'fast-check';
import {
    inferIdentifierType,
    isValidItalianTaxCode,
    normalizeIdentifierValue,
    type PatientIdentifierType,
} from './patient-identity.ts';

const DEFAULT_SEED = 2026112934;
const SEED = process.env.MEDIFLOW_PROPERTY_SEED === 'random'
    ? Date.now()
    : Number(process.env.MEDIFLOW_PROPERTY_SEED ?? DEFAULT_SEED);
const NUM_RUNS = Number(process.env.MEDIFLOW_PROPERTY_NUM_RUNS ?? 150);

const ODD_WEIGHTS: Record<string, number> = {
    '0': 1, '1': 0, '2': 5, '3': 7, '4': 9, '5': 13, '6': 15, '7': 17, '8': 19, '9': 21,
    A: 1, B: 0, C: 5, D: 7, E: 9, F: 13, G: 15, H: 17, I: 19, J: 21,
    K: 2, L: 4, M: 18, N: 20, O: 11, P: 3, Q: 6, R: 8, S: 12, T: 14,
    U: 16, V: 10, W: 22, X: 25, Y: 24, Z: 23,
};

const EVEN_WEIGHTS: Record<string, number> = {
    '0': 0, '1': 1, '2': 2, '3': 3, '4': 4, '5': 5, '6': 6, '7': 7, '8': 8, '9': 9,
    A: 0, B: 1, C: 2, D: 3, E: 4, F: 5, G: 6, H: 7, I: 8, J: 9,
    K: 10, L: 11, M: 12, N: 13, O: 14, P: 15, Q: 16, R: 17, S: 18, T: 19,
    U: 20, V: 21, W: 22, X: 23, Y: 24, Z: 25,
};

const LETTERS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ'.split('');
const MONTH_CODES = ['A', 'B', 'C', 'D', 'E', 'H', 'L', 'M', 'P', 'R', 'S', 'T'] as const;

function withCheckDigit(prefix15: string): string {
    let total = 0;
    for (let i = 0; i < 15; i += 1) {
        const ch = prefix15[i];
        total += i % 2 === 0 ? ODD_WEIGHTS[ch] : EVEN_WEIGHTS[ch];
    }
    return `${prefix15}${LETTERS[total % 26]}`;
}

const stpOrEniPrefixedCfArb = fc
    .tuple(
        fc.constantFrom('STP', 'ENI'),
        fc.array(fc.constantFrom(...LETTERS), { minLength: 3, maxLength: 3 }),
        fc.integer({ min: 0, max: 99 }),
        fc.constantFrom(...MONTH_CODES),
        fc.integer({ min: 1, max: 28 }),
        fc.constantFrom('A', 'B', 'C', 'H', 'M', 'Z'),
        fc.integer({ min: 100, max: 999 }),
    )
    .map(([prefix3, tail3, year, month, day, cad, num]) => {
        const yy = String(year).padStart(2, '0');
        const dd = String(day).padStart(2, '0');
        return withCheckDigit(`${prefix3}${tail3.join('')}${yy}${month}${dd}${cad}${num}`);
    });

const digits13Arb = fc
    .array(fc.integer({ min: 0, max: 9 }), { minLength: 13, maxLength: 13 })
    .map((digits) => digits.join(''));

test('property: valid Italian fiscal codes starting with STP or ENI are inferred as cf, never stp or eni', () => {
    fc.assert(
        fc.property(stpOrEniPrefixedCfArb, (cf) => {
            assert.equal(isValidItalianTaxCode(cf), true);
            assert.equal(inferIdentifierType(cf), 'cf');
            assert.equal(inferIdentifierType(` ${cf.toLowerCase()} `), 'cf');
        }),
        { seed: SEED, numRuns: NUM_RUNS, interruptAfterTimeLimit: 5000 },
    );
});

test('property: exact STP/ENI 13-digit codes are inferred as stp/eni and normalizeIdentifierValue is idempotent', () => {
    const idTypes: PatientIdentifierType[] = ['cf', 'stp', 'eni', 'passport', 'other', 'none'];
    fc.assert(
        fc.property(
            digits13Arb,
            fc.constantFrom(...idTypes),
            fc.string({ minLength: 0, maxLength: 40 }),
            (digits13, idType, raw) => {
                assert.equal(inferIdentifierType(`STP${digits13}`), 'stp');
                assert.equal(inferIdentifierType(`ENI${digits13}`), 'eni');
                const once = normalizeIdentifierValue(idType, raw);
                const twice = normalizeIdentifierValue(idType, once);
                assert.equal(twice, once);
            },
        ),
        { seed: SEED + 1, numRuns: NUM_RUNS, interruptAfterTimeLimit: 5000 },
    );
});
