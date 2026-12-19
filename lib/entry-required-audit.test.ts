import { isRecord } from './is-record.ts';
import { auditInsertFaults } from './test-fixtures/audit-insert-faults';
import { storedReadProofs } from './test-fixtures/read-proofs';
import { decryptData, encryptData, generateMasterKey } from './security/security';
import { LEGACY_REVISION_REQUIRED, openLegacyDiaryRevision, prepareLegacyRevisionProtection } from './diary-revision-envelope';
import { syntheticLoopbackRequest } from './security/loopback-ingress-test-fixture';
import { bindSyntheticArchiveSessions } from './security/web-auth-lifecycle-owner-test-fixture';
/* real SQLite candidate oracle for the eight ordinary diary mutations. */
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import test from 'node:test';
import Database from 'better-sqlite3';
import { eq } from 'drizzle-orm';
import { installNetworkPatientCookieFixture, syntheticNetworkPatientAuthority } from './network-patient-authority-test-fixture';
import { NETWORK_PAIRING_STATE_KEY, serializeNetworkPairingState } from './network-pairing-model';
import { clearAllSessions } from './security/server-session';

const load = createRequire(import.meta.url);
const dataDir = mkdtempSync(join(tmpdir(), 'mediflow-c05-diary-synthetic-'));
process.env.MEDIFLOW_DATA_DIR = dataDir;
process.env.MEDIFLOW_LOCAL_API_TOKEN = 'c05-diary-synthetic-token';
const state: { session: Record<string, unknown> | null; networkContext?: ReturnType<typeof syntheticNetworkPatientAuthority> } = {
    session: { id: 'synthetic-web', userId: 'synthetic-admin', role: 'admin', authChannel: 'web' },
};
const stateKey = Symbol.for(`c05-diary-seam-${dataDir}`);
(globalThis as unknown as Record<symbol, typeof state>)[stateKey] = state;
const seam = (name: string, source: string) => {
    const path = join(dataDir, name);
    writeFileSync(path, source, { mode: 0o600 });
    return pathToFileURL(path).href;
};
const auth = seam('auth.cjs', `const state=globalThis[Symbol.for(${JSON.stringify(`c05-diary-seam-${dataDir}`)})];
exports.requireSession=async()=>state.session;
exports.unauthorizedResponse=()=>Response.json({error:'Unauthorized'},{status:401});
exports.forbiddenResponse=()=>Response.json({error:'Forbidden'},{status:403});`);
const token = seam('token.cjs', `exports.requireLocalApiToken=(request)=>request.headers.get('authorization')==='Bearer c05-diary-synthetic-token'?null:Response.json({error:'Unauthorized'},{status:401});
exports.hasValidLocalApiToken=(request)=>request.headers.get('authorization')==='Bearer c05-diary-synthetic-token';`);
const network = seam('network.cjs', `const state=globalThis[Symbol.for(${JSON.stringify(`c05-diary-seam-${dataDir}`)})];
exports.requireNetworkWriteContext=async(request)=>({ok:true,context:{...state.networkContext,request}});
exports.requireNetworkCapabilityContext=exports.requireNetworkWriteContext;`);
const { registerHooks } = load('node:module') as {
    registerHooks: (hooks: { resolve: (specifier: string, context: unknown,
        next: (specifier: string, context: unknown) => { url: string }) => { url: string; shortCircuit?: boolean } }) => { deregister: () => void };
};
const replacements: Record<string, string> = {
    '@/lib/security/server-auth': auth,
    '@/lib/security/local-api-auth': token,
    '@/lib/network-write-context': network,
};
const hooks = registerHooks({ resolve(specifier, context, next) {
    const url = replacements[specifier];
    return url ? { url, shortCircuit: true } : next(specifier, context);
} });
const { dbServer, openDbServer } = load('./db-server.ts') as typeof import('./db-server.ts');
const archiveGeneration = bindSyntheticArchiveSessions('synthetic-web', 'synthetic-local');
openDbServer();
// Admission stays isolated in this audit suite; the transaction now receives a real paired session.
state.networkContext = syntheticNetworkPatientAuthority(dbServer, 'c05-diary-a', { userId: 'synthetic-admin', clientId: 'synthetic-paired' });
state.networkContext.pairedClient.grantedCapabilities.push('network.replica.write-clinical-diary');
dbServer.$client.prepare('UPDATE settings SET value=? WHERE key=?').run(JSON.stringify({
    ...JSON.parse(serializeNetworkPairingState({ clients: [state.networkContext.pairedClient], intents: [] })), archiveGeneration,
}), NETWORK_PAIRING_STATE_KEY);
const cookieState = { cookies: new Map([['ambulatory_id', 'c05-diary-a'], ['mediflow_session', state.networkContext.session.id]]) };
const cleanupCookies = installNetworkPatientCookieFixture(dataDir, cookieState);
const { ambulatories, patients, patientsToAmbulatories, entries, users } = load('./schema.ts') as typeof import('./schema.ts');
const webCreate = load('../app/api/entries/route.ts') as typeof import('../app/api/entries/route.ts');
const webItem = load('../app/api/entries/[id]/route.ts') as typeof import('../app/api/entries/[id]/route.ts');
const networkCreate = load('../app/api/v1/network/patients/[id]/entries/route.ts') as typeof import('../app/api/v1/network/patients/[id]/entries/route.ts');
const networkItem = load('../app/api/v1/network/patients/[id]/entries/[entryId]/route.ts') as typeof import('../app/api/v1/network/patients/[id]/entries/[entryId]/route.ts');
const { readEntryRevisionPage } = load('./entry-revision-read.ts') as typeof import('./entry-revision-read.ts');
const historyRoute = load('../app/api/patients/[id]/entry-revisions/[entryId]/route.ts') as typeof import('../app/api/patients/[id]/entry-revisions/[entryId]/route.ts');
const nativeHistoryRoute = load('../app/api/v1/network/patients/[id]/entries/[entryId]/revisions/route.ts') as typeof import('../app/api/v1/network/patients/[id]/entries/[entryId]/revisions/route.ts');
const sql = new Database(join(dataDir, 'medical.db'));
const observations: Record<string, unknown>[] = [];
let serial = 0;
const nextId = (name: string) => `c05-diary-${++serial}-${name}`;

test.after(() => {
    const report = process.env.MEDIFLOW_DIARY_CANDIDATE_REPORT;
    if (report) writeFileSync(report, `${JSON.stringify({ observations }, null, 2)}\n`);
    clearAllSessions(); cleanupCookies(); sql.close(); dbServer.$client.close(); hooks.deregister();
    delete (globalThis as unknown as Record<symbol, typeof state>)[stateKey];
    rmSync(dataDir, { recursive: true, force: true });
});

function seed(name: string, withEntry: boolean, deleted = false, archived = false) {
    const patientId = nextId(`${name}-patient`);
    const entryId = nextId(`${name}-entry`);
    dbServer.insert(ambulatories).values({ id: 'c05-diary-a', name: 'Synthetic diary ambulatory', type: 'live', isDefault: true }).onConflictDoNothing().run();
    dbServer.insert(patients).values({ id: patientId, firstName: 'Synthetic', lastName: 'Patient',
        taxCode: `SYN${serial}`, deletedAt: deleted ? new Date('2026-01-01T00:00:00Z') : null,
        notes: 'ENC:synthetic:patient', isArchived: archived }).run();
    dbServer.insert(patientsToAmbulatories).values({ patientId, ambulatoryId: 'c05-diary-a' }).run();
    if (withEntry) dbServer.insert(entries).values({ id: entryId, patientId, type: 'note', title: 'ENC:synthetic:title',
        content: 'ENC:synthetic:content', date: new Date('2026-01-01T00:00:00Z'), version: 3,
        metadata: 'ENC:synthetic:metadata' }).run();
    return { patientId, entryId };
}

