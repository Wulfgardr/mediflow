import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runWithSqliteMaintenance } from './sqlite-maintenance-admission.mjs';
import { openVersionedSqliteDatabase } from './sqlite-schema-open';

const repo = path.resolve(import.meta.dirname, '..');
const phases = ['prepared', 'retired', 'installed', 'validated', 'committed', 'cleanup'] as const;
const owners = ['dead', 'live', 'reused-by-other', 'reused-by-startup'] as const;
type Phase = typeof phases[number];
type Owner = typeof owners[number];

const reassign = `
    import fs from 'node:fs';
    import path from 'node:path';
    import { createHash } from 'node:crypto';
    const target = path.join(process.env.MEDIFLOW_DATA_DIR, 'medical.db');
    const intent = target + '.maintenance-admission/intent.json';
    const journal = target + '.swap-recovery/prepared.json';
    const commit = target + '.swap-recovery/committed.json';
    const pid = process.env.OWNER === 'reused-by-startup' ? process.pid
        : process.env.OWNER === 'reused-by-other' ? Number(process.env.REUSED_PID) : null;
    if (pid !== null && fs.existsSync(journal)) {
        const updated = JSON.stringify({ ...JSON.parse(fs.readFileSync(journal, 'utf8')), pid });
        fs.writeFileSync(journal, updated);
        if (fs.existsSync(commit)) {
            fs.writeFileSync(commit, JSON.stringify({ version: 1, journalSha256: createHash('sha256').update(updated).digest('hex') }));
        }
    }
    if (pid !== null && fs.existsSync(intent)) {
        fs.writeFileSync(intent, JSON.stringify({ ...JSON.parse(fs.readFileSync(intent, 'utf8')), pid }));
    }
`;

const web = `
    ${reassign}
    const { openDbServer } = await import('./lib/db-server.ts');
    try {
        const db = openDbServer();
        console.log(JSON.stringify({ value: db.prepare('SELECT first_name FROM patients').pluck().get(),
            integrity: db.pragma('integrity_check', { simple: true }) }));
    } catch (error) {
        console.log(JSON.stringify({ hold: error.message }));
        process.exitCode = 3;
    }
`;

const launcher = `
    ${reassign}
    const { runArchiveMaintenanceWebOwner } = await import('./lib/security/archive-maintenance-owner.ts');
    try {
        await runArchiveMaintenanceWebOwner(process.env.SYNTHETIC_APP_ROOT);
        const Database = (await import('better-sqlite3')).default;
        const db = new Database(path.join(process.env.MEDIFLOW_DATA_DIR, 'medical.db'), { readonly: true });
        try {
            console.log(JSON.stringify({ value: db.prepare('SELECT first_name FROM patients').pluck().get(),
                integrity: db.pragma('integrity_check', { simple: true }) }));
        } finally { db.close(); }
    } catch (error) {
        console.log(JSON.stringify({ hold: error.message }));
        process.exitCode = 3;
    }
`;

const check = `
    ${reassign}
    const { GET } = await import('./app/api/auth/check/route.ts');
    const body = await (await GET(new Request('http://127.0.0.1/api/auth/check'))).json();
    if (body.status !== 'ok') { console.log(JSON.stringify({ hold: body.error })); process.exit(3); }
    const Database = (await import('better-sqlite3')).default;
    const db = new Database(path.join(process.env.MEDIFLOW_DATA_DIR, 'medical.db'), { readonly: true });
    try {
        console.log(JSON.stringify({ value: db.prepare('SELECT first_name FROM patients').pluck().get(),
            integrity: db.pragma('integrity_check', { simple: true }) }));
    } finally { db.close(); }
`;

const swap = `
    import fs from 'node:fs';
    import path from 'node:path';
    import { spawnSync } from 'node:child_process';
    import Database from 'better-sqlite3';
    import { runWithSqliteMaintenance } from './lib/sqlite-maintenance-admission.mjs';
    import { replaceSqliteDatabase } from './lib/sqlite-repair.ts';
    const dir = process.env.MEDIFLOW_DATA_DIR;
    const target = path.join(dir, 'medical.db');
    const intent = target + '.maintenance-admission/intent.json';
    await runWithSqliteMaintenance(target, {}, async () => {
        await replaceSqliteDatabase({
            sourcePath: path.join(process.env.SYNTHETIC_SOURCE_DIR, 'replacement.db'), destPath: target,
            connection: new Database(target), reopenConnection: () => new Database(target),
            onPhaseForTest: phase => {
                if (phase !== process.env.PHASE) return;
                if (process.env.INTENT === 'absent') fs.unlinkSync(intent);
                if (process.env.OWNER === 'live') {
                    const result = spawnSync(process.execPath, ['scripts/run-strip-types.mjs', '--input-type=module',
                        '-e', ${JSON.stringify(web)}], { env: process.env, encoding: 'utf8', timeout: 30_000 });
                    if (result.error || result.signal || result.status !== 3) {
                        console.error(result.error ?? result.signal, result.status, result.stdout, result.stderr);
                        process.exit(1);
                    }
                    console.log(result.stdout.trim().split('\\n').pop());
                }
                process.exit(86);
            },
        });
        if (process.env.PHASE === 'returned') process.exit(86);
    });
`;

