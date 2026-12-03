import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdtempSync, readdirSync, rmSync, statSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import test from 'node:test';
import { installNetworkPatientCookieFixture, syntheticNetworkPatientAuthority } from './network-patient-authority-test-fixture';
import { bindSyntheticArchiveSessions, issueSyntheticWebSession } from './security/web-auth-lifecycle-owner-test-fixture';
import { syntheticLoopbackRequest } from './security/loopback-ingress-test-fixture';

const load = createRequire(import.meta.url);
const root = resolve(import.meta.dirname, '..');
const dataDir = mkdtempSync(join(tmpdir(), 'mediflow-trash-read-matrix-'));
process.env.MEDIFLOW_DATA_DIR = dataDir;
process.env.MEDIFLOW_E2E_DISABLE_LEGACY_COPY = '1';
const token = 'trash-read-matrix-synthetic-token';
const state: { session: unknown } = { session: null };
const stateKey = `trash-read-matrix-${dataDir}`;
(globalThis as unknown as Record<symbol, typeof state>)[Symbol.for(stateKey)] = state;
const seam = (name: string, source: string) => {
    const path = join(dataDir, name);
    writeFileSync(path, source, { mode: 0o600 });
    return pathToFileURL(path).href;
};
const replacements: Record<string, string> = {
    '@/lib/security/local-api-auth': seam('local-api-auth.cjs', `exports.requireLocalApiToken=(request)=>request.headers.get('authorization')==='Bearer ${token}'?null:Response.json({error:'Unauthorized'},{status:401});`),
    '@/lib/security/server-auth': seam('server-auth.cjs', `const state=globalThis[Symbol.for(${JSON.stringify(stateKey)})];
exports.requireSession=async()=>state.session;exports.readAuthenticatedWebSession=exports.requireSession;exports.requireSessionOrLocalToken=exports.requireSession;
exports.requireLocalApiActorSession=async(request)=>request.headers.get('authorization')==='Bearer ${token}'?{...state.session,authChannel:'native'}:null;
exports.unauthorizedResponse=()=>Response.json({error:'Unauthorized'},{status:401});exports.forbiddenResponse=()=>Response.json({error:'Forbidden'},{status:403});`),
};
const { registerHooks } = load('node:module') as { registerHooks: (hooks: { resolve: (specifier: string, context: unknown,
    next: (specifier: string, context: unknown) => { url: string }) => { url: string; shortCircuit?: boolean } }) => { deregister: () => void } };
const hooks = registerHooks({ resolve(specifier, context, next) {
    const url = replacements[specifier];
    return url ? { url, shortCircuit: true } : next(specifier, context);
} });
const { dbServer, openDbServer } = load('./db-server.ts') as typeof import('./db-server.ts');
const archiveGeneration = bindSyntheticArchiveSessions('trash-read-matrix');
const sql = openDbServer();
const CAPABILITIES = ['network.catalogs.readonly', 'network.fse.validate', 'network.replica.readonly-agenda', 'network.replica.readonly-checkups',
    'network.replica.readonly-clinical-diary', 'network.replica.readonly-clinical-diary-global', 'network.replica.readonly-documents',
    'network.replica.readonly-observations', 'network.replica.readonly-patients', 'network.replica.readonly-prosthetic-prescriptions',
    'network.replica.readonly-service-prescriptions', 'network.replica.readonly-therapies'];
