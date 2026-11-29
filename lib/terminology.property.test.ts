import assert from 'node:assert/strict';
import test from 'node:test';
import fc from 'fast-check';
import {
    normalizeTerminologySystem,
    resolveStaticTerminology,
    searchStaticTerminology,
    type TerminologySystemCode,
} from './terminology.ts';
import { normalizeAifaSearchText } from './aifa-catalog.ts';

const DEFAULT_SEED = 2026112938;
const SEED = process.env.MEDIFLOW_PROPERTY_SEED === 'random'
    ? Date.now()
    : Number(process.env.MEDIFLOW_PROPERTY_SEED ?? DEFAULT_SEED);
const NUM_RUNS = Number(process.env.MEDIFLOW_PROPERTY_NUM_RUNS ?? 120);

const VALID_SYSTEM_CODES = new Set<TerminologySystemCode>([
    'AIC',
    'ATC',
    'ICD-11',
    'LOINC',
    'UCUM',
    'SNOMED-CT',
    'CND',
]);

test('property: normalizeAifaSearchText and normalizeTerminologySystem are idempotent across arbitrary strings', () => {
    fc.assert(
        fc.property(fc.string({ minLength: 0, maxLength: 60 }), (raw) => {
            const normAifa = normalizeAifaSearchText(raw);
            assert.equal(normalizeAifaSearchText(normAifa), normAifa);

            const normSys = normalizeTerminologySystem(raw);
            assert.ok(normSys === null || VALID_SYSTEM_CODES.has(normSys));
            if (normSys !== null) {
                assert.equal(normalizeTerminologySystem(normSys), normSys);
                assert.equal(normalizeTerminologySystem(` ${normSys.toLowerCase()} `), normSys);
            }
        }),
        { seed: SEED, numRuns: NUM_RUNS, interruptAfterTimeLimit: 5000 },
    );
});

test('property: static catalog search is deterministic, bounded by limit, and every result resolves back by code', () => {
    fc.assert(
        fc.property(
            fc.constantFrom<'LOINC' | 'UCUM'>('LOINC', 'UCUM'),
            fc.constantFrom('gluco', 'emoglob', 'creatin', 'mmhg', 'mg/dl', 'g/dl', 'potass', ''),
            fc.integer({ min: 1, max: 25 }),
            (system, query, limit) => {
                const first = searchStaticTerminology(system, query, limit);
                const second = searchStaticTerminology(system, `  ${query.toUpperCase()}  `, limit);
                assert.deepEqual(first, second);
                assert.ok(first.length <= limit);
                for (const item of first) {
                    const resolved = resolveStaticTerminology(system, item.code);
                    assert.ok(resolved !== null);
                    assert.equal(resolved.code, item.code);
                }
            },
        ),
        { seed: SEED + 1, numRuns: NUM_RUNS, interruptAfterTimeLimit: 5000 },
    );
});
