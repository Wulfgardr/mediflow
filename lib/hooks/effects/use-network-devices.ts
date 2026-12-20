'use client';

import { useEffect, useState } from 'react';

import { readDevicePairingList } from '@/components/settings/device-pairing-panel';
import type { NetworkOperatingMode } from '@/lib/api/v1/types';
import type { NetworkOverviewPayload } from '@/lib/network-operating-mode';
import type { DevicePairingList } from '@/lib/network-pairing-offer-contract';

async function readNetworkOverview(): Promise<NetworkOverviewPayload> {
    const response = await fetch('/api/system/network-overview', { cache: 'no-store' });
    if (!response.ok) throw new Error('network overview failed');
    const overview: NetworkOverviewPayload = await response.json();
    if (!['local-only', 'network-home-base'].includes(overview?.session?.operatingMode)) throw new Error('Unknown network mode');
    return overview;
}

const readInitialPairings = () => readDevicePairingList().catch(() => 'unavailable' as const);

export function useNetworkDevices() {
    const [pairings, setPairings] = useState<DevicePairingList | 'loading' | 'unavailable' | null>('loading');
    const [networkOverview, setNetworkOverview] = useState<NetworkOverviewPayload | null>(null);
    const [confirmedNetworkMode, setConfirmedNetworkMode] = useState<NetworkOperatingMode | null>(null);
    const [isNetworkSaving, setIsNetworkSaving] = useState(false);
    const [networkError, setNetworkError] = useState<string | null>(null);
    const currentNetworkMode = networkOverview?.session.operatingMode ?? confirmedNetworkMode;

    useEffect(() => {
        let cancelled = false;
        void readInitialPairings().then(list => {
            if (!cancelled) setPairings(list);
        });
        void readNetworkOverview()
            .then(overview => {
                if (!cancelled) setNetworkOverview(overview);
            })
            .catch(() => {
                if (!cancelled) setNetworkError('Stato del collegamento non letto. Controlla in Stato del sistema.');
            });
        return () => {
            cancelled = true;
        };
    }, []);

    function retryPairings() {
        setPairings('loading');
        void readInitialPairings().then(setPairings);
    }

    function retryNetworkRead() {
        setNetworkError(null);
        void readNetworkOverview().then(setNetworkOverview, () => setNetworkError(networkError));
    }

    const updateNetworkMode = async () => {
        if (!currentNetworkMode || isNetworkSaving) return;
        const nextMode = currentNetworkMode === 'network-home-base' ? 'local-only' : 'network-home-base';
        setIsNetworkSaving(true);
        setNetworkError(null);
        try {
            const response = await fetch('/api/settings/network.mode', {
                method: 'PUT',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ value: nextMode }),
            });
            if ([400, 401, 403, 409].includes(response.status)) {
                const refusal = await response.json().catch(() => null) as { code?: string } | null;
                setNetworkError(refusal?.code === 'NETWORK_MODE_LOCAL_ADMIN_REQUIRED'
                    ? 'Solo un amministratore su questo Mac può attivare il collegamento. Il collegamento non è cambiato.'
                    : 'Richiesta rifiutata. Il collegamento non è cambiato.');
                return;
            }
            if (!response.ok) throw new Error('network mode update not confirmed');
            setConfirmedNetworkMode(nextMode);
            try {
                setNetworkOverview(await readNetworkOverview());
            } catch {
                setNetworkOverview(null);
                setNetworkError('Collegamento aggiornato. I dettagli non sono ancora stati letti.');
            }
        } catch {
            setNetworkOverview(null);
            setConfirmedNetworkMode(null);
            setNetworkError('Esito del cambio non verificato. Rileggo lo stato del collegamento.');
            try {
                setNetworkOverview(await readNetworkOverview());
                setNetworkError('La risposta al cambio si è interrotta. Lo stato mostrato è stato riletto.');
            } catch {
                setNetworkError('Esito del cambio non verificato e stato del collegamento non letto. Controlla in Stato del sistema.');
            }
        } finally {
            setIsNetworkSaving(false);
        }
    };

    return {
        pairings, setPairings, retryPairings, networkOverview, currentNetworkMode,
        isNetworkSaving, networkError, retryNetworkRead, updateNetworkMode,
    };
}
