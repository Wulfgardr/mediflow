import { removeVisitColumnsFromFixture } from './visit-schema.test-support.ts';
import { openLegacyDiaryRevision, prepareLegacyRevisionProtection } from './diary-revision-envelope';
import { sealPreviousDiaryText } from './diary-revision-legacy-write';
import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { rowDigest, tableDigests } from './test-fixtures/restore-table-digests';
import { recoverSqliteSwapArtifacts } from './sqlite-repair';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import Database from 'better-sqlite3';
import { openVersionedSqliteDatabase, CURRENT_SQLITE_SCHEMA_VERSION } from './sqlite-schema-open';
import { readTerritorialPacks, requireTerritorialPack, commitTerritorialPackTransition } from './territorial-pack-store';
import { TERRITORIAL_PACK_SCHEMA } from './territorial-packs';
import { readSqliteArchiveGeneration } from './archive-generation';
import { recordWebAgentLifecycle } from './test-fixtures/web-agent-lifecycle';
import { ACCOUNT_RESET_RECEIPT_PREFIX } from './backup-restore-receipt-contract';
import { openAdmittedSqlite } from './sqlite-maintenance-admission.mjs';
import { createRecoverySnapshot, restoreRecoveryBackup } from './recovery-backup-server';
import { RETIRED_FEATURE_TABLES_SQL } from './ambulatory-destructive-command-recovery-schema';
import { encryptRecoveryBackup, decryptRecoveryBackup, parseRecoveryKit, type RecoveryKit } from './recovery-backup';
import { generateMasterKey, encryptData, decryptData } from './security/security';
import { parseNetworkPairingState } from './network-pairing-model';
import { authenticatePairedClientRequest } from './network-paired-client-auth';
import { createUnlockWrapping, createRecoveryWrapping, hashAccessVerifier, openRecoveryWrapping, openUnlockWrapping, deriveUnlockMaterial } from './security/unlock-credential';

const digest = (value: string | Uint8Array) => createHash('sha256').update(value).digest('hex');
const actor = '11111111-1111-4111-8111-111111111111';
const syntheticAccount = 'synthetic-admin';
const review = `review_${'a'.repeat(32)}`;
const event = `event_${'b'.repeat(32)}`;
const command = { action: 'accept', expectedRevision: 1, idempotencyKey: `idem_${'a'.repeat(16)}`,
    gestureProof: `gesture_${'a'.repeat(32)}`, uncertaintyAcknowledged: true };
const commandDigest = digest(JSON.stringify(['accept', 1, true, digest(command.gestureProof), actor]));
const quote = (name: string) => '"' + name.replaceAll('"', '""') + '"';
function contents(db: Database.Database) {
    const names = db.prepare("SELECT name FROM sqlite_schema WHERE type = 'table' AND name NOT GLOB 'sqlite_*' ORDER BY name").all() as { name: string }[];
    return Object.fromEntries(names.filter(({ name }) => !['archive_generation', 'archive_session_generations'].includes(name))
        .map(({ name }) => [name, db.prepare(`SELECT * FROM ${quote(name)}`).all()]));
}
function expectedVisitUpgrade(db: Database.Database) {
    const expected = contents(db);
    for (const [table, column] of [['patients', 'exemption_details'], ['entries', 'source_entry_id'],
        ['therapies', 'source_entry_id'], ['prosthetic_prescriptions', 'source_entry_id']]) {
        expected[table] = expected[table].map(row => ({ ...(row as Record<string, unknown>), [column]: null }));
    }
    return expected;
}
function migratedPatientRows(rows: unknown) {
    return (rows as Record<string, unknown>[]).map(row => ({ ...row, identifier_type: 'cf',
        birth_date_precision: row.birth_date == null ? 'unknown' : 'exact', birth_year: null, identifier_history: '[]', allergies: null }));
}
async function fixture(paddingBytes = 0) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mediflow-recovery-'));
    const sourceDir = path.join(root, 'source'); const targetDir = path.join(root, 'target');
    fs.mkdirSync(sourceDir); fs.mkdirSync(targetDir);
    const source = path.join(sourceDir, 'medical.db'); const destination = path.join(targetDir, 'medical.db');
    const db = openVersionedSqliteDatabase(source);
    const key = await generateMasterKey();
    const wrapping = await createUnlockWrapping(key, 'passphrase sintetica di recupero');
    const recovery = await createRecoveryWrapping(key);
    const kit: RecoveryKit = parseRecoveryKit(JSON.stringify({ schemaVersion: 'mediflow.recovery-kit.v1', username: syntheticAccount,
        wrappedMasterKey: recovery.wrappedMasterKey, salt: recovery.salt }));
    db.prepare(`INSERT INTO users(id, username, role, password_hash, encrypted_master_key, salt, unlock_verifier_hash,
        recovery_wrapped_master_key, recovery_salt, recovery_verifier_hash) VALUES (?, ?, 'admin', 'synthetic-confirmation-hash', ?, ?, ?, ?, ?, ?)`)
        .run(actor, kit.username, wrapping.encryptedMasterKey, wrapping.salt, await hashAccessVerifier(wrapping.verifier),
            recovery.wrappedMasterKey, recovery.salt, await hashAccessVerifier(recovery.verifier));
    const sealed = await encryptData('nota clinica sintetica recuperabile', key);
    db.prepare(`INSERT INTO patients (id, first_name, last_name, tax_code, notes, deleted_at, version)
        VALUES ('synthetic-patient', 'Synthetic', 'Recovery', 'SYNTHETIC-RECOVERY', ?, 1783000000, 9)`).run(`ENC:${sealed.iv}:${sealed.data}`);
    db.prepare("INSERT INTO entries(id,patient_id,type,date,content) VALUES ('synthetic-entry','synthetic-patient','note',1783000000,?)").run(`ENC:${sealed.iv}:${sealed.data}`);
    db.prepare("INSERT INTO patient_retired_ids(id) VALUES ('synthetic-retired')").run();
    db.prepare("INSERT INTO patient_duplicate_intents(id) VALUES ('synthetic-consumed-intent')").run();
    db.prepare('INSERT INTO audit_events(event_id,event_type,occurred_at,outcome,actor_type,actor_ref,subject_type,subject_ref,source_surface,redacted_metadata) VALUES (?, ?, 1783000000, ?, ?, ?, ?, ?, ?, ?)')
        .run(event, 'ai.review.accepted', 'success', 'user', actor, 'ai_review', review, 'api', JSON.stringify({ flags: ['accept', 'accepted', `digest_${commandDigest}`], resourceVersion: 2 }));
    db.prepare('INSERT INTO archive_session_generations VALUES (?, ?, ?)').run(digest('synthetic-old-session'), readSqliteArchiveGeneration(db), Date.now() + 60000);
    const pairing = JSON.stringify({ archiveGeneration: readSqliteArchiveGeneration(db), intents: [], clients: [{
        clientId: 'synthetic-paired-client', deviceName: 'Synthetic device', clientPlatform: 'ios', appVersion: null,
        grantedCapabilities: ['network.replica.readonly-patients'], pairedAt: '2026-10-11T00:00:00.000Z', lastSeenAt: null,
        sourceIntentId: 'synthetic-intent', tokenHash: digest('synthetic-paired-token'),
    }] });
    assert.ok(authenticatePairedClientRequest(new Request('http://localhost/api/v1/network/patients', { headers: {
        'x-mediflow-paired-client-id': 'synthetic-paired-client', 'x-mediflow-paired-client-token': 'synthetic-paired-token',
    } }), parseNetworkPairingState(pairing).clients));
    db.prepare('INSERT INTO settings(key,value) VALUES (?,?)').run('network.pairing.state', pairing);
    // Extra tables are intentionally not registered anywhere: a physical backup must preserve them too.
    db.exec("CREATE TABLE synthetic_extension (value TEXT); INSERT INTO synthetic_extension VALUES ('unknown table preserved')");
    if (paddingBytes) {
        db.exec('CREATE TABLE synthetic_padding (value BLOB)');
        db.prepare('INSERT INTO synthetic_padding VALUES (zeroblob(?))').run(paddingBytes);
    }
    db.pragma('wal_autocheckpoint = 0');
    db.prepare("INSERT INTO settings(key,value) VALUES ('synthetic-wal-only','must survive')").run();
    const statusCommand = '21111111-1111-4111-8111-111111111111';
    const statusAudit = { eventId: '31111111-1111-4111-8111-111111111111', schemaVersion: 1, eventType: 'therapy.updated',
        occurredAt: 1783000000, outcome: 'success', actorType: 'user', actorRef: actor, subjectType: 'therapy', subjectRef: 'synthetic-historical-therapy',
        sourceSurface: 'web', requestId: statusCommand, redactedMetadata: JSON.stringify({ changedFields: ['status', 'endDate'], resourceVersion: 2 }), createdAt: 1783000000 };
    db.prepare('INSERT INTO audit_events (event_id,schema_version,event_type,occurred_at,outcome,actor_type,actor_ref,subject_type,subject_ref,source_surface,request_id,redacted_metadata,created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)').run(...Object.values(statusAudit));
    db.prepare(`INSERT INTO therapy_status_commands VALUES (?, 'therapy.status.change.v1', ?, ?, 'synthetic-patient', 'synthetic-historical-therapy', 1,
        'completed', 'applied', NULL, 1783000000, 2, 1783000000, ?, ?)`).run(statusCommand, readSqliteArchiveGeneration(db), actor, statusAudit.eventId, JSON.stringify(statusAudit));
    db.prepare(`INSERT INTO therapy_status_commands VALUES ('41111111-1111-4111-8111-111111111111', 'therapy.status.change.v1', ?, ?, 'synthetic-patient',
        'synthetic-unreceived-therapy', 1, NULL, 'closed', NULL, 1783000000, NULL, NULL, NULL, NULL)`).run(readSqliteArchiveGeneration(db), actor);
    const ambulatoryAudit = { eventId: '61111111-1111-4111-8111-111111111111', schemaVersion: 1, eventType: 'ambulatory.cleared',
        occurredAt: 1783000000, outcome: 'success', actorType: 'user', actorRef: actor, subjectType: 'ambulatory', subjectRef: 'synthetic-historical-ambulatory',
        sourceSurface: 'web', requestId: '51111111-1111-4111-8111-111111111111', redactedMetadata: JSON.stringify({ resourceVersion: 2 }), createdAt: 1783000000 };
    db.prepare('INSERT INTO audit_events (event_id,schema_version,event_type,occurred_at,outcome,actor_type,actor_ref,subject_type,subject_ref,source_surface,request_id,redacted_metadata,created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)').run(...Object.values(ambulatoryAudit));
    const insertAmbulatory = db.prepare(`INSERT INTO ambulatory_destructive_commands VALUES (?, 'ambulatory.destructive.v1', 'ambulatory.clear-test.v1', ?,
        'synthetic-original-scope', 'synthetic-historical-ambulatory', 1, ?, ?, 'synthetic-paired-client', 'ios', ?, ?, ?, 1783000000, ?, ?)`);
    const result = JSON.stringify({ targetVersion: 2, affectedAmbulatories: [{ id: 'synthetic-historical-ambulatory', version: 2 }],
        clear: { tombstonedPatients: 0, unlinkedPatients: 0, preservedLivePatients: 0, removedMembershipRows: 0 } });
    insertAmbulatory.run(ambulatoryAudit.requestId, readSqliteArchiveGeneration(db), 'a'.repeat(64), actor, digest('synthetic-paired-token'), 'applied', null, result, JSON.stringify([ambulatoryAudit]));
    insertAmbulatory.run('71111111-1111-4111-8111-111111111111', readSqliteArchiveGeneration(db), 'b'.repeat(64), actor, digest('synthetic-paired-token'), 'closed', null, null, null);
    insertAmbulatory.run('81111111-1111-4111-8111-111111111111', readSqliteArchiveGeneration(db), 'c'.repeat(64), actor, digest('synthetic-paired-token'), 'rejected', 'plan_changed', null, null);
    db.prepare("INSERT INTO audit_events(event_id,event_type,occurred_at,outcome,actor_type,actor_ref,subject_type,subject_ref,source_surface) VALUES ('synthetic-import-root','backup.portable.imported',1783000001,'success','system','synthetic-host','backup','synthetic-checksum','web')").run();
    db.prepare("INSERT INTO portable_import_origins(kind,ref,import_event_id) VALUES ('audit',?,'synthetic-import-root')").run(event);
    const snapshot = createRecoverySnapshot(db, actor);
    const resident = await crypto.subtle.importKey('raw', await crypto.subtle.exportKey('raw', key), 'AES-GCM', false, ['encrypt', 'decrypt']);
    const artifact = await encryptRecoveryBackup(snapshot, resident);
    return { root, source, targetDir, destination, db, key: resident, kit, recoveryKey: recovery.recoveryKey, snapshot, artifact,
        restore: (changes: Partial<Parameters<typeof restoreRecoveryBackup>[0]> = {}) => restoreRecoveryBackup({ artifact, kit,
            recoveryKey: recovery.recoveryKey, destination, ...changes }),
        cleanup: () => { if (db.open) db.close(); fs.rmSync(root, { recursive: true, force: true }); } };
}

