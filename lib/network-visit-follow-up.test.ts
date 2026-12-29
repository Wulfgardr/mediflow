import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import Database from 'better-sqlite3';
import { eq } from 'drizzle-orm';
import { checkups, entries, patients, patientsToAmbulatories, settings } from './schema';
import { installNetworkPatientCookieFixture, syntheticNetworkPatientAuthority } from './network-patient-authority-test-fixture';
import { NETWORK_PAIRING_STATE_KEY, serializeNetworkPairingState } from './network-pairing-model';
import { clearAllSessions } from './security/server-session';
import { currentArchiveGeneration } from './security/archive-session-generation';
import { decryptRecoveryBackup } from './recovery-backup';
import { openRecoveryWrapping } from './security/unlock-credential';
import { CURRENT_SQLITE_SCHEMA_VERSION } from './sqlite-schema-open';
import { syntheticWebClientRequest } from './security/loopback-ingress-test-fixture';
import { storedReadProofs } from './test-fixtures/read-proofs';

const PATIENT = 'v090-patient', AMBULATORY = 'v090-amb';
const DIARY = 'network.replica.write-clinical-diary', CHECKUPS = 'network.replica.write-checkups';
const fixture = JSON.parse(readFileSync('lib/fixtures/archive-v090/fixture.json', 'utf8'));
const { masterKey } = await openRecoveryWrapping(fixture.kit.wrappedMasterKey, fixture.kit.salt, fixture.recoveryKey);
const originalArchive = await decryptRecoveryBackup(readFileSync('lib/fixtures/archive-v090/backup-v090.mediflow-recovery'), masterKey);

const dataDir = mkdtempSync(join(tmpdir(), 'mediflow-visit-follow-up-synthetic-'));
process.env.MEDIFLOW_DATA_DIR = dataDir;
process.env.MEDIFLOW_E2E_DISABLE_LEGACY_COPY = '1';
const file = join(dataDir, 'medical.db');
writeFileSync(file, originalArchive, { mode: 0o600 });
const original = new Database(file, { readonly: true });
const originalSchema = original.pragma('user_version', { simple: true });
type Row = Record<string, unknown>;
const originalRows = { entry: original.prepare<[], Row>('SELECT * FROM entries').get()!, checkup: original.prepare<[], Row>('SELECT * FROM checkups').get()! };
original.close();

const cookieState = { cookies: new Map<string, string>(), headers: new Headers() };
const cleanupCookies = installNetworkPatientCookieFixture(dataDir, cookieState);
const { dbServer, openDbServer } = await import('./db-server.ts');
openDbServer();
const entryRoute = await import('../app/api/v1/network/patients/[id]/entries/route.ts');
const entryDetail = await import('../app/api/v1/network/patients/[id]/entries/[entryId]/route.ts');
const checkupRoute = await import('../app/api/v1/network/patients/[id]/checkups/route.ts');
const checkupDetail = await import('../app/api/v1/network/patients/[id]/checkups/[checkupId]/route.ts');

test.after(() => {
    clearAllSessions(); cleanupCookies(); dbServer.$client.close();
    rmSync(dataDir, { recursive: true, force: true });
});

function pair(capabilities = [DIARY, CHECKUPS]) {
    clearAllSessions(); cookieState.cookies.clear();
    const authority = syntheticNetworkPatientAuthority(dbServer, AMBULATORY, { capabilities });
    cookieState.cookies.set('mediflow_session', authority.session.id);
    cookieState.cookies.set('ambulatory_id', AMBULATORY);
    return authority;
}

