'use client';

import { Button } from '@/components/ui/button';
import { useLocalVoiceModelInstall } from '@/lib/hooks/effects/use-local-voice-model-install';
import { localVoiceModelView } from '@/lib/local-voice/model-install-view';
import styles from './local-voice-recorder.module.css';

type LocalVoiceModelInstallViewProps = ReturnType<typeof useLocalVoiceModelInstall> & { repair?: boolean };

/** Install the voice model from this page: size and source first, then progress, cancel and outcome. */
export function LocalVoiceModelInstall({ repair = false, onInstalled }: { repair?: boolean; onInstalled?: () => void }) {
    return <LocalVoiceModelInstallView {...useLocalVoiceModelInstall(onInstalled)} repair={repair} />;
}

export function LocalVoiceModelInstallView({ state, busy, command, repair = false }: LocalVoiceModelInstallViewProps) {
    const view = localVoiceModelView(state, { repair });
    if (!view) return null;
    if (view.kind === 'running') {
        return <div className={styles.actions} data-testid="local-voice-model" data-phase="running">
            <p role="status" aria-live="polite">{view.status}</p>
            <progress max={view.total} value={view.received} aria-label="Avanzamento dell’installazione" />
            <Button variant="text" disabled={busy} onClick={() => void command('cancel')}>Annulla</Button>
        </div>;
    }
    if (view.kind === 'program') return <p className={styles.notice} role="alert" data-testid="local-voice-model" data-phase="program">{view.status}</p>;
    if (view.kind === 'done') return <p className={styles.notice} role="status" data-testid="local-voice-model" data-phase="done">{view.status}</p>;
    return <div className={styles.actions} data-testid="local-voice-model" data-phase={state?.phase}>
        {view.outcome ? <p role="alert">{view.outcome}</p> : null}
        <p>{view.plan}</p>
        <Button variant="secondary" disabled={busy} onClick={() => void command('start')}>{view.action}</Button>
    </div>;
}
