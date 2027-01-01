import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import test from 'node:test';
import { sql } from 'drizzle-orm';
import type { Observation } from './db';
import { installNetworkPatientCookieFixture, syntheticNetworkPatientAuthority } from './network-patient-authority-test-fixture';
import { clearAllSessions } from './security/server-session';
import { bindSyntheticArchiveSessions } from './security/web-auth-lifecycle-owner-test-fixture';

const dataDir = mkdtempSync(join(tmpdir(), 'mediflow-observation-client-forms-'));
process.env.MEDIFLOW_DATA_DIR = dataDir;
const scopeAmbulatoryId = 'client-forms-ambulatory', patientId = 'client-forms-patient';
const state: { network?: ReturnType<typeof syntheticNetworkPatientAuthority> } = {};
const stateKey = Symbol.for(dataDir);
Reflect.set(globalThis, stateKey, state);
function seam(name: string, source: string) {
    const path = join(dataDir, name);
    writeFileSync(path, source, { mode: 0o600 });
    return pathToFileURL(path).href;
}
const replacements = new Map([
    ['@/lib/security/server-auth', seam('auth.cjs', `exports.requireSession=async()=>({id:'client-forms-web',userId:'synthetic-admin',role:'admin',authChannel:'web'});
exports.unauthorizedResponse=()=>Response.json({error:'Unauthorized'},{status:401});`)],
    ['@/lib/network-write-context', seam('network.cjs', `const state=globalThis[Symbol.for(${JSON.stringify(dataDir)})];
exports.requireNetworkWriteContext=async(request)=>({ok:true,context:{...state.network,request,scopeAmbulatoryId:${JSON.stringify(scopeAmbulatoryId)}}});`)],
]);
const hooks = registerHooks({ resolve(specifier, context, next) {
    const url = replacements.get(specifier);
    return url ? { url, shortCircuit: true } : next(specifier, context);
} });
const { dbServer, openDbServer } = await import('./db-server.ts');
const archiveGeneration = bindSyntheticArchiveSessions('client-forms-web');
openDbServer();
state.network = syntheticNetworkPatientAuthority(dbServer, scopeAmbulatoryId, {
    userId: 'synthetic-admin', clientId: 'synthetic-paired', capabilities: ['network.replica.write-observations'],
});
const cleanupCookies = installNetworkPatientCookieFixture(dataDir, { cookies: new Map([['ambulatory_id', scopeAmbulatoryId]]) });
const schema = await import('./schema.ts');
const web = await import('../app/api/observations/route.ts');
const network = await import('../app/api/v1/network/patients/[id]/observations/route.ts');
const { db } = await import('./db.ts');
dbServer.insert(schema.ambulatories).values({ id: scopeAmbulatoryId, name: 'Synthetic ambulatory', type: 'live' }).onConflictDoNothing().run();
dbServer.insert(schema.patients).values({ id: patientId, firstName: 'Synthetic', lastName: 'Patient', taxCode: 'SYNTHETIC' }).run();
dbServer.insert(schema.patientsToAmbulatories).values({ patientId, ambulatoryId: scopeAmbulatoryId }).run();

test.after(() => {
    clearAllSessions(); cleanupCookies(); dbServer.$client.close(); hooks.deregister();
    Reflect.deleteProperty(globalThis, stateKey);
    rmSync(dataDir, { recursive: true, force: true });
});

type Body = object;
type Stored = typeof schema.observations.$inferSelect;
const rows = () => dbServer.select().from(schema.observations).orderBy(sql`rowid`).all();
const audits = () => dbServer.select().from(schema.auditEvents).orderBy(sql`rowid`).all();
const send = (body: string, headers: HeadersInit = {}) => new Request('http://127.0.0.1/api/observations', { method: 'POST', body,
    headers: { 'content-type': 'application/json', 'x-mediflow-archive-generation': archiveGeneration, ...Object.fromEntries(new Headers(headers)) } });
const postWeb = (body: Body) => web.POST(send(JSON.stringify(body)));
const postNetwork = (body: Body) => network.POST(send(JSON.stringify(body), state.network!.request.headers), { params: Promise.resolve({ id: patientId }) });

async function throughWebClient(record: Observation) {
    const original = globalThis.fetch;
    const sent: { body: Body; response: Response }[] = [];
    globalThis.fetch = async (url, init) => {
        assert.equal(url, '/api/observations');
        const response = await web.POST(send(String(init?.body), init?.headers));
        sent.push({ body: JSON.parse(String(init?.body)), response: response.clone() });
        return response;
    };
    try { await db.observations.add(record).catch(() => undefined); }
    finally { globalThis.fetch = original; }
    assert.equal(sent.length, 1);
    return sent[0]!;
}

async function refused(name: string, response: () => Promise<Response>, status = 400) {
    const before = [rows(), audits()];
    assert.equal((await response()).status, status, name);
    assert.deepEqual([rows(), audits()], before, name);
}

async function saved(name: string, response: () => Promise<Response>, expected: Partial<Stored>) {
    const before = { rows: rows(), audits: audits() };
    assert.equal((await response()).status, 201, name);
    const created = rows().slice(before.rows.length), events = audits().slice(before.audits.length);
    assert.equal(created.length, 1, name);
    assert.partialDeepStrictEqual(created[0], { source: 'manual', ...expected }, name);
    assert.deepEqual(events.map(event => [event.eventType, event.subjectRef]), [['observation.created', created[0]!.id]], name);
}

