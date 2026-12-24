import assert from 'node:assert/strict';
import test from 'node:test';

import { extractDossierCandidates, findExplicitDocumentDate, type DossierFact } from './domain/documents/dossier-import';
import type { Observation, ServicePrescription, ServicePrescriptionItem } from './db';
import { settleReportWaits } from './hooks/use-report-waits';
import { LOCKED_DATA_PLACEHOLDER } from './locked-field-guard';
import { chooseReportWaits, chosenReportWaits, matchReportWaits, reportWaitLabel, reportWaitRevision, reportWaitsOf, type ReportDocument, type ReportWait } from './report-wait';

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
    const { possible, preselected } = matchReportWaits([document], { open, settled: [] })[0]!;
    return { possible: possible.map(({ id }) => id), preselected };
};
const nothing = { possible: [], preselected: false };
const visit = wait('cardio', 'Visita cardiologica', { reference: NRE });
function sheet(fileName: string, lines: string[], separator = ' '): ReportDocument {
    const text = lines.join(separator);
    const date = findExplicitDocumentDate(text, fileName)?.date ?? null;
    const { classification, facts } = extractDossierCandidates({ fileName, text, documentDate: date, exemptionCodes: new Set(),
        units: [{ index: 1, start: 0, end: text.length, kind: 'page' }] });
    return { key: fileName, classification, date, text, facts, request: false };
}
const HEAD = ['Ospedale di prova', 'Cognome: Prova', 'Nome: Carla'];

test('il numero di ricetta dentro un referto propone già scelta la sola voce possibile', () => {
    assert.deepEqual(proposal(report()), { possible: ['eco'], preselected: true });
});

