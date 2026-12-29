import assert from 'node:assert/strict';
import test from 'node:test';
import type { Attachment, Checkup, ClinicalEntry, Observation, Patient, ServicePrescription, Therapy } from './db';
import { projectVisitReference } from './patient-therapy-changes.ts';
import { projectPatientSummary, summarySection, type PatientSummary, type PatientSummaryInput, type SummaryRow } from './patient-summary.ts';
import { serializePatientSummaryContext } from './patient-summary-context.ts';

const P = 'paziente-sintetico';
const SHA = 'a'.repeat(64);
const day = (value: number) => new Date(Date.UTC(2026, 10, value, 12));
const readAt = day(28);

const entry = (id: string, type: ClinicalEntry['type'], created: number, fields: Partial<ClinicalEntry> = {}): ClinicalEntry => ({
    id, patientId: P, type, title: 'Voce sintetica', content: 'Testo sintetico', date: day(created), createdAt: day(created), updatedAt: day(created), ...fields,
});
const therapy = (id: string, fields: Partial<Therapy> = {}): Therapy => ({
    id, patientId: P, drugName: `Farmaco ${id}`, dosage: '1 cp', status: 'active', startDate: day(1), createdAt: day(1), version: 1, ...fields,
});
const observation = (id: string, created: number, fields: Partial<Observation> = {}): Observation => ({
    id, patientId: P, codeSystem: 'LOINC', code: '99999-9', display: `Valore ${id}`, unitSystem: 'UCUM', unitCode: 'mg/dL', value: 5,
    observedAt: day(created), createdAt: day(created), ...fields,
});

function dossierSnapshot(facts: Array<Record<string, unknown>>, paged = true) {
    return JSON.stringify({ dossier: {
        schemaVersion: 'mediflow.document_dossier.v1', importId: 'import-sintetico',
        source: { sha256: SHA, byteLength: 10, mediaType: 'application/pdf', kind: 'pdf', relativePath: 'sintetico.pdf', fileName: 'sintetico.pdf' },
        preservation: { state: 'verified', reusedExisting: false },
        extraction: { state: 'extracted', engine: 'anydoc', pageCount: 3, ocrPageCount: 0, unitBasis: paged ? 'pages' : 'document', units: [],
            text: { location: 'inline', sha256: SHA, chars: 0, inline: '' } },
        identity: { taxCodes: [], status: 'matched', confirmedAt: '2026-11-20T00:00:00.000Z' },
        documentDate: null, classification: {}, facts, residualReview: { state: 'acknowledged' }, applied: [], updatedAt: '2026-11-20T00:00:00.000Z',
    } });
}
const fact = (factId: string, kind: string, recordId: string | undefined, values: Record<string, string>, fields: Record<string, unknown> = {}) => ({
    factId, kind, origin: 'prepared', evidence: { unit: 2, start: 0, end: 4, excerpt: 'Testo' }, negated: false, values,
    decision: 'accepted', ...(recordId ? { recordId } : {}), ...fields,
});
const attachment = (id: string, created: number, snapshot?: string): Attachment => ({
    id, patientId: P, name: `${id}.pdf`, type: 'application/pdf', size: 10, path: `uploads/${id}.pdf`, createdAt: day(created),
    ...(snapshot ? { parseEvidenceArtifactSnapshot: snapshot } : {}),
});

