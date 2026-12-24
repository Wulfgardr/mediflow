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
import { AGENT_PLAN_VERSION } from './agent-visit-application-contract';
import { agentBase64, type AgentItemKind } from './agent-cassette-crypto';
import { sealAgentItemNode } from '../packages/agent-client/src/cassette-crypto';
import { encryptData, generateMasterKey } from './security/security';
import { db, type Patient } from './db';
import { isValidItalianTaxCode } from './patient-identity';
import { checkAuthHealthRequest } from './security/client-auth-api';

const directory = mkdtempSync(join(tmpdir(), 'mediflow-visit-without-code-'));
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
const { agentVisitOutcome, applyAgentVisit, decideAgentVisitItem: decideOnServer, incomingVisitDecisions } = await import('./agent-visit-application.ts');
const incoming = await import('./agent-incoming.ts');
const { archiveGenerationForSession } = await import('./security/archive-session-generation.ts');
const { agentVisitAwaitsReview, inspectAgentVisit, newAgentPatientBlock, prepareAgentItemDecision } = await import('./agent-visit-review.ts');

const database = dbServer.$client, actor = fixture.session.userId, generation = archiveGenerationForSession(fixture.session)!;
const clinic = 'synthetic-clinic', masterKey = await generateMasterKey();
const taxCode = (body: string) => [...'ABCDEFGHIJKLMNOPQRSTUVWXYZ'].map(letter => body + letter).find(isValidItalianTaxCode)!;
const ownCode = taxCode('CF_TEST_0000158'), motherCode = taxCode('CF_TEST_0000152'), doctorCode = taxCode('CF_TEST_0000166');
const withoutCode = { identifierType: 'none' };

db.setKey(masterKey);
Object.defineProperty(globalThis, 'document', { configurable: true, value: { cookie: '' } });
const chart = (id: string) => charts().find(row => row.id === id);
const charts = (): Patient[] => JSON.parse(JSON.stringify(dbServer.select().from(patients).all()));
mock.method(db.patients, 'toArray', async () => charts());
mock.method(db.patients, 'query', () => ({ toArray: async () => charts() }));
mock.method(db.patients, 'get', async (id: string) => chart(id));
const inbox = '/api/agent-mandates/incoming', posts: string[] = [], confirmations: string[] = [];
let held: { visitId: string; asked: () => void; released: Promise<void> } | undefined, release = () => {};
function holdReading({ visitId }: Deposited) {
    const slow = Promise.withResolvers<void>(), asked = Promise.withResolvers<void>();
    held = { visitId, asked: asked.resolve, released: slow.promise };
    release = () => { held = undefined; slow.resolve(); };
    return asked.promise;
}
test.afterEach(() => release());
mock.method(globalThis, 'fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const { pathname, searchParams } = new URL(String(input), 'http://127.0.0.1');
    if (pathname === '/api/auth/check') return Response.json({ status: 'ok', hasSession: true, archiveGeneration: generation }, { headers: { ETag: '"synthetic-without-code"' } });
    if (pathname === '/api/auth/profile') return Response.json({ doctorTaxCode: doctorCode });
    if (pathname === '/api/context') return Response.json({ ambulatoryId: clinic });
    if (pathname === '/api/agent-mandates/confirmation') {
        if (init?.method === 'POST') confirmations.push(JSON.parse(String(init.body)).action);
        return Response.json(confirmationTicket);
    }
    if (init?.method === 'POST') {
        posts.push(pathname);
        const request = new Request('http://127.0.0.1' + pathname, { method: 'POST', headers: new Headers(init.headers) }), body = JSON.parse(String(init.body));
        try {
            const receipt = pathname === inbox ? applyAgentVisit(request, fixture.session, body, clinic) : decideOnServer(request, fixture.session, body);
            if (!answerLost) return Response.json(receipt);
            answerLost = false;
            return Response.error();
        }
        catch (error) { return Response.json({ status: 'not_applied', reason: String(error) }, { status: 409 }); }
    }
    const visitId = searchParams.get('visit');
    if (!visitId) return Response.json(readAgentCassetteIndex(database, actor, searchParams.get('after')));
    if (held?.visitId === visitId) { held.asked(); await held.released; }
    return Response.json(stored(visitId));
});
let confirmationTicket: object | null = null, answerLost = false;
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
    return id;
}
const changeChart = (id: string, column: 'version' | 'is_archived' | 'deleted_at', value: number) =>
    database.prepare(`UPDATE patients SET ${column}=? WHERE id=?`).run(value, id);

