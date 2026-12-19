import test from 'node:test';
import assert from 'node:assert/strict';
import {
    buildNetworkCapabilitiesResponse,
    buildNetworkNodeSummary,
    createPairingIntentDraft,
    NETWORK_MODE_KEY,
} from './network-contract.ts';
import {
    addPendingPairingIntent,
    confirmPendingPairingIntent,
    hashNetworkPairedClientToken,
    MAX_PENDING_PAIRING_INTENTS,
    MAX_PENDING_PAIRING_INTENT_BYTES,
    NETWORK_PAIRED_CLIENT_ID_HEADER,
    NETWORK_PAIRED_CLIENT_TOKEN_HEADER,
    parseNetworkPairingState,
    serializeNetworkPairingState,
    removePairedClient,
    type NetworkPairingState,
    type StoredNetworkPairedClient,
} from './network-pairing-model.ts';
import { authenticatePairedClientRequest } from './network-paired-client-auth.ts';

function buildHomeBaseIntent(clientPlatform: 'macos' | 'ios' | 'ipados' | 'windows' | 'linux' = 'ipados') {
    const result = createPairingIntentDraft({
        nodeSummary: buildNetworkNodeSummary({
            nodeId: 'node-1',
            snapshot: {
                [NETWORK_MODE_KEY]: 'network-home-base',
                clinicName: 'MediFlow Studio',
            },
            hostName: 'mediflow-mac.local',
        }),
        snapshot: {
            [NETWORK_MODE_KEY]: 'network-home-base',
            clinicName: 'MediFlow Studio',
        },
        payload: {
            deviceName: 'Desk iPad',
            clientPlatform,
            requestedCapabilities: ['network.replica.readonly-patients'],
        },
        now: new Date('2026-04-04T09:00:00.000Z'),
    });

    assert.equal(result.ok, true);
    if (!result.ok) {
        throw new Error('Expected a valid pairing intent draft.');
    }

    return result.value;
}

function admitIntent(intent: ReturnType<typeof buildHomeBaseIntent>) {
    const admission = addPendingPairingIntent({ intents: [], clients: [] }, intent, new Date(intent.requestedAt));
    assert.ok(admission.ok);
    return admission.nextState;
}

test('confirmPendingPairingIntent removes the intent and persists only the token hash', () => {
    const intent = buildHomeBaseIntent();
    const state = admitIntent(intent);

    const result = confirmPendingPairingIntent({
        state,
        intentId: intent.intentId,
        now: new Date('2026-04-04T09:02:00.000Z'),
    });

    assert.equal(result.ok, true);
    if (!result.ok) return;

    assert.equal(result.value.status, 'paired');
    assert.equal(result.value.pairedClient.grantedCapabilities[0], 'network.replica.readonly-patients');
    assert.equal(result.nextState.intents.length, 0);
    assert.equal(result.nextState.clients.length, 1);
    assert.notEqual(result.value.pairedClientToken, result.nextState.clients[0].tokenHash);
    assert.equal(
        hashNetworkPairedClientToken(result.value.pairedClientToken),
        result.nextState.clients[0].tokenHash,
    );
});

test('confirmPendingPairingIntent rejects expired intents', () => {
    const intent = buildHomeBaseIntent();
    const state = admitIntent(intent);

    const result = confirmPendingPairingIntent({
        state,
        intentId: intent.intentId,
        now: new Date('2026-04-04T09:11:00.000Z'),
    });

    assert.equal(result.ok, false);
    if (result.ok) return;
    assert.equal(result.status, 409);
    assert.equal(result.value.code, 'PAIRING_INTENT_EXPIRED');
});

test('authenticatePairedClientRequest requires both paired client headers', () => {
    const intent = buildHomeBaseIntent();
    const state = admitIntent(intent);
    const result = confirmPendingPairingIntent({
        state,
        intentId: intent.intentId,
        now: new Date('2026-04-04T09:02:00.000Z'),
    });

    assert.equal(result.ok, true);
    if (!result.ok) return;

    const request = new Request('https://127.0.0.1:3443/api/v1/network/patients', {
        headers: {
            [NETWORK_PAIRED_CLIENT_ID_HEADER]: result.value.pairedClient.clientId,
            [NETWORK_PAIRED_CLIENT_TOKEN_HEADER]: result.value.pairedClientToken,
        },
    });

    const authenticated = authenticatePairedClientRequest(request, result.nextState.clients);
    assert.ok(authenticated);
    assert.equal(authenticated?.clientId, result.value.pairedClient.clientId);

    const invalidRequest = new Request('https://127.0.0.1:3443/api/v1/network/patients', {
        headers: {
            [NETWORK_PAIRED_CLIENT_ID_HEADER]: result.value.pairedClient.clientId,
            [NETWORK_PAIRED_CLIENT_TOKEN_HEADER]: 'wrong-token',
        },
    });
    assert.equal(authenticatePairedClientRequest(invalidRequest, result.nextState.clients), null);
});

