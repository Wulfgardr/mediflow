'use client';

import { tooltipProps } from '@/lib/ui/tooltip';
import { Button } from '@/components/ui/button';
import { useLocalVoiceModelInstall } from '@/lib/hooks/effects/use-local-voice-model-install';
import { localVoiceModelView } from '@/lib/local-voice/model-install-view';
import styles from './local-voice-recorder.module.css';

type LocalVoiceModelInstallViewProps = ReturnType<typeof useLocalVoiceModelInstall> & { repair?: boolean };

/** Install the voice model from this page: size and source first, then progress, cancel and outcome. */
export function LocalVoiceModelInstall({ repair = false, onInstalled }: { repair?: boolean; onInstalled?: () => void }) {
    return <LocalVoiceModelInstallView {...useLocalVoiceModelInstall(onInstalled)} repair={repair} />;
}

export function LocalVoiceModelInstallView({ state, busy, command, refresh, unconfirmed, repair = false }: LocalVoiceModelInstallViewProps) {
    const view = localVoiceModelView(state, { repair });
    if (state?.reason === 'unread' || unconfirmed) return <div className={styles.actions}>
        <p role="alert">{unconfirmed ? 'Il Mac non ha confermato il comando. Verifica lo stato prima di riprovare.' : 'Non riesco a verificare il modello vocale.'}</p>
        <Button {...tooltipProps("Controlla se il modello è pronto sul Mac")} variant="secondary" onClick={refresh}>Verifica il modello</Button>
    </div>;
    if (busy) return <p role="status">Attendo la conferma dal Mac…</p>;
    if (!view) return null;
    if (view.kind === 'running') {
        return <div className={styles.actions} data-testid="local-voice-model" data-phase="running">
            <p role="status" aria-live="polite">{view.status}</p>
            <progress max={view.total} value={view.received} aria-label="Avanzamento dell’installazione" />
            <Button {...tooltipProps("Ferma il download del modello")} variant="text" onClick={() => void command('cancel')}>Annulla</Button>
        </div>;
    }
    if (view.kind === 'program') return <p className={styles.notice} role="alert" data-testid="local-voice-model" data-phase="program">{view.status}</p>;
    if (view.kind === 'done') return <p className={styles.notice} role="status" data-testid="local-voice-model" data-phase="done">{view.status}</p>;
    return <div className={styles.actions} data-testid="local-voice-model" data-phase={state?.phase}>
        {view.outcome ? <p role="alert">{view.outcome}</p> : null}
        <p>{view.plan}</p>
        <Button {...tooltipProps("Installa il modello di trascrizione sul Mac")} variant="secondary" onClick={() => void command('start')}>{view.action}</Button>
    </div>;
}
