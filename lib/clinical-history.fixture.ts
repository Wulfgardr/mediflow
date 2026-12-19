import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { installNetworkPatientCookieFixture } from './network-patient-authority-test-fixture';
import { syntheticWebClientRequest } from './security/loopback-ingress-test-fixture';
import { decryptData, encryptData, generateMasterKey } from './security/security';
import { prepareVisitCommit, type VisitDraft } from './visit-commit-prepare';
import type { Diagnosis } from './db';

export function pausedJson(value: unknown) {
    const reading = Promise.withResolvers<void>();
    const gate = Promise.withResolvers<void>();
    const body = new ReadableStream<Uint8Array>({
        async pull(controller) {
            reading.resolve();
            await gate.promise;
            controller.enqueue(new TextEncoder().encode(JSON.stringify(value)));
            controller.close();
        },
    }, { highWaterMark: 0 });
    return { body, reading: reading.promise, release: gate.resolve };
}

type Handler = (request: Request) => Promise<Response>;
type WebCall = { method?: string; json?: unknown; body?: ReadableStream<Uint8Array>; headers?: Record<string, string> };

export async function openClinicalHistoryFixture() {
    const directory = mkdtempSync(join(process.env.MEDIFLOW_DATA_DIR!, 'clinical-history-'));
    process.env.MEDIFLOW_DATA_DIR = directory;
    process.env.MEDIFLOW_E2E_DISABLE_LEGACY_COPY = '1';
    const calls = new AsyncLocalStorage<{ headers: Headers; cookies: Map<string, string> }>();
    const dispose = installNetworkPatientCookieFixture(directory, {
        get headers() { return calls.getStore()!.headers; },
        get cookies() { return calls.getStore()!.cookies; },
    });
    const { dbServer, openDbServer } = await import('./db-server');
    const sqlite = openDbServer();
    const { currentArchiveGeneration } = await import('./security/archive-session-generation');
    const { getWhoCatalogStore } = await import('./reference-data/icd11-embedded-production');
    let who: ReturnType<typeof getWhoCatalogStore> | undefined;
    const { issueSyntheticWebSessionContext, retireSyntheticWebSession } = await import('./security/web-auth-lifecycle-owner-test-fixture');
    const { users, ambulatories } = await import('./schema');
    const actor = { id: randomUUID(), username: randomUUID(), role: 'admin' };
    const ambulatoryId = randomUUID();
    dbServer.insert(users).values({ ...actor, passwordHash: 'synthetic', salt: 'synthetic', encryptedMasterKey: 'synthetic' }).run();
    dbServer.insert(ambulatories).values({ id: ambulatoryId, name: 'Sede sintetica' }).run();
    const login = () => issueSyntheticWebSessionContext(actor, randomUUID());
    let session = login();
    const generation = currentArchiveGeneration();
    const master = await generateMasterKey();
    const readEnvelopes = new Set<string>();
    const seal = async (value: unknown) => {
        const { iv, data } = await encryptData(value, master);
        readEnvelopes.add(createHash('sha256').update('ENC:' + iv + ':' + data).digest('hex'));
        return 'ENC:' + iv + ':' + data;
    };
    const open = async (value: string) => {
        readEnvelopes.add(createHash('sha256').update(value).digest('hex'));
        const [prefix, iv, data] = value.split(':');
        if (prefix !== 'ENC') throw new Error('Campo sintetico privo di cifratura.');
        return decryptData(data, iv, master);
    };
    const web = (handler: Handler, path: string, options: WebCall = {}) => {
        const cookies = new Map([['mediflow_session', session.session.id], ['mediflow_auth_control', session.controlId], ['ambulatory_id', ambulatoryId]]);
        const headers = { origin: 'http://127.0.0.1', 'sec-fetch-site': 'same-origin', 'content-type': 'application/json',
            'x-mediflow-archive-generation': generation, cookie: [...cookies].map(([key, value]) => key + '=' + value).join('; '),
            'x-mediflow-read-proofs': [...readEnvelopes].join(' '), ...options.headers };
        const request = syntheticWebClientRequest('http://127.0.0.1' + path, { method: options.method, headers,
            body: options.body ?? JSON.stringify(options.json), ...(options.body && { duplex: 'half' }) });
        return calls.run({ headers: request.headers, cookies }, () => handler(request));
    };
    const patients = await import('../app/api/patients/route');
    const patient = await import('../app/api/patients/[id]/route');
    const visits = await import('../app/api/patients/[id]/visit-commit/route');
    const entries = await import('../app/api/entries/route');
    const entry = await import('../app/api/entries/[id]/route');
    const checkups = await import('../app/api/checkups/route');
    const therapies = await import('../app/api/therapies/route');
    const therapy = await import('../app/api/therapies/[id]/route');
    const restore = await import('../app/api/system/restore-patient/route');
    const lock = await import('../app/api/auth/lock/route');
    const lists = { patients, entries, checkups, therapies };
    const params = (id: string) => ({ params: Promise.resolve({ id }) });
    return { sqlite, generation, actor, ambulatoryId, master, seal, open, web,
        whoCatalog: () => who ??= getWhoCatalogStore(),
        list(kind: keyof typeof lists, tag?: string) {
            return web(lists[kind].GET, '/api/' + kind, { headers: tag ? { 'If-None-Match': tag } : {} });
        },
        createPatient(id: string) {
            return web(patients.POST, '/api/patients', { method: 'POST', json: { id, firstName: 'Persona', lastName: 'Sintetica', taxCode: id } });
        },
        patient(id: string, method: 'PUT' | 'DELETE', json: unknown) {
            return web(request => patient[method](request, params(id)), '/api/patients/' + id, { method, json });
        },
        restore: (id: string) => web(restore.POST, '/api/system/restore-patient', { method: 'POST', json: { patientId: id } }),
        trash: () => web(restore.GET, '/api/system/restore-patient'),
        createEntry: (json: unknown) => web(entries.POST, '/api/entries', { method: 'POST', json }),
        entry(id: string, method: 'PUT' | 'DELETE', json: unknown) {
            return web(request => entry[method](request, params(id)), '/api/entries/' + id, { method, json });
        },
        createTherapy: (json: unknown) => web(therapies.POST, '/api/therapies', { method: 'POST', json }),
        therapy(id: string, method: 'PUT' | 'DELETE', json: unknown) {
            return web(request => therapy[method](request, params(id)), '/api/therapies/' + id, { method, json });
        },
        async prepare(id: string, items: VisitDraft['items'] = [], expectedVersion = 1, entryAttempt: string = randomUUID()) {
            const row = sqlite.prepare('SELECT version, diagnoses FROM patients WHERE id=?').get(id) as { version: number; diagnoses: string | null };
            const diagnoses = row.diagnoses ? await open(row.diagnoses) as Diagnosis[] : undefined;
            return prepareVisitCommit({ patientId: id, ambulatoryId, entryAttempt, expectedVersion, items,
                entry: { title: 'Visita sintetica', content: 'Testo sintetico della visita', type: 'visit', date: '2026-02-01T10:00:00Z' } },
            { id, version: row.version, diagnoses }, seal);
        },
        visit(id: string, json: unknown, body?: ReadableStream<Uint8Array>) {
            return web(request => visits.POST(request, params(id)), '/api/patients/' + id + '/visit-commit', { method: 'POST', json, body });
        },
        lock: () => web(lock.POST, '/api/auth/lock', { method: 'POST', headers: { 'x-mediflow-lock-reason': 'manual',
            'If-Match': '"' + session.etag + '"', 'Idempotency-Key': randomUUID() } }),
        unlock() { retireSyntheticWebSession(session.session); session = login(); },
        close() { retireSyntheticWebSession(session.session); dispose(); who?.close(); dbServer.$client.close(); rmSync(directory, { recursive: true, force: true }); },
    };
}
