import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import test from 'node:test';
import { NextRequest } from 'next/server.js';
import { openClinicalHistoryFixture, pausedJson } from './clinical-history.fixture.ts';
import { createEntryLocalDraft, type EntryLocalDraft } from './entry-local-draft';
import type { VisitCommit } from './visit-commit-contract';

const f = await openClinicalHistoryFixture();
test.beforeEach(f.unlock);
test.after(f.close);
const models = await import('../app/api/ai/models/route.ts');

async function patient() {
    const id = randomUUID();
    assert.equal((await f.createPatient(id)).status, 201);
    return id;
}

function persisted(command: VisitCommit) {
    const id = command.patientId;
    return f.sqlite.transaction(() => ({
        patient: f.sqlite.prepare('SELECT version, diagnoses FROM patients WHERE id=?').get(id),
        notes: f.sqlite.prepare<[string], { id: string; content: string }>('SELECT id, content FROM entries WHERE patient_id=?').all(id),
        therapies: f.sqlite.prepare('SELECT id, source_entry_id FROM therapies WHERE patient_id=?').all(id),
        receipts: f.sqlite.prepare("SELECT subject_ref, event_id FROM audit_events WHERE event_type='visit.committed' AND request_id=?").all(command.entryAttempt),
    }))();
}

async function saveNote(command: VisitCommit) {
    const response = await f.visit(command.patientId, command);
    assert.equal(response.status, 200);
    const receipt = await response.json();
    assert.equal(receipt.entryId, command.entryAttempt);
    const view = persisted(command);
    assert.deepEqual(view.notes, [{ id: command.entryAttempt, content: command.entry.content }]);
    assert.deepEqual(view.receipts, [{ subject_ref: command.entryAttempt, event_id: receipt.auditEventId }]);
    assert.deepEqual(view.therapies, []);
    assert.deepEqual(view.patient, { version: 2, diagnoses: null });
    assert.equal(await f.open(view.notes[0].content), 'Testo sintetico della visita');
    return receipt;
}

test('la visita manuale termina mentre Ollama attende la scadenza del proprio inventario', { timeout: 20_000 }, async t => {
    const received = Promise.withResolvers<string | undefined>();
    const server = createServer(request => received.resolve(request.url));
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    t.after(async () => { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); });
    const target = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
    const command = await f.prepare(await patient());
    let settled = false;
    const start = performance.now();
    const waiting = f.web(request => models.GET(new NextRequest(request)), '/api/ai/models', { headers: { 'x-target-url': target } })
        .then(response => { settled = true; return response; });
    assert.equal(await received.promise, '/api/tags');
    await saveNote(command);
    assert.equal(settled, false);
    const savedMs = Math.round(performance.now() - start);
    const failure = await waiting;
    assert.equal(failure.status, 503);
    assert.deepEqual(await failure.json(), { code: 'provider_unready', error: 'Elenco dei modelli Ollama non disponibile.' });
    const timeoutMs = Math.round(performance.now() - start);
    assert.ok(timeoutMs < 15_000);
    t.diagnostic('Nota riletta dopo ' + savedMs + ' ms, risposta di Ollama dopo ' + timeoutMs + ' ms');
});

test('la risposta di errore di Ollama si distingue da un inventario valido e vuoto', async t => {
    const target = 'http://127.0.0.1:49161';
    const inventory = () => f.web(request => models.GET(new NextRequest(request)), '/api/ai/models', { headers: { 'x-target-url': target } });
    let upstream = Response.json({ error: 'synthetic' });
    t.mock.method(globalThis, 'fetch', (url: string) => { assert.equal(url, target + '/api/tags'); return upstream; });
    const invalid = await inventory();
    assert.equal(invalid.status, 503);
    assert.deepEqual(await invalid.json(), { code: 'provider_unready', error: 'Elenco dei modelli Ollama non disponibile.' });
    upstream = Response.json({ message: 'synthetic' }, { status: 429 });
    const quota = await inventory();
    assert.equal(quota.status, 429);
    assert.deepEqual(await quota.json(), { code: 'provider_unready', error: 'Elenco dei modelli Ollama non disponibile.' });
    upstream = Response.json({ models: [] });
    const empty = await inventory();
    assert.equal(empty.status, 200);
    assert.deepEqual(await empty.json(), { models: [] });
});

