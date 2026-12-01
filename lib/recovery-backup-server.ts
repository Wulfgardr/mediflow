import { restrictNewPrivateDirectory } from '../scripts/windows-private-directory.mjs';
import { assertAmbulatoryCommandPredecessorRecoverySchema } from './ambulatory-destructive-command-recovery-schema';
import { captureAmbulatoryCommands, preserveAmbulatoryCommands } from './ambulatory-destructive-command-backup';
import { captureTherapyStatusCommands, preserveTherapyStatusCommands } from './therapy-status-command-backup';
import fs from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';
import { copySqliteDatabaseSync, createVerifiedSqliteSnapshotSync, hasSqliteSwapArtifacts, replaceSqliteDatabase } from './sqlite-repair';
import { CURRENT_SQLITE_SCHEMA_VERSION, openVersionedSqliteDatabase } from './sqlite-schema-open';
import { readSqliteArchiveGeneration, rotateSqliteArchiveGeneration } from './archive-generation';
import { hasOnlyRetiredMaintenanceEvidence, runWithSqliteMaintenance } from './sqlite-maintenance-admission.mjs';
import { assertRecoveryDatabaseBytes, MAX_RECOVERY_DATABASE_BYTES, type RecoveryKit } from './recovery-backup';
import { MAX_STREAMED_RECOVERY_DATABASE_BYTES, readRecoveryBackup, RECOVERY_BLOCK_BYTES } from './recovery-backup-stream';
import { hashAccessVerifier, openRecoveryWrapping } from './security/unlock-credential';
import { validateRecoveryAuditSchema } from './sqlite-schema';
import { TERRITORIAL_PACK_INITIALIZATION_KEY, TERRITORIAL_PACK_OWNER } from './territorial-packs';
import { RecoverySnapshotRefusedError, type RecoveryBackupRefusal } from './recovery-backup-refusal';

function fail(): never { throw new Error('RECOVERY_BACKUP_PREFLIGHT_FAILED'); }
function refuse(reason: RecoveryBackupRefusal): never { throw new RecoverySnapshotRefusedError(reason); }
function quote(identifier: string): string { return '"' + identifier.replaceAll('"', '""') + '"'; }

/** Validate only an isolated candidate; missing tables must never be rebuilt by a migration. */
function validateCandidate(file: string, prepareReplacement = false): Database.Database {
    const probe = new Database(file, { readonly: true, fileMustExist: true });
    try {
        if (![3, 4, 5, 6, 9, 10, 11, 12, 13, 14, 15, 16, 17, CURRENT_SQLITE_SCHEMA_VERSION].includes(Number(probe.pragma('user_version', { simple: true })))) refuse('archive_schema_unsupported');
        if (probe.pragma('integrity_check', { simple: true }) !== 'ok'
            || (probe.pragma('foreign_key_check') as unknown[]).length !== 0) refuse('archive_inconsistent');
        if (probe.pragma('user_version', { simple: true }) !== CURRENT_SQLITE_SCHEMA_VERSION) assertAmbulatoryCommandPredecessorRecoverySchema(probe);
    } finally { probe.close(); }
    const candidate = openVersionedSqliteDatabase(file, undefined, { prepareReplacement });
    try { validateRecoveryAuditSchema(candidate); captureTherapyStatusCommands(candidate); captureAmbulatoryCommands(candidate); return candidate; }
    catch (error) { candidate.close(); throw error; }
}

export function recoveryBackupCapacity(connection: Database.Database): 'archive_limit' | 'local_space' | null {
    const occupied = connection.transaction(() => {
        const pageSize = Number(connection.pragma('page_size', { simple: true }));
        const pages = Number(connection.pragma('page_count', { simple: true }));
        const freePages = Number(connection.pragma('freelist_count', { simple: true }));
        return pageSize * (pages - freePages);
    })();
    if (occupied >= MAX_STREAMED_RECOVERY_DATABASE_BYTES * 0.8) return 'archive_limit';
    const disk = fs.statfsSync(path.dirname(connection.name));
    return disk.bavail * disk.bsize < occupied * 1.25 ? 'local_space' : null;
}

function prepareRecoverySnapshot(connection: Database.Database, actorId: string) {
    const root = fs.mkdtempSync(path.join(path.dirname(connection.name), '.recovery-backup-'));
    const file = path.join(root, 'snapshot.db');
    const remove = () => fs.rmSync(root, { recursive: true, force: true });
    try {
        restrictNewPrivateDirectory(root);
        copySqliteDatabaseSync(connection.name, file);
        fs.chmodSync(file, 0o600);
        const candidate = validateCandidate(file);
        try {
            const account = candidate.prepare(`SELECT encrypted_master_key, recovery_wrapped_master_key, recovery_salt,
                recovery_verifier_hash FROM users WHERE id = ? AND role = 'admin'`).get(actorId) as Record<string, unknown> | undefined;
            if (!account || typeof account.encrypted_master_key !== 'string' || !account.encrypted_master_key.startsWith('v3:')
                || !account.recovery_wrapped_master_key || !account.recovery_salt || !account.recovery_verifier_hash) refuse('recovery_wrapping_missing');
            // openVersionedSqliteDatabase can switch WAL on, but performs no schema writes at this version.
            candidate.pragma('wal_checkpoint(TRUNCATE)');
            candidate.pragma('journal_mode = DELETE');
        } finally { candidate.close(); }
        return { file, size: fs.statSync(file).size, remove };
    } catch (error) {
        remove();
        throw error;
    }
}

