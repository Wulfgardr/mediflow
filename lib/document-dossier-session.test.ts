import { demoIdentifier, expandDemoIdentifiers } from './fixtures/demo-identifiers.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';

import {
    DossierAbortedError, DossierAdmissionBlocked, DossierCollectionChanged, DossierIdentityBlocked, DossierListUnreadable, DossierReviewNotice, DossierStaleError, DossierVersionConflict, DossierWriteRejected,
    DossierWriteInFlight, canReopenDossierFact, acceptVerifiedAndApply, acquireDossierGroup, applyDossierDocument, buildDossierInventory, dossierGroupDestination, dossierImportedShas, evaluateDraftGroupIdentity, loadPatientDossier, markImportedSources,
    readAdmittedDossierDraft, readDossierRecordPrescription, retryDossierExtraction, saveDossierReview,
    type DossierAcquireOutcome, type DossierAttachmentMeta, type DossierInputFile, type DossierPatient, type DossierPorts, type DossierRecordTable,
} from './document-dossier-session';
import { ReportWaitChangedError } from './attachment-collection-client';
import { settleAcquiredWaits } from './hooks/use-report-waits';
import { draftReport, storedReport } from './report-wait';
import { dossierBatchProposals } from './dossier-batch-patients';
import { groupIdentityProposals, newPatientDossierStart, sourceConfirmsBatchIdentity } from './dossier-new-patient-entry';
import { extractDossierSourceBytes } from './domain/documents/dossier-extraction-host';
import { prescriptionSheet, syntheticPrescriptionPdf } from './domain/documents/fixtures/dossier-prescription-fixture';
import { CDA_CF, CDA_SIGNED_FIRST_VERSION, CDA_XML, syntheticCdaPdf } from './domain/documents/fixtures/pdf-cda-fixture';
import { decideByPhysician, dossierFactFingerprint, readDossierRecord, type DossierFact, type DossierHostExtraction, type DossierRecord } from './domain/documents/dossier-import';
import { dossierPagedMap, dossierStepId } from './domain/documents/dossier-step-map';
import { parseDocumentParseEvidenceArtifactSnapshot } from './domain/documents/document-parse-evidence-artifact';
import { DOSSIER_PREPARED_SCHEMA, dossierFieldRecheck, parsePreparedExtraction, preparedFactEligible, type PreparedExtraction } from './domain/documents/dossier-prepared';

// Archivio sintetico: stessa semantica dei writer (CAS currentness, collezione osservata,
// id duplicato 409, versione paziente). Nessun dato reale.
const CF_A = demoIdentifier(7);
const CF_B = demoIdentifier(11);
const sha = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');
const enc = new TextEncoder();

type Stored = { meta: DossierAttachmentMeta; bytes: Uint8Array };
interface Knobs {
    commitThenThrowOnce?: DossierRecordTable;
    failArtifactUpdatesAfter?: number;
    rejectCreate?: DossierRecordTable;
    abortAfterCreates?: number;
}

function archive(patients: DossierPatient[], extractions: Map<string, DossierHostExtraction>) {
    const attachments = new Map<string, Stored>();
    const records = new Map<string, Record<string, unknown>>();
    const knobs: Knobs = {};
    let artifactUpdates = 0; let attachmentCreates = 0; let clinicalCreates = 0;
    let epoch = 1;
    const controller = new AbortController();
    const bump = (meta: DossierAttachmentMeta) => { meta.currentness = { ...meta.currentness!, revision: meta.currentness!.revision + 1, freshnessEpoch: meta.currentness!.freshnessEpoch + 1 }; };
    const ports: DossierPorts = {
        sessionSignal: () => controller.signal,
        async extract(bytes) { return extractions.get(sha(bytes)) ?? { status: 'failed', detail: 'unsupported_format' }; },
        async sha256(bytes) { return sha(bytes); },
        async listPatients() { return patients.map((patient) => structuredClone(patient)); },
        async getPatient(id) { const patient = patients.find((item) => item.id === id); return patient ? structuredClone(patient) : undefined; },
        async appendPatientCode(id, version, code) {
            const patient = patients.find((item) => item.id === id)!;
            if (patient.version !== version) throw new DossierVersionConflict();
            const field = 'diagnosis' in code ? 'diagnoses' : 'exemptions';
            if (patient[field] === null) throw new DossierListUnreadable(field);
            if ('diagnosis' in code) patient.diagnoses = [...patient.diagnoses!, code.diagnosis];
            else patient.exemptions = [...patient.exemptions!, code.exemption];
            patient.version! += 1;
        },
        async listAttachments(patientId) {
            return [...attachments.values()].filter((item) => item.meta.patientId === patientId).map((item) => structuredClone(item.meta));
        },
        async readAttachmentBytes(id, patientId) {
            const item = attachments.get(id);
            return item && item.meta.patientId === patientId ? new Uint8Array(item.bytes) : null;
        },
        async createAttachment(input, seen) {
            const current = [...attachments.values()].filter((item) => item.meta.patientId === input.patientId).map((item) => item.meta.id).sort();
            if (JSON.stringify(current) !== JSON.stringify(seen.map((item) => item.id).sort())) throw new DossierCollectionChanged();
            if (attachments.has(input.id)) throw new DossierWriteRejected(409);
            attachmentCreates += 1;
            attachments.set(input.id, { bytes: new Uint8Array(input.bytes), meta: { id: input.id, patientId: input.patientId, name: input.name, size: input.size,
                type: input.type, parseEvidenceArtifactSnapshot: input.parseEvidenceArtifactSnapshot,
                currentness: { sourceRef: 'c'.repeat(64), revision: 1, freshnessEpoch: epoch++ } } });
            if (knobs.abortAfterCreates !== undefined && attachmentCreates >= knobs.abortAfterCreates) controller.abort();
        },
        async updateArtifact(attachment, snapshot) {
            artifactUpdates += 1;
            if (knobs.failArtifactUpdatesAfter !== undefined && artifactUpdates > knobs.failArtifactUpdatesAfter) throw new Error('network');
            const stored = attachments.get(attachment.id);
            const now = stored?.meta.currentness; const expected = attachment.currentness;
            if (!stored || !now || !expected || now.revision !== expected.revision || now.freshnessEpoch !== expected.freshnessEpoch) throw new DossierVersionConflict();
            stored.meta.parseEvidenceArtifactSnapshot = snapshot; bump(stored.meta);
        },
        async measureCreate(input) { return { original: Math.ceil(input.bytes.byteLength * 16 / 9) + 64, artifact: input.parseEvidenceArtifactSnapshot.length * 2, request: input.bytes.byteLength * 2 + input.parseEvidenceArtifactSnapshot.length * 2 }; },
        async measureArtifact(snapshot) { return snapshot.length * 2; },
        async getRecord(table, id, patientId) { const record = records.get(`${table}:${id}`); return record && record.patientId === patientId ? structuredClone(record) : undefined; },
        async createRecord(table, record) {
            if (knobs.rejectCreate === table) throw new DossierWriteRejected(400);
            const key = `${table}:${record.id as string}`;
            if (records.has(key)) throw new DossierWriteRejected(409);
            records.set(key, structuredClone(record)); clinicalCreates += 1;
            if (knobs.commitThenThrowOnce === table) { knobs.commitThenThrowOnce = undefined; throw new Error('connection reset after commit'); }
        },
        async currentRecords(patientId) {
            const patient = patients.find((item) => item.id === patientId)!;
            const of = (table: string) => [...records.entries()].filter(([key, value]) => key.startsWith(`${table}:`) && value.patientId === patientId).map(([, value]) => value);
            return {
                diagnoses: (patient.diagnoses ?? []).map((item) => ({ ...item, date: item.date.slice(0, 10) })), exemptions: patient.exemptions ?? [],
                therapies: of('therapies').map((item) => ({ id: item.id as string, drugName: String(item.drugName), activePrinciple: String(item.activePrinciple ?? ''), dosage: item.dosage as string, status: item.status as string, startDate: String(item.startDate).slice(0, 10) })),
                observations: of('observations').map((item) => ({ id: item.id as string, code: item.code as string, display: item.display as string, value: String(item.value), observedAt: String(item.observedAt).slice(0, 10) })),
                entries: of('entries').map((item) => ({ id: item.id as string, dossierFactRef: (item.metadata as { dossier: { factRef: string } }).dossier.factRef })),
                servicePrescriptions: [], prostheticPrescriptions: [],
            };
        },
        async exemptionCodes() { return new Set(['031', '048']); },
        confirmTherapy: async () => randomUUID(),
        newId: () => randomUUID(),
        now: () => new Date('2026-11-03T10:00:00.000Z'),
        limits: { createRequestBytes: 25 * 1024 * 1024, updateRequestBytes: 4 * 1024 * 1024 },
    };
    return { ports, patients, attachments, records, knobs, controller, counts: () => ({ artifactUpdates, attachmentCreates, clinicalCreates }) };
}

function file(relativePath: string, content: Uint8Array | string): DossierInputFile & { replace(next: string): void } {
    let bytes = typeof content === 'string' ? enc.encode(content) : content;
    return {
        name: relativePath.split('/').pop()!, size: bytes.byteLength, type: '', relativePath, lastModified: 0,
        async read() { return new Uint8Array(bytes); },
        replace(next: string) { bytes = enc.encode(next); },
    };
}

const patientsFixture = (): DossierPatient[] => [
    // Omonimi: stesso nome e cognome, codici fiscali diversi.
    { id: 'pa', firstName: 'Xdemo', lastName: 'Zcase', taxCode: CF_A, version: 1, diagnoses: [], exemptions: [] },
    { id: 'pb', firstName: 'Xdemo', lastName: 'Zcase', taxCode: CF_B, version: 1, diagnoses: [], exemptions: [] },
];

const live = { signal: new AbortController().signal, isCurrent: () => true };

function labText(cf: string, date = 'Data prelievo: 10/01/2025') {
    return `%PDF-1.4 sintetico\nReferto di laboratorio\nPaziente: Xdemo Zcase codice fiscale ${cf}\n${date}\nGlucosio 110 mg/dL 70-99 H\nEsenzione 031\nTesto residuo sintetico.`;
}

function setup(sources: Array<[string, string]>, extraction: (text: string) => DossierHostExtraction = (text) => ({ status: 'extracted', markdown: text.replace('%PDF-1.4 sintetico\n', ''), ocr: null })) {
    const extractions = new Map<string, DossierHostExtraction>();
    const files = sources.map(([path, text]) => { extractions.set(sha(enc.encode(text)), extraction(text)); return file(path, text); });
    return { files, ...archive(patientsFixture(), extractions) };
}

async function acceptAll(ports: DossierPorts, patientId: string, attachmentId: string, edit?: (record: DossierRecord) => DossierRecord) {
    const view = (await loadPatientDossier(ports, patientId, live.signal))!;
    const document = view.documents.find((item) => item.attachment.id === attachmentId)!;
    await saveDossierReview(ports, { patientId, attachmentId, expected: document.attachment.currentness!, ...live,
        change: (record) => {
            const accepted: DossierRecord = { ...record, residualReview: { state: 'acknowledged', at: 'x' },
                facts: record.facts.map((fact) => ({ ...fact, decision: 'accepted' })) };
            const edited = (edit ?? ((value) => value))(accepted);
            // Una proposta esclusa dal caso di prova resta nel dossier come rifiutata: la revisione non elimina fatti.
            const kept = new Set(edited.facts.map((fact) => fact.factId));
            return { ...edited, facts: [...edited.facts, ...accepted.facts.filter((fact) => !kept.has(fact.factId)).map((fact) => ({ ...fact, decision: 'rejected' as const }))] };
        } });
    return (await loadPatientDossier(ports, patientId, live.signal))!.documents.find((item) => item.attachment.id === attachmentId)!;
}

test('homonymous patients: the document code selects B; linking to A is refused before any storage', async () => {
    const { files, ports, attachments } = setup([['Dossier/Zcase/esami.pdf', labText(CF_B)]]);
    const [group] = await buildDossierInventory(ports, files, live);
    const patients = await ports.listPatients(live.signal);
    assert.deepEqual(evaluateDraftGroupIdentity(group, patients, null).candidatePatientIds, ['pb']);
    await assert.rejects(acquireDossierGroup(ports, { group, patientId: 'pa', confirmed: true, ...live }), DossierIdentityBlocked);
    assert.equal(attachments.size, 0);
    await assert.rejects(acquireDossierGroup(ports, { group, patientId: 'pb', confirmed: false, ...live }), /non confermato/u);
    const outcomes = await acquireDossierGroup(ports, { group, patientId: 'pb', confirmed: true, ...live });
    assert.deepEqual(outcomes.map((item) => [item.status, 'verified' in item && item.verified]), [['stored', true]]);
    assert.deepEqual([...attachments.values()].map((item) => item.meta.patientId), ['pb']);
});

test('the destination follows a schede list that arrives after the folder was read; an explicit choice wins', async () => {
    const ciTaxCode = demoIdentifier(86);
    const { files, ports } = setup([['Lotto/Scheda-1/referto.pdf', labText(ciTaxCode)]]);
    const [group] = await buildDossierInventory(ports, files, live);
    const holder: DossierPatient = { id: 'pc', firstName: 'Xdemo', lastName: 'Zcase', taxCode: ciTaxCode, version: 1, diagnoses: [], exemptions: [] };
    assert.equal(dossierGroupDestination(group, [], undefined), '');
    assert.equal(dossierGroupDestination(group, [...patientsFixture(), holder], undefined), 'pc');
    assert.equal(dossierGroupDestination(group, [...patientsFixture(), holder], ''), '');
    assert.equal(dossierGroupDestination(group, [...patientsFixture(), holder], 'pa'), 'pa');
    assert.equal(dossierGroupDestination(group, patientsFixture(), undefined), '');
});

test('the Dossier import panel derives the destination from the current schede list and pins it on confirmation', () => {
    const panel = fs.readFileSync(new URL('../components/dossier-import-panel.tsx', import.meta.url), 'utf8');
    assert.match(panel, /const linked = dossierGroupDestination\(group, patients, links\[group\.key\]\);/);
    assert.match(panel, /setLinks\(\(current\) => \(\{ \.\.\.current, \[group\.key\]: linked \}\)\);\s*setConfirmations\(\(current\) => \(\{ \.\.\.current, \[group\.key\]: checked \? linked : null \}\)\);/);
    assert.match(panel, /void acquire\(effectiveGroup, linked, closes\)/);
    assert.doesNotMatch(panel, /setLinks\(suggestions\)/);
});

test('il gesto porta a ogni documento le sue attese; se una è cambiata quel documento non si salva e gli altri proseguono', async () => {
    const { files, ports, attachments } = setup([['Dossier/Zcase/a.pdf', labText(CF_A)], ['Dossier/Zcase/b.pdf', `${labText(CF_A)} Seconda copia.`]]);
    const group = (await buildDossierInventory(ports, files, live))[0]!;
    const first = group.sources[0]!, second = group.sources[1]!;
    assert.equal(draftReport(first).request, false);
    const closes = { [first.sha256]: [{ id: 'voce-a', version: 1 }], [second.sha256]: [{ id: 'voce-b', version: 2 }] };
    const sent: unknown[] = [];
    const create = ports.createAttachment;
    ports.createAttachment = async (input, seen, chosen) => {
        sent.push(chosen);
        if (chosen?.[0]?.id === 'voce-a') throw new ReportWaitChangedError();
        return create(input, seen);
    };
    const outcomes = await acquireDossierGroup(ports, { group, patientId: 'pa', confirmed: true, closes, ...live });
    assert.deepEqual(sent, [closes[first.sha256], closes[second.sha256]]);
    assert.deepEqual(outcomes.map(item => 'reason' in item ? item.reason : item.status), ['wait_changed', 'stored']);
    assert.equal(attachments.size, 1);
    sent.length = 0;
    await acquireDossierGroup(ports, { group, patientId: 'pa', confirmed: true, ...live });
    assert.deepEqual(sent, [undefined]);
});

test('se un’altra scheda salva gli stessi byte e la risposta si perde, l’attesa scelta risulta ancora aperta', async t => {
    const { files, ports, attachments } = setup([['Dossier/Zcase/a.pdf', labText(CF_A)]]);
    const group = (await buildDossierInventory(ports, files, live))[0]!;
    const closes = { [group.sources[0]!.sha256]: [{ id: 'voce', version: 1, name: 'Glicemia', requestedAt: '2025-01-02' }] };
    const create = ports.createAttachment;
    ports.createAttachment = async (input, seen) => {
        await create({ ...input, id: 'altra-scheda' }, seen);
        throw new Error('risposta persa');
    };
    const outcomes = await acquireDossierGroup(ports, { group, patientId: 'pa', confirmed: true, closes, ...live });
    assert.deepEqual(outcomes.map(item => [item.status, 'attachmentId' in item && item.attachmentId]), [['stored', 'altra-scheda']]);
    const closed: { by?: string } = {};
    t.mock.method(globalThis, 'fetch', async (_url: unknown, options: RequestInit) => {
        assert.notEqual(options.method, 'PUT');
        return Response.json([{ id: 'voce', reportDocumentIds: [closed.by] }]);
    });
    const { documents } = (await loadPatientDossier(ports, 'pa', live.signal))!;
    const settle = () => settleAcquiredWaits(ports, 'pa', documents, group.sources, outcomes, closes, live.signal);
    assert.match(await settle(), /^Il referto non ha chiuso: Glicemia, chiesta il 02\/01/u);
    closed.by = 'altra-scheda';
    assert.equal(await settle(), '');
    assert.equal(attachments.size, 1);
});

test('mixed group (two patient codes) is blocked as a whole', async () => {
    const { files, ports, attachments } = setup([['Dossier/X/a.pdf', labText(CF_A)], ['Dossier/X/b.pdf', labText(CF_B)]]);
    const [group] = await buildDossierInventory(ports, files, live);
    assert.equal(evaluateDraftGroupIdentity(group, await ports.listPatients(live.signal), 'pa').status, 'mixed');
    await assert.rejects(acquireDossierGroup(ports, { group, patientId: 'pa', confirmed: true, ...live }), DossierIdentityBlocked);
    assert.equal(attachments.size, 0);
});

test('D05: a refused TXT does not hide a supported copy with the same bytes, in either order', async () => {
    const rtf = `{\\rtf1\\ansi Referto di laboratorio. Paziente: Xdemo Zcase codice fiscale ${CF_A}. Data prelievo: 10/01/2025. Glucosio 110 mg/dL 70-99 H.}`;
    const asText = (text: string): DossierHostExtraction => ({ status: 'extracted', markdown: text.slice(12, -1), ocr: null });
    const first = setup([['D/R/nota.txt', rtf], ['D/R/lettera.rtf', rtf]], asText);
    const [txtFirst] = await buildDossierInventory(first.ports, first.files, live);
    assert.deepEqual(txtFirst.sources.map((item) => item.status), ['unsupported_format', 'ready']);
    assert.equal(txtFirst.sources[1].duplicateOf, undefined);
    assert.equal(txtFirst.sources[1].extraction.state, 'extracted');
    const second = setup([['D/R/lettera.rtf', rtf], ['D/R/nota.txt', rtf]], asText);
    const [rtfFirst] = await buildDossierInventory(second.ports, second.files, live);
    assert.deepEqual(rtfFirst.sources.map((item) => item.status), ['ready', 'duplicate_in_selection']);
    const twice = setup([['D/R/nota.txt', rtf], ['D/R/copia.txt', rtf], ['D/R/lettera.rtf', rtf]], asText);
    const [twoTxt] = await buildDossierInventory(twice.ports, twice.files, live);
    assert.deepEqual(twoTxt.sources.map((item) => item.status), ['unsupported_format', 'unsupported_format', 'ready']);
});

test('re-selecting the folder reuses the verified original; a changed file on disk is refused; in-selection copies are skipped', async () => {
    const { files, ports, attachments, counts } = setup([['D/R/a.pdf', labText(CF_A)], ['D/R/copia.pdf', labText(CF_A)]]);
    const [group] = await buildDossierInventory(ports, files, live);
    assert.deepEqual(group.sources.map((item) => item.status), ['ready', 'duplicate_in_selection']);
    await acquireDossierGroup(ports, { group, patientId: 'pa', confirmed: true, ...live });
    const [again] = await buildDossierInventory(ports, files, live);
    const second = await acquireDossierGroup(ports, { group: again, patientId: 'pa', confirmed: true, ...live });
    assert.equal(second[0].status, 'reused');
    assert.equal(counts().attachmentCreates, 1);
    assert.equal(attachments.size, 1);
    files[0].replace(labText(CF_A, 'Data prelievo: 11/01/2025'));
    const changed = await acquireDossierGroup(ports, { group: again, patientId: 'pa', confirmed: true, ...live });
    assert.deepEqual(changed[0], { key: 's1', status: 'failed', reason: 'source_changed' });
});

test('an attachment already in the app with identical bytes is reused, not duplicated; v1 fields stay readable', async () => {
    const text = labText(CF_A);
    const { files, ports, attachments, counts } = setup([['D/R/a.pdf', text]]);
    attachments.set('legacy', { bytes: enc.encode(text), meta: { id: 'legacy', patientId: 'pa', name: 'vecchio.pdf', size: enc.encode(text).byteLength, type: 'application/pdf',
        currentness: { sourceRef: 'd'.repeat(64), revision: 1, freshnessEpoch: 99 } } });
    const [group] = await buildDossierInventory(ports, files, live);
    const [outcome] = await acquireDossierGroup(ports, { group, patientId: 'pa', confirmed: true, ...live });
    assert.deepEqual([outcome.status, 'attachmentId' in outcome && outcome.attachmentId], ['reused', 'legacy']);
    assert.equal(counts().attachmentCreates, 0);
    const snapshot = attachments.get('legacy')!.meta.parseEvidenceArtifactSnapshot!;
    assert.ok(parseDocumentParseEvidenceArtifactSnapshot(snapshot));
    const read = readDossierRecord(snapshot);
    assert.equal(read.status === 'present' && read.record.preservation.state, 'verified');
    assert.equal(read.status === 'present' && read.record.extraction.state === 'extracted' && read.record.extraction.text.location, 'inline');
});

test('an unreadable scan is saved only on the physician’s explicit confirmation and stays marked as not verified by MediFlow', async () => {
    const scan = '%PDF-1.4 scansione sintetica illeggibile';
    const p7m = 'busta firmata sintetica';
    const { files, ports, counts } = setup([['D/R/scan.pdf', scan], ['D/R/firmato.pdf.p7m', p7m]], (text) =>
        ({ status: 'failed', detail: text === scan ? 'image_or_scan' : 'unsupported_format' }));
    const [group] = await buildDossierInventory(ports, files, live);
    assert.deepEqual(group.sources.map((item) => [item.status, item.admission?.code, item.unverifiedIdentity]),
        [['ready', undefined, 'pending'], ['ready', undefined, undefined]]);
    assert.deepEqual(group.sources.map((item) => item.facts.length), [0, 0]);
    await assert.rejects(readAdmittedDossierDraft(ports, group.sources[0], live.signal), /non è disponibile/u);
    const [unconfirmed, stored] = await acquireDossierGroup(ports, { group, patientId: 'pa', confirmed: true, ...live });
    assert.deepEqual([unconfirmed.status, unconfirmed.status === 'skipped' && unconfirmed.reason], ['skipped', 'identity_unverified']);
    assert.equal(stored.status, 'stored');
    assert.equal(counts().attachmentCreates, 1);

    const confirmed = { ...group, sources: group.sources.map((item) => item.unverifiedIdentity ? { ...item, unverifiedIdentity: 'confirmed' as const } : item) };
    const [scanOutcome, envelope] = await acquireDossierGroup(ports, { group: confirmed, patientId: 'pa', confirmed: true, ...live });
    assert.deepEqual([scanOutcome.status, envelope.status], ['stored', 'reused']);
    assert.equal(counts().attachmentCreates, 2);
    const view = (await loadPatientDossier(ports, 'pa', live.signal))!;
    assert.deepEqual(view.documents.map((item) => [item.record.source.fileName, item.record.identity.verification]).sort(),
        [['firmato.pdf.p7m', undefined], ['scan.pdf', 'physician']]);
    const saved = view.documents.find((item) => item.record.source.fileName === 'scan.pdf')!;
    assert.ok(saved.coverage.gaps.includes('extraction_failed'));
    assert.equal(await retryDossierExtraction(ports, { patientId: 'pa', attachmentId: saved.attachment.id, expected: saved.attachment.currentness!, ...live }), 'failed');
});

test('a partially mapped source confirmed by the physician never enters the chart through the automatic path', async () => {
    const text = letterText(CF_A);
    const markdown = text.replace('%PDF-1.4 sintetico\n', '');
    const digest = sha(enc.encode(text));
    const partial = dossierPagedMap(digest, [{ page: 1, status: 'located', coverage: 'partial',
        steps: markdown.split('\n').map((line, index) => ({ id: dossierStepId(digest, 1, index + 1), text: line,
            bounds: { x: 0.1, y: 0.05 + index * 0.04, width: 0.6, height: 0.024 } })) }]);
    const fixture = setup([['settimana/a.pdf', text]], () => ({ status: 'extracted', markdown, ocr: null, stepMap: partial }));
    const [group] = await buildDossierInventory(fixture.ports, fixture.files, { ...live, prepared: preparedFor([{ text, cf: CF_A }]) });
    assert.equal(group.sources[0].unverifiedIdentity, 'pending');
    assert.ok(group.sources[0].facts.length);
    const confirmed = { ...group, sources: group.sources.map((item) => ({ ...item, unverifiedIdentity: 'confirmed' as const })) };
    const [outcome] = await acquireDossierGroup(fixture.ports, { group: confirmed, patientId: 'pa', confirmed: true, ...live });
    assert.equal(outcome.status, 'stored');

    const bulk = await acceptVerifiedAndApply(fixture.ports, { patientId: 'pa', includeSummaries: true, ...live });
    assert.deepEqual([bulk.accepted, bulk.applied.length, fixture.counts().clinicalCreates], [0, 0, 0]);
    const attachmentId = 'attachmentId' in outcome ? outcome.attachmentId : '';
    const reviewed = await acceptAll(fixture.ports, 'pa', attachmentId, record => ({ ...record,
        facts: record.facts.map(fact => fact.kind === 'therapy' ? { ...fact, decision: 'pending' } : fact) }));
    const automatic = await applyDossierDocument(fixture.ports, { patientId: 'pa', attachmentId, expected: reviewed.attachment.currentness!, ...live, verifiedOnly: true });
    assert.deepEqual([automatic.stopped, automatic.admission?.code, fixture.counts().clinicalCreates], ['identity', 'identity_unreadable', 0]);
    const applied = await applyDossierDocument(fixture.ports, { patientId: 'pa', attachmentId, expected: reviewed.attachment.currentness!, ...live });
    assert.equal(applied.stopped, null);
    assert.ok(fixture.counts().clinicalCreates > 0);
});

