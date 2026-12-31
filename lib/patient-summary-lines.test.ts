import assert from 'node:assert/strict';
import test from 'node:test';
import type { Attachment, ClinicalEntry, Diagnosis, Observation, ServicePrescription, ServicePrescriptionItem, Therapy } from './db';
import { projectVisitReference } from './patient-therapy-changes.ts';
import { projectPatientSummary, type PatientSummaryInput, type SummaryRow } from './patient-summary.ts';
import { summaryInFiveLines, type SummaryLine } from './patient-summary-lines.ts';

const P = 'persona-inventata', SHA = 'b'.repeat(64);
const day = (value: number) => new Date(Date.UTC(2026, 10, value, 12));
const readAt = day(28);
const visit: ClinicalEntry = { id: 'visita', patientId: P, type: 'visit', title: 'Visita', content: 'Testo', date: day(10), createdAt: day(10), updatedAt: day(10) };
const therapy = (id: string, fields: Partial<Therapy> = {}): Therapy => ({ id, patientId: P, drugName: `Farmaco ${id}`, dosage: '1 cp', status: 'active', startDate: day(1), createdAt: day(1), version: 1, ...fields });
const problem = (id: string): Diagnosis => ({ id, code: 'X01', description: `Problema ${id}`, system: 'ICD-10', date: day(2) });
const value = (id: string, fields: Partial<Observation> = {}): Observation => ({ id, patientId: P, codeSystem: 'LOINC', code: id, display: `Valore ${id}`, unitSystem: 'UCUM', unitCode: 'mg/dL', value: 5, observedAt: day(20), createdAt: day(20), ...fields });
const service = (id: string, fields: Partial<ServicePrescription> = {}): ServicePrescription => ({ id, patientId: P, prescribedAt: day(12), status: 'booked', category: 'lab', serviceName: `Esame ${id}`, source: 'manual', version: 1, createdAt: day(12), ...fields });
const part = (id: string, fields: Partial<ServicePrescriptionItem> = {}): ServicePrescriptionItem => ({ id, patientId: P, prescriptionId: 'esami', ordinal: 1, status: 'performed', serviceName: `Voce ${id}`, matchStatus: 'manual', version: 1, createdAt: day(2), ...fields });
const letter = (atcs: readonly string[]): Attachment => ({
    id: 'lettera', patientId: P, name: 'lettera.pdf', type: 'application/pdf', size: 10, path: 'uploads/lettera.pdf', createdAt: day(20),
    parseEvidenceArtifactSnapshot: JSON.stringify({ dossier: {
        schemaVersion: 'mediflow.document_dossier.v1', importId: 'import-inventato',
        source: { sha256: SHA, byteLength: 10, mediaType: 'application/pdf', kind: 'pdf', relativePath: 'lettera.pdf', fileName: 'lettera.pdf' },
        preservation: { state: 'verified', reusedExisting: false },
        extraction: { state: 'extracted', engine: 'anydoc', pageCount: 1, ocrPageCount: 0, unitBasis: 'pages', units: [], text: { location: 'inline', sha256: SHA, chars: 0, inline: '' } },
        identity: { taxCodes: [], status: 'matched', confirmedAt: '2026-11-20T00:00:00.000Z' }, documentDate: null, classification: {},
        facts: atcs.map(atc => ({ factId: atc, kind: 'therapy', origin: 'prepared', evidence: { unit: 1, start: 0, end: 4, excerpt: 'Testo' }, negated: false, values: { atc, dosage: '3 cp' }, decision: 'pending' })),
        residualReview: { state: 'acknowledged' }, applied: [], updatedAt: '2026-11-20T00:00:00.000Z',
    } }),
});
const atcs = ['A01', 'A02', 'A03'];
const rich = (overrides: Partial<PatientSummaryInput> = {}): PatientSummaryInput => ({
    patient: { id: P, diagnoses: [problem('uno'), problem('due')], exemptions: ['048'],
        allergies: [{ substance: 'Arachidi', severity: 'mild' }, { substance: 'Lattice' }, { substance: 'Nichel' }, { substance: 'Penicillina', severity: 'severe' }] },
    reference: projectVisitReference(P, [visit], readAt), readAt, entries: [visit],
    therapies: [...atcs.map(atc => therapy(atc, { atc })), therapy('quarta'), therapy('quinta', { createdAt: day(15) }), therapy('sesta', { status: 'suspended', updatedAt: day(18), version: 2 })],
    observations: [value('potassio', { value: 9, refHigh: '6' }), value('peso'), value('creatinina')],
    checkups: [{ id: 'controllo', patientId: P, date: day(30), title: 'Controllo', status: 'pending', createdAt: day(12) }],
    attachments: [letter(atcs)], servicePrescriptions: [service('atteso'), service('refertato', { status: 'report_received', reportReceivedAt: day(21) })],
    servicePrescriptionItems: [], prostheticPrescriptions: [], ...overrides,
});
const bare = (overrides: Partial<PatientSummaryInput> = {}): PatientSummaryInput => ({
    patient: { id: P, diagnoses: [], allergies: [] }, reference: projectVisitReference(P, [visit], readAt), readAt, entries: [visit],
    therapies: [], observations: [], checkups: [], attachments: [], servicePrescriptions: [], servicePrescriptionItems: [], prostheticPrescriptions: [], ...overrides,
});
const sealed = (...fields: string[]) => Object.assign({ id: P, allergies: [], diagnoses: [] }, Object.fromEntries(fields.map(field => [field, 'ENC:illeggibile'])));
const lines = (input: PatientSummaryInput) => summaryInFiveLines(projectPatientSummary(input));
const line = (input: PatientSummaryInput, id: SummaryLine['id']) => lines(input).find(item => item.id === id)!;
const titles = (rows: readonly SummaryRow[]) => rows.map(row => row.title);

