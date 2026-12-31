'use client';

import Link from 'next/link';
import { useSyncExternalStore, type ReactNode } from 'react';
import { InkSectionHeading } from './ui/ink-state';
import PrivacyBlur from './privacy-blur';
import { SheetDate } from './patient-sheet-activity';
import { formatCountLabel } from '@/lib/format-count';
import type { SummaryDateRole, SummaryRow, SummarySource } from '@/lib/patient-summary';
import { SUMMARY_DATE_GAP_LABELS, SUMMARY_DATE_ROLE_LABELS } from '@/lib/patient-summary-dates';
import styles from './twin-synoptic-sheet.module.css';
import { tooltipProps } from '@/lib/ui/tooltip';

export type SummarySourceOpener = (source: SummarySource) => void;
export type SummarySourceTarget = SummarySourceOpener | Readonly<{ sheet: string }>;
export type VisitContext = 'territorio' | 'urgenza';
const visitContextListeners = new Set<() => void>();
let visitContext: VisitContext = 'territorio';
const subscribeVisitContext = (listener: () => void) => { visitContextListeners.add(listener); return () => { visitContextListeners.delete(listener); }; };
export const useVisitContext = (): VisitContext => useSyncExternalStore(subscribeVisitContext, () => visitContext, () => 'territorio');

export function VisitContextSwitch({ value }: { value: VisitContext }) {
    return <div role="group" aria-label="Contesto della visita" className={styles.visitContext}>{([['territorio', 'Territorio'], ['urgenza', 'Urgenza']] as const).map(([option, label]) =>
        <button key={option} type="button" aria-pressed={option === value}
            data-tooltip={option === 'territorio' ? 'Mostra prima il quadro stabile e le variazioni dall’ultima visita' : 'Porta subito in primo piano allergie, terapie e parametri fuori norma'} onClick={() => { visitContext = option; visitContextListeners.forEach(listener => listener()); }}>{label}</button>)}</div>;
}

const SECTION_ANCHORS: Partial<Record<Extract<SummarySource, { kind: 'record' }>['table'], string>> = {
    entries: '#diario', therapies: '#terapie', observations: '#parametri', checkups: '#follow-up', service_prescriptions: '#prestazioni',
    prosthetic_prescriptions: '#protesica', attachments: '#documenti',
};

const isDiaryEntry = (source: SummarySource): source is Extract<SummarySource, { kind: 'record' }> & { table: 'entries' } =>
    source.kind === 'record' && source.table === 'entries';
const opensSource = (source: SummarySource) => source.kind === 'document' || isDiaryEntry(source);

export function summarySourceAnchor(source: SummarySource): string | null {
    if (source.kind === 'document') return null;
    if (source.table === 'patients') return source.kind === 'record' && source.field === 'exemptions' ? '#amministrazione' : '#clinica';
    return SECTION_ANCHORS[source.table] ?? null;
}

export function summarySourceHref(sheet: string, source: SummarySource): string {
    if (source.kind === 'document') return `${sheet}?documento=${encodeURIComponent(source.attachmentId)}`;
    return sheet + (isDiaryEntry(source) ? `?voce=${encodeURIComponent(source.id)}` : summarySourceAnchor(source) ?? '');
}

export function summarySourceLabel(source: SummarySource): string {
    if (source.kind === 'document') return source.page !== null ? `Documento, pagina ${source.page}` : 'Documento';
    if (isDiaryEntry(source)) return source.assessmentLabel ?? 'Diario';
    return 'Scheda';
}

export function SummarySourceButtons({ sources, open }: { sources: readonly SummarySource[]; open: SummarySourceTarget }) {
    const linked = sources.filter(opensSource);
    if (!linked.length) return null;
    return <span className={styles.summarySources}>{linked.map(source => {
        const key = source.kind === 'document' ? `${source.attachmentId}:${source.page}:${source.step}` : `entry:${source.id}`;
        const shared = { ...tooltipProps('Apre la fonte di questa riga'), className: styles.sourceLink, children: summarySourceLabel(source) };
        return typeof open === 'function' ? <button key={key} type="button" {...shared} onClick={() => open(source)} />
            : <Link key={key} {...shared} href={summarySourceHref(open.sheet, source)} />;
    })}</span>;
}

