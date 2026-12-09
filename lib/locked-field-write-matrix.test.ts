import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { mkdtempSync, readdirSync, rmSync, statSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import Database from 'better-sqlite3';
import encryptedFields from './backup-encrypted-fields.json' with { type: 'json' };
import { LOCKED_DATA_PLACEHOLDER, LEGACY_LOCKED_DATA_PLACEHOLDER } from './locked-field-guard';
import test from 'node:test';
import ts from 'typescript';
import { installNetworkPatientCookieFixture, syntheticNetworkPatientAuthority } from './network-patient-authority-test-fixture';
import { bindSyntheticArchiveSessions, issueSyntheticWebSession } from './security/web-auth-lifecycle-owner-test-fixture';
import { syntheticLoopbackRequest } from './security/loopback-ingress-test-fixture';

const load = createRequire(import.meta.url);
const root = resolve(import.meta.dirname, '..');
const dataDir = mkdtempSync(join(tmpdir(), 'mediflow-locked-write-'));
process.env.MEDIFLOW_DATA_DIR = dataDir;
process.env.MEDIFLOW_E2E_DISABLE_LEGACY_COPY = '1';
const token = 'locked-write-matrix-synthetic-token';
const state: { session: unknown } = { session: null };
const stateKey = `locked-write-matrix-${dataDir}`;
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
const archiveGeneration = bindSyntheticArchiveSessions('locked-write-matrix');
const sql = openDbServer();
const CAPABILITIES = [
    'network.replica.write-patient-profile', 'network.replica.write-patient-lifecycle',
    'network.replica.write-clinical-diary', 'network.replica.write-therapies', 'network.replica.write-observations',
    'network.replica.write-checkups', 'network.replica.write-documents', 'network.replica.write-prosthetic-prescriptions',
    'network.replica.write-service-prescriptions',
    ...['network.catalogs.readonly', 'network.fse.validate', 'network.replica.readonly-agenda', 'network.replica.readonly-checkups',
    'network.replica.readonly-clinical-diary', 'network.replica.readonly-clinical-diary-global', 'network.replica.readonly-documents',
    'network.replica.readonly-observations', 'network.replica.readonly-patients', 'network.replica.readonly-prosthetic-prescriptions',
    'network.replica.readonly-service-prescriptions', 'network.replica.readonly-therapies']];
const AMBULATORY = 'locked-matrix-ambulatory';
const ADMIN = 'locked-matrix-admin';
sql.prepare("INSERT INTO ambulatories(id,name,type) VALUES (?,'Sede sintetica','live')").run(AMBULATORY);
const network = syntheticNetworkPatientAuthority(dbServer, AMBULATORY, { userId: 'locked-matrix-admin', clientId: 'locked-matrix-device', capabilities: CAPABILITIES });
const webSession = issueSyntheticWebSession({ id: ADMIN, username: ADMIN, role: 'admin' }, 'locked-matrix') as unknown as Record<string, unknown>;
state.session = Object.fromEntries(['id', 'userId', 'username', 'role', 'authChannel', 'createdAt', 'expiresAt'].map(key => [key, webSession[key]]));
const cleanupCookies = installNetworkPatientCookieFixture(dataDir, { cookies: new Map([['ambulatory_id', AMBULATORY], ['mediflow_session', network.session!.id]]) });
test.after(() => { cleanupCookies(); hooks.deregister(); dbServer.$client.close(); rmSync(dataDir, { recursive: true, force: true }); });

const ids = (owner: string) => ({
    patient: `${owner}-scheda`, entry: `${owner}-voce`, checkup: `${owner}-controllo`, observation: `${owner}-osservazione`,
    therapy: `${owner}-terapia`, attachment: `${owner}-allegato`, prosthetic: `${owner}-protesica`, service: `${owner}-prestazione`,
    serviceItem: `${owner}-prestazione-voce`, handoff: `${owner}-siss`,
});
function seed(owner: string) {
    const id = ids(owner), text = 'Testo sintetico';
    const day = Math.floor(Date.now() / 1000);
    sql.prepare('INSERT INTO patients(id,first_name,last_name,tax_code,birth_date) VALUES (?,?,?,?,?)').run(id.patient, 'Ada', 'Sintetica', `SYN-${owner.toUpperCase()}`, -315619200);
    sql.prepare('INSERT INTO patients_to_ambulatories(patient_id,ambulatory_id) VALUES (?,?)').run(id.patient, AMBULATORY);
    sql.prepare("INSERT INTO entries(id,patient_id,type,date,title,content,version) VALUES (?,?,'note',?,?,?,2)").run(id.entry, id.patient, day, `Titolo ${text}`, `Contenuto ${text}`);
    sql.prepare("INSERT INTO audit_events(event_id,event_type,occurred_at,outcome,actor_type,actor_ref,subject_type,subject_ref,source_surface) VALUES (?,'entry.updated',?,'success','user','locked-matrix-admin','entry',?,'web')").run(`${owner}-revisione`, day, id.entry);
    sql.prepare('INSERT INTO entry_revisions(event_id,entry_id,version,title,content,corrected_at) VALUES (?,?,1,?,?,?)').run(`${owner}-revisione`, id.entry, `Titolo precedente ${text}`, `Testo precedente ${text}`, day);
    sql.prepare("INSERT INTO checkups(id,patient_id,date,title,status) VALUES (?,?,?,?,'pending')").run(id.checkup, id.patient, day + 86400, `Controllo ${text}`);
    sql.prepare("INSERT INTO observations(id,patient_id,code_system,code,display,unit_system,unit_code,value,observed_at) VALUES (?,?,'synthetic-code-system','8867-4',?,'synthetic-unit-system','/min',72,?)").run(id.observation, id.patient, `Osservazione ${text}`, day);
    sql.prepare("INSERT INTO therapies(id,patient_id,drug_name,dosage,status,start_date) VALUES (?,?,?,'1 cp','active',?)").run(id.therapy, id.patient, `Farmaco ${text}`, day);
    sql.prepare("INSERT INTO attachments(id,patient_id,name,type,size,path,document_source_ref,document_revision,document_freshness_epoch) VALUES (?,?,?,'text/plain',5,'sintetico.txt',?,1,1)").run(id.attachment, id.patient, `Allegato ${text}`, sourceRef(id));
    sql.prepare('INSERT INTO prosthetic_prescriptions(id,patient_id,prescribed_at,description) VALUES (?,?,?,?)').run(id.prosthetic, id.patient, day, `Protesica ${text}`);
    sql.prepare('INSERT INTO service_prescriptions(id,patient_id,prescribed_at,service_name) VALUES (?,?,?,?)').run(id.service, id.patient, day, `Prestazione ${text}`);
    sql.prepare('INSERT INTO service_prescription_items(id,patient_id,prescription_id,service_name) VALUES (?,?,?,?)').run(id.serviceItem, id.patient, id.service, `Voce ${text}`);
    sql.prepare('INSERT INTO conversations(id,title) VALUES (?,?)').run(id.patient, text);
    sql.prepare("INSERT INTO siss_handoff_events(id,patient_id,action,module_label,started_at) VALUES (?,?,'open',?,?)").run(id.handoff, id.patient, `Modulo ${text}`, day);
}
type Table = keyof typeof encryptedFields;
type Method = 'POST' | 'PUT' | 'DELETE';
type Seed = ReturnType<typeof ids>;
type Body = Record<string, unknown>;
type Cell = {
    route: string; method: Method; table: Table; fields: string[]; params?: (id: Seed) => Record<string, string>;
    body: (id: Seed) => Body; legacyRefusal?: true; wire?: (body: Body, value: string | null, field: string, id: Seed) => Body;
};
const when = '2026-01-01T00:00:00.000Z';
const sealed = 'ENC:' + 'A'.repeat(16) + ':' + 'A'.repeat(32);
const sourceRef = (id: Seed) => createHash('sha256').update(id.attachment).digest('hex');
const expected = (id: Seed) => ({ sourceRef: sourceRef(id), revision: 1, freshnessEpoch: 1 });
const versioned = () => ({ version: 1 });
const item = (name: keyof Seed) => (id: Seed) => ({ id: id[name] });
const clinical = {
    therapies: { drugName: 'Farmaco sintetico', dosage: '1 cp', startDate: when, status: 'active' },
    checkups: { title: 'Controllo sintetico', date: when, status: 'pending' },
    observations: { codeSystem: 'LOINC', code: '8867-4', display: 'Misura sintetica', unitSystem: 'UCUM', unitCode: '/min', value: '72', observedAt: when },
};
const patientCreate = (id: Seed) => ({ id: 'nuova-' + id.patient, firstName: 'Ada', lastName: 'Sintetica', taxCode: 'NEW-SYNTHETIC', ambulatoryId: AMBULATORY });
const cells: Cell[] = [
    { route: 'patients', method: 'POST', table: 'patients', fields: encryptedFields.patients, body: patientCreate },
    { route: 'patients/[id]', method: 'PUT', table: 'patients', fields: encryptedFields.patients.filter(field => field !== 'deletionReason'), params: item('patient'), body: () => ({ version: 1, firstName: 'Alfa' }) },
    { route: 'patients/[id]', method: 'DELETE', table: 'patients', fields: ['deletionReason'], params: item('patient'), body: versioned },
    { route: 'attachments', method: 'POST', table: 'attachments', fields: encryptedFields.attachments, body: id => ({ patientId: id.patient, name: 'prova.txt', path: 'prova.txt', type: 'text/plain', size: 5, data: 'data:text/plain;base64,YQ==' }) },
    { route: 'attachments/[id]', method: 'PUT', table: 'attachments', fields: ['summarySnapshot', 'parseEvidenceArtifactSnapshot'], params: item('attachment'), body: id => ({ patientId: id.patient, expected: expected(id) }) },
    { route: 'attachments/[id]/content', method: 'PUT', table: 'attachments', fields: ['data'], params: item('attachment'), body: id => ({ expected: expected(id) }), wire: (body, value) => ({ ...body, replacement: value }), legacyRefusal: true },
    { route: 'conversations', method: 'POST', table: 'conversations', fields: encryptedFields.conversations, body: () => ({}) },
    { route: 'conversations/[id]', method: 'PUT', table: 'conversations', fields: encryptedFields.conversations, params: item('patient'), body: () => ({}) },
    { route: 'messages', method: 'POST', table: 'messages', fields: encryptedFields.messages, body: id => ({ conversationId: id.patient, content: 'Sintetico', role: 'user', attachmentType: 'file' }) },
    { route: 'siss-handoffs', method: 'POST', table: 'siss_handoff_events', fields: encryptedFields.siss_handoff_events, body: id => ({ patientId: id.patient, action: 'menu.open' }) },
    { route: 'siss-handoffs/[id]', method: 'PUT', table: 'siss_handoff_events', fields: encryptedFields.siss_handoff_events, params: item('handoff'), body: id => ({ patientId: id.patient, version: 1 }) },
    { route: 'entries', method: 'POST', table: 'entries', fields: encryptedFields.entries.filter(field => field !== 'deletionReason'),
        body: id => ({ patientId: id.patient, type: 'note', title: sealed, content: sealed, date: when }), legacyRefusal: true },
    { route: 'entries/[id]', method: 'PUT', table: 'entries', fields: encryptedFields.entries,
        params: item('entry'), body: () => ({ version: 2 }), legacyRefusal: true },
    { route: 'entries/[id]', method: 'DELETE', table: 'entries', fields: ['deletionReason'],
        params: item('entry'), body: () => ({ version: 2 }) },
];
for (const table of ['therapies', 'checkups', 'observations'] as const) {
    const ID = { therapies: 'therapy', checkups: 'checkup', observations: 'observation' } as const;
    cells.push(
        { route: table, method: 'POST', table, fields: encryptedFields[table].filter(field => field !== 'deletionReason'), body: id => ({ patientId: id.patient, ...clinical[table] }) },
        { route: table + '/[id]', method: 'PUT', table, fields: encryptedFields[table].filter(field => table !== 'therapies' || field !== 'deletionReason'), params: item(ID[table]), body: versioned },
        { route: table + '/[id]', method: 'DELETE', table, fields: ['deletionReason'], params: item(ID[table]), body: versioned },
    );
}
for (const [table, route, idKey] of [
    ['prosthetic_prescriptions', 'prosthetic-prescriptions', 'prosthetic'],
    ['service_prescriptions', 'service-prescriptions', 'service'],
    ['service_prescription_items', 'service-prescription-items', 'serviceItem'],
] as const) {
    cells.push(
        { route, method: 'POST', table, fields: encryptedFields[table], body: id => ({
            patientId: id.patient,
            ...(idKey === 'prosthetic' ? { prescribedAt: when, description: 'Ausilio sintetico', category: 'prosthetic' }
                : idKey === 'service' ? { prescribedAt: when, serviceName: 'Prestazione sintetica', category: 'specialist' }
                : { prescriptionId: id.service, ordinal: 2, serviceName: 'Voce sintetica' }),
        }) },
        { route: route + '/[id]', method: 'PUT', table, fields: encryptedFields[table], params: item(idKey), body: versioned },
    );
}

const webCells = [...cells];
for (const namespace of ['v1', 'v1/network'] as const) {
    for (const cell of webCells) {
        const scoped = namespace === 'v1/network';
        const routing = { entries: ['entryId', 'entry'], therapies: ['therapyId', 'therapy'],
            checkups: ['checkupId', 'checkup'], observations: ['observationId', 'observation'] } as const;
        if (cell.table in routing) {
            if (scoped && cell.method === 'DELETE') continue;
            const [param, key] = routing[cell.table as keyof typeof routing];
            cells.push({ ...cell, route: namespace + '/patients/[id]/' + cell.table + (cell.method === 'POST' ? '' : '/[' + param + ']'),
                params: id => ({ id: id.patient, [param]: id[key] }), body: id => {
                    const body = cell.body(id); delete body.patientId; return body;
                }, legacyRefusal: true });
        } else if (cell.table === 'patients') {
            cells.push({ ...cell, route: namespace + '/' + cell.route, legacyRefusal: true,
                fields: cell.method === 'DELETE' ? cell.fields : encryptedFields.patients,
                body: id => {
                    const body = cell.body(id);
                    if (scoped && cell.method === 'POST') delete body.ambulatoryId;
                    return body;
                } });
        } else if (scoped && ['prosthetic_prescriptions', 'service_prescriptions', 'service_prescription_items'].includes(cell.table)) {
            cells.push({ ...cell, route: namespace + '/' + cell.route, legacyRefusal: true, body: id => {
                const body = cell.body(id);
                for (const field of cell.fields) if (Object.hasOwn(body, field)) body[field] = sealed;
                return body;
            } });
        }
    }
}
cells.push({ route: 'v1/network/patients/[id]/attachments', method: 'POST', table: 'attachments', legacyRefusal: true, params: item('patient'),
    fields: ['name', 'path', 'data'], body: () => ({ name: sealed, path: sealed, data: sealed, size: 1, type: 'text/plain' }) });

for (const table of ['service_prescriptions', 'service_prescription_items'] as const) {
    cells.push({ route: 'v1/network/service-prescriptions/complete', method: 'POST', table,
        fields: encryptedFields[table], body: () => ({}), legacyRefusal: true,
        wire: (_, value, field, id) => {
            const parent = { id: id.patient + '-atomic', patientId: id.patient, prescribedAt: when, serviceName: sealed };
            const item = { id: parent.id + '-1', prescriptionId: parent.id, ordinal: 1, serviceName: sealed };
            return table === 'service_prescriptions' ? { ...parent, [field]: value, items: [item] }
                : { ...parent, items: [{ ...item, [field]: value }] };
        } });
    cells.push({ route: 'service-prescription-sets', method: 'POST', table, fields: encryptedFields[table], body: () => ({}),
        wire: (_, value, field, id) => {
            const patientId = id.patient;
            const entry = (suffix: string) => {
                const prescriptionId = patientId + '-set-' + suffix;
                return { prescription: { id: prescriptionId, patientId, prescribedAt: when, serviceName: 'Prestazione sintetica' },
                    item: { id: prescriptionId + '-item', patientId, prescriptionId, ordinal: 1, serviceName: 'Voce sintetica' } };
            };
            const bad = entry('seconda');
            return { entries: [entry('prima'), table === 'service_prescriptions'
                ? { ...bad, prescription: { ...bad.prescription, [field]: value } }
                : { ...bad, item: { ...bad.item, [field]: value } }] };
        } });
}

function snapshot() {
    const read = new Database(join(dataDir, 'medical.db'), { readonly: true });
    try {
        return Object.fromEntries([...Object.keys(encryptedFields), 'audit_events'].map(
            table => [table, read.prepare('SELECT * FROM "' + table + '" ORDER BY rowid').all()]));
    } finally {
        read.close();
    }
}
type Route = (request: Request, context: { params: Promise<Record<string, string>> }) => Promise<Response>;
const routeModules: Record<string, () => Record<Method, Route>> = {
    'attachments': () => load('../app/api/attachments/route.ts'),
    'attachments/[id]': () => load('../app/api/attachments/[id]/route.ts'),
    'attachments/[id]/content': () => load('../app/api/attachments/[id]/content/route.ts'),
    'checkups': () => load('../app/api/checkups/route.ts'),
    'checkups/[id]': () => load('../app/api/checkups/[id]/route.ts'),
    'conversations': () => load('../app/api/conversations/route.ts'),
    'conversations/[id]': () => load('../app/api/conversations/[id]/route.ts'),
    'entries': () => load('../app/api/entries/route.ts'),
    'entries/[id]': () => load('../app/api/entries/[id]/route.ts'),
    'messages': () => load('../app/api/messages/route.ts'),
    'observations': () => load('../app/api/observations/route.ts'),
    'observations/[id]': () => load('../app/api/observations/[id]/route.ts'),
    'patients': () => load('../app/api/patients/route.ts'),
    'patients/[id]': () => load('../app/api/patients/[id]/route.ts'),
    'prosthetic-prescriptions': () => load('../app/api/prosthetic-prescriptions/route.ts'),
    'prosthetic-prescriptions/[id]': () => load('../app/api/prosthetic-prescriptions/[id]/route.ts'),
    'service-prescription-items': () => load('../app/api/service-prescription-items/route.ts'),
    'service-prescription-items/[id]': () => load('../app/api/service-prescription-items/[id]/route.ts'),
    'service-prescription-sets': () => load('../app/api/service-prescription-sets/route.ts'),
    'service-prescriptions': () => load('../app/api/service-prescriptions/route.ts'),
    'service-prescriptions/[id]': () => load('../app/api/service-prescriptions/[id]/route.ts'),
    'siss-handoffs': () => load('../app/api/siss-handoffs/route.ts'),
    'siss-handoffs/[id]': () => load('../app/api/siss-handoffs/[id]/route.ts'),
    'therapies': () => load('../app/api/therapies/route.ts'),
    'therapies/[id]': () => load('../app/api/therapies/[id]/route.ts'),
    'v1/network/patients': () => load('../app/api/v1/network/patients/route.ts'),
    'v1/network/patients/[id]': () => load('../app/api/v1/network/patients/[id]/route.ts'),
    'v1/network/patients/[id]/attachments': () => load('../app/api/v1/network/patients/[id]/attachments/route.ts'),
    'v1/network/patients/[id]/checkups': () => load('../app/api/v1/network/patients/[id]/checkups/route.ts'),
    'v1/network/patients/[id]/checkups/[checkupId]': () => load('../app/api/v1/network/patients/[id]/checkups/[checkupId]/route.ts'),
    'v1/network/patients/[id]/entries': () => load('../app/api/v1/network/patients/[id]/entries/route.ts'),
    'v1/network/patients/[id]/entries/[entryId]': () => load('../app/api/v1/network/patients/[id]/entries/[entryId]/route.ts'),
    'v1/network/patients/[id]/observations': () => load('../app/api/v1/network/patients/[id]/observations/route.ts'),
    'v1/network/patients/[id]/observations/[observationId]': () => load('../app/api/v1/network/patients/[id]/observations/[observationId]/route.ts'),
    'v1/network/patients/[id]/therapies': () => load('../app/api/v1/network/patients/[id]/therapies/route.ts'),
    'v1/network/patients/[id]/therapies/[therapyId]': () => load('../app/api/v1/network/patients/[id]/therapies/[therapyId]/route.ts'),
    'v1/network/prosthetic-prescriptions': () => load('../app/api/v1/network/prosthetic-prescriptions/route.ts'),
    'v1/network/prosthetic-prescriptions/[id]': () => load('../app/api/v1/network/prosthetic-prescriptions/[id]/route.ts'),
    'v1/network/service-prescription-items': () => load('../app/api/v1/network/service-prescription-items/route.ts'),
    'v1/network/service-prescription-items/[id]': () => load('../app/api/v1/network/service-prescription-items/[id]/route.ts'),
    'v1/network/service-prescriptions/complete': () => load('../app/api/v1/network/service-prescriptions/complete/route.ts'),
    'v1/network/service-prescriptions': () => load('../app/api/v1/network/service-prescriptions/route.ts'),
    'v1/network/service-prescriptions/[id]': () => load('../app/api/v1/network/service-prescriptions/[id]/route.ts'),
    'v1/patients': () => load('../app/api/v1/patients/route.ts'),
    'v1/patients/[id]': () => load('../app/api/v1/patients/[id]/route.ts'),
    'v1/patients/[id]/checkups': () => load('../app/api/v1/patients/[id]/checkups/route.ts'),
    'v1/patients/[id]/checkups/[checkupId]': () => load('../app/api/v1/patients/[id]/checkups/[checkupId]/route.ts'),
    'v1/patients/[id]/entries': () => load('../app/api/v1/patients/[id]/entries/route.ts'),
    'v1/patients/[id]/entries/[entryId]': () => load('../app/api/v1/patients/[id]/entries/[entryId]/route.ts'),
    'v1/patients/[id]/observations': () => load('../app/api/v1/patients/[id]/observations/route.ts'),
    'v1/patients/[id]/observations/[observationId]': () => load('../app/api/v1/patients/[id]/observations/[observationId]/route.ts'),
    'v1/patients/[id]/therapies': () => load('../app/api/v1/patients/[id]/therapies/route.ts'),
    'v1/patients/[id]/therapies/[therapyId]': () => load('../app/api/v1/patients/[id]/therapies/[therapyId]/route.ts'),
};
async function call(cell: Cell, id: Seed, body: Body, proofs?: string) {
    const params = cell.params?.(id) ?? {};
    const path = cell.route.replace(/\[(\w+)\]/gu, (_, key: string) => params[key] ?? key);
    const headers = new Headers(cell.route.startsWith('v1/network/') ? network.request.headers
        : cell.route.startsWith('v1/') ? { authorization: `Bearer ${token}` } : {});
    headers.set('content-type', 'application/json');
    headers.set('x-mediflow-archive-generation', archiveGeneration);
    if (proofs !== undefined) headers.set('x-mediflow-read-proofs', proofs);
    const handler = routeModules[cell.route]?.()[cell.method];
    assert.ok(handler, 'missing handler for ' + cell.method + ' ' + cell.route);
    const response = await handler(syntheticLoopbackRequest('http://127.0.0.1/api/' + path, {
        method: cell.method, headers, body: JSON.stringify(body),
    }), { params: Promise.resolve(params) });
    return { status: response.status, value: await response.json() as Record<string, unknown> };
}
const countChanges = () => sql.prepare('SELECT total_changes()').pluck().get();
let sequence = 0;
for (const cell of cells) {
    test(`${cell.method} ${cell.route} rejects unreadable classified fields without archive or audit writes`, async t => {
        const caseId = 'matrix-' + (++sequence);
        seed(caseId);
        const id = ids(caseId);
        for (const field of cell.fields) for (const marker of [LOCKED_DATA_PLACEHOLDER, LEGACY_LOCKED_DATA_PLACEHOLDER]) {
            await t.test(`${field} ${marker === LOCKED_DATA_PLACEHOLDER ? 'current' : 'legacy'}`, async () => {
                const before = snapshot();
                const changes = countChanges();
                const value = ' ' + marker + '\t';
                const base = cell.body(id);
                const result = await call(cell, id, cell.wire?.(base, value, field, id) ?? { ...base, [field]: value });
                assert.deepEqual(snapshot(), before, 'no classified row or audit record changes');
                assert.equal(countChanges(), changes, 'no SQLite row write even if rolled back');
                const forbiddenDerived = cell.route.startsWith('v1/network/patients')
                    && cell.table === 'patients' && (field === 'aiSummary' || field === 'documentInsights');
                if (forbiddenDerived) {
                    assert.equal(result.status, 403, JSON.stringify(result));
                    assert.equal(result.value.error, 'Network patient write boundary excludes AI fields');
                } else {
                    assert.ok(result.status === 400 || result.status === 422, JSON.stringify(result));
                }

                const newPatientRefusal = cell.table === 'patients' && !forbiddenDerived && (
                    cell.route === 'v1/network/patients/[id]' && cell.method === 'PUT'
                    || cell.route === 'v1/network/patients' && cell.method === 'POST'
                );
                if (!cell.legacyRefusal || newPatientRefusal) {
                    assert.equal(result.value.code, 'LOCKED_FIELD_PLACEHOLDER_REJECTED', JSON.stringify(result));
                    assert.equal(result.value.error, 'Un campo non è leggibile con la chiave di questa sessione: nessuna modifica.');
                }

            });
        }
    });
}
for (const { method, route, field, value, error } of [
    { method: 'PUT', route: 'v1/network/patients/[id]', field: 'notes', value: 'Nota sintetica',
        error: 'Aggiorna MediFlow su questo dispositivo per salvare le modifiche alla scheda.' },
    { method: 'POST', route: 'v1/network/patients', field: 'address', value: 'Indirizzo sintetico',
        error: 'Aggiorna MediFlow su questo dispositivo per creare la scheda.' },
]) {
    test(`paired patient ${method} requests a client upgrade for plaintext without writing`, async () => {
        const caseId = 'matrix-paired-plaintext-' + method.toLowerCase();
        seed(caseId);
        const cell = cells.find(cell => cell.route === route && cell.method === method)!;
        const id = ids(caseId);
        const before = snapshot(), changes = countChanges();
        const result = await call(cell, id, { ...cell.body(id), [field]: value });
        assert.deepEqual(result, { status: 400, value: { code: 'ENCRYPTED_FIELD_REQUIRED', field, error } });
        assert.deepEqual(snapshot(), before);
        assert.equal(countChanges(), changes);
    });
}

const rowKey: Partial<Record<Table, keyof Seed>> = { patients: 'patient', entries: 'entry', therapies: 'therapy', checkups: 'checkup', observations: 'observation',
    attachments: 'attachment', prosthetic_prescriptions: 'prosthetic', service_prescriptions: 'service',
    service_prescription_items: 'serviceItem', siss_handoff_events: 'handoff', conversations: 'patient' };
const digest = (value: string) => createHash('sha256').update(value).digest('hex');
const replacement = sealed + 'AAAA';
const disabledSyntheticPacks = new Set(['TERRITORIAL_PACK_DISABLED', 'PROSTHETICS_CATALOG_REQUIRED']);
function admittedPastReadProof(result: { status: number; value: Record<string, unknown> }, label: string) {
    assert.ok(result.status < 300 || disabledSyntheticPacks.has(String(result.value.code)), label + ': ' + JSON.stringify(result));
}
const emptiedReadProofs = new Set<string>();
for (const cell of cells.filter(cell => cell.method !== 'POST')) {
    test(`${cell.method} ${cell.route} replaces a sealed field only with the digest of the envelope it read`, async t => {
        for (const field of cell.fields) {
            if (cell.route.startsWith('v1/network/patients') && ['aiSummary', 'documentInsights'].includes(field)) continue;
            await t.test(field, async () => {
                const sealedCase = () => {
                    const owner = 'proof-' + (++sequence);
                    seed(owner);
                    const id = ids(owner), key = rowKey[cell.table];
                    assert.ok(key, 'seeded row for ' + cell.table);
                    sql.prepare(`UPDATE "${cell.table}" SET ${field.replace(/[A-Z]/gu, c => '_' + c.toLowerCase())} = ? WHERE id = ?`).run(sealed, id[key]);
                    if (cell.table === 'entries') sql.prepare('UPDATE entries SET title = ?, content = ? WHERE id = ?').run(sealed, sealed, id.entry);
                    const wire = (value: string | null) => cell.wire?.(cell.body(id), value, field, id) ?? { ...cell.body(id), [field]: value };
                    return { id, wire };
                };
                const refused = sealedCase();
                for (const [proofs, code] of [[undefined, 'READ_PROOF_CLIENT_OUTDATED'], ['', 'READ_PROOF_MISMATCH'], [digest(replacement), 'READ_PROOF_MISMATCH']] as const) {
                    const before = snapshot(), changes = countChanges();
                    const result = await call(cell, refused.id, refused.wire(replacement), proofs);
                    assert.deepEqual({ status: result.status, code: result.value.code, field: result.value.field }, { status: 409, code, field }, JSON.stringify(result));
                    assert.match(String(result.value.error), proofs === undefined ? /^Aggiorna MediFlow/u : /ricarica e riprova/u);
                    assert.deepEqual(snapshot(), before, 'no classified row or audit record changes');
                    assert.equal(countChanges(), changes, 'no SQLite row write even if rolled back');
                }
                for (const empty of [null, ''] as const) for (const proofs of [undefined, digest(replacement)]) {
                    const before = snapshot(), changes = countChanges();
                    const result = await call(cell, refused.id, refused.wire(empty), proofs);
                    assert.ok(result.status >= 400, 'emptying ' + JSON.stringify(empty) + ': ' + JSON.stringify(result));
                    if (result.status === 409) emptiedReadProofs.add(String(result.value.code));
                    assert.deepEqual(snapshot(), before, 'emptying writes no classified row or audit record');
                    assert.equal(countChanges(), changes);
                }
                const intact = await call(cell, refused.id, refused.wire(sealed));
                admittedPastReadProof(intact, 'an untouched envelope needs no proof');
                const proven = sealedCase();
                admittedPastReadProof(await call(cell, proven.id, proven.wire(replacement), digest('ENC:other') + ' ' + digest(sealed)), 'a proven replacement');
            });
        }
    });
}

test('emptying a sealed field is refused by the read proof, not only by the body schema', () => {
    assert.deepEqual([...emptiedReadProofs].sort(), ['READ_PROOF_CLIENT_OUTDATED', 'READ_PROOF_MISMATCH']);
});

test('ordinary Web patient text may include the locked words inside a longer note', async () => {
    const caseId = 'matrix-phrase';
    seed(caseId);
    const id = ids(caseId);
    const cell = cells.find(cell => cell.route === 'patients/[id]' && cell.method === 'PUT')!;
    const notes = `La nota sintetica cita «${LEGACY_LOCKED_DATA_PLACEHOLDER}» e «${LOCKED_DATA_PLACEHOLDER}».`;
    const result = await call(cell, id, { ...cell.body(id), notes });
    assert.equal(result.status, 200, JSON.stringify(result));
    const read = new Database(join(dataDir, 'medical.db'), { readonly: true });
    try {
        assert.equal(read.prepare('SELECT notes FROM patients WHERE id=?').pluck().get(id.patient), notes);
    } finally {
        read.close();
    }
});

for (const field of encryptedFields.entry_revisions) {
    test('a diary revision only records sealed predecessor text for ' + field, async () => {
        const caseId = 'matrix-revision-' + field;
        seed(caseId);
        const id = ids(caseId);
        const cell = cells.find(cell => cell.route === 'entries/[id]' && cell.method === 'PUT')!;
        const before = snapshot();
        const rejected = await call(cell, id, { version: 2, [field]: LEGACY_LOCKED_DATA_PLACEHOLDER });
        assert.equal(rejected.status, 422);
        assert.deepEqual(snapshot(), before);
        sql.prepare('UPDATE entries SET title=?, content=? WHERE id=?').run(sealed, sealed, id.entry);
        const replacement = sealed + 'AAAA';
        const retained = await call(cell, id, { version: 2, [field]: replacement }, digest(sealed));
        assert.equal(retained.status, 200, JSON.stringify(retained));
        const read = new Database(join(dataDir, 'medical.db'), { readonly: true });
        try {
            assert.deepEqual(read.prepare('SELECT title, content FROM entry_revisions WHERE entry_id=? AND version=2').get(id.entry), { title: sealed, content: sealed });
        } finally {
            read.close();
        }
    });
}

const exclusions = JSON.parse(readFileSync(new URL('./locked-field-write-matrix.not-applicable.json', import.meta.url), 'utf8')) as {
    routes: { reason: string; methods: string[] }[];
    testedElsewhere: Record<string, string>;
    registeredWrites: Record<string, Record<string, number>>;
    unacceptedFieldInputs: { table: Table; methods: string[]; fields: string[]; reason: string }[];
};
const writeVerbs = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);
function writeRoutes(directory = join(root, 'app/api')): string[] {
    return readdirSync(directory, { withFileTypes: true }).flatMap(entry => {
        const path = join(directory, entry.name);
        if (entry.isDirectory()) return writeRoutes(path);
        if (!entry.isFile() || !/^route\.[cm]?[jt]s$/u.test(entry.name)) return [];
        const route = relative(join(root, 'app/api'), directory).split('\\').join('/');
        const source = ts.createSourceFile(path, readFileSync(path, 'utf8'), ts.ScriptTarget.Latest, true);
        const methods: string[] = [];
        const addMethod = (name: ts.Node | undefined) => {
            if (name && (ts.isIdentifier(name) || ts.isStringLiteral(name)) && writeVerbs.has(name.text)) methods.push(name.text + ' ' + route);
        };
        for (const node of source.statements) {
            if (ts.isExportDeclaration(node) && node.exportClause && ts.isNamedExports(node.exportClause)) {
                for (const element of node.exportClause.elements) if (!node.isTypeOnly && !element.isTypeOnly) addMethod(element.name);
            }
            if (!ts.canHaveModifiers(node) || !ts.getModifiers(node)?.some(m => m.kind === ts.SyntaxKind.ExportKeyword)) continue;
            if (ts.isFunctionDeclaration(node)) addMethod(node.name);
            if (ts.isVariableStatement(node)) for (const declaration of node.declarationList.declarations) addMethod(declaration.name);
        }
        return methods;
    });
}
test('all write routes and classified fields have an executable case or a specific exclusion', () => {
    const excluded = exclusions.routes.flatMap(({ reason, methods }) => {
        assert.ok(reason.trim());
        return methods;
    });
    assert.equal(new Set(excluded).size, excluded.length, 'duplicate excluded route');
    for (const file of Object.values(exclusions.testedElsewhere)) assert.ok(statSync(join(import.meta.dirname, file)).isFile());
    assert.deepEqual(Object.keys(routeModules).sort(), [...new Set(cells.map(cell => cell.route))].sort());
    const covered = new Set([...cells.map(cell => cell.method + ' ' + cell.route), ...Object.keys(exclusions.testedElsewhere)]);
    assert.deepEqual(excluded.filter(path => covered.has(path)), [], 'stale exclusions overlap with a test');
    const discovered = writeRoutes();
    const classified = [...covered, ...excluded];
    assert.deepEqual(discovered.filter(path => !classified.includes(path)).sort(), [], 'classify each new write route');
    assert.deepEqual(classified.filter(path => !discovered.includes(path)).sort(), [], 'remove stale route classifications');
    for (const cell of cells) {
        const key = cell.method + ' ' + cell.route;
        const fieldExclusions = exclusions.unacceptedFieldInputs
            .filter(entry => entry.table === cell.table && entry.methods.includes(key))
            .flatMap(entry => {
                assert.ok(entry.reason.trim());
                return entry.fields;
            });
        assert.deepEqual(encryptedFields[cell.table].filter(field => !cell.fields.includes(field)).sort(),
            fieldExclusions.sort(), 'classify untested fields for ' + key);
    }
    for (const entry of exclusions.unacceptedFieldInputs) for (const method of entry.methods) {
        assert.ok(cells.some(cell => cell.table === entry.table && cell.method + ' ' + cell.route === method),
            'stale field exclusion for ' + method);
    }
    for (const table of Object.keys(encryptedFields) as Table[]) {
        const fields = table === 'entry_revisions' ? new Set(['title', 'content'])
            : new Set(cells.filter(cell => cell.table === table).flatMap(cell => cell.fields));
        assert.deepEqual(encryptedFields[table].filter(field => !fields.has(field)), [], 'uncovered fields in ' + table);
    }
});