test('an archive above the former 256 MiB limit encrypts and restores through the full boundary', async () => {
    const padding = 257 * 1024 * 1024;
    const f = await fixture(padding);
    try {
        assert.ok(f.snapshot.length > 256 * 1024 * 1024);
        f.db.close();
        await f.restore();
        const restored = openVersionedSqliteDatabase(f.destination);
        try {
            assert.equal(restored.prepare('SELECT length(value) FROM synthetic_padding').pluck().get(), padding);
            assert.equal(restored.prepare('SELECT hex(substr(value, 1, 16)) FROM synthetic_padding').pluck().get(), '00'.repeat(16));
            const encrypted = restored.prepare('SELECT notes FROM patients').pluck().get() as string;
            const [, iv, ciphertext] = encrypted.split(':');
            assert.equal(await decryptData(ciphertext, iv, f.key), 'nota clinica sintetica recuperabile');
            assert.equal(restored.pragma('integrity_check', { simple: true }), 'ok');
        } finally { restored.close(); }
    } finally { f.cleanup(); }
});

test('encrypted recovery preserves a reported therapy without inventing a start', async () => {
    const f = await fixture();
    try {
        f.db.exec(`INSERT INTO therapies(id,patient_id,drug_name,dosage,status,start_date,report_source,reported_on)
            VALUES('reported','synthetic-patient','Synthetic','Synthetic','active',NULL,'patient','2026-02-01')`);
        const artifact = await encryptRecoveryBackup(createRecoverySnapshot(f.db, actor), f.key);
        await f.restore({ artifact });
        const restored = openVersionedSqliteDatabase(f.destination);
        try {
            assert.deepEqual(restored.prepare("SELECT start_date,report_source,reported_on FROM therapies WHERE id='reported'").get(),
                { start_date: null, report_source: 'patient', reported_on: '2026-02-01' });
        } finally { restored.close(); }
    } finally { f.cleanup(); }
});

test('encrypted recovery backup restores the original Web agent lifecycle rows', async () => {
    const f = await fixture();
    try {
        recordWebAgentLifecycle(f.db, actor);
        const query = "SELECT * FROM audit_events WHERE source_surface='web' AND proposer_ref IS NOT NULL ORDER BY event_type";
        const expected = f.db.prepare(query).all() as { event_type: string }[];
        assert.deepEqual(expected.map(row => row.event_type), ['agent.client.registered', 'agent.client.revoked', 'agent.mandate.renewed', 'agent.mandate.renewed']);
        const artifact = await encryptRecoveryBackup(createRecoverySnapshot(f.db, actor), f.key);
        await f.restore({ artifact });
        const restored = openVersionedSqliteDatabase(f.destination);
        try {
            assert.deepEqual(restored.prepare(query).all(), expected);
        } finally { restored.close(); }
    } finally { f.cleanup(); }
});