test('la voce spenta e la chat senza mandato lasciano disponibile la registrazione manuale', async t => {
    const { LocalVoiceRecorder } = await import('./local-voice/recorder.ts');
    const voice = await import('../app/api/local-voice/route.ts');
    const desktop = await import('../app/api/agent/v1/desktop-chat/route.ts');
    const { syntheticLoopbackRequest } = await import('./security/loopback-ingress-test-fixture.ts');
    const { createAgentMandateStore } = await import('./agent-mandate-store.ts');
    const { createAgentPairingStore } = await import('./agent-pairing-store.ts');
    const revoke = await import('../app/api/agent-mandates/route.ts');
    const url = process.env.MEDIFLOW_LOCAL_VOICE_URL;
    delete process.env.MEDIFLOW_LOCAL_VOICE_URL;
    t.after(() => { if (url !== undefined) process.env.MEDIFLOW_LOCAL_VOICE_URL = url; });
    const id = await patient(), command = await f.prepare(id), before = persisted(command);
    const recorder = new LocalVoiceRecorder('paziente:' + id);
    t.after(() => recorder.dispose());
    t.mock.method(globalThis, 'fetch', (path: string, init: RequestInit) => {
        assert.match(path, /^\/api\/local-voice\?/u);
        return f.web(voice.GET, path, { headers: Object.fromEntries(new Headers(init.headers)) });
    });
    await recorder.refresh();
    assert.equal(recorder.getSnapshot().phase, 'unavailable');
    assert.equal(recorder.getSnapshot().notice, process.platform === 'darwin' ? 'off' : 'unsupported');
    const start = (token?: string) => desktop.POST(syntheticLoopbackRequest('http://127.0.0.1/api/agent/v1/desktop-chat', {
        method: 'POST', headers: { 'content-type': 'application/json', ...(token && { authorization: 'Bearer ' + token }) },
        body: JSON.stringify({ host: { host: 'chatgpt_codex_local', provider: 'openai' }, channel: 'a'.repeat(32), command: { tool: 'start', args: { operation: 'history' } } }),
    }));
    const assertUnavailable = async (response: Response) => {
        assert.equal(response.status, 403);
        assert.deepEqual(await response.json(), { code: 'desktop_chat_unavailable' });
    };
    await assertUnavailable(await start());
    const store = createAgentMandateStore(f.sqlite);
    const mandate = store.create({ id: randomUUID(), durationMs: 120_000, operations: ['chat.codex'], provider: 'openai', allowsClinicalEgress: true,
        publicKey: 'B' + 'A'.repeat(86) + '=', wrappedPrivateKey: await f.seal('Sintetico') }, f.actor.id, f.generation);
    const pairings = createAgentPairingStore(f.sqlite), request = pairings.request('Chat sintetica', ['chat.codex']);
    pairings.approve(request.request.id, request.request.code, mandate.id, f.actor.id, f.generation);
    const token = pairings.poll(request.request.id, request.claim).credential!.token;
    const granted = await start(token);
    assert.equal(granted.status, 200);
    const reader = granted.body!.getReader();
    try {
        const receipt = JSON.parse(new TextDecoder().decode((await reader.read()).value));
        assert.equal(receipt.status, 'awaiting_web_consent');
        assert.equal((await f.web(revoke.DELETE, '/api/agent-mandates', { method: 'DELETE', json: { id: mandate.id } })).status, 200);
        await assertUnavailable(await start(token));
    } finally { await reader.cancel(); }
    assert.deepEqual(persisted(command), before);
    await saveNote(command);
});

