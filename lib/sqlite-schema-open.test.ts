import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { spawn, spawnSync } from 'node:child_process';
import Database from 'better-sqlite3';
import { encryptData, generateMasterKey } from './security/security';
import { initializeSqliteSchema } from './sqlite-schema';
import { openVersionedSqliteDatabase, CURRENT_SQLITE_SCHEMA_VERSION } from './sqlite-schema-open';
import reservation from '../scripts/native-first-install-contract.json' with { type: 'json' };

const loader = pathToFileURL(path.resolve('scripts/register-strip-types-loader.mjs')).href;
function workspace() {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'mediflow-schema-open-'));
    return { directory, file: path.join(directory, 'medical.db'), cleanup: () => fs.rmSync(directory, { recursive: true, force: true }) };
}
function seed(file: string, missingColumn = false) {
    const db = new Database(file);
    db.pragma('foreign_keys = ON');
    initializeSqliteSchema(db);
    db.prepare('INSERT INTO settings(key, value) VALUES (?, ?)').run('synthetic-original', 'preserved');
    if (missingColumn) db.exec('ALTER TABLE patients DROP COLUMN monitoring_profile');
    return db;
}
function originals(directory: string) { return fs.readdirSync(directory).filter(name => name.includes('.schema-original-')); }
function columns(db: Database.Database) { return (db.pragma('table_info(patients)') as { name: string }[]).map(row => row.name); }

test('permission admission preserves live WAL locks, cross-process writes and audit fault triggers', { skip: process.platform === 'win32' }, () => {
    const w = workspace();
    let writer: Database.Database | undefined;
    let opened: Database.Database | undefined;
    try {
        writer = openVersionedSqliteDatabase(w.file);
        writer.prepare('INSERT INTO settings(key,value) VALUES (?,?)').run('wal-before-admission', 'committed');
        for (const suffix of ['', '-wal', '-shm']) fs.chmodSync(`${w.file}${suffix}`, 0o644);
        opened = openVersionedSqliteDatabase(w.file);
        const wal = fs.statSync(`${w.file}-wal`);
        const child = spawnSync(process.execPath, ['--input-type=module', '-e', `
            import Database from 'better-sqlite3';
            const db = new Database(process.env.SYNTHETIC_SCHEMA_FILE, { fileMustExist: true });
            try {
                db.prepare('INSERT INTO settings(key,value) VALUES (?,?)').run('wal-from-child', 'committed');
                db.exec("CREATE TRIGGER synthetic_settings_fault BEFORE INSERT ON settings WHEN NEW.key='audit-required' BEGIN SELECT RAISE(IGNORE); END");
            } finally { db.close(); }
        `], { cwd: process.cwd(), env: { ...process.env, SYNTHETIC_SCHEMA_FILE: w.file }, encoding: 'utf8', timeout: 10_000 });
        assert.equal(child.status, 0, child.stderr || child.stdout);
        assert.equal(fs.existsSync(`${w.file}-wal`), true, 'another process must not unlink the live WAL');
        assert.equal(fs.statSync(`${w.file}-wal`).ino, wal.ino, 'all connections must retain the same WAL');
        assert.equal(writer.prepare('SELECT value FROM settings WHERE key=?').pluck().get('wal-from-child'), 'committed');
        assert.equal(opened.prepare('SELECT value FROM settings WHERE key=?').pluck().get('wal-before-admission'), 'committed');
        assert.equal(writer.prepare('INSERT INTO settings(key,value) VALUES (?,?)').run('audit-required', 'refused').changes, 0);
        opened.close(); opened = undefined;
        writer.close(); writer = undefined;
        const readback = new Database(w.file, { readonly: true, fileMustExist: true });
        try {
            assert.equal(readback.prepare('SELECT value FROM settings WHERE key=?').pluck().get('wal-before-admission'), 'committed');
            assert.equal(readback.prepare('SELECT value FROM settings WHERE key=?').pluck().get('wal-from-child'), 'committed');
            assert.equal(readback.prepare('SELECT value FROM settings WHERE key=?').get('audit-required'), undefined);
            assert.equal(readback.pragma('integrity_check', { simple: true }), 'ok');
        } finally { readback.close(); }
    } finally { opened?.close(); writer?.close(); w.cleanup(); }
});

test('opening an older owner-owned archive makes the database and live WAL sidecars private without losing data', { skip: process.platform === 'win32' }, () => {
    const w = workspace();
    let writer: Database.Database | undefined;
    let opened: Database.Database | undefined;
    try {
        writer = openVersionedSqliteDatabase(w.file);
        writer.prepare('INSERT INTO settings(key, value) VALUES (?, ?)').run('permission-fixture', 'preserved in WAL');
        const files = [w.file, `${w.file}-wal`, `${w.file}-shm`];
        for (const file of files) fs.chmodSync(file, 0o644);
        opened = openVersionedSqliteDatabase(w.file);
        for (const file of files) assert.equal(fs.statSync(file).mode & 0o777, 0o600, path.basename(file));
        assert.equal(opened.prepare('SELECT value FROM settings WHERE key=?').pluck().get('permission-fixture'), 'preserved in WAL');
    } finally { opened?.close(); writer?.close(); w.cleanup(); }
});

