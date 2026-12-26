import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import test, { type TestContext } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { localVoiceClient } from './client.mjs';
import { startFakeLocalVoice, type FakeLocalVoiceState } from './fake-service.test-support.ts';
import { createLocalVoiceBridge } from './web-bridge.ts';

const first = { session: 'first-session', visit: 'first-visit' };
const second = { session: 'second-session', visit: 'second-visit' };
const firstInput = { mode: 'visit', subject: 'paziente:synthetic-first' } as const;
const secondInput = { mode: 'visit', subject: 'paziente:synthetic-second' } as const;

function webSession() {
    let active = true;
    const callbacks = new Set<() => void>();
    const onRetire = (dispose: () => void) => {
        if (!active) return null;
        callbacks.add(dispose);
        return () => { callbacks.delete(dispose); };
    };
    return {
        caller: { ...first, onRetire },
        count: () => callbacks.size,
        lock() {
            active = false;
            for (const dispose of callbacks) dispose();
            callbacks.clear();
        },
    };
}

async function recording(t: TestContext, lines: FakeLocalVoiceState['lines'] = []) {
    const secret = randomBytes(32).toString('hex');
    const service = await startFakeLocalVoice({ secret, lines });
    t.after(service.close);
    const endpoint = { url: service.url, secret };
    return { session: webSession(), service, endpoint, client: localVoiceClient(endpoint) };
}

test('la chiusura mentre il servizio apre una visita impedisce anche il comando di avvio', async t => {
    const { session, service, endpoint, client } = await recording(t);
    const bridge = createLocalVoiceBridge({ endpoint: () => endpoint, client: () => ({
        ...client,
        async create(input) {
            const created = await client.create(input);
            session.lock();
            return created;
        },
    }) });
    assert.equal((await bridge.create(session.caller, firstInput)).status, 401);
    assert.equal(service.state.requests.some(request => request.path.endsWith('/commands')), false);
    assert.equal(service.state.session, null);
    assert.equal(session.count(), 0);
});

test('al blocco si azzera anche l’audio in transito o in coda, senza accettare una conferma tardiva', { timeout: 10_000 }, async t => {
    const { session, service, endpoint, client } = await recording(t);
    const captured = Promise.withResolvers<void>();
    const deliver = Promise.withResolvers<void>();
    const cleared = Promise.withResolvers<void>();
    const bridge = createLocalVoiceBridge({ endpoint: () => endpoint, client: () => ({
        ...client,
        async audio(id, pcm) {
            const reply = await client.audio(id, pcm);
            captured.resolve();
            await deliver.promise;
            return reply;
        },
        async discard(id) {
            const deleted = await client.discard(id);
            cleared.resolve();
            return deleted;
        },
    }) });
    assert.equal((await bridge.create(session.caller, firstInput)).status, 200);
    const id = service.state.session!.id;
    assert.equal((await bridge.snapshot(first, id, firstInput.subject)).status, 200);
    const blocks = [Uint8Array.of(15, 16), Uint8Array.of(17, 18)];
    const pending = blocks.map((pcm, index) => bridge.audio(first, id, firstInput.subject, String(index), pcm));
    const stop = bridge.command(first, id, firstInput.subject, 'stop');
    try {
        await Promise.race([captured.promise, pending[0]!.then(reply => assert.fail(JSON.stringify(reply)))]);
        session.lock();
        assert.deepEqual(blocks, [new Uint8Array(2), new Uint8Array(2)]);
        assert.equal((await bridge.snapshot(first, id, firstInput.subject)).status, 404);
        await cleared.promise;
        assert.equal(service.state.session, null);
        assert.deepEqual(service.state.blocks, []);
    } finally { deliver.resolve(); }
    assert.deepEqual((await Promise.all(pending)).map(reply => reply.status), [404, 404]);
    assert.equal((await stop).status, 404);
    assert.equal(service.state.requests.filter(request => request.path.endsWith('/commands')).length, 1);
    assert.equal(service.state.requests.filter(request => request.path.endsWith('/audio')).length, 1);
});

