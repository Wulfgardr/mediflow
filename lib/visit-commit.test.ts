import { isRecord } from './is-record.ts';
import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { installNetworkPatientCookieFixture } from './network-patient-authority-test-fixture.ts';
import { syntheticWebClientRequest } from './security/loopback-ingress-test-fixture.ts';
import { generateMasterKey, encryptData, decryptData } from './security/security.ts';
import { prepareVisitCommit, type VisitDraft } from './visit-commit-prepare.ts';
import { visitCommitSchema, type VisitCommit } from './visit-commit-contract.ts';

const dir = mkdtempSync(join(process.env.MEDIFLOW_DATA_DIR!, 'visit-'));
process.env.MEDIFLOW_DATA_DIR = dir;
const http = { cookies: new Map<string, string>(), headers: new Headers() };
const dispose = installNetworkPatientCookieFixture(dir, http);
const { dbServer: db, openDbServer } = await import('./db-server.ts');
const sqlite = openDbServer();
const { issueSyntheticWebSessionContext, retireSyntheticWebSession } = await import('./security/web-auth-lifecycle-owner-test-fixture.ts');
const { currentArchiveGeneration } = await import('./security/archive-session-generation.ts');
const { users, patients, patientsToAmbulatories, ambulatories, entries, therapies, checkups, auditEvents, exemptions, prostheticPrescriptions } = await import('./schema.ts');
const { POST } = await import('../app/api/patients/[id]/visit-commit/route.ts');
const { getWhoCatalogStore } = await import('./reference-data/icd11-embedded-production.ts');
const { createProstheticsCatalog } = await import('./reference-data/prosthetics-catalog-service.ts');
const { PROSTHETICS_TEMPLATE } = await import('./reference-data/prosthetics-catalog-contract.ts');
const { replaceAifaCatalog } = await import('./aifa-catalog-server.ts');
const { AIFA_CATALOG_DEFAULT_SOURCE_URL } = await import('./aifa-catalog.ts');

const master = await generateMasterKey();
async function seal(value: unknown) {
    const { iv, data } = await encryptData(value, master);
    return `ENC:${iv}:${data}`;
}
async function open(value: string) {
    const [, iv, data] = value.split(':');
    return decryptData(data, iv, master);
}
const actor = { id: 'synthetic-operator', username: randomUUID(), role: 'admin' };
db.insert(users).values({ ...actor, displayName: 'Operatore sintetico', passwordHash: 'synthetic', salt: 'synthetic', encryptedMasterKey: 'synthetic' }).run();
const authority = issueSyntheticWebSessionContext(actor, 'visit-commit');
const ambulatoryId = 'synthetic-office';
db.insert(ambulatories).values({ id: ambulatoryId, name: 'Sede sintetica' }).run();
const login = () => {
    http.cookies.set('mediflow_session', authority.session.id);
    http.cookies.set('mediflow_auth_control', authority.controlId);
    http.cookies.set('ambulatory_id', ambulatoryId);
};
login();
test.after(() => { retireSyntheticWebSession(authority.session); dispose(); db.$client.close(); });

const date = '2026-02-01T10:00:00.000Z';
const legacyDiagnosis = { code: 'SYN-OLD', system: 'legacy', description: 'Diagnosi sintetica storica', date: null };
async function draft(): Promise<VisitDraft> {
    const patientId = randomUUID();
    db.insert(patients).values({ id: patientId, firstName: 'Nome', lastName: 'Sintetico', taxCode: patientId,
        diagnoses: await seal([legacyDiagnosis]), exemptions: '["PRE"]' }).run();
    db.insert(patientsToAmbulatories).values({ patientId, ambulatoryId }).run();
    return { entryAttempt: randomUUID(), patientId, expectedVersion: 1, ambulatoryId, items: [],
        entry: { title: 'Nota sintetica', content: 'Contenuto sintetico della visita', type: 'visit', date, setting: 'ambulatory' } };
}
const prepare = (value: VisitDraft) => prepareVisitCommit(value, { id: value.patientId, version: 1,
    diagnoses: [legacyDiagnosis], exemptions: ['PRE'] }, seal);

function readProofs(patientId: string) {
    const row = sqlite.prepare<[string], Record<string, unknown>>('SELECT diagnoses, exemptions, exemption_details FROM patients WHERE id=?').get(patientId);
    return Object.values(row ?? {}).filter(value => typeof value === 'string' && value.startsWith('ENC:'))
        .map(value => createHash('sha256').update(String(value)).digest('hex')).join(' ');
}
async function send(patientId: string, input: unknown, headers: Record<string, string> = {}) {
    const url = 'http://127.0.0.1/api/patients/' + patientId + '/visit-commit';
    const request = syntheticWebClientRequest(url, { method: 'POST', headers: { origin: 'http://127.0.0.1',
        'sec-fetch-site': 'same-origin', 'content-type': 'application/json', 'x-mediflow-archive-generation': currentArchiveGeneration(),
        'x-mediflow-read-proofs': readProofs(patientId), ...headers },
        body: JSON.stringify(input) });
    http.headers = request.headers;
    return POST(request, { params: Promise.resolve({ id: patientId }) });
}
function snapshot(patientId: string) {
    const rows = <T>(query: string) => sqlite.prepare(query).all(patientId) as T[];
    return { patient: rows('SELECT * FROM patients WHERE id=?'), entries: rows('SELECT * FROM entries WHERE patient_id=?'),
        therapies: rows('SELECT * FROM therapies WHERE patient_id=?'), devices: rows('SELECT * FROM prosthetic_prescriptions WHERE patient_id=?'),
        checkups: rows('SELECT * FROM checkups WHERE patient_id=?'),
        audits: sqlite.prepare("SELECT * FROM audit_events WHERE event_type='visit.committed' ORDER BY rowid").all() };
}

