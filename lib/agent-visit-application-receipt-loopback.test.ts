import assert from 'node:assert/strict';
import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { sealAgentItemNode } from '../packages/agent-client/src/cassette-crypto';
import { agentBase64, type AgentItemKind } from './agent-cassette-crypto';
import { demoIdentifier } from './fixtures/demo-identifiers.mjs';
import { isValidItalianTaxCode } from './patient-identity';
import { VISIT_OPERATIONS } from './agent-mandate-contract';
import { reviewedAgentApplicationSchema, type AgentApplicationReceipt, type IncomingAgentCassette, type ReviewedAgentApplicationInput } from './agent-visit-application-contract';
import { encryptData, generateMasterKey } from './security/security';
import { presentedWebSessionProof, webSessionProofBindings } from './security/web-session-proof';
import { WEB_CONTROL_LOCATOR_HEADER, WEB_SESSION_LOCATOR_HEADER } from './security/web-session-proof-header';

const directory = mkdtempSync(join(tmpdir(), 'mediflow-receipt-loopback-'));
process.env.MEDIFLOW_DATA_DIR = directory;
process.env.MEDIFLOW_E2E_DISABLE_LEGACY_COPY = '1';
const origin = 'http://127.0.0.1:3100', inbox = '/api/agent-mandates/incoming', clinic = 'synthetic-loopback-clinic';
const browser = new EventTarget();
let reloads = 0;
const page = { window: globalThis, document: { cookie: 'ambulatory_id=' + clinic }, location: { origin, href: origin + '/da-decidere', pathname: '/da-decidere', reload: () => { reloads++; } },
    addEventListener: browser.addEventListener.bind(browser), removeEventListener: browser.removeEventListener.bind(browser), dispatchEvent: browser.dispatchEvent.bind(browser) };
for (const [name, value] of Object.entries(page)) Object.defineProperty(globalThis, name, { configurable: true, writable: true, value });

const arriving = new AsyncLocalStorage<Headers>();
const { installNetworkPatientCookieFixture } = await import('./network-patient-authority-test-fixture.ts');
const removeCookies = installNetworkPatientCookieFixture(directory, { cookies: new Map([['ambulatory_id', clinic]]), get headers() { return arriving.getStore() ?? new Headers(); } });
const { dbServer, openDbServer } = await import('./db-server.ts');
const database = openDbServer();
const { ambulatories, patients, patientsToAmbulatories, users } = await import('./schema.ts');
const { currentArchiveGeneration } = await import('./security/archive-session-generation.ts');
const { issueSyntheticWebSessionContext, retireSyntheticWebSession } = await import('./security/web-auth-lifecycle-owner-test-fixture.ts');
const { syntheticLoopbackRequest } = await import('./security/loopback-ingress-test-fixture.ts');
const { createAgentMandateStore } = await import('./agent-mandate-store.ts');
const { createAgentPairingStore } = await import('./agent-pairing-store.ts');
const { createAgentCassetteStore } = await import('./agent-cassette-store.ts');
const routes = {
    '/api/patients': await import('../app/api/patients/route.ts'),
    '/api/observations': await import('../app/api/observations/route.ts'),
    '/api/context': await import('../app/api/context/route.ts'),
    '/api/auth/profile': await import('../app/api/auth/profile/route.ts'),
    [inbox]: await import('../app/api/agent-mandates/incoming/route.ts'),
    [inbox + '/items']: await import('../app/api/agent-mandates/incoming/items/route.ts'),
};
const patientRoute = await import('../app/api/patients/[id]/route.ts');

const doctor = { id: 'synthetic-loopback-doctor', username: ['synthetic', 'loopback', 'doctor'].join('-'), role: 'admin' };
dbServer.insert(users).values({ ...doctor, displayName: 'Medico Sintetico', passwordHash: 'unused', encryptedMasterKey: 'synthetic', salt: 'synthetic' }).run();
dbServer.insert(ambulatories).values({ id: clinic, name: 'Ambulatorio sintetico', isDefault: true }).run();
const generation = currentArchiveGeneration();
let signedIn = issueSyntheticWebSessionContext(doctor, 'first');

type Sent = { pathname: string; body: string; status?: number };
type Fault = { outgoing?: (init: { headers: Headers; body: string }) => void; returning?: (response: Response) => Response | Promise<Response> };
const sent: Sent[] = [], faults: Fault[] = [], proofReads: number[] = [];
let readFault: (() => Response) | undefined;
let alteredRead: ((row: IncomingAgentCassette) => Response) | undefined;

