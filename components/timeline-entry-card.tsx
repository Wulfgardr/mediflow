import { PatientEntryRevisions } from './patient-entry-revisions';
import { formatCalendarDate } from '@/lib/calendar-format';
import { useMemo } from 'react';
import { presentTinettiResult, scaleHistoryNotice } from '@/lib/scale-history';

import type { ClinicalEntry, Attachment } from '@/lib/db';
import { Trash2, AlertCircle, Undo, Paperclip, MoreHorizontal } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { PatientSheetMenu } from '@/components/patient-sheet-menu';
import { InkState } from '@/components/ui/ink-state';
import { PATIENT_DIARY_WORKFLOW_LABELS, patientDiaryMoment, patientDiarySource, patientDiaryWorkflowState, patientDiaryRegistration, readPatientDiaryMetadata } from '@/lib/patient-diary-metadata';
import { ClinicalRichTextContent } from '@/components/clinical-rich-text-content';
import { Disclosure } from '@/components/disclosure';
import PrivacyBlur from '@/components/privacy-blur';
import { usePrivacyOptional } from '@/components/privacy-provider';
import { LumeFilo } from '@/components/ui/lume-filo';
import { acquisitionSourceSchema } from '@/lib/dossier-acquisition-receipt';
import { acquisitionEvidence } from './dossier-acquisition-presentation';
import { DossierSourceButton } from './dossier-source-button';
/* a reading-led diary presentation uses the same entry and actions. */
import twin from './twin-diary.module.css';

export type TimelineEntryData = ClinicalEntry & { patientName?: string };

type EntryPresentation = {
    author?: string;
    draft: boolean;
    source: string;
    stateLabel: string;
};

const TYPE_LABELS: Record<string, string> = {
    'visit': 'Visita',
    'remote': 'Remoto',
    'note': 'Nota',
    'scale': 'Scala'
};

const PATIENT_TYPE_LABELS: Record<string, string> = {
    'phone': 'Telefonata',
    'exam': 'Esame',
    'hospitalization': 'Ricovero',
    'access': 'Accesso'
};

function firstMetadataText(metadata: unknown, keys: string[]): string | undefined {
    if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata)) return undefined;
    const record = metadata as Record<string, unknown>;
    for (const key of keys) {
        const value = record[key];
        if (typeof value === 'string' && value.trim()) return value.trim();
    }
    return undefined;
}

function acquiredDocument(link: unknown, patientId: string) {
    if (!link || typeof link !== 'object' || !('patientId' in link) || link.patientId !== patientId
        || !('attachmentId' in link) || typeof link.attachmentId !== 'string' || !link.attachmentId || !('source' in link)) return null;
    const source = acquisitionSourceSchema.safeParse(link.source);
    return source.success ? { attachmentId: link.attachmentId, sourceSha256: source.data.sourceSha256,
        evidence: acquisitionEvidence({ status: 'acquired', reason: 'record_created', source: source.data }) } : null;
}

function presentEntry(entry: TimelineEntryData, readableMetadata: unknown = entry.metadata): EntryPresentation & { stateKnown: boolean } {
    const workflowState = patientDiaryWorkflowState(entry.metadata);

    return {
        author: firstMetadataText(readableMetadata, ['authorName', 'author', 'signedBy']),
        draft: workflowState === 'draft',
        source: patientDiarySource(entry.metadata, entry.setting),
        stateLabel: entry.deletedAt ? 'Eliminata' : PATIENT_DIARY_WORKFLOW_LABELS[workflowState],
        stateKnown: !!entry.deletedAt || (workflowState !== 'unrecognized' && workflowState !== 'unreadable'),
    };
}

function sameCivilDay(left: Date | string | null | undefined, right: Date | string) {
    return Boolean(left) && new Date(left!).toDateString() === new Date(right).toDateString();
}