test('complete encrypted snapshot recovers keys, all tables and replay history into an empty archive', async () => {
    const f = await fixture();
    try {
        assert.equal(Buffer.from(f.artifact).includes(Buffer.from('SYNTHETIC-RECOVERY')), false);
        assert.deepEqual(await decryptRecoveryBackup(f.artifact, f.key), new Uint8Array(f.snapshot));
        const original = contents(f.db); const generation = readSqliteArchiveGeneration(f.db);
        const result = await f.restore();
        assert.notEqual(result.archiveGeneration, generation);
        const restored = openVersionedSqliteDatabase(f.destination);
        try {
            const actual = contents(restored);
            const settings = actual.settings as { key: string; value: string }[];
            assert.deepEqual(settings.filter(row => row.key !== 'territorial.packs'), original.settings);
            assert.deepEqual(readTerritorialPacks(restored), { schemaVersion: TERRITORIAL_PACK_SCHEMA, preset: 'core', revision: 1, status: 'ready' });
            const audits = actual.audit_events as Record<string, unknown>[];
            assert.deepEqual(audits.slice(0, -1), original.audit_events, 'all source audit rows survive byte for byte');
            assert.equal(audits.at(-1)!.event_type, 'territorial.packs.preserved');
            assert.deepEqual({ ...actual, settings: original.settings, audit_events: original.audit_events }, original,
                'every other source table, including ledger and unknown tables, survives unchanged');
            assert.deepEqual(restored.prepare('SELECT * FROM archive_session_generations').all(), []);
            const recovered = await openRecoveryWrapping(f.kit.wrappedMasterKey, f.kit.salt, f.recoveryKey);
            const encrypted = restored.prepare('SELECT notes FROM patients').pluck().get() as string;
            const [, iv, ciphertext] = encrypted.split(':');
            assert.equal(await decryptData(ciphertext, iv, recovered.masterKey), 'nota clinica sintetica recuperabile');
            assert.throws(() => restored.prepare('DELETE FROM audit_events').run(), /append-only/u);
        } finally { restored.close(); }
        const admitted = new Database(f.destination, { readonly: true });
        const installedContents = contents(admitted); admitted.close();
        // After restart the restored archive admits neither the old session nor the old paired clients, and reading adds nothing.
        const output = execFileSync(process.execPath, ['--import', pathToFileURL(path.resolve('scripts/register-strip-types-loader.mjs')).href, '--input-type=module', '--eval', `
            import { sessionMatchesArchive } from './lib/security/archive-session-generation.ts';
            import { loadNetworkPairingState } from './lib/network-home-base-server.ts';
            console.log(JSON.stringify({oldSession:sessionMatchesArchive({id:'synthetic-old-session', expiresAt:Date.now()+60000}), pairedClients:(await loadNetworkPairingState()).clients.length}));
        `], { cwd: process.cwd(), env: { ...process.env, MEDIFLOW_DATA_DIR: f.targetDir }, encoding: 'utf8' });
        assert.deepEqual(JSON.parse(output.trim()), { oldSession: false, pairedClients: 0 });
        const check = new Database(f.destination, { readonly: true });
        try { assert.deepEqual(contents(check), installedContents, 'replay did not add data or audit'); } finally { check.close(); }
    } finally { f.cleanup(); }
});

test('bad envelope, kit, key, completeness or schema fails before touching destination', async () => {
    const f = await fixture();
    try {
        openVersionedSqliteDatabase(f.destination).close();
        const before = digest(fs.readFileSync(f.destination));
        const changed = new Uint8Array(f.artifact); changed[changed.length - 1] ^= 1;
        const missingTable = path.join(f.root, 'incomplete.db'); fs.writeFileSync(missingTable, f.snapshot);
        const incomplete = new Database(missingTable); incomplete.exec('DROP TABLE entries'); incomplete.close();
        const incompatible = path.join(f.root, 'future.db'); fs.writeFileSync(incompatible, f.snapshot);
        const future = new Database(incompatible); future.pragma(`user_version = ${CURRENT_SQLITE_SCHEMA_VERSION + 1}`); future.close();
        const otherKey = await generateMasterKey(); const otherKit = await createRecoveryWrapping(otherKey);
        for (const changes of [
            { artifact: f.artifact.subarray(0, 100) }, { artifact: changed },
            { recoveryKey: '0000-0000-0000-0000-0000-0000-0000-0000' },
            { kit: { ...f.kit, wrappedMasterKey: otherKit.wrappedMasterKey, salt: otherKit.salt }, recoveryKey: otherKit.recoveryKey },
            { kit: { ...f.kit, username: f.kit.username + '-other' } },
            { artifact: await encryptRecoveryBackup(fs.readFileSync(missingTable), f.key) },
            { artifact: await encryptRecoveryBackup(fs.readFileSync(incompatible), f.key) },
        ]) {
            await assert.rejects(f.restore(changes));
            assert.equal(digest(fs.readFileSync(f.destination)), before);
            assert.deepEqual(fs.readdirSync(f.targetDir), ['medical.db'], 'no mutation, maintenance intent or plaintext staging remains');
        }
    } finally { f.cleanup(); }
});

test('nonempty destination and a live local participant cannot be replaced', async () => {
    const f = await fixture();
    try {
        const empty = openVersionedSqliteDatabase(f.destination); empty.close();
        const participant = openAdmittedSqlite(f.destination, { role: 'synthetic-active-web' });
        const before = digest(fs.readFileSync(f.destination));
        try { await assert.rejects(f.restore()); assert.equal(digest(fs.readFileSync(f.destination)), before); }
        finally { participant.closeSync(); }
        fs.writeFileSync(path.join(f.targetDir, 'local-api-token'), 'synthetic-old-local-authority');
        await assert.rejects(f.restore(), 'an existing local bearer must not acquire the recovered data');
        assert.equal(digest(fs.readFileSync(f.destination)), before);
        fs.unlinkSync(path.join(f.targetDir, 'local-api-token'));
        const prior = process.env.MEDIFLOW_LOCAL_API_TOKEN;
        try {
            process.env.MEDIFLOW_LOCAL_API_TOKEN = 'synthetic-environment-authority';
            await assert.rejects(f.restore());
            assert.equal(digest(fs.readFileSync(f.destination)), before);
        } finally { if (prior === undefined) delete process.env.MEDIFLOW_LOCAL_API_TOKEN; else process.env.MEDIFLOW_LOCAL_API_TOKEN = prior; }
        const occupied = new Database(f.destination); occupied.prepare("INSERT INTO settings VALUES ('synthetic-data','keep')").run(); occupied.close();
        const nonempty = digest(fs.readFileSync(f.destination));
        await assert.rejects(f.restore()); assert.equal(digest(fs.readFileSync(f.destination)), nonempty);
    } finally { f.cleanup(); }
});

test('initialized empty destination accepts encrypted recovery while preserving host core', async () => {
    const f = await fixture();
    try {
        openVersionedSqliteDatabase(f.destination).close();
        commitTerritorialPackTransition(f.db, { schemaVersion: TERRITORIAL_PACK_SCHEMA, preset: 'core+it+lom',
            expectedRevision: 0, confirmed: true }, { actorType: 'system', actorRef: 'synthetic-source', sourceSurface: 'job' }, () => {});
        const artifact = await encryptRecoveryBackup(createRecoverySnapshot(f.db, actor), f.key);
        await f.restore({ artifact });
        const installed = openVersionedSqliteDatabase(f.destination);
        try {
            assert.equal(readTerritorialPacks(installed).preset, 'core');
            assert.equal(readTerritorialPacks(installed).revision, 1);
            assert.throws(() => installed.transaction(() => requireTerritorialPack(installed, 'lom')).immediate(), /pack_disabled/);
            assert.equal(installed.prepare("SELECT count(*) FROM audit_events WHERE event_type='territorial.packs.preserved'").pluck().get(), 1);
        } finally { installed.close(); }
    } finally { f.cleanup(); }
});

for (const mutation of ['extra-setting', 'changed-marker', 'extra-audit', 'changed-audit', 'authority', 'clinical', 'unknown-table'])
test(`initialized destination rejects ${mutation} without changing any bytes`, async () => {
    const f = await fixture();
    try {
        const target = openVersionedSqliteDatabase(f.destination);
        if (mutation === 'extra-setting') target.exec("INSERT INTO settings VALUES ('synthetic-extra','keep')");
        if (mutation === 'changed-marker') target.exec("UPDATE settings SET value='{}'");
        if (mutation === 'extra-audit') target.exec("INSERT INTO audit_events(event_id,schema_version,event_type,occurred_at,outcome,actor_type,actor_ref,subject_type,subject_ref,source_surface,request_id,redacted_metadata,created_at) SELECT '11111111-1111-4111-8111-111111111111',schema_version,event_type,occurred_at,outcome,actor_type,actor_ref,subject_type,subject_ref,source_surface,request_id,redacted_metadata,created_at FROM audit_events");
        if (mutation === 'changed-audit') { target.exec('DROP TRIGGER audit_events_no_update'); target.exec("UPDATE audit_events SET actor_ref='synthetic-other'"); }
        if (mutation === 'authority') commitTerritorialPackTransition(target, { schemaVersion: TERRITORIAL_PACK_SCHEMA,
            preset: 'core+it', expectedRevision: 0, confirmed: true }, { actorType: 'system', actorRef: 'synthetic', sourceSurface: 'job' }, () => {});
        if (mutation === 'clinical') target.exec("INSERT INTO patients(id,first_name,last_name,tax_code) VALUES ('synthetic','Synthetic','Patient','SYNTHETIC')");
        if (mutation === 'unknown-table') target.exec("CREATE TABLE synthetic_extra(value TEXT); INSERT INTO synthetic_extra VALUES ('keep')");
        target.close();
        const before = digest(fs.readFileSync(f.destination));
        await assert.rejects(f.restore(), /RECOVERY_BACKUP_PREFLIGHT_FAILED/);
        assert.equal(digest(fs.readFileSync(f.destination)), before);
    } finally { f.cleanup(); }
});

