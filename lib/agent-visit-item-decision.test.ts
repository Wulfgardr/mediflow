import assert from 'node:assert/strict';
import test from 'node:test';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AGENT_OPERATIONS, type AgentOperation } from './agent-mandate-contract';
import { agentBase64 } from './agent-cassette-crypto';
import { sealAgentItemNode } from '../packages/agent-client/src/cassette-crypto';
import { encryptData, generateMasterKey } from './security/security';
import { sealPatientDocumentFile } from './security/attachment-file-envelope';
import { AGENT_PLAN_VERSION, type AgentApplicationInput, type AgentItemDecisionInput } from './agent-visit-application-contract';

type KeepInput = Extract<AgentItemDecisionInput, { decision: 'keep' | 'correct' }>;
type DiscardInput = Extract<AgentItemDecisionInput, { decision: 'discard' }>;

const directory = mkdtempSync(join(tmpdir(), 'mediflow-agent-item-decision-'));
process.env.MEDIFLOW_DATA_DIR = directory;
process.env.MEDIFLOW_E2E_DISABLE_LEGACY_COPY = '1';
const { dbServer, openDbServer } = await import('./db-server.ts');
openDbServer();
const fixture = await import('./test-fixtures/clinical-writer-composition.ts');
fixture.seedComposition();
const { patients } = await import('./schema.ts');
const otherPatientId = 'synthetic-other-patient';
dbServer.insert(patients).values({ id: otherPatientId, firstName: 'Altra', lastName: 'Sintetica', taxCode: 'SYNTHETICOTHER' }).run();
const { createAgentMandateStore } = await import('./agent-mandate-store.ts');
const { createAgentPairingStore } = await import('./agent-pairing-store.ts');
const { createAgentCassetteStore, readAgentCassetteIndex } = await import('./agent-cassette-store.ts');
const { applyAgentVisit, decideAgentVisitItem, agentAppliedItemIds, agentDiscardedItemIds, agentCorrectedItemIds, agentVisitOutcome, AgentApplicationDenied } = await import('./agent-visit-application.ts');
const { archiveGenerationForSession } = await import('./security/archive-session-generation.ts');
const database = dbServer.$client;
const key = await generateMasterKey();
const field = async (value: unknown) => { const sealed = await encryptData(value, key); return `ENC:${sealed.iv}:${sealed.data}`; };
const request = new Request('http://127.0.0.1/api/agent-mandates/incoming/items', { method: 'POST' });
const clinical = ['entries', 'attachments', 'therapies', 'service_prescriptions', 'service_prescription_items', 'observations', 'patients', 'patients_to_ambulatories'];
const clinicalSnapshot = () => clinical.map(table => database.prepare(`SELECT * FROM ${table}`).all());
const fullSnapshot = () => [...clinicalSnapshot(), database.prepare('SELECT * FROM audit_events').all()];
const version = (id = fixture.patientId) => (database.prepare('SELECT version FROM patients WHERE id=?').get(id) as { version: number }).version;
const queued = (id: string) => readAgentCassetteIndex(database, fixture.session.userId, null).visits.some(row => row.id === id);
const flagsOf = (eventType: string, subjectRef: string) => (database.prepare('SELECT redacted_metadata FROM audit_events WHERE event_type=? AND subject_ref=?')
    .all(eventType, subjectRef) as Array<{ redacted_metadata: string }>).map(row => JSON.parse(row.redacted_metadata).flags as string[]);
test.after(() => { database.close(); rmSync(directory, { recursive: true, force: true }); });