const AMBULATORY = 'trash-matrix-ambulatory';
const ADMIN = 'trash-matrix-admin';
sql.prepare("INSERT INTO ambulatories(id,name,type) VALUES (?,'Sede sintetica','live')").run(AMBULATORY);
const network = syntheticNetworkPatientAuthority(dbServer, AMBULATORY, { userId: 'trash-matrix-admin', clientId: 'trash-matrix-device', capabilities: CAPABILITIES });
const webSession = issueSyntheticWebSession({ id: ADMIN, username: ADMIN, role: 'admin' }, 'trash-matrix') as unknown as Record<string, unknown>;
state.session = Object.fromEntries(['id', 'userId', 'username', 'role', 'authChannel', 'createdAt', 'expiresAt'].map(key => [key, webSession[key]]));
const cleanupCookies = installNetworkPatientCookieFixture(dataDir, { cookies: new Map([['ambulatory_id', AMBULATORY], ['mediflow_session', network.session!.id]]) });
test.after(() => { cleanupCookies(); hooks.deregister(); sql.close(); rmSync(dataDir, { recursive: true, force: true }); });

type Owner = 'cestino' | 'attiva';
const ids = (owner: Owner) => ({
    patient: `${owner}-scheda`, entry: `${owner}-voce`, checkup: `${owner}-controllo`, observation: `${owner}-osservazione`,
    therapy: `${owner}-terapia`, attachment: `${owner}-allegato`, prosthetic: `${owner}-protesica`, service: `${owner}-prestazione`,
    serviceItem: `${owner}-prestazione-voce`, handoff: `${owner}-siss`,
});
function seed(owner: Owner) {
    const id = ids(owner), text = owner === 'cestino' ? 'TESTO-CESTINO' : 'TESTO-ATTIVA';
    const day = Math.floor(Date.now() / 1000);
    const diagnoses = (owner === 'cestino' ? ['AA00', 'AA01'] : ['BA00']).map(code => ({ code, system: 'ICD-11', description: text }));
    sql.prepare('INSERT INTO patients(id,first_name,last_name,tax_code,birth_date,diagnoses) VALUES (?,?,?,?,?,?)')
        .run(id.patient, owner === 'cestino' ? 'Cestinata' : 'Attiva', 'Sintetica', `SYN-${owner.toUpperCase()}`, -315619200, JSON.stringify(diagnoses));
    sql.prepare('INSERT INTO patients_to_ambulatories(patient_id,ambulatory_id) VALUES (?,?)').run(id.patient, AMBULATORY);
    sql.prepare("INSERT INTO entries(id,patient_id,type,date,title,content,version) VALUES (?,?,'note',?,?,?,2)").run(id.entry, id.patient, day, `Titolo ${text}`, `Contenuto ${text}`);
    sql.prepare("INSERT INTO audit_events(event_id,event_type,occurred_at,outcome,actor_type,actor_ref,subject_type,subject_ref,source_surface) VALUES (?,'entry.updated',?,'success','user','trash-matrix-admin','entry',?,'web')").run(`${owner}-revisione`, day, id.entry);
    sql.prepare('INSERT INTO entry_revisions(event_id,entry_id,version,title,content,corrected_at) VALUES (?,?,1,?,?,?)').run(`${owner}-revisione`, id.entry, `Titolo precedente ${text}`, `Testo precedente ${text}`, day);
    sql.prepare("INSERT INTO checkups(id,patient_id,date,title,status) VALUES (?,?,?,?,'pending')").run(id.checkup, id.patient, day + 86400, `Controllo ${text}`);
    sql.prepare("INSERT INTO observations(id,patient_id,code_system,code,display,unit_system,unit_code,value,observed_at) VALUES (?,?,'synthetic-code-system','8867-4',?,'synthetic-unit-system','/min',72,?)").run(id.observation, id.patient, `Osservazione ${text}`, day);
    sql.prepare("INSERT INTO therapies(id,patient_id,drug_name,dosage,status,start_date) VALUES (?,?,?,'1 cp','active',?)").run(id.therapy, id.patient, `Farmaco ${text}`, day);
    sql.prepare("INSERT INTO attachments(id,patient_id,name,type,size,path,document_source_ref,document_revision,document_freshness_epoch) VALUES (?,?,?,'text/plain',5,'sintetico.txt',?,1,1)").run(id.attachment, id.patient, `Allegato ${text}`, (owner === 'cestino' ? 'c' : 'a').repeat(64));
    sql.prepare('INSERT INTO prosthetic_prescriptions(id,patient_id,prescribed_at,description) VALUES (?,?,?,?)').run(id.prosthetic, id.patient, day, `Protesica ${text}`);
    sql.prepare('INSERT INTO service_prescriptions(id,patient_id,prescribed_at,service_name) VALUES (?,?,?,?)').run(id.service, id.patient, day, `Prestazione ${text}`);
    sql.prepare('INSERT INTO service_prescription_items(id,patient_id,prescription_id,service_name) VALUES (?,?,?,?)').run(id.serviceItem, id.patient, id.service, `Voce ${text}`);
    sql.prepare("INSERT INTO siss_handoff_events(id,patient_id,action,module_label,started_at) VALUES (?,?,'open',?,?)").run(id.handoff, id.patient, `Modulo ${text}`, day);
}
seed('cestino'); seed('attiva');
const { deletePatientOperation } = load('./patient-delete-operation.ts') as typeof import('./patient-delete-operation.ts');
const version = sql.prepare('SELECT version FROM patients WHERE id=?').pluck().get(ids('cestino').patient) as number;
assert.equal(deletePatientOperation({ patientId: ids('cestino').patient, expectedVersion: version, deletionReason: 'Sintetico',
    audit: { archiveGeneration, actorType: 'user', actorRef: 'trash-matrix-admin', sourceSurface: 'web', flags: [] } }).status, 200);

