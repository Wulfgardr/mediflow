'use client';

import { useDeferredValue, useMemo, useRef, useState, type Dispatch } from 'react';
import Link from 'next/link';
import { matchClinicalEntry, mentionsLexiconDiagnosis } from '@/lib/clinical-entry-matcher';
import { loadClinicalEntryDiagnoses, useClinicalEntryCatalog } from '@/lib/entry-surface/catalog-index-store';
import { ITEM_DESTINATION, ITEM_TAG, itemCode, projectChips, type DraftItemsAction, type DraftItemsState, type ExistingRecords, type SurfaceChip, type SurfaceItem } from '@/lib/entry-surface/draft-items';
import { formatItalianCalendarDate, type DraftVaccination } from '@/lib/vaccination-line';
import { InlineFinder, type FinderRequest } from './inline-finder';
import { ADD_KINDS, FINDER_TITLE, FINDER_TOOLTIP, type FinderKind } from './finder-kinds';
import { RecognizedChips } from './recognized-chips';
import { RecordToolbar } from '@/components/record-toolbar';
import styles from './entry-surface.module.css';
import { tooltipProps } from '@/lib/ui/tooltip';

function localDay() {
    const now = new Date();
    return new Date(now.getTime() - now.getTimezoneOffset() * 60_000).toISOString().slice(0, 10);
}

export function itemDetail(item: SurfaceItem): string {
    switch (item.kind) {
        case 'therapy': return [item.drugName, item.packaging, item.dosage, item.reported ? 'Inizio non noto' : null].filter(Boolean).join(' · ');
        case 'exemption': return `dal ${new Date(item.startDate + 'T00:00:00').toLocaleDateString('it-IT')}`;
        case 'prosthetic': return 'bozza di prescrizione';
        case 'diagnosis': return item.description;
    }
}

export function useSurfaceChips(text: string, state: DraftItemsState, existing: ExistingRecords) {
    const catalogState = useClinicalEntryCatalog();
    const catalog = catalogState.status === 'ready' ? catalogState.catalog : undefined;
    const deferredText = useDeferredValue(text);
    const diagnoses = catalogState.status === 'ready' ? catalogState.diagnoses : 'idle';
    const needsDiagnoses = useMemo(() => catalog && diagnoses === 'idle' && mentionsLexiconDiagnosis(deferredText), [catalog, diagnoses, deferredText]);
    if (needsDiagnoses) loadClinicalEntryDiagnoses();
    const matches = useMemo(() => catalog && matchClinicalEntry(deferredText, catalog.index), [catalog, deferredText]);
    const chips = useMemo(() => matches ? projectChips(deferredText, matches, state, existing) : [], [matches, deferredText, state, existing]);
    return { status: catalogState.status, catalog, chips, diagnoses };
}

function VaccinationOutcome({ vaccine, followUpDate }: Pick<DraftVaccination, 'vaccine' | 'followUpDate'>) {
    const [kind, outcome] = followUpDate ? ['Richiamo', `→ Oggi · dal ${formatItalianCalendarDate(followUpDate)}`] : ['Vaccinazione', 'Nessun richiamo'];
    return <><b>{kind}</b> · {vaccine}<small>{outcome}</small></>;
}

