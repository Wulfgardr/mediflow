import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import test, { type TestContext } from 'node:test';

import type { Observation } from './db';
import type { DossierFact } from './domain/documents/dossier-import';
import { demoIdentifier } from './fixtures/demo-identifiers.mjs';
import { installNetworkPatientCookieFixture } from './network-patient-authority-test-fixture';
import { bindSyntheticArchiveSessions, syntheticArchiveRequest } from './security/web-auth-lifecycle-owner-test-fixture';

const dir = mkdtempSync(path.join(process.env.MEDIFLOW_DATA_DIR!, 'observation-recovery-'));
process.env.MEDIFLOW_DATA_DIR = dir;
const { openDbServer } = await import('./db-server');
const sql = openDbServer();
const username = crypto.randomUUID();
const sessionId = 'synthetic-recovery', ambulatoryId = 'synthetic-recovery-ambulatory';
const generation = bindSyntheticArchiveSessions(sessionId);
const serverAuth: { requireSession: () => Promise<unknown> } = createRequire(import.meta.url)('./security/server-auth');
serverAuth.requireSession = async () => ({ id: sessionId, userId: 'synthetic-admin', username, role: 'admin',
    authChannel: 'web', createdAt: 1, expiresAt: Number.MAX_SAFE_INTEGER });
const cleanupCookies = installNetworkPatientCookieFixture(dir, { cookies: new Map([['ambulatory_id', ambulatoryId]]) });
test.after(() => { cleanupCookies(); sql.close(); });

type Handler = (request: Request, context: { params: Promise<{ id: string }> }) => Promise<Response>;
const routes = new Map<string, Handler>();
function mount(route: string, handlers: { GET?: Handler; POST?: Handler; PUT?: Handler; DELETE?: Handler }) {
    for (const method of ['GET', 'POST', 'PUT', 'DELETE'] as const) if (handlers[method]) routes.set(`${method} ${route}`, handlers[method]);
}
mount('attachments', await import('../app/api/attachments/route'));
mount('attachments/:id', await import('../app/api/attachments/[id]/route'));
mount('observations', await import('../app/api/observations/route'));
mount('observations/:id', await import('../app/api/observations/[id]/route'));
mount('patients', await import('../app/api/patients/route'));
mount('patients/:id', await import('../app/api/patients/[id]/route'));
mount('entries', await import('../app/api/entries/route'));
mount('therapies', await import('../app/api/therapies/route'));
mount('service-prescriptions', await import('../app/api/service-prescriptions/route'));
mount('service-prescription-items', await import('../app/api/service-prescription-items/route'));
mount('prosthetic-prescriptions', await import('../app/api/prosthetic-prescriptions/route'));
const { db } = await import('./db');
const { createDossierPorts } = await import('./document-dossier-ports');
const { READ_PROOF_HEADER, readProofsFor } = await import('./read-proof-ledger');
const { generateMasterKey } = await import('./security/security');
const { dossierFactFingerprint, readDossierRecord, writeDossierRecordIntoSnapshot, latestAppliedOutcome } = await import('./domain/documents/dossier-import');
const { acceptVerifiedAndApply, acquireDossierGroup, applyDossierDocument, buildDossierInventory, loadPatientDossier, saveDossierReview } = await import('./document-dossier-session');

sql.prepare("INSERT INTO ambulatories (id, name, type) VALUES (?, 'Synthetic ambulatory', 'live')").run(ambulatoryId);

const key = await generateMasterKey();
const live = { signal: new AbortController().signal, isCurrent: () => true };
const measures = () => sql.prepare('SELECT * FROM observations ORDER BY rowid').all();
const measureAudits = () => sql.prepare("SELECT * FROM audit_events WHERE event_type LIKE 'observation.%' ORDER BY rowid").all();
let serial = 0;

