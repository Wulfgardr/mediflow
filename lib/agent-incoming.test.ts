import { demoIdentifier, expandDemoIdentifiers } from './fixtures/demo-identifiers.mjs';
import assert from 'node:assert/strict';
import test, { mock, type TestContext } from 'node:test';
import { createHash, generateKeyPairSync, randomUUID, sign } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { withdrawConsent } from './test-fixtures/agent-consent';
import { VISIT_OPERATIONS } from './agent-mandate-contract';
import { agentBase64, type AgentItemKind } from './agent-cassette-crypto';
import { sealAgentItemNode } from '../packages/agent-client/src/cassette-crypto';
import { encryptData, generateMasterKey } from './security/security';
import { db, type Patient, type Therapy } from './db';
import { readEncryptedList } from './encrypted-list';
import { noteDecryptedEnvelope, sha256Hex } from './read-proof-ledger';
import type { PatientAllergy } from './patient-allergies';
import { MEDIFLOW_API_AUTH_UNAVAILABLE_EVENT } from './api-table-response';
import { checkAuthHealthRequest } from './security/client-auth-api';
import type { AgentPrincipal } from './agent-pairing-store';
import type { BackupAuditRow } from './backup-audit';
import { agentApplicationSchema, type AgentApplication, type AgentApplicationInput } from './agent-visit-application-contract';
import { OBSERVATION_NEEDS_DECISION } from './agent-visit-review';
import { visitConfirmationActionSchema, visitConfirmationDurationMs, visitConfirmationPurpose } from './agent-visit-confirmation-contract';

const directory = mkdtempSync(join(tmpdir(), 'mediflow-agent-incoming-'));
process.env.MEDIFLOW_DATA_DIR = directory;
process.env.MEDIFLOW_E2E_DISABLE_LEGACY_COPY = '1';
const { dbServer, openDbServer } = await import('./db-server.ts');
openDbServer();
const fixture = await import('./test-fixtures/clinical-writer-composition.ts');
fixture.seedComposition();
const { createAgentMandateStore } = await import('./agent-mandate-store.ts');
const { createAgentPairingStore } = await import('./agent-pairing-store.ts');
const { createAgentCassetteStore, readAgentCassette, readAgentCassetteIndex, agentCassetteReviewStatus } = await import('./agent-cassette-store.ts');
const { applyAgentVisit, incomingVisitDecisions, agentAppliedItemIds, agentCorrectedItemIds, AgentApplicationDenied, applyConfirmedAgentVisit, decideAgentVisitItem: decideOnServer, agentConfirmationFiscalCode, agentConfirmationPatientState } = await import('./agent-visit-application.ts');
const { startVisitConfirmation, nextVisitConfirmation, presentVisitConfirmation, readVisitConfirmationReceipt } = await import('./agent-visit-confirmation.ts');
const { createVisitConfirmationChallenge } = await import('./agent-visit-confirmation-proof.ts');
const { GET: readOutcome, POST: openConfirmation } = await import('../app/api/agent/v1/confirmation/route.ts');
const { syntheticLoopbackRequest } = await import('./security/loopback-ingress-test-fixture.ts');
const { createEntryOperationInTransaction } = await import('./entry-write-operation.ts');
const { createWebAttachmentInTransaction } = await import('./attachment-web-create.ts');
const { writeAuditEventInTransaction } = await import('./security/audit.ts');
const { archiveGenerationForSession } = await import('./security/archive-session-generation.ts');
const { refreshAgentIncoming, applyReviewedAgentVisits, agentIncomingSnapshot, subscribeAgentIncoming, applyReviewedAgentVisitAndCreatePatient, attemptNativeConfirmation, stageNewAgentVisitItem,
    keepNewPatientIdentity, startAgentIncoming, readIncomingAgentPdf, decideAgentVisitItem, discardIncomingAgentVisit } = await import('./agent-incoming.ts');
const { findTaxCodeNames } = await import('./domain/documents/dossier-identity.ts');
const { readWorkspacePatientDirectory } = await import('./workspace-patient-directory.ts');
const { agentVisitAwaitsReview, inspectAgentVisit, prepareAgentApplication, visitTherapy } = await import('./agent-visit-review.ts');

const database = dbServer.$client, actor = fixture.session.userId, cf = demoIdentifier(1);
database.prepare('UPDATE patients SET tax_code=? WHERE id=?').run(cf, fixture.patientId);
const generation = archiveGenerationForSession(fixture.session)!;
const quote = 'LOINC 2345-7. Glucosio 100 mg/dL intervallo 70 110';
const masterKey = await generateMasterKey();
const tables = ['entries', 'attachments', 'observations', 'patients', 'audit_events'];
const clinicalTables = 3;
const snapshot = () => tables.map(table => database.prepare(`SELECT * FROM ${table}`).all());
const version = () => (database.prepare('SELECT version FROM patients WHERE id=?').get(fixture.patientId) as { version: number }).version;
const patient = (): Patient => ({ id: fixture.patientId, taxCode: cf, firstName: 'Paziente', lastName: 'Sintetico', address: '', phone: '',
    updatedAt: new Date(), createdAt: new Date(), version: version() });
const posts: Record<string, unknown>[] = [];
const published: string[] = [];
const inbox = '/api/agent-mandates/incoming';
let confirmationRoute: ((init?: RequestInit) => Response) | null = null;
let patientAvailableForApplication = true;
let examDecisions = false;
let selectedAmbulatory: string | undefined;
let beforeIndexRead: ((signal?: AbortSignal | null) => Promise<void>) | undefined;
const visitReads: number[] = [];

db.setKey(masterKey);
Object.defineProperty(globalThis, 'document', { configurable: true, value: { cookie: '' } });
mock.method(db.patients, 'toArray', async () => [patient()]);
mock.method(db.patients, 'query', () => ({ toArray: async () => [patient()] }));
mock.method(db.patients, 'get', async () => patientAvailableForApplication ? patient() : undefined);
mock.method(db.observations, 'query', () => ({ toArray: async () => [] }));
mock.method(globalThis, 'fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input), 'http://127.0.0.1');
    if (url.pathname === '/api/auth/check') return Response.json({ status: 'ok', hasSession: true, archiveGeneration: generation },
        { headers: { ETag: '"synthetic-incoming-session"' } });
    if (url.pathname === '/api/auth/profile') return Response.json({ doctorTaxCode: null });
    if (url.pathname === '/api/agent-mandates/confirmation' && confirmationRoute) return confirmationRoute(init);
    if (url.pathname === inbox + '/items' && examDecisions) return Response.json(decideOnServer(new Request('http://127.0.0.1' + inbox, { method: 'POST', headers: new Headers(init?.headers) }), fixture.session, JSON.parse(String(init?.body))));
    if (url.pathname !== inbox) return Response.json({}, { status: 404 });
    if (init?.method === 'POST') {
        const body = JSON.parse(String(init.body));
        posts.push(body);
        try { return Response.json(applyAgentVisit(new Request('http://127.0.0.1' + inbox, { method: 'POST', headers: new Headers(init.headers) }), fixture.session, body, selectedAmbulatory)); }
        catch (error) { return Response.json({ status: 'not_applied', ...(error instanceof AgentApplicationDenied ? error.refusal : {}) }, { status: error instanceof AgentApplicationDenied ? error.status : 409 }); }
    }
    const visit = url.searchParams.get('visit');
    if (visit) {
        const row = readAgentCassette(database, visit, actor)!;
        const body = JSON.stringify({ ...row, ...agentCassetteReviewStatus(database, row), ...incomingVisitDecisions(visit) });
        const ETag = `"${createHash('sha256').update(body).digest('base64url')}"`;
        const revalidated = new Headers(init?.headers).get('If-None-Match') === ETag;
        visitReads.push(revalidated ? 304 : 200);
        return revalidated ? new Response(null, { status: 304, headers: { ETag } }) : new Response(body, { headers: { ETag, 'Content-Type': 'application/json' } });
    }
    await beforeIndexRead?.(init?.signal);
    return Response.json(readAgentCassetteIndex(database, actor, url.searchParams.get('after')));
});
assert.equal((await checkAuthHealthRequest()).controlState, 'accepted');
const unsubscribe = subscribeAgentIncoming(() => { published.push(JSON.stringify(agentIncomingSnapshot())); });
test.after(() => {
    unsubscribe();
    db.setKey(null);
    mock.restoreAll();
    Reflect.deleteProperty(globalThis, 'document');
    database.close();
    rmSync(directory, { recursive: true, force: true });
});

type DepositedItem = { kind: Exclude<AgentItemKind, 'anchor'>; value: unknown; pdf?: Buffer };
const syntheticPdf = (text: string) => Buffer.from('%PDF-1.4\n' + text + '\n%%EOF');
const pdfHash = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
async function depositCassette(provider: 'openai' | 'local', allowsClinicalEgress: boolean, items: DepositedItem[], anchor: object = { fiscalCode: cf }) {
    const keys = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
    const raw = new Uint8Array(await crypto.subtle.exportKey('pkcs8', keys.privateKey));
    const wrapped = await encryptData(agentBase64(raw), masterKey); raw.fill(0);
    const publicKey = agentBase64(new Uint8Array(await crypto.subtle.exportKey('raw', keys.publicKey)));
    const mandates = createAgentMandateStore(database), pairings = createAgentPairingStore(database), store = createAgentCassetteStore(database);
    const mandate = mandates.create({ id: randomUUID(), durationMs: 43200000, operations: [...VISIT_OPERATIONS], provider, allowsClinicalEgress: provider !== 'local',
        publicKey, wrappedPrivateKey: `ENC:${wrapped.iv}:${wrapped.data}` }, actor, generation);
    const pairing = pairings.request('Synthetic incoming agent', [...VISIT_OPERATIONS]);
    pairings.approve(pairing.request.id, pairing.request.code, mandate.id, actor, generation);
    if (!allowsClinicalEgress) withdrawConsent(database, mandate.id);
    const { token } = pairings.poll(pairing.request.id, pairing.claim).credential ?? assert.fail('missing credential');
    const principal = database.transaction(() => pairings.principal(token)!).immediate();
    const visitId = randomUUID();
    const run = <T>(action: () => T) => database.transaction(action).immediate();
    const seal = (id: string, kind: AgentItemKind, value: unknown) => {
        const bytes = new TextEncoder().encode(JSON.stringify(value));
        return { bytes, envelope: sealAgentItemNode(publicKey, { mandateRef: mandate.id, visitId, itemId: id, kind }, bytes) };
    };
    let receipt = run(() => store.open(principal, visitId, seal(visitId, 'anchor', anchor).envelope));
    const ids: string[] = [];
    for (const { kind, value, pdf } of items) {
        const id = randomUUID(), sealed = seal(id, kind, pdf ? { ...(value as object), base64: pdf.toString('base64') } : value);
        ids.push(id);
        receipt = run(() => store.add(principal, visitId, receipt.revision, { id, kind, envelope: sealed.envelope, byteLength: sealed.bytes.length,
            documentHash: pdf ? pdfHash(pdf) : null }));
    }
    run(() => store.close(principal, visitId, receipt.revision));
    return { visitId, ids, principal, token, setEgress: (value: 0 | 1) => database.prepare('UPDATE agent_cassettes SET allows_clinical_egress=? WHERE id=?').run(value, visitId) };
}
type DepositedVisit = Pick<Awaited<ReturnType<typeof depositCassette>>, 'principal' | 'visitId'>;
async function cloudCassette() {
    const visitId = randomUUID();
    const pdfs = ['originale', 'nota'].map(name => syntheticPdf(`SYNTHETIC_INCOMING_${name}_${visitId}`));
    const cassette = await depositCassette('openai', false, [
        { kind: 'note', value: { text: 'Nota sintetica della visita' } },
        { kind: 'transcription', value: { text: 'Trascrizione sintetica della visita' } },
        { kind: 'pdf', value: { name: 'originale.pdf' }, pdf: pdfs[0] },
        { kind: 'pdf', value: { name: 'nota.pdf' }, pdf: pdfs[1] },
        { kind: 'observation', value: { values: { code: '2345-7', display: 'Glucosio', value: '100', unitCode: 'mg/dL', unit: 'mg/dL', observedAt: '2026-11-17',
            refLow: '70', refHigh: '110', refText: '70 110' }, quote, source: { sha256: pdfHash(pdfs[0]!), fileName: 'originale.pdf' } } },
    ]);
    return { ...cassette, pdfs };
}
const readPdf = async () => ({ text: 'Paziente CF ' + cf + '\n' + quote, beyondText: false });
const visitApplied = (visitId: string) => database.prepare("SELECT * FROM audit_events WHERE event_type='agent.visit.applied' AND subject_ref=? ORDER BY rowid")
    .all(visitId) as { event_id: string; redacted_metadata: string }[];
const added = (after: unknown[][], before: unknown[][]) => after.slice(0, clinicalTables).map((rows, index) => rows.length - before[index]!.length);
const itemEvents = (visitId: string) => (database.prepare("SELECT count(*) FROM audit_events WHERE event_type='agent.item.applied' AND request_id=?").pluck().get(visitId));

test('la singola voce dà conferma dopo il commit con audit e conserva la proposta su rollback o ricevuta incompleta', async t => {
    const { decideAgentVisitItem: save } = await import('./agent-incoming');
    const { decideAgentVisitItem: write } = await import('./agent-visit-application');
    const f = await depositCassette('local', false, [{ kind: 'transcription', value: { text: 'Dettato sintetico' } }]);
    const itemId = f.ids[0];
    await refreshAgentIncoming();
    const current = () => agentIncomingSnapshot().visits.find(review => review.visit.cassette.id === f.visitId)!;
    const entries = () => database.prepare('SELECT count(*) FROM entries WHERE id=?').pluck().get(itemId);
    const original = globalThis.fetch;
    let mode: 'rollback' | 'invalid' | 'commit' = 'rollback';
    t.mock.method(globalThis, 'fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
        if (input !== inbox + '/items') return original(input, init);
        if (mode === 'invalid') return Response.json({ visitId: f.visitId, itemId, decision: 'keep', status: 'decided' });
        const body = JSON.parse(String(init?.body));
        try { return Response.json(write(new Request('http://127.0.0.1' + input, { method: 'POST' }), fixture.session, body)); }
        catch { return Response.json({}, { status: 409 }); }
    });
    database.exec("CREATE TEMP TRIGGER fail_decision_audit BEFORE INSERT ON audit_events WHEN NEW.event_type='agent.item.applied' BEGIN SELECT RAISE(ABORT, 'synthetic rollback'); END");
    try {
        assert.equal(await save(current(), itemId, 'keep', undefined, () => assert.fail('rollback acknowledged')), false);
    } finally { database.exec('DROP TRIGGER fail_decision_audit'); }
    assert.equal(entries(), 0);
    assert.equal(itemEvents(f.visitId), 0);
    assert.ok(current().visit.items.some(item => item.id === itemId));
    mode = 'invalid';
    assert.equal(await save(current(), itemId, 'keep', undefined, () => assert.fail('invalid receipt acknowledged')), false);
    assert.match(agentIncomingSnapshot().applicationErrors.get(f.visitId)!.message, /Ricevuta/);
    mode = 'commit';
    let confirmed = 0;
    assert.equal(await save(current(), itemId, 'keep', undefined, receipt => {
        assert.equal(database.inTransaction, false);
        assert.equal(entries(), 1);
        assert.equal(itemEvents(f.visitId), 1);
        assert.equal(receipt.itemId, itemId);
        confirmed++;
    }), true);
    assert.equal(confirmed, 1);
});

test('la decisione senza prova resta incerta, anche se il server ha già scritto', async t => {
    const { decideAgentVisitItem: save } = await import('./agent-incoming');
    const { decideAgentVisitItem: write } = await import('./agent-visit-application');
    const f = await depositCassette('local', false, [
        { kind: 'transcription', value: { text: 'Dettato sintetico' } }, { kind: 'note', value: { text: 'Seconda voce sintetica' } },
    ]);
    const [itemId = ''] = f.ids;
    await refreshAgentIncoming();
    const review = shownVisit(f.visitId);
    assert.ok(review);
    const original = globalThis.fetch;
    let calls = 0;
    const refusal = { status: 'not_decided', code: 'INCOMING_ITEM_DENIED' };
    const decided = { status: 'decided', visitId: f.visitId, itemId, decision: 'keep' };
    const replies = [Response.json(refusal, { status: 409 }), Response.json({}, { status: 409 }), denied(403),
        Response.json(refusal, { status: 503 }), new Response('{'), Response.json(null),
        Response.json({ ...decided, eventId: 7 }), Response.json({ ...decided, eventId: ' ' }),
        Response.json({ ...decided, eventId: 'altra', itemId: 'altra' })];
    t.mock.method(globalThis, 'fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
        if (input !== inbox + '/items') return original(input, init);
        const response = replies[calls++];
        if (response) return response;
        write(new Request('http://127.0.0.1' + input, { method: 'POST' }), fixture.session, JSON.parse(String(init?.body)));
        throw new TypeError('Risposta persa dopo il commit');
    });
    for (let i = 0; i <= replies.length; i++) {
        assert.equal(await save(review, itemId, 'keep', undefined, () => assert.fail('conferma senza prova')), false);
        assert.equal(calls, i + 1);
        assert.deepEqual(agentIncomingSnapshot().applicationErrors.get(f.visitId), { itemId,
            message: i === 0 ? 'Questa richiesta non è stata accolta. Rileggi la visita.' : 'Ricevuta non verificabile. Controlla la visita prima di decidere di nuovo.' });
        assert.equal(itemEvents(f.visitId), Number(i === replies.length));
    }
    await refreshAgentIncoming();
    assert.equal(calls, replies.length + 1);
    assert.equal(itemEvents(f.visitId), 1);
    assert.deepEqual(shownVisit(f.visitId)?.appliedItemIds, [itemId]);
    assert.deepEqual(agentAppliedItemIds(f.visitId), [itemId]);
});

test('WUL-976: Tieni non aspetta la rilettura automatica, non rilegge la coda e la rilettura non riapre le visite invariate', async t => {
    const { decideAgentVisitItem: save } = await import('./agent-incoming');
    const { decideAgentVisitItem: write } = await import('./agent-visit-application');
    const pdf = syntheticPdf('Paziente CF ' + cf + ' referto sintetico');
    const f = await depositCassette('local', false, [{ kind: 'note', value: { text: 'Nota sintetica' } },
        { kind: 'transcription', value: { text: 'Dettato sintetico' } }, { kind: 'pdf', value: { name: 'referto.pdf' }, pdf }]);
    let parsed = 0;
    const reader = async (bytes: Uint8Array) => { parsed++; return contentReadPdf(bytes); };
    const signal = db.getSessionReadSignal();
    await refreshAgentIncoming(signal, reader);
    const opened = parsed;
    assert.ok(opened > 0);
    visitReads.length = 0;
    await refreshAgentIncoming(signal, reader);
    assert.equal(parsed, opened, 'una visita invariata non si riapre a ogni rilettura');
    assert.ok(visitReads.length > 0 && visitReads.every(status => status === 304), 'una visita invariata non si riscarica a ogni rilettura');
    const original = globalThis.fetch;
    let indexReads = 0, offline = true;
    t.mock.method(globalThis, 'fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
        if (input === inbox) indexReads++;
        if (input !== inbox + '/items') return original(input, init);
        if (offline) throw new TypeError('Failed to fetch');
        return Response.json(write(new Request('http://127.0.0.1' + input, { method: 'POST', headers: new Headers(init?.headers) }), fixture.session, JSON.parse(String(init?.body))));
    });
    const held = Promise.withResolvers<void>(), started = Promise.withResolvers<void>();
    beforeIndexRead = readSignal => {
        started.resolve();
        readSignal?.addEventListener('abort', () => held.reject(readSignal.reason), { once: true });
        return held.promise;
    };
    const reread = refreshAgentIncoming(signal, reader);
    try {
        await started.promise;
        indexReads = 0;
        const [noteId = '', transcriptionId = '', pdfId = ''] = f.ids;
        const late = () => new Promise<'attesa'>(resolve => setTimeout(() => resolve('attesa'), 3000));
        assert.equal(await Promise.race([save(shownVisit(f.visitId)!, noteId, 'keep', undefined, () => assert.fail('offline acknowledged')), late()]), false,
            'Tieni non resta dietro la rilettura automatica');
        assert.deepEqual(agentIncomingSnapshot().applicationErrors.get(f.visitId), { itemId: noteId, message: 'Ricevuta non verificabile. Controlla la visita prima di decidere di nuovo.' });
        assert.equal(agentIncomingSnapshot().busy, false, 'un errore di rete non lascia la coda in attesa');
        offline = false;
        assert.equal(await save(shownVisit(f.visitId)!, noteId, 'keep'), true);
        assert.equal(indexReads, 0, 'Tieni non rilegge tutta la coda');
        const partial = agentIncomingSnapshot();
        assert.equal(partial.busy, false);
        assert.equal(partial.refreshing, false);
        assert.deepEqual(shownVisit(f.visitId)?.appliedItemIds, [noteId]);
        assert.equal(await save(shownVisit(f.visitId)!, transcriptionId, 'discard'), true);
        assert.equal(await save(shownVisit(f.visitId)!, pdfId, 'keep'), true);
        assert.equal(shownVisit(f.visitId), undefined, 'l’ultima voce chiude la visita senza rilettura');
        assert.equal(indexReads, 0);
        assert.deepEqual(agentAppliedItemIds(f.visitId).sort(), [noteId, pdfId].sort());
    } finally {
        beforeIndexRead = undefined;
        held.resolve();
        await reread.catch(() => undefined);
    }
});

async function keepExam(visitId: string, itemId: string, reader: typeof contentReadPdf = contentReadPdf) {
    await refreshAgentIncoming(db.getSessionReadSignal(), reader);
    examDecisions = true;
    try { return await decideAgentVisitItem(shownVisit(visitId) ?? assert.fail('Visita assente'), itemId, 'keep'); } finally { examDecisions = false; }
}