test('opening refuses symlinked archive files before SQLite and leaves their targets untouched', { skip: process.platform === 'win32' }, () => {
    for (const suffix of ['', '-wal', '-shm']) {
        const w = workspace();
        try {
            openVersionedSqliteDatabase(w.file).close();
            const target = path.join(w.directory, 'untouched');
            fs.writeFileSync(target, 'synthetic target', { mode: 0o644 });
            if (!suffix) fs.unlinkSync(w.file);
            fs.symlinkSync(target, `${w.file}${suffix}`);
            let opens = 0;
            assert.throws(() => openVersionedSqliteDatabase(w.file, () => { opens++; throw new Error('SQLite must not open'); }), /SQLITE_SCHEMA_RECOVERY_REQUIRED/u);
            assert.equal(opens, 0);
            assert.equal(fs.statSync(target).mode & 0o777, 0o644);
            assert.equal(fs.readFileSync(target, 'utf8'), 'synthetic target');
        } finally { w.cleanup(); }
    }
});

test('opening does not chmod archive files owned by another user', { skip: process.platform === 'win32' }, () => {
    const w = workspace(), stat = fs.lstatSync;
    try {
        openVersionedSqliteDatabase(w.file).close();
        fs.chmodSync(w.file, 0o644);
        Reflect.set(fs, 'lstatSync', ((...args: Parameters<typeof stat>) => {
            const info = stat(...args);
            assert.ok(info);
            return Object.assign(info, { uid: Number(info.uid) + 1 });
        }) as typeof stat);
        let opens = 0;
        assert.throws(() => openVersionedSqliteDatabase(w.file, () => { opens++; throw new Error('SQLite must not open'); }), /SQLITE_SCHEMA_RECOVERY_REQUIRED/u);
        assert.equal(opens, 0);
        assert.equal(fs.statSync(w.file).mode & 0o777, 0o644);
    } finally { Reflect.set(fs, 'lstatSync', stat); w.cleanup(); }
});

test('permission admission refuses a file replaced with a symlink while it is fixed', { skip: process.platform === 'win32' }, () => {
    const w = workspace(), stat = fs.lstatSync;
    try {
        openVersionedSqliteDatabase(w.file).close();
        fs.chmodSync(w.file, 0o644);
        const target = path.join(w.directory, 'untouched');
        fs.writeFileSync(target, 'synthetic target', { mode: 0o644 });
        let inspections = 0;
        Reflect.set(fs, 'lstatSync', ((...args: Parameters<typeof stat>) => {
            const info = stat(...args);
            if (String(args[0]) === w.file && ++inspections === 1) {
                fs.renameSync(w.file, `${w.file}.original`);
                fs.symlinkSync(target, w.file);
            }
            return info;
        }) as typeof stat);
        let opens = 0;
        assert.throws(() => openVersionedSqliteDatabase(w.file, () => { opens++; throw new Error('SQLite must not open'); }), /archive file (changed during permission admission|is not a regular owner-owned file)/u);
        assert.equal(opens, 0);
        assert.equal(fs.readFileSync(target, 'utf8'), 'synthetic target');
    } finally { Reflect.set(fs, 'lstatSync', stat); w.cleanup(); }
});

test('fresh and reserved archives consume admission atomically; repeated open does not migrate', () => {
    for (const reserved of [false, true]) {
        const w = workspace();
        try {
            if (reserved) {
                const db = new Database(w.file);
                db.pragma(`application_id = ${reservation.applicationId}`);
                db.close();
            } else fs.writeFileSync(path.join(w.directory, '.DS_Store'), 'unrelated');
            let db = openVersionedSqliteDatabase(w.file);
            assert.equal(db.pragma('user_version', { simple: true }), CURRENT_SQLITE_SCHEMA_VERSION);
            assert.equal(db.pragma('application_id', { simple: true }), 0);
            assert.equal(db.pragma('foreign_keys', { simple: true }), 1);
            db.close();
            db = openVersionedSqliteDatabase(w.file); db.close();
            assert.deepEqual(originals(w.directory), []);
        } finally { w.cleanup(); }
    }
});

test('first opening creates an archive beside unrelated files that share its name prefix', () => {
    const w = workspace();
    const neighbors = ['.notes.txt', '-backup-user', '-wal.notes', '.maintenance-admission.txt',
        '.schema-original-v1-notes.db', '.bak-20261129-notes'].map(suffix => w.file + suffix);
    try {
        for (const neighbor of neighbors) fs.writeFileSync(neighbor, path.basename(neighbor));
        const child = spawnSync(process.execPath, ['--import', loader, '--input-type=module', '-e', `
            import assert from 'node:assert/strict';
            import { openDbServer } from './lib/db-server.ts';
            const db = openDbServer();
            assert.equal(db.pragma('user_version', { simple: true }), ${CURRENT_SQLITE_SCHEMA_VERSION});
            assert.equal(db.pragma('integrity_check', { simple: true }), 'ok');
        `], { env: { ...process.env, MEDIFLOW_DATA_DIR: w.directory, MEDIFLOW_E2E_DISABLE_LEGACY_COPY: '1' },
            encoding: 'utf8', timeout: 15_000 });
        assert.ifError(child.error);
        assert.equal(child.status, 0, child.stderr || child.stdout);
        assert.ok(fs.statSync(w.file).isFile());
        for (const neighbor of neighbors) assert.equal(fs.readFileSync(neighbor, 'utf8'), path.basename(neighbor));
    } finally { w.cleanup(); }
});

