import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';

import { ambulatories, patients, patientsToAmbulatories } from './schema';
import { installNetworkPatientCookieFixture, syntheticNetworkPatientAuthority } from './network-patient-authority-test-fixture';
import { storedReadProofs } from './test-fixtures/read-proofs';

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'mediflow-network-patient-write-'));
process.env.MEDIFLOW_DATA_DIR = DATA_DIR;

function bootstrapDatabase(): void {
    const sqlite = new Database(path.join(DATA_DIR, 'medical.db'));
    try {
        const migrationsDir = path.join(ROOT_DIR, 'drizzle');
        const migrationFiles = fs
            .readdirSync(migrationsDir)
            .filter((file) => file.endsWith('.sql'))
            .sort((left, right) => left.localeCompare(right));
        for (const fileName of migrationFiles) {
            const sql = fs
                .readFileSync(path.join(migrationsDir, fileName), 'utf8')
                .replace(/^-->\s+statement-breakpoint\s*$/gm, '');
            if (sql.trim().length > 0) sqlite.exec(sql);
        }
    } finally {
        sqlite.close();
    }
}

bootstrapDatabase();

const cleanupCookies = installNetworkPatientCookieFixture(DATA_DIR, { cookies: new Map([['ambulatory_id', 'amb-write-scope']]) });
test.after(() => { cleanupCookies(); dbServer.$client.close(); fs.rmSync(DATA_DIR, { recursive: true, force: true }); });
const { dbServer } = await import('./db-server.ts');
const { updateNetworkScopedPatient } = await import('./network-patient-write.ts');
const { createNetworkScopedPatient } = await import('./network-patient-lifecycle.ts');

const SCOPE_AMBULATORY = 'amb-write-scope';
const PATIENT_ID = 'patient-write-1';

function makeContext() {
    const authority = syntheticNetworkPatientAuthority(dbServer, SCOPE_AMBULATORY);
    authority.request.headers.set('x-mediflow-read-proofs', storedReadProofs(dbServer.$client, 'patients'));
    return { ...authority, patientId: PATIENT_ID };
}

function resetDatabase(): void {
    dbServer.delete(patientsToAmbulatories).run();
    dbServer.delete(patients).run();
    dbServer.delete(ambulatories).run();
    dbServer.insert(ambulatories).values([{ id: SCOPE_AMBULATORY, name: 'Ambulatorio Write', type: 'live' }]).run();
    dbServer.insert(patients).values([{
        id: PATIENT_ID,
        firstName: 'Uno',
        lastName: 'Sealed',
        taxCode: 'ID_TEST_002',
        archiveReason: 'ENC:iv:previousreason',
        version: 3,
    }]).run();
    dbServer.insert(patientsToAmbulatories).values([{ patientId: PATIENT_ID, ambulatoryId: SCOPE_AMBULATORY }]).run();
}

test('identità compatibile: writer paired precedente crea SYN senza campi nuovi', async () => {
    resetDatabase();
    const taxCode = `SYN${randomUUID()}`;
    const result = await createNetworkScopedPatient(makeContext(), { firstName: 'Uno', lastName: 'Sintetica', taxCode });
    assert.equal(result.status, 201, JSON.stringify(result.value));
    const row = dbServer.select().from(patients).all().find(patient => patient.taxCode === taxCode);
    assert.ok(row);
    assert.equal(row.identifierType, 'cf');
    const before = dbServer.select().from(patients).all();
    const rejected = await createNetworkScopedPatient(makeContext(), {
        firstName: 'Uno', lastName: 'Sintetica', identifierType: 'cf', taxCode: 'CF_TEST_00000005',
    });
    assert.equal(rejected.status, 400);
    assert.match(String(Reflect.get(rejected.value, 'error')), /Controlla il codice fiscale/);
    assert.deepEqual(dbServer.select().from(patients).all(), before);
});

test('identità compatibile: writer paired preserva CF storico invariato e rifiuta un cambio invalido', async () => {
    resetDatabase();
    dbServer.$client.prepare("UPDATE patients SET tax_code='CF_TEST_00000005', identifier_type='cf' WHERE id=?").run(PATIENT_ID);
    for (const identity of [{}, { identifierType: 'cf', taxCode: 'CF_TEST_00000005' }]) {
        const before = dbServer.select().from(patients).all()[0];
        const result = await updateNetworkScopedPatient(makeContext(), { version: before.version, notes: 'ENC:aXY=:c3ludGhldGlj', ...identity });
        assert.equal(result.status, 200, JSON.stringify(result.value));
        const after = dbServer.select().from(patients).all()[0];
        assert.equal(after.taxCode, before.taxCode);
        assert.equal(after.identifierHistory, before.identifierHistory);
        assert.equal(after.version, before.version + 1);
    }
    const before = dbServer.select().from(patients).all()[0];
    const rejected = await updateNetworkScopedPatient(makeContext(), { version: before.version, identifierType: 'cf', taxCode: 'CF_TEST_00000004' });
    assert.equal(rejected.status, 400);
    assert.match(String(Reflect.get(rejected.value, 'error')), /Controlla il codice fiscale/);
    assert.deepEqual(dbServer.select().from(patients).all()[0], before);
    const legacyValue = `TEST-${randomUUID()}`;
    const updated = await updateNetworkScopedPatient(makeContext(), { version: before.version, taxCode: legacyValue });
    assert.equal(updated.status, 200, JSON.stringify(updated.value));
    const legacy = dbServer.select().from(patients).all()[0];
    assert.equal(legacy.taxCode, legacyValue);
    assert.equal(legacy.identifierType, 'cf');
});

