import { readTerritorialPacks } from './territorial-pack-store';
import os from 'node:os';
import { randomUUID } from 'node:crypto';
import { and, eq, inArray } from 'drizzle-orm';
import { dbServer, openDbServer, runDbServerImmediateTransaction } from '@/lib/db-server';
import { assertArchiveGeneration } from './archive-generation';
import { currentArchiveGeneration } from './security/archive-session-generation';
import { settings } from '@/lib/schema';
import type {
    NetworkCapabilitiesResponse,
    NetworkAiRuntimeSummary,
    NetworkIdentitySummary,
    NetworkNodeSummary,
    NetworkOperatingMode,
    NetworkPairingConfirmationResponse,
    NetworkPairingIntentResponse,
    NetworkSessionSummary,
} from '@/lib/api/v1/types';
import {
    buildNetworkCapabilitiesResponse,
    buildNetworkNodeSummary,
    buildNetworkSessionSummary,
    createPairingIntentDraft,
    NETWORK_MODE_KEY,
    NETWORK_NODE_ID_KEY,
    NETWORK_SETTINGS_KEYS,
    normalizeNetworkOperatingMode,
    type PairingIntentDraftResult,
} from '@/lib/network-contract';
import {
    addPendingPairingIntent,
    confirmPendingPairingIntent,
    NETWORK_PAIRING_INTENTS_KEY,
    NETWORK_PAIRING_STATE_KEY,
    parseNetworkPairingState,
    parsePendingPairingIntents,
    removePairedClient,
    serializeNetworkPairingState,
    serializePendingPairingIntents,
    type NetworkPairingState,
    type RemovePairedClientResult,
} from '@/lib/network-pairing-model';
import { getNetworkAiRuntimeSummary as resolveNetworkAiRuntimeSummary } from '@/lib/network-ai-runtime';
import { getNetworkIdentitySummary as resolveNetworkIdentitySummary } from '@/lib/network-identity';
import type { ServerSession } from '@/lib/security/server-session';
import { writeAuditEventInTransaction } from './security/audit';
import { authenticatePairedClientRequest } from '@/lib/network-paired-client-auth';

type NetworkSettingsSnapshot = Partial<Record<(typeof NETWORK_SETTINGS_KEYS)[number], string>>;

async function saveSetting(key: string, value: string): Promise<void> {
    await dbServer
        .insert(settings)
        .values({ key, value })
        .onConflictDoUpdate({ target: settings.key, set: { value } });
}

async function loadSettingValue(key: string): Promise<string | null> {
    const row = await dbServer
        .select({ value: settings.value })
        .from(settings)
        .where(eq(settings.key, key))
        .get();

    return row?.value ?? null;
}

export async function loadNetworkSettingsSnapshot(): Promise<NetworkSettingsSnapshot> {
    const rows = await dbServer
        .select({ key: settings.key, value: settings.value })
        .from(settings)
        .where(inArray(settings.key, [...NETWORK_SETTINGS_KEYS]));

    return rows.reduce<NetworkSettingsSnapshot>((accumulator, row) => {
        accumulator[row.key as keyof NetworkSettingsSnapshot] = row.value;
        return accumulator;
    }, {});
}

export async function ensureNetworkNodeId(snapshot?: NetworkSettingsSnapshot): Promise<string> {
    const fromSnapshot = snapshot?.[NETWORK_NODE_ID_KEY];
    if (fromSnapshot) return fromSnapshot;

    const existing = await dbServer
        .select({ value: settings.value })
        .from(settings)
        .where(eq(settings.key, NETWORK_NODE_ID_KEY))
        .get();
    if (existing?.value) return existing.value;

    const generated = randomUUID();
    await saveSetting(NETWORK_NODE_ID_KEY, generated);
    return generated;
}

export async function getNetworkNodeSummary(): Promise<NetworkNodeSummary> {
    const snapshot = await loadNetworkSettingsSnapshot();
    const nodeId = await ensureNetworkNodeId(snapshot);
    return buildNetworkNodeSummary({
        nodeId,
        snapshot,
        hostName: os.hostname(),
    });
}

