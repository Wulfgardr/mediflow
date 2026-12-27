import { demoIdentifier } from './fixtures/demo-identifiers.mjs';
import assert from 'node:assert/strict';
import test, { mock } from 'node:test';
import { randomUUID } from 'node:crypto';
import { registerHooks } from 'node:module';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { VISIT_OPERATIONS } from './agent-mandate-contract';
import { agentBase64, type AgentItemKind } from './agent-cassette-crypto';
import { sealAgentItemNode } from '../packages/agent-client/src/cassette-crypto';
import { encryptData, generateMasterKey } from './security/security';
import { db, type Patient } from './db';
import { isPatientNamesake, isValidItalianTaxCode } from './patient-identity';
import { checkAuthHealthRequest } from './security/client-auth-api';

const directory = mkdtempSync(join(tmpdir(), 'mediflow-visit-recipient-'));
process.env.MEDIFLOW_DATA_DIR = directory;
process.env.MEDIFLOW_E2E_DISABLE_LEGACY_COPY = '1';
const { dbServer, openDbServer } = await import('./db-server.ts');
openDbServer();
const fixture = await import('./test-fixtures/clinical-writer-composition.ts');
fixture.seedComposition();
const { patients } = await import('./schema.ts');
const { createAgentMandateStore } = await import('./agent-mandate-store.ts');
const { createAgentPairingStore } = await import('./agent-pairing-store.ts');
const { createAgentCassetteStore, readAgentCassette, readAgentCassetteIndex, agentCassetteReviewStatus } = await import('./agent-cassette-store.ts');
const { AgentApplicationDenied, applyAgentVisit, incomingVisitDecisions } = await import('./agent-visit-application.ts');
const incoming = await import('./agent-incoming.ts');
const { archiveGenerationForSession } = await import('./security/archive-session-generation.ts');
const { inspectAgentVisit, prepareAgentApplication } = await import('./agent-visit-review.ts');

const database = dbServer.$client, actor = fixture.session.userId, generation = archiveGenerationForSession(fixture.session)!;
const clinic = 'synthetic-clinic', masterKey = await generateMasterKey();
const taxCode = (body: string) => [...'ABCDEFGHIJKLMNOPQRSTUVWXYZ'].map(letter => body + letter).find(isValidItalianTaxCode)!;
const ownCode = taxCode(demoIdentifier(158)), otherCode = taxCode(demoIdentifier(152)), doctorCode = taxCode(demoIdentifier(166));

db.setKey(masterKey);
Object.defineProperty(globalThis, 'document', { configurable: true, value: { cookie: '' } });
const charts = (): Patient[] => JSON.parse(JSON.stringify(dbServer.select().from(patients).all()));
mock.method(db.patients, 'toArray', async () => charts());
mock.method(db.patients, 'query', () => ({ toArray: async () => charts() }));
mock.method(db.patients, 'get', async (id: string) => charts().find(row => row.id === id));
const inbox = '/api/agent-mandates/incoming';
const post = (body: unknown, headers?: HeadersInit) =>
    applyAgentVisit(new Request('http://127.0.0.1' + inbox, { method: 'POST', headers: new Headers(headers) }), fixture.session, body, clinic);
mock.method(globalThis, 'fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const { pathname, searchParams } = new URL(String(input), 'http://127.0.0.1');
    if (pathname === '/api/auth/check') return Response.json({ status: 'ok', hasSession: true, archiveGeneration: generation }, { headers: { ETag: '"synthetic-recipient"' } });
    if (pathname === '/api/auth/profile') return Response.json({ doctorTaxCode: doctorCode });
    if (pathname === '/api/context') return Response.json({ ambulatoryId: clinic });
    assert.equal(pathname, inbox);
    if (init?.method === 'POST') {
        try { return Response.json(post(JSON.parse(String(init.body)), init.headers)); }
        catch (error) { return Response.json({ status: 'not_applied', ...(error instanceof AgentApplicationDenied && error.refusal) }, { status: 409 }); }
    }
    const visitId = searchParams.get('visit');
    return Response.json(visitId ? stored(visitId) : readAgentCassetteIndex(database, actor, searchParams.get('after')));
});
assert.equal((await checkAuthHealthRequest()).controlState, 'accepted');
test.after(() => {
    db.setKey(null);
    mock.restoreAll();
    Reflect.deleteProperty(globalThis, 'document');
    database.close();
    rmSync(directory, { recursive: true, force: true });
});

