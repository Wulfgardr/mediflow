import { bindSyntheticArchiveSessions, syntheticArchiveRequest } from './security/web-auth-lifecycle-owner-test-fixture';
/* WUL-718 synthetic SQLite and real patient PUT routes; auth seams only. */
import { storedReadProofs } from './test-fixtures/read-proofs';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import test from 'node:test';
import Database from 'better-sqlite3';
import { installNetworkPatientCookieFixture, syntheticNetworkPatientAuthority } from './network-patient-authority-test-fixture';
import { ambulatories, patients, patientsToAmbulatories } from './schema';

const load = createRequire(import.meta.url);
const dataDir = mkdtempSync(join(tmpdir(), 'mediflow-c03-synthetic-'));
process.env.MEDIFLOW_DATA_DIR = dataDir;
const authState = { webAllowed: true, v1Allowed: true };
const authKey = Symbol.for(`mediflow-c03-auth-${dataDir}`);
(globalThis as unknown as Record<symbol, typeof authState>)[authKey] = authState;
const { registerHooks } = load('node:module') as {
    registerHooks: (hooks: { resolve: (specifier: string, context: unknown,
        next: (specifier: string, context: unknown) => { url: string }) => { url: string; shortCircuit?: boolean } }) => { deregister: () => void };
};
const authPath = join(dataDir, 'auth-seam.cjs');
writeFileSync(authPath, `const state=globalThis[Symbol.for(${JSON.stringify(`mediflow-c03-auth-${dataDir}`)})];
exports.requireSession=async()=>state.webAllowed?({id:'synthetic-web',userId:'synthetic-user',role:'admin',authChannel:'web'}):null;
exports.unauthorizedResponse=()=>Response.json({error:'Unauthorized'},{status:401});`, { mode: 0o600 });
const tokenPath = join(dataDir, 'token-seam.cjs');
writeFileSync(tokenPath, `const state=globalThis[Symbol.for(${JSON.stringify(`mediflow-c03-auth-${dataDir}`)})];
exports.requireLocalApiToken=()=>state.v1Allowed?null:Response.json({error:'Unauthorized'},{status:401});
exports.hasValidLocalApiToken=()=>state.v1Allowed;`, { mode: 0o600 });
const hooks = registerHooks({ resolve(specifier, context, next) {
    if (specifier === '@/lib/security/server-auth') return { url: pathToFileURL(authPath).href, shortCircuit: true };
    if (specifier === '@/lib/security/local-api-auth') return { url: pathToFileURL(tokenPath).href, shortCircuit: true };
    return next(specifier, context);
} });
const { dbServer, openDbServer } = load('./db-server.ts') as typeof import('./db-server.ts');
openDbServer();
const archiveGeneration = bindSyntheticArchiveSessions('synthetic-web', 'synthetic-local');
const cleanupCookies = installNetworkPatientCookieFixture(dataDir, { cookies: new Map([['ambulatory_id', 'c03-a']]) });
const web = load('../app/api/patients/[id]/route.ts') as typeof import('../app/api/patients/[id]/route.ts');
const { updateNetworkScopedPatient } = load('./network-patient-write.ts') as typeof import('./network-patient-write.ts');
const sql = new Database(join(dataDir, 'medical.db'));

test.after(() => {
    cleanupCookies();
    sql.close();
    dbServer.$client.close();
    hooks.deregister();
    delete (globalThis as unknown as Record<symbol, typeof authState>)[authKey];
    rmSync(dataDir, { recursive: true, force: true });
});

function reset() {
    authState.webAllowed = true;
    authState.v1Allowed = true;
    sql.exec('DROP TRIGGER IF EXISTS c03_fail_membership');
    dbServer.delete(patientsToAmbulatories).run();
    dbServer.delete(patients).run();
    dbServer.delete(ambulatories).run();
    dbServer.insert(ambulatories).values([
        { id: 'c03-a', name: 'Ambulatorio sintetico A', type: 'live' },
        { id: 'c03-b', name: 'Ambulatorio sintetico B', type: 'live' },
    ]).run();
    dbServer.insert(patients).values({
        id: 'c03-patient', firstName: 'Qax', lastName: 'Sintetica', taxCode: 'C03SYNTHETIC',
        ambulatoryId: 'c03-a', version: 3,
    }).run();
    dbServer.insert(patientsToAmbulatories).values({ patientId: 'c03-patient', ambulatoryId: 'c03-a' }).run();
}

