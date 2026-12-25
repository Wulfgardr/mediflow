'use client';

import type { ReactNode } from 'react';

import PrivacyBlur from '@/components/privacy-blur';
import { formatCountLabel } from '@/lib/format-count';
import { useReportWaits } from '@/lib/hooks/use-report-waits';
import { chosenReportWaits, matchReportWaits, reportWaitLabel, reportWaitRevision, type ReportDocument, type ReportWait, type ReportWaitChoices, type ReportWaitProposal } from '@/lib/report-wait';
import { tooltipProps } from '@/lib/ui/tooltip';
import styles from './patient-bulk-import-panel.module.css';

type ChoiceProps = {
    names: Readonly<Record<string, string>>; choices: ReportWaitChoices; onChoose: (choices: ReportWaitChoices) => void;
    disabled: boolean; children: (closes: Record<string, ReportWait[]>) => ReactNode;
};
const LISTED = 5;

export function ReportWaitChoice({ waits, proposals, names, choices, onChoose, disabled, children }: ChoiceProps & { waits: readonly ReportWait[]; proposals: readonly ReportWaitProposal[] }) {
    const shown = proposals.filter(({ possible }) => possible.length);
    const closes = Object.fromEntries(shown.map(proposal => [proposal.key, chosenReportWaits(proposal, choices)]));
    const left = waits.filter(wait => !Object.values(closes).flat().includes(wait)).map(({ name }) => name);
    return <>
        {shown.map(({ key, possible }) => <div key={key} data-testid="report-wait">
            {shown.length > 1 ? <strong><PrivacyBlur>{names[key]}</PrivacyBlur></strong> : null}
            <fieldset className={styles.codeChoice}><legend>Quale attesa chiude questo referto?</legend>
                {possible.map(wait => <label key={wait.id} className={styles.choice}>
                    <input {...tooltipProps('Decidi quale attesa chiude il referto')} type="checkbox" checked={closes[key]?.includes(wait) ?? false} disabled={disabled}
                        onChange={({ currentTarget }) => onChoose({ ...choices, [reportWaitRevision(wait)]: currentTarget.checked ? key : '' })} />
                    <PrivacyBlur>{reportWaitLabel(wait, waits)}</PrivacyBlur></label>)}
            </fieldset>
        </div>)}
        {shown.length && left.length ? <p className={styles.muted} data-testid="report-wait-left">Restano in attesa: <PrivacyBlur>{left.slice(0, LISTED).join(', ')}</PrivacyBlur>{left.length > LISTED
            ? ` e ${formatCountLabel(left.length - LISTED, 'altra', 'altre')}` : ''}</p> : null}
        {children(closes)}
    </>;
}

export function PatientReportWaits({ patientId, documents, ...choice }: ChoiceProps & { patientId: string; documents: readonly ReportDocument[] }) {
    const { open } = useReportWaits(patientId);
    return <ReportWaitChoice waits={open} proposals={documents.map(document => matchReportWaits(document, open))} {...choice} />;
}