let serial = 0;
function vaccination() {
    const id = `synthetic-visit-${++serial}`;
    return { id, type: 'visit', title: 'ENC:c3ludGhldGlj:dGl0bGU=', content: 'ENC:c3ludGhldGlj:Y29udGVudA==',
        date: '2026-12-22T10:00:00.250Z', setting: 'home',
        followUp: { id: `${id}-recall`, date: '2027-02-28T08:00:00.750Z', title: 'Richiamo vaccino: herpes zoster', notes: 'ENC:c3ludGhldGlj:bm90ZQ==' } };
}
type Route = { POST(request: Request, context: { params: Promise<{ id: string }> }): Promise<Response> };
type Authority = ReturnType<typeof pair>;
async function post(route: Route, authority: Authority, body: unknown, patientId = PATIENT) {
    const response = await route.POST(new Request('http://127.0.0.1/api/v1/network', { method: 'POST',
        headers: authority.request.headers, body: JSON.stringify(body) }), { params: Promise.resolve({ id: patientId }) });
    return { status: response.status, body: await response.json() };
}
const register = (authority: Authority, body: unknown, patientId?: string) => post(entryRoute, authority, body, patientId);
const createCheckup = (authority: Authority, body: unknown, patientId?: string) => post(checkupRoute, authority, body, patientId);
async function change(authority: Authority, kind: 'entries' | 'checkups', id: string, body: unknown, expectedStatus = 200) {
    const headers = new Headers(authority.request.headers);
    headers.set('x-mediflow-read-proofs', storedReadProofs(dbServer.$client, 'entries', 'checkups'));
    const request = new Request('http://127.0.0.1/api/v1/network', { method: 'PUT', headers, body: JSON.stringify(body) });
    const response = kind === 'entries'
        ? await entryDetail.PUT(request, { params: Promise.resolve({ id: PATIENT, entryId: id }) })
        : await checkupDetail.PUT(request, { params: Promise.resolve({ id: PATIENT, checkupId: id }) });
    assert.equal(response.status, expectedStatus);
}
const snapshot = () => ['entries', 'checkups', 'patients', 'audit_events']
    .map(table => dbServer.$client.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all());
const created = (body: ReturnType<typeof vaccination>) => ({ status: 201,
    body: { id: body.id, version: 1, followUp: { id: body.followUp.id, version: 1 } } });
const repeated = (body: ReturnType<typeof vaccination>) => ({ status: 200,
    body: { id: body.id, version: 1, idempotent: true, followUp: { id: body.followUp.id, version: 1, idempotent: true } } });

test('a vaccination and its recall are written once and a repeated request reads the same outcome', async () => {
    const authority = pair(), body = vaccination();
    assert.deepEqual(await register(authority, body), created(body));
    const visit = dbServer.select().from(entries).where(eq(entries.id, body.id)).get();
    assert.equal(visit?.setting, 'home');
    const recall = dbServer.select().from(checkups).where(eq(checkups.id, body.followUp.id)).get();
    assert.deepEqual([recall?.patientId, recall?.title, recall?.date.toISOString(), recall?.notes, recall?.status, recall?.source],
        [PATIENT, body.followUp.title, '2027-02-28T08:00:00.000Z', body.followUp.notes, 'pending', 'manual']);
    const committed = snapshot();
    assert.deepEqual(await register(authority, body), repeated(body));
    assert.deepEqual(await register(pair(), body), repeated(body));
    assert.deepEqual(snapshot(), committed);
});

test('the same diary version covers an atomic visit and follow-up and cannot authorize a later visit', async () => {
    const authority = pair([DIARY, CHECKUPS, 'network.replica.readonly-clinical-diary']);
    const response = await entryRoute.GET(new Request('http://127.0.0.1/api/v1/network', { headers: authority.request.headers }),
        { params: Promise.resolve({ id: PATIENT }) });
    assert.equal(response.status, 200);
    const expectedDiaryState = response.headers.get('X-MediFlow-Diary-State');
    assert.match(expectedDiaryState ?? '', /^[a-f0-9]{64}$/u);
    const body = { ...vaccination(), expectedDiaryState };
    assert.deepEqual(await register(authority, body), created(body));
    const committed = snapshot();
    assert.deepEqual(await register(authority, body), repeated(body));
    const changed = await register(authority, { ...vaccination(), expectedDiaryState });
    assert.deepEqual([changed.status, changed.body.code], [412, 'DIARY_CHANGED']);
    assert.deepEqual(snapshot(), committed);
    const denied = pair([DIARY, 'network.replica.readonly-clinical-diary']);
    const before = snapshot();
    assert.equal((await register(denied, body)).status, 403);
    assert.deepEqual(snapshot(), before);
});

test('two identical requests sent together leave one visit and one recall', async () => {
    const authority = pair(), body = vaccination();
    const before = snapshot().map(rows => rows.length);
    const outcomes = await Promise.all([register(authority, body), register(authority, body)]);
    assert.deepEqual(outcomes.sort((a, b) => b.status - a.status), [created(body), repeated(body)]);
    assert.deepEqual(snapshot().map((rows, index) => rows.length - before[index]!), [1, 1, 0, 2]);
});