function connect(t: TestContext, markdown: string) {
    const sent: string[] = [];
    const faults = { measureReads: 0 };
    t.mock.method(globalThis, 'fetch', async (input: string, init: RequestInit = {}) => {
        const url = new URL(input, 'http://localhost'), method = init.method ?? 'GET';
        sent.push(`${method} ${url.pathname}`);
        if (url.pathname === '/api/documents/dossier-extraction') return Response.json({ status: 'extracted', markdown, ocr: null });
        if (url.pathname === '/api/auth/profile') return Response.json({ doctorTaxCode: null });
        if (url.pathname === '/api/exemptions') return Response.json([{ code: '031' }]);
        if (method === 'GET' && url.pathname === '/api/observations' && faults.measureReads) return Response.json({ error: 'denied' }, { status: faults.measureReads });
        const [, , table, id] = url.pathname.split('/');
        const handler = routes.get(`${method} ${table}${id ? '/:id' : ''}`);
        assert.ok(handler, `${method} ${url.pathname}`);
        return handler(syntheticArchiveRequest(generation, url, { ...init, headers: { ...Object.fromEntries(new Headers(init.headers)),
            [READ_PROOF_HEADER]: readProofsFor(url.pathname) } }), { params: Promise.resolve({ id: id ?? '' }) });
    });
    return { sent, faults };
}

async function historicalArchive(t: TestContext) {
    const patientId = `synthetic-patient-${++serial}`, taxCode = demoIdentifier(6 + serial);
    sql.prepare("INSERT INTO patients (id, first_name, last_name, tax_code) VALUES (?, 'Xdemo', 'Zcase', ?)").run(patientId, taxCode);
    sql.prepare('INSERT INTO patients_to_ambulatories (patient_id, ambulatory_id) VALUES (?, ?)').run(patientId, ambulatoryId);
    const markdown = `Referto di laboratorio\nPaziente: Xdemo Zcase codice fiscale ${taxCode}\nData prelievo: 10/01/2025\nGlucosio 110 mg/dL 70-99 H\nEsenzione 031\n`;
    const { sent, faults } = connect(t, markdown);
    const reopen = () => {
        db.setKey(null); db.setKey(key);
        const { acquisition, ...ports } = createDossierPorts();
        assert.ok(acquisition);
        return ports;
    };
    t.after(() => db.setKey(null));
    const first = reopen();
    const bytes = new TextEncoder().encode(`%PDF-1.4 sintetico\n${markdown}`);
    const [group] = await buildDossierInventory(first, [{ name: 'lab.pdf', size: bytes.byteLength, type: 'application/pdf', relativePath: 'Q/lab.pdf', lastModified: 0,
        read: async () => new Uint8Array(bytes) }], live);
    const [stored] = await acquireDossierGroup(first, { group: group!, patientId, confirmed: true, ...live });
    assert.ok(stored?.status === 'stored', JSON.stringify(stored));
    const { attachmentId } = stored;
    const document = async () => {
        const found = (await loadPatientDossier(reopen(), patientId, live.signal))?.documents.find(item => item.attachment.id === attachmentId);
        assert.ok(found);
        return found;
    };
    const opened = await document();
    await saveDossierReview(reopen(), { patientId, attachmentId, expected: opened.attachment.currentness!, ...live, change: record => {
        const glucose = record.facts.find(fact => fact.kind === 'observation')!;
        const accepted = record.facts.map(fact => ({ ...fact, decision: 'accepted' as const,
            values: fact.kind === 'observation' ? { ...fact.values, code: '2345-7', unitCode: 'mg/dL' } : fact.values }));
        return { ...record, residualReview: { state: 'acknowledged', at: 'x' }, facts: [...accepted, { ...glucose, factId: 'synthetic-pressure', origin: 'manual', decision: 'accepted',
            evidence: null, values: { ...glucose.values, display: 'Pressione sistolica', code: '8480-6', unit: 'mmHg', unitCode: 'mm[Hg]', value: '140' } }] };
    } });
    const rewrite = async (change: (fact: DossierFact) => DossierFact, claimOf?: string) => {
        const ports = reopen();
        const attachment = (await ports.listAttachments(patientId, live.signal)).find(item => item.id === attachmentId)!;
        const read = readDossierRecord(attachment.parseEvidenceArtifactSnapshot);
        assert.equal(read.status, 'present');
        const facts = read.record.facts.map(change);
        const claimed = facts.find(fact => fact.factId === claimOf);
        const claim = claimed && { factId: claimed.factId, recordId: claimed.recordId!, at: '2026-11-02T10:00:00.000Z', factFingerprint: dossierFactFingerprint(claimed) };
        await ports.updateArtifact(attachment, writeDossierRecordIntoSnapshot(attachment.parseEvidenceArtifactSnapshot,
            { ...read.record, facts, ...(claim ? { pendingWrites: [claim] } : {}) }, { attachmentId, fileName: read.record.source.fileName, text: null }));
        return claim;
    };
    const press = async () => applyDossierDocument(reopen(), { patientId, attachmentId, expected: (await document()).attachment.currentness!, ...live });
    const bulk = () => acceptVerifiedAndApply(reopen(), { patientId, ...live });
    return { patientId, attachmentId, document, rewrite, press, bulk, reopen, sent, faults };
}