type Channel = 'web' | 'v1' | 'network';
type Cell = { route: string; channel: Channel; query?: (owner: Owner) => Record<string, string>; params?: (owner: Owner) => Record<string, string>; global?: true;
    headers?: Record<string, string>; control?: string; count?: { read: (body: string) => number; afterRestore: number } };
const patientQuery = (owner: Owner) => ({ patientId: ids(owner).patient });
const patientParam = (owner: Owner) => ({ id: ids(owner).patient });
const CELLS: Cell[] = [
    { route: 'entries', channel: 'web', query: patientQuery },
    { route: 'entries', channel: 'web', global: true },
    { route: 'checkups', channel: 'web', query: patientQuery },
    { route: 'checkups', channel: 'web', global: true },
    { route: 'observations', channel: 'web', query: patientQuery },
    { route: 'observations', channel: 'web', global: true },
    { route: 'therapies', channel: 'web', query: patientQuery },
    { route: 'therapies', channel: 'web', global: true },
    { route: 'attachments', channel: 'web', query: patientQuery },
    { route: 'attachments', channel: 'web', global: true },
    { route: 'attachments/[id]', channel: 'web', params: owner => ({ id: ids(owner).attachment }) },
    { route: 'attachments/[id]/content', channel: 'web', params: owner => ({ id: ids(owner).attachment }), control: 'a'.repeat(64) },
    { route: 'patients/[id]/entry-revisions/[entryId]', channel: 'web', params: owner => ({ id: ids(owner).patient, entryId: ids(owner).entry }) },
    { route: 'patients', channel: 'web', global: true },
    { route: 'patients/[id]', channel: 'web', params: patientParam },
    { route: 'prosthetic-prescriptions', channel: 'web', query: patientQuery },
    { route: 'prosthetic-prescriptions', channel: 'web', global: true },
    { route: 'service-prescriptions', channel: 'web', query: patientQuery },
    { route: 'service-prescriptions', channel: 'web', global: true },
    { route: 'service-prescription-items', channel: 'web', query: patientQuery },
    { route: 'service-prescription-items', channel: 'web', global: true },
    { route: 'siss-handoffs', channel: 'web', query: patientQuery },
    { route: 'siss-handoffs', channel: 'web', global: true },
    { route: 'fse/validate-patient', channel: 'web', query: patientQuery },
    { route: 'system/icd11-reference-count', channel: 'web', global: true,
        count: { read: body => JSON.parse(body).plainCount, afterRestore: 3 } },
    { route: 'v1/patients', channel: 'v1', global: true },
    { route: 'v1/patients/[id]', channel: 'v1', params: patientParam },
    { route: 'v1/patients/[id]/entries', channel: 'v1', params: patientParam },
    { route: 'v1/patients/[id]/entries/[entryId]', channel: 'v1', params: owner => ({ id: ids(owner).patient, entryId: ids(owner).entry }) },
    { route: 'v1/patients/[id]/checkups', channel: 'v1', params: patientParam },
    { route: 'v1/patients/[id]/checkups/[checkupId]', channel: 'v1', params: owner => ({ id: ids(owner).patient, checkupId: ids(owner).checkup }) },
    { route: 'v1/patients/[id]/observations', channel: 'v1', params: patientParam },
    { route: 'v1/patients/[id]/observations/[observationId]', channel: 'v1', params: owner => ({ id: ids(owner).patient, observationId: ids(owner).observation }) },
    { route: 'v1/patients/[id]/therapies', channel: 'v1', params: patientParam },
    { route: 'v1/patients/[id]/therapies/[therapyId]', channel: 'v1', params: owner => ({ id: ids(owner).patient, therapyId: ids(owner).therapy }) },
    { route: 'v1/network/patients', channel: 'network', global: true },
    { route: 'v1/network/patients/[id]', channel: 'network', params: patientParam },
    { route: 'v1/network/entries', channel: 'network', global: true },
    { route: 'v1/network/checkups', channel: 'network', global: true },
    { route: 'v1/network/patients/[id]/entries', channel: 'network', params: patientParam },
    { route: 'v1/network/patients/[id]/entries/[entryId]', channel: 'network', params: owner => ({ id: ids(owner).patient, entryId: ids(owner).entry }) },
    { route: 'v1/network/patients/[id]/checkups', channel: 'network', params: patientParam },
    { route: 'v1/network/patients/[id]/checkups/[checkupId]', channel: 'network', params: owner => ({ id: ids(owner).patient, checkupId: ids(owner).checkup }) },
    { route: 'v1/network/patients/[id]/observations', channel: 'network', params: patientParam },
    { route: 'v1/network/patients/[id]/observations/[observationId]', channel: 'network', params: owner => ({ id: ids(owner).patient, observationId: ids(owner).observation }) },
    { route: 'v1/network/patients/[id]/therapies', channel: 'network', params: patientParam },
    { route: 'v1/network/patients/[id]/therapies/[therapyId]', channel: 'network', params: owner => ({ id: ids(owner).patient, therapyId: ids(owner).therapy }) },
    { route: 'v1/network/patients/[id]/attachments', channel: 'network', params: patientParam },
    { route: 'v1/network/patients/[id]/attachments/[attachmentId]', channel: 'network', params: owner => ({ id: ids(owner).patient, attachmentId: ids(owner).attachment }) },
    { route: 'v1/network/patients/[id]/open-loops', channel: 'network', params: patientParam },
    { route: 'v1/network/patients/[id]/entries/[entryId]/revisions', channel: 'network', params: owner => ({ id: ids(owner).patient, entryId: ids(owner).entry }) },
    { route: 'v1/network/fse/validate-patient', channel: 'network', query: patientQuery },
    { route: 'v1/network/analytics/demographics', channel: 'network', global: true, query: () => ({ minAge: '0', maxAge: '120', timeZone: 'Europe/Rome' }),
        headers: { 'x-mediflow-expected-ambulatory-id': AMBULATORY }, count: { read: body => JSON.parse(body).stats.totalInRange, afterRestore: 2 } },
    { route: 'v1/network/prosthetic-prescriptions', channel: 'network', query: patientQuery },
    { route: 'v1/network/service-prescriptions', channel: 'network', query: patientQuery },
    { route: 'v1/network/service-prescription-items', channel: 'network', query: patientQuery },
];