async function put(route: typeof web, body: Record<string, unknown>) {
    return route.PUT(syntheticArchiveRequest(archiveGeneration, 'http://127.0.0.1/api/patients/c03-patient', {
        method: 'PUT', headers: { 'x-mediflow-archive-generation': archiveGeneration, 'content-type': 'application/json',
            'x-mediflow-read-proofs': storedReadProofs(join(dataDir, 'medical.db'), 'patients') }, body: JSON.stringify(body),
    }), { params: Promise.resolve({ id: 'c03-patient' }) });
}

function snapshot() {
    const patient = dbServer.select().from(patients).all()[0];
    const memberships = dbServer.select().from(patientsToAmbulatories).all().map(x => x.ambulatoryId).sort();
    return { firstName: patient?.firstName, version: patient?.version,
        ambulatoryId: patient?.ambulatoryId, memberships };
}

function networkContext(scopeAmbulatoryId = 'c03-a') {
    return { ...syntheticNetworkPatientAuthority(dbServer, scopeAmbulatoryId), patientId: 'c03-patient' };
}

for (const [name, route] of [['web', web]] as const) {
    test(`${name}: failed membership write rolls patient, primary and version back`, async () => {
        reset();
        sql.exec(`CREATE TRIGGER c03_fail_membership BEFORE INSERT ON patients_to_ambulatories
            WHEN NEW.ambulatory_id = 'c03-b' BEGIN SELECT RAISE(FAIL, 'synthetic membership failure'); END`);
        const response = await put(route, { version: 3, firstName: 'Qay', ambulatoryId: 'c03-b' });
        assert.equal(response.status, 500);
        const row = dbServer.select().from(patients).all()[0];
        assert.equal(row.firstName, 'Qax');
        assert.equal(row.version, 3);
        assert.equal(row.ambulatoryId, 'c03-a');
        assert.deepEqual(dbServer.select().from(patientsToAmbulatories).all().map(x => x.ambulatoryId), ['c03-a']);
    });

    test(`${name}: success once, unrelated memberships retained and retry conflicts`, async () => {
        reset();
        const first = await put(route, { version: 3, firstName: 'Qay', ambulatoryId: 'c03-b' });
        assert.equal(first.status, 200);
        assert.deepEqual(snapshot(), { firstName: 'Qay', version: 4, ambulatoryId: 'c03-b', memberships: ['c03-a', 'c03-b'] });
        const retry = await put(route, { version: 3, firstName: 'Xloga', ambulatoryId: 'c03-b' });
        assert.equal(retry.status, 409);
        assert.equal((await retry.json()).code, 'VERSION_CONFLICT');
        assert.deepEqual(snapshot(), { firstName: 'Qay', version: 4, ambulatoryId: 'c03-b', memberships: ['c03-a', 'c03-b'] });
    });

    test(`${name}: explicit null clears primary without deleting memberships`, async () => {
        reset();
        dbServer.insert(patientsToAmbulatories).values({ patientId: 'c03-patient', ambulatoryId: 'c03-b' }).run();
        const response = await put(route, { version: 3, ambulatoryId: null });
        assert.equal(response.status, 200);
        assert.deepEqual(snapshot(), { firstName: 'Qax', version: 4, ambulatoryId: null, memberships: ['c03-a', 'c03-b'] });
    });

    test(`${name}: archived patient can be reactivated without changing sealed fields or memberships`, async () => {
        reset();
        dbServer.insert(patientsToAmbulatories).values({ patientId: 'c03-patient', ambulatoryId: 'c03-b' }).run();
        dbServer.update(patients).set({ isArchived: true, phone: 'ENC:iv:synthetic', archiveReason: 'ENC:iv:reason' }).run();
        const response = await put(route, { version: 3, isArchived: false });
        assert.equal(response.status, 200);
        const row = dbServer.select().from(patients).all()[0];
        assert.equal(row.isArchived, false);
        assert.equal(row.archiveReason, null); // Existing unarchive normalizer semantics.
        assert.equal(row.phone, 'ENC:iv:synthetic');
        assert.deepEqual(snapshot(), { firstName: 'Qax', version: 4, ambulatoryId: 'c03-a', memberships: ['c03-a', 'c03-b'] });
    });

    test(`${name}: denied, missing, deleted, invalid and stale writes have no effect`, async () => {
        reset();
        authState.webAllowed = false;
        assert.equal((await put(route, { version: 3, firstName: 'Denied' })).status, 401);
        authState.webAllowed = true; authState.v1Allowed = true;
        const missing = await route.PUT(syntheticArchiveRequest(archiveGeneration, 'http://127.0.0.1/missing', {
            method: 'PUT', body: JSON.stringify({ version: 3, firstName: 'Missing' }),
        }), { params: Promise.resolve({ id: 'missing' }) });
        assert.equal(missing.status, 404);
        assert.equal((await put(route, { version: 3, birthDate: 'not-a-date' })).status, 400);
        assert.equal((await put(route, { version: 2, firstName: 'Stale' })).status, 409);
        assert.deepEqual(snapshot(), { firstName: 'Qax', version: 3, ambulatoryId: 'c03-a', memberships: ['c03-a'] });
        dbServer.update(patients).set({ deletedAt: new Date() }).run();
        assert.equal((await put(route, { version: 3, firstName: 'Deleted' })).status, 404);
        assert.equal(snapshot().firstName, 'Qax');
    });
}

