import assert from 'node:assert/strict';
import test from 'node:test';
import type { PatientSummary, SummaryRow, SummarySectionId } from '../../patient-summary';
import { serializePatientSummaryContext } from '../../patient-summary-context';
import { patientSummarySourceSignature } from '../../patient-summary-signature';
import { localProviderRegistry } from '../registry';
import { runPatientSummarySynthesisOperation, type PatientSummarySynthesisOperationOutcome } from './patient-summary-synthesis-operation';
import { comparePatientSummaries, orchestrateSummaryWithProposal, type PatientSummaryComparison, type SummaryDelta } from './summary-comparison';

const day = (value: number) => new Date(Date.UTC(2026, 3, value, 9));
const row = (key: string, kind: SummaryRow['kind'], label: string, title: string, detail: string, at: number, fields: Partial<SummaryRow> = {}): SummaryRow => ({
    key, kind, label, title, detail, date: day(at), dates: [], sources: [{ kind: 'record', table: 'therapies', id: key }], ...fields,
});
const therapy = (id: string, title: string, dose: string) => row(`therapy:${id}`, 'therapy', 'In corso', title, dose, 1);
const value = (detail: string, at: number, fields: Partial<SummaryRow> = {}) => row('latest_value:potassio', 'latest_value', 'Ultimo valore', 'Potassio', detail, at, fields);
const document = (id: string, arrived: number) => row(`document:${id}`, 'document', 'Documento', `${id}.pdf`, '', arrived, { dates: [{ role: 'arrivato', at: day(arrived) }], sources: [{ kind: 'document', attachmentId: id, name: `${id}.pdf`, page: null, step: null }] });
const conflict = row('conflict:therapy:r:doc:f', 'conflict', 'Terapia', 'Ramipril', 'in scheda: 5 mg, in corso · nel documento «lettera.pdf»: 10 mg', 5);
const checkup = (id: string) => row(`checkup:${id}`, 'checkup', 'Controllo', `Controllo ${id}`, '', 20);
const ORDER: readonly SummarySectionId[] = ['da_chiarire', 'da_sapere', 'cambiato', 'risultati', 'in_sospeso', 'mancanti'];
const summary = (readAt: number, rows: Partial<Record<SummarySectionId, readonly SummaryRow[]>>, fields: Partial<PatientSummary> = {}): PatientSummary => ({
    patientId: 'paziente-sintetico', readAt: day(readAt), moment: { kind: 'chart_opening' }, lastVisit: { id: 'visita', date: day(2) },
    sections: ORDER.map(id => ({ id, title: id, rows: rows[id] ?? [] })), ...fields,
});

const previous = summary(10, {
    da_chiarire: [conflict], da_sapere: [therapy('r', 'Ramipril', '5 mg'), therapy('m', 'Metformina', '500 mg')], cambiato: [document('vecchio', 8)],
    risultati: [value('4,1 mmol/L', 7)], in_sospeso: [checkup('a')],
});
const current = summary(20, {
    da_sapere: [therapy('r', 'Ramipril', '10 mg'), therapy('b', 'Bisoprololo', '2,5 mg')], cambiato: [document('nuovo', 15), document('vecchio', 8)],
    risultati: [value('5,8 mmol/L', 18, { flag: 'alto' })], in_sospeso: [checkup('b')],
});
const compared = (comparison: PatientSummaryComparison) => {
    assert.ok(comparison.status === 'compared');
    return comparison;
};
const changes = (deltas: readonly SummaryDelta[]) => deltas.map(delta => [delta.key, delta.change]);

