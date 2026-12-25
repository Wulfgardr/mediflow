import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { eq } from 'drizzle-orm';
import { installNetworkPatientCookieFixture } from './network-patient-authority-test-fixture';
import { NETWORK_MODE_KEY } from './network-contract';
import { hashNetworkPairedClientToken, NETWORK_PAIRING_STATE_KEY, serializeNetworkPairingState, type StoredNetworkPairedClient } from './network-pairing-model';
import { bindSessionToArchive, currentArchiveGeneration } from './security/archive-session-generation';
import { captureNativeLoginSessionFence, clearAllSessions, createNativeServerSession } from './security/server-session';

const dataDir = mkdtempSync(join(tmpdir(), 'mediflow-network-therapy-replay-'));
process.env.MEDIFLOW_DATA_DIR = dataDir;
process.env.MEDIFLOW_E2E_DISABLE_LEGACY_COPY = '1';

const AMB_SCOPE = 'syn-replay-amb-a';
const AMB_OTHER = 'syn-replay-amb-b';
const PAT_IN_SCOPE = 'syn-replay-pat-a';
const PAT_OUT_OF_SCOPE = 'syn-replay-pat-b';

const cookieState = { cookies: new Map<string, string>([['ambulatory_id', AMB_SCOPE]]) };
const cleanupCookies = installNetworkPatientCookieFixture(dataDir, cookieState);

const { dbServer, openDbServer } = await import('./db-server.ts');
openDbServer();
const { ambulatories, patients, patientsToAmbulatories, settings, users } = await import('./schema.ts');
const therapiesRoute = await import('../app/api/v1/network/patients/[id]/therapies/route.ts');
const therapyItemRoute = await import('../app/api/v1/network/patients/[id]/therapies/[therapyId]/route.ts');

const user = { id: 'syn-replay-user', username: ['syn', 'replay', 'operator'].join('-'), role: 'admin' };
dbServer.insert(users).values({
    ...user,
    passwordHash: 'synthetic-unusable',
    encryptedMasterKey: 'synthetic-unusable',
    salt: 'synthetic-unusable',
}).run();

dbServer.insert(ambulatories).values([
    { id: AMB_SCOPE, name: 'Replay Scope Alpha', type: 'live', isDefault: true },
    { id: AMB_OTHER, name: 'Replay Scope Beta', type: 'live', isDefault: false },
]).run();

dbServer.insert(patients).values([
    { id: PAT_IN_SCOPE, firstName: 'ReplayA', lastName: 'CaseOne', taxCode: 'SYNREPLAYA000001', ambulatoryId: AMB_SCOPE },
    { id: PAT_OUT_OF_SCOPE, firstName: 'ReplayB', lastName: 'CaseTwo', taxCode: 'SYNREPLAYB000002', ambulatoryId: AMB_OTHER },
]).run();

dbServer.insert(patientsToAmbulatories).values([
    { patientId: PAT_IN_SCOPE, ambulatoryId: AMB_SCOPE },
    { patientId: PAT_OUT_OF_SCOPE, ambulatoryId: AMB_OTHER },
]).run();

const CAPABILITIES = ['network.replica.readonly-therapies', 'network.replica.write-therapies'];
const archiveGeneration = currentArchiveGeneration();

function makeDevice(clientId: string, token: string): StoredNetworkPairedClient {
    return {
        clientId,
        deviceName: `Device ${clientId}`,
        clientPlatform: 'ios',
        appVersion: 'synthetic',
        grantedCapabilities: [...CAPABILITIES],
        pairedAt: new Date().toISOString(),
        lastSeenAt: null,
        sourceIntentId: `intent-${clientId}`,
        tokenHash: hashNetworkPairedClientToken(token),
    };
}

const TOKEN_A = 'syn-therapy-replay-token-alpha';
const TOKEN_B = 'syn-therapy-replay-token-beta';
const deviceA = makeDevice('syn-device-alpha', TOKEN_A);
const deviceB = makeDevice('syn-device-beta', TOKEN_B);