function EntryAttachments({ attachments, onView }: { attachments: Attachment[]; onView: (file: Attachment) => void }) {
    if (!attachments.length) return null;

    return (
        <div className="relative mt-4 pl-5">
            <LumeFilo variant="connettore" fill={100} className="absolute left-0 top-0 h-4 w-5" />
            <ul className="divide-y divide-[color:var(--lume-record-island-rule)] border-t border-[color:var(--lume-record-island-rule)]">
                {attachments.map(file => (
                    <li key={file.id}>
                        <button
                            type="button"
                            onClick={() => onView(file)}
                            className="flex min-h-11 w-full items-center gap-3 py-2 text-left text-[color:var(--lume-ink)] outline-none hover:underline focus-visible:shadow-[var(--lume-focus-ring)]"
                        >
                            <Paperclip className="h-4 w-4 shrink-0 text-[color:var(--lume-ink-muted)]" aria-hidden />
                            <span className="type-body min-w-0 flex-1 truncate"><PrivacyBlur>{file.name}</PrivacyBlur></span>
                            <span className="type-meta shrink-0 text-[color:var(--lume-ink-muted)]">Allegato</span>
                        </button>
                    </li>
                ))}
            </ul>
        </div>
    );
}

interface TimelineEntryCardProps {
    entry: TimelineEntryData;
    patientDiary?: boolean;
    reading?: boolean;
    active?: boolean;
    position?: number;
    setSize?: number;
    onActivate?: () => void;
    onDelete?: (entry: TimelineEntryData) => void;
    onRestore?: (entry: TimelineEntryData) => void;
    files?: ReadonlyMap<string, Attachment>;
    onViewAttachment?: (file: Attachment) => void;
}