function readBack(patientId: string, entryId: string) {
    const fresh = new Database(join(dataDir, 'medical.db'), { readonly: true });
    try {
        return {
            entry: fresh.prepare('SELECT * FROM entries WHERE id=?').get(entryId) ?? null,
            allPatientEntries: fresh.prepare('SELECT * FROM entries WHERE patient_id=? ORDER BY id').all(patientId),
            patient: fresh.prepare('SELECT * FROM patients WHERE id=?').get(patientId) ?? null,
            memberships: fresh.prepare('SELECT * FROM patients_to_ambulatories WHERE patient_id=? ORDER BY ambulatory_id').all(patientId),
            revisions: fresh.prepare('SELECT * FROM entry_revisions WHERE entry_id=? ORDER BY version').all(entryId),
            audit: fresh.prepare("SELECT * FROM audit_events WHERE subject_type='entry' AND (subject_ref=? OR subject_ref IN (SELECT id FROM entries WHERE patient_id=?)) ORDER BY rowid").all(entryId, patientId),
        };
    } finally { fresh.close(); }
}

function request(method: string, body: unknown, surface: string, raw?: string, extraHeaders: Record<string, string> = {}) {
    return new Request('http://127.0.0.1/api/entries', { method,
        headers: { 'x-mediflow-archive-generation': archiveGeneration, 'content-type': 'application/json', ...(surface === 'web' ? {} : { authorization: 'Bearer c05-diary-synthetic-token' }),
            'x-mediflow-read-proofs': storedReadProofs(join(dataDir, 'medical.db'), 'entries'), ...extraHeaders },
        ...(method === 'GET' ? {} : { body: raw ?? JSON.stringify(body) }),
    });
}

type Surface = 'web' | 'network';
type Operation = 'POST' | 'PUT' | 'DELETE';
async function invoke(surface: Surface, operation: Operation, ids: { patientId: string; entryId: string }, body: unknown,
    raw?: string, extraHeaders: Record<string, string> = {}, suppliedRequest?: Request) {
    const req = suppliedRequest ?? request(operation, body, surface, raw, extraHeaders);
    if (surface === 'web') {
        return operation === 'POST' ? webCreate.POST(req)
            : operation === 'PUT' ? webItem.PUT(req, { params: Promise.resolve({ id: ids.entryId }) })
                : webItem.DELETE(req, { params: Promise.resolve({ id: ids.entryId }) });
    }
    for (const [key, value] of state.networkContext!.request.headers) req.headers.set(key, value);
    return operation === 'POST' ? networkCreate.POST(req, { params: Promise.resolve({ id: ids.patientId }) })
        : networkItem.PUT(req, { params: Promise.resolve({ id: ids.patientId, entryId: ids.entryId }) });
}

const SEALED_METADATA = 'ENC:bWV0YWRhdGFpdg==:bWV0YWRhdGFjaXBoZXI=';
const SEALED_ATTACHMENTS = 'ENC:YXR0YWNobWVudHNpdg==:YXR0YWNobWVudHNjaXBoZXI=';

function validBody(surface: Surface, operation: Operation, ids: { patientId: string; entryId: string }) {
    if (operation === 'POST') return {
        id: ids.entryId, ...(surface === 'web' ? { patientId: ids.patientId } : {}),
        type: 'note', date: '2026-05-02T09:00:00.000Z',
        title: 'ENC:dGl0bGVpdg==:dGl0bGVjaXBoZXI=', content: 'ENC:Y29udGVudGl2:Y29udGVudGNpcGhlcg==',
    };
    if (operation === 'DELETE') return { version: 3, deletionReason: 'ENC:synthetic:reason' };
    return { version: 3, title: 'ENC:dGl0bGVpdg==:dGl0bGVjaXBoZXI=' };
}

async function capture(name: string, surface: Surface, operation: Operation, options: {
    body?: unknown; raw?: string; deletedPatient?: boolean; routePatientId?: string;
    mutateBody?: (body: Record<string, unknown>) => unknown; headers?: Record<string, string>;
} = {}) {
    const ids = seed(name, operation !== 'POST', options.deletedPatient);
    const before = readBack(ids.patientId, ids.entryId);
    const routeIds = { ...ids, patientId: options.routePatientId ?? ids.patientId };
    const body = options.body ?? options.mutateBody?.(validBody(surface, operation, ids)) ?? validBody(surface, operation, ids);
    const response = await invoke(surface, operation, routeIds, body, options.raw, options.headers);
    const after = readBack(ids.patientId, ids.entryId);
    const rowChanged = JSON.stringify(after.allPatientEntries) !== JSON.stringify(before.allPatientEntries);
    const restUnchanged = JSON.stringify(after.patient) === JSON.stringify(before.patient)
        && JSON.stringify(after.memberships) === JSON.stringify(before.memberships);
    observations.push({ name, surface, operation, status: response.status,
        entryChanged: rowChanged, patientAndMembershipUnchanged: restUnchanged,
        auditCount: after.audit.length, before, after });
    assert.equal(restUnchanged, true);
    return { response, before, after, ids };
}

function assertRejected(result: Awaited<ReturnType<typeof capture>>, status: number) {
    assert.equal(result.response.status, status);
    assert.deepEqual(result.after, result.before);
}

function assertAccepted(result: Awaited<ReturnType<typeof capture>>, status: number) {
    assert.equal(result.response.status, status);
    assert.notDeepEqual(result.after.allPatientEntries, result.before.allPatientEntries);
    assert.equal(result.after.audit.length, 1);
}

for (const surface of ['web', 'network'] as const) {
    for (const operation of (surface === 'network' ? ['POST', 'PUT'] : ['POST', 'PUT', 'DELETE']) as Operation[]) {
        for (const [timing, fault] of auditInsertFaults) {
            test(`${surface} ${operation} audit ${timing} INSERT ${fault} candidate`, async () => {
                sql.exec(`CREATE TRIGGER c05_diary_audit_fault ${timing} INSERT ON audit_events BEGIN SELECT RAISE(${fault}${fault === 'FAIL' ? ", 'synthetic audit fault'" : ''}); END`);
                try {
                    const result = await capture(`${surface}-${operation}-${timing}-${fault}`, surface, operation);
                    assert.equal(result.after.audit.length, 0);
                    assert.equal(result.response.status, 500);
                    assert.deepEqual(result.after, result.before);
                } finally { sql.exec('DROP TRIGGER c05_diary_audit_fault'); }
            });
        }
    }
}

for (const surface of ['web', 'network'] as const) {
    for (const operation of ['POST', 'PUT'] as const) {
        for (const raw of ['null', '[]', '{']) {
            test(`${surface} ${operation} envelope ${raw}`, async () => {
                assertRejected(await capture(`${surface}-${operation}-envelope-${raw}`, surface, operation, { raw }), 400);
            });
        }
    }
}

for (const surface of ['web'] as const) {
    for (const raw of ['null', '[]', '{']) {
        test(`${surface} DELETE envelope ${raw}`, async () => {
            assertRejected(await capture(`${surface}-DELETE-envelope-${raw}`, surface, 'DELETE', { raw }), 400);
        });
    }
}

