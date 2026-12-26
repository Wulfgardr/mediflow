import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { installNetworkPatientCookieFixture, syntheticNetworkPatientAuthority } from './network-patient-authority-test-fixture';
import { issueSyntheticWebSessionContext } from './security/web-auth-lifecycle-owner-test-fixture';
import { syntheticLoopbackRequest, syntheticWebClientRequest } from './security/loopback-ingress-test-fixture';

const root = resolve(import.meta.dirname, '..');
const dataDir = mkdtempSync(join(tmpdir(), 'mediflow-list-isolation-'));
process.env.MEDIFLOW_DATA_DIR = dataDir;
process.env.MEDIFLOW_E2E_DISABLE_LEGACY_COPY = '1';
const { dbServer, openDbServer } = await import('./db-server.ts');
const sql = openDbServer();
const AMBULATORY = 'sede-sintetica';
const OPERATOR = 'operatore-sintetico';
sql.prepare("INSERT INTO ambulatories(id,name,type) VALUES (?,'Sede sintetica','live')").run(AMBULATORY);
const network = syntheticNetworkPatientAuthority(dbServer, AMBULATORY, { userId: OPERATOR, clientId: 'dispositivo-sintetico',
    capabilities: ['clinical-diary', 'checkups', 'observations', 'therapies', 'documents', 'prosthetic-prescriptions', 'service-prescriptions'].map(name => `network.replica.readonly-${name}`) });
assert.ok(network.session);
const web = issueSyntheticWebSessionContext({ id: OPERATOR, username: ['synthetic', 'patient', 'operator'].join('-'), role: 'admin' }, 'list-isolation');
const cookies = new Map([['ambulatory_id', AMBULATORY], ['mediflow_auth_control', web.controlId]]);
const removeCookies = installNetworkPatientCookieFixture(dataDir, { cookies, headers: syntheticWebClientRequest('http://127.0.0.1').headers });
test.after(() => { removeCookies(); sql.close(); rmSync(dataDir, { recursive: true, force: true }); });

const TABLES: Record<string, [columns: string, values: string]> = {
    entries: ['type,title,content,date', "'note','Voce sintetica','Testo sintetico',?"],
    checkups: ['title,status,date', "'Controllo sintetico','pending',?"],
    observations: ['code_system,code,display,unit_system,unit_code,value,observed_at', "'LOINC','8867-4','Misura sintetica','UCUM','/min','72',?"],
    therapies: ['drug_name,dosage,status,start_date', "'Farmaco sintetico','1 cp','active',?"],
    attachments: ['name,type,size,path,data,document_source_ref,document_revision,document_freshness_epoch,created_at', "'Allegato sintetico','text/plain',5,'sintetico.txt','CONTENUTO-SINTETICO',lower(hex(randomblob(32))),1,1,?"],
    prosthetic_prescriptions: ['description,prescribed_at', "'Ausilio sintetico',?"],
    service_prescriptions: ['service_name,prescribed_at', "'Prestazione sintetica',?"],
    siss_handoff_events: ['action,module_label,started_at', "'open','Modulo sintetico',?"],
};
for (const patient of ['pat-A', 'pat-B']) {
    sql.prepare("INSERT INTO patients(id,first_name,last_name,tax_code,birth_date) VALUES (?,'Persona','Sintetica',?,-315619200)").run(patient, `SYN-${patient}`);
    sql.prepare('INSERT INTO patients_to_ambulatories(patient_id,ambulatory_id) VALUES (?,?)').run(patient, AMBULATORY);
    for (const [table, [columns, values]] of Object.entries(TABLES)) for (const row of [1, 2]) {
        sql.prepare(`INSERT INTO ${table}(id,patient_id,${columns}) VALUES (?,?,${values})`).run(`${patient}-${row}`, patient, 1_790_000_000 + row);
    }
    for (const row of [1, 2]) sql.prepare("INSERT INTO service_prescription_items(id,patient_id,prescription_id,service_name) VALUES (?,?,?,'Voce sintetica')")
        .run(`${patient}-${row}`, patient, `${patient}-${row}`);
}

type Handler = (request: Request, context: { params: Promise<{ id: string }> }) => Promise<Response>;
const BY_QUERY: Record<string, () => Promise<{ GET: Handler }>> = {
    entries: () => import('../app/api/entries/route.ts'),
    checkups: () => import('../app/api/checkups/route.ts'),
    observations: () => import('../app/api/observations/route.ts'),
    therapies: () => import('../app/api/therapies/route.ts'),
    attachments: () => import('../app/api/attachments/route.ts'),
    'prosthetic-prescriptions': () => import('../app/api/prosthetic-prescriptions/route.ts'),
    'service-prescriptions': () => import('../app/api/service-prescriptions/route.ts'),
    'service-prescription-items': () => import('../app/api/service-prescription-items/route.ts'),
    'siss-handoffs': () => import('../app/api/siss-handoffs/route.ts'),
    'v1/network/prosthetic-prescriptions': () => import('../app/api/v1/network/prosthetic-prescriptions/route.ts'),
    'v1/network/service-prescriptions': () => import('../app/api/v1/network/service-prescriptions/route.ts'),
    'v1/network/service-prescription-items': () => import('../app/api/v1/network/service-prescription-items/route.ts'),
};
const BY_PATH: typeof BY_QUERY = {
    'v1/network/patients/[id]/entries': () => import('../app/api/v1/network/patients/[id]/entries/route.ts'),
    'v1/network/patients/[id]/checkups': () => import('../app/api/v1/network/patients/[id]/checkups/route.ts'),
    'v1/network/patients/[id]/observations': () => import('../app/api/v1/network/patients/[id]/observations/route.ts'),
    'v1/network/patients/[id]/therapies': () => import('../app/api/v1/network/patients/[id]/therapies/route.ts'),
    'v1/network/patients/[id]/attachments': () => import('../app/api/v1/network/patients/[id]/attachments/route.ts'),
};
const BY_AMBULATORY: typeof BY_QUERY = { patients: () => import('../app/api/patients/route.ts') };
const READS_ONE_PATIENT = ['system/purge-patient', 'v1/network/patients'];