const MARKERS = { identity: ['Cestinata', 'SYN-CESTINO'], text: ['TESTO-CESTINO'], reference: ['cestino-', 'c'.repeat(64)] };
function request(cell: Cell, owner: Owner): Request {
    const url = new URL(`http://127.0.0.1/api/${cell.route.replace(/\[(\w+)\]/g, (_, key) => (cell.params?.(owner) ?? {})[key] ?? key)}`);
    for (const [key, value] of Object.entries(cell.query?.(owner) ?? {})) url.searchParams.set(key, value);
    const headers = new Headers(cell.channel === 'network' ? network.request.headers : cell.channel === 'v1' ? { authorization: `Bearer ${token}` } : {});
    for (const [key, value] of Object.entries(cell.headers ?? {})) headers.set(key, value);
    return syntheticLoopbackRequest(url, { headers });
}
type RouteModule = { GET: (request: Request, context: { params: Promise<Record<string, string>> }) => Promise<Response> };
const ROUTE_MODULES: Record<string, () => RouteModule> = {
    'entries': () => load('../app/api/entries/route.ts'),
    'checkups': () => load('../app/api/checkups/route.ts'),
    'observations': () => load('../app/api/observations/route.ts'),
    'therapies': () => load('../app/api/therapies/route.ts'),
    'attachments': () => load('../app/api/attachments/route.ts'),
    'attachments/[id]': () => load('../app/api/attachments/[id]/route.ts'),
    'attachments/[id]/content': () => load('../app/api/attachments/[id]/content/route.ts'),
    'patients/[id]/entry-revisions/[entryId]': () => load('../app/api/patients/[id]/entry-revisions/[entryId]/route.ts'),
    'patients': () => load('../app/api/patients/route.ts'),
    'patients/[id]': () => load('../app/api/patients/[id]/route.ts'),
    'prosthetic-prescriptions': () => load('../app/api/prosthetic-prescriptions/route.ts'),
    'service-prescriptions': () => load('../app/api/service-prescriptions/route.ts'),
    'service-prescription-items': () => load('../app/api/service-prescription-items/route.ts'),
    'siss-handoffs': () => load('../app/api/siss-handoffs/route.ts'),
    'fse/validate-patient': () => load('../app/api/fse/validate-patient/route.ts'),
    'system/icd11-reference-count': () => load('../app/api/system/icd11-reference-count/route.ts'),
    'v1/patients': () => load('../app/api/v1/patients/route.ts'),
    'v1/patients/[id]': () => load('../app/api/v1/patients/[id]/route.ts'),
    'v1/patients/[id]/entries': () => load('../app/api/v1/patients/[id]/entries/route.ts'),
    'v1/patients/[id]/entries/[entryId]': () => load('../app/api/v1/patients/[id]/entries/[entryId]/route.ts'),
    'v1/patients/[id]/checkups': () => load('../app/api/v1/patients/[id]/checkups/route.ts'),
    'v1/patients/[id]/checkups/[checkupId]': () => load('../app/api/v1/patients/[id]/checkups/[checkupId]/route.ts'),
    'v1/patients/[id]/observations': () => load('../app/api/v1/patients/[id]/observations/route.ts'),
    'v1/patients/[id]/observations/[observationId]': () => load('../app/api/v1/patients/[id]/observations/[observationId]/route.ts'),
    'v1/patients/[id]/therapies': () => load('../app/api/v1/patients/[id]/therapies/route.ts'),
    'v1/patients/[id]/therapies/[therapyId]': () => load('../app/api/v1/patients/[id]/therapies/[therapyId]/route.ts'),
    'v1/network/patients': () => load('../app/api/v1/network/patients/route.ts'),
    'v1/network/patients/[id]': () => load('../app/api/v1/network/patients/[id]/route.ts'),
    'v1/network/entries': () => load('../app/api/v1/network/entries/route.ts'),
    'v1/network/checkups': () => load('../app/api/v1/network/checkups/route.ts'),
    'v1/network/patients/[id]/entries': () => load('../app/api/v1/network/patients/[id]/entries/route.ts'),
    'v1/network/patients/[id]/entries/[entryId]': () => load('../app/api/v1/network/patients/[id]/entries/[entryId]/route.ts'),
    'v1/network/patients/[id]/checkups': () => load('../app/api/v1/network/patients/[id]/checkups/route.ts'),
    'v1/network/patients/[id]/checkups/[checkupId]': () => load('../app/api/v1/network/patients/[id]/checkups/[checkupId]/route.ts'),
    'v1/network/patients/[id]/observations': () => load('../app/api/v1/network/patients/[id]/observations/route.ts'),
    'v1/network/patients/[id]/observations/[observationId]': () => load('../app/api/v1/network/patients/[id]/observations/[observationId]/route.ts'),
    'v1/network/patients/[id]/therapies': () => load('../app/api/v1/network/patients/[id]/therapies/route.ts'),
    'v1/network/patients/[id]/therapies/[therapyId]': () => load('../app/api/v1/network/patients/[id]/therapies/[therapyId]/route.ts'),
    'v1/network/patients/[id]/attachments': () => load('../app/api/v1/network/patients/[id]/attachments/route.ts'),
    'v1/network/patients/[id]/attachments/[attachmentId]': () => load('../app/api/v1/network/patients/[id]/attachments/[attachmentId]/route.ts'),
    'v1/network/patients/[id]/open-loops': () => load('../app/api/v1/network/patients/[id]/open-loops/route.ts'),
    'v1/network/patients/[id]/entries/[entryId]/revisions': () => load('../app/api/v1/network/patients/[id]/entries/[entryId]/revisions/route.ts'),
    'v1/network/fse/validate-patient': () => load('../app/api/v1/network/fse/validate-patient/route.ts'),
    'v1/network/analytics/demographics': () => load('../app/api/v1/network/analytics/demographics/route.ts'),
    'v1/network/prosthetic-prescriptions': () => load('../app/api/v1/network/prosthetic-prescriptions/route.ts'),
    'v1/network/service-prescriptions': () => load('../app/api/v1/network/service-prescriptions/route.ts'),
    'v1/network/service-prescription-items': () => load('../app/api/v1/network/service-prescription-items/route.ts'),
};
async function call(cell: Cell, owner: Owner) {
    const handler = ROUTE_MODULES[cell.route]!();
    const response = await handler.GET(request(cell, owner), { params: Promise.resolve(cell.params?.(owner) ?? {}) });
    return { status: response.status, body: await response.text() };
}
function verdict(body: string, count?: Cell['count']): string {
    if (count && count.read(body) !== 1) return 'trapela: conteggio';
    const found = (['identity', 'text', 'reference'] as const).filter(kind => MARKERS[kind].some(marker => body.includes(marker)))
        .map(kind => ({ identity: 'identità', text: 'testo clinico', reference: 'riferimenti alla scheda' })[kind]);
    return found.length ? `trapela: ${found.join(', ')}` : 'esclude';
}

