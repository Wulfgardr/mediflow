'use client';
import type { PatientIdentifierType } from '@/lib/patient-identity';

import { formatCountLabel } from '@/lib/format-count';
import { Disclosure } from '@/components/disclosure';

import { useEffect, useState } from 'react';
import styles from './siss-workspace.module.css';
import { Copy, ExternalLink, LoaderCircle, RefreshCcw, ShieldAlert, ShieldCheck } from 'lucide-react';
import { completeSissPortalHandoff, prepareSissPortalWindow } from '@/lib/siss';
import { copyToClipboard } from '@/lib/clipboard';
import { buildSissPatientContextSummary, type SissPatientContextAction } from '@/lib/siss-patient-context-shared';
import {
    buildExemptionCopyFields,
    buildServicePrescriptionCopyFields,
    buildTherapyCopyFields,
    normalizeExemptionCodes,
    projectPrescriptiveTherapies,
    selectPrincipalDiagnoses,
    selectRecentServicePrescriptions,
    type PrescriptiveCopyField,
} from '@/lib/siss-prescriptive-context-projection';
import { type ValidatePatientExportResponse } from '@/lib/fse-validate-patient-contract';
import { db, type ServicePrescriptionStatus } from '@/lib/db';
import { useLiveQuery, useLiveQueryState } from '@/lib/live-query';
import { useToast } from '@/components/ui/toast-provider';
import {
    SISS_SESSION_OBSERVED_MODULE_LABELS,
    type SissSessionHealth,
    type SissSessionStatusResponse,
} from '@/lib/siss-session-shared';

type Props = {
    patientId: string;
    patientTaxCode: string | null | undefined;
    identifierType?: PatientIdentifierType;
    embedded?: boolean;
    fseReadiness: FseReadinessState;
    onRefreshFseReadiness: () => void;
};

type FeedbackState = {
    kind: 'success' | 'warning' | 'error';
    message: string;
    correlationId?: string | null;
};

type HandoffResponse = {
    status: 'handoff';
    action: SissPatientContextAction;
    title: string;
    mode: 'portal-handoff' | 'certified-api';
    handoffUrl: string;
    clipboardText: string | null;
    correlationId: string;
    message: string;
};

type ContextActionConfig = {
    action: SissPatientContextAction;
    label: string;
    caption: string;
};

type BlockedCapabilityConfig = {
    label: string;
    caption: string;
    reason: string;
};

export type FseReadinessState = {
    loading: boolean;
    error: string | null;
    validation: ValidatePatientExportResponse | null;
};

type SessionStatusState = {
    loading: boolean;
    error: string | null;
    status: SissSessionStatusResponse | null;
};

const ACTIONS: ContextActionConfig[] = [
    {
        action: 'prescription.create',
        label: 'Prescrittivo Regionale (PRREG)',
        caption: 'Apri il portale ufficiale del Prescrittivo Regionale (PRREG) con il CF pronto da incollare.',
    },
    {
        action: 'prosthetics.open',
        label: 'Protesica-RL',
        caption: 'Apri Assistente RL / Protesica-RL con il CF del paziente pronto da incollare.',
    },
    {
        action: 'fse.lookup',
        label: 'FSE',
        caption: 'Apri OpeFseIE con il CF del paziente pronto da incollare.',
    },
    {
        action: 'registry.lookup',
        label: 'Anagrafe',
        caption: 'Apri Gaia con il CF del paziente pronto da incollare.',
    },
    {
        action: 'menu.open',
        label: 'Menu SISS',
        caption: 'Apri il menu SISS dalla sessione browser attiva.',
    },
];

