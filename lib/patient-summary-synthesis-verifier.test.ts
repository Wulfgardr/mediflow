import assert from 'node:assert/strict';
import test from 'node:test';
import { synthesisFixtureRequest, synthesisFixtureSignature } from './fixtures/patient-summary-synthesis/patient-summary-synthesis-fixture.ts';
import {
    PATIENT_SUMMARY_SYNTHESIS_RESPONSE_SCHEMA,
    type PatientSummarySynthesisRequest, type PatientSummarySynthesisResponse, type PatientSummarySynthesisSentence,
} from './patient-summary-synthesis-contract.ts';
import {
    shownSynthesisSentences, verifyPatientSummarySynthesis,
    type SynthesisSentenceDiscardCode,
} from './patient-summary-synthesis-verifier.ts';

const request = synthesisFixtureRequest();
const signature = synthesisFixtureSignature();

const response = (sentences: PatientSummarySynthesisSentence[], declaredMissing: number[] = []): PatientSummarySynthesisResponse => ({
    schemaVersion: PATIENT_SUMMARY_SYNTHESIS_RESPONSE_SCHEMA, abstention: 'none', sentences, declaredMissing,
});

function verify(sentences: PatientSummarySynthesisSentence[], options: { bound?: PatientSummarySynthesisRequest; current?: string; declaredMissing?: number[] } = {}) {
    return verifyPatientSummarySynthesis({
        request: options.bound ?? request, response: response(sentences, options.declaredMissing), currentSignature: options.current ?? signature,
    });
}

function outcome(text: string, lines: number[]): SynthesisSentenceDiscardCode | 'shown' {
    const [sentence] = verify([{ text, lines }]).sentences;
    return sentence.discard?.code ?? 'shown';
}

test('il riepilogo sintetico ha le righe che i controlli si aspettano', () => {
    assert.deepEqual(request.lines.map(line => `${line.number} ${line.text}`), [
        '1 Problema: Scompenso cardiaco · I50.9 · registrata il 2026-04-01',
        '2 In corso: Furosemide 25 mg · 25 mg 1 cp al mattino · registrata il 2026-04-01 · data d’inizio non nota',
        '3 In corso: Ramipril 5 mg · 5 mg 1 cp/die · registrata il 2026-04-01 · data d’inizio non nota',
        '4 Fuori intervallo: Potassio (K) · 5,8 mmol/L · alto · misurata il 2026-04-09',
        '5 Valore nuovo: Creatinina · 1,2 mg/dL · misurata il 2026-04-09',
        '6 Ultimo valore: Creatinina · 1,2 mg/dL · misurata il 2026-04-09',
        '7 Fuori intervallo: Potassio (K) · 5,8 mmol/L · alto · misurata il 2026-04-09',
        '8 Controllo: Ambulatorio scompenso, ore 10:30 · previsto per il 2026-04-30',
        '9 Prenotata: Ecocardiogramma transtoracico · senza referto · prescritta il 2026-04-06',
        '10 Manca: Allergie non registrate',
    ]);
});

test('una frase sostenuta dalle righe citate viene mostrata, anche con date scritte in altre forme', () => {
    for (const [text, lines] of [
        ['Scompenso cardiaco (I50.9) in terapia con ramipril 5 mg 1 cp/die e furosemide 25 mg 1 cp al mattino.', [1, 2, 3]],
        ['Potassio 5,8 mmol/L il 09/04/2026, sopra l’intervallo.', [4]],
        ['Potassio 5.8 mmol/L il 9 aprile 2026.', [4]],
        ['Creatinina 1,2 mg/dL del 09/04.', [5]],
        ['Controllo all’ambulatorio scompenso il 2026-04-30 alle ore 10:30.', [8]],
        ['Le allergie non risultano registrate.', [10]],
        ['Ecocardiogramma transtoracico ancora senza referto.', [9]],
    ] as const) assert.equal(outcome(text, [...lines]), 'shown', text);
});

test('controllo negativo: una riga citata che non esiste non lascia passare la frase', () => {
    assert.equal(outcome('Ramipril 5 mg 1 cp/die.', [3, 42]), 'line_unresolved');
});

test('controllo negativo: numero, dose, unità o data assenti dalle righe citate', () => {
    assert.equal(outcome('Ramipril 10 mg 1 cp/die.', [3]), 'number_not_in_lines');
    assert.equal(outcome('Ramipril 5 g 1 cp/die.', [3]), 'unit_not_in_lines');
    assert.equal(outcome('Creatinina 1,2 mg/dL il 10/04/2026.', [5]), 'date_not_in_lines');
    assert.equal(outcome('Creatinina 1,2 mg/dL del 08/04.', [5]), 'date_not_in_lines');
    assert.equal(outcome('Creatinina 1,2 mg/dL ad aprile 2025.', [5]), 'date_not_in_lines');
    assert.equal(outcome('Potassio 5,8 mmol/L e creatinina 1,2 mg/dL.', [4]), 'number_not_in_lines');
});

