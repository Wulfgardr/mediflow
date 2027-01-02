'use client';

import { tooltipProps } from '@/lib/ui/tooltip';
import { patientDisplayName } from '@/lib/patient-identity';
import { useCallback, useEffect, useId, useMemo, useRef, useState, type Dispatch, type ReactNode, type SetStateAction } from 'react';
import { flushSync } from 'react-dom';
import Link from 'next/link';

import { DOSSIER_ADMISSION_LABEL } from '@/lib/domain/documents/dossier-admission';
import { DossierSeparation } from '@/components/dossier-separation';
import { DossierEvidenceText, splitDossierPassage } from '@/components/dossier-evidence';
import { Kree8WorkspaceShell } from '@/components/kree8/kree8-workspace-shell';
import PrivacyBlur from '@/components/privacy-blur';
import { DossierCdaEvidence } from './dossier-cda-evidence';
import { cdaFactIsSupported, dossierCdaReferences } from '@/lib/domain/documents/dossier-cda-facts';
import { useConfirm } from '@/components/ui/confirm-dialog';
import { Disclosure } from '@/components/disclosure';
import { DossierAcquisitionReview } from './dossier-acquisition-review';
import { dossierFactVisible, dossierReviewCoverage, handledDossierSections, type DossierReceiptRead } from './dossier-acquisition-coverage';
import { acquisitionEvidence } from './dossier-acquisition-presentation';
import { DossierSourceButton } from './dossier-source-button';
import { PatientReportWaits, ReportWaitChoice } from './report-wait-choice';
import { useSecurity } from '@/components/security-provider';
import PatientDocumentCreate from '@/components/patient-document-create';
import DossierBatchPatients from '@/components/dossier-batch-patients';
import { dossierBatchProposals } from '@/lib/dossier-batch-patients';
import { readDossierBatchScope } from '@/lib/dossier-batch-patient-client';
import { FirstVisitRecorder } from '@/components/first-visit-recorder';
import { DossierBackupProposal, dossierBackupProposed, dossierWritablePatientCount, type DossierBackupChoice } from '@/components/dossier-backup-proposal';
import { dossierCreationSource } from '@/lib/dossier-backup-gate';
import { dossierCreationCandidates, groupIdentityProposals, loneDocumentImage, newPatientDossierStart } from '@/lib/dossier-new-patient-entry';
import { db } from '@/lib/db';
import { createDossierPorts } from '@/lib/document-dossier-ports';
import { settleAcquiredWaits, settleReportWaits, unconfirmedReportWaits, useReportWaits } from '@/lib/hooks/use-report-waits';
import { draftReport, matchReportWaits, reportWaitLabel, storedReport, type ReportWait, type ReportWaitChoices } from '@/lib/report-wait';
import {
    DossierAbortedError, DossierAdmissionBlocked, DossierIdentityBlocked, DossierReviewNotice, acceptVerifiedAndApply, acquireDossierGroup, applyDossierDocument, buildDossierInventory, confirmDossierSeparation,
    canReopenDossierFact, invalidateTherapyEdit, dossierGroupDestination, dossierImportedShas, eligibleDossierFact, evaluateDraftGroupIdentity, loadDossierAcquisition, markImportedSources, loadPatientDossier, readAdmittedDossierDraft, retryDossierExtraction, saveDossierReview,
    withdrawDossierAcquisition, type DossierAcquisitionReceipt,
    type DossierAcquireOutcome, type DossierApplyResult, type DossierBulkResult, type DossierDocumentView, type DossierDraftGroup, type DossierDraftSource, type DossierInputFile,
    type DossierPatient, type DossierPatientView,
} from '@/lib/document-dossier-session';
import {
    DOSSIER_FACT_KIND_LABELS, DOSSIER_GAP_LABELS, UNUSUAL_GRAMS, buildDossierReceipt, createManualDossierFact, decideByPhysician, dossierFactBlockers, dossierFactRef,
    excludedProfessionalCode, extractDossierCandidates, isWrittenOutcome, latestAppliedOutcome, unitText,
    type DossierCoverage, type DossierFact, type DossierFactKind, type DossierRecord,
} from '@/lib/domain/documents/dossier-import';
import {
    DOSSIER_PREPARED_MAX_BYTES, PREPARED_CHECK_LABELS, parsePreparedExtraction, type PreparedCheck, type PreparedExtraction,
} from '@/lib/domain/documents/dossier-prepared';
import { formatCountLabel } from '@/lib/format-count';
import { documentClassLabel } from '@/lib/ai-labels';
import { inputFile, settleDossierSelection, stagedDossierSelection } from '@/lib/dossier-pending-selection';
import { dossierFolderDeletionAdvice, dossierFolderSettlement } from '@/lib/dossier-folder-settlement';
import { useTerritorialPacks } from '@/lib/territorial-pack-client';
import FseFolderButton, { fseUnreadNotice, type FseFolderReady } from '@/components/fse-folder-button';
import { DiagnosisCodeChoice } from './diagnosis-code-choice';
import styles from './patient-bulk-import-panel.module.css';

type FieldSpec = { name: string; label: string; type?: 'date' | 'textarea' | 'select'; options?: Array<[string, string]> };
const TEXT_FIELDS: FieldSpec[] = [{ name: 'title', label: 'Titolo' }, { name: 'date', label: 'Data', type: 'date' }, { name: 'text', label: 'Testo', type: 'textarea' }];
const FIELDS: Record<DossierFactKind, FieldSpec[]> = {
    diagnosis: [{ name: 'description', label: 'Descrizione' }, { name: 'code', label: 'Codice (solo se scritto nel documento)' },
        { name: 'system', label: 'Sistema', type: 'select', options: [['', 'Nessun codice'], ['ICD-9', 'ICD-9'], ['ICD-10', 'ICD-10'], ['ICD-11', 'ICD-11']] },
        { name: 'date', label: 'Data', type: 'date' }],
    exemption: [{ name: 'code', label: 'Codice di esenzione' }],
    therapy: [{ name: 'drugName', label: 'Farmaco' }, { name: 'activePrinciple', label: 'Principio attivo' }, { name: 'dosage', label: 'Posologia (dose, frequenza, via, durata)' },
        { name: 'status', label: 'Stato', type: 'select', options: [['completed', 'Storica, non in corso'], ['suspended', 'Sospesa'], ['active', 'In corso']] },
        { name: 'startDate', label: 'Inizio', type: 'date' }, { name: 'endDate', label: 'Fine', type: 'date' }],
    observation: [{ name: 'display', label: 'Esame' }, { name: 'value', label: 'Valore' }, { name: 'unit', label: 'Unità nel documento' },
        { name: 'code', label: 'Codice LOINC' }, { name: 'unitCode', label: 'Unità UCUM' }, { name: 'refText', label: 'Intervallo di riferimento' },
        { name: 'observedAt', label: 'Data del prelievo', type: 'date' }],
    service_prescription: [{ name: 'serviceName', label: 'Prestazione principale' },
        { name: 'category', label: 'Categoria', type: 'select', options: [['', 'Scegli'], ['lab', 'Laboratorio'], ['imaging', 'Imaging'], ['visit', 'Visita'], ['rehab', 'Riabilitazione'], ['screening', 'Screening'], ['procedure', 'Procedura'], ['other', 'Altro']] },
        { name: 'priority', label: 'Priorità', type: 'select', options: [['', 'Non indicata'], ['U', 'U'], ['B', 'B'], ['D', 'D'], ['P', 'P']] },
        { name: 'prescribedAt', label: 'Data della richiesta', type: 'date' }, { name: 'requestReference', label: 'Numero ricetta (NRE)' },
        { name: 'clinicalQuestion', label: 'Quesito' }, { name: 'items', label: 'Voci, una per riga', type: 'textarea' }],
    prosthetic: [{ name: 'description', label: 'Ausilio' },
        { name: 'category', label: 'Categoria', type: 'select', options: [['', 'Scegli'], ['standard', 'Standard'], ['oxygen', 'Ossigeno'], ['repair', 'Riparazione'], ['replacement', 'Sostituzione'], ['trial', 'Prova'], ['other', 'Altro']] },
        { name: 'status', label: 'Stato documentato', type: 'select', options: [['', 'Non indicato'], ['prescribed', 'Prescritto'], ['submitted', 'Presentato'], ['authorized', 'Autorizzato'], ['delivered', 'Consegnato'], ['tested', 'Collaudato']] },
        { name: 'isoCode', label: 'Codice ISO (solo se scritto)' }, { name: 'prescribedAt', label: 'Data', type: 'date' }],
    reported_scale: [{ name: 'scaleName', label: 'Scala' }, { name: 'scaleTotal', label: 'Totale trascritto' }, { name: 'scaleMax', label: 'Massimo (se scritto)' },
        { name: 'date', label: 'Data', type: 'date' }, { name: 'text', label: 'Contesto', type: 'textarea' }],
    invalidity: [...TEXT_FIELDS, { name: 'percentage', label: 'Percentuale (se scritta)' }, { name: 'allowance', label: 'Indennità di accompagnamento (se scritta)' }],
    anamnesis: TEXT_FIELDS, assessment: TEXT_FIELDS, imaging_report: TEXT_FIELDS, care_context: TEXT_FIELDS, document_entry: TEXT_FIELDS,
};
const DEFAULT_VALUES: Partial<Record<DossierFactKind, Record<string, string>>> = {
    therapy: { status: 'completed' }, prosthetic: { status: 'prescribed' },
    anamnesis: { title: 'Anamnesi da documento' }, assessment: { title: 'Valutazione da documento' }, imaging_report: { title: 'Referto di imaging' },
    invalidity: { title: 'Invalidità da documento' }, care_context: { title: 'Contesto assistenziale da documento' },
};
/** Qualificatori letti nel testo: si mostrano accanto alla proposta e finiscono nella voce scritta. */
function qualifierNotes(fact: DossierFact): string[] {
    const v = fact.values;
    return [
        v.subject && v.subject !== 'paziente' ? `Riferito a: ${v.subject}` : '',
        v.temporality ? `Tempo: ${v.temporality}` : '',
        v.certainty ? 'Formulazione incerta nel documento' : '',
        v.sectionLabel ? `Sezione: ${v.sectionLabel}` : '',
        v.codeSource ? `Codice: ${v.codeSource}` : '',
        v.rowSource ?? '',
        fact.kind === 'reported_scale' ? 'Totale trascritto: non diventa una scala somministrata' : '',
        fact.kind === 'therapy' && v.status !== 'active' ? 'Resta storica finché non scegli «In corso»' : '',
        v.preparedCheck ? PREPARED_CHECK_LABELS[v.preparedCheck as PreparedCheck] ?? '' : '',
        v.preparedCoverage === 'partial' ? 'L’estrazione preparata non dichiara coperte tutte le pagine: il residuo resta da rivedere' : '',
        v.preparedNotes ?? '',
    ].filter(Boolean);
}

const EXTRACTION_LABEL: Record<string, string> = {
    unsupported_format: 'formato non leggibile', image_or_scan: 'OCR non riuscito su almeno una pagina', malformed_document: 'file danneggiato',
    encrypted_document: 'file protetto da password', resource_limit: 'oltre i limiti di estrazione', incomplete_document: 'documento incompleto',
    io_failure: 'errore di lettura locale', empty_extraction: 'nessun testo riconosciuto', unavailable: 'estrazione non disponibile',
};
const ACQUIRE_LABEL: Record<string, string> = {
    stored: 'Originale salvato e riletto identico', reused: 'Già in MediFlow: riusato, non duplicato',
    duplicate_in_selection: 'Copia identica di un altro file selezionato', already_imported: 'Già importato: saltato', excluded: 'Escluso da te', unreadable: 'Non leggibile dal browser',
    unsupported_format: 'Formato non ammesso', identity_unconfirmed: 'Non salvato: ruolo del codice fiscale da confermare',
    identity_unverified: 'Non salvato: identità da confermare',
    source_changed: 'Il file è cambiato dopo la lettura: rileggi la cartella', too_large: 'Oltre il limite di dimensione dell’archivio',
    wait_changed: 'Non salvato: l’attesa è cambiata. Controllala e riprova',
    readback_mismatch: 'Rilettura diversa dall’originale', write_failed: 'Salvataggio non confermato', artifact_conflict: 'Artefatto esistente non compatibile o non leggibile',
};
const RETRY_NOTICE: Record<string, string> = {
    extracted: 'Testo letto: le nuove proposte sono da decidere; le decisioni precedenti restano.', failed: 'Estrazione ancora non riuscita: il tentativo è registrato, l’originale resta conservato.',
    source_changed: 'L’originale riletto non coincide con la fonte registrata: nessuna estrazione.', stale: 'Il documento è cambiato: rileggi il dossier.',
};
const STOPPED_LABEL: Record<string, string> = { stale: 'documento cambiato', identity: 'identità da risolvere', registry: 'registro da verificare', refused: 'scrittura rifiutata' };
type BulkReport = DossierBulkResult & { fileName: string | undefined };
const BULK_CHECK = {
    decisions: 'Verifica se le scelte sono state salvate. In questo passaggio non sono state scritte voci in scheda.',
    writes: 'Controlla le voci in scheda e il registro del documento prima di proseguire.',
    completion: 'Verifica se la revisione del documento è stata chiusa. Le scritture confermate restano valide.',
    reread: 'Non è stato possibile rileggere la scheda. Controlla il dossier prima di proseguire.',
};
const PRESERVATION_LABEL: Record<string, string> = { verified: 'riletto identico', mismatch: 'diverso alla rilettura' };
const KNOWN_SOURCE_STATUSES = new Set(['already_imported', 'duplicate_in_selection']);
const TAX_CODE_ROLE_LABEL: Partial<Record<string, string>> = { patient_cf: 'paziente', secondary_cf: 'familiare o delegato' };
const ASSESSMENT_LABEL: Record<string, string> = {
    new: 'Nuovo rispetto alla scheda', already_present: 'Già in scheda', duplicate_in_dossier: 'Duplicato di un’altra fonte', conflict: 'In conflitto',
};