function baseInput(overrides: Partial<PatientSummaryInput> = {}): PatientSummaryInput {
    const entries = [entry('visita-1', 'visit', 10), entry('nota-diagnosi', 'note', 3)];
    const patient: Pick<Patient, 'id' | 'allergies' | 'diagnoses'> = {
        id: P,
        allergies: [{ substance: 'Sostanza B', severity: 'severe' }, { substance: 'Sostanza A', reaction: 'Orticaria' }],
        diagnoses: [{ id: 'diagnosi-1', sourceEntryId: 'nota-diagnosi', code: 'X01', description: 'Problema sintetico', system: 'ICD-10', date: day(3) }],
    };
    const cdaFact = fact('f-terapia', 'therapy', 'terapia-doc', { drugName: 'Farmaco dal documento' },
        { origin: 'parser:cda', cdaEvidence: { sectionId: 's1', page: 3, stepId: `v1:${SHA}:3:4`, bounds: { x: 0.1, y: 0.1, width: 0.2, height: 0.1 } } });
    const attachments = [
        attachment('referto-nuovo', 20, dossierSnapshot([
            cdaFact,
            fact('f-valore', 'observation', 'valore-doc', { display: 'Valore dal documento' }),
            fact('f-diario', 'document_entry', 'voce-doc', { title: 'Lettera sintetica' }),
            fact('f-dubbio', 'diagnosis', undefined, { description: 'Da decidere' }, { decision: 'pending' }),
        ])),
        attachment('referto-vecchio', 5),
    ];
    const prescription: ServicePrescription = {
        id: 'prestazione-1', patientId: P, prescribedAt: day(15), status: 'booked', category: 'lab', serviceName: 'Esame sintetico',
        source: 'document_review', documentRefs: JSON.stringify([{ attachmentId: 'referto-nuovo', factId: 'f-x', unit: 1 }]), version: 1, createdAt: day(15),
    };
    const checkup: Checkup = { id: 'controllo-1', patientId: P, date: day(30), title: 'Controllo sintetico', status: 'pending', createdAt: day(12) };
    return {
        patient, readAt, reference: projectVisitReference(P, entries, readAt), entries,
        therapies: [therapy('terapia-vecchia'), therapy('terapia-doc', { createdAt: day(20) }), therapy('terapia-sospesa', { status: 'suspended', updatedAt: day(18), version: 2 })],
        observations: [observation('valore-doc', 20), observation('valore-alto', 19, { value: 9, refHigh: '6' }), observation('valore-manuale', 21), observation('valore-prima', 4)],
        checkups: [checkup], attachments, servicePrescriptions: [prescription], servicePrescriptionItems: [],
        ...overrides,
    };
}

const allRows = (summary: PatientSummary): SummaryRow[] => summary.sections.flatMap(section => section.rows.flatMap(row => [row, ...(row.children ?? [])]));
const keys = (rows: readonly SummaryRow[]) => rows.map(row => row.key);

test('ogni riga, comprese le voci ricavate da un documento, porta almeno una fonte', () => {
    const summary = projectPatientSummary(baseInput());
    const rows = allRows(summary);
    assert.ok(rows.length > 10);
    for (const row of rows) assert.ok(row.sources.length >= 1, `${row.key} senza fonte`);
    const therapy = summarySection(summary, 'da_sapere').rows.find(row => row.key === 'therapy:terapia-doc')!;
    assert.deepEqual(therapy.sources, [
        { kind: 'record', table: 'therapies', id: 'terapia-doc' },
        { kind: 'document', attachmentId: 'referto-nuovo', name: 'referto-nuovo.pdf', page: 3, step: `v1:${SHA}:3:4` },
    ]);
    const problem = summarySection(summary, 'da_sapere').rows.find(row => row.kind === 'problem')!;
    assert.deepEqual(problem.sources, [{ kind: 'record', table: 'patients', id: P, field: 'diagnoses' }, { kind: 'record', table: 'entries', id: 'nota-diagnosi' }]);
    const service = summarySection(summary, 'in_sospeso').rows.find(row => row.kind === 'service_awaiting_report')!;
    assert.deepEqual(service.sources[1], { kind: 'document', attachmentId: 'referto-nuovo', name: 'referto-nuovo.pdf', page: null, step: null });
});

test('una fonte che si perde fa fallire la prova: la voce ricavata senza record non diventa una riga', () => {
    const input = baseInput();
    const withoutRecord = { ...input, attachments: [attachment('referto-nuovo', 20, dossierSnapshot([fact('f-orfano', 'therapy', undefined, { drugName: 'Senza record' })]))] };
    const document = summarySection(projectPatientSummary(withoutRecord), 'cambiato').rows.find(row => row.kind === 'document')!;
    assert.equal(document.children, undefined);
    const derived = summarySection(projectPatientSummary(input), 'cambiato').rows.find(row => row.kind === 'document')!.children!;
    assert.deepEqual(derived.map(row => [row.label, row.title, row.sources.map(source => source.kind)]), [
        ['Farmaco', 'Farmaco dal documento', ['document', 'record']],
        ['Osservazione', 'Valore dal documento', ['document', 'record']],
        ['Documento nel diario', 'Lettera sintetica', ['document', 'record']],
    ]);
    assert.deepEqual(derived[1].sources[0], { kind: 'document', attachmentId: 'referto-nuovo', name: 'referto-nuovo.pdf', page: 2, step: null });
    const unpaged = projectPatientSummary({ ...input, attachments: [attachment('referto-nuovo', 20, dossierSnapshot([fact('f-valore', 'observation', 'valore-doc', { display: 'V' })], false))] });
    assert.deepEqual(summarySection(unpaged, 'cambiato').rows.find(row => row.kind === 'document')!.children![0].sources[0],
        { kind: 'document', attachmentId: 'referto-nuovo', name: 'referto-nuovo.pdf', page: null, step: null });
});

