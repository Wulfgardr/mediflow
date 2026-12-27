import assert from 'node:assert/strict';
import { mock } from 'node:test';
import { registerHooks } from 'node:module';
import { randomUUID } from 'node:crypto';
import http from 'node:http';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createElement, type ReactNode } from 'react';
import { demoIdentifier } from '../fixtures/demo-identifiers.mjs';
import { VISIT_OPERATIONS } from '../agent-mandate-contract';
import { agentBase64 } from '../agent-cassette-crypto';
import type { IncomingAgentCassette } from '../agent-visit-application-contract';
import { TERRITORIAL_PACK_SCHEMA, type TerritorialPackCapability } from '../territorial-pack-contract';
import { handlers, syntheticDocument, type SyntheticNode } from './minimal-dom.ts';

const directory = mkdtempSync(join(tmpdir(), 'mediflow-visit-queue-'));
process.env.MEDIFLOW_DATA_DIR = directory;
process.env.MEDIFLOW_E2E_DISABLE_LEGACY_COPY = '1';
const opened: string[] = [], copied: string[] = [], unexpected: string[] = [];
export const posts: string[] = [];
export const { container } = syntheticDocument({ open: (url: string) => { opened.push(url); return null; } });

Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { userAgent: 'synthetic', clipboard: { writeText: async (text: string) => { copied.push(text); } } } });

registerHooks({ load: (url, context, next) => {
    const source = url.endsWith('.module.css') ? ''
        : /\/(?:from-chart|visit-coverage)\.tsx$/u.test(url) ? 'exports.FromChart = exports.VisitCoverage = () => null;'
        : /\/next\/link\.js$/u.test(url) ? 'exports.__esModule = true; exports.default = ({ children }) => children;' : undefined;
    return source === undefined ? next(url, context) : { format: 'commonjs', shortCircuit: true, source };
} });

const { dbServer, openDbServer } = await import('../db-server.ts');
openDbServer();
const fixture = await import('./clinical-writer-composition.ts');
fixture.seedComposition();
const { patients } = await import('../schema.ts');
const { activePatients } = await import('../patient-lifecycle.ts');
const { db } = await import('../db.ts');
const { encryptData, generateMasterKey } = await import('../security/security.ts');
const { createAgentMandateStore } = await import('../agent-mandate-store.ts');
const { createAgentPairingStore } = await import('../agent-pairing-store.ts');
const { createAgentCassetteStore, readAgentCassette, readAgentCassetteIndex, agentCassetteReviewStatus } = await import('../agent-cassette-store.ts');
const { applyAgentVisit, incomingVisitDecisions } = await import('../agent-visit-application.ts');
const { archiveGenerationForSession } = await import('../security/archive-session-generation.ts');
const { checkAuthHealthRequest } = await import('../security/client-auth-api.ts');
const { executeAgentCommand, parseAgentCommand } = await import('../../packages/agent-client/src/commands.ts');
const { saveAgentCredential } = await import('../../packages/agent-client/src/credentials.ts');
export const incoming = await import('../agent-incoming.ts');

export const database = dbServer.$client;
const actor = fixture.session.userId, generation = archiveGenerationForSession(fixture.session)!;
const clinic = 'synthetic-clinic', masterKey = await generateMasterKey();
db.setKey(masterKey);
database.prepare('INSERT INTO ambulatories (id, name) VALUES (?, ?)').run(clinic, 'Ambulatorio sintetico');
export const charts = () => JSON.parse(JSON.stringify(dbServer.select().from(patients).where(activePatients()).all()));
mock.method(db.patients, 'toArray', async () => charts());
mock.method(db.patients, 'query', () => ({ toArray: async () => charts() }));
mock.method(db.patients, 'get', async (id: string) => charts().find((row: { id: string }) => row.id === id));

export const host: { operator: string; clinic: string; packs: Omit<TerritorialPackCapability, 'schemaVersion'>; answers: Map<string, Partial<IncomingAgentCassette>> } =
    { operator: actor, clinic, packs: { revision: 1, preset: 'core+it+lom', status: 'ready' }, answers: new Map() };
let held: { asked: () => void; released: Promise<void>; release: () => void } | undefined;
export const releaseReading = () => held?.release();
export function holdReading() {
    const asked = Promise.withResolvers<void>(), slow = Promise.withResolvers<void>();
    const release = () => { held = undefined; slow.resolve(); };
    held = { asked: asked.resolve, released: slow.promise, release };
    return { asked: asked.promise, release };
}
mock.method(globalThis, 'fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const { origin, pathname, searchParams } = new URL(String(input), 'http://127.0.0.1');
    if (origin === 'http://127.0.0.1') {
        if (pathname === '/api/auth/check') return Response.json({ status: 'ok', hasSession: true, archiveGeneration: generation }, { headers: { ETag: '"synthetic-person-choice"' } });
        if (pathname === '/api/auth/profile') return Response.json({ doctorTaxCode: demoIdentifier(166) });
        if (pathname === '/api/system/territorial-packs') {
            const answer = { schemaVersion: TERRITORIAL_PACK_SCHEMA, ...host.packs };
            if (held) { held.asked(); await held.released; }
            return Response.json(answer);
        }
        if (pathname === '/api/context') return Response.json({ ambulatoryId: host.clinic });
        if (pathname === '/api/agent-mandates/incoming' && init?.method === 'POST') {
            posts.push(pathname);
            const request = new Request('http://127.0.0.1' + pathname, { method: 'POST', headers: new Headers(init.headers) });
            return Response.json(applyAgentVisit(request, fixture.session, JSON.parse(String(init.body)), clinic));
        }
        if (pathname === '/api/agent-mandates/incoming') {
            const visitId = searchParams.get('visit');
            if (!visitId) return Response.json(readAgentCassetteIndex(database, host.operator, searchParams.get('after')));
            if (held) { held.asked(); await held.released; }
            const row = readAgentCassette(database, visitId, host.operator)!;
            return Response.json({ ...row, ...agentCassetteReviewStatus(database, row), ...incomingVisitDecisions(visitId), ...host.answers.get(visitId) });
        }
    }
    unexpected.push(origin + pathname);
    return Response.error();
});
assert.equal((await checkAuthHealthRequest()).controlState, 'accepted');

