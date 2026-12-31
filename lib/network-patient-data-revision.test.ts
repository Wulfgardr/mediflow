import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { installNetworkPatientCookieFixture, syntheticNetworkPatientAuthority } from './network-patient-authority-test-fixture';
import { syntheticLoopbackRequest, syntheticWebClientRequest } from './security/loopback-ingress-test-fixture';
import { clearAllSessions } from './security/server-session';
import { rotateSqliteArchiveGeneration } from './archive-generation';

const dataDir = mkdtempSync(join(tmpdir(), 'mediflow-network-data-revision-'));
process.env.MEDIFLOW_DATA_DIR = dataDir;
const cookieState = { cookies: new Map<string, string>(), headers: syntheticWebClientRequest('http://127.0.0.1').headers };
const cleanupCookies = installNetworkPatientCookieFixture(dataDir, cookieState);
const { dbServer } = await import('./db-server.ts');
const collection = await import('../app/api/v1/network/patients/route.ts');
const revisionModule = await import('./network-patient-data-revision.ts');
test.after(() => { clearAllSessions(); cleanupCookies(); dbServer.$client.close(); rmSync(dataDir, { recursive: true, force: true }); });

const A = 'synthetic-revision-a';
const B = 'synthetic-revision-b';
const SECTION_CAPABILITIES = ['network.replica.readonly-clinical-diary', 'network.replica.readonly-therapies',
    'network.replica.readonly-observations', 'network.replica.readonly-checkups', 'network.replica.readonly-documents',
    'network.replica.readonly-prosthetic-prescriptions', 'network.replica.readonly-service-prescriptions'];
const ALL = ['network.replica.readonly-patients', ...SECTION_CAPABILITIES];
const run = (statement: string, ...values: unknown[]) => dbServer.$client.prepare(statement).run(...values);

function seedPatient(id: string, ambulatoryId: string) {
    run("INSERT INTO patients(id, first_name, last_name, tax_code, version, updated_at, ambulatory_id) VALUES (?, 'Sintetico', ?, ?, 1, 1000, ?)",
        id, `Cognome-${id}`, `TAX-${id}`, ambulatoryId);
    run('INSERT INTO patients_to_ambulatories(patient_id, ambulatory_id) VALUES (?, ?)', id, ambulatoryId);
    run("INSERT INTO entries(id, patient_id, type, title, date, content, version, updated_at) VALUES (?, ?, 'note', 'ENC:t', 1000, 'ENC:c', 1, 1000)", `${id}-entry`, id);
    run("INSERT INTO therapies(id, patient_id, drug_name, dosage, status, start_date, version, updated_at) VALUES (?, ?, 'Farmaco', '1 cp', 'active', 1000, 1, 1000)", `${id}-therapy`, id);
    run("INSERT INTO observations(id, patient_id, code_system, code, display, unit_system, unit_code, value, observed_at, version, updated_at) VALUES (?, ?, 'loinc', 'x', 'X', 'ucum', 'mg', '1', 1000, 1, 1000)", `${id}-observation`, id);
    run("INSERT INTO checkups(id, patient_id, date, title, version, updated_at) VALUES (?, ?, 1000, 'Controllo', 1, 1000)", `${id}-checkup`, id);
    run("INSERT INTO attachments(id, patient_id, name, type, size, path, document_source_ref, document_revision, document_freshness_epoch) VALUES (?, ?, 'ENC:n', 'pdf', 10, 'ENC:p', ?, 1, 1)", `${id}-attachment`, id, createHash('sha256').update(id).digest('hex'));
    run("INSERT INTO prosthetic_prescriptions(id, patient_id, prescribed_at, description, version, updated_at) VALUES (?, ?, 1000, 'ENC:d', 1, 1000)", `${id}-prosthetic`, id);
    run("INSERT INTO service_prescriptions(id, patient_id, prescribed_at, service_name, version, updated_at) VALUES (?, ?, 1000, 'ENC:s', 1, 1000)", `${id}-service`, id);
    run("INSERT INTO service_prescription_items(id, patient_id, prescription_id, service_name, version, updated_at) VALUES (?, ?, ?, 'ENC:i', 1, 1000)", `${id}-item`, id, `${id}-service`);
}