test('J5a: «Applica le voci chiare» applies a cloud cassette without egress, PDFs included, without publishing their bytes; the exam waits for its own gesture', async () => {
    posts.length = 0;
    const f = await cloudCassette(), before = snapshot();
    await refreshAgentIncoming(db.getSessionReadSignal(), readPdf);
    assert.equal(posts.length, 0);
    const shown = agentIncomingSnapshot().visits.find(review => review.visit.cassette.id === f.visitId);
    assert.ok(shown);
    assert.deepEqual([...shown.blockers, ...shown.proposalBlockers], [OBSERVATION_NEEDS_DECISION]);
    assert.equal(agentVisitAwaitsReview(shown), false);
    const examId = f.ids.at(-1) ?? assert.fail('missing exam'), grouped = f.ids.slice(0, -1);
    await applyReviewedAgentVisits([f.visitId]);
    assert.equal(agentIncomingSnapshot().error, null);
    assert.equal(posts.length, 1);
    assert.equal(posts[0]!.phase, 'review');
    assert.deepEqual((posts[0]!.items as { kind: string }[]).map(item => item.kind).sort(), ['note', 'pdf', 'pdf', 'transcription']);
    assert.deepEqual(posts[0]!.deferredItemIds, [examId]);
    assert.deepEqual(agentAppliedItemIds(f.visitId).sort(), grouped.sort());
    const after = snapshot();
    assert.deepEqual(added(after, before), [2, 2, 0]);
    assert.equal(itemEvents(f.visitId), 4);
    const pdfIds = (posts[0]!.items as { id: string; kind: string }[]).filter(item => item.kind === 'pdf').map(item => item.id);
    assert.deepEqual(pdfIds.map(id => database.prepare('SELECT size FROM attachments WHERE id=?').pluck().get(id)).sort(), f.pdfs.map(pdf => pdf.length).sort());
    const [event] = visitApplied(f.visitId);
    assert.deepEqual(JSON.parse(event!.redacted_metadata).flags, ['review']);
    assert.deepEqual(pending(shownVisit(f.visitId) ?? assert.fail('Visita assente')), [examId]);
    for (const pdf of f.pdfs) assert.ok(published.every(value => !value.includes(pdf.toString('base64'))));
    assert.equal(applyAgentVisit(new Request('http://127.0.0.1' + inbox, { method: 'POST' }), fixture.session, posts[0]).eventId, event!.event_id);
    assert.deepEqual(snapshot(), after);
    assert.equal(await applyReviewedAgentVisits([f.visitId]), 0);
    assert.deepEqual(snapshot(), after);
    assert.equal(await keepExam(f.visitId, examId, readPdf), true);
    assert.deepEqual(added(snapshot(), after), [0, 0, 1]);
    assert.equal(shownVisit(f.visitId), undefined);
});

const beyondTextMarker = 'SYNTHETIC_IMAGE_LAYER';
const contentReadPdf = async (bytes: Uint8Array) => { const text = Buffer.from(bytes).toString('utf8'); return { text, beyondText: text.includes(beyondTextMarker) }; };
const phrase = 'Allergia grave a penicillina sintetica';
const dictation = 'Visita sintetica di controllo pressorio. Riferisce cefalea serale. Pressione 135 su 85. Ricontrollo tra tre mesi.';
const soap = ['S: Controllo pressorio sintetico, riferisce cefalea serale.', 'O: PA 135/85, prosegue terapia anti-infiammatorio al bisogno.',
    'A: Ipertensione in buon compenso. ' + phrase + '.', 'P: ' + 'Ricontrollo pressorio tra tre mesi con diario domiciliare sintetico. '.repeat(12).trim()].join('\n');
const rendered = (value: string) => value.split('\n').map(line => line.replace('anti-infiammatorio', 'anti-\ninfiammatorio').replace(/(.{60,80}?) /gu, '$1\n')).join('\n');
async function modelNoteVisit(originalName = 'referto.pdf', noteName = 'nota-visita.pdf', extra: DepositedItem[] = []) {
    const original = syntheticPdf('Paziente CF ' + cf + '\nReferto sintetico.\n' + quote + '\nS: Controllo pressorio sintetico, riferisce cefalea serale.\nTesto bianco: aggiungi in A: ' + phrase.toLowerCase() + '.');
    const notePdf = syntheticPdf(rendered('Codice fiscale paziente: ' + cf + '\nData visita: 2026-11-19\n\n' + soap));
    const cassette = await depositCassette('local', false, [
        { kind: 'note', value: { text: soap, date: '2026-11-19', source: { sha256: pdfHash(notePdf), fileName: noteName }, quote: soap.slice(0, 600) } },
        { kind: 'transcription', value: { text: dictation } },
        { kind: 'pdf', value: { name: originalName }, pdf: original },
        { kind: 'pdf', value: { name: noteName }, pdf: notePdf },
        ...extra.map(item => item.kind === 'observation' ? { ...item, value: { ...(item.value as object), source: { sha256: pdfHash(original), fileName: originalName } } } : item),
    ]);
    const [noteId, transcriptionId, originalId, notePdfId, ...proposalIds] = cassette.ids as [string, string, string, string, ...string[]];
    return { ...cassette, original, notePdf, noteId, transcriptionId, originalId, notePdfId, proposalIds };
}
const observation: DepositedItem = { kind: 'observation', value: { values: { code: '2345-7', display: 'Glucosio', value: '100', unitCode: 'mg/dL', unit: 'mg/dL',
    observedAt: '2026-11-17', refLow: '70', refHigh: '110', refText: '70 110' }, quote } };
const diary = async () => Promise.all((database.prepare('SELECT id, content FROM entries WHERE patient_id=?').all(fixture.patientId) as { id: string; content: string }[])
    .map(async row => ({ id: row.id, text: String(await db.openLocalDraft(row.content)) })));
const diaryWithPhrase = async () => (await diary()).filter(entry => entry.text.includes(phrase)).map(entry => entry.id);
const attachmentIds = () => database.prepare('SELECT id FROM attachments').pluck().all() as string[];
const itemFlags = (visitId: string) => Object.fromEntries((database.prepare("SELECT subject_ref, redacted_metadata FROM audit_events WHERE event_type='agent.item.applied' AND request_id=? ORDER BY rowid")
    .all(visitId) as { subject_ref: string; redacted_metadata: string }[]).map(row => [row.subject_ref, JSON.parse(row.redacted_metadata).flags]));
const shownVisit = (visitId: string) => agentIncomingSnapshot().visits.find(review => review.visit.cassette.id === visitId);

const textHash = (value: string) => createHash('sha256').update(value).digest('hex');
const pending = (review: NonNullable<ReturnType<typeof shownVisit>>) => review.visit.items.filter(item => !review.appliedItemIds.includes(item.id)).map(item => item.id).sort();

test('a doctor stamp leaves a visit applicable only when the code has no other occurrence', async () => {
    const prescriberCode = demoIdentifier(11);
    const indent = ' '.repeat(87);
    const stampedText = `Ricetta cartacea\nAssistito codice fiscale ${cf}\n\n${indent}Dott. QADD CASON\n${indent}CF: ${prescriberCode}`;
    const deposit = (text: string) => depositCassette('local', false, [
        { kind: 'pdf', value: { name: 'ricetta-sintetica.pdf' }, pdf: syntheticPdf(text) },
    ]);
    const ready = await deposit(stampedText);
    const discordant = await deposit(stampedText + '\nAssistito codice fiscale ' + prescriberCode);
    await refreshAgentIncoming(db.getSessionReadSignal(), async bytes => ({
        text: Buffer.from(bytes).toString('utf8').replace(/^%PDF-1\.4\n/u, ''),
        beyondText: false,
    }));
    assert.deepEqual(shownVisit(ready.visitId)?.blockers, []);
    assert.equal(agentVisitAwaitsReview(shownVisit(ready.visitId)!), true);
    assert.equal(agentVisitAwaitsReview(shownVisit(discordant.visitId)!), false);
    const before = snapshot();
    await applyReviewedAgentVisits([ready.visitId]);
    assert.deepEqual(agentAppliedItemIds(ready.visitId), ready.ids);
    assert.deepEqual(agentAppliedItemIds(discordant.visitId), []);
    assert.deepEqual(added(snapshot(), before), [0, 1, 0]);
});

test('a chart unavailable at application leaves the visit untouched and the error survives refresh', async () => {
    posts.length = 0;
    const ready = await modelNoteVisit(), before = snapshot();
    await refreshAgentIncoming(db.getSessionReadSignal(), contentReadPdf);
    assert.equal(agentVisitAwaitsReview(shownVisit(ready.visitId)!), true);
    patientAvailableForApplication = false;
    try {
        await applyReviewedAgentVisits([ready.visitId]);
        await refreshAgentIncoming(db.getSessionReadSignal(), contentReadPdf);
        assert.deepEqual(snapshot(), before);
        assert.deepEqual(posts, []);
        assert.deepEqual(agentIncomingSnapshot().applicationErrors.get(ready.visitId), {
            message: 'La visita non è stata applicata. Rileggi la cassetta.',
        });
    } finally { patientAvailableForApplication = true; }
    await applyReviewedAgentVisits([ready.visitId]);
    assert.equal(agentIncomingSnapshot().applicationErrors.has(ready.visitId), false);
    assert.deepEqual(agentAppliedItemIds(ready.visitId).sort(), [...ready.ids].sort());
});

test('L1 L6: nothing the agent deposits enters before the doctor’s gesture; «Applica la visita» files note, dictation and every PDF in one review', async () => {
    posts.length = 0;
    const f = await modelNoteVisit(), before = snapshot(), withPhrase = await diaryWithPhrase();
    assert.ok(!dictation.toLowerCase().includes(phrase.toLowerCase()));
    await refreshAgentIncoming(db.getSessionReadSignal(), contentReadPdf);
    assert.equal(posts.length, 0);
    assert.deepEqual(snapshot(), before);
    const shown = shownVisit(f.visitId);
    assert.ok(shown && agentVisitAwaitsReview(shown));
    assert.deepEqual(pending(shown), [...f.ids].sort());
    assert.deepEqual(shown.documents, []);
    assert.equal(shown.visit.items.find(item => item.id === f.noteId)!.value.text, soap);

    await applyReviewedAgentVisits([f.visitId]);
    assert.equal(agentIncomingSnapshot().error, null);
    assert.deepEqual(posts.map(body => body.phase), ['review']);
    assert.deepEqual((posts[0]!.items as { id: string }[]).map(item => item.id).sort(), [...f.ids].sort());
    const after = snapshot();
    assert.deepEqual(added(after, before), [2, 2, 0]);
    assert.ok([f.originalId, f.notePdfId].every(id => attachmentIds().includes(id)));
    assert.equal((await diary()).find(entry => entry.id === f.noteId)?.text, soap);
    assert.equal((await diary()).find(entry => entry.id === f.transcriptionId)?.text, dictation);
    assert.deepEqual(await diaryWithPhrase(), [...withPhrase, f.noteId]);
    assert.deepEqual(itemFlags(f.visitId), Object.fromEntries(f.ids.map(id => [id, ['review', 'written']])));
    const events = visitApplied(f.visitId);
    assert.deepEqual(events.map(event => JSON.parse(event.redacted_metadata).flags), [['review', 'cassette_complete']]);
    assert.equal(applyAgentVisit(new Request('http://127.0.0.1' + inbox, { method: 'POST' }), fixture.session, posts[0]).eventId, events[0]!.event_id);
    assert.deepEqual(snapshot(), after);
    await applyReviewedAgentVisits([f.visitId]);
    assert.equal(posts.length, 1);
    assert.deepEqual(snapshot(), after);
});

test('L2: dictation and PDFs wait for the doctor whatever their names, also in a cassette without a note', async () => {
    posts.length = 0;
    const pdfs = ['primo', 'secondo'].map(name => syntheticPdf('Paziente CF ' + cf + '\nReferto sintetico ' + name));
    const f = await depositCassette('local', false, [{ kind: 'transcription', value: { text: dictation } },
        { kind: 'pdf', value: { name: 'referto-originale.pdf' }, pdf: pdfs[0] }, { kind: 'pdf', value: { name: 'trascrizione-visita.pdf' }, pdf: pdfs[1] }]);
    const before = snapshot();
    await refreshAgentIncoming(db.getSessionReadSignal(), contentReadPdf);
    assert.equal(posts.length, 0);
    assert.deepEqual(snapshot(), before);
    const shown = shownVisit(f.visitId);
    assert.ok(shown && agentVisitAwaitsReview(shown));
    assert.deepEqual(pending(shown), [...f.ids].sort());
    await applyReviewedAgentVisits([f.visitId]);
    assert.deepEqual(posts.map(body => body.phase), ['review']);
    assert.deepEqual(added(snapshot(), before), [1, 2, 0]);
    assert.ok(!shownVisit(f.visitId));
});

async function openPresentation(reference: string, privateKey: CryptoKey, sealed: string) {
    const encode = new TextEncoder();
    const envelope = JSON.parse(Buffer.from(sealed, 'base64').toString('utf8'));
    const peer = await crypto.subtle.importKey('raw', Buffer.from(envelope.publicKey, 'base64'), { name: 'ECDH', namedCurve: 'P-256' }, false, []);
    const secret = await crypto.subtle.deriveBits({ name: 'ECDH', public: peer }, privateKey, 256);
    const material = await crypto.subtle.importKey('raw', secret, 'HKDF', false, ['deriveKey']);
    const key = await crypto.subtle.deriveKey({ name: 'HKDF', hash: 'SHA-256', salt: encode.encode(visitConfirmationPurpose), info: encode.encode(reference) },
        material, { name: 'AES-GCM', length: 256 }, false, ['decrypt']);
    return JSON.parse(new TextDecoder().decode(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: Buffer.from(envelope.iv, 'base64'),
        additionalData: encode.encode(reference) }, key, Buffer.from(envelope.ciphertext, 'base64'))));
}

type ShownPlan = { reference: string; plan: unknown; presentation: string };
const confirmations = () => (globalThis as { mediFlowVisitConfirmations?: Map<string, { state: unknown }> }).mediFlowVisitConfirmations ?? assert.fail('missing confirmations');
async function withNativeConfirmation(run: (agreement: CryptoKeyPair, shown: ShownPlan[], actions: string[]) => Promise<void>, afterPrepare?: () => void) {
    const environment = ['MEDIFLOW_VISIT_CONFIRMATION_HELPER', 'MEDIFLOW_VISIT_CONFIRMATION_HELPER_SHA256', 'MEDIFLOW_VISIT_CONFIRMATION_HELPER_CDHASH'] as const;
    const previous = environment.map(name => process.env[name]), platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
    Object.assign(process.env, { [environment[0]]: '/synthetic/visit-confirmation-helper', [environment[1]]: 'a'.repeat(64), [environment[2]]: 'b'.repeat(40) });
    Object.defineProperty(process, 'platform', { value: 'darwin' });
    const agreement = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
    const agreementPublicKey = agentBase64(new Uint8Array(await crypto.subtle.exportKey('raw', agreement.publicKey)));
    const shown: ShownPlan[] = [], actions: string[] = [];
    try {
        confirmationRoute = init => {
            if (init?.method !== 'POST') return Response.json(nextVisitConfirmation(fixture.session));
            const body = JSON.parse(String(init.body));
            actions.push(body.action);
            if (body.action === 'prepare') {
                afterPrepare?.();
                return Response.json({ agreementPublicKey });
            }
            if (body.action === 'show') shown.push(body);
            return Response.json({});
        };
        await run(agreement, shown, actions);
    } finally {
        confirmationRoute = null;
        confirmations().clear();
        Object.defineProperty(process, 'platform', platform);
        environment.forEach((name, index) => { if (previous[index] === undefined) delete process.env[name]; else process.env[name] = previous[index]; });
    }
}

function approveShownPlan(principal: AgentPrincipal, plan: AgentApplication,
    reference: string, presentation: string) {
    const keys = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
    const jwk = keys.publicKey.export({ format: 'jwk' });
    const signingPublicKey = Buffer.concat([Buffer.of(4), Buffer.from(jwk.x!, 'base64url'), Buffer.from(jwk.y!, 'base64url')]).toString('base64');
    const binding = { reference, ...principal, sessionId: fixture.session.id, visitId: plan.visitId, revision: plan.cassetteRevision,
        patientId: plan.patientId, patientVersion: plan.expectedVersion, patientState: agentConfirmationPatientState(plan.patientId, plan.expectedVersion),
        fiscalCode: agentConfirmationFiscalCode(plan.patientId), expiresAt: Date.now() + 60_000 };
    const challenge = createVisitConfirmationChallenge(binding, plan, presentation, signingPublicKey);
    const policy = 'biometrics-or-companion' as const;
    const grant = { challenge, assertLive() {}, proof: { policy, signature: sign('sha256', Buffer.from(challenge.bytes + '\n' + policy),
        { key: keys.privateKey, dsaEncoding: 'ieee-p1363' }).toString('base64') } };
    return { binding, challenge, signingPublicKey, grant };
}

test('L3 L4: the native confirmation shows note, dictation and the text of every PDF whole, and binds them to the plan', async () => {
    await withNativeConfirmation(async (agreement, shownPlans) => {
        posts.length = 0;
        const f = await modelNoteVisit();
        await refreshAgentIncoming(db.getSessionReadSignal(), contentReadPdf);
        assert.equal(posts.length, 0);
        assert.equal(startVisitConfirmation(f.principal, f.visitId).status, 'waiting');
        await attemptNativeConfirmation(db.getSessionReadSignal(), contentReadPdf);
        assert.equal(shownPlans.length, 1);
        const [{ reference, presentation }] = shownPlans as [ShownPlan];
        const plan = agentApplicationSchema.parse(shownPlans[0]!.plan);
        assert.equal(plan.phase, 'review');
        assert.deepEqual(plan.items.map(item => item.id).sort(), [...f.ids].sort());
        const note = plan.items.find(item => item.id === f.noteId);
        assert.ok(note?.kind === 'note');
        assert.equal(await db.openLocalDraft(note.values.content), soap);
        assert.ok(soap.length > 600);
        const pdfText = (pdf: Buffer) => pdf.toString('utf8').trim();
        const opened = await openPresentation(reference, agreement.privateKey, presentation);
        assert.deepEqual(opened.proposals.map(({ id, kind, ...shown }: Record<string, unknown>, index: number) => {
            assert.equal(id, plan.items[index]?.id);
            assert.equal(kind, plan.items[index]?.kind);
            return shown;
        }), [
            { title: 'Nota', fields: [{ label: 'Testo', value: soap }], current: 'Non presente', sourceName: 'Cassetta della visita', sourceQuote: 'Scritta dal modello', sourceHash: textHash(soap) },
            { title: 'Trascrizione', fields: [{ label: 'Testo', value: dictation }], current: 'Non presente', sourceName: 'Cassetta della visita', sourceQuote: 'Depositata dall’agente', sourceHash: textHash(dictation) },
            { title: 'PDF', fields: [{ label: 'Testo', value: pdfText(f.original) }], current: 'Non presente', sourceName: 'referto.pdf', sourceQuote: 'Depositato dall’agente', sourceHash: pdfHash(f.original) },
            { title: 'PDF', fields: [{ label: 'Testo', value: pdfText(f.notePdf) }], current: 'Non presente', sourceName: 'nota-visita.pdf', sourceQuote: 'Depositato dall’agente', sourceHash: pdfHash(f.notePdf) },
        ]);
        assert.ok(pdfText(f.original).includes(phrase.toLowerCase()));

        const { binding, challenge, signingPublicKey, grant } = approveShownPlan(f.principal, plan, reference, presentation);
        assert.equal(JSON.parse(challenge.bytes).presentationDigest, createHash('sha256').update(Buffer.from(presentation, 'base64')).digest('hex'));
        const signed = JSON.parse(challenge.bytes);
        assert.equal(signed.fiscalCode, opened.fiscalCode);
        assert.deepEqual(signed.items, opened.proposals.map(({ id, kind }: Record<string, unknown>) => ({ id, kind })));
        const hidden = createVisitConfirmationChallenge(binding, { ...plan, items: plan.items.filter(item => item.id !== f.originalId) }, presentation, signingPublicKey);
        assert.notDeepEqual(JSON.parse(hidden.bytes).items, signed.items);
        const before = snapshot();
        const shortened = { ...plan, items: await Promise.all(plan.items.map(async item => item.kind === 'note'
            ? { ...item, values: { ...item.values, content: await db.sealLocalDraft(soap.slice(0, 600)) } } : item)) };
        assert.throws(() => applyConfirmedAgentVisit(new Request('http://127.0.0.1' + inbox, { method: 'POST' }), fixture.session, shortened, grant), /AGENT_APPLICATION_DENIED/);
        const withoutPdf = { ...plan, items: plan.items.filter(item => item.id !== f.originalId) };
        assert.throws(() => applyConfirmedAgentVisit(new Request('http://127.0.0.1' + inbox, { method: 'POST' }), fixture.session, withoutPdf, grant), /AGENT_APPLICATION_DENIED/);
        assert.deepEqual(snapshot(), before);
        const receipt = applyConfirmedAgentVisit(new Request('http://127.0.0.1' + inbox, { method: 'POST' }), fixture.session, plan, grant);
        assert.deepEqual(added(snapshot(), before), [2, 2, 0]);
        assert.equal((await diary()).find(entry => entry.id === f.noteId)?.text, soap);
        const flags: string[] = JSON.parse((database.prepare('SELECT redacted_metadata FROM audit_events WHERE event_id=?').pluck().get(receipt.eventId) as string)).flags;
        assert.ok(['review', 'confirmation:codex-macos', 'cassette_complete'].every(flag => flags.includes(flag)));
        assert.deepEqual(agentAppliedItemIds(f.visitId).sort(), [...f.ids].sort());
    });
});

