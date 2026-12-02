import { prepareSyntheticBackupDestination } from './scheduled-backup.test-support.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { setTimeout as delay } from 'node:timers/promises';
import Database from 'better-sqlite3';
import { openAdmittedSqlite, runWithSqliteMaintenance, runWithSqliteMaintenanceSync, SqliteMaintenanceHoldError } from './sqlite-maintenance-admission.mjs';

const root = process.cwd();
const store = (target: string) => target + '.maintenance-admission';
function interruptedClose(f: ReturnType<typeof fixture>, releaseName = 'release-close') {
    return child(`
        import fs from 'node:fs'; import path from 'node:path';
        import { openAdmittedSqlite } from './lib/sqlite-maintenance-admission.mjs';
        const target = path.join(fs.realpathSync(process.env.MEDIFLOW_DATA_DIR), 'medical.db');
        const participant = openAdmittedSqlite(target);
        const gate = path.join(target + '.maintenance-admission', 'gate', 'owner.json');
        const opened = new Map(), open = fs.openSync, close = fs.closeSync, sync = fs.fsyncSync;
        fs.openSync = function(file, ...args) { const fd = open.call(this, file, ...args); opened.set(fd, String(file)); return fd; };
        fs.closeSync = function(fd, ...args) { opened.delete(fd); return close.call(this, fd, ...args); };
        fs.fsyncSync = function(fd, ...args) {
            const result = sync.call(this, fd, ...args);
            if (opened.get(fd) === gate) {
                process.send({ stage: 'closed-native-handle-with-durable-gate' });
                const waiter = new Int32Array(new SharedArrayBuffer(4));
                while (!fs.existsSync(path.join(process.env.MEDIFLOW_DATA_DIR, ${JSON.stringify(releaseName)}))) Atomics.wait(waiter, 0, 0, 5);
            }
            return result;
        };
        participant.closeSync(); process.exit(0);
    `, f.dir);
}
function fixture() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mediflow-admission-'));
    const target = path.join(dir, 'medical.db');
    const db = new Database(target);
    db.exec('CREATE TABLE synthetic_values (id INTEGER PRIMARY KEY, value TEXT NOT NULL)');
    db.close();
    return { dir, target, cleanup: () => fs.rmSync(dir, { recursive: true, force: true }) };
}
function child(script: string, dir: string, preloads: string[] = []) {
    const worker = spawn(process.execPath, ['--import', './scripts/register-strip-types-loader.mjs', ...preloads.flatMap(file => ['--import', pathToFileURL(file).href]), '--input-type=module', '-e', script], {
        cwd: root, env: { ...process.env, MEDIFLOW_DATA_DIR: dir, MEDIFLOW_E2E_DISABLE_LEGACY_COPY: '1' },
        stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
    });
    let output = '';
    worker.stdout!.on('data', bytes => { output += bytes.toString(); });
    worker.stderr!.on('data', bytes => { output += bytes.toString(); });
    const terminal = new Promise<number | null>((resolve, reject) => {
        let failure: Error | undefined;
        const timer = setTimeout(() => { failure = new Error('owned child deadline: ' + output); worker.kill(); }, 20_000);
        worker.once('error', error => { failure = error; });
        worker.once('close', code => {
            clearTimeout(timer);
            if (failure) reject(failure);
            else resolve(code);
        });
    });
    return { worker, terminal, output: () => output };
}
function message(worker: ChildProcess) {
    return new Promise<unknown>((resolve, reject) => {
        const timer = setTimeout(() => { worker.off('message', receive); reject(new Error('child barrier deadline')); }, 10_000);
        const receive = (value: unknown) => { clearTimeout(timer); resolve(value); };
        worker.once('message', receive);
    });
}
async function waitIntent(target: string) {
    const deadline = Date.now() + 5000;
    while (!fs.existsSync(path.join(store(target), 'intent.json'))) {
        assert.ok(Date.now() < deadline, 'maintenance must publish intent');
        await delay(5);
    }
}

test('lease spans native open and close; successful maintenance admits the next connection', async () => {
    const f = fixture();
    try {
        const participant = openAdmittedSqlite(f.target, { role: 'reader', sqliteOptions: { readonly: true } });
        assert.equal(fs.readdirSync(path.join(store(f.target), 'leases')).length, 1);
        await participant.close();
        assert.equal(participant.database.open, false);
        await participant.close();
        let reached = false;
        await runWithSqliteMaintenance(f.target, { timeoutMs: 1000 }, () => { reached = true; });
        assert.equal(reached, true);
        const next = openAdmittedSqlite(f.target);
        await next.close();
    } finally { f.cleanup(); }
});

test('a terminated closer leaves its lease for exclusive maintenance after the next opener', async () => {
    const f = fixture();
    const w = interruptedClose(f);
    try {
        await message(w.worker);
        w.worker.kill('SIGKILL'); await w.terminal;
        const directory = store(f.target), owner = fs.readFileSync(path.join(directory, 'gate', 'owner.json'), 'utf8');
        const leasesBefore = fs.readdirSync(path.join(directory, 'leases')).map(name => [name, fs.readFileSync(path.join(directory, 'leases', name), 'utf8')]);
        const bytes = fs.readFileSync(f.target);
        const next = openAdmittedSqlite(f.target);
        await next.close();
        const retired = path.join(f.target + '.maintenance-retired', `gate-${JSON.parse(owner).id}`);
        assert.equal(fs.readFileSync(path.join(retired, 'owner.json'), 'utf8'), owner);
        assert.equal(fs.existsSync(path.join(directory, 'gate')), false);
        assert.deepEqual(fs.readdirSync(path.join(directory, 'leases')).map(name => [name, fs.readFileSync(path.join(directory, 'leases', name), 'utf8')]), leasesBefore);
        assert.deepEqual(fs.readFileSync(f.target), bytes);
        await runWithSqliteMaintenance(f.target, { timeoutMs: 20 }, () => assert.deepEqual(fs.readdirSync(path.join(directory, 'leases')), []));
    } finally {
        if (w.worker.exitCode === null && w.worker.signalCode === null) w.worker.kill('SIGKILL');
        await w.terminal; f.cleanup();
    }
});

test('a second live process cannot retire the gate of a paused closer', async () => {
    const f = fixture(), w = interruptedClose(f);
    try {
        await message(w.worker);
        const owner = fs.readFileSync(path.join(store(f.target), 'gate', 'owner.json'), 'utf8');
        assert.equal(JSON.parse(owner).pid, w.worker.pid);
        assert.doesNotThrow(() => process.kill(w.worker.pid!, 0));
        assert.throws(() => openAdmittedSqlite(f.target), /admission_busy/);
        assert.equal(fs.readFileSync(path.join(store(f.target), 'gate', 'owner.json'), 'utf8'), owner);
        assert.equal(fs.existsSync(f.target + '.maintenance-retired'), false);
        fs.writeFileSync(path.join(f.dir, 'release-close'), 'release');
        assert.equal(await w.terminal, 0);
        const next = openAdmittedSqlite(f.target); await next.close();
    } finally {
        if (w.worker.exitCode === null && w.worker.signalCode === null) w.worker.kill('SIGKILL');
        await w.terminal; f.cleanup();
    }
});