test('la visita confermata si rilegge nei cinque registri con la provenienza e una sola ricevuta', async () => {
    const visit = await draft();
    const store = getWhoCatalogStore(), who = store.findCode('CA22')!;
    const file = new File([readFileSync('scripts/fixtures/aifa-confezioni-synthetic.csv')], 'inventato.csv');
    const { manifest } = await replaceAifaCatalog(file, { sourceUrl: AIFA_CATALOG_DEFAULT_SOURCE_URL, downloadedAt: '2026-02-01', version: 'sintetica' });
    const catalog = createProstheticsCatalog(sqlite), bytes = Buffer.from(PROSTHETICS_TEMPLATE);
    const preview = catalog.preview(bytes, 'inventato.csv', actor.id);
    catalog.commit({ bytes, sourceName: 'inventato.csv', proof: preview.proof!, acceptSubset: true }, actor.id, () => {});
    const found = catalog.search(''), device = found.entries[0];
    db.insert(exemptions).values({ code: 'SYN', description: 'Esenzione sintetica', updatedAt: new Date(date) }).run();
    visit.items = [
        { id: randomUUID(), kind: 'diagnosis', code: who.code, description: who.title, canonicalUri: who.uri, datasetSnapshotId: 'sha256:' + store.status().manifest!.sha256 },
        { id: randomUUID(), kind: 'therapy', aic: '000000101', drugName: 'ACIDO SINTETICO', catalogVersion: manifest!.version, catalogSha256: manifest!.sha256,
            reported: true, dosage: 'Posologia sintetica', motivation: 'Indicazione sintetica' },
        { id: randomUUID(), kind: 'prosthetic', selection: { entryId: device.id, revision: found.revision }, catalogDescription: device.description, clinicalReason: 'Motivo sintetico' },
        { id: randomUUID(), kind: 'exemption', code: 'SYN', description: 'Esenzione sintetica', startDate: '2026-02-01', catalogUpdatedAt: date },
        { id: randomUUID(), kind: 'scale', scaleId: 'adl', answers: { bath: 1, dress: 1, toilet: 1, transfer: 1, cont: 1, feed: 0 } },
    ];
    const [diagnosisItem, therapyItem] = visit.items;
    assert.ok(diagnosisItem && therapyItem);
    const portal = { itemId: diagnosisItem.id, portale: 'SGDT', consultazione: '2026-02-01', riferimento: 'fonte-sintetica' } as const;
    visit.assessment = { mode: 'per_atti', portals: [portal] };
    await assert.rejects(prepare({ ...visit, assessment: { ...visit.assessment, portals: [{ ...portal, itemId: randomUUID() }] } }));
    const command = await prepare(visit);
    assert.doesNotMatch(JSON.stringify(command), /fonte-sintetica|per_atti|SGDT/);
    const { patientId, entryAttempt: sourceEntryId } = command;
    const before = snapshot(patientId);
    const invalid = structuredClone(command);
    const scale = invalid.items.find(item => item.kind === 'scale')!;
    delete scale.answers.feed;
    assert.equal((await send(patientId, invalid)).status, 422);
    assert.deepEqual(snapshot(patientId), before);
    sqlite.exec("CREATE TRIGGER synthetic_visit_ignore BEFORE INSERT ON audit_events WHEN NEW.event_type='visit.committed' BEGIN SELECT RAISE(IGNORE); END");
    try {
        assert.equal((await send(patientId, command)).status, 500);
        assert.deepEqual(snapshot(patientId), before);
    } finally { sqlite.exec('DROP TRIGGER synthetic_visit_ignore'); }
    const responses = await Promise.all([send(patientId, command), send(patientId, command)]);
    assert.deepEqual(responses.map(res => res.status), [200, 200]);
    const [receipt, duplicate] = await Promise.all(responses.map(res => res.json()));
    assert.deepEqual(duplicate, receipt);
    assert.deepEqual(receipt.items, command.items.map(({ kind, id }) => ({ kind, id, sourceEntryId })));
    assert.equal(receipt.entryId, sourceEntryId);
    const patient = db.select().from(patients).where(eq(patients.id, patientId)).get()!;
    assert.equal(patient.version, 2);
    assert.deepEqual(await open(patient.exemptions!), ['PRE', 'SYN']);
    const diagnoses = await open(patient.diagnoses!) as Array<Record<string, unknown>>;
    assert.deepEqual(diagnoses[0], legacyDiagnosis);
    assert.equal(diagnoses[1].sourceEntryId, sourceEntryId);
    assert.equal(diagnoses[1].code, who.code);
    assert.deepEqual(diagnoses[1]?.attestation, { status: 'reported', by: 'clinician' });
    const [grant] = await open(patient.exemptionDetails!) as Array<Record<string, unknown>>;
    assert.deepEqual([grant.id, grant.code, grant.sourceEntryId, grant.startDate], [receipt.items[3].id, 'SYN', sourceEntryId, '2026-02-01']);
    const notes = db.select().from(entries).where(eq(entries.patientId, patientId)).all();
    assert.equal(notes.length, 2);
    const note = notes.find(n => n.id === sourceEntryId)!;
    assert.equal(await open(note.content), visit.entry.content);
    const metadata = await open(note.metadata!);
    assert.ok(isRecord(metadata));
    assert.deepEqual(metadata.assessment, visit.assessment);
    const { documentProvenance } = await import('./patient-summary-provenance.ts');
    const provenance = documentProvenance(patientId, [], [{ type: 'visit', title: visit.entry.title, content: visit.entry.content, date: new Date(date), id: sourceEntryId, patientId, metadata, createdAt: new Date(date), updatedAt: new Date(date) }]);
    for (const item of visit.items) if (item.kind !== 'checkup') assert.deepEqual(provenance.sources(item.kind, item.id)[0], { kind: 'valutazione', entryId: sourceEntryId });
    assert.equal(provenance.sources('diagnosis', diagnosisItem.id).length, 2);
    assert.equal(provenance.sources('therapy', therapyItem.id).length, 1);
    assert.doesNotMatch(JSON.stringify(snapshot(patientId).audits), /fonte-sintetica|per_atti|SGDT/);
    assert.equal(note.recordedBy, 'Operatore sintetico');
    const assessment = notes.find(n => n.type === 'scale')!;
    assert.equal(assessment.sourceEntryId, sourceEntryId);
    assert.equal((await open(assessment.metadata!) as { score: number }).score, 5);
    const therapy = db.select().from(therapies).where(eq(therapies.patientId, patientId)).all();
    assert.deepEqual(therapy.map(row => [row.startDate, row.reportSource, row.reportedOn]), [[null, 'patient', '2026-02-01']]);
    assert.deepEqual(therapy.map(row => [row.id, row.sourceEntryId, row.atc]), [[receipt.items[1].id, sourceEntryId, 'B01AC06']]);
    const prescription = db.select().from(prostheticPrescriptions).where(eq(prostheticPrescriptions.patientId, patientId)).get()!;
    assert.equal(prescription.status, 'draft');
    assert.equal(prescription.sourceEntryId, sourceEntryId);
    assert.equal(prescription.catalogSnapshot?.revision, found.revision);
    const audit = db.select().from(auditEvents).where(eq(auditEvents.requestId, sourceEntryId)).all();
    assert.equal(audit.length, 1);
    assert.equal(audit[0].eventId, receipt.auditEventId);
    assert.ok(!audit[0].redactedMetadata?.includes(who.code));
    const after = snapshot(patientId);
    const collision = { ...command, expectedVersion: receipt.patientVersion, entryAttempt: randomUUID() };
    assert.equal((await send(patientId, collision)).status, 409);
    assert.deepEqual(snapshot(patientId), after);
    assert.equal((await send(patientId, { ...command, items: command.items.slice().reverse() })).status, 409);
    assert.deepEqual(snapshot(patientId), after);
});

