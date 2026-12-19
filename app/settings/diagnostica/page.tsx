'use client';

// WUL-297 Diagnostica: moved from the monolithic settings page.

import { tooltipProps } from '@/lib/ui/tooltip';
import { db } from '@/lib/db';
import { useLiveQueryState } from '@/lib/live-query';
import DiagnosticHub from '@/components/diagnostic-hub';
import Link from 'next/link';
import ServiceArchitecturePanel from '@/components/service-architecture-panel';
import UpdateAwarenessPanel from '@/components/settings/update-awareness-panel';
import { Disclosure } from '@/components/disclosure';
import styles from '@/components/settings/evidence-pages.module.css';
import { SETTINGS_SECONDARY_BUTTON_CLASS } from '@/components/settings/settings-ui';

export default function SettingsDiagnosticsPage() {
    const { data: count, loading, error, refresh } = useLiveQueryState(() => db.countIcd11WithoutReferences(), [], undefined, ['patients']);
    return (
        <section className={styles.page} data-testid="settings-diagnostics-section">
            <header className={styles.intro}>
                <h2>Diagnostica</h2>
                <p>Stato dei servizi, architettura della postazione e aggiornamenti software.</p>
            </header>
            <div className={styles.services}><ServiceArchitecturePanel /></div>
            <section className={styles.section} aria-labelledby="icd11-reference-title">
                <h3 id="icd11-reference-title">Diagnosi ICD-11 senza riferimenti al catalogo</h3>
                {error && !loading ? (
                    <div className={styles.actions}>
                        <p role="alert">Conteggio non disponibile.</p>
                        <button {...tooltipProps("Ripeti la verifica del sistema")} className={SETTINGS_SECONDARY_BUTTON_CLASS} type="button" onClick={refresh}>Riprova</button>
                    </div>
                ) : <p role="status">{loading ? 'Conteggio in corso…' : count}</p>}
                <p>Il totale include anche le diagnosi inserite senza collegamento al catalogo.</p>
            </section>
            <Disclosure title="Diagnostica di Sistema" headingLevel={3} className={styles.section}>
                <DiagnosticHub />
            </Disclosure>
            <UpdateAwarenessPanel />
            <div id="who-setup" className={styles.actions}>
                <Link {...tooltipProps("Configura il catalogo delle diagnosi")} className={SETTINGS_SECONDARY_BUTTON_CLASS} href="/settings/repertori#who-setup">Configura WHO nei Repertori</Link>
            </div>
        </section>
    );
}