async function visit(proposed: AgentApplicationInput['items'] = [], operations: AgentOperation[] = [...AGENT_OPERATIONS], only?: string[]) {
    const keys = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
    const publicKey = agentBase64(new Uint8Array(await crypto.subtle.exportKey('raw', keys.publicKey)));
    const mandates = createAgentMandateStore(database), pairings = createAgentPairingStore(database), store = createAgentCassetteStore(database);
    const generation = archiveGenerationForSession(fixture.session)!;
    const mandate = mandates.create({ id: randomUUID(), durationMs: 43200000, operations, provider: 'local', allowsClinicalEgress: false,
        publicKey, wrappedPrivateKey: 'ENC:' + 'A'.repeat(16) + ':' + 'A'.repeat(64) }, fixture.session.userId, generation);
    const pairing = pairings.request('Synthetic decision agent', operations);
    pairings.approve(pairing.request.id, pairing.request.code, mandate.id, fixture.session.userId, generation);
    const token = pairings.poll(pairing.request.id, pairing.claim).credential!.token;
    const principal = database.transaction(() => pairings.principal(token)!).immediate();
    const id = randomUUID();
    const seal = (itemId: string, kind: Parameters<typeof sealAgentItemNode>[1]['kind']) => sealAgentItemNode(publicKey,
        { mandateRef: mandate.id, visitId: id, itemId, kind }, new TextEncoder().encode(JSON.stringify({ text: 'SYNTHETIC_DECISION' })));
    let receipt = database.transaction(() => store.open(principal, id, seal(id, 'anchor'))).immediate();
    const file = await sealPatientDocumentFile(new TextEncoder().encode('%PDF-1.4\nSYNTHETIC_DECISION\n%%EOF'), key);
    file.fileKey.fill(0);
    const note = { title: await field('Nota sintetica'), content: await field('SYNTHETIC_DECISION'), metadata: await field({ synthetic: true }), date: '2026-11-17' };
    const source = await field({ visitId: id, source: { fileName: 'referto-sintetico.pdf' }, quote: 'colecalciferolo 25.000 UI una fiala ogni 15 giorni' });
    const drafts: AgentApplicationInput['items'] = [
        { id: randomUUID(), kind: 'note', values: note },
        { id: randomUUID(), kind: 'pdf', values: { name: await field('referto-sintetico.pdf'), data: file.data, size: 45 } },
        { id: randomUUID(), kind: 'therapy', values: { drugName: 'Farmaco sintetico ' + id, dosage: '25.000 UI ogni 15 giorni', startDate: '2026-11-17', status: 'active', motivation: source } },
        { id: randomUUID(), kind: 'observation', values: { codeSystem: 'LOINC', code: '2160-0', display: 'Creatinina', unitSystem: 'UCUM', unitCode: 'mg/dL', value: '1.1', observedAt: '2026-11-17', notes: source } },
        ...proposed,
    ];
    const items = drafts.filter(item => !only || only.includes(item.kind));
    for (const item of items) receipt = database.transaction(() => store.add(principal, id, receipt.revision, {
        id: item.id, kind: item.kind, envelope: seal(item.id, item.kind), byteLength: new TextEncoder().encode(JSON.stringify({ text: 'SYNTHETIC_DECISION' })).length,
        documentHash: item.kind === 'pdf' ? 'a'.repeat(64) : null,
    })).immediate();
    receipt = database.transaction(() => store.close(principal, id, receipt.revision)).immediate();
    const revision = receipt.revision;
    const byKind = (kind: string) => items.find(item => item.kind === kind)!;
    return {
        id, mandate, mandates, principal, items, byKind,
        keep(kind: string, patientId = fixture.patientId, decision: 'keep' | 'correct' = 'keep', values?: Record<string, unknown>): KeepInput {
            const item = byKind(kind);
            return { visitId: id, cassetteRevision: revision, decision, patientId, expectedVersion: version(patientId),
                item: { ...item, values: { ...item.values, ...values } } as AgentApplicationInput['items'][number] };
        },
        discard(kind: string): DiscardInput {
            const item = byKind(kind);
            return { visitId: id, cassetteRevision: revision, decision: 'discard', itemId: item.id, kind: item.kind };
        },
        rest(...decided: string[]): AgentApplicationInput {
            return { planVersion: AGENT_PLAN_VERSION, visitId: id, phase: 'review', patientId: fixture.patientId, expectedVersion: version(), cassetteRevision: revision,
                items: items.filter(item => !decided.includes(item.kind)) };
        },
    };
}