test('una nuova pressione scrive le altre voci e nessuna misura del documento', async t => {
    const x = await historicalArchive(t);
    const before = [measures(), measureAudits()];
    const first = await x.press();
    assert.deepEqual(first.outcomes.map(entry => [entry.target, entry.outcome]), [['patient_exemptions', 'applied'], ['entries', 'applied']]);
    assert.equal(first.partial, true);
    assert.deepEqual((await x.press()).outcomes, []);
    await x.bulk();
    assert.deepEqual([measures(), measureAudits()], before);
    assert.deepEqual(x.sent.filter(request => /^(?:POST|PUT|DELETE) \/api\/observations/u.test(request)), []);
    const { record } = await x.document();
    assert.deepEqual(record.facts.filter(fact => fact.kind === 'observation').map(fact => [fact.decision, latestAppliedOutcome(record, fact.factId)]), [['accepted', undefined], ['accepted', undefined]]);
});

for (const recorded of [true, false]) test(`un esame in sospeso resta incerto fra riaperture, modifiche e letture rifiutate (misura ${recorded ? 'uguale' : 'assente'})`, async t => {
    const x = await historicalArchive(t);
    const glucose = (await x.document()).record.facts.find(fact => fact.values.code === '2345-7');
    assert.ok(glucose);
    const recordId = `synthetic-measure-${serial}`;
    const claim = await x.rewrite(fact => fact.factId === glucose.factId ? { ...fact, recordId } : fact, glucose.factId);
    const { code, display, value, unitCode } = glucose.values;
    const change = async (version: number, next: string) => { await db.observations.update(recordId, { version, value: next }); };
    if (recorded) {
        const manual: Observation = { id: recordId, patientId: x.patientId, codeSystem: 'LOINC', code: code!, display: display!, unitSystem: 'UCUM', unitCode: unitCode!, value: value!,
            observedAt: new Date(glucose.values.observedAt!), source: 'manual', createdAt: new Date() };
        await db.observations.add(manual);
    }
    const unresolved = async (step: string) => {
        const before = [measures(), measureAudits()], from = x.sent.length;
        const result = await x.press();
        assert.deepEqual(result.outcomes.filter(entry => entry.target === 'observations').map(entry => entry.outcome), ['uncertain'], step);
        assert.equal(result.partial, true, step);
        assert.deepEqual([measures(), measureAudits()], before, step);
        assert.deepEqual(x.sent.slice(from).filter(request => /^(?:POST|PUT|DELETE) \/api\/observations/u.test(request)), [], step);
        const { record, coverage } = await x.document();
        assert.deepEqual(record.pendingWrites, [claim], step);
        assert.deepEqual(record.applied.filter(entry => entry.factId === glucose.factId).map(entry => [entry.outcome, entry.factFingerprint]), [['uncertain', claim!.factFingerprint]], step);
        assert.ok(coverage.gaps.includes('apply_uncertain'), step);
    };
    x.faults.measureReads = 503;
    const saved = (await x.reopen().listAttachments(x.patientId, live.signal))[0]!;
    await assert.rejects(applyDossierDocument(x.reopen(), { patientId: x.patientId, attachmentId: x.attachmentId, expected: saved.currentness!, ...live }));
    x.faults.measureReads = 0;
    assert.deepEqual((await x.document()).record.pendingWrites, [claim]);
    await x.rewrite(fact => fact.factId === glucose.factId ? { ...fact, values: { ...fact.values, value: '111' } } : fact);
    await unresolved('fatto cambiato');
    await x.rewrite(fact => fact.factId === glucose.factId ? { ...fact, values: { ...fact.values, value: value! } } : fact);
    await unresolved('fatto tornato uguale');
    if (!recorded) return;
    await change(1, '97');
    await unresolved('misura corretta');
    await change(2, value!);
    await unresolved('misura tornata uguale');
    await db.observations.delete(recordId, { version: 3 });
    await unresolved('misura eliminata');
});