test('le righe sono sempre cinque, nello stesso ordine, con al massimo due voci e il conto esatto delle altre', () => {
    for (const input of [rich(), bare()]) {
        assert.deepEqual(lines(input).map(item => item.title), ['Da chiarire', 'Da sapere subito', 'Cambiato dall’ultima visita', 'Ultimi risultati', 'In sospeso e dati mancanti']);
        const summary = projectPatientSummary(input), shown = summaryInFiveLines(summary).flatMap(item => [...item.shown, ...item.rest]);
        assert.deepEqual(shown.map(row => row.key).sort(), summary.sections.flatMap(section => section.rows.map(row => row.key)).sort());
        for (const item of summaryInFiveLines(summary)) {
            assert.ok(item.shown.length <= 2);
            assert.ok(item.shown.length === 2 || !item.rest.length, item.id);
            for (const row of [...item.shown, ...item.rest]) assert.ok(row.sources.length, row.key);
        }
    }
    assert.deepEqual(lines(rich()).map(item => [item.shown.length, item.rest.length]), [[2, 1], [2, 10], [2, 5], [2, 2], [2, 1]]);
});

test('le allergie vengono prima e quelle rimaste nel conto sono dichiarate', () => {
    const known = line(rich(), 'da_sapere');
    assert.deepEqual(titles(known.shown), ['Arachidi', 'Lattice']);
    assert.equal(known.more, '+10, di cui 2 allergie');
    assert.equal(known.hiddenAllergies, 'Nichel, Penicillina');
    const one = line(rich({ patient: { id: P, diagnoses: [], allergies: ['Iodio', 'Lattice', 'Nichel'].map(substance => ({ substance })) } }), 'da_sapere');
    assert.equal(one.more, '+6, di cui 1 allergia');
    assert.equal(line(rich(), 'da_chiarire').more, '+1');
    assert.equal(line(bare(), 'da_chiarire').more, null);
    assert.equal(line(rich(), 'cambiato').hiddenAllergies, '');
});

test('allergie assenti o illeggibili aprono «Da sapere subito» e non sono mai rese come «nessuna»', () => {
    for (const [patient, title] of [[sealed(), 'Allergie non registrate'], [sealed('allergies'), 'Allergie non leggibili']] as const) {
        const known = line(rich({ patient: { ...patient, diagnoses: [problem('uno')] } }), 'da_sapere');
        assert.deepEqual(titles(known.shown), [title, 'Problema uno']);
        assert.doesNotMatch(JSON.stringify(known), /nessun/iu);
    }
});