test('Tieni writes only that proposal into the chart, with its source and an audited decision; the visit stays in the queue', async () => {
    const f = await visit(), before = clinicalSnapshot(), versionBefore = version();
    const receipt = decideAgentVisitItem(request, fixture.session, f.keep('therapy'));
    assert.equal(receipt.visitState, 'partial');
    assert.equal(receipt.patientVersion, versionBefore + 1);
    const therapy = f.byKind('therapy');
    const rows = database.prepare('SELECT id, patient_id, drug_name, dosage, motivation FROM therapies WHERE id=?').all(therapy.id) as Array<Record<string, string>>;
    assert.equal(rows.length, 1);
    assert.equal(rows[0]!.patient_id, fixture.patientId);
    assert.equal(rows[0]!.dosage, '25.000 UI ogni 15 giorni');
    assert.equal(rows[0]!.motivation, (therapy.values as { motivation: string }).motivation);
    const after = clinicalSnapshot();
    assert.deepEqual(after.map((rows, index) => rows.length - before[index]!.length), [0, 0, 1, 0, 0, 0, 0, 0]);
    assert.deepEqual(agentAppliedItemIds(f.id), [therapy.id]);
    const audit = database.prepare('SELECT actor_ref, proposer_ref, mandate_ref, occurred_at FROM audit_events WHERE event_id=?').get(receipt.eventId) as Record<string, unknown>;
    assert.equal(audit.actor_ref, fixture.session.userId);
    assert.equal(audit.mandate_ref, f.mandate.id);
    assert.ok(Number(audit.occurred_at) > 0);
    assert.deepEqual(flagsOf('agent.item.applied', therapy.id), [['item', 'kept', 'written']]);
    assert.ok(database.prepare("SELECT 1 FROM audit_events WHERE event_type='therapy.created' AND subject_ref=? AND request_id=?").get(therapy.id, f.id));
    assert.ok(queued(f.id));
});

test('Scarta writes no clinical data and records who discarded the proposal and when', async () => {
    const f = await visit(), before = clinicalSnapshot();
    const receipt = decideAgentVisitItem(request, fixture.session, f.discard('therapy'));
    assert.equal(receipt.patientVersion, null);
    assert.deepEqual(clinicalSnapshot(), before);
    assert.deepEqual(agentDiscardedItemIds(f.id), [f.byKind('therapy').id]);
    assert.deepEqual(agentAppliedItemIds(f.id), []);
    const audit = database.prepare('SELECT event_type, actor_ref, occurred_at, request_id FROM audit_events WHERE event_id=?').get(receipt.eventId) as Record<string, unknown>;
    assert.equal(audit.event_type, 'agent.item.discarded');
    assert.equal(audit.actor_ref, fixture.session.userId);
    assert.equal(audit.request_id, f.id);
    assert.ok(Number(audit.occurred_at) > 0);
    assert.ok(queued(f.id));
});

test('Correggi writes the physician value, not the deposited one, and marks the decision as corrected', async () => {
    const f = await visit();
    decideAgentVisitItem(request, fixture.session, f.keep('therapy', fixture.patientId, 'correct', { dosage: '25.000 UI ogni 30 giorni' }));
    const therapy = f.byKind('therapy');
    assert.deepEqual(database.prepare('SELECT dosage FROM therapies WHERE id=?').all(therapy.id), [{ dosage: '25.000 UI ogni 30 giorni' }]);
    assert.deepEqual(flagsOf('agent.item.applied', therapy.id), [['item', 'corrected', 'written']]);
    assert.deepEqual(agentCorrectedItemIds(f.id), [therapy.id]);
    decideAgentVisitItem(request, fixture.session, f.keep('observation', fixture.patientId, 'correct', { value: '1.3' }));
    assert.deepEqual(database.prepare('SELECT value FROM observations WHERE id=?').all(f.byKind('observation').id), [{ value: '1.3' }]);
});

test('a repeated request writes once: the same body returns the same receipt, any other decision on a decided item changes nothing', async () => {
    const f = await visit();
    const keep = f.keep('therapy'), first = decideAgentVisitItem(request, fixture.session, keep), afterFirst = fullSnapshot();
    const again = decideAgentVisitItem(request, fixture.session, keep);
    assert.equal(again.eventId, first.eventId);
    assert.equal(again.patientVersion, first.patientVersion);
    assert.deepEqual(fullSnapshot(), afterFirst);
    for (const refused of [f.discard('therapy'), { ...f.keep('therapy'), decision: 'correct' as const }, { ...keep, expectedVersion: version() }]) {
        assert.throws(() => decideAgentVisitItem(request, fixture.session, refused), /AGENT_APPLICATION_DENIED/);
    }
    const discard = f.discard('observation');
    const discarded = decideAgentVisitItem(request, fixture.session, discard), afterDiscard = fullSnapshot();
    assert.equal(decideAgentVisitItem(request, fixture.session, discard).eventId, discarded.eventId);
    assert.throws(() => decideAgentVisitItem(request, fixture.session, f.keep('observation')), /AGENT_APPLICATION_DENIED/);
    assert.deepEqual(fullSnapshot(), afterDiscard);
    assert.deepEqual(database.prepare('SELECT count(*) AS n FROM therapies WHERE id=?').get(f.byKind('therapy').id), { n: 1 });
});

