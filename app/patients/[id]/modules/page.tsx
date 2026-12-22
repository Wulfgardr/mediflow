'use client';
import { DiaryCoverage } from '@/components/visit-coverage';
import { PatientSheetMenu } from '@/components/patient-sheet-menu';
import { readPatientSection } from '@/lib/patient-opening';
import { useEntryDraftMarker, useEntryDraftWords } from '@/hooks/use-entry-local-draft';
import { patientDisplayName, patientAgeLabel } from '@/lib/patient-identity';

import { Disclosure } from '@/components/disclosure';
import { formatCountLabel } from '@/lib/format-count';
import { projectFollowupReadState } from '@/lib/followup-read-state';
import { ViewState } from '@/components/ui/view-state';
import Link from 'next/link';
import dynamic from 'next/dynamic';
import { useRuntimeTwinFolder } from '@/components/runtime-twin-design';
import { useEntryDraftOnOpen } from '@/lib/hooks/effects/use-entry-draft-on-open';
import { useParams, useSearchParams } from 'next/navigation';
import { type ReactNode, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useSissHandoff } from '@/hooks/use-siss-handoff';
import { tooltipProps } from '@/lib/ui/tooltip';
import { normalizeSissPatientTaxCode } from '@/lib/siss-patient-context-shared';
import { SISS_ACTION_LIST, getSissActionDescriptor } from '@/lib/siss-catalog';
import { ExternalLink, Activity, ArrowLeft, ChevronRight, ClipboardPenLine, Clock3, FileText as DraftIcon, FolderOpen, HeartPulse, History, Mic, Plus, UserRound } from 'lucide-react';

import { PluginLocalUiNavigation, PluginPrescribingGuide } from '@/components/plugin-local-ui-navigation';
import { PatientClinicalSupport, PatientProposalsSummary } from '@/components/patient-clinical-support';
import type { PatientInsightCardPreview } from '@/components/ai-patient-insight';
import { AttentionGroup } from '@/components/attention-group';
import { useLocalVoiceConfigured } from '@/components/local-voice-configured';
import type { ClinicalEditorFocus } from '@/components/clinical-rich-text-editor';
import { PatientSynopticSheet } from '@/components/patient-synoptic-sheet';
import { PatientSheetSources, type SheetSource } from '@/components/patient-sheet-sources';
import { projectVisitReference } from '@/lib/patient-therapy-changes';
import { PatientSheetActivity, therapyChangesSinceVisit } from '@/components/patient-sheet-activity';
import { projectPatientSummary, type SummarySource } from '@/lib/patient-summary';
import { summarySourceAnchor } from '@/components/patient-summary-rows';
import { CollapsibleSection } from '@/components/kree8/collapsible-section';
import { MountOnSectionOpen } from '@/components/kree8/section-opened';
import surface from '@/components/record-surface.module.css';
import disclosure from '@/components/patient-disclosure.module.css';
import ObservationManager from '@/components/observation-manager';
import type { ObservationPrefill } from '@/lib/observation-prefill';
import { PatientProfileNotes } from '@/components/patient-profile-notes';
import { PatientIdentityLens } from '@/components/patient-identity-lens';
import { patientAllergiesForHeader } from '@/lib/patient-allergies';
import { PatientHeaderActions } from '@/components/patient-header-actions';
import { EntrySurface, type EntrySurfaceOpening } from '@/components/entry-surface/entry-surface';
import PatientReviewQueueSummaryPanel from '@/components/patient-review-queue-summary';
import { PatientSmartImportFabricPreviewCard } from '@/components/patient-smart-import-fabric-preview-card';
import ProstheticPrescriptionManager from '@/components/prosthetic-prescription-manager';
import ServicePrescriptionManager from '@/components/service-prescription-manager';
import sissStyles from '@/components/siss-workspace.module.css';
import TherapyManager from '@/components/therapy-manager';
import Timeline from '@/components/timeline';
import { Kree8WorkspaceShell, type Kree8WorkspaceNavItem } from '@/components/kree8/kree8-workspace-shell';
import workspaceStyles from '@/components/kree8/kree8-workspace-shell.module.css';
/* WUL-678: scoped to the new-scale targets below. */
import scaleStyles from '@/components/scales/scale-workspace.module.css';
import { AI_DOCUMENT_SYNTHESIS_KILL_SWITCH_KEY, isAiDocumentSynthesisEnabledValue } from '@/lib/ai-document-synthesis-kill-switch';
import { AI_PATIENT_INSIGHT_KILL_SWITCH_KEY, isAiPatientInsightEnabledValue } from '@/lib/ai-patient-insight-kill-switch';
import { AI_SMART_IMPORT_KILL_SWITCH_KEY, isAiSmartImportEnabledValue } from '@/lib/ai-smart-import-kill-switch';
import { db, type Checkup } from '@/lib/db';
import { readExemptionDescriptions } from '@/components/exemption-selector';
import { buildValidationMessage, type ValidatePatientExportResponse } from '@/lib/fse-validate-patient-contract';
import { FhirExportPrecheckError } from '@/lib/fhir/export-precheck';
import { buildFhirExportBlockingToast } from '@/lib/fhir/export-error-message';
import { useServiceRegister, useProstheticRegister, useTherapyRegister } from '@/lib/hooks/use-patient-registers';
import { useLiveQuery, useLiveQueryState } from '@/lib/live-query';
import { useConfirm } from '@/components/ui/confirm-dialog';
import { useToast } from '@/components/ui/toast-provider';
import { buildPatientReviewQueueSummary } from '@/lib/domain/documents/patient-review-queue-summary';
import {
    type PatientSmartImportProjectionCaptureInput,
    buildPatientSmartImportProjectionCaptureInput,
    countUsableSources,
} from '@/lib/domain/documents/patient-smart-import-projection-capture';
import { classifyInsightReadability } from '@/lib/patient-insight-view-model';
import { resolveStaticTerminology } from '@/lib/terminology';
import { projectFollowupSuggestions } from '@/lib/patient-followup-projection';
import { deriveOpenLoopProjection, type OpenLoop } from '@/lib/patient-open-loops';
import { buildPatientModuleRailGroups, filterTerritorialRailGroups } from '@/lib/patient-module-rail-mapping';
import { useTerritorialPacks } from '@/lib/territorial-pack-client';
import { patientIdentifierLabel } from '@/lib/patient-identifier-label';

/* These helpers are invoked only from explicit UI events. Keeping their
   time and navigation side effects outside render makes that boundary visible
   to React's purity checks. */
const DOCUMENT_SECTION_ANCHORS = ['document-synthesis', 'document-insights'] as const;
const DesktopChatConsent = dynamic(() => import('@/components/desktop-chat-consent').then(module => module.DesktopChatConsent), { loading: () => null });
const ClinicalRiverTimeline = dynamic(() => import('@/components/clinical-river-timeline').then(module => module.ClinicalRiverTimeline), { loading: () => null });
const ServicePackageProposals = dynamic(() => import('@/components/service-package-proposals'), { loading: () => null });
const SissWorkspace = dynamic(() => import('@/components/siss-workspace'), { loading: () => null });
const FseFolderHandoff = dynamic(() => import('@/components/fse-folder-handoff'), { loading: () => null });
const DocumentInsightsPanel = dynamic(() => import('@/components/document-insights-panel'), { loading: () => null });
const DocumentUpload = dynamic(() => import('@/components/document-upload'), { loading: () => null });
const FollowupSuggestions = dynamic(() => import('@/components/followup-suggestions'), { loading: () => null });
const PatientActionModal = dynamic(() => import('@/components/patient-action-modal'), { loading: () => null });

function buildObservationRequestId(loop: OpenLoop): string {
    return `${loop.kind}:${loop.sourceRef.id ?? loop.sourceRef.code ?? 'unknown'}:${Date.now()}`;
}

