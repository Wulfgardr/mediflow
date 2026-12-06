'use client';

import { useEffect, useState } from 'react';
import type { FabricObservabilitySnapshot } from '@/lib/ai-providers/fabric/routing-observability';
import type { FabricStatusSnapshot } from '@/lib/ai-providers/fabric/status';
import type { NetworkOperatingMode } from '@/lib/api/v1/types';
import { parseAccountBrowserStatus } from '@/lib/chatgpt-account/account-browser';
import type { AccountState } from '@/lib/chatgpt-account/account-contract';
import { parseFabricSnapshotPair } from '@/lib/fabric-settings-view';
import type { createPreferencesClient } from '@/lib/function-models/browser';
import { parseNetworkOperatingMode, parseProviderEgressSummary, readSendingAuthorizations, type MandateSummary, type ProviderEgressSummary, type Reading } from '@/lib/intelligence-overview';

export type FabricReading =
    | Readonly<{ kind: 'read'; value: Readonly<{ status: FabricStatusSnapshot; observability: FabricObservabilitySnapshot }> }>
    | Readonly<{ kind: 'unread'; unauthorized: boolean }>;

export type IntelligenceReadingsState =
    | Readonly<{ kind: 'loading' }>
    | Readonly<{
        kind: 'ready';
        readAt: number;
        fabric: FabricReading;
        mandates: Reading<readonly MandateSummary[]>;
        network: Reading<NetworkOperatingMode>;
        chatgpt: Reading<AccountState>;
        providers: Reading<ProviderEgressSummary>;
    }>;

class ReadingRefused extends Error {
    constructor(readonly status: number) { super(`reading_refused_${status}`); }
}

async function readJson(url: string, signal: AbortSignal): Promise<unknown> {
    const response = await fetch(url, { cache: 'no-store', credentials: 'same-origin', signal: AbortSignal.any([signal, AbortSignal.timeout(8000)]) });
    if (!response.ok) throw new ReadingRefused(response.status);
    return response.json();
}

async function settle<T>(work: () => Promise<T>): Promise<Reading<T>> {
    try { return { kind: 'read', value: await work() }; } catch { return { kind: 'unread' }; }
}

async function readFabric(signal: AbortSignal): Promise<FabricReading> {
    try {
        const [status, observability] = await Promise.all([
            readJson('/api/ai/fabric/status', signal),
            readJson('/api/ai/fabric/observability', signal),
        ]);
        return { kind: 'read', value: parseFabricSnapshotPair(status, observability) };
    } catch (error) {
        return { kind: 'unread', unauthorized: error instanceof ReadingRefused && error.status === 401 };
    }
}

export function useIntelligenceReadings(active: boolean, revision: number): IntelligenceReadingsState {
    const key = `${active}:${revision}`;
    const [completed, setCompleted] = useState<Readonly<{ key: string; state: IntelligenceReadingsState }> | null>(null);
    useEffect(() => {
        const controller = new AbortController();
        void (async () => {
            const [fabric, mandates, network, chatgpt, providers] = await Promise.all([
                readFabric(controller.signal),
                settle(() => readSendingAuthorizations(url => readJson(url, controller.signal))),
                settle(async () => parseNetworkOperatingMode(await readJson('/api/system/network-overview', controller.signal))),
                settle(async () => parseAccountBrowserStatus(await readJson('/api/settings/ai/chatgpt/status', controller.signal)).state),
                settle(async () => parseProviderEgressSummary(await readJson('/api/settings/ai/provider-egress', controller.signal))),
            ]);
            if (!controller.signal.aborted) setCompleted({ key, state: { kind: 'ready', readAt: Date.now(), fabric, mandates, network, chatgpt, providers } });
        })();
        return () => controller.abort();
    }, [key]);
    return completed?.key === key ? completed.state : { kind: 'loading' };
}

export function usePreferencesRead(client: ReturnType<typeof createPreferencesClient>, active: boolean, revision: number) {
    useEffect(() => {
        client.reset();
        if (active) void client.read();
        return client.reset;
    }, [client, active, revision]);
    useEffect(() => {
        const hide = () => client.reset();
        window.addEventListener('pagehide', hide);
        return () => window.removeEventListener('pagehide', hide);
    }, [client]);
}