for (const [key, value] of [
    [NETWORK_MODE_KEY, 'network-home-base'],
    [NETWORK_PAIRING_STATE_KEY, JSON.stringify({
        ...JSON.parse(serializeNetworkPairingState({ clients: [deviceA, deviceB], intents: [] })),
        archiveGeneration,
    })],
] as const) {
    dbServer.insert(settings).values({ key, value }).onConflictDoUpdate({ target: settings.key, set: { value } }).run();
}

const sessionA = createNativeServerSession(user, { clientId: deviceA.clientId, clientPlatform: deviceA.clientPlatform, tokenHash: deviceA.tokenHash }, captureNativeLoginSessionFence());
const sessionB = createNativeServerSession(user, { clientId: deviceB.clientId, clientPlatform: deviceB.clientPlatform, tokenHash: deviceB.tokenHash }, captureNativeLoginSessionFence());
assert.ok(sessionA && sessionB);
bindSessionToArchive(sessionA, archiveGeneration);
bindSessionToArchive(sessionB, archiveGeneration);

test.after(() => {
    clearAllSessions();
    cleanupCookies();
    dbServer.$client.close();
    rmSync(dataDir, { recursive: true, force: true });
});

function deviceHeaders(device: 'a' | 'b') {
    const client = device === 'a' ? deviceA : deviceB;
    const token = device === 'a' ? TOKEN_A : TOKEN_B;
    const session = device === 'a' ? sessionA : sessionB;
    cookieState.cookies.set('mediflow_session', session.id);
    cookieState.cookies.set('ambulatory_id', AMB_SCOPE);
    return {
        'content-type': 'application/json',
        'x-mediflow-paired-client-id': client.clientId,
        'x-mediflow-paired-client-token': token,
        'x-mediflow-archive-generation': archiveGeneration,
        'x-request-id': `req-${randomUUID()}`,
    };
}

function postTherapy(patientId: string, body: Record<string, unknown>, device: 'a' | 'b' = 'a') {
    return therapiesRoute.POST(
        new Request(`http://127.0.0.1/api/v1/network/patients/${patientId}/therapies`, {
            method: 'POST',
            headers: deviceHeaders(device),
            body: JSON.stringify(body),
        }),
        { params: Promise.resolve({ id: patientId }) },
    );
}

function getTherapies(patientId: string, device: 'a' | 'b' = 'a') {
    return therapiesRoute.GET(
        new Request(`http://127.0.0.1/api/v1/network/patients/${patientId}/therapies`, {
            method: 'GET',
            headers: deviceHeaders(device),
        }),
        { params: Promise.resolve({ id: patientId }) },
    );
}

function putTherapy(patientId: string, therapyId: string, body: Record<string, unknown>, device: 'a' | 'b' = 'a') {
    return therapyItemRoute.PUT(
        new Request(`http://127.0.0.1/api/v1/network/patients/${patientId}/therapies/${therapyId}`, {
            method: 'PUT',
            headers: deviceHeaders(device),
            body: JSON.stringify(body),
        }),
        { params: Promise.resolve({ id: patientId, therapyId }) },
    );
}

function countTherapies(patientId: string): number {
    const row = dbServer.$client.prepare('SELECT count(*) AS total FROM therapies WHERE patient_id = ?').get(patientId);
    return typeof row === 'object' && row !== null && 'total' in row && typeof row.total === 'number' ? row.total : -1;
}

function countCreateAudits(therapyId: string): number {
    const row = dbServer.$client.prepare("SELECT count(*) AS total FROM audit_events WHERE event_type = 'therapy.created' AND subject_ref = ?").get(therapyId);
    return typeof row === 'object' && row !== null && 'total' in row && typeof row.total === 'number' ? row.total : -1;
}

