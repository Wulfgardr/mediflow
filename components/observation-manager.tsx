'use client';

import { DisclosureControl } from '@/components/disclosure';
import { MeasureTrend, measureSeries } from '@/components/measure-trend';
import PrivacyBlur from '@/components/privacy-blur';
import { usePrivacyOptional } from '@/components/privacy-provider';
import styles from './clinical-register.module.css';
import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import type { Observation } from '@/lib/db';
import { Button } from '@/components/ui/button';
import { ChoiceField } from '@/components/choice-field';
import { ViewState } from '@/components/ui/view-state';
import { PatientSheetMenu } from '@/components/patient-sheet-menu';
import { CollapsibleSection } from '@/components/kree8/collapsible-section';
import { formatCountLabel } from '@/lib/format-count';
import { v4 as uuidv4 } from 'uuid';
import { Activity, Minus, MoreHorizontal, Plus, TrendingDown, TrendingUp } from 'lucide-react';
import { ApiConflictError, db, ObservationRefusedError } from '@/lib/db';
import { notifyDbChange } from '@/lib/live-query';
import { formatMeasureValue, formatUnitForDisplay, searchStaticTerminology } from '@/lib/terminology';
import { classifyObservationRange, formatReferenceRange, measuredChange, SIGNAL_LABELS, storedNumber, typedNumberProblem } from '@/lib/observation-range';
import { observationSeriesKey, projectQuadroMeasures } from '@/lib/patient-quadro';
import {
    applyObservationPrefill,
    type ObservationPrefill,
} from '@/lib/observation-prefill';
import { useToast } from '@/components/ui/toast-provider';
import { useConfirm } from '@/components/ui/confirm-dialog';
import { useRuntimeTwinPendingForm } from '@/components/runtime-twin-design';
import { tooltipProps } from '@/lib/ui/tooltip';

function toLocalDateTimeInput(date: Date): string {
    const offsetMs = date.getTimezoneOffset() * 60_000;
    return new Date(date.getTime() - offsetMs).toISOString().slice(0, 16);
}

const dayLabel = (date: Date, before = '', options?: Intl.DateTimeFormatOptions) =>
    Number.isNaN(date.getTime()) ? 'senza data valida' : before + date.toLocaleDateString('it-IT', options);

const DEFAULT_OBSERVATION_CODE = '8480-6';
const DEFAULT_OBSERVATION_UNIT = 'mm[Hg]';

const storedBound = (typed: string) => storedNumber(typed)?.toString() ?? (typed.trim() || undefined);

const signalStyle: Record<string, string | undefined> = { alto: styles.critical, basso: styles.critical, 'da verificare': styles.statusWarning };

export type { ObservationPrefill } from '@/lib/observation-prefill';

type ObservationManagerProps = {
    records: Observation[] | undefined;
    observationsLoading: boolean;
    observationsError: unknown;
    refresh: () => void;
    patientId: string;
    prefill?: ObservationPrefill;
    surfaceClassName?: string;
};

export default function ObservationManager(props: ObservationManagerProps) {
    return <PatientObservations key={props.patientId} {...props} />;
}