for (const surface of ['web', 'network'] as const) {
    for (const operation of ['POST', 'PUT'] as const) {
        test(`${surface} ${operation} unknown property with valid mutation candidate`, async () => {
            assertRejected(await capture(`${surface}-${operation}-unknown`, surface, operation,
                { mutateBody: (body) => ({ ...body, unknownSyntheticProperty: 'nonclinical' }) }), 400);
        });
        test(`${surface} ${operation} invalid date candidate`, async () => {
            assertRejected(await capture(`${surface}-${operation}-invalid-date`, surface, operation,
                { mutateBody: (body) => ({ ...body, date: 'not-a-date' }) }), 400);
        });
        test(`${surface} ${operation} numeric date candidate`, async () => {
            assertAccepted(await capture(`${surface}-${operation}-numeric-date`, surface, operation,
                { mutateBody: (body) => ({ ...body, date: 42 }) }), operation === 'POST' ? 201 : 200);
        });
        test(`${surface} ${operation} invalid type candidate`, async () => {
            assertRejected(await capture(`${surface}-${operation}-invalid-type`, surface, operation,
                { mutateBody: (body) => ({ ...body, type: 42 }) }), 400);
        });
        test(`${surface} ${operation} parent deleted candidate`, async () => {
            assertRejected(await capture(`${surface}-${operation}-parent-deleted`, surface, operation,
                { deletedPatient: true }), 404);
        });
    }
    test(`${surface} POST explicit nonstring ID candidate`, async () => {
        assertRejected(await capture(`${surface}-POST-nonstring-id`, surface, 'POST',
            { mutateBody: (body) => ({ ...body, id: 42 }) }), 400);
    });
    test(`${surface} POST replay same explicit ID candidate`, async () => {
        const ids = seed(`${surface}-replay`, false);
        const body = validBody(surface, 'POST', ids);
        const before = readBack(ids.patientId, ids.entryId);
        const first = await invoke(surface, 'POST', ids, body);
        const afterFirst = readBack(ids.patientId, ids.entryId);
        const second = await invoke(surface, 'POST', ids, body);
        const afterSecond = readBack(ids.patientId, ids.entryId);
        assert.equal(first.status, 201);
        assert.equal(second.status, surface === 'network' ? 200 : 409);
        assert.deepEqual(afterSecond, afterFirst);
        assert.equal(afterSecond.audit.length, 1);
        observations.push({ name: 'same-id-replay', surface, operation: 'POST',
            firstStatus: first.status, secondStatus: second.status, before, afterFirst, afterSecond });
    });
    test(`${surface} PUT stale version candidate`, async () => {
        const result = await capture(`${surface}-PUT-stale`, surface, 'PUT',
            { mutateBody: (body) => ({ ...body, version: 2 }) });
        assert.equal(result.response.status, 409);
        assert.deepEqual(result.after, result.before);
    });
    if (surface !== 'web') {
        test(`${surface} PUT cross-patient route candidate`, async () => {
            const other = seed(`${surface}-other-existing-patient`, false);
            const result = await capture(`${surface}-PUT-cross-patient`, surface, 'PUT',
                { routePatientId: other.patientId });
            assert.equal(result.response.status, 404);
            assert.deepEqual(result.after, result.before);
        });
    }
    if (surface !== 'network') {
        test(`${surface} DELETE stale version candidate`, async () => {
            const result = await capture(`${surface}-DELETE-stale`, surface, 'DELETE',
                { mutateBody: (body) => ({ ...body, version: 2 }) });
            assert.equal(result.response.status, 409);
            assert.deepEqual(result.after, result.before);
        });
    }
}

for (const surface of ['web'] as const) {
        test(`${surface} DELETE unknown own property with valid payload`, async () => {
            assertRejected(await capture(`${surface}-DELETE-unknown`, surface, 'DELETE',
                { mutateBody: (body) => ({ ...body, unknownSyntheticProperty: 'nonclinical' }) }), 400);
        });
        test(`${surface} DELETE with deleted parent`, async () => {
            assertRejected(await capture(`${surface}-DELETE-parent-deleted`, surface, 'DELETE',
                { deletedPatient: true }), 404);
        });
}
for (const surface of ['web', 'network'] as const) {
        test(`${surface} POST boolean date true`, async () => {
            assertRejected(await capture(`${surface}-POST-date-boolean`, surface, 'POST',
                { mutateBody: (body) => ({ ...body, date: true }) }), 400);
        });
}
test('Web POST extra bearer plus spoofed surface and actor headers retains session attribution', async () => {
        const result = await capture('web-POST-bearer-spoof', 'web', 'POST', { headers: {
            authorization: 'Bearer c05-diary-synthetic-token', 'x-mediflow-source-surface': 'job',
            'x-actor-ref': 'spoofed-actor',
        } });
        assertAccepted(result, 201);
        assert.equal((result.after.audit[0] as Record<string, unknown>).actor_ref, 'synthetic-admin');
        assert.equal((result.after.audit[0] as Record<string, unknown>).source_surface, 'web');
});
test('Web POST spoofed headers without bearer retains session attribution', async () => {
        const result = await capture('web-POST-header-spoof', 'web', 'POST', { headers: {
            'x-mediflow-source-surface': 'job', 'x-actor-ref': 'spoofed-actor',
        } });
        assertAccepted(result, 201);
        assert.equal((result.after.audit[0] as Record<string, unknown>).source_surface, 'web');
});

for (const surface of ['web', 'network'] as const) {
    for (const operation of (surface === 'network' ? ['POST', 'PUT'] : ['POST', 'PUT', 'DELETE']) as Operation[]) {
        test(`${surface} ${operation} successful single atomic row and audit`, async () => {
            assertAccepted(await capture(`${surface}-${operation}-positive`, surface, operation),
                operation === 'POST' ? 201 : 200);
        });
        test(`${surface} ${operation} accepts archived active parent`, async () => {
            const ids = seed(`${surface}-${operation}-archived`, operation !== 'POST', false, true);
            const before = readBack(ids.patientId, ids.entryId);
            const response = await invoke(surface, operation, ids, validBody(surface, operation, ids));
            const after = readBack(ids.patientId, ids.entryId);
            assert.equal(response.status, operation === 'POST' ? 201 : 200);
            assert.equal(after.audit.length, 1);
            assert.equal((after.patient as Record<string, unknown>).is_archived, 1);
            assert.deepEqual(after.patient, before.patient);
            assert.deepEqual(after.memberships, before.memberships);
        });
        if (operation !== 'POST') {
            test(`${surface} ${operation} matched UPDATE IGNORE rolls back without audit`, async () => {
                const ids = seed(`${surface}-${operation}-update-ignore`, true);
                const before = readBack(ids.patientId, ids.entryId);
                sql.exec('CREATE TRIGGER c05_diary_update_ignore BEFORE UPDATE ON entries BEGIN SELECT RAISE(IGNORE); END');
                try {
                    const response = await invoke(surface, operation, ids, validBody(surface, operation, ids));
                    assert.equal(response.status, 500);
                    assert.deepEqual(readBack(ids.patientId, ids.entryId), before);
                } finally { sql.exec('DROP TRIGGER c05_diary_update_ignore'); }
            });
        }
    }
    test(`${surface} PUT restores an entry tombstone with version CAS`, async () => {
        const ids = seed(`${surface}-entry-restore`, true);
        sql.prepare('UPDATE entries SET deleted_at=?, deletion_reason=? WHERE id=?').run(
            1_767_225_600, 'ENC:synthetic:old-reason', ids.entryId);
        const before = readBack(ids.patientId, ids.entryId);
        const response = await invoke(surface, 'PUT', ids,
            { version: 3, deletedAt: null, deletionReason: null });
        const after = readBack(ids.patientId, ids.entryId);
        assert.equal(response.status, 200);
        assert.equal((after.entry as Record<string, unknown>).deleted_at, null);
        assert.equal((after.entry as Record<string, unknown>).version, 4);
        assert.equal((after.entry as Record<string, unknown>).content, (before.entry as Record<string, unknown>).content);
        assert.equal((after.audit[0] as Record<string, unknown>).event_type, 'entry.updated');
        assert.equal(after.audit.length, 1);
    });
}

test('Web legacy create accepts createdAt and normalized updatedAt without client ownership of createdAt', async () => {
    const ids = seed('web-legacy-times', false);
    const body = { ...validBody('web', 'POST', ids), createdAt: '2000-01-01T00:00:00.000Z',
        updatedAt: '2026-05-03T10:00:00.000Z', metadata: SEALED_METADATA, attachments: SEALED_ATTACHMENTS };
    const response = await invoke('web', 'POST', ids, body);
    const after = readBack(ids.patientId, ids.entryId);
    assert.equal(response.status, 201);
    assert.notEqual((after.entry as Record<string, unknown>).created_at, 946684800);
    assert.equal((after.entry as Record<string, unknown>).updated_at, Date.parse('2026-05-03T10:00:00.000Z') / 1000);
    assert.equal((after.entry as Record<string, unknown>).metadata, SEALED_METADATA);
    assert.equal((after.entry as Record<string, unknown>).attachments, SEALED_ATTACHMENTS);
    assert.equal(after.audit.length, 1);
});

