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
const { AgentApplicationDenied, applyAgentVisit, decideAgentVisitItem, incomingVisitDecisions } = await import('./agent-visit-application.ts');
const { updatePatientOperation } = await import('./patient-update-operation.ts');
const { PATIENT_PROFILE_UPDATE_OPERATION } = await import('./patient-profile-update-contract.ts');
const incoming = await import('./agent-incoming.ts');
const { archiveGenerationForSession } = await import('./security/archive-session-generation.ts');
const { inspectAgentVisit, prepareAgentApplication, prepareAgentItemDecision } = await import('./agent-visit-review.ts');

const database = dbServer.$client, actor = fixture.session.userId, generation = archiveGenerationForSession(fixture.session)!;
const clinic = 'synthetic-clinic', masterKey = await generateMasterKey();
const taxCode = (body: string) => [...'ABCDEFGHIJKLMNOPQRSTUVWXYZ'].map(letter => body + letter).find(isValidItalianTaxCode)!;
const ownCode = taxCode(demoIdentifier(158)), otherCode = taxCode(demoIdentifier(152)), doctorCode = taxCode(demoIdentifier(166));
const visitCode = taxCode(demoIdentifier(157)), thirdCode = taxCode(demoIdentifier(161)), writtenCode = taxCode(demoIdentifier(164));

db.setKey(masterKey);
Object.defineProperty(globalThis, 'document', { configurable: true, value: { cookie: '' } });
const charts = (): Patient[] => JSON.parse(JSON.stringify(dbServer.select().from(patients).all()));
mock.method(db.patients, 'toArray', async () => charts());
mock.method(db.patients, 'query', () => ({ toArray: async () => charts() }));
mock.method(db.therapies, 'query', () => ({ toArray: async () => [] }));
mock.method(db.patients, 'get', async (id: string) => charts().find(row => row.id === id));
const inbox = '/api/agent-mandates/incoming';
const post = (body: unknown, headers?: HeadersInit) =>
    applyAgentVisit(new Request('http://127.0.0.1' + inbox, { method: 'POST', headers: new Headers(headers) }), fixture.session, body, clinic);