function localCalendarDay(timestampMs: number): string {
    const day = new Date(timestampMs);
    return `${day.getFullYear()}-${String(day.getMonth() + 1).padStart(2, '0')}-${String(day.getDate()).padStart(2, '0')}`;
}

function navigateToObservationForm(): void {
    window.location.assign('#parametri');
    requestAnimationFrame(() => document.getElementById('parametri')?.scrollIntoView({ behavior: 'smooth', block: 'start' }));
}

function RecordVisitCommand({ patientId }: { patientId: string }) {
    if (!useLocalVoiceConfigured()) return null;
    return <Link {...tooltipProps('Apre una nuova voce con la dettatura vocale locale')} href={`/patients/${patientId}/modules?voce=nuova#registrazione`} className="mf-button-secondary"><Mic size={15} aria-hidden="true" />Registra la visita</Link>;
}

function DraftReturn({ patientId }: { patientId: string }) {
    const count = useEntryDraftWords(patientId);
    return <Link {...tooltipProps('Riapre la voce non ancora registrata')} href={`/patients/${patientId}/modules?voce=nuova`} className="mf-draft-return"
        aria-label="Torna alla bozza" aria-describedby={count ? 'bozza-parole' : undefined}>
        <DraftIcon size={15} aria-hidden /> Torna alla bozza
        {count ? <span id="bozza-parole"><span aria-hidden>· </span>{count} {count === 1 ? 'parola' : 'parole'}</span> : null}
    </Link>;
}

function FolderTray({ children, kind }: { children: ReactNode; kind: 'diario' | 'attenzione' | 'modules' }) {
    const folder = useRuntimeTwinFolder();
    const active = kind === 'modules'
        ? folder !== null && !['quadro', 'diario', 'attenzione'].includes(folder)
        : folder === kind;
    return <div className={active ? `${surface.tray} ${disclosure.folderTray}` : disclosure.passthrough}
        data-record-tray={active ? folder : undefined}>{children}</div>;
}

export default function PatientDetailPage() {
    const { id } = useParams<{ id: string }>();
    const entryParam = useSearchParams().get('voce');
    return <PatientDetail key={id} id={id} entryParam={entryParam} />;
}

