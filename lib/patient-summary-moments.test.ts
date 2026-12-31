import assert from 'node:assert/strict';
import test from 'node:test';
import type { Attachment, ClinicalEntry, Observation, Patient, ProstheticPrescription, ServicePrescription, Therapy } from './db';
import { projectVisitReference } from './patient-therapy-changes.ts';
import {
    projectPatientSummary, summarySection, SUMMARY_MOMENT_RULES,
    type PatientSummary, type PatientSummaryInput, type SummaryMoment, type SummaryRow,
} from './patient-summary.ts';
import { serializePatientSummaryContext } from './patient-summary-context.ts';
import { therapyDating, SUMMARY_DATE_ROLE_LABELS } from './patient-summary-dates.ts';

const P = 'paziente-sintetico-momenti';
const SHA = 'b'.repeat(64);
const day = (value: number) => new Date(Date.UTC(2026, 10, value, 12));
const readAt = day(28);

const entry = (id: string, type: ClinicalEntry['type'], created: number): ClinicalEntry => ({
    id, patientId: P, type, title: 'Voce sintetica', content: 'Testo sintetico', date: day(created), createdAt: day(created), updatedAt: day(created),
});
const therapy = (id: string, fields: Partial<Therapy> = {}): Therapy => ({
    id, patientId: P, drugName: `Farmaco ${id}`, dosage: '1 cp', status: 'active', startDate: day(2), createdAt: day(2), version: 1, ...fields,
});
const observation = (id: string, observed: number, fields: Partial<Observation> = {}): Observation => ({
    id, patientId: P, codeSystem: 'LOINC', code: '2160-0', display: 'Creatinina sierica', unitSystem: 'UCUM', unitCode: 'mg/dL', value: 1,
    observedAt: day(observed), createdAt: day(observed), ...fields,
});
const service = (id: string, fields: Partial<ServicePrescription>): ServicePrescription => ({
    id, patientId: P, prescribedAt: day(4), status: 'prescribed', category: 'lab', serviceName: `Prestazione ${id}`, source: 'manual', version: 1, createdAt: day(4), ...fields,
});
const prosthetic = (id: string, fields: Partial<ProstheticPrescription>): ProstheticPrescription => ({
    id, patientId: P, prescribedAt: day(6), status: 'prescribed', category: 'standard', description: `Ausilio ${id}`, source: 'manual', version: 1, createdAt: day(6), ...fields,
});

type Fact = Record<string, unknown>;
const fact = (factId: string, kind: string, values: Record<string, string>, fields: Fact = {}): Fact => ({
    factId, kind, origin: 'prepared', evidence: { unit: 1, start: 0, end: 4, excerpt: 'Testo' }, negated: false, values, decision: 'accepted', ...fields,
});
function dossier(facts: Fact[], options: { documentDate?: string; classification?: string } = {}) {
    return JSON.stringify({ dossier: {
        schemaVersion: 'mediflow.document_dossier.v1', importId: 'import-momenti',
        source: { sha256: SHA, byteLength: 10, mediaType: 'application/pdf', kind: 'pdf', relativePath: 'sintetico.pdf', fileName: 'sintetico.pdf' },
        preservation: { state: 'verified', reusedExisting: false },
        extraction: { state: 'extracted', engine: 'anydoc', pageCount: 2, ocrPageCount: 0, unitBasis: 'pages', units: [],
            text: { location: 'inline', sha256: SHA, chars: 0, inline: '' } },
        identity: { taxCodes: [], status: 'matched', confirmedAt: '2026-11-20T00:00:00.000Z' },
        documentDate: options.documentDate ? { value: options.documentDate, source: 'text' } : null,
        classification: options.classification ?? 'unknown', facts, residualReview: { state: 'acknowledged' }, applied: [], updatedAt: '2026-11-20T00:00:00.000Z',
    } });
}
const attachment = (id: string, created: number, snapshot?: string): Attachment => ({
    id, patientId: P, name: `${id}.pdf`, type: 'application/pdf', size: 10, path: `uploads/${id}.pdf`, createdAt: day(created),
    ...(snapshot ? { parseEvidenceArtifactSnapshot: snapshot } : {}),
});

