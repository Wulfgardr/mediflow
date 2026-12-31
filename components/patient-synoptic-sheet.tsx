'use client';

import { Fragment, type ReactNode, type Ref } from 'react';
import { Activity, Heart, Pill, type LucideIcon } from 'lucide-react';
import type { Checkup, Diagnosis, Observation, Therapy } from '@/lib/db';
import { recordDate } from '@/lib/patient-therapy-changes';
import { italianDayInRome } from '@/lib/clinical-date';
import { formatCountLabel } from '@/lib/format-count';
import { UNCERTAIN_NUMBER } from '@/lib/observation-range';
import { projectQuadroMeasures } from '@/lib/patient-quadro';
import PrivacyBlur from './privacy-blur';
import { DrugLabel } from './drug-label';
import { SheetDiaryReadingContext } from './sheet-diary-reading';
import { MeasureTrend, measureSeries } from './measure-trend';
import { InkSectionHeading } from '@/components/ui/ink-state';
import { attestationLabel, therapyLabel } from '@/lib/clinical-attestation';
import { problemSummaryKey, summarySection, therapySummaryKey, type PatientSummary, type SummaryRow, type SummarySectionId } from '@/lib/patient-summary';
import { PatientFiveLines } from './patient-five-lines';
import { SummaryRegister, SummarySourceButtons, useVisitContext, VisitContextSwitch, type SummarySourceOpener, type VisitContext } from './patient-summary-rows';
import register from './clinical-register.module.css';
import reading from './twin-synoptic-sheet.module.css';
import { tooltipProps } from '@/lib/ui/tooltip';

interface QuadroRead<T> {
    data?: T[];
    loading: boolean;
    error: unknown;
}

export interface PatientSynopticSheetProps {
    clinicalSupport?: ReactNode;
    notesContent?: ReactNode;
    problems: QuadroRead<Diagnosis>;
    therapies: QuadroRead<Therapy>;
    therapyChanges?: ReadonlyMap<string, string>;
    diary?: ReactNode;
    diaryTools?: { full: boolean; control: Ref<HTMLButtonElement>; show: () => void; resume: () => void };
    writing?: boolean;
    sources?: ReactNode;
    activity?: ReactNode;
    measures: QuadroRead<Observation>;
    checkups: QuadroRead<Checkup>;
    summary?: PatientSummary;
    openSource?: SummarySourceOpener;
}

function Section<T>({ name, read, count, empty, children, icon: Icon, action, shortName, id }: {
    name: string;
    read: QuadroRead<T>;
    count: string;
    empty: string;
    children: ReactNode;
    icon?: LucideIcon;
    action?: ReactNode;
    shortName?: string;
    id?: string;
}) {
    const failed = read.error !== null && read.error !== undefined;
    const space = count.indexOf(' ');
    const compactCount = Icon && space > 0 ? <>{count.slice(0, space)}<span className={reading.visuallyHidden}>{count.slice(space)}</span></> : count;
    const heading = Icon && shortName ? <>{shortName}<span className={reading.visuallyHidden}>{name.slice(shortName.length)}</span></> : name;
    return <section id={id} aria-label={name}>
        <header className={reading.islandHeader}>
            {Icon ? <span className={reading.islandIcon}><Icon size={16} aria-hidden="true" /></span> : null}
            <InkSectionHeading count={!read.loading && !failed && read.data !== undefined ? compactCount : undefined}>{heading}</InkSectionHeading>
            {action}
        </header>
        {failed ? <p className={register.empty} role="alert">Impossibile leggere {name.toLocaleLowerCase('it-IT')}.</p>
            : read.loading || read.data === undefined ? <p className={register.empty} role="status">Lettura {name.toLocaleLowerCase('it-IT')} in corso…</p>
                : read.data.length === 0 ? <p className={register.empty}>{empty}</p> : children}
    </section>;
}

function DateCell({ date, prefix = '', missing = null }: { date?: Date | null; prefix?: string; missing?: string | null }) {
    const value = recordDate(date);
    return value ? <time dateTime={value.toISOString()}>{prefix}{italianDayInRome(value)}</time> : missing;
}