test('il confronto separa aggiunte, rimozioni e modifiche con le fonti dei due momenti', () => {
    const delta = compared(comparePatientSummaries(previous, current));
    assert.deepEqual(changes(delta.therapies), [['therapy:r', 'changed'], ['therapy:m', 'removed'], ['therapy:b', 'added']]);
    assert.deepEqual([delta.therapies[0]?.before?.detail, delta.therapies[0]?.after?.detail], ['5 mg', '10 mg']);
    assert.deepEqual(changes(delta.parameters), [['latest_value:potassio', 'changed']]);
    assert.deepEqual([delta.parameters[0]?.before?.outOfRange, delta.parameters[0]?.after?.outOfRange], [false, true]);
    assert.deepEqual(changes(delta.documents), [['document:nuovo', 'added']]);
    assert.deepEqual(changes(delta.conflicts), [['conflict:therapy:r:doc:f', 'removed']]);
    assert.deepEqual(changes(delta.pending), [['checkup:a', 'removed'], ['checkup:b', 'added']]);
    assert.deepEqual(delta.notCompared, []);
    for (const item of [...delta.therapies, ...delta.parameters, ...delta.documents, ...delta.conflicts, ...delta.pending]) assert.ok((item.after ?? item.before)?.sources.length);
});

test('due letture uguali non hanno differenze', () => {
    const delta = compared(comparePatientSummaries(previous, { ...previous, readAt: day(11) }));
    assert.deepEqual([delta.therapies, delta.parameters, delta.documents, delta.conflicts, delta.pending].flat(), []);
});

test('un elenco non letto non viene scambiato per terapie tolte', () => {
    const unread = summary(20, { mancanti: [row('missing:unread:therapies', 'missing', 'Manca', 'Terapie non lette', '', 1)] });
    const delta = compared(comparePatientSummaries(previous, unread));
    assert.deepEqual([delta.therapies, delta.conflicts, delta.pending], [[], [], []]);
    assert.deepEqual(delta.notCompared, ['therapies', 'conflicts', 'pending']);
});

test('una visita intermedia rende incompleto il confronto dei documenti solo in apertura cartella', () => {
    const delta = compared(comparePatientSummaries(previous, { ...current, lastVisit: { id: 'seconda', date: day(16) } }));
    assert.deepEqual(delta.notCompared, ['documents']);
    const docMoment = { kind: 'practice' } as const;
    const beforeDoc = summary(10, { documenti: [document('d1', 8)] }, { moment: docMoment, lastVisit: null, sections: [{ id: 'documenti', title: 'documenti', rows: [document('d1', 8)] }] });
    const afterDoc = summary(20, { documenti: [document('d2', 9)] }, { moment: docMoment, lastVisit: null, sections: [{ id: 'documenti', title: 'documenti', rows: [document('d2', 9)] }] });
    const docDelta = compared(comparePatientSummaries(beforeDoc, afterDoc));
    assert.equal(docDelta.notCompared.includes('documents'), false);
    assert.deepEqual(changes(docDelta.documents), [['document:d1', 'removed'], ['document:d2', 'added']]);
});

test('pazienti, momenti o tempi diversi non si confrontano', () => {
    assert.deepEqual(comparePatientSummaries({ ...previous, patientId: 'altro' }, current), { status: 'not_comparable', reason: 'patient_mismatch' });
    assert.deepEqual(comparePatientSummaries({ ...previous, moment: { kind: 'renewal' } }, current), { status: 'not_comparable', reason: 'moment_mismatch' });
    assert.deepEqual(comparePatientSummaries(current, previous), { status: 'not_comparable', reason: 'previous_is_newer' });
});

