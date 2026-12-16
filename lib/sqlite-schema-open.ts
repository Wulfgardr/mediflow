import { freezeUnattestedBackupHistory } from './backup-import-provenance';
import Database from 'better-sqlite3';
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { initializeSqliteSchema } from './sqlite-schema';
import { schemaSnapshot, schemaDifferences } from './sqlite-schema-shape';
import { createVerifiedSqliteSnapshotSync } from './sqlite-repair';
import { initSqlitePragmas } from './sqlite-pragmas';
import { upgradeObservationTimestampDefault } from './sqlite-observation-schema-upgrade';
import { hasLegacyAgentMandateDurationSchema, upgradeAgentMandateDurationConstraint } from './sqlite-agent-mandate-duration-upgrade';
import { readSqliteArchiveGeneration } from './archive-generation';
import { initializeTerritorialPacks } from './territorial-pack-store';

// 1: the first versioned schema (C09). 2: ADR 0143 credentials. 3: archive generation (ADR 0144).
// 4: fonti protesica, originali e snapshot di provenienza.
// 11: drop of the durable review and headless SOAP tables, never written by the product.
// A version is validated without DDL at every start: any change to the canonical
// schema needs a new number, or the archives already stamped are refused.
export const CURRENT_SQLITE_SCHEMA_VERSION = 20;
// Same values as scripts/native-first-install-contract.json, which the native
// helper writes; sqlite-schema-open.test.ts reserves with the JSON and opens here.
const reservation = { applicationId: 1296451154, userVersion: 0 };

const ARCHIVE_ARTIFACT_SUFFIXES = new Set([
    '-wal', '-shm', '-journal', '.swap-recovery', '.maintenance-admission', '.maintenance-retired', '.reset-journal',
]);
const ARCHIVE_COPY_SUFFIX = /^(?:\.schema-original-v\d+-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\.db|\.bak-\d{8}-\d{9})(?:-wal|-shm|-journal)?$/u;
const SQLITE_SUPER_JOURNAL_SUFFIX = /^-mj(?:[0-9a-f]{8}|[0-9a-f]{6}9[0-9a-f]{2})$/u;

export class SqliteSchemaRecoveryRequiredError extends Error {
    readonly code = 'SQLITE_SCHEMA_RECOVERY_REQUIRED';
    constructor(readonly reason: string) {
        super(`SQLITE_SCHEMA_RECOVERY_REQUIRED: ${reason}`);
        this.name = 'SqliteSchemaRecoveryRequiredError';
    }
}

function deny(reason: string): never { throw new SqliteSchemaRecoveryRequiredError(reason); }

function findArchiveArtifact(databasePath: string): string | undefined {
    const base = path.basename(databasePath);
    const foldedBase = base.toLowerCase();
    return fs.readdirSync(path.dirname(databasePath)).find(name => {
        if (name === base) return true;
        if (name.slice(0, base.length).toLowerCase() !== foldedBase) return false;
        const suffix = name.slice(base.length).toLowerCase();
        return ARCHIVE_ARTIFACT_SUFFIXES.has(suffix) || ARCHIVE_COPY_SUFFIX.test(suffix)
            || SQLITE_SUPER_JOURNAL_SUFFIX.test(suffix) || suffix.startsWith('.old-') || suffix.startsWith('.repair-tmp');
    });
}

// POSIX close() releases every lock this process holds on the inode, SQLite's included,
// so permissions are fixed by path (chmod opens nothing) and verified with lstat around it.
// The data directory is already owner-only, so no other user can swap the file in between.
function ensurePrivateArchiveFiles(databasePath: string): void {
    if (process.platform === 'win32') return;
    for (const file of [databasePath, `${databasePath}-wal`, `${databasePath}-shm`]) {
        let before: fs.Stats;
        try { before = fs.lstatSync(file); }
        catch (error) {
            if (file !== databasePath && (error as NodeJS.ErrnoException).code === 'ENOENT') continue;
            throw error;
        }
        if (!before.isFile() || before.uid !== process.getuid?.()) deny('archive file is not a regular owner-owned file');
        if ((before.mode & 0o7777) === 0o600) continue;
        fs.chmodSync(file, 0o600);
        const after = fs.lstatSync(file);
        if (!after.isFile() || after.dev !== before.dev || after.ino !== before.ino || (after.mode & 0o7777) !== 0o600)
            deny('archive file changed during permission admission');
    }
}

