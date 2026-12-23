'use client';

import type { ReactNode } from 'react';

import PrivacyBlur from '@/components/privacy-blur';
import { formatCountLabel } from '@/lib/format-count';
import { useReportWaits } from '@/lib/hooks/use-report-waits';
import {
    chosenReportWaits, matchReportWaits, reportWaitLabel, reportWaitRevision, type ReportDocument, type ReportWait, type ReportWaitChoices, type ReportWaitProposal,
} from '@/lib/report-wait';
import { tooltipProps } from '@/lib/ui/tooltip';
import styles from './patient-bulk-import-panel.module.css';

type ChoiceProps = {
    names?: Readonly<Record<string, string>>; choices: ReportWaitChoices; onChoose: (choices: ReportWaitChoices) => void;
    disabled: boolean; children: (closes: Record<string, ReportWait[]>) => ReactNode;
};
const LISTED = 5;

export function ReportWaitChoice({ waits, proposals, names, choices, onChoose, disabled, children }: ChoiceProps & {
    waits: readonly ReportWait[]; proposals: readonly ReportWaitProposal[];
}) {
    const shown = proposals.filter(({ possible }) => possible.length);
    const closes = chosenReportWaits(shown, choices);
    const left = waits.filter(wait => !shown.some(({ possible }) => possible.includes(wait))).map(({ name }) => name);
    const option = (key: string, label: string, checked: boolean, picked: readonly string[]) => <label key={label} className={styles.choice}>
        <input {...tooltipProps('Decidi quale attesa chiude il referto')} type="checkbox" checked={checked} disabled={disabled} onChange={() => onChoose({
            ...Object.fromEntries(Object.entries(choices).map(([other, values]) => [other, values.filter(value => !picked.includes(value))])), [key]: picked })} />
        <span>{label}</span></label>;
    return <>
        {shown.map(({ key, possible, preselected }) => {
            const chosen = closes[key] ?? [];
            const picked = chosen.map(reportWaitRevision);
            const none = `none:${key}`;
            const rows = possible.map(wait => option(key, `${preselected ? 'Chiude l’attesa: ' : ''}${reportWaitLabel(wait)}`, chosen.includes(wait),
                chosen.includes(wait) ? picked.filter(value => value !== reportWaitRevision(wait)) : [...picked, reportWaitRevision(wait)]));
            return <div key={key} data-testid="report-wait">
                {names && shown.length > 1 ? <strong><PrivacyBlur>{names[key]}</PrivacyBlur></strong> : null}
                {preselected ? rows : <fieldset className={styles.codeChoice}><legend>Quale attesa chiude questo referto?</legend>
                    {rows}
                    {option(key, 'Nessuna di queste', choices[key]?.includes(none) ?? false, [none])}
                    {option(key, 'Decido dopo', !picked.length && !choices[key]?.includes(none), [])}
                </fieldset>}
            </div>;
        })}
        {shown.length && left.length ? <p className={styles.muted} data-testid="report-wait-left">Restano in attesa: {left.slice(0, LISTED).join(', ')}{left.length > LISTED
            ? ` e ${formatCountLabel(left.length - LISTED, 'altra', 'altre')}` : ''}</p> : null}
        {children(closes)}
    </>;
}

export function PatientReportWaits({ patientId, documents, ...choice }: ChoiceProps & { patientId: string; documents: readonly ReportDocument[] }) {
    const { open } = useReportWaits(patientId);
    return <ReportWaitChoice waits={open} proposals={matchReportWaits(documents, open)} {...choice} />;
}
