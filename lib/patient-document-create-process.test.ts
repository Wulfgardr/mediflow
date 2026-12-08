import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { availableParallelism, tmpdir } from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { spawn, spawnSync } from 'node:child_process';
import test from 'node:test';
import Database from 'better-sqlite3';

for (const mode of ['before-commit', 'after-commit']) test(`process killed ${mode}: durable receipt, no partial record, no duplicate after restart`, () => {
    const data = mkdtempSync(path.join(tmpdir(), 'mediflow-patient-create-crash-')), scope = randomUUID();
    const run = (args: string[]) => spawnSync(process.execPath, ['--experimental-strip-types', '--import', pathToFileURL(path.resolve('scripts/register-strip-types-loader.mjs')).href, 'lib/patient-document-create-process.fixture.ts', ...args], {
        cwd: process.cwd(), env: { ...process.env, MEDIFLOW_DATA_DIR: data, MEDIFLOW_E2E_DISABLE_LEGACY_COPY: '1' }, encoding: 'utf8', timeout: 30_000, killSignal: 'SIGKILL',
    });
    const killed = run([mode, scope]);
    assert.match(killed.signal ?? killed.stderr, /SIGKILL/u);
    const frame = killed.stdout.split('\n').find(line => line.startsWith('{"commandId"')); assert(frame, killed.stderr);
    const { commandId } = JSON.parse(frame) as { commandId: string };
    const recovered = run(['receipt', scope, commandId]);
    assert.equal(recovered.status, 0, recovered.stderr);
    const resultFrame = recovered.stdout.split('\n').find(line => line.startsWith('{"result"')); assert(resultFrame, recovered.stdout);
    const result = JSON.parse(resultFrame);
    assert.deepEqual(result.result, { outcome: mode === 'before-commit' ? 'unknown' : 'applied' });
    assert.deepEqual(result.before, result.after);
    const db = new Database(path.join(data, 'medical.db'), { readonly: true });
    try {
        for (const table of ['patients', 'attachments', 'patients_to_ambulatories']) {
            assert.equal((db.prepare(`SELECT count(*) n FROM ${table}`).get() as { n: number }).n, mode === 'before-commit' ? 0 : 1);
        }
    } finally { db.close(); }
});

test('native PIN denial killed before terminal durability: new process retires then creates one patient on the same client', () => {
    const data = mkdtempSync(path.join(tmpdir(), 'mediflow-native-denial-crash-')), scope = randomUUID();
    const run = (args: string[]) => spawnSync(process.execPath, ['--experimental-strip-types', '--import', pathToFileURL(path.resolve('scripts/register-strip-types-loader.mjs')).href, 'lib/native-patient-document-crash.fixture.ts', ...args], {
        cwd: process.cwd(), env: { ...process.env, MEDIFLOW_DATA_DIR: data, MEDIFLOW_E2E_DISABLE_LEGACY_COPY: '1' }, encoding: 'utf8', timeout: 30_000, killSignal: 'SIGKILL',
    });
    const killed = run(['crash', scope]);
    assert.equal(killed.signal, 'SIGKILL', killed.stderr);
    const frame = killed.stdout.split('\n').find(line => line.startsWith('{"commandId"')); assert(frame, killed.stderr);
    const { commandId, before } = JSON.parse(frame);
    assert.deepEqual(before, [0, 0, 0]);
    const recovered = run(['receipt', scope, commandId]);
    assert.equal(recovered.status, 0, recovered.stderr);
    const resultFrame = recovered.stdout.split('\n').find(line => line.startsWith('{"receipt"')); assert(resultFrame, recovered.stdout);
    const result = JSON.parse(resultFrame);
    assert.deepEqual(result.receipt, { outcome: 'unknown' });
    assert.deepEqual(result.revoked, { outcome: 'retired' });
    assert.deepEqual(result.again, { outcome: 'retired' });
    assert.equal(result.executeDenied, true);
    assert.deepEqual(result.before, [0, 0, 0]);
    assert.deepEqual(result.afterRetirement, [0, 0, 0]);
    assert.deepEqual(result.after, [1, 1, 1]);
    assert.equal(result.created.outcome, 'applied');
    const db = new Database(path.join(data, 'medical.db'), { readonly: true });
    try {
        assert.equal((db.prepare('SELECT event_type FROM audit_events WHERE event_id=?').get(commandId) as { event_type: string }).event_type, 'patient.create.retired');
        assert.equal((db.prepare('SELECT count(*) n FROM patients').get() as { n: number }).n, 1);
    } finally { db.close(); }
});

for (const phase of ['prepared', 'in-flight']) for (const foreign of ['invented', 'device', 'scope', 'operator', 'archive']) {
    test(`${phase}: ${foreign} in a separate process cannot retire or change any table; legitimate command still applies`, () => {
        const data = mkdtempSync(path.join(tmpdir(), 'mediflow-patient-create-owner-'));
        const run = spawnSync(process.execPath, ['--experimental-strip-types', '--import',
            pathToFileURL(path.resolve('scripts/register-strip-types-loader.mjs')).href,
            'lib/patient-document-create-ownership.fixture.ts', 'owner', randomUUID(), '', foreign, phase], {
            env: { ...process.env, MEDIFLOW_DATA_DIR: data, MEDIFLOW_E2E_DISABLE_LEGACY_COPY: '1' },
            encoding: 'utf8', timeout: 60_000, killSignal: 'SIGKILL',
        });
        assert.equal(run.status, 0, run.stderr);
        const frame = run.stdout.split('\n').find(line => line.startsWith('{"scenario"')); assert(frame, run.stdout);
        const result = JSON.parse(frame);
        assert.equal(result.child.code, 0, result.child.stderr);
        const childFrame = result.child.stdout.split('\n').find((line: string) => line.startsWith('{"before"'));
        assert(childFrame, result.child.stdout);
        const child = JSON.parse(childFrame);
        assert.equal(child.error, undefined);
        assert.deepEqual(child.receipt, { outcome: 'unknown' });
        assert.deepEqual(child.revoked, { outcome: 'unknown' });
        assert.deepEqual(child.after, child.before);
        for (const outcome of [result.executed, result.receipt, result.replay]) assert.deepEqual(outcome, { outcome: 'applied' });
    });
}

