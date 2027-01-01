import assert from 'node:assert/strict';
import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { sealAgentItemNode } from '../packages/agent-client/src/cassette-crypto';
import { agentBase64, type AgentItemKind } from './agent-cassette-crypto';
import { VISIT_OPERATIONS } from './agent-mandate-contract';
import type { AgentApplicationInput, AgentApplicationReceipt, IncomingAgentCassette, ReviewedAgentApplicationInput } from './agent-visit-application-contract';

const directory = mkdtempSync(join(tmpdir(), 'mediflow-certain-receipt-'));
process.env.MEDIFLOW_DATA_DIR = directory;
process.env.MEDIFLOW_E2E_DISABLE_LEGACY_COPY = '1';
const arriving = new AsyncLocalStorage<Headers>(), cookies = new Map<string, string>();
const { installNetworkPatientCookieFixture } = await import('./network-patient-authority-test-fixture.ts');
const removeCookies = installNetworkPatientCookieFixture(directory, { cookies, get headers() { return arriving.getStore() ?? new Headers(); } });
const { dbServer, openDbServer } = await import('./db-server.ts');
const database = openDbServer();
const { agentCassettes, patients, users } = await import('./schema.ts');
const { currentArchiveGeneration } = await import('./security/archive-session-generation.ts');
const { issueSyntheticWebSessionContext } = await import('./security/web-auth-lifecycle-owner-test-fixture.ts');
const { syntheticWebClientRequest } = await import('./security/loopback-ingress-test-fixture.ts');
const { createAgentMandateStore } = await import('./agent-mandate-store.ts');
const { createAgentPairingStore } = await import('./agent-pairing-store.ts');
const { createAgentCassetteStore } = await import('./agent-cassette-store.ts');
const { readBackupAuditRows } = await import('./backup-audit.ts');
const { createBackupArtifact, createEmptyDataset } = await import('./backup-artifact.ts');
const { restoreBackupArtifact } = await import('./backup-restore-executor.ts');
const route = await import('../app/api/agent-mandates/incoming/route.ts');

const doctor = { id: 'synthetic-certain-doctor', username: ['synthetic', 'certain', 'doctor'].join('-'), role: 'admin' };
dbServer.insert(users).values({ ...doctor, displayName: 'Medico Sintetico', passwordHash: 'unused', encryptedMasterKey: 'synthetic', salt: 'synthetic' }).run();
function signIn(name: string) {
    const { controlId, session } = issueSyntheticWebSessionContext(doctor, name);
    cookies.set('mediflow_session', session.id).set('mediflow_auth_control', controlId);
}
signIn('first');
test.after(() => { removeCookies(); database.close(); rmSync(directory, { recursive: true, force: true }); });

const origin = 'http://127.0.0.1:3100', inbox = origin + '/api/agent-mandates/incoming';
function send(url: string, handler: (request: Request) => Promise<Response>, init: RequestInit = {}) {
    const request = syntheticWebClientRequest(url, { ...init, headers: { 'content-type': 'application/json', origin, 'sec-fetch-site': 'same-origin',
        'x-mediflow-archive-generation': currentArchiveGeneration() } });
    return arriving.run(request.headers, () => handler(request));
}
const post = (input: object) => send(inbox, route.POST, { method: 'POST', body: JSON.stringify(input) });
async function applied(input: object): Promise<AgentApplicationReceipt> {
    const response = await post(input);
    assert.equal(response.status, 200);
    return response.json();
}
async function proofs(visitId: string) {
    const response = await send(inbox + '?visit=' + visitId, route.GET);
    assert.equal(response.status, 200);
    const visit: IncomingAgentCassette = await response.json();
    return visit.applications;
}
const proof = ({ eventId, patientVersion, applicationDigest, itemCount }: AgentApplicationReceipt) => ({ eventId, patientVersion, applicationDigest, itemCount });
const snapshot = () => ['entries', 'patients', 'audit_events'].map(table => database.prepare(`SELECT * FROM ${table}`).all());
async function answers(input: object, status: 'unverified' | 'not_applied') {
    const before = snapshot(), response = await post(input);
    assert.deepEqual([response.status, (await response.json()).status], [409, status]);
    assert.deepEqual(snapshot(), before);
}