test('a stale recovery observer cannot rename a replacement live gate', async () => {
    const f = fixture(), dead = interruptedClose(f);
    let observer: ReturnType<typeof child> | undefined, live: ReturnType<typeof child> | undefined;
    try {
        await message(dead.worker); dead.worker.kill('SIGKILL'); await dead.terminal;
        observer = child(`
            import fs from 'node:fs'; import path from 'node:path'; import assert from 'node:assert/strict';
            import { openAdmittedSqlite } from './lib/sqlite-maintenance-admission.mjs';
            const target = path.join(fs.realpathSync(process.env.MEDIFLOW_DATA_DIR), 'medical.db');
            const rename = fs.renameSync; let paused = false;
            fs.renameSync = function(from, to) {
                if (!paused && from === path.join(target + '.maintenance-admission', 'gate')) {
                    paused = true; process.send('observed-terminated-owner');
                    const waiter = new Int32Array(new SharedArrayBuffer(4));
                    while (!fs.existsSync(path.join(process.env.MEDIFLOW_DATA_DIR, 'release-observer'))) Atomics.wait(waiter, 0, 0, 5);
                }
                return rename.call(this, from, to);
            };
            assert.throws(() => openAdmittedSqlite(target), /admission_busy/);
            console.log('live replacement preserved'); process.exit(0);
        `, f.dir);
        await message(observer.worker);
        live = child(`
            import fs from 'node:fs'; import path from 'node:path';
            import { openAdmittedSqlite } from './lib/sqlite-maintenance-admission.mjs';
            const target = path.join(fs.realpathSync(process.env.MEDIFLOW_DATA_DIR), 'medical.db');
            const gate = path.join(target + '.maintenance-admission', 'gate', 'owner.json');
            const handles = new Map(), open = fs.openSync, close = fs.closeSync, sync = fs.fsyncSync;
            fs.openSync = function(file, ...args) { const fd = open.call(this, file, ...args); handles.set(fd, String(file)); return fd; };
            fs.closeSync = function(fd, ...args) { handles.delete(fd); return close.call(this, fd, ...args); };
            fs.fsyncSync = function(fd, ...args) {
                const result = sync.call(this, fd, ...args);
                if (handles.get(fd) === gate && !fs.existsSync(path.join(process.env.MEDIFLOW_DATA_DIR, 'release-live'))) {
                    process.send('replacement-gate-live'); const waiter = new Int32Array(new SharedArrayBuffer(4));
                    while (!fs.existsSync(path.join(process.env.MEDIFLOW_DATA_DIR, 'release-live'))) Atomics.wait(waiter, 0, 0, 5);
                }
                return result;
            };
            const participant = openAdmittedSqlite(target); participant.closeSync(); process.exit(0);
        `, f.dir);
        await message(live.worker);
        const gate = path.join(store(f.target), 'gate', 'owner.json'), owner = fs.readFileSync(gate, 'utf8');
        assert.equal(JSON.parse(owner).pid, live.worker.pid);
        fs.writeFileSync(path.join(f.dir, 'release-observer'), 'release');
        assert.equal(await observer.terminal, 0, observer.output());
        assert.equal(fs.readFileSync(gate, 'utf8'), owner);
        assert.doesNotThrow(() => process.kill(live!.worker.pid!, 0));
        fs.writeFileSync(path.join(f.dir, 'release-live'), 'release');
        assert.equal(await live.terminal, 0, live.output());
    } finally {
        for (const w of [dead, observer, live]) if (w) {
            if (w.worker.exitCode === null && w.worker.signalCode === null) w.worker.kill('SIGKILL');
            await w.terminal;
        }
        f.cleanup();
    }
});

test('default async close shares the synchronous admission budget under gate contention', async () => {
    const f = fixture();
    const participant = openAdmittedSqlite(f.target);
    const gate = path.join(store(path.join(fs.realpathSync(f.dir), 'medical.db')), 'gate');
    fs.mkdirSync(gate);
    let release: ReturnType<typeof setTimeout> | undefined;
    const nativeMkdir = fs.mkdirSync;
    try {
        await assert.rejects(participant.close({ timeoutMs: 20 }), /admission_busy/);
        assert.equal(participant.database.open, false);
        assert.equal(fs.readdirSync(path.join(store(f.target), 'leases')).length, 1);
        fs.mkdirSync = ((file, options) => {
            if (String(file) === gate && !release) release = setTimeout(() => fs.rmdirSync(gate), 1200);
            return nativeMkdir(file, options);
        }) as typeof fs.mkdirSync;
        await participant.close();
        assert.deepEqual(fs.readdirSync(path.join(store(f.target), 'leases')), []);
        await runWithSqliteMaintenance(f.target, {}, () => {});
    } finally {
        fs.mkdirSync = nativeMkdir;
        clearTimeout(release);
        if (fs.existsSync(gate)) fs.rmdirSync(gate);
        await participant.close();
        f.cleanup();
    }
});

test('a maintenance owner in another process excludes a second maintenance callback', async () => {
    const f = fixture();
    const w = child(`
        import path from 'node:path';
import { pathToFileURL } from 'node:url';
        import { runWithSqliteMaintenance } from './lib/sqlite-maintenance-admission.mjs';
        await runWithSqliteMaintenance(path.join(process.env.MEDIFLOW_DATA_DIR, 'medical.db'), {}, async () => {
            const done = new Promise(resolve => process.once('message', resolve));
            process.send('MAINTENANCE'); await done;
        });
        process.disconnect();
    `, f.dir);
    try {
        assert.equal(await message(w.worker), 'MAINTENANCE');
        const intent = fs.readFileSync(path.join(store(f.target), 'intent.json'));
        await assert.rejects(runWithSqliteMaintenance(f.target, {}, () => assert.fail('overlapping maintenance')), /maintenance_pending/);
        assert.deepEqual(fs.readFileSync(path.join(store(f.target), 'intent.json')), intent);
        w.worker.send('COMPLETE');
        assert.equal(await w.terminal, 0, w.output());
        await runWithSqliteMaintenance(f.target, {}, () => {});
    } finally {
        if (w.worker.exitCode === null && w.worker.signalCode === null) w.worker.kill();
        await Promise.allSettled([w.terminal]);
        f.cleanup();
    }
});

test('intent first denies native open and cannot create a missing target', async () => {
    const f = fixture();
    fs.unlinkSync(f.target);
    try {
        await runWithSqliteMaintenance(f.target, {}, async () => {
            assert.throws(() => openAdmittedSqlite(f.target), /maintenance_pending/);
            const w = child(`
                import assert from 'node:assert/strict';
                import path from 'node:path';
import { pathToFileURL } from 'node:url';
                import { openAdmittedSqlite } from './lib/sqlite-maintenance-admission.mjs';
                assert.throws(() => openAdmittedSqlite(path.join(process.env.MEDIFLOW_DATA_DIR, 'medical.db')), /maintenance_pending/);
                process.disconnect();
            `, f.dir);
            assert.equal(await w.terminal, 0, w.output());
            assert.equal(fs.existsSync(f.target), false);
        });
    } finally { f.cleanup(); }
});

