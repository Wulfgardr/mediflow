'use client';

import { useCallback, useRef, useState } from 'react';
import { Button } from './ui/button';
import { db, type Patient } from '@/lib/db';
import { clientArchiveGeneration } from '@/lib/security/client-auth-api';
import { clinicalProjection, recipient, visitSegment, type VisitSegment, type ClinicalProjection } from '@/packages/aip/src/desktop-chat-channel';
import { z } from 'zod';
import { describeFact, describeDay } from '@/lib/desktop-chat/fact-label';

const view = z.strictObject({ json: z.string().max(65536), sha256: z.string().regex(/^[a-f0-9]{64}$/u),
    recipient, operation: clinicalProjection.shape.operation, requestId: z.string() });
type Preview = z.infer<typeof view>;
const names: Record<ClinicalProjection['operation'], string> = { history: 'Storia clinica', diagnoses: 'Diagnosi',
    measurements: 'Misure ed esami', therapies: 'Terapie', checkups: 'Controlli', document: 'Documento', reviewed_visit: 'Visita rivista',
    recorded_visit: 'Visita registrata' };

export function DesktopChatConsent({ patient, documents, paged = true }: { patient: Patient; documents: readonly { id: string; name: string }[]; paged?: boolean }) {
    const [code, setCode] = useState('');
    const [page, setPage] = useState(1);
    const [doc, setDoc] = useState('');
    const [candidates, setCandidates] = useState<{ recorded: boolean; segments: VisitSegment[] } | null>(null);
    const [approved, setApproved] = useState<number[]>([]);
    const [preview, setPreview] = useState<Preview | null>(null);
    const [status, setStatus] = useState('');
    const shown = preview && clinicalProjection.parse(JSON.parse(preview.json));
    const live = useRef<AbortController | null>(null);
    const tab = useRef('');
    const lifetime = useCallback((element: HTMLDivElement | null) => {
        if (!element) return;
        const stop = () => live.current?.abort();
        window.addEventListener('pagehide', stop);
        return () => { window.removeEventListener('pagehide', stop); stop(); };
    }, []);
    const post = (body: object, signal: AbortSignal) => fetch('/api/agent-mandates/desktop-chat', {
        method: 'POST', credentials: 'same-origin', cache: 'no-store', signal,
        headers: { 'Content-Type': 'application/json', 'x-mediflow-archive-generation': clientArchiveGeneration() },
        body: JSON.stringify({ ...body, request: code, tab: tab.current }),
    });
    async function prepare() {
        live.current?.abort();
        const controller = new AbortController();
        live.current = controller;
        tab.current ||= crypto.randomUUID();
        const signal = AbortSignal.any([controller.signal, db.getSessionReadSignal()]);
        setPreview(null); setStatus('Preparazione in corso…');
        try {
            if (!candidates) {
                const inspect = await post({ action: 'inspect', patient: patient.id }, signal);
                if (!inspect.ok) throw new Error();
                const info = z.strictObject({ operation: clinicalProjection.shape.operation, segments: z.array(visitSegment).max(32) }).parse(await inspect.json());
                if (info.operation === 'reviewed_visit' || info.operation === 'recorded_visit') {
                    signal.throwIfAborted();
                    setCandidates({ recorded: info.operation === 'recorded_visit', segments: info.segments });
                    setStatus('Seleziona i fatti che hai verificato per questo paziente.'); return;
                }
            }
            const epoch = await fetch('/api/patient-profile/selection-epoch', { signal, cache: 'no-store',
                headers: { 'x-mediflow-archive-generation': clientArchiveGeneration() } });
            if (!epoch.ok) throw new Error();
            const { selectionEpoch } = await epoch.json();
            const diagnoses = Array.isArray(patient.diagnoses) ? patient.diagnoses.map(d => ({
                code: d.system === 'ICD-11' ? d.code : '', day: d.date ? Math.floor(new Date(d.date).getTime() / 86400000) : null,
            })) : null;
            const response = await post({ action: 'preview', expectedEpoch: selectionEpoch, source: {
                patientId: patient.id, patientVersion: patient.version, diagnoses, approved, page: page - 1, documentId: doc || null,
            } }, signal);
            if (!response.ok || !response.body) throw new Error();
            const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
            let line = '';
            while (!line.endsWith('\n')) {
                const { done, value } = await reader.read();
                if (done || line.length + value.length > 100000) throw new Error();
                line += value;
            }
            const result = view.parse(JSON.parse(line));
            if (result.requestId !== code || !clinicalProjection.safeParse(JSON.parse(result.json)).success) throw new Error();
            signal.throwIfAborted();
            setCandidates(null); setPreview(result); setStatus('');
            await reader.read();
        } catch { }
        if (live.current === controller) {
            controller.abort(); setPreview(null); setStatus('Richiesta chiusa o scaduta. Richiedi una nuova anteprima.');
        }
    }
    async function confirm() {
        const owner = live.current;
        if (!preview || !owner) return;
        try {
            const response = await post({ action: 'confirm', digest: preview.sha256 }, owner.signal);
            if (!response.ok) throw new Error();
            const { delivery } = await response.json();
            if (live.current === owner) {
                setPreview(null);
                setStatus('Incolla questo codice di consegna nella conversazione scelta e lascia aperta la scheda: ' + delivery);
            }
        } catch { if (live.current === owner) { owner.abort(); setPreview(null); setStatus('Consenso scaduto.'); } }
    }
    return <div ref={lifetime} className="space-y-2">
        {!preview && <>
        <label>Codice mostrato nella chat<input className="mf-input" value={code} autoComplete="off" maxLength={32}
            onChange={event => { live.current?.abort(); setPreview(null); setCandidates(null); setApproved([]); setStatus(''); setCode(event.target.value.trim()); }} /></label>
        {paged && <label>Pagina dei risultati<input className="mf-input" type="number" min={1} max={1001} value={page}
            onChange={event => { setPreview(null); live.current?.abort(); setPage(Number(event.target.value)); }} /></label>}
        {documents.length > 0 && <label>Fonte per le richieste di documento<select className="mf-input" value={doc}
            onChange={event => { setPreview(null); live.current?.abort(); setDoc(event.target.value); }}>
            <option value="">Scegli il documento</option>{documents.map(d => <option key={d.id} value={d.id}>{d.name}</option>)}</select></label>}
        {candidates && <fieldset><legend>{candidates.recorded ? 'Fatti dal testo rivisto' : 'Fatti raccolti in chat'}</legend>{candidates.segments.map((item, index) => item.kind === 'candidate'
            ? <label key={index} className="block"><input type="checkbox" checked={approved.includes(index)}
                onChange={event => setApproved(event.target.checked ? [...approved, index] : approved.filter(i => i !== index))} />
                {' '}{describeFact(item.value)} · {describeDay(item.dayOffset)}</label>
            : <p key={index}>Segmento escluso · {{ tangent: 'digressione', interruption: 'interruzione', phone_call: 'telefonata', third_party: 'altra persona' }[item.kind]}</p>)}</fieldset>}
        <Button variant="secondary" disabled={!/^[a-f0-9]{32}$/u.test(code) || (candidates !== null && !approved.length)} onClick={prepare}>Mostra anteprima</Button></>}
        {preview && shown && <><p>{names[preview.operation]} per {preview.recipient.host === 'claude_desktop' ? 'Claude Desktop' : 'Codex in ChatGPT'}</p>
            <ul>{shown.facts.map(f => <li key={f.fact}>{describeFact(f.value)} · {describeDay(f.dayOffset)}</li>)}</ul>
            <details><summary>Dati esatti inviati alla chat</summary><pre className="max-h-48 overflow-auto whitespace-pre-wrap break-all">{preview.json}</pre></details>
            {shown.coverage === 'partial' && <p>La fonte contiene dati ulteriori che la chat non riceverà.</p>}
            <Button onClick={confirm}>Autorizza questi dati</Button></>}
        <p role="status">{status}</p>
    </div>;
}