for (const kind of ['diagnosis', 'therapy'] as const) {
    test('la selezione si registra al ritorno del catalogo per ' + kind, async t => {
        const id = await patient();
        const itemId = randomUUID();
        const catalog = f.whoCatalog();
        const term = catalog.findCode('CA22')!;
        const drugFile = readFileSync('scripts/fixtures/aifa-confezioni-synthetic.csv');
        const previous = process.env.MEDIFLOW_ICD_EMBEDDED_DISABLED;
        if (kind === 'diagnosis') process.env.MEDIFLOW_ICD_EMBEDDED_DISABLED = '1';
        t.after(() => { if (previous === undefined) delete process.env.MEDIFLOW_ICD_EMBEDDED_DISABLED; else process.env.MEDIFLOW_ICD_EMBEDDED_DISABLED = previous; });
        const command = await f.prepare(id, [kind === 'diagnosis'
            ? { kind, id: itemId, code: term.code, description: term.title, canonicalUri: term.uri, datasetSnapshotId: 'sha256:' + catalog.status().manifest!.sha256 }
            : { kind, id: itemId, aic: '000000101', drugName: 'ACIDO SINTETICO', dosage: 'Sintetica', catalogVersion: 'sintetica', catalogSha256: createHash('sha256').update(drugFile).digest('hex') }]);
        const before = persisted(command);
        const response = await f.visit(id, command);
        assert.equal(response.status, 422);
        const error = await response.json();
        assert.equal(error.code, kind === 'diagnosis' ? 'VISIT_DIAGNOSIS_CATALOG_UNAVAILABLE' : 'VISIT_DRUG_CATALOG_UNAVAILABLE');
        assert.match(error.error, /Catalogo (?:ICD-11|dei farmaci) non disponibile/u);
        assert.deepEqual(persisted(command), before);
        await saveNote(await f.prepare(await patient()));
        if (kind === 'diagnosis') {
            delete process.env.MEDIFLOW_ICD_EMBEDDED_DISABLED;
        } else {
            const { replaceAifaCatalog } = await import('./aifa-catalog-server.ts');
            const { AIFA_CATALOG_DEFAULT_SOURCE_URL } = await import('./aifa-catalog.ts');
            await replaceAifaCatalog(new File([drugFile], 'sintetico.csv'), { sourceUrl: AIFA_CATALOG_DEFAULT_SOURCE_URL, downloadedAt: '2026-02-01', version: 'sintetica' });
            const miss = await f.visit(id, { ...command, items: [{ ...command.items[0], aic: '000000999' }] });
            assert.equal(miss.status, 422);
            assert.equal((await miss.json()).code, 'VISIT_DRUG_UNKNOWN');
            assert.deepEqual(persisted(command), before);
        }
        const recovered = await f.visit(id, command);
        assert.equal(recovered.status, 200);
        const receipt = await recovered.json();
        assert.deepEqual(receipt.items, [{ id: itemId, kind, sourceEntryId: command.entryAttempt }]);
        assert.deepEqual(await (await f.visit(id, command)).json(), receipt);
        const view = persisted(command);
        assert.deepEqual(view.notes, [{ id: command.entryAttempt, content: command.entry.content }]);
        assert.deepEqual(view.therapies, kind === 'therapy' ? [{ id: itemId, source_entry_id: command.entryAttempt }] : []);
        assert.deepEqual(view.patient, { version: 2, diagnoses: command.profile.diagnoses ?? null });
        assert.deepEqual(view.receipts, [{ subject_ref: command.entryAttempt, event_id: receipt.auditEventId }]);
    });
}

test('la bozza cifrata si recupera dopo il 401 durante la richiesta e dopo una scrittura SQLite rifiutata', async () => {
    const id = await patient(), command = await f.prepare(id), before = persisted(command);
    const values = new Map<string, string>();
    const storage = { getItem: (key: string) => values.get(key) ?? null, setItem: (key: string, value: string) => values.set(key, value), removeItem: (key: string) => values.delete(key) };
    const locks = { request: async (_key: string, fn: () => Promise<unknown>) => fn() } as LockManager;
    const owner = () => createEntryLocalDraft({ archive: f.generation, user: f.actor.id, patient: id }, storage, { sealLocalDraft: f.seal, openLocalDraft: f.open }, locks);
    const edit: EntryLocalDraft = { editState: 'dirty', dateSource: 'user', type: 'visit', setting: 'ambulatory', content: 'Testo sintetico della visita',
        dictatedDraft: 'Sintetico da rivedere', entryDate: command.entry.date, sheetStep: 'review', entryAttempt: command.entryAttempt };
    const local = owner();
    await local.save(edit);
    const stored = [...values.values()];
    assert.equal(stored.length, 1);
    assert.doesNotMatch(stored[0], /Testo sintetico|da rivedere/u);
    const gate = pausedJson(command);
    const pending = f.visit(id, command, gate.body);
    await gate.reading;
    try {
        const lock = await f.lock();
        assert.equal((await lock.json()).state, 'server_invalidation_confirmed');
    } finally { gate.release(); }
    const expired = await pending;
    assert.equal(expired.status, 401);
    assert.match((await expired.json()).error, /Sblocca MediFlow/u);
    assert.deepEqual(persisted(command), before);
    local.dispose();
    f.unlock();
    assert.deepEqual(await owner().read(), edit);
    f.sqlite.exec("CREATE TEMP TRIGGER fail_visit_audit BEFORE INSERT ON audit_events WHEN NEW.event_type='visit.committed' BEGIN SELECT RAISE(ABORT,'synthetic write failure'); END");
    try {
        const failure = await f.visit(id, command);
        assert.equal(failure.status, 500);
        assert.match((await failure.json()).error, /Errore interno/u);
        assert.deepEqual(persisted(command), before);
        assert.deepEqual([...values.values()], stored);
    } finally { f.sqlite.exec('DROP TRIGGER fail_visit_audit'); }
    const recovered = owner();
    assert.deepEqual(await recovered.read(), edit);
    const receipt = await saveNote(command);
    assert.deepEqual(await saveNote(command), receipt);
    await recovered.discard();
    assert.equal(await owner().read(), null);
});