async function leaveRetiredGate(destination: string) {
    const admission = pathToFileURL(path.resolve('lib', 'sqlite-maintenance-admission.mjs')).href;
    const holder = spawn(process.execPath, ['--input-type=module', '-e', `
        import fs from 'node:fs';
        import path from 'node:path';
        import { openAdmittedSqlite } from ${JSON.stringify(admission)};
        const target = ${JSON.stringify(destination)};
        const gate = path.join(fs.realpathSync(path.dirname(target)), 'medical.db.maintenance-admission', 'gate', 'owner.json');
        const opened = new Map(), open = fs.openSync, sync = fs.fsyncSync;
        fs.openSync = function (file, ...args) { const fd = open.call(this, file, ...args); opened.set(fd, String(file)); return fd; };
        fs.fsyncSync = function (fd, ...args) {
            const result = sync.call(this, fd, ...args);
            if (opened.get(fd) === gate) {
                process.send('holding-gate');
                const waiter = new Int32Array(new SharedArrayBuffer(4));
                for (;;) Atomics.wait(waiter, 0, 0, 50);
            }
            return result;
        };
        openAdmittedSqlite(target);
    `], { stdio: ['ignore', 'pipe', 'pipe', 'ipc'] });
    let output = '';
    holder.stdout!.on('data', bytes => { output += bytes; });
    holder.stderr!.on('data', bytes => { output += bytes; });
    const closed = new Promise<void>(resolve => holder.once('close', () => resolve()));
    const holding = await new Promise<boolean>(resolve => {
        const timer = setTimeout(() => resolve(false), 30_000);
        holder.once('message', () => { clearTimeout(timer); resolve(true); });
        holder.once('close', () => { clearTimeout(timer); resolve(false); });
    });
    holder.kill('SIGKILL');
    await closed;
    assert.ok(holding, output);
    assert.ok(fs.existsSync(path.join(destination + '.maintenance-admission', 'gate', 'owner.json')), output);
    openAdmittedSqlite(destination).closeSync();
    for (const suffix of ['', '-wal', '-shm']) fs.rmSync(destination + suffix, { force: true });
    const retired = fs.readdirSync(destination + '.maintenance-retired');
    assert.equal(retired.length, 1);
    assert.match(retired[0]!, /^gate-[0-9a-f-]{36}$/u);
}

const restorableLeftovers = ['retired gate only', 'retired gate and intent'] as const;
const refusedLeftovers = ['retired gate with an unexpected entry', 'retired gate with a truncated record', 'retired gate whose record names another gate',
    'retired gate and a malformed intent', 'retired gate and an intent for another archive'] as const;

function retiredEvidence(dir: string) {
    return fs.readdirSync(dir, { recursive: true }).map(String).sort().map(name => {
        const file = path.join(dir, name);
        return [name, fs.statSync(file).isDirectory() ? 'dir' : digest(fs.readFileSync(file))];
    });
}

for (const leftover of [...restorableLeftovers, ...refusedLeftovers])
test(`a missing archive with a ${leftover} beside it ${(restorableLeftovers as readonly string[]).includes(leftover) ? 'restores' : 'is refused without changes'}`, async () => {
    const f = await fixture();
    try {
        await leaveRetiredGate(f.destination);
        const retired = f.destination + '.maintenance-retired';
        const owner = path.join(retired, fs.readdirSync(retired)[0]!, 'owner.json');
        const id = '91111111-1111-4111-8111-111111111111';
        const intent = path.join(retired, `intent-${id}.json`);
        const target = path.join(fs.realpathSync(f.targetDir), 'medical.db');
        if (leftover === 'retired gate and intent') fs.writeFileSync(intent, JSON.stringify({ version: 1, target, id, role: 'maintenance', pid: 1 }), { mode: 0o600 });
        if (leftover === 'retired gate with an unexpected entry') fs.writeFileSync(path.join(retired, 'synthetic-unexpected.txt'), 'synthetic');
        if (leftover === 'retired gate with a truncated record') fs.writeFileSync(owner, fs.readFileSync(owner, 'utf8').slice(0, 20));
        if (leftover === 'retired gate whose record names another gate') fs.writeFileSync(owner, JSON.stringify({ ...JSON.parse(fs.readFileSync(owner, 'utf8')), id }));
        if (leftover === 'retired gate and a malformed intent') fs.writeFileSync(intent, '{"version":1', { mode: 0o600 });
        if (leftover === 'retired gate and an intent for another archive') fs.writeFileSync(intent,
            JSON.stringify({ version: 1, target: path.join(fs.realpathSync(f.root), 'medical.db'), id, role: 'maintenance', pid: 1 }), { mode: 0o600 });
        const before = { names: fs.readdirSync(f.targetDir).sort(), retired: retiredEvidence(retired) };
        if ((restorableLeftovers as readonly string[]).includes(leftover)) {
            await f.restore();
            const restored = openVersionedSqliteDatabase(f.destination);
            try { assert.equal(restored.prepare("SELECT tax_code FROM patients WHERE id='synthetic-patient'").pluck().get(), 'SYNTHETIC-RECOVERY'); }
            finally { restored.close(); }
        } else {
            await assert.rejects(f.restore(), /RECOVERY_BACKUP_PREFLIGHT_FAILED/);
            assert.deepEqual({ names: fs.readdirSync(f.targetDir).sort(), retired: retiredEvidence(retired) }, before);
            assert.equal(fs.existsSync(f.destination), false);
        }
    } finally { f.cleanup(); }
});

test('a second restore refused under exclusion removes its intent and the first restored archive opens again', async () => {
    const f = await fixture();
    try {
        const input = path.join(f.root, 'second-restore.json');
        fs.writeFileSync(input, JSON.stringify({ artifact: Buffer.from(f.artifact).toString('base64'), kit: f.kit, recoveryKey: f.recoveryKey }));
        const paused = path.join(f.root, 'second-paused'), release = path.join(f.root, 'second-release');
        const second = spawn(process.execPath, ['--import', pathToFileURL(path.resolve('scripts/register-strip-types-loader.mjs')).href, '--input-type=module', '-e', `
            import fs from 'node:fs';
            import path from 'node:path';
            const value = JSON.parse(fs.readFileSync(${JSON.stringify(input)}, 'utf8'));
            const directory = fs.realpathSync(${JSON.stringify(f.targetDir)});
            const readdirSync = fs.readdirSync;
            let checks = 0;
            fs.readdirSync = function (dir, ...args) {
                const result = readdirSync.call(this, dir, ...args);
                if (path.resolve(String(dir)) === directory && checks++ === 0) {
                    fs.writeFileSync(${JSON.stringify(paused)}, 'paused');
                    const waiter = new Int32Array(new SharedArrayBuffer(4));
                    while (!fs.existsSync(${JSON.stringify(release)})) Atomics.wait(waiter, 0, 0, 10);
                }
                return result;
            };
            const { restoreRecoveryBackup } = await import(${JSON.stringify(pathToFileURL(path.resolve('lib/recovery-backup-server.ts')).href)});
            try { await restoreRecoveryBackup({ artifact: Buffer.from(value.artifact, 'base64'), kit: value.kit, recoveryKey: value.recoveryKey, destination: ${JSON.stringify(f.destination)} }); console.log('restored'); }
            catch (error) { console.log(String(error?.message)); process.exitCode = 3; }
        `], { stdio: ['ignore', 'pipe', 'pipe'] });
        let output = '';
        second.stdout!.on('data', bytes => { output += bytes; });
        second.stderr!.on('data', bytes => { output += bytes; });
        const closed = new Promise<number | null>(resolve => second.once('close', code => resolve(code)));
        const deadline = Date.now() + 30_000;
        while (!fs.existsSync(paused)) {
            assert.ok(Date.now() < deadline && second.exitCode === null, output);
            await new Promise(resolve => setTimeout(resolve, 10));
        }
        await f.restore();
        fs.writeFileSync(release, 'release');
        assert.equal(await closed, 3, output);
        assert.equal(fs.existsSync(f.destination + '.maintenance-admission/intent.json'), false, output);
        const reopened = openAdmittedSqlite(f.destination);
        try { assert.equal(reopened.database.prepare("SELECT tax_code FROM patients WHERE id='synthetic-patient'").pluck().get(), 'SYNTHETIC-RECOVERY'); }
        finally { reopened.closeSync(); }
    } finally { f.cleanup(); }
});

function assertPredecessorAuditHistory(actual: Record<string, unknown>[], expected: Record<string, unknown>[], introducesOriginIndex = true): void {
    const originalIds = new Set(expected.map(row => row.event_id));
    for (const row of expected) assert.deepEqual(actual.find(candidate => candidate.event_id === row.event_id), { ...row, proposer_ref: null, mandate_ref: null, model_provider: null });
    const added = actual.filter(row => !originalIds.has(row.event_id));
    assert.deepEqual(added.map(row => row.event_type).sort(), introducesOriginIndex ? ['backup.provenance.unattested', 'territorial.packs.preserved'] : ['territorial.packs.preserved']);
}

