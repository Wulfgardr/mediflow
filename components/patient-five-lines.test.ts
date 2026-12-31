import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import test from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { Attachment, ClinicalEntry, Observation, Patient } from '@/lib/db';
import { projectPatientSummary, type PatientSummary, type PatientSummaryInput } from '@/lib/patient-summary';
import { projectVisitReference } from '@/lib/patient-therapy-changes';

const reserved = Object.assign(globalThis, { isPrivacyMode: false });
registerHooks({
    load: (url, context, next) => url.endsWith('.module.css') ? { format: 'commonjs', shortCircuit: true, source: 'module.exports = {};' }
        : url.endsWith('/components/privacy-provider.tsx') ? { format: 'module', shortCircuit: true, source: 'export const PrivacyProvider = ({ children }) => children; export const usePrivacy = () => globalThis;' }
            : next(url, context),
});

const patientId = 'persona inventata', readAt = new Date('2026-11-28T12:00:00Z'), before = new Date('2026-11-10T12:00:00Z'), after = new Date('2026-11-20T12:00:00Z');
const visit: ClinicalEntry = { id: 'visita', patientId, type: 'visit', title: 'Visita', content: 'Testo', recordedBy: 'Medico inventato', date: before, createdAt: before, updatedAt: before };
const input = (overrides: Partial<PatientSummaryInput> = {}): PatientSummaryInput => ({
    patient: { id: patientId, allergies: ['Iodio', 'Lattice', 'Nichel'].map(substance => ({ substance })), diagnoses: [{ id: 'uno', sourceEntryId: 'visita', code: 'X01', description: 'Problema', system: 'ICD-10', date: before }] },
    reference: projectVisitReference(patientId, [visit], readAt), readAt, entries: [visit], therapies: [], observations: [], checkups: [], servicePrescriptions: [], servicePrescriptionItems: [], prostheticPrescriptions: [],
    attachments: [{ id: 'lettera/1', patientId, name: 'Lettera.pdf', type: 'application/pdf', size: 1, path: 'uploads/lettera.pdf', createdAt: after }], ...overrides,
});
const summary = (overrides: Partial<PatientSummaryInput> = {}) => projectPatientSummary(input(overrides));
const draw = async (shown: PatientSummary | undefined, open: (() => void) | { sheet: string }) => {
    const [{ PrivacyProvider }, { PatientFiveLines }] = await Promise.all([import('@/components/privacy-provider'), import('@/components/patient-five-lines')]);
    return renderToStaticMarkup(createElement(PrivacyProvider, null, createElement(PatientFiveLines, { summary: shown, open })));
};
const drawBand = async (shown: PatientSummary, read: Partial<Pick<PatientSummaryInput, 'therapies' | 'observations'>> = {}) => {
    const [{ PrivacyProvider }, { PatientSheetActivity }] = await Promise.all([import('@/components/privacy-provider'), import('@/components/patient-sheet-activity')]);
    return renderToStaticMarkup(createElement(PrivacyProvider, null, createElement(PatientSheetActivity, {
        patientId, reference: projectVisitReference(patientId, [visit], readAt), now: readAt, entries: [visit], therapies: [...read.therapies ?? []], measures: [...read.observations ?? []], summary: shown, unavailable: false, loading: false, openDiary: () => {}, openSource: () => {},
    })));
};
const text = (html: string) => html.replace(/<[^>]+>/gu, ' ').replace(/\s+/gu, ' ');
const line = (html: string, name: string) => html.split('<div role="group" ').find(part => part.startsWith(`aria-label="${name}"`)) ?? '';

test('nella coda ogni voce porta alla sua fonte nella scheda: sezione, documento o voce del diario', async () => {
    const html = await draw(summary(), { sheet: '/patients/p/modules' });
    assert.equal(html.match(/role="group"/gu)?.length, 5);
    assert.match(line(html, 'Da sapere subito'), /href="\/patients\/p\/modules#clinica"/u);
    assert.match(line(html, 'Da sapere subito'), /href="\/patients\/p\/modules\?voce=visita"/u);
    assert.match(line(html, 'Cambiato dall’ultima visita'), /href="\/patients\/p\/modules\?documento=lettera%2F1"/u);
    assert.doesNotMatch(html, /<button/u);
});

test('la data del confronto sta accanto al titolo solo nella coda e solo se la riga ha voci', async () => {
    const queue = { sheet: '/patients/p/modules' }, since = /dal 10\/11\/2026/u;
    const changed = async (shown: PatientSummary, open: (() => void) | { sheet: string }) => text(line(await draw(shown, open), 'Cambiato dall’ultima visita'));
    assert.match(await changed(summary(), queue), /Cambiato dall’ultima visita dal 10\/11\/2026 Documento/u);
    assert.match(await changed(summary({ attachments: null }), queue), since);
    assert.equal(text(await draw(summary(), queue)).match(/dal 10\/11\/2026/gu)?.length, 1);
    assert.doesNotMatch(await changed(summary(), () => {}), since);
    const empty = await changed(summary({ attachments: [] }), queue);
    assert.match(empty, /dopo il 10\/11\/2026/u);
    assert.doesNotMatch(empty, since);
    assert.doesNotMatch(await changed(summary({ entries: [], reference: projectVisitReference(patientId, [], readAt) }), queue), /dal \d/u);
});