test('a CDA2 version superseded by a later one in the same import is kept for review and never reaches the automatic writer', async () => {
    const narrative = 'Conclusione sintetica da conservare.';
    const signed = (header: string) => CDA_XML.replace('  <title>', `  ${header}<effectiveTime value="20240229"/><title>`)
        .replace('Passo <content>sintetico</content>. Valore XQ-17. Data referto: 10/01/2025.', narrative);
    const lines = ['Sezione principale', narrative, 'Data del referto: 29/02/2024'];
    const parent = '<parentDocument><id root="2.25.7001" extension="DOC-1"/></parentDocument>';
    const later = CDA_SIGNED_FIRST_VERSION.replace('<id root="2.25.7001" extension="DOC-1"/>', '<id root="2.25.7001" extension="DOC-2"/>')
        .replace('<versionNumber value="1"/>', `<versionNumber value="2"/><relatedDocument typeCode="RPLC">${parent}</relatedDocument>`);
    const extractions = new Map<string, DossierHostExtraction>();
    const files: DossierInputFile[] = [];
    for (const [name, header] of [['prima.pdf', CDA_SIGNED_FIRST_VERSION], ['seconda.pdf', later]] as const) {
        const bytes = await syntheticCdaPdf([signed(header)], lines);
        extractions.set(sha(bytes), await extractDossierSourceBytes(bytes));
        files.push(file(`D/R/${name}`, bytes));
    }
    const patients: DossierPatient[] = [{ id: 'pc', firstName: 'Qax', lastName: 'Sintetica', taxCode: CDA_CF, version: 1, diagnoses: [], exemptions: [] }];
    const { ports } = archive(patients, extractions);
    const runs: string[] = [];
    ports.acquisition = {
        async load() { return null; },
        async withdraw() { return null; },
        async run(input) {
            runs.push(input.fileName);
            return { patientId: input.patientId, attachmentId: input.attachmentId, sourceSha256: input.sourceSha256, revision: 1,
                items: [{ itemId: 'section-1', status: 'review', reason: 'document_revision' }] };
        },
    };
    const [group] = await buildDossierInventory(ports, files, live);
    assert.deepEqual(group.sources.map((item) => item.status), ['ready', 'ready']);
    const outcomes = await acquireDossierGroup(ports, { group, patientId: 'pc', confirmed: true, ...live });
    const receipts = outcomes.map((item) => item.status === 'stored' || item.status === 'reused' ? item.acquisition : undefined);
    assert.deepEqual(receipts[0]?.items, [{ itemId: 'document', status: 'review', reason: 'superseded_version' }]);
    assert.deepEqual(receipts[1]?.items.map((item) => item.reason), ['document_revision']);
    assert.deepEqual(runs, ['seconda.pdf']);
});

test('lock during acquisition stops the batch: no further originals are written', async () => {
    const { files, ports, attachments, knobs, controller } = setup([['D/R/a.pdf', labText(CF_A)], ['D/R/b.pdf', labText(CF_A, 'Data referto: 02/02/2025')]]);
    const [group] = await buildDossierInventory(ports, files, live);
    knobs.abortAfterCreates = 1;
    await assert.rejects(acquireDossierGroup(ports, { group, patientId: 'pa', confirmed: true, signal: controller.signal, isCurrent: () => true }), DossierAbortedError);
    assert.equal(attachments.size, 1);
});

test('patient change mid-apply stops before the next write', async () => {
    const { files, ports, records } = setup([['D/R/a.pdf', labText(CF_A)]]);
    const [group] = await buildDossierInventory(ports, files, live);
    const [stored] = await acquireDossierGroup(ports, { group, patientId: 'pa', confirmed: true, ...live });
    const attachmentId = (stored as { attachmentId: string }).attachmentId;
    const document = await acceptAll(ports, 'pa', attachmentId, (record) => ({ ...record, documentDate: record.documentDate,
        facts: record.facts.map((fact) => fact.kind === 'observation' ? { ...fact, values: { ...fact.values, code: '2345-7', unitCode: 'mg/dL' } } : fact) }));
    let calls = 0;
    await assert.rejects(applyDossierDocument(ports, { patientId: 'pa', attachmentId, expected: document.attachment.currentness!,
        signal: live.signal, isCurrent: () => (calls += 1) < 6 }), DossierAbortedError);
    assert.ok(records.size <= 1);
});

test('changed source revision: review save and apply refuse with zero clinical writes', async () => {
    const { files, ports, attachments, counts } = setup([['D/R/a.pdf', labText(CF_A)]]);
    const [group] = await buildDossierInventory(ports, files, live);
    const [stored] = await acquireDossierGroup(ports, { group, patientId: 'pa', confirmed: true, ...live });
    const attachmentId = (stored as { attachmentId: string }).attachmentId;
    const shown = (await loadPatientDossier(ports, 'pa', live.signal))!.documents[0];
    const meta = attachments.get(attachmentId)!.meta; meta.currentness = { ...meta.currentness!, revision: meta.currentness!.revision + 1 }; // un altro writer ha cambiato l'artefatto
    await assert.rejects(saveDossierReview(ports, { patientId: 'pa', attachmentId, expected: shown.attachment.currentness!, ...live, change: (r) => r }), DossierStaleError);
    const result = await applyDossierDocument(ports, { patientId: 'pa', attachmentId, expected: shown.attachment.currentness!, ...live });
    assert.equal(result.stopped, 'stale');
    assert.equal(counts().clinicalCreates, 0);
});

test('failure after the first write: partial result is declared, resume completes without duplicates', async () => {
    const text = labText(CF_A);
    const { files, ports, records, knobs, counts } = setup([['D/R/a.pdf', text]]);
    const [group] = await buildDossierInventory(ports, files, live);
    const [stored] = await acquireDossierGroup(ports, { group, patientId: 'pa', confirmed: true, ...live });
    const attachmentId = (stored as { attachmentId: string }).attachmentId;
    let document = await acceptAll(ports, 'pa', attachmentId, (record) => ({ ...record,
        facts: record.facts.map((fact) => fact.kind === 'observation' ? { ...fact, values: { ...fact.values, code: '2345-7', unitCode: 'mg/dL' } } : fact) }));
    const accepted = document.record.facts.filter((fact) => fact.decision === 'accepted');
    assert.deepEqual(accepted.map((fact) => fact.kind).sort(), ['document_entry', 'exemption', 'observation']);
    // Le identità opache si persistono (1 update), poi la prima scrittura e il suo registro (1 update); il secondo registro fallisce.
    knobs.failArtifactUpdatesAfter = counts().artifactUpdates + 2;
    const first = await applyDossierDocument(ports, { patientId: 'pa', attachmentId, expected: document.attachment.currentness!, ...live });
    assert.equal(first.partial, true);
    assert.equal(first.stopped, 'registry');
    document = (await loadPatientDossier(ports, 'pa', live.signal))!.documents[0];
    assert.equal(document.coverage.complete, false);
    knobs.failArtifactUpdatesAfter = undefined;
    const createsBefore = counts().clinicalCreates;
    const second = await applyDossierDocument(ports, { patientId: 'pa', attachmentId, expected: document.attachment.currentness!, ...live });
    assert.equal(second.partial, true, JSON.stringify(second));
    assert.equal(second.stopped, null);
    document = (await loadPatientDossier(ports, 'pa', live.signal))!.documents[0];
    assert.deepEqual(document.coverage, { complete: false, gaps: ['apply_pending'] });
    const patient = (await ports.getPatient('pa', live.signal))!;
    assert.deepEqual(patient.exemptions, ['031']);
    assert.equal([...records.keys()].filter(key => key.startsWith('observations:')).length, 0);
    assert.equal([...records.keys()].filter(key => key.startsWith('entries:')).length, 1);
    assert.ok(counts().clinicalCreates - createsBefore <= 1);
    const third = await applyDossierDocument(ports, { patientId: 'pa', attachmentId, expected: document.attachment.currentness!, ...live });
    assert.deepEqual(third.outcomes, []);
    assert.equal(third.partial, true);
    assert.equal(records.size, 1);
    await saveDossierReview(ports, { patientId: 'pa', attachmentId, expected: document.attachment.currentness!, ...live,
        change: record => ({ ...record, facts: record.facts.map(fact => fact.kind === 'observation' ? { ...fact, decision: 'rejected' } : fact) }) });
    assert.deepEqual(defined((await loadPatientDossier(ports, 'pa', live.signal))?.documents[0]).coverage, { complete: true, gaps: [] });
});

test('uncertain outcome is reread; a 409 on an id with different content is a conflict, never success', async () => {
    const { ports, records, knobs, attachmentId } = await storedDocument(labText(CF_A));
    const document = await acceptAll(ports, 'pa', attachmentId, record => ({ ...record,
        facts: record.facts.filter(fact => fact.kind === 'document_entry') }));
    knobs.commitThenThrowOnce = 'entries';
    const result = await applyDossierDocument(ports, { patientId: 'pa', attachmentId, expected: document.attachment.currentness!, ...live });
    assert.deepEqual(result.outcomes.map(row => [row.target, row.outcome]), [['entries', 'applied']]);
    assert.equal(records.size, 1);
    assert.equal(knobs.commitThenThrowOnce, undefined);

    // Conflitto: stesso id, contenuto diverso.
    const { files: f2, ports: p2, records: r2 } = setup([['D/R/b.pdf', labText(CF_A)]]);
    const [g2] = await buildDossierInventory(p2, f2, live);
    const [s2] = await acquireDossierGroup(p2, { group: g2, patientId: 'pa', confirmed: true, ...live });
    const id2 = (s2 as { attachmentId: string }).attachmentId;
    await acceptAll(p2, 'pa', id2, (record) => ({ ...record, facts: record.facts.filter((fact) => fact.kind === 'document_entry') }));
    const v2 = (await loadPatientDossier(p2, 'pa', live.signal))!.documents[0];
    // Assegna l'id senza scrivere: la scrittura delle voci viene rifiutata.
    const preset = randomUUID();
    await saveDossierReview(p2, { patientId: 'pa', attachmentId: id2, expected: v2.attachment.currentness!, ...live,
        change: (record) => ({ ...record, facts: record.facts.map((fact) => ({ ...fact, recordId: preset })) }) });
    r2.set(`entries:${preset}`, { id: preset, patientId: 'pa', metadata: { dossier: { factRef: 'other#x' } } });
    const v3 = (await loadPatientDossier(p2, 'pa', live.signal))!.documents[0];
    const conflict = await applyDossierDocument(p2, { patientId: 'pa', attachmentId: id2, expected: v3.attachment.currentness!, ...live });
    assert.equal(conflict.outcomes[0].outcome, 'conflict');
    assert.equal(conflict.partial, true);
    assert.equal((await loadPatientDossier(p2, 'pa', live.signal))!.documents[0].coverage.gaps.includes('apply_conflict'), true);
});

for (const [kind, field, detail] of [
    ['exemption', 'exemptions', 'Le esenzioni di questa scheda non sono leggibili con la chiave di questa sessione: nessuna modifica.'],
    ['diagnosis', 'diagnoses', 'Le diagnosi di questa scheda non sono leggibili con la chiave di questa sessione: nessuna modifica.'],
] as const) test(`a ${field} list this session cannot read is never rewritten, and the reason is said`, async () => {
    const text = kind === 'exemption' ? labText(CF_A) : letterText(CF_A);
    const { files, ports, patients } = setup([['D/R/a.pdf', text]]);
    const [group] = await buildDossierInventory(ports, files, kind === 'exemption' ? live : { ...live, prepared: preparedFor([{ text, cf: CF_A }]) });
    const [stored] = await acquireDossierGroup(ports, { group, patientId: 'pa', confirmed: true, ...live });
    const attachmentId = (stored as { attachmentId: string }).attachmentId;
    const document = await acceptAll(ports, 'pa', attachmentId, (record) => ({ ...record, facts: record.facts.filter((fact) => fact.kind === kind) }));
    const patient = patients.find((item) => item.id === 'pa')!;
    patient[field] = null;
    const version = patient.version;
    const result = await applyDossierDocument(ports, { patientId: 'pa', attachmentId, expected: document.attachment.currentness!, ...live });
    assert.ok(result.outcomes.length > 0);
    assert.deepEqual(result.outcomes.map((item) => [item.outcome, (item as { detail?: string }).detail]), result.outcomes.map(() => ['failed', detail]));
    assert.equal(patient.version, version);
    assert.equal(patient[field], null);
});

test('patient version conflict (409) is not success and is not retried blindly', async () => {
    const { files, ports } = setup([['D/R/a.pdf', labText(CF_A)]]);
    const [group] = await buildDossierInventory(ports, files, live);
    const [stored] = await acquireDossierGroup(ports, { group, patientId: 'pa', confirmed: true, ...live });
    const attachmentId = (stored as { attachmentId: string }).attachmentId;
    const document = await acceptAll(ports, 'pa', attachmentId, (record) => ({ ...record, facts: record.facts.filter((fact) => fact.kind === 'exemption') }));
    const original = ports.appendPatientCode;
    ports.appendPatientCode = async () => { throw new DossierVersionConflict(); };
    const result = await applyDossierDocument(ports, { patientId: 'pa', attachmentId, expected: document.attachment.currentness!, ...live });
    assert.deepEqual(result.outcomes.map((item) => item.outcome), ['conflict']);
    assert.deepEqual((await ports.getPatient('pa', live.signal))!.exemptions, []);
    ports.appendPatientCode = original;
    const fresh = (await loadPatientDossier(ports, 'pa', live.signal))!.documents[0];
    const retry = await applyDossierDocument(ports, { patientId: 'pa', attachmentId, expected: fresh.attachment.currentness!, ...live });
    assert.deepEqual(retry.outcomes.map((item) => item.outcome), ['applied']);
});

test('missing date and negation block application; historical therapy stays non-active; reported scale is not an administered scale', async () => {
    const text = 'Lettera sintetica\nNega diabete ICD-10 E11.9 diabete tipo 2\nGlucosio 110 mg/dL 70-99';
    const { files, ports, records, counts } = setup([['D/R/lettera.pdf', `%PDF-1.4 sintetico\n${text}`]]);
    const [group] = await buildDossierInventory(ports, files, live);
    assert.equal(group.sources[0].documentDate, null);
    const [stored] = await acquireDossierGroup(ports, { group, patientId: 'pa', confirmed: true, ...live });
    const attachmentId = (stored as { attachmentId: string }).attachmentId;
    const document = await acceptAll(ports, 'pa', attachmentId, (record) => ({ ...record, facts: [...record.facts,
        { factId: 'm-therapy-1', kind: 'therapy', origin: 'manual', evidence: null, negated: false, decision: 'accepted',
            values: { drugName: 'Metformina', dosage: '500 mg', status: 'completed', startDate: '2019-03-01', startDateSource: 'manual', endDate: '' } },
        { factId: 'm-scale-1', kind: 'reported_scale', origin: 'manual', evidence: null, negated: false, decision: 'accepted',
            values: { scaleName: 'Barthel', scaleTotal: '60', date: '2024-06-01', text: '' } }] }));
    const before = counts().clinicalCreates;
    const result = await applyDossierDocument(ports, { patientId: 'pa', attachmentId, expected: document.attachment.currentness!, ...live });
    assert.deepEqual(result.outcomes.map((item) => item.target).sort(), ['entries', 'therapies']);
    assert.equal(counts().clinicalCreates - before, 2);
    assert.deepEqual((await ports.getPatient('pa', live.signal))!.diagnoses, [], 'negated diagnosis never written');
    const therapy = [...records.entries()].find(([key]) => key.startsWith('therapies:'))![1];
    assert.equal(therapy.status, 'completed');
    const scale = [...records.entries()].find(([key]) => key.startsWith('entries:'))![1];
    assert.equal(scale.type, 'note');
    assert.match(String(scale.content), /non una somministrazione/u);
    const after = (await loadPatientDossier(ports, 'pa', live.signal))!.documents[0];
    assert.equal(after.coverage.complete, false, 'undated observation and negated diagnosis keep the document incomplete');
});

test('reimport checks the current original bytes even after an earlier verified receipt', async () => {
    const { files, ports, attachments } = setup([['D/R/a.pdf', labText(CF_A)]]);
    const [group] = await buildDossierInventory(ports, files, live);
    const [stored] = await acquireDossierGroup(ports, { group, patientId: 'pa', confirmed: true, ...live });
    const attachmentId = (stored as { attachmentId: string }).attachmentId;
    attachments.get(attachmentId)!.bytes = enc.encode('different original after a later edit');
    const [again] = await acquireDossierGroup(ports, { group, patientId: 'pa', confirmed: true, ...live });
    assert.equal(again.status, 'failed');
    assert.equal(again.status === 'failed' && again.reason, 'readback_mismatch');
});

test('context retiring during the lookup before create prevents the clinical write', async () => {
    const { files, ports, counts } = setup([['D/R/a.pdf', labText(CF_A)]]);
    const [group] = await buildDossierInventory(ports, files, live);
    const [stored] = await acquireDossierGroup(ports, { group, patientId: 'pa', confirmed: true, ...live });
    const attachmentId = (stored as { attachmentId: string }).attachmentId;
    const document = await acceptAll(ports, 'pa', attachmentId, (record) => ({ ...record,
        facts: record.facts.filter((fact) => fact.kind === 'document_entry') }));
    let current = true;
    const get = ports.getRecord;
    ports.getRecord = async (...args) => { const value = await get(...args); current = false; return value; };
    try {
        await applyDossierDocument(ports, { patientId: 'pa', attachmentId, expected: document.attachment.currentness!,
            signal: live.signal, isCurrent: () => current });
    } catch (error) { assert.ok(error instanceof DossierAbortedError); }
    assert.equal(counts().clinicalCreates, 0);
});

test('review rejected in another client during lookup does not get applied or logged as applied', async () => {
    const { files, ports, attachments, counts } = setup([['D/R/a.pdf', labText(CF_A)]]);
    const [group] = await buildDossierInventory(ports, files, live);
    const [stored] = await acquireDossierGroup(ports, { group, patientId: 'pa', confirmed: true, ...live });
    const attachmentId = (stored as { attachmentId: string }).attachmentId;
    const document = await acceptAll(ports, 'pa', attachmentId, (record) => ({ ...record,
        facts: record.facts.filter((fact) => fact.kind === 'document_entry') }));
    const get = ports.getRecord;
    let changed = false;
    ports.getRecord = async (...args) => {
        const value = await get(...args);
        if (!changed) {
            changed = true;
            const meta = attachments.get(attachmentId)!.meta;
            const snapshot = JSON.parse(meta.parseEvidenceArtifactSnapshot!);
            snapshot.dossier.facts[0].decision = 'rejected';
            meta.parseEvidenceArtifactSnapshot = JSON.stringify(snapshot);
            meta.currentness = { ...meta.currentness!, revision: meta.currentness!.revision + 1 };
        }
        return value;
    };
    await applyDossierDocument(ports, { patientId: 'pa', attachmentId, expected: document.attachment.currentness!, ...live });
    assert.equal(counts().clinicalCreates, 0);
    const final = (await loadPatientDossier(ports, 'pa', live.signal))!.documents[0];
    assert.equal(final.record.applied.some((entry) => entry.outcome === 'applied'), false);
});

for (const state of ['same', 'absent', 'different', 'other-person', 'same-newer']) {
    test('lo stato corrente non prova un invio senza ricevuta · ' + state, async () => {
        const { ports, attachments, attachmentId, records, counts } = await storedDocument(labText(CF_A));
        await acceptAll(ports, 'pa', attachmentId, record => ({ ...record,
            facts: record.facts.filter(fact => fact.kind === 'observation').map(fact => ({ ...fact,
                values: { ...fact.values, code: '2345-7', unitCode: 'mg/dL' } })) }));
        const meta = defined(attachments.get(attachmentId)).meta;
        const saved: { dossier: DossierRecord } = JSON.parse(meta.parseEvidenceArtifactSnapshot!);
        const fact = defined(saved.dossier.facts.find(row => row.kind === 'observation'));
        const recordId = ports.newId();
        fact.recordId = recordId;
        const claim = { factId: fact.factId, recordId, at: ports.now().toISOString(), factFingerprint: dossierFactFingerprint(fact) };
        saved.dossier.pendingWrites = [claim];
        meta.parseEvidenceArtifactSnapshot = JSON.stringify(saved);
        if (state !== 'absent') records.set(`observations:${recordId}`, { id: recordId, patientId: 'pa', codeSystem: 'LOINC',
            unitSystem: 'UCUM', ...fact.values, unitCode: state === 'same' ? 'mg/dL' : 'mmol/L', source: 'manual' });
        const run = () => applyDossierDocument(ports, { patientId: 'pa', attachmentId, expected: meta.currentness!, ...live });
        const row = records.get('observations:' + recordId);
        if (row && state === 'other-person') { row.patientId = 'pb'; row.unitCode = 'mg/dL'; }
        if (row && state === 'same-newer') { row.version = 97; row.unitCode = 'mg/dL'; }
        const original = structuredClone(records);
        const consulted: string[][] = [];
        const read = ports.getRecord;
        ports.getRecord = async (...args) => { consulted.push(args.slice(0, 3).map(String)); return read(...args); };
        const first = await run();
        const second = await run();
        const fresh = defined((await loadPatientDossier(ports, 'pa', live.signal))?.documents[0]);
        const ledger = fresh.record;
        assert.equal(counts().clinicalCreates, 0);
        assert.deepEqual(records, original);
        for (const result of [first, second]) {
            assert.deepEqual(result.outcomes.map(item => item.outcome), ['uncertain'], state);
            assert.equal(result.partial, true);
        }
        assert.deepEqual(consulted, Array(2).fill(['observations', recordId, 'pa']));
        assert.deepEqual(ledger.pendingWrites, [claim]);
        assert.deepEqual(ledger.applied.map(item => item.outcome), ['uncertain']);
    });
}

test('gli esami del documento già accettati restano in coda senza una nuova richiesta di scrittura', async () => {
    const { files, ports, records, counts } = setup([['Q/R/lab.pdf', labText(CF_A)]]);
    const [group] = await buildDossierInventory(ports, files, live);
    const [stored] = await acquireDossierGroup(ports, { group, patientId: 'pa', confirmed: true, ...live });
    const attachmentId = (stored as { attachmentId: string }).attachmentId;
    const document = await acceptAll(ports, 'pa', attachmentId, record => ({ ...record,
        facts: record.facts.filter(fact => fact.kind === 'observation').map(fact => ({ ...fact,
            values: { ...fact.values, code: '2345-7', unitCode: 'mg/dL' } })) }));
    assert.ok(document.record.facts.some(fact => fact.kind === 'observation' && fact.decision === 'accepted'));
    for (const verifiedOnly of [true, false]) {
        const outcome = await applyDossierDocument(ports, { patientId: 'pa', attachmentId, expected: document.attachment.currentness!, verifiedOnly, ...live });
        assert.deepEqual(outcome.outcomes, []);
        assert.equal(outcome.partial, true);
        assert.equal(records.size, 0);
        assert.equal(counts().clinicalCreates, 0);
        const fresh = defined((await loadPatientDossier(ports, 'pa', live.signal))?.documents[0]);
        assert.deepEqual(fresh.record, document.record);
        assert.deepEqual(fresh.attachment.currentness, document.attachment.currentness);
    }
});

// ---------------------------------------------------------------------------
// Ripresa WUL-804: riprova OCR, attestazione, autorizzazione per fatto e voce, rilettura completa
// ---------------------------------------------------------------------------

async function storedDocument(text: string, extraction?: (text: string) => DossierHostExtraction) {
    const fixture = setup([['D/R/a.pdf', text]], extraction);
    const [group] = await buildDossierInventory(fixture.ports, fixture.files, live);
    const [stored] = await acquireDossierGroup(fixture.ports, { group, patientId: 'pa', confirmed: true, ...live });
    return { ...fixture, attachmentId: (stored as { attachmentId: string }).attachmentId };
}

function markLegacyExtractionFailed(fixture: Awaited<ReturnType<typeof storedDocument>>,
    detail: 'resource_limit' | 'unavailable') {
    const { meta } = fixture.attachments.get(fixture.attachmentId)!;
    const snapshot = JSON.parse(meta.parseEvidenceArtifactSnapshot!);
    snapshot.dossier.extraction = { state: 'failed', detail };
    snapshot.dossier.extractionAttempts = [{ at: snapshot.dossier.identity.confirmedAt, outcome: 'failed', detail }];
    snapshot.dossier.facts = snapshot.dossier.facts.filter((fact: DossierRecord['facts'][number]) => fact.origin === 'manual');
    meta.parseEvidenceArtifactSnapshot = JSON.stringify(snapshot);
}

test('OCR retry from a legacy original keeps manual decisions and records the successful reading', async () => {
    const text = labText(CF_A);
    const fixture = await storedDocument(text);
    const { ports, attachmentId, counts } = fixture;
    let view = (await loadPatientDossier(ports, 'pa', live.signal))!.documents[0];
    await saveDossierReview(ports, { patientId: 'pa', attachmentId, expected: view.attachment.currentness!, ...live,
        change: (record) => ({ ...record, facts: [...record.facts, { factId: 'm-note', kind: 'care_context', origin: 'manual', evidence: null, negated: false,
            decision: 'accepted', values: { title: 'Contesto', date: '2025-01-10', text: 'Vive con la figlia (sintetico).' } }] }) });
    markLegacyExtractionFailed(fixture, 'resource_limit');
    view = (await loadPatientDossier(ports, 'pa', live.signal))!.documents[0];
    assert.ok(view.coverage.gaps.includes('extraction_failed'));
    ports.extract = async () => ({ status: 'failed', detail: 'resource_limit' });
    const before = counts();
    assert.equal(await retryDossierExtraction(ports, { patientId: 'pa', attachmentId, expected: view.attachment.currentness!, ...live }), 'failed');
    assert.deepEqual(counts(), before);
    ports.extract = async () => ({ status: 'extracted', markdown: text.replace('%PDF-1.4 sintetico\n', ''), ocr: { pageCount: 1, ocrPageCount: 1 } });
    assert.equal(await retryDossierExtraction(ports, { patientId: 'pa', attachmentId, expected: view.attachment.currentness!, ...live }), 'extracted');
    view = (await loadPatientDossier(ports, 'pa', live.signal))!.documents[0];
    assert.equal(view.record.extraction.state, 'extracted');
    assert.equal(view.textVerified, true);
    assert.equal(view.record.extraction.state === 'extracted' && view.record.extraction.engine, 'anydoc_ocr');
    assert.deepEqual(view.record.extractionAttempts!.map((attempt) => attempt.outcome), ['failed', 'extracted']);
    assert.equal(view.record.facts.find((fact) => fact.factId === 'm-note')!.decision, 'accepted');
    assert.ok(view.record.facts.some((fact) => fact.kind === 'observation' && fact.decision === 'pending'));
    assert.equal(view.record.residualReview.state, 'pending');
    assert.equal(await retryDossierExtraction(ports, { patientId: 'pa', attachmentId, expected: view.attachment.currentness!, ...live }), 'not_retryable');
});

test('a verified receipt is bound to the host source: another sourceRef is not preserved and blocks apply', async () => {
    const { ports, attachments, attachmentId, counts } = await storedDocument(labText(CF_A));
    const document = await acceptAll(ports, 'pa', attachmentId, (record) => ({ ...record, facts: record.facts.filter((fact) => fact.kind === 'document_entry') }));
    assert.equal(document.preservationCurrent, true);
    const meta = attachments.get(attachmentId)!.meta;
    meta.currentness = { ...meta.currentness!, sourceRef: 'e'.repeat(64) };
    const view = (await loadPatientDossier(ports, 'pa', live.signal))!.documents[0];
    assert.equal(view.preservationCurrent, false);
    assert.ok(view.coverage.gaps.includes('not_preserved'));
    const result = await applyDossierDocument(ports, { patientId: 'pa', attachmentId, expected: view.attachment.currentness!, ...live });
    assert.equal(result.stopped, 'identity');
    assert.equal(counts().clinicalCreates, 0);
});

