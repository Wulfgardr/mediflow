'use client';

import { Button } from '@/components/ui/button';
import { useLocalVoiceModelInstall } from '@/lib/hooks/effects/use-local-voice-model-install';
import styles from './local-voice-recorder.module.css';

const REASONS: Record<string, string> = {
    unreachable: 'il server non risponde',
    interrupted: 'il collegamento si è interrotto',
    refused: 'il server ha rifiutato la richiesta',
    write: 'non si può scrivere nella cartella del modello',
    'hash-mismatch': 'i file ricevuti non corrispondono a quelli attesi',
    'network-disabled': 'le uscite di rete sono disattivate',
};

const megabytes = (bytes: number) => `${Math.max(1, Math.round(bytes / 1_000_000))} MB`;

/** Install the voice model from this page: size and source first, then progress, cancel and outcome. */
export function LocalVoiceModelInstall({ showUnavailable = false }: { showUnavailable?: boolean }) {
    const { state, busy, command } = useLocalVoiceModelInstall();
    if (!state) return null;
    if (state.phase === 'unavailable') {
        return showUnavailable ? <p className={styles.notice} data-testid="local-voice-model">Il modello si installa quando MediFlow è avviato dal launcher.</p> : null;
    }
    if (state.phase === 'running') {
        const percent = state.total ? Math.floor((state.received / state.total) * 100) : 0;
        return <div className={styles.actions} data-testid="local-voice-model" data-phase="running">
            <p role="status" aria-live="polite">Installazione del modello: {percent}%</p>
            <progress max={state.total || 1} value={state.received} aria-label="Avanzamento dell’installazione" />
            <Button variant="text" disabled={busy} onClick={() => void command('cancel')}>Annulla</Button>
        </div>;
    }
    if (state.phase === 'done' || state.plan?.status === 'ready') {
        return <p className={styles.notice} role="status" data-testid="local-voice-model" data-phase="done">Modello della voce installato.</p>;
    }
    if (!state.plan) return null;
    const outcome = state.phase === 'failed' ? `Installazione non riuscita: ${REASONS[state.reason ?? ''] ?? 'errore imprevisto'}.`
        : state.phase === 'cancelled' ? 'Installazione annullata.' : null;
    return <div className={styles.actions} data-testid="local-voice-model" data-phase={state.phase}>
        {outcome ? <p role="alert">{outcome}</p> : null}
        <p>Il modello pesa {megabytes(state.plan.total)} e si scarica da {state.plan.source}.</p>
        <Button variant="secondary" disabled={busy} onClick={() => void command('start')}>{outcome ? 'Riprova' : 'Installa il modello'}</Button>
    </div>;
}
