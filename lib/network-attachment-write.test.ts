import { auditInsertFaults } from './test-fixtures/audit-insert-faults';
import { installNetworkPatientCookieFixture, syntheticNetworkPatientAuthority } from './network-patient-authority-test-fixture';
import { clearAllSessions } from './security/server-session';
import { bindSyntheticArchiveSessions } from './security/web-auth-lifecycle-owner-test-fixture';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';
import { spawn } from 'node:child_process';
import { and, eq } from 'drizzle-orm';

import { ambulatories, attachments, auditEvents, patients, patientsToAmbulatories } from './schema';

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'mediflow-network-attachment-write-'));
process.env.MEDIFLOW_DATA_DIR = DATA_DIR;

function bootstrapDatabase(): void {
    const sqlite = new Database(path.join(DATA_DIR, 'medical.db'));
    try {
        const migrationsDir = path.join(ROOT_DIR, 'drizzle');
        const migrationFiles = fs
            .readdirSync(migrationsDir)
            .filter((file) => file.endsWith('.sql'))
            .sort((left, right) => left.localeCompare(right));
        for (const fileName of migrationFiles) {
            const sql = fs
                .readFileSync(path.join(migrationsDir, fileName), 'utf8')
                .replace(/^-->\s+statement-breakpoint\s*$/gm, '');
            if (sql.trim().length > 0) sqlite.exec(sql);
        }
    } finally {
        sqlite.close();
    }
}

bootstrapDatabase();

const { dbServer } = await import('./db-server.ts');
bindSyntheticArchiveSessions('synthetic-network-attachment');

const SCOPE_AMBULATORY = 'amb-attachment-write-scope';
const OTHER_AMBULATORY = 'amb-attachment-write-other';
const PATIENT_ID = 'patient-attachment-write-1';
const cookieState = { cookies: new Map([['ambulatory_id', SCOPE_AMBULATORY]]) };
const cleanupCookies = installNetworkPatientCookieFixture(DATA_DIR, cookieState);
const authority = syntheticNetworkPatientAuthority(dbServer, SCOPE_AMBULATORY, {
    clientId: 'client-attachment-write-test', userId: 'user-attachment-write-test',
    capabilities: ['network.replica.write-documents'],
});
const { createNetworkScopedAttachment } = await import('./network-attachment-write.ts');

// Real client-of-origin projection (D3, ADR 0076): the paired client sends
// only patientId (from the path)/name/path/data/type/size, a proper subset
// of the web payload built by components/document-upload.tsx +
// ApiTable ENCRYPTED_FIELDS (lib/db.ts). name/path/data are sealed by the
// client crypto layer before the request leaves the device.
const SEALED_NAME = 'ENC:aXY=:bmFtZQ==';
const SEALED_PATH = 'ENC:aXY=:cGF0aA==';
const SEALED_DATA = 'ENC:aXY=:ZGF0YQ==';

function validCreateBody(overrides: Record<string, unknown> = {}): Record<string, unknown> {
    return {
        name: SEALED_NAME,
        path: SEALED_PATH,
        data: SEALED_DATA,
        type: 'application/pdf',
        size: 2048,
        ...overrides,
    };
}

function makeContext(scopeAmbulatoryId = SCOPE_AMBULATORY) {
    cookieState.cookies.set('ambulatory_id', scopeAmbulatoryId);
    return { ...authority, patientId: PATIENT_ID, scopeAmbulatoryId };
}

function resetDatabase(): void {
    dbServer.delete(attachments).run();
    dbServer.delete(patientsToAmbulatories).run();
    dbServer.delete(patients).run();
    dbServer.delete(ambulatories).run();
    dbServer.insert(ambulatories).values([
        { id: SCOPE_AMBULATORY, name: 'Ambulatorio Documenti', type: 'live' },
        { id: OTHER_AMBULATORY, name: 'Altro Ambulatorio', type: 'live' },
    ]).run();
    dbServer.insert(patients).values([{
        id: PATIENT_ID,
        firstName: 'Ada',
        lastName: 'Sealed',
        taxCode: 'ADASEALED02',
        version: 1,
    }]).run();
    dbServer.insert(patientsToAmbulatories).values([{ patientId: PATIENT_ID, ambulatoryId: SCOPE_AMBULATORY }]).run();
}

