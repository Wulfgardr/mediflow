import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';
import fc from 'fast-check';

if (process.env.MEDIFLOW_PROPERTY_FRESH_BOOT_WORKER === '1') {
    const server = await import('./db-server.ts');
    (server as Partial<typeof server>).openDbServer?.();
} else test('property: a first start creates the tables used by the workspace', () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'mediflow-fresh-db-'));
    try {
        const boot = spawnSync(process.execPath, ['scripts/run-strip-types.mjs', fileURLToPath(import.meta.url)], {
            env: { ...process.env, MEDIFLOW_DATA_DIR: directory, MEDIFLOW_PROPERTY_FRESH_BOOT_WORKER: '1' },
            encoding: 'utf8',
            timeout: 15_000,
        });
        assert.equal(boot.status, 0, boot.stderr || boot.stdout || boot.error?.message);
        const inspection = new Database(path.join(directory, 'medical.db'), { readonly: true, fileMustExist: true });
        try {
            const tables = inspection.prepare("SELECT name FROM sqlite_schema WHERE type='table'").pluck().all();
            const needed = fc.subarray(['patients', 'entries', 'attachments', 'ambulatories'], { minLength: 1 });
            fc.assert(fc.property(needed, (names) => {
                for (const name of names) assert.ok(tables.includes(name), name);
            }), { seed: 2026113004, numRuns: 20 });
        } finally {
            inspection.close();
        }
    } finally {
        fs.rmSync(directory, { recursive: true, force: true });
    }
});