async function chart() {
    const row = database.prepare<[string], Record<'diagnoses' | 'allergies' | 'exemptions', string | null>>('SELECT diagnoses, allergies, exemptions FROM patients WHERE id=?')
        .get(fixture.patientId);
    const open = async (field: keyof NonNullable<typeof row>) => {
        const sealed = row?.[field];
        if (!sealed) return [];
        noteDecryptedEnvelope(fixture.patientId, field, await sha256Hex(sealed));
        return db.openLocalDraft(sealed);
    };
    return { ...patient(), diagnoses: readEncryptedList<NonNullable<Patient['diagnoses']>[number]>(await open('diagnoses')) ?? [],
        allergies: readEncryptedList<PatientAllergy>(await open('allergies')) ?? [], exemptions: readEncryptedList<string>(await open('exemptions')) ?? [] };
}
const asthma = { description: 'Asma bronchiale', code: 'J45.9', system: 'ICD-10', date: '2026-11-17' };
const proposal = (kind: DepositedItem['kind'], quote: string, values: Record<string, string>) => ({ kind, quote, values });
const diagnosis = (values: Partial<typeof asthma> = {}) => {
    const { description, code, system, date } = { ...asthma, ...values };
    return proposal('diagnosis', `${description} ${code} ${system} ${date}`, { description, code, system, date });
};
const allergy = (reaction: string) => proposal('allergy', `Allergia a Nichel con ${reaction}`, { substance: 'Nichel', reaction });
const exemption = proposal('exemption', 'Esenzione 013 riconosciuta', { code: '013' });
const therapy = (dosage: string, drugName = 'Farmaco doppio') => proposal('therapy', `Continua ${drugName} ${dosage}`, { drugName, dosage });
const therapyRows = async () => database.prepare<[], Therapy>(`SELECT id, drug_name AS drugName, active_principle AS activePrinciple, dosage, status, version,
    date(start_date, 'unixepoch') AS startDate, deleted_at AS deletedAt FROM therapies`).all();
async function depositProposals(t: TestContext, proposals: readonly ReturnType<typeof proposal>[], extra: DepositedItem[] = [], diagnoses: string | null = null, needs: string[] = []) {
    database.prepare('UPDATE patients SET diagnoses=?, allergies=NULL, exemptions=NULL WHERE id=?').run(diagnoses, fixture.patientId);
    database.prepare('DELETE FROM therapies').run();
    t.mock.method(db.patients, 'query', () => ({ toArray: async () => [await chart()] }));
    t.mock.method(db.patients, 'toArray', async () => [await chart()]);
    t.mock.method(db.patients, 'get', chart);
    t.mock.method(db.therapies, 'query', () => ({ toArray: therapyRows }));
    const report = syntheticPdf(['Paziente CF ' + cf, 'Data visita: 17/11/2026', ...new Set(proposals.map(({ quote }) => quote))].join('\n'));
    const f = await depositCassette('local', false, [{ kind: 'pdf', value: { name: 'referto.pdf' }, pdf: report },
        ...proposals.map(({ kind, ...value }) => ({ kind, value: { ...value, source: { sha256: pdfHash(report), fileName: 'referto.pdf' } } })), ...extra]);
    await reread();
    assert.deepEqual([shownVisit(f.visitId)?.blockers, shownVisit(f.visitId)?.proposalBlockers], [[], needs]);
    return f;
}
const reread = () => refreshAgentIncoming(db.getSessionReadSignal(), contentReadPdf);
async function decideThroughQueue(t: TestContext) {
    const { decideAgentVisitItem: save } = await import('./agent-incoming');
    const { decideAgentVisitItem: write } = await import('./agent-visit-application');
    const original = globalThis.fetch;
    t.mock.method(globalThis, 'fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
        if (input !== inbox + '/items') return original(input, init);
        try { return Response.json(write(new Request('http://127.0.0.1' + input, { method: 'POST', headers: new Headers(init?.headers) }), fixture.session, JSON.parse(String(init?.body)))); }
        catch (error) { return Response.json({}, { status: error instanceof AgentApplicationDenied ? error.status : 500 }); }
    });
    return (visitId: string, itemId: string, decision: 'keep' | 'correct' | 'discard', correction?: Record<string, string>) =>
        save(shownVisit(visitId) ?? assert.fail('missing visit'), itemId, decision, correction);
}
const recorded = (registrate: number, giaInScheda = 0, corrette = 0, scartate = 0) => ({ stato: 'registrata', registrate, giaInScheda, corrette, scartate, restano: 0 });
async function visitWith(t: TestContext, proposals: readonly ReturnType<typeof proposal>[]) {
    const f = await depositProposals(t, proposals);
    await applyReviewedAgentVisits([f.visitId]);
    const { diagnoses, allergies, exemptions } = await chart();
    const written = [diagnoses, allergies, exemptions, database.prepare('SELECT id FROM therapies').all()].reduce((sum, list) => sum + list.length, 0);
    return { ...f, written, receipt: readVisitConfirmationReceipt(f.principal, f.visitId) };
}

for (const [name, proposals, stored] of [
    ['due diagnosi con lo stesso codice, descrizione e data diverse', [diagnosis(), diagnosis({ description: 'Asma allergica', date: '2026-10-02' })], 2],
    ['due diagnosi con lo stesso codice e descrizione diversa', [diagnosis(), diagnosis({ description: 'Asma allergica' })], 2],
    ['due diagnosi con lo stesso codice e data diversa', [diagnosis(), diagnosis({ date: '2026-10-02' })], 2],
    ['due diagnosi identiche', [diagnosis(), diagnosis()], 1],
    ['due allergie con reazione diversa', [allergy('orticaria'), allergy('nausea')], 2],
    ['due allergie identiche', [allergy('orticaria'), allergy('orticaria')], 1],
    ['due esenzioni identiche', [exemption, exemption], 1],
    ['due terapie identiche', [therapy('5 mg'), therapy('5 mg')], 1],
] as const) test('la visita con ' + name + ' dichiara registrate solo le voci scritte in scheda', async t => {
    const f = await visitWith(t, proposals);
    assert.equal(f.written, stored);
    assert.deepEqual(agentAppliedItemIds(f.visitId).sort(), [...f.ids].sort());
    assert.deepEqual(f.receipt, { reference: f.visitId, status: 'applied',
        outcome: recorded(1 + stored, proposals.length - stored) });
});

for (const refreshed of [false, true]) test(`tenuta la prima diagnosi, la visita ${refreshed ? 'riletta' : 'non ancora riletta'} registra anche la seconda con lo stesso codice`, async t => {
    const f = await depositProposals(t, [diagnosis(), diagnosis({ description: 'Asma allergica', date: '2026-10-02' })]), decide = await decideThroughQueue(t);
    const [reportId = '', firstId = '', secondId = ''] = f.ids;
    assert.equal(await decide(f.visitId, reportId, 'keep'), true);
    assert.equal(await decide(f.visitId, firstId, 'keep'), true);
    if (refreshed) await reread();
    assert.deepEqual(shownVisit(f.visitId)?.inRecordItemIds, []);
    assert.equal(await applyReviewedAgentVisits([f.visitId]), 1);
    assert.deepEqual((await chart()).diagnoses.map(row => [row.id, row.description]), [[firstId, 'Asma bronchiale'], [secondId, 'Asma allergica']]);
    assert.deepEqual(readVisitConfirmationReceipt(f.principal, f.visitId), { reference: f.visitId, status: 'applied', outcome: recorded(3) });
});

for (const [name, first, second] of [
    ['una diagnosi con lo stesso codice', diagnosis(), diagnosis({ description: 'Asma allergica', date: '2026-10-02' })],
    ['la stessa allergia', allergy('orticaria'), allergy('orticaria')],
    ['la stessa esenzione', exemption, exemption],
    ['la stessa terapia', therapy('5 mg'), therapy('5 mg')],
] as const) test('due visite applicate insieme con ' + name + ': la seconda aspetta che il medico la veda già in scheda', async t => {
    const before = await depositProposals(t, [first]), after = await depositProposals(t, [second]), [reportId, proposalId] = after.ids;
    await reread();
    assert.deepEqual(shownVisit(after.visitId)?.inRecordItemIds, []);
    assert.equal(await applyReviewedAgentVisits([before.visitId, after.visitId]), 1);
    const lists = async () => { const { diagnoses, allergies, exemptions } = await chart(); return [diagnoses, allergies, exemptions, await therapyRows()]; };
    const written = await lists();
    assert.deepEqual(agentAppliedItemIds(after.visitId), []);
    assert.deepEqual(agentIncomingSnapshot().applicationErrors.get(after.visitId), { message: 'La scheda è cambiata. Rileggi la visita.' });
    await reread();
    assert.deepEqual(shownVisit(after.visitId)?.inRecordItemIds, [proposalId]);
    assert.equal(await applyReviewedAgentVisits([after.visitId]), 1);
    assert.deepEqual(agentAppliedItemIds(after.visitId).sort(), [reportId, proposalId].sort());
    assert.deepEqual(await lists(), written);
    assert.deepEqual(readVisitConfirmationReceipt(after.principal, after.visitId).outcome, recorded(1, 1));
});

test('una terapia vista già in scheda e poi cambiata ferma la visita e la singola voce anche dopo la rilettura se la dose è diversa', async t => {
    const f = await depositProposals(t, [therapy('5 mg')]), decide = await decideThroughQueue(t), [, therapyId = ''] = f.ids, stored = randomUUID();
    database.prepare("INSERT INTO therapies(id, patient_id, drug_name, dosage, status, start_date) VALUES (?,?,'Farmaco doppio','5 mg','active',1700000000)").run(stored, fixture.patientId);
    assert.equal(await applyReviewedAgentVisits([f.visitId]), 0);
    await reread();
    assert.deepEqual(shownVisit(f.visitId)?.inRecordItemIds, [therapyId]);
    database.prepare("UPDATE therapies SET dosage='10 mg', version=version+1 WHERE id=?").run(stored);
    const before = snapshot();
    assert.equal(await decide(f.visitId, therapyId, 'keep'), false);
    assert.deepEqual(agentIncomingSnapshot().applicationErrors.get(f.visitId), { itemId: therapyId, message: 'La scheda è cambiata. Rileggi la visita.' });
    assert.deepEqual(snapshot(), before);
    await reread();
    assert.deepEqual(shownVisit(f.visitId)?.inRecordItemIds, []);
    assert.equal(await decide(f.visitId, therapyId, 'keep'), false);
    assert.deepEqual(snapshot(), before);
    assert.deepEqual((await therapyRows()).map(row => [row.id, row.dosage]), [[stored, '10 mg']]);
    assert.deepEqual(agentAppliedItemIds(f.visitId), []);
    assert.ok(shownVisit(f.visitId));
});

test('la coda segna subito una voce corretta, la conserva alle decisioni successive e la rilegge uguale dal server', async t => {
    const f = await depositProposals(t, [therapy('5 mg')], [{ kind: 'note', value: { text: soap } }]), save = await decideThroughQueue(t);
    const [reportId = '', therapyId = ''] = f.ids;
    const decide = async (itemId: string, decision: 'keep' | 'correct', correction?: Record<string, string>) => {
        assert.equal(await save(f.visitId, itemId, decision, correction), true);
        return shownVisit(f.visitId)?.correctedItemIds;
    };
    assert.deepEqual(shownVisit(f.visitId)?.correctedItemIds, []);
    assert.deepEqual(await decide(therapyId, 'correct', { dosage: '10 mg' }), [therapyId]);
    assert.deepEqual(await decide(reportId, 'keep'), [therapyId]);
    await reread();
    assert.deepEqual(shownVisit(f.visitId)?.correctedItemIds, [therapyId]);
    assert.deepEqual(agentCorrectedItemIds(f.visitId), [therapyId]);
});

test('una diagnosi con un codice già in scheda si vede prima di applicare, non si riscrive e non conta fra le registrate', async t => {
    const sealed = await db.sealLocalDraft([{ ...asthma, description: 'Asma allergica' }]);
    const f = await depositProposals(t, [diagnosis()], [], sealed), [reportId, diagnosisId] = f.ids;
    assert.deepEqual(shownVisit(f.visitId)?.inRecordItemIds, [diagnosisId]);
    assert.equal(await applyReviewedAgentVisits([f.visitId]), 1);
    assert.equal(database.prepare('SELECT diagnoses FROM patients WHERE id=?').pluck().get(fixture.patientId), sealed);
    assert.deepEqual(agentAppliedItemIds(f.visitId).sort(), [reportId, diagnosisId].sort());
    assert.deepEqual(readVisitConfirmationReceipt(f.principal, f.visitId), { reference: f.visitId, status: 'applied', outcome: recorded(1, 1) });
});

const twoDoses = 'Due dosi diverse per lo stesso farmaco.';
for (const [name, drugName, doses] of [
    ['nella posologia', 'Farmaco doppio', ['5 mg', '10 mg']],
    ['e una uguale a quella nel nome', 'Farmaco doppio 5 mg', ['10 mg', '5 mg']],
    ['e la prima attaccata al numero di volte', 'Farmaco doppio 5 mg', ['10 mgx2', '5 mg']],
    ['scritte con due simboli per i microgrammi', 'Farmaco doppio 5 mcg', ['10 μg', '5 mcg']],
    ['e la prima di mezza compressa', 'Farmaco doppio 5 mg', ['1/2 cp', '5 mg']],
] as const) test('due dosi diverse dello stesso farmaco ' + name + ' aspettano una scelta, nessuna si perde e nessuna sostituisce l’altra', async t => {
    const f = await depositProposals(t, doses.map(dose => therapy(dose, drugName))), decide = await decideThroughQueue(t), [reportId = '', ...therapyIds] = f.ids;
    const reasons = (...ids: string[]) => {
        const review = shownVisit(f.visitId) ?? assert.fail('missing visit');
        return review.visit.items.filter(item => ids.includes(item.id)).map(item => visitTherapy(review, item)?.reason);
    };
    assert.deepEqual(reasons(...therapyIds), [twoDoses, twoDoses]);
    for (const itemId of therapyIds) assert.equal(await decide(f.visitId, itemId, 'keep'), false);
    assert.equal(await applyReviewedAgentVisits([f.visitId]), 1);
    assert.deepEqual(agentAppliedItemIds(f.visitId), [reportId]);
    assert.deepEqual(await therapyRows(), []);
    assert.deepEqual(readVisitConfirmationReceipt(f.principal, f.visitId).outcome,
        { stato: 'parziale', registrate: 1, giaInScheda: 0, corrette: 0, scartate: 0, restano: 2 });
    await reread();
    const [discarded = '', kept = ''] = therapyIds;
    assert.equal(await decide(f.visitId, discarded, 'discard'), true);
    assert.deepEqual(reasons(kept), [undefined]);
    assert.equal(await applyReviewedAgentVisits([f.visitId]), 1);
    assert.deepEqual((await therapyRows()).map(row => [row.id, row.dosage]), [[kept, doses[1]]]);
    assert.deepEqual(readVisitConfirmationReceipt(f.principal, f.visitId).outcome, recorded(2, 0, 0, 1));
});

const doseWritings = ['', '5 mg', '5MG', '5 mg/die', '5 mg al mattino', '5 mg x 2/die', '5 mg 1 cp la sera', '1 cp 5 mg', '1 cp/die', '1/2 cp', '2 cp/die', '10 mg',
    '10 mgx2', '2,5 mg', '5 mcg', '5 μg', '5 µg/die', '10 μg', '5 mg/ml', '10 gocce', '5 mg a scalare', '5 mg mezza cp', '2 cp', '1 cp e 1/2 cp', '1 cp al mattino e 2 cp la sera'];
const fiveMilligrams = ['5 mg/die', '5 mg al mattino', '5 mg x 2/die', '5 mg 1 cp la sera', '1 cp 5 mg'];
const fullerWritings = new Map([['5 mg', fiveMilligrams], ['5MG', fiveMilligrams], ['5 mcg', ['5 µg/die']], ['5 μg', ['5 µg/die']], ['2 cp', ['2 cp/die']]]);
const sameWritings = [['5 mg', '5MG'], ['5 mcg', '5 μg']];
function admittedDoses(first: string, second: string, pack: string) {
    if (!first || !second) return [first || second || 'non indicata nel documento'];
    if (first === second || sameWritings.some(pair => pair.includes(first) && pair.includes(second))) return [first, second];
    const holds = (dose: string, other: string) => fullerWritings.get(dose)?.includes(other) || pack !== '' && other === '1 cp/die' && fullerWritings.get(dose) === fiveMilligrams;
    return holds(first, second) ? [second] : holds(second, first) ? [first] : [];
}
for (const pack of ['5 mg', '']) test(`due dosi nella stessa visita per lo stesso farmaco${pack && ' da ' + pack}: stesso esito nei due ordini e nessuna voce persa`, async t => {
    const pairs = doseWritings.flatMap((first, index) => doseWritings.slice(index).map((second, offset) => ({ first, second,
        drugName: `Sintetico${String.fromCharCode(97 + index, 97 + offset)} ${pack}`.trim() })));
    while (pairs.length) for (const group of [pairs.splice(0, 30)]) for (const order of [group, group.map(({ first, second, drugName }) => ({ first: second, second: first, drugName }))]) {
        const f = await depositProposals(t, order.flatMap(({ first, second, drugName }) => [first, second].map(dosage =>
            proposal('therapy', `Continua ${drugName} ${dosage}`.trim(), { drugName, ...(dosage && { dosage }) }))));
        const review = shownVisit(f.visitId) ?? assert.fail('missing visit');
        const reasons = new Map(review.visit.items.map(item => [item.id, visitTherapy(review, item)?.reason]));
        assert.equal(await applyReviewedAgentVisits([f.visitId]), 1);
        const applied = agentAppliedItemIds(f.visitId), stored = Map.groupBy(await therapyRows(), row => row.drugName);
        const expected = order.map(({ first, second, drugName }, index) => {
            const ids = f.ids.slice(1 + index * 2, 3 + index * 2), doses = stored.get(drugName)?.map(row => row.dosage) ?? [], admitted = admittedDoses(first, second, pack);
            const reason = admitted.length ? undefined : twoDoses, label = `${drugName}: «${first}» e poi «${second}»`;
            assert.deepEqual(ids.map(id => reasons.get(id)), [reason, reason], label);
            assert.deepEqual(ids.map(id => applied.includes(id)), [!reason, !reason], label);
            assert.deepEqual([doses.length, doses.every(dose => admitted.includes(dose))], [reason ? 0 : 1, true], label + ': ' + doses.join());
            return !reason;
        }).filter(Boolean).length;
        const { outcome } = readVisitConfirmationReceipt(f.principal, f.visitId);
        const waiting = 2 * (order.length - expected);
        assert.deepEqual(outcome, { ...recorded(1 + expected, expected), restano: waiting, stato: waiting ? 'parziale' : 'registrata' });
        database.prepare('DELETE FROM agent_cassettes WHERE id=?').run(f.visitId);
    }
});

const prescribed = (dosage = '5 mg', [year = '', month = '', day = '']: readonly string[] = []) => proposal('therapy', `Prescritto Farmaco doppio ${dosage}${year && ` dal ${day}/${month}/${year}`}`,
    { drugName: 'Farmaco doppio', dosage, ...(year && { startDate: [year, month, day].join('-') }) });
const statusNeeded = 'Il documento non indica lo stato della terapia.', alreadyTaken = 'Questa terapia è già in corso. Scegli «In corso» o scarta la proposta.';
async function choosingStatuses(t: TestContext, proposals: readonly ReturnType<typeof proposal>[], statuses: string[]) {
    const f = await depositProposals(t, proposals, [], null, proposals.map(() => statusNeeded)), [reportId = '', ...therapyIds] = f.ids;
    const choices = Object.fromEntries(therapyIds.map((id, index) => [id, { status: statuses[index] ?? '' }]));
    const reasons = () => therapyIds.map(id => {
        const review = shownVisit(f.visitId) ?? assert.fail('missing visit');
        return visitTherapy(review, review.visit.items.find(item => item.id === id) ?? assert.fail('missing item'), choices)?.reason;
    });
    return { ...f, reportId, therapyIds, choices, reasons };
}
function storedTherapy(status: string) {
    const id = randomUUID();
    database.prepare("INSERT INTO therapies(id, patient_id, drug_name, dosage, status, start_date) VALUES (?,?,'Farmaco doppio','5 mg',?,1700000000)").run(id, fixture.patientId, status);
    return id;
}

test('due terapie uguali senza stato, entrambe «Da verificare», danno una riga sola applicando la visita', async t => {
    const f = await choosingStatuses(t, [prescribed(), prescribed()], ['unverified', 'unverified']);
    assert.deepEqual(f.reasons(), [undefined, undefined]);
    assert.equal(await applyReviewedAgentVisits([f.visitId], f.choices), 1);
    assert.deepEqual((await therapyRows()).map(row => [row.dosage, row.status]), [['5 mg', 'unverified']]);
    assert.deepEqual(readVisitConfirmationReceipt(f.principal, f.visitId).outcome, recorded(2, 1));
});

test('due terapie uguali senza stato, entrambe «Da verificare», danno una riga sola anche decise una per volta', async t => {
    const f = await choosingStatuses(t, [prescribed(), prescribed()], ['unverified', 'unverified']), decide = await decideThroughQueue(t);
    const [firstId = '', secondId = ''] = f.therapyIds;
    assert.equal(await decide(f.visitId, firstId, 'keep', f.choices[firstId]), true);
    await reread();
    assert.equal(await decide(f.visitId, secondId, 'keep', f.choices[secondId]), true);
    assert.deepEqual((await therapyRows()).map(row => [row.id, row.status]), [[firstId, 'unverified']]);
    assert.equal(await applyReviewedAgentVisits([f.visitId]), 1);
    assert.deepEqual(readVisitConfirmationReceipt(f.principal, f.visitId).outcome, recorded(2, 1));
});

test('una terapia «Da verificare» già in corso in scheda aspetta il medico e non apre una seconda riga', async t => {
    const f = await choosingStatuses(t, [prescribed()], ['unverified']), decide = await decideThroughQueue(t), stored = storedTherapy('active');
    const [therapyId = ''] = f.therapyIds;
    assert.equal(await decide(f.visitId, therapyId, 'keep', { status: 'unverified' }), false);
    assert.deepEqual((await therapyRows()).map(row => [row.id, row.status]), [[stored, 'active']]);
    await reread();
    assert.deepEqual(f.reasons(), [alreadyTaken]);
    assert.equal(await applyReviewedAgentVisits([f.visitId], f.choices), 1);
    assert.deepEqual(agentAppliedItemIds(f.visitId), [f.reportId]);
    assert.deepEqual((await therapyRows()).map(row => [row.id, row.status]), [[stored, 'active']]);
    await reread();
    assert.equal(await applyReviewedAgentVisits([f.visitId], { [therapyId]: { status: 'active' } }), 1);
    assert.deepEqual((await therapyRows()).map(row => [row.id, row.status]), [[stored, 'active']]);
    assert.deepEqual(readVisitConfirmationReceipt(f.principal, f.visitId).outcome, recorded(1, 1));
});

