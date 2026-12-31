import { italianDayInRome } from './clinical-date';
import { formatCountLabel } from './format-count';
import { SUMMARY_SECTION_TITLES, summarySection, type PatientSummary, type SummaryRow, type SummarySectionId } from './patient-summary';

type SummaryLineId = Extract<SummarySectionId, 'da_chiarire' | 'da_sapere' | 'cambiato' | 'risultati' | 'in_sospeso'>;
export type SummaryLine = Readonly<{
    id: SummaryLineId; title: string; shown: readonly SummaryRow[]; rest: readonly SummaryRow[]; more: string | null; hiddenAllergies: string; unread: readonly SummaryRow[]; empty: string | null;
}>;

const LINES: readonly Readonly<{ id: SummaryLineId; title?: string; reads: readonly string[]; empty: string }>[] = [
    { id: 'da_chiarire', reads: ['therapies', 'attachments', 'diagnoses'], empty: 'Nessuna differenza fra la scheda e i documenti letti.' },
    { id: 'da_sapere', reads: ['therapies', 'prosthetic_prescriptions', 'diagnoses', 'exemptions'], empty: 'Niente di registrato.' },
    { id: 'cambiato', reads: ['entries', 'therapies', 'observations', 'attachments', 'service_prescriptions'], empty: 'Nessun cambiamento registrato in terapie, parametri e documenti dopo il VISITA. Nessun referto con data successiva.' },
    { id: 'risultati', reads: ['observations', 'service_prescriptions'], empty: 'Nessun risultato registrato.' },
    { id: 'in_sospeso', title: 'In sospeso e dati mancanti', reads: ['therapies', 'checkups', 'service_prescriptions', 'attachments', 'observations'], empty: 'Niente in sospeso.' },
];
const GAP_LINE: Readonly<Record<string, SummaryLineId>> = { 'missing:allergies': 'da_sapere', 'missing:visit': 'cambiato', 'missing:visit_undated': 'cambiato' };
const UNREAD = 'missing:unread:';

export function summaryInFiveLines(summary: PatientSummary): readonly SummaryLine[] {
    const missing = summarySection(summary, 'mancanti').rows;
    const gaps = missing.filter(row => !row.key.startsWith(UNREAD));
    return LINES.map(({ id, title = SUMMARY_SECTION_TITLES[id], reads, empty }) => {
        const own = gaps.filter(row => (GAP_LINE[row.key] ?? 'in_sospeso') === id), known = summarySection(summary, id).rows;
        const rows = id === 'in_sospeso' ? [...known, ...own] : [...own, ...known];
        const rest = rows.slice(2), allergies = rest.filter(row => row.kind === 'allergy');
        const unread = missing.filter(row => reads.some(read => row.key === UNREAD + read));
        return {
            id, title, shown: rows.slice(0, 2), rest, unread, empty: rows.length || unread.length ? null : empty.replace('VISITA', summary.lastVisit ? italianDayInRome(summary.lastVisit.date) : ''),
            more: rest.length ? `+${rest.length}${allergies.length ? `, di cui ${formatCountLabel(allergies.length, 'allergia', 'allergie')}` : ''}` : null,
            hiddenAllergies: allergies.map(row => row.title).join(', '),
        };
    });
}