interface Fixture { base: string; data: string; app: string; source: string; target: string }

function fixture(t: { after: (callback: () => void) => void }): Fixture {
    const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mediflow-interrupted-swap-')));
    t.after(() => fs.rmSync(base, { recursive: true, force: true }));
    const data = path.join(base, 'data'), app = path.join(base, 'app'), source = path.join(base, 'source');
    for (const dir of [data, source, path.join(app, '.next', 'standalone')]) fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(app, '.next', 'standalone', 'server.js'), 'process.exit(0);\n');
    for (const [file, value] of [[path.join(data, 'medical.db'), 'Archive A'], [path.join(source, 'replacement.db'), 'Archive B']]) {
        const db = openVersionedSqliteDatabase(file);
        try {
            db.prepare('INSERT INTO patients (id, first_name, last_name, tax_code) VALUES (?, ?, ?, ?)')
                .run('synthetic-swap-patient', value, 'Synthetic', 'SYNTHETIC');
            db.pragma('wal_checkpoint(TRUNCATE)');
        } finally { db.close(); }
    }
    return { base, data, app, source, target: path.join(data, 'medical.db') };
}

function run(f: Fixture, script: string, env: Record<string, string> = {}) {
    const result = spawnSync(process.execPath, ['scripts/run-strip-types.mjs', '--input-type=module', '-e', script], {
        cwd: repo, encoding: 'utf8', timeout: 60_000,
        env: { ...process.env, MEDIFLOW_DATA_DIR: f.data, MEDIFLOW_E2E_DISABLE_LEGACY_COPY: '1',
            SYNTHETIC_SOURCE_DIR: f.source, SYNTHETIC_APP_ROOT: f.app, ...env },
    });
    assert.ifError(result.error);
    assert.equal(result.signal, null, result.stderr);
    return result;
}

function interrupt(f: Fixture, phase: Phase | 'returned', intent: 'present' | 'absent' = 'present', owner: Owner = 'dead') {
    const result = run(f, swap, { PHASE: phase, INTENT: intent, OWNER: owner });
    assert.equal(result.status, 86, result.stdout + result.stderr);
    return result;
}

function outcome(result: ReturnType<typeof run>) {
    return JSON.parse(result.stdout.trim().split('\n').at(-1) ?? 'null');
}

function contents(dir: string) {
    return Object.fromEntries(fs.readdirSync(dir, { recursive: true }).map(String).sort().flatMap(name => {
        const file = path.join(dir, name);
        return fs.statSync(file).isDirectory() ? [[name + '/', 'dir']] : [[name, createHash('sha256').update(fs.readFileSync(file)).digest('hex')]];
    }));
}

function retiredIntents(f: Fixture) {
    const dir = f.target + '.maintenance-retired';
    return fs.existsSync(dir) ? fs.readdirSync(dir) : [];
}

function deadPid() {
    const result = spawnSync(process.execPath, ['-e', '']);
    assert.equal(result.status, 0);
    return result.pid;
}

function assertRecovered(f: Fixture, result: ReturnType<typeof run>, phase: Phase, intent: 'present' | 'absent') {
    assert.equal(result.status, 0, result.stdout + result.stderr);
    const value = phase === 'committed' || phase === 'cleanup' ? 'Archive B' : 'Archive A';
    assert.deepEqual(outcome(result), { value, integrity: 'ok' });
    assert.equal(fs.existsSync(f.target + '.swap-recovery'), false);
    assert.equal(fs.existsSync(f.target + '.maintenance-admission/intent.json'), false);
    assert.deepEqual(fs.readdirSync(f.target + '.maintenance-admission/leases'), []);
    assert.equal(retiredIntents(f).length, intent === 'present' ? 1 : 0);
}

