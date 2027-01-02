import assert from 'node:assert/strict';
import test from 'node:test';
import { generateKeyPairSync, randomUUID, sign } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { sealAgentItemNode } from '../packages/agent-client/src/cassette-crypto';
import { agentBase64 } from './agent-cassette-crypto';
import { AGENT_OPERATIONS, type AgentOperation } from './agent-mandate-contract';
import { AGENT_PLAN_VERSION, agentApplicationSchema } from './agent-visit-application-contract';

const directory = mkdtempSync(join(tmpdir(), 'mediflow-confirmation-reference-'));
process.env.MEDIFLOW_DATA_DIR = directory;
process.env.MEDIFLOW_E2E_DISABLE_LEGACY_COPY = '1';
const { dbServer, openDbServer } = await import('./db-server.ts');
openDbServer();
const fixture = await import('./test-fixtures/clinical-writer-composition.ts');
fixture.seedComposition();
const { createAgentMandateStore } = await import('./agent-mandate-store.ts');
const { createAgentPairingStore } = await import('./agent-pairing-store.ts');
const { createAgentCassetteStore } = await import('./agent-cassette-store.ts');
const { createVisitConfirmationChallenge } = await import('./agent-visit-confirmation-proof.ts');
const { agentConfirmationPatientState, applyAgentVisit, applyConfirmedAgentVisit, decideAgentVisitItem, discardAgentVisit, recordDeniedAgentVisitConfirmation } = await import('./agent-visit-application.ts');
const { archiveGenerationForSession } = await import('./security/archive-session-generation.ts');
const { syntheticLoopbackRequest } = await import('./security/loopback-ingress-test-fixture.ts');
const { GET } = await import('../app/api/agent/v1/confirmation/route.ts');

const database = dbServer.$client, actor = fixture.session.userId, generation = archiveGenerationForSession(fixture.session) ?? assert.fail('missing generation');
const request = new Request('http://127.0.0.1/api/agent-mandates/incoming', { method: 'POST' });
const run = <T>(action: () => T) => database.transaction(action).immediate();
const version = () => database.prepare<[string], number>('SELECT version FROM patients WHERE id=?').pluck().get(fixture.patientId) ?? assert.fail('missing patient');
const snapshot = () => ['patients', 'therapies', 'agent_cassettes', 'audit_events'].map(table => database.prepare(`SELECT * FROM ${table}`).all());
const unverified = { status: 'unavailable', outcome: { stato: 'da_verificare' } };
const counts = { registrate: 0, giaInScheda: 0, corrette: 0, scartate: 0, restano: 0 };
const waiting = { status: 'waiting', outcome: { ...counts, stato: 'in_attesa', restano: 2 } };
const registered = { status: 'applied', outcome: { ...counts, stato: 'registrata', registrate: 2 } };
test.after(() => { database.close(); rmSync(directory, { recursive: true, force: true }); });

async function connect(operations: AgentOperation[] = [...AGENT_OPERATIONS]) {
    const keys = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
    const publicKey = agentBase64(new Uint8Array(await crypto.subtle.exportKey('raw', keys.publicKey)));
    const mandates = createAgentMandateStore(database), pairings = createAgentPairingStore(database);
    const mandate = mandates.create({ id: randomUUID(), durationMs: 43200000, operations, provider: 'local', allowsClinicalEgress: false,
        publicKey, wrappedPrivateKey: 'ENC:' + 'A'.repeat(16) + ':' + 'A'.repeat(64) }, actor, generation);
    const pairing = pairings.request('Synthetic reference agent', operations);
    pairings.approve(pairing.request.id, pairing.request.code, mandate.id, actor, generation);
    const { token } = pairings.poll(pairing.request.id, pairing.claim).credential ?? assert.fail('missing credential');
    const principal = run(() => pairings.principal(token)) ?? assert.fail('missing principal');
    return { token, principal, publicKey, revoke: () => mandates.revoke(mandate.id, actor, generation) };
}

