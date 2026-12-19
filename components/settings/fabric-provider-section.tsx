import styles from '@/components/settings/settings-lume.module.css';
import { SETTINGS_CARD_CLASS } from '@/components/settings/settings-ui';
import type { FabricStatusSnapshot } from '@/lib/ai-providers/fabric/status';
import { describeProviderDisclosure } from '@/lib/fabric-settings-view';

export function FabricProviderSection({ snapshot }: { snapshot: FabricStatusSnapshot }) {
    return (
        <section className={SETTINGS_CARD_CLASS} data-testid="fabric-provider-section">
            <header className={styles.fabricBlockHeader}>
                <h2>Fornitori del registro locale</h2>
                <p>Qui vedi la configurazione dei servizi. Solo la ricevuta della singola operazione indica quale servizio ha risposto e dove è avvenuta l’elaborazione.</p>
            </header>
            <ul className={styles.fabricCapabilityList}>
                {snapshot.providerDisclosure.providers.map(provider => {
                    const { declared, lifecycle, executionDisposition } = describeProviderDisclosure(provider);
                    return (
                        <li key={provider.id} className={styles.fabricProviderRow} data-testid={`fabric-provider-${provider.id}`}>
                            <strong>{provider.label}</strong>
                            <dl className={styles.fabricCapabilityFacts}>
                                <div><dt>Dichiarato</dt><dd>{declared}</dd></div>
                                <div>
                                    <dt>Effettivo</dt>
                                    <dd>{provider.id === 'ollama' ? `${lifecycle}. ` : null}{executionDisposition}</dd>
                                </div>
                            </dl>
                        </li>
                    );
                })}
            </ul>
        </section>
    );
}