export function TimelineEntryCard({
    entry,
    patientDiary = false,
    reading = false,
    active = false,
    position,
    setSize,
    onActivate,
    onDelete,
    onRestore,
    files, onViewAttachment,
}: TimelineEntryCardProps) {
    const isPrivacyMode = usePrivacyOptional()?.isPrivacyMode;
    const decision = entry.id.startsWith('dx1.');
    if (decision) onDelete = undefined;
    const isDeleted = !!entry.deletedAt;
    const diaryMetadata = patientDiary ? readPatientDiaryMetadata(entry.metadata) : null;
    const metadataUnreadable = diaryMetadata?.state === 'unreadable';
    const settingLabel = entry.setting === 'home' ? 'Assistenza domiciliare' : entry.setting === 'hospital' ? 'Ospedale' : entry.setting === 'ambulatory' ? 'Ambulatorio' : undefined;
    const typeLabel = decision ? 'Valutazione diagnostica' : TYPE_LABELS[entry.type] || (patientDiary ? PATIENT_TYPE_LABELS[entry.type] : undefined) || (entry.type === 'phone' ? 'Telefonata' : entry.type);
    const basePresentation = presentEntry(entry, diaryMetadata ? diaryMetadata.value : entry.metadata);
    const moment = patientDiaryMoment(entry.date, entry.metadata);
    const stateKnown = basePresentation.stateKnown;
    const presentation = { ...basePresentation,
        source: metadataUnreadable ? 'Non leggibile' : basePresentation.source,
    };
    const tinetti = entry.type === 'scale' ? presentTinettiResult(entry.metadata, entry.title) : null;
    const scaleNotice = entry.type === 'scale' && !tinetti ? scaleHistoryNotice(entry.metadata, entry.title) : null;
    const dossierLink = entry.metadata?.dossierAcquisition;
    const acquisition = useMemo(() => patientDiary ? acquiredDocument(dossierLink, entry.patientId) : null,
        [dossierLink, entry.patientId, patientDiary]);
    const attachments = entry.attachments;
    const unreadableAttachments = attachments != null && (!Array.isArray(attachments) || attachments.some(id => typeof id !== 'string'));
    const linked = unreadableAttachments || !attachments ? undefined : [...new Set(attachments)].flatMap(id => {
        const file = files?.get(id);
        return file && file.patientId === entry.patientId && id !== acquisition?.attachmentId ? [file] : [];
    });

    const menuLabel = isPrivacyMode ? 'Azioni voce clinica' : `Azioni voce ${tinetti?.title || entry.title || 'clinica'}`;
    const prose = <>
        {patientDiary && entry.title && !(reading && entry.title.trim().toLocaleLowerCase('it-IT') === typeLabel.toLocaleLowerCase('it-IT')) ? <h4 className={twin.entryTitle}><PrivacyBlur>{entry.title}</PrivacyBlur></h4> : null}
        <div className={reading ? twin.readingText : undefined} style={{ color: presentation.draft ? 'var(--lume-ink-muted)' : 'var(--lume-ink)' }}>
            <PrivacyBlur>
                <ClinicalRichTextContent content={entry.content} className="prose prose-sm max-w-none prose-p:leading-relaxed dark:prose-invert" />
            </PrivacyBlur>
        </div>
    </>;

    return (
        <article
            className={`group relative pl-8 outline-none ${twin.entry} ${patientDiary ? twin.patientEntry : ''} ${isDeleted ? 'opacity-60 grayscale' : ''}`}
            data-active={active ? 'true' : 'false'}
            data-lume-entry-state={presentation.draft ? 'draft' : 'settled'}
            aria-current={active ? 'true' : undefined}
            aria-posinset={position}
            aria-setsize={setSize}
            tabIndex={0}
            onClick={onActivate}
            onFocus={onActivate}
        >
            {patientDiary ? <time className={twin.margin} dateTime={moment.dateTime}>
                <span>{formatCalendarDate(moment.day, reading ? (moment.day.getFullYear() === new Date().getFullYear() ? 'dd/MM' : 'dd/MM/yyyy') : 'dd MMM yyyy')}</span>
                {moment.timed ? <span>{formatCalendarDate(moment.day, 'HH:mm')}</span> : null}
            </time> : null}

            <div className={`rounded-[var(--lume-radius-card)] p-5 group-focus-visible:shadow-[var(--lume-focus-ring)] ${isDeleted ? 'border border-[color:var(--lume-signal-critical)] bg-[color:var(--lume-surface-field)]' : 'bg-[color:var(--lume-surface-field)]'}`}>
                <div className={`flex justify-between items-start mb-3 ${twin.header}`}>
                    <div className="flex items-center gap-2">
                        <div className={twin.identity}>
                            <span className="type-strong block" style={{ color: isDeleted ? 'var(--lume-signal-critical)' : 'var(--lume-ink)' }}>
                                {typeLabel}{reading && presentation.author ? <span className={twin.readingAuthor}> · <PrivacyBlur>{presentation.author}</PrivacyBlur></span> : null}
                                {entry.patientName && <span className="ml-1 font-normal" style={{ color: 'var(--lume-ink-muted)' }}> - <PrivacyBlur>{entry.patientName}</PrivacyBlur></span>}
                            </span>
                            <div className="lume-registro mt-1 flex flex-wrap items-center gap-2 text-xs" style={{ color: 'var(--lume-ink-muted)' }}>
                                {!patientDiary ? <span className="font-semibold">
                                    {presentation.stateLabel}
                                </span> : null}
                                {!patientDiary ? <span className="lume-registro">{formatCalendarDate(moment.day, moment.timed ? 'dd MMMM yyyy HH:mm' : 'dd MMMM yyyy')}</span> : null}
                                {patientDiary && !reading ? <span>{settingLabel ?? 'Luogo non registrato'}</span> : null}
                                {reading && settingLabel ? <span>{settingLabel}</span> : null}
                                {!patientDiary || (presentation.source !== settingLabel && presentation.source !== 'Diario locale') ? <span>{!patientDiary ? '' : 'Fonte: '}<PrivacyBlur>{presentation.source}</PrivacyBlur></span> : null}
                                {presentation.author && !patientDiary ? <span>Autore: <PrivacyBlur>{presentation.author}</PrivacyBlur></span> : null}
                            </div>
                        </div>
                    </div>

                    {patientDiary ? <div className="shrink-0">
                        {isDeleted ? onRestore && <Button variant="text" onClick={() => onRestore(entry)} aria-label="Ripristina voce clinica"><Undo size={16} aria-hidden />Ripristina</Button>
                            : onDelete && <PatientSheetMenu label={menuLabel}
                                trigger={props => <Button {...props} variant="icon" aria-label={menuLabel}><MoreHorizontal size={16} aria-hidden /></Button>}>
                                <button type="button" role="menuitem" onClick={() => onDelete(entry)}>Elimina voce clinica con motivazione</button>
                            </PatientSheetMenu>}
                    </div> : <>
                    <div className="flex items-center gap-2">
                        {isDeleted ? (
                            onRestore && <Button variant="icon" onClick={() => onRestore(entry)} title="Ripristina" aria-label="Ripristina voce clinica">
                                <Undo size={16} aria-hidden />
                            </Button>
                        ) : (
                            onDelete && <Button variant="icon" onClick={() => onDelete(entry)} title="Elimina con motivazione" aria-label="Elimina voce clinica con motivazione">
                                <Trash2 size={16} aria-hidden />
                            </Button>
                        )}
                    </div>
                    </>}

                </div>

                {isDeleted && (
                    <div className="mf-alert mf-alert-critical mb-3 text-xs">
                        <div className="flex items-start gap-2">
                            <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" />
                            <div>
                                <span className="font-semibold">ELIMINATO: </span>
                                <span className="italic"><PrivacyBlur>{entry.deletionReason}</PrivacyBlur></span>
                                <div className="text-xs opacity-70 mt-0.5">
                                    {entry.deletedAt && <span className="lume-registro">{formatCalendarDate(new Date(entry.deletedAt), 'dd/MM/yyyy HH:mm')}</span>}
                                </div>
                            </div>
                        </div>
                    </div>
                )}

                {tinetti ? <>
                    <h4 className="font-semibold"><PrivacyBlur>{tinetti.title}</PrivacyBlur></h4>
                    <p className="text-lg font-semibold">Punteggio <PrivacyBlur>{tinetti.score}</PrivacyBlur></p>
                    {tinetti.interpretation && <p><PrivacyBlur>{tinetti.interpretation}</PrivacyBlur></p>}
                    <p className="text-sm">{tinetti.notice}</p>
                    <Disclosure title="Dettagli della valutazione" className="mt-3">
                        {tinetti.source && <p data-testid="scale-provenance-notice">Fonte: {tinetti.source}</p>}
                        {tinetti.version && !entry.content.includes(tinetti.version) && <p>{tinetti.version}</p>}
                        <PrivacyBlur><ClinicalRichTextContent content={entry.content} /></PrivacyBlur>
                    </Disclosure>
                </> : patientDiary && !reading && !isDeleted && !decision && entry.type !== 'scale'
                    ? <PatientEntryRevisions key={entry.id} entry={entry}>{prose}</PatientEntryRevisions> : prose}

                {patientDiary ? <div className={twin.registration}>
                    {stateKnown ? <InkState state={presentation.draft ? 'fresh' : 'dry'}><PrivacyBlur>{presentation.stateLabel === 'Registrata' ? patientDiaryRegistration(reading && sameCivilDay(entry.createdAt, entry.date) ? { recordedBy: entry.recordedBy } : entry) : `${presentation.stateLabel}${presentation.author ? ` da ${presentation.author}` : ''}`}</PrivacyBlur></InkState> : <span>{presentation.stateLabel}{presentation.author ? <> · Autore: <PrivacyBlur>{presentation.author}</PrivacyBlur></> : ''}</span>}
                </div> : null}

                {metadataUnreadable ? <p className={twin.metadataNotice} role="status">Metadati della voce non leggibili. Autore, fonte e stato non verificabili.</p> : null}
                {acquisition && !isDeleted ? <div className="mt-3">
                    <DossierSourceButton key={`${entry.id}:${acquisition.attachmentId}:${acquisition.sourceSha256}`} patientId={entry.patientId}
                        attachmentId={acquisition.attachmentId} sourceSha256={acquisition.sourceSha256}
                        evidence={acquisition.evidence} label="Acquisita dal documento" />
                </div> : null}

                {unreadableAttachments && !isDeleted ? <p className={twin.metadataNotice} role="status">Elenco degli allegati non leggibile.</p> : null}
                {linked && !isDeleted && onViewAttachment && (
                    <EntryAttachments attachments={linked} onView={onViewAttachment} />
                )}

                {scaleNotice && (
                    <p className="mt-3 text-xs text-[color:var(--lume-ink-muted)]" data-testid="scale-provenance-notice">
                        {scaleNotice}
                    </p>
                )}

                {!tinetti && entry.metadata?.score !== undefined && (
                    <div className="mf-alert mf-alert-info mt-3">
                        <div className="flex items-center justify-between gap-3">
                            <div>
                                <p className="type-strong"><PrivacyBlur>{entry.metadata.title as string}</PrivacyBlur></p>
                                <div className="text-sm font-medium">
                                    <PrivacyBlur>{entry.metadata.interpretation as string}</PrivacyBlur>
                                </div>
                            </div>
                            <div className="text-lg font-semibold">
                                <PrivacyBlur>{entry.metadata.score as number}</PrivacyBlur>
                            </div>
                        </div>
                    </div>
                )}
            </div>
        </article>
    );
}
