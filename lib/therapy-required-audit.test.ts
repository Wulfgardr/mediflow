import { auditInsertFaults } from './test-fixtures/audit-insert-faults';
import type { NetworkWriteContext } from './network-write-context';
import { bindSyntheticArchiveSessions } from './security/web-auth-lifecycle-owner-test-fixture';
/* synthetic real-SQLite candidate oracle for required therapy audit and eight route contracts. */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import test from 'node:test';
import Database from 'better-sqlite3';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { createTherapyStatusConfirmation, createTherapyStatusWriteJournal, type StatusTherapy } from './therapy-status-confirmation';
import { db as clientDb, ApiConflictError, ApiWriteRejectedError } from './db';
import { generateMasterKey } from './security/security';

const load = createRequire(import.meta.url);
const dataDir = mkdtempSync(join(tmpdir(), 'mediflow-c05-therapy-synthetic-'));
process.env.MEDIFLOW_DATA_DIR = dataDir;
process.env.MEDIFLOW_LOCAL_API_TOKEN = 'c05-therapy-synthetic-token';
const state = { session: { id: 'synthetic-web', userId: 'synthetic-admin', role: 'admin', authChannel: 'web' } as Record<string, unknown> | null,
    scopeAmbulatoryId: 'c05-therapy-a', networkAuthority: null as NetworkWriteContext | null };