function buildStoredClient(clientId: string, token: string): StoredNetworkPairedClient {
    return {
        clientId,
        deviceName: `${clientId} device`,
        clientPlatform: 'ipados',
        appVersion: '1.0.0',
        grantedCapabilities: ['network.replica.readonly-patients'],
        pairedAt: '2026-07-29T09:00:00.000Z',
        lastSeenAt: null,
        sourceIntentId: `${clientId}-intent`,
        tokenHash: hashNetworkPairedClientToken(token),
    };
}

function buildRemovalState(): NetworkPairingState {
    return {
        intents: [buildHomeBaseIntent()],
        clients: [
            buildStoredClient('client-remove', 'token-remove'),
            buildStoredClient('client-keep', 'token-keep'),
        ],
    };
}

test('removePairedClient removes only the requested client', () => {
    const state = buildRemovalState();
    const result = removePairedClient(state, 'client-remove');

    assert.equal(result.ok, true);
    if (!result.ok) return;
    assert.equal(result.status, 200);
    assert.deepEqual(result.value, { removedClientId: 'client-remove' });
    assert.deepEqual(result.nextState.clients.map((client) => client.clientId), ['client-keep']);
    assert.equal(result.nextState.intents, state.intents);
    assert.equal(state.clients.length, 2);
});

test('removePairedClient returns 404 for an unknown client id', () => {
    const state = buildRemovalState();
    const result = removePairedClient(state, 'client-unknown');

    assert.equal(result.ok, false);
    if (result.ok) return;
    assert.equal(result.status, 404);
    assert.deepEqual(result.value, {
        error: 'Not Found',
        code: 'PAIRING_CLIENT_NOT_FOUND',
        message: 'Paired client not found.',
    });
});

test('removed paired credentials no longer authenticate', () => {
    const result = removePairedClient(buildRemovalState(), 'client-remove');
    assert.equal(result.ok, true);
    if (!result.ok) return;

    const request = new Request('https://127.0.0.1:3443/api/v1/network/node', {
        headers: {
            [NETWORK_PAIRED_CLIENT_ID_HEADER]: 'client-remove',
            [NETWORK_PAIRED_CLIENT_TOKEN_HEADER]: 'token-remove',
        },
    });
    assert.equal(authenticatePairedClientRequest(request, result.nextState.clients), null);
});

test('removing one paired client preserves authentication for other clients', () => {
    const result = removePairedClient(buildRemovalState(), 'client-remove');
    assert.equal(result.ok, true);
    if (!result.ok) return;

    const request = new Request('https://127.0.0.1:3443/api/v1/network/node', {
        headers: {
            [NETWORK_PAIRED_CLIENT_ID_HEADER]: 'client-keep',
            [NETWORK_PAIRED_CLIENT_TOKEN_HEADER]: 'token-keep',
        },
    });
    const authenticated = authenticatePairedClientRequest(request, result.nextState.clients);
    assert.equal(authenticated?.clientId, 'client-keep');
});

