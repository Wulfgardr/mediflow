'use client';

import { db, Attachment } from '@/lib/db';
import { Button } from '@/components/ui/button';
import { Eye, EyeOff, NotebookText } from 'lucide-react';
import { useEffect, useMemo, useState, type ComponentProps, type ReactNode } from 'react';
import { CollapsibleSection } from '@/components/kree8/collapsible-section';
import { ViewState } from '@/components/ui/view-state';
import sectionRecipe from '@/components/ink-section.module.css';
import { TimelineEntryCard, TimelineEntryData } from './timeline-entry-card';
import { useConfirm } from '@/components/ui/confirm-dialog';
import { useToast } from '@/components/ui/toast-provider';
import { LumeFilo } from '@/components/ui/lume-filo';
import { useRuntimeTwinDesign } from '@/components/runtime-twin-design';
import twin from './twin-diary.module.css';
import dynamic from 'next/dynamic';
import { useSheetDiaryReading } from './sheet-diary-reading';

const DocumentOriginal = dynamic(() => import('./document-upload').then(module => module.DocumentOriginal), { loading: () => null });

interface TimelineProps {
    entries: TimelineEntryData[] | undefined;
    documents?: { patientId: string; files: Attachment[] | undefined; refresh: () => void };
    patientDiary?: boolean;
    composer?: ReactNode;
    // Shared clinical history, named for the section that owns it.
    label?: string;
    emptyMessage?: string;
    section?: Omit<ComponentProps<typeof CollapsibleSection>, 'children' | 'headerAction'>;
    heading?: string;
    /* The last read of the entries failed; what is already shown stays. */
    readFailed?: boolean;
    onRetry?: () => void;
}

