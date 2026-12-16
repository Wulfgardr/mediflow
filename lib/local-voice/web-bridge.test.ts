import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import test from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { localVoiceClient } from './client.mjs';
import { startFakeLocalVoice } from './fake-service.test-support.ts';
import { createLocalVoiceBridge } from './web-bridge.ts';

const first = { session: 'first-session', visit: 'first-visit' };
const second = { session: 'second-session', visit: 'second-visit' };
const firstInput = { mode: 'visit', subject: 'paziente:synthetic-first' } as const;
const secondInput = { mode: 'visit', subject: 'paziente:synthetic-second' } as const;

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
