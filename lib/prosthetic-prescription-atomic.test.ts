import { auditInsertFaults } from './test-fixtures/audit-insert-faults';
import { storedReadProofs } from './test-fixtures/read-proofs';
import { installNetworkPatientCookieFixture, syntheticNetworkPatientAuthority } from './network-patient-authority-test-fixture';
import { clearAllSessions } from './security/server-session';
import { bindSyntheticArchiveSessions } from './security/web-auth-lifecycle-owner-test-fixture';
/* real SQLite regression oracle for the five ordinary prosthetic writes. */
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { spawn } from 'node:child_process';
import Database from 'better-sqlite3';
import { eq } from 'drizzle-orm';
import type { ServerSession } from './security/server-session.ts';

const root = process.env.MEDIFLOW_DATA_DIR!;
const dir = mkdtempSync(join(root, 'prosthetic-atomic-'));
process.env.MEDIFLOW_DATA_DIR = dir;
const { dbServer, openDbServer } = await import('./db-server.ts');
openDbServer();
const { commitTerritorialPackTransition } = await import('./territorial-pack-store.ts');
commitTerritorialPackTransition(openDbServer(), { schemaVersion: 'mediflow.territorial-packs.v1', expectedRevision: 0, preset: 'core+it+lom', confirmed: true }, { actorType: 'system', actorRef: 'synthetic-supervisor', sourceSurface: 'job' }, () => {});
bindSyntheticArchiveSessions('synthetic-session', 'synthetic-native', 'synthetic-local-api');
const { patients, ambulatories, patientsToAmbulatories, prostheticPrescriptions } = await import('./schema.ts');
const cookieState = { cookies: new Map<string, string>() };
const cleanupCookies = installNetworkPatientCookieFixture(dir, cookieState);
const writer = await import('./prosthetic-prescription-write.ts');
const sql = new Database(join(dir, 'medical.db'));
const baseline = process.env.MEDIFLOW_PROSTHETIC_BASELINE === '1';
const observations: unknown[] = [];
let n = 0;
const next = (name: string) => `synthetic-prosthetic-${++n}-${name}`;
const session: ServerSession = { id: 'synthetic-session', userId: 'synthetic-user', username: next('username'), role: 'admin', authChannel: 'web', createdAt: Date.now(), expiresAt: Date.now() + 60_000 };
const ambulatoryId = next('ambulatory');
const authority = syntheticNetworkPatientAuthority(dbServer, ambulatoryId, {
    userId: session.userId, clientId: 'synthetic-paired', requestId: 'synthetic-request',
    capabilities: ['network.replica.write-prosthetic-prescriptions'],
});
const pairedSession = authority.session;
const pairedClient = authority.pairedClient;
const requestHeaders = { ...Object.fromEntries(authority.request.headers), 'x-audit-source-surface': 'job' };
const request = new Request('http://localhost/test', { headers: requestHeaders });
Object.defineProperty(request, 'headers', { get: () => new Headers({ ...requestHeaders, 'x-mediflow-read-proofs': storedReadProofs(dbServer.$client, 'prosthetic_prescriptions') }) });
cookieState.cookies.set('ambulatory_id', ambulatoryId);
dbServer.insert(ambulatories).values({ id: ambulatoryId, name: 'Synthetic ambulatory', type: 'live' }).run();
test.after(() => { if (process.env.MEDIFLOW_PROSTHETIC_REPORT) writeFileSync(process.env.MEDIFLOW_PROSTHETIC_REPORT, JSON.stringify(observations, null, 2)); clearAllSessions(); cleanupCookies(); sql.close(); dbServer.$client.close(); });
function seed(kind: 'active' | 'deleted' | 'archived' = 'active', inScope = true) {
    const patientId = next('patient'); const id = next('prescription');
    dbServer.insert(patients).values({ id: patientId, firstName: 'Synthetic', lastName: 'Patient', taxCode: next('tax'), deletedAt: kind === 'deleted' ? new Date('2026-01-01') : null, isArchived: kind === 'archived' }).run();
    if (inScope) dbServer.insert(patientsToAmbulatories).values({ patientId, ambulatoryId }).run();
    return { patientId, id };
}
function insert(ids: { patientId: string; id: string }) {
    dbServer.insert(prostheticPrescriptions).values({ id: ids.id, patientId: ids.patientId, prescribedAt: new Date('2026-05-01'), description: 'ENC:synthetic:original', version: 3 }).run();
}
const operations = ['host-create', 'host-update', 'host-delete', 'paired-create', 'paired-update'] as const;
type Operation = typeof operations[number];
function read(id: string) { return { row: sql.prepare('SELECT * FROM prosthetic_prescriptions WHERE id=?').get(id) ?? null, audit: sql.prepare('SELECT * FROM audit_events WHERE subject_ref=? ORDER BY rowid').all(id) }; }
async function invoke(op: Operation, ids: { patientId: string; id: string }, version = 3) {
    const host = { request, session, id: ids.id }; const paired = { request, session: pairedSession, pairedClient, scopeAmbulatoryId: ambulatoryId };
    const body = { id: ids.id, patientId: ids.patientId, prescribedAt: '2026-05-01', description: 'ENC:synthetic:create', notes: 'ENC:synthetic:private' };
    if (op === 'host-create') return writer.createHostProstheticPrescription(host, body);
    if (op === 'host-update') return writer.updateHostProstheticPrescription(host, { version, description: 'ENC:synthetic:update', notes: null });
    if (op === 'host-delete') return writer.deleteHostProstheticPrescription(host, version);
    if (op === 'paired-create') return writer.createNetworkScopedProstheticPrescription({ ...paired, patientId: ids.patientId }, body);
    return writer.updateNetworkScopedProstheticPrescription({ ...paired, prescriptionId: ids.id }, { version, description: 'ENC:synthetic:update', notes: null });
}
async function capture(op: Operation, fault?: 'FAIL' | 'IGNORE', domainIgnore = false, timing: 'BEFORE' | 'AFTER' = 'BEFORE') {
    const ids = seed(); if (op.includes('update') || op.includes('delete')) insert(ids);
    const before = read(ids.id);
    if (fault) sql.exec(`CREATE TRIGGER synthetic_audit_fault ${timing} INSERT ON audit_events BEGIN SELECT RAISE(${fault}${fault === 'FAIL' ? ", 'synthetic audit failure'" : ''}); END`);
    if (domainIgnore) sql.exec(`CREATE TRIGGER synthetic_domain_ignore BEFORE ${op.includes('create') ? 'INSERT' : op.includes('delete') ? 'DELETE' : 'UPDATE'} ON prosthetic_prescriptions BEGIN SELECT RAISE(IGNORE); END`);
    let result: Awaited<ReturnType<typeof invoke>> | null = null; let error: string | null = null;
    try { result = await invoke(op, ids); } catch (cause) { error = String(cause); }
    finally { if (fault) sql.exec('DROP TRIGGER synthetic_audit_fault'); if (domainIgnore) sql.exec('DROP TRIGGER synthetic_domain_ignore'); }
    const after = read(ids.id); observations.push({ op, fault, domainIgnore, result, error, before, after });
    return { ids, before, after, result, error };
}

