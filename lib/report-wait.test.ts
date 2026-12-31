import { expandDemoIdentifiers } from './fixtures/demo-identifiers.mjs';
import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';

import { extractDossierCandidates, findExplicitDocumentDate, type DossierFact } from './domain/documents/dossier-import';
import type { Observation, ServicePrescription, ServicePrescriptionItem } from './db';
import type { DossierAcquireOutcome } from './document-dossier-session';
import { settleAcquiredWaits, settleReportWaits, unconfirmedReportWaits } from './hooks/use-report-waits';
import { LOCKED_DATA_PLACEHOLDER } from './locked-field-guard';
import { chosenReportWaits, matchReportWaits, reportWaitLabel, reportWaitRevision, reportWaitsOf, type ReportDocument, type ReportWait } from './report-wait';

const NRE = expandDemoIdentifiers('NRE_TEST_000001');
const wait = (id: string, name: string, changes: Partial<ReportWait> = {}): ReportWait =>
    ({ id, version: 1, name, requestedAt: '2026-11-30', ...changes });
const abdomen = wait('eco', 'Ecografia addome', { reference: NRE });
const blood = wait('emo', 'Emocromo', { loinc: '58410-2' });
const heart = wait('cardio', 'Visita cardiologica');
const waits = [heart, blood, abdomen];
const report = (changes: Partial<ReportDocument> = {}): ReportDocument => ({
    key: 'a', classification: 'imaging_report', date: '2026-12-20', facts: [], request: false, text: `REFERTO\nNRE: ${NRE.slice(0, 5)} ${NRE.slice(5)}`, ...changes,
});
const result = (changes: Partial<DossierFact> = {}): DossierFact => ({
    factId: 'f', kind: 'observation', origin: 'parser:lab', evidence: null, negated: false, decision: 'pending',
    values: { code: '58410-2', display: 'Emocromo', value: '4.8' }, ...changes,
});
const possible = (document: ReportDocument, open: ReportWait[] = waits) => matchReportWaits(document, open).possible.map(({ id }) => id);
function sheet(fileName: string, lines: string[]): ReportDocument {
    const text = ['Ospedale di prova', 'Cognome: Prova', 'Nome: Xloga', ...lines].join('\n');
    const date = findExplicitDocumentDate(text, fileName)?.date ?? null;
    const { classification, facts } = extractDossierCandidates({ fileName, text, documentDate: date, exemptionCodes: new Set(),
        units: [{ index: 1, start: 0, end: text.length, kind: 'page' }] });
    return { key: fileName, classification, date, text, facts, request: false };
}

test('le attese trovate si elencano per numero di ricetta, poi codice, poi nome', () => {
    assert.deepEqual(possible(report()), ['eco']);
    assert.deepEqual(possible(report({ facts: [result()] })), ['eco', 'emo']);
    assert.deepEqual(possible(report({ facts: [result()], text: `${report().text} Visita cardiologica` })), ['eco', 'emo', 'cardio']);
    assert.deepEqual(possible(report({ text: 'REFERTO. Visita oculistica.' })), []);
    assert.deepEqual(possible(report({ text: null })), []);
});

test('nessuna attesa nasce scelta, qualunque cosa dica il foglio', () => {
    const visit = { ...heart, reference: NRE };
    const recipe = `Ricetta ${NRE}`;
    for (const lines of [['REFERTO VISITA CARDIOLOGICA', recipe], ['REFERTO PARZIALE', recipe], ['REFERTO VISITA CARDIOLOGICA', recipe, 'Esame non svolto'],
        ['REFERTO VISITA OCULISTICA', `In anamnesi visita cardiologica con ricetta ${NRE}`], ['REFERTO VISITA OCULISTICA', `Ricetta ${expandDemoIdentifiers('NRE_TEST_000002').match(/.{5}/gu)?.join('-')}`, recipe],
        ['CONSENSO INFORMATO', recipe], ['Prossimo appuntamento: visita cardiologica']]) {
        const proposal = matchReportWaits(sheet('2026-12-20__visita_specialistica__cardio.pdf', [...lines, 'Data: 20/12/2026']), [visit]);
        assert.deepEqual([proposal.possible, chosenReportWaits(proposal, {})], [[visit], []], lines[0]);
    }
    const history = sheet('2026-12-20__laboratorio__analisi.pdf', ['REFERTO DI LABORATORIO', 'Creatinina 0,9 mg/dL 0,6-1,2', 'Valore precedente 10/09', 'Glicemia 110 mg/dL 70-99', 'Data: 20/12/2026']);
    const glucose = matchReportWaits(history, [wait('glic', 'Glucosio', { loinc: '2345-7' })]);
    assert.deepEqual([glucose.possible.length, chosenReportWaits(glucose, {})], [1, []]);
});