test('codice ICD assente, conflitto di versione, cestino e ambulatorio diverso non producono scritture', async () => {
    const visit = await draft(), { patientId } = visit;
    const input = await prepare(visit);
    for (const [command, code, httpStatus] of [
        [{ ...input, items: [{ id: randomUUID(), kind: 'diagnosis', code: 'SYN-UNKNOWN', description: 'Sintetica',
            canonicalUri: 'urn:synthetic', datasetSnapshotId: 'sha256:' + '0'.repeat(64) }], profile: { diagnoses: await seal([]) } }, 'VISIT_DIAGNOSIS_UNKNOWN', 422],
        [{ ...input, expectedVersion: 2 }, 'VERSION_CONFLICT', 409],
        [{ ...input, ambulatoryId: 'other' }, 'PATIENT_NOT_FOUND', 404],
    ] as const) {
        const before = snapshot(patientId), res = await send(patientId, command);
        assert.equal(res.status, httpStatus);
        assert.equal((await res.json()).code, code);
        assert.deepEqual(snapshot(patientId), before);
    }
    const other = randomUUID();
    assert.equal((await send(other, { ...input, patientId: other })).status, 404);
    db.delete(patientsToAmbulatories).where(eq(patientsToAmbulatories.patientId, patientId)).run();
    const unassigned = snapshot(patientId);
    assert.equal((await send(patientId, input)).status, 404);
    assert.deepEqual(snapshot(patientId), unassigned);
    db.insert(patientsToAmbulatories).values({ patientId, ambulatoryId }).run();
    assert.equal((await send(patientId, input)).status, 200);
    db.update(patients).set({ deletedAt: new Date() }).where(eq(patients.id, patientId)).run();
    const trashed = snapshot(patientId);
    assert.equal((await send(patientId, input)).status, 404);
    assert.equal((await send(patientId, { ...input, entryAttempt: randomUUID() })).status, 404);
    assert.deepEqual(snapshot(patientId), trashed);
});