const ORIGIN_LABEL: Record<DossierFact['origin'], string> = {
    manual: 'Aggiunta dal medico', prepared: 'Estrazione preparata', 'parser:lab': 'Lettura automatica: laboratorio', 'parser:exemption': 'Lettura automatica: esenzione',
    'parser:cda': 'Allegato CDA2', 'parser:icd': 'Lettura automatica: codice ICD', 'parser:section': 'Lettura automatica: sezione', 'parser:scale': 'Lettura automatica: scala', 'parser:document': 'Lettura automatica: documento intero',
};

function groupTitle(key: string, sources: DossierDraftGroup['sources']): string {
    if (key.startsWith('cf:')) return `Paziente secondo l’estrazione preparata: ${sources[0]?.prepared?.patientLabel ?? key}`;
    if (key.startsWith('separato:')) return 'Originale separato';
    return sources[0]?.prepared?.groupLabel ?? `Cartella ${key === '.' ? 'principale' : key}`;
}

function patientLabel(patient: DossierPatient): string {
    return `${patientDisplayName(patient)} · ${patient.taxCode || 'senza codice fiscale'}${patient.birthDate ? ` · ${patient.birthDate.replace(/^(\d{4})-(\d{2})-(\d{2})$/u, '$3/$2/$1')}` : ''}`;
}

function describeExtraction(record: Pick<DossierRecord, 'extraction'>): string {
    const extraction = record.extraction;
    if (extraction.state === 'extracted') {
        const units = extraction.unitBasis === 'pages' ? formatCountLabel(extraction.units.length, 'pagina', 'pagine') : 'documento intero';
        return `Testo letto: ${units}${extraction.ocrPageCount ? `, ${extraction.ocrPageCount} con OCR locale` : ''}`;
    }
    if (extraction.state === 'failed') return `Estrazione non riuscita: ${EXTRACTION_LABEL[extraction.detail] ?? extraction.detail}`;
    return 'Conservato senza estrazione';
}

function useDossierUserId() {
    const { isAuthenticated, isLocked, user, authRecoveryState } = useSecurity();
    return isAuthenticated && !isLocked && authRecoveryState === 'ready' ? user?.id : undefined;
}

export default function DossierImportPanel({ initialPatientId }: { initialPatientId: string | null }) {
    const userId = useDossierUserId();
    return <Kree8WorkspaceShell key={`${userId}:${initialPatientId}`} title="Importa documenti">
        <DossierFolderReview initialPatientId={initialPatientId} />
    </Kree8WorkspaceShell>;
}

type FolderOrigin = { declaredTaxCode: string; patientId: string | null; unread: number };
export type NewPatientSource = 'documents' | 'voice';
type NewPatientEntry = { source: NewPatientSource; onActiveChange: (active: boolean) => void };

type PatientDossier = DossierPatientView & { acquisitions: Readonly<Record<string, DossierReceiptRead>> };

async function loadDossierView(ports: ReturnType<typeof createDossierPorts>, patientId: string, signal: AbortSignal): Promise<PatientDossier | null> {
    const dossier = await loadPatientDossier(ports, patientId, signal);
    if (!dossier) return null;
    const acquisitions: Record<string, DossierReceiptRead> = {};
    for (let offset = 0; offset < dossier.documents.length; offset += 8) {
        signal.throwIfAborted();
        await Promise.all(dossier.documents.slice(offset, offset + 8).map(async ({ attachment, record }) => {
            try {
                const receipt = await loadDossierAcquisition(ports, { patientId, attachmentId: attachment.id, signal });
                acquisitions[attachment.id] = receipt && (receipt.patientId !== patientId || receipt.attachmentId !== attachment.id
                    || receipt.sourceSha256 !== record.source.sha256 || receipt.items.some(item => item.source && item.source.sourceSha256 !== receipt.sourceSha256))
                    ? { state: 'failed' } : { state: 'read', receipt };
            } catch { acquisitions[attachment.id] = { state: 'failed' }; }
        }));
    }
    return { ...dossier, acquisitions };
}

export function DossierFolderReview({ initialPatientId }: { initialPatientId: string | null }) {
    const userId = useDossierUserId();
    if (!userId) return <p role="status" className={styles.muted}>Sblocca MediFlow per leggere una cartella.</p>;
    return <ActiveDossierImport key={`${userId}:${initialPatientId}`} initialPatientId={initialPatientId} />;
}

export function DossierNewPatientImport(newPatient: NewPatientEntry) {
    const userId = useDossierUserId();
    return userId ? <ActiveDossierImport key={userId} initialPatientId={null} newPatient={newPatient} /> : null;
}