for (const alteration of ['none', 'column', 'index', 'trigger', 'extra-table', 'wrong-version', 'v5-missing-ledger'] as const)
test(`therapy command predecessor encrypted v4 recovery ${alteration}`, async () => {
    const f = await fixture();
    try {
        const oldFile = path.join(path.dirname(f.source), 'v4-snapshot.db');
        fs.writeFileSync(oldFile, f.snapshot);
        const old = new Database(oldFile);
        removeVisitColumnsFromFixture(old);
        old.exec('DROP TABLE entry_revisions; DROP TABLE agent_unlock_grants; DROP TABLE agent_registrations; DROP TABLE agent_cassettes; DROP TABLE agent_clients; DROP TABLE agent_pairing_requests; DROP TABLE agent_mandates');
        for (const column of ['identifier_type', 'identifier_history', 'birth_date_precision', 'birth_year', 'allergies']) old.exec(`ALTER TABLE patients DROP COLUMN ${column}`);
        old.exec('ALTER TABLE entries DROP COLUMN recorded_by');
        old.exec('DROP TABLE portable_import_origins; DROP TABLE synthetic_extension; DROP TABLE ambulatory_destructive_commands; DROP TABLE therapy_status_commands; PRAGMA user_version=4;');
        for (const column of ['proposer_ref', 'mandate_ref', 'model_provider']) old.exec(`ALTER TABLE audit_events DROP COLUMN ${column}`);
        for (const sql of RETIRED_FEATURE_TABLES_SQL) old.exec(sql);
        if (alteration === 'extra-table') old.exec('CREATE TABLE synthetic_extension(value TEXT)');
        if (alteration === 'column') old.exec('ALTER TABLE therapies ADD COLUMN synthetic_drift TEXT');
        if (alteration === 'index') old.exec('CREATE INDEX synthetic_drift ON therapies(status)');
        if (alteration === 'trigger') old.exec("CREATE TRIGGER synthetic_drift BEFORE UPDATE ON therapies BEGIN SELECT RAISE(IGNORE); END");
        if (alteration === 'wrong-version') old.pragma('user_version=3');
        if (alteration === 'v5-missing-ledger') old.pragma('user_version=5');
        old.pragma('wal_checkpoint(TRUNCATE)'); old.pragma('journal_mode=DELETE');
        const expected = expectedVisitUpgrade(old); old.close();
        const original = fs.readFileSync(oldFile), before = digest(original);
        const artifact = await encryptRecoveryBackup(original, f.key);
        if (alteration !== 'none') {
            await assert.rejects(f.restore({ artifact }));
            assert.equal(fs.existsSync(f.destination), false);
        } else {
            await f.restore({ artifact });
            const installed = openVersionedSqliteDatabase(f.destination);
            try {
                const result = contents(installed);
                assert.deepEqual(installed.prepare('SELECT * FROM therapy_status_commands').all(), []);
                assert.deepEqual(result.users, expected.users);
                assert.deepEqual(result.patients, migratedPatientRows(expected.patients));
                assertPredecessorAuditHistory(result.audit_events as Record<string, unknown>[], expected.audit_events as Record<string, unknown>[]);
                assert.equal(installed.pragma('user_version', { simple: true }), CURRENT_SQLITE_SCHEMA_VERSION);
            } finally { installed.close(); }
        }
        assert.equal(digest(fs.readFileSync(oldFile)), before);
        assert.equal(digest(await decryptRecoveryBackup(artifact, f.key)), before);
    } finally { f.cleanup(); }
});

for (const alteration of ['none', 'column', 'index', 'trigger', 'extra-table', 'v5-missing-therapy-ledger', 'v6-missing-ambulatory-ledger'] as const)
test(`ambulatory command encrypted predecessor v5 recovery ${alteration}`, async () => {
    const f = await fixture();
    try {
        const oldFile = path.join(f.root, 'canonical5.db'); fs.writeFileSync(oldFile, f.snapshot);
        const old = new Database(oldFile);
        removeVisitColumnsFromFixture(old);
        old.exec('DROP TABLE entry_revisions; DROP TABLE agent_unlock_grants; DROP TABLE agent_registrations; DROP TABLE agent_cassettes; DROP TABLE agent_clients; DROP TABLE agent_pairing_requests; DROP TABLE agent_mandates');
        for (const column of ['identifier_type', 'identifier_history', 'birth_date_precision', 'birth_year', 'allergies']) old.exec(`ALTER TABLE patients DROP COLUMN ${column}`);
        old.exec('ALTER TABLE entries DROP COLUMN recorded_by');
        old.exec('DROP TABLE portable_import_origins; DROP TABLE synthetic_extension; DROP TABLE ambulatory_destructive_commands; PRAGMA user_version=5;');
        for (const column of ['proposer_ref', 'mandate_ref', 'model_provider']) old.exec(`ALTER TABLE audit_events DROP COLUMN ${column}`);
        for (const sql of RETIRED_FEATURE_TABLES_SQL) old.exec(sql);
        if (alteration === 'extra-table') old.exec('CREATE TABLE synthetic_extension(value TEXT)');
        if (alteration === 'column') old.exec('ALTER TABLE therapies ADD COLUMN synthetic_drift TEXT');
        if (alteration === 'index') old.exec('CREATE INDEX synthetic_drift ON therapies(status)');
        if (alteration === 'trigger') old.exec('CREATE TRIGGER synthetic_drift BEFORE UPDATE ON therapies BEGIN SELECT RAISE(IGNORE); END');
        if (alteration === 'v5-missing-therapy-ledger') old.exec('DROP TABLE therapy_status_commands');
        if (alteration === 'v6-missing-ambulatory-ledger') old.pragma('user_version=6');
        old.pragma('wal_checkpoint(TRUNCATE)'); old.pragma('journal_mode=DELETE'); const expected = expectedVisitUpgrade(old); old.close();
        const original = fs.readFileSync(oldFile), before = digest(original), artifact = await encryptRecoveryBackup(original, f.key);
        if (alteration !== 'none') { await assert.rejects(f.restore({ artifact })); assert.equal(fs.existsSync(f.destination), false); }
        else {
            await f.restore({ artifact }); const restored = openVersionedSqliteDatabase(f.destination);
            try {
                const actual = contents(restored);
                assert.deepEqual(actual.ambulatory_destructive_commands, []);
                for (const key of ['users','patients','therapy_status_commands']) assert.deepEqual(actual[key], key === 'patients' ? migratedPatientRows(expected[key]) : expected[key]);
                assertPredecessorAuditHistory(actual.audit_events as Record<string, unknown>[], expected.audit_events as Record<string, unknown>[]);
                assert.equal(restored.pragma('user_version', { simple: true }), CURRENT_SQLITE_SCHEMA_VERSION);
            } finally { restored.close(); }
        }
        assert.equal(digest(fs.readFileSync(oldFile)), before); assert.equal(digest(await decryptRecoveryBackup(artifact, f.key)), before);
    } finally { f.cleanup(); }
});

test('GPUI and Web share the authenticated recovery envelope golden', async () => {
    const { readFileSync } = await import('node:fs');
    const golden = JSON.parse(readFileSync(new URL('../native/contracts/recovery-backup-golden.v1.json', import.meta.url), 'utf8'));
    const key = await crypto.subtle.importKey('raw', Buffer.from(golden.masterKey, 'base64'), 'AES-GCM', false, ['decrypt']);
    const decrypted = await decryptRecoveryBackup(Buffer.from(golden.artifact, 'base64'), key);
    assert.deepEqual(Buffer.from(decrypted), Buffer.from(golden.database, 'base64'));
});