test('paziente condiviso: dall’ambulatorio secondario la visita si registra con l’ambulatorio attivo, non con quello principale', async t => {
    const secondary = 'synthetic-secondary-office';
    db.insert(ambulatories).values({ id: secondary, name: 'Sede sintetica secondaria' }).onConflictDoNothing().run();
    const visit = await draft(), { patientId } = visit;
    db.insert(patientsToAmbulatories).values({ patientId, ambulatoryId: secondary }).run();
    http.cookies.set('ambulatory_id', secondary);
    t.after(login);
    const primary = await send(patientId, await prepare(visit));
    assert.equal(primary.status, 404);
    assert.equal((await primary.json()).code, 'PATIENT_NOT_FOUND');
    const active = await send(patientId, await prepare({ ...visit, ambulatoryId: secondary }));
    assert.equal(active.status, 200);
    assert.equal(db.select().from(entries).where(eq(entries.patientId, patientId)).all().length, 1);
});

test('la rotta richiede sessione Web, origine, generazione corrente e campi sigillati', async () => {
    const visit = await draft(), input = await prepare(visit);
    const before = snapshot(visit.patientId);
    http.cookies.delete('mediflow_session');
    try { assert.equal((await send(visit.patientId, input)).status, 401); } finally { login(); }
    const viewer = { id: randomUUID(), username: randomUUID(), role: 'reader' };
    db.insert(users).values({ ...viewer, passwordHash: 'synthetic', salt: 'synthetic', encryptedMasterKey: 'synthetic' }).run();
    const guest = issueSyntheticWebSessionContext(viewer, 'visit-reader');
    http.cookies.set('mediflow_session', guest.session.id);
    http.cookies.set('mediflow_auth_control', guest.controlId);
    try { assert.equal((await send(visit.patientId, input)).status, 403); } finally { retireSyntheticWebSession(guest.session); login(); }
    assert.equal((await send(visit.patientId, input, { origin: 'http://127.0.0.1:38001' })).status, 403);
    assert.equal((await send(visit.patientId, input, { 'x-mediflow-archive-generation': randomUUID() })).status, 409);
    assert.equal((await send(visit.patientId, { ...input, entry: visit.entry })).status, 400);
    assert.equal((await send(visit.patientId, { ...input, profile: { diagnoses: await seal([]) } })).status, 400);
    const who = getWhoCatalogStore().findCode('CA22')!;
    visit.items = [{ id: randomUUID(), kind: 'diagnosis', code: who.code, description: who.title, canonicalUri: who.uri,
        datasetSnapshotId: 'sha256:' + getWhoCatalogStore().status().manifest!.sha256 }];
    const diagnosed = await prepare(visit);
    const unread = await send(visit.patientId, diagnosed, { 'x-mediflow-read-proofs': '' });
    assert.equal(unread.status, 409);
    assert.deepEqual(await unread.json(), { code: 'READ_PROOF_MISMATCH', field: 'diagnoses',
        error: 'Un campo cifrato è cambiato o non è stato letto in questa sessione: ricarica e riprova. Nessuna modifica.' });
    assert.deepEqual(snapshot(visit.patientId), before);
});

test('il client Web sbloccato prepara e rilegge la scheda dalla rotta paziente', async t => {
    const { db: client } = await import('./db.ts');
    const { GET } = await import('../app/api/patients/[id]/route.ts');
    const visit = await draft();
    const id = visit.patientId;
    t.mock.method(globalThis, 'fetch', async (url: string) => {
        assert.equal(url, '/api/patients/' + id);
        const request = syntheticWebClientRequest('http://127.0.0.1' + url);
        http.headers = request.headers;
        return GET(request, { params: Promise.resolve({ id }) });
    });
    await assert.rejects(() => client.prepareVisitCommit(visit), /bloccata/);
    client.setKey(master);
    try {
        visit.items.push({ id: randomUUID(), kind: 'exemption', code: 'SYN-WEB', description: 'Verifica sintetica', startDate: '2026-02-01', catalogUpdatedAt: date });
        db.insert(exemptions).values({ code: 'SYN-WEB', description: 'Verifica sintetica', updatedAt: new Date(date) }).run();
        const command = await client.prepareVisitCommit(visit);
        const { readProofsFor } = await import('./read-proof-ledger.ts');
        assert.equal(readProofsFor('/api/patients/' + id + '/visit-commit'), readProofs(id));
        assert.equal((await send(id, command, { 'x-mediflow-read-proofs': readProofsFor('/api/patients/' + id + '/visit-commit') })).status, 200);
        const read = await client.patients.get(id);
        assert.deepEqual(read?.exemptions, ['PRE', 'SYN-WEB']);
        assert.deepEqual(read?.diagnoses, [legacyDiagnosis]);
        assert.equal(read?.exemptionDetails?.[0].sourceEntryId, visit.entryAttempt);
        await assert.rejects(() => client.prepareVisitCommit(visit), /cambiato/);
    } finally { client.setKey(null); }
});

