'use client';

import { tooltipProps } from '@/lib/ui/tooltip';
import { useCallback, useRef, useState } from 'react';
import Link from 'next/link';
import { z } from 'zod';
import { Button } from './ui/button';
import PrivacyBlur from './privacy-blur';
import { db, type Patient } from '@/lib/db';
import { clinicalDayNumberInRome } from '@/lib/clinical-date';
import { isValidItalianTaxCode } from '@/lib/patient-identity';
import { clientArchiveGeneration } from '@/lib/security/client-auth-api';
import { alias, clinicalProjection, CONFIRMATION_MS, DESKTOP_CHANNELS, DESKTOP_SECTIONS, operation, recipient, visitSegment } from '@/packages/aip/src/desktop-chat-channel';
import { describeFact, describeDay } from '@/lib/desktop-chat/fact-label';
import styles from './desktop-chat-consent.module.css';

const inspection = z.strictObject({ operation, recipient, segments: z.array(visitSegment).max(32) });
const resultsPage = z.int().min(1).max(1001);
const notification = z.enum(['read', 'deposited']);
const packet = z.strictObject({ json: z.string().max(65536), sha256: z.string().regex(/^[a-f0-9]{64}$/u), recipient, operation, requestId: alias });
type Step = { phase: 'enter' | 'closed' | 'loading' | 'read_closed' | 'deposited' }
    | { phase: 'choose'; info: z.infer<typeof inspection> }
    | { phase: 'preview' | 'confirming'; preview: z.infer<typeof packet>; shown: z.infer<typeof clinicalProjection>; seconds: number }
    | { phase: 'read'; app: string }
    | { phase: 'delivery'; code: string; app: string };
const onClose: Partial<Record<Step['phase'], Step>> = { read: { phase: 'read_closed' }, deposited: { phase: 'deposited' } };
const messages: Partial<Record<Step['phase'], string>> = { loading: 'Preparo l’anteprima…', confirming: 'Autorizzazione in corso…',
    closed: 'Richiesta chiusa o scaduta. Richiedi una nuova anteprima.', read_closed: 'Hai già inviato i dati. Leggi la risposta nella chat.',
    deposited: 'Proposta ricevuta in «Da decidere». La scheda è invariata.' };

async function* frames(response: Response): AsyncGenerator<unknown> {
    if (!response.ok || !response.body) throw new Error();
    const reader = response.body.pipeThrough(new TextDecoderStream('utf-8', { fatal: true })).getReader();
    let buffer = '';
    try {
        for (let chunk = await reader.read(); !chunk.done; chunk = await reader.read()) {
            buffer += chunk.value;
            if (buffer.length > 100_000) throw new Error();
            const lines = buffer.split('\n');
            buffer = lines.pop()!;
            for (const line of lines) yield JSON.parse(line);
        }
    } finally { await reader.cancel().catch(() => {}); }
}

function showChatStep(element: HTMLElement | null) {
    if (!element || document.activeElement !== document.body) return;
    element.focus({ preventScroll: true });
    element.scrollIntoView({ block: 'center', behavior: 'instant' });
}