/* route-level byte fixture verifies admission before any SQLite read/write. */
function streamedRequest(surface: Surface, operation: Operation, chunks: Uint8Array[], headers: Record<string, string> = {}) {
    let pulls = 0, cancels = 0;
    const stream = new ReadableStream<Uint8Array>({
        pull(controller) {
            const chunk = chunks[pulls++];
            if (chunk) controller.enqueue(chunk);
            else controller.close();
        },
        cancel() { cancels += 1; },
    }, { highWaterMark: 0 });
    const req = new Request('http://127.0.0.1/api/entries', { method: operation, body: stream,
        headers: { 'x-mediflow-archive-generation': archiveGeneration, 'content-type': 'application/json',
            'x-mediflow-read-proofs': storedReadProofs(join(dataDir, 'medical.db'), 'entries'), ...headers }, duplex: 'half' } as RequestInit);
    return { req, counts: () => ({ pulls, cancels }) };
}

const encoder = new TextEncoder();
function paddedBytes(body: unknown, size: number) {
    const text = JSON.stringify(body);
    const padding = size - encoder.encode(text).byteLength;
    assert.ok(padding >= 0);
    return encoder.encode(`${text}${' '.repeat(padding)}`);
}

for (const surface of ['web'] as const) {
    for (const operation of ['POST', 'PUT', 'DELETE'] as const) {
        test(`${surface} ${operation} local JSON 4 MiB + 1 byte is 413 with no effects`, async () => {
            const ids = seed(`${surface}-${operation}-budget-over`, operation !== 'POST');
            const before = readBack(ids.patientId, ids.entryId);
            const bytes = paddedBytes(validBody(surface, operation, ids), 4_194_305);
            const fixture = streamedRequest(surface, operation,
                [bytes.subarray(0, 4_194_304), bytes.subarray(4_194_304)]);
            const response = await invoke(surface, operation, ids, {}, undefined, {}, fixture.req);
            assert.equal(response.status, 413);
            assert.deepEqual(fixture.counts(), { pulls: 2, cancels: 1 });
            assert.deepEqual(readBack(ids.patientId, ids.entryId), before);
        });
        test(`${surface} ${operation} denies before body access`, async () => {
            const ids = seed(`${surface}-${operation}-auth-before-body`, operation !== 'POST');
            const before = readBack(ids.patientId, ids.entryId);
            let bodyAccessed = false;
            const previous = state.session;
            if (surface === 'web') state.session = null;
            const poison = {
                get headers() {
                    if (surface === 'web') { bodyAccessed = true; throw new Error('Web denied headers accessed'); }
                    return new Headers();
                },
                get body() { bodyAccessed = true; throw new Error('Denied body accessed'); },
                json() { bodyAccessed = true; throw new Error('Denied JSON parsed'); },
                text() { bodyAccessed = true; throw new Error('Denied text parsed'); },
            } as unknown as Request;
            try {
                const response = await invoke(surface, operation, ids, {}, undefined, {}, poison);
                assert.equal(response.status, 401);
                assert.equal(bodyAccessed, false);
                assert.deepEqual(readBack(ids.patientId, ids.entryId), before);
            } finally { state.session = previous; }
        });
    }
}

test('Web POST admits exactly 4 MiB including a split UTF-8 code point', async () => {
    const ids = seed('web-exact-utf8-budget', false);
    const body = { ...validBody('web', 'POST', ids), type: 'note🩺' };
    const bytes = paddedBytes(body, 4_194_304);
    const emoji = bytes.indexOf(0xf0);
    assert.ok(emoji > 0);
    const fixture = streamedRequest('web', 'POST', [bytes.subarray(0, emoji + 1), bytes.subarray(emoji + 1)]);
    const response = await invoke('web', 'POST', ids, {}, undefined, {}, fixture.req);
    assert.equal(response.status, 201);
    assert.equal(fixture.counts().cancels, 0);
    assert.equal(readBack(ids.patientId, ids.entryId).audit.length, 1);
});

test('declared oversize rejects without pulling, misleading length cannot bypass actual bytes', async () => {
    const ids = seed('web-declared-budget', false);
    const before = readBack(ids.patientId, ids.entryId);
    const valid = paddedBytes(validBody('web', 'POST', ids), 4_194_304);
    const declared = streamedRequest('web', 'POST', [valid], { 'content-length': '4194305' });
    assert.equal((await invoke('web', 'POST', ids, {}, undefined, {}, declared.req)).status, 413);
    assert.deepEqual(declared.counts(), { pulls: 0, cancels: 1 });
    const actual = paddedBytes(validBody('web', 'POST', ids), 4_194_305);
    const misleading = streamedRequest('web', 'POST',
        [actual.subarray(0, 4_194_304), actual.subarray(4_194_304)], { 'content-length': '0' });
    assert.equal((await invoke('web', 'POST', ids, {}, undefined, {}, misleading.req)).status, 413);
    assert.deepEqual(misleading.counts(), { pulls: 2, cancels: 1 });
    assert.deepEqual(readBack(ids.patientId, ids.entryId), before);
});

for (const surface of ['web', 'network'] as const) {
    test(`${surface} POST rejects explicitly blank ID without generating another`, async () => {
        assertRejected(await capture(`${surface}-blank-id`, surface, 'POST',
            { mutateBody: (body) => ({ ...body, id: '  ' }) }), 400);
    });
    for (const version of [0, Number.MAX_SAFE_INTEGER]) {
        test(`${surface} PUT rejects unsafe version ${version}`, async () => {
            assertRejected(await capture(`${surface}-unsafe-version-${version}`, surface, 'PUT',
                { mutateBody: (body) => ({ ...body, version }) }), 400);
        });
    }
    test(`${surface} PUT retains legacy empty-string tombstone clear`, async () => {
        const ids = seed(`${surface}-legacy-empty-clear`, true);
        sql.prepare('UPDATE entries SET deleted_at=?, deletion_reason=? WHERE id=?').run(
            1_767_225_600, 'ENC:synthetic:old-reason', ids.entryId);
        const response = await invoke(surface, 'PUT', ids,
            { version: 3, deletedAt: '', deletionReason: null });
        const after = readBack(ids.patientId, ids.entryId);
        assert.equal(response.status, 200);
        assert.equal((after.entry as Record<string, unknown>).deleted_at, null);
        assert.equal(after.audit.length, 1);
        assert.equal((after.audit[0] as Record<string, unknown>).event_type, 'entry.updated');
    });
}

for (const surface of ['web'] as const) {
    test(`${surface} DELETE invalid tombstone preserves legacy error and state`, async () => {
        const result = await capture(`${surface}-DELETE-invalid-tombstone-compat`, surface, 'DELETE',
            { mutateBody: (body) => ({ ...body, deletedAt: 'not-a-date' }) });
        assertRejected(result, 400);
        assert.deepEqual(await result.response.json(), { error: 'Invalid deletedAt' });
    });
    for (const deletedAt of [null, '']) {
        test(`${surface} DELETE rejects explicit empty tombstone ${String(deletedAt)}`, async () => {
            assertRejected(await capture(`${surface}-DELETE-empty-tombstone-${String(deletedAt)}`, surface, 'DELETE',
                { mutateBody: (body) => ({ ...body, deletedAt }) }), 400);
        });
    }
}

test('network exact replay is denied after parent tombstone, without another audit', async () => {
    const ids = seed('network-replay-parent-deleted', false);
    const body = validBody('network', 'POST', ids);
    const first = await invoke('network', 'POST', ids, body);
    assert.equal(first.status, 201);
    sql.prepare('UPDATE patients SET deleted_at=? WHERE id=?').run(1_767_225_600, ids.patientId);
    const beforeRetry = readBack(ids.patientId, ids.entryId);
    const retry = await invoke('network', 'POST', ids, body);
    assert.equal(retry.status, 404);
    assert.deepEqual(readBack(ids.patientId, ids.entryId), beforeRetry);
});