test('a clean restart reopens the recovered archive with only retired intent evidence', t => {
    const f = fixture(t);
    interrupt(f, 'prepared');
    assertRecovered(f, run(f, web), 'prepared', 'present');
    const evidence = retiredIntents(f);
    assertRecovered(f, run(f, web), 'prepared', 'present');
    assert.deepEqual(retiredIntents(f), evidence);
});

for (const phase of phases) {
    for (const intent of ['present', 'absent'] as const) {
        for (const owner of owners) {
            test(`openDbServer after a swap interrupted at ${phase}, intent ${intent}, owner ${owner}`, t => {
                const f = fixture(t);
                const interrupted = interrupt(f, phase, intent, owner);
                const intentPath = f.target + '.maintenance-admission/intent.json';
                if (owner === 'live') {
                    assert.match(outcome(interrupted).hold, /SQLITE_(MAINTENANCE_HOLD|SWAP_RECOVERY_REQUIRED)/);
                    assert.equal(fs.existsSync(intentPath), intent === 'present');
                    assert.equal(fs.existsSync(f.target + '.swap-recovery/prepared.json'), true);
                    assert.deepEqual(retiredIntents(f), []);
                    return;
                }
                if (owner === 'reused-by-other') {
                    run(f, reassign, { OWNER: owner, REUSED_PID: String(process.pid) });
                    const before = contents(f.data);
                    const result = run(f, web);
                    assert.equal(result.status, 3, result.stdout + result.stderr);
                    assert.match(outcome(result).hold, /SQLITE_(MAINTENANCE_HOLD|SWAP_RECOVERY_REQUIRED)/);
                    assert.deepEqual(contents(f.data), before);
                    return;
                }
                assertRecovered(f, run(f, web, { OWNER: owner }), phase, intent);
            });
        }
    }
}

for (const phase of phases) {
    test(`Web launcher after a swap interrupted at ${phase} with its intent and a terminated owner`, t => {
        const f = fixture(t);
        interrupt(f, phase);
        assertRecovered(f, run(f, launcher), phase, 'present');
    });
}

for (const phase of phases) {
    test(`Web archive check after a swap interrupted at ${phase} with its intent and a terminated owner`, t => {
        const f = fixture(t);
        interrupt(f, phase);
        assertRecovered(f, run(f, check), phase, 'present');
    });
}

test('Web archive check on hold names the unfinished maintenance and keeps every file', t => {
    const f = fixture(t);
    interrupt(f, 'retired');
    run(f, reassign, { OWNER: 'reused-by-other', REUSED_PID: String(process.pid) });
    const before = contents(f.data);
    const result = run(f, check);
    assert.equal(result.status, 3, result.stdout + result.stderr);
    const { hold } = outcome(result);
    assert.equal(hold.code, 'AUTH_CHECK_FAILED');
    assert.match(hold.message, /manutenzione dell’archivio non risulta conclusa/u);
    assert.deepEqual(contents(f.data), before);
});

test('Web launcher recovers when the restarted process reuses the owner PID', t => {
    const f = fixture(t);
    interrupt(f, 'retired');
    assertRecovered(f, run(f, launcher, { OWNER: 'reused-by-startup' }), 'retired', 'present');
});

test('Web launcher stays on hold when another live process holds the owner PID', t => {
    const f = fixture(t);
    interrupt(f, 'retired');
    run(f, reassign, { OWNER: 'reused-by-other', REUSED_PID: String(process.pid) });
    const before = contents(f.data);
    const result = run(f, launcher);
    assert.equal(result.status, 3, result.stdout + result.stderr);
    assert.deepEqual(contents(f.data), before);
});

const rollback = `
    import path from 'node:path';
    const { openAdmittedSqlite } = await import(process.env.EARLIER_ADMISSION);
    try {
        const admitted = openAdmittedSqlite(path.join(process.env.MEDIFLOW_DATA_DIR, 'medical.db'), { sqliteOptions: { fileMustExist: true } });
        const value = admitted.database.prepare('SELECT first_name FROM patients').pluck().get();
        admitted.closeSync();
        console.log(JSON.stringify({ value }));
    } catch (error) {
        console.log(JSON.stringify({ hold: error.message }));
        process.exitCode = 3;
    }
`;

function earlierAdmission(t: { after: (callback: () => void) => void }, revision: string) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mediflow-earlier-admission-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const sqlite = import.meta.resolve('better-sqlite3');
    for (const name of ['sqlite-maintenance-admission.mjs', 'sqlite-durability.mjs']) {
        const source = execFileSync('git', ['show', `${revision}:lib/${name}`], { cwd: repo, encoding: 'utf8' });
        fs.writeFileSync(path.join(dir, name), source.replace("from 'better-sqlite3'", `from ${JSON.stringify(sqlite)}`));
    }
    return path.join(dir, 'sqlite-maintenance-admission.mjs');
}

