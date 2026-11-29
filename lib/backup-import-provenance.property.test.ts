import assert from 'node:assert/strict';
import test from 'node:test';
import Database from 'better-sqlite3';
import fc from 'fast-check';
import {
    ensurePortableImportOriginsSchema,
    freezeUnattestedBackupHistory,
    recordPortableImportOrigin,
    therapyCommandOrigin,
} from './backup-import-provenance.ts';

const DEFAULT_SEED = 2026112991;
const SEED = process.env.MEDIFLOW_PROPERTY_SEED === 'random'
    ? Date.now()
    : Number(process.env.MEDIFLOW_PROPERTY_SEED ?? DEFAULT_SEED);

const idArb = fc
    .array(fc.constantFrom('a', 'b', 'c', 'd', 'e', 'f', '0', '1', '2', '3'), { minLength: 4, maxLength: 14 })
    .map((chars) => `id_${chars.join('')}`);

function makeInMemoryProvenanceDb(): Database.Database {
    const db = new Database(':memory:');
    db.pragma('foreign_keys = ON');
    db.exec(`
        CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
        CREATE TABLE audit_events (
            event_id TEXT PRIMARY KEY,
            event_type TEXT NOT NULL,
            occurred_at INTEGER NOT NULL,
            outcome TEXT NOT NULL,
            actor_type TEXT NOT NULL,
            actor_ref TEXT NOT NULL,
            subject_type TEXT NOT NULL,
            source_surface TEXT NOT NULL
        );
        CREATE TABLE therapy_status_commands (command_id TEXT PRIMARY KEY);
    `);
    ensurePortableImportOriginsSchema(db);
    return db;
}

test('property (D03/provenance): portable_import_origins distinguishes local vs imported commands and stays append-only', () => {
    fc.assert(
        fc.property(
            idArb,
            idArb,
            idArb,
            (importEventId, importedCmd, localCmd) => {
                fc.pre(importedCmd !== localCmd);
                const db = makeInMemoryProvenanceDb();
                try {
                    db.prepare("INSERT INTO audit_events VALUES (?,'backup.portable.imported',1700000000,'success','user','synth','backup','web')").run(importEventId);
                    assert.equal(therapyCommandOrigin(db, importedCmd), 'local');
                    assert.equal(therapyCommandOrigin(db, localCmd), 'local');
                    recordPortableImportOrigin(db, 'therapy_command', importedCmd, importEventId);
                    assert.equal(therapyCommandOrigin(db, importedCmd), 'imported');
                    assert.equal(therapyCommandOrigin(db, localCmd), 'local');
                    assert.throws(
                        () => db.prepare("UPDATE portable_import_origins SET origin = 'unattested' WHERE ref = ?").run(importedCmd),
                        /append-only/u,
                    );
                    assert.throws(
                        () => db.prepare('DELETE FROM portable_import_origins WHERE ref = ?').run(importedCmd),
                        /append-only/u,
                    );
                } finally {
                    db.close();
                }
            },
        ),
        { seed: SEED, numRuns: 30, interruptAfterTimeLimit: 5000 },
    );
});

test('property (D03/provenance): freezeUnattestedBackupHistory requires a transaction, marks pre-existing history unattested after import, and is idempotent', () => {
    fc.assert(
        fc.property(
            idArb,
            idArb,
            idArb,
            (importEventId, preExistingCmd, importedCmd) => {
                fc.pre(preExistingCmd !== importedCmd);
                const db = makeInMemoryProvenanceDb();
                try {
                    assert.throws(() => freezeUnattestedBackupHistory(db), /transaction/u);

                    db.prepare('INSERT INTO therapy_status_commands VALUES (?)').run(preExistingCmd);
                    db.transaction(() => freezeUnattestedBackupHistory(db))();
                    assert.equal(therapyCommandOrigin(db, preExistingCmd), 'local');

                    db.prepare("INSERT INTO audit_events VALUES (?,'backup.portable.imported',1700000000,'success','user','synth','backup','web')").run(importEventId);
                    db.prepare('INSERT INTO therapy_status_commands VALUES (?)').run(importedCmd);
                    recordPortableImportOrigin(db, 'therapy_command', importedCmd, importEventId);

                    db.transaction(() => freezeUnattestedBackupHistory(db))();
                    assert.equal(therapyCommandOrigin(db, preExistingCmd), 'unattested');
                    assert.equal(therapyCommandOrigin(db, importedCmd), 'imported');
                    const cmdCount = (db.prepare("SELECT COUNT(*) AS n FROM portable_import_origins WHERE kind = 'therapy_command'").get() as { n: number }).n;
                    assert.equal(cmdCount, 2);
                } finally {
                    db.close();
                }
            },
        ),
        { seed: SEED + 1, numRuns: 25, interruptAfterTimeLimit: 5000 },
    );
});
