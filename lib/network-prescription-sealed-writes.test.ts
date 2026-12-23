import { installNetworkPatientCookieFixture, syntheticNetworkPatientAuthority } from './network-patient-authority-test-fixture';
import { clearAllSessions } from './security/server-session';
import { bindSyntheticArchiveSessions, syntheticArchiveRequest } from './security/web-auth-lifecycle-owner-test-fixture';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import test from 'node:test';
import Database from 'better-sqlite3';
import { commitTerritorialPackTransition } from './territorial-pack-store';
import { TERRITORIAL_PACK_SCHEMA } from './territorial-packs';

const load = createRequire(import.meta.url);
const dir = mkdtempSync(join(process.env.MEDIFLOW_DATA_DIR!, 'network-prescription-sealed-'));
process.env.MEDIFLOW_DATA_DIR = dir;
const state = { authority: null as ReturnType<typeof syntheticNetworkPatientAuthority> | null };
(globalThis as unknown as Record<symbol, typeof state>)[Symbol.for(dir)] = state;
const paired = join(dir, 'paired.cjs');
writeFileSync(paired, `const state=globalThis[Symbol.for(${JSON.stringify(dir)})];
exports.requireNetworkWriteContext=async(request)=>({ok:true,context:{...state.authority,request}});
exports.requireNetworkCapabilityContext=exports.requireNetworkWriteContext;`);
const auth = join(dir, 'auth.cjs');
writeFileSync(auth, `exports.requireSession=async()=>({id:'synthetic-session',userId:'synthetic-user',role:'admin',authChannel:'web'});
exports.unauthorizedResponse=()=>Response.json({error:'Unauthorized'},{status:401});`);
const seams: Record<string, string> = { '@/lib/network-write-context': pathToFileURL(paired).href, '@/lib/security/server-auth': pathToFileURL(auth).href };
const { registerHooks } = load('node:module') as {
    registerHooks: (hooks: { resolve: (specifier: string, context: unknown,
        next: (specifier: string, context: unknown) => { url: string }) => { url: string; shortCircuit?: boolean } }) => { deregister: () => void };
};
const hooks = registerHooks({ resolve(specifier, context, next) {
    return seams[specifier] ? { url: seams[specifier], shortCircuit: true } : next(specifier, context);
} });
const { dbServer, openDbServer } = load('./db-server.ts') as typeof import('./db-server.ts');
const archiveGeneration = bindSyntheticArchiveSessions('synthetic-session');
openDbServer();
state.authority = syntheticNetworkPatientAuthority(dbServer, 'synthetic-amb', {
    userId: 'synthetic-user', capabilities: ['network.replica.write-service-prescriptions', 'network.replica.write-prosthetic-prescriptions'],
});
const cleanupCookies = installNetworkPatientCookieFixture(dir, { cookies: new Map([['ambulatory_id', 'synthetic-amb']]) });
const sql = new Database(join(dir, 'medical.db'));
sql.prepare("INSERT INTO ambulatories(id,name,type) VALUES ('synthetic-amb','Sede sintetica','live')").run();
sql.prepare("INSERT INTO patients(id,first_name,last_name,tax_code) VALUES ('synthetic-patient','Persona','Sintetica','SYN-SEALED')").run();
sql.prepare("INSERT INTO patients_to_ambulatories(patient_id,ambulatory_id) VALUES ('synthetic-patient','synthetic-amb')").run();
sql.prepare("INSERT INTO prosthetic_prescriptions(id,patient_id,prescribed_at,description,version) VALUES ('historic-prosthetic','synthetic-patient',1767225600,'Testo storico in chiaro',1)").run();
sql.prepare("INSERT INTO service_prescriptions(id,patient_id,prescribed_at,service_name,version) VALUES ('historic-service','synthetic-patient',1767225600,'Testo storico in chiaro',1)").run();
sql.prepare("INSERT INTO service_prescription_items(id,patient_id,prescription_id,service_name,version) VALUES ('historic-item','synthetic-patient','historic-service','Testo storico in chiaro',1)").run();
commitTerritorialPackTransition(openDbServer(), { schemaVersion: TERRITORIAL_PACK_SCHEMA, preset: 'core+it+lom', expectedRevision: 0, confirmed: true },
    { actorType: 'system', actorRef: 'synthetic-sealed-fixture', sourceSurface: 'job' }, () => {});
