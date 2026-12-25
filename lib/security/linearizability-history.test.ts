import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { isDeepStrictEqual } from 'node:util';
import { Worker } from 'node:worker_threads';
import test from 'node:test';
import { openClinicalHistoryFixture, pausedJson } from '../clinical-history.fixture.ts';
import { recordHistory } from './linearizability-history.test-support.ts';
import type { VisitCommit, VisitReceipt } from '../visit-commit-contract';

const f = await openClinicalHistoryFixture();
test.after(f.close);
const lists = ['patients', 'entries', 'checkups'] as const;

async function responseValue(response: Response) {
    return { status: response.status, value: await response.json() };
}

type Listed = { tag: string; rows: { id: string; version: number; diagnoses?: string; content?: string }[] };

async function validator(list: typeof lists[number], previous?: Listed): Promise<Listed> {
    const response = await f.list(list, previous?.tag);
    const tag = response.headers.get('etag');
    assert.ok(tag, list);
    if (previous && response.status === 304) {
        assert.equal(tag, previous.tag, list);
        assert.equal(await response.text(), '');
        const current = await validator(list);
        assert.deepEqual(current, previous, list);
        return current;
    }
    assert.equal(response.status, 200, list);
    const rows = await response.json();
    if (previous) {
        assert.notEqual(tag, previous.tag, list);
        assert.notDeepEqual(rows, previous.rows, list);
    }
    return { tag, rows };
}

test('ciascuna mutazione confermata invalida solo le liste di cui cambia il contenuto e si rilegge dalla risorsa interessata', async t => {
    const id = randomUUID(), therapyId = randomUUID();
    let baseline = await Promise.all(lists.map(list => validator(list)));
    const write = async (action: Promise<Response>, status: number) => {
        assert.equal((await action).status, status);
        baseline = await Promise.all(lists.map((list, i) => validator(list, baseline[i])));
        for (const [i, list] of lists.entries()) {
            const hit = await f.list(list, baseline[i].tag);
            assert.equal(hit.status, 304, list);
            assert.equal(hit.headers.get('etag'), baseline[i].tag);
            assert.equal(await hit.text(), '');
        }
    };
    const profile = () => baseline[0].rows.find(row => row.id === id);
    const medications = async () => {
        const response = await f.list('therapies', baseline[0].tag);
        assert.equal(response.status, 200);
        return (await response.json() as { id: string; dosage: string }[]).filter(row => row.id === therapyId);
    };
    await write(f.createPatient(id), 201);
    assert.equal(profile()?.version, 1);
    const diagnoses = await f.seal([{ description: 'Diagnosi sintetica' }]);
    await write(f.patient(id, 'PUT', { version: 1, diagnoses }), 200);
    assert.equal(profile()?.diagnoses, diagnoses);
    await write(f.createTherapy({ id: therapyId, patientId: id, drugName: 'Farmaco sintetico', dosage: 'prima', startDate: '2026-02-01' }), 201);
    assert.equal((await medications())[0]?.dosage, 'prima');
    await write(f.therapy(therapyId, 'PUT', { version: 1, dosage: 'seconda' }), 200);
    assert.equal((await medications())[0]?.dosage, 'seconda');
    await write(f.therapy(therapyId, 'DELETE', { version: 2, deletionReason: await f.seal('Sintetico') }), 200);
    assert.deepEqual(await medications(), []);
    const entryId = randomUUID();
    const diary = () => baseline[1].rows.find(row => row.id === entryId);
    await write(f.createEntry({ id: entryId, patientId: id, date: '2026-02-01T10:00:00Z', type: 'visit',
        title: await f.seal('Visita sintetica'), content: await f.seal('Prima stesura') }), 201);
    assert.equal(await f.open(diary()!.content!), 'Prima stesura');
    await write(f.entry(entryId, 'PUT', { version: 1, content: await f.seal('Correzione') }), 200);
    assert.equal(await f.open(diary()!.content!), 'Correzione');
    await write(f.entry(entryId, 'DELETE', { version: 2, deletionReason: await f.seal('Sintetico') }), 200);
    assert.equal(diary(), undefined);
    await write(f.entry(entryId, 'PUT', { version: 3, deletedAt: null }), 200);
    assert.equal(diary()?.version, 4);
    assert.equal(await f.open(diary()!.content!), 'Correzione');
    const command = await f.prepare(id, [], 2);
    await write(f.visit(id, command), 200);
    assert.equal(profile()?.version, 3);
    const note = () => baseline[1].rows.find(row => row.id === command.entryAttempt);
    assert.equal(await f.open(note()!.content!), 'Testo sintetico della visita');
    await write(f.patient(id, 'DELETE', { version: 3, deletionReason: await f.seal('Sintetico') }), 200);
    assert.equal(profile(), undefined);
    assert.equal(note(), undefined);
    const trash = async () => (await (await f.trash()).json()).softDeleted.map((row: { id: string }) => row.id);
    assert.ok((await trash()).includes(id));
    await write(f.restore(id), 200);
    assert.equal(profile()?.version, 5);
    assert.equal(await f.open(note()!.content!), 'Testo sintetico della visita');
    assert.ok(!(await trash()).includes(id));
    t.diagnostic('12 scritture, 36 riletture con il vecchio ETag, 36 con quello corrente');
});