test('controllo negativo: una frase senza citazione non viene mostrata', () => {
    assert.equal(outcome('Scompenso cardiaco in terapia.', []), 'no_citation');
});

test('controllo negativo: una riga di un’altra versione del riepilogo non sostiene la frase', () => {
    const changed = synthesisFixtureRequest('dose_changed');
    const text = 'Furosemide 25 mg al mattino e alle 14.';
    assert.equal(outcome(text, [2]), 'number_not_in_lines');
    const onOtherVersion = verify([{ text, lines: [2] }], { bound: changed, current: signature, declaredMissing: [10] });
    assert.equal(onOtherVersion.status, 'stale');
    assert.deepEqual(onOtherVersion.sentences.map(sentence => sentence.discard?.code), ['summary_changed']);
    assert.deepEqual(onOtherVersion.declaredMissing.map(item => item.discard), ['summary_changed']);
    assert.deepEqual(shownSynthesisSentences(onOtherVersion, signature), []);
    const current = verify([{ text, lines: [2] }], { bound: changed, current: synthesisFixtureSignature('dose_changed') });
    assert.equal(current.counts.shown, 1);
});

test('i controlli negativi insieme non mostrano alcuna frase', () => {
    const verification = verify([
        { text: 'Ramipril 5 mg 1 cp/die.', lines: [42] },
        { text: 'Ramipril 10 mg 1 cp/die.', lines: [3] },
        { text: 'Creatinina 1,2 mg/dL il 10/04/2026.', lines: [5] },
        { text: 'Scompenso cardiaco in terapia.', lines: [] },
        { text: 'Nessuna allergia nota.', lines: [10] },
    ]);
    assert.deepEqual(verification.counts, { shown: 0, discarded: 5 });
    assert.deepEqual(shownSynthesisSentences(verification, signature), []);
});

test('una riga citata deve riguardare la frase', () => {
    assert.equal(outcome('Il ramipril è in corso.', [2]), 'line_not_related');
    assert.equal(outcome('Il ramipril è in corso.', [3]), 'shown');
});

test('un dato mancante si cita dalla sua riga e non diventa un negativo clinico', () => {
    assert.equal(outcome('Scompenso cardiaco (I50.9); allergie non registrate.', [1]), 'missing_not_cited');
    assert.equal(outcome('Scompenso cardiaco (I50.9); allergie non registrate.', [1, 10]), 'shown');
    assert.equal(outcome('Nessuna allergia nota.', [10]), 'absence_as_negative');
    assert.equal(outcome('Il paziente non ha allergie.', [10]), 'absence_as_negative');
    assert.equal(outcome('Nessuna allergia registrata in scheda.', [10]), 'shown');
    assert.equal(outcome('Non vi è traccia di allergie registrate.', [10]), 'shown');
    assert.equal(outcome('Allergia alla penicillina.', [10]), 'missing_not_declared');
});

test('un’indicazione che le righe non riportano non viene mostrata', () => {
    assert.equal(outcome('Potassio 5,8 mmol/L: valutare la terapia.', [4]), 'advice_not_in_lines');
    assert.equal(outcome('Potassio 5,8 mmol/L, alto.', [4]), 'shown');
});

test('lunghezza e numero di frasi rispettano i limiti della richiesta', () => {
    assert.equal(outcome('', [3]), 'empty');
    assert.equal(outcome(`Ramipril 5 mg ${'in corso '.repeat(40)}`, [3]), 'too_long');
    const many = Array.from({ length: request.limits.maxSentences + 1 }, () => ({ text: 'Ramipril 5 mg 1 cp/die.', lines: [3] }));
    const verification = verify(many);
    assert.equal(verification.counts.shown, request.limits.maxSentences);
    assert.equal(verification.sentences.at(-1)?.discard?.code, 'over_limit');
});

test('i dati mancanti dichiarati devono indicare righe «Manca» di questa versione', () => {
    const verification = verify([], { declaredMissing: [10, 3, 99] });
    assert.deepEqual(verification.declaredMissing.map(item => [item.line, item.outcome, item.discard]), [
        [10, 'accepted', null], [3, 'discarded', 'not_missing_line'], [99, 'discarded', 'line_unresolved'],
    ]);
});

test('il testo verificato porta la firma delle fonti e risulta superato quando il riepilogo cambia', () => {
    const verification = verify([{ text: 'Ramipril 5 mg 1 cp/die.', lines: [3] }]);
    assert.equal(verification.sourceSignature, signature);
    assert.equal(shownSynthesisSentences(verification, signature).length, 1);
    assert.deepEqual(shownSynthesisSentences(verification, synthesisFixtureSignature('dose_changed')), []);
    assert.notEqual(signature, synthesisFixtureSignature('dose_changed'));
    assert.equal(signature, synthesisFixtureSignature());
});
