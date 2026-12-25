'use client';

import { therapyLabel } from '@/lib/clinical-attestation';
import { reportLabels } from '@/lib/therapy-report-labels';
import { clinicalDayInRome } from '@/lib/clinical-date';
import { patientDisplayName } from '@/lib/patient-identity';
import { Button } from '@/components/ui/button';
import { PatientSheetMenu } from '@/components/patient-sheet-menu';
import surface from '@/components/record-surface.module.css';
import { CollapsibleSection } from '@/components/kree8/collapsible-section';
import { ViewState } from '@/components/ui/view-state';
import { formatCountLabel } from '@/lib/format-count';
import styles from './clinical-register.module.css';
import { clientArchiveGeneration } from '@/lib/security/client-auth-api';
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import { createTherapyDeleteRecovery, type DeleteRecovery } from '@/lib/therapy-delete-recovery';
import type { useTherapyRegister } from '@/lib/hooks/use-patient-registers';
import { ApiConflictError, db, Therapy } from '@/lib/db';
import { notifyDbChange } from '@/lib/live-query';
import { useForm, useWatch } from 'react-hook-form';
import { zodResolver } from '@hookform/resolvers/zod';
import * as z from 'zod';
import { v4 as uuidv4 } from 'uuid';
import { Pill, X, Shield, Ban, Database, Beaker } from 'lucide-react';
import { ageInYears, formatCalendarDate } from '@/lib/calendar-format';
import { InkState } from './ui/ink-state';
import { createTherapyStatusWriteJournal } from '@/lib/therapy-status-confirmation';
import { createDurableTherapyStatusConfirmation, createTherapyCommandJournal, type DurableStatusState } from '@/lib/therapy-status-command-confirmation';
import { requestTherapyStatusCommand } from '@/lib/therapy-status-command-client';
import { AifaDrug, type Patient } from '@/lib/db';
import { readEncryptedList } from '@/lib/encrypted-list';
import { ProtectedValue } from '@/components/protected-value';
import PrivacyBlur from '@/components/privacy-blur';
import { usePrivacyOptional } from '@/components/privacy-provider';

import { useToast } from '@/components/ui/toast-provider';
import { useConfirm } from '@/components/ui/confirm-dialog';
import { useRuntimeTwinPendingForm } from '@/components/runtime-twin-design';
import dynamic from 'next/dynamic';
import { tooltipProps } from '@/lib/ui/tooltip';

type PatientDiagnosis = NonNullable<Patient['diagnoses']>[number];

const ICDAutocomplete = dynamic(() => import('./icd-autocomplete'), { loading: () => null });
const DrugAutocomplete = dynamic(() => import('./drug-autocomplete'), { loading: () => null });

const statusLabels = { active: 'Attiva', unverified: 'Da verificare', suspended: 'Sospesa', completed: 'Conclusa' };
const stageLabels = {
    registered: 'Registrata', writing: 'Registrazione in corso', reading: 'Rilettura in corso',
    conflict: 'Conflitto', rejected: 'Modifica non registrata', reviewed: 'Terapia riletta',
};
const therapySchema = z.object({
    drugName: z.string().min(2, "Il nome del farmaco è richiesto"),

    aic: z.string().optional(),

    atc: z.string().optional(),
    activePrinciple: z.string().optional(),
    dosage: z.string().min(1, "La posologia è richiesta"),
    motivation: z.string().optional(),
    started: z.string().optional(),
    reportedOn: z.string().optional(),
    reportSource: z.string().optional(),
    status: z.enum(['active', 'unverified']).default('active'),
});

type TherapyFormValues = z.infer<typeof therapySchema>;
type TherapyDraft = { patientId: string; id: string; version?: number; editing: boolean; hasStart?: boolean };
type TherapyRecovery = {
    title: string;
    message: string;
    current?: Therapy | null;
    readComplete?: boolean;
};

const fieldLabelClassName = 'mf-field-label';
const quietButtonClassName = 'mf-button-secondary';
const recoveryButtonClassName = `${quietButtonClassName} whitespace-normal text-left`;
const chipClassName = 'mf-button-secondary';

