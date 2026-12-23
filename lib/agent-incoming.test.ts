import assert from 'node:assert/strict';
import test, { mock, type TestContext } from 'node:test';
import { createHash, generateKeyPairSync, randomUUID, sign } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AGENT_OPERATIONS } from './agent-mandate-contract';
import { agentBase64, type AgentItemKind } from './agent-cassette-crypto';
import { sealAgentItemNode } from '../packages/agent-client/src/cassette-crypto';
import { encryptData, generateMasterKey } from './security/security';
import { db, type Patient } from './db';
import { MEDIFLOW_API_AUTH_UNAVAILABLE_EVENT } from './api-table-response';
import { checkAuthHealthRequest } from './security/client-auth-api';
import type { AgentPrincipal } from './agent-pairing-store';
import { agentApplicationSchema, type AgentApplication, type AgentApplicationInput } from './agent-visit-application-contract';
import { visitConfirmationPurpose } from './agent-visit-confirmation-contract';

const directory = mkdtempSync(join(tmpdir(), 'mediflow-agent-incoming-'));
process.env.MEDIFLOW_DATA_DIR = directory;
process.env.MEDIFLOW_E2E_DISABLE_LEGACY_COPY = '1';
const { dbServer, openDbServer } = await import('./db-server.ts');
openDbServer();
const fixture = await import('./test-fixtures/clinical-writer-composition.ts');
fixture.seedComposition();
const { createAgentMandateStore } = await import('./agent-mandate-store.ts');
const { createAgentPairingStore } = await import('./agent-pairing-store.ts');
const { createAgentCassetteStore, readAgentCassette, readAgentCassetteIndex } = await import('./agent-cassette-store.ts');
const { applyAgentVisit, agentAppliedItemIds, agentDiscardedItemIds, agentCorrectedItemIds, AgentApplicationDenied, applyConfirmedAgentVisit, agentConfirmationFiscalCode, agentConfirmationPatientState } = await import('./agent-visit-application.ts');
const { startVisitConfirmation, nextVisitConfirmation } = await import('./agent-visit-confirmation.ts');
const { createVisitConfirmationChallenge } = await import('./agent-visit-confirmation-proof.ts');
const { createEntryOperationInTransaction } = await import('./entry-write-operation.ts');
const { createWebAttachmentInTransaction } = await import('./attachment-web-create.ts');
const { writeAuditEventInTransaction } = await import('./security/audit.ts');
const { archiveGenerationForSession } = await import('./security/archive-session-generation.ts');
const { refreshAgentIncoming, applyReviewedAgentVisits, agentIncomingSnapshot, subscribeAgentIncoming, applyReviewedAgentVisitAndCreatePatient, attemptNativeConfirmation, stageNewAgentVisitItem,
    keepNewPatientIdentity, startAgentIncoming, readIncomingAgentPdf, decideAgentVisitItem, discardIncomingAgentVisit } = await import('./agent-incoming.ts');
const { findTaxCodeNames } = await import('./domain/documents/dossier-identity.ts');
const { readWorkspacePatientDirectory } = await import('./workspace-patient-directory.ts');
const { agentVisitAwaitsReview, inspectAgentVisit, prepareAgentApplication } = await import('./agent-visit-review.ts');

const database = dbServer.$client, actor = fixture.session.userId, cf = 'CF_TEST_00000001';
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
let selectedAmbulatory: string | undefined;
let beforeIndexRead: ((signal?: AbortSignal | null) => Promise<void>) | undefined;
const visitReads: number[] = [];