test('the same identifiers with different content are refused without effects', async () => {
    const authority = pair(), body = vaccination();
    assert.equal((await register(authority, body)).status, 201);
    const { followUp, ...withoutRecall } = body;
    const committed = snapshot();
    for (const [name, changed] of Object.entries({
        place: { ...body, setting: 'ambulatory' },
        missingPlace: { ...body, setting: undefined },
        type: { ...body, type: 'phone' },
        title: { ...body, title: 'ENC:c3ludGhldGlj:b3RoZXI=' },
        date: { ...body, date: '2026-12-23T10:00:00.250Z' },
        metadata: { ...body, metadata: 'ENC:c3ludGhldGlj:bWV0YQ==' },
        attachments: { ...body, attachments: 'ENC:c3ludGhldGlj:YXR0' },
        content: { ...body, content: 'ENC:c3ludGhldGlj:b3RoZXI=' },
        recallDate: { ...body, followUp: { ...followUp, date: '2027-03-01T08:00:00.000Z' } },
        recallTitle: { ...body, followUp: { ...followUp, title: 'Richiamo vaccino: dTpa' } },
        recallNotes: { ...body, followUp: { ...followUp, notes: 'ENC:c3ludGhldGlj:b3RoZXI=' } },
        otherRecall: { ...body, followUp: { ...followUp, id: `${followUp.id}-other` } },
        withoutRecall,
        otherVisit: { ...body, id: `${body.id}-other` },
    })) {
        const refused = await register(authority, changed);
        assert.equal(refused.status, 409, name);
        assert.equal(typeof refused.body.error, 'string', name);
        assert.deepEqual(snapshot(), committed, name);
    }
    const plain = vaccination();
    const { followUp: added, ...visitOnly } = plain;
    assert.equal((await register(authority, visitOnly)).status, 201);
    const beforeAddition = snapshot();
    assert.equal((await register(authority, { ...visitOnly, followUp: added })).status, 409);
    assert.deepEqual(snapshot(), beforeAddition);
    assert.equal((await register(authority, visitOnly)).status, 200);
    assert.equal((await createCheckup(authority, added)).status, 201);
    const separate = snapshot();
    assert.equal((await register(authority, { ...visitOnly, followUp: added })).status, 409);
    assert.deepEqual(snapshot(), separate);
});

test('a visit never confirms an identical recall that was not registered with it', async () => {
    const authority = pair(), body = vaccination();
    const copy = { ...body.followUp, id: `${body.followUp.id}-copy` }, upper = { ...body.followUp, id: body.followUp.id.toUpperCase() };
    assert.equal((await register(authority, body)).status, 201);
    for (const other of [copy, upper]) assert.equal((await createCheckup(authority, other)).status, 201);
    await change(authority, 'checkups', body.followUp.id, { version: 1, deletedAt: '2026-12-24T10:00:00.000Z' });
    const committed = snapshot();
    for (const followUp of [copy, upper, body.followUp]) {
        assert.equal((await register(authority, { ...body, followUp })).status, 409, followUp.id);
        assert.deepEqual(snapshot(), committed);
    }
});

test('identifiers already used for one patient are refused for another patient of the same ambulatory', async () => {
    const authority = pair(), other = 'synthetic-other-patient';
    dbServer.insert(patients).values({ id: other, firstName: 'Sintetica', lastName: 'Seconda', taxCode: 'SYNTHETIC-OTHER' }).run();
    dbServer.insert(patientsToAmbulatories).values({ patientId: other, ambulatoryId: AMBULATORY }).run();
    const visit = vaccination(), { followUp: recallOnly } = vaccination(), { followUp: omitted, ...visitOnly } = vaccination();
    assert.equal((await register(authority, visit)).status, 201);
    assert.equal((await createCheckup(authority, recallOnly)).status, 201);
    assert.equal((await register(authority, visitOnly)).status, 201);
    const committed = snapshot();
    for (const [name, send] of Object.entries({
        visitWithRecall: () => register(authority, visit, other),
        visitOnly: () => register(authority, visitOnly, other),
        recallOnly: () => createCheckup(authority, recallOnly, other),
        newVisitWithUsedRecall: () => register(authority, { ...visitOnly, id: omitted.id, followUp: recallOnly }, other),
    })) {
        assert.equal((await send()).status, 409, name);
        assert.deepEqual(snapshot(), committed, name);
    }
    const own = vaccination();
    assert.deepEqual(await register(authority, own, other), created(own));
});

