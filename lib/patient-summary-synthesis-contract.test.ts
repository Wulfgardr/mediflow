import assert from 'node:assert/strict';
import test from 'node:test';
import { synthesisFixtureContext, synthesisFixtureSignature } from './fixtures/patient-summary-synthesis/patient-summary-synthesis-fixture.ts';
import {
    buildPatientSummarySynthesisRequest, parsePatientSummarySynthesisResponse, PATIENT_SUMMARY_SYNTHESIS_REQUEST_SCHEMA,
} from './patient-summary-synthesis-contract.ts';

const context = synthesisFixtureContext();
const signature = synthesisFixtureSignature();

test('la richiesta porta righe numerate con fonti, momento, lingua, limiti e firma, senza campi del paziente fuori dalle righe', () => {
    const built = buildPatientSummarySynthesisRequest(context, { sourceSignature: signature, moment: 'chart_opening' });
    assert.equal(built.kind, 'request');
    if (built.kind !== 'request') return;
    assert.equal(built.request.schemaVersion, PATIENT_SUMMARY_SYNTHESIS_REQUEST_SCHEMA);
    assert.equal(built.request.sourceSignature, signature);
    assert.deepEqual([built.request.moment, built.request.language, built.request.limits], ['chart_opening', 'it', { maxSentences: 8, maxSentenceChars: 280 }]);
    assert.deepEqual(built.request.lines.map(line => line.number), context.lines.map(line => line.number));
    assert.ok(built.request.lines.every(line => line.sources.length >= 1));
    assert.equal(built.request.lines[3].date, '2026-04-09');
    assert.deepEqual(Object.keys(built.request).sort(), ['language', 'limits', 'lines', 'moment', 'schemaVersion', 'sourceSignature']);
});

test('richieste senza righe o con limiti fuori misura si astengono, una firma malformata è un errore', () => {
    assert.deepEqual(buildPatientSummarySynthesisRequest({ ...context, lines: [] }, { sourceSignature: signature, moment: 'chart_opening' }),
        { kind: 'abstained', reason: 'no_lines' });
    assert.deepEqual(buildPatientSummarySynthesisRequest(context, { sourceSignature: signature, moment: 'chart_opening', limits: { maxSentences: 0, maxSentenceChars: 200 } }),
        { kind: 'abstained', reason: 'limits_invalid' });
    const huge = { ...context, lines: Array.from({ length: 401 }, (_, index) => ({ ...context.lines[0], number: index + 1 })) };
    assert.deepEqual(buildPatientSummarySynthesisRequest(huge, { sourceSignature: signature, moment: 'chart_opening' }), { kind: 'abstained', reason: 'too_large' });
    assert.throws(() => buildPatientSummarySynthesisRequest(context, { sourceSignature: 'x', moment: 'chart_opening' }), /Firma/u);
});

test('la firma delle fonti cambia quando cambia una riga e resta uguale a parità di righe', () => {
    assert.equal(synthesisFixtureSignature(), signature);
    assert.notEqual(synthesisFixtureSignature('dose_changed'), signature);
    assert.match(signature, /^[a-f0-9]{64}$/u);
});

test('la risposta è un JSON chiuso con astensione esplicita', () => {
    const valid = { abstention: 'none', sentences: [{ text: ' Ramipril  5 mg. ', lines: [3, 3] }], declaredMissing: [10] };
    const parsed = parsePatientSummarySynthesisResponse(JSON.stringify(valid));
    assert.ok(parsed.ok);
    if (parsed.ok) assert.deepEqual(parsed.response.sentences, [{ text: 'Ramipril 5 mg.', lines: [3] }]);
    assert.ok(parsePatientSummarySynthesisResponse({ abstention: 'nothing_to_summarize', sentences: [], declaredMissing: [] }).ok);
    const cases: Array<[unknown, string]> = [
        ['{', 'not_json'], [[], 'not_object'], [{ ...valid, extra: 1 }, 'unexpected_fields'], [{ ...valid, abstention: 'maybe' }, 'abstention_invalid'],
        [{ ...valid, sentences: 'x' }, 'sentences_invalid'], [{ ...valid, sentences: [{ text: 'x', lines: [0] }] }, 'sentence_invalid'],
        [{ ...valid, sentences: [{ text: 'x', lines: [1], extra: true }] }, 'sentence_invalid'], [{ ...valid, declaredMissing: ['8'] }, 'declared_missing_invalid'],
        [{ ...valid, abstention: 'nothing_to_summarize' }, 'abstention_with_sentences'],
    ];
    for (const [value, error] of cases) {
        assert.deepEqual(parsePatientSummarySynthesisResponse(typeof value === 'string' ? value : JSON.stringify(value)), { ok: false, error }, error);
    }
});
