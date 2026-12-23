'use client';

import { useDeferredValue, useId, useState, type KeyboardEvent, type ReactNode } from 'react';
import { v4 as uuidv4 } from 'uuid';
import type { AifaDrug } from '@/lib/db';
import { useLiveQueryState } from '@/lib/live-query';
import { clinicalWords } from '@/lib/clinical-entry-index';
import { ICD11_ITALIAN_LEXICON } from '@/lib/reference-data/icd11-italian-lexicon';
import type { DiagnosesIndexStatus } from '@/lib/entry-surface/catalog-index-store';
import type { ClinicalEntryCatalog } from '@/lib/entry-surface/catalog-payload';
import type { CheckupItem, SurfaceItem } from '@/lib/entry-surface/draft-items';
import { formatVaccinationLine, parseIsoCalendarDate, vaccinationCheckupTitle, VACCINE_CHOICES } from '@/lib/vaccination-line';
import { FINDER_TITLE, type FinderKind } from './finder-kinds';
import styles from './entry-surface.module.css';
import { tooltipProps } from '@/lib/ui/tooltip';

export type FinderRequest = { kind: FinderKind; query: string; chip?: string; candidateIds?: string[] };

const normalized = (value: string) => clinicalWords(value).map(token => token.word).join(' ');
const labels = new WeakMap<object, string>();
function matches(row: { code: string; description: string }, needle: string) {
    if (!needle) return true;
    let label = labels.get(row);
    if (!label) {
        label = normalized(row.code) + '\n' + normalized(row.description);
        labels.set(row, label);
    }
    return label.includes(needle);
}
const today = () => {
    const now = new Date();
    return new Date(now.getTime() - now.getTimezoneOffset() * 60_000).toISOString().slice(0, 10);
};

type Choice = { key: string; title: ReactNode; detail: string; pick: () => void };

function Results({ choices, empty, label }: { choices: Choice[]; empty: string; label: string }) {
    return choices.length ? <ul className={styles.results} aria-label={label}>
        {choices.map(choice => <li key={choice.key}>
            <button {...tooltipProps('Sceglie questo risultato')} type="button" className={styles.result} onClick={choice.pick}>
                <b>{choice.title}</b><span className="lume-code">{choice.detail}</span>
            </button>
        </li>)}
    </ul> : <p className={styles.hint} role="status">{empty}</p>;
}

function SearchField({ value, onChange, label }: { value: string; onChange: (value: string) => void; label: string }) {
    const id = useId();
    return <label className={styles.field} htmlFor={id}>
        <span>{label}</span>
        <input id={id} type="search" autoFocus value={value} autoComplete="off" onChange={event => onChange(event.target.value)} />
    </label>;
}

function DrugSearch({ query, onPick }: { query: string; onPick: (drug: AifaDrug) => void }) {
    const deferred = useDeferredValue(query.trim());
    const read = useLiveQueryState<AifaDrug[], AifaDrug[]>(async () => {
        if (deferred.length < 2) return [];
        const response = await fetch(`/api/drugs?q=${encodeURIComponent(deferred)}&limit=20`, { credentials: 'same-origin' });
        if (!response.ok) throw new Error('Ricerca farmaci non riuscita.');
        return response.json() as Promise<AifaDrug[]>;
    }, [deferred], [], []);
    if (read.error) return <p className={styles.hint} role="alert">Ricerca nel catalogo dei farmaci non riuscita.</p>;
    if (read.loading && !(read.data ?? []).length) return <p className={styles.hint} role="status">Ricerca nel catalogo dei farmaci…</p>;
    return <Results label="Confezioni nel catalogo" empty={deferred.length < 2 ? 'Scrivi almeno due lettere.' : `Nessuna confezione per «${deferred}».`}
        choices={(read.data ?? []).map(drug => ({ key: drug.aic, title: drug.name, pick: () => onPick(drug),
            detail: [drug.packaging, drug.atc ? `ATC ${drug.atc}` : undefined, `AIC ${drug.aic}`].filter(Boolean).join(' · ') }))} />;
}

