'use client';
/* source/job identity gates all publications, including successful late jobs. */
import { tooltipProps } from '@/lib/ui/tooltip';
import { useEffect, useMemo, useRef, useState } from 'react';
import { ChevronLeft, ChevronRight } from 'lucide-react';
import { clearPreviewCanvas, PreviewError, previewFailure, type PreviewFailure } from './document-viewer-policy.ts';
import type { DocumentPreview } from './document-viewer-preview.ts';
import { renderPdfPreview } from './document-viewer-pdf';
import { renderRasterPreview } from './document-viewer-raster.ts';
import styles from './clinical-register.module.css';
import type { DocumentPassage } from './document-viewer-passages';

type CanvasPreview = Exclude<DocumentPreview, { kind: 'text' }>;
type Job = { source: CanvasPreview; page: number; attempt: number };
type Snapshot = { job: Job; state: 'ready' } | { job: Job; state: 'error'; error: PreviewFailure };

type CanvasProps = { source: CanvasPreview; signal: AbortSignal; fitWidth?: boolean;
    passages?: readonly DocumentPassage[]; initialPage?: number; selected?: DocumentPassage };

export default function DocumentPreviewCanvas(props: CanvasProps) {
    const { source, signal } = props;
    const [owner, setOwner] = useState(() => ({ source, signal, revision: 0 }));
    if (owner.source !== source || owner.signal !== signal) {
        // A new source owns page 1, retry state, canvas and jobs together. Reset
        // before commit, not in a passive effect that could first request page 2
        // of a one-page replacement. Never key by filename or document bytes.
        setOwner({ source, signal, revision: owner.revision + 1 });
        return null;
    }
    return <OwnedDocumentPreviewCanvas key={owner.revision} {...props} />;
}