test('network attachment create accepts the real paired projection and applies server defaults', async () => {
    resetDatabase();

    const auditCount = dbServer.select().from(auditEvents).all().length;
    const result = await createNetworkScopedAttachment(makeContext(), validCreateBody());
    assert.equal(result.status, 201);
    if (result.status !== 201) return;
    assert.match(result.value.id, /^[0-9a-f-]{36}$/);

    const row = dbServer.select().from(attachments).where(eq(attachments.id, result.value.id)).get();
    assert.ok(row);
    assert.equal(row?.patientId, PATIENT_ID);
    assert.equal(row?.name, SEALED_NAME);
    assert.equal(row?.data, SEALED_DATA);
    assert.equal(row?.type, 'application/pdf');
    assert.equal(row?.size, 2048);
    // path is persisted verbatim (sealed by the client, opaque to the host):
    // no server-side de-sealing via buildAttachmentPath.
    assert.equal(row?.path, SEALED_PATH);
    assert.equal(row?.summarySnapshot, null);
    assert.equal(row?.parseEvidenceArtifactSnapshot, null);
    assert.equal(row?.ocrQueueState, 'pending');
    assert.equal(row?.ocrQueueReason, 'paired_upload');
    assert.ok(row?.ocrQueueUpdatedAt);
    assert.ok(row?.createdAt);
    assert.match(row?.documentSourceRef ?? '', /^[0-9a-f]{64}$/u);
    assert.equal(row?.documentRevision, 1);
    assert.equal(row?.documentFreshnessEpoch, 1);

    const audit = dbServer.select().from(auditEvents)
        .where(and(eq(auditEvents.eventType, 'attachment.created'), eq(auditEvents.subjectRef, result.value.id)))
        .get();
    assert.ok(audit);
    assert.equal(dbServer.select().from(auditEvents).all().length, auditCount + 1);
    assert.equal(audit.actorRef, 'user-attachment-write-test');
    assert.equal(audit.actorType, 'user');
    assert.equal(audit.sourceSurface, 'native');
    assert.equal(audit.subjectType, 'attachment');
    assert.equal(audit.outcome, 'success');
    assert.deepEqual(JSON.parse(audit.redactedMetadata ?? '{}').changedFields, ['name', 'path', 'data', 'type', 'size']);
    assert.ok(!audit.redactedMetadata?.includes('ENC:'));
    const metadata = JSON.parse(audit?.redactedMetadata ?? '{}') as { flags?: string[] };
    assert.deepEqual(metadata.flags, [
        'auth:paired-client',
        'paired-client:client-attachment-write-test',
        'scope:ambulatory',
    ]);
});

test('network attachment create rejects every field outside the allowlist', async () => {
    resetDatabase();

    // Allowlist enforcement (not a denylist): server-controlled fields,
    // document-derived Classe C fields, and any unknown key alike must be
    // rejected by presence, matching OpenAPI additionalProperties: false.
    const rejectedFieldValues: Record<string, unknown> = {
        patientId: PATIENT_ID,
        id: 'client-supplied-id',
        summarySnapshot: 'ENC:aXY=:c3VtbWFyeQ==',
        parseEvidenceArtifactSnapshot: 'ENC:aXY=:ZXZpZGVuY2U=',
        ocrQueueState: 'pending',
        ocrQueueReason: 'text_layer_absent',
        ocrReplayArtifactSnapshot: 'ENC:aXY=:cmVwbGF5',
        ocrQueueUpdatedAt: new Date().toISOString(),
        createdAt: new Date().toISOString(),
        documentSourceRef: 'a'.repeat(64),
        documentRevision: 1,
        documentFreshnessEpoch: 1,
        updatedAt: new Date().toISOString(),
        unexpectedFutureField: 'anything',
    };

    for (const [field, value] of Object.entries(rejectedFieldValues)) {
        const result = await createNetworkScopedAttachment(makeContext(), validCreateBody({ [field]: value }));
        assert.equal(result.status, 400, `expected 400 for rejected field ${field}`);
        assert.deepEqual(result.value, {
            error: `Network document write boundary rejects unexpected field ${field}`,
        });
    }

    const count = dbServer.select().from(attachments).all().length;
    assert.equal(count, 0);
});