test('una sezione non letta si dichiara su ogni riga che ne dipende e toglie il testo di riga vuota', () => {
    const cases: [Partial<PatientSummaryInput>, string, SummaryLine['id'][]][] = [
        [{ therapies: null }, 'Terapie non lette', ['da_chiarire', 'da_sapere', 'cambiato', 'in_sospeso']],
        [{ attachments: null }, 'Documenti non letti', ['da_chiarire', 'cambiato', 'in_sospeso']],
        [{ entries: null, reference: { latest: null, undated: false } }, 'Diario non letto', ['cambiato']],
        [{ observations: null }, 'Parametri non letti', ['cambiato', 'risultati', 'in_sospeso']],
        [{ checkups: null }, 'Controlli non letti', ['in_sospeso']],
        [{ servicePrescriptions: null, servicePrescriptionItems: null }, 'Prestazioni non lette', ['cambiato', 'risultati', 'in_sospeso']],
        [{ servicePrescriptionItems: null }, 'Prestazioni non lette', ['cambiato', 'risultati', 'in_sospeso']],
        [{ servicePrescriptions: null }, 'Prestazioni non lette', ['cambiato', 'risultati', 'in_sospeso']],
        [{ prostheticPrescriptions: null }, 'Ausili non letti', ['da_sapere']],
        [{ patient: sealed('diagnoses') }, 'Problemi non letti', ['da_chiarire', 'da_sapere']],
        [{ patient: sealed('exemptions') }, 'Esenzioni non lette', ['da_sapere']],
        [{ patient: sealed('exemptionDetails') }, 'Esenzioni non lette', ['da_sapere']],
    ];
    for (const [overrides, title, expected] of cases) for (const base of [rich, bare]) {
        const told = lines(base(overrides)).filter(item => titles(item.unread).includes(title));
        assert.deepEqual(told.map(item => item.id), expected, title);
        for (const item of told) {
            assert.equal(item.empty, null, title);
            assert.ok(![...item.shown, ...item.rest].some(row => row.title === title), title);
        }
    }
});

test('tutto non letto: nessuna riga dice «nessuna» e nessun problema illeggibile diventa «Nessun problema»', () => {
    const blind = lines(bare({ entries: null, reference: { latest: null, undated: false }, therapies: null, observations: null, checkups: null, attachments: null,
        servicePrescriptions: null, servicePrescriptionItems: null, prostheticPrescriptions: null, patient: sealed('allergies', 'diagnoses', 'exemptions') }));
    assert.doesNotMatch(JSON.stringify(blind), /nessun|niente/iu);
    for (const item of blind) assert.ok(item.unread.length, item.id);
});

test('una riga letta e vuota lo dice, senza visita lo dichiara la riga dei cambiamenti', () => {
    assert.deepEqual(lines(bare()).map(item => item.empty), ['Nessuna differenza fra la scheda e i documenti letti.', null, 'Nessun cambiamento registrato in terapie, parametri e documenti dopo il 10/11/2026. Nessun referto con data successiva.', 'Nessun risultato registrato.', null]);
    assert.deepEqual(titles(line(bare(), 'in_sospeso').shown), ['Nessun problema registrato', 'Nessuna terapia in corso registrata']);
    const closed = (['cancelled', 'completed'] as const).map(status => ({ id: status, patientId: P, date: day(30), title: 'Controllo chiuso', status, createdAt: day(12) }));
    assert.equal(line(bare({ patient: { id: P, allergies: [], diagnoses: [problem('uno')] }, therapies: [therapy('una')], checkups: closed }), 'in_sospeso').empty, 'Niente in sospeso.');
    const unseen = line(bare({ reference: { latest: null, undated: false }, entries: [] }), 'cambiato');
    assert.deepEqual([titles(unseen.shown), unseen.empty], [['Nessuna visita registrata'], null]);
});