const { readTerritorialPacks } = await import('./territorial-pack-store.ts');
const setPack = (preset: 'core' | 'core+it' | 'core+it+lom') => commitTerritorialPackTransition(openDbServer(), {
        schemaVersion: 'mediflow.territorial-packs.v1', expectedRevision: readTerritorialPacks(openDbServer()).revision,
        preset, confirmed: true,
    }, { actorType: 'system', actorRef: 'synthetic-supervisor', sourceSurface: 'job' }, () => {});
test('without a catalog Lombardy keeps manual writes; core and Italy deny mutations without effects', async () => {
    setPack('core+it+lom');
    for (const op of operations) {
        const x = await capture(op);
        assert.equal(x.error, null);
        assert.equal(x.result?.status, op.includes('create') ? 201 : 200);
        assert.equal(x.after.audit.length - x.before.audit.length, 1);
    }
    for (const preset of ['core', 'core+it'] as const) {
        setPack(preset);
        for (const op of operations) {
            const x = await capture(op);
            assert.equal(x.error, null);
            assert.equal(x.result?.status, 412, `${preset}/${op}: missing catalog`);
            assert.equal((x.result?.value as Record<string, unknown>)?.code, 'PROSTHETICS_CATALOG_REQUIRED');
            assert.deepEqual(x.after, x.before);
        }
    }
});