database.prepare('INSERT INTO ambulatories (id, name) VALUES (?, ?)').run(clinic, 'Ambulatorio sintetico');

type ChartFields = Partial<typeof patients.$inferInsert>;
function addChart(fields: ChartFields = {}) {
    const id = randomUUID();
    dbServer.insert(patients).values({ id, ambulatoryId: clinic, firstName: 'Xdemo', lastName: 'Zcase', taxCode: '', identifierType: 'none', birthYear: 1950, birthDatePrecision: 'estimated', version: 1, ...fields }).run();
    database.prepare('INSERT INTO patients_to_ambulatories (patient_id, ambulatory_id) VALUES (?, ?)').run(id, clinic);
    return id;
}

type Written = [kind: 'note' | 'transcription', text: string];
async function deposit(items: Written[], anchor: object = { identifierType: 'none' }) {
    const keys = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
    const raw = new Uint8Array(await crypto.subtle.exportKey('pkcs8', keys.privateKey));
    const wrapped = await encryptData(agentBase64(raw), masterKey); raw.fill(0);
    const publicKey = agentBase64(new Uint8Array(await crypto.subtle.exportKey('raw', keys.publicKey)));
    const mandates = createAgentMandateStore(database), pairings = createAgentPairingStore(database), store = createAgentCassetteStore(database);
    const mandate = mandates.create({ id: randomUUID(), durationMs: 43200000, operations: [...VISIT_OPERATIONS], provider: 'local', allowsClinicalEgress: false,
        publicKey, wrappedPrivateKey: `ENC:${wrapped.iv}:${wrapped.data}` }, actor, generation);
    const pairing = pairings.request('Synthetic agent', [...VISIT_OPERATIONS]);
    pairings.approve(pairing.request.id, pairing.request.code, mandate.id, actor, generation);
    const { token } = pairings.poll(pairing.request.id, pairing.claim).credential ?? assert.fail('missing credential');
    const run = <T>(action: () => T) => database.transaction(action).immediate();
    const principal = run(() => pairings.principal(token)!), visitId = randomUUID();
    const seal = (id: string, kind: AgentItemKind, value: unknown) => {
        const bytes = new TextEncoder().encode(JSON.stringify(value));
        return { byteLength: bytes.length, envelope: sealAgentItemNode(publicKey, { mandateRef: mandate.id, visitId, itemId: id, kind }, bytes) };
    };
    let receipt = run(() => store.open(principal, visitId, seal(visitId, 'anchor', anchor).envelope));
    const ids = items.map(([kind, text]) => {
        const id = randomUUID();
        receipt = run(() => store.add(principal, visitId, receipt.revision, { id, kind, ...seal(id, kind, { text }), documentHash: null }));
        return id;
    });
    receipt = run(() => store.close(principal, visitId, receipt.revision));
    return { visitId, ids, principal, key: `${visitId}:${receipt.revision}` };
}
type Deposited = Awaited<ReturnType<typeof deposit>>;
const stored = (visitId: string) => {
    const row = readAgentCassette(database, visitId, actor)!;
    return { ...row, ...agentCassetteReviewStatus(database, row), ...incomingVisitDecisions(visitId) };
};

