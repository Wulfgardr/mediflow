import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { storedReadProofs } from './test-fixtures/read-proofs';
import { rotateSqliteArchiveGeneration } from './archive-generation';
import { installNetworkPatientCookieFixture, syntheticNetworkPatientAuthority } from './network-patient-authority-test-fixture';
import { syntheticLoopbackRequest, syntheticWebClientRequest } from './security/loopback-ingress-test-fixture';
import { clearAllSessions } from './security/server-session';

const dataDir = mkdtempSync(join(tmpdir(), 'mediflow-network-collection-revisions-'));
process.env.MEDIFLOW_DATA_DIR = dataDir;
const cookieState = { cookies: new Map<string, string>(), headers: syntheticWebClientRequest('http://127.0.0.1').headers };
const cleanupCookies = installNetworkPatientCookieFixture(dataDir, cookieState);
const { dbServer } = await import('./db-server.ts');
const collection = await import('../app/api/v1/network/patients/route.ts');
test.after(() => { clearAllSessions(); cleanupCookies(); dbServer.$client.close(); rmSync(dataDir, { recursive: true, force: true }); });

const HERE = 'synthetic-collections-here';
const ELSEWHERE = 'synthetic-collections-elsewhere';
const PATIENTS = 'network.replica.readonly-patients';
const COPY = [PATIENTS, 'network.replica.readonly-clinical-diary', 'network.replica.readonly-therapies', 'network.replica.readonly-checkups'];
const run = (statement: string, ...values: unknown[]) => dbServer.$client.prepare(statement).run(...values);
let authority: ReturnType<typeof syntheticNetworkPatientAuthority>;

function reset(capabilities: readonly string[] = COPY, principal: { userId?: string; clientId?: string } = {}) {
    clearAllSessions();
    dbServer.$client.exec('DELETE FROM checkups; DELETE FROM therapies; DELETE FROM entries; DELETE FROM patients_to_ambulatories; DELETE FROM patients; DELETE FROM ambulatories; DELETE FROM users;');
    run("INSERT INTO ambulatories(id, name, is_default) VALUES (?, 'Sede A', 1), (?, 'Sede B', 0)", HERE, ELSEWHERE);
    for (const [id, ambulatoryId] of [['uno', HERE], ['due', HERE], ['altrove', ELSEWHERE]]) {
        run("INSERT INTO patients(id, first_name, last_name, tax_code, version, updated_at, ambulatory_id) VALUES (?, 'N', 'N', ?, 1, 1000, ?)", id, `T-${id}`, ambulatoryId);
        run('INSERT INTO patients_to_ambulatories(patient_id, ambulatory_id) VALUES (?, ?)', id, ambulatoryId);
        run("INSERT INTO entries(id, patient_id, type, title, date, content, version, updated_at) VALUES (?, ?, 'note', 'ENC:t', 1000, 'ENC:c', 1, 1000)", `${id}-nota`, id);
        run("INSERT INTO therapies(id, patient_id, drug_name, dosage, status, start_date, version, updated_at) VALUES (?, ?, 'ENC:f', 'ENC:d', 'legacy', NULL, 1, 1000)", `${id}-terapia`, id);
        run("INSERT INTO checkups(id, patient_id, date, title, status, version, updated_at) VALUES (?, ?, 1000, 'ENC:t', NULL, 1, 1000)", `${id}-controllo`, id);
    }
    authority = syntheticNetworkPatientAuthority(dbServer, HERE, { capabilities, ...principal });
    assert.ok(authority.session);
    cookieState.cookies.set('mediflow_session', authority.session.id);
    cookieState.cookies.set('ambulatory_id', HERE);
}

const get = () => collection.GET(syntheticLoopbackRequest(new URL('http://127.0.0.1/api/v1/network/patients?view=collection-revisions'),
    { headers: new Headers(authority.request.headers) }));

async function revisions(): Promise<Record<string, string>> {
    const response = await get();
    assert.equal(response.status, 200);
    return (await response.json()).collectionRevisions;
}

test('one answer carries a private token per active patient in scope and matches the published contract', async () => {
    reset();
    run("UPDATE patients SET deleted_at = 2000 WHERE id = 'due'");
    const response = await get();
    assert.equal(response.headers.get('cache-control'), 'private, no-store');
    const body = await response.json();
    assert.deepEqual(Object.keys(body.collectionRevisions), ['uno']);
    const loadPackage = createRequire(import.meta.url);
    const spec = loadPackage('js-yaml').load(readFileSync(new URL('../docs/openapi/mediflow-v1.yaml', import.meta.url), 'utf8'));
    const operation = spec.paths['/api/v1/network/patients'].get;
    const Ajv = loadPackage('ajv');
    const validate = new Ajv({ logger: false }).compile({ ...operation.responses[200].content['application/json'].schema, components: spec.components });
    assert.equal(validate(body), true, JSON.stringify(validate.errors));
    assert.equal(validate({ collectionRevisions: { uno: 'invalid' } }), false);
});

