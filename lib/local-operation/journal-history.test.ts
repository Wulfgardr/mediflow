import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import path from 'node:path';
import { existsSync } from 'node:fs';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { test, type TestContext } from 'node:test';
import Database from 'better-sqlite3';
import { replaceSqliteDatabase } from '../sqlite-repair.ts';
import { planDigest, type LocalOperationRecord } from './contract.ts';
import { createLocalOperationJournalCipher } from './journal-cipher.ts';
import { createLocalOperationService } from './service.ts';
import { createSqliteLocalOperationJournal, LOCAL_OPERATION_JOURNAL_KEY } from './sqlite-journal.ts';
import { syntheticFixture } from './synthetic.fixture.ts';

async function fixture(t: TestContext) {
    const f = await syntheticFixture();
    t.after(() => f.close());
    const key = randomBytes(32);
    const cipher = createLocalOperationJournalCipher(() => key);
    const ports = { ...cipher, actor: () => ({ operatorId: f.context.operatorId, sourceSurface: 'native' as const }) };
    const connect = (db = f.db, open = cipher.open) => createSqliteLocalOperationJournal(db, { ...ports, open });
    const journal = connect();
    const service = createLocalOperationService({ ...f.ports, journal });
    t.after(() => service.close());
    function record(operationId: string): LocalOperationRecord {
        const { patientId, practiceId, installationId, archiveGeneration, territory, procedureId } = f.plan;
        return { operationId, patientId, practiceId, installationId, archiveGeneration, territory, procedureId,
            planDigest: planDigest(f.plan), revision: 1, updatedAt: f.now(), attempt: 0, effectPossible: false,
            state: 'prepared', receipt: null, reason: null, resumeState: null, suspensionNote: null };
    }
    function legacy(records: LocalOperationRecord[]) {
        const ciphertext = cipher.seal(JSON.stringify({ schema: 'mediflow.local-operation.journal.v1', records }));
        f.db.prepare('INSERT INTO settings (key,value) VALUES (?,?)').run(LOCAL_OPERATION_JOURNAL_KEY, ciphertext);
        return ciphertext;
    }
    function envelope() {
        return f.db.prepare('SELECT value FROM settings WHERE key=?').pluck().get(LOCAL_OPERATION_JOURNAL_KEY) as string;
    }
    return { f, journal, service, cipher, key, connect, record, legacy, envelope };
}

test('CU-1 conserva ricevute e identità esatte dopo mille conferme, migrazione e riavvio', async t => {
    const x = await fixture(t);
    const ids = ['a'.repeat(255) + 'x', 'a'.repeat(255) + 'y', 'x\u0000y', '\ud800', '\ufffd',
        ...Array.from({ length: 995 }, (_, index) => 'past-' + index)];
    const history = ids.map(operationId => ({ ...x.record(operationId), state: 'confirmed' as const, effectPossible: true, attempt: 1,
        receipt: { operationId, patientId: x.f.plan.patientId, practiceId: x.f.plan.practiceId, planDigest: planDigest(x.f.plan),
            receiptId: 'original-' + operationId.slice(-8), serviceState: 'confirmed', destination: x.f.plan.destinations[2]!,
            parts: x.f.plan.parts.map(id => ({ id, state: 'confirmed' as const })), evidence: 'synthetic-evidence' } }));
    x.legacy(history);
    const cap = x.service.create(x.f.plan.operationId);
    await x.service.prepare(cap);
    await x.service.approve(cap);
    const latest = await x.service.execute(cap);
    assert.equal(latest.state, 'confirmed');
    const active = x.cipher.open(x.envelope());
    assert.ok(active.length < 4096);
    assert.ok(!active.includes('synthetic-evidence'));
    assert.equal(x.f.actCount, 1);
    x.f.reopen();
    let reads = 0;
    const journal = x.connect(x.f.db, value => { reads++; return x.cipher.open(value); });
    for (const confirmed of [...history, latest]) {
        reads = 0;
        assert.deepEqual(journal.read(confirmed.operationId), confirmed);
        assert.ok(reads <= 8, 'a receipt lookup only opens its directory pages and collision chain');
        assert.throws(() => journal.create(x.record(confirmed.operationId), () => {}), /conflict/);
    }
    const restarted = createLocalOperationService({ ...x.f.ports, journal });
    t.after(() => restarted.close());
    assert.throws(() => restarted.create(latest.operationId), /conflict/);
    assert.equal(x.f.traffic.filter(r => r.path === '/act').length, 1);
});