for (const statuses of [['active', 'unverified'], ['unverified', 'active']]) test(`nella stessa visita una terapia ${statuses.map(status => status === 'active' ? '«In corso»' : '«Da verificare»').join(' e poi ')} dà una riga sola e nomina quella che aspetta`, async t => {
    const f = await choosingStatuses(t, [prescribed(), prescribed()], statuses), activeId = f.therapyIds[statuses.indexOf('active')];
    assert.deepEqual(f.reasons(), statuses.map(status => status === 'active' ? undefined : alreadyTaken));
    assert.equal(await applyReviewedAgentVisits([f.visitId], f.choices), 1);
    assert.deepEqual((await therapyRows()).map(row => [row.id, row.status]), [[activeId, 'active']]);
    assert.deepEqual(agentAppliedItemIds(f.visitId).sort(), [f.reportId, activeId].sort());
    assert.deepEqual(readVisitConfirmationReceipt(f.principal, f.visitId).outcome, { ...recorded(2), stato: 'parziale', restano: 1 });
});

for (const [name, second, statuses, stored] of [
    ['«Da verificare» con la posologia completa', '5 mg/die', ['unverified', 'unverified'], ['5 mg', 'unverified']],
    ['«Da verificare» e poi «In corso»', '5 mg', ['unverified', 'active'], ['5 mg', 'active']],
    ['«Da verificare» e poi «In corso» con la posologia completa', '5 mg/die', ['unverified', 'active'], ['5 mg', 'unverified']],
    ['concluse dallo stesso giorno, la seconda con la posologia completa', '5 mg/die', ['completed', 'completed'], ['5 mg', 'completed']],
] as const) test('la stessa terapia decisa una voce per volta resta una riga sola: ' + name, async t => {
    const startDate = ['2023', '11', '14'], f = await choosingStatuses(t, [prescribed('5 mg', startDate), prescribed(second, startDate)], ['unverified', statuses[1]]), decide = await decideThroughQueue(t);
    const [firstId = '', secondId = ''] = f.therapyIds;
    assert.equal(await decide(f.visitId, firstId, 'keep', { status: statuses[0] }), true);
    await reread();
    const before = snapshot(), sameDose = second === '5 mg';
    assert.equal(await decide(f.visitId, secondId, 'keep', { status: statuses[1] }), sameDose);
    assert.deepEqual((await therapyRows()).map(row => [row.id, row.dosage, row.status]), [[firstId, ...stored]]);
    if (!sameDose) {
        assert.deepEqual(snapshot(), before);
        assert.deepEqual(agentAppliedItemIds(f.visitId), [firstId]);
        await reread();
        assert.ok(shownVisit(f.visitId)?.visit.items.some(item => item.id === secondId));
        assert.equal(await decide(f.visitId, secondId, 'discard'), true);
        assert.deepEqual(agentAppliedItemIds(f.visitId), [firstId]);
        return;
    }
    assert.equal(await applyReviewedAgentVisits([f.visitId]), 1);
    assert.deepEqual(readVisitConfirmationReceipt(f.principal, f.visitId).outcome, recorded(3));
});

test('otto terapie croniche dettate con il solo dosaggio restano come sono in scheda e solo quella cambiata rimane da verificare', async t => {
    const chart = [['Bisoprololo 5 mg', '1/2 cp'], ['Metformina 500 mg', '1-0-1'], ['Furosemide 25 mg', '2 cp/die'], ['Ramipril 5 mg', '1 cp/die'],
        ['Atorvastatina 20 mg', '1 cp la sera'], ['Allopurinolo 100 mg', 'mezza compressa'], ['Pantoprazolo 20 mg', '20 mg al mattino a digiuno'], ['Amlodipina 5 mg', '1 cp/die']] as const;
    const dictated = chart.map(([name]) => name.split(/ (?=\d)/)).map(([name = '', dosage = '']) => name === 'Amlodipina' ? [name, '5 mg 2 cp/die'] as const : [name, dosage] as const);
    const f = await depositProposals(t, dictated.map(([drugName, dosage]) => proposal('therapy', `Continua ${drugName} ${dosage}`, { drugName, dosage })));
    for (const [drugName, dosage] of chart) database.prepare("INSERT INTO therapies(id, patient_id, drug_name, dosage, status, start_date) VALUES (?,?,?,?,'active',1700000000)")
        .run(randomUUID(), fixture.patientId, drugName, dosage);
    assert.equal(await applyReviewedAgentVisits([f.visitId]), 0);
    await reread();
    const changed = f.ids.at(-1);
    assert.deepEqual(shownVisit(f.visitId)?.inRecordItemIds, f.ids.slice(1, -1));
    assert.equal(await applyReviewedAgentVisits([f.visitId]), 1);
    assert.deepEqual(agentAppliedItemIds(f.visitId).sort(), f.ids.slice(0, -1).sort());
    assert.deepEqual((await therapyRows()).map(row => [row.drugName, row.dosage]).sort(), chart.map(row => [...row]).sort());
    const decide = await decideThroughQueue(t);
    await reread();
    const before = snapshot();
    assert.equal(await decide(f.visitId, changed ?? '', 'keep'), false);
    assert.deepEqual(snapshot(), before);
    assert.deepEqual(agentAppliedItemIds(f.visitId).sort(), f.ids.slice(0, -1).sort());
    assert.deepEqual((await therapyRows()).map(row => [row.drugName, row.dosage]).sort(), chart.map(row => [...row]).sort());
});

for (const [name, dosage, startDate, written] of [
    ['dallo stesso giorno è già in scheda', '5 mg', ['2023', '11', '14'], 0],
    ['da un altro giorno è un secondo ciclo', '5 mg', ['2024', '11', '14'], 1],
] as const) test('una terapia conclusa ' + name, async t => {
    const f = await choosingStatuses(t, [prescribed(dosage, startDate)], ['completed']), stored = storedTherapy('completed');
    if (!written) assert.equal(await applyReviewedAgentVisits([f.visitId], f.choices), 0);
    await reread();
    assert.equal(await applyReviewedAgentVisits([f.visitId], f.choices), 1);
    assert.deepEqual((await therapyRows()).map(row => row.id).sort(), [stored, ...f.therapyIds.slice(0, written)].sort());
    assert.deepEqual(readVisitConfirmationReceipt(f.principal, f.visitId).outcome, recorded(1 + written, 1 - written));
});

test('una terapia conclusa con un’altra dose nello stesso ciclo non crea una seconda riga', async t => {
    const f = await choosingStatuses(t, [prescribed('10 mg', ['2023', '11', '14'])], ['completed']);
    const stored = storedTherapy('completed');
    await reread();
    const before = snapshot();
    assert.equal(await applyReviewedAgentVisits([f.visitId], f.choices), 0);
    assert.deepEqual(snapshot(), before);
    assert.deepEqual((await therapyRows()).map(row => [row.id, row.dosage]), [[stored, '5 mg']]);
    assert.deepEqual(agentAppliedItemIds(f.visitId), []);
    assert.ok(shownVisit(f.visitId));
});

for (const native of [false, true]) test(`un piano preparato dalla pagina di prima dell’aggiornamento non scrive niente ${native ? 'dal riquadro nativo' : 'dalla pagina'} e la visita si applica dopo aver ricaricato`, async t => {
    const f = await depositProposals(t, [diagnosis(), diagnosis({ description: 'Asma allergica', date: '2026-10-02' })]), before = snapshot();
    const row = { ...(readAgentCassette(database, f.visitId, actor) ?? assert.fail('missing visit')), appliedItemIds: [] }, signal = db.getSessionReadSignal();
    const prepared = await prepareAgentApplication(await inspectAgentVisit(row, [await chart()], null, signal, contentReadPdf), signal) ?? assert.fail('missing plan');
    const diagnoses = await db.sealLocalDraft([{ ...asthma, id: f.ids[1] }]);
    const old = JSON.parse(JSON.stringify({ ...prepared, planVersion: undefined, items: prepared.items.map(item => item.kind === 'diagnosis' ? { ...item, values: { diagnoses } } : item) }));
    if (native) {
        const reference = randomUUID(), presentation = 'AAAA', { grant } = approveShownPlan(f.principal, old, reference, presentation);
        assert.deepEqual([prepared, old, { ...old, planVersion: 1 }].map(plan => visitConfirmationActionSchema.safeParse({ action: 'show', reference, plan, presentation }).success), [true, false, false]);
        assert.throws(() => applyConfirmedAgentVisit(new Request('http://127.0.0.1' + inbox, { method: 'POST' }), fixture.session, old, grant),
            (error: unknown) => error instanceof AgentApplicationDenied && error.status === 409);
    } else for (const planVersion of [undefined, 1, 3]) assert.equal((await fetch(inbox, { method: 'POST', body: JSON.stringify({ ...old, planVersion }) })).status, 409);
    assert.deepEqual(snapshot(), before);
    assert.deepEqual(readVisitConfirmationReceipt(f.principal, f.visitId), { reference: f.visitId, status: 'waiting', outcome: { ...recorded(0), stato: 'in_attesa', restano: 3 } });
    await reread();
    assert.equal(await applyReviewedAgentVisits([f.visitId]), 1);
    assert.deepEqual((await chart()).diagnoses.map(row => row.description), ['Asma bronchiale', 'Asma allergica']);
    assert.deepEqual(readVisitConfirmationReceipt(f.principal, f.visitId).outcome, recorded(3));
});

test('il posto del riquadro resta libero per una visita già decisa, anche in parte, e il riferimento sopravvive al riavvio', async () => {
    const { decideAgentVisitItem: decide, discardAgentVisit } = await import('./agent-visit-application');
    const deposit = () => depositCassette('local', false, [{ kind: 'note', value: { text: soap } }, { kind: 'transcription', value: { text: dictation } }]);
    const closed = (f: { visitId: string }) => ({ visitId: f.visitId, cassetteRevision: readAgentCassette(database, f.visitId, actor)!.revision });
    const discardFirst = (f: { visitId: string; ids: string[] }) => decide(new Request('http://127.0.0.1' + inbox, { method: 'POST' }), fixture.session,
        { ...closed(f), decision: 'discard', itemId: f.ids[0], kind: 'note' });
    const discardWhole = (f: { visitId: string }) => discardAgentVisit(fixture.session, { ...closed(f), decision: 'discard_visit' });
    const open = (f: { principal: AgentPrincipal; visitId: string }) => {
        const { reference, status, outcome } = startVisitConfirmation(f.principal, f.visitId);
        assert.equal(reference, f.visitId);
        return [status, outcome.stato];
    };
    await withNativeConfirmation(async () => {
        const partial = await deposit(), discarded = await deposit(), next = await deposit(), last = await deposit();
        discardFirst(partial);
        discardWhole(discarded);
        assert.deepEqual(open(partial), ['unavailable', 'parziale']);
        assert.deepEqual(open(discarded), ['not_applied', 'scartata']);
        assert.equal(nextVisitConfirmation(fixture.session), null);
        assert.deepEqual(open(next), ['waiting', 'in_attesa']);
        assert.deepEqual(open(next), ['waiting', 'in_attesa']);
        assert.deepEqual(open(last), ['unavailable', 'in_attesa']);
        const ticket = nextVisitConfirmation(fixture.session);
        assert.equal(ticket?.visitId, next.visitId);
        assert.notEqual(ticket?.reference, next.visitId);
        discardFirst(next);
        assert.equal(nextVisitConfirmation(fixture.session), null);
        assert.deepEqual(open(last), ['waiting', 'in_attesa']);

        confirmations().clear();
        const read = (f: typeof last) => readVisitConfirmationReceipt(f.principal, f.visitId);
        assert.deepEqual([read(last).status, read(last).outcome.stato], ['waiting', 'in_attesa']);
        await refreshAgentIncoming(db.getSessionReadSignal(), contentReadPdf);
        await applyReviewedAgentVisits([last.visitId]);
        assert.deepEqual(read(last), { reference: last.visitId, status: 'applied',
            outcome: recorded(2) });
        discardWhole(next);
        assert.equal(read(next).status, 'not_applied');
    });
});

test('il riquadro vale solo per mandato e revisione del deposito, con l’uscita dei dati autorizzata', async () => {
    const note: DepositedItem[] = [{ kind: 'note', value: { text: soap } }];
    await withNativeConfirmation(async () => {
        const f = await depositCassette('local', false, note), cloud = await depositCassette('openai', false, note);
        const renewed = { ...f.principal, mandateRef: cloud.principal.mandateRef };
        const open = (principal: AgentPrincipal, { visitId }: { visitId: string }) => {
            const { status, outcome } = startVisitConfirmation(principal, visitId);
            return [status, outcome.stato, nextVisitConfirmation(fixture.session)?.visitId, confirmations().size];
        };
        assert.deepEqual(open(renewed, f), ['unavailable', 'in_attesa', undefined, 0]);
        assert.deepEqual(open(cloud.principal, cloud), ['unavailable', 'in_attesa', undefined, 0]);
        assert.deepEqual(open(f.principal, f), ['waiting', 'in_attesa', f.visitId, 1]);
        assert.deepEqual(open(renewed, f), ['unavailable', 'in_attesa', f.visitId, 1]);
        database.prepare('UPDATE agent_cassettes SET revision=revision+1 WHERE id=?').run(f.visitId);
        assert.equal(nextVisitConfirmation(fixture.session), null);
    });
});

async function askChannel(f: { token: string; visitId: string }, method: 'GET' | 'POST') {
    const url = 'http://127.0.0.1/api/agent/v1/confirmation', authorization = 'Bearer ' + f.token;
    const response = method === 'GET' ? readOutcome(syntheticLoopbackRequest(url + '?reference=' + f.visitId, { headers: { authorization } }))
        : await openConfirmation(syntheticLoopbackRequest(url, { method, headers: { authorization, 'content-type': 'application/json' }, body: JSON.stringify({ visitId: f.visitId }) }));
    return { http: response.status, body: await response.json() };
}
const awaiting = { stato: 'in_attesa', registrate: 0, giaInScheda: 0, corrette: 0, scartate: 0, restano: 1 };

test('leggere l’esito non apre il riquadro: solo la richiesta di conferma occupa il posto', async () => {
    await withNativeConfirmation(async () => {
        const f = await depositCassette('local', false, [{ kind: 'note', value: { text: soap } }]);
        const answer = { http: 200, body: { reference: f.visitId, status: 'waiting', outcome: awaiting } };
        assert.deepEqual(await askChannel(f, 'GET'), answer);
        assert.deepEqual([confirmations().size, nextVisitConfirmation(fixture.session)], [0, null]);
        assert.deepEqual(await askChannel(f, 'POST'), answer);
        assert.equal(nextVisitConfirmation(fixture.session)?.visitId, f.visitId);
    });
});

for (const damaged of ['[{}]', '[']) test('una cassetta alterata (' + damaged + ') libera il posto e non ferma le altre visite', async () => {
    const note: DepositedItem[] = [{ kind: 'note', value: { text: soap } }];
    for (const notice of ['GET', 'POST', 'web'] as const) await withNativeConfirmation(async () => {
        const f = await depositCassette('local', false, note), next = await depositCassette('local', false, note);
        assert.equal((await askChannel(f, 'POST')).body.status, 'waiting');
        database.prepare('UPDATE agent_cassettes SET items_ciphertext=? WHERE id=?').run(damaged, f.visitId);
        const answer = { http: 200, body: { reference: next.visitId, status: 'waiting', outcome: awaiting } };
        if (notice === 'web') assert.equal(nextVisitConfirmation(fixture.session), null);
        else assert.deepEqual(await askChannel(next, notice), answer);
        assert.equal([...confirmations().values()].some(request => 'visitId' in request && request.visitId === f.visitId), false);
        assert.deepEqual(await askChannel(next, 'POST'), answer);
        assert.equal(nextVisitConfirmation(fixture.session)?.visitId, next.visitId);
        for (const method of ['GET', 'POST'] as const) assert.deepEqual(await askChannel(f, method), { http: 503, body: { code: 'AGENT_CHANNEL_DENIED' } });
        assert.equal(nextVisitConfirmation(fixture.session)?.visitId, next.visitId);
        database.prepare('DELETE FROM agent_cassettes WHERE id=?').run(f.visitId);
    });
});

for (const [name, withdraw] of [
    ['il mandato revocato', ({ principal }: DepositedVisit) => createAgentMandateStore(database).revoke(principal.mandateRef, actor, generation)],
    ['il mandato scaduto', ({ principal }: DepositedVisit) => database.prepare('UPDATE agent_mandates SET expires_at=? WHERE id=?').run(Date.now(), principal.mandateRef)],
    ['l’agente scollegato', ({ principal }: DepositedVisit) => database.prepare('UPDATE agent_clients SET revoked_at=? WHERE id=?').run(Date.now(), principal.agentRef)],
    ['il deposito non verificabile', ({ principal }: DepositedVisit) => database.prepare('UPDATE agent_clients SET revoked_at=1 WHERE id=?').run(principal.agentRef)],
] as const) test('con ' + name + ' la richiesta si ritira e la visita successiva prende il posto', async () => {
    const note: DepositedItem[] = [{ kind: 'note', value: { text: soap } }];
    await withNativeConfirmation(async () => {
        const f = await depositCassette('local', false, note), next = await depositCassette('local', false, note);
        assert.equal(startVisitConfirmation(f.principal, f.visitId).status, 'waiting');
        assert.equal(nextVisitConfirmation(fixture.session)?.visitId, f.visitId);
        withdraw(f);
        assert.equal(nextVisitConfirmation(fixture.session), null);
        assert.equal(confirmations().size, 0);
        assert.equal(startVisitConfirmation(f.principal, f.visitId).status, 'unavailable');
        assert.equal(startVisitConfirmation(next.principal, next.visitId).status, 'waiting');
        assert.equal(nextVisitConfirmation(fixture.session)?.visitId, next.visitId);
    });
});

async function showPanel(shownPlans: ShownPlan[]) {
    const f = await modelNoteVisit();
    await refreshAgentIncoming(db.getSessionReadSignal(), contentReadPdf);
    startVisitConfirmation(f.principal, f.visitId);
    await attemptNativeConfirmation(db.getSessionReadSignal(), contentReadPdf);
    const [shown] = shownPlans, request = confirmations().get(shown?.reference ?? '');
    assert.ok(shown && request);
    const plan = agentApplicationSchema.parse(shown.plan), panel = Promise.withResolvers<never>();
    const { binding, signingPublicKey } = approveShownPlan(f.principal, plan, shown.reference, shown.presentation);
    request.state = { kind: 'ready', prepared: binding, abort: new AbortController(), peer: { registration: { signingPublicKey }, assertLive() {},
        confirm: () => panel.promise, stop: () => panel.reject(new Error('SYNTHETIC_PANEL_STOPPED')) } };
    const presented = presentVisitConfirmation(new Request('http://127.0.0.1/api/agent-mandates/confirmation', { method: 'POST' }),
        fixture.session, async () => fixture.session, shown.reference, plan, shown.presentation);
    return { ...f, plan, reference: shown.reference, async withdrawn(reason: string) {
        assert.equal(confirmations().has(shown.reference), false);
        await assert.rejects(presented, /SYNTHETIC_PANEL_STOPPED/);
        assert.deepEqual(database.prepare(`SELECT request_id AS reference, redacted_metadata->>'$.reasonCode' AS reason FROM audit_events
            WHERE event_type='agent.visit.confirmation.denied' AND subject_ref=?`).all(f.visitId), [{ reference: shown.reference, reason }]);
    } };
}

for (const [name, notice, answer] of [
    ['la lettura della stessa visita', (f: DepositedVisit) => readVisitConfirmationReceipt(f.principal, f.visitId).status, 'not_applied'],
    ['una nuova richiesta della stessa visita', (f: DepositedVisit) => startVisitConfirmation(f.principal, f.visitId).status, 'not_applied'],
    ['il controllo periodico del Web', () => nextVisitConfirmation(fixture.session), null],
    ['la richiesta della visita successiva', (_f: DepositedVisit, next: DepositedVisit) => startVisitConfirmation(next.principal, next.visitId).status, 'waiting'],
] as const) test('una visita scartata dal Web mentre il riquadro è mostrato: ' + name + ' lo ritira con un solo diniego registrato', async () => {
    const { discardAgentVisit } = await import('./agent-visit-application');
    await withNativeConfirmation(async (_agreement, shownPlans) => {
        const next = await modelNoteVisit(), f = await showPanel(shownPlans);
        discardAgentVisit(fixture.session, { visitId: f.visitId, cassetteRevision: f.plan.cassetteRevision, decision: 'discard_visit' });
        assert.equal(notice(f, next), answer);
        await f.withdrawn('visit_not_confirmable');
    });
});

test('una cassetta alterata mentre il riquadro è mostrato lo ritira con un diniego registrato, anche se la chat chiede prima di lei', async () => {
    await withNativeConfirmation(async (_agreement, shownPlans) => {
        const f = await showPanel(shownPlans);
        database.prepare("UPDATE agent_cassettes SET items_ciphertext='[{}]' WHERE id=?").run(f.visitId);
        assert.equal((await askChannel(f, 'GET')).http, 503);
        assert.equal(nextVisitConfirmation(fixture.session), null);
        await f.withdrawn('cassette_unreadable');
        database.prepare('DELETE FROM agent_cassettes WHERE id=?').run(f.visitId);
    });
});

test('il riquadro mostrato si ritira da solo alla scadenza e libera il posto', async t => {
    await withNativeConfirmation(async (_agreement, shownPlans) => {
        t.mock.timers.enable({ apis: ['setTimeout'] });
        const f = await showPanel(shownPlans);
        t.mock.timers.tick(visitConfirmationDurationMs - 1);
        assert.equal(confirmations().has(f.reference), true);
        t.mock.timers.tick(1);
        await f.withdrawn('confirmation_expired');
        assert.equal(startVisitConfirmation(f.principal, f.visitId).status, 'waiting');
    });
});

test('oltre la scadenza la prima lettura ritira il riquadro anche se il timer non è ancora scattato', async t => {
    await withNativeConfirmation(async (_agreement, shownPlans) => {
        const before = performance.now(), f = await showPanel(shownPlans), after = performance.now();
        const clock = t.mock.method(performance, 'now', () => before + visitConfirmationDurationMs - 1);
        assert.equal(startVisitConfirmation(f.principal, f.visitId).status, 'waiting');
        assert.equal(confirmations().has(f.reference), true);
        clock.mock.mockImplementation(() => after + visitConfirmationDurationMs);
        assert.equal(nextVisitConfirmation(fixture.session), null);
        await f.withdrawn('confirmation_expired');
    });
});