test('an archived chart stays in the copy and only its own checkup can change its revision', async () => {
    reset([...COPY, 'network.replica.write-checkups']);
    run("UPDATE patients SET is_archived = 1 WHERE id = 'uno'");
    run("UPDATE checkups SET status = 'pending' WHERE id = 'uno-controllo'");
    const before = await revisions();
    assert.deepEqual(Object.keys(before).sort(), ['due', 'uno']);
    const { PUT } = await import('../app/api/v1/network/patients/[id]/checkups/[checkupId]/route.ts');
    const update = (id: string) => {
        const headers = new Headers(authority.request.headers);
        headers.set('x-mediflow-read-proofs', storedReadProofs(dbServer.$client, 'patients', 'checkups'));
        const request = syntheticLoopbackRequest(new URL('http://127.0.0.1/api/v1/network/patients/' + id + '/checkups/uno-controllo'),
            { method: 'PUT', headers, body: JSON.stringify({ version: 1, status: 'completed' }) });
        return PUT(request, { params: Promise.resolve({ id, checkupId: 'uno-controllo' }) });
    };
    assert.equal((await update('due')).status, 404);
    assert.deepEqual(await revisions(), before);
    assert.equal((await update('uno')).status, 200);
    const after = await revisions();
    assert.notEqual(after.uno, before.uno);
    assert.equal(after.due, before.due);
});

test('only the patient whose diary, therapies or checkups changed receives a new token', async () => {
    reset();
    const changes = [
        ...['entries:uno-nota', 'therapies:uno-terapia', 'checkups:uno-controllo'].flatMap(row => {
            const [table, id] = row.split(':');
            return [`UPDATE ${table} SET version = version + 1, updated_at = 2000 WHERE id = '${id}'`,
                `UPDATE ${table} SET deleted_at = 3000 WHERE id = '${id}'`];
        }),
        "UPDATE therapies SET status = 'active' WHERE id = 'uno-terapia'",
        "UPDATE checkups SET status = 'pending' WHERE id = 'uno-controllo'",
        "DELETE FROM therapies WHERE id = 'uno-terapia'",
        "INSERT INTO checkups(id, patient_id, date, title, version, updated_at) VALUES ('uno-nuovo', 'uno', 1000, 'ENC:t', 1, 1000)",
    ];
    for (const change of changes) {
        const before = await revisions();
        assert.equal(run(change).changes, 1, change);
        const after = await revisions();
        assert.notEqual(after.uno, before.uno, change);
        assert.equal(after.due, before.due, change);
    }
});

test('demographics, other ambulatories and unreadable sections do not move the tokens; a replaced archive moves them all', async () => {
    reset();
    const before = await revisions();
    run("UPDATE patients SET first_name = 'Altro', version = version + 1, updated_at = 2000 WHERE id = 'due'");
    run("UPDATE therapies SET version = version + 1 WHERE id = 'altrove-terapia'");
    assert.deepEqual(await revisions(), before);
    dbServer.transaction(() => rotateSqliteArchiveGeneration(dbServer.$client));
    reset();
    const replaced = await revisions();
    for (const id of ['uno', 'due']) assert.notEqual(replaced[id], before[id]);
    reset(COPY.filter(capability => !capability.endsWith('therapies')));
    const partial = await revisions();
    run("UPDATE therapies SET version = version + 1 WHERE id = 'uno-terapia'");
    assert.deepEqual(await revisions(), partial);
});

test('operators and devices receive separate tokens for the same rows', async () => {
    const received = [];
    for (const principal of [{}, { userId: 'synthetic-collections-operator' }, { clientId: 'synthetic-collections-device' }]) {
        reset(COPY, principal);
        received.push((await revisions()).uno);
    }
    assert.equal(new Set(received).size, 3);
});

test('the tokens require the patient list permission and a current session', async () => {
    reset(COPY.filter(capability => capability !== PATIENTS));
    assert.equal((await get()).status, 403);
    reset();
    clearAllSessions();
    assert.equal((await get()).status, 401);
});