function ActiveDossierImport({ initialPatientId, newPatient }: { initialPatientId: string | null; newPatient?: NewPatientEntry }) {
    const ports = useMemo(() => createDossierPorts(), []);
    const folderInput = useRef<HTMLInputElement>(null);
    const filesInput = useRef<HTMLInputElement>(null);
    const ids = useId();
    const generation = useRef(0);
    const [busy, setBusy] = useState<string | null>(null);
    const [notice, setNotice] = useState<string | null>(null);
    const roster = useRef(0);
    const [patients, setPatients] = useState<DossierPatient[]>([]);
    const [batchScope, setBatchScope] = useState<string | null>(null);
    const currentBatch = useRef(0);
    const preparedRead = useRef(-1);
    const [batchSelection, setBatchSelection] = useState(0);
    const [batchRevision, setBatchRevision] = useState(0);
    const [groups, setGroups] = useState<DossierDraftGroup[]>([]);
    const [links, setLinks] = useState<Record<string, string>>({});
    const [confirmations, setConfirmations] = useState<Record<string, string | null>>({});
    const [confirmedUncertain, setConfirmedUncertain] = useState<Record<string, Record<string, string[]>>>({});
    const [confirmedUnverified, setConfirmedUnverified] = useState<Record<string, Record<string, true>>>({});
    const [outcomes, setOutcomes] = useState<Record<string, DossierAcquireOutcome>>({});
    const [waitChoices, setWaitChoices] = useState<ReportWaitChoices>({});
    const [known, setKnown] = useState<Record<string, ReadonlySet<string>>>({});
    // Creazione di una scheda da un documento del gruppo: una sola alla volta, nessun dato nell'URL o nello storage.
    const [creating, setCreating] = useState<{ groupKey: string; sourceKey: string; isCurrent: () => boolean; created?: true } | null>(null);
    const [review, updateReview] = useState<{ patientId: string; view: PatientDossier | null; failed?: true }>({ patientId: initialPatientId ?? '', view: null });
    const { patientId: dossierPatientId, view } = review;
    const currentReview = useRef(review);
    const setReview = useCallback((next: typeof review) => { currentReview.current = next; updateReview(next); }, []);
    const [bulkResult, setBulkResult] = useState<BulkReport | null>(null);
    // Estrazione preparata (ADR 0176): solo in memoria, mai nello storage del browser.
    const preparedInput = useRef<HTMLInputElement>(null);
    const [prepared, setPrepared] = useState<{ extraction: PreparedExtraction; warnings: string[] } | null>(null);
    const lastSelection = useRef<readonly DossierInputFile[] | null>(null);
    const lastOrigin = useRef<FolderOrigin | undefined>(undefined);
    const [folderUnread, setFolderUnread] = useState(0);
    const [backupChoice, setBackupChoice] = useState<DossierBackupChoice>({ kind: 'pending' });
    const backupProposed = dossierBackupProposed(groups, backupChoice);
    const batchProposals = useMemo(() => dossierBatchProposals(groups, patients, links), [groups, patients, links]);
    const { lombardy } = useTerritorialPacks();

    const selectFiles = useCallback((files: readonly DossierInputFile[] | null, origin?: FolderOrigin) => {
        lastSelection.current = files; lastOrigin.current = origin; setWaitChoices({});
        setBatchSelection(++currentBatch.current); setGroups([]); setCreating(null); setKnown({}); setLinks({});
        setOutcomes({}); setNotice(null); setBulkResult(null); setConfirmations({}); setConfirmedUncertain({}); setConfirmedUnverified({});
    }, []);
    useEffect(() => () => { generation.current += 1; }, []);
    useEffect(() => {
        const signal = db.getSessionReadSignal();
        // Al blocco della sessione si dimenticano anche estrazione e selezione: niente dati clinici in memoria.
        const retire = () => { generation.current += 1; selectFiles(null); setReview({ patientId: '', view: null }); setBusy(null); setPrepared(null); };
        signal.addEventListener('abort', retire, { once: true });
        window.addEventListener('pagehide', retire);
        return () => { signal.removeEventListener('abort', retire); window.removeEventListener('pagehide', retire); };
    }, [selectFiles, setReview]);

    const operation = useCallback((message: string | null = null) => {
        const mine = ++generation.current;
        setBusy(message);
        const signal = db.getSessionReadSignal();
        return { signal, isCurrent: () => generation.current === mine && !signal.aborted && db.isKeySet() };
    }, []);

    const batchBusy = (message: string | null) => {
        if (currentBatch.current !== batchSelection) return;
        if (generation.current === preparedRead.current) generation.current++;
        setBusy(message);
    };

    const progress = useCallback((op: ReviewOperation, message: string | null = null) => { if (op.isCurrent()) setBusy(message); }, []);
    const showReview = useCallback((patientId: string, next: PatientDossier | null) => {
        setReview({ patientId, view: next });
        setBulkResult(null);
    }, [setReview]);
    const clearCreationReceipt = () => { setCreating(current => current?.created ? null : current); setNotice(null); };
    const closeReview = useCallback((nextId = '') => { operation(); showReview(nextId, null); }, [operation, showReview]);
    const listPatients = useCallback(async (signal: AbortSignal) => {
        const request = ++roster.current;
        const listed = await ports.listPatients(signal);
        const id = currentReview.current.patientId;
        const unavailable = id && !listed.some(patient => patient.id === id) && !await ports.getPatient(id, signal);
        return { listed, accept() {
            if (request !== roster.current || signal.aborted) return;
            setPatients(listed);
            if (unavailable && currentReview.current.patientId === id) closeReview();
        } };
    }, [closeReview, ports]);

    const refreshPatients = useCallback(async () => {
        const signal = db.getSessionReadSignal();
        try {
            const [known, scope] = await Promise.all([listPatients(signal), readDossierBatchScope()]);
            signal.throwIfAborted();
            known.accept(); setBatchScope(scope); setBatchRevision(value => value + 1);
        } catch { if (!signal.aborted) setNotice('Elenco delle schede non disponibile. Riprova.'); }
    }, [listPatients]);
    useEffect(() => { void refreshPatients(); }, [refreshPatients]);

    const loadDossier = useCallback(async (patientId: string) => {
        if (!patientId || currentReview.current.patientId !== patientId) return false;
        const op = operation('Lettura del dossier dalla scheda…');
        const view = await loadDossierView(ports, patientId, op.signal).catch(() => undefined);
        if (!op.isCurrent()) return false;
        setBusy(null);
        setReview(view === undefined ? { ...currentReview.current, failed: true } : { patientId, view });
        return Boolean(view);
    }, [operation, ports, setReview]);
    const loadPrepared = async (file: File | undefined) => {
        if (!file || busy) return;
        const op = operation();
        if (file.size > DOSSIER_PREPARED_MAX_BYTES) return setNotice('Estrazione preparata oltre il limite di 20 MiB.');
        preparedRead.current = generation.current;
        if (review.failed) setBusy('Lettura dell’estrazione preparata…');
        try {
            const json = await file.text();
            if (!op.isCurrent()) return;
            const parsed = parsePreparedExtraction(json);
            if (!parsed.ok) return setNotice(parsed.error);
            setPrepared({ extraction: parsed.value, warnings: parsed.warnings });
            if (lastSelection.current) await readFiles(lastSelection.current, parsed.value, lastOrigin.current);
        } catch { if (op.isCurrent()) setNotice('Estrazione preparata non leggibile.'); }
        finally { progress(op); }
    };

    const prepareDestinations = useCallback(async (next: DossierDraftGroup[], op: ReturnType<typeof operation>, origin?: FolderOrigin) => {
        const { listed, accept } = await listPatients(op.signal);
        const destinations = new Set(next.map((group) => origin?.patientId ?? dossierGroupDestination(group, listed, undefined)).filter(Boolean));
        const learned = await Promise.all([...destinations].map(async (id) => [id, await dossierImportedShas(ports, id, op.signal)] as const));
        if (!op.isCurrent()) throw new DossierAbortedError();
        return () => {
            accept(); setKnown(Object.fromEntries(learned));
            if (newPatient) {
                const start = newPatientDossierStart(next, listed);
                setCreating(start.kind === 'create' ? { ...start, isCurrent: op.isCurrent } : null);
                newPatient.onActiveChange(start.kind === 'create' || newPatient.source === 'voice');
            }
        };
    }, [listPatients, newPatient, ports]);

    const prepareFirstVisit = async (file: File) => {
        const op = operation();
        const files: DossierInputFile[] = [{ ...inputFile(file), origin: 'visit-transcript' }];
        const next = await buildDossierInventory(ports, files, op);
        const source = next[0]?.sources[0];
        if (source?.status !== 'ready' || !source.text?.trim()) throw new Error('visit-transcript');
        const accept = await prepareDestinations(next, op);
        return () => {
            if (!op.isCurrent()) return;
            selectFiles(files);
            setGroups(next); setBackupChoice({ kind: 'pending' }); setFolderUnread(0);
            accept();
        };
    };

    const readFiles = useCallback(async (files: readonly DossierInputFile[], extraction: PreparedExtraction | null, origin?: FolderOrigin): Promise<boolean> => {
        selectFiles(files, origin);
        if (origin?.patientId !== currentReview.current.patientId) closeReview();
        const op = operation(`Lettura locale di ${formatCountLabel(files.length, 'file', 'file')}…`);
        try {
            const next = await buildDossierInventory(ports, files, { ...op, prepared: extraction,
                ...(origin ? { declaredTaxCode: origin.declaredTaxCode, ...(origin.patientId ? { skipImportedFor: origin.patientId } : {}) } : {}),
                onProgress: (done, total) => {
                    progress(op, `Lettura locale: ${done} di ${total}. Nessun file viene ancora salvato.`);
                } });
            if (!op.isCurrent()) return false;
            setGroups(next);
            setLinks(origin?.patientId ? Object.fromEntries(next.map((group) => [group.key, origin.patientId!])) : {});
            setFolderUnread(origin?.unread ?? 0);
            if (origin?.unread) setNotice(fseUnreadNotice(origin.unread));
            const accept = await prepareDestinations(next, op, origin);
            if (!op.isCurrent()) return false;
            accept();
            return true;
        } catch (error) {
            if (op.isCurrent()) setNotice(error instanceof DossierAbortedError ? error.message : 'Lettura della cartella non riuscita.');
            return false;
        } finally { progress(op); }
    }, [closeReview, operation, ports, prepareDestinations, progress, selectFiles]);

    const selectedExtraction = newPatient ? null : prepared?.extraction ?? null;
    const readSelectionFiles = (files: readonly DossierInputFile[], origin?: FolderOrigin) => {
        setBackupChoice({ kind: 'pending' });
        void readFiles(files, selectedExtraction, origin);
    };

    const readFseFolder = (reading: FseFolderReady, patientId: string | null) =>
        readSelectionFiles(reading.files, { declaredTaxCode: reading.taxCode, patientId, unread: reading.malformed.length });
    const readSelection = ({ currentTarget }: { currentTarget: HTMLInputElement }) => {
        if (currentTarget.files?.length) readSelectionFiles(Array.from(currentTarget.files, inputFile));
        currentTarget.value = '';
    };

    const openPatient = useCallback(async (patientId: string, extraction: PreparedExtraction | null) => {
        const staged = currentReview.current.view || lastSelection.current ? null : stagedDossierSelection(patientId);
        if (await loadDossier(patientId) && staged && await readFiles(staged.files, extraction, { declaredTaxCode: staged.declaredTaxCode, patientId, unread: staged.unread })) settleDossierSelection(staged);
    }, [loadDossier, readFiles]);
    useEffect(() => { if (initialPatientId) void openPatient(initialPatientId, null); }, [initialPatientId, openPatient]);

    const clearSelection = () => { closeReview(); selectFiles(null); newPatient?.onActiveChange(false); };

    const openSeparationParent = async (source: DossierDraftSource) => {
        const signal = ports.sessionSignal();
        const bytes = await source.file.read();
        try {
            signal.throwIfAborted();
            if (await ports.sha256(bytes) !== source.sha256) throw new Error('PDF cambiato.');
            signal.throwIfAborted();
            return { file: new Blob([new Uint8Array(bytes)], { type: 'application/pdf' }), fileName: source.fileName, signal };
        } finally { bytes.fill(0); }
    };

    const separateSource = async (source: DossierDraftSource) => {
        const selection = lastSelection.current;
        if (!selection || lastOrigin.current) return;
        const op = operation('Verifica degli originali separati…');
        setNotice(null);
        try {
            const files = await confirmDossierSeparation(ports, { source, confirmed: true, ...op });
            if (op.isCurrent()) await readFiles(selection.flatMap(file => file === source.file ? files : [file]), selectedExtraction);
        } catch (error) {
            if (op.isCurrent()) setNotice(error instanceof DossierAdmissionBlocked || error instanceof DossierAbortedError
                ? error.message : 'Separazione interrotta. Riprova.');
        } finally { progress(op); }
    };

    const canChangeExclusion = (source: DossierDraftSource) => !source.admission && (source.status === 'ready' || source.status === 'excluded');
    const setExcluded = (groupKey: string, sourceKey: string, excluded: boolean) => {
        setBatchRevision(value => value + 1);
        setGroups((current) => current.map((group) => group.key !== groupKey ? group : { ...group, sources: group.sources.map((source) =>
            source.key === sourceKey && canChangeExclusion(source) ? { ...source, status: excluded ? 'excluded' : 'ready' } : source) }));
        setSourceConfirmed(setConfirmedUncertain, groupKey, sourceKey, null);
        setSourceConfirmed(setConfirmedUnverified, groupKey, sourceKey, null);
    };

    const setSourceConfirmed = <T,>(setter: Dispatch<SetStateAction<Record<string, Record<string, T>>>>, groupKey: string, sourceKey: string, value: T | null) => {
        setter((current) => {
            const rest = { ...current[groupKey] };
            delete rest[sourceKey];
            return { ...current, [groupKey]: value === null ? rest : { ...rest, [sourceKey]: value } };
        });
        setConfirmations((current) => ({ ...current, [groupKey]: null }));
    };

    const relink = (groupKey: string, patientId: string) => {
        closeReview();
        setLinks((current) => ({ ...current, [groupKey]: patientId }));
        setConfirmations((current) => ({ ...current, [groupKey]: null }));
        setConfirmedUncertain((current) => ({ ...current, [groupKey]: {} }));
        setConfirmedUnverified((current) => ({ ...current, [groupKey]: {} }));
    };

    const withSourceConfirmations = (group: DossierDraftGroup): DossierDraftGroup => {
        const sources = group.sources.map(source => {
            const codes = confirmedUncertain[group.key]?.[source.key];
            const compared = source.unverifiedIdentity && confirmedUnverified[group.key]?.[source.key];
            return { ...source, ...(codes?.length ? { confirmedUncertainCodes: codes } : {}),
                ...(compared ? { unverifiedIdentity: 'confirmed' as const } : {}) };
        });
        return { ...group, sources };
    };

    const learnKnown = async (patientId: string) => {
        if (!patientId) return;
        const op = operation();
        try {
            const shas = await dossierImportedShas(ports, patientId, op.signal);
            if (op.isCurrent()) setKnown((current) => ({ ...current, [patientId]: shas }));
        } catch (error) { if (op.isCurrent()) setNotice(error instanceof DossierAbortedError ? error.message : 'Documenti della scheda non leggibili: i già presenti non sono segnalati.'); }
    };

    const acquire = async (group: DossierDraftGroup, patientId: string, closes: Record<string, ReportWait[]>) => {
        if (!patientId || backupProposed) return;
        const op = operation('Salvataggio e rilettura degli originali…');
        if (currentReview.current.patientId !== patientId) showReview(patientId, null);
        setNotice(null);
        try {
            const acquired = await acquireDossierGroup(ports, { group, patientId, confirmed: confirmations[group.key] === patientId, closes, ...op,
                onProgress: (outcome) => { if (op.isCurrent()) setOutcomes((current) => ({ ...current, [outcome.key]: outcome })); } });
            if (!op.isCurrent()) return;
            const next = await loadDossierView(ports, patientId, op.signal);
            if (!op.isCurrent()) return;
            showReview(patientId, next);
            const unsettled = await settleAcquiredWaits(ports, patientId, next?.documents ?? [], group.sources, acquired, closes, op.signal, op.isCurrent);
            if (op.isCurrent()) setNotice(unsettled);
        } catch (error) {
            if (op.isCurrent()) setNotice(`${error instanceof DossierIdentityBlocked || error instanceof DossierAbortedError ? error.message
                : 'Acquisizione interrotta. Le fonti già rilette restano salvate; ripeti per completare senza duplicati.'} ${unconfirmedReportWaits(Object.values(closes).flat())}`.trim());
        } finally { progress(op); }
    };

    const deletionAdvice = groups.some((group) => group.declaredTaxCode)
        ? dossierFolderDeletionAdvice(dossierFolderSettlement(groups, outcomes, folderUnread)) : null;
    const reviewOptions = view && !patients.some(patient => patient.id === view.patient.id) ? [...patients, view.patient] : patients;
    const fsePatient = patients.find((patient) => patient.id === initialPatientId) ?? null;
    const first = newPatient?.source === 'voice' && groups.length === 1 && !backupProposed ? groups[0] : null;
    const source = first?.sources[0];
    const receipt = source && outcomes[source.key];
    const attached = receipt && 'verified' in receipt && receipt.verified ? receipt.attachmentId : null;
    const filed = attached || (first && source && known[dossierGroupDestination(first, patients, links[first.key])]?.has(source.sha256));
    if (first && first.sources.length === 1 && source?.file.origin === 'visit-transcript') {
        const identity = evaluateDraftGroupIdentity(first, patients, null);
        if (!identity.blocking && !identity.candidatePatientIds.length && first.key === creating?.groupKey
            && source.key === creating.sourceKey && dossierCreationCandidates(first).includes(source)) {
            return <div className={styles.embeddedPanel} data-testid="dossier-import">
                <article data-testid="dossier-group" data-group={first.key} data-identity={identity.status}>
                    <ReviewDossierSource group={first} source={source} onCancel={clearSelection} firstVisit />
                </article>
            </div>;
        }
    }
    return (
            <div className={newPatient ? styles.embeddedPanel : styles.panel} data-testid="dossier-import" aria-busy={busy ? 'true' : 'false'}>
                {newPatient ? groups.length ? <div className={styles.actions}>
                    <button {...tooltipProps("Torna alla prima visita")} type="button" className="mf-button-secondary" disabled={Boolean(busy)} onClick={clearSelection}>{filed ? 'Nuova prima visita' : newPatient.source === 'voice' ? 'Torna alla registrazione' : 'Scegli altri documenti'}</button>
                </div> : <>
                    <div data-new-patient-source="documents" hidden={newPatient.source !== 'documents'}>
                        <PatientDocumentCreate onActiveChange={newPatient.onActiveChange} onDocuments={(files) => {
                            if (loneDocumentImage(files)) return false;
                            readSelectionFiles(files.map(inputFile));
                            return true;
                        }} />
                        {lombardy ? <div className={styles.actions}>
                            <FseFolderButton patient={null} disabled={Boolean(busy)} onReady={reading => readFseFolder(reading, null)} />
                        </div> : null}
                    </div>
                    {newPatient.source === 'voice' ? <div data-new-patient-source="voice">
                        <FirstVisitRecorder onSource={prepareFirstVisit} />
                    </div> : null}
                </>
                : <section className={styles.section} aria-labelledby={`${ids}-pick`}>
                    <h2 id={`${ids}-pick`}>1. Scegli i documenti</h2>
                    <div className={styles.actions}>
                        <button {...tooltipProps("Seleziona una cartella di documenti")} type="button" className="mf-button-primary" disabled={Boolean(busy)} onClick={() => folderInput.current?.click()}>Scegli cartella</button>
                        <button {...tooltipProps("Seleziona uno o più documenti")} type="button" className="mf-button-secondary" disabled={Boolean(busy)} onClick={() => filesInput.current?.click()}>Scegli file</button>
                        {lombardy ? <FseFolderButton patient={fsePatient} disabled={Boolean(busy) || (initialPatientId !== null && !fsePatient)}
                            onReady={(reading) => readFseFolder(reading, initialPatientId)} /> : null}
                        <input ref={folderInput} type="file" hidden multiple data-testid="dossier-folder"
                            {...({ webkitdirectory: '' } as Record<string, string>)} onChange={readSelection} />
                        <input ref={filesInput} type="file" hidden multiple data-testid="dossier-files"
                            onChange={readSelection} />
                    </div>
                    <Disclosure title="Estrazione preparata (.json)"><div className={styles.actions}>
                        <button {...tooltipProps("Carica i dati estratti in formato JSON")} type="button" className="mf-button-secondary" disabled={Boolean(busy)} onClick={() => preparedInput.current?.click()}>
                            {prepared ? 'Sostituisci estrazione preparata' : 'Carica estrazione preparata'}</button>
                        {prepared ? <button {...tooltipProps("Escludi i dati preparati")} type="button" className="mf-button-secondary" disabled={Boolean(busy)}
                            onClick={() => { operation(); setPrepared(null); if (lastSelection.current) void readFiles(lastSelection.current, null, lastOrigin.current); }}>Rimuovi estrazione</button> : null}
                        <input ref={preparedInput} type="file" hidden disabled={Boolean(busy)} accept="application/json,.json" data-testid="dossier-prepared"
                            onChange={(event) => { void loadPrepared(event.currentTarget.files?.[0]); event.currentTarget.value = ''; }} />
                    </div></Disclosure>
                    {prepared ? <p role="status" data-testid="dossier-prepared-status">Estrazione preparata: {formatCountLabel(prepared.extraction.sources.length, 'documento', 'documenti')}
                        {prepared.extraction.preparedAt ? `, preparata il ${prepared.extraction.preparedAt.slice(0, 10)}` : ''}
                        {prepared.warnings.length ? <>; {formatCountLabel(prepared.warnings.length, 'voce ignorata', 'voci ignorate')}: <PrivacyBlur>{prepared.warnings.slice(0, 3).join(' ')}</PrivacyBlur></> : '.'}</p> : null}
                </section>}
                {busy ? <p role="status" aria-live="polite">{busy}</p> : null}
                {notice ? <p className={styles.notice} role="alert">{notice}</p> : null}
                {review.failed && <p className={styles.notice} role="alert">Dossier non leggibile.{' '}
                    <button {...tooltipProps("Riprova la lettura senza ripetere il salvataggio")} type="button" className="mf-button-secondary" disabled={Boolean(busy)}
                        onClick={() => { void openPatient(dossierPatientId, selectedExtraction); }}>Rileggi dossier</button></p>}
                {!groups.length && <DossierBatchPatients key={batchSelection} proposals={[]} scope={batchScope} revision={batchRevision}
                    busy={Boolean(busy)} onBusy={batchBusy} onCreated={refreshPatients} />}
                {groups.length ? (
                    <section className={styles.section} aria-labelledby={`${ids}-groups`}>
                        <h2 id={`${ids}-groups`}>{filed ? 'Trascrizione in scheda' : first ? 'Verifica a chi appartiene la trascrizione' : newPatient ? 'Collega i documenti alla scheda' : '2. Collega i documenti alla scheda'}</h2>
                        {backupProposed ? <DossierBackupProposal patients={dossierWritablePatientCount(groups)} disabled={Boolean(busy)} onChoice={setBackupChoice} />
                            : backupChoice.kind === 'made' ? <p role="status" data-testid="dossier-backup-made">Backup creato: {backupChoice.fileName}.</p> : null}
                        {!backupProposed && !creating && <DossierBatchPatients key={batchSelection} proposals={batchProposals}
                            scope={batchScope} revision={batchRevision} busy={Boolean(busy)} onBusy={batchBusy} onCreated={async (created) => {
                                setLinks(current => current === links ? { ...created, ...current } : current);
                                await refreshPatients();
                            }} />}
                        {groups.map((group) => {
                            const linked = dossierGroupDestination(group, patients, links[group.key]);
                            const baseIdentity = evaluateDraftGroupIdentity(group, patients, linked || null);
                            const confirmedGroup = withSourceConfirmations(group);
                            const identity = evaluateDraftGroupIdentity(confirmedGroup, patients, linked || null);
                            const effectiveGroup = markImportedSources(confirmedGroup, known[linked]);
                            const baseUncertainByKey = new Map((baseIdentity.uncertainDocuments ?? []).map((doc) => [doc.key, doc]));
                            const activeUncertainKeys = new Set((identity.uncertainDocuments ?? []).map((doc) => doc.key));
                            const acquirableSources = effectiveGroup.sources.filter((source) => source.status === 'ready' && !activeUncertainKeys.has(source.key)
                                && source.unverifiedIdentity !== 'pending');
                            const acquirable = acquirableSources.length;
                            const fresh = effectiveGroup.sources.filter((source) => source.status === 'ready').length;
                            const knownCount = effectiveGroup.sources.filter((source) => KNOWN_SOURCE_STATUSES.has(source.status)).length;
                            const match = identity.status === 'matched' ? patients.find((patient) => patient.id === linked) : undefined;
                            const sole = effectiveGroup.sources.length === 1 && effectiveGroup.sources[0];
                            const transcript = first === group && match && !identity.blocking && !baseUncertainByKey.size
                                && sole && !sole.admission && !sole.unverifiedIdentity ? sole : null;
                            const result = transcript && outcomes[transcript.key];
                            const cannotConfirm = !linked || identity.blocking || Boolean(busy);
                            const save = (closes: Record<string, ReportWait[]>) => <>
                                    <label className={styles.consent}>
                                        <input {...tooltipProps("Conferma che le fonti appartengono alla persona selezionata")} type="checkbox" checked={confirmations[group.key] === linked} disabled={cannotConfirm}
                                            onChange={(event) => {
                                                const checked = event.currentTarget.checked;
                                                setLinks((current) => ({ ...current, [group.key]: linked }));
                                                setConfirmations((current) => ({ ...current, [group.key]: checked ? linked : null }));
                                            }} />
                                        <span>{transcript ? 'Confermo che la trascrizione appartiene a questa persona.' : 'Ho controllato le fonti e confermo che appartengono alla scheda scelta.'}</span>
                                    </label>
                                    <div className={styles.actions}>
                                        <button {...tooltipProps("Salva le fonti selezionate nella scheda confermata")} type="button" className="mf-button-primary" disabled={cannotConfirm || confirmations[group.key] !== linked || !acquirable || backupProposed}
                                            onClick={() => { void acquire(effectiveGroup, linked, closes); }}>{transcript ? 'Allega la trascrizione alla scheda' : !knownCount ? `Salva ${formatCountLabel(acquirable, 'originale', 'originali')} nella scheda`
                                                : fresh ? formatCountLabel(acquirable, 'Importa solo 1 nuovo documento', 'Importa solo i {count} nuovi documenti', { template: true }) : 'Nulla da importare'}</button>
                                    </div>
                            </>;
                            const reports = transcript ? [] : acquirableSources.filter(({ key }) => !['stored', 'reused'].includes(String(outcomes[key]?.status)));
                            return (
                                <article key={group.key} className={styles.section} data-testid="dossier-group" data-group={group.key} data-identity={identity.status}>
                                    {transcript ? <p data-testid="dossier-source"><PrivacyBlur>{transcript.fileName} · Codice fiscale letto {identity.documentPatientCodes.join(', ')}</PrivacyBlur></p>
                                        : <h3><PrivacyBlur>{group.declaredTaxCode ? 'Cartella del Fascicolo' : groupTitle(group.key, group.sources)}</PrivacyBlur> · {formatCountLabel(group.sources.length, 'fonte', 'fonti')}</h3>}
                                    {knownCount && transcript ? <p role="status" data-testid="dossier-known">La stessa trascrizione è già presente nella scheda.</p>
                                    : knownCount ? <p className={styles.notice} role="alert" data-testid="dossier-known"><strong>ATTENZIONE: stai importando documenti già noti.</strong> {fresh
                                        ? `${formatCountLabel(knownCount, 'già presente (saltato automaticamente)', 'già presenti (saltati automaticamente)')} · ${formatCountLabel(fresh, 'nuovo selezionato', 'nuovi selezionati')} per l’importazione.`
                                        : formatCountLabel(knownCount, 'Il documento è già presente in cartella: nulla da importare.', 'Tutti i {count} documenti sono già presenti in cartella: nulla da importare.', { template: true })}</p> : null}
                                    {transcript && !(result?.status === 'skipped' && result.admission) ? null : <table className={styles.table} role="table">
                                        <caption>Inventario: ogni file selezionato ha uno stato.</caption>
                                        <thead><tr><th scope="col">N.</th><th scope="col">File</th><th scope="col">Lettura</th><th scope="col">Esito</th></tr></thead>
                                        <tbody>{effectiveGroup.sources.map((source, index) => {
                                            const outcome = outcomes[source.key];
                                            const uncertainDoc = source.status === 'ready' ? baseUncertainByKey.get(source.key) : undefined;
                                            const isUncertain = Boolean(uncertainDoc && activeUncertainKeys.has(source.key));
                                            const taxCodes = source.taxCodes.map((code) => `${code.value} (${!code.checksumValid ? 'controllo formale non valido'
                                                : excludedProfessionalCode(code) ? 'professionista esplicito'
                                                    : TAX_CODE_ROLE_LABEL[code.role] ?? 'attribuzione da verificare'})`);
                                            return <tr key={source.key} role="row" data-testid="dossier-source" data-source-status={source.status}
                                                data-identity-uncertain={uncertainDoc ? (isUncertain ? 'true' : 'confirmed') : undefined}>
                                                <td role="cell" data-label="N.">{index + 1}</td>
                                                <td role="cell" data-label="File"><PrivacyBlur>{source.relativePath}</PrivacyBlur>
                                                    <small className={styles.muted}>{source.classification.reason}</small></td>
                                                <td role="cell" data-label="Lettura">{source.admission ? null : <>{source.status === 'already_imported' ? null : describeExtraction(source)}
                                                    {source.cda ? <DossierCdaEvidence cda={source.cda} stepMap={source.extraction.stepMap} /> : null}
                                                    {source.categoryLabel ? <small data-testid="dossier-source-category">Categoria: {source.categoryLabel}</small> : null}
                                                    <small>{source.documentDate ? `Data: ${source.documentDate.value}` : 'Nessuna data esplicita'}</small>
                                                    {source.status === 'already_imported' ? null : <>
                                                        <small>{taxCodes.length ? <>CF letti: <PrivacyBlur>{taxCodes.join(', ')}</PrivacyBlur></> : 'Nessun CF leggibile'}</small>
                                                        <small>{formatCountLabel(source.facts.length, 'proposta', 'proposte')}</small>
                                                    </>}
                                                    {source.prepared ? <small data-testid="dossier-source-prepared">Estrazione preparata: {formatCountLabel(source.prepared.facts, 'proposta', 'proposte')}{source.prepared.patientLabel ? <>, paziente <PrivacyBlur>{source.prepared.patientLabel}</PrivacyBlur></> : ''}{source.prepared.notes.length ? <>. <PrivacyBlur>{source.prepared.notes.join(' ')}</PrivacyBlur></> : ''}</small>
                                                        : prepared && source.status === 'ready' ? <small className={styles.notice} data-testid="dossier-source-prepared">Assente dall’estrazione preparata: solo proposte del parser locale.</small> : null}</>}</td>
                                                <td role="cell" data-label="Esito">
                                                    {outcome?.status === 'skipped' && outcome.admission
                                                        ? <DossierSeparation admission={outcome.admission} disabled />
                                                        : source.admission ? <DossierSeparation key={source.sha256} admission={source.admission} disabled={Boolean(busy)}
                                                            onOpenParent={() => openSeparationParent(source)} onConfirm={lastOrigin.current ? undefined : () => void separateSource(source)} />
                                                        : outcome ? <strong data-testid="dossier-acquire-outcome">{ACQUIRE_LABEL['reason' in outcome ? outcome.reason : outcome.status]}</strong>
                                                        : ACQUIRE_LABEL[source.status]}
                                                    {isUncertain && uncertainDoc ? <small className={styles.notice} data-testid="dossier-source-uncertain">Codice fiscale incerto (<PrivacyBlur>{uncertainDoc.codes.join(', ')}</PrivacyBlur>): conferma questo documento o escludilo.</small> : null}
                                                    {source.unverifiedIdentity && source.status === 'ready' ? <>
                                                        {source.unverifiedIdentity === 'pending' ? <small className={styles.notice} data-testid="dossier-source-unverified">{DOSSIER_ADMISSION_LABEL.identity_unreadable}</small> : null}
                                                        <label className={styles.consent}>
                                                            <input {...tooltipProps("Conferma la fonte dopo averla verificata")} type="checkbox" checked={source.unverifiedIdentity === 'confirmed'} disabled={!linked || Boolean(busy)}
                                                                data-testid="dossier-source-confirm-unverified"
                                                                onChange={(event) => setSourceConfirmed(setConfirmedUnverified, group.key, source.key, event.currentTarget.checked || null)} />
                                                            <span>Appartiene alla scheda scelta</span></label>
                                                    </> : null}
                                                    {uncertainDoc ? <label className={styles.consent}>
                                                        <input {...tooltipProps("Conferma l’attribuzione del documento")} type="checkbox" checked={!isUncertain} disabled={!linked || Boolean(busy)}
                                                            data-testid="dossier-source-confirm-uncertain"
                                                            onChange={(event) => setSourceConfirmed(setConfirmedUncertain, group.key, source.key, event.currentTarget.checked ? [...uncertainDoc.codes] : null)} />
                                                        <span>Conferma questo documento</span></label> : null}
                                                    {canChangeExclusion(source) ? <label className={styles.consent}>
                                                        <input {...tooltipProps("Escludi solo questa fonte dall’importazione")} type="checkbox" checked={source.status === 'excluded'} disabled={Boolean(busy) || creating?.sourceKey === source.key}
                                                            onChange={(event) => setExcluded(group.key, source.key, event.currentTarget.checked)} />
                                                        <span>{creating?.sourceKey === source.key ? 'Escludi questa fonte (chiudi prima la creazione)' : 'Escludi questa fonte'}</span></label> : null}
                                                </td>
                                            </tr>;
                                        })}</tbody>
                                    </table>}
                                    {effectiveGroup.sources.some(source => !source.admission) ? <>
                                    {transcript && filed ? null : <p className={identity.blocking ? styles.notice : undefined} data-testid="dossier-identity" role={identity.blocking ? 'alert' : undefined}>
                                        {transcript ? 'Il codice fiscale coincide con una scheda esistente. Controlla anche il nome e la data di nascita.' : identity.message}
                                        {identity.missingPhysicianTaxCode ? <> <Link href="/settings/profilo" {...tooltipProps("Verifica i dati del medico")} data-testid="dossier-profile-link">Apri Profilo</Link></> : null}
                                    </p>}
                                    {match ? <p role="status" data-testid="dossier-patient-match">{transcript ? 'Scheda di destinazione · ' : 'Scheda già presente trovata: '}<PrivacyBlur>{patientLabel(match)}</PrivacyBlur></p> : null}
                                    {first && identity.candidatePatientIds.length ? null : <NewPatientFromDocument group={group} identityBlocking={identity.blocking} busy={Boolean(busy) || backupProposed || Boolean(creating && !creating.created)} linked={Boolean(linked)}
                                        creating={dossierCreationSource(creating, group.key, backupProposed)}
                                        onStart={(sourceKey) => setCreating({ groupKey: group.key, sourceKey, isCurrent: operation().isCurrent })}
                                        onCancel={() => { if (creating?.isCurrent()) operation(); setCreating(null); }}
                                        onCreated={async (patientId) => {
                                            setCreating(current => creating && current === creating ? { ...creating, created: true } : current);
                                            await refreshPatients();
                                            if (!creating?.isCurrent()) return;
                                            relink(group.key, patientId);
                                            setNotice('Scheda creata dal documento. Conferma il collegamento e salva gli originali: il documento già allegato viene riusato, non duplicato.');
                                        }} />}
                                    {transcript ? null : <PatientPicker id={`${ids}-${group.key}-patient`} label="Scheda di destinazione" patients={patients} value={linked} disabled={Boolean(busy)}
                                            onChange={(value) => { clearCreationReceipt(); setBatchRevision(revision => revision + 1); relink(group.key, value); void learnKnown(value); }} />}
                                    {result && <p role="status" data-testid="dossier-acquire-outcome">{attached
                                        ? result.status === 'stored' ? 'Trascrizione allegata e verificata.' : 'Trascrizione già presente e verificata.'
                                        : ACQUIRE_LABEL['reason' in result ? result.reason : result.status]}</p>}
                                    {transcript && filed ? <div className={styles.actions}>
                                        <Link {...tooltipProps("Controlla la cartella di destinazione")} className="mf-button-primary" href={`/patients/${linked}`}>Apri la scheda</Link>
                                    </div> : linked ? <PatientReportWaits key={linked} patientId={linked} documents={reports.map(draftReport)}
                                        names={Object.fromEntries(reports.map(({ sha256, fileName }) => [sha256, fileName]))}
                                        choices={waitChoices} onChoose={setWaitChoices} disabled={Boolean(busy)}>{save}</PatientReportWaits> : save({})}
                                    </> : null}
                                </article>
                            );
                        })}
                        {deletionAdvice ? <p role="status" data-testid="fse-cleanup">{deletionAdvice}</p> : null}
                    </section>
                ) : null}
                {bulkResult ? <p role="status" data-testid="dossier-bulk-result">
                    {formatCountLabel(bulkResult.accepted, 'proposta accettata', 'proposte accettate')}, {formatCountLabel(bulkResult.alreadyPresent, 'già presente', 'già presenti')}, {formatCountLabel(bulkResult.superseded + bulkResult.setAside, 'messa da parte', 'messe da parte')}; {formatCountLabel(bulkResult.leftPending, 'resta da decidere', 'restano da decidere')}.
                    {' '}{formatCountLabel(bulkResult.applied.reduce((sum, item) => sum + item.outcomes.filter((entry) => isWrittenOutcome(entry.outcome)).length, 0), 'scrittura confermata', 'scritture confermate')}
                    {bulkResult.applied.some((item) => item.partial) ? '. Alcune applicazioni sono parziali. Controlla i documenti indicati.' : '.'}
                    {bulkResult.skipped > 0 && <> {formatCountLabel(bulkResult.skipped, 'passaggio saltato', 'passaggi saltati')}. Controlla i documenti prima di riprovare.</>}
                    {bulkResult.unverified && <> {BULK_CHECK[bulkResult.unverified.step]} <PrivacyBlur>{bulkResult.fileName}</PrivacyBlur></>}
                </p> : null}
                {newPatient && (!view || (first && !attached)) ? null : <section className={styles.section} aria-labelledby={`${ids}-dossier`}>
                    <h2 id={`${ids}-dossier`}>{newPatient ? 'Rivedi i dati clinici' : '3. Rivedi il dossier'}</h2>
                    {newPatient ? null : <PatientPicker id={`${ids}-dossier-patient`} label="Scheda" patients={reviewOptions} value={dossierPatientId} disabled={Boolean(busy)}
                        onChange={(value) => { clearCreationReceipt(); closeReview(value); void loadDossier(value); }} />}
                    {view?.patient.id === dossierPatientId ? <><p data-testid="dossier-review-patient">Scheda in revisione: <PrivacyBlur>{patientLabel(view.patient)}</PrivacyBlur></p>
                    <DossierReview key={view.patient.id} view={view} busy={Boolean(busy || review.failed)} ports={ports}
                        runReview={action => currentReview.current === review && !review.failed ? action(operation()) : Promise.resolve()}
                        setBusy={setBusy} setNotice={setNotice} setBulkResult={setBulkResult}
                        outcomes={outcomes} visitId={attached} waitChoices={waitChoices} onChooseWaits={setWaitChoices}
                        reload={() => loadDossier(view.patient.id)} /></> : null}
                </section>}
            </div>
    );
}