test('network attachment create requires name, path, and data sealed with ENC:', async () => {
    resetDatabase();

    for (const field of ['name', 'path', 'data'] as const) {
        const plaintext = await createNetworkScopedAttachment(makeContext(), validCreateBody({ [field]: 'plain value' }));
        assert.equal(plaintext.status, 400);
        assert.deepEqual(plaintext.value, {
            error: `Network document write boundary requires sealed ${field}`,
        });

        const missingBody = validCreateBody();
        delete missingBody[field];
        const missing = await createNetworkScopedAttachment(makeContext(), missingBody);
        assert.equal(missing.status, 400);
        assert.deepEqual(missing.value, {
            error: `Network document write boundary requires sealed ${field}`,
        });
    }
});

test('network attachment create requires a non-empty type and a non-negative safe integer size', async () => {
    resetDatabase();

    const missingType = await createNetworkScopedAttachment(makeContext(), validCreateBody({ type: '' }));
    assert.equal(missingType.status, 400);
    assert.deepEqual(missingType.value, {
        error: 'Network document write boundary requires a non-empty type',
    });

    for (const size of [-1, 1.5, Number.MAX_SAFE_INTEGER + 1, Number.POSITIVE_INFINITY]) {
        const invalidSize = await createNetworkScopedAttachment(makeContext(), validCreateBody({ size }));
        assert.equal(invalidSize.status, 400, `expected 400 for invalid size ${size}`);
        assert.deepEqual(invalidSize.value, {
            error: 'Network document write boundary requires a non-negative integer size',
        });
    }
});

test('network attachment create enforces the shared wire size limit', async () => {
    resetDatabase();
    process.env.MEDIFLOW_ATTACHMENT_MAX_BYTES = '32';
    try {
        const oversizedData = `ENC:${'a'.repeat(40)}=:${'b'.repeat(40)}=`;
        const result = await createNetworkScopedAttachment(makeContext(), validCreateBody({ data: oversizedData }));
        assert.equal(result.status, 413);
        assert.deepEqual(result.value, { error: 'Attachment payload too large' });
    } finally {
        delete process.env.MEDIFLOW_ATTACHMENT_MAX_BYTES;
    }

    const count = dbServer.select().from(attachments).all().length;
    assert.equal(count, 0);
});

test('network attachment create returns 404 when the patient is outside scope or soft-deleted', async () => {
    resetDatabase();

    const outOfScopeContext = makeContext(OTHER_AMBULATORY);
    const outOfScope = await createNetworkScopedAttachment(outOfScopeContext, validCreateBody());
    assert.equal(outOfScope.status, 404);
    assert.deepEqual(outOfScope.value, { error: 'Not found' });

    dbServer.update(patients).set({ deletedAt: new Date() }).where(eq(patients.id, PATIENT_ID)).run();
    const softDeleted = await createNetworkScopedAttachment(makeContext(), validCreateBody());
    assert.equal(softDeleted.status, 404);
    assert.deepEqual(softDeleted.value, { error: 'Not found' });

    const count = dbServer.select().from(attachments).all().length;
    assert.equal(count, 0);
});

test('concurrent network creates persist distinct host currentness tuples', async () => {
    resetDatabase();
    const results = await Promise.all(Array.from({ length: 8 }, () =>
        createNetworkScopedAttachment(makeContext(), validCreateBody()),
    ));
    assert.ok(results.every((result) => result.status === 201));
    const rows = dbServer.select({
        sourceRef: attachments.documentSourceRef,
        revision: attachments.documentRevision,
        freshnessEpoch: attachments.documentFreshnessEpoch,
    }).from(attachments).all();
    assert.equal(rows.length, 8);
    assert.equal(new Set(rows.map((row) => row.sourceRef)).size, 8);
    assert.ok(rows.every((row) => row.revision === 1 && row.freshnessEpoch === 1));
});


function atomicSnapshot() {
    return {
        attachments: dbServer.select().from(attachments).all(),
        audit: dbServer.select().from(auditEvents).all(),
    };
}

test('paired attachment audit FAIL and IGNORE roll back data, currentness and events', async () => {
    for (const [timing, fault] of auditInsertFaults) {
        resetDatabase();
        const before = atomicSnapshot();
        const sql = new Database(path.join(DATA_DIR, 'medical.db'));
        try {
            sql.exec(`CREATE TRIGGER synthetic_paired_audit_fault ${timing} INSERT ON audit_events
                BEGIN SELECT RAISE(${fault}${fault === 'FAIL' ? ", 'synthetic audit fault'" : ''}); END`);
            let rejected = false;
            try { await createNetworkScopedAttachment(makeContext(), validCreateBody()); }
            catch { rejected = true; }
            assert.deepEqual(atomicSnapshot(), before, 'failed audit must roll back attachment and currentness');
            assert.equal(rejected, true, 'audit failure must propagate to the adapter');
        } finally {
            sql.exec('DROP TRIGGER IF EXISTS synthetic_paired_audit_fault');
            sql.close();
        }
    }
});

