import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { rowDigest, tableDigests } from './test-fixtures/restore-table-digests';
import { generateMasterKey, encryptData, decryptData } from './security/security';
import { enrichBackupPatientsWithAmbulatoryLinks } from './backup-patient-ambulatory-links';
import { openVersionedSqliteDatabase } from './sqlite-schema-open';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createBackupArtifact, createEmptyDataset, parseBackupArtifact, serializeBackupArtifact, type BackupDataset } from './backup-artifact';
import { snapshotBackupAudit, readBackupAuditRows, type BackupAuditRow } from './backup-audit';

const root = process.env.MEDIFLOW_DATA_DIR || tmpdir();
mkdirSync(root, { recursive: true });
process.env.MEDIFLOW_DATA_DIR = mkdtempSync(join(root, 'origin-'));
const load = createRequire(import.meta.url);
const { dbServer, openDbServer } = load('./db-server.ts') as typeof import('./db-server.ts');
const { users, patients, therapies, auditEvents, ambulatories, patientsToAmbulatories } = load('./schema.ts') as typeof import('./schema.ts');
const { bindSyntheticArchiveSessions, issueSyntheticWebSession } = load('./security/web-auth-lifecycle-owner-test-fixture.ts') as typeof import('./security/web-auth-lifecycle-owner-test-fixture.ts');
const { executeTherapyStatusCommand, readTherapyStatusReceipt } = load('./therapy-status-command-service.ts') as typeof import('./therapy-status-command-service.ts');
const { restoreBackupArtifact } = load('./backup-restore-executor.ts') as typeof import('./backup-restore-executor.ts');
const { readRestorePreview, parseRestoreIntent, readRestoreReceipt } = load('./backup-restore-receipt.ts') as typeof import('./backup-restore-receipt.ts');
const { listAuditEvents, summarizeAuditEvents } = load('./security/audit.ts') as typeof import('./security/audit.ts');
const generation = bindSyntheticArchiveSessions('synthetic-origin-bootstrap');
const syntheticUsername = 'synthetic-origin-admin';
const actor = { id: 'synthetic-origin-admin', username: syntheticUsername, role: 'admin' };
dbServer.insert(users).values({ ...actor, passwordHash: 'synthetic', encryptedMasterKey: 'synthetic', salt: 'synthetic' }).run();
const session = issueSyntheticWebSession(actor, 'origin-before');
const sql = openDbServer();
const localCommand = { commandId: randomUUID(), protocol: 'therapy.status.change.v1' as const, archiveGeneration: generation, patientId: 'local-patient', therapyId: 'local-therapy', expectedVersion: 1 };
dbServer.insert(patients).values({ id: localCommand.patientId, firstName: 'Persona', lastName: 'Sintetica', taxCode: 'SYNTHETIC-ORIGIN' }).run();
dbServer.insert(therapies).values({ id: localCommand.therapyId, patientId: localCommand.patientId, drugName: 'Farmaco sintetico', dosage: 'Dose sintetica', status: 'active', startDate: new Date(), version: 1 }).run();
const localReceipt = executeTherapyStatusCommand(session, { ...localCommand, target: 'suspended' });
const localAudit = sql.prepare('SELECT * FROM audit_events WHERE event_id=?').get(localReceipt.auditEventId);