test('un DELETE fallito dopo il blocco non restituisce la revisione e non tocca la visita successiva', { timeout: 10_000 }, async t => {
    const { session, service, endpoint, client } = await recording(t, [{ speaker: 'doctor', text: 'Visita sintetica.' }]);
    const fail = Promise.withResolvers<void>();
    const cleared = Promise.withResolvers<void>();
    let firstAttempt = true;
    const bridge = createLocalVoiceBridge({ endpoint: () => endpoint, client: () => ({
        ...client,
        async discard(id) {
            if (firstAttempt) {
                firstAttempt = false;
                await fail.promise;
                throw new Error('Temporary service failure');
            }
            const deleted = await client.discard(id);
            cleared.resolve();
            return deleted;
        },
    }) });
    assert.equal((await bridge.create(session.caller, firstInput)).status, 200);
    const id = service.state.session!.id;
    assert.equal((await bridge.snapshot(first, id, firstInput.subject)).status, 200);
    assert.equal((await bridge.command(first, id, firstInput.subject, 'stop')).status, 200);
    let retired = 0;
    assert.equal((await bridge.reviewed(first, id, firstInput.subject, () => { retired++; })).status, 200);
    const removing = bridge.discard(first, id, firstInput.subject);
    try {
        assert.equal(session.count(), 1);
        session.lock();
        assert.equal(retired, 1);
        await cleared.promise;
        assert.equal(service.state.session?.id, undefined);
        assert.equal((await bridge.create(second, secondInput)).status, 200);
    } finally { fail.resolve(); }
    assert.equal((await removing).status, 502);
    assert.equal((await bridge.snapshot(first, id, firstInput.subject)).status, 404);
    const current = service.state.session;
    assert.ok(current);
    assert.equal((await bridge.snapshot(second, current.id, secondInput.subject)).status, 200);
    assert.equal((await bridge.discard(second, current.id, secondInput.subject)).status, 204);
    assert.equal(retired, 1);
});

test('con il servizio irraggiungibile la risposta tardiva allo scarto non riapre la visita bloccata', { timeout: 10_000 }, async t => {
    const { session, service, endpoint, client } = await recording(t);
    const pending = Promise.withResolvers<void>();
    const retried = Promise.withResolvers<void>();
    let attempts = 0;
    const bridge = createLocalVoiceBridge({ endpoint: () => endpoint, client: () => ({
        ...client,
        async discard(id) {
            const attempt = ++attempts;
            if (attempt === 1) await pending.promise;
            if (attempt === 3) retried.resolve();
            if (attempt <= 3) throw new Error('Service unavailable');
            return client.discard(id);
        },
    }) });
    assert.equal((await bridge.create(session.caller, firstInput)).status, 200);
    const id = service.state.session!.id;
    const removal = bridge.discard(first, id, firstInput.subject);
    try {
        session.lock();
        await retried.promise;
    } finally { pending.resolve(); }
    assert.equal((await removal).status, 502);
    assert.equal(service.state.session?.id, id);
    assert.equal((await bridge.snapshot(first, id, firstInput.subject)).status, 404);
    assert.equal((await bridge.create(second, secondInput)).status, 200);
    assert.notEqual(service.state.session?.id, id);
    assert.equal((await bridge.discard(second, service.state.session!.id, secondInput.subject)).status, 204);
});

test('un avvio fallito libera la sessione anche se il primo scarto non arriva', { timeout: 10_000 }, async t => {
    const { session, service, endpoint, client } = await recording(t);
    const cleared = Promise.withResolvers<void>();
    let attempts = 0;
    const bridge = createLocalVoiceBridge({ endpoint: () => endpoint, client: () => ({
        ...client,
        async command() { throw new Error('Service unavailable'); },
        async discard(id) {
            if (++attempts === 1) throw new Error('Service unavailable');
            const result = await client.discard(id);
            cleared.resolve();
            return result;
        },
    }) });
    assert.equal((await bridge.create(session.caller, firstInput)).status, 502);
    assert.equal(session.count(), 0);
    await cleared.promise;
    assert.equal(service.state.session, null);
    assert.equal(attempts, 2);
});

test('se lo scarto fallisce, l’audio già accettato non si registra due volte', { timeout: 10_000 }, async t => {
    const { session, service, endpoint, client } = await recording(t);
    let refuse = true;
    const received = Promise.withResolvers<void>();
    const deliver = Promise.withResolvers<void>();
    const bridge = createLocalVoiceBridge({ endpoint: () => endpoint, client: () => ({
        ...client,
        async audio(id, pcm) {
            const reply = await client.audio(id, pcm);
            received.resolve();
            await deliver.promise;
            return reply;
        },
        async discard(id) {
            if (refuse) { refuse = false; throw new Error('Temporary service failure'); }
            return client.discard(id);
        },
    }) });
    assert.equal((await bridge.create(session.caller, firstInput)).status, 200);
    const id = service.state.session!.id;
    await bridge.snapshot(first, id, firstInput.subject);
    const send = () => bridge.audio(first, id, firstInput.subject, '0', Uint8Array.of(24, 26));
    const sending = send();
    await received.promise;
    const removing = bridge.discard(first, id, firstInput.subject);
    deliver.resolve();
    assert.equal((await removing).status, 502);
    assert.equal((await sending).status, 202);
    assert.deepEqual((await send()).body, { sequence: 0, repeated: true, expected: 1, confirmed: true });
    assert.equal(service.state.blocks.length, 1);
    assert.equal(session.count(), 1);
    assert.equal((await bridge.discard(first, id, firstInput.subject)).status, 204);
    assert.equal(session.count(), 0);
});