test('a fact with a write in flight cannot be changed by another review; resume resolves it without a second record', async () => {
    const { ports, attachmentId, records } = await storedDocument(labText(CF_A));
    const document = await acceptAll(ports, 'pa', attachmentId, (record) => ({ ...record, facts: record.facts.filter((fact) => fact.kind === 'document_entry') }));
    const create = ports.createRecord;
    ports.createRecord = async (table, record) => { await create(table, record); throw new Error('connection lost after commit'); };
    const get = ports.getRecord;
    let lookups = 0;
    ports.getRecord = async (...args) => { lookups += 1; if (lookups === 2) throw new Error('reread unavailable'); return get(...args); };
    const first = await applyDossierDocument(ports, { patientId: 'pa', attachmentId, expected: document.attachment.currentness!, ...live });
    assert.deepEqual(first.outcomes.map((entry) => entry.outcome), ['uncertain']);
    ports.createRecord = create; ports.getRecord = get;
    let view = (await loadPatientDossier(ports, 'pa', live.signal))!.documents[0];
    assert.equal(view.record.pendingWrites!.length, 1, 'uncertain outcome keeps the authorization');
    assert.ok(view.coverage.gaps.includes('apply_uncertain'));
    await assert.rejects(saveDossierReview(ports, { patientId: 'pa', attachmentId, expected: view.attachment.currentness!, ...live,
        change: (record) => ({ ...record, facts: record.facts.map((fact) => fact.kind === 'document_entry' ? { ...fact, decision: 'rejected' } : fact) }) }), DossierWriteInFlight);
    const second = await applyDossierDocument(ports, { patientId: 'pa', attachmentId, expected: view.attachment.currentness!, ...live });
    assert.deepEqual(second.outcomes.map((entry) => entry.outcome), ['applied']);
    assert.equal([...records.keys()].filter((key) => key.startsWith('entries:')).length, 1);
    view = (await loadPatientDossier(ports, 'pa', live.signal))!.documents[0];
    assert.equal(view.record.pendingWrites!.length, 0);
});

test('service items are authorized one by one: a fact changed between prescription and item stops the next item', async () => {
    const text = '%PDF-1.4 sintetico\nRicetta sintetica\nData prescrizione: 01/02/2025\nPrestazioni richieste:\n- Ecografia addome\n- Visita chirurgica\n';
    const { ports, attachments, attachmentId, records } = await storedDocument(text);
    const document = await acceptAll(ports, 'pa', attachmentId, (record) => ({ ...record,
        facts: record.facts.filter((fact) => fact.kind === 'service_prescription').map((fact) => ({ ...fact, values: { ...fact.values, category: 'imaging' } })) }));
    const create = ports.createRecord;
    ports.createRecord = async (table, record) => {
        await create(table, record);
        if (table === 'service_prescriptions') {
            const meta = attachments.get(attachmentId)!.meta;
            const snapshot = JSON.parse(meta.parseEvidenceArtifactSnapshot!);
            const fact = snapshot.dossier.facts.find((item: { kind: string }) => item.kind === 'service_prescription');
            fact.values.items = 'Ecografia addome';
            meta.parseEvidenceArtifactSnapshot = JSON.stringify(snapshot);
            meta.currentness = { ...meta.currentness!, revision: meta.currentness!.revision + 1 };
        }
    };
    const result = await applyDossierDocument(ports, { patientId: 'pa', attachmentId, expected: document.attachment.currentness!, ...live });
    assert.equal([...records.keys()].filter((key) => key.startsWith('service_prescription_items:')).length, 0);
    assert.notEqual(result.outcomes[0]?.outcome, 'applied');
    assert.equal(result.partial, true);
});

test('readback compares every clinical field: therapy status, end date and diary content', async () => {
    for (const tamper of [
        (record: Record<string, unknown>) => { record.status = 'active'; },
        (record: Record<string, unknown>) => { record.endDate = '2024-01-01T00:00:00.000Z'; },
    ]) {
        const { ports, attachmentId, records } = await storedDocument(labText(CF_A));
        const document = await acceptAll(ports, 'pa', attachmentId, (record) => ({ ...record, facts: [{ factId: 'm-rx', kind: 'therapy', origin: 'manual', evidence: null,
            negated: false, decision: 'accepted', values: { drugName: 'Metformina', dosage: '500 mg', status: 'completed', startDate: '2019-03-01', startDateSource: 'manual', endDate: '' } }] }));
        const create = ports.createRecord;
        ports.createRecord = async (table, record) => { await create(table, record); tamper(records.get(`${table}:${record.id}`)!); };
        const result = await applyDossierDocument(ports, { patientId: 'pa', attachmentId, expected: document.attachment.currentness!, ...live });
        assert.deepEqual(result.outcomes.map((entry) => entry.outcome), ['conflict']);
    }
    const { ports, attachmentId, records } = await storedDocument(labText(CF_A));
    const document = await acceptAll(ports, 'pa', attachmentId, (record) => ({ ...record, facts: record.facts.filter((fact) => fact.kind === 'document_entry') }));
    const create = ports.createRecord;
    ports.createRecord = async (table, record) => { await create(table, record); records.get(`${table}:${record.id}`)!.content = 'testo diverso'; };
    const result = await applyDossierDocument(ports, { patientId: 'pa', attachmentId, expected: document.attachment.currentness!, ...live });
    assert.deepEqual(result.outcomes.map((entry) => entry.outcome), ['conflict']);
});

test('measured original ciphertext stays with its source; a reused original is reported as not measured', async () => {
    const { ports, attachmentId } = await storedDocument(labText(CF_A));
    const view = (await loadPatientDossier(ports, 'pa', live.signal))!.documents[0];
    assert.ok(view.record.storage && view.record.storage.originalCiphertextChars > 0);
    assert.equal(view.attachment.id, attachmentId);
    assert.ok((view.artifactCiphertextChars ?? 0) > 0);
    const text = labText(CF_A);
    const fixture = setup([['D/R/a.pdf', text]]);
    fixture.attachments.set('legacy', { bytes: enc.encode(text), meta: { id: 'legacy', patientId: 'pa', name: 'vecchio.pdf', size: enc.encode(text).byteLength, type: 'application/pdf',
        currentness: { sourceRef: 'd'.repeat(64), revision: 1, freshnessEpoch: 99 } } });
    const [group] = await buildDossierInventory(fixture.ports, fixture.files, live);
    await acquireDossierGroup(fixture.ports, { group, patientId: 'pa', confirmed: true, ...live });
    const reused = (await loadPatientDossier(fixture.ports, 'pa', live.signal))!.documents[0];
    assert.equal(reused.record.storage, undefined);
});


test('OCR revealing another patient on a legacy attachment blocks retry and apply without updating the record', async () => {
    const text = labText(CF_B);
    const fixture = await storedDocument(text, () => ({ status: 'extracted', markdown: labText(CF_A), ocr: null }));
    markLegacyExtractionFailed(fixture, 'unavailable');
    const { ports, attachmentId, counts } = fixture;
    const document = (await loadPatientDossier(ports, 'pa', live.signal))!.documents[0];
    ports.extract = async () => ({ status: 'extracted', markdown: text, ocr: null });
    const target = { patientId: 'pa', attachmentId, expected: document.attachment.currentness!, ...live };
    const before = counts();
    await assert.rejects(retryDossierExtraction(ports, target),
        error => error instanceof DossierAdmissionBlocked && error.admission.code === 'identity_conflict');
    assert.equal((await applyDossierDocument(ports, target)).stopped, 'identity');
    assert.deepEqual(counts(), before);
});

test('parent delta: unknown dispatch error with no record yet must keep an uncertain claim', async () => {
    const { files, ports } = setup([['D/R/a.pdf', labText(CF_A)]]);
    const [group] = await buildDossierInventory(ports, files, live);
    const [stored] = await acquireDossierGroup(ports, { group, patientId: 'pa', confirmed: true, ...live });
    const attachmentId = (stored as { attachmentId: string }).attachmentId;
    const document = await acceptAll(ports, 'pa', attachmentId, (record) => ({ ...record,
        facts: record.facts.filter((fact) => fact.kind === 'document_entry') }));
    ports.createRecord = async () => { throw new DossierWriteRejected(null); };
    const result = await applyDossierDocument(ports, { patientId: 'pa', attachmentId, expected: document.attachment.currentness!, ...live });
    assert.equal(result.outcomes[0].outcome, 'uncertain');
    const fresh = (await loadPatientDossier(ports, 'pa', live.signal))!.documents[0];
    assert.equal(fresh.record.pendingWrites!.length, 1);
});

for (const prefix of ['Lettera sintetica\nSig. Zsample Xset C.F.:', 'ASST sintetica - Medicina\nSig. Zsample Xset C.F.:',
    'Sig. Zsample Xset, inviato dal medico\nC.F.:', 'Assistito Medico\nC.F.:']) {
    test(`ambiguous identity (${prefix.replace(/\n/gu, ' / ')}): acquire and OCR retry cannot write on the wrong patient`, async () => {
        const text = `%PDF-1.4 sintetico\n${prefix} ${CF_B}\nEsenzione 031\nData referto: 01/02/2025`;
        const first = setup([['D/R/a.pdf', text]]);
        const [draft] = await buildDossierInventory(first.ports, first.files, live);
        await assert.rejects(acquireDossierGroup(first.ports, { group: draft, patientId: 'pa', confirmed: true, ...live }), DossierIdentityBlocked);
        assert.equal(first.attachments.size, 0);
        const fixture = await storedDocument(text, () => ({ status: 'extracted', markdown: labText(CF_A), ocr: null }));
        markLegacyExtractionFailed(fixture, 'unavailable');
        const { ports, attachmentId, counts } = fixture;
        const document = (await loadPatientDossier(ports, 'pa', live.signal))!.documents[0];
        ports.extract = async () => ({ status: 'extracted', markdown: text, ocr: null });
        const target = { patientId: 'pa', attachmentId, expected: document.attachment.currentness!, ...live };
        const before = counts();
        await assert.rejects(retryDossierExtraction(ports, target), DossierAdmissionBlocked);
        assert.equal((await applyDossierDocument(ports, target)).stopped, 'identity');
        assert.deepEqual(counts(), before);
    });
}

test('resume refuses the old multiline professional exemption before any clinical write', async () => {
    const { ports, attachments, attachmentId, counts } = await storedDocument(labText(CF_A));
    const document = await acceptAll(ports, 'pa', attachmentId, (record) => ({ ...record, facts: record.facts.filter((fact) => fact.kind === 'document_entry') }));
    const meta = attachments.get(attachmentId)!.meta;
    const snapshot = JSON.parse(meta.parseEvidenceArtifactSnapshot!);
    snapshot.dossier.identity.taxCodes = [{ value: CF_B, role: 'professional_cf', checksumValid: true, explicitProfessional: true }];
    snapshot.dossier.identity.status = 'no_document_cf';
    meta.parseEvidenceArtifactSnapshot = JSON.stringify(snapshot);
    const loaded = (await loadPatientDossier(ports, 'pa', live.signal))!.documents[0];
    assert.ok(loaded.coverage.gaps.includes('identity_conflict'));
    const result = await applyDossierDocument(ports, { patientId: 'pa', attachmentId, expected: document.attachment.currentness!, ...live });
    assert.equal(result.stopped, 'identity');
    assert.equal(counts().clinicalCreates, 0);
});

// ---------------------------------------------------------------------------
// Estrazione preparata (ADR 0176)
// ---------------------------------------------------------------------------

function letterText(cf: string, drug = 'Ramipril 5 mg 1 cp al mattino inizio 01/09/2026') {
    return `%PDF-1.4 sintetico\nLettera di dimissione\nPaziente: Xdemo Zcase codice fiscale ${cf}\nData: 20/10/2026\nDiagnosi: Ipertensione arteriosa essenziale\nTerapia: ${drug}\nIl paziente riferisce dispnea da sforzo da circa due mesi.`;
}

function preparedFor(entries: Array<{ text: string; cf: string; birthDate?: string; facts?: unknown[]; complete?: boolean }>): PreparedExtraction {
    const parsed = parsePreparedExtraction(JSON.stringify({ schema: DOSSIER_PREPARED_SCHEMA, preparedAt: '2026-11-03T09:00:00Z', preparedBy: 'test',
        sources: entries.map((entry) => ({ sha256: sha(enc.encode(entry.text)), fileName: 'x.pdf', documentDate: '2026-10-20',
            patient: { taxCode: entry.cf, lastName: 'Zcase', firstName: 'Xdemo', birthDate: entry.birthDate },
            summary: { title: 'Dimissione', text: 'Ricovero per ipertensione; dispnea da sforzo da due mesi.' },
            coverage: { pages: 1, unreadablePages: [], complete: entry.complete ?? true },
            facts: entry.facts ?? [
                { kind: 'diagnosis', values: { description: 'Ipertensione arteriosa essenziale' }, quote: 'Diagnosi: Ipertensione arteriosa essenziale' },
                { kind: 'therapy', values: { drugName: 'Ramipril', activePrinciple: 'ramipril', dosage: '5 mg 1 cp al mattino', status: 'active', startDate: '2026-09-01' }, quote: 'Ramipril 5 mg 1 cp al mattino' },
                { kind: 'therapy', values: { drugName: 'Metformina', dosage: '500 mg' }, quote: 'Metformina 500 mg due volte al giorno' },
            ] })) }));
    assert.ok(parsed.ok);
    return (parsed as { ok: true; value: PreparedExtraction }).value;
}

test('a mixed inbox folder groups by the prepared patient, and identity is still checked on the text', async () => {
    const a = letterText(CF_A); const b = letterText(CF_B, 'Bisoprololo 1,25 mg 1 cp');
    const { ports, files } = setup([['settimana/a.pdf', a], ['settimana/b.pdf', b]]);
    const plain = await buildDossierInventory(ports, files, live);
    assert.equal(plain.length, 1);
    assert.equal(evaluateDraftGroupIdentity(plain[0], patientsFixture(), null).status, 'mixed', 'senza estrazione la cartella mista è bloccata');
    const groups = await buildDossierInventory(ports, files, { ...live, prepared: preparedFor([{ text: a, cf: CF_A }, { text: b, cf: CF_B }]) });
    assert.deepEqual(groups.map((group) => group.key).sort(), [`cf:${CF_A}`, `cf:${CF_B}`]);
    for (const group of groups) {
        const identity = evaluateDraftGroupIdentity(group, patientsFixture(), null);
        assert.equal(identity.status, 'suggested');
        assert.deepEqual(identity.candidatePatientIds, [group.key.endsWith(CF_A) ? 'pa' : 'pb']);
    }
    // Un'estrazione che attribuisce il documento al paziente sbagliato non supera il CF letto da MediFlow.
    const wrong = await buildDossierInventory(ports, [files[0]], { ...live, prepared: preparedFor([{ text: a, cf: CF_B }]) });
    assert.equal(evaluateDraftGroupIdentity(wrong[0], patientsFixture(), 'pb').status, 'discordant');
});

function defined<T>(value: T | undefined): T {
    assert.ok(value !== undefined);
    return value;
}

async function inventoryOfNamesakes() {
    const a = '%PDF-1.4 sintetico\nPaziente: Xdemo Zcase\nData di nascita: 01/01/1980';
    const b = '%PDF-1.4 sintetico\nPaziente: Xdemo Zcase, nato il 10 dicembre 1985\nData referto: 01/01/1980';
    const fixture = setup([['lotto/a.pdf', a], ['lotto/b.pdf', b]]);
    const prepared = preparedFor([a, b].map(text => ({ text, cf: '', birthDate: '1980-01-01', facts: [] })));
    const groups = await buildDossierInventory(fixture.ports, fixture.files, { ...live, prepared });
    return { ...fixture, groups };
}

test('omonimi senza CF: la stessa nascita proposta non riunisce due nascite documentate diverse', async () => {
    const { groups, patients } = await inventoryOfNamesakes();
    assert.deepEqual(groups.map(group => [group.key, group.sources.map(source => source.fileName)]), [
        ['nome:zcase|xdemo|1980-01-01', ['a.pdf']], ['nome:zcase|xdemo|1985-12-10', ['b.pdf']],
    ]);
    const group = defined(groups[1]);
    const second = defined(group.sources[0]);
    assert.equal(second.prepared?.patient?.birthDate, '1980-01-01');
    assert.deepEqual(groups.map(group => group.sources[0]?.prepared?.groupLabel), ['Zcase Xdemo · 1980-01-01', 'Zcase Xdemo · 1985-12-10']);
    assert.equal(second.prepared?.patientLabel, 'Zcase Xdemo · 1980-01-01');
    const birth = groupIdentityProposals(group, second.key).find(proposal => proposal.field === 'birthDate');
    assert.equal(birth?.excerpt, 'nato il 10 dicembre 1985');
    const batch = dossierBatchProposals(groups, patients, {});
    assert.deepEqual(batch.map(row => row.identity.birthDate), ['1980-01-01', '1985-12-10']);
    assert.deepEqual(newPatientDossierStart(groups, patients), { kind: 'review', reason: 'several_groups' });
});

test('omonimi senza CF: una conferma del medico acquisisce soltanto il gruppo scelto', async () => {
    const { ports, patients, attachments, groups } = await inventoryOfNamesakes();
    for (const group of groups) {
        assert.equal(dossierGroupDestination(group, patients, undefined), '');
        assert.equal(evaluateDraftGroupIdentity(group, patients, null).status, 'no_document_cf');
    }
    const chosen = defined(groups[0]);
    await assert.rejects(acquireDossierGroup(ports, { group: chosen, patientId: 'pa', confirmed: false, ...live }), /non confermato/u);
    assert.equal(attachments.size, 0);
    await acquireDossierGroup(ports, { group: chosen, patientId: 'pa', confirmed: true, ...live });
    assert.deepEqual([...attachments.values()].map(({ meta }) => [meta.name, meta.patientId]), [['a.pdf', 'pa']]);
});

test('senza CF le nascite concordi raggruppano gli originali anche se il JSON non indica la data', async () => {
    const a = '%PDF-1.4 sintetico\nPaziente: Xdemo Zcase, nato il 1/1/1980';
    const b = '%PDF-1.4 sintetico\nPaziente: Xdemo Zcase\nData di nascita: 01.01.1980';
    const { ports, files } = setup([['lotto/uno/a.pdf', a], ['lotto/due/b.pdf', b]]);
    const prepared = preparedFor([{ text: a, cf: '', birthDate: '1980-01-01' }, { text: b, cf: demoIdentifier(8) }]);
    const groups = await buildDossierInventory(ports, files, { ...live, prepared });
    assert.deepEqual(groups.map(group => [group.key, group.sources.length]), [['nome:zcase|xdemo|1980-01-01', 2]]);
});

test('omonimi senza CF: se la nascita è solo proposta, ogni originale resta da confermare a parte', async () => {
    const a = '%PDF-1.4 sintetico\nPaziente: Xdemo Zcase\nData referto: 01/01/1980';
    const b = '%PDF-1.4 sintetico\nPaziente: Xdemo Zcase\nData visita: 01/01/1980';
    const { ports, files } = setup([['lotto/a.pdf', a], ['lotto/b.pdf', b]]);
    const prepared = preparedFor([a, b].map(text => ({ text, cf: '', birthDate: '1980-01-01', facts: [] })));
    const groups = await buildDossierInventory(ports, files, { ...live, prepared });
    assert.deepEqual(groups.map(group => group.sources.map(source => source.fileName)), [['a.pdf'], ['b.pdf']]);
    for (const group of groups) {
        const source = defined(group.sources[0]);
        assert.equal(source.prepared?.groupLabel, 'Zcase Xdemo');
        const birth = groupIdentityProposals(group, source.key).find(proposal => proposal.field === 'birthDate');
        assert.equal(birth?.excerpt, 'Dall’estrazione preparata: 1980-01-01');
    }
});

test('il CF scritto prevale sulla nascita proposta e il CF del solo JSON non conferma il paziente', async () => {
    const a = letterText(CF_A) + '\nData di nascita: 01/01/1980';
    const b = '%PDF-1.4 sintetico\nPaziente: Xdemo Zcase\nData di nascita: 01/01/1980';
    const { ports, files, patients } = setup([['lotto/a.pdf', a], ['lotto/b.pdf', b]]);
    const prepared = preparedFor([a, b].map(text => ({ text, cf: CF_A, birthDate: '1985-12-10', facts: [] })));
    const groups = await buildDossierInventory(ports, files, { ...live, prepared });
    const coded = defined(groups[0]);
    const named = defined(groups[1]);
    assert.equal(coded.key, `cf:${CF_A}`);
    assert.equal(dossierGroupDestination(coded, patients, undefined), 'pa');
    assert.equal(evaluateDraftGroupIdentity(coded, patients, 'pb').status, 'discordant');
    assert.equal(named.key, 'nome:zcase|xdemo|1980-01-01');
    assert.equal(named.sources[0]?.prepared?.groupLabel, 'Zcase Xdemo · 1980-01-01');
    assert.equal(dossierGroupDestination(named, patients, undefined), '');
    const batch = dossierBatchProposals([coded, named], [], {});
    const documented = defined(batch[0]);
    const proposed = defined(batch[1]);
    assert.deepEqual(documented.identity, { taxCode: CF_A, lastName: 'Zcase', firstName: 'Xdemo', birthDate: '1980-01-01' });
    assert.deepEqual(proposed.identity, documented.identity);
    assert.equal(sourceConfirmsBatchIdentity(documented.source, documented.identity), true);
    assert.equal(sourceConfirmsBatchIdentity(proposed.source, proposed.identity), false);
});

test('a prepared patient that the document does not name does not group the source', async () => {
    // Banco sintetico 6/11/2026, falsificazione 10: nome scambiato in un documento senza CF.
    const text = '%PDF-1.4 sintetico\nReferto\nPaziente: PersonaUno SinteticoUno\nData: 20/10/2026\nIl paziente assume Ramipril 5 mg 1 cp al mattino.';
    const { ports, files } = setup([['settimana/a.pdf', text]]);
    const extraction = (lastName: string, firstName: string) => {
        const parsed = parsePreparedExtraction(JSON.stringify({ schema: DOSSIER_PREPARED_SCHEMA, preparedAt: '2026-11-03T09:00:00Z', preparedBy: 'test',
            sources: [{ sha256: sha(enc.encode(text)), fileName: 'a.pdf', documentDate: '2026-10-20', patient: { lastName, firstName },
                coverage: { pages: 1, unreadablePages: [], complete: true },
                facts: [{ kind: 'therapy', values: { drugName: 'Ramipril', dosage: '5 mg 1 cp al mattino', status: 'active' }, quote: 'Il paziente assume Ramipril 5 mg 1 cp al mattino' }] }] }));
        assert.ok(parsed.ok);
        return (parsed as { ok: true; value: PreparedExtraction }).value;
    };
    const [swapped] = await buildDossierInventory(ports, files, { ...live, prepared: extraction('SinteticoDue', 'PersonaDue') });
    assert.equal(swapped.key.startsWith('nome:'), false, 'il nome proposto non è nel documento');
    assert.ok(swapped.sources[0].prepared?.notes.some((note) => note.includes('non è scritto nel documento')));
    const [named] = await buildDossierInventory(ports, files, { ...live, prepared: extraction('SinteticoUno', 'PersonaUno') });
    assert.equal(named.key, 'nome:sinteticouno|personauno|');
    assert.equal(named.sources[0].prepared?.notes.some((note) => note.includes('non è scritto nel documento')), false);
});

test('without a tax code, a patient named in the document blocks a link to a record with another name', async () => {
    // Banco sintetico 5/11/2026, falsificazione 10: il documento nomina PersonaUno, la scheda scelta è di PersonaDue.
    const text = '%PDF-1.4 sintetico\nReferto\nPaziente: PersonaUno SinteticoUno\nData: 20/10/2026\nIl paziente assume Ramipril 5 mg 1 cp al mattino.';
    const extractions = new Map<string, DossierHostExtraction>([[sha(enc.encode(text)), { status: 'extracted', markdown: text.replace('%PDF-1.4 sintetico\n', ''), ocr: null }]]);
    const patients: DossierPatient[] = [
        { id: 'p1', firstName: 'PersonaUno', lastName: 'SinteticoUno', taxCode: '', version: 1, diagnoses: [], exemptions: [] },
        { id: 'p2', firstName: 'PersonaDue', lastName: 'SinteticoDue', taxCode: '', version: 1, diagnoses: [], exemptions: [] },
    ];
    const { ports, attachments } = archive(patients, extractions);
    const [group] = await buildDossierInventory(ports, [file('settimana/a.pdf', text)], live);
    const wrong = evaluateDraftGroupIdentity(group, patients, 'p2');
    assert.equal(wrong.blocking, true, wrong.status);
    await assert.rejects(acquireDossierGroup(ports, { group, patientId: 'p2', confirmed: true, ...live }), DossierIdentityBlocked);
    assert.equal(attachments.size, 0);
    // La stessa persona scritta in altro ordine, maiuscole e accenti resta collegabile.
    const right = evaluateDraftGroupIdentity(group, patients, 'p1');
    assert.equal(right.blocking, false, right.status);
    const outcomes = await acquireDossierGroup(ports, { group, patientId: 'p1', confirmed: true, ...live });
    assert.deepEqual(outcomes.map((item) => item.status), ['stored']);
    // Un documento senza nome del paziente non blocca: resta la conferma di chi importa.
    const unnamed = text.replace('Paziente: PersonaUno SinteticoUno\n', '');
    const plain = archive(patients, new Map([[sha(enc.encode(unnamed)), { status: 'extracted', markdown: unnamed, ocr: null }]]));
    const [anonymous] = await buildDossierInventory(plain.ports, [file('settimana/b.pdf', unnamed)], live);
    assert.equal(evaluateDraftGroupIdentity(anonymous, patients, 'p2').blocking, false);
});

