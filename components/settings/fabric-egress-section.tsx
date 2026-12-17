import {
    EGRESS_PROFILE_LABELS,
    summarizeEgressProfiles,
} from '@/lib/fabric-settings-view';
import type { FabricStatusSnapshot } from '@/lib/ai-providers/fabric/status';
import { SETTINGS_CARD_CLASS } from './settings-ui';
import styles from './settings-lume.module.css';

export function FabricEgressSection({ snapshot }: { snapshot: FabricStatusSnapshot }) {
    const summaries = summarizeEgressProfiles(snapshot.capabilities);
    const gateOpen = snapshot.egressGateOpen;

    return (
        <section className={SETTINGS_CARD_CLASS} data-testid="fabric-egress-section">
            <header className={styles.fabricBlockHeader}>
                <h2>Invii a servizi esterni dalle funzioni locali</h2>
                <p>ChatGPT, le app desktop e gli agenti hanno autorizzazioni separate. Puoi controllarle in cima alla pagina.</p>
            </header>

            <div className={styles.fabricEgressGate} data-open={String(gateOpen)} role={gateOpen ? 'alert' : 'status'} aria-live="polite">
                <span className={styles.fabricEgressMarker} aria-hidden="true" />
                <div>
                    <strong>{gateOpen ? 'Invii consentiti' : 'Uscita esterna chiusa per il registro'}</strong>
                    <p>
                        {gateOpen
                            ? 'Controlla la funzione, i permessi e il consenso prima di inviare dati.'
                            : 'Questo registro non consente invii a servizi esterni.'}
                    </p>
                </div>
            </div>

            <dl className={styles.fabricEgressList}>
                {summaries.map((summary) => {
                    const copy = EGRESS_PROFILE_LABELS[summary.id];
                    return (
                        <div key={summary.id} className={styles.fabricEgressRow}>
                            <dt><strong>{copy.title}</strong></dt>
                            <dd><p>{copy.description}</p><span className={styles.fabricCount}>Funzioni · {summary.capabilityCount}</span></dd>
                        </div>
                    );
                })}
            </dl>
        </section>
    );
}
