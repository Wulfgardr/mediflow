'use client';

import { tooltipProps } from '@/lib/ui/tooltip';
import { ArrowUpRight } from 'lucide-react';

import { Disclosure } from '@/components/disclosure';
import { DevicePairingPanel } from '@/components/settings/device-pairing-panel';
import { SettingsSectionLink } from '@/components/settings/settings-section-link';
import { SETTINGS_SECONDARY_BUTTON_CLASS } from '@/components/settings/settings-ui';
import { ViewState } from '@/components/ui/view-state';
import { useNetworkDevices } from '@/lib/hooks/effects/use-network-devices';
import { EXPLICIT_EXPORTS_NOTE, READ_FAILED, READ_PENDING } from '@/lib/settings-copy';
import { DEVICES_ANCHOR } from '@/lib/settings-navigation';
import styles from './devices-section.module.css';

export function SettingsDevicesSection() {
    const {
        pairings, setPairings, retryPairings, networkOverview, currentNetworkMode,
        isNetworkSaving, networkError, retryNetworkRead, updateNetworkMode,
    } = useNetworkDevices();

    const isHomeBase = currentNetworkMode === 'network-home-base';
    const connectionDetail = !currentNetworkMode
        ? 'Lo stato del collegamento non è stato letto.'
        : isHomeBase
            ? networkOverview
                ? 'Solo iPhone e iPad abbinati, con una sessione aperta, leggono l’archivio di questo Mac.'
                : 'Abbinamenti e sessioni non sono ancora stati letti.'
            : 'Nessun iPhone o iPad può leggere l’archivio di questo Mac.';

    return (
        <section id={DEVICES_ANCHOR} className={styles.section} aria-labelledby="settings-devices-title"
            data-testid="settings-devices-section" data-settings-section="devices">
            <h2 id="settings-devices-title" className={styles.heading}>iPhone e iPad</h2>
            <div className={styles.row}>
                <div className={styles.stack}>
                    <div data-testid="settings-network-mode-value" aria-live="polite">
                        {currentNetworkMode ? <p className={styles.status}><strong>{isHomeBase ? 'Collegamento attivo' : 'Collegamento spento'}</strong>: {isHomeBase ? 'iPhone e iPad abbinati possono collegarsi a questo Mac.' : 'resta tutto su questo Mac.'}</p>
                            : networkError ? <ViewState state="unavailable" title={READ_FAILED} detail={networkError}
                                {...(!isNetworkSaving && { action: { label: 'Riprova', onClick: retryNetworkRead } })} />
                            : <ViewState state="loading" title={READ_PENDING} />}
                    </div>
                    <Disclosure title="Dettagli della connessione">
                        <p>{connectionDetail}</p>
                        <p>{EXPLICIT_EXPORTS_NOTE}</p>
                    </Disclosure>
                    {currentNetworkMode && networkError ? <p className={styles.notice} role="status">{networkError}</p> : null}
                </div>
                <div className={styles.actions}>
                    <button {...tooltipProps("Modifica l’accesso alla rete")} type="button" className={SETTINGS_SECONDARY_BUTTON_CLASS}
                        data-testid="settings-network-mode-action" disabled={isNetworkSaving || !currentNetworkMode}
                        onClick={() => void updateNetworkMode()}>
                        {isNetworkSaving ? 'Aggiornamento' : !currentNetworkMode
                            ? networkError ? READ_FAILED : READ_PENDING
                            : isHomeBase ? 'Spegni il collegamento' : 'Attiva il collegamento'}
                    </button>
                    <SettingsSectionLink href="/settings/diagnostica" className="mf-button-text">
                        Stato del sistema<ArrowUpRight size={16} aria-hidden="true" />
                    </SettingsSectionLink>
                </div>
            </div>
            {pairings ? <div className={styles.devices}>
                {pairings === 'unavailable'
                    ? <ViewState state="unavailable" title="Elenco dei dispositivi non disponibile."
                        action={{ label: 'Riprova', onClick: retryPairings }} />
                    : pairings === 'loading' ? <ViewState state="loading" title="Lettura dei dispositivi…" />
                    : <DevicePairingPanel networkEnabled={isHomeBase} clients={pairings.clients} onPairingsChange={setPairings} />}
            </div> : null}
        </section>
    );
}
