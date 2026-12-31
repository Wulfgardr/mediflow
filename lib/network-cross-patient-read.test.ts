import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { ambulatories, checkups, entries, patients, patientsToAmbulatories } from './schema';
import { bootstrapMigratedSqlite } from './test-fixtures/sqlite-migrations';

const DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'mediflow-network-cross-patient-read-'));
process.env.MEDIFLOW_DATA_DIR = DATA_DIR;

bootstrapMigratedSqlite(DATA_DIR);

const { dbServer } = await import('./db-server.ts');
const { getNetworkScopedCheckup, listNetworkScopedCheckups, listNetworkScopedCheckupsForAmbulatory } = await import('./network-checkup-read.ts');
const { getNetworkScopedEntry, listNetworkScopedEntries, listNetworkScopedEntriesForAmbulatory } = await import('./network-entry-read.ts');
const { listNetworkScopedPatients } = await import('./network-patient-read.ts');

const IN_SCOPE_AMBULATORY = 'amb-in-scope';
const OTHER_AMBULATORY = 'amb-other';

function resetDatabase(): void {
    dbServer.delete(entries).run();
    dbServer.delete(checkups).run();
    dbServer.delete(patientsToAmbulatories).run();
    dbServer.delete(patients).run();
    dbServer.delete(ambulatories).run();
}

function seedScopedRows(): void {
    dbServer.insert(ambulatories).values([
        { id: IN_SCOPE_AMBULATORY, name: 'Ambulatorio Scope', type: 'live' },
        { id: OTHER_AMBULATORY, name: 'Ambulatorio Altro', type: 'live' },
    ]).run();
    dbServer.insert(patients).values([
        {
            id: 'patient-in-1',
            firstName: 'Uno',
            lastName: 'InScope',
            taxCode: 'ID_TEST_001',
            diagnoses: 'ENC:iv:diagnoses-1',
            version: 1,
        },
        {
            id: 'patient-in-2',
            firstName: 'Due',
            lastName: 'InScope',
            taxCode: 'ID_TEST_006',
            diagnoses: 'ENC:iv:diagnoses-2',
            version: 1,
        },
        {
            id: 'patient-out',
            firstName: 'Tre',
            lastName: 'Outside',
            taxCode: 'ID_TEST_008',
            diagnoses: 'ENC:iv:diagnoses-3',
            version: 1,
        },
    ]).run();
    dbServer.insert(patientsToAmbulatories).values([
        { patientId: 'patient-in-1', ambulatoryId: IN_SCOPE_AMBULATORY },
        { patientId: 'patient-in-2', ambulatoryId: IN_SCOPE_AMBULATORY },
        { patientId: 'patient-out', ambulatoryId: OTHER_AMBULATORY },
    ]).run();
}

const listDiary = async (...input: Parameters<typeof listNetworkScopedEntries>) => listNetworkScopedEntries(...input).rows;

test('cross-patient agenda is ambulatory-scoped, plaintext-filtered, and ascending', async () => {
    resetDatabase();
    seedScopedRows();
    dbServer.insert(checkups).values([
        {
            id: 'checkup-later',
            patientId: 'patient-in-1',
            date: new Date('2026-07-11T10:00:00.000Z'),
            title: 'Controllo',
            notes: 'ENC:iv:notes-later',
            status: 'pending',
            version: 1,
        },
        {
            id: 'checkup-earlier',
            patientId: 'patient-in-2',
            date: new Date('2026-07-10T10:00:00.000Z'),
            title: 'Visita',
            notes: 'ENC:iv:notes-earlier',
            status: 'completed',
            version: 1,
        },
        {
            id: 'checkup-outside-scope',
            patientId: 'patient-out',
            date: new Date('2026-07-09T10:00:00.000Z'),
            title: 'Escluso',
            notes: 'ENC:iv:notes-outside',
            status: 'pending',
            version: 1,
        },
    ]).run();

    const result = await listNetworkScopedCheckupsForAmbulatory(IN_SCOPE_AMBULATORY, {
        status: ['pending', 'completed'],
        limit: 500,
    });

    assert.deepEqual(result.map((item) => item.id), ['checkup-earlier', 'checkup-later']);
    assert.equal(result[0]?.notes, 'ENC:iv:notes-earlier');
    assert.equal(result.some((item) => item.patientId === 'patient-out'), false);
});