type State = { version: number; diagnoses: string | null; receipt: VisitReceipt | null; content: string | null; dosage: string };
type CommitResult = { status: number; value: VisitReceipt | { code: string } };

for (const schedule of ['sqlite-first', 'profile-first', 'race'] as const) {
    test('visita, profilo e terapia su due connessioni SQLite: ' + schedule, { timeout: 30_000 }, async t => {
        const id = randomUUID(), standaloneTherapy = randomUUID();
        assert.equal((await f.createPatient(id)).status, 201);
        assert.equal((await f.createTherapy({ id: standaloneTherapy, patientId: id, drugName: 'Sintetico', dosage: 'prima', startDate: '2026-02-01' })).status, 201);
        const { replaceAifaCatalog } = await import('../aifa-catalog-server.ts');
        const { AIFA_CATALOG_DEFAULT_SOURCE_URL } = await import('../aifa-catalog.ts');
        const catalog = f.whoCatalog(), term = catalog.findCode('CA22')!;
        const { manifest } = await replaceAifaCatalog(new File([readFileSync('scripts/fixtures/aifa-confezioni-synthetic.csv')], 'sintetico.csv'),
            { sourceUrl: AIFA_CATALOG_DEFAULT_SOURCE_URL, downloadedAt: '2026-02-01', version: 'sintetico' });
        const command = await f.prepare(id, [
            { kind: 'diagnosis', id: randomUUID(), code: term.code, description: term.title, canonicalUri: term.uri, datasetSnapshotId: 'sha256:' + catalog.status().manifest!.sha256 },
            { kind: 'therapy', id: randomUUID(), aic: '000000101', drugName: 'ACIDO SINTETICO', dosage: 'visita', catalogVersion: manifest!.version, catalogSha256: manifest!.sha256 },
        ]);
        const manual = await f.seal([{ description: 'Diagnosi aggiunta dal profilo' }]);
        const worker = new Worker(new URL('./visit-commit-worker.fixture.ts', import.meta.url), { workerData: { command, authority: {
            actorRef: f.actor.id, archiveGeneration: f.generation, ambulatoryId: f.ambulatoryId, expiresAt: Date.now() + 60_000 } } });
        t.after(async () => { if (worker.threadId !== -1) await worker.terminate(); });
        assert.deepEqual(await once(worker, 'message'), ['ready']);
        const initial = { version: 1, diagnoses: null, receipt: null, content: null, dosage: 'prima' };
        const before = await validator('patients');
        const checkups = await validator('checkups');
        const history = recordHistory<State>();
        const applyCommit = (input: VisitCommit) => (state: State, result: CommitResult): State | null => {
            if (state.receipt) return result.status === 200 && isDeepStrictEqual(result.value, state.receipt) ? state : null;
            if (state.version !== input.expectedVersion) return result.status === 409 && 'code' in result.value && result.value.code === 'VERSION_CONFLICT' ? state : null;
            const receipt = result.value;
            if (result.status !== 200 || !('entryId' in receipt) || receipt.entryId !== input.entryAttempt || !receipt.auditEventId || receipt.patientVersion !== state.version + 1
                || !isDeepStrictEqual(receipt.items, input.items.map(({ id, kind }) => ({ id, kind, sourceEntryId: input.entryAttempt })))) return null;
            return { ...state, version: receipt.patientVersion, diagnoses: input.profile.diagnoses!, content: input.entry.content, receipt };
        };
        const sqliteCommit = () => history.run('commit SQLite', async () => {
            const done = once(worker, 'exit');
            const reply = once(worker, 'message');
            worker.postMessage('commit');
            const [result] = await reply;
            assert.deepEqual(await done, [0]);
            return result as CommitResult;
        }, applyCommit(command));
        const gate = pausedJson(command);
        const pending = history.run('commit HTTP', async () => responseValue(await f.visit(id, command, gate.body)), applyCommit(command));
        const editProfile = () => history.run('modifica diagnosi', async () => responseValue(await f.patient(id, 'PUT', { version: 1, diagnoses: manual })), (s, r) => {
            if (s.version !== 1) return r.status === 409 && r.value.code === 'VERSION_CONFLICT' ? s : null;
            return r.status === 200 ? { ...s, version: 2, diagnoses: manual } : null;
        });
        const editTherapy = () => history.run('modifica terapia', async () => (await f.therapy(standaloneTherapy, 'PUT', { version: 1, dosage: 'seconda' })).status,
            (s, status) => status === 200 ? { ...s, dosage: 'seconda' } : null);
        const read = () => history.run('GET condizionale', async () => {
            const response = await f.list('patients', before.tag);
            const tag = response.headers.get('etag');
            if (response.status === 304) return { status: 304, tag, empty: (await response.text()) === '' };
            const row = (await response.json()).find((p: { id: string }) => p.id === id);
            return { status: response.status, tag, version: row?.version, diagnoses: row?.diagnoses };
        }, (s, r) => {
            if (s.version === 1) return r.status === 304 && r.empty && r.tag === before.tag ? s : null;
            return r.status === 200 && !!r.tag && r.tag !== before.tag && r.version === s.version && r.diagnoses === s.diagnoses ? s : null;
        });
        const snapshot = () => history.run('snapshot SQLite', async () => f.sqlite.transaction(() => ({
            patient: f.sqlite.prepare('SELECT version, diagnoses FROM patients WHERE id=?').get(id),
            notes: f.sqlite.prepare('SELECT id, content FROM entries WHERE patient_id=?').all(id),
            therapies: f.sqlite.prepare('SELECT id, dosage, source_entry_id AS source FROM therapies WHERE patient_id=? ORDER BY id').all(id),
            audits: f.sqlite.prepare("SELECT event_id FROM audit_events WHERE request_id=? AND event_type='visit.committed'").all(command.entryAttempt),
        }))(), (s, r) => {
            const expected: { id: string; dosage: string; source: string | null }[] = [{ id: standaloneTherapy, dosage: s.dosage, source: null }];
            if (s.receipt) expected.push({ id: command.items[1].id, dosage: 'visita', source: command.entryAttempt });
            return isDeepStrictEqual(r.patient, { version: s.version, diagnoses: s.diagnoses })
                && isDeepStrictEqual(r.notes, s.receipt ? [{ id: command.entryAttempt, content: s.content }] : [])
                && isDeepStrictEqual(r.therapies, expected.sort((a, b) => a.id.localeCompare(b.id)))
                && isDeepStrictEqual(r.audits, s.receipt ? [{ event_id: s.receipt.auditEventId }] : []) ? s : null;
        });
        await gate.reading;
        await read();
        await snapshot();
        if (schedule === 'sqlite-first') {
            assert.equal((await sqliteCommit()).status, 200);
            assert.deepEqual((await validator('checkups', checkups)).rows, checkups.rows);
            await read();
            gate.release();
            await Promise.all([pending, editProfile(), editTherapy(), snapshot()]);
        } else if (schedule === 'profile-first') {
            assert.equal((await editProfile()).status, 200);
            gate.release();
            await Promise.all([pending, sqliteCommit(), editTherapy(), read()]);
        } else {
            const peer = sqliteCommit();
            gate.release();
            await Promise.all([peer, pending, read(), snapshot(), editTherapy()]);
            await editProfile();
        }
        let reviewed = command;
        if (schedule === 'profile-first') {
            await snapshot();
            reviewed = await f.prepare(id, command.items, 2, command.entryAttempt);
            const diagnoses = await f.open(reviewed.profile.diagnoses!) as { description: string; sourceEntryId?: string }[];
            assert.deepEqual(diagnoses.map(d => [d.description, d.sourceEntryId]), [['Diagnosi aggiunta dal profilo', undefined], [term.title, command.entryAttempt]]);
            await history.run('salva dopo rilettura', async () => responseValue(await f.visit(id, reviewed)), applyCommit(reviewed));
        }
        await history.run('reinvio HTTP', async () => responseValue(await f.visit(id, reviewed)), applyCommit(reviewed));
        await read();
        await snapshot();
        const order = history.verify(initial);
        t.diagnostic(order.length + ' operazioni, ordine compatibile: ' + order.join(' → '));
    });
}