function PatientObservations({
    records, observationsLoading, observationsError, refresh,
    patientId,
    prefill,
    surfaceClassName = '',
}: ObservationManagerProps) {
    const { showToast } = useToast();
    const isPrivacyMode = usePrivacyOptional()?.isPrivacyMode;
    const confirm = useConfirm();
    const [code, setCode] = useState(DEFAULT_OBSERVATION_CODE);
    const [unitCode, setUnitCode] = useState(DEFAULT_OBSERVATION_UNIT);
    const [value, setValue] = useState('');
    const [observedAt, setObservedAt] = useState(() => toLocalDateTimeInput(new Date()));
    const [notes, setNotes] = useState('');
    // S6: range di riferimento del referto (opzionali). Se assenti, nessun flag.
    const [refLow, setRefLow] = useState('');
    const [refHigh, setRefHigh] = useState('');
    const [{ servicePrescriptionItemId, servicePrescriptionItem }, setService] = useState<Partial<ObservationPrefill>>({});
    const [isSaving, setIsSaving] = useState(false);
    const [numberError, setNumberError] = useState<{ field: string; message: ReactNode } | null>(null);
    const initialObservedAt = useRef(observedAt);
    const [uncertainId, setUncertainId] = useState<string | undefined>();
    const locked = isSaving || uncertainId !== undefined;
    const receivedPrefill = useRef<ObservationPrefill>(undefined);
    const waitingPrefill = useRef<ObservationPrefill>(undefined);
    const formRef = useRef<HTMLFormElement>(null);
    const creationRef = useRef<HTMLButtonElement>(null);
    const formId = useId();
    const [formOpen, setFormOpen] = useState(false);
    const [formFocusRequest, setFormFocusRequest] = useState(0);
    // Il comando richiede il focus dopo che React ha rimosso hidden dal form.
    useLayoutEffect(() => {
        if (formFocusRequest > 0) formRef.current?.querySelector<HTMLSelectElement>('select')?.focus();
    }, [formFocusRequest]);
    /* WUL-UIUX: piu analiti possono restare aperti insieme (confronto tra
       parametri in polifarmaco); "full" espande l'intera storia oltre le ultime 5. */
    const [openGroups, setOpenGroups] = useState<Set<string>>(new Set());
    const [fullGroups, setFullGroups] = useState<Set<string>>(new Set());
    const selectionPatient = useRef<string | null>(null);
    /* WUL-UIUX (Fase 3): "Per data" legge un prelievo/pannello a colpo
       d'occhio (piu analiti dello stesso giorno). "Stesso giorno" e un'euristica
       onesta di UI (label "Misure del giorno", non "Referto"): senza panelId nello
       schema non si afferma che sia lo stesso referto. */
    const [viewMode, setViewMode] = useState<'parametro' | 'data'>('parametro');
    const [onlyOutOfRange, setOnlyOutOfRange] = useState(false);
    const loincOptions = useMemo(() => searchStaticTerminology('LOINC', '', 500), []);
    const ucumOptions = useMemo(() => searchStaticTerminology('UCUM', '', 500), []);

    const hasPendingObservation = Boolean(
        [value, notes, refLow, refHigh].some(typed => typed.trim())
        || code !== DEFAULT_OBSERVATION_CODE
        || unitCode !== DEFAULT_OBSERVATION_UNIT
        || observedAt !== initialObservedAt.current
        || servicePrescriptionItemId
        || servicePrescriptionItem
        || uncertainId,
    );
    useRuntimeTwinPendingForm(formOpen || hasPendingObservation);

    const applyPrefill = useCallback((next: ObservationPrefill) => {
        const applied = applyObservationPrefill(next, loincOptions);
        waitingPrefill.current = undefined;
        setCode(applied.code);
        setUnitCode(applied.unitCode);
        setService(next);
    }, [loincOptions]);

    useEffect(() => {
        if (!prefill || receivedPrefill.current === prefill) return;
        receivedPrefill.current = prefill;
        if (locked) waitingPrefill.current = prefill;
        else applyPrefill(prefill);
        setFormOpen(true);
        setFormFocusRequest(request => request + 1);
    }, [applyPrefill, locked, prefill]);

    const toggleGroup = (update: typeof setOpenGroups, seriesKey: string) =>
        update((prev) => {
            const next = new Set(prev);
            if (!next.delete(seriesKey)) next.add(seriesKey);
            return next;
        });
    /* Precompila il form con questo analita e porta il focus al primo campo. */
    const prefillGroup = (analyteCode: string, unit: string) => {
        waitingPrefill.current = undefined;
        setCode(analyteCode);
        if (unit) setUnitCode(unit);
        setFormOpen(true);
        setFormFocusRequest(request => request + 1);
    };

    /* Etichetta italiana per un analita, con fallback al display grezzo
       (regge sia i record storici in inglese sia quelli nuovi). */
    const italianLoincLabel = (analyteCode: string, fallback: string) =>
        loincOptions.find((item) => item.code === analyteCode)?.displayIt ?? fallback;

    const observations = useMemo(() => records
        ?.map(item => ({ ...item, observedAt: new Date(item.observedAt ?? NaN) }))
        .sort((a, b) => Number(Number.isNaN(a.observedAt.getTime())) - Number(Number.isNaN(b.observedAt.getTime()))
            || b.observedAt.getTime() - a.observedAt.getTime()), [records]);

    const groups = useMemo(() => {
        if (!observations) return undefined;
        return Array.from(Map.groupBy(observations, observationSeriesKey), ([key, items]) => {
            const latest = items[0]!;
            const { code, display, unitCode, codeSystem } = latest;
            return { key, regionId: `param-region-${encodeURIComponent(key)}`, code, display, unitCode, codeSystem, latest, items };
        });
    }, [observations]);

    useEffect(() => {
        if (!groups || selectionPatient.current === patientId) return;
        selectionPatient.current = patientId;
        setOpenGroups(new Set(groups[0] ? [groups[0].key] : []));
        setFullGroups(new Set());
    }, [groups, patientId]);

    /* WUL-UIUX (Fase 3): raggruppamento per giorno locale di observedAt,
       per leggere insieme le misure dello stesso prelievo. Giorni piu recenti in
       cima; dentro il giorno, misure per ora decrescente. Chiave = data locale
       (non UTC) cosi non slitta a cavallo di mezzanotte. */
    const byDay = useMemo(() => Array.from(
        Map.groupBy(observations ?? [], item => item.observedAt.toDateString()),
        ([key, items]) => ({ key, date: items[0]!.observedAt, items }),
    ), [observations]);

    const outOfRangeRows = useMemo(() => onlyOutOfRange && observations
        ? projectQuadroMeasures(observations, { onlyOutOfRange })
        : [], [observations, onlyOutOfRange]);

    function selectView(mode: typeof viewMode) {
        setViewMode(mode);
        setOnlyOutOfRange(false);
    }

    const selectedLoinc = loincOptions.find((item) => item.code === code);

    const unlinkService = () => setService({});

    const completeDraft = () => {
        setUncertainId(undefined);
        setValue('');
        setNotes('');
        setRefLow('');
        setRefHigh('');
        unlinkService();
        if (waitingPrefill.current) applyPrefill(waitingPrefill.current);
        setFormFocusRequest(request => request + 1);
    };

    const saveObservation = async (event: React.FormEvent) => {
        event.preventDefault();
        if (isSaving) return;

        for (const [field, typed] of [['value', value], ['refLow', refLow], ['refHigh', refHigh]] as const) {
            const problem = typedNumberProblem(typed, field === 'value' ? { refLow, refHigh } : undefined);
            if (problem) return setNumberError({ field, message: <><PrivacyBlur>{problem.typed}</PrivacyBlur> ha due letture. Scrivi <PrivacyBlur>{problem.choices}</PrivacyBlur>.</> });
        }
        const storedValue = storedNumber(value);
        const observedDate = new Date(observedAt);
        if (storedValue === null) return setNumberError({ field: 'value', message: 'Inserisci un valore numerico, ad esempio 36,5' });
        if (Number.isNaN(observedDate.getTime()) || !selectedLoinc) return;
        setNumberError(null);
        const id = uncertainId ?? uuidv4();
        const form = formRef.current;

        try {
            setIsSaving(true);
            await db.observations.add({
                id,
                patientId,
                codeSystem: 'LOINC',
                code: selectedLoinc.code,
                display: selectedLoinc.displayIt ?? selectedLoinc.display,
                unitSystem: 'UCUM',
                unitCode,
                value: storedValue,
                notes: notes.trim() || undefined,
                refLow: storedBound(refLow),
                refHigh: storedBound(refHigh),
                observedAt: observedDate,
                source: 'manual',
                createdAt: new Date(),
                servicePrescriptionItemId,
            });
            completeDraft();
        } catch (error) {
            console.error('Failed to save observation', error);
            const refused = error instanceof ObservationRefusedError;
            if (!refused) notifyDbChange('observations');
            if (formRef.current !== form) return;
            if (refused) return showToast({ tone: 'error', title: 'Salvataggio osservazione fallito' });
            setUncertainId(id);
            showToast({ tone: 'warning', title: 'Esito del salvataggio non confermato' });
        } finally {
            setIsSaving(false);
        }
    };

    const deleteObservation = async (id: string) => {
        const observation = observations?.find((item) => item.id === id);
        if (typeof observation?.version !== 'number') {
            showToast({ tone: 'error', title: 'Versione osservazione non disponibile', description: 'Ricarica la pagina e riprova.' });
            return;
        }
        const { confirmed } = await confirm({
            title: <>Eliminare la misura «<PrivacyBlur>{observation.display}</PrivacyBlur>»?</>,
            message: 'La misura verrà rimossa dai parametri clinici del paziente.',
            confirmLabel: 'Elimina',
            tone: 'danger',
        });
        if (!confirmed) return;
        try {
            await db.observations.delete(id, { version: observation.version });
        } catch (error) {
            console.error('Failed to delete observation', error);
            if (error instanceof ApiConflictError) {
                notifyDbChange('observations');
                showToast({ tone: 'error', title: 'Osservazione aggiornata altrove', description: 'I dati sono stati ricaricati. Controlla e riprova.' });
                return;
            }
            showToast({ tone: 'error', title: 'Eliminazione misura fallita' });
        }
    };

    const numberField = (field: string, label: string, placeholder: string, typed: string, change: (next: string) => void) => {
        const error = numberError?.field === field ? numberError.message : undefined;
        return <label className="space-y-1">
            <span className="mf-field-label">{label}</span>
            <input value={typed} onChange={event => { change(event.target.value); setNumberError(null); }}
                className="mf-input" inputMode="decimal" placeholder={placeholder} aria-invalid={error ? true : undefined} />
            {error && <span className="block text-xs text-[color:color-mix(in_srgb,var(--lume-signal-critical)_60%,var(--lume-ink))]">{error}</span>}
        </label>;
    };
    const closeForm = () => {
        setFormOpen(false);
        creationRef.current?.focus();
    };
    const newButton = <Button {...tooltipProps('Apre o chiude il modulo per una nuova misura')} ref={creationRef} variant="text" disabled={isSaving} aria-expanded={formOpen} aria-controls={formId}
        onClick={() => {
            if (formOpen) closeForm();
            else { setFormOpen(true); setFormFocusRequest(request => request + 1); }
        }}>Nuova misura</Button>;
    const failed = observationsError != null;
    const trendIcon = (Icon: typeof TrendingUp, label: string) => (
        <Icon size={14} aria-label={isPrivacyMode ? undefined : label} aria-hidden={isPrivacyMode || undefined} />
    );
    const unavailable = observationsError instanceof Error && observationsError.message === 'Authenticated list unavailable.';
    const waiting = observationsLoading && !observations?.some(item => item.patientId === patientId);
    const readable = !failed && !waiting && observations !== undefined;
    const count = readable ? formatCountLabel(observations.length, 'misura', 'misure') : undefined;
    const content = (
        <div className={styles.register} data-clinical-register="observations">
            <div id={formId} hidden={!formOpen}>
            <form ref={formRef} onSubmit={saveObservation} className={styles.form}>
            <fieldset disabled={locked} className="grid grid-cols-1 gap-3 md:grid-cols-2">
                {servicePrescriptionItemId && servicePrescriptionItem ? (
                    <div className="md:col-span-2 flex flex-wrap items-center justify-between gap-2">
                        <span className="text-sm text-[color:var(--lume-ink)]">
                            Collegata a: <strong><PrivacyBlur>{servicePrescriptionItem.serviceName}</PrivacyBlur></strong> (prescrizione del {new Date(servicePrescriptionItem.prescriptionDate).toLocaleDateString('it-IT', { day: '2-digit', month: '2-digit' })})
                        </span>
                        <button {...tooltipProps('Scollega la misura dalla prestazione')}
                            type="button"
                            onClick={unlinkService}
                            className="mf-button-text"
                        >
                            Rimuovi collegamento
                        </button>
                    </div>
                ) : null}
                <ChoiceField label="Parametro" value={code} onChange={event => {
                    const next = event.target.value;
                    setCode(next);
                    const option = loincOptions.find(item => item.code === next);
                    if (option?.defaultUnit) setUnitCode(option.defaultUnit);
                }} description={selectedLoinc ? <span className="lume-code">LOINC {selectedLoinc.code}</span> : undefined}>
                    <option value="">Seleziona parametro</option>
                    {loincOptions.map(item => <option key={item.code} value={item.code}>{item.displayIt ?? item.display}</option>)}
                </ChoiceField>

                <label className="space-y-1">
                    <span className="mf-field-label">Data e ora</span>
                    <input
                        type="datetime-local"
                        value={observedAt}
                        onChange={(e) => setObservedAt(e.target.value)}
                        className="mf-input dark:[color-scheme:dark]"
                    />
                </label>

                {numberField('value', 'Valore', 'Es. 120', value, setValue)}

                <ChoiceField label="Unità" value={unitCode} onChange={event => setUnitCode(event.target.value)}
                    description={<span className="lume-code">UCUM {unitCode}</span>}>
                    <option value="">Seleziona unità</option>
                    {ucumOptions.map(item => <option key={item.code} value={item.code}>{item.displayIt ?? item.display}</option>)}
                </ChoiceField>

                {numberField('refLow', 'Rif. min (opzionale)', 'Es. 70', refLow, setRefLow)}
                {numberField('refHigh', 'Rif. max (opzionale)', 'Es. 110', refHigh, setRefHigh)}

                <label className="md:col-span-2 space-y-1">
                    <span className="mf-field-label">Note (opzionale)</span>
                    <textarea
                        value={notes}
                        onChange={(e) => setNotes(e.target.value)}
                        rows={2}
                        className="mf-textarea"
                        placeholder="Contesto della misura, paziente a riposo, ecc."
                    />
                </label>

            </fieldset>
            <fieldset disabled={isSaving} className="mt-3 flex flex-wrap justify-end gap-3">
                <Button {...tooltipProps('Chiude il modulo senza registrare')} variant="secondary" onClick={closeForm}>Annulla</Button>
                <Button {...tooltipProps('Registra la misura nella scheda')}
                    type="submit"
                    disabled={value.trim().length === 0 || !code || !unitCode}
                    className="inline-flex items-center gap-1.5"
                >
                    <Plus className="w-4 h-4" />
                    {isSaving ? 'Salvataggio...' : 'Registra parametro'}
                </Button>
            </fieldset>
            </form>
            </div>
            {uncertainId && <div role="status" className="space-y-2">
                <p><strong>Salvataggio da verificare.</strong> {readable
                    ? 'Cerca la misura nell’elenco. Se manca, puoi registrarla di nuovo senza creare doppioni.'
                    : 'Attendi che l’elenco delle misure sia leggibile.'}</p>
                <fieldset disabled={!readable || observationsLoading || isSaving} className={`${styles.controls} min-w-0`}>
                    <button {...tooltipProps('La misura è già nell’elenco')} type="button" onClick={completeDraft}>Svuota il modulo</button>
                    <button {...tooltipProps('Conserva i dati del modulo per una misura distinta')} type="button" onClick={() => setUncertainId(undefined)}>Usa i dati per una nuova misura</button>
                </fieldset>
            </div>}
            {readable && groups && groups.length > 0 && <div className={styles.toolbar}>
                <div role="group" aria-label="Vista parametri" className={styles.controls}>
                    <button {...tooltipProps('Raggruppa le misure per parametro')} type="button" aria-pressed={!onlyOutOfRange && viewMode === 'parametro'} onClick={() => selectView('parametro')}>Per parametro</button>
                    <button {...tooltipProps('Ordina le misure per data')} type="button" aria-pressed={!onlyOutOfRange && viewMode === 'data'} onClick={() => selectView('data')}>Per data</button>
                    <button {...tooltipProps('Mostra solo le misure fuori dall’intervallo di riferimento')} type="button" aria-pressed={onlyOutOfRange} onClick={() => setOnlyOutOfRange(active => !active)}>Solo fuori intervallo</button>
                </div>
                <p role="status" className={styles.muted}>{observationsLoading && 'Lettura delle misure in corso…'}</p>
            </div>}
            <div aria-busy={observationsLoading}>
            {failed ? <ViewState state={unavailable ? 'unavailable' : 'error'}
                title={unavailable ? 'La lettura delle misure non è disponibile.' : 'Impossibile leggere le misure.'}
                action={unavailable ? undefined : { label: 'Riprova la lettura', onClick: refresh }} />
            : waiting ? <ViewState state="loading" title="Lettura delle misure in corso…" />
            : groups === undefined ? <ViewState state="unavailable" title="La lettura delle misure non è disponibile." />
            : groups.length === 0 ? <ViewState state="empty" title="Nessuna misura registrata." />
            : onlyOutOfRange ? (
                outOfRangeRows.length === 0 ? <ViewState state="empty" title="Nessuna misura fuori intervallo." /> :
                    <table className={`${styles.table} ${styles.observationDayTable}`}>
                        <thead><tr><th scope="col">Misura</th><th scope="col">Valore</th><th scope="col">Data</th><th scope="col">Variazione</th></tr></thead>
                        <tbody>{outOfRangeRows.map(row => <tr key={row.id}>
                            <td><PrivacyBlur>{row.display}</PrivacyBlur></td>
                            <td className={signalStyle[String(row.outOfRange)]}><PrivacyBlur>{row.valueLabel}{row.outOfRange && <small>{SIGNAL_LABELS[row.outOfRange]}</small>}</PrivacyBlur></td>
                            <td className={styles.muted}><time>{dayLabel(row.date)}</time></td>
                            <td>{row.delta ? <PrivacyBlur>{row.delta}</PrivacyBlur> : '–'}</td>
                        </tr>)}</tbody>
                    </table>
            )
            : viewMode === 'data' ? byDay.map(day => <section key={day.key}>
                <header className={styles.sectionHead}><h3>Misure {dayLabel(day.date, 'del ', { day: '2-digit', month: 'long', year: 'numeric' })}</h3><span>{day.items.length} misure</span></header>
                <table className={`${styles.table} ${styles.observationDayTable}`}><thead><tr><th>Misura</th><th className={styles.value}>Valore</th><th>Riferimento</th></tr></thead><tbody>
                    {day.items.map(item => { const flag = classifyObservationRange(item); return <tr key={item.id}>
                        <td><PrivacyBlur>{italianLoincLabel(item.code, item.display)}</PrivacyBlur></td>
                        <td className={`${styles.value} ${signalStyle[String(flag)] ?? ''}`}><PrivacyBlur>{formatMeasureValue(item.value, item.unitCode)}{flag && <small>{SIGNAL_LABELS[flag]}</small>}</PrivacyBlur></td>
                        <td className={styles.muted}><PrivacyBlur>{formatReferenceRange(item.refLow, item.refHigh, item.refText) || '–'}</PrivacyBlur></td>
                    </tr>; })}
                </tbody></table>
            </section>) : <div className={styles.split}>
                <div><table className={`${styles.table} ${styles.observationTable}`}><thead><tr><th>Misura</th><th className={styles.value}>Valore</th><th>Data</th><th className={styles.secondaryColumn}>Variazione</th></tr></thead><tbody>
                    {groups.map(group => {
                        const { latest } = group;
                        const previous = group.items.find(item => item.observedAt < latest.observedAt);
                        const delta = measuredChange(latest, previous);
                        const flag = classifyObservationRange(latest);
                        return <tr key={group.key} className={openGroups.has(group.key) ? styles.selected : undefined}>
                            <td><DisclosureControl onToggle={() => toggleGroup(setOpenGroups, group.key)} expanded={openGroups.has(group.key)} controls={group.regionId}>
                                <PrivacyBlur>{italianLoincLabel(group.code, group.display)}</PrivacyBlur>
                            </DisclosureControl></td>
                            <td className={`${styles.value} ${signalStyle[String(flag)] ?? ''}`}><PrivacyBlur>{formatMeasureValue(latest.value, null)} <span className={styles.muted}>{formatUnitForDisplay(group.unitCode)}</span>{flag && <small>{SIGNAL_LABELS[flag]}</small>}</PrivacyBlur></td>
                            <td className={styles.muted}><time>{dayLabel(latest.observedAt)}</time></td>
                            <td className={styles.secondaryColumn}>{delta === null ? '–' : <PrivacyBlur className="inline-flex items-center gap-1">{delta > 0 ? trendIcon(TrendingUp, 'in aumento') : delta < 0 ? trendIcon(TrendingDown, 'in calo') : trendIcon(Minus, 'stabile')}{delta.toLocaleString('it-IT', { signDisplay: 'exceptZero' })}</PrivacyBlur>}</td>
                        </tr>;
                    })}
                </tbody></table></div>
                <aside className={styles.detail} aria-label="Andamento e storia delle misure">
                    {groups.every(group => !openGroups.has(group.key)) && <p className={styles.empty}>Scegli una misura per leggere l’andamento e le registrazioni precedenti. Puoi confrontare più parametri.</p>}
                    {groups.map(group => {
                        const isOpen = openGroups.has(group.key); const isFull = fullGroups.has(group.key);
                        const label = italianLoincLabel(group.code, group.display);
                        const series = measureSeries(group.items, group.latest.id);
                        const signal = signalStyle[String(classifyObservationRange(group.latest))];
                        const visibleItems = isFull ? group.items : group.items.slice(0,5);
                        return <section key={group.key} id={group.regionId} hidden={!isOpen}>
                            {isOpen && <>
                                <header className={styles.sectionHead}><h3><PrivacyBlur>{label}</PrivacyBlur></h3><span><PrivacyBlur>{formatUnitForDisplay(group.unitCode)}</PrivacyBlur></span></header>
                                <p className={`${styles.muted} lume-code`}><PrivacyBlur>{group.codeSystem} {group.code}</PrivacyBlur></p>
                                {series.length > 1 && <div className={styles.trend}><PrivacyBlur className="block"><MeasureTrend series={series} critical={signal === styles.critical} width={320} height={96} /></PrivacyBlur></div>}
                                <table className={`${styles.table} ${styles.observationHistory}`}><thead><tr><th>Data</th><th>Valore</th><th aria-label="Azioni" /></tr></thead><tbody>{visibleItems.map(item => {
                                    const flag = classifyObservationRange(item); const range = formatReferenceRange(item.refLow, item.refHigh, item.refText);
                                    const menuLabel = `Azioni misura${isPrivacyMode ? '' : ` ${label}`} ${dayLabel(item.observedAt, 'del ')}`;
                                    return <tr key={item.id}><td className={styles.muted}><time dateTime={item.observedAt.toJSON()}>{dayLabel(item.observedAt)}</time></td>
                                        <td><PrivacyBlur><strong className={signalStyle[String(flag)]}>{formatMeasureValue(item.value, null)}</strong> <span className={styles.muted}>{formatUnitForDisplay(item.unitCode)}</span>{flag && <span className={signalStyle[String(flag)]}> {SIGNAL_LABELS[flag]}</span>}{range && <small>rif {range}</small>}{item.notes && <small>{item.notes}</small>}</PrivacyBlur></td>
                                        <td><PatientSheetMenu label={menuLabel}
                                            trigger={props => <Button {...tooltipProps('Azioni sulla misura')} {...props} variant="icon" aria-label={menuLabel}><MoreHorizontal size={16} aria-hidden /></Button>}>
                                            <button {...tooltipProps('Sposta nel cestino questa misura')} type="button" role="menuitem" onClick={() => deleteObservation(item.id)}>Elimina misura</button>
                                        </PatientSheetMenu></td>
                                    </tr>;
                                })}</tbody></table>
                                <div className={`${styles.controls} mt-3`}><button {...tooltipProps('Apre il modulo con questo parametro già scelto')} type="button" disabled={locked} onClick={() => prefillGroup(group.code, group.unitCode)}>Registra nuova misura</button>{group.items.length > 5 && <button {...tooltipProps('Alterna tra le ultime cinque misure e tutte quelle del parametro')} type="button" onClick={() => toggleGroup(setFullGroups, group.key)}>{isFull ? 'Ultime 5' : `Tutte (${group.items.length})`}</button>}</div>
                            </>}
                        </section>;
                    })}
                </aside>
            </div>}
            </div>
        </div>
    );
    return <CollapsibleSection id="parametri" title="Parametri" icon={Activity} count={count} defaultOpen={formOpen}
        headerAction={newButton} surfaceClassName={surfaceClassName} keepMounted>
        {content}
    </CollapsibleSection>;
}