async function read(route: string, query: Record<string, string>, id = '') {
    const { GET } = await (BY_QUERY[route] ?? BY_PATH[route] ?? BY_AMBULATORY[route])!();
    cookies.set('mediflow_session', route.startsWith('v1/') ? network.session!.id : web.session.id);
    const url = `http://127.0.0.1/api/${route.replace('[id]', id)}?${new URLSearchParams(query)}`;
    const response = await GET(syntheticLoopbackRequest(url, { headers: route.startsWith('v1/') ? network.request.headers : {} }), { params: Promise.resolve({ id }) });
    return { status: response.status, body: await response.text() };
}
async function rows(route: string, query: Record<string, string>, id?: string): Promise<Array<Record<string, unknown>>> {
    const { status, body } = await read(route, query, id);
    assert.equal(status, 200, `${route}: ${body}`);
    return JSON.parse(body);
}
const ids = (list: Array<Record<string, unknown>>) => list.map(row => row.id);

test('every list route that takes a patient is checked here', () => {
    const found = readdirSync(join(root, 'app/api'), { recursive: true, encoding: 'utf8' }).filter(path => path.endsWith('/route.ts'))
        .filter(path => /searchParams\.get\('patientId'\)/.test(readFileSync(join(root, 'app/api', path), 'utf8'))).map(path => path.slice(0, -'/route.ts'.length));
    assert.deepEqual(found.sort(), [...Object.keys(BY_QUERY), ...READS_ONE_PATIENT].sort());
});

for (const route of [...Object.keys(BY_QUERY), ...Object.keys(BY_PATH)]) test(`GET /api/${route} returns only the requested patient`, async () => {
    const list = (patient: string) => route in BY_QUERY ? rows(route, { patientId: patient }) : rows(route, {}, patient);
    const [a, b] = [await list('pat-A'), await list('pat-B')];
    assert.deepEqual([ids(a).sort(), ids(b).sort()], [['pat-A-1', 'pat-A-2'], ['pat-B-1', 'pat-B-2']]);
    assert.ok(!JSON.stringify(a).includes('pat-B') && !JSON.stringify(b).includes('pat-A'));
});

test('GET /api/patients returns only the patients of the selected ambulatory', async () => {
    sql.prepare("INSERT INTO ambulatories(id,name,type) VALUES ('altra-sede','Altra sede sintetica','live')").run();
    sql.prepare("INSERT INTO patients(id,first_name,last_name,tax_code) VALUES ('pat-C','Persona','Sintetica','SYN-pat-C')").run();
    sql.prepare("INSERT INTO patients_to_ambulatories(patient_id,ambulatory_id) VALUES ('pat-C','altra-sede')").run();
    assert.deepEqual(ids(await rows('patients', {})).sort(), ['pat-A', 'pat-B']);
    cookies.set('ambulatory_id', 'altra-sede');
    try { assert.deepEqual(ids(await rows('patients', {})), ['pat-C']); } finally { cookies.set('ambulatory_id', AMBULATORY); }
    assert.equal((await read('patients', { orderBy: 'notes' })).status, 400);
});

for (const route of ['entries', 'checkups', 'observations', 'therapies', 'attachments']) test(`GET /api/${route} sorts and pages inside the patient and refuses other columns`, async () => {
    const order = { patientId: 'pat-A', orderBy: route === 'therapies' ? 'startDate' : route === 'observations' ? 'observedAt' : route === 'attachments' ? 'createdAt' : 'date' };
    assert.deepEqual(ids(await rows(route, { ...order, orderDir: 'asc' })), ['pat-A-1', 'pat-A-2']);
    assert.deepEqual(ids(await rows(route, { ...order, orderDir: 'desc' })), ['pat-A-2', 'pat-A-1']);
    assert.deepEqual(ids(await rows(route, { ...order, orderDir: 'asc', limit: '1', offset: '1' })), ['pat-A-2']);
    assert.equal((await read(route, { patientId: 'pat-A', orderBy: 'patientId' })).status, 400);
});

test('the attachment list in metadata mode leaves the content out', async () => {
    const [metadata] = await rows('attachments', { patientId: 'pat-A', metadata: 'true' });
    const [full] = await rows('attachments', { patientId: 'pat-A' });
    assert.ok(metadata && !('data' in metadata));
    assert.equal(full?.data, 'CONTENUTO-SINTETICO');
});

test('a deleted row leaves the list and returns only on request', async () => {
    for (const route of ['entries', 'checkups', 'observations']) {
        sql.prepare(`UPDATE ${route} SET deleted_at=1790000009 WHERE id='pat-A-1'`).run();
        assert.deepEqual(ids(await rows(route, { patientId: 'pat-A' })), ['pat-A-2']);
        assert.deepEqual(ids(await rows(route, { patientId: 'pat-A', includeDeleted: 'true' })).sort(), ['pat-A-1', 'pat-A-2']);
        assert.equal((await rows(route, {})).length, 3);
    }
    sql.prepare("UPDATE therapies SET deleted_at=1790000009 WHERE id='pat-A-1'").run();
    assert.deepEqual(ids(await rows('therapies', { patientId: 'pat-A' })), ['pat-A-2']);
});
