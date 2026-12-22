import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import Database from 'better-sqlite3';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { installNetworkPatientCookieFixture } from '../network-patient-authority-test-fixture';
import { currentArchiveGeneration } from './archive-session-generation';
const load = createRequire(import.meta.url);
const dataDir = mkdtempSync(join(process.env.MEDIFLOW_DATA_DIR!, 'ambulatory-command-'));
process.env.MEDIFLOW_DATA_DIR = dataDir;
const cookieState = { cookies: new Map<string, string>() };
const cleanup = installNetworkPatientCookieFixture(dataDir, cookieState);
const { dbServer, openDbServer } = load('../db-server.ts') as typeof import('../db-server'); openDbServer();
const sql = dbServer.$client;
const history = load('./ambulatory-history.fixture.json') as import('../ambulatory-destructive-command-backup').AmbulatoryCommandRow[];
const { insertAmbulatoryCommandUnion: insertHistory, publicAmbulatoryReceipt } = load('../ambulatory-destructive-command-backup.ts') as typeof import('../ambulatory-destructive-command-backup');
const applied = history.find(row => row.outcome === 'applied')!;
const closedRow = history.find(row => row.outcome === 'closed')!;
test.after(() => { cleanup(); sql.close(); });

function snapshot() {
    return { ambulatory: sql.prepare('SELECT * FROM ambulatories ORDER BY id').all(), patients: sql.prepare('SELECT * FROM patients ORDER BY id').all(),
        memberships: sql.prepare('SELECT * FROM patients_to_ambulatories ORDER BY patient_id, ambulatory_id').all(),
        audit: sql.prepare('SELECT * FROM audit_events ORDER BY rowid').all(), ledger: sql.prepare('SELECT * FROM ambulatory_destructive_commands ORDER BY command_id').all() };
}

test('manual and scheduled serializers retain exact terminals while JSON restore unions postbackup rows without replay', async () => {
    sql.transaction(() => insertHistory(sql, [applied])).immediate();
    const { captureAmbulatoryCommands, readAmbulatoryCommandRows, validateAmbulatoryCommandRows } = await import('../ambulatory-destructive-command-backup');
    const { createEmptyDataset, createBackupArtifact, parseBackupArtifact } = await import('../backup-artifact');
    const { restoreBackupArtifact } = await import('../backup-restore-executor');
    const { serializeBackupArtifact } = await import('../../scripts/run-scheduled-backup.mjs');
    const captured = captureAmbulatoryCommands(sql);
    for (const row of history) assert.doesNotMatch(JSON.stringify(publicAmbulatoryReceipt(row)), /PRIVATE-|auditSnapshots|auditEventId|deviceTokenHash|patientId/);
    const payload = { ...createEmptyDataset(), ambulatoryDestructiveCommands: captured.rows, auditEvents: captured.audits };
    const artifact = await createBackupArtifact(payload);
    const parsed = await parseBackupArtifact(JSON.parse(await serializeBackupArtifact(payload)));
    assert.deepEqual(parsed.payload.ambulatoryDestructiveCommands, artifact.payload.ambulatoryDestructiveCommands);
    sql.transaction(() => insertHistory(sql, [closedRow])).immediate();
    const afterBackup = readAmbulatoryCommandRows(sql);
    const collided = { ...payload, ambulatoryDestructiveCommands: captured.rows.map(row => row.commandId === applied.commandId ? { ...row, deviceTokenHash: 'f'.repeat(64) } : row) };
    const invalid = await createBackupArtifact(collided); let fences = 0;
    const before = snapshot();
    assert.throws(() => restoreBackupArtifact(invalid, () => { fences++; return true; }), /ambulatory command/);
    assert.equal(fences, 0); assert.deepEqual(snapshot(), before);
    restoreBackupArtifact(artifact, () => true);
    assert.deepEqual(readAmbulatoryCommandRows(sql), afterBackup);
    assert.equal(sql.prepare<[], { n: number }>('SELECT count(*) n FROM patients').get()!.n, 0, 'historical applied does not recreate its patient effect');
    assert.notEqual(currentArchiveGeneration(), applied.originalArchiveGeneration);
    validateAmbulatoryCommandRows(readAmbulatoryCommandRows(sql), captureAmbulatoryCommands(sql).audits);
});