const shown = (visit: Deposited) => incoming.agentIncomingSnapshot().visits.find(review => review.visit.cassette.id === visit.visitId);
const failure = (visit: Deposited) => incoming.agentIncomingSnapshot().applicationErrors.get(visit.visitId)?.message;
async function arrive(text: string, anchor?: object) {
    const visit = await deposit([['transcription', text]], anchor);
    await incoming.refreshAgentIncoming();
    assert.ok(shown(visit));
    return visit;
}
const emptyQueue = () => database.prepare('DELETE FROM agent_cassettes').run();
const choose = (visit: Deposited, chartId: string) => incoming.chooseAgentRecipient(visit.key, { chartId, owners: {} });
const apply = (visit: Deposited) => incoming.applyReviewedAgentVisits([visit.visitId]);
const create = (visit: Deposited, firstName: string, lastName: string, namesakes: string[]) => incoming.applyReviewedAgentVisitAndCreatePatient({
    visitId: visit.visitId, revision: Number(visit.key.split(':')[1]), identity: { taxCode: '', firstName, lastName, birthYear: 1948, namesakes } });
const entries = (chartId: string) => database.prepare<[string], { id: string }>('SELECT id FROM entries WHERE patient_id=? ORDER BY rowid').all(chartId).map(({ id }) => id);
const record = (chartId: string) => [
    database.prepare('SELECT * FROM patients WHERE id=?').all(chartId),
    database.prepare('SELECT * FROM entries WHERE patient_id=? ORDER BY rowid').all(chartId),
    database.prepare('SELECT * FROM audit_events WHERE subject_ref=? ORDER BY rowid').all(chartId),
];
function newSession() {
    db.setKey(null);
    db.setKey(masterKey);
    return incoming.refreshAgentIncoming();
}
async function drawn(visit: Deposited) {
    const css = registerHooks({ load: (url, context, next) => url.endsWith('.module.css') ? { format: 'commonjs', shortCircuit: true, source: '' } : next(url, context) });
    const { VisitQueue } = await import('../app/da-decidere/visit-queue').finally(() => css.deregister());
    const { ConfirmProvider } = await import('../components/ui/confirm-dialog');
    const queue = createElement(VisitQueue, { ...incoming.agentIncomingSnapshot(), visits: [shown(visit) ?? assert.fail('Visita assente')] });
    const html = renderToStaticMarkup(createElement(ConfirmProvider, null, queue));
    return html.slice(html.indexOf('<footer')).replace(/<[^>]+>/gu, '|').replace(/\|+/gu, '|');
}

const chain = ['Xdema', 'Xdemaxgroup', 'Xgroup'] as const;
test('A simile a B e B simile a C: la visita e le schede di C restano fuori dalla scheda di A', async () => {
    const lastName = 'Zcatena', [a, b, c] = chain.map(firstName => ({ firstName, lastName }));
    const similar = (one: typeof a, other: typeof a) => isPatientNamesake({ ...one!, taxCode: '' }, other!);
    assert.deepEqual([similar(a, b), similar(b, c), similar(a, c)], [true, true, false]);
    emptyQueue();
    const [chartA, chartB, chartC] = [addChart(a), addChart(b), addChart(c)], untouched = [chartB, chartC].map(record);
    const first = await arrive('Paziente Xdema Zcatena.');
    await choose(first, chartA);
    assert.equal(await apply(first), 1);
    assert.deepEqual(entries(chartA), first.ids);
    assert.deepEqual([chartB, chartC].map(record), untouched);

    const own = record(chartA);
    for (const [text, chartId] of [['Paziente Xdemaxgroup Zcatena.', chartB], ['Paziente Xgroup Zcatena.', chartC]] as const) {
        const visit = await arrive(text);
        assert.equal(shown(visit)?.patient, null);
        assert.equal(await incoming.applyAllReadyAgentVisits(), 0);
        await choose(visit, chartId);
        assert.equal(await apply(visit), 1);
        assert.deepEqual(entries(chartId), visit.ids);
    }
    assert.deepEqual(record(chartA), own);
});