test('il verificatore rispetta intervalli sovrapposti, ordine reale e risultati osservati', async () => {
    const impossible = recordHistory<number>();
    await impossible.run('scrivi', async () => 1, () => 1);
    await impossible.run('lettura obsoleta', async () => 0, (s, result) => s === result ? s : null);
    assert.equal(impossible.witness(0), null);
    const possible = recordHistory<number>(), gate = Promise.withResolvers<number>();
    const pending = possible.run('lettura', () => gate.promise, (s, result) => s === result ? s : null);
    await possible.run('scrivi', async () => 1, () => 1);
    gate.resolve(0);
    await pending;
    assert.deepEqual(possible.verify(0), ['lettura', 'scrivi']);
});

for (const fence of ['revoca', 'blocco'] as const) {
    test('letture, depositi e visite attraverso la conferma di ' + fence, { timeout: 15_000 }, async t => {
        const { createAgentMandateStore } = await import('../agent-mandate-store.ts');
        const { createAgentPairingStore } = await import('../agent-pairing-store.ts');
        const { sealAgentItemNode } = await import('../../packages/agent-client/src/cassette-crypto.ts');
        const { syntheticLoopbackRequest } = await import('./loopback-ingress-test-fixture.ts');
        const context = await import('../../app/api/agent/v1/context/route.ts');
        const cassettes = await import('../../app/api/agent/v1/visits/route.ts');
        const mandates = await import('../../app/api/agent-mandates/route.ts');
        const pair = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
        const publicKey = Buffer.from(await crypto.subtle.exportKey('raw', pair.publicKey)).toString('base64');
        const mandate = createAgentMandateStore(f.sqlite).create({ id: randomUUID(), durationMs: 120_000, operations: ['visita.apri'],
            provider: 'local', allowsClinicalEgress: false, publicKey, wrappedPrivateKey: await f.seal('chiave sintetica') }, f.actor.id, f.generation);
        const pairings = createAgentPairingStore(f.sqlite), request = pairings.request('Agente sintetico', ['visita.apri']);
        pairings.approve(request.request.id, request.request.code, mandate.id, f.actor.id, f.generation);
        const credential = pairings.poll(request.request.id, request.claim).credential!;
        const bearer = { authorization: 'Bearer ' + credential.token, 'content-type': 'application/json' };
        const envelope = async () => {
            const visitId = randomUUID();
            return { visitId, operation: 'visita.apri', anchor: sealAgentItemNode(publicKey,
                { mandateRef: mandate.id, visitId, itemId: visitId, kind: 'anchor' }, new TextEncoder().encode('Sintetico')) };
        };
        const deposit = (json: Awaited<ReturnType<typeof envelope>>, body?: ReadableStream<Uint8Array>) => cassettes.POST(syntheticLoopbackRequest(
            'http://127.0.0.1/api/agent/v1/visits', { method: 'POST', headers: bearer, body: body ?? JSON.stringify(json), ...(body && { duplex: 'half' }) }));
        const id = randomUUID(), accepted = await envelope(), held = await envelope(), late = await envelope();
        assert.equal((await f.createPatient(id)).status, 201);
        assert.equal((await deposit(accepted)).status, 201);
        const command = await f.prepare(id);
        const representations = await Promise.all(lists.map(list => validator(list)));
        const visitBody = pausedJson(command), agentBody = pausedJson(held);
        const history = recordHistory<{ web: boolean; agent: boolean; visit: boolean }>();
        const initial = { web: true, agent: true, visit: false };
        const readAgent = () => history.run('GET contesto MCP', async () => {
            const r = await context.GET(syntheticLoopbackRequest('http://127.0.0.1/api/agent/v1/context',
                { headers: { ...bearer, 'If-None-Match': representations[0].tag } }));
            return responseValue(r);
        }, (s, r) => (s.agent ? r.status === 200 && r.value.mandateRef === mandate.id : r.status === 401 && r.value.code === 'AGENT_CHANNEL_DENIED') ? s : null);
        const readWeb = (i: number) => history.run('GET ' + lists[i], async () => {
            const r = await f.list(lists[i], representations[i].tag);
            return { status: r.status, tag: r.headers.get('etag'), body: await r.text() };
        }, (s, r) => {
            if (!s.web) return r.status === 401 && !r.tag ? s : null;
            if (!s.visit || lists[i] === 'checkups') return r.status === 304 && r.tag === representations[i].tag && r.body === '' ? s : null;
            if (r.status !== 200 || !r.tag || r.tag === representations[i].tag) return null;
            const rows = JSON.parse(r.body) as { id: string; version: number }[];
            if (lists[i] === 'patients' && rows.find(row => row.id === id)?.version !== 2) return null;
            if (lists[i] === 'entries' && !rows.some(row => row.id === command.entryAttempt)) return null;
            return s;
        });
        const writeAgent = (input: typeof held, body?: ReadableStream<Uint8Array>) => history.run('deposita MCP', async () =>
            responseValue(await deposit(input, body)), (s, r) => s.agent
                ? r.status === 201 && r.value.receipt.visitId === input.visitId ? s : null
                : r.status === 401 && r.value.code === 'AGENT_CHANNEL_DENIED' ? s : null);
        const writeWeb = (body?: ReadableStream<Uint8Array>) => history.run('salva visita', async () => responseValue(await f.visit(id, command, body)), (s, r) => {
            if (!s.web) return [401, 403].includes(r.status) ? s : null;
            return r.status === 200 && r.value.entryId === command.entryAttempt ? { ...s, visit: true } : null;
        });
        await readAgent();
        await readWeb(0);
        const pendingVisit = writeWeb(visitBody.body), pendingDeposit = writeAgent(held, agentBody.body);
        await Promise.all([visitBody.reading, agentBody.reading]);
        try {
            await history.run(fence, async () => responseValue(await (fence === 'blocco' ? f.lock()
                : f.web(mandates.DELETE, '/api/agent-mandates', { method: 'DELETE', json: { id: mandate.id } }))), (s, r) => {
                const confirmed = fence === 'blocco' ? r.value.state === 'server_invalidation_confirmed' : r.value.status === 'revoked';
                return r.status === 200 && confirmed ? { ...s, web: fence === 'revoca', agent: false } : null;
            });
            await Promise.all([readAgent(), ...lists.map((_, i) => readWeb(i)), writeAgent(late)]);
        } finally { agentBody.release(); visitBody.release(); }
        await Promise.all([pendingVisit, pendingDeposit]);
        const after = await writeWeb();
        assert.equal(after.status, fence === 'blocco' ? 401 : 200);
        await readWeb(1);
        t.diagnostic(history.verify(initial).length + ' operazioni, inclusi due corpi HTTP sospesi durante la conferma');
        assert.deepEqual(f.sqlite.prepare('SELECT id FROM agent_cassettes WHERE mandate_ref=?').all(mandate.id), [{ id: accepted.visitId }]);
        assert.equal(f.sqlite.prepare('SELECT count(*) FROM entries WHERE patient_id=?').pluck().get(id), fence === 'blocco' ? 0 : 1);
        if (fence === 'blocco') {
            const second = randomUUID();
            const protectedCalls = await Promise.all([f.trash(), f.list('therapies', representations[0].tag), f.createPatient(second),
                f.patient(id, 'PUT', { version: 1, diagnoses: await f.seal([]) }), f.patient(id, 'DELETE', { version: 1 }), f.restore(id),
                f.createEntry({ patientId: id, type: 'note', content: await f.seal('Sintetico') }),
                f.entry(command.entryAttempt, 'PUT', { version: 1, content: await f.seal('Sintetico') }),
                f.entry(command.entryAttempt, 'DELETE', { version: 1, deletionReason: await f.seal('Sintetico') }),
                f.createTherapy({ patientId: id, drugName: 'Sintetico', dosage: 'Sintetica', startDate: '2026-02-01' })]);
            assert.deepEqual(protectedCalls.map(r => [r.status, r.headers.get('etag')]), protectedCalls.map(() => [401, null]));
            assert.equal(f.sqlite.prepare('SELECT count(*) FROM patients WHERE id=?').pluck().get(second), 0);
            assert.deepEqual(f.sqlite.prepare('SELECT version,deleted_at FROM patients WHERE id=?').get(id), { version: 1, deleted_at: null });
            assert.equal(f.sqlite.prepare('SELECT count(*) FROM therapies WHERE patient_id=?').pluck().get(id), 0);
            f.unlock();
        }
    });
}
