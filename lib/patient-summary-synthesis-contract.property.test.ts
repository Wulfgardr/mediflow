import assert from 'node:assert/strict';
import test from 'node:test';
import fc from 'fast-check';
import { parsePatientSummarySynthesisResponse } from './patient-summary-synthesis-contract.ts';

const SEED = process.env.MEDIFLOW_PROPERTY_SEED === 'random' ? Date.now() : Number(process.env.MEDIFLOW_PROPERTY_SEED ?? 2026120801);
const NUM_RUNS = Number(process.env.MEDIFLOW_PROPERTY_NUM_RUNS ?? 300);
const ERRORS = new Set(['not_json', 'not_object', 'unexpected_fields', 'abstention_invalid', 'sentences_invalid', 'sentence_invalid',
    'declared_missing_invalid', 'abstention_with_sentences']);

const lines = fc.array(fc.integer({ min: 1, max: 400 }), { maxLength: 24 });
const sentence = fc.record({ text: fc.string({ maxLength: 1200 }), lines });
const response = fc.oneof(
    fc.record({ abstention: fc.constant('none'), sentences: fc.array(sentence, { maxLength: 20 }), declaredMissing: lines }),
    fc.record({ abstention: fc.constant('nothing_to_summarize'), sentences: fc.constant([]), declaredMissing: lines }),
);

test('ogni risposta ben formata è accettata uguale da oggetto e da JSON, con testo normalizzato e righe senza doppioni', () => {
    fc.assert(fc.property(response, value => {
        const parsed = parsePatientSummarySynthesisResponse(value);
        assert.ok(parsed.ok);
        assert.deepEqual(parsePatientSummarySynthesisResponse(JSON.stringify(value)), parsed);
        assert.deepEqual(parsed.response.sentences, value.sentences.map(source => ({
            text: source.text.replace(/\s+/gu, ' ').trim(),
            lines: [...new Set(source.lines)],
        })));
        assert.ok(Object.isFrozen(parsed.response) && Object.isFrozen(parsed.response.sentences) && Object.isFrozen(parsed.response.declaredMissing));
    }), { seed: SEED, numRuns: NUM_RUNS });
});

test('una chiave in più o in meno chiude la risposta con il codice del livello toccato', () => {
    fc.assert(fc.property(response, fc.string({ minLength: 1, maxLength: 8 }), fc.constantFrom('abstention', 'sentences', 'declaredMissing'), (value, key, removed) => {
        const extra = Object.hasOwn(value, key) ? `${key}_` : key;
        assert.deepEqual(parsePatientSummarySynthesisResponse({ ...value, [extra]: 1 }), { ok: false, error: 'unexpected_fields' });
        const { [removed]: _removed, ...missing } = value;
        assert.deepEqual(parsePatientSummarySynthesisResponse(missing), { ok: false, error: 'unexpected_fields' });
        if (value.sentences.length) {
            const sentences = [{ ...value.sentences[0], [extra === 'text' || extra === 'lines' ? `${extra}_` : extra]: 1 }];
            assert.deepEqual(parsePatientSummarySynthesisResponse({ ...value, sentences }), { ok: false, error: 'sentence_invalid' });
        }
    }), { seed: SEED, numRuns: NUM_RUNS });
});

test('nessun valore arbitrario fa lanciare il lettore, e ogni rifiuto usa un codice dichiarato', () => {
    fc.assert(fc.property(fc.oneof(fc.anything(), fc.json(), fc.string()), value => {
        const parsed = parsePatientSummarySynthesisResponse(value);
        assert.ok(parsed.ok || ERRORS.has(parsed.error));
    }), { seed: SEED, numRuns: NUM_RUNS });
});