for (const [release, revision] of [['0.9.1 candidate', '20cfca118e9d40568cf82d36e0fbe483dd9a2ca1'], ['0.9.0', 'e0012acb98e4e19b4f28b70e00fce7611927262e']]) {
    test(`after a recovery the ${release} admission still opens the archive`, t => {
        const f = fixture(t);
        interrupt(f, 'retired');
        assertRecovered(f, run(f, web), 'retired', 'present');
        const result = run(f, rollback, { EARLIER_ADMISSION: earlierAdmission(t, revision) });
        assert.equal(result.status, 0, `rollback to ${release} must open the archive: ${result.stdout}`);
        assert.deepEqual(outcome(result), { value: 'Archive A' });
    });
}

const killedCloser = `
    import fs from 'node:fs';
    import path from 'node:path';
    const { openAdmittedSqlite } = await import(process.env.ADMISSION ?? './lib/sqlite-maintenance-admission.mjs');
    const target = path.join(process.env.MEDIFLOW_DATA_DIR, 'medical.db');
    const participant = openAdmittedSqlite(target, { role: 'web', sqliteOptions: { fileMustExist: true } });
    const gate = path.join(target + '.maintenance-admission', 'gate', 'owner.json');
    const opened = new Map(), open = fs.openSync, sync = fs.fsyncSync;
    fs.openSync = function (file, ...args) { const fd = open.call(this, file, ...args); opened.set(fd, String(file)); return fd; };
    fs.fsyncSync = function (fd, ...args) {
        const result = sync.call(this, fd, ...args);
        if (opened.get(fd) === gate) process.kill(process.pid, 'SIGKILL');
        return result;
    };
    participant.closeSync();
`;

for (const [release, revision] of [['0.9.1 candidate', '20cfca118e9d40568cf82d36e0fbe483dd9a2ca1'], ['0.9.0', 'e0012acb98e4e19b4f28b70e00fce7611927262e']]) {
    test(`after retiring the gate and lease of a killed Web process the ${release} admission still opens the archive`, async t => {
        const f = fixture(t);
        const killed = spawnSync(process.execPath, ['--input-type=module', '-e', killedCloser], {
            cwd: repo, encoding: 'utf8', timeout: 60_000, env: { ...process.env, MEDIFLOW_DATA_DIR: f.data, MEDIFLOW_E2E_DISABLE_LEGACY_COPY: '1' },
        });
        assert.equal(killed.signal, 'SIGKILL', killed.stdout + killed.stderr);
        assert.equal(fs.existsSync(f.target + '.maintenance-admission/gate/owner.json'), true);
        const reopened = run(f, web);
        assert.equal(reopened.status, 0, reopened.stdout + reopened.stderr);
        assert.equal(fs.existsSync(f.target + '.maintenance-admission/gate'), false);
        const leases = path.join(f.target + '.maintenance-admission', 'leases');
        assert.equal(fs.readdirSync(leases).length, 1);
        await runWithSqliteMaintenance(f.target, {}, () => assert.deepEqual(fs.readdirSync(leases), []));
        const result = run(f, rollback, { EARLIER_ADMISSION: earlierAdmission(t, revision) });
        assert.equal(result.status, 0, `rollback to ${release} after a retired gate must open the archive: ${result.stdout}`);
        assert.deepEqual(outcome(result), { value: 'Archive A' });
    });
}

const candidateRevision = '20cfca118e9d40568cf82d36e0fbe483dd9a2ca1';
const v090Revision = 'e0012acb98e4e19b4f28b70e00fce7611927262e';

function gateRetiredByCandidate(t: { after: (callback: () => void) => void }, f: Fixture) {
    const candidate = earlierAdmission(t, candidateRevision);
    const killed = spawnSync(process.execPath, ['--input-type=module', '-e', killedCloser], {
        cwd: repo, encoding: 'utf8', timeout: 60_000,
        env: { ...process.env, MEDIFLOW_DATA_DIR: f.data, MEDIFLOW_E2E_DISABLE_LEGACY_COPY: '1', ADMISSION: candidate },
    });
    assert.equal(killed.signal, 'SIGKILL', killed.stdout + killed.stderr);
    const reopened = run(f, rollback, { EARLIER_ADMISSION: candidate });
    assert.equal(reopened.status, 0, reopened.stdout + reopened.stderr);
    const root = f.target + '.maintenance-admission';
    const names = fs.readdirSync(root).filter(name => name.startsWith('gate-retired-'));
    assert.equal(names.length, 1);
    return { root, name: names[0]!, id: names[0]!.slice('gate-retired-'.length), retired: f.target + '.maintenance-retired' };
}

