import { demoIdentifier } from './fixtures/demo-identifiers.mjs';
import { eq } from 'drizzle-orm';
import Database from 'better-sqlite3';
import { withdrawConsent } from './test-fixtures/agent-consent';
import { LOCKED_DATA_PLACEHOLDER, LEGACY_LOCKED_DATA_PLACEHOLDER } from './locked-field-guard';
import encryptedFields from './backup-encrypted-fields.json' with { type: 'json' };
import assert from 'node:assert/strict';
import test from 'node:test';
import { createHash, generateKeyPairSync, randomUUID, sign } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { storedReadProofs } from './test-fixtures/read-proofs';
import { AGENT_OPERATIONS, type AgentMandateInput } from './agent-mandate-contract';
import { agentBase64 } from './agent-cassette-crypto';
import { sealAgentItemNode } from '../packages/agent-client/src/cassette-crypto';
import { encryptData, generateMasterKey } from './security/security';
import { sealPatientDocumentFile } from './security/attachment-file-envelope';
import { AGENT_PLAN_VERSION, agentApplicationSchema, newAgentPatientSchema, reviewedAgentApplicationSchema, type AgentApplicationInput } from './agent-visit-application-contract';

const directory = mkdtempSync(join(tmpdir(), 'mediflow-agent-application-'));
process.env.MEDIFLOW_DATA_DIR = directory;
process.env.MEDIFLOW_E2E_DISABLE_LEGACY_COPY = '1';
const { dbServer, openDbServer } = await import('./db-server.ts');
const { patients } = await import('./schema.ts');
openDbServer();
const { auditReadPlans } = await import('./test-fixtures/audit-read-plans.ts');
const fixture = await import('./test-fixtures/clinical-writer-composition.ts');
fixture.seedComposition();
const { createAgentLocalKitStore } = await import('./agent-local-kit-store.ts');
const { pendingAgentVisitCount } = await import('./agent-cassette-queue.ts');
const { createAgentRegistrationStore, PendingAgentVisitsChanged } = await import('./agent-registration-store.ts');
const { syntheticLoopbackRequest } = await import('./security/loopback-ingress-test-fixture.ts');
const { withAuthenticatedAgentTransaction, AgentChannelDenied } = await import('./security/agent-channel.ts');
const { createAgentMandateStore } = await import('./agent-mandate-store.ts');
const { createAgentPairingStore } = await import('./agent-pairing-store.ts');
const { createAgentCassetteStore, readAgentCassette, readAgentCassetteIndex } = await import('./agent-cassette-store.ts');
const { AgentApplicationDenied, applyAgentVisit, agentAppliedItemIds, agentDiscardedItemIds, agentCorrectedItemIds, decideAgentVisitItem, discardAgentVisit, applyConfirmedAgentVisit, agentConfirmationPatientState, incomingVisitDecisions, recordDeniedAgentVisitConfirmation } = await import('./agent-visit-application.ts');
const { GET: readOutcome, POST: openConfirmation } = await import('../app/api/agent/v1/confirmation/route.ts');
const { archiveGenerationForSession } = await import('./security/archive-session-generation.ts');
const { writeAuditEventInTransaction } = await import('./security/audit.ts');
const { readBackupAuditRows, canonicalizeBackupAuditRows } = await import('./backup-audit.ts');
const database = dbServer.$client;
const key = await generateMasterKey();
const field = async (value: unknown) => { const sealed = await encryptData(value, key); return `ENC:${sealed.iv}:${sealed.data}`; };
const digest = (value: unknown) => createHash('sha256').update(String(value)).digest('hex');
const readProofs = () => storedReadProofs(database, 'patients');
const unproven = (headers: HeadersInit = {}) => new Request('http://127.0.0.1/api/agent-mandates/incoming', { method: 'POST', headers });
const request = unproven();
Object.defineProperty(request, 'headers', { get: () => new Headers({ 'x-mediflow-read-proofs': readProofs() }) });
const tables = ['entries', 'attachments', 'therapies', 'service_prescriptions', 'service_prescription_items', 'observations', 'patients', 'audit_events', 'patients_to_ambulatories'];
const snapshot = () => tables.map(table => database.prepare(`SELECT * FROM ${table}`).all());
const version = () => (database.prepare('SELECT version FROM patients WHERE id=?').get(fixture.patientId) as { version: number }).version;
test.after(() => { database.close(); rmSync(directory, { recursive: true, force: true }); });

async function visit(provider: AgentMandateInput['provider'] = 'local', allowsClinicalEgress = false, content: 'all' | 'exam' | 'note' | 'transcription' | 'open' | 'empty' = 'all', depositTime = Date.now(), kitCredential?: 'initial' | 'renewed', drugName = 'Farmaco sintetico ' + randomUUID(), again?: AgentApplicationInput, sameItems = true) {
    const keys = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
    const publicKey = agentBase64(new Uint8Array(await crypto.subtle.exportKey('raw', keys.publicKey)));
    const now = () => depositTime;
    const mandates = createAgentMandateStore(database, now), pairings = createAgentPairingStore(database, now), store = createAgentCassetteStore(database, now);
    const generation = archiveGenerationForSession(fixture.session)!;
    const mandateInput = { id: randomUUID(), durationMs: 43200000, operations: [...AGENT_OPERATIONS], provider, allowsClinicalEgress: provider !== 'local',
        publicKey, wrappedPrivateKey: 'ENC:' + 'A'.repeat(16) + ':' + 'A'.repeat(64) };
    const kit = createAgentLocalKitStore(database, now);
    const registrations = createAgentRegistrationStore(database, now);
    const connection = kitCredential && kit.connect(mandateInput, fixture.session.userId, generation);
    function credential() {
        if (connection) {
            if (kitCredential === 'initial') return connection.bearerToken;
            registrations.renew(fixture.session.userId, generation, randomUUID());
            return registrations.retrieve(connection.registrationToken).token;
        }
        const mandate = mandates.create(mandateInput, fixture.session.userId, generation);
        const pairing = pairings.request('Synthetic apply agent', [...AGENT_OPERATIONS]);
        pairings.approve(pairing.request.id, pairing.request.code, mandate.id, fixture.session.userId, generation);
        if (!allowsClinicalEgress) withdrawConsent(database, mandate.id);
        return pairings.poll(pairing.request.id, pairing.claim).credential!.token;
    }
    const token = credential();
    const principal = database.transaction(() => pairings.principal(token) ?? registrations.principal(token)!).immediate();
    const mandate = mandates.read(principal.mandateRef)!;
    const id = again?.visitId ?? randomUUID();
    const seal = (itemId: string, kind: Parameters<typeof sealAgentItemNode>[1]['kind']) => sealAgentItemNode(publicKey,
        { mandateRef: mandate.id, visitId: id, itemId, kind }, new TextEncoder().encode(JSON.stringify({ text: 'SYNTHETIC_APPLICATION' })));
    let receipt = database.transaction(() => store.open(principal, id, seal(id, 'anchor'))).immediate();
    const file = await sealPatientDocumentFile(new TextEncoder().encode('%PDF-1.4\nSYNTHETIC_APPLICATION\n%%EOF'), key);
    file.fileKey.fill(0);
    const note = { title: await field('Nota sintetica'), content: await field('SYNTHETIC_APPLICATION'), metadata: await field({ synthetic: true }), date: '2026-11-17' };
    const allItems: AgentApplicationInput['items'] = [
        { id: randomUUID(), kind: 'note', values: note },
        { id: randomUUID(), kind: 'transcription', values: { ...note, title: await field('Trascrizione sintetica') } },
        { id: randomUUID(), kind: 'pdf', values: { name: await field('synthetic.pdf'), data: file.data, size: 45 } },
        { id: randomUUID(), kind: 'pdf', values: { name: await field('nota-visita.pdf'), data: file.data, size: 45 } },
        { id: randomUUID(), kind: 'therapy', values: { drugName, dosage: '1', startDate: '2026-11-17', status: 'active', motivation: await field('Fonte sintetica') } },
        { id: randomUUID(), kind: 'service', values: { serviceName: await field('Prestazione sintetica'), prescribedAt: '2026-11-17',
            lineItems: [{ serviceName: await field('Prima prestazione sintetica') }, { serviceName: await field('Seconda prestazione sintetica') }] } },
        { id: randomUUID(), kind: 'diagnosis', values: { diagnoses: await field([{ code: 'SYNTHETIC', description: 'Diagnosi sintetica', system: 'synthetic', date: '2026-11-17' }]) } },
        { id: randomUUID(), kind: 'exemption', values: { exemptions: await field(['SYNTHETIC']) } },
        { id: randomUUID(), kind: 'exemption', values: { exemptions: await field(['SYNTHETIC', 'SYNTHETIC-2']) } },
    ];
    if (content === 'exam') allItems.push({ id: randomUUID(), kind: 'observation', values: { codeSystem: 'LOINC', code: 'SYNTHETIC', display: 'Osservazione sintetica', unitSystem: 'UCUM', unitCode: '1', value: '1', observedAt: '2026-11-17', notes: await field('Fonte sintetica') } });
    const items = again && sameItems ? again.items : content === 'all' || content === 'exam' ? allItems : allItems.filter(item => item.kind === (content === 'open' ? 'note' : content));
    const operations = { note: 'visita.nota', pdf: 'visita.allega', therapy: 'visita.proponi.terapia', service: 'visita.proponi.prestazione', diagnosis: 'visita.proponi.diagnosi', exemption: 'visita.proponi.esenzione', observation: 'visita.proponi.osservazione', transcription: 'visita.trascrizione' } as const;
    for (const item of items) receipt = database.transaction(() => store.add(principal, id, receipt.revision, {
        id: item.id, kind: item.kind, envelope: seal(item.id, item.kind), byteLength: new TextEncoder().encode(JSON.stringify({ text: 'SYNTHETIC_APPLICATION' })).length,
        documentHash: item.kind === 'pdf' ? 'a'.repeat(64) : null,
    })).immediate();
    const close = () => database.transaction(() => store.close(principal, id, receipt.revision)).immediate();
    if (content !== 'open' && content !== 'empty') receipt = close();
    function renew() {
        registrations.renew(fixture.session.userId, generation, randomUUID());
        const { token } = registrations.retrieve(connection!.registrationToken);
        return { token, principal: database.transaction(() => registrations.principal(token)!).immediate() };
    }
    function prepareCorrection(author = principal) {
        const replacement = randomUUID();
        const bytes = new TextEncoder().encode(JSON.stringify({ text: 'SYNTHETIC_APPLICATION_CORRECTION' }));
        const sealCorrection = (itemId: string, kind: 'anchor' | 'note') =>
            sealAgentItemNode(publicKey, { mandateRef: author.mandateRef, visitId: replacement, itemId, kind }, bytes);
        const opened = database.transaction(() => store.open(author, replacement, sealCorrection(replacement, 'anchor'), id)).immediate();
        const itemId = randomUUID();
        const staged = database.transaction(() => store.add(author, replacement, opened.revision, {
            id: itemId, kind: 'note', envelope: sealCorrection(itemId, 'note'), byteLength: bytes.length, documentHash: null,
        })).immediate();
        return { replacement, close: () => database.transaction(() => store.close(author, replacement, staged.revision)).immediate() };
    }
    return { id, mandate, mandates, principal, operations, prepareCorrection, renew, close, token, connection, kit, registrations, generation,
        whole(): AgentApplicationInput { return { planVersion: AGENT_PLAN_VERSION, visitId: id, phase: 'review', patientId: fixture.patientId, expectedVersion: version(), cassetteRevision: receipt.revision, items }; } };
}

const counts = (stato: string, registrate: number, corrette: number, scartate: number, restano: number) => ({ stato, registrate, giaInScheda: 0, corrette, scartate, restano });
const unverified = { status: 'unavailable', outcome: { stato: 'da_verificare' } };
async function ask(token: string, id: string, method: 'GET' | 'POST' = 'GET') {
    const url = 'http://127.0.0.1/api/agent/v1/confirmation', authorization = 'Bearer ' + token;
    const response = method === 'GET' ? readOutcome(syntheticLoopbackRequest(url + '?reference=' + id, { headers: { authorization } }))
        : await openConfirmation(syntheticLoopbackRequest(url, { method, headers: { authorization, 'content-type': 'application/json' }, body: JSON.stringify({ visitId: id }) }));
    assert.equal(response.status, 200);
    const { reference, ...answer } = await response.json();
    assert.equal(reference, id);
    return answer;
}
const added = (after: unknown[][], before: unknown[][]) => after.slice(0, 6).map((rows, index) => rows.length - before[index]!.length);

for (const [provider, allowsClinicalEgress] of [['local', false], ['openai', false], ['anthropic', false], ['openai', true]] as const) {
    test(`L1 L6: the ${provider} cassette with egress ${allowsClinicalEgress} enters only whole, in one review; an automatic or partial request changes nothing`, async () => {
        const f = await visit(provider, allowsClinicalEgress), whole = f.whole(), before = snapshot();
        const without = (kind: string) => ({ ...whole, items: whole.items.filter(item => item.kind !== kind) });
        const only = (...kinds: string[]) => whole.items.filter(item => kinds.includes(item.kind));
        for (const refused of [{ ...whole, phase: 'automatic' }, { ...whole, phase: 'automatic', items: only('transcription', 'pdf') },
            { ...whole, phase: 'automatic', items: only('transcription') }, { ...whole, phase: 'automatic', items: only('pdf') },
            without('pdf'), without('note'), without('transcription'), { ...whole, items: whole.items.filter(item => item.kind === 'note') }, { ...whole, patientId: 'another-synthetic-patient' }]) {
            assert.throws(() => applyAgentVisit(request, fixture.session, refused), /AGENT_APPLICATION_DENIED/);
        }
        assert.deepEqual(snapshot(), before);
        assert.deepEqual(agentAppliedItemIds(f.id), []);
        assert.ok(readAgentCassetteIndex(database, fixture.session.userId, null).visits.some(row => row.id === f.id));
        const receipt = applyAgentVisit(request, fixture.session, whole), after = snapshot();
        assert.equal(receipt.phase, 'review');
        assert.equal(receipt.allowsClinicalEgress, allowsClinicalEgress);
        assert.deepEqual(added(after, before), [2, 2, 1, 1, 2, 0]);
        assert.deepEqual(agentAppliedItemIds(f.id).sort(), whole.items.map(item => item.id).sort());
        const audit = database.prepare('SELECT * FROM audit_events WHERE event_id=?').get(receipt.eventId) as Record<string, string>;
        assert.equal(audit.model_provider, provider);
        assert.deepEqual(JSON.parse(audit.redacted_metadata).flags, ['review', 'cassette_complete']);
        assert.equal(applyAgentVisit(request, fixture.session, whole).eventId, receipt.eventId);
        assert.throws(() => applyAgentVisit(request, fixture.session, { ...whole, phase: 'automatic' }), /AGENT_APPLICATION_DENIED/);
        assert.deepEqual(snapshot(), after);
    });
}

