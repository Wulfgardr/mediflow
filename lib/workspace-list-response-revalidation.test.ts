import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import Database from 'better-sqlite3';
import { and, desc, eq } from 'drizzle-orm';
import type { ServerSession } from './security/server-auth';
import { activePatients } from './patient-lifecycle';
import { patients, patientsToAmbulatories } from './schema';

const dataDir = mkdtempSync(join(process.env.MEDIFLOW_DATA_DIR!, 'workspace-list-'));
process.env.MEDIFLOW_DATA_DIR = dataDir;
process.env.MEDIFLOW_E2E_DISABLE_LEGACY_COPY = '1';
const { workspaceListResponse } = await import('./workspace-list-response.ts');
const { dbServer, openDbServer } = await import('./db-server.ts');
const { currentArchiveGeneration } = await import('./security/archive-session-generation.ts');
test.after(() => { openDbServer().close(); rmSync(dataDir, { recursive: true, force: true }); });

test('an unchanged list answers 304 even after writes to other tables, and every fence still runs first', () => {
    const generation = currentArchiveGeneration();
    const session = (id: string, overrides: Partial<ServerSession> = {}): ServerSession => ({ id, userId: 'synthetic-user',
        username: id, role: 'admin', authChannel: 'native', createdAt: Date.now(), archiveGeneration: generation,
        expiresAt: Date.now() + 60_000, ...overrides });
    let reads = 0;
    const rows = () => { reads++; return [{ id: 'row' }]; };
    const list = (owner: ServerSession, tag?: string | null, path = '/api/patients') => workspaceListResponse(
        new Request('http://localhost' + path, { headers: tag ? { 'If-None-Match': tag } : {} }), owner, dbServer, 'ambulatory', rows);
    const owner = session('native:first');
    const first = list(owner);
    assert.equal(first.status, 200);
    const tag = first.headers.get('ETag');
    assert.ok(tag);
    assert.equal(reads, 1);
    for (let n = 0; n < 3; n++) {
        const hit = list(owner, tag);
        assert.equal(hit.status, 304);
        assert.equal(hit.headers.get('ETag'), tag);
    }
    assert.equal(reads, 1);
    assert.equal(list(session('native:first', { expiresAt: Date.now() - 1 }), tag).status, 401);
    assert.equal(list(session('native:first', { archiveGeneration: 'another-archive' }), tag).status, 401);
    assert.equal(list(session('native:second'), tag).status, 200);
    assert.equal(list(owner, tag, '/api/patients?metadata=true').status, 200);
    assert.equal(reads, 3);
    openDbServer().prepare("INSERT INTO ambulatories(id,name,type) VALUES ('changed','Sede sintetica','live')").run();
    const afterOtherTableWrite = list(owner, tag);
    assert.equal(reads, 4);
    assert.equal(afterOtherTableWrite.status, 304);
    assert.equal(afterOtherTableWrite.headers.get('ETag'), tag);
    assert.equal(list(owner, tag).status, 304);
    assert.equal(reads, 4);
});