for (const [mutation, validationError, blockedReason] of [
    ['result-json', SyntaxError, 'ambulatory_destructive_commands'],
    ['result-shape', /Invalid ambulatory command receipt/, 'ambulatory_destructive_commands'],
    ['snapshots-json', SyntaxError, 'ambulatory_destructive_commands'],
    ['snapshots-shape', /Backup audit collection is invalid/, 'ambulatory_destructive_commands'],
    ['missing-audit', /Ambulatory command audit binding/, 'ambulatory_destructive_commands'],
    ['altered-audit', /Ambulatory command audit binding/, 'therapy_status_commands'],
    ['actor-binding', /Ambulatory command audit binding/, 'therapy_status_commands'],
    ['request-binding', /Ambulatory command audit binding/, 'therapy_status_commands'],
    ['version-binding', /Ambulatory command main audit version/, 'therapy_status_commands'],
] as const) {
    test(`restore rejects applied command ${mutation} before the mutation fence with the archive unchanged`, async () => {
        const { captureAmbulatoryCommands, validateAmbulatoryCommandRows } = await import('../ambulatory-destructive-command-backup');
        const { createEmptyDataset, createBackupArtifact, BackupArtifactError } = await import('../backup-artifact');
        const { restoreBackupArtifact, BackupRestoreBlockedError } = await import('../backup-restore-executor');
        const captured = captureAmbulatoryCommands(sql);
        const original = captured.rows.find(row => row.commandId === applied.commandId); assert.ok(original);
        const payload = { ...createEmptyDataset(), ambulatoryDestructiveCommands: [structuredClone(original)], auditEvents: structuredClone(captured.audits) };
        const artifact = await createBackupArtifact(payload);
        assert.deepEqual(validateAmbulatoryCommandRows(payload.ambulatoryDestructiveCommands, payload.auditEvents), payload.ambulatoryDestructiveCommands);
        const row = payload.ambulatoryDestructiveCommands[0];
        const snapshots = JSON.parse(row.auditSnapshots as string) as typeof payload.auditEvents;
        const main = snapshots.find(audit => audit.eventType === 'ambulatory.cleared'); assert.ok(main);
        const audit = payload.auditEvents.find(audit => audit.eventId === main.eventId); assert.ok(audit);
        if (mutation === 'result-json') row.resultJson = '{';
        else if (mutation === 'result-shape') row.resultJson = JSON.stringify({ ...JSON.parse(row.resultJson as string), targetVersion: 0 });
        else if (mutation === 'snapshots-json') row.auditSnapshots = '[';
        else if (mutation === 'snapshots-shape') row.auditSnapshots = '{}';
        else if (mutation === 'missing-audit') payload.auditEvents = payload.auditEvents.filter(value => value.eventId !== main.eventId);
        else if (mutation === 'altered-audit') audit.occurredAt += 1;
        else {
            if (mutation === 'actor-binding') main.actorRef = audit.actorRef = 'synthetic-other-actor';
            else if (mutation === 'request-binding') main.requestId = audit.requestId = randomUUID();
            else {
                const metadata = JSON.parse(main.redactedMetadata!); metadata.resourceVersion += 1;
                main.redactedMetadata = audit.redactedMetadata = JSON.stringify(metadata);
            }
            row.auditSnapshots = JSON.stringify(snapshots);
        }
        const before = snapshot(), generation = currentArchiveGeneration();
        assert.throws(() => validateAmbulatoryCommandRows(payload.ambulatoryDestructiveCommands, payload.auditEvents), validationError);
        await assert.rejects(createBackupArtifact(payload), error => error instanceof BackupArtifactError
            && error.code === 'invalid-manifest' && error.message === 'Ambulatory command ledger or audit is invalid.');
        let fences = 0;
        assert.throws(() => restoreBackupArtifact({ ...artifact, payload }, () => { fences++; return true; }),
            error => error instanceof BackupRestoreBlockedError && error.reason === blockedReason);
        assert.equal(fences, 0); assert.deepEqual(snapshot(), before); assert.equal(currentArchiveGeneration(), generation);
    });
}

