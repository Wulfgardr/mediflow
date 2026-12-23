'use client';

import { useEffect, useState } from 'react';
import type { FabricObservabilitySnapshot } from '@/lib/ai-providers/fabric/routing-observability';
import type { FabricStatusSnapshot } from '@/lib/ai-providers/fabric/status';
import type { NetworkOperatingMode } from '@/lib/api/v1/types';
import { parseFabricSnapshotPair } from '@/lib/fabric-settings-view';
import type { createPreferencesClient } from '@/lib/function-models/browser';
import { onPermissionChange } from '@/lib/function-models/ordinary-permission';
import { readChatGptPermission, type ChatGptPermission, parseNetworkOperatingMode, readSendingAuthorizations, type MandateSummary, type Reading } from '@/lib/intelligence-overview';

export type FabricReading =
    | Readonly<{ kind: 'read'; value: Readonly<{ status: FabricStatusSnapshot; observability: FabricObservabilitySnapshot }> }>
    | Readonly<{ kind: 'unread'; unauthorized: boolean }>;

type Readings = Readonly<{
    fabric: FabricReading;
    mandates: Reading<readonly MandateSummary[]>;
    network: Reading<NetworkOperatingMode>;
    chatgpt: Reading<ChatGptPermission>;
}>;

const pending: Readings = {
    fabric: { kind: 'unread', unauthorized: false }, mandates: { kind: 'unread' }, network: { kind: 'unread' }, chatgpt: { kind: 'unread' },
};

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

export function useIntelligenceReadings(revision: number) {
    const [refresh, setRefresh] = useState(0);
    const key = `${revision}:${refresh}`;
    const [result, setResult] = useState<{ key: string; data: Partial<Readings>; readAt: number } | null>(null);
    useEffect(() => {
        const controller = new AbortController();
        const { signal } = controller;
        const read = (url: string) => readJson(url, signal);
        let data: Partial<Readings> = {};
        let expiry: number | undefined;
        const complete = (part: Partial<Readings>) => {
            if (signal.aborted) return;
            data = { ...data, ...part };
            setResult({ key, data, readAt: Date.now() });
        };
        const reread = () => { if (!document.hidden) setRefresh(value => value + 1); };
        document.addEventListener('visibilitychange', reread);
        window.addEventListener('focus', reread);
        const ignorePermission = onPermissionChange(reread);
        void readFabric(signal).then(fabric => complete({ fabric }));
        void settle(async () => parseNetworkOperatingMode(await read('/api/system/network-overview'))).then(network => complete({ network }));
        void settle(async () => readChatGptPermission(await read('/api/settings/ai/chatgpt/ordinary/settings'))).then(chatgpt => complete({ chatgpt }));
        void settle(() => readSendingAuthorizations(read)).then(mandates => {
            complete({ mandates });
            if (signal.aborted || mandates.kind === 'unread') return;
            const expirations = mandates.value.map(row => row.expiresAt).filter(time => time > Date.now());
            if (expirations.length) expiry = window.setTimeout(reread, Math.min(...expirations) - Date.now() + 1);
        });
        return () => { controller.abort(); window.clearTimeout(expiry); document.removeEventListener('visibilitychange', reread);
            window.removeEventListener('focus', reread); ignorePermission(); };
    }, [key]);
    const current = result?.key === key ? result : null;
    return { ...pending, ...current?.data, readAt: current?.readAt ?? 0,
        loading: Object.keys(current?.data ?? {}).length !== Object.keys(pending).length, fabricPending: !current?.data.fabric,
        chatgptPending: !current?.data.chatgpt };
}

export function usePreferencesRead(client: ReturnType<typeof createPreferencesClient>) {
    useEffect(() => {
        void client.read();
        window.addEventListener('pagehide', client.reset);
        return () => {
            window.removeEventListener('pagehide', client.reset);
            client.reset();
        };
    }, [client]);
}