const NOT_PATIENT_BOUND: Record<string, string> = JSON.parse(readFileSync(new URL('./patient-trash-read-matrix.not-applicable.json', import.meta.url), 'utf8'));
function getRoutes(directory = join(root, 'app/api')): string[] {
    return readdirSync(directory).flatMap(name => {
        const path = join(directory, name);
        if (statSync(path).isDirectory()) return getRoutes(path);
        return name === 'route.ts' && /export (async function|function|const) GET\b/.test(readFileSync(path, 'utf8')) ? [relative(join(root, 'app/api'), directory)] : [];
    });
}

test('every GET route is either executed by the trash matrix or declared not patient-bound with a reason', () => {
    const executed = new Set(CELLS.map(cell => cell.route));
    assert.deepEqual([...executed].sort(), Object.keys(ROUTE_MODULES).sort());
    const unclassified = getRoutes().filter(route => !executed.has(route) && !NOT_PATIENT_BOUND[route]);
    assert.deepEqual(unclassified, [], 'Classify each new GET route: add a matrix cell, or a reason in patient-trash-read-matrix.not-applicable.json');
    for (const route of Object.keys(NOT_PATIENT_BOUND)) assert.ok(!executed.has(route) && getRoutes().includes(route), `Stale or duplicate classification: ${route}`);
});

