import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import test, { mock } from 'node:test';
import { createElement, useSyncExternalStore } from 'react';
import { readAgentCredential } from '../packages/agent-client/src/credentials';
import { sealAgentItemNode } from '../packages/agent-client/src/cassette-crypto';
import type { AgentItemKind } from './agent-cassette-crypto';
import { demoIdentifier } from './fixtures/demo-identifiers.mjs';
import { isValidItalianTaxCode } from './patient-identity';
import { addChart, close, database, entries, host, incoming, lock, mount, outside, posts } from './test-fixtures/visit-queue-host.ts';

const { db } = await import('./db.ts');
const { createAgentPairingStore } = await import('./agent-pairing-store.ts');
const { createAgentCassetteStore } = await import('./agent-cassette-store.ts');
const { useAgentIncoming } = await import('./hooks/effects/use-agent-incoming.ts');

const taxCode = (body: string) => [...'ABCDEFGHIJKLMNOPQRSTUVWXYZ'].map(letter => body + letter).find(isValidItalianTaxCode)!;
const ownCode = taxCode(demoIdentifier(158)), otherCode = taxCode(demoIdentifier(152));
const inbox = '/api/agent-mandates/incoming', operator = host.operator, sessionKey: CryptoKey = Reflect.get(db, 'masterKey');
const agentRef = database.prepare<[], string>('SELECT id FROM agent_clients').pluck().get()!;
const { token } = readAgentCredential(join(process.env.MEDIFLOW_DATA_DIR!, 'credenziali'), agentRef)!;
const principal = database.transaction(() => createAgentPairingStore(database).principal(token)!).immediate();

function depositWithCode(fiscalCode: string) {
    const visitId = randomUUID(), itemId = randomUUID(), cassettes = createAgentCassetteStore(database);
    const seal = (id: string, kind: AgentItemKind, value: object) => {
        const bytes = new TextEncoder().encode(JSON.stringify(value));
        return { envelope: sealAgentItemNode(principal.publicKey, { mandateRef: principal.mandateRef, visitId, itemId: id, kind }, bytes), byteLength: bytes.length };
    };
    database.transaction(() => {
        const { revision } = cassettes.open(principal, visitId, seal(visitId, 'anchor', { fiscalCode }).envelope);
        const added = cassettes.add(principal, visitId, revision, { id: itemId, kind: 'transcription', documentHash: null,
            ...seal(itemId, 'transcription', { text: 'Dettato sintetico ' + visitId, date: '2026-12-07' }) });
        cassettes.close(principal, visitId, added.revision);
    }).immediate();
    return visitId;
}

const realFetch = globalThis.fetch;
let answerPost: Promise<void> | undefined, answerQueue: Promise<void> | undefined, postWritten = () => {};
mock.method(globalThis, 'fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const { pathname, search } = new URL(String(input), 'http://127.0.0.1');
    if (pathname === '/api/agent-mandates/confirmation') return Response.json(null);
    if (pathname === inbox && !search && init?.method !== 'POST') await answerQueue;
    const response = await realFetch(input, init);
    if (init?.method !== 'POST') return response;
    postWritten();
    const signal = init.signal!, interrupted = new Promise<never>((_, reject) => { signal.addEventListener('abort', () => reject(signal.reason), { once: true }); });
    await Promise.race([answerPost, interrupted]);
    return response;
});
Object.defineProperty(globalThis, 'location', { configurable: true, value: { pathname: '/da-decidere' } });

const Runner = ({ pathname }: { pathname: string }) => { useAgentIncoming(pathname); return null; };
let shell: string | null = null;
const shellListeners = new Set<() => void>();
function Shell() {
    const pathname = useSyncExternalStore(listener => { shellListeners.add(listener); return () => { shellListeners.delete(listener); }; }, () => shell);
    return pathname === null ? null : createElement(Runner, { pathname });
}
mount(createElement(Shell));
const show = async (pathname: string | null) => {
    shell = pathname;
    shellListeners.forEach(listener => { listener(); });
    await new Promise(resolve => { setTimeout(resolve, 20); });
};
const listed = () => incoming.agentIncomingSnapshot().visits.map(({ visit }) => visit.cassette.id).sort();
async function until(reached: () => boolean, missing: string) {
    for (let attempt = 0; attempt < 200; attempt++) {
        if (reached()) return;
        await new Promise(resolve => { setTimeout(resolve, 10); });
    }
    assert.fail(missing);
}