test('another process admitted first drains before snapshot; subsequent open is denied', async () => {
    const f = fixture();
    const w = child(`
        import path from 'node:path';
import { pathToFileURL } from 'node:url';
        import { openAdmittedSqlite } from './lib/sqlite-maintenance-admission.mjs';
        const lease = openAdmittedSqlite(path.join(process.env.MEDIFLOW_DATA_DIR, 'medical.db'));
        lease.database.pragma('journal_mode = WAL');
        lease.database.pragma('wal_autocheckpoint = 0');
        lease.database.prepare('INSERT INTO synthetic_values VALUES (?, ?)').run(1, 'WAL-A');
        const go = new Promise(resolve => process.once('message', resolve));
        process.send('OPEN'); await go;
        lease.database.prepare('INSERT INTO synthetic_values VALUES (?, ?)').run(2, 'DRAIN-B');
        await lease.close(); process.disconnect();
    `, f.dir);
    let operation: Promise<unknown> | undefined;
    try {
        assert.equal(await message(w.worker), 'OPEN');
        let snapshotStarted = false;
        operation = runWithSqliteMaintenance(f.target, { timeoutMs: 5000 }, async () => {
            snapshotStarted = true;
            const db = new Database(f.target, { readonly: true });
            try { await db.backup(path.join(f.dir, 'snapshot.db')); } finally { db.close(); }
        });
        void operation.catch(() => {});
        await waitIntent(f.target);
        assert.equal(snapshotStarted, false);
        assert.throws(() => openAdmittedSqlite(f.target), /maintenance_pending/);
        w.worker.send('DRAIN');
        assert.equal(await w.terminal, 0, w.output());
        await operation;
        const snapshot = new Database(path.join(f.dir, 'snapshot.db'), { readonly: true });
        try { assert.deepEqual(snapshot.prepare('SELECT value FROM synthetic_values ORDER BY id').all(), [{ value: 'WAL-A' }, { value: 'DRAIN-B' }]); }
        finally { snapshot.close(); }
    } finally {
        if (w.worker.exitCode === null && w.worker.signalCode === null) w.worker.kill();
        await Promise.allSettled([w.terminal, operation]);
        f.cleanup();
    }
});

test('drain polling does not hold the gate while another process closes its native connection', async () => {
    const f = fixture();
    const admission = store(path.join(fs.realpathSync(f.dir), 'medical.db'));
    const go = path.join(f.dir, 'close-go');
    const result = path.join(f.dir, 'close-result.json');
    const w = child(`
        import fs from 'node:fs';
        import path from 'node:path';
import { pathToFileURL } from 'node:url';
        import { setTimeout as delay } from 'node:timers/promises';
        import { openAdmittedSqlite } from './lib/sqlite-maintenance-admission.mjs';
        const dir = process.env.MEDIFLOW_DATA_DIR;
        const lease = openAdmittedSqlite(path.join(dir, 'medical.db'));
        lease.database.pragma('journal_mode = WAL');
        lease.database.pragma('wal_autocheckpoint = 0');
        lease.database.exec("INSERT INTO synthetic_values VALUES (1, 'WAL-A')");
        process.send('OPEN');
        while (!fs.existsSync(path.join(dir, 'close-go'))) await delay(2);
        lease.database.exec("INSERT INTO synthetic_values VALUES (2, 'DRAIN-B')");
        let reason = 'success';
        try { await lease.close(); } catch (error) { reason = error.reason; }
        fs.writeFileSync(path.join(dir, 'close-result.json'), JSON.stringify({ reason, nativeOpen: lease.database.open }));
        process.disconnect();
    `, f.dir);
    const nativeOpen = fs.openSync, nativeClose = fs.closeSync, nativeSync = fs.fsyncSync, nativeRead = fs.readdirSync;
    const files = new Map<number, string>();
    let operation: Promise<unknown> | undefined;
    let armed = false, held = false, snapshotStarted = false;
    try {
        assert.equal(await message(w.worker), 'OPEN');
        fs.openSync = ((file, flags, mode) => {
            const fd = nativeOpen(file, flags, mode);
            files.set(fd, String(file));
            return fd;
        }) as typeof fs.openSync;
        fs.closeSync = fd => { files.delete(fd); nativeClose(fd); };
        fs.fsyncSync = fd => {
            if (armed && !held && files.get(fd) === path.join(admission, 'gate', 'owner.json')
                && nativeRead(path.join(admission, 'leases')).length > 0) {
                held = true;
                fs.writeFileSync(go, 'close');
                const deadline = performance.now() + 15_000;
                const waiter = new Int32Array(new SharedArrayBuffer(4));
                while (!fs.existsSync(result) && performance.now() < deadline) Atomics.wait(waiter, 0, 0, 5);
                assert.ok(fs.existsSync(result), 'child must finish close while the polling gate is held');
            }
            nativeSync(fd);
        };
        fs.readdirSync = ((...args: Parameters<typeof fs.readdirSync>) => {
            if (armed && String(args[0]) === path.join(admission, 'leases') && !fs.existsSync(path.join(admission, 'gate'))) {
                fs.writeFileSync(go, 'close');
            }
            return nativeRead(...args);
        }) as typeof fs.readdirSync;
        operation = runWithSqliteMaintenance(f.target, { timeoutMs: 5000 }, async () => {
            snapshotStarted = true;
            const db = new Database(f.target, { readonly: true });
            try { await db.backup(path.join(f.dir, 'snapshot.db')); } finally { db.close(); }
        });
        void operation.catch(() => {});
        armed = true;
        assert.equal(await w.terminal, 0, w.output());
        const closed = JSON.parse(fs.readFileSync(result, 'utf8'));
        assert.equal(closed.nativeOpen, false);
        assert.equal(closed.reason, 'success', JSON.stringify({ held, closed, snapshotStarted,
            leases: nativeRead(path.join(admission, 'leases')).length }));
        await operation;
        assert.equal(held, false, 'polling must leave the gate available while leases remain');
        assert.equal(snapshotStarted, true);
        const snapshot = new Database(path.join(f.dir, 'snapshot.db'), { readonly: true });
        try { assert.deepEqual(snapshot.prepare('SELECT value FROM synthetic_values ORDER BY id').all(), [{ value: 'WAL-A' }, { value: 'DRAIN-B' }]); }
        finally { snapshot.close(); }
    } finally {
        if (w.worker.exitCode === null && w.worker.signalCode === null) w.worker.kill();
        await Promise.allSettled([w.terminal, operation]);
        fs.openSync = nativeOpen; fs.closeSync = nativeClose; fs.fsyncSync = nativeSync; fs.readdirSync = nativeRead;
        f.cleanup();
    }
});