test('se il servizio non risponde al blocco si ritenta solo lo scarto di quella registrazione', { timeout: 10_000 }, async t => {
    const { session, service, endpoint, client } = await recording(t);
    const attempts: string[] = [];
    const cleared = Promise.withResolvers<void>();
    const bridge = createLocalVoiceBridge({ endpoint: () => endpoint, client: () => ({
        ...client,
        async discard(id) {
            if (attempts.push(id) === 1) throw new Error('Temporary service failure');
            const result = await client.discard(id);
            cleared.resolve();
            return result;
        },
    }) });
    await bridge.create(session.caller, firstInput);
    const id = service.state.session!.id;
    await bridge.snapshot(first, id, firstInput.subject);
    await bridge.audio(first, id, firstInput.subject, '0', Uint8Array.of(12, 34));
    assert.equal(service.state.blocks.length, 1);
    session.lock();
    assert.equal((await bridge.snapshot(first, id, firstInput.subject)).status, 404);
    await cleared.promise;
    assert.deepEqual(attempts, [id, id]);
    assert.equal(service.state.session, null);
    assert.deepEqual(service.state.blocks, []);
});

test('a competing start cannot discard a session whose create response is still pending', async (t) => {
    const secret = randomBytes(32).toString('hex');
    const service = await startFakeLocalVoice({ secret });
    t.after(service.close);
    const endpoint = { url: service.url, secret };
    const client = localVoiceClient(endpoint);
    const firstCreated = Promise.withResolvers<void>();
    const deliverFirst = Promise.withResolvers<void>();
    let creates = 0;
    const bridge = createLocalVoiceBridge({
        endpoint: () => endpoint,
        client: () => ({
            ...client,
            async create(input) {
                const isFirst = ++creates === 1;
                const session = await client.create(input);
                if (isFirst) {
                    firstCreated.resolve();
                    await deliverFirst.promise;
                }
                return session;
            },
        }),
    });

    const starting = bridge.create(first, firstInput);
    await Promise.race([firstCreated.promise, starting.then(reply => assert.fail(JSON.stringify(reply)))]);
    const originalId = service.state.session?.id;
    assert.ok(originalId);
    const competing = bridge.create(second, secondInput);
    await setImmediate();
    if (creates > 1) await competing;
    deliverFirst.resolve();

    assert.equal((await starting).status, 200);
    assert.deepEqual(await competing, { status: 409, body: { error: 'session-active' } });
    assert.equal(service.state.session?.id, originalId);
    assert.equal((await bridge.snapshot(first, originalId, firstInput.subject)).status, 200);
    assert.equal((await bridge.snapshot(second, originalId, firstInput.subject)).status, 404);
    assert.equal(service.state.requests.some(request => request.method === 'DELETE'), false);
});

test('a new Web bridge replaces a service session left by the previous bridge', async (t) => {
    const secret = randomBytes(32).toString('hex');
    const service = await startFakeLocalVoice({ secret });
    t.after(service.close);
    const endpoint = () => ({ url: service.url, secret });
    const oldBridge = createLocalVoiceBridge({ endpoint });
    assert.equal((await oldBridge.create(first, firstInput)).status, 200);
    const oldId = service.state.session?.id;
    assert.ok(oldId);

    const newBridge = createLocalVoiceBridge({ endpoint });
    assert.equal((await newBridge.create(second, secondInput)).status, 200);
    assert.notEqual(service.state.session?.id, oldId);
    assert.equal(service.state.session?.subject, secondInput.subject);
    assert.equal((await newBridge.snapshot(first, oldId, firstInput.subject)).status, 404);
    assert.deepEqual(service.state.requests.filter(request => request.method === 'DELETE').map(request => request.path), [`/v1/sessions/${oldId}`]);
});

test('quando la pagina scompare senza DELETE scade solo la registrazione abbandonata', async (t) => {
    const secret = randomBytes(32).toString('hex');
    const service = await startFakeLocalVoice({ secret });
    t.after(service.close);
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const bridge = createLocalVoiceBridge({ endpoint: () => ({ url: service.url, secret }), leaseMs: 180_000 });
    const created = await bridge.create(first, firstInput);
    assert.equal(created.status, 200);
    const id = service.state.session!.id;
    t.mock.timers.tick(100_000);
    assert.equal((await bridge.snapshot(first, id, firstInput.subject)).status, 200);
    t.mock.timers.tick(100_000);
    assert.equal((await bridge.snapshot(second, id, firstInput.subject)).status, 404);
    assert.equal(service.state.session?.id, id);
    t.mock.timers.tick(80_001);
    assert.equal((await bridge.snapshot(first, id, firstInput.subject)).status, 404);
    for (let i = 0; i < 100 && service.state.session; i++) await setImmediate();
    assert.equal(service.state.session, null);
});