test('solo un referto che non è una ricetta propone le attese', () => {
    for (const classification of ['lab_report', 'imaging_report', 'specialist_report'] as const) assert.deepEqual(possible(report({ classification })), ['eco'], classification);
    for (const classification of ['specialist_service_prescription', 'lab_prescription', 'imaging_prescription', 'medication_prescription', 'unknown', 'visit_transcript'] as const) {
        assert.deepEqual(possible(report({ classification })), [], classification);
    }
    assert.deepEqual(possible(report({ request: true })), []);
});

test('l’attesa chiesta dopo la data del documento, o un documento senza data, non si propone', () => {
    assert.deepEqual(possible(report({ date: '2026-11-29' })), []);
    assert.deepEqual(possible(report({ date: '2026-11-30' })), ['eco']);
    assert.deepEqual(possible(report({ date: null })), []);
});

test('il numero di ricetta si trova anche spezzato e deve essere un numero di ricetta', () => {
    assert.deepEqual(possible(report({ text: `REFERTO ${NRE.match(/.{5}/gu)?.join('-')}` })), ['eco']);
    assert.deepEqual(possible(report({ text: `REFERTO ${expandDemoIdentifiers('NRE_TEST_000014').slice(0, 5)} ${expandDemoIdentifiers('NRE_TEST_000014').slice(5)}` })), []);
    assert.deepEqual(possible(report({ text: 'REFERTO 12' }), [{ ...heart, reference: '12' }]), []);
});

test('il codice conta se è di un risultato letto e non scartato', () => {
    const lab = (fact: DossierFact) => possible(report({ classification: 'lab_report', text: 'Laboratorio inventato', facts: [fact] }));
    assert.deepEqual(lab(result()), ['emo']);
    for (const weak of [result({ negated: true }), result({ decision: 'rejected' }), result({ kind: 'service_prescription' }), result({ values: {} })]) assert.deepEqual(lab(weak), []);
});

test('il nome si trova con tutte le sue parole, senza contare accenti e preposizioni', () => {
    const named = (name: string, text: string) => possible(report({ text }), [wait('a', name)]).length === 1;
    assert.ok(named('Ecografia dell’addome', 'Ecografia addome completo'));
    assert.ok(named('Densità ossea con morfometria', 'DENSITA OSSEA, MORFOMETRIA'));
    assert.ok(!named('Ecografia addome', 'Ecografia tiroidea'));
    assert.ok(!named('Emocromo', 'Megaemocromo'));
    assert.ok(named('Ricerca del sangue occulto nelle feci', 'FECI, sangue occulto: ricerca negativa'));
    assert.ok(named('TSH e FT4', 'TSH 2,1 FT4 12'));
});

test('le sigle brevi contano: il foglio della TC non propone RM e RX della stessa parte', () => {
    const chest = ['TC', 'RM', 'RX'].map(name => wait(name, name + ' torace'));
    for (const sign of ['TC', 'RM', 'RX']) {
        const paper = sheet('2026-12-20__imaging__torace.pdf', ['REFERTO', sign + ' TORACE', 'Data referto: 20/12/2026']);
        assert.deepEqual(possible(paper, chest), [sign]);
    }
    const named = (name: string, text: string) => possible(report({ text }), [wait('a', name)]).length === 1;
    assert.ok(named('TC', 'TC torace'));
    for (const [name, other] of [['PT', 'Creatinina'], ['K', 'Sodio'], ['Vitamina E', 'Vitamina D'], ['Anticorpi epatite A', 'Anticorpi epatite B'], ['Ricerca cellule LE', 'Ricerca cellule neoplastiche']] as const) {
        assert.deepEqual([named(name, name.toUpperCase()), named(name, other)], [true, false], name);
    }
});