export function DraftElements({ recognition, state, vaccinations, dispatch, onAddVaccination, patientId, initialFinder }: {
    recognition: ReturnType<typeof useSurfaceChips>;
    state: DraftItemsState;
    vaccinations: readonly DraftVaccination[];
    dispatch: Dispatch<DraftItemsAction>;
    onAddVaccination?: (line: string) => void;
    patientId: string;
    initialFinder?: FinderKind;
}) {
    const { catalog, chips, status, diagnoses } = recognition;
    const [finder, setFinder] = useState<FinderRequest | null>(initialFinder ? { kind: initialFinder, query: '' } : null);
    const trigger = useRef<HTMLElement | null>(null);
    const open = (request: FinderRequest) => {
        trigger.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
        setFinder(request);
    };
    const close = () => {
        setFinder(null);
        requestAnimationFrame(() => trigger.current?.isConnected ? trigger.current.focus() : undefined);
    };
    const activate = (chip: SurfaceChip) => {
        const candidate = chip.candidates[0];
        if (chip.action === 'add-diagnosis' && catalog?.diagnosisSnapshot) {
            const row = catalog.diagnosis(candidate.code);
            if (row) {
                dispatch({ type: 'accept', item: { id: crypto.randomUUID(), included: true, chip: chip.key, kind: 'diagnosis', label: candidate.label,
                    code: row.code, description: row.title, canonicalUri: row.uri, datasetSnapshotId: catalog.diagnosisSnapshot } });
                return;
            }
        }
        if (chip.action === 'add-exemption' && catalog) {
            const row = catalog.exemption(candidate.code);
            if (row) {
                dispatch({ type: 'accept', item: { id: crypto.randomUUID(), included: true, chip: chip.key, kind: 'exemption', label: row.description,
                    code: row.code, description: row.description, catalogUpdatedAt: row.updatedAt, startDate: localDay() } });
                return;
            }
        }
        if (chip.action === 'find-drug') open({ kind: 'drug', query: candidate.label, chip: chip.key });
        else if (chip.action === 'find-prosthetic') open({ kind: 'prosthetic', query: chip.label, chip: chip.key, candidateIds: chip.candidates.map(item => item.catalogId) });
        else if (chip.action === 'find-diagnosis' || chip.action === 'add-diagnosis') open({ kind: 'diagnosis', query: candidate.label, chip: chip.key });
        else if (chip.action === 'find-exemption' || chip.action === 'add-exemption') open({ kind: 'exemption', query: candidate.code, chip: chip.key });
    };
    const scaleChip = chips.find(chip => chip.action === 'open-scale' && chip.state === 'proposal');

    return <div className={styles.elements}>
        <RecognizedChips chips={chips.filter(chip => chip.action !== 'open-scale')} status={status}
            onActivate={activate} onDismiss={chip => dispatch({ type: 'dismiss', chip: chip.key })} />
        {scaleChip ? <p className={styles.hint}>
            <Link {...tooltipProps('Apre la scala riconosciuta nel testo')} href={`/patients/${patientId}/scales/${encodeURIComponent(scaleChip.candidates[0].code)}`} className="mf-button-text">
                Compila {scaleChip.label} nel registro delle scale</Link>
        </p> : null}
        <RecordToolbar className={styles.addRow} label="Aggiungi">
            <h3 className={styles.sub}>Aggiungi</h3>
            {ADD_KINDS.map(({ kind, label }) => <button {...tooltipProps(FINDER_TOOLTIP[kind])} key={kind} type="button" className={styles.addButton}
                aria-expanded={finder?.kind === kind} aria-label={FINDER_TITLE[kind]} onClick={event => {
                    if (finder?.kind === kind) { close(); return; }
                    trigger.current = event.currentTarget;
                    if (kind === 'diagnosis') loadClinicalEntryDiagnoses();
                    setFinder({ kind, query: '' });
                }}>{label}</button>)}
        </RecordToolbar>
        {finder ? <InlineFinder key={`${finder.kind}:${finder.chip ?? ''}`} request={finder} catalog={catalog} diagnoses={diagnoses}
            onClose={close} onAccept={item => { dispatch({ type: 'accept', item }); close(); }}
            onAddVaccination={line => { onAddVaccination?.(line); close(); }} /> : null}
        <section className={styles.items} aria-labelledby="nella-bozza-titolo">
            <h3 id="nella-bozza-titolo" className={styles.sub}>Nella bozza</h3>
            <ul>
                <li className={styles.itemRow}>
                    <span className={styles.freshDot} aria-hidden="true" />
                    <span><b>Diario</b> · la voce scritta qui sopra<small>→ Diario</small></span>
                </li>
                {state.items.map(item => <li key={item.id} className={styles.itemRow} data-testid="entry-draft-item">
                    <span className={styles.freshDot} aria-hidden="true" />
                    <span><b>{ITEM_TAG[item.kind]}</b> · {item.label} <span className="lume-code">{itemCode(item)}</span>
                        <small>→ {ITEM_DESTINATION[item.kind]} · {itemDetail(item)}</small></span>
                    <button {...tooltipProps('Toglie questo elemento dalla bozza')} type="button" className="mf-button-text" aria-label={`Togli dalla bozza ${item.label}`}
                        onClick={() => dispatch({ type: 'remove', id: item.id })}>Togli</button>
                </li>)}
                {vaccinations.map(item => <li key={item.key} className={styles.itemRow} data-testid="entry-draft-vaccination">
                    <span className={styles.freshDot} aria-hidden="true" />
                    <span><VaccinationOutcome vaccine={item.vaccine} followUpDate={item.followUpDate} /></span>
                </li>)}
            </ul>
        </section>
    </div>;
}

export function ReviewElements({ items, vaccinations, dispatch, assessment }: {
    assessment: boolean;
    items: SurfaceItem[];
    vaccinations: readonly DraftVaccination[];
    dispatch: Dispatch<DraftItemsAction>;
}) {
    if (!items.length && !vaccinations.length) return <p className={styles.hint}>Nessun elemento strutturato: si registra solo la voce di diario.</p>;
    return <ul className={styles.reviewItems} aria-label="Elementi della visita">
        {items.map(item => {
            const { portal } = item;
            return <li key={item.id} data-included={item.included}>
                <label>
                    <input type="checkbox" checked={item.included} onChange={() => dispatch({ type: 'toggle', id: item.id })} />
                    <span><b>{ITEM_TAG[item.kind]}</b> · {item.label} <span className="lume-code">{itemCode(item)}</span>
                        <small>→ {ITEM_DESTINATION[item.kind]} · {itemDetail(item)}</small></span>
                </label>
                {assessment && item.included && <div className={styles.consultation}>
                    <label>Portale<select value={portal?.portale ?? ''} onChange={({ target }) => dispatch({ type: 'portal', id: item.id,
                        portal: target.value === 'FSE' || target.value === 'SGDT' ? { portale: target.value, consultazione: '', riferimento: '' } : undefined })}>
                        <option value="">Nessuno</option><option>FSE</option><option>SGDT</option>
                    </select></label>
                    {portal && <>
                        <label>Data consultazione<input type="date" required value={portal.consultazione}
                            onChange={({ target }) => dispatch({ type: 'portal', id: item.id, portal: { ...portal, consultazione: target.value } })} /></label>
                        <label>Riferimento<input required pattern=".*\S.*" maxLength={180} value={portal.riferimento}
                            onChange={({ target }) => dispatch({ type: 'portal', id: item.id, portal: { ...portal, riferimento: target.value } })} /></label>
                    </>}
                </div>}
            </li>;
        })}
        {vaccinations.map(item => <li key={item.key} data-testid="entry-review-vaccination">
            <div className={styles.readonlyReviewItem}><VaccinationOutcome vaccine={item.vaccine} followUpDate={item.followUpDate} /></div>
        </li>)}
    </ul>;
}
