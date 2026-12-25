import { formatPatientNamePart, patientDisplayName } from './patient-identity';
import { patientIdentifierLabel } from './patient-identifier-label';
import { readPatientDatedRecords } from './patient-structured-fields';
import { readEncryptedList, UNREADABLE_LIST_SUMMARY } from './encrypted-list';
import { allergyDetail, patientAllergiesSchema } from './patient-allergies';
import { PageSizes, PDFDocument, StandardFonts, rgb, type PDFFont, type PDFPage } from 'pdf-lib';
import { scaleInterpretationVersionLabel } from './scale-history';
import { clinicalRichTextToPlainText } from './clinical-rich-text';
import type { Patient, Diagnosis, ClinicalEntry, Therapy, Observation } from './db';

/* WUL-327: lo zero è un punteggio valido e non deve degradare al
   segnaposto. Solo i numeri non finiti diventano '-'; le stringhe conservano
   il comportamento attuale e non vengono mai coerte a numero. */
const formatScaleScore = (score: unknown): string => {
    if (typeof score === 'number') {
        return Number.isFinite(score) ? String(score) : '-';
    }
    return typeof score === 'string' && score ? score : '-';
};

type Color = readonly [number, number, number];
type FontStyle = 'normal' | 'bold' | 'italic';

const POINTS_PER_MM = 72 / 25.4;
const [PAGE_WIDTH_PT, PAGE_HEIGHT_PT] = PageSizes.A4;
const PAGE_WIDTH = PAGE_WIDTH_PT / POINTS_PER_MM;
const PAGE_HEIGHT = PAGE_HEIGHT_PT / POINTS_PER_MM;
const LINE_HEIGHT_FACTOR = 1.15;
const TABLE_MARGIN = 40 / POINTS_PER_MM;
const TABLE_LEFT = 14;
const TABLE_WIDTH = PAGE_WIDTH - 28;
const AUTO_COLUMN_MIN_WIDTH = 10 / POINTS_PER_MM;
const TEXT_SUBSTITUTES: Readonly<Record<string, string>> = { '≥': '>=', '≤': '<=', '→': '->', '←': '<-', '\t': ' ',
    'α': 'alfa', 'β': 'beta', 'γ': 'gamma', 'δ': 'delta', 'μ': 'µ' };

const COLORS = {
    primary: [66, 133, 244],
    secondary: [96, 125, 139],
    accent: [255, 152, 0],
    text: [40, 50, 80],
    lightText: [100, 100, 100],
    black: [0, 0, 0],
    white: [255, 255, 255],
    stripe: [245, 245, 245],
    plainHead: [240, 240, 240],
    plainHeadText: [50, 50, 50],
    themedBody: [80, 80, 80],
    plainBody: [20, 20, 20],
    rule: [220, 220, 220],
    tableLine: [200, 200, 200],
    noteBackground: [255, 252, 235],
    noteText: [60, 60, 60],
} satisfies Record<string, Color>;

type TableTheme = {
    fontSize: number;
    padding: number;
    headFill: Color;
    headText: Color;
    bodyText: Color;
    bodyFill: (rowIndex: number) => Color | null;
    cellBorder: boolean;
    tableBorder: boolean;
};

type TableColumn = { width?: number; bold?: boolean };

type ReportTable = {
    head: string[];
    body: string[][];
    columns: TableColumn[];
    theme: TableTheme;
};

const stripedTheme = (fontSize: number, padding: number, headFill: Color): TableTheme => ({
    fontSize, padding, headFill, headText: COLORS.white, bodyText: COLORS.themedBody,
    bodyFill: (rowIndex) => rowIndex % 2 === 0 ? COLORS.stripe : COLORS.white,
    cellBorder: false, tableBorder: false,
});

const plainTheme = (fontSize: number, tableBorder: boolean): TableTheme => ({
    fontSize, padding: 2, headFill: COLORS.plainHead, headText: COLORS.plainHeadText, bodyText: COLORS.plainBody,
    bodyFill: () => null, cellBorder: false, tableBorder,
});