const sealed = `ENC:${'A'.repeat(16)}:${'A'.repeat(64)}`;
async function visit() {
    const keys = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
    const publicKey = agentBase64(new Uint8Array(await crypto.subtle.exportKey('raw', keys.publicKey)));
    const pairings = createAgentPairingStore(database), store = createAgentCassetteStore(database), generation = currentArchiveGeneration();
    const mandate = createAgentMandateStore(database).create({ id: randomUUID(), durationMs: 43200000, operations: [...VISIT_OPERATIONS], provider: 'local',
        allowsClinicalEgress: false, publicKey, wrappedPrivateKey: sealed }, doctor.id, generation);
    const pairing = pairings.request('Synthetic agent', [...VISIT_OPERATIONS]);
    pairings.approve(pairing.request.id, pairing.request.code, mandate.id, doctor.id, generation);
    const { token } = pairings.poll(pairing.request.id, pairing.claim).credential ?? assert.fail('missing credential');
    const run = <T>(action: () => T) => database.transaction(action).immediate();
    const principal = run(() => pairings.principal(token)) ?? assert.fail('missing principal'), visitId = randomUUID(), patientId = randomUUID();
    const bytes = new TextEncoder().encode(JSON.stringify({ text: 'SYNTHETIC_RECEIPT' }));
    const seal = (itemId: string, kind: AgentItemKind) => sealAgentItemNode(publicKey, { mandateRef: mandate.id, visitId, itemId, kind }, bytes);
    let receipt = run(() => store.open(principal, visitId, seal(visitId, 'anchor')));
    const items: AgentApplicationInput['items'] = Array.from({ length: 2 }, () =>
        ({ id: randomUUID(), kind: 'note', values: { title: sealed, content: sealed, metadata: sealed, date: '2026-11-17' } }));
    for (const { id } of items) receipt = run(() => store.add(principal, visitId, receipt.revision,
        { id, kind: 'note', envelope: seal(id, 'note'), byteLength: bytes.length, documentHash: null }));
    receipt = run(() => store.close(principal, visitId, receipt.revision));
    dbServer.insert(patients).values({ id: patientId, firstName: 'Xdemo', lastName: 'Zcase', taxCode: 'SYNTHETIC-' + patientId, version: 1 }).run();
    const group = (index: number, expectedVersion: number): ReviewedAgentApplicationInput => ({ planVersion: 2, visitId, phase: 'review', patientId, expectedVersion,
        cassetteRevision: receipt.revision, applicationId: randomUUID(), items: items.slice(index, index + 1), deferredItemIds: items.slice(index + 1).map(item => item.id) });
    return { visitId, patientId, group, first: group(0, 1) };
}

type Change = Partial<Record<'subject_ref' | 'request_id' | 'outcome' | 'mandate_ref', string>> & { metadata?: Record<string, unknown> };
function repeatEvent(eventId: string, { metadata, ...columns }: Change = {}) {
    const row = database.prepare<[string], Record<string, unknown>>('SELECT * FROM audit_events WHERE event_id=?').get(eventId) ?? assert.fail('missing event');
    insertEvent({ ...row, ...columns, event_id: randomUUID(), redacted_metadata: JSON.stringify({ ...JSON.parse(String(row.redacted_metadata)), ...metadata }) });
}
function insertEvent(row: unknown) {
    assert.ok(row && typeof row === 'object');
    const names = Object.keys(row);
    database.prepare(`INSERT INTO audit_events (${names.join()}) VALUES (${names.map(name => '@' + name).join()})`).run(row);
}
async function inAnotherCopy<T>(action: () => Promise<T>): Promise<T> {
    database.exec('BEGIN IMMEDIATE');
    try { return await action(); } finally { database.exec('ROLLBACK'); }
}

test('due eventi riusciti per la stessa operazione: nessuna versione viene scelta e l’altro gruppo resta dimostrato', async () => {
    for (const metadata of [{}, { resourceVersion: 7 }]) {
        const { visitId, group, first } = await visit(), receipt = await applied(first);
        const second = group(1, receipt.patientVersion), other = await applied(second);
        assert.deepEqual(await proofs(visitId), [receipt, other].map(proof));
        repeatEvent(receipt.eventId, { metadata });
        assert.deepEqual(await proofs(visitId), [proof(other)]);
        await answers(first, 'unverified');
        assert.deepEqual(await applied(second), other);
    }
});