function spawnFixture(args: string[], env: NodeJS.ProcessEnv, timeout: number) {
    return new Promise<{ status: number | null; signal: NodeJS.Signals | null; stdout: string; stderr: string }>((resolve, reject) => {
        const child = spawn(process.execPath, args, { env, timeout, stdio: ['ignore', 'pipe', 'pipe'] });
        let stdout = '', stderr = '';
        child.stdout.setEncoding('utf8').on('data', chunk => { stdout += chunk; });
        child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
        child.on('error', reject);
        child.on('close', (status, signal) => resolve({ status, signal, stdout, stderr }));
    });
}

async function eachConcurrently<T>(items: readonly T[], limit: number, verify: (item: T) => Promise<void>) {
    const queue = [...items], failures: unknown[] = [];
    await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
        for (let item = queue.shift(); item !== undefined; item = queue.shift()) {
            try { await verify(item); } catch (error) { failures.push(error); }
        }
    }));
    if (failures.length) throw failures[0];
}

test('document creation tuple survives reopen exactly once at every insert boundary', async () => {
    const steps = ['patient', 'site', 'source', 'attachmentAudit', 'receipt'];
    const modes = ['tuple-commit', ...steps.flatMap(step => ['before', 'after'].map(time => `tuple-${time}-${step}`))];
    await eachConcurrently(modes, Math.max(2, availableParallelism() - 1), async mode => {
        const data = mkdtempSync(path.join(tmpdir(), 'mediflow-document-tuple-'));
        const scope = randomUUID();
        async function run(...args: string[]) {
            const file = (relative: string) => fileURLToPath(new URL(relative, import.meta.url));
            const child = await spawnFixture([file('../scripts/run-strip-types.mjs'), file('./patient-document-create-process.fixture.ts'), ...args],
                { ...process.env, MEDIFLOW_DATA_DIR: data, MEDIFLOW_E2E_DISABLE_LEGACY_COPY: '1' }, 30000);
            assert.equal(child.status, 0, `${mode}: ${child.signal ?? ''} ${child.stderr}${child.stdout}`);
            return child.stdout.split('\n').filter(line => line.startsWith('{')).map(line => JSON.parse(line));
        }
        try {
            const applied = mode === 'tuple-commit';
            const [command, finish] = await run(mode, scope);
            assert.deepEqual(finish, applied ? { outcome: 'applied', hits: 0 } : { outcome: 'interrupted', hits: 1 }, mode);
            const [reopened] = await run('receipt', scope, command.commandId);
            assert.deepEqual(reopened.result, { outcome: applied ? 'applied' : 'unknown' }, mode);
            assert.deepEqual(reopened.replay, applied ? { outcome: 'applied' } : undefined, 'replay must return the committed document receipt');
            assert.deepEqual(reopened.before, reopened.after);
            const db = new Database(path.join(data, 'medical.db'), { readonly: true, fileMustExist: true });
            try {
                for (const table of ['patients', 'patients_to_ambulatories', 'attachments']) {
                    assert.deepEqual(db.prepare(`SELECT count(*) n FROM ${table}`).get(), { n: Number(applied) }, mode);
                }
                const events = db.prepare('SELECT event_type, event_id, subject_ref, redacted_metadata FROM audit_events WHERE request_id=? ORDER BY event_type').all(command.commandId) as
                    Array<{ event_type: string; event_id: string; subject_ref: string; redacted_metadata: string }>;
                assert.deepEqual(events.map(row => row.event_type), applied ? ['attachment.created', 'patient.create.issued', 'patient.created'] : ['patient.create.issued'], mode);
                if (applied) {
                    const terminal = events[2];
                    assert.equal(terminal.event_id, command.commandId);
                    assert.equal(events[0].subject_ref, command.sourceId);
                    const tuple = JSON.parse(terminal.redacted_metadata).patientDocumentCreate;
                    assert.deepEqual([tuple.commandId, tuple.ambulatoryId, tuple.patientId, tuple.sourceId], [command.commandId, scope, terminal.subject_ref, command.sourceId]);
                    const links = db.prepare(`SELECT p.id FROM patients p JOIN patients_to_ambulatories s ON s.patient_id=p.id AND s.ambulatory_id=p.ambulatory_id
                        JOIN attachments a ON a.patient_id=p.id WHERE p.id=? AND s.ambulatory_id=? AND a.id=?`).all(tuple.patientId, scope, command.sourceId);
                    assert.deepEqual(links, [{ id: tuple.patientId }]);
                }
            } finally { db.close(); }
        } finally { rmSync(data, { recursive: true, force: true }); }
    });
});
