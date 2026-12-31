import type { PatientSummary, SummaryMomentKind, SummaryRow, SummarySectionId, SummarySource } from './patient-summary';
import { describeSummaryDate, isoDay, SUMMARY_DATE_GAP_LABELS, type SummaryDateRole } from './patient-summary-dates';

export type SummaryContextLine = Readonly<{
    number: number;
    parent: number | null;
    section: SummarySectionId;
    kind: SummaryRow['kind'];
    text: string;
    date: string | null;
    dates: readonly Readonly<{ role: SummaryDateRole; date: string }>[];
    sources: readonly string[];
}>;

export type SummaryContext = Readonly<{
    schemaVersion: 2;
    patientId: string;
    moment: SummaryMomentKind;
    readAt: string;
    lastVisit: string | null;
    lines: readonly SummaryContextLine[];
    text: string;
}>;

const TABLE_NAMES: Record<Extract<SummarySource, { kind: 'record' | 'collection' }>['table'], string> = {
    patients: 'scheda paziente', entries: 'diario', therapies: 'terapie', observations: 'parametri', checkups: 'controlli',
    service_prescriptions: 'prestazioni', prosthetic_prescriptions: 'ausili', attachments: 'documenti',
};

const FIELD_NAMES = { allergies: 'allergie', diagnoses: 'problemi', exemptions: 'esenzioni' } as const;

export function describeSummarySource(source: SummarySource): string {
    if (source.kind === 'document') {
        return [`documento «${source.name}» (${source.attachmentId})`, source.page !== null ? `pagina ${source.page}` : null, source.step ? `passo ${source.step}` : null]
            .filter(Boolean).join(', ');
    }
    if (source.kind === 'collection') return `${TABLE_NAMES[source.table]}: elenco del paziente`;
    return `${TABLE_NAMES[source.table]}${source.field ? ` (${FIELD_NAMES[source.field]})` : ''}: ${source.id}`;
}

function rowText(row: SummaryRow): string {
    return [
        `${row.label}: ${row.title}`, row.detail, row.flag, ...row.dates.map(describeSummaryDate), ...(row.gaps ?? []).map(gap => SUMMARY_DATE_GAP_LABELS[gap]),
        row.previous && `precedente ${row.previous.detail} misurata il ${isoDay(row.previous.at)}`,
    ].filter(Boolean).join(' · ');
}

export function serializePatientSummaryContext(summary: PatientSummary): SummaryContext {
    const lines: SummaryContextLine[] = [];
    const add = (row: SummaryRow, section: SummarySectionId, parent: number | null) => {
        const number = lines.length + 1;
        lines.push({
            number, parent, section, kind: row.kind, text: rowText(row),
            date: row.date ? row.date.toISOString() : null, dates: row.dates.map(item => ({ role: item.role, date: isoDay(item.at) })),
            sources: row.sources.map(describeSummarySource),
        });
        for (const child of row.children ?? []) add(child, section, number);
    };
    for (const section of summary.sections) for (const row of section.rows) add(row, section.id, null);
    const titles = new Map(summary.sections.map(section => [section.id, section.title]));
    const blocks = summary.sections.map(section => [
        `## ${titles.get(section.id)}`,
        ...lines.filter(line => line.section === section.id).map(line => [
            `[${line.number}]${line.parent ? ` (da [${line.parent}])` : ''} ${line.text}`,
            ...line.sources.map(source => `    fonte: ${source}`),
        ].join('\n')),
    ].join('\n'));
    return {
        schemaVersion: 2,
        patientId: summary.patientId,
        moment: summary.moment.kind,
        readAt: summary.readAt.toISOString(),
        lastVisit: summary.lastVisit ? summary.lastVisit.date.toISOString() : null,
        lines,
        text: blocks.join('\n\n'),
    };
}
