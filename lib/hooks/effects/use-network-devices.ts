'use client';

import { useEffect, useState } from 'react';

import { readDevicePairingList } from '@/components/settings/device-pairing-panel';
import type { NetworkOverviewPayload } from '@/lib/network-operating-mode';
import type { DevicePairingList } from '@/lib/network-pairing-offer-contract';

async function readNetworkOverview(): Promise<NetworkOverviewPayload> {
    const response = await fetch('/api/system/network-overview', { cache: 'no-store' });
    if (!response.ok) throw new Error('network overview failed');
    return response.json() as Promise<NetworkOverviewPayload>;
}

export function useNetworkDevices() {
    const [pairings, setPairings] = useState<DevicePairingList | null>(null);
    const [networkOverview, setNetworkOverview] = useState<NetworkOverviewPayload | null>(null);
    const [confirmedNetworkMode, setConfirmedNetworkMode] = useState<
        NetworkOverviewPayload['session']['operatingMode'] | null
    >(null);
    const [isNetworkLoading, setIsNetworkLoading] = useState(true);
    const [isNetworkSaving, setIsNetworkSaving] = useState(false);
    const [networkError, setNetworkError] = useState<string | null>(null);
    const [isNetworkUnverified, setIsNetworkUnverified] = useState(false);

    useEffect(() => {
        let cancelled = false;
        void readDevicePairingList().then(list => {
            if (!cancelled) setPairings(list);
        }).catch(() => {});
        void readNetworkOverview()
            .then((overview) => {
                if (!cancelled) {
                    setNetworkOverview(overview);
                    setConfirmedNetworkMode(overview.session.operatingMode);
                }
            })
            .catch(() => {
                if (!cancelled) setNetworkError('Stato del collegamento non letto. Controlla in Stato del sistema.');
            })
            .finally(() => {
                if (!cancelled) setIsNetworkLoading(false);
            });
        return () => {
            cancelled = true;
        };
    }, []);

    const updateNetworkMode = async () => {
        const activeMode = networkOverview?.session.operatingMode ?? confirmedNetworkMode;
        if (!activeMode || isNetworkSaving) return;
        const nextMode = activeMode === 'network-home-base'
            ? 'local-only'
            : 'network-home-base';
        setIsNetworkSaving(true);
        setIsNetworkUnverified(false);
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
                const refreshedOverview = await readNetworkOverview();
                setNetworkOverview(refreshedOverview);
                setConfirmedNetworkMode(refreshedOverview.session.operatingMode);
            } catch {
                setNetworkOverview(null);
                setNetworkError('Collegamento aggiornato. I dettagli non sono ancora stati letti.');
            }
        } catch {
            setNetworkOverview(null);
            setConfirmedNetworkMode(null);
            setIsNetworkUnverified(true);
            setIsNetworkLoading(true);
            setNetworkError('Esito del cambio non verificato. Rileggo lo stato del collegamento.');
            try {
                const refreshedOverview = await readNetworkOverview();
                setNetworkOverview(refreshedOverview);
                setConfirmedNetworkMode(refreshedOverview.session.operatingMode);
                setIsNetworkUnverified(false);
                setNetworkError('La risposta al cambio si è interrotta. Lo stato mostrato è stato riletto.');
            } catch {
                setNetworkError('Esito del cambio non verificato e stato del collegamento non letto. Controlla in Stato del sistema.');
            } finally {
                setIsNetworkLoading(false);
            }
        } finally {
            setIsNetworkSaving(false);
        }
    };

    return {
        pairings, setPairings, networkOverview, confirmedNetworkMode,
        isNetworkLoading, isNetworkSaving, networkError, isNetworkUnverified, updateNetworkMode,
    };
}