test('cross-patient diary preserves tombstones and never returns another ambulatory', async () => {
    resetDatabase();
    seedScopedRows();
    dbServer.insert(entries).values([
        {
            id: 'entry-newer-deleted',
            patientId: 'patient-in-1',
            type: 'note',
            title: 'ENC:iv:title-newer',
            date: new Date('2026-07-11T10:00:00.000Z'),
            content: 'ENC:iv:content-newer',
            metadata: 'ENC:iv:metadata-newer',
            attachments: 'ENC:iv:attachments-newer',
            deletedAt: new Date('2026-07-12T10:00:00.000Z'),
            deletionReason: 'ENC:iv:reason-newer',
            version: 2,
        },
        {
            id: 'entry-older',
            patientId: 'patient-in-2',
            type: 'note',
            title: 'ENC:iv:title-older',
            date: new Date('2026-07-10T10:00:00.000Z'),
            content: 'ENC:iv:content-older',
            version: 1,
        },
        {
            id: 'entry-outside-scope',
            patientId: 'patient-out',
            type: 'note',
            title: 'ENC:iv:title-outside',
            date: new Date('2026-07-12T10:00:00.000Z'),
            content: 'ENC:iv:content-outside',
            version: 1,
        },
    ]).run();

    const result = await listNetworkScopedEntriesForAmbulatory(IN_SCOPE_AMBULATORY, {
        type: 'note',
        limit: 100,
    });

    assert.deepEqual(result.map((item) => item.id), ['entry-newer-deleted', 'entry-older']);
    assert.ok(result[0]?.deletedAt);
    assert.equal(result[0]?.deletionReason, 'ENC:iv:reason-newer');
    assert.equal(result.some((item) => item.patientId === 'patient-out'), false);
});

test('single-patient diary and checkups never return another patient and start from the most recent', async () => {
    resetDatabase();
    seedScopedRows();
    for (const patientId of ['patient-in-1', 'patient-in-2', 'patient-out']) {
        for (const day of [10, 11]) {
            const row = { id: `${patientId}-${day}`, patientId, date: new Date(Date.UTC(2026, 6, day)), title: 'ENC:iv:title' };
            dbServer.insert(entries).values({ ...row, type: 'note', content: 'ENC:iv:content' }).run();
            dbServer.insert(checkups).values({ ...row, status: 'pending' }).run();
        }
    }
    for (const list of [listDiary, listNetworkScopedCheckups]) {
        const own = await list('patient-in-1', IN_SCOPE_AMBULATORY);
        assert.deepEqual(own.map((item) => item.id), ['patient-in-1-11', 'patient-in-1-10']);
        assert.deepEqual(await list('patient-out', IN_SCOPE_AMBULATORY), []);
    }
    const own = listNetworkScopedEntries('patient-in-1', IN_SCOPE_AMBULATORY);
    const page = listNetworkScopedEntries('patient-in-1', IN_SCOPE_AMBULATORY, { limit: 1 });
    assert.deepEqual([page.rows.length, page.total, page.state], [1, 2, own.state]);
    assert.notEqual(listNetworkScopedEntries('patient-in-2', IN_SCOPE_AMBULATORY).state, own.state);
    assert.equal(listNetworkScopedEntries('patient-out', IN_SCOPE_AMBULATORY).total, 0);
    for (const read of [getNetworkScopedEntry, getNetworkScopedCheckup]) {
        assert.equal((await read('patient-in-1', 'patient-in-1-10', IN_SCOPE_AMBULATORY))?.id, 'patient-in-1-10');
        assert.equal(await read('patient-in-1', 'patient-in-2-10', IN_SCOPE_AMBULATORY), null);
        assert.equal(await read('patient-out', 'patient-out-10', IN_SCOPE_AMBULATORY), null);
    }
});