test('il contratto rifiuta risultati calcolati dal chiamante, campi estranei e id riusati', async () => {
    const input: VisitCommit = await prepare(await draft());
    assert.equal(visitCommitSchema.safeParse({ ...input, entry: { ...input.entry, content: 'ENC:a:b' } }).success, false);
    const item = { kind: 'scale', id: randomUUID(), scaleId: 'adl', answers: {}, ...input.entry };
    assert.equal(visitCommitSchema.safeParse({ ...input, items: [item] }).success, false);
    const valid = { kind: 'scale', id: randomUUID(), scaleId: 'adl', answers: {}, title: input.entry.title, content: input.entry.content, metadata: input.entry.metadata };
    for (const items of [[{ ...valid, score: 2 }], [valid, valid], [{ ...valid, id: input.entryAttempt }]]) {
        assert.equal(visitCommitSchema.safeParse({ ...input, items }).success, false);
    }
});

test('gli allegati della voce entrano nella stessa transazione solo se appartengono al paziente', async () => {
    const { attachments } = await import('./schema.ts');
    const visit = await draft(), other = await draft();
    const attach = (patientId: string) => {
        const id = randomUUID();
        db.insert(attachments).values({ id, patientId, name: 'ENC:x', type: 'application/pdf', size: 1, path: 'ENC:y',
            documentSourceRef: createHash('sha256').update(id).digest('hex'), documentRevision: 1, documentFreshnessEpoch: 1 }).run();
        return id;
    };
    const own = attach(visit.patientId), foreign = attach(other.patientId);
    const rejected = await prepare({ ...visit, attachmentIds: [own, foreign] });
    const before = snapshot(visit.patientId);
    const refused = await send(visit.patientId, rejected);
    assert.equal(refused.status, 422);
    assert.equal((await refused.json()).code, 'VISIT_ATTACHMENT_UNKNOWN');
    assert.deepEqual(snapshot(visit.patientId), before);
    const command = await prepare({ ...visit, attachmentIds: [own] });
    assert.equal(visitCommitSchema.safeParse({ ...command, attachmentIds: undefined }).success, false);
    assert.equal(visitCommitSchema.safeParse({ ...command, attachmentIds: [own, own] }).success, false);
    const response = await send(visit.patientId, command);
    assert.equal(response.status, 200);
    const note = db.select().from(entries).where(eq(entries.id, visit.entryAttempt)).get()!;
    assert.deepEqual(await open(note.attachments!), [own]);
    assert.equal((await send(visit.patientId, command)).status, 200);
    assert.equal(db.select().from(entries).where(eq(entries.patientId, visit.patientId)).all().length, 1);
});

test('Decisioni diagnostiche confermate, originali immutati, successione e revoca', async () => {
    const { prepareDiagnosisDecision, diagnosisHistory } = await import('./diagnosis-decision.ts');
    const { patientId } = await draft();
    const catalog = getWhoCatalogStore();
    const who = catalog.findCode('CA22')!;
    const selection = { code: who.code, description: who.title, canonicalUri: who.uri, datasetSnapshotId: 'sha256:' + catalog.status().manifest!.sha256 };
    const original = { ...legacyDiagnosis, attestation: { status: 'reported', by: 'caregiver' } as const, description: 'Formulazione originale' };
    db.update(patients).set({ diagnoses: await seal([original]) }).where(eq(patients.id, patientId)).run();
    const input = { confirmed: true, ambulatoryId, mode: 'per_atti', interpretation: 'Interpretazione sintetica', selection } as const;
    const initial = await prepareDiagnosisDecision({ id: patientId, version: 1, diagnoses: [original] }, original, [], input, seal);
    const before = snapshot(patientId);
    for (const decision of [{ ...initial.decision, confirmed: false }, { ...initial.decision, selection: null },
        { ...initial.decision, selection: { ...selection, description: 'non ufficiale' } },
        { ...initial.decision, selection: { ...selection, datasetSnapshotId: 'sha256:' + '0'.repeat(64) } }]) {
        assert.ok((await send(patientId, { ...initial, decision })).status >= 400);
        assert.deepEqual(snapshot(patientId), before);
    }
    sqlite.exec("CREATE TRIGGER deny_decision BEFORE INSERT ON audit_events BEGIN SELECT RAISE(ABORT,'audit'); END");
    try { assert.equal((await send(patientId, initial)).status, 500); } finally { sqlite.exec('DROP TRIGGER deny_decision'); }
    assert.deepEqual(snapshot(patientId), before);
    assert.equal((await send(patientId, initial)).status, 200);
    assert.equal((await send(patientId, initial)).status, 200);
    assert.equal((await send(patientId, { ...initial, entryAttempt: randomUUID() })).status, 409);
    const id = initial.decision!.diagnosisId;
    const row = { ...original, id };
    const read = async () => Promise.all(db.select().from(entries).where(eq(entries.patientId, patientId)).all().map(async entry => {
        const metadata = await open(entry.metadata!);
        assert.ok(isRecord(metadata));
        return { ...entry, metadata };
    }));
    for (const version of [2, 3]) {
        const command = await prepareDiagnosisDecision({ id: patientId, version, diagnoses: [row] }, row, await read(),
            version === 2 ? { ...input, interpretation: 'Nuova lettura' } : { ...input, selection: null }, seal);
        assert.equal((await send(patientId, { ...command, decision: { ...command.decision, previous: null } })).status, 409);
        assert.equal((await send(patientId, command)).status, 200);
    }
    const notes = await read();
    const { history, active } = diagnosisHistory(patientId, id, notes);
    assert.equal(active, null);
    assert.equal(history.length, 3);
    assert.equal(history.at(1)?.adopted?.reference.releaseId, '2026-01');
    assert.equal(history.at(1)?.interpretation, 'Nuova lettura');
    assert.equal(history.at(0)?.recordedBy, 'Operatore sintetico');
    assert.equal(diagnosisHistory(patientId, id, notes.filter(e => !e.id.includes('.revoca.'))).active?.code, who.code);
    assert.throws(() => diagnosisHistory(patientId, id, notes.filter(e => !e.id.includes('.sostituzione.'))));
    const patient = db.select().from(patients).where(eq(patients.id, patientId)).get()!;
    assert.deepEqual(await open(patient.diagnoses!), [row]);
    assert.equal(patient.version, 4);
    const audit = JSON.stringify(snapshot(patientId).audits);
    for (const action of ['adozione', 'sostituzione', 'revoca']) assert.ok(audit.includes('diagnosis:' + action));
    assert.doesNotMatch(audit, /Formulazione originale|Nuova lettura|CA22|Interpretazione sintetica/);
});