async function handle(url: URL, method: string, headers: Headers, body?: string): Promise<Response> {
    const request = syntheticLoopbackRequest(url, { method, headers, ...(body !== undefined && { body }) });
    return arriving.run(request.headers, async () => {
        const id = /^\/api\/patients\/([^/]+)$/u.exec(url.pathname)?.[1];
        if (id) return patientRoute.GET(request, { params: Promise.resolve({ id }) });
        const route = Object.entries(routes).find(([pathname]) => pathname === url.pathname)?.[1] ?? assert.fail('unexpected route ' + url.pathname);
        const handler: unknown = Reflect.get(route, method);
        assert.ok(typeof handler === 'function');
        return handler(request);
    });
}
globalThis.fetch = async (input, init) => {
    const url = new URL(String(input), origin), method = init?.method ?? 'GET', headers = new Headers(init?.headers);
    init?.signal?.throwIfAborted();
    headers.set('Sec-Fetch-Site', 'same-origin');
    if (url.pathname === '/api/auth/check') return Response.json({ status: 'ok', hasSession: true, archiveGeneration: generation }, { headers: { ETag: '"synthetic-loopback"' } });
    if (url.pathname === '/api/auth/tab-access') {
        const { controlId, session } = signedIn;
        webSessionProofBindings.bind(controlId, session.id, session.expiresAt, presentedWebSessionProof(headers)!);
        return new Response(null, { status: 204, headers: { [WEB_CONTROL_LOCATOR_HEADER]: controlId, [WEB_SESSION_LOCATOR_HEADER]: session.id } });
    }
    if (method === 'GET') {
        if (readFault && url.pathname === inbox) return readFault();
        const response = await handle(url, method, headers);
        if (url.searchParams.has('visit')) proofReads.push(response.status);
        if (alteredRead && url.pathname === inbox && url.searchParams.has('visit') && response.status === 200) {
            return alteredRead(await response.json());
        }
        return response;
    }
    headers.set('Origin', origin);
    const request = { headers, body: String(init?.body) }, call: Sent = { pathname: url.pathname, body: request.body }, fault = faults.shift();
    sent.push(call);
    fault?.outgoing?.(request);
    const response = await handle(url, method, request.headers, request.body);
    call.status = response.status;
    return fault?.returning ? fault.returning(response) : response;
};
const { installArchiveGenerationTransport, checkAuthHealthRequest } = await import('./security/client-auth-api.ts');
const { db } = await import('./db.ts');
const incoming = await import('./agent-incoming.ts');
const removeTransport = installArchiveGenerationTransport();
const masterKey = await generateMasterKey();
db.setKey(masterKey);
assert.equal((await checkAuthHealthRequest()).controlState, 'accepted');
const present = () => fetch('/api/auth/tab-access', { method: 'POST' });
await present();
async function signInAgain() {
    signedIn = issueSyntheticWebSessionContext(doctor, randomUUID());
    await present();
}
test.afterEach(() => { readFault = undefined; assert.equal(faults.splice(0).length, 0); });
test.after(() => {
    db.setKey(null);
    removeTransport();
    removeCookies();
    database.close();
    rmSync(directory, { recursive: true, force: true });
});

const lost = () => Response.error();
const notApplied = 'La visita non è stata applicata. Rileggi la cassetta.';
const uncertain = 'Ricevuta non verificabile. Controlla la visita prima di decidere di nuovo.';
const tables = ['entries', 'attachments', 'therapies', 'observations', 'patients', 'patients_to_ambulatories', 'audit_events'];
const snapshot = () => tables.map(table => database.prepare(`SELECT * FROM ${table}`).all());
const count = (table: string, patientId: string) => database.prepare(`SELECT count(*) FROM ${table} WHERE patient_id=?`).pluck().get(patientId);
const version = (id: string) => Number(database.prepare('SELECT version FROM patients WHERE id=?').pluck().get(id));
const bump = (id: string) => database.prepare('UPDATE patients SET version=version+1 WHERE id=?').run(id);
const groupAudit = (visitId: string) => database.prepare<[string], { event_id: string; redacted_metadata: string }>(
    "SELECT event_id, redacted_metadata FROM audit_events WHERE event_type='agent.visit.applied' AND subject_ref=? ORDER BY rowid").all(visitId)
    .map(row => {
        const { resourceVersion, reasonCode, counts } = JSON.parse(row.redacted_metadata);
        return { eventId: row.event_id, patientVersion: Number(resourceVersion), applicationDigest: String(reasonCode), itemCount: Number(counts) };
    });
