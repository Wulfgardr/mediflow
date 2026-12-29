'use client';

import type { PatientSummary, SummaryRow } from '@/lib/patient-summary';
import { summaryInFiveLines } from '@/lib/patient-summary-lines';
import { tooltipProps } from '@/lib/ui/tooltip';
import { SheetDate } from './patient-sheet-activity';
import PrivacyBlur from './privacy-blur';
import { SummaryRowAction, SummarySourceButtons, type SummarySourceTarget } from './patient-summary-rows';
import styles from './patient-five-lines.module.css';

export function PatientFiveLines({ summary, open }: { summary: PatientSummary | undefined; open: SummarySourceTarget }) {
    if (!summary) return <p role="status" className={styles.quiet}>Lettura della scheda…</p>;
    const list = (rows: readonly SummaryRow[]) => rows.length ? <ul>{rows.map(row => <li key={row.key}>
        <SummaryRowAction row={row} open={open} />
        <SummarySourceButtons sources={row.sources.slice(1)} open={open} />
    </li>)}</ul> : null;
    return <div className={styles.lines}>{summaryInFiveLines(summary).map(line => <div key={line.id} role="group" aria-label={line.title}>
        <strong>{line.title}{line.id === 'cambiato' && typeof open !== 'function' && !line.empty && summary.lastVisit ? <span> dal <SheetDate date={summary.lastVisit.date} /></span> : null}</strong>
        <div>
            {list(line.shown)}
            {list(line.unread)}
            {line.empty ? <p className={styles.quiet}>{line.empty}</p> : null}
            {line.more ? <details><summary {...tooltipProps('Mostra le altre voci di questa riga')}><span>{line.more}{line.hiddenAllergies ? <>: <PrivacyBlur>{line.hiddenAllergies}</PrivacyBlur></> : null}</span></summary>{list(line.rest)}</details> : null}
        </div>
    </div>)}</div>;
}