test('«Ultimi risultati» mette insieme misure e referti, dal più recente', () => {
    const old = (year: number) => new Date(Date.UTC(year, 0, 10, 12));
    const results = line(bare({
        observations: [value('peso', { observedAt: old(2024) }), value('altezza', { observedAt: old(2023) }), value('creatinina')],
        servicePrescriptions: [service('tc', { status: 'report_received', prescribedAt: day(2), performedAt: day(12), reportReceivedAt: day(27), outcomeNote: 'Nodulo da ricontrollare' }),
            service('eco', { status: 'performed', performedAt: day(22) }), service('rx', { status: 'report_received', performedAt: day(21) })],
    }), 'risultati');
    assert.deepEqual(titles([...results.shown, ...results.rest]), ['Esame tc', 'Esame rx', 'Valore creatinina', 'Valore peso', 'Valore altezza']);
    assert.equal(results.more, '+3');
});

test('un referto con data successiva all’ultima visita è un cambiamento, con il suo esito e la sua fonte', () => {
    const report = (id: string, fields: Partial<ServicePrescription>) => service(id, { status: 'report_received', prescribedAt: day(2), ...fields });
    const changed = line(bare({ attachments: [{ id: 'referto', patientId: P, name: 'referto.pdf', type: 'application/pdf', size: 1, path: 'uploads/referto.pdf', createdAt: day(5) }], servicePrescriptions: [
        report('tc', { performedAt: day(8), reportReceivedAt: day(27), outcomeNote: 'Nodulo da ricontrollare', documentRefs: JSON.stringify([{ attachmentId: 'referto', factId: 'uno', unit: 1 }]) }),
        report('rx', { performedAt: day(21) }), report('domani', { reportReceivedAt: day(29) }), report('prima', { performedAt: day(8), reportReceivedAt: day(9) }), report('senza-data', {}),
        report('altrui', { patientId: 'altra', reportReceivedAt: day(27) }), service('eco', { status: 'performed', performedAt: day(22) }), service('tolta', { status: 'cancelled', reportReceivedAt: day(27) }),
    ] }), 'cambiato');
    assert.deepEqual([...changed.shown, ...changed.rest].map(row => [row.label, row.title, row.detail, row.date?.getUTCDate()]), [
        ['Refertata', 'Esame domani', undefined, 29], ['Refertata', 'Esame tc', 'Nodulo da ricontrollare', 27], ['Refertata', 'Esame rx', undefined, 21],
    ]);
    assert.deepEqual(changed.shown[1]!.sources, [{ kind: 'record', table: 'service_prescriptions', id: 'tc', itemIds: [] }, { kind: 'document', attachmentId: 'referto', name: 'referto.pdf', page: null, step: null }]);
    assert.equal(changed.empty, null);
    assert.match(line(bare({ servicePrescriptions: [report('prima', { reportReceivedAt: day(9) })] }), 'cambiato').empty!, /Nessun referto con data successiva\.$/u);
});

