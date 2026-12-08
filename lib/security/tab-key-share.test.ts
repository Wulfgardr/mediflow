import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createTabKeyShare } from './tab-key-share';
import { createWebSessionProofBindings } from './web-session-proof';

class SignallingChannel extends BroadcastChannel {
    readonly sent: string[][] = [];

    override postMessage(packet: Record<string, unknown>) {
        this.sent.push(Object.keys(packet).sort());
        super.postMessage(packet);
    }
}

async function pair(beforeAccept = async () => {}) {
    const name = 'synthetic-tab-key-' + crypto.randomUUID();
    let binding = 'synthetic-session-1';
    const authority = createWebSessionProofBindings();
    const source = { kind: 'web' as const, digest: 'a'.repeat(64) };
    const revoke = authority.bind('control', binding, Date.now() + 10_000, source);
    const access = (recipient: string) => {
        const proof = { kind: 'web' as const, digest: recipient };
        return {
            currentBinding: () => binding,
            recipient: async () => recipient,
            offer: async (target: string, id: string) => authority.offerTab('control', binding, proof, target, id),
            async accept(id: string) {
                await beforeAccept();
                const grant = authority.acceptTab(proof, id);
                return grant && { binding: grant.sessionId, delivery: grant.delivery };
            },
            reconcile() {},
        };
    };
    const signals = new SignallingChannel(name);
    const a = createTabKeyShare<{ id: string }>(signals, access(source.digest));
    const b = createTabKeyShare<{ id: string }>(new BroadcastChannel(name), access('b'.repeat(64)));
    const key = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, true, ['encrypt', 'decrypt']);
    await a.publish({ key, user: { id: 'synthetic-doctor' }, wrapping: null });
    return {
        a, b, key, signals, revoke,
        async newPeerRequest() {
            const peer = createTabKeyShare<{ id: string }>(new BroadcastChannel(name), access('c'.repeat(64)));
            try { return await peer.request(1000); } finally { peer.dispose(); }
        },
        replace() { binding = 'synthetic-session-2'; },
        close() { a.dispose(); b.dispose(); },
    };
}

test('a second tab receives a nonextractable CryptoKey that opens the original ciphertext', async () => {
    const f = await pair();
    try {
        const result = await f.b.request(1000);
        assert.ok(result);
        assert.equal(result.user.id, 'synthetic-doctor');
        assert.equal(result.key.extractable, false);
        const iv = crypto.getRandomValues(new Uint8Array(12));
        const ciphertext = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, f.key, new TextEncoder().encode('SYNTHETIC_CIPHERTEXT'));
        assert.equal(new TextDecoder().decode(await crypto.subtle.decrypt({ name: 'AES-GCM', iv }, result.key, ciphertext)), 'SYNTHETIC_CIPHERTEXT');
        await assert.rejects(crypto.subtle.exportKey('raw', result.key));
    } finally { f.close(); }
});

test('an idle-locked donor has no key to send', async () => {
    const f = await pair();
    try { f.a.clear(); assert.equal(await f.b.request(40), null); } finally { f.close(); }
});

test('server revocation prevents transfer even while the donor still holds its key', async () => {
    const f = await pair();
    try { f.revoke(); assert.equal(await f.b.request(40), null); } finally { f.close(); }
});

test('a new session cannot receive a key published under the previous session', async () => {
    const f = await pair();
    try { f.replace(); assert.equal(await f.b.request(40), null); } finally { f.close(); }
});

test('a local lock invalidates a response already in flight', async () => {
    const f = await pair();
    try {
        const pending = f.b.request(40);
        f.b.clear();
        assert.equal(await pending, null);
    } finally { f.close(); }
});

test('a peer made from a transferred key can serve a third tab after the original closes', async () => {
    const f = await pair();
    try {
        const shared = await f.b.request(1000);
        assert.ok(shared);
        await f.b.publish(shared);
        f.a.clear();
        assert.ok(await f.a.request(1000));
    } finally { f.close(); }
});

test('the donor sends only a request acknowledgement on the common channel while admission is pending', { timeout: 3000 }, async () => {
    const accepting = Promise.withResolvers<void>();
    const confirm = Promise.withResolvers<void>();
    const f = await pair(async () => { accepting.resolve(); await confirm.promise; });
    try {
        const joined = f.b.request(1000);
        await accepting.promise;
        assert.deepEqual(f.signals.sent, [['requestId', 'type']]);
        confirm.resolve();
        assert.ok(await joined);
        assert.deepEqual(f.signals.sent, [['requestId', 'type']]);
    } finally { confirm.resolve(); f.close(); }
});

test('refusing one acceptance leaves the donor able to serve a later request', async () => {
    let refused = true;
    const f = await pair(async () => { if (refused) throw new Error('admission denied'); });
    try {
        assert.equal(await f.b.request(1000), null);
        assert.deepEqual(f.signals.sent, [['requestId', 'type']]);
        refused = false;
        assert.ok(await f.newPeerRequest());
    } finally { f.close(); }
});

for (const lock of ['donor', 'recipient', 'server'] as const) {
    test('a ' + lock + ' lock during acceptance prevents delivery', { timeout: 3000 }, async () => {
        const accepting = Promise.withResolvers<void>();
        const confirm = Promise.withResolvers<void>();
        const f = await pair(async () => { accepting.resolve(); await confirm.promise; });
        try {
            const joined = f.b.request(250);
            await accepting.promise;
            if (lock === 'donor') f.a.clear();
            if (lock === 'recipient') f.b.clear();
            if (lock === 'server') f.revoke();
            confirm.resolve();
            assert.equal(await joined, null);
        } finally { confirm.resolve(); f.close(); }
    });
}