test('archived charts still appear in scoped diary and agenda with dates, type and limit applied', async () => {
    resetDatabase();
    seedScopedRows();
    dbServer.$client.prepare("UPDATE patients SET is_archived = 1 WHERE id = 'patient-in-1'").run();
    const patientId = 'patient-in-1';
    const day = (n: number) => new Date(Date.UTC(2026, 6, n));
    for (const n of [8, 9, 10, 11, 12]) {
        const row = { id: 'row-' + n, patientId, date: day(n), title: 'ENC:iv:title' };
        dbServer.insert(entries).values({ ...row, type: n === 10 ? 'visit' : 'note', content: 'ENC:iv:content' }).run();
        dbServer.insert(checkups).values({ ...row, status: 'pending' }).run();
    }
    const range = { dateFrom: day(9), dateTo: day(11) };
    for (const read of [listNetworkScopedEntriesForAmbulatory.bind(null, IN_SCOPE_AMBULATORY),
        listDiary.bind(null, patientId, IN_SCOPE_AMBULATORY)]) {
        assert.deepEqual((await read({ ...range, type: 'note' })).map(row => row.id), ['row-11', 'row-9']);
        assert.deepEqual((await read({ ...range, limit: 1 })).map(row => row.id), ['row-11']);
    }
    const agenda = await listNetworkScopedCheckupsForAmbulatory(IN_SCOPE_AMBULATORY, range);
    assert.deepEqual(agenda.map(row => row.id), ['row-9', 'row-10', 'row-11']);
    const recent = await listNetworkScopedCheckups(patientId, IN_SCOPE_AMBULATORY, { ...range, limit: 2 });
    assert.deepEqual(recent.map(row => row.id), ['row-11', 'row-10']);
});

test('patient diagnoses are opt-in ciphertext and do not change the default summary', async () => {
    resetDatabase();
    seedScopedRows();

    const defaultResult = await listNetworkScopedPatients(IN_SCOPE_AMBULATORY);
    const includedResult = await listNetworkScopedPatients(IN_SCOPE_AMBULATORY, { includeDiagnoses: true });

    assert.equal(Object.hasOwn(defaultResult[0] ?? {}, 'diagnoses'), false);
    assert.equal(includedResult[0]?.diagnoses?.startsWith('ENC:'), true);
    assert.equal(includedResult.some((item) => item.id === 'patient-out'), false);
});

test('native open loops require patient membership even for empty projections and retain a read receipt', async () => {
    resetDatabase();
    seedScopedRows();
    const { readNetworkPatientOpenLoops } = await import('./service-prescription-write');
    assert.equal(readNetworkPatientOpenLoops('patient-out', IN_SCOPE_AMBULATORY), null);
    assert.equal(readNetworkPatientOpenLoops('patient-in-1', OTHER_AMBULATORY), null);
    assert.equal(readNetworkPatientOpenLoops('unknown', IN_SCOPE_AMBULATORY), null);
    const result = readNetworkPatientOpenLoops('patient-in-1', IN_SCOPE_AMBULATORY)!;
    assert.equal(result.patientId, 'patient-in-1');
    assert.equal(result.ambulatoryId, IN_SCOPE_AMBULATORY);
    assert.equal(result.receipt.operation, 'patient-open-loops.read.v1');
    assert.equal(result.receipt.outcome, 'read');
    assert.equal(result.receipt.itemCount, 0);
    assert.deepEqual(result.groups, []);
    assert.deepEqual(result.standaloneLoops, []);
});