type Sentences = readonly Readonly<{ text: string; lines: readonly number[] }>[];
async function synthesize(target: PatientSummary, sentences: Sentences, abstention = 'none'): Promise<PatientSummarySynthesisOperationOutcome> {
    const context = serializePatientSummaryContext(target), sourceSignature = patientSummarySourceSignature(context);
    return runPatientSummarySynthesisOperation({
        readLaneEnabled: () => true, currentSignature: () => sourceSignature, clock: () => 0,
        hostResolution: () => {
            const resolution = localProviderRegistry.resolve({ task: 'clinical', models: { clinical: 'sintetico:1', reasoning: 'sintetico:1' }, endpoint: 'http://127.0.0.1:11434', chatTimeoutMs: 1_000 });
            resolution.adapter.chat = async () => ({ content: JSON.stringify({ abstention, sentences, declaredMissing: [] }), stats: { latency: 0, tokensIn: 0, tokensOut: 0 } });
            return resolution;
        },
    }, { requestId: 'richiesta-sintetica', context, sourceSignature, moment: 'chart_opening' });
}
const proposal = (target: PatientSummary, synthesis: PatientSummarySynthesisOperationOutcome) => orchestrateSummaryWithProposal({ summary: target, synthesis }).aiProposal;
const verdict = (target: PatientSummary, synthesis: PatientSummarySynthesisOperationOutcome) => {
    const result = proposal(target, synthesis);
    assert.deepEqual([result.reviewRequired, result.apply, result.clinicalWrites], [true, 'none', 0]);
    return 'reason' in result ? [result.status, result.reason] : [result.status];
};
const FAITHFUL: Sentences = [{ text: 'Ramipril è a 5 mg in scheda e a 10 mg nel documento.', lines: [1] }];

test('la base deterministica c’è sempre, anche senza IA', () => {
    const result = orchestrateSummaryWithProposal({ summary: current, previousSummary: previous });
    assert.equal(result.deterministicBaseline, current);
    assert.equal(result.comparison?.status, 'compared');
    assert.ok(result.elapsedDeterministicMs >= 0);
    assert.deepEqual(result.aiProposal, { status: 'unavailable', reason: 'not_requested', reviewRequired: true, apply: 'none', clinicalWrites: 0 });
    assert.equal(orchestrateSummaryWithProposal({ summary: current }).comparison, null);
    assert.deepEqual(verdict(current, { kind: 'lane_disabled' }), ['unavailable', 'lane_disabled']);
});

test('una proposta verificata che conserva il conflitto è disponibile con ricevuta e provenienza', async () => {
    const result = proposal(previous, await synthesize(previous, FAITHFUL));
    assert.ok(result.status === 'available');
    assert.deepEqual([result.conflictsPreserved, result.sentences.length, result.receipt.venue], [true, 1, 'local_process']);
    assert.ok(result.provenance);
});