test('un dato assente è dichiarato come mancante, mai reso come un negativo clinico', () => {
    for (const allergies of [undefined, null, []] as const) {
        const summary = projectPatientSummary(baseInput({ patient: { id: P, allergies: allergies as never, diagnoses: [] } }));
        assert.deepEqual(summarySection(summary, 'da_sapere').rows.filter(row => row.kind === 'allergy'), []);
        const absent = summarySection(summary, 'mancanti').rows;
        assert.deepEqual(absent.slice(0, 2).map(row => [row.kind, row.label, row.title]), [
            ['missing', 'Manca', 'Allergie non registrate'], ['missing', 'Manca', 'Nessun problema registrato'],
        ]);
        assert.deepEqual(absent[0].sources, [{ kind: 'record', table: 'patients', id: P, field: 'allergies' }]);
    }
    const unreadable = projectPatientSummary(baseInput({ patient: { id: P, allergies: 'ENC:abc:def' as never, diagnoses: [] } }));
    assert.equal(summarySection(unreadable, 'mancanti').rows[0].title, 'Allergie non leggibili');
    const failed = projectPatientSummary(baseInput({ therapies: null, entries: null }));
    const missingTitles = summarySection(failed, 'mancanti').rows.map(row => row.title);
    assert.ok(missingTitles.includes('Terapie non lette'));
    assert.ok(missingTitles.includes('Diario non letto'));
    assert.ok(!missingTitles.includes('Nessuna terapia in corso registrata'));
    assert.ok(!missingTitles.includes('Nessuna visita registrata'));
    const text = JSON.stringify(allRows(projectPatientSummary(baseInput({ patient: { id: P, diagnoses: [] }, therapies: [] }))).map(row => row.title));
    for (const negative of ['Nessuna allergia', 'Non allergic', 'assenti', 'negativ']) assert.ok(!text.includes(negative), negative);
    const firstVisit = projectPatientSummary(baseInput({ entries: [], reference: projectVisitReference(P, [], readAt) }));
    assert.deepEqual(summarySection(firstVisit, 'cambiato').rows, []);
    assert.ok(summarySection(firstVisit, 'mancanti').rows.some(row => row.title === 'Nessuna visita registrata'));
});

test('dopo una visita nuova una voce già nota esce da «Cambiato dall’ultima visita»', () => {
    const input = baseInput();
    const before = summarySection(projectPatientSummary(input), 'cambiato').rows;
    assert.ok(keys(before).includes('therapy_change:terapia-sospesa'));
    assert.ok(keys(before).includes('document:referto-nuovo'));
    const entries = [...input.entries!, entry('visita-2', 'visit', 25)];
    const later = day(29);
    const after = projectPatientSummary({ ...input, entries, readAt: later, reference: projectVisitReference(P, entries, later) });
    assert.equal(after.lastVisit?.id, 'visita-2');
    assert.deepEqual(summarySection(after, 'cambiato').rows, []);
    assert.ok(summarySection(after, 'da_sapere').rows.some(row => row.key === 'therapy:terapia-doc'));
});

test('«Cambiato» ordina per data di registrazione decrescente e mostra sotto il documento i valori che ne derivano', () => {
    const rows = summarySection(projectPatientSummary(baseInput()), 'cambiato').rows;
    assert.deepEqual(rows.map(row => [row.key, row.label]), [
        ['new_value:valore-manuale', 'Valore nuovo'],
        ['therapy_change:terapia-doc', 'Registrata'],
        ['document:referto-nuovo', 'Documento'],
        ['new_value:valore-alto', 'Fuori intervallo'],
        ['therapy_change:terapia-sospesa', 'Sospesa'],
    ]);
    const docTherapy = rows.find(row => row.key === 'therapy_change:terapia-doc');
    assert.deepEqual(docTherapy?.dates.map(item => item.role), ['registrata']);
    assert.deepEqual(docTherapy?.gaps, ['inizio_non_noto']);
    assert.equal(rows[3].flag, 'alto');
    assert.ok(!keys(rows).includes('new_value:valore-doc'));
    assert.ok(!keys(rows).includes('new_value:valore-prima'));
    assert.ok(!keys(rows).includes('document:referto-vecchio'));
});

