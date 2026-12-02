import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import fc from 'fast-check';
import { CURRENT_SQLITE_SCHEMA_VERSION, openVersionedSqliteDatabase } from './sqlite-schema-open.ts';

const payload = 'synthetic installation file';
const databaseName = 'medical.db';

function withDirectory(check: (directory: string) => void): void {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'mediflow-first-install-'));
    try {
        check(directory);
    } finally {
        fs.rmSync(directory, { recursive: true, force: true });
    }
}

test('property: first installation accepts unrelated runtime files and leaves them intact', () => {
    const runtimeFiles = fc.subarray(['.DS_Store', 'local-api-token', 'local-web-backend.pid',
        'local-api-tls-proxy.pid', 'runtime-status.json']);
    const prefixedFiles = fc.uniqueArray(fc.tuple(
        fc.constantFrom('', '.notes-', '-backup-', '-wal.', '-journal.', '.swap-recovery.', '.schema-original-v', '.bak-', '-mj-'),
        fc.nat(),
    ).map(([stem, id]) => `${databaseName}${stem}${id}.txt`), { minLength: 1, maxLength: 5 });
    const siblings = fc.tuple(runtimeFiles, prefixedFiles).map(([runtime, prefixed]) => [...runtime, ...prefixed]);
    fc.assert(fc.property(siblings, (names) => withDirectory((directory) => {
        for (const name of names) fs.writeFileSync(path.join(directory, name), payload);
        const database = openVersionedSqliteDatabase(path.join(directory, databaseName));
        try {
            assert.equal(database.pragma('user_version', { simple: true }), CURRENT_SQLITE_SCHEMA_VERSION);
            for (const name of names) assert.equal(fs.readFileSync(path.join(directory, name), 'utf8'), payload);
        } finally {
            database.close();
        }
    })), { seed: 2026112998, numRuns: 16 });
});

test('property: archive remnants block first installation without changing the directory', () => {
    const original = fc.tuple(fc.nat(), fc.uuid()).map(([version, id]) => `medical.db.schema-original-v${version}-${id}.db`);
    const remnants = fc.uniqueArray(fc.oneof(
        fc.constantFrom('medical.db-wal', 'medical.db-shm', 'medical.db-journal', 'medical.db.swap-recovery',
            'medical.db.maintenance-admission', 'medical.db.reset-journal', 'medical.db.old-4321-0', 'medical.db.repair-tmp-boot-4321'),
        original,
    ), { minLength: 1, maxLength: 5 });
    fc.assert(fc.property(remnants, (names) => withDirectory((directory) => {
        for (const name of names) fs.writeFileSync(path.join(directory, name), payload);
        assert.throws(() => openVersionedSqliteDatabase(path.join(directory, databaseName)),
            { code: 'SQLITE_SCHEMA_RECOVERY_REQUIRED' });
        assert.deepEqual(fs.readdirSync(directory).sort(), [...names].sort());
        for (const name of names) assert.equal(fs.readFileSync(path.join(directory, name), 'utf8'), payload);
    })), { seed: 2026112999, numRuns: 16 });
});