test('ignored paired attachment insert fails without an orphan creation event', async () => {
    resetDatabase();
    const before = atomicSnapshot();
    const sql = new Database(path.join(DATA_DIR, 'medical.db'));
    try {
        sql.exec(`CREATE TRIGGER synthetic_paired_insert_ignore BEFORE INSERT ON attachments
            BEGIN SELECT RAISE(IGNORE); END`);
        await assert.rejects(createNetworkScopedAttachment(makeContext(), validCreateBody()));
        assert.deepEqual(atomicSnapshot(), before);
    } finally {
        sql.exec('DROP TRIGGER IF EXISTS synthetic_paired_insert_ignore');
        sql.close();
    }
});

test.after(() => { clearAllSessions(); cleanupCookies(); dbServer.$client.close(); fs.rmSync(DATA_DIR, { recursive: true, force: true }); });


test('reviewed creates across web and paired writers reject a stale collection atomically', async () => {
    resetDatabase();
    const { createWebAttachment } = await import('./attachment-web-create.ts');
    const context = makeContext();
    const results = await Promise.all([
        createWebAttachment(new Request('http://localhost/api/attachments', { method: 'POST',
            body: JSON.stringify({ ...validCreateBody(), patientId: PATIENT_ID, expectedCollection: [] }) }), context.session),
        createNetworkScopedAttachment(context, validCreateBody({ expectedCollection: [] })),
    ]);
    assert.deepEqual(results.map(result => result.status).sort(), [201, 409]);
    assert.equal(dbServer.select().from(attachments).all().length, 1);
    const row = dbServer.select().from(attachments).get()!;
    assert.equal(row.path, SEALED_PATH);
    const events = dbServer.select().from(auditEvents).where(eq(auditEvents.subjectRef, row.id)).all();
    assert.equal(events.length, 1);
    const before = atomicSnapshot();
    const stale = await createNetworkScopedAttachment(context, validCreateBody({ expectedCollection: [] }));
    assert.equal(stale.status, 409);
    assert.deepEqual(atomicSnapshot(), before);
});

test('reviewed paired create checks currentness, scope and exact membership before writing', async () => {
    resetDatabase();
    const first = await createNetworkScopedAttachment(makeContext(), validCreateBody());
    assert.equal(first.status, 201);
    const row = dbServer.select().from(attachments).get()!;
    const expectedCollection = [{ id: row.id, currentness: { sourceRef: row.documentSourceRef,
        revision: row.documentRevision, freshnessEpoch: row.documentFreshnessEpoch } }];
    dbServer.update(attachments).set({ documentRevision: 2 }).where(eq(attachments.id, row.id)).run();
    const before = atomicSnapshot();
    assert.equal((await createNetworkScopedAttachment(makeContext(), validCreateBody({ expectedCollection }))).status, 409);
    assert.equal((await createNetworkScopedAttachment(makeContext(OTHER_AMBULATORY),
        validCreateBody({ expectedCollection }))).status, 404);
    assert.deepEqual(atomicSnapshot(), before);
    for (const malformed of [null, {}, [expectedCollection[0], expectedCollection[0]],
        [{ id: row.id, currentness: null }], [{ ...expectedCollection[0], data: 'untrusted' }]]) {
        assert.equal((await createNetworkScopedAttachment(makeContext(), validCreateBody({ expectedCollection: malformed }))).status, 400);
        assert.deepEqual(atomicSnapshot(), before);
    }
    dbServer.delete(attachments).where(eq(attachments.id, row.id)).run();
    assert.equal((await createNetworkScopedAttachment(makeContext(), validCreateBody({ expectedCollection }))).status, 409);
    assert.equal((await createNetworkScopedAttachment(makeContext(), validCreateBody({ expectedCollection: [] }))).status, 201);
});