test('compound agent review rejects literal locked fields before its first archive write', async t => {
    const f = await visit('local', false, 'exam');
    const whole = f.whole();
    const read = () => {
        const independent = new Database(join(directory, 'medical.db'), { readonly: true });
        try { return tables.map(table => independent.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all()); }
        finally { independent.close(); }
    };
    const changes = () => database.prepare('SELECT total_changes()').pluck().get();
    const writers = [
        ['therapy', encryptedFields.therapies.filter(field => field !== 'deletionReason')],
        ['service', encryptedFields.service_prescriptions],
        ['note', ['title', 'content', 'metadata']],
        ['transcription', ['title', 'content', 'metadata']],
        ['pdf', ['name', 'data']],
        ['diagnosis', ['diagnoses']],
        ['exemption', ['exemptions']],
        ['observation', ['notes']],
    ] as const;
    for (const [kind, fields] of writers) for (const name of fields) {
        for (const marker of [LOCKED_DATA_PLACEHOLDER, LEGACY_LOCKED_DATA_PLACEHOLDER]) {
            await t.test(kind + ' ' + name + (marker === LOCKED_DATA_PLACEHOLDER ? ' current' : ' legacy'), () => {
                const before = read(), written = changes();
                const input = { ...whole, items: whole.items.map(item =>
                    item.kind === kind ? { ...item, values: { ...item.values, [name]: ' ' + marker + ' ' } } : item) };
                assert.throws(() => applyAgentVisit(request, fixture.session, input), /AGENT_APPLICATION_DENIED/);
                assert.deepEqual(read(), before);
                assert.equal(changes(), written);
                const item = input.items.find(item => item.kind === kind)!;
                assert.throws(() => decideAgentVisitItem(request, fixture.session, {
                    visitId: input.visitId, cassetteRevision: input.cassetteRevision, decision: 'keep',
                    patientId: input.patientId, expectedVersion: input.expectedVersion, item,
                }), /AGENT_APPLICATION_DENIED/);
                assert.deepEqual(read(), before);
                assert.equal(changes(), written);
            });
        }
    }
    for (const marker of [LOCKED_DATA_PLACEHOLDER, LEGACY_LOCKED_DATA_PLACEHOLDER]) {
        await t.test('sealed service line ' + (marker === LOCKED_DATA_PLACEHOLDER ? 'current' : 'legacy'), () => {
            const before = read(), written = changes();
            const items = whole.items.map(item => item.kind === 'service'
                ? { ...item, values: { ...item.values, lineItems: [{ serviceName: marker }] } } : item);
            const item = items.find(item => item.kind === 'service')!;
            assert.throws(() => applyAgentVisit(request, fixture.session, { ...whole, items }), /AGENT_APPLICATION_DENIED/);
            assert.throws(() => decideAgentVisitItem(request, fixture.session, {
                visitId: whole.visitId, cassetteRevision: whole.cassetteRevision, decision: 'keep',
                patientId: whole.patientId, expectedVersion: whole.expectedVersion, item,
            }), /AGENT_APPLICATION_DENIED/);
            assert.deepEqual(read(), before);
            assert.equal(changes(), written);
        });
    }
});

test('an agent visit never overwrites encrypted diagnoses or exemptions the client has not read', async t => {
    applyAgentVisit(request, fixture.session, (await visit()).whole());
    const f = await visit(), whole = f.whole();
    const changes = () => database.prepare('SELECT total_changes()').pluck().get();
    for (const kind of ['diagnosis', 'exemption'] as const) {
        const item = whole.items.find(value => value.kind === kind)!;
        const field = kind === 'diagnosis' ? 'diagnoses' : 'exemptions';
        const refusals = [[undefined, 'READ_PROOF_CLIENT_OUTDATED'], [{ 'x-mediflow-read-proofs': '' }, 'READ_PROOF_MISMATCH'],
            [{ 'x-mediflow-read-proofs': digest(Object.values(item.values)[0]) }, 'READ_PROOF_MISMATCH']] as const;
        for (const [headers, code] of refusals) {
            await t.test(kind + ' ' + code + ' ' + JSON.stringify(headers ?? null), () => {
                const before = snapshot(), written = changes();
                const refused = (name: string) => (error: unknown) => error instanceof AgentApplicationDenied && error.status === 409
                    && error.refusal?.code === code && error.refusal.field === name;
                assert.throws(() => applyAgentVisit(unproven(headers), fixture.session, whole), refused('diagnoses'));
                assert.throws(() => decideAgentVisitItem(unproven(headers), fixture.session, { visitId: whole.visitId, cassetteRevision: whole.cassetteRevision,
                    decision: 'keep', patientId: whole.patientId, expectedVersion: whole.expectedVersion, item }), refused(field));
                assert.deepEqual(snapshot(), before);
                assert.equal(changes(), written);
            });
        }
    }
    assert.equal(applyAgentVisit(request, fixture.session, whole).status, 'applied');
});

test('one explicit review commits all structured proposals, service lines and proposer audit atomically', async () => {
    const f = await visit();
    assert.ok(readAgentCassetteIndex(database, fixture.session.userId, null).visits.some(row => row.id === f.id));
    const before = snapshot(), input = f.whole();
    const receipt = applyAgentVisit(request, fixture.session, input);
    const after = snapshot();
    assert.deepEqual(added(after, before), [2, 2, 1, 1, 2, 0]);
    assert.equal((after[0].at(-1) as { recorded_by: string }).recorded_by, 'Medico Sintetico');
    assert.equal(agentAppliedItemIds(f.id).length, 9);
    assert.ok(!readAgentCassetteIndex(database, fixture.session.userId, null).visits.some(row => row.id === f.id));
    assert.equal(readAgentCassette(database, f.id, fixture.session.userId)?.id, f.id);
    const audit = database.prepare("SELECT * FROM audit_events WHERE event_id=?").get(receipt.eventId) as Record<string, unknown>;
    assert.equal(audit.actor_ref, fixture.session.userId);
    assert.equal(audit.proposer_ref, f.principal.agentRef);
    assert.equal(audit.mandate_ref, f.mandate.id);
    assert.equal(audit.source_surface, 'agent');
    assert.equal(audit.model_provider, 'local');
    assert.deepEqual(canonicalizeBackupAuditRows(JSON.parse(JSON.stringify(readBackupAuditRows(database)))), readBackupAuditRows(database));
    assert.equal(applyAgentVisit(request, fixture.session, input).eventId, receipt.eventId);
    assert.deepEqual(snapshot(), after);
});

const observations = (patientId: string) => database.prepare('SELECT id, value FROM observations WHERE patient_id=?').all(patientId).map(row => {
    assert.ok(row && typeof row === 'object' && 'id' in row && typeof row.id === 'string' && 'value' in row && typeof row.value === 'string');
    return { id: row.id, value: row.value };
});
async function examVisit() {
    const f = await visit('local', false, 'exam'), whole = f.whole();
    const exam = whole.items.find(item => item.kind === 'observation') ?? assert.fail('missing exam');
    const rest = whole.items.filter(item => item !== exam);
    const single = (decision: 'keep' | 'correct', patientId: string, expectedVersion: number, item = exam) => decideAgentVisitItem(request, fixture.session,
        { visitId: f.id, cassetteRevision: whole.cassetteRevision, patientId, expectedVersion, decision, item });
    return { f, whole, exam, rest, single };
}
const keepAll = (items: readonly { id: string }[], decision: 'keep' | 'correct' = 'keep') => items.map(({ id }) => ({ itemId: id, decision }));

test('R2, esami: nessuna forma di gruppo scrive un esame, e il rifiuto non lascia scheda, righe o audit', async () => {
    const ambulatoryId = 'synthetic-exam-clinic';
    database.prepare('INSERT INTO ambulatories (id, name) VALUES (?, ?)').run(ambulatoryId, 'Ambulatorio sintetico');
    const { f, whole, exam, rest } = await examVisit();
    const newPatient = { ambulatoryId, taxCode: demoIdentifier(12), firstName: 'Qax', lastName: 'Sintetica', birthDate: null };
    const created = { ...whole, patientId: f.id, expectedVersion: 1, newPatient };
    const group = () => ({ applicationId: randomUUID(), deferredItemIds: [] });
    const forms = {
        'client precedente senza decisioni': whole,
        'decisioni keep generate per ogni voce': { ...whole, ...group(), decisions: keepAll(whole.items) },
        'keep dichiarato sul solo esame': { ...whole, ...group(), decisions: keepAll([exam]) },
        'correct dichiarato sul solo esame': { ...whole, ...group(), decisions: keepAll([exam], 'correct') },
        'solo esame con le altre voci rimandate': { ...whole, ...group(), items: [exam], deferredItemIds: rest.map(item => item.id) },
        'scheda nuova senza decisioni': created,
        'scheda nuova con keep per ogni voce': { ...created, decisions: keepAll(whole.items) },
        'scheda nuova con correct sull’esame': { ...created, ...group(), decisions: keepAll([exam], 'correct') },
    };
    const before = snapshot(), written = database.prepare('SELECT total_changes()').pluck().get();
    for (const [form, input] of Object.entries(forms)) {
        assert.throws(() => applyAgentVisit(request, fixture.session, input, ambulatoryId),
            (error: unknown) => error instanceof AgentApplicationDenied && error.status === 409, form);
        assert.deepEqual(snapshot(), before, form);
        assert.equal(database.prepare('SELECT total_changes()').pluck().get(), written, form);
    }
    const { plan, grant } = await nativeApproval(f);
    assert.throws(() => applyConfirmedAgentVisit(request, fixture.session, plan, grant), /AGENT_APPLICATION_DENIED/);
    assert.deepEqual(snapshot(), before);
    assert.deepEqual(await ask(f.token, f.id), { status: 'waiting', outcome: counts('in_attesa', 0, 0, 0, whole.items.length) });
    assert.equal(applyAgentVisit(request, fixture.session, { ...created, applicationId: randomUUID(), items: rest, deferredItemIds: [exam.id] }, ambulatoryId).status, 'applied');
});

for (const decision of ['keep', 'correct', 'discard'] as const) test('R2, esami: il gruppo entra senza l’esame, che resta in attesa e si decide da solo: ' + decision, async () => {
    const { f, whole, exam, rest, single } = await examVisit();
    const input = { ...whole, applicationId: randomUUID(), items: rest, deferredItemIds: [exam.id] }, before = snapshot();
    const receipt = applyAgentVisit(request, fixture.session, input);
    assert.deepEqual(added(snapshot(), before), [2, 2, 1, 1, 2, 0]);
    assert.deepEqual((await ask(f.token, f.id)).outcome, counts('parziale', rest.length, 0, 0, 1));
    const grouped = snapshot();
    assert.deepEqual(applyAgentVisit(request, fixture.session, input), receipt);
    assert.throws(() => applyAgentVisit(request, fixture.session, { ...whole, expectedVersion: receipt.patientVersion, items: [exam] }), /AGENT_APPLICATION_DENIED/);
    assert.deepEqual(snapshot(), grouped);
    if (decision === 'discard') decideAgentVisitItem(request, fixture.session, { visitId: f.id, cassetteRevision: whole.cassetteRevision, decision, itemId: exam.id, kind: exam.kind });
    else single(decision, fixture.patientId, receipt.patientVersion, decision === 'correct' ? { ...exam, values: { ...exam.values, value: '2' } } : exam);
    assert.deepEqual(observations(fixture.patientId).filter(row => row.id === exam.id),
        decision === 'discard' ? [] : [{ id: exam.id, value: decision === 'correct' ? '2' : '1' }]);
    assert.deepEqual((await ask(f.token, f.id)).outcome, counts('registrata', rest.length + Number(decision !== 'discard'), Number(decision === 'correct'), Number(decision === 'discard'), 0));
});

test('R2, esami: un gruppo con esame già registrato in passato si riconosce senza riscrivere, uno diverso no', async () => {
    const { f, whole, exam, rest, single } = await examVisit();
    const group = applyAgentVisit(request, fixture.session, { ...whole, applicationId: randomUUID(), items: rest, deferredItemIds: [exam.id] });
    const { patientVersion } = single('keep', fixture.patientId, group.patientVersion);
    assert.ok(patientVersion);
    const eventId = dbServer.transaction(tx => writeAuditEventInTransaction(tx, { eventType: 'agent.visit.applied', outcome: 'success', actorType: 'user', actorRef: fixture.session.userId,
        sourceSurface: 'agent', archiveGeneration: f.generation, requestId: 'review:' + whole.patientId, subjectType: 'agent_operation', subjectRef: f.id,
        agentProvenance: { proposerRef: f.principal.agentRef, mandateRef: f.mandate.id, modelProvider: 'local' },
        redactedMetadata: { reasonCode: digest(JSON.stringify(reviewedAgentApplicationSchema.parse(whole))), resourceVersion: patientVersion, counts: whole.items.length, flags: ['review', 'cassette_complete'] } }));
    const past = snapshot(), receipt = applyAgentVisit(request, fixture.session, whole);
    assert.deepEqual([receipt.eventId, receipt.itemCount, receipt.patientVersion], [eventId, whole.items.length, patientVersion]);
    assert.throws(() => applyAgentVisit(request, fixture.session, { ...whole, items: [...rest, { ...exam, values: { ...exam.values, value: '9' } }] }), /AGENT_APPLICATION_DENIED/);
    assert.deepEqual(snapshot(), past);
});