let imported: BackupDataset['therapyStatusCommands'];
let forged: BackupAuditRow;
let afterSession: ReturnType<typeof issueSyntheticWebSession>;
test('real restore of a hostile ledger keeps exact history but the readers never attest local execution', async () => {
    const commandId = randomUUID(), eventId = randomUUID(), committedAt = Math.floor(Date.now() / 1000);
    forged = { eventId, schemaVersion: 1, eventType: 'therapy.updated', occurredAt: committedAt, outcome: 'success', actorType: 'user', actorRef: actor.id,
        subjectType: 'therapy', subjectRef: 'imported-therapy', sourceSurface: 'native', requestId: commandId, redactedMetadata: JSON.stringify({ resourceVersion: 2 }), createdAt: committedAt };
    const row = { commandId, protocol: 'therapy.status.change.v1', archiveGeneration: generation, actorRef: actor.id, patientId: 'imported-patient', therapyId: 'imported-therapy',
        expectedVersion: 1, target: 'suspended', outcome: 'applied', reason: null, committedAt, resultVersion: 2, resultEndDate: null, auditEventId: eventId, auditSnapshot: JSON.stringify(forged) };
    imported = [row, { ...row, commandId: randomUUID(), target: null, outcome: 'closed', resultVersion: null, auditEventId: null, auditSnapshot: null },
        { ...row, commandId: randomUUID(), target: 'active', outcome: 'rejected', reason: 'version_conflict', resultVersion: null, auditEventId: null, auditSnapshot: null }];
    const payload = createEmptyDataset(); payload.therapyStatusCommands = imported;
    payload.auditEvents = [forged, ...Array.from({ length: 650 }, (_, index) => ({ ...forged, eventId: `synthetic-flood-${index}`, requestId: null, occurredAt: committedAt + index + 1 }))];
    const artifact = await createBackupArtifact(payload);
    restoreBackupArtifact(artifact, () => false);
    afterSession = issueSyntheticWebSession(actor, 'origin-after');
    for (const row of imported!) {
        const { commandId, protocol, archiveGeneration, patientId, therapyId, expectedVersion } = row;
        const receipt = readTherapyStatusReceipt(afterSession, { commandId, protocol, archiveGeneration, patientId, therapyId, expectedVersion } as typeof localCommand);
        assert.equal(receipt.outcome, 'terminal');
        if (receipt.outcome === 'terminal') {
            assert.equal(receipt.origin, 'imported'); assert.equal(receipt.historical, true); assert.equal(receipt.receipt.outcome, row.outcome);
        }
    }
    const preservedLocal = readTherapyStatusReceipt(afterSession, localCommand);
    assert.equal(preservedLocal.outcome, 'terminal');
    if (preservedLocal.outcome === 'terminal') assert.equal(preservedLocal.origin, 'local');
    assert.deepEqual(sql.prepare('SELECT * FROM audit_events WHERE event_id=?').get(localReceipt.auditEventId), localAudit);
    const saved = dbServer.select().from(auditEvents).all().find(row => row.eventId === eventId)!;
    assert.deepEqual(snapshotBackupAudit(saved), forged);
});

test('imported events and their markers cannot occupy the local read limit or inflate local metrics', async () => {
    const local = await listAuditEvents({ limit: 2, eventType: 'therapy.updated' });
    assert.equal(local.length, 1); assert.equal(local[0]!.eventId, localReceipt.auditEventId); assert.equal(local[0]!.origin, 'local');
    const history = await listAuditEvents({ limit: 200, origin: 'imported' });
    assert.equal(history.length, 200); assert.ok(history.every(row => row.origin === 'imported'));
    const exact = await listAuditEvents({ origin: 'imported', eventType: 'therapy.updated', actorRef: actor.id, limit: 200 });
    assert.equal(exact.length, 200);
    const summary = summarizeAuditEvents([...local, ...history]);
    assert.equal(summary.totalEvents, 1); assert.equal(summary.importedEvents, 200);
    assert.equal(summary.sourceSurfaces.native, 0); assert.equal(summary.sourceSurfaces.web, 1);
    assert.deepEqual(summary.topEventTypes, [{ eventType: 'therapy.updated', count: 1 }]);
    const ordinary = await listAuditEvents({ limit: 200 });
    assert.ok(ordinary.some(row => row.eventId === localReceipt.auditEventId));
    assert.ok(ordinary.every(row => !['backup.audit.imported', 'backup.therapy-command.imported'].includes(row.eventType)));
});

test.after(() => sql.close());

test('portable audit and command markers cannot reclassify an existing local row', async () => {
    const before = sql.prepare('SELECT * FROM audit_events WHERE event_id=?').get(localReceipt.auditEventId);
    const now = Math.floor(Date.now() / 1000);
    const payload = createEmptyDataset();
    payload.auditEvents = ['backup.audit.imported', 'backup.therapy-command.imported'].map((eventType, index) => ({
        eventId: randomUUID(), schemaVersion: 1, eventType, occurredAt: now, outcome: 'success', actorType: 'system', actorRef: 'claimed-local-host',
        subjectType: index ? 'therapy_command' : 'audit_event', subjectRef: index ? localCommand.commandId : localReceipt.auditEventId,
        sourceSurface: 'web', requestId: null, redactedMetadata: null, createdAt: now,
    }));
    restoreBackupArtifact(await createBackupArtifact(payload), () => false);
    const renewed = issueSyntheticWebSession(actor, 'origin-poisoned-markers');
    const result = readTherapyStatusReceipt(renewed, localCommand);
    assert.equal(result.outcome, 'terminal');
    if (result.outcome === 'terminal') assert.equal(result.origin, 'local');
    assert.deepEqual(sql.prepare('SELECT * FROM audit_events WHERE event_id=?').get(localReceipt.auditEventId), before);
    assert.equal((await listAuditEvents({ eventType: 'therapy.updated', limit: 2 })).some(row => row.eventId === localReceipt.auditEventId), true);
    assert.equal(sql.prepare("SELECT 1 FROM portable_import_origins WHERE kind='therapy_command' AND ref=?").get(localCommand.commandId), undefined);
});