test('zero leases after intent publication complete drain even beyond the deadline', async () => {
    const f = fixture();
    const timeoutMs = 20;
    let calls = 0;
    try {
        await runWithSqliteMaintenance(f.target, { timeoutMs, drain: async () => {
            assert.equal(fs.existsSync(path.join(store(f.target), 'intent.json')), true);
            assert.deepEqual(fs.readdirSync(path.join(store(f.target), 'leases')), []);
            const started = performance.now();
            while (performance.now() - started <= timeoutMs) await delay(timeoutMs);
            assert.throws(() => openAdmittedSqlite(f.target), /maintenance_pending/);
        } }, () => {
            calls++;
            assert.deepEqual(fs.readdirSync(path.join(store(f.target), 'leases')), []);
            assert.equal(fs.existsSync(path.join(store(f.target), 'intent.json')), true);
        });
        assert.equal(calls, 1);
        assert.equal(fs.existsSync(path.join(store(f.target), 'intent.json')), false);
        const next = openAdmittedSqlite(f.target);
        await next.close();
    } finally { f.cleanup(); }
});

test('final zero-lease verification excludes admission between counting and maintenance', async () => {
    const f = fixture();
    const admission = store(path.join(fs.realpathSync(f.dir), 'medical.db'));
    const intentFile = path.join(admission, 'intent.json');
    const nativeRead = fs.readdirSync;
    let armed = false, counts = 0, attempted = false, reason = '';
    let snapshotStarted = false, snapshotLeases = -1;
    fs.readdirSync = ((...args: Parameters<typeof fs.readdirSync>) => {
        const names = nativeRead(...args);
        if (armed && String(args[0]) === path.join(admission, 'leases') && ++counts === 2) {
            attempted = true;
            assert.equal(names.length, 0);
            const intent = fs.readFileSync(intentFile);
            // Remove intent only in this fault injection, so the competing
            // admission tests gate exclusion independently of intent refusal.
            fs.unlinkSync(intentFile);
            try {
                const contender = spawnSync(process.execPath, ['--input-type=module', '-e', `
                    import path from 'node:path';
import { pathToFileURL } from 'node:url';
                    import { openAdmittedSqlite } from './lib/sqlite-maintenance-admission.mjs';
                    try {
                        const lease = openAdmittedSqlite(path.join(process.env.MEDIFLOW_DATA_DIR, 'medical.db'));
                        lease.database.exec("INSERT INTO synthetic_values VALUES (1, 'conflicting-admission')");
                        lease.database.close();
                        console.log('admitted');
                    } catch (error) { console.log(error.reason); }
                `], { cwd: root, env: { ...process.env, MEDIFLOW_DATA_DIR: f.dir }, encoding: 'utf8', timeout: 20_000 });
                assert.equal(contender.error, undefined);
                assert.equal(contender.status, 0, contender.stderr);
                reason = contender.stdout.trim();
            } finally { fs.writeFileSync(intentFile, intent); }
        }
        return names;
    }) as typeof fs.readdirSync;
    try {
        const outcome = await runWithSqliteMaintenance(f.target, { timeoutMs: 1000, drain: async () => { armed = true; } }, () => {
            snapshotStarted = true;
            snapshotLeases = nativeRead(path.join(admission, 'leases')).length;
        }).catch(error => error);
        assert.equal(attempted, true);
        assert.equal(reason, 'admission_busy', JSON.stringify({ reason, snapshotStarted, snapshotLeases }));
        assert.equal(outcome, undefined);
        assert.equal(snapshotStarted, true);
        assert.equal(snapshotLeases, 0);
    } finally { fs.readdirSync = nativeRead; f.cleanup(); }
});

test('an advisory zero cannot authorize maintenance after a concurrent admission', async () => {
    const f = fixture();
    const admission = store(path.join(fs.realpathSync(f.dir), 'medical.db'));
    const intentFile = path.join(admission, 'intent.json');
    const nativeRead = fs.readdirSync;
    let participant: ReturnType<typeof openAdmittedSqlite> | undefined;
    let armed = false, injected = false, snapshotStarted = false;
    fs.readdirSync = ((...args: Parameters<typeof fs.readdirSync>) => {
        const names = nativeRead(...args);
        if (armed && !injected && String(args[0]) === path.join(admission, 'leases')
            && !fs.existsSync(path.join(admission, 'gate'))) {
            injected = true;
            assert.equal(names.length, 0);
            const intent = fs.readFileSync(intentFile);
            fs.unlinkSync(intentFile);
            try { participant = openAdmittedSqlite(f.target); }
            finally { fs.writeFileSync(intentFile, intent); }
        }
        return names;
    }) as typeof fs.readdirSync;
    try {
        await assert.rejects(runWithSqliteMaintenance(f.target, { timeoutMs: 20, drain: async () => { armed = true; } }, () => {
            snapshotStarted = true;
        }), /drain_timeout/);
        assert.equal(injected, true);
        assert.equal(participant?.database.open, true);
        assert.equal(snapshotStarted, false);
        assert.equal(nativeRead(path.join(admission, 'leases')).length, 1);
    } finally {
        fs.readdirSync = nativeRead;
        if (participant) await participant.close();
        f.cleanup();
    }
});

test('an unreadable advisory lease directory never authorizes maintenance', async () => {
    const f = fixture();
    const admission = store(path.join(fs.realpathSync(f.dir), 'medical.db'));
    const nativeRead = fs.readdirSync;
    let armed = false, injected = false, snapshotStarted = false;
    fs.readdirSync = ((...args: Parameters<typeof fs.readdirSync>) => {
        if (armed && String(args[0]) === path.join(admission, 'leases') && !fs.existsSync(path.join(admission, 'gate'))) {
            injected = true;
            throw Object.assign(new Error('synthetic read denied'), { code: 'EACCES' });
        }
        return nativeRead(...args);
    }) as typeof fs.readdirSync;
    try {
        await assert.rejects(runWithSqliteMaintenance(f.target, { drain: async () => { armed = true; } }, () => {
            snapshotStarted = true;
        }), /unverified_state/);
        assert.equal(injected, true);
        assert.equal(snapshotStarted, false);
    } finally { fs.readdirSync = nativeRead; f.cleanup(); }
});

test('deadline refuses maintenance before callback and leaves native database unchanged', async () => {
    const f = fixture();
    const participant = openAdmittedSqlite(f.target);
    const before = fs.readFileSync(f.target);
    try {
        let called = false;
        await assert.rejects(runWithSqliteMaintenance(f.target, { timeoutMs: 20 }, () => { called = true; }), /drain_timeout/);
        assert.equal(called, false);
        assert.deepEqual(fs.readFileSync(f.target), before);
        assert.equal(fs.existsSync(path.join(store(f.target), 'intent.json')), false, 'only this never-started invocation may cancel its own intent');
        await participant.close();
        await runWithSqliteMaintenance(f.target, {}, () => {});
    } finally { if (participant.database.open) participant.database.close(); f.cleanup(); }
});

test('a drain that closes its participant then fails preserves intent before the operation starts', async () => {
    const f = fixture();
    const participant = openAdmittedSqlite(f.target);
    try {
        let reached = false;
        await assert.rejects(runWithSqliteMaintenance(f.target, { drain: async () => {
            await participant.close();
            throw new Error('synthetic failure after Web closed');
        } }, () => { reached = true; }), SqliteMaintenanceHoldError);
        assert.equal(participant.database.open, false);
        assert.equal(reached, false);
        assert.equal(fs.existsSync(path.join(store(f.target), 'intent.json')), true);
        assert.throws(() => openAdmittedSqlite(f.target), /maintenance_pending/);
    } finally { if (participant.database.open) participant.database.close(); f.cleanup(); }
});