for (const alteration of ['none', 'column', 'index', 'view', 'authority-table']) test(`encrypted v6 predecessor ${alteration} preserves its immutable schema contract`, async () => {
    const f = await fixture();
    try {
        const file = path.join(f.root, 'canonical6.db'); fs.writeFileSync(file, f.snapshot);
        const old = new Database(file);
        removeVisitColumnsFromFixture(old);
        old.exec('DROP TABLE entry_revisions; DROP TABLE agent_unlock_grants; DROP TABLE agent_registrations; DROP TABLE agent_cassettes; DROP TABLE agent_clients; DROP TABLE agent_pairing_requests; DROP TABLE agent_mandates');
        for (const column of ['identifier_type', 'identifier_history', 'birth_date_precision', 'birth_year', 'allergies']) old.exec(`ALTER TABLE patients DROP COLUMN ${column}`);
        old.exec('ALTER TABLE entries DROP COLUMN recorded_by');
        old.exec('DROP TABLE synthetic_extension');
        old.exec('DROP TABLE portable_import_origins');
        old.pragma('user_version=6');
        for (const column of ['proposer_ref', 'mandate_ref', 'model_provider']) old.exec(`ALTER TABLE audit_events DROP COLUMN ${column}`);
        for (const sql of RETIRED_FEATURE_TABLES_SQL) old.exec(sql);
        if (alteration === 'column') old.exec('ALTER TABLE therapies ADD COLUMN drift TEXT');
        if (alteration === 'index') old.exec('CREATE INDEX drift ON therapies(status)');
        if (alteration === 'view') old.exec('CREATE VIEW drift AS SELECT id FROM therapies');
        if (alteration === 'authority-table') {
            old.exec('CREATE TABLE portable_import_origins (kind TEXT, ref TEXT, import_event_id TEXT)');
        }
        const expected = expectedVisitUpgrade(old); old.pragma('wal_checkpoint(TRUNCATE)'); old.pragma('journal_mode=DELETE'); old.close();
        const bytes = fs.readFileSync(file), artifact = await encryptRecoveryBackup(bytes, f.key);
        if (alteration !== 'none') { await assert.rejects(f.restore({ artifact })); assert.equal(fs.existsSync(f.destination), false); }
        else {
            await f.restore({ artifact }); const restored = openVersionedSqliteDatabase(f.destination);
            try {
                assert.equal(restored.pragma('user_version', { simple: true }), CURRENT_SQLITE_SCHEMA_VERSION);
                for (const table of ['users','patients','therapy_status_commands','ambulatory_destructive_commands']) assert.deepEqual(contents(restored)[table], table === 'patients' ? migratedPatientRows(expected[table]) : expected[table]);
                const origins = restored.prepare('SELECT * FROM portable_import_origins').all() as { kind: string; ref: string; origin: string; import_event_id: string }[];
                const unknown = origins.filter(row => row.origin === 'unattested');
                assert.equal(unknown.length, (expected.audit_events as unknown[]).length + (expected.therapy_status_commands as unknown[]).length);
                assertPredecessorAuditHistory(contents(restored).audit_events as Record<string, unknown>[], expected.audit_events as Record<string, unknown>[]);
            } finally { restored.close(); }
        }
        assert.deepEqual(fs.readFileSync(file), bytes);
    } finally { f.cleanup(); }
});

test('offline CLI restores keys, receipts and legal holds, and declares the host territorial policy', { skip: process.platform === 'win32' }, async () => {
    const f = await fixture();
    try {
        commitTerritorialPackTransition(f.db, { schemaVersion: TERRITORIAL_PACK_SCHEMA, preset: 'core+it+lom',
            expectedRevision: 0, confirmed: true }, { actorType: 'system', actorRef: 'synthetic-source', sourceSurface: 'job' }, () => {});
        const { drizzle } = await import('drizzle-orm/better-sqlite3');
        const { placeRetentionHold, assertNoRetentionHold } = await import('./retention-store');
        const db = drizzle(f.db);
        const holds = db.transaction(tx => placeRetentionHold(tx, { patientId: 'synthetic-patient', reason: 'litigation',
            expectedRevision: 0, confirmed: true }, actor, 1783000000, () => {}));
        const resetId = '91111111-1111-4111-8111-111111111111';
        f.db.prepare('INSERT INTO settings(key,value) VALUES (?,?)').run(ACCOUNT_RESET_RECEIPT_PREFIX + resetId,
            JSON.stringify({ id: resetId, archiveGeneration: readSqliteArchiveGeneration(f.db), previousSha256: 'a'.repeat(64), completedAt: '2026-11-01T00:00:00.000Z' }));
        const original = contents(f.db);
        const artifact = await encryptRecoveryBackup(createRecoverySnapshot(f.db, actor), f.key);
        const backup = path.join(f.root, 'complete.mediflow-recovery'); const kit = path.join(f.root, 'kit.json');
        fs.writeFileSync(backup, artifact); fs.writeFileSync(kit, JSON.stringify(f.kit));
        // The source no longer has the hold or the territorial module. Recovery must use backup-time values.
        f.db.prepare("DELETE FROM settings WHERE key IN ('retention.holds', 'territorial.packs')").run();
        f.db.close();
        const output = execFileSync('python3', ['scripts/fixtures/recovery-cli-pty.py'], { encoding: 'utf8', timeout: 70000,
            input: JSON.stringify({ command: [process.execPath, 'scripts/run-strip-types.mjs', 'scripts/restore-recovery-backup.ts',
                '--backup', backup, '--kit', kit, '--data-dir', f.targetDir, '--source-retired'], key: f.recoveryKey }) });
        assert.ok(!output.includes(f.recoveryKey), 'TTY does not echo the recovery key');
        const installed = openVersionedSqliteDatabase(f.destination);
        try {
            const actual = contents(installed);
            for (const table of Object.keys(original).filter(name => !['settings', 'audit_events'].includes(name))) {
                assert.deepEqual(actual[table], original[table], table);
            }
            const portableSettings = (rows: unknown) => (rows as { key: string; value: string }[]).filter(row => !row.key.startsWith('territorial.packs'));
            assert.deepEqual(portableSettings(actual.settings), portableSettings(original.settings));
            const historicalEvents = original.audit_events as Record<string, unknown>[];
            assert.deepEqual((actual.audit_events as Record<string, unknown>[]).filter(row => historicalEvents.some(old => old.event_id === row.event_id)), historicalEvents);
            const recovered = await openRecoveryWrapping(f.kit.wrappedMasterKey, f.kit.salt, f.recoveryKey);
            const [, iv, ciphertext] = (installed.prepare('SELECT notes FROM patients').pluck().get() as string).split(':');
            assert.equal(await decryptData(ciphertext, iv, recovered.masterKey), 'nota clinica sintetica recuperabile');
            assert.equal(installed.prepare("SELECT value FROM settings WHERE key='retention.holds'").pluck().get(), JSON.stringify(holds));
            assert.throws(() => drizzle(installed).transaction(tx => assertNoRetentionHold(tx, 'synthetic-patient')), { code: 'legal_hold' });
            assert.equal(readTerritorialPacks(installed).preset, 'core');
            assert.throws(() => installed.transaction(() => requireTerritorialPack(installed, 'lom')).immediate(), /pack_disabled/);
            assert.match(output, /Moduli territoriali dell.host conservati/u);
            assert.match(output, /blocchi di conservazione.*backup/u);
        } finally { installed.close(); }
    } finally { f.cleanup(); }
});

test('the CLI terminal fixture waits for a child that closes the terminal before exiting', { skip: process.platform === 'win32' }, () => {
    // Su Linux la lettura dal terminale dà EIO appena il figlio lo chiude, prima che il processo sia raccolto.
    const child = 'import os, time\nfor fd in (0, 1, 2): os.close(fd)\ntime.sleep(0.5)';
    execFileSync('python3', ['scripts/fixtures/recovery-cli-pty.py'], { encoding: 'utf8', timeout: 20000,
        input: JSON.stringify({ command: ['python3', '-c', child], key: 'synthetic' }) });
});