async function visit(agent?: Awaited<ReturnType<typeof connect>>, { replaces, open = false }: { replaces?: string; open?: boolean } = {}) {
    const owner = agent ?? await connect(), { principal, publicKey } = owner, store = createAgentCassetteStore(database), id = randomUUID();
    const bytes = new TextEncoder().encode('{"text":"SYNTHETIC"}');
    const seal = (itemId: string, kind: 'anchor' | 'therapy') => sealAgentItemNode(publicKey, { mandateRef: principal.mandateRef, visitId: id, itemId, kind }, bytes);
    const therapy = () => ({ id: randomUUID(), kind: 'therapy' as const, values: { drugName: 'Farmaco sintetico ' + randomUUID(), dosage: '5 mg', startDate: '2026-11-17', status: 'active' as const } });
    const first = therapy(), items = [first, therapy()];
    let revision = run(() => store.open(principal, id, seal(id, 'anchor'), replaces)).revision;
    for (const item of items) revision = run(() => store.add(principal, id, revision, { id: item.id, kind: item.kind, envelope: seal(item.id, item.kind), byteLength: bytes.length, documentHash: null })).revision;
    const cassetteRevision = open ? revision : run(() => store.close(principal, id, revision)).revision, target = { visitId: id, cassetteRevision };
    const plan = () => agentApplicationSchema.parse({ planVersion: AGENT_PLAN_VERSION, ...target, phase: 'review', patientId: fixture.patientId, expectedVersion: version(), items });
    return { ...owner, id, cassetteRevision,
        applyOnWeb: () => { applyAgentVisit(request, fixture.session, plan()); },
        keepOne: () => { decideAgentVisitItem(request, fixture.session, { ...target, decision: 'keep', patientId: fixture.patientId, expectedVersion: version(), item: first }); },
        discard: () => { discardAgentVisit(fixture.session, { ...target, decision: 'discard_visit' }); },
        deny(reference: string = randomUUID()) {
            recordDeniedAgentVisitConfirmation({ ...principal, reference, visitId: id, revision: cassetteRevision }, 'confirmation_expired');
            return reference;
        },
        confirm(reference: string = randomUUID(), signed = true) {
            const keys = generateKeyPairSync('ec', { namedCurve: 'prime256v1' }), { x = '', y = '' } = keys.publicKey.export({ format: 'jwk' });
            const signingKey = Buffer.concat([Buffer.of(4), Buffer.from(x, 'base64url'), Buffer.from(y, 'base64url')]).toString('base64'), input = plan();
            const challenge = createVisitConfirmationChallenge({ reference, ...principal, sessionId: fixture.session.id, visitId: id, revision: cassetteRevision,
                patientId: input.patientId, patientVersion: input.expectedVersion, patientState: agentConfirmationPatientState(input.patientId, input.expectedVersion),
                fiscalCode: 'SYNTHETICXX11A11', expiresAt: Date.now() + 60_000 }, input, Buffer.from('synthetic').toString('base64'), signingKey);
            const policy = 'account-password' as const;
            const signature = sign('sha256', Buffer.from(challenge.bytes + '\n' + policy), { key: keys.privateKey, dsaEncoding: 'ieee-p1363' }).toString('base64');
            const proof = { policy, signature: signed ? signature : Buffer.alloc(64).toString('base64') };
            return { reference, receipt: applyConfirmedAgentVisit(request, fixture.session, input, { challenge, proof, assertLive() {} }) };
        } };
}

function insertAltered(eventId: string, change: Record<string, unknown>) {
    const row = { ...database.prepare<[string], Record<string, unknown>>('SELECT * FROM audit_events WHERE event_id=?').get(eventId) ?? assert.fail('missing event'), ...change, event_id: randomUUID() };
    database.prepare(`INSERT INTO audit_events (${Object.keys(row).join()}) VALUES (${Object.keys(row).map(name => '@' + name).join()})`).run(row);
}

async function read(token: string | null, reference: string) {
    const before = snapshot(), init: RequestInit = token ? { headers: { authorization: 'Bearer ' + token } } : {};
    const response = GET(syntheticLoopbackRequest('http://127.0.0.1/api/agent/v1/confirmation?reference=' + reference, init)), body = await response.json();
    assert.deepEqual(snapshot(), before, 'la lettura non scrive');
    return { http: response.status, body };
}
async function outcome(token: string, asked: string) {
    const { http, body: { reference, ...answer } } = await read(token, asked);
    assert.deepEqual([http, reference], [200, asked]);
    return answer;
}