test('network scope is enforced inside the operation', async () => {
    const ids = seed('network-wrong-scope', true);
    sql.prepare('DELETE FROM patients_to_ambulatories WHERE patient_id=?').run(ids.patientId);
    const before = readBack(ids.patientId, ids.entryId);
    const response = await invoke('network', 'PUT', ids, validBody('network', 'PUT', ids));
    assert.equal(response.status, 404);
    assert.deepEqual(readBack(ids.patientId, ids.entryId), before);
});

test('network host boundary preserves AI, timestamp and sealed-field restrictions', async () => {
    for (const [name, addition, status] of [
        ['ai', { aiSummary: 'synthetic' }, 403],
        ['timestamp', { createdAt: '2026-05-02T09:00:00Z' }, 400],
        ['plaintext', { title: 'plaintext' }, 400],
    ] as const) {
        assertRejected(await capture(`network-boundary-${name}`, 'network', 'POST',
            { mutateBody: (body) => ({ ...body, ...addition }) }), status);
    }
});

test('local and paired sealed metadata are stored as sent', async () => {
    const local = await capture('web-sealed-metadata', 'web', 'POST', {
        mutateBody: (body) => ({ ...body, metadata: SEALED_METADATA, attachments: SEALED_ATTACHMENTS }),
    });
    assertAccepted(local, 201);
    assert.equal((local.after.entry as Record<string, unknown>).metadata, SEALED_METADATA);
    assert.equal((local.after.entry as Record<string, unknown>).attachments, SEALED_ATTACHMENTS);
    const paired = await capture('network-sealed-metadata', 'network', 'POST', {
        mutateBody: (body) => ({ ...body, metadata: SEALED_METADATA }),
    });
    assertAccepted(paired, 201);
    assert.equal((paired.after.entry as Record<string, unknown>).metadata, SEALED_METADATA);
    const metadata = JSON.parse((paired.after.audit[0] as Record<string, unknown>).redacted_metadata as string);
    assert.deepEqual(metadata.flags, ['auth:paired-client', 'paired-client:synthetic-paired', 'scope:ambulatory']);
    assert.equal(JSON.stringify(metadata).includes('bWV0YWRhdGF'), false);
});

for (const surface of ['web', 'network'] as const) {
    for (const state of ['archived', 'deleted', 'missing'] as const) {
        test(`scale ${surface} rejects ${state} after client read at the shared writer`, async () => {
            const ids = seed(`scale-${surface}-${state}`, false);
            const body = { ...validBody(surface, 'POST', ids), type: 'scale' };
            const read = dbServer.select().from(patients).where(eq(patients.id, ids.patientId)).get();
            assert.ok(read && !read.isArchived && !read.deletedAt);
            if (state === 'missing') dbServer.delete(patients).where(eq(patients.id, ids.patientId)).run();
            else dbServer.update(patients).set(state === 'archived' ? { isArchived: true, version: 2 } : { deletedAt: new Date(), version: 2 })
                .where(eq(patients.id, ids.patientId)).run();
            const before = readBack(ids.patientId, ids.entryId);
            const response = await invoke(surface, 'POST', ids, body);
            assert.equal(response.status, surface === 'network' && state === 'missing' ? 404 : 409);
            assert.equal((await response.json()).code, 'SCALE_PATIENT_INACTIVE');
            assert.deepEqual(readBack(ids.patientId, ids.entryId), before);
        });
    }
    test(`scale ${surface} allows unrelated patient version changes and identical retry`, async () => {
        const ids = seed(`scale-${surface}-replay`, false);
        dbServer.update(patients).set({ version: 8 }).where(eq(patients.id, ids.patientId)).run();
        const body = { ...validBody(surface, 'POST', ids), type: 'scale', date: '2026-05-02T09:00:00.456Z' };
        const first = await invoke(surface, 'POST', ids, body);
        assert.equal(first.status, 201);
        const committed = readBack(ids.patientId, ids.entryId);
        assert.equal(committed.audit.length, 1);
        const replay = await invoke(surface, 'POST', ids, body);
        assert.equal(replay.status, 200);
        assert.deepEqual(await replay.json(), { id: ids.entryId, version: 1, idempotent: true });
        assert.deepEqual(readBack(ids.patientId, ids.entryId), committed);
        const conflict = await invoke(surface, 'POST', ids, { ...body, content: 'ENC:Y2hhbmdlZA==:Y2lwaGVy' });
        assert.equal(conflict.status, 409);
        assert.equal((await conflict.json()).code, 'SCALE_IDEMPOTENCY_CONFLICT');
        assert.deepEqual(readBack(ids.patientId, ids.entryId), committed);
    });
}

test('scale lifecycle gate belongs to the writer transaction, not route admission', () => {
    const ids = seed('scale-writer-race', false);
    const { prepareEntryCreate } = load('./entry-write-input.ts') as typeof import('./entry-write-input.ts');
    const { createEntryOperation } = load('./entry-write-operation.ts') as typeof import('./entry-write-operation.ts');
    const prepared = prepareEntryCreate({ ...validBody('web', 'POST', ids), type: 'scale' }, 'web', ids.patientId);
    assert.ok(prepared.ok);
    const result = createEntryOperation({ patientId: ids.patientId, id: prepared.id, values: prepared.values,
        changedFields: prepared.changedFields, mode: 'web',
        audit: { archiveGeneration, actorType: 'user', actorRef: 'synthetic-admin', sourceSurface: 'web', flags: ['synthetic:test'] },
        authorizeCommit: tx => {
            tx.update(patients).set({ isArchived: true }).where(eq(patients.id, ids.patientId)).run();
            return null;
        } });
    assert.equal(result.status, 409);
    assert.equal(result.value.code, 'SCALE_PATIENT_INACTIVE');
    assert.equal(readBack(ids.patientId, ids.entryId).entry, null);
    assert.equal(readBack(ids.patientId, ids.entryId).audit.length, 0);
});


test('Web scale facade replays the same encrypted request after a lost committed response', async t => {
    const { prepareScaleCreate } = load('./scale-entry-client.ts') as typeof import('./scale-entry-client.ts');
    const { db } = load('./db.ts') as typeof import('./db.ts');
    const { generateMasterKey } = load('./security/security.ts') as typeof import('./security/security.ts');
    const ids = seed('web-scale-lost-reply', false);
    const bodies: string[] = [];
    db.setKey(await generateMasterKey());
    t.mock.method(globalThis, 'fetch', async (_url: unknown, options: RequestInit) => {
        bodies.push(options.body as string);
        const response = await invoke('web', 'POST', ids, JSON.parse(options.body as string));
        if (bodies.length === 1) { assert.equal(response.status, 201); throw new Error('Synthetic lost response after commit'); }
        return response;
    });
    try {
        const prepared = await prepareScaleCreate({ id: ids.entryId, patientId: ids.patientId,
            type: 'scale', title: 'ADL', content: 'Synthetic score 0/6', metadata: { score: 0 },
            date: new Date('2026-05-02T09:00:00.456Z'), createdAt: new Date(), updatedAt: new Date() }, () => true);
        await assert.rejects(prepared.submit(), /lost response/);
        const receipt = await prepared.submit();
        assert.deepEqual(receipt, { id: ids.entryId, alreadyRegistered: true });
        assert.equal(bodies[0], bodies[1]);
        const after = readBack(ids.patientId, ids.entryId);
        assert.equal(after.allPatientEntries.length, 1);
        assert.equal(after.audit.length, 1);
        db.setKey(null);
        await assert.rejects(prepared.submit(), /non confermata/);
        assert.equal(bodies.length, 2);
    } finally { db.setKey(null); }
});