function PatientDetail({ id, entryParam }: { id: string; entryParam: string | null }) {
    const requested = entryParam === 'nuova';
    const entryId = requested ? null : entryParam;
    const [draftOnOpen, setDraftOnOpen] = useEntryDraftOnOpen(id);
    const [surfaceOpening, setSurfaceOpening] = useState<EntrySurfaceOpening | null>(null);
    const writing = requested || (draftOnOpen && !entryId) || surfaceOpening !== null;
    const savedDraft = useEntryDraftMarker(id);
    const [fullDiary, setFullDiary] = useState(false);
    const diaryControl = useRef<HTMLButtonElement>(null);
    const composerFocus = useRef<ClinicalEditorFocus>(null);
    const showFullDiary = () => {
        setFullDiary(true);
        requestAnimationFrame(() => {
            diaryControl.current?.scrollIntoView({ block: 'start' });
            diaryControl.current?.focus({ preventScroll: true });
        });
    };
    const returnFromDiary = () => {
        setFullDiary(false);
        requestAnimationFrame(() => composerFocus.current?.resume());
    };
    const [previousEntryId, setPreviousEntryId] = useState(entryId);
    const [openSource, setOpenSource] = useState<SheetSource | null>(() => entryId ? { kind: 'entry', id: entryId } : null);
    if (previousEntryId !== entryId) {
        setPreviousEntryId(entryId);
        setOpenSource(entryId ? { kind: 'entry', id: entryId } : null);
    }
    const sourceTrigger = useRef<HTMLElement | null>(null);
    const sourceSelection = {
        source: openSource,
        select(source: SheetSource) {
            sourceTrigger.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
            setOpenSource(source);
        },
        close() {
            setOpenSource(null);
            if (!writing) requestAnimationFrame(() => sourceTrigger.current?.focus());
        },
    };
    const [smartImportProposalCapture, setSmartImportProposalCapture] = useState<PatientSmartImportProjectionCaptureInput | null>(null);
    const [insightProposal, setInsightProposal] = useState<{ key: string; preview: PatientInsightCardPreview } | null>(null);
    const onInsightProposalChange = useCallback((key: string | null, preview?: PatientInsightCardPreview | null) => {
        setInsightProposal(key && preview ? { key, preview } : null);
    }, []);
    const [isExportModalOpen, setIsExportModalOpen] = useState(false);
    /* Whether this browser can actually hand a file to the system.
       Probed rather than assumed: the Web Share API accepts files on iOS, iPadOS
       and Safari on the Mac, and refuses them in several desktop browsers. A
       button that opens nothing is worse than an absent one, so the control is
       only drawn where the capability answers yes. */
    const [canShareFhirFile, setCanShareFhirFile] = useState(false);
    useEffect(() => {
        if (typeof navigator === 'undefined' || typeof navigator.canShare !== 'function') return;
        const probe = new File(['{}'], 'probe.json', { type: 'application/json' });
        setCanShareFhirFile(navigator.canShare({ files: [probe] }));
    }, []);
    const [observationPrefill, setObservationPrefill] = useState<ObservationPrefill | undefined>();
    /* One stable clock sample is sufficient for this read-only staleness
       projection; it must not change as a side effect of an unrelated render. */
    const [currentTimestampMs] = useState(() => Date.now());
    const confirm = useConfirm();
    const { showToast } = useToast();

    const { data: patient, loading: patientLoading, error: patientError, refresh: refreshPatient } = useLiveQueryState(() => readPatientSection(id, 'patient'), [id], undefined, ['patients']);
    const { data: diarySnapshot, loading: entriesLoading, error: entriesError, refresh: refreshEntries } = useLiveQueryState(
        async () => {
            const items = await readPatientSection(id, 'diary');
            const entries = items.sort((left, right) => new Date(right.date).getTime() - new Date(left.date).getTime());
            return { entries, readAt: new Date() };
        },
        [id], undefined, ['entries'],
    );
    const entries = diarySnapshot?.entries;
    const loadingSource = openSource?.kind === 'entry' && !entriesError && (entriesLoading || entries === undefined);
    const [visitReference, setVisitReference] = useState<ReturnType<typeof projectVisitReference>>();
    if (!visitReference && diarySnapshot && !entriesLoading && !entriesError) {
        setVisitReference(projectVisitReference(id, diarySnapshot.entries, diarySnapshot.readAt));
    }

    /* WUL-UIUX Fase 7: stesso filtro del builder (ne completati ne
       annullati): cosi nextCheckup, la sezione Follow-up e i conteggi condivisi
       raccontano lo stesso insieme, e un appuntamento annullato non compare piu
       come prossimo follow-up. */
    const { data: checkups, loading: checkupsLoading, error: checkupsError } = useLiveQueryState(
        async () => {
            const items = await readPatientSection(id, 'checkups');
            return items
                .filter((checkup: Checkup) => !checkup.deletedAt && checkup.status !== 'completed' && checkup.status !== 'cancelled')
                .sort((left, right) => new Date(left.date).getTime() - new Date(right.date).getTime());
        },
        [id], undefined, ['checkups'],
    );
    const followupRead = projectFollowupReadState({ data: checkups, loading: checkupsLoading, error: checkupsError });
    /* The sheet consumes metadata and stored summaries, not original file bytes. */
    const { data: attachmentSnapshot, loading: attachmentsLoading, error: attachmentsError, refresh: refreshAttachments } = useLiveQueryState(
        async () => ({ records: await readPatientSection(id, 'attachments'), readAt: new Date() }),
        [id], undefined, ['attachments'],
    );
    const attachments = attachmentSnapshot?.records;
    const therapyRegister = useTherapyRegister(id);
    const [coverageSlot, setCoverageSlot] = useState<HTMLElement | null>(null);
    const { data: therapySnapshot, loading: therapiesLoading, error: therapiesError } = therapyRegister;
    const therapies = therapySnapshot?.records;
    const activeTherapies = useMemo(
        () => therapies
            ?.filter((therapy) => therapy.status === 'active' && !therapy.deletedAt)
            .sort((left, right) => {
                const leftTime = left.startDate ? new Date(left.startDate).getTime() : 0;
                const rightTime = right.startDate ? new Date(right.startDate).getTime() : 0;
                return rightTime - leftTime;
            }),
        [therapies],
    );
    const { data: observationSnapshot, loading: observationsLoading, error: observationsError, refresh: refreshObservations } = useLiveQueryState(
        async () => ({ records: await readPatientSection(id, 'observations'), readAt: new Date() }),
        [id], undefined, ['observations'],
    );
    const observations = observationSnapshot?.records;
    const comparisonTime = Math.max(currentTimestampMs,
        diarySnapshot?.readAt.getTime() ?? 0, therapySnapshot?.readAt.getTime() ?? 0,
        attachmentSnapshot?.readAt.getTime() ?? 0, observationSnapshot?.readAt.getTime() ?? 0);
    const comparisonReadAt = useMemo(() => new Date(comparisonTime), [comparisonTime]);
    const serviceRegister = useServiceRegister(id);
    const { data: servicePrescriptions, items: servicePrescriptionItems } = serviceRegister;
    const prostheticRegister = useProstheticRegister(id);
    const { data: prostheticPrescriptions, error: prostheticPrescriptionsError } = prostheticRegister;
    const serviceCatalogItemIds = (servicePrescriptionItems ?? [])
        .map((item) => item.catalogEntryId)
        .filter((catalogEntryId): catalogEntryId is string => Boolean(catalogEntryId))
        .sort()
        .join('|');
    const linkedServiceCatalogEntries = useLiveQuery(
        async () => {
            const ids = [...new Set(serviceCatalogItemIds.split('|').filter(Boolean))];
            return (await Promise.all(ids.map((catalogEntryId) => db.serviceCatalogEntries.get(catalogEntryId))))
                .filter((entry): entry is NonNullable<typeof entry> => Boolean(entry));
        },
        [serviceCatalogItemIds], undefined, ['service_catalog_entries'],
    );
    // Un'unica lettura alimenta l'ultima osservazione e la sua variazione.
    const datedObservations = useMemo(
        () => observations
            ?.filter((observation) => !observation.deletedAt && observation.observedAt)
            .sort((left, right) => new Date(right.observedAt).getTime() - new Date(left.observedAt).getTime()),
        [observations],
    );
    const latestObservation = datedObservations?.[0];
    /* WUL-UIUX: conteggi leggeri per i chip delle sezioni collassabili. */
    const prestazioniCount = servicePrescriptions?.length;
    const protesicaCount = prostheticPrescriptions?.length;
    const siss = useSissHandoff({ patientId: id });
    const territorialPacks = useTerritorialPacks();
    const sissHandoffCount = useLiveQuery(
        () => territorialPacks.lombardy ? db.sissHandoffs.query({ patientId: id }).count() : undefined,
        [id, territorialPacks.lombardy], undefined, ['siss_handoff_events'],
    );
    const { data: documentSynthesisKillSwitch, loading: documentSynthesisKillSwitchLoading } = useLiveQueryState(
        () => db.settings.get(AI_DOCUMENT_SYNTHESIS_KILL_SWITCH_KEY, { signal: db.getSessionReadSignal() }),
        [], undefined, ['settings'],
    );
    /* LUME-104/68: non derivare lo stato fail-closed del pannello mentre
       la preferenza e ancora in caricamento: aprirebbe la sezione per un falso
       "bloccato" e CollapsibleSection, correttamente, non la richiuderebbe. */
    const { data: patientInsightKillSwitch, loading: patientInsightKillSwitchLoading } = useLiveQueryState(
        () => db.settings.get(AI_PATIENT_INSIGHT_KILL_SWITCH_KEY),
        [], undefined, ['settings'],
    );
    const smartImportKillSwitch = useLiveQuery(
        () => db.settings.get(AI_SMART_IMPORT_KILL_SWITCH_KEY),
        [], undefined, ['settings'],
    );
    const exemptionCodes = Array.isArray(patient?.exemptions) ? patient.exemptions : [];
    const exemptionDetails = useLiveQuery(
        async () => [...(await readExemptionDescriptions(exemptionCodes))].map(([code, description]) => ({ code, description })),
        [exemptionCodes.join('|')], undefined, ['exemptions'],
    );

    const patientSummary = useMemo(() => {
        if (!patient || !visitReference || !servicePrescriptions || !servicePrescriptionItems) return;
        const summaryEntries = entriesError ? null : entries;
        const summaryTherapies = therapiesError ? null : therapies;
        const summaryObservations = observationsError ? null : observations;
        const summaryCheckups = checkupsError ? null : checkups;
        const summaryAttachments = attachmentsError ? null : attachments;
        const devices = prostheticPrescriptionsError ? null : prostheticPrescriptions;
        if (summaryEntries === undefined || summaryTherapies === undefined || summaryObservations === undefined
            || summaryCheckups === undefined || summaryAttachments === undefined || devices === undefined) return;
        return projectPatientSummary({
            patient, reference: visitReference, readAt: comparisonReadAt, entries: summaryEntries,
            therapies: summaryTherapies, observations: summaryObservations, checkups: summaryCheckups,
            attachments: summaryAttachments, servicePrescriptions, servicePrescriptionItems, prostheticPrescriptions: devices,
        });
    }, [patient, visitReference, comparisonReadAt, entries, entriesError, therapies, therapiesError, observations, observationsError,
        checkups, checkupsError, attachments, attachmentsError, servicePrescriptions, servicePrescriptionItems, prostheticPrescriptions, prostheticPrescriptionsError]);
    const openSummarySource = (source: SummarySource) => {
        if (source.kind === 'document') sourceSelection.select({ kind: 'document', id: source.attachmentId });
        else if (source.kind === 'record' && source.table === 'entries') sourceSelection.select({ kind: 'entry', id: source.id });
        else {
            const anchor = summarySourceAnchor(source);
            if (anchor) window.location.hash = anchor;
        }
    };
    const openLoopProjection = useMemo(
        () => servicePrescriptionItems && servicePrescriptions && observations
            ? deriveOpenLoopProjection({
                items: servicePrescriptionItems,
                prescriptions: servicePrescriptions,
                observations,
                now: new Date(),
            })
            : { groups: [], standaloneLoops: [] },
        [observations, servicePrescriptionItems, servicePrescriptions],
    );
    const serviceCatalogById = useMemo(
        () => new Map((linkedServiceCatalogEntries ?? []).map((entry) => [entry.id, entry])),
        [linkedServiceCatalogEntries],
    );
    /* Smart Import production receives one pure host projection. The
       legacy generator/apply service is deliberately absent from this page. */
    const smartImportFabricCaptureInput = useMemo(
        () => patient && entries && attachments && activeTherapies
            ? buildPatientSmartImportProjectionCaptureInput(patient, entries, attachments, activeTherapies)
            : null,
        [patient, entries, attachments, activeTherapies],
    );

    if (!patient) {
        return (
            <Kree8WorkspaceShell title="Scheda paziente">
                {patientError ? <ViewState state="error" title="Impossibile leggere la scheda paziente." action={{ label: 'Riprova', onClick: refreshPatient }} />
                    : patientLoading ? <ViewState state="loading" title="Caricamento scheda paziente…" />
                        : <ViewState state="unavailable" title="Paziente non disponibile." />}
            </Kree8WorkspaceShell>
        );
    }

    const diagnosisItems = Array.isArray(patient.diagnoses) ? patient.diagnoses : [];
    const documentInsights = Array.isArray(patient.documentInsights) ? patient.documentInsights : [];
    const birthDateLabel = patient.birthDate && patient.birthDatePrecision !== 'unknown'
        ? new Date(patient.birthDate).toLocaleDateString('it-IT')
        : patient.birthYear ? `Anno stimato: ${patient.birthYear}` : 'Non disponibile';
    const ageLabel = patientAgeLabel(patient, new Date(currentTimestampMs)) ?? 'Età non disponibile';
    const activeEntries = (entries ?? []).filter((entry) => !entry.deletedAt);
    const nonScaleEntries = activeEntries.filter((entry) => entry.type !== 'scale');
    const scaleEntries = activeEntries.filter((entry) => entry.type === 'scale');
    // Keep deleted evaluations available to the existing audited restore flow.
    const scaleHistoryEntries = (entries ?? []).filter((entry) => entry.type === 'scale');
    /* WUL-UIUX: il Diario non deve mostrare le compilazioni scala (hanno
       la loro sezione). Manteniamo le voci cancellate per il toggle audit interno
       di Timeline; filtriamo solo il tipo scala, cosi il conteggio del chip torna. */
    const timelineDocuments = { patientId: id, files: attachmentsError || attachmentsLoading ? undefined : attachments, refresh: refreshAttachments };
    const timelineEntries = entries?.filter((entry) => entry.type !== 'scale');
    // Proiezione read-only dei follow-up suggeriti dai documenti (nessun auto-write).
    const followupSuggestions = projectFollowupSuggestions(documentInsights);
    const openObservationForm = (loop: OpenLoop) => {
        const requestId = buildObservationRequestId(loop);
        let prefill: ObservationPrefill = { requestId };

        if (loop.kind === 'results_pending' && loop.sourceRef.id) {
            const item = servicePrescriptionItems?.find((candidate) => candidate.id === loop.sourceRef.id);
            const catalogEntry = item?.catalogEntryId ? serviceCatalogById.get(item.catalogEntryId) : undefined;
            const codeSystem = item?.codeSystem ?? catalogEntry?.codeSystem;
            const code = item?.serviceCode ?? catalogEntry?.serviceCode;
            const terminology = codeSystem?.trim().toUpperCase() === 'LOINC' && code
                ? resolveStaticTerminology('LOINC', code)
                : null;
            prefill = {
                requestId,
                codeSystem: terminology ? 'LOINC' : undefined,
                code: terminology?.code,
                display: terminology?.displayIt ?? terminology?.display ?? item?.catalogDisplayName ?? catalogEntry?.displayName,
                unitCode: terminology?.defaultUnit,
                servicePrescriptionItemId: item?.id,
                servicePrescriptionItem: item ? {
                    id: item.id,
                    serviceName: item.serviceName,
                    prescriptionDate: item.createdAt,
                } : undefined,
            };
        }

        if (loop.kind === 'series_stalled') {
            const latest = (observations ?? [])
                .filter((observation) => !observation.deletedAt
                    && observation.codeSystem === loop.sourceRef.codeSystem
                    && observation.code === loop.sourceRef.code)
                .sort((left, right) => new Date(right.observedAt).getTime() - new Date(left.observedAt).getTime())[0];
            if (latest) {
                prefill = {
                    requestId,
                    codeSystem: latest.codeSystem === 'LOINC' ? 'LOINC' : undefined,
                    code: latest.code,
                    display: latest.display,
                    unitCode: latest.unitCode,
                };
            }
        }

        setObservationPrefill(prefill);
        navigateToObservationForm();
    };
    /* WUL-262: review-queue summary derived from the same data the panels
       below already receive: read-only aggregation, no automatic write. */
    const attachmentItems = attachments ?? [];
    const attachmentsWithTextCount = attachmentItems.filter((attachment) => attachment.summarySnapshot?.trim()).length;
    const smartImportSourceCount = countUsableSources(patient, entries, attachmentsWithTextCount);
    // Staleness insight: l'insight e piu vecchio dell'ultimo dato clinico? Euristica
    // sui timestamp gia caricati. Epsilon di 5s per non falsare subito dopo la
    // generazione (la stessa update bumpa patient.updatedAt insieme a generatedAt).
    const insightGeneratedAt = patient.aiSummaryGeneratedAt ? new Date(patient.aiSummaryGeneratedAt).getTime() : null;
    const clinicalTimestamps: number[] = [
        patient.updatedAt ? new Date(patient.updatedAt).getTime() : 0,
        ...activeEntries.map((entry) => (entry.date ? new Date(entry.date).getTime() : 0)),
        ...(activeTherapies ?? []).map((therapy) => new Date(therapy.updatedAt ?? therapy.startDate ?? therapy.createdAt).getTime()),
        /* WUL-UIUX: usa il max tra prelievo e registrazione, cosi una misura
           retrodatata trascritta oggi rende comunque stale l'insight. */
        latestObservation
            ? Math.max(
                latestObservation.observedAt ? new Date(latestObservation.observedAt).getTime() : 0,
                latestObservation.createdAt ? new Date(latestObservation.createdAt).getTime() : 0,
            )
            : 0,
    ];
    const maxClinicalTimestamp = clinicalTimestamps.reduce((max, value) => (value > max ? value : max), 0);
    const insightStale = Boolean(patient.aiSummary?.trim())
        && insightGeneratedAt !== null
        && maxClinicalTimestamp > insightGeneratedAt + 5000;
    const currentInsightPreview = insightProposal?.key === `${patient.id}:${patient.version ?? 'unknown'}` ? insightProposal.preview : null;
    const hasInsightProposal = currentInsightPreview !== null;
    const reviewQueueProjection = buildPatientReviewQueueSummary({
        insight: {
            enabled: isAiPatientInsightEnabledValue(patientInsightKillSwitch?.value),
            hasSummary: Boolean(patient.aiSummary?.trim()),
            stale: insightStale,
            readable: classifyInsightReadability(patient.aiSummary) !== 'unreadable',
        },
        evidence: documentInsights.map((insight) => ({
            qualityLevel: insight.quality?.level,
            appliedDiagnosesCount: insight.autofill?.appliedDiagnoses?.length ?? 0,
        })),
        smartImport: {
            enabled: isAiSmartImportEnabledValue(smartImportKillSwitch?.value),
            sourceCount: smartImportSourceCount,
        },
        archive: {
            attachmentsCount: attachmentItems.length,
            missingTextCount: attachmentItems.length - attachmentsWithTextCount,
        },
    });
    /* WUL-678: route existing review actions to their presented domain, without changing queue state. */
    const reviewQueueSummary = {
        ...reviewQueueProjection,
        rows: reviewQueueProjection.rows.map((row) => row.anchor && (row.id === 'insight' || row.id === 'smart-import')
            ? { ...row, anchor: row.id === 'insight' ? '#patient-insight' : '#smart-import' }
            : row.anchor && row.id === 'evidence' && documentInsights.length > 0
                ? { ...row, anchor: '#document-insights' }
                : row),
    };
    const reviewQueueAttentionRows = reviewQueueSummary.rows.filter((row) =>
        ['da-rivedere', 'bloccato', 'serve-testo'].includes(row.state),
    );
    const updatedLabel = new Date(patient.updatedAt).toLocaleDateString('it-IT', { day: '2-digit', month: '2-digit', year: 'numeric' });
    const openLoopCount = openLoopProjection.groups.reduce((total, group) => total + group.loops.length, 0)
        + openLoopProjection.standaloneLoops.length;
    /* WUL-560 L7B / D-WebRail-01: ordine raggruppato esplicito; ogni
       oggetto conserva href, label e meta del caller senza binding inferiti. */
    const scaleCount = entries !== undefined ? formatCountLabel(scaleEntries.length, 'valutazione', 'valutazioni') : undefined;
    const sissCount = sissHandoffCount !== undefined && sissHandoffCount > 0 ? formatCountLabel(sissHandoffCount, 'passaggio registrato', 'passaggi registrati') : undefined;
    const eventCount = entries !== undefined && checkups !== undefined ? formatCountLabel(nonScaleEntries.length + checkups.length + documentInsights.length, 'evento', 'eventi') : undefined;
    const diaryCount = entries !== undefined ? formatCountLabel(nonScaleEntries.length, 'voce', 'voci') : undefined;
    const workspaceNavItems: Kree8WorkspaceNavItem[] = [
        { href: '#quadro', label: 'Quadro' },
        { href: '#attenzione', label: 'Attenzione', meta: formatCountLabel(reviewQueueSummary.attentionCount + openLoopCount + Number(hasInsightProposal), 'elemento', 'elementi') },
        { href: '#identita', label: 'Anagrafica' },
        { href: '#clinica', label: 'Clinica', meta: formatCountLabel(diagnosisItems.length, 'diagnosi', 'diagnosi') },
        { href: '#amministrazione', label: 'Amministrazione', meta: formatCountLabel(exemptionCodes.length, 'esenzione', 'esenzioni') },
        { href: '#parametri', label: 'Parametri', meta: observations?.length.toString() },
        { href: '#terapie', label: 'Terapie', meta: therapies?.filter(therapy => therapy.status === 'active').length.toString() },
        { href: '#prestazioni', label: 'Prestazioni', meta: prestazioniCount !== undefined ? formatCountLabel(prestazioniCount, 'prestazione totale', 'prestazioni totali') : undefined },
        { href: '#protesica', label: 'Protesica', meta: protesicaCount !== undefined ? formatCountLabel(protesicaCount, 'prescrizione', 'prescrizioni') : undefined },
        { href: '#scale', label: 'Scale', meta: scaleCount },
        { href: '#documenti', label: 'Documenti', meta: attachments === undefined || attachmentsError ? undefined : String(attachmentItems.length) },
        { href: '#siss', label: 'SISS e FSE', meta: sissCount },
        { href: '#timeline', label: 'Timeline', meta: eventCount },
        { href: '#diario', label: 'Diario', meta: diaryCount },
        { href: '#follow-up', label: 'Follow-up', meta: followupRead.count },
    ];
    const hasSissId = normalizeSissPatientTaxCode(patient.taxCode, patient.identifierType) !== null;
    const missingIdentity = 'Aggiungi un codice fiscale, STP o ENI in anagrafica';
    const portalStrip = (action: 'prescription.create' | 'prosthetics.open', label: string, caption: string) => territorialPacks.lombardy && (
        <div className="mb-3 flex flex-wrap items-center gap-2">
            <button type="button" className="mf-button-secondary" disabled={!hasSissId || Boolean(siss.activeAction)}
                {...tooltipProps(hasSissId ? getSissActionDescriptor(action).tooltip : missingIdentity)} onClick={() => void siss.launch(action)}>
                {label} <ExternalLink size={15} aria-hidden />
            </button>
            <p className="type-meta">{caption}</p>
        </div>
    );
    const workspaceNavGroups = filterTerritorialRailGroups(buildPatientModuleRailGroups(workspaceNavItems), territorialPacks);

    /* Validates against the FSE and builds the bundle, or returns null
       when the export must not proceed.
       Extracted so downloading and sharing take the same road: the native
       client already separates preparing the bundle from handing it over
       (prepareFHIRExport writes the file, ShareLink passes it to the system),
       and the check that blocks on FSE errors must not have two copies that can
       drift apart. */
    const prepareFhirExport = async (): Promise<{ file: File } | null> => {
        const validationResponse = await fetch(`/api/fse/validate-patient?patientId=${encodeURIComponent(id)}`);
        if (!validationResponse.ok) {
            throw new Error('Validation pre-check failed');
        }
        const validation = await validationResponse.json() as ValidatePatientExportResponse;

        if (validation.hasErrors) {
            showToast({
                tone: 'error',
                title: 'Esportazione bloccata: correggi i dati segnalati dal controllo locale',
                description: buildValidationMessage(validation),
            });
            return null;
        }

        if (validation.hasWarnings) {
            const { confirmed } = await confirm({
                title: 'Controllo locale dell\'esportazione: avvisi',
                message: `${buildValidationMessage(validation)}\n\nVuoi esportare comunque?`,
                confirmLabel: 'Esporta comunque',
            });
            if (!confirmed) return null;
        }

        const { generatePatientBundle, buildFhirDiagnosisWarningMessage } = await import('@/lib/fhir/bundle-generator');
        const bundle = await generatePatientBundle(id, async (warnings) => {
            const { confirmed } = await confirm({
                title: 'Diagnosi esportate senza codifica',
                message: buildFhirDiagnosisWarningMessage(warnings),
                confirmLabel: 'Esporta comunque',
            });
            return confirmed;
        });
        if (!bundle) return null;
        const jsonString = JSON.stringify(bundle, null, 2);
        const fileName = `patient-${patient.lastName}-${patient.firstName}-fhir.json`;
        return { file: new File([jsonString], fileName, { type: 'application/json' }) };
    };

    const handleExportConfirm = async () => {
        try {
            const prepared = await prepareFhirExport();
            if (!prepared) return;

            const url = URL.createObjectURL(prepared.file);
            const anchor = document.createElement('a');
            anchor.href = url;
            anchor.download = prepared.file.name;
            document.body.appendChild(anchor);
            anchor.click();
            document.body.removeChild(anchor);
            URL.revokeObjectURL(url);

            showToast('Esportazione FHIR completata.', 'success');
        } catch (error) {
            if (error instanceof FhirExportPrecheckError) {
                const entry = error.category === 'scale' ? await db.entries.get(error.recordId) : undefined;
                showToast(buildFhirExportBlockingToast(error, entry?.patientId === id ? entry : undefined));
                return;
            }
            console.error('Export failed', error);
            showToast("Errore durante l'esportazione.", 'error');
        }
    };

    /* The counterpart of the native ShareLink: hand the bundle to the
       system so it can go to Mail, AirDrop or Files, instead of only landing in
       the downloads folder. Same FSE gate as the export, because sharing a
       bundle the validator rejected would be the same mistake with a wider
       blast radius. */
    const handleShareFhir = async () => {
        try {
            const prepared = await prepareFhirExport();
            if (!prepared) return;
            await navigator.share({
                files: [prepared.file],
                title: `FHIR ${patientDisplayName(patient)}`,
            });
        } catch (error) {
            if (error instanceof FhirExportPrecheckError) {
                const entry = error.category === 'scale' ? await db.entries.get(error.recordId) : undefined;
                showToast(buildFhirExportBlockingToast(error, entry?.patientId === id ? entry : undefined));
                return;
            }
            // Dismissing the system sheet is a decision, not a failure.
            if (error instanceof DOMException && error.name === 'AbortError') return;
            console.error('Share failed', error);
            showToast('Errore durante la condivisione.', 'error');
        }
    };

    const handleReportPdf = async () => {
        const [reportTherapies, reportObservations, reportService] = await Promise.all([
            db.therapies.query({ patientId: id }).toArray(), db.observations.query({ patientId: id }).toArray(), import('@/lib/report-service'),
        ]);
        await reportService.generatePatientReport(patient, nonScaleEntries, scaleEntries, reportTherapies, reportObservations);
    };

    const handleSendToCodex = async () => {
        if (!patient.taxCode?.trim()) {
            showToast('Codice fiscale mancante: completa anagrafica prima di inviare a Codex.', 'error');
            return;
        }
        try {
            const { buildAgentPatientContextPayload, sendPatientContextToLocalKit } = await import('@/lib/agent-local-kit-context-client');
            const [contextTherapies, contextObservations] = await Promise.all([
                db.therapies.query({ patientId: id }).toArray(),
                db.observations.query({ patientId: id }).toArray(),
            ]);
            const payload = buildAgentPatientContextPayload({
                patient,
                entries: nonScaleEntries,
                therapies: contextTherapies,
                observations: contextObservations,
                checkups: checkups ?? [],
                exemptionCodes,
            });
            if (!payload) {
                showToast('Impossibile preparare il contesto del paziente per Codex.', 'error');
                return;
            }
            const result = await sendPatientContextToLocalKit(payload, patient);
            if (!result.ok) {
                if (result.code === 'LOCAL_KIT_INACTIVE') {
                    showToast('Collega e attiva Codex in Impostazioni · Agenti.', 'error');
                    return;
                }
                if (result.code === 'LOCAL_KIT_RECONNECT') {
                    showToast('Impossibile scrivere nella cartella del kit di Codex.', 'error');
                    return;
                }
                showToast('Impossibile inviare il contesto a Codex.', 'error');
                return;
            }
            showToast('Contesto pronto in Codex per 24 ore. Nelle note restano i nomi di chi non è in anagrafica.', 'success');
        } catch {
            showToast('Impossibile inviare il contesto a Codex.', 'error');
        }
    };

    return (
        <Kree8WorkspaceShell
            variant="clinical"
            writing={writing}
            eyebrow="Scheda clinica"
            title={patientDisplayName(patient) || patient.taxCode}
            parent={{ href: '/?area=incarico', label: 'Pazienti' }}
            patientAtoms={[
                patient.taxCode ? `Codice ${patient.taxCode}` : 'Codice non disponibile',
                ageLabel,
                `Aggiornato ${updatedLabel}`,
            ]}
            patientDetails={{
                ...patientAllergiesForHeader(patient.allergies),
                birthDateLabel: patient.birthDate ? birthDateLabel : patient.birthYear ? `anno stimato ${patient.birthYear}` : undefined,
                ageLabel: patientAgeLabel(patient, new Date(currentTimestampMs)) ?? undefined,
                taxCode: patient.taxCode || undefined,
                exemptions: exemptionCodes,
                adi: patient.isAdi === true,
                identifierLabel: patientIdentifierLabel(patient.taxCode, patient.identifierType),
                identifierAbsent: !patient.taxCode,
            }}
            recordVisit={{ id, reference: visitReference?.latest ?? undefined, today: comparisonReadAt, proposals: Number(hasInsightProposal) }}
            prescriptionAction={!writing ? <><PatientSheetMenu label="Prescrivi" trigger={props => <button {...tooltipProps('Apre i servizi SISS e i moduli di prescrizione')} {...props} className="mf-button-secondary"><ClipboardPenLine size={15} aria-hidden />Prescrivi</button>}>
                {territorialPacks.lombardy && <>
                    <div className="type-meta px-3 py-1">Apri sul SISS · CF copiato</div>
                    {SISS_ACTION_LIST.filter(item => item.inPrescribeMenu).map(item => (
                        <button key={item.action} type="button" role="menuitem" tabIndex={-1} className="mf-popover-row"
                            disabled={!hasSissId || Boolean(siss.activeAction)} {...tooltipProps(hasSissId ? item.tooltip : missingIdentity)}
                            onClick={() => void siss.launch(item.action)}>
                            {item.shortLabel}<ExternalLink size={15} aria-hidden />
                        </button>
                    ))}
                    <a {...tooltipProps('Porta alla sezione SISS con i dati da copiare')} href="#siss" role="menuitem" tabIndex={-1} className="mf-popover-row">Tutti i servizi SISS e dati da copiare</a>
                    <hr className="my-1" />
                    <div className="type-meta px-3 py-1">Registra in cartella</div>
                </>}
                <a {...tooltipProps('Apre il modulo delle prestazioni prescritte')} href="#prestazioni" role="menuitem" tabIndex={-1} className="mf-popover-row">Prescrizione di una prestazione</a>
                {workspaceNavGroups.some(group => group.items.some(item => item.href === '#protesica')) ? <a {...tooltipProps('Apre il diario degli ausili e delle prescrizioni protesiche')} href="#protesica" role="menuitem" tabIndex={-1} className="mf-popover-row">Prescrizione protesica</a> : null}
            </PatientSheetMenu><RecordVisitCommand patientId={id} /></> : undefined}
            navGroups={workspaceNavGroups}
            headerActions={(
                <>
                {writing ? <Link {...tooltipProps('Chiude la bozza e torna alla scheda; la bozza resta salvata sul dispositivo')} href={`/patients/${id}/modules`} data-closes-form className="mf-button-secondary" aria-label="Chiudi la voce" onClick={() => { setDraftOnOpen(false); setSurfaceOpening(null); setOpenSource(null); setFullDiary(false); }}><ArrowLeft size={16} aria-hidden="true" /><span>Chiudi la voce</span></Link> : null}
                {!writing ? <PatientHeaderActions key={`${patient.id}:${patient.ambulatoryId ?? ''}`}
                    patientId={patient.id} ambulatoryId={patient.ambulatoryId ?? null} checkups={checkups ?? []}
                    patientLabel={patientDisplayName(patient, 'given-first')}
                    editHref={`/patients/${id}/edit`}
                    canShareFhirFile={canShareFhirFile}
                    onExportFhir={() => setIsExportModalOpen(true)}
                    onShareFhir={handleShareFhir}
                    onReportPdf={handleReportPdf}
                    desktopChat={<DesktopChatConsent key={patient.id} patient={patient} documents={attachmentItems} />}
                    onSendToCodex={handleSendToCodex}
                /> : null}
                </>
            )}
        >
            {savedDraft && !writing ? <DraftReturn patientId={id} /> : null}
            <div className={workspaceStyles.clinicalStack}>
                {writing && loadingSource ? <p role="status">Caricamento della voce…</p> : null}
                <EntrySurface writing={writing} hasDraft={savedDraft} opening={surfaceOpening} onOpen={setSurfaceOpening} focusRef={composerFocus}
                    sources={loadingSource ? undefined : sourceSelection} entries={entriesError ? undefined : entries}
                    chat={<DesktopChatConsent key={patient.id} patient={patient} documents={[]} paged={false} />} />
                <FolderTray kind="attenzione">
                <section id="attenzione" className={workspaceStyles.attentionBand} data-has-attention={reviewQueueSummary.attentionCount + openLoopCount > 0 || hasInsightProposal} aria-labelledby="attention-title" data-testid="lume-scheda-attention">
                    <div className={workspaceStyles.attentionHead}>
                        <div className={disclosure.attentionHeading}>

                            <span className={`${surface.islandIcon} ${disclosure.folderOnly}`} aria-hidden="true"><Activity size={16} /></span>
                            <h2 id="attention-title" className={workspaceStyles.sectionTitle}>{'Da rivedere'}</h2>
                            <span className={disclosure.folderOnly}>
                                {formatCountLabel(reviewQueueSummary.attentionCount + openLoopCount + Number(hasInsightProposal), 'elemento', 'elementi')}
                            </span>
                        </div>
                    </div>
                    <div className={workspaceStyles.attentionContent}>
                        <div className={workspaceStyles.attentionList}>
                            {reviewQueueSummary.attentionCount > 0 ? (
                                <div data-lume-clinical-state="warning">
                                    <PatientReviewQueueSummaryPanel
                                        summary={{ ...reviewQueueSummary, rows: reviewQueueAttentionRows }}
                                        embedded
                                    />
                                </div>
                            ) : null}
                            {openLoopProjection.groups.map((group) => (
                                <AttentionGroup
                                    key={group.prescriptionId}
                                    group={group}
                                    onInsertResult={openObservationForm}
                                />
                            ))}
                            {openLoopProjection.standaloneLoops.map((loop) => {
                                const status = loop.kind === 'series_stalled'
                                    ? `ultima ${loop.status.sinceDate.toLocaleDateString('it-IT', { day: '2-digit', month: '2-digit' })} · tipica ~${Math.round(loop.status.typicalIntervalDays)} gg`
                                    : `atteso da ${loop.status.elapsedDays} gg`;
                                return (
                                    <button {...tooltipProps('Apre il modulo per inserire il dato atteso')}
                                        key={`${loop.kind}:${loop.sourceRef.id ?? `${loop.sourceRef.codeSystem}:${loop.sourceRef.code}`}`}
                                        type="button"
                                        className={`${workspaceStyles.attentionRow} ${workspaceStyles.attentionRowButton}`}
                                        aria-label={`${loop.label}: ${loop.kind === 'series_stalled' ? 'inserisci misura' : 'inserisci risultato'}`}
                                        onClick={() => openObservationForm(loop)}
                                        data-lume-clinical-state="warning"
                                    >
                                        <span className={workspaceStyles.attentionMarker} aria-hidden="true" />
                                        <span>
                                            <span className={workspaceStyles.attentionTitle}>{loop.label}</span>
                                            {loop.kind === 'series_stalled' ? <span className={workspaceStyles.attentionNote}>serie interrotta</span> : null}
                                        </span>
                                        <span className={workspaceStyles.attentionStatus}>
                                            <span className="lume-registro" data-testid="lume-register-value">{status}</span>
                                            <ChevronRight size={14} aria-hidden="true" />
                                        </span>
                                    </button>
                                );
                            })}
                            {!hasInsightProposal && reviewQueueSummary.attentionCount === 0
                                && openLoopProjection.groups.length === 0
                                && openLoopProjection.standaloneLoops.length === 0 ? (
                                <p className={workspaceStyles.mutedText}>Nessuna decisione o attesa aperta al momento.</p>
                            ) : null}
                        </div>
                    </div>
                    <PatientClinicalSupport patient={patient} enabled={isAiPatientInsightEnabledValue(patientInsightKillSwitch?.value)} stale={insightStale} onProposalChange={onInsightProposalChange} />
                </section>

                </FolderTray>

                <PluginLocalUiNavigation key={id} patientId={id} patientVersion={patient.version} patientLabel={patientDisplayName(patient, 'given-first')} />
                <FolderTray kind="diario">
                <PatientSynopticSheet
                    clinicalSupport={<><div ref={setCoverageSlot} /><PatientProposalsSummary hasInsightProposal={hasInsightProposal} patientId={patient.id} preview={currentInsightPreview}
                            hasSmartImportProposal={smartImportProposalCapture !== null && smartImportProposalCapture === smartImportFabricCaptureInput} /></>}
                    therapyChanges={therapyChangesSinceVisit(id, therapiesError ? undefined : therapies, visitReference, comparisonReadAt)}
                    notesContent={<PatientProfileNotes patientId={id} patientVersion={patient.version} />}
                    problems={{ data: diagnosisItems, loading: patientLoading, error: patientError }}
                    therapies={{ data: activeTherapies, loading: therapiesLoading, error: therapiesError }}
                    diary={<Timeline documents={timelineDocuments} entries={timelineEntries} readFailed={Boolean(entriesError)} onRetry={refreshEntries} patientDiary section={{
                        id: 'diario',
                        title: 'Diario clinico',
                        count: diaryCount,
                        defaultOpen: true,
                        surfaceClassName: workspaceStyles.clinicalSection,
                        keepMounted: true,
                    }} />}
                    writing={writing}
                    diaryTools={writing ? { full: fullDiary, control: diaryControl, show: showFullDiary, resume: returnFromDiary } : undefined}
                    sources={loadingSource ? <p role="status">Caricamento della voce…</p> : <PatientSheetSources patientId={id} selection={sourceSelection} entries={entriesError ? undefined : entries} data={attachments} loading={attachmentsLoading} error={attachmentsError}
                        onRefresh={refreshAttachments} archiveLink />}
                    activity={<PatientSheetActivity patientId={id} reference={visitReference} now={comparisonReadAt}
                        entries={entriesError ? undefined : entries} therapies={therapiesError ? undefined : therapies}
                        measures={observationsError ? undefined : observations} summary={patientSummary}
                        unavailable={Boolean(entriesError || therapiesError || observationsError || attachmentsError)}
                        loading={entries === undefined || therapies === undefined || observations === undefined || attachments === undefined}
                        showFullDiary={writing ? showFullDiary : undefined}
                        openDiary={entryId => sourceSelection.select({ kind: 'entry', id: entryId })}
                        openSource={openSummarySource}
                        proposalDate={patient.aiSummary?.trim() ? patient.aiSummaryGeneratedAt : undefined} />}
                    measures={{ data: observations, loading: observationsLoading, error: observationsError }}
                    checkups={{ data: checkups, loading: checkupsLoading, error: checkupsError }}
                    summary={patientSummary}
                    openSource={openSummarySource}
                />
                {!writing && patient.id === id && entries && <DiaryCoverage patient={patient} entries={entries} slot={coverageSlot} />}

                </FolderTray>

                <FolderTray kind="modules">
                {(['anagrafica', 'clinica', 'amministrazione'] as const).map((domain) => (
                    <CollapsibleSection key={domain} id={domain === 'anagrafica' ? 'identita' : domain}
                        title={domain === 'anagrafica' ? 'Anagrafica' : domain === 'clinica' ? 'Clinica' : 'Amministrazione'}
                        icon={domain === 'anagrafica' ? UserRound : domain === 'clinica' ? HeartPulse : FolderOpen}
                        surfaceClassName={`${workspaceStyles.clinicalSection} ${disclosure.domainSection}`} defaultOpen={domain === 'anagrafica'}>
                        <PatientIdentityLens variant="reader" domain={domain} patient={patient}
                            ageLabel={ageLabel} birthDateLabel={birthDateLabel} diagnoses={diagnosisItems}
                            exemptions={exemptionCodes} exemptionDetails={exemptionDetails ?? []} />
                    </CollapsibleSection>
                ))}

                <CollapsibleSection
                    id="timeline"
                    title="Timeline clinica"
                    icon={History}
                    count={eventCount}
                    summary="Diario, controlli e referti in ordine cronologico."
                    surfaceClassName={workspaceStyles.clinicalSection}
                >
                    <ClinicalRiverTimeline entries={entries === undefined ? undefined : nonScaleEntries} checkups={checkups}
                        checkupsUnavailable={Boolean(checkupsError) && checkups === undefined}
                        entriesUnavailable={Boolean(entriesError) && entries === undefined} documentInsights={documentInsights} />
                </CollapsibleSection>

                    <TherapyManager patientId={id} patient={patient} register={therapyRegister} embedded surfaceClassName={workspaceStyles.clinicalSection}
                        before={<>{portalStrip('prescription.create', 'Apri PRREG (CF copiato)', 'La ricetta si emette su PRREG.')}<PluginPrescribingGuide /></>} />

                    <ServicePrescriptionManager patientId={id} register={serviceRegister} embedded surfaceClassName={workspaceStyles.clinicalSection}
                        before={territorialPacks.lombardy ? <>{portalStrip('prescription.create', 'Prescrivi su PRREG (CF copiato)', 'Registro locale di richieste, prenotazioni e referti. La ricetta si emette sul Prescrittivo Regionale.')}
                            <MountOnSectionOpen><ServicePackageProposals patientId={id}
                            territorialCapability={territorialPacks.capability} diagnoses={diagnosisItems}
                            exemptionCodes={exemptionCodes} prescriptions={servicePrescriptions} items={servicePrescriptionItems}
                            observations={observations} asOf={localCalendarDay(currentTimestampMs)} /></MountOnSectionOpen></> : null} />

                    <ObservationManager patientId={id} records={observations} observationsLoading={observationsLoading} observationsError={observationsError} refresh={refreshObservations} embedded prefill={observationPrefill}
                        surfaceClassName={workspaceStyles.clinicalSection} />

                    <ProstheticPrescriptionManager patientId={id} register={prostheticRegister}
                        before={portalStrip('prosthetics.open', 'Prescrivi su Protesic@-RL (CF copiato)', 'Registro locale di ausili e collaudi. La prescrizione si emette su Protesic@-RL.')} embedded surfaceClassName={workspaceStyles.clinicalSection} />

                    {territorialPacks.lombardy && <CollapsibleSection
                        id="siss"
                        title="SISS e FSE"
                        icon={ClipboardPenLine}
                        count={sissCount}
                        summary="Apertura assistita dei portali regionali e diario dei passaggi."
                        surfaceClassName={`${workspaceStyles.clinicalSection} ${sissStyles.section}`}
                    >
                        <FseFolderHandoff patientId={id} patientTaxCode={patient.taxCode} />
                        {/* SISS presentation reuses the existing export/share gates. */}
                        <SissWorkspace
                            patientId={id}
                            patientTaxCode={patient.taxCode}
                            identifierType={patient.identifierType}
                            canShareFhirFile={canShareFhirFile}
                            onExportFhir={() => setIsExportModalOpen(true)}
                            onShareFhir={handleShareFhir}
                        />
                    </CollapsibleSection>}
                <CollapsibleSection
                    id="documenti"
                    keepMounted
                    title="Archivio documenti ed evidenze"
                    icon={FolderOpen}
                    count={attachmentsError || attachments === undefined ? undefined : `${attachments.length} file`}
                    summary={attachmentsError ? 'Conteggio non disponibile.'
                        : attachments === undefined ? 'Caricamento documenti…'
                        : attachments.length > 0 ? undefined : 'Nessun documento ancora caricato.'}
                    surfaceClassName={workspaceStyles.clinicalSection}
                    defaultOpen={!documentSynthesisKillSwitchLoading
                        && !patientInsightKillSwitchLoading
                        && (!documentSynthesisKillSwitch || isAiDocumentSynthesisEnabledValue(documentSynthesisKillSwitch.value))
                        && (Boolean(patient.aiSummary?.trim())
                            || smartImportSourceCount > 0
                            || reviewQueueSummary.rows.some((row) => row.id === 'insight' && row.state === 'bloccato'))}
                >
                    {/* WUL-678: upload, source list, then review; no duplicated evidence tiles. */}
                    <MountOnSectionOpen anchors={DOCUMENT_SECTION_ANCHORS}>
                        <DocumentUpload patientId={id}>
                            {documentInsights.length > 0 ? (
                                <Disclosure id="document-insights" className={disclosure.disclosure} title={<>Sintesi archiviate · {documentInsights.length}</>}>
                                    <DocumentInsightsPanel patient={patient} />
                                </Disclosure>
                            ) : null}
                        </DocumentUpload>
                    </MountOnSectionOpen>
                    {smartImportSourceCount > 0 && smartImportFabricCaptureInput ? <Disclosure id="smart-import" className={disclosure.clinicalSupport}
                        title={smartImportProposalCapture === smartImportFabricCaptureInput ? 'Smart Import · 1 proposta' : 'Smart Import'}>
                        <PatientSmartImportFabricPreviewCard patientId={patient.id}
                            captureInput={smartImportFabricCaptureInput}
                            enabled={isAiSmartImportEnabledValue(smartImportKillSwitch?.value)}
                            onProposalChange={setSmartImportProposalCapture} />
                    </Disclosure> : <section id="smart-import" className={`hidden target:block ${disclosure.clinicalSupport}`}>
                        <h3>Smart Import</h3>
                        <p>{entriesError || attachmentsError || therapiesError ? 'Fonti non disponibili.'
                            : !smartImportFabricCaptureInput ? 'Caricamento fonti…'
                            : 'Aggiungi fonti cliniche alla cartella per preparare una proposta.'}</p>
                    </section>}
                </CollapsibleSection>

                    <CollapsibleSection
                        id="scale"
                        kicker="Scale"
                        title="Scale di valutazione"
                        icon={Activity}
                        surfaceClassName={workspaceStyles.clinicalSection}
                        count={scaleCount}
                    >
                        {/* Read stored results without rescoring historical instruments. */}
                        <div className="mb-8 space-y-4">
                            {entries ? (
                                <Timeline
                                    documents={timelineDocuments} entries={scaleHistoryEntries}
                                    label="Storico delle scale del paziente"
                                    heading="Valutazioni registrate"
                                    emptyMessage="Nessuna valutazione registrata."
                                    readFailed={Boolean(entriesError)}
                                    onRetry={refreshEntries}
                                />
                            ) : entriesError ? <ViewState state="error" title="Impossibile leggere le valutazioni." action={{ label: 'Riprova', onClick: refreshEntries }} />
                            : <ViewState state="loading" title="Valutazioni in caricamento." />}
                        </div>
                        <div className={scaleStyles.quickStart}>
                            <div className="flex flex-wrap items-center justify-between gap-2">
                                <h4 className="type-section-heading text-[color:var(--lume-ink)]">Nuova valutazione</h4>
                                <Link {...tooltipProps('Apre tutte le scale di valutazione disponibili')} href={`/patients/${id}/scales`} className="mf-button-text">Apri libreria scale</Link>
                            </div>
                            <div className={scaleStyles.catalog}>
                                {[
                                    ['tinetti-poma28-v1', 'Tinetti POMA-28'],
                                    ['mmse', 'MMSE'], ['adl', 'ADL (Katz)'], ['gds', 'GDS'],
                                ].map(([scaleId, label]) => (
                                    <Link {...tooltipProps('Avvia questa scala per il paziente')} key={scaleId} href={`/patients/${id}/scales/${scaleId}`} className={scaleStyles.catalogLink}>
                                        <span>{label}</span><Plus size={18} aria-hidden="true" />
                                    </Link>
                                ))}
                            </div>
                        </div>
                    </CollapsibleSection>

                <CollapsibleSection
                    id="follow-up"
                    kicker="Pianificazione"
                    title="Follow-up"
                    icon={Clock3}
                    count={followupRead.count}
                    summary={followupRead.summary}
                    surfaceClassName={workspaceStyles.clinicalSection}
                    headerAction={<Link {...tooltipProps('Apre la pianificazione dei controlli nella modifica dati')} href={`/patients/${id}/edit#pianificazione`} className="mf-button-text">
                        Aggiungi follow-up
                    </Link>}
                >
                        {followupRead.state !== 'available' ? (
                            <ViewState state={followupRead.state} title={followupRead.summary} />
                        ) : (
                            <div className={workspaceStyles.followupList}>
                                {checkups?.map((checkup) => (
                                    <div key={checkup.id} className={workspaceStyles.followupRow}>
                                        <div className={workspaceStyles.followupHeader}>
                                            <div>
                                                <p className="text-sm font-semibold text-[color:var(--lume-ink)]">{checkup.title}</p>
                                                {checkup.notes ? (
                                                    <p className="mt-1 text-xs leading-5 text-[color:var(--lume-ink-muted)]">{checkup.notes}</p>
                                                ) : null}
                                            </div>
                                            <span className={`${workspaceStyles.followupDate} lume-registro`} data-testid="lume-register-value">{new Date(checkup.date).toLocaleDateString('it-IT')}</span>
                                        </div>
                                    </div>
                                ))}
                            </div>
                        )}

                        <FollowupSuggestions
                            patientId={id}
                            suggestions={followupSuggestions}
                            existingTitles={(checkups ?? []).map((checkup) => checkup.title)}
                        />
                </CollapsibleSection>
                </FolderTray>
            </div>

            {isExportModalOpen ? <PatientActionModal
                isOpen
                onClose={() => setIsExportModalOpen(false)}
                onConfirm={async () => handleExportConfirm()}
                patientName={patientDisplayName(patient, 'given-first')}
                actionType="export"
            /> : null}
        </Kree8WorkspaceShell>
    );
}