const BLOCKED_CAPABILITIES: BlockedCapabilityConfig[] = [
    {
        label: 'Prescrittivo nativo',
        caption: 'Compilazione e invio direttamente dentro MediFlow.',
        reason: 'Da aprire nel portale ufficiale: il percorso regionale certificato non e ancora disponibile in app.',
    },
    {
        label: 'FSE embedded',
        caption: 'Consultazione del fascicolo dentro l\'interfaccia del gestionale.',
        reason: 'Da aprire nel portale ufficiale: la consultazione dentro l\'app richiede un percorso regionale certificato.',
    },
    {
        label: 'SGDT',
        caption: 'Accesso contestuale ai percorsi territoriali regionali dal paziente aperto.',
        reason: 'Da aprire nel portale regionale: non c\'e ancora un aggancio paziente-specifico utilizzabile in app.',
    },
    {
        label: 'Certificati di malattia',
        caption: 'Emissione contestuale del certificato partendo dal paziente MediFlow.',
        reason: 'Da aprire nel portale ufficiale: il percorso certificato per l\'emissione non e ancora collegato.',
    },
];

/* S2: stessa etichetta usata nel form di TherapyManager per lo stato attivo. */
const THERAPY_STATUS_LABEL = 'Attiva';

/* S2: stesse etichette di STATUS_OPTIONS in service-prescription-manager.tsx
   (non esportate da li: piccola mappa statica duplicata qui per il solo display). */
const SERVICE_PRESCRIPTION_STATUS_LABEL: Record<ServicePrescriptionStatus, string> = {
    prescribed: 'Prescritta',
    booked: 'Prenotata',
    performed: 'Eseguita',
    report_received: 'Referto ricevuto',
    cancelled: 'Annullata',
};

/* S2: formattazione data compatta coerente con formatObservedAt qui sotto. */
function formatShortDate(value: Date | string | null | undefined): string {
    if (!value) return 'Data non disponibile';
    const date = new Date(value);
    if (Number.isNaN(date.getTime())) return 'Data non disponibile';

    return new Intl.DateTimeFormat('it-IT', { day: '2-digit', month: 'short', year: 'numeric' }).format(date);
}

function isHandoffResponse(value: unknown): value is HandoffResponse {
    return (
        typeof value === 'object' &&
        value !== null &&
        'status' in value &&
        value.status === 'handoff' &&
        'handoffUrl' in value &&
        typeof value.handoffUrl === 'string' &&
        'clipboardText' in value &&
        (typeof value.clipboardText === 'string' || value.clipboardText === null) &&
        'correlationId' in value &&
        typeof value.correlationId === 'string' &&
        'message' in value &&
        typeof value.message === 'string' &&
        'action' in value &&
        typeof value.action === 'string' &&
        'title' in value &&
        typeof value.title === 'string' &&
        'mode' in value &&
        (value.mode === 'portal-handoff' || value.mode === 'certified-api')
    );
}

function healthDotClassName(health: SissSessionHealth) {
    switch (health) {
        case 'recent':
            return 'graphite-status-dot is-recent';
        case 'stale':
            return 'graphite-status-dot is-stale';
        default:
            return 'graphite-status-dot is-absent';
    }
}

function healthChipClassName(health: SissSessionHealth) {
    if (health === 'recent') return 'graphite-chip-tone-success';
    if (health === 'stale') return 'graphite-chip-tone-warning';
    return 'graphite-chip-tone-muted';
}

const BLOCK_HEADER = 'flex flex-wrap items-center justify-between gap-x-4 gap-y-2';
const FACTS = 'grid gap-x-4 gap-y-1 sm:grid-cols-[minmax(7rem,auto)_1fr]';
const FACT_LABEL = 'type-meta text-[color:var(--lume-ink-muted)]';
const MUTED = 'type-meta text-[color:var(--lume-ink-muted)]';
const ROW = 'flex flex-wrap items-start justify-between gap-x-4 gap-y-2 border-b border-[color:var(--lume-record-island-rule)] py-3';
const ROW_ACTIONS = 'flex flex-wrap items-center justify-end gap-2';

function CopyFieldButton({ field, onCopy }: { field: PrescriptiveCopyField; onCopy: (field: PrescriptiveCopyField) => Promise<void> }) {
    return (
        <button type="button" onClick={() => void onCopy(field)} className="mf-button-text" title={`Copia ${field.label.toLowerCase()}`}>
            <Copy className="h-4 w-4" aria-hidden />
            {field.label}
        </button>
    );
}