test('una terapia registrata in «Cambiato» mantiene createdAt e aggiunge «iniziata» solo se la data d’inizio è nota', () => {
    const input = baseInput();
    const rows = summarySection(projectPatientSummary({
        ...input,
        therapies: [
            ...(input.therapies ?? []),
            therapy('terapia-anteriore', { startDate: day(1), createdAt: day(22) }),
            therapy('terapia-senza-inizio', { startDate: null, createdAt: day(23) }),
            therapy('terapia-stesso-giorno', { startDate: day(21), createdAt: day(21) }),
        ],
    }), 'cambiato').rows;
    const anterior = rows.find(row => row.key === 'therapy_change:terapia-anteriore');
    const undated = rows.find(row => row.key === 'therapy_change:terapia-senza-inizio');
    const sameDay = rows.find(row => row.key === 'therapy_change:terapia-stesso-giorno');
    assert.equal(anterior?.label, 'Registrata');
    assert.equal(anterior?.date?.getTime(), day(22).getTime());
    assert.deepEqual(anterior?.dates.map(item => [item.role, item.at.getUTCDate()]), [['registrata', 22], ['iniziata', 1]]);
    assert.equal(anterior?.gaps, undefined);
    assert.equal(undated?.label, 'Registrata');
    assert.deepEqual(undated?.dates.map(item => [item.role, item.at.getUTCDate()]), [['registrata', 23]]);
    assert.deepEqual(undated?.gaps, ['inizio_non_noto']);
    assert.equal(sameDay?.label, 'Avviata');
    assert.deepEqual(sameDay?.dates.map(item => [item.role, item.at.getUTCDate()]), [['registrata', 21]]);
});

test('«In sospeso» raggruppa controlli, prestazioni senza referto, voci del documento da rivedere e serie interrotte', () => {
    const rows = summarySection(projectPatientSummary(baseInput()), 'in_sospeso').rows;
    assert.deepEqual(rows.map(row => [row.kind, row.title, row.detail ?? null]), [
        ['checkup', 'Controllo sintetico', null],
        ['service_awaiting_report', 'Esame sintetico', 'senza referto'],
        ['document_review', 'referto-nuovo.pdf', '1 voce'],
        ['series_without_recent_value', 'Valore valore-manuale', 'ultima 5 mg/dL'],
    ]);
    assert.deepEqual(rows[3].sources, [{ kind: 'record', table: 'observations', id: 'valore-manuale' }]);
    const done = projectPatientSummary(baseInput({ servicePrescriptions: [{ ...baseInput().servicePrescriptions![0], status: 'report_received', reportReceivedAt: day(20) }] }));
    assert.ok(!summarySection(done, 'in_sospeso').rows.some(row => row.kind === 'service_awaiting_report'));
});

test('l’ordine non dipende dall’ordine dei record letti', () => {
    const input = baseInput();
    const reference = JSON.stringify(projectPatientSummary(input));
    const reversed: PatientSummaryInput = {
        ...input,
        therapies: [...input.therapies!].reverse(), observations: [...input.observations!].reverse(), attachments: [...input.attachments!].reverse(),
        patient: { ...input.patient, allergies: [...(input.patient.allergies ?? [])].reverse() },
    };
    assert.equal(JSON.stringify(projectPatientSummary(reversed)), reference);
    const da = summarySection(projectPatientSummary(input), 'da_sapere').rows;
    assert.deepEqual(da.map(row => row.key), ['allergy:0:Sostanza A', 'allergy:1:Sostanza B', 'problem:diagnosi-1', 'therapy:terapia-doc', 'therapy:terapia-vecchia']);
});

