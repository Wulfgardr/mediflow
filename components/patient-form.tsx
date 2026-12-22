'use client';
import { statusLabels, informants } from '@/lib/clinical-attestation';
import { ALLERGY_SEVERITY_LABELS } from '@/lib/patient-allergies';
import { IDENTIFIER_LABELS, IDENTIFIER_TYPES, patientAgeLabel } from '@/lib/patient-identity';

import styles from './clinical-register.module.css';
import { useRef, useState, type ReactNode } from 'react';
import { useForm, useFieldArray, useWatch, Control, Controller, FieldErrors, UseFormRegister, UseFormSetValue, type DefaultValues, type Resolver } from 'react-hook-form';
import { zodResolver } from '@hookform/resolvers/zod';
import { Trash2 } from 'lucide-react';
import ICDAutocomplete from '@/components/icd-autocomplete';
import { WhoCodeCheck } from '@/components/who-code-check';

import ExemptionSelector from '@/components/exemption-selector';

import { createPatientSchema, PatientFormValues } from '@/lib/schemas';

import { patientFormDefaults, type PatientFormSeed } from '@/lib/patient-edit-session';
import { useRuntimeTwinPendingForm } from '@/components/runtime-twin-design';
import { tooltipProps } from '@/lib/ui/tooltip';

interface PatientFormProps {
    prefill?: { kind: string; label: string };
    defaultValues?: PatientFormSeed;
    onSubmit: (data: PatientFormValues) => Promise<void>;
    isSubmitting?: boolean;
    isEditMode?: boolean;
    disabled?: boolean;
    thresholdStart?: ReactNode;
    confirmRemoval?: () => Promise<boolean>;
    evaluate?: (index: number) => ReactNode;
    prioritizeBirthOrder?: boolean;
}

type DiagnosisSystem = 'ICD-9' | 'ICD-10' | 'ICD-11';
const diagnosisSystem = (value: string | undefined): DiagnosisSystem => value === 'ICD-9' || value === 'ICD-10' ? value : 'ICD-11';

const FORM_LABEL_CLASS = 'mf-field-label';
const FORM_INPUT_CLASS = 'mf-input';

function Required() {
    return <span className={styles.required}>*</span>;
}

function SectionHeading({ id, title, action }: { id: string; title: string; action?: ReactNode }) {
    return <div className={styles.patientSectionHead}>
        <h3 id={id}>{title}</h3>
        {action}
    </div>;
}

function PatientBirthAgeHint({ control }: { control: Control<PatientFormValues> }) {
    const [taxCode, identifierType, birthDate, birthDatePrecision, birthYear] = useWatch({
        control,
        name: ['taxCode', 'identifierType', 'birthDate', 'birthDatePrecision', 'birthYear'],
    });
    const ageLabel = patientAgeLabel({ taxCode, identifierType: identifierType ?? 'cf', birthDate, birthDatePrecision: birthDatePrecision ?? 'unknown', birthYear });
    return ageLabel ? <p className={styles.ageHint}>{ageLabel}</p> : null;
}

function Provenance({ control, name }: { control: Control<PatientFormValues>; name: `${'diagnoses' | 'allergies'}.${number}.attestation` }) {
    return <Controller control={control} name={name} render={({ field: { value, onChange } }) => <>
        <select className="mf-input" aria-label="Provenienza" value={value?.status ?? ''}
            onChange={event => onChange(event.target.value ? { ...value, status: event.target.value } : undefined)}>
            <option value="">Senza etichetta</option>
            {Object.entries(statusLabels).map(([key, label]) => <option key={key} value={key} disabled={key === 'documented' && value?.status !== key}>{label}</option>)}
        </select>
        {value && <select className="mf-input" aria-label="Riferito da" value={value.by ?? ''}
            onChange={event => onChange({ ...value, by: event.target.value || undefined })}>
            <option value="">Fonte non indicata</option>
            {Object.entries(informants).map(([key, label]) => <option key={key} value={key}>{label}</option>)}
        </select>}
    </>} />;
}

