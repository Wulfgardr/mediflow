'use client';

import { tooltipProps } from '@/lib/ui/tooltip';
import dynamic from 'next/dynamic';
import { useCallback, useRef, useState } from 'react';
import { db } from '@/lib/db';
import type { DossierPorts } from '@/lib/document-dossier-session';
import type { DocumentPassages } from './document-viewer-passages';

const DocumentViewer = dynamic(() => import('./document-viewer'), { loading: () => null });

type SourceTarget = Readonly<{ patientId: string; attachmentId: string; sourceSha256: string }>;
type Preview = { signal: AbortSignal; result?: { file: Blob; name: string } | { error: string } };

export function DossierSourceButton({ patientId, attachmentId, sourceSha256, fileName, mediaType, evidence, ports, label = 'Apri originale', disabled }: SourceTarget & {
    fileName?: string; mediaType?: string; evidence: DocumentPassages; ports?: DossierPorts; label?: string; disabled?: boolean;
}) {
    const [preview, setPreview] = useState<Preview | null>(null);
    const active = useRef<AbortController | null>(null);
    const lifetime = useCallback((element: HTMLButtonElement | null) => {
        if (element) return () => { active.current?.abort(); };
        return undefined;
    }, []);

    const close = () => { active.current?.abort(); setPreview(null); };
    const open = async () => {
        active.current?.abort();
        const controller = new AbortController();
        active.current = controller;
        const signal = AbortSignal.any([controller.signal, db.getSessionReadSignal()]);
        if (signal.aborted) return;
        const retire = () => setPreview(current => current?.signal === signal ? null : current);
        const pagehide = () => controller.abort();
        signal.addEventListener('abort', retire, { once: true });
        signal.addEventListener('abort', () => window.removeEventListener('pagehide', pagehide), { once: true });
        window.addEventListener('pagehide', pagehide, { once: true });
        setPreview({ signal });
        let bytes: Uint8Array | null | undefined;
        try {
            const { readDossierAcquisitionSource } = await import('@/lib/document-dossier-session');
            const sourcePorts = ports ?? (await import('@/lib/document-dossier-ports')).createDossierPorts();
            bytes = await readDossierAcquisitionSource(sourcePorts, { patientId, attachmentId, sourceSha256, signal });
            if (signal.aborted) return;
            if (!bytes) {
                setPreview({ signal, result: { error: 'Originale mancante o diverso dall’impronta registrata.' } });
                return;
            }
            const attachment = fileName ? null : (await sourcePorts.listAttachments(patientId, signal)).find(item => item.id === attachmentId);
            if (signal.aborted) return;
            const copy = Uint8Array.from(bytes);
            try {
                const file = new Blob([copy.buffer], { type: mediaType ?? attachment?.type });
                setPreview({ signal, result: { file, name: fileName ?? attachment?.name ?? 'Originale del documento' } });
            } finally { copy.fill(0); }
        } catch {
            if (!signal.aborted) setPreview({ signal, result: { error: 'Originale non leggibile. Riprova.' } });
        } finally { bytes?.fill(0); }
    };

    const current = preview && !preview.signal.aborted ? preview : null;
    const pending = current?.result && 'error' in current.result
        ? <p className="p-4" role="alert">{current.result.error}</p>
        : <p className="p-4" role="status">Verifica dell’originale…</p>;
    return <>
        <button {...tooltipProps("Apri la fonte del dato")} type="button" ref={lifetime} className="mf-button-secondary" disabled={disabled}
            onClick={event => { event.stopPropagation(); void open(); }}>{label}</button>
        {current ? current.result && 'file' in current.result
            ? <DocumentViewer file={current.result.file} fileName={current.result.name} onClose={close} signal={current.signal} evidence={evidence} />
            : <DocumentViewer fileName={fileName ?? 'Originale del documento'} pending={pending} onClose={close} signal={current.signal} evidence={evidence} /> : null}
    </>;
}