test('desktop pairing preserves the declared platform through confirmation, persistence, authentication and revocation', () => {
    for (const platform of ['macos', 'ios', 'ipados', 'windows', 'linux'] as const) {
        const intent = buildHomeBaseIntent(platform);
        assert.equal(intent.requestedBy.clientPlatform, platform);
        const before = admitIntent(intent);
        const loaded = parseNetworkPairingState(serializeNetworkPairingState(before), new Date('2026-04-04T09:01:00.000Z'));
        assert.deepEqual(loaded, before);
        const confirmed = confirmPendingPairingIntent({ state: loaded, intentId: intent.intentId, now: new Date('2026-04-04T09:02:00.000Z') });
        assert.ok(confirmed.ok);
        if (!confirmed.ok) continue;
        const persisted = parseNetworkPairingState(serializeNetworkPairingState(confirmed.nextState));
        assert.equal(persisted.clients[0]?.clientPlatform, platform);
        assert.deepEqual(persisted.clients[0]?.grantedCapabilities, ['network.replica.readonly-patients'],
            'a platform value never adds capabilities');
        const request = new Request('https://127.0.0.1:3443/api/v1/network/patients', { headers: {
            [NETWORK_PAIRED_CLIENT_ID_HEADER]: confirmed.value.pairedClient.clientId,
            [NETWORK_PAIRED_CLIENT_TOKEN_HEADER]: confirmed.value.pairedClientToken,
        } });
        assert.equal(authenticatePairedClientRequest(request, persisted.clients)?.clientPlatform, platform);
        const removed = removePairedClient(persisted, confirmed.value.pairedClient.clientId);
        assert.ok(removed.ok);
        if (removed.ok) assert.equal(authenticatePairedClientRequest(request, removed.nextState.clients), null);
    }
});

test('unknown platforms cannot enter either pairing admission or the persisted roster', () => {
    const valid = buildHomeBaseIntent('linux');
    for (const platform of ['android', 'web', 'Windows', '', null, 1]) {
        const draft = createPairingIntentDraft({
            nodeSummary: buildNetworkNodeSummary({ nodeId: 'node-1', snapshot: { [NETWORK_MODE_KEY]: 'network-home-base' }, hostName: 'synthetic' }),
            snapshot: { [NETWORK_MODE_KEY]: 'network-home-base' },
            payload: { deviceName: 'Synthetic', clientPlatform: platform },
        });
        assert.equal(draft.ok, false);
        if (!draft.ok) assert.equal(draft.status, 400);
        const raw = JSON.stringify({
            intents: [{ ...valid, requestedBy: { ...valid.requestedBy, clientPlatform: platform } }],
            clients: [{ ...buildStoredClient('synthetic', 'synthetic-token'), clientPlatform: platform }],
        });
        assert.deepEqual(parseNetworkPairingState(raw, new Date('2026-04-04T09:01:00.000Z')), { intents: [], clients: [] });
    }
});

test('a full pending queue preserves live intents and permits revocation and expiry', () => {
    const intent = buildHomeBaseIntent();
    const clients = [buildStoredClient('client-remove', 'synthetic-token')];
    const existing = Array.from({ length: MAX_PENDING_PAIRING_INTENTS }, (_, index) => ({
        ...intent, intentId: `pending-${index}`,
    }));
    const fullState = { clients, intents: existing };
    const now = new Date(intent.requestedAt);
    const denied = addPendingPairingIntent(fullState, intent, now);
    assert.ok(!denied.ok);
    assert.equal(denied.status, 409);
    assert.equal(denied.value.code, 'PAIRING_STATE_CONFLICT');

    const removed = removePairedClient(fullState, clients[0].clientId);
    assert.ok(removed.ok);
    const stored = parseNetworkPairingState(serializeNetworkPairingState(removed.nextState), now);
    assert.deepEqual(stored, { clients: [], intents: existing });

    const confirmed = confirmPendingPairingIntent({ state: stored, intentId: existing[0].intentId, now });
    assert.ok(confirmed.ok);
    assert.ok(addPendingPairingIntent(confirmed.nextState, intent, now).ok);

    const expiry = new Date(intent.expiresAt);
    const admitted = addPendingPairingIntent(stored, {
        ...intent, requestedAt: expiry.toISOString(), expiresAt: new Date(expiry.getTime() + 60_000).toISOString(),
    }, expiry);
    assert.ok(admitted.ok);
    assert.deepEqual(admitted.nextState.intents.map((item) => item.intentId), [intent.intentId]);
});

test('each pending intent has a serialized UTF-8 byte limit', () => {
    const intent = buildHomeBaseIntent();
    const sizedIntent = { ...intent, requestedBy: { ...intent.requestedBy, appVersion: '' } };
    const padding = MAX_PENDING_PAIRING_INTENT_BYTES - Buffer.byteLength(JSON.stringify(sizedIntent));
    sizedIntent.requestedBy.appVersion = 'v'.repeat(padding);
    const state = admitIntent(sizedIntent);
    const now = new Date(intent.requestedAt);
    assert.deepEqual(parseNetworkPairingState(serializeNetworkPairingState(state), now), state);
    const oversized = { ...sizedIntent, requestedBy: { ...sizedIntent.requestedBy, appVersion: 'é' + 'v'.repeat(padding - 1) } };
    const rejected = addPendingPairingIntent(state, oversized, now);
    assert.ok(!rejected.ok);
    assert.equal(rejected.status, 400);
    assert.equal(rejected.value.code, 'PAIRING_REQUEST_INVALID');
});

