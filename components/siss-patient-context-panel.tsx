'use client';
import type { PatientIdentifierType } from '@/lib/patient-identity';

import { formatCountLabel } from '@/lib/format-count';
import { Disclosure } from '@/components/disclosure';

import { tooltipProps } from '@/lib/ui/tooltip';
import { useSissHandoff } from '@/hooks/use-siss-handoff';
import { normalizeSissPatientTaxCode } from '@/lib/siss-patient-context-shared';
import { SISS_ACTION_LIST, SISS_GROUP_LABELS, getSissActionDescriptor, type SissActionDescriptor } from '@/lib/siss-catalog';
import PrivacyBlur from '@/components/privacy-blur';
import { SISS_SECONDARY_PORTALS } from '@/lib/siss-urls';
import styles from './siss-workspace.module.css';
import { Copy, ExternalLink, LoaderCircle, RefreshCcw, ShieldAlert, ShieldCheck } from 'lucide-react';
import { copyToClipboard } from '@/lib/clipboard';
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

type Props = {
    patientId: string;
    patientTaxCode: string | null | undefined;
    identifierType?: PatientIdentifierType;
    embedded?: boolean;
    fseReadiness: FseReadinessState;
    onRefreshFseReadiness: () => void;
};

export type FseReadinessState = {
    loading: boolean;
    error: string | null;
    validation: ValidatePatientExportResponse | null;
};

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

const BLOCK_HEADER = 'flex flex-wrap items-center justify-between gap-x-4 gap-y-2';
const FACTS = 'grid gap-x-4 gap-y-1 sm:grid-cols-[minmax(7rem,auto)_1fr]';
const FACT_LABEL = 'type-meta text-[color:var(--lume-ink-muted)]';
const MUTED = 'type-meta text-[color:var(--lume-ink-muted)]';
const ROW = 'flex flex-wrap items-start justify-between gap-x-4 gap-y-2 border-b border-[color:var(--lume-record-island-rule)] py-3';
const ROW_ACTIONS = 'flex flex-wrap items-center justify-end gap-2';

function CopyFieldButton({ field, onCopy }: { field: PrescriptiveCopyField; onCopy: (field: PrescriptiveCopyField) => Promise<void> }) {
    return (
        <button type="button" onClick={() => void onCopy(field)} className="mf-button-text" {...tooltipProps(`Copia ${field.label.toLowerCase()}`)}>
            <Copy className="h-4 w-4" aria-hidden />
            {field.label}
        </button>
    );
}

export default function SissPatientContextPanel({ patientId, patientTaxCode, identifierType, embedded = false, fseReadiness, onRefreshFseReadiness }: Props) {
    const { activeAction, feedback, launch } = useSissHandoff({ patientId });
    const normalized = normalizeSissPatientTaxCode(patientTaxCode, identifierType);
    const hasTaxCode = normalized !== null;
    const { showToast } = useToast();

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
        if (!normalized) return;
        await handleCopyField({ key: 'patientTaxCode', label: 'Codice fiscale', value: normalized });
    };

    const validation = fseReadiness.validation;
    const portalButton = (item: SissActionDescriptor) => (
        <button key={item.action} type="button" className="mf-button-secondary"
            onClick={() => void launch(item.action)} disabled={Boolean(activeAction) || (item.requiresFiscalCode && !hasTaxCode)}
            aria-label={`Apri ${item.label}, fuori da MediFlow`} aria-busy={activeAction === item.action}
            {...tooltipProps(item.tooltip)}>
            <span className="text-left">{activeAction === item.action ? 'Apertura…' : item.label}</span>
            <ExternalLink size={16} aria-hidden />
        </button>
    );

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
                {!hasTaxCode && <p className={styles.notice}>Aggiungi un codice fiscale, STP o ENI in anagrafica.</p>}
                {Object.entries(SISS_GROUP_LABELS).map(([group, label]) => (
                    <section key={group} className={styles.group}>
                        <h4 className="type-strong">{label}</h4>
                        <div className={styles.services}>{SISS_ACTION_LIST.filter(item => item.group === group).map(portalButton)}</div>
                    </section>
                ))}
                {portalButton(getSissActionDescriptor('menu.open'))}
                <Disclosure className="mt-3" title="Altri servizi del Menu SISS">
                    <div className={styles.services}>
                        {SISS_SECONDARY_PORTALS.map(item => (
                            <a key={item.id} className="mf-button-text" href={item.url} target="_blank" rel="noopener noreferrer" {...tooltipProps(item.tooltip)}>
                                {item.label}<ExternalLink size={16} aria-hidden />
                            </a>
                        ))}
                    </div>
                </Disclosure>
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
            <Disclosure className={styles.disclosure} defaultOpen={Boolean(validation?.hasErrors || validation?.hasWarnings || fseReadiness.error)} title="Controllo FSE locale">
            <div className={styles.support}>
                <section className="grid gap-2">
                    <div className={BLOCK_HEADER}>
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
            <div className="grid gap-6 pt-3">
                    <section className="grid gap-2">
                        <h3 className="type-section-heading">Dati pronti da copiare nel portale</h3>
                        <div className={BLOCK_HEADER}>
                            <dl className="grid min-w-0 gap-0.5">
                                <dt className={FACT_LABEL}>Codice fiscale</dt>
                                <dd className="type-body break-all"><PrivacyBlur>{normalized ?? 'Non disponibile'}</PrivacyBlur></dd>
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
                                            <CopyFieldButton field={{ key: diagnosis.code, label: 'Diagnosi', value: [diagnosis.code, diagnosis.description].filter(Boolean).join(' ') }} onCopy={handleCopyField} />
                                        </li>
                                    ))}
                                </ul>
                            )}
                        </section>
                    </div>
                </div>
        </section>
    );
}