test('R2, esami: scheda nuova con l’esame rimandato o scartato, poi il gesto sulla singola voce', async () => {
    const ambulatoryId = 'synthetic-exam-new-chart';
    database.prepare('INSERT INTO ambulatories (id, name) VALUES (?, ?)').run(ambulatoryId, 'Ambulatorio sintetico');
    for (const [discard, taxCode] of [[false, demoIdentifier(13)], [true, demoIdentifier(14)]] as const) {
        const { f, whole, exam, rest, single } = await examVisit();
        const newPatient = { ambulatoryId, taxCode, firstName: discard ? 'Qax' : 'Zud', lastName: 'Sintetica', birthDate: null };
        const receipt = applyAgentVisit(request, fixture.session, { ...whole, patientId: f.id, expectedVersion: 1, newPatient, items: rest,
            ...(discard ? { decisions: [{ itemId: exam.id, decision: 'discard' }] } : { applicationId: randomUUID(), deferredItemIds: [exam.id] }) }, ambulatoryId);
        assert.deepEqual(observations(f.id), []);
        assert.equal(readAgentCassetteIndex(database, fixture.session.userId, null).visits.some(row => row.id === f.id), !discard);
        if (discard) continue;
        assert.equal(single('keep', f.id, receipt.patientVersion).visitState, 'applied');
        assert.deepEqual(observations(f.id), [{ id: exam.id, value: '1' }]);
    }
});

test('review before the corrected deposit closes prevents the replacement; review after it closes writes nothing', async () => {
    const reviewedFirst = await visit(), lateCorrection = reviewedFirst.prepareCorrection();
    assert.equal(applyAgentVisit(request, fixture.session, reviewedFirst.whole()).status, 'applied');
    const afterReview = snapshot();
    assert.throws(lateCorrection.close, /AGENT_CASSETTE_DENIED/);
    assert.throws(reviewedFirst.prepareCorrection, /AGENT_CASSETTE_DENIED/);
    assert.equal(readAgentCassette(database, lateCorrection.replacement, fixture.session.userId), undefined);
    assert.deepEqual(snapshot(), afterReview);

    const replacedFirst = await visit(), oldPlan = replacedFirst.whole(), correction = replacedFirst.prepareCorrection();
    assert.equal(correction.close().status, 'closed');
    const afterCorrection = snapshot();
    assert.throws(() => applyAgentVisit(request, fixture.session, oldPlan), /AGENT_APPLICATION_DENIED/);
    assert.deepEqual(snapshot(), afterCorrection);
});
test('a closed deposit survives expiry and revocation of its mandate with its original audit provenance', async () => {
    const f = await visit('local', false, 'all', Date.now() - 86400000);
    const stale = { ...f.whole(), expectedVersion: version() - 1 };
    const before = snapshot();
    assert.throws(() => applyAgentVisit(request, fixture.session, stale), /AGENT_APPLICATION_DENIED/);
    assert.deepEqual(snapshot(), before);
    assert.ok(readAgentCassetteIndex(database, fixture.session.userId, null).visits.some(row => row.id === f.id));
    createAgentMandateStore(database).revoke(f.mandate.id, fixture.session.userId, f.mandate.archiveGeneration);
    const input = f.whole();
    const receipt = applyAgentVisit(request, fixture.session, input);
    assert.equal(receipt.status, 'applied');
    const after = snapshot();
    assert.deepEqual(database.prepare('SELECT actor_ref, proposer_ref, mandate_ref FROM audit_events WHERE event_id=?').get(receipt.eventId),
        { actor_ref: fixture.session.userId, proposer_ref: f.principal.agentRef, mandate_ref: f.mandate.id });
    assert.equal(applyAgentVisit(request, fixture.session, input).eventId, receipt.eventId);
    assert.deepEqual(snapshot(), after);
});

test('application requires a closed audit receipt, a current admin session and authority at closure', async () => {
    const f = await visit();
    const before = snapshot();
    for (const session of [{ ...fixture.session, role: 'viewer' as const }, { ...fixture.session, expiresAt: Date.now() - 1 },
        { ...fixture.session, id: 'synthetic-unbound-session' }]) {
        assert.throws(() => applyAgentVisit(request, session, f.whole()), /AGENT_APPLICATION_DENIED/);
    }
    assert.deepEqual(snapshot(), before);
    database.prepare('UPDATE agent_clients SET revoked_at=? WHERE id=?').run(f.mandate.createdAt - 1, f.principal.agentRef);
    assert.throws(() => applyAgentVisit(request, fixture.session, f.whole()), /AGENT_APPLICATION_DENIED/);
    const unaudited = await visit();
    const otherId = randomUUID();
    database.prepare('UPDATE agent_cassettes SET id=? WHERE id=?').run(otherId, unaudited.id);
    const after = snapshot();
    assert.throws(() => applyAgentVisit(request, fixture.session, { ...unaudited.whole(), visitId: otherId }), /AGENT_APPLICATION_DENIED/);
    assert.deepEqual(snapshot(), after);
});

test('failure of every audit position rolls back the whole review and its consumption receipts', async () => {
    const f = await visit();
    const input = f.whole(), before = snapshot(), expectedAuditCount = 21;
    const withFault = (offset: number, timing: 'BEFORE' | 'AFTER', apply: () => unknown) => {
        const count = (database.prepare('SELECT count(*) AS n FROM audit_events').get() as { n: number }).n + offset;
        database.exec(`CREATE TRIGGER synthetic_application_audit_fault ${timing} INSERT ON audit_events WHEN (SELECT count(*) FROM audit_events)=${count + Number(timing === 'AFTER')} BEGIN SELECT RAISE(ABORT, 'SYNTHETIC_APPLICATION_AUDIT_FAULT'); END`);
        try { return apply(); } finally { database.exec('DROP TRIGGER synthetic_application_audit_fault'); }
    };
    for (let offset = 0; offset < expectedAuditCount; offset++) {
        for (const timing of ['BEFORE', 'AFTER'] as const) {
            withFault(offset, timing, () => assert.throws(() => applyAgentVisit(request, fixture.session, input), /SYNTHETIC_APPLICATION_AUDIT_FAULT/));
            assert.deepEqual(snapshot(), before);
            assert.deepEqual(agentAppliedItemIds(f.id), []);
        }
    }
    assert.equal(withFault(expectedAuditCount, 'BEFORE', () => applyAgentVisit(request, fixture.session, input).status), 'applied');
});

async function nativeApproval(f: Awaited<ReturnType<typeof visit>>) {
    const { createVisitConfirmationChallenge } = await import('./agent-visit-confirmation-proof');
    const plan = agentApplicationSchema.parse(f.whole());
    const reference = randomUUID();
    const keys = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
    const jwk = keys.publicKey.export({ format: 'jwk' });
    const publicKey = Buffer.concat([Buffer.of(4), Buffer.from(jwk.x!, 'base64url'), Buffer.from(jwk.y!, 'base64url')]).toString('base64');
    const binding = { reference, ...f.principal, sessionId: fixture.session.id, visitId: plan.visitId, revision: plan.cassetteRevision,
        patientId: plan.patientId, patientVersion: plan.expectedVersion, patientState: agentConfirmationPatientState(plan.patientId, plan.expectedVersion),
        fiscalCode: 'SYNTHETICXX11A11', expiresAt: Date.now() + 60_000 };
    const presentation = Buffer.from('synthetic ciphertext representation').toString('base64');
    const challenge = createVisitConfirmationChallenge(binding, plan, presentation, publicKey);
    const policy = 'biometrics-or-companion' as const;
    const proof = { policy, signature: sign('sha256', Buffer.from(challenge.bytes + '\n' + policy),
        { key: keys.privateKey, dsaEncoding: 'ieee-p1363' }).toString('base64') };
    return { createVisitConfirmationChallenge, plan, reference, publicKey, binding, presentation, policy, proof, grant: { challenge, proof, assertLive() {} } };
}

test('native approval commits and audits exactly one plan, and a valid proof cannot be reused or moved', async () => {
    assert.equal(typeof applyConfirmedAgentVisit, 'function');
    const f = await visit(), stranger = await visit();
    const { createVisitConfirmationChallenge, plan, reference, publicKey, binding, presentation, policy, proof, grant } = await nativeApproval(f);
    const before = snapshot();
    assert.throws(() => applyConfirmedAgentVisit(request, fixture.session, { ...plan, applicationId: randomUUID(),
        deferredItemIds: [plan.items[0]!.id], items: plan.items.slice(1) }, grant), /AGENT_APPLICATION_DENIED/);
    assert.throws(() => applyConfirmedAgentVisit(request, fixture.session, plan, { ...grant, proof: { policy, signature: '' } }));
    assert.throws(() => applyConfirmedAgentVisit(request, fixture.session, { ...plan, items: plan.items.toReversed() }, grant));
    assert.throws(() => applyConfirmedAgentVisit(request, fixture.session, plan, { ...grant,
        challenge: createVisitConfirmationChallenge({ ...binding, reference: randomUUID() }, plan, presentation, publicKey) }));
    assert.throws(() => applyConfirmedAgentVisit(request, fixture.session, plan, { ...grant,
        assertLive() { throw new Error('DISCONNECTED_SYNTHETIC_PEER'); } }), /DISCONNECTED_SYNTHETIC_PEER/);
    const rollbackProbe = database.transaction(() => {
        database.prepare('UPDATE agent_clients SET revoked_at=? WHERE id=?').run(Date.now(), f.principal.agentRef);
        assert.throws(() => applyConfirmedAgentVisit(request, fixture.session, plan, grant), /AGENT_APPLICATION_DENIED/);
        throw new Error('SYNTHETIC_PROBE_COMPLETE');
    });
    assert.throws(rollbackProbe, /SYNTHETIC_PROBE_COMPLETE/);
    assert.deepEqual(snapshot(), before);
    assert.deepEqual(await ask(f.token, reference), unverified);

    const result = applyConfirmedAgentVisit(request, fixture.session, plan, grant);
    const after = snapshot();
    assert.deepEqual(added(after, before), [2, 2, 1, 1, 2, 0]);
    for (const id of [reference, f.id]) assert.deepEqual(await ask(f.token, id),
        { status: 'applied', outcome: counts('registrata', 9, 0, 0, 0) });
    assert.deepEqual(await ask(stranger.token, reference), unverified);
    const record = database.prepare('SELECT * FROM audit_events WHERE event_id=?').get(result.eventId) as Record<string, string>;
    assert.equal(record.actor_type, 'user');
    assert.equal(record.actor_ref, fixture.session.userId);
    assert.equal(record.proposer_ref, f.principal.agentRef);
    assert.equal(record.mandate_ref, f.mandate.id);
    assert.equal(record.model_provider, f.principal.modelProvider);
    assert.equal(record.request_id, reference);
    assert.ok(JSON.parse(record.redacted_metadata).flags.includes('confirmation:codex-macos'));
    assert.ok(JSON.parse(record.redacted_metadata).flags.includes('policy:biometrics-or-companion'));
    assert.ok(!record.redacted_metadata.includes(proof.signature));
    assert.throws(() => applyConfirmedAgentVisit(request, fixture.session, plan, grant));
    assert.deepEqual(snapshot(), after);
});

test('a note-only visit and the named new chart commit together within the reviewed ambulatory', async () => {
    const f = await visit('local', false, 'note');
    const ambulatoryId = 'synthetic-visit-clinic';
    const other = 'synthetic-other-clinic';
    database.prepare('INSERT INTO ambulatories (id, name) VALUES (?, ?)').run(ambulatoryId, 'Ambulatorio sintetico');
    database.prepare('INSERT INTO ambulatories (id, name) VALUES (?, ?)').run(other, 'Altro ambulatorio sintetico');
    const newPatient = { ambulatoryId, taxCode: demoIdentifier(7), firstName: 'XALPHÀ', lastName: 'DeXset', birthDate: '1980-01-01' };
    const plan = { ...f.whole(), patientId: f.id, expectedVersion: 1, newPatient };
    const before = snapshot();
    for (const [input, scope] of [[plan, other], [{ ...plan, patientId: fixture.patientId }, ambulatoryId],
        [{ ...plan, newPatient: { ...newPatient, firstName: '  ' } }, ambulatoryId],
        [{ ...plan, newPatient: { ...newPatient, birthDate: '1980-02-01' } }, ambulatoryId]] as const) {
        assert.throws(() => applyAgentVisit(request, fixture.session, input, scope), /AGENT_APPLICATION_DENIED/);
        assert.deepEqual(snapshot(), before);
    }
    database.exec("CREATE TRIGGER synthetic_new_patient_audit_fault BEFORE INSERT ON audit_events WHEN NEW.event_type='agent.visit.applied' BEGIN SELECT RAISE(ABORT, 'SYNTHETIC_NEW_PATIENT_AUDIT_FAULT'); END");
    try {
        assert.throws(() => applyAgentVisit(request, fixture.session, plan, ambulatoryId), /SYNTHETIC_NEW_PATIENT_AUDIT_FAULT/);
        assert.deepEqual(snapshot(), before);
        assert.deepEqual(agentAppliedItemIds(f.id), []);
    } finally {
        database.exec('DROP TRIGGER synthetic_new_patient_audit_fault');
    }
    const receipt = applyAgentVisit(request, fixture.session, plan, ambulatoryId);
    const updated = snapshot();
    assert.equal(receipt.status, 'applied');
    assert.deepEqual(added(updated, before), [1, 0, 0, 0, 0, 0]);
    assert.deepEqual(database.prepare('SELECT first_name, last_name, tax_code FROM patients WHERE id=?').get(f.id),
        { first_name: 'Xalphà', last_name: 'DeXset', tax_code: newPatient.taxCode });
    const membership = database.prepare('SELECT ambulatory_id AS id FROM patients_to_ambulatories WHERE patient_id = ?').all(f.id);
    assert.deepEqual(membership, [{ id: ambulatoryId }]);
    assert.equal(applyAgentVisit(request, fixture.session, plan, ambulatoryId).eventId, receipt.eventId);
    const duplicate = await visit('local', false, 'transcription'), duplicatePlan = { ...duplicate.whole(), patientId: duplicate.id, expectedVersion: 1, newPatient };
    const beforeDuplicate = snapshot();
    assert.throws(() => applyAgentVisit(request, fixture.session, duplicatePlan, ambulatoryId), /AGENT_APPLICATION_DENIED/);
    assert.deepEqual(snapshot(), beforeDuplicate);
    const namesakePlan = { ...duplicatePlan, newPatient: { ...newPatient, taxCode: demoIdentifier(11), birthDate: null } };
    assert.throws(() => applyAgentVisit(request, fixture.session, namesakePlan, ambulatoryId), { refusal: { code: 'PATIENT_NAMESAKE_REVIEW_REQUIRED',
        error: 'C’è già una scheda con un nome simile. Controllala prima di crearne una nuova.', namesakes: [namesake(f.id)] } });
    assert.deepEqual(snapshot(), beforeDuplicate);
    assert.equal(applyAgentVisit(request, fixture.session, { ...namesakePlan, newPatient: { ...namesakePlan.newPatient, namesakes: [f.id + ':' + namesake(f.id)?.version] } }, ambulatoryId).status, 'applied');
});