export function DesktopChatConsent({ patient, documents, paged = true }: { patient: Patient; documents: readonly { id: string; name: string }[]; paged?: boolean }) {
    const [code, setCode] = useState('');
    const [page, setPage] = useState(1);
    const [doc, setDoc] = useState('');
    const [approved, setApproved] = useState<number[]>([]);
    const [step, setStep] = useState<Step>({ phase: 'enter' });
    const choice = step.phase === 'choose' ? step.info : null;
    const live = useRef<AbortController | null>(null);
    const confirmed = useRef(false);
    const tab = useRef('');
    const delivery = useRef<HTMLElement>(null);
    const lifetime = useCallback((element: HTMLDivElement | null) => {
        if (!element) return;
        if (document.activeElement === document.body || document.activeElement === element.closest('[role="dialog"]')) element.querySelector('input')?.focus();
        const stop = () => live.current?.abort();
        window.addEventListener('pagehide', stop);
        return () => { window.removeEventListener('pagehide', stop); stop(); };
    }, []);
    const post = (body: object, signal: AbortSignal) => fetch('/api/agent-mandates/desktop-chat', {
        method: 'POST', credentials: 'same-origin', cache: 'no-store', signal, redirect: 'error',
        headers: { 'Content-Type': 'application/json', 'x-mediflow-archive-generation': clientArchiveGeneration() },
        body: JSON.stringify({ ...body, request: code, tab: tab.current }),
    });
    function reset(value: string, closed = false) {
        const owner = live.current;
        live.current = null;
        confirmed.current = false;
        owner?.abort();
        setStep(current => closed ? onClose[current.phase] ?? { phase: 'closed' } : { phase: 'enter' });
        setApproved([]); setDoc(''); setPage(1); setCode(value.trim());
    }
    async function prepare() {
        if (live.current && !choice) return;
        const owner = live.current ?? new AbortController();
        live.current = owner;
        tab.current ||= crypto.randomUUID();
        const signal = AbortSignal.any([owner.signal, db.getSessionReadSignal()]);
        const close = () => { if (live.current === owner) reset('', true); };
        signal.addEventListener('abort', close, { once: true });
        setStep({ phase: 'loading' });
        try {
            let info = choice;
            if (!info) {
                const inspect = await post({ action: 'inspect', patient: patient.id }, signal);
                if (!inspect.ok) throw new Error();
                info = inspection.parse(await inspect.json());
                signal.throwIfAborted();
                if (['document', 'reviewed_visit', 'recorded_visit'].includes(info.operation)) return setStep({ phase: 'choose', info });
            }
            const epoch = await fetch('/api/patient-profile/selection-epoch', { signal, cache: 'no-store',
                headers: { 'x-mediflow-archive-generation': clientArchiveGeneration() } });
            if (!epoch.ok) throw new Error();
            const { selectionEpoch } = await epoch.json();
            const diagnoses = ['history', 'diagnoses'].includes(info.operation) && Array.isArray(patient.diagnoses)
                ? patient.diagnoses.map(d => ({ code: d.system === 'ICD-11' ? d.code : '', day: clinicalDayNumberInRome(d.date) })) : null;
            const stream = frames(await post({ action: 'preview', expectedEpoch: selectionEpoch, source: {
                patientId: patient.id, patientVersion: patient.version, diagnoses, approved, page: choice ? 0 : page - 1, documentId: doc || null,
            } }, signal));
            const preview = packet.parse((await stream.next()).value);
            const shown = clinicalProjection.parse(JSON.parse(preview.json));
            if (preview.requestId !== code || preview.operation !== info.operation || shown.operation !== info.operation
                || shown.returnType !== 'visit_note' || preview.recipient.host !== info.recipient.host) throw new Error();
            signal.throwIfAborted();
            const until = performance.now() + CONFIRMATION_MS;
            let timer: number;
            const tick = () => {
                if (confirmed.current || signal.aborted) return;
                const ms = until - performance.now();
                if (ms <= 0) return close();
                setStep({ phase: 'preview', preview, shown, seconds: Math.ceil(ms / 1000) });
                timer = window.setTimeout(tick, Math.min(ms, 1000));
            };
            tick();
            signal.addEventListener('abort', () => window.clearTimeout(timer), { once: true });
            for await (const message of stream) {
                signal.throwIfAborted();
                setStep({ phase: notification.parse(message), app: DESKTOP_CHANNELS[preview.recipient.host].label });
            }
        } catch {}
        close();
    }
    async function confirm() {
        const owner = live.current;
        if (step.phase !== 'preview' || !owner || confirmed.current) return;
        confirmed.current = true;
        setStep({ ...step, phase: 'confirming' });
        try {
            const response = await post({ action: 'confirm', digest: step.preview.sha256 }, owner.signal);
            if (!response.ok) throw new Error();
            const token = alias.parse((await response.json()).delivery);
            owner.signal.throwIfAborted();
            setStep(current => current.phase === 'confirming' ? { phase: 'delivery', code: token, app: DESKTOP_CHANNELS[current.preview.recipient.host].label } : current);
        } catch { owner.abort(); }
    }
    const invalid = !alias.safeParse(code).success;
    const review = 'preview' in step ? step : null;
    const info = review?.preview ?? choice;
    const canDeposit = (patient.identifierType ?? 'cf') === 'cf' && isValidItalianTaxCode(patient.taxCode);
    const disabled = invalid || (choice ? choice.operation === 'document' ? !doc : !approved.length
        : !resultsPage.safeParse(page).success);
    return <div ref={lifetime} className={styles.consent}>
        {info && <strong ref={paged ? null : showChatStep} tabIndex={-1} key={choice ? 'choose' : 'preview'}>
            {DESKTOP_SECTIONS[info.operation]} per {DESKTOP_CHANNELS[info.recipient.host].label}
        </strong>}
        {!canDeposit && <p>Senza un codice fiscale valido in scheda, le proposte non arrivano in «Da decidere».</p>}
        {['enter', 'closed', 'read_closed', 'choose'].includes(step.phase) && <>
            {step.phase === 'enter' && <p>Chiedi alla chat {paged ? '«Mostrami le terapie con MediFlow». Scegli il paziente solo qui.' : '«Apri la visita registrata con MediFlow».'}</p>}
            <label>Codice mostrato nella chat<input className="mf-input" value={code} autoComplete="off" spellCheck={false}
                onKeyDown={event => {
                    if (event.key !== 'Enter' || event.nativeEvent.isComposing) return;
                    event.preventDefault();
                    if (!disabled) void prepare();
                }}
                aria-invalid={!!code && invalid} onChange={event => reset(event.target.value)} /></label>
            {code && invalid && <p>Incolla solo il codice di 32 caratteri.</p>}
            {paged && !choice && <details><summary>Altre pagine</summary>
                <label>Pagina dei risultati<input className="mf-input" type="number" min={1} max={1001} value={page}
                    onChange={event => setPage(Number(event.target.value))} /></label>
            </details>}
            {choice?.operation === 'document' ? documents.length ? <label>Documento di riferimento<PrivacyBlur interactive><select {...tooltipProps("Scegli il riferimento da mostrare alla chat")} className="mf-input" value={doc}
                onChange={event => setDoc(event.target.value)}>
                <option value="">Scegli il documento</option>{documents.map(d => <option key={d.id} value={d.id}>{d.name}</option>)}</select></PrivacyBlur></label>
                : <p>Questa scheda non ha documenti da scegliere.</p>
            : choice && <fieldset><legend>{choice.operation === 'recorded_visit' ? 'Fatti dal testo rivisto' : 'Fatti raccolti in chat'}</legend>
                <p>Spunta solo i fatti verificati. Prima dell’invio vedrai cosa riceverà la chat.</p>
                {choice.segments.map((item, index) => item.kind === 'candidate'
                    ? <label key={index}><input {...tooltipProps("Includi questo fatto nell’anteprima")} type="checkbox" checked={approved.includes(index)}
                        onChange={event => setApproved(event.target.checked ? [...approved, index] : approved.filter(i => i !== index))} />
                        {describeFact(item.value)} · {describeDay(item.dayOffset)}</label>
                    : <p key={index}>Segmento escluso · {{ tangent: 'digressione', interruption: 'interruzione', phone_call: 'telefonata', third_party: 'altra persona' }[item.kind]}</p>)}
                <p>{approved.length} di {choice.segments.filter(s => s.kind === 'candidate').length} selezionati</p>
            </fieldset>}
            <Button {...tooltipProps("Verifica destinatario e dati prima dell’invio", "Invio")} variant="secondary" disabled={disabled} onClick={prepare}>Mostra anteprima</Button>
        </>}
        {review && <>
            <ul>{review.shown.facts.map(f => <li key={f.fact}>{describeFact(f.value)} · {describeDay(f.dayOffset)}</li>)}</ul>
            {review.shown.operation === 'document' ? <p>La chat riceverà solo il riferimento al documento. Testo e immagini restano qui.</p>
                : review.shown.coverage === 'partial' && <p>La fonte contiene dati ulteriori che la chat non riceverà.</p>}
            <details><summary>Controlla il contenuto prima dell’invio</summary><pre>{review.preview.json}</pre></details>
            {step.phase === 'preview' && <p>Tempo per autorizzare · <span role="timer">{step.seconds} s</span>. La scheda resta invariata.</p>}
            <Button {...tooltipProps("Consenti alla chat indicata di leggere solo questi dati")} disabled={step.phase === 'confirming'} onClick={confirm}>Autorizza questi dati per {DESKTOP_CHANNELS[review.preview.recipient.host].label}</Button>
        </>}
        <div role="status" tabIndex={-1} ref={!paged && step.phase === 'delivery' ? showChatStep : null}>
            {step.phase === 'delivery' ? <>Incolla questo codice di consegna nella stessa chat di {step.app} e lascia aperta la scheda.
            <code ref={delivery}>{step.code}</code></> : step.phase === 'read'
                ? <>{step.app} ha ricevuto i dati. {canDeposit ? 'Lascia aperta la scheda. Se la chat invia una proposta, la trovi in «Da decidere».' : 'Leggi la risposta nella chat.'}</> : messages[step.phase]}</div>
        {step.phase === 'deposited' && paged && <Link {...tooltipProps("Apri la proposta in Da decidere")} href="/da-decidere" className="mf-button-secondary">Rivedi la proposta</Link>}
        {step.phase === 'delivery' && <Button {...tooltipProps("Seleziona il codice da copiare nella stessa chat")} variant="secondary" onClick={() => {
            if (delivery.current) window.getSelection()?.selectAllChildren(delivery.current);
        }}>Seleziona il codice</Button>}
    </div>;
}