const results: Array<{ cell: string; verdict: string; status: number }> = [];
for (const cell of CELLS) {
    const name = `${cell.channel} GET /api/${cell.route}${cell.global ? ' (elenco generale)' : ''}`;
    test(`${name} excludes a patient in the trash and still serves an active one`, async () => {
        const trashed = await call(cell, 'cestino');
        const active = await call(cell, 'attiva');
        results.push({ cell: name, verdict: verdict(trashed.body, cell.count), status: trashed.status });
        assert.equal(active.status, 200);
        assert.ok(cell.count ? cell.count.read(active.body) === 1 : active.body.includes(cell.control ?? 'attiva-'), `${name}: control did not return the active patient (${active.status} ${active.body.slice(0, 200)})`);
        assert.equal(verdict(trashed.body, cell.count), 'esclude', `${name}: ${trashed.status} ${trashed.body.slice(0, 300)}`);
    });
}
test('agent confirmation reads only an active patient', () => {
    const { agentConfirmationPatientState, AgentApplicationDenied } = load('./agent-visit-application.ts') as typeof import('./agent-visit-application.ts');
    assert.throws(() => agentConfirmationPatientState(ids('cestino').patient, version + 1), AgentApplicationDenied);
    assert.match(agentConfirmationPatientState(ids('attiva').patient, 1), /\S/);
});

