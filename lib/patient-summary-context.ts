import type { PatientSummary, SummaryRow, SummarySectionId, SummarySource } from './patient-summary';

export type SummaryContextLine = Readonly<{
    number: number;
    parent: number | null;
    section: SummarySectionId;
    kind: SummaryRow['kind'];
    text: string;
    date: string | null;
    sources: readonly string[];
}>;

export type SummaryContext = Readonly<{
    schemaVersion: 1;
    patientId: string;
    readAt: string;
    lastVisit: string | null;
    lines: readonly SummaryContextLine[];
    text: string;
}>;

const TABLE_NAMES: Record<Extract<SummarySource, { kind: 'record' | 'collection' }>['table'], string> = {
    patients: 'scheda paziente', entries: 'diario', therapies: 'terapie', observations: 'parametri', checkups: 'controlli',
    service_prescriptions: 'prestazioni', prosthetic_prescriptions: 'ausili', attachments: 'documenti',
};

export function describeSummarySource(source: SummarySource): string {
    if (source.kind === 'document') {
        return [`documento «${source.name}» (${source.attachmentId})`, source.page !== null ? `pagina ${source.page}` : null, source.step ? `passo ${source.step}` : null]
            .filter(Boolean).join(', ');
    }
    if (source.kind === 'collection') return `${TABLE_NAMES[source.table]}: elenco del paziente`;
    return `${TABLE_NAMES[source.table]}${source.field ? ` (${source.field === 'allergies' ? 'allergie' : 'problemi'})` : ''}: ${source.id}`;
}

function rowText(row: SummaryRow): string {
    return `${row.label}: ${row.title}${row.detail ? ` · ${row.detail}` : ''}${row.flag ? ` · ${row.flag}` : ''}`;
}

export function serializePatientSummaryContext(summary: PatientSummary): SummaryContext {
    const lines: SummaryContextLine[] = [];
    const add = (row: SummaryRow, section: SummarySectionId, parent: number | null) => {
        const number = lines.length + 1;
        lines.push({
            number, parent, section, kind: row.kind, text: rowText(row),
            date: row.date ? row.date.toISOString() : null, sources: row.sources.map(describeSummarySource),
        });
        for (const child of row.children ?? []) add(child, section, number);
    };
    for (const section of summary.sections) for (const row of section.rows) add(row, section.id, null);
    const titles = new Map(summary.sections.map(section => [section.id, section.title]));
    const blocks = summary.sections.map(section => [
        `## ${titles.get(section.id)}`,
        ...lines.filter(line => line.section === section.id).map(line => [
            `[${line.number}]${line.parent ? ` (da [${line.parent}])` : ''} ${line.text}${line.date ? ` · ${line.date.slice(0, 10)}` : ''}`,
            ...line.sources.map(source => `    fonte: ${source}`),
        ].join('\n')),
    ].join('\n'));
    return {
        schemaVersion: 1,
        patientId: summary.patientId,
        readAt: summary.readAt.toISOString(),
        lastVisit: summary.lastVisit ? summary.lastVisit.date.toISOString() : null,
        lines,
        text: blocks.join('\n\n'),
    };
}
