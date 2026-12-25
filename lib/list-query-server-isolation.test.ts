import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { installNetworkPatientCookieFixture } from './network-patient-authority-test-fixture';
import { syntheticWebClientRequest } from './security/loopback-ingress-test-fixture';

const dataDir = mkdtempSync(join(tmpdir(), 'mediflow-list-isolation-'));
process.env.MEDIFLOW_DATA_DIR = dataDir;
process.env.MEDIFLOW_E2E_DISABLE_LEGACY_COPY = '1';

const authHeaders = syntheticWebClientRequest('http://127.0.0.1').headers;
const cookieState = { cookies: new Map<string, string>(), headers: authHeaders };
const cleanupCookies = installNetworkPatientCookieFixture(dataDir, cookieState);

const { dbServer, openDbServer } = await import('./db-server.ts');
openDbServer();
const {
    ambulatories,
    attachments,
    checkups,
    entries,
    observations,
    patients,
    patientsToAmbulatories,
    prostheticPrescriptions,
    servicePrescriptions,
    therapies,
    users,
} = await import('./schema.ts');
const { issueSyntheticWebSessionContext, retireSyntheticWebSession } = await import('./security/web-auth-lifecycle-owner-test-fixture.ts');

const user = { id: 'syn-list-user', username: ['syn', 'list', 'operator'].join('-'), role: 'admin' };
dbServer.insert(users).values({
    ...user,
    passwordHash: 'synthetic-unusable',
    encryptedMasterKey: 'synthetic-unusable',
    salt: 'synthetic-unusable',
}).run();

const webContext = issueSyntheticWebSessionContext(user, 'list-query-isolation');
cookieState.cookies.set('mediflow_session', webContext.session.id);
cookieState.cookies.set('mediflow_auth_control', webContext.controlId);

const AMB_A = 'syn-amb-alpha';
const AMB_B = 'syn-amb-beta';
const PAT_A = 'syn-pat-alpha';
const PAT_B = 'syn-pat-beta';

const t1 = new Date('2026-05-01T10:00:00.000Z');
const t2 = new Date('2026-05-02T10:00:00.000Z');
const t3 = new Date('2026-05-03T10:00:00.000Z');

dbServer.insert(ambulatories).values([
    { id: AMB_A, name: 'Unit Alpha', type: 'live', isDefault: true },
    { id: AMB_B, name: 'Unit Beta', type: 'live', isDefault: false },
]).run();

dbServer.insert(patients).values([
    { id: PAT_A, firstName: 'Alpha', lastName: 'CaseOne', taxCode: 'SYNALPHA00000001', ambulatoryId: AMB_A, createdAt: t1, updatedAt: t2 },
    { id: PAT_B, firstName: 'Beta', lastName: 'CaseTwo', taxCode: 'SYNBETA000000002', ambulatoryId: AMB_B, createdAt: t2, updatedAt: t3 },
]).run();

dbServer.insert(patientsToAmbulatories).values([
    { patientId: PAT_A, ambulatoryId: AMB_A },
    { patientId: PAT_B, ambulatoryId: AMB_B },
]).run();

dbServer.insert(entries).values([
    { id: 'ent-a-1', patientId: PAT_A, type: 'visit', date: t1, title: 'ENC:syn:a1', content: 'ENC:syn:body-a1', createdAt: t1, updatedAt: t1 },
    { id: 'ent-a-2', patientId: PAT_A, type: 'visit', date: t2, title: 'ENC:syn:a2', content: 'ENC:syn:body-a2', createdAt: t2, updatedAt: t2 },
    { id: 'ent-a-del', patientId: PAT_A, type: 'note', date: t3, title: 'ENC:syn:adel', content: 'ENC:syn:body-adel', createdAt: t3, updatedAt: t3, deletedAt: t3 },
    { id: 'ent-b-1', patientId: PAT_B, type: 'visit', date: t2, title: 'ENC:syn:b1', content: 'ENC:syn:body-b1', createdAt: t2, updatedAt: t2 },
]).run();