test('network update rejects plaintext sensitive fields', async () => {
    resetDatabase();
    for (const field of [
        'address',
        'phone',
        'caregiver',
        'exemptions',
        'diagnoses',
        'notes',
        'statusReason',
        'archiveReason',
        'archiveNote',
    ]) {
        const body = { version: 3, [field]: 'valore in chiaro' };
        const result = await updateNetworkScopedPatient(makeContext(), body);
        assert.equal(result.status, 400);
        assert.deepEqual(result.value, {
            code: 'ENCRYPTED_FIELD_REQUIRED', field, error: 'Aggiorna MediFlow su questo dispositivo per salvare le modifiche alla scheda.',
        });
    }
    const row = dbServer.select().from(patients).all()[0];
    assert.equal(row.archiveReason, 'ENC:iv:previousreason');
    assert.equal(row.version, 3);
});

test('network update rejects plaintext smuggled behind an ENC: prefix', async () => {
    resetDatabase();
    // The sealed guard must reject values that only look sealed by prefix:
    // raw JSON, free text with spaces, or a missing envelope segment would
    // otherwise land plaintext in a ciphertext-only column.
    const spoofed = [
        'ENC:["patient-id"]',
        'ENC: +39 300 0000001',
        'ENC:onlyonesegment',
        'ENC::',
        'ENC:iv:has-a-hyphen',
    ];
    for (const value of spoofed) {
        const result = await updateNetworkScopedPatient(makeContext(), { version: 3, diagnoses: value });
        assert.equal(result.status, 400, `expected 400 for spoofed value ${value}`);
        assert.deepEqual(result.value, {
            code: 'ENCRYPTED_FIELD_REQUIRED', field: 'diagnoses', error: 'Aggiorna MediFlow su questo dispositivo per salvare le modifiche alla scheda.',
        });
    }
    const row = dbServer.select().from(patients).all()[0];
    assert.equal(row.version, 3);
});

test('network update accepts sealed sensitive fields and null clearing', async () => {
    resetDatabase();
    const sealed = await updateNetworkScopedPatient(makeContext(), {
        version: 3,
        isArchived: true,
        phone: 'ENC:iv:newphone',
        diagnoses: 'ENC:iv:newdiagnoses',
        archiveReason: 'ENC:iv:newreason',
        archiveNote: 'ENC:iv:newnote',
    });
    assert.equal(sealed.status, 200);
    let row = dbServer.select().from(patients).all()[0];
    assert.equal(row.archiveReason, 'ENC:iv:newreason');
    assert.equal(row.archiveNote, 'ENC:iv:newnote');
    assert.equal(row.phone, 'ENC:iv:newphone');
    assert.equal(row.diagnoses, 'ENC:iv:newdiagnoses');
    assert.equal(row.version, 4);

    const cleared = await updateNetworkScopedPatient(makeContext(), {
        version: 4,
        isArchived: false,
        archiveReason: null,
        archiveNote: null,
    });
    assert.equal(cleared.status, 200);
    row = dbServer.select().from(patients).all()[0];
    assert.equal(row.archiveReason, null);
    assert.equal(row.archiveNote, null);
});

test('paired allergies: sealed update, omitted preservation, conflict and rejected plaintext are atomic', async () => {
    resetDatabase();
    const allergies = 'ENC:c3ludGhldGlj:YWxsZXJneQ==';
    const diagnoses = 'ENC:c3ludGhldGlj:ZGlhZ25vc2lz';
    assert.equal((await updateNetworkScopedPatient(makeContext(), { version: 3, allergies, diagnoses })).status, 200);
    let row = dbServer.select().from(patients).all()[0];
    assert.equal(row.allergies, allergies);
    assert.equal(row.version, 4);
    assert.equal((await updateNetworkScopedPatient(makeContext(), { version: 3, allergies: null })).status, 409);
    assert.equal((await updateNetworkScopedPatient(makeContext(), { version: 4, allergies: [{ substance: 'Plaintext' }] })).status, 400);
    assert.deepEqual(dbServer.select().from(patients).all()[0], row);
    assert.equal((await updateNetworkScopedPatient(makeContext(), { version: 4, phone: null, notes: null })).status, 200);
    row = dbServer.select().from(patients).all()[0];
    assert.equal(row.allergies, allergies);
    assert.equal(row?.diagnoses, diagnoses);
    assert.equal((await updateNetworkScopedPatient(makeContext(), { version: 5, allergies: null })).status, 200);
    assert.equal(dbServer.select().from(patients).all()[0].allergies, null);
});
