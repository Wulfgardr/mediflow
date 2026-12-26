import { demoIdentifier } from './fixtures/demo-identifiers.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { bootstrapMigratedSqlite } from './test-fixtures/sqlite-migrations';

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mediflow-fse-validate-'));
bootstrapMigratedSqlite(dataDir);
process.env.MEDIFLOW_DATA_DIR = dataDir;

const [{ dbServer }, schema, { validatePatientExport }] = await Promise.all([
    import('./db-server.ts'),
    import('./schema.ts'),
    import('./fse-validate-patient.ts'),
]);

test('validatePatientExport ignores soft-deleted therapies and observations', async () => {
    const patientId = 'patient-fse-soft-delete';
    const deletedAt = new Date('2026-07-08T09:00:00.000Z');
    dbServer.insert(schema.patients).values({
        id: patientId,
        firstName: 'Xinput',
        lastName: 'Zsample',
        taxCode: demoIdentifier(39),
        version: 1,
    }).run();
    dbServer.insert(schema.therapies).values({
        id: 'therapy-deleted-invalid',
        patientId,
        drugName: '',
        dosage: 'n/a',
        status: 'active',
        startDate: new Date('2026-01-01T00:00:00.000Z'),
        atc: 'BAD',
        deletedAt,
        deletionReason: 'test',
    }).run();
    dbServer.insert(schema.observations).values({
        id: 'observation-deleted-invalid',
        patientId,
        codeSystem: 'SNOMED-CT',
        code: 'invalid',
        display: 'Invalid',
        unitSystem: 'BAD',
        unitCode: 'bad',
        value: 'not numeric',
        observedAt: new Date('2026-01-02T00:00:00.000Z'),
        deletedAt,
        deletionReason: 'test',
    }).run();

    const result = await validatePatientExport(patientId);

    assert.ok(result);
    assert.equal(result.hasErrors, false);
    assert.equal(result.hasWarnings, false);
    assert.equal(result.therapyMedication.total, 0);
    assert.equal(result.observationVitals.total, 0);
});

test('validatePatientExport marks as not ok every active therapy and observation with errors', async () => {
    const patientId = 'patient-fse-invalid';
    dbServer.insert(schema.patients).values({
        id: patientId,
        firstName: 'Prova',
        lastName: 'Neutra',
        taxCode: 'TEST-FSE-INVALID',
        version: 1,
    }).run();
    dbServer.insert(schema.therapies).values({
        id: 'therapy-invalid',
        patientId,
        drugName: '',
        dosage: 'n/a',
        status: 'active',
        startDate: new Date('2026-01-01T00:00:00.000Z'),
        atc: 'BAD',
    }).run();
    dbServer.insert(schema.observations).values({
        id: 'observation-invalid',
        patientId,
        codeSystem: 'SNOMED-CT',
        code: 'invalid',
        display: 'Invalid',
        unitSystem: 'BAD',
        unitCode: 'bad',
        value: 'not numeric',
        observedAt: new Date('2026-01-02T00:00:00.000Z'),
    }).run();

    const result = await validatePatientExport(patientId);

    assert.ok(result);
    assert.equal(result.hasErrors, true);
    for (const summary of [result.therapyMedication, result.observationVitals]) {
        assert.equal(summary.total, 1);
        assert.equal(summary.ok, 0);
        assert.equal(summary.withErrors, 1);
        assert.equal(summary.items[0]?.ok, false);
    }
});

test('validatePatientExport does not state a number when its reference leaves two readings', async () => {
    const patientId = 'patient-fse-two-readings';
    dbServer.insert(schema.patients).values({ id: patientId, firstName: 'Prova', lastName: 'Neutra', taxCode: 'TEST-FSE-TWO-READINGS', version: 1 }).run();
    for (const [id, value] of [['a', '250,000'], ['b', '4.853'], ['c', '250000'], ['d', '7,2']] as const) dbServer.insert(schema.observations).values({
        id: `two-readings-${id}`, patientId, codeSystem: 'LOINC', code: '8867-4', display: 'Misura sintetica', unitSystem: 'UCUM', unitCode: '/min',
        value, refLow: '150000', refHigh: '400000', observedAt: new Date('2026-01-02T00:00:00.000Z'),
    }).run();

    const items = (await validatePatientExport(patientId))?.observationVitals.items ?? [];

    assert.deepEqual(items.map(({ id, errors }) => [id.at(-1), errors.map(({ code }) => code)]).sort(), [['a', ['NUMERIC_REQUIRED']], ['b', ['NUMERIC_REQUIRED']], ['c', []], ['d', []]]);
});