const formatDate = (value: Date | string | null | undefined) => {
    if (!value) return 'N/D';
    const date = value instanceof Date ? value : new Date(value);
    return Number.isNaN(date.getTime()) ? 'N/D' : date.toLocaleDateString('it-IT');
};

export type PatientReport = { filename: string; bytes: Uint8Array<ArrayBuffer> };

export async function buildPatientReport(
    patient: Patient,
    entries: ClinicalEntry[],
    lastScales: ClinicalEntry[],
    therapies: Therapy[] = [],
    observations: Observation[] = []
): Promise<PatientReport> {
    const pdf = await PDFDocument.create();
    const fonts: Record<FontStyle, PDFFont> = {
        normal: await pdf.embedFont(StandardFonts.Helvetica),
        bold: await pdf.embedFont(StandardFonts.HelveticaBold),
        italic: await pdf.embedFont(StandardFonts.HelveticaOblique),
    };
    const encodable = new Set(fonts.normal.getCharacterSet());
    const printable = (text: string) => Array.from(text, (character) => {
        if (encodable.has(character.codePointAt(0) ?? 0)) return character;
        const decomposed = character.normalize('NFKD').replace(/\p{M}/gu, '');
        if (decomposed && Array.from(decomposed).every((part) => encodable.has(part.codePointAt(0) ?? 0))) return decomposed;
        return TEXT_SUBSTITUTES[character] ?? '?';
    }).join('');
    const widthOf = (text: string, style: FontStyle, fontSize: number) =>
        fonts[style].widthOfTextAtSize(printable(text), fontSize) / POINTS_PER_MM;
    const lineHeightOf = (fontSize: number) => fontSize / POINTS_PER_MM * LINE_HEIGHT_FACTOR;

    const wrap = (text: string, style: FontStyle, fontSize: number, maxWidth: number) =>
        text.split(/\r\n|\r|\n/).flatMap((paragraph) => {
            const lines: string[] = [];
            let line = '';
            for (const word of paragraph.split(' ')) {
                const candidate = line ? `${line} ${word}` : word;
                if (widthOf(candidate, style, fontSize) <= maxWidth) {
                    line = candidate;
                    continue;
                }
                if (line) lines.push(line);
                line = '';
                for (const character of word) {
                    if (line && widthOf(line + character, style, fontSize) > maxWidth) {
                        lines.push(line);
                        line = '';
                    }
                    line += character;
                }
            }
            lines.push(line);
            return lines;
        });

    let page: PDFPage = pdf.addPage(PageSizes.A4);
    const addPage = () => {
        page = pdf.addPage(PageSizes.A4);
    };
    const pdfY = (y: number) => PAGE_HEIGHT_PT - y * POINTS_PER_MM;
    const color = ([red, green, blue]: Color) => rgb(red / 255, green / 255, blue / 255);

    const drawText = (text: string, x: number, y: number, style: FontStyle, fontSize: number, textColor: Color) => {
        page.drawText(printable(text), { x: x * POINTS_PER_MM, y: pdfY(y), size: fontSize, font: fonts[style], color: color(textColor) });
    };
    const drawLines = (lines: string[], x: number, y: number, style: FontStyle, fontSize: number, textColor: Color) => {
        lines.forEach((line, index) => drawText(line, x, y + index * lineHeightOf(fontSize), style, fontSize, textColor));
    };
    const drawRect = (x: number, y: number, width: number, height: number, style: { fill?: Color; border?: Color; borderWidth?: number }) => {
        page.drawRectangle({
            x: x * POINTS_PER_MM, y: pdfY(y + height), width: width * POINTS_PER_MM, height: height * POINTS_PER_MM,
            color: style.fill ? color(style.fill) : undefined,
            borderColor: style.border ? color(style.border) : undefined,
            borderWidth: (style.borderWidth ?? 0) * POINTS_PER_MM,
        });
    };

    const topMargin = 20;
    const bottomMargin = 18;
    const generatedAt = new Date();

    drawRect(0, 0, PAGE_WIDTH, 5, { fill: COLORS.primary });
    drawText('Scheda Clinica', 14, 20, 'bold', 22, COLORS.text);
    drawText(patientDisplayName(patient), 14, 27, 'normal', 14, COLORS.lightText);
    const generatedLabel = `Generato il: ${generatedAt.toLocaleDateString('it-IT')} alle ${generatedAt.toLocaleTimeString('it-IT')}`;
    drawText(generatedLabel, PAGE_WIDTH - 14 - widthOf(generatedLabel, 'normal', 8), 20, 'normal', 8, COLORS.lightText);
    page.drawLine({
        start: { x: 14 * POINTS_PER_MM, y: pdfY(32) }, end: { x: (PAGE_WIDTH - 14) * POINTS_PER_MM, y: pdfY(32) },
        thickness: 0.2 * POINTS_PER_MM, color: color(COLORS.rule),
    });

    let currentY = 40;

    const ensureSpace = (minimumHeight: number) => {
        if (currentY + minimumHeight > PAGE_HEIGHT - bottomMargin) {
            addPage();
            currentY = topMargin;
        }
    };

    const startSection = (title: string, minimumHeight: number) => {
        ensureSpace(minimumHeight);
        drawText(title, 14, currentY, 'bold', 12, COLORS.primary);
        currentY += 2;
    };

    const renderEmptyState = (message: string) => {
        drawText(message, 14, currentY + 6, 'italic', 10, COLORS.lightText);
        currentY += 16;
    };

    const drawTable = ({ head, body, columns, theme }: ReportTable) => {
        const { fontSize, padding } = theme;
        const lineHeight = lineHeightOf(fontSize);
        const headStyle = (): FontStyle => 'bold';
        const bodyStyle = (columnIndex: number): FontStyle => columns[columnIndex]?.bold ? 'bold' : 'normal';
        const sections = [{ cells: head, style: headStyle }, ...body.map((cells) => ({ cells, style: bodyStyle }))];

        const sizing = columns.map((column, columnIndex) => {
            const measured = sections.map(({ cells, style }) => {
                const lines = cells[columnIndex].split(/\r\n|\r|\n/);
                const words = lines.join(' ').split(/[^\S ]+/);
                return {
                    content: Math.max(...lines.map((line) => widthOf(line, style(columnIndex), fontSize))) + 2 * padding,
                    readable: Math.max(...words.map((word) => widthOf(word, style(columnIndex), fontSize))) + 2 * padding,
                };
            });
            return {
                fixed: column.width,
                width: column.width ?? Math.max(AUTO_COLUMN_MIN_WIDTH, ...measured.map((cell) => cell.content)),
                wrapped: Math.max(AUTO_COLUMN_MIN_WIDTH, ...measured.map((cell) => cell.content)),
                readable: Math.max(...measured.map((cell) => cell.readable)),
            };
        });
        const resize = (resizable: typeof sizing, amount: number, minimumOf: (column: typeof sizing[number]) => number): number => {
            const totalWrapped = resizable.reduce((sum, column) => sum + column.wrapped, 0);
            let remaining = amount;
            for (const column of resizable) {
                const next = Math.max(minimumOf(column), column.width + amount * column.wrapped / totalWrapped);
                remaining -= next - column.width;
                column.width = next;
            }
            remaining = Math.round(remaining * 1e10) / 1e10;
            const stillResizable = resizable.filter((column) => remaining > 0 || column.width > minimumOf(column));
            return remaining && stillResizable.length ? resize(stillResizable, remaining, minimumOf) : remaining;
        };
        const resizable = sizing.filter((column) => column.fixed === undefined);
        const missing = TABLE_WIDTH - sizing.reduce((sum, column) => sum + column.width, 0);
        const afterReadable = missing ? resize(resizable, missing, (column) => Math.max(column.readable, AUTO_COLUMN_MIN_WIDTH)) : 0;
        if (afterReadable) resize(resizable, afterReadable, () => AUTO_COLUMN_MIN_WIDTH);
        const widths = sizing.map((column) => column.width);

        const layoutRow = (cells: string[], style: (columnIndex: number) => FontStyle) =>
            cells.map((cell, columnIndex) => wrap(cell, style(columnIndex), fontSize, widths[columnIndex] - 2 * padding + 1 / POINTS_PER_MM));
        const heightOf = (lines: string[][]) => Math.max(...lines.map((cellLines) => cellLines.length * lineHeight + 2 * padding));
        const headLines = layoutRow(head, headStyle);
        const headHeight = heightOf(headLines);

        let tableTop = currentY + 3;
        let y = tableTop;
        const drawRow = (lines: string[][], height: number, style: (columnIndex: number) => FontStyle, fill: Color | null, textColor: Color) => {
            let x = TABLE_LEFT;
            lines.forEach((cellLines, columnIndex) => {
                if (fill || theme.cellBorder) {
                    drawRect(x, y, widths[columnIndex], height, {
                        fill: fill ?? undefined,
                        border: theme.cellBorder ? COLORS.tableLine : undefined,
                        borderWidth: theme.cellBorder ? 0.1 : 0,
                    });
                }
                drawLines(cellLines, x + padding, y + padding + fontSize / POINTS_PER_MM * (2 - LINE_HEIGHT_FACTOR), style(columnIndex), fontSize, textColor);
                x += widths[columnIndex];
            });
            y += height;
        };
        const drawHead = () => {
            let x = TABLE_LEFT;
            headLines.forEach((cellLines, columnIndex) => {
                drawRect(x, y, widths[columnIndex], headHeight, { fill: theme.headFill });
                drawLines(cellLines, x + padding, y + padding + fontSize / POINTS_PER_MM * (2 - LINE_HEIGHT_FACTOR), 'bold', fontSize, theme.headText);
                x += widths[columnIndex];
            });
            y += headHeight;
        };
        const closeTablePage = () => {
            if (theme.tableBorder) drawRect(TABLE_LEFT, tableTop, TABLE_WIDTH, y - tableTop, { border: COLORS.tableLine, borderWidth: 0.1 });
        };
        const continueOnNextPage = () => {
            closeTablePage();
            addPage();
            tableTop = TABLE_MARGIN;
            y = TABLE_MARGIN;
            drawHead();
        };

        if (y + TABLE_MARGIN + headHeight > PAGE_HEIGHT) {
            addPage();
            tableTop = TABLE_MARGIN;
            y = TABLE_MARGIN;
        }
        drawHead();

        const maxBodyHeight = PAGE_HEIGHT - 2 * TABLE_MARGIN - headHeight;
        const minimumRowHeight = lineHeight + 2 * padding;
        body.forEach((cells, rowIndex) => {
            const fill = theme.bodyFill(rowIndex);
            let lines = layoutRow(cells, bodyStyle);
            for (;;) {
                const height = heightOf(lines);
                const remaining = PAGE_HEIGHT - y - TABLE_MARGIN;
                if (height <= remaining) {
                    drawRow(lines, height, bodyStyle, fill, theme.bodyText);
                    return;
                }
                if (minimumRowHeight >= remaining && minimumRowHeight <= maxBodyHeight) {
                    continueOnNextPage();
                    continue;
                }
                const fitting = Math.max(0, Math.floor((remaining - 2 * padding) / lineHeight));
                const current = lines.map((cellLines) => cellLines.slice(0, fitting));
                drawRow(current, Math.min(heightOf(current), remaining), bodyStyle, fill, theme.bodyText);
                lines = lines.map((cellLines) => cellLines.slice(fitting));
                continueOnNextPage();
            }
        });
        closeTablePage();
        currentY = y + 8;
    };

    const leftColX = 14;
    const rightColX = PAGE_WIDTH / 2 + 10;
    const lineHeight = 6;
    const field = (label: string, value: string, x: number, valueOffset: number) => {
        drawText(label, x, currentY, 'bold', 10, COLORS.black);
        drawText(value, x + valueOffset, currentY, 'normal', 10, COLORS.black);
    };

    const identifier = patientIdentifierLabel(patient.taxCode, patient.identifierType);
    field(`${identifier === 'CF' ? 'Codice Fiscale' : identifier}:`, patient.taxCode || 'N/D', leftColX, 30);
    field('Telefono:', patient.phone || 'N/D', rightColX, 25);
    currentY += lineHeight;
    field('Data di Nascita:', patient.birthDate ? new Date(patient.birthDate).toLocaleDateString('it-IT') : 'N/D', leftColX, 30);
    field('Caregiver:', patient.caregiver || 'N/D', rightColX, 25);
    currentY += lineHeight;
    field('Indirizzo:', patient.address || 'N/D', leftColX, 30);
    field('Profilo:', patient.monitoringProfile === 'taken_in_charge' ? 'Presa in Carico' : 'Estemporanea', rightColX, 25);
    currentY += lineHeight;
    const exemptions = readEncryptedList<string>(patient.exemptions);
    const exemptionLines = wrap(exemptions ? exemptions.join(', ') || 'Nessuna registrata' : 'Non leggibili, elenco non riportato', 'normal', 10, PAGE_WIDTH - 58);
    drawText('Esenzioni:', leftColX, currentY, 'bold', 10, COLORS.black);
    drawLines(exemptionLines, leftColX + 30, currentY, 'normal', 10, COLORS.black);
    currentY += exemptionLines.length * lineHeight + 4;

    if (patient.notes) {
        const noteLines = wrap(patient.notes, 'normal', 10, PAGE_WIDTH - 36);
        const noteHeight = Math.max(16, 10 + (noteLines.length * 5));

        ensureSpace(noteHeight + 10);
        page.drawSvgPath(roundedRectPath((PAGE_WIDTH - 28) * POINTS_PER_MM, noteHeight * POINTS_PER_MM, 2 * POINTS_PER_MM), {
            x: 14 * POINTS_PER_MM, y: pdfY(currentY), color: color(COLORS.noteBackground),
        });
        drawText('Note Globali:', 18, currentY + 6, 'bold', 10, COLORS.accent);
        drawLines(noteLines, 18, currentY + 11, 'normal', 10, COLORS.noteText);

        currentY += noteHeight + 6;
    } else {
        currentY += 2;
    }

    const allergies = patientAllergiesSchema.safeParse(patient.allergies ?? []);

    startSection('Allergie', 24);

    if (!allergies.success) {
        renderEmptyState('Allergie non leggibili: elenco non riportato.');
    } else if (allergies.data.length > 0) {
        currentY += 5;
        const lines = allergies.data.flatMap((allergy) => {
            const [first, ...rest] = wrap([allergy.substance, allergyDetail(allergy)].filter(Boolean).join(' · '), 'bold', 10, TABLE_WIDTH - 4);
            return [`• ${first}`, ...rest.map((line) => `   ${line}`)];
        });
        for (const line of lines) {
            ensureSpace(5);
            drawText(line, TABLE_LEFT, currentY, 'bold', 10, COLORS.black);
            currentY += 5;
        }
        currentY += 5;
    } else {
        renderEmptyState('Nessuna allergia registrata.');
    }

    const diagnoses = readPatientDatedRecords<Diagnosis>(patient.diagnoses);

    startSection('Diagnosi ICD', 28);

    if (!diagnoses) {
        renderEmptyState(UNREADABLE_LIST_SUMMARY.diagnoses);
    } else if (diagnoses.length > 0) {
        drawTable({
            head: ['Sistema', 'Codice', 'Descrizione', 'Registrata il'],
            body: diagnoses.map((diagnosis) => [
                diagnosis.system || '-',
                diagnosis.code || '-',
                diagnosis.description || '-',
                formatDate(diagnosis.date),
            ]),
            columns: [{ width: 24 }, { width: 28 }, {}, { width: 24 }],
            theme: stripedTheme(8, 2, COLORS.secondary),
        });
    } else {
        renderEmptyState('Nessuna diagnosi ICD presente.');
    }

    const activeTherapies = therapies.filter(t => t.status === 'active');

    startSection('Terapia Farmacologica Attiva', 24);

    if (activeTherapies.length > 0) {
        drawTable({
            head: ['Farmaco', 'Principio Attivo', 'Posologia', 'Note/Motivazione'],
            body: activeTherapies.map(t => [
                t.drugName,
                t.activePrinciple || '-',
                t.dosage,
                t.motivation || '-',
            ]),
            columns: [{ width: 40, bold: true }, {}, { width: 50 }, {}],
            theme: { ...stripedTheme(9, 2, COLORS.secondary), bodyFill: () => COLORS.white, cellBorder: true },
        });
    } else {
        renderEmptyState('Nessuna terapia attiva registrata.');
    }

    startSection('Diario Clinico (Ultime Attività)', 24);

    const diaryEntries = entries.filter((entry) => entry.type !== 'scale' && !entry.deletedAt).slice(0, 30);

    if (diaryEntries.length > 0) {
        drawTable({
            head: ['Data', 'Tipo', 'Contenuto'],
            body: diaryEntries.map(e => [
                new Date(e.date).toLocaleDateString('it-IT'),
                e.type.toUpperCase(),
                clinicalRichTextToPlainText(e.content),
            ]),
            columns: [{ width: 25 }, { width: 25, bold: true }, {}],
            theme: stripedTheme(9, 3, COLORS.primary),
        });
    } else {
        renderEmptyState('Nessun elemento nel diario clinico.');
    }

    startSection('Osservazioni Codificate (LOINC + UCUM)', 30);

    if (observations.length > 0) {
        drawTable({
            head: ['Data', 'Sistema', 'Codice LOINC', 'Parametro', 'Valore', 'Unità UCUM', 'Note'],
            body: observations.map((observation) => [
                formatDate(observation.observedAt),
                observation.codeSystem || '-',
                observation.code || '-',
                observation.display || '-',
                String(observation.value ?? '-'),
                observation.unitCode || '-',
                observation.notes || '-',
            ]),
            columns: [{ width: 22 }, { width: 18 }, { width: 26 }, {}, { width: 20 }, { width: 18 }, {}],
            theme: plainTheme(8, false),
        });
    } else {
        renderEmptyState('Nessuna osservazione codificata disponibile.');
    }

    startSection('Valutazioni Recenti (Scale)', 24);

    if (lastScales.length > 0) {
        drawTable({
            head: ['Data', 'Scala', 'Score', 'Interpretazione'],
            body: lastScales.map(s => [
                formatDate(s.date),
                String(s.metadata?.title || 'Scala'),
                formatScaleScore(s.metadata?.score),
                [s.metadata?.interpretation || '-', scaleInterpretationVersionLabel(s.metadata)].filter(Boolean).join('\n'),
            ]),
            columns: [{}, {}, {}, {}],
            theme: plainTheme(9, true),
        });
    } else {
        renderEmptyState('Nessuna valutazione recente disponibile.');
    }

    const filename = `Report_${formatPatientNamePart(patient.lastName)}_${formatPatientNamePart(patient.firstName)}_${generatedAt.toISOString().split('T')[0]}.pdf`;
    return { filename, bytes: new Uint8Array(await pdf.save()) };
}

function roundedRectPath(width: number, height: number, radius: number) {
    return `M ${radius} 0 H ${width - radius} A ${radius} ${radius} 0 0 1 ${width} ${radius} V ${height - radius} `
        + `A ${radius} ${radius} 0 0 1 ${width - radius} ${height} H ${radius} A ${radius} ${radius} 0 0 1 0 ${height - radius} `
        + `V ${radius} A ${radius} ${radius} 0 0 1 ${radius} 0 Z`;
}

export async function generatePatientReport(...args: Parameters<typeof buildPatientReport>) {
    const { filename, bytes } = await buildPatientReport(...args);
    const href = URL.createObjectURL(new Blob([bytes], { type: 'application/pdf' }));
    const link = document.createElement('a');
    link.href = href;
    link.download = filename;
    link.click();
    window.setTimeout(() => URL.revokeObjectURL(href), 1000);
}