test('un conflitto taciuto o riscritto fa rifiutare la proposta', async () => {
    for (const sentences of [
        [{ text: 'Metformina in corso, 500 mg.', lines: [3] }],
        [{ text: 'Ramipril in corso a 5 mg.', lines: [1] }],
        [{ text: 'Ramipril in corso a 10 mg.', lines: [1] }],
        [{ text: 'Ramipril è a 5 mg in scheda e a 10 mg nel documento.', lines: [2] }],
        [],
    ] satisfies Sentences[]) assert.deepEqual(verdict(previous, await synthesize(previous, sentences)), ['rejected', 'conflict_not_preserved'], JSON.stringify(sentences));
    const suspended = summary(10, { da_chiarire: [{ ...conflict, detail: 'in scheda: 5 mg, in corso · nel documento «lettera.pdf»: sospesa' }] });
    assert.deepEqual(verdict(suspended, await synthesize(suspended, [{ text: 'Ramipril risulta in corso in scheda e sospeso nel documento.', lines: [1] }])), ['available']);
    assert.deepEqual(verdict(suspended, await synthesize(suspended, [{ text: 'Ramipril risulta in corso in scheda.', lines: [1] }])), ['rejected', 'conflict_not_preserved']);
    assert.deepEqual(verdict(suspended, await synthesize(suspended, [{ text: 'Ramipril 5 mg risulta sospesa nel documento.', lines: [1] }])), ['rejected', 'conflict_not_preserved']);
    const combined = summary(10, { da_chiarire: [{ ...conflict, detail: 'in scheda: 5 mg, in corso · nel documento «lettera.pdf»: 10 mg, sospesa' }] });
    assert.deepEqual(verdict(combined, await synthesize(combined, [{ text: 'Ramipril è a 5 mg in scheda e a 10 mg nel documento.', lines: [1] }])), ['rejected', 'conflict_not_preserved']);
    assert.deepEqual(verdict(combined, await synthesize(combined, [{ text: 'Ramipril è a 5 mg in corso in scheda e a 10 mg sospeso nel documento.', lines: [1] }])), ['available']);
    const notInUse = summary(10, { da_chiarire: [{ ...conflict, detail: 'in scheda: 5 mg, in corso · nel documento «lettera.pdf»: non in uso' }] });
    assert.deepEqual(verdict(notInUse, await synthesize(notInUse, [{ text: 'Ramipril è a 5 mg in corso in scheda ma risulta non in uso nel documento.', lines: [1] }])), ['available']);
    assert.deepEqual(verdict(notInUse, await synthesize(notInUse, [{ text: 'Ramipril è a 5 mg in corso in scheda.', lines: [1] }])), ['rejected', 'conflict_not_preserved']);
    assert.deepEqual(verdict(notInUse, await synthesize(notInUse, [{ text: 'Il paziente non assume Ramipril.', lines: [1] }])), ['rejected', 'conflict_not_preserved']);
    assert.deepEqual(verdict(notInUse, await synthesize(notInUse, [{ text: 'Ramipril non più in corso, sospeso.', lines: [1] }])), ['rejected', 'conflict_not_preserved']);
    const concluded = summary(10, { da_chiarire: [{ ...conflict, detail: 'in scheda: 5 mg, in corso · nel documento «lettera.pdf»: conclusa' }] });
    assert.deepEqual(verdict(concluded, await synthesize(concluded, [{ text: 'Ramipril 5 mg risulta conclusa nel documento.', lines: [1] }])), ['rejected', 'conflict_not_preserved']);
    assert.deepEqual(verdict(concluded, await synthesize(concluded, [{ text: 'Ramipril è in corso a 5 mg in scheda e conclusa nel documento.', lines: [1] }])), ['available']);
    const toVerify = summary(10, { da_chiarire: [{ ...conflict, detail: 'in scheda: 5 mg, in corso · nel documento «lettera.pdf»: 10 mg, da verificare' }] });
    assert.deepEqual(verdict(toVerify, await synthesize(toVerify, [{ text: 'Ramipril è a 5 mg in scheda e a 10 mg nel documento.', lines: [1] }])), ['rejected', 'conflict_not_preserved']);
    assert.deepEqual(verdict(toVerify, await synthesize(toVerify, [{ text: 'Ramipril è in corso a 5 mg in scheda e a 10 mg da verificare nel documento.', lines: [1] }])), ['available']);
    const diagnosis = summary(10, { da_chiarire: [{ ...conflict, label: 'Problema', title: 'Scompenso cardiaco', detail: 'in scheda: I50.9 · nel documento «lettera.pdf»: esclusa' }] });
    assert.deepEqual(verdict(diagnosis, await synthesize(diagnosis, [{ text: 'Lo scompenso cardiaco in scheda è escluso dal documento.', lines: [1] }])), ['available']);
    assert.deepEqual(verdict(diagnosis, await synthesize(diagnosis, [{ text: 'Lo scompenso cardiaco è escluso dal documento.', lines: [1] }])), ['rejected', 'conflict_not_preserved']);
});