type ReviewOperation = { signal: AbortSignal; isCurrent: () => boolean };
type ReviewProps = {
    view: PatientDossier; busy: boolean; ports: ReturnType<typeof createDossierPorts>;
    outcomes: Readonly<Record<string, DossierAcquireOutcome>>; visitId: string | null;
    waitChoices: ReportWaitChoices; onChooseWaits: (choices: ReportWaitChoices) => void;
    runReview: (action: (op: ReviewOperation) => Promise<void>) => Promise<void>;
    setBulkResult: (result: BulkReport | null) => void;
    setBusy: (value: string | null) => void; setNotice: (value: string | null) => void; reload: () => Promise<boolean>;
};

function DossierReview({ view, busy, ports, runReview, setBusy, setNotice, setBulkResult, reload, outcomes, visitId, waitChoices, onChooseWaits }: ReviewProps) {
    const waits = useReportWaits(view.patient.id);
    const proposals = useMemo(() => view.documents.map(document => matchReportWaits(storedReport(document), waits.open)), [view.documents, waits.open]);
    const [results, setResults] = useState<Record<string, DossierApplyResult>>({});
    const [withdrawals, setWithdrawals] = useState<Record<string, DossierAcquisitionReceipt>>({});
    const [unsettled, setUnsettled] = useState<ReadonlyMap<DossierDocumentView, string>>(new Map());
    const confirm = useConfirm();
    const [includeSummaries, setIncludeSummaries] = useState(false);
    const selection = visitId ? view.documents.filter(item => item.attachment.id === visitId) : view.documents;
    if (!selection.length) return visitId
        ? <p role="alert">Non riesco a rileggere la visita. Controlla gli allegati nella scheda.</p>
        : <p role="status" data-testid="dossier-empty">Nessun documento acquisito come dossier per questa scheda{view.invalidDocuments ? `; ${view.invalidDocuments} con record non leggibile` : ''}.</p>;
    const revise = <T,>(message: string, write: (op: ReviewOperation) => Promise<T>,
        accept: (result: T) => void, failure: string, withdrawal?: string) => runReview(async op => {
        if (withdrawal) {
            const answer = await confirm({ title: withdrawal, confirmLabel: 'Ritira', tone: 'danger' });
            if (!answer.confirmed || !op.isCurrent()) return;
        }
        setBusy(message); setNotice(null); setBulkResult(null);
        try {
            const result = await write(op);
            if (!op.isCurrent()) return;
            accept(result);
            await reload();
        } catch (error) {
            if (op.isCurrent()) setNotice(error instanceof DossierReviewNotice ? error.message
                : error instanceof DossierAbortedError ? `${error.message} Rileggi il dossier. Le scritture confermate restano registrate.` : failure);
        } finally { if (op.isCurrent()) setBusy(null); }
    });
    const target = ({ attachment }: DossierDocumentView) => ({
        patientId: view.patient.id, attachmentId: attachment.id, expected: attachment.currentness!,
    });
    const save = (document: DossierDocumentView, change: (record: DossierRecord) => DossierRecord) =>
        revise('Salvataggio della revisione…', op => saveDossierReview(ports, { ...target(document), ...op, change }),
            () => undefined, 'Salvataggio non verificato. Rileggi il dossier prima di riprovare.');
    const apply = (document: DossierDocumentView) =>
        revise('Verifica delle voci in scheda…', op => applyDossierDocument(ports, { ...target(document), ...op }),
            result => setResults(current => ({ ...current, [document.attachment.id]: result })),
            'Applicazione interrotta. Rileggi il dossier prima di riprovare.');
    const retry = (document: DossierDocumentView) =>
        revise('Nuova estrazione locale dall’originale conservato…', op => retryDossierExtraction(ports, { ...target(document), ...op }),
            outcome => setNotice(RETRY_NOTICE[outcome] ?? 'Questo documento non si può estrarre di nuovo.'),
            'Nuova estrazione non verificata. Rileggi il dossier prima di riprovare.');
    const bulk = () => revise('Accettazione del verificato e scrittura nella scheda…',
        op => acceptVerifiedAndApply(ports, { patientId: view.patient.id, includeSummaries, selection, ...op }), outcome => {
            const fileName = selection.find(doc => doc.attachment.id === outcome.unverified?.attachmentId)?.record.source.fileName;
            setBulkResult({ ...outcome, fileName, skipped: outcome.skipped - Number(Boolean(outcome.unverified)) });
            setResults(current => ({ ...current, ...Object.fromEntries(outcome.applied.map(item => [item.attachmentId, item])) }));
        }, 'Accettazione interrotta. Rileggi il dossier prima di riprovare.');
    const settle = (document: DossierDocumentView, chosenSha256: string | null, chosen: readonly ReportWait[]) => runReview(async op => {
        setBusy(chosenSha256 ? 'Chiusura dell’attesa…' : 'Riapertura dell’attesa…');
        setNotice(null);
        setUnsettled(new Map());
        const left = await settleReportWaits(ports, view.patient.id, document, chosenSha256, chosen, op.signal, op.isCurrent);
        if (op.isCurrent()) { setUnsettled(new Map([[document, left]])); setBusy(null); }
    });
    const withdraw = (document: DossierDocumentView, itemId?: string) => {
        const attachmentId = document.attachment.id;
        const missing = 'Esito del ritiro da verificare. Rileggi il dossier.';
        return revise('Ritiro in corso…',
            current => withdrawDossierAcquisition(ports, { patientId: view.patient.id, attachmentId, itemId, ...current }).catch(() => null),
            result => {
                if (result) setWithdrawals(current => ({ ...current, [attachmentId]: result }));
                else setNotice(missing);
            }, missing, itemId ? 'Ritirare questa voce dal diario?' : 'Ritirare le voci acquisite da questo documento?');
    };
    const receiptRead = (document: DossierDocumentView): DossierReceiptRead | undefined => {
        const id = document.attachment.id;
        const stored = view.acquisitions[id];
        const lastWithdrawal = withdrawals[id];
        const revision = stored?.state === 'read' ? stored.receipt?.revision : undefined;
        if (lastWithdrawal && lastWithdrawal.revision > (revision ?? -1)) return { state: 'read', receipt: lastWithdrawal };
        if (stored?.state !== 'read' || stored.receipt) return stored;
        for (const outcome of Object.values(outcomes)) {
            if ('acquisition' in outcome && outcome.attachmentId === id && outcome.acquisition?.sourceSha256 === document.record.source.sha256)
                return { state: 'read', receipt: outcome.acquisition };
        }
        return stored;
    };
    const documents = selection.map(document => {
        const acquisition = receiptRead(document);
        const coverage = dossierReviewCoverage(document, acquisition?.state === 'read' ? acquisition.receipt : null, acquisition?.state === 'failed');
        return { document, acquisition, coverage };
    });
    const receipt = buildDossierReceipt(documents.map(({ document, coverage }) => ({ ...document, coverage })), new Date());
    const receiptUrl = `data:application/json;charset=utf-8,${encodeURIComponent(JSON.stringify(receipt, null, 2))}`;
    const complete = documents.filter(({ coverage }) => coverage.complete).length;
    const withPrepared = !visitId && selection.some((document) => document.record.facts.some((fact) => fact.origin === 'prepared'));
    return <>
        {withPrepared ? <div className={styles.section} data-testid="dossier-bulk-panel">
            <p className={styles.muted}>Accetta e scrive le proposte dell’estrazione preparata la cui citazione si ritrova nel documento. Codici ICD-11 proposti, sintesi, conflitti, negazioni e citazioni non trovate restano da decidere nel documento.</p>
            <label className={styles.consent}>
                <input {...tooltipProps("Includi anche le sintesi nella selezione")} type="checkbox" checked={includeSummaries} disabled={busy} data-testid="dossier-bulk-summaries" onChange={(event) => setIncludeSummaries(event.currentTarget.checked)} />
                <span>Ho letto le sintesi e accetto anche quelle: sono testo riassunto, non verificabile parola per parola, e prendono il posto della voce con il documento intero.</span>
            </label>
            <div className={styles.actions}>
                <button {...tooltipProps("Accetta i dati verificati e scrivili in scheda")} type="button" className="mf-button-primary" disabled={busy || complete === view.documents.length} data-testid="dossier-bulk" onClick={() => { void bulk(); }}>Accetta il verificato e applica</button>
            </div>
        </div> : null}
        {visitId ? <p data-testid="dossier-summary">{complete ? 'Revisione completata.' : 'Controlla le proposte di questa visita. Puoi decidere quali voci aggiungere alla scheda.'}</p>
        : <p data-testid="dossier-summary"><strong>{complete} di {formatCountLabel(view.documents.length, 'documento', 'documenti')} completi.</strong> Un documento è completo solo con originale riletto, testo verificato, ogni proposta decisa, il residuo rivisto e le scritture confermate.</p>
        }
        {!visitId && view.invalidDocuments ? <p className={styles.notice}>{formatCountLabel(view.invalidDocuments, 'documento ha', 'documenti hanno')} un record dossier non leggibile e non {view.invalidDocuments === 1 ? 'viene' : 'vengono'} modificati.</p> : null}
        {documents.map(({ document, acquisition, coverage }) => <DossierDocument key={`${document.attachment.id}:${document.attachment.currentness?.revision ?? 0}:${document.attachment.currentness?.freshnessEpoch ?? 0}`} document={document} view={view} busy={busy}
            result={results[document.attachment.id]} onSave={(change) => save(document, change)} onApply={() => apply(document)} onRetry={() => retry(document)}
            acquisition={acquisition} coverage={coverage} ports={ports} onWithdraw={itemId => { void withdraw(document, itemId); }} onReload={() => { setNotice(null); void reload(); }}
            waits={<ReportWaitChoice waits={waits.open} names={{}} proposals={proposals.filter(({ key }) => key === document.record.source.sha256)}
                choices={waitChoices} onChoose={onChooseWaits} disabled={busy}>{closes => <>
                    {Object.entries(closes).filter(([, chosen]) => chosen.length).map(([sha256, chosen]) => <div key={sha256} className={styles.actions}>
                        <button {...tooltipProps('Registra che il referto è arrivato')} type="button" className="mf-button-secondary" disabled={busy}
                            onClick={() => { void settle(document, sha256, chosen); }}>{chosen.length === 1 ? 'Chiudi questa attesa' : 'Chiudi queste attese'}</button></div>)}
                    {waits.settled.filter(wait => wait.documents?.includes(document.attachment.id)).map(wait => <div key={wait.id} className={styles.actions} data-testid="report-wait-closed">
                        <span>Attesa chiusa: <PrivacyBlur>{reportWaitLabel(wait, waits.settled)}</PrivacyBlur></span>
                        <button {...tooltipProps('Rimetti l’attesa com’era prima')} type="button" className="mf-button-secondary" disabled={busy}
                            onClick={() => { void settle(document, null, [wait]); }}>Riapri l’attesa</button></div>)}
                    {unsettled.get(document) && <p className={styles.notice} role="alert">{unsettled.get(document)}</p>}
                </>}</ReportWaitChoice>} />)}
        <details className={styles.disclosure}>
            <summary>Riepilogo numerico del dossier</summary>
            <p className={styles.muted}>Solo conteggi, senza nomi né testi.</p>
            <dl data-testid="dossier-receipt">
                <dt>Fonti</dt><dd>{receipt.sources}</dd><dt>Originali riletti identici</dt><dd>{receipt.preservedVerified}</dd>
                <dt>Testo estratto</dt><dd>{receipt.extracted}</dd><dt>Estrazione non riuscita</dt><dd>{receipt.extractionFailed}</dd>
                <dt>Conservati senza estrazione</dt><dd>{receipt.notExtracted}</dd><dt>Completi</dt><dd>{receipt.complete}</dd>
                <dt>Revisione manuale · accettate / scritte</dt><dd>{receipt.factsAccepted} / {receipt.factsApplied}</dd>
                <dt>Originali cifrati misurati</dt><dd>{receipt.measuredStoredBytes.originals} caratteri{receipt.measuredStoredBytes.originalsUnmeasured
                    ? `; ${formatCountLabel(receipt.measuredStoredBytes.originalsUnmeasured, 'originale non misurato', 'originali non misurati')} (già presenti in MediFlow)` : ''}</dd>
                <dt>Artefatti cifrati (testo, proposte, registro)</dt><dd>{receipt.measuredStoredBytes.artifacts} caratteri{receipt.measuredStoredBytes.artifactsUnmeasured
                    ? `; ${formatCountLabel(receipt.measuredStoredBytes.artifactsUnmeasured, 'non misurato', 'non misurati')}` : ''}</dd>
            </dl>
            <p className={styles.muted}>Misure della serializzazione cifrata del client: non includono l’ingombro di SQLite, indici o backup.</p>
            <a {...tooltipProps("Salva il riepilogo dell’importazione")} className="mf-button-secondary" href={receiptUrl} download="mediflow-ricevuta-dossier.json">Scarica ricevuta</a>
        </details>
    </>;
}