const run = <T>(action: () => T) => database.transaction(action).immediate();
const keys = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
const wrapped = await encryptData(agentBase64(new Uint8Array(await crypto.subtle.exportKey('pkcs8', keys.privateKey))), masterKey);
const publicKey = agentBase64(new Uint8Array(await crypto.subtle.exportKey('raw', keys.publicKey)));
const mandate = createAgentMandateStore(database).create({ id: randomUUID(), durationMs: 43_200_000, operations: [...VISIT_OPERATIONS], provider: 'local', allowsClinicalEgress: false,
    publicKey, wrappedPrivateKey: `ENC:${wrapped.iv}:${wrapped.data}` }, actor, generation);
const pairings = createAgentPairingStore(database), pairing = pairings.request('Synthetic agent', [...VISIT_OPERATIONS]);
pairings.approve(pairing.request.id, pairing.request.code, mandate.id, actor, generation);
const { token } = pairings.poll(pairing.request.id, pairing.claim).credential ?? assert.fail('missing credential');
const principal = run(() => pairings.principal(token)!), cassettes = createAgentCassetteStore(database);
async function answerDeposit(request: http.IncomingMessage, response: http.ServerResponse) {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(chunk);
    const { operation, visitId, expectedRevision, anchor, replaces, item } = JSON.parse(Buffer.concat(chunks).toString() || '{}');
    const answer = request.headers.authorization !== 'Bearer ' + token ? assert.fail('missing token')
        : request.url === '/api/agent/v1/context' ? { ...principal, actorRef: undefined, wrappedPrivateKey: undefined, identityTypes: ['cf', 'none'] }
        : { receipt: run(() => operation === 'visita.apri' ? cassettes.open(principal, visitId, anchor, replaces)
            : operation === 'visita.chiudi' ? cassettes.close(principal, visitId, expectedRevision) : cassettes.add(principal, visitId, expectedRevision, item)) };
    response.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(answer));
}
const deposits = http.createServer((request, response) => {
    void answerDeposit(request, response).catch(error => response.destroy(error));
});
await new Promise<void>(resolve => deposits.listen(0, '127.0.0.1', resolve));
const address = deposits.address();
assert.ok(address && typeof address === 'object');
const credentials = join(directory, 'credenziali');
mkdirSync(credentials, { mode: 0o700 });
saveAgentCredential(credentials, { agentRef: principal.agentRef, mandateRef: mandate.id, token, expiresAt: Date.now() + 3_600_000, origin: `http://127.0.0.1:${address.port}` });

export async function deposit(dictation: string, replaces?: string) {
    const visitId = randomUUID(), file = join(directory, visitId + '.txt');
    writeFileSync(file, dictation);
    await executeAgentCommand(parseAgentCommand(['deposita-senza-codice', '--agente', principal.agentRef, '--visita', visitId, '--data', '2026-12-07', '--trascrizione', file, ...(replaces ? ['--sostituisce', replaces] : [])]).command, credentials);
    await incoming.refreshAgentIncoming();
    await settled();
    return visitId;
}
export function addChart(fields: Partial<typeof patients.$inferInsert> = {}) {
    const id = randomUUID();
    dbServer.insert(patients).values({ id, ambulatoryId: clinic, firstName: 'Xdemo', lastName: 'Zcase', taxCode: '', identifierType: 'none', birthYear: 1950, birthDatePrecision: 'estimated', version: 1, ...fields }).run();
    return id;
}
export const entries = () => database.prepare<[], { patient_id: string }>('SELECT patient_id FROM entries ORDER BY rowid').all().map(row => row.patient_id);
export const outside = () => [unexpected, opened, copied];

const { ConfirmProvider } = await import('../../components/ui/confirm-dialog.tsx');
const { ToastProvider } = await import('../../components/ui/toast-provider.tsx');
const { createRoot } = await import('react-dom/client');
const root = createRoot(container);
export const mount = (page: ReactNode) => root.render(createElement(ToastProvider, null, createElement(ConfirmProvider, null, page)));
export function lock() { db.setKey(null); }
export async function unlock(operator = actor) {
    host.operator = operator;
    db.setKey(masterKey);
    await incoming.refreshAgentIncoming();
    await settled();
}

export async function settled() {
    do await new Promise(resolve => setTimeout(resolve, 30));
    while (!held && (incoming.agentIncomingSnapshot().busy || incoming.agentIncomingSnapshot().refreshing));
}
export const buttons = (label: string, within: SyntheticNode = container) => within.all().filter(node => node.nodeName === 'BUTTON' && node.textContent === label);
export const press = async (node: SyntheticNode | undefined) => {
    assert.ok(node && node.getAttribute('disabled') === null, 'comando assente o spento');
    handlers(node).onClick?.({ currentTarget: node, target: node, preventDefault() {} });
    await settled();
};
export function close() {
    root.unmount();
    deposits.close();
    db.setKey(null);
    mock.restoreAll();
    database.close();
    rmSync(directory, { recursive: true, force: true });
}
