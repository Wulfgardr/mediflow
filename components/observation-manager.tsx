'use client';

import { DisclosureControl } from '@/components/disclosure';
import PrivacyBlur from '@/components/privacy-blur';
import { usePrivacyOptional } from '@/components/privacy-provider';
import styles from './clinical-register.module.css';
import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { Observation } from '@/lib/db';
import { Button } from '@/components/ui/button';
import { ChoiceField } from '@/components/choice-field';
import { ViewState } from '@/components/ui/view-state';
import { PatientSheetMenu } from '@/components/patient-sheet-menu';
import surface from '@/components/record-surface.module.css';
import { CollapsibleSection } from '@/components/kree8/collapsible-section';
import { formatCountLabel } from '@/lib/format-count';
import { v4 as uuidv4 } from 'uuid';
import { Activity, Minus, MoreHorizontal, Plus, TrendingDown, TrendingUp } from 'lucide-react';
import { ApiConflictError, db } from '@/lib/db';
import { notifyDbChange } from '@/lib/live-query';
import { formatMeasureValue, formatUnitForDisplay, searchStaticTerminology } from '@/lib/terminology';
import { classifyObservationRange, formatReferenceRange } from '@/lib/observation-range';
import { observationSeriesKey, projectQuadroMeasures } from '@/lib/patient-quadro';
import {
    applyObservationPrefill,
    type ObservationPrefill,
    type ServicePrescriptionItemLink,
} from '@/lib/observation-prefill';
import { useToast } from '@/components/ui/toast-provider';
import { useConfirm } from '@/components/ui/confirm-dialog';
import { useRuntimeTwinPendingForm } from '@/components/runtime-twin-design';
import { tooltipProps } from '@/lib/ui/tooltip';

function toLocalDateTimeInput(date: Date): string {
    const offsetMs = date.getTimezoneOffset() * 60_000;
    return new Date(date.getTime() - offsetMs).toISOString().slice(0, 16);
}

const DEFAULT_OBSERVATION_CODE = '8480-6';
const DEFAULT_OBSERVATION_UNIT = 'mm[Hg]';

/*
 * Observation.value e tipizzato number | string (lib/db.ts): import/API
 * possono scrivere stringhe (es. "120/80", "positivo"). Coerciamo una sola volta
 * al numero per i calcoli (delta, sparkline). Se non e un numero finito, niente
 * trend. La classificazione fuori-range usa il range per-record (refLow/refHigh)
 * via lib/observation-range (sorgente unica di verita), mai range inventati.
 */
function toNumeric(value: number | string): number | null {
    const n = typeof value === 'number' ? value : Number(value);
    return Number.isFinite(n) ? n : null;
}


function Sparkline({ values }: { values: number[] }) {
    if (values.length < 2) return null;
    const width = 56;
    const height = 18;
    const pad = 2;
    const min = Math.min(...values);
    const max = Math.max(...values);
    const span = max - min || 1;
    const points = values
        .map((value, index) => {
            const x = pad + (index / (values.length - 1)) * (width - pad * 2);
            const y = height - pad - ((value - min) / span) * (height - pad * 2);
            return `${x.toFixed(1)},${y.toFixed(1)}`;
        })
        .join(' ');
    return (
        <svg
            width={width}
            height={height}
            viewBox={`0 0 ${width} ${height}`}
            aria-hidden="true"
            className="text-[color:var(--lume-ink-muted)]"
        >
            <polyline
                points={points}
                fill="none"
                stroke="currentColor"
                strokeWidth="1.5"
                strokeLinejoin="round"
                strokeLinecap="round"
                vectorEffect="non-scaling-stroke"
            />
        </svg>
    );
}

export type { ObservationPrefill } from '@/lib/observation-prefill';