export async function getNetworkSessionSummary(): Promise<NetworkSessionSummary> {
    const snapshot = await loadNetworkSettingsSnapshot();
    const nodeId = await ensureNetworkNodeId(snapshot);
    const pairingState = await loadNetworkPairingState();
    return buildNetworkSessionSummary({
        nodeId,
        snapshot,
        hasPairedClients: pairingState.clients.length > 0,
    });
}

export async function getNetworkCapabilities(): Promise<NetworkCapabilitiesResponse> {
    const snapshot = await loadNetworkSettingsSnapshot();
    const nodeId = await ensureNetworkNodeId(snapshot);
    const operatingMode = normalizeNetworkOperatingMode(snapshot[NETWORK_MODE_KEY]);
    const aiRuntime = await resolveNetworkAiRuntimeSummary(operatingMode);
    return buildNetworkCapabilitiesResponse({
        nodeId,
        snapshot,
        platform: process.platform,
        aiCentralRuntimeStatus: aiRuntime.centralRuntime.capabilityStatus,
        territorialPacks: readTerritorialPacks(openDbServer()),
    });
}

export async function getNetworkAiRuntimeSummary(): Promise<NetworkAiRuntimeSummary> {
    return resolveNetworkAiRuntimeSummary();
}

export async function getNetworkIdentitySummary(
    session: ServerSession | null,
    activeAmbulatoryId: string | null
): Promise<NetworkIdentitySummary> {
    return resolveNetworkIdentitySummary(session, activeAmbulatoryId);
}

export async function loadNetworkPairingState(generation = currentArchiveGeneration()): Promise<NetworkPairingState> {
    const rawValue = await loadSettingValue(NETWORK_PAIRING_STATE_KEY);
    return pairingStateForGeneration(rawValue, generation);
}

const pairingContactsKey = Symbol.for('mediflow.network-pairing-contacts.v1');
const pairingRuntime = globalThis as typeof globalThis & {
    [pairingContactsKey]?: { generation: string; times: Map<string, number> };
};

function pairingContactTimes(generation: string, clients: NetworkPairingState['clients']) {
    if (pairingRuntime[pairingContactsKey]?.generation !== generation) {
        pairingRuntime[pairingContactsKey] = { generation, times: new Map() };
    }
    const { times } = pairingRuntime[pairingContactsKey];
    const pairedIds = new Set(clients.map(({ clientId }) => clientId));
    for (const clientId of times.keys()) {
        if (!pairedIds.has(clientId)) times.delete(clientId);
    }
    return times;
}

export async function getNetworkPairingActivity() {
    const generation = currentArchiveGeneration();
    const { clients } = await loadNetworkPairingState(generation);
    if (currentArchiveGeneration() !== generation) return { pairedClientCount: 0, lastContactAt: null };
    const times = pairingContactTimes(generation, clients);
    const lastContactAt = times.size === 0 ? null : new Date(Math.max(...times.values())).toISOString();
    return { pairedClientCount: clients.length, lastContactAt };
}

function pairingStateForGeneration(rawValue: string | null, generation: string): NetworkPairingState {
    try {
        const stored = rawValue === null ? null : JSON.parse(rawValue);
        if (stored?.archiveGeneration === generation && currentArchiveGeneration() === generation) {
            return parseNetworkPairingState(rawValue);
        }
    } catch { /* Unbound or obsolete grants never acquire current authority. */ }
    return parseNetworkPairingState(null);
}

const PAIRING_STATE_CAS_ATTEMPTS = 5;

export type PairingStateMutationOutcome<T> =
    | { readonly write: true; readonly nextState: NetworkPairingState; readonly result: T; readonly commit?: (generation: string) => void }
    | { readonly write: false; readonly result: T };