test('failed native close retains the lease and blocks maintenance', async () => {
    const f = fixture();
    const participant = openAdmittedSqlite(f.target);
    const nativeClose = participant.database.close;
    participant.database.close = () => { throw new Error('synthetic locked handle'); };
    try {
        await assert.rejects(participant.close(), SqliteMaintenanceHoldError);
        assert.equal(participant.database.open, true);
        assert.equal(fs.readdirSync(path.join(store(f.target), 'leases')).length, 1);
        await assert.rejects(runWithSqliteMaintenance(f.target, { timeoutMs: 10 }, () => assert.fail('no snapshot')), /drain_timeout/);
        participant.database.close = nativeClose;
        await participant.close();
    } finally { participant.database.close = nativeClose; if (participant.database.open) participant.database.close(); f.cleanup(); }
});

for (const timing of ['before intent', 'during drain']) {
    test(`maintenance retires the Web lease after SIGKILL ${timing}`, async () => {
        const f = fixture();
        const w = child(`
            import path from 'node:path';
            import { openAdmittedSqlite } from './lib/sqlite-maintenance-admission.mjs';
            const handle = openAdmittedSqlite(path.join(process.env.MEDIFLOW_DATA_DIR, 'medical.db'), { role: 'web' });
            handle.database.prepare('INSERT INTO synthetic_values (value) VALUES (?)').run('before stop');
            process.send('open');
            setInterval(() => {}, 1000);
        `, f.dir);
        try {
            assert.equal(await message(w.worker), 'open');
            const dir = path.join(store(f.target), 'leases');
            const [file] = fs.readdirSync(dir);
            const record = JSON.parse(fs.readFileSync(path.join(dir, file), 'utf8'));
            assert.equal(record.pid, w.worker.pid);
            const stop = async () => {
                w.worker.kill('SIGKILL');
                await w.terminal;
                assert.throws(() => process.kill(record.pid, 0), { code: 'ESRCH' });
            };
            if (timing === 'before intent') await stop();
            const value = await runWithSqliteMaintenance(f.target, {
                timeoutMs: 100, drain: timing === 'during drain' ? stop : undefined,
            }, () => {
                assert.deepEqual(fs.readdirSync(dir), []);
                const db = new Database(f.target, { readonly: true });
                try { return db.prepare('SELECT value FROM synthetic_values').pluck().get(); }
                finally { db.close(); }
            });
            assert.equal(value, 'before stop');
            assert.deepEqual(fs.readdirSync(store(f.target)).sort(), ['leases', 'protocol.json']);
        } finally {
            if (w.worker.exitCode === null && w.worker.signalCode === null) w.worker.kill('SIGKILL');
            await w.terminal;
            f.cleanup();
        }
    });
}

test('maintenance preserves an old lease whose PID now belongs to a live process', async () => {
    const f = fixture();
    try {
        openAdmittedSqlite(f.target).closeSync();
        const dir = path.join(store(f.target), 'leases');
        const target = fs.realpathSync(f.target), id = randomUUID();
        const record = JSON.stringify({ version: 1, target, id, role: 'web', pid: process.pid });
        const file = path.join(dir, id + '.json');
        fs.writeFileSync(file, record);
        fs.utimesSync(file, new Date(0), new Date(0));
        await assert.rejects(runWithSqliteMaintenance(f.target, { timeoutMs: 20 }, () => {}), /processo ancora attivo/);
        assert.equal(fs.readFileSync(file, 'utf8'), record);
        assert.equal(fs.existsSync(path.join(store(f.target), 'intent.json')), false);
    } finally { f.cleanup(); }
});

test('an inconclusive PID probe preserves the lease and refuses maintenance', async () => {
    const f = fixture(), participant = openAdmittedSqlite(f.target, { role: 'web' });
    const nativeKill = process.kill;
    try {
        const dir = path.join(store(f.target), 'leases');
        const [file] = fs.readdirSync(dir);
        const before = fs.readFileSync(path.join(dir, file));
        process.kill = (pid, signal) => {
            if (pid === process.pid && signal === 0) throw Object.assign(new Error(), { code: 'EPERM' });
            return nativeKill(pid, signal);
        };
        await assert.rejects(runWithSqliteMaintenance(f.target, { timeoutMs: 20 }, () => {}),
            /verificare il processo/, 'uncertain owner must block maintenance');
        assert.equal(participant.database.open, true);
        assert.deepEqual(fs.readFileSync(path.join(dir, file)), before);
    } finally {
        process.kill = nativeKill;
        participant.database.close();
        f.cleanup();
    }
});

for (const fault of ['truncated', 'different target', 'different id', 'invalid pid', 'invalid role']) {
    test(`maintenance preserves a lease with ${fault} identity`, async () => {
        const f = fixture();
        try {
            openAdmittedSqlite(f.target).closeSync();
            const id = randomUUID();
            const record = { version: 1, id: fault === 'different id' ? randomUUID() : id,
                target: fs.realpathSync(f.target) + (fault === 'different target' ? '.other' : ''),
                pid: fault === 'invalid pid' ? 2 ** 32 : process.pid, role: fault === 'invalid role' ? ['web'] : 'web' };
            const file = path.join(store(f.target), 'leases', id + '.json');
            const bytes = fault === 'truncated' ? '{' : JSON.stringify(record);
            fs.writeFileSync(file, bytes);
            await assert.rejects(runWithSqliteMaintenance(f.target, {}, () => {}), /verificare il processo/);
            assert.equal(fs.readFileSync(file, 'utf8'), bytes);
            assert.equal(fs.existsSync(path.join(store(f.target), 'intent.json')), false);
        } finally { f.cleanup(); }
    });
}

test('callback failure preserves intent and denies later admission', async () => {
    const f = fixture();
    try {
        await assert.rejects(runWithSqliteMaintenance(f.target, {}, () => { throw new Error('synthetic interrupted swap'); }), SqliteMaintenanceHoldError);
        const file = path.join(store(f.target), 'intent.json');
        fs.utimesSync(file, new Date(0), new Date(0));
        assert.throws(() => openAdmittedSqlite(f.target), /maintenance_pending/);
        await assert.rejects(runWithSqliteMaintenance(f.target, {}, () => assert.fail()), /maintenance_pending/);
        assert.ok(fs.existsSync(file));
    } finally { f.cleanup(); }
});