test('legacy pending state is bounded on read and write while confirmed clients survive', () => {
    const intent = buildHomeBaseIntent();
    const valid = Array.from({ length: MAX_PENDING_PAIRING_INTENTS + 1 }, (_, index) => ({
        ...intent, intentId: `legacy-${index}`,
    }));
    const oversized = { ...intent, requestedBy: { ...intent.requestedBy, appVersion: 'v'.repeat(MAX_PENDING_PAIRING_INTENT_BYTES) } };
    const clients = [buildStoredClient('existing', 'synthetic-token')];
    const legacy = { intents: [oversized, ...valid], clients };
    const expected = { intents: valid.slice(0, MAX_PENDING_PAIRING_INTENTS), clients };
    assert.deepEqual(parseNetworkPairingState(JSON.stringify(legacy), new Date(intent.requestedAt)), expected);
    assert.deepEqual(JSON.parse(serializeNetworkPairingState(legacy)), expected);
});

function draftWithCapabilities(requestedCapabilities: string[]) {
    const snapshot = { [NETWORK_MODE_KEY]: 'network-home-base' };
    return createPairingIntentDraft({
        nodeSummary: buildNetworkNodeSummary({ nodeId: 'node-1', snapshot, hostName: 'synthetic-host' }),
        snapshot,
        payload: { deviceName: 'Synthetic iPad', clientPlatform: 'ipados', requestedCapabilities },
        now: new Date('2026-04-04T09:00:00.000Z'),
    });
}

test('a pairing intent asking for a capability outside the published catalog is rejected', () => {
    for (const unknown of ['network.replica.write-everything', 'network.discovery.read', 'admin', 'NETWORK.REPLICA.READONLY-PATIENTS']) {
        const result = draftWithCapabilities(['network.replica.readonly-patients', unknown]);
        assert.equal(result.ok, false, unknown);
        if (result.ok) continue;
        assert.equal(result.status, 400);
        assert.equal(result.value.code, 'PAIRING_REQUEST_INVALID');
    }
});

test('every capability published by the catalog can still be requested and is granted on confirmation', () => {
    const catalog = buildNetworkCapabilitiesResponse({ nodeId: 'node-1', snapshot: { [NETWORK_MODE_KEY]: 'network-home-base' }, platform: 'darwin' })
        .capabilities.map(capability => capability.key);
    const draft = draftWithCapabilities(catalog);
    assert.equal(draft.ok, true);
    if (!draft.ok) return;
    assert.deepEqual(draft.value.requestedCapabilities, catalog);
    const confirmed = confirmPendingPairingIntent({ state: admitIntent(draft.value), intentId: draft.value.intentId, now: new Date('2026-04-04T09:01:00.000Z') });
    assert.equal(confirmed.ok, true);
    if (!confirmed.ok) return;
    assert.deepEqual(confirmed.value.pairedClient.grantedCapabilities, catalog);
    assert.deepEqual(confirmed.nextState.clients[0]?.grantedCapabilities, catalog);
});

test('confirming a stored intent grants only catalog capabilities, in the response and in the stored client', () => {
    const intent = buildHomeBaseIntent();
    const stored = parseNetworkPairingState(JSON.stringify({
        intents: [{ ...intent, requestedCapabilities: ['network.replica.readonly-patients', 'network.replica.write-everything'] }],
        clients: [],
    }), new Date(intent.requestedAt));
    const confirmed = confirmPendingPairingIntent({ state: stored, intentId: intent.intentId, now: new Date('2026-04-04T09:01:00.000Z') });
    assert.equal(confirmed.ok, true);
    if (!confirmed.ok) return;
    assert.deepEqual(confirmed.value.pairedClient.grantedCapabilities, ['network.replica.readonly-patients']);
    assert.deepEqual(confirmed.nextState.clients[0]?.grantedCapabilities, ['network.replica.readonly-patients']);
});
