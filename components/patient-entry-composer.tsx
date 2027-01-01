'use client';

import { tooltipProps } from '@/lib/ui/tooltip';

import { patientDisplayName } from '@/lib/patient-identity';
import { entryTime, restoreEntryDraftDate, type EntryLocalDraft } from '@/lib/entry-local-draft';
import { useEntryLocalDraft } from '@/hooks/use-entry-local-draft';
import { formatVisitDraftAsClinicalHtml, seedDraft } from '@/components/entry-surface/seed';
import { useCallback, useImperativeHandle, useMemo, useReducer, useRef, useState, type ReactNode, type Ref } from 'react';
import Link from 'next/link';
import { useParams } from 'next/navigation';
import { useDropzone } from 'react-dropzone';
import { v4 as uuidv4 } from 'uuid';
import { AlertTriangle, CheckCircle2, ChevronDown, ClipboardList, FileCheck2, FileText, Loader2, Paperclip, Pause, Play, RotateCcw, Save, Square, Stethoscope, Video, Wand2, X } from 'lucide-react';

import { InkState } from '@/components/ui/ink-state';
import { ClinicalRichTextEditor, type ClinicalEditorFocus, type ClinicalSelectionExcerpt } from '@/components/clinical-rich-text-editor';
import { PatientSheetSources, type SheetSourceSelection } from '@/components/patient-sheet-sources';
import { ClinicalRichTextContent } from '@/components/clinical-rich-text-content';
import { AttachmentCollectionChangedError, AttachmentCollectionView, uploadFilesOnce } from '@/lib/attachment-collection-client';
import { db, type Attachment, type ClinicalEntry, type Therapy } from '@/lib/db';
import { isEncryptedFieldValue, isLockedDataPlaceholder, LOCKED_DATA_PLACEHOLDER } from '@/lib/locked-field-guard';
import { clinicalRichTextToPlainText, isClinicalRichTextBlank, sanitizeClinicalRichTextHtml } from '@/lib/clinical-rich-text';
import { notifyDbChange, useLiveQueryState } from '@/lib/live-query';
import { cn } from '@/lib/utils';
import { LEGACY_REVISION_MESSAGE } from '@/lib/diary-revision-envelope';
import { useToast } from '@/components/ui/toast-provider';
import { useConfirm } from '@/components/ui/confirm-dialog';
import type { VisitMedicationCandidate, VisitSessionEvent, VisitSessionState } from '@/lib/visit-transcript-draft';
/* WUL-676: one clinical form, with a prototype presentation. */
import { useRuntimeTwinDesign, useRuntimeTwinPendingForm } from '@/components/runtime-twin-design';
import PrivacyBlur from '@/components/privacy-blur';
import { LocalVoiceRecorderPanel } from '@/components/local-voice-recorder';
import composerStyles from './patient-entry-composer.module.css';
import { DraftElements, ReviewElements, itemDetail, useSurfaceChips } from '@/components/entry-surface/draft-elements';
import type { FinderKind } from '@/components/entry-surface/finder-kinds';
import surfaceStyles from '@/components/entry-surface/entry-surface.module.css';
import { loadClinicalEntryCatalog } from '@/lib/entry-surface/catalog-index-store';
import { buildLocalVoiceVocabulary } from '@/lib/local-voice/clinical-vocabulary';
import { ITEM_DESTINATION, ITEM_TAG, draftItemsEditState, draftItemsReducer, includedItems, itemCode, toVisitDraft, visitDraftItems, existingRecordsOf, type DraftItemsAction, type DraftItemsState } from '@/lib/entry-surface/draft-items';
import { changedVaccinationFollowUps, derivedCheckupId, deriveVaccinationCheckups, draftVaccinations, formatItalianCalendarDate, scanVaccinationLines, unreadableVaccinationMessage, vaccinationCheckupDateIso, vaccinationCheckupNote } from '@/lib/vaccination-line';
import { unregisteredChanges, type RegisteredVisit } from '@/lib/entry-surface/unregistered-changes';
import { runVisitCommit, type PreparedVisitCommit } from '@/lib/entry-surface/visit-commit-flow';
import { sendVisitCommit } from '@/lib/visit-commit-client';
import { patientDocumentScope } from '@/lib/patient-document-create-client';
import type { VisitReceipt } from '@/lib/visit-commit-contract';

/* WUL-420 */
const reportedMedication: Record<VisitMedicationCandidate['therapyState'], string> = {
    active: 'Assunzione da confermare',
    inactive: 'Sospensione o mancata assunzione',
    transition: 'Modifica da confermare',
    uncertain: 'Assunzione da verificare',
};

const VISIT_DRAFT_PLACEHOLDER = [
    'S: motivo della visita, sintomi riferiti, contesto funzionale',
    'O: parametri, esame obiettivo, elementi documentali',
    'A: valutazione clinica da rivedere',
    'P: piano, follow-up, indicazioni condivise',
].join('\n');

/* WUL-420 */
function formatEntryDate(value: Date | string | number | null | undefined): string {
    if (!value) return 'data non disponibile';
    const date = value instanceof Date ? value : new Date(value);
    if (Number.isNaN(date.getTime())) return 'data non disponibile';
    return new Intl.DateTimeFormat('it-IT', {
        day: '2-digit',
        month: 'short',
        year: 'numeric',
    }).format(date);
}

/* WUL-421 */
type VisitSessionUiState = VisitSessionState | 'processing' | 'processed';

const NO_ELEMENTS: DraftItemsState = { items: [], dismissed: [] };
const ENTRY_TITLES: Record<EntryLocalDraft['type'], string> = {
    per_atti: 'Valutazione per atti',
    visit: 'Visita ambulatoriale',
    remote: 'Contatto remoto',
    note: 'Nota clinica',
};
type CommitFailure = 'conflict' | 'rejected' | 'uncertain';
function checkupsFor(entryId: string, followUps: ReturnType<typeof deriveVaccinationCheckups>) {
    return followUps.map((item, index) => ({ ...item, id: derivedCheckupId(entryId, index) }));
}