export default function TherapyManager({ prefill, patientId, patient, register: therapyRegister, embedded = false, before, surfaceClassName = '' }: { prefill?: { label: string; dosage: string; close: () => void }; patient: Patient | undefined; register: ReturnType<typeof useTherapyRegister>; patientId: string; embedded?: boolean; before?: ReactNode; surfaceClassName?: string }) {
    const [isAdding, setIsAdding] = useState(!!prefill);
    const formRef = useRef<HTMLFormElement>(null);
    const [editingId, setEditingId] = useState<string | null>(null);
    const [isGalenic, setIsGalenic] = useState(false); // Toggle for Free Text vs AIFA
    const [selectedDiagnosis, setSelectedDiagnosis] = useState<{ code: string; title: string } | null>(null);
    const [diagnosisUpdate, setDiagnosisUpdate] = useState<Pick<Therapy, 'diagnosisCode' | 'diagnosisName'>>({});
    const [diagnosisInputKey, setDiagnosisInputKey] = useState(0);
    const chooseDiagnosis = (value: { code: string; title: string } | null, resetSearch: boolean) => {
        setSelectedDiagnosis(value);
        setDiagnosisUpdate({ diagnosisCode: value?.code ?? null, diagnosisName: value?.title ?? null });
        setDiagnosisInputKey(key => key + Number(resetSearch));
    };
    /* WUL-UIUX: protezione doppio submit e nome farmaco corrente in edit. */
    const [isSaving, setIsSaving] = useState(false);
    const saving = useRef(false);
    const [editingDrugName, setEditingDrugName] = useState(prefill?.label ?? '');
    const [draft, setDraft] = useState<TherapyDraft | null>(() => prefill ? { patientId, id: uuidv4(), editing: false } : null);
    const activeDraft = useRef<TherapyDraft | null>(draft);
    const currentPatientId = useRef(patientId);
    const [recovery, setRecovery] = useState<TherapyRecovery | null>(null);
    const [isReading, setIsReading] = useState(false);
    const recoveryRef = useRef<HTMLDivElement>(null);
    useEffect(() => () => { activeDraft.current = null; }, []);
    useEffect(() => { if (recovery) recoveryRef.current?.focus(); }, [recovery]);
    const { showToast } = useToast();
    const isPrivacyMode = usePrivacyOptional()?.isPrivacyMode;
    const confirm = useConfirm();
    const [deleteState, setDeleteState] = useState<{
        owner: ReturnType<typeof createTherapyDeleteRecovery<Therapy>>;
        value: DeleteRecovery<Therapy> | null;
    } | null>(null);
    const deleteRef = useRef<HTMLDivElement>(null);
    const [statusState, setStatusState] = useState<{
        owner: ReturnType<typeof createDurableTherapyStatusConfirmation<Therapy>>;
        value: DurableStatusState<Therapy> | null;
    } | null>(null);
    const statusRef = useRef<HTMLDivElement>(null);
    const statusChange = useMemo(() => {
        const environment = { storage: () => window.localStorage, archive: clientArchiveGeneration, locks: () => navigator.locks };
        const legacy = createTherapyStatusWriteJournal(environment);
        const controller = createDurableTherapyStatusConfirmation<Therapy>({
            patientId,
            archive: clientArchiveGeneration, legacy, journal: createTherapyCommandJournal(environment, legacy),
            request: requestTherapyStatusCommand,
            isCurrent: () => currentPatientId.current === patientId,
            signal: () => db.getSessionReadSignal(),
            read: async (signal) => {
                const [items, parent] = await Promise.all([
                    db.therapies.query({ patientId }).toArray({ signal, rejectAuthUnavailable: true }),
                    db.patients.get(patientId, { signal }),
                ]);
                if (!parent || parent.id !== patientId) throw new Error('Patient unavailable');
                return items;
            },
            changed: (value) => setStatusState({ owner: controller, value }),
            refreshed: () => notifyDbChange('therapies'),
        });
        return controller;
    }, [patientId]);
    useLayoutEffect(() => {
        currentPatientId.current = patientId;
        statusChange.activate();
        return () => statusChange.dispose();
    }, [statusChange, patientId]);
    const statusConfirmation = statusState?.owner === statusChange ? statusState.value : null;
    useEffect(() => {
        statusRef.current?.focus();
        statusRef.current?.scrollIntoView({ block: 'nearest' });
    }, [statusConfirmation]);
    const deletion = useMemo(() => {
        const controller = createTherapyDeleteRecovery<Therapy>({
            patientId,
            isCurrent: () => currentPatientId.current === patientId,
            signal: () => db.getSessionReadSignal(),
            readParent: (id, signal) => db.patients.get(id, { signal }),
            readTherapies: (id, signal) => db.therapies.query({ patientId: id }).toArray({ signal, rejectAuthUnavailable: true }),
            remove: (id, options) => db.therapies.delete(id, { ...options, suppressNotify: true }),
            isConflict: (error) => error instanceof ApiConflictError,
            changed: (value) => setDeleteState({ owner: controller, value }),
            succeeded: () => notifyDbChange('therapies'),
        });
        return controller;
    }, [patientId]);
    useLayoutEffect(() => {
        currentPatientId.current = patientId;
        deletion.activate();
        return () => deletion.dispose();
    }, [deletion, patientId]);
    const deleteRecovery = deleteState?.owner === deletion ? deleteState.value : null;
    const deleteBusy = !!deleteRecovery && ['prompt', 'writing', 'reading', 'confirming'].includes(deleteRecovery.phase);
    useRuntimeTwinPendingForm(isAdding || !!deleteRecovery || !!statusConfirmation);
    useEffect(() => { if (deleteRecovery && !deleteBusy) deleteRef.current?.focus(); }, [deleteRecovery, deleteBusy]);

    const { data, error: therapiesError, refresh: refreshTherapies } = therapyRegister;
    const therapies = useMemo(() => data?.records.slice()
        .sort((left, right) => new Date(right.createdAt).getTime() - new Date(left.createdAt).getTime()), [data]);

    const visibleTherapies = therapies || [];
    useEffect(() => {
        if (!therapies || !patient || patient.id !== patientId) return;
        const age = patient.birthDate ? ageInYears(new Date(), new Date(patient.birthDate)) : NaN;
        void statusChange.recover(therapies, `${patientDisplayName(patient)}, ${Number.isFinite(age) ? formatCountLabel(age, 'anno', 'anni') : 'età non disponibile'}`);
    }, [therapies, patient, patientId, statusChange]);

    useEffect(() => {
        const refresh = (event: StorageEvent) => {
            if (event.key === null || /^mediflow:therapy-status-(write|command):v1:/.test(event.key)) notifyDbChange('therapies');
        };
        window.addEventListener('storage', refresh);
        return () => window.removeEventListener('storage', refresh);
    }, []);

    const activeTherapies = visibleTherapies.filter(t => t.status === 'active');
    const unverified = visibleTherapies.filter(t => t.status === 'unverified');
    const suspendedTherapies = visibleTherapies.filter(t => t.status === 'suspended');
    const endedTherapies = visibleTherapies.filter(t => t.status === 'completed');

    const { register, control, handleSubmit, reset, setValue, formState: { errors } } = useForm<TherapyFormValues>({
        ...(prefill && { defaultValues: { dosage: prefill.dosage, status: 'unverified' } }),
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        resolver: zodResolver(therapySchema) as any,
    });

    const invalidateDrugSelection = () => {
        setValue('drugName', '');
        setValue('aic', '');
        setValue('atc', '');
        setValue('activePrinciple', '');
    };

    const focusFirstInvalidField = (fieldErrors: Partial<Record<keyof TherapyFormValues, unknown>>) => {
        if (fieldErrors.drugName) document.getElementById(`therapy-drug-${patientId}`)?.focus();
    };

    const submitWithKeyboard = (event: KeyboardEvent<HTMLFormElement>) => {
        if (event.key !== 'Enter' || !(event.metaKey || event.ctrlKey)) return;
        if (event.defaultPrevented || event.nativeEvent.isComposing || event.repeat || isSaving) return;
        event.preventDefault();
        event.currentTarget.requestSubmit();
    };

    useLayoutEffect(() => {
        if (prefill) activeDraft.current = draft;
        if (isAdding) formRef.current?.querySelector<HTMLInputElement>('input:not([type="hidden"]):not([type="checkbox"]):not([readonly]):not(:disabled)')?.focus();
    }, [isAdding, editingId, prefill, draft]);

    const awaitingReview = useWatch({ control, name: 'status' }) === 'unverified';
    const primaryAction = isAdding ? 'mf-button-secondary' : 'mf-button-primary';
    const cannotReread = isReading || draft?.patientId !== patientId;
    const actionsDisabled = !!deleteRecovery || statusChange.blocked;
    const busy = () => deletion.blocked || statusChange.blocked || saving.current || isReading;
    const startEditing = (therapy: Therapy) => {
        if (busy() || isSaving || therapy.patientId !== patientId) return;
        statusChange.cancel();
        const context = { patientId, id: therapy.id, version: therapy.version, editing: true, hasStart: !!therapy.startDate };
        activeDraft.current = context;
        setDraft(context);
        setRecovery(null);
        setEditingId(therapy.id);
        setIsAdding(true);
        setEditingDrugName(therapy.drugName);
        setValue('started', '');
        setValue('drugName', therapy.drugName);

        setValue('aic', therapy.aic || '');

        setValue('atc', therapy.atc || '');
        setValue('activePrinciple', therapy.activePrinciple || '');
        setValue('dosage', therapy.dosage);
        setValue('motivation', therapy.motivation || '');
        setSelectedDiagnosis(therapy.diagnosisCode || therapy.diagnosisName ? { code: therapy.diagnosisCode || '', title: therapy.diagnosisName || '' } : null);
        setDiagnosisUpdate({});
        setIsGalenic(!therapy.activePrinciple);
    };

    const cancelEditing = () => {
        prefill?.close();
        activeDraft.current = null;
        setDraft(null);
        setRecovery(null);
        setIsAdding(false);
        setEditingId(null);
        setEditingDrugName('');
        reset();
        setSelectedDiagnosis(null);
        setDiagnosisUpdate({});
        setIsGalenic(false);
    };

    const startAdding = () => {
        if (busy()) return;
        statusChange.cancel();
        cancelEditing();
        const context = { patientId, id: uuidv4(), editing: false };
        activeDraft.current = context;
        setDraft(context);
        setValue('status', 'active');
        setValue('reportedOn', clinicalDayInRome());
        setValue('reportSource', 'clinician');
        setIsAdding(true);
    };

    const isCurrentDraft = (context: TherapyDraft) => activeDraft.current === context
        && currentPatientId.current === context.patientId;

    const rereadTherapy = async () => {
        const context = activeDraft.current;
        if (!context || context.patientId !== patientId || isSaving || isReading) return;
        setIsReading(true);
        try {
            // The facade returns [] on expired auth. Require an authenticated
            // parent and keep both completions inside the same live session.
            const signal = db.getSessionReadSignal();
            signal.throwIfAborted();
            const [items, parent] = await Promise.all([
                db.therapies.query({ patientId: context.patientId }).toArray(),
                db.patients.get(context.patientId, { signal }),
            ]);
            signal.throwIfAborted();
            if (!isCurrentDraft(context)) return;
            const current = items.find(item => item.id === context.id) ?? null;
            if (!parent || parent.id !== context.patientId
                || (current && (current.patientId !== context.patientId || !Number.isSafeInteger(current.version) || (current.version ?? 0) < 1))) {
                throw new Error('Therapy read unavailable');
            }
            setRecovery({
                title: 'Dati riletti dalla cartella',
                message: current
                    ? context.editing
                        ? 'Confronta questi dati con la bozza conservata prima di salvare di nuovo.'
                        : 'La terapia risulta già registrata. Controlla i dati e chiudi la bozza; non verrà inserita di nuovo. Se avevi collegato una diagnosi, controllala nella scheda del paziente.'
                    : context.editing
                        ? 'La terapia non è disponibile nella cartella. La bozza è conservata; verifica il paziente e la terapia prima di continuare.'
                        : 'La terapia non compare nella cartella. La bozza è conservata: puoi autorizzare un nuovo tentativo dopo questa verifica.',
                current, readComplete: true,
            });
            notifyDbChange('therapies');
        } catch {
            if (isCurrentDraft(context)) setRecovery({
                title: 'Rilettura non riuscita',
                message: 'La bozza è conservata. Il salvataggio resta bloccato: riprova a rileggere la cartella prima di continuare.',
            });
        } finally {
            if (isCurrentDraft(context)) setIsReading(false);
        }
    };

    const keepReviewedDraft = () => {
        if (!draft || draft.patientId !== patientId || isReading || !recovery?.readComplete) return;
        if (draft.editing !== !!recovery.current) return;
        const context = { ...draft, version: recovery.current?.version };
        activeDraft.current = context;
        setDraft(context);
        setRecovery(null);
        document.getElementById(`therapy-dosage-${patientId}`)?.focus();
    };

    const onSubmit = async ({ started, reportedOn, reportSource, ...data }: TherapyFormValues) => {
        const context = activeDraft.current;
        if (busy() || recovery || !context || context.patientId !== patientId) return;
        statusChange.cancel();
        saving.current = true;
        setIsSaving(true);
        let therapyCreated = false;
        try {
            if (context.editing) {
                if (typeof context.version !== 'number') {
                    setRecovery({ title: 'Versione terapia non disponibile', message: 'La bozza è conservata. Rileggi la terapia e confronta i dati prima di salvare.' });
                    return;
                }
                // UPDATE EXISTING
                await db.therapies.update(context.id, {
                    ...data,
                    ...(!context.hasStart && started ? { startDate: new Date(started) } : {}),
                    // Status is edited by the separate explicit row actions.
                    // The form must not restore its implicit 'active' default.
                    status: undefined,
                    ...diagnosisUpdate,
                    updatedAt: new Date(),
                    version: context.version,
                });
            } else {
                // CREATE NEW
                await db.therapies.add({
                    id: context.id,
                    patientId: context.patientId,
                    ...data,
                    ...diagnosisUpdate,
                    startDate: started ? new Date(started) : null,
                    ...(data.status === 'active' ? { reportedOn, reportSource } : {}),
                    createdAt: new Date(),
                    updatedAt: new Date(),
                });
                therapyCreated = true;
                if (!isCurrentDraft(context)) return;

                const currentDiagnoses = readEncryptedList<PatientDiagnosis>(patient?.diagnoses);
                if (selectedDiagnosis?.code && selectedDiagnosis.code !== 'PREV' && selectedDiagnosis.code !== 'NONE'
                    && patient && patient.id === context.patientId && currentDiagnoses
                    && !currentDiagnoses.some(diagnosis => diagnosis.code === selectedDiagnosis.code)) {
                    await db.patients.update(context.patientId, {
                        diagnoses: [...currentDiagnoses, { id: crypto.randomUUID(), attestation: { status: 'reported', by: 'clinician' }, code: selectedDiagnosis.code, description: selectedDiagnosis.title, system: 'ICD-11', date: new Date() }],
                        version: patient.version,
                    });
                }
            }

            if (isCurrentDraft(context)) cancelEditing();
        } catch (error) {
            if (!isCurrentDraft(context)) return;
            setRecovery(therapyCreated ? {
                title: 'Terapia registrata; diagnosi non confermata',
                message: 'La terapia è stata salvata, ma il collegamento della diagnosi nella scheda del paziente non è confermato. La bozza è conservata: rileggi la terapia e controlla la diagnosi nella scheda prima di chiudere.',
            } : error instanceof ApiConflictError ? {
                title: 'Terapia aggiornata altrove',
                message: 'Queste modifiche non sono state salvate. La bozza è conservata: rileggi la terapia e confronta i dati prima di un nuovo salvataggio.',
            } : {
                title: 'Esito del salvataggio non confermato',
                message: 'La richiesta potrebbe essere stata registrata. La bozza è conservata: rileggi la terapia prima di decidere come continuare.',
            });
        } finally {
            saving.current = false;
            setIsSaving(false);
        }
    };

    const updateStatus = (id: string, status: Exclude<Therapy['status'], 'unverified'>) => {
        if (busy()) return;
        const therapy = visibleTherapies.find((item) => item.id === id);
        if (!therapy || !patient || patient.id !== patientId) return;
        const age = patient.birthDate ? ageInYears(new Date(), new Date(patient.birthDate)) : NaN;
        const patientLabel = `${patientDisplayName(patient)}, ${Number.isFinite(age) ? formatCountLabel(age, 'anno', 'anni') : 'età non disponibile'}`;
        statusChange.begin(therapy, status, patientLabel);
    };

    const handleSoftDelete = async (id: string) => {
        if (busy() || isAdding) return;
        const therapy = visibleTherapies.find((item) => item.id === id);
        if (!therapy || therapy.patientId !== patientId || !Number.isSafeInteger(therapy.version) || (therapy.version ?? 0) < 1) {
            showToast({ tone: 'error', title: 'Versione terapia non disponibile', description: 'Ricarica la pagina e riprova.' });
            return;
        }
        statusChange.cancel();
        await deletion.begin(therapy, () => confirm({
            title: `Eliminare la terapia «${therapy.drugName}»?`,
            message: 'La terapia verrà spostata nel cestino. Usa Elimina solo per errori di inserimento; per una terapia interrotta scegli Sospendi o Concludi.',
            confirmLabel: 'Elimina',
            tone: 'danger',
            requireReason: true,
            reasonLabel: "Motivazione dell'eliminazione",
            reasonPlaceholder: 'Es. inserimento duplicato',
        }));
    };

    const count = therapies === undefined ? undefined : [
        formatCountLabel(activeTherapies.length, 'attiva', 'attive'),
        ...(unverified.length ? [unverified.length + ' da verificare'] : []),
        ...(suspendedTherapies.length ? [formatCountLabel(suspendedTherapies.length, 'sospesa', 'sospese')] : []),
        ...(endedTherapies.length ? [formatCountLabel(endedTherapies.length, 'conclusa', 'concluse')] : []),
    ].join(' · ');
    const newButton = <Button variant="text" onClick={startAdding} id="nuova-terapia" data-therapy-new="true"
        data-tooltip="Aggiungi una nuova terapia farmacologica" data-tooltip-shortcut="T"
        disabled={isAdding || actionsDisabled}>Nuova terapia</Button>;

    const form = isAdding && (
                <div className={styles.form}>
                    <div className="mb-5 flex items-start justify-between gap-3 border-b border-[color:var(--lume-rule)] pb-4">
                        <h3 className="type-section-heading">
                            {editingId ? 'Modifica terapia' : 'Nuova terapia'}
                        </h3>
                        <button
                            type="button"
                            onClick={cancelEditing}
                            disabled={isSaving || isReading}
                            aria-label="Chiudi scheda terapia"
                            data-tooltip="Chiudi il modulo terapia"
                            className="mf-button-icon"
                        >
                            <X className="w-4 h-4" />
                        </button>
                    </div>

                    <form ref={formRef} onSubmit={handleSubmit(onSubmit, focusFirstInvalidField)} onKeyDown={submitWithKeyboard} className="space-y-4">
                        {draft?.patientId !== patientId && (
                            <p role="alert">Questa bozza appartiene a un altro paziente. Torna alla sua cartella prima di continuare.</p>
                        )}
                        <fieldset disabled={isSaving} className="grid grid-cols-1 md:grid-cols-2 gap-4">
                            <div className="space-y-1">
                                <label className={fieldLabelClassName} htmlFor={`therapy-drug-${patientId}`}>
                                    <span>Farmaco</span>
                                    {!isGalenic && <span className="ml-2 inline-flex items-center gap-1 font-normal"><Database className="w-3 h-3" /> Banca dati AIFA</span>}
                                </label>

                                {isGalenic ? (
                                    <input id={`therapy-drug-${patientId}`} {...register('drugName')} className="mf-input" placeholder="Es. preparazione magistrale..."
                                        aria-invalid={errors.drugName ? true : undefined} aria-describedby={errors.drugName ? `therapy-drug-error-${patientId}` : undefined} />
                                ) : (
                                    <div className="relative">
                                        <DrugAutocomplete
                                            id={`therapy-drug-${patientId}`}
                                            /* WUL-UIUX: key legata alla riga in modifica: passando da
                                               una terapia all'altra con form aperto, React rimonta il combobox
                                               e rilegge defaultValue (query e useState(defaultValue), letto solo
                                               al mount) evitando di mostrare il farmaco della terapia precedente. */
                                            key={editingId ?? 'new'}
                                            onSelect={(drug: AifaDrug) => {
                                                setValue('drugName', drug.name, { shouldValidate: !!errors.drugName });

                                                setValue('aic', drug.aic);

                                                setValue('atc', drug.atc || '');
                                                setValue('activePrinciple', drug.activePrinciple);
                                                if (!editingId) requestAnimationFrame(() => document.getElementById(`therapy-dosage-${patientId}`)?.focus());
                                            }}
                                            onInvalidate={invalidateDrugSelection}
                                            invalid={!!errors.drugName}
                                            describedBy={errors.drugName ? `therapy-drug-error-${patientId}` : undefined}
                                            placeholder="Cerca per nome o principio attivo..."
                                            autoFocus
                                            defaultValue={editingDrugName || undefined}
                                        />
                                        {/* Hidden input to bind react-hook-form validation */}
                                        <input type="hidden" {...register('drugName')} />
                                    </div>
                                )}

                                {errors.drugName && <p id={`therapy-drug-error-${patientId}`} className="text-xs text-[color:color-mix(in_srgb,var(--lume-signal-critical)_60%,var(--lume-ink))]">{isGalenic ? errors.drugName.message : 'Scegli un farmaco dall’elenco oppure attiva Farmaco manuale o galenico.'}</p>}
                                <div className="pt-1">
                                    <label className="mf-choice-target cursor-pointer items-center gap-2 text-sm text-[color:var(--lume-ink)]">
                                        <input
                                            type="checkbox"
                                            disabled={isSaving}
                                            checked={isGalenic}
                                            onChange={(e) => {
                                                const next = e.target.checked;
                                                setIsGalenic(next);
                                                if (next) {
                                                    setValue('aic', '');
                                                    setValue('atc', '');
                                                } else {
                                                    invalidateDrugSelection();
                                                    setEditingDrugName('');
                                                }
                                            }}
                                            className="h-4 w-4 rounded border-[color:color-mix(in_srgb,var(--lume-ink)_22%,transparent)] text-[color:var(--lume-ink)] focus:ring-[color:color-mix(in_srgb,var(--lume-ink)_16%,transparent)]"
                                        />
                                        <Beaker className="w-4 h-4" />
                                        Farmaco manuale o galenico
                                    </label>
                                </div>
                            </div>
                            <div className="space-y-1">
                                <label htmlFor={`therapy-principle-${patientId}`} className={fieldLabelClassName}>Principio attivo</label>
                                <input id={`therapy-principle-${patientId}`} {...register('activePrinciple')} className="mf-input read-only:bg-[color:var(--lume-surface-focal)]" placeholder="Es. Furosemide" readOnly={!isGalenic} tabIndex={isGalenic ? 0 : -1} />
                            </div>
                            <div className="col-span-full space-y-1">
                                <label htmlFor={`therapy-dosage-${patientId}`} className={fieldLabelClassName}>Posologia</label>
                                <input id={`therapy-dosage-${patientId}`} {...register('dosage')} className="mf-input" placeholder="Es. 1 cp ore 8:00, 1/2 cp ore 20:00"
                                    aria-invalid={errors.dosage ? true : undefined} aria-describedby={errors.dosage ? `therapy-dosage-error-${patientId}` : undefined} />
                                {errors.dosage && <p id={`therapy-dosage-error-${patientId}`} className="text-xs text-[color:color-mix(in_srgb,var(--lume-signal-critical)_60%,var(--lume-ink))]">{errors.dosage.message}</p>}
                            </div>
                            {!editingId && <label className={fieldLabelClassName}>Assunzione
                                <select className="mf-input" {...register('status')}>
                                    <option value="active">Confermata</option>
                                    <option value="unverified">Da verificare</option>
                                </select>
                            </label>}
                            {!draft?.hasStart && <label className={fieldLabelClassName}>Inizio, se noto
                                <input type="date" className="mf-input" {...register('started')} />
                            </label>}
                            {!editingId && !awaitingReview && <>
                                <label className={fieldLabelClassName}>Data del riscontro
                                    <input type="date" required className="mf-input" {...register('reportedOn')} />
                                </label>
                                <label className={fieldLabelClassName}>Fonte
                                    <select className="mf-input" required {...register('reportSource')}>
                                        {Object.entries(reportLabels).map(([key, label]) => <option key={key} value={key}>{label}</option>)}
                                    </select>
                                </label>
                            </>}
                            <div className="col-span-full space-y-1">
                                <label htmlFor={`therapy-motivation-${patientId}`} className={fieldLabelClassName}>Indicazione o nota clinica</label>
                                <textarea id={`therapy-motivation-${patientId}`} {...register('motivation')} className="mf-textarea" placeholder="Es. scompenso cardiaco, dolore cronico, prevenzione..." />
                            </div>

                            <div className="col-span-full space-y-1">
                                <label id={`therapy-diagnosis-label-${patientId}`} htmlFor={`therapy-diagnosis-${patientId}`} className={fieldLabelClassName}>Collegamento clinico</label>

                                {/* Quick Suggestions */}
                                {patient && (
                                    <div role="group" aria-labelledby={`therapy-diagnosis-label-${patientId}`} className="flex flex-wrap gap-3 mb-2">
                                        {readEncryptedList<PatientDiagnosis>(patient.diagnoses)?.map((d, index) => (
                                            <button {...tooltipProps('Collega la terapia a questa diagnosi')}
                                                key={index}
                                                type="button"
                                                onClick={() => chooseDiagnosis({ code: d.code, title: d.description }, true)}
                                                aria-pressed={selectedDiagnosis?.code === d.code}
                                                className={chipClassName}
                                            >
                                                {d.description}
                                            </button>
                                        ))}
                                        {readEncryptedList(patient.diagnoses) ? null : <ProtectedValue />}
                                        <button {...tooltipProps('Registra la terapia come preventiva')}
                                            type="button"
                                            onClick={() => chooseDiagnosis({ code: 'PREV', title: 'Prevenzione' }, true)}
                                            aria-pressed={selectedDiagnosis?.code === 'PREV'}
                                            className={chipClassName}
                                        >
                                            <Shield className="w-3 h-3" /> Prevenzione
                                        </button>
                                        <button {...tooltipProps('Registra la terapia senza indicazione')}
                                            type="button"
                                            onClick={() => chooseDiagnosis(null, true)}
                                            aria-pressed={!selectedDiagnosis}
                                            className={chipClassName}
                                        >
                                            <Ban className="w-3 h-3" /> Nessuna
                                        </button>
                                    </div>
                                )}

                                <ICDAutocomplete
                                    key={diagnosisInputKey}
                                    inputId={`therapy-diagnosis-${patientId}`}
                                    onSelect={(code, title) => chooseDiagnosis({ code, title }, false)}
                                    initialValue={selectedDiagnosis}
                                />
                                <p data-therapy-diagnosis-choice aria-live="polite" className="text-sm">Collegamento attuale: {selectedDiagnosis ? [selectedDiagnosis.code, selectedDiagnosis.title].filter(Boolean).join(' · ') : 'Nessuna'}</p>
                            </div>
                        </fieldset>

                        <input type="hidden" {...register('aic')} />

                        <input type="hidden" {...register('atc')} />
                        {recovery && (
                            <div ref={recoveryRef} role="alert" aria-atomic="true" tabIndex={-1} className="mf-alert mf-alert-critical focus-visible:shadow-[var(--lume-focus-ring)]">
                                <p className="font-semibold">{recovery.title}</p>
                                <p>{recovery.message}</p>
                                {recovery.current && (
                                    <div className="my-3 space-y-1 break-words" aria-label="Terapia attualmente registrata">
                                        <p><strong>Farmaco:</strong> {recovery.current.drugName}</p>
                                        <p><strong>Principio attivo:</strong> {recovery.current.activePrinciple || 'Non indicato'}</p>
                                        {recovery.current.aic && <p><strong>Codice AIC:</strong> {recovery.current.aic}</p>}
                                        <p><strong>Posologia:</strong> {recovery.current.dosage}</p>
                                        <p><strong>Stato:</strong> {statusLabels[recovery.current.status]}</p>
                                        <p><strong>Indicazione o nota:</strong> {recovery.current.motivation || 'Non indicata'}</p>
                                        <p><strong>Diagnosi:</strong> {recovery.current.diagnosisName || 'Non collegata'}</p>
                                    </div>
                                )}
                                <div className="mt-3 flex flex-wrap gap-2">
                                    <button {...tooltipProps('Rilegge la terapia salvata e la confronta con la bozza')} type="button" onClick={rereadTherapy} disabled={cannotReread} className={`${quietButtonClassName} h-auto min-h-11 whitespace-normal text-left`}>
                                        {isReading ? 'Rilettura...' : 'Rileggi terapia'}
                                    </button>
                                    {recovery.readComplete && (draft?.editing ? !!recovery.current : !recovery.current) && (
                                        <button {...tooltipProps('Continua a lavorare sulla bozza dopo il confronto')} type="button" onClick={keepReviewedDraft} disabled={cannotReread} className={`${quietButtonClassName} h-auto min-h-11 whitespace-normal text-left`}>
                                            {draft?.editing ? 'Ho confrontato i dati: mantieni la bozza' : 'Ho verificato: continua con la bozza'}
                                        </button>
                                    )}
                                </div>
                            </div>
                        )}
                        <div className="flex justify-end pt-2 gap-3">
                            <button {...tooltipProps('Chiude il modulo senza registrare')} type="button" onClick={cancelEditing} disabled={isSaving || isReading} className={quietButtonClassName}>Annulla</button>
                            <Button type="submit" disabled={isSaving || !!recovery || draft?.patientId !== patientId}
                                data-tooltip="Registra questa terapia in cartella" data-tooltip-shortcut="⌘↵">
                                {isSaving ? 'Salvataggio...' : editingId ? 'Aggiorna terapia' : 'Salva terapia'}
                            </Button>
                        </div>
                    </form>
                </div>
            );
    if (prefill) return form;
    const content = (
        <section className={styles.register} data-clinical-register="therapies">
            {!embedded && <header className={`${styles.therapyHeading} ${surface.islandHeader}`}>
                <span className={surface.islandIcon} aria-hidden="true"><Pill size={16} /></span>
                <h2>Terapie farmacologiche <span>{count}</span></h2>{newButton}
            </header>}

            {deleteRecovery && deleteRecovery.phase !== 'prompt' && (
                <div ref={deleteRef} role="alert" aria-atomic="true" aria-label="Recupero eliminazione terapia" tabIndex={-1} className="mf-alert mf-alert-critical mb-6 focus-visible:shadow-[var(--lume-focus-ring)]">
                    <p className="font-semibold">{deleteRecovery.phase === 'conflict' ? 'Eliminazione rifiutata: terapia aggiornata altrove' : 'Eliminazione da verificare'}</p>
                    <p>{deleteRecovery.phase === 'conflict'
                        ? 'La richiesta è stata rifiutata. La motivazione è conservata: rileggi la terapia e confronta i dati prima di decidere.'
                        : deleteRecovery.phase === 'ready'
                            ? 'Terapia riletta. Confronta i dati attuali prima di decidere. Un nuovo invio richiede una motivazione e la tua conferma.'
                            : deleteRecovery.phase === 'absent'
                                ? 'La terapia non compare nella cartella. Questo non conferma che la richiesta di eliminazione sia riuscita. Non puoi inviarla di nuovo; verifica la cartella.'
                                : deleteRecovery.phase === 'unavailable'
                                    ? 'Verifica non riuscita, dati non leggibili o sessione non più valida. Un nuovo invio resta bloccato finché la rilettura non riesce.'
                                    : deleteRecovery.phase === 'writing' ? 'Invio dell’eliminazione in corso…'
                                        : deleteRecovery.phase === 'reading' ? 'Rilettura della cartella in corso…'
                                            : 'L’esito non è confermato: la richiesta potrebbe essere stata registrata. Rileggi la terapia prima di continuare.'}</p>
                    <p className="mt-3 break-words">{deleteRecovery.reason
                        ? <><strong>Motivazione conservata:</strong> {deleteRecovery.reason}</>
                        : 'La motivazione precedente è stata scartata. Dopo la rilettura, un nuovo invio richiede una nuova motivazione.'}</p>
                    <div className="my-3 grid gap-3 md:grid-cols-2">
                        {[{ title: 'Terapia prima della richiesta', therapy: deleteRecovery.original }, ...(deleteRecovery.current ? [{ title: 'Terapia attualmente registrata', therapy: deleteRecovery.current }] : [])].map(({ title, therapy }) => (
                            <div key={title} className="space-y-1 break-words" aria-label={title}>
                                <p className="font-semibold">{title}</p>
                                <p><strong>Farmaco:</strong> {therapy.drugName}</p>
                                <p><strong>Principio attivo:</strong> {therapy.activePrinciple || 'Non indicato'}</p>
                                {therapy.aic && <p><strong>Codice AIC:</strong> {therapy.aic}</p>}
                                <p><strong>Posologia:</strong> {therapy.dosage}</p>
                                <p><strong>Stato:</strong> {statusLabels[therapy.status]}</p>
                                <p><strong>Indicazione o nota:</strong> {therapy.motivation || 'Non indicata'}</p>
                                <p><strong>Diagnosi:</strong> {therapy.diagnosisName || 'Non collegata'}</p>
                            </div>
                        ))}
                    </div>
                    <div className="flex flex-wrap gap-2">
                        <button {...tooltipProps('Rilegge la terapia salvata prima di decidere')} type="button" disabled={deleteBusy} onClick={() => deletion.reread()} className={recoveryButtonClassName}>Rileggi terapia</button>
                        {deleteRecovery.phase === 'ready' && (
                            <button {...tooltipProps('Sposta nel cestino la terapia riletta')} type="button" onClick={() => deletion.retry(() => confirm({
                                title: `Eliminare la terapia riletta «${deleteRecovery.current?.drugName ?? deleteRecovery.original.drugName}»?`,
                                message: deleteRecovery.reason
                                    ? 'La terapia riletta verrà spostata nel cestino con la motivazione conservata.'
                                    : 'La terapia riletta verrà spostata nel cestino. Indica una nuova motivazione per eliminarla.',
                                confirmLabel: 'Elimina terapia riletta', tone: 'danger',
                                requireReason: !deleteRecovery.reason,
                                reasonLabel: "Motivazione dell'eliminazione",
                                reasonPlaceholder: 'Es. inserimento duplicato',
                            }))} className={recoveryButtonClassName}>{deleteRecovery.reason
                                ? 'Ho confrontato i dati: elimina con questa motivazione'
                                : 'Ho confrontato i dati: indica una nuova motivazione'}</button>
                        )}
                        <button {...tooltipProps('Chiude il recupero senza eliminare nulla')} type="button" disabled={deleteBusy} onClick={() => deletion.cancel()} className={recoveryButtonClassName}>Annulla recupero e scarta la motivazione</button>
                    </div>
                    <p className="mt-2">Annullare il recupero elimina solo la motivazione conservata in questa vista; non annulla un’eventuale eliminazione già registrata.</p>
                </div>
            )}

            {form}

            {therapies !== undefined && therapiesError ? <ViewState state="error" title="Impossibile aggiornare le terapie." action={{ label: 'Riprova', onClick: refreshTherapies }} /> : null}
            {therapies === undefined ? (therapiesError
                ? <ViewState state="error" title="Impossibile leggere le terapie." action={{ label: 'Riprova', onClick: refreshTherapies }} />
                : <div className={styles.loading} role="status" aria-label="Caricamento terapie"><span className="sr-only">Caricamento terapie…</span>{[0,1,2].map(row => <div key={row} className="mf-skeleton" aria-hidden />)}</div>) : <>
                {visibleTherapies.length === 0 && <ViewState state="empty" title="Nessuna terapia registrata." />}
                {[
                    { title: 'Attive', rows: activeTherapies, status: 'active' },
                    { title: 'Da verificare', rows: unverified, status: 'unverified' },
                    { title: 'Sospese', rows: suspendedTherapies, status: 'suspended' },
                    { title: 'Concluse', rows: endedTherapies, status: 'completed' },
                ].filter(group => group.rows.length > 0).map((group) => <section key={group.status}>
                    <header className={styles.sectionHead}><h3>{group.title}</h3><span>{formatCountLabel(group.rows.length, 'terapia', 'terapie')}</span></header>
                    <table className={`${styles.table} ${styles.therapyTable} ${styles.therapyRegister}`}><thead><tr><th>Farmaco</th><th>Posologia</th><th>Indicazione</th><th>Periodo</th><th>Azioni</th></tr></thead><tbody>
                        {group.rows.map(t => <tr key={t.id}>
                            <td><strong><PrivacyBlur>{t.drugName}</PrivacyBlur></strong>{t.activePrinciple && <small><PrivacyBlur>{t.activePrinciple}</PrivacyBlur></small>}
                                {(t.atc || t.aic) && <small className="lume-code"><PrivacyBlur>{[t.atc && `ATC ${t.atc}`, t.aic && `AIC ${t.aic}`].filter(Boolean).join(' · ')}</PrivacyBlur></small>}
                            </td>
                            <td className="lume-registro"><PrivacyBlur>{t.dosage}</PrivacyBlur></td>
                            <td data-therapy-cell="indication" data-empty={!t.motivation && !t.diagnosisCode}>{t.motivation && <span><PrivacyBlur>{t.motivation}</PrivacyBlur></span>}{t.diagnosisCode && <small><PrivacyBlur><span className="lume-code">{t.diagnosisCode}</span> {t.diagnosisName}</PrivacyBlur></small>}{!t.motivation && !t.diagnosisCode && <span className={styles.muted}>–</span>}</td>
                            <td data-therapy-cell="period" className={styles.muted}>
                                {t.startDate && <div>{group.status === 'unverified' ? 'Data registrata' : 'Dal'} {formatCalendarDate(new Date(t.startDate), 'dd/MM/yyyy')}</div>}
                                {group.status === 'completed' && <div>Conclusa il {formatCalendarDate(new Date(t.endDate || t.updatedAt || t.createdAt), 'dd/MM/yyyy')}</div>}
                                {!t.startDate && <div>Inizio non noto</div>}
                                {therapyLabel(t) && <small>{therapyLabel(t)}{t.reportedOn && ' · ' + t.reportedOn.split('-').reverse().join('/')}</small>}
                            </td>
                            <td><div className={styles.therapyActions}>
                                {group.status === 'active' ? <Button {...tooltipProps('Apre la terapia nel modulo per correggerla')} variant="text" disabled={actionsDisabled} onClick={() => startEditing(t)}>Modifica</Button>
                                    : <Button {...tooltipProps('Riporta la terapia tra quelle attive')} variant="text" disabled={actionsDisabled} onClick={() => updateStatus(t.id, 'active')}>{group.status === 'unverified' ? 'Conferma assunzione' : 'Riattiva'}</Button>}
                                {group.status === 'unverified' && <Button {...tooltipProps('Apre la terapia nel modulo per correggerla')} variant="text" disabled={actionsDisabled} onClick={() => startEditing(t)}>Modifica</Button>}
                                {group.status !== 'completed' && <PatientSheetMenu label={isPrivacyMode ? 'Azioni terapia' : `Azioni terapia ${t.drugName}`}
                                    trigger={props => <Button {...tooltipProps('Sospendi, concludi o elimina')} {...props} variant="icon" aria-label={isPrivacyMode ? 'Altre azioni terapia' : `Altre azioni per ${t.drugName}`}>⋯</Button>}>
                                    {(group.status === 'active' || group.status === 'unverified') && <button {...tooltipProps('Sospende la terapia; resta nello storico')} type="button" role="menuitem" disabled={actionsDisabled} onClick={() => updateStatus(t.id, 'suspended')}>{group.status === 'unverified' ? 'Conferma sospensione' : 'Sospendi'}</button>}
                                    <button {...tooltipProps('Segna la terapia come conclusa; resta nello storico')} type="button" role="menuitem" disabled={actionsDisabled} onClick={() => updateStatus(t.id, 'completed')}>Concludi</button>
                                    {['active', 'unverified'].includes(group.status) && <button {...tooltipProps('Sposta nel cestino una terapia registrata per errore')} type="button" role="menuitem" disabled={actionsDisabled || isAdding} onClick={() => handleSoftDelete(t.id)}>Elimina (inserita per errore)</button>}
                                </PatientSheetMenu>}
                            </div></td>
                        </tr>)}
                    </tbody></table>
                </section>)}
            </>}
            {statusConfirmation && (
                <div ref={statusRef} role="region" aria-label="Cambio di stato della terapia" aria-live="polite" tabIndex={-1}
                    className={`${styles.threshold} ${styles.statusThreshold}`} data-confirming={statusConfirmation.phase === 'confirm'}>
                    {statusConfirmation.phase === 'unavailable' ? <>
                        <div className={styles.statusSummary}>
                            <h3 className="type-threshold">Cambio di stato bloccato</h3>
                            <p className="type-body">{statusConfirmation.patientLabel}</p>
                            {statusConfirmation.newAttemptNotSent && <p className="type-body">La nuova richiesta non è stata inviata.</p>}
                            <p className="type-body">{statusConfirmation.reason === 'admission'
                                ? 'Il controllo locale necessario prima dell’invio non è riuscito. Un eventuale tentativo precedente deve ancora essere verificato.'
                                : statusConfirmation.reason === 'journal'
                                    ? 'Il registro locale dei tentativi non è leggibile. Non è possibile escludere una registrazione precedente ancora in corso.'
                                    : 'Non è possibile rileggere la terapia necessaria al recupero. Il nuovo invio resta bloccato.'}</p>
                            <p className="type-body">Ricontrolla dopo il ripristino della disponibilità. Il controllo non invia richieste di modifica e non cancella tentativi precedenti. Se il registro resta illeggibile, serve assistenza per ripristinarlo: non cancellare i dati del browser.</p>
                        </div>
                        <div className={styles.statusActions}>
                            <button {...tooltipProps('Controlla di nuovo se la terapia si può aggiornare')} type="button" className={primaryAction} disabled={statusConfirmation.checking} onClick={() => statusChange.recheck()}>{statusConfirmation.checking ? 'Controllo in corso' : 'Ricontrolla disponibilità'}</button>
                        </div>
                    </> : <>
                    <div className={styles.statusSummary}>
                        {statusConfirmation.phase === 'confirm' ? <>
                            <h3 className="type-threshold">{`${statusConfirmation.target === 'suspended' ? 'Sospendere' : statusConfirmation.target === 'completed' ? 'Concludere' : statusConfirmation.original?.status === 'unverified' ? 'Confermare l’assunzione di' : 'Riattivare'} ${statusConfirmation.original?.drugName ?? 'Terapia'}, ${statusConfirmation.original?.dosage}?`}</h3>
                            <p className="type-body">{statusConfirmation.patientLabel}</p>
                            <p className="type-body">Stato: {statusConfirmation.original && statusLabels[statusConfirmation.original.status].toLowerCase()} → {statusConfirmation.target && statusLabels[statusConfirmation.target].toLowerCase()}. {statusConfirmation.target === 'completed' ? 'Data di conclusione' : 'Data della modifica'}: {formatCalendarDate(new Date(), 'dd/MM/yyyy')} (alla registrazione).</p>
                        </> : statusConfirmation.phase === 'uncertain' ? <>
                            <h3 className={`type-threshold ${styles.statusWarning}`}><span aria-hidden="true">▲</span> Esito da verificare</h3>
                            <p className="type-body">{statusConfirmation.legacy
                                ? 'La registrazione può essere ancora in corso. Il nuovo invio resta bloccato finché la rilettura non ne chiarisce l’esito.'
                                : 'La registrazione può essere ancora in corso. Il nuovo invio resta bloccato. Leggi la ricevuta oppure ritira esplicitamente la richiesta.'}</p>
                            <p className="type-body">{statusConfirmation.original?.drugName ?? 'Terapia'} · {statusConfirmation.original?.dosage}</p>
                            <p className="type-body">{statusConfirmation.patientLabel}</p>
                        </> : <>
                            <InkState state={statusConfirmation.phase === 'registered' ? 'dry' : 'fresh'}>
                                {stageLabels[statusConfirmation.phase]}
                            </InkState>
                            <p className="type-strong">{statusConfirmation.patientLabel}</p>
                            <p className="type-body">{statusConfirmation.original?.drugName ?? 'Terapia'} · {statusConfirmation.original?.dosage}</p>
                        </>}
                        {statusConfirmation.replaced && <p className="type-body">Un’altra scheda ha avviato una richiesta nuova dopo quella fatta qui.</p>}
                        {statusConfirmation.phase === 'conflict' && <p className="type-body">La terapia è stata modificata da un&apos;altra postazione. Nulla è stato scritto.</p>}
                        {statusConfirmation.phase === 'rejected' && <p className="type-body">La richiesta è stata rifiutata. Rileggi la terapia prima di scegliere una nuova azione.</p>}
                        {statusConfirmation.origin === 'imported' && <p className="type-body">Ricevuta importata da un file portabile. Non prova un’esecuzione prodotta da questa postazione né lo stato attuale della terapia.</p>}
                        {statusConfirmation.origin === 'unattested' && <p className="type-body">Origine della ricevuta non attestata. Questa ricevuta non prova un’esecuzione prodotta da questa postazione.</p>}
                        {statusConfirmation.historical && statusConfirmation.origin === 'local' && <p className="type-body">La ricevuta attesta un effetto storico prima del ripristino; non prova lo stato attuale della terapia.</p>}
                        {statusConfirmation.receipt?.outcome === 'applied' && statusConfirmation.phase === 'reviewed' && statusConfirmation.origin === 'local' && !statusConfirmation.historical && !statusConfirmation.replaced && <p className="type-body">La ricevuta conferma la registrazione. Lo stato corrente riletto differisce da quell’esito.</p>}
                        {statusConfirmation.receipt?.outcome === 'closed' && <p className="type-body">ID richiesta ritirato. Una richiesta tardiva su questo ID non può registrare la modifica.</p>}
                        {statusConfirmation.receipt?.outcome === 'rejected' && <p className="type-body">La richiesta è stata rifiutata per una modifica concorrente. Nessun effetto da questo comando.</p>}
                        {statusConfirmation.readFailed && <p className="type-body">Rilettura non riuscita. Il nuovo invio resta bloccato.</p>}
                        {statusConfirmation.phase === 'writing' && <p className="type-body">Attendi la conferma prima di chiudere.</p>}
                        {statusConfirmation.current && <p className="type-body">Stato attuale: {statusLabels[statusConfirmation.current.status]} · {statusConfirmation.current.drugName} · {statusConfirmation.current.dosage}</p>}
                        {statusConfirmation.phase === 'reviewed' && <p className="type-body">Controlla i dati riletti. Per cambiare lo stato, scegli di nuovo l’azione nella scheda e confermala.</p>}
                    </div>
                    <div className={styles.statusActions}>
                        {['confirm', 'registered', 'reviewed'].includes(statusConfirmation.phase) && <button {...tooltipProps('Torna alla scheda senza cambiare lo stato')} type="button" className="mf-button-secondary" onClick={() => statusChange.cancel()}>Torna alla scheda</button>}
                        {statusConfirmation.phase === 'confirm' && <button {...tooltipProps('Registra il nuovo stato della terapia')} type="button" className={primaryAction} onClick={() => statusChange.confirm()}>{statusConfirmation.target === 'completed' ? 'Concludi' : statusConfirmation.target === 'suspended' ? 'Sospendi' : statusConfirmation.original?.status === 'unverified' ? 'Conferma assunzione di' : 'Riattiva'} {statusConfirmation.original?.drugName ?? 'terapia'}</button>}
                        {statusConfirmation.phase === 'uncertain' && !statusConfirmation.legacy && <button {...tooltipProps('Ritira la richiesta e rilegge la terapia')} type="button" className="mf-button-secondary" disabled={statusConfirmation.writePending} onClick={() => statusChange.close()}>Ritira richiesta e verifica</button>}
                        {['conflict', 'rejected', 'uncertain'].includes(statusConfirmation.phase) && <button {...tooltipProps('Rilegge la terapia per vedere lo stato registrato')} type="button" className={primaryAction} disabled={statusConfirmation.writePending} onClick={() => statusChange.reread()}>{statusConfirmation.conflict ? 'Rileggi la terapia' : 'Rileggi e verifica'}</button>}
                    </div>
                    </>}
                </div>
            )}
        </section>
    );
    return embedded ? <CollapsibleSection id="terapie" title="Terapie farmacologiche" icon={Pill} count={count}
        defaultOpen={isAdding} headerAction={newButton} surfaceClassName={surfaceClassName} keepMounted>
        <div className="space-y-4">{before}{content}</div>
    </CollapsibleSection> : content;
}
