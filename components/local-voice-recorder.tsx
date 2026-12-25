'use client';

import { tooltipProps } from '@/lib/ui/tooltip';
import Link from 'next/link';
import { useCallback, useId, useImperativeHandle, useMemo, useRef, useState, type ReactNode, type Ref } from 'react';
import { AudioLines, FileAudio, Mic, Pause, Play, Square, UsersRound } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { useConfirm } from '@/components/ui/confirm-dialog';
import { useRuntimeTwinPendingForm } from '@/components/runtime-twin-design';
import PrivacyBlur from '@/components/privacy-blur';
import { LocalVoiceModelInstall } from '@/components/local-voice-model-install';
import { useLocalVoiceRecorder } from '@/lib/hooks/effects/use-local-voice-recorder';
import { recordingOpen, type RecorderNotice, type RecorderView } from '@/lib/local-voice/recorder';
import type { LocalVoiceMode } from '@/lib/local-voice/web-bridge';
import { adjacentCheck, reviewChecks, soapStructured, voiceIdentityConflict, type VoicePatient } from '@/lib/local-voice/review-text';
import styles from './local-voice-recorder.module.css';

const NOTICES: Record<RecorderNotice, string> = {
    'no-facts': 'Nessuna misura o terapia da proporre alla chat. Puoi usare il testo nella nota.',
    'voice-day': 'La chat può ricevere dati degli ultimi 3.650 giorni. Puoi usare il testo nella nota.',
    withdraw: 'Chiusura non confermata. Riprova a chiudere il collegamento con la chat.',
    'file-limit': 'Scegli una registrazione di un’ora al massimo, fino a 256 MB.',
    'file-unreadable': 'Non riesco a leggere l’audio. Prova un file WAV o MP3, mono o stereo.',
    'file-empty': 'Non ho rilevato parole. Riascolta il file e controlla il volume.',
    'file-incomplete': 'È arrivata solo una parte dell’audio. Scegli di nuovo il file per trascriverlo per intero.',
    'file-discard': 'La trascrizione si è interrotta. Riprova ad annullarla per chiudere la sessione.',
    'handoff-failed': 'Non ho potuto preparare la scheda. Il testo è ancora qui. Riprova.',
    'file-encoding': 'Il PDF non può riportare la parola selezionata. Verifica i caratteri o dividi la parola e riprova.',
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
    const elapsed = view.file ? clock(view.file.samples / 16) : view.snapshot && view.snapshot.elapsedMs > 0 ? clock(view.snapshot.elapsedMs) : null;
    return <p className={styles.indicator} data-visible={visible} data-testid="local-voice-indicator" role="status" aria-live="polite">
        <span className={styles.mark} aria-hidden="true" />
        <span>{view.file ? 'File audio' : INDICATOR[visible]}</span>
        {elapsed ? <span className={styles.clock}>{elapsed}</span> : null}
    </p>;
}

function localDateTime(now: Date) {
    return new Date(now.getTime() - now.getTimezoneOffset() * 60_000).toISOString().slice(0, 16);
}

type Review = NonNullable<RecorderView['review']>;

function selectPassage(node: HTMLTextAreaElement, start: number, end: number) {
    node.focus({ preventScroll: true });
    node.setSelectionRange(start, end);
    if (node.scrollHeight > node.clientHeight) {
        const sample = document.createElement('textarea');
        sample.inert = true;
        sample.style.cssText = 'visibility:hidden;position:absolute;inset:0 auto auto 0;height:0;min-height:0;width:' + node.offsetWidth + 'px';
        sample.value = node.value.slice(0, end);
        node.after(sample);
        node.scrollTop = sample.scrollHeight - node.clientHeight / 2;
        sample.remove();
    }
    node.scrollIntoView({ block: 'nearest' });
}

