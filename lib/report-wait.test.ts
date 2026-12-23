import assert from 'node:assert/strict';
import test from 'node:test';

import type { DossierFact } from './domain/documents/dossier-import';
import { chosenReportWaits, matchReportWaits, reportWaitLabel, reportWaitRevision, type ReportDocument, type ReportWait } from './report-wait';

const NRE = '0300A4123456789';
const wait = (id: string, name: string, changes: Partial<ReportWait> = {}): ReportWait =>
    ({ id, version: 1, name, requestedAt: '2026-11-30', ...changes });
const abdomen = wait('eco', 'Ecografia addome', { reference: NRE });
const blood = wait('emo', 'Emocromo', { loinc: '58410-2' });
const heart = wait('cardio', 'Visita cardiologica');
const waits = [abdomen, blood, heart];
const report = (changes: Partial<ReportDocument> = {}): ReportDocument => ({
    key: 'a', classification: 'imaging_report', date: '2026-12-20', facts: [], request: false,
    text: `REFERTO\nNRE: 0300A 4123456789\nEcografia dell'addome completo. Nessuna lesione.`, ...changes,
});
const result = (changes: Partial<DossierFact> = {}): DossierFact => ({
    factId: 'f', kind: 'observation', origin: 'parser:lab', evidence: null, negated: false, decision: 'pending',
    values: { code: '58410-2', display: 'Emocromo', value: '4.8' }, ...changes,
});
const proposal = (document: ReportDocument, open: ReportWait[] = waits) => {
    const { possible, preselected } = matchReportWaits([document], open)[0]!;
    return { possible: possible.map(({ id }) => id), preselected };
};
const nothing = { possible: [], preselected: false };

test('il numero di ricetta dentro un referto propone già scelta la sola voce possibile', () => {
    assert.deepEqual(proposal(report()), { possible: ['eco'], preselected: true });
});

test('il codice LOINC di un risultato letto nel documento è una prova forte', () => {
    const lab = report({ classification: 'lab_report', text: 'Laboratorio inventato', facts: [result()] });
    assert.deepEqual(proposal(lab), { possible: ['emo'], preselected: true });
    for (const weak of [result({ negated: true }), result({ decision: 'rejected' }), result({ origin: 'prepared' }),
        result({ origin: 'manual' }), result({ kind: 'service_prescription' })]) {
        assert.deepEqual(proposal({ ...lab, facts: [weak] }), nothing);
    }
});

test('il solo nome dell’esame mostra la voce senza sceglierla', () => {
    const text = 'REFERTO. Si esegue visita cardiologica di controllo.';
    assert.deepEqual(proposal(report({ classification: 'specialist_report', text })), { possible: ['cardio'], preselected: false });
    assert.deepEqual(proposal(report({ text: 'REFERTO. Visita oculistica.' })), nothing);
    assert.deepEqual(proposal(report({ text: 'REFERTO. Megaemocromo.' })), nothing);
});

test('con più voci possibili nessuna è già scelta', () => {
    const doppler = wait('doppler', 'Ecocolordoppler', { reference: NRE });
    assert.deepEqual(proposal(report(), [abdomen, doppler]), { possible: ['eco', 'doppler'], preselected: false });
    assert.deepEqual(proposal(report({ text: `${report().text} Precedente visita cardiologica.` })),
        { possible: ['eco', 'cardio'], preselected: false });
});

test('un’impegnativa con lo stesso numero di ricetta non propone nulla', () => {
    for (const classification of ['specialist_service_prescription', 'lab_prescription', 'imaging_prescription', 'medication_prescription', 'unknown', 'visit_transcript'] as const) {
        assert.deepEqual(proposal(report({ classification })), nothing, classification);
    }
    assert.deepEqual(proposal(report({ request: true })), nothing);
    for (const text of [`PROMEMORIA PER L'ASSISTITO ${NRE} Ecografia addome`, `Priorità prescrizione: D ${NRE} Referto atteso per ecografia addome`,
        `Codice autenticazione 123 ${NRE} ecografia addome`]) {
        assert.deepEqual(proposal(report({ text })), nothing, text);
    }
});

test('senza la parola referto il numero di ricetta mostra soltanto la voce', () => {
    assert.deepEqual(proposal(report({ text: `Richiesta ${NRE}` })), { possible: ['eco'], preselected: false });
});

test('un referto precedente alla richiesta, senza data o senza testo non propone nulla', () => {
    assert.deepEqual(proposal(report({ date: '2026-11-29' })), nothing);
    assert.deepEqual(proposal(report({ date: '2026-11-30' })).possible, ['eco']);
    assert.deepEqual(proposal(report({ date: null })), nothing);
    assert.deepEqual(proposal(report({ text: null })), nothing);
});

test('un riferimento che non è un numero di ricetta non prova nulla', () => {
    assert.deepEqual(proposal(report({ text: 'REFERTO 12' }), [{ ...heart, reference: '12' }]), nothing);
});

test('due documenti per la stessa attesa non ne scelgono nessuno', () => {
    const both = matchReportWaits([report(), report({ key: 'b' })], waits);
    assert.deepEqual(both.map(({ key, possible, preselected }) => [key, possible.length, preselected]), [['a', 1, false], ['b', 1, false]]);
});

test('si chiude solo ciò che è scelto, nella versione mostrata', () => {
    const strong = matchReportWaits([report()], waits)[0]!;
    const chosen = (choices: Record<string, string[]>, proposals = [strong]) => chosenReportWaits(proposals, choices).a!.map(({ id, version }) => [id, version]);
    assert.deepEqual(chosen({}), [['eco', 1]]);
    assert.deepEqual(chosen({ a: [] }), []);
    const many = [{ key: 'a', possible: waits, preselected: false }];
    assert.deepEqual(chosen({}, many), []);
    assert.deepEqual(chosen({ a: ['none:a'] }, many), []);
    assert.deepEqual(chosen({ a: [reportWaitRevision(abdomen), reportWaitRevision(heart)] }, many), [['eco', 1], ['cardio', 1]]);
    assert.deepEqual(chosen({ a: [reportWaitRevision({ ...abdomen, version: 2 })] }, many), []);
});

test('la riga dice esame e giorno della richiesta', () => {
    assert.equal(reportWaitLabel(abdomen, 2026), 'Ecografia addome, chiesta il 30/11');
    assert.equal(reportWaitLabel(abdomen, 2027), 'Ecografia addome, chiesta il 30/11/2026');
});