function reset(capabilities: readonly string[] = ALL, principal = { userId: 'synthetic-revision-user', clientId: 'synthetic-revision-device' }) {
    clearAllSessions();
    cookieState.cookies.clear();
    dbServer.$client.exec(`DELETE FROM service_prescription_items; DELETE FROM service_prescriptions; DELETE FROM prosthetic_prescriptions;
        DELETE FROM attachments; DELETE FROM checkups; DELETE FROM observations; DELETE FROM therapies; DELETE FROM entry_revisions;
        DELETE FROM entries; DELETE FROM patients_to_ambulatories; DELETE FROM patients; DELETE FROM ambulatories; DELETE FROM users; DELETE FROM settings;`);
    run("INSERT INTO ambulatories(id, name, is_default) VALUES (?, 'Sede A', 1), (?, 'Sede B', 0)", A, B);
    seedPatient('in-1', A);
    seedPatient('in-2', A);
    seedPatient('out-1', B);
    authorize(capabilities, principal);
}

let authority: ReturnType<typeof syntheticNetworkPatientAuthority>;
function authorize(capabilities: readonly string[], principal: { userId: string; clientId: string }) {
    authority = syntheticNetworkPatientAuthority(dbServer, A, { capabilities, ...principal });
    assert.ok(authority.session);
    cookieState.cookies.set('mediflow_session', authority.session.id);
}

function networkGet(path: string, ambulatoryId = A) {
    cookieState.cookies.set('ambulatory_id', ambulatoryId);
    return collection.GET(syntheticLoopbackRequest(new URL(path, 'http://127.0.0.1'), { headers: new Headers(authority.request.headers) }));
}

const fetchRevision = (query = '', ambulatoryId = A) => networkGet(`/api/v1/network/patients?view=revision${query}`, ambulatoryId);

async function revision(query = '', ambulatoryId = A): Promise<string> {
    const response = await fetchRevision(query, ambulatoryId);
    assert.equal(response.status, 200);
    const { dataRevision } = await response.json();
    return dataRevision;
}

async function assertChanges(query: string, mutate: () => void) {
    const before = await revision(query);
    mutate();
    assert.notEqual(await revision(query), before);
}

async function assertUnchanged(query: string, mutate: () => void) {
    const before = await revision(query);
    mutate();
    assert.equal(await revision(query), before);
}

test('the revision view returns only an opaque private fingerprint and leaves the list unchanged', async () => {
    reset();
    const response = await fetchRevision();
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('cache-control'), 'private, no-store');
    const text = await response.text();
    const body = JSON.parse(text);
    assert.deepEqual(Object.keys(body), ['dataRevision']);
    assert.match(String(body.dataRevision), /^[0-9a-f]{64}$/);
    assert.doesNotMatch(text, /Cognome|TAX-|in-1|Sintetico/);
    assert.equal(await revision(), body.dataRevision);

    const list = await networkGet('/api/v1/network/patients');
    assert.equal(list.status, 200);
    const summaries = await list.json();
    assert.deepEqual(summaries.map((patient: { id: string }) => patient.id).sort(), ['in-1', 'in-2']);
    const loadPackage = createRequire(import.meta.url);
    const spec = loadPackage('js-yaml').load(readFileSync(new URL('../docs/openapi/mediflow-v1.yaml', import.meta.url), 'utf8'));
    const operation = spec.paths['/api/v1/network/patients'].get;
    const Ajv = loadPackage('ajv');
    const validate = new Ajv({ logger: false }).compile({
        ...operation.responses[200].content['application/json'].schema, components: spec.components,
    });
    assert.equal(validate(summaries), true, JSON.stringify(validate.errors));
    assert.equal(validate(body), true, JSON.stringify(validate.errors));
    assert.equal(validate({ ...body, patients: summaries }), false);
    assert.equal(validate({ dataRevision: 'invalid' }), false);
    assert.deepEqual(operation.parameters.find((p: { name: string }) => p.name === 'view')?.schema.enum, ['revision', 'collection-revisions']);
    assert.equal(operation.parameters.find((p: { name: string }) => p.name === 'patientId')?.schema.maxLength, 160);
    assert.ok(operation.responses[400]);
});

