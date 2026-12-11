'use client';

import Link from 'next/link';
import { useCallback, useId, useImperativeHandle, useRef, useState, type ReactNode, type Ref } from 'react';
import { Mic, Pause, Play, Square } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { useConfirm } from '@/components/ui/confirm-dialog';
import { useRuntimeTwinPendingForm } from '@/components/runtime-twin-design';
import PrivacyBlur from '@/components/privacy-blur';
import { LocalVoiceModelInstall } from '@/components/local-voice-model-install';
import { useLocalVoiceRecorder } from '@/lib/hooks/effects/use-local-voice-recorder';
import { recordingOpen, type RecorderNotice, type RecorderView } from '@/lib/local-voice/recorder';
import type { LocalVoiceMode } from '@/lib/local-voice/web-bridge';
import { soapStructured } from '@/lib/local-voice/review-text';
import styles from './local-voice-recorder.module.css';

const NOTICES: Record<RecorderNotice, string> = {
    off: 'Il servizio della voce non è attivo su questo computer.',
    unsupported: 'La registrazione della visita per ora funziona solo sul Mac.',
    'model-missing': 'Manca il modello della voce su questo Mac.',
    'model-incomplete': 'Il modello della voce non è installato del tutto.',
    'model-invalid': 'Il modello della voce è danneggiato: va installato di nuovo.',
    'permission-denied': 'Il browser non ha il permesso di usare il microfono.',
    'no-microphone': 'Nessun microfono disponibile.',
    'audio-missing': 'Dal microfono non arriva audio. Controllalo e avvia di nuovo.',
    'audio-lost': 'L’audio si è interrotto. Il testo fin qui resta da rivedere.',
    'engine-failed': 'La trascrizione si è interrotta e il testo è perso.',
    draining: 'Trascrizione dell’audio ricevuto in corso. Riprova tra poco.',
    'stop-retry': 'Non è ancora possibile terminare. Riprova tra poco.',
    'subject-mismatch': 'La registrazione appartiene a un’altra scheda e non viene mostrata.',
    failed: 'Richiesta non riuscita. Riprova.',
    'microphone-switched': 'Microfono scollegato: registrazione continuata sul microfono di sistema.',
    'microphone-paused': 'Microfono scollegato: la registrazione è in pausa e il testo fin qui è salvo. Ricollega un microfono per riprendere o termina per rivedere.',
};

const INDICATOR: Record<NonNullable<RecorderView['snapshot']>['visible'], string> = {
    ready: 'Pronta', recording: 'In registrazione', paused: 'In pausa', stopped: 'Ferma', error: 'Errore',
};

function clock(ms: number) {
    const seconds = Math.floor(ms / 1000);
    return `${String(Math.floor(seconds / 60)).padStart(2, '0')}:${String(seconds % 60).padStart(2, '0')}`;
}

function Indicator({ view }: { view: RecorderView }) {
    const visible = view.snapshot?.visible ?? (view.review ? 'stopped' : 'ready');
    const elapsed = view.snapshot && view.snapshot.elapsedMs > 0 ? clock(view.snapshot.elapsedMs) : null;
    return <p className={styles.indicator} data-visible={visible} data-testid="local-voice-indicator" role="status" aria-live="polite">
        <span className={styles.mark} aria-hidden="true" />
        <span>{INDICATOR[visible]}</span>
        {elapsed ? <span className={styles.clock}>{elapsed}</span> : null}
    </p>;
}

export type LocalVoiceTake = (text: string) => void | Promise<void>;