function OwnedDocumentPreviewCanvas({ source, signal, fitWidth, selected, passages, initialPage }: CanvasProps) {
    const canvas = useRef<HTMLCanvasElement>(null);
    const scrollport = useRef<HTMLDivElement>(null);
    const active = useRef<AbortController | null>(null);
    const suggestedPage = source.kind === 'pdf' ? selected?.page ?? initialPage ?? 1 : 1;
    const [navigation, setNavigation] = useState({ selected, page: suggestedPage });
    if (navigation.selected !== selected) setNavigation({ selected, page: suggestedPage });
    const page = navigation.selected === selected ? navigation.page : suggestedPage;
    const [zoom, setZoom] = useState(100);
    const [attempt, setAttempt] = useState(0);
    const job = useMemo(() => ({ source, page, attempt, fitWidth }), [source, page, attempt, fitWidth]);
    const [snapshot, setSnapshot] = useState<Snapshot | null>(null);
    const [pageCount, setPageCount] = useState<{ source: CanvasPreview; count: number } | null>(null);
    const current = snapshot?.job === job ? snapshot : null;
    const status = current?.state ?? 'loading';
    const count = pageCount?.source === source ? pageCount.count : undefined;
    const isPdf = source.kind === 'pdf';
    // A page refused on its own still lets the reader move to the others.
    const navigable = status === 'ready' || (current?.state === 'error' && current.error.pages !== undefined);

    useEffect(() => {
        const target = canvas.current;
        if (!target) return;
        const controller = new AbortController();
        const abort = () => controller.abort(signal.reason);
        signal.addEventListener('abort', abort, { once: true });
        if (signal.aborted) abort();
        active.current = controller;
        clearPreviewCanvas(target);
        const work = source.kind === 'pdf'
            ? renderPdfPreview(source.bytes, page, target, controller.signal, job.fitWidth ? 'zoomable-pdf' : 'pdf')
            : renderRasterPreview(source, target, controller.signal).then(() => ({ pages: 1 }));
        void work.then((result) => {
            if (controller.signal.aborted) return;
            setPageCount({ source, count: result.pages });
            setSnapshot({ job, state: 'ready' });
        }).catch((error: unknown) => {
            if (controller.signal.aborted) return;
            const failure = previewFailure(error, isPdf ? 'invalid_pdf' : 'invalid_image');
            if (failure.pages !== undefined) setPageCount({ source, count: failure.pages });
            setSnapshot({ job, state: 'error', error: failure });
        });
        return () => {
            controller.abort();
            signal.removeEventListener('abort', abort);
            if (active.current === controller) active.current = null;
            clearPreviewCanvas(target);
        };
    }, [source, page, job, signal, isPdf]);

    const cancel = () => {
        active.current?.abort();
        if (canvas.current) clearPreviewCanvas(canvas.current);
        setSnapshot({ job, state: 'error', error: previewFailure(new PreviewError('cancelled')) });
    };
    const wide = isPdf && fitWidth;
    const movePage = (step: number) => {
        if (wide) {
            scrollport.current?.scrollTo({ top: 0, left: 0 });
            scrollport.current?.focus({ preventScroll: true });
        }
        setNavigation({ selected, page: page + step });
    };
    return (
        <section data-testid={isPdf ? 'document-preview-pdf' : 'document-preview-image'} data-state={status}
            className="absolute inset-0 flex min-h-0 flex-col" aria-busy={status === 'loading'}>
            {isPdf && <nav aria-label="Pagine PDF" className={wide ? styles.draftPdfTools : 'flex flex-wrap items-center justify-center gap-3 p-3'}>
                <button {...tooltipProps("Mostra la pagina precedente")} type="button" className={wide ? styles.control : 'mf-btn-secondary'} disabled={!navigable || page <= 1}
                    aria-label={wide ? 'Pagina precedente' : undefined}
                    onClick={() => movePage(-1)}>{wide ? <ChevronLeft size={16} aria-hidden /> : 'Pagina precedente'}</button>
                <span aria-live="polite" data-testid="document-preview-page-number">Pagina {page} di {count ?? '…'}</span>
                <button {...tooltipProps("Mostra la pagina successiva")} type="button" className={wide ? styles.control : 'mf-btn-secondary'} disabled={!navigable || !count || page >= count}
                    aria-label={wide ? 'Pagina successiva' : undefined}
                    onClick={() => movePage(1)}>{wide ? <ChevronRight size={16} aria-hidden /> : 'Pagina successiva'}</button>
                {wide ? <select {...tooltipProps("Adatta la pagina o scegli lo zoom")} className={styles.control} aria-label="Zoom PDF" value={zoom} onChange={event => setZoom(Number(event.target.value))}>
                    <option value={100}>Adatta</option>
                    {[125, 150, 200, 250, 300].map(value => <option key={value} value={value}>{value}%</option>)}
                </select> : null}
            </nav>}
            {status === 'loading' && <div className="p-3 text-center">
                <p role="status" data-testid="document-preview-loading">{isPdf ? 'Caricamento pagina PDF…' : 'Caricamento immagine…'}</p>
                <button {...tooltipProps("Ferma il caricamento dell’anteprima")} type="button" className="mf-btn-secondary mt-2" onClick={cancel}>Interrompi anteprima</button>
            </div>}
            {current?.state === 'error' && <div className="p-4 text-center">
                <p role="alert" data-testid="document-preview-error" data-error-code={current.error.code}>{current.error.message}</p>
                <button {...tooltipProps("Ricarica l’anteprima del documento")} type="button" className="mf-btn-secondary mt-3" onClick={() => setAttempt((value) => value + 1)}>Riprova anteprima</button>
            </div>}
            <div ref={scrollport} className="min-h-0 flex-1 overflow-auto p-2" tabIndex={0} aria-label={isPdf ? 'Pagina PDF' : 'Immagine locale'}>
                <div className="relative mx-auto" style={{ width: wide ? `${zoom}%` : 'max-content', maxWidth: wide ? undefined : '100%' }}>
                    <canvas ref={canvas} data-testid={isPdf ? 'document-preview-pdf-page' : 'document-preview-image-canvas'}
                        role="img" aria-label={isPdf ? `Anteprima grafica, pagina ${page}` : 'Anteprima grafica dell’immagine'}
                        style={{ display: status === 'ready' ? 'block' : 'none', width: wide ? '100%' : undefined, maxWidth: '100%', height: 'auto' }} />
                    {status === 'ready' ? passages?.filter(passage => passage.page === page).map((passage, index) =>
                        <div key={index} aria-hidden="true" data-testid="document-passage-highlight" data-field={passage.field}
                            data-selected={passage === selected}
                            ref={passage === selected ? element => { element?.scrollIntoView({ block: 'nearest', inline: 'nearest' }); } : undefined}
                            className="pointer-events-none absolute box-border"
                            style={{ left: `${passage.bounds.x * 100}%`, top: `${passage.bounds.y * 100}%`,
                                width: `${passage.bounds.width * 100}%`, height: `${passage.bounds.height * 100}%`,
                                outline: passage === selected ? '3px solid var(--lume-accent)' : '1px solid var(--lume-signal-warning)',
                                background: `color-mix(in srgb, ${passage === selected ? 'var(--lume-accent)' : 'var(--lume-signal-warning)'} 27%, transparent)`,
                                zIndex: passage === selected ? 1 : undefined }} />) : null}
                </div>
            </div>
            {isPdf && <p className="px-3 py-2 text-xs" style={{ color: 'var(--lume-ink-muted)' }}>
                Anteprima grafica locale, senza moduli o collegamenti attivi. Il tipo di carattere può differire dall’originale.
            </p>}
        </section>
    );
}