const stateKey = Symbol.for(`c05-therapy-seam-${dataDir}`);
(globalThis as unknown as Record<symbol, typeof state>)[stateKey] = state;
function seam(name: string, source: string) {
    const path = join(dataDir, name);
    writeFileSync(path, source, { mode: 0o600 });
    return pathToFileURL(path).href;
}
const auth = seam('auth.cjs', `const state=globalThis[Symbol.for(${JSON.stringify(`c05-therapy-seam-${dataDir}`)})];
exports.requireSession=async()=>state.session;
exports.unauthorizedResponse=()=>Response.json({error:'Unauthorized'},{status:401});
exports.forbiddenResponse=()=>Response.json({error:'Forbidden'},{status:403});`);
const token = seam('token.cjs', `exports.requireLocalApiToken=(request)=>request.headers.get('authorization')==='Bearer c05-therapy-synthetic-token'?null:Response.json({error:'Unauthorized'},{status:401});
exports.hasValidLocalApiToken=(request)=>request.headers.get('authorization')==='Bearer c05-therapy-synthetic-token';`);
const network = seam('network.cjs', `const state=globalThis[Symbol.for(${JSON.stringify(`c05-therapy-seam-${dataDir}`)})];
exports.requireNetworkWriteContext=async(request)=>({ok:true,context:{...state.networkAuthority,request,scopeAmbulatoryId:state.scopeAmbulatoryId}});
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
const { dbServer, openDbServer } = load('./db-server.ts') as typeof import('../lib/db-server.ts');
const archiveGeneration = bindSyntheticArchiveSessions('synthetic-web', 'synthetic-local', 'synthetic-native');
openDbServer();
const { ambulatories, patients, patientsToAmbulatories, therapies, attachments, entries } = load('./schema.ts') as typeof import('../lib/schema.ts');
const { installNetworkPatientCookieFixture, syntheticNetworkPatientAuthority } = load('./network-patient-authority-test-fixture.ts') as typeof import('./network-patient-authority-test-fixture');
const networkCookies = { cookies: new Map<string, string>() };
const cleanupCookies = installNetworkPatientCookieFixture(dataDir, networkCookies);
const networkAuthority = syntheticNetworkPatientAuthority(dbServer, state.scopeAmbulatoryId, { userId: 'synthetic-admin', clientId: 'synthetic-paired' });
networkAuthority.pairedClient.grantedCapabilities.push('network.replica.write-therapies');
state.networkAuthority = networkAuthority;
const { NETWORK_PAIRING_STATE_KEY, serializeNetworkPairingState } = load('./network-pairing-model.ts') as typeof import('./network-pairing-model');
const pairingState = { ...JSON.parse(serializeNetworkPairingState({ clients: [networkAuthority.pairedClient], intents: [] })), archiveGeneration };
dbServer.$client.prepare('UPDATE settings SET value=? WHERE key=?').run(JSON.stringify(pairingState), NETWORK_PAIRING_STATE_KEY);
const webCreate = load('../app/api/therapies/route.ts') as typeof import('../app/api/therapies/route.ts');
const webItem = load('../app/api/therapies/[id]/route.ts') as typeof import('../app/api/therapies/[id]/route.ts');
const networkCreate = load('../app/api/v1/network/patients/[id]/therapies/route.ts') as typeof import('../app/api/v1/network/patients/[id]/therapies/route.ts');
const networkItem = load('../app/api/v1/network/patients/[id]/therapies/[therapyId]/route.ts') as typeof import('../app/api/v1/network/patients/[id]/therapies/[therapyId]/route.ts');
const sql = new Database(join(dataDir, 'medical.db'));
let serial = 0;
const nextId = (name: string) => `c05-therapy-${++serial}-${name}`;

test.after(() => {
    sql.close(); dbServer.$client.close(); hooks.deregister(); cleanupCookies();
    delete (globalThis as unknown as Record<symbol, typeof state>)[stateKey];
    rmSync(dataDir, { recursive: true, force: true });
});

function seed(name: string, withTherapy: boolean, deleted = false, archived = false) {
    const patientId = nextId(`${name}-patient`);
    const therapyId = nextId(`${name}-therapy`);
    dbServer.insert(ambulatories).values({ id: 'c05-therapy-a', name: 'Synthetic therapy ambulatory', type: 'live' }).onConflictDoNothing().run();
    dbServer.insert(ambulatories).values({ id: 'c05-therapy-other', name: 'Synthetic other ambulatory', type: 'live' }).onConflictDoNothing().run();
    dbServer.insert(patients).values({ id: patientId, firstName: 'Synthetic', lastName: 'Patient',
        taxCode: `SYN${serial}`, deletedAt: deleted ? new Date('2026-01-01T00:00:00Z') : null,
        notes: 'ENC:synthetic:patient', isArchived: archived }).run();
    dbServer.insert(patientsToAmbulatories).values({ patientId, ambulatoryId: 'c05-therapy-a' }).run();
    if (withTherapy) dbServer.insert(therapies).values({ id: therapyId, patientId,
        drugName: 'ENC:synthetic:drug', dosage: 'ENC:synthetic:dose', status: 'active',
        motivation: 'ENC:synthetic:motivation', startDate: new Date('2026-01-01T00:00:00Z'),
        version: 3, diagnosisCode: 'ENC:synthetic:code' }).run();
    return { patientId, therapyId };
}

function readBack(patientId: string, therapyId: string) {
    const fresh = new Database(join(dataDir, 'medical.db'), { readonly: true });
    try {
        return {
            therapy: fresh.prepare('SELECT * FROM therapies WHERE id=?').get(therapyId) ?? null,
            allPatientTherapies: fresh.prepare('SELECT * FROM therapies WHERE patient_id=? ORDER BY id').all(patientId),
            patient: fresh.prepare('SELECT * FROM patients WHERE id=?').get(patientId) ?? null,
            membership: fresh.prepare('SELECT * FROM patients_to_ambulatories WHERE patient_id=? ORDER BY ambulatory_id').all(patientId),
            audit: fresh.prepare("SELECT * FROM audit_events WHERE subject_type='therapy' AND (subject_ref=? OR subject_ref IN (SELECT id FROM therapies WHERE patient_id=?)) ORDER BY rowid").all(therapyId, patientId),
            auditAll: fresh.prepare("SELECT * FROM audit_events WHERE subject_type='therapy' ORDER BY rowid").all(),
        };
    } finally { fresh.close(); }
}

type Surface = 'web' | 'network';
type Operation = 'POST' | 'PUT' | 'DELETE';
function request(method: Operation, body: unknown, surface: Surface, raw?: string, headers: Record<string,string> = {}) {
    return new Request('http://127.0.0.1/api/therapies', { method,
        headers: { 'x-mediflow-archive-generation': archiveGeneration, 'content-type': 'application/json', ...(surface === 'web' ? {} : { authorization: 'Bearer c05-therapy-synthetic-token' }), ...headers },
        body: raw ?? JSON.stringify(body),
    });
}
async function invoke(surface: Surface, operation: Operation, ids: { patientId: string; therapyId: string }, body: unknown,
    raw?: string, headers: Record<string,string> = {}, suppliedRequest?: Request) {
    const req = suppliedRequest ?? request(operation, body, surface, raw, headers);
    if (surface === 'network') {
        networkCookies.cookies.set('ambulatory_id', state.scopeAmbulatoryId);
        for (const [key, value] of networkAuthority.request.headers) req.headers.set(key, value);
    }
    if (surface === 'web') return operation === 'POST' ? webCreate.POST(req)
        : operation === 'PUT' ? webItem.PUT(req, { params: Promise.resolve({ id: ids.therapyId }) })
            : webItem.DELETE(req, { params: Promise.resolve({ id: ids.therapyId }) });
    return operation === 'POST' ? networkCreate.POST(req, { params: Promise.resolve({ id: ids.patientId }) })
        : networkItem.PUT(req, { params: Promise.resolve({ id: ids.patientId, therapyId: ids.therapyId }) });
}
function validBody(surface: Surface, operation: Operation, ids: { patientId: string; therapyId: string }) {
    if (operation === 'POST') return { id: ids.therapyId, ...(surface === 'web' ? { patientId: ids.patientId } : {}),
        drugName: 'ENC:synthetic:drug', dosage: 'ENC:synthetic:dose', motivation: 'ENC:synthetic:motivation',
        startDate: '2026-05-02T09:00:00.000Z' };
    if (operation === 'DELETE') return { version: 3, deletionReason: 'ENC:synthetic:reason' };
    return { version: 3, dosage: 'ENC:synthetic:new-dose' };
}
async function capture(name: string, surface: Surface, operation: Operation, options: {
    body?: unknown; raw?: string; deletedPatient?: boolean; archivedPatient?: boolean;
    routePatientId?: string; change?: (body: Record<string,unknown>) => unknown;
    headers?: Record<string,string>; wrongScope?: boolean; seedTherapy?: boolean; deletedTherapy?: boolean; missingParent?: boolean;
} = {}) {
    const ids = seed(name, options.seedTherapy ?? operation !== 'POST', options.deletedPatient, options.archivedPatient);
    if (options.missingParent) {
        sql.pragma('foreign_keys = OFF');
        try { sql.prepare('DELETE FROM patients WHERE id=?').run(ids.patientId); }
        finally { sql.pragma('foreign_keys = ON'); }
    }
    if (options.deletedTherapy) sql.prepare('UPDATE therapies SET deleted_at=?, deletion_reason=? WHERE id=?')
        .run(1_767_225_600, 'ENC:synthetic:old-reason', ids.therapyId);
    const before = readBack(ids.patientId, ids.therapyId);
    const routeIds = { ...ids, patientId: options.routePatientId ?? ids.patientId };
    const body = options.body !== undefined ? options.body : options.change?.(validBody(surface, operation, ids)) ?? validBody(surface, operation, ids);
    const priorScope = state.scopeAmbulatoryId;
    if (options.wrongScope) state.scopeAmbulatoryId = 'c05-therapy-other';
    let response: Response;
    try { response = await invoke(surface, operation, routeIds, body, options.raw, options.headers); }
    finally { state.scopeAmbulatoryId = priorScope; }
    const text = await response.text();
    let json: unknown;
    try { json = JSON.parse(text); } catch { json = { unparsed: text }; }
    const after = readBack(ids.patientId, ids.therapyId);
    const result = { name, surface, operation, status: response.status, json,
        changed: JSON.stringify(after) !== JSON.stringify(before),
        therapyChanged: JSON.stringify(after.allPatientTherapies) !== JSON.stringify(before.allPatientTherapies),
        auditDelta: after.auditAll.length - before.auditAll.length, before, after };
    return { ...result, ids };
}

test('paired therapy creates are persisted in the chart in which each draft was written', async () => {
    const a = seed('switch-chart-a', false);
    const b = seed('switch-chart-b', false);
    const draftA = { drugName: 'Farmaco sintetico A', dosage: 'Posologia sintetica A' };
    const draftB = { drugName: 'Farmaco sintetico B', dosage: 'Posologia sintetica B' };
    const startDate = '2026-05-02T09:00:00.000Z';
    const tracePath = process.env.MEDIFLOW_THERAPY_SWITCH_TRACE;
    const writes: { patientId: string; payload: typeof draftA & { startDate: string; status: string } }[] = tracePath
        ? JSON.parse(readFileSync(tracePath, 'utf8'))
        : [
            { patientId: 'synthetic-a', payload: { ...draftA, startDate, status: 'active' } },
            { patientId: 'synthetic-b', payload: { ...draftB, startDate, status: 'active' } },
        ];
    for (const { patientId, payload } of writes) {
        const chart = patientId === 'synthetic-a' ? a : patientId === 'synthetic-b' ? b : null;
        assert.ok(chart, patientId);
        const response = await invoke('network', 'POST', chart, payload);
        assert.equal(response.status, 201, await response.clone().text());
    }
    const aRows = readBack(a.patientId, a.therapyId).allPatientTherapies;
    const bRows = readBack(b.patientId, b.therapyId).allPatientTherapies;
    const columns = (rows: unknown[]) => rows.map(row => {
        const therapy = row as { patient_id: string; drug_name: string; dosage: string; status: string };
        return [therapy.patient_id, therapy.drug_name, therapy.dosage, therapy.status];
    });
    assert.deepEqual(columns(aRows), [[a.patientId, draftA.drugName, draftA.dosage, 'active']]);
    assert.deepEqual(columns(bRows), [[b.patientId, draftB.drugName, draftB.dosage, 'active']]);
});

test('therapy writes reject inherited status names without row or audit effects', async () => {
    for (const surface of ['web', 'network'] as const) {
        for (const operation of ['POST', 'PUT'] as const) {
            for (const status of ['constructor', '__proto__']) {
                const result = await capture(`${surface}-${operation}-status-${status}`, surface, operation, {
                    change: body => ({ ...body, status }),
                });
                assert.equal(result.status, 400, result.name);
                assert.deepEqual(result.json, { error: 'Invalid therapy status' }, result.name);
                assert.deepEqual(result.after, result.before, result.name);
                assert.equal(result.auditDelta, 0, result.name);
            }
        }
    }
});

test('eight therapy mutations rollback on audit FAIL and IGNORE', async () => {
    for (const surface of ['web','network'] as const) {
        for (const operation of (surface === 'network' ? ['POST','PUT'] : ['POST','PUT','DELETE']) as Operation[]) {
            for (const [timing, fault] of auditInsertFaults) {
                sql.exec(`CREATE TRIGGER c05_therapy_audit_fault ${timing} INSERT ON audit_events BEGIN SELECT RAISE(${fault}${fault === 'FAIL' ? ", 'synthetic audit fault'" : ''}); END`);
                try {
                    const result = await capture(`${surface}-${operation}-audit-${fault}`, surface, operation);
                    assert.equal(result.status, 500);
                    assert.deepEqual(result.after, result.before);
                } finally { sql.exec('DROP TRIGGER c05_therapy_audit_fault'); }
            }
        }
    }
});

test('eight normal therapy mutations commit one row and one audit event', async () => {
    for (const surface of ['web','network'] as const) {
        for (const operation of (surface === 'network' ? ['POST','PUT'] : ['POST','PUT','DELETE']) as Operation[]) {
            const result = await capture(`${surface}-${operation}-normal`, surface, operation);
            assert.equal(result.status, operation === 'POST' ? 201 : 200);
            assert.equal(result.auditDelta, 1);
            assert.equal(result.therapyChanged, true);
            assert.equal(result.after.membership.length, 1);
            assert.deepEqual(result.after.membership, result.before.membership);
            assert.deepEqual(result.after.patient, result.before.patient);
            const audit = result.after.audit.at(-1) as Record<string, unknown>;
            assert.equal(audit.subject_ref, result.ids.therapyId);
            assert.equal(audit.event_type, operation === 'POST' ? 'therapy.created'
                : operation === 'DELETE' ? 'therapy.deleted' : 'therapy.updated');
            assert.equal(audit.actor_type, 'user');
            assert.equal(audit.actor_ref, 'synthetic-admin');
            assert.equal(audit.source_surface, surface === 'web' ? 'web' : 'native');
            const metadata = JSON.parse(audit.redacted_metadata as string) as {
                resourceVersion: number; changedFields: string[]; flags: string[];
            };
            assert.equal(metadata.resourceVersion, operation === 'POST' ? 1 : 4);
            assert.ok(metadata.changedFields.length > 0);
            if (surface === 'network') {
                assert.ok(metadata.flags.includes('auth:paired-client'));
                assert.ok(metadata.flags.includes('scope:ambulatory'));
            }
            assert.ok(!JSON.stringify(audit).includes('ENC:synthetic:'));
        }
    }
});

test('matched therapy UPDATE IGNORE never reports success or writes audit', async () => {
    for (const surface of ['web','network'] as const) {
        sql.exec('CREATE TRIGGER c05_therapy_update_ignore BEFORE UPDATE ON therapies BEGIN SELECT RAISE(IGNORE); END');
        try {
            const result = await capture(`${surface}-PUT-domain-IGNORE`, surface, 'PUT');
            assert.equal(result.status, 500);
            assert.deepEqual(result.after, result.before);
        } finally { sql.exec('DROP TRIGGER c05_therapy_update_ignore'); }
    }
});

test('matched therapy INSERT IGNORE and DELETE UPDATE IGNORE rollback without audit', async () => {
    for (const surface of ['web','network'] as const) {
        sql.exec('CREATE TRIGGER c05_therapy_insert_ignore BEFORE INSERT ON therapies BEGIN SELECT RAISE(IGNORE); END');
        try {
            const result = await capture(`${surface}-POST-domain-IGNORE`, surface, 'POST');
            assert.equal(result.status, 500);
            assert.deepEqual(result.after, result.before);
        } finally { sql.exec('DROP TRIGGER c05_therapy_insert_ignore'); }
    }
    for (const surface of ['web'] as const) {
        sql.exec('CREATE TRIGGER c05_therapy_delete_update_ignore BEFORE UPDATE ON therapies BEGIN SELECT RAISE(IGNORE); END');
        try {
            const result = await capture(`${surface}-DELETE-domain-IGNORE`, surface, 'DELETE');
            assert.equal(result.status, 500);
            assert.deepEqual(result.after, result.before);
        } finally { sql.exec('DROP TRIGGER c05_therapy_delete_update_ignore'); }
    }
});

test('duplicate create with changed content is 409 and Web exact duplicates still conflict', async () => {
    for (const surface of ['web','network'] as const) {
        const ids = seed(`${surface}-duplicate`, false);
        const body = validBody(surface, 'POST', ids);
        const first = await invoke(surface, 'POST', ids, body);
        assert.equal(first.status, 201);
        const afterFirst = readBack(ids.patientId, ids.therapyId);
        const duplicate = surface === 'network' ? { ...body, dosage: 'Synthetic changed dose' } : body;
        const second = await invoke(surface, 'POST', ids, duplicate);
        assert.equal(second.status, 409);
        assert.deepEqual(readBack(ids.patientId, ids.therapyId), afterFirst);
    }
});

test('an unchanged paired therapy retry returns the original receipt without another write', async () => {
    const ids = seed('network-therapy-retry', false);
    const body = validBody('network', 'POST', ids);
    const first = await invoke('network', 'POST', ids, body);
    assert.equal(first.status, 201);
    const afterFirst = readBack(ids.patientId, ids.therapyId);
    const replay = await invoke('network', 'POST', ids, body);
    assert.equal(replay.status, 200);
    assert.deepEqual(await replay.json(), { id: ids.therapyId, version: 1, idempotent: true });
    assert.deepEqual(readBack(ids.patientId, ids.therapyId), afterFirst);
});

test('a later therapy version cannot confirm the original create receipt', async () => {
    const ids = seed('modified-therapy-retry', false);
    const body = validBody('network', 'POST', ids);
    assert.equal((await invoke('network', 'POST', ids, body)).status, 201);
    assert.equal((await invoke('network', 'PUT', ids, { version: 1, dosage: body.dosage })).status, 200);
    const afterUpdate = readBack(ids.patientId, ids.therapyId);
    assert.equal((await invoke('network', 'POST', ids, body)).status, 409);
    assert.deepEqual(readBack(ids.patientId, ids.therapyId), afterUpdate);
});

test('network create changedFields preserve applied client key order and exclude absent defaults', async () => {
    const ids = seed('network-create-changed-fields', false);
    const body = { id: ids.therapyId, drugName: 'ENC:synthetic:drug', dosage: 'ENC:synthetic:dose',
        status: 'active', startDate: '2026-05-02T09:00:00.000Z', motivation: 'ENC:synthetic:motivation' };
    const response = await invoke('network', 'POST', ids, body);
    assert.equal(response.status, 201);
    const after = readBack(ids.patientId, ids.therapyId);
    const event = after.audit.at(-1) as Record<string, unknown>;
    const metadata = JSON.parse(event.redacted_metadata as string) as { changedFields: string[] };
    assert.deepEqual(metadata.changedFields, ['drugName', 'dosage', 'status', 'startDate', 'motivation']);
});

test('Web audit identity ignores extra local bearer and source header', async () => {
    const result = await capture('web-audit-spoof', 'web', 'POST',
        { headers: { authorization: 'Bearer c05-therapy-synthetic-token',
            'x-mediflow-source-surface': 'job', 'x-actor-ref': 'synthetic-spoof' } });
    assert.equal(result.status, 201);
    const audit = result.after.audit.at(-1) as Record<string, unknown>;
    assert.equal(audit.actor_ref, 'synthetic-admin');
    assert.equal(audit.actor_type, 'user');
    assert.equal(audit.source_surface, 'web');
});

test('all eight routes reject nonobject or malformed JSON and unknown own fields without effects', async () => {
    for (const surface of ['web','network'] as const) {
        for (const operation of (surface === 'network' ? ['POST','PUT'] : ['POST','PUT','DELETE']) as Operation[]) {
            for (const raw of ['null', '[]', '"primitive"', '42', 'true', '{']) {
                const result = await capture(`${surface}-${operation}-envelope-${raw}`, surface, operation, { raw });
                assert.equal(result.status, 400);
                assert.deepEqual(result.after, result.before);
            }
            const unknown = await capture(`${surface}-${operation}-unknown`, surface, operation,
                { change: (body) => ({ ...body, syntheticUnknown: 'marker' }) });
            assert.equal(unknown.status, 400);
            assert.deepEqual(unknown.after, unknown.before);
        }
    }
});

test('therapy date edge compatibility and local timestamp authority stay surface-specific', async () => {
    for (const surface of ['web','network'] as const) {
        for (const operation of ['POST','PUT'] as const) {
            const zeroStart = await capture(`${surface}-${operation}-startDate-zero`, surface, operation,
                { change: (body) => ({ ...body, startDate: 0 }) });
            assert.equal(zeroStart.status, surface === 'web' ? operation === 'POST' ? 201 : 200 : 400);
            if (surface === 'web') assert.equal((zeroStart.after.therapy as Record<string, unknown>).start_date, 0);
            else assert.deepEqual(zeroStart.after, zeroStart.before);
            const zeroEnd = await capture(`${surface}-${operation}-endDate-zero`, surface, operation,
                { change: (body) => ({ ...body, endDate: 0 }) });
            const legacyWebCreate = surface === 'web' && operation === 'POST';
            assert.equal(zeroEnd.status, legacyWebCreate ? 201 : 400);
            if (legacyWebCreate) assert.equal((zeroEnd.after.therapy as Record<string, unknown>).end_date, null);
            else assert.deepEqual(zeroEnd.after, zeroEnd.before);
            for (const endDate of [null, ''] as const) {
                const result = await capture(`${surface}-${operation}-endDate-${String(endDate)}`,
                    surface, operation, { change: (body) => ({ ...body, endDate }) });
                assert.equal(result.status, operation === 'POST' ? 201 : 200);
                assert.equal((result.after.therapy as Record<string, unknown>).end_date, null);
            }
        }
    }
    for (const surface of ['web'] as const) {
        for (const field of ['createdAt','updatedAt'] as const) {
            const invalid = await capture(`${surface}-POST-${field}-invalid`, surface, 'POST',
                { change: (body) => ({ ...body, [field]: 'not-a-date' }) });
            assert.equal(invalid.status, 400);
            assert.deepEqual(invalid.after, invalid.before);
            const valid = await capture(`${surface}-POST-${field}-valid`, surface, 'POST',
                { change: (body) => ({ ...body, [field]: '2000-01-02T00:00:00.000Z' }) });
            assert.equal(valid.status, 201);
            assert.notEqual((valid.after.therapy as Record<string, unknown>).created_at, 946771200);
            assert.notEqual((valid.after.therapy as Record<string, unknown>).updated_at, 946771200);
        }
        const invalidUpdate = await capture(`${surface}-PUT-updatedAt-invalid`, surface, 'PUT',
            { change: (body) => ({ ...body, updatedAt: 'not-a-date' }) });
        assert.equal(invalidUpdate.status, 400);
        assert.deepEqual(invalidUpdate.after, invalidUpdate.before);
        const validUpdate = await capture(`${surface}-PUT-updatedAt-valid`, surface, 'PUT',
            { change: (body) => ({ ...body, updatedAt: '2000-01-02T00:00:00.000Z' }) });
        assert.equal(validUpdate.status, 200);
        assert.notEqual((validUpdate.after.therapy as Record<string, unknown>).updated_at, 946771200);
    }
});

test('explicit ID, invalid clinical types, stale/unsafe versions and cross-patient scope have no effects', async () => {
    for (const surface of ['web','network'] as const) {
        for (const id of [42, ' ']) {
            const result = await capture(`${surface}-POST-id-${String(id)}`, surface, 'POST',
                { change: (body) => ({ ...body, id }) });
            assert.equal(result.status, 400);
            assert.deepEqual(result.after, result.before);
        }
        for (const startDate of ['not-a-date', true]) {
            const result = await capture(`${surface}-POST-date-${String(startDate)}`, surface, 'POST',
                { change: (body) => ({ ...body, startDate }) });
            assert.equal(result.status, 400);
            assert.deepEqual(result.after, result.before);
        }
        const badStatus = await capture(`${surface}-POST-bad-status`, surface, 'POST',
            { change: (body) => ({ ...body, status: 'unrecognized' }) });
        assert.equal(badStatus.status, 400);
        assert.deepEqual(badStatus.after, badStatus.before);
        const stale = await capture(`${surface}-PUT-stale`, surface, 'PUT',
            { change: (body) => ({ ...body, version: 2 }) });
        assert.equal(stale.status, 409);
        assert.deepEqual(stale.after, stale.before);
        for (const version of [0, Number.MAX_SAFE_INTEGER]) {
            const unsafe = await capture(`${surface}-PUT-unsafe-${version}`, surface, 'PUT',
                { change: (body) => ({ ...body, version }) });
            assert.equal(unsafe.status, 400);
            assert.deepEqual(unsafe.after, unsafe.before);
        }
        if (surface !== 'web') {
            const other = seed(`${surface}-other-parent`, false);
            const wrong = await capture(`${surface}-PUT-wrong-patient`, surface, 'PUT',
                { routePatientId: other.patientId });
            assert.equal(wrong.status, 404);
            assert.deepEqual(wrong.after, wrong.before);
        }
        if (surface === 'network') {
            for (const operation of ['POST','PUT'] as const) {
                const scoped = await capture(`network-${operation}-wrong-scope`, 'network', operation,
                    { wrongScope: true });
                assert.equal(scoped.status, 404);
                assert.deepEqual(scoped.after, scoped.before);
            }
            const unsealed = await capture('network-POST-unsealed-motivation', 'network', 'POST',
                { change: (body) => ({ ...body, motivation: 'plaintext-synthetic' }) });
            assert.equal(unsealed.status, 400);
            assert.deepEqual(unsealed.after, unsealed.before);
            const forbidden = await capture('network-POST-forbidden-AI', 'network', 'POST',
                { change: (body) => ({ ...body, aiSummary: 'synthetic' }) });
            assert.equal(forbidden.status, 403);
            assert.deepEqual(forbidden.after, forbidden.before);
            const precedence = await capture('network-POST-forbidden-AI-plus-unknown', 'network', 'POST',
                { change: (body) => ({ ...body, aiSummary: 'synthetic', syntheticUnknown: 'marker' }) });
            assert.equal(precedence.status, 403);
            assert.deepEqual(precedence.after, precedence.before);
        }
    }
});

test('network PUT rejects invalid tombstone types', async () => {
    for (const surface of ['network'] as const) {
        for (const deletedAt of [true, { synthetic: true }]) {
            const rejected = await capture(`${surface}-PUT-bad-deletedAt-${typeof deletedAt}`, surface, 'PUT',
                { change: (body) => ({ ...body, deletedAt }) });
            assert.equal(rejected.status, 400);
            assert.deepEqual(rejected.after, rejected.before);
        }
        const restored = await capture(`${surface}-PUT-null-deletedAt`, surface, 'PUT',
            { deletedTherapy: true, change: (body) => ({ ...body, deletedAt: null, deletionReason: null }),
                headers: { 'x-mediflow-read-proofs': createHash('sha256').update('ENC:synthetic:old-reason').digest('hex') } });
        assert.equal(restored.status, 200);
        assert.equal((restored.after.therapy as Record<string, unknown>).deleted_at, null);
        assert.equal(restored.auditDelta, 1);
        assert.equal((restored.after.audit.at(-1) as Record<string, unknown>).event_type, 'therapy.updated');
    }
});

test('all eight writes deny missing or tombstoned parent and allow archived parent', async () => {
    for (const surface of ['web','network'] as const) {
        for (const operation of (surface === 'network' ? ['POST','PUT'] : ['POST','PUT','DELETE']) as Operation[]) {
            for (const condition of ['missing','deleted'] as const) {
                const result = await capture(`${surface}-${operation}-parent-${condition}`, surface, operation,
                    condition === 'missing' ? { missingParent: true } : { deletedPatient: true });
                assert.equal(result.status, 404);
                assert.deepEqual(result.after, result.before);
            }
            const archived = await capture(`${surface}-${operation}-parent-archived`, surface, operation,
                { archivedPatient: true });
            assert.equal(archived.status, operation === 'POST' ? 201 : 200);
            assert.equal(archived.auditDelta, 1);
        }
    }
});

/* route-level reader tests use byte streams; no production hook or smaller production cap. */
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
    const req = new Request('http://127.0.0.1/api/therapies', { method: operation, body: stream,
        headers: { 'x-mediflow-archive-generation': archiveGeneration, 'content-type': 'application/json',
            ...headers }, duplex: 'half' } as RequestInit);
    return { req, counts: () => ({ pulls, cancels }) };
}

const encoder = new TextEncoder();
function paddedBytes(body: unknown, size: number) {
    const text = JSON.stringify(body);
    const padding = size - encoder.encode(text).byteLength;
    assert.ok(padding >= 0);
    return encoder.encode(`${text}${' '.repeat(padding)}`);
}

test('Web therapy mutations reject 4 MiB + 1 byte and deny before reading body', async () => {
    for (const surface of ['web'] as const) {
        for (const operation of ['POST','PUT','DELETE'] as const) {
            const ids = seed(`${surface}-${operation}-over`, operation !== 'POST');
            const before = readBack(ids.patientId, ids.therapyId);
            const bytes = paddedBytes(validBody(surface, operation, ids), 4_194_305);
            const over = streamedRequest(surface, operation,
                [bytes.subarray(0, 4_194_304), bytes.subarray(4_194_304)]);
            const response = await invoke(surface, operation, ids, {}, undefined, {}, over.req);
            assert.equal(response.status, 413);
            assert.deepEqual(over.counts(), { pulls: 2, cancels: 1 });
            assert.deepEqual(readBack(ids.patientId, ids.therapyId), before);

            let accessed = false;
            const previous = state.session;
            if (surface === 'web') state.session = null;
            const poison = {
                get headers() {
                    if (surface === 'web') { accessed = true; throw new Error('denied headers accessed'); }
                    return new Headers();
                },
                get body() { accessed = true; throw new Error('denied body accessed'); },
                json() { accessed = true; throw new Error('denied JSON parsed'); },
                text() { accessed = true; throw new Error('denied text parsed'); },
            } as unknown as Request;
            try {
                const denied = await invoke(surface, operation, ids, {}, undefined, {}, poison);
                assert.equal(denied.status, 401);
                assert.equal(accessed, false);
                assert.deepEqual(readBack(ids.patientId, ids.therapyId), before);
            } finally { state.session = previous; }
        }
    }
});

test('Web POST accepts exactly 4 MiB with split UTF-8 and one audit', async () => {
    const ids = seed('web-exact-utf8-budget', false);
    const body = { ...validBody('web', 'POST', ids), drugName: 'ENC:synthetic:🩺' };
    const bytes = paddedBytes(body, 4_194_304);
    const emoji = bytes.indexOf(0xf0);
    assert.ok(emoji > 0);
    const fixture = streamedRequest('web', 'POST', [bytes.subarray(0, emoji + 1), bytes.subarray(emoji + 1)]);
    const response = await invoke('web', 'POST', ids, {}, undefined, {}, fixture.req);
    assert.equal(response.status, 201);
    assert.equal(fixture.counts().cancels, 0);
    assert.equal(readBack(ids.patientId, ids.therapyId).audit.length, 1);
});

test('declared oversize never pulls; absent or misleading length still enforces actual bytes', async () => {
    const ids = seed('web-declared-budget', false);
    const before = readBack(ids.patientId, ids.therapyId);
    const valid = paddedBytes(validBody('web', 'POST', ids), 4_194_304);
    const declared = streamedRequest('web', 'POST', [valid], { 'content-length': '4194305' });
    assert.equal((await invoke('web', 'POST', ids, {}, undefined, {}, declared.req)).status, 413);
    assert.deepEqual(declared.counts(), { pulls: 0, cancels: 1 });
    const actual = paddedBytes(validBody('web', 'POST', ids), 4_194_305);
    const misleading = streamedRequest('web', 'POST',
        [actual.subarray(0, 4_194_304), actual.subarray(4_194_304)], { 'content-length': '0' });
    assert.equal((await invoke('web', 'POST', ids, {}, undefined, {}, misleading.req)).status, 413);
    assert.deepEqual(misleading.counts(), { pulls: 2, cancels: 1 });
    assert.deepEqual(readBack(ids.patientId, ids.therapyId), before);
});


for (const interveningNoOp of [false, true]) {
    test(`HTTP abort settles the real client before the admitted host write; intervening no-op=${interveningNoOp}`, async t => {
        const ids = seed('http-abort', true);
        sql.prepare('UPDATE therapies SET drug_name=?, dosage=? WHERE id=?').run('Sintetico', '1 cp', ids.therapyId);
        let release!: () => void;
        const gate = new Promise<void>(yes => { release = yes; });
        let admitted!: () => void;
        const received = new Promise<void>(yes => { admitted = yes; });
        let committed!: (status: number) => void;
        const completed = new Promise<number>(yes => { committed = yes; });
        let puts = 0;
        const server = createServer(async (req, res) => {
            try {
                let response: Response;
                if (req.method === 'PUT') {
                    const chunks: Buffer[] = [];
                    for await (const chunk of req) chunks.push(Buffer.from(chunk));
                    puts++;
                    response = await webItem.PUT(request('PUT', undefined, 'web', Buffer.concat(chunks).toString()), {
                        get params() { admitted(); return gate.then(() => ({ id: ids.therapyId })); },
                    });
                    committed(response.status);
                } else {
                    response = await webCreate.GET(new Request(new URL(req.url!, 'http://127.0.0.1')));
                }
                res.writeHead(response.status, { 'content-type': 'application/json' });
                res.end(await response.text());
            } catch (error) { res.writeHead(500); res.end(String(error)); }
        });
        server.listen(0, '127.0.0.1');
        await once(server, 'listening');
        const address = server.address();
        assert(address && typeof address !== 'string');
        const base = `http://127.0.0.1:${address.port}`;
        const realFetch = globalThis.fetch;
        t.mock.method(globalThis, 'fetch', (input: string | URL | Request, init?: RequestInit) =>
            realFetch(typeof input === 'string' && input.startsWith('/') ? `${base}${input}` : input, init));
        t.after(async () => { release(); server.closeAllConnections(); await new Promise<void>(yes => server.close(() => yes())); clientDb.setKey(null); });
        clientDb.setKey(await generateMasterKey());
        const read = async () => {
            const response = await realFetch(`${base}/api/therapies?patientId=${ids.patientId}`);
            assert.equal(response.status, 200);
            return response.json() as Promise<StatusTherapy[]>;
        };
        const original = (await read()).find(item => item.id === ids.therapyId)!;
        const values = new Map<string, string>();
        const journal = createTherapyStatusWriteJournal({ archive: () => 'synthetic-archive', locks: () => navigator.locks, storage: () => ({ getItem: key => values.get(key) ?? null,
            setItem: (key, value) => { values.set(key, value); }, removeItem: key => { values.delete(key); } }) });
        const session = new AbortController();
        let clientSettled = false;
        const owner = () => createTherapyStatusConfirmation({
            patientId: ids.patientId, journal, isCurrent: () => true, signal: () => session.signal,
            read, write: async (item: StatusTherapy, target, signal) => {
                try { await clientDb.therapies.update(item.id, { version: item.version, status: target }, { signal, suppressNotify: true }); }
                finally { clientSettled = true; }
            },
            isConflict: error => error instanceof ApiConflictError, isRejected: error => error instanceof ApiWriteRejectedError,
            changed: () => {}, refreshed: () => {}, timeoutMs: 250,
        });
        const first = owner();
        first.begin(original, 'suspended', 'Sintetico');
        const confirmation = first.confirm();
        await received;
        await confirmation;
        await new Promise<void>(yes => setImmediate(yes));
        assert.equal(clientSettled, true);
        assert.equal((await read()).find(item => item.id === ids.therapyId)?.version, 3);
        await first.reread();
        assert.equal(first.snapshot?.phase, 'uncertain');
        first.cancel();
        first.begin(original, 'completed', 'Sintetico');
        await first.confirm();
        assert.equal(puts, 1);
        first.dispose();
        const fresh = owner();
        fresh.recover(await read(), 'Sintetico');
        await fresh.reread();
        assert.equal(fresh.snapshot?.phase, 'uncertain');
        assert.equal(fresh.blocked, true);
        if (interveningNoOp) {
            const noOp = await invoke('web', 'PUT', ids, { version: 3, status: 'active' });
            assert.equal(noOp.status, 200);
            fresh.recover(await read(), 'Sintetico');
            await fresh.reread();
            assert.equal(fresh.snapshot?.phase, 'reviewed');
            assert.equal(fresh.blocked, false);
        }
        release();
        assert.equal(await completed, interveningNoOp ? 409 : 200);
        await fresh.reread();
        assert.equal(fresh.snapshot?.phase, 'reviewed');
        assert.equal(fresh.blocked, false);
        assert.equal(puts, 1);
        const after = readBack(ids.patientId, ids.therapyId);
        assert.equal((after.therapy as Record<string, unknown>).version, 4);
        assert.equal((after.therapy as Record<string, unknown>).status, interveningNoOp ? 'active' : 'suspended');
        assert.equal(after.audit.length, 1);
    });
}