export default function Timeline({
    entries,
    documents,
    patientDiary = false,
    composer,
    label = 'Diario clinico del paziente',
    emptyMessage = 'Nessuna voce visibile nel diario clinico.',
    section,
    heading,
    readFailed = false,
    onRetry,
}: TimelineProps) {
    const { proposal } = useRuntimeTwinDesign();
    const reading = useSheetDiaryReading(section?.id) && patientDiary && !composer;
    const [showDeleted, setShowDeleted] = useState(false);
    const [viewingFile, setViewingFile] = useState<Attachment | null>(null);
    const files = useMemo(() => new Map(documents?.files?.map(file => [file.id, file])), [documents?.files]);
    const sessionSignal = db.getSessionReadSignal();
    useEffect(() => {
        const clear = () => setViewingFile(null);
        if (sessionSignal.aborted) clear();
        sessionSignal.addEventListener('abort', clear, { once: true });
        return () => sessionSignal.removeEventListener('abort', clear);
    }, [sessionSignal]);
    const [activeEntryId, setActiveEntryId] = useState<string | null>(null);
    const confirm = useConfirm();
    const { showToast } = useToast();

    const handleDelete = async (entry: TimelineEntryData) => {
        /* WUL-UIUX: motivazione obbligatoria raccolta in un dialogo
           accessibile e tematizzato, non piu con prompt() nativo. */
        const result = await confirm({
            title: `Eliminare la voce clinica «${entry.title}»?`,
            message: "La voce verrà spostata nel cestino. Indica la motivazione, richiesta per l'audit clinico.",
            tone: 'danger',
            confirmLabel: 'Elimina',
            requireReason: true,
            reasonLabel: 'Motivazione eliminazione',
            reasonPlaceholder: 'Es. errore di inserimento, duplicato...',
        });
        if (!result.confirmed || !result.reason) return;

        try {
            if (typeof entry.version !== 'number') {
                showToast('Versione voce clinica non disponibile. Ricarica la pagina e riprova.', 'error');
                return;
            }
            await db.entries.delete(entry.id, {
                version: entry.version,
                deletionReason: result.reason,
            });
            showToast('Voce spostata nel cestino.', 'success');
        } catch (error) {
            console.error('Delete failed', error);
            showToast("Errore nell'eliminazione della voce.", 'error');
        }
    };

    const handleRestore = async (entry: TimelineEntryData) => {
        const result = await confirm({
            title: 'Ripristina voce',
            message: 'Vuoi ripristinare questa voce clinica dal cestino?',
            confirmLabel: 'Ripristina',
        });
        if (!result.confirmed) return;

        try {
            if (typeof entry.version !== 'number') {
                showToast('Versione voce clinica non disponibile. Ricarica la pagina e riprova.', 'error');
                return;
            }
            await db.entries.update(entry.id, {
                deletedAt: null,
                deletionReason: null,
                version: entry.version,
            });
            showToast('Voce ripristinata.', 'success');
        } catch (error) {
            console.error('Restore failed', error);
            showToast('Errore nel ripristino della voce.', 'error');
        }
    };

    // Filter logic
    const visibleEntries = (entries ?? []).filter(entry => (showDeleted && !reading) || !entry.deletedAt);
    const resolvedActiveEntryId = visibleEntries.some((entry) => entry.id === activeEntryId)
        ? activeEntryId
        : visibleEntries[0]?.id;

    const auditToggle = patientDiary && proposal ? (
        <Button variant="text" className={twin.quietAction} aria-pressed={showDeleted} onClick={() => setShowDeleted(value => !value)}>
            {showDeleted ? <EyeOff size={16} aria-hidden /> : <Eye size={16} aria-hidden />}
            {showDeleted ? 'Nascondi voci eliminate' : 'Mostra voci eliminate'}
        </Button>
    ) : (
        <button
            onClick={() => setShowDeleted(!showDeleted)}
            className="mf-button-text"
        >
            {showDeleted ? <EyeOff className="w-3 h-3" /> : <Eye className="w-3 h-3" />}
            {showDeleted ? "Nascondi eliminati" : "Mostra cestino / audit"}
        </button>
    );

    const withHeader = (history: ReactNode) => {
        const content = <>{composer}{composer ? <div className={twin.previousEntries}>{auditToggle}{history}</div> : history}</>;
        return section
        ? reading
            ? <CollapsibleSection {...section} icon={section.icon ?? NotebookText} headerAction={<a href={`#${section.id}`} className={twin.fullDiaryLink}>Tutto il diario</a>}>{content}</CollapsibleSection>
            : <CollapsibleSection {...section} headerAction={composer ? undefined : auditToggle}>{content}</CollapsibleSection>
        : <>
            {heading ? <header className={sectionRecipe.header}><h4 className={sectionRecipe.heading}>{heading}</h4>{auditToggle}</header>
                : <div className="flex justify-end">{auditToggle}</div>}
            {content}
        </>;
    };

    const retry = onRetry ? { label: 'Riprova', onClick: onRetry } : undefined;
    if (entries === undefined) return withHeader(readFailed
        ? <ViewState state="error" title="Impossibile leggere il diario." action={retry} />
        : <ViewState state="loading" title="Diario in caricamento." />);
    const refreshFailed = readFailed ? <ViewState state="error" title="Impossibile aggiornare il diario." action={retry} /> : null;
    if (!visibleEntries.length) return withHeader(<>{refreshFailed}<ViewState state="empty" title={emptyMessage} /></>);

    return withHeader(<>
        {refreshFailed}
        <div className={patientDiary && proposal ? twin.patientDiary : "space-y-6"}>
            <div
                className={proposal ? `${twin.diary} ${reading ? twin.readingDiary : ''}` : 'relative ml-3 space-y-3 pb-8'}
                role="feed"
                aria-label={label}
            >
                {!proposal && <LumeFilo
                    variant="spina"
                    nodeCount={visibleEntries.length}
                    anchorSelector="[data-lume-timeline-node]"
                    className="absolute left-[-0.5px] w-px"
                />}
                {visibleEntries.map((entry, index) => (
                    <TimelineEntryCard
                        key={entry.id}
                        entry={entry}
                        patientDiary={patientDiary}
                        reading={reading}
                        active={entry.id === resolvedActiveEntryId}
                        position={index + 1}
                        setSize={visibleEntries.length}
                        onActivate={() => setActiveEntryId(entry.id)}
                        onDelete={reading ? undefined : handleDelete}
                        onRestore={reading ? undefined : handleRestore}
                        files={files} onViewAttachment={setViewingFile}
                    />
                ))}
            </div>

            {/* Document Viewer Modal */}
            {documents && viewingFile && files.get(viewingFile.id) === viewingFile && documents.patientId === viewingFile.patientId && (
                <DocumentOriginal patientId={documents.patientId} attachment={viewingFile} inline={false}
                    onRefreshList={() => { setViewingFile(null); documents.refresh(); }} onClose={() => setViewingFile(null)} />
            )}
        </div>
    </>);
}
