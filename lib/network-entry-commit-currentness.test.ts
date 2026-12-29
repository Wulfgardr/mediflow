/* ADR0153: real paired admission and SQLite; only the HTTP cookie adapter is synthetic. */
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { eq } from 'drizzle-orm';
import { ambulatories, patients, patientsToAmbulatories, settings } from './schema';
import { installNetworkPatientCookieFixture, syntheticNetworkPatientAuthority } from './network-patient-authority-test-fixture';
import { NETWORK_PAIRING_STATE_KEY, serializeNetworkPairingState } from './network-pairing-model';
import { clearAllSessions, retireServerSessionForLogout } from './security/server-session';
import { currentArchiveGeneration } from './security/archive-session-generation';

const load = createRequire(import.meta.url);
const dataDir = mkdtempSync(join(tmpdir(), 'mediflow-diary-authority-synthetic-'));
process.env.MEDIFLOW_DATA_DIR = dataDir;
const cookieState = { cookies: new Map<string, string>() };
const cleanupCookies = installNetworkPatientCookieFixture(dataDir, cookieState);
const { dbServer, openDbServer } = load('./db-server.ts') as typeof import('./db-server'); openDbServer();
const collection = load('../app/api/v1/network/patients/[id]/entries/route.ts') as typeof import('../app/api/v1/network/patients/[id]/entries/route');
const detail = load('../app/api/v1/network/patients/[id]/entries/[entryId]/route.ts') as typeof import('../app/api/v1/network/patients/[id]/entries/[entryId]/route');
const { prepareNetworkPatientCommitGuard } = load('./network-patient-commit-authority.ts') as typeof import('./network-patient-commit-authority');
const PATIENT = 'synthetic-diary-patient';
const ENTRY = 'synthetic-diary-entry';

test.after(() => {
    clearAllSessions(); cleanupCookies(); dbServer.$client.close();
    rmSync(dataDir, { recursive: true, force: true });
});

function fixture() {
    clearAllSessions(); cookieState.cookies.clear();
    dbServer.$client.exec('DELETE FROM entries; DELETE FROM patients_to_ambulatories; DELETE FROM patients; DELETE FROM ambulatories; DELETE FROM users; DELETE FROM settings;');
    dbServer.insert(ambulatories).values({ id: 'synthetic-diary-scope', name: 'Synthetic diary scope', isDefault: true }).run();
    const authority = syntheticNetworkPatientAuthority(dbServer, 'synthetic-diary-scope');
    authority.pairedClient.grantedCapabilities.push('network.replica.write-clinical-diary');
    setClients([authority.pairedClient]);
    cookieState.cookies.set('mediflow_session', authority.session.id);
    cookieState.cookies.set('ambulatory_id', authority.scopeAmbulatoryId);
    dbServer.insert(patients).values({ id: PATIENT, firstName: 'Synthetic', lastName: 'Diary', taxCode: 'SYNTHETIC', version: 3 }).run();
    dbServer.insert(patientsToAmbulatories).values({ patientId: PATIENT, ambulatoryId: authority.scopeAmbulatoryId }).run();
    return authority;
}

function setClients(clients: ReturnType<typeof fixture>['pairedClient'][]) {
    const value = JSON.stringify({ ...JSON.parse(serializeNetworkPairingState({ clients, intents: [] })), archiveGeneration: currentArchiveGeneration() });
    dbServer.update(settings).set({ value }).where(eq(settings.key, NETWORK_PAIRING_STATE_KEY)).run();
}

function snapshot() {
    return ['entries', 'patients', 'patients_to_ambulatories', 'audit_events']
        .map(table => dbServer.$client.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all());
}

const createBody = { id: ENTRY, type: 'note', title: 'ENC:c3ludGhldGlj:dGl0bGU=',
    content: 'ENC:c3ludGhldGlj:Y29udGVudA==', date: '2026-10-19T10:00:00.000Z', setting: 'ambulatory' };

function invoke(operation: 'create' | 'update' | 'replay', request: Request) {
    return operation === 'update'
        ? detail.PUT(request, { params: Promise.resolve({ id: PATIENT, entryId: ENTRY }) })
        : collection.POST(request, { params: Promise.resolve({ id: PATIENT }) });
}

async function waitFor(predicate: () => boolean) {
    for (let index = 0; index < 1000; index++) {
        if (predicate()) return;
        await new Promise<void>(resolve => setImmediate(resolve));
    }
    throw new Error('Synthetic diary body reader was not reached');
}