test('a declared catalog admits every ordinary prosthetic mutation in every preset with audit', async () => {
    const { createProstheticsCatalog } = await import('./reference-data/prosthetics-catalog-service.ts');
    const { PROSTHETICS_TEMPLATE } = await import('./reference-data/prosthetics-catalog-contract.ts');
    const catalog = createProstheticsCatalog(openDbServer());
    const bytes = Buffer.from(PROSTHETICS_TEMPLATE);
    const preview = catalog.preview(bytes, 'synthetic-general.csv', session.userId);
    catalog.commit({ bytes, sourceName: 'synthetic-general.csv', proof: preview.proof!, acceptSubset: true }, session.userId, () => {});
    for (const preset of ['core', 'core+it', 'core+it+lom'] as const) {
        setPack(preset);
        for (const op of operations) {
            const x = await capture(op);
            assert.equal(x.error, null);
            assert.equal(x.result?.status, op.includes('create') ? 201 : 200, `${preset}/${op}`);
            assert.equal(x.after.audit.length - x.before.audit.length, 1);
            assert.equal(x.after.row === null, op === 'host-delete');
            const fault = await capture(op, 'FAIL');
            assert.ok(fault.error, `${preset}/${op}: audit failure`);
            assert.deepEqual(fault.after, fault.before);
        }
    }
    setPack('core');
    const declared = sql.prepare('SELECT id, authority FROM prosthetics_catalog_sources').all() as { id: string; authority: string }[];
    sql.prepare("UPDATE prosthetics_catalog_sources SET authority = ''").run();
    const absentSource = await capture('host-create');
    assert.equal(absentSource.result?.status, 412);
    assert.deepEqual(absentSource.after, absentSource.before);
    for (const source of declared) sql.prepare('UPDATE prosthetics_catalog_sources SET authority=? WHERE id=?').run(source.authority, source.id);
    setPack('core+it+lom');

});

test('audit FAIL and IGNORE roll back every ordinary mutation', async () => {
    for (const op of operations) for (const [timing, fault] of auditInsertFaults) {
        const x = await capture(op, fault, false, timing);
        if (!baseline) { assert.ok(x.error, `${op}/${fault} must throw`); assert.deepEqual(x.after, x.before, `${op}/${fault} must roll back`); }
    }
});

test('DML IGNORE after admission never succeeds', async () => {
    for (const op of operations) { const x = await capture(op, undefined, true); if (!baseline) { assert.ok(x.error, `${op} must throw`); assert.deepEqual(x.after, x.before); } }
});

test('five ordinary mutations write one row and one minimal audit event', async () => {
    for (const op of operations) { const x = await capture(op); if (baseline) continue;
        assert.equal(x.error, null); assert.equal(x.result?.status, op.includes('create') ? 201 : 200);
        assert.equal(x.after.audit.length - x.before.audit.length, 1);
        const event = x.after.audit.at(-1) as Record<string, unknown>;
        assert.equal(event.subject_ref, x.ids.id); assert.equal(event.actor_ref, 'synthetic-user');
        assert.equal(event.source_surface, op.startsWith('host') ? 'web' : 'native');
        assert.ok(!JSON.stringify(event).includes('ENC:synthetic:'));
        const metadata = JSON.parse(String(event.redacted_metadata));
        assert.equal(metadata.resourceVersion, op.includes('create') ? 1 : 3 + (op.includes('delete') ? 0 : 1));
        assert.ok(op.startsWith('paired') ? metadata.flags.includes('auth:paired-client') && metadata.flags.includes('paired-client:synthetic-paired') : metadata.flags.includes('auth:session'));
        assert.equal(Boolean(metadata.changedFields?.includes('notes')), op.includes('create') || op.includes('update'));
        assert.equal(x.after.row === null, op === 'host-delete');
        if (op.includes('create')) {
            assert.equal((x.after.row as Record<string, unknown>).description, 'ENC:synthetic:create');
            assert.equal((x.after.row as Record<string, unknown>).notes, 'ENC:synthetic:private');
            assert.equal((x.after.row as Record<string, unknown>).version, 1);
        } else if (op.includes('update')) {
            assert.equal((x.after.row as Record<string, unknown>).description, 'ENC:synthetic:update');
            assert.equal((x.after.row as Record<string, unknown>).notes, null);
            assert.equal((x.after.row as Record<string, unknown>).version, 4);
        }
    }
});