test('same-version competing Web calls have one winner and one conflict', async () => {
    reset();
    const results = await Promise.all([
        put(web, { version: 3, firstName: 'Primo' }),
        put(web, { version: 3, firstName: 'Secondo' }),
    ]);
    assert.deepEqual(results.map(x => x.status).sort(), [200, 409]);
    assert.equal(snapshot().version, 4);
    assert(['Primo', 'Secondo'].includes(snapshot().firstName ?? ''));
});

test('second SQLite process commits first; immediate transaction reads its version and returns 409', async () => {
    reset();
    const worker = `const Database=require(process.argv[1]);
const db=new Database(process.argv[2]);
db.exec('BEGIN IMMEDIATE');
db.prepare("UPDATE patients SET first_name='Other',version=4 WHERE id='c03-patient'").run();
process.stdout.write('READY\\n');
Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,250);
db.exec('COMMIT');db.close();`;
    const child = spawn(process.execPath, ['-e', worker, load.resolve('better-sqlite3'), join(dataDir, 'medical.db')],
        { stdio: ['ignore', 'pipe', 'pipe'] });
    let stderr = '';
    child.stderr.on('data', chunk => { stderr += String(chunk); });
    try {
        await new Promise<void>((resolve, reject) => {
            child.stdout.once('data', chunk => String(chunk).includes('READY') ? resolve() : reject(new Error(String(chunk))));
            child.once('error', reject);
            child.once('exit', code => reject(new Error(`writer exited before lock signal: ${code} ${stderr}`)));
        });
        const response = await put(web, { version: 3, firstName: 'TooLate' });
        assert.equal(response.status, 409);
        assert.equal((await response.json()).currentVersion, 4);
        assert.deepEqual(snapshot(), { firstName: 'Other', version: 4, ambulatoryId: 'c03-a', memberships: ['c03-a'] });
        if (child.exitCode === null && child.signalCode === null) {
            await new Promise<void>(resolve => child.once('exit', () => resolve()));
        }
        assert.equal(child.exitCode, 0, stderr);
    } finally {
        if (child.exitCode === null && child.signalCode === null) {
            child.kill();
            await new Promise<void>((resolve, reject) => {
                const timer = setTimeout(() => reject(new Error('Synthetic writer did not exit after kill')), 5000);
                child.once('exit', () => { clearTimeout(timer); resolve(); });
            });
        }
    }
});