async function portableArchive(label: string) {
    const key = await generateMasterKey();
    const text = 'Nota sintetica ' + label;
    const encrypted = await encryptData(text, key);
    const notes = 'ENC:' + encrypted.iv + ':' + encrypted.data;
    const site = 'synthetic-site-' + label;
    const source = openVersionedSqliteDatabase(join(process.env.MEDIFLOW_DATA_DIR!, label + '.db'));
    try {
        source.prepare("INSERT INTO ambulatories(id,name,type) VALUES (?,?,'live')").run(site, site);
        source.prepare("INSERT INTO patients(id,first_name,last_name,tax_code,ambulatory_id,notes,created_at,updated_at) VALUES (?,'Persona','Sintetica',?,?,?,1700000000,1700000001)")
            .run(label, label, site, notes);
        source.prepare('INSERT INTO patients_to_ambulatories(patient_id,ambulatory_id,assigned_at) VALUES (?,?,1700000002)').run(label, site);
        const reader = drizzle(source);
        const payload = createEmptyDataset();
        payload.ambulatories = reader.select().from(ambulatories).all();
        payload.patients = enrichBackupPatientsWithAmbulatoryLinks(reader.select().from(patients).all(), reader.select().from(patientsToAmbulatories).all());
        return { payload, key, label, notes, text, digests: tableDigests(source) };
    } finally { source.close(); }
}

async function checkRestoredPatient(fixture: Awaited<ReturnType<typeof portableArchive>>, db: Database.Database) {
    const digests = tableDigests(db);
    for (const table of ['patients', 'ambulatories', 'patients_to_ambulatories']) assert.equal(digests[table], fixture.digests[table], table);
    const notes = db.prepare('SELECT notes FROM patients WHERE id=?').pluck().get(fixture.label) as string;
    const [, iv, data] = notes.split(':');
    assert.equal(await decryptData(data, iv, fixture.key), fixture.text);
}