test('scale writer refuses a payload targeting another patient', () => {
    const ids = seed('scale-writer-wrong-patient', false);
    const other = seed('scale-writer-wrong-target', false, false, true);
    const { prepareEntryCreate } = load('./entry-write-input.ts') as typeof import('./entry-write-input.ts');
    const { createEntryOperation } = load('./entry-write-operation.ts') as typeof import('./entry-write-operation.ts');
    const prepared = prepareEntryCreate({ ...validBody('web', 'POST', ids), type: 'scale' }, 'web', other.patientId);
    assert.ok(prepared.ok);
    const result = createEntryOperation({ patientId: ids.patientId, id: prepared.id, values: prepared.values,
        changedFields: prepared.changedFields, mode: 'web',
        audit: { archiveGeneration, actorType: 'user', actorRef: 'synthetic-admin', sourceSurface: 'web', flags: ['synthetic:test'] } });
    assert.equal(result.status, 409);
    assert.equal(result.value.code, 'SCALE_IDEMPOTENCY_CONFLICT');
    assert.equal(readBack(other.patientId, ids.entryId).entry, null);
    assert.equal(readBack(other.patientId, ids.entryId).audit.length, 0);
});


test('paired scale denial does not distinguish missing and out-of-scope patient identities', async () => {
    const ids = seed('scale-no-disclosure', false);
    dbServer.delete(patientsToAmbulatories).where(eq(patientsToAmbulatories.patientId, ids.patientId)).run();
    const body = { ...validBody('network', 'POST', ids), type: 'scale' };
    const scopedOut = await invoke('network', 'POST', ids, body);
    dbServer.delete(patients).where(eq(patients.id, ids.patientId)).run();
    const missing = await invoke('network', 'POST', ids, body);
    assert.equal(scopedOut.status, 404);
    assert.equal(missing.status, 404);
    assert.deepEqual(await scopedOut.json(), await missing.json());
});


for (const surface of ['web', 'network'] as const) {
    for (const state of ['archived', 'deleted'] as const) {
        test(`scale ${surface} cannot update an existing result under ${state} patient`, async () => {
            const ids = seed(`scale-update-${surface}-${state}`, true);
            dbServer.update(entries).set({ type: 'scale' }).where(eq(entries.id, ids.entryId)).run();
            dbServer.update(patients).set(state === 'archived' ? { isArchived: true } : { deletedAt: new Date() })
                .where(eq(patients.id, ids.patientId)).run();
            const before = readBack(ids.patientId, ids.entryId);
            const response = await invoke(surface, 'PUT', ids, validBody(surface, 'PUT', ids));
            assert.equal(response.status, 409);
            assert.equal((await response.json()).code, 'SCALE_PATIENT_INACTIVE');
            assert.deepEqual(readBack(ids.patientId, ids.entryId), before);
        });
    }
}


test('scale request cannot cross session retirement during encryption', async t => {
    const { db } = load('./db.ts') as typeof import('./db.ts');
    const { prepareScaleCreate } = load('./scale-entry-client.ts') as typeof import('./scale-entry-client.ts');
    const { generateMasterKey } = load('./security/security.ts') as typeof import('./security/security.ts');
    const key = await generateMasterKey();
    db.setKey(key);
    let requests = 0;
    t.mock.method(globalThis, 'fetch', async () => { requests++; throw new Error('Unexpected request'); });
    const encrypt = db.entries.prepareWritePayload.bind(db.entries);
    t.mock.method(db.entries, 'prepareWritePayload', async (item: Partial<import('./db').ClinicalEntry>) => {
        const encrypted = await encrypt(item);
        db.setKey(key);
        return encrypted;
    });
    try {
        await assert.rejects(prepareScaleCreate({ id: 'synthetic-retired-scale', patientId: 'synthetic-patient',
            type: 'scale', title: 'ADL', content: 'Synthetic score', date: new Date(), createdAt: new Date(), updatedAt: new Date() }, () => true), /non confermata/);
        assert.equal(requests, 0);
    } finally { db.setKey(null); }
});

test('scale committed response from a retired session cannot publish success or retry', async t => {
    const { db } = load('./db.ts') as typeof import('./db.ts');
    const { prepareScaleCreate } = load('./scale-entry-client.ts') as typeof import('./scale-entry-client.ts');
    const { generateMasterKey } = load('./security/security.ts') as typeof import('./security/security.ts');
    const ids = seed('scale-retired-reply', false);
    const key = await generateMasterKey();
    db.setKey(key);
    let requests = 0;
    t.mock.method(globalThis, 'fetch', async (_url: unknown, options: RequestInit) => {
        requests++;
        const response = await invoke('web', 'POST', ids, JSON.parse(options.body as string));
        assert.equal(response.status, 201);
        db.setKey(key);
        return response;
    });
    try {
        const prepared = await prepareScaleCreate({ id: ids.entryId, patientId: ids.patientId,
            type: 'scale', title: 'ADL', content: 'Synthetic score', date: new Date(), createdAt: new Date(), updatedAt: new Date() }, () => true);
        await assert.rejects(prepared.submit(), /non confermata/);
        await assert.rejects(prepared.submit(), /non confermata/);
        assert.equal(requests, 1);
        const after = readBack(ids.patientId, ids.entryId);
        assert.equal(after.allPatientEntries.length, 1);
        assert.equal(after.audit.length, 1);
    } finally { db.setKey(null); }
});

for (const surface of ['web', 'network'] as const) {
    test(`${surface} registra il nome del profilo autenticato e conserva lo snapshot dopo una modifica`, async () => {
        dbServer.update(users).set({ displayName: 'Ada Sintetica' }).where(eq(users.id, 'synthetic-admin')).run();
        const result = await capture(`autore-${surface}`, surface, 'POST');
        assertAccepted(result, 201);
        const row = result.after.allPatientEntries[0] as Record<string, unknown>;
        assert.equal(row.recorded_by, 'Ada Sintetica');
        dbServer.update(users).set({ displayName: 'Nome successivo' }).where(eq(users.id, 'synthetic-admin')).run();
        if (surface === 'network') {
            const retry = await invoke(surface, 'POST', result.ids, validBody(surface, 'POST', result.ids));
            assert.equal(retry.status, 200);
            assert.equal((readBack(result.ids.patientId, result.ids.entryId).allPatientEntries[0] as Record<string, unknown>).recorded_by, 'Ada Sintetica');
        }
        const updated = await invoke(surface, 'PUT', result.ids, { version: 1, content: 'ENC:bmV3:Y29udGVudA==' });
        assert.equal(updated.status, 200);
        assert.equal((readBack(result.ids.patientId, result.ids.entryId).allPatientEntries[0] as Record<string, unknown>).recorded_by, 'Ada Sintetica');
        const response = surface === 'web' ? await webCreate.GET(request('GET', undefined, surface))
            : await networkItem.GET(state.networkContext!.request, { params: Promise.resolve({ id: result.ids.patientId, entryId: result.ids.entryId }) });
        assert.equal(response.status, 200);
        const dto = await response.json();
        assert.equal((Array.isArray(dto) ? dto.find((entry: { id: string }) => entry.id === result.ids.entryId) : dto).recordedBy, 'Ada Sintetica');
    });
    for (const operation of ['POST', 'PUT'] as const) test(`${surface} ${operation} rifiuta l'autore inviato dal client senza scritture`, async () => {
        assertRejected(await capture(`autore-falso-${surface}`, surface, operation, {
            mutateBody: body => ({ ...body, recordedBy: 'Medico inventato dal client' }),
        }), 400);
    });
}

test('profilo senza displayName usa lo username corrente, lo storico resta senza autore', async () => {
    dbServer.update(users).set({ displayName: null }).where(eq(users.id, 'synthetic-admin')).run();
    const created = await capture('autore-username', 'web', 'POST');
    assertAccepted(created, 201);
    const user = dbServer.select().from(users).where(eq(users.id, 'synthetic-admin')).get()!;
    assert.equal((created.after.allPatientEntries[0] as Record<string, unknown>).recorded_by, user.username);
    const historical = seed('autore-storico', true);
    const listed = await (await webCreate.GET(request('GET', undefined, 'web'))).json() as { id: string; recordedBy: string | null }[];
    assert.equal(listed.find(entry => entry.id === historical.entryId)?.recordedBy, null);
});