function clearTherapies() {
    dbServer.$client.prepare('DELETE FROM therapies').run();
}

test('exact replay on real network therapy route returns 200 idempotent with one stored row and one audit event', async () => {
    clearTherapies();
    const id = randomUUID();
    const body = {
        id,
        drugName: 'CompoundAlpha',
        dosage: '10 mg daily',
        motivation: 'ENC:syn:replayMotivation',
        status: 'active',
        startDate: '2026-05-01T08:00:00.000Z',
    };

    const first = await postTherapy(PAT_IN_SCOPE, body, 'a');
    assert.equal(first.status, 201);
    assert.deepEqual(await first.json(), { id, version: 1 });
    assert.equal(countTherapies(PAT_IN_SCOPE), 1);
    assert.equal(countCreateAudits(id), 1);

    const replay = await postTherapy(PAT_IN_SCOPE, body, 'a');
    assert.equal(replay.status, 200);
    assert.deepEqual(await replay.json(), { id, version: 1, idempotent: true });
    assert.equal(countTherapies(PAT_IN_SCOPE), 1);
    assert.equal(countCreateAudits(id), 1);

    const listed = await getTherapies(PAT_IN_SCOPE, 'a');
    assert.equal(listed.status, 200);
    const items: unknown = await listed.json();
    assert.ok(Array.isArray(items));
    assert.equal(items.length, 1);
});

test('completed therapy without endDate replays idempotently without duplicating rows or audit', async () => {
    clearTherapies();
    const id = randomUUID();
    const body = {
        id,
        drugName: 'CompoundBeta',
        dosage: '5 mg daily',
        status: 'completed',
        startDate: '2026-05-01T08:00:00.000Z',
    };

    const first = await postTherapy(PAT_IN_SCOPE, body, 'a');
    assert.equal(first.status, 201);
    const replay = await postTherapy(PAT_IN_SCOPE, body, 'a');
    assert.equal(replay.status, 200);
    assert.deepEqual(await replay.json(), { id, version: 1, idempotent: true });
    assert.equal(countTherapies(PAT_IN_SCOPE), 1);
    assert.equal(countCreateAudits(id), 1);
});

test('changed payload, different paired client, updated version, and out-of-scope patient never replay as idempotent', async () => {
    clearTherapies();
    const id = randomUUID();
    const body = {
        id,
        drugName: 'CompoundGamma',
        dosage: '20 mg daily',
        motivation: 'ENC:syn:gamma',
        status: 'active',
        startDate: '2026-05-02T08:00:00.000Z',
    };

    assert.equal((await postTherapy(PAT_IN_SCOPE, body, 'a')).status, 201);

    const changed = await postTherapy(PAT_IN_SCOPE, { ...body, dosage: '40 mg daily' }, 'a');
    assert.equal(changed.status, 409);

    const otherClient = await postTherapy(PAT_IN_SCOPE, body, 'b');
    assert.equal(otherClient.status, 409);

    const outOfScope = await postTherapy(PAT_OUT_OF_SCOPE, { ...body, id: randomUUID() }, 'a');
    assert.equal(outOfScope.status, 404);
    assert.equal(countTherapies(PAT_OUT_OF_SCOPE), 0);

    const updated = await putTherapy(PAT_IN_SCOPE, id, { version: 1, dosage: '25 mg daily' }, 'a');
    assert.equal(updated.status, 200);

    const afterUpdate = await postTherapy(PAT_IN_SCOPE, body, 'a');
    assert.equal(afterUpdate.status, 409);

    assert.equal(countTherapies(PAT_IN_SCOPE), 1);
    assert.equal(countCreateAudits(id), 1);

    const stored = dbServer.select().from((await import('./schema.ts')).therapies).where(eq((await import('./schema.ts')).therapies.id, id)).get();
    assert.equal(stored?.dosage, '25 mg daily');
    assert.equal(stored?.version, 2);
});