test('il contesto numera le righe, lega le voci ricavate al documento e conserva le fonti', () => {
    const context = serializePatientSummaryContext(projectPatientSummary(baseInput()));
    assert.equal(context.schemaVersion, 2);
    assert.deepEqual(context.lines.map(line => line.number), context.lines.map((_, index) => index + 1));
    const document = context.lines.find(line => line.kind === 'document')!;
    const children = context.lines.filter(line => line.parent === document.number);
    assert.equal(children.length, 3);
    assert.ok(children[0].sources[0].includes('pagina 3'));
    assert.ok(context.lines.every(line => line.sources.length > 0));
    assert.match(context.text, /## Da sapere subito\n\[1\] Allergia: Sostanza A · Orticaria\n {4}fonte: scheda paziente \(allergie\): paziente-sintetico/);
    assert.match(context.text, new RegExp(`\\[${children[0].number}\\] \\(da \\[${document.number}\\]\\) Farmaco: Farmaco dal documento`));
});

test('il testo del riferimento chiarisce un valore del riepilogo', () => {
    const flags = (refText: string) => allRows(projectPatientSummary(baseInput({
        observations: [observation('valore-virgola', 20, { value: '11.5', refLow: '4.000', refHigh: '10.000', refText })],
    }))).filter(row => row.key.includes('valore-virgola') && row.kind === 'new_value').map(row => row.flag);
    assert.deepEqual([flags('4,000 - 10,000'), flags('4.000 - 10.000')], [['alto'], ['da verificare']]);
});

test('I riferimenti espliciti ignorano elementi illeggibili senza scartare quelli validi', async () => {
    const { readDocumentRefs } = await import('./patient-summary-provenance.ts');
    for (const raw of [null, undefined, '', '{', '{}', 'null']) assert.deepEqual(readDocumentRefs(raw), []);
    assert.deepEqual(readDocumentRefs('[null,1,{},{"attachmentId":1},{"attachmentId":"a"},{"attachmentId":"a"}]'), ['a', 'a']);
});

test('Le fonti richiedono paziente, tipo, ID e conservazione corrente. Nessuna attribuzione per testo', async () => {
    const { documentProvenance } = await import('./patient-summary-provenance.ts');
    const sourceRef = 'originale';
    const snapshot = dossierSnapshot([fact('f', 'diagnosis', 'd', {}), fact('g', 'therapy', 'd', {}), fact('h', 'invalidity', 'i', {})])
        .replace('"reusedExisting":false', '"verifiedSourceRef":"originale"');
    const file = { ...attachment('a', 2, snapshot), currentness: { sourceRef, revision: 1, freshnessEpoch: 1 } };
    const portal = { itemId: 'd', portale: 'FSE', consultazione: '2026-01-01', riferimento: 'riferimento-privato' };
    const metadata = { assessment: { mode: 'per_atti', portals: [portal] }, visitItems: [{ id: 'd', kind: 'diagnosis', sourceEntryId: 'v' }] };
    const visit = entry('v', 'visit', 2, { metadata });
    const legacy = documentProvenance(P, [], [{ ...visit, metadata: { visitItems: metadata.visitItems } }]);
    assert.deepEqual(legacy.sources('diagnosis', 'd'), [{ kind: 'valutazione', entryId: 'v' }]);
    assert.equal(legacy.acts.has('v'), false);
    assert.deepEqual(legacy.sources('therapy', 'd'), [{ kind: 'sconosciuta' }]);
    const index = documentProvenance(P, [file, { ...file, id: 'b' }, { ...file, patientId: 'altro', id: 'c' }], [visit]);
    assert.deepEqual(index.sources('diagnosis', 'd').map(s => s.kind), ['documento', 'documento', 'valutazione', 'consultazione_portale']);
    assert.deepEqual(index.sources('invalidity', 'i')[0], { kind: 'documento', attachmentId: 'a', sha256: SHA, factId: 'h', page: 2, step: null });
    assert.deepEqual(index.sources('therapy', 'd').map(s => s.kind), ['documento', 'documento']);
    const unknown = [{ kind: 'sconosciuta' }];
    assert.deepEqual(index.sources('diagnosis', undefined), unknown);
    assert.deepEqual(index.sources('exemption', 'd'), unknown);
    for (const invalid of [{ ...visit, deletedAt: day(4) }, { ...visit, patientId: 'altro' }, { ...visit, id: 'altra' },
        { ...visit, metadata: {} }, { ...visit, metadata: { ...metadata, assessment: { mode: 'errata' } } }]) {
        assert.deepEqual(documentProvenance(P, [{ ...file, currentness: { ...file.currentness, sourceRef: 'cambiata' } }], [invalid]).sources('diagnosis', 'd'), unknown);
    }
    const summary = projectPatientSummary(baseInput({ entries: [visit], patient: { id: P, diagnoses: [
        { id: 'd', sourceEntryId: 'v', description: 'Sintetica', code: '', system: '', date: null }] } }));
    const row = summary.sections.flatMap(s => s.rows).find(r => r.kind === 'problem');
    assert.ok(row?.sources.some(s => s.kind === 'record' && s.assessmentLabel === 'Valutazione per atti · FSE'));
    assert.ok(!JSON.stringify(summary).includes(portal.riferimento));
});

test('La fonte della prescrizione distingue le righe dello stesso paziente', () => {
    const line = { id: 'r1', patientId: P, prescriptionId: 'prestazione-1', ordinal: 1, status: 'booked' as const,
        serviceName: 'Sintetica', matchStatus: 'manual' as const, version: 1, createdAt: day(15) };
    const summary = projectPatientSummary(baseInput({ servicePrescriptionItems: [line, { ...line, id: 'r2', patientId: 'altro' },
        { ...line, id: 'r3', prescriptionId: 'altra' }] }));
    assert.deepEqual(summarySection(summary, 'in_sospeso').rows.find(row => row.kind === 'service_awaiting_report')?.sources[0],
        { kind: 'record', table: 'service_prescriptions', id: 'prestazione-1', itemIds: ['r1'] });
});

test('Il riepilogo distingue la fonte dalla codifica adottata e segnala una storia non leggibile', () => {
    const datasetSnapshotId = 'sha256:' + SHA;
    const id = 'dx1.diagnosi-1.00000001.adozione.' + crypto.randomUUID();
    const original = { system: 'ICD-10', code: 'X01', description: 'Problema sintetico' };
    const metadata = { original, previous: null, mode: 'per_atti', adopted: {
        code: 'CA22', description: 'Titolo sintetico', canonicalUri: 'urn:synthetic', datasetSnapshotId,
        reference: { releaseId: '2026-01', language: 'en', bindingId: 'who.icd11.2026-01.mms.en.embedded.v1', datasetSnapshotId },
    } };
    const detail = (value: Record<string, unknown>) => summarySection(projectPatientSummary(
        baseInput({ entries: [entry(id, 'note', 15, { metadata: value })] })), 'da_sapere').rows.find(row => row.kind === 'problem')?.detail;
    assert.equal(detail(metadata), 'Fonte X01 · Adottato ICD-11 CA22');
    assert.equal(detail({ ...metadata, previous: 'assente' }), 'Valutazione non leggibile');
});

test('la sintesi distingue voci riferite, sospetti e dati storici', () => {
    const rows = allRows(projectPatientSummary(baseInput({ patient: { id: P,
        diagnoses: [{ description: 'Celiachia', code: '', system: '', date: null, attestation: { status: 'to_verify' } },
            { description: 'Asma', code: '', system: '', date: null }],
        allergies: [{ substance: 'Polline', attestation: { status: 'reported', by: 'patient' } }, { substance: 'Betulla' }],
    } })));
    for (const [title, detail] of [['Celiachia', 'Da accertare'], ['Asma', undefined], ['Polline', 'Riferito · paziente'], ['Betulla', undefined]] as const) {
        const row = rows.find(item => item.title === title);
        assert.ok(row, title);
        assert.equal(row.detail, detail);
    }
});

test('il confronto tiene le visite note all’apertura, scarta quelle ritirate e recupera le ripristinate', () => {
    const prior = entry('prima', 'visit', 3);
    const last = entry('ultima', 'visit', 10);
    const withdrawn = { ...last, deletedAt: day(16) };
    const imported = entry('importata-dopo', 'visit', 12);
    const opening = new Set([prior.id, last.id]);
    const compare = (entries: ClinicalEntry[]) => projectVisitReference(P, entries, readAt, opening).latest;
    assert.deepEqual(compare([prior, last, imported]), { id: last.id, date: day(10), seen: day(10), author: undefined });
    assert.deepEqual(compare([prior, withdrawn, imported]), { id: prior.id, date: day(3), seen: day(3), author: undefined });
    assert.equal(compare([withdrawn, imported]), null);
    assert.equal(compare([prior, imported])?.id, prior.id);
    assert.equal(compare([last, imported])?.id, last.id);
    assert.equal(compare([{ ...last, patientId: 'altro' }, imported]), null);
    assert.equal(projectVisitReference(P, [prior, last, imported], readAt).latest?.id, imported.id);
});