dbServer.insert(observations).values([
    { id: 'obs-a-1', patientId: PAT_A, codeSystem: 'LOINC', code: '8867-4', display: 'HR', unitSystem: 'UCUM', unitCode: '/min', value: '70', observedAt: t1, createdAt: t1, updatedAt: t1 },
    { id: 'obs-a-del', patientId: PAT_A, codeSystem: 'LOINC', code: '8867-4', display: 'HR', unitSystem: 'UCUM', unitCode: '/min', value: '75', observedAt: t2, createdAt: t2, updatedAt: t2, deletedAt: t3 },
    { id: 'obs-b-1', patientId: PAT_B, codeSystem: 'LOINC', code: '8867-4', display: 'HR', unitSystem: 'UCUM', unitCode: '/min', value: '82', observedAt: t2, createdAt: t2, updatedAt: t2 },
]).run();

dbServer.insert(attachments).values([
    {
        id: 'att-a-1', patientId: PAT_A, name: 'ENC:syn:att-a', type: 'application/pdf', size: 12,
        path: 'uploads/att-a-1', data: 'ENC:syn:blob-a',
        documentSourceRef: 'a'.repeat(64), documentRevision: 1, documentFreshnessEpoch: 1, createdAt: t1,
    },
    {
        id: 'att-b-1', patientId: PAT_B, name: 'ENC:syn:att-b', type: 'application/pdf', size: 14,
        path: 'uploads/att-b-1', data: 'ENC:syn:blob-b',
        documentSourceRef: 'b'.repeat(64), documentRevision: 1, documentFreshnessEpoch: 1, createdAt: t2,
    },
]).run();

dbServer.insert(therapies).values([
    { id: 'th-a-1', patientId: PAT_A, drugName: 'DrugAlpha', dosage: '10 mg', status: 'active', startDate: t1, createdAt: t1, updatedAt: t1 },
    { id: 'th-a-del', patientId: PAT_A, drugName: 'DrugAlphaDel', dosage: '5 mg', status: 'active', startDate: t2, createdAt: t2, updatedAt: t2, deletedAt: t3 },
    { id: 'th-b-1', patientId: PAT_B, drugName: 'DrugBeta', dosage: '20 mg', status: 'active', startDate: t2, createdAt: t2, updatedAt: t2 },
]).run();

dbServer.insert(checkups).values([
    { id: 'chk-a-1', patientId: PAT_A, date: t1, title: 'ENC:syn:chk-a', status: 'pending', createdAt: t1, updatedAt: t1 },
    { id: 'chk-a-del', patientId: PAT_A, date: t2, title: 'ENC:syn:chk-adel', status: 'pending', createdAt: t2, updatedAt: t2, deletedAt: t3 },
    { id: 'chk-b-1', patientId: PAT_B, date: t2, title: 'ENC:syn:chk-b', status: 'pending', createdAt: t2, updatedAt: t2 },
]).run();

dbServer.insert(servicePrescriptions).values([
    { id: 'srv-a-1', patientId: PAT_A, prescribedAt: t1, serviceName: 'ENC:syn:srv-a', status: 'prescribed', createdAt: t1, updatedAt: t1 },
    { id: 'srv-b-1', patientId: PAT_B, prescribedAt: t2, serviceName: 'ENC:syn:srv-b', status: 'prescribed', createdAt: t2, updatedAt: t2 },
]).run();

dbServer.insert(prostheticPrescriptions).values([
    { id: 'prs-a-1', patientId: PAT_A, prescribedAt: t1, description: 'ENC:syn:prs-a', status: 'prescribed', createdAt: t1, updatedAt: t1 },
    { id: 'prs-b-1', patientId: PAT_B, prescribedAt: t2, description: 'ENC:syn:prs-b', status: 'prescribed', createdAt: t2, updatedAt: t2 },
]).run();