function isRowObject(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

async function readJsonRows(response: Response): Promise<Record<string, unknown>[]> {
    const raw: unknown = await response.json();
    assert.ok(Array.isArray(raw));
    assert.ok(raw.every(isRowObject));
    return raw;
}

test('returning to the patient list sends 304 after an entry write, 200 on patient mutations or external writes, and 401 on expired session', async () => {
    const sqlite = openDbServer();
    const generation = currentArchiveGeneration();
    const ownerId = 'native:patients-check';
    const owner = (overrides: Partial<ServerSession> = {}): ServerSession => ({
        id: ownerId, userId: ownerId, username: ownerId, role: 'admin',
        authChannel: 'native', createdAt: Date.now(), archiveGeneration: generation,
        expiresAt: Date.now() + 60_000, ...overrides,
    });
    sqlite.prepare("INSERT INTO ambulatories(id,name,type,is_default) VALUES ('amb-a','Unit A','live',1), ('amb-b','Unit B','live',0)").run();
    const now = Math.floor(Date.now() / 1000);
    sqlite.prepare(
        "INSERT INTO patients(id,first_name,last_name,tax_code,ambulatory_id,is_archived,version,created_at,updated_at) VALUES ('pat-1','Alpha','One','SYNTH00000000001','amb-a',0,1,?,?)",
    ).run(now, now);
    sqlite.prepare("INSERT INTO patients_to_ambulatories(patient_id,ambulatory_id) VALUES ('pat-1','amb-a')").run();

    let reads = 0;
    const readPatients = (tag?: string | null, session = owner(), onRead?: () => void) => workspaceListResponse(
        new Request('http://localhost/api/patients?metadata=true', { headers: tag ? { 'If-None-Match': tag } : {} }),
        session,
        dbServer,
        'amb-a',
        (tx, ambulatoryId) => {
            reads++;
            onRead?.();
            if (!ambulatoryId) return [];
            return tx.select({
                id: patients.id, firstName: patients.firstName, lastName: patients.lastName,
                taxCode: patients.taxCode, isArchived: patients.isArchived, version: patients.version,
            })
                .from(patients)
                .innerJoin(patientsToAmbulatories, eq(patients.id, patientsToAmbulatories.patientId))
                .where(and(eq(patientsToAmbulatories.ambulatoryId, ambulatoryId), activePatients()))
                .orderBy(desc(patients.updatedAt))
                .all();
        },
    );

    const initial = readPatients();
    assert.equal(initial.status, 200);
    let tag = initial.headers.get('ETag');
    assert.ok(tag);
    assert.equal(reads, 1);

    sqlite.prepare(
        "INSERT INTO entries(id,patient_id,type,title,date,content,version,created_at,updated_at) VALUES ('entry-1','pat-1','note','ENC:aa:bb',?,'ENC:cc:dd',1,?,?)",
    ).run(now, now, now);
    const afterNote = readPatients(tag);
    assert.equal(afterNote.status, 304);
    assert.equal(afterNote.headers.get('ETag'), tag);
    assert.equal(reads, 2);
    assert.equal(readPatients(tag).status, 304);
    assert.equal(reads, 2);

    assert.equal(readPatients(tag, owner({ expiresAt: Date.now() - 1 })).status, 401);
    sqlite.prepare(
        "INSERT INTO entries(id,patient_id,type,title,date,content,version,created_at,updated_at) VALUES ('entry-2','pat-1','note','ENC:aa:bb',?,'ENC:cc:dd',1,?,?)",
    ).run(now, now, now);
    assert.equal(readPatients(tag, owner({ expiresAt: Date.now() - 1 })).status, 401);

    let dynamicExpiry = Date.now() + 60_000;
    const expiringDuringRead: ServerSession = { ...owner(), get expiresAt() { return dynamicExpiry; } };
    assert.equal(readPatients(tag, expiringDuringRead, () => { dynamicExpiry = Date.now() - 1; }).status, 401);

    sqlite.prepare("UPDATE patients SET first_name = 'Beta', version = 2 WHERE id = 'pat-1'").run();
    const modified = readPatients(tag);
    assert.equal(modified.status, 200);
    assert.notEqual(modified.headers.get('ETag'), tag);
    assert.equal((await readJsonRows(modified))[0]?.firstName, 'Beta');
    tag = modified.headers.get('ETag');

    sqlite.prepare("UPDATE patients SET is_archived = 1, version = 3 WHERE id = 'pat-1'").run();
    const archived = readPatients(tag);
    assert.equal(archived.status, 200);
    assert.notEqual(archived.headers.get('ETag'), tag);
    assert.equal((await readJsonRows(archived))[0]?.isArchived, true);
    tag = archived.headers.get('ETag');

    sqlite.prepare("UPDATE patients_to_ambulatories SET ambulatory_id = 'amb-b' WHERE patient_id = 'pat-1'").run();
    const moved = readPatients(tag);
    assert.equal(moved.status, 200);
    assert.notEqual(moved.headers.get('ETag'), tag);
    assert.deepEqual(await readJsonRows(moved), []);
    tag = moved.headers.get('ETag');

    const external = new Database(sqlite.name);
    try {
        external.prepare(
            "INSERT INTO patients(id,first_name,last_name,tax_code,ambulatory_id,is_archived,version,created_at,updated_at) VALUES ('pat-2','Gamma','Two','SYNTH00000000002','amb-a',0,1,?,?)",
        ).run(now, now);
        external.prepare("INSERT INTO patients_to_ambulatories(patient_id,ambulatory_id) VALUES ('pat-2','amb-a')").run();
    } finally {
        external.close();
    }
    const fromOtherConnection = readPatients(tag);
    assert.equal(fromOtherConnection.status, 200);
    assert.notEqual(fromOtherConnection.headers.get('ETag'), tag);
    assert.deepEqual((await readJsonRows(fromOtherConnection)).map(row => row.id), ['pat-2']);
});