test('parent and paired scope admission, stale retry and archived parent', async () => {
    if (baseline) return;
    for (const op of operations) for (const kind of ['deleted', 'archived'] as const) {
        const ids = seed(kind); if (!op.includes('create')) insert(ids); const before = read(ids.id);
        const response = await invoke(op, ids); const after = read(ids.id);
        if (kind === 'deleted') { assert.equal(response.status, 404); assert.deepEqual(after, before); }
        else { assert.equal(response.status, op.includes('create') ? 201 : 200); assert.equal(after.audit.length, 1); }
    }
    for (const op of operations) {
        const ids = seed(); if (!op.includes('create')) insert(ids);
        dbServer.update(patients).set({ deletedAt: new Date('2026-05-03') }).where(eq(patients.id, ids.patientId)).run();
        const before = read(ids.id); assert.equal((await invoke(op, ids)).status, 404); assert.deepEqual(read(ids.id), before);
    }
    for (const op of operations) {
        const ids = seed(); if (!op.includes('create')) insert(ids);
        sql.pragma('foreign_keys = OFF'); sql.prepare('DELETE FROM patients WHERE id=?').run(ids.patientId); sql.pragma('foreign_keys = ON');
        const before = read(ids.id); assert.equal((await invoke(op, ids)).status, 404); assert.deepEqual(read(ids.id), before);
    }
    for (const op of ['paired-create', 'paired-update'] as const) {
        const ids = seed('active', false); if (op === 'paired-update') insert(ids);
        const before = read(ids.id); assert.equal((await invoke(op, ids)).status, 404); assert.deepEqual(read(ids.id), before);
    }
    for (const op of ['host-update', 'host-delete', 'paired-update'] as const) {
        const ids = seed(); insert(ids); const before = read(ids.id);
        const stale = await invoke(op, ids, 2); assert.equal(stale.status, 409); assert.equal(stale.value.code, 'VERSION_CONFLICT'); assert.deepEqual(read(ids.id), before);
        assert.equal((await invoke(op, ids, 3)).status, 200);
    }
});

/* separate SQLite connections prove version serialization and parent currentness. */
type ChildResult = { status?: number | string; value?: Record<string, unknown>; error?: string };
/* explicit startup barrier prevents a sequential launch from masquerading as contention. */
function launchChild(mode: 'update' | 'tombstone', ids: { patientId: string; id: string }) {
    const child = spawn(process.execPath, ['scripts/run-strip-types.mjs', 'scripts/fixtures/prosthetic-atomic-process.ts', mode, ids.patientId, ids.id],
        { cwd: process.cwd(), env: { ...process.env, MEDIFLOW_DATA_DIR: dir } });
    let out = ''; let err = '';
    let signalReady: () => void = () => {};
    let failReady: (error: Error) => void = () => {};
    const ready = new Promise<void>((resolve, reject) => { signalReady = resolve; failReady = reject; });
    if (mode === 'tombstone') signalReady();
    const result = new Promise<ChildResult>((resolve, reject) => {
        child.stdout.setEncoding('utf8').on('data', (part: string) => {
            out += part;
            if (mode === 'update' && out.startsWith('READY\n')) signalReady();
        });
        child.stderr.setEncoding('utf8').on('data', (part: string) => { err += part; });
        child.on('error', (cause: Error) => { failReady(cause); reject(cause); });
        child.on('close', code => {
            if (code !== 0) { const cause = new Error(err || out); failReady(cause); reject(cause); return; }
            try { resolve(JSON.parse(mode === 'update' ? out.slice('READY\n'.length) : out)); }
            catch (cause) { reject(cause); }
        });
    });
    return { ready, release: () => child.stdin.end('GO\n'), result };
}
async function runChild(mode: 'update' | 'tombstone', ids: { patientId: string; id: string }): Promise<ChildResult> {
    const child = launchChild(mode, ids);
    await child.ready;
    if (mode === 'update') child.release();
    return child.result;
}
test('two SQLite processes contend for one version; a later process sees tombstoned parent', async () => {
    if (baseline) return;
    const ids = seed(); insert(ids);
    const contenders = [launchChild('update', ids), launchChild('update', ids)];
    await Promise.all(contenders.map(child => child.ready));
    contenders.forEach(child => child.release());
    const [first, second] = await Promise.all(contenders.map(child => child.result));
    assert.deepEqual([first.status, second.status].sort(), [200, 409]);
    const afterRace = read(ids.id); assert.equal((afterRace.row as Record<string, unknown>).version, 4); assert.equal(afterRace.audit.length, 1);
    const parentIds = seed(); insert(parentIds);
    assert.equal((await runChild('tombstone', parentIds)).status, 'tombstoned');
    assert.equal((await runChild('update', parentIds)).status, 404);
    assert.equal((read(parentIds.id).row as Record<string, unknown>).version, 3);
    assert.equal(read(parentIds.id).audit.length, 0);
});