test('il codice LOINC di un risultato letto nel documento è una prova forte', () => {
    const lab = report({ classification: 'lab_report', text: 'Laboratorio inventato. Data accettazione: 20/12/2026', facts: [result()] });
    assert.deepEqual(proposal(lab), { possible: ['emo'], preselected: true });
    assert.deepEqual(proposal({ ...lab, text: `${lab.text!} Richiesta di emocromo` }), nothing);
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

test('prenotazione, impegnativa, accettazione, ricevuta e ritiro non propongono nulla, anche con il numero di ricetta', () => {
    const sheets: Array<[string, string[]]> = [
        ['2026-12-05 prenotazione visita.pdf', ['FOGLIO DI PRENOTAZIONE', `Numero ricetta: ${NRE}`, 'Prestazione: Visita cardiologica', 'Appuntamento: 15/01/2027 ore 9', 'Portare i referti precedenti.', 'Data: 05/12/2026']],
        ['2026-12-05__imaging__richiesta.pdf', ['Si richiede: Visita cardiologica', `NRE ${NRE}`, 'Quesito diagnostico: come da referto precedente', 'Data: 05/12/2026']],
        ['2026-12-05__imaging__visita.pdf', ['Visita cardiologica', `Ricetta ${NRE}`, 'QUESITO DIAGNOSTICO: COME DA REFERTO ALLEGATO', 'Data: 05/12/2026']],
        ['impegnativa visita 2026-12-05.pdf', ['Impegnativa', 'Visita cardiologica', `Ricetta ${NRE}`, 'Referto ECG: fibrillazione atriale', 'Data: 05/12/2026']],
        ['visita 2026-12-05.pdf', ['Prescrivo visita cardiologica', `Ricetta ${NRE}`, 'Referto del 10/09/2026: fibrillazione atriale', 'Data: 05/12/2026']],
        ['2026-12-20__laboratorio__accettazione.pdf', ['FOGLIO DI ACCETTAZIONE', `Ricetta ${NRE}`, 'Visita cardiologica', 'Referto disponibile dal 21/12/2026', 'Data: 20/12/2026']],
        ['2026-12-20__laboratorio__accettazione.pdf', ['Data accettazione: 20/12/2026', `Ricetta ${NRE}`, 'Visita cardiologica', 'Data referto prevista: 21/12/2026']],
        ['ricevuta ticket visita 2026-12-20.pdf', ['RICEVUTA TICKET', `Ricetta ${NRE}`, 'Visita cardiologica euro 22,50', 'Per il ritiro del referto esibire la ricevuta.', 'Data: 20/12/2026']],
        ['ritiro referto visita 2026-12-20.pdf', ['RITIRO REFERTO', `Ricetta ${NRE}`, 'Visita cardiologica', 'Data: 20/12/2026']],
    ];
    for (const [name, lines] of sheets) for (const separator of [' ', '\n']) {
        const document = sheet(name, [...HEAD, ...lines], separator);
        assert.match(document.classification, /_report$/u, name);
        assert.deepEqual(proposal(document, [visit]), nothing, `${name}: ${lines[0]!}`);
    }
});

test('un referto si riconosce dal titolo o dalla data del referto, non da una citazione', () => {
    const cardio = (...lines: string[]) => proposal(sheet('2026-12-20__visita_specialistica__cardio.pdf', [...HEAD, ...lines, `Ricetta ${NRE}`, 'Visita cardiologica']), [visit]);
    for (const lines of [['REFERTO VISITA CARDIOLOGICA'], ['Referto ambulatoriale'], ['Data referto: 20/12/2026'], ['Data del referto: 20/12/2026'], ['Data refertazione: 20/12/2026'],
        ['Data accettazione: 20/12/2026', 'N. richiesta 12', 'REFERTO'], ['Data e ora accettazione: 20/12/2026 8:00', 'Accettazione n. 3', 'Richiesta 0012', 'REFERTO']]) {
        assert.deepEqual(cardio(...lines), { possible: ['cardio'], preselected: true }, lines[0]);
    }
    for (const lines of [['Come da referto precedente'], ['Visto referto ECG'], ['Portare i referti'], ['REFERTO PRECEDENTE: nella norma'], ['VISTO IL REFERTO DI SETTEMBRE'], ['Referto del 10/09/2026 nella norma'], ['In attesa di referto'],
        ['REFERTO', 'Prossimo appuntamento fra sei mesi'], ['REFERTO', 'Si richiede ecocardiogramma'], ['Quesito diagnostico: aritmia', 'REFERTO'], ['Conclusioni: si richiede ecocardiogramma'], [`Ricetta ${NRE}`, 'Data referto: da definire']]) {
        assert.deepEqual(cardio(...lines), { possible: ['cardio'], preselected: false }, lines.join(' '));
    }
    const after = (...lines: string[]) => proposal(sheet('visita 2026-12-20.pdf', [...HEAD, 'Visita cardiologica', `Ricetta ${NRE}`, ...lines]), [visit]);
    assert.deepEqual(after('Referto ECG: fibrillazione atriale'), { possible: ['cardio'], preselected: false });
    assert.deepEqual(after('Data referto: 20/12/2026'), { possible: ['cardio'], preselected: true });
});

test('un esame di laboratorio citato in una lettera mostra la voce senza sceglierla', () => {
    const letter = report({ classification: 'specialist_report', text: 'REFERTO VISITA. In laboratorio il 10/09.', facts: [result()] });
    assert.deepEqual(proposal(letter), { possible: ['emo'], preselected: false });
});

test('il referto di un esame non sceglie l’altro esame della stessa ricetta', () => {
    const holter = wait('holter', 'Holter pressorio', { reference: NRE });
    const closed: ReportWait = { ...visit, version: 2, document: 'documento-a' };
    const text = `REFERTO VISITA CARDIOLOGICA\nNRE ${NRE}\nEseguita visita cardiologica.`;
    const read = (changes: Partial<ReportDocument>, settled = [closed]) => {
        const { possible, preselected } = matchReportWaits([report({ classification: 'specialist_report', text, ...changes })], { open: [holter], settled })[0]!;
        return [possible.map(({ id }) => id), preselected];
    };
    assert.deepEqual(read({ attachmentId: 'documento-a' }), [['holter'], false]);
    assert.deepEqual(read({}), [['holter'], false]);
    assert.deepEqual(read({}, [{ ...closed, document: undefined }]), [['holter'], false]);
    assert.deepEqual(read({ text: `${text} Si consiglia Holter pressorio.` }), [['holter'], false]);
    assert.deepEqual(read({ text: `REFERTO AMBULATORIALE\nNRE ${NRE}` }), [['holter'], false]);
    const own = `REFERTO HOLTER PRESSORIO\nNRE ${NRE}`;
    assert.deepEqual(read({ text: own }), [['holter'], true]);
    assert.deepEqual(read({ text: own, attachmentId: 'documento-a' }), [['holter'], false]);
    assert.deepEqual(read({}, [{ ...closed, reference: '0300A4987654321', document: undefined }]), [['holter'], true]);
});

test('un referto che nomina una ricetta nuova non sceglie l’esame ancora da fare', () => {
    const later = '0300A4987654321';
    const next = (requestedAt: string, ...lines: string[]) => proposal(sheet('2026-12-20__visita_specialistica__cardio.pdf',
        [...HEAD, 'REFERTO VISITA CARDIOLOGICA', 'Data referto: 20/12/2026', ...lines]), [wait('eco', 'Ecografia addome', { reference: later, requestedAt })]);
    const shown = { possible: ['eco'], preselected: false };
    assert.deepEqual(next('2026-12-20', `Ecografia addome, ricetta ${later}`), shown);
    assert.deepEqual(next('2026-12-19', `Numero ricetta: 0300A 4123456789`, `Ecografia addome, ricetta ${later}`), shown);
    for (const line of ['Prescritta', 'Si rilascia ricetta per', 'Si programma', 'Si consiglia', 'Prossima', 'Controllo con', 'Da eseguire', 'Conclusioni:', 'Indicazioni:']) {
        assert.deepEqual(next('2026-12-19', `${line} ecografia addome, NRE ${later}`), shown, line);
    }
    assert.deepEqual(next('2026-12-19', `Numero ricetta: ${later}`, 'Ricetta 0300A 4987654321', 'Si consiglia ecografia addome'), { possible: ['eco'], preselected: true });
    assert.deepEqual(proposal(sheet('2026-12-20__visita_specialistica__cardio.pdf', [...HEAD, 'REFERTO VISITA CARDIOLOGICA DI CONTROLLO', `Ricetta ${NRE}`]), [visit]),
        { possible: ['cardio'], preselected: true });
});

test('un esame richiesto lo stesso giorno del referto si mostra senza sceglierlo, anche dal risultato', () => {
    const lab = report({ classification: 'lab_report', text: 'Laboratorio inventato', facts: [result()] });
    assert.deepEqual(proposal({ ...lab, date: '2026-11-30' }), { possible: ['emo'], preselected: false });
    assert.deepEqual(proposal({ ...lab, date: '2026-12-01' }), { possible: ['emo'], preselected: true });
});

test('un referto parziale o un esame non eseguito mostra la voce senza sceglierla', () => {
    const lab = (...lines: string[]) => proposal(sheet('2026-12-20__laboratorio__coltura.pdf', [...HEAD, 'REFERTO DI LABORATORIO', `Ricetta ${NRE}`, 'Data referto: 20/12/2026', ...lines]),
        [wait('uro', 'Urinocoltura', { reference: NRE })]);
    for (const line of ['REFERTO PARZIALE', 'Referto provvisorio', 'Urinocoltura: in corso', 'Urinocoltura: segue referto', 'Urinocoltura: seguirà definitivo', 'Urinocoltura non eseguita',
        'Urinocoltura: non è stato effettuato il prelievo', 'La paziente non si è presentata',
        'Campione non idoneo', 'Campione non pervenuto', 'Risultato non validato', 'Campione contaminato, ripetere il prelievo', 'Urinocoltura annullata', 'Esame rinviato', 'Prelievo interrotto']) {
        assert.deepEqual(lab(line), { possible: ['uro'], preselected: false }, line);
    }
    for (const line of ['Urinocoltura negativa', 'Terapia in corso: nessuna', 'Terapia antibiotica in corso', 'Il campione non presenta crescita']) {
        assert.deepEqual(lab(line), { possible: ['uro'], preselected: true }, line);
    }
});

test('senza la parola referto il numero di ricetta mostra soltanto la voce', () => {
    assert.deepEqual(proposal(report({ text: `Esame ${NRE}` })), { possible: ['eco'], preselected: false });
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
    const both = matchReportWaits([report(), report({ key: 'b' })], { open: waits, settled: [] });
    assert.deepEqual(both.map(({ key, possible, preselected }) => [key, possible.length, preselected]), [['a', 1, false], ['b', 1, false]]);
});

test('si chiude solo ciò che è scelto, nella versione mostrata', () => {
    const strong = matchReportWaits([report()], { open: waits, settled: [] })[0]!;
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
    assert.equal(reportWaitLabel(abdomen, [], 2026), 'Ecografia addome, chiesta il 30/11');
    assert.equal(reportWaitLabel(abdomen, [], 2027), 'Ecografia addome, chiesta il 30/11/2026');
    assert.equal(reportWaitLabel(abdomen, [abdomen, heart, { ...abdomen, id: 'b', requestedAt: '2026-11-29' }], 2026), 'Ecografia addome, chiesta il 30/11');
    assert.equal(reportWaitLabel(abdomen, [abdomen, { ...abdomen, id: 'b' }], 2026), `Ecografia addome, chiesta il 30/11, ricetta ${NRE}`);
});

test('un’attesa scelta per un documento si toglie dagli altri', () => {
    const first = reportWaitRevision(abdomen), second = reportWaitRevision(heart);
    assert.deepEqual(chooseReportWaits({ a: [first, second], b: ['none:b'] }, 'b', [first]), { a: [second], b: [first] });
});

const recipe: ServicePrescription = { id: 'r', patientId: 'p', prescribedAt: new Date(2026, 10, 30, 9), status: 'prescribed', category: 'other', serviceName: 'Ricetta',
    requestReference: NRE, source: 'manual', version: 1, createdAt: new Date(0) };
const exam = (id: string, changes: Partial<ServicePrescriptionItem> = {}): ServicePrescriptionItem => ({ id, patientId: 'p', prescriptionId: 'r', ordinal: 1, status: 'prescribed',
    serviceName: id, matchStatus: 'unmatched', version: 1, createdAt: new Date(0), ...changes });
const measured: Observation = { id: 'o', patientId: 'p', codeSystem: 'LOINC', code: '58410-2', display: 'Emocromo', unitSystem: 'UCUM', unitCode: '1', value: 1,
    servicePrescriptionItemId: 'misurata', observedAt: new Date(0), createdAt: new Date(0) };

test('sono in attesa solo le voci senza referto, senza risultato e non annullate', () => {
    const items = [exam('prescritta'), exam('prenotata', { status: 'booked' }), exam('eseguita', { status: 'performed', codeSystem: 'LOINC', serviceCode: '58410-2' }),
        exam('misurata'), exam('annullata', { status: 'cancelled' }), exam('ricevuta', { status: 'report_received', reportDocumentId: 'documento-a' }), exam('orfana', { prescriptionId: 'altra' })];
    const { open, settled } = reportWaitsOf([recipe], items, [measured]);
    assert.deepEqual(open.map(({ id }) => id), ['prescritta', 'prenotata', 'eseguita']);
    assert.deepEqual(open[2], { id: 'eseguita', version: 1, name: 'eseguita', requestedAt: '2026-11-30', reference: NRE, loinc: '58410-2', document: undefined });
    assert.deepEqual(settled.map(({ id, document }) => [id, document]), [['misurata', undefined], ['annullata', undefined], ['ricevuta', 'documento-a']]);
});

test('se una voce non si decifra nessuna attesa è proposta e ciò che è chiuso resta visibile', () => {
    const received = exam('ricevuta', { status: 'report_received', reportDocumentId: 'documento-a' });
    for (const [row, items] of [[recipe, [exam('a'), exam('b', { serviceName: LOCKED_DATA_PLACEHOLDER }), received]],
        [{ ...recipe, requestReference: LOCKED_DATA_PLACEHOLDER }, [exam('a'), received]]] as const) {
        const { open, settled } = reportWaitsOf([row], items, []);
        assert.deepEqual([open, settled.map(({ document }) => document)], [[], ['documento-a']]);
    }
});

test('un’attesa cambiata si distingue da un esito incerto e il messaggio dice che cosa fare', async t => {
    let answers: number[] = [];
    const sent: unknown[] = [];
    t.mock.method(globalThis, 'fetch', async (url: unknown, options: RequestInit) => {
        sent.push([url, JSON.parse(String(options.body))]);
        return Response.json({}, { status: answers.shift()! });
    });
    const settle = (action: 'receive' | 'reopen', statuses: number[]) => { answers = statuses; return settleReportWaits('p', 'doc', action, waits); };
    await assert.rejects(settle('receive', [200, 409]), { name: 'ReportWaitChangedError',
        message: /^Il referto non ha chiuso: Emocromo, chiesta il [\d/]+; Visita cardiologica, chiesta il [\d/]+\. L’attesa è cambiata: controlla e riprova\.$/u });
    assert.deepEqual(sent, ['eco', 'emo'].map(id => [`/api/service-prescription-items/${id}`, { version: 1, patientId: 'p', reportAction: 'receive', attachmentId: 'doc' }]));
    await assert.rejects(settle('reopen', [409]), { name: 'ReportWaitChangedError', message: 'L’attesa è cambiata dopo la chiusura. Se serve, riaprila in Prestazioni.' });
    await assert.rejects(settle('receive', [500]), { name: 'Error', message: 'report_unconfirmed' });
    await settle('receive', [200, 200, 200]);
});