test('i richiami vaccinali restano fuori da visitItems così la provenienza di esenzioni e altri elementi rimane intatta', async () => {
    const visit = await draft();
    const exemptionId = randomUUID();
    const checkupId = randomUUID();
    db.insert(exemptions).values({ code: 'SYN-VAX', description: 'Esenzione sintetica vaccino', updatedAt: new Date(date) }).onConflictDoNothing().run();
    visit.entry.content = 'Vaccinazione: herpes zoster; dose 1; richiamo dal 28/02/2027';
    visit.items = [
        { id: exemptionId, kind: 'exemption', code: 'SYN-VAX', description: 'Esenzione sintetica vaccino', startDate: '2026-02-01', catalogUpdatedAt: date },
        { id: checkupId, kind: 'checkup', date: '2027-02-28T08:00:00.000Z', title: 'Richiamo vaccino: herpes zoster', notes: 'Dopo la dose 1 del 01/02/2026' },
    ];
    const command = await prepare(visit);
    const res = await send(visit.patientId, command);
    assert.equal(res.status, 200);
    const note = db.select().from(entries).where(eq(entries.id, visit.entryAttempt)).get()!;
    const metadata = await open(note.metadata!);
    assert.ok(isRecord(metadata));
    assert.ok(Array.isArray(metadata.visitItems));
    assert.equal(metadata.visitItems.some(item => isRecord(item) && item.kind === 'checkup'), false);
    assert.equal(metadata.visitItems.length, 1);
    const { documentProvenance } = await import('./patient-summary-provenance.ts');
    const provenance = documentProvenance(visit.patientId, [], [{
        type: 'visit', title: visit.entry.title, content: visit.entry.content, date: new Date(date),
        id: visit.entryAttempt, patientId: visit.patientId, metadata, createdAt: new Date(date), updatedAt: new Date(date),
    }]);
    assert.deepEqual(provenance.sources('exemption', exemptionId)[0], { kind: 'valutazione', entryId: visit.entryAttempt });
});