test('ogni dose e ogni stato del conflitto resta attribuito alla propria fonte', async () => {
    const SAME = 'in scheda: 5 mg, in corso · nel documento «lettera.pdf»: 10 mg', STATE = 'in scheda: 5 mg, in corso · nel documento «lettera.pdf»: sospesa';
    const BOTH = 'in scheda: 5 mg, in corso · nel documento «lettera.pdf»: 10 mg, sospesa', DECIMAL = 'in scheda: 2,5 mg · nel documento «lettera.pdf»: 1,25 mg';
    const SYNONYMS = 'in scheda: non in uso · nel documento «lettera.pdf»: sospesa';
    const cases: readonly (readonly [string, readonly string[], readonly string[]])[] = [
        [SAME, [
            'Ramipril è a 5 mg in scheda, mentre nel documento risulta 10 mg.', 'In scheda Ramipril è a 5 mg, nel documento a 10 mg.',
            'Nel documento Ramipril è a 10 mg e in scheda a 5 mg.', 'La scheda riporta Ramipril 5 mg, il referto 10 mg.',
            'Ramipril è a 10 mg nella lettera e a 5 mg in scheda.', 'Ramipril è registrato in scheda a 5 mg; nel documento è a 10 mg.',
            'Ramipril è a 5 mg in scheda.|Ramipril è a 10 mg nel documento.',
        ], [
            'Ramipril è a 10 mg in scheda e a 5 mg nel documento.', 'Ramipril è a 10 mg in scheda, mentre nel documento risulta 5 mg.',
            'In scheda Ramipril è a 10 mg, nel documento a 5 mg.', 'Nel documento Ramipril è a 5 mg e in scheda a 10 mg.',
            'La scheda riporta Ramipril 10 mg, il referto 5 mg.', 'Ramipril è a 5 mg nella lettera e a 10 mg in scheda.',
            'Ramipril è a 5 mg registrato nel documento e a 10 mg in scheda.', 'Ramipril è a 10 mg in scheda.|Ramipril è a 5 mg nel documento.',
            'Ramipril è a 5 mg e a 10 mg.', 'Ramipril è a 5 mg e a 10 mg, in scheda e nel documento.', 'Ramipril è a 5 mg in scheda e a 10 mg.',
            'Ramipril è a 5 mg in scheda e a 10 mg in corso nel documento.', 'Ramipril non è a 5 mg in scheda, a 10 mg nel documento.',
            'Ramipril è a 5 mg sospeso in scheda e a 10 mg nel documento.',
        ]],
        [STATE, [
            'Ramipril è sospeso nel documento ma in corso in scheda.', 'Ramipril in corso in scheda, non in uso, sospeso nel documento.',
            'Ramipril in corso in scheda, non in uso sospeso nel documento.', 'Ramipril in corso in scheda, non più attivo e interrotto nel documento.',
            'Ramipril in corso e non sospeso in scheda, sospeso nel documento.',
        ], [
            'Ramipril in corso in scheda, nel documento non risulta sospeso.', 'In scheda Ramipril era attivo ma è stato interrotto, nel documento non è più sospeso.',
            'Ramipril in corso in scheda, nel documento non è mai stato sospeso.', 'Ramipril in corso in scheda, sospeso ma poi attivo nel documento.',
            'Ramipril non è in corso in scheda, sospeso nel documento.',
            'Ramipril risulta sospeso in scheda e in corso nel documento.', 'Nel documento Ramipril è in corso, in scheda è sospeso.']],
        [BOTH, ['In scheda Ramipril è in corso a 5 mg, nel documento è sospeso a 10 mg.'], [
            'Ramipril è a 10 mg in corso in scheda e a 5 mg sospeso nel documento.', 'Ramipril è a 5 mg sospeso in scheda e a 10 mg in corso nel documento.',
            'Ramipril è a 10 mg sospeso in scheda e a 5 mg in corso nel documento.',
        ]],
        [DECIMAL, ['In scheda Ramipril è a 2,5 mg, nel documento a 1,25 mg.'], ['In scheda Ramipril è a 1,25 mg, nel documento a 2,5 mg.']],
        [SYNONYMS, ['Ramipril è non in uso in scheda e sospeso nel documento.'], ['Ramipril è sospeso in scheda e non in uso nel documento.']],
    ];
    const EXCLUDED = 'in scheda: I50.9 · nel documento «lettera.pdf»: esclusa';
    const problems: typeof cases = [
        ['Scompenso cardiaco', ['Lo scompenso cardiaco, registrato in scheda, è escluso dal documento.', 'Scompenso cardiaco attivo in scheda, non confermato nel documento.'], [
            'Scompenso cardiaco in scheda non escluso dal documento.', 'Scompenso cardiaco non registrato in scheda, escluso nel documento.',
            'Scompenso cardiaco non presente in scheda, escluso nel documento.', 'Scompenso cardiaco non in scheda, escluso nel documento.',
            'Scompenso cardiaco assente in scheda, escluso nel documento.', 'Scompenso cardiaco negato in scheda, escluso nel documento.',
        ]],
        ['Linfoma non Hodgkin, non specificato', ['Linfoma non Hodgkin in scheda, escluso dal documento.'], ['Linfoma non Hodgkin non registrato in scheda, escluso dal documento.']],
    ];
    const targets = [
        ...cases.map(([detail, ...texts]) => [{ ...conflict, detail }, ...texts] as const),
        ...problems.map(([title, ...texts]) => [{ ...conflict, label: 'Problema', title, detail: EXCLUDED }, ...texts] as const),
    ];
    for (const [item, faithful, misattributed] of targets) {
        const target = summary(10, { da_chiarire: [item] });
        const judge = async (text: string) => verdict(target, await synthesize(target, text.split('|').map(part => ({ text: part, lines: [1] }))));
        for (const text of faithful) assert.deepEqual(await judge(text), ['available'], text);
        for (const text of misattributed) assert.deepEqual(await judge(text), ['rejected', 'conflict_not_preserved'], text);
    }
});