function DossierDocument({ document, view, busy, result, onSave, onApply, onRetry, acquisition, coverage, ports, onWithdraw, onReload, waits }: {
    waits: ReactNode;
    document: DossierDocumentView; view: DossierPatientView; busy: boolean; result?: DossierApplyResult;
    onSave: (change: (record: DossierRecord) => DossierRecord) => Promise<void>; onApply: () => Promise<void>; onRetry: () => Promise<void>;
    acquisition?: DossierReceiptRead; coverage: DossierCoverage; ports: ReturnType<typeof createDossierPorts>; onWithdraw: (itemId?: string) => void; onReload: () => void;
}) {
    const ids = useId();
    const [draft, setDraft] = useState<DossierRecord>(document.record);
    const [newKind, setNewKind] = useState<DossierFactKind>('diagnosis');
    const [selectedFact, setSelectedFact] = useState<DossierFact | null>(null);
    const fullTextRef = useRef<HTMLDetailsElement>(null);
    const passageRef = useRef<HTMLElement>(null);
    const dirty = JSON.stringify(draft) !== JSON.stringify(document.record);
    const record = document.record;
    const handledSections = handledDossierSections(record, acquisition?.state === 'read' ? acquisition.receipt : null);
    const visibleFact = (fact: DossierFact) => dossierFactVisible(fact, handledSections);
    const written = (fact: DossierFact) => isWrittenOutcome(latestAppliedOutcome(record, fact.factId)?.outcome);
    const updateFact = (factId: string, change: (fact: DossierFact) => DossierFact) =>
        setDraft((current) => ({ ...current, facts: current.facts.map((fact) => fact.factId === factId ? invalidateTherapyEdit(fact, change(fact)) : fact) }));
    const units = record.extraction.state === 'extracted' ? record.extraction.units : [];
    const cdaReferences = dossierCdaReferences(record.cda, record.extraction.stepMap);
    const supported = (fact: DossierFact) => cdaFactIsSupported(fact, record.cda, document.textVerified ? document.text : null,
        units, cdaReferences.sections, cdaReferences.documentDate);
    const ready = record.facts.filter(fact => visibleFact(fact) && (fact.kind === 'observation' || supported(fact)) && eligibleDossierFact(record, fact, view.exemptionCodes));
    const checks = ready.filter(fact => fact.kind === 'observation').length;
    const writes = ready.length - checks;
    const checkLabel = formatCountLabel(checks, 'esame in sospeso', 'esami in sospeso');
    const applyLabel = formatCountLabel(writes, 'fatto accettato', 'fatti accettati');
    const unreadRows = document.residual.filter(segment => segment.unreadRow).length;
    const textUnits = units.map((unit) => ({ unit, text: unitText(document.text ?? '', unit) }));
    const unitTexts = new Map<number, string | null>();
    for (const { unit, text } of textUnits) {
        unitTexts.set(unit.index, unitTexts.has(unit.index) ? null : text);
    }
    const reparsedLabEvidence = useMemo(() => {
        const text = document.text;
        if (!document.textVerified || !text?.includes('\r') || record.extraction.state !== 'extracted'
            || !record.facts.some((fact) => fact.origin === 'parser:lab')) return null;
        const { facts } = extractDossierCandidates({
            text, units: record.extraction.units, fileName: record.source.fileName,
            documentDate: record.documentDate?.value ?? null, exemptionCodes: view.exemptionCodes,
        });
        return new Map(facts.filter((fact) => fact.origin === 'parser:lab').map((fact) => [fact.factId, fact.evidence]));
    }, [document.text, document.textVerified, record, view.exemptionCodes]);
    const verifiedPassage = (fact: DossierFact) => {
        const { evidence } = fact;
        if (!document.textVerified || typeof evidence?.excerpt !== 'string') return null;
        if (fact.origin === 'parser:lab' && reparsedLabEvidence) {
            const reparsed = reparsedLabEvidence.get(fact.factId);
            if (!reparsed || reparsed.unit !== evidence.unit || reparsed.start !== evidence.start || reparsed.end !== evidence.end) return null;
        }
        const passage = splitDossierPassage(unitTexts, evidence);
        const excerpt = evidence.excerpt.replace(/\s+/gu, ' ').trim();
        return passage && excerpt && passage.passage.replace(/\s+/gu, ' ').trim() === excerpt ? passage : null;
    };
    const selection = selectedFact ? verifiedPassage(selectedFact) : null;
    const showEvidence = (fact: DossierFact) => {
        const fullText = fullTextRef.current;
        if (!fullText) return;
        flushSync(() => setSelectedFact(fact));
        fullText.open = true;
        passageRef.current?.focus({ preventScroll: true });
        passageRef.current?.scrollIntoView({ block: 'center' });
    };
    return (
        <article className={styles.section} data-testid="dossier-document" data-complete={coverage.complete ? 'true' : 'false'}>
            <h3><PrivacyBlur>{record.source.fileName}</PrivacyBlur> · {record.documentDate ? record.documentDate.value : 'data non indicata'}
                {record.classification !== 'unknown' ? ` · ${documentClassLabel(record.classification)}` : ''}</h3>
            <p className={styles.muted}>{describeExtraction(record)} · originale {PRESERVATION_LABEL[record.preservation.state] ?? 'da rileggere'}
                {record.preservation.reusedExisting ? ' · già presente in MediFlow' : ''}</p>
            {record.separation ? <p className={styles.muted}>Separazione confermata · pagine {record.separation.parentPages.join(', ')} del documento iniziale</p> : null}
            {record.identity.verification === 'physician' ? <p className={styles.notice} data-testid="dossier-identity-unverified">Identità confermata da te, non verificata da MediFlow.</p> : null}
            {waits}
            <DossierAcquisitionReview document={document} ports={ports} read={acquisition} busy={busy || dirty} onWithdraw={onWithdraw} onReload={onReload} />
            {coverage.gaps.length ? <ul data-testid="dossier-gaps">{coverage.gaps.map((gap) => <li key={gap}>{DOSSIER_GAP_LABELS[gap]}</li>)}</ul>
                : coverage.complete ? <p data-testid="dossier-gaps"><strong>Completo.</strong></p> : null}
            <Disclosure title="Dettagli tecnici"><p className={styles.muted} data-testid="dossier-storage">{record.storage
                ? `Originale cifrato: ${record.storage.originalCiphertextChars} caratteri, misurati all’acquisizione.` : 'Originale già presente in MediFlow: spazio non misurato da questo flusso.'}
                {document.artifactCiphertextChars !== null ? ` Artefatto cifrato: ${document.artifactCiphertextChars} caratteri.` : ' Artefatto non misurato.'}</p></Disclosure>
            {record.pendingWrites?.length ? <p className={styles.notice} role="status">{formatCountLabel(record.pendingWrites.length, 'scrittura ha', 'scritture hanno')} esito da verificare. Controlla la scheda prima di procedere.</p> : null}
            {record.extraction.state === 'failed' ? <div className={styles.actions}>
                <span>{record.extractionAttempts?.length ? formatCountLabel(record.extractionAttempts.length, 'tentativo registrato', 'tentativi registrati') : ''}</span>
                <button {...tooltipProps("Rileggi il documento originale")} type="button" className="mf-button-secondary" disabled={busy || dirty} onClick={() => { void onRetry(); }}>Riprova l’estrazione dall’originale</button>
            </div> : null}
            {record.cda ? <DossierCdaEvidence cda={record.cda} stepMap={record.extraction.stepMap} /> : null}
            {document.text !== null ? <details className={styles.disclosure} ref={fullTextRef} id={`${ids}-full-text`}>
                <summary>Testo completo{document.textVerified ? '' : ' (non verificato)'}</summary>
                <dl>{textUnits.map(({ unit, text }, position) => <div key={`${unit.index}:${position}`}><dt>{unit.kind === 'page' ? `Pagina ${unit.index}` : 'Documento'}</dt>
                    <dd><DossierEvidenceText text={text}
                        selection={selectedFact?.evidence?.unit === unit.index ? selection : null} passageRef={passageRef} /></dd></div>)}</dl>
            </details> : <p className={styles.muted}>Nessun testo estratto. Consulta l’originale.</p>}
            {draft.facts.some(visibleFact) ? <table className={styles.table} role="table">
                <caption>Proposte e informazioni aggiunte. Il medico decide ciascuna.</caption>
                <thead><tr><th scope="col">Tipo</th><th scope="col">Contenuto</th><th scope="col">Confronto</th><th scope="col">Decisione</th></tr></thead>
                <tbody>{draft.facts.filter(visibleFact).map((fact) => {
                    const assessment = view.assessments.get(dossierFactRef(document.attachment.id, fact.factId));
                    const blockers = dossierFactBlockers(fact, { exemptionCodes: view.exemptionCodes, askPhysician: ['startDate'] });
                    const missingStart = fact.kind === 'therapy' && !fact.values.startDate;
                    const confirmedUnknown = missingStart && !fact.decidedBy && fact.values.status === 'active' && !fact.values.endDate && fact.values.confirmedWithoutStartOn;
                    if (missingStart && !confirmedUnknown) blockers.push('Indica l’inizio o conferma che la terapia è in corso con inizio non noto.');
                    const shownBlockers = fact.decision === 'accepted' ? blockers : blockers.filter((item) => item === UNUSUAL_GRAMS);
                    const proposedCode = fact.kind === 'diagnosis' ? fact.values.proposedCode : undefined;
                    const selectedDocumentCode = fact.values.codeSelection === 'document';
                    const chooseCode = (code: string, system = '', codeSelection = '') => updateFact(fact.factId, (item) => ({ ...decideByPhysician(item, 'pending'), values: { ...item.values, code, system, codeSelection } }));
                    const applied = latestAppliedOutcome(record, fact.factId);
                    const pending = record.pendingWrites?.some(claim => claim.factId === fact.factId);
                    const locked = written(fact) || busy || acquisition?.state === 'failed' && Boolean(fact.cdaEvidence) || Boolean(pending);
                    const evidence = fact.evidence;
                    const sourceIsCurrent = supported(fact);
                    const documentDate = sourceIsCurrent ? fact.cdaEvidence?.documentDate : undefined;
                    const canShowEvidence = verifiedPassage(fact);
                    const proposal = fact.kind === 'therapy' && fact.values.proposedStartDate;
                    const changeField = (name: string, value: string) => updateFact(fact.factId, item => name === 'startDate'
                        ? { ...decideByPhysician(item, item.decision), values: { ...item.values, startDate: value, startDateSource: 'manual', confirmedWithoutStartOn: '' } }
                        : { ...item, values: { ...item.values, [name]: value } });
                    const modelOnly = fact.origin === 'prepared' && !fact.cdaEvidence && fact.decision === 'pending';
                    return <tr key={fact.factId} role="row" data-testid="dossier-fact" data-kind={fact.kind} data-origin={fact.origin} data-decision={fact.decision} data-decided-by={fact.decidedBy}>
                        <td role="cell" data-label="Tipo">{DOSSIER_FACT_KIND_LABELS[fact.kind]}<small className={styles.muted}>{ORIGIN_LABEL[fact.origin] ?? fact.origin}</small></td>
                        <td role="cell" data-label="Contenuto">
                            {FIELDS[fact.kind].filter((field) => !(field.name === 'text' && fact.values.textSource === 'document')
                                && !(proposedCode && (field.name === 'code' || field.name === 'system'))).map((field) => <FactField key={field.name} spec={field} value={fact.values[field.name] ?? ''} disabled={locked}
                                id={`${ids}-${fact.factId}-${field.name}`} onChange={(value) => changeField(field.name, value)} />)}
                            {proposedCode ? <DossierCodeChoice fact={fact} proposedCode={proposedCode} locked={locked} id={`${ids}-${fact.factId}-code`} chooseCode={chooseCode} /> : null}
                            {fact.negated || fact.origin !== 'manual' ? <label className={styles.consent}>
                                <input {...tooltipProps("Indica se il testo nega il fatto")} type="checkbox" checked={fact.negated} disabled={locked} onChange={(event) => { const negated = event.currentTarget.checked; updateFact(fact.factId, (item) => ({ ...item, negated })); }} />
                                <span>Il testo nega questa informazione</span></label> : null}
                            <div className={styles.factNotes}>
                                {missingStart && fact.values.status === 'active' && !fact.values.endDate && record.documentDate?.value && !fact.negated ? (
                                    <label><input {...tooltipProps("Conferma l’assunzione alla data del documento e lascia vuoto l’inizio")} type="checkbox" disabled={locked} checked={!!confirmedUnknown}
                                        onChange={event => {
                                            const day = event.target.checked ? record.documentDate?.value ?? '' : '';
                                            updateFact(fact.factId, item => ({ ...decideByPhysician(item, day ? 'accepted' : 'pending'),
                                                values: { ...item.values, confirmedWithoutStartOn: day } }));
                                        }} /> Confermo l’assunzione con inizio non noto</label>
                                ) : null}
                                {missingStart ? <small className="type-meta">Inizio non indicato{record.documentDate ? ` · Riscontro del ${record.documentDate.value.split('-').reverse().join('/')}` : ''}</small> : null}
                                {modelOnly ? <small className="type-meta">Proposta da modello, da verificare sull’originale.</small> : null}
                                {evidence ? <small className="type-meta">Evidenza, unità {evidence.unit}: <PrivacyBlur>{evidence.excerpt}</PrivacyBlur></small> : null}
                                {proposal ? <small className="type-meta">Data estratta: <PrivacyBlur>{proposal.split('-').reverse().join('/')}</PrivacyBlur></small> : null}
                                {fact.cdaEvidence && sourceIsCurrent ? <small className="type-meta" data-cda-passage={fact.cdaEvidence.sectionId} data-pdf-step={fact.cdaEvidence.stepId}>Allegato CDA2 · Pagina {fact.cdaEvidence.page}</small> : null}
                                {documentDate && fact.values.date === documentDate.xml.day ? <small className="type-meta" data-pdf-step={documentDate.pdf.stepId}>Data di creazione · CDA2 e pagina {documentDate.pdf.page}</small> : null}
                                {record.cda && !sourceIsCurrent && !written(fact) ? <small className="type-meta">Serve un riscontro nel PDF e nel CDA2.</small> : null}
                                {fact.values.textSource === 'document' ? <small className="type-meta">Testo: il testo completo del documento, conservato sopra.</small> : null}
                                {qualifierNotes(fact).map((note) => <small key={note} className="type-meta" data-testid="dossier-qualifier"><PrivacyBlur>{note}</PrivacyBlur></small>)}
                            </div>
                            <div className={styles.factActions}>
                                {modelOnly ? <DossierSourceButton ports={ports} patientId={document.attachment.patientId} attachmentId={document.attachment.id}
                                    sourceSha256={record.source.sha256} fileName={document.attachment.name} mediaType={document.attachment.type}
                                    evidence={acquisitionEvidence({ status: 'review', reason: 'model_only' }, {
                                        passages: [], initialPage: units.find(unit => unit.kind === 'page' && unit.index === fact.evidence?.unit)?.index,
                                    })} disabled={busy} label="Apri fonte" /> : null}
                                {canShowEvidence ? <button {...tooltipProps("Vai al passaggio da verificare")} type="button" className="mf-button-text" aria-controls={`${ids}-full-text`}
                                    onClick={() => showEvidence(fact)}>Mostra nel testo</button> : null}
                            </div>
                            {shownBlockers.length ? <ul>{shownBlockers.map((item) => <li key={item}>{item}</li>)}</ul> : null}
                        </td>
                        <td role="cell" data-label="Confronto">{assessment ? <><strong>{ASSESSMENT_LABEL[assessment.status]}</strong><small>{assessment.detail}</small></> : null}
                            {applied ? <small data-testid="dossier-applied-outcome">Ultima scrittura: {applied.outcome}{applied.detail ? `, ${applied.detail}` : ''}</small> : null}</td>
                        <td role="cell" data-label="Decisione">
                            <label htmlFor={`${ids}-${fact.factId}-decision`} className={styles.muted}>Decisione</label>
                            <select {...tooltipProps("Scegli come trattare questa voce")} id={`${ids}-${fact.factId}-decision`} value={fact.decision} disabled={locked}
                                onChange={(event) => { const decision = event.currentTarget.value as DossierFact['decision']; updateFact(fact.factId, (item) => decideByPhysician(item, decision)); }}>
                                <option value="pending">Da decidere</option>
                                <option value="accepted" disabled={fact.kind === 'observation'}>{proposedCode
                                    ? selectedDocumentCode ? 'Accetta con il codice del documento'
                                        : fact.values.code ? 'Accetta con codice ICD-11' : 'Accetta diagnosi senza codice'
                                    : 'Accetta'}</option>
                                <option value="rejected">Rifiuta</option><option value="already_present">Già in scheda, non scrivere</option>
                            </select>
                            {fact.kind === 'observation' && !written(fact) ? <small>{pending || applied?.outcome === 'uncertain'
                                ? 'Controlla prima in Parametri se il risultato è già presente. Non inserirlo due volte.'
                                : 'Controlla il referto e inserisci il risultato a mano in Parametri.'}</small> : null}
                            {canReopenDossierFact(record, fact) ? <button type="button" className="mf-button-text" disabled={busy}
                                onClick={() => updateFact(fact.factId, item => decideByPhysician(item, 'pending'))}>
                                Ho controllato la scheda. Riporta tra le voci da decidere
                            </button> : null}
                            {fact.decidedBy ? <small data-testid="dossier-fact-decided-by">Da «Accetta il verificato»{fact.note ? `: ${fact.note}` : '.'}</small> : null}
                        </td>
                    </tr>;
                })}</tbody>
            </table> : null}
            {document.residual.length ? <details className={styles.disclosure} data-testid="dossier-residual" open={unreadRows > 0}>
                <summary>{unreadRows ? `${formatCountLabel(unreadRows, 'riga di esame non letta', 'righe di esame non lette')} · ` : ''}Testo non strutturato: {formatCountLabel(document.residual.length, 'segmento', 'segmenti')} senza proposta</summary>
                {!record.cda ? <p className={styles.muted}>Questi passaggi restano nel testo conservato. Aggiungi un’informazione se contengono dati utili, poi conferma il residuo.</p> : null}
                <dl>{[...document.residual].sort((left, right) => Number(right.unreadRow) - Number(left.unreadRow)).map((segment) => <div key={`${segment.unit}-${segment.start}`}><dt>{segment.unreadRow ? 'Riga non letta' : `Unità ${segment.unit}`}</dt>
                    <dd><PrivacyBlur>{segment.excerpt}</PrivacyBlur></dd></div>)}</dl>
            </details> : null}
            {!record.cda ? <div className={styles.actions}>
                <label htmlFor={`${ids}-new-kind`}>Aggiungi un’informazione omessa</label>
                <select {...tooltipProps("Scegli il tipo di dato da aggiungere")} id={`${ids}-new-kind`} value={newKind} disabled={busy} onChange={(event) => setNewKind(event.currentTarget.value as DossierFactKind)}>
                    {(Object.keys(DOSSIER_FACT_KIND_LABELS) as DossierFactKind[]).map((kind) => <option key={kind} value={kind}>{DOSSIER_FACT_KIND_LABELS[kind]}</option>)}
                </select>
                <button {...tooltipProps("Inserisci una voce nella revisione")} type="button" className="mf-button-secondary" disabled={busy} onClick={() => setDraft((current) => ({ ...current,
                    facts: [...current.facts, createManualDossierFact(newKind, { ...Object.fromEntries(FIELDS[newKind].map((field) => [field.name, ''])), ...DEFAULT_VALUES[newKind] }, crypto.randomUUID())] }))}>Aggiungi</button>
            </div> : null}
            <label className={styles.consent}>
                <input {...tooltipProps("Conferma la verifica del testo residuo")} type="checkbox" checked={draft.residualReview.state === 'acknowledged'} disabled={busy}
                    onChange={(event) => { const checked = event.currentTarget.checked; setDraft((current) => ({ ...current, residualReview: checked ? { state: 'acknowledged', at: new Date().toISOString() } : { state: 'pending' } })); }} />
                <span>Ho letto il testo e le pagine non lette: ciò che non è strutturato resta nel documento e nel testo conservato.</span>
            </label>
            <div className={styles.actions}>
                <button {...tooltipProps("Conserva le decisioni per riprenderle")} type="button" className="mf-button-secondary" disabled={!dirty || busy}
                    onClick={() => { void onSave((fresh) => ({ ...fresh, facts: draft.facts, residualReview: draft.residualReview, documentDate: draft.documentDate })); }}>Salva revisione</button>
                <button {...tooltipProps(checks ? "Gli esami in sospeso vengono solo riletti" : "Scrivi in scheda le voci accettate")} type="button" className="mf-button-primary" disabled={dirty || busy || acquisition?.state === 'failed' || ready.length === 0 || document.coverage.gaps.includes('identity_conflict')} onClick={() => { void onApply(); }}>
                    {!checks ? `Applica ${applyLabel}` : writes ? `Applica ${applyLabel} e rileggi ${checkLabel}` : `Rileggi ${checkLabel}`}
                </button>
            </div>
            {dirty ? <p className={styles.muted}>Salva la revisione prima di applicare. Se cambi scheda, destinazione o file, perderai le modifiche non salvate.</p> : null}
            {result?.admission ? <p role="status" data-testid="dossier-apply-result" className={styles.notice}>{DOSSIER_ADMISSION_LABEL[result.admission.code]}</p>
                : result ? <p role="status" data-testid="dossier-apply-result" className={result.partial ? styles.notice : undefined}>
                {result.partial ? 'Restano esiti da verificare. ' : 'Applicazione completata. '}
                {formatCountLabel(result.outcomes.length, 'voce esaminata', 'voci esaminate')}, {formatCountLabel(result.outcomes.filter((entry) => isWrittenOutcome(entry.outcome)).length, 'scrittura confermata', 'scritture confermate')}
                {result.stopped ? `. Operazione interrotta (${STOPPED_LABEL[result.stopped] ?? 'sessione'}). Le scritture confermate restano in scheda.` : '.'}
            </p> : null}
        </article>
    );
}