function tree(dir: string) {
    return fs.existsSync(dir) ? contents(dir) : {};
}

test('a gate the candidate retired inside the admission directory moves out on the next open, so 0.9.0 opens the archive', t => {
    const f = fixture(t);
    const gate = gateRetiredByCandidate(t, f);
    const owner = fs.readFileSync(path.join(gate.root, gate.name, 'owner.json'), 'utf8');
    const opened = run(f, web);
    assert.equal(opened.status, 0, opened.stdout + opened.stderr);
    assert.deepEqual(fs.readdirSync(gate.root).filter(name => name.startsWith('gate-retired-')), []);
    assert.equal(fs.readFileSync(path.join(gate.retired, `gate-${gate.id}`, 'owner.json'), 'utf8'), owner);
    const result = run(f, rollback, { EARLIER_ADMISSION: earlierAdmission(t, v090Revision) });
    assert.equal(result.status, 0, `rollback to 0.9.0 after a candidate-era retired gate must open the archive: ${result.stdout}`);
    assert.deepEqual(outcome(result), { value: 'Archive A' });
});

const permissionsApply = process.platform !== 'win32' && process.getuid?.() !== 0;

for (const unsafe of ['name-collision', 'running-owner', 'read-only-retired-directory'] as const) {
    test(`a candidate-era retired gate stays in place with ${unsafe} and the archive still opens`, { skip: unsafe === 'read-only-retired-directory' && !permissionsApply }, t => {
        const f = fixture(t);
        const gate = gateRetiredByCandidate(t, f);
        if (unsafe === 'name-collision') {
            fs.mkdirSync(path.join(gate.retired, `gate-${gate.id}`), { recursive: true });
            fs.writeFileSync(path.join(gate.retired, `gate-${gate.id}`, 'owner.json'), 'synthetic-collision');
        }
        if (unsafe === 'running-owner') {
            const file = path.join(gate.root, gate.name, 'owner.json');
            fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(fs.readFileSync(file, 'utf8')), pid: process.pid }));
        }
        if (unsafe === 'read-only-retired-directory') fs.mkdirSync(gate.retired, { mode: 0o500 });
        const before = { gate: tree(path.join(gate.root, gate.name)), retired: tree(gate.retired) };
        const opened = run(f, web);
        if (unsafe === 'read-only-retired-directory') fs.chmodSync(gate.retired, 0o700);
        assert.equal(opened.status, 0, opened.stdout + opened.stderr);
        assert.deepEqual(outcome(opened), { value: 'Archive A', integrity: 'ok' });
        assert.deepEqual({ gate: tree(path.join(gate.root, gate.name)), retired: tree(gate.retired) }, before);
    });
}

function listing(dir: string) {
    return fs.readdirSync(dir, { recursive: true }).map(String).sort().map(name => {
        const info = fs.lstatSync(path.join(dir, name));
        return [name, info.isDirectory() ? 'dir' : info.size, info.mode];
    });
}

for (const flaw of ['truncated-record', 'missing-record', 'id-differs-from-name', 'extra-field', 'unreadable-record'] as const) {
    test(`a candidate-era retired gate with ${flaw} stops the open with the candidate's code and nothing moves`, { skip: flaw === 'unreadable-record' && !permissionsApply }, t => {
        const f = fixture(t);
        const gate = gateRetiredByCandidate(t, f);
        const record = path.join(gate.root, gate.name, 'owner.json');
        const owner = JSON.parse(fs.readFileSync(record, 'utf8'));
        if (flaw === 'truncated-record') fs.writeFileSync(record, JSON.stringify(owner).slice(0, 20));
        if (flaw === 'missing-record') fs.unlinkSync(record);
        if (flaw === 'id-differs-from-name') fs.writeFileSync(record, JSON.stringify({ ...owner, id: randomUUID() }));
        if (flaw === 'extra-field') fs.writeFileSync(record, JSON.stringify({ ...owner, synthetic: true }));
        if (flaw === 'unreadable-record') fs.chmodSync(record, 0o000);
        const before = listing(f.data);
        const candidate = run(f, rollback, { EARLIER_ADMISSION: earlierAdmission(t, candidateRevision) });
        assert.equal(candidate.status, 3, candidate.stdout + candidate.stderr);
        const head = run(f, rollback, { EARLIER_ADMISSION: path.join(repo, 'lib', 'sqlite-maintenance-admission.mjs') });
        assert.equal(head.status, 3, head.stdout + head.stderr);
        assert.equal(outcome(head).hold, outcome(candidate).hold);
        const opened = run(f, web);
        assert.equal(opened.status, 3, opened.stdout + opened.stderr);
        assert.equal(outcome(opened).hold, outcome(candidate).hold);
        assert.deepEqual(listing(f.data), before);
    });
}