test('first opening names and preserves each SQLite or MediFlow remnant when the archive is missing', () => {
    const original = '.schema-original-v18-11111111-1111-4111-8111-111111111111.db';
    const backup = '.bak-20261129-142030123';
    const files = ['-wal', '-shm', '-journal', '-mjABCDEF901', '-mj12345678', '-WAL', original, original + '-journal',
        backup, backup + '-wal', '.old-4321-0-shm', '.repair-tmp-4321-0', '.repair-tmp-boot-4321'];
    const directories = ['.maintenance-admission', '.maintenance-retired', '.swap-recovery', '.reset-journal'];
    for (const suffix of [...files, ...directories]) {
        const w = workspace();
        const artifact = w.file + suffix;
        const name = path.basename(artifact);
        try {
            const isDirectory = directories.includes(suffix);
            if (isDirectory) fs.mkdirSync(artifact);
            const sentinel = isDirectory ? path.join(artifact, 'synthetic-evidence') : artifact;
            fs.writeFileSync(sentinel, 'synthetic remnant');
            assert.throws(() => openVersionedSqliteDatabase(w.file, () => assert.fail('SQLite must stay closed')), {
                code: 'SQLITE_SCHEMA_RECOVERY_REQUIRED',
                reason: `missing database in an existing archive (${JSON.stringify(name)})`,
            }, name);
            assert.deepEqual(fs.readdirSync(w.directory), [name]);
            assert.equal(fs.readFileSync(sentinel, 'utf8'), 'synthetic remnant');
        } finally { w.cleanup(); }
    }
});

test('upgrade preserves a verified original before DDL and does not repeat on restart', () => {
    const w = workspace();
    try {
        seed(w.file, true).close();
        let db = openVersionedSqliteDatabase(w.file);
        assert.ok(columns(db).includes('monitoring_profile'));
        assert.equal(db.prepare('SELECT value FROM settings WHERE key=?').pluck().get('synthetic-original'), 'preserved');
        db.close();
        const names = originals(w.directory); assert.equal(names.length, 1);
        const original = new Database(path.join(w.directory, names[0]), { readonly: true });
        assert.equal(original.pragma('integrity_check', { simple: true }), 'ok');
        assert.equal(original.pragma('user_version', { simple: true }), 0);
        assert.equal(columns(original).includes('monitoring_profile'), false);
        assert.equal(original.prepare('SELECT value FROM settings WHERE key=?').pluck().get('synthetic-original'), 'preserved');
        original.close();
        db = openVersionedSqliteDatabase(w.file); db.close();
        assert.deepEqual(originals(w.directory), names);
    } finally { w.cleanup(); }
});

test('a version 1 archive gains the unlock credential columns once and keeps its account', () => {
    const added = ['unlock_verifier_hash', 'recovery_wrapped_master_key', 'recovery_salt', 'recovery_verifier_hash'];
    const userColumns = (db: Database.Database) => (db.pragma('table_info(users)') as { name: string }[]).map(row => row.name);
    const w = workspace();
    try {
        const v1 = seed(w.file);
        for (const column of added) v1.exec(`ALTER TABLE users DROP COLUMN ${column}`);
        v1.prepare(`INSERT INTO users (id, username, password_hash, encrypted_master_key, salt)
            VALUES ('synthetic-user', 'synthetic-account', 'synthetic-hash', 'v2:synthetic-wrapping', 'synthetic-salt')`).run();
        v1.pragma('user_version = 1');
        v1.close();

        let db = openVersionedSqliteDatabase(w.file);
        assert.equal(db.pragma('user_version', { simple: true }), CURRENT_SQLITE_SCHEMA_VERSION);
        assert.deepEqual(userColumns(db).slice(-added.length), added);
        assert.deepEqual(db.prepare(`SELECT id, encrypted_master_key, ${added.join(', ')} FROM users`).all(), [{
            id: 'synthetic-user', encrypted_master_key: 'v2:synthetic-wrapping',
            unlock_verifier_hash: null, recovery_wrapped_master_key: null, recovery_salt: null, recovery_verifier_hash: null,
        }]);
        db.close();

        const names = originals(w.directory);
        assert.equal(names.length, 1);
        assert.match(names[0], /\.schema-original-v1-/u);
        const original = new Database(path.join(w.directory, names[0]), { readonly: true });
        assert.equal(original.pragma('user_version', { simple: true }), 1);
        assert.equal(userColumns(original).some(column => added.includes(column)), false);
        assert.equal(original.prepare('SELECT id FROM users').pluck().get(), 'synthetic-user');
        original.close();

        db = openVersionedSqliteDatabase(w.file); db.close();
        assert.deepEqual(originals(w.directory), names, 'the second start neither migrates nor copies again');
    } finally { w.cleanup(); }
});

test('a version 10 archive drops the tables of the removed features and keeps them in the verified original', () => {
    const retired = ['durable_review_records', 'durable_review_operations', 'durable_review_patient_links',
        'durable_review_command_states', 'durable_review_command_operations',
        'headless_soap_active_role_attestations', 'headless_soap_entry_commits'];
    const tables = (db: Database.Database) => (db.prepare("SELECT name FROM sqlite_schema WHERE type='table'").pluck().all() as string[]);
    const w = workspace();
    try {
        const v10 = seed(w.file);
        for (const table of retired) v10.exec(`CREATE TABLE ${table} (id TEXT PRIMARY KEY NOT NULL)`);
        v10.prepare('INSERT INTO durable_review_records (id) VALUES (?)').run('synthetic-review');
        v10.pragma('user_version = 10');
        v10.close();

        const db = openVersionedSqliteDatabase(w.file);
        assert.equal(db.pragma('user_version', { simple: true }), CURRENT_SQLITE_SCHEMA_VERSION);
        assert.deepEqual(tables(db).filter(table => retired.includes(table)), []);
        assert.equal(db.prepare('SELECT value FROM settings WHERE key = ?').pluck().get('synthetic-original'), 'preserved');
        db.close();

        const [name] = originals(w.directory);
        assert.match(name, /\.schema-original-v10-/u);
        const original = new Database(path.join(w.directory, name), { readonly: true });
        assert.deepEqual(tables(original).filter(table => retired.includes(table)).sort(), [...retired].sort());
        assert.equal(original.prepare('SELECT id FROM durable_review_records').pluck().get(), 'synthetic-review');
        original.close();
    } finally { w.cleanup(); }
});