test('la riga conta le voci nascoste, nomina le allergie e le tiene apribili sul posto', async () => {
    const known = line(await draw(summary(), () => {}), 'Da sapere subito');
    assert.match(text(known), /\+2, di cui 1 allergia: Nichel/u);
    assert.match(known.slice(known.indexOf('</summary>')), /Nichel/u);
    assert.doesNotMatch(known.slice(0, known.indexOf('<details')), /Nichel/u);
});

test('la fascia «Dall’ultima visita» nomina lo stesso referto delle cinque righe e porta alla sua sezione', async () => {
    const shown = summary({ attachments: [], servicePrescriptions: [{ id: 'tc', patientId, prescribedAt: before, reportReceivedAt: after, status: 'report_received', category: 'imaging', serviceName: 'TC inventata', outcomeNote: 'Nodulo da ricontrollare', source: 'manual', version: 1, createdAt: before }] });
    assert.match(line(await draw(shown, () => {}), 'Cambiato dall’ultima visita'), /href="#prestazioni".*TC inventata/u);
    const band = await drawBand(shown);
    assert.match(band, /href="#prestazioni".*TC inventata.*Nodulo da ricontrollare/u);
    assert.match(text(band), /20 novembre .*refertata il 20\/11\/2026.*Refertata/u);
    assert.doesNotMatch(text(band), /nessuna variazione/u);
});

test('nella fascia due voci della ricetta nello stesso stato e giorno hanno un’etichetta al plurale', async () => {
    for (const [status, date, label] of [['performed', { performedAt: after }, 'Eseguite'], ['booked', {}, 'Prenotate'], ['prescribed', {}, 'Richieste']] as const) {
        const prescription = { id: 'esami', patientId, prescribedAt: after, status, category: 'lab' as const, serviceName: 'Esami', source: 'manual' as const, version: 1, createdAt: after };
        const servicePrescriptionItems = ['uno', 'due'].map((id, ordinal) => ({ id, patientId, prescriptionId: 'esami', ordinal, status, serviceName: `Esame ${id}`, outcomeNote: `Esito ${id}`, matchStatus: 'manual' as const, version: 1, createdAt: after, ...date }));
        assert.match(text(await drawBand(summary({ attachments: [], servicePrescriptions: [prescription], servicePrescriptionItems }))), new RegExp(`Esame due Esito due.*Esame uno Esito uno.* ${label} `, 'u'));
    }
});

test('in lettura e con una sezione non letta non compare mai un «nessuna»', async () => {
    assert.equal(text(await draw(undefined, () => {})).trim(), 'Lettura della scheda…');
    const html = await draw(summary({ attachments: null, observations: null, therapies: null }), () => {});
    assert.match(line(html, 'Da chiarire'), /Terapie non lette.*Documenti non letti/u);
    assert.match(line(html, 'Cambiato dall’ultima visita'), /Parametri non letti/u);
    for (const name of ['Da chiarire', 'Cambiato dall’ultima visita']) assert.doesNotMatch(text(line(html, name)), /nessun/iu);
    assert.match(line(await draw(summary({ attachments: [] }), () => {}), 'Cambiato dall’ultima visita'), /Nessun cambiamento registrato in terapie, parametri e documenti dopo il \d{2}\/11\/2026\./u);
});

