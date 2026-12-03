import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { installNetworkPatientCookieFixture, syntheticNetworkPatientAuthority } from './network-patient-authority-test-fixture';
import { ambulatories, patients, patientsToAmbulatories, users } from './schema';
import { currentArchiveGeneration } from './security/archive-session-generation';
import { syntheticLoopbackRequest, syntheticWebClientRequest } from './security/loopback-ingress-test-fixture';
import { clearAllSessions } from './security/server-session';
import { issueSyntheticWebSessionContext } from './security/web-auth-lifecycle-owner-test-fixture';

const dataDir = mkdtempSync(join(tmpdir(), 'mediflow-identifier-lifecycle-'));
process.env.MEDIFLOW_DATA_DIR = dataDir;
const url = 'http://127.0.0.1';
const cookieState = { cookies: new Map<string, string>(), headers: syntheticWebClientRequest(url).headers };
const cleanupCookies = installNetworkPatientCookieFixture(dataDir, cookieState);
const load = createRequire(import.meta.url);
const { dbServer } = load('./db-server.ts') as typeof import('./db-server');
const webUserId = randomUUID();
const webRestore = load('../app/api/system/restore-patient/route.ts') as typeof import('../app/api/system/restore-patient/route');
const pairedRestore = load('../app/api/v1/network/patients/[id]/restore/route.ts') as typeof import('../app/api/v1/network/patients/[id]/restore/route');
const assign = load('../app/api/patients/assign/route.ts') as typeof import('../app/api/patients/assign/route');
const move = load('../app/api/patients/move/route.ts') as typeof import('../app/api/patients/move/route');

test.after(() => {
    clearAllSessions();
    cleanupCookies();
    dbServer.$client.close();
    rmSync(dataDir, { recursive: true, force: true });
});

const source = 'synthetic-source';
const target = 'synthetic-target';
const retained = 'synthetic-retained';
const disjoint = 'synthetic-disjoint';

test.beforeEach(() => {
    clearAllSessions();
    cookieState.cookies.clear();
    dbServer.$client.exec('DELETE FROM patients_to_ambulatories; DELETE FROM patients; DELETE FROM ambulatories;');
    dbServer.insert(ambulatories).values([source, target, retained, disjoint].map(id => ({
        id, name: id, isDefault: id === source,
    }))).run();
});

function seed(id: string, primary: string, memberships: string[], options: { trash?: boolean; none?: boolean; value?: string } = {}) {
    dbServer.insert(patients).values({
        id, firstName: 'Synthetic', lastName: id, ambulatoryId: primary, version: 1,
        identifierType: options.none ? 'none' : 'other', taxCode: options.none ? '' : options.value ?? 'SYNTHETIC-ID',
        deletedAt: options.trash ? new Date('2026-01-02') : null,
    }).run();
    if (memberships.length) dbServer.insert(patientsToAmbulatories).values(memberships.map(ambulatoryId => ({
        patientId: id, ambulatoryId,
    }))).run();
}

function snapshot() {
    return ['patients', 'patients_to_ambulatories', 'audit_events'].map(table =>
        dbServer.$client.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all());
}

type Operation = 'Web restore' | 'paired restore' | 'assign' | 'move';

function perform(operation: Operation, ids: string[] = ['candidate']): Promise<Response> {
    const headers = { 'content-type': 'application/json', 'x-mediflow-archive-generation': currentArchiveGeneration() };
    if (operation === 'paired restore') {
        const authority = syntheticNetworkPatientAuthority(dbServer, source);
        cookieState.cookies.set('mediflow_session', authority.session.id);
        const id = ids[0]!;
        return pairedRestore.POST(syntheticLoopbackRequest(`${url}/api/v1/network/patients/${id}/restore`, {
            method: 'POST', headers: new Headers({ ...Object.fromEntries(authority.request.headers), ...headers }),
            body: JSON.stringify({ version: 1 }),
        }), { params: Promise.resolve({ id }) });
    }
    const user = { id: webUserId, username: webUserId, role: 'admin' };
    dbServer.insert(users).values({
        ...user, passwordHash: 'synthetic-unusable', encryptedMasterKey: 'synthetic-unusable', salt: 'synthetic-unusable',
    }).onConflictDoNothing().run();
    const web = issueSyntheticWebSessionContext(user, 'identifier-lifecycle');
    cookieState.cookies.set('mediflow_auth_control', web.controlId);
    cookieState.cookies.set('mediflow_session', web.session.id);
    const path = operation === 'Web restore' ? 'system/restore-patient' : `patients/${operation}`;
    const body = operation === 'Web restore' ? { patientId: ids[0] } : {
        patientIds: ids, patientVersions: Object.fromEntries(ids.map(id => [id, 1])), targetAmbulatoryId: target,
        ...(operation === 'move' ? { sourceAmbulatoryId: source } : {}),
    };
    const request = syntheticWebClientRequest(`${url}/api/${path}`, { method: 'POST', headers, body: JSON.stringify(body) });
    return operation === 'Web restore' ? webRestore.POST(request) : operation === 'assign' ? assign.POST(request) : move.POST(request);
}