test('network scope, seal boundary and membership failure retain shared commit semantics', async () => {
    reset();
    assert.equal((await updateNetworkScopedPatient(networkContext('c03-b'), { version: 3, firstName: 'Out' })).status, 403);
    assert.equal((await updateNetworkScopedPatient(networkContext(), { version: 3, notes: 'plaintext' })).status, 400);
    assert.equal((await updateNetworkScopedPatient(networkContext(), { version: 3, ambulatoryId: 'c03-b' })).status, 403);
    assert.deepEqual(snapshot(), { firstName: 'Qax', version: 3, ambulatoryId: 'c03-a', memberships: ['c03-a'] });
    dbServer.insert(patientsToAmbulatories).values({ patientId: 'c03-patient', ambulatoryId: 'c03-b' }).run();
    sql.exec(`CREATE TRIGGER c03_fail_membership BEFORE INSERT ON patients_to_ambulatories
        WHEN NEW.ambulatory_id = 'c03-a' BEGIN SELECT RAISE(FAIL, 'synthetic membership failure'); END`);
    await assert.rejects(updateNetworkScopedPatient(networkContext(), {
        version: 3, firstName: 'WouldPartiallyCommit', ambulatoryId: 'c03-a',
    }), /synthetic membership failure/);
    assert.deepEqual(snapshot(), { firstName: 'Qax', version: 3, ambulatoryId: 'c03-a', memberships: ['c03-a', 'c03-b'] });
    sql.exec('DROP TRIGGER c03_fail_membership');
    const accepted = await updateNetworkScopedPatient(networkContext(), { version: 3, firstName: 'Net', ambulatoryId: 'c03-a' });
    assert.equal(accepted.status, 200);
    assert.equal((await updateNetworkScopedPatient(networkContext(), { version: 3, firstName: 'Retry' })).status, 409);
    assert.deepEqual(snapshot(), { firstName: 'Net', version: 4, ambulatoryId: 'c03-a', memberships: ['c03-a', 'c03-b'] });
});

test('network scoped archived-to-active transition retains sealed fields and all memberships', async () => {
    reset();
    dbServer.insert(patientsToAmbulatories).values({ patientId: 'c03-patient', ambulatoryId: 'c03-b' }).run();
    dbServer.update(patients).set({ isArchived: true, phone: 'ENC:iv:synthetic', archiveReason: 'ENC:iv:reason' }).run();
    const result = await updateNetworkScopedPatient(networkContext(), { version: 3, isArchived: false });
    assert.equal(result.status, 200);
    const row = dbServer.select().from(patients).all()[0];
    assert.equal(row.isArchived, false);
    assert.equal(row.archiveReason, null);
    assert.equal(row.phone, 'ENC:iv:synthetic');
    assert.deepEqual(snapshot(), { firstName: 'Qax', version: 4, ambulatoryId: 'c03-a', memberships: ['c03-a', 'c03-b'] });
});

type StoredPatient = typeof patients.$inferInsert;
const exactBirth: Partial<StoredPatient> = { birthDate: new Date('1950-01-02T00:00:00Z'), birthDatePrecision: 'exact', birthYear: null };
const estimatedBirth: Partial<StoredPatient> = { birthDate: null, birthDatePrecision: 'estimated', birthYear: 1950 };
const noIdentifier: Partial<StoredPatient> = { taxCode: '', identifierType: 'none' };
const passport: Partial<StoredPatient> = { taxCode: 'SYNTHETIC-1', identifierType: 'passport' };
async function recordedFields(stored: Partial<StoredPatient>, sent: Record<string, unknown>): Promise<unknown> {
    reset();
    dbServer.update(patients).set(stored).run();
    const result = await updateNetworkScopedPatient(networkContext(), { version: 3, ...sent });
    assert.equal(result.status, 200, JSON.stringify(result.value));
    const event = sql.prepare<[], { metadata: string }>("SELECT redacted_metadata AS metadata FROM audit_events WHERE subject_ref='c03-patient' ORDER BY rowid DESC LIMIT 1").get();
    return JSON.parse(event?.metadata ?? '{}').changedFields;
}
const phone = 'ENC:iv:synthetic';
for (const [name, stored, sent, expected] of [
    ['native form with only the phone changed', noIdentifier, { firstName: 'Qax', lastName: 'Sintetica', isAdi: false, phone }, ['phone', 'isAdi']],
    ['every identity field resent as stored', { ...passport, ...exactBirth, isArchived: true }, { firstName: 'Qax', lastName: 'Sintetica', taxCode: 'SYNTHETIC-1', identifierType: 'passport',
        birthDate: '1950-01-02T00:00:00.400Z', birthYear: null, birthDatePrecision: 'exact', isArchived: true, phone }, ['phone']],
    ['archive state', noIdentifier, { firstName: 'Qax', isArchived: true }, ['isArchived']],
    ['identifier equal after normalization', { taxCode: 'STP' + '1'.repeat(13), identifierType: 'stp', ...exactBirth }, { taxCode: ' stp' + '1'.repeat(13) + ' ', identifierType: 'stp', phone }, ['phone']],
    ['first name', noIdentifier, { firstName: 'Qay', lastName: 'Sintetica', phone }, ['firstName', 'phone']],
    ['last name', noIdentifier, { firstName: 'Qax', lastName: 'Esempio', phone }, ['lastName', 'phone']],
    ['name differing only by case', noIdentifier, { firstName: 'QAX' }, ['firstName']],
    ['identifier value', { ...passport, ...exactBirth }, { taxCode: 'SYNTHETIC-2', identifierType: 'passport' }, ['taxCode']],
    ['identifier type', { ...passport, ...exactBirth }, { taxCode: 'SYNTHETIC-1', identifierType: 'other' }, ['identifierType']],
    ['identifier type derived by the server', { ...passport, ...exactBirth }, { taxCode: 'STP' + '1'.repeat(13) }, ['taxCode', 'identifierType']],
    ['birth day', { ...noIdentifier, ...exactBirth }, { birthDate: '1950-01-03T00:00:00Z' }, ['birthDate']],
    ['birth year', { ...noIdentifier, ...estimatedBirth }, { birthYear: 1951 }, ['birthYear']],
    ['precision derived for a stored date without one', { ...noIdentifier, ...exactBirth, birthDatePrecision: 'unknown' }, { birthDate: '1950-01-02T00:00:00Z', phone }, ['phone', 'birthDatePrecision']],
    ['exact date replacing an estimated year', { ...noIdentifier, ...estimatedBirth }, { birthDate: '1950-01-02T00:00:00Z', birthYear: null }, ['birthYear', 'birthDate', 'birthDatePrecision']],
] satisfies [string, Partial<StoredPatient>, Record<string, unknown>, string[]][]) {
    test(`audit names the identity fields that differ once stored: ${name}`, async () => {
        assert.deepEqual(await recordedFields(stored, sent), expected);
    });
}