test('si chiude solo ciò che è scelto, nella versione mostrata e per un solo documento', () => {
    const many = { key: 'a', possible: waits };
    const chosen = (choices: Record<string, string>, key = 'a') => chosenReportWaits({ ...many, key }, choices).map(({ id }) => id);
    assert.deepEqual(chosen({}), []);
    assert.deepEqual(chosen({ [reportWaitRevision(abdomen)]: 'a', [reportWaitRevision(heart)]: 'a' }), ['cardio', 'eco']);
    assert.deepEqual(chosen({ [reportWaitRevision({ ...abdomen, version: 2 })]: 'a' }), []);
    assert.deepEqual(chosen({ [reportWaitRevision(abdomen)]: '' }), []);
    assert.deepEqual([chosen({ [reportWaitRevision(abdomen)]: 'b' }), chosen({ [reportWaitRevision(abdomen)]: 'b' }, 'b')], [[], ['eco']]);
});

test('la riga dice esame e giorno della richiesta', () => {
    assert.equal(reportWaitLabel(abdomen, [], 2026), 'Ecografia addome, chiesta il 30/11');
    assert.equal(reportWaitLabel(abdomen, [], 2027), 'Ecografia addome, chiesta il 30/11/2026');
    assert.equal(reportWaitLabel(abdomen, [abdomen, heart, { ...abdomen, id: 'b', requestedAt: '2026-11-29' }], 2026), 'Ecografia addome, chiesta il 30/11');
    assert.equal(reportWaitLabel(abdomen, [abdomen, { ...abdomen, id: 'b' }], 2026), `Ecografia addome, chiesta il 30/11, ricetta ${NRE}`);
});

const recipe: ServicePrescription = { id: 'r', patientId: 'p', prescribedAt: new Date(2026, 10, 30, 9), status: 'prescribed', category: 'other', serviceName: 'Ricetta',
    requestReference: NRE, source: 'manual', version: 1, createdAt: new Date(0) };
const exam = (id: string, changes: Partial<ServicePrescriptionItem> = {}): ServicePrescriptionItem => ({ id, patientId: 'p', prescriptionId: 'r', ordinal: 1, status: 'prescribed',
    serviceName: id, matchStatus: 'unmatched', version: 1, createdAt: new Date(0), ...changes });
test('la scheda scarta la voce attribuita alla ricetta di un’altra persona', () => {
    assert.deepEqual(reportWaitsOf([recipe], [exam('altro', { patientId: 'altro' })], []), { open: [], settled: [] });
});

const measured: Observation = { id: 'o', patientId: 'p', codeSystem: 'LOINC', code: '58410-2', display: 'Emocromo', unitSystem: 'UCUM', unitCode: '1', value: 1,
    servicePrescriptionItemId: 'misurata', observedAt: new Date(0), createdAt: new Date(0) };

test('un referto di un’altra persona e un risultato rimosso lasciano aperto l’esame', () => {
    for (const row of [{ ...measured, patientId: 'altro' }, { ...measured, deletedAt: new Date() }]) {
        const { open, settled } = reportWaitsOf([recipe], [exam('misurata')], [row]);
        assert.deepEqual(open.map(item => item.id), ['misurata']);
        assert.deepEqual(settled, []);
    }
});

test('sono in attesa solo le voci senza referto, senza risultato e non annullate', () => {
    const items = [exam('prescritta'), exam('prenotata', { status: 'booked' }), exam('eseguita', { status: 'performed', codeSystem: 'LOINC', serviceCode: '58410-2' }),
        exam('misurata'), exam('annullata', { status: 'cancelled' }), exam('ricevuta', { status: 'report_received', reportDocumentIds: ['documento-a'] }), exam('orfana', { prescriptionId: 'altra' })];
    const { open, settled } = reportWaitsOf([recipe], items, [measured]);
    assert.deepEqual(open.map(({ id }) => id), ['prescritta', 'prenotata', 'eseguita']);
    assert.equal(reportWaitsOf([recipe], [exam('nomenclatore', { codeSystem: 'SSN', serviceCode: '58410-2' })], []).open[0]?.loinc, undefined);
    assert.deepEqual(open[2], { id: 'eseguita', version: 1, name: 'eseguita', requestedAt: '2026-11-30', reference: NRE, loinc: '58410-2', documents: undefined });
    assert.deepEqual(settled.map(({ id, documents }) => [id, documents]), [['misurata', undefined], ['annullata', undefined], ['ricevuta', ['documento-a']]]);
});