test('the list fingerprint follows membership, demographics, archive, deletion and restore in scope', async () => {
    reset();
    await assertUnchanged('', () => run("INSERT INTO patients(id, first_name, last_name, tax_code) VALUES ('in-3', 'N', 'N', 'T3')"));
    await assertChanges('', () => run('INSERT INTO patients_to_ambulatories(patient_id, ambulatory_id) VALUES (?, ?)', 'in-3', A));
    await assertChanges('', () => run("UPDATE patients SET first_name = 'Modificato', version = version + 1, updated_at = 2000 WHERE id = 'in-1'"));
    await assertChanges('', () => run("UPDATE patients SET is_archived = 1, version = version + 1, updated_at = 3000 WHERE id = 'in-1'"));
    const beforeDelete = await revision();
    run("UPDATE patients SET deleted_at = 4000, version = version + 1, updated_at = 4000 WHERE id = 'in-2'");
    const deleted = await revision();
    assert.notEqual(deleted, beforeDelete);
    run("UPDATE patients SET deleted_at = NULL, version = version + 1, updated_at = 5000 WHERE id = 'in-2'");
    const restored = await revision();
    assert.notEqual(restored, deleted);
    assert.notEqual(restored, beforeDelete);
    await assertChanges('', () => run('DELETE FROM patients_to_ambulatories WHERE patient_id = ? AND ambulatory_id = ?', 'in-3', A));
});

test('writes outside the scope never move the list fingerprint', async () => {
    reset();
    await assertUnchanged('', () => run("UPDATE patients SET first_name = 'Altro', version = version + 1, updated_at = 2000 WHERE id = 'out-1'"));
    await assertUnchanged('', () => run("UPDATE patients SET deleted_at = 3000, version = version + 1 WHERE id = 'out-1'"));
    await assertUnchanged('', () => run("INSERT INTO patients(id, first_name, last_name, tax_code) VALUES ('out-2', 'N', 'N', 'T')"));
    await assertUnchanged('', () => run('INSERT INTO patients_to_ambulatories(patient_id, ambulatory_id) VALUES (?, ?)', 'out-2', B));
    await assertUnchanged('', () => run("UPDATE entries SET version = version + 1, updated_at = 2000 WHERE patient_id = 'in-1'"));
});

const SECTION_MUTATIONS: readonly [string, string, string][] = [
    ['diario', "UPDATE entries SET content = 'ENC:x', version = version + 1, updated_at = 2000 WHERE id = 'in-1-entry'", "DELETE FROM entries WHERE id = 'in-1-entry'"],
    ['terapia', "UPDATE therapies SET dosage = '2 cp', version = version + 1, updated_at = 2000 WHERE id = 'in-1-therapy'", "DELETE FROM therapies WHERE id = 'in-1-therapy'"],
    ['osservazioni', "UPDATE observations SET value = '2', version = version + 1, updated_at = 2000 WHERE id = 'in-1-observation'", "DELETE FROM observations WHERE id = 'in-1-observation'"],
    ['controlli', "UPDATE checkups SET status = 'completed', version = version + 1, updated_at = 2000 WHERE id = 'in-1-checkup'", "DELETE FROM checkups WHERE id = 'in-1-checkup'"],
    ['documenti', "UPDATE attachments SET document_revision = document_revision + 1, document_freshness_epoch = document_freshness_epoch + 1 WHERE id = 'in-1-attachment'", "DELETE FROM attachments WHERE id = 'in-1-attachment'"],
    ['protesica', "UPDATE prosthetic_prescriptions SET status = 'delivered', version = version + 1, updated_at = 2000 WHERE id = 'in-1-prosthetic'", "DELETE FROM prosthetic_prescriptions WHERE id = 'in-1-prosthetic'"],
    ['prestazioni', "UPDATE service_prescription_items SET status = 'done', version = version + 1, updated_at = 2000 WHERE id = 'in-1-item'", "DELETE FROM service_prescription_items WHERE id = 'in-1-item'"],
];
const sectionUpdate = (name: string) => SECTION_MUTATIONS.find(([label]) => label === name)?.[1] ?? assert.fail(name);

for (const [label, update, remove] of SECTION_MUTATIONS) {
    test(`the selected record fingerprint follows ${label}: update, soft and hard deletion`, async () => {
        reset();
        await assertChanges('&patientId=in-1', () => run(update));
        await assertChanges('&patientId=in-1', () => run(remove));
        await assertUnchanged('&patientId=in-1', () => run(update.replaceAll('in-1-', 'in-2-')));
        await assertUnchanged('', () => run(update.replaceAll('in-1-', 'in-2-').replace('+ 1', '+ 2')));
    });
}