for (const [surface, route] of [['web', web]] as const) {
    test(`${surface}: allergies use real browser encryption, version CAS and atomic redacted audit`, async () => {
        reset();
        const { db } = await import('./db.ts');
        const { decryptData } = await import('./security/security.ts');
        const key = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, true, ['encrypt', 'decrypt']);
        const allergies = [{ substance: 'Amoxicillina sintetica', reaction: 'Orticaria sintetica', severity: 'moderate' }];
        db.setKey(key);
        try {
            const payload = await db.patients.prepareWritePayload({ allergies } as never, true) as Record<string, unknown>;
            assert.match(payload.allergies as string, /^ENC:/);
            const response = await put(route, { version: 3, ...payload });
            assert.equal(response.status, 200);
            const read = await route.GET(new Request('http://127.0.0.1/api/patients/c03-patient'), { params: Promise.resolve({ id: 'c03-patient' }) });
            const detail = await read.json();
            assert.equal(detail.allergies, payload.allergies);
            assert.equal(detail.version, 4);
            const [prefix, iv, ciphertext] = detail.allergies.split(':');
            assert.equal(prefix, 'ENC');
            assert.deepEqual(await decryptData(ciphertext, iv, key), allergies);
            const row = sql.prepare('SELECT allergies,version FROM patients WHERE id=?').get('c03-patient');
            assert.deepEqual(row, { allergies: payload.allergies, version: 4 });
            const audit = sql.prepare("SELECT redacted_metadata FROM audit_events WHERE subject_ref='c03-patient' ORDER BY rowid DESC LIMIT 1").get() as { redacted_metadata: string };
            assert.ok(JSON.parse(audit.redacted_metadata).changedFields.includes('allergies'));
            assert.doesNotMatch(audit.redacted_metadata, /Amoxicillina|Orticaria|ENC:/);
            assert.equal((await put(route, { version: 3, allergies: null })).status, 409);
            assert.deepEqual(sql.prepare('SELECT allergies,version FROM patients WHERE id=?').get('c03-patient'), row);
            sql.exec("CREATE TRIGGER allergy_audit_fault BEFORE INSERT ON audit_events BEGIN SELECT RAISE(FAIL, 'synthetic audit fault'); END");
            try {
                assert.equal((await put(route, { version: 4, allergies: null })).status, 500);
                assert.deepEqual(sql.prepare('SELECT allergies,version FROM patients WHERE id=?').get('c03-patient'), row);
            } finally { sql.exec('DROP TRIGGER allergy_audit_fault'); }
            assert.equal((await put(route, { version: 4, allergies: null })).status, 200);
            assert.deepEqual(sql.prepare('SELECT allergies,version FROM patients WHERE id=?').get('c03-patient'), { allergies: null, version: 5 });
        } finally { db.setKey(null); }
    });
}
