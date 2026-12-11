import assert from 'node:assert/strict';
import test from 'node:test';
import fc from 'fast-check';
import {
    OllamaLocalityError,
    ollamaLocalityRule,
    assertLocalOllamaModelReference,
    strictOllamaLoopbackBaseUrl,
} from './ollama-locality.ts';

const DEFAULT_SEED = 2026112987;
const SEED = process.env.MEDIFLOW_PROPERTY_SEED === 'random'
    ? Date.now()
    : Number(process.env.MEDIFLOW_PROPERTY_SEED ?? DEFAULT_SEED);
const NUM_RUNS = Number(process.env.MEDIFLOW_PROPERTY_NUM_RUNS ?? 80);

const modelStemArb = fc
    .array(fc.constantFrom('a', 'b', 'c', 'd', 'e', '0', '1', '2', '3', '-'), { minLength: 2, maxLength: 18 })
    .map((chars) => `model_${chars.join('')}`);

test('property (AI fabric locality): assertLocalOllamaModelReference rejects cloud suffixes, empty names, and non-strings', () => {
    fc.assert(
        fc.property(
            modelStemArb,
            fc.constantFrom(':cloud', '-cloud', ':CLOUD', '-CLOUD'),
            (stem, suffix) => {
                assert.doesNotThrow(() => assertLocalOllamaModelReference(stem));
                assert.throws(() => assertLocalOllamaModelReference(`${stem}${suffix}`), OllamaLocalityError);
                assert.throws(() => assertLocalOllamaModelReference(`ollama.com/${stem}`), OllamaLocalityError);
                assert.throws(() => assertLocalOllamaModelReference(''), OllamaLocalityError);
                assert.throws(() => assertLocalOllamaModelReference('   '), OllamaLocalityError);
                assert.throws(() => assertLocalOllamaModelReference(null), OllamaLocalityError);
            },
        ),
        { seed: SEED, numRuns: NUM_RUNS, interruptAfterTimeLimit: 5000 },
    );
});

test('property (AI fabric locality): assertLocalOllamaModelReference rejects oversized UTF-8 model references', () => {
    fc.assert(
        fc.property(
            fc.integer({ min: 675, max: 1024 }),
            (length) => {
                assert.throws(() => assertLocalOllamaModelReference('a'.repeat(length)), OllamaLocalityError);
            },
        ),
        { seed: SEED + 3, numRuns: 30, interruptAfterTimeLimit: 5000 },
    );
});

test('property (AI fabric locality): strictOllamaLoopbackBaseUrl accepts loopback HTTP URLs and rejects credentials, non-HTTP schemes, or unexpected paths', () => {
    fc.assert(
        fc.property(
            fc.constantFrom('127.0.0.1', 'localhost'),
            fc.integer({ min: 1024, max: 65000 }),
            fc.constantFrom('', '/api/tags', '/api/chat', '/api/generate', '/api/show'),
            (host, port, suffix) => {
                const normalized = strictOllamaLoopbackBaseUrl(`http://${host}:${port}${suffix}`);
                assert.equal(normalized, `http://127.0.0.1:${port}`);
                assert.throws(() => strictOllamaLoopbackBaseUrl(`https://${host}:${port}`), OllamaLocalityError);
                assert.throws(() => strictOllamaLoopbackBaseUrl(`http://user:pass@${host}:${port}`), OllamaLocalityError);
                assert.throws(() => strictOllamaLoopbackBaseUrl(`http://${host}:${port}/unexpected`), OllamaLocalityError);
            },
        ),
        { seed: SEED + 1, numRuns: NUM_RUNS, interruptAfterTimeLimit: 5000 },
    );
});

test('property: stable releases from 0.40.16 require closed-schema attestation', () => {
    fc.assert(
        fc.property(fc.nat(8), fc.nat(100), fc.nat(999), (major, minor, patch) => {
            const version = `${major}.${minor}.${patch}`;
            if (major > 0 || minor > 40 || (minor === 40 && patch >= 16)) {
                assert.equal(ollamaLocalityRule(version), major === 0 && minor === 40 && patch < 20 ? '0.40.16' : '0.40.20');
            }
            assert.equal(ollamaLocalityRule(version + '\n'), null);
            assert.equal(ollamaLocalityRule(version + '+build'), null);
        }),
        { seed: SEED + 2, numRuns: NUM_RUNS, interruptAfterTimeLimit: 5000 },
    );
});