const takeover = `
    import fs from 'node:fs';
    const copyFileSync = fs.copyFileSync;
    fs.copyFileSync = function (source, destination, ...args) {
        if (String(source).endsWith('original.db') && String(destination).endsWith('restore.db')) {
            fs.writeFileSync(process.env.TAKEOVER_MARKER, String(process.pid));
            if (process.env.TAKEOVER === 'killed') process.kill(process.pid, 'SIGKILL');
            const waiter = new Int32Array(new SharedArrayBuffer(4));
            while (!fs.existsSync(process.env.TAKEOVER_RELEASE)) Atomics.wait(waiter, 0, 0, 20);
            process.kill(process.pid, 'SIGKILL');
        }
        return copyFileSync.call(this, source, destination, ...args);
    };
    const { openDbServer } = await import('./lib/db-server.ts');
    openDbServer();
`;

function waitFor(file: string) {
    const waiter = new Int32Array(new SharedArrayBuffer(4));
    const deadline = Date.now() + 60_000;
    while (!fs.existsSync(file)) {
        assert.ok(Date.now() < deadline, `timed out waiting for ${file}`);
        Atomics.wait(waiter, 0, 0, 20);
    }
}

test('a third startup recovers the original after the startup that took over the interrupted swap died before touching the archive', t => {
    const f = fixture(t);
    const marker = path.join(f.base, 'takeover-reached');
    interrupt(f, 'prepared');
    const second = spawnSync(process.execPath, ['scripts/run-strip-types.mjs', '--input-type=module', '-e', takeover], {
        cwd: repo, encoding: 'utf8', timeout: 60_000,
        env: { ...process.env, MEDIFLOW_DATA_DIR: f.data, MEDIFLOW_E2E_DISABLE_LEGACY_COPY: '1', TAKEOVER: 'killed', TAKEOVER_MARKER: marker },
    });
    assert.notEqual(second.status, 0, second.stdout + second.stderr);
    assert.equal(fs.existsSync(marker), true, second.stdout + second.stderr);
    assert.equal(fs.existsSync(f.target + '.swap-recovery/restore.db'), false);
    const journal = JSON.parse(fs.readFileSync(f.target + '.swap-recovery/prepared.json', 'utf8'));
    const intent = JSON.parse(fs.readFileSync(f.target + '.maintenance-admission/intent.json', 'utf8'));
    assert.notEqual(intent.pid, journal.pid);
    const third = run(f, web);
    assert.equal(third.status, 0, third.stdout + third.stderr);
    assert.deepEqual(outcome(third), { value: 'Archive A', integrity: 'ok' });
    assert.equal(fs.existsSync(f.target + '.swap-recovery'), false);
    assert.equal(fs.existsSync(f.target + '.maintenance-admission/intent.json'), false);
});

test('a startup stays on hold while the startup that took over the interrupted swap is still running', async t => {
    const f = fixture(t);
    const marker = path.join(f.base, 'takeover-reached');
    const release = path.join(f.base, 'takeover-release');
    interrupt(f, 'prepared');
    const second = spawn(process.execPath, ['scripts/run-strip-types.mjs', '--input-type=module', '-e', takeover], {
        cwd: repo, stdio: 'ignore',
        env: { ...process.env, MEDIFLOW_DATA_DIR: f.data, MEDIFLOW_E2E_DISABLE_LEGACY_COPY: '1', TAKEOVER: 'paused', TAKEOVER_MARKER: marker, TAKEOVER_RELEASE: release },
    });
    const closed = new Promise<void>(resolve => second.once('close', () => resolve()));
    try {
        waitFor(marker);
        const before = contents(f.data);
        const third = run(f, web);
        assert.equal(third.status, 3, `a live takeover must keep the archive on hold: ${third.stdout}`);
        assert.deepEqual(contents(f.data), before);
    } finally {
        fs.writeFileSync(release, 'release');
        await closed;
    }
    const fourth = run(f, web);
    assert.equal(fourth.status, 0, fourth.stdout + fourth.stderr);
    assert.deepEqual(outcome(fourth), { value: 'Archive A', integrity: 'ok' });
});