function DiagnosisRow({ index, fieldId, control, register, errors, setValue, onRemove, evaluation }: {
    evaluation?: ReactNode;
    index: number;
    fieldId: string;
    control: Control<PatientFormValues>;
    register: UseFormRegister<PatientFormValues>;
    errors: FieldErrors<PatientFormValues>;
    setValue: UseFormSetValue<PatientFormValues>;
    onRemove: () => void;
}) {
    const [code, description, storedSystem, canonicalUri, reference] = useWatch({
        control,
        name: [`diagnoses.${index}.code`, `diagnoses.${index}.description`, `diagnoses.${index}.system`, `diagnoses.${index}.canonicalUri`, `diagnoses.${index}.reference`],
    });
    const system = diagnosisSystem(storedSystem);
    const release = reference?.releaseId ?? '2026-01';
    return <div className={styles.patientRow} data-row="diagnosis">
        <div className="min-w-0">
            <label className={FORM_LABEL_CLASS} htmlFor={`diagnosis-${fieldId}-code`}>Codice <span className="type-meta">{code ? system : ''}</span></label>
            <input
                id={`diagnosis-${fieldId}-code`}
                {...register(`diagnoses.${index}.code`, {
                    onChange: event => setValue(`diagnoses.${index}.system`, event.target.value.trim() ? system : '', { shouldDirty: true }),
                })}
                readOnly={!!canonicalUri}
                placeholder="Es. 8A80.0"
                className="mf-input lume-code"
                aria-invalid={!!errors.diagnoses?.[index]?.code}
            />
            <input type="hidden" {...register(`diagnoses.${index}.system`)} />
        </div>
        <div className="min-w-0">
            <label className={FORM_LABEL_CLASS} htmlFor={`diagnosis-${fieldId}-search`}>Diagnosi o ricerca clinica</label>
            <ICDAutocomplete
                inputId={`diagnosis-${fieldId}-search`}
                value={{ code: code || '', description: description || '', system, canonicalUri, reference }}
                onChange={(val) => {
                    setValue(`diagnoses.${index}.code`, val.code, { shouldDirty: true });
                    setValue(`diagnoses.${index}.description`, val.description, { shouldDirty: true });
                    setValue(`diagnoses.${index}.system`, val.code ? diagnosisSystem(val.system) : '', { shouldDirty: true });
                    setValue(`diagnoses.${index}.canonicalUri`, val.canonicalUri, { shouldDirty: true });
                    setValue(`diagnoses.${index}.reference`, val.reference, { shouldDirty: true });
                }}
            />
            <input type="hidden" {...register(`diagnoses.${index}.description`)} />
            {canonicalUri && <details className={`${styles.rowDetails} type-meta`}>
                <summary>Riferimento della selezione WHO</summary>
                <p>{canonicalUri}</p>
                <p>Per cambiare codice, sostituisci o cancella la selezione nella ricerca.</p>
            </details>}
            {errors.diagnoses?.[index]?.description && <span className="mf-field-error block">Campo obbligatorio</span>}
            <Provenance control={control} name={`diagnoses.${index}.attestation`} />
            {evaluation}
            {system === 'ICD-11' && Boolean(code) && <WhoCodeCheck key={`${code}-${release}`} code={code || ''} release={release} />}
        </div>
        <button {...tooltipProps('Toglie questa diagnosi dalla scheda')} type="button" onClick={onRemove} className="mf-button-icon" aria-label="Rimuovi diagnosi">
            <Trash2 className="h-4 w-4" aria-hidden="true" />
        </button>
        <input type="hidden" {...register(`diagnoses.${index}.date`)} />
    </div>;
}

function DiagnosesSection({ control, register, errors, setValue, evaluate, confirmRemoval }: { confirmRemoval?: PatientFormProps['confirmRemoval']; evaluate?: PatientFormProps['evaluate']; control: Control<PatientFormValues>; register: UseFormRegister<PatientFormValues>; errors: FieldErrors<PatientFormValues>; setValue: UseFormSetValue<PatientFormValues> }) {
    const { fields, append, remove } = useFieldArray({ control, name: 'diagnoses' });
    async function removeDiagnosis(index: number) {
        if (!confirmRemoval || await confirmRemoval()) remove(index);
    }
    return <section aria-labelledby="patient-section-diagnoses" className={styles.patientSection}>
        <SectionHeading id="patient-section-diagnoses" title="Diagnosi" action={
            <button {...tooltipProps('Aggiunge una riga per una nuova diagnosi')} type="button" onClick={() => append({ code: '', description: '', system: '', date: new Date() })} className="mf-button-text">Aggiungi diagnosi</button>
        } />
        {fields.length === 0 ? <p className={styles.emptyLine}>Nessuna diagnosi registrata.</p> : <div className={styles.patientRows}>
            {fields.map((field, index) => <DiagnosisRow key={field.id} index={index} fieldId={field.id} control={control} register={register} errors={errors} setValue={setValue} evaluation={evaluate?.(index)} onRemove={() => void removeDiagnosis(index)} />)}
        </div>}
    </section>;
}