const patientsRoute = await import('../app/api/patients/route.ts');
const entriesRoute = await import('../app/api/entries/route.ts');
const observationsRoute = await import('../app/api/observations/route.ts');
const attachmentsRoute = await import('../app/api/attachments/route.ts');
const therapiesRoute = await import('../app/api/therapies/route.ts');
const checkupsRoute = await import('../app/api/checkups/route.ts');
const servicePrescriptionsRoute = await import('../app/api/service-prescriptions/route.ts');
const prostheticPrescriptionsRoute = await import('../app/api/prosthetic-prescriptions/route.ts');

test.after(() => {
    retireSyntheticWebSession(webContext.session);
    cleanupCookies();
    dbServer.$client.close();
    rmSync(dataDir, { recursive: true, force: true });
});

async function readRows(response: Response): Promise<Array<Record<string, unknown>>> {
    assert.equal(response.status, 200);
    const body: unknown = await response.json();
    assert.ok(Array.isArray(body));
    return body.filter((item): item is Record<string, unknown> => typeof item === 'object' && item !== null);
}

test('patients route isolates patients across the two ambulatories and rejects non-whitelisted orderBy', async () => {
    cookieState.cookies.set('ambulatory_id', AMB_A);
    const rowsA = await readRows(await patientsRoute.GET(new Request('http://127.0.0.1/api/patients')));
    assert.deepEqual(rowsA.map(row => row.id), [PAT_A]);

    cookieState.cookies.set('ambulatory_id', AMB_B);
    const rowsB = await readRows(await patientsRoute.GET(new Request('http://127.0.0.1/api/patients')));
    assert.deepEqual(rowsB.map(row => row.id), [PAT_B]);

    const rejected = await patientsRoute.GET(new Request('http://127.0.0.1/api/patients?orderBy=notes'));
    assert.equal(rejected.status, 400);
});

test('entries route isolates patient A from patient B, excludes soft-deleted rows, orders, paginates, and rejects encrypted sort', async () => {
    cookieState.cookies.set('ambulatory_id', AMB_A);
    const rowsA = await readRows(await entriesRoute.GET(new Request(`http://127.0.0.1/api/entries?patientId=${PAT_A}`)));
    assert.deepEqual(rowsA.map(row => row.id), ['ent-a-2', 'ent-a-1']);
    assert.ok(rowsA.every(row => row.patientId === PAT_A));

    const rowsB = await readRows(await entriesRoute.GET(new Request(`http://127.0.0.1/api/entries?patientId=${PAT_B}`)));
    assert.deepEqual(rowsB.map(row => row.id), ['ent-b-1']);
    assert.ok(rowsB.every(row => row.patientId === PAT_B));

    const ascRows = await readRows(await entriesRoute.GET(
        new Request(`http://127.0.0.1/api/entries?patientId=${PAT_A}&orderBy=createdAt&orderDir=asc`),
    ));
    assert.deepEqual(ascRows.map(row => row.id), ['ent-a-1', 'ent-a-2']);

    const paged = await readRows(await entriesRoute.GET(
        new Request(`http://127.0.0.1/api/entries?patientId=${PAT_A}&orderBy=date&orderDir=desc&limit=1&offset=1`),
    ));
    assert.deepEqual(paged.map(row => row.id), ['ent-a-1']);

    const withDeleted = await readRows(await entriesRoute.GET(
        new Request(`http://127.0.0.1/api/entries?patientId=${PAT_A}&includeDeleted=true`),
    ));
    assert.deepEqual(withDeleted.map(row => row.id), ['ent-a-del', 'ent-a-2', 'ent-a-1']);

    const badSort = await entriesRoute.GET(new Request(`http://127.0.0.1/api/entries?patientId=${PAT_A}&orderBy=content`));
    assert.equal(badSort.status, 400);
});