export async function mutateNetworkPairingState<T>(
    mutator: (state: NetworkPairingState) => PairingStateMutationOutcome<T>,
    generation = currentArchiveGeneration(),
): Promise<{ readonly conflict: false; readonly result: T } | { readonly conflict: true }> {
    for (let attempt = 0; attempt < PAIRING_STATE_CAS_ATTEMPTS; attempt += 1) {
        const rawValue = await loadSettingValue(NETWORK_PAIRING_STATE_KEY);
        if (currentArchiveGeneration() !== generation) return { conflict: true };
        const state = pairingStateForGeneration(rawValue, generation);
        const outcome = mutator(state);
        if (!outcome.write) {
            return { conflict: false, result: outcome.result };
        }

        const serialized = JSON.stringify({ ...JSON.parse(serializeNetworkPairingState(outcome.nextState)),
            archiveGeneration: generation });
        const changed = runDbServerImmediateTransaction(() => {
            assertArchiveGeneration(dbServer, generation);
            if (rawValue === null) {
                const insertResult = dbServer
                    .insert(settings)
                    .values({ key: NETWORK_PAIRING_STATE_KEY, value: serialized })
                    .onConflictDoNothing()
                    .run();
                if (insertResult.changes === 1) {
                    outcome.commit?.(generation);
                    return true;
                }
            } else {
                const updateResult = dbServer
                    .update(settings)
                    .set({ value: serialized })
                    .where(and(
                        eq(settings.key, NETWORK_PAIRING_STATE_KEY),
                        eq(settings.value, rawValue),
                    ))
                    .run();
                if (updateResult.changes === 1) {
                    outcome.commit?.(generation);
                    return true;
                }
            }
            return false;
        });
        if (changed) return { conflict: false, result: outcome.result };
    }
    return { conflict: true };
}

function loadSettingValueSync(key: string): string | null {
    const row = dbServer
        .select({ value: settings.value })
        .from(settings)
        .where(eq(settings.key, key))
        .get();

    return row?.value ?? null;
}

function pendingIntentsForGeneration(rawValue: string | null, generation: string): NetworkPairingIntentResponse[] {
    try {
        const stored = rawValue === null ? null : JSON.parse(rawValue);
        if (stored?.archiveGeneration === generation && currentArchiveGeneration() === generation) {
            return parsePendingPairingIntents(rawValue);
        }
    } catch {
        return [];
    }
    return [];
}

function savePendingIntentsSync(intents: NetworkPairingIntentResponse[], generation: string): void {
    const serialized = JSON.stringify({
        ...JSON.parse(serializePendingPairingIntents(intents)),
        archiveGeneration: generation,
    });
    dbServer
        .insert(settings)
        .values({ key: NETWORK_PAIRING_INTENTS_KEY, value: serialized })
        .onConflictDoUpdate({ target: settings.key, set: { value: serialized } })
        .run();
}

function mergePendingIntents(
    dedicated: NetworkPairingIntentResponse[],
    legacy: NetworkPairingIntentResponse[],
): NetworkPairingIntentResponse[] {
    const seen = new Set(dedicated.map((item) => item.intentId));
    return [...dedicated, ...legacy.filter((item) => !seen.has(item.intentId))];
}

export async function postNetworkPairingIntent(payload: unknown): Promise<PairingIntentDraftResult> {
    const snapshot = await loadNetworkSettingsSnapshot();
    const nodeId = await ensureNetworkNodeId(snapshot);
    const nodeSummary = buildNetworkNodeSummary({
        nodeId,
        snapshot,
        hostName: os.hostname(),
    });

    const result = createPairingIntentDraft({
        nodeSummary,
        snapshot,
        payload,
    });
    if (!result.ok) return result;

    const generation = currentArchiveGeneration();
    return runDbServerImmediateTransaction<PairingIntentDraftResult>(() => {
        assertArchiveGeneration(dbServer, generation);
        const existing = pendingIntentsForGeneration(loadSettingValueSync(NETWORK_PAIRING_INTENTS_KEY), generation);
        const admission = addPendingPairingIntent({ intents: existing, clients: [] }, result.value);
        if (!admission.ok) return admission;
        savePendingIntentsSync(admission.nextState.intents, generation);
        return result;
    });
}