function writerFiles(directory: string): string[] {
    return readdirSync(directory, { withFileTypes: true }).flatMap(entry => {
        const path = join(directory, entry.name);
        if (entry.isDirectory() && !['test-fixtures', 'node_modules'].includes(entry.name)) return writerFiles(path);
        return entry.isFile() && entry.name.endsWith('.ts') && !/\.(?:test|fixture)/u.test(entry.name) ? [path] : [];
    });
}
test('classified Drizzle and SQL write sites have recorded coverage', () => {
    const names = new Map(
        Array.from(readFileSync(join(root, 'lib/schema.ts'), 'utf8').matchAll(/export const (\w+) = sqliteTable\('([a-z_]+)'/gu),
            ([, variable, table]) => [variable, table] as const)
            .filter(([, table]) => Object.hasOwn(encryptedFields, table)),
    );
    const actual: Record<string, Record<string, number>> = {};
    for (const parent of ['app', 'lib', 'packages']) for (const file of writerFiles(join(root, parent))) {
        const source = readFileSync(file, 'utf8');
        const drizzle = Array.from(source.matchAll(/\.(?:insert|update)\(\s*(?:schema\.)?(\w+)/gu), ([, name]) => names.get(name));
        const sql = Array.from(source.matchAll(/\b(?:INSERT(?: OR (?:IGNORE|REPLACE))? INTO|UPDATE)\s+([a-z_]+)\b/gu), ([, table]) => table);
        const counts: Record<string, number> = {};
        for (const table of [...drizzle, ...sql]) {
            if (table && Object.hasOwn(encryptedFields, table)) counts[table] = (counts[table] ?? 0) + 1;
        }
        if (Object.keys(counts).length) actual[relative(root, file).split('\\').join('/')] = counts;
    }
    assert.deepEqual(actual, exclusions.registeredWrites, 'classify new writes to encrypted fields before updating the inventory');
});