const itemAudit = (visitId: string) => database.prepare<[string], { event_type: string; subject_ref: string }>(
    "SELECT event_type, subject_ref FROM audit_events WHERE event_type IN ('agent.item.applied','agent.item.discarded') AND request_id=? ORDER BY rowid").all(visitId)
    .map(row => [row.event_type, row.subject_ref]);

function addChart(taxCode = '') {
    const id = randomUUID();
    dbServer.insert(patients).values({ id, ambulatoryId: clinic, firstName: 'Xdemo', lastName: 'Zcase', taxCode, identifierType: taxCode ? 'cf' : 'none', birthYear: 1950, birthDatePrecision: 'estimated', version: 1 }).run();
    dbServer.insert(patientsToAmbulatories).values({ patientId: id, ambulatoryId: clinic }).run();
    return id;
}
const taxCode = (body: string) => [...'ABCDEFGHIJKLMNOPQRSTUVWXYZ'].map(letter => body + letter).find(isValidItalianTaxCode) ?? assert.fail('missing synthetic code');
const measure = { codeSystem: 'LOINC', code: '2345-7', display: 'Glucosio', unitSystem: 'UCUM', unitCode: 'mg/dL', value: '100', observedAt: '2026-11-17' };
const proposals = { note: { text: 'Tosse.' }, transcription: { text: 'Paziente Xdemo Zcase.' }, diagnosis: { values: { description: '' } }, observation: { values: measure } };
type Proposal = keyof typeof proposals;
async function deposit(kinds: Proposal[], anchor: object = { identifierType: 'none' }) {
    const keys = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
    const wrapped = await encryptData(agentBase64(new Uint8Array(await crypto.subtle.exportKey('pkcs8', keys.privateKey))), masterKey);
    const publicKey = agentBase64(new Uint8Array(await crypto.subtle.exportKey('raw', keys.publicKey)));
    const pairings = createAgentPairingStore(database), store = createAgentCassetteStore(database);
    const mandate = createAgentMandateStore(database).create({ id: randomUUID(), durationMs: 43200000, operations: [...VISIT_OPERATIONS], provider: 'local', allowsClinicalEgress: false,
        publicKey, wrappedPrivateKey: `ENC:${wrapped.iv}:${wrapped.data}` }, doctor.id, generation);
    const pairing = pairings.request('Synthetic agent', [...VISIT_OPERATIONS]);
    pairings.approve(pairing.request.id, pairing.request.code, mandate.id, doctor.id, generation);
    const { token } = pairings.poll(pairing.request.id, pairing.claim).credential ?? assert.fail('missing credential');
    const run = <T>(action: () => T) => database.transaction(action).immediate();
    const principal = run(() => pairings.principal(token)!), visitId = randomUUID();
    const seal = (itemId: string, kind: AgentItemKind, value: unknown) => {
        const bytes = new TextEncoder().encode(JSON.stringify(value));
        return { byteLength: bytes.length, envelope: sealAgentItemNode(publicKey, { mandateRef: mandate.id, visitId, itemId, kind }, bytes) };
    };
    let receipt = run(() => store.open(principal, visitId, seal(visitId, 'anchor', anchor).envelope));
    const ids = kinds.map(kind => {
        const id = randomUUID();
        receipt = run(() => store.add(principal, visitId, receipt.revision, { id, kind, ...seal(id, kind, proposals[kind]), documentHash: null }));
        return id;
    });
    receipt = run(() => store.close(principal, visitId, receipt.revision));
    return { visitId, ids, revision: receipt.revision };
}
type Deposited = Awaited<ReturnType<typeof deposit>>;
const shown = ({ visitId }: Deposited) => incoming.agentIncomingSnapshot().visits.find(review => review.visit.cassette.id === visitId);
const failure = ({ visitId }: Deposited) => incoming.agentIncomingSnapshot().applicationErrors.get(visitId)?.message;
const apply = ({ visitId }: Deposited) => incoming.applyReviewedAgentVisits([visitId]);
const empty = () => database.prepare('DELETE FROM agent_cassettes').run();
async function visitFor(kinds: Proposal[]) {
    empty();
    const chartId = addChart(), visit = await deposit(kinds);
    await incoming.refreshAgentIncoming();
    await incoming.chooseAgentRecipient(`${visit.visitId}:${visit.revision}`, { chartId, owners: {} });
    assert.equal(shown(visit)?.patient?.id, chartId);
    sent.length = proofReads.length = 0;
    return { ...visit, chartId };
}
const decide = (visit: Deposited, index: number, decision: NonNullable<Parameters<typeof incoming.stageNewAgentVisitItem>[3]>) =>
    incoming.stageNewAgentVisitItem(visit.visitId, visit.revision, visit.ids[index]!, decision);
