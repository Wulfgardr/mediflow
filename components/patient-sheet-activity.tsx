'use client';

import type { ClinicalEntry, Observation, Therapy } from '@/lib/db';
import { diaryContactsAfter, diaryTypeLabel, outOfRangeAfter } from '@/lib/patient-sheet-activity';
import { projectTherapyRecordUpdates, type projectVisitReference, recordDate, therapyRecordDate } from '@/lib/patient-therapy-changes';
import { summarySection, therapySummaryKey, type PatientSummary, type SummaryRow } from '@/lib/patient-summary';
import { DerivedRows, SummaryRowDates, type SummarySourceOpener } from './patient-summary-rows';
import { useId, useState, type ReactNode } from 'react';
import { ChevronDown, History } from 'lucide-react';
import PrivacyBlur from './privacy-blur';
import { DrugLabel } from './drug-label';
import { InkSectionHeading } from './ui/ink-state';
import styles from './twin-synoptic-sheet.module.css';

type TherapyUpdate = ReturnType<typeof projectTherapyRecordUpdates>[number];
type VisitReference = ReturnType<typeof projectVisitReference>;

export function SheetDate({ date }: { date: Date }) {
    return <time dateTime={date.toISOString()}>{date.toLocaleDateString('it-IT')}</time>;
}

function DayLabel({ date, now }: { date: Date; now: Date }) {
    const options: Intl.DateTimeFormatOptions = date.getFullYear() === now.getFullYear()
        ? { day: 'numeric', month: 'long' } : { day: 'numeric', month: 'long', year: 'numeric' };
    return <time dateTime={date.toISOString()}>{date.toLocaleDateString('it-IT', options)}</time>;
}

export function therapyChangesSinceVisit(patientId: string, therapies: readonly Therapy[] | undefined, reference: VisitReference | undefined, now: Date) {
    const visit = reference?.latest;
    if (!visit || !therapies) return undefined;
    return new Map(projectTherapyRecordUpdates(patientId, therapies, now)
        .filter(row => row.date > visit.date && row.therapy.status === 'active')
        .map(row => [row.therapy.id, row.label]));
}

function Fact({ label, children }: { label: string; children: ReactNode }) {
    return <div className={styles.fact}><dt>{label}<span className={styles.visuallyHidden}>: </span></dt><dd>{children}</dd></div>;
}

function ChangeRow({ name, detail, status, tone, children }: {
    name: ReactNode; detail?: ReactNode; status?: string; tone?: 'change' | 'critical'; children: ReactNode;
}) {
    return <details className={styles.changeDetails}>
        <summary>
            <span className={styles.changeName}><strong>{name}</strong>{detail ? <span>{detail}</span> : null}</span>
            {status ? <span className={tone === 'critical' ? styles.chipCritical : styles.chipChange}>{status}</span> : null}
            <ChevronDown aria-hidden="true" size={14} />
        </summary>
        <dl className={styles.changeFacts}>{children}</dl>
    </details>;
}

const therapyStateLabels: Record<Therapy['status'], string> = { active: 'Attiva', unverified: 'Da verificare', suspended: 'Sospesa', completed: 'Conclusa' };