test('future versions, corrupt and unreserved empty files are preserved and refused', () => {
    for (const scenario of ['future', 'corrupt', 'zero', 'empty', 'missing-existing', 'current-drift']) {
        const w = workspace();
        try {
            if (scenario === 'future') { const db = seed(w.file); db.pragma(`user_version = ${CURRENT_SQLITE_SCHEMA_VERSION + 1}`); db.close(); }
            if (scenario === 'current-drift') { const db = seed(w.file, true); db.pragma(`user_version = ${CURRENT_SQLITE_SCHEMA_VERSION}`); db.close(); }
            if (scenario === 'corrupt') fs.writeFileSync(w.file, 'synthetic non SQLite bytes');
            if (scenario === 'zero') fs.writeFileSync(w.file, '');
            if (scenario === 'empty') { const db = new Database(w.file); db.pragma('user_version = 0'); db.close(); }
            if (scenario === 'missing-existing') fs.writeFileSync(`${w.file}-wal`, 'synthetic');
            const before = fs.existsSync(w.file) ? fs.readFileSync(w.file) : null;
            assert.throws(() => openVersionedSqliteDatabase(w.file), scenario);
            assert.deepEqual(fs.existsSync(w.file) ? fs.readFileSync(w.file) : null, before, scenario);
            assert.deepEqual(originals(w.directory), []);
        } finally { w.cleanup(); }
    }
});

test('failed snapshot publication and unsupported schema roll back without claiming a version', () => {
    for (const scenario of ['snapshot', 'schema', 'view']) {
        const w = workspace();
        const link = fs.linkSync;
        try {
            const db = seed(w.file, true);
            if (scenario === 'schema') db.exec('ALTER TABLE settings ADD COLUMN unsupported_column TEXT');
            if (scenario === 'view') db.exec('CREATE VIEW unsupported_view AS SELECT value FROM settings');
            db.close();
            if (scenario === 'snapshot') fs.linkSync = ((source, destination) => {
                if (String(destination).includes('.schema-original-')) throw new Error('synthetic snapshot publication failure');
                return link(source, destination);
            }) as typeof fs.linkSync;
            assert.throws(() => openVersionedSqliteDatabase(w.file), scenario === 'snapshot' ? /synthetic snapshot publication failure/ : /unsupported schema|unsupported view/);
            const after = new Database(w.file);
            assert.equal(after.pragma('user_version', { simple: true }), 0);
            assert.equal(columns(after).includes('monitoring_profile'), false);
            assert.equal(after.prepare('SELECT value FROM settings WHERE key=?').pluck().get('synthetic-original'), 'preserved');
            if (scenario === 'schema') assert.ok((after.pragma('table_info(settings)') as { name: string }[]).some(row => row.name === 'unsupported_column'));
            if (scenario === 'view') assert.ok(after.prepare("SELECT name FROM sqlite_schema WHERE name='unsupported_view'").get());
            after.close();
            assert.deepEqual(originals(w.directory), [], scenario);
        } finally { fs.linkSync = link; w.cleanup(); }
    }
});

test('an archive with an orphan row and a table MediFlow does not own still opens and keeps both', () => {
    const w = workspace();
    try {
        const db = seed(w.file, true);
        db.exec('CREATE TABLE operator_scratch (id TEXT)');
        db.pragma('foreign_keys = OFF');
        db.prepare("INSERT INTO entries (id, patient_id, type, date, content) VALUES ('orphan-entry', 'missing-patient', 'note', 0, 'synthetic')").run();
        db.close();
        for (let start = 0; start < 2; start += 1) {
            const opened = openVersionedSqliteDatabase(w.file);
            assert.equal(opened.pragma('user_version', { simple: true }), CURRENT_SQLITE_SCHEMA_VERSION);
            assert.equal(opened.prepare("SELECT count(*) FROM entries WHERE id='orphan-entry'").pluck().get(), 1);
            assert.ok(opened.prepare("SELECT 1 FROM sqlite_schema WHERE name='operator_scratch'").get());
            opened.close();
        }
    } finally { w.cleanup(); }
});

test('another writer blocks migration without a snapshot or DDL', () => {
    const w = workspace(); let owner: Database.Database | undefined;
    try {
        owner = seed(w.file, true); owner.exec('BEGIN IMMEDIATE');
        const child = spawnSync(process.execPath, ['--import', loader, '--input-type=module', '-e', `
            import assert from 'node:assert/strict';
            import { openVersionedSqliteDatabase } from './lib/sqlite-schema-open.ts';
            assert.throws(() => openVersionedSqliteDatabase(process.env.SYNTHETIC_SCHEMA_FILE), { code: 'SQLITE_BUSY' });
        `], { cwd: process.cwd(), env: { ...process.env, SYNTHETIC_SCHEMA_FILE: w.file }, encoding: 'utf8', timeout: 15_000 });
        assert.equal(child.status, 0, child.stderr || child.stdout);
        assert.equal(owner.pragma('user_version', { simple: true }), 0);
        assert.equal(columns(owner).includes('monitoring_profile'), false);
        assert.deepEqual(originals(w.directory), []);
    } finally { if (owner?.inTransaction) owner.exec('ROLLBACK'); owner?.close(); w.cleanup(); }
});