/** Nuova scheda da un documento PDF del gruppo, con il comando documentale esistente (stage, revisione, PIN). */
function NewPatientFromDocument({ group, identityBlocking, busy, linked, creating, onStart, onCancel, onCreated }: {
    group: DossierDraftGroup; identityBlocking: boolean; busy: boolean; linked: boolean; creating: string | null;
    onStart: (sourceKey: string) => void; onCancel: () => void; onCreated: (patientId: string) => Promise<void>;
}) {
    const ids = useId();
    const candidates = dossierCreationCandidates(group);
    const choice = useRef<HTMLSelectElement>(null);
    if (!creating) {
        if (identityBlocking || !candidates.length) return null;
        return <div className={styles.actions} data-testid="dossier-new-patient">
            {linked ? null : <strong>Nessuna scheda trovata per questo paziente.</strong>}
            <label htmlFor={`${ids}-source`}>Documento da cui creare la scheda</label>
            <PrivacyBlur interactive><select {...tooltipProps("Scegli il documento da cui ricavare i dati anagrafici")} id={`${ids}-source`} ref={choice} disabled={busy}>
                {candidates.map((item) => <option key={item.key} value={item.key}>{item.fileName}</option>)}
            </select></PrivacyBlur>
            <button {...tooltipProps("Avvia la creazione della scheda")} type="button" className="mf-button-secondary" disabled={busy} onClick={() => { if (choice.current?.value) onStart(choice.current.value); }}>Crea nuova scheda</button>
        </div>;
    }
    const source = group.sources.find(item => item.key === creating);
    return source && <ReviewDossierSource key={source.key} group={group} source={source} blocked={identityBlocking || !candidates.includes(source)} onCancel={onCancel} onCreated={onCreated} />;
}

