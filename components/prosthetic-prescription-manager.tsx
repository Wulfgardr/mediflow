'use client';

import { Button } from '@/components/ui/button';
import PrivacyBlur from '@/components/privacy-blur';
import { usePrivacyOptional } from '@/components/privacy-provider';
import { PatientSheetMenu } from '@/components/patient-sheet-menu';
import { CollapsibleSection } from '@/components/kree8/collapsible-section';
import { ViewState } from '@/components/ui/view-state';
import { formatCountLabel } from '@/lib/format-count';
import { Disclosure } from '@/components/disclosure';

import styles from './clinical-register.module.css';
import { type FormEvent, type ReactNode, useEffect, useId, useMemo, useRef, useState } from 'react';
import { LoaderCircle, MoreHorizontal, Plus } from 'lucide-react';
import { db, type ProstheticPrescription, type ProstheticPrescriptionCategory, type ProstheticPrescriptionStatus } from '@/lib/db';
import { writeFailureMessage } from '@/lib/write-failure-message';
import { useConfirm } from '@/components/ui/confirm-dialog';
import { useToast } from '@/components/ui/toast-provider';
import { DocumentReferenceChip } from '@/components/document-reference-chip';
import { ProstheticsOriginalLinks } from './prosthetics-source-documents';
import type { ProstheticsCatalogSelection } from '@/lib/reference-data/prosthetics-catalog-contract';
import { ProstheticsCatalogLookup } from '@/components/prosthetics-catalog-manager-lookup';
import { Badge } from '@/components/ui/badge';
import { useRuntimeTwinPendingForm } from '@/components/runtime-twin-design';
import type { SemanticSignal } from '@/lib/ui-semantic-signal';
import { isProstheticTransitionAllowed } from '@/lib/clinical-status-transitions';

import type { useProstheticRegister } from '@/lib/hooks/use-patient-registers';
import { tooltipProps } from '@/lib/ui/tooltip';

type Props = {
    register: ReturnType<typeof useProstheticRegister>;
    patientId: string;
    embedded?: boolean;
    before?: ReactNode;
    surfaceClassName?: string;
};

type FormState = {
    catalogSelection?: ProstheticsCatalogSelection;
    catalogLabel?: string;
    prescribedAt: string;
    status: ProstheticPrescriptionStatus;
    category: ProstheticPrescriptionCategory;
    isoCode: string;
    description: string;
    measures: string;
    clinicalReason: string;
    regionalPrescriptionId: string;
    supplier: string;
    collaudoAt: string;
    collaudoOutcome: string;
    source: 'manual' | 'document_review';
    documentRefs: string;
    notes: string;
};

const STATUS_OPTIONS: Array<{ value: ProstheticPrescriptionStatus; label: string }> = [
    { value: 'draft', label: 'Bozza' },
    { value: 'prescribed', label: 'Prescritta' },
    { value: 'submitted', label: 'Inviata' },
    { value: 'authorized', label: 'Autorizzata' },
    { value: 'delivered', label: 'Consegnata' },
    { value: 'tested', label: 'Collaudata' },
    { value: 'cancelled', label: 'Annullata' },
];

const CATEGORY_OPTIONS: Array<{ value: ProstheticPrescriptionCategory; label: string }> = [
    { value: 'standard', label: 'Ausilio standard' },
    { value: 'oxygen', label: 'Ossigenoterapia' },
    { value: 'repair', label: 'Riparazione' },
    { value: 'replacement', label: 'Sostituzione' },
    { value: 'trial', label: 'Prova/valutazione' },
    { value: 'other', label: 'Altro' },
];

function todayInputValue(): string {
    // the form asks for the operator's calendar day, not the UTC day.
    const today = new Date();
    return `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, '0')}-${String(today.getDate()).padStart(2, '0')}`;
}

function emptyForm(): FormState {
    return {
        prescribedAt: todayInputValue(),
        status: 'prescribed',
        category: 'standard',
        isoCode: '',
        description: '',
        measures: '',
        clinicalReason: '',
        regionalPrescriptionId: '',
        supplier: '',
        collaudoAt: '',
        collaudoOutcome: '',
        source: 'manual',
        documentRefs: '',
        notes: '',
    };
}

function optionalValue(value: string): string | undefined {
    const trimmed = value.trim();
    return trimmed.length > 0 ? trimmed : undefined;
}

function statusLabel(value: ProstheticPrescriptionStatus): string {
    return STATUS_OPTIONS.find((item) => item.value === value)?.label ?? value;
}

