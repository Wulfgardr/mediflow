import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createBackupArtifact, createEmptyDataset } from './backup-artifact';
import type { BackupAuditRow } from './backup-audit';

const root = process.env.MEDIFLOW_DATA_DIR || tmpdir();
mkdirSync(root, { recursive: true });
process.env.MEDIFLOW_DATA_DIR = mkdtempSync(join(root, 'import-events-'));
const load = createRequire(import.meta.url);
const { openDbServer } = load('./db-server.ts') as typeof import('./db-server.ts');
const { restoreBackupArtifact } = load('./backup-restore-executor.ts') as typeof import('./backup-restore-executor.ts');
const { restoreSnapshot } = load('./backup-restore-receipt.ts') as typeof import('./backup-restore-receipt.ts');
const { bindSyntheticArchiveSessions } = load('./security/web-auth-lifecycle-owner-test-fixture.ts') as typeof import('./security/web-auth-lifecycle-owner-test-fixture.ts');

const generation = bindSyntheticArchiveSessions('synthetic-import-events');
const sql = openDbServer();

async function artifact() {
    const commandId = randomUUID(), eventId = randomUUID(), committedAt = Math.floor(Date.now() / 1000);
    const audit: BackupAuditRow = { eventId, schemaVersion: 1, eventType: 'therapy.updated', occurredAt: committedAt, outcome: 'success',
        actorType: 'user', actorRef: 'synthetic-import-actor', subjectType: 'therapy', subjectRef: 'synthetic-therapy', sourceSurface: 'native',
        requestId: commandId, redactedMetadata: JSON.stringify({ resourceVersion: 2 }), createdAt: committedAt };
    const payload = createEmptyDataset();
    payload.therapyStatusCommands = [{ commandId, protocol: 'therapy.status.change.v1', archiveGeneration: generation, actorRef: 'synthetic-import-actor',
        patientId: 'synthetic-patient', therapyId: 'synthetic-therapy', expectedVersion: 1, target: 'suspended', outcome: 'applied', reason: null,
        committedAt, resultVersion: 2, resultEndDate: null, auditEventId: eventId, auditSnapshot: JSON.stringify(audit) }];
    payload.auditEvents = [audit];
    return createBackupArtifact(payload);
}

function tables() {
    const names = (sql.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all() as { name: string }[]).map(row => row.name);
    return Object.fromEntries(names.map(name => [name, sql.prepare(`SELECT * FROM "${name}"`).all()
        .map(row => JSON.stringify(row)).sort()]));
}

for (const eventType of ['backup.portable.imported', 'backup.therapy-command.imported', 'backup.audit.imported']) {
    test(`restore rolls back without a receipt when ${eventType} writes no row`, async () => {
        const restored = await artifact();
        sql.exec(`CREATE TRIGGER synthetic_ignored_import_event BEFORE INSERT ON audit_events WHEN NEW.event_type = '${eventType}' BEGIN SELECT RAISE(IGNORE); END`);
        try {
            const before = tables();
            const intent = { id: randomUUID(), expectedSnapshot: restoreSnapshot(sql) };
            assert.throws(() => restoreBackupArtifact(restored, () => false, intent), /import event insertion did not persist/u);
            assert.deepEqual(tables(), before);
        } finally { sql.exec('DROP TRIGGER synthetic_ignored_import_event'); }
    });
}

function importEvents() {
    return Object.fromEntries((sql.prepare(`SELECT event_type, COUNT(*) AS n FROM audit_events
        WHERE event_type LIKE 'backup.%.imported' GROUP BY event_type`).all() as { event_type: string; n: number }[]).map(row => [row.event_type, row.n]));
}

test('restore writes every import event and its receipt when each insertion persists', async () => {
    const restored = await artifact();
    const before = importEvents();
    const intent = { id: randomUUID(), expectedSnapshot: restoreSnapshot(sql) };
    const result = restoreBackupArtifact(restored, () => false, intent);
    assert.ok(result.receipt);
    const after = importEvents();
    assert.deepEqual(Object.fromEntries(Object.keys(after).map(type => [type, after[type]! - (before[type] ?? 0)])),
        { 'backup.audit.imported': 1, 'backup.portable.imported': 1, 'backup.therapy-command.imported': 1 });
});