function ReviewDossierSource({ group, source, onCancel, onCreated, blocked = false }: {
    group: DossierDraftGroup; source: DossierDraftSource; onCancel: () => void; blocked?: boolean;
} & ({ firstVisit: true; onCreated?: never } | { firstVisit?: false; onCreated: (patientId: string) => Promise<void> })) {
    const [prepared, setPrepared] = useState<{ key: string; file: File } | { key: string; error: string } | null>(null);
    const preparation = prepared?.key === source.key ? prepared : null;
    const file = preparation && 'file' in preparation ? preparation.file : null;
    useEffect(() => {
        let live = true;
        void readAdmittedDossierDraft(createDossierPorts(), source, db.getSessionReadSignal()).then((bytes) => {
            if (live) setPrepared({ key: source.key, file: new File([new Uint8Array(bytes)], source.fileName, { type: 'application/pdf' }) });
            bytes.fill(0);
        }).catch(error => {
            if (live) setPrepared({ key: source.key, error: error instanceof DossierAdmissionBlocked ? error.message : 'Documento non disponibile.' });
        });
        return () => { live = false; };
    }, [source]);
    return <div className={onCreated ? styles.section : undefined} data-testid="dossier-new-patient">
        {file ? <fieldset disabled={blocked} className="m-0 min-w-0 border-0 p-0"><PatientDocumentCreate dossier={{ file, proposals: groupIdentityProposals(group, source.key),
            ...(onCreated ? { onCreated: ({ patientId }) => { void onCreated(patientId); } } : { returnToVoice: onCancel }),
        }} /></fieldset> : <p role="status">{preparation && 'error' in preparation ? preparation.error : 'Preparazione del documento…'}</p>}
        {onCreated || !file ? <div className={styles.actions}><button {...tooltipProps("Chiudi la revisione in corso")} type="button" className="mf-button-secondary" onClick={onCancel}>
            {onCreated ? 'Chiudi la creazione' : 'Torna alla registrazione'}
        </button></div> : null}
    </div>;
}

