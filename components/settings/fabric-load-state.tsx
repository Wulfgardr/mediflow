import { tooltipProps } from '@/lib/ui/tooltip';
import { SETTINGS_CARD_CLASS } from './settings-ui';
import styles from './settings-lume.module.css';

export function FabricLoadingState() {
    return (
        <div className={SETTINGS_CARD_CLASS} role="status" aria-live="polite" data-testid="fabric-loading-state">
            <p className={styles.fabricStateTitle}>Lettura del registro in corso…</p>
            <div className={styles.fabricSkeleton} aria-hidden="true">
                <span />
                <span />
                <span />
            </div>
        </div>
    );
}

export function FabricErrorState({ unauthorized, onReread }: { unauthorized: boolean; onReread: () => void }) {
    return (
        <div className={`${SETTINGS_CARD_CLASS} ${styles.fabricErrorState}`} role="alert" data-testid="fabric-error-state">
            <p className={styles.fabricStateTitle}>
                {unauthorized ? 'Sessione non valida' : 'Registro non disponibile'}
            </p>
            <p>
                {unauthorized
                    ? 'Sblocca di nuovo MediFlow per leggere il registro.'
                    : 'Non ho potuto verificare le funzioni del registro e i collegamenti disponibili.'}
            </p>
            {!unauthorized && <button {...tooltipProps("Aggiorna l’elenco delle verifiche")} type="button" className="mf-button-text" onClick={onReread}>Rileggi il registro</button>}
        </div>
    );
}