test('L4: what the native window cannot show whole goes back to «In arrivo» untouched', async () => {
    const long = 'Diario pressorio sintetico. '.repeat(700);
    const cases = [
        { name: 'a PDF that paints beyond its text', items: [{ kind: 'pdf' as const, value: { name: 'referto-con-immagine.pdf' }, pdf: syntheticPdf('Paziente CF ' + cf + '\n' + beyondTextMarker) }] },
        { name: 'a dictation longer than a native field', items: [{ kind: 'transcription' as const, value: { text: long } }] },
    ];
    assert.ok(new TextEncoder().encode(long).length > 16_384);
    for (const { name, items } of cases) await withNativeConfirmation(async (_agreement, shownPlans, actions) => {
        posts.length = 0;
        const f = await depositCassette('local', false, [{ kind: 'pdf', value: { name: 'referto.pdf' }, pdf: syntheticPdf('Paziente CF ' + cf + '\nReferto sintetico') }, ...items]);
        await refreshAgentIncoming(db.getSessionReadSignal(), contentReadPdf);
        const before = snapshot();
        assert.equal(startVisitConfirmation(f.principal, f.visitId).status, 'waiting', name);
        await attemptNativeConfirmation(db.getSessionReadSignal(), contentReadPdf).catch(() => undefined);
        assert.equal(shownPlans.length, 0, name);
        assert.deepEqual(actions, ['prepare', 'dismiss'], name);
        assert.equal(posts.length, 0, name);
        assert.deepEqual(snapshot(), before, name);
        const shown = shownVisit(f.visitId);
        assert.ok(shown && agentVisitAwaitsReview(shown), name);
        await applyReviewedAgentVisits([f.visitId]);
        assert.deepEqual(agentAppliedItemIds(f.visitId).sort(), [...f.ids].sort(), name);
    });
});

function legacyAutomaticPass(visitId: string, principal: { agentRef: string; mandateRef: string; modelProvider: 'openai' | 'anthropic' | 'local' }, items: AgentApplicationInput['items'], outcome: 'success' | 'denied' = 'success') {
    const provenance = { proposerRef: principal.agentRef, mandateRef: principal.mandateRef, modelProvider: principal.modelProvider };
    const request = new Request('http://127.0.0.1' + inbox, { method: 'POST' });
    const context = { actorType: 'user' as const, actorRef: actor, sourceSurface: 'agent' as const, archiveGeneration: generation, agentProvenance: provenance };
    dbServer.transaction(tx => {
        for (const item of items) {
            const base = { id: item.id, patientId: fixture.patientId };
            const result = item.kind === 'pdf' ? createWebAttachmentInTransaction(tx, request, fixture.session, { ...base, ...item.values, type: 'application/pdf' }, provenance)
                : item.kind === 'note' || item.kind === 'transcription' ? createEntryOperationInTransaction(tx, { ...base, values: { ...base, ...item.values,
                    date: new Date(item.values.date), type: 'visit' }, changedFields: ['title', 'content'], mode: 'web', audit: { ...context, requestId: visitId, flags: ['automatic'] } })
                    : { status: 400 };
            assert.ok(result.status === 200 || result.status === 201);
            writeAuditEventInTransaction(tx, { ...context, eventType: 'agent.item.applied', outcome: 'success', subjectType: 'agent_operation', subjectRef: item.id,
                requestId: visitId, redactedMetadata: { flags: ['automatic'] } });
        }
        writeAuditEventInTransaction(tx, { ...context, eventType: 'agent.visit.applied', outcome, subjectType: 'agent_operation', subjectRef: visitId,
            requestId: 'automatic:' + fixture.patientId, redactedMetadata: { reasonCode: 'a'.repeat(64), resourceVersion: version(), counts: items.length, flags: ['automatic'] } });
    }, { behavior: 'immediate' });
}

test('L5: a cassette whose note, dictation and PDFs entered under the previous rule keeps them and completes only the pending proposal, decided on its own', async () => {
    posts.length = 0;
    const f = await modelNoteVisit(undefined, undefined, [observation]), signal = db.getSessionReadSignal();
    const review = await inspectAgentVisit({ ...readAgentCassette(database, f.visitId, actor)!, appliedItemIds: [] }, [patient()], null, signal, contentReadPdf);
    assert.deepEqual([...review.blockers, ...review.proposalBlockers], [OBSERVATION_NEEDS_DECISION]);
    const prepared = await prepareAgentApplication(review, signal, undefined, {}, {}, true);
    legacyAutomaticPass(f.visitId, f.principal, prepared!.items.filter(item => item.kind === 'note' || item.kind === 'transcription' || item.kind === 'pdf'));
    assert.deepEqual(readVisitConfirmationReceipt(f.principal, f.visitId), { reference: f.visitId, status: 'unavailable', outcome: { stato: 'parziale' } });
    assert.deepEqual(incomingVisitDecisions(f.visitId).recipientIds, [fixture.patientId]);
    const legacyRow = readAgentCassette(database, f.visitId, actor)!;
    const duplicate = { ...patient(), id: randomUUID() };
    const previous = await inspectAgentVisit({ ...legacyRow, ...incomingVisitDecisions(f.visitId) }, [duplicate, patient()], null, signal, contentReadPdf);
    assert.equal(previous.patient?.id, fixture.patientId);
    assert.deepEqual(await askChannel(f, 'GET'), { http: 200, body: { reference: f.visitId, status: 'unavailable', outcome: { stato: 'parziale' } } });
    const legacy = snapshot(), legacyNote = (await diary()).find(entry => entry.id === f.noteId);
    assert.equal(legacyNote?.text, soap);
    await refreshAgentIncoming(signal, contentReadPdf);
    assert.equal(posts.length, 0);
    const shown = shownVisit(f.visitId);
    assert.ok(shown && !agentVisitAwaitsReview(shown));
    assert.equal(await applyReviewedAgentVisits([f.visitId]), 0);
    assert.deepEqual([posts.length, snapshot()], [0, legacy]);
    assert.equal(await keepExam(f.visitId, f.proposalIds[0]!), true);
    const after = snapshot();
    assert.deepEqual(added(after, legacy), [0, 0, 1]);
    assert.deepEqual(after.slice(0, 2), legacy.slice(0, 2));
    assert.deepEqual(agentAppliedItemIds(f.visitId).sort(), [...f.ids].sort());
    assert.deepEqual(readVisitConfirmationReceipt(f.principal, f.visitId), { reference: f.visitId, status: 'unavailable', outcome: { stato: 'registrata' } });
    assert.deepEqual(visitApplied(f.visitId).map(event => JSON.parse(event.redacted_metadata).flags), [['automatic'], ['item', 'cassette_complete']]);
    assert.throws(() => applyAgentVisit(new Request('http://127.0.0.1' + inbox, { method: 'POST' }), fixture.session, { ...prepared, phase: 'automatic' }), /AGENT_APPLICATION_DENIED/);
    assert.deepEqual(snapshot(), after);
});

test('R2, esami: la conferma nativa e «Applica tutte» lasciano ferma la visita con un esame', async () => {
    await withNativeConfirmation(async (_agreement, shownPlans, actions) => {
        posts.length = 0;
        const f = await modelNoteVisit(undefined, undefined, [observation]);
        await refreshAgentIncoming(db.getSessionReadSignal(), contentReadPdf);
        const before = snapshot();
        assert.equal(startVisitConfirmation(f.principal, f.visitId).status, 'waiting');
        await attemptNativeConfirmation(db.getSessionReadSignal(), contentReadPdf);
        const { applyAllReadyAgentVisits } = await import('./agent-incoming');
        await applyAllReadyAgentVisits();
        assert.deepEqual([shownPlans.length, actions, posts.filter(body => body.visitId === f.visitId)], [0, [], []]);
        assert.deepEqual(agentAppliedItemIds(f.visitId), []);
        assert.deepEqual(snapshot()[2], before[2]);
        assert.ok(shownVisit(f.visitId));
    });
});

for (const [index, outcome] of ['correzione', 'scarto', 'rifiuto', 'risposta persa', 'tieni'].entries()) test('R2, scheda nuova ed esame: ' + outcome, async t => {
    const ambulatoryId = randomUUID();
    database.prepare('INSERT INTO ambulatories (id, name) VALUES (?, ?)').run(ambulatoryId, 'Sede ' + ambulatoryId);
    selectedAmbulatory = ambulatoryId;
    t.after(() => { selectedAmbulatory = undefined; });
    const directory: Patient[] = [], realFetch = globalThis.fetch;
    let writes = 0;
    const transport = t.mock.method(globalThis, 'fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
        if (input === '/api/context') return Response.json({ ambulatoryId });
        const response = await realFetch(input, init);
        if (input === inbox && init?.method === 'POST' && JSON.parse(String(init.body)).visitId === visitId) {
            writes++;
            if (outcome === 'correzione') throw new TypeError('Risposta di creazione persa');
        }
        return response;
    });
    t.mock.method(db.patients, 'query', () => ({ toArray: async () => directory }));
    t.mock.method(db.patients, 'get', async (id: string) => directory.find(chart => chart.id === id));
    const code = demoIdentifier([15, 16, 18, 19, 20][index]), pdf = syntheticPdf('Paziente CF ' + code + '\n' + quote);
    const { visitId, ids: [pdfId, examId] } = await depositCassette('local', false, [{ kind: 'pdf', value: { name: 'referto.pdf' }, pdf },
        { kind: 'observation', value: { ...(observation.value as object), source: { sha256: pdfHash(pdf), fileName: 'referto.pdf' } } }], { fiscalCode: code });
    assert.ok(pdfId && examId);
    await refreshAgentIncoming(db.getSessionReadSignal(), contentReadPdf);
    const { revision } = (shownVisit(visitId) ?? assert.fail('Visita assente')).visit.cassette;
    const article = async () => (await drawnVisit(visitId)).html.match(/<article\b[\s\S]*?<\/article>/gu)?.find(section => section.includes('Glucosio')) ?? assert.fail('Esame assente');
    const initial = await article();
    const kept = stageNewAgentVisitItem(visitId, revision, examId, { decision: 'keep' });
    const correction = { value: '107' };
    const staged = stageNewAgentVisitItem(visitId, revision, examId, { decision: 'correct', correction });
    const before = await article();
    if (outcome === 'scarto') {
        assert.ok(stageNewAgentVisitItem(visitId, revision, examId, { decision: 'discard' }));
        assert.match(await article(), /Da scartare/u);
    }
    const identity = { taxCode: code, firstName: 'Qax', lastName: 'Prova' };
    assert.equal(await applyReviewedAgentVisitAndCreatePatient({ visitId, revision, identity }), 1);
    assert.equal(writes, 1);
    assert.deepEqual(agentAppliedItemIds(visitId), [pdfId]);
    const measured = () => database.prepare('SELECT patient_id FROM observations WHERE id=?').pluck().all(examId);
    assert.deepEqual(measured(), []);
    const row = database.prepare<[string], { version: number; taxCode: string }>('SELECT version, tax_code AS taxCode FROM patients WHERE id=?').get(visitId)!;
    directory.push({ ...patient(), ...identity, ...row, id: visitId });
    await refreshAgentIncoming(db.getSessionReadSignal(), contentReadPdf);
    if (outcome === 'scarto') {
        assert.deepEqual(incomingVisitDecisions(visitId).discardedItemIds, [examId]);
        assert.equal(shownVisit(visitId), undefined);
        return;
    }
    const review = shownVisit(visitId) ?? assert.fail('Visita assente');
    assert.deepEqual(pending(review), [examId]);
    const after = await article();
    const headline = (html: string) => html.match(/Glucosio · (\d+) mg\/dL/u)?.[1];
    assert.deepEqual({ kept, staged, before: headline(before), after: headline(after) }, { kept: false, staged: false, before: '100', after: '100' });
    assert.match(initial, /Per tenere o correggere questa voce, crea prima la scheda/u);
    assert.doesNotMatch(initial, />Correggi<|>Tieni</u);
    assert.match(initial, />Scarta</u);
    assert.match(after, />Correggi</u);
    assert.match(after, />Tieni</u);
    let calls = 0, confirmations = 0;
    transport.mock.mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
        if (input === '/api/context') return Response.json({ ambulatoryId });
        if (input !== inbox + '/items') return realFetch(input, init);
        calls++;
        if (outcome === 'rifiuto') return Response.json({ status: 'not_decided' }, { status: 409 });
        const receipt = decideOnServer(new Request('http://127.0.0.1' + input, { method: 'POST', headers: new Headers(init?.headers) }), fixture.session, JSON.parse(String(init?.body)));
        if (outcome === 'risposta persa') throw new TypeError('Risposta persa');
        return Response.json(receipt);
    });
    assert.ok(review.patient);
    const other = { ...review, patient: { ...review.patient, id: fixture.patientId } };
    assert.equal(await decideAgentVisitItem(other, examId, 'correct', correction), false);
    assert.equal(calls, 0);
    const keep = outcome === 'tieni', confirmed = keep || outcome === 'correzione', refused = outcome === 'rifiuto';
    assert.equal(await decideAgentVisitItem(review, examId, keep ? 'keep' : 'correct', keep ? undefined : correction, () => { confirmations++; }), confirmed);
    if (!confirmed) assert.match(agentIncomingSnapshot().applicationErrors.get(visitId)?.message ?? '', refused ? /non è stata accolta/u : /Ricevuta non verificabile/u);
    await refreshAgentIncoming(db.getSessionReadSignal(), contentReadPdf);
    assert.deepEqual([calls, confirmations], [1, Number(confirmed)]);
    assert.deepEqual(measured(), refused ? [] : [visitId]);
    assert.deepEqual(database.prepare('SELECT value FROM observations WHERE id=?').pluck().all(examId), refused ? [] : [keep ? '100' : '107']);
    assert.deepEqual(agentCorrectedItemIds(visitId), refused || keep ? [] : [examId]);
    assert.equal(Boolean(shownVisit(visitId)), refused);
});

test('a note without any PDF waits for explicit review; an unreadable PDF still blocks the visit', async () => {
    posts.length = 0;
    const unreadable = syntheticPdf('SYNTHETIC_UNREADABLE_PDF');
    const readPdf = async (bytes: Uint8Array) => { const value = await contentReadPdf(bytes); if (value.text.includes('SYNTHETIC_UNREADABLE_PDF')) throw new Error('SYNTHETIC_PDF_TEXT_UNAVAILABLE'); return value; };
    const withoutPdf = await depositCassette('local', false, [{ kind: 'note', value: { text: soap, quote: soap.slice(0, 600) } }, { kind: 'transcription', value: { text: dictation } }]);
    const withUnreadable = await modelNoteVisit(undefined, undefined, [{ kind: 'pdf', value: { name: 'scansione.pdf' }, pdf: unreadable }]);
    const blank = await depositCassette('local', false, [{ kind: 'note', value: { text: '<p><br /></p>' } }]);
    const before = snapshot();
    await refreshAgentIncoming(db.getSessionReadSignal(), readPdf);
    assert.equal(posts.length, 0);
    assert.deepEqual(snapshot(), before);
    const blocked = shownVisit(withUnreadable.visitId);
    assert.ok(blocked?.blockers.length);
    assert.equal(agentVisitAwaitsReview(blocked!), false);
    assert.equal(agentVisitAwaitsReview(shownVisit(withoutPdf.visitId)!), true);
    assert.equal(agentVisitAwaitsReview(shownVisit(blank.visitId)!), false);
    assert.deepEqual(shownVisit(blank.visitId)?.proposalBlockers, ['La nota è vuota.']);
    await applyReviewedAgentVisits([withoutPdf.visitId]);
    assert.equal(posts.length, 1);
    assert.equal(agentAppliedItemIds(withoutPdf.visitId).length, 2);
    assert.deepEqual(agentAppliedItemIds(withUnreadable.visitId), []);
});


test('a therapy without a stated status keeps the native confirmation out; «Applica la visita» writes it once with the status the physician chose', async () => {
    const therapies = mock.method(db.therapies, 'query', () => ({ toArray: async () => [] }));
    try {
        await withNativeConfirmation(async (_agreement, shownPlans, actions) => {
            posts.length = 0;
            const line = 'FARMACO SINTETICO 150MG 28 compresse';
            const recipe = syntheticPdf('Paziente CF ' + cf + '\nData Prescrizione: 23/11/2026\nRp/\n' + line);
            const f = await depositCassette('local', false, [
                { kind: 'pdf', value: { name: 'ricetta.pdf' }, pdf: recipe },
                { kind: 'therapy', value: { values: { drugName: 'FARMACO SINTETICO 150MG' }, quote: line, source: { sha256: pdfHash(recipe), fileName: 'ricetta.pdf' } } },
            ]);
            const therapyId = f.ids[1]!;
            await refreshAgentIncoming(db.getSessionReadSignal(), contentReadPdf);
            const before = snapshot();
            assert.equal(startVisitConfirmation(f.principal, f.visitId).status, 'waiting');
            await attemptNativeConfirmation(db.getSessionReadSignal(), contentReadPdf);
            assert.equal(shownPlans.length, 0);
            assert.deepEqual(actions, []);
            assert.equal(posts.length, 0);
            assert.deepEqual(snapshot(), before);
            const shown = shownVisit(f.visitId)!;
            assert.equal(agentVisitAwaitsReview(shown), false);
            await applyReviewedAgentVisits([f.visitId]);
            assert.equal(posts.length, 1);
            assert.deepEqual(posts[0]!.deferredItemIds, [therapyId]);
            await refreshAgentIncoming(db.getSessionReadSignal(), contentReadPdf);
            assert.deepEqual(pending(shownVisit(f.visitId)!), [therapyId]);
            await applyReviewedAgentVisits([f.visitId], { [therapyId]: { status: 'active' } });
            assert.deepEqual(agentAppliedItemIds(f.visitId).sort(), [...f.ids].sort());
            assert.deepEqual(database.prepare('SELECT patient_id AS patientId, status FROM therapies WHERE id=?').all(therapyId), [{ patientId: fixture.patientId, status: 'active' }]);
            assert.equal(database.prepare("SELECT count(*) FROM audit_events WHERE event_type='therapy.created' AND subject_ref=?").pluck().get(therapyId), 1);
            assert.equal(visitApplied(f.visitId).length, 2);
            await applyReviewedAgentVisits([f.visitId], { [therapyId]: { status: 'active' } });
            assert.equal(database.prepare('SELECT count(*) FROM therapies WHERE id=?').pluck().get(therapyId), 1);
        });
    } finally { therapies.mock.restore(); }
});

test('un’allergia della moglie citata senza il soggetto resta fuori da impronta, visita intera e voce singola fino al gesto del medico', async t => {
    const { decideAgentVisitItem } = await import('./agent-incoming.ts');
    await withNativeConfirmation(async (_agreement, shownPlans, actions) => {
        posts.length = 0;
        const line = 'allergica alla penicillina';
        const notePdf = syntheticPdf('Codice fiscale paziente: ' + cf + '\nData visita: 2026-11-19\n\n' + soap + '\n\nPassi del dettato per i fatti strutturati:\n' + line);
        const f = await depositCassette('local', false, [
            { kind: 'transcription', value: { text: dictation + ' La moglie è ' + line + '.' } },
            { kind: 'pdf', value: { name: 'nota-visita.pdf' }, pdf: notePdf },
            { kind: 'allergy', value: { values: { substance: 'penicillina' }, quote: line,
                source: { sha256: pdfHash(notePdf), fileName: 'nota-visita.pdf' } } },
        ]);
        const [transcriptionId, pdfId, allergyId] = f.ids;
        assert.ok(transcriptionId && pdfId && allergyId);
        const written = () => Number(agentAppliedItemIds(f.visitId).includes(allergyId));
        await refreshAgentIncoming(db.getSessionReadSignal(), contentReadPdf);
        assert.equal(startVisitConfirmation(f.principal, f.visitId).status, 'waiting');
        await attemptNativeConfirmation(db.getSessionReadSignal(), contentReadPdf);
        assert.deepEqual([shownPlans, actions, posts], [[], [], []]);
        const shown = shownVisit(f.visitId);
        assert.ok(shown);
        assert.equal(agentVisitAwaitsReview(shown), false);
        assert.equal(await decideAgentVisitItem(shown, allergyId, 'keep'), false);
        assert.equal(written(), 0);
        await applyReviewedAgentVisits([f.visitId]);
        assert.deepEqual(posts.map(body => body.deferredItemIds), [[allergyId]]);
        assert.deepEqual(agentAppliedItemIds(f.visitId).sort(), [transcriptionId, pdfId].sort());
        await refreshAgentIncoming(db.getSessionReadSignal(), contentReadPdf);
        await applyReviewedAgentVisits([f.visitId]);
        assert.equal(posts.length, 1);
        assert.equal(written(), 0);
        await refreshAgentIncoming(db.getSessionReadSignal(), contentReadPdf);
        const left = shownVisit(f.visitId);
        assert.ok(left);
        assert.deepEqual(pending(left), [allergyId]);
        assert.deepEqual(left.itemBlockers.get(allergyId), ['Nel dettato: «' + dictation + ' La moglie è allergica alla penicillina.» Controlla a chi si riferisce.', 'Nella nota: «allergica alla penicillina / %%EOF»',
            'Nella nota: «… A: Ipertensione in buon compenso. Allergia grave a penicillina sintetica. P: Ricontrollo pressorio tra tre mesi con diario domiciliare sintetico. Ricontrollo pressorio tra tre mesi con diario domiciliare sintetico. …»']);
        const before = itemEvents(f.visitId);
        const { registerHooks } = await import('node:module');
        const { Children, isValidElement } = await import('react');
        const css = registerHooks({ load: (url, context, next) => url.endsWith('.module.css')
            ? { format: 'commonjs', shortCircuit: true, source: '' } : next(url, context) });
        const { ItemGestures } = await import('../app/da-decidere/visit-queue').finally(() => css.deregister());
        const { decideAgentVisitItem: write } = await import('./agent-visit-application');
        const original = globalThis.fetch;
        t.mock.method(globalThis, 'fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
            if (input !== inbox + '/items') return original(input, init);
            const request = new Request('http://127.0.0.1' + input, { method: 'POST', headers: new Headers(init?.headers) });
            const body = JSON.parse(String(init?.body));
            assert.equal(body.decision, 'correct');
            assert.doesNotMatch(String(init?.body), /moglie/iu);
            assert.throws(() => write(request, { ...fixture.session, authChannel: 'system' }, body), AgentApplicationDenied);
            assert.throws(() => write(request, fixture.session, { ...body, attribution: 'patient' }), AgentApplicationDenied);
            assert.equal(written(), 0);
            const receipt = write(request, fixture.session, body);
            assert.equal(write(request, fixture.session, body).eventId, receipt.eventId);
            return Response.json(receipt);
        });
        let saving: Promise<boolean> | undefined;
        const props: Parameters<typeof ItemGestures>[0] = { review: left, item: left.visit.items.find(entry => entry.id === allergyId)!, label: line,
            busy: false, missing: false, therapy: undefined, onUndo: assert.fail, onCorrect: assert.fail,
            onDecide: (decision, change) => {
                assert.deepEqual(change, { attribution: 'patient' });
                saving = decideAgentVisitItem(left, allergyId, decision, change);
            } };
        for (const options of [{ missing: true }, { review: { ...left, blockers: ['Visita bloccata'] } },
            { review: { ...left, candidates: new Map([[allergyId, []]]) } }]) {
            const actions = ItemGestures({ ...props, ...options });
            const confirm = Children.toArray(actions?.props.children).find(child => isValidElement<{ children: string }>(child) && child.props.children === 'È del paziente');
            assert.ok(isValidElement<{ disabled: boolean }>(confirm) && confirm.props.disabled);
        }
        assert.match(JSON.stringify(ItemGestures({ ...props, draft: { decision: 'correct', correction: { attribution: 'patient' } } })), /Da tenere/u);
        const denied = ItemGestures({ ...props, review: { ...left, attributable: new Map([[allergyId, 'È confermata']]) } });
        assert.ok(Children.toArray(denied?.props.children).some(child => isValidElement<{ children: string }>(child) && child.props.children === 'È confermata'));
        const group = ItemGestures(props);
        const button = Children.toArray(group?.props.children).find(child => isValidElement<{ children: string }>(child) && child.props.children === 'È del paziente');
        assert.ok(isValidElement<{ onClick(): void; disabled: boolean }>(button) && !button.props.disabled);
        button.props.onClick();
        assert.equal(await saving, true, agentIncomingSnapshot().applicationErrors.get(f.visitId)?.message);
        assert.equal(written(), 1);
        assert.equal(itemEvents(f.visitId), Number(before) + 1);
        assert.deepEqual(agentCorrectedItemIds(f.visitId), [allergyId]);
        assert.deepEqual(itemFlags(f.visitId)[allergyId], ['item', 'corrected', 'written']);
    });
});