test('separate host processes racing the same reviewed collection commit one attachment and one audit', { timeout: 30000 }, async t => {
    resetDatabase();
    const before = dbServer.select().from(auditEvents).all().length;
    const script = `
        import { once } from 'node:events';
        const { installNetworkPatientCookieFixture, syntheticNetworkPatientAuthority } = await import('./lib/network-patient-authority-test-fixture.ts');
        installNetworkPatientCookieFixture(process.env.MEDIFLOW_DATA_DIR, { cookies: new Map([['ambulatory_id', ${JSON.stringify(SCOPE_AMBULATORY)}]]) });
        const { dbServer, openDbServer } = await import('./lib/db-server.ts'); openDbServer();
        const context = { ...syntheticNetworkPatientAuthority(dbServer, ${JSON.stringify(SCOPE_AMBULATORY)}, {
            clientId: 'client-attachment-write-test', userId: 'user-attachment-write-test',
            capabilities: ['network.replica.write-documents'],
        }), patientId: ${JSON.stringify(PATIENT_ID)} };
        const { createNetworkScopedAttachment } = await import('./lib/network-attachment-write.ts');
        const go = once(process.stdin, 'data');
        console.log('READY');
        await go;
        const result = await createNetworkScopedAttachment(context, ${JSON.stringify(validCreateBody({ expectedCollection: [] }))});
        console.log('RESULT:' + result.status);
        process.stdin.destroy();
    `;
    const workers = [0, 1].map(() => {
        const child = spawn(process.execPath, ['scripts/run-strip-types.mjs', '--input-type=module', '--eval', script],
            { cwd: ROOT_DIR, env: { ...process.env, MEDIFLOW_DATA_DIR: DATA_DIR }, stdio: ['pipe', 'pipe', 'pipe'] });
        t.after(() => { if (child.exitCode === null) child.kill(); });
        let output = '', errors = '';
        child.stderr.on('data', data => { errors += data; });
        const ready = new Promise<void>((resolve, reject) => {
            child.stdout.on('data', data => { output += data; if (output.includes('READY')) resolve(); });
            child.on('error', reject);
            child.on('exit', code => { if (!output.includes('READY')) reject(new Error(`worker exited ${code}: ${errors}`)); });
        });
        const done = new Promise<number>((resolve, reject) => {
            child.on('error', reject);
            child.on('exit', code => {
                const match = /RESULT:(201|409)/u.exec(output);
                if (code !== 0 || !match) reject(new Error(`worker exited ${code}: ${errors} ${output}`));
                else resolve(Number(match[1]));
            });
        });
        return { child, ready, done };
    });
    await Promise.all(workers.map(worker => worker.ready));
    for (const worker of workers) worker.child.stdin.end('go');
    assert.deepEqual((await Promise.all(workers.map(worker => worker.done))).sort(), [201, 409]);
    assert.equal(dbServer.select().from(attachments).all().length, 1);
    assert.equal(dbServer.select().from(auditEvents).all().length, before + 1);
});

test('the collection precondition admits every id the writers admit', async () => {
    const { attachmentCollectionSchema } = await import('./api-schemas/attachments');
    const row = { id: 'x'.repeat(257), currentness: { sourceRef: 'a'.repeat(64), revision: 1, freshnessEpoch: 1 } };
    assert.equal(attachmentCollectionSchema.safeParse([row]).success, true);
    assert.equal(attachmentCollectionSchema.safeParse([{ ...row, id: '' }]).success, false);
});

test('stale paired collection preserves both patient graphs after a competing change', async () => {
    for (const change of ['insert', 'remove membership']) {
        resetDatabase();
        const otherId = 'synthetic-other-attachment-patient';
        dbServer.insert(patients).values({ id: otherId, firstName: 'Nome', lastName: 'Sintetico', taxCode: 'SYN-OTHER' }).run();
        dbServer.insert(patientsToAmbulatories).values({ patientId: otherId, ambulatoryId: SCOPE_AMBULATORY }).run();
        const context = makeContext();
        const reviewed = validCreateBody({ expectedCollection: [] });
        assert.equal((await createNetworkScopedAttachment({ ...context, patientId: otherId }, reviewed)).status, 201);
        assert.equal((await createNetworkScopedAttachment(context, reviewed)).status, 201);
        if (change === 'remove membership') dbServer.delete(patientsToAmbulatories).where(eq(patientsToAmbulatories.patientId, PATIENT_ID)).run();
        const snapshot = () => ({ ...atomicSnapshot(), patients: dbServer.select().from(patients).all(),
            links: dbServer.select().from(patientsToAmbulatories).all() });
        const before = snapshot();
        assert.equal((await createNetworkScopedAttachment(context, reviewed)).status, change === 'insert' ? 409 : 404);
        assert.deepEqual(snapshot(), before);
    }
});