test('accept verified and apply writes only what the source supports, with active principle and summary', async () => {
    const text = letterText(CF_A);
    const imported = async () => {
        const fixture = setup([['settimana/a.pdf', text]]);
        const [group] = await buildDossierInventory(fixture.ports, fixture.files, { ...live, prepared: preparedFor([{ text, cf: CF_A }]) });
        assert.equal(group.sources[0].prepared?.facts, 4);
        assert.ok(group.sources[0].facts.some((fact) => fact.origin === 'parser:document'), 'le proposte del parser restano visibili');
        await acquireDossierGroup(fixture.ports, { group, patientId: 'pa', confirmed: true, ...live });
        return fixture;
    };
    const { ports, records } = await imported();
    const result = await acceptVerifiedAndApply(ports, { patientId: 'pa', includeSummaries: true, ...live });
    assert.equal(result.accepted, 3, 'diagnosi, terapia e sintesi');
    assert.ok(result.superseded >= 1, 'la voce col testo intero lascia il posto alla sintesi');
    assert.equal(result.residualAcknowledged, 1);
    const pending = (await loadPatientDossier(ports, 'pa', live.signal))!.documents[0].record.facts.filter((fact) => fact.decision === 'pending');
    assert.deepEqual(pending.map((fact) => fact.values.drugName), ['Metformina'], 'la terapia con citazione inventata resta al medico');
    const therapies = [...records.entries()].filter(([key]) => key.startsWith('therapies:')).map(([, value]) => value);
    assert.deepEqual(therapies, []);
    const entries = [...records.entries()].filter(([key]) => key.startsWith('entries:')).map(([, value]) => value);
    assert.equal(entries.length, 1);
    assert.match(String(entries[0].content), /dispnea da sforzo/u);
    assert.match(String(entries[0].content), /testo completo resta nell’allegato/u);
    const view = (await loadPatientDossier(ports, 'pa', live.signal))!;
    assert.deepEqual(view.documents[0].coverage.gaps, ['facts_pending', 'apply_pending']);
    assert.ok((await ports.getPatient('pa', live.signal))!.diagnoses!.some((item) => item.description === 'Ipertensione arteriosa essenziale'));
    const again = await acceptVerifiedAndApply(ports, { patientId: 'pa', includeSummaries: true, ...live });
    assert.equal(again.accepted, 0);
    assert.equal([...records.keys()].filter((key) => key.startsWith('therapies:')).length, 0);

    const cautious = await imported();
    const before = cautious.counts().artifactUpdates;
    const first = await acceptVerifiedAndApply(cautious.ports, { patientId: 'pa', ...live });
    assert.equal(first.accepted, 3, 'diagnosi, terapia e voce di diario col documento intero');
    assert.equal(first.residualAcknowledged, 0);
    const facts = (await loadPatientDossier(cautious.ports, 'pa', live.signal))!.documents[0].record.facts;
    assert.deepEqual(facts.filter((fact) => fact.decision === 'pending').map((fact) => fact.values.drugName ?? fact.values.preparedCheck), ['Metformina', 'summary'],
        'restano al medico la citazione non trovata e la sintesi');
    assert.equal(facts.find((fact) => fact.origin === 'parser:document')?.decision, 'accepted');
    assert.ok(facts.filter((fact) => fact.decision !== 'pending').every((fact) => fact.decidedBy === 'accept_verified'), 'ogni decisione porta il gesto unico');
    assert.ok(facts.filter((fact) => fact.decision === 'rejected').every((fact) => fact.note), 'ogni voce messa da parte ha il motivo');
    assert.equal(first.setAside + first.superseded, facts.filter((fact) => fact.decision === 'rejected').length);
    assert.ok(cautious.counts().artifactUpdates > before, 'le decisioni passano dal salvataggio ordinario della revisione');
    const cautiousEntries = [...cautious.records.entries()].filter(([key]) => key.startsWith('entries:')).map(([, value]) => value);
    assert.equal(cautiousEntries.length, 1, 'la voce col testo intero è nel diario');

    const summary = facts.find((fact) => fact.values.preparedCheck === 'summary')!;
    const document = (await loadPatientDossier(cautious.ports, 'pa', live.signal))!.documents[0];
    await saveDossierReview(cautious.ports, { patientId: 'pa', attachmentId: document.attachment.id, expected: document.attachment.currentness!, ...live,
        change: (record) => ({ ...record, facts: record.facts.map((fact) => fact.factId === summary.factId ? { ...fact, decision: 'accepted' } : fact) }) });
    const reviewed = await acceptVerifiedAndApply(cautious.ports, { patientId: 'pa', ...live });
    assert.equal(reviewed.residualAcknowledged, 0, '«Ho letto» resta un gesto del medico');
    assert.equal((await loadPatientDossier(cautious.ports, 'pa', live.signal))!.documents[0].record.residualReview.state, 'pending');
});

test('a result row that was not read is never acknowledged for the physician', async () => {
    const text = `${letterText(CF_A)}\nTroponina > 50 pg/mL\n`;
    const { ports, files } = setup([['settimana/a.pdf', text]]);
    const groups = await buildDossierInventory(ports, files, { ...live, prepared: preparedFor([{ text, cf: CF_A }]) });
    for (const group of groups) await acquireDossierGroup(ports, { group, patientId: 'pa', confirmed: true, ...live });
    const result = await acceptVerifiedAndApply(ports, { patientId: 'pa', includeSummaries: true, ...live });
    const { documents } = (await loadPatientDossier(ports, 'pa', live.signal))!;
    assert.deepEqual([result.accepted, result.residualAcknowledged], [3, 0]);
    assert.deepEqual(documents.map(({ record, coverage }) => [record.residualReview.state, coverage.gaps.includes('residual_pending')]), [['pending', true]]);
    assert.deepEqual(documents.flatMap(({ residual }) => residual).filter(({ unreadRow }) => unreadRow).map(({ excerpt }) => excerpt), ['Troponina > 50 pg/mL']);
});

test('rechecks prepared doses saved as verified before the upgrade', async () => {
    const body = 'In terapia Farmaco Sintetico 5 mg al mattino.';
    const text = `%PDF-1.4 sintetico\nCodice fiscale paziente: ${CF_A}\nData referto: 03/11/2026\n${body}`;
    for (const decision of ['pending', 'accepted'] as const) {
        const { ports, records, files } = setup([['lettera-sintetica.pdf', text]]);
        const dosage = decision === 'pending' ? '5 g al mattino' : '5 mg alla sera';
        const prepared = preparedFor([{ text, cf: CF_A, facts: [{
            kind: 'therapy', quote: body, values: { drugName: 'Farmaco Sintetico', dosage, status: 'active' },
        }] }]);
        const [group] = await buildDossierInventory(ports, files, { ...live, prepared });
        const source = group.sources[0];
        source.facts = source.facts.map(fact => fact.origin === 'prepared' && fact.kind === 'therapy'
            ? { ...fact, decision, ...(decision === 'accepted' ? { decidedBy: 'accept_verified' as const } : {}),
                values: { ...fact.values, preparedCheck: 'verified' } }
            : fact);
        const [stored] = await acquireDossierGroup(ports, { group, patientId: 'pa', confirmed: true, ...live });
        assert.equal(stored.status, 'stored');
        await acceptVerifiedAndApply(ports, { patientId: 'pa', ...live });
        const [document] = (await loadPatientDossier(ports, 'pa', live.signal))!.documents;
        const therapy = document.record.facts.find(fact => fact.origin === 'prepared' && fact.kind === 'therapy')!;
        assert.equal(therapy.decision, 'pending');
        assert.ok([...records.keys()].every(key => !key.startsWith('therapies:')));
        assert.equal(therapy.values.preparedCheck, 'value_missing');
        await saveDossierReview(ports, { patientId: 'pa', attachmentId: document.attachment.id, expected: document.attachment.currentness!, ...live,
            change: record => ({ ...record, facts: record.facts.map(fact => fact.factId === therapy.factId
                ? decideByPhysician({ ...fact, values: { ...fact.values, startDate: '2026-09-01', startDateSource: 'manual', dosage: '5 mg al mattino' } }, 'accepted') : fact) }) });
        const reviewed = (await loadPatientDossier(ports, 'pa', live.signal))!.documents[0];
        assert.ok(reviewed);
        await applyDossierDocument(ports, { patientId: 'pa', attachmentId: document.attachment.id, expected: reviewed.attachment.currentness!, ...live });
        const written = [...records].filter(([key]) => key.startsWith('therapies:')).map(([, value]) => value.dosage);
        assert.deepEqual(written, ['5 mg al mattino']);
    }
});

test('una terapia dettata resta verificata alla riapertura', async () => {
    for (const [quote, status] of [['Assume ramipril, 5 mg al mattino.', 'active'], ['Non prende più ramipril 5 mg.', 'suspended']] as const) {
        const text = `%PDF-1.4 sintetico\nCodice fiscale paziente: ${CF_A}\nData visita: 03/11/2026\n\n${quote}`;
        const { ports, files } = setup([['trascrizione-visita.pdf', text]]);
        const prepared = preparedFor([{ text, cf: CF_A, facts: [{ kind: 'therapy', quote, values: { drugName: 'ramipril', dosage: '5 mg', status } }] }]);
        prepared.sources[0]!.fileName = 'trascrizione-visita.pdf';
        const [group] = await buildDossierInventory(ports, files, { ...live, prepared });
        await acquireDossierGroup(ports, { group: group!, patientId: 'pa', confirmed: true, ...live });
        const [document] = (await loadPatientDossier(ports, 'pa', live.signal))!.documents;
        const therapy = document!.record.facts.find(fact => fact.origin === 'prepared' && fact.kind === 'therapy')!;
        assert.equal(therapy.values.preparedCheck, 'verified');
    }
});

test('applying a selected source leaves other pending documents of the same patient untouched', async () => {
    const first = letterText(CF_A);
    const earlier = `${letterText(CF_A, 'Bisoprololo 2,5 mg')}\nControllo precedente.`;
    const { ports, files } = setup([['settimana/a.pdf', first], ['settimana/b.pdf', earlier]]);
    const [group] = await buildDossierInventory(ports, files, { ...live, prepared: preparedFor([{ text: first, cf: CF_A }, { text: earlier, cf: CF_A }]) });
    await acquireDossierGroup(ports, { group, patientId: 'pa', confirmed: true, ...live });
    const before = (await loadPatientDossier(ports, 'pa', live.signal))!;
    const selected = before.documents.find(doc => doc.record.source.sha256 === sha(enc.encode(first)))!;
    const other = before.documents.find(doc => doc.attachment.id !== selected.attachment.id)!;
    const attachmentSources = new Map([[selected.attachment.id, selected.record.source.sha256]]);
    const result = await acceptVerifiedAndApply(ports, { patientId: 'pa', attachmentSources, ...live });
    assert.equal(result.documents, 1);
    assert.equal(result.applied.length, 1);
    const after = (await loadPatientDossier(ports, 'pa', live.signal))!;
    assert.deepEqual(after.documents.find(doc => doc.attachment.id === other.attachment.id)?.record, other.record);

    const wrongSource = new Map([[other.attachment.id, selected.record.source.sha256]]);
    const skipped = await acceptVerifiedAndApply(ports, { patientId: 'pa', attachmentSources: wrongSource, ...live });
    assert.equal(skipped.documents, 0);
    assert.deepEqual(skipped.applied, []);
});

test('WUL-927 a voce set aside by the gesture stays listed with its reason and the physician can recover it', async () => {
    const text = `${letterText(CF_A)}\nScala di Barthel 60/100.`;
    const { ports, files, records } = setup([['settimana/a.pdf', text]]);
    const [group] = await buildDossierInventory(ports, files, { ...live, prepared: preparedFor([{ text, cf: CF_A }]) });
    await acquireDossierGroup(ports, { group, patientId: 'pa', confirmed: true, ...live });
    const before = (await loadPatientDossier(ports, 'pa', live.signal))!.documents[0].record.facts;
    await acceptVerifiedAndApply(ports, { patientId: 'pa', ...live });
    const document = (await loadPatientDossier(ports, 'pa', live.signal))!.documents[0];
    assert.equal(document.record.facts.length, before.length, 'nessuna voce sparisce');
    const scale = document.record.facts.find((fact) => fact.origin === 'parser:scale')!;
    assert.deepEqual([scale.decision, scale.decidedBy, scale.note], ['rejected', 'accept_verified', 'Lettura automatica non verificata.']);
    assert.deepEqual(scale.values, before.find((fact) => fact.factId === scale.factId)!.values);
    assert.equal([...records.keys()].filter((key) => key.startsWith('entries:')).length, 1, 'solo la voce col testo intero');
    await saveDossierReview(ports, { patientId: 'pa', attachmentId: document.attachment.id, expected: document.attachment.currentness!, ...live,
        change: (record) => ({ ...record, facts: record.facts.map((fact) => fact.factId === scale.factId ? decideByPhysician(fact, 'accepted') : fact) }) });
    const reviewed = (await loadPatientDossier(ports, 'pa', live.signal))!.documents[0];
    const recovered = reviewed.record.facts.find((fact) => fact.factId === scale.factId)!;
    assert.deepEqual([recovered.decision, recovered.decidedBy, recovered.note], ['accepted', undefined, undefined], 'ora è una decisione del medico');
    const applied = await applyDossierDocument(ports, { patientId: 'pa', attachmentId: reviewed.attachment.id, expected: reviewed.attachment.currentness!, ...live });
    assert.equal(applied.outcomes.find((outcome) => outcome.factId === scale.factId)?.outcome, 'applied');
    assert.equal([...records.keys()].filter((key) => key.startsWith('entries:')).length, 2);
});

test('WUL-927 a failed write of the full-text entry is reported per voce, never as success', async () => {
    const text = letterText(CF_A);
    const { ports, files, knobs } = setup([['settimana/a.pdf', text]]);
    const [group] = await buildDossierInventory(ports, files, { ...live, prepared: preparedFor([{ text, cf: CF_A }]) });
    await acquireDossierGroup(ports, { group, patientId: 'pa', confirmed: true, ...live });
    knobs.rejectCreate = 'entries';
    const result = await acceptVerifiedAndApply(ports, { patientId: 'pa', ...live });
    assert.equal(result.applied.length, 1);
    assert.equal(result.applied[0].partial, true);
    const record = (await loadPatientDossier(ports, 'pa', live.signal))!.documents[0];
    const entry = record.record.facts.find((fact) => fact.origin === 'parser:document')!;
    assert.equal(entry.decision, 'accepted');
    assert.equal(result.applied[0].outcomes.find((outcome) => outcome.factId === entry.factId)?.outcome, 'failed');
    assert.ok(record.coverage.gaps.includes('apply_failed'));
    assert.ok(result.applied[0].outcomes.some((outcome) => outcome.outcome === 'applied'), 'le altre voci sono scritte e lo dicono');
});

test('WUL-924 a prescription reminder without the physician code in the Profile names the cause and stays blocked', async () => {
    const text = `%PDF-1.4 sintetico\nPromemoria ricetta\nPaziente: Xdemo Zcase CF ${CF_A}\nTimbro: Dott. Sintetico ${CF_B}`;
    const { ports, files } = setup([['promemoria.pdf', text]]);
    const [withoutProfile] = await buildDossierInventory(ports, files, live);
    assert.equal(withoutProfile.sources[0].admission?.code, 'physician_profile_required');
    const [blocked] = await acquireDossierGroup(ports, { group: withoutProfile, patientId: 'pa', confirmed: true, ...live });
    assert.ok(blocked.status === 'skipped' && blocked.admission?.code === 'physician_profile_required');
    Object.assign(ports, { physicianTaxCode: async () => CF_B });
    const [group] = await buildDossierInventory(ports, files, live);
    assert.equal(evaluateDraftGroupIdentity(group, patientsFixture(), 'pa').status, 'matched');
});

test('a document already in the dossier receives prepared proposals and section proposals are superseded', async () => {
    const text = letterText(CF_A);
    const { ports, files, records } = setup([['a.pdf', text]]);
    const [plain] = await buildDossierInventory(ports, files, live);
    await acquireDossierGroup(ports, { group: plain, patientId: 'pa', confirmed: true, ...live });
    const [withPrepared] = await buildDossierInventory(ports, files, { ...live, prepared: preparedFor([{ text, cf: CF_A, complete: false }]) });
    const outcomes: DossierAcquireOutcome[] = [];
    await acquireDossierGroup(ports, { group: withPrepared, patientId: 'pa', confirmed: true, ...live, onProgress: (outcome) => outcomes.push(outcome) });
    assert.equal(outcomes[0].status, 'reused');
    const view = (await loadPatientDossier(ports, 'pa', live.signal))!;
    const facts = view.documents[0].record.facts;
    assert.ok(facts.some((fact) => fact.origin === 'parser:section'));
    assert.equal(facts.filter((fact) => fact.origin === 'prepared').length, 4);
    const result = await acceptVerifiedAndApply(ports, { patientId: 'pa', includeSummaries: true, ...live });
    assert.ok(result.superseded >= 2);
    assert.equal(result.residualAcknowledged, 0, 'copertura dichiarata parziale: il residuo resta al medico');
    assert.equal([...records.keys()].filter((key) => key.startsWith('entries:')).length, 1, 'una sola voce di diario: la sintesi');
});

test('WUL-878 profile physician code is excluded without labels and cannot receive the dossier', async () => {
    const text = `%PDF-1.4 sintetico\nRicetta\nPaziente CF ${CF_A}\n${CF_B}`;
    const { ports, files } = setup([['ricetta.pdf', text]]);
    const [withoutProfile] = await buildDossierInventory(ports, files, live);
    assert.equal(withoutProfile.sources[0].status, 'blocked');
    Object.assign(ports, { physicianTaxCode: async () => CF_B });
    const [group] = await buildDossierInventory(ports, files, live);
    assert.equal(evaluateDraftGroupIdentity(group, patientsFixture(), 'pa').status, 'matched');
    assert.equal(evaluateDraftGroupIdentity(group, patientsFixture(), 'pb').blocking, true);
    assert.equal((await acquireDossierGroup(ports, { group, patientId: 'pa', confirmed: true, ...live }))[0].status, 'stored');
    const only = setup([['solo-medico.pdf', `%PDF-1.4 sintetico\nRicetta\n${CF_B}`]]);
    Object.assign(only.ports, { physicianTaxCode: async () => CF_B });
    const [physician] = await buildDossierInventory(only.ports, only.files, live);
    assert.deepEqual(evaluateDraftGroupIdentity(physician, patientsFixture(), null).candidatePatientIds, []);
    assert.equal(evaluateDraftGroupIdentity(physician, patientsFixture(), 'pb').blocking, true);
    const other = setup([['altro.pdf', expandDemoIdentifiers(`${text}\nCF_TEST_00000001`)]]);
    Object.assign(other.ports, { physicianTaxCode: async () => CF_B });
    const [mixed] = await buildDossierInventory(other.ports, other.files, live);
    assert.equal(mixed.sources[0].status, 'blocked');
});

test('l’applicazione conserva la sospensione dichiarata e ferma una riattivazione in revisione', async () => {
    const text = letterText(CF_A, 'Ramipril 5 mg 1 cp al mattino').replace('Terapia: Ramipril 5 mg 1 cp al mattino', [
        'Terapie sospese:', 'Ramipril 5 mg 1 cp al mattino', 'Atenololo 25 mg 1 cp al mattino',
        'Bisoprololo 5 mg 1 cp al mattino', 'Metoprololo 50 mg 1 cp al mattino', '',
    ].map(line => line.endsWith('al mattino') ? `${line} inizio 01/09/2026` : line).join('\n'));
    const facts = [
        ['Ramipril', '5 mg', 'suspended'], ['Atenololo', '25 mg', 'completed'],
        ['Bisoprololo', '5 mg', 'active'], ['Metoprololo', '50 mg', 'suspended'],
    ].map(([drugName, dosage, status]) => ({
        kind: 'therapy', quote: `${drugName} ${dosage} 1 cp al mattino`, values: { drugName, dosage: `${dosage} 1 cp al mattino`, status, startDate: '2026-09-01' },
    }));
    const { files, ports, records } = setup([['D/R/lettera.pdf', text]]);
    const [group] = await buildDossierInventory(ports, files, { ...live, prepared: preparedFor([{ text, cf: CF_A, facts }]) });
    const [stored] = await acquireDossierGroup(ports, { group, patientId: 'pa', confirmed: true, ...live });
    assert.equal(stored.status, 'stored');
    const attachmentId = (stored as { attachmentId: string }).attachmentId;
    const document = await acceptAll(ports, 'pa', attachmentId, record => ({
        ...record, facts: record.facts.filter(fact => fact.kind === 'therapy' && fact.origin === 'prepared').map(fact =>
            ({ ...fact, values: { ...fact.values, startDate: '2026-09-01', startDateSource: 'manual', ...(fact.values.drugName === 'Metoprololo' ? { status: 'active' } : {}) } })),
    }));
    const result = await applyDossierDocument(ports, { patientId: 'pa', attachmentId, expected: document.attachment.currentness!, ...live });
    assert.deepEqual(result.outcomes.map(item => [item.target, item.outcome]), [['therapies', 'applied'], ['therapies', 'applied']]);
    const therapies = [...records].filter(([key]) => key.startsWith('therapies:')).map(([, value]) => [value.drugName, value.status]);
    assert.deepEqual(therapies, [['Ramipril', 'suspended'], ['Atenololo', 'completed']]);
});

test('WUL-925: three RefertoSpecialistico PDFs with specialist CF in header, footer, and signature acquire cleanly on the patient', async () => {
    const CF_SPEC = demoIdentifier(18);
    const headerPdf = `%PDF-1.4 sintetico\nASST Sintetica - U.O. Cardiologia - Medico refertante: Dott. Xset Zsample - C.F.: ${CF_SPEC}\nAssistito: Xdemo Zcase\nCodice fiscale assistito: ${CF_A}\nData referto: 10/11/2026\nVisita cardiologica nei limiti.`;
    const footerPdf = `%PDF-1.4 sintetico\nRefertoSpecialistico\nAssistito: Xdemo Zcase\nC.F. assistito: ${CF_A}\nData referto: 12/11/2026\nEsame obiettivo regolare.\nIl medico\nDott. Xset Zsample\nC.F.: ${CF_SPEC}`;
    const signaturePdf = `%PDF-1.4 sintetico\nRefertoSpecialistico\nPaziente: Xdemo Zcase\nCodice fiscale paziente: ${CF_A}\nData referto: 14/11/2026\nReferto regolare.\nFirmato digitalmente da: ZSAMPLE XSET (CF: ${CF_SPEC})`;
    const { files, ports, attachments } = setup([
        ['Dossier/Zcase/referto-intestazione.pdf', headerPdf],
        ['Dossier/Zcase/referto-calce.pdf', footerPdf],
        ['Dossier/Zcase/referto-firma.pdf', signaturePdf],
    ]);
    const [group] = await buildDossierInventory(ports, files, live);
    const patients = await ports.listPatients(live.signal);
    const suggested = evaluateDraftGroupIdentity(group, patients, null);
    assert.equal(suggested.status, 'suggested');
    assert.deepEqual(suggested.candidatePatientIds, ['pa']);
    assert.equal(suggested.uncertainDocuments, undefined);
    const outcomes = await acquireDossierGroup(ports, { group, patientId: 'pa', confirmed: true, ...live });
    assert.deepEqual(outcomes.map((item) => item.status), ['stored', 'stored', 'stored']);
    assert.equal(attachments.size, 3);
});

test('WUL-925: one unresolved code blocks its source and leaves a coherent source available', async () => {
    const CF_SPEC = demoIdentifier(18);
    const CF_UNCERTAIN = demoIdentifier(36);
    const coherentPdf = `%PDF-1.4 sintetico\nRefertoSpecialistico\nAssistito: Xdemo Zcase\nCodice fiscale assistito: ${CF_A}\nData referto: 10/11/2026\nEsenzione 031\nFirmato digitalmente da: ZSAMPLE XSET (CF: ${CF_SPEC})`;
    const uncertainPdf = `%PDF-1.4 sintetico\nRefertoSpecialistico\nAssistito: Xdemo Zcase\nCodice fiscale assistito: ${CF_A}\nData referto: 11/11/2026\nEsenzione 048\n${CF_UNCERTAIN}`;
    const otherUnlabeledPdf = `%PDF-1.4 sintetico\nLettera senza intestazione\n${CF_B}\nData referto: 12/11/2026`;
    const { files, ports, attachments } = setup([
        ['Dossier/Zcase/coerente.pdf', coherentPdf],
        ['Dossier/Zcase/incerto.pdf', uncertainPdf],
        ['Dossier/Zcase/estraneo.pdf', otherUnlabeledPdf],
    ]);
    const [group] = await buildDossierInventory(ports, files, live);
    const patients = await ports.listPatients(live.signal);

    const identity = evaluateDraftGroupIdentity(group, patients, 'pa');
    assert.equal(identity.status, 'matched');
    assert.equal(identity.blocking, false);
    assert.deepEqual(identity.uncertainDocuments?.map((doc) => [doc.fileName, doc.codes]), [['estraneo.pdf', [CF_B]]]);
    const firstPass = await acquireDossierGroup(ports, { group, patientId: 'pa', confirmed: true, ...live });
    assert.deepEqual(firstPass.map((item) => [item.status, 'reason' in item ? item.reason : undefined]),
        [['stored', undefined], ['skipped', 'blocked'], ['skipped', 'identity_unconfirmed']]);
    assert.equal(attachments.size, 1);

    const uncertain = group.sources.find(source => source.fileName === 'incerto.pdf')!;
    const forced = { ...uncertain, admission: undefined, status: 'ready' as const, confirmedUncertainCodes: [CF_UNCERTAIN] };
    const [outcome] = await acquireDossierGroup(ports, { group: { ...group, sources: [forced] }, patientId: 'pa', confirmed: true, ...live });
    assert.ok(outcome.status === 'skipped' && outcome.admission?.status === 'blocked');
    assert.equal(attachments.size, 1);
    const [saved] = firstPass;
    assert.equal(saved.status, 'stored');
    if (saved.status !== 'stored') assert.fail();
    const [original] = (await loadPatientDossier(ports, 'pa', live.signal))!.documents;
    assert.equal(original.coverage.gaps.includes('identity_conflict'), false);
    const { meta } = attachments.get(saved.attachmentId)!;
    const tampered = JSON.parse(meta.parseEvidenceArtifactSnapshot!);
    tampered.dossier.identity.taxCodes.push({ value: CF_B, role: 'unknown_cf', checksumValid: true });
    meta.parseEvidenceArtifactSnapshot = JSON.stringify(tampered);
    const [reloaded] = (await loadPatientDossier(ports, 'pa', live.signal))!.documents;
    assert.ok(reloaded.coverage.gaps.includes('identity_conflict'));
});

function fseFolder(cf: string, entries: Array<[string, string]>) {
    const { files, ...rest } = setup(entries.map(([name, text]) => [`FSE_${cf}/${name}`, text]));
    return { ...rest, files: files.map((item) => ({ ...item, hints: { categoryLabel: 'Analisi di laboratorio', classification: 'lab_report' as const } })) };
}

test('WUL-949 la cartella del Fascicolo porta categoria e data del nome nei documenti da rivedere', async () => {
    const { files, ports } = fseFolder(CF_A, [['2025-01-10_LAB_Emocromo_Ente_0a1b2c3d.pdf', `%PDF-1.4 sintetico\nVisita sintetica\nPaziente: Xdemo Zcase codice fiscale ${CF_A}`]]);
    const [group] = await buildDossierInventory(ports, files, { ...live, declaredTaxCode: CF_A, skipImportedFor: 'pa' });
    const [source] = group.sources;
    assert.equal(group.declaredTaxCode, CF_A);
    assert.equal(source.categoryLabel, 'Analisi di laboratorio');
    assert.equal(source.classificationResult, 'lab_report');
    assert.deepEqual(source.documentDate, { value: '2025-01-10', source: 'file_name' });
});

test('WUL-949 la cartella di un codice fiscale diverso dalla scheda blocca il gruppo senza scritture', async () => {
    const { files, ports, attachments, counts } = fseFolder(CF_A, [['2025-01-10_LAB_Esami_Ente_0a1b2c3d.pdf', labText(CF_A)]]);
    const [group] = await buildDossierInventory(ports, files, { ...live, declaredTaxCode: CF_A });
    const patients = await ports.listPatients(live.signal);
    const identity = evaluateDraftGroupIdentity(group, patients, 'pb');
    assert.equal(identity.blocking, true);
    assert.equal(identity.status, 'discordant');
    await assert.rejects(acquireDossierGroup(ports, { group, patientId: 'pb', confirmed: true, ...live }), DossierIdentityBlocked);
    assert.equal(attachments.size, 0);
    assert.deepEqual(counts(), { artifactUpdates: 0, attachmentCreates: 0, clinicalCreates: 0 });
});