const blockedFinalGate = `
    import fs from 'node:fs';
    import path from 'node:path';
    import { randomUUID } from 'node:crypto';
    const target = path.join(fs.realpathSync(process.env.MEDIFLOW_DATA_DIR), 'medical.db');
    const opened = new Map(), open = fs.openSync, sync = fs.fsyncSync;
    fs.openSync = function (file, ...args) { const fd = open.call(this, file, ...args); opened.set(fd, String(file)); return fd; };
    fs.fsyncSync = function (fd, ...args) {
        const result = sync.call(this, fd, ...args);
        if (String(opened.get(fd)).endsWith('committed.json')) {
            const gate = path.join(target + '.maintenance-admission', 'gate-held-by-test');
            fs.mkdirSync(gate);
            fs.writeFileSync(path.join(gate, 'owner.json'), JSON.stringify({ version: 1, id: randomUUID(), target, pid: Number(process.env.LIVE_PID) }));
            fs.renameSync(gate, path.join(target + '.maintenance-admission', 'gate'));
        }
        return result;
    };
    const { openDbServer } = await import('./lib/db-server.ts');
    try { openDbServer(); console.log(JSON.stringify({ opened: true })); }
    catch (error) { console.log(JSON.stringify({ hold: error.message })); process.exitCode = 3; }
`;

test('a recovery whose final gate stays busy keeps its journal and the next startup finishes it', t => {
    const f = fixture(t);
    interrupt(f, 'retired');
    const first = run(f, blockedFinalGate, { LIVE_PID: String(process.pid) });
    assert.equal(first.status, 3, first.stdout + first.stderr);
    assert.match(outcome(first).hold, /admission_busy/);
    assert.equal(fs.existsSync(f.target + '.swap-recovery/committed.json'), true, 'the journal stays until the intent is gone');
    fs.rmSync(f.target + '.maintenance-admission/gate', { recursive: true });
    const second = run(f, web);
    assert.equal(second.status, 0, second.stdout + second.stderr);
    assert.deepEqual(outcome(second), { value: 'Archive A', integrity: 'ok' });
    assert.equal(fs.existsSync(f.target + '.swap-recovery'), false);
    assert.equal(fs.existsSync(f.target + '.maintenance-admission/intent.json'), false);
});

const pausedCleanup = `
    import fs from 'node:fs';
    const unlinkSync = fs.unlinkSync;
    let paused = false;
    fs.unlinkSync = function (file, ...args) {
        if (!paused && String(file).includes('.swap-recovery')) {
            paused = true;
            fs.writeFileSync(process.env.PAUSE_MARKER, 'cleanup');
            const waiter = new Int32Array(new SharedArrayBuffer(4));
            while (!fs.existsSync(process.env.PAUSE_RELEASE)) Atomics.wait(waiter, 0, 0, 20);
        }
        return unlinkSync.call(this, file, ...args);
    };
    const { openDbServer } = await import('./lib/db-server.ts');
    openDbServer();
`;

const pausedBeforeCommit = `
    import fs from 'node:fs';
    const readFileSync = fs.readFileSync;
    let reads = 0;
    fs.readFileSync = function (file, ...args) {
        const result = readFileSync.call(this, file, ...args);
        if (String(file).endsWith('committed.json') && ++reads === 2) {
            fs.writeFileSync(process.env.PAUSE_MARKER, 'before-commit');
            const waiter = new Int32Array(new SharedArrayBuffer(4));
            while (!fs.existsSync(process.env.PAUSE_RELEASE)) Atomics.wait(waiter, 0, 0, 20);
        }
        return result;
    };
    const { openDbServer } = await import('./lib/db-server.ts');
    openDbServer();
`;

