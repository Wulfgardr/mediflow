import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import Database from 'better-sqlite3';
import fc from 'fast-check';
import { CURRENT_SQLITE_SCHEMA_VERSION, openVersionedSqliteDatabase } from './sqlite-schema-open.ts';

const DEFAULT_SEED = 2026112979;
const SEED = process.env.MEDIFLOW_PROPERTY_SEED === 'random'
    ? Date.now()
    : Number(process.env.MEDIFLOW_PROPERTY_SEED ?? DEFAULT_SEED);

const keyArb = fc
    .array(fc.constantFrom('a', 'b', 'c', 'd', 'e', 'f', '0', '1', '2', '3'), { minLength: 3, maxLength: 14 })
    .map((chars) => `k_${chars.join('')}`);

test('property: opening a versioned SQLite archive enforces owner-only permissions on DB and live WAL without losing committed data', { skip: process.platform === 'win32' }, () => {
    fc.assert(
        fc.property(
            keyArb,
            keyArb,
            (settingKey, settingValue) => {
                const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mediflow-pbt-open-'));
                const file = path.join(dir, 'medical.db');
                let writer: Database.Database | undefined;
                let reopened: Database.Database | undefined;
                try {
                    writer = openVersionedSqliteDatabase(file);
                    writer.prepare('INSERT OR REPLACE INTO settings(key, value) VALUES (?, ?)').run(settingKey, settingValue);
                    const files = [file, `${file}-wal`, `${file}-shm`];
                    for (const f of files) {
                        if (fs.existsSync(f)) fs.chmodSync(f, 0o644);
                    }
                    const walInoBefore = fs.existsSync(`${file}-wal`) ? fs.statSync(`${file}-wal`).ino : null;
                    reopened = openVersionedSqliteDatabase(file);
                    for (const f of files) {
                        if (fs.existsSync(f)) {
                            assert.equal(fs.statSync(f).mode & 0o077, 0);
                        }
                    }
                    if (walInoBefore !== null && fs.existsSync(`${file}-wal`)) {
                        assert.equal(fs.statSync(`${file}-wal`).ino, walInoBefore);
                    }
                    assert.equal(
                        reopened.prepare('SELECT value FROM settings WHERE key = ?').pluck().get(settingKey),
                        settingValue,
                    );
                    assert.equal(reopened.pragma('user_version', { simple: true }), CURRENT_SQLITE_SCHEMA_VERSION);
                    assert.equal(reopened.pragma('integrity_check', { simple: true }), 'ok');
                } finally {
                    reopened?.close();
                    writer?.close();
                    fs.rmSync(dir, { recursive: true, force: true });
                }
            },
        ),
        { seed: SEED, numRuns: 8, interruptAfterTimeLimit: 10000 },
    );
});

test('property: defensive denial refuses symlinked archive or sidecar paths before SQLite opens and leaves target untouched', { skip: process.platform === 'win32' }, () => {
    fc.assert(
        fc.property(
            fc.constantFrom<'db' | 'wal' | 'shm'>('db', 'wal', 'shm'),
            keyArb,
            (which, sentinel) => {
                const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mediflow-pbt-symlink-'));
                const file = path.join(dir, 'medical.db');
                const target = path.join(dir, 'untouched-target');
                try {
                    openVersionedSqliteDatabase(file).close();
                    fs.writeFileSync(target, sentinel, { mode: 0o644 });
                    const linkPath = which === 'db' ? file : `${file}-${which}`;
                    if (fs.existsSync(linkPath)) fs.unlinkSync(linkPath);
                    fs.symlinkSync(target, linkPath);
                    let openedCount = 0;
                    assert.throws(
                        () => openVersionedSqliteDatabase(file, () => {
                            openedCount += 1;
                            throw new Error('should not open');
                        }),
                    );
                    assert.equal(openedCount, 0);
                    assert.equal(fs.readFileSync(target, 'utf8'), sentinel);
                } finally {
                    fs.rmSync(dir, { recursive: true, force: true });
                }
            },
        ),
        { seed: SEED + 1, numRuns: 6, interruptAfterTimeLimit: 10000 },
    );
});