for (const fault of ['unknown-lease', 'target-mismatch', 'stale-gate', 'malformed-intent', 'swap-remnant']) {
    test(`${fault} never authorizes maintenance or a conflicting opener`, async () => {
        const f = fixture();
        try {
            const lease = openAdmittedSqlite(f.target); await lease.close();
            const dir = store(f.target);
            if (fault === 'stale-gate') fs.mkdirSync(path.join(dir, 'gate'));
            else if (fault === 'malformed-intent') fs.writeFileSync(path.join(dir, 'intent.json'), '{');
            else if (fault === 'swap-remnant') fs.mkdirSync(f.target + '.swap-recovery');
            else {
                const id = randomUUID();
                fs.writeFileSync(path.join(dir, 'leases', id + '.json'), fault === 'unknown-lease' ? '{}' : JSON.stringify({ version: 1, id, role: 'reader', pid: 1, target: f.target + '-different' }));
            }
            const before = fs.readFileSync(f.target);
            assert.throws(() => openAdmittedSqlite(f.target), SqliteMaintenanceHoldError);
            if (fault !== 'swap-remnant') await assert.rejects(runWithSqliteMaintenance(f.target, { timeoutMs: 10 }, () => assert.fail()), SqliteMaintenanceHoldError);
            assert.deepEqual(fs.readFileSync(f.target), before);
        } finally { f.cleanup(); }
    });
}

test('linked target or admission root is rejected without opening the target', async () => {
    const f = fixture();
    try {
        const outside = path.join(f.dir, 'outside'); fs.mkdirSync(outside);
        fs.symlinkSync(outside, store(f.target), process.platform === 'win32' ? 'junction' : 'dir');
        assert.equal(fs.lstatSync(store(f.target)).isSymbolicLink(), true);
        assert.throws(() => openAdmittedSqlite(f.target), SqliteMaintenanceHoldError);
        assert.deepEqual(fs.readdirSync(outside), []);
        fs.unlinkSync(store(f.target));
        fs.linkSync(f.target, path.join(f.dir, 'alias.db'));
        assert.throws(() => openAdmittedSqlite(f.target), SqliteMaintenanceHoldError);
    } finally { f.cleanup(); }
});

test('failed native constructor leaves an unresolved registration instead of claiming a closed handle', async () => {
    const f = fixture();
    fs.unlinkSync(f.target);
    try {
        assert.throws(() => openAdmittedSqlite(f.target, { sqliteOptions: { fileMustExist: true } }), SqliteMaintenanceHoldError);
        assert.equal(fs.existsSync(f.target), false);
        assert.equal(fs.readdirSync(path.join(store(f.target), 'leases')).length, 1);
        await assert.rejects(runWithSqliteMaintenance(f.target, { timeoutMs: 10 }, () => assert.fail()), /drain_timeout/);
    } finally { f.cleanup(); }
});

test('failed intent fsync never starts maintenance or permits a conflicting open', async () => {
    const f = fixture();
    const nativeOpen = fs.openSync, nativeSync = fs.fsyncSync;
    let intentFd = -1;
    fs.openSync = ((file, flags, mode) => {
        const fd = nativeOpen(file, flags, mode);
        if (path.basename(String(file)) === 'intent.json') intentFd = fd;
        return fd;
    }) as typeof fs.openSync;
    fs.fsyncSync = fd => { if (fd === intentFd) throw Object.assign(new Error('synthetic disk full'), { code: 'ENOSPC' }); nativeSync(fd); };
    try {
        await assert.rejects(runWithSqliteMaintenance(f.target, {}, () => assert.fail('no snapshot')), SqliteMaintenanceHoldError);
    } finally { fs.openSync = nativeOpen; fs.fsyncSync = nativeSync; }
    try {
        assert.ok(fs.existsSync(path.join(store(f.target), 'intent.json')));
        assert.throws(() => openAdmittedSqlite(f.target), /maintenance_pending/);
    } finally { f.cleanup(); }
});

test('failed directory flush retains intent and blocks conflicting admission', async () => {
    const f = fixture();
    const nativeSync = fs.fsyncSync;
    const before = fs.readFileSync(f.target);
    let injected = false;
    fs.fsyncSync = fd => {
        if (fs.fstatSync(fd).isDirectory() && fs.existsSync(path.join(store(f.target), 'intent.json'))) {
            injected = true;
            throw Object.assign(new Error('synthetic directory flush denied'), { code: 'EPERM' });
        }
        nativeSync(fd);
    };
    try {
        await assert.rejects(runWithSqliteMaintenance(f.target, {}, () => assert.fail('no snapshot')), SqliteMaintenanceHoldError);
        assert.equal(injected, true);
    } finally { fs.fsyncSync = nativeSync; }
    try {
        assert.deepEqual(fs.readFileSync(f.target), before);
        assert.ok(fs.existsSync(path.join(store(f.target), 'intent.json')));
        assert.throws(() => openAdmittedSqlite(f.target), /maintenance_pending/);
    } finally { f.cleanup(); }
});

test('process exit after callback entry leaves intent and never grants a new owner', async () => {
    const f = fixture();
    const w = child(`
        import path from 'node:path';
import { pathToFileURL } from 'node:url';
        import { runWithSqliteMaintenance } from './lib/sqlite-maintenance-admission.mjs';
        await runWithSqliteMaintenance(path.join(process.env.MEDIFLOW_DATA_DIR, 'medical.db'), {}, () => process.exit(87));
    `, f.dir);
    try {
        assert.equal(await w.terminal, 87, w.output());
        assert.throws(() => openAdmittedSqlite(f.target), /maintenance_pending/);
        await assert.rejects(runWithSqliteMaintenance(f.target, {}, () => assert.fail()), /maintenance_pending/);
    } finally { f.cleanup(); }
});

function schedulerFixture() {
    const f = fixture();
    const db = new Database(f.target);
    db.exec('CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL)');
    db.prepare('INSERT INTO settings VALUES (?, ?)').run('backupScheduler', JSON.stringify({
        config: { enabled: true, destinationDir: path.join(f.dir, 'backups') }, run: { lastRunStatus: null },
    }));
    db.close();
    prepareSyntheticBackupDestination(f.dir, path.join(f.dir, 'backups'));
    const destinationDir = path.join(f.dir, 'backups', ...(process.platform === 'win32' ? ['.mediflow-private'] : []));
    assert.deepEqual(fs.readdirSync(destinationDir), []);
    return { ...f, destinationDir };
}

const schedulerReleaseFile = 'complete-backup';
const schedulerWorker = `
    import fs from 'node:fs';
    import path from 'node:path';
import { pathToFileURL } from 'node:url';
    import Database from 'better-sqlite3';
    const target = fs.realpathSync(path.join(process.env.MEDIFLOW_DATA_DIR, 'medical.db'));
    const seen = new Set(), closed = new Set();
    const prepare = Database.prototype.prepare, close = Database.prototype.close;
    Database.prototype.prepare = function(...args) { if (this.name === target) seen.add(this); return prepare.apply(this, args); };
    Database.prototype.close = function(...args) { const result = close.apply(this, args); if (this.name === target) closed.add(this); return result; };
    if (process.env.SCHEDULER_BARRIER === '1') {
        let backupFd = null;
        const open = fs.openSync, sync = fs.fsyncSync;
        fs.openSync = function(file, ...args) {
            const fd = open.call(this, file, ...args);
            if (String(file).endsWith('.mediflow.tmp')) backupFd = fd;
            return fd;
        };
        fs.fsyncSync = function(fd) {
            if (fd === backupFd) {
                backupFd = null;
                process.send('BACKUP_WRITTEN');
                const release = path.join(process.env.MEDIFLOW_DATA_DIR, '${schedulerReleaseFile}');
                const waiter = new Int32Array(new SharedArrayBuffer(4));
                while (!fs.existsSync(release)) Atomics.wait(waiter, 0, 0, 5);
                [...seen][0].prepare('INSERT INTO synthetic_values VALUES (1, ?)').run('scheduler-finished-before-snapshot');
                if (process.env.SCHEDULER_FAIL === '1') throw new Error('synthetic backup sync failure');
            }
            return sync.call(this, fd);
        };
    }
    process.argv[1] = path.resolve('scripts/run-scheduled-backup.mjs');
    await import('./scripts/run-scheduled-backup.mjs');
    console.log('NATIVE_HANDLES:' + JSON.stringify({opened:seen.size,closed:closed.size,stillOpen:[...seen].filter(db => db.open).length}));
    process.disconnect();
`;
function schedulerChild(dir: string, barrier = false, fail = false) {
    return child(`process.env.SCHEDULER_BARRIER = '${barrier ? '1' : '0'}'; process.env.SCHEDULER_FAIL = '${fail ? '1' : '0'}';\n` + schedulerWorker, dir, [path.join(dir, 'synthetic-backup-volume.mjs')]);
}