test('un esito superato, alterato o di un’altra funzione viene rifiutato', async () => {
    const outcome = await synthesize(previous, FAITHFUL);
    assert.ok(outcome.kind === 'verified');
    assert.deepEqual(verdict(current, outcome), ['rejected', 'summary_changed']);
    assert.deepEqual(verdict(previous, { ...outcome, verification: { ...outcome.verification, status: 'stale' } }), ['rejected', 'summary_changed']);
    const [sentence] = outcome.verification.sentences;
    assert.ok(sentence);
    const forged = { ...sentence, text: 'Ramipril è a 5 mg in scheda, a 10 mg nel documento e a 80 mg altrove.' };
    assert.deepEqual(verdict(previous, { ...outcome, verification: { ...outcome.verification, sentences: [forged] } }), ['rejected', 'verification_mismatch']);
    assert.deepEqual(verdict(previous, { ...outcome, receipt: { ...outcome.receipt, capability: 'patient_insight' } }), ['rejected', 'receipt_mismatch']);
    assert.deepEqual(verdict({ ...previous, moment: { kind: 'renewal' } }, outcome), ['rejected', 'receipt_mismatch']);
});

test('senza frasi verificate o con risposta non valida resta solo la base', async () => {
    const empty = summary(10, { da_sapere: [therapy('r', 'Ramipril', '5 mg')] });
    assert.deepEqual(verdict(empty, await synthesize(empty, [], 'nothing_to_summarize')), ['rejected', 'no_verified_sentences']);
    assert.deepEqual(verdict(empty, await synthesize(empty, [{ text: 'Ramipril a 80 mg.', lines: [1] }])), ['rejected', 'no_verified_sentences']);
    assert.deepEqual(verdict(empty, await synthesize(empty, [], 'altro')), ['rejected', 'response_invalid']);
    const outcome = await synthesize(empty, []);
    assert.ok(outcome.kind === 'verified');
    const { receipt, provenance, request } = outcome;
    assert.deepEqual(verdict(empty, { kind: 'provider_failed', receipt, provenance, request, elapsedMs: 1 }), ['unavailable', 'provider_failed']);
});