test('CU-1 il writer considera la conferma terminale anche con la revisione esatta', async t => {
    const x = await fixture(t);
    const cap = x.service.create(x.f.plan.operationId);
    await x.service.prepare(cap);
    await x.service.approve(cap);
    const done = await x.service.execute(cap);
    assert.throws(() => x.journal.save({ ...done, state: 'prepared', revision: done.revision + 1 },
        done.revision, () => {}, 'core'), /conflict/);
    assert.deepEqual(x.journal.read(done.operationId), done);
});

test('CU-1 rifiuta una sostituzione fisica con copia precedente al primo atto', async t => {
    const x = await fixture(t);
    const { f } = x;
    const destPath = path.join(f.directory, 'live.db');
    const sourcePath = path.join(f.directory, 'before.db');
    await f.db.backup(sourcePath);
    const cap = x.service.create(f.plan.operationId);
    await x.service.prepare(cap);
    await x.service.approve(cap);
    const done = await x.service.execute(cap);
    await f.db.backup(destPath);
    const connection = new Database(destPath);
    await assert.rejects(replaceSqliteDatabase({ sourcePath, destPath, connection, reopenConnection: () => {} }), /local_operation_history_mismatch/);
    assert.equal(existsSync(destPath + '.swap-recovery'), false);
    const live = new Database(destPath);
    try {
        assert.deepEqual(x.connect(live).read(done.operationId), done);
        assert.throws(() => x.connect(live).create(x.record(done.operationId), () => {}), /conflict/);
    } finally { live.close(); }
});

test('CU-1 conserva tutti gli irrisolti e riserva il tetto ai soli record attivi', async t => {
    const x = await fixture(t);
    const active = Array.from({ length: 1000 }, (_, i) => ({ ...x.record('open-' + i), practiceId: 'practice-' + i }));
    const old = x.legacy(active);
    assert.throws(() => x.journal.create(x.record('next'), () => {}), /storage_unavailable/);
    assert.equal(x.envelope(), old);
    const first = active[0]!;
    x.journal.save({ ...first, state: 'confirmed', revision: 2 }, 1, () => {}, 'core');
    x.journal.create(x.record('next'), () => {});
    assert.deepEqual(x.journal.read(active[999]!.operationId), active[999]);
    assert.deepEqual(x.journal.read('next'), x.record('next'));
    const v2 = JSON.parse(x.cipher.open(x.envelope()));
    assert.equal(v2.records.length, 1000);
    assert.notEqual(v2.schema, 'mediflow.local-operation.journal.v1');
    assert.equal(x.f.db.prepare('SELECT value FROM local_operation_history WHERE id=?').pluck().get(v2.original), old);
});

test('CU-1 nega la scrittura se manca una pagina autenticata della storia', async t => {
    const x = await fixture(t);
    const active = x.record('first');
    x.journal.create(active, () => {});
    const confirmed = x.journal.save({ ...active, revision: 2, state: 'confirmed' }, 1, () => {}, 'core');
    const before = x.envelope();
    const meta = JSON.parse(x.cipher.open(before));
    x.f.db.prepare('DELETE FROM local_operation_history WHERE id=?').run(meta.completed);
    assert.throws(() => x.journal.read(confirmed.operationId), /corrupt/);
    assert.throws(() => x.journal.create(x.record('second'), () => {}), /corrupt/);
    assert.equal(x.envelope(), before);
});