for (const fail of [false, true]) {
    test(`real scheduler ${fail ? 'error' : 'success'} finishes and closes its only writer before maintenance snapshots`, async () => {
        const f = schedulerFixture();
        const w = schedulerChild(f.dir, true, fail);
        try {
            assert.equal(await message(w.worker), 'BACKUP_WRITTEN');
            let snapshotStarted = false;
            await runWithSqliteMaintenance(f.target, { timeoutMs: 5000, drain: async () => {
                assert.equal(fs.existsSync(path.join(store(f.target), 'intent.json')), true);
                assert.equal(snapshotStarted, false);
                assert.deepEqual(fs.readdirSync(f.destinationDir).filter(name => name.endsWith('.mediflow')), []);
                fs.writeFileSync(path.join(f.dir, schedulerReleaseFile), '');
                assert.equal(await w.terminal, fail ? 1 : 0, w.output());
            } }, async () => {
                snapshotStarted = true;
                const db = new Database(f.target, { readonly: true });
                try { await db.backup(path.join(f.dir, 'snapshot.db')); } finally { db.close(); }
            });
            assert.match(w.output(), /NATIVE_HANDLES:\{"opened":1,"closed":1,"stillOpen":0\}/);
            const snapshot = new Database(path.join(f.dir, 'snapshot.db'), { readonly: true });
            try {
                const row = snapshot.prepare('SELECT value FROM settings WHERE key = ?').get('backupScheduler') as { value: string };
                assert.equal(JSON.parse(row.value).run.lastRunStatus, fail ? 'error' : 'success');
                assert.deepEqual(snapshot.prepare('SELECT value FROM synthetic_values').all(), [{ value: 'scheduler-finished-before-snapshot' }]);
            } finally { snapshot.close(); }
            assert.deepEqual(fs.readdirSync(path.join(store(f.target), 'leases')), []);
            const next = schedulerChild(f.dir);
            assert.equal(await next.terminal, 0, next.output());
        } finally {
            if (w.worker.exitCode === null && w.worker.signalCode === null) { w.worker.kill(); await w.terminal; }
            f.cleanup();
        }
    });
}

test('scheduler admission denial never reaches its error-path writer or changes scheduler state', async () => {
    const f = schedulerFixture();
    const before = fs.readFileSync(f.target);
    try {
        await runWithSqliteMaintenance(f.target, {}, async () => {
            const w = schedulerChild(f.dir);
            assert.equal(await w.terminal, 1, w.output());
            assert.match(w.output(), /SQLITE_MAINTENANCE_HOLD: maintenance_pending/);
            assert.match(w.output(), /NATIVE_HANDLES:\{"opened":0,"closed":0,"stillOpen":0\}/);
            assert.deepEqual(fs.readFileSync(f.target), before);
            assert.deepEqual(fs.readdirSync(f.destinationDir), []);
            assert.deepEqual(fs.readdirSync(path.join(store(f.target), 'leases')), []);
        });
    } finally { f.cleanup(); }
});

for (const fault of ['destination-file', 'missing-settings']) {
    test(`scheduler ${fault} closes the initial native handle without a second open`, async () => {
        const f = schedulerFixture();
        try {
            if (fault === 'destination-file') {
                fs.rmdirSync(f.destinationDir);
                fs.writeFileSync(f.destinationDir, 'synthetic obstruction');
            }
            else { const db = new Database(f.target); db.exec('DROP TABLE settings'); db.close(); }
            const w = schedulerChild(f.dir);
            assert.equal(await w.terminal, 1, w.output());
            assert.match(w.output(), /NATIVE_HANDLES:\{"opened":1,"closed":1,"stillOpen":0\}/);
            assert.deepEqual(fs.readdirSync(path.join(store(f.target), 'leases')), []);
            await runWithSqliteMaintenance(f.target, {}, () => {});
        } finally { f.cleanup(); }
    });
}

test('scheduler drain timeout never snapshots and leaves the target unchanged until the scheduler resumes', async () => {
    const f = schedulerFixture();
    const w = schedulerChild(f.dir, true);
    try {
        assert.equal(await message(w.worker), 'BACKUP_WRITTEN');
        const before = fs.readFileSync(f.target);
        await assert.rejects(runWithSqliteMaintenance(f.target, { timeoutMs: 20 }, () => assert.fail('no snapshot')), /drain_timeout/);
        assert.deepEqual(fs.readFileSync(f.target), before);
        assert.equal(fs.existsSync(path.join(store(f.target), 'intent.json')), false);
        fs.writeFileSync(path.join(f.dir, schedulerReleaseFile), '');
        assert.equal(await w.terminal, 0, w.output());
        await runWithSqliteMaintenance(f.target, {}, () => {});
    } finally {
        if (w.worker.exitCode === null && w.worker.signalCode === null) { w.worker.kill(); await w.terminal; }
        f.cleanup();
    }
});

for (const [label, whitespace] of [['space', ' '], ['tab', '\t'], ['newline', '\n'], ['carriage-return', '\r'], ['nbsp', '\u00a0'], ['bom', '\ufeff']]) {
    for (const position of ['leading', 'trailing']) {
        test(`driver ${position} ${label} alias cannot acquire a separate participant or maintenance identity`, async () => {
            const f = fixture();
            const alias = position === 'leading' ? whitespace + f.target : f.target + whitespace;
            try {
                const before = fs.readdirSync(f.dir);
                // Alias-first is rejected before native open or lease creation.
                // It cannot establish an invisible live handle for a later owner.
                assert.throws(() => openAdmittedSqlite(alias, { sqliteOptions: { fileMustExist: true } }), /invalid_target/);
                assert.deepEqual(fs.readdirSync(f.dir), before);

                const participant = openAdmittedSqlite(f.target);
                try {
                    // A canonical live handle also cannot be evaded by spelling
                    // the maintenance target with driver-trimmed whitespace.
                    await assert.rejects(runWithSqliteMaintenance(alias, {}, () => assert.fail('no callback while canonical handle is live')), /invalid_target/);
                    assert.equal(participant.database.open, true);
                    assert.equal(fs.readdirSync(path.join(store(f.target), 'leases')).length, 1);
                } finally { await participant.close(); }

                await runWithSqliteMaintenance(f.target, {}, () => {
                    // Intent-first: an alias opener cannot write to this target.
                    assert.throws(() => openAdmittedSqlite(alias, { sqliteOptions: { fileMustExist: true } }), /invalid_target/);
                    assert.deepEqual(fs.readdirSync(path.join(store(f.target), 'leases')), []);
                });
                const inspect = new Database(f.target, { readonly: true });
                try { assert.equal((inspect.prepare('SELECT count(*) AS n FROM synthetic_values').get() as { n: number }).n, 0); }
                finally { inspect.close(); }
            } finally { f.cleanup(); }
        });
    }
}