async function assertDuplicate(operation: Operation, message: RegExp, ids?: string[]) {
    const before = snapshot();
    const response = await perform(operation, ids);
    const body = await response.json();
    assert.equal(response.status, 409, JSON.stringify(body));
    assert.equal(body.code, 'PATIENT_IDENTIFIER_DUPLICATE');
    assert.match(body.error, message);
    assert.deepEqual(snapshot(), before);
}

for (const operation of ['Web restore', 'paired restore', 'assign', 'move'] as const) {
    const trash = operation.endsWith('restore');
    test(`WEB-05: ${operation} rejects a conflict in a resulting secondary membership`, async () => {
        seed('candidate', source, [source, retained], { trash });
        seed('existing', retained, []);
        await assertDuplicate(operation, operation === 'paired restore' ? /Apri MediFlow sul Web/ : /Synthetic Existing/);
    });

    for (const control of ['free', 'disjoint', 'none'] as const) {
        test(`WEB-05: ${operation} allows ${control}`, async () => {
            seed('candidate', source, [source, retained], { trash, none: control === 'none' });
            seed('existing', control === 'disjoint' ? disjoint : retained, [], {
                none: control === 'none', value: control === 'free' ? 'SYNTHETIC-DIFFERENT' : undefined,
            });
            const response = await perform(operation);
            assert.equal(response.status, 200, await response.text());
            assert.deepEqual(dbServer.$client.prepare('SELECT version, deleted_at FROM patients WHERE id = ?').get('candidate'),
                { version: 2, deleted_at: null });
        });
    }
}

test('WEB-05: paired restore names a conflicting sheet visible in the paired scope', async () => {
    seed('candidate', source, [source], { trash: true });
    seed('existing', target, [source]);
    await assertDuplicate('paired restore', /Synthetic Existing/);
});

test('WEB-05: paired restore does not disclose the name of a conflicting sheet outside the paired scope', async () => {
    seed('candidate', source, [source, retained], { trash: true });
    seed('private-sheet', retained, [retained]);
    const response = await perform('paired restore');
    assert.equal(response.status, 409);
    const body = await response.text();
    assert.match(body, /Apri MediFlow sul Web/);
    assert.doesNotMatch(body, /private-sheet/i);
});

for (const operation of ['assign', 'move'] as const) {
    test(`WEB-05: ${operation} rejects a conflict in the destination`, async () => {
        seed('candidate', source, [source]);
        seed('existing', target, []);
        await assertDuplicate(operation, /Synthetic Existing/);
    });

    test(`WEB-05: ${operation} rejects a whole batch whose members would share an identifier at the destination`, async () => {
        seed('unrelated', disjoint, [disjoint], { value: 'SYNTHETIC-UNRELATED' });
        seed('candidate', source, [source]);
        seed('existing', retained, [retained]);
        await assertDuplicate(operation, /Synthetic (Candidate|Existing)/, ['unrelated', 'candidate', 'existing']);
    });
}

test('WEB-05: move allows a historical duplicate when their only shared membership is removed', async () => {
    seed('candidate', source, [source, retained]);
    seed('existing', source, [source]);
    const response = await perform('move');
    assert.equal(response.status, 200, await response.text());
    assert.deepEqual(dbServer.$client.prepare('SELECT ambulatory_id FROM patients_to_ambulatories WHERE patient_id=? ORDER BY ambulatory_id').all('candidate'),
        [{ ambulatory_id: retained }, { ambulatory_id: target }]);
});