for (const [name, decide, visitOutcome] of [
    ['registra la visita', 'applyOnWeb', registered],
    ['tiene una voce', 'keepOne', { status: 'unavailable', outcome: { ...counts, stato: 'parziale', registrate: 1, restano: 1 } }],
    ['scarta la visita', 'discard', { status: 'not_applied', outcome: { ...counts, stato: 'scartata', scartate: 2 } }],
] as const) test(`una conferma negata non prende l’esito dell’atto che ${name}, prima o dopo il diniego`, async () => {
    const f = await visit(), before = f.deny();
    assert.deepEqual(await outcome(f.token, before), waiting);
    f[decide]();
    const after = f.deny();
    for (const denied of [before, after]) assert.deepEqual(await outcome(f.token, denied), unverified);
    assert.deepEqual(await outcome(f.token, f.id), visitOutcome);
});

test('dopo un diniego la seconda conferma della stessa visita risponde solo al proprio riferimento', async () => {
    const f = await visit(), denied = f.deny(), { reference, receipt } = f.confirm();
    assert.equal(receipt.status, 'applied');
    for (const own of [reference, f.id]) assert.deepEqual(await outcome(f.token, own), registered);
    assert.deepEqual(await outcome(f.token, denied), unverified);
    const later = await visit();
    later.applyOnWeb();
    assert.ok(version() > receipt.patientVersion);
    assert.deepEqual(await outcome(f.token, reference), registered);
});

test('un riferimento presente in più visite non ne sceglie una, in qualunque ordine e anche se l’altra non è leggibile', async () => {
    const agent = await connect();
    for (const order of ['prima', 'dopo']) for (const other of [agent, undefined]) {
        const confirmed = await visit(agent), pending = await visit(other), reference = randomUUID();
        const steps = [() => confirmed.confirm(reference), () => pending.deny(reference)];
        for (const step of order === 'prima' ? steps : steps.reverse()) step();
        for (const { token } of [confirmed, pending]) assert.deepEqual(await outcome(token, reference), unverified, order);
        assert.deepEqual(await outcome(confirmed.token, confirmed.id), registered);
        assert.deepEqual(await outcome(pending.token, pending.id), waiting);
    }
    const first = await visit(agent), second = await visit(agent), twice = first.deny();
    second.deny(twice);
    assert.deepEqual(await outcome(agent.token, twice), unverified);
    const shared = first.deny(), denial = database.prepare<[string], string>('SELECT event_id FROM audit_events WHERE request_id=?').pluck().get(shared) ?? assert.fail('missing denial');
    assert.deepEqual(await outcome(agent.token, shared), waiting);
    insertAltered(denial, { subject_ref: second.id, mandate_ref: randomUUID() });
    assert.deepEqual(await outcome(agent.token, shared), unverified);
});

test('un riferimento uguale all’identificativo di una visita resta da verificare, senza toccare le altre letture', async () => {
    const agent = await connect(), named = await visit(agent), denied = await visit(agent), foreign = await visit();
    named.applyOnWeb();
    assert.deepEqual(await outcome(agent.token, named.id), registered);
    denied.deny(named.id);
    denied.deny(foreign.id);
    for (const reference of [named.id, foreign.id]) assert.deepEqual(await outcome(agent.token, reference), unverified);
    assert.deepEqual(await outcome(foreign.token, foreign.id), unverified);
    assert.deepEqual(await outcome(agent.token, denied.id), waiting);
});