test('due impronte sulla stessa operazione, o la stessa impronta su due: quella registrata è incerta, una diversa è rifiutata', async () => {
    for (const change of [{ metadata: { reasonCode: 'f'.repeat(64) } }, { request_id: 'group:' + randomUUID() }]) {
        const { visitId, first } = await visit(), receipt = await applied(first);
        repeatEvent(receipt.eventId, change);
        assert.deepEqual(await proofs(visitId), []);
        await answers(first, 'unverified');
        await answers({ ...first, expectedVersion: 9 }, 'not_applied');
    }
    const { visitId, patientId, first } = await visit();
    const elsewhere = await inAnotherCopy(async () => {
        const { eventId } = await applied({ ...first, expectedVersion: 1, items: first.items.map(item => ({ ...item, values: { ...item.values, date: '2026-11-18' } })) });
        return database.prepare('SELECT * FROM audit_events WHERE event_id=?').get(eventId);
    });
    insertEvent(elsewhere);
    await answers(first, 'not_applied');
    assert.equal((await proofs(visitId))?.length, 1);
    assert.equal(database.prepare('SELECT version FROM patients WHERE id=?').pluck().get(patientId), 1);
});

test('evento riuscito che non torna con voci, versione o visita: l’operazione registrata non diventa un rifiuto', async () => {
    for (const [metadata, itemEvents] of [[{ counts: 2 }, true], [{ resourceVersion: 0 }, true], [{}, false]] as const) {
        const { visitId, first } = await visit();
        const rows = await inAnotherCopy(async () => {
            const { eventId } = await applied(first);
            repeatEvent(eventId, { metadata });
            return database.prepare(`SELECT * FROM audit_events WHERE (subject_ref=? AND event_type='agent.visit.applied' AND event_id<>?) OR (request_id=? AND event_type='agent.item.applied' AND ?)`)
                .all(visitId, eventId, visitId, Number(itemEvents));
        });
        assert.equal(rows.length, itemEvents ? 2 : 1);
        rows.forEach(insertEvent);
        await answers(first, 'unverified');
    }
    const { visitId, first } = await visit(), receipt = await applied(first), other = await visit();
    repeatEvent(receipt.eventId, { subject_ref: other.visitId });
    await answers(first, 'unverified');
    assert.deepEqual(await proofs(visitId), [proof(receipt)]);
    await answers({ ...other.first, applicationId: first.applicationId }, 'not_applied');
});

test('eventi estranei non tolgono la prova: esito negato, altro mandato, altro gruppo e scheda cambiata dopo', async () => {
    const { visitId, patientId, first } = await visit(), receipt = await applied(first);
    repeatEvent(receipt.eventId, { outcome: 'denied' });
    repeatEvent(receipt.eventId, { mandate_ref: randomUUID() });
    database.prepare('UPDATE patients SET version=version+1 WHERE id=?').run(patientId);
    assert.deepEqual(await proofs(visitId), [proof(receipt)]);
    assert.deepEqual(await applied(first), receipt);
});

test('ripristino che unisce gli eventi di due copie dello stesso archivio: la visita si legge, la prova doppia no', async () => {
    const { visitId, patientId, first, group } = await visit();
    const copied = await inAnotherCopy(async () => {
        const receipt = await applied(first);
        return { receipt, auditEvents: readBackupAuditRows(database), agentCassettes: dbServer.select().from(agentCassettes).all() };
    });
    const receipt = await applied(first), other = await applied(group(1, receipt.patientVersion));
    assert.notEqual(copied.receipt.eventId, receipt.eventId);
    assert.deepEqual(await proofs(visitId), [receipt, other].map(proof));
    const payload = createEmptyDataset();
    payload.ambulatories = [{ id: 'synthetic-restored', name: 'Copia sintetica', type: 'synthetic', version: 1 }];
    payload.patients = [{ id: patientId, firstName: 'Xdemo', lastName: 'Zcase', taxCode: 'SYNTHETIC', ambulatoryId: 'synthetic-restored', assignedAmbulatoryIds: ['synthetic-restored'], version: 2 }];
    payload.agentCassettes = copied.agentCassettes;
    payload.auditEvents = copied.auditEvents;
    restoreBackupArtifact(await createBackupArtifact(payload), () => true);
    signIn('restored');
    assert.deepEqual(await proofs(visitId), [proof(other)]);
});

test('il valore booleano vero non è la versione 1 della scheda', async () => {
    const { visitId, first } = await visit();
    const rows = await inAnotherCopy(async () => {
        const { eventId } = await applied(first);
        repeatEvent(eventId, { metadata: { resourceVersion: true } });
        return database.prepare(`SELECT * FROM audit_events WHERE (subject_ref=? AND event_type='agent.visit.applied' AND event_id<>?) OR (request_id=? AND event_type='agent.item.applied')`)
            .all(visitId, eventId, visitId);
    });
    assert.equal(rows.length, 2);
    rows.forEach(insertEvent);
    await answers(first, 'unverified');
    assert.deepEqual(await proofs(visitId), []);
});