test('se una voce non si decifra nessuna attesa è proposta e ciò che è chiuso resta visibile', () => {
    const received = exam('ricevuta', { status: 'report_received', reportDocumentIds: ['documento-a'] });
    for (const [row, items] of [[recipe, [exam('a'), exam('b', { serviceName: LOCKED_DATA_PLACEHOLDER }), received]],
        [{ ...recipe, requestReference: LOCKED_DATA_PLACEHOLDER }, [exam('a'), received]]] as const) {
        const { open, settled } = reportWaitsOf([row], items, []);
        assert.deepEqual([open, settled.map(({ documents }) => documents)], [[], [['documento-a']]]);
    }
});

const currentness = { sourceRef: 'a'.repeat(64), revision: 4, freshnessEpoch: 4 };
const stored = { attachment: { id: 'doc', currentness }, record: { source: { sha256: 'letto' } } };
function host(t: TestContext, sha = 'letto', refuse: (id: string) => number = () => 200) {
    const sent: unknown[] = [], closed = new Map<string, string>();
    const read = { status: 200 };
    t.mock.method(globalThis, 'fetch', async (url: string, options: RequestInit) => {
        if (options.method !== 'PUT') return Response.json(waits.map(({ id }) => ({ id, reportDocumentIds: [closed.get(id)] })), { status: read.status });
        const id = url.split('/').at(-1)!, body = JSON.parse(String(options.body)), status = refuse(id);
        sent.push([id, body]);
        if (status === 0) throw new TypeError('rete');
        if (status !== 200) return Response.json({}, { status });
        if (body.reportAction === 'receive') closed.set(id, body.attachmentId); else closed.delete(id);
        return Response.json({ success: true });
    });
    const ports = { sessionSignal: () => new AbortController().signal, readAttachmentBytes: async (): Promise<Uint8Array | null> => new Uint8Array([1]), sha256: async () => sha };
    const others: DossierAcquireOutcome[] = [{ key: 'doppio', status: 'skipped', reason: 'duplicate_in_selection' }, { key: 'altro', status: 'stored', attachmentId: 'altro', verified: true }];
    const settle = (action: 'receive' | 'reopen', chosen: ReportWait[]) => settleReportWaits(ports, 'p', stored, action === 'receive' ? 'letto' : null, chosen, new AbortController().signal);
    const acquired = (outcome: DossierAcquireOutcome, documents = [stored]) =>
        settleAcquiredWaits(ports, 'p', documents, [{ key: 'k', sha256: 'letto' }, { key: 'doppio', sha256: 'letto' }, { key: 'altro', sha256: 'altro' }], [...others, outcome], { letto: [abdomen, blood], vuoto: [] }, new AbortController().signal);
    return { sent, closed, read, ports, settle, acquired };
}
const request = (id: string, changes: object) => [id, { version: 1, patientId: 'p', attachmentId: 'doc', ...changes }];
const names = (text: string) => ['Ecografia addome', 'Emocromo', 'Visita cardiologica'].filter(name => text.includes(`${name}, chiesta il `));

test('la chiusura porta la versione del documento letta e si ferma se l’originale non è più quello', async t => {
    const { sent, settle } = host(t);
    assert.equal(await settle('receive', [abdomen, blood]), '');
    assert.deepEqual(sent, ['eco', 'emo'].map(id => request(id, { reportAction: 'receive', expected: currentness })));
    sent.length = 0;
    assert.equal(await settle('reopen', [abdomen]), '');
    assert.deepEqual(sent, [request('eco', { reportAction: 'reopen' })]);
    const replaced = host(t, 'altro');
    assert.match(await replaced.settle('receive', [abdomen]), /^Il documento in scheda è cambiato e non ha chiuso: Ecografia addome, chiesta il [\d/]+\. Controllalo prima di riprovare\.$/u);
    assert.deepEqual(replaced.sent, []);
});