test('process interruption before schema stamp rolls back and the next start safely migrates', async () => {
    const w = workspace();
    let child: ReturnType<typeof spawn> | undefined;
    try {
        seed(w.file, true).close();
        child = spawn(process.execPath, ['--import', loader, '--input-type=module', '-e', `
            import Database from 'better-sqlite3';
            const original = Database.prototype.pragma;
            Database.prototype.pragma = function(sql, ...args) {
                if (sql === 'user_version = ${CURRENT_SQLITE_SCHEMA_VERSION}') {
                    process.send({ phase: 'schema-ready-before-stamp' });
                    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
                }
                return original.call(this, sql, ...args);
            };
            const { openVersionedSqliteDatabase } = await import('./lib/sqlite-schema-open.ts');
            openVersionedSqliteDatabase(process.env.SYNTHETIC_SCHEMA_FILE);
        `], { cwd: process.cwd(), env: { ...process.env, SYNTHETIC_SCHEMA_FILE: w.file }, stdio: ['ignore', 'pipe', 'pipe', 'ipc'] });
        let output = '';
        child.stderr?.on('data', chunk => { output += String(chunk); });
        const exited = new Promise<void>(resolve => child!.once('exit', () => resolve()));
        await new Promise<void>((resolve, reject) => {
            const timer = setTimeout(() => reject(new Error(`migration barrier not reached: ${output}`)), 15_000);
            child!.once('message', message => { clearTimeout(timer); assert.deepEqual(message, { phase: 'schema-ready-before-stamp' }); resolve(); });
            child!.once('exit', () => { clearTimeout(timer); reject(new Error(`migration child exited early: ${output}`)); });
            child!.once('error', error => { clearTimeout(timer); reject(error); });
        });
        child.kill('SIGKILL'); await exited;
        const recovered = new Database(w.file);
        assert.equal(recovered.pragma('user_version', { simple: true }), 0);
        assert.equal(columns(recovered).includes('monitoring_profile'), false);
        assert.equal(recovered.prepare('SELECT value FROM settings WHERE key=?').pluck().get('synthetic-original'), 'preserved');
        recovered.close();
        assert.equal(originals(w.directory).length, 1);
        const reopened = openVersionedSqliteDatabase(w.file);
        assert.equal(reopened.pragma('user_version', { simple: true }), CURRENT_SQLITE_SCHEMA_VERSION);
        assert.ok(columns(reopened).includes('monitoring_profile'));
        reopened.close();
    } finally {
        if (child && child.exitCode === null && child.signalCode === null) {
            const exited = new Promise<void>(resolve => child!.once('exit', () => resolve())); child.kill('SIGKILL'); await exited;
        }
        w.cleanup();
    }
});

test('migrazione da versione 3 conserva originali verificati, ricevute e fonte derivata protesica', async () => {
    const w = workspace();
    try {
        const db = seed(w.file);
        const { createProstheticsCatalog } = await import('./reference-data/prosthetics-catalog-service.ts');
        const { PROSTHETICS_TEMPLATE } = await import('./reference-data/prosthetics-catalog-contract.ts');
        const catalog = createProstheticsCatalog(db), bytes = Buffer.from(PROSTHETICS_TEMPLATE);
        const p = catalog.preview(bytes, 'inventato.csv', 'synthetic');
        catalog.commit({ bytes, sourceName: 'inventato.csv', proof: p.proof!, acceptSubset: true }, 'synthetic', () => {});
        const receipt = db.prepare('SELECT * FROM prosthetics_catalog_receipts').get();
        const entry = catalog.search('').entries[0];
        db.prepare('UPDATE prosthetics_catalog_entries SET id=? WHERE id=?').run(JSON.stringify([entry.codeSystem, entry.code, entry.scope]), entry.id);
        db.exec('ALTER TABLE prosthetics_catalog_entries DROP COLUMN source_id; DROP TABLE prosthetics_catalog_sources; DROP TABLE prosthetics_catalog_documents; ALTER TABLE prosthetic_prescriptions DROP COLUMN catalog_snapshot; PRAGMA user_version=3;');
        db.close();
        const opened = openVersionedSqliteDatabase(w.file);
        assert.equal(opened.pragma('user_version', { simple: true }), CURRENT_SQLITE_SCHEMA_VERSION);
        assert.equal((opened.prepare('PRAGMA table_info(prosthetics_catalog_documents)').all() as { name: string; type: string }[]).find(column => column.name === 'bytes')?.type, 'BLOB');
        const migrated = createProstheticsCatalog(opened);
        assert.equal(migrated.status().sourceCount, 1); assert.equal(migrated.search('').entries[0].code, entry.code);
        assert.deepEqual(opened.prepare('SELECT * FROM prosthetics_catalog_receipts').get(), receipt);
        assert.equal(originals(w.directory).length, 1);
        const old = new Database(path.join(w.directory, originals(w.directory)[0]), { readonly: true });
        assert.equal(old.pragma('user_version', { simple: true }), 3);
        assert.equal(old.prepare("SELECT count(*) n FROM sqlite_master WHERE name='prosthetics_catalog_sources'").pluck().get(), 0);
        old.close(); opened.close();
        openVersionedSqliteDatabase(w.file).close(); assert.equal(originals(w.directory).length, 1);
    } finally { w.cleanup(); }
});