export function PatientEntryComposer({ focusRef, seed = '', initialFinder, chat, onDiscarded, onReady, sheetSource, sheetEntries }: { focusRef?: Ref<ClinicalEditorFocus>; seed?: string; initialFinder?: FinderKind; chat?: ReactNode; onDiscarded?: () => void; onReady?: () => void; sheetSource?: SheetSourceSelection; sheetEntries?: ClinicalEntry[] }) {
    const params = useParams();
    const { showToast } = useToast();
    const confirm = useConfirm();
    const { pendingVoice } = useRuntimeTwinDesign();
    const id = params.id as string;

    const defaultDate = new Date(Math.floor(Date.now() / 60000) * 60000).toISOString();

    const [type, setType] = useState<EntryLocalDraft['type']>('visit');
    const [seeded, setSeeded] = useState(seed);
    const [content, setContent] = useState(() => seedDraft(seed).content);
    const [setting, setSetting] = useState<'ambulatory' | 'home'>('ambulatory');
    const [entryDate, setEntryDate] = useState(defaultDate);
    const { localTime, invalidTime, instant } = entryTime(entryDate);
    const [editState, setEditState] = useState<EntryLocalDraft['editState']>(() => seedDraft(seed).editState);
    const [dateSource, setDateSource] = useState<EntryLocalDraft['dateSource']>('default');
    const [files, setFiles] = useState<File[]>([]);
    // Files the server already stored in an earlier attempt of this entry: a retry reuses their ids.
    const confirmedUploads = useRef(new Map<File, string>());
    const uploadedNames = useRef(new Map<string, string>());
    const [uploadProgress, setUploadProgress] = useState('');
    const isSubmitting = Boolean(uploadProgress);
    const busy = useRef(false);
    const exclusively = async (work: () => Promise<void>) => {
        if (busy.current) return;
        busy.current = true;
        try { await work(); } finally { busy.current = false; setUploadProgress(''); }
    };
    /* WUL-420 */
    const draftRevision = useRef(0);
    const [dictatedDraft, setDictatedDraft] = useState('');
    const [isDictatedDraftReviewed, setIsDictatedDraftReviewed] = useState(false);
    /* WUL-421 */
    const [visitSessionState, setVisitSessionState] = useState<VisitSessionUiState>('idle');
    const [visitSessionStartedAt, setVisitSessionStartedAt] = useState<number | null>(null);
    const [visitSessionEvents, setVisitSessionEvents] = useState<VisitSessionEvent[]>([]);
    const [visitDraftError, setVisitDraftError] = useState('');
    const [visitMedicationCandidates, setVisitMedicationCandidates] = useState<VisitMedicationCandidate[]>([]);
    const editorFocus = useRef<ClinicalEditorFocus>(null);
    const [elements, dispatchElements] = useReducer(draftItemsReducer, NO_ELEMENTS);
    const editElements = useCallback((action: DraftItemsAction) => {
        setEditState(current => draftItemsEditState(current, action));
        dispatchElements(action);
    }, []);
    const [sourceExcerpt, setSourceExcerpt] = useState<ClinicalSelectionExcerpt | null>(null);
    const preparedCommit = useRef<PreparedVisitCommit | null>(null);
    const [commitFailure, setCommitFailure] = useState<CommitFailure | null>(null);
    const [receipt, setReceipt] = useState<{ items: { id: string }[]; read: ReadonlySet<string>; checkups: ReturnType<typeof checkupsFor> } | null>(null);
    const focusedOnOpen = useRef(false);
    const focusEditorOnOpen = useCallback((form: HTMLFormElement | null) => {
        if (!form || focusedOnOpen.current) return;
        focusedOnOpen.current = true;
        if (!form.contains(document.activeElement)) editorFocus.current?.resume();
        onReady?.();
    }, [onReady]);
    const reviewHeading = useRef<HTMLHeadingElement>(null);
    const focusReviewHeading = useCallback((heading: HTMLHeadingElement | null) => {
        reviewHeading.current = heading;
        heading?.focus();
    }, []);
    const [reviewing, setReviewing] = useState(false);
    useImperativeHandle(focusRef, () => ({
        resume() {
            if (reviewing) reviewHeading.current?.focus();
            else editorFocus.current?.resume();
        },
    }), [reviewing]);
    const [savedId, setSavedId] = useState<string | null>(null);
    const [registered, setRegistered] = useState<ClinicalEntry | null>(null);
    const [alreadyRegistered, setAlreadyRegistered] = useState<RegisteredVisit | null>(null);
    const [correctionError, setCorrectionError] = useState('');
    const [readbackFailed, setReadbackFailed] = useState(false);
    const [writeFailed, setWriteFailed] = useState<false | 'uncertain' | 'absent' | 'unread' | 'storage'>(false);
    const [entryAttempt, setEntryAttempt] = useState<string>();
    const hasSessionContent = files.length > 0 || visitSessionEvents.length > 0;
    const mayResumeReview = reviewing && !hasSessionContent;
    const draftValue = useMemo<EntryLocalDraft>(() => ({ editState, dateSource, type, content, setting, entryDate, dictatedDraft,
        sheetStep: mayResumeReview ? 'review' : undefined, entryAttempt,
        ...((elements.items.length || elements.dismissed.length) ? { items: elements.items, dismissed: elements.dismissed } : {}) }),
        [editState, dateSource, type, content, setting, entryDate, dictatedDraft, mayResumeReview, entryAttempt, elements]);
    const localDraft = useEntryLocalDraft(id, draftValue, draft => {
        setType(draft.type); setContent(draft.content); setSetting(draft.setting);
        setEditState('dirty'); setDateSource(draft.dateSource);
        const date = restoreEntryDraftDate(draft, defaultDate);
        setEntryDate(date); draftRevision.current++; setDictatedDraft(draft.dictatedDraft); setIsDictatedDraftReviewed(false);
        if (draft.entryAttempt && /^[a-f0-9-]{36}$/iu.test(draft.entryAttempt)) {
            setEntryAttempt(draft.entryAttempt);
            setWriteFailed('uncertain');
        }
        if (entryTime(date).instant && draft.sheetStep === 'review' && !isClinicalRichTextBlank(draft.content)) setReviewing(true);
        dispatchElements({ type: 'restore', state: { items: draft.items ?? [], dismissed: draft.dismissed ?? [] } });
    });
    if (localDraft.state === 'loading' && seed !== seeded) {
        setSeeded(seed);
        setContent(seedDraft(seed).content);
        setEditState(seedDraft(seed).editState);
    }
    const readSavedEntry = async (entryId: string) => {
        const entries = await db.entries.query({ patientId: id, entryId }).toArray({ rejectAuthUnavailable: true });
        return entries.find(value => value.id === entryId && value.patientId === id && !value.deletedAt);
    };
    const notifyCommit = () => {
        for (const table of ['entries', 'patients', 'therapies', 'prosthetic_prescriptions', 'checkups'] as const) notifyDbChange(table);
    };
    const draftPortals = () => includedItems(elements.items).flatMap(({ id, portal }) => portal ? [{ ...portal, itemId: id }] : []);
    const clearAfterCommit = () => localDraft.clear().catch(() => showToast({ tone: 'warning', title: 'Voce registrata', description: 'La copia della bozza non è stata rimossa. Non registrarla di nuovo.' }));
    const committedReceipt = useRef<VisitReceipt | undefined>(undefined);
    const showRegistered = async (entry: ClinicalEntry) => {
        const items = committedReceipt.current?.items.filter(item => item.kind !== 'checkup') ?? [];
        const checkups = checkupsFor(entry.id, deriveVaccinationCheckups(entry.content));
        const read = new Set<string>();
        if (items.length) {
            const [profile, therapies, devices] = await Promise.all([db.patients.get(id),
                db.therapies.query({ patientId: id }).toArray({ rejectAuthUnavailable: true }),
                items.some(item => item.kind === 'prosthetic') ? db.prostheticPrescriptions.query({ patientId: id }).toArray({ rejectAuthUnavailable: true }) : []]);
            for (const item of [...profile?.diagnoses ?? [], ...profile?.exemptionDetails ?? [], ...therapies, ...devices]) {
                if (item.id && item.sourceEntryId === entry.id) read.add(item.id);
            }
        }
        if (checkups.length) {
            const saved = await db.checkups.query({ patientId: id }).toArray({ rejectAuthUnavailable: true }).catch(() => []);
            for (const item of checkups) {
                if (saved.some(row => row.id === item.id && row.patientId === id && row.status === 'pending' && row.title === item.title
                    && new Date(row.date).getTime() === Date.parse(vaccinationCheckupDateIso(item.followUpDate))
                    && row.notes === vaccinationCheckupNote(entry.date, item.dose))) read.add(item.id);
            }
        }
        if (items.length || checkups.length) setReceipt({ items: [...items, ...checkups], read, checkups });
        setRegistered(entry);
    };
    const readBack = async (entryId: string) => {
        setReadbackFailed(false);
        try {
            const entry = await readSavedEntry(entryId);
            if (!entry) throw new Error('Entry reread unavailable');
            await showRegistered(entry);
        } catch {
            setReadbackFailed(true);
        }
    };
    const closeRegistered = async (entry: ClinicalEntry) => {
        setAlreadyRegistered(null);
        setSavedId(entry.id);
        await showRegistered(entry);
        await clearAfterCommit();
    };
    const verifyAttempt = async (entryId: string): Promise<'registered' | 'absent' | 'unread'> => {
        try {
            const entry = await readSavedEntry(entryId);
            if (!entry) return 'absent';
            notifyCommit();
            setWriteFailed(false);
            const textPending = sanitizeClinicalRichTextHtml(entry.content) !== sanitizeClinicalRichTextHtml(content);
            const pending = unregisteredChanges(entry, { type, setting, date: dateSource === 'user' ? entryDate : null,
                items: visitDraftItems(elements.items), portals: type === 'note' ? [] : draftPortals(),
                files: files.map(file => ({ id: confirmedUploads.current.get(file), name: file.name })), uploads: uploadedNames.current, documents: attachmentsRead.data });
            if (textPending || pending.length) setAlreadyRegistered({ entry, pending, textPending });
            else await closeRegistered(entry);
            return 'registered';
        } catch {
            return 'unread';
        }
    };
    const discardChanges = async (entry: ClinicalEntry) => {
        const { confirmed } = await confirm({ title: 'Scartare le modifiche?', message: 'Le modifiche non registrate andranno perse.',
            confirmLabel: 'Scarta le modifiche', cancelLabel: 'Annulla', tone: 'danger' });
        if (confirmed) await closeRegistered(entry);
    };
    const registerCorrection = async (visit: RegisteredVisit) => {
        const { entry } = visit;
        setUploadProgress('Correzione della voce…');
        setCorrectionError('');
        const unconfirmed = 'Correzione non confermata. Controlla il testo in scheda e riprova.';
        let failure = '';
        try {
            if (typeof entry.version !== 'number') throw new Error('Entry version unavailable');
            await db.correctDiaryEntry(entry, { version: entry.version, content: sanitizeClinicalRichTextHtml(content) }, db.getSessionReadSignal());
        } catch (error) {
            failure = error instanceof Error && error.message === LEGACY_REVISION_MESSAGE ? LEGACY_REVISION_MESSAGE : unconfirmed;
        }
        const outcome = await verifyAttempt(entry.id);
        if (outcome === 'absent') {
            setAlreadyRegistered({ ...visit, missing: true });
            failure = '';
        }
        if (outcome === 'unread') failure ||= unconfirmed;
        setCorrectionError(failure);
    };
    const openReview = () => {
        if (!entryAttempt) setWriteFailed(false);
        setReviewing(true);
    };
    const resumeEditor = () => {
        setAlreadyRegistered(null);
        setCorrectionError('');
        setReviewing(false);
        requestAnimationFrame(() => editorFocus.current?.resume());
    };
    const holdForVoice = useRef<() => boolean>(null);
    const dictationField = useRef<HTMLTextAreaElement>(null);
    const hasDictatedDraft = dictatedDraft.trim().length > 0;
    const holdForPendingText = () => {
        const voice = holdForVoice.current?.();
        if (!voice && !hasDictatedDraft) return false;
        setReviewing(false);
        if (!voice) showToast({ tone: 'warning', title: 'Trascrizione non inserita', description: 'Inserisci nel resoconto il testo di «Bozza o trascrizione» oppure cancellalo.' });
        requestAnimationFrame(() => {
            if (voice) { holdForVoice.current?.(); return; }
            const session = dictationField.current?.closest('details');
            if (session) session.open = true;
            dictationField.current?.focus();
        });
        return true;
    };
    const hasUnsavedChanges = localDraft.hasDraft || hasSessionContent;
    useRuntimeTwinPendingForm(!savedId && (isSubmitting || hasSessionContent || (localDraft.hasDraft && !localDraft.saved)), localDraft.clear);
    const discardDraft = async () => {
        if (holdForVoice.current?.()) return;
        const answer = await confirm({ title: 'Svuotare la bozza?',
            message: entryAttempt ? 'Registrazione precedente non confermata: controlla il diario prima di scrivere di nuovo la voce.' : 'Testo ed elementi non registrati andranno persi.',
            confirmLabel: 'Svuota la bozza', cancelLabel: 'Continua la compilazione', tone: 'danger' });
        if (!answer.confirmed) return;
        try {
            await localDraft.clear();
        } catch {
            showToast({ tone: 'error', title: 'Bozza non eliminata. La compilazione resta aperta.' });
            return;
        }
        onDiscarded?.();
    };
    const patientRead = useLiveQueryState(() => db.patients.get(id), [id], undefined, ['patients']);
    const patient = patientRead.data?.id === id && !patientRead.error ? patientRead.data : undefined;
    /* WUL-420 */
    const attachmentsRead = useLiveQueryState<Attachment[]>(
        async () => db.attachments.query({ patientId: id, metadataOnly: true }).toArray({ signal: db.getSessionReadSignal() }),
        [id],
        undefined,
        ['attachments'],
    );
    const patientAttachments = attachmentsRead.data ?? [];

    const activeTherapies = useLiveQueryState<Therapy[]>(
        async () => (await db.therapies.query({ patientId: id }).toArray({ rejectAuthUnavailable: true }))
                .filter((therapy) => therapy.status === 'active' && !therapy.deletedAt),
        [id],
        undefined,
        ['therapies'],
    );

    const existingRecords = useMemo(() => existingRecordsOf(patient, activeTherapies.error ? undefined : activeTherapies.data), [patient, activeTherapies.data, activeTherapies.error]);
    const plainText = useMemo(() => clinicalRichTextToPlainText(content), [content]);
    const vaccinationScan = useMemo(() => scanVaccinationLines(content), [content]);
    const vaccinations = useMemo(() => draftVaccinations(content), [content]);
    const derivedCheckups = useMemo(() => deriveVaccinationCheckups(content), [content]);
    const vaccinationWarningText = unreadableVaccinationMessage(vaccinationScan);
    const vaccinationWarning = vaccinationWarningText
        ? <p role="alert" data-testid="vaccination-line-warning" className={surfaceStyles.vaccinationWarning}>{vaccinationWarningText}</p>
        : null;
    const recognition = useSurfaceChips(plainText, elements, existingRecords);
    const chosenItems = includedItems(elements.items);
    const totalElements = chosenItems.length + derivedCheckups.length;
    const pendingProposals = recognition.chips.filter(chip => chip.state === 'proposal').length;

    const onDrop = useCallback((acceptedFiles: File[]) => {
        setFiles((prev) => [...prev, ...acceptedFiles]);
    }, []);

    const { getRootProps, getInputProps, isDragActive } = useDropzone({ onDrop });

    const removeFile = (index: number) => {
        setFiles((prev) => prev.filter((_, itemIndex) => itemIndex !== index));
    };

    /* WUL-420 */
    const handleDictatedDraftChange = (value: string) => {
        setEditState('dirty');
        draftRevision.current++;
        setDictatedDraft(value);
        setIsDictatedDraftReviewed(false);
        setVisitMedicationCandidates([]);
        setVisitDraftError('');
    };

    /* WUL-421 */
    const getVisitEventAtMs = useCallback(() => {
        if (visitSessionStartedAt === null) return 0;
        return Math.max(0, Math.round(performance.now() - visitSessionStartedAt));
    }, [visitSessionStartedAt]);

    const appendVisitEvent = useCallback((type: VisitSessionEvent['type']) => {
        setVisitSessionEvents((currentEvents) => [...currentEvents, { type, atMs: getVisitEventAtMs() }]);
    }, [getVisitEventAtMs]);

    const startVisitSession = () => {
        setVisitSessionStartedAt(performance.now());
        setVisitSessionEvents([{ type: 'start', atMs: 0 }]);
        setVisitMedicationCandidates([]);
        setVisitDraftError('');
        setVisitSessionState('recording');
    };

    const pauseVisitSession = () => {
        appendVisitEvent('pause');
        setVisitSessionState('paused');
    };

    const resumeVisitSession = () => {
        appendVisitEvent('resume');
        setVisitSessionState('recording');
    };

    const stopVisitSession = () => {
        appendVisitEvent('stop');
        setVisitSessionState('stopped');
    };

    const resetVisitSession = () => {
        setVisitSessionState('idle');
        setVisitSessionStartedAt(null);
        setVisitSessionEvents([]);
        setVisitMedicationCandidates([]);
        setVisitDraftError('');
        setIsDictatedDraftReviewed(false);
    };

    const processVisitDraft = async () => {
        if (!canProcessVisitDraft) return;

        setVisitSessionState('processing');
        setVisitDraftError('');

        const revision = draftRevision.current;
        const current = () => revision === draftRevision.current && dictationField.current?.value === dictatedDraft;
        const previous = visitSessionState;
        try {
            const response = await fetch('/api/visit-session/draft', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    patientId: id,
                    transcript: dictatedDraft,
                    events: visitSessionEvents,
                }),
            });

            const result: { error?: string; draftText?: string; medications?: VisitMedicationCandidate[] } = await response.json();
            if (!current()) return setVisitSessionState(previous);
            if (!response.ok) throw new Error(result.error);
            if (/[\r\n\v\f\u0085\u2028\u2029]/u.test(dictatedDraft.trim())) setVisitDraftError('Il testo su più righe resta da verificare a mano. Controlla i farmaci nel testo originale.');
            else if (result.draftText === dictatedDraft.trim()) setVisitDraftError('Il testo è rimasto invariato. Controlla a mano le sezioni e i farmaci.');
            setDictatedDraft(result.draftText || dictatedDraft);
            setVisitMedicationCandidates(result.medications || []);
            setIsDictatedDraftReviewed(false);
            setVisitSessionState('processed');
        } catch (error) {
            if (current()) setVisitDraftError(error instanceof Error && error.message === 'Draft already divided'
                ? 'La bozza è già divisa in sezioni. Rileggila e correggila qui prima di inserirla nel resoconto.'
                : 'Elaborazione non riuscita. La trascrizione resta modificabile.');
            setVisitSessionState(previous);
        }
    };

    const appendReviewedText = (text: string) => {
        setEditState('dirty');
        const draftHtml = formatVisitDraftAsClinicalHtml(text);
        setContent((currentContent) => {
            const normalizedCurrentContent = sanitizeClinicalRichTextHtml(currentContent);
            if (isClinicalRichTextBlank(normalizedCurrentContent)) return draftHtml;
            return `${normalizedCurrentContent}<p><strong>Bozza dettata rivista</strong></p>${draftHtml}`;
        });
    };

    const appendVaccination = (line: string) => {
        setEditState('dirty');
        const lineHtml = formatVisitDraftAsClinicalHtml(line);
        setContent((currentContent) => {
            const normalizedCurrentContent = sanitizeClinicalRichTextHtml(currentContent);
            if (isClinicalRichTextBlank(normalizedCurrentContent)) return lineHtml;
            return `${normalizedCurrentContent}${lineHtml}`;
        });
    };

    const insertReviewedDraft = () => {
        if (!dictatedDraft.trim() || !isDictatedDraftReviewed) return;
        appendReviewedText(dictatedDraft);
        handleDictatedDraftChange('');
    };

    const voiceVocabulary = useMemo(() => buildLocalVoiceVocabulary((activeTherapies.data ?? []).flatMap((therapy) => [therapy.drugName, therapy.activePrinciple ?? ''])
        .filter((name) => !isEncryptedFieldValue(name))), [activeTherapies.data]);
    const voiceRecorder = <LocalVoiceRecorderPanel key={id} reviewGuard={holdForVoice} subject={`paziente:${id}`} vocabulary={voiceVocabulary} patient={patient ?? null}
        title="Registrazione" takeLabel="Porta nella nota" chat={chat} onTake={(text, when) => () => {
            if (when) { setEntryDate(when); setDateSource('user'); }
            appendReviewedText(text);
            requestAnimationFrame(() => editorFocus.current?.resume());
        }} />;

    const refuse = async (entryId: string, failure: CommitFailure) => {
        const attempt = failure === 'uncertain' ? 'unread' : await verifyAttempt(entryId);
        if (attempt !== 'registered') setCommitFailure(attempt === 'unread' ? 'uncertain' : failure);
        return false;
    };
    const commitStructured = async (entryId: string, html: string, attachmentIds: string[]) => {
        if (typeof patient?.version !== 'number') {
            return refuse(entryId, 'rejected');
        }
        setUploadProgress('Registrazione della visita…');
        const ambulatoryId = await patientDocumentScope(async () => (await db.ambulatories.toArray()).find(item => item.isDefault)?.id ?? null);
        const baseDraft = toVisitDraft({ entryAttempt: entryId, patientId: id, ambulatoryId, expectedVersion: patient.version, attachmentIds,
            entry: { ...(type === 'per_atti' ? { type: 'visit' } : { type, setting }), date: instant, title: ENTRY_TITLES[type], content: html } }, elements.items);
        const draft = {
            ...baseDraft,
            items: [
                ...baseDraft.items,
                ...checkupsFor(entryId, derivedCheckups).map(item => ({
                    id: item.id,
                    kind: 'checkup' as const,
                    title: item.title,
                    date: vaccinationCheckupDateIso(item.followUpDate),
                    notes: vaccinationCheckupNote(instant, item.dose),
                })),
            ],
        };
        if (type !== 'note') draft.assessment = {
            mode: type === 'per_atti' ? type : type === 'remote' ? 'remoto' : setting === 'home' ? 'domicilio' : 'presenza',
            portals: draftPortals(),
        };
        const result = await runVisitCommit(draft, preparedCommit.current, { prepare: value => db.prepareVisitCommit(value), send: sendVisitCommit });
        preparedCommit.current = result.prepared;
        if (result.outcome.outcome === 'committed') {
            committedReceipt.current = result.outcome.receipt;
            notifyCommit();
            return true;
        }
        if (result.outcome.outcome === 'conflict') patientRead.refresh();
        return refuse(entryId, result.outcome.outcome);
    };

    const submitEntry = async () => {
        if (localDraft.state === 'loading' || isSubmitting || savedId || alreadyRegistered) return;
        if (holdForPendingText() || !instant) return;
        const normalizedContent = sanitizeClinicalRichTextHtml(content);

        if (isClinicalRichTextBlank(normalizedContent)) {
            showToast({ tone: 'warning', title: 'Resoconto clinico mancante', description: 'Inserisci un resoconto clinico prima di registrare la voce.' });
            return;
        }

        if (!reviewing) {
            openReview();
            return;
        }
        setWriteFailed(false);
        setCommitFailure(null);
        const structured = totalElements > 0 || type === 'per_atti';

        // New files join the documents listed in this page: a list not yet read cannot be the precondition.
        let attachmentCollection: AttachmentCollectionView | undefined;
        if (files.length > 0) {
            try {
                attachmentCollection = AttachmentCollectionView.capture(id,
                    attachmentsRead.loading || attachmentsRead.error ? undefined : attachmentsRead.data);
            } catch {
                showToast({ tone: 'warning', title: 'Documenti in cartella non disponibili', description: 'Gli allegati non sono stati salvati. Attendi la lettura dei documenti in cartella e registra di nuovo.' });
                attachmentsRead.refresh();
                return;
            }
        }

        setUploadProgress('Conservazione della bozza…');
        const entryId = entryAttempt || uuidv4();
        if ((!entryAttempt || !localDraft.saved) && !await localDraft.preserveAttempt(entryId)) {
            setWriteFailed('storage');
            return;
        }
        setEntryAttempt(entryId);
        try {
            setUploadProgress('Salvataggio allegati...');
            const attachmentIds = await uploadFilesOnce(files, confirmedUploads.current, async (file) => {
                if (entryAttempt && await verifyAttempt(entryAttempt) !== 'absent') throw new Error('Entry attempt not settled');
                const summary = 'Allegato alla voce clinica · revisione documentale richiesta';
                const attachmentId = uuidv4();

                const base64Data = await new Promise<string>((resolve, reject) => {
                    const reader = new FileReader();
                    reader.onload = () => resolve(reader.result as string);
                    reader.onerror = reject;
                    reader.readAsDataURL(file);
                });

                await db.attachments.add({
                    id: attachmentId,
                    patientId: id,
                    name: file.name,
                    type: file.type,
                    size: file.size,
                    path: `uploads/${file.name}`,
                    data: base64Data,
                    summarySnapshot: summary,
                    createdAt: new Date(),
                }, { attachmentCollection });
                uploadedNames.current.set(attachmentId, file.name);
                return attachmentId;
            });

            setUploadProgress('Salvataggio voce diario...');

            if (structured) {
                if (!await commitStructured(entryId, normalizedContent, attachmentIds)) return;
            } else await db.entries.add({
                id: entryId,
                patientId: id,
                type,
                title: ENTRY_TITLES[type],
                date: new Date(instant),
                content: normalizedContent,
                setting,
                attachments: attachmentIds,
                createdAt: new Date(),
                updatedAt: new Date(),
            });

            /* WUL-676: successful programmatic navigation is not
               intercepted by the workspace's link guard. */
            setSavedId(entryId);
            await clearAfterCommit();
            await readBack(entryId);
        } catch (error) {
            if (await verifyAttempt(entryId) === 'registered') return;
            setWriteFailed('uncertain');
            if (error instanceof AttachmentCollectionChangedError) {
                attachmentsRead.refresh();
                showToast({ tone: 'warning', title: 'Documenti in cartella cambiati', description: confirmedUploads.current.size
                    ? 'L’elenco dei documenti è cambiato durante il salvataggio. La voce non è stata registrata; gli allegati già salvati restano in cartella e non verranno caricati di nuovo. Controlla i documenti e registra di nuovo.'
                    : 'L’elenco dei documenti è cambiato dopo l’ultima lettura. La voce e gli allegati non sono stati salvati: i file restano nel modulo, controlla i documenti in cartella e registra di nuovo.' });
                return;
            }
            console.error(error);
            showToast({ tone: 'error', title: 'Errore durante il salvataggio', description: 'Riprova.' });
        }
    };

    const types = [
        { id: 'visit', label: 'Visita', icon: Stethoscope },
        { id: 'per_atti', label: 'Per atti', icon: FileText },
        { id: 'remote', label: 'Remoto', icon: Video },
        { id: 'note', label: 'Nota', icon: FileText },
    ];
    const canInsertReviewedDraft = hasDictatedDraft && isDictatedDraftReviewed;
    const acceptedNoteHasContent = !isClinicalRichTextBlank(content);
    /* WUL-421 */
    const visitSessionStatusLabel: Record<VisitSessionUiState, string> = {
        idle: 'Da avviare',
        recording: 'Sessione avviata',
        paused: 'In pausa',
        stopped: 'Sessione terminata',
        processing: 'Elaborazione',
        processed: 'Bozza pronta',
    };
    const canProcessVisitDraft = hasDictatedDraft
        && visitSessionState !== 'recording'
        && visitSessionState !== 'processing';

    /* WUL-676: reuse each field/editor/tool and its handlers. The
       comparison changes wrappers/order, never creates another form state. */
    const accent = 'border-[color:color-mix(in_srgb,var(--lume-accent)_18%,transparent)] bg-[color:color-mix(in_srgb,var(--lume-accent)_8%,var(--lume-surface-field))] text-[color:var(--lume-accent)]';
    const neutral = 'border-[color:color-mix(in_srgb,var(--lume-ink)_16%,transparent)] bg-[color:var(--lume-surface-field)] ';
    const sessionButton = (action: () => void, Icon: typeof Play, label: string, hint: string, tone = neutral + 'text-[color:var(--lume-ink)]') => (
        <button {...tooltipProps(hint)} type="button" onClick={action}
            className={`inline-flex h-10 items-center justify-center gap-2 rounded-[14px] border ${tone} px-3 text-sm font-semibold`}>
            <Icon className="h-4 w-4" /><span>{label}</span>
        </button>
    );
    const metadataFields = (
        <div id="dati" className={composerStyles.metadata}>
            <label className={composerStyles.metadataField}>
                <span>Tipo</span>
                <select value={type} onChange={(event) => { setEditState('dirty'); setType(event.target.value as typeof type); }} aria-label="Tipo di voce">
                    {types.map((entryType) => <option key={entryType.id} value={entryType.id}>{entryType.label}</option>)}
                </select>
            </label>
            {type !== 'per_atti' && <label className={composerStyles.metadataField}>
                <span>Luogo</span>
                <select value={setting} onChange={(event) => { setEditState('dirty'); setSetting(event.target.value as typeof setting); }} aria-label="Luogo della voce clinica">
                    <option value="ambulatory">Ambulatorio</option>
                    <option value="home">Domicilio</option>
                </select>
            </label>}
            <label className={composerStyles.metadataField}>
                <span>Data e ora</span>
                <input
                    type="datetime-local"
                    value={invalidTime ? entryDate : localTime}
                    onChange={(event) => { setEditState('dirty'); setDateSource('user'); setEntryDate(event.target.value); }}
                    aria-label="Data e ora della voce clinica"
                    required
                />
                {invalidTime ? <span role="alert">L’ora indicata non esiste in questo giorno. Controlla la data e l’ora della visita.</span> : null}
            </label>
        </div>
    );

    const visitSessionContent = (
        <section key="session" className={composerStyles.sessionBody}>

            <div className={composerStyles.sessionLayout}>
                <div className={composerStyles.sessionOverview}>
                    <div className={composerStyles.capabilityNote}>
                        <div className={composerStyles.capabilityIcon} style={{ flex: 'none' }}>
                            <AlertTriangle className="h-4 w-4" style={{ flex: 'none' }} aria-hidden="true" />
                        </div>
                        <div className="min-w-0">
                            <p className="text-sm font-semibold text-[color:var(--lume-ink)]">Solo testo · nessun audio</p>

                        </div>
                    </div>
                    <div className={composerStyles.sessionMetrics}>
                        <div className={composerStyles.sessionStatus} role="status" aria-live="polite">
                            <span className="font-semibold">{visitSessionStatusLabel[visitSessionState]}</span>
                            {visitSessionState === 'processing' ? null : <CheckCircle2 className="h-4 w-4" />}
                        </div>
                        <div className={composerStyles.sessionCounter}>
                            <span>Pause</span>
                            <span>{visitSessionEvents.filter((event) => event.type === 'pause').length}</span>
                        </div>
                        <div className={composerStyles.sessionCounter}>
                            <span>Eventi</span>
                            <span>{visitSessionEvents.length}</span>
                        </div>
                    </div>
                </div>

                <div className="space-y-4">
                    <div className={composerStyles.sessionControls}>
                        {(visitSessionState === 'idle' || visitSessionState === 'processed') && sessionButton(startVisitSession, Play, 'Avvia sessione', 'Inizia a raccogliere la visita in una bozza locale', accent)}
                        {(visitSessionState === 'recording') && sessionButton(pauseVisitSession, Pause, 'Pausa', 'Mette in pausa la raccolta; la bozza resta')}
                        {(visitSessionState === 'paused') && sessionButton(resumeVisitSession, Play, 'Riprendi', 'Riprende la raccolta nella stessa bozza', accent)}
                        {(visitSessionState === 'recording' || visitSessionState === 'paused') && sessionButton(stopVisitSession, Square, 'Chiudi sessione', 'Chiude la raccolta; poi puoi elaborare la bozza')}
                        {(visitSessionState === 'stopped' || visitSessionState === 'processed') && sessionButton(resetVisitSession, RotateCcw, 'Reimposta sessione', 'Svuota la sessione e ricomincia da capo', neutral + 'text-[color:var(--lume-ink-muted)]')}
                        <button {...tooltipProps('Prepara dalla bozza una proposta da rivedere')}
                            type="button"
                            disabled={!canProcessVisitDraft}
                            onClick={processVisitDraft}
                            className="inline-flex h-10 items-center justify-center gap-2 rounded-[var(--lume-radius-control)] border border-[color:color-mix(in_srgb,var(--lume-accent)_18%,transparent)] bg-[color:color-mix(in_srgb,var(--lume-accent)_8%,var(--lume-surface-field))] px-3 text-sm font-semibold text-[color:var(--lume-accent)] transition-opacity disabled:cursor-not-allowed disabled:opacity-45"
                        >
                            {visitSessionState === 'processing' ? <Loader2 className="h-4 w-4 animate-spin" /> : <Wand2 className="h-4 w-4" />}
                            <span>Elabora bozza</span>
                        </button>
                    </div>
                    {visitDraftError ? (
                        <div role="alert" className="flex items-start gap-2 rounded-[14px] border border-[color:color-mix(in_srgb,var(--lume-ink)_18%,transparent)] bg-[color:var(--lume-surface-field)] px-3 py-2 text-xs font-semibold text-[color:var(--lume-ink)]">
                            <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-[color:var(--lume-ink-muted)]" aria-hidden="true" />
                            <span>{visitDraftError}</span>
                        </div>
                    ) : null}
                    <div className="space-y-2">
                        <label htmlFor="dictated-draft" className="section-kicker flex items-center gap-2">
                            <ClipboardList className="h-3.5 w-3.5" />
                            Bozza o trascrizione
                        </label>
                        <textarea
                            id="dictated-draft"
                            ref={dictationField}
                            value={dictatedDraft}
                            onChange={(event) => handleDictatedDraftChange(event.target.value)}
                            placeholder={VISIT_DRAFT_PLACEHOLDER}
                            className={cn(
                                'min-h-[180px] w-full resize-y rounded-[var(--lume-radius-card)] border border-[color:color-mix(in_srgb,var(--lume-ink)_14%,transparent)] bg-[color:var(--lume-surface-field)] px-4 py-3 text-sm leading-6 outline-none transition-colors duration-[var(--lume-dur-firma)] ease-[var(--lume-ease)] placeholder:text-[color:var(--lume-ink-muted)] focus:border-[color:color-mix(in_srgb,var(--lume-accent)_28%,transparent)] focus:shadow-[var(--lume-focus-ring)]',
                                isDictatedDraftReviewed ? 'text-[color:var(--lume-ink)]' : 'text-[color:var(--lume-ink-muted)]',
                            )}
                        />
                    </div>

                    <div className="flex flex-col gap-3 border-t border-[color:color-mix(in_srgb,var(--lume-ink)_10%,transparent)] pt-4 md:flex-row md:items-center md:justify-between">
                        <label className="flex min-w-0 items-start gap-3 text-sm leading-5 text-[color:var(--lume-ink)]">
                            <input
                                type="checkbox"
                                checked={isDictatedDraftReviewed}
                                disabled={!hasDictatedDraft}
                                onChange={(event) => setIsDictatedDraftReviewed(event.target.checked)}
                                className="mt-1 h-4 w-4 rounded border-[color:color-mix(in_srgb,var(--lume-ink)_22%,transparent)] text-[color:var(--lume-accent)]"
                            />
                            <span>
                                Ho rivisto questa proposta prima di usarla nel resoconto.
                            </span>
                        </label>
                        <button {...tooltipProps('Porta la proposta rivista nel testo della voce')}
                            type="button"
                            disabled={!canInsertReviewedDraft}
                            onClick={insertReviewedDraft}
                            className="inline-flex h-11 items-center justify-center gap-2 rounded-[var(--lume-radius-control)] border border-[color:color-mix(in_srgb,var(--lume-accent)_18%,transparent)] bg-[color:color-mix(in_srgb,var(--lume-accent)_8%,var(--lume-surface-field))] px-4 text-sm font-semibold text-[color:var(--lume-accent)] transition-[background-color,border-color,color] duration-[var(--lume-dur-firma)] ease-[var(--lume-ease)] hover:bg-[color:color-mix(in_srgb,var(--lume-accent)_12%,var(--lume-surface-field))] disabled:cursor-not-allowed disabled:opacity-45"
                        >
                            <FileCheck2 className="h-4 w-4" />
                            <span>Inserisci nel resoconto</span>
                        </button>
                    </div>

                    {visitMedicationCandidates.length > 0 ? (
                        <div className="space-y-2 border-t border-[color:color-mix(in_srgb,var(--lume-ink)_10%,transparent)] pt-4">
                            <div className="flex items-center justify-between gap-3">
                                <p className="section-kicker">Farmaci rilevati</p>
                                <span className="rounded-full border border-[color:color-mix(in_srgb,var(--lume-ink)_16%,transparent)] bg-[color:color-mix(in_srgb,var(--lume-ink)_5%,var(--lume-surface-field))] px-2.5 py-1 text-xs font-semibold text-[color:var(--lume-ink-muted)]">
                                    Non importati
                                </span>
                            </div>
                            <ul aria-label="Farmaci rilevati" className="grid gap-2">
                                {visitMedicationCandidates.map((candidate) => (
                                    <li key={`${candidate.drugMention}-${candidate.therapyState}-${candidate.evidence}`} className="border-t border-[color:color-mix(in_srgb,var(--lume-ink)_9%,transparent)] py-2">
                                        <p className="text-sm font-semibold text-[color:var(--lume-ink)]"><PrivacyBlur>{candidate.drugMention}</PrivacyBlur></p>
                                        <p><PrivacyBlur>{reportedMedication[candidate.therapyState]}</PrivacyBlur></p>
                                        <p className="mt-1 text-xs leading-5 text-[color:var(--lume-ink-muted)]">
                                            <PrivacyBlur>{candidate.match
                                                ? `${candidate.match.name}${candidate.match.atc ? ` · ATC ${candidate.match.atc}` : ''}`
                                                : candidate.confidence === 'low' ? candidate.blockedReason : 'Nessuna corrispondenza proposta'}</PrivacyBlur>
                                        </p>
                                        <details>
                                            <summary>Leggi la frase</summary>
                                            <p className="wrap-anywhere"><PrivacyBlur>{candidate.evidence}</PrivacyBlur></p>
                                        </details>
                                    </li>
                                ))}
                            </ul>
                        </div>
                    ) : null}

                    <div className="grid gap-3 border-t border-[color:color-mix(in_srgb,var(--lume-ink)_10%,transparent)] pt-4 md:grid-cols-2">
                        <div>
                            <p className="text-xs font-semibold uppercase tracking-[0.08em] text-[color:var(--lume-ink-muted)]">Bozza</p>
                            <p className={cn('mt-1 text-sm font-semibold transition-colors duration-[var(--lume-dur-firma)] ease-[var(--lume-ease)]', isDictatedDraftReviewed ? 'text-[color:var(--lume-ink)]' : 'text-[color:var(--lume-ink-muted)]')}>
                                {hasDictatedDraft ? (isDictatedDraftReviewed ? 'Rivista' : 'Da revisione') : 'Vuota'}
                            </p>
                        </div>
                        <div>
                            <p className="text-xs font-semibold uppercase tracking-[0.08em] text-[color:var(--lume-ink-muted)]">Resoconto</p>
                            <p className="mt-1 text-sm font-semibold text-[color:var(--lume-ink-muted)]">
                                {acceptedNoteHasContent ? 'In compilazione' : 'Vuoto'}
                            </p>
                        </div>
                    </div>
                </div>
            </div>
        </section>
    );
    const visitSession = type === 'visit' || hasDictatedDraft ? (
        <details key="session" id="sessione-visita" className={composerStyles.session}>
            <summary className={composerStyles.sessionSummary}>
                <ClipboardList className={composerStyles.icon} aria-hidden="true" />
                <span>Bozza locale e sessione</span>
                <span className={composerStyles.optional}>Facoltativa · solo testo</span>
                <ChevronDown className={composerStyles.disclosureIcon} aria-hidden="true" />
            </summary>
            {visitSessionContent}
        </details>
    ) : null;

    const clinicalEditor = (
        <section key="editor" id="resoconto" className={composerStyles.writing}>
            <div className={composerStyles.editorHeading}>
                <h2>Resoconto clinico</h2>
                <p data-testid="lume-entry-draft-state" role="status">
                    <InkState state="fresh">{writeFailed && entryAttempt ? 'Registrazione da verificare' : acceptedNoteHasContent ? 'Bozza non registrata' : 'Bozza vuota'}</InkState>
                </p>
            </div>

            <ClinicalRichTextEditor
                ref={editorFocus}
                className={composerStyles.editor}
                description="Tab passa al controllo successivo."
                value={content}
                onChange={value => { setEditState('dirty'); setContent(value); }}
                onLeaveSelection={setSourceExcerpt}
                placeholder={'S: Sintomi e motivo della visita\nO: Parametri, esame obiettivo, dati oggettivi\nA: Valutazione clinica e ipotesi\nP: Piano, follow-up, indicazioni'}
            />
            <p className="type-meta mt-3" role="status" data-testid="local-draft-status">{localDraft.error || (!localDraft.hasDraft ? '' : localDraft.state === 'recovered'
                ? 'Bozza recuperata. Rivedi il testo prima di registrarlo. Gli allegati vanno selezionati di nuovo.'
                : !localDraft.saved ? 'Conservazione della bozza in corso…' : 'Testo e dati della bozza conservati cifrati in questo browser. Gli allegati vanno selezionati di nuovo.')}</p>
            {vaccinationWarning}
        </section>
    );
    const attachmentPicker = (
        <section key="attachments" id="allegati" aria-label="Allegati della voce" className={composerStyles.attachments}>
            <div className="space-y-3">
                <div
                    {...getRootProps({ role: 'button', 'aria-label': 'Aggiungi allegati alla voce clinica' })}
                    className={cn(composerStyles.addFile, isDragActive && composerStyles.dropActive)}
                >
                    <input {...getInputProps()} />
                    <Paperclip className={composerStyles.icon} aria-hidden="true" />
                    <span>{isDragActive ? 'Rilascia i file' : 'Allega file'}</span>
                    {files.length > 0 ? <span className={composerStyles.fileCount}>({files.length})</span> : null}
                </div>

                {files.length > 0 ? (
                    <div className={composerStyles.fileList}>
                        {files.map((file, index) => (
                            <div key={index} className={composerStyles.fileRow}>
                                <div className={composerStyles.fileIcon}>
                                    <FileText className="h-4 w-4" />
                                </div>
                                <div className="min-w-0 flex-1">
                                    <p className="truncate text-sm font-semibold text-[color:var(--lume-ink)]" {...tooltipProps(file.name)}>{file.name}</p>
                                    <p className="text-xs text-[color:var(--lume-ink-muted)]">{(file.size / 1024).toFixed(0)} KB</p>
                                </div>
                                <button {...tooltipProps('Toglie questo file dalla voce prima di registrarla')}
                                    type="button"
                                    onClick={() => removeFile(index)}
                                    className="rounded-[12px] p-2 text-[color:var(--lume-ink-muted)] transition-colors hover:bg-[color:color-mix(in_srgb,var(--lume-accent)_8%,var(--lume-surface-field))] hover:text-[color:var(--lume-accent)]"
                                    aria-label={`Rimuovi allegato ${file.name}`}
                                >
                                    <X className="h-4 w-4" />
                                </button>
                            </div>
                        ))}
                    </div>
                ) : null}
            </div>
        </section>
    );

    const draftElements = <DraftElements key="elements" recognition={recognition} state={elements} vaccinations={vaccinations} dispatch={editElements}
        onAddVaccination={appendVaccination} patientId={id} initialFinder={initialFinder} />;
    const fields = <>
        {metadataFields}
        {[clinicalEditor, draftElements, voiceRecorder, attachmentPicker, visitSession]}
    </>;
    const failureNotice = commitFailure ? <div className={surfaceStyles.commitFailure} role="alert">
        <strong>{commitFailure === 'uncertain' ? 'Esito non confermato.' : 'Non registrata. Nulla è stato scritto.'}</strong>
        <p>{commitFailure === 'conflict' ? 'La scheda è stata modificata da un’altra postazione. La bozza è intatta: rileggi la scheda e riprova.'
            : commitFailure === 'uncertain' ? 'La bozza è intatta. Riprova non crea una seconda voce.' : 'La bozza è intatta: controlla gli elementi e riprova.'}</p>
        <div>
            {commitFailure === 'conflict' ? <button {...tooltipProps('Rilegge scheda e terapie prima di riprovare')} type="button" className="mf-button-secondary" onClick={() => { patientRead.refresh(); activeTherapies.refresh(); }}>Rileggi la scheda</button> : null}
            <button {...tooltipProps('Prova di nuovo a registrare la voce')} type="submit" className="mf-button-secondary" disabled={isSubmitting}>Riprova</button>
        </div>
    </div> : null;

    const correctable = alreadyRegistered?.textPending && !alreadyRegistered.missing
        && [alreadyRegistered.entry.title, alreadyRegistered.entry.content].every(value => !isLockedDataPlaceholder(value) && !isEncryptedFieldValue(value));
    const followUpWarning = correctable && changedVaccinationFollowUps(alreadyRegistered.entry.content, content);
    const registeredNotice = alreadyRegistered ? <section className={composerStyles.review} aria-label="Modifiche non registrate">
        <h2 tabIndex={-1} ref={focusReviewHeading}>{alreadyRegistered.missing ? 'La voce non è più in scheda' : 'La voce è già in scheda, senza le ultime modifiche'}</h2>
        {alreadyRegistered.missing ? null : <>
            <h3 className={surfaceStyles.sub}>In scheda</h3>
            <PrivacyBlur><ClinicalRichTextContent content={alreadyRegistered.entry.content} /></PrivacyBlur>
        </>}
        <h3 className={surfaceStyles.sub}>Non registrato</h3>
        {alreadyRegistered.textPending ? <PrivacyBlur><ClinicalRichTextContent content={content} /></PrivacyBlur> : null}
        {alreadyRegistered.pending.length ? <PrivacyBlur><ul className={surfaceStyles.receiptItems}>{alreadyRegistered.pending.map(change => <li key={change}>{change}</li>)}</ul></PrivacyBlur> : null}
        {followUpWarning ? <p role="status">{followUpWarning}</p> : null}
        {isSubmitting ? <p role="status">{uploadProgress}</p> : null}
        {alreadyRegistered.textPending && correctionError ? <p role="alert">{correctionError}</p> : null}
        <div className={composerStyles.actions}>
            {alreadyRegistered.missing ? null : <button {...tooltipProps('Chiude la bozza e perde le modifiche non registrate')} type="button" className="mf-button-text" disabled={isSubmitting}
                onClick={() => void discardChanges(alreadyRegistered.entry)}>Scarta le modifiche</button>}
            <button {...tooltipProps('Torna a modificare il testo della visita')} type="button" className="mf-button-secondary" disabled={isSubmitting} onClick={resumeEditor}>Torna alla bozza</button>
            {correctable ? <button {...tooltipProps('Corregge il testo della voce già in scheda')} type="button" className="mf-button-primary" disabled={isSubmitting}
                onClick={() => void exclusively(() => registerCorrection(alreadyRegistered))}>Registra la correzione</button> : null}
        </div>
    </section> : null;

    const documentSummaryRows = patientAttachments.length ? (
        <div className={composerStyles.contextList}>
            {patientAttachments.map(attachment => <details key={attachment.id} className={composerStyles.contextSource}>
                <summary><PrivacyBlur>{attachment.name}</PrivacyBlur></summary>
                <p>{formatEntryDate(attachment.createdAt)} · Allegato</p>
                <p><PrivacyBlur>{attachment.summarySnapshot?.trim()
                    ? isEncryptedFieldValue(attachment.summarySnapshot) ? LOCKED_DATA_PLACEHOLDER : attachment.summarySnapshot
                    : 'Sintesi non disponibile.'}</PrivacyBlur></p>
            </details>)}
        </div>
    ) : <p>Nessun documento disponibile.</p>;

    const entryForm = (
        <div
            className={`${composerStyles.sheet} ${composerStyles.embedded}`}

            data-testid="lume-editor-workflow"
        >
            <form ref={focusEditorOnOpen} onFocusCapture={() => loadClinicalEntryCatalog()}
                onSubmit={event => { event.preventDefault(); return exclusively(submitEntry); }} className={composerStyles.form} aria-label="Nuova voce clinica" onKeyDown={event => {
                if (reviewing && event.key === 'Escape') { event.stopPropagation(); if (!isSubmitting) resumeEditor(); }
                if (event.key !== 'Enter' || !(event.metaKey || event.ctrlKey) || event.altKey || event.shiftKey) return;
                if (event.defaultPrevented || event.nativeEvent.isComposing || event.repeat || isSubmitting) return;
                if (reviewing && !event.currentTarget.querySelector('[data-review-heading]')) return;
                event.preventDefault();
                event.currentTarget.requestSubmit();
            }}>
                <ol className={composerStyles.steps} aria-label="Passi della voce">
                    <li aria-current={!reviewing ? 'step' : undefined}>1 · Scrivi</li>
                    <li aria-current={reviewing ? 'step' : undefined}>2 · Rivedi</li>
                    <li>3 · Registrata</li>
                </ol>
                <div hidden={reviewing || alreadyRegistered !== null} inert={isSubmitting}>{fields}</div>
                {registeredNotice}
                {reviewing && !alreadyRegistered ? <section className={composerStyles.review} aria-label="Riepilogo della voce">
                    <h2 tabIndex={-1} ref={focusReviewHeading} data-review-heading>Che cosa verrà registrato</h2>
                    <dl>
                        <dt>Paziente</dt><dd><PrivacyBlur>{patient ? patientDisplayName(patient) : 'Paziente non disponibile'}</PrivacyBlur></dd>
                        <dt>Tipo e luogo</dt><dd>{types.find(item => item.id === type)?.label}{type !== 'per_atti' && (setting === 'home' ? ' · Domicilio' : ' · Ambulatorio')}</dd>
                        <dt>Data e ora</dt><dd>{formatEntryDate(entryDate)} · {localTime.slice(11, 16)}</dd>
                        {files.length > 0 ? <><dt>Allegati</dt><dd><PrivacyBlur>{files.map(file => file.name).join(', ')}</PrivacyBlur></dd></> : null}
                    </dl>
                    <PrivacyBlur><ClinicalRichTextContent content={content} /></PrivacyBlur>
                    {vaccinationWarning}
                    <div className={surfaceStyles.reviewGroup} inert={isSubmitting}>
                        <h3 className={surfaceStyles.sub}>Elementi della visita</h3>
                        <ReviewElements assessment={type !== 'note'} items={elements.items} vaccinations={vaccinations} dispatch={editElements} />
                        {pendingProposals ? <p>Una proposta a matita resta fuori finché non la accetti.</p> : null}
                        {totalElements ? <p>La scrittura è unica: o tutto o niente.</p> : null}
                    </div>
                    {failureNotice}
                    {localDraft.error ? <p role="alert">{localDraft.error}</p> : null}
                </section> : null}

                <div className={composerStyles.actions} hidden={alreadyRegistered !== null}>
                    {writeFailed ? <>
                        <p role="alert">{writeFailed === 'storage' ? 'Invio sospeso. La bozza non è stata conservata.' :
                            !entryDate ? 'Mancano la data e l’ora del primo invio. Rileggi il diario e, se la voce manca, indica quando è avvenuta la visita.' :
                            'Registrazione non confermata. La bozza è ancora aperta.'}</p>
                        {writeFailed === 'absent' ? <p role="status">Voce non trovata nel diario.</p> : null}
                        {writeFailed === 'unread' ? <p role="status">Rilettura non riuscita. Riprova.</p> : null}
                        {entryAttempt ? <button {...tooltipProps('Controlla se la voce è stata registrata comunque')} type="button" className="mf-button-text" disabled={isSubmitting}
                            onClick={() => exclusively(async () => {
                                if (holdForPendingText()) return;
                                setUploadProgress('Rilettura della voce…');
                                const result = await verifyAttempt(entryAttempt);
                                if (result !== 'registered') setWriteFailed(result);
                            })}>Rileggi nel diario</button> : null}
                    </> : null}
                    {onDiscarded && hasUnsavedChanges ? <button {...tooltipProps('Cancella il testo della bozza dal dispositivo')} type="button" className="mf-button-text" disabled={isSubmitting}
                        onClick={() => void discardDraft()}>Svuota la bozza</button> : null}
                    {reviewing ? <button type="button" className="mf-button-text" disabled={isSubmitting}
                        data-tooltip="Torna a modificare il testo della visita" data-tooltip-shortcut="Esc"
                        onClick={resumeEditor}>Torna alla bozza</button> : null}
                    <button
                        type="submit"
                        disabled={isSubmitting}
                        data-lume-primary={!pendingVoice}
                        data-tooltip={reviewing ? 'Registra definitivamente in cartella' : 'Controlla il riepilogo prima di registrare'}
                        data-tooltip-shortcut="⌘↵"
                        className={cn(pendingVoice ? "mf-button-secondary" : "mf-button-primary px-8 py-3", "disabled:cursor-not-allowed disabled:opacity-50", composerStyles.saveButton)}
                    >
                        {isSubmitting ? (
                            <>
                                <Loader2 className="h-5 w-5 animate-spin" />
                                <span>{uploadProgress}</span>
                            </>
                        ) : (
                            <>
                                {reviewing ? <Save className="h-5 w-5" /> : null}
                                <span>{reviewing ? totalElements ? `Conferma e registra ${totalElements + 1} elementi` : 'Conferma e registra' : 'Rivedi'}</span>
                            </>
                        )}
                    </button>
                </div>
                {sheetSource ? <PatientSheetSources patientId={id} selection={sheetSource} entries={sheetEntries} data={attachmentsRead.data}
                    loading={attachmentsRead.loading} error={attachmentsRead.error} onRefresh={attachmentsRead.refresh}
                    closeLabel="Torna alla bozza"
                    draftPreview={<div className={composerStyles.sourceExcerpt}>
                        <strong>{writeFailed && entryAttempt ? 'Registrazione da verificare' : 'Bozza non registrata'}</strong>
                        {sourceExcerpt && (sourceExcerpt.before || sourceExcerpt.after || sourceExcerpt.selected) ? <p>
                            <PrivacyBlur>{sourceExcerpt.before}{sourceExcerpt.selected
                                ? <mark>{sourceExcerpt.selected}</mark>
                                : <span className={composerStyles.sourceCaret} aria-hidden="true" />
                            }{sourceExcerpt.after}</PrivacyBlur>
                        </p> : null}
                    </div>}
                    onCloseSource={() => requestAnimationFrame(() => reviewing ? reviewHeading.current?.focus() : editorFocus.current?.resume())}>
                    {!attachmentsRead.loading && !attachmentsRead.error && patientAttachments.length > 0 ? (
                        <details className={composerStyles.context}>
                            <summary className={composerStyles.sessionSummary}>
                                <span>Sintesi dei documenti</span>
                                <ChevronDown className={composerStyles.disclosureIcon} aria-hidden="true" />
                            </summary>
                            <section aria-label="Documenti in cartella" className={composerStyles.contextBody}>{documentSummaryRows}</section>
                        </details>
                    ) : null}
                </PatientSheetSources> : null}
            </form>
        </div>
    );

    if (localDraft.state === 'loading') return onReady ? null : <p role="status">Recupero della bozza…</p>;

    if (savedId) return <section aria-label="Esito della registrazione" className={composerStyles.receipt}>
            <ol className={composerStyles.steps} aria-label="Passi della voce">
                <li>1 · Scrivi</li><li>2 · Rivedi</li><li aria-current={registered ? 'step' : undefined}>3 · Registrata</li>
            </ol>
            {registered ? <>
                <p role="status"><InkState state="dry">Registrata alle {new Date(registered.createdAt).toLocaleTimeString('it-IT', { hour: '2-digit', minute: '2-digit' })}</InkState></p>
                <PrivacyBlur><ClinicalRichTextContent content={registered.content} /></PrivacyBlur>
                {receipt ? <ul className={surfaceStyles.receiptItems} aria-label="Elementi registrati con la voce">
                    {receipt.items.map(saved => {
                        const item = elements.items.find(candidate => candidate.id === saved.id);
                        if (item) return <li key={saved.id} data-testid="entry-receipt-item">
                            <b>{ITEM_TAG[item.kind]}</b> · <PrivacyBlur>{item.label}</PrivacyBlur> <span className="lume-code"><PrivacyBlur>{itemCode(item)}</PrivacyBlur></span>
                            <small>{receipt.read.has(saved.id) ? `In ${ITEM_DESTINATION[item.kind]}` : `Da rileggere in ${ITEM_DESTINATION[item.kind]}`} · <PrivacyBlur>{itemDetail(item)}</PrivacyBlur></small>
                        </li>;
                        const checkup = receipt.checkups.find(candidate => candidate.id === saved.id);
                        return checkup ? <li key={saved.id} data-testid="entry-receipt-item">
                            <b>Richiamo</b> · <PrivacyBlur>{checkup.vaccine}</PrivacyBlur>
                            <small>{receipt.read.has(saved.id) ? 'In Oggi' : 'Da rileggere in Oggi'} · dal {formatItalianCalendarDate(checkup.followUpDate)}</small>
                        </li> : null;
                    })}
                </ul> : null}
                <Link {...tooltipProps('Apre il registro di chi ha fatto cosa e quando')} href="/analytics#audit" className="mf-button-text">Registro delle operazioni</Link>
            </> : readbackFailed ? <>
                <p role="alert">Voce inviata. La rilettura non è riuscita.</p>
                <button {...tooltipProps('Rilegge la voce registrata per confermare cosa è in cartella')} type="button" className="mf-button-secondary" onClick={() => void readBack(savedId)}>Rileggi voce</button>
            </> : <p role="status">Rilettura della voce…</p>}
        </section>;
    return entryForm;
}