function healthLabel(health: SissSessionHealth, recent: string, stale: string, absent: string) {
    if (health === 'recent') return recent;
    if (health === 'stale') return stale;
    return absent;
}

export default function SissPatientContextPanel({ patientId, patientTaxCode, identifierType, embedded = false, fseReadiness, onRefreshFseReadiness }: Props) {
    const [activeAction, setActiveAction] = useState<SissPatientContextAction | null>(null);
    const [feedback, setFeedback] = useState<FeedbackState | null>(null);
    const [sessionStatus, setSessionStatus] = useState<SessionStatusState>({
        loading: true,
        error: null,
        status: null,
    });

    const summary = buildSissPatientContextSummary({ patientTaxCode, identifierType });
    const hasTaxCode = summary.patientFiscalCodeReady;

    const { showToast } = useToast();

    /* S2: query client-side esplicite (D2-bis): il pannello non riceve
       piu' solo patientId/patientTaxCode, legge da solo terapie, prescrizioni
       specialistiche e record paziente (esenzioni, diagnosi) per la sezione
       "Contesto prescrittivo". Sola lettura: nessuna scrittura da qui. */
    const therapiesQuery = useLiveQueryState(
        () => db.therapies.query({ patientId }).toArray(),
        [patientId],
        undefined,
        ['therapies'],
    );
    const servicePrescriptionsQuery = useLiveQueryState(
        () => db.servicePrescriptions.query({ patientId }).toArray(),
        [patientId],
        undefined,
        ['service_prescriptions'],
    );
    const contextPatientQuery = useLiveQueryState(
        () => db.patients.get(patientId),
        [patientId],
        undefined,
        ['patients'],
    );

    const therapiesProjection = projectPrescriptiveTherapies(therapiesQuery.data);
    const recentServicePrescriptions = selectRecentServicePrescriptions(servicePrescriptionsQuery.data);
    const principalDiagnoses = selectPrincipalDiagnoses(contextPatientQuery.data?.diagnoses);
    const prescriptiveExemptionCodes = normalizeExemptionCodes(contextPatientQuery.data?.exemptions);

    /* S2: stesso pattern di risoluzione descrizione esenzione della
       modules page (fetch /api/exemptions, nessuna route nuova); se la
       risoluzione fallisce restano solo i codici, mai descrizioni inventate. */
    const exemptionDescriptions = useLiveQuery(
        async () => {
            if (!prescriptiveExemptionCodes.length) return new Map<string, string>();

            const response = await fetch(`/api/exemptions?codes=${encodeURIComponent(prescriptiveExemptionCodes.join(','))}`, {
                cache: 'no-store',
            });
            if (!response.ok) return new Map<string, string>();

            const payload = await response.json().catch(() => null) as Array<{ code: string; description: string }> | null;
            if (!Array.isArray(payload)) return new Map<string, string>();

            return new Map(payload.map((item) => [item.code.trim().toUpperCase(), item.description || '']));
        },
        [prescriptiveExemptionCodes.join('|')],
        undefined,
        ['exemptions'],
    );

    const handleCopyField = async (field: PrescriptiveCopyField) => {
        const copied = await copyToClipboard(field.value);
        showToast({
            tone: copied ? 'success' : 'error',
            title: copied ? 'Copiato negli appunti' : 'Copia non riuscita',
            description: field.label,
        });
    };

    const handleCopyTaxCode = async () => {
        const normalized = patientTaxCode?.trim().toUpperCase();
        if (!normalized) return;
        await handleCopyField({ key: 'patientTaxCode', label: 'Codice fiscale', value: normalized });
    };

    const refreshSessionStatus = async () => {
        setSessionStatus((current) => ({
            loading: true,
            error: null,
            status: current.status,
        }));

        try {
            const response = await fetch('/api/siss/session-status');
            const payload = await response.json().catch(() => null) as SissSessionStatusResponse | { error?: string } | null;

            if (!response.ok) {
                const message = payload && 'error' in payload && typeof payload.error === 'string'
                    ? payload.error
                    : 'Stato sessione SISS non disponibile';
                setSessionStatus({
                    loading: false,
                    error: message,
                    status: null,
                });
                return;
            }

            setSessionStatus({
                loading: false,
                error: null,
                status: payload as SissSessionStatusResponse,
            });
        } catch (error) {
            setSessionStatus({
                loading: false,
                error: error instanceof Error ? error.message : 'Errore inatteso nel controllo sessione SISS',
                status: null,
            });
        }
    };

    useEffect(() => {
        void refreshSessionStatus();
    }, [patientId]);

    const startFlow = async (action: SissPatientContextAction) => {
        setActiveAction(action);
        setFeedback(null);

        const popupWindow = prepareSissPortalWindow();
        if (!popupWindow) {
            setFeedback({
                kind: 'error',
                message: 'Il browser ha bloccato l\'apertura del portale SISS. Consenti i popup e riprova.',
            });
            setActiveAction(null);
            return;
        }

        try {
            const response = await fetch('/api/siss/context', {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json',
                },
                body: JSON.stringify({ patientId, action }),
            });

            const payload = await response.json().catch(() => null) as HandoffResponse | {
                error?: string;
                correlationId?: string | null;
            } | null;
            const errorMessage = payload && 'error' in payload && typeof payload.error === 'string'
                ? payload.error
                : 'Flusso SISS non disponibile';
            const errorCorrelationId = payload && 'correlationId' in payload && typeof payload.correlationId === 'string'
                ? payload.correlationId
                : null;

            if (!response.ok) {
                popupWindow.close();
                setFeedback({
                    kind: 'error',
                    message: errorMessage,
                    correlationId: errorCorrelationId,
                });
                return;
            }

            if (!isHandoffResponse(payload)) {
                throw new Error('Risposta SISS non valida');
            }

            const handoffResult = await completeSissPortalHandoff({
                handoffUrl: payload.handoffUrl,
                clipboardText: payload.clipboardText ?? undefined,
                successMessage: payload.message,
                popupWindow,
            });
            if (!handoffResult.opened) {
                popupWindow.close();
            }

            setFeedback({
                kind: handoffResult.success ? 'success' : handoffResult.opened ? 'warning' : 'error',
                message: `${payload.title}: ${handoffResult.message}`,
                correlationId: payload.correlationId,
            });

            if (handoffResult.opened) {
                const actionConfig = ACTIONS.find((item) => item.action === action);
                const now = new Date();
                void db.sissHandoffs.add({
                    id: crypto.randomUUID(),
                    patientId,
                    action,
                    moduleLabel: actionConfig?.label ?? payload.title,
                    reason: 'Portale regionale aperto dal pannello contesto paziente SISS.',
                    startedAt: now,
                    outcome: 'started',
                    correlationId: payload.correlationId,
                    createdAt: now,
                    updatedAt: now,
                }).catch((logError) => {
                    console.warn('[MediFlow] SISS handoff diary write failed:', logError);
                });
            }
        } catch (error) {
            popupWindow.close();
            setFeedback({
                kind: 'error',
                message: error instanceof Error ? error.message : 'Errore inatteso nel flusso SISS',
            });
        } finally {
            setActiveAction(null);
        }
    };

    const validation = fseReadiness.validation;
    const sessionData = sessionStatus.status;
    const formatObservedAt = (value: string | null) => {
        if (!value) return 'Non osservato';
        const date = new Date(value);
        if (Number.isNaN(date.getTime())) return value;

        return new Intl.DateTimeFormat('it-IT', {
            day: '2-digit',
            month: '2-digit',
            hour: '2-digit',
            minute: '2-digit',
        }).format(date);
    };

    const remoteSignatureCheckpoint = sessionData?.checkpoints.find((checkpoint) => checkpoint.key === 'remote-signature') ?? null;
    const roleSelectionCheckpoint = sessionData?.checkpoints.find((checkpoint) => checkpoint.key === 'role-selection') ?? null;

    return (
        <section className={embedded ? styles.panel : `${styles.panel} patient-detail-section border p-5 md:p-6`}>
            {!embedded && (
                <header>
                    <h2 className="type-section-heading">SISS e FSE</h2>
                </header>
            )}

            <div role="region" aria-label="Passaggio al portale regionale">
                <h3 className={styles.heading}>
                    Passaggio al portale regionale
                </h3>
                <p className={styles.caption}>L’atto regionale si svolge nel portale ufficiale.</p>
                <p className={styles.caption}>{hasTaxCode ? 'Codice fiscale disponibile da copiare.' : 'Codice fiscale mancante o non valido.'}</p>
                {!hasTaxCode && (
                    <p className={styles.notice}>
                        Le azioni paziente-specifiche richiedono un codice fiscale valido nel profilo; il Menu SISS resta apribile.
                    </p>
                )}
                <div className={styles.services}>
                    {ACTIONS.map((item) => {
                        const isLoading = activeAction === item.action;
                        const state = summary.actionStates.find((actionState) => actionState.action === item.action);
                        const disabled = Boolean(activeAction) || !state?.available;

                        return (
                            <button
                                key={item.action}
                                type="button"
                                onClick={() => void startFlow(item.action)}
                                disabled={disabled}
                                className="mf-button-secondary"
                                aria-label={`Apri ${item.label}, fuori da MediFlow`}
                                aria-busy={isLoading}
                                title={item.caption}
                            >
                                <span className="text-left">{isLoading ? 'Apertura' : 'Apri'} {item.label}</span>
                                <ExternalLink size={16} aria-hidden="true" />
                            </button>
                        );
                    })}
                </div>
            </div>


            {feedback && (
                <div
                    className={`mt-4 siss-feedback ${
                        feedback.kind === 'success'
                            ? 'siss-feedback-success'
                            : feedback.kind === 'warning'
                                ? 'siss-feedback-warning'
                                : 'siss-feedback-error'
                    }`}
                    aria-live="polite"
                >
                    <div className="flex items-start gap-2">
                        {feedback.kind === 'error' ? (
                            <ShieldAlert className="mt-0.5 h-4 w-4 shrink-0" />
                        ) : (
                            <ShieldCheck className="mt-0.5 h-4 w-4 shrink-0" />
                        )}
                        <div className="min-w-0 space-y-1">
                            <p className="break-words">{feedback.message}</p>
                            {feedback.correlationId && (
                                <Disclosure className="text-xs opacity-70" title="Dettagli tecnici">
                                    <p className="mt-1 break-all">Riferimento: <span className="type-code">{feedback.correlationId}</span></p>
                                </Disclosure>
                            )}
                        </div>
                    </div>
                </div>
            )}
            {/* checks are separate from commands and exposed on warnings/errors. */}
            <Disclosure className={styles.disclosure} defaultOpen={Boolean(validation?.hasErrors || validation?.hasWarnings || fseReadiness.error)} title="Requisiti e controllo locale dei dati">
            <div className={styles.support}>
                <section className="grid gap-2">
                    <div className={BLOCK_HEADER}>
                        <h3 className="type-section-heading">Accesso regionale</h3>
                        <button
                            type="button"
                            onClick={() => void refreshSessionStatus()}
                            disabled={sessionStatus.loading}
                            className="mf-button-text"
                            aria-label="Aggiorna stato accesso regionale"
                        >
                            {sessionStatus.loading ? <LoaderCircle className="h-4 w-4 animate-spin" aria-hidden /> : <RefreshCcw className="h-4 w-4" aria-hidden />}
                            Aggiorna
                        </button>
                    </div>

                    {sessionStatus.error ? (
                        <p className="type-meta text-[color:var(--lume-signal-critical)]">Stato accesso non leggibile in locale.</p>
                    ) : sessionData ? (
                        <>
                            <div className="flex flex-wrap gap-1.5">
                                <span className={`graphite-chip ${healthChipClassName(sessionData.sessionHealth)}`}>
                                    <span className={healthDotClassName(sessionData.sessionHealth)} aria-hidden />
                                    {healthLabel(sessionData.sessionHealth, 'Accesso attivo', 'Accesso recente', 'Accesso assente')}
                                </span>
                                {remoteSignatureCheckpoint && (
                                    <span className={`graphite-chip ${healthChipClassName(remoteSignatureCheckpoint.health)}`}>
                                        <span className={healthDotClassName(remoteSignatureCheckpoint.health)} aria-hidden />
                                        {healthLabel(remoteSignatureCheckpoint.health, 'Firma remota', 'Firma vista', 'Firma assente')}
                                    </span>
                                )}
                                {roleSelectionCheckpoint && (
                                    <span className={`graphite-chip ${healthChipClassName(roleSelectionCheckpoint.health)}`}>
                                        <span className={healthDotClassName(roleSelectionCheckpoint.health)} aria-hidden />
                                        {healthLabel(roleSelectionCheckpoint.health, 'Ruolo confermato', 'Ruolo visto', 'Ruolo assente')}
                                    </span>
                                )}
                            </div>

                            <dl className={FACTS}>
                                <dt className={FACT_LABEL}>Ultimo modulo</dt>
                                <dd className="type-body">
                                    {sessionData.lastModule ? SISS_SESSION_OBSERVED_MODULE_LABELS[sessionData.lastModule] : '–'}
                                    <span className="text-[color:var(--lume-ink-muted)]"> · {formatObservedAt(sessionData.lastModuleAt)}</span>
                                </dd>
                            </dl>

                            <p className={MUTED}>Stato letto localmente.</p>

                            {sessionData.warning && (
                                <p className="type-meta text-[color:var(--lume-signal-warning)]">Stato accesso non aggiornato di recente.</p>
                            )}
                        </>
                    ) : (
                        <p className={MUTED}>Controllo locale dell&apos;accesso in corso…</p>
                    )}
                </section>

                <section className="grid gap-2">
                    <div className={BLOCK_HEADER}>
                        <h3 className="type-section-heading">Controllo FSE locale</h3>
                        <button
                            type="button"
                            onClick={() => void onRefreshFseReadiness()}
                            disabled={fseReadiness.loading}
                            className="mf-button-text"
                            aria-label="Aggiorna controllo FSE locale"
                        >
                            {fseReadiness.loading ? <LoaderCircle className="h-4 w-4 animate-spin" aria-hidden /> : <RefreshCcw className="h-4 w-4" aria-hidden />}
                            Aggiorna
                        </button>
                    </div>

                    <p className={MUTED}>Verifica locale dei dati che servono prima di operare sul fascicolo regionale.</p>

                    {fseReadiness.error ? (
                        <p className="type-meta text-[color:var(--lume-signal-critical)]">Controllo FSE non disponibile al momento.</p>
                    ) : validation ? (
                        <dl className={FACTS}>
                            {([['Terapie', validation.therapyMedication], ['Parametri', validation.observationVitals]] as const).map(([label, group]) => (
                                <div key={label} className="contents">
                                    <dt className={`${FACT_LABEL} flex items-center gap-2`}>
                                        <span className={`graphite-status-dot ${group.errorCount > 0 || group.warningCount > 0 ? 'is-stale' : 'is-recent'}`} aria-hidden />
                                        {label}
                                    </dt>
                                    <dd className="type-body">
                                        {group.total} record
                                        {' · '}
                                        {formatCountLabel(group.errorCount, 'blocco', 'blocchi')}
                                        {' · '}
                                        {formatCountLabel(group.warningCount, 'avviso', 'avvisi')}
                                    </dd>
                                </div>
                            ))}
                        </dl>
                    ) : null}
                </section>
            </div>

            </Disclosure>
            <Disclosure className={styles.disclosure} title="Dati da consultare o copiare nel portale">
                <div className="grid gap-6 pt-3">
                    <section className="grid gap-2">
                        <h3 className="type-section-heading">Contesto prescrittivo</h3>
                        <p className={MUTED}>
                            Dati locali del paziente da ritrascrivere o consultare nel portale PRREG. Vista di sola lettura: nessuna scrittura da qui.
                        </p>
                        <div className={BLOCK_HEADER}>
                            <dl className="grid min-w-0 gap-0.5">
                                <dt className={FACT_LABEL}>Codice fiscale</dt>
                                <dd className="type-body break-all">{patientTaxCode?.trim() || 'Non disponibile'}</dd>
                            </dl>
                            <button
                                type="button"
                                onClick={() => void handleCopyTaxCode()}
                                disabled={!hasTaxCode}
                                className="mf-button-secondary"
                            >
                                <Copy className="h-4 w-4" aria-hidden />
                                Copia CF
                            </button>
                        </div>
                    </section>

                    <div className="grid gap-6 lg:grid-cols-2">
                        <section className="grid content-start gap-1">
                            <div className={BLOCK_HEADER}>
                                <h4 className="type-section-heading">Terapie attive</h4>
                                {therapiesProjection.inactiveCount > 0 && (
                                    <span className="graphite-chip graphite-chip-tone-muted">+{therapiesProjection.inactiveCount} non attive</span>
                                )}
                            </div>

                            {therapiesQuery.loading && !therapiesQuery.data ? (
                                <p className={MUTED}>Caricamento terapie…</p>
                            ) : therapiesQuery.error ? (
                                <p className="type-meta text-[color:var(--lume-signal-critical)]">Terapie non disponibili in locale.</p>
                            ) : therapiesProjection.active.length === 0 ? (
                                <p className={MUTED}>Nessuna terapia attiva.</p>
                            ) : (
                                <ul className="grid">
                                    {therapiesProjection.active.map((therapy) => (
                                        <li key={therapy.id} className={ROW}>
                                            <div className="min-w-0">
                                                <p className="type-strong">{therapy.drugName}</p>
                                                <p className={MUTED}>
                                                    {therapy.dosage}
                                                    {therapy.aic ? ` · AIC ${therapy.aic}` : ''}
                                                    {therapy.atc ? ` · ATC ${therapy.atc}` : ''}
                                                </p>
                                            </div>
                                            <div className={ROW_ACTIONS}>
                                                <span className="graphite-chip graphite-chip-tone-success">{THERAPY_STATUS_LABEL}</span>
                                                {buildTherapyCopyFields(therapy).map((field) => (
                                                    <CopyFieldButton key={field.key} field={field} onCopy={handleCopyField} />
                                                ))}
                                            </div>
                                        </li>
                                    ))}
                                </ul>
                            )}
                        </section>

                        <section className="grid content-start gap-1">
                            <h4 className="type-section-heading">Prescrizioni specialistiche recenti</h4>

                            {servicePrescriptionsQuery.loading && !servicePrescriptionsQuery.data ? (
                                <p className={MUTED}>Caricamento prescrizioni…</p>
                            ) : servicePrescriptionsQuery.error ? (
                                <p className="type-meta text-[color:var(--lume-signal-critical)]">Prescrizioni non disponibili in locale.</p>
                            ) : recentServicePrescriptions.length === 0 ? (
                                <p className={MUTED}>Nessuna prescrizione specialistica recente.</p>
                            ) : (
                                <ul className="grid">
                                    {recentServicePrescriptions.map((prescription) => (
                                        <li key={prescription.id} className={ROW}>
                                            <div className="min-w-0">
                                                <p className="type-strong">{prescription.serviceName}</p>
                                                <p className={MUTED}>
                                                    {formatShortDate(prescription.prescribedAt)}
                                                    {prescription.requestReference ? ` · Rif. ${prescription.requestReference}` : ''}
                                                </p>
                                            </div>
                                            <div className={ROW_ACTIONS}>
                                                <span className="graphite-chip">{SERVICE_PRESCRIPTION_STATUS_LABEL[prescription.status]}</span>
                                                {buildServicePrescriptionCopyFields(prescription).map((field) => (
                                                    <CopyFieldButton key={field.key} field={field} onCopy={handleCopyField} />
                                                ))}
                                            </div>
                                        </li>
                                    ))}
                                </ul>
                            )}
                        </section>

                        <section className="grid content-start gap-1">
                            <h4 className="type-section-heading">Esenzioni</h4>

                            {contextPatientQuery.loading && !contextPatientQuery.data ? (
                                <p className={MUTED}>Caricamento esenzioni…</p>
                            ) : contextPatientQuery.error ? (
                                <p className="type-meta text-[color:var(--lume-signal-critical)]">Esenzioni non disponibili in locale.</p>
                            ) : prescriptiveExemptionCodes.length === 0 ? (
                                <p className={MUTED}>Nessuna esenzione registrata.</p>
                            ) : (
                                <ul className="grid">
                                    {prescriptiveExemptionCodes.map((code) => {
                                        const description = exemptionDescriptions?.get(code) ?? '';
                                        return (
                                            <li key={code} className={ROW}>
                                                <div className="min-w-0">
                                                    <p className="type-strong">{code}</p>
                                                    {description && <p className={MUTED}>{description}</p>}
                                                </div>
                                                <div className={ROW_ACTIONS}>
                                                    {buildExemptionCopyFields(code).map((field) => (
                                                        <CopyFieldButton key={field.key} field={field} onCopy={handleCopyField} />
                                                    ))}
                                                </div>
                                            </li>
                                        );
                                    })}
                                </ul>
                            )}
                        </section>

                        <section className="grid content-start gap-1">
                            <h4 className="type-section-heading">Diagnosi principali</h4>

                            {contextPatientQuery.loading && !contextPatientQuery.data ? (
                                <p className={MUTED}>Caricamento diagnosi…</p>
                            ) : contextPatientQuery.error ? (
                                <p className="type-meta text-[color:var(--lume-signal-critical)]">Diagnosi non disponibili in locale.</p>
                            ) : principalDiagnoses.length === 0 ? (
                                <p className={MUTED}>Nessuna diagnosi registrata.</p>
                            ) : (
                                <ul className="grid">
                                    {principalDiagnoses.map((diagnosis, index) => (
                                        <li key={`${diagnosis.code}-${index}`} className={ROW}>
                                            <div className="min-w-0">
                                                <p className="type-strong">{diagnosis.description || diagnosis.code}</p>
                                                <p className={MUTED}>
                                                    {diagnosis.code}
                                                    {' · '}
                                                    {formatShortDate(diagnosis.date)}
                                                </p>
                                            </div>
                                        </li>
                                    ))}
                                </ul>
                            )}
                        </section>
                    </div>
                </div>
            </Disclosure>

            <Disclosure className="group mt-4" title={<><span className="flex items-center gap-2">
                        Funzioni non automatiche
                        <span className="graphite-chip graphite-chip-tone-muted">{BLOCKED_CAPABILITIES.length}</span>
                    </span></>}>
                <div className="mt-2 siss-blocked-list">
                    {BLOCKED_CAPABILITIES.map((item) => (
                        <div key={item.label} className="siss-blocked-item">
                            <div className="siss-blocked-item-label">{item.label}</div>
                            <p className="siss-blocked-item-caption">{item.caption}</p>
                            <p className="siss-blocked-item-reason">{item.reason}</p>
                        </div>
                    ))}
                </div>
                <p className={`mt-2 ${MUTED}`}>
                    Queste operazioni restano da svolgere nel portale ufficiale: il percorso regionale certificato non e ancora disponibile in app.
                </p>
            </Disclosure>


        </section>
    );
}