test('senza la prova completa della propria scrittura il riferimento non eredita lo stato della visita', async () => {
    const f = await visit(), stranger = await connect(), { reference, receipt } = f.confirm();
    const metadata = JSON.parse(database.prepare<[string], string>('SELECT redacted_metadata FROM audit_events WHERE event_id=?').pluck().get(receipt.eventId) ?? assert.fail('missing receipt'));
    const without = (flag: string): string[] => metadata.flags.filter((value: string) => !value.startsWith(flag));
    const altered = (change: Record<string, unknown>) => ({ redacted_metadata: JSON.stringify({ ...metadata, ...change }) });
    const ask = async (change: Record<string, unknown>, token = f.token) => {
        const copy = randomUUID();
        insertAltered(receipt.eventId, { ...change, request_id: copy });
        return outcome(token, copy);
    };
    assert.deepEqual(await ask({}), registered);
    for (const change of [
        ...['confirmation:', 'cassette_complete', 'revision:'].map(flag => altered({ flags: without(flag) })), altered({ flags: [...without('revision:'), 'revision:1'] }),
        ...[0, undefined, true, '2'].map(resourceVersion => altered({ resourceVersion })),
        { outcome: 'denied' }, { mandate_ref: randomUUID() }, { actor_ref: 'synthetic-other' }, { proposer_ref: randomUUID() }, { source_surface: 'web' },
        ...['{x', '', null].map(redacted_metadata => ({ redacted_metadata })),
    ]) for (const token of [f.token, stranger.token]) assert.deepEqual(await ask(change, token), unverified, JSON.stringify(change));
    for (const own of [reference, f.id]) assert.deepEqual(await outcome(f.token, own), registered);
});

async function answersToApplied(agent: Awaited<ReturnType<typeof visit>>, target: Awaited<ReturnType<typeof visit>>) {
    const { eventId } = agent.confirm().receipt;
    const metadata = JSON.parse(database.prepare<[string], string>('SELECT redacted_metadata FROM audit_events WHERE event_id=?').pluck().get(eventId) ?? assert.fail('missing receipt'));
    const flags = metadata.flags.map((flag: string) => flag.startsWith('revision:') ? 'revision:' + target.cassetteRevision : flag);
    const proof = (change = {}) => ({ redacted_metadata: JSON.stringify({ ...metadata, flags, ...change }) });
    const answers = [];
    for (const change of [proof(), { ...proof(), outcome: 'denied' }, proof({ resourceVersion: undefined })]) {
        const reference = randomUUID();
        insertAltered(eventId, { ...change, subject_ref: target.id, request_id: reference });
        answers.push(await outcome(agent.token, reference));
    }
    return answers;
}

test('se una correzione sostituisce la visita, il riferimento di una conferma resta da verificare e solo la visita indica la sostituzione', async () => {
    const agent = await visit(), f = await visit(agent), before = f.deny();
    assert.deepEqual(await outcome(f.token, before), waiting);
    const correction = await visit(agent, { replaces: f.id }), after = f.deny();
    for (const denied of [before, after]) assert.deepEqual(await outcome(f.token, denied), unverified);
    assert.deepEqual(await answersToApplied(agent, f), [unverified, unverified, unverified]);
    assert.deepEqual(await outcome(f.token, f.id), { status: 'unavailable', outcome: { stato: 'sostituita', da: correction.id } });
    assert.deepEqual(await outcome(f.token, correction.id), waiting);
});

test('su una visita ancora aperta il riferimento di una conferma resta da verificare e solo la visita risulta incompleta', async () => {
    const agent = await visit(), f = await visit(agent, { open: true });
    assert.deepEqual(await outcome(f.token, f.deny()), unverified);
    assert.deepEqual(await answersToApplied(agent, f), [unverified, unverified, unverified]);
    assert.deepEqual(await outcome(f.token, f.id), { status: 'unavailable', outcome: { stato: 'incompleta' } });
});

test('il diniego di lettura resta distinto dall’atto rifiutato, che non scrive e non prende un esito', async () => {
    const f = await visit(), stranger = await connect(), limited = await connect(AGENT_OPERATIONS.filter(operation => operation !== 'visita.chiudi'));
    const refused = randomUUID(), before = snapshot();
    assert.throws(() => f.confirm(refused, false), /AGENT_APPLICATION_DENIED/u);
    assert.deepEqual(snapshot(), before);
    assert.deepEqual(await outcome(f.token, refused), unverified);
    f.deny(refused);
    assert.deepEqual(await outcome(f.token, refused), waiting);
    for (const reference of [refused, f.id, randomUUID()]) assert.deepEqual(await outcome(stranger.token, reference), unverified);
    const denied = (http: number) => ({ http, body: { code: 'AGENT_CHANNEL_DENIED' } });
    assert.deepEqual(await read(null, refused), denied(401));
    assert.deepEqual(await read(limited.token, refused), denied(403));
    f.revoke();
    assert.deepEqual(await read(f.token, refused), denied(401));
});