export async function listNetworkPairingIntents(): Promise<NetworkPairingIntentResponse[]> {
    const generation = currentArchiveGeneration();
    const dedicated = pendingIntentsForGeneration(await loadSettingValue(NETWORK_PAIRING_INTENTS_KEY), generation);
    const legacy = (await loadNetworkPairingState()).intents;
    return mergePendingIntents(dedicated, legacy);
}

export async function confirmNetworkPairingIntent(intentId: string): Promise<{
    status: 201 | 404 | 409;
    value: NetworkPairingConfirmationResponse | { error: string; code?: string; message?: string };
}> {
    const snapshot = await loadNetworkSettingsSnapshot();
    if (normalizeNetworkOperatingMode(snapshot[NETWORK_MODE_KEY]) !== 'network-home-base') {
        return {
            status: 409,
            value: {
                error: 'Conflict',
                code: 'NETWORK_MODE_DISABLED',
                message: 'Home-base network mode is not enabled on this node.',
            },
        };
    }

    const generation = currentArchiveGeneration();
    const persisted = await mutateNetworkPairingState<ReturnType<typeof confirmPendingPairingIntent>>((state) => {
        const dedicated = pendingIntentsForGeneration(loadSettingValueSync(NETWORK_PAIRING_INTENTS_KEY), generation);
        const combinedIntents = mergePendingIntents(dedicated, state.intents);
        const result = confirmPendingPairingIntent({
            state: { intents: combinedIntents, clients: state.clients },
            intentId,
        });
        if (!result.ok) return { write: false, result };
        const nextLegacyIntents = state.intents.filter((item) => item.intentId !== intentId);
        return {
            write: true,
            nextState: { intents: nextLegacyIntents, clients: result.nextState.clients },
            result,
            commit(archiveGeneration) {
                const currentDedicated = pendingIntentsForGeneration(loadSettingValueSync(NETWORK_PAIRING_INTENTS_KEY), archiveGeneration);
                const nextDedicated = currentDedicated.filter((item) => item.intentId !== intentId);
                if (nextDedicated.length !== currentDedicated.length) {
                    savePendingIntentsSync(nextDedicated, archiveGeneration);
                }
            },
        };
    }, generation);
    if (persisted.conflict) {
        return {
            status: 409,
            value: {
                error: 'Conflict',
                code: 'PAIRING_STATE_CONFLICT',
                message: 'Pairing state changed, retry.',
            },
        };
    }

    return {
        status: persisted.result.status,
        value: persisted.result.value,
    };
}

export async function getNetworkOperatingMode(): Promise<NetworkOperatingMode> {
    return normalizeNetworkOperatingMode(await loadSettingValue(NETWORK_MODE_KEY));
}

export async function authenticateNetworkPairedClient(request: Request) {
    const generation = currentArchiveGeneration();
    const { clients } = await loadNetworkPairingState(generation);
    const client = authenticatePairedClientRequest(request, clients);
    if (!client || currentArchiveGeneration() !== generation) return null;
    const times = pairingContactTimes(generation, clients);
    times.set(client.clientId, Math.max(times.get(client.clientId) ?? 0, Date.now()));
    return client;
}

export function revokeNetworkPairedClient(clientId: string, actor: {
    actorRef: string;
    sourceSurface: 'web' | 'api';
    expectedGeneration?: string;
}) {
    return mutateNetworkPairingState<RemovePairedClientResult>(state => {
        const result = removePairedClient(state, clientId);
        if (!result.ok) return { write: false, result };
        return {
            write: true,
            nextState: result.nextState,
            result,
            commit(archiveGeneration) {
                writeAuditEventInTransaction(dbServer, {
                    eventType: 'network.pairing.client.revoked',
                    outcome: 'success',
                    actorType: actor.sourceSurface === 'web' ? 'user' : 'system',
                    actorRef: actor.actorRef,
                    subjectType: 'network_pairing',
                    subjectRef: clientId,
                    sourceSurface: actor.sourceSurface,
                    archiveGeneration,
                });
            },
        };
    }, actor.expectedGeneration);
}