test('un referto arrivato per una sola voce della ricetta compare con la sua data, e la ricetta dice quanti ne ha', () => {
    const ordered = service('esami', { status: 'performed', prescribedAt: day(2), performedAt: day(8) });
    const pieces = [part('tc', { status: 'report_received', performedAt: day(8), reportReceivedAt: day(24), outcomeNote: ' Nodulo da ricontrollare ' }), part('emocromo')];
    const partial = lines(bare({ servicePrescriptions: [ordered], servicePrescriptionItems: [...pieces, part('tolta', { status: 'cancelled' }),
        part('altrui', { patientId: 'altra', status: 'report_received', reportReceivedAt: day(25) }), part('di-altra-ricetta', { prescriptionId: 'altra', status: 'report_received', reportReceivedAt: day(25) })] }));
    const shown = (id: SummaryLine['id']) => { const found = partial.find(item => item.id === id)!; return [...found.shown, ...found.rest].filter(row => row.kind !== 'missing'); };
    for (const id of ['cambiato', 'risultati'] as const) {
        assert.deepEqual(shown(id).map(row => [row.label, row.title, row.detail, row.dates.at(-1)]), [['Refertata', 'Voce tc', 'Nodulo da ricontrollare', { role: 'refertata', at: day(24) }]], id);
        assert.deepEqual(shown(id)[0]!.sources, [{ kind: 'record', table: 'service_prescriptions', id: 'esami', itemIds: ['tc'] }]);
        assert.equal(partial.find(item => item.id === id)!.empty, null);
    }
    assert.deepEqual(shown('in_sospeso').map(row => [row.label, row.title, row.detail]), [['Eseguita', 'Esame esami', '1 referto su 2']]);
    const most = lines(bare({ servicePrescriptions: [ordered], servicePrescriptionItems: [...pieces, part('creatinina', { status: 'report_received', reportReceivedAt: day(25) })] }));
    for (const id of ['cambiato', 'risultati']) {
        const { shown, rest } = most.find(item => item.id === id)!;
        assert.deepEqual([...shown, ...rest].map(row => row.title), ['Voce creatinina', 'Voce tc'], id);
        assert.equal(new Set([...shown, ...rest].map(row => row.key)).size, 2, id);
    }
    assert.equal(most.find(item => item.id === 'in_sospeso')!.shown[0]!.detail, '2 referti su 3');
    const waiting = line(bare({ servicePrescriptions: [ordered], servicePrescriptionItems: [part('tc'), part('emocromo')] }), 'in_sospeso');
    assert.equal(waiting.shown[0]!.detail, 'senza referto');
    const complete = line(bare({ servicePrescriptions: [{ ...ordered, status: 'report_received', reportReceivedAt: day(26) }], servicePrescriptionItems: pieces.map(item => ({ ...item, status: 'report_received' })) }), 'cambiato');
    assert.deepEqual(titles([...complete.shown, ...complete.rest]), ['Esame esami']);
});

test('un esito scritto si vede anche se il referto non è segnato, e resta della ricetta quando arriva una sola voce', () => {
    const outcomeNote = 'TC: nodulo di 8 mm. Emocromo in attesa.';
    const ordered = service('esami', { status: 'prescribed', prescribedAt: day(2), outcomeNote: ` ${outcomeNote} ` });
    const pieces = [part('tc', { status: 'prescribed', outcomeNote }), part('emocromo', { status: 'prescribed', outcomeNote })];
    const shown = (servicePrescriptions: ServicePrescription[], servicePrescriptionItems: ServicePrescriptionItem[]) => Object.fromEntries(lines(bare({ servicePrescriptions, servicePrescriptionItems }))
        .map(item => [item.id, [...item.shown, ...item.rest].filter(row => row.kind !== 'missing').map(row => [row.label, row.title, row.detail])]));
    const written = shown([ordered], pieces);
    assert.deepEqual(written.risultati, [['Richiesta', 'Esame esami', outcomeNote]]);
    assert.deepEqual(written.in_sospeso, [['Richiesta', 'Esame esami', 'esito scritto, referto non segnato']]);
    assert.deepEqual(written.cambiato, []);
    for (const items of [[], [part('tc'), part('emocromo')]]) assert.deepEqual(shown([ordered], items).in_sospeso, written.in_sospeso);
    assert.deepEqual(shown([{ ...ordered, status: 'performed', performedAt: day(14) }], pieces).cambiato, [['Eseguita', 'Esame esami', outcomeNote]]);
    assert.deepEqual(shown([{ ...ordered, status: 'cancelled' }], pieces).risultati, []);
    const arrived = (fields: Partial<ServicePrescriptionItem>) => shown([ordered], [pieces[0]!, { ...pieces[1]!, status: 'report_received', reportReceivedAt: day(24), ...fields }]);
    for (const [own, detail] of [[outcomeNote, `esito della ricetta: ${outcomeNote}`], ['', `esito della ricetta: ${outcomeNote}`], ['Hb 12', `Hb 12 · esito della ricetta: ${outcomeNote}`]] as const) {
        const partial = arrived({ outcomeNote: own });
        for (const id of ['cambiato', 'risultati']) assert.deepEqual(partial[id], [['Refertata', 'Voce emocromo', detail]], id);
        assert.deepEqual(partial.in_sospeso, [['Richiesta', 'Esame esami', '1 referto su 2']]);
    }
});