function ReviewText({ id, review, audio, busy, edit, children }: {
    id: string; review: Review; audio?: string | undefined; busy: boolean; edit: (text: string) => void; children?: ReactNode;
}) {
    const field = useRef<HTMLTextAreaElement>(null);
    const player = useRef<HTMLAudioElement>(null);
    const register = useCallback((node: HTMLTextAreaElement | null) => {
        field.current = node;
        if (node && review.issue) selectPassage(node, review.issue.start, review.issue.end);
    }, [review.issue]);
    const [start, setStart] = useState(0);
    const checks = useMemo(() => reviewChecks(review.text), [review.text]);
    const offset = start < checks.length ? start : 0;
    const cueTime = (point: typeof checks[number]) => review.cues.find(cue => cue.start === point.start && cue.end === point.end)?.seconds;
    const go = (check: typeof checks[number], seconds?: number) => {
        if (field.current) selectPassage(field.current, check.start, check.end);
        if (player.current && seconds !== undefined) player.current.currentTime = seconds;
    };
    return <>
        {audio ? <div className={styles.files}>
            <audio ref={node => { player.current = node; if (node) node.disableRemotePlayback = true; }} controls
                aria-label="Riascolta la registrazione" controlsList="nodownload noremoteplayback" preload="metadata" src={audio} />
            {children}
        </div> : null}
        <label htmlFor={id}>Testo da rivedere</label>
        <PrivacyBlur interactive><textarea id={id} ref={register} aria-invalid={!!review.issue} data-testid="local-voice-review" value={review.text} rows={Math.min(14, Math.max(5, review.text.split('\n').length + 1))}
            readOnly={busy} aria-keyshortcuts="Alt+ArrowDown Alt+ArrowUp" onKeyDown={event => {
                if (busy || !event.altKey || !['ArrowDown', 'ArrowUp'].includes(event.key) || !checks.length) return;
                event.preventDefault();
                const next = adjacentCheck(checks, event.currentTarget, event.key === 'ArrowDown');
                setStart(next - next % 6);
                const point = checks[next]!;
                go(point, cueTime(point));
            }} onChange={event => edit(event.currentTarget.value)} /></PrivacyBlur>
        {checks.length ? <div className={styles.checks}>
            <p>{checks.length} punti da verificare · Nel testo usa ⌥↓ e ⌥↑ per passare tra dosi, valori, date e negazioni. {audio && review.cues.length
                ? 'Il simbolo audio riporta all’inizio della frase.' : 'Seleziona un punto nel testo.'}</p>
            <PrivacyBlur interactive className={styles.spots}>
                {checks.slice(offset, offset + 6).map(check => {
                    const seconds = audio ? cueTime(check) : undefined;
                    return <button key={check.start} type="button" disabled={busy} onClick={() => go(check, seconds)}
                        {...tooltipProps(seconds === undefined ? 'Seleziona nel testo' : 'Vai alla frase a ' + clock(seconds * 1000), '⌥↓ / ⌥↑')}>
                        {seconds !== undefined && <AudioLines size={14} aria-hidden="true" />}{check.value}</button>;
                })}
            </PrivacyBlur>
            {checks.length > 6 ? <Button {...tooltipProps("Mostra il gruppo successivo di punti da verificare")} variant="text" onClick={() => setStart(offset + 6 < checks.length ? offset + 6 : 0)}>
                {offset + 6 < checks.length ? 'Altri punti' : 'Torna ai primi'} · {offset + 1}–{Math.min(offset + 6, checks.length)} di {checks.length}
            </Button> : null}
        </div> : null}
    </>;
}