for (const operation of ['create', 'update', 'replay'] as const) {
    test(`${operation}: revocation while the body is pending denies before the writer or idempotent reply`, async () => {
        const authority = fixture();
        const url = `http://127.0.0.1/api/v1/network/patients/${PATIENT}/entries`;
        if (operation !== 'create') {
            const first = await invoke('create', new Request(url, { method: 'POST', headers: authority.request.headers, body: JSON.stringify(createBody) }));
            assert.equal(first.status, 201);
        }
        const before = snapshot();
        let controller!: ReadableStreamDefaultController<Uint8Array>;
        const stream = new ReadableStream<Uint8Array>({ start(value) { controller = value; } });
        const request = new Request(url, { method: operation === 'update' ? 'PUT' : 'POST',
            headers: authority.request.headers, body: stream, duplex: 'half' } as RequestInit);
        let reading = false;
        const getReader = request.body!.getReader.bind(request.body);
        Object.defineProperty(request.body, 'getReader', { value: () => { reading = true; return getReader(); } });
        const pending = invoke(operation, request);
        await waitFor(() => reading);
        if (operation === 'create') retireServerSessionForLogout(authority.session.id);
        else if (operation === 'update') setClients([]);
        else setClients([{ ...authority.pairedClient, grantedCapabilities: [] }]);
        const body = operation === 'update' ? { version: 1, content: 'ENC:c3ludGhldGlj:bmV3Y29udGVudA==' } : createBody;
        controller.enqueue(new TextEncoder().encode(JSON.stringify(body))); controller.close();
        const response = await pending;
        assert.equal(response.status, operation === 'replay' ? 403 : 401);
        assert.deepEqual(snapshot(), before);
    });
}

test('a host-owned capability set is nonempty, closed to mutation and requires every member', async () => {
    const authority = fixture();
    const write = 'network.replica.write-clinical-diary';
    const catalog = 'network.catalogs.readonly';
    for (const invalid of [[], [''], [' '], [write, write]]) {
        await assert.rejects(prepareNetworkPatientCommitGuard(authority, invalid), TypeError);
    }
    const required = [write, catalog];
    const guard = await prepareNetworkPatientCommitGuard(authority, required);
    required.pop();
    assert.equal(dbServer.transaction(tx => guard(tx))?.status, 403);
    authority.pairedClient.grantedCapabilities.push(catalog); setClients([authority.pairedClient]);
    assert.equal(dbServer.transaction(tx => guard(tx)), null);
});

function reviewedDiary() {
    const authority = fixture();
    const read = 'network.replica.readonly-clinical-diary';
    if (!authority.pairedClient.grantedCapabilities.includes(read)) authority.pairedClient.grantedCapabilities.push(read);
    setClients([authority.pairedClient]);
    const url = 'http://127.0.0.1/api/v1/network/patients/' + PATIENT + '/entries';
    const page = async (filters = '') => {
        const response = await collection.GET(new Request(url + filters, { headers: authority.request.headers }), { params: Promise.resolve({ id: PATIENT }) });
        assert.equal(response.status, 200);
        const state = response.headers.get('X-MediFlow-Diary-State')!;
        assert.match(state ?? '', /^[a-f0-9]{64}$/u);
        return { rows: await response.json(), state, total: response.headers.get('X-MediFlow-Diary-Total') };
    };
    const post = (fields: object) => invoke('create', new Request(url, {
        method: 'POST', headers: authority.request.headers, body: JSON.stringify({ ...createBody, ...fields }),
    }));
    return { authority, page, post, read };
}

test('the diary precondition is checked after admission and exact replay but before a second note or audit', async () => {
    const { page, post, authority, read } = reviewedDiary();
    const empty = await page();
    assert.equal(empty.total, '0');
    const first = { id: 'synthetic-first-mobile-note', expectedDiaryState: empty.state };
    assert.equal((await post(first)).status, 201);
    const committed = snapshot();
    assert.equal((await post(first)).status, 200);
    assert.equal((await post({ ...first, content: 'ENC:c3ludGhldGlj:b3RoZXI=' })).status, 409);
    const other = { ...first, id: 'synthetic-next-note' };
    const refusal = await post(other);
    assert.equal(refusal.status, 412);
    assert.equal((await refusal.json()).code, 'DIARY_CHANGED');
    assert.deepEqual(snapshot(), committed);
    const next = await page('?type=scale&limit=1');
    assert.deepEqual(next.rows, []);
    assert.equal(next.total, '1');
    assert.notEqual(next.state, empty.state);
    assert.equal(next.state, (await page()).state);
    assert.equal((await post({ ...other, expectedDiaryState: next.state })).status, 201);
    const two = await page('?limit=1');
    assert.equal(two.rows.length, 1);
    assert.equal(two.total, '2');
    authority.pairedClient.grantedCapabilities = authority.pairedClient.grantedCapabilities.filter(item => item !== read);
    setClients([authority.pairedClient]);
    const before = snapshot();
    assert.equal((await post(first)).status, 403);
    assert.equal((await post({ expectedDiaryState: two.state })).status, 403);
    assert.deepEqual(snapshot(), before);
});