test('unknown, incomplete or unsealed fields are refused before any write', async () => {
    const authority = pair(), body = vaccination(), before = snapshot();
    for (const [name, invalid] of Object.entries({
        unknownVisitField: { ...body, futureField: true },
        unknownRecallField: { ...body, followUp: { ...body.followUp, futureField: true } },
        serverRecallField: { ...body, followUp: { ...body.followUp, patientId: 'other' } },
        emptyRecall: { ...body, followUp: null },
        listRecall: { ...body, followUp: [body.followUp] },
        recallWithoutId: { ...body, followUp: { ...body.followUp, id: undefined } },
        visitWithoutId: { ...body, id: undefined },
        unreadableRecallDate: { ...body, followUp: { ...body.followUp, date: 'domani' } },
        readableRecallNote: { ...body, followUp: { ...body.followUp, notes: 'nota in chiaro' } },
    })) {
        assert.equal((await register(authority, invalid)).status, 400, name);
        assert.deepEqual(snapshot(), before, name);
    }
    assert.equal((await createCheckup(authority, { ...body.followUp, futureField: true })).status, 400);
    await change(authority, 'checkups', 'v090-checkup', { version: 3, title: 'Altro', futureField: true }, 400);
    assert.deepEqual(snapshot(), before);
});

test('both permissions are required and an audit or recall fault leaves neither record', async () => {
    const body = vaccination();
    for (const capabilities of [[DIARY], [CHECKUPS]]) {
        const authority = pair(capabilities), before = snapshot();
        assert.equal((await register(authority, body)).status, 403);
        assert.deepEqual(snapshot(), before);
    }
    const authority = pair(), before = snapshot();
    for (const condition of ["audit_events WHEN NEW.event_type='checkup.created'", 'checkups']) {
        dbServer.$client.exec(`CREATE TRIGGER synthetic_fault BEFORE INSERT ON ${condition} BEGIN SELECT RAISE(IGNORE); END`);
        try { assert.equal((await register(authority, body)).status, 500); }
        finally { dbServer.$client.exec('DROP TRIGGER synthetic_fault'); }
        assert.deepEqual(snapshot(), before);
    }
    assert.deepEqual(await register(authority, body), created(body));
});

test('a permission revoked after the first answer also refuses the repeated request', async () => {
    const authority = pair(), body = vaccination();
    assert.equal((await register(authority, body)).status, 201);
    const committed = snapshot();
    const clients = [{ ...authority.pairedClient, grantedCapabilities: [DIARY] }];
    dbServer.update(settings).set({ value: JSON.stringify({ ...JSON.parse(serializeNetworkPairingState({ clients, intents: [] })),
        archiveGeneration: currentArchiveGeneration() }) }).where(eq(settings.key, NETWORK_PAIRING_STATE_KEY)).run();
    assert.equal((await register(authority, body)).status, 403);
    assert.deepEqual(snapshot(), committed);
});

test('a repeated request never restores a visit or recall deleted in the meantime', async () => {
    const authority = pair();
    for (const kind of ['entries', 'checkups'] as const) {
        const body = vaccination();
        assert.equal((await register(authority, body)).status, 201);
        await change(authority, kind, kind === 'entries' ? body.id : body.followUp.id,
            { version: 1, deletedAt: '2026-12-23T10:00:00.000Z', deletionReason: 'ENC:c3ludGhldGlj:cmVhc29u' });
        const deleted = snapshot();
        assert.equal((await register(authority, body)).status, 409, kind);
        assert.deepEqual(snapshot(), deleted, kind);
    }
});

test('a repeated ordinary checkup is written once and its changed or deleted content is refused', async () => {
    const authority = pair(), { followUp } = vaccination();
    assert.deepEqual(await createCheckup(authority, followUp), { status: 201, body: { id: followUp.id, version: 1 } });
    const committed = snapshot();
    assert.deepEqual(await createCheckup(authority, followUp), { status: 200, body: { id: followUp.id, version: 1, idempotent: true } });
    for (const changed of [{ title: 'Altro' }, { date: '2027-03-01T08:00:00.000Z' }, { notes: null }, { status: 'completed' }, { source: 'ai_suggestion' }]) {
        assert.equal((await createCheckup(authority, { ...followUp, ...changed })).status, 409, JSON.stringify(changed));
    }
    assert.deepEqual(snapshot(), committed);
    await change(authority, 'checkups', followUp.id, { version: 1, deletedAt: '2026-12-23T10:00:00.000Z', deletionReason: 'ENC:c3ludGhldGlj:cmVhc29u' });
    const deleted = snapshot();
    assert.equal((await createCheckup(authority, followUp)).status, 409);
    assert.deepEqual(snapshot(), deleted);
});