const DIARY_SEALED_FIELDS = ['title', 'content', 'metadata', 'attachments', 'deletionReason'] as const;
const UNSEALED_VALUES = [
    ['plaintext', 'Nota sintetica in chiaro'],
    ['prefix-only', 'ENC:malformed'],
    ['single-segment', 'ENC:dGl0bGU='],
    ['json-object', { synthetic: true }],
] as const;

for (const operation of ['POST', 'PUT'] as const) {
    for (const field of DIARY_SEALED_FIELDS.filter(name => operation === 'PUT' || name !== 'deletionReason')) {
        for (const [label, value] of UNSEALED_VALUES) {
            if (typeof value === 'object' && (field === 'title' || field === 'content' || field === 'deletionReason')) continue;
            test(`web ${operation} rejects ${label} ${field} without touching version or audit`, async () => {
                const result = await capture(`web-${operation}-unsealed-${field}-${label}`, 'web', operation,
                    { mutateBody: (body) => ({ ...body, [field]: value }) });
                assertRejected(result, 422);
                assert.deepEqual(await result.response.json(),
                    { error: `Field ${field} must be sealed with ENC:`, code: 'ENCRYPTED_FIELD_REQUIRED' });
            });
        }
    }
}

test('web POST accepts absent and null optional sealed fields', async () => {
    const result = await capture('web-POST-optional-absent', 'web', 'POST', {
        mutateBody: ({ title: _title, ...body }) => ({ ...body, metadata: null, attachments: null }) });
    assertAccepted(result, 201);
    const row = result.after.entry as Record<string, unknown>;
    assert.equal(row.metadata, null);
    assert.equal(row.attachments, null);
});

test('web PUT clears optional sealed fields with null', async () => {
    const result = await capture('web-PUT-optional-null', 'web', 'PUT',
        { body: { version: 3, metadata: null, attachments: null } });
    assertAccepted(result, 200);
    assert.equal((result.after.entry as Record<string, unknown>).metadata, null);
    assert.equal((result.after.entry as Record<string, unknown>).version, 4);
});

test('web PUT keeps historical plaintext untouched and refuses to write new plaintext over it', async () => {
    const ids = seed('web-historical-plaintext', true);
    sql.prepare('UPDATE entries SET title=?, content=? WHERE id=?')
        .run('Titolo storico sintetico', 'Nota storica sintetica', ids.entryId);
    const before = readBack(ids.patientId, ids.entryId);
    const refused = await invoke('web', 'PUT', ids, { version: 3, content: 'Nota storica sintetica modificata' });
    assert.equal(refused.status, 422);
    assert.deepEqual(readBack(ids.patientId, ids.entryId), before);
    const dated = await invoke('web', 'PUT', ids, { version: 3, date: '2026-06-01T09:00:00.000Z' });
    assert.equal(dated.status, 200);
    const after = readBack(ids.patientId, ids.entryId);
    assert.equal((after.entry as Record<string, unknown>).title, 'Titolo storico sintetico');
    assert.equal((after.entry as Record<string, unknown>).content, 'Nota storica sintetica');
    assert.equal((after.entry as Record<string, unknown>).version, 4);
    assert.equal(after.audit.length, 1);
});

test('web client creates, edits and rereads a sealed diary note through the routes', async t => {
    const { db } = load('./db.ts') as typeof import('./db.ts');
    const { generateMasterKey } = load('./security/security.ts') as typeof import('./security/security.ts');
    const ids = seed('web-client-roundtrip', false);
    const bodies: Record<string, unknown>[] = [];
    t.mock.method(globalThis, 'fetch', async (url: string, options: RequestInit = {}) => {
        const method = options.method ?? 'GET';
        const req = new Request(new URL(url, 'http://127.0.0.1/'), { method,
            headers: { 'x-mediflow-archive-generation': archiveGeneration, 'content-type': 'application/json',
                'x-mediflow-read-proofs': storedReadProofs(join(dataDir, 'medical.db'), 'entries') },
            ...(method === 'GET' ? {} : { body: options.body as string }) });
        if (method !== 'GET') bodies.push(JSON.parse(options.body as string));
        if (method === 'GET') return webCreate.GET(req);
        if (method === 'POST') return webCreate.POST(req);
        return webItem.PUT(req, { params: Promise.resolve({ id: url.split('/').pop()! }) });
    });
    db.setKey(await generateMasterKey());
    try {
        const date = new Date('2026-05-02T09:00:00.000Z');
        await db.entries.add({ id: ids.entryId, patientId: ids.patientId, type: 'note', title: 'Controllo sintetico',
            content: 'Nota sintetica protetta', metadata: { authorName: 'Medico sintetico' }, attachments: ['allegato-sintetico'],
            date, createdAt: date, updatedAt: date });
        const read = () => db.entries.query({ patientId: ids.patientId }).toArray();
        const [created] = await read();
        assert.equal(created.title, 'Controllo sintetico');
        assert.equal(created.content, 'Nota sintetica protetta');
        assert.deepEqual(created.metadata, { authorName: 'Medico sintetico' });
        assert.deepEqual(created.attachments, ['allegato-sintetico']);
        await db.entries.update(ids.entryId, { version: created.version, content: 'Nota sintetica protetta e modificata' });
        const [edited] = await read();
        assert.equal(edited.content, 'Nota sintetica protetta e modificata');
        assert.equal(edited.title, 'Controllo sintetico');
        assert.equal(edited.version, 2);
        const stored = readBack(ids.patientId, ids.entryId);
        for (const field of ['title', 'content', 'metadata', 'attachments']) {
            assert.match(String((stored.entry as Record<string, unknown>)[field]), /^ENC:[A-Za-z0-9+/]+={0,2}:[A-Za-z0-9+/]+={0,2}$/);
        }
        assert.deepEqual(stored.audit.map(event => (event as Record<string, unknown>).event_type), ['entry.created', 'entry.updated']);
        assert.equal(JSON.stringify(bodies).includes('Nota sintetica protetta'), false);
    } finally { db.setKey(null); }
});