test('richiami derivati dal testo sul confine reale: riga riscritta, cancellata, a mano, due dosi stessa data ed elenco puntato', async () => {
    const { clinicalRichTextToPlainText } = await import('./clinical-rich-text.ts');
    const { derivedCheckupId, deriveVaccinationCheckups, formatVaccinationLine, vaccinationCheckupDateIso, vaccinationCheckupNote } = await import('./vaccination-line.ts');

    const commitFromHtml = async (html: string) => {
        const visit = await draft();
        visit.entry.content = html;
        const derived = deriveVaccinationCheckups(clinicalRichTextToPlainText(html));
        visit.items = derived.map((item, index) => ({
            id: derivedCheckupId(visit.entryAttempt, index),
            kind: 'checkup',
            title: item.title,
            date: vaccinationCheckupDateIso(item.followUpDate),
            notes: vaccinationCheckupNote(visit.entry.date, item.dose),
        }));
        const command = await prepare(visit);
        const first = await send(visit.patientId, command);
        assert.equal(first.status, 200);
        const retry = await send(visit.patientId, command);
        assert.equal(retry.status, 200);
        return db.select().from(checkups).where(eq(checkups.patientId, visit.patientId)).all();
    };

    const initialLine = formatVaccinationLine({ vaccine: 'herpes zoster', dose: '1', followUpDate: '2027-02-28' });
    const rewrittenHtml = `<p>${initialLine.replace('28/02/2027', '15/03/2027')}</p>`;
    const rewrittenRows = await commitFromHtml(rewrittenHtml);
    assert.equal(rewrittenRows.length, 1);
    assert.equal(rewrittenRows[0]!.date.toISOString(), vaccinationCheckupDateIso('2027-03-15'));

    const deletedRows = await commitFromHtml('<p>Visita di controllo senza vaccinazioni.</p>');
    assert.equal(deletedRows.length, 0);

    const manualRows = await commitFromHtml('<p>Vaccinazione: antinfluenzale; richiamo dal 1/3/2027</p>');
    assert.equal(manualRows.length, 1);
    assert.equal(manualRows[0]!.title, 'Richiamo vaccino: antinfluenzale');
    assert.equal(manualRows[0]!.date.toISOString(), vaccinationCheckupDateIso('2027-03-01'));

    const twoDosesRows = await commitFromHtml(
        '<p>Vaccinazione: herpes zoster; dose 1; richiamo dal 28/02/2027</p><p>Vaccinazione: herpes zoster; dose 2; richiamo dal 28/02/2027</p>',
    );
    assert.equal(twoDosesRows.length, 2);
    const decodedNotes = (await Promise.all(twoDosesRows.map(row => open(row.notes!)))).sort();
    assert.deepEqual(decodedNotes, ['Dopo la dose 1 del 01/02/2026', 'Dopo la dose 2 del 01/02/2026']);

    const bulletRows = await commitFromHtml('<ul><li><strong>Vaccinazione: anti-RSV; dose 1; richiamo dal 5/4/2027</strong></li></ul>');
    assert.equal(bulletRows.length, 1);
    assert.equal(bulletRows[0]!.title, 'Richiamo vaccino: anti-RSV');
    assert.equal(bulletRows[0]!.date.toISOString(), vaccinationCheckupDateIso('2027-04-05'));
});