test('WUL-949 un documento con il codice fiscale di un altro paziente nella cartella del Fascicolo blocca anche senza scheda scelta', async () => {
    const { files, ports } = fseFolder(CF_A, [['2025-01-10_LAB_Esami_Ente_0a1b2c3d.pdf', labText(CF_B)]]);
    const [group] = await buildDossierInventory(ports, files, { ...live, declaredTaxCode: CF_A });
    const identity = evaluateDraftGroupIdentity(group, await ports.listPatients(live.signal), null);
    assert.equal(identity.blocking, true);
    assert.equal(dossierGroupDestination(group, await ports.listPatients(live.signal), undefined), '');
});

test('WUL-949 alla seconda importazione i documenti già nel dossier della scheda si saltano senza riscritture', async () => {
    const { files, ports, attachments, counts } = fseFolder(CF_A, [
        ['2025-01-10_LAB_Esami_Ente_0a1b2c3d.pdf', labText(CF_A)],
    ]);
    const [first] = await buildDossierInventory(ports, files, { ...live, declaredTaxCode: CF_A, skipImportedFor: 'pa' });
    assert.deepEqual(first.sources.map((item) => item.status), ['ready']);
    await acquireDossierGroup(ports, { group: first, patientId: 'pa', confirmed: true, ...live });
    const before = counts();
    const [second] = await buildDossierInventory(ports, files, { ...live, declaredTaxCode: CF_A, skipImportedFor: 'pa' });
    assert.deepEqual(second.sources.map((item) => item.status), ['already_imported']);
    assert.equal(second.sources[0].extraction.state, 'not_extracted');
    assert.deepEqual(second.sources[0].documentDate, { value: '2025-01-10', source: 'file_name' });
    const outcomes = await acquireDossierGroup(ports, { group: second, patientId: 'pa', confirmed: true, ...live });
    assert.deepEqual(outcomes, [{ key: 's1', status: 'skipped', reason: 'already_imported' }]);
    assert.equal(attachments.size, 1);
    assert.deepEqual(counts(), before);
    const [plain] = await buildDossierInventory(ports, files, live);
    assert.deepEqual(plain.sources.map((item) => item.status), ['ready']);
});

test('WUL-1061 scegliendo una scheda si riconoscono i documenti già presenti e si importano solo i nuovi', async () => {
    const { files, ports, attachments } = fseFolder(CF_A, [
        ['2025-01-10_LAB_Esami_Ente_0a1b2c3d.pdf', labText(CF_A)],
        ['2025-02-10_LAB_Esami_Ente_1a1b2c3d.pdf', labText(CF_A, 'Data prelievo: 10/02/2025')],
    ]);
    const first = await buildDossierInventory(ports, files.slice(0, 1), live);
    for (const group of first) await acquireDossierGroup(ports, { group, patientId: 'pa', confirmed: true, ...live });
    assert.equal((await dossierImportedShas(ports, 'pb', live.signal)).size, 0);
    const known = await dossierImportedShas(ports, 'pa', live.signal);
    assert.deepEqual([...known], first.flatMap((group) => group.sources.map((item) => item.sha256)));
    const groups = await buildDossierInventory(ports, files, live);
    const statuses = (list: typeof groups) => list.flatMap((group) => group.sources.map((item) => item.status));
    assert.deepEqual(statuses(groups), ['ready', 'ready']);
    const marked = groups.map((group) => markImportedSources(group, known));
    assert.deepEqual(statuses(marked), ['already_imported', 'ready']);
    assert.deepEqual(statuses(groups.map((group) => markImportedSources(group, undefined))), ['ready', 'ready']);
    const outcomes: DossierAcquireOutcome[] = [];
    for (const group of marked) outcomes.push(...await acquireDossierGroup(ports, { group, patientId: 'pa', confirmed: true, ...live }));
    assert.deepEqual(outcomes.map((item) => 'reason' in item ? item.reason : item.status), ['already_imported', 'stored']);
    assert.equal(attachments.size, 2);
});

test('WUL-949 si salta solo un originale con conservazione verificata e attuale; gli altri tornano alla rilettura', async () => {
    for (const damage of ['pending_readback', 'mismatch', 'original_changed'] as const) {
        const { files, ports, attachments } = fseFolder(CF_A, [['2025-01-10_LAB_Esami_Ente_0a1b2c3d.pdf', labText(CF_A)]]);
        const [first] = await buildDossierInventory(ports, files, { ...live, declaredTaxCode: CF_A, skipImportedFor: 'pa' });
        await acquireDossierGroup(ports, { group: first, patientId: 'pa', confirmed: true, ...live });
        const stored = [...attachments.values()][0];
        if (damage === 'original_changed') {
            stored.bytes = enc.encode(labText(CF_A, 'Data prelievo: 12/12/2025'));
            stored.meta.currentness = { ...stored.meta.currentness!, sourceRef: 'f'.repeat(64) };
        } else {
            const snapshot = JSON.parse(stored.meta.parseEvidenceArtifactSnapshot!);
            snapshot.dossier.preservation = { reusedExisting: false, state: damage };
            stored.meta.parseEvidenceArtifactSnapshot = JSON.stringify(snapshot);
        }
        const [again] = await buildDossierInventory(ports, files, { ...live, declaredTaxCode: CF_A, skipImportedFor: 'pa' });
        assert.deepEqual(again.sources.map((item) => item.status), ['ready'], damage);
        const [outcome] = await acquireDossierGroup(ports, { group: again, patientId: 'pa', confirmed: true, ...live });
        if (damage === 'original_changed') assert.deepEqual([outcome.status, 'reason' in outcome && outcome.reason], ['failed', 'readback_mismatch'], damage);
        else assert.deepEqual([outcome.status, 'verified' in outcome && outcome.verified], ['reused', true], damage);
    }
});

test('WUL-928: the operator path deposits evidence but leaves an ICD-11 proposal to individual review', async () => {
    const text = letterText(CF_A);
    const description = 'Ipertensione arteriosa essenziale';
    const { ports, files } = setup([['sintetico/lettera.pdf', text]]);
    ports.icd11Title = async (code) => code === 'BA00' ? 'Essential hypertension' : null;
    const prepared = preparedFor([{ text, cf: CF_A, facts: [
        { kind: 'diagnosis', values: { description, proposedCode: 'BA00', proposedSystem: 'ICD-11', codeStatus: 'proposto',
            code: 'BA00', system: 'ICD-11' }, quote: `Diagnosi: ${description}` },
    ] }]);
    const [group] = await buildDossierInventory(ports, files, { ...live, prepared });
    const [acquired] = await acquireDossierGroup(ports, { group, patientId: 'pa', confirmed: true, ...live });
    assert.equal(acquired.status, 'stored');
    await acceptVerifiedAndApply(ports, { patientId: 'pa', ...live, includeSummaries: false });
    const doc = (await loadPatientDossier(ports, 'pa', live.signal))!.documents[0];
    const proposal = doc.record.facts.find((fact) => fact.kind === 'diagnosis' && fact.origin === 'prepared')!;
    assert.equal(proposal.decision, 'pending');
    assert.equal(proposal.values.proposedCode, 'BA00');
    assert.equal(proposal.values.proposedTitle, 'Essential hypertension');
    assert.equal(proposal.values.code, undefined);
    assert.equal(proposal.evidence?.excerpt, `Diagnosi: ${description}`);
    assert.deepEqual((await ports.getPatient('pa', live.signal))!.diagnoses, []);
    const attachmentId = doc.attachment.id;
    await saveDossierReview(ports, { patientId: 'pa', attachmentId, expected: doc.attachment.currentness!, ...live,
        change: (record) => ({ ...record, facts: record.facts.map((fact) => fact.factId !== proposal.factId ? fact
            : decideByPhysician({ ...fact, values: { ...fact.values, code: 'BA00', system: 'ICD-11' } }, 'accepted')) }) });
    assert.deepEqual((await acceptVerifiedAndApply(ports, { patientId: 'pa', ...live, includeSummaries: false })).applied, []);
    const current = (await loadPatientDossier(ports, 'pa', live.signal))!.documents[0];
    const expected = current.attachment.currentness!;
    assert.equal((await applyDossierDocument(ports, { patientId: 'pb', attachmentId, expected, ...live })).stopped, 'stale');
    assert.deepEqual((await ports.getPatient('pa', live.signal))!.diagnoses, []);
    assert.deepEqual((await ports.getPatient('pb', live.signal))!.diagnoses, []);
    const applied = await applyDossierDocument(ports, { patientId: 'pa', attachmentId, expected, ...live });
    assert.deepEqual(applied.outcomes.map(({ factId, target, outcome }) => ({ factId, target, outcome })), [
        { factId: proposal.factId, target: 'patient_diagnoses', outcome: 'applied' },
    ]);
    assert.deepEqual((await ports.getPatient('pa', live.signal))!.diagnoses, [
        { attestation: { status: 'documented', evidence: { attachmentId, quote: `Diagnosi: ${description}` } },
            code: 'BA00', system: 'ICD-11', description, date: '2026-10-20T00:00:00.000Z' },
    ]);
});

for (const [quote, expected] of [
    ['Sospetta Ipertensione arteriosa essenziale', { status: 'to_verify' }],
    ['La paziente riferisce Ipertensione arteriosa essenziale', { status: 'reported', by: 'patient' }],
    ['Padre con Ipertensione arteriosa essenziale', null],
] as const) test('la provenienza segue il documento: ' + quote, async () => {
    const description = 'Ipertensione arteriosa essenziale';
    const text = letterText(CF_A).replace(`Diagnosi: ${description}`, quote);
    const { ports, files } = setup([['sintetico/lettera.pdf', text]]);
    const prepared = preparedFor([{ text, cf: CF_A, facts: [{ kind: 'diagnosis', values: { description }, quote }] }]);
    const [group] = await buildDossierInventory(ports, files, { ...live, prepared });
    assert.ok(group);
    await acquireDossierGroup(ports, { group, patientId: 'pa', confirmed: true, ...live });
    const read = async () => (await loadPatientDossier(ports, 'pa', live.signal))!.documents[0]!;
    const { attachment } = await read();
    await saveDossierReview(ports, { patientId: 'pa', attachmentId: attachment.id, expected: attachment.currentness!, ...live,
        change: record => ({ ...record, facts: record.facts.map(fact => fact.kind === 'diagnosis' ? decideByPhysician(fact, 'accepted') : fact) }) });
    await applyDossierDocument(ports, { patientId: 'pa', attachmentId: attachment.id, expected: (await read()).attachment.currentness!, ...live });
    const labels = (await ports.getPatient('pa', live.signal))!.diagnoses!.map(row => row.attestation);
    assert.deepEqual(labels, expected ? [{ ...expected, evidence: { attachmentId: attachment.id, quote } }] : []);
});

test('WUL-928: an unavailable catalog cannot commit a selected candidate and the same fact can be retried', async () => {
    const description = 'Ipertensione arteriosa essenziale';
    const quote = `Diagnosi: I10 ${description}`;
    const text = letterText(CF_A).replace(`Diagnosi: ${description}`, quote);
    const { ports, files } = setup([['sintetico/lettera.pdf', text]]);
    let available = false;
    ports.icd11Title = async () => {
        if (!available) throw new Error('Catalog unavailable');
        return 'Essential hypertension';
    };
    const prepared = preparedFor([{ text, cf: CF_A, facts: [
        { kind: 'diagnosis', values: { description, code: 'I10', system: 'ICD-10',
            proposedCode: 'BA00', proposedSystem: 'ICD-11', codeStatus: 'proposto' }, quote },
    ] }]);
    const [group] = await buildDossierInventory(ports, files, { ...live, prepared });
    const [acquired] = await acquireDossierGroup(ports, { group, patientId: 'pa', confirmed: true, ...live });
    assert.equal(acquired.status, 'stored');
    const read = async () => (await loadPatientDossier(ports, 'pa', live.signal))!.documents[0];
    const document = await read();
    const [proposal] = document.record.facts.filter(fact => fact.kind === 'diagnosis' && fact.origin === 'prepared');
    assert.equal(proposal.values.documentCode, 'I10');
    assert.equal(proposal.values.proposedCode, 'BA00');
    assert.equal(proposal.values.code, undefined);
    const attachmentId = document.attachment.id;
    await saveDossierReview(ports, { patientId: 'pa', attachmentId, expected: document.attachment.currentness!, ...live,
        change: (record) => ({ ...record, facts: record.facts.map(fact => fact.factId !== proposal.factId ? fact
            : decideByPhysician({ ...fact, values: { ...fact.values, code: 'BA00', system: 'ICD-11' } }, 'accepted')) }) });
    const apply = async () => applyDossierDocument(ports, { patientId: 'pa', attachmentId, expected: (await read()).attachment.currentness!, ...live });
    assert.deepEqual((await apply()).outcomes.map(item => item.outcome), ['failed']);
    assert.deepEqual((await ports.getPatient('pa', live.signal))!.diagnoses, []);
    available = true;
    assert.deepEqual((await apply()).outcomes.map(item => item.outcome), ['applied']);
    assert.deepEqual((await apply()).outcomes, []);
    assert.deepEqual((await ports.getPatient('pa', live.signal))!.diagnoses, [
        { attestation: { status: 'documented', evidence: { attachmentId, quote: quote } },
            code: 'BA00', system: 'ICD-11', description, date: '2026-10-20T00:00:00.000Z' },
    ]);
});

test('the Dossier inventories, preserves and rereads prescription occurrences', async () => {
    const { ports, counts } = archive(patientsFixture(), new Map());
    ports.extract = extractDossierSourceBytes;
    const medication = await syntheticPrescriptionPdf([prescriptionSheet('medication')]);
    const service = await syntheticPrescriptionPdf([prescriptionSheet('service')]);
    const [group] = await buildDossierInventory(ports, [file('a.pdf', medication), file('b.pdf', service)], live);
    assert.deepEqual(group.sources.map(({ prescription }) => prescription?.rows.map(({ role }) => role)), [
        ['prescribed_medication', 'prescribed_medication'], ['requested_service', 'requested_service'],
    ]);
    assert.ok(group.sources.every(source => source.facts.length === 0 && draftReport(source).request));
    const patients = await ports.listPatients(live.signal);
    assert.deepEqual(evaluateDraftGroupIdentity(group, patients, null).candidatePatientIds, ['pa']);
    await assert.rejects(acquireDossierGroup(ports, { group, patientId: 'pb', confirmed: true, ...live }), DossierIdentityBlocked);
    const stored = await acquireDossierGroup(ports, { group, patientId: 'pa', confirmed: true, ...live });
    assert.deepEqual(stored.map(({ status }) => status), ['stored', 'stored']);
    const view = await loadPatientDossier(ports, 'pa', live.signal);
    assert.equal(view?.documents.length, 2);
    assert.ok(view.documents.every(item => storedReport(item).request));
    assert.ok(view.documents.every(item => item.text && storedReport(item).text === item.text && storedReport({ ...item, textVerified: false }).text === null));
    for (const source of group.sources) {
        const document = view!.documents.find(({ record }) => record.source.sha256 === source.sha256);
        assert.ok(document);
        const reopened = readDossierRecordPrescription(document.record);
        assert.deepEqual(reopened, source.prescription);
    }
    assert.equal(counts().clinicalCreates, 0);
});

test('admission precedes normal and prepared import and refuses a forged ready state', async () => {
    const mixed = `${labText(CF_A)}\nPaziente: Xdemo Zcase codice fiscale ${CF_B}`;
    const draft = labText(CF_A).replace('Referto di laboratorio', 'Bozza referto di laboratorio');
    const external = draft.replace('Testo residuo sintetico.', 'Testo esterno sintetico.');
    const { ports, files, attachments } = setup([['interno.pdf', draft], ['esterno.pdf', external], ['insieme.pdf', mixed]]);
    const originalExtract = ports.extract;
    ports.extract = async (bytes, signal) => {
        const outcome = await originalExtract(bytes, signal);
        const digest = sha(bytes);
        return digest === sha(enc.encode(draft)) && outcome.status !== 'busy'
            ? { ...outcome, originEvidence: { sourceSha256: digest, origin: 'internal', lifecycle: 'draft' } } : outcome;
    };

    for (const prepared of [undefined, preparedFor([draft, external, mixed].map(text => ({ text, cf: CF_A })))]) {
        const groups = await buildDossierInventory(ports, files, { ...live, prepared });
        const sources = groups.flatMap(group => group.sources);
        const [excluded, admitted, blocked] = files.map(file => sources.find(source => source.file === file)!);
        assert.equal(excluded.admission?.code, 'internal_draft');
        assert.equal(admitted.status, 'ready');
        assert.ok(admitted.facts.length);
        assert.equal(blocked.admission?.code, 'separate_originals_required');
        assert.deepEqual(blocked.facts, []);
        assert.deepEqual(excluded.facts, []);

        const reopened = { key: '.', sources: [excluded, blocked].map(source => ({ ...source, status: 'ready' as const, admission: undefined })) };
        const results = await acquireDossierGroup(ports, { group: reopened, patientId: 'pa', confirmed: true, ...live });
        assert.deepEqual(results.map(item => item.status === 'skipped' && item.admission?.code), ['internal_draft', 'separate_originals_required']);
        assert.equal(attachments.size, 0);
        await assert.rejects(readAdmittedDossierDraft(ports, reopened.sources[1], live.signal), DossierAdmissionBlocked);
    }
});

test('legacy attachment rechecked on retry, review and application before any write', async () => {
    const text = labText(CF_A);
    const { ports, files, counts, attachments } = setup([['fonte.pdf', text]]);
    const [group] = await buildDossierInventory(ports, files, live);
    const [outcome] = await acquireDossierGroup(ports, { group, patientId: 'pa', confirmed: true, ...live });
    assert.equal(outcome.status, 'stored');
    if (outcome.status !== 'stored') assert.fail();
    const document = await acceptAll(ports, 'pa', outcome.attachmentId);
    const target = { patientId: 'pa', attachmentId: outcome.attachmentId, expected: document.attachment.currentness!, ...live };
    const storage = attachments.get(outcome.attachmentId)!;
    const before = counts();
    const good = storage.bytes;
    storage.bytes = enc.encode(labText(CF_B));
    const replaced = await applyDossierDocument(ports, target);
    assert.equal(replaced.admission?.code, 'source_changed');
    storage.bytes = good;

    ports.extract = async () => ({ status: 'extracted', markdown: `${text}\nPaziente: Xdemo Zcase codice fiscale ${CF_B}`, ocr: null });
    await assert.rejects(saveDossierReview(ports, { ...target, change: record => record }), DossierAdmissionBlocked);
    assert.equal((await applyDossierDocument(ports, target)).admission?.code, 'separate_originals_required');
    const legacy = JSON.parse(storage.meta.parseEvidenceArtifactSnapshot!);
    legacy.dossier.extraction = { state: 'failed', detail: 'unavailable' };
    storage.meta.parseEvidenceArtifactSnapshot = JSON.stringify(legacy);
    await assert.rejects(retryDossierExtraction(ports, target), DossierAdmissionBlocked);
    assert.deepEqual(counts(), before);
});

const morningDose = '5 mg 1 cp al mattino';
for (const [startDate, prefix, dosage, suffix, drugName = 'Ramipril'] of [
    ['2026-09-01', '', '5 mg al mattino', ', Bisoprololo 2 mg dal 01/09/2026'],
    ['2026-09-01', 'Ridotta dose di\n', '5 mg al mattino', ' inizio: 01/09/2026'],
    ['2026-09-01', 'Sospendere\n', '5 mg al mattino', ' iniziato il 01/09/2026'],
    ['2026-09-01', 'Sospendere\n', morningDose, ' iniziato il 01/09/2026'],
    ['2026-09-01', '', morningDose, ' iniziato il 01/09/2026', 'Ramipril Bisoprololo'],
    ['2026-09-01', '', morningDose, ' inizio: 01/09/2026'],
    ['', '', morningDose, ''],
    ['2026-10-20', '', morningDose, ''],
    ['2026-09-01', '', morningDose, ''],
    ['2026-09-01', 'Ridotta dose di ', morningDose, ' dal 01/09/2026'],
    ['2026-09-01', 'Ridotta dose di\n', morningDose, ' dal 01/09/2026'],
    ['2026-09-01', 'Bisoprololo sospeso dal 01/09/2026\nIn terapia ', morningDose, ''],
    ['2026-09-01', '', morningDose + ' e Bisoprololo 2 mg', ' iniziato il 01/09/2026'],
] as const) {
    test(`automatic import never writes a therapy start (${prefix}${drugName} ${dosage}${suffix}, ${startDate})`, async () => {
        const quote = `${drugName} ${dosage}`;
        const text = letterText(CF_A, prefix + quote + suffix);
        const { ports, records, files } = setup([['lettera.pdf', text]]);
        const prepared = preparedFor([{ text, cf: CF_A, facts: [{
            kind: 'therapy', quote, values: { drugName, dosage, status: 'active', startDate },
        }] }]);
        const [group] = await buildDossierInventory(ports, files, { ...live, prepared });
        assert.ok(group);
        const [stored] = await acquireDossierGroup(ports, { group, patientId: 'pa', confirmed: true, ...live });
        assert.ok(stored);
        assert.equal(stored.status, 'stored');
        await acceptVerifiedAndApply(ports, { patientId: 'pa', ...live });
        const [again] = await acquireDossierGroup(ports, { group, patientId: 'pa', confirmed: true, ...live });
        assert.ok(again);
        assert.equal(again.status, 'reused');
        await acceptVerifiedAndApply(ports, { patientId: 'pa', ...live });
        const [doc] = (await loadPatientDossier(ports, 'pa', live.signal))!.documents;
        assert.ok(doc);
        const therapy = doc.record.facts.find(fact => fact.origin === 'prepared' && fact.kind === 'therapy');
        assert.ok(therapy);
        assert.equal(doc.record.documentDate?.value, '2026-10-20');
        assert.deepEqual([...records].filter(([key]) => key.startsWith('therapies:')).map(([, value]) => value.startDate), []);
        assert.equal(therapy.values.startDate, '');
        assert.equal(therapy.values.proposedStartDate ?? '', startDate);
        assert.equal(doc.record.facts.filter(fact => fact.origin === 'prepared' && fact.kind === 'therapy').length, 1);
        const attachmentId = doc.attachment.id;
        const start = '2026-08-15';
        const confirm = (values: Record<string, string>) => saveDossierReview(ports, { patientId: 'pa', attachmentId, expected: doc.attachment.currentness!, ...live,
            change: record => ({ ...record, facts: record.facts.map(item => item.factId === therapy.factId
                ? decideByPhysician({ ...item, values: { ...item.values, ...values } }, 'accepted') : item) }) });
        const proposed = { startDate: '2026-09-01', confirmedStartDate: '2026-09-01' };
        await assert.rejects(confirm(proposed), /inizio/);
        await assert.rejects(confirm({ ...proposed, startDateSource: 'proposed' }), /inizio/);
        await assert.rejects(confirm({ startDate: '', startDateSource: 'manual' }), error =>
            error instanceof DossierReviewNotice && error.message === 'Inserisci a mano una data di inizio valida, entro oggi.');
        assert.equal([...records.keys()].filter(key => key.startsWith('therapies:')).length, 0);
        await assert.rejects(confirm({ startDate: '2026-02-30', startDateSource: 'manual' }), /inizio/);
        await assert.rejects(confirm({ confirmedWithoutStartOn: '2026-10-13' }), /inizio/);
        await confirm({ startDate: start, startDateSource: 'manual' });
        const reviewed = (await loadPatientDossier(ports, 'pa', live.signal))!.documents[0];
        assert.ok(reviewed);
        await applyDossierDocument(ports, { patientId: 'pa', attachmentId, expected: reviewed.attachment.currentness!, ...live });
        await acquireDossierGroup(ports, { group, patientId: 'pa', confirmed: true, ...live });
        await acceptVerifiedAndApply(ports, { patientId: 'pa', ...live });
        assert.deepEqual([...records].filter(([key]) => key.startsWith('therapies:')).map(([, item]) =>
            [item.drugName, item.dosage, item.startDate]), [[drugName, dosage, start + 'T00:00:00.000Z']]);
    });
}

for (const refusal of [new DossierWriteRejected(400), new TypeError('fetch failed')]) test(`la terapia non confermata lascia la revisione invariata (${refusal.name})`, async () => {
    const text = letterText(CF_A);
    const { ports, files, records, counts } = setup([['lettera.pdf', text]]);
    const [group] = await buildDossierInventory(ports, files, { ...live, prepared: preparedFor([{ text, cf: CF_A }]) });
    assert.ok(group);
    await acquireDossierGroup(ports, { group, patientId: 'pa', confirmed: true, ...live });
    const [doc] = (await loadPatientDossier(ports, 'pa', live.signal))!.documents;
    const therapy = doc?.record.facts.find(fact => fact.kind === 'therapy');
    assert.ok(doc && therapy);
    const before = counts().artifactUpdates;
    let isCurrent = true;
    const save = () => saveDossierReview(ports, { patientId: 'pa', attachmentId: doc.attachment.id, expected: doc.attachment.currentness!, signal: live.signal, isCurrent: () => isCurrent,
        change: record => ({ ...record, facts: record.facts.map(item => item.factId === therapy.factId
            ? decideByPhysician({ ...item, values: { ...item.values, startDate: '2026-08-15', startDateSource: 'manual' } }, 'accepted') : item) }) });
    ports.confirmTherapy = async () => { throw refusal; };
    await assert.rejects(save(), error => error instanceof DossierReviewNotice && error.message === 'Terapia non confermata: revisione non salvata.');
    ports.confirmTherapy = async () => { isCurrent = false; throw refusal; };
    await assert.rejects(save(), DossierAbortedError);
    ports.confirmTherapy = async () => { isCurrent = false; return randomUUID(); };
    isCurrent = true;
    await assert.rejects(save(), DossierAbortedError);
    assert.equal(counts().artifactUpdates, before);
    assert.equal([...records.keys()].filter(key => key.startsWith('therapies:')).length, 0);
});

test('an older automatic decision cannot apply its start date or replace an existing therapy', async () => {
    const text = letterText(CF_A);
    const { ports, files, records } = setup([['lettera.pdf', text]]);
    const existing = { id: 'prior', patientId: 'pa', drugName: 'Ramipril', dosage: morningDose, status: 'active', startDate: '2024-05-01' };
    records.set('therapies:prior', { ...existing });
    const [group] = await buildDossierInventory(ports, files, { ...live, prepared: preparedFor([{ text, cf: CF_A }]) });
    assert.ok(group);
    assert.ok(group.sources[0]);
    group.sources[0].facts = group.sources[0].facts.map(fact => fact.values.drugName === 'Ramipril' && fact.origin === 'prepared'
        ? { ...fact, decision: 'accepted', decidedBy: 'accept_verified', values: { ...fact.values, startDate: '2026-09-01' } } : fact);
    await acquireDossierGroup(ports, { group, patientId: 'pa', confirmed: true, ...live });
    const [doc] = (await loadPatientDossier(ports, 'pa', live.signal))!.documents;
    assert.ok(doc);
    const therapy = doc.record.facts.find(fact => fact.values.drugName === 'Ramipril' && fact.origin === 'prepared');
    assert.ok(therapy);
    assert.equal(therapy.values.startDate, '');
    assert.equal(therapy.values.proposedStartDate, '2026-09-01');
    await applyDossierDocument(ports, { patientId: 'pa', attachmentId: doc.attachment.id, expected: doc.attachment.currentness!, ...live });
    await acceptVerifiedAndApply(ports, { patientId: 'pa', ...live });
    assert.deepEqual([...records].filter(([key]) => key.startsWith('therapies:')), [['therapies:prior', existing]]);
});