test('allergies: fresh schema and version 8 upgrade preserve clinical bytes and verified original', () => {
    for (const existing of [false, true]) {
        const w = workspace();
        try {
            if (existing) {
                const prior = seed(w.file);
                if (columns(prior).includes('allergies')) prior.exec('ALTER TABLE patients DROP COLUMN allergies');
                prior.prepare('INSERT INTO patients(id,first_name,last_name,tax_code,notes,version) VALUES (?,?,?,?,?,?)')
                    .run('synthetic-allergy', 'Qax', 'Sintetica', 'SYNTHETIC', 'ENC:cHJpb3I=:bm90ZXM=', 4);
                prior.pragma('user_version = 8'); prior.close();
            }
            const opened = openVersionedSqliteDatabase(w.file);
            assert.ok(columns(opened).includes('allergies'), 'structured allergy column required');
            assert.equal(opened.pragma('user_version', { simple: true }), CURRENT_SQLITE_SCHEMA_VERSION);
            if (existing) {
                assert.deepEqual(opened.prepare('SELECT notes,version,allergies FROM patients').get(), {
                    notes: 'ENC:cHJpb3I=:bm90ZXM=', version: 4, allergies: null,
                });
                assert.equal(originals(w.directory).length, 1);
                const original = new Database(path.join(w.directory, originals(w.directory)[0]), { readonly: true });
                assert.equal(original.pragma('user_version', { simple: true }), 8);
                assert.equal(columns(original).includes('allergies'), false);
                original.close();
            }
            opened.close();
            const reopened = openVersionedSqliteDatabase(w.file); reopened.close();
            assert.equal(originals(w.directory).length, existing ? 1 : 0);
        } finally { w.cleanup(); }
    }
});


test('allergies: failure after version 9 DDL rolls back the column, clinical rows and schema stamp', () => {
    const w = workspace();
    try {
        const prior = seed(w.file);
        prior.exec('ALTER TABLE patients DROP COLUMN allergies');
        prior.prepare('INSERT INTO patients(id,first_name,last_name,tax_code,notes,version) VALUES (?,?,?,?,?,?)')
            .run('synthetic-allergy-rollback', 'Qax', 'Sintetica', 'SYNTHETIC-ROLLBACK', 'ENC:cHJpb3I=:bm90ZXM=', 4);
        prior.pragma('user_version = 8');
        const before = prior.prepare('SELECT * FROM patients').all();
        const schema = prior.prepare('SELECT type,name,sql FROM sqlite_schema ORDER BY type,name').all();
        prior.close();
        assert.throws(() => openVersionedSqliteDatabase(w.file, file => {
            const db = new Database(file), prepare = db.prepare.bind(db);
            db.prepare = ((sql: string) => {
                const statement = prepare(sql);
                if (sql.includes('ADD COLUMN allergies')) {
                    statement.run();
                    throw new Error('SYNTHETIC_ALLERGY_DDL_FAILURE');
                }
                return statement;
            }) as typeof db.prepare;
            return db;
        }), /SYNTHETIC_ALLERGY_DDL_FAILURE/);
        const rolledBack = new Database(w.file, { readonly: true });
        try {
            assert.equal(rolledBack.pragma('user_version', { simple: true }), 8);
            assert.equal(columns(rolledBack).includes('allergies'), false);
            assert.deepEqual(rolledBack.prepare('SELECT * FROM patients').all(), before);
            assert.deepEqual(rolledBack.prepare('SELECT type,name,sql FROM sqlite_schema ORDER BY type,name').all(), schema);
            assert.equal(rolledBack.pragma('integrity_check', { simple: true }), 'ok');
        } finally { rolledBack.close(); }
        assert.deepEqual(originals(w.directory), []);
        const retried = openVersionedSqliteDatabase(w.file);
        try {
            assert.equal(retried.pragma('user_version', { simple: true }), CURRENT_SQLITE_SCHEMA_VERSION);
            assert.deepEqual(retried.prepare('SELECT * FROM patients').all(), before.map(row => ({ ...(row as Record<string, unknown>), allergies: null })));
        } finally { retried.close(); }
        assert.equal(originals(w.directory).length, 1);
    } finally { w.cleanup(); }
});