test('senza codice la nuova scheda pretende la nascita, esatta o stimata, e un codice scritto a metà non diventa «senza codice»', async () => {
    const ambulatoryId = 'synthetic-uncoded-clinic';
    database.prepare('INSERT INTO ambulatories (id, name) VALUES (?, ?)').run(ambulatoryId, ambulatoryId);
    const base = { ambulatoryId, taxCode: '', firstName: 'Qarr', lastName: 'Zëntry', birthDate: null };
    for (const [fields, stored] of [[{ birthDate: '1950-03-03' }, [Date.UTC(1950, 2, 3) / 1000, 'exact', null]], [{ lastName: 'Zvariant', birthYear: 1950 }, [null, 'estimated', 1950]]] as const) {
        const f = await visit('local', false, 'note'), plan = (newPatient: object) => ({ ...f.whole(), patientId: f.id, expectedVersion: 1, newPatient: { ...base, ...fields, ...newPatient } });
        const before = snapshot();
        for (const wrong of [{ birthDate: null, birthYear: undefined }, { birthDate: '1950-03-03', birthYear: 1950 }, { birthDate: '1950-02-31', birthYear: undefined }, { birthDate: '2999-01-01', birthYear: undefined },
            { birthDate: null, birthYear: 0 }, { birthDate: null, birthYear: 1500 }, { birthDate: null, birthYear: 2999 }, { taxCode: 'ZCSXDM' }, { taxCode: demoIdentifier(6) }, { lastName: ' ' }])
            assert.throws(() => applyAgentVisit(request, fixture.session, plan(wrong), ambulatoryId), /AGENT_APPLICATION_DENIED/u, JSON.stringify(wrong));
        assert.throws(() => applyAgentVisit(request, fixture.session, { ...plan({}), patientId: randomUUID() }, ambulatoryId), /AGENT_APPLICATION_DENIED/u);
        assert.deepEqual(snapshot(), before);
        const receipt = applyAgentVisit(request, fixture.session, plan({}), ambulatoryId);
        assert.equal(applyAgentVisit(request, fixture.session, plan({}), ambulatoryId).eventId, receipt.eventId);
        const chart = dbServer.select().from(patients).where(eq(patients.id, f.id)).get()!;
        assert.deepEqual([chart.taxCode, chart.identifierType, chart.birthDate && chart.birthDate.getTime() / 1000, chart.birthDatePrecision, chart.birthYear], ['', 'none', ...stored]);
        assert.deepEqual(added(snapshot(), before), [1, 0, 0, 0, 0, 0]);
    }
    const coded = { ambulatoryId, firstName: 'Qax', lastName: 'Sintetica', taxCode: demoIdentifier(7), birthDate: null };
    assert.equal(JSON.stringify(newAgentPatientSchema.parse(coded)), JSON.stringify(coded));
});

function namesake(id: string) {
    return dbServer.select({ id: patients.id, firstName: patients.firstName, lastName: patients.lastName, taxCode: patients.taxCode,
        birthDate: patients.birthDate, birthYear: patients.birthYear, isArchived: patients.isArchived, version: patients.version }).from(patients).where(eq(patients.id, id)).get();
}