test.after(() => {
    clearAllSessions(); cleanupCookies(); sql.close(); dbServer.$client.close(); hooks.deregister();
    delete (globalThis as unknown as Record<symbol, typeof state>)[Symbol.for(dir)];
    rmSync(dir, { recursive: true, force: true });
});

type Route = { GET?: (request: Request) => Promise<Response>; POST?: (request: Request) => Promise<Response>; PUT?: (request: Request, context: { params: Promise<{ id: string }> }) => Promise<Response> };
const sealed = 'ENC:c3ludGhldGlj:c3ludGhldGlj';
const families = [
    { table: 'prosthetic_prescriptions', column: 'description', field: 'description', historic: 'historic-prosthetic', unprotected: { isoCode: '06.12.03' },
        create: { patientId: 'synthetic-patient', prescribedAt: '2026-01-01' },
        routes: [load('../app/api/v1/network/prosthetic-prescriptions/route.ts'), load('../app/api/v1/network/prosthetic-prescriptions/[id]/route.ts')] as Route[] },
    { table: 'service_prescriptions', column: 'service_name', field: 'serviceName', historic: 'historic-service', unprotected: { priority: 'routine' },
        create: { patientId: 'synthetic-patient', prescribedAt: '2026-01-01' },
        routes: [load('../app/api/v1/network/service-prescriptions/route.ts'), load('../app/api/v1/network/service-prescriptions/[id]/route.ts')] as Route[] },
    { table: 'service_prescription_items', column: 'service_name', field: 'serviceName', historic: 'historic-item', unprotected: { ordinal: 2 },
        create: { patientId: 'synthetic-patient', prescriptionId: 'historic-service' },
        routes: [load('../app/api/v1/network/service-prescription-items/route.ts'), load('../app/api/v1/network/service-prescription-items/[id]/route.ts')] as Route[] },
];
function request(method: string, body: unknown) {
    return syntheticArchiveRequest(archiveGeneration, 'http://127.0.0.1/api/v1/network/prescriptions', { method, body: JSON.stringify(body),
        headers: { ...Object.fromEntries(state.authority!.request.headers), 'content-type': 'application/json' } });
}
function snapshot() {
    const fresh = new Database(join(dir, 'medical.db'), { readonly: true });
    try { return JSON.stringify(['prosthetic_prescriptions', 'service_prescriptions', 'service_prescription_items', 'audit_events']
        .map(table => fresh.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all())); }
    finally { fresh.close(); }
}
const stored = (table: string, column: string, id: string) =>
    (sql.prepare(`SELECT ${column} AS value, version FROM ${table} WHERE id=?`).get(id) as { value: string; version: number });

for (const family of families) {
    const [collection, item] = family.routes;
    test(`${family.table}: paired create rejects plaintext before any write and stores the envelope`, async () => {
        const id = `${family.table}-created`;
        const before = snapshot();
        const rejected = await collection!.POST!(request('POST', { ...family.create, id, [family.field]: 'Testo sintetico in chiaro', notes: sealed }));
        const createRefusal = await rejected.text();
        assert.equal(rejected.status, 422, createRefusal);
        assert.equal(JSON.parse(createRefusal).code, 'ENCRYPTED_FIELD_REQUIRED');
        assert.equal(JSON.parse(createRefusal).field, family.field);
        assert.equal(JSON.parse(createRefusal).error, 'Aggiorna MediFlow su questo dispositivo per salvare la prescrizione. Quanto hai scritto resta nel modulo.');
        assert.equal(snapshot(), before);
        const accepted = await collection!.POST!(request('POST', { ...family.create, id, [family.field]: sealed }));
        assert.equal(accepted.status, 201, await accepted.text());
        assert.equal(stored(family.table, family.column, id).value, sealed);
    });
    test(`${family.table}: paired update rejects plaintext and keeps historical plaintext readable`, async () => {
        const context = { params: Promise.resolve({ id: family.historic }) };
        const before = snapshot();
        const rejected = await item!.PUT!(request('PUT', { version: stored(family.table, family.column, family.historic).version, notes: 'Nota sintetica in chiaro' }), context);
        const updateRefusal = await rejected.text();
        assert.equal(rejected.status, 422, updateRefusal);
        assert.equal(JSON.parse(updateRefusal).code, 'ENCRYPTED_FIELD_REQUIRED');
        assert.equal(JSON.parse(updateRefusal).field, 'notes');
        assert.equal(snapshot(), before);
        const untouched = await item!.PUT!(request('PUT', { version: stored(family.table, family.column, family.historic).version, ...family.unprotected }),
            { params: Promise.resolve({ id: family.historic }) });
        assert.equal(untouched.status, 200, await untouched.text());
        assert.equal(stored(family.table, family.column, family.historic).value, 'Testo storico in chiaro');
        const sealedUpdate = await item!.PUT!(request('PUT', { version: stored(family.table, family.column, family.historic).version, notes: sealed }),
            { params: Promise.resolve({ id: family.historic }) });
        assert.equal(sealedUpdate.status, 200, await sealedUpdate.text());
    });
}