test('autore: schema nuovo e migrazione v9 conservano voce storica, originale e riapertura senza DDL', () => {
    for (const existing of [false, true]) {
        const w = workspace();
        try {
            if (existing) {
                const prior = seed(w.file);
                if ((prior.pragma('table_info(entries)') as { name: string }[]).some(column => column.name === 'recorded_by')) prior.exec('ALTER TABLE entries DROP COLUMN recorded_by');
                prior.prepare("INSERT INTO patients(id,first_name,last_name,tax_code) VALUES ('synthetic-author','Qax','Sintetica','SYNTHETIC-AUTHOR')").run();
                prior.prepare("INSERT INTO entries(id,patient_id,type,title,date,content,version,created_at) VALUES ('historical','synthetic-author','visit','ENC:title:bytes',1,'ENC:content:bytes',4,2)").run();
                prior.pragma('user_version = 9'); prior.close();
            }
            const opened = openVersionedSqliteDatabase(w.file);
            assert.ok((opened.pragma('table_info(entries)') as { name: string }[]).some(column => column.name === 'recorded_by'));
            assert.equal(opened.pragma('user_version', { simple: true }), CURRENT_SQLITE_SCHEMA_VERSION);
            if (existing) {
                assert.deepEqual(opened.prepare('SELECT content,version,created_at,recorded_by FROM entries').get(), {
                    content: 'ENC:content:bytes', version: 4, created_at: 2, recorded_by: null,
                });
                const original = new Database(path.join(w.directory, originals(w.directory)[0]), { readonly: true });
                assert.equal(original.pragma('user_version', { simple: true }), 9);
                assert.equal((original.pragma('table_info(entries)') as { name: string }[]).some(column => column.name === 'recorded_by'), false);
                original.close();
            }
            opened.close();
            const reopened = openVersionedSqliteDatabase(w.file, file => {
                const db = new Database(file), prepare = db.prepare.bind(db);
                db.prepare = ((sql: string) => {
                    assert.doesNotMatch(sql, /ALTER TABLE|CREATE TABLE/iu);
                    return prepare(sql);
                }) as typeof db.prepare;
                return db;
            });
            reopened.close();
            assert.equal(originals(w.directory).length, existing ? 1 : 0);
        } finally { w.cleanup(); }
    }
});

test('autore: errore dopo il DDL v10 ripristina schema, dati e versione e permette un nuovo tentativo', () => {
    const w = workspace();
    try {
        const prior = seed(w.file);
        if ((prior.pragma('table_info(entries)') as { name: string }[]).some(column => column.name === 'recorded_by')) prior.exec('ALTER TABLE entries DROP COLUMN recorded_by');
        prior.pragma('user_version = 9');
        const schema = prior.prepare('SELECT type,name,sql FROM sqlite_schema ORDER BY type,name').all();
        prior.close();
        assert.throws(() => openVersionedSqliteDatabase(w.file, file => {
            const db = new Database(file), prepare = db.prepare.bind(db);
            db.prepare = ((sql: string) => {
                const statement = prepare(sql);
                if (sql.includes('ADD COLUMN recorded_by')) { statement.run(); throw new Error('SYNTHETIC_AUTHOR_DDL_FAILURE'); }
                return statement;
            }) as typeof db.prepare;
            return db;
        }), /SYNTHETIC_AUTHOR_DDL_FAILURE/);
        const after = new Database(w.file, { readonly: true });
        assert.equal(after.pragma('user_version', { simple: true }), 9);
        assert.deepEqual(after.prepare('SELECT type,name,sql FROM sqlite_schema ORDER BY type,name').all(), schema);
        after.close();
        assert.deepEqual(originals(w.directory), []);
        const retried = openVersionedSqliteDatabase(w.file);
        assert.equal(retried.pragma('user_version', { simple: true }), CURRENT_SQLITE_SCHEMA_VERSION); retried.close();
    } finally { w.cleanup(); }
});

test('ADR 0080 elenca ogni versione dello schema fino a quella corrente', () => {
    const adr = fs.readFileSync(path.resolve('docs/adr/0080-serialize-sqlite-schema-guards-at-bootstrap.md'), 'utf8');
    const start = adr.indexOf('### Versioni dello schema');
    const table = adr.slice(start, adr.indexOf('\n### ', start + 1));
    const listed = [...table.matchAll(/^\| (\d+) \|/gmu)].map(match => Number(match[1]));
    assert.deepEqual(listed, Array.from({ length: CURRENT_SQLITE_SCHEMA_VERSION }, (_, index) => index + 1));
    assert.doesNotMatch(table, /\|\n\n\|/u, 'una riga vuota spezza la tabella');
    assert.ok(adr.includes(`La versione SQLite corrente è \`user_version=${CURRENT_SQLITE_SCHEMA_VERSION}\``));
});