/** Recording surface for one subject: start, live text, attributed review, hand-off of the reviewed text. */
export function LocalVoiceRecorderPanel({ subject, vocabulary, modes, title, takeLabel, onTake, chat, reviewGuard }: {
    reviewGuard?: Ref<() => boolean>;
    subject: string; vocabulary: readonly string[]; modes: readonly LocalVoiceMode[]; title: string; takeLabel: string; onTake: LocalVoiceTake; chat?: ReactNode;
}) {
    const ids = useId();
    const confirm = useConfirm();
    const [view, recorder] = useLocalVoiceRecorder(subject);
    useRuntimeTwinPendingForm(view.phase === 'live' || view.phase === 'review' ? 'voice' : false);
    const panel = useRef<HTMLElement>(null);
    const [held, setHeld] = useState(false);
    if (held && !recordingOpen(view)) setHeld(false);
    useImperativeHandle(reviewGuard, () => () => {
        if (!recordingOpen(recorder.getSnapshot())) return false;
        setHeld(true);
        panel.current?.focus({ preventScroll: true });
        panel.current?.scrollIntoView({ block: 'center' });
        return true;
    }, [recorder]);
    const focusStart = useCallback((button: HTMLButtonElement | null) => {
        if (button && window.location.hash === '#registrazione') button.focus();
    }, []);
    const allowed = new Set(view.snapshot?.allowed ?? []);
    const busy = view.pending !== null;
    const { foreign, review, snapshot } = view;

    const askDiscard = async (foreignSession = false) => {
        const { confirmed } = await confirm({ title: 'Scartare la registrazione?', message: 'Il testo trascritto si perde.',
            confirmLabel: 'Scarta', cancelLabel: 'Annulla', tone: 'danger' });
        if (confirmed) await (foreignSession ? recorder.discardForeign() : recorder.discard());
    };

    const take = async () => {
        const text = await recorder.take();
        if (text !== null) await onTake(text);
    };

    if (view.phase === 'checking') return null;

    return <section ref={panel} tabIndex={-1} id="registrazione" className={styles.panel} aria-labelledby={`${ids}-title`} data-testid="local-voice-recorder" data-phase={view.phase}>
        <div className={styles.head}>
            <h2 id={`${ids}-title`}>{title}</h2>
            {recordingOpen(view) ? <Indicator view={view} /> : null}
        </div>

        {held ? <p role="alert" className={styles.notice} data-testid="voice-held">
            {review ? 'Porta il testo nella nota o scarta la registrazione.' : 'Termina la registrazione prima di rivedere la nota.'}
        </p> : null}
        {view.notice ? <p className={styles.notice} role={view.phase === 'unavailable' || ['draining', 'microphone-switched'].includes(String(view.notice)) ? 'status' : 'alert'} data-testid="local-voice-notice">{NOTICES[view.notice]}</p> : null}
        {['model-missing', 'model-incomplete', 'model-invalid'].includes(String(view.notice))
            ? <LocalVoiceModelInstall repair={view.notice === 'model-invalid'} onInstalled={() => void recorder.refresh()} /> : null}
        {snapshot?.limitReached ? <p className={styles.notice} role="status">La registrazione ha raggiunto la durata massima e si è fermata.</p> : null}

        {['idle', 'opening'].includes(view.phase) ? <div className={styles.actions}>
            {modes.includes('visit') ? <Button variant="secondary" ref={focusStart} disabled={busy} onClick={() => void recorder.start('visit', vocabulary)}>
                <Mic size={16} aria-hidden="true" />Ascolta la visita</Button> : null}
            {modes.includes('dictation') ? <Button variant="text" disabled={busy} onClick={() => void recorder.start('dictation', vocabulary)}>Detta</Button> : null}
        </div> : null}

        {view.phase === 'foreign' && foreign ? <div className={styles.actions} data-testid="local-voice-foreign">
            <p>{foreign.owner.kind === 'patient' ? 'C’è da rivedere la registrazione di un altro paziente.'
                : foreign.owner.kind === 'first-visit' ? 'C’è da rivedere la registrazione di una prima visita aperta altrove.'
                    : 'Un altro utente ha una registrazione da rivedere.'}</p>
            {foreign.owner.kind === 'patient'
                ? <Link className="mf-button-secondary" href={`/patients/${foreign.owner.patientId}/modules?voce=nuova#registrazione`}>Apri la sua scheda</Link>
                : foreign.owner.kind === 'first-visit' && foreign.session
                    ? <Button variant="text" disabled={busy} onClick={() => void askDiscard(true)}>Scarta quella registrazione</Button> : null}
        </div> : null}

        {view.phase === 'live' && snapshot ? <>
            <div className={styles.actions}>
                {allowed.has('pause') ? <Button variant="secondary" disabled={busy} onClick={() => void recorder.pause()}><Pause size={16} aria-hidden="true" />Pausa</Button> : null}
                {allowed.has('resume') ? <Button variant="secondary" disabled={busy} onClick={() => void recorder.resume()}><Play size={16} aria-hidden="true" />Riprendi</Button> : null}
                {allowed.has('stop') ? <Button variant="secondary" disabled={busy} onClick={() => void recorder.stop()}><Square size={14} aria-hidden="true" />Termina</Button> : null}
                {snapshot.state === 'error' && !['audio-lost', 'permission-denied'].includes(snapshot.fault ?? '')
                    ? <Button variant="secondary" disabled={busy} onClick={() => void recorder.discard()}>Nuova registrazione</Button> : null}
            </div>
            {snapshot.state === 'ready' || snapshot.state === 'preparing' ? <p className={styles.muted} role="status">Avvio della trascrizione…</p> : null}
            {view.pending === 'stop' || snapshot.state === 'finalizing' ? <p className={styles.muted} role="status">Chiusura della trascrizione…</p> : null}
            {snapshot.live && (snapshot.live.confirmed || snapshot.live.provisional) ? <PrivacyBlur>
                <p className={styles.live} data-testid="local-voice-live" aria-label="Trascrizione in corso">
                    {snapshot.live.confirmed}{snapshot.live.provisional ? <span className={styles.provisional}> {snapshot.live.provisional}</span> : null}
                </p>
            </PrivacyBlur> : null}
        </> : null}

        {view.phase === 'review' && review ? <div className={styles.review}>
            <label htmlFor={`${ids}-text`}>Testo da rivedere</label>
            <PrivacyBlur>
                <textarea id={`${ids}-text`} data-testid="local-voice-review" value={review.text} rows={Math.min(18, Math.max(6, review.text.split('\n').length + 1))}
                    onChange={(event) => recorder.edit(event.currentTarget.value)} />
            </PrivacyBlur>
            {review.suggestions.length ? <div className={styles.suggestions} aria-label="Farmaci riconosciuti">
                {review.suggestions.map((item, index) => <Button key={`${item.start}-${item.original}`} variant="text" onClick={() => recorder.suggest(index)}>
                    {item.original} → {item.replacement}</Button>)}
            </div> : null}
            <div className={styles.actions}>
                {review.mode === 'visit' ? <Button variant="text" disabled={busy} onClick={() => recorder.swap()}>Scambia medico e paziente</Button> : null}
                {soapStructured(review.text) ? null : <Button variant="text" disabled={busy} onClick={() => recorder.soap()}>Organizza in S/O/A/P</Button>}
                <Button variant="text" disabled={busy} onClick={() => void askDiscard()}>Scarta</Button>
                {chat && !view.shared ? <Button variant="text" disabled={busy || !review.text.trim()} onClick={() => void recorder.share()}>Prepara per la chat</Button> : null}
                <Button variant="secondary" disabled={busy || !review.text.trim()} onClick={() => void take()} data-testid="local-voice-take">{takeLabel}</Button>
            </div>
            {chat && view.shared ? <section className={styles.chat} aria-labelledby={`${ids}-chat`}>
                <h3 id={`${ids}-chat`}>Collega questa chat</h3>{chat}
            </section> : null}
        </div> : null}
    </section>;
}
