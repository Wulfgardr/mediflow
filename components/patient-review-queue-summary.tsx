'use client';

/* WUL-262 compact "cosa rivedere adesso" summary for patient detail.
   Thin renderer over lib/domain/documents/patient-review-queue-summary: every row anchors to an
   existing panel (or states explicitly why the panel is not visible) without
   duplicating panel content. */

import { Disclosure } from '@/components/disclosure';

import type {
    PatientReviewQueueRow,
    PatientReviewQueueSummary,
} from '@/lib/domain/documents/patient-review-queue-summary';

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

export default function PatientReviewQueueSummaryPanel({ summary }: { summary: PatientReviewQueueSummary }) {
    return (
        <ul className="grid gap-2" data-testid="patient-review-queue-summary">
            {summary.rows.map((row) => (
                <ReviewQueueRow key={row.id} row={row} />
            ))}
        </ul>
    );
}
