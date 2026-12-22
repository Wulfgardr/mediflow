import test from 'node:test';
import assert from 'node:assert/strict';
import { AGENT_DOSAGE_NOT_STATED, agentReviewDisplayValue, agentReviewDocumentLabel, agentReviewShownFields } from './agent-visit-review-labels';
import { reviewAgentFact } from './agent-visit-facts';

const hash = 'a'.repeat(64) + '.pdf';

test('a proposal reads in the words of the chart: dates as day/month/year, a file hash as the document date, no internal fields', () => {
    assert.equal(agentReviewDisplayValue('startDate', '2026-11-23'), '23/11/2026');
    assert.equal(agentReviewDisplayValue('observedAt', '2026-11-23T08:00:00.000Z'), '23/11/2026');
    assert.equal(agentReviewDisplayValue('status', 'active'), 'In corso');
    assert.equal(agentReviewDisplayValue('dosage', AGENT_DOSAGE_NOT_STATED), 'Non indicata nel documento');
    assert.equal(agentReviewDocumentLabel(hash, '2026-11-23'), 'Documento del 23/11/2026');
    assert.equal(agentReviewDocumentLabel(hash, null), 'Documento della visita');
    assert.equal(agentReviewDocumentLabel('nota-visita.pdf', null), 'nota-visita.pdf');
    assert.equal(agentReviewDocumentLabel('referto-sintetico.pdf', '2026-11-23'), 'referto-sintetico.pdf');
    assert.deepEqual(agentReviewShownFields('therapy', { drugName: 'Farmaco', dosage: 'x', status: '', subject: 'paziente', temporality: 'oggi', contextReview: '1' }),
        [['drugName', 'Farmaco'], ['dosage', 'x']]);
});

test('a blocked visit proposal tells the physician what to do and never names an internal field', () => {
    const quote = 'Esame Emoglobina valore non riportato';
    const reviewed = reviewAgentFact('observation', { display: 'Emoglobina', unit: 'g/dL', value: '' }, 'Paziente\n' + quote, quote);
    assert.ok(reviewed);
    const messages = reviewed.reviewBlockers.join(' | ');
    assert.match(messages, /Manca «Valore»: correggi la voce o scartala\./u);
    assert.doesNotMatch(messages, /\b(?:value|unitCode|observedAt|status|Campo obbligatorio)\b/u);
    const service = reviewAgentFact('service_prescription', { serviceName: 'visita pneumologica', prescribedAt: '2026-13-40' }, 'Prescritta visita pneumologica di controllo.', 'Prescritta visita pneumologica di controllo.');
    assert.ok(service);
    assert.match(service.reviewBlockers.join(' | '), /Data «Prescritta il» non valida: scarta la voce e inseriscila dalla scheda\./u);
});

for (const [code, description, suffix] of [
    ['E11.9', 'Diabete mellito', 'tipo 2 in buon compenso'],
    ['I10', 'Ipertensione arteriosa', 'essenziale'],
] as const) test(`la revisione dell’agente ritrova il codice ${code} nella citazione originale`, () => {
    const quote = `ICD-10 ${code} ${description} ${suffix}.`;
    const pdf = `Data referto: 20/12/2026.\nDiagnosi: ${quote}\nControllo fra sei mesi.`;
    assert.deepEqual(reviewAgentFact('diagnosis', { description, code, system: 'ICD-10' }, pdf, quote)?.reviewBlockers, []);
    assert.deepEqual(reviewAgentFact('diagnosis', { description }, pdf, quote)?.reviewBlockers, []);
});

test('la revisione dell’agente non attribuisce un codice vicino o una diagnosi dubbia', () => {
    const values = { description: 'Diabete mellito', code: 'E11.9', system: 'ICD-10' };
    for (const quote of ['ICD-10 E11.9 altra diagnosi con Diabete mellito', 'ICD-10 E11.9\nDiabete mellito', 'Ipotesi di ICD-10 E11.9 Diabete mellito']) {
        const result = reviewAgentFact('diagnosis', values, 'Data referto: 20/12/2026.\nDiagnosi: ' + quote, quote);
        assert.ok(result && (result.reviewBlockers.length > 0 || result.attestation?.status === 'to_verify'), quote);
    }
});

test('il sistema ICD dopo il codice deve concordare e chiudere la diagnosi', () => {
    const values = { description: 'Diabete mellito', code: 'E11.9', system: 'ICD-10', date: '2026-11-17' };
    const check = (quote: string) => reviewAgentFact('diagnosis', values, 'Diagnosi: ' + quote, quote)?.reviewBlockers;
    assert.deepEqual(check('Diabete mellito E11.9 ICD-10 confermata.'), []);
    for (const quote of ['ICD-10 Diabete mellito E11.9 ICD-11 confermata.', 'Diabete mellito E11.9 ICD-10 confermata altra diagnosi']) {
        assert.ok(check(quote)?.length, quote);
    }
});

for (const [suffix, allowed] of [
    ['E11.9 ICD-10 2026-11-17', true],
    ['E11.9 ICD-10', true],
    ['E11.9 ICD-10 confermata', true],
    ['ICD-10 E11.9', true],
    ['E11.9 ICD-11', false],
    ['E11.9 ICD-10 confermativa', false],
    ['E11.9 ICD-10 I10', false],
    ['E11.9 ICD-10 17/11/2026', true],
    ['E11.9 ICD-10 2026-11-18', false],
    ['E11.9 ICD-10 2026-02-30', false],
    ['E11.9 ICD-10 2026-11-17 2026-11-17', false],
] as const) test(`revisione della diagnosi sintetica con ${suffix}`, () => {
    const values = { description: 'Diagnosi sintetica', code: 'E11.9', system: 'ICD-10', date: '2026-11-17' };
    const quote = `${values.description} ${suffix}`;
    const result = reviewAgentFact('diagnosis', values, `Referto sintetico\n${quote}\nEsenzione 013`, quote);
    assert.ok(result);
    assert.equal(result.reviewBlockers.length === 0, allowed, result.reviewBlockers.join(', '));
});
