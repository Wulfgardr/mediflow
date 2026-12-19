import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import type { RequiredAuditContext } from './security/audit';
import { storedReadProofs } from './test-fixtures/read-proofs';

test('diary revisions retain the original author and each correcting operator through restore', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'mediflow-diary-authors-'));
    process.env.MEDIFLOW_DATA_DIR = directory;
    process.env.MEDIFLOW_E2E_DISABLE_LEGACY_COPY = '1';
    const { openDbServer, dbServer } = await import('./db-server');
    const db = openDbServer();
    process.once('exit', () => rmSync(directory, { recursive: true, force: true }));
    const { readSqliteArchiveGeneration } = await import('./archive-generation');
    const { createEntryOperation, updateEntryOperation } = await import('./entry-write-operation');
    const { encryptData, generateMasterKey } = await import('./security/security');
    const archiveGeneration = readSqliteArchiveGeneration(db);
    const audit = (actorRef: string): RequiredAuditContext => ({ actorRef, actorType: 'user', sourceSurface: 'web', flags: [], archiveGeneration });
    const insertOperator = db.prepare("INSERT INTO users(id,username,role,password_hash,encrypted_master_key,salt,display_name) VALUES (?,?,'admin','synthetic','synthetic','synthetic',?)");
    for (const id of ['A', 'B', 'C']) insertOperator.run(id, id, 'Operatore ' + id);
    const patientId = 'synthetic-patient';
    const id = 'synthetic-entry';
    db.prepare("INSERT INTO patients(id,first_name,last_name,tax_code) VALUES (?,'Nome','Sintetico','SYN')").run(patientId);
    const key = await generateMasterKey();
    const text = async (value: string) => {
        const encrypted = await encryptData(value, key);
        return 'ENC:' + encrypted.iv + ':' + encrypted.data;
    };
    const created = createEntryOperation({ mode: 'web', patientId, id, audit: audit('A'), changedFields: ['content'],
        values: { patientId, id, type: 'note', date: new Date('2020-01-01'), title: await text('Titolo'), content: await text('Iniziale') } });
    assert.equal(created.status, 201);
    db.prepare("UPDATE users SET display_name='Nome successivo' WHERE id='A'").run();
    const readAuthor = () => db.prepare('SELECT recorded_by FROM entries WHERE id=?').pluck().get(id);
    const readCorrectors = () => db.prepare('SELECT corrected_by FROM entry_revisions WHERE entry_id=? ORDER BY version').pluck().all(id);
    for (const [version, operator] of [[1, 'B'], [2, 'C']] as const) {
        const request = new Request('http://127.0.0.1/api/entries/' + id, { headers: { 'x-mediflow-read-proofs': storedReadProofs(db, 'entries') } });
        const updated = updateEntryOperation({ mode: 'web', patientId, entryId: id, expectedVersion: version, request,
            values: { content: await text('Rettifica ' + version) }, changedFields: ['content'], audit: audit(operator) });
        assert.equal(updated.status, 200);
        assert.equal(readAuthor(), 'Operatore A');
        assert.deepEqual(readCorrectors(), ['Operatore B', 'Operatore C'].slice(0, version));
    }
    const { patients, entries, entryRevisions, auditEvents } = await import('./schema');
    const { createBackupArtifact, createEmptyDataset } = await import('./backup-artifact');
    const artifact = await createBackupArtifact({ ...createEmptyDataset(), patients: dbServer.select().from(patients).all(),
        entries: dbServer.select().from(entries).all(), entryRevisions: dbServer.select().from(entryRevisions).all(),
        auditEvents: dbServer.select().from(auditEvents).all() });
    const { restoreBackupArtifact } = await import('./backup-restore-executor');
    const { readRestorePreview } = await import('./backup-restore-receipt');
    const { expectedSnapshot } = readRestorePreview(artifact);
    assert.ok(restoreBackupArtifact(artifact, () => true, { id: randomUUID(), expectedSnapshot, expectedSourceChecksum: artifact.manifest.checksum }).receipt);
    assert.equal(readAuthor(), 'Operatore A');
    assert.deepEqual(readCorrectors(), ['Operatore B', 'Operatore C']);
});