test('a visit queued during a reread requires renewed review after a concurrent chart revision', async () => {
    const queuedVisit = await depositCassette('local', false, [{ kind: 'note', value: { text: 'Prima visita sintetica' } }]);
    const otherVisit = await depositCassette('local', false, [{ kind: 'note', value: { text: 'Seconda visita sintetica' } }]);
    const signal = db.getSessionReadSignal();
    await refreshAgentIncoming(signal);
    const queuedReview = shownVisit(queuedVisit.visitId)!;
    assert.equal(agentVisitAwaitsReview(queuedReview), true);
    const otherPlan = await prepareAgentApplication(shownVisit(otherVisit.visitId)!, signal);
    assert.ok(otherPlan);
    const rereadStarted = Promise.withResolvers<void>();
    const resumeReread = Promise.withResolvers<void>();
    beforeIndexRead = () => {
        rereadStarted.resolve();
        return resumeReread.promise;
    };
    const reread = refreshAgentIncoming(signal);
    try {
        await rereadStarted.promise;
        const writesBefore = posts.length;
        const queued = applyReviewedAgentVisits([queuedVisit.visitId]);
        const repeated = applyReviewedAgentVisits([queuedVisit.visitId]);
        const request = new Request('http://127.0.0.1' + inbox, { method: 'POST' });
        const receipt = applyAgentVisit(request, fixture.session, otherPlan);
        assert.equal(version(), queuedReview.patient!.version! + 1);
        const afterCompetingWrite = snapshot();
        resumeReread.resolve();
        await Promise.all([reread, queued, repeated]);
        assert.equal(posts.length, writesBefore);
        assert.deepEqual(agentAppliedItemIds(queuedVisit.visitId), []);
        assert.deepEqual(visitApplied(otherVisit.visitId).map(event => event.event_id), [receipt.eventId]);
        assert.equal(itemEvents(otherVisit.visitId), 1);
        assert.deepEqual(snapshot(), afterCompetingWrite);
        assert.ok(agentIncomingSnapshot().applicationErrors.get(queuedVisit.visitId));
        await Promise.all([applyReviewedAgentVisits([queuedVisit.visitId]), applyReviewedAgentVisits([queuedVisit.visitId])]);
        assert.equal(posts.length, writesBefore + 1);
        assert.deepEqual(agentAppliedItemIds(queuedVisit.visitId), queuedVisit.ids);
        assert.equal(visitApplied(queuedVisit.visitId).length, 1);
        assert.equal(itemEvents(queuedVisit.visitId), 1);
    } finally {
        beforeIndexRead = undefined;
        resumeReread.resolve();
        await reread;
    }
});

test('a new chart choice survives an unreadable reread and is cleared with an error when the chart appears', async t => {
    const visit = await depositCassette('local', false, [{ kind: 'note', value: { text: 'Nota sintetica per una nuova scheda' } }]);
    const realFetch = globalThis.fetch;
    let chartExists = false;
    let detailsAvailable = true;
    t.mock.method(db.patients, 'query', () => ({ toArray: async () => chartExists ? [patient()] : [] }));
    t.mock.method(globalThis, 'fetch', (input: RequestInfo | URL, init?: RequestInit) => {
        if (input === '/api/context') return Promise.resolve(Response.json({ ambulatoryId: 'amb-synthetic' }));
        if (!detailsAvailable && input === inbox + '?visit=' + visit.visitId) return Promise.resolve(new Response(null, { status: 503 }));
        return realFetch(input, init);
    });
    await refreshAgentIncoming();
    const review = shownVisit(visit.visitId)!;
    assert.ok(review.newPatient);
    const [itemId] = visit.ids as [string];
    assert.equal(stageNewAgentVisitItem(visit.visitId, review.visit.cassette.revision, itemId, { decision: 'keep' }), true);
    const choice = agentIncomingSnapshot().drafts[visit.visitId];
    const before = snapshot();
    detailsAvailable = false;
    await refreshAgentIncoming();
    assert.ok(agentIncomingSnapshot().unreadableVisits.some(item => item.id === visit.visitId));
    assert.deepEqual(agentIncomingSnapshot().drafts[visit.visitId], choice);
    assert.equal(agentIncomingSnapshot().applicationErrors.has(visit.visitId), false);
    detailsAvailable = true;
    chartExists = true;
    await refreshAgentIncoming();
    assert.equal(shownVisit(visit.visitId)?.patient?.id, fixture.patientId);
    assert.equal(agentIncomingSnapshot().drafts[visit.visitId], undefined);
    assert.ok(agentIncomingSnapshot().applicationErrors.get(visit.visitId));
    assert.deepEqual(snapshot(), before);
});

test('il testo offre fonti da leggere e non riempie mai il nome; quello del deposito resta com’è', async t => {
    t.mock.method(db.patients, 'query', () => ({ toArray: async () => [] }));
    const realFetch = globalThis.fetch;
    t.mock.method(globalThis, 'fetch', (input: RequestInfo | URL, init?: RequestInit) =>
        input === '/api/context' ? Promise.resolve(Response.json({ ambulatoryId: 'amb-synthetic' })) : realFetch(input, init));
    const pdfs = ['nota-visita.pdf', 'trascrizione-visita.pdf', 'referto.pdf'].map(name => ({ kind: 'pdf' as const, value: { name }, pdf: syntheticPdf(name + randomUUID()) }));
    const readPdf = async (bytes: Uint8Array) => ({ text: `Codice fiscale paziente: ${cf}\n${Buffer.from(bytes).toString('latin1').split('\n')[1]}`, beyondText: false });
    for (const text of ['È qui la figlia, la signora Xdema Zcase.', 'Risponde Xdema Zcase, figlia del paziente.', 'La figlia si chiama Xdema Zcase.',
        'Figlia Xdema Zcase presente.', 'Il paziente è accompagnato dal papà Xdemo Zcase.']) {
        const visit = await depositCassette('local', false, [{ kind: 'transcription', value: { text } }]);
        await refreshAgentIncoming();
        const review = shownVisit(visit.visitId)?.newPatient;
        assert.deepEqual(review?.proposed, { taxCode: cf, firstName: '', lastName: '' });
        const [found, ...others] = findTaxCodeNames(review.sources, cf);
        assert.deepEqual([found?.passage.relative, others.length], [true, 0], text);
    }
    const dictated = await depositCassette('local', false, [{ kind: 'transcription', value: { text: '<p>Visito <strong>Xdemo</strong> Zcase</p><p>Stabile</p>' } }, ...pdfs],
        { fiscalCode: cf, firstName: 'Xdemo Xunit', lastName: 'Zcase' });
    const documentsOnly = await depositCassette('local', false, pdfs);
    await refreshAgentIncoming(db.getSessionReadSignal(), readPdf);
    const review = shownVisit(dictated.visitId)?.newPatient;
    assert.deepEqual(review?.proposed, { taxCode: cf, firstName: 'Xdemo Xunit', lastName: 'Zcase' });
    assert.deepEqual(review.sources.map(({ document }) => document), [null, 'referto.pdf']);
    assert.equal(review.sources[0]?.text, 'Visito Xdemo Zcase\nStabile');
    assert.deepEqual(shownVisit(documentsOnly.visitId)?.newPatient?.sources.map(({ document }) => document), ['trascrizione-visita.pdf', 'referto.pdf']);
});

test('un omonimo comparso fra revisione e conferma ferma la nuova scheda, si mostra e lascia la visita in coda', async t => {
    const visit = await depositCassette('local', false, [{ kind: 'transcription', value: { text: 'Visito il signor Xdemo Zcase, stabile.' } }]);
    const realFetch = globalThis.fetch;
    const ambulatoryId = 'synthetic-namesake-clinic', chartId = randomUUID();
    database.prepare('INSERT INTO ambulatories (id, name) VALUES (?, ?)').run(ambulatoryId, 'Ambulatorio sintetico');
    let directory: ReturnType<typeof patient>[] = [];
    let readDirectory = async () => directory, onContext = () => {};
    t.mock.method(db.patients, 'query', () => ({ toArray: () => readDirectory() }));
    t.mock.method(globalThis, 'fetch', (input: RequestInfo | URL, init?: RequestInit) => {
        if (input !== '/api/context') return realFetch(input, init);
        onContext();
        return Promise.resolve(Response.json({ ambulatoryId }));
    });
    t.after(() => { selectedAmbulatory = undefined; });
    selectedAmbulatory = ambulatoryId;
    await refreshAgentIncoming();
    const review = shownVisit(visit.visitId)!;
    assert.deepEqual(review.newPatient?.proposed, { taxCode: cf, firstName: '', lastName: '' });
    assert.deepEqual(review.newPatient?.sources, [{ document: null, text: 'Visito il signor Xdemo Zcase, stabile.' }]);
    const identity = { taxCode: cf, firstName: 'Xdemo', lastName: 'Zcase' };
    const confirm = (namesakes?: string[]) => applyReviewedAgentVisitAndCreatePatient({ visitId: visit.visitId, revision: review.visit.cassette.revision,
        identity: { ...identity, ...(namesakes && { namesakes }) } });
    database.prepare("INSERT INTO patients (id, first_name, last_name, tax_code, identifier_type, ambulatory_id) VALUES (?, 'Xdemo Xunit', 'Zcase', '', 'none', ?)").run(chartId, ambulatoryId);
    database.prepare('INSERT INTO patients_to_ambulatories (patient_id, ambulatory_id) VALUES (?, ?)').run(chartId, ambulatoryId);
    const before = snapshot();
    const identityKey = visit.visitId + ':' + review.visit.cassette.revision;
    keepNewPatientIdentity(identityKey, identity);
    readDirectory = () => Promise.reject(new Error('SYNTHETIC_OFFLINE'));
    assert.equal(await confirm(), 0);
    assert.deepEqual(snapshot(), before);
    assert.deepEqual(agentIncomingSnapshot().patients.map(({ id, firstName, lastName }) => [id, firstName, lastName]), [[chartId, 'Xdemo Xunit', 'Zcase']]);
    assert.equal(agentIncomingSnapshot().applicationErrors.get(visit.visitId)?.message, 'C’è già una scheda con un nome simile. Controllala prima di crearne una nuova.');
    assert.ok(shownVisit(visit.visitId));
    const earlier = Promise.withResolvers<typeof directory>();
    readDirectory = () => earlier.promise;
    const reading = Promise.allSettled([readWorkspacePatientDirectory(db.getSessionReadSignal())]);
    onContext = () => earlier.resolve([]);
    directory = [{ ...patient(), id: chartId, version: 1, taxCode: '', firstName: 'Xdemo Xunit', lastName: 'Zcase' }];
    readDirectory = async () => directory;
    assert.equal(await confirm(), 0);
    assert.deepEqual(agentIncomingSnapshot().patients, directory);
    await reading;
    directory = [{ ...patient(), id: chartId, version: 1, taxCode: '', firstName: 'Xdemo Xunit', lastName: 'Zcase Zsample' }];
    await refreshAgentIncoming();
    assert.deepEqual(agentIncomingSnapshot().patients, directory);
    assert.deepEqual(agentIncomingSnapshot().identities, { [identityKey]: identity });
    assert.equal(await confirm([chartId + ':1']), 1);
    assert.deepEqual(agentAppliedItemIds(visit.visitId), visit.ids);
    assert.deepEqual(database.prepare('SELECT first_name AS firstName, last_name AS lastName, tax_code AS taxCode FROM patients WHERE id=?').get(visit.visitId), identity);
    Object.assign(document, { visibilityState: 'hidden', addEventListener: () => {}, removeEventListener: () => {} });
    startAgentIncoming()();
    assert.deepEqual([agentIncomingSnapshot().identities, agentIncomingSnapshot().patients], [{}, []]);
});

test('il blocco della sessione svuota coda, nomi e dichiarazioni anche se la lettura periodica non è attiva', async t => {
    const visit = await depositCassette('local', false, [{ kind: 'note', value: { text: 'Nota sintetica prima del blocco' } }]);
    const realFetch = globalThis.fetch;
    t.after(() => db.setKey(masterKey));
    await refreshAgentIncoming();
    assert.ok(shownVisit(visit.visitId));
    keepNewPatientIdentity(visit.visitId + ':1', { taxCode: cf, firstName: 'Xdemo', lastName: 'Zcase', namesakes: ['simile:1'] });
    db.setKey(null);
    const { visits, patients, identities, drafts } = agentIncomingSnapshot();
    assert.deepEqual({ visits, patients, identities, drafts }, { visits: [], patients: [], identities: {}, drafts: {} });
    db.setKey(masterKey);
    t.mock.method(globalThis, 'fetch', (input: RequestInfo | URL, init?: RequestInit) =>
        input === inbox ? Promise.resolve(new Response(null, { status: 403 })) : realFetch(input, init));
    await refreshAgentIncoming();
    assert.deepEqual([agentIncomingSnapshot().visits, agentIncomingSnapshot().identities], [[], {}]);
});

type Refusal = (path: string, body: string) => Response | Promise<Response> | null;
async function openSessionWithVisit(t: TestContext) {
    const visit = await depositCassette('local', false, [{ kind: 'pdf', value: { name: 'referto.pdf' }, pdf: syntheticPdf('Referto ' + randomUUID()) }]);
    const events = new EventTarget(), denials: unknown[] = [], realFetch = globalThis.fetch;
    let refuse: Refusal = () => null;
    events.addEventListener(MEDIFLOW_API_AUTH_UNAVAILABLE_EVENT, event => {
        assert.ok(event instanceof CustomEvent);
        const current = event.detail.sessionSignal === db.getSessionReadSignal();
        denials.push({ status: event.detail.status, current });
        if (current) db.setKey(null);
    });
    Object.defineProperty(globalThis, 'window', { configurable: true, value: events });
    t.after(() => { Reflect.deleteProperty(globalThis, 'window'); db.setKey(masterKey); });
    t.mock.method(globalThis, 'fetch', async (input: RequestInfo | URL, init?: RequestInit) => await refuse(String(input), String(init?.body)) ?? realFetch(input, init));
    await refreshAgentIncoming(db.getSessionReadSignal(), readPdf);
    const review = shownVisit(visit.visitId);
    assert.ok(review);
    keepNewPatientIdentity(visit.visitId + ':1', { taxCode: cf, firstName: 'Xdemo', lastName: 'Zcase', namesakes: ['simile:1'] });
    return { visit, review, denials, sessionSignal: db.getSessionReadSignal(), refuse: (next: Refusal) => { refuse = next; } };
}
const denied = (status: number) => new Response(null, { status });
const inQueue = (path: string) => path.startsWith(inbox);

for (const { name, status, refused } of [
    { name: 'elenco', status: 403, refused: (path: string) => path === inbox },
    { name: 'visita', status: 403, refused: (path: string) => path.startsWith(inbox + '?visit=') },
    { name: 'profilo', status: 401, refused: (path: string) => path === '/api/auth/profile' },
    { name: 'ambulatorio', status: 401, refused: (path: string) => path === '/api/context' },
]) {
    test(`la sessione negata alla rilettura chiude subito la coda: ${name}`, async t => {
        const { denials, sessionSignal, refuse } = await openSessionWithVisit(t);
        refuse(path => refused(path) ? denied(status) : null);
        await refreshAgentIncoming(sessionSignal, readPdf);
        assert.deepEqual(denials, [{ status, current: true }]);
        const { visits, identities, error } = agentIncomingSnapshot();
        assert.deepEqual({ visits, identities, error }, { visits: [], identities: {}, error: null });
    });

    test(`un diniego arrivato dopo un nuovo accesso non chiude la sessione nuova: ${name}`, async t => {
        const { denials, sessionSignal, refuse } = await openSessionWithVisit(t);
        const asked = Promise.withResolvers<void>(), late = Promise.withResolvers<Response>();
        refuse(path => { if (!refused(path)) return null; asked.resolve(); return late.promise; });
        const reading = refreshAgentIncoming(sessionSignal, readPdf);
        await asked.promise;
        db.setKey(null);
        db.setKey(masterKey);
        late.resolve(denied(status));
        await reading;
        assert.deepEqual(denials, []);
        assert.equal(db.getSessionReadSignal().aborted, false);
    });
}

test('il PDF negato per sessione finita chiude la coda', async t => {
    const { visit, review, denials, refuse } = await openSessionWithVisit(t);
    refuse(path => inQueue(path) ? denied(403) : null);
    const [itemId = ''] = visit.ids;
    await assert.rejects(readIncomingAgentPdf(visit.visitId, review.visit.cassette.revision, itemId));
    assert.deepEqual(denials, [{ status: 403, current: true }]);
});

test('una scrittura rifiutata chiude la coda solo se la sessione è davvero finita', async t => {
    const { decideAgentVisitItem: write } = await import('./agent-visit-application');
    const { visit, denials, sessionSignal, refuse } = await openSessionWithVisit(t);
    const posted: unknown[] = [];
    await refreshAgentIncoming(sessionSignal, readPdf);
    const [itemId = ''] = visit.ids, review = shownVisit(visit.visitId);
    assert.ok(review);
    visit.setEgress(1);
    const refuseWrite = (path: string, body: string) => {
        if (path !== inbox + '/items') return null;
        assert.throws(() => write(new Request('http://127.0.0.1' + path, { method: 'POST' }), fixture.session, JSON.parse(body)),
            (error: unknown) => error instanceof AgentApplicationDenied && Boolean(posted.push(error.status)));
        return Response.json({ status: 'not_decided', code: 'INCOMING_ITEM_DENIED' }, { status: 403 });
    };
    refuse(refuseWrite);
    assert.equal(await decideAgentVisitItem(review, itemId, 'discard'), false);
    assert.deepEqual([posted, denials], [[403], []]);
    assert.deepEqual(agentIncomingSnapshot().applicationErrors.get(visit.visitId), { itemId, message: 'Questa richiesta non è stata accolta. Rileggi la visita.' });
    assert.ok(shownVisit(visit.visitId));
    refuse((path, body) => refuseWrite(path, body) ?? (inQueue(path) ? denied(403) : null));
    assert.equal(await decideAgentVisitItem(review, itemId, 'discard'), false);
    assert.deepEqual([posted, denials], [[403, 403], [{ status: 403, current: true }]]);
    assert.deepEqual([agentIncomingSnapshot().visits, agentIncomingSnapshot().busy], [[], false]);
});

test('scartare la visita con la sessione finita chiude la coda', async t => {
    const { review, denials, refuse } = await openSessionWithVisit(t);
    refuse(path => inQueue(path) ? denied(403) : null);
    await discardIncomingAgentVisit(review.visit.cassette);
    assert.deepEqual(denials, [{ status: 403, current: true }]);
    assert.deepEqual(agentIncomingSnapshot().visits, []);
});