function input(overrides: Partial<PatientSummaryInput> = {}): PatientSummaryInput {
    const entries = [entry('visita', 'visit', 10)];
    const patient: PatientSummaryInput['patient'] = {
        id: P,
        allergies: [{ substance: 'Sostanza sintetica' }],
        diagnoses: [{ id: 'diagnosi-1', code: 'I10', description: 'Ipertensione arteriosa', system: 'ICD-10', date: day(1) }],
        exemptions: ['031', '048'],
        exemptionDetails: [{ id: 'esenzione-031', sourceEntryId: 'visita', code: '031', description: 'Ipertensione arteriosa', startDate: '2019-05-01', catalogUpdatedAt: null }],
    } satisfies Pick<Patient, 'id' | 'allergies' | 'diagnoses' | 'exemptions' | 'exemptionDetails'>;
    return {
        patient, readAt, reference: projectVisitReference(P, entries, readAt), entries,
        therapies: [
            therapy('registrata-oggi', { atc: 'C09AA05', dosage: '5 mg 1 cp/die' }),
            therapy('con-inizio', { startDate: day(1), createdAt: day(3) }),
            therapy('dal-documento', { startDate: day(1), createdAt: day(20) }),
        ],
        observations: [
            observation('creatinina-prima', 5, { value: 1.4, refLow: '0.7', refHigh: '1.2' }),
            observation('creatinina-dopo', 9, { value: 1.2, refLow: '0.7', refHigh: '1.2' }),
            observation('creatinina-doc', 19, { value: 1.1 }),
            observation('potassio', 9, { code: '2823-3', display: 'Potassio sierico', unitCode: 'mmol/L', value: 4.1 }),
        ],
        checkups: [],
        attachments: [
            attachment('lettera', 20, dossier([
                fact('f-terapia', 'therapy', { drugName: 'Farmaco dal documento' }, { recordId: 'dal-documento' }),
                fact('f-creatinina', 'observation', { display: 'Creatinina sierica' }, { recordId: 'creatinina-doc' }),
                fact('f-referto', 'service_prescription', { serviceName: 'Ecocardiogramma' }, { recordId: 'eco' }),
                fact('f-ramipril', 'therapy', { drugName: 'Ramipril', atc: 'C09AA05', dosage: '2,5 mg 1 cp/die' }, { decision: 'pending' }),
            ], { documentDate: '2026-11-18', classification: 'specialist_report' })),
            attachment('esami', 21, dossier([], { classification: 'lab_report' })),
            attachment('scansione', 22),
        ],
        servicePrescriptions: [
            service('richiesta', {}),
            service('prenotata', { status: 'booked', scheduledAt: day(30) }),
            service('eseguita', { status: 'performed', performedAt: day(12) }),
            service('eco', { status: 'report_received', performedAt: day(8), reportReceivedAt: day(9), serviceName: 'Ecocardiogramma', outcomeNote: 'FE 38%' }),
        ],
        servicePrescriptionItems: [],
        prostheticPrescriptions: [
            prosthetic('consegnato', { status: 'delivered' }),
            prosthetic('collaudato', { status: 'tested', collaudoAt: day(15), collaudoOutcome: 'Idoneo' }),
            prosthetic('annullato', { status: 'cancelled' }),
        ],
        ...overrides,
    };
}

const MOMENTS: readonly SummaryMoment[] = [
    { kind: 'chart_opening' }, { kind: 'visit_start' }, { kind: 'renewal' }, { kind: 'practice' }, { kind: 'new_document', attachmentId: 'lettera' },
];
const at = (moment: SummaryMoment, overrides: Partial<PatientSummaryInput> = {}) => projectPatientSummary(input({ moment, ...overrides }));
const rows = (summary: PatientSummary): SummaryRow[] => summary.sections.flatMap(section => section.rows.flatMap(row => [row, ...(row.children ?? [])]));
const line = (summary: PatientSummary, key: string) => {
    const context = serializePatientSummaryContext(summary);
    const index = rows(summary).findIndex(row => row.key === key);
    assert.ok(index >= 0, `${key} assente`);
    return context.lines[index].text;
};