function TherapyDetails({ update, entries, openDiary, grouped, started }: {
    update: TherapyUpdate; entries: readonly ClinicalEntry[]; openDiary: (entryId: string) => void; grouped?: boolean; started?: Date | undefined;
}) {
    const { therapy, date, label } = update;
    const start = recordDate(therapy.startDate);
    const end = recordDate(therapy.endDate);
    const sameDay = entries.filter(entry => !entry.deletedAt && recordDate(entry.createdAt)?.toDateString() === date.toDateString());
    const [more, setMore] = useState(false);
    const moreId = `altri-dettagli-${useId().replace(/:/g, '')}`;
    return <ChangeRow name={<DrugLabel name={therapy.drugName} />} {...(started ? { detail: <>inizio <SheetDate date={started} /></> } : {})} status={grouped ? undefined : label}>
        <Fact label="Stato attuale">{therapyStateLabels[therapy.status]}{therapy.status === 'active' && therapy.dosage ? <> · <PrivacyBlur>{therapy.dosage}</PrivacyBlur></> : null}</Fact>
        <Fact label="Prima">Non conservato.</Fact>
        {therapy.motivation ? <Fact label="Nota clinica"><PrivacyBlur>{therapy.motivation}</PrivacyBlur></Fact> : null}
        {sameDay.length ? <Fact label="Stesso giorno"><span className={styles.sameDay}>{sameDay.map(entry => <button key={entry.id} type="button" className={styles.sourceLink}
            aria-label={`Diario del ${date.toLocaleDateString('it-IT')} · ${diaryTypeLabel(entry.type)}`} onClick={() => openDiary(entry.id)}>
            {diaryTypeLabel(entry.type)}
        </button>)}</span></Fact> : null}
        <div className={styles.moreFacts}>
            <button type="button" aria-expanded={more} aria-controls={moreId} onClick={() => setMore(value => !value)}>{more ? 'Meno dettagli' : 'Altri dettagli'}</button>
            <dl id={moreId} hidden={!more}>
                {therapy.status !== 'active' && therapy.dosage ? <Fact label="Posologia registrata"><PrivacyBlur>{therapy.dosage}</PrivacyBlur></Fact> : null}
                {start ? <Fact label="Inizio"><SheetDate date={start} /></Fact> : null}
                {end ? <Fact label="Fine"><SheetDate date={end} /></Fact> : null}
                <Fact label="Nella scheda"><SheetDate date={date} /></Fact>
            </dl>
        </div>
    </ChangeRow>;
}

const statusRank: Record<string, number> = { Sospesa: 0, Conclusa: 1, 'Fuori intervallo': 2, Aggiornata: 3, Avviata: 4, Registrata: 4, 'Valore nuovo': 5, Documenti: 6 };

type ActivityRow = { id: string; date: Date; status: string; tone: 'change' | 'critical' | 'neutral'; content: (grouped: boolean) => ReactNode };

function groupActivity(rows: ActivityRow[]) {
    const days = new Map<string, { date: Date; statuses: Map<string, ActivityRow[]> }>();
    for (const row of rows) {
        const dayKey = row.date.toDateString();
        const day = days.get(dayKey) ?? { date: row.date, statuses: new Map<string, ActivityRow[]>() };
        days.set(dayKey, day);
        const group = day.statuses.get(row.status) ?? [];
        group.push(row);
        day.statuses.set(row.status, group);
    }
    return days;
}

const statusWords: Record<string, string> = {
    Avviata: 'Avviate', Registrata: 'Registrate', Aggiornata: 'Aggiornate', Sospesa: 'Sospese', Conclusa: 'Concluse', 'Valore nuovo': 'Valori nuovi',
};

const outOfRange = 'Fuori intervallo';

function NewValue({ row, openSource }: { row: SummaryRow; openSource: SummarySourceOpener }) {
    const document = row.sources.find(source => source.kind === 'document');
    return <p className={styles.newValue}>
        <a href="#parametri" className={styles.sourceLink}><strong><PrivacyBlur>{row.title}</PrivacyBlur></strong> <PrivacyBlur>{row.detail}</PrivacyBlur><SummaryRowDates row={row} omit={['registrata']} inline /></a>
        {document ? <button type="button" className={styles.sourceLink} onClick={() => openSource(document)}>Documento</button> : null}
    </p>;
}

function ArrivedDocument({ row, openSource }: { row: SummaryRow; openSource: SummarySourceOpener }) {
    return <div className={styles.arrivedDocument}>
        <button type="button" onClick={() => openSource(row.sources[0])} className={styles.sourceLink}>Documento aggiunto · <PrivacyBlur>{row.title}</PrivacyBlur><SummaryRowDates row={row} omit={['arrivato']} inline /></button>
        {row.children?.length ? <DerivedRows rows={row.children} open={openSource} /> : null}
    </div>;
}