export default function ObservationManager({
    records, observationsLoading, observationsError, refresh,
    patientId,
    embedded = false,
    prefill,
    surfaceClassName = '',
}: {
    records: Observation[] | undefined;
    observationsLoading: boolean;
    observationsError: unknown;
    refresh: () => void;
    patientId: string;
    embedded?: boolean;
    prefill?: ObservationPrefill;
    surfaceClassName?: string;
}) {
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
    const [servicePrescriptionItemId, setServicePrescriptionItemId] = useState<string | undefined>();
    const [servicePrescriptionItem, setServicePrescriptionItem] = useState<ServicePrescriptionItemLink | undefined>();
    const [isSaving, setIsSaving] = useState(false);
    const [valueError, setValueError] = useState<string | null>(null);
    const initialObservedAt = useRef(observedAt);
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
        value.trim()
        || notes.trim()
        || refLow.trim()
        || refHigh.trim()
        || code !== DEFAULT_OBSERVATION_CODE
        || unitCode !== DEFAULT_OBSERVATION_UNIT
        || observedAt !== initialObservedAt.current
        || servicePrescriptionItemId
        || servicePrescriptionItem,
    );
    useRuntimeTwinPendingForm(formOpen || hasPendingObservation);

    useEffect(() => {
        if (!prefill) return;
        const applied = applyObservationPrefill(prefill, loincOptions);
        setCode(applied.code);
        setUnitCode(applied.unitCode);
        setServicePrescriptionItemId(applied.servicePrescriptionItemId);
        setServicePrescriptionItem(applied.servicePrescriptionItem);
        setFormOpen(true);
        setFormFocusRequest(request => request + 1);
    }, [loincOptions, prefill]);

    const toggleGroup = (seriesKey: string) =>
        setOpenGroups((prev) => {
            const next = new Set(prev);
            if (next.has(seriesKey)) next.delete(seriesKey);
            else next.add(seriesKey);
            return next;
        });
    const toggleFull = (seriesKey: string) =>
        setFullGroups((prev) => {
            const next = new Set(prev);
            if (next.has(seriesKey)) next.delete(seriesKey);
            else next.add(seriesKey);
            return next;
        });
    /* Precompila il form con questo analita e porta il focus al primo campo. */
    const prefillGroup = (analyteCode: string, unit: string) => {
        setCode(analyteCode);
        if (unit) setUnitCode(unit);
        setFormOpen(true);
        setFormFocusRequest(request => request + 1);
    };

    /* Etichetta italiana per un analita, con fallback al display grezzo
       (regge sia i record storici in inglese sia quelli nuovi). */
    const italianLoincLabel = (analyteCode: string, fallback: string) =>
        loincOptions.find((item) => item.code === analyteCode)?.displayIt ?? fallback;

    const observations = useMemo(() => records?.slice()
        .sort((a, b) => new Date(b.observedAt).getTime() - new Date(a.observedAt).getTime()), [records]);

    const groups = useMemo(() => {
        if (!observations) return undefined;
        const bySeries = new Map<string, Observation[]>();
        for (const observation of observations) {
            const key = observationSeriesKey(observation);
            const bucket = bySeries.get(key);
            if (bucket) {
                bucket.push(observation);
            } else {
                bySeries.set(key, [observation]);
            }
        }
        const result = Array.from(bySeries, ([key, items]) => {
            const sorted = [...items].sort(
                (a, b) => new Date(b.observedAt).getTime() - new Date(a.observedAt).getTime(),
            );
            return {
                key,
                regionId: `param-region-${encodeURIComponent(key)}`,
                code: sorted[0].code,
                display: sorted[0].display,
                unitCode: sorted[0].unitCode,
                codeSystem: sorted[0].codeSystem,
                items: sorted,
            };
        });
        result.sort(
            (a, b) => new Date(b.items[0].observedAt).getTime() - new Date(a.items[0].observedAt).getTime(),
        );
        return result;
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
    const byDay = useMemo(() => {
        if (!observations) return undefined;
        const dayKey = (date: Date) =>
            `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
        const byKey = new Map<string, { key: string; date: Date; items: Observation[] }>();
        for (const observation of observations) {
            const date = new Date(observation.observedAt);
            if (Number.isNaN(date.getTime())) continue;
            const key = dayKey(date);
            const bucket = byKey.get(key);
            if (bucket) {
                bucket.items.push(observation);
            } else {
                byKey.set(key, { key, date, items: [observation] });
            }
        }
        return Array.from(byKey.values())
            .map((day) => ({
                ...day,
                items: [...day.items].sort((a, b) => new Date(b.observedAt).getTime() - new Date(a.observedAt).getTime()),
            }))
            .sort((a, b) => b.date.getTime() - a.date.getTime());
    }, [observations]);

    const outOfRangeRows = useMemo(() => onlyOutOfRange && observations
        ? projectQuadroMeasures(observations, { onlyOutOfRange })
        : [], [observations, onlyOutOfRange]);

    function selectView(mode: typeof viewMode) {
        setViewMode(mode);
        setOnlyOutOfRange(false);
    }

    const selectedLoinc = loincOptions.find((item) => item.code === code);

    const saveObservation = async (event: React.FormEvent) => {
        event.preventDefault();
        if (isSaving) return;

        /* Accetta la virgola decimale italiana ("36,5") oltre al punto. */
        const numericValue = Number(value.replace(',', '.').trim());
        const observedDate = new Date(observedAt);
        if (!Number.isFinite(numericValue)) {
            setValueError('Inserisci un valore numerico, ad esempio 36,5');
            return;
        }
        if (Number.isNaN(observedDate.getTime()) || !selectedLoinc) {
            return;
        }
        setValueError(null);

        try {
            setIsSaving(true);
            await db.observations.add({
                id: uuidv4(),
                patientId,
                codeSystem: 'LOINC',
                code: selectedLoinc.code,
                display: selectedLoinc.displayIt ?? selectedLoinc.display,
                unitSystem: 'UCUM',
                unitCode,
                value: numericValue,
                notes: notes.trim() || undefined,
                refLow: refLow.trim() ? refLow.replace(',', '.').trim() : undefined,
                refHigh: refHigh.trim() ? refHigh.replace(',', '.').trim() : undefined,
                observedAt: observedDate,
                source: 'manual',
                createdAt: new Date(),
                servicePrescriptionItemId,
            });

            /* WUL-UIUX Trascrizione referto multi-analita: conservare la
               data del prelievo e riportare il focus sul parametro, cosi la misura
               successiva dello stesso referto mantiene lo stesso timestamp. */
            setValue('');
            setNotes('');
            setRefLow('');
            setRefHigh('');
            setServicePrescriptionItemId(undefined);
            setServicePrescriptionItem(undefined);
            formRef.current?.querySelector<HTMLSelectElement>('select')?.focus();
        } catch (error) {
            console.error('Failed to save observation', error);
            showToast({ tone: 'error', title: 'Salvataggio osservazione fallito' });
        } finally {
            setIsSaving(false);
        }
    };

    const deleteObservation = async (id: string) => {
        const observation = observations?.find((item) => item.id === id);
        if (!observation || typeof observation.version !== 'number') {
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
    const readable = !failed && !observationsLoading && observations !== undefined;
    const count = readable ? formatCountLabel(observations.length, 'misura', 'misure') : undefined;
    const content = (
        <div className={styles.register} data-clinical-register="observations">
            {!embedded && <header className={`${styles.therapyHeading} ${surface.islandHeader}`}>
                <span className={surface.islandIcon} aria-hidden="true"><Activity size={16} /></span>
                <h2>Parametri <span>{count}</span></h2>{newButton}
            </header>}
            <div id={formId} hidden={!formOpen}>
            <form ref={formRef} onSubmit={saveObservation} className={styles.form + " grid grid-cols-1 gap-3 md:grid-cols-2"}>
                {servicePrescriptionItemId && servicePrescriptionItem ? (
                    <div className="md:col-span-2 flex flex-wrap items-center justify-between gap-2">
                        <span className="text-sm text-[color:var(--lume-ink)]">
                            Collegata a: <strong><PrivacyBlur>{servicePrescriptionItem.serviceName}</PrivacyBlur></strong> (prescrizione del {new Date(servicePrescriptionItem.prescriptionDate).toLocaleDateString('it-IT', { day: '2-digit', month: '2-digit' })})
                        </span>
                        <button {...tooltipProps('Scollega la misura dalla prestazione')}
                            type="button"
                            onClick={() => {
                                setServicePrescriptionItemId(undefined);
                                setServicePrescriptionItem(undefined);
                            }}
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

                <label className="space-y-1">
                    <span className="mf-field-label">Valore</span>
                    <input
                        value={value}
                        onChange={(e) => {
                            setValue(e.target.value);
                            if (valueError) setValueError(null);
                        }}
                        placeholder="Es. 120"
                        inputMode="decimal"
                        aria-invalid={valueError ? true : undefined}
                        className="mf-input"
                    />
                    {valueError ? (
                        <span className="block text-xs text-[color:color-mix(in_srgb,var(--lume-signal-critical)_60%,var(--lume-ink))]">{valueError}</span>
                    ) : null}
                </label>

                <ChoiceField label="Unità" value={unitCode} onChange={event => setUnitCode(event.target.value)}
                    description={<span className="lume-code">UCUM {unitCode}</span>}>
                    <option value="">Seleziona unità</option>
                    {ucumOptions.map(item => <option key={item.code} value={item.code}>{item.displayIt ?? item.display}</option>)}
                </ChoiceField>

                <label className="space-y-1">
                    <span className="mf-field-label">Rif. min (opzionale)</span>
                    <input
                        value={refLow}
                        onChange={(e) => setRefLow(e.target.value)}
                        className="mf-input"
                        inputMode="decimal"
                        placeholder="Es. 70"
                    />
                </label>

                <label className="space-y-1">
                    <span className="mf-field-label">Rif. max (opzionale)</span>
                    <input
                        value={refHigh}
                        onChange={(e) => setRefHigh(e.target.value)}
                        className="mf-input"
                        inputMode="decimal"
                        placeholder="Es. 110"
                    />
                </label>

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

                <div className="md:col-span-2 flex flex-wrap justify-end gap-3">
                    <Button {...tooltipProps('Chiude il modulo senza registrare')} variant="secondary" onClick={closeForm} disabled={isSaving}>Annulla</Button>
                    <Button {...tooltipProps('Registra la misura nella scheda')}
                        type="submit"
                        disabled={isSaving || value.trim().length === 0 || !code || !unitCode}
                        className="inline-flex items-center gap-1.5"
                    >
                        <Plus className="w-4 h-4" />
                        {isSaving ? 'Salvataggio...' : 'Registra parametro'}
                    </Button>
                </div>
            </form>
            </div>
            {readable && groups && groups.length > 0 && <div className={styles.toolbar}>
                <div role="group" aria-label="Vista parametri" className={styles.controls}>
                    <button {...tooltipProps('Raggruppa le misure per parametro')} type="button" aria-pressed={!onlyOutOfRange && viewMode === 'parametro'} onClick={() => selectView('parametro')}>Per parametro</button>
                    <button {...tooltipProps('Ordina le misure per data')} type="button" aria-pressed={!onlyOutOfRange && viewMode === 'data'} onClick={() => selectView('data')}>Per data</button>
                    <button {...tooltipProps('Mostra solo le misure fuori dall’intervallo di riferimento')} type="button" aria-pressed={onlyOutOfRange} onClick={() => setOnlyOutOfRange(active => !active)}>Solo fuori intervallo</button>
                </div>
            </div>}
            {failed ? <ViewState state={unavailable ? 'unavailable' : 'error'}
                title={unavailable ? 'La lettura delle misure non è disponibile.' : 'Impossibile leggere le misure.'}
                action={unavailable ? undefined : { label: 'Riprova la lettura', onClick: refresh }} />
            : observationsLoading ? <ViewState state="loading" title="Lettura delle misure in corso…" />
            : groups === undefined ? <ViewState state="unavailable" title="La lettura delle misure non è disponibile." />
            : groups.length === 0 ? <ViewState state="empty" title="Nessuna misura registrata." />
            : onlyOutOfRange ? (
                outOfRangeRows.length === 0 ? <ViewState state="empty" title="Nessuna misura fuori intervallo." /> :
                    <table className={`${styles.table} ${styles.observationDayTable}`}>
                        <thead><tr><th scope="col">Misura</th><th scope="col">Valore</th><th scope="col">Data</th><th scope="col">Variazione</th></tr></thead>
                        <tbody>{outOfRangeRows.map(row => <tr key={row.id}>
                            <td><PrivacyBlur>{row.display}</PrivacyBlur></td>
                            <td className={styles.critical}><PrivacyBlur>{row.valueLabel}<small>{row.outOfRange === 'alto' ? '▲ Alto' : '▼ Basso'}</small></PrivacyBlur></td>
                            <td className={styles.muted}><time>{new Date(row.date).toLocaleDateString('it-IT')}</time></td>
                            <td>{row.delta ? <PrivacyBlur>{row.delta}</PrivacyBlur> : '–'}</td>
                        </tr>)}</tbody>
                    </table>
            )
            : viewMode === 'data' ? (byDay ?? []).map(day => <section key={day.key}>
                <header className={styles.sectionHead}><h3>Misure del {day.date.toLocaleDateString('it-IT', { day: '2-digit', month: 'long', year: 'numeric' })}</h3><span>{day.items.length} misure</span></header>
                <table className={`${styles.table} ${styles.observationDayTable}`}><thead><tr><th>Misura</th><th className={styles.value}>Valore</th><th>Riferimento</th></tr></thead><tbody>
                    {day.items.map(item => { const flag = classifyObservationRange(item.value, item.refLow, item.refHigh); return <tr key={item.id}>
                        <td><PrivacyBlur>{italianLoincLabel(item.code, item.display)}</PrivacyBlur></td>
                        <td className={`${styles.value} ${flag ? styles.critical : ''}`}><PrivacyBlur>{formatMeasureValue(item.value, item.unitCode)}{flag && <small>{flag === 'alto' ? '▲ Alto' : '▼ Basso'}</small>}</PrivacyBlur></td>
                        <td className={styles.muted}><PrivacyBlur>{formatReferenceRange(item.refLow, item.refHigh, item.refText) || '–'}</PrivacyBlur></td>
                    </tr>; })}
                </tbody></table>
            </section>) : <div className={styles.split}>
                <div><table className={`${styles.table} ${styles.observationTable}`}><thead><tr><th>Misura</th><th className={styles.value}>Valore</th><th>Data</th><th className={styles.secondaryColumn}>Variazione</th></tr></thead><tbody>
                    {groups.map(group => {
                        const latest = group.items[0];
                        const previous = group.items.find(item => new Date(item.observedAt).getTime() < new Date(latest.observedAt).getTime());
                        const latestNum = toNumeric(latest.value); const previousNum = previous ? toNumeric(previous.value) : null;
                        const delta = latestNum !== null && previousNum !== null ? latestNum - previousNum : null;
                        const flag = classifyObservationRange(latest.value, latest.refLow, latest.refHigh);
                        return <tr key={group.key} className={openGroups.has(group.key) ? styles.selected : undefined}>
                            <td><DisclosureControl onToggle={() => toggleGroup(group.key)} expanded={openGroups.has(group.key)} controls={group.regionId}>
                                <PrivacyBlur>{italianLoincLabel(group.code, group.display)}</PrivacyBlur>
                            </DisclosureControl></td>
                            <td className={`${styles.value} ${flag ? styles.critical : ''}`}><PrivacyBlur>{formatMeasureValue(latest.value, null)} <span className={styles.muted}>{formatUnitForDisplay(group.unitCode)}</span>{flag && <small>{flag === 'alto' ? '▲ Alto' : '▼ Basso'}</small>}</PrivacyBlur></td>
                            <td className={styles.muted}><time>{new Date(latest.observedAt).toLocaleDateString('it-IT')}</time></td>
                            <td className={styles.secondaryColumn}>{delta === null ? '–' : <PrivacyBlur className="inline-flex items-center gap-1">{delta > 0 ? trendIcon(TrendingUp, 'in aumento') : delta < 0 ? trendIcon(TrendingDown, 'in calo') : trendIcon(Minus, 'stabile')}{delta > 0 ? '+' : ''}{delta.toLocaleString('it-IT')}</PrivacyBlur>}</td>
                        </tr>;
                    })}
                </tbody></table></div>
                <aside className={styles.detail} aria-label="Andamento e storia delle misure">
                    {groups.every(group => !openGroups.has(group.key)) && <p className={styles.empty}>Scegli una misura per leggere l’andamento e le registrazioni precedenti. Puoi confrontare più parametri.</p>}
                    {groups.map(group => {
                        const isOpen = openGroups.has(group.key); const isFull = fullGroups.has(group.key);
                        const label = italianLoincLabel(group.code, group.display);
                        const chartValues = group.items.slice(0,12).reverse().map(item => toNumeric(item.value)).filter((n): n is number => n !== null);
                        const visibleItems = isFull ? group.items : group.items.slice(0,5);
                        return <section key={group.key} id={group.regionId} hidden={!isOpen}>
                            {isOpen && <>
                                <header className={styles.sectionHead}><h3><PrivacyBlur>{label}</PrivacyBlur></h3><span><PrivacyBlur>{formatUnitForDisplay(group.unitCode)}</PrivacyBlur></span></header>
                                <p className={`${styles.muted} lume-code`}><PrivacyBlur>{group.codeSystem} {group.code}</PrivacyBlur></p>
                                <div className={styles.trend}><PrivacyBlur className="block"><Sparkline values={chartValues} /></PrivacyBlur></div>
                                <table className={`${styles.table} ${styles.observationHistory}`}><thead><tr><th>Data</th><th>Valore</th><th aria-label="Azioni" /></tr></thead><tbody>{visibleItems.map(item => {
                                    const flag = classifyObservationRange(item.value, item.refLow, item.refHigh); const range = formatReferenceRange(item.refLow, item.refHigh, item.refText);
                                    const menuLabel = `Azioni misura${isPrivacyMode ? '' : ` ${label}`} del ${new Date(item.observedAt).toLocaleDateString('it-IT')}`;
                                    return <tr key={item.id}><td className={styles.muted}><time dateTime={new Date(item.observedAt).toISOString()}>{new Date(item.observedAt).toLocaleDateString('it-IT')}</time></td>
                                        <td><PrivacyBlur><strong className={flag ? styles.critical : undefined}>{formatMeasureValue(item.value, null)}</strong> <span className={styles.muted}>{formatUnitForDisplay(item.unitCode)}</span>{flag && <span className={styles.critical}> {flag === 'alto' ? '▲ Alto' : '▼ Basso'}</span>}{range && <small>rif {range}</small>}{item.notes && <small>{item.notes}</small>}</PrivacyBlur></td>
                                        <td><PatientSheetMenu label={menuLabel}
                                            trigger={props => <Button {...tooltipProps('Azioni sulla misura')} {...props} variant="icon" aria-label={menuLabel}><MoreHorizontal size={16} aria-hidden /></Button>}>
                                            <button {...tooltipProps('Sposta nel cestino questa misura')} type="button" role="menuitem" onClick={() => deleteObservation(item.id)}>Elimina misura</button>
                                        </PatientSheetMenu></td>
                                    </tr>;
                                })}</tbody></table>
                                <div className={`${styles.controls} mt-3`}><button {...tooltipProps('Apre il modulo con questo parametro già scelto')} type="button" onClick={() => prefillGroup(group.code, group.unitCode)}>Registra nuova misura</button>{group.items.length > 5 && <button {...tooltipProps('Alterna tra le ultime cinque misure e tutte quelle del parametro')} type="button" onClick={() => toggleFull(group.key)}>{isFull ? 'Ultime 5' : `Tutte (${group.items.length})`}</button>}</div>
                            </>}
                        </section>;
                    })}
                </aside>
            </div>}
        </div>
    );
    return embedded ? <CollapsibleSection id="parametri" title="Parametri" icon={Activity} count={count} defaultOpen={formOpen}
        headerAction={newButton} surfaceClassName={surfaceClassName} keepMounted>
        {content}
    </CollapsibleSection> : content;
}
