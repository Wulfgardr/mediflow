import {
    FABRIC_VENUE_COPY,
    VENUE_OBSERVATION_STATE_LABELS,
    orderVenueObservations,
    venueReasonLabel,
} from '@/lib/fabric-settings-view';
import type { FabricObservabilitySnapshot } from '@/lib/ai-providers/fabric/routing-observability';
import { SETTINGS_CARD_CLASS } from './settings-ui';
import styles from './settings-lume.module.css';

export function FabricVenueSection({
    snapshot,
}: {
    snapshot: FabricObservabilitySnapshot;
}) {
    const observations = orderVenueObservations(snapshot.observations);

    return (
        <section className={SETTINGS_CARD_CLASS} data-testid="fabric-venue-section">
            <header className={styles.fabricBlockHeader}>
                <h2>Dove il registro elabora i dati</h2>
                <p>La verifica riguarda i collegamenti disponibili in questo momento.</p>
            </header>

            <div className={styles.fabricGuarantee}>
                <span className={styles.fabricGuaranteeMarker} aria-hidden="true" />
                <p>
                    <strong>La sede resta quella scelta.</strong>{' '}
                    Se una sede non è disponibile, la richiesta viene rifiutata e non passa a un&apos;altra sede.
                </p>
                <code className="type-code">{snapshot.fallback}</code>
            </div>

            <dl className={styles.fabricVenueList}>
                {observations.map((observation) => {
                    const copy = FABRIC_VENUE_COPY[observation.venue];
                    return (
                        <div
                            key={observation.venue}
                            className={styles.fabricVenueRow}
                            data-testid={`fabric-venue-${observation.venue}`}
                        >
                            <dt>
                                <strong>{copy.title}</strong>
                                <span>{copy.description}</span>
                            </dt>
                            <dd>
                                <span
                                    className={styles.fabricStatusPill}
                                    data-state={observation.state}
                                >
                                    <span aria-hidden="true" />
                                    {VENUE_OBSERVATION_STATE_LABELS[observation.state]}
                                </span>
                                <p>{venueReasonLabel(observation.reason)}</p>
                            </dd>
                        </div>
                    );
                })}
            </dl>
        </section>
    );
}
