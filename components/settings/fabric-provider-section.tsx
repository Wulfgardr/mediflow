import styles from '@/components/settings/settings-lume.module.css';
import { SETTINGS_CARD_CLASS } from '@/components/settings/settings-ui';
import type { FabricStatusSnapshot } from '@/lib/ai-providers/fabric/status';
import { describeProviderDisclosure } from '@/lib/fabric-settings-view';

export function FabricProviderSection({ snapshot }: { snapshot: FabricStatusSnapshot }) {
    return (
        <section className={SETTINGS_CARD_CLASS} data-testid="fabric-provider-section">
            <header className={styles.fabricBlockHeader}>
                <h2>Provider</h2>
                <p>
                    Il catalogo dichiarato non prova un&apos;esecuzione. Lo stato effettivo resta non osservato
                    senza una receipt dell&apos;operazione corrente.
                </p>
            </header>

            <div className={styles.fabricGuarantee}>
                <span className={styles.fabricGuaranteeMarker} aria-hidden="true" />
                <p>
                    <strong>Readiness distinta.</strong>{' '}
                    <code>available_unqualified</code> è un&apos;annotazione statica e non qualifica provider,
                    modello o runtime.
                </p>
            </div>

            <ol className={styles.fabricCapabilityList}>
                {snapshot.providerDisclosure.providers.map((provider) => {
                    const presentation = describeProviderDisclosure(provider);
                    return (
                        <li
                            key={provider.id}
                            className={styles.fabricCapabilityRow}
                            data-testid={`fabric-provider-${provider.id}`}
                        >
                            <div className={styles.fabricCapabilityName}>
                                <strong>{provider.label}</strong>
                                <code className="type-code">{provider.id}</code>
                                <p className="mt-2 text-xs leading-5" style={{ color: 'var(--lume-ink-muted)' }}>
                                    {presentation.accessBoundary}
                                </p>
                            </div>

                            <div>
                                <strong className="text-xs" style={{ color: 'var(--lume-ink)' }}>Dichiarato</strong>
                                <dl className={`${styles.fabricCapabilityFacts} mt-3`}>
                                    <div><dt>Lifecycle</dt><dd>{presentation.declaredLifecycle}</dd></div>
                                    <div><dt>Osservazione runtime</dt><dd>{presentation.declaredRuntimeObservation}</dd></div>
                                    <div><dt>Sede</dt><dd>{presentation.declaredVenue}</dd></div>
                                    <div><dt>Uscita dati</dt><dd>{presentation.declaredEgress}</dd></div>
                                    <div><dt>Credenziale</dt><dd>{presentation.declaredCredentialClass}</dd></div>
                                    <div><dt>Disposizione</dt><dd>{presentation.declaredExecutionDisposition}</dd></div>
                                </dl>
                            </div>

                            <div>
                                <strong className="text-xs" style={{ color: 'var(--lume-ink)' }}>Effettivo</strong>
                                <dl className={`${styles.fabricCapabilityFacts} mt-3`}>
                                    <div><dt>Lifecycle</dt><dd>{presentation.lifecycle}</dd></div>
                                    <div><dt>Osservazione runtime</dt><dd>{presentation.runtimeObservation}</dd></div>
                                    <div><dt>Sede</dt><dd>{presentation.effectiveVenue}</dd></div>
                                    <div><dt>Uscita dati</dt><dd>{presentation.effectiveEgress}</dd></div>
                                    <div><dt>Credenziale</dt><dd>{presentation.effectiveCredentialClass}</dd></div>
                                    <div><dt>Disposizione</dt><dd>{presentation.executionDisposition}</dd></div>
                                </dl>
                            </div>
                        </li>
                    );
                })}
            </ol>
        </section>
    );
}