test('un esito scritto su una sola voce si legge anche se la voce non è refertata o la ricetta è chiusa', () => {
    const ordered = service('esami', { status: 'performed', prescribedAt: day(2), performedAt: day(14) });
    const pieces = [part('tc', { performedAt: day(14), outcomeNote: ' Nodulo di 8 mm ' }), part('emocromo'), part('tolta', { status: 'cancelled', outcomeNote: 'Da non mostrare' })];
    const shown = (prescription: Partial<ServicePrescription>, items: ServicePrescriptionItem[] = pieces) => Object.fromEntries(lines(bare({ servicePrescriptions: [{ ...ordered, ...prescription }], servicePrescriptionItems: items }))
        .map(item => [item.id, [...item.shown, ...item.rest].filter(row => row.kind !== 'missing').map(row => [row.label, row.title, row.detail])]));
    const open = shown({});
    for (const id of ['cambiato', 'risultati']) assert.deepEqual(open[id], [['Eseguita', 'Voce tc', 'Nodulo di 8 mm']], id);
    assert.deepEqual(open.in_sospeso, [['Eseguita', 'Esame esami', 'esito scritto, referto non segnato']]);
    assert.deepEqual(shown({ outcomeNote: 'Nel complesso stabile' }).risultati, [['Eseguita', 'Esame esami', 'Nel complesso stabile · Voce tc: Nodulo di 8 mm']]);
    assert.deepEqual(shown({}, [pieces[0]!, part('emocromo', { status: 'report_received', reportReceivedAt: day(24) })]).risultati,
        [['Refertata', 'Voce emocromo', undefined], ['Eseguita', 'Voce tc', 'Nodulo di 8 mm']]);
    const closed = { status: 'report_received', reportReceivedAt: day(26) } as const;
    for (const [outcomeNote, detail] of [['Nel complesso stabile', 'Nel complesso stabile · Voce tc: Nodulo di 8 mm'], ['Nodulo di 8 mm', 'Nodulo di 8 mm'], [undefined, 'Voce tc: Nodulo di 8 mm']] as const) {
        const complete = shown({ ...closed, ...(outcomeNote ? { outcomeNote } : {}) });
        for (const id of ['cambiato', 'risultati']) assert.deepEqual(complete[id], [['Refertata', 'Esame esami', detail]], `${id}: ${outcomeNote}`);
        assert.deepEqual(complete.in_sospeso, []);
    }
    assert.deepEqual(shown({}, [part('tc', { outcomeNote: ' ' }), pieces[2]!]).risultati, []);
    const cancelled = shown({ status: 'cancelled' });
    assert.deepEqual([cancelled.risultati, cancelled.in_sospeso], [[['Eseguita', 'Voce tc', 'Nodulo di 8 mm']], []]);
});