const APP_SEALED = 'ENC:HIogd9d1quZ1G/BI:rp9qFS0P1+yfmqKM/NuqBONUyijWrdPfW9ZPazDLzOdAo/Mv0qYsM8h5xw8=';
const operatorKey = () => crypto.subtle.importKey('raw', new Uint8Array(32).fill(7), 'AES-GCM', true, ['encrypt', 'decrypt']);
const open = async (envelope: string) => {
    const { decryptData } = await import('./security/security');
    const [, iv, data] = envelope.split(':');
    return decryptData(data!, iv!, await operatorKey());
};
test('a prosthetic prescription sealed by the mobile app reads back on the Web, and one sealed by the Web reads back on the paired network', async () => {
    const [networkCollection] = families[0]!.routes;
    const web = load('../app/api/prosthetic-prescriptions/route.ts') as { GET: (request: Request) => Promise<Response>; POST: (request: Request) => Promise<Response> };
    const fromApp = await networkCollection!.POST!(request('POST', { id: 'from-app', patientId: 'synthetic-patient', prescribedAt: '2026-02-01', description: APP_SEALED }));
    assert.equal(fromApp.status, 201, await fromApp.text());
    const webRows = await (await web.GET(new Request('http://127.0.0.1/api/prosthetic-prescriptions?patientId=synthetic-patient'))).json() as { id: string; description: string }[];
    const appRow = webRows.find(row => row.id === 'from-app')!;
    assert.equal(appRow.description, APP_SEALED);
    assert.equal(await open(appRow.description), "Ausilio sintetico dall'app");

    const { encryptData } = await import('./security/security');
    const sealedByWeb = await encryptData('Ausilio sintetico dal Web', await operatorKey());
    const webEnvelope = `ENC:${sealedByWeb.iv}:${sealedByWeb.data}`;
    const fromWeb = await web.POST(request('POST', { id: 'from-web', patientId: 'synthetic-patient', prescribedAt: '2026-02-02', description: webEnvelope }));
    assert.equal(fromWeb.status, 201, await fromWeb.text());
    const networkRows = await (await networkCollection!.GET!(syntheticArchiveRequest(archiveGeneration,
        'http://127.0.0.1/api/v1/network/prosthetic-prescriptions?patientId=synthetic-patient',
        { headers: Object.fromEntries(state.authority!.request.headers) }))).json() as { id: string; description: string }[];
    const webRow = networkRows.find(row => row.id === 'from-web')!;
    assert.equal(webRow.description, webEnvelope);
    assert.equal(await open(webRow.description), 'Ausilio sintetico dal Web');
});