test('a denied, expired or stale request writes nothing', async () => {
    const f = await visit(), before = fullSnapshot();
    const otherGeneration = { ...fixture.session, id: 'synthetic-unbound-session' };
    const refused: Array<[AgentItemDecisionInput, typeof fixture.session]> = [
        [{ ...f.keep('therapy'), expectedVersion: version() - 1 }, fixture.session],
        [{ ...f.keep('therapy'), cassetteRevision: 1 }, fixture.session],
        [{ ...f.discard('therapy'), cassetteRevision: 1 }, fixture.session],
        [{ ...f.discard('therapy'), kind: 'note' as const }, fixture.session],
        [{ ...f.discard('therapy'), itemId: randomUUID() }, fixture.session],
        [{ ...f.keep('therapy'), patientId: 'missing-synthetic-patient' }, fixture.session],
        [f.keep('therapy'), otherGeneration],
        [f.discard('therapy'), otherGeneration],
    ];
    for (const [input, session] of refused) assert.throws(() => decideAgentVisitItem(request, session, input));
    assert.deepEqual(fullSnapshot(), before);
    const expired = { ...fixture.session, expiresAt: Date.now() - 1 };
    assert.throws(() => decideAgentVisitItem(request, expired, f.keep('therapy')));
    assert.throws(() => decideAgentVisitItem(request, expired, f.discard('therapy')));
    assert.deepEqual(fullSnapshot(), before);
    f.mandates.revoke(f.mandate.id, fixture.session.userId, f.mandate.archiveGeneration);
    const input = f.keep('therapy');
    const receipt = decideAgentVisitItem(request, fixture.session, input);
    assert.equal(receipt.status, 'decided');
    assert.equal(decideAgentVisitItem(request, fixture.session, input).eventId, receipt.eventId);
    assert.deepEqual(agentAppliedItemIds(f.id), [f.byKind('therapy').id]);
    assert.deepEqual(agentDiscardedItemIds(f.id), []);
});

test('the proposals of one visit never reach a second chart', async () => {
    const f = await visit();
    decideAgentVisitItem(request, fixture.session, f.keep('therapy'));
    const before = fullSnapshot();
    assert.throws(() => decideAgentVisitItem(request, fixture.session, f.keep('observation', otherPatientId)), /AGENT_APPLICATION_DENIED/, 'a kept proposal must never reach a second chart');
    assert.throws(() => applyAgentVisit(request, fixture.session, { ...f.rest('therapy', 'observation'), applicationId: randomUUID(), deferredItemIds: [f.byKind('observation').id], patientId: otherPatientId, expectedVersion: version(otherPatientId) }), /AGENT_APPLICATION_DENIED/);
    assert.deepEqual(fullSnapshot(), before);
    assert.deepEqual(database.prepare('SELECT count(*) AS n FROM observations WHERE patient_id=?').get(otherPatientId), { n: 0 });
});

test('a visit decided in part is never reported as applied in full', async () => {
    const f = await visit();
    decideAgentVisitItem(request, fixture.session, f.discard('therapy'));
    for (const kind of ['note', 'pdf']) assert.equal(decideAgentVisitItem(request, fixture.session, f.keep(kind)).visitState, 'partial');
    const last = decideAgentVisitItem(request, fixture.session, f.keep('observation'));
    assert.equal(last.visitState, 'decided');
    assert.deepEqual(flagsOf('agent.visit.decided', f.id), [['item', 'discarded']]);
    assert.deepEqual(flagsOf('agent.visit.applied', f.id), []);
    assert.ok(!queued(f.id));
    assert.ok(!(database.prepare("SELECT redacted_metadata FROM audit_events WHERE subject_ref=? AND redacted_metadata LIKE '%cassette_complete%'").get(f.id)));
});

test('after a discard «Applica la visita» writes only the rest, refuses the discarded proposal and closes the visit as decided', async () => {
    const f = await visit();
    decideAgentVisitItem(request, fixture.session, f.discard('therapy'));
    decideAgentVisitItem(request, fixture.session, f.keep('observation'));
    const before = fullSnapshot();
    assert.throws(() => applyAgentVisit(request, fixture.session, f.rest('observation')), /AGENT_APPLICATION_DENIED/);
    assert.deepEqual(fullSnapshot(), before);
    const receipt = applyAgentVisit(request, fixture.session, f.rest('therapy', 'observation'));
    assert.equal(receipt.itemCount, 2);
    assert.deepEqual(database.prepare('SELECT count(*) AS n FROM therapies WHERE id=?').get(f.byKind('therapy').id), { n: 0 });
    assert.deepEqual(flagsOf('agent.visit.applied', f.id), [['review']]);
    assert.deepEqual(flagsOf('agent.visit.decided', f.id), [['item', 'discarded']]);
    assert.ok(!queued(f.id));
});

