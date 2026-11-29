import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import Database from 'better-sqlite3';
import fc from 'fast-check';
import { initializeSqliteSchema } from './sqlite-schema.ts';
import { createVerifiedSqliteSnapshotSync } from './sqlite-repair.ts';
import { CURRENT_SQLITE_SCHEMA_VERSION, openVersionedSqliteDatabase } from './sqlite-schema-open.ts';

const orphanIds = fc.uniqueArray(fc.integer({ min: 1, max: 50 }), { minLength: 1, maxLength: 4 });
const selectContent = 'SELECT content FROM entries ORDER BY content';

function withLegacyArchive(ids: number[], check: (file: string, directory: string, expected: string[]) => void): void {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'mediflow-legacy-orphans-'));
    try {
        const file = path.join(directory, 'medical.db');
        const connection = new Database(file);
        const expected = ids.map((id) => `synthetic-${id}`).sort();
        try {
            initializeSqliteSchema(connection);
            connection.pragma('foreign_keys = OFF');
            const add = connection.prepare('INSERT INTO entries (id, patient_id, type, date, content) VALUES (?, ?, ?, 0, ?)');
            for (const text of expected) add.run(text, 'synthetic-missing-patient', 'note', text);
        } finally {
            connection.close();
        }
        check(file, directory, expected);
    } finally {
        fs.rmSync(directory, { recursive: true, force: true });
    }
}

test('property: a verified original preserves preexisting orphan rows', () => {
    fc.assert(fc.property(orphanIds, (ids) => withLegacyArchive(ids, (file, directory, expected) => {
        const snapshot = path.join(directory, 'original.db');
        createVerifiedSqliteSnapshotSync(file, snapshot);
        const db = new Database(snapshot, { readonly: true, fileMustExist: true });
        try {
            assert.deepEqual(db.prepare(selectContent).pluck().all(), expected);
            assert.equal((db.pragma('foreign_key_check') as unknown[]).length, ids.length);
        } finally {
            db.close();
        }
    })), { seed: 2026113002, numRuns: 12 });
});

test('property: migration preserves preexisting orphan rows and keeps the archive usable', () => {
    fc.assert(fc.property(orphanIds, (ids) => withLegacyArchive(ids, (file, _directory, expected) => {
        const opened = openVersionedSqliteDatabase(file);
        try {
            assert.equal(opened.pragma('user_version', { simple: true }), CURRENT_SQLITE_SCHEMA_VERSION);
            assert.deepEqual(opened.prepare(selectContent).pluck().all(), expected);
            assert.equal((opened.pragma('foreign_key_check') as unknown[]).length, ids.length);
        } finally {
            opened.close();
        }
    })), { seed: 2026113003, numRuns: 12 });
});