test('allergie, problemi ed esenzioni aprono la sezione che li mostra per intero, anche quando non si leggono', async () => {
    const [{ PrivacyProvider }, { PatientIdentityLens }, { summarySourceAnchor }] = await Promise.all([import('@/components/privacy-provider'), import('@/components/patient-identity-lens'), import('@/components/patient-summary-rows')]);
    const person: Patient = { id: patientId, firstName: 'Persona', lastName: 'Inventata', taxCode: '', address: '', phone: '', createdAt: before, updatedAt: before };
    const sealed = (...fields: string[]): Partial<Patient> => Object.fromEntries(fields.map(field => [field, 'ENC:illeggibile']));
    const arrival = (patient: Partial<Patient>, anchor: string | null) => text(renderToStaticMarkup(createElement(PrivacyProvider, null, createElement(PatientIdentityLens, {
        domain: anchor === '#clinica' ? 'clinica' : anchor === '#amministrazione' ? 'amministrazione' : 'anagrafica', patient: { ...person, ...patient }, ageLabel: '', birthDateLabel: '',
        diagnoses: Array.isArray(patient.diagnoses) ? patient.diagnoses : [], exemptions: Array.isArray(patient.exemptions) ? patient.exemptions : [],
    }))));
    const rows = (patient: Partial<Patient>) => projectPatientSummary({ ...input(), patient: { id: patientId, diagnoses: [], ...patient } }).sections
        .flatMap(section => section.rows).filter(row => row.sources[0].kind === 'record' && row.sources[0].table === 'patients');
    const patient: Partial<Patient> = { diagnoses: [{ id: 'uno', code: 'X01', description: 'Problema', system: 'ICD-10', date: before }], exemptions: ['048'],
        allergies: [{ substance: 'Iodio' }, { substance: 'Penicillina', reaction: 'Shock', severity: 'severe' }] };
    const known = rows(patient);
    assert.deepEqual(known.map(row => row.title), ['Iodio', 'Penicillina', 'Problema', '048']);
    for (const row of known) for (const part of [row.title, ...(row.detail ?? '').split(' · ')]) assert.ok(arrival(patient, summarySourceAnchor(row.sources[0])).includes(part), `${row.title}: ${part}`);
    const unreadable = sealed('allergies', 'diagnoses', 'exemptions');
    for (const [state, count, expected] of [[unreadable, 3, /non leggibil/iu], [{}, 2, /Allergie.*non registrate.*Nessuna diagnosi/iu]] as const) {
        const absent = rows(state);
        assert.equal(absent.length, count);
        for (const row of absent) {
            const shown = arrival(state, summarySourceAnchor(row.sources[0]));
            assert.match(shown, expected, row.title);
            if (state === unreadable) assert.doesNotMatch(shown, /nessun|non registrat|\b0\b/iu, row.title);
        }
    }
    assert.match(arrival(sealed('exemptionDetails'), '#amministrazione'), /non leggibil/iu);
    assert.match(arrival({ ...sealed('exemptionDetails'), exemptions: ['048'] }, '#amministrazione'), /048/u);
});

test('in modalità riservata nessun nome clinico resta leggibile nelle righe, in Clinica e nella fascia «Dall’ultima visita»', async context => {
    context.after(() => { reserved.isPrivacyMode = false; });
    const [{ PrivacyProvider }, { PatientIdentityLens }] = await Promise.all([import('@/components/privacy-provider'), import('@/components/patient-identity-lens')]);
    const known = { ...input().patient, allergies: [{ substance: 'Iodio', reaction: 'Orticaria' }, { substance: 'Lattice' }, { substance: 'Nichel' }] };
    const diagnoses = [{ ...known.diagnoses![0]!, description: 'Problema inventato' }];
    const read: Pick<PatientSummaryInput, 'therapies' | 'observations'> = {
        therapies: [{ id: 'farmaco', patientId, drugName: 'Farmaco inventato 5 mg', dosage: '1 compressa inventata', motivation: 'Motivo inventato', status: 'active', startDate: after, createdAt: after, version: 1 },
            { id: 'sospeso', patientId, drugName: 'Farmaco sospeso', dosage: '2 gocce inventate', status: 'suspended', startDate: before, createdAt: before, updatedAt: after, version: 2 }],
        observations: ([['precedente', 'alto', 8, before], ['alto', 'alto', 9, after], ['normale', 'normale', 4, after], ['ricavato', 'ricavato', 3, after]] as const).map(([id, code, value, at]) => ({ id, patientId, codeSystem: 'LOINC', code, display: `Valore ${code} inventato`, unitSystem: 'UCUM', unitCode: 'mg/dL', value, refHigh: '6', observedAt: at, createdAt: at })),
    };
    const facts = [{ factId: 'ricavato', kind: 'observation', negated: false, values: { display: 'Valore ricavato inventato' }, decision: 'accepted', recordId: 'ricavato' }];
    const dossier = { schemaVersion: 'mediflow.document_dossier.v1', importId: 'inventato', source: { sha256: 'b'.repeat(64), byteLength: 1 }, preservation: {}, extraction: {}, residualReview: {}, identity: {}, applied: [], facts };
    const attachments = [{ ...input().attachments![0]!, parseEvidenceArtifactSnapshot: JSON.stringify({ dossier }) }];
    const report = (id: string, serviceName: string, outcomeNote: string) => ({ id, patientId, prescribedAt: before, reportReceivedAt: after, status: 'report_received' as const, category: 'imaging' as const, serviceName, outcomeNote, source: 'manual' as const, version: 1, createdAt: before });
    const shown = summary({ ...read, attachments, patient: { ...known, diagnoses }, servicePrescriptions: [report('tc', 'TC inventata', 'Nodulo da ricontrollare')] });
    const person: Patient = { ...known, firstName: 'Persona', lastName: 'Inventata', taxCode: '', address: '', phone: '', createdAt: before, updatedAt: before };
    const changes = ['Lettera.pdf', 'TC inventata', 'Nodulo da ricontrollare', 'Farmaco inventato', 'compressa inventata', 'Valore alto inventato', '9 mg/dL', 'Valore normale inventato', '4 mg/dL', 'Valore ricavato inventato', '3 mg/dL', '8 mg/dL', 'Farmaco sospeso'];
    const surfaces: readonly [() => Promise<string>, readonly string[]][] = [
        [() => draw(shown, () => {}), ['Iodio', 'Orticaria', 'Lattice', 'Nichel', 'Problema inventato', 'X01', ...changes]],
        [async () => renderToStaticMarkup(createElement(PrivacyProvider, null, createElement(PatientIdentityLens, {
            domain: 'clinica', patient: person, ageLabel: '', birthDateLabel: '', diagnoses, exemptions: [] }))), ['Iodio', 'Orticaria', 'Lattice', 'Nichel', 'Problema inventato', 'X01']],
        [() => drawBand(shown, read), [...changes, 'Motivo inventato', '2 gocce inventate']],
        [() => drawBand(summary({ attachments: [] })), ['Medico inventato']],
    ];
    const readable = (html: string, names: readonly string[]) => {
        const clear = text(html.replace(/<span[^>]*data-privacy-masked="true"[^>]*>(?:[^<]|<span[^>]*>(?:[^<]|<span[^>]*>[^<]*<\/span>)*<\/span>)*<\/span>/gu, ''));
        return names.filter(name => clear.includes(name));
    };
    for (const [render, names] of surfaces) {
        reserved.isPrivacyMode = false;
        assert.deepEqual(readable(await render(), names), names);
        reserved.isPrivacyMode = true;
        assert.deepEqual(readable(await render(), names), []);
    }
});