const outOfRange = { tone: register.critical, spoken: reading.visuallyHidden };
const rangeSignal: Record<string, { arrow: string; label: string; tone: string | undefined; spoken?: string | undefined } | undefined> = {
    alto: { ...outOfRange, arrow: '↑', label: 'alto' }, basso: { ...outOfRange, arrow: '↓', label: 'basso' },
    'da verificare': { arrow: '', label: UNCERTAIN_NUMBER, tone: register.statusWarning },
};
type SheetPart = 'problemi' | 'terapie' | 'parametri' | 'controlli' | 'allergie' | 'esenzioni' | 'ausili';
const SHEET_LAYOUT: Record<VisitContext, Record<'primo' | 'stabile' | 'contesto', readonly SheetPart[]>> = {
    territorio: { primo: [], stabile: ['problemi', 'terapie', 'esenzioni', 'ausili'], contesto: ['parametri', 'controlli'] },
    urgenza: { primo: ['allergie', 'terapie', 'parametri'], stabile: ['problemi', 'esenzioni', 'ausili'], contesto: ['controlli'] },
};

export function PatientSynopticSheet({ clinicalSupport, notesContent, problems, therapies, therapyChanges, measures, checkups, diary, diaryTools, writing = false, sources, activity, summary, openSource }: PatientSynopticSheetProps) {
    const visitContext = useVisitContext();
    const urgent = visitContext === 'urgenza';
    const rowsOf = (id: SummarySectionId) => summary ? summarySection(summary, id).rows : [];
    const known = rowsOf('da_sapere');
    const rowSources = new Map(known.map(row => [row.key, row.sources.slice(1)]));
    const sourceButtons = (key: string) => {
        const extra = rowSources.get(key);
        return openSource && extra?.length ? <SummarySourceButtons sources={extra} open={openSource} /> : null;
    };
    const summaryRegister = (name: string, rows: readonly SummaryRow[]) => summary && openSource ? <SummaryRegister name={name} rows={rows} open={openSource} /> : null;
    const projected = projectQuadroMeasures(measures.data ?? []);
    const measureRows = urgent ? [...projected].sort((left, right) => Number(Boolean(right.outOfRange)) - Number(Boolean(left.outOfRange))) : projected;
    const overview = Boolean(diary);
    const secondary = `${register.secondaryColumn} ${reading.secondaryColumn}`;
    const parts: Record<SheetPart, ReactNode> = {
        problemi: <Section name="Problemi" id="riepilogo-problemi" icon={overview ? Heart : undefined} action={overview && !writing ? <a href="#clinica" data-tooltip="Apri problemi, diagnosi e note cliniche complete" className={reading.islandAction}>Clinica</a> : undefined} read={problems} count={formatCountLabel(problems.data?.length ?? 0, 'problema', 'problemi')} empty="Nessun problema registrato.">
            <table role="table" className={`${register.table} ${reading.problems}`} aria-label="Problemi">
                <thead role="rowgroup"><tr role="row"><th role="columnheader" scope="col">Descrizione</th><th role="columnheader" scope="col">Codice</th><th role="columnheader" scope="col" className={secondary}>Registrata il</th></tr></thead>
                <tbody role="rowgroup">{problems.data?.map((problem, index) => <tr role="row" key={`${problem.system}-${problem.code}-${index}`}>
                    <td role="cell"><PrivacyBlur>{problem.description}</PrivacyBlur>{problem.attestation && <small>{attestationLabel(problem.attestation)}</small>}{overview ? <small><DateCell date={problem.date} prefix="Registrata il " missing="Data sconosciuta" /></small> : null}{sourceButtons(problemSummaryKey(problem))}</td>
                    <td role="cell" className={`lume-code ${reading.codeColumn}`}><PrivacyBlur>{known.find(row => row.key === problemSummaryKey(problem))?.detail ?? problem.code}</PrivacyBlur></td>
                    <td role="cell" className={secondary}><DateCell date={problem.date} missing="Data sconosciuta" /></td>
                </tr>)}</tbody>
            </table>
        </Section>,
        terapie: <Section name="Terapie attive" id="riepilogo-terapie" icon={overview ? Pill : undefined} action={overview && !writing ? <a href="#terapie" data-tooltip="Apri tutte le terapie o aggiungine una nuova" data-tooltip-shortcut="T" className={reading.islandAction}>Terapie</a> : undefined} read={therapies} count={formatCountLabel(therapies.data?.length ?? 0, 'attiva', 'attive')} empty="Nessuna terapia attiva.">
            <table role="table" className={`${register.table} ${reading.therapies}`} aria-label="Terapie attive">
                <thead role="rowgroup"><tr role="row"><th role="columnheader" scope="col">Nome e dose</th><th role="columnheader" scope="col">Posologia</th><th role="columnheader" scope="col" className={secondary}>ATC</th></tr></thead>
                <tbody role="rowgroup">{therapies.data?.map(therapy => {
                    const change = therapyChanges?.get(therapy.id);
                    return <tr role="row" key={therapy.id} data-changed={change ? 'true' : undefined}>
                        <td role="cell">{overview ? <DrugLabel name={therapy.drugName} /> : <PrivacyBlur>{therapy.drugName}</PrivacyBlur>}{overview && therapy.atc ? <small className="lume-code"><PrivacyBlur>{therapy.atc}</PrivacyBlur></small> : null}{sourceButtons(therapySummaryKey(therapy.id))}</td>
                        <td role="cell"><PrivacyBlur>{therapy.dosage}</PrivacyBlur>{therapyLabel(therapy) && <small>{therapyLabel(therapy)}</small>}</td>
                        <td role="cell" className={`${secondary} lume-code`}>{therapy.atc ? <PrivacyBlur>{therapy.atc}</PrivacyBlur> : null}</td>
                        {overview && change ? <td role="cell" className={reading.rowStatus}><span className={reading.chipChange}>{change}</span></td> : null}
                    </tr>;
                })}</tbody>
            </table>
        </Section>,
        parametri: <Section name="Parametri recenti" shortName="Parametri" icon={overview ? Activity : undefined} action={overview && !writing ? <a href="#parametri" data-tooltip="Apri lo storico completo dei parametri clinici" className={reading.islandAction}>Andamento</a> : undefined} read={{ ...measures, data: measures.data === undefined ? undefined : measureRows }} count={formatCountLabel(measureRows.length, 'parametro', 'parametri')} empty="Nessuna misura registrata.">
            <table role="table" className={`${register.table} ${reading.measures}`} aria-label="Parametri recenti">
                <thead role="rowgroup"><tr role="row"><th role="columnheader" scope="col">Nome</th><th role="columnheader" scope="col" className={reading.value}>Valore</th><th role="columnheader" scope="col">Data</th><th role="columnheader" scope="col" className={secondary}>Variazione</th></tr></thead>
                <tbody role="rowgroup">{measureRows.map(measure => {
                    const series = overview ? measureSeries(measures.data ?? [], measure.id) : [];
                    const hasTrend = series.filter(point => point.value !== null).length > 1;
                    const signal = rangeSignal[String(measure.outOfRange)];
                    return <tr role="row" key={measure.id} data-trend={hasTrend ? 'true' : undefined}>
                    <td role="cell"><PrivacyBlur>{measure.display}</PrivacyBlur></td>
                    <td role="cell" className={`${reading.value} ${signal?.tone ?? ''}`}>
                        <PrivacyBlur>
                            {overview && signal ? <span aria-hidden="true" className={reading.rangeArrow}>{signal.arrow}</span> : null}
                            {measure.valueLabel}{signal ? <span className={overview ? signal.spoken : undefined}>{` · ${signal.label}`}</span> : null}
                            {overview && measure.delta ? <small>{measure.delta}</small> : null}
                        </PrivacyBlur>
                    </td>
                    <td role="cell"><DateCell date={measure.date} /></td><td role="cell" className={secondary}>{measure.delta ? <PrivacyBlur>{measure.delta}</PrivacyBlur> : null}</td>
                    {hasTrend ? <td role="presentation" className={reading.trendCell}><PrivacyBlur className="block"><MeasureTrend series={series} critical={signal?.tone === register.critical} /></PrivacyBlur></td> : null}
                </tr>;
                })}</tbody>
            </table>
        </Section>,
        controlli: <Section name="Controlli aperti" read={checkups} count={formatCountLabel(checkups.data?.length ?? 0, 'aperto', 'aperti')} empty="Nessun controllo aperto.">
            <table className={`${register.table} ${reading.checkups}`} aria-label="Controlli aperti">
                <thead><tr><th scope="col">Nome</th><th scope="col">Scadenza</th></tr></thead>
                <tbody>{checkups.data?.map(checkup => <tr key={checkup.id}><td><PrivacyBlur>{checkup.title}</PrivacyBlur></td><td><DateCell date={checkup.date} /></td></tr>)}</tbody>
            </table>
        </Section>,
        allergie: summaryRegister('Allergie', [...known.filter(row => row.kind === 'allergy'), ...rowsOf('mancanti').filter(row => row.key === 'missing:allergies')]),
        esenzioni: summaryRegister('Esenzioni', known.filter(row => row.kind === 'exemption')),
        ausili: summaryRegister('Ausili', known.filter(row => row.kind === 'prosthetic')),
    };
    const layout = SHEET_LAYOUT[visitContext];
    const place = (zone: keyof typeof layout) => layout[zone].map(part => <Fragment key={part}>{parts[part]}</Fragment>);
    const first = layout.primo.length ? <section aria-labelledby="riepilogo-urgenza" className={reading.urgent}><h2 id="riepilogo-urgenza" className={reading.zoneTitle}>In primo piano</h2>{place('primo')}</section> : null;
    const context = place('contesto');
    const lines = openSource ? <div className={reading.lines}><PatientFiveLines summary={summary} open={openSource} /></div> : null;
    const contextSwitch = <VisitContextSwitch value={visitContext} />;
    const stableWithNotes = <>{place('stabile')}{notesContent ? <div className={reading.notes}>{notesContent}</div> : null}</>;
    return <section id="quadro" aria-label="Riepilogo clinico" className={`${register.register} ${reading.sheet}`} data-overview={overview ? 'true' : undefined} data-writing={writing ? 'true' : undefined} data-full-diary={diaryTools?.full ? 'true' : undefined}>
        {overview ? <div className={reading.overview}>
            <nav aria-label="Nel riepilogo" className={reading.overviewIndex}>
                <a {...tooltipProps('Porta a ciò che è cambiato dall’ultima visita')} href="#riepilogo-cambiato">Cambiato</a>
                <a {...tooltipProps('Porta alle terapie attive')} href="#riepilogo-terapie">Terapie</a>
                <a {...tooltipProps('Porta ai problemi aperti')} href="#riepilogo-problemi">Problemi</a>
                <a {...tooltipProps('Porta a parametri e controlli')} href="#riepilogo-contesto">Contesto</a>
            </nav>
            <section aria-labelledby="riepilogo-cambiato" data-record-tray="cambiato" className={reading.middle}>
                <h2 id="riepilogo-cambiato" className={reading.zoneTitle}>Cambiato<span className={reading.visuallyHidden}> dall’ultima visita</span></h2>
                <div className={reading.activity}>{activity}</div>
                {diaryTools ? <div className={reading.diaryTools} data-reading={diaryTools.full}>
                    <button ref={diaryTools.control} type="button" aria-controls="diario"
                        data-tooltip={diaryTools.full ? undefined : 'Espandi tutte le voci del diario clinico'}
                        aria-label={diaryTools.full ? 'Torna alla bozza dal diario' : undefined}
                        onClick={diaryTools.full ? diaryTools.resume : diaryTools.show}>
                        {diaryTools.full ? 'Torna alla bozza' : 'Tutto il diario'}
                    </button>
                </div> : null}
                <SheetDiaryReadingContext.Provider value={!writing}>{diary}</SheetDiaryReadingContext.Provider>
            </section>
            <div className={reading.side}>
                <div className={reading.linesFirst}>{lines}</div>
                <section aria-labelledby="riepilogo-stabile" data-record-tray="stabile" className={reading.stable}>
                    {contextSwitch}
                    <h2 id="riepilogo-stabile" className={reading.zoneTitle}>Stabile</h2>
                    {first}{stableWithNotes}
                </section>
                <aside aria-labelledby="riepilogo-contesto" data-record-tray="contesto" className={reading.context}>
                    <h2 id="riepilogo-contesto" className={reading.zoneTitle}>Contesto</h2>
                    {clinicalSupport ? <div className={reading.support}>{clinicalSupport}</div> : null}
                    <div className={reading.linesInContext}>{lines}</div>
                    <div className={reading.contextRows}>{context}{writing ? null : sources}</div>
                </aside>
            </div>
        </div> : <>{contextSwitch}{lines}{first}{stableWithNotes}{context}</>}
    </section>;
}