test('therapy routes reject impossible dates and inverted persisted intervals without effects', async () => {
    for (const surface of ['web', 'network'] as const) {
        for (const [operation, fields] of [
            ['POST', { startDate: '2025-02-29' }],
            ['POST', { endDate: '2026-04-30' }],
            ['PUT', { endDate: '2025-12-31' }],
        ] as const) {
            const result = await capture('invalid-period', surface, operation,
                { change: (body) => ({ ...body, ...fields }) });
            assert.equal(result.status, 400, `${surface} ${operation} ${JSON.stringify(fields)}`);
            assert.deepEqual(result.after, result.before);
        }
    }
});


test('Web and GPUI archive reads include the old active therapy behind 100 completed rows', async () => {
    const { patientId, therapyId } = seed('active-outside-preview', true);
    dbServer.insert(therapies).values(Array.from({ length: 100 }, (_, index) => ({
        id: `${patientId}-completed-${index}`, patientId, drugName: 'Synthetic drug',
        dosage: 'Synthetic dose', status: 'completed', startDate: new Date('2026-02-01'),
    }))).run();

    const params = { params: Promise.resolve({ id: patientId }) };
    const pairedURL = `http://127.0.0.1/api/v1/network/patients/${patientId}/therapies`;
    const web = await webCreate.GET(new Request(`http://127.0.0.1/api/therapies?patientId=${patientId}`));
    const gpui = await networkCreate.GET(new Request(pairedURL), params);
    for (const response of [web, gpui]) {
        assert.equal(response.status, 200);
        const rows = await response.json() as Array<{ id: string; status: string }>;
        assert.equal(rows.length, 101);
        assert.deepEqual(rows.filter(row => row.status === 'active').map(row => row.id), [therapyId]);
    }

    const limited = await networkCreate.GET(new Request(`${pairedURL}?limit=100`), params);
    assert.equal(limited.status, 200);
    const recent = await limited.json() as Array<{ status: string }>;
    assert.equal(recent.length, 100);
    assert.ok(recent.every(row => row.status === 'completed'));
    const filtered = await networkCreate.GET(new Request(`${pairedURL}?limit=100&status=active`), params);
    assert.equal(filtered.status, 200);
    assert.deepEqual((await filtered.json() as Array<{ id: string }>).map(row => row.id), [therapyId]);
});