test('scartare la visita azzera anche il PCM in attesa di un comando', async (t) => {
    const secret = randomBytes(32).toString('hex');
    const service = await startFakeLocalVoice({ secret });
    t.after(service.close);
    const endpoint = { url: service.url, secret };
    const client = localVoiceClient(endpoint);
    const received = Promise.withResolvers<void>();
    const deliver = Promise.withResolvers<void>();
    const bridge = createLocalVoiceBridge({ endpoint: () => endpoint, client: () => ({
        ...client,
        async command(id, command) {
            const reply = await client.command(id, command);
            if (command === 'stop') { received.resolve(); await deliver.promise; }
            return reply;
        },
    }) });
    assert.equal((await bridge.create(first, firstInput)).status, 200);
    const id = service.state.session!.id;
    assert.equal((await bridge.snapshot(first, id, firstInput.subject)).status, 200);
    const stopping = bridge.command(first, id, firstInput.subject, 'stop');
    await Promise.race([received.promise, stopping.then(reply => assert.fail(JSON.stringify(reply)))]);
    const pcm = Uint8Array.of(42, 0);
    const queued = bridge.audio(first, id, firstInput.subject, '0', pcm);
    try {
        assert.equal((await bridge.discard(first, id, firstInput.subject)).status, 204);
        assert.deepEqual(pcm, Uint8Array.of(0, 0));
    } finally { deliver.resolve(); }
    assert.equal((await queued).status, 404);
    assert.notEqual((await stopping).status, 200);
    assert.equal(service.state.requests.some(request => request.path.endsWith('/audio')), false);
});

test('ogni nuova preparazione ritira la precedente, anche senza una chiusura esplicita', async t => {
    const secret = randomBytes(32).toString('hex');
    const service = await startFakeLocalVoice({ secret, lines: [{ speaker: 'doctor', text: 'Visita sintetica.' }] });
    t.after(service.close);
    const bridge = createLocalVoiceBridge({ endpoint: () => ({ url: service.url, secret }) });
    await bridge.create(first, firstInput);
    const id = service.state.session!.id;
    await bridge.snapshot(first, id, firstInput.subject);
    assert.equal((await bridge.command(first, id, firstInput.subject, 'stop')).status, 200);
    const retired: number[] = [];
    for (let i = 0; i < 10; i++) {
        assert.equal((await bridge.reviewed(first, id, firstInput.subject, () => retired.push(i))).status, 200);
        assert.deepEqual(retired, Array.from({ length: i }, (_, j) => j));
    }
    await bridge.discard(first, id, firstInput.subject);
    assert.deepEqual(retired, Array.from({ length: 10 }, (_, j) => j));
});

test('un DELETE temporaneamente indisponibile conserva la revisione per la stessa visita', async (t) => {
    const secret = randomBytes(32).toString('hex');
    const service = await startFakeLocalVoice({ secret, lines: [{ speaker: 'doctor', text: 'Visita sintetica.' }] });
    t.after(service.close);
    const endpoint = { url: service.url, secret };
    const client = localVoiceClient(endpoint);
    let refuse = true;
    let delayRead = false;
    const captured = Promise.withResolvers<void>();
    const deliver = Promise.withResolvers<void>();
    const bridge = createLocalVoiceBridge({ endpoint: () => endpoint, client: () => ({
        ...client,
        async get(id) {
            const snapshot = await client.get(id);
            if (delayRead) { delayRead = false; captured.resolve(); await deliver.promise; }
            return snapshot;
        },
        async discard(id) {
            if (refuse) { refuse = false; throw new Error('Temporary service failure'); }
            return client.discard(id);
        },
    }) });
    await bridge.create(first, firstInput);
    const id = service.state.session!.id;
    await bridge.snapshot(first, id, firstInput.subject);
    assert.equal((await bridge.command(first, id, firstInput.subject, 'stop')).status, 200);
    delayRead = true;
    const lateRead = bridge.snapshot(first, id, firstInput.subject);
    await captured.promise;
    try {
        assert.equal((await bridge.discard(first, id, firstInput.subject)).status, 502);
    } finally { deliver.resolve(); }
    assert.equal((await lateRead).status, 409);
    assert.equal((await bridge.snapshot(second, id, firstInput.subject)).status, 404);
    const retry = await bridge.snapshot(first, id, firstInput.subject);
    assert.equal(retry.status, 200);
    assert.match(JSON.stringify(retry.body), /Visita sintetica/u);
    assert.equal((await bridge.discard(first, id, firstInput.subject)).status, 204);
    assert.equal((await bridge.snapshot(first, id, firstInput.subject)).status, 404);
    assert.equal(service.state.session, null);
});