test('il client del diario conserva il testo da inviare e rilegge una sola nota dopo un 401', async t => {
    const { db } = await import('./db.ts');
    const entries = await import('../app/api/entries/route.ts');
    const id = await patient(), entryId = randomUUID(), date = new Date();
    const note = { id: entryId, patientId: id, date, createdAt: date, updatedAt: date, type: 'note' as const,
        title: 'Nota sintetica', content: 'Testo prima del blocco' };
    const dispatched = Promise.withResolvers<void>(), delivery = Promise.withResolvers<void>();
    const outcomes: number[] = [];
    t.mock.method(globalThis, 'fetch', async (path: string, init: RequestInit) => {
        if (init.method !== 'POST') return f.web(entries.GET, path);
        assert.equal(path, '/api/entries');
        const json = JSON.parse(String(init.body));
        assert.match(json.content, /^ENC:/u);
        dispatched.resolve();
        await delivery.promise;
        const response = await f.web(entries.POST, path, { method: 'POST', json });
        outcomes.push(response.status);
        return response;
    });
    db.setKey(f.master);
    t.after(() => db.setKey(null));
    const failed = assert.rejects(db.entries.add(note));
    await dispatched.promise;
    try {
        assert.equal((await (await f.lock()).json()).state, 'server_invalidation_confirmed');
    } finally { delivery.resolve(); }
    await failed;
    assert.deepEqual(outcomes, [401]);
    assert.deepEqual(f.sqlite.prepare('SELECT id FROM entries WHERE patient_id=?').all(id), []);
    f.unlock();
    assert.equal(await db.entries.add(note), entryId);
    assert.deepEqual(outcomes, [401, 201]);
    const rows = await db.entries.query({ patientId: id }).toArray({ rejectAuthUnavailable: true });
    assert.deepEqual(rows.map(row => [row.id, row.content]), [[entryId, note.content]]);
    assert.equal(f.sqlite.prepare("SELECT count(*) FROM audit_events WHERE event_type='entry.created' AND subject_ref=?").pluck().get(entryId), 1);
});

test('la scadenza dopo l’inserimento della nota annulla tutta la transazione', async t => {
    const { commitVisit, VisitCommitDenied } = await import('./visit-commit.ts');
    const command = await f.prepare(await patient()), before = persisted(command);
    let now = Date.now();
    const host = { actorRef: f.actor.id, archiveGeneration: f.generation, ambulatoryId: f.ambulatoryId, expiresAt: now + 60_000 };
    const clock = t.mock.method(Date, 'now', () => now);
    f.sqlite.function('expire_visit', () => { now = host.expiresAt; return 0; });
    f.sqlite.exec('CREATE TEMP TRIGGER expire_visit_session AFTER INSERT ON entries BEGIN SELECT expire_visit(); END');
    try {
        assert.throws(() => commitVisit(command, command.patientId, host), (error: unknown) =>
            error instanceof VisitCommitDenied && error.status === 401 && error.value.code === 'UNAUTHENTICATED');
        assert.equal(now, host.expiresAt);
        assert.deepEqual(persisted(command), before);
    } finally { f.sqlite.exec('DROP TRIGGER expire_visit_session'); clock.mock.restore(); }
    await saveNote(command);
});