test('ogni omonimo dell’ambulatorio ferma la nuova scheda con zero scritture finché il medico non lo ha dichiarato', async () => {
    const here = 'synthetic-namesake-clinic', elsewhere = 'synthetic-namesake-elsewhere';
    for (const id of [here, elsewhere]) database.prepare('INSERT INTO ambulatories (id, name) VALUES (?, ?)').run(id, id);
    const chart = (firstName: string, lastName: string, { taxCode = '', type = 'none', clinic = here, archived = 0, deleted = 0, birthYear = 0 } = {}) => {
        const id = randomUUID();
        database.prepare('INSERT INTO patients (id, first_name, last_name, tax_code, identifier_type, ambulatory_id, is_archived, deleted_at, birth_year) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
            .run(id, firstName, lastName, taxCode, type, clinic, archived, deleted || null, birthYear || null);
        database.prepare('INSERT INTO patients_to_ambulatories (patient_id, ambulatory_id) VALUES (?, ?)').run(id, clinic);
        return id;
    };
    const other = chart('Xdemo', 'Zcase', { clinic: elsewhere });
    chart('Xdemo', 'Zcase', { deleted: 1 });
    chart('Xdata', 'Zsample');
    const f = await visit('local', false, 'note');
    const newPatient = { ambulatoryId: here, taxCode: demoIdentifier(7), firstName: 'Xdemo', lastName: 'Zcase', birthDate: null };
    const plan = { ...f.whole(), patientId: f.id, expectedVersion: 1, newPatient };
    const declared: string[] = [];
    for (const [firstName, lastName, options] of [['Xdemo Xunit', 'Zcase', { birthYear: 1950 }], ['Xdema', 'Zcase', { archived: 1 }],
        ['Xdemo', 'Zcase Zsample', { taxCode: demoIdentifier(11), type: 'cf' }], ['Giamxdemo', 'Zcase', {}]] as const) {
        const id = chart(firstName, lastName, options);
        const before = snapshot();
        assert.throws(() => applyAgentVisit(request, fixture.session, { ...plan, newPatient: { ...newPatient, namesakes: declared } }, here),
            (error: unknown) => {
                assert.ok(error instanceof AgentApplicationDenied);
                assert.equal(error.status, 409);
                assert.deepEqual(error.refusal, { code: 'PATIENT_NAMESAKE_REVIEW_REQUIRED', error: 'C’è già una scheda con un nome simile. Controllala prima di crearne una nuova.',
                    namesakes: [namesake(id)] });
                return true;
            });
        assert.deepEqual(snapshot(), before);
        assert.deepEqual(agentAppliedItemIds(f.id), []);
        declared.push(id + ':1');
    }
    assert.throws(() => applyAgentVisit(request, fixture.session, { ...plan, newPatient: { ...newPatient, namesakes: [other + ':1'] } }, here), { status: 409 });
    const [seen = ''] = declared, chartId = seen.slice(0, -2);
    database.prepare("UPDATE patients SET first_name='Xdemo', birth_year=1980, version=2 WHERE id=?").run(chartId);
    const changed = snapshot();
    assert.throws(() => applyAgentVisit(request, fixture.session, { ...plan, newPatient: { ...newPatient, namesakes: declared } }, here),
        { status: 409, refusal: { code: 'PATIENT_NAMESAKE_REVIEW_REQUIRED', error: 'C’è già una scheda con un nome simile. Controllala prima di crearne una nuova.', namesakes: [namesake(chartId)] } });
    assert.deepEqual(snapshot(), changed);
    declared.push(chartId + ':2');
    assert.equal(applyAgentVisit(request, fixture.session, { ...plan, newPatient: { ...newPatient, namesakes: declared } }, here).status, 'applied');
    assert.deepEqual(database.prepare('SELECT first_name AS name FROM patients WHERE id=?').get(f.id), { name: 'Xdemo' });
});

test('a new chart commits the retained and discarded decisions together, or rolls all of them back', async () => {
    const f = await visit();
    const ambulatoryId = 'synthetic-visit-decisions-clinic';
    database.prepare('INSERT INTO ambulatories (id, name) VALUES (?, ?)').run(ambulatoryId, 'Ambulatorio sintetico');
    const newPatient = { ambulatoryId, taxCode: demoIdentifier(108), firstName: 'Qax', lastName: 'Sintetica', birthDate: null };
    const whole = f.whole();
    const items = whole.items.filter(item => item.kind === 'note' || item.kind === 'therapy');
    const omitted = whole.items.filter(item => item.kind !== 'note' && item.kind !== 'therapy');
    const decisions = whole.items.map(({ id, kind }) => ({ itemId: id, decision: kind === 'note' ? 'keep' : kind === 'therapy' ? 'correct' : 'discard' }));
    const plan = { ...whole, patientId: f.id, expectedVersion: 1, newPatient, items, decisions };
    const before = snapshot();
    for (const denied of [
        { ...plan, decisions: decisions.slice(1, -1) },
        { ...plan, decisions: [...decisions, decisions[0]] },
        { ...plan, decisions: [...decisions.slice(0, -1), { itemId: randomUUID(), decision: 'discard' }] },
        { ...plan, items: items.filter(item => item.kind === 'therapy'), decisions: decisions.map(decision => decision.decision === 'keep'
            ? { ...decision, decision: 'discard' } : decision) },
        { ...whole, decisions: [{ itemId: whole.items[0]!.id, decision: 'correct' }] },
    ]) {
        assert.throws(() => applyAgentVisit(request, fixture.session, denied, ambulatoryId), /AGENT_APPLICATION_DENIED/);
        assert.deepEqual(snapshot(), before);
    }
    const apply = () => applyAgentVisit(request, fixture.session, plan, ambulatoryId);
    database.exec("CREATE TRIGGER synthetic_discard_audit_fault BEFORE INSERT ON audit_events WHEN NEW.event_type='agent.item.discarded' BEGIN SELECT RAISE(ABORT, 'SYNTHETIC_DISCARD_AUDIT_FAULT'); END");
    try {
        assert.throws(apply, /SYNTHETIC_DISCARD_AUDIT_FAULT/);
        assert.deepEqual(snapshot(), before);
    } finally { database.exec('DROP TRIGGER synthetic_discard_audit_fault'); }

    const receipt = apply(), after = snapshot();
    assert.equal(receipt.itemCount, 2);
    assert.equal(receipt.discardedItemCount, omitted.length);
    assert.deepEqual(added(after, before), [1, 0, 1, 0, 0, 0]);
    assert.equal((after[6]?.length ?? 0) - (before[6]?.length ?? 0), 1);
    assert.equal((after[8]?.length ?? 0) - (before[8]?.length ?? 0), 1);
    assert.deepEqual(agentDiscardedItemIds(f.id).sort(), omitted.map(item => item.id).sort());
    assert.deepEqual(agentCorrectedItemIds(f.id), [items[1]!.id]);
    assert.equal(readAgentCassetteIndex(database, fixture.session.userId, null).visits.some(row => row.id === f.id), false);
    assert.deepEqual(apply(), receipt);
    assert.throws(() => discardAgentVisit(fixture.session, { visitId: f.id, cassetteRevision: whole.cassetteRevision, decision: 'discard_visit' }));
    assert.deepEqual(snapshot(), after);
});

test('discarding a visit closes only its pending items and denies a later clinical write', async () => {
    const f = await visit(), whole = f.whole();
    const kept = whole.items[0]!;
    decideAgentVisitItem(request, fixture.session, { visitId: f.id, cassetteRevision: whole.cassetteRevision, decision: 'keep',
        item: kept, patientId: whole.patientId, expectedVersion: whole.expectedVersion });
    const confirmed = { visitId: f.id, cassetteRevision: whole.cassetteRevision, decision: 'discard_visit' };
    const before = snapshot();
    assert.throws(() => discardAgentVisit(fixture.session, { ...confirmed, cassetteRevision: whole.cassetteRevision - 1 }), /AGENT_APPLICATION_DENIED/);
    assert.throws(() => discardAgentVisit({ ...fixture.session, role: 'viewer' }, confirmed), /AGENT_APPLICATION_DENIED/);
    assert.throws(() => discardAgentVisit({ ...fixture.session, userId: 'synthetic-other-actor' }, confirmed), /AGENT_APPLICATION_DENIED/);
    assert.deepEqual(snapshot(), before);

    database.exec("CREATE TRIGGER synthetic_visit_discard_fault BEFORE INSERT ON audit_events WHEN NEW.event_type='agent.visit.discarded' BEGIN SELECT RAISE(ABORT, 'SYNTHETIC_VISIT_DISCARD_FAULT'); END");
    try {
        assert.throws(() => discardAgentVisit(fixture.session, confirmed), /SYNTHETIC_VISIT_DISCARD_FAULT/);
        assert.deepEqual(snapshot(), before);
    } finally { database.exec('DROP TRIGGER synthetic_visit_discard_fault'); }

    database.prepare('UPDATE agent_clients SET revoked_at=? WHERE id=?').run(Date.now(), f.principal.agentRef);
    const receipt = discardAgentVisit(fixture.session, confirmed), after = snapshot();
    assert.deepEqual(added(after, before), [0, 0, 0, 0, 0, 0]);
    assert.deepEqual(after[6], before[6]);
    assert.deepEqual(agentAppliedItemIds(f.id), [kept.id]);
    assert.equal(agentDiscardedItemIds(f.id).length, whole.items.length - 1);
    assert.deepEqual(database.prepare('SELECT event_type AS type, actor_ref AS actor, mandate_ref AS mandate FROM audit_events WHERE event_id=?')
        .get(receipt.eventId), { type: 'agent.visit.discarded', actor: fixture.session.userId, mandate: f.mandate.id });
    assert.equal(readAgentCassetteIndex(database, fixture.session.userId, null).visits.some(row => row.id === f.id), false);
    assert.throws(() => applyAgentVisit(request, fixture.session, { ...whole, expectedVersion: version(), items: whole.items.slice(1) }), /AGENT_APPLICATION_DENIED/);
    assert.deepEqual(discardAgentVisit(fixture.session, confirmed), receipt);
    assert.deepEqual(snapshot(), after);
});

test('discard wins against a delayed close of the same open visit', async () => {
    const f = await visit('local', false, 'open');
    const { cassetteRevision } = f.whole();
    const receipt = discardAgentVisit(fixture.session, { visitId: f.id, cassetteRevision, decision: 'discard_visit' });
    const after = snapshot();
    assert.throws(f.close, /AGENT_CASSETTE_DENIED/);
    assert.deepEqual(snapshot(), after);
    assert.equal(readAgentCassetteIndex(database, fixture.session.userId, null).visits.some(row => row.id === f.id), false);
    assert.equal(discardAgentVisit(fixture.session, { visitId: f.id, cassetteRevision, decision: 'discard_visit' }).eventId, receipt.eventId);
});

test('natural expiry preserves explicit review of a closed deposit without restoring agent writes', async () => {
    for (const channel of ['whole', 'item'] as const) {
        const f = await visit('local', false, 'note', Date.now() - 86400000);
        const input = f.whole(), note = input.items[0]!;
        const sealed = readAgentCassette(database, f.id, fixture.session.userId)!;
        assert.equal(sealed.status, 'closed');
        assert.ok(sealed.modifiedAt < f.mandate.expiresAt && f.mandate.expiresAt <= Date.now());
        assert.equal(f.mandate.revokedAt, null);
        const store = createAgentCassetteStore(database);
        const itemId = randomUUID(), bytes = new TextEncoder().encode(JSON.stringify({ text: 'synthetic late note' }));
        const deposit = { id: itemId, kind: 'note', documentHash: null, byteLength: bytes.length,
            envelope: sealAgentItemNode(f.mandate.publicKey, { mandateRef: f.mandate.id, visitId: f.id, itemId, kind: 'note' }, bytes) };
        const before = snapshot();
        assert.throws(() => database.transaction(() => store.add(f.principal, f.id, sealed.revision, deposit)).immediate(), /AGENT_MANDATE_DENIED/);
        assert.throws(() => applyAgentVisit(request, fixture.session, { ...input, phase: 'automatic' }), /AGENT_APPLICATION_DENIED/);
        assert.deepEqual(snapshot(), before);
        assert.deepEqual(readAgentCassette(database, f.id, fixture.session.userId), sealed);
        const commit = () => channel === 'whole' ? applyAgentVisit(request, fixture.session, input)
            : decideAgentVisitItem(request, fixture.session, { visitId: f.id, cassetteRevision: sealed.revision,
                decision: 'keep', patientId: fixture.patientId, expectedVersion: version(), item: note });
        assert.doesNotThrow(commit, 'explicit physician review survives natural expiry');
        assert.deepEqual(database.prepare('SELECT patient_id FROM entries WHERE id=?').get(note.id), { patient_id: fixture.patientId });
        assert.deepEqual(database.prepare("SELECT proposer_ref,mandate_ref FROM audit_events WHERE subject_ref=? AND event_type='agent.item.applied'").all(note.id),
            [{ proposer_ref: f.principal.agentRef, mandate_ref: f.mandate.id }]);
        assert.deepEqual(readAgentCassette(database, f.id, fixture.session.userId), sealed);
    }
});

test('disconnect preserves physician review of completed initial and renewed deposits', async () => {
    database.prepare("UPDATE users SET role='admin' WHERE id=?").run(fixture.session.userId);
    for (const credential of ['initial', 'renewed'] as const) {
        const f = await visit('openai', true, 'note', Date.now(), credential);
        assert.ok(f.connection);
        const { registrationToken } = f.connection;
        const actor = fixture.session.userId, agent = f.principal.agentRef;
        const pending = () => pendingAgentVisitCount(database, actor, f.generation, agent);
        assert.equal(pending(), 1);
        assert.equal(pendingAgentVisitCount(database, actor, f.generation, randomUUID()), 0);
        assert.equal(pendingAgentVisitCount(database, 'synthetic-other-owner', f.generation, agent), 0);
        assert.equal(pendingAgentVisitCount(database, actor, randomUUID(), agent), 0);
        f.prepareCorrection();
        assert.equal(pending(), 1);
        assert.throws(() => f.kit.disconnect(actor, f.generation, agent, 0), PendingAgentVisitsChanged);
        assert.equal(f.kit.status(actor).connected, true);
        const closed = readAgentCassette(database, f.id, actor)!;
        const plan = f.whole(), note = plan.items[0]!;
        f.kit.disconnect(actor, f.generation, agent, pending());
        f.registrations.renew(actor, f.generation, randomUUID());
        assert.throws(() => f.registrations.retrieve(registrationToken), /AGENT_MANDATE_DENIED/);
        const visitId = randomUUID();
        const attempt = syntheticLoopbackRequest('http://127.0.0.1/api/agent/v1/visits', { method: 'POST',
            headers: { authorization: 'Bearer ' + f.token } });
        const anchor = sealAgentItemNode(f.mandate.publicKey, { mandateRef: f.mandate.id, visitId, itemId: visitId, kind: 'anchor' }, Buffer.from('synthetic anchor'));
        assert.throws(() => withAuthenticatedAgentTransaction(database, attempt, 'visita.apri', principal =>
            createAgentCassetteStore(database).open(principal, visitId, anchor)), error => error instanceof AgentChannelDenied && error.status === 401);
        assert.equal(readAgentCassette(database, visitId, actor), undefined);
        assert.doesNotThrow(() => applyAgentVisit(request, fixture.session, plan), 'explicit physician review survives disconnect');
        assert.deepEqual(database.prepare('SELECT patient_id FROM entries WHERE id=?').get(note.id), { patient_id: fixture.patientId });
        assert.equal(pending(), 0);
        const event = database.prepare('SELECT count(*) FROM audit_events WHERE actor_ref=? AND proposer_ref=? AND mandate_ref=? AND event_type=? AND outcome=?').pluck();
        for (const [event_type, outcome] of [['agent.cassette.closed', 'success'], ['agent.operation.attempted', 'denied'], ['agent.visit.applied', 'success']]) {
            assert.equal(event.get(actor, agent, f.mandate.id, event_type, outcome), 1, event_type);
        }
        assert.deepEqual(readAgentCassette(database, f.id, actor), closed);
        f.kit.finishDisconnect(agent, f.generation);
    }
});

const attempt = <T>(send: () => T): { value: T } | { denied: number } => {
    try { return { value: send() }; } catch (error) {
        if (error instanceof AgentApplicationDenied) return { denied: error.status };
        throw error;
    }
};

test('CassetteReviewExpiry: scadenza, scollegamento e fine sessione in ogni ordine con gruppo, voce singola e risposta persa', async t => {
    database.exec('SAVEPOINT review_authority');
    t.after(() => { database.exec('ROLLBACK TO review_authority; RELEASE review_authority'); });
    database.prepare("UPDATE users SET role='admin' WHERE id=?").run(fixture.session.userId);
    const f = await visit('openai', true, 'exam', Date.now(), 'initial'), whole = f.whole(), actor = fixture.session.userId;
    const exam = whole.items.find(item => item.kind === 'observation')!, dropped = whole.items.find(item => item.kind === 'service')!;
    const kept = whole.items.filter(item => item !== exam && item !== dropped), sealed = readAgentCassette(database, f.id, actor);
    const start = Date.now();
    let elapsed = 0;
    t.mock.method(Date, 'now', () => start + elapsed);
    type Sent = { input: object; receipt: ReturnType<typeof applyAgentVisit> };
    type State = { expired: boolean; revoked: boolean; ended: boolean; decided: string[]; sent?: Sent };
    const observed: Array<{ expired: boolean; revoked: boolean; ended: boolean; action: 'whole' | 'item' | 'deposit'; admitted: boolean }> = [];
    const reached = new Set<string>();
    const explore = (state: State) => {
        const { expired, revoked, ended, decided, sent } = state, label = JSON.stringify({ expired, revoked, ended, decided });
        if (reached.has(label)) return;
        reached.add(label);
        const session = { ...fixture.session, expiresAt: ended ? Date.now() : Number.MAX_SAFE_INTEGER };
        const authority = { expired, revoked, ended }, stable = snapshot();
        const group = (extra: object) => ({ ...whole, expectedVersion: version(), applicationId: randomUUID(), deferredItemIds: [], ...extra });
        const inside = (run: () => void) => {
            const before = elapsed;
            database.exec('SAVEPOINT step');
            try { run(); } finally { elapsed = before; database.exec('ROLLBACK TO step; RELEASE step'); }
        };
        assert.deepEqual(attempt(() => applyAgentVisit(request, session, group({ items: whole.items }))), { denied: ended ? 403 : 409 }, 'un gruppo non scrive un esame: ' + label);
        if (sent) {
            assert.deepEqual(attempt(() => applyAgentVisit(request, session, sent.input)), ended ? { denied: 403 } : { value: sent.receipt }, 'la ripetizione restituisce la stessa ricevuta: ' + label);
            const { eventId, patientVersion, applicationDigest, itemCount } = sent.receipt;
            assert.deepEqual(incomingVisitDecisions(f.id).applications.filter(proof => proof.applicationDigest === applicationDigest), [{ eventId, patientVersion, applicationDigest, itemCount }], 'la prova della risposta persa resta leggibile: ' + label);
        }
        assert.deepEqual(snapshot(), stable, label);
        assert.deepEqual(readAgentCassette(database, f.id, actor), sealed, label);

        inside(() => {
            const visitId = randomUUID(), anchor = sealAgentItemNode(f.mandate.publicKey, { mandateRef: f.mandate.id, visitId, itemId: visitId, kind: 'anchor' }, Buffer.from('synthetic anchor'));
            const call = syntheticLoopbackRequest('http://127.0.0.1/api/agent/v1/visits', { method: 'POST', headers: { authorization: 'Bearer ' + f.token } });
            const open = () => withAuthenticatedAgentTransaction(database, call, 'visita.apri', principal => createAgentCassetteStore(database).open(principal, visitId, anchor));
            if (expired || revoked) assert.throws(open, (error: unknown) => error instanceof AgentChannelDenied && error.status === 401, 'nessun deposito dopo scadenza o scollegamento: ' + label);
            else open();
            const admitted = Boolean(readAgentCassette(database, visitId, actor));
            assert.equal(admitted, !expired && !revoked, label);
            observed.push({ ...authority, action: 'deposit', admitted });
        });

        const review = (action: 'whole' | 'item', event: string, send: () => Sent | undefined) => inside(() => {
            const answer = attempt(send), admitted = 'value' in answer;
            observed.push({ ...authority, action, admitted });
            assert.deepEqual(admitted ? null : answer, ended ? { denied: 403 } : null, 'la revisione esplicita dipende solo dalla sessione del medico: ' + event + label);
            if (!admitted) return assert.deepEqual(snapshot(), stable, event + label);
            explore({ ...state, decided: [...decided, event], ...(answer.value && { sent: answer.value }) });
        });
        const examDecided = decided.some(event => event !== 'group');
        if (!decided.includes('group')) review('whole', 'group', () => {
            const input = group({ items: kept, deferredItemIds: examDecided ? [] : [exam.id], decisions: [{ itemId: dropped.id, decision: 'discard' }] });
            return { input, receipt: applyAgentVisit(request, session, input) };
        });
        if (!examDecided) for (const decision of ['keep', 'discard'] as const) review('item', decision, () => {
            const target = { visitId: f.id, cassetteRevision: whole.cassetteRevision, decision };
            decideAgentVisitItem(request, session, decision === 'discard' ? { ...target, itemId: exam.id, kind: exam.kind }
                : { ...target, patientId: fixture.patientId, expectedVersion: version(), item: exam });
            return undefined;
        });
        if (!expired) inside(() => { elapsed = f.mandate.expiresAt - start; explore({ ...state, expired: true }); });
        if (!revoked) inside(() => { f.kit.disconnect(actor, f.generation, f.principal.agentRef); explore({ ...state, revoked: true }); });
        if (!ended) explore({ ...state, ended: true });
    };
    explore({ expired: false, revoked: false, ended: false, decided: [] });
    assert.equal(reached.size, 64);
    for (const action of ['whole', 'item'] as const) assert.ok(observed.some(row => row.action === action && row.expired && row.revoked && row.admitted));
});

for (const [name, target] of Object.entries({ nessuna: null, 'gruppo sulla scheda presentata': 'shown', 'gruppo su un’altra scheda': 'other',
    'Tieni sulla scheda presentata': 'shown', 'Tieni su un’altra scheda': 'other', Scarta: null }))
    test('FirstVisitRecipient: decisione arrivata fra presentazione e conferma nativa: ' + name, async t => {
        database.exec('SAVEPOINT first_recipient');
        t.after(() => { database.exec('ROLLBACK TO first_recipient; RELEASE first_recipient'); });
        const shown = fixture.patientId, other = randomUUID();
        dbServer.insert(patients).values({ id: other, firstName: 'Seconda', lastName: 'Sintetica', taxCode: 'SYNTHETIC-' + other }).run();
        const chart = (id: string) => database.prepare<[string], { version: number }>('SELECT * FROM patients WHERE id=?').get(id)!;
        const f = await visit(), whole = f.whole(), [note, ...rest] = whole.items, { plan, grant } = await nativeApproval(f);
        assert.ok(note);
        const group = (patientId: string, items: AgentApplicationInput['items'], deferred: AgentApplicationInput['items'] = []) => {
            const input = { ...whole, patientId, expectedVersion: chart(patientId).version, applicationId: randomUUID(), items, deferredItemIds: deferred.map(item => item.id) };
            return () => applyAgentVisit(request, fixture.session, input);
        };
        const single = (input: object) => () => decideAgentVisitItem(request, fixture.session, { visitId: f.id, cassetteRevision: whole.cassetteRevision, ...input });
        const native = () => applyConfirmedAgentVisit(request, fixture.session, plan, grant);
        const refused = (send: () => unknown, message: string) => {
            const before = snapshot();
            assert.ok('denied' in attempt(send), message);
            assert.deepEqual(snapshot(), before, message);
        };
        const recipients = () => [...new Set(['entries', 'attachments', 'therapies', 'service_prescriptions'].flatMap(table => whole.items.flatMap(({ id }) =>
            database.prepare<[string], string>(`SELECT patient_id FROM ${table} WHERE id=?`).pluck().all(id))))];

        if (name === 'nessuna') {
            const untouched = chart(other);
            assert.equal(native().status, 'applied');
            assert.deepEqual([recipients(), chart(other)], [[shown], untouched]);
            refused(group(other, whole.items), 'dopo la conferma nessuna voce raggiunge un’altra scheda');
            return refused(native, 'la conferma nativa vale una volta');
        }
        const chosen = target === 'other' ? other : shown;
        const decide = name === 'Scarta' ? single({ decision: 'discard', itemId: note.id, kind: note.kind })
            : name.startsWith('Tieni') ? single({ decision: 'keep', patientId: chosen, expectedVersion: chart(chosen).version, item: note }) : group(chosen, [note], rest);
        const receipt = decide();
        refused(native, 'il piano presentato prima della decisione non scrive');
        const settled = snapshot();
        assert.deepEqual(decide(), receipt);
        assert.deepEqual(snapshot(), settled, 'la ripetizione dopo una risposta persa non scrive');
        const recipient = target ? chosen : other, stranger = recipient === shown ? other : shown, untouched = chart(stranger);
        if (target) refused(group(stranger, rest), 'le voci rimaste seguono la prima scheda');
        group(recipient, rest)();
        assert.deepEqual([recipients(), chart(stranger)], [[recipient], untouched]);
        refused(native, 'il piano resta inutilizzabile a visita conclusa');
    });

test('Web: partizione esatta, retry e secondo gruppo della stessa visita', async () => {
    const plan = (await visit()).whole();
    const deferredItemIds = plan.items.slice(3).map(item => item.id);
    const first = { ...plan, applicationId: randomUUID(), items: plan.items.slice(0, 3), deferredItemIds };
    const before = snapshot();
    for (const ids of [[...deferredItemIds, randomUUID()], deferredItemIds.slice(1), [...deferredItemIds, deferredItemIds[0]], [randomUUID(), ...deferredItemIds.slice(1)], [plan.items[0]!.id, ...deferredItemIds.slice(1)]]) {
        assert.throws(() => applyAgentVisit(request, fixture.session, { ...first, deferredItemIds: ids }), /AGENT_APPLICATION_DENIED/);
        assert.deepEqual(snapshot(), before);
    }
    assert.throws(() => applyAgentVisit(request, fixture.session, { ...first, deferredItemIds: undefined }), /AGENT_APPLICATION_DENIED/);
    const receipt = applyAgentVisit(request, fixture.session, first);
    assert.throws(() => applyAgentVisit(request, fixture.session, { ...first, deferredItemIds: deferredItemIds.toReversed() }), /AGENT_APPLICATION_DENIED/);
    assert.throws(() => applyAgentVisit(request, fixture.session, { ...first, expectedVersion: first.expectedVersion + 1 }), /AGENT_APPLICATION_DENIED/);
    assert.equal(agentAppliedItemIds(plan.visitId).length, 3);
    assert.deepEqual(applyAgentVisit(request, fixture.session, first), receipt);
    const foreign = (await visit()).whole();
    const unchanged = snapshot();
    assert.throws(() => applyAgentVisit(request, fixture.session, { ...foreign, applicationId: first.applicationId, deferredItemIds: [] }), /AGENT_APPLICATION_DENIED/);
    assert.deepEqual(snapshot(), unchanged);
    const next = { ...plan, applicationId: first.applicationId, expectedVersion: receipt.patientVersion, items: plan.items.slice(3), deferredItemIds: [] };
    assert.throws(() => applyAgentVisit(request, fixture.session, next), /AGENT_APPLICATION_DENIED/);
    applyAgentVisit(request, fixture.session, { ...next, applicationId: randomUUID() });
    assert.equal(agentAppliedItemIds(plan.visitId).length, plan.items.length);
    assert.deepEqual(applyAgentVisit(request, fixture.session, first), receipt);
});

test('la prova di un gruppo resta legata alla sua richiesta e alla versione scritta, anche dopo altre modifiche', async () => {
    const plan = (await visit('local', false, 'exam')).whole(), proofs = () => incomingVisitDecisions(plan.visitId).applications;
    const requestDigest = (input: object) => digest(JSON.stringify(reviewedAgentApplicationSchema.parse(JSON.parse(JSON.stringify(input)))));
    const groups = [{ ...plan, applicationId: randomUUID(), items: plan.items.slice(0, 2), deferredItemIds: plan.items.slice(2).map(item => item.id) }];
    assert.throws(() => applyAgentVisit(request, fixture.session, { ...groups[0], expectedVersion: plan.expectedVersion + 1 }), /AGENT_APPLICATION_DENIED/);
    assert.deepEqual(proofs(), []);
    const first = applyAgentVisit(request, fixture.session, groups[0]);
    const kept = plan.items.find(item => item.kind === 'observation')!;
    const single = decideAgentVisitItem(request, fixture.session, { visitId: plan.visitId, cassetteRevision: plan.cassetteRevision, patientId: plan.patientId,
        expectedVersion: first.patientVersion, decision: 'keep', item: kept });
    groups.push({ ...plan, expectedVersion: single.patientVersion!, applicationId: randomUUID(), items: plan.items.slice(2).filter(item => item !== kept), deferredItemIds: [] });
    const second = applyAgentVisit(request, fixture.session, groups[1]);
    assert.deepEqual([first.applicationDigest, second.applicationDigest], groups.map(requestDigest));
    const expected = [first, second].map(({ eventId, patientVersion, applicationDigest, itemCount }) => ({ eventId, patientVersion, applicationDigest, itemCount }));
    assert.deepEqual(proofs(), expected);
    assert.ok(first.patientVersion < second.patientVersion);
    database.prepare('UPDATE patients SET version=version+1 WHERE id=?').run(plan.patientId);
    assert.deepEqual(proofs(), expected);
    for (const other of [{ patientId: randomUUID() }, { items: plan.items.slice(0, 1) }, { expectedVersion: plan.expectedVersion + 1 }, { applicationId: randomUUID() }])
        assert.ok(!proofs().some(proof => proof.applicationDigest === requestDigest({ ...groups[0], ...other })));
});

test('scheda nuova in due gruppi e sospensione sulla riga con la versione letta', async () => {
    const f = await visit('local', false, 'all', Date.now(), undefined, 'Farmaco ripetuto'), plan = f.whole();
    const ambulatoryId = 'synthetic-two-groups';
    database.prepare('INSERT INTO ambulatories (id, name) VALUES (?, ?)').run(ambulatoryId, 'Sintetico');
    const newPatient = { ambulatoryId, taxCode: demoIdentifier(124), firstName: 'Qax', lastName: 'Sintetica', birthDate: null };
    const therapy = plan.items.find(row => row.kind === 'therapy')!;
    const first = { ...plan, patientId: f.id, expectedVersion: 1, newPatient, applicationId: randomUUID(), items: [plan.items[0]],
        deferredItemIds: plan.items.slice(1).map(item => item.id) };
    const receipt = applyAgentVisit(request, fixture.session, first, ambulatoryId);
    assert.ok(readAgentCassetteIndex(database, fixture.session.userId, null).visits.some(row => row.id === f.id));
    const second = { ...plan, patientId: f.id, expectedVersion: receipt.patientVersion, applicationId: randomUUID(), deferredItemIds: [],
        items: [{ ...therapy, values: { ...therapy.values, startDate: null, reportedOn: '2026-11-17', reportSource: 'patient' } }],
        decisions: plan.items.slice(1).filter(row => row !== therapy).map(row => ({ itemId: row.id, decision: 'discard' })) };
    assert.throws(() => applyAgentVisit(request, fixture.session, { ...second, patientId: fixture.patientId, expectedVersion: version() }));
    const saved = applyAgentVisit(request, fixture.session, second);
    const read = () => database.prepare('SELECT patient_id, status, start_date, reported_on, report_source, version FROM therapies WHERE id=?').get(therapy.id);
    const expected = { patient_id: f.id, status: 'active', start_date: null, reported_on: '2026-11-17', report_source: 'patient', version: 1 };
    assert.deepEqual(read(), expected);
    const other = (await visit('local', false, 'all', Date.now(), undefined, 'Farmaco ripetuto')).whole();
    const change = other.items.find(row => row.kind === 'therapy')!;
    let patientVersion = saved.patientVersion;
    const suspend = (expectedVersion: number, therapyId = therapy.id) => decideAgentVisitItem(request, fixture.session, {
        visitId: other.visitId, cassetteRevision: other.cassetteRevision, patientId: f.id, expectedVersion: patientVersion, decision: 'keep',
        item: { ...change, values: { ...change.values, status: 'suspended' }, therapyTarget: { therapyId, expectedVersion } } });
    const unchanged = snapshot();
    assert.throws(() => suspend(1, randomUUID()), /AGENT_APPLICATION_DENIED/);
    assert.deepEqual(snapshot(), unchanged);
    assert.throws(() => suspend(2), /AGENT_APPLICATION_DENIED/);
    assert.deepEqual(read(), expected);
    const duplicate = { ...other, patientId: f.id, expectedVersion: patientVersion,
        applicationId: randomUUID(), deferredItemIds: other.items.filter(row => row !== change).map(row => row.id), items: [change] };
    assert.throws(() => applyAgentVisit(request, fixture.session, { ...duplicate, items: [{ ...change, values: { ...change.values, dosage: '2' } }] }));
    assert.deepEqual(snapshot(), unchanged);
    const repeated = (await visit('local', false, 'all', Date.now(), undefined, 'Farmaco ripetuto')).whole();
    const copy = repeated.items.find(row => row.kind === 'therapy')!;
    patientVersion = applyAgentVisit(request, fixture.session, { ...duplicate, visitId: repeated.visitId, items: [{ ...copy, inRecord: true }], deferredItemIds: repeated.items.filter(row => row !== copy).map(row => row.id) }).patientVersion;
    assert.equal(database.prepare('SELECT count(*) FROM therapies WHERE patient_id=?').pluck().get(f.id), 1);
    assert.deepEqual(agentAppliedItemIds(repeated.visitId), [copy.id]);
    suspend(1);
    assert.deepEqual(read(), { ...expected, status: 'suspended', version: 2 });
});

for (const form of ['compresse 10 mg', 'cpr 10 mg', '10 milligrammi', 'capsule da 10 mg', 'gocce 10 mg/ml']) {
    test('Server, terapia: una confezione ambigua resta da verificare, ' + form, async () => {
        const name = 'Zeroprova ' + randomUUID(), id = randomUUID();
        const plan = (await visit()).whole();
        const proposal = plan.items.find(item => item.kind === 'therapy') ?? assert.fail();
        database.prepare('INSERT INTO therapies(id, patient_id, drug_name, dosage, status, start_date) VALUES (?,?,?,?,?,?)')
            .run(id, fixture.patientId, name, '5 mg', 'active', 1700000000);
        const item = { ...proposal, values: { ...proposal.values, drugName: name + ' ' + form, dosage: '1 cp' } };
        const before = snapshot();
        const input = { visitId: plan.visitId, cassetteRevision: plan.cassetteRevision, patientId: fixture.patientId, expectedVersion: plan.expectedVersion };
        for (const decision of ['keep', 'correct']) for (const inRecord of [true, undefined]) for (const therapyTarget of [undefined, { therapyId: id, expectedVersion: 1 }]) {
            assert.throws(() => decideAgentVisitItem(request, fixture.session, { ...input, decision, item: { ...item, inRecord, therapyTarget } }),
                error => error instanceof AgentApplicationDenied && [409, 412].includes(error.status));
        }
        assert.throws(() => applyAgentVisit(request, fixture.session, { ...plan, applicationId: randomUUID(), items: [item],
            deferredItemIds: plan.items.filter(other => other.id !== item.id).map(other => other.id) }), /AGENT_APPLICATION_DENIED/);
        assert.deepEqual(snapshot(), before);
        assert.deepEqual(agentAppliedItemIds(plan.visitId), []);
    });
}

for (const [label, stored, proposed] of [
    ['marca in scheda, principio attivo proposto', ['Marca', 'Principio'], ['Principio compresse 10 mg', null]],
    ['dose nel principio attivo', ['Marca', 'Principio compresse 5 mg'], ['Principio', null]],
    ['principio attivo in scheda, marca proposta', ['Principio compresse 5 mg', null], ['Marca', 'Principio']],
    ['dose preceduta da «da»', ['Principio', null], ['Principio da 10 mg', null]],
] as const) test('Server, terapia: nessuna seconda terapia in corso, ' + label, async () => {
    const id = randomUUID(), named = (name: string | null) => name && name.replace(/^\p{L}+/u, word => word + ' ' + id);
    const plan = (await visit()).whole();
    const proposal = plan.items.find(item => item.kind === 'therapy') ?? assert.fail();
    database.prepare('INSERT INTO therapies(id, patient_id, drug_name, active_principle, dosage, status, start_date) VALUES (?,?,?,?,?,?,?)')
        .run(id, fixture.patientId, named(stored[0]), named(stored[1]), '5 mg', 'active', 1700000000);
    const item = { ...proposal, values: { ...proposal.values, drugName: named(proposed[0]), activePrinciple: named(proposed[1]), dosage: '1 cp' } };
    const before = snapshot();
    assert.throws(() => decideAgentVisitItem(request, fixture.session, { visitId: plan.visitId, cassetteRevision: plan.cassetteRevision,
        patientId: fixture.patientId, expectedVersion: plan.expectedVersion, decision: 'keep', item }), /AGENT_APPLICATION_DENIED/);
    assert.deepEqual(snapshot(), before);
    assert.deepEqual(agentAppliedItemIds(plan.visitId), []);
});

for (const [label, stored, proposed, outcome] of [
    ['un ciclo concluso con altro inizio non chiude quella in corso', { status: 'active' }, { status: 'completed', startDate: '2026-02-01', endDate: '2026-02-20' }, 'refused'],
    ['una fine anteriore senza inizio non chiude quella in corso', { status: 'active' }, { status: 'completed', startDate: null, endDate: '2026-03-01', reportedOn: '2026-06-01', reportSource: 'document' }, 'refused'],
    ['una fine senza inizio mantiene il giorno indicato', { status: 'active' }, { status: 'completed', startDate: null, endDate: '2026-05-20', reportedOn: '2026-06-01', reportSource: 'document' }, 'closed'],
    ['un ciclo concluso con lo stesso inizio la chiude', { status: 'active' }, { status: 'completed', startDate: '2026-05-01', endDate: '2026-05-20' }, 'closed'],
    ['una confezione simile già conclusa non blocca quella nuova', { status: 'completed' }, { status: 'active', form: ' compresse 10 mg' }, 'created'],
] as const) for (const decision of ['keep', 'correct'] as const) test('Server, terapia: ' + label + ' (' + decision + ')', async () => {
    const drugName = 'Zeroprova ' + randomUUID(), id = randomUUID();
    const plan = (await visit()).whole();
    const proposal = plan.items.find(item => item.kind === 'therapy') ?? assert.fail();
    database.prepare('INSERT INTO therapies(id, patient_id, drug_name, dosage, status, start_date) VALUES (?,?,?,?,?,?)')
        .run(id, fixture.patientId, drugName, '5 mg', stored.status, Date.parse('2026-05-01') / 1000);
    const { form = '', ...dates } = { form: '', ...proposed };
    const item = { ...proposal, values: { ...proposal.values, drugName: drugName + form, dosage: '5 mg', ...dates },
        ...(outcome !== 'created' && { therapyTarget: { therapyId: id, expectedVersion: 1 } }) };
    const decide = () => decideAgentVisitItem(request, fixture.session, { visitId: plan.visitId, cassetteRevision: plan.cassetteRevision,
        patientId: fixture.patientId, expectedVersion: plan.expectedVersion, decision, item });
    const read = (row: string) => database.prepare('SELECT status, dosage, version FROM therapies WHERE id=?').get(row);
    const before = snapshot();
    if (outcome === 'refused') {
        assert.throws(decide, error => error instanceof AgentApplicationDenied && error.status === 409);
        assert.deepEqual(snapshot(), before);
        assert.deepEqual(agentAppliedItemIds(plan.visitId), []);
        return;
    }
    decide();
    if (outcome === 'closed') assert.deepEqual(database.prepare('SELECT end_date FROM therapies WHERE id=?').get(id),
        { end_date: Date.parse(proposed.endDate) / 1000 });
    assert.deepEqual(read(id), { status: 'completed', dosage: '5 mg', version: outcome === 'closed' ? 2 : 1 });
    assert.deepEqual(read(proposal.id), outcome === 'created' ? { status: 'active', dosage: '5 mg', version: 1 } : undefined);
});

for (const dosage of ['1 cp/die', 'non indicata nel documento']) test('Server, terapia: dose diversa nel nome, ' + dosage, async () => {
    const plan = (await visit()).whole();
    const proposal = plan.items.find(item => item.kind === 'therapy')!;
    const id = randomUUID();
    database.prepare('INSERT INTO therapies(id, patient_id, drug_name, dosage, status, start_date) VALUES (?,?,?,?,?,?)')
        .run(id, fixture.patientId, 'Ramipril 5 mg', '1 cp/die', 'active', 1700000000);
    const item = { ...proposal, values: { ...proposal.values, drugName: 'Ramipril 10 mg', dosage } };
    const before = snapshot();
    assert.throws(() => applyAgentVisit(request, fixture.session, { ...plan, applicationId: randomUUID(), items: [item],
        deferredItemIds: plan.items.filter(other => other.id !== item.id).map(other => other.id) }));
    for (const therapyTarget of [undefined, { therapyId: id, expectedVersion: 1 }]) assert.throws(() => decideAgentVisitItem(request, fixture.session, {
        visitId: plan.visitId, cassetteRevision: plan.cassetteRevision, patientId: fixture.patientId, expectedVersion: plan.expectedVersion, decision: 'keep', item: { ...item, therapyTarget } }));
    assert.deepEqual(snapshot(), before);
});
for (const [name, dosage, equivalent] of [['Ramipril 5 mg', '10 mg', false], ['Ramipril 5 mg', '1 cp da 10 mg/die', false], ['Ramipril 5 mg', '2 g', false],
    ['Ramipril 5 mg', '10 ml', false], ['Insulina 5 UI', '10 unità', false], ['Ramipril 5 mg', '1 cp/die', true]] as const) test(`Server, terapia: ${name} registrata con ${dosage} ${equivalent ? 'vale' : 'non vale'} la dose nel nome`, async () => {
    const plan = (await visit()).whole(), stored = randomUUID();
    const proposal = plan.items.find(item => item.kind === 'therapy') ?? assert.fail('missing therapy');
    assert.ok(proposal.kind === 'therapy');
    database.prepare("INSERT INTO therapies(id, patient_id, drug_name, dosage, status, start_date) VALUES (?,?,?,?,'active',1700000000)").run(stored, fixture.patientId, name + ' ' + stored, dosage);
    const item = { ...proposal, values: { ...proposal.values, drugName: name + ' ' + stored, dosage: name.replace(/^\w+ /u, '') } };
    const group = { ...plan, applicationId: randomUUID(), deferredItemIds: plan.items.filter(other => other.id !== item.id).map(other => other.id) };
    const before = snapshot();
    assert.throws(() => applyAgentVisit(request, fixture.session, { ...group, items: [item] }), /AGENT_APPLICATION_DENIED/);
    assert.deepEqual(snapshot(), before);
    const seen = () => applyAgentVisit(request, fixture.session, { ...group, items: [{ ...item, inRecord: true }] });
    if (equivalent) assert.equal(seen().status, 'applied');
    else assert.throws(seen, /AGENT_APPLICATION_DENIED/);
    assert.deepEqual(snapshot().slice(0, 6), before.slice(0, 6));
});

test('Server, terapia: la seconda dose della stessa visita non sostituisce la prima, né insieme né voce per voce, e resta possibile se la prima viene tolta', async () => {
    const { items, ...shape } = (await visit()).whole(), drugName = 'Farmaco doppio 5 mg';
    const model = items.find(item => item.kind === 'therapy') ?? assert.fail('missing therapy');
    assert.ok(model.kind === 'therapy');
    const first = { ...model, id: randomUUID(), values: { ...model.values, drugName, dosage: '10 mg' } }, second = { ...model, id: randomUUID(), values: { ...model.values, drugName, dosage: '5 mg' } };
    const plan = (await visit('local', false, 'all', Date.now(), undefined, undefined, { ...shape, visitId: randomUUID(), items: [first, second] })).whole();
    const before = snapshot();
    assert.throws(() => applyAgentVisit(request, fixture.session, plan), /AGENT_APPLICATION_DENIED/);
    assert.deepEqual(snapshot(), before);
    const keep = { visitId: plan.visitId, cassetteRevision: plan.cassetteRevision, patientId: fixture.patientId, decision: 'keep' };
    decideAgentVisitItem(request, fixture.session, { ...keep, expectedVersion: version(), item: first });
    const kept = snapshot();
    for (const therapyTarget of [undefined, { therapyId: first.id, expectedVersion: 1 }]) assert.throws(() => decideAgentVisitItem(request, fixture.session,
        { ...keep, expectedVersion: version(), item: { ...second, therapyTarget } }), /AGENT_APPLICATION_DENIED/);
    assert.deepEqual(snapshot(), kept);
    database.prepare('UPDATE therapies SET deleted_at=1700000000 WHERE id=?').run(first.id);
    assert.equal(decideAgentVisitItem(request, fixture.session, { ...keep, expectedVersion: version(), item: second }).visitState, 'applied');
    assert.equal(database.prepare('SELECT dosage FROM therapies WHERE id=?').pluck().get(second.id), '5 mg');
});
for (const statuses of [['active', 'unverified'], ['unverified', 'active']] as const) test('Server, terapia: un piano con la stessa terapia ' + statuses.join(' e ') + ' non scrive nulla', async () => {
    const { items, ...shape } = (await visit()).whole(), model = items.find(item => item.kind === 'therapy') ?? assert.fail('missing therapy');
    assert.ok(model.kind === 'therapy');
    const values = { ...model.values, drugName: 'Farmaco doppio ' + randomUUID() };
    const plan = (await visit('local', false, 'all', Date.now(), undefined, undefined, { ...shape, visitId: randomUUID(),
        items: statuses.map(status => ({ ...model, id: randomUUID(), values: { ...values, status } })) })).whole();
    const before = snapshot();
    assert.throws(() => applyAgentVisit(request, fixture.session, plan), (error: unknown) => error instanceof AgentApplicationDenied && error.status === 409);
    assert.deepEqual(snapshot(), before);
});
import { therapyCases } from './test-fixtures/visit-therapy-cases';
for (const [label, stored, dosage, status, extra, outcome] of therapyCases) test('Server, terapia: ' + label, async () => {
    const plan = (await visit()).whole();
    const proposal = plan.items.find(item => item.kind === 'therapy')!;
    const { drugName } = proposal.values;
    const id = randomUUID();
    const insert = database.prepare('INSERT INTO therapies(id, patient_id, drug_name, dosage, status, start_date) VALUES (?,?,?,?,?,?)');
    insert.run(id, fixture.patientId, drugName, stored, status, 1700000000);
    if (extra) insert.run(randomUUID(), fixture.patientId, drugName, '2,5 mg', extra, 1700000000);
    const item = { ...proposal, values: { ...proposal.values, dosage: dosage || 'non indicata nel documento' }, ...(outcome === 'same' && { inRecord: true }) };
    const group = { ...plan, applicationId: randomUUID(), items: [item], deferredItemIds: plan.items.filter(other => other.id !== item.id).map(other => other.id) };
    const update = (expectedVersion: number, therapyId = id) => decideAgentVisitItem(request, fixture.session, { visitId: plan.visitId,
        cassetteRevision: plan.cassetteRevision, patientId: fixture.patientId, expectedVersion: plan.expectedVersion, decision: 'keep',
        item: { ...item, therapyTarget: { therapyId, expectedVersion } } });
    const before = snapshot();
    if (outcome === 'same') applyAgentVisit(request, fixture.session, group);
    else {
        assert.throws(() => applyAgentVisit(request, fixture.session, group));
        assert.throws(() => applyAgentVisit(request, fixture.session, { ...group, items: [{ ...item, therapyTarget: { therapyId: id, expectedVersion: 1 } }] }));
        assert.throws(() => update(1, randomUUID()));
        assert.throws(() => update(2));
        assert.deepEqual(snapshot(), before);
        if (outcome === 'blocked') {
            assert.throws(() => update(1), error => error instanceof AgentApplicationDenied && error.status === 409);
            for (const decision of ['keep', 'correct']) for (const inRecord of [true, undefined]) for (const therapyTarget of [undefined, { therapyId: id, expectedVersion: 1 }]) {
                assert.throws(() => decideAgentVisitItem(request, fixture.session, { visitId: plan.visitId, cassetteRevision: plan.cassetteRevision,
                    patientId: fixture.patientId, expectedVersion: plan.expectedVersion, decision, item: { ...item, inRecord, therapyTarget } }),
                    error => error instanceof AgentApplicationDenied && [409, 412].includes(error.status));
            }
            assert.deepEqual(agentAppliedItemIds(plan.visitId), []);
            assert.deepEqual(snapshot(), before);
            return;
        }
        database.prepare('UPDATE therapies SET version=2 WHERE id=?').run(id);
        const changed = snapshot();
        assert.throws(() => update(1));
        assert.deepEqual(snapshot(), changed);
        update(2);
    }
    assert.deepEqual(agentAppliedItemIds(plan.visitId), [item.id]);
    assert.equal(database.prepare('SELECT count(*) FROM therapies WHERE drug_name=?').pluck().get(drugName), extra ? 2 : 1);
    assert.deepEqual(database.prepare('SELECT dosage,status,version,start_date FROM therapies WHERE id=?').get(id),
        { dosage: outcome === 'same' || !dosage ? stored : dosage, status: 'active', version: outcome === 'same' ? 1 : 3, start_date: 1700000000 });
    assert.equal(database.prepare("SELECT count(*) FROM audit_events WHERE event_type='therapy.updated' AND subject_ref=?").pluck().get(id), Number(outcome === 'update'));
});

test('a single service without explicit lines creates one matching item and a replay never adds another', async () => {
    const input = (await visit()).whole();
    const service = input.items.find(item => item.kind === 'service')!;
    service.values.lineItems = [];
    service.values.status = 'booked';
    service.values.scheduledAt = '2026-12-15';
    const receipt = applyAgentVisit(request, fixture.session, input);
    assert.equal(applyAgentVisit(request, fixture.session, input).eventId, receipt.eventId);
    assert.deepEqual(database.prepare('SELECT patient_id, service_name, status, scheduled_at FROM service_prescription_items WHERE prescription_id=?').all(service.id),
        [{ patient_id: fixture.patientId, service_name: service.values.serviceName, status: 'booked', scheduled_at: Date.parse('2026-12-15') / 1000 }]);
});

test('the only line carries the service code and original receipt date', async () => {
    const input = (await visit()).whole();
    const service = input.items.find(item => item.kind === 'service')!;
    Object.assign(service.values, { lineItems: [], codeSystem: 'SYN', serviceCode: 'TEST', status: 'report_received', reportReceivedAt: '2026-11-20' });
    applyAgentVisit(request, fixture.session, input);
    assert.deepEqual(database.prepare('SELECT code_system, service_code, report_received_at FROM service_prescription_items WHERE prescription_id=?').all(service.id),
        [{ code_system: 'SYN', service_code: 'TEST', report_received_at: Date.parse('2026-11-20') / 1000 }]);
});

async function decided(...decisions: ('keep' | 'correct' | 'discard')[]) {
    const f = await visit(), { items, cassetteRevision } = f.whole();
    decisions.forEach((decision, index) => {
        const item = items[index]!, target = { visitId: f.id, cassetteRevision };
        decideAgentVisitItem(request, fixture.session, decision === 'discard' ? { ...target, decision, itemId: item.id, kind: item.kind }
            : { ...target, decision, item, patientId: fixture.patientId, expectedVersion: version() });
    });
    return { ...f, discardVisit: () => discardAgentVisit(fixture.session, { visitId: f.id, cassetteRevision, decision: 'discard_visit' }) };
}

test('esito: i conteggi vengono dalle decisioni per voce e il client installato non riceve mai un falso esito', async () => {
    type Decision = Parameters<typeof decided>[number];
    const nine = (decision: Decision, first = decision) => Array.from({ length: 9 }, (_, index) => index ? decision : first);
    const cases: [Decision[], string, ReturnType<typeof counts>][] = [
        [[], 'waiting', counts('in_attesa', 0, 0, 0, 9)],
        [nine('keep'), 'applied', counts('registrata', 9, 0, 0, 0)],
        [nine('keep', 'correct'), 'unavailable', counts('registrata', 9, 1, 0, 0)],
        [nine('keep', 'discard'), 'unavailable', counts('registrata', 8, 0, 1, 0)],
        [['keep', 'correct', 'keep'], 'unavailable', counts('parziale', 3, 1, 0, 6)],
        [['discard'], 'unavailable', counts('parziale', 0, 0, 1, 8)],
        [nine('discard'), 'not_applied', counts('scartata', 0, 0, 9, 0)],
    ];
    for (const [decisions, status, outcome] of cases) {
        const f = await decided(...decisions), before = snapshot();
        const answer = await ask(f.token, f.id);
        assert.deepEqual(answer, { status, outcome });
        assert.deepEqual([outcome.registrate, outcome.corrette, outcome.scartate],
            [agentAppliedItemIds(f.id).length, agentCorrectedItemIds(f.id).length, agentDiscardedItemIds(f.id).length]);
        assert.deepEqual(await ask(f.token, f.id, 'POST'), { status: status === 'waiting' ? 'unavailable' : status, outcome });
        assert.deepEqual(snapshot(), before);
    }
});

test('esito: le registrazioni si cercano dalla visita e non da tutto il registro del medico', async () => {
    const plans = await auditReadPlans(async () => { const f = await decided(...Array<'keep'>(9).fill('keep')); return ask(f.token, f.id); });
    assert.ok(plans.length > 0);
    for (const plan of plans) assert.match(plan, /^SEARCH .*audit_events_(?:subject|type)_idx/u);
});

test('esito: scartare la visita non cancella le voci già registrate', async () => {
    const partial = await decided('keep');
    partial.discardVisit();
    assert.deepEqual(await ask(partial.token, partial.id), { status: 'unavailable', outcome: counts('registrata', 1, 0, 8, 0) });
    const whole = await decided();
    whole.discardVisit();
    assert.deepEqual(await ask(whole.token, whole.id), { status: 'not_applied', outcome: counts('scartata', 0, 0, 9, 0) });
});

test('esito: una visita aperta è incompleta finché non viene scartata, anche senza voci', async () => {
    const open = await visit('local', false, 'open');
    const incomplete = { status: 'unavailable', outcome: { stato: 'incompleta' } };
    assert.deepEqual(await ask(open.token, open.id), incomplete);
    discardAgentVisit(fixture.session, { visitId: open.id, cassetteRevision: open.whole().cassetteRevision, decision: 'discard_visit' });
    assert.deepEqual(await ask(open.token, open.id), { status: 'not_applied', outcome: counts('scartata', 0, 0, 1, 0) });
    const empty = await visit('local', false, 'empty');
    assert.deepEqual(await ask(empty.token, empty.id), incomplete);
    discardAgentVisit(fixture.session, { visitId: empty.id, cassetteRevision: empty.whole().cassetteRevision, decision: 'discard_visit' });
    assert.deepEqual(await ask(empty.token, empty.id), { status: 'not_applied', outcome: counts('scartata', 0, 0, 0, 0) });
});

test('esito: la correzione resta incompleta se l’originale ha voci registrate o è stato scartato per intero', async () => {
    for (const decide of ['discard', 'keep'] as const) {
        const f = await visit(), correction = f.prepareCorrection();
        assert.deepEqual(await ask(f.token, f.id), { status: 'waiting', outcome: counts('in_attesa', 0, 0, 0, 9) });
        if (decide === 'keep') applyAgentVisit(request, fixture.session, f.whole());
        else discardAgentVisit(fixture.session, { visitId: f.id, cassetteRevision: f.whole().cassetteRevision, decision: 'discard_visit' });
        assert.throws(correction.close, /AGENT_CASSETTE_DENIED/);
        assert.deepEqual(await ask(f.token, correction.replacement), { status: 'unavailable', outcome: { stato: 'incompleta' } });
        assert.equal((await ask(f.token, f.id)).outcome.stato, decide === 'keep' ? 'registrata' : 'scartata');
    }
});

test('esito: se il medico ha solo scartato singole voci la correzione già aperta può chiudersi e l’originale diventa sostituita', async () => {
    for (const [status, outcome] of [['unavailable', counts('parziale', 0, 0, 1, 8)], ['not_applied', counts('scartata', 0, 0, 9, 0)]] as const) {
        const f = await visit(), correction = f.prepareCorrection(), { items, cassetteRevision } = f.whole();
        for (const { id: itemId, kind } of items.slice(0, outcome.scartate))
            decideAgentVisitItem(request, fixture.session, { visitId: f.id, cassetteRevision, decision: 'discard', itemId, kind });
        assert.deepEqual(await ask(f.token, f.id), { status, outcome });
        assert.deepEqual(await ask(f.token, correction.replacement), { status: 'unavailable', outcome: { stato: 'incompleta' } });
        correction.close();
        assert.deepEqual(await ask(f.token, f.id), { status: 'unavailable', outcome: { stato: 'sostituita', da: correction.replacement } });
        assert.deepEqual(await ask(f.token, correction.replacement), { status: 'waiting', outcome: counts('in_attesa', 0, 0, 0, 1) });
    }
});

test('esito: dopo il rinnovo del mandato la chat legge la visita, la sostituzione e i vecchi riferimenti', async () => {
    database.prepare("UPDATE users SET role='admin' WHERE id=?").run(fixture.session.userId);
    const f = await visit('openai', true, 'note', Date.now(), 'initial'), denied = randomUUID();
    recordDeniedAgentVisitConfirmation({ ...f.principal, reference: denied, visitId: f.id, revision: f.whole().cassetteRevision }, 'confirmation_expired');
    const waiting = { status: 'waiting', outcome: counts('in_attesa', 0, 0, 0, 1) };
    assert.deepEqual(await ask(f.token, denied), waiting);
    const renewed = f.renew();
    assert.notEqual(renewed.principal.mandateRef, f.principal.mandateRef);
    assert.equal(renewed.principal.agentRef, f.principal.agentRef);
    for (const id of [f.id, denied]) assert.deepEqual(await ask(renewed.token, id), waiting);

    const correction = f.prepareCorrection(renewed.principal);
    correction.close();
    assert.deepEqual(database.prepare("SELECT mandate_ref FROM audit_events WHERE event_type='agent.cassette.superseded' AND subject_ref=?").get(f.id),
        { mandate_ref: renewed.principal.mandateRef });
    const later = f.renew();
    assert.deepEqual(await ask(later.token, f.id), { status: 'unavailable', outcome: { stato: 'sostituita', da: correction.replacement } });
    assert.deepEqual(await ask(later.token, denied), unverified);
    assert.deepEqual(await ask(later.token, correction.replacement), waiting);
    const { revision } = readAgentCassette(database, correction.replacement, fixture.session.userId)!;
    discardAgentVisit(fixture.session, { visitId: correction.replacement, cassetteRevision: revision, decision: 'discard_visit' });
    assert.deepEqual(await ask(later.token, correction.replacement), { status: 'not_applied', outcome: counts('scartata', 0, 0, 1, 0) });
    f.kit.disconnect(fixture.session.userId, f.generation, f.principal.agentRef, 0);
    f.kit.finishDisconnect(f.principal.agentRef, f.generation);
});

test('esito: visita inesistente, di un altro agente, di un altro medico e di un’altra generazione hanno lo stesso corpo', async () => {
    const f = await visit(), other = await visit();
    const denied = randomUUID();
    recordDeniedAgentVisitConfirmation({ ...f.principal, reference: denied, visitId: f.id, revision: f.whole().cassetteRevision }, 'confirmation_expired');
    const expectUnverified = async (token: string, ...ids: string[]) => {
        for (const id of ids) for (const method of ['GET', 'POST'] as const) assert.deepEqual(await ask(token, id, method), unverified);
    };
    const expectHidden = async () => {
        await expectUnverified(other.token, f.id, denied);
        for (const [column, value] of [['actor_ref', 'synthetic-other-doctor'], ['archive_generation', randomUUID()]] as const) {
            const own = database.prepare(`SELECT ${column} FROM agent_cassettes WHERE id=?`).pluck().get(f.id);
            const move = database.prepare(`UPDATE agent_cassettes SET ${column}=? WHERE id=?`);
            move.run(value, f.id);
            await expectUnverified(f.token, f.id, denied);
            move.run(own, f.id);
        }
    };
    await expectUnverified(f.token, randomUUID());
    for (const id of [f.id, denied]) assert.deepEqual(await ask(f.token, id), { status: 'waiting', outcome: counts('in_attesa', 0, 0, 0, 9) });
    await expectHidden();
    applyAgentVisit(request, fixture.session, f.whole());
    await expectHidden();
    assert.equal((await ask(f.token, f.id)).status, 'applied');
    await expectUnverified(f.token, denied);
});

test('un id accettato dal deposito vale anche per leggere, decidere, applicare e scartare la visita', async () => {
    const unversioned = () => randomUUID().replace(/^(.{14}).(.{4})./u, (_id, head: string, middle: string) => head + '0' + middle + '0');
    const deposit = async () => {
        const { items, ...shape } = (await visit()).whole();
        return visit('local', false, 'all', Date.now(), undefined, undefined, { ...shape, visitId: unversioned(), items: items.map(item => ({ ...item, id: unversioned() })) });
    };
    const f = await deposit(), dropped = await deposit(), { items: [first, second, ...rest], cassetteRevision, patientId } = f.whole();
    assert.ok(first && second);
    assert.deepEqual(await ask(f.token, f.id), { status: 'waiting', outcome: counts('in_attesa', 0, 0, 0, 9) });
    assert.deepEqual((await ask(f.token, f.id, 'POST')).outcome, counts('in_attesa', 0, 0, 0, 9));
    decideAgentVisitItem(request, fixture.session, { visitId: f.id, cassetteRevision, decision: 'keep', item: first, patientId, expectedVersion: version() });
    decideAgentVisitItem(request, fixture.session, { visitId: f.id, cassetteRevision, decision: 'discard', itemId: second.id, kind: second.kind });
    applyAgentVisit(request, fixture.session, { ...f.whole(), items: rest });
    assert.deepEqual(await ask(f.token, f.id), { status: 'unavailable', outcome: counts('registrata', 8, 0, 1, 0) });
    discardAgentVisit(fixture.session, { visitId: dropped.id, cassetteRevision: dropped.whole().cassetteRevision, decision: 'discard_visit' });
    assert.deepEqual(await ask(dropped.token, dropped.id), { status: 'not_applied', outcome: counts('scartata', 0, 0, 9, 0) });
});

test('la lettura dell’esito accetta solo il riferimento, una volta sola', async () => {
    const f = await visit(), headers = { authorization: 'Bearer ' + f.token };
    const read = (query: string) => readOutcome(syntheticLoopbackRequest('http://127.0.0.1/api/agent/v1/confirmation' + query, { headers })).status;
    assert.equal(read('?reference=' + f.id), 200);
    for (const query of ['', '?reference=', '?visitId=' + f.id, `?reference=${f.id}&visitId=${f.id}`, `?reference=${f.id}&reference=${f.id}`, `?reference=${f.id}&x`])
        assert.equal(read(query), 403, query);
});

async function restoreEarlierCopy(...patientIds: string[]) {
    const { restoreBackupArtifact } = await import('./backup-restore-executor.ts');
    const { createBackupArtifact, createEmptyDataset } = await import('./backup-artifact.ts');
    const { bindSyntheticArchiveSessions } = await import('./security/web-auth-lifecycle-owner-test-fixture.ts');
    const payload = createEmptyDataset();
    payload.ambulatories = [{ id: 'synthetic-restored', name: 'Copia sintetica', type: 'synthetic', version: 1 }];
    payload.patients = patientIds.map((id, index) => ({ id, firstName: 'Paziente', lastName: 'Ripristinato', taxCode: 'SYNTHETIC-' + index,
        ambulatoryId: 'synthetic-restored', assignedAmbulatoryIds: ['synthetic-restored'], version: 1 }));
    restoreBackupArtifact(await createBackupArtifact(payload), () => true);
    database.prepare('DELETE FROM archive_session_generations').run();
    bindSyntheticArchiveSessions(fixture.session.id);
}

for (const [previous, sameItems] of [['keep', true], ['correct', true], ['discard', true], ['keep', false], ['discard', false]] as const) {
    test(`esito: dopo il ripristino di una copia le decisioni di prima (${previous}, ${sameItems ? 'stesse voci' : 'voci nuove'}) non valgono per il nuovo deposito`, async () => {
        const before = await decided(...Array.from({ length: 9 }, () => previous)), reference = randomUUID();
        recordDeniedAgentVisitConfirmation({ ...before.principal, reference, visitId: before.id, revision: before.whole().cassetteRevision }, 'confirmation_expired');
        const other = randomUUID();
        await restoreEarlierCopy(fixture.patientId, other);
        const again = await visit('local', false, 'all', Date.now(), undefined, undefined, before.whole(), sameItems);
        assert.equal(again.id, before.id);
        assert.notEqual(again.generation, before.generation);
        assert.deepEqual(await ask(again.token, again.id), { status: 'waiting', outcome: counts('in_attesa', 0, 0, 0, 9) });
        assert.deepEqual([agentAppliedItemIds(again.id), agentCorrectedItemIds(again.id), agentDiscardedItemIds(again.id)], [[], [], []]);
        assert.deepEqual(await ask(again.token, reference), unverified);
        const { items, cassetteRevision } = again.whole(), [first, ...rest] = items;
        assert.ok(first);
        const receipt = decideAgentVisitItem(request, fixture.session, { visitId: again.id, cassetteRevision, decision: 'keep', item: first, patientId: other, expectedVersion: 1 });
        assert.equal(receipt.visitState, 'partial');
        assert.equal(database.prepare('SELECT patient_id FROM entries WHERE id=?').pluck().get(first.id), other);
        assert.deepEqual(await ask(again.token, again.id), { status: 'unavailable', outcome: counts('parziale', 1, 0, 0, 8) });
        applyAgentVisit(request, fixture.session, { ...again.whole(), items: rest, patientId: other, expectedVersion: 2 });
        assert.deepEqual(await ask(again.token, again.id), { status: 'applied', outcome: counts('registrata', 9, 0, 0, 0) });
        assert.deepEqual(readAgentCassetteIndex(database, fixture.session.userId, null).visits.filter(entry => entry.id === again.id), []);
    });
}

test('una seconda sospensione con dose diversa non riscrive la terapia già sospesa', async () => {
    const name = 'Zeroprova ' + randomUUID(), id = randomUUID();
    const plan = (await visit()).whole();
    const proposal = plan.items.find(item => item.kind === 'therapy') ?? assert.fail();
    database.prepare('INSERT INTO therapies(id, patient_id, drug_name, dosage, status, start_date) VALUES (?,?,?,?,?,?)')
        .run(id, fixture.patientId, name, '5 mg', 'suspended', 1700000000);
    const before = snapshot();
    const item = { ...proposal, values: { ...proposal.values, drugName: name, dosage: '10 mg', status: 'suspended' },
        therapyTarget: { therapyId: id, expectedVersion: 1 } };
    assert.throws(() => decideAgentVisitItem(request, fixture.session, { visitId: plan.visitId, cassetteRevision: plan.cassetteRevision,
        patientId: plan.patientId, expectedVersion: plan.expectedVersion, decision: 'keep', item }), /AGENT_APPLICATION_DENIED/);
    assert.deepEqual(snapshot(), before);
    assert.deepEqual(agentAppliedItemIds(plan.visitId), []);
});