test('encrypted v10 predecessor recovers without the tables of the removed features', async () => {
    const f = await fixture();
    try {
        const file = path.join(f.root, 'canonical10.db'); fs.writeFileSync(file, f.snapshot);
        const old = new Database(file);
        removeVisitColumnsFromFixture(old);
        old.exec('DROP TABLE entry_revisions; DROP TABLE agent_unlock_grants; DROP TABLE agent_registrations; DROP TABLE agent_cassettes; DROP TABLE agent_clients; DROP TABLE agent_pairing_requests; DROP TABLE agent_mandates');
        old.exec('DROP TABLE synthetic_extension; PRAGMA user_version=10;');
        for (const column of ['proposer_ref', 'mandate_ref', 'model_provider']) old.exec(`ALTER TABLE audit_events DROP COLUMN ${column}`);
        for (const sql of RETIRED_FEATURE_TABLES_SQL) old.exec(sql);
        old.pragma('wal_checkpoint(TRUNCATE)'); old.pragma('journal_mode=DELETE');
        const expected = expectedVisitUpgrade(old); old.close();
        const bytes = fs.readFileSync(file), artifact = await encryptRecoveryBackup(bytes, f.key);
        await f.restore({ artifact });
        const restored = openVersionedSqliteDatabase(f.destination);
        try {
            assert.equal(restored.pragma('user_version', { simple: true }), CURRENT_SQLITE_SCHEMA_VERSION);
            const actual = contents(restored);
            assert.equal(Object.keys(actual).some(table => table.startsWith('durable_review') || table.startsWith('headless_soap')), false);
            for (const table of ['users', 'patients', 'entries', 'therapy_status_commands', 'ambulatory_destructive_commands']) assert.deepEqual(actual[table], expected[table]);
        } finally { restored.close(); }
        assert.deepEqual(fs.readFileSync(file), bytes);
    } finally { f.cleanup(); }
});
test('encrypted v9 predecessor resta recuperabile dopo l’aggiunta dell’autore', async () => {
    const f = await fixture();
    try {
        const file = path.join(f.root, 'canonical9.db'); fs.writeFileSync(file, f.snapshot);
        const old = new Database(file);
        removeVisitColumnsFromFixture(old);
        old.exec('DROP TABLE entry_revisions; DROP TABLE agent_unlock_grants; DROP TABLE agent_registrations; DROP TABLE agent_cassettes; DROP TABLE agent_clients; DROP TABLE agent_pairing_requests; DROP TABLE agent_mandates');
        old.exec('DROP TABLE synthetic_extension; ALTER TABLE entries DROP COLUMN recorded_by; PRAGMA user_version=9;');
        for (const column of ['proposer_ref', 'mandate_ref', 'model_provider']) old.exec(`ALTER TABLE audit_events DROP COLUMN ${column}`);
        for (const sql of RETIRED_FEATURE_TABLES_SQL) old.exec(sql);
        old.pragma('wal_checkpoint(TRUNCATE)'); old.pragma('journal_mode=DELETE');
        const expected = expectedVisitUpgrade(old); old.close();
        const bytes = fs.readFileSync(file), artifact = await encryptRecoveryBackup(bytes, f.key);
        await f.restore({ artifact });
        const restored = openVersionedSqliteDatabase(f.destination);
        try {
            assert.equal(restored.pragma('user_version', { simple: true }), CURRENT_SQLITE_SCHEMA_VERSION);
            for (const table of ['users', 'patients', 'therapy_status_commands', 'ambulatory_destructive_commands']) assert.deepEqual(contents(restored)[table], expected[table]);
        } finally { restored.close(); }
        assert.deepEqual(fs.readFileSync(file), bytes);
    } finally { f.cleanup(); }
});
for (const alteration of ['none', 'prosthetics-source', 'therapy-ledger'] as const)
test(`encrypted 0.9.0 predecessor (schema 3) ${alteration}: the published release's backup restores`, async () => {
    const f = await fixture();
    try {
        const file = path.join(f.root, 'canonical3.db'); fs.writeFileSync(file, f.snapshot);
        const old = new Database(file);
        removeVisitColumnsFromFixture(old);
        old.exec('DROP TABLE entry_revisions; DROP TABLE agent_unlock_grants; DROP TABLE agent_registrations; DROP TABLE agent_cassettes; DROP TABLE agent_clients; DROP TABLE agent_pairing_requests; DROP TABLE agent_mandates');
        for (const column of ['identifier_type', 'identifier_history', 'birth_date_precision', 'birth_year', 'allergies']) old.exec(`ALTER TABLE patients DROP COLUMN ${column}`);
        old.exec(`ALTER TABLE entries DROP COLUMN recorded_by; DROP TABLE synthetic_extension; DROP TABLE portable_import_origins;
            DROP TABLE ambulatory_destructive_commands; DROP TABLE therapy_status_commands;
            DROP TABLE prosthetics_catalog_documents; DROP TABLE prosthetics_catalog_sources;
            ALTER TABLE prosthetics_catalog_entries DROP COLUMN source_id; ALTER TABLE prosthetic_prescriptions DROP COLUMN catalog_snapshot;
            PRAGMA user_version=3;`);
        for (const column of ['proposer_ref', 'mandate_ref', 'model_provider']) old.exec(`ALTER TABLE audit_events DROP COLUMN ${column}`);
        for (const sql of RETIRED_FEATURE_TABLES_SQL) old.exec(sql);
        // A 0.9.0 archive cannot carry tables introduced after the release.
        if (alteration === 'prosthetics-source') old.exec('CREATE TABLE prosthetics_catalog_sources (id TEXT PRIMARY KEY)');
        if (alteration === 'therapy-ledger') old.exec('CREATE TABLE therapy_status_commands (id TEXT PRIMARY KEY)');
        const expected = expectedVisitUpgrade(old); old.pragma('wal_checkpoint(TRUNCATE)'); old.pragma('journal_mode=DELETE'); old.close();
        const bytes = fs.readFileSync(file), artifact = await encryptRecoveryBackup(bytes, f.key);
        if (alteration !== 'none') { await assert.rejects(f.restore({ artifact })); assert.equal(fs.existsSync(f.destination), false); }
        else {
            await f.restore({ artifact });
            const restored = openVersionedSqliteDatabase(f.destination);
            try {
                assert.equal(restored.pragma('user_version', { simple: true }), CURRENT_SQLITE_SCHEMA_VERSION);
                const actual = contents(restored);
                assert.deepEqual(actual.users, expected.users);
                assert.deepEqual(actual.patients, migratedPatientRows(expected.patients));
                assert.deepEqual((actual.entries as Record<string, unknown>[]).map(({ recorded_by: _, ...row }) => row), expected.entries);
                assertPredecessorAuditHistory(actual.audit_events as Record<string, unknown>[], expected.audit_events as Record<string, unknown>[]);
                const [, iv, ciphertext] = (restored.prepare('SELECT notes FROM patients').pluck().get() as string).split(':');
                assert.equal(await decryptData(ciphertext, iv, f.key), 'nota clinica sintetica recuperabile');
            } finally { restored.close(); }
        }
        assert.deepEqual(fs.readFileSync(file), bytes);
    } finally { f.cleanup(); }
});

for (const version of [11, 12, 13, 14, 15, 16, 17, 18, 19]) test(`encrypted v${version} predecessor restores historical audit into current schema without fabricating agent provenance`, async () => {
    const f = await fixture();
    try {
        const file = path.join(f.root, `canonical${version}.db`);
        fs.writeFileSync(file, f.snapshot);
        const old = new Database(file);
        removeVisitColumnsFromFixture(old, version);
        if (version === 16) old.prepare(
            "INSERT INTO entries (id,patient_id,type,date,title,content) VALUES ('synthetic-v16-diary','synthetic-patient','note',1783000000,?,?)",
        ).run('Titolo legacy sintetico', 'Testo legacy sintetico ancora leggibile.');
        if (version < 17) old.exec('DROP TABLE entry_revisions');
        if (version < 16) old.exec('DROP TABLE agent_unlock_grants; DROP TABLE agent_registrations');
        if (version < 15) old.exec('DROP TABLE agent_cassettes');
        if (version < 14) old.exec('DROP TABLE agent_clients; DROP TABLE agent_pairing_requests');
        if (version < 13) old.exec('DROP TABLE agent_mandates');
        else if (version < 18) {
            const mandateDdl = (old.prepare("SELECT sql FROM sqlite_schema WHERE type='table' AND name='agent_mandates'").get() as { sql: string }).sql;
            old.pragma('foreign_keys = OFF');
            old.exec('DROP TABLE agent_mandates');
            old.exec(mandateDdl.replace('created_at + 86400000', 'created_at + 43200000'));
            old.pragma('foreign_keys = ON');
        }
        old.exec(`DROP TABLE synthetic_extension; PRAGMA user_version=${version};`);
        if (version < 12) for (const column of ['proposer_ref', 'mandate_ref', 'model_provider']) old.exec(`ALTER TABLE audit_events DROP COLUMN ${column}`);
        old.pragma('wal_checkpoint(TRUNCATE)'); old.pragma('journal_mode=DELETE');
        const expected = expectedVisitUpgrade(old); old.close();
        const bytes = fs.readFileSync(file), artifact = await encryptRecoveryBackup(bytes, f.key);
        await f.restore({ artifact });
        const restored = openVersionedSqliteDatabase(f.destination);
        try {
            assert.equal(restored.pragma('user_version', { simple: true }), CURRENT_SQLITE_SCHEMA_VERSION);
            for (const table of ['users', 'patients', 'entries', 'therapy_status_commands', 'ambulatory_destructive_commands']) assert.deepEqual(contents(restored)[table], expected[table]);
            assertPredecessorAuditHistory(contents(restored).audit_events as Record<string, unknown>[], expected.audit_events as Record<string, unknown>[], false);
        } finally { restored.close(); }
        assert.deepEqual(fs.readFileSync(file), bytes);
    } finally { f.cleanup(); }
});