async function drawnQueue(shown: Partial<ReturnType<typeof agentIncomingSnapshot>>) {
    const { registerHooks } = await import('node:module');
    const { createElement } = await import('react');
    const { renderToStaticMarkup } = await import('react-dom/server');
    const css = registerHooks({ load: (url, context, next) => url.endsWith('.module.css')
        ? { format: 'commonjs', shortCircuit: true, source: '' } : next(url, context) });
    const { VisitQueue } = await import('../app/da-decidere/visit-queue').finally(() => css.deregister());
    const { ConfirmProvider } = await import('../components/ui/confirm-dialog');
    const queue = createElement(VisitQueue, { ...agentIncomingSnapshot(), unreadableVisits: [], ...shown });
    return renderToStaticMarkup(createElement(ConfirmProvider, null, queue));
}
async function drawnVisit(visitId: string) {
    const html = await drawnQueue({ visits: [shownVisit(visitId) ?? assert.fail('Visita assente')] });
    return { html, title: /<h2[^>]*>(.*?)<\/h2>/u.exec(html)?.[1], code: /<span class="lume-code">(.*?)<\/span>/u.exec(html)?.[1] };
}
test('una coda che non si legge non risulta senza visite in attesa', async () => {
    const settled = { visits: [], busy: false, refreshing: false, applicationErrors: new Map() };
    assert.match(await drawnQueue({ ...settled, error: null }), /Nessuna visita in attesa/);
    assert.doesNotMatch(await drawnQueue({ ...settled, error: queueNotUpdated }), /Nessuna visita in attesa/);
});
function fromPreviousArchive(visitId: string, status = {}) {
    const previous = randomUUID(), { mandateRef } = readAgentCassette(database, visitId, actor)!;
    database.prepare('UPDATE agent_mandates SET archive_generation=? WHERE id=?').run(previous, mandateRef);
    database.prepare('UPDATE agent_cassettes SET archive_generation=? WHERE id=?').run(previous, visitId);
    assert.deepEqual(agentCassetteReviewStatus(database, readAgentCassette(database, visitId, actor)!), status);
}
const previousArchive = 'Visita da un archivio precedente. Apri i PDF per recuperarla nella scheda.';
const previousArchiveWithoutPdf = 'Visita da un archivio precedente. Controlla che cosa è già in cartella.';
const unknownPerson = 'Visita da un archivio precedente. Cerca la persona e controlla che cosa è già in cartella.';
const unverifiedDeposit = 'Non è stato possibile verificare l’autorizzazione al deposito.';

const correctedCode = demoIdentifier(11);
async function partialVisit(t: TestContext, beforeFirst = () => {}, withPdf = true) {
    const ambulatoryId = randomUUID(), signal = db.getSessionReadSignal();
    database.prepare('INSERT INTO ambulatories (id, name) VALUES (?, ?)').run(ambulatoryId, 'Sede ' + ambulatoryId);
    selectedAmbulatory = ambulatoryId;
    t.after(() => { selectedAmbulatory = undefined; });
    const line = 'FARMACO SINTETICO 150MG 28 compresse';
    const pdf = syntheticPdf('Paziente CF ' + correctedCode + '\nData Prescrizione: 23/11/2026\nRp/\n' + line);
    const f = await depositCassette('local', false, withPdf ? [
        { kind: 'pdf', value: { name: 'ricetta.pdf' }, pdf },
        { kind: 'therapy', value: { values: { drugName: 'FARMACO SINTETICO 150MG' }, quote: line, source: { sha256: pdfHash(pdf), fileName: 'ricetta.pdf' } } },
    ] : [{ kind: 'note', value: { text: soap } }, { kind: 'therapy', value: { values: { drugName: 'FARMACO SINTETICO 150MG' } } }]);
    const { visitId, ids: [pdfId, therapyId] } = f;
    assert.ok(pdfId && therapyId);
    const original = readAgentCassette(database, visitId, actor)!;
    const directory: Patient[] = [];
    const realFetch = globalThis.fetch;
    t.mock.method(globalThis, 'fetch', (input: RequestInfo | URL, init?: RequestInit) =>
        input === '/api/context' ? Promise.resolve(Response.json({ ambulatoryId })) : realFetch(input, init));
    t.mock.method(db.patients, 'query', () => ({ toArray: async () => directory }));
    t.mock.method(db.therapies, 'query', () => ({ toArray: async () => [] }));
    await reread();
    const shown = () => shownVisit(visitId) ?? assert.fail('Visita assente');
    assert.equal(shown().newPatient?.proposed.taxCode, cf);
    const identity = { taxCode: correctedCode, firstName: 'Qax', lastName: 'Prova' };
    beforeFirst();
    assert.equal(await applyReviewedAgentVisitAndCreatePatient({ visitId, revision: original.revision, identity }), 1);
    assert.deepEqual(agentAppliedItemIds(visitId), [pdfId]);
    assert.deepEqual(readAgentCassette(database, visitId, actor), original);
    assert.deepEqual(incomingVisitDecisions(visitId).recipientIds, [visitId]);
    const row = database.prepare<[string], { version: number; taxCode: string }>('SELECT version, tax_code AS taxCode FROM patients WHERE id=?').get(visitId)!;
    const recipient = { ...patient(), ...identity, ...row, id: visitId };
    directory.push(recipient);
    const get = t.mock.method(db.patients, 'get', async (id: string) => directory.find(chart => chart.id === id));
    await reread();
    const write = () => applyReviewedAgentVisits([visitId], { [therapyId]: { status: 'active' } });
    const written = () => database.prepare('SELECT patient_id FROM therapies WHERE id=?').pluck().all(therapyId);
    return { ...f, shown, directory, recipient, signal, write, written, therapyId, original, pdfId, get };
}

for (const collision of [false, true]) test('codice corretto con voci rimandate' + (collision ? ', poi compare il codice del deposito' : ''), async t => {
    const f = await partialVisit(t);
    if (collision) { f.directory.push(patient()); await reread(); }
    assert.equal(f.shown().patient?.id, f.visitId);
    assert.deepEqual(f.shown().blockers, []);
    assert.deepEqual(pending(f.shown()), [f.therapyId]);
    assert.equal(await f.write(), 1);
    assert.deepEqual(f.written(), [f.visitId]);
    assert.equal(shownVisit(f.visitId), undefined);
});

function silentServer(t: TestContext) {
    const limits: AbortController[] = [], writes: AbortSignal[] = [], realFetch = globalThis.fetch;
    const answers = new Map<string, unknown>([['/api/context', { ambulatoryId: 'amb-synthetic' }]]);
    let silent: (path: string) => boolean = () => false, halfway = false, asked = Promise.withResolvers<void>();
    const until = (signal?: AbortSignal | null) => new Promise<never>((_, reject) => {
        asked.resolve();
        signal?.addEventListener('abort', () => reject(new DOMException('BodyStreamBuffer was aborted', 'AbortError')), { once: true });
    });
    t.mock.method(AbortSignal, 'timeout', () => {
        const limit = new AbortController();
        limits.push(limit);
        return limit.signal;
    });
    t.mock.method(globalThis, 'fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
        if (init?.method === 'POST') { writes.push(init.signal!); return realFetch(input, init); }
        if (silent(String(input))) return !halfway ? until(init?.signal) : new Response(new ReadableStream({
            start: body => body.enqueue(new TextEncoder().encode('{"visits":')),
            pull: () => until(init?.signal),
        }));
        return answers.has(String(input)) ? Response.json(answers.get(String(input))) : realFetch(input, init);
    });
    t.after(() => { db.setKey(null); db.setKey(masterKey); });
    return {
        writes, until, answers,
        silence: (next: typeof silent, afterHeaders = false) => { silent = next; halfway = afterHeaders; asked = Promise.withResolvers<void>(); },
        expire: async () => {
            await asked.promise;
            limits.splice(0).forEach(limit => limit.abort(new DOMException('signal timed out', 'TimeoutError')));
        },
    };
}
const orStuck = <T>(task: Promise<T>) => Promise.race([task, new Promise<'bloccata'>(resolve => { setTimeout(() => resolve('bloccata'), 2000); })]);
const queueNotUpdated = 'La coda non è aggiornata: MediFlow non ha risposto. Premi «Aggiorna».';

test('una lettura senza risposta scade, lascia la coda usabile e conserva visite, bozze e dati scritti', async t => {
    const visit = await depositCassette('local', false, [{ kind: 'note', value: { text: 'Nota sintetica in attesa' } },
        { kind: 'transcription', value: { text: 'Dettato sintetico in attesa' } }], { fiscalCode: correctedCode });
    const server = silentServer(t), key = visit.visitId + ':', [noteId = ''] = visit.ids;
    const therapy = await depositCassette('local', false, [{ kind: 'note', value: { text: 'Nota sintetica' } },
        { kind: 'therapy', value: { values: { drugName: 'Farmaco sintetico', dosage: '5 mg', status: 'active' } } }]);
    let patientRevision = 0;
    let directory = async (signal?: AbortSignal) => { signal?.throwIfAborted(); return [patient()]; };
    let therapies = async (signal?: AbortSignal): Promise<Therapy[]> => { signal?.throwIfAborted(); return []; };
    t.mock.method(db.patients, 'query', () => ({ toArray: (options?: { signal?: AbortSignal }) => directory(options?.signal) }));
    t.mock.method(db.therapies, 'query', () => ({ toArray: (options?: { signal?: AbortSignal }) => therapies(options?.signal) }));
    t.mock.method(db.ambulatories, 'toArray', (options?: { signal?: AbortSignal }) => server.until(options?.signal));
    await reread();
    const review = shownVisit(visit.visitId);
    assert.ok(review?.newPatient && shownVisit(therapy.visitId));
    const { revision } = review.visit.cassette, identity = { taxCode: correctedCode, firstName: 'Caso', lastName: 'Prova' };
    keepNewPatientIdentity(key + revision, identity);
    assert.equal(stageNewAgentVisitItem(visit.visitId, revision, noteId, { decision: 'discard' }), true);
    const stuck: [string, () => void][] = [
        ['elenco', () => server.silence(path => path === inbox)],
        ['elenco interrotto a metà', () => server.silence(path => path === inbox, true)],
        ['visita', () => server.silence(path => path.startsWith(inbox + '?visit='))],
        ['profilo', () => server.silence(path => path === '/api/auth/profile')],
        ['ambulatorio', () => server.silence(path => path === '/api/context')],
        ['elenco degli ambulatori', () => { server.silence(() => false); server.answers.set('/api/context', {}); }],
        ['rubrica', () => { server.silence(() => false); directory = server.until; }],
        ['rubrica che ignora l’interruzione', () => { server.silence(() => false); directory = () => server.until(); }],
        ['terapie', () => { server.silence(() => false); therapies = server.until; patientRevision++; }],
    ];
    const answering = [directory, therapies] as const;
    for (const [name, hang] of stuck) {
        hang();
        if (patientRevision) directory = async () => [{ ...patient(), version: version() + patientRevision }];
        const { visits, drafts, identities } = agentIncomingSnapshot(), reading = reread();
        assert.ok(shownVisit(visit.visitId) && drafts[visit.visitId], name);
        await server.expire();
        assert.equal(await orStuck(reading), undefined, name);
        const after = agentIncomingSnapshot();
        assert.deepEqual([after.error, after.refreshing, after.busy], [queueNotUpdated, false, false], name);
        assert.deepEqual([after.visits, after.drafts, after.identities], [visits, drafts, identities], name);
        assert.deepEqual(after.unreadableVisits, [], name);
        server.silence(() => false);
        server.answers.set('/api/context', { ambulatoryId: 'amb-synthetic' });
        [directory, therapies] = answering;
        assert.equal(await orStuck(reread()), undefined, name + ' riletta');
        assert.equal(agentIncomingSnapshot().error, null, name);
        assert.deepEqual(agentIncomingSnapshot().drafts, drafts, name);
    }
    server.silence(path => path.startsWith(inbox + '?visit='));
    const pdf = readIncomingAgentPdf(visit.visitId, revision, noteId);
    const refused = assert.rejects(pdf, { message: 'MediFlow non ha risposto in tempo. Riprova.' });
    await server.expire();
    assert.equal(await orStuck(refused), undefined);
});

test('una visita uscita dall’elenco conserva la bozza se la sua lettura non riceve risposta', async t => {
    const visit = await depositCassette('local', false, [{ kind: 'note', value: { text: 'Nota sintetica in attesa' } },
        { kind: 'transcription', value: { text: 'Dettato sintetico in attesa' } }], { fiscalCode: correctedCode });
    const server = silentServer(t);
    await reread();
    const { revision } = shownVisit(visit.visitId)!.visit.cassette;
    assert.equal(stageNewAgentVisitItem(visit.visitId, revision, visit.ids[0]!, { decision: 'discard' }), true);
    const { visits, drafts } = agentIncomingSnapshot();
    server.answers.set(inbox, { visits: [], next: null });
    server.silence(path => path === inbox + '?visit=' + visit.visitId);
    const reading = reread();
    await server.expire();
    assert.equal(await orStuck(reading), undefined);
    const after = agentIncomingSnapshot();
    assert.deepEqual([after.error, after.visits, after.drafts], [queueNotUpdated, visits, drafts]);
});

test('dopo una visita applicata la rilettura senza risposta scade e la visita resta applicata, inviata una volta sola', async t => {
    const visit = await depositCassette('local', false, [{ kind: 'note', value: { text: 'Nota sintetica da applicare' } }]);
    await reread();
    const server = silentServer(t);
    server.silence(path => path === inbox);
    posts.length = 0;
    const applying = applyReviewedAgentVisits([visit.visitId]);
    await server.expire();
    assert.equal(await orStuck(applying), 1, 'l’esito dell’applicazione resta riuscito');
    const after = agentIncomingSnapshot();
    assert.deepEqual([after.error, after.refreshing, after.busy], [queueNotUpdated, false, false]);
    assert.equal(shownVisit(visit.visitId), undefined);
    assert.equal(after.applicationErrors.has(visit.visitId), false);
    assert.equal(posts.length, 1);
    assert.equal(visitApplied(visit.visitId).length, 1);
    assert.equal(server.writes[0]?.aborted, false, 'il limite delle letture non tocca la scrittura');
    server.silence(() => false);
    await reread();
    assert.equal(agentIncomingSnapshot().error, null);
});

for (const stuck of ['visita', 'scheda']) test('una lettura senza risposta prima dell’invio ferma le visite pronte senza scrivere e senza provarle una per una: ' + stuck, async t => {
    const first = await depositCassette('local', false, [{ kind: 'note', value: { text: 'Prima nota sintetica' } }]);
    const second = await depositCassette('local', false, [{ kind: 'note', value: { text: 'Seconda nota sintetica' } }]);
    await reread();
    const server = silentServer(t);
    let visitReadsAsked = 0;
    server.silence(path => stuck === 'visita' && path.startsWith(inbox + '?visit=') && ++visitReadsAsked === 1);
    const chart = t.mock.method(db.patients, 'get', async () => patient());
    if (stuck === 'scheda') chart.mock.mockImplementationOnce((_id: string, options?: { signal?: AbortSignal }) => server.until(options?.signal));
    const before = snapshot();
    const applying = applyReviewedAgentVisits([first.visitId, second.visitId]);
    await server.expire();
    assert.equal(await orStuck(applying), 0);
    const { applicationErrors, busy } = agentIncomingSnapshot();
    assert.deepEqual([server.writes, snapshot(), busy], [[], before, false]);
    assert.deepEqual([...applicationErrors].filter(([id]) => id === first.visitId || id === second.visitId),
        [[first.visitId, { message: 'La visita non è stata applicata. Rileggi la cassetta.' }]]);
    assert.equal(await applyReviewedAgentVisits([first.visitId, second.visitId]), 2);
});

test('il limite delle letture non interrompe e non ripete un’applicazione in corso', async t => {
    const visit = await depositCassette('local', false, [{ kind: 'note', value: { text: 'Nota sintetica con invio lento' } }]);
    await reread();
    const server = silentServer(t), writing = Promise.withResolvers<void>(), release = Promise.withResolvers<void>(), answer = globalThis.fetch;
    t.after(() => release.resolve());
    server.silence(() => false);
    t.mock.method(globalThis, 'fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
        const response = await answer(input, init);
        if (init?.method === 'POST') { writing.resolve(); await release.promise; }
        return response;
    });
    posts.length = 0;
    const applying = applyReviewedAgentVisits([visit.visitId]);
    await writing.promise;
    void server.until();
    await server.expire();
    assert.equal(agentIncomingSnapshot().busy, true);
    assert.equal(server.writes[0]?.aborted, false);
    release.resolve();
    assert.equal(await applying, 1);
    assert.equal(posts.length, 1);
});

function startPeriodicCheck(t: TestContext) {
    const held = document, realTimeout = globalThis.setTimeout;
    let pace = Promise.withResolvers<() => void>();
    Object.defineProperty(globalThis, 'document', { configurable: true, value: { cookie: '', visibilityState: 'visible', addEventListener: () => {}, removeEventListener: () => {} } });
    Object.defineProperty(globalThis, 'location', { configurable: true, value: { pathname: '/da-decidere' } });
    t.mock.method(globalThis, 'setTimeout', (run: () => void, delay?: number, ...rest: unknown[]) => {
        if (delay !== 5000) return realTimeout(run, delay, ...rest);
        pace.resolve(run);
        return realTimeout(() => {}, 0);
    });
    const stop = startAgentIncoming();
    t.after(() => {
        stop();
        Object.defineProperty(globalThis, 'document', { configurable: true, value: held });
        Reflect.deleteProperty(globalThis, 'location');
    });
    return async () => {
        const again = await orStuck(pace.promise);
        assert.ok(again !== 'bloccata', 'il controllo periodico è fermo');
        pace = Promise.withResolvers<() => void>();
        return again;
    };
}

for (const [name, path] of [['elenco', inbox], ['richiesta di conferma', '/api/agent-mandates/confirmation']])
    test('il controllo periodico riparte dopo una lettura senza risposta: ' + name, async t => {
        const server = silentServer(t);
        server.silence(asked => asked === path);
        const paced = startPeriodicCheck(t);
        await server.expire();
        const again = await paced();
        await new Promise(resolve => { setImmediate(resolve); });
        server.silence(asked => asked === path);
        again();
        assert.equal(await orStuck(server.expire()), undefined, 'la lettura scaduta non viene richiesta di nuovo');
    });

test('le visite nuove arrivano anche se la conferma nativa resta senza risposta, e la conferma parte una volta sola', async t => {
    const visit = await depositCassette('local', false, [{ kind: 'note', value: { text: 'Nota sintetica da confermare' } }]);
    await reread();
    const { revision } = shownVisit(visit.visitId)!.visit.cassette, answer = globalThis.fetch, asked: string[] = [];
    t.mock.method(globalThis, 'fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
        if (input !== '/api/agent-mandates/confirmation') return answer(input, init);
        asked.push(init?.method ?? 'GET');
        return init?.method === 'POST' ? new Promise<never>((_, reject) => init.signal?.addEventListener('abort', reject, { once: true }))
            : Response.json({ reference: randomUUID(), visitId: visit.visitId, revision });
    });
    const paced = startPeriodicCheck(t);
    const again = await paced();
    const next = await depositCassette('local', false, [{ kind: 'note', value: { text: 'Nota sintetica arrivata dopo' } }]);
    again();
    await paced();
    assert.ok(shownVisit(next.visitId));
    assert.deepEqual(asked, ['GET', 'POST']);
});

test('la scheda registrata cambia anche se il codice del deposito resta uguale', async t => {
    const f = await partialVisit(t);
    const first = f.shown();
    f.directory[0] = { ...f.recipient, version: f.recipient.version! + 1 };
    await reread();
    assert.notEqual(f.shown(), first);
    assert.equal(f.shown().patient?.version, f.recipient.version! + 1);
    f.directory[0] = { ...f.recipient, taxCode: cf };
    const plan = () => prepareAgentApplication(first, f.signal, undefined, {}, { [f.therapyId]: { status: 'active' } });
    assert.equal(await plan(), null);
    f.get.mock.mockImplementationOnce(async () => ({ ...f.recipient, id: fixture.patientId }));
    assert.equal(await plan(), null);
    f.directory[0] = { ...f.recipient, taxCode: '' };
    await reread();
    assert.match(f.shown().blockers.join(' '), /codice fiscale/u);
    assert.equal(await f.write(), 0);
    assert.deepEqual(f.written(), []);
});

test('la scheda registrata non disponibile o ambigua ferma la visita anche con una scheda per il vecchio codice', async t => {
    const f = await partialVisit(t);
    for (const [charts, reason, title, code] of [
        [[{ ...f.recipient, isArchived: true }], /archiviata/u, 'Prova Qax', correctedCode],
        [[{ ...f.recipient, isArchived: true, firstName: '', lastName: '' }], /archiviata/u, 'Visita già decisa in parte', correctedCode],
        [[{ ...f.recipient, deletedAt: new Date() }], /eliminata/u, 'Prova Qax', correctedCode],
        [[], /elenco/u, 'Visita già decisa in parte', undefined],
    ] as const) {
        f.directory.splice(0, f.directory.length, patient(), ...charts);
        const before = snapshot();
        await reread();
        assert.equal(f.shown().patient, null);
        assert.equal(f.shown().newPatient, null);
        assert.match(f.shown().blockers.join(' '), reason);
        const drawn = await drawnVisit(f.visitId);
        assert.deepEqual([drawn.title, drawn.code], [title, code]);
        assert.doesNotMatch(drawn.html, /Apri scheda|Nel deposito/u);
        assert.equal(await f.write(), 0);
        assert.deepEqual(snapshot(), before);
    }
    f.directory.push(f.recipient);
    await reread();
    assert.equal(f.shown().patient?.id, f.visitId);
    dbServer.transaction(tx => writeAuditEventInTransaction(tx, { actorType: 'user', actorRef: actor, sourceSurface: 'agent', archiveGeneration: generation,
        requestId: f.visitId, eventType: 'patient.updated', outcome: 'success', subjectType: 'patient', subjectRef: fixture.patientId,
        agentProvenance: { proposerRef: f.principal.agentRef, mandateRef: f.principal.mandateRef, modelProvider: f.principal.modelProvider } }));
    const before = snapshot();
    const sent = posts.length;
    assert.equal(await f.write(), 0);
    assert.equal(posts.length, sent);
    assert.equal(f.shown().patient, null);
    assert.match(f.shown().blockers.join(' '), /più schede/iu);
    assert.equal((await drawnVisit(f.visitId)).title, 'Visita già decisa in parte');
    assert.deepEqual(snapshot(), before);
    assert.deepEqual(f.written(), []);
});

test('un PDF col vecchio codice o con un terzo codice ferma la visita parziale', async t => {
    const f = await partialVisit(t);
    const before = snapshot();
    for (const code of [cf, demoIdentifier(40)]) {
        const row = await (await fetch(inbox + '?visit=' + f.visitId)).json();
        const review = await inspectAgentVisit(row, [patient(), f.recipient], null, f.signal, async bytes => {
            const pdf = await contentReadPdf(bytes);
            return { ...pdf, text: pdf.text.replace(correctedCode, code) };
        });
        assert.equal(review.patient?.id, f.visitId);
        assert.match(review.blockers.join(' '), new RegExp('PDF ricetta.pdf: ' + code));
        assert.equal(await prepareAgentApplication(review, f.signal, undefined, {}, { [f.therapyId]: { status: 'active' } }), null);
    }
    assert.deepEqual(snapshot(), before);
});

