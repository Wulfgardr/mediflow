'use client';

import dynamic from 'next/dynamic';
import { Disclosure } from '@/components/disclosure';
import PrivacyBlur from '@/components/privacy-blur';
import { classifyInsightReadability } from '@/lib/patient-insight-view-model';

const ClinicalMarkdown = dynamic(() => import('@/components/clinical-markdown').then(module => module.ClinicalMarkdown), { loading: () => null });

type DateLike = Date | string | null | undefined;

function toTimestamp(value: DateLike): number {
    if (!value) return 0;
    const ms = new Date(value).getTime();
    return Number.isFinite(ms) ? ms : 0;
}

export function isHistoricalSummaryStale(input: Readonly<{
    summary: string | null | undefined;
    generatedAt: DateLike;
    patientUpdatedAt: DateLike;
    entryDates: readonly DateLike[];
    therapyDates: readonly DateLike[];
    latestObservation: Readonly<{ observedAt?: DateLike; createdAt?: DateLike }> | null | undefined;
}>): boolean {
    if (!input.summary?.trim() || !input.generatedAt) return false;
    const generatedMs = new Date(input.generatedAt).getTime();
    if (!Number.isFinite(generatedMs)) return false;
    const observationMs = input.latestObservation
        ? Math.max(toTimestamp(input.latestObservation.observedAt), toTimestamp(input.latestObservation.createdAt))
        : 0;
    const timestamps = [
        toTimestamp(input.patientUpdatedAt),
        ...input.entryDates.map(toTimestamp),
        ...input.therapyDates.map(toTimestamp),
        observationMs,
    ];
    const maxClinicalTimestamp = timestamps.reduce((max, value) => (value > max ? value : max), 0);
    return maxClinicalTimestamp > generatedMs + 5000;
}

export function formatHistoricalSummaryOrigin(generatedAt: DateLike): string {
    if (!generatedAt) return 'Scritto da un modello, data non registrata. Non si aggiorna.';
    const date = new Date(generatedAt);
    if (!Number.isFinite(date.getTime())) return 'Scritto da un modello, data non registrata. Non si aggiorna.';
    const day = date.toLocaleDateString('it-IT', { day: 'numeric', month: 'long', year: 'numeric' });
    const time = date.toLocaleTimeString('it-IT', { hour: '2-digit', minute: '2-digit' });
    return `Scritto da un modello il ${day} alle ${time}. Non si aggiorna.`;
}

export function PatientHistoricalSummary({ summary, generatedAt, patientUpdatedAt, entryDates = [], therapyDates = [], latestObservation, className }: Readonly<{
    summary: string | null | undefined;
    generatedAt: DateLike;
    patientUpdatedAt: DateLike;
    entryDates?: readonly DateLike[];
    therapyDates?: readonly DateLike[];
    latestObservation: Readonly<{ observedAt?: DateLike; createdAt?: DateLike }> | null | undefined;
    className?: string;
}>) {
    if (!summary?.trim()) return null;
    const stale = isHistoricalSummaryStale({
        summary,
        generatedAt,
        patientUpdatedAt,
        entryDates,
        therapyDates,
        latestObservation,
    });
    return (
        <Disclosure {...(className ? { className } : {})} title="Riepilogo storico salvato">
            <section className="space-y-3 py-2 text-sm leading-relaxed text-[color:var(--lume-ink)]" data-testid="patient-insight-historical-summary">
                <p className="text-[color:var(--lume-ink-muted)]">{formatHistoricalSummaryOrigin(generatedAt)}</p>
                {stale ? <p className="text-[color:var(--lume-ink-muted)]">Dati modificati dopo la generazione</p> : null}
                {classifyInsightReadability(summary) === 'unreadable' ? <p>Il testo salvato non è leggibile. Resta conservato in archivio.</p> : <div className="prose prose-sm max-w-none text-[color:var(--lume-ink)] prose-headings:text-[color:var(--lume-ink)] prose-strong:text-[color:var(--lume-ink)]">
                    <PrivacyBlur intensity="sm">
                        <ClinicalMarkdown>{summary.replace(/Quadro attuale/g, 'Stato attuale')}</ClinicalMarkdown>
                    </PrivacyBlur>
                </div>}
            </section>
        </Disclosure>
    );
}