function categoryLabel(value: ProstheticPrescriptionCategory): string {
    return CATEGORY_OPTIONS.find((item) => item.value === value)?.label ?? value;
}

const SUCCESS_PROSTHETIC_STATUSES = new Set<ProstheticPrescriptionStatus>(['authorized', 'delivered', 'tested']);
function prostheticStatusSignal(value: ProstheticPrescriptionStatus): SemanticSignal {
    return SUCCESS_PROSTHETIC_STATUSES.has(value) ? 'success' : 'neutral';
}

function parseDocumentRefs(value: string | undefined): string[] {
    if (!value?.trim()) return [];
    try {
        const parsed = JSON.parse(value);
        return Array.isArray(parsed)
            ? parsed.filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
            : [value];
    } catch {
        return value
            .split(/\n|,/)
            .map((item) => item.trim())
            .filter(Boolean);
    }
}

export default function ProstheticPrescriptionManager({ patientId, register, before, embedded = false, surfaceClassName = 'patient-detail-section' }: Props) {
    const isPrivacyMode = usePrivacyOptional()?.isPrivacyMode;
    const confirm = useConfirm();
    const { showToast } = useToast();
    const showFailure = (fallback: string) => (failure: unknown) => showToast(writeFailureMessage(failure, fallback), 'error');
    const [isFormOpen, setIsFormOpen] = useState(false);
    const [isSaving, setIsSaving] = useState(false);
    const [error, setError] = useState<string | null>(null);
    const [form, setForm] = useState<FormState>(() => emptyForm());
    const formId = useId();
    const creationRef = useRef<HTMLButtonElement>(null);
    const formRef = useRef<HTMLFormElement>(null);
    const wasFormOpen = useRef(false);
    useEffect(() => {
        if (isFormOpen) formRef.current?.querySelector<HTMLInputElement>('input')?.focus();
        else if (wasFormOpen.current) creationRef.current?.focus();
        wasFormOpen.current = isFormOpen;
    }, [isFormOpen]);

    /* the conditional form's open state is the pending-form signal. */
    useRuntimeTwinPendingForm(isFormOpen);

    const { data, error: prescriptionsError, refresh: refreshPrescriptions } = register;
    const prescriptions = useMemo(() => data?.filter(item => item.patientId === patientId)
        .sort((left, right) => new Date(right.prescribedAt).getTime() - new Date(left.prescribedAt).getTime()), [data, patientId]);

    const testedCount = useMemo(
        () => prescriptions?.filter((item) => item.status === 'tested').length ?? 0,
        [prescriptions],
    );

    const updateForm = <K extends keyof FormState>(key: K, value: FormState[K]) => {
        setForm((current) => ({ ...current, [key]: value, ...(key === 'description' ? { catalogSelection: undefined, catalogLabel: undefined } : {}) }));
    };

    const handleSubmit = async (event: FormEvent<HTMLFormElement>) => {
        event.preventDefault();
        setError(null);

        if (!form.description.trim()) {
            setError('Descrizione ausilio obbligatoria.');
            return;
        }

        setIsSaving(true);
        try {
            await db.prostheticPrescriptions.add({
                id: crypto.randomUUID(),
                patientId,
                catalogSelection: form.catalogSelection,
                prescribedAt: new Date(form.prescribedAt),
                status: form.status,
                category: form.category,
                isoCode: optionalValue(form.isoCode),
                description: form.description.trim(),
                measures: optionalValue(form.measures),
                clinicalReason: optionalValue(form.clinicalReason),
                regionalPrescriptionId: optionalValue(form.regionalPrescriptionId),
                supplier: optionalValue(form.supplier),
                collaudoAt: form.collaudoAt ? new Date(form.collaudoAt) : undefined,
                collaudoOutcome: optionalValue(form.collaudoOutcome),
                source: form.source,
                documentRefs: optionalValue(form.documentRefs),
                notes: optionalValue(form.notes),
                version: 1,
                createdAt: new Date(),
                updatedAt: new Date(),
            });
            setForm(emptyForm());
            setIsFormOpen(false);
        } catch (submitError) {
            setError(writeFailureMessage(submitError, 'Prescrizione non salvata. Controlla i dati e riprova.'));
        } finally {
            setIsSaving(false);
        }
    };

    // WUL-800: il collaudo non inventa un esito; il server tiene la data già salvata.
    const markTested = async (item: ProstheticPrescription) => {
        await db.prostheticPrescriptions.update(item.id, {
            status: 'tested',
            collaudoAt: item.collaudoAt ?? new Date(),
            version: item.version,
            updatedAt: new Date(),
        }).catch(showFailure('Collaudo non registrato. Riprova.'));
    };

    const deleteItem = async (item: ProstheticPrescription) => {
        const { confirmed } = await confirm({
            title: <>Eliminare la voce protesica &quot;<PrivacyBlur>{item.description}</PrivacyBlur>&quot;?</>,
            message: 'La voce protesica verrà rimossa dalla cartella del paziente.',
            confirmLabel: 'Elimina',
            tone: 'danger'
        });
        if (!confirmed) return;
        await db.prostheticPrescriptions.delete(item.id, { version: item.version })
            .catch(showFailure('Voce protesica non eliminata. Riprova.'));
    };

    const count = prescriptions === undefined ? undefined : formatCountLabel(prescriptions.length, 'voce', 'voci');
    const newButton = <Button {...tooltipProps('Apre o chiude il modulo per un nuovo ausilio')} ref={creationRef} variant="text" aria-expanded={isFormOpen} aria-controls={formId}
        onClick={() => setIsFormOpen(value => !value)}>Nuova voce protesica</Button>;
    const content = (
        <section className={styles.register}>
            {before}
            {!embedded && <header className={styles.therapyHeading}><h2>Diario ausili e prescrizioni <span>{count}</span></h2>{newButton}</header>}
            {prescriptions && prescriptions.length > 0 ? <p className={styles.muted}>{formatCountLabel(testedCount, 'collaudo', 'collaudi')}</p> : null}

            {isFormOpen && (
                <Disclosure defaultOpen className="mb-4" title="Cerca un ausilio nel repertorio">
                    <div className="pb-4">
                        <ProstheticsCatalogLookup onSelect={(entry, revision) => setForm(current => ({ ...current, description: entry.description,
                            catalogSelection: { entryId: entry.id, revision }, catalogLabel: `${entry.source} · ${entry.version} · ${entry.codeSystem} ${entry.code}` }))} />
                        {form.catalogLabel && <p className="text-sm">Fonte scelta: {form.catalogLabel}</p>}
                    </div>
                </Disclosure>
            )}

            <div id={formId} hidden={!isFormOpen}>
            {isFormOpen && (
                <form ref={formRef} aria-label="Nuova voce protesica" onSubmit={handleSubmit} className={styles.form}>
                    <div className="grid gap-3 md:grid-cols-2">
                        <label className="block md:col-span-2">
                            <span className="mf-field-label">Descrizione ausilio <span aria-hidden className="text-[color:color-mix(in_srgb,var(--lume-signal-critical)_60%,var(--lume-ink))]">*</span></span>
                            <input className="mf-input" value={form.description} onChange={(event) => updateForm('description', event.target.value)} placeholder="Carrozzina ad autospinta..." aria-required="true" />
                        </label>
                        <label className="block">
                            <span className="mf-field-label">Codice ISO</span>
                            <input className="mf-input lume-registro" value={form.isoCode} onChange={(event) => updateForm('isoCode', event.target.value)} placeholder="es. 12.22.03.006" />
                        </label>
                        <label className="block">
                            <span className="mf-field-label">Categoria</span>
                            <select className="mf-input" value={form.category} onChange={(event) => updateForm('category', event.target.value as ProstheticPrescriptionCategory)}>
                                {CATEGORY_OPTIONS.map((item) => <option key={item.value} value={item.value}>{item.label}</option>)}
                            </select>
                        </label>
                        <label className="block">
                            <span className="mf-field-label">Data prescrizione</span>
                            <input className="mf-input lume-registro" type="date" value={form.prescribedAt} onChange={(event) => updateForm('prescribedAt', event.target.value)} />
                        </label>
                        <label className="block">
                            <span className="mf-field-label">Stato</span>
                            <select className="mf-input" value={form.status} onChange={(event) => updateForm('status', STATUS_OPTIONS.find(item => item.value === event.target.value)?.value ?? form.status)}>
                                {STATUS_OPTIONS.map((item) => <option key={item.value} value={item.value}>{item.label}</option>)}
                            </select>
                        </label>
                        <label className="block">
                            <span className="mf-field-label">Motivazione clinico-funzionale</span>
                            <textarea className="mf-textarea min-h-24" value={form.clinicalReason} onChange={(event) => updateForm('clinicalReason', event.target.value)} />
                        </label>
                    </div>
                    <Disclosure title="Misure, fornitore, collaudo e note" defaultOpen={form.status !== 'prescribed' && form.status !== 'draft'}>
                        <div className="grid gap-3 md:grid-cols-2">
                            <label className="block">
                                <span className="mf-field-label">Misure / configurazione</span>
                                <textarea className="mf-textarea min-h-24" value={form.measures} onChange={(event) => updateForm('measures', event.target.value)} />
                            </label>
                            <label className="block">
                                <span className="mf-field-label">Numero pratica / prescrizione</span>
                                <input className="mf-input lume-registro" value={form.regionalPrescriptionId} onChange={(event) => updateForm('regionalPrescriptionId', event.target.value)} />
                            </label>
                            <label className="block">
                                <span className="mf-field-label">Fornitore / struttura</span>
                                <input className="mf-input" value={form.supplier} onChange={(event) => updateForm('supplier', event.target.value)} />
                            </label>
                            <label className="block">
                                <span className="mf-field-label">Data collaudo</span>
                                <input className="mf-input lume-registro" type="date" value={form.collaudoAt} onChange={(event) => updateForm('collaudoAt', event.target.value)} />
                            </label>
                            <label className="block">
                                <span className="mf-field-label">Esito collaudo</span>
                                <input className="mf-input" value={form.collaudoOutcome} onChange={(event) => updateForm('collaudoOutcome', event.target.value)} />
                            </label>
                            <label className="block">
                                <span className="mf-field-label">Origine</span>
                                <select className="mf-input" value={form.source} onChange={(event) => updateForm('source', event.target.value === 'document_review' ? 'document_review' : 'manual')}>
                                    <option value="manual">Manuale</option>
                                    <option value="document_review">Da documento revisionato</option>
                                </select>
                            </label>
                            <label className="block">
                                <span className="mf-field-label">Allegati / riferimenti</span>
                                <input className="mf-input" value={form.documentRefs} onChange={(event) => updateForm('documentRefs', event.target.value)} placeholder="Nome del file, codice dell’allegato o riferimento della pratica" />
                            </label>
                            <label className="block md:col-span-2">
                                <span className="mf-field-label">Note operative</span>
                                <textarea className="mf-textarea min-h-20" value={form.notes} onChange={(event) => updateForm('notes', event.target.value)} />
                            </label>
                        </div>
                    </Disclosure>
                    {error && <p role="alert" className="mt-3 text-xs font-medium text-[color:color-mix(in_srgb,var(--lume-signal-critical)_60%,var(--lume-ink))]">{error}</p>}
                    <div className="mt-4 flex justify-end gap-3">
                        <button {...tooltipProps('Chiude il modulo senza registrare')} type="button" className="mf-button-secondary" onClick={() => setIsFormOpen(false)}>Annulla</button>
                        <button {...tooltipProps('Registra la voce protesica nella scheda')} type="submit" className="mf-button-primary" disabled={isSaving}>
                            {isSaving ? <LoaderCircle className="h-4 w-4 animate-spin" /> : <Plus className="h-4 w-4" />}
                            Salva voce
                        </button>
                    </div>
                </form>
            )}
            </div>

            {prescriptions !== undefined && prescriptionsError ? <ViewState state="error" title="Impossibile aggiornare le prescrizioni protesiche." action={{ label: 'Riprova', onClick: refreshPrescriptions }} /> : null}
            {!prescriptions ? (prescriptionsError
                ? <ViewState state="error" title="Impossibile leggere le prescrizioni protesiche." action={{ label: 'Riprova', onClick: refreshPrescriptions }} />
                : <ViewState state="loading" title="Caricamento prescrizioni…" />) : prescriptions.length === 0 ? (
                <ViewState state="empty" title="Nessuna prescrizione protesica registrata per questo paziente." />
            ) : (
                <div className="min-w-0">
                    <table className={`${styles.table} ${styles.therapyTable}`}><thead><tr><th>Ausilio</th><th className={styles.secondaryColumn}>Prescritta il</th><th>Stato</th><th>Azioni</th></tr></thead><tbody>
                    {prescriptions.map((item) => {
                        const refs = parseDocumentRefs(item.documentRefs);
                        const menuLabel = isPrivacyMode ? 'Azioni voce protesica' : `Azioni voce protesica ${item.description}`;
                         return <tr key={item.id}>
                            <td><strong><PrivacyBlur>{item.description}</PrivacyBlur></strong><small>{categoryLabel(item.category)}</small>
                                {item.catalogSnapshot && <div className="space-y-2 text-sm">
                                    <p><PrivacyBlur>{item.catalogSnapshot.codeSystem} · {item.catalogSnapshot.code}</PrivacyBlur></p>
                                    <p>Fonte: {item.catalogSnapshot.source.name} · {item.catalogSnapshot.source.version}</p>
                                    <Disclosure title="Provenienza registrata"><p className="break-all">SHA-256: {item.catalogSnapshot.source.sha256}</p><p><PrivacyBlur>{item.catalogSnapshot.description}</PrivacyBlur></p></Disclosure>
                                    <ProstheticsOriginalLinks documents={item.catalogSnapshot.documents} />
                                </div>}
                                {item.source === 'document_review' && <small>Da documento</small>}
                                {item.isoCode ? <small className="lume-code"><PrivacyBlur>ISO {item.isoCode}</PrivacyBlur></small> : null}
                                {item.regionalPrescriptionId || item.measures || item.clinicalReason || item.supplier || item.collaudoAt
                                    || item.collaudoOutcome || refs.length || item.notes
                                    ? <Disclosure className={styles.recordDetails} title="Misure, collaudo e documenti">
                                        <div className="mt-2 grid gap-2 text-sm text-[color:var(--lume-ink-muted)] md:grid-cols-2">
                                            {item.regionalPrescriptionId && <p><span className="font-semibold text-[color:var(--lume-ink)]">Pratica:</span> <span className="lume-code"><PrivacyBlur>{item.regionalPrescriptionId}</PrivacyBlur></span></p>}
                                            {item.measures && <p><span className="font-semibold text-[color:var(--lume-ink)]">Misure:</span> <PrivacyBlur>{item.measures}</PrivacyBlur></p>}
                                            {item.clinicalReason && <p><span className="font-semibold text-[color:var(--lume-ink)]">Motivo:</span> <PrivacyBlur>{item.clinicalReason}</PrivacyBlur></p>}
                                            {item.supplier && <p><span className="font-semibold text-[color:var(--lume-ink)]">Fornitore:</span> <PrivacyBlur>{item.supplier}</PrivacyBlur></p>}
                                            {item.collaudoAt && <p><span className="font-semibold text-[color:var(--lume-ink)]">Collaudo:</span> <span className="lume-registro">{new Date(item.collaudoAt).toLocaleDateString('it-IT')}</span></p>}
                                        </div>
                                        {item.collaudoOutcome && <p className="mt-2 text-sm text-[color:var(--lume-ink-muted)]"><PrivacyBlur>{item.collaudoOutcome}</PrivacyBlur></p>}
                                        <DocumentReferenceChip references={refs} />
                                        {item.notes && <p className="mt-3 text-sm leading-6 text-[color:var(--lume-ink-muted)]"><PrivacyBlur>{item.notes}</PrivacyBlur></p>}

                                </Disclosure> : null}
                            </td>
                            <td className={`${styles.secondaryColumn} lume-registro`}><span className={styles.prescriptionDateLabel}>Prescritta il </span>{new Date(item.prescribedAt).toLocaleDateString('it-IT')}</td>
                            <td><Badge tone={prostheticStatusSignal(item.status)} size="xs" className={styles.status}>{statusLabel(item.status)}</Badge></td>
                            <td>
                                <div className={styles.therapyActions}>
                                    {isProstheticTransitionAllowed(item.status, 'tested') && item.status !== 'tested' ? <Button {...tooltipProps('Registra il collaudo dell’ausilio')} variant="text" onClick={() => void markTested(item)}>Collaudo</Button> : null}
                                    <PatientSheetMenu label={menuLabel}
                                        trigger={props => <Button {...tooltipProps('Altre azioni sulla voce protesica')} {...props} variant="icon" aria-label={menuLabel}><MoreHorizontal size={16} aria-hidden /></Button>}>
                                        <button {...tooltipProps('Sposta nel cestino la voce protesica')} type="button" role="menuitem" onClick={() => void deleteItem(item)}>Elimina voce protesica</button>
                                    </PatientSheetMenu>
                                </div>

                            </td>
                        </tr>;                    })}
                    </tbody></table>
                </div>
            )}
        </section>
    );
    return embedded ? <CollapsibleSection id="protesica" title="Diario ausili e prescrizioni" count={count}
        defaultOpen={isFormOpen} headerAction={newButton} surfaceClassName={surfaceClassName} keepMounted>
        {content}
    </CollapsibleSection> : content;
}