export function createRecoverySnapshot(connection: Database.Database, actorId: string): Uint8Array {
    const snapshot = prepareRecoverySnapshot(connection, actorId);
    try {
        if (snapshot.size > MAX_RECOVERY_DATABASE_BYTES) refuse('archive_too_large');
        const bytes = fs.readFileSync(snapshot.file);
        assertRecoveryDatabaseBytes(bytes);
        return bytes;
    } finally { snapshot.remove(); }
}

export function createRecoverySnapshotStream(connection: Database.Database, actorId: string,
    { signal, assertCurrent }: { signal?: AbortSignal; assertCurrent?: () => void } = {}) {
    signal?.throwIfAborted();
    const snapshot = prepareRecoverySnapshot(connection, actorId);
    let descriptor: number | undefined;
    let abort: (() => void) | undefined;
    let disposed = false;
    const dispose = () => {
        if (disposed) return;
        disposed = true;
        if (abort) signal?.removeEventListener('abort', abort);
        try { if (descriptor !== undefined) fs.closeSync(descriptor); }
        finally { descriptor = undefined; snapshot.remove(); }
    };
    try {
        if (snapshot.size > MAX_STREAMED_RECOVERY_DATABASE_BYTES) refuse('archive_too_large');
        descriptor = fs.openSync(snapshot.file, 'r');
        if (process.platform !== 'win32') snapshot.remove();
        let remaining = snapshot.size;
        const body = new ReadableStream<Uint8Array<ArrayBuffer>>({
            start(controller) {
                abort = () => {
                    try { dispose(); }
                    catch (error) { controller.error(error); return; }
                    controller.error(signal?.reason);
                };
                signal?.addEventListener('abort', abort, { once: true });
            },
            pull(controller) {
                if (descriptor === undefined) return;
                try {
                    assertCurrent?.();
                    const chunk = new Uint8Array(Math.min(RECOVERY_BLOCK_BYTES, remaining));
                    const read = fs.readSync(descriptor, chunk);
                    if (read === 0) fail();
                    remaining -= read;
                    controller.enqueue(chunk.subarray(0, read));
                    if (remaining === 0) {
                        dispose();
                        controller.close();
                    }
                } catch (error) {
                    dispose();
                    controller.error(error);
                }
            },
            cancel: dispose,
        }, { highWaterMark: 0 });
        return { body, size: snapshot.size };
    } catch (error) {
        dispose();
        throw error;
    }
}

function isHostBootstrap(destination: Database.Database): boolean {
    const rows = destination.prepare('SELECT key,value FROM settings').all() as { key: string; value: string }[];
    const events = destination.prepare('SELECT * FROM audit_events').all() as Record<string, unknown>[];
    if (rows.length !== 1 || rows[0].key !== TERRITORIAL_PACK_INITIALIZATION_KEY
        || rows[0].value !== JSON.stringify({ schemaVersion: 'mediflow.territorial-packs.initialization.v1', origin: 'new' })
        || events.length !== 1) return false;
    const { event_id, occurred_at, created_at, ...event } = events[0];
    return typeof event_id === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u.test(event_id)
        && Number.isSafeInteger(occurred_at) && (occurred_at as number) > 0 && created_at === occurred_at
        && JSON.stringify(event) === JSON.stringify({ schema_version: 1, event_type: 'territorial.packs.initialized',
            outcome: 'success', actor_type: 'system', actor_ref: TERRITORIAL_PACK_OWNER, subject_type: 'settings',
            subject_ref: 'territorial.packs', source_surface: 'job', request_id: null,
            redacted_metadata: JSON.stringify({ flags: ['before:core', 'after:core', 'origin:new'] }),
            proposer_ref: null, mandate_ref: null, model_provider: null });
}