db.setKey(masterKey);
Object.defineProperty(globalThis, 'document', { configurable: true, value: { cookie: '' } });
mock.method(db.patients, 'toArray', async () => [patient()]);
mock.method(db.patients, 'query', () => ({ toArray: async () => [patient()] }));
mock.method(db.patients, 'get', async () => patientAvailableForApplication ? patient() : undefined);
mock.method(db.exemptions, 'toArray', async () => []);
mock.method(db.observations, 'query', () => ({ toArray: async () => [] }));
mock.method(globalThis, 'fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input), 'http://127.0.0.1');
    if (url.pathname === '/api/auth/check') return Response.json({ status: 'ok', hasSession: true, archiveGeneration: generation },
        { headers: { ETag: '"synthetic-incoming-session"' } });
    if (url.pathname === '/api/auth/profile') return Response.json({ doctorTaxCode: null });
    if (url.pathname === '/api/agent-mandates/confirmation' && confirmationRoute) return confirmationRoute(init);
    if (url.pathname !== inbox) return Response.json({}, { status: 404 });
    if (init?.method === 'POST') {
        const body = JSON.parse(String(init.body));
        posts.push(body);
        try { return Response.json(applyAgentVisit(new Request('http://127.0.0.1' + inbox, { method: 'POST' }), fixture.session, body, selectedAmbulatory)); }
        catch (error) { return Response.json({ status: 'not_applied', ...(error instanceof AgentApplicationDenied ? error.refusal : {}) }, { status: error instanceof AgentApplicationDenied ? error.status : 409 }); }
    }
    const visit = url.searchParams.get('visit');
    if (visit) {
        const body = JSON.stringify({ ...readAgentCassette(database, visit, actor)!, appliedItemIds: agentAppliedItemIds(visit),
            discardedItemIds: agentDiscardedItemIds(visit), correctedItemIds: agentCorrectedItemIds(visit) });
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
    const mandate = mandates.create({ id: randomUUID(), durationMs: 43200000, operations: [...AGENT_OPERATIONS], provider, allowsClinicalEgress,
        publicKey, wrappedPrivateKey: `ENC:${wrapped.iv}:${wrapped.data}` }, actor, generation);
    const pairing = pairings.request('Synthetic incoming agent', [...AGENT_OPERATIONS]);
    pairings.approve(pairing.request.id, pairing.request.code, mandate.id, actor, generation);
    const principal = database.transaction(() => pairings.principal(pairings.poll(pairing.request.id, pairing.claim).credential!.token)!).immediate();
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
    return { visitId, ids, principal, setEgress: (value: 0 | 1) => database.prepare('UPDATE agent_cassettes SET allows_clinical_egress=? WHERE id=?').run(value, visitId) };
}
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
        return Response.json(write(new Request('http://127.0.0.1' + input, { method: 'POST' }), fixture.session, JSON.parse(String(init?.body))));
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
        assert.deepEqual(agentIncomingSnapshot().applicationErrors.get(f.visitId), { itemId: noteId, message: 'La voce non è stata decisa. Rileggi la visita.' });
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

test('J5a: «Applica la visita» applies a cloud cassette without egress whole, PDFs included, without publishing their bytes', async () => {
    posts.length = 0;
    const f = await cloudCassette(), before = snapshot();
    await refreshAgentIncoming(db.getSessionReadSignal(), readPdf);
    assert.equal(posts.length, 0);
    const shown = agentIncomingSnapshot().visits.find(review => review.visit.cassette.id === f.visitId);
    assert.ok(shown);
    assert.deepEqual([...shown.blockers, ...shown.proposalBlockers], []);
    assert.equal(agentVisitAwaitsReview(shown), true);
    await applyReviewedAgentVisits([f.visitId]);
    assert.equal(agentIncomingSnapshot().error, null);
    assert.equal(posts.length, 1);
    assert.equal(posts[0]!.phase, 'review');
    assert.deepEqual((posts[0]!.items as { kind: string }[]).map(item => item.kind).sort(), ['note', 'observation', 'pdf', 'pdf', 'transcription']);
    assert.deepEqual(agentAppliedItemIds(f.visitId).sort(), [...f.ids].sort());
    const after = snapshot();
    assert.deepEqual(added(after, before), [2, 2, 1]);
    assert.equal(itemEvents(f.visitId), 5);
    const pdfIds = (posts[0]!.items as { id: string; kind: string }[]).filter(item => item.kind === 'pdf').map(item => item.id);
    assert.deepEqual(pdfIds.map(id => database.prepare('SELECT size FROM attachments WHERE id=?').pluck().get(id)).sort(), f.pdfs.map(pdf => pdf.length).sort());
    const [event] = visitApplied(f.visitId);
    assert.deepEqual(JSON.parse(event!.redacted_metadata).flags, ['review', 'cassette_complete']);
    assert.ok(!agentIncomingSnapshot().visits.some(review => review.visit.cassette.id === f.visitId));
    for (const pdf of f.pdfs) assert.ok(published.every(value => !value.includes(pdf.toString('base64'))));
    assert.equal(applyAgentVisit(new Request('http://127.0.0.1' + inbox, { method: 'POST' }), fixture.session, posts[0]).eventId, event!.event_id);
    assert.deepEqual(snapshot(), after);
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
    const prescriberCode = 'CF_TEST_00000011';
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
    assert.deepEqual(itemFlags(f.visitId), Object.fromEntries(f.ids.map(id => [id, ['review']])));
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
        (globalThis as { mediFlowVisitConfirmations?: Map<string, unknown> }).mediFlowVisitConfirmations?.clear();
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
        assert.deepEqual(opened.proposals.map(({ id: _id, kind: _kind, ...shown }: Record<string, unknown>) => shown), [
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

function legacyAutomaticPass(visitId: string, principal: { agentRef: string; mandateRef: string; modelProvider: 'openai' | 'anthropic' | 'local' }, items: AgentApplicationInput['items']) {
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
        writeAuditEventInTransaction(tx, { ...context, eventType: 'agent.visit.applied', outcome: 'success', subjectType: 'agent_operation', subjectRef: visitId,
            requestId: 'automatic:' + fixture.patientId, redactedMetadata: { reasonCode: 'a'.repeat(64), resourceVersion: version(), counts: items.length, flags: ['automatic'] } });
    }, { behavior: 'immediate' });
}

test('L5: a cassette whose note, dictation and PDFs entered under the previous rule keeps them and completes only the pending proposal', async () => {
    posts.length = 0;
    const f = await modelNoteVisit(undefined, undefined, [observation]), signal = db.getSessionReadSignal();
    const review = await inspectAgentVisit({ ...readAgentCassette(database, f.visitId, actor)!, appliedItemIds: [] }, [patient()], null, signal, contentReadPdf);
    assert.deepEqual([...review.blockers, ...review.proposalBlockers], []);
    const prepared = await prepareAgentApplication(review, signal);
    legacyAutomaticPass(f.visitId, f.principal, prepared!.items.filter(item => item.kind === 'note' || item.kind === 'transcription' || item.kind === 'pdf'));
    const legacy = snapshot(), legacyNote = (await diary()).find(entry => entry.id === f.noteId);
    assert.equal(legacyNote?.text, soap);
    await refreshAgentIncoming(signal, contentReadPdf);
    assert.equal(posts.length, 0);
    const shown = shownVisit(f.visitId);
    assert.ok(shown && agentVisitAwaitsReview(shown));
    await applyReviewedAgentVisits([f.visitId]);
    assert.equal(agentIncomingSnapshot().error, null);
    assert.deepEqual(posts.map(body => body.phase), ['review']);
    assert.deepEqual((posts[0]!.items as { id: string }[]).map(item => item.id), f.proposalIds);
    const after = snapshot();
    assert.deepEqual(added(after, legacy), [0, 0, 1]);
    assert.deepEqual(after.slice(0, 2), legacy.slice(0, 2));
    assert.deepEqual(agentAppliedItemIds(f.visitId).sort(), [...f.ids].sort());
    assert.deepEqual(visitApplied(f.visitId).map(event => JSON.parse(event.redacted_metadata).flags), [['automatic'], ['review', 'cassette_complete']]);
    assert.equal(applyAgentVisit(new Request('http://127.0.0.1' + inbox, { method: 'POST' }), fixture.session, posts[0]).eventId, visitApplied(f.visitId)[1]!.event_id);
    assert.throws(() => applyAgentVisit(new Request('http://127.0.0.1' + inbox, { method: 'POST' }), fixture.session, { ...prepared, phase: 'automatic' }), /AGENT_APPLICATION_DENIED/);
    assert.deepEqual(snapshot(), after);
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

test('una terapia della moglie citata senza il soggetto resta fuori da impronta, visita intera e voce singola fino al gesto del medico', async t => {
    const { decideAgentVisitItem } = await import('./agent-incoming.ts');
    const therapies = mock.method(db.therapies, 'query', () => ({ toArray: async () => [] }));
    try {
        await withNativeConfirmation(async (_agreement, shownPlans, actions) => {
            posts.length = 0;
            const line = 'prende ramipril 5 mg al mattino';
            const notePdf = syntheticPdf('Codice fiscale paziente: ' + cf + '\nData visita: 2026-11-19\n\n' + soap + '\n\nPassi del dettato per i fatti strutturati:\n' + line);
            const f = await depositCassette('local', false, [
                { kind: 'transcription', value: { text: dictation + ' La moglie ' + line + '.' } },
                { kind: 'pdf', value: { name: 'nota-visita.pdf' }, pdf: notePdf },
                { kind: 'therapy', value: { values: { drugName: 'ramipril', dosage: '5 mg al mattino', status: 'active' }, quote: line,
                    source: { sha256: pdfHash(notePdf), fileName: 'nota-visita.pdf' } } },
            ]);
            const [transcriptionId, pdfId, therapyId] = f.ids;
            assert.ok(transcriptionId && pdfId && therapyId);
            const written = () => database.prepare('SELECT count(*) FROM therapies WHERE id=?').pluck().get(therapyId);
            await refreshAgentIncoming(db.getSessionReadSignal(), contentReadPdf);
            assert.equal(startVisitConfirmation(f.principal, f.visitId).status, 'waiting');
            await attemptNativeConfirmation(db.getSessionReadSignal(), contentReadPdf);
            assert.deepEqual([shownPlans, actions, posts], [[], [], []]);
            const shown = shownVisit(f.visitId);
            assert.ok(shown);
            assert.equal(agentVisitAwaitsReview(shown), false);
            assert.equal(await decideAgentVisitItem(shown, therapyId, 'keep'), false);
            assert.equal(written(), 0);
            await applyReviewedAgentVisits([f.visitId]);
            assert.deepEqual(posts.map(body => body.deferredItemIds), [[therapyId]]);
            assert.deepEqual(agentAppliedItemIds(f.visitId).sort(), [transcriptionId, pdfId].sort());
            await refreshAgentIncoming(db.getSessionReadSignal(), contentReadPdf);
            const left = shownVisit(f.visitId);
            assert.ok(left);
            assert.deepEqual(pending(left), [therapyId]);
            assert.deepEqual(left.itemBlockers.get(therapyId), ['Nel dettato: «La moglie prende ramipril 5 mg al mattino.» Controlla a chi si riferisce.']);
            await applyReviewedAgentVisits([f.visitId]);
            assert.equal(posts.length, 1);
            assert.equal(written(), 0);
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
                const request = new Request('http://127.0.0.1' + input, { method: 'POST' });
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
            const props: Parameters<typeof ItemGestures>[0] = { review: left, item: left.visit.items.find(entry => entry.id === therapyId)!, label: line,
                busy: false, missing: false, therapy: undefined, onUndo: assert.fail, onCorrect: assert.fail,
                onDecide: (decision, change) => {
                    assert.deepEqual(change, { attribution: 'patient' });
                    saving = decideAgentVisitItem(left, therapyId, decision, change);
                } };
            const { visitTherapy } = await import('./agent-visit-review');
            const rows = [{ id: 'altra', drugName: 'ramipril', dosage: '2 mg', status: 'active', version: 1 }];
            const therapy = visitTherapy({ ...left, therapyRows: rows }, props.item);
            assert.ok(therapy?.target);
            for (const options of [{ missing: true }, { therapy }, { review: { ...left, blockers: ['Visita bloccata'] } },
                { review: { ...left, candidates: new Map([[therapyId, []]]) } }]) {
                const actions = ItemGestures({ ...props, ...options });
                const confirm = Children.toArray(actions?.props.children).find(child => isValidElement<{ children: string }>(child) && child.props.children === 'È del paziente');
                assert.ok(isValidElement<{ disabled: boolean }>(confirm) && confirm.props.disabled);
                if ('therapy' in options) assert.ok(Children.toArray(actions?.props.children).some(child => isValidElement<{ children: string }>(child) && /scheda/u.test(child.props.children)));
            }
            const denied = ItemGestures({ ...props, review: { ...left, attributable: new Map([[therapyId, 'È confermata']]) } });
            assert.ok(Children.toArray(denied?.props.children).some(child => isValidElement<{ children: string }>(child) && child.props.children === 'È confermata'));
            const group = ItemGestures(props);
            const button = Children.toArray(group?.props.children).find(child => isValidElement<{ children: string }>(child) && child.props.children === 'È del paziente');
            assert.ok(isValidElement<{ onClick(): void; disabled: boolean }>(button) && !button.props.disabled);
            button.props.onClick();
            assert.equal(await saving, true, agentIncomingSnapshot().applicationErrors.get(f.visitId)?.message);
            assert.equal(written(), 1);
            assert.equal(itemEvents(f.visitId), Number(before) + 1);
            assert.deepEqual(agentCorrectedItemIds(f.visitId), [therapyId]);
            assert.deepEqual(itemFlags(f.visitId)[therapyId], ['item', 'corrected']);
        });
    } finally { therapies.mock.restore(); }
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
    visit.setEgress(1);
    await refreshAgentIncoming(sessionSignal, readPdf);
    const [itemId = ''] = visit.ids, review = shownVisit(visit.visitId);
    assert.ok(review);
    const refuseWrite = (path: string, body: string) => {
        if (path !== inbox + '/items') return null;
        assert.throws(() => write(new Request('http://127.0.0.1' + path, { method: 'POST' }), fixture.session, JSON.parse(body)),
            (error: unknown) => error instanceof AgentApplicationDenied && Boolean(posted.push(error.status)));
        return denied(403);
    };
    refuse(refuseWrite);
    assert.equal(await decideAgentVisitItem(review, itemId, 'discard'), false);
    assert.deepEqual([posted, denials], [[403], []]);
    assert.deepEqual(agentIncomingSnapshot().applicationErrors.get(visit.visitId), { itemId, message: 'La voce non è stata decisa. Rileggi la visita.' });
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
                payload.ambulatories = [{ id: 'synthetic-replacement', name: 'Replacement', type: 'synthetic', version: 1 }];
                payload.patients = [{ id: fixture.patientId, firstName: 'Replacement', lastName: 'Synthetic', taxCode: cf,
                    ambulatoryId: 'synthetic-replacement', assignedAmbulatoryIds: ['synthetic-replacement'], version: plan.expectedVersion }];
                const artifact = await parseBackupArtifact(JSON.parse(await serializeBackupArtifact(payload)));
                restoreBackupArtifact(artifact, () => true);
                assert.notEqual(currentArchiveGeneration(), binding.archiveGeneration);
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