function pickablePatients(patients: readonly DossierPatient[], query: string, value: string): readonly DossierPatient[] {
    const words = query.toLocaleLowerCase('it-IT').split(/\s+/u).filter(Boolean);
    return patients.filter((patient) => patient.id === value || words.every((word) => patientLabel(patient).toLocaleLowerCase('it-IT').includes(word)));
}

function PatientPicker({ id, label, patients, value, disabled, onChange }: {
    id: string; label: string; patients: readonly DossierPatient[]; value: string; disabled: boolean; onChange: (value: string) => void;
}) {
    const [query, setQuery] = useState('');
    const shown = pickablePatients(patients, query, value);
    return <div className={styles.fileLabel}>
        <label htmlFor={`${id}-search`}>Cerca per cognome, nome o codice fiscale</label>
        <input id={`${id}-search`} type="search" value={query} disabled={disabled} onChange={(event) => setQuery(event.currentTarget.value)} />
        <label htmlFor={id}>{label}</label>
        <PrivacyBlur interactive className="grid"><select {...tooltipProps("Seleziona la cartella di destinazione")} id={id} value={value} disabled={disabled} onChange={(event) => onChange(event.currentTarget.value)}>
            <option value="">Scegli una scheda</option>
            {shown.map((patient) => <option key={patient.id} value={patient.id}>{patientLabel(patient)}</option>)}
        </select></PrivacyBlur>
    </div>;
}

function DossierCodeChoice({ fact, proposedCode, locked, id, chooseCode }: {
    fact: DossierFact; proposedCode: string; locked: boolean; id: string; chooseCode: (code: string, system?: string, codeSelection?: string) => void;
}) {
    const [icd11Chosen, setIcd11Chosen] = useState(false);
    const { code = '', documentCode, documentSystem = '', proposedTitle } = fact.values;
    const choice = fact.values.codeSelection === 'document' ? 'document' : code || icd11Chosen ? 'icd11' : 'none';
    return <DiagnosisCodeChoice id={id} locked={locked} documentCode={documentCode} documentSystem={documentSystem}
        options={[{ code: proposedCode, title: proposedTitle }]} selected={choice === 'document' ? choice : choice === 'icd11' ? proposedCode : ''}
        chooseCode={(value, system, selection) => { setIcd11Chosen(system === 'ICD-11' && !selection); chooseCode(value, system, selection); }}>
        <FactField spec={{ name: 'code', label: 'Codice ICD-11 da registrare' }} value={choice === 'icd11' ? code : ''} disabled={locked || choice !== 'icd11'} id={id}
            onChange={(value) => { const typed = value.trim().toUpperCase(); setIcd11Chosen(true); chooseCode(typed, typed ? 'ICD-11' : ''); }} />
    </DiagnosisCodeChoice>;
}

export function FactField({ spec, value, disabled, id, onChange }: { spec: FieldSpec; value: string; disabled: boolean; id: string; onChange: (value: string) => void }) {
    return <div className={styles.fileLabel}>
        <label htmlFor={id}>{spec.label}</label>
        <PrivacyBlur interactive className="grid">{spec.type === 'textarea' ? <textarea id={id} value={value} disabled={disabled} rows={4} onChange={(event) => onChange(event.currentTarget.value)} />
            : spec.type === 'select' ? <select {...tooltipProps("Scegli il valore per questa voce")} id={id} value={value} disabled={disabled} onChange={(event) => onChange(event.currentTarget.value)}>
                {spec.options!.map(([option, label]) => <option key={option} value={option}>{label}</option>)}</select>
            : <input id={id} type={spec.type === 'date' ? 'date' : 'text'} value={value} disabled={disabled} onChange={(event) => onChange(event.currentTarget.value)} />}</PrivacyBlur>
    </div>;
}