for (const [target, first] of [['performed', 'report_received'], ['booked', 'booked']] as const) {
    for (const reversed of [false, true]) test(`Apple 0.9.0: ${target} con risultati collegati, ordine inverso ${reversed}`, async () => {
        const parent = target + String(reversed);
        const children = [parent + '-a', parent + '-b'];
        sql.prepare("INSERT INTO service_prescriptions(id,patient_id,prescribed_at,service_name,status,version) VALUES (?,'synthetic-patient',1767225600,'Sintetica','prescribed',3)").run(parent);
        children.forEach((id, index) => {
            sql.prepare(`INSERT INTO service_prescription_items(id,patient_id,prescription_id,service_name,status,report_received_at,version)
                VALUES (?,'synthetic-patient',?,'Sintetica',?,?,2)`).run(id, parent, index ? 'prescribed' : first, !index && first === 'report_received' ? 1767300000 : null);
            sql.prepare(`INSERT INTO observations(id, patient_id, code_system, code, display, unit_system, unit_code, value, observed_at, source, service_prescription_item_id)
                VALUES (?, 'synthetic-patient', 'LOINC', 'SYN', 'Sintetica', 'UCUM', '1', '1', 1767300000, 'manual', ?)`).run(id, id);
        });
        const put = async (id: string, version: number, route: Route) => (await route.PUT!(request('PUT', {
            version, status: target, [target === 'performed' ? 'performedAt' : 'scheduledAt']: '2026-02-01T10:00:00Z',
        }), { params: Promise.resolve({ id }) })).status;
        const codes = [await put(parent, 3, families[1]!.routes[1]!)];
        for (const id of reversed ? children.reverse() : children) codes.push(await put(id, 2, families[2]!.routes[1]!));
        assert.deepEqual(codes, [200, 200, 200]);
        assert.deepEqual(sql.prepare('SELECT status,report_received_at,version FROM service_prescriptions WHERE id=?').raw().get(parent), [target, null, 4]);
        assert.deepEqual(sql.prepare('SELECT status,report_received_at,version FROM service_prescription_items WHERE prescription_id=?').raw().all(parent), [[target, null, 3], [target, null, 3]]);
    });
}

for (const active of [true, false]) test('Apple 0.9.0: annullo della voce dopo la ricetta, risultato attivo ' + active, async () => {
    const parent = 'cancel-' + active;
    const child = parent + '-item';
    sql.prepare("INSERT INTO service_prescriptions(id,patient_id,prescribed_at,service_name,status,version) VALUES (?,'synthetic-patient',1767225600,'Sintetica','prescribed',3)").run(parent);
    sql.prepare(`INSERT INTO service_prescription_items(id,patient_id,prescription_id,service_name,status,version)
        VALUES (?,'synthetic-patient',?,'Sintetica','prescribed',2)`).run(child, parent);
    sql.prepare(`INSERT INTO observations(id, patient_id, code_system, code, display, unit_system, unit_code, value, observed_at, source, service_prescription_item_id, deleted_at)
        VALUES (?, 'synthetic-patient', 'LOINC', 'SYN', 'Sintetica', 'UCUM', '1', '1', 1767300000, 'manual', ?, ?)`).run(child, child, active ? null : 1767310000);
    const pending = parent + '-pending';
    sql.prepare(`INSERT INTO service_prescription_items(id,patient_id,prescription_id,service_name,status,version)
        VALUES (?,'synthetic-patient',?,'Altra voce','prescribed',2)`).run(pending, parent);
    const put = (id: string, version: number, route: Route) => route.PUT!(request('PUT', { version, status: 'cancelled' }), { params: Promise.resolve({ id }) });
    assert.equal((await put(parent, 3, families[1]!.routes[1]!)).status, 200);
    const afterParent = () => sql.prepare('SELECT status, version FROM service_prescription_items WHERE id=?').raw().get(child);
    const expected = active ? ['prescribed', 2] : ['cancelled', 3];
    assert.deepEqual(afterParent(), expected);
    const echo = await put(pending, 2, families[2]!.routes[1]!);
    assert.equal(echo.status, 200);
    assert.deepEqual(sql.prepare('SELECT status, version FROM service_prescription_items WHERE id=?').raw().get(pending), ['cancelled', 3]);
    const response = await put(child, 2, families[2]!.routes[1]!);
    assert.deepEqual(afterParent(), expected);
    assert.equal(response.status, active ? 409 : 200);
    if (active) assert.equal((await response.json()).code, 'linked_result');
});