test('a visit kept one proposal at a time is applied in full and leaves the queue', async () => {
    const f = await visit();
    const states = ['note', 'pdf', 'therapy', 'observation'].map(kind => decideAgentVisitItem(request, fixture.session, f.keep(kind)).visitState);
    assert.deepEqual(states, ['partial', 'partial', 'partial', 'applied']);
    assert.deepEqual(flagsOf('agent.visit.applied', f.id), [['item', 'cassette_complete']]);
    assert.ok(!queued(f.id));
    assert.throws(() => applyAgentVisit(request, fixture.session, f.rest()), /AGENT_APPLICATION_DENIED/);
});

test('correggere l’ultima voce chiude la visita applicata, con la correzione dichiarata e fuori dalla coda', async () => {
    const f = await visit();
    for (const kind of ['note', 'pdf', 'therapy']) decideAgentVisitItem(request, fixture.session, f.keep(kind));
    assert.ok(queued(f.id));
    const last = decideAgentVisitItem(request, fixture.session, f.keep('observation', fixture.patientId, 'correct', { value: '1.3' }));
    assert.equal(last.visitState, 'applied');
    assert.equal(queued(f.id), false);
    assert.deepEqual(agentVisitOutcome(f.principal, f.id), { stato: 'registrata', registrate: 4, giaInScheda: 0, corrette: 1, scartate: 0, restano: 0 });
});

test('tenere una terapia già in scheda la decide senza contarla fra le registrate, solo se il medico l’ha vista così', async () => {
    const same = { drugName: 'Farmaco già presente' }, first = await visit(), second = await visit();
    const partial = { stato: 'parziale', corrette: 0, scartate: 0, restano: 3 };
    const seen = (f: typeof first): AgentItemDecisionInput => {
        const keep = f.keep('therapy', fixture.patientId, 'keep', same);
        assert.ok(keep.item.kind === 'therapy');
        return { ...keep, item: { ...keep.item, inRecord: true } };
    };
    const refused = (input: AgentItemDecisionInput) => {
        const before = fullSnapshot();
        assert.throws(() => decideAgentVisitItem(request, fixture.session, input), error => error instanceof AgentApplicationDenied && error.status === 412);
        assert.deepEqual(fullSnapshot(), before);
    };
    refused(seen(first));
    decideAgentVisitItem(request, fixture.session, first.keep('therapy', fixture.patientId, 'keep', same));
    assert.deepEqual(agentVisitOutcome(first.principal, first.id), { ...partial, registrate: 1, giaInScheda: 0 });
    const therapies = database.prepare('SELECT * FROM therapies').all();
    refused(second.keep('therapy', fixture.patientId, 'keep', same));
    assert.equal(decideAgentVisitItem(request, fixture.session, seen(second)).visitState, 'partial');
    assert.deepEqual(database.prepare('SELECT * FROM therapies').all(), therapies);
    assert.deepEqual(agentVisitOutcome(second.principal, second.id), { ...partial, registrate: 0, giaInScheda: 1 });
});

for (const [kind, column] of [['diagnosis', 'diagnoses'], ['allergy', 'allergies'], ['exemption', 'exemptions']] as const) {
    test('una voce senza contenuto vale come già in scheda solo se la scheda ha già quell’elenco: ' + column, async () => {
        const f = await visit([{ id: randomUUID(), kind, values: {} }], [...AGENT_OPERATIONS, 'visita.proponi.allergia']);
        decideAgentVisitItem(request, fixture.session, f.keep('observation'));
        const store = database.prepare(`UPDATE patients SET ${column}=? WHERE id=?`);
        const denied = (error: unknown) => error instanceof AgentApplicationDenied && error.status === 409;
        for (const empty of [null, '']) {
            store.run(empty, fixture.patientId);
            const before = fullSnapshot();
            assert.throws(() => applyAgentVisit(request, fixture.session, f.rest('observation')), denied);
            assert.throws(() => decideAgentVisitItem(request, fixture.session, f.keep(kind)), denied);
            assert.deepEqual(fullSnapshot(), before);
        }
        const sealed = await field(['SYNTHETIC']);
        store.run(sealed, fixture.patientId);
        assert.equal(applyAgentVisit(request, fixture.session, f.rest('observation')).status, 'applied');
        assert.equal(database.prepare(`SELECT ${column} FROM patients WHERE id=?`).pluck().get(fixture.patientId), sealed);
        assert.deepEqual(agentVisitOutcome(f.principal, f.id), { stato: 'registrata', registrate: 4, giaInScheda: 1, corrette: 0, scartate: 0, restano: 0 });
        store.run(null, fixture.patientId);
    });
}