type Written = [kind: 'note' | 'transcription' | 'diagnosis', text: string];
async function deposit(items: Written[], anchor: object = withoutCode, date?: string) {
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
        receipt = run(() => store.add(principal, visitId, receipt.revision, { id, kind, ...seal(id, kind, kind === 'diagnosis' ? { values: { description: text } } : { text, ...(date && { date }) }), documentHash: null }));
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
type Choice = Parameters<typeof inspectAgentVisit>[6];
const read = (visit: Deposited, choice?: Choice, ambulatoryId: string | undefined = clinic) =>
    inspectAgentVisit(stored(visit.visitId), charts(), doctorCode, db.getSessionReadSignal(), undefined, ambulatoryId, choice);
const chosen = (chartId: string, owners: Record<string, 'patient' | 'other'> = {}): Choice => ({ chartId, owners });

test('senza codice la visita aspetta la scelta del medico, anche con un solo omonimo', async () => {
    addChart();
    const review = await read(await deposit([['transcription', 'Paziente Xdemo Zcase, settanta anni.']]));
    assert.deepEqual([review.patient, review.blockers], [null, []]);
    assert.deepEqual(review.newPatient?.proposed, { taxCode: '', firstName: '', lastName: '' });
    assert.deepEqual(review.recipient?.names.map(({ name, passage }) => [name, passage.document]), [['Xdemo Zcase', null]]);
    assert.equal(newAgentPatientBlock(review.newPatient!, review.newPatient!.proposed), 'Scegli la scheda del paziente.');
    assert.equal(agentVisitAwaitsReview(review), false);
    assert.deepEqual((await read(await deposit([['note', 'Tosse.']]), undefined, '')).blockers, ['Scegli la scheda del paziente.']);
});

test('un’àncora vuota o malformata resta come oggi', async () => {
    const chartId = addChart();
    for (const anchor of [{}, { identifierType: 'cf' }, { identifierType: 'none', fiscalCode: '' }, { identifierType: 'none', fiscalCode: null }]) {
        const visit = await deposit([['transcription', 'Paziente Xdemo Zcase.']], anchor);
        const review = await read(visit, chosen(chartId));
        assert.deepEqual([review.patient, review.recipient], [null, undefined]);
        assert.equal(newAgentPatientBlock(review.newPatient!, review.newPatient!.proposed), 'Controlla il codice fiscale della visita.');
        assert.deepEqual((await read(visit, chosen(chartId), '')).blockers, ['Controlla il codice fiscale della visita.']);
    }
});

test('la scheda scelta diventa il destinatario, qualunque sia il suo identificativo', async () => {
    const visit = await deposit([['transcription', 'Paziente Xdemo Zcase.']]);
    const identified: ChartFields[] = [{}, { taxCode: 'STP_TEST_0000169', identifierType: 'stp' }, { taxCode: 'DOC_TEST_001', identifierType: 'passport' }, { taxCode: taxCode('CF_TEST_0000164'), identifierType: 'cf' }];
    for (const fields of identified) {
        const chartId = addChart(fields), review = await read(visit, chosen(chartId));
        assert.deepEqual([review.patient?.id, review.newPatient, review.blockers], [chartId, null, []]);
        assert.equal(agentVisitAwaitsReview(review), true);
    }
    const archived = addChart({ isArchived: true }), removed = addChart({ deletedAt: new Date() });
    assert.deepEqual((await read(visit, chosen(archived))).blockers, ['La scheda della visita è archiviata.']);
    const lost = await read(visit, chosen(removed));
    assert.deepEqual([lost.patient, lost.blockers], [null, []]);
    assert.ok(lost.newPatient && lost.recipient);
});

test('la nota dà i nomi solo quando manca la trascrizione', async () => {
    const both = await read(await deposit([['note', 'Paziente Xone Zsample.'], ['transcription', 'Paziente Xdemo Zcase.']]));
    assert.deepEqual(both.recipient?.names.map(({ name }) => name), ['Xdemo Zcase']);
    const note = await read(await deposit([['note', 'Paziente Xone Zsample.']]));
    assert.deepEqual(note.recipient?.names.map(({ name, passage }) => [name, passage.document]), [['Xone Zsample', 'Nota']]);
    assert.deepEqual(note.newPatient?.sources.map(({ document }) => document), ['Nota']);
});

test('un codice nel testo chiede di chi è prima di scegliere o creare', async () => {
    const own = addChart({ taxCode: ownCode, identifierType: 'cf' }), mother = addChart({ firstName: 'Enote', lastName: 'Casoy', taxCode: motherCode, identifierType: 'cf' });
    const open = addChart(), other = addChart({ taxCode: taxCode('CF_TEST_0000161'), identifierType: 'cf' });
    const visit = await deposit([['note', `Medico ${doctorCode}. Codice ${ownCode}.`], ['transcription', `Neonato Xset Casoy. Codice fiscale della mamma ${motherCode}.`]]);
    const asked = await read(visit, chosen(open));
    assert.deepEqual(asked.recipient?.codes.map(({ taxCode, passage }) => [taxCode, passage.relative, passage.document]), [[motherCode, true, null], [ownCode, false, 'Nota']]);
    assert.deepEqual([asked.patient, asked.newPatient, asked.blockers], [null, null, ['Indica di chi è il codice fiscale nel testo.']]);
    assert.deepEqual((await read(visit, chosen(open, { [ownCode]: 'other' }))).blockers, ['Indica di chi è il codice fiscale nel testo.']);

    const others = { [ownCode]: 'other', [motherCode]: 'other' } as const;
    assert.equal((await read(visit, chosen(open, others))).patient?.id, open);
    for (const id of [mother, own]) assert.equal((await read(visit, chosen(id, others))).patient, null);
    const creating = (await read(visit, chosen('', others))).newPatient!;
    assert.equal(newAgentPatientBlock(creating, { taxCode: motherCode, firstName: 'Xset', lastName: 'Casoy' }), 'Controlla il codice fiscale della visita.');

    const declared = { [ownCode]: 'patient', [motherCode]: 'other' } as const;
    for (const id of ['', other, open, mother]) assert.equal((await read(visit, chosen(id, declared))).patient?.id, own);
    const both = await read(visit, chosen(open, { [ownCode]: 'patient', [motherCode]: 'patient' }));
    assert.deepEqual([both.patient, both.newPatient, both.blockers], [null, null, ['Due codici fiscali risultano del paziente: correggi una risposta.']]);
    changeChart(own, 'deleted_at', Date.now());
    const unmatched = await read(visit, chosen(open, declared));
    assert.deepEqual([unmatched.patient, unmatched.newPatient?.proposed.taxCode], [null, ownCode]);
});

const shown = (visit: Deposited) => incoming.agentIncomingSnapshot().visits.find(review => review.visit.cassette.id === visit.visitId);
const entries = (chartId = '%') => database.prepare<[string], { id: string; date: number }>('SELECT id, date FROM entries WHERE patient_id LIKE ? ORDER BY rowid').all(chartId);
async function queued(items: Written[], date?: string) {
    database.prepare('DELETE FROM agent_cassettes').run();
    const visit = await deposit(items, withoutCode, date);
    await incoming.refreshAgentIncoming();
    assert.ok(shown(visit));
    return visit;
}
const choose = (visit: Deposited, chartId: string, owners?: Record<string, 'patient' | 'other'>) => incoming.chooseAgentRecipient(visit.key, chosen(chartId, owners)!);

test('la visita entra nella scheda scelta, anche senza codice, con la data della visita', async () => {
    const chartId = addChart(), visit = await queued([['note', 'Tosse.'], ['transcription', 'Paziente Xdemo Zcase.']], '2026-12-07');
    assert.equal(await incoming.applyReviewedAgentVisits([visit.visitId]), 0);
    await choose(visit, chartId);
    assert.equal(shown(visit)?.patient?.id, chartId);
    assert.equal(await incoming.applyReviewedAgentVisits([visit.visitId]), 1);
    assert.deepEqual(entries(chartId).map(({ id }) => id), visit.ids);
    for (const { date } of entries(chartId)) assert.equal(new Date(date * 1000).toISOString().slice(0, 10), '2026-12-07');
    assert.equal(shown(visit), undefined);
});

test('scelta cambiata e applicata subito: nessuna scrittura, neanche con una lettura già in corso', async () => {
    const first = addChart(), second = addChart({ birthYear: 1985 }), visit = await queued([['note', 'Tosse.'], ['transcription', 'Paziente Xdemo Zcase.']]);
    const before = entries(), sent = posts.length;
    await choose(visit, first);
    const asked = holdReading(visit), reading = incoming.refreshAgentIncoming();
    await asked;
    const changed = choose(visit, second);
    assert.equal(shown(visit)?.patient, null);
    const applied = incoming.applyReviewedAgentVisits([visit.visitId]);
    release();
    assert.equal(await applied, 0);
    await Promise.all([reading, changed]);
    assert.deepEqual([entries(), posts.length], [before, sent]);
    assert.equal(shown(visit)?.patient?.id, second);

    const reviewed = shown(visit)!;
    const again = choose(visit, first);
    assert.equal(await incoming.decideAgentVisitItem(reviewed, visit.ids[0]!, 'keep'), false);
    await again;
    assert.deepEqual([entries(), posts.length], [before, sent]);
});

test('una scelta fatta mentre la visita si applica ferma la scrittura nella scheda di prima', async () => {
    const first = addChart(), second = addChart(), before = entries(), sent = posts.length;
    for (const write of [(visit: Deposited) => incoming.applyReviewedAgentVisits([visit.visitId]), (visit: Deposited) => incoming.decideAgentVisitItem(shown(visit)!, visit.ids[0]!, 'keep')]) {
        const visit = await queued([['note', 'Tosse.'], ['transcription', 'Paziente Xdemo Zcase.']]);
        await choose(visit, first);
        const asked = holdReading(visit), writing = write(visit);
        await asked;
        const changed = choose(visit, second);
        release();
        assert.ok(!await writing);
        await changed;
        assert.equal(shown(visit)?.patient?.id, second);
        assert.deepEqual([entries(), posts.length], [before, sent]);
    }
});

test('una lettura già partita non rimette in mostra la scheda di prima', async () => {
    const first = addChart(), second = addChart(), visit = await queued([['note', 'Tosse.']]), later = await deposit([['note', 'Febbre.']]);
    await choose(visit, first);
    const asked = holdReading(later), reading = incoming.refreshAgentIncoming();
    await asked;
    const seen = new Set<string | undefined>(), stop = incoming.subscribeAgentIncoming(() => { seen.add(shown(visit)?.patient?.id); });
    const changed = choose(visit, second);
    release();
    await Promise.all([reading, changed]);
    stop();
    assert.deepEqual([...seen], [undefined, second]);
});

test('una scheda cambiata, archiviata o eliminata dopo la scelta ferma la scrittura', async () => {
    const before = entries();
    for (const [column, value] of [['version', 2], ['is_archived', 1], ['deleted_at', Date.now()]] as const) {
        const chartId = addChart(), visit = await queued([['note', 'Tosse.']]);
        await choose(visit, chartId);
        changeChart(chartId, column, value);
        assert.equal(await incoming.applyReviewedAgentVisits([visit.visitId]), 0);
        assert.deepEqual(entries(), before);
    }
    const chartId = addChart(), visit = await queued([['note', 'Tosse.']]);
    await choose(visit, chartId);
    changeChart(chartId, 'version', 2);
    await incoming.refreshAgentIncoming();
    assert.equal(await incoming.applyReviewedAgentVisits([visit.visitId]), 1);
});

test('una visita decisa in parte si completa anche se la scheda non ha un codice', async () => {
    const chartId = addChart(), visit = await queued([['note', 'Tosse.'], ['transcription', 'Paziente Xdemo Zcase.']]);
    await choose(visit, chartId);
    assert.equal(await incoming.decideAgentVisitItem(shown(visit)!, visit.ids[0]!, 'keep'), true);
    assert.equal(shown(visit)?.recipient, undefined);
    await incoming.refreshAgentIncoming();
    const partial = shown(visit)!;
    assert.deepEqual([partial.patient?.id, partial.blockers, partial.recipient], [chartId, [], undefined]);
    assert.equal(await incoming.applyReviewedAgentVisits([visit.visitId]), 1);
    assert.deepEqual(entries(chartId).map(({ id }) => id), visit.ids);
});

test('dopo uno scarto e una nuova sessione la scheda si può ancora scegliere, non creare', async () => {
    const chartId = addChart(), visit = await queued([['note', 'Tosse.'], ['transcription', 'Paziente Xdemo Zcase.']]);
    await choose(visit, chartId);
    assert.equal(await incoming.decideAgentVisitItem(shown(visit)!, visit.ids[1]!, 'discard'), true);
    db.setKey(null);
    db.setKey(masterKey);
    await incoming.refreshAgentIncoming();
    const reopened = shown(visit)!;
    assert.deepEqual([reopened.patient, reopened.newPatient, reopened.blockers], [null, null, ['Per completare una visita già decisa in parte, serve la scheda del paziente.']]);
    assert.ok(reopened.recipient);
    await choose(visit, chartId);
    assert.equal(await incoming.applyReviewedAgentVisits([visit.visitId]), 1);
    assert.deepEqual(entries(chartId).map(({ id }) => id), visit.ids.slice(0, 1));
});

test('una voce già segnata da scartare non entra nella scheda scelta dopo', async () => {
    const chartId = addChart(), visit = await queued([['note', 'Tosse.'], ['transcription', 'Paziente Xdemo Zcase.'], ['diagnosis', '']]);
    const { revision } = shown(visit)!.visit.cassette, [noteId, ...discarded] = visit.ids;
    for (const id of discarded) assert.equal(incoming.stageNewAgentVisitItem(visit.visitId, revision, id, { decision: 'discard' }), true);
    await choose(visit, chartId);
    assert.deepEqual(incoming.agentIncomingSnapshot().drafts[visit.visitId]?.decisions, Object.fromEntries(discarded.map(id => [id, { decision: 'discard' }])));
    assert.equal(incoming.agentIncomingSnapshot().applicationErrors.has(visit.visitId), false);
    assert.equal(await incoming.applyReviewedAgentVisits([visit.visitId]), 1);
    assert.deepEqual(entries(chartId).map(({ id }) => id), [noteId]);
    assert.deepEqual(stored(visit.visitId).discardedItemIds, discarded);
    assert.equal(shown(visit), undefined);
});

test('con una voce già in scheda, quelle segnate «Da scartare» prima della scelta chiudono la visita', async () => {
    const chartId = addChart({ birthYear: 1961 }), visit = await queued([['note', 'Tosse.'], ['transcription', 'Paziente Xdemo Zcase.'], ['diagnosis', '']]), [noteId, spokenId, unclearId] = visit.ids;
    const { revision } = shown(visit)!.visit.cassette;
    const stage = (id: string) => assert.equal(incoming.stageNewAgentVisitItem(visit.visitId, revision, id, { decision: 'discard' }), true);
    stage(spokenId!);
    await choose(visit, chartId);
    assert.equal(await incoming.decideAgentVisitItem(shown(visit)!, noteId!, 'keep'), true);
    await incoming.refreshAgentIncoming();
    const { version } = chart(chartId)!, partial = await drawn(visit);
    assert.deepEqual([partial.ready, partial.footer], [true, '|Scarta la visita|Zcase Xdemo|anno stimato 1961 · senza codice fiscale|Applica le voci chiare|']);
    assert.equal(await incoming.applyReviewedAgentVisits([visit.visitId]), 1);
    assert.deepEqual([stored(visit.visitId).appliedItemIds, stored(visit.visitId).discardedItemIds], [[noteId], [spokenId]]);
    const waiting = await drawn(visit);
    assert.deepEqual([waiting.ready, waiting.footer.split('|')[1]], [false, 'Decidi prima le voci segnate.']);
    stage(unclearId!);
    assert.match((await drawn(visit)).footer, /Applica le voci rimaste/u);
    assert.equal(await incoming.applyReviewedAgentVisits([visit.visitId]), 1);
    assert.deepEqual([shown(visit), chart(chartId)?.version, entries(chartId).map(({ id }) => id)], [undefined, version, [noteId]]);
    assert.deepEqual(agentVisitOutcome({ actorRef: actor, agentRef: visit.principal.agentRef, archiveGeneration: generation }, visit.visitId),
        { stato: 'registrata', registrate: 1, giaInScheda: 0, corrette: 0, scartate: 2, restano: 0 });
});

test('il server accetta soli scarti nella scheda che ha già una voce della visita, e la richiesta ripetuta non cambia nulla', async () => {
    const chartId = addChart(), other = addChart(), visit = await deposit([['note', 'Tosse.'], ['transcription', 'Paziente Xdemo Zcase.']]), [noteId, spokenId] = visit.ids;
    const request = () => new Request('http://127.0.0.1' + inbox, { method: 'POST' });
    const discards = (patientId: string, itemIds: string[]) => ({ planVersion: AGENT_PLAN_VERSION, visitId: visit.visitId, phase: 'review', patientId, expectedVersion: chart(patientId)!.version, applicationId: randomUUID(), deferredItemIds: [],
        cassetteRevision: stored(visit.visitId).revision, items: [], decisions: itemIds.map(itemId => ({ itemId, decision: 'discard' })) });
    const send = (body: object) => applyAgentVisit(request(), fixture.session, body, clinic);
    assert.throws(() => send(discards(chartId, visit.ids)), /AGENT_APPLICATION_DENIED/u);
    assert.deepEqual(stored(visit.visitId).discardedItemIds, []);
    const review = await read(visit, chosen(chartId));
    decideOnServer(request(), fixture.session, await prepareAgentItemDecision(review, noteId!, 'keep', db.getSessionReadSignal()));
    const { version } = chart(chartId)!, body = discards(chartId, [spokenId!]);
    for (const refused of [discards(other, [spokenId!]), { ...body, decisions: undefined }, { ...body, decisions: undefined, deferredItemIds: [spokenId] },
        { ...body, deferredItemIds: [spokenId], decisions: [{ itemId: spokenId, decision: 'keep' }] }, { ...body, decisions: [{ itemId: spokenId, decision: 'keep' }] }, { ...body, expectedVersion: version! + 1 }])
        assert.throws(() => send(refused), /AGENT_APPLICATION_DENIED/u);
    assert.deepEqual(stored(visit.visitId).discardedItemIds, []);
    const receipt = send(body);
    assert.deepEqual([receipt.itemCount, receipt.discardedItemCount, receipt.patientVersion], [0, 1, version]);
    assert.deepEqual(send(body), receipt);
    assert.deepEqual([chart(chartId)?.version, stored(visit.visitId).discardedItemIds, entries(chartId).map(({ id }) => id)], [version, [spokenId], [noteId]]);
});

test('con sole voci già scartate, altri scarti non chiudono la visita in una scheda', async () => {
    const chartId = addChart(), visit = await queued([['note', 'Tosse.'], ['transcription', 'Paziente Xdemo Zcase.']]), [noteId, spokenId] = visit.ids;
    await choose(visit, chartId);
    assert.equal(await incoming.decideAgentVisitItem(shown(visit)!, spokenId!, 'discard'), true);
    await incoming.refreshAgentIncoming();
    await choose(visit, chartId);
    const { revision } = shown(visit)!.visit.cassette, { version } = chart(chartId)!;
    assert.equal(incoming.stageNewAgentVisitItem(visit.visitId, revision, noteId!, { decision: 'discard' }), true);
    const partial = await drawn(visit);
    assert.deepEqual([partial.ready, partial.footer.split('|')[1]], [false, 'Tieni la nota o la trascrizione.']);
    assert.equal(await incoming.applyReviewedAgentVisits([visit.visitId]), 0);
    assert.throws(() => applyAgentVisit(new Request('http://127.0.0.1' + inbox, { method: 'POST' }), fixture.session, { planVersion: AGENT_PLAN_VERSION, visitId: visit.visitId, phase: 'review', patientId: chartId,
        expectedVersion: version, applicationId: randomUUID(), deferredItemIds: [], cassetteRevision: revision, items: [], decisions: [{ itemId: noteId, decision: 'discard' }] }, clinic), /AGENT_APPLICATION_DENIED/u);
    assert.deepEqual([stored(visit.visitId).appliedItemIds, stored(visit.visitId).discardedItemIds, entries(chartId)], [[], [spokenId], []]);
});

test('una nuova scelta toglie il messaggio della scheda di prima', async () => {
    const first = addChart(), second = addChart({ birthYear: 1962 }), visit = await queued([['note', 'Tosse.']]);
    const failed = () => incoming.agentIncomingSnapshot().applicationErrors.has(visit.visitId);
    await choose(visit, first);
    changeChart(first, 'is_archived', 1);
    assert.equal(await incoming.applyReviewedAgentVisits([visit.visitId]), 0);
    assert.equal(failed(), true);
    const other = await deposit([['note', 'Febbre.']]);
    await incoming.refreshAgentIncoming();
    assert.equal(await incoming.applyReviewedAgentVisits([other.visitId]), 0);
    await choose(visit, second);
    assert.equal(failed(), false);
    assert.equal(incoming.agentIncomingSnapshot().applicationErrors.has(other.visitId), true);
    assert.equal((await drawn(visit)).footer, '|Scarta la visita|Zcase Xdemo|anno stimato 1962 · senza codice fiscale|Applica la visita|');
    addChart({ birthYear: 1962 });
    await incoming.refreshAgentIncoming();
    assert.match((await drawn(visit)).footer, /anno stimato 1962 · senza codice fiscale\|Un’altra scheda ha gli stessi dati\. Aprile entrambe per distinguerle\./u);
});

test('se una voce è già in una scheda, lo schermo spiega perché la visita resta lì', async () => {
    const first = addChart({ birthYear: 1963 }), second = addChart({ birthYear: 1964 }), visit = await queued([['note', 'Tosse.'], ['transcription', 'Paziente Xdemo Zcase.']]);
    const reason = 'Una voce della visita è già in questa scheda: le altre vanno qui.';
    await choose(visit, first);
    answerLost = true;
    assert.equal(await incoming.decideAgentVisitItem(shown(visit)!, visit.ids[0]!, 'keep'), false);
    assert.ok(!(await drawn(visit)).footer.includes(reason));
    await choose(visit, second);
    const page = await drawn(visit);
    assert.deepEqual([shown(visit)?.patient?.id, page.ready, page.footer], [first, true, `|${reason}|Scarta la visita|Zcase Xdemo|anno stimato 1963 · senza codice fiscale|Applica le voci rimaste|`]);
    assert.equal(await incoming.applyReviewedAgentVisits([visit.visitId]), 1);
    assert.deepEqual([entries(first).length, entries(second).length], [2, 0]);
    const code = taxCode('CF_TEST_0000157'), owner = addChart({ taxCode: code, identifierType: 'cf' }), coded = await queued([['note', `Codice fiscale ${code}.`]]);
    await choose(coded, '', { [code]: 'patient' });
    assert.equal(shown(coded)?.patient?.id, owner);
    assert.ok(!(await drawn(coded)).footer.includes(reason));
});

test('con tutte le voci da scartare la visita non si applica finché il medico non ne tiene una', async () => {
    const chartId = addChart(), visit = await queued([['note', 'Tosse.']]), before = entries();
    const { revision } = shown(visit)!.visit.cassette;
    incoming.stageNewAgentVisitItem(visit.visitId, revision, visit.ids[0]!, { decision: 'discard' });
    await choose(visit, chartId);
    const page = await drawn(visit);
    assert.match(page.footer, /\|Tieni la nota o la trascrizione\.\|/u);
    assert.equal(page.ready, false);
    assert.equal(await incoming.applyReviewedAgentVisits([visit.visitId]), 0);
    assert.equal(await incoming.applyAllReadyAgentVisits(), 0);
    const { batch, applicationErrors } = incoming.agentIncomingSnapshot(), needed = 'Tieni la nota o la trascrizione.';
    assert.deepEqual([applicationErrors.get(visit.visitId)?.message, batch?.result?.reasons], [needed, [{ message: needed, count: 1 }]]);
    assert.deepEqual(entries(), before);
    assert.equal(incoming.stageNewAgentVisitItem(visit.visitId, revision, visit.ids[0]!, null), true);
    assert.equal(await incoming.applyReviewedAgentVisits([visit.visitId]), 1);
});

test('«Applica tutte» prende la visita solo dopo la scelta', async () => {
    const chartId = addChart(), visit = await queued([['note', 'Tosse.']]);
    assert.equal(await incoming.applyAllReadyAgentVisits(), 0);
    const batch = incoming.agentIncomingSnapshot().batch;
    assert.deepEqual(batch && 'result' in batch && batch.result?.reasons.find(({ message }) => message === 'Paziente da scegliere')?.count, 1);
    await choose(visit, chartId);
    assert.equal(await incoming.applyAllReadyAgentVisits(), 1);
    assert.deepEqual(entries(chartId).map(({ id }) => id), visit.ids);
});

test('la conferma con impronta non parte per una visita senza codice, neanche dopo la scelta', async () => {
    const chartId = addChart({ taxCode: taxCode('CF_TEST_0000167'), identifierType: 'cf' }), visit = await queued([['note', 'Tosse.']]);
    await choose(visit, chartId);
    confirmationTicket = { reference: randomUUID(), visitId: visit.visitId, revision: shown(visit)!.visit.cassette.revision };
    await incoming.attemptNativeConfirmation(db.getSessionReadSignal());
    assert.deepEqual(confirmations, []);
    confirmationTicket = null;
});

async function drawn(visit: Deposited) {
    const css = registerHooks({ load: (url, context, next) => url.endsWith('.module.css') ? { format: 'commonjs', shortCircuit: true, source: '' } : next(url, context) });
    const { VisitQueue } = await import('../app/da-decidere/visit-queue').finally(() => css.deregister());
    const { ConfirmProvider } = await import('../components/ui/confirm-dialog');
    const queue = createElement(VisitQueue, { ...incoming.agentIncomingSnapshot(), visits: [shown(visit) ?? assert.fail('Visita assente')] });
    const html = renderToStaticMarkup(createElement(ConfirmProvider, null, queue)), footer = html.slice(html.indexOf('<footer'));
    return { html, title: /<h2[^>]*>(.*?)<\/h2>/u.exec(html)?.[1], footer: footer.replace(/<[^>]+>/gu, '|').replace(/\|+/gu, '|'), ready: /<button(?![^>]*disabled="")[^>]*>(?:Applica|Crea)/u.test(footer) };
}

test('la visita si presenta senza nome nel titolo e senza chiedere un codice fiscale', async () => {
    addChart();
    const visit = await queued([['transcription', 'È qui la figlia, la signora Xdema Zcase.']], '2026-12-07'), page = await drawn(visit);
    assert.deepEqual([page.title, page.ready], ['Paziente senza codice fiscale', false]);
    assert.equal(page.footer, '|Scegli la scheda del paziente.|Scarta la visita|Applica la visita|');
    assert.match(page.html, />Xdema Zcase<.*La frase nomina un familiare o un accompagnatore\./u);
    assert.match(page.html, />Visita del 07\/12\/2026</u);
    assert.doesNotMatch(page.html, /Controlla il codice fiscale|È questa persona|Nel deposito/u);
});

test('accanto ad «Applica» resta la scheda scelta, con la nascita, finché la scelta non cambia', async () => {
    const elder = addChart({ birthYear: 1941 }), younger = addChart({ birthYear: 1965 }), visit = await queued([['note', 'Tosse.']]);
    await choose(visit, younger);
    const page = await drawn(visit);
    assert.deepEqual([page.title, page.ready, page.footer], ['Zcase Xdemo', true, '|Scarta la visita|Zcase Xdemo|anno stimato 1965 · senza codice fiscale|Applica la visita|']);
    const changed = choose(visit, elder), waiting = await drawn(visit);
    assert.deepEqual([waiting.title, waiting.ready, waiting.footer], ['Paziente senza codice fiscale', false, '|Scarta la visita|Applica la visita|']);
    await changed;
    assert.match((await drawn(visit)).footer, /anno stimato 1941/u);
});

test('la nuova scheda si apre solo scrivendo un codice valido, e un codice del paziente usa il modulo di oggi', async () => {
    const visit = await queued([['transcription', `Xdemo Zcase, codice fiscale ${ownCode}. La mamma ${motherCode}.`]]);
    assert.doesNotMatch((await drawn(visit)).html, /Nuova scheda|Cerca fra le schede/u);
    await choose(visit, '', { [ownCode]: 'other', [motherCode]: 'other' });
    const searching = await drawn(visit);
    assert.match(searching.html, /Cerca fra le schede.*Nuova scheda/u);
    assert.match(searching.footer, /Scegli la scheda del paziente\..*Applica la visita/u);
    const chartId = addChart();
    await incoming.refreshAgentIncoming();
    incoming.keepNewPatientIdentity(visit.key, { taxCode: '', firstName: 'Xdemo', lastName: 'Zcase' });
    assert.equal((await drawn(visit)).html.split(`/patients/${chartId}/`).length, 2);
    await choose(visit, '', { [ownCode]: 'patient', [motherCode]: 'other' });
    const declared = await drawn(visit);
    assert.doesNotMatch(declared.html, /Cerca fra le schede/u);
    assert.match(declared.html, new RegExp(`Nuova scheda.*value="${ownCode}"`, 'u'));
    assert.match(declared.footer, /Crea scheda e applica la visita/u);
});

test('una visita ancora aperta, bloccata o di un archivio precedente non propone la scelta', async () => {
    addChart();
    for (const change of ["UPDATE agent_cassettes SET status='open' WHERE id=?", 'UPDATE agent_mandates SET created_at=created_at-2, expires_at=created_at-1 WHERE id=(SELECT mandate_ref FROM agent_cassettes WHERE id=?)',
        'UPDATE agent_mandates SET archive_generation=? WHERE id=(SELECT mandate_ref FROM agent_cassettes WHERE id=?)']) {
        const visit = await queued([['note', 'Tosse.']]), previous = randomUUID();
        if (change.includes('archive_generation')) {
            database.prepare(change).run(previous, visit.visitId);
            database.prepare('UPDATE agent_cassettes SET archive_generation=? WHERE id=?').run(previous, visit.visitId);
        } else database.prepare(change).run(visit.visitId);
        await incoming.refreshAgentIncoming();
        const page = await drawn(visit);
        assert.deepEqual([shown(visit)?.patient, shown(visit)?.recipient, page.title], [null, undefined, 'Paziente senza codice fiscale'], change);
        assert.doesNotMatch(page.html, /Cerca fra le schede|Cambia scheda|Nel deposito/u);
        assert.equal(page.ready, false);
    }
});