test('schema 12 preserves the v11 original, historical audit, recoverability and no-DDL reopen', () => {
    const w = workspace();
    try {
        const old = seed(w.file);
        for (const field of ['proposer_ref', 'mandate_ref', 'model_provider']) {
            if ((old.pragma('table_info(audit_events)') as { name: string }[]).some(column => column.name === field)) old.exec(`ALTER TABLE audit_events DROP COLUMN ${field}`);
        }
        old.exec('DROP TABLE entry_revisions; DROP TABLE agent_unlock_grants; DROP TABLE agent_registrations; DROP TABLE IF EXISTS agent_cassettes; DROP TABLE IF EXISTS agent_clients; DROP TABLE IF EXISTS agent_pairing_requests; DROP TABLE IF EXISTS agent_mandates');
        old.pragma('user_version = 11');
        old.exec("INSERT INTO audit_events(event_id,event_type,occurred_at,outcome,actor_type,actor_ref,subject_type,source_surface) VALUES ('synthetic-v11','patient.updated',1,'success','user','synthetic-doctor','patient','web')");
        const historical = old.prepare('SELECT * FROM audit_events').all();
        old.close();
        const migrated = openVersionedSqliteDatabase(w.file);
        assert.equal(migrated.pragma('user_version', { simple: true }), CURRENT_SQLITE_SCHEMA_VERSION);
        assert.deepEqual(migrated.prepare('SELECT proposer_ref,mandate_ref,model_provider FROM audit_events').get(), { proposer_ref: null, mandate_ref: null, model_provider: null });
        migrated.close();
        assert.equal(originals(w.directory).length, 1);
        const originalPath = path.join(w.directory, originals(w.directory)[0]);
        const original = new Database(originalPath, { readonly: true });
        assert.equal(original.pragma('user_version', { simple: true }), 11);
        assert.equal(original.pragma('integrity_check', { simple: true }), 'ok');
        assert.deepEqual(original.prepare('SELECT * FROM audit_events').all(), historical);
        original.close();
        const recoveredPath = path.join(w.directory, 'synthetic-recovered.db');
        fs.copyFileSync(originalPath, recoveredPath);
        const recovered = openVersionedSqliteDatabase(recoveredPath);
        assert.equal(recovered.pragma('user_version', { simple: true }), CURRENT_SQLITE_SCHEMA_VERSION);
        assert.equal(recovered.prepare("SELECT event_id FROM audit_events WHERE event_id='synthetic-v11'").pluck().get(), 'synthetic-v11');
        recovered.close();
        const reopened = openVersionedSqliteDatabase(w.file, file => {
            const db = new Database(file), prepare = db.prepare.bind(db), exec = db.exec.bind(db);
            db.prepare = ((sql: string) => { assert.doesNotMatch(sql, /\b(?:ALTER|CREATE|DROP|REINDEX)\b/iu); return prepare(sql); }) as typeof db.prepare;
            db.exec = ((sql: string) => { assert.doesNotMatch(sql, /\b(?:ALTER|CREATE|DROP|REINDEX)\b/iu); return exec(sql); }) as typeof db.exec;
            return db;
        });
        reopened.close();
    } finally { w.cleanup(); }
});

test('schema 12 migration failure rolls back all provenance columns and permits retry from v11', () => {
    const w = workspace();
    try {
        const old = seed(w.file);
        for (const field of ['proposer_ref', 'mandate_ref', 'model_provider']) old.exec(`ALTER TABLE audit_events DROP COLUMN ${field}`);
        old.exec('DROP TABLE entry_revisions; DROP TABLE agent_unlock_grants; DROP TABLE agent_registrations; DROP TABLE IF EXISTS agent_cassettes; DROP TABLE IF EXISTS agent_clients; DROP TABLE IF EXISTS agent_pairing_requests; DROP TABLE IF EXISTS agent_mandates');
        old.pragma('user_version = 11');
        const schema = old.prepare('SELECT type,name,sql FROM sqlite_schema ORDER BY type,name').all();
        old.close();
        assert.throws(() => openVersionedSqliteDatabase(w.file, file => {
            const db = new Database(file), prepare = db.prepare.bind(db);
            db.prepare = ((sql: string) => {
                const statement = prepare(sql);
                if (sql.includes('ADD COLUMN mandate_ref')) { statement.run(); throw new Error('SYNTHETIC_AGENT_DDL_FAILURE'); }
                return statement;
            }) as typeof db.prepare;
            return db;
        }), /SYNTHETIC_AGENT_DDL_FAILURE/);
        const rolledBack = new Database(w.file, { readonly: true });
        assert.equal(rolledBack.pragma('user_version', { simple: true }), 11);
        assert.deepEqual(rolledBack.prepare('SELECT type,name,sql FROM sqlite_schema ORDER BY type,name').all(), schema);
        rolledBack.close();
        assert.equal(originals(w.directory).length, 0);
        const retried = openVersionedSqliteDatabase(w.file);
        assert.equal(retried.pragma('user_version', { simple: true }), CURRENT_SQLITE_SCHEMA_VERSION);
        retried.close();
    } finally { w.cleanup(); }
});

test('therapy start may be unknown without losing existing dates or encrypted fields on upgrade', async () => {
    const w = workspace();
    try {
        const db = seed(w.file);
        db.pragma('foreign_keys = OFF');
        const ddl = String(db.prepare("SELECT sql FROM sqlite_schema WHERE name='therapies'").pluck().get());
        const indices = db.prepare("SELECT sql FROM sqlite_schema WHERE tbl_name='therapies' AND type='index' AND sql IS NOT NULL").pluck().all();
        db.exec('DROP TABLE therapies');
        db.exec(ddl.replace(/start_date INTEGER( NOT NULL)?/, 'start_date INTEGER NOT NULL'));
        for (const sql of indices) db.exec(String(sql));
        db.exec("INSERT INTO patients(id,first_name,last_name,tax_code) VALUES ('p','Qax','Sintetica','SYNTHETIC')");
        const key = await generateMasterKey();
        const seal = async (value: string) => {
            const { iv, data } = await encryptData(value, key);
            return `ENC:${iv}:${data}`;
        };
        const motivation = await seal('synthetic indication');
        const deletionReason = await seal('synthetic correction');
        db.prepare("INSERT INTO therapies(id,patient_id,drug_name,dosage,status,start_date,motivation,deletion_reason) VALUES ('old','p','A','B','active',123456,?,?)")
            .run(motivation, deletionReason);
        db.pragma('user_version = 19');
        db.close();
        const migrated = openVersionedSqliteDatabase(w.file);
        try {
            assert.deepEqual(migrated.prepare('SELECT start_date,motivation,deletion_reason FROM therapies').get(),
                { start_date: 123456, motivation, deletion_reason: deletionReason });
            assert.equal(migrated.prepare("SELECT `notnull` FROM pragma_table_info('therapies') WHERE name='start_date'").pluck().get(), 0);
        } finally { migrated.close(); }
    } finally { w.cleanup(); }
});