const named = { decision: 'correct', correction: { description: 'Ipertensione sintetica' } } as const;
const post = (body: object) => fetch(inbox, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
const sentInput = (index: number): ReviewedAgentApplicationInput => JSON.parse(sent[index]!.body);
const proofs = async ({ visitId }: Deposited) => {
    const row: IncomingAgentCassette = await (await fetch(inbox + '?visit=' + visitId)).json();
    return row.applications;
};

test('tre gruppi della stessa visita: l’esame non entra mai, le altre voci sì, e ogni ricevuta conserva la sua versione', async () => {
    const visit = await visitFor(['note', 'transcription', 'diagnosis', 'observation']), [note, transcription, diagnosis, exam] = visit.ids;
    assert.equal(decide(visit, 3, { decision: 'keep' }), false);
    assert.equal(await apply(visit), 1);
    const first = sentInput(0);
    assert.deepEqual([first.items.map(item => item.id), first.deferredItemIds], [[note, transcription], [diagnosis, exam]]);
    assert.deepEqual([version(visit.chartId), count('entries', visit.chartId), count('observations', visit.chartId)], [2, 2, 0]);

    const stable = snapshot(), observation = { id: exam!, kind: 'observation' as const, values: { ...measure, notes: first.items[0]!.kind === 'note' ? first.items[0].values.content : assert.fail() } };
    const direct = { ...first, applicationId: randomUUID(), expectedVersion: 2, items: [observation], deferredItemIds: [diagnosis!] };
    for (const input of [direct, { ...direct, decisions: [{ itemId: exam!, decision: 'keep' as const }] }, { ...direct, decisions: [{ itemId: exam!, decision: 'correct' as const }] }]) {
        assert.ok(reviewedAgentApplicationSchema.safeParse(input).success);
        const refusal = await post(input);
        assert.deepEqual([refusal.status, (await refusal.json()).status], [409, 'not_applied']);
        assert.deepEqual(snapshot(), stable);
    }

    assert.equal(decide(visit, 2, named), true);
    assert.equal(await apply(visit), 1);
    assert.deepEqual([version(visit.chartId), shown(visit)?.appliedItemIds.toSorted()], [3, [note, transcription, diagnosis].toSorted()]);
    assert.equal(decide(visit, 3, { decision: 'discard' }), true);
    assert.equal(await apply(visit), 1);
    assert.deepEqual([shown(visit), failure(visit), version(visit.chartId), count('observations', visit.chartId)], [undefined, undefined, 3, 0]);
    assert.deepEqual(itemAudit(visit.visitId), [...[note, transcription, diagnosis].map(id => ['agent.item.applied', id]), ['agent.item.discarded', exam]]);

    const recorded = groupAudit(visit.visitId);
    assert.deepEqual(recorded.map(({ patientVersion }) => patientVersion), [2, 3, 3]);
    bump(visit.chartId);
    assert.deepEqual(await proofs(visit), recorded);
    const settled = snapshot(), inputs = sent.filter(({ status }) => status === 200).map(({ body }) => JSON.parse(body));
    assert.equal(inputs.length, 3);
    for (const [index, input] of inputs.entries()) {
        const receipt: AgentApplicationReceipt = await (await post(input)).json();
        const { eventId, patientVersion, applicationDigest, itemCount } = receipt;
        assert.deepEqual({ eventId, patientVersion, applicationDigest, itemCount }, recorded[index]);
    }
    assert.deepEqual(snapshot(), settled);
});

test('la versione del gruppo distingue due aggiornamenti del profilo da una voce ripetuta', async () => {
    for (const repeated of [false, true]) {
        const visit = await visitFor(['note', 'diagnosis', 'diagnosis', 'observation']);
        assert.deepEqual(shown(visit)?.blockers, []);
        assert.equal(decide(visit, 1, named), true);
        assert.equal(decide(visit, 2, repeated ? named : { decision: 'correct', correction: { description: 'Seconda diagnosi sintetica' } }), true);
        faults.push({ returning: lost });
        assert.equal(await apply(visit), 1);
        const expected = repeated ? 2 : 3;
        assert.deepEqual([sent.length, sent[0]?.status, failure(visit), version(visit.chartId)], [1, 200, undefined, expected]);
        const recorded = groupAudit(visit.visitId);
        assert.deepEqual(recorded.map(({ patientVersion }) => patientVersion), [expected]);
        assert.deepEqual(shown(visit)?.appliedItemIds.toSorted(), visit.ids.slice(0, 3).toSorted());
        assert.deepEqual([count('entries', visit.chartId), count('observations', visit.chartId)], [1, 0]);
        bump(visit.chartId);
        assert.deepEqual(await proofs(visit), recorded);
        assert.equal(sent.length, 1);
    }
});

test('risposta persa dopo la scrittura: una sola richiesta e la prova si rilegge dal gestore', async () => {
    const visit = await visitFor(['note', 'diagnosis', 'observation']);
    faults.push({ returning: lost });
    assert.equal(await apply(visit), 1);
    assert.deepEqual([sent.length, sent[0]?.status, failure(visit), shown(visit)?.appliedItemIds], [1, 200, undefined, visit.ids.slice(0, 1)]);
    assert.deepEqual([groupAudit(visit.visitId).length, count('entries', visit.chartId), version(visit.chartId)], [1, 1, 2]);
});

const alteredProofs: Record<string, (row: IncomingAgentCassette) => Response> = {
    'due eventi per lo stesso gruppo': row => {
        const one = row.applications?.[0];
        assert.ok(one);
        return Response.json({ ...row, applications: [one, { ...one, eventId: randomUUID(), patientVersion: one.patientVersion + 1 }] });
    },
    'voci mancanti nella stessa visita': row => Response.json({ ...row, appliedItemIds: [] }),
    'voci applicate con un altro id': row => Response.json({ ...row, appliedItemIds: [randomUUID()] }),
    'manca la scheda su cui è avvenuta la scrittura': row => Response.json({ ...row, recipientIds: [] }),
    'la scheda della visita è un’altra': row => Response.json({ ...row, recipientIds: [randomUUID()] }),
    'due schede possibili': row => Response.json({ ...row, recipientIds: [...(row.recipientIds ?? []), randomUUID()] }),
    'conteggio non coerente con il gruppo': row => Response.json({ ...row,
        applications: row.applications?.map(proof => ({ ...proof, itemCount: 2 })) }),
    'stesso evento dichiarato per due gruppi': row => Response.json({ ...row, applications: [
        ...(row.applications ?? []), { ...row.applications?.[0], applicationDigest: 'a'.repeat(64) },
    ] }),
    'risposta 202 alla rilettura': row => Response.json(row, { status: 202 }),
    'cassetta diversa': row => Response.json({ ...row, id: randomUUID() }),
    'revisione diversa': row => Response.json({ ...row, revision: row.revision + 1 }),
    'archivio diverso': row => Response.json({ ...row, archiveGeneration: randomUUID() }),
    'versione successiva non scritta dal gruppo': row => Response.json({ ...row,
        applications: row.applications?.map(proof => ({ ...proof, patientVersion: 3 })) }),
};
for (const [label, alter] of Object.entries(alteredProofs)) {
    test('prova non univoca in rilettura, ' + label, async () => {
        const visit = await visitFor(['note', 'diagnosis']);
        try {
            faults.push({ returning: () => { alteredRead = alter; return lost(); } });
            assert.equal(await apply(visit), 0);
            assert.equal(failure(visit), uncertain);
            await incoming.refreshAgentIncoming();
            assert.equal(failure(visit), uncertain);
            assert.deepEqual([sent.length, count('entries', visit.chartId), groupAudit(visit.visitId).length], [1, 1, 1]);
        } finally { alteredRead = undefined; }
        await incoming.refreshAgentIncoming();
        assert.deepEqual([failure(visit), sent.length, version(visit.chartId)], [undefined, 1, 2]);
    });
}

test('la versione della risposta diretta deve appartenere al gruppo scritto', async () => {
    const visit = await visitFor(['note', 'diagnosis']);
    try {
        faults.push({ returning: async response => {
            const receipt: AgentApplicationReceipt = await response.json();
            bump(visit.chartId);
            readFault = lost;
            return Response.json({ ...receipt, patientVersion: version(visit.chartId) });
        } });
        assert.equal(await apply(visit), 0);
        assert.equal(failure(visit), uncertain);
    } finally { readFault = undefined; }
    await incoming.refreshAgentIncoming();
    assert.deepEqual([failure(visit), sent.length, groupAudit(visit.visitId).map(row => row.patientVersion), version(visit.chartId)], [undefined, 1, [2], 3]);
});

test('la presa in carico con 202 non conferma il gruppo senza una rilettura', async () => {
    const visit = await visitFor(['note', 'diagnosis']);
    try {
        faults.push({ returning: async response => { readFault = lost; return Response.json(await response.json(), { status: 202 }); } });
        assert.equal(await apply(visit), 0);
        assert.equal(failure(visit), uncertain);
    } finally { readFault = undefined; }
    await incoming.refreshAgentIncoming();
    assert.deepEqual([failure(visit), sent.length, groupAudit(visit.visitId).length, version(visit.chartId)], [undefined, 1, 1, 2]);
});

test('scarto dell’esame e scrittura nello stesso gruppo: la ricevuta vera, diretta o riletta, conta entrambi', async () => {
    for (const fault of [{}, { returning: lost }]) {
        const visit = await visitFor(['note', 'observation']), [note, exam] = visit.ids, receipts: AgentApplicationReceipt[] = [];
        assert.equal(decide(visit, 1, { decision: 'discard' }), true);
        faults.push({ returning: async response => {
            receipts.push(await response.clone().json());
            return 'returning' in fault ? lost() : response;
        } });
        proofReads.length = 0;
        assert.equal(await apply(visit), 1);
        assert.deepEqual([sent.length, receipts[0]?.itemCount, receipts[0]?.discardedItemCount, failure(visit), shown(visit)], [1, 1, 1, undefined, undefined]);
        assert.equal(proofReads.length, 'returning' in fault ? 2 : 1);
        assert.deepEqual([count('entries', visit.chartId), count('observations', visit.chartId), version(visit.chartId)], [1, 0, 2]);
        assert.deepEqual(itemAudit(visit.visitId), [['agent.item.applied', note], ['agent.item.discarded', exam]]);
    }
});

test('sessione finita fra scrittura e rilettura: il diniego della lettura resta incerto, poi la stessa prova risolve senza inviare', async () => {
    const visit = await visitFor(['note', 'diagnosis']);
    faults.push({ returning: () => { retireSyntheticWebSession(signedIn.session); proofReads.length = 0; return lost(); } });
    assert.equal(await apply(visit), 0);
    assert.ok(proofReads.length > 0 && proofReads.every(status => status === 403));
    assert.deepEqual([sent.length, failure(visit), count('entries', visit.chartId), groupAudit(visit.visitId).length], [1, uncertain, 1, 1]);
    await signInAgain();
    await incoming.refreshAgentIncoming();
    assert.deepEqual([sent.length, failure(visit), shown(visit)?.appliedItemIds, count('entries', visit.chartId)], [1, undefined, visit.ids.slice(0, 1), 1]);
});

test('due gruppi sulla stessa visita: la prova del primo non vale per il secondo', async () => {
    const visit = await visitFor(['note', 'diagnosis', 'observation']);
    let firstReceipt = '';
    faults.push({ returning: async response => { firstReceipt = await response.clone().text(); return response; } });
    assert.equal(await apply(visit), 1);
    assert.equal(decide(visit, 1, named), true);
    const before = snapshot();
    faults.push({ outgoing: () => { throw new TypeError('SYNTHETIC_NEVER_SENT'); } });
    assert.equal(await apply(visit), 0);
    assert.deepEqual([sent.length, sent[1]?.status, failure(visit), (await proofs(visit))?.length], [2, undefined, uncertain, 1]);
    assert.deepEqual(snapshot(), before);

    await incoming.refreshAgentIncoming();
    assert.equal(failure(visit), uncertain);
    assert.equal(decide(visit, 1, named), true);
    faults.push({ returning: () => { readFault = lost; return new Response(firstReceipt, { headers: { 'Content-Type': 'application/json' } }); } });
    assert.equal(await apply(visit), 0);
    assert.deepEqual([sent[2]?.status, failure(visit), version(visit.chartId)], [200, uncertain, 3]);
    readFault = undefined;
    await incoming.refreshAgentIncoming();
    assert.deepEqual([failure(visit), sent.length, groupAudit(visit.visitId).map(({ patientVersion }) => patientVersion)], [undefined, 3, [2, 3]]);
});

test('un rifiuto del gestore è certo e non lascia effetti; la stessa visita poi si applica', async () => {
    const refusals: Array<[string, number, (visit: { chartId: string }, request: { headers: Headers; body: string }) => void, () => unknown]> = [
        ['sessione finita prima dell’invio', 403, () => { retireSyntheticWebSession(signedIn.session); }, signInAgain],
        ['altra origine', 403, (_visit, { headers }) => { headers.set('Origin', 'http://127.0.0.1:3999'); }, () => undefined],
        ['archivio sostituito', 403, () => { database.prepare('UPDATE archive_generation SET generation=?').run(randomUUID()); },
            () => { database.prepare('UPDATE archive_generation SET generation=?').run(generation); return signInAgain(); }],
        ['scheda cambiata dopo il controllo del client', 409, ({ chartId }) => { bump(chartId); }, () => undefined],
        ['corpo troncato', 409, (_visit, request) => { request.body = request.body.slice(0, -1); }, () => undefined],
        ['scrittura interrotta', 409, () => { database.exec("CREATE TRIGGER synthetic_fault BEFORE INSERT ON audit_events WHEN NEW.event_type='agent.visit.applied' BEGIN SELECT RAISE(ABORT, 'SYNTHETIC_FAULT'); END"); },
            () => { database.exec('DROP TRIGGER synthetic_fault'); }],
    ];
    for (const [name, status, spoil, restore] of refusals) {
        const visit = await visitFor(['note', 'diagnosis']);
        let before = snapshot();
        faults.push({ outgoing: request => { spoil(visit, request); before = snapshot(); } });
        assert.equal(await apply(visit), 0, name);
        assert.deepEqual([sent.length, sent[0]?.status, failure(visit)], [1, status, notApplied], name);
        assert.deepEqual(snapshot(), before, name);
        await restore();
        await incoming.refreshAgentIncoming();
        assert.equal(failure(visit), notApplied, name);
        assert.equal(await apply(visit), 1, name);
        assert.deepEqual([sent.length, count('entries', visit.chartId), groupAudit(visit.visitId).length], [2, 1, 1], name);
    }
});

test('generazione dell’archivio diversa da quella della pagina: nessun effetto, ricarica e nessuna conferma', async () => {
    const visit = await visitFor(['note', 'diagnosis']), before = snapshot();
    faults.push({ outgoing: ({ headers }) => { headers.set('x-mediflow-archive-generation', randomUUID()); } });
    assert.equal(await apply(visit), 0);
    assert.deepEqual([sent[0]?.status, reloads, failure(visit)], [409, 1, uncertain]);
    assert.deepEqual(snapshot(), before);
});

test('«Applica tutte» dopo una risposta persa prosegue dalla versione scritta, non da quella odierna', async () => {
    for (const [answer, code] of [['ricevuta', 152], ['persa', 158], ['persa e scheda mossa', 161]] as const) {
        empty();
        const fiscalCode = taxCode(demoIdentifier(code)), chartId = addChart(fiscalCode), moved = answer === 'persa e scheda mossa';
        const visits = [await deposit(['note'], { fiscalCode }), await deposit(['note'], { fiscalCode })], withExam = await deposit(['note', 'observation'], { fiscalCode });
        await incoming.refreshAgentIncoming();
        sent.length = 0;
        faults.push({ returning: response => {
            if (moved) bump(chartId);
            return answer === 'ricevuta' ? response : lost();
        } });
        assert.equal(await incoming.applyAllReadyAgentVisits(), moved ? 1 : 2, answer);
        const written = sentInput(0).visitId, other = visits.find(({ visitId }) => visitId !== written)!;
        assert.deepEqual(groupAudit(written).map(({ patientVersion }) => patientVersion), [2], answer);
        assert.deepEqual([sent.length, count('entries', chartId), version(chartId)], moved ? [1, 1, 3] : [2, 2, 3], answer);
        assert.equal(failure(other), moved ? 'La scheda è cambiata. Rileggi le differenze prima di applicare la visita.' : undefined);
        assert.deepEqual([shown(withExam)?.appliedItemIds, count('observations', chartId)], [[], 0], answer);
    }
});

test('scheda nuova con risposta persa: una sola scheda, l’esame resta fuori anche se inviato a mano', async () => {
    empty();
    const visit = await deposit(['note', 'observation']), identity = { taxCode: '', firstName: 'Prova', lastName: 'Esempio', birthDate: '1960-02-03' };
    await incoming.refreshAgentIncoming();
    sent.length = 0;
    let before = snapshot();
    faults.push({ outgoing: request => {
        const input: ReviewedAgentApplicationInput = JSON.parse(request.body), [note] = input.items;
        assert.ok(note?.kind === 'note');
        request.body = JSON.stringify({ ...input, deferredItemIds: [], items: [note, { id: visit.ids[1], kind: 'observation', values: { ...measure, notes: note.values.content } }] });
        assert.ok(reviewedAgentApplicationSchema.safeParse(JSON.parse(request.body)).success);
        before = snapshot();
    } });
    const create = () => incoming.applyReviewedAgentVisitAndCreatePatient({ visitId: visit.visitId, revision: visit.revision, identity });
    assert.equal(await create(), 0);
    assert.deepEqual([sent[0]?.status, failure(visit)], [409, notApplied]);
    assert.deepEqual(snapshot(), before);
    faults.push({ returning: lost });
    assert.equal(await create(), 1);
    assert.deepEqual([sent.length, count('entries', visit.visitId), count('observations', visit.visitId), version(visit.visitId)], [2, 1, 0, 2]);
    assert.deepEqual([shown(visit)?.patient?.id, shown(visit)?.appliedItemIds, failure(visit)], [visit.visitId, visit.ids.slice(0, 1), undefined]);
});

for (const again of [false, true]) test('due eventi prima della rilettura, ' + (again ? 'con ripetizione della richiesta' : 'risposta persa'), async () => {
    const visit = await visitFor(['note', 'diagnosis']);
    let reply: [number, unknown] | undefined;
    faults.push({ returning: async response => {
        const { eventId } = await response.json();
        database.prepare(`INSERT INTO audit_events SELECT ?, schema_version, event_type, occurred_at, outcome, actor_type, actor_ref, subject_type, subject_ref, source_surface, request_id,
            json_set(redacted_metadata, '$.resourceVersion', 7), created_at, proposer_ref, mandate_ref, model_provider FROM audit_events WHERE event_id=?`).run(randomUUID(), eventId);
        if (!again) throw new TypeError('Risposta persa');
        const repeated = await post(sentInput(0));
        reply = [repeated.status, (await repeated.clone().json()).status];
        return repeated;
    } });
    assert.equal(await apply(visit), 0);
    assert.deepEqual(reply, again ? [409, 'unverified'] : undefined);
    assert.deepEqual([sent.length, (await proofs(visit))?.length], [again ? 2 : 1, 0]);
    assert.deepEqual([failure(visit), count('entries', visit.chartId), version(visit.chartId)], [uncertain, 1, 2]);
});

for (const counts of [1, 2]) test('risposta persa e un solo evento registrato con conteggio ' + counts + (counts === 1 ? ': la prova coerente conferma' : ': nessuna conferma senza una prova coerente'), async () => {
    const visit = await visitFor(['note', 'diagnosis']), newest = (table: string) => Number(database.prepare(`SELECT coalesce(max(rowid), 0) FROM ${table}`).pluck().get());
    const before = { entries: newest('entries'), audit_events: newest('audit_events') };
    faults.push({ outgoing: () => { database.exec('BEGIN IMMEDIATE'); }, returning: () => {
        const written = Object.entries(before).flatMap(([table, rowid]) => database.prepare<[number], Record<string, unknown>>(`SELECT * FROM ${table} WHERE rowid>? ORDER BY rowid`).all(rowid).map(row => ({ table, row })));
        database.exec('ROLLBACK');
        bump(visit.chartId);
        for (const { table, row } of written) {
            if (row.event_type === 'agent.visit.applied') row.redacted_metadata = JSON.stringify({ ...JSON.parse(String(row.redacted_metadata)), counts });
            database.prepare(`INSERT INTO ${table} (${Object.keys(row).join()}) VALUES (${Object.keys(row).map(name => '@' + name).join()})`).run(row);
        }
        return lost();
    } });
    const confirmed = counts === 1, message = confirmed ? undefined : uncertain;
    assert.equal(await apply(visit), Number(confirmed));
    const recorded = groupAudit(visit.visitId);
    assert.deepEqual(recorded.map(({ itemCount, patientVersion }) => [itemCount, patientVersion]), [[counts, 2]]);
    assert.deepEqual(await proofs(visit), recorded);
    assert.deepEqual(itemAudit(visit.visitId), [['agent.item.applied', visit.ids[0]]]);
    assert.deepEqual([sent.length, sent[0]?.status, failure(visit), version(visit.chartId), count('entries', visit.chartId)], [1, 200, message, 2, 1]);
    await incoming.refreshAgentIncoming();
    assert.deepEqual([failure(visit), sent.length], [message, 1]);
});

test('la rilettura deve riscontrare anche lo scarto richiesto dal medico', async () => {
    const visit = await visitFor(['note', 'observation', 'diagnosis']);
    assert.equal(decide(visit, 1, { decision: 'discard' }), true);
    try {
        faults.push({ returning: () => {
            alteredRead = row => Response.json({ ...row, discardedItemIds: [] });
            return lost();
        } });
        assert.equal(await apply(visit), 0);
        assert.deepEqual([sent.length, failure(visit), count('entries', visit.chartId)], [1, uncertain, 1]);
    } finally { alteredRead = undefined; }
    await incoming.refreshAgentIncoming();
    assert.deepEqual([sent.length, failure(visit)], [1, undefined]);
});