test('a second startup during the first one\'s journal cleanup cannot leave an intent that no journal explains', async t => {
    const f = fixture(t);
    interrupt(f, 'retired');
    const [firstMarker, firstRelease, secondMarker, secondRelease] = ['first-paused', 'first-release', 'second-paused', 'second-release'].map(name => path.join(f.base, name));
    const env = { ...process.env, MEDIFLOW_DATA_DIR: f.data, MEDIFLOW_E2E_DISABLE_LEGACY_COPY: '1' };
    const first = spawn(process.execPath, ['scripts/run-strip-types.mjs', '--input-type=module', '-e', pausedCleanup], {
        cwd: repo, stdio: 'ignore', env: { ...env, PAUSE_MARKER: firstMarker, PAUSE_RELEASE: firstRelease } });
    const firstClosed = new Promise<void>(resolve => first.once('close', () => resolve()));
    let secondClosed: Promise<void> | undefined;
    try {
        waitFor(firstMarker);
        const second = spawn(process.execPath, ['scripts/run-strip-types.mjs', '--input-type=module', '-e', pausedBeforeCommit], {
            cwd: repo, stdio: 'ignore', env: { ...env, PAUSE_MARKER: secondMarker, PAUSE_RELEASE: secondRelease } });
        let secondExited = false;
        secondClosed = new Promise<void>(resolve => second.once('close', () => { secondExited = true; resolve(); }));
        const deadline = Date.now() + 60_000;
        while (!fs.existsSync(secondMarker) && !secondExited) {
            assert.ok(Date.now() < deadline, 'the second startup neither paused nor exited');
            await new Promise(resolve => setTimeout(resolve, 20));
        }
        fs.writeFileSync(firstRelease, 'release');
        await firstClosed;
    } finally {
        fs.writeFileSync(firstRelease, 'release');
        fs.writeFileSync(secondRelease, 'release');
        await firstClosed;
        await secondClosed;
    }
    const third = run(f, web);
    assert.equal(third.status, 0, `the archive must reopen after both startups: ${third.stdout}`);
    assert.deepEqual(outcome(third), { value: 'Archive A', integrity: 'ok' });
    assert.equal(fs.existsSync(f.target + '.swap-recovery'), false);
    assert.equal(fs.existsSync(f.target + '.maintenance-admission/intent.json'), false);
});

for (const leftover of ['empty gate left by an interrupted release', 'gate with an empty owner record left by an interrupted acquisition'] as const) {
    test(`the archive stays closed with a ${leftover}, names the unfinished maintenance and changes nothing`, t => {
        const f = fixture(t);
        const first = run(f, web);
        assert.equal(first.status, 0, first.stdout + first.stderr);
        const gate = f.target + '.maintenance-admission/gate';
        fs.mkdirSync(gate);
        if (leftover.startsWith('gate with')) fs.writeFileSync(path.join(gate, 'owner.json'), '');
        const before = contents(f.data);
        const opened = run(f, web);
        assert.equal(opened.status, 3, opened.stdout + opened.stderr);
        assert.match(outcome(opened).hold, /SQLITE_MAINTENANCE_HOLD/);
        const checked = run(f, check);
        assert.equal(checked.status, 3, checked.stdout + checked.stderr);
        const { hold } = outcome(checked);
        assert.equal(hold.code, 'AUTH_CHECK_FAILED');
        assert.match(hold.message, /manutenzione dell’archivio non risulta conclusa/u);
        assert.deepEqual(contents(f.data), before);
    });
}

const flaws = ['missing-journal', 'intent-of-another-owner', 'corrupt-original', 'lease', 'malformed-intent', 'retired-name-taken', 'completed-swap'] as const;
for (const flaw of flaws) {
    for (const startup of ['openDbServer', 'Web launcher'] as const) {
        test(`${startup} keeps every artifact on hold with ${flaw}`, t => {
            const f = fixture(t);
            interrupt(f, flaw === 'completed-swap' ? 'returned' : 'retired');
            const root = f.target + '.maintenance-admission';
            const intentPath = path.join(root, 'intent.json');
            const intent = JSON.parse(fs.readFileSync(intentPath, 'utf8'));
            const journal = f.target + '.swap-recovery/prepared.json';
            if (flaw === 'missing-journal') fs.unlinkSync(journal);
            if (flaw === 'intent-of-another-owner') fs.writeFileSync(intentPath, JSON.stringify({ ...intent, pid: deadPid() }));
            if (flaw === 'corrupt-original') fs.appendFileSync(f.target + '.swap-recovery/original.db', Buffer.from([1]));
            if (flaw === 'lease') {
                const id = randomUUID();
                fs.writeFileSync(path.join(root, 'leases', id + '.json'), JSON.stringify({ ...intent, role: 'web', id }));
            }
            if (flaw === 'malformed-intent') fs.writeFileSync(intentPath, JSON.stringify({ ...intent, role: 'web' }));
            if (flaw === 'retired-name-taken') {
                fs.mkdirSync(f.target + '.maintenance-retired');
                fs.writeFileSync(path.join(f.target + '.maintenance-retired', `intent-${intent.id}.json`), JSON.stringify(intent));
            }
            const before = contents(f.data);
            const result = run(f, startup === 'openDbServer' ? web : launcher);
            assert.equal(result.status, 3, `${flaw} must stay on hold: ${result.stdout}`);
            assert.deepEqual(contents(f.data), before);
        });
    }
}