test('internal filename and directory whitespace retains its exact filesystem identity', async () => {
    const f = fixture();
    try {
        const dir = path.join(f.dir, 'synthetic directory ');
        fs.mkdirSync(dir);
        const target = path.join(dir, 'synthetic database.db');
        const participant = openAdmittedSqlite(target);
        try {
            const actual = (participant.database.pragma('database_list') as Array<{ file: string }>)[0].file;
            assert.equal(actual, fs.realpathSync(target));
        } finally { await participant.close(); }
        assert.deepEqual(fs.readdirSync(f.dir).sort(), ['medical.db', 'synthetic directory ']);
        await runWithSqliteMaintenance(target, {}, () => {});
    } finally { f.cleanup(); }
});

test('physical replacement drains both participants and rejects the old generation at commit', async t => {
    const { replaceSqliteDatabase } = await import('./sqlite-repair');
    const { openVersionedSqliteDatabase } = await import('./sqlite-schema-open');
    const { ArchiveReplacedError, readSqliteArchiveGeneration, assertArchiveGeneration, rotateSqliteArchiveGeneration } = await import('./archive-generation');
    const { drizzle } = await import('drizzle-orm/better-sqlite3');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mediflow-physical-swap-'));
    const f = { dir, target: path.join(dir, 'medical.db') };
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const seed = openVersionedSqliteDatabase(f.target);
    try { seed.exec('CREATE TABLE synthetic_values (id INTEGER PRIMARY KEY, value TEXT NOT NULL)'); } finally { seed.close(); }
    const source = path.join(f.dir, 'source.db');
    const writer = openAdmittedSqlite(f.target);
    t.after(() => { if (writer.database.open) writer.closeSync(); });
    const expected = readSqliteArchiveGeneration(writer.database);
    const retained = writer.database.prepare('INSERT INTO synthetic_values(value) VALUES (?)');
    retained.run('original');
    const other = openAdmittedSqlite(f.target);
    t.after(() => { if (other.database.open) other.closeSync(); });
    const copy = openVersionedSqliteDatabase(source);
    try {
        copy.exec('CREATE TABLE synthetic_values (id INTEGER PRIMARY KEY, value TEXT NOT NULL)');
        copy.prepare('INSERT INTO synthetic_values VALUES (1, ?)').run('replacement');
    } finally { copy.close(); }
    await assert.rejects(runWithSqliteMaintenance(f.target, { timeoutMs: 30 }, () => assert.fail('occupied archive entered maintenance')), /drain_timeout/);
    await runWithSqliteMaintenance(f.target, { timeoutMs: 5000, drain: async () => {
        assert.throws(() => openAdmittedSqlite(f.target), /maintenance_pending/);
        await writer.close();
        assert.equal(other.database.open, true);
        await other.close();
    } }, async () => {
        assert.deepEqual([writer.database.open, other.database.open], [false, false]);
        assert.throws(() => openAdmittedSqlite(f.target), /maintenance_pending/);
        const live = new Database(f.target);
        let candidate: Database.Database | undefined;
        try {
            await replaceSqliteDatabase({ sourcePath: source, destPath: f.target, connection: live,
                prepareReplacement: staging => {
                    const db = new Database(staging);
                    try { db.transaction(() => rotateSqliteArchiveGeneration(db)).immediate(); } finally { db.close(); }
                },
                reopenConnection: () => { candidate = new Database(f.target); return candidate; },
            });
        } finally { if (candidate?.open) candidate.close(); if (live.open) live.close(); }
    });
    const fresh = openAdmittedSqlite(f.target);
    try {
        assert.throws(() => retained.run('delayed'), /closed|not open/i);
        const generation = readSqliteArchiveGeneration(fresh.database);
        assert.notEqual(generation, expected);
        const write = (bound: string) => drizzle(fresh.database).transaction(tx => {
            assertArchiveGeneration(tx, bound);
            fresh.database.prepare('INSERT INTO synthetic_values(value) VALUES (?)').run('current');
        }, { behavior: 'immediate' });
        assert.throws(() => write(expected), ArchiveReplacedError);
        assert.deepEqual(fresh.database.prepare('SELECT value FROM synthetic_values').pluck().all(), ['replacement']);
        assert.doesNotThrow(() => write(generation), 'the replacement admits its current generation');
        assert.deepEqual(fresh.database.prepare('SELECT value FROM synthetic_values ORDER BY id').pluck().all(), ['replacement', 'current']);
    } finally { await fresh.close(); }
});

test('the startup cut waits for a briefly held final gate instead of keeping its intent', async () => {
    const f = fixture();
    let holder: ChildProcess | undefined;
    try {
        const target = path.join(fs.realpathSync(f.dir), 'medical.db');
        const gate = path.join(store(target), 'gate');
        const result = runWithSqliteMaintenanceSync(target, () => {
            holder = spawn(process.execPath, ['--input-type=module', '-e', `
                import fs from 'node:fs';
                import path from 'node:path';
                import { randomUUID } from 'node:crypto';
                const target = ${JSON.stringify(target)};
                const staging = path.join(target + '.maintenance-admission', 'gate-staging');
                fs.mkdirSync(staging);
                fs.writeFileSync(path.join(staging, 'owner.json'), JSON.stringify({ version: 1, id: randomUUID(), target, pid: process.pid }));
                fs.renameSync(staging, path.join(target + '.maintenance-admission', 'gate'));
                Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 300);
                fs.rmSync(path.join(target + '.maintenance-admission', 'gate'), { recursive: true });
            `], { stdio: 'ignore' });
            const waiter = new Int32Array(new SharedArrayBuffer(4));
            const deadline = performance.now() + 20_000;
            while (!fs.existsSync(path.join(gate, 'owner.json'))) {
                assert.ok(performance.now() < deadline, 'the holder never took the gate');
                Atomics.wait(waiter, 0, 0, 5);
            }
            return 'completed';
        });
        assert.equal(result, 'completed');
        assert.equal(fs.existsSync(path.join(store(target), 'intent.json')), false);
        const next = openAdmittedSqlite(target); next.closeSync();
    } finally {
        if (holder && holder.exitCode === null && holder.signalCode === null) await new Promise(resolve => holder!.once('close', resolve));
        f.cleanup();
    }
});