test('richiamo vaccinale nel salvataggio unico: atomico su guasto, idempotente su ripetizione e protetto su data, cestino e permessi', async () => {
    const visit = await draft();
    const checkupId = randomUUID();
    const followUpIso = '2027-02-28T08:00:00.000Z';
    visit.entry.content = 'Vaccinazione: herpes zoster; dose 1; lotto PROVA1; sede deltoide sinistro; richiamo dal 28/02/2027';
    visit.items = [{
        id: checkupId,
        kind: 'checkup',
        date: followUpIso,
        title: 'Richiamo vaccino: herpes zoster',
        notes: 'Dopo la dose 1 del 01/02/2026',
    }];
    const command = await prepare(visit);
    const { patientId, entryAttempt } = command;
    const before = snapshot(patientId);

    for (const badDate of ['2027-02-31T08:00:00.000Z', 'non-valida']) {
        const invalid = structuredClone(command);
        const first = invalid.items[0];
        if (first && first.kind === 'checkup') first.date = badDate;
        const res = await send(patientId, invalid);
        assert.equal(res.status, 400);
        assert.equal((await res.json()).code, 'VISIT_INPUT_INVALID');
        assert.deepEqual(snapshot(patientId), before);
    }
    const unsealedNotes = structuredClone(command);
    if (unsealedNotes.items[0] && unsealedNotes.items[0].kind === 'checkup') unsealedNotes.items[0].notes = 'Dopo la dose 1';
    assert.equal((await send(patientId, unsealedNotes)).status, 400);
    assert.deepEqual(snapshot(patientId), before);

    http.cookies.delete('mediflow_session');
    try { assert.equal((await send(patientId, command)).status, 401); } finally { login(); }
    assert.deepEqual(snapshot(patientId), before);

    const reader = { id: randomUUID(), username: randomUUID(), role: 'reader' };
    db.insert(users).values({ ...reader, passwordHash: 'synthetic', salt: 'synthetic', encryptedMasterKey: 'synthetic' }).run();
    const readerSession = issueSyntheticWebSessionContext(reader, 'visit-checkup-reader');
    http.cookies.set('mediflow_session', readerSession.session.id);
    http.cookies.set('mediflow_auth_control', readerSession.controlId);
    try { assert.equal((await send(patientId, command)).status, 403); } finally { retireSyntheticWebSession(readerSession.session); login(); }
    assert.deepEqual(snapshot(patientId), before);

    assert.equal((await send(patientId, command, { origin: 'http://127.0.0.1:38001' })).status, 403);
    assert.deepEqual(snapshot(patientId), before);

    sqlite.exec("CREATE TRIGGER synthetic_checkup_abort BEFORE INSERT ON checkups BEGIN SELECT RAISE(ABORT, 'checkup_fault'); END");
    try {
        assert.equal((await send(patientId, command)).status, 500);
        assert.deepEqual(snapshot(patientId), before);
    } finally { sqlite.exec('DROP TRIGGER synthetic_checkup_abort'); }

    sqlite.exec("CREATE TRIGGER synthetic_checkup_ignore BEFORE INSERT ON checkups BEGIN SELECT RAISE(IGNORE); END");
    try {
        assert.equal((await send(patientId, command)).status, 500);
        assert.deepEqual(snapshot(patientId), before);
    } finally { sqlite.exec('DROP TRIGGER synthetic_checkup_ignore'); }

    const responses = await Promise.all([send(patientId, command), send(patientId, command)]);
    assert.deepEqual(responses.map(res => res.status), [200, 200]);
    const [receipt, duplicate] = await Promise.all(responses.map(res => res.json()));
    assert.deepEqual(duplicate, receipt);
    assert.deepEqual(receipt.items, [{ kind: 'checkup', id: checkupId, sourceEntryId: entryAttempt }]);

    const savedEntries = db.select().from(entries).where(eq(entries.patientId, patientId)).all();
    assert.equal(savedEntries.length, 1);
    assert.equal(await open(savedEntries[0]!.content), visit.entry.content);
    const savedCheckups = db.select().from(checkups).where(eq(checkups.patientId, patientId)).all();
    assert.equal(savedCheckups.length, 1);
    assert.equal(savedCheckups[0]!.id, checkupId);
    assert.equal(savedCheckups[0]!.title, 'Richiamo vaccino: herpes zoster');
    assert.equal(savedCheckups[0]!.date.toISOString(), followUpIso);
    assert.equal(savedCheckups[0]!.status, 'pending');
    assert.equal(savedCheckups[0]!.source, 'manual');
    assert.equal(savedCheckups[0]!.version, 1);
    assert.equal(await open(savedCheckups[0]!.notes!), 'Dopo la dose 1 del 01/02/2026');
    const metadata = await open(savedEntries[0]!.metadata!);
    assert.ok(isRecord(metadata));
    const { documentProvenance } = await import('./patient-summary-provenance.ts');
    const provenance = documentProvenance(patientId, [], [{
        type: 'visit', title: visit.entry.title, content: visit.entry.content, date: new Date(date),
        id: entryAttempt, patientId, metadata, createdAt: new Date(date), updatedAt: new Date(date),
    }]);
    assert.equal(provenance.acts.size, 0);

    const audit = db.select().from(auditEvents).where(eq(auditEvents.requestId, entryAttempt)).all();
    assert.equal(audit.length, 1);
    assert.ok(audit[0]!.redactedMetadata?.includes('checkup:' + checkupId));
    assert.doesNotMatch(audit[0]!.redactedMetadata ?? '', /herpes zoster|PROVA1|Dopo la dose/);

    const after = snapshot(patientId);
    const reusedCheckup = { ...command, expectedVersion: receipt.patientVersion, entryAttempt: randomUUID() };
    assert.equal((await send(patientId, reusedCheckup)).status, 409);
    assert.deepEqual(snapshot(patientId), after);

    db.update(patients).set({ deletedAt: new Date() }).where(eq(patients.id, patientId)).run();
    const trashed = snapshot(patientId);
    const trashedCommand = await prepareVisitCommit({
        ...visit,
        entryAttempt: randomUUID(),
        expectedVersion: receipt.patientVersion,
        items: [{ id: randomUUID(), kind: 'checkup', date: followUpIso, title: 'Richiamo vaccino: herpes zoster', notes: 'Dopo la dose 2 del 01/02/2026' }],
    }, { id: patientId, version: receipt.patientVersion, diagnoses: [legacyDiagnosis], exemptions: ['PRE'] }, seal);
    assert.equal((await send(patientId, trashedCommand)).status, 404);
    assert.deepEqual(snapshot(patientId), trashed);

    db.update(patients).set({ deletedAt: null }).where(eq(patients.id, patientId)).run();
    assert.equal(sqlite.pragma('user_version', { simple: true }), 20);
    const { GET: exportBackup } = await import('../app/api/system/backup-restore/route.ts');
    const { parseBackupArtifact } = await import('./backup-artifact.ts');
    const { restoreBackupArtifact } = await import('./backup-restore-executor.ts');
    const backupRes = await exportBackup();
    assert.equal(backupRes.status, 200);
    const artifact = await parseBackupArtifact(await backupRes.json());
    db.delete(checkups).where(eq(checkups.patientId, patientId)).run();
    db.delete(entries).where(eq(entries.patientId, patientId)).run();
    assert.equal(db.select().from(checkups).where(eq(checkups.patientId, patientId)).all().length, 0);
    restoreBackupArtifact(artifact, () => true);
    const restoredCheckup = db.select().from(checkups).where(eq(checkups.id, checkupId)).get();
    assert.equal(restoredCheckup?.title, 'Richiamo vaccino: herpes zoster');
    assert.equal(restoredCheckup?.date.toISOString(), followUpIso);
    assert.equal(await open(restoredCheckup!.notes!), 'Dopo la dose 1 del 01/02/2026');
    const restoredEntry = db.select().from(entries).where(eq(entries.id, entryAttempt)).get();
    assert.equal(await open(restoredEntry!.content), visit.entry.content);
});