test('observations route isolates patients and hides tombstones unless includeDeleted=true', async () => {
    const rowsA = await readRows(await observationsRoute.GET(new Request(`http://127.0.0.1/api/observations?patientId=${PAT_A}`)));
    assert.deepEqual(rowsA.map(row => row.id), ['obs-a-1']);

    const rowsB = await readRows(await observationsRoute.GET(new Request(`http://127.0.0.1/api/observations?patientId=${PAT_B}`)));
    assert.deepEqual(rowsB.map(row => row.id), ['obs-b-1']);

    const unscoped = await readRows(await observationsRoute.GET(new Request('http://127.0.0.1/api/observations')));
    assert.deepEqual(unscoped.map(row => row.id).sort(), ['obs-a-1', 'obs-b-1']);

    const withDeleted = await readRows(await observationsRoute.GET(
        new Request(`http://127.0.0.1/api/observations?patientId=${PAT_A}&includeDeleted=true`),
    ));
    assert.deepEqual(withDeleted.map(row => row.id), ['obs-a-del', 'obs-a-1']);
});

test('attachments route isolates patients and omits data blob when metadata=true', async () => {
    const metaA = await readRows(await attachmentsRoute.GET(
        new Request(`http://127.0.0.1/api/attachments?patientId=${PAT_A}&metadata=true`),
    ));
    assert.deepEqual(metaA.map(row => row.id), ['att-a-1']);
    assert.equal(metaA.every(row => !('data' in row)), true);

    const metaB = await readRows(await attachmentsRoute.GET(
        new Request(`http://127.0.0.1/api/attachments?patientId=${PAT_B}&metadata=true`),
    ));
    assert.deepEqual(metaB.map(row => row.id), ['att-b-1']);
    assert.equal(metaB.every(row => !('data' in row)), true);

    const fullA = await readRows(await attachmentsRoute.GET(
        new Request(`http://127.0.0.1/api/attachments?patientId=${PAT_A}`),
    ));
    assert.deepEqual(fullA.map(row => row.id), ['att-a-1']);
    assert.deepEqual(fullA.map(row => row.data), ['ENC:syn:blob-a']);
});

test('therapies, checkups, service prescriptions, and prosthetic prescriptions routes isolate patient A from patient B', async () => {
    cookieState.cookies.set('ambulatory_id', AMB_A);
    assert.deepEqual(
        (await readRows(await therapiesRoute.GET(new Request(`http://127.0.0.1/api/therapies?patientId=${PAT_A}`)))).map(row => row.id),
        ['th-a-1'],
    );
    assert.deepEqual(
        (await readRows(await therapiesRoute.GET(new Request(`http://127.0.0.1/api/therapies?patientId=${PAT_B}`)))).map(row => row.id),
        ['th-b-1'],
    );

    assert.deepEqual(
        (await readRows(await checkupsRoute.GET(new Request(`http://127.0.0.1/api/checkups?patientId=${PAT_A}`)))).map(row => row.id),
        ['chk-a-1'],
    );
    assert.deepEqual(
        (await readRows(await checkupsRoute.GET(new Request(`http://127.0.0.1/api/checkups?patientId=${PAT_B}`)))).map(row => row.id),
        ['chk-b-1'],
    );

    assert.deepEqual(
        (await readRows(await servicePrescriptionsRoute.GET(new Request(`http://127.0.0.1/api/service-prescriptions?patientId=${PAT_A}`)))).map(row => row.id),
        ['srv-a-1'],
    );
    assert.deepEqual(
        (await readRows(await servicePrescriptionsRoute.GET(new Request(`http://127.0.0.1/api/service-prescriptions?patientId=${PAT_B}`)))).map(row => row.id),
        ['srv-b-1'],
    );

    assert.deepEqual(
        (await readRows(await prostheticPrescriptionsRoute.GET(new Request(`http://127.0.0.1/api/prosthetic-prescriptions?patientId=${PAT_A}`)))).map(row => row.id),
        ['prs-a-1'],
    );
    assert.deepEqual(
        (await readRows(await prostheticPrescriptionsRoute.GET(new Request(`http://127.0.0.1/api/prosthetic-prescriptions?patientId=${PAT_B}`)))).map(row => row.id),
        ['prs-b-1'],
    );
});
