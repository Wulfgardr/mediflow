import assert from 'node:assert/strict';
import test, { mock } from 'node:test';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { VISIT_OPERATIONS } from './agent-mandate-contract';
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
const { createAgentCassetteStore, readAgentCassette, agentCassetteReviewStatus } = await import('./agent-cassette-store.ts');
const { incomingVisitDecisions } = await import('./agent-visit-application.ts');
const { archiveGenerationForSession } = await import('./security/archive-session-generation.ts');
const { agentVisitAwaitsReview, inspectAgentVisit, newAgentPatientBlock } = await import('./agent-visit-review.ts');

const database = dbServer.$client, actor = fixture.session.userId, generation = archiveGenerationForSession(fixture.session)!;
const clinic = 'synthetic-clinic', masterKey = await generateMasterKey();
const taxCode = (body: string) => [...'ABCDEFGHIJKLMNOPQRSTUVWXYZ'].map(letter => body + letter).find(isValidItalianTaxCode)!;
const ownCode = taxCode('CF_TEST_0000158'), motherCode = taxCode('CF_TEST_0000152'), doctorCode = taxCode('CF_TEST_0000166');
const withoutCode = { identifierType: 'none' };

db.setKey(masterKey);
Object.defineProperty(globalThis, 'document', { configurable: true, value: { cookie: '' } });
const chart = (id: string) => charts().find(row => row.id === id);
const charts = () => dbServer.select().from(patients).all() as unknown as Patient[];
mock.method(db.patients, 'toArray', async () => charts());
mock.method(db.patients, 'query', () => ({ toArray: async () => charts() }));
mock.method(db.patients, 'get', async (id: string) => chart(id));
mock.method(globalThis, 'fetch', async (input: RequestInfo | URL) => String(input).endsWith('/api/auth/check')
    ? Response.json({ status: 'ok', hasSession: true, archiveGeneration: generation }, { headers: { ETag: '"synthetic-without-code"' } }) : Response.json({}, { status: 404 }));
assert.equal((await checkAuthHealthRequest()).controlState, 'accepted');
test.after(() => {
    db.setKey(null);
    mock.restoreAll();
    Reflect.deleteProperty(globalThis, 'document');
    database.close();
    rmSync(directory, { recursive: true, force: true });
});

type ChartFields = Partial<typeof patients.$inferInsert>;
function addChart(fields: ChartFields = {}) {
    const id = randomUUID();
    dbServer.insert(patients).values({ id, firstName: 'Xdemo', lastName: 'Zcase', taxCode: '', identifierType: 'none', birthYear: 1950, birthDatePrecision: 'estimated', version: 1, ...fields }).run();
    return id;
}
const changeChart = (id: string, column: 'version' | 'is_archived' | 'deleted_at', value: number) =>
    database.prepare(`UPDATE patients SET ${column}=? WHERE id=?`).run(value, id);

type Written = [kind: 'note' | 'transcription', text: string];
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
        receipt = run(() => store.add(principal, visitId, receipt.revision, { id, kind, ...seal(id, kind, { text, ...(date && { date }) }), documentHash: null }));
        return id;
    });
    run(() => store.close(principal, visitId, receipt.revision));
    return { visitId, ids, principal, key: `${visitId}:${receipt.revision + 1}` };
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
    for (const fields of [{}, { taxCode: 'STP_TEST_0000169', identifierType: 'stp' }, { taxCode: 'DOC_TEST_001', identifierType: 'passport' }, { taxCode: taxCode('CF_TEST_0000164'), identifierType: 'cf' }] as ChartFields[]) {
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