test('the administrative trash still lists the patient and counts its records', async () => {
    const trash = load('../app/api/system/restore-patient/route.ts') as { GET: () => Promise<Response> };
    const listed = await trash.GET();
    assert.equal(listed.status, 200);
    assert.match(await listed.text(), /cestino-scheda/);
    const purge = load('../app/api/system/purge-patient/route.ts') as { GET: (request: Request) => Promise<Response> };
    const counted = await purge.GET(syntheticLoopbackRequest(`http://127.0.0.1/api/system/purge-patient?patientId=${ids('cestino').patient}`));
    const body = await counted.json() as { patientState: string; totalChildRows: number };
    assert.equal(body.patientState, 'soft-deleted');
    assert.ok(body.totalChildRows >= 10, String(body.totalChildRows));
});

test('after restore the ordinary reads serve the patient and its records again', async () => {
    const { buildPatientRestoreValues } = load('./patient-lifecycle.ts') as typeof import('./patient-lifecycle.ts');
    const { patients } = load('./schema.ts') as typeof import('./schema.ts');
    const { eq } = load('drizzle-orm') as typeof import('drizzle-orm');
    const current = sql.prepare('SELECT version FROM patients WHERE id=?').pluck().get(ids('cestino').patient) as number;
    dbServer.update(patients).set(buildPatientRestoreValues(current)).where(eq(patients.id, ids('cestino').patient)).run();
    for (const cell of CELLS) {
        const restored = await call(cell, 'cestino');
        assert.equal(restored.status, 200);
        if (cell.count) assert.equal(cell.count.read(restored.body), cell.count.afterRestore, cell.route);
        else assert.ok(restored.body.includes(cell.control?.replace(/a/g, 'c') ?? 'cestino-'), `${cell.channel} ${cell.route}: ${restored.status} ${restored.body.slice(0, 200)}`);
    }
});

test.after(() => { if (process.env.TRASH_READ_MATRIX_OUT) writeFileSync(process.env.TRASH_READ_MATRIX_OUT, JSON.stringify(results, null, 2)); });