async function applying() {
    lock();
    await show(null);
    host.operator = operator;
    database.prepare('DELETE FROM agent_cassettes').run();
    database.prepare("UPDATE patients SET tax_code='' WHERE tax_code IN (?, ?)").run(ownCode, otherCode);
    posts.length = 0;
    const charts = [ownCode, otherCode].map(taxCode => ({ taxCode, id: addChart({ taxCode, identifierType: 'cf' }) }));
    const applied = depositWithCode(ownCode), waiting = depositWithCode(otherCode), before = entries();
    db.setKey(sessionKey);
    await show('/da-decidere');
    await until(() => listed().length === 2 && !incoming.agentIncomingSnapshot().refreshing, 'la coda non si apre');
    const answer = Promise.withResolvers<void>();
    let written = false;
    postWritten = () => { written = true; };
    answerPost = answer.promise;
    const outcome = incoming.applyReviewedAgentVisits([applied]);
    await Promise.race([outcome, until(() => written, 'l’invio non parte')]);
    assert.deepEqual([written, [...incoming.agentIncomingSnapshot().applicationErrors.values()]], [true, []]);
    return { applied, waiting, outcome, answer: answer.resolve,
        writtenOnce: () => assert.deepEqual([entries().slice(before.length), posts.length, outside()], [[charts[0]!.id], 1, [[], [], []]]) };
}
async function openOtherSession() {
    const answer = Promise.withResolvers<void>(), shown: string[][] = [];
    answerQueue = answer.promise;
    host.operator = 'synthetic-other-operator';
    const stop = incoming.subscribeAgentIncoming(() => { shown.push(listed()); });
    shown.push(listed());
    db.setKey(sessionKey);
    await show('/da-decidere');
    await until(() => incoming.agentIncomingSnapshot().refreshing, 'la nuova sessione non legge la coda');
    answer.resolve();
    await until(() => !incoming.agentIncomingSnapshot().refreshing, 'la nuova sessione resta in lettura');
    stop();
    return shown.flat();
}
test.afterEach(async () => { answerPost = answerQueue = undefined; await show(null); });
test.after(() => { Reflect.deleteProperty(globalThis, 'location'); close(); });

test('chiusa la coda durante l’invio, la rilettura di Applica non arriva alla sessione successiva', { timeout: 5_000 }, async () => {
    const visit = await applying();
    await show('/settings/accesso');
    await show(null);
    await until(() => listed().length === 0, 'la coda non si chiude');
    visit.answer();
    assert.equal(await visit.outcome, 1);
    lock();
    const { visits, patients, busy, refreshing } = incoming.agentIncomingSnapshot();
    const shownToOther = (await openOtherSession()).filter(id => id === visit.waiting).length;
    assert.deepEqual({ visits: visits.length, patients: patients.length, busy, refreshing, shownToOther }, { visits: 0, patients: 0, busy: false, refreshing: false, shownToOther: 0 });
    visit.writtenOnce();
});

test('riaperta la coda nella stessa sessione durante l’invio, resta solo la visita non applicata', { timeout: 5_000 }, async () => {
    const visit = await applying();
    await show('/settings/accesso');
    await show(null);
    await until(() => listed().length === 0, 'la coda non si chiude');
    await show('/settings/accesso');
    visit.answer();
    assert.equal(await visit.outcome, 1);
    assert.deepEqual(listed(), [visit.waiting]);
    visit.writtenOnce();
});

test('bloccata la sessione durante l’invio, la risposta tardiva non riempie la coda di un’altra sessione', { timeout: 5_000 }, async () => {
    const visit = await applying();
    lock();
    await show(null);
    assert.deepEqual([await visit.outcome, listed()], [0, []]);
    const reopened = openOtherSession();
    visit.answer();
    assert.deepEqual(await reopened, []);
    visit.writtenOnce();
});