function assertIntegrity(connection: Database.Database): void {
    const integrity = connection.pragma('integrity_check') as { integrity_check: string }[];
    if (integrity.length !== 1 || integrity[0].integrity_check !== 'ok') deny('integrity check failed');
}

// Orphan rows already in an archive are repairable data, not a reason to lock
// the clinician out. Migration must not add any.
function foreignKeyViolations(connection: Database.Database): string {
    return JSON.stringify(connection.pragma('foreign_key_check'));
}

function assertCanonical(connection: Database.Database, canonical: Database.Database): void {
    // Views are outside the supported schema; never omit them from admission.
    if (connection.prepare("SELECT 1 FROM sqlite_schema WHERE type='view' LIMIT 1").get()) deny('unsupported view');
    // Every product table must match exactly; a table MediFlow does not own is left alone.
    const expected = schemaSnapshot(canonical);
    const differences = schemaDifferences(expected, schemaSnapshot(connection)).filter(({ table }) => table in expected);
    if (differences.length) deny(`unsupported schema (${differences[0].table}.${differences[0].aspect})`);
}

/** Open is the only authority to create or migrate; importing this module is inert. */
export function openVersionedSqliteDatabase(databasePath: string, openConnection = (file: string) => new Database(file, { fileMustExist: true }),
    options: { prepareReplacement?: boolean } = {}): Database.Database {
    let created = false;
    let before: fs.Stats;
    try { before = fs.lstatSync(databasePath); }
    catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
        const artifact = findArchiveArtifact(databasePath);
        if (artifact !== undefined && !fs.existsSync(databasePath)) {
            deny(`missing database in an existing archive (${JSON.stringify(artifact)})`);
        }
        // Another first-start worker may have won after lstat. It must finish
        // its own admission; this process never promotes its empty file.
        try {
            const fd = fs.openSync(databasePath, 'wx', 0o600);
            fs.closeSync(fd);
            created = true;
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
        }
        before = fs.lstatSync(databasePath);
    }
    if (!before.isFile() || before.isSymbolicLink()) deny('database is not a regular file');
    if (!created && before.size === 0) {
        // Observe an already-running first writer for at most SQLite's existing
        // busy window. An abandoned/truncated file is never initialized here.
        const deadline = performance.now() + 5000;
        const waiter = new Int32Array(new SharedArrayBuffer(4));
        while (before.size === 0 && performance.now() < deadline) {
            Atomics.wait(waiter, 0, 0, 50);
            const current = fs.lstatSync(databasePath);
            if (current.dev !== before.dev || current.ino !== before.ino || !current.isFile()) deny('database identity changed');
            before = current;
        }
        if (before.size === 0) deny('empty file has no first-install reservation');
    }

    ensurePrivateArchiveFiles(databasePath);
    const connection = openConnection(databasePath);
    let snapshot: string | undefined;
    let committed = false;
    try {
        // Connection-only settings precede admission. WAL changes the database
        // header and therefore follows the verified original and schema commit.
        connection.pragma('busy_timeout = 5000');
        const needsMandateDurationRebuild = Number(connection.pragma('user_version', { simple: true })) < CURRENT_SQLITE_SCHEMA_VERSION
            && hasLegacyAgentMandateDurationSchema(connection);
        connection.pragma(`foreign_keys = ${needsMandateDurationRebuild ? 'OFF' : 'ON'}`);
        connection.pragma('synchronous = FULL');
        try {
            connection.transaction(() => {
                const current = fs.lstatSync(databasePath);
                if (current.dev !== before.dev || current.ino !== before.ino || !current.isFile()) deny('database identity changed');
                const version = Number(connection.pragma('user_version', { simple: true }));
                if (!Number.isSafeInteger(version) || version < 0 || version > CURRENT_SQLITE_SCHEMA_VERSION) deny('newer or unsupported schema version');
                const applicationId = Number(connection.pragma('application_id', { simple: true }));
                const objects = connection.prepare("SELECT type, name FROM sqlite_schema WHERE name NOT GLOB 'sqlite_*'").all();
                const reserved = version === reservation.userVersion && applicationId === reservation.applicationId && objects.length === 0;
                const fresh = (created && version === 0 && applicationId === 0 && objects.length === 0) || reserved;
                if (!fresh && applicationId !== 0) deny('unsupported database application identity');
                if (!fresh && objects.length === 0) deny('empty database has no first-install reservation');
                assertIntegrity(connection);

                const canonical = new Database(':memory:');
                try {
                    canonical.pragma('foreign_keys = ON');
                    initializeSqliteSchema(canonical);
                    if (version === CURRENT_SQLITE_SCHEMA_VERSION) {
                        assertCanonical(connection, canonical);
                        if (!options.prepareReplacement) initializeTerritorialPacks(connection, 'existing');
                        return;
                    }
                    if (!fresh) {
                        snapshot = `${databasePath}.schema-original-v${version}-${randomUUID()}.db`;
                        createVerifiedSqliteSnapshotSync(databasePath, snapshot);
                        const afterCopy = fs.lstatSync(databasePath);
                        if (afterCopy.dev !== before.dev || afterCopy.ino !== before.ino) deny('database identity changed during snapshot');
                    }
                    const violationsBefore = foreignKeyViolations(connection);
                    const introducesOriginIndex = !connection.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='portable_import_origins'").get();
                    initializeSqliteSchema(connection);
                    if (!fresh && introducesOriginIndex) freezeUnattestedBackupHistory(connection);
                    if (connection.prepare("SELECT 1 FROM pragma_table_info('therapies') WHERE name='start_date' AND [notnull]=1").get()) {
                        const legacy = new Database(':memory:');
                        try {
                            const ddl = canonical.prepare("SELECT sql FROM sqlite_schema WHERE tbl_name='therapies' AND sql IS NOT NULL ORDER BY type DESC").pluck().all();
                            for (const statement of ddl) legacy.exec(String(statement).replace('start_date INTEGER', 'start_date INTEGER NOT NULL'));
                            if (JSON.stringify(schemaSnapshot(connection).therapies) !== JSON.stringify(schemaSnapshot(legacy).therapies)) deny('unsupported therapy schema');
                        } finally { legacy.close(); }
                        connection.exec(`
                            ALTER TABLE therapies ADD COLUMN preserved_start INTEGER;
                            UPDATE therapies SET preserved_start = start_date;
                            ALTER TABLE therapies DROP COLUMN start_date;
                            ALTER TABLE therapies RENAME COLUMN preserved_start TO start_date;
                        `);
                    }
                    upgradeObservationTimestampDefault(connection, canonical);
                    upgradeAgentMandateDurationConstraint(connection, canonical);
                    assertCanonical(connection, canonical);
                    assertIntegrity(connection);
                    if (foreignKeyViolations(connection) !== violationsBefore) deny('migration changed foreign key violations');
                    if (!options.prepareReplacement) initializeTerritorialPacks(connection, fresh ? 'new' : 'existing');
                    connection.pragma('application_id = 0');
                    connection.pragma(`user_version = ${CURRENT_SQLITE_SCHEMA_VERSION}`);
                } finally { canonical.close(); }
            }).immediate();
            committed = true;
        } finally {
            connection.pragma('foreign_keys = ON');
        }
        readSqliteArchiveGeneration(connection);
        initSqlitePragmas(connection);
        ensurePrivateArchiveFiles(databasePath);
        return connection;
    } catch (error) {
        // After a rollback the archive is still the original: keeping one more
        // full copy per failed start would only fill the disk.
        const rolledBack = !committed && !connection.inTransaction;
        connection.close();
        if (snapshot && rolledBack) fs.rmSync(snapshot, { force: true });
        throw error;
    }
}