test('the therapy writer enforces every status pair and clears a completed date on reopening', async () => {
    const savedEnd = Date.parse('2026-03-15T00:00:00Z') / 1000;
    const scheduled = '2099-03-15T00:00:00Z';
    for (const from of ['active', 'suspended', 'completed']) {
        for (const to of ['active', 'suspended', 'completed']) {
            const endDates = from === 'completed' && to === 'active'
                ? [undefined, null, new Date(savedEnd * 1000).toISOString(), scheduled] : [undefined];
            for (const endDate of endDates) {
                const ids = seed('transition', true);
                sql.prepare('UPDATE therapies SET status=?, end_date=? WHERE id=?').run(from, savedEnd, ids.therapyId);
                const before = readBack(ids.patientId, ids.therapyId);
                const response = await invoke('web', 'PUT', ids, {
                    version: 3, status: to, ...(endDate === undefined ? {} : { endDate }),
                });
                const after = readBack(ids.patientId, ids.therapyId);
                if (from === 'completed' && to === 'suspended') {
                    assert.equal(response.status, 409);
                    assert.deepEqual(after, before);
                    continue;
                }
                assert.equal(response.status, 200, from + ' -> ' + to);
                const expectedEnd = from === 'completed' && to === 'active'
                    ? (endDate === scheduled ? Date.parse(scheduled) / 1000 : null) : savedEnd;
                assert.deepEqual(sql.prepare('SELECT status, end_date, version FROM therapies WHERE id=?').get(ids.therapyId),
                    { status: to, end_date: expectedEnd, version: 4 });
                assert.equal(after.audit.length, before.audit.length + 1);
            }
        }
    }
});