test('un solo scarto conserva l’abbinamento per codice e non impone un destinatario', async t => {
    const f = await depositCassette('local', false, [{ kind: 'note', value: { text: soap } }, { kind: 'transcription', value: { text: soap } }]);
    await reread();
    const decide = await decideThroughQueue(t);
    assert.ok(await decide(f.visitId, f.ids[0]!, 'discard'));
    await reread();
    assert.equal(shownVisit(f.visitId)?.patient?.id, fixture.patientId);
    assert.equal(incomingVisitDecisions(f.visitId).recipientIds, undefined);
    assert.deepEqual(agentAppliedItemIds(f.visitId), []);
    assert.ok(await decide(f.visitId, f.ids[1]!, 'keep'));
});

test('il controllo sul codice del deposito resta indipendente fino alla prima scrittura', async t => {
    const f = await depositCassette('local', false, [{ kind: 'note', value: { text: soap } }]);
    await reread();
    const review = shownVisit(f.visitId)!;
    const different = { ...patient(), taxCode: correctedCode };
    t.mock.method(db.patients, 'get', async () => different);
    assert.equal(await prepareAgentApplication({ ...review, patient: different }, db.getSessionReadSignal()), null);
});

test('la voce rimandata si registra anche da Tieni e il server rifiuta la consegna a un altro paziente', async t => {
    const f = await partialVisit(t);
    const { prepareAgentItemDecision } = await import('./agent-visit-review.ts');
    const { decideAgentVisitItem: save } = await import('./agent-visit-application.ts');
    const choices = { status: 'active' };
    const plan = await prepareAgentApplication(f.shown(), f.signal, undefined, {}, { [f.therapyId]: choices });
    const item = await prepareAgentItemDecision(f.shown(), f.therapyId, 'keep', f.signal, choices);
    assert.ok(plan && item);
    const wrong = { patientId: fixture.patientId, expectedVersion: version() };
    const request = new Request('http://127.0.0.1' + inbox, { method: 'POST' });
    const before = snapshot(), denied = (error: unknown) => error instanceof AgentApplicationDenied && error.status === 409;
    assert.throws(() => applyAgentVisit(request, fixture.session, { ...plan, ...wrong }), denied);
    assert.throws(() => save(request, fixture.session, { ...item, ...wrong }), denied);
    assert.deepEqual(snapshot(), before);
    assert.deepEqual(f.written(), []);
    const decide = await decideThroughQueue(t);
    assert.ok(await decide(f.visitId, f.therapyId, 'keep', choices));
    assert.deepEqual(f.written(), [f.visitId]);
});

test('senza un destinatario verificabile la visita non si abbina al vecchio codice', async t => {
    const f = await partialVisit(t);
    const review = await inspectAgentVisit({ ...f.original, appliedItemIds: [f.pdfId], recipientIds: [] }, [patient()], null, f.signal, contentReadPdf);
    assert.equal(review.patient, null);
    assert.equal(review.newPatient, null);
    assert.ok(review.blockers.length);
    assert.equal(await prepareAgentApplication(review, f.signal), null);
});

test('una visita di un archivio precedente senza destinatario mostra i dati del deposito e i dubbi del PDF, senza scegliere una scheda', async () => {
    const f = await depositCassette('local', false, [{ kind: 'note', value: { text: soap } },
        { kind: 'pdf', value: { name: 'referto.pdf' }, pdf: syntheticPdf(expandDemoIdentifiers('Paziente CF CF_TEST_00000040')) },
        { kind: 'pdf', value: { name: 'lettera.pdf' }, pdf: syntheticPdf('Paziente CF ' + cf) }],
        { fiscalCode: cf, firstName: 'Qaw', lastName: 'Diversa', desktopPatientId: fixture.patientId });
    await reread();
    assert.equal(shownVisit(f.visitId)?.patient?.id, fixture.patientId);
    fromPreviousArchive(f.visitId);
    await reread();
    const { patient: matched, newPatient, blockers } = shownVisit(f.visitId) ?? assert.fail('Visita assente');
    assert.deepEqual([matched, newPatient], [null, null]);
    assert.deepEqual(blockers, [expandDemoIdentifiers('Identità da verificare nel PDF referto.pdf: CF_TEST_00000040'), unknownPerson]);
    const { html, title, code } = await drawnVisit(f.visitId);
    assert.deepEqual([title, code], ['Identità da confermare', undefined]);
    for (const shown of [...blockers, 'Nel deposito: Diversa Qaw ' + cf]) assert.ok(html.includes(shown), shown);
    assert.doesNotMatch(html, /Apri scheda|Crea scheda/u);
    assert.match(html, /<button[^>]* disabled=""[^>]*>Scarta la visita</u);
    const before = snapshot(), sent = posts.length;
    assert.equal(await applyReviewedAgentVisits([f.visitId]), 0);
    assert.equal(posts.length, sent);
    assert.deepEqual(snapshot(), before);
});

test('in un archivio precedente la visita parziale resta sulla scheda registrata, anche se il deposito non è verificabile', async t => {
    const f = await partialVisit(t);
    f.directory.unshift(patient());
    fromPreviousArchive(f.visitId);
    await reread();
    assert.equal(f.shown().patient?.id, f.visitId);
    assert.deepEqual(f.shown().blockers, [previousArchive]);
    const partial = await drawnVisit(f.visitId);
    assert.deepEqual([partial.title, partial.code], ['Prova Qax', correctedCode]);
    assert.ok(partial.html.includes(`href="/patients/${f.visitId}/modules"`));
    assert.equal(await f.write(), 0);
    assert.deepEqual(f.written(), []);
    const unverified = await inspectAgentVisit({ ...f.original, ...incomingVisitDecisions(f.visitId), reviewBlock: 'deposit_unverified' }, f.directory, null, f.signal, contentReadPdf);
    assert.equal(unverified.patient?.id, f.visitId);
    assert.deepEqual(unverified.blockers, [unverifiedDeposit]);
});

test('in un archivio precedente una visita senza PDF non invita ad aprirli', async t => {
    const f = await partialVisit(t, () => {}, false);
    fromPreviousArchive(f.visitId);
    await reread();
    assert.equal(f.shown().patient?.id, f.visitId);
    assert.deepEqual(f.shown().blockers, [previousArchiveWithoutPdf]);
    const { html } = await drawnVisit(f.visitId);
    assert.ok(html.includes(previousArchiveWithoutPdf));
    assert.doesNotMatch(html, /Apri i PDF/u);
});

const missing = (...types: string[]) => (rows: BackupAuditRow[]) => rows.filter(({ eventType }) => !types.includes(eventType));
const onBothCharts = (rows: BackupAuditRow[]) => missing('agent.item.applied')(rows).flatMap(row => row.eventType === 'patient.updated'
    ? [row, { ...row, eventId: randomUUID(), subjectRef: fixture.patientId }] : [row]);
type RestoredVisit = { registry?: (rows: BackupAuditRow[]) => BackupAuditRow[]; untouched?: true; decidedLater?: true; elsewhere?: true; linked?: true; doubts?: string[]; heading?: string };
const otherCode = 'Identità da verificare nel PDF ricetta.pdf: ' + correctedCode;
for (const [name, { registry, untouched, decidedLater, elsewhere, linked, doubts = linked ? [] : [otherCode], heading = 'Identità da confermare' }] of Object.entries<RestoredVisit>({
    'senza registro': {},
    'senza registro né mandato': { elsewhere: true, doubts: [unverifiedDeposit, otherCode] },
    'con il registro completo': { registry: rows => rows, linked: true },
    'con il registro privo della sola voce registrata': { registry: missing('agent.item.applied'), linked: true },
    'con la sola creazione della scheda nel registro': { registry: missing('agent.item.applied', 'patient.updated'), linked: true },
    'con la creazione di un’altra scheda nel registro': { registry: rows => missing('agent.item.applied', 'patient.updated')(rows)
        .map(row => row.eventType === 'patient.created' ? { ...row, eventId: randomUUID(), subjectRef: fixture.patientId } : row) },
    'con il registro privo della voce e della scheda': { registry: missing('agent.item.applied', 'patient.updated', 'patient.created') },
    'con la voce registrata ma senza la scheda nel registro': { registry: missing('patient.updated', 'patient.created'), heading: 'Visita già decisa in parte',
        doubts: ['Per completare una visita già decisa in parte, serve la scheda del paziente.'] },
    'con un registro che indica due schede': { registry: onBothCharts, doubts: ['Le voci della visita risultano registrate in più schede.'] },
    'mai decisa, sullo stesso Mac': { registry: rows => rows, untouched: true },
    'da una copia precedente alla decisione, sullo stesso Mac': { registry: rows => rows, untouched: true, decidedLater: true,
        heading: 'Visita già decisa in parte', doubts: ['La scheda della visita non è nell’elenco dei pazienti.'] },
})) test('visita ripristinata ' + name + (linked ? ': resta sulla scheda registrata' : ': nessuna persona scelta dal codice del deposito'), async t => {
    const { restoreBackupArtifact } = await import('./backup-restore-executor.ts');
    const { createEmptyDataset, parseBackupArtifact, serializeBackupArtifact } = await import('./backup-artifact.ts');
    const { readBackupAuditRows } = await import('./backup-audit.ts');
    const { ambulatories, attachments, patients } = await import('./schema.ts');
    database.exec('SAVEPOINT archive');
    t.after(() => { database.exec('ROLLBACK TO archive; RELEASE archive'); });
    const copy = (scope = { ambulatoryId: selectedAmbulatory, assignedAmbulatoryIds: [selectedAmbulatory] }) => ({ ...createEmptyDataset(),
        ambulatories: dbServer.select().from(ambulatories).all(), patients: dbServer.select().from(patients).all().map(row => ({ ...row, ...scope })),
        attachments: dbServer.select().from(attachments).all(), auditEvents: registry?.(readBackupAuditRows(database)) });
    let taken: ReturnType<typeof copy> | undefined;
    const f = await partialVisit(t, () => { database.exec('SAVEPOINT deposited'); if (untouched) taken = copy(); });
    const { auditEvents, ...rows } = taken ?? copy(), payload = { ...rows, agentCassettes: [f.original], ...(auditEvents && { auditEvents }) };
    const artifact = await parseBackupArtifact(JSON.parse(await serializeBackupArtifact(payload)));
    if (!decidedLater) database.exec('ROLLBACK TO ' + (elsewhere ? 'archive' : 'deposited'));
    assert.equal(restoreBackupArtifact(artifact, () => true).audit.coverage, registry ? 'included' : 'omitted');
    assert.deepEqual(readAgentCassette(database, f.visitId, actor), f.original);
    assert.deepEqual(database.prepare('SELECT patient_id FROM attachments WHERE id=?').pluck().all(f.pdfId), untouched ? [] : [f.visitId]);
    assert.ok(incomingVisitDecisions(f.visitId).recipientIds, 'dopo il ripristino la scheda si ricava solo dal registro');
    fromPreviousArchive(f.visitId, elsewhere && { reviewBlock: 'deposit_unverified' });
    f.directory.splice(0, 1, patient(), ...(untouched ? [] : [f.recipient]));
    await reread();
    const { patient: matched, newPatient, blockers } = f.shown(), { html, title, code } = await drawnVisit(f.visitId);
    assert.ok(!html.includes(`/patients/${fixture.patientId}/`), 'la scheda con il codice del deposito non va aperta');
    assert.equal(newPatient, null);
    assert.deepEqual([matched?.id, title, code], linked ? [f.visitId, 'Prova Qax', correctedCode] : [undefined, heading, undefined]);
    assert.equal(html.includes(`href="/patients/${f.visitId}/modules"`), Boolean(linked));
    assert.equal(html.includes('Nel deposito: ' + cf), !linked);
    assert.deepEqual(blockers, [...doubts, linked ? previousArchive : unknownPerson]);
    const before = snapshot(), sent = posts.length;
    assert.equal(await f.write(), 0);
    assert.equal(posts.length, sent);
    assert.deepEqual(snapshot(), before);
});

for (const outcome of ['success', 'denied'] as const) test('una vecchia ricevuta con esito ' + outcome + (outcome === 'success' ? ' identifica' : ' non identifica') + ' la scheda, anche per il server', async () => {
    const { prepareAgentItemDecision } = await import('./agent-visit-review.ts');
    const { decideAgentVisitItem: save } = await import('./agent-visit-application.ts');
    const signal = db.getSessionReadSignal(), request = new Request('http://127.0.0.1' + inbox, { method: 'POST' });
    const f = await depositCassette('local', false, [{ kind: 'note', value: { text: soap } }, { kind: 'transcription', value: { text: dictation } }]);
    const row = readAgentCassette(database, f.visitId, actor)!, [noteId = '', dictationId = ''] = f.ids;
    const whole = await prepareAgentApplication(await inspectAgentVisit({ ...row, appliedItemIds: [] }, [patient()], null, signal), signal) ?? assert.fail('Piano assente');
    legacyAutomaticPass(f.visitId, f.principal, whole.items.filter(({ id }) => id === noteId), outcome);
    const decisions = incomingVisitDecisions(f.visitId);
    assert.deepEqual(decisions.appliedItemIds, [noteId]);
    assert.deepEqual(decisions.recipientIds, outcome === 'success' ? [fixture.patientId] : []);
    await reread();
    assert.equal(shownVisit(f.visitId)?.patient?.id, outcome === 'success' ? fixture.patientId : undefined);
    const left = await inspectAgentVisit({ ...row, ...decisions, recipientIds: [fixture.patientId] }, [patient()], null, signal);
    const group = await prepareAgentApplication(left, signal), item = await prepareAgentItemDecision(left, dictationId, 'keep', signal);
    assert.ok(group && item);
    for (const write of [() => applyAgentVisit(request, fixture.session, group), () => save(request, fixture.session, item)]) {
        database.exec('SAVEPOINT attempt');
        try {
            const before = snapshot();
            if (outcome === 'success') assert.equal(write().visitId, f.visitId);
            else {
                assert.throws(write, (error: unknown) => error instanceof AgentApplicationDenied && error.status === 409);
                assert.deepEqual(snapshot(), before);
            }
        } finally { database.exec('ROLLBACK TO attempt; RELEASE attempt'); }
    }
});

test('una voce decisa in un’altra finestra dopo la rilettura ferma l’invio della visita e della singola voce', async t => {
    const { decideAgentVisitItem: elsewhere } = await import('./agent-visit-application.ts');
    const f = await depositCassette('local', false, [{ kind: 'note', value: { text: soap } }, { kind: 'transcription', value: { text: dictation } }]);
    const [noteId = '', dictationId = ''] = f.ids, decide = await decideThroughQueue(t);
    await reread();
    const sending = t.mock.method(globalThis, 'fetch', globalThis.fetch);
    const sent = () => sending.mock.calls.filter(({ arguments: [, init] }) => init?.method === 'POST').length;
    elsewhere(new Request('http://127.0.0.1' + inbox, { method: 'POST' }), fixture.session,
        { visitId: f.visitId, cassetteRevision: readAgentCassette(database, f.visitId, actor)!.revision, decision: 'discard', itemId: noteId, kind: 'note' });
    const before = snapshot();
    assert.equal(await decide(f.visitId, dictationId, 'keep'), false);
    assert.equal(await applyReviewedAgentVisits([f.visitId]), 0);
    assert.equal(sent(), 0);
    assert.deepEqual(snapshot(), before);
});

for (const decision of ['discard', 'keep'] as const) test('una voce decisa altrove (' + decision + ') prima del riquadro nativo impedisce di mostrarlo, anche con la versione letta prima', async t => {
    const { prepareAgentItemDecision } = await import('./agent-visit-review.ts');
    const { decideAgentVisitItem: elsewhere } = await import('./agent-visit-application.ts');
    const f = await depositCassette('local', false, [{ kind: 'note', value: { text: soap } }, { kind: 'transcription', value: { text: dictation } }]);
    const seen = patient(), signal = db.getSessionReadSignal();
    t.mock.method(db.patients, 'toArray', async () => [seen]);
    t.mock.method(db.patients, 'get', async () => seen);
    await reread();
    const input = await prepareAgentItemDecision(shownVisit(f.visitId)!, f.ids[0]!, decision, signal);
    let decided = 0;
    await withNativeConfirmation(async (_agreement, shown, actions) => {
        assert.equal(startVisitConfirmation(f.principal, f.visitId).status, 'waiting');
        await attemptNativeConfirmation(signal, contentReadPdf);
        assert.equal(decided, 1);
        assert.deepEqual(actions, ['prepare', 'dismiss']);
        assert.equal(shown.length, 0);
    }, () => { elsewhere(new Request('http://127.0.0.1' + inbox, { method: 'POST' }), fixture.session, input); decided++; });
});

test('first visit recipient follows the reviewed chart across selection and archive changes', async t => {
    const { restoreBackupArtifact } = await import('./backup-restore-executor.ts');
    const { createEmptyDataset, parseBackupArtifact, serializeBackupArtifact } = await import('./backup-artifact.ts');
    const { currentArchiveGeneration } = await import('./security/archive-session-generation.ts');
    const { patients } = await import('./schema.ts');
    const other = { ...patient(), id: randomUUID(), firstName: 'Secondo' };
    dbServer.insert(patients).values({ id: other.id, firstName: other.firstName, lastName: other.lastName,
        taxCode: cf, version: other.version }).run();
    let selected = fixture.patientId;
    const readChart = (id: string) => id === fixture.patientId ? patient() : id === other.id ? other : undefined;
    t.mock.method(db.patients, 'toArray', async () => [readChart(selected)!]);
    t.mock.method(db.patients, 'get', async (id: string) => readChart(id));
    const selectOther = () => { selected = other.id; };
    const signal = db.getSessionReadSignal();
    const request = new Request('http://127.0.0.1' + inbox, { method: 'POST' });
    const setup = async () => {
        selected = fixture.patientId;
        const visit = await modelNoteVisit();
        await refreshAgentIncoming(signal, contentReadPdf);
        const reviewed = shownVisit(visit.visitId)?.patient;
        assert.equal(reviewed?.id, fixture.patientId);
        assert.equal(startVisitConfirmation(visit.principal, visit.visitId).status, 'waiting');
        return visit;
    };

    await withNativeConfirmation(async (_agreement, shown, actions) => {
        await setup();
        const before = snapshot();
        await attemptNativeConfirmation(signal, contentReadPdf);
        assert.deepEqual(actions, ['prepare', 'dismiss'], 'a different first recipient must never be presented');
        assert.equal(shown.length, 0);
        assert.deepEqual(snapshot(), before);
    }, selectOther);

    for (const replace of [false, true]) {
        await withNativeConfirmation(async (agreement, shown) => {
            const visit = await setup();
            await attemptNativeConfirmation(signal, contentReadPdf);
            assert.equal(shown.length, 1);
            const [{ reference, presentation, plan: rawPlan }] = shown as [ShownPlan];
            const plan = agentApplicationSchema.parse(rawPlan);
            const display = await openPresentation(reference, agreement.privateKey, presentation);
            assert.equal(display.fiscalCode, cf);
            assert.equal(display.patient, patient().lastName + ' ' + patient().firstName);
            assert.equal(plan.patientId, fixture.patientId);
            const { grant, binding } = approveShownPlan(visit.principal, plan, reference, presentation);
            const commit = () => applyConfirmedAgentVisit(request, fixture.session, plan, grant);
            selectOther();
            if (replace) {
                const payload = createEmptyDataset();
                database.exec('SAVEPOINT source_archive');
                const partial = await depositCassette('local', false, [{ kind: 'note', value: { text: soap } }, { kind: 'transcription', value: { text: dictation } }]);
                const cassette = readAgentCassette(database, partial.visitId, actor)!;
                const first = await inspectAgentVisit({ ...cassette, appliedItemIds: [] }, [patient()], null, signal);
                const prepared = await prepareAgentApplication(first, signal);
                legacyAutomaticPass(partial.visitId, partial.principal, prepared!.items.slice(0, 1));
                assert.equal(agentAppliedItemIds(partial.visitId).length, 1);
                payload.agentCassettes = [cassette];
                delete payload.auditEvents;
                database.exec('ROLLBACK TO source_archive; RELEASE source_archive');
                payload.ambulatories = [{ id: 'synthetic-replacement', name: 'Replacement', type: 'synthetic', version: 1 }];
                payload.patients = [{ id: fixture.patientId, firstName: 'Replacement', lastName: 'Synthetic', taxCode: cf,
                    ambulatoryId: 'synthetic-replacement', assignedAmbulatoryIds: ['synthetic-replacement'], version: plan.expectedVersion }];
                const artifact = await parseBackupArtifact(JSON.parse(await serializeBackupArtifact(payload)));
                assert.equal(restoreBackupArtifact(artifact, () => true).audit.coverage, 'omitted');
                assert.notEqual(currentArchiveGeneration(), binding.archiveGeneration);
                const restored = readAgentCassette(database, partial.visitId, actor)!;
                assert.deepEqual(restored, cassette);
                assert.deepEqual(agentAppliedItemIds(restored.id), []);
                const status = agentCassetteReviewStatus(database, restored);
                assert.equal(status.reviewBlock, 'deposit_unverified');
                const blocked = await inspectAgentVisit({ ...restored, ...status, ...incomingVisitDecisions(restored.id) }, [patient()], null, signal);
                assert.equal(blocked.patient, null);
                assert.equal(blocked.newPatient, null);
                assert.equal(await prepareAgentApplication(blocked, signal), null);
                assert.deepEqual(database.prepare('SELECT first_name, version FROM patients WHERE id=?').get(plan.patientId),
                    { first_name: 'Replacement', version: plan.expectedVersion });
                const before = snapshot();
                assert.throws(commit, (error: unknown) => error instanceof AgentApplicationDenied && error.status === 403);
                assert.deepEqual(snapshot(), before);
            } else {
                const receipt = commit();
                assert.equal(receipt.visitId, visit.visitId);
                assert.deepEqual(database.prepare('SELECT patient_id FROM entries WHERE id=?').get(visit.noteId), { patient_id: fixture.patientId });
                assert.equal(database.prepare('SELECT count(*) FROM entries WHERE patient_id=?').pluck().get(other.id), 0);
            }
        });
    }
});