test('raw staged replacement preserves local postbackup ledger and its audits while clinical state comes from the snapshot', async () => {
    const { captureAmbulatoryCommands, preserveAmbulatoryCommands, readAmbulatoryCommandRows } = await import('../ambulatory-destructive-command-backup');
    const { openVersionedSqliteDatabase } = await import('../sqlite-schema-open');
    const { replaceSqliteDatabase, createVerifiedSqliteSnapshotSync } = await import('../sqlite-repair');
    const { rotateSqliteArchiveGeneration } = await import('../archive-generation');
    const root = mkdtempSync(join(dataDir, 'raw-')), source = join(root, 'old.db'), destination = join(root, 'medical.db');
    openVersionedSqliteDatabase(source).close(); createVerifiedSqliteSnapshotSync(sql.name, destination);
    const current = openVersionedSqliteDatabase(destination), captured = captureAmbulatoryCommands(current);
    let installed: Database.Database | undefined;
    try {
        await replaceSqliteDatabase({ sourcePath: source, destPath: destination, connection: current,
            prepareReplacement: staging => { const candidate = openVersionedSqliteDatabase(staging, undefined, { prepareReplacement: true });
                try { candidate.transaction(() => { preserveAmbulatoryCommands(captured, candidate); rotateSqliteArchiveGeneration(candidate); }).immediate(); }
                finally { candidate.close(); } },
            reopenConnection: () => { installed = openVersionedSqliteDatabase(destination); return installed; } });
        assert.deepEqual(readAmbulatoryCommandRows(installed!), captured.rows);
        assert.equal(installed!.prepare<[], { n: number }>('SELECT count(*) n FROM patients').get()!.n, 0);
        captureAmbulatoryCommands(installed!);
    } finally { if (current.open) current.close(); if (installed?.open) installed.close(); }
});

test('raw replacement rejects a divergent terminal before target promotion and preserves the local ledger', async () => {
    const { captureAmbulatoryCommands, preserveAmbulatoryCommands, insertAmbulatoryCommandUnion, readAmbulatoryCommandRows } = await import('../ambulatory-destructive-command-backup');
    const { openVersionedSqliteDatabase } = await import('../sqlite-schema-open');
    const { replaceSqliteDatabase, createVerifiedSqliteSnapshotSync } = await import('../sqlite-repair');
    const { statSync } = await import('node:fs');
    const root = mkdtempSync(join(dataDir, 'raw-collision-')), source = join(root, 'old.db'), destination = join(root, 'medical.db');
    const candidate = openVersionedSqliteDatabase(source), closed = captureAmbulatoryCommands(sql).rows.find(row => row.commandId === closedRow.commandId)!;
    candidate.transaction(() => insertAmbulatoryCommandUnion(candidate, [{ ...closed, deviceTokenHash: 'f'.repeat(64) }])).immediate(); candidate.close();
    createVerifiedSqliteSnapshotSync(sql.name, destination); const beforeInode = statSync(destination).ino;
    const current = openVersionedSqliteDatabase(destination), captured = captureAmbulatoryCommands(current);
    try {
        await assert.rejects(replaceSqliteDatabase({ sourcePath: source, destPath: destination, connection: current,
            reopenConnection: () => { assert.fail('collision must precede promotion and reopen'); },
            prepareReplacement: staging => { const replacement = openVersionedSqliteDatabase(staging, undefined, { prepareReplacement: true });
                try { preserveAmbulatoryCommands(captured, replacement); } finally { replacement.close(); } },
        }), /collision/);
    } finally { if (current.open) current.close(); }
    assert.equal(statSync(destination).ino, beforeInode);
    const after = openVersionedSqliteDatabase(destination);
    try { assert.deepEqual(readAmbulatoryCommandRows(after), captured.rows); captureAmbulatoryCommands(after); } finally { after.close(); }
});