test('a repeated request compares the current content and reports its version', async () => {
    const authority = pair(), { followUp } = vaccination();
    assert.equal((await createCheckup(authority, followUp)).status, 201);
    await change(authority, 'checkups', followUp.id, { version: 1, title: 'Altro' });
    assert.equal((await createCheckup(authority, followUp)).status, 409);
    await change(authority, 'checkups', followUp.id, { version: 2, title: followUp.title });
    assert.deepEqual(await createCheckup(authority, followUp), { status: 200, body: { id: followUp.id, version: 3, idempotent: true } });
});

test('an archive born in 0.9.0 opens, accepts a vaccination and a backup restored in between keeps one write', async () => {
    assert.equal(originalSchema, 3);
    assert.equal(dbServer.$client.pragma('user_version', { simple: true }), CURRENT_SQLITE_SCHEMA_VERSION);
    const legacy = () => ({
        entry: dbServer.$client.prepare<[], Row>("SELECT * FROM entries WHERE id='v090-entry'").get()!,
        checkup: dbServer.$client.prepare<[], Row>("SELECT * FROM checkups WHERE id='v090-checkup'").get()!,
    });
    const assertLegacy = () => {
        for (const kind of ['entry', 'checkup'] as const) {
            const row = legacy()[kind];
            assert.deepEqual(Object.fromEntries(Object.keys(originalRows[kind]).map(key => [key, row[key]])), originalRows[kind]);
        }
    };
    assertLegacy();
    dbServer.$client.prepare("DELETE FROM settings WHERE key='retention.holds'").run();
    const { GET: exportBackup } = await import('../app/api/system/backup-restore/route.ts');
    const { parseBackupArtifact } = await import('./backup-artifact');
    const { restoreBackupArtifact } = await import('./backup-restore-executor');
    const { issueSyntheticWebSessionContext } = await import('./security/web-auth-lifecycle-owner-test-fixture');
    const backup = async () => {
        const { userId: id, username, role } = pair().session;
        const web = issueSyntheticWebSessionContext({ id, username, role }, 'visit-follow-up');
        cookieState.cookies.set('mediflow_session', web.session.id);
        cookieState.cookies.set('mediflow_auth_control', web.controlId);
        cookieState.headers = syntheticWebClientRequest('http://127.0.0.1/api/system/backup-restore').headers;
        const response = await exportBackup();
        cookieState.headers = new Headers();
        assert.equal(response.status, 200);
        return parseBackupArtifact(await response.json());
    };
    const counts = () => dbServer.$client.prepare('SELECT (SELECT count(*) FROM entries) entries, (SELECT count(*) FROM checkups) checkups').get();

    const body = vaccination();
    const beforeVisit = await backup(), countBefore = counts();
    let authority = pair();
    assert.deepEqual(await register(authority, body), created(body));
    const afterVisit = await backup(), countAfter = counts();
    authority = pair();

    restoreBackupArtifact(afterVisit, () => true);
    assert.deepEqual(counts(), countAfter);
    const restored = snapshot();
    assert.equal((await register(authority, body)).status, 401);
    assert.deepEqual(snapshot(), restored);
    authority = pair();
    assert.deepEqual(await register(authority, body), repeated(body));
    assert.deepEqual(counts(), countAfter);

    restoreBackupArtifact(beforeVisit, () => true);
    assert.deepEqual(counts(), countBefore);
    authority = pair();
    assert.deepEqual(await register(authority, body), created(body));
    assert.deepEqual(await register(authority, body), repeated(body));
    assert.deepEqual(counts(), countAfter);

    await change(authority, 'checkups', 'v090-checkup', { version: 3, title: 'Controllo sintetico spostato' });
    assert.equal(legacy().checkup.title, 'Controllo sintetico spostato');
    restoreBackupArtifact(await backup(), () => true);
    assert.equal(legacy().checkup.title, 'Controllo sintetico spostato');
    assert.equal(legacy().checkup.notes, originalRows.checkup.notes);
    assert.deepEqual(counts(), countAfter);
    assert.equal(dbServer.$client.pragma('user_version', { simple: true }), CURRENT_SQLITE_SCHEMA_VERSION);
    assert.equal(dbServer.$client.pragma('integrity_check', { simple: true }), 'ok');
});