test('ordinary web therapy creation accepts a scheduled start', async () => {
    const result = await capture('future-start', 'web', 'POST', { change: body => ({ ...body, startDate: '2099-09-01T00:00:00.000Z' }) });
    assert.equal(result.status, 201);
});

test('direct Web creation refuses Dossier proposals without writing', async () => {
    for (const source of [{}, { startDateSource: 'proposed' }]) {
        const result = await capture('proposal-' + Object.keys(source).length, 'web', 'POST', { change: body => ({
            ...body, ...source, proposedStartDate: '2026-09-01', startDate: '2026-09-01T00:00:00.000Z',
        }) });
        assert.equal(result.status, 400);
        assert.deepEqual(result.after, result.before);
    }
});

for (const header of ['X-Dossier-Starts', 'X-Dossier-Page-Partition']) {
    test(`direct Web creation rejects ${header} alone`, async () => {
        const result = await capture('legacy-' + header, 'web', 'POST', {
            headers: { [header]: JSON.stringify([[0, 13, '2026-09-01']]) },
            change: body => ({ ...body, drugName: 'Ramipril', dosage: '5 mg', startDate: '2026-09-01T00:00:00.000Z' }),
        });
        assert.equal(result.status, 400);
        assert.deepEqual(result.after, result.before);
    });
}