test('after a proposal is kept, the whole visit applies only the remaining proposals', async () => {
    const f = await visit();
    for (const kind of ['therapy', 'observation']) decideAgentVisitItem(request, fixture.session, f.keep(kind));
    const before = fullSnapshot();
    assert.throws(() => applyAgentVisit(request, fixture.session, f.rest('observation')), /AGENT_APPLICATION_DENIED/);
    assert.deepEqual(fullSnapshot(), before);
    applyAgentVisit(request, fixture.session, f.rest('therapy', 'observation'));
    assert.deepEqual(database.prepare('SELECT count(*) AS n FROM therapies WHERE id=?').get(f.byKind('therapy').id), { n: 1 });
    assert.deepEqual(flagsOf('agent.visit.applied', f.id), [['review', 'cassette_complete']]);
    assert.ok(!queued(f.id));
});

const checkupRows = () => database.prepare('SELECT id,patient_id,title,date,status,source,notes,version FROM checkups ORDER BY id').all() as Array<Record<string, unknown>>;
async function checkupVisit() {
    const item = { id: randomUUID(), kind: 'checkup' as const, values: { title: 'Controllo', date: '2027-03-01', notes: await field('Proposta della chat desktop: ipotesi del modello.') } };
    return { item, f: await visit([item], [...AGENT_OPERATIONS, 'visita.proponi.controllo']) };
}

test('Tieni on a proposed checkup creates one pending checkup through the checkup authority and leaves an existing checkup as it was', async () => {
    const existing = randomUUID();
    database.prepare("INSERT INTO checkups(id,patient_id,date,title,status,source,version) VALUES (?,?,unixepoch('2027-01-10'),'Controllo sintetico','pending','manual',1)").run(existing, fixture.patientId);
    const { item, f } = await checkupVisit();
    const before = clinicalSnapshot(), rowsBefore = checkupRows(), versionBefore = version();
    const keep = f.keep('checkup');
    const receipt = decideAgentVisitItem(request, fixture.session, keep);
    assert.equal(receipt.patientVersion, versionBefore + 1);
    assert.deepEqual(checkupRows().filter(row => row.id !== item.id), rowsBefore);
    assert.deepEqual(checkupRows().filter(row => row.id === item.id), [{ id: item.id, patient_id: fixture.patientId, title: 'Controllo',
        date: Date.parse('2027-03-01') / 1000, status: 'pending', source: 'ai_suggestion', notes: item.values.notes, version: 1 }]);
    assert.deepEqual(clinicalSnapshot().map((rows, index) => rows.length - before[index]!.length), [0, 0, 0, 0, 0, 0, 0, 0]);
    assert.deepEqual(database.prepare(`SELECT actor_ref,proposer_ref,mandate_ref,source_surface,request_id FROM audit_events
        WHERE event_type='checkup.created' AND subject_ref=?`).all(item.id), [{ actor_ref: fixture.session.userId, proposer_ref: database.prepare(
        'SELECT agent_ref FROM agent_cassettes WHERE id=?').pluck().get(f.id), mandate_ref: f.mandate.id, source_surface: 'agent', request_id: f.id }]);
    assert.deepEqual(flagsOf('agent.item.applied', item.id), [['item', 'kept', 'written']]);
    const afterFirst = [fullSnapshot(), checkupRows()];
    assert.equal(decideAgentVisitItem(request, fixture.session, keep).eventId, receipt.eventId);
    for (const refused of [f.discard('checkup'), { ...keep, decision: 'correct' as const }, { ...keep, expectedVersion: version() }]) {
        assert.throws(() => decideAgentVisitItem(request, fixture.session, refused), /AGENT_APPLICATION_DENIED/);
    }
    assert.deepEqual([fullSnapshot(), checkupRows()], afterFirst);
    assert.ok(queued(f.id));
});