test('se la revisione si annulla durante la rilettura del documento nessuna attesa cambia', async t => {
    const { sent, ports } = host(t);
    let current = true;
    ports.readAttachmentBytes = async () => { current = false; return new Uint8Array([1]); };
    await settleReportWaits(ports, 'p', stored, 'letto', [abdomen, blood], new AbortController().signal, () => current);
    assert.deepEqual(sent, []);
});

test('un documento già in scheda chiude solo se è ancora il file scelto', async t => {
    const reused = { key: 'k', status: 'reused', attachmentId: 'doc', verified: true } as const;
    for (const record of ['altro', 'letto']) {
        const replaced = host(t, 'altro');
        const notice = await replaced.acquired(reused, [{ ...stored, record: { source: { sha256: record } } }]);
        assert.deepEqual([replaced.sent, names(notice)], [[], ['Ecografia addome', 'Emocromo']], record);
        assert.match(notice, /^Il documento in scheda è cambiato e non ha chiuso: /u);
    }
    for (const readAttachmentBytes of [async () => null, () => Promise.reject(new Error('rete'))]) {
        const unread = host(t);
        unread.ports.readAttachmentBytes = readAttachmentBytes;
        assert.match(await unread.acquired(reused), /^Il referto non ha chiuso: /u);
        assert.deepEqual(unread.sent, []);
    }
    const same = host(t);
    assert.equal(await same.acquired(reused, [{ ...stored, record: { source: { sha256: 'altro' } } }]), '');
    assert.deepEqual([...same.closed], [['eco', 'doc'], ['emo', 'doc']]);
});

test('qualunque errore nomina le attese rimaste aperte', async t => {
    for (const status of [409, 500, 401, 0]) {
        const { sent, settle } = host(t, 'letto', id => id === 'emo' ? status : 200);
        const notice = await settle('receive', [abdomen, blood, heart]);
        assert.match(notice, /^Il referto non ha chiuso: /u);
        assert.deepEqual([names(notice), sent.length], [['Emocromo', 'Visita cardiologica'], 2], String(status));
        const closed = host(t, 'letto', () => status);
        closed.closed.set('eco', 'doc');
        assert.match(await closed.settle('reopen', [abdomen]), /^Attesa non riaperta: Ecografia addome, .*Se serve, riaprila in Prestazioni\.$/u);
    }
    const blind = host(t);
    blind.read.status = 500;
    assert.deepEqual(names(await blind.settle('receive', [abdomen, blood])), ['Ecografia addome', 'Emocromo']);
    assert.match(await blind.settle('receive', [abdomen]), /^Chiusura non confermata: /u);
    assert.match(await blind.settle('reopen', [abdomen]), /^Riapertura non confermata: /u);
    assert.deepEqual([names(unconfirmedReportWaits([abdomen, heart])), unconfirmedReportWaits([])], [['Ecografia addome', 'Visita cardiologica'], '']);
});

test('dopo il salvataggio ogni attesa scelta e non chiusa da quel documento è nominata', async t => {
    const saved = host(t);
    saved.closed.set('eco', 'doc').set('emo', 'altro');
    assert.deepEqual(names(await saved.acquired({ key: 'k', status: 'stored', attachmentId: 'doc', verified: true })), ['Emocromo']);
    assert.deepEqual(saved.sent, []);
    for (const outcome of [{ key: 'k', status: 'failed', reason: 'wait_changed' }, { key: 'k', status: 'failed', reason: 'write_failed' }, { key: 'k', status: 'skipped', reason: 'identity_unconfirmed' },
        { key: 'k', status: 'failed', reason: 'readback_mismatch', attachmentId: 'doc' }] as const) {
        const refused = host(t);
        assert.deepEqual([names(await refused.acquired(outcome)), refused.sent], [['Ecografia addome', 'Emocromo'], []], outcome.reason);
    }
    const reused = host(t);
    assert.equal(await reused.acquired({ key: 'k', status: 'reused', attachmentId: 'doc', verified: true }), '');
    assert.deepEqual([...reused.closed], [['eco', 'doc'], ['emo', 'doc']]);
    assert.deepEqual(names(await host(t).acquired({ key: 'k', status: 'reused', attachmentId: 'doc', verified: true }, [])), ['Ecografia addome', 'Emocromo']);
});
