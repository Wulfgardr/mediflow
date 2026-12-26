import { demoIdentifier } from './fixtures/demo-identifiers.mjs';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { eq } from 'drizzle-orm';
import { ambulatories, patients, patientsToAmbulatories, settings, users } from './schema';
import { installNetworkPatientCookieFixture, syntheticNetworkPatientAuthority } from './network-patient-authority-test-fixture';
import { NETWORK_PAIRING_STATE_KEY, serializeNetworkPairingState } from './network-pairing-model';
import { currentArchiveGeneration } from './security/archive-session-generation';
import { clearAllSessions } from './security/server-session';
import { syntheticWebClientRequest as localRequest } from './security/loopback-ingress-test-fixture';
import { allowsNetworkIngress } from './security/network-ingress-policy.mjs';

const load = createRequire(import.meta.url);
const dataDir = mkdtempSync(join(tmpdir(), 'mediflow-wul946-destructive-boundary-'));
process.env.MEDIFLOW_DATA_DIR = dataDir;
const cookieState = { cookies: new Map<string, string>() };
const cleanupCookies = installNetworkPatientCookieFixture(dataDir, cookieState);
const { dbServer, openDbServer } = load('./db-server.ts') as typeof import('./db-server');
openDbServer();
const detailRoute = load('../app/api/v1/network/ambulatories/[id]/route.ts') as Record<string, unknown>;
const networkWrite = load('./network-ambulatory-write.ts') as Record<string, unknown>;
const sql = dbServer.$client;
const origin = 'http://127.0.0.1:31997';

test.after(() => {
    clearAllSessions();
    cleanupCookies();
    sql.close();
    rmSync(dataDir, { recursive: true, force: true });
});

function seed() {
    clearAllSessions();
    cookieState.cookies.clear();
    sql.exec('DELETE FROM entries; DELETE FROM patients_to_ambulatories; DELETE FROM patients; DELETE FROM ambulatories; DELETE FROM ambulatory_destructive_commands;');
    dbServer.update(users).set({ role: 'admin' }).run();
    dbServer.insert(ambulatories).values([
        { id: 'scope', name: 'Sede operativa', type: 'live', isDefault: true, version: 1, createdAt: new Date(1000) },
        { id: 'other-test', name: 'Sede test esterna', type: 'test', isDefault: false, version: 1, createdAt: new Date(2000) },
        { id: 'other-live', name: 'Sede vuota esterna', type: 'live', isDefault: false, version: 1, createdAt: new Date(3000) },
    ]).run();
    dbServer.insert(patients).values({
        id: 'synthetic-test-patient', firstName: 'Xdemo', lastName: 'Sintetico',
        taxCode: demoIdentifier(60), version: 1, notes: 'ENC:synthetic:note',
    }).run();
    dbServer.insert(patientsToAmbulatories).values({
        patientId: 'synthetic-test-patient', ambulatoryId: 'other-test',
    }).run();
    const native = syntheticNetworkPatientAuthority(dbServer, 'scope');
    native.pairedClient.grantedCapabilities.push('network.ambulatories.write');
    dbServer.update(settings).set({
        value: JSON.stringify({
            ...JSON.parse(serializeNetworkPairingState({ clients: [native.pairedClient], intents: [] })),
            archiveGeneration: currentArchiveGeneration(),
        }),
    }).where(eq(settings.key, NETWORK_PAIRING_STATE_KEY)).run();
    cookieState.cookies.set('mediflow_session', native.session.id);
    cookieState.cookies.set('ambulatory_id', 'scope');
    return native;
}

function snapshot() {
    return {
        ambulatories: sql.prepare('SELECT * FROM ambulatories ORDER BY id').all(),
        patients: sql.prepare('SELECT id, version, deleted_at FROM patients ORDER BY id').all(),
        memberships: sql.prepare('SELECT * FROM patients_to_ambulatories ORDER BY patient_id, ambulatory_id').all(),
        auditCount: (sql.prepare('SELECT COUNT(*) AS count FROM audit_events').get() as { count: number }).count,
    };
}

test('WUL-946: a paired device with ambulatory write capability and operator session reaches no legacy delete or clear', async () => {
    const native = seed();
    const renamed = await (detailRoute.PUT as (request: Request, context: { params: Promise<{ id: string }> }) => Promise<Response>)(
        new Request('http://127.0.0.1/api/v1/network/ambulatories/scope', {
            method: 'PUT', headers: native.request.headers, body: JSON.stringify({ name: 'Sede rinominata', version: 1 }),
        }),
        { params: Promise.resolve({ id: 'scope' }) },
    );
    assert.equal(renamed.status, 200, await renamed.clone().text());
    const before = snapshot();
    assert.equal('DELETE' in detailRoute, false);
    assert.equal(existsSync(resolve('app/api/v1/network/ambulatories/clear/route.ts')), false);
    assert.equal('deleteNetworkAmbulatory' in networkWrite, false);
    assert.equal('clearNetworkAmbulatory' in networkWrite, false);
    assert.equal(allowsNetworkIngress('PUT', '/api/v1/network/ambulatories/other-test'), true);
    assert.equal(allowsNetworkIngress('DELETE', '/api/v1/network/ambulatories/other-test'), false);
    assert.equal(allowsNetworkIngress('POST', '/api/v1/network/ambulatories/clear'), false);
    for (const action of ['prepare', 'execute'] as const) {
        const path = '/api/ambulatories/commands/' + action;
        assert.equal(allowsNetworkIngress('POST', path), false);
        const { POST } = (action === 'prepare' ? load('../app/api/ambulatories/commands/prepare/route.ts')
            : load('../app/api/ambulatories/commands/execute/route.ts')) as typeof import('../app/api/ambulatories/commands/prepare/route');
        const response = await POST(localRequest(origin + path, { method: 'POST', headers: {
            ...Object.fromEntries(native.request.headers), origin, 'sec-fetch-site': 'same-origin',
            'content-type': 'application/json', 'x-mediflow-archive-generation': currentArchiveGeneration(),
        }, body: '{}' }));
        assert.equal(response.status, 403);
    }
    assert.deepEqual(snapshot(), before);
});
