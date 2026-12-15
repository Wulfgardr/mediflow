'use client';

/* WUL-262 compact "cosa rivedere adesso" summary for patient detail.
   Thin renderer over lib/domain/documents/patient-review-queue-summary: every row anchors to an
   existing panel (or states explicitly why the panel is not visible) without
   duplicating panel content. */

import { Disclosure } from '@/components/disclosure';
import { ListChecks } from 'lucide-react';

import type {
    PatientReviewQueueRow,
    PatientReviewQueueSummary,
} from '@/lib/domain/documents/patient-review-queue-summary';

interface PatientReviewQueueSummaryProps {
    summary: PatientReviewQueueSummary;
    /* WUL-UIUX: senza card e header propri, per vivere dentro una
       CollapsibleSection che fornisce gia superficie e intestazione. */
    embedded?: boolean;
}

function ReviewQueueRow({ row }: { row: PatientReviewQueueRow }) {
    /* one line per state; the full reason stays one disclosure away. */
    return <li className="border-b border-[color:color-mix(in_srgb,var(--lume-ink)_12%,transparent)] py-2" data-testid={`review-queue-row-${row.id}`}>
        <Disclosure title={<><span className="font-medium">{row.panelLabel}</span><span className="ml-3 text-xs text-[color:var(--lume-ink-muted)]">{row.stateLabel}</span></>}>
            <div className="pb-3 pl-4 text-xs leading-6 text-[color:var(--lume-ink-muted)]"><p>{row.detail}</p>{row.blockedReason ? <p>{row.blockedReason}</p> : null}
              {row.anchor ? <a className="underline underline-offset-4" href={row.anchor}>{row.actionLabel}</a> : <span>{row.actionLabel}</span>}
            </div>
        </Disclosure>
    </li>;

}

export default function PatientReviewQueueSummaryPanel({ summary, embedded = false }: PatientReviewQueueSummaryProps) {
    if (embedded) {
        return (
            <ul className="grid gap-2" data-testid="patient-review-queue-summary">
                {summary.rows.map((row) => (
                    <ReviewQueueRow key={row.id} row={row} />
                ))}
            </ul>
        );
    }

    return (
        <section
            id="coda-revisione"
            className="patient-detail-section border p-5 md:p-6"
            data-testid="patient-review-queue-summary"
        >
            <div className="mb-4 flex flex-col gap-3 md:flex-row md:items-center md:justify-between">
                <div>
                    <p className="section-kicker">Coda di revisione</p>
                    <h2 className="mt-1 flex items-center gap-2 text-lg font-semibold text-[color:var(--lume-ink)]">
                        <ListChecks className="h-5 w-5 text-[color:var(--lume-ink-muted)]" />
                        Cosa rivedere adesso
                    </h2>
                    <p className="mt-2 max-w-2xl text-sm leading-6 text-[color:var(--lume-ink-muted)]">
                        Riepilogo in sola lettura: nulla viene scritto in automatico nella scheda, ogni modifica passa dal pannello dedicato.
                    </p>
                </div>
                <span className="apple-chip self-start md:self-auto">
                    {summary.attentionCount > 0
                        ? `${summary.attentionCount} punti di attenzione`
                        : 'Nessuna azione richiesta'}
                </span>
            </div>

            <ul className="grid gap-2">
                {summary.rows.map((row) => (
                    <ReviewQueueRow key={row.id} row={row} />
                ))}
            </ul>
        </section>
    );
}