test('a change or removal outside the displayed diary page invalidates the review', async () => {
    const { page, post } = reviewedDiary();
    assert.equal((await post({ id: 'synthetic-previous-note' })).status, 201);
    const previous = await page('?type=visit');
    dbServer.$client.prepare('UPDATE entries SET version = version + 1 WHERE id=?').run('synthetic-previous-note');
    const changed = await page();
    assert.equal((await post({ expectedDiaryState: previous.state })).status, 412);
    dbServer.$client.prepare('UPDATE entries SET deleted_at = 123, version = version + 1 WHERE id=?').run('synthetic-previous-note');
    assert.equal((await post({ expectedDiaryState: changed.state })).status, 412);
    assert.equal((await page()).total, '0');
});

test('the diary version hides an out-of-scope person, including changes to their unseen rows', async () => {
    const { page, post } = reviewedDiary();
    const empty = await page();
    assert.equal((await post({ expectedDiaryState: empty.state })).status, 201);
    assert.notEqual((await page()).state, empty.state);
    dbServer.delete(patientsToAmbulatories).where(eq(patientsToAmbulatories.patientId, PATIENT)).run();
    assert.deepEqual(await page(), empty);
    dbServer.$client.prepare('UPDATE entries SET version = version + 1 WHERE id=?').run(ENTRY);
    assert.deepEqual(await page(), empty);
    const before = snapshot();
    assert.equal((await post({ expectedDiaryState: empty.state })).status, 404);
    assert.deepEqual(snapshot(), before);
});

test('the diary version belongs to one person and does not depend on the row order', async () => {
    const { authority, page, post } = reviewedDiary();
    const other = 'synthetic-other-diary-patient';
    const empty = await page();
    dbServer.insert(patients).values({ id: other, firstName: 'Synthetic', lastName: 'Other', taxCode: 'SYNTHETIC-OTHER', version: 1 }).run();
    dbServer.insert(patientsToAmbulatories).values({ patientId: other, ambulatoryId: authority.scopeAmbulatoryId }).run();
    const before = snapshot();
    const refused = await collection.POST(new Request('http://127.0.0.1/api/v1/network/patients/' + other + '/entries', {
        method: 'POST', headers: authority.request.headers, body: JSON.stringify({ ...createBody, expectedDiaryState: empty.state }),
    }), { params: Promise.resolve({ id: other }) });
    assert.equal(refused.status, 412);
    assert.deepEqual(snapshot(), before);
    for (const id of ['synthetic-b', 'synthetic-a']) assert.equal((await post({ id })).status, 201);
    const { state } = await page();
    dbServer.$client.exec("UPDATE entries SET rowid = rowid + 100 WHERE id = 'synthetic-b'");
    assert.equal((await page()).state, state);
});

test('a conditional diary create requires both a valid state and an explicit entry id', async () => {
    const { post } = reviewedDiary();
    const before = snapshot();
    for (const expectedDiaryState of ['', false, null, 'a'.repeat(63), 'A'.repeat(64), 1]) {
        assert.equal((await post({ expectedDiaryState })).status, 400);
    }
    assert.equal((await post({ id: undefined, expectedDiaryState: 'a'.repeat(64) })).status, 400);
    assert.deepEqual(snapshot(), before);
});

test('a repeated mobile diary create returns the committed version without a second write', async () => {
    const authority = fixture();
    const note = { ...createBody, id: 'synthetic-mobile-retry-entry' };
    const createdEvents = dbServer.$client.prepare("SELECT count(*) FROM audit_events WHERE event_type = 'entry.created' AND subject_ref = ?").pluck();
    assert.equal(createdEvents.get(note.id), 0);
    const url = `http://127.0.0.1/api/v1/network/patients/${PATIENT}/entries`;
    const submit = (body: typeof createBody) => invoke('create', new Request(url, {
        method: 'POST', headers: authority.request.headers, body: JSON.stringify(body),
    }));
    const first = await submit(note);
    assert.equal(first.status, 201);
    assert.deepEqual(await first.json(), { id: note.id, version: 1 });
    const committed = snapshot();
    assert.deepEqual(dbServer.$client.prepare('SELECT id, version FROM entries').all(), [{ id: note.id, version: 1 }]);
    assert.equal(createdEvents.get(note.id), 1);
    const retry = await submit(note);
    assert.equal(retry.status, 200);
    assert.deepEqual(await retry.json(), { id: note.id, version: 1, idempotent: true });
    assert.deepEqual(snapshot(), committed);
    const conflict = await submit({ ...note, content: 'ENC:c3ludGhldGlj:b3RoZXI=' });
    assert.equal(conflict.status, 409);
    assert.deepEqual(snapshot(), committed);
});