test('soft deletion and return of a diary entry both move the selected record fingerprint', async () => {
    reset();
    const before = await revision('&patientId=in-1');
    run("UPDATE entries SET deleted_at = 2000, version = version + 1, updated_at = 2000 WHERE id = 'in-1-entry'");
    const deleted = await revision('&patientId=in-1');
    run("UPDATE entries SET deleted_at = NULL, version = version + 1, updated_at = 3000 WHERE id = 'in-1-entry'");
    const restored = await revision('&patientId=in-1');
    assert.equal(new Set([before, deleted, restored]).size, 3);
});

test('a record outside the scope is indistinguishable from a missing one and never reflects its writes', async () => {
    reset();
    for (const [, update] of SECTION_MUTATIONS) {
        await assertUnchanged('&patientId=out-1', () => run(update.replaceAll('in-1-', 'out-1-')));
    }
    await assertUnchanged('&patientId=out-1', () => run("UPDATE patients SET first_name = 'Altro', version = version + 1 WHERE id = 'out-1'"));
    await assertUnchanged('&patientId=missing', () => run("UPDATE entries SET version = version + 1 WHERE id = 'out-1-entry'"));
});

test('sections without a granted read category never move the fingerprint', async () => {
    reset(['network.replica.readonly-patients', 'network.replica.readonly-therapies']);
    await assertUnchanged('&patientId=in-1', () => run(sectionUpdate('diario')));
    await assertUnchanged('&patientId=in-1', () => run(sectionUpdate('documenti')));
    await assertChanges('&patientId=in-1', () => run(sectionUpdate('terapia')));
});

test('deleted patients count only for clients that may list the trash', async () => {
    reset();
    run("UPDATE patients SET deleted_at = 2000, version = version + 1 WHERE id = 'in-2'");
    await assertUnchanged('', () => run("UPDATE patients SET version = version + 1, updated_at = 3000 WHERE id = 'in-2'"));
    reset([...ALL, 'network.replica.write-patient-lifecycle']);
    run("UPDATE patients SET deleted_at = 2000, version = version + 1 WHERE id = 'in-2'");
    await assertChanges('', () => run("UPDATE patients SET version = version + 1, updated_at = 3000 WHERE id = 'in-2'"));
    await assertUnchanged('&patientId=in-2', () => run(sectionUpdate('diario').replaceAll('in-1-', 'in-2-')));
});

test('users, devices and ambulatories receive separate fingerprints for the same rows', async () => {
    reset();
    const first = await revision('&patientId=in-1');
    authorize(ALL, { userId: 'synthetic-revision-user', clientId: 'synthetic-revision-device-2' });
    const second = await revision('&patientId=in-1');
    assert.notEqual(second, first);
    run('UPDATE users SET username = ? WHERE id = ?', 'synthetic-first-operator', 'synthetic-revision-user');
    authorize(ALL, { userId: 'synthetic-revision-user-2', clientId: 'synthetic-revision-device-2' });
    assert.notEqual(await revision('&patientId=in-1'), second);
    const otherScope = await revision('', B);
    assert.notEqual(otherScope, await revision('', A));
    const beforeB = await revision('', B);
    run("UPDATE patients SET first_name = 'Modificato', version = version + 1, updated_at = 2000 WHERE id = 'in-1'");
    assert.equal(await revision('', B), beforeB);
});

test('malformed record selectors are rejected before any read', async () => {
    reset();
    assert.equal((await fetchRevision('&patientId=')).status, 400);
    assert.equal((await fetchRevision('&patientId=%20%20')).status, 400);
    assert.equal((await fetchRevision(`&patientId=${'x'.repeat(161)}`)).status, 400);
    assert.equal((await fetchRevision('&patientId=in-1')).status, 200);
});

test('the fingerprint is bound to the archive generation', () => {
    reset();
    const input = { scopeAmbulatoryId: A, patientId: 'in-1', grantedCapabilities: ALL,
        principal: { userId: 'synthetic-revision-user', clientId: 'synthetic-revision-device' } };
    const before = revisionModule.computeNetworkPatientDataRevision(input);
    assert.equal(revisionModule.computeNetworkPatientDataRevision(input), before);
    dbServer.transaction(() => rotateSqliteArchiveGeneration(dbServer.$client));
    assert.notEqual(revisionModule.computeNetworkPatientDataRevision(input), before);
});