for (const scenario of ['future', 'active', 'identical', 'suspended', 'legacy', 'preconfirmed', 'reimport', 'pending', 'drugName', 'activePrinciple', 'dosage'] as const) {
    test(`therapy start review: ${scenario}`, async () => {
        const text = letterText(CF_A);
        const { ports, files, records, attachments } = setup([['lettera.pdf', text]]);
        const prepared = preparedFor([{ text, cf: CF_A }]);
        const inventory = async () => (await buildDossierInventory(ports, files, { ...live, prepared }))[0]!;
        const group = await inventory();
        const target = group.sources[0]!.facts.find(item => item.origin === 'prepared' && item.values.drugName === 'Ramipril')!;
        if (scenario === 'preconfirmed') {
            target.decision = 'accepted';
            Object.assign(target.values, { startDate: '2026-09-01', confirmedStartDate: '2026-09-01', startDateSource: 'manual' });
        }
        if (scenario === 'legacy') {
            target.decision = 'accepted';
            target.values.startDate = '2026-09-01';
            delete target.values.proposedStartDate;
        }
        const acquire = (source: typeof group) => acquireDossierGroup(ports, { group: source, patientId: 'pa', confirmed: true, ...live });
        await acquire(group);
        const read = async () => (await loadPatientDossier(ports, 'pa', live.signal))!.documents[0]!;
        const args = async () => {
            const { attachment } = await read();
            return { patientId: 'pa', attachmentId: attachment.id, expected: attachment.currentness!, ...live };
        };
        const startDate = scenario === 'future' ? '2099-09-01' : scenario === 'active' ? '2026-09-01' : '2026-08-15';
        const save = () => args().then(input => saveDossierReview(ports, { ...input, change: record => ({ ...record,
            facts: record.facts.map(item => item.factId === target.factId ? decideByPhysician({ ...item, values: { ...item.values, startDate, confirmedStartDate: startDate, startDateSource: 'manual' } },
                scenario === 'pending' ? 'pending' : 'accepted') : item) }) }));
        if (scenario === 'future') await assert.rejects(save(), /inizio/);
        else if (scenario !== 'legacy' && scenario !== 'preconfirmed') await save();
        if (scenario === 'drugName' || scenario === 'activePrinciple' || scenario === 'dosage') {
            await saveDossierReview(ports, { ...await args(), change: record => ({ ...record,
                facts: record.facts.map(item => item.factId === target.factId
                    ? { ...item, values: { ...item.values, [scenario]: scenario === 'dosage' ? '10 mg la sera' : 'Bisoprololo' } } : item) }) });
            const edited = (await read()).record.facts.find(item => item.factId === target.factId)!;
            assert.deepEqual([edited.decision, edited.values.startDate, edited.values.confirmedStartDate, edited.values.startDateSource],
                ['pending', '', undefined, undefined]);
        }
        if (scenario === 'pending') {
            const snapshot = JSON.parse([...attachments.values()][0]!.meta.parseEvidenceArtifactSnapshot!);
            const stored = snapshot.dossier.facts.find((item: DossierFact) => item.factId === target.factId).values;
            assert.deepEqual([stored.startDate, stored.confirmedStartDate, stored.startDateSource], ['', undefined, undefined]);
            const { values } = (await read()).record.facts.find(item => item.factId === target.factId)!;
            await assert.rejects(saveDossierReview(ports, { ...await args(), change: record => ({ ...record,
                facts: record.facts.map(item => item.factId === target.factId ? decideByPhysician(item, 'accepted') : item) }) }), /inizio/);
            assert.deepEqual([values.startDate, values.proposedStartDate], ['', '2026-09-01']);
        }
        const prior = { id: 'prior', patientId: 'pa', drugName: scenario === 'active' ? 'Farmaco sintetico' : 'Ramipril', activePrinciple: ' RÁMIPRIL ', dosage: morningDose, status: scenario === 'suspended' ? 'suspended' : 'active', startDate: '2026-08-15' };
        const existing = scenario === 'active' || scenario === 'identical' || scenario === 'suspended';
        if (existing) records.set('therapies:prior', { ...prior });
        const result = await applyDossierDocument(ports, await args());
        const therapies = [...records].filter(([key]) => key.startsWith('therapies:')).map(([, value]) => value);
        if (scenario === 'reimport') {
            assert.equal(therapies.length, 1);
            delete prepared.sources[0]!.facts[1]!.values.startDate;
            prepared.sources[0]!.facts[1]!.quote = 'Terapia: Ramipril 5 mg 1 cp al mattino inizio 01/09/2026';
            await acquire(await inventory());
            const facts = (await read()).record.facts.filter(item => item.origin === 'prepared' && item.values.drugName === 'Ramipril');
            assert.deepEqual(facts.map(item => item.decision), ['accepted']);
        } else {
            assert.deepEqual(therapies, existing ? [prior] : []);
            if (scenario === 'preconfirmed') {
                const fact = (await read()).record.facts.find(item => item.factId === target.factId)!;
                assert.deepEqual([fact.decision, fact.values.startDateSource, fact.values.confirmedStartDate, fact.values.startDate], ['pending', undefined, undefined, '']);
            }
            if (scenario === 'identical') assert.equal(result.outcomes[0]?.outcome, 'already_present');
            if (scenario === 'active' || scenario === 'suspended') assert.equal(result.outcomes[0]?.outcome, 'conflict');
            if (scenario === 'legacy') assert.equal((await read()).record.facts.find(item => item.factId === target.factId)?.values.startDate, '');
        }
    });
}

for (const documented of [true, false]) {
    test(documented ? 'reimport retains a second passage with the same therapy' : 'review refuses an unsupported proposed start', async () => {
        const quote = 'Ramipril 5 mg al mattino';
        const passages = documented ? [quote + ' dal 01/09/2026', quote + ' dal 03/10/2026'] : [quote];
        const text = letterText(CF_A, passages.join('\n'));
        const { ports, files, records, attachments } = setup([['lettera.pdf', text]]);
        const inventory = async (count: number) => (await buildDossierInventory(ports, files, { ...live, prepared: preparedFor([{ text, cf: CF_A,
            facts: passages.slice(0, count).map((source, i) => ({ kind: 'therapy', quote: source,
                values: { drugName: 'Ramipril', dosage: '5 mg al mattino', status: 'active', startDate: i ? '2026-10-03' : '2026-09-01' } })) }]) }))[0]!;
        const acquire = async (count: number) => acquireDossierGroup(ports, { group: await inventory(count), patientId: 'pa', confirmed: true, ...live });
        const read = async () => (await loadPatientDossier(ports, 'pa', live.signal))!.documents[0]!;
        const therapy = (fact: DossierFact) => fact.kind === 'therapy' && fact.origin === 'prepared';
        await acquire(1);
        const { attachment } = await read();
        const args = { patientId: 'pa', attachmentId: attachment.id, expected: attachment.currentness!, ...live };
        const save = saveDossierReview(ports, { ...args, change: record => ({ ...record, facts: record.facts.map(item => therapy(item)
            ? decideByPhysician({ ...item, values: { ...item.values, startDate: '2026-09-01', startDateSource: documented ? 'manual' : 'proposed' } }, 'accepted') : item) }) });
        if (!documented) {
            await assert.rejects(save, /inizio/);
            assert.equal((await read()).record.facts.find(therapy)!.values.startDate, '');
            const meta = attachments.get(attachment.id)!.meta;
            const snapshot = JSON.parse(meta.parseEvidenceArtifactSnapshot!);
            const stored = snapshot.dossier.facts.find(therapy);
            stored.decision = 'accepted';
            Object.assign(stored.values, { startDateSource: 'proposed', startDate: '2026-09-01', confirmedStartDate: '2026-09-01' });
            for (const source of ['proposed', undefined, 'manual']) {
                stored.values.startDateSource = source;
                meta.parseEvidenceArtifactSnapshot = JSON.stringify(snapshot);
                assert.equal((await read()).record.facts.find(therapy)!.values.startDate, '');
                await applyDossierDocument(ports, args);
                assert.equal([...records.keys()].some(key => key.startsWith('therapies:')), false);
            }
            return;
        }
        await save;
        await applyDossierDocument(ports, { ...args, expected: (await read()).attachment.currentness! });
        assert.equal([...records.keys()].filter(key => key.startsWith('therapies:')).length, 1);
        await acquire(2);
        await acquire(2);
        assert.deepEqual((await read()).record.facts.filter(therapy).map(item => [item.values.proposedStartDate, item.values.startDate]),
            [['2026-09-01', '2026-09-01'], ['2026-10-03', '']]);
    });
}

for (const label of ['Ramipril compresse', 'RamipriI', 'Triatec']) {
    test(`reimporting only the dose after applying ${label} preserves the confirmed proposal`, async () => {
        const dose = '5 mg 1 cp al mattino dal 01/09/2026';
        const full = `${label} ${dose}`;
        const text = letterText(CF_A, full);
        const { ports, files, records } = setup([['lettera.pdf', text]]);
        const acquire = async (quote: string) => {
            const prepared = preparedFor([{ text, cf: CF_A, facts: [{ kind: 'therapy', quote,
                values: { drugName: 'Ramipril', dosage: morningDose, status: 'active', startDate: '2026-09-01' } }] }]);
            const [group] = await buildDossierInventory(ports, files, { ...live, prepared });
            assert.ok(group!.sources[0]!.facts.find(therapy)?.evidence);
            await acquireDossierGroup(ports, { group: group!, patientId: 'pa', confirmed: true, ...live });
        };
        const therapy = (fact: DossierFact) => fact.kind === 'therapy' && fact.origin === 'prepared';
        const read = async () => (await loadPatientDossier(ports, 'pa', live.signal))!.documents[0]!;
        await acquire(full);
        const { attachment } = await read();
        const args = { patientId: 'pa', attachmentId: attachment.id, expected: attachment.currentness!, ...live };
        await saveDossierReview(ports, { ...args, change: record => ({ ...record, facts: record.facts.map(item => therapy(item)
            ? decideByPhysician({ ...item, values: { ...item.values, startDate: '2026-09-01', startDateSource: 'manual' } }, 'accepted') : item) }) });
        await applyDossierDocument(ports, { ...args, expected: (await read()).attachment.currentness! });
        assert.equal([...records.keys()].filter(key => key.startsWith('therapies:')).length, 1);
        await acquire(dose);
        assert.deepEqual((await read()).record.facts.filter(therapy).map(item => item.values.startDate), ['2026-09-01']);
    });
}

test('a discarded principle cannot hide another drug on the same line', async () => {
    const names = ['Ramipril', 'Bisoprololo'];
    const quotes = ['Ramipril 5 mg al mattino', 'Bisoprololo 5 mg alla sera'];
    const text = letterText(CF_A, quotes.join(', '));
    const { ports, files } = setup([['lettera.pdf', text]]);
    const prepared = preparedFor([{ text, cf: CF_A, facts: quotes.map((quote, i) => ({ kind: 'therapy', quote,
        values: { drugName: names[i]!, activePrinciple: 'Ramipril', dosage: '5 mg', status: 'active' } })) }]);
    const [group] = await buildDossierInventory(ports, files, { ...live, prepared });
    await acquireDossierGroup(ports, { group: group!, patientId: 'pa', confirmed: true, ...live });
    const facts = (await loadPatientDossier(ports, 'pa', live.signal))!.documents[0]!.record.facts.filter(f => f.origin === 'prepared' && f.kind === 'therapy');
    assert.deepEqual(facts.map(f => f.values.drugName), names);
    assert.equal(facts[1]!.values.activePrinciple, undefined);
    delete prepared.sources[0]!.facts[1]!.values.activePrinciple;
    const [corrected] = await buildDossierInventory(ports, files, { ...live, prepared });
    assert.equal(corrected!.sources[0]!.facts.find(f => f.origin === 'prepared' && f.values.drugName === 'Bisoprololo')!.factId, facts[1]!.factId);
    assert.notEqual(facts[0]!.factId, facts[1]!.factId);
});

for (const separate of [false, true]) {
    test(`bulk review keeps distinct therapy passages in ${separate ? 'two documents' : 'one document'}`, async () => {
        const dates = ['2026-09-01', '2026-10-03'];
        const proposals = dates.map((startDate, i) => ({
            kind: 'therapy', quote: 'Ramipril 5 mg al mattino dal ' + (i ? '03/10/2026' : '01/09/2026'),
            values: { drugName: 'Ramipril', dosage: '5 mg al mattino', status: 'active', startDate },
        }));
        const sources = (separate ? proposals.map(item => [item]) : [proposals]).map(facts => ({
            text: letterText(CF_A, facts.map(item => item.quote).join('\n')), cf: CF_A, facts,
        }));
        const { ports, files, records } = setup(sources.map(({ text }, i) => [`lettera-${i}.pdf`, text]));
        const [group] = await buildDossierInventory(ports, files, { ...live, prepared: preparedFor(sources) });
        assert.ok(group);
        await acquireDossierGroup(ports, { group, patientId: 'pa', confirmed: true, ...live });
        await acceptVerifiedAndApply(ports, { patientId: 'pa', ...live });
        const view = await loadPatientDossier(ports, 'pa', live.signal);
        assert.ok(view);
        const therapies = view.documents.flatMap(doc => doc.record.facts.filter(item => item.kind === 'therapy' && item.origin === 'prepared'));
        assert.deepEqual(therapies.map(item => item.values.proposedStartDate).sort(), dates);
        assert.deepEqual(therapies.map(item => item.decision).sort(), ['accepted', 'accepted']);
        assert.ok(therapies.every(item => item.values.startDate === ''));
        assert.equal([...records.keys()].some(key => key.startsWith('therapies:')), false);
    });
}

async function preparedOrder(body: string, values: Record<string, string>, legacy: boolean, quote = body) {
    const text = `%PDF-1.4 sintetico\nCodice fiscale paziente: ${CF_A}\nData referto: 03/11/2026\n${body}`;
    const { ports, files, records, attachments, knobs, counts } = setup([['lettera-sintetica.pdf', text]]);
    const prepared = preparedFor([{ text, cf: CF_A, facts: [{ kind: 'service_prescription', quote, values }] }]);
    const [group] = await buildDossierInventory(ports, files, { ...live, prepared });
    const fact = group?.sources[0]?.facts.find(f => f.kind === 'service_prescription' && f.origin === 'prepared');
    assert.ok(group && fact);
    if (legacy) {
        fact.decision = 'accepted';
        fact.decidedBy = 'accept_verified';
        fact.negated = false;
        fact.values = { ...fact.values, ...values, preparedCheck: 'verified' };
    }
    const [stored] = await acquireDossierGroup(ports, { group, patientId: 'pa', confirmed: true, ...live });
    assert.equal(stored?.status, 'stored');
    const [item] = attachments.values();
    assert.ok(item);
    const params = () => ({ patientId: 'pa', attachmentId: item.meta.id, expected: item.meta.currentness!, ...live });
    const apply = (verifiedOnly = false) => applyDossierDocument(ports, { ...params(), verifiedOnly });
    const bulk = () => acceptVerifiedAndApply(ports, { patientId: 'pa', ...live });
    const view = async () => (await loadPatientDossier(ports, 'pa', live.signal))?.documents[0]?.record.facts.find(f => f.factId === fact.factId);
    const rows = () => [...records].filter(([key]) => key.startsWith('service_prescription')).map(([, row]) => row);
    return { ports, fact, params, apply, bulk, view, rows, knobs, counts, item };
}

const ecgOrder = { serviceName: 'ECG a riposo', category: 'procedure' };
const chestXray = 'Radiografia del torace';
const twoOrders = `Si richiede ECG a riposo.\nSi richiede ${chestXray}. Priorità U. Riferimento R777. Quesito: tosse persistente.`;
const renal = 'ecografia renale bilaterale', thyroid = 'ecografia tiroidea completa';
const datedOrders = `Si prescrive ${renal}\nSi prescrive ${thyroid} il 16/10/2026`;

for (const [label, body, values, quote] of [
    ['data vicina', datedOrders, { serviceName: renal, category: 'imaging', prescribedAt: '2026-10-16' }],
    ['priorità vicina', twoOrders, { ...ecgOrder, priority: 'U' }],
    ['richieste senza spazio', `Si richiede ECG a riposo;Si richiede ${chestXray}. Priorità U.`, { ...ecgOrder, priority: 'U' }],
    ['priorità alternativa', 'Si richiede ECG a riposo. Priorità U oppure B', { ...ecgOrder, priority: 'U' }, 'Si richiede ECG a riposo. Priorità U'],
    ['riferimento vicino', twoOrders.replace(' Priorità U.', ''), { ...ecgOrder, requestReference: 'R777' }],
    ['riferimento incompleto', 'Si richiede ECG a riposo. Riferimento R777X', { ...ecgOrder, requestReference: 'R777' }],
    ['voce di altra richiesta', `Si richiede ECG a riposo. Si prescrive ${chestXray}.`, { ...ecgOrder, items: chestXray }],
    ['categoria errata', 'Si prescrive ecografia addome completo', { serviceName: 'ecografia addome completo', category: 'lab' }],
    ['prestazione negata', 'Non si richiede ECG a riposo. Si richiede radiografia del torace.', ecgOrder],
    ['negazione prima della citazione', 'Non si richiede ECG a riposo.', ecgOrder, 'si richiede ECG a riposo'],
    ['seconda voce negata', `Si richiede ECG a riposo ma non ${chestXray}`, { ...ecgOrder, items: `ECG a riposo\n${chestXray}` }],
    ['voci alternative', `Si richiede ECG a riposo oppure ${chestXray}`, { ...ecgOrder, items: `ECG a riposo\n${chestXray}` }],
    ['voce senza categoria certa', 'Si richiedono ECG a riposo e prova aggiuntiva', { ...ecgOrder, items: 'ECG a riposo\nprova aggiuntiva' }],
    ['due categorie in una voce', `Si richiedono ECG a riposo e ${chestXray}`, { ...ecgOrder, items: `ECG a riposo e ${chestXray}` }],
    ['voce incerta con categoria generica', 'Si richiedono ECG a riposo e prova aggiuntiva', { ...ecgOrder, category: 'other', items: 'ECG a riposo\nprova aggiuntiva' }],
    ['nome ripetuto', 'Si richiede ECG a riposo. Si richiede ECG a riposo. Priorità U.', { ...ecgOrder, priority: 'U' }],
] as const) {
    test('WUL-1039: la prescrizione resta da verificare per ' + label, async () => {
        for (const mode of ['nuova', 'diretta', 'verificata', 'in blocco']) {
            const x = await preparedOrder(body, values, mode !== 'nuova', quote);
            if (mode === 'nuova') assert.equal(preparedFactEligible(x.fact, new Set()), false);
            if (mode === 'in blocco') assert.equal((await x.view())?.decision, 'pending');
            if (mode === 'nuova' || mode === 'in blocco') await x.bulk();
            else await x.apply(mode === 'verificata');
            assert.deepEqual(x.rows(), [], mode);
        }
    });
}

test('WUL-1039: restano valide le richieste di imaging anche senza contrasto', async () => {
    for (const serviceName of ['ecografia addome completo', 'TC encefalo senza contrasto']) {
        const x = await preparedOrder('Si prescrive ' + serviceName, { serviceName, category: 'imaging' }, true);
        assert.equal((await x.view())?.decision, 'accepted');
        await x.apply();
        assert.deepEqual(x.rows().map(row => row.category), ['imaging']);
    }
});

test('WUL-1039: la negazione della prima prestazione non blocca la seconda', async () => {
    const body = `Non si richiede ${chestXray}. Si richiede ECG a riposo. Priorità. U.`;
    for (const legacy of [false, true]) {
        const x = await preparedOrder(body, { ...ecgOrder, priority: 'U' }, legacy);
        if (legacy) await x.apply();
        else await x.bulk();
        assert.deepEqual(x.rows().map(row => [row.serviceName, row.priority]), [[ecgOrder.serviceName, 'U']]);
    }
});

test('WUL-1039: priorità, quesito e riferimento restano sulla prescrizione pertinente', async () => {
    const clinicalQuestion = 'tosse persistente';
    for (const legacy of [false, true]) {
        const first = await preparedOrder(twoOrders, { ...ecgOrder, clinicalQuestion }, legacy);
        if (legacy) await first.apply();
        else await first.bulk();
        assert.deepEqual(first.rows().map(row => [row.serviceName, row.priority, row.clinicalQuestion, row.requestReference]),
            legacy ? [] : [[ecgOrder.serviceName, undefined, null, null]]);
        const second = await preparedOrder(twoOrders, { serviceName: chestXray, category: 'imaging', priority: 'U', clinicalQuestion, requestReference: 'R777' }, legacy);
        if (legacy) {
            assert.equal((await second.view())?.decision, 'accepted');
            await second.apply();
        } else await second.bulk();
        assert.deepEqual(second.rows().map(row => [row.serviceName, row.category, row.priority, row.clinicalQuestion, row.requestReference]),
            [[chestXray, 'imaging', 'U', clinicalQuestion, 'R777']]);
    }
});

for (const [body, serviceName, own, other] of [
    [`Prescrizione 1: ${renal}. Quesito: colica renale. Prescrizione 2: ${thyroid}. Quesito: nodulo tiroideo palpabile`, renal, 'colica renale', 'nodulo tiroideo palpabile'],
    [`1) ${renal} - Quesito: colica renale 2) ${thyroid} - Quesito: nodulo tiroideo palpabile`, thyroid, 'nodulo tiroideo palpabile', 'colica renale'],
    ['Si prescrive ecografia addome completo. Quesito: colica renale.\nSi prescrive ecografia addome. Quesito: dolore addominale.', 'ecografia addome', 'dolore addominale', 'colica renale'],
] as const) {
    test('WUL-1039: quesito della richiesta esatta per ' + serviceName, async () => {
        for (const legacy of [false, true]) {
            for (const clinicalQuestion of [own, other]) {
                const x = await preparedOrder(body, { serviceName, category: 'imaging', clinicalQuestion }, legacy);
                if (legacy) await x.apply();
                else await x.bulk();
                assert.deepEqual(x.rows().map(row => row.clinicalQuestion), clinicalQuestion === own ? [own] : legacy ? [] : [null]);
            }
        }
    });
}

test('WUL-1039: data e voci miste rimangono distinte anche alla ripresa', async () => {
    const glucose = 'glicemia a digiuno';
    for (const legacy of [false, true]) {
        const dated = await preparedOrder(datedOrders, { serviceName: thyroid, category: 'imaging', prescribedAt: '2026-10-16' }, legacy);
        if (legacy) await dated.apply();
        else await dated.bulk();
        assert.deepEqual(dated.rows().map(row => String(row.prescribedAt).slice(0, 10)), ['2026-10-16']);
        const x = await preparedOrder(`Si richiedono ${renal} e ${glucose}`, { serviceName: renal, category: 'imaging', items: renal + '\n' + glucose }, legacy);
        if (legacy) await x.apply();
        else await x.bulk();
        assert.deepEqual(x.rows().map(row => row.category), ['imaging', 'imaging', 'lab']);
    }
});

test('WUL-1039: alla ripresa riconcilia solo la voce già scritta con la categoria del padre', async () => {
    for (const [changed, outcome] of [[{}, 'applied'], [{ category: 'visit' }, 'conflict'], [{ serviceName: 'altra voce' }, 'conflict'],
        [{ ordinal: 2 }, 'conflict'], [{ deletedAt: '2026-12-01' }, 'conflict']] as const) {
        const x = await preparedOrder(`Si richiedono ECG a riposo e ${chestXray}`, { ...ecgOrder, items: chestXray }, true);
        x.knobs.failArtifactUpdatesAfter = x.counts().artifactUpdates + 1;
        assert.equal((await x.apply()).partial, true);
        const [, child] = x.rows();
        assert.ok(child);
        Object.assign(child, { category: 'procedure' }, changed);
        delete x.knobs.failArtifactUpdatesAfter;
        assert.deepEqual((await x.apply()).outcomes.map(row => row.outcome), [outcome]);
        assert.equal(x.rows().length, 2);
    }
});

test('WUL-1039: alla ripresa di un ECG storico chiude la prenotazione già eseguita senza riscrivere le voci', async () => {
    const x = await preparedOrder('Si richiedono ECG a riposo ed ECG da sforzo', { ...ecgOrder, items: 'ECG a riposo\nECG da sforzo' }, true);
    x.knobs.failArtifactUpdatesAfter = x.counts().artifactUpdates + 1;
    assert.equal((await x.apply()).partial, true);
    delete x.knobs.failArtifactUpdatesAfter;
    const read = readDossierRecord(x.item.meta.parseEvidenceArtifactSnapshot);
    assert.ok(read.status === 'present');
    const fact = defined(read.record.facts.find(f => f.factId === x.fact.factId));
    fact.values.category = 'imaging';
    defined(read.record.pendingWrites?.[0]).factFingerprint = dossierFactFingerprint(fact);
    x.item.meta.parseEvidenceArtifactSnapshot = JSON.stringify({ ...JSON.parse(x.item.meta.parseEvidenceArtifactSnapshot ?? ''), dossier: read.record });
    for (const row of x.rows()) row.category = 'imaging';
    assert.deepEqual((await x.apply()).outcomes.map(row => row.outcome), ['applied']);
    assert.deepEqual((await x.apply()).outcomes, []);
    assert.equal(x.counts().clinicalCreates, 3);
});

test('WUL-1039: alla ripresa una voce ancora da scrivere richiede la propria categoria', async () => {
    const x = await preparedOrder(`Si richiedono ECG a riposo e ${chestXray}`, { ...ecgOrder, items: chestXray }, true);
    const create = x.ports.createRecord;
    x.ports.createRecord = async (table, row) => {
        if (table === 'service_prescription_items') throw new Error('network');
        await create(table, row);
    };
    assert.deepEqual((await x.apply()).outcomes.map(row => row.outcome), ['uncertain']);
    x.ports.createRecord = (table, row) => create(table, { ...row, category: ecgOrder.category });
    assert.deepEqual((await x.apply()).outcomes.map(row => row.outcome), ['conflict']);
});

test('WUL-1039: ogni voce conserva la propria categoria anche dopo la scelta individuale', async () => {
    for (const [name, category] of [[chestXray, 'imaging'], ['ECG da sforzo', 'procedure'], ['prova aggiuntiva', 'other']] as const) {
        for (const mode of category === 'other' ? ['individuale'] : ['nuova', 'ereditata', 'individuale']) {
            const x = await preparedOrder(`Si richiedono ECG a riposo e ${name}`, { ...ecgOrder, items: `ECG a riposo\n${name}` }, mode !== 'nuova');
            if (category === 'other') assert.equal((await x.view())?.decision, 'pending');
            if (mode === 'individuale') await saveDossierReview(x.ports, { ...x.params(), change: record => ({ ...record,
                facts: record.facts.map(f => f.factId === x.fact.factId ? decideByPhysician(f, 'accepted') : f) }) });
            if (mode === 'nuova') await x.bulk();
            else await x.apply();
            await x.apply();
            assert.deepEqual(x.rows().map(row => [row.serviceName, row.category, row.ordinal]),
                [[ecgOrder.serviceName, 'procedure', undefined], [ecgOrder.serviceName, 'procedure', 1], [name, category, 2]], mode);
        }
    }
});