test('Dossier confirmation cannot authorize a different therapy at the Web write boundary', async () => {
    const ids = seed('bound-review', false);
    const before = readBack(ids.patientId, ids.therapyId);
    const body = { patientId: ids.patientId, drugName: 'Ramipril', activePrinciple: 'ramipril', dosage: '5 mg', startDate: '2026-08-15T00:00:00.000Z' };
    const review = await webCreate.POST(request('POST', { ...body, dossierReview: true }, 'web'));
    assert.equal(review.status, 200);
    const { id } = await review.json();
    assert.match(id, /^dossier-/);
    for (const unsigned of [{}, { id: 'dossier-123' }, { id: 'client-123' }]) {
        const denied = await webCreate.POST(request('POST', { ...body, ...unsigned, dossierReview: 'commit' }, 'web'));
        assert.equal(denied.status, 400);
    }
    for (const changed of [{ drugName: 'Bisoprololo' }, { activePrinciple: 'bisoprololo' }, { dosage: '10 mg' }, { startDate: '2026-09-01' }]) {
        const denied = await webCreate.POST(request('POST', { ...body, id, dossierReview: 'commit', ...changed }, 'web'));
        assert.equal(denied.status, 400);
    }
    assert.deepEqual(readBack(ids.patientId, ids.therapyId), before);
    assert.equal((await webCreate.POST(request('POST', { ...body, id, dossierReview: 'commit' }, 'web'))).status, 201);
});

for (const scenario of ['concurrent', 'manual', 'suspended', 'ordinary']) {
    test(`Dossier therapy admission at commit: ${scenario}`, async () => {
        const { patientId, therapyId } = seed(scenario, false);
        const body = { patientId, drugName: 'Ramipril', activePrinciple: 'ramipril', dosage: '5 mg', startDate: '2026-08-15' };
        const post = (fields = {}) => webCreate.POST(request('POST', { ...body, ...fields }, 'web'));
        const confirm = async () => {
            const review = await post({ dossierReview: true });
            assert.equal(review.status, 200);
            const { id } = await review.json();
            assert.match(id, /^dossier-/);
            return id;
        };
        if (scenario === 'ordinary') {
            assert.equal((await post()).status, 201);
            assert.equal((await post({ id: 'dossier-123' })).status, 201);
            assert.equal(readBack(patientId, therapyId).allPatientTherapies.length, 2);
            return;
        }
        if (scenario === 'suspended') assert.equal((await post({ status: 'suspended' })).status, 201);
        const id = await confirm();
        if (scenario === 'concurrent') {
            const second = await confirm();
            assert.notEqual(id, second);
            const results = await Promise.all([post({ id, dossierReview: 'commit' }), post({ id: second, dossierReview: 'commit' })]);
            assert.deepEqual(results.map(result => result.status).sort(), [201, 409]);
        } else {
            if (scenario === 'manual') assert.equal((await post({ drugName: 'Marca', activePrinciple: 'RAMIPRIL', dosage: '5mg' })).status, 201);
            const before = readBack(patientId, id);
            assert.equal((await post({ id, dossierReview: 'commit' })).status, 409);
            assert.deepEqual(readBack(patientId, id), before);
        }
        const after = readBack(patientId, id);
        assert.equal(after.allPatientTherapies.length, 1);
        assert.equal(after.audit.length, 1);
    });
}