const contender = `
import Database from 'better-sqlite3';
import { createLocalOperationJournalCipher } from './lib/local-operation/journal-cipher.ts';
import { createSqliteLocalOperationJournal } from './lib/local-operation/sqlite-journal.ts';
const [file, key, raw, phase] = process.argv.slice(1);
const record = JSON.parse(raw);
const db = new Database(file);
db.pragma('synchronous=FULL');
const cipher = createLocalOperationJournalCipher(() => Buffer.from(key, 'hex'));
const journal = createSqliteLocalOperationJournal(db, { ...cipher, actor: () => ({ operatorId: 'synthetic', sourceSurface: 'native' }) });
if (phase === 'before-commit') {
    db.function('crash_before_commit', () => process.kill(process.pid, 'SIGKILL'));
    db.exec("CREATE TEMP TRIGGER crash_audit AFTER INSERT ON audit_events WHEN NEW.event_type='local_operation.changed' BEGIN SELECT crash_before_commit(); END");
}
process.stdout.write('ready\\n');
try {
    if (phase === 'contend') journal.create(record, () => {});
    else journal.save({ ...record, state: 'confirmed', revision: 2 }, 1, () => {}, 'core');
    if (phase === 'after-commit') process.kill(process.pid, 'SIGKILL');
} catch (error) {
    if (phase !== 'contend' || error.code !== 'conflict') throw error;
    process.exitCode = 3;
}
db.close();
`;

function startWriter(x: Awaited<ReturnType<typeof fixture>>, record: LocalOperationRecord, phase: string) {
    const child = spawn(process.execPath, ['--import', './scripts/register-strip-types-loader.mjs', '--input-type=module', '--eval',
        contender, x.f.db.name, x.key.toString('hex'), JSON.stringify(record), phase], { stdio: ['ignore', 'pipe', 'pipe'] });
    let stderr = '';
    child.stderr.on('data', chunk => { stderr += chunk; });
    const announced = once(child.stdout, 'data');
    const closed = once(child, 'close').then(([code, signal]) => {
        assert.ok(signal === 'SIGKILL' || [0, 3].includes(code) || (process.platform === 'win32' && code === 1), stderr);
        return signal ?? code;
    });
    const ready = Promise.race([announced, closed.then(() => { throw new Error('writer exited before ready: ' + stderr); })]);
    return { ready, closed };
}

for (const phase of ['before-commit', 'after-commit']) {
    test('CU-1 recupera migrazione, compattazione e audit dopo arresto ' + phase, async t => {
        const x = await fixture(t);
        const pending = { ...x.record('pending'), state: 'confirmed_pending_recording' as const, effectPossible: true };
        const legacy = x.legacy([pending]);
        const writer = startWriter(x, pending, phase);
        await writer.ready;
        const exit = await writer.closed;
        assert.ok(exit === 'SIGKILL' || (process.platform === 'win32' && exit === 1));
        x.f.reopen();
        const journal = x.connect();
        if (phase === 'before-commit') {
            assert.equal(x.envelope(), legacy);
            assert.deepEqual(journal.read(pending.operationId), pending);
            assert.equal(x.f.db.prepare("SELECT count(*) FROM audit_events").pluck().get(), 0);
            journal.save({ ...pending, state: 'confirmed', revision: 2 }, 1, () => {}, 'core');
        }
        assert.equal(journal.read(pending.operationId)?.state, 'confirmed');
        assert.throws(() => journal.create(x.record('pending'), () => {}), /conflict/);
        assert.equal(x.f.db.prepare("SELECT count(*) FROM audit_events WHERE event_type='settings.updated' AND subject_type='settings' AND subject_ref='localOperationJournal.v1'").pluck().get(), 1);
        assert.equal(x.f.db.prepare("SELECT count(*) FROM audit_events WHERE event_type='local_operation.changed'").pluck().get(), 1);
    });
}