test('Correggi writes the physician title and date of the checkup; Scarta writes no checkup', async () => {
    const corrected = await checkupVisit();
    decideAgentVisitItem(request, fixture.session, corrected.f.keep('checkup', fixture.patientId, 'correct', { title: 'Controllo pressorio', date: '2027-04-15' }));
    assert.deepEqual(database.prepare('SELECT title,date,status FROM checkups WHERE id=?').all(corrected.item.id),
        [{ title: 'Controllo pressorio', date: Date.parse('2027-04-15') / 1000, status: 'pending' }]);
    assert.deepEqual(agentCorrectedItemIds(corrected.f.id), [corrected.item.id]);
    const discarded = await checkupVisit(), rows = checkupRows(), clinicalBefore = clinicalSnapshot();
    const receipt = decideAgentVisitItem(request, fixture.session, discarded.f.discard('checkup'));
    assert.equal(receipt.patientVersion, null);
    assert.deepEqual([checkupRows(), clinicalSnapshot()], [rows, clinicalBefore]);
    assert.deepEqual(agentDiscardedItemIds(discarded.f.id), [discarded.item.id]);
});

test('a checkup decision that cannot complete leaves no row, no audit and no version change', async () => {
    const { item, f } = await checkupVisit();
    const keep = f.keep('checkup');
    const before = [fullSnapshot(), checkupRows()];
    const refused: unknown[] = [
        { ...keep, expectedVersion: version() + 1 }, { ...keep, patientId: 'missing-synthetic-patient' },
        { ...keep, item: { ...keep.item, values: { ...item.values, notes: 'testo in chiaro' } } },
        { ...keep, item: { ...keep.item, values: { ...item.values, title: ' ' } } },
        { ...keep, item: { ...keep.item, values: { ...item.values, status: 'done' } } },
        { ...keep, item: { ...keep.item, kind: 'therapy' } },
    ];
    for (const input of refused) assert.throws(() => decideAgentVisitItem(request, fixture.session, input), /AGENT_APPLICATION_DENIED/);
    assert.deepEqual([fullSnapshot(), checkupRows()], before);
    database.prepare("INSERT INTO checkups(id,patient_id,date,title,status,source,version) VALUES (?,?,unixepoch('2027-01-11'),'Controllo occupato','pending','manual',1)").run(item.id, otherPatientId);
    const occupied = [fullSnapshot(), checkupRows()];
    assert.throws(() => decideAgentVisitItem(request, fixture.session, keep), /AGENT_APPLICATION_DENIED/);
    assert.deepEqual([fullSnapshot(), checkupRows()], occupied);
    assert.deepEqual(agentAppliedItemIds(f.id), []);
});

test('una sola scrittura cifrata per il replay della stessa allergia', async () => {
    const allergies = await field([{ substance: 'Nichel', attestation: { status: 'reported', by: 'patient' } }]);
    const f = await visit([{ id: randomUUID(), kind: 'allergy', values: { allergies } }], [...AGENT_OPERATIONS, 'visita.proponi.allergia']);
    const input = f.keep('allergy');
    const receipt = decideAgentVisitItem(request, fixture.session, input);
    assert.deepEqual(decideAgentVisitItem(request, fixture.session, input), receipt);
    assert.equal(database.prepare('SELECT allergies FROM patients WHERE id=?').pluck().get(fixture.patientId), allergies);
    assert.equal(version(), input.expectedVersion + 1);
});