export function SummaryRowDates({ row, omit = [], inline = false }: { row: SummaryRow; omit?: readonly SummaryDateRole[]; inline?: boolean }) {
    const separator = inline ? ' · ' : null;
    return <>
        {row.dates.filter(item => !omit.includes(item.role)).map(item => <span key={`${item.role}:${item.at.toISOString()}`}>{separator}{SUMMARY_DATE_ROLE_LABELS[item.role]} <SheetDate date={item.at} /></span>)}
        {(row.gaps ?? []).map(gap => <span key={gap}>{separator}{SUMMARY_DATE_GAP_LABELS[gap]}</span>)}
    </>;
}

const FLAG_CHIPS = { alto: styles.chipCritical, basso: styles.chipCritical, 'da verificare': styles.chipChange };

function RowBody({ row }: { row: SummaryRow }) {
    return <>
        <span className={row.flag ? FLAG_CHIPS[row.flag] : row.kind === 'missing' ? styles.summaryMissingMark : styles.chipNeutralStatic}>{row.label}</span>
        <span className={styles.summaryText}>
            <strong><PrivacyBlur>{row.title}</PrivacyBlur></strong>
            {row.detail ? <span><PrivacyBlur>{row.detail}</PrivacyBlur><SummaryRowDates row={row} inline /></span> : <SummaryRowDates row={row} />}
            {row.previous && <span>Precedente <PrivacyBlur>{row.previous.detail}</PrivacyBlur> · misurata il <SheetDate date={row.previous.at} /></span>}
            {row.children?.length ? <span>{formatCountLabel(row.children.length, 'voce ricavata', 'voci ricavate')}</span> : null}
        </span>
    </>;
}

export function SummaryRowAction({ row, open }: { row: SummaryRow; open: SummarySourceTarget }) {
    const primary = row.sources[0];
    if (typeof open !== 'function') return <Link {...tooltipProps('Apre la fonte di questa riga')} className={styles.summaryRow} href={summarySourceHref(open.sheet, primary)}><RowBody row={row} /></Link>;
    const anchor = summarySourceAnchor(primary);
    if (opensSource(primary)) {
        return <button {...tooltipProps('Apre la fonte di questa riga')} type="button" className={styles.summaryRow} onClick={() => open(primary)}><RowBody row={row} /></button>;
    }
    return anchor ? <a {...tooltipProps('Porta alla sezione della scheda')} className={styles.summaryRow} href={anchor}><RowBody row={row} /></a> : <span className={styles.summaryRow}><RowBody row={row} /></span>;
}

export function SummaryRegister({ name, rows, open, children }: { name: string; rows: readonly SummaryRow[]; open: SummarySourceOpener; children?: ReactNode }) {
    if (!rows.length) return null;
    const missing = rows.every(row => row.kind === 'missing');
    return <section aria-label={name} className={missing ? styles.summaryMissing : styles.summaryRegister}>
        <InkSectionHeading count={rows.length}>{name}</InkSectionHeading>
        <ul className={styles.summaryList}>{rows.map(row => <li key={row.key}>
            <SummaryRowAction row={row} open={open} />
            <SummarySourceButtons sources={row.sources.slice(1)} open={open} />
        </li>)}</ul>
        {children}
    </section>;
}

export function DerivedRows({ rows, open }: { rows: readonly SummaryRow[]; open: SummarySourceOpener }) {
    return <ul className={styles.derivedList} aria-label="Voci ricavate">{rows.map(row => {
        const document = row.sources[0];
        return <li key={row.key}>
            <button {...tooltipProps('Apre il documento di provenienza')} type="button" className={styles.sourceLink} onClick={() => open(document)}>
                {row.label}: <PrivacyBlur>{row.title}</PrivacyBlur>{row.detail ? <> · <PrivacyBlur>{row.detail}</PrivacyBlur></> : null}<SummaryRowDates row={row} inline />{document.kind === 'document' && document.page !== null ? <span className={styles.derivedPage}> · pagina {document.page}</span> : null}
            </button>
        </li>;
    })}</ul>;
}
