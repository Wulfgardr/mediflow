'use client';

import { ArrowUpRight, Mic, Monitor, Palette, Smartphone } from 'lucide-react';
import { useRouter } from 'next/navigation';
import { useEffect, useState } from 'react';

import { SettingsSectionLink } from '@/components/settings/settings-section-link';
import { DevicePairingPanel, readDevicePairingList } from '@/components/settings/device-pairing-panel';
import type { DevicePairingList } from '@/lib/network-pairing-offer-contract';
import { Disclosure } from '@/components/disclosure';
import { LocalVoiceModelInstallView } from '@/components/local-voice-model-install';
import { localVoiceModelView } from '@/lib/local-voice/model-install-view';
import { useLocalVoiceModelInstall } from '@/lib/hooks/effects/use-local-voice-model-install';
import { ViewState } from '@/components/ui/view-state';
import { SettingsThemeControl } from '@/components/settings/settings-theme-control';
import surface from '@/components/record-surface.module.css';
import type { NetworkOverviewPayload } from '@/lib/network-operating-mode';
import { EXPLICIT_EXPORTS_NOTE, READ_FAILED, READ_PENDING } from '@/lib/settings-copy';
import { SETTINGS_ADVANCED_ID, SETTINGS_SECTIONS } from '@/lib/settings-navigation';
import { SettingsIndexList } from '@/components/settings/settings-index-list';

import styles from '@/components/settings/settings-lume.module.css';
import overviewStyles from './overview.module.css';

const LEGACY_ANCHOR_REDIRECTS: Record<string, string> = {
    '#account': '/settings/profilo',
    '#ai': '/settings/ai/modelli',
    '#backups': '/settings/backup',
    '#data': '/settings/repertori',
    '#operations': '/settings/diagnostica',
    '#appearance': '/settings/aspetto',
};

async function readNetworkOverview(): Promise<NetworkOverviewPayload> {
    const response = await fetch('/api/system/network-overview', { cache: 'no-store' });
    if (!response.ok) throw new Error('network overview failed');
    return response.json() as Promise<NetworkOverviewPayload>;
}

/* LUME-110/68 */
export default function SettingsPage() {
    const router = useRouter();
    const voiceModel = useLocalVoiceModelInstall();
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
        const target = LEGACY_ANCHOR_REDIRECTS[window.location.hash];
        if (target) router.replace(target);
    }, [router]);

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

    const currentNetworkMode = networkOverview?.session.operatingMode ?? confirmedNetworkMode;
    const isHomeBase = currentNetworkMode === 'network-home-base';
    const connectionDetail = !currentNetworkMode
        ? 'Lo stato del collegamento non è stato letto.'
        : isHomeBase
            ? networkOverview
                ? 'Solo iPhone e iPad abbinati, con una sessione aperta, leggono l’archivio di questo Mac.'
                : 'Abbinamenti e sessioni non sono ancora stati letti.'
            : 'Nessun iPhone o iPad può leggere l’archivio di questo Mac.';

    return (
        <div className={overviewStyles.overview} data-testid="settings-overview-section">
            <div className={surface.tray} data-record-tray="settings-workstation">
                <section className={surface.island} aria-labelledby="settings-workstation-title"
                    data-testid="settings-focus-section" data-settings-section="system-status">
                    <div className={surface.islandHeader}>
                        <span className={surface.islandIcon}><Monitor size={16} aria-hidden="true" /></span>
                        <h2 id="settings-workstation-title">iPhone e iPad</h2>
                    </div>
                    <div className={overviewStyles.row}>
                        <div>
                            <div data-testid="settings-network-mode-value" aria-live="polite">
                                {currentNetworkMode ? <p className={overviewStyles.status}><strong>{isHomeBase ? 'Collegamento attivo' : 'Collegamento spento'}</strong>: {isHomeBase ? 'iPhone e iPad abbinati possono collegarsi a questo Mac.' : 'resta tutto su questo Mac.'}</p>
                                    : <ViewState state={isNetworkUnverified || networkError ? 'unavailable' : 'loading'}
                                        title={isNetworkUnverified || networkError ? READ_FAILED : READ_PENDING}
                                        detail={networkError ?? undefined} />}
                            </div>
                            <Disclosure title="Dettagli della connessione">
                                <p>{connectionDetail}</p>
                                <p>{EXPLICIT_EXPORTS_NOTE}</p>
                            </Disclosure>
                            {currentNetworkMode && networkError ? <p className={overviewStyles.notice} role="status">{networkError}</p> : null}
                        </div>
                        <div className={overviewStyles.actions}>
                            <button type="button" className={styles.primaryAction} data-settings-primary="true"
                                data-testid="settings-network-mode-action" disabled={isNetworkLoading || isNetworkSaving || !currentNetworkMode}
                                onClick={() => void updateNetworkMode()}>
                                {isNetworkSaving ? 'Aggiornamento' : !currentNetworkMode
                                    ? isNetworkLoading ? READ_PENDING : READ_FAILED
                                    : isHomeBase ? 'Spegni il collegamento' : 'Attiva il collegamento'}
                            </button>
                            <SettingsSectionLink href="/settings/diagnostica" className={styles.secondaryAction}>
                                Stato del sistema<ArrowUpRight size={16} aria-hidden="true" />
                            </SettingsSectionLink>
                        </div>
                    </div>
                </section>
                {pairings && (
                    <section className={surface.island} aria-labelledby="settings-devices-title">
                        <div className={surface.islandHeader}>
                            <span className={surface.islandIcon}><Smartphone size={16} aria-hidden="true" /></span>
                            <h2 id="settings-devices-title">Dispositivi abbinati</h2>
                        </div>
                        <DevicePairingPanel networkEnabled={isHomeBase} clients={pairings.clients}
                            onClientsChange={clients => setPairings({ clients })} />
                    </section>
                )}
                {localVoiceModelView(voiceModel.state) && (
                    <section className={surface.island} aria-labelledby="settings-voice-title" data-settings-section="local-voice">
                        <div className={surface.islandHeader}>
                            <span className={surface.islandIcon}><Mic size={16} aria-hidden="true" /></span>
                            <h2 id="settings-voice-title">Dettatura</h2>
                        </div>
                        <LocalVoiceModelInstallView {...voiceModel} />
                    </section>
                )}
                <section className={`${surface.island} ${overviewStyles.appearance}`} aria-labelledby="settings-appearance-title"
                    data-testid="settings-preview-section" data-settings-section="appearance-preview">
                    <div className={surface.islandHeader}>
                        <span className={surface.islandIcon}><Palette size={16} aria-hidden="true" /></span>
                        <h2 id="settings-appearance-title">Aspetto</h2>
                    </div>
                    <SettingsThemeControl />
                </section>
            </div>
            <nav className={`${surface.tray} ${overviewStyles.index}`} data-record-tray="settings-sections" aria-label="Sezioni">
                <section className={surface.island} aria-label="Impostazioni quotidiane">
                    <SettingsIndexList items={SETTINGS_SECTIONS.filter(section => section.id !== SETTINGS_ADVANCED_ID)} />
                </section>
                <section className={surface.island} aria-label="Avanzate">
                    <SettingsIndexList items={SETTINGS_SECTIONS.filter(section => section.id === SETTINGS_ADVANCED_ID)} />
                </section>
            </nav>
        </div>
    );
}