test('two corrections read back in order and share the identity and time of the required audit', async () => {
    const ids = seed('history', true);
    const other = seed('not-the-parent', true);
    const key = await generateMasterKey();
    const plaintext = ['Testo sintetico prima', 'Testo sintetico rettificato', 'Testo sintetico attuale'];
    const ciphertext = await Promise.all(plaintext.map(async text => {
        const { iv, data } = await encryptData(text, key);
        return `ENC:${iv}:${data}`;
    }));
    sql.prepare('UPDATE entries SET content=? WHERE id=?').run(ciphertext[0], ids.entryId);
    dbServer.update(users).set({ displayName: 'Medico Sintetico' }).where(eq(users.id, 'synthetic-admin')).run();
    assert.equal(readEntryRevisionPage(ids.patientId, ids.entryId, 0, archiveGeneration)?.availableSince, null);
    assert.equal((await invoke('web', 'PUT', ids, { version: 3, content: ciphertext[1] })).status, 200);
    const first = readBack(ids.patientId, ids.entryId);
    assert.equal((await invoke('web', 'PUT', ids, { version: 3, content: ciphertext[1] })).status, 409);
    assert.deepEqual(readBack(ids.patientId, ids.entryId), first);

    sql.exec('CREATE TRIGGER synthetic_revision_failure BEFORE INSERT ON entry_revisions BEGIN SELECT RAISE(IGNORE); END');
    try {
        assert.equal((await invoke('web', 'PUT', ids, { version: 4, content: ciphertext[2] })).status, 500);
        assert.deepEqual(readBack(ids.patientId, ids.entryId), first);
    } finally { sql.exec('DROP TRIGGER synthetic_revision_failure'); }

    assert.equal((await invoke('web', 'PUT', ids, { version: 4, content: ciphertext[2] })).status, 200);
    const last = readBack(ids.patientId, ids.entryId);
    assert.deepEqual(last.revisions.map(row => (row as Record<string, unknown>).event_id),
        last.audit.map(row => (row as Record<string, unknown>).event_id));
    assert.deepEqual(last.revisions.map(row => (row as Record<string, unknown>).corrected_at),
        last.audit.map(row => (row as Record<string, unknown>).occurred_at));

    const params = Promise.resolve({ id: ids.patientId, entryId: ids.entryId });
    const requestUrl = `http://127.0.0.1/api/patients/${ids.patientId}/entry-revisions/${ids.entryId}`;
    assert.equal((await historyRoute.GET(new Request(requestUrl), { params })).status, 404);
    const admitted = await syntheticLoopbackRequest(requestUrl);
    const webResponse = await historyRoute.GET(admitted, { params });
    assert.equal(webResponse.status, 200);
    const webPage = await webResponse.json();
    assert.deepEqual(webPage.revisions.map((row: { version: number }) => row.version), [3, 4]);
    assert.equal(webPage.availableSince, webPage.revisions[0].correctedAt);
    assert.equal(webPage.revisions[0].correctedBy, 'Medico Sintetico');
    assert.equal(webPage.currentVersion, 5);
    assert.equal(readEntryRevisionPage(other.patientId, ids.entryId, 0, archiveGeneration), null);
    assert.equal(readEntryRevisionPage(ids.patientId, ids.entryId, 0, archiveGeneration, 'a-different-ambulatory'), null);

    const native = await nativeHistoryRoute.GET(admitted, { params });
    assert.equal(native.status, 200);
    assert.deepEqual(await native.json(), webPage);

    const protectedTexts = [...webPage.revisions.map((row: { content: string }) => row.content),
        (last.entry as { content: string }).content];
    assert.deepEqual(await Promise.all(protectedTexts.map(sealed => {
        const [, iv, data] = sealed.split(':');
        return decryptData(data, iv, key);
    })), plaintext);
    assert.equal((await invoke('web', 'DELETE', ids, { version: 5, deletionReason: 'ENC:Test:Test' })).status, 200);
    assert.equal(readEntryRevisionPage(ids.patientId, ids.entryId, 0, archiveGeneration), null);
    assert.equal((await invoke('web', 'PUT', ids, { version: 6, deletedAt: null })).status, 200);
    assert.deepEqual(readEntryRevisionPage(ids.patientId, ids.entryId, 0, archiveGeneration)?.revisions, webPage.revisions);
    sql.pragma('foreign_keys=ON');
    sql.prepare('DELETE FROM entries WHERE id=?').run(ids.entryId);
    assert.equal(readBack(ids.patientId, ids.entryId).revisions.length, 0);
});

for (const surface of ['web', 'network'] as const) {
    test(`${surface} protects the authoritative legacy title and text before the first correction`, async () => {
        const ids = seed(`legacy-history-${surface}`, true);
        const legacy = { title: 'Titolo precedente — prova', content: 'Testo sintetico precedente é.\n\nUltima riga.' };
        sql.prepare('UPDATE entries SET title=?, content=?, recorded_by=NULL WHERE id=?')
            .run(legacy.title, legacy.content, ids.entryId);
        const before = readBack(ids.patientId, ids.entryId);
        const key = await generateMasterKey();
        const binding = { ...ids, version: 3 };
        const protection = await prepareLegacyRevisionProtection(binding, key);
        const { iv, data: encrypted } = await encryptData('Nuovo testo sintetico', key);
        const change = { version: 3, content: `ENC:${iv}:${encrypted}` };
        for (const rejected of [change, { ...change, legacyRevisionProtection: { ...protection, version: 2 } },
            { ...change, legacyRevisionProtection: { ...protection, patientId: 'un-altro-paziente' } },
            { ...change, legacyRevisionProtection: { ...protection, entryId: 'altra-nota' } },
            { ...change, legacyRevisionProtection: { ...protection, wrappedKey: 'non disponibile' } }]) {
            const admitted = syntheticLoopbackRequest(request('PUT', rejected, surface));
            const response = await invoke(surface, 'PUT', ids, rejected, undefined, {}, admitted);
            assert.equal(response.status, 409);
            assert.equal((await response.json()).code, LEGACY_REVISION_REQUIRED);
            assert.deepEqual(readBack(ids.patientId, ids.entryId), before);
        }
        const update = { ...change, legacyRevisionProtection: protection };
        assert.equal((await invoke(surface, 'PUT', ids, update)).status, 409);
        assert.deepEqual(readBack(ids.patientId, ids.entryId), before);
        const commit = () => invoke(surface, 'PUT', ids, update, undefined, {},
            syntheticLoopbackRequest(request('PUT', update, surface)));
        sql.exec("CREATE TRIGGER synthetic_legacy_rollback BEFORE INSERT ON entry_revisions BEGIN SELECT RAISE(IGNORE); END");
        try {
            assert.equal((await commit()).status, 500);
            assert.deepEqual(readBack(ids.patientId, ids.entryId), before);
        } finally { sql.exec('DROP TRIGGER synthetic_legacy_rollback'); }
        assert.equal((await commit()).status, 200);
        const saved = readBack(ids.patientId, ids.entryId);
        assert.equal((saved.entry as { recorded_by: unknown }).recorded_by, null);
        assert.equal(saved.audit.length, 1);
        assert.equal(saved.revisions.length, 1);
        const revision = readEntryRevisionPage(ids.patientId, ids.entryId, 0, archiveGeneration)?.revisions[0];
        assert.ok(revision?.title && revision?.content);
        for (const field of ['title', 'content'] as const) {
            const sealed: string = revision[field]!;
            assert.match(sealed, /^ENCD1:/);
            assert.ok(!sealed.includes(legacy[field]) && !sealed.includes(protection.key));
            assert.equal(await openLegacyDiaryRevision(sealed, binding, field, key), legacy[field]);
            await assert.rejects(openLegacyDiaryRevision(sealed, { ...binding, version: 4 }, field, key));
            await assert.rejects(openLegacyDiaryRevision(sealed, { ...binding, patientId: 'un-altro-paziente' }, field, key));
        }
        assert.equal((await commit()).status, 409);
        assert.deepEqual(readBack(ids.patientId, ids.entryId), saved);
    });
}

for (const surface of ['web', 'network'] as const) {
    test(`${surface} conserva i metadati cifrati della valutazione alla modifica del titolo`, async () => {
        const ids = seed(`${surface}-assessment`, true);
        sql.prepare('UPDATE entries SET metadata=? WHERE id=?').run(SEALED_METADATA, ids.entryId);
        const response = await invoke(surface, 'PUT', ids, validBody(surface, 'PUT', ids));
        assert.equal(response.status, 200);
        const { entry } = readBack(ids.patientId, ids.entryId);
        assert.ok(isRecord(entry));
        assert.equal(entry.metadata, SEALED_METADATA);
    });
}

for (const surface of ['web', 'network'] as const) {
    test(`${surface} non può creare, correggere o ritirare una decisione diagnostica`, async () => {
        const ids = seed(surface + '-decision', false);
        ids.entryId = 'dx1.' + crypto.randomUUID() + '.00000001.adozione.' + crypto.randomUUID();
        const before = readBack(ids.patientId, ids.entryId);
        assert.equal((await invoke(surface, 'POST', ids, validBody(surface, 'POST', ids))).status, 409);
        assert.deepEqual(readBack(ids.patientId, ids.entryId), before);
        sql.prepare("INSERT INTO entries (id,patient_id,type,title,content,date,version) VALUES (?,?,'note','Sintetica','Testo',1,3)").run(ids.entryId, ids.patientId);
        const saved = readBack(ids.patientId, ids.entryId);
        for (const operation of surface === 'web' ? ['PUT', 'DELETE'] as const : ['PUT'] as const) {
            assert.equal((await invoke(surface, operation, ids, validBody(surface, operation, ids))).status, 409);
            assert.deepEqual(readBack(ids.patientId, ids.entryId), saved);
        }
    });
}