async function diagnosisDocument(body: string, proposal?: Record<string, string>) {
    const text = `%PDF-1.4 sintetico\nCodice fiscale paziente: ${CF_A}\nData referto: 03/11/2026\n${body}`;
    const { ports, files, patients, attachments } = setup([['lettera-sintetica.pdf', text]]);
    const facts = proposal ? [{ kind: 'diagnosis', quote: body, values: proposal }] : [];
    const prepared = preparedFor([{ text, cf: CF_A, facts }]);
    const [group] = await buildDossierInventory(ports, files, { ...live, prepared });
    assert.ok(group);
    const [stored] = await acquireDossierGroup(ports, { group, patientId: 'pa', confirmed: true, ...live });
    assert.equal(stored?.status, 'stored');
    const [item] = attachments.values();
    const [patient] = patients;
    assert.ok(item && patient);
    const target = (record: DossierRecord) => {
        const fact = record.facts.find(f => f.kind === 'diagnosis' && f.origin === (proposal ? 'prepared' : 'parser:icd'));
        assert.ok(fact);
        return fact;
    };
    const view = async () => {
        const doc = (await loadPatientDossier(ports, 'pa', live.signal))?.documents[0];
        assert.ok(doc?.textVerified);
        return target(doc.record);
    };
    const params = () => {
        assert.ok(item.meta.currentness);
        return { ...live, patientId: 'pa', attachmentId: item.meta.id, expected: item.meta.currentness };
    };
    return { ports, patient, item, target, params, view, bulk: () => acceptVerifiedAndApply(ports, { ...live, patientId: 'pa' }),
        apply: (verifiedOnly = false) => applyDossierDocument(ports, { ...params(), verifiedOnly }) };
}

test('WUL-1039: il blocco e il rientro vincolano la diagnosi alla propria frase', async () => {
    const description = 'neuropatia sensitiva distale';
    const icd = 'ICD-10 G62.9 ' + description;
    const cases: [string, Record<string, string> | undefined, boolean][] = [
        ['Sospetta ' + icd, undefined, false],
        ['Sospetta:\n' + icd, undefined, false],
        ['Confermata ' + icd, undefined, true],
        [description + ' sx', { description: description + ' dx' }, false],
        [description + ' sx', { description: description + ' sx' }, true],
        [description + '. I10 ipertensione arteriosa', { description, code: 'I10' }, false],
        [description + '. Visita il 18/04/2022', { description, date: '2022-04-18' }, false],
        ['In data 18/04/2022 confermata ' + description, { description, date: '2022-04-18' }, true],
    ];
    for (const [body, proposal, valid] of cases) {
        for (const mode of ['nuovo', 'rientro', 'diretta', 'verificata']) {
            const x = await diagnosisDocument(body, proposal);
            if (mode !== 'nuovo') await saveDossierReview(x.ports, { ...x.params(), change(record) {
                const fact = x.target(record);
                fact.decision = 'accepted';
                fact.decidedBy = 'accept_verified';
                fact.values.certainty = '';
                if (proposal) fact.values.preparedCheck = 'verified';
                return record;
            } });
            if (mode === 'nuovo' || mode === 'rientro') await x.bulk();
            else await x.apply(mode === 'verificata');
            const label = `${mode} · ${body}`;
            const viewed = await x.view();
            assert.equal(viewed.decision, valid ? 'accepted' : 'pending', label);
            assert.equal(viewed.decidedBy, valid ? 'accept_verified' : undefined, label);
            assert.deepEqual(x.patient.diagnoses, valid ? [{
                attestation: { status: 'documented', evidence: { attachmentId: x.item.meta.id, quote: body } },
                code: proposal ? '' : 'G62.9', system: proposal ? '' : 'ICD-10',
                description: proposal?.description ?? description, date: (proposal?.date ?? '2026-11-03') + 'T00:00:00.000Z',
            }] : [], label);
            assert.deepEqual((await x.apply()).outcomes, [], label);
        }
    }
});

test('WUL-1039: la scelta individuale su una diagnosi ICD incerta resta tale anche dopo la scrittura', async () => {
    const x = await diagnosisDocument('Sospetta:\nICD-10 G62.9 neuropatia sensitiva distale');
    await x.bulk();
    assert.equal((await x.view()).decision, 'pending');
    assert.deepEqual(x.patient.diagnoses, []);
    await saveDossierReview(x.ports, { ...x.params(), change(record) {
        const target = x.target(record);
        return { ...record, facts: record.facts.map(fact => fact === target ? decideByPhysician(fact, 'accepted') : fact) };
    } });
    assert.deepEqual((await x.apply()).outcomes.map(entry => entry.outcome), ['applied']);
    await x.bulk();
    const written = await x.view();
    assert.equal(written.decision, 'accepted');
    assert.equal(written.decidedBy, undefined);
    assert.equal(x.patient.diagnoses?.length, 1);
    assert.deepEqual((await x.apply()).outcomes, []);
});

test('WUL-1039: il rientro su una diagnosi ICD dubbia conserva le ricevute e non ripete la scrittura', async () => {
    for (const written of [false, true]) {
        const x = await diagnosisDocument('Sospetta:\nICD-10 G62.9 neuropatia sensitiva distale');
        const snapshot = x.item.meta.parseEvidenceArtifactSnapshot;
        assert.ok(snapshot);
        const artifact: { dossier: DossierRecord } = JSON.parse(snapshot);
        const fact = x.target(artifact.dossier);
        fact.decision = 'accepted';
        fact.decidedBy = 'accept_verified';
        fact.values.certainty = '';
        const claim = { factId: fact.factId, recordId: null, at: x.ports.now().toISOString(), factFingerprint: dossierFactFingerprint(fact) };
        if (written) {
            artifact.dossier.applied.push({ ...claim, target: 'patient_diagnoses', outcome: 'applied' });
            x.patient.diagnoses = [{ code: 'G62.9', description: 'neuropatia sensitiva distale', system: 'ICD-10', date: '2026-11-03T00:00:00.000Z' }];
        } else artifact.dossier.pendingWrites = [claim];
        x.item.meta.parseEvidenceArtifactSnapshot = JSON.stringify(artifact);
        const before = structuredClone(x.patient);
        const result = await x.apply();
        assert.deepEqual(x.patient, before);
        assert.equal(result.partial, !written);
        assert.deepEqual(await x.view(), fact);
        const saved = readDossierRecord(x.item.meta.parseEvidenceArtifactSnapshot);
        assert.equal(saved.status, 'present');
        if (written) assert.deepEqual(saved.record.applied, artifact.dossier.applied);
        else {
            assert.deepEqual(saved.record.applied.map(entry => entry.outcome), ['uncertain']);
            assert.equal(saved.record.applied[0]?.reviewClaimAt, claim.at);
            assert.equal(saved.record.applied[0]?.factFingerprint, claim.factFingerprint);
        }
        assert.deepEqual(saved.record.pendingWrites, artifact.dossier.pendingWrites);
    }
});

test('WUL-1039: il dubbio e la negazione escludono una conferma precedente anche prima della rilettura', async () => {
    const description = 'neuropatia sensitiva distale';
    for (const [prefix, certainty, check, admitted] of [
        ['Resta il sospetto di', 'confermata', 'verified', false],
        ['Quadro compatibile con', 'probabile', 'verified', false],
        ['Si sospetta', 'confermata', '', false],
        ['Si esclude', 'confermata', 'verified', false],
        ['Si esclude', 'confermata', 'value_missing', false],
        ['Si esclude', 'confermata', 'summary', false],
        ['Diagnosi confermata di', 'confermata', 'verified', true],
    ] as const) {
        for (const mode of ['diretta', 'in blocco', 'rilettura']) {
            const x = await savedDiagnosis(prefix, description, certainty, check);
            if (mode === 'rilettura') {
                const doc = (await loadPatientDossier(x.ports, 'pa', live.signal))?.documents[0];
                const fact = doc?.record.facts.find(f => f.kind === 'diagnosis' && f.origin === 'prepared');
                assert.equal(fact?.decision, admitted ? 'accepted' : 'pending', prefix);
                assert.equal(fact?.decidedBy, admitted ? 'accept_verified' : undefined, prefix);
                continue;
            }
            if (mode === 'diretta') await x.apply();
            else await acceptVerifiedAndApply(x.ports, { patientId: 'pa', ...live });
            assert.equal(x.patient.diagnoses?.some(d => d.description === description), admitted, `${mode} · ${prefix} · ${check}`);
        }
    }
});

async function savedDiagnosis(prefix: string, description: string, certainty: string, check: string) {
    const text = `%PDF-1.4 sintetico\nCodice fiscale paziente: ${CF_A}\nData referto: 03/11/2026\n${prefix} ${description}`;
    const { ports, patients, files, attachments } = setup([['lettera-sintetica.pdf', text]]);
    const prepared = preparedFor([{ text, cf: CF_A, facts: [{ kind: 'diagnosis', quote: description, values: { description } }] }]);
    const [group] = await buildDossierInventory(ports, files, { ...live, prepared });
    const source = group?.sources[0];
    assert.ok(source && group);
    const target = source.facts.find(f => f.kind === 'diagnosis' && f.origin === 'prepared');
    assert.ok(target);
    target.decision = 'accepted';
    target.decidedBy = 'accept_verified';
    target.negated = false;
    target.values = { description, date: '2026-11-03', certainty, ...(check ? { preparedCheck: check } : {}) };
    const [stored] = await acquireDossierGroup(ports, { group, patientId: 'pa', confirmed: true, ...live });
    assert.equal(stored?.status, 'stored');
    const [item] = attachments.values();
    const [patient] = patients;
    assert.ok(item && patient);
    const apply = () => applyDossierDocument(ports, { patientId: 'pa', attachmentId: item.meta.id, expected: item.meta.currentness!, ...live });
    return { ports, patient, apply, item, factId: target.factId };
}

async function interruptedDiagnosis() {
    const description = 'neuropatia sensitiva distale';
    const x = await savedDiagnosis('Sospetta', description, 'confermata', 'verified');
    const snapshot: { dossier: DossierRecord } = JSON.parse(x.item.meta.parseEvidenceArtifactSnapshot!);
    const fact = snapshot.dossier.facts.find(item => item.factId === x.factId);
    assert.ok(fact);
    snapshot.dossier.pendingWrites = [{ factId: x.factId, recordId: null, at: x.ports.now().toISOString(),
        factFingerprint: dossierFactFingerprint(fact) }];
    x.item.meta.parseEvidenceArtifactSnapshot = JSON.stringify(snapshot);
    const record = (): DossierRecord => JSON.parse(x.item.meta.parseEvidenceArtifactSnapshot!).dossier;
    const review = (decision: DossierFact['decision'], edit = false) => saveDossierReview(x.ports, {
        patientId: 'pa', attachmentId: x.item.meta.id, expected: x.item.meta.currentness!, ...live, change: current => ({ ...current,
            facts: current.facts.map(f => f.factId === x.factId ? decideByPhysician(edit ? { ...f, negated: !f.negated } : f, decision) : f) }),
    });
    const present = [{ code: '', description, system: '', date: '2026-11-03T00:00:00.000Z' }];
    return { ...x, record, review, present };
}

test('WUL-1039: la rilettura concorrente registra una sola conferma per lo stesso invio', async () => {
    const x = await interruptedDiagnosis();
    x.patient.diagnoses = x.present;
    const write = x.ports.updateArtifact;
    const both = Promise.withResolvers<void>();
    let arrivals = 0;
    x.ports.updateArtifact = async (meta, snapshot) => {
        if (++arrivals === 2) both.resolve();
        await both.promise;
        return write(meta, snapshot);
    };
    const results = await Promise.all([x.apply(), x.apply()]);
    assert.ok(results.every(result => !result.partial));
    assert.equal(arrivals, 2);
    assert.deepEqual(x.record().applied.map(receipt => receipt.outcome), ['already_present']);
    assert.deepEqual(x.record().pendingWrites, []);
});

test('WUL-1039: un errore tardivo non sostituisce una conferma già letta', async () => {
    const x = await interruptedDiagnosis();
    x.patient.diagnoses = x.present;
    const read = x.ports.getPatient;
    const started = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    let calls = 0;
    x.ports.getPatient = async (...args) => {
        const patient = await read(...args);
        if (++calls !== 2) return patient;
        started.resolve();
        await resume.promise;
        return { ...patient!, diagnoses: null };
    };
    const delayed = x.apply();
    await started.promise;
    try { assert.equal((await x.apply()).outcomes[0]?.outcome, 'already_present'); }
    finally { resume.resolve(); }
    const late = await delayed;
    assert.equal(late.stopped, 'registry');
    assert.deepEqual(late.outcomes.map(entry => entry.outcome), ['uncertain']);
    assert.deepEqual(x.record().applied.map(entry => entry.outcome), ['already_present']);
    assert.deepEqual(x.record().pendingWrites, []);
});

test('WUL-1039: una prenotazione esclusa dal giro lascia l’esito parziale', async () => {
    const x = await interruptedDiagnosis();
    const snapshot = JSON.parse(x.item.meta.parseEvidenceArtifactSnapshot ?? '');
    snapshot.dossier.facts = snapshot.dossier.facts.map((f: DossierFact) => f.factId === x.factId ? { ...f, decision: 'rejected' } : f);
    x.item.meta.parseEvidenceArtifactSnapshot = JSON.stringify(snapshot);
    const result = await x.apply();
    assert.deepEqual(result.outcomes, []);
    assert.equal(result.partial, true);
    assert.equal(x.record().pendingWrites?.length, 1);
    assert.deepEqual(x.patient.diagnoses, []);
});

test('WUL-1039: un errore dopo l’invio con una diagnosi discordante resta un conflitto', async () => {
    const x = await diagnosisDocument('Confermata ICD-10 G62.9 neuropatia sensitiva distale');
    const append = x.ports.appendPatientCode;
    x.ports.appendPatientCode = async (id, version, code) => {
        await append(id, version, 'diagnosis' in code ? { diagnosis: { ...code.diagnosis, description: 'polineuropatia diabetica' } } : code);
        throw new Error('connection reset after commit');
    };
    await x.bulk();
    const applied: DossierRecord['applied'] = JSON.parse(x.item.meta.parseEvidenceArtifactSnapshot ?? '').dossier.applied;
    assert.deepEqual(applied.filter(entry => entry.target === 'patient_diagnoses').map(entry => entry.outcome), ['conflict']);
});

test('WUL-1039: se la scheda non è leggibile, una nuova scelta aspetta la verifica dell’invio', async () => {
    const x = await interruptedDiagnosis();
    x.patient.diagnoses = null;
    assert.ok((await x.apply()).partial);
    await assert.rejects(x.review('pending'), DossierWriteInFlight);
    assert.equal(x.record().pendingWrites?.length, 1);
    x.patient.diagnoses = x.present;
    const result = await x.apply();
    assert.deepEqual(result.outcomes.map(entry => entry.outcome), ['already_present']);
    assert.deepEqual(x.record().pendingWrites, []);
    assert.deepEqual(x.patient.diagnoses, x.present);
});

test('WUL-1039: dopo la verifica della scheda si riapre solo la scelta, senza cancellare la ricevuta o approvare la voce in blocco', async () => {
    const x = await interruptedDiagnosis();
    await assert.rejects(x.review('pending'), DossierWriteInFlight);
    assert.ok((await x.apply()).partial);
    assert.ok((await x.apply()).partial);
    const previous = x.record().applied;
    assert.deepEqual(previous.map(entry => entry.outcome), ['uncertain']);
    await assert.rejects(x.review('accepted'), DossierWriteInFlight);
    await assert.rejects(x.review('pending', true), DossierWriteInFlight);
    await x.review('pending');
    await acceptVerifiedAndApply(x.ports, { patientId: 'pa', ...live });
    const reopened = x.record();
    assert.deepEqual(reopened.applied.filter(entry => entry.factId === x.factId), previous);
    assert.ok(reopened.applied.some(entry => entry.target === 'entries' && entry.outcome === 'applied'));
    assert.deepEqual(reopened.pendingWrites, []);
    assert.equal(reopened.facts.find(f => f.factId === x.factId)?.decision, 'pending');
    assert.deepEqual(x.patient.diagnoses, []);
    await x.review('rejected');
    assert.equal(x.record().facts.find(f => f.factId === x.factId)?.decision, 'rejected');
});

test('WUL-1039: una modifica in memoria non può ritirare una scrittura prenotata', async () => {
    const x = await interruptedDiagnosis();
    const before = x.record();
    await assert.rejects(saveDossierReview(x.ports, { patientId: 'pa', attachmentId: x.item.meta.id,
        expected: x.item.meta.currentness!, ...live, change: record => {
            record.pendingWrites?.pop();
            return record;
        } }), /registro/u);
    assert.deepEqual(x.record(), before);
});

test('WUL-1039: il catalogo non basta se il codice di esenzione accettato non è nella riga', async () => {
    for (const edit of ['unchanged', 'other-code', 'other-line', 'missing-line']) {
        const { ports, patients, attachments, attachmentId } = await storedDocument(labText(CF_A));
        const { meta } = attachments.get(attachmentId)!;
        const snapshot: { dossier: DossierRecord } = JSON.parse(meta.parseEvidenceArtifactSnapshot!);
        const fact = snapshot.dossier.facts.find(f => f.origin === 'parser:exemption');
        assert.ok(fact?.evidence);
        fact.decision = 'accepted';
        fact.decidedBy = 'accept_verified';
        if (edit === 'other-code') fact.values.code = '048';
        if (edit === 'other-line') fact.evidence.start = 0;
        if (edit === 'missing-line') fact.evidence = null;
        meta.parseEvidenceArtifactSnapshot = JSON.stringify(snapshot);
        await applyDossierDocument(ports, { patientId: 'pa', attachmentId, expected: meta.currentness!, ...live });
        assert.deepEqual(patients[0]?.exemptions, edit === 'unchanged' ? ['031'] : [], edit);
    }
});

test('WUL-1039: una misura già accettata dal parser richiede ancora valore, unità e riga della fonte', async () => {
    for (const field of ['value', 'unitCode', 'evidence', 'intact']) {
        const { ports, attachments, attachmentId, records } = await storedDocument(labText(CF_A));
        const { meta } = attachments.get(attachmentId)!;
        const snapshot: { dossier: DossierRecord } = JSON.parse(meta.parseEvidenceArtifactSnapshot!);
        const fact = snapshot.dossier.facts.find(f => f.origin === 'parser:lab');
        assert.ok(fact);
        fact.decision = 'accepted';
        fact.decidedBy = 'accept_verified';
        if (field === 'evidence') fact.evidence = null;
        if (field === 'value') fact.values.value = '1100';
        if (field === 'unitCode') fact.values.unitCode = 'g/dL';
        meta.parseEvidenceArtifactSnapshot = JSON.stringify(snapshot);
        await applyDossierDocument(ports, { patientId: 'pa', attachmentId, expected: meta.currentness!, ...live });
        const { extraction, documentDate } = snapshot.dossier;
        assert.ok(extraction.state === 'extracted');
        const source = labText(CF_A).replace('%PDF-1.4 sintetico\n', '');
        const checked = dossierFieldRecheck(new Set(['031']))(fact, source, extraction.units, documentDate?.value);
        assert.equal(checked === fact, field === 'intact', field);
        assert.equal(records.size, 0, field);
    }
});

test('WUL-1039: una scrittura interrotta si rilegge senza inviare di nuovo una diagnosi dubbia', async () => {
    for (const present of [true, false]) {
        const x = await interruptedDiagnosis();
        if (present) x.patient.diagnoses = x.present;
        const before = structuredClone(x.patient);
        let writes = 0;
        x.ports.appendPatientCode = async () => { writes += 1; };
        const first = await x.apply();
        const second = await x.apply();
        assert.equal(writes, 0);
        assert.deepEqual(x.patient, before);
        const doc = (await loadPatientDossier(x.ports, 'pa', live.signal))?.documents[0];
        assert.ok(doc);
        if (present) {
            assert.deepEqual(first.outcomes.map(entry => entry.outcome), ['already_present']);
            assert.equal(doc.record.pendingWrites?.length, 0);
            assert.equal(second.outcomes.length, 0);
        } else {
            assert.ok(first.partial && second.partial);
            assert.ok(doc.coverage.gaps.includes('apply_uncertain'));
            assert.equal(doc.record.pendingWrites?.length, 1);
        }
    }
});

test('una ripresa senza autorizzazione conserva la prenotazione della scrittura incerta', async () => {
    const { ports, attachmentId, records } = await storedDocument(labText(CF_A));
    const document = await acceptAll(ports, 'pa', attachmentId, record => ({ ...record,
        facts: record.facts.filter(fact => fact.kind === 'document_entry') }));
    const target = { patientId: 'pa', attachmentId, ...live };
    ports.createRecord = async () => { throw new DossierWriteRejected(null); };
    const first = await applyDossierDocument(ports, { ...target, expected: document.attachment.currentness! });
    assert.equal(first.outcomes[0]?.outcome, 'uncertain');
    const read = async () => {
        const saved = (await loadPatientDossier(ports, 'pa', live.signal))?.documents[0];
        assert.ok(saved);
        return saved;
    };
    const before = await read();
    assert.equal(before.record.pendingWrites?.length, 1);
    const getPatient = ports.getPatient;
    const getRecord = ports.getRecord;
    ports.getRecord = async (...args) => {
        const record = await getRecord(...args);
        ports.getPatient = async () => undefined;
        return record;
    };
    const resumed = await applyDossierDocument(ports, { ...target, expected: before.attachment.currentness! });
    ports.getPatient = getPatient;
    assert.equal(resumed.stopped, 'stale');
    assert.deepEqual((await read()).record.pendingWrites, before.record.pendingWrites);
    assert.equal(records.size, 0);
});

test('la riapertura richiede la ricevuta incerta della stessa prenotazione e dello stesso fatto', async () => {
    const x = await interruptedDiagnosis();
    await x.apply();
    const record = x.record();
    const fact = record.facts.find(item => item.factId === x.factId);
    const [claim] = record.pendingWrites ?? [];
    const [receipt] = record.applied;
    assert.ok(fact && claim && receipt);
    assert.ok(canReopenDossierFact(record, fact));
    assert.equal(canReopenDossierFact({ ...record, applied: [{ ...receipt, outcome: 'failed' }] }, fact), false);
    assert.equal(canReopenDossierFact(record, { ...fact, negated: !fact.negated }), false);
    for (const change of [{ at: '2026-11-03T11:00:00.000Z' }, { recordId: randomUUID() }]) {
        const changed: DossierRecord = { ...record, pendingWrites: [{ ...claim, ...change }] };
        assert.equal(canReopenDossierFact(changed, fact), false);
        x.item.meta.parseEvidenceArtifactSnapshot = JSON.stringify({ ...JSON.parse(x.item.meta.parseEvidenceArtifactSnapshot!), dossier: changed });
        await assert.rejects(x.review('pending'), DossierWriteInFlight);
        assert.deepEqual(x.record().pendingWrites, changed.pendingWrites);
    }
});

test('un codice discordante prima o dopo la scrittura non conferma la diagnosi', async () => {
    for (const before of [true, false]) {
        const x = await diagnosisDocument('Confermata ICD-10 G62.9 neuropatia sensitiva distale');
        const snapshot: { dossier: DossierRecord } = JSON.parse(x.item.meta.parseEvidenceArtifactSnapshot!);
        const fact = x.target(snapshot.dossier);
        fact.decision = 'accepted';
        x.item.meta.parseEvidenceArtifactSnapshot = JSON.stringify(snapshot);
        const other = { code: 'G62.9', description: 'polineuropatia diabetica', system: 'ICD-10', date: '2026-11-03T00:00:00.000Z' };
        if (before) x.patient.diagnoses = [other];
        const append = x.ports.appendPatientCode;
        let writes = 0;
        x.ports.appendPatientCode = async (id, version) => {
            writes++;
            return append(id, version, { diagnosis: other });
        };
        const result = await x.apply();
        assert.deepEqual(result.outcomes.map(entry => entry.outcome), ['conflict']);
        assert.equal(writes, before ? 0 : 1);
    }
});

test('un conflitto in sola ispezione conserva la prenotazione incerta', async () => {
    const x = await interruptedDiagnosis();
    const snapshot: { dossier: DossierRecord } = JSON.parse(x.item.meta.parseEvidenceArtifactSnapshot!);
    const fact = snapshot.dossier.facts.find(item => item.factId === x.factId);
    const [claim] = snapshot.dossier.pendingWrites ?? [];
    assert.ok(fact && claim);
    fact.values.code = 'G62.9';
    fact.values.system = 'ICD-10';
    claim.factFingerprint = dossierFactFingerprint(fact);
    x.item.meta.parseEvidenceArtifactSnapshot = JSON.stringify(snapshot);
    x.patient.diagnoses = [{ code: 'G62.9', description: 'polineuropatia diabetica', system: 'ICD-10', date: '2026-11-03T00:00:00.000Z' }];
    const result = await x.apply();
    assert.deepEqual(result.outcomes.map(entry => entry.outcome), ['uncertain']);
    assert.deepEqual(x.record().pendingWrites, [claim]);
});

test('la sola ispezione non avvia una nuova autorizzazione di scrittura', async () => {
    const x = await interruptedDiagnosis();
    const read = x.ports.getPatient;
    let calls = 0;
    x.ports.getPatient = async (...args) => {
        calls++;
        return read(...args);
    };
    const result = await x.apply();
    assert.deepEqual(result.outcomes.map(entry => entry.outcome), ['uncertain']);
    assert.equal(calls, 2);
    assert.deepEqual(x.patient.diagnoses, []);
});

for (const persisted of [false, true]) {
    test('il rilascio del registro senza risposta non viene ripetuto, registrato ' + persisted, async () => {
        const { files, ports, counts } = setup([['D/R/a.pdf', labText(CF_A)]]);
        const [group] = await buildDossierInventory(ports, files, live);
        assert.ok(group);
        const [stored] = await acquireDossierGroup(ports, { group, patientId: 'pa', confirmed: true, ...live });
        assert.ok(stored && 'attachmentId' in stored && stored.attachmentId);
        const attachmentId = stored.attachmentId;
        const patientId = 'pa';
        const document = async () => (await loadPatientDossier(ports, patientId, live.signal))!.documents[0]!;
        await saveDossierReview(ports, { patientId, attachmentId, expected: (await document()).attachment.currentness!, ...live,
            change: record => ({ ...record, facts: record.facts.map(fact => fact.kind === 'document_entry' ? decideByPhysician(fact, 'accepted') : fact) }) });
        const base = (await document()).attachment.currentness!;
        const update = ports.updateArtifact;
        const writes: number[] = [];
        ports.updateArtifact = async (meta, snapshot) => {
            writes.push(meta.currentness!.revision);
            if (writes.length !== 2 || persisted) await update(meta, snapshot);
            if (writes.length === 2) throw new TypeError('fetch failed');
        };
        const result = await applyDossierDocument(ports, { patientId, attachmentId, expected: base, ...live });
        const current = await document();
        assert.equal(counts().clinicalCreates, 1);
        assert.deepEqual(writes, [base.revision, base.revision + 1], 'non inviare un’altra scrittura per ricavare una conferma');
        assert.equal(current.attachment.currentness?.revision, base.revision + 1 + Number(persisted));
        assert.equal(result.stopped, 'registry');
        const again = await applyDossierDocument(ports, { patientId, attachmentId, expected: current.attachment.currentness!, ...live });
        assert.equal(again.stopped, null);
        assert.equal(counts().clinicalCreates, 1);
    });
}