test('un documento ancora in lettura non si dice mancante', async () => {
    const [{ PrivacyProvider }, { PatientSheetSources }] = await Promise.all([import('@/components/privacy-provider'), import('@/components/patient-sheet-sources')]);
    const pane = (loading: boolean, data: Attachment[] | undefined, kind: 'document' | 'entry' = 'document') => text(renderToStaticMarkup(createElement(PrivacyProvider, null, createElement(PatientSheetSources, {
        patientId, selection: { source: { kind, id: 'lettera' }, select: () => {}, close: () => {} }, entries: [], data, loading, error: null, onRefresh: () => {},
    }))));
    assert.match(pane(true, undefined), /Caricamento del documento…/u);
    assert.doesNotMatch(pane(true, undefined), /Fonte non disponibile/u);
    assert.match(pane(false, []), /Fonte non disponibile\./u);
    assert.match(pane(true, undefined, 'entry'), /Fonte non disponibile\./u);
});

test('il giorno della misura a Roma rimane accanto al suo valore in entrambe le viste', async context => {
    const tz = process.env.TZ;
    context.after(() => { if (tz === undefined) delete process.env.TZ; else process.env.TZ = tz; });
    process.env.TZ = 'UTC';
    const measure = (id: string, value: number, when: string): Observation => ({
        id, patientId, display: 'Misura sintetica', codeSystem: 'LOINC', code: 'prova', unitSystem: 'UCUM',
        unitCode: 'mg/dL', value, refHigh: '6', observedAt: new Date(when), createdAt: new Date(when),
    });
    const read = { observations: [measure('prima', 7, '2026-11-08T23:30:00Z'), measure('ultima', 9, '2026-11-19T23:30:00Z')] };
    const shown = summary(read);
    const latest = text(line(await draw(shown, () => {}), 'Ultimi risultati'));
    assert.match(latest, /9 mg\/dL · misurata il 20\/11\/2026/u);
    assert.match(latest, /Precedente 7 mg\/dL alto · misurata il 09\/11\/2026/u);
    const changes = text(await drawBand(shown, read));
    assert.match(changes, /20 novembre/u);
    assert.match(changes, /Misura del 20\/11\/2026/u);
    assert.match(changes, /7 mg\/dL \( 09\/11\/2026 \)/u);
});

test('il messaggio senza cambiamenti riporta il giorno della visita a Roma', async context => {
    const tz = process.env.TZ;
    context.after(() => { if (tz === undefined) delete process.env.TZ; else process.env.TZ = tz; });
    process.env.TZ = 'UTC';
    const seen = new Date('2026-11-09T23:30:00Z');
    const reference = projectVisitReference(patientId, [{ ...visit, date: seen, createdAt: seen }], readAt);
    const changed = line(await draw(summary({ attachments: [], reference }), () => {}), 'Cambiato dall’ultima visita');
    assert.match(text(changed), /dopo il 10\/11\/2026/u);
});
