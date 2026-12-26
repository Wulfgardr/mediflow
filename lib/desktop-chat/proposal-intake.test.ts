import { demoIdentifier } from '../fixtures/demo-identifiers.mjs';
import assert from 'node:assert/strict';
import { generateKeyPairSync, randomBytes, randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { clinicalDayInRome } from '../clinical-date';
import { openAgentItemNode, sealAgentItemNode } from '../../packages/agent-client/src/cassette-crypto';
import { PROPOSAL_OPERATIONS } from '../../packages/aip/src/desktop-chat-channel';
import type { AgentOperation } from '../agent-mandate-contract';
import { readSqliteArchiveGeneration } from '../archive-generation';
import { resolve } from '../security/web-auth-lifecycle-owner-adapter';
import { issueSyntheticWebSessionContext, retireSyntheticWebSession } from '../security/web-auth-lifecycle-owner-test-fixture';
import { composeDesktopProposals, desktopProposalItem, type DesktopDraft } from './proposal-intake';
import type { readDesktopSection } from './read-sections';
import type { ClinicalProjection, DesktopCommand, DesktopRecipient } from './release-contract';

const root = mkdtempSync(join(tmpdir(), 'desktop-proposal-intake-'));
process.env.MEDIFLOW_DATA_DIR = root;
process.env.MEDIFLOW_E2E_DISABLE_LEGACY_COPY = '1';
const { openDbServer, dbServer } = await import('../db-server.ts');
const { createAgentMandateStore } = await import('../agent-mandate-store.ts');
const { createAgentPairingStore } = await import('../agent-pairing-store.ts');
const { agentCassetteReviewStatus, createAgentCassetteStore, readAgentCassette } = await import('../agent-cassette-store.ts');
const { desktopAgentCall, previewDesktopRequest, confirmDesktopRequest } = await import('../security/desktop-chat-owner-port.ts');
const database = openDbServer();
const generation = readSqliteArchiveGeneration(database);
const actor = 'synthetic-proposal-doctor', patientId = 'local-proposal-subject', otherPatientId = 'local-other-subject';
const fiscalCode = demoIdentifier(1);
const day = Date.parse(clinicalDayInRome()) / 86_400_000;
const isoDay = (offset = 0) => new Date((day + offset) * 86_400_000).toISOString().slice(0, 10);
database.prepare('INSERT INTO users(id,username,role,password_hash,encrypted_master_key,salt) VALUES (?,?,?,?,?,?)')
    .run(actor, actor, 'admin', 'synthetic', 'synthetic', 'synthetic');
for (const [id, code] of [[patientId, fiscalCode], [otherPatientId, demoIdentifier(104)]]) {
    database.prepare('INSERT INTO patients(id,tax_code,first_name,last_name,address) VALUES (?,?,?,?,?)').run(id, code, 'PrivateGiven', 'PrivateFamily', 'PrivateAddress');
}
database.prepare("INSERT INTO observations(id,patient_id,code_system,code,display,unit_system,unit_code,value,observed_at,notes) VALUES ('pressure',?,'LOINC','8480-6','PrivateLabel','UCUM','mm[Hg]','125',?,'PrivateNote')").run(patientId, day * 86400 - 43200);
database.prepare("INSERT INTO therapies(id,patient_id,drug_name,atc,dosage,status,start_date) VALUES ('rx',?,'PrivateDrug','A10BA02','500 mg','active',?)").run(patientId, day * 86400 - 1800);
database.prepare("INSERT INTO checkups(id,patient_id,date,title,status) VALUES ('existing',?,unixepoch(),'PrivateTitle','pending')").run(patientId);
test.after(() => { dbServer.$client.close(); rmSync(root, { force: true, recursive: true }); });

const keys = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
const jwk = keys.publicKey.export({ format: 'jwk' });
const publicKey = Buffer.concat([Buffer.from([4]), Buffer.from(jwk.x!, 'base64url'), Buffer.from(jwk.y!, 'base64url')]).toString('base64');
const privateKey = keys.privateKey.export({ type: 'pkcs8', format: 'der' });
const claude = { host: 'claude_desktop', provider: 'anthropic' } as const;
const codex = { host: 'chatgpt_codex_local', provider: 'openai' } as const;
const catalog = (_: string, code: string) => code === 'BA00' || code === 'A10BA02';
const label = (system: string) => system === 'ATC' ? 'LocalDrugName' : 'LocalDiagnosisName';
const mandates = createAgentMandateStore(database), pairings = createAgentPairingStore(database);
const clinicalTables = ['entries', 'therapies', 'checkups', 'observations', 'patients'];
const chart = () => JSON.stringify(clinicalTables.map(table => database.prepare('SELECT * FROM ' + table).all()));
const stored = () => JSON.stringify(['agent_cassettes', 'audit_events'].map(table => database.prepare('SELECT * FROM ' + table).all()));
const cassettes = (mandateRef: string) => database.prepare("SELECT id,items_ciphertext AS items FROM agent_cassettes WHERE mandate_ref=? AND status='closed' ORDER BY rowid")
    .all(mandateRef) as { id: string; items: string }[];

function pair(host: DesktopRecipient, proposals: readonly AgentOperation[] = PROPOSAL_OPERATIONS) {
    const operations: AgentOperation[] = [host.host === 'claude_desktop' ? 'chat.claude' : 'chat.codex', 'visita.apri', 'visita.nota', 'visita.chiudi', ...proposals];
    const mandate = mandates.create({ id: randomUUID(), durationMs: 120_000, provider: host.provider, operations, allowsClinicalEgress: true, publicKey,
        wrappedPrivateKey: 'ENC:' + 'A'.repeat(16) + ':' + 'A'.repeat(64) }, actor, generation);
    const pairing = pairings.request('Synthetic ' + host.host, operations);
    pairings.approve(pairing.request.id, pairing.request.code, mandate.id, actor, generation);
    const token = pairings.poll(pairing.request.id, pairing.claim).credential!.token;
    const principal = database.transaction(() => pairings.principal(token)!).immediate();
    const permitted = () => {
        const current = mandates.read(mandate.id);
        return Boolean(current && current.revokedAt === null && current.expiresAt > Date.now());
    };
    const channel = randomBytes(16).toString('hex');
    const call = (command: DesktopCommand, signal = new AbortController().signal) =>
        database.transaction(() => desktopAgentCall(database, principal, host, channel, command, permitted, signal)).immediate();
    return { host, mandate, principal, call };
}

function webSession(t: TestContext) {
    const web = issueSyntheticWebSessionContext({ id: actor, username: actor, role: 'admin' }, 'proposal-' + randomUUID());
    t.after(() => retireSyntheticWebSession(web.session));
    const login = resolve(web.session.id, web.controlId);
    assert(login.status === 'active');
    return { web, projection: login.projection };
}

async function release(t: TestContext, agent: ReturnType<typeof pair>, session = webSession(t), names: typeof label | (() => null) = label) {
    const selection = { patientId, archiveGeneration: generation, selectionEpoch: 1, visitId: null };
    const lifetime = new AbortController();
    t.after(() => lifetime.abort());
    const started = agent.call({ tool: 'start', args: { operation: 'history' } }) as Response;
    const first = await started.body!.getReader().read();
    const request = JSON.parse(new TextDecoder().decode(first.value)).request as string;
    const tabKey = randomUUID();
    const preview = await previewDesktopRequest(request, session.projection, generation, tabKey, lifetime.signal,
        { patientId, patientVersion: 1, diagnoses: [{ code: 'BA00', day }], page: 0, documentId: null }, database, () => selection, catalog, names);
    const delivery = confirmDesktopRequest(request, session.projection, tabKey, preview.sha256);
    const read = agent.call({ tool: 'read', args: { request, delivery } }) as { projection: string };
    const projection: ClinicalProjection = JSON.parse(read.projection);
    const finish = { version: 1 as const, type: 'visit_note' as const, action: 'finish' as const, draftRevision: 0, patient: projection.patient,
        source: projection.source, revision: projection.revision, items: projection.facts.map(({ fact, reporters }) => ({
            fact, reporters, routing: { disposition: 'patient_fact' as const, section: 'findings' as const } })) };
    const facts = Object.fromEntries(projection.facts.map(fact => [fact.value.kind, fact.fact]));
    const propose = (proposal: object) => agent.call({ tool: 'propose', args: { request, proposal } } as DesktopCommand);
    return { request, projection, finish, facts, propose, selection, session, lifetime };
}
const therapy = (evidence: string[] = []) => ({ type: 'therapy', evidence, atc: 'A10BA02', dose: 0.5, unit: 'g' });
const checkup = { type: 'checkup', evidence: [], dayOffset: 30 };
const diagnosis = (evidence: string[] = []) => ({ type: 'diagnosis', evidence, icd11: 'BA00' });

test('one deposit seals a note and three typed proposals with their origin, changes no chart row and replays to the same receipt', async t => {
    const agent = pair(claude);
    const r = await release(t, agent);
    const before = chart();
    const proposal = { ...r.finish, proposals: [therapy([r.facts.therapy, r.facts.measurement]), checkup, diagnosis()] };
    const receipt = r.propose(proposal);
    assert.deepEqual(receipt, { status: 'deposited', draftRevision: 1, items: 4 });
    const persisted = stored();
    assert.deepEqual(r.propose(proposal), receipt);
    assert.equal(stored(), persisted);
    assert.throws(() => r.propose({ ...proposal, proposals: [checkup] }));
    assert.throws(() => agent.call({ tool: 'draft', args: { request: r.request, proposal: r.finish } }));
    assert.equal(stored(), persisted);
    assert.equal(chart(), before);
    const [cassette] = cassettes(agent.mandate.id);
    assert.equal(cassettes(agent.mandate.id).length, 1);
    const items = (JSON.parse(cassette.items) as { id: string; kind: 'note' | 'therapy' | 'checkup' | 'diagnosis'; envelope: Parameters<typeof openAgentItemNode>[2] }[])
        .map(({ id, kind, envelope }) => ({ kind, ...JSON.parse(openAgentItemNode(privateKey, { mandateRef: agent.mandate.id, visitId: cassette.id, itemId: id, kind }, envelope).toString()) }));
    assert.deepEqual(items.map(item => item.kind), ['note', 'therapy', 'checkup', 'diagnosis']);
    for (const item of items.slice(1)) assert.equal(desktopProposalItem.safeParse(item).success, true);
    assert.deepEqual(items[1].values, { drugName: 'LocalDrugName', atc: 'A10BA02', dosage: '0.5 g', status: 'active', startDate: isoDay() });
    assert.equal(items[1].origin.basis, 'chart');
    assert.deepEqual(items[1].origin.evidence, ['ATC A10BA02, in corso, 500 mg · ' + isoDay(), 'Pressione arteriosa sistolica, 125 mmHg · ' + isoDay(-1)]);
    assert.deepEqual([items[2].values, items[2].origin.basis, items[2].origin.evidence], [{ title: 'Controllo', date: isoDay(30) }, 'model', []]);
    assert.deepEqual([items[3].values, items[3].origin.basis], [{ description: 'LocalDiagnosisName', code: 'BA00', system: 'ICD-11', date: isoDay() }, 'model']);
    const audit = database.prepare("SELECT event_type AS type,redacted_metadata AS metadata FROM audit_events WHERE subject_ref=? AND source_surface='agent' ORDER BY rowid")
        .all(cassette.id) as { type: string; metadata: string | null }[];
    assert.deepEqual(audit.map(row => row.type), ['agent.cassette.opened', ...Array.from({ length: 4 }, () => 'agent.item.deposited'),
        'agent.cassette.closed', 'agent.operation.attempted']);
    assert.deepEqual(JSON.parse(audit.at(-1)!.metadata!), { counts: 4,
        flags: ['desktop_chat_deposit', 'host:claude_desktop', 'operation:history', 'model_suggestions:2'] });
    const row = readAgentCassette(database, cassette.id, actor)!;
    assert.equal(agentCassetteReviewStatus(database, row).desktopChat, true);
    for (const text of [JSON.stringify(receipt), ...audit.map(entry => entry.metadata ?? '')]) {
        for (const sentinel of [patientId, fiscalCode, 'PrivateGiven', 'PrivateFamily', 'PrivateDrug', 'PrivateTitle', 'LocalDrugName', 'LocalDiagnosisName', 'A10BA02', 'BA00']) {
            assert(!text.includes(sentinel), 'clinical or identifying value outside the sealed cassette');
        }
    }
});

test('the desktop origin is attested by the deposit receipt, not by what a paired agent seals into a cassette', async t => {
    const agent = pair(codex);
    const r = await release(t, agent);
    assert.deepEqual(agent.call({ tool: 'draft', args: { request: r.request, proposal: r.finish } }), { status: 'deposited', draftRevision: 1 });
    const [own] = cassettes(agent.mandate.id);
    assert.deepEqual((JSON.parse(own.items) as { kind: string }[]).map(item => item.kind), ['note']);
    assert.equal(agentCassetteReviewStatus(database, readAgentCassette(database, own.id, actor)!).desktopChat, true);
    const visitId = randomUUID(), itemId = randomUUID();
    const seal = (kind: 'anchor' | 'checkup', id: string, value: object) => {
        const bytes = Buffer.from(JSON.stringify(value));
        return { byteLength: bytes.length, envelope: sealAgentItemNode(publicKey, { mandateRef: agent.mandate.id, visitId, itemId: id, kind }, bytes) };
    };
    database.transaction(() => {
        const store = createAgentCassetteStore(database);
        const opened = store.open(agent.principal, visitId, seal('anchor', visitId, { fiscalCode, desktopPatientId: patientId }).envelope);
        const added = store.add(agent.principal, visitId, opened.revision, { id: itemId, kind: 'checkup', documentHash: null, ...seal('checkup', itemId, {
            values: { title: 'Controllo', date: isoDay(7) },
            origin: { channel: 'desktop_chat', basis: 'model', sourceId: 'history', sourceRevision: 'forged', evidence: [] } }) });
        store.close(agent.principal, visitId, added.revision);
    }).immediate();
    assert.deepEqual(agentCassetteReviewStatus(database, readAgentCassette(database, visitId, actor)!), {});
});

test('proposals alone deposit without a note when every released fact is left out of the visit', async t => {
    const agent = pair(claude);
    const r = await release(t, agent);
    const items = r.finish.items.map(item => ({ ...item, routing: { disposition: 'tangent' } }));
    assert.throws(() => agent.call({ tool: 'draft', args: { request: r.request, proposal: { ...r.finish, items } } } as DesktopCommand));
    const next = await release(t, agent);
    assert.deepEqual(next.propose({ ...next.finish, items: next.finish.items.map(item => ({ ...item, routing: { disposition: 'tangent' } })),
        proposals: [diagnosis([next.facts.diagnosis])] }), { status: 'deposited', draftRevision: 1, items: 1 });
    assert.deepEqual(cassettes(agent.mandate.id).map(row => (JSON.parse(row.items) as { kind: string }[]).map(item => item.kind)), [['diagnosis']]);
});

test('a refused proposal persists nothing: missing operation, revoked mandate, locked Web, changed patient, lost revision, unnamed code, duplicate', async t => {
    const refused = async (arrange: (r: Awaited<ReturnType<typeof release>>, agent: ReturnType<typeof pair>) => object | void,
        agent = pair(claude), names: typeof label | (() => null) = label) => {
        const r = await release(t, agent, undefined, names);
        const proposals = [therapy([r.facts.therapy]), checkup, diagnosis()];
        const proposal = arrange(r, agent) ?? { ...r.finish, proposals };
        const before = [chart(), stored()];
        assert.throws(() => r.propose(proposal), /desktop_chat_unavailable/u);
        assert.throws(() => r.propose({ ...r.finish, proposals }), /desktop_chat_unavailable/u);
        assert.deepEqual([chart(), stored()], before);
    };
    await refused(() => undefined, pair(claude, ['visita.proponi.terapia', 'visita.proponi.diagnosi']));
    await refused((_, agent) => { mandates.revoke(agent.mandate.id, actor, generation); });
    await refused(r => { retireSyntheticWebSession(r.session.web.session); });
    await refused(r => { r.selection.patientId = otherPatientId; });
    await refused(r => { r.selection.selectionEpoch = 2; });
    await refused(r => { r.lifetime.abort(); });
    await refused(() => { database.prepare("UPDATE therapies SET version=version+1 WHERE id='rx'").run(); });
    await refused(() => undefined, pair(claude), () => null);
    await refused(r => ({ ...r.finish, proposals: [checkup, { ...checkup, evidence: [r.facts.therapy] }] }));
    await refused(() => { database.prepare('UPDATE patients SET is_archived=1 WHERE id=?').run(patientId); });
    await assert.rejects(release(t, pair(claude)));
    database.prepare('UPDATE patients SET is_archived=0 WHERE id=?').run(patientId);
    const agent = pair(claude);
    const r = await release(t, agent);
    const kept = stored();
    assert.throws(() => r.propose({ ...r.finish, proposals: [therapy([r.projection.patient])] }), /desktop_chat_unavailable/u);
    assert.equal(stored(), kept);
    assert.deepEqual(r.propose({ ...r.finish, proposals: [therapy([r.facts.therapy])] }), { status: 'deposited', draftRevision: 1, items: 2 });
});

test('two recipients propose at the same time for the same chart: each deposit resolves only its own references', async t => {
    const session = webSession(t);
    const first = pair(claude), second = pair(codex);
    const a = await release(t, first, session), b = await release(t, second, session);
    assert.throws(() => a.propose({ ...a.finish, proposals: [therapy([b.facts.therapy])] }));
    assert.throws(() => b.propose({ ...a.finish, proposals: [checkup] }));
    assert.deepEqual(b.propose({ ...b.finish, proposals: [therapy([b.facts.therapy])] }), { status: 'deposited', draftRevision: 1, items: 2 });
    assert.deepEqual(a.propose({ ...a.finish, proposals: [checkup] }), { status: 'deposited', draftRevision: 1, items: 2 });
    assert.deepEqual([first, second].map(agent => cassettes(agent.mandate.id).map(row => (JSON.parse(row.items) as { kind: string }[]).map(item => item.kind))),
        [[['note', 'checkup']], [['note', 'therapy']]]);
});

test('composition keeps typed values, cites only facts of the selected patient and refuses duplicates or a draft that is not a deposit', () => {
    const selection = { patientId, archiveGeneration: generation, selectionEpoch: 1, visitId: null };
    const source = { selection, sourceId: 'history', revision: 'rev', operation: 'history', segments: [
        { kind: 'patient_fact', factId: 'own', reporters: [], subjectId: patientId, dayOffset: -2, value: { kind: 'checkup', status: 'planned' } },
        { kind: 'patient_fact', factId: 'foreign', reporters: [], subjectId: otherPatientId, dayOffset: 0, value: { kind: 'checkup', status: 'planned' } },
    ] } as ReturnType<typeof readDesktopSection>;
    const draft = (proposals: DesktopDraft['proposals'], action: DesktopDraft['action'] = 'finish'): DesktopDraft => ({ type: 'visit_note', action, draftRevision: 1,
        selection, sourceId: 'history', sourceRevision: 'rev', patientFacts: [], excluded: [], proposals });
    const typed = { type: 'therapy', atc: 'A10BA02', dose: 1.25, unit: 'mg' } as const;
    assert.deepEqual(composeDesktopProposals(draft([{ ...typed, evidence: ['own'] }, { type: 'checkup', evidence: [], dayOffset: 0 }]), source, day, label), [
        { kind: 'therapy', origin: { channel: 'desktop_chat', basis: 'chart', sourceId: 'history', sourceRevision: 'rev', evidence: ['Controllo programmato · ' + isoDay(-2)] },
            values: { drugName: 'LocalDrugName', atc: 'A10BA02', dosage: '1.25 mg', status: 'active', startDate: isoDay() } },
        { kind: 'checkup', origin: { channel: 'desktop_chat', basis: 'model', sourceId: 'history', sourceRevision: 'rev', evidence: [] },
            values: { title: 'Controllo', date: isoDay() } },
    ]);
    for (const invalid of [
        draft([{ ...typed, evidence: ['foreign'] }]), draft([{ ...typed, evidence: ['missing'] }]),
        draft([{ ...typed, evidence: [] }, { ...typed, evidence: ['own'] }]), draft([{ ...typed, evidence: [] }], 'refine'),
        draft(Array.from({ length: 17 }, (_, dayOffset) => ({ type: 'checkup' as const, evidence: [], dayOffset }))),
    ]) assert.throws(() => composeDesktopProposals(invalid, source, day, label), /deposit_unavailable/u);
    assert.throws(() => composeDesktopProposals(draft([{ ...typed, evidence: [] }]), source, day, () => '  '));
});