const cambiaScheda = { cambio: false, blocco: true };
for (const [motivo, blocca] of Object.entries(cambiaScheda)) test(`durante la prima conferma terapia il ${motivo} ferma le richieste successive`, async () => {
    const text = letterText(CF_A);
    const { ports, files, records, counts } = setup([['lettera.pdf', text]]);
    const [group] = await buildDossierInventory(ports, files, { ...live, prepared: preparedFor([{ text, cf: CF_A }]) });
    await acquireDossierGroup(ports, { group: defined(group), patientId: 'pa', confirmed: true, ...live });
    const doc = defined((await loadPatientDossier(ports, 'pa', live.signal))!.documents[0]);
    const therapies = doc.record.facts.filter(fact => fact.kind === 'therapy').length;
    assert.ok(therapies > 1);
    const before = counts().artifactUpdates;
    const save = async (interrupt: boolean) => {
        const controller = new AbortController();
        let current = true, sent = 0;
        ports.confirmTherapy = async () => {
            sent += 1;
            if (interrupt && blocca) controller.abort();
            if (interrupt) current = blocca;
            return randomUUID();
        };
        const error = await saveDossierReview(ports, { patientId: 'pa', attachmentId: doc.attachment.id, expected: doc.attachment.currentness!,
            signal: controller.signal, isCurrent: () => current, change: record => ({ ...record, facts: record.facts.map(fact => fact.kind === 'therapy'
                ? decideByPhysician({ ...fact, values: { ...fact.values, status: 'active', startDate: '2026-08-15', startDateSource: 'manual' } }, 'accepted') : fact) }),
        }).then(() => null, (reason: unknown) => reason);
        return { error, sent, saved: counts().artifactUpdates - before };
    };
    const interrupted = await save(true);
    assert.ok(interrupted.error instanceof DossierAbortedError);
    assert.deepEqual([interrupted.sent, interrupted.saved], [1, 0], 'una sola richiesta per la persona precedente');
    assert.deepEqual(await save(false), { error: null, sent: therapies, saved: 1 });
    assert.equal([...records.keys()].filter(key => key.startsWith('therapies:')).length, 0);
});

const RIFIUTO = 'Il server ha rifiutato il salvataggio. Rileggi il dossier.';
const perso = () => new TypeError('fetch failed');

async function dueLettere() {
    const texts = [letterText(CF_A), `${letterText(CF_A).replace('Ipertensione arteriosa essenziale', 'Gonartrosi bilaterale')}\nControllo precedente.`];
    const x = setup(texts.map((text, index) => [`settimana/${index}.pdf`, text]));
    const facts = (description: string) => [{ kind: 'diagnosis', values: { description }, quote: `Diagnosi: ${description}` }];
    const [group] = await buildDossierInventory(x.ports, x.files, { ...live, prepared: preparedFor([
        { text: texts[0]!, cf: CF_A, facts: facts('Ipertensione arteriosa essenziale') }, { text: texts[1]!, cf: CF_A, facts: facts('Gonartrosi bilaterale') }]) });
    await acquireDossierGroup(x.ports, { group: defined(group), patientId: 'pa', confirmed: true, ...live });
    const documents = async () => (await loadPatientDossier(x.ports, 'pa', live.signal))!.documents;
    const ids = (await documents()).map(document => document.attachment.id);
    const puts: string[] = [];
    const update = x.ports.updateArtifact;
    const onPut = (fail: (id: string, count: number, commit: () => Promise<void>) => Promise<void>) => {
        puts.length = 0;
        x.ports.updateArtifact = async (meta, snapshot) => {
            puts.push(meta.id);
            await fail(meta.id, puts.length, () => update(meta, snapshot));
        };
    };
    onPut((_id, _count, commit) => commit());
    const bulk = (context = live) => acceptVerifiedAndApply(x.ports, { patientId: 'pa', includeSummaries: true, ...context });
    const entries = (id: string) => [...x.records.values()].filter(row => Array.isArray(row.attachments) && row.attachments.includes(id)).length;
    const decided = async (id: string) => (await documents()).find(document => document.attachment.id === id)!.record.facts.some(fact => fact.decision !== 'pending');
    return { ...x, first: defined(ids[0]), second: defined(ids[1]), puts, onPut, bulk, entries, decided, documents };
}

test('l’accettazione in blocco senza errori completa entrambi i documenti e non lascia verifiche', async () => {
    const x = await dueLettere();
    const result = await x.bulk();
    assert.deepEqual([result.documents, result.accepted, result.applied.length, result.residualAcknowledged, result.skipped], [2, 4, 2, 2, 0]);
    assert.equal('unverified' in result, false);
    assert.deepEqual([x.entries(x.first), x.entries(x.second), x.patients[0]!.diagnoses!.length], [1, 1, 2]);
});

for (const position of ['first', 'second'] as const) {
    test(`in blocco il rifiuto delle decisioni di un documento lascia applicare l’altro (${position})`, async () => {
        const x = await dueLettere();
        const refused = x[position], other = x[position === 'first' ? 'second' : 'first'];
        x.onPut(async (id, _count, commit) => { if (id === refused) throw new DossierReviewNotice(RIFIUTO); await commit(); });
        const result = await x.bulk();
        assert.deepEqual([result.accepted, result.skipped, result.residualAcknowledged], [2, 1, 1]);
        assert.deepEqual(result.applied.map(item => [item.attachmentId, item.stopped, item.partial]), [[other, null, false]]);
        assert.equal('unverified' in result, false, 'un rifiuto certo non è un esito da verificare');
        assert.equal(x.puts.filter(id => id === refused).length, 1, 'nessun reinvio');
        assert.deepEqual([x.entries(other), x.entries(refused), await x.decided(refused)], [1, 0, false]);
    });

    for (const committed of [true, false]) test(`in blocco la risposta persa sulle decisioni ferma il seguito (${position}, registrate ${committed})`, async () => {
        const x = await dueLettere();
        const lost = x[position];
        x.onPut(async (id, _count, commit) => { if (id !== lost || committed) await commit(); if (id === lost) throw perso(); });
        const result = await x.bulk();
        assert.deepEqual(result.unverified, { step: 'decisions', attachmentId: lost });
        assert.equal(result.accepted, position === 'first' ? 0 : 2, 'si contano solo le decisioni confermate');
        assert.deepEqual(result.applied, []);
        assert.equal(result.skipped, 1);
        assert.deepEqual(x.puts, position === 'first' ? [x.first] : [x.first, x.second]);
        assert.deepEqual([x.counts().clinicalCreates, x.patients[0]!.diagnoses], [0, []]);
        assert.equal(await x.decided(lost), committed);
        x.onPut((_id, _count, commit) => commit());
        await x.bulk();
        assert.deepEqual([x.entries(x.first), x.entries(x.second), x.patients[0]!.diagnoses!.length], [1, 1, 2]);
    });
}

test('in blocco il rifiuto della prenotazione lascia applicare l’altro documento', async () => {
    const x = await dueLettere();
    x.onPut(async (id, count, commit) => { if (id === x.first && count > 2) throw new DossierReviewNotice(RIFIUTO); await commit(); });
    const result = await x.bulk();
    assert.deepEqual(result.applied.map(item => [item.attachmentId, item.stopped]), [[x.first, 'refused'], [x.second, null]]);
    assert.equal('unverified' in result, false);
    assert.deepEqual([x.entries(x.first), x.entries(x.second)], [0, 1]);
});

const fermate: Record<string, (x: Awaited<ReturnType<typeof dueLettere>>) => void> = {
    'la prenotazione resta senza risposta': x => x.onPut(async (_id, count, commit) => { if (count === 3) throw perso(); await commit(); }),
    'il registro resta senza risposta': x => x.onPut(async (_id, count, commit) => { if (count === 4) throw perso(); await commit(); }),
    'il registro viene rifiutato dopo la scrittura': x => x.onPut(async (_id, count, commit) => { if (count === 4) throw new DossierReviewNotice(RIFIUTO); await commit(); }),
    'l’invio clinico resta senza risposta': x => { x.ports.createRecord = async () => { throw perso(); }; },
    'manca la rilettura dopo la scrittura': x => {
        const { createRecord } = x.ports;
        x.ports.createRecord = async (...args) => { x.ports.getRecord = async () => { throw perso(); }; await createRecord(...args); };
    },
};
for (const [caso, guasta] of Object.entries(fermate)) test(`in blocco ${caso}: il documento seguente non si applica`, async () => {
    const x = await dueLettere();
    const { createRecord, getRecord } = x.ports;
    guasta(x);
    const result = await x.bulk();
    assert.deepEqual(result.unverified, { step: 'writes', attachmentId: x.first });
    assert.deepEqual([result.accepted, result.skipped, result.residualAcknowledged], [4, 1, 0]);
    assert.deepEqual(result.applied.map(item => [item.attachmentId, item.partial]), [[x.first, true]]);
    assert.ok(result.applied[0]!.stopped === 'registry' || result.applied[0]!.outcomes.some(entry => entry.outcome === 'uncertain'));
    const confirmed = result.applied[0]!.outcomes.filter(entry => entry.outcome === 'applied').length;
    const written = x.counts().clinicalCreates + x.patients[0]!.diagnoses!.length;
    assert.ok(confirmed <= written && written - confirmed <= 1, 'resta fuori dal resoconto solo la scrittura da verificare');
    assert.equal(x.entries(x.second), 0);
    Object.assign(x.ports, { createRecord, getRecord });
    x.onPut((_id, _count, commit) => commit());
    const resumed = await x.bulk();
    assert.equal('unverified' in resumed, false);
    assert.deepEqual([x.entries(x.first), x.entries(x.second), x.patients[0]!.diagnoses!.length], [1, 1, 2]);
});

for (const [caso, errore] of [['rifiutata', new DossierReviewNotice(RIFIUTO)], ['senza risposta', perso()]] as const) {
    test(`in blocco la chiusura del primo documento ${caso} conserva il resoconto delle scritture`, async () => {
        const x = await dueLettere();
        const refused = errore instanceof DossierReviewNotice;
        const clean = await dueLettere();
        await clean.bulk();
        const total = clean.puts.length;
        x.onPut(async (_id, count, commit) => { if (count === total - 1) throw errore; await commit(); });
        const result = await x.bulk();
        assert.deepEqual([result.accepted, result.applied.length, result.applied.some(item => item.partial)], [4, 2, false]);
        assert.deepEqual(result.unverified, refused ? undefined : { step: 'completion', attachmentId: x.first });
        assert.deepEqual([result.skipped, result.residualAcknowledged, x.puts.length], [1, refused ? 1 : 0, refused ? total : total - 1]);
        x.onPut((_id, _count, commit) => commit());
        assert.equal((await x.bulk()).applied.length, 0);
        assert.deepEqual([x.entries(x.first), x.entries(x.second), x.patients[0]!.diagnoses!.length], [1, 1, 2]);
    });
}

for (const [caso, applied] of [['prima', 0], ['dopo', 2]] as const) for (const missing of [false, true]) {
    test(`in blocco la rilettura mancata ${caso} delle scritture conserva il resoconto (scheda assente ${missing})`, async () => {
        const clean = await dueLettere();
        await clean.bulk();
        const x = await dueLettere();
        const { getPatient } = x.ports;
        const lastPut = caso === 'prima' ? 2 : clean.puts.length - 2;
        x.ports.getPatient = async (...args) => {
            if (x.puts.length < lastPut) return getPatient(...args);
            if (missing) return undefined;
            throw perso();
        };
        const result = await x.bulk();
        assert.deepEqual(result.unverified, { step: 'reread' });
        assert.deepEqual([result.accepted, result.applied.length, result.skipped, result.residualAcknowledged], [4, applied, 1, 0]);
        assert.equal(x.puts.length, lastPut);
        x.ports.getPatient = getPatient;
        await x.bulk();
        assert.deepEqual([x.entries(x.first), x.entries(x.second), x.patients[0]!.diagnoses!.length], [1, 1, 2]);
    });
}

for (const [motivo, blocca] of Object.entries(cambiaScheda)) test(`in blocco il ${motivo} a ogni salvataggio ferma subito tutto il seguito`, async () => {
    const clean = await dueLettere();
    await clean.bulk();
    for (let at = 1; at <= clean.puts.length; at += 1) for (const failure of [null, new DossierReviewNotice(RIFIUTO), perso()]) {
        const x = await dueLettere();
        const controller = new AbortController();
        let current = true, written = 0;
        const chart = () => x.counts().clinicalCreates + x.patients[0]!.diagnoses!.length;
        x.onPut(async (_id, count, commit) => {
            if (!failure || count !== at) await commit();
            if (count !== at) return;
            written = chart();
            if (blocca) controller.abort(); else current = false;
            if (failure) throw failure;
        });
        await assert.rejects(x.bulk({ signal: controller.signal, isCurrent: () => current }), DossierAbortedError);
        assert.deepEqual([x.puts.length, chart()], [at, written], `salvataggio ${at}`);
    }
});

test('in blocco una vecchia scrittura che la fonte non sostiene più resta segnalata e non ferma gli altri documenti', async () => {
    const description = 'neuropatia sensitiva distale';
    const old = `%PDF-1.4 sintetico\nCodice fiscale paziente: ${CF_A}\nData referto: 03/10/2026\nSospetta ${description}`;
    const text = letterText(CF_A);
    const { ports, files, attachments, records } = setup([['settimana/a.pdf', old], ['settimana/b.pdf', text]]);
    const [group] = await buildDossierInventory(ports, files, { ...live, prepared: preparedFor([
        { text: old, cf: CF_A, facts: [{ kind: 'diagnosis', quote: description, values: { description } }] }, { text, cf: CF_A }]) });
    const source = defined(defined(group).sources.find(item => item.fileName === 'a.pdf'));
    const fact = defined(source.facts.find(item => item.kind === 'diagnosis' && item.origin === 'prepared'));
    Object.assign(fact, { decision: 'accepted', decidedBy: 'accept_verified', negated: false, values: { description, date: '2026-10-03', certainty: 'confermata', preparedCheck: 'verified' } });
    await acquireDossierGroup(ports, { group: defined(group), patientId: 'pa', confirmed: true, ...live });
    const item = defined([...attachments.values()].find(({ meta }) => meta.name === 'a.pdf'));
    const snapshot: { dossier: DossierRecord } = JSON.parse(item.meta.parseEvidenceArtifactSnapshot!);
    const saved = defined(snapshot.dossier.facts.find(candidate => candidate.factId === fact.factId));
    snapshot.dossier.pendingWrites = [{ factId: saved.factId, recordId: null, at: ports.now().toISOString(), factFingerprint: dossierFactFingerprint(saved) }];
    item.meta.parseEvidenceArtifactSnapshot = JSON.stringify(snapshot);
    const result = await acceptVerifiedAndApply(ports, { patientId: 'pa', includeSummaries: true, ...live });
    assert.deepEqual(result.applied.map(applied => applied.attachmentId === item.meta.id), [true, false]);
    assert.ok(result.applied[0]!.outcomes.some(entry => entry.outcome === 'uncertain' && entry.reviewClaimAt));
    assert.equal('unverified' in result, false);
    assert.ok([...records.values()].some(row => Array.isArray(row.attachments) && !row.attachments.includes(item.meta.id)));
});

test('un documento arrivato dopo la conferma non riceve le scritture del lotto in corso', async () => {
    const x = await dueLettere();
    x.onPut(async (_id, count, commit) => {
        await commit();
        if (count === 2) throw perso();
    });
    const first = await x.bulk();
    assert.equal(first.unverified?.step, 'decisions');
    assert.equal(x.counts().clinicalCreates, 0);
    x.onPut((_id, _count, commit) => commit());
    const list = x.ports.listAttachments;
    x.ports.listAttachments = async (...args) => {
        x.ports.listAttachments = list;
        return (await list(...args)).filter(item => item.id !== x.second);
    };
    const again = await x.bulk();
    assert.deepEqual(again.applied.map(item => item.attachmentId), [x.first]);
    assert.deepEqual([x.entries(x.first), x.entries(x.second), x.puts.includes(x.second)], [1, 0, false]);
    await x.bulk();
    assert.deepEqual([x.entries(x.first), x.entries(x.second)], [1, 1]);
});

test('la decisione concorrente su un documento non autorizza il lotto rifiutato a scrivere quel documento', async () => {
    const x = await dueLettere();
    const update = x.ports.updateArtifact;
    let conflict = false;
    x.ports.updateArtifact = async (meta, snapshot) => {
        if (!conflict && meta.id === x.first) {
            conflict = true;
            await update(meta, snapshot);
        }
        await update(meta, snapshot);
    };
    const result = await x.bulk();
    assert.equal(conflict, true);
    assert.equal(result.skipped, 1);
    assert.deepEqual(result.applied.map(item => item.attachmentId), [x.second]);
    assert.deepEqual([x.entries(x.first), x.entries(x.second)], [0, 1]);
    await x.bulk();
    assert.deepEqual([x.entries(x.first), x.entries(x.second)], [1, 1]);
});

for (const field of ['revision', 'freshnessEpoch', 'missing'] as const) test(`il lotto salta il documento se la scheda mostrata non è più attuale (${field})`, async () => {
    const x = await dueLettere();
    const selection = await x.documents();
    if (field === 'missing') x.attachments.delete(x.first);
    else {
        const meta = x.attachments.get(x.first)!.meta;
        const expected = meta.currentness!;
        meta.currentness = { ...expected, [field]: expected[field] + 1 };
    }
    const result = await acceptVerifiedAndApply(x.ports, { ...live, patientId: 'pa', includeSummaries: true, selection });
    assert.equal(result.skipped, 1);
    assert.deepEqual(result.applied.map(item => item.attachmentId), [x.second]);
    assert.deepEqual([x.entries(x.first), x.entries(x.second), x.puts.includes(x.first)], [0, 1, false]);
});

test('una modifica al registro dopo le decisioni non autorizza la scrittura sulla nuova versione', async () => {
    const x = await dueLettere();
    x.onPut(async (_id, count, commit) => {
        await commit();
        if (count === 2) {
            const meta = x.attachments.get(x.first)!.meta;
            const previous = meta.currentness!;
            meta.currentness = { ...previous, revision: previous.revision + 1, freshnessEpoch: previous.freshnessEpoch + 1 };
        }
    });
    const first = await x.bulk();
    assert.equal(first.skipped, 1);
    assert.deepEqual(first.applied.map(item => item.attachmentId), [x.second]);
    assert.deepEqual([x.entries(x.first), x.entries(x.second)], [0, 1]);
    assert.equal(x.puts.filter(id => id === x.first).length, 1);
    await x.bulk();
    assert.deepEqual([x.entries(x.first), x.entries(x.second)], [1, 1]);
});

test('un documento assente alla rilettura intermedia rimane escluso dal lotto anche se ricompare', async () => {
    const x = await dueLettere();
    x.onPut(async (_id, count, commit) => {
        await commit();
        if (count !== 2) return;
        const list = x.ports.listAttachments;
        x.ports.listAttachments = async (...args) => {
            x.ports.listAttachments = list;
            return (await list(...args)).filter(item => item.id !== x.first);
        };
    });
    const first = await x.bulk();
    assert.deepEqual(first.applied.map(item => item.attachmentId), [x.second]);
    assert.deepEqual([x.entries(x.first), x.entries(x.second)], [0, 1]);
    assert.equal(first.skipped, 1);
    assert.equal(x.puts.filter(id => id === x.first).length, 1);
    await x.bulk();
    assert.deepEqual([x.entries(x.first), x.entries(x.second)], [1, 1]);
});

test('una modifica durante i controlli sulla fonte richiede di rileggere il documento prima di scrivere', async () => {
    const x = await dueLettere();
    const list = x.ports.listAttachments;
    const other = { ...x.ports };
    let reads = 0;
    x.ports.listAttachments = async (...args) => {
        const items = await list(...args);
        if (x.puts.length === 2 && ++reads === 2) {
            const item = defined(items.find(({ id }) => id === x.first));
            await saveDossierReview(other, { ...live, patientId: 'pa', attachmentId: item.id, expected: defined(item.currentness),
                change: record => ({ ...record, facts: record.facts.map(fact => fact.kind === 'diagnosis' ? { ...fact, decision: 'rejected' } : fact) }) });
        }
        return items;
    };
    const result = await x.bulk();
    assert.ok(reads >= 2);
    assert.deepEqual(result.applied.map(item => [item.attachmentId, item.stopped]), [[x.first, 'stale'], [x.second, null]]);
    assert.deepEqual([x.entries(x.first), x.entries(x.second), x.puts.filter(id => id === x.first).length], [0, 1, 2]);
    assert.deepEqual([result.residualAcknowledged, result.unverified], [1, undefined]);
    await x.bulk();
    assert.deepEqual([x.entries(x.first), x.entries(x.second)], [1, 1]);
});

test('la chiusura del lotto tiene conto delle scritture proprie e salta il documento modificato altrove', async () => {
    const clean = await dueLettere();
    await clean.bulk();
    const x = await dueLettere();
    const update = x.ports.updateArtifact;
    const lastWrite = clean.puts.length - 2;
    let changed = false;
    x.onPut(async (_id, count, commit) => {
        await commit();
        if (count === lastWrite) {
            const item = defined(x.attachments.get(x.first)).meta;
            await update(item, defined(item.parseEvidenceArtifactSnapshot));
            changed = true;
        }
    });
    const result = await x.bulk();
    assert.equal(changed, true);
    assert.deepEqual([result.skipped, result.residualAcknowledged, result.unverified], [1, 1, undefined]);
    assert.deepEqual([x.entries(x.first), x.entries(x.second)], [1, 1]);
    assert.deepEqual(x.puts.slice(lastWrite), [x.first, x.second], 'modifica esterna sul primo, chiusura solo sul secondo');
    const beforeRetry = await x.documents();
    assert.notEqual(beforeRetry.find(doc => doc.attachment.id === x.first)?.record.residualReview.state, 'acknowledged');
    assert.equal(beforeRetry.find(doc => doc.attachment.id === x.second)?.record.residualReview.state, 'acknowledged');
    const next = await x.bulk();
    const afterRetry = await x.documents();
    assert.deepEqual(afterRetry.map(doc => doc.record.residualReview.state), ['acknowledged', 'acknowledged']);
    assert.deepEqual([next.skipped, next.residualAcknowledged, next.applied.length], [0, 1, 0]);
    assert.deepEqual([x.entries(x.first), x.entries(x.second)], [1, 1]);
});

for (const esito of ['registrato', 'non registrato', 'rifiutato'] as const) test(`il rilascio dopo una modifica altrove resta distinto se ${esito}`, async () => {
    const x = await dueLettere();
    const list = x.ports.listAttachments, update = x.ports.updateArtifact;
    let changed = false;
    x.ports.listAttachments = async (...args) => {
        if (x.puts.length === 3 && !changed) {
            changed = true;
            const meta = defined(x.attachments.get(x.first)).meta;
            meta.currentness = { ...defined(meta.currentness), revision: defined(meta.currentness).revision + 1, freshnessEpoch: defined(meta.currentness).freshnessEpoch + 1 };
        }
        return list(...args);
    };
    x.onPut(async (_id, count, commit) => {
        if (count !== 4 || esito === 'registrato') await commit();
        if (count === 4) throw esito === 'rifiutato' ? new DossierReviewNotice(RIFIUTO) : perso();
    });
    const result = await x.bulk();
    const certain = esito === 'rifiutato';
    assert.equal(changed, true);
    assert.deepEqual(result.unverified, certain ? undefined : { step: 'writes', attachmentId: x.first });
    assert.equal(defined(result.applied[0]).stopped, certain ? 'stale' : 'registry');
    assert.deepEqual([x.entries(x.first), x.entries(x.second)], [0, Number(certain)]);
    if (!certain) assert.equal(x.puts.length, 4, 'nessun invio dopo la risposta persa');
    Object.assign(x.ports, { listAttachments: list, updateArtifact: update });
    await x.bulk();
    assert.deepEqual([x.entries(x.first), x.entries(x.second), defined(x.patients[0]).diagnoses?.length], [1, 1, 2]);
});

test('una modifica altrove durante una scrittura ne conserva l’esito e ferma i fatti successivi', async () => {
    const x = await dueLettere();
    const { createRecord, appendPatientCode } = x.ports;
    let writes = 0;
    const changeFirst = () => {
        if (++writes !== 1) return;
        const meta = defined(x.attachments.get(x.first)).meta;
        meta.currentness = { ...defined(meta.currentness), revision: defined(meta.currentness).revision + 1, freshnessEpoch: defined(meta.currentness).freshnessEpoch + 1 };
    };
    x.ports.createRecord = async (...args) => { await createRecord(...args); changeFirst(); };
    x.ports.appendPatientCode = async (...args) => { await appendPatientCode(...args); changeFirst(); };
    const result = await x.bulk();
    assert.deepEqual(result.applied.map(item => [item.stopped, item.outcomes.map(entry => entry.outcome)]), [['stale', ['applied']], [null, ['applied', 'applied']]]);
    assert.equal(writes, 3);
    await x.bulk();
    assert.deepEqual([x.entries(x.first), x.entries(x.second), defined(x.patients[0]).diagnoses?.length, writes], [1, 1, 2, 4]);
});

for (const patientCode of [true, false]) for (const esito of ['confermato', 'perso prima', 'perso dopo', 'respinto'] as const)
test(`impronta cambiata dopo la prenotazione (${patientCode ? 'codice' : 'voce'}, rilascio ${esito})`, async () => {
    const x = await dueLettere();
    let releaseAt = 0;
    x.onPut(async (id, count, commit) => {
        if (count === releaseAt) {
            if (esito === 'respinto') throw new DossierReviewNotice(RIFIUTO);
            if (esito === 'perso prima') throw perso();
        }
        await commit();
        if (count === releaseAt && esito === 'perso dopo') throw perso();
        if (id !== x.first || releaseAt) return;
        const meta = defined(x.attachments.get(id)).meta;
        const snapshot: { dossier: DossierRecord } = JSON.parse(defined(meta.parseEvidenceArtifactSnapshot));
        const claim = snapshot.dossier.pendingWrites?.[0];
        if (!claim || (claim.recordId === null) !== patientCode) return;
        const fact = defined(snapshot.dossier.facts.find(item => item.factId === claim.factId));
        const changed = { ...fact, negated: !fact.negated };
        snapshot.dossier.facts = snapshot.dossier.facts.map(item => item === fact ? changed : item);
        meta.parseEvidenceArtifactSnapshot = JSON.stringify(snapshot);
        releaseAt = count + 1;
    });
    const result = await x.bulk();
    assert.ok(releaseAt);
    assert.equal(x.puts[releaseAt - 1], x.first);
    const lost = esito.startsWith('perso');
    const unresolved = lost || patientCode;
    const first = defined(result.applied[0]);
    assert.equal(first.stopped, lost ? 'registry' : 'stale');
    assert.equal(first.outcomes.some(row => row.outcome === 'uncertain'), patientCode);
    assert.deepEqual(result.unverified, unresolved ? { step: 'writes', attachmentId: x.first } : undefined);
    assert.deepEqual([x.entries(x.first), x.entries(x.second)], [0, Number(!unresolved)]);
    if (unresolved) assert.equal(x.puts.length, releaseAt);
});