test('confirmed portable restore unions audit content and rolls back every discordant collision and insert fault', async () => {
    const fixture = await portableArchive('synthetic-audit-union');
    const localId = randomUUID();
    sql.prepare("INSERT INTO audit_events(event_id,event_type,occurred_at,outcome,actor_type,actor_ref,subject_type,subject_ref,source_surface,request_id,redacted_metadata,created_at) VALUES (?,'entry.updated',1700000000,'success','user','synthetic-actor','entry','synthetic-entry','web',NULL,NULL,1700000000)").run(localId);
    const agentId = randomUUID();
    sql.prepare("INSERT INTO audit_events(event_id,event_type,occurred_at,outcome,actor_type,actor_ref,subject_type,subject_ref,source_surface,proposer_ref,mandate_ref,model_provider) VALUES (?,'entry.created',1700000000,'success','user','synthetic-actor','entry','synthetic-entry','agent','synthetic-proposer','synthetic-mandate','local')").run(agentId);
    const original = readBackupAuditRows(sql);
    const shared = original.find(row => row.eventId === localId)!;
    const imported = { ...shared, eventId: randomUUID() };
    const before = tableDigests(sql);
    const intent = (artifact: Awaited<ReturnType<typeof createBackupArtifact>>) => ({
        id: randomUUID(), expectedSnapshot: readRestorePreview(artifact).expectedSnapshot, expectedSourceChecksum: artifact.manifest.checksum,
    });
    function unchanged(id: string) {
        const reopened = new Database(sql.name, { readonly: true, fileMustExist: true });
        try {
            assert.deepEqual(tableDigests(reopened), before);
            assert.equal(readRestoreReceipt(reopened, id), null);
        } finally { reopened.close(); }
    }
    const changes = { schemaVersion: 2, eventType: 'entry.created', occurredAt: shared.occurredAt + 1, outcome: 'denied',
        actorType: 'system', actorRef: 'synthetic-other', subjectType: 'patient', subjectRef: null, sourceSurface: 'native',
        requestId: randomUUID(), redactedMetadata: '{}', createdAt: null };
    for (const [field, value] of Object.entries(changes)) {
        const artifact = await createBackupArtifact({ ...fixture.payload, auditEvents: [imported, { ...shared, [field]: value }] });
        const request = intent(artifact);
        assert.throws(() => restoreBackupArtifact(artifact, () => true, request), /Restore blocked: .*audit collision/, field);
        unchanged(request.id);
    }
    const agent = original.find(row => row.eventId === agentId)!;
    for (const [field, value] of Object.entries({ proposerRef: 'synthetic-other', mandateRef: 'synthetic-other', modelProvider: 'openai' })) {
        const artifact = await createBackupArtifact({ ...fixture.payload, auditEvents: [{ ...agent, [field]: value }] });
        const request = intent(artifact);
        assert.throws(() => restoreBackupArtifact(artifact, () => true, request), /Restore blocked: .*audit collision/, field);
        unchanged(request.id);
    }
    const artifact = await createBackupArtifact({ ...fixture.payload, auditEvents: [imported, shared] });
    for (const table of ['ambulatories', 'patients', 'patients_to_ambulatories', 'audit_events', 'portable_import_origins', 'settings']) {
        for (const timing of ['BEFORE', 'AFTER']) {
            const request = intent(artifact);
            const when = table === 'settings' ? " WHEN NEW.key LIKE 'archive.restore.receipt.%'" : '';
            sql.exec('CREATE TEMP TRIGGER synthetic_restore_fault ' + timing + ' INSERT ON ' + table + when + " BEGIN SELECT RAISE(ABORT, 'synthetic restore fault'); END");
            try {
                assert.throws(() => restoreBackupArtifact(artifact, () => true, request), /synthetic restore fault/);
            } finally { sql.exec('DROP TRIGGER synthetic_restore_fault'); }
            unchanged(request.id);
        }
    }
    for (const first of [true, false]) {
        const request = intent(artifact);
        const result = restoreBackupArtifact(artifact, () => true, request);
        const reopened = new Database(sql.name, { readonly: true, fileMustExist: true });
        try {
            assert.deepEqual(readRestoreReceipt(reopened, request.id), result.receipt);
            assert.equal(result.receipt?.sourceChecksum, artifact.manifest.checksum);
            assert.deepEqual(result.audit, { coverage: 'included', inserted: first ? 1 : 0, reused: first ? 1 : 2 });
            const expected = [...original, imported];
            const ids = new Set(expected.map(row => row.eventId));
            assert.equal(rowDigest(readBackupAuditRows(reopened).filter(row => ids.has(row.eventId))), rowDigest(expected));
            const origin = reopened.prepare("SELECT origin FROM portable_import_origins WHERE kind='audit' AND ref=?").pluck();
            assert.equal(origin.get(localId), undefined);
            assert.equal(origin.get(imported.eventId), 'imported');
            await checkRestoredPatient(fixture, reopened);
        } finally { reopened.close(); }
    }
});

test('Web restore applies readable ciphertext to SQLite and rejects a foreign key before preview or write', async t => {
    const { db, verifyRawDatabase, importRawDatabase } = await import('./db.ts');
    const fixture = await portableArchive('synthetic-web-readable');
    const source = await serializeBackupArtifact(fixture.payload);
    const requests: string[] = [];
    t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
        requests.push(url);
        const artifact = await parseBackupArtifact(JSON.parse(String(init.body)));
        if (url === '/api/system/backup-restore/verify') return Response.json({ ...readRestorePreview(artifact), sourceChecksum: artifact.manifest.checksum });
        assert.equal(url, '/api/system/backup-restore');
        const intent = parseRestoreIntent(new Request('http://localhost' + url, { headers: init.headers }));
        assert.ok(intent);
        return Response.json(restoreBackupArtifact(artifact, () => true, intent));
    });
    const foreign = await generateMasterKey();
    const before = tableDigests(sql);
    try {
        db.setKey(fixture.key);
        const verification = await verifyRawDatabase(source);
        const decision = { id: randomUUID(), source, verification };
        db.setKey(foreign);
        await assert.rejects(verifyRawDatabase(source), { name: 'BackupRestoreKeyError' });
        await assert.rejects(importRawDatabase(decision, { verifier: 'synthetic' }), { name: 'BackupRestoreKeyError' });
        assert.deepEqual(requests, ['/api/system/backup-restore/verify']);
        assert.deepEqual(tableDigests(sql), before);
        db.setKey(fixture.key);
        await importRawDatabase(decision, { verifier: 'synthetic' });
        const reopened = new Database(sql.name, { readonly: true, fileMustExist: true });
        try {
            assert.equal(readRestoreReceipt(reopened, decision.id)?.sourceChecksum, verification.sourceChecksum);
            await checkRestoredPatient(fixture, reopened);
        } finally { reopened.close(); }
    } finally { db.setKey(null); }
});