/* host actor attribution follows the admitted session, not a spoofed header. */
test('host system session retains its audit actor classification', async () => {
    if (baseline) return;
    const ids = seed();
    const systemSession = { ...session, id: 'local-api', authChannel: 'system' as const,
        archiveGeneration: (sql.prepare('SELECT generation FROM archive_generation WHERE id=1').get() as { generation: string }).generation };
    const result = await writer.createHostProstheticPrescription({ request, session: systemSession },
        { id: ids.id, patientId: ids.patientId, prescribedAt: '2026-05-01', description: 'ENC:synthetic:system' });
    assert.equal(result.status, 201);
    const event = read(ids.id).audit[0] as Record<string, unknown>;
    assert.equal(event.actor_type, 'system'); assert.equal(event.actor_ref, 'local-api');
    assert.equal(event.source_surface, 'api');
    assert.ok(!JSON.stringify(event).includes('ENC:synthetic:'));
});

/* a paired body cannot select another patient or actor. */
test('paired create uses admitted patient and session identity', async () => {
    if (baseline) return;
    const ids = seed(); const other = seed();
    const context = { request, session: pairedSession, pairedClient, scopeAmbulatoryId: ambulatoryId, patientId: ids.patientId };
    const response = await writer.createNetworkScopedProstheticPrescription(context, {
        id: ids.id, patientId: other.patientId, prescribedAt: '2026-05-01', description: 'ENC:synthetic:paired' });
    assert.equal(response.status, 201);
    assert.equal((read(ids.id).row as Record<string, unknown>).patient_id, ids.patientId);
    const event = read(ids.id).audit[0] as Record<string, unknown>;
    assert.equal(event.actor_ref, pairedSession.userId); assert.equal(event.source_surface, 'native');
});


test('duplicate prosthetic create IDs return generic conflict without domain or audit effects', async () => {
    for (const op of ['host-create', 'paired-create'] as const) {
        const ids = seed();
        assert.equal((await invoke(op, ids)).status, 201);
        const before = read(ids.id);
        const result = await invoke(op, ids);
        assert.deepEqual(result, { status: 409, value: { error: 'Prescription ID already exists' } });
        assert.deepEqual(read(ids.id), before);
    }
});