test('i referti si confrontano con il giorno più recente fra le visite registrate, anche se una è stata registrata dopo', () => {
    const changes = (date: Date, createdAt: Date, others: readonly ClinicalEntry[] = []) => {
        const entries = [...others, { ...visit, date, createdAt }];
        const report = (id: string, at: Date) => service(id, { status: 'report_received', prescribedAt: day(2), reportReceivedAt: at });
        const changed = line(bare({ entries, reference: projectVisitReference(P, entries, readAt), servicePrescriptions: [report('prima', day(19)), report('dopo', day(22))],
            therapies: [therapy('nota', { createdAt: day(22), startDate: day(22) }), therapy('nuova', { createdAt: day(24), startDate: day(24) })] }), 'cambiato');
        return titles([...changed.shown, ...changed.rest]);
    };
    assert.deepEqual(changes(day(20), day(23)), ['Farmaco nuova', 'Esame dopo']);
    assert.deepEqual(changes(new Date(day(22).getTime() - 3_600_000), new Date(day(22).getTime() + 3_600_000)), ['Farmaco nuova']);
    for (const date of [day(26), new Date(Number.NaN)]) assert.deepEqual(changes(date, day(20)), ['Farmaco nuova', 'Farmaco nota', 'Esame dopo']);
    const other = (id: string, at: number, fields: Partial<ClinicalEntry> = {}): ClinicalEntry => ({ ...visit, id, date: day(at), createdAt: day(at), ...fields });
    assert.deepEqual(changes(day(5), day(23), [other('vista', 20)]), ['Farmaco nuova', 'Esame dopo']);
    assert.deepEqual(changes(day(5), day(23), [other('data-sbagliata', 26, { createdAt: day(20) })]), ['Farmaco nuova', 'Esame dopo']);
    for (const excluded of [other('eliminata', 22, { deletedAt: day(23) }), other('altrui', 22, { patientId: 'altra' }), other('nota', 22, { type: 'note' })]) {
        assert.deepEqual(changes(day(5), day(23), [excluded]), ['Farmaco nuova', 'Esame dopo', 'Esame prima'], excluded.id);
    }
    assert.ok(changes(day(5), day(23), [other('futura', 22, { createdAt: day(29) })]).includes('Esame prima'));
    assert.deepEqual(changes(day(20), day(23), [other('storica', 5)]), ['Farmaco nuova', 'Esame dopo']);
});

test('l’ultima misura e quella precedente hanno ognuna la propria data e il proprio segnale', () => {
    const [weight] = line(bare({ observations: [value('ieri', { code: 'peso', observedAt: day(20) }), value('prima', { code: 'peso', value: 9, refHigh: '6', observedAt: new Date(Date.UTC(2026, 1, 23, 12)) })] }), 'risultati').shown;
    assert.equal(weight!.detail, '5 mg/dL');
    assert.equal(weight!.flag, undefined);
    assert.deepEqual(weight!.dates, [{ role: 'misurata', at: day(20) }]);
    assert.deepEqual(weight!.previous, { detail: '9 mg/dL alto', at: new Date(Date.UTC(2026, 1, 23, 12)) });
});

test('una visita con la data di registrazione futura o assente non diventa «nessuna visita»', () => {
    for (const createdAt of [new Date(readAt.getTime() + 3_600_000), new Date(Number.NaN)]) {
        const entries = [{ ...visit, createdAt }];
        const changed = line(bare({ entries, reference: projectVisitReference(P, entries, readAt) }), 'cambiato');
        assert.deepEqual(titles(changed.shown), ['Visite senza una data di registrazione valida']);
        assert.doesNotMatch(JSON.stringify(changed), /nessun/iu);
    }
});

test('le terapie da verificare aprono «In sospeso» con il loro nome, senza passare per terapie in corso', () => {
    const doubt = (id: string, fields: Partial<Therapy> = {}) => therapy(id, { status: 'unverified', ...fields });
    const alone = lines(bare({ therapies: [doubt('warfarin')] }));
    const pending = alone.find(item => item.id === 'in_sospeso')!;
    assert.deepEqual(pending.shown.map(row => [row.label, row.title, row.detail]), [['Da verificare', '1 terapia', 'Farmaco warfarin'], ['Manca', 'Nessun problema registrato', undefined]]);
    assert.deepEqual(titles(pending.rest), ['Nessuna terapia in corso registrata']);
    assert.doesNotMatch(JSON.stringify(alone.find(item => item.id === 'da_sapere')), /warfarin/iu);
    const busy = line(rich({ therapies: [therapy('una'), doubt('warfarin'), doubt('digossina'), doubt('tolta', { deletedAt: day(3) }), doubt('altrui', { patientId: 'altra' })] }), 'in_sospeso');
    assert.deepEqual([busy.shown[0]!.title, busy.shown[0]!.detail], ['2 terapie', 'Farmaco digossina, Farmaco warfarin']);
    assert.deepEqual(busy.shown[0]!.sources.map(source => source.kind === 'record' && [source.table, source.id]), [['therapies', 'digossina'], ['therapies', 'warfarin']]);
});
