import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createDurableTherapyStatusConfirmation, createTherapyCommandJournal, type DurableStatusState } from './therapy-status-command-confirmation.ts';
import { createTherapyStatusWriteJournal } from './therapy-status-confirmation.ts';
import type { TherapyCommandResponse } from './therapy-status-command-client.ts';
const generation = 'b47fd783-6813-4c62-9d56-062099fa5111';
const therapy = { id: 'synthetic-therapy', patientId: 'synthetic-patient', version: 3, drugName: 'Farmaco inventato', dosage: 'Dose inventata', status: 'active' as const };
function fixture(timeoutMs = 100) {
    const storage = new Map<string, string>();
    let locked = false, ownerCurrent = true, unavailable = false, version = 3, calls = 0, status: typeof therapy.status | 'suspended' = therapy.status;
    let signal = new AbortController();
    const env = { archive: () => generation, storage: () => ({ getItem: (key: string) => { if (unavailable) throw new Error('storage unavailable'); return storage.get(key) ?? null; }, setItem: (key: string, value: string) => { storage.set(key, value); }, removeItem: (key: string) => { storage.delete(key); } }),
        locks: () => ({ request: async (_: string, action: () => unknown) => { while (locked) await new Promise(resolve => setTimeout(resolve, 1)); locked = true; try { return action(); } finally { locked = false; } } }) };
    const legacy = createTherapyStatusWriteJournal(env as never), journal = createTherapyCommandJournal(env as never, legacy);
    let state: DurableStatusState<typeof therapy> | null = null;
    let response: TherapyCommandResponse = { outcome: 'unknown' };
    let remote: ((...args: unknown[]) => Promise<TherapyCommandResponse>) | undefined;
    const operations: string[] = [];
    const make = (changed = (value: DurableStatusState<typeof therapy> | null) => { state = value; }) => createDurableTherapyStatusConfirmation({ patientId: therapy.patientId, archive: () => generation, journal, legacy,
        signal: () => signal.signal, isCurrent: () => ownerCurrent,
        read: async () => [{ ...therapy, version, status: status as typeof therapy.status }],
        request: async (op, command) => { calls++; operations.push(op); if (remote) return remote(op, command); return response; },
        changed, refreshed: () => undefined, timeoutMs });
    return { make, journal, legacy, storage, operations, state: () => state, calls: () => calls,
        setResponse(value: TherapyCommandResponse) { response = value; }, setRemote(value: typeof remote) { remote = value; },
        lock() { signal.abort(); }, unlock() { signal = new AbortController(); }, leave() { ownerCurrent = false; }, setUnavailable() { unavailable = true; }, setVersion(n: number) { version = n; }, setStatus(value: typeof status) { status = value; } };
}
const turn = () => new Promise(resolve => setTimeout(resolve, 20));
test('production consumer uses durable controller; legacy model remains recovery-only', () => {
    const source = readFileSync(new URL('../components/therapy-manager.tsx', import.meta.url), 'utf8');
    assert.doesNotMatch(source, /write: \(therapy, status/);
});
test('only explicit confirmation sends once, marker opaque, unknown does not retry on reread/reload', async () => {
    const f = fixture(), owner = f.make();
    owner.begin(therapy, 'completed', 'Paziente inventato'); assert.equal(f.calls(), 0);
    await Promise.all([owner.confirm(), owner.confirm()]); assert.deepEqual(f.operations, ['execute']);
    const marker = JSON.parse([...f.storage.values()][0]!);
    assert.deepEqual(Object.keys(marker).sort(), ['archiveGeneration', 'commandId', 'expectedVersion', 'patientId', 'protocol', 'therapyId']);
    assert.equal(f.state()?.phase, 'uncertain');
    f.setVersion(20); await owner.reread(); assert.equal(f.state()?.phase, 'uncertain');
    owner.cancel(); assert(owner.blocked); owner.dispose();
    const remount = f.make(); await remount.recover([{ ...therapy, version: 20 }], 'Paziente inventato');
    assert.equal(f.state()?.target, undefined); await remount.reread();
    assert.deepEqual(f.operations, ['execute', 'receipt', 'receipt']); assert.equal(f.state()?.phase, 'uncertain');
});
test('close resolves only from terminal host response and retains historical/current distinction', async () => {
    const f = fixture(), owner = f.make(); owner.begin(therapy, 'suspended', 'Inventato'); await owner.confirm();
    const command = f.journal.get(therapy.patientId)!;
    f.setResponse({ outcome: 'terminal', origin: 'local', historical: true, receipt: { ...command, actorRef: 'synthetic-actor', target: null, outcome: 'closed', reason: null, committedAt: 10, resultVersion: null, resultEndDate: null, auditEventId: null } });
    await owner.close(); assert.equal(f.state()?.phase, 'reviewed'); assert.equal(f.state()?.historical, true);
    assert.equal(f.state()?.current?.version, 3); assert.equal(f.journal.get(therapy.patientId), null);
    assert.deepEqual(f.operations, ['execute', 'close']); assert.equal(owner.blocked, false);
});
test('two tab claim serializes and only one execute reaches host', async () => {
    const f = fixture(), a = f.make(), b = f.make();
    a.begin(therapy, 'suspended', 'A'); b.begin(therapy, 'completed', 'B');
    await Promise.all([a.confirm(), b.confirm()]); assert.equal(f.calls(), 1); assert(a.blocked); assert(b.blocked);
});
test('legacy unresolved marker blocks new protocol and preserves legacy recovery', async () => {
    const f = fixture(), owner = f.make();
    await f.legacy.claim({ id: 'legacy-synthetic', patientId: therapy.patientId, therapyId: therapy.id, version: 3, outcome: 'unknown' });
    await owner.recover([therapy], 'Inventato'); assert.equal(f.state()?.legacy, true); assert(owner.blocked);
    owner.begin(therapy, 'completed', 'Inventato'); await owner.confirm(); await owner.close();
    assert.equal(f.calls(), 0); assert(f.legacy.get(therapy.patientId));
});
for (const stop of ['lock', 'patient', 'timeout'] as const) test(`late execute completion after ${stop} never clears marker or grants new intent`, async () => {
    const f = fixture(stop === 'timeout' ? 10 : 100), owner = f.make(); let resolve!: (value: TherapyCommandResponse) => void;
    f.setRemote(() => new Promise(yes => { resolve = yes; }));
    owner.begin(therapy, 'completed', 'Inventato'); const pending = owner.confirm(); await turn();
    if (stop === 'lock') f.lock(); if (stop === 'patient') f.leave();
    const command = f.journal.get(therapy.patientId)!;
    resolve({ outcome: 'terminal', origin: 'local', historical: false, receipt: { ...command, actorRef: 'synthetic-actor', target: 'completed', outcome: 'applied', committedAt: 10, resultEndDate: 10, resultVersion: 4, reason: null, auditEventId: 'synthetic-audit' } });
    await pending; await turn(); if (stop !== 'patient') assert.equal(f.state()?.phase, 'uncertain'); assert(f.journal.get(therapy.patientId)); assert(owner.blocked); assert.equal(f.calls(), 1);
});
test('storage unavailable denies before transport', async () => {
    const f = fixture(), owner = f.make(); owner.begin(therapy, 'completed', 'Inventato'); f.setUnavailable(); await owner.confirm(); assert.equal(f.calls(), 0); assert(owner.blocked); assert.equal(f.state()?.phase, 'unavailable'); assert.equal(f.state()?.newAttemptNotSent, true);
});

test('second tab prompt is retired by the shared pending marker before another confirmation', async () => {
    const f = fixture(), a = f.make(), b = f.make();
    a.begin(therapy, 'suspended', 'A'); b.begin(therapy, 'completed', 'B'); await a.confirm();
    await b.recover([therapy], 'B'); assert.equal(f.state()?.phase, 'uncertain');
    assert.equal(f.state()?.target, undefined); await b.confirm(); assert.equal(f.calls(), 1);
});

for (const field of ['drugName', 'dosage', 'status'] as const) test(`ENC2 in therapy ${field} cannot authorize a status command`, async () => {
    const h = fixture();
    const owner = h.make();
    owner.begin({ ...therapy, [field]: 'ENC2:invalid-file-field' }, 'completed', 'Sintetico');
    await owner.confirm();
    assert.equal(h.state()?.phase, 'unavailable'); assert.equal(h.calls(), 0);
});

for (const origin of ['imported', 'unattested'] as const) test(`an ${origin} applied receipt is shown as history even when the current therapy matches`, async () => {
    const f = fixture(), owner = f.make();
    owner.begin(therapy, 'active', 'Persona sintetica');
    const command = f.state()!.command!;
    f.setVersion(4);
    f.setResponse({ outcome: 'terminal', origin, historical: true, receipt: {
        ...command, actorRef: 'synthetic-actor', target: 'active', outcome: 'applied', reason: null,
        committedAt: 10, resultVersion: 4, resultEndDate: null, auditEventId: 'synthetic-imported-audit',
    } });
    await owner.confirm();
    assert.equal(f.state()?.phase, 'reviewed');
    assert.equal(f.state()?.origin, origin);
    assert.equal(f.state()?.historical, true);
    const source = readFileSync(new URL('../components/therapy-manager.tsx', import.meta.url), 'utf8');
    assert.match(source, /Ricevuta importata da un file portabile/);
});

test('a tab whose request another tab resolved and replaced does not show the replacement as its own registration', async () => {
    const f = fixture();
    const tab = () => { let view: DurableStatusState<typeof therapy> | null = null; return { controller: f.make(value => { view = value; }), view: () => view }; };
    const first = tab(), second = tab();
    const executed: string[] = [];
    const receipt = (command: { commandId: string }, outcome: 'applied' | 'closed') => ({ ...f.journal.get(therapy.patientId)!, ...command, actorRef: 'synthetic-actor',
        target: outcome === 'applied' ? 'suspended' as const : null, outcome, reason: null, committedAt: 10,
        resultVersion: outcome === 'applied' ? 4 : null, resultEndDate: null, auditEventId: outcome === 'applied' ? 'synthetic-audit' : null });
    f.setRemote(async (op, command) => {
        const { commandId } = command as { commandId: string };
        if (op === 'execute') {
            executed.push(commandId);
            if (executed.length === 1) throw new Error('Synthetic request never delivered');
            f.setVersion(4); f.setStatus('suspended');
            throw new Error('Synthetic reply lost after commit');
        }
        if (op === 'close') return { outcome: 'terminal', origin: 'local', historical: false, receipt: receipt({ commandId }, 'closed') };
        return { outcome: 'terminal', origin: 'local', historical: false, receipt: receipt({ commandId }, 'applied') };
    });
    first.controller.begin(therapy, 'completed', 'Persona sintetica');
    await first.controller.confirm();
    assert.equal(first.view()?.phase, 'uncertain');
    const requested = first.view()!.command!.commandId;
    await second.controller.recover([therapy], 'Persona sintetica');
    await second.controller.close();
    assert.equal(second.view()?.receipt?.outcome, 'closed');
    second.controller.begin(therapy, 'suspended', 'Persona sintetica');
    await second.controller.confirm();
    assert.equal(second.view()?.phase, 'uncertain');
    const replacement = second.view()!.command!.commandId;
    assert.notEqual(replacement, requested);
    assert.equal(first.view()?.command?.commandId, requested);
    await first.controller.recover([therapy], 'Persona sintetica');
    assert.equal(first.view()?.phase, 'uncertain');
    await first.controller.reread();
    assert.equal(first.view()?.receipt?.commandId, replacement);
    assert.equal(first.view()?.current?.status, 'suspended');
    assert.notEqual(first.view()?.phase, 'registered');
    assert.equal(first.view()?.phase, 'reviewed');
    assert.equal(first.view()?.replaced, true);
    assert.equal(first.controller.blocked, false);
    await second.controller.reread();
    assert.equal(second.view()?.phase, 'registered');
    assert.equal(second.view()?.replaced, undefined);
    assert.deepEqual(executed, [requested, replacement]);
});
