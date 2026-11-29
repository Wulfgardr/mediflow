import assert from 'node:assert/strict';
import test from 'node:test';
import fc from 'fast-check';
import {
    OllamaLocalityError,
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

test('property (AI fabric locality): ollamaLocalityRule classifies supported 0.40.16+ versions as closed_schema and rejects trailing newlines or unsupported minors', async (t) => {
    const mod = (await import('./ollama-locality.ts')) as {
        ollamaLocalityRule?: (version: string) => string | null;
    };
    if (typeof mod.ollamaLocalityRule !== 'function') {
        t.skip('ollamaLocalityRule not exported in this historical revision');
        return;
    }
    const classify = mod.ollamaLocalityRule;
    fc.assert(
        fc.property(
            fc.integer({ min: 16, max: 250 }),
            fc.integer({ min: 7, max: 15 }),
            (closedPatch, unsupportedPatch) => {
                assert.equal(classify(`0.40.${closedPatch}`), 'closed_schema');
                assert.equal(classify(`0.40.${closedPatch}\n`), null);
                assert.equal(classify(`0.40.${unsupportedPatch}`), null);
                assert.equal(classify('0.34.2'), 'observed_version');
            },
        ),
        { seed: SEED + 2, numRuns: NUM_RUNS, interruptAfterTimeLimit: 5000 },
    );
});