test('per una nuova scheda ogni somiglianza si dichiara da sola: né A vale per C, né B porta con sé A', async () => {
    emptyQueue();
    const middle = 'Zanello', chartA = addChart({ firstName: chain[0], lastName: middle }), chartC = addChart({ firstName: chain[2], lastName: middle });
    const before = [chartA, chartC].map(record), visit = await arrive('Tosse.');
    assert.equal(await create(visit, chain[1], middle, [chartA + ':1']), 0);
    assert.equal(failure(visit), 'C’è già una scheda con un nome simile. Controllala prima di crearne una nuova.');
    assert.equal(charts().some(({ id }) => id === visit.visitId), false);
    assert.equal(await create(visit, chain[1], middle, [chartA + ':1', chartC + ':1']), 1);
    assert.deepEqual(entries(visit.visitId), visit.ids);
    assert.deepEqual([chartA, chartC].map(record), before);

    const end = 'Zterza', first = addChart({ firstName: chain[0], lastName: end }), second = addChart({ firstName: chain[1], lastName: end });
    const kept = [first, second].map(record), last = await arrive('Febbre.');
    assert.equal(await create(last, chain[2], end, [second + ':1']), 1);
    assert.deepEqual(entries(last.visitId), last.ids);
    assert.deepEqual([first, second].map(record), kept);
});

test('dopo un abbinamento sbagliato i dati nuovi chiedono una nuova scelta e la scheda sbagliata resta com’è', async () => {
    emptyQueue();
    const wrong = addChart(), right = addChart({ taxCode: ownCode, identifierType: 'cf', birthYear: 1985 });
    const mistaken = await arrive('Paziente Xdemo Zcase.'), signal = db.getSessionReadSignal();
    const review = await inspectAgentVisit(stored(mistaken.visitId), charts(), doctorCode, signal, undefined, clinic, { chartId: right, owners: {} });
    const redirected = await prepareAgentApplication(review, signal);
    assert.equal(redirected?.patientId, right);
    await choose(mistaken, wrong);
    assert.equal(await apply(mistaken), 1);
    const written = record(wrong), clean = record(right);
    assert.throws(() => post(redirected), { status: 409 });
    assert.deepEqual([record(wrong), record(right)], [written, clean]);

    await newSession();
    const next = await arrive('Paziente Xdemo Zcase.');
    assert.equal(shown(next)?.patient, null);
    assert.equal(await incoming.applyAllReadyAgentVisits(), 0);
    assert.deepEqual([record(wrong), record(right)], [written, clean]);
    await choose(next, right);
    assert.equal(await apply(next), 1);

    const coded = await arrive('Tosse.', { fiscalCode: ownCode });
    assert.equal(shown(coded)?.patient?.id, right);
    assert.deepEqual(entries(right), next.ids);
    assert.equal(await apply(coded), 1);
    await newSession();
    assert.deepEqual(entries(right), [...next.ids, ...coded.ids]);
    assert.deepEqual(record(wrong), written);
    assert.deepEqual(incomingVisitDecisions(mistaken.visitId).recipientIds, [wrong]);
});

test('dopo la registrazione restano autore, data e scheda della scelta, anche in una nuova sessione', async () => {
    emptyQueue();
    const namesake = addChart({ lastName: 'Zmotivo' }), started = Math.floor(Date.now() / 1000);
    const linked = await arrive('Tosse.');
    await choose(linked, namesake);
    assert.equal(await apply(linked), 1);
    const created = await arrive('Febbre.');
    assert.equal(await create(created, 'Xdemo', 'Zmotivo', [namesake + ':2']), 1);
    await newSession();
    for (const [visit, chartId, eventType] of [[linked, namesake, 'patient.updated'], [created, created.visitId, 'patient.created']] as const) {
        const rows = database.prepare<[string], { event_type: string; actor_ref: string; occurred_at: number; subject_ref: string; redacted_metadata: string | null }>(
            'SELECT event_type, actor_ref, occurred_at, subject_ref, redacted_metadata FROM audit_events WHERE request_id=? OR subject_ref=? ORDER BY rowid').all(visit.visitId, visit.visitId);
        const choice = rows.find(row => row.event_type === eventType && row.subject_ref === chartId), applied = rows.find(row => row.event_type === 'agent.visit.applied');
        assert.ok(choice && applied);
        for (const row of [choice, applied]) {
            assert.equal(row.actor_ref, actor);
            assert.ok(row.occurred_at >= started && row.occurred_at <= Date.now() / 1000);
        }
        assert.deepEqual(incomingVisitDecisions(visit.visitId).recipientIds, [chartId]);
        for (const row of rows) assert.doesNotMatch(row.redacted_metadata ?? '', /Xdemo|Zmotivo/u);
    }
});