test('ogni data della riga dice che cosa data, e nessuna data compare senza il suo ruolo', () => {
    const labels = Object.values(SUMMARY_DATE_ROLE_LABELS).map(label => label.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')).join('|');
    for (const moment of MOMENTS) {
        for (const text of serializePatientSummaryContext(at(moment)).lines.map(item => item.text)) {
            for (const match of text.matchAll(/\d{4}-\d{2}-\d{2}|\d{2}\/\d{2}\/\d{4}/gu)) {
                assert.match(text.slice(0, match.index + 10), new RegExp(`(?:${labels}) ${match[0]}$`, 'u'), `${moment.kind}: ${text}`);
            }
        }
    }
});

test('una terapia la cui data d’inizio coincide con la registrazione o arriva da un documento non mostra un inizio', () => {
    const summary = at({ kind: 'chart_opening' });
    assert.equal(line(summary, 'therapy:registrata-oggi'), 'In corso: Farmaco registrata-oggi · 5 mg 1 cp/die · registrata il 2026-11-02 · data d’inizio non nota');
    assert.equal(line(summary, 'therapy:con-inizio'), 'In corso: Farmaco con-inizio · 1 cp · iniziata il 2026-11-01 · registrata il 2026-11-03');
    assert.equal(line(summary, 'therapy:dal-documento'), 'In corso: Farmaco dal-documento · 1 cp · registrata il 2026-11-20 · data d’inizio non nota');
});

test('lo stato di una prestazione viene dai suoi campi: richiesta, prenotata, eseguita senza referto, refertata', () => {
    const summary = at({ kind: 'chart_opening' });
    assert.deepEqual(summarySection(summary, 'in_sospeso').rows.filter(row => row.kind === 'service_awaiting_report').map(row => line(summary, row.key)), [
        'Eseguita: Prestazione eseguita · senza referto · prescritta il 2026-11-04 · eseguita il 2026-11-12',
        'Prenotata: Prestazione prenotata · senza referto · prescritta il 2026-11-04 · prenotata per il 2026-11-30',
        'Richiesta: Prestazione richiesta · senza referto · prescritta il 2026-11-04',
    ]);
    assert.equal(line(summary, 'service_report:eco'), 'Refertata: Ecocardiogramma · FE 38% · prescritta il 2026-11-04 · eseguita il 2026-11-08 · refertata il 2026-11-09');
    const document = summarySection(summary, 'cambiato').rows.find(row => row.key === 'document:lettera')!;
    assert.equal(line(summary, 'document:lettera'), 'Documento: lettera.pdf · arrivato il 2026-11-20 · documento del 2026-11-18');
    assert.deepEqual(document.children!.map(row => line(summary, row.key)), [
        'Farmaco: Farmaco dal documento',
        'Osservazione: Creatinina sierica · 1,1 mg/dL · misurata il 2026-11-19',
        'Prestazione refertata: Ecocardiogramma · prescritta il 2026-11-04 · eseguita il 2026-11-08 · refertata il 2026-11-09',
    ]);
});

test('esenzioni e ausili hanno la loro riga con le date registrate e dichiarano la scadenza che il prodotto non conosce', () => {
    const summary = at({ kind: 'chart_opening' });
    const known = summarySection(summary, 'da_sapere').rows;
    assert.deepEqual(known.filter(row => row.kind === 'exemption').map(row => line(summary, row.key)), [
        'Esenzione: Ipertensione arteriosa · 031 · dal 2019-05-01 · scadenza non registrata',
        'Esenzione: 048 · scadenza non registrata',
    ]);
    assert.deepEqual(known.find(row => row.key === 'exemption:esenzione-031')!.sources, [
        { kind: 'record', table: 'patients', id: P, field: 'exemptions' }, { kind: 'record', table: 'entries', id: 'visita' },
    ]);
    assert.deepEqual(known.filter(row => row.kind === 'prosthetic').map(row => line(summary, row.key)), [
        'Collaudata: Ausilio collaudato · Idoneo · prescritta il 2026-11-06 · collaudata il 2026-11-15',
        'Consegnata: Ausilio consegnato · prescritta il 2026-11-06 · collaudo non registrato',
    ]);
    const text = JSON.stringify(serializePatientSummaryContext(summary).lines.map(item => item.text));
    for (const invented of ['scade il', 'scaduta', 'valida fino', 'fino al']) assert.ok(!text.includes(invented), invented);
    const unread = projectPatientSummary(input({ prostheticPrescriptions: null }));
    assert.ok(summarySection(unread, 'mancanti').rows.some(row => row.title === 'Ausili non letti'));
    assert.ok(!summarySection(unread, 'da_sapere').rows.some(row => row.kind === 'prosthetic'));
});

test('all’apertura l’ultimo valore di ogni serie compare con la sua data e il precedente, anche senza una visita registrata', () => {
    const firstVisit = at({ kind: 'chart_opening' }, { entries: [], reference: projectVisitReference(P, [], readAt) });
    assert.deepEqual(summarySection(firstVisit, 'cambiato').rows, []);
    const values = summarySection(firstVisit, 'risultati').rows.filter(row => row.kind === 'latest_value');
    assert.deepEqual(values.map(row => line(firstVisit, row.key)), [
        'Ultimo valore: Creatinina · 1,1 mg/dL · misurata il 2026-11-19 · precedente 1,2 mg/dL misurata il 2026-11-09',
        'Ultimo valore: Potassio (K) · 4,1 mmol/L · misurata il 2026-11-09',
    ]);
    assert.deepEqual(values[0].sources.map(source => source.kind === 'document' ? source.attachmentId : source.kind === 'record' ? source.id : source.kind),
        ['creatinina-doc', 'creatinina-dopo', 'lettera']);
});

test('le due misure dopo mezzanotte mantengono il giorno clinico italiano', () => {
    const opening = at({ kind: 'chart_opening' }, { entries: [], attachments: [], reference: projectVisitReference(P, [], readAt),
        observations: [observation('prima', 9, { value: 1.2, observedAt: new Date('2026-11-09T00:30:00+01:00') }),
            observation('dopo', 19, { value: 1.1, observedAt: new Date('2026-11-19T00:30:00+01:00') })] });
    const row = summarySection(opening, 'risultati').rows.find(item => item.kind === 'latest_value');
    assert.ok(row);
    assert.equal(line(opening, row.key), 'Ultimo valore: Creatinina · 1,1 mg/dL · misurata il 2026-11-19 · precedente 1,2 mg/dL misurata il 2026-11-09');
});

test('ogni momento applica la sua regola dichiarata di selezione e di ordinamento', () => {
    const sections = (summary: PatientSummary) => summary.sections.map(section => section.id);
    const kinds = (summary: PatientSummary) => [...new Set(summarySection(summary, 'da_sapere').rows.map(row => row.kind))];
    const opening = at({ kind: 'chart_opening' });
    assert.deepEqual(sections(opening), ['da_chiarire', 'da_sapere', 'cambiato', 'risultati', 'in_sospeso', 'mancanti']);
    assert.deepEqual(kinds(opening), ['allergy', 'problem', 'therapy', 'exemption', 'prosthetic']);
    assert.deepEqual(JSON.stringify(at({ kind: 'visit_start' }).sections), JSON.stringify(opening.sections));
    const renewal = at({ kind: 'renewal' });
    assert.deepEqual(sections(renewal), ['da_chiarire', 'da_sapere', 'risultati', 'in_sospeso', 'mancanti']);
    assert.deepEqual(kinds(renewal), ['allergy', 'therapy', 'exemption']);
    assert.deepEqual([...new Set(summarySection(renewal, 'in_sospeso').rows.map(row => row.kind))], ['service_awaiting_report']);
    const practice = at({ kind: 'practice' });
    assert.deepEqual(sections(practice), ['da_chiarire', 'da_sapere', 'risultati', 'documenti', 'mancanti']);
    assert.deepEqual(kinds(practice), ['problem', 'therapy', 'exemption', 'prosthetic']);
    assert.deepEqual(summarySection(practice, 'documenti').rows.map(row => row.key), ['document:lettera']);
    const arrival = at({ kind: 'new_document', attachmentId: 'lettera' });
    assert.deepEqual(sections(arrival), ['documento', 'da_chiarire', 'da_sapere', 'risultati', 'in_sospeso', 'mancanti']);
    assert.deepEqual(summarySection(arrival, 'documento').rows.map(row => line(arrival, row.key)), [
        'Documento: lettera.pdf · arrivato il 2026-11-20 · documento del 2026-11-18',
        'Valore precedente: Creatinina · 1,2 mg/dL · misurata il 2026-11-09',
        'Da rivedere: lettera.pdf · 1 voce · arrivato il 2026-11-20 · documento del 2026-11-18',
    ]);
    const unread = at({ kind: 'new_document', attachmentId: 'scansione' });
    assert.equal(summarySection(unread, 'mancanti').rows[0].title, 'Documento non ancora letto');
    assert.deepEqual(summarySection(unread, 'da_chiarire').rows, []);
    for (const moment of MOMENTS) {
        const summary = at(moment);
        assert.deepEqual(sections(summary), SUMMARY_MOMENT_RULES[moment.kind].sections);
        for (const row of rows(summary)) assert.ok(row.sources.length >= 1, `${moment.kind}: ${row.key} senza fonte`);
        const reversed = input({
            moment, therapies: [...input().therapies!].reverse(), observations: [...input().observations!].reverse(),
            attachments: [...input().attachments!].reverse(), servicePrescriptions: [...input().servicePrescriptions!].reverse(),
            prostheticPrescriptions: [...input().prostheticPrescriptions!].reverse(),
        });
        assert.equal(JSON.stringify(projectPatientSummary(reversed)), JSON.stringify(summary), moment.kind);
        assert.equal(serializePatientSummaryContext(summary).moment, moment.kind);
    }
});

test('una voce del documento in disaccordo con la scheda sullo stesso codice ATC compare con entrambe le versioni, senza scegliere', () => {
    const summary = at({ kind: 'chart_opening' });
    const conflicts = summarySection(summary, 'da_chiarire').rows;
    assert.deepEqual(conflicts.map(row => line(summary, row.key)), [
        'Terapia: Farmaco registrata-oggi · in scheda: 5 mg 1 cp/die, in corso · nel documento «lettera.pdf»: 2,5 mg 1 cp/die · registrata il 2026-11-02 · documento del 2026-11-18 · arrivato il 2026-11-20',
    ]);
    assert.deepEqual(conflicts[0].sources, [
        { kind: 'record', table: 'therapies', id: 'registrata-oggi' },
        { kind: 'document', attachmentId: 'lettera', name: 'lettera.pdf', page: 1, step: null },
    ]);
    assert.ok(summarySection(summary, 'da_sapere').rows.some(row => row.key === 'therapy:registrata-oggi' && row.detail === '5 mg 1 cp/die'));
    const withFacts = (facts: Fact[]) => summarySection(at({ kind: 'chart_opening' }, { attachments: [attachment('lettera', 20, dossier(facts))] }), 'da_chiarire').rows;
    assert.deepEqual(withFacts([fact('f', 'therapy', { drugName: 'Ramipril', atc: 'C09AA05', dosage: '5 mg  1 cp/die' }, { decision: 'pending' })]), []);
    assert.deepEqual(withFacts([fact('f', 'therapy', { drugName: 'Farmaco registrata-oggi', dosage: '2,5 mg' }, { decision: 'pending' })]), []);
    assert.deepEqual(withFacts([fact('f', 'therapy', { drugName: 'Ramipril', atc: 'C09AA05', dosage: '2,5 mg' }, { decision: 'rejected' })]), []);
    assert.deepEqual(withFacts([fact('f', 'therapy', { drugName: 'Ramipril', atc: 'C09AA05', dosage: '2,5 mg' }, { recordId: 'registrata-oggi' })]), []);
    assert.equal(withFacts([fact('f', 'therapy', { drugName: 'Ramipril', atc: 'C09AA05', status: 'suspended' }, { decision: 'pending' })])[0].detail,
        'in scheda: 5 mg 1 cp/die, in corso · nel documento «lettera.pdf»: sospesa');
    const diagnosis = withFacts([fact('f', 'diagnosis', { description: 'Ipertensione', code: 'I10' }, { decision: 'pending', negated: true })]);
    assert.deepEqual(diagnosis.map(row => [row.title, row.detail]), [['Ipertensione arteriosa', 'in scheda: I10 · nel documento «lettera.pdf»: esclusa']]);
    assert.deepEqual(withFacts([fact('f', 'diagnosis', { description: 'Ipertensione', code: 'I10' }, { decision: 'pending' })]), []);
});

test('le righe «da chiarire» seguono il momento: al rinnovo solo le terapie, all’arrivo solo il documento arrivato', () => {
    const facts = [
        fact('t', 'therapy', { drugName: 'Ramipril', atc: 'C09AA05', dosage: '2,5 mg' }, { decision: 'pending' }),
        fact('d', 'diagnosis', { description: 'Ipertensione', code: 'I10' }, { decision: 'pending', negated: true }),
    ];
    const overrides = { attachments: [attachment('lettera', 20, dossier(facts)), attachment('altra', 21, dossier([fact('t2', 'therapy', { atc: 'C09AA05', dosage: '10 mg' }, { decision: 'pending' })]))] };
    const concept = (moment: SummaryMoment) => summarySection(at(moment, overrides), 'da_chiarire').rows.map(row => row.key.split(':').slice(1, 2).concat(row.sources[1].kind === 'document' ? row.sources[1].attachmentId : '').join('@'));
    assert.deepEqual(concept({ kind: 'chart_opening' }), ['therapy@altra', 'therapy@lettera', 'diagnosis@lettera']);
    assert.deepEqual(concept({ kind: 'renewal' }), ['therapy@altra', 'therapy@lettera']);
    assert.deepEqual(concept({ kind: 'new_document', attachmentId: 'altra' }), ['therapy@altra']);
});

test('un dato assente non diventa mai un negativo clinico, in nessun momento', () => {
    const empty = input({
        patient: { id: P, allergies: [], diagnoses: [] }, therapies: [], observations: [], servicePrescriptions: [], prostheticPrescriptions: [], attachments: [],
    });
    for (const moment of MOMENTS) {
        const text = serializePatientSummaryContext(projectPatientSummary({ ...empty, moment })).text.toLowerCase();
        for (const negative of ['nessuna allergia', 'negativ', 'assent', 'normale', 'non ha ']) assert.ok(!text.includes(negative), `${moment.kind}: ${negative}`);
    }
});

test('il riscontro non vale come inizio e una data aggiunta resta esplicita anche a parità di giorno', () => {
    const reported = therapy('riferita', { startDate: null, reportedOn: '2026-11-02', reportSource: 'document' });
    assert.deepEqual(therapyDating(reported, true).gaps, ['inizio_non_noto']);
    assert.equal(therapyDating({ ...reported, startDate: day(2) }, true).dates[0]?.role, 'iniziata');
});

test('due misure nello stesso giorno romano conservano istanti e fonti anche invertendo l’ingresso', () => {
    const prima = observation('a', 20, { observedAt: new Date('2026-07-04T00:05:00+02:00'), value: 1.6 });
    const ultima = observation('z', 10, { observedAt: new Date('2026-07-04T17:15:00+02:00'), value: 1.3 });
    for (const observations of [[prima, ultima], [ultima, prima]]) {
        const opening = at({ kind: 'chart_opening' }, { observations, attachments: [], entries: [] });
        const row = summarySection(opening, 'risultati').rows.find(item => item.kind === 'latest_value');
        assert.ok(row);
        assert.equal(row.date?.toISOString(), '2026-07-04T15:15:00.000Z');
        assert.equal(row.previous?.at.toISOString(), '2026-07-03T22:05:00.000Z');
        const context = serializePatientSummaryContext(opening).lines.find(item => item.kind === 'latest_value');
        assert.equal(context?.text, 'Ultimo valore: Creatinina · 1,3 mg/dL · misurata il 2026-07-04 · precedente 1,6 mg/dL misurata il 2026-07-04');
        assert.deepEqual(context?.sources, ['parametri: z', 'parametri: a']);
    }
});

test('una misura interposta in altra unità ha una serie e una fonte proprie', () => {
    const observations = [
        observation('interposta', 15, { unitCode: 'mg/L', value: 13 }),
        observation('scartata', 2, { value: 1.5 }),
        observation('ultima', 19, { value: 1.1, observedAt: new Date('2026-11-19T00:01:00+01:00') }),
        observation('prima', 9, { value: 1.4, observedAt: new Date('2026-11-09T00:01:00+01:00') }),
    ];
    const opening = at({ kind: 'chart_opening' }, { observations, attachments: [], entries: [] });
    const values = serializePatientSummaryContext(opening).lines.filter(item => item.kind === 'latest_value');
    assert.deepEqual(values.map(item => [item.text, item.sources]), [
        ['Ultimo valore: Creatinina · 1,1 mg/dL · misurata il 2026-11-19 · precedente 1,4 mg/dL misurata il 2026-11-09', ['parametri: ultima', 'parametri: prima']],
        ['Ultimo valore: Creatinina · 13 mg/L · misurata il 2026-11-15', ['parametri: interposta']],
    ]);
});