test('Dossier: dose o inizio diversi non duplicano una terapia in corso, anche se il nome contiene la dose', async () => {
    const { patientId, therapyId } = seed('distinct', false);
    const original = { patientId, drugName: 'Ramipril', dosage: '5 mg', startDate: '2026-08-15' };
    for (const [change, expected] of [[{}, 201], [{ dosage: '10 mg' }, 409], [{ startDate: '2026-08-16' }, 409],
        [{ drugName: 'Ramipril 5 mg', dosage: '1 cp' }, 409], [{ drugName: 'Ramipril compresse 10 mg', dosage: '1 cp' }, 409],
        [{ drugName: 'Ramipril cpr 10 mg', dosage: '1 cp' }, 409], [{ drugName: 'Ramipril 10 milligrammi' }, 409],
        [{ drugName: 'Bisoprololo' }, 201]] as const) {
        const body = { ...original, ...change };
        const review = await webCreate.POST(request('POST', { ...body, dossierReview: true }, 'web'));
        assert.equal(review.status, 200);
        const { id } = await review.json();
        const before = readBack(patientId, id);
        assert.equal((await webCreate.POST(request('POST', { ...body, id, dossierReview: 'commit' }, 'web'))).status, expected);
        if (expected === 409) assert.deepEqual(readBack(patientId, id), before);
    }
    assert.equal(readBack(patientId, therapyId).allPatientTherapies.length, 2);
});

test('Dossier: marca e principio attivo della stessa terapia non aprono una seconda riga in corso', async () => {
    const { patientId, therapyId } = seed('brand', false);
    const post = (body: Record<string, unknown>) => webCreate.POST(request('POST', { patientId, startDate: '2026-05-01', ...body }, 'web'));
    assert.equal((await post({ drugName: 'Marca sintetica', activePrinciple: 'Principio sintetico', dosage: '5 mg' })).status, 201);
    const body = { drugName: 'Principio sintetico compresse 10 mg', dosage: '1 cp' };
    const { id } = await (await post({ ...body, dossierReview: true })).json();
    const before = readBack(patientId, id);
    assert.equal((await post({ ...body, id, dossierReview: 'commit' })).status, 409);
    assert.deepEqual(readBack(patientId, id), before);
    assert.equal(readBack(patientId, therapyId).allPatientTherapies.length, 1);
});

test('Dossier: un ciclo chiuso precedente resta distinto da quello in corso', async () => {
    const { patientId, therapyId } = seed('earlier', false);
    const ongoing = { patientId, drugName: 'Farmaco sintetico', dosage: '5 mg', status: 'active', startDate: '2026-05-01' };
    const post = (body: Record<string, unknown>) => webCreate.POST(request('POST', body, 'web'));
    assert.equal((await post(ongoing)).status, 201);
    const previous = { ...ongoing, startDate: '2026-02-01', endDate: '2026-02-20', status: 'completed' };
    for (const status of [201, 409]) {
        const review = await post({ ...previous, dossierReview: true });
        assert.equal(review.status, 200);
        const { id } = await review.json();
        const before = readBack(patientId, id);
        assert.equal((await post({ ...previous, id, dossierReview: 'commit' })).status, status);
        if (status === 409) assert.deepEqual(readBack(patientId, id), before);
    }
    const other = { ...previous, dosage: '10 mg' };
    const { id } = await (await post({ ...other, dossierReview: true })).json();
    assert.equal((await post({ ...other, id, dossierReview: 'commit' })).status, 201);
    assert.equal(readBack(patientId, therapyId).allPatientTherapies.length, 3);
});

test('reported therapy stays active without start until explicitly dated', async () => {
    const ids = seed('unknown-start', false);
    const body = { ...validBody('web', 'POST', ids), startDate: null };
    assert.equal((await invoke('web', 'POST', ids, body)).status, 400);
    const reported = { ...body, reportSource: 'patient', reportedOn: '2026-03-01' };
    for (const changes of [{ status: 'completed' }, { endDate: '2026-03-02' }, { reportedOn: '2026-02-29' }, { reportedOn: '2999-01-01' }, { reportSource: 'unknown' }]) {
        assert.equal((await invoke('web', 'POST', ids, { ...reported, ...changes })).status, 400);
    }
    assert.equal((await invoke('web', 'POST', ids, reported)).status, 201);
    const read = () => {
        const row = readBack(ids.patientId, ids.therapyId).therapy;
        assert.ok(row && typeof row === 'object');
        return Object.fromEntries(Object.entries(row));
    };
    assert.equal(read().status, 'active');
    assert.equal(read().start_date, null);
    assert.equal((await invoke('web', 'PUT', ids, { version: 1, status: 'suspended' })).status, 200);
    assert.equal(read().start_date, null);
    assert.equal((await invoke('web', 'PUT', ids, { version: 2, startDate: '2026-03-02' })).status, 400);
    assert.equal(read().start_date, null);
    assert.equal((await invoke('web', 'PUT', ids, { version: 2, startDate: '2025-12-01' })).status, 200);
    assert.equal(read().start_date, Date.parse('2025-12-01') / 1000);
    assert.equal(read().reported_on, '2026-03-01');
    assert.equal(read().report_source, 'patient');
    assert.equal(readBack(ids.patientId, ids.therapyId).allPatientTherapies.length, 1);
    assert.equal(readBack(ids.patientId, ids.therapyId).audit.length, 3);
});

test('Dossier binds an unknown start to the evidence and rejects a second signed submission', async () => {
    const ids = seed('reported-dossier', false);
    const body = { patientId: ids.patientId, drugName: 'Ramipril', dosage: '5 mg', startDate: null, reportedOn: '2026-03-01', reportSource: 'document' };
    const post = (fields: Record<string, unknown>) => webCreate.POST(request('POST', { ...body, ...fields }, 'web'));
    const first = await post({ dossierReview: true });
    assert.equal(first.status, 200);
    const { id } = await first.json();
    const second = await (await post({ dossierReview: true })).json();
    const commit = { id, dossierReview: 'commit' };
    for (const change of [{ reportedOn: '2026-03-02' }, { reportSource: 'patient' }, { dosage: '10 mg' }, { startDate: '2026-02-01' }]) {
        assert.equal((await post({ ...commit, ...change })).status, 400);
    }
    assert.equal((await post(commit)).status, 201);
    assert.equal((await post({ ...commit, id: second.id })).status, 409);
    assert.equal(readBack(ids.patientId, ids.therapyId).allPatientTherapies.length, 1);
});

test('la riconciliazione in sospeso non equivale a una sospensione terapeutica', async () => {
    for (const dosage of ['Sospesa in attesa di verifica', 'Sospeso per riconciliazione', 'Sospesa in attesa di verificare lo schema']) {
        await assert.rejects(clientDb.therapies.prepareWritePayload({ status: 'suspended', dosage }), /Assunzione incerta/);
    }
});

test('rettifica web di una sospensione impropria senza duplicare la terapia o inventare date', async () => {
    const ids = seed('web-reconciliation', false);
    const original = { ...validBody('web', 'POST', ids), status: 'suspended' };
    assert.equal((await invoke('web', 'POST', ids, original)).status, 201);
    const change = { version: 1, status: 'unverified', startDate: null, dosage: 'ENC:synthetic:review', updatedAt: new Date().toISOString() };
    assert.equal((await invoke('web', 'PUT', ids, change)).status, 200);
    assert.equal((await invoke('web', 'PUT', ids, change)).status, 409);
    const after = readBack(ids.patientId, ids.therapyId);
    assert.equal(after.allPatientTherapies.length, 1);
    assert.equal(after.audit.length, 2);
    assert.ok(after.therapy && typeof after.therapy === 'object');
    const saved = Object.fromEntries(Object.entries(after.therapy));
    assert.equal(saved.status, 'unverified');
    assert.equal(saved.dosage, change.dosage);
    assert.equal(saved.motivation, 'ENC:synthetic:motivation');
    for (const key of ['start_date', 'end_date', 'reported_on', 'report_source']) assert.equal(saved[key], null);
});