test('encrypted recovery preserves diary versions and clinical links, including a preexisting incoherent association', async () => {
    const f = await fixture();
    const patient = 'synthetic-patient';
    const other = 'synthetic-other-patient';
    try {
        const db = f.db;
        const sealed = async (text: string) => {
            const { iv, data } = await encryptData(text, f.key);
            return `ENC:${iv}:${data}`;
        };
        const texts = ['Prima versione sintetica', 'Seconda versione sintetica', 'Versione sintetica attuale'];
        const binding = { patientId: patient, entryId: 'synthetic-history-entry', version: 1 };
        const legacy = sealPreviousDiaryText(binding, { title: 'Titolo sintetico', content: texts[0] },
            await prepareLegacyRevisionProtection(binding, f.key))!;
        db.prepare("INSERT INTO entries (id,patient_id,type,date,content,version) VALUES ('synthetic-history-entry',?,'note',1783000000,?,3)").run(patient, await sealed(texts[2]));
        for (const version of [1, 2]) {
            const event = `synthetic-history-event-${version}`;
            db.prepare("INSERT INTO audit_events(event_id,event_type,occurred_at,outcome,actor_type,actor_ref,subject_type,subject_ref,source_surface,redacted_metadata) VALUES (?,'entry.updated',?,'success','user',?,'entry','synthetic-history-entry','web',?)")
                .run(event, 1783000000 + version, actor, JSON.stringify({ resourceVersion: version + 1 }));
            db.prepare("INSERT INTO entry_revisions(event_id,entry_id,version,title,content,corrected_at,corrected_by) VALUES (?,'synthetic-history-entry',?,?,?,?,'Operatore sintetico')")
                .run(event, version, version === 1 ? legacy.title : await sealed('Titolo sintetico'),
                    version === 1 ? legacy.content : await sealed(texts[version - 1]), 1783000000 + version);
        }
        db.prepare("INSERT INTO patients (id,first_name,last_name,tax_code) VALUES (?,'Altro','Sintetico','SYNTHETIC-OTHER')").run(other);
        db.prepare("INSERT INTO service_prescriptions (id,patient_id,category,service_name,prescribed_at) VALUES ('synthetic-prescription',?,'laboratory','Prestazione sintetica',1783000000)").run(patient);
        db.prepare("INSERT INTO service_prescription_items (id,prescription_id,patient_id,ordinal,category,service_name) VALUES ('synthetic-item','synthetic-prescription',?,0,'laboratory','Prestazione sintetica')").run(patient);
        db.prepare("INSERT INTO observations (id,patient_id,code_system,code,display,unit_system,unit_code,value,observed_at,service_prescription_item_id) VALUES ('synthetic-observation',?,'urn:synthetic','SYN','Osservazione sintetica','urn:synthetic','u','1',1783000000,'synthetic-item')").run(patient);
        for (const observationPatient of [patient, other]) {
            const destination = path.join(f.root, `recovered-${observationPatient}`, 'medical.db');
            fs.mkdirSync(path.dirname(destination), { mode: 0o700 });
            db.prepare("UPDATE observations SET patient_id=? WHERE id='synthetic-observation'").run(observationPatient);
            const artifact = await encryptRecoveryBackup(createRecoverySnapshot(db, actor), f.key);
            await f.restore({ artifact, destination });
            const restored = openVersionedSqliteDatabase(destination);
            try {
                const rows = restored.prepare(`
                    SELECT r.version, r.content FROM entry_revisions r JOIN entries e ON e.id = r.entry_id
                    WHERE e.id = 'synthetic-history-entry' AND e.patient_id = ?
                    UNION ALL SELECT version, content FROM entries WHERE id = 'synthetic-history-entry' AND patient_id = ? ORDER BY version
                `).all(patient, patient) as Array<{ content: string; version: number }>;
                assert.deepEqual(rows.map(row => row.version), [1, 2, 3]);
                const key = (await openRecoveryWrapping(f.kit.wrappedMasterKey, f.kit.salt, f.recoveryKey)).masterKey;
                assert.deepEqual(await Promise.all(rows.map(row => {
                    if (row.version === 1) return openLegacyDiaryRevision(row.content, binding, 'content', key);
                    const [, iv, data] = row.content.split(':');
                    return decryptData(data, iv, key);
                })), texts);
                assert.deepEqual(restored.prepare(`
                    SELECT o.patient_id AS observation, i.patient_id AS item, p.patient_id AS prescription
                    FROM observations o JOIN service_prescription_items i ON i.id = o.service_prescription_item_id
                    JOIN service_prescriptions p ON p.id = i.prescription_id WHERE o.id = 'synthetic-observation'
                `).get(), { observation: observationPatient, item: patient, prescription: patient });
            } finally { restored.close(); }
        }
    } finally { f.cleanup(); }
});

test('full recovery preserves table digests and both key wrappings across publication faults', async () => {
    const f = await fixture();
    try {
        const when = 1700000000;
        f.db.prepare("INSERT INTO ambulatories(id,name,type) VALUES ('synthetic-site','Sede sintetica','live')").run();
        f.db.prepare("UPDATE patients SET created_at=?, updated_at=?, ambulatory_id='synthetic-site' WHERE id='synthetic-patient'").run(when, when + 1);
        f.db.prepare("INSERT INTO patients_to_ambulatories(patient_id,ambulatory_id,assigned_at) VALUES ('synthetic-patient','synthetic-site',?)").run(when + 2);
        const before = contents(f.db);
        const expected = Object.fromEntries(Object.entries(before).map(([name, rows]) => [name, rowDigest(rows)]));
        const backup = await encryptRecoveryBackup(createRecoverySnapshot(f.db, actor), f.key);
        fs.writeFileSync(path.join(f.root, 'synthetic.backup'), backup);
        const originalGeneration = readSqliteArchiveGeneration(f.db);
        for (const phase of ['success', 'prepared', 'retired', 'installed', 'validated', 'committed', 'cleanup']) {
            const dir = path.join(f.root, phase);
            fs.mkdirSync(dir, { mode: 0o700 });
            const destination = path.join(dir, 'medical.db');
            const blank = openVersionedSqliteDatabase(destination);
            const empty = tableDigests(blank);
            blank.close();
            if (phase === 'success') {
                const receipt = await f.restore({ artifact: backup, destination });
                assert.notEqual(receipt.archiveGeneration, originalGeneration);
            } else {
                const crash = spawnSync(process.execPath, ['--import', './scripts/register-strip-types-loader.mjs', '-e', `
                    const repair = require('./lib/sqlite-repair.ts');
                    const replace = repair.replaceSqliteDatabase;
                    repair.replaceSqliteDatabase = options => replace({ ...options, onPhaseForTest(at) {
                        if (at === process.env.TEST_PHASE) process.exit(86);
                    } });
                    const { restoreRecoveryBackup } = require('./lib/recovery-backup-server.ts');
                    const { file, kit, recoveryKey, destination } = JSON.parse(require('node:fs').readFileSync(0, 'utf8'));
                    restoreRecoveryBackup({ artifact: require('node:fs').readFileSync(file), kit, recoveryKey, destination });
                `], { env: { ...process.env, MEDIFLOW_DATA_DIR: dir, MEDIFLOW_E2E_DISABLE_LEGACY_COPY: '1', TEST_PHASE: phase },
                    input: JSON.stringify({ file: path.join(f.root, 'synthetic.backup'), kit: f.kit, recoveryKey: f.recoveryKey, destination }),
                    encoding: 'utf8', timeout: 45_000 });
                assert.ifError(crash.error);
                assert.equal(crash.status, 86, crash.stderr || phase);
                const recovery = recoverSqliteSwapArtifacts(destination);
                assert.equal(recovery.status, 'RECOVERED', phase);
                if (recovery.status === 'RECOVERED') recovery.complete();
            }
            const restored = openVersionedSqliteDatabase(destination);
            try {
                if (!['success', 'committed', 'cleanup'].includes(phase)) {
                    assert.deepEqual(tableDigests(restored), empty, phase);
                    continue;
                }
                const rows = contents(restored);
                const settings = rows.settings as { key: string }[];
                const audit = rows.audit_events as { event_type: string }[];
                assert.equal(settings.filter(row => row.key === 'territorial.packs').length, 1);
                assert.equal(audit.filter(row => row.event_type === 'territorial.packs.preserved').length, 1);
                rows.settings = settings.filter(row => row.key !== 'territorial.packs');
                rows.audit_events = audit.filter(row => row.event_type !== 'territorial.packs.preserved');
                assert.deepEqual(Object.fromEntries(Object.entries(rows).map(([name, data]) => [name, rowDigest(data)])), expected, phase);
                assert.notEqual(readSqliteArchiveGeneration(restored), originalGeneration);
                assert.deepEqual(restored.prepare('SELECT * FROM archive_session_generations').all(), []);
                assert.deepEqual(restored.pragma('foreign_key_check'), []);
                const account = restored.prepare('SELECT encrypted_master_key, salt, recovery_wrapped_master_key, recovery_salt FROM users WHERE id=?').get(actor) as Record<string, string>;
                const unlock = await deriveUnlockMaterial('passphrase sintetica di recupero', Buffer.from(account.salt, 'base64'));
                const regular = await openUnlockWrapping(account.encrypted_master_key, unlock.kek);
                const recovery = await openRecoveryWrapping(account.recovery_wrapped_master_key, account.recovery_salt, f.recoveryKey);
                const notes = restored.prepare("SELECT notes FROM patients WHERE id='synthetic-patient'").pluck().get() as string;
                const [, iv, ciphertext] = notes.split(':');
                for (const key of [regular, recovery.masterKey]) {
                    assert.equal(await decryptData(ciphertext, iv, key), 'nota clinica sintetica recuperabile');
                }
            } finally { restored.close(); }
        }
    } finally { f.cleanup(); }
});