test('scelta catalogo verificata sul server, snapshot riletto immutabile, conflitto e audit atomico anche paired', async () => {
    const { createProstheticsCatalog } = await import('./reference-data/prosthetics-catalog-service.ts');
    const { PROSTHETICS_TEMPLATE } = await import('./reference-data/prosthetics-catalog-contract.ts');
    const catalog = createProstheticsCatalog(dbServer.$client);
    const bytes = Buffer.from(PROSTHETICS_TEMPLATE);
    const preview = catalog.preview(bytes, 'inventato.csv', session.userId);
    catalog.commit({ bytes, sourceName: 'inventato.csv', proof: preview.proof!, acceptSubset: true }, session.userId, () => {});
    const entry = catalog.search('').entries[0];
    const catalogSelection = { entryId: entry.id, revision: catalog.status().revision };
    const ids = seed();
    const body = { ...ids, prescribedAt: '2026-10-15', description: 'ENC:synthetic:reviewed', catalogSelection };
    const created = await writer.createHostProstheticPrescription({ request, session }, body);
    assert.equal(created.status, 201);
    const readback = (await writer.listProstheticPrescriptions(ids.patientId))[0];
    assert.equal(readback.catalogSnapshot?.source.name, 'Fonte sintetica');
    assert.equal(readback.catalogSnapshot?.code, 'DEMO-001');
    assert.equal(readback.catalogSnapshot?.description, entry.description);
    const snapshot = structuredClone(readback.catalogSnapshot);
    const newBytes = Buffer.from(PROSTHETICS_TEMPLATE.replace('Ausilio inventato, non prescrivibile', 'Ausilio aggiornato inventato'));
    const updated = catalog.preview(newBytes, 'inventato.csv', session.userId);
    catalog.commit({ bytes: newBytes, sourceName: 'inventato.csv', proof: updated.proof!, acceptSubset: true }, session.userId, () => {});
    assert.deepEqual((await writer.listProstheticPrescriptions(ids.patientId))[0].catalogSnapshot, snapshot);
    const staleIds = seed(), before = read(staleIds.id);
    assert.equal((await writer.createHostProstheticPrescription({ request, session }, { ...body, ...staleIds })).status, 412);
    assert.deepEqual(read(staleIds.id), before);
    const currentSelection = { entryId: entry.id, revision: catalog.status().revision };
    const pairedIds = seed();
    assert.equal((await writer.createNetworkScopedProstheticPrescription({ request, session: pairedSession, pairedClient, scopeAmbulatoryId: ambulatoryId, patientId: pairedIds.patientId },
        { ...body, ...pairedIds, catalogSelection: currentSelection })).status, 201);
    const pairedRows = await writer.listNetworkScopedProstheticPrescriptions(pairedIds.patientId, ambulatoryId);
    assert.equal(pairedRows[0].catalogSnapshot?.source.sha256, catalog.search('').entries[0].sourceSha256);
    sql.exec("CREATE TRIGGER synthetic_catalog_audit BEFORE INSERT ON audit_events BEGIN SELECT RAISE(IGNORE); END");
    const failedIds = seed();
    try { await assert.rejects(writer.createHostProstheticPrescription({ request, session }, { ...body, ...failedIds, catalogSelection: currentSelection })); }
    finally { sql.exec('DROP TRIGGER synthetic_catalog_audit'); }
    assert.deepEqual(read(failedIds.id), { row: null, audit: [] });
    const prior = read(ids.id);
    assert.equal((await writer.updateHostProstheticPrescription({ request, session, id: ids.id }, { version: 1, catalogSelection })).status, 412);
    assert.deepEqual(read(ids.id), prior);
    assert.equal((await writer.updateHostProstheticPrescription({ request, session, id: ids.id }, { version: 1, status: 'tested' })).status, 200);
    assert.deepEqual((await writer.listProstheticPrescriptions(ids.patientId))[0].catalogSnapshot, snapshot);
});

test('chat catalog reader bounds reference rows and omits internal archive keys without writes', async () => {
    const { createProstheticsCatalog } = await import('./reference-data/prosthetics-catalog-service.ts');
    const { PROSTHETICS_COLUMNS } = await import('./reference-data/prosthetics-catalog-contract.ts');
    const service = createProstheticsCatalog(sql);
    const bytes = Buffer.from(PROSTHETICS_COLUMNS.join(',') + '\r\n' + Array.from({ length: 21 }, (_, i) =>
        `DEMO,CHAT-DEMO-${String(i).padStart(2, '0')},Ausilio inventato,demo-1,Fonte sintetica,Dimostrazione,,`).join('\r\n') + '\r\n');
    const preview = service.preview(bytes, 'chat-demo.csv', 'synthetic');
    assert.ok(preview.proof);
    service.commit({ bytes, sourceName: 'chat-demo.csv', proof: preview.proof, acceptSubset: true }, 'synthetic', () => {});
    const before = sql.prepare('SELECT * FROM prosthetics_catalog_entries ORDER BY id').all();
    const result = writer.readProstheticsCatalog('CHAT-DEMO');
    assert.ok(result); assert.equal(result.rows.length, 20); assert.equal(result.truncated, true);
    assert.deepEqual(Object.keys(result.rows[0]).sort(), ['code','codeSystem','description','scope','source','version']);
    assert.deepEqual(writer.readProstheticsCatalog('NO-SYNTHETIC-MATCH'), { rows: [], truncated: false });
    assert.deepEqual(sql.prepare('SELECT * FROM prosthetics_catalog_entries ORDER BY id').all(), before);
});