function reconciliationFixture() {
    const ids = seed('reconciliation', false);
    const { patientId } = ids;
    const attachmentId = nextId('document');
    const currentness = { sourceRef: createHash('sha256').update(attachmentId).digest('hex'), revision: 4, freshnessEpoch: 7 };
    const entry = { id: nextId('entry'), version: 2 };
    dbServer.insert(attachments).values({ id: attachmentId, patientId, name: 'fixture.pdf', type: 'application/pdf', size: 1,
        path: '', documentSourceRef: currentness.sourceRef, documentRevision: 4, documentFreshnessEpoch: 7 }).run();
    dbServer.insert(entries).values({ ...entry, patientId, type: 'note', date: new Date(), content: 'Synthetic' }).run();
    const proof = { ambulatoryId: state.scopeAmbulatoryId, patientVersion: 1, attachmentId, currentness, entry };
    return { ...ids, proof };
}

test('la riconciliazione non riapre una seconda terapia con una diversa presentazione', async () => {
    for (const stored of ['active', 'suspended', 'unverified', 'completed']) {
        const { patientId, therapyId, proof } = reconciliationFixture(), id = nextId('row');
        const post = (body: Record<string, unknown>) => webCreate.POST(request('POST', body, 'web'));
        assert.equal((await post({ id, patientId, drugName: 'Farmaco sintetico', dosage: '5 mg', status: stored, startDate: '2026-05-01' })).status, 201);
        const body = { id: therapyId, patientId, drugName: 'Farmaco sintetico compresse 10 mg', dosage: '1 cp', startDate: null, status: 'unverified',
            reconciliation: { ...proof, therapies: [{ id, version: 1 }] } };
        const before = readBack(patientId, therapyId);
        assert.equal((await post(body)).status, stored === 'completed' ? 201 : 409, stored);
        if (stored !== 'completed') {
            assert.deepEqual(readBack(patientId, therapyId), before);
            assert.equal((await post({ ...body, drugName: 'Altro sintetico' })).status, 201);
        }
    }
});

test('Reconciliation rejects a changed patient, document, diary entry or therapy collection before insert and audit', async () => {
    const { patientId, therapyId, proof } = reconciliationFixture();
    const reconciliation = { ...proof, therapies: [] };
    const body = { id: therapyId, patientId, drugName: 'Synthetic A', dosage: 'Synthetic dose', startDate: null, status: 'unverified', reconciliation };
    const post = (data: unknown) => webCreate.POST(request('POST', data, 'web'));
    const before = readBack(patientId, therapyId);
    const { entry, currentness } = proof;
    for (const diff of [{ patientVersion: 2 }, { ambulatoryId: 'c05-therapy-other' }, { entry: { ...entry, version: 1 } },
        { currentness: { ...currentness, revision: 3 } }, { currentness: { ...currentness, freshnessEpoch: 6 } },
        { currentness: { ...currentness, sourceRef: '0'.repeat(64) } }, { attachmentId: nextId('unrelated') },
        { entry: undefined }, { therapies: undefined }, { therapies: [{ id: nextId('absent'), version: 1 }] }]) {
        assert.equal((await post({ ...body, reconciliation: { ...reconciliation, ...diff } })).status, 409, JSON.stringify(diff));
        assert.deepEqual(readBack(patientId, therapyId), before);
    }
    assert.equal((await post({ ...body, status: 'active', startDate: '2025-01-01' })).status, 400);
    assert.equal((await post({ ...body, dossierReview: true })).status, 400);
    assert.deepEqual(readBack(patientId, therapyId), before);
    const id = nextId('concurrent');
    assert.equal((await post({ ...body, id, reconciliation: undefined, status: 'active', startDate: '2025-01-02' })).status, 201);
    const current = readBack(patientId, therapyId);
    for (const expected of [[], [{ id, version: 2 }], [{ id: nextId('other'), version: 1 }]]) {
        assert.equal((await post({ ...body, reconciliation: { ...proof, therapies: expected } })).status, 409);
        assert.deepEqual(readBack(patientId, therapyId), current);
    }
    const updated = { ...body, drugName: 'Synthetic B', reconciliation: { ...proof, therapies: [{ id, version: 1 }] } };
    assert.equal((await post(updated)).status, 201);
    const saved = readBack(patientId, therapyId);
    assert.equal(saved.audit.length, 2);
    assert.deepEqual(sql.prepare('SELECT source_entry_id, status FROM therapies WHERE id=?').get(therapyId), { source_entry_id: entry.id, status: 'unverified' });
    assert.equal((await post(updated)).status, 409);
    assert.deepEqual(readBack(patientId, therapyId), saved);
});

test('Reconciliation refuses stale evidence on the real profile route without changing the profile or its audit', async () => {
    const { patientId, therapyId, proof } = reconciliationFixture();
    const route = await import('../app/api/patients/[id]/route.ts');
    const put = (reconciliation: unknown) => route.PUT(request('PUT', { version: 1, phone: 'ENC:synthetic:phone', reconciliation }, 'web'),
        { params: Promise.resolve({ id: patientId }) });
    const read = () => [readBack(patientId, therapyId), sql.prepare('SELECT * FROM audit_events WHERE subject_ref=?').all(patientId)];
    const before = read();
    const other = reconciliationFixture();
    for (const stale of [{ ...proof, entry: { ...proof.entry, version: 3 } }, { ...proof, currentness: { ...proof.currentness, revision: 3 } },
        { ...proof, entry: other.proof.entry }, other.proof, null]) {
        assert.equal((await put(stale)).status, 409);
        assert.deepEqual(read(), before);
    }
    assert.equal((await put(proof)).status, 200);
    assert.deepEqual(sql.prepare('SELECT version, phone FROM patients WHERE id=?').get(patientId), { version: 2, phone: 'ENC:synthetic:phone' });
    assert.equal(sql.prepare('SELECT * FROM audit_events WHERE subject_ref=?').all(patientId).length, 1);
});

test('retiring the session while encrypting the therapy prevents the POST', async t => {
    clientDb.setKey(await generateMasterKey());
    t.after(() => clientDb.setKey(null));
    const signal = clientDb.getSessionReadSignal();
    const dispatch = t.mock.method(globalThis, 'fetch', async () => Response.json({ id: 'unexpected' }));
    const pending = clientDb.therapies.add({ id: 'held', patientId: 'synthetic', drugName: 'A', dosage: '5 mg',
        status: 'unverified', startDate: null, createdAt: new Date() }, { signal });
    clientDb.setKey(null);
    assert.equal(signal.aborted, true);
    await assert.rejects(pending, { name: 'AbortError' });
    assert.equal(dispatch.mock.callCount(), 0);
});

test('Web PUT unlinks the diagnosis only for explicit null and keeps it when the fields are omitted', async () => {
    const ids = seed('web-diagnosis-unlink', true);
    sql.prepare('UPDATE therapies SET diagnosis_name=? WHERE id=?').run('ENC:synthetic:name', ids.therapyId);
    const link = () => {
        const row: unknown = readBack(ids.patientId, ids.therapyId).therapy;
        assert.ok(row && typeof row === 'object' && 'diagnosis_code' in row && 'diagnosis_name' in row && 'version' in row);
        return [row.diagnosis_code, row.diagnosis_name, row.version];
    };
    const changedFields = () => {
        const event: unknown = readBack(ids.patientId, ids.therapyId).audit.at(-1);
        assert.ok(event && typeof event === 'object' && 'redacted_metadata' in event && typeof event.redacted_metadata === 'string');
        const metadata: unknown = JSON.parse(event.redacted_metadata);
        assert.ok(metadata && typeof metadata === 'object' && 'changedFields' in metadata && Array.isArray(metadata.changedFields));
        return metadata.changedFields.filter(name => typeof name === 'string' && name.startsWith('diagnosis'));
    };
    const [code, name] = link();
    assert.ok(code !== null && name !== null);
    assert.equal((await invoke('web', 'PUT', ids, { version: 3, dosage: 'ENC:synthetic:kept' })).status, 200);
    assert.deepEqual(link(), [code, name, 4]);
    assert.deepEqual(changedFields(), []);
    assert.equal((await invoke('web', 'PUT', ids, { version: 4, diagnosisCode: null, diagnosisName: null })).status, 200);
    assert.deepEqual(link(), [null, null, 5]);
    assert.deepEqual(changedFields(), ['diagnosisCode', 'diagnosisName']);
});