let serial = 0;
const observedAt = '2026-05-02T09:00:00.000Z';
const measure: Pick<Observation, 'codeSystem' | 'code' | 'display' | 'unitSystem' | 'unitCode' | 'value'> = { codeSystem: 'LOINC', code: '2345-7', display: 'Glucosio', unitSystem: 'UCUM', unitCode: 'mg/dL', value: '110' };
const dossier = (change: Partial<Observation> = {}): Observation => ({ id: `dossier-${++serial}`, patientId, ...measure, refLow: null, refHigh: null, refText: null,
    observedAt: new Date(observedAt), source: 'manual', createdAt: new Date('2026-05-03T10:00:00.000Z'), ...change });
const manual = (change: Partial<Observation> = {}): Observation => ({ id: `manual-${++serial}`, patientId, ...measure, refLow: null, refHigh: null,
    observedAt: new Date(observedAt), source: 'manual', createdAt: new Date('2026-05-03T10:00:00.000Z'), ...change });
const sealed = 'ENC:synthetic:notes';

test('il vecchio invio del Dossier dal client Web: nessuna riga né audit, con o senza intervallo', async () => {
    for (const [name, change] of [['senza intervallo', {}], ['intervallo', { refLow: '70', refHigh: '99', refText: '70-99' }],
        ['segnale alto', { refLow: '70', refHigh: '99', refText: '70-99 H' }], ['segnale basso', { value: '60', refText: '70-99 L' }]] satisfies [string, Partial<Observation>][]) {
        await refused(name, async () => {
            const { body, response } = await throughWebClient(dossier(change));
            assert.deepEqual(['createdAt', 'refText', 'notes'].map(field => Object.hasOwn(body, field)), [true, true, false]);
            return response;
        });
    }
});

test('il modulo manuale Web resta valido, con limiti numerici e senza note', async () => {
    for (const change of [{}, { refLow: '70', refHigh: '99' }]) {
        await saved('modulo manuale', async () => {
            const { body, response } = await throughWebClient(manual(change));
            assert.equal(Object.hasOwn(body, 'refText'), false);
            return response;
        }, { value: '110', notes: null, refText: null, refHigh: 'refHigh' in change ? '99' : null });
    }
});

test('intervallo testuale e nota insieme restano ammessi anche dal client Web', async () => {
    const annotated = { ...dossier({ refText: '70-99' }), notes: sealed };
    await saved('nota cifrata', () => postWeb(annotated), { refText: '70-99', notes: sealed });
});

test('le creazioni ammesse dal contratto si salvano senza note: intervallo testuale, null, unità, date e segnali', async () => {
    const forms: [string, Record<string, unknown>, Partial<Stored>][] = [
        ['solo campi obbligatori', {}, { refText: null, notes: null }],
        ['intervallo testuale', { refText: 'Negativo' }, { refText: 'Negativo', notes: null }],
        ['intervallo con segnale alto', { refLow: '70', refHigh: '99', refText: '70-99 H' }, { refLow: '70', refHigh: '99', refText: '70-99 H' }],
        ['intervallo con segnale basso', { value: 60, refText: '70-99 L' }, { value: '60', refText: '70-99 L' }],
        ['tutti i nullable a null', { refLow: null, refHigh: null, refText: null, notes: null, source: null }, { refText: null, notes: null }],
        ['note cifrate', { refText: '70-99', notes: sealed }, { refText: '70-99', notes: sealed }],
        ['altra unità e data numerica', { unitCode: 'mmol/L', value: 6.1, refText: '3,9-5,5', observedAt: Date.parse(observedAt) },
            { unitCode: 'mmol/L', value: '6.1', refText: '3,9-5,5', observedAt: new Date(observedAt) }],
    ];
    for (const [name, change, expected] of forms) for (const { surface, post } of [{ surface: 'rete', post: postNetwork }, { surface: 'web', post: postWeb }]) {
        await saved(`${surface}: ${name}`, () => post({ ...measure, observedAt, source: 'manual', ...(surface === 'web' ? { patientId } : {}), ...change }), expected);
    }
});

test('la rete rifiuta l’invio del Dossier Web e le origini documentali senza effetti', async () => {
    const { patientId: _patient, ...withoutPatient } = dossier({ refText: '70-99' });
    const contract = { ...measure, observedAt, source: 'manual', refText: '70-99' };
    await refused('invio Web intero', () => postNetwork(dossier({ refText: '70-99' })));
    await refused('invio Web senza paziente', () => postNetwork(withoutPatient));
    await refused('origine documento', () => postNetwork({ ...contract, source: 'document_review' }));
    await refused('origine documento con note', () => postNetwork({ ...contract, source: 'document_review', notes: sealed }));
    await refused('riferimento al documento', () => postNetwork({ ...contract, sourceDocumentId: 'synthetic-document' }), 403);
    await refused('note in chiaro', () => postNetwork({ ...contract, notes: 'nota sintetica' }));
    await refused('origine documento dal Web', () => postWeb({ ...contract, patientId, source: 'document_review' }));
});