test('un omonimo comparso dopo la scelta non riceve nulla', async () => {
    emptyQueue();
    const chosen = addChart({ lastName: 'Znuovo' }), visit = await arrive('Paziente Xdemo Znuovo.');
    await choose(visit, chosen);
    const later = addChart({ lastName: 'Znuovo', birthYear: 1951 }), before = record(later);
    await incoming.refreshAgentIncoming();
    assert.match(await drawn(visit), /Znuovo Xdemo.*anno stimato 1950.*Applica la visita/u);
    assert.equal(shown(visit)?.patient?.id, chosen);
    assert.equal(await apply(visit), 1);
    assert.deepEqual(entries(chosen), visit.ids);
    assert.deepEqual(record(later), before);
});

const changes = { nome: "first_name='Xaltro'", cognome: "last_name='Zaltro'", 'l’anno di nascita': 'birth_year=1985',
    'il giorno di nascita': 'birth_date=-631108800', codice: `tax_code='${otherCode}', identifier_type='cf'` };
for (const [field, assignment] of Object.entries(changes)) for (const step of ['rilettura', 'tentativo']) {
    test(`nuova scelta dopo ${step} se cambia ${field}`, async () => {
        emptyQueue();
        const chartId = addChart(), visit = await arrive('Paziente Xdemo Zcase.');
        await choose(visit, chartId);
        assert.equal(shown(visit)?.patient?.id, chartId);
        database.prepare(`UPDATE patients SET ${assignment}, version=2 WHERE id=?`).run(chartId);
        if (step === 'rilettura') await incoming.refreshAgentIncoming();
        else assert.equal(await apply(visit), 0);
        const footer = await drawn(visit);
        assert.equal(await apply(visit), 0, step);
        assert.deepEqual([shown(visit)?.patient, entries(chartId)], [null, []]);
        assert.match(footer, /I dati della scheda sono cambiati\. Controllali e scegli di nuovo la persona\./u);
        await choose(visit, chartId);
        assert.equal(failure(visit), undefined);
        assert.equal(await apply(visit), 1);
        assert.deepEqual(entries(chartId), visit.ids);
        database.prepare('UPDATE patients SET deleted_at=? WHERE id=?').run(Date.now(), chartId);
    });
}

test('il clic sulla scheda mostrata prima di un aggiornamento non vale per la persona subentrata', async () => {
    emptyQueue();
    const chartId = addChart(), visit = await arrive('Paziente Xdemo Zcase.');
    const displayed = incoming.agentIncomingSnapshot().patients;
    database.prepare("UPDATE patients SET last_name='Zaltra', version=2 WHERE id=?").run(chartId);
    await incoming.refreshAgentIncoming();
    await incoming.chooseAgentRecipient(visit.key, { chartId, owners: {} }, displayed);
    assert.equal(await apply(visit), 0);
    assert.deepEqual([shown(visit)?.patient, entries(chartId)], [null, []]);
});

test('una modifica che non riguarda l’identità conserva la scelta', async () => {
    emptyQueue();
    const chartId = addChart(), visit = await arrive('Paziente Xdemo Zcase.');
    await choose(visit, chartId);
    database.prepare("UPDATE patients SET phone='000', version=2 WHERE id=?").run(chartId);
    await incoming.refreshAgentIncoming();
    assert.equal(shown(visit)?.patient?.id, chartId);
    assert.equal(await apply(visit), 1);
});