export function LocalVoiceRecorderPanel({ subject, vocabulary, title, takeLabel, onTake, chat, reviewGuard, patient }: {
    patient?: VoicePatient | null;
    reviewGuard?: Ref<() => boolean>;
    subject: string; vocabulary: readonly string[]; title: string; takeLabel: string;
    onTake: (text: string, when?: string) => (() => void) | Promise<() => void>; chat?: ReactNode;
}) {
    const ids = useId();
    const confirm = useConfirm();
    const [view, recorder] = useLocalVoiceRecorder(subject);
    const discardOnExit = useCallback(async () => {
        if (!await recorder.discard() && recordingOpen(recorder.getSnapshot())) throw new Error('Registrazione non scartata');
    }, [recorder]);
    useRuntimeTwinPendingForm(view.file || ['live', 'review'].includes(view.phase) ? 'voice' : false, discardOnExit);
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
    const { foreign, review, snapshot, file } = view;
    const difference = useMemo(() => review && patient && voiceIdentityConflict(review.text, patient), [patient, review]);
    const [verified, setVerified] = useState<typeof difference>(null);
    if (verified && verified !== difference) setVerified(null);
    const [date, updateDate] = useState('');
    const setDate = (value: string) => { recorder.unshare(); setVerified(null); updateDate(value); };
    const [chooseFile, setChooseFile] = useState(false);
    const [fileMode, setFileMode] = useState<LocalVoiceMode>('visit');
    const input = useRef<HTMLInputElement>(null);
    const focusDate = useCallback((node: HTMLInputElement | null) => {
        if (document.activeElement === document.body || panel.current?.contains(document.activeElement)) node?.focus();
    }, []);
    const dateOnly = subject.startsWith('prima-visita:');
    const when = dateOnly ? date + 'T12:00' : date;
    const validDate = !!date && Number.isFinite(Date.parse(when)) && localDateTime(new Date(when)) === when
        && date <= localDateTime(new Date()).slice(0, dateOnly ? 10 : 16);
    const canTake = !busy && review?.text.trim() && (!file || validDate) && (dateOnly || patient) && (!difference || verified === difference);
    const canShare = chat && (!file || validDate) && !view.audioGap;

    const askDiscard = async (foreignSession = false) => {
        const { confirmed } = await confirm({ title: 'Scartare la registrazione?', message: 'Il testo trascritto si perde.',
            confirmLabel: 'Scarta', cancelLabel: 'Annulla', tone: 'danger' });
        if (confirmed) await (foreignSession ? recorder.discardForeign() : recorder.discard());
    };

    const take = () => recorder.take(text => onTake(text, file ? when : undefined));

    if (view.phase === 'checking') return null;

    return <section ref={panel} tabIndex={-1} id="registrazione" className={styles.panel} aria-labelledby={`${ids}-title`} data-testid="local-voice-recorder" data-phase={view.phase}>
        <div className={styles.head}>
            <h2 id={`${ids}-title`}>{title}</h2>
            {recordingOpen(view) ? <Indicator view={view} /> : <span className={styles.muted}>Trascrizione sul Mac</span>}
        </div>

        {held ? <p role="alert" className={styles.notice} data-testid="voice-held">
            {review ? 'Porta il testo nella nota o scarta la registrazione.' : file ? 'Attendi la trascrizione o annulla il caricamento.' : 'Termina la registrazione prima di rivedere la nota.'}
        </p> : null}
        {view.notice ? <p className={styles.notice} role={view.phase === 'unavailable' || ['draining', 'microphone-switched'].includes(String(view.notice)) ? 'status' : 'alert'} data-testid="local-voice-notice">{NOTICES[view.notice]}</p> : null}
        {['model-missing', 'model-incomplete', 'model-invalid'].includes(String(view.notice))
            ? <LocalVoiceModelInstall repair={view.notice === 'model-invalid'} onInstalled={() => void recorder.refresh()} /> : null}
        {snapshot?.limitReached && !file ? <p className={styles.notice} role="status">La registrazione ha raggiunto la durata massima e si è fermata.</p> : null}

        {view.audioGap ? <p role="alert" className={styles.notice}>Manca un tratto dell’audio. Verifica e completa il testo prima di usarlo.</p> : null}
        {view.phase === 'unavailable' && view.notice === 'off' ? <div><Button {...tooltipProps("Verifica se il microfono e il servizio sono disponibili")} variant="secondary" onClick={() => void recorder.refresh()}>Ricontrolla il servizio</Button></div> : null}
        {['idle', 'opening'].includes(view.phase) && !file ? <>
            <div className={styles.actions}>
                <Button {...tooltipProps("Registra il dialogo tra medico e paziente")} variant="secondary" ref={focusStart} disabled={busy} onClick={() => void recorder.start('visit', vocabulary)}>
                    <UsersRound size={16} aria-hidden="true" />Ascolta la visita</Button>
                <Button {...tooltipProps("Registra una sola voce")} variant="secondary" disabled={busy} onClick={() => void recorder.start('dictation', vocabulary)}><Mic size={16} aria-hidden="true" />Detta</Button>
                <Button {...tooltipProps("Scegli il numero di voci e il file")} variant="text" aria-expanded={chooseFile} aria-controls={ids + '-file'} disabled={busy} onClick={() => setChooseFile(!chooseFile)}>
                    <FileAudio size={16} aria-hidden="true" />Trascrivi un file</Button>
            </div>
            <div hidden={!chooseFile} id={ids + '-file'}>
                <div className={styles.files}>
                    <label>Chi parla nel file?
                        <select {...tooltipProps("Indica quante persone parlano")} value={fileMode} onChange={event => setFileMode(event.currentTarget.value === 'dictation' ? 'dictation' : 'visit')} disabled={busy}>
                            <option value="visit">Medico e paziente</option>
                            <option value="dictation">Una sola persona</option>
                        </select>
                    </label>
                    <input ref={input} type="file" accept=".wav,.mp3,.m4a,.aac,.webm,.ogg,.flac,audio/*" hidden data-testid="recorded-audio" onChange={event => {
                        const source = event.currentTarget.files?.[0];
                        event.currentTarget.value = '';
                        setDate('');
                        if (source) void recorder.start(fileMode, vocabulary, source);
                    }} />
                    <Button {...tooltipProps("Apri un file da trascrivere sul Mac")} variant="secondary" disabled={busy} onClick={() => input.current?.click()}><AudioLines size={16} aria-hidden="true" />Scegli audio</Button>
                    <p>Fino a un’ora e 256 MB. Usa WAV, MP3 o un formato che il browser sa leggere. Il file resta sul computer e non viene allegato.</p>
                </div>
            </div>
            {busy ? <p role="status" className={styles.muted}>Avvio del microfono…</p> : null}
        </> : null}

        {view.notice === 'file-discard' ? <div><Button {...tooltipProps("Riprova a interrompere la trascrizione")} variant="secondary" disabled={busy} onClick={() => void recorder.cancelFile()}>Riprova ad annullare</Button></div>
            : file && !review ? <div className={styles.actions}>
            <p role="status">{!file.samples ? 'Lettura del file…' : !file.sent ? 'Avvio il modello sul Mac…' : file.sent === file.samples ? 'Trascrivo il file sul Mac…'
                : 'Audio ricevuto dal modello · ' + clock(file.sent / 16) + ' di ' + clock(file.samples / 16)}</p>
            <progress aria-label="Audio ricevuto dal modello" value={file.samples && file.sent < file.samples ? file.sent : undefined} max={file.samples || 1} />
            <Button {...tooltipProps("Ferma la lettura e scarta la trascrizione")} variant="text" disabled={view.pending === 'discard'} onClick={() => void recorder.cancelFile()}>Annulla trascrizione</Button>
        </div> : null}

        {view.phase === 'foreign' && foreign ? <div className={styles.actions} data-testid="local-voice-foreign">
            <p>{foreign.owner.kind === 'patient' ? 'C’è da rivedere la registrazione di un altro paziente.'
                : foreign.owner.kind === 'first-visit' ? 'C’è da rivedere la registrazione di una prima visita aperta altrove.'
                    : 'Sul Mac è aperta un’altra registrazione o trascrizione.'}</p>
            {foreign.owner.kind === 'patient'
                ? <Link {...tooltipProps("Torna alla scheda con la registrazione aperta")} className="mf-button-secondary" href={`/patients/${foreign.owner.patientId}/modules?voce=nuova#registrazione`}>Apri la sua scheda</Link>
                : foreign.owner.kind === 'first-visit' && foreign.session
                    ? <Button {...tooltipProps("Elimina la registrazione ancora aperta")} variant="text" disabled={busy} onClick={() => void askDiscard(true)}>Scarta quella registrazione</Button> : null}
        </div> : null}

        {view.phase === 'live' && snapshot ? <>
            <div className={styles.actions}>
                {allowed.has('pause') ? <Button {...tooltipProps("Sospendi il microfono senza terminare")} variant="secondary" disabled={busy} onClick={() => void recorder.pause()}><Pause size={16} aria-hidden="true" />Pausa</Button> : null}
                {allowed.has('resume') ? <Button {...tooltipProps("Continua la stessa registrazione")} variant="secondary" disabled={busy} onClick={() => void recorder.resume()}><Play size={16} aria-hidden="true" />Riprendi</Button> : null}
                {allowed.has('stop') ? <Button {...tooltipProps("Ferma il microfono e rivedi il testo")} variant="secondary" disabled={busy} onClick={() => void recorder.stop()}><Square size={14} aria-hidden="true" />Termina</Button> : null}
                {snapshot.state === 'error' && !['audio-lost', 'permission-denied'].includes(snapshot.fault ?? '')
                    ? <Button {...tooltipProps("Riparti dopo l’interruzione")} variant="secondary" disabled={busy} onClick={() => void recorder.discard()}>Nuova registrazione</Button> : null}
            </div>
            {['ready', 'preparing'].includes(snapshot.state) ? <p className={styles.muted} role="status">Avvio della trascrizione… Preparo il modello sul Mac.</p> : null}
            {view.pending === 'stop' || snapshot.state === 'finalizing' ? <p className={styles.muted} role="status">Chiusura della trascrizione…</p> : null}
            {snapshot.live && (snapshot.live.confirmed || snapshot.live.provisional) ? <PrivacyBlur>
                <p className={styles.live} data-testid="local-voice-live" aria-label="Trascrizione in corso">
                    {snapshot.live.confirmed}{snapshot.live.provisional ? <span className={styles.provisional}> {snapshot.live.provisional}</span> : null}
                </p>
            </PrivacyBlur> : null}
        </> : null}

        {view.phase === 'review' && review ? <div className={styles.review}>
            <ReviewText id={ids + '-text'} review={review} audio={file?.url} busy={busy} edit={text => recorder.edit(text)}>
                <label>{dateOnly ? 'Data della visita' : 'Data e ora della visita'}
                    <input ref={focusDate} type={dateOnly ? 'date' : 'datetime-local'} value={date} disabled={busy} aria-required="true"
                        aria-invalid={!!date && !validDate} aria-describedby={ids + '-when'} onChange={event => setDate(event.currentTarget.value)} />
                </label>
                <Button {...tooltipProps("Imposta la data corrente")} variant="text" disabled={busy} onClick={() => setDate(localDateTime(new Date()).slice(0, dateOnly ? 10 : 16))}>{dateOnly ? 'Oggi' : 'Adesso'}</Button>
                <p id={ids + '-when'} role="status">{!date ? 'Indica quando si è svolta la visita per usare il testo.' : !validDate ? 'Verifica la data. La visita deve essere già avvenuta.'
                    : dateOnly ? 'La data comparirà sul documento della prima visita.' : 'La nota avrà la data e l’ora che scegli qui.'}</p>
            </ReviewText>
            {review.suggestions.length ? <PrivacyBlur interactive className={styles.suggestions}>
                <span>Forse intendevi</span>
                {review.suggestions.map((item, index) => <Button key={item.start} {...tooltipProps("Applica la sostituzione proposta")} disabled={busy} variant="text" onClick={() => recorder.suggest(index)}>
                    {item.original} → {item.replacement}</Button>)}
            </PrivacyBlur> : null}
            {dateOnly ? <p className={styles.muted}>Rivedrai i dati proposti prima di creare la scheda. Con il PIN alleghi il testo in PDF.</p> : null}
            {!dateOnly && !patient ? <p className={styles.notice} role="alert">Non riesco a leggere la scheda. Attendi prima di usare la trascrizione.</p> : null}
            {difference ? <div className={styles.identity} data-testid="voice-identity">
                <strong role="status">I dati non coincidono con la scheda</strong>
                <p>Nel testo <PrivacyBlur>«{difference.phrase}»</PrivacyBlur><br />In scheda <PrivacyBlur>{difference.patient}</PrivacyBlur></p>
                <p>Correggi gli errori di trascrizione. {file ? 'Se hai sbagliato scheda, scarta il testo e riapri il file nella scheda giusta.'
                    : 'Se hai sbagliato scheda, non usare il testo qui. Se lo scarti, non potrai recuperarlo.'}</p>
                <label><input {...tooltipProps("Conferma di aver controllato i dati discordanti")} type="checkbox" checked={verified === difference} disabled={busy} onChange={event => {
                    if (!event.currentTarget.checked) recorder.unshare();
                    setVerified(event.currentTarget.checked ? difference : null);
                }} />Ho verificato che la visita riguarda il paziente in scheda</label>
            </div> : null}
            <div className={styles.actions}>
                {review.mode === 'visit' && /^(Medico|Paziente):/mu.test(review.text) ? <Button {...tooltipProps("Inverti le voci in tutta la trascrizione")} variant="text" disabled={busy} onClick={() => recorder.swap()}>Scambia medico e paziente</Button> : null}
                {soapStructured(review.text) ? null : <Button {...tooltipProps("Organizza il testo in sezioni")} variant="text" disabled={busy} onClick={() => recorder.soap()}>Aggiungi le sezioni della nota</Button>}
                {view.notice === 'withdraw' ? <Button {...tooltipProps("Riprova a interrompere il collegamento")} variant="secondary" disabled={busy} onClick={() => recorder.unshare()}>Riprova a chiudere</Button>
                    : canShare && !view.shared ? <Button {...tooltipProps("Scegli i fatti da mostrare alla chat")} variant="text" disabled={!canTake} onClick={() => void recorder.share(file ? date.slice(0, 10) : undefined)}>{view.pending === 'share' ? 'Preparo i dati…' : 'Prepara per la chat'}</Button> : null}
                <Button {...tooltipProps("Scarta il testo dopo la conferma")} variant="text" disabled={busy} onClick={() => void askDiscard()}>Scarta</Button>
                <Button {...tooltipProps("Usa il testo rivisto per proseguire")} className={styles.take} disabled={!canTake} onClick={() => void take()} data-testid="local-voice-take">{view.pending === 'prepare' ? 'Preparo il testo…' : takeLabel}</Button>
            </div>
            {canShare && view.shared ? <section className={styles.chat} aria-labelledby={`${ids}-chat`}>
                <h3 id={`${ids}-chat`}>Collega questa chat</h3>{chat}
                <Button {...tooltipProps("Interrompi il collegamento con la chat")} variant="text" onClick={() => recorder.unshare()}>Chiudi il collegamento</Button>
            </section> : null}
        </div> : null}
    </section>;
}