for (const waiting of [[], ['note']]) test('ItemDecision: da ogni stato ogni consegna è un passo del modello o non cambia nulla, e solo il gesto singolo scrive un esame; altre voci in attesa: ' + waiting.length, async () => {
    type Gesture = 'keep' | 'correct' | 'discard' | 'defer' | 'absent';
    type Delivery = { group: boolean; chart: string; gestures: Gesture[] };
    type State = { items: Array<{ audited: string[]; writtenTo: string[] }>; mark: string };
    const decided = ['therapy', 'observation'], kinds = [...decided, ...waiting], tables = ['therapies', 'observations', 'entries'], exam = 1;
    const f = await visit([], [...AGENT_OPERATIONS], kinds), ids = kinds.map(kind => f.byKind(kind).id);
    const outcome = { keep: 'kept', correct: 'corrected', discard: 'discarded' } as const;
    const writes = (gesture: Gesture) => gesture === 'keep' || gesture === 'correct';
    const observe = (): State => ({
        items: ids.map((id, index) => ({
            audited: [...flagsOf('agent.item.applied', id).map(flags => flags.includes('corrected') ? 'corrected' : 'kept'), ...flagsOf('agent.item.discarded', id).map(() => 'discarded')],
            writtenTo: database.prepare(`SELECT patient_id FROM ${tables[index]} WHERE id=?`).pluck().all(id).map(patientId => {
                assert.ok(typeof patientId === 'string');
                return patientId;
            }),
        })),
        mark: flagsOf('agent.visit.decided', f.id).length ? 'decided' : flagsOf('agent.visit.applied', f.id).flat().includes('cassette_complete') ? 'applied' : 'none',
    });
    const modelStep = (from: State, { group, chart, gestures }: Delivery): State => {
        const recipients = from.items.flatMap(item => item.writtenTo), written = gestures.some(writes);
        const admitted = from.items.every(({ audited }, index) => gestures[index] === 'absent' ? !group || audited.length > 0 : !audited.length)
            && (!group && !written || recipients.every(id => id === chart))
            && (!group || written || recipients.length > 0);
        if (!admitted) return from;
        const items = from.items.map((item, index) => {
            const gesture = gestures[index]!;
            return gesture === 'absent' || gesture === 'defer' ? item : { audited: [outcome[gesture]], writtenTo: writes(gesture) ? [chart] : [] };
        });
        const closed = items.every(item => item.audited.length), whole = items.every(item => item.writtenTo.length);
        return { items, mark: !closed ? 'none' : whole ? 'applied' : 'decided' };
    };
    const prepare = ({ group, chart, gestures }: Delivery) => {
        const chosen = (gesture: Gesture) => ids.filter((_, index) => gestures[index] === gesture);
        if (group) {
            const decisions = chosen('discard').map(itemId => ({ itemId, decision: 'discard' }));
            const input = { ...f.rest(), patientId: chart, expectedVersion: version(chart), applicationId: randomUUID(), items: f.items.filter(item => chosen('keep').includes(item.id)),
                deferredItemIds: chosen('defer'), ...(decisions.length && { decisions }) };
            return () => applyAgentVisit(request, fixture.session, input);
        }
        const index = gestures.findIndex(gesture => gesture !== 'absent'), gesture = gestures[index], kind = kinds[index]!;
        const input = gesture === 'keep' || gesture === 'correct' ? f.keep(kind, chart, gesture) : f.discard(kind);
        return () => decideAgentVisitItem(request, fixture.session, input);
    };
    const grouped = ['keep', 'discard', 'defer', 'absent'] as const;
    const deliveries = [fixture.patientId, otherPatientId].flatMap((chart): Delivery[] => [
        ...(['keep', 'correct', 'discard'] as const).flatMap(gesture => decided.map((_, index) => ({ group: false, chart, gestures: kinds.map((_, other): Gesture => other === index ? gesture : 'absent') }))),
        ...grouped.flatMap(first => grouped.map(second => ({ group: true, chart, gestures: [first, second, ...waiting.map((): Gesture => 'defer')] }))),
    ]);
    const reached = new Map<string, State>();
    let stopped = 0;
    const explore = (from: State) => {
        if (reached.has(JSON.stringify(from))) return;
        reached.set(JSON.stringify(from), from);
        for (const delivery of deliveries) {
            const step = modelStep(from, delivery), stop = delivery.group && delivery.gestures[exam] === 'keep', label = JSON.stringify({ from, delivery });
            if (stop && step !== from) stopped += 1;
            database.exec('SAVEPOINT delivery');
            const before = fullSnapshot(), send = prepare(delivery);
            let denied = false;
            try { send(); } catch (error) {
                if (!(error instanceof AgentApplicationDenied)) throw error;
                denied = true;
            }
            const after = observe(), settled = fullSnapshot();
            if (stop) assert.ok(denied, 'un gruppo non scrive un esame: ' + label);
            assert.deepEqual(after, stop ? from : step, 'consegna fuori dal modello: ' + label);
            if (denied) assert.deepEqual(settled, before, label);
            else {
                send();
                assert.deepEqual(fullSnapshot(), settled, 'la ripetizione non cambia nulla: ' + label);
                explore(after);
            }
            database.exec('ROLLBACK TO delivery; RELEASE delivery');
        }
    };
    explore(observe());
    assert.ok(stopped > 0);
    assert.deepEqual([...new Set([...reached.values()].map(state => state.mark))].sort(), waiting.length ? ['none'] : ['applied', 'decided', 'none']);
    assert.ok(waiting.length || [...reached.values()].some(({ items, mark }) => mark === 'decided' && items[exam]!.writtenTo.length));
});