test('CU-1 due writer competono sulla migrazione e creano un solo record con audit', async t => {
    const x = await fixture(t);
    x.legacy([{ ...x.record('old'), state: 'confirmed' }]);
    x.f.db.exec('BEGIN IMMEDIATE');
    const writers = [0, 1].map(() => startWriter(x, x.record('new'), 'contend'));
    try { await Promise.all(writers.map(w => w.ready)); }
    finally { x.f.db.exec('COMMIT'); }
    assert.deepEqual((await Promise.all(writers.map(w => w.closed))).sort(), [0, 3]);
    assert.equal(x.journal.read('old')?.state, 'confirmed');
    assert.deepEqual(x.journal.read('new'), x.record('new'));
    assert.equal(x.f.db.prepare("SELECT count(*) FROM audit_events WHERE event_type='settings.updated' AND subject_type='settings' AND subject_ref='localOperationJournal.v1'").pluck().get(), 1);
    assert.equal(x.f.db.prepare("SELECT count(*) FROM audit_events WHERE event_type='local_operation.changed'").pluck().get(), 1);
});

test('CU-1 una copia fisica con storia identica conserva la ricevuta e il blocco del duplicato', async t => {
    const x = await fixture(t);
    const cap = x.service.create(x.f.plan.operationId);
    await x.service.prepare(cap);
    await x.service.approve(cap);
    const done = await x.service.execute(cap);
    const destPath = path.join(x.f.directory, 'live.db');
    const sourcePath = path.join(x.f.directory, 'copy.db');
    await x.f.db.backup(destPath);
    await x.f.db.backup(sourcePath);
    await replaceSqliteDatabase({ sourcePath, destPath, connection: new Database(destPath), reopenConnection: () => {} });
    const restored = new Database(destPath);
    try {
        const journal = x.connect(restored);
        assert.deepEqual(journal.read(done.operationId), done);
        assert.throws(() => journal.create(x.record(done.operationId), () => {}), /conflict/);
    } finally { restored.close(); }
});

test('CU-1 il ripristino logico su un archivio esistente conserva gli atti successivi alla copia', async t => {
    const x = await fixture(t);
    const record = x.record('after-copy');
    const env = { ...process.env, MEDIFLOW_DATA_DIR: x.f.directory, MEDIFLOW_E2E_DISABLE_LEGACY_COPY: '1' };
    const prepare = spawnSync(process.execPath, ['scripts/prepare-e2e-db.mjs'], { env, encoding: 'utf8' });
    assert.equal(prepare.status, 0, prepare.stderr);
    const run = spawnSync(process.execPath, ['--import', './scripts/register-strip-types-loader.mjs', '--input-type=module', '--eval', `
        import assert from 'node:assert/strict';
        import { openDbServer } from './lib/db-server.ts';
        import { createEmptyDataset, serializeBackupArtifact, parseBackupArtifact } from './lib/backup-artifact.ts';
        import { restoreBackupArtifact } from './lib/backup-restore-executor.ts';
        import { createLocalOperationJournalCipher } from './lib/local-operation/journal-cipher.ts';
        import { createSqliteLocalOperationJournal } from './lib/local-operation/sqlite-journal.ts';
        const db = openDbServer();
        const artifact = await parseBackupArtifact(JSON.parse(await serializeBackupArtifact(createEmptyDataset())));
        const journal = createSqliteLocalOperationJournal(db, { ...createLocalOperationJournalCipher(() => Buffer.from(process.argv[1], 'hex')),
            actor: () => ({ operatorId: 'synthetic', sourceSurface: 'native' }) });
        const record = JSON.parse(process.argv[2]);
        journal.save(record, 0, () => {}, 'core');
        const done = journal.save({ ...record, revision: 2, state: 'confirmed' }, 1, () => {}, 'core');
        restoreBackupArtifact(artifact, () => false);
        assert.deepEqual(journal.read(record.operationId), done);
        assert.throws(() => journal.save(record, 0, () => {}, 'core'), /conflict/);
    `, x.key.toString('hex'), JSON.stringify(record)], { env, encoding: 'utf8' });
    assert.equal(run.status, 0, run.stderr);
});