/** Only the exact host bootstrap is exempt from the otherwise empty destination requirement. */
function assertEmptyDestination(file: string): void {
    // A pre-existing native administrative bearer is authority, even without account rows.
    if (process.env.MEDIFLOW_LOCAL_API_TOKEN || fs.existsSync(path.join(path.dirname(file), 'local-api-token'))) fail();
    if (!fs.existsSync(file)) {
        // Admission validates its own sidecar; it is not evidence that clinical data existed.
        if (fs.readdirSync(path.dirname(file)).some(name => name.startsWith(path.basename(file))
            && name !== path.basename(file) + '.maintenance-admission'
            && !(name === path.basename(file) + '.maintenance-retired' && hasOnlyRetiredMaintenanceEvidence(file)))) fail();
        return;
    }
    if (!fs.lstatSync(file).isFile() || fs.lstatSync(file).isSymbolicLink() || hasSqliteSwapArtifacts(file)) fail();
    const destination = new Database(file, { readonly: true, fileMustExist: true });
    try {
        if (destination.pragma('user_version', { simple: true }) !== CURRENT_SQLITE_SCHEMA_VERSION
            || destination.pragma('integrity_check', { simple: true }) !== 'ok') fail();
        readSqliteArchiveGeneration(destination);
        const tables = destination.prepare("SELECT name FROM sqlite_schema WHERE type = 'table' AND name NOT GLOB 'sqlite_*'").all() as { name: string }[];
        if (!isHostBootstrap(destination)) fail();
        for (const { name } of tables) {
            if (name === 'settings' || name === 'audit_events') continue;
            if (name !== 'archive_generation' && destination.prepare(`SELECT 1 FROM ${quote(name)} LIMIT 1`).get()) fail();
        }
    } finally { destination.close(); }
}

/** Offline only. The caller owns the local process, not a Web session or a second maintenance owner. */
export async function restoreRecoveryBackup(options: {
    artifact: Uint8Array | Blob; kit: RecoveryKit; recoveryKey: string; destination: string;
}): Promise<{ archiveGeneration: string; username: string }> {
    const requested = path.resolve(options.destination);
    const parent = fs.realpathSync(path.dirname(requested));
    if (path.basename(requested) !== 'medical.db') fail();
    const destination = path.join(parent, 'medical.db');
    // Wrong/missing key, truncated data and failed authentication never open the destination for writes.
    const recovered = await openRecoveryWrapping(options.kit.wrappedMasterKey, options.kit.salt, options.recoveryKey);
    const root = fs.mkdtempSync(path.join(parent, '.recovery-restore-'));
    const source = path.join(root, 'snapshot.db');
    try {
        restrictNewPrivateDirectory(root);
        const descriptor = fs.openSync(source, 'wx', 0o600);
        try {
            await readRecoveryBackup(options.artifact, recovered.masterKey, chunk => fs.writeFileSync(descriptor, chunk));
        } finally { fs.closeSync(descriptor); }
        const verifierHash = await hashAccessVerifier(recovered.verifier);
        const accountProbe = new Database(source, { readonly: true, fileMustExist: true });
        try {
            const account = accountProbe.prepare(`SELECT recovery_wrapped_master_key, recovery_salt, recovery_verifier_hash
                FROM users WHERE username = ? AND role = 'admin' AND encrypted_master_key LIKE 'v3:%'`).get(options.kit.username) as Record<string, unknown> | undefined;
            if (!account || account.recovery_wrapped_master_key !== options.kit.wrappedMasterKey
                || account.recovery_salt !== options.kit.salt || account.recovery_verifier_hash !== verifierHash) fail();
        } finally { accountProbe.close(); }
        validateCandidate(source, true).close();
        assertEmptyDestination(destination);
        let archiveGeneration = '';
        await runWithSqliteMaintenance(destination, { timeoutMs: 1000 }, async () => {
            // Recheck after exclusion; a competing setup must not be overwritten.
            assertEmptyDestination(destination);
            if (!fs.existsSync(destination)) {
                // Initialize only an isolated empty database, then publish it exclusively under admission.
                // The existing opener deliberately refuses missing files beside protocol artifacts.
                const blank = path.join(root, 'blank.db');
                openVersionedSqliteDatabase(blank).close();
                createVerifiedSqliteSnapshotSync(blank, destination);
            }
            const current = openVersionedSqliteDatabase(destination);
            let installed: Database.Database | undefined;
            try {
                const therapyCommands = captureTherapyStatusCommands(current);
                const ambulatoryCommands = captureAmbulatoryCommands(current);
                await replaceSqliteDatabase({ sourcePath: source, destPath: destination, connection: current,
                    prepareReplacement: staging => {
                        const replacement = validateCandidate(staging, true);
                        try { replacement.transaction(() => {
                            preserveTherapyStatusCommands(therapyCommands, replacement); preserveAmbulatoryCommands(ambulatoryCommands, replacement);
                            archiveGeneration = rotateSqliteArchiveGeneration(replacement);
                            replacement.prepare('DELETE FROM archive_session_generations').run();
                        }).immediate(); } finally { replacement.close(); }
                    },
                    reopenConnection: () => { installed = validateCandidate(destination); return installed; },
                });
            } finally {
                if (current.open) current.close();
                if (installed?.open) installed.close();
            }
        });
        return { archiveGeneration, username: options.kit.username };
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
}