mock.method(globalThis, 'fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const { pathname, searchParams } = new URL(String(input), 'http://127.0.0.1');
    if (pathname === '/api/auth/check') return Response.json({ status: 'ok', hasSession: true, archiveGeneration: generation }, { headers: { ETag: '"synthetic-recipient"' } });
    if (pathname === '/api/auth/profile') return Response.json({ doctorTaxCode: doctorCode });
    if (pathname === '/api/context') return Response.json({ ambulatoryId: clinic });
    assert.ok(pathname === inbox || pathname === inbox + '/items');
    if (init?.method === 'POST') {
        const body: unknown = JSON.parse(String(init.body));
        try {
            return Response.json(pathname === inbox ? post(body, init.headers)
                : decideAgentVisitItem(new Request('http://127.0.0.1' + pathname, { method: 'POST', headers: new Headers(init.headers) }), fixture.session, body));
        }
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

type Written = [kind: AgentItemKind, value: string | object];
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
    const ids = items.map(([kind, value]) => {
        const id = randomUUID();
        receipt = run(() => store.add(principal, visitId, receipt.revision, { id, kind, ...seal(id, kind, typeof value === 'string' ? { text: value } : value), documentHash: null }));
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
async function drawn(visit: Deposited, from = '<footer') {
    const css = registerHooks({ load: (url, context, next) => url.endsWith('.module.css') ? { format: 'commonjs', shortCircuit: true, source: '' } : next(url, context) });
    const { VisitQueue } = await import('../app/da-decidere/visit-queue').finally(() => css.deregister());
    const { ConfirmProvider } = await import('../components/ui/confirm-dialog');
    const queue = createElement(VisitQueue, { ...incoming.agentIncomingSnapshot(), visits: [shown(visit) ?? assert.fail('Visita assente')] });
    const html = renderToStaticMarkup(createElement(ConfirmProvider, null, queue));
    return html.slice(html.indexOf(from)).replace(/<[^>]+>/gu, '|').replace(/\|+/gu, '|');
}

const chain = ['Xdema', 'Xdemaxgroup', 'Xgroup'] as const;
test('A simile a B e B simile a C: la visita e le schede di C restano fuori dalla scheda di A', async () => {
    const lastName = 'Esempio', [a, b, c] = chain.map(firstName => ({ firstName, lastName }));
    const similar = (one: typeof a, other: typeof a) => isPatientNamesake({ ...one!, taxCode: '' }, other!);
    assert.deepEqual([similar(a, b), similar(b, c), similar(a, c)], [true, true, false]);
    emptyQueue();
    const [chartA, chartB, chartC] = [addChart(a), addChart(b), addChart(c)], untouched = [chartB, chartC].map(record);
    const first = await arrive('Paziente Xdema Esempio.');
    await choose(first, chartA);
    assert.equal(await apply(first), 1);
    assert.deepEqual(entries(chartA), first.ids);
    assert.deepEqual([chartB, chartC].map(record), untouched);

    const own = record(chartA);
    for (const [text, chartId] of [['Paziente Xdemaxgroup Esempio.', chartB], ['Paziente Xgroup Esempio.', chartC]] as const) {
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
    const middle = 'Sintetico', chartA = addChart({ firstName: chain[0], lastName: middle }), chartC = addChart({ firstName: chain[2], lastName: middle });
    const before = [chartA, chartC].map(record), visit = await arrive('Tosse.');
    assert.equal(await create(visit, chain[1], middle, [chartA + ':1']), 0);
    assert.equal(failure(visit), 'C’è già una scheda con un nome simile. Controllala prima di crearne una nuova.');
    assert.equal(charts().some(({ id }) => id === visit.visitId), false);
    assert.equal(await create(visit, chain[1], middle, [chartA + ':1', chartC + ':1']), 1);
    assert.deepEqual(entries(visit.visitId), visit.ids);
    assert.deepEqual([chartA, chartC].map(record), before);

    const end = 'Inventata', first = addChart({ firstName: chain[0], lastName: end }), second = addChart({ firstName: chain[1], lastName: end });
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
    const namesake = addChart({ lastName: 'Prova' }), started = Math.floor(Date.now() / 1000);
    const linked = await arrive('Tosse.');
    await choose(linked, namesake);
    assert.equal(await apply(linked), 1);
    const created = await arrive('Febbre.');
    assert.equal(await create(created, 'Xdemo', 'Prova', [namesake + ':2']), 1);
    await newSession();
    for (const [visit, chartId, eventType] of [[linked, namesake, 'patient.updated'], [created, created.visitId, 'patient.created']] as const) {
        const rows = database.prepare<[string, string], { event_type: string; actor_ref: string; occurred_at: number; subject_ref: string; redacted_metadata: string | null }>(
            'SELECT event_type, actor_ref, occurred_at, subject_ref, redacted_metadata FROM audit_events WHERE request_id=? OR subject_ref=? ORDER BY rowid').all(visit.visitId, visit.visitId);
        const choice = rows.find(row => row.event_type === eventType && row.subject_ref === chartId), applied = rows.find(row => row.event_type === 'agent.visit.applied');
        assert.ok(choice && applied);
        for (const row of [choice, applied]) {
            assert.equal(row.actor_ref, actor);
            assert.ok(row.occurred_at >= started && row.occurred_at <= Date.now() / 1000);
        }
        assert.deepEqual(incomingVisitDecisions(visit.visitId).recipientIds, [chartId]);
        for (const row of rows) assert.doesNotMatch(row.redacted_metadata ?? '', /Xdemo|Prova/u);
    }
});

test('un omonimo comparso dopo la scelta non riceve nulla', async () => {
    emptyQueue();
    const chosen = addChart({ lastName: 'Inventato' }), visit = await arrive('Paziente Xdemo Inventato.');
    await choose(visit, chosen);
    const later = addChart({ lastName: 'Inventato', birthYear: 1951 }), before = record(later);
    await incoming.refreshAgentIncoming();
    assert.match(await drawn(visit), /Inventato Xdemo.*anno stimato 1950.*Applica la visita/u);
    assert.equal(shown(visit)?.patient?.id, chosen);
    assert.equal(await apply(visit), 1);
    assert.deepEqual(entries(chosen), visit.ids);
    assert.deepEqual(record(later), before);
});

const changes = { 'il nome': "first_name='Demo'", 'il cognome della persona': "last_name='Test'", 'l’anno di nascita': 'birth_year=1985',
    'il giorno di nascita': 'birth_date=-631108800', 'il codice': `tax_code='${otherCode}', identifier_type='cf'` };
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
    database.prepare("UPDATE patients SET last_name='Cognome', version=2 WHERE id=?").run(chartId);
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

type ChartEdit = Parameters<typeof updatePatientOperation>[0]['values'];
function edit(chartId: string, values: ChartEdit) {
    const { version } = charts().find(({ id }) => id === chartId) ?? assert.fail('Scheda assente');
    assert.equal(updatePatientOperation({ operationId: PATIENT_PROFILE_UPDATE_OPERATION.id, contractVersion: PATIENT_PROFILE_UPDATE_OPERATION.version,
        patientId: chartId, expectedVersion: version!, values, setPrimaryAmbulatory: false,
        audit: { actorType: 'user', actorRef: actor, sourceSurface: 'web', archiveGeneration: generation, flags: [] } }).status, 200);
}
async function threeItems(anchor?: object) {
    emptyQueue();
    const visit = await deposit([['note', 'Tosse.'], ['note', 'Febbre.'], ['transcription', 'Paziente Xdemo Zcase.']], anchor);
    await incoming.refreshAgentIncoming();
    return visit;
}
const decide = (visit: Deposited, index: number, decision: 'keep' | 'discard') =>
    incoming.decideAgentVisitItem(shown(visit) ?? assert.fail('Visita assente'), visit.ids[index]!, decision);
async function refusesEveryWrite(visit: Deposited) {
    assert.equal(await decide(visit, 1, 'keep'), false);
    assert.equal(await apply(visit), 0);
    assert.equal(await incoming.applyAllReadyAgentVisits(), 0);
    assert.equal(shown(visit)?.patient, null);
}

const partialChanges: Record<string, ChartEdit> = { nome: { firstName: 'Demo' }, cognome: { lastName: 'Esempio' }, codice: { taxCode: otherCode, identifierType: 'cf' },
    'l’anno di nascita': { birthYear: 1985 }, 'il giorno di nascita': { birthDate: new Date('1950-01-02'), birthDatePrecision: 'exact', birthYear: null } };
for (const [step, fields] of [['rilettura', Object.keys(partialChanges)], ['tentativo', ['cognome']], ['nuova sessione', Object.keys(partialChanges)]] as const) for (const field of fields) {
    test(`visita decisa in parte, ${step}: se cambia ${field} il resto aspetta una nuova scelta della stessa scheda`, async t => {
        const chartId = addChart(), stranger = addChart({ lastName: 'Test' }), visit = await threeItems(), untouched = record(stranger);
        t.after(() => edit(chartId, { deletedAt: new Date() }));
        await choose(visit, chartId);
        assert.equal(await decide(visit, 0, 'keep'), true);
        edit(chartId, partialChanges[field]!);
        const before = record(chartId);
        if (step === 'tentativo') assert.equal(await apply(visit), 0);
        else await (step === 'rilettura' ? incoming.refreshAgentIncoming() : newSession());
        await refusesEveryWrite(visit);
        assert.match(await drawn(visit, '<section'), /Se è la stessa persona sceglila di nuovo, altrimenti scarta la visita\.[^]*Cerca fra le schede/u);
        await choose(visit, stranger);
        await refusesEveryWrite(visit);
        assert.deepEqual([record(chartId), record(stranger)], [before, untouched]);
        await choose(visit, chartId);
        assert.equal(await decide(visit, 1, 'keep'), true);
        await newSession();
        assert.equal(await apply(visit), 1);
        assert.deepEqual(entries(chartId), visit.ids);
        assert.deepEqual(record(stranger), untouched);
    });
}

test('una visita decisa in parte non chiede di nuovo la scheda per un nome corretto prima o per il telefono cambiato dopo', async () => {
    const chartId = addChart(), visit = await threeItems();
    edit(chartId, { lastName: 'Generico' });
    await incoming.refreshAgentIncoming();
    await choose(visit, chartId);
    assert.equal(await decide(visit, 0, 'keep'), true);
    edit(chartId, { phone: '000' });
    await newSession();
    assert.deepEqual([shown(visit)?.patient?.id, shown(visit)?.recipient], [chartId, undefined]);
    assert.equal(await apply(visit), 1);
    assert.deepEqual(entries(chartId), visit.ids);
});

for (const field of ['telefono', 'solo dati già presenti']) test(`l’app reinvia nome e cognome uguali, ${field}: il resto non si ferma`, async () => {
    const id = addChart(), visit = await partial(id);
    const values = { firstName: 'Xdemo', lastName: 'Zcase', ...(field === 'telefono' && { phone: '000', isAdi: false }) };
    edit(id, values);
    await newSession();
    assert.equal(stored(visit.visitId).recipientCheck, undefined);
    assert.equal(await apply(visit), 1);
    assert.deepEqual(entries(id), visit.ids);
});

test('dopo soli scarti il cambio di persona annulla la scelta e la voce scartata non rientra', async () => {
    const chartId = addChart(), visit = await threeItems();
    await choose(visit, chartId);
    assert.equal(await decide(visit, 0, 'discard'), true);
    edit(chartId, { lastName: 'Esempio' });
    await incoming.refreshAgentIncoming();
    await refusesEveryWrite(visit);
    await choose(visit, chartId);
    assert.equal(await apply(visit), 1);
    assert.deepEqual(entries(chartId), visit.ids.slice(1));
    assert.deepEqual(incomingVisitDecisions(visit.visitId).discardedItemIds, visit.ids.slice(0, 1));
});

test('visita con codice decisa in parte: un nome corretto non la ferma, un altro codice sì finché non torna quello del deposito', async () => {
    const chartId = addChart({ taxCode: visitCode, identifierType: 'cf' }), visit = await threeItems({ fiscalCode: visitCode });
    assert.equal(await decide(visit, 0, 'keep'), true);
    edit(chartId, { firstName: 'Generico' });
    await newSession();
    assert.equal(await decide(visit, 1, 'keep'), true);
    edit(chartId, { taxCode: thirdCode });
    const before = record(chartId);
    for (const reread of [incoming.refreshAgentIncoming, newSession]) {
        await reread();
        assert.equal(await apply(visit), 0);
        assert.deepEqual([shown(visit)?.patient, shown(visit)?.blockers], [null, ['Controlla il codice fiscale nella scheda della visita.']]);
    }
    assert.deepEqual(record(chartId), before);
    edit(chartId, { taxCode: visitCode });
    await newSession();
    assert.equal(await apply(visit), 1);
    assert.deepEqual(entries(chartId), visit.ids);
});

test('codice letto nel testo: dopo una voce registrata la risposta «È del paziente» non abbina una scheda che ora ne porta un altro', async () => {
    emptyQueue();
    const chartId = addChart({ taxCode: writtenCode, identifierType: 'cf' });
    const visit = await deposit([['note', 'Tosse.'], ['transcription', `Codice fiscale ${writtenCode}.`]]), mine = { chartId: '', owners: { [writtenCode]: 'patient' as const } };
    await incoming.refreshAgentIncoming();
    await incoming.chooseAgentRecipient(visit.key, mine);
    assert.equal(await decide(visit, 0, 'keep'), true);
    edit(chartId, { taxCode: thirdCode });
    await newSession();
    await incoming.chooseAgentRecipient(visit.key, mine);
    assert.equal(await apply(visit), 0);
    assert.equal(shown(visit)?.patient, null);
    edit(chartId, { taxCode: writtenCode });
    await incoming.refreshAgentIncoming();
    assert.equal(await apply(visit), 1);
    assert.deepEqual(entries(chartId), visit.ids);
});

for (const part of ['voce', 'resto'] as const) test(`visita parziale, ${part}: rileggere solo la versione non autorizza la scrittura dopo un cambio di persona`, async () => {
    const chartId = addChart(), visit = await threeItems();
    await choose(visit, chartId);
    assert.equal(await decide(visit, 0, 'keep'), true);
    const signal = db.getSessionReadSignal();
    const review = await inspectAgentVisit(stored(visit.visitId), charts(), doctorCode, signal, undefined, clinic);
    const plan = part === 'voce' ? await prepareAgentItemDecision(review, visit.ids[1]!, 'keep', signal) : await prepareAgentApplication(review, signal);
    assert.ok(plan && 'expectedVersion' in plan);
    edit(chartId, { firstName: 'Prova' });
    const before = record(chartId), count = database.prepare('SELECT COUNT(*) AS n FROM audit_events').get();
    const submit = (body: unknown) => part === 'voce'
        ? decideAgentVisitItem(new Request('http://127.0.0.1' + inbox + '/items', { method: 'POST' }), fixture.session, body)
        : post(body);
    const updated = { ...plan, expectedVersion: plan.expectedVersion + 1 };
    const refused = (body: unknown) => {
        assert.throws(() => submit(body), { status: 409 }, 'la versione riletta da sola non basta');
        assert.deepEqual(entries(chartId), [visit.ids[0]]);
        assert.deepEqual(record(chartId), before);
        assert.deepEqual(database.prepare('SELECT COUNT(*) AS n FROM audit_events').get(), count);
    };
    refused(plan);
    refused(updated);
    refused({ ...updated, recipientCheckedAt: plan.expectedVersion });
    await newSession();
    await choose(visit, chartId);
    assert.equal(await apply(visit), 1);
    assert.deepEqual(entries(chartId), visit.ids);
});

test('se manca la traccia della modifica non si completa in automatico sulla scheda cambiata', async () => {
    const chartId = addChart(), visit = await threeItems();
    await choose(visit, chartId);
    assert.equal(await decide(visit, 0, 'keep'), true);
    database.prepare("UPDATE patients SET first_name='Esempio', version=version+1 WHERE id=?").run(chartId);
    await newSession();
    assert.equal(await apply(visit), 0);
    assert.deepEqual(entries(chartId), [visit.ids[0]]);
    await choose(visit, chartId);
    assert.equal(await apply(visit), 1);
    assert.deepEqual(entries(chartId), visit.ids);
});

const reviewedTables = database.prepare<[], { name: string }>("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'").all().map(({ name }) => name);
const everything = () => JSON.stringify(reviewedTables.map(name => [name, database.prepare(`SELECT * FROM "${name}"`).all()]));
const unchanged = (action: () => unknown, reason = 'decisione inattesa') => { const before = everything(); assert.throws(action, { status: 409 }, reason); assert.equal(everything(), before); };
const item = (body: unknown) => decideAgentVisitItem(new Request('http://127.0.0.1' + inbox + '/items', { method: 'POST' }), fixture.session, body);
const signal = () => db.getSessionReadSignal();
const planned = async (visit: Deposited, choice?: { chartId: string; owners: Record<string, 'patient' | 'other'> }) =>
    inspectAgentVisit(stored(visit.visitId), charts(), doctorCode, signal(), undefined, clinic, choice);
async function partial(chartId: string) {
    const visit = await threeItems();
    await choose(visit, chartId);
    assert.equal(await decide(visit, 0, 'keep'), true);
    return visit;
}
async function anotherVisit(chartId: string, anchor?: object) {
    const visit = await deposit([['transcription', 'Altra visita.']], anchor);
    const review = await inspectAgentVisit(stored(visit.visitId), charts(), doctorCode, signal(), undefined, clinic, { chartId, owners: {} });
    post(await prepareAgentApplication(review, signal()));
}
async function clinicVisit(chartId: string) {
    const { commitVisit } = await import('./visit-commit.ts');
    const { visitCommitSchema } = await import('./visit-commit-contract.ts');
    const sealed = async (value: unknown) => { const { iv, data } = await encryptData(value, masterKey); return `ENC:${iv}:${data}`; };
    const input = visitCommitSchema.parse({ entryAttempt: randomUUID(), patientId: chartId, ambulatoryId: clinic, expectedVersion: charts().find(({ id }) => id === chartId)!.version,
        entry: { type: 'visit', date: '2026-12-20T10:00:00.000Z', title: await sealed('Nota'), content: await sealed('Nota'), metadata: await sealed({}) }, items: [], profile: {} });
    assert.ok(commitVisit(input, chartId, { actorRef: actor, ambulatoryId: clinic, archiveGeneration: generation, expiresAt: Date.now() + 60000 }).entryId);
}
const versionOf = (chartId: string) => charts().find(({ id }) => id === chartId)!.version!;

test('un’altra visita della chat sulla stessa scheda, identità ferma', async () => {
    const chartId = addChart(), visit = await partial(chartId);
    await anotherVisit(chartId);
    await newSession();
    assert.equal(incomingVisitDecisions(visit.visitId).recipientCheck, undefined);
    assert.equal(shown(visit)?.patient?.id, chartId);
});

test('una visita scritta in ambulatorio sulla stessa scheda, identità ferma', async () => {
    const chartId = addChart(), visit = await partial(chartId);
    await clinicVisit(chartId);
    await newSession();
    assert.equal(incomingVisitDecisions(visit.visitId).recipientCheck, undefined);
    assert.equal(shown(visit)?.patient?.id, chartId);
});

async function createdWithCorrectedCode() {
    emptyQueue();
    dbServer.update(patients).set({ taxCode: '', identifierType: 'none', deletedAt: new Date() }).run();
    const visit = await deposit([['transcription', 'Tosse.'], ['therapy', { values: { drugName: 'Farmaco sintetico', dosage: '5 mg', status: 'active' } }]], { fiscalCode: visitCode });
    await incoming.refreshAgentIncoming();
    const done = await incoming.applyReviewedAgentVisitAndCreatePatient({ visitId: visit.visitId, revision: Number(visit.key.split(':')[1]),
        identity: { taxCode: thirdCode, firstName: 'Nome', lastName: 'Cognome' } });
    assert.equal(done, 1, failure(visit));
    assert.equal(charts().find(({ id }) => id === visit.visitId)?.taxCode, thirdCode);
    return visit;
}
const correctRest = (visit: Deposited) => incoming.decideAgentVisitItem(shown(visit)!, visit.ids[1]!, 'correct', { drugName: 'Farmaco sintetico', dosage: '10 mg', status: 'unverified' });

for (const [name, between] of Object.entries({
    'nessuna modifica': async () => {},
    'telefono cambiato': async (id: string) => edit(id, { phone: '000' }),
    'nome corretto dopo': async (id: string) => edit(id, { firstName: 'Generica' }),
    'altra visita della chat': (id: string) => anotherVisit(id, { fiscalCode: thirdCode }),
    'visita scritta in ambulatorio': clinicVisit,
})) test(`codice corretto alla creazione, ${name}: il resto arriva alla stessa scheda`, async () => {
    const visit = await createdWithCorrectedCode();
    await between(visit.visitId);
    await newSession();
    assert.deepEqual(shown(visit)?.blockers, []);
    assert.equal(await correctRest(visit), true, failure(visit));
});

test('codice corretto alla creazione e poi cambiato ancora: il resto si ferma', async () => {
    const visit = await createdWithCorrectedCode();
    edit(visit.visitId, { taxCode: otherCode });
    await newSession();
    const before = everything();
    assert.equal(shown(visit)?.patient, null);
    assert.equal(await correctRest(visit), false);
    assert.equal(everything(), before);
});

for (const history of ['[]', 'null', '{', '{}']) test(`codice corretto alla creazione e poi sostituito, cronologia inutilizzabile ${history}`, async () => {
    const visit = await createdWithCorrectedCode();
    edit(visit.visitId, { taxCode: visitCode });
    database.prepare('UPDATE patients SET identifier_history=? WHERE id=?').run(history, visit.visitId);
    await newSession();
    const before = everything();
    assert.equal(shown(visit)?.patient, null);
    assert.equal(await correctRest(visit), false);
    assert.equal(everything(), before);
});

for (const [title, code, expected] of [
    ['ritorna quello confermato', thirdCode, true],
    ['ritorna quello errato del deposito', visitCode, false],
] as const) test(`codice corretto alla creazione, poi cambiato e infine ${title}`, async () => {
    const visit = await createdWithCorrectedCode();
    edit(visit.visitId, { taxCode: otherCode });
    edit(visit.visitId, { taxCode: code });
    await newSession();
    const before = everything();
    assert.equal(await correctRest(visit), expected, failure(visit));
    if (!expected) assert.equal(everything(), before);
});

for (const kind of ['voce', 'gruppo'] as const) test(`${kind}: ogni rifiuto dopo il cambio lascia identiche tutte le tabelle`, async () => {
    const chartId = addChart(), other = addChart({ lastName: 'Test' }), visit = await partial(chartId);
    edit(chartId, { lastName: 'Esempio' });
    const review = await planned(visit, { chartId, owners: {} });
    const plan = kind === 'voce' ? await prepareAgentItemDecision(review, visit.ids[1]!, 'keep', signal()) : await prepareAgentApplication(review, signal());
    assert.ok(plan && 'expectedVersion' in plan);
    const { recipientCheckedAt, ...bare } = plan, send = kind === 'voce' ? item : post;
    assert.ok(recipientCheckedAt);
    assert.equal(recipientCheckedAt, versionOf(chartId));
    unchanged(() => send(bare));
    for (const wrong of [1, recipientCheckedAt - 1, recipientCheckedAt + 1]) unchanged(() => send({ ...bare, recipientCheckedAt: wrong }));
    for (const wrong of [0, -1, null, String(recipientCheckedAt)]) unchanged(() => send({ ...bare, recipientCheckedAt: wrong }));
    unchanged(() => send({ ...plan, patientId: other, expectedVersion: 1, recipientCheckedAt: 1 }));
    unchanged(() => send({ ...plan, patientId: other, expectedVersion: 1 }));
    send(plan);
    assert.equal(entries(chartId).length, kind === 'voce' ? 2 : 3);
    assert.deepEqual(entries(other), []);
});

test('un controllo dichiarato senza che serva è rifiutato, anche alla prima voce', async () => {
    const chartId = addChart(), visit = await threeItems();
    const first = await prepareAgentItemDecision(await planned(visit, { chartId, owners: {} }), visit.ids[0]!, 'keep', signal());
    unchanged(() => item({ ...first, recipientCheckedAt: 1 }));
    item(first);
    const next = await prepareAgentItemDecision(await planned(visit), visit.ids[1]!, 'keep', signal());
    unchanged(() => item({ ...next, recipientCheckedAt: versionOf(chartId) }));
});

test('dopo una nuova scelta e una voce scritta, un secondo cambio ferma di nuovo', async () => {
    const chartId = addChart(), visit = await partial(chartId);
    edit(chartId, { lastName: 'Prova' });
    await newSession();
    await choose(visit, chartId);
    assert.equal(await decide(visit, 1, 'keep'), true);
    edit(chartId, { lastName: 'Caso' });
    await incoming.refreshAgentIncoming();
    assert.equal(shown(visit)?.patient, null);
    const before = everything();
    assert.equal(await apply(visit), 0);
    assert.equal(everything(), before);
});

async function written(answer: 'patient' | 'other', chart: ChartFields) {
    emptyQueue();
    dbServer.update(patients).set({ taxCode: '', identifierType: 'none', deletedAt: new Date() }).run();
    const chartId = addChart(chart), visit = await deposit([['note', 'Tosse.'], ['transcription', `Codice fiscale ${writtenCode}.`]]);
    const choice = { chartId: answer === 'other' ? chartId : '', owners: { [writtenCode]: answer } };
    await incoming.refreshAgentIncoming();
    await incoming.chooseAgentRecipient(visit.key, choice);
    assert.equal(await decide(visit, 0, 'keep'), true, failure(visit));
    return { chartId, visit, choice };
}
test('codice nel testo «del paziente», nome della scheda corretto dopo: il codice uguale basta', async () => {
    const { chartId, visit, choice } = await written('patient', { taxCode: writtenCode, identifierType: 'cf' });
    edit(chartId, { firstName: 'Generica' });
    await newSession();
    assert.equal(shown(visit)?.patient, null);
    await incoming.chooseAgentRecipient(visit.key, choice);
    assert.equal(await apply(visit), 1);
});

test('codice nel testo «di un altro»: la scheda che ora porta proprio quel codice non riceve', async () => {
    const { chartId, visit, choice } = await written('other', {});
    edit(chartId, { taxCode: writtenCode, identifierType: 'cf' });
    await newSession();
    await incoming.chooseAgentRecipient(visit.key, choice);
    const before = everything();
    assert.equal(await apply(visit), 0);
    assert.equal(everything(), before);
    assert.equal(shown(visit)?.patient, null);
});

test('codice nel testo «di un altro», persona cambiata: serve la scheda, non basta la risposta sul codice', async () => {
    const { chartId, visit, choice } = await written('other', {});
    edit(chartId, { lastName: 'Esempio' });
    await newSession();
    await incoming.chooseAgentRecipient(visit.key, { chartId: '', owners: choice.owners });
    assert.equal(await apply(visit), 0);
    await incoming.chooseAgentRecipient(visit.key, choice);
    assert.equal(await apply(visit), 1);
});

test('cambia soltanto il giorno di nascita, già esatto: il resto si ferma', async () => {
    const chartId = addChart({ birthDate: new Date('1950-01-02'), birthDatePrecision: 'exact', birthYear: null }), visit = await partial(chartId);
    edit(chartId, { birthDate: new Date('1950-01-03') });
    await newSession();
    const before = everything();
    assert.equal(await apply(visit), 0);
    assert.equal(everything(), before);
    assert.equal(shown(visit)?.patient, null);
});

test('nuova sessione, scheda riscelta senza dire di chi è il codice nel testo: il resto resta fermo', async () => {
    const { chartId, visit, choice } = await written('other', {});
    edit(chartId, { lastName: 'Esempio' });
    await newSession();
    await incoming.chooseAgentRecipient(visit.key, { chartId, owners: {} });
    const before = everything();
    assert.equal(await apply(visit), 0);
    assert.equal(everything(), before);
    assert.equal(shown(visit)?.patient, null);
    await incoming.chooseAgentRecipient(visit.key, choice);
    assert.equal(await apply(visit), 1);
});

test('cambia soltanto il tipo di identificativo, a parità di valore: il resto si ferma', async () => {
    const chartId = addChart({ identifierType: 'stp', taxCode: demoIdentifier(169) }), visit = await partial(chartId);
    edit(chartId, { identifierType: 'passport' });
    await newSession();
    assert.equal(shown(visit)?.patient, null);
    assert.equal(await apply(visit), 0);
});

for (const coded of [false, true]) {
    async function reviewedPartials(count: number) {
        emptyQueue();
        dbServer.update(patients).set({ taxCode: '', identifierType: 'none', deletedAt: new Date() }).run();
        const chartId = addChart(coded ? { taxCode: visitCode, identifierType: 'cf' } : {});
        const visits: Deposited[] = [];
        for (let i = 0; i < count; i++) {
            const visit = await deposit([['note', 'Tosse.'], ['note', 'Febbre.'], ['note', 'Visita.']], coded ? { fiscalCode: visitCode } : undefined);
            await incoming.refreshAgentIncoming();
            if (!coded) await choose(visit, chartId);
            assert.equal(await decide(visit, 0, 'keep'), true, failure(visit));
            visits.push(visit);
        }
        edit(chartId, { lastName: 'Esempio' });
        await newSession();
        if (!coded) for (const visit of visits) await choose(visit, chartId);
        return { chartId, visits };
    }
    const who = coded ? 'con codice' : 'senza codice';
    test(`subito dopo la nuova scelta ${who}, le due voci passano senza aspettare il ricaricamento`, async () => {
        const { chartId, visits } = await reviewedPartials(1);
        const visit = visits[0] ?? assert.fail('Visita mancante');
        assert.equal(await decide(visit, 1, 'keep'), true, failure(visit));
        assert.equal(await decide(visit, 2, 'keep'), true, failure(visit));
        assert.deepEqual(entries(chartId), visit.ids);
    });
    test(`un solo Applica tutte completa due visite ${who} già iniziate sulla stessa scheda`, async () => {
        const { chartId, visits } = await reviewedPartials(2);
        assert.equal(await incoming.applyAllReadyAgentVisits(), 2);
        assert.deepEqual(entries(chartId).sort(), visits.flatMap(visit => visit.ids).sort());
    });
}

test('dopo aver ripristinato la scheda creata con un codice corretto si può completare la visita', async () => {
    const { deletePatientOperation } = await import('./patient-delete-operation.ts');
    const { writeAuditEventInTransaction } = await import('./security/audit.ts');
    const visit = await createdWithCorrectedCode(), id = visit.visitId, version = versionOf(id);
    const audit = { actorType: 'user', actorRef: actor, sourceSurface: 'web', archiveGeneration: generation, flags: [] } satisfies Parameters<typeof deletePatientOperation>[0]['audit'];
    assert.equal(deletePatientOperation({ patientId: id, expectedVersion: version, deletionReason: 'prova', request: new Request('http://127.0.0.1/'), audit }).status, 200);
    await newSession();
    assert.equal(await correctRest(visit), false);
    dbServer.transaction(tx => {
        database.prepare('UPDATE patients SET deleted_at=NULL, deletion_reason=NULL, version=version+1 WHERE id=?').run(id);
        writeAuditEventInTransaction(tx, { ...audit, eventType: 'patient.restored', outcome: 'success', subjectType: 'patient', subjectRef: id,
            redactedMetadata: { changedFields: ['deletedAt', 'deletionReason'], resourceVersion: version + 2 } });
    });
    await newSession();
    assert.equal(await correctRest(visit), true, failure(visit));
});

for (const missing of ['la registrazione', 'il dettaglio della modifica'] as const) {
    test(`dopo la creazione, se manca ${missing}, il solo codice attuale non conferma la persona`, async () => {
        const { writeAuditEventInTransaction } = await import('./security/audit.ts');
        const visit = await createdWithCorrectedCode(), id = visit.visitId, version = versionOf(id) + 1;
        const plan = await prepareAgentItemDecision(await planned(visit), visit.ids[1]!, 'correct', signal(), { drugName: 'Farmaco sintetico', dosage: '10 mg', status: 'unverified' });
        assert.ok(plan && 'expectedVersion' in plan);
        dbServer.transaction(tx => {
            database.prepare('UPDATE patients SET version=version+1 WHERE id=?').run(id);
            if (missing === 'il dettaglio della modifica') writeAuditEventInTransaction(tx, {
                eventType: 'patient.updated', outcome: 'success', subjectType: 'patient', subjectRef: id,
                actorType: 'user', actorRef: actor, sourceSurface: 'web', archiveGeneration: generation, redactedMetadata: { resourceVersion: version },
            });
        });
        unchanged(() => item({ ...plan, expectedVersion: version }), 'senza cronologia il codice da solo non basta');
        unchanged(() => item({ ...plan, expectedVersion: version, recipientCheckedAt: version }), 'la conferma non sostituisce la cronologia');
        assert.equal(stored(id).recipientCodeKept, false);
    });
}

test('il server respinge un codice diverso da quello confermato alla creazione anche con la versione attuale', async () => {
    const visit = await createdWithCorrectedCode(), id = visit.visitId;
    const plan = await prepareAgentItemDecision(await planned(visit), visit.ids[1]!, 'correct', signal(), { drugName: 'Farmaco sintetico', dosage: '10 mg', status: 'unverified' });
    assert.ok(plan && 'expectedVersion' in plan);
    edit(id, { taxCode: otherCode });
    assert.equal(stored(id).recipientCodeKept, false);
    unchanged(() => item({ ...plan, expectedVersion: versionOf(id), recipientCheckedAt: versionOf(id) }), 'il codice confermato deve corrispondere');
});

for (const kind of ['voce', 'gruppo'] as const) test(`${kind}: il server verifica il codice anche per una scheda già esistente`, async () => {
    emptyQueue();
    dbServer.update(patients).set({ taxCode: '', identifierType: 'none', deletedAt: new Date() }).run();
    const id = addChart({ taxCode: visitCode, identifierType: 'cf' }), visit = await threeItems({ fiscalCode: visitCode });
    assert.equal(await decide(visit, 0, 'keep'), true);
    const review = await planned(visit);
    const plan = kind === 'voce' ? await prepareAgentItemDecision(review, visit.ids[1]!, 'keep', signal()) : await prepareAgentApplication(review, signal());
    assert.ok(plan && 'expectedVersion' in plan);
    edit(id, { taxCode: thirdCode });
    const submit = kind === 'voce' ? item : post;
    unchanged(() => submit({ ...plan, expectedVersion: versionOf(id), recipientCheckedAt: versionOf(id) }));
    edit(id, { taxCode: visitCode });
    await newSession();
    assert.equal(await apply(visit), 1);
});