function AllergiesSection({ control, register, errors, identify }: { identify: (index: number) => void; control: Control<PatientFormValues>; register: UseFormRegister<PatientFormValues>; errors: FieldErrors<PatientFormValues> }) {
    const { fields, append, remove } = useFieldArray({ control, name: 'allergies' });
    return <section aria-labelledby="patient-allergies-title" className={styles.patientSection}>
        <SectionHeading id="patient-allergies-title" title="Allergie" action={
            <button {...tooltipProps('Aggiunge una riga per una nuova allergia')} type="button" onClick={() => append({ substance: '' })} disabled={fields.length >= 100} className="mf-button-text">Aggiungi allergia</button>
        } />
        {fields.length === 0 ? <p className={styles.emptyLine}>Nessuna allergia registrata.</p> : <div className={styles.patientRows}>
            {fields.map((field, index) => <div key={field.id} className={styles.patientRow} data-row="allergy" onChangeCapture={() => identify(index)}>
                <div className={styles.patientRowFields}>
                    <div className="min-w-0">
                        <label className={FORM_LABEL_CLASS} htmlFor={`allergy-${field.id}-substance`}>Sostanza <Required /></label>
                        <input id={`allergy-${field.id}-substance`} {...register(`allergies.${index}.substance`)} className={FORM_INPUT_CLASS} aria-invalid={!!errors.allergies?.[index]?.substance} />
                        <Provenance control={control} name={`allergies.${index}.attestation`} />
                        {errors.allergies?.[index]?.substance ? <p className="mf-field-error" role="alert">{errors.allergies[index]?.substance?.message}</p> : null}
                    </div>
                    <div className="min-w-0">
                        <label className={FORM_LABEL_CLASS} htmlFor={`allergy-${field.id}-reaction`}>Reazione</label>
                        <input id={`allergy-${field.id}-reaction`} {...register(`allergies.${index}.reaction`)} className={FORM_INPUT_CLASS} aria-invalid={!!errors.allergies?.[index]?.reaction} />
                        {errors.allergies?.[index]?.reaction ? <p className="mf-field-error" role="alert">{errors.allergies[index]?.reaction?.message}</p> : null}
                    </div>
                    <div className="min-w-0">
                        <label className={FORM_LABEL_CLASS} htmlFor={`allergy-${field.id}-severity`}>Gravità della reazione</label>
                        <select id={`allergy-${field.id}-severity`} {...register(`allergies.${index}.severity`, { setValueAs: value => value || undefined })} className={FORM_INPUT_CLASS}>
                            <option value="">Non indicata</option>
                            {Object.entries(ALLERGY_SEVERITY_LABELS).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
                        </select>
                    </div>
                </div>
                <button {...tooltipProps('Toglie questa allergia dalla scheda')} type="button" onClick={() => remove(index)} className="mf-button-icon" aria-label={`Rimuovi allergia ${index + 1}`}>
                    <Trash2 className="h-4 w-4" aria-hidden="true" />
                </button>
            </div>)}
        </div>}
        {errors.allergies?.root?.message ? <p className="mf-field-error" role="alert">{errors.allergies.root.message}</p> : null}
    </section>;
}

function CheckupsSection({ control, register, errors }: { control: Control<PatientFormValues>; register: UseFormRegister<PatientFormValues>; errors: FieldErrors<PatientFormValues> }) {
    const { fields, append, remove } = useFieldArray({ control, name: 'checkups', keyName: 'formKey' });
    return <section id="pianificazione" aria-labelledby="patient-section-checkups" className={styles.patientSection}>
        <SectionHeading id="patient-section-checkups" title="Prossimi passaggi" action={
            <button {...tooltipProps('Aggiunge un controllo da pianificare')} type="button" onClick={() => append({ date: new Date(), title: '', notes: '', status: 'pending', source: 'manual' })} className="mf-button-text">Aggiungi passaggio</button>
        } />
        {fields.length === 0 ? <p className={styles.emptyLine}>Nessun passaggio programmato.</p> : <div className={styles.patientRows}>
            {fields.map((field, index) => <div key={field.formKey} className={styles.patientRow} data-row="checkup">
                <div className={styles.checkupFields}>
                    <div className="min-w-0">
                        <label className={FORM_LABEL_CLASS} htmlFor={`checkup-${field.id}-date`}>Data prevista</label>
                        <input type="date" required={!field.id} id={`checkup-${field.id}-date`} {...register(`checkups.${index}.date`)} className={FORM_INPUT_CLASS} aria-invalid={!!errors.checkups?.[index]?.date} />
                    </div>
                    <div className="min-w-0">
                        <label className={FORM_LABEL_CLASS} htmlFor={`checkup-${field.id}-title`}>Prossimo passaggio</label>
                        <input id={`checkup-${field.id}-title`} {...register(`checkups.${index}.title`)} placeholder="Es. PRIAMO, valutazione ADL, visita programmata, ECG..." className={FORM_INPUT_CLASS} aria-invalid={!!errors.checkups?.[index]?.title} />
                    </div>
                    <div className={`min-w-0 ${styles.spanAll}`}>
                        <label className={FORM_LABEL_CLASS} htmlFor={`checkup-${field.id}-notes`}>Note operative</label>
                        <textarea id={`checkup-${field.id}-notes`} {...register(`checkups.${index}.notes`)} placeholder="Materiali, scale da somministrare, contesto utile per il prossimo passaggio..." rows={2} className={`${FORM_INPUT_CLASS} resize-y`} />
                    </div>
                </div>
                <button {...tooltipProps('Toglie questo controllo dalla pianificazione')} type="button" onClick={() => remove(index)} className="mf-button-icon" aria-label="Rimuovi pianificazione">
                    <Trash2 className="h-4 w-4" aria-hidden="true" />
                </button>
                <input type="hidden" {...register(`checkups.${index}.id`)} />
                <input type="hidden" {...register(`checkups.${index}.status`)} />
                <input type="hidden" {...register(`checkups.${index}.source`)} />
            </div>)}
        </div>}
    </section>;
}

export default function PatientForm({ prefill, confirmRemoval, evaluate, defaultValues, onSubmit, isSubmitting = false, isEditMode = false, disabled = false, thresholdStart, prioritizeBirthOrder = false }: PatientFormProps) {
    const [formattedDefaults] = useState(() => patientFormDefaults(defaultValues));
    const [formSchema] = useState(() => createPatientSchema(isEditMode ? formattedDefaults : undefined));
    const [draft] = useState(() => {
        const values = structuredClone(formattedDefaults);
        if (prefill?.kind === 'allergy') values.allergies.push({ substance: prefill.label });
        if (prefill?.kind === 'diagnosis') values.diagnoses.push({ code: '', description: prefill.label, system: '', date: null });
        if (prefill?.kind === 'checkup') values.checkups.push({ id: undefined, date: '', title: prefill.label, notes: '', status: 'pending', source: 'manual' });
        return values;
    });
    const submittingRef = useRef(false);
    const { register, control, handleSubmit, getValues, setValue, formState: { errors, isDirty, isSubmitting: formSubmitting } } = useForm<PatientFormValues>({
        resolver: zodResolver(formSchema) as unknown as Resolver<PatientFormValues>,
        defaultValues: draft as unknown as DefaultValues<PatientFormValues>,
    });
    const submitting = isSubmitting || formSubmitting;
    useRuntimeTwinPendingForm(isDirty);
    const submitOnce = async (data: PatientFormValues) => {
        if (disabled || submittingRef.current) return;
        submittingRef.current = true;
        try { await onSubmit(data); } finally { submittingRef.current = false; }
    };

    const [currentStatus, watchedIdentifierType, watchedPrecision] = useWatch({ control, name: ['monitoringProfile', 'identifierType', 'birthDatePrecision'] });
    const initialStatus = formattedDefaults?.monitoringProfile || 'taken_in_charge';
    const hasStatusChanged = currentStatus !== initialStatus;
    const identifierType = watchedIdentifierType ?? 'cf';
    const birthPrecision = watchedPrecision ?? 'unknown';

    const identifierFields = <>
        <div className="min-w-0">
            <label className={FORM_LABEL_CLASS} htmlFor="patient-identifierType">Identificativo</label>
            <select id="patient-identifierType" {...register('identifierType', { onChange: event => {
                if (event.target.value === 'none') setValue('taxCode', '', { shouldDirty: true });
            } })} className={FORM_INPUT_CLASS}>
                {IDENTIFIER_TYPES.map(type => <option key={type} value={type}>{IDENTIFIER_LABELS[type]}</option>)}
            </select>
        </div>
        <div className="min-w-0">
            {identifierType !== 'none' && <>
                <label className={FORM_LABEL_CLASS} htmlFor="patient-taxCode">{IDENTIFIER_LABELS[identifierType]}</label>
                <input id="patient-taxCode" aria-invalid={!!errors.taxCode} {...register('taxCode')} className={FORM_INPUT_CLASS} maxLength={['cf', 'stp', 'eni'].includes(identifierType) ? 16 : 128} />
            </>}
            {errors.taxCode && <p className="mf-field-error" role="alert">{errors.taxCode.message}</p>}
        </div>
    </>;

    const birthFields = (
        <div className={`min-w-0 ${styles.spanAll}`}>
            {birthPrecision !== 'estimated' ? <label className={FORM_LABEL_CLASS} htmlFor="patient-birthDate">Data di nascita</label>
                : <label className={FORM_LABEL_CLASS} htmlFor="patient-birthYear">Anno di nascita stimato</label>}
            <div className={styles.birthRow}>
                <label className={styles.choice}>
                    <input type="checkbox" checked={birthPrecision === 'estimated'} onChange={event => {
                        if (event.target.checked) requestAnimationFrame(() => document.getElementById('patient-birthYear')?.focus());
                        setValue('birthDate', '', { shouldDirty: true });
                        setValue('birthYear', null, { shouldDirty: true });
                        setValue('birthDatePrecision', event.target.checked ? 'estimated' : 'unknown', { shouldDirty: true });
                    }} />
                    Conosco solo l’anno
                </label>
                {birthPrecision !== 'estimated'
                    ? <input type="date" id="patient-birthDate" {...register('birthDate', { onChange: event => {
                        setValue('birthDatePrecision', event.target.value ? 'exact' : 'unknown', { shouldDirty: true });
                    } })} className={FORM_INPUT_CLASS} />
                    : <input type="number" id="patient-birthYear" inputMode="numeric" {...register('birthYear', { setValueAs: value => value === '' || value === null ? null : Number(value) })} className={FORM_INPUT_CLASS} />}
                <PatientBirthAgeHint control={control} />
            </div>
            {errors.birthDate && <p className="mf-field-error" role="alert">{errors.birthDate.message}</p>}
            {errors.birthYear && <p className="mf-field-error" role="alert">{errors.birthYear.message}</p>}
        </div>
    );

    return (
        <form onKeyDown={event => {
            if (event.key !== 'Enter' || !(event.metaKey || event.ctrlKey) || event.nativeEvent.isComposing) return;
            event.preventDefault();
            if (!event.repeat) event.currentTarget.requestSubmit();
        }} onSubmit={handleSubmit(submitOnce)} className={styles.patientForm}>
            <fieldset disabled={disabled || submitting} className={styles.patientFields}>
            <section aria-labelledby="patient-section-identity" className={styles.patientSection}>
                <SectionHeading id="patient-section-identity" title="Anagrafica" />
                <div className={styles.patientGrid}>
                    <div className="min-w-0">
                        <label className={FORM_LABEL_CLASS} htmlFor="patient-firstName">Nome <Required /></label>
                        <input
                            id="patient-firstName"
                            aria-invalid={!!errors.firstName}
                            aria-describedby={errors.firstName ? "patient-firstName-error" : undefined}
                            {...register('firstName')}
                            className={FORM_INPUT_CLASS}
                            placeholder="Es. Mario"
                        />
                        {errors.firstName && <p id="patient-firstName-error" className="mf-field-error" role="alert">{errors.firstName.message}</p>}
                    </div>
                    <div className="min-w-0">
                        <label className={FORM_LABEL_CLASS} htmlFor="patient-lastName">Cognome <Required /></label>
                        <input
                            id="patient-lastName"
                            aria-invalid={!!errors.lastName}
                            aria-describedby={errors.lastName ? "patient-lastName-error" : undefined}
                            {...register('lastName')}
                            className={FORM_INPUT_CLASS}
                            placeholder="Es. Rossi"
                        />
                        {errors.lastName && <p id="patient-lastName-error" className="mf-field-error" role="alert">{errors.lastName.message}</p>}
                    </div>
                    {prioritizeBirthOrder ? <>{birthFields}{identifierFields}</> : <>{identifierFields}{birthFields}</>}
                </div>
            </section>

            <section aria-labelledby="patient-section-contacts" className={styles.patientSection}>
                <SectionHeading id="patient-section-contacts" title="Recapiti" />
                <div className={styles.patientGrid}>
                    <div className="min-w-0">
                        <label className={FORM_LABEL_CLASS} htmlFor="patient-phone">Cellulare / Telefono</label>
                        <input id="patient-phone" {...register('phone')} className={FORM_INPUT_CLASS} placeholder="Es. +39 333 1234567" />
                    </div>
                    <div className="min-w-0">
                        <label className={FORM_LABEL_CLASS} htmlFor="patient-address">Indirizzo di residenza</label>
                        <input id="patient-address" {...register('address')} className={FORM_INPUT_CLASS} placeholder="Es. Via Roma 1, Milano" />
                    </div>
                    <div className={`min-w-0 ${styles.spanAll}`}>
                        <label className={FORM_LABEL_CLASS} htmlFor="patient-caregiver">Caregiver</label>
                        <input id="patient-caregiver" {...register('caregiver')} className={FORM_INPUT_CLASS} placeholder="Es. Maria Rossi, figlia, +39..." />
                    </div>
                </div>
            </section>

            <section aria-labelledby="patient-section-care" className={styles.patientSection}>
                <SectionHeading id="patient-section-care" title="Presa in carico" />
                <div className={styles.patientGrid}>
                    <div className="min-w-0">
                        <label className={FORM_LABEL_CLASS} htmlFor="patient-monitoringProfile">Tipo di presa in carico</label>
                        <select id="patient-monitoringProfile" {...register('monitoringProfile')} className="mf-input">
                            <option value="taken_in_charge">Continuativa</option>
                            <option value="extemporaneous">Episodica</option>
                        </select>
                    </div>
                    <label className={`${styles.choice} ${styles.adiChoice}`} htmlFor="adi">
                        <input type="checkbox" id="adi" {...register('isAdi')} />
                        <span>In ADI <span className="type-meta">Assistenza domiciliare integrata</span></span>
                    </label>
                    {hasStatusChanged && isEditMode && <div className={`min-w-0 ${styles.spanAll}`}>
                        <label htmlFor="patient-statusReason" className={FORM_LABEL_CLASS}>Motivo cambio stato (obbligatorio)</label>
                        <textarea
                            id="patient-statusReason"
                            {...register('statusReason')}
                            required
                            className={`${FORM_INPUT_CLASS} resize-y`}
                            placeholder="Specificare il motivo del cambio di profilo (es. trasferimento, fine cure…)"
                            rows={2}
                        />
                    </div>}
                </div>
            </section>

            <AllergiesSection control={control} register={register} errors={errors} identify={index => {
                const path = `allergies.${index}.id` as const;
                if (!getValues(path)) setValue(path, crypto.randomUUID(), { shouldDirty: true });
            }} />
            <DiagnosesSection confirmRemoval={confirmRemoval} evaluate={isDirty ? undefined : evaluate} control={control} register={register} errors={errors} setValue={setValue} />

            <section aria-labelledby="patient-section-exemptions" className={styles.patientSection}>
                <SectionHeading id="patient-section-exemptions" title="Esenzioni" />
                <Controller
                    name="exemptions"
                    control={control}
                    render={({ field }) => <ExemptionSelector value={Array.isArray(field.value) ? field.value : []} onChange={field.onChange} />}
                />
            </section>

            <CheckupsSection control={control} register={register} errors={errors} />

            <section aria-labelledby="patient-section-notes" className={styles.patientSection}>
                <SectionHeading id="patient-section-notes" title="Note" />
                <label className={FORM_LABEL_CLASS} htmlFor="patient-notes">Note cliniche e contesto</label>
                <textarea
                    id="patient-notes"
                    {...register('notes')}
                    rows={5}
                    className={`${FORM_INPUT_CLASS} resize-y`}
                    placeholder="Informazioni utili, contesto familiare, accessi, preferenze del paziente..."
                />
            </section>
            </fieldset>
            <div className={styles.patientThreshold}>
                <div className={styles.thresholdStart}>
                    {thresholdStart}
                    <p className="type-meta">{disabled ? 'Compilazione sospesa: verifica l’esito prima di continuare.' : <><Required /> campi obbligatori</>}</p>
                </div>
                <button type="submit" disabled={disabled || submitting} className="mf-button-primary"
                    data-tooltip="Salva e apri la scheda paziente" data-tooltip-shortcut="⌘↵">
                    {submitting ? 'Salvataggio in corso…' : (isEditMode ? 'Aggiorna scheda' : 'Crea scheda')}
                </button>
            </div>
        </form>
    );
}