export function InlineFinder({ request, catalog, diagnoses, onAccept, onAddVaccination, onClose }: {
    request: FinderRequest;
    catalog: ClinicalEntryCatalog | undefined;
    diagnoses: DiagnosesIndexStatus;
    onAccept: (item: SurfaceItem) => void;
    onAddVaccination?: (line: string, checkup?: CheckupItem) => void;
    onClose: () => void;
}) {
    const [query, setQuery] = useState(request.query);
    const [drug, setDrug] = useState<AifaDrug | null>(null);
    const [reported, setReported] = useState(false);
    const [dosage, setDosage] = useState('');
    const [exemption, setExemption] = useState<{ code: string; description: string; updatedAt: string | null } | null>(null);
    const [startDate, setStartDate] = useState(today);
    const [device, setDevice] = useState<{ id: string; code: string; description: string } | null>(null);
    const [reason, setReason] = useState('');
    const [vaccineChoice, setVaccineChoice] = useState('');
    const [customVaccine, setCustomVaccine] = useState('');
    const [dose, setDose] = useState('');
    const [lot, setLot] = useState('');
    const [site, setSite] = useState('');
    const [followUpDate, setFollowUpDate] = useState('');
    const [error, setError] = useState('');
    const titleId = useId();
    const needle = normalized(query);
    const base = { id: uuidv4(), included: true, ...(request.chip ? { chip: request.chip } : {}) };
    const onKeyDown = (event: KeyboardEvent<HTMLElement>) => {
        if (event.key === 'Escape') { event.stopPropagation(); event.preventDefault(); onClose(); }
    };

    let body: ReactNode;
    if (request.kind === 'vaccination') {
        const submitVaccination = () => {
            const vaccine = (vaccineChoice === '__altro__' ? customVaccine : vaccineChoice).trim();
            if (!vaccine) { setError('Scegli o scrivi il vaccino.'); return; }
            if (followUpDate && !parseIsoCalendarDate(followUpDate)) { setError('Data del richiamo non valida.'); return; }
            const trimmedDose = dose.trim();
            const trimmedLot = lot.trim();
            const trimmedSite = site.trim();
            try {
                const line = formatVaccinationLine({
                    vaccine,
                    ...(trimmedDose ? { dose: trimmedDose } : {}),
                    ...(trimmedLot ? { lot: trimmedLot } : {}),
                    ...(trimmedSite ? { site: trimmedSite } : {}),
                    ...(followUpDate ? { followUpDate } : {}),
                });
                const checkup: CheckupItem | undefined = followUpDate
                    ? { ...base, kind: 'checkup', label: vaccinationCheckupTitle(vaccine), title: vaccinationCheckupTitle(vaccine),
                        followUpDate, ...(trimmedDose ? { dose: trimmedDose } : {}) }
                    : undefined;
                onAddVaccination?.(line, checkup);
            } catch (cause) {
                setError(cause instanceof Error ? 'Non usare il punto e virgola nei campi della vaccinazione.' : 'Controlla i campi della vaccinazione.');
            }
        };
        body = <>
            <label className={styles.field}><span>Vaccino</span>
                <select value={vaccineChoice} autoFocus onChange={event => { setVaccineChoice(event.target.value); setError(''); }}>
                    <option value="">Scegli il vaccino</option>
                    {VACCINE_CHOICES.map(name => <option key={name} value={name}>{name}</option>)}
                    <option value="__altro__">Altro</option>
                </select>
            </label>
            {vaccineChoice === '__altro__' ? <label className={styles.field}><span>Nome del vaccino</span>
                <input type="text" value={customVaccine} required aria-required="true" onChange={event => { setCustomVaccine(event.target.value); setError(''); }} /></label> : null}
            <div className={styles.fieldGrid}>
                <label className={styles.field}><span>Dose</span>
                    <input type="text" value={dose} onChange={event => { setDose(event.target.value); setError(''); }} /></label>
                <label className={styles.field}><span>Lotto</span>
                    <input type="text" value={lot} onChange={event => { setLot(event.target.value); setError(''); }} /></label>
                <label className={styles.field}><span>Sede</span>
                    <input type="text" value={site} onChange={event => { setSite(event.target.value); setError(''); }} /></label>
                <label className={styles.field}><span>Richiamo dal</span>
                    <input type="date" value={followUpDate} onChange={event => { setFollowUpDate(event.target.value); setError(''); }} /></label>
            </div>
            <div className={styles.finderActions}>
                <button {...tooltipProps('Scrive la riga nel diario e aggiunge il richiamo se scelto')} type="button" className="mf-button-secondary" onClick={submitVaccination}>Aggiungi alla bozza</button>
            </div>
        </>;
    } else if (!catalog || (request.kind === 'diagnosis' && (diagnoses === 'idle' || diagnoses === 'loading'))) {
        body = <p className={styles.hint} role="status">Lettura dei cataloghi locali…</p>;
    } else if (request.kind === 'diagnosis') {
        const snapshot = catalog.diagnosisSnapshot;
        const choices = snapshot ? ICD11_ITALIAN_LEXICON.flatMap(([code, , label, ...aliases]) => {
            const row = catalog.diagnosis(code);
            if (!row || ![code, label, ...aliases].some(field => normalized(field).includes(needle))) return [];
            return [{ key: code, title: label, detail: `ICD-11 ${code} · WHO: ${row.title}`,
                pick: () => onAccept({ ...base, kind: 'diagnosis', label, code, description: row.title, canonicalUri: row.uri, datasetSnapshotId: snapshot }) }];
        }).slice(0, 12) : [];
        body = <>
            <SearchField label="Cerca per nome o codice" value={query} onChange={setQuery} />
            <Results label="Diagnosi nel catalogo" choices={choices}
                empty={snapshot ? `Nessuna diagnosi del lessico italiano per «${query}».` : 'Catalogo ICD-11 non disponibile.'} />
        </>;
    } else if (request.kind === 'exemption') {
        if (exemption) body = <>
            <p className={styles.chosen}><b>{exemption.description}</b> <span className="lume-code">{exemption.code}</span></p>
            <label className={styles.field}><span>Data di inizio</span>
                <input type="date" value={startDate} required onChange={event => setStartDate(event.target.value)} /></label>
            <div className={styles.finderActions}>
                <button {...tooltipProps('Torna ai risultati della ricerca')} type="button" className="mf-button-text" onClick={() => setExemption(null)}>Cambia scelta</button>
                <button {...tooltipProps('Aggiunge l’esenzione alla bozza')} type="button" className="mf-button-secondary" onClick={() => {
                    if (!/^\d{4}-\d{2}-\d{2}$/u.test(startDate)) { setError('Indica la data di inizio.'); return; }
                    onAccept({ ...base, kind: 'exemption', label: exemption.description, code: exemption.code, description: exemption.description,
                        catalogUpdatedAt: exemption.updatedAt, startDate });
                }}>Aggiungi alla bozza</button>
            </div>
        </>;
        else {
            const choices = catalog.payload.exemptions.filter(row => matches(row, needle)).slice(0, 12)
                .map(row => ({ key: row.code, title: row.description, detail: row.code, pick: () => setExemption(row) }));
            body = <>
                <SearchField label="Cerca per codice o descrizione" value={query} onChange={setQuery} />
                <Results label="Esenzioni nel catalogo" choices={choices}
                    empty={catalog.payload.exemptions.length ? `Nessuna esenzione per «${query}».` : 'Catalogo delle esenzioni non importato.'} />
            </>;
        }
    } else if (request.kind === 'prosthetic') {
        if (device) body = <>
            <p className={styles.chosen}><b>{device.description}</b> <span className="lume-code">{device.code}</span></p>
            <label className={styles.field}><span>Motivazione clinica (obbligatoria)</span>
                <textarea rows={2} value={reason} required aria-required="true" onChange={event => setReason(event.target.value)} /></label>
            <p className={styles.hint}>Si registra come bozza di prescrizione.</p>
            <div className={styles.finderActions}>
                <button {...tooltipProps('Torna ai risultati della ricerca')} type="button" className="mf-button-text" onClick={() => setDevice(null)}>Cambia scelta</button>
                <button {...tooltipProps('Aggiunge l’ausilio alla bozza')} type="button" className="mf-button-secondary" onClick={() => {
                    if (!reason.trim()) { setError('Scrivi la motivazione clinica.'); return; }
                    onAccept({ ...base, kind: 'prosthetic', label: device.description, code: device.code, catalogDescription: device.description,
                        selection: { entryId: device.id, revision: catalog.payload.prostheticsRevision }, clinicalReason: reason.trim() });
                }}>Aggiungi alla bozza</button>
            </div>
        </>;
        else {
            const allowed = request.candidateIds ? new Set(request.candidateIds) : null;
            const choices = catalog.payload.prosthetics.filter(row => allowed ? allowed.has(row.id) : matches(row, needle))
                .slice(0, 20).map(row => ({ key: row.id, title: row.description, detail: `${row.codeSystem} ${row.code}`, pick: () => setDevice(row) }));
            body = <>
                {allowed ? null : <SearchField label="Cerca nel nomenclatore" value={query} onChange={setQuery} />}
                <Results label="Voci del nomenclatore" choices={choices}
                    empty={catalog.payload.prosthetics.length ? `Nessuna voce per «${query}».` : 'Nomenclatore dei presidi non importato.'} />
            </>;
        }
    } else if (drug) {
        const meta = catalog.payload.drugCatalog;
        body = <>
            <p className={styles.chosen}><b>{drug.name}</b> <span className="lume-code">{[drug.packaging, drug.atc ? `ATC ${drug.atc}` : undefined, `AIC ${drug.aic}`].filter(Boolean).join(' · ')}</span></p>
            <label><input type="checkbox" checked={reported} onChange={event => setReported(event.target.checked)} /> Già assunta secondo il paziente, inizio non noto</label>
            <label className={styles.field}><span>Posologia (obbligatoria)</span>
                <input type="text" value={dosage} required aria-required="true" onChange={event => setDosage(event.target.value)} /></label>
            <div className={styles.finderActions}>
                <button {...tooltipProps('Torna ai risultati della ricerca')} type="button" className="mf-button-text" onClick={() => { setReported(false); setDrug(null); }}>Cambia scelta</button>
                <button {...tooltipProps('Aggiunge la terapia alla bozza')} type="button" className="mf-button-secondary" onClick={() => {
                    if (!meta) { setError('Catalogo dei farmaci non verificato: la terapia non può entrare nella bozza.'); return; }
                    if (!dosage.trim()) { setError('Scrivi la posologia.'); return; }
                    onAccept({ ...base, kind: 'therapy', reported, label: drug.activePrinciple || drug.name, aic: drug.aic, drugName: drug.name,
                        ...(drug.atc ? { atc: drug.atc } : {}), ...(drug.packaging ? { packaging: drug.packaging } : {}),
                        catalogVersion: meta.version, catalogSha256: meta.sha256, dosage: dosage.trim() });
                }}>Aggiungi alla bozza</button>
            </div>
        </>;
    } else body = <>
        <SearchField label="Cerca per nome, principio attivo o ATC" value={query} onChange={setQuery} />
        <DrugSearch query={query} onPick={value => { setDrug(value); setError(''); }} />
    </>;

    return <section className={styles.finder} aria-labelledby={titleId} onKeyDown={onKeyDown} data-testid="entry-finder">
        <header>
            <h3 id={titleId}>{FINDER_TITLE[request.kind]}</h3>
            <button {...tooltipProps('Chiude la ricerca', 'Esc')} type="button" className="mf-button-text" onClick={onClose}>Chiudi</button>
        </header>
        {body}
        {error ? <p className={styles.error} role="alert">{error}</p> : null}
    </section>;
}