export function PatientSheetActivity({ patientId, reference, now, entries, therapies, measures, summary, proposalDate, unavailable, loading, openDiary, openSource, showFullDiary }: {
    patientId: string;
    reference?: VisitReference;
    now: Date;
    entries?: ClinicalEntry[];
    therapies?: Therapy[];
    measures?: Observation[];
    summary?: PatientSummary;
    proposalDate?: Date | null;
    unavailable: boolean;
    loading: boolean;
    openDiary: (entryId: string) => void;
    openSource: SummarySourceOpener;
    showFullDiary?: () => void;
}) {
    const [showProposals, setShowProposals] = useState(false);
    const visit = reference?.latest;
    const patientEntries = (entries ?? []).filter(entry => entry.patientId === patientId);
    const knownStart = (therapyId: string) => summary ? summarySection(summary, 'da_sapere').rows.find(row => row.key === therapySummaryKey(therapyId))?.dates.find(item => item.role === 'iniziata')?.at : undefined;
    const detail = (row: TherapyUpdate, grouped = false) => <TherapyDetails update={row} entries={patientEntries} openDiary={openDiary} grouped={grouped} started={row.label === 'Registrata' ? knownStart(row.therapy.id) : undefined} />;
    const recent = projectTherapyRecordUpdates(patientId, therapies ?? [], now);
    const changed = visit ? recent.filter(row => row.date > visit.date) : [];
    const results = visit ? outOfRangeAfter((measures ?? []).filter(item => item.patientId === patientId), visit.date, now) : [];
    const contacts = visit ? diaryContactsAfter(patientEntries, visit.date) : [];
    const proposed = recordDate(proposalDate);
    const datedProposal = visit && proposed && proposed > visit.date && proposed <= now ? proposed : null;
    const summaryRows = visit && summary ? summarySection(summary, 'cambiato').rows : [];
    const projected = summaryRows.flatMap((row): ActivityRow[] => {
        const update = row.kind === 'therapy_change' ? changed.find(item => `therapy_change:${item.therapy.id}` === row.key) : undefined;
        if (update) return [{ id: row.key, date: update.date, status: update.label, tone: 'change', content: grouped => detail(update, grouped) }];
        const result = row.kind === 'new_value' && row.flag ? results.find(item => `new_value:${item.id}` === row.key) : undefined;
        if (result) return [{ id: row.key, date: result.date, status: outOfRange, tone: 'critical',
            content: grouped => <ChangeRow name={<PrivacyBlur>{result.display}</PrivacyBlur>} detail={<PrivacyBlur>{result.value}</PrivacyBlur>} status={grouped ? undefined : outOfRange} tone="critical">
                <Fact label="Prima">{result.previous ? <><PrivacyBlur>{result.previous.value}</PrivacyBlur> (<SheetDate date={result.previous.date} />)</> : 'Nessuna misura precedente nella stessa unità.'}</Fact>
                <Fact label="Ora"><PrivacyBlur>{result.value}</PrivacyBlur> · Misura del <SheetDate date={result.observed} /></Fact>
                <Fact label="Riferimento">{[result.low !== null ? `da ${result.low.toLocaleString('it-IT')}` : null, result.high !== null ? `fino a ${result.high.toLocaleString('it-IT')}` : null].filter(Boolean).join(' ')}</Fact>
            </ChangeRow> }];
        if (row.kind === 'new_value' && row.date) return [{ id: row.key, date: row.date, status: row.flag ? outOfRange : row.label, tone: row.flag ? 'critical' : 'neutral',
            content: () => <NewValue row={row} openSource={openSource} /> }];
        if (row.kind === 'document' && row.date) return [{ id: row.key, date: row.date, status: 'Documenti', tone: 'neutral',
            content: () => <ArrivedDocument row={row} openSource={openSource} /> }];
        return [];
    });
    const rows: ActivityRow[] = [
        ...projected,
        ...(showProposals && datedProposal ? [{ id: 'proposal', date: datedProposal, status: 'Proposte', tone: 'neutral' as const,
            content: () => <a href="#patient-insight" className={styles.sourceLink}>Proposta del Quadro paziente</a> }] : []),
    ].sort((left, right) => right.date.getTime() - left.date.getTime() || (statusRank[left.status] ?? 9) - (statusRank[right.status] ?? 9));
    const documentCount = summaryRows.filter(row => row.kind === 'document').length;
    const partial = unavailable || reference?.undated || (visit && (
        patientEntries.some(entry => !entry.deletedAt && !recordDate(entry.createdAt))
        || (therapies ?? []).some(therapy => therapy.patientId === patientId && !therapy.deletedAt && !therapyRecordDate(therapy))
    ));
    const hasActivity = rows.length > 0 || contacts.length > 0 || datedProposal !== null;
    const heading = visit ? <>Dall&apos;ultima visita · <SheetDate date={visit.date} />{visit.author ? <> · <PrivacyBlur>{visit.author}</PrivacyBlur></> : null}</> : null;
    const therapyCount = changed.length;

    return <>
        {visit && hasActivity ? <section aria-label="Variazioni dall’ultima visita" className={styles.comparison}>
            <header className={styles.islandHeader}>
                <span className={styles.islandIcon}><History size={16} aria-hidden="true" /></span>
                <h2>Dall&apos;ultima visita</h2>
                <span className={styles.visitDate}><SheetDate date={visit.date} /><span className={styles.visuallyHidden}> a </span><span className={styles.untilToday}>oggi</span></span>
            </header>
            {therapyCount || results.length || contacts.length || documentCount ? <p className={styles.chips}>
                {therapyCount ? <span className={styles.chipChange}>{therapyCount} {therapyCount === 1 ? 'terapia' : 'terapie'}</span> : null}
                {results.length ? <span className={styles.chipCritical}>{results.length} {results.length === 1 ? 'valore fuori intervallo' : 'valori fuori intervallo'}</span> : null}
                {documentCount ? <span className={styles.chipNeutralStatic}>{documentCount} {documentCount === 1 ? 'documento' : 'documenti'}</span> : null}
                {contacts.length ? <a href="#diario" className={styles.chipNeutral} onClick={showFullDiary ? event => {
                    event.preventDefault();
                    showFullDiary();
                } : undefined}>{contacts.join(' · ')}</a> : null}
            </p> : null}
            {partial ? <p className={styles.readState} role="status">Confronto incompleto. Alcuni dati non sono disponibili.</p> : null}
            <ul className={styles.changeList}>{Array.from(groupActivity(rows), ([key, day]) => <li key={key} className={styles.changeDateGroup}>
                <span className={styles.changeDay}><DayLabel date={day.date} now={now} /></span>
                {Array.from(day.statuses, ([status, items]) => {
                    const grouped = items.length > 1;
                    return <div key={status} className={styles.changeGroup} data-grouped={grouped ? 'true' : undefined}>
                        <ul className={styles.changeItems}>{items.map(row => <li key={row.id} data-change-item>{row.content(grouped)}</li>)}</ul>
                        {grouped || items[0].tone === 'neutral' ? <span className={items[0].tone === 'critical' ? styles.chipCritical : items[0].tone === 'neutral' ? styles.chipNeutralStatic : styles.chipChange}>
                            {grouped && statusWords[status] ? statusWords[status] : status}
                        </span> : null}
                    </div>;
                })}
            </li>)}</ul>
            {datedProposal ? <label className={styles.activityToggle}><input type="checkbox" checked={showProposals} onChange={event => setShowProposals(event.target.checked)} />Mostra anche le proposte</label> : null}
        </section> : <p className={styles.noComparison} role="status">{partial ? 'Confronto incompleto. Alcuni dati non sono disponibili.'
            : loading || !reference ? 'Lettura della cartella…'
                : visit ? <>{heading}: nessuna variazione registrata.</> : 'Nessuna visita registrata.'}</p>}
        {changed.length === 0 && recent.length > 0 ? <section aria-label="Ultime modifiche di terapia" className={styles.recentTherapies}>
            <InkSectionHeading>Ultime modifiche di terapia</InkSectionHeading>
            <ul className={styles.changeList}>{recent.slice(0, 4).map(row => <li key={row.therapy.id} className={styles.changeDateGroup}>
                <span className={styles.changeDay}><DayLabel date={row.date} now={now} /></span>{detail(row)}
            </li>)}</ul>
        </section> : null}
    </>;
}
