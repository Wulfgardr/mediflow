import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import Database from 'better-sqlite3';
import fc from 'fast-check';
import {
    backupSqliteDatabase,
    copySqliteDatabaseSync,
    replaceSqliteDatabase,
} from './sqlite-repair.ts';

const DEFAULT_SEED = 2026112975;
const SEED = process.env.MEDIFLOW_PROPERTY_SEED === 'random'
    ? Date.now()
    : Number(process.env.MEDIFLOW_PROPERTY_SEED ?? DEFAULT_SEED);

const labelArb = fc
    .array(fc.constantFrom('a', 'b', 'c', 'd', 'e', 'f', '0', '1', '2', '3'), { minLength: 3, maxLength: 16 })
    .map((chars) => `synth_${chars.join('')}`);

function seedDb(dbPath: string, rows: string[], journalMode: 'wal' | 'delete'): Database.Database {
    const db = new Database(dbPath);
    db.pragma(`journal_mode = ${journalMode}`);
    db.exec('CREATE TABLE synthetic_items (id INTEGER PRIMARY KEY, label TEXT NOT NULL)');
    const stmt = db.prepare('INSERT INTO synthetic_items (label) VALUES (?)');
    for (const label of rows) stmt.run(label);
    return db;
}

function readLabels(dbPath: string): string[] {
    const db = new Database(dbPath, { readonly: true, fileMustExist: true });
    try {
        return (db.prepare('SELECT label FROM synthetic_items ORDER BY id').all() as Array<{ label: string }>).map((r) => r.label);
    } finally {
        db.close();
    }
}

test('property: sqlite backup and replace preserve committed WAL rows and enforce owner-only permissions', { skip: process.platform === 'win32' }, async () => {
    await fc.assert(
        fc.asyncProperty(
            fc.array(labelArb, { minLength: 1, maxLength: 4 }),
            fc.array(labelArb, { minLength: 1, maxLength: 4 }),
            async (liveRows, nextRows) => {
                const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mediflow-pbt-repair-'));
                const sourcePath = path.join(dir, 'next.db');
                const destPath = path.join(dir, 'live.db');
                const backupPath = path.join(dir, 'live.db.bak');
                let live: Database.Database | null = null;
                let reopened: Database.Database | null = null;
                try {
                    seedDb(sourcePath, nextRows, 'wal').close();
                    fs.chmodSync(sourcePath, 0o644);
                    live = seedDb(destPath, liveRows, 'wal');
                    fs.chmodSync(destPath, 0o644);

                    await replaceSqliteDatabase({
                        sourcePath,
                        destPath,
                        backupPath,
                        connection: live,
                        reopenConnection: () => {
                            reopened = new Database(destPath);
                        },
                    });

                    assert.equal(fs.statSync(destPath).mode & 0o077, 0);
                    assert.equal(fs.statSync(backupPath).mode & 0o077, 0);
                    assert.deepEqual(readLabels(backupPath), liveRows);
                    assert.deepEqual(readLabels(destPath), nextRows);
                    const mod = (await import('./sqlite-repair.ts')) as {
                        hasSqliteSwapArtifacts?: (file: string) => boolean;
                        recoverSqliteSwapArtifacts?: (file: string) => { status: string };
                    };
                    if (typeof mod.hasSqliteSwapArtifacts === 'function') {
                        assert.equal(mod.hasSqliteSwapArtifacts(destPath), false);
                    }
                    if (typeof mod.recoverSqliteSwapArtifacts === 'function') {
                        assert.equal(mod.recoverSqliteSwapArtifacts(destPath).status, 'CLEAN');
                    }
                } finally {
                    (reopened as Database.Database | null)?.close();
                    if (live?.open) live.close();
                    fs.rmSync(dir, { recursive: true, force: true });
                }
            },
        ),
        { seed: SEED, numRuns: 10, interruptAfterTimeLimit: 10000 },
    );
});

test('property: backupSqliteDatabase and copySqliteDatabaseSync preserve committed WAL rows', async () => {
    await fc.assert(
        fc.asyncProperty(
            fc.array(labelArb, { minLength: 1, maxLength: 5 }),
            async (rows) => {
                const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mediflow-pbt-copy-'));
                const srcPath = path.join(dir, 'src.db');
                const bakPath = path.join(dir, 'bak.db');
                const syncPath = path.join(dir, 'sync.db');
                const db = seedDb(srcPath, rows, 'wal');
                try {
                    await backupSqliteDatabase(srcPath, bakPath);
                    copySqliteDatabaseSync(srcPath, syncPath);
                    assert.deepEqual(readLabels(bakPath), rows);
                    assert.deepEqual(readLabels(syncPath), rows);
                } finally {
                    db.close();
                    fs.rmSync(dir, { recursive: true, force: true });
                }
            },
        ),
        { seed: SEED + 1, numRuns: 10, interruptAfterTimeLimit: 10000 },
    );
});

test('property: createVerifiedSqliteSnapshotSync produces an intact owner-only snapshot when exported', { skip: process.platform === 'win32' }, async (t) => {
    const mod = (await import('./sqlite-repair.ts')) as {
        createVerifiedSqliteSnapshotSync?: (src: string, dst: string) => void;
    };
    if (typeof mod.createVerifiedSqliteSnapshotSync !== 'function') {
        t.skip('createVerifiedSqliteSnapshotSync not exported in this historical revision');
        return;
    }
    const createSnapshot = mod.createVerifiedSqliteSnapshotSync;
    fc.assert(
        fc.property(
            fc.array(labelArb, { minLength: 1, maxLength: 4 }),
            (rows) => {
                const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mediflow-pbt-snap-'));
                const srcPath = path.join(dir, 'src.db');
                const snapPath = path.join(dir, 'snap.db');
                const db = seedDb(srcPath, rows, 'wal');
                try {
                    createSnapshot(srcPath, snapPath);
                    assert.deepEqual(readLabels(snapPath), rows);
                    assert.equal(fs.statSync(snapPath).mode & 0o077, 0);
                } finally {
                    db.close();
                    fs.rmSync(dir, { recursive: true, force: true });
                }
            },
        ),
        { seed: SEED + 2, numRuns: 8, interruptAfterTimeLimit: 10000 },
    );
});
