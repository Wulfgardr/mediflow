import { formatPatientNamePart, patientDisplayName } from './patient-identity';
import { patientIdentifierLabel } from './patient-identifier-label';
import { readPatientDatedRecords } from './patient-structured-fields';
import { readEncryptedList, UNREADABLE_LIST_SUMMARY } from './encrypted-list';
import { allergyDetail, patientAllergiesSchema } from './patient-allergies';
import { PageSizes, PDFDocument, StandardFonts, rgb, type PDFFont, type PDFPage } from 'pdf-lib';
import { scaleInterpretationVersionLabel } from './scale-history';
import { clinicalRichTextToPlainText } from './clinical-rich-text';
import type { Patient, Diagnosis, ClinicalEntry, Therapy, Observation } from './db';

const formatScaleScore = (score: unknown): string =>
    Number.isFinite(score) || (typeof score === 'string' && score) ? String(score) : '-';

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
    empty: string;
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
    const date = new Date(value || Number.NaN);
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
        Array.from(printable(text)).reduce((width, character) => width + fonts[style].widthOfTextAtSize(character, fontSize), 0) / POINTS_PER_MM;
    const lineHeightOf = (fontSize: number) => fontSize / POINTS_PER_MM * LINE_HEIGHT_FACTOR;

    const wrap = (text: string, style: FontStyle, fontSize: number, maxWidth: number) =>
        text.normalize('NFC').split(/\r\n|\r|\n/).flatMap((paragraph) => {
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
    const drawRect = (x: number, y: number, width: number, height: number, fill: Color | null, bordered = false) => {
        page.drawRectangle({
            x: x * POINTS_PER_MM, y: pdfY(y + height), width: width * POINTS_PER_MM, height: height * POINTS_PER_MM,
            color: fill ? color(fill) : undefined,
            ...(bordered && { borderColor: color(COLORS.tableLine), borderWidth: 0.1 * POINTS_PER_MM }),
        });
    };

    const topMargin = 20;
    const bottomMargin = 18;
    const generatedAt = new Date();

    let currentY = 27;
    const ensureSpace = (minimumHeight: number) => {
        if (currentY + minimumHeight > PAGE_HEIGHT - bottomMargin) {
            addPage();
            currentY = topMargin;
        }
    };
    const flowLines = (lines: string[], x: number, style: FontStyle, fontSize: number, textColor: Color, step = lineHeightOf(fontSize)) => {
        for (const line of lines) {
            ensureSpace(step);
            drawText(line, x, currentY, style, fontSize, textColor);
            currentY += step;
        }
    };

    drawRect(0, 0, PAGE_WIDTH, 5, COLORS.primary);
    drawText('Scheda Clinica', 14, 20, 'bold', 22, COLORS.text);
    const generatedLabel = `Generato il: ${generatedAt.toLocaleDateString('it-IT')} alle ${generatedAt.toLocaleTimeString('it-IT')}`;
    drawText(generatedLabel, PAGE_WIDTH - 14 - widthOf(generatedLabel, 'normal', 8), 20, 'normal', 8, COLORS.lightText);
    flowLines(wrap(patientDisplayName(patient), 'normal', 14, TABLE_WIDTH), 14, 'normal', 14, COLORS.lightText);
    currentY += 5 - lineHeightOf(14);
    page.drawLine({
        start: { x: 14 * POINTS_PER_MM, y: pdfY(currentY) }, end: { x: (PAGE_WIDTH - 14) * POINTS_PER_MM, y: pdfY(currentY) },
        thickness: 0.2 * POINTS_PER_MM, color: color(COLORS.rule),
    });
    currentY += 8;

    const startSection = (title: string, minimumHeight: number) => {
        ensureSpace(minimumHeight);
        drawText(title, 14, currentY, 'bold', 12, COLORS.primary);
        currentY += 2;
    };

    const renderEmptyState = (message: string) => {
        drawText(message, 14, currentY + 6, 'italic', 10, COLORS.lightText);
        currentY += 16;
    };

    const drawTable = ({ head, body, columns, theme, empty }: ReportTable) => {
        if (body.length === 0) return renderEmptyState(empty);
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
            const wrapped = Math.max(AUTO_COLUMN_MIN_WIDTH, ...measured.map((cell) => cell.content));
            return {
                width: column.width ?? wrapped,
                wrapped,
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
        const resizable = sizing.filter((_, columnIndex) => columns[columnIndex]?.width === undefined);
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
        const drawRow = (lines: string[][], height: number, style: (columnIndex: number) => FontStyle, fill: Color | null, textColor: Color, bordered: boolean) => {
            let x = TABLE_LEFT;
            lines.forEach((cellLines, columnIndex) => {
                if (fill || bordered) drawRect(x, y, widths[columnIndex], height, fill, bordered);
                drawLines(cellLines, x + padding, y + padding + fontSize / POINTS_PER_MM * (2 - LINE_HEIGHT_FACTOR), style(columnIndex), fontSize, textColor);
                x += widths[columnIndex];
            });
            y += height;
        };
        const drawHead = () => drawRow(headLines, headHeight, headStyle, theme.headFill, theme.headText, false);
        const closeTablePage = () => {
            if (theme.tableBorder) drawRect(TABLE_LEFT, tableTop, TABLE_WIDTH, y - tableTop, null, true);
        };
        const startTablePage = () => {
            addPage();
            tableTop = TABLE_MARGIN;
            y = TABLE_MARGIN;
        };
        const continueOnNextPage = () => {
            closeTablePage();
            startTablePage();
            drawHead();
        };

        if (y + TABLE_MARGIN + headHeight > PAGE_HEIGHT) startTablePage();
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
                    drawRow(lines, height, bodyStyle, fill, theme.bodyText, theme.cellBorder);
                    return;
                }
                if (minimumRowHeight >= remaining && minimumRowHeight <= maxBodyHeight) {
                    continueOnNextPage();
                    continue;
                }
                const fitting = Math.max(0, Math.floor((remaining - 2 * padding) / lineHeight));
                const current = lines.map((cellLines) => cellLines.slice(0, fitting));
                drawRow(current, Math.min(heightOf(current), remaining), bodyStyle, fill, theme.bodyText, theme.cellBorder);
                lines = lines.map((cellLines) => cellLines.slice(fitting));
                continueOnNextPage();
            }
        });
        closeTablePage();
        currentY = y + 8;
    };

    const bodyLine = lineHeightOf(10);
    const left = { x: 14, offset: 30, width: PAGE_WIDTH / 2 - 38 };
    const right = { x: PAGE_WIDTH / 2 + 10, offset: 25, width: PAGE_WIDTH / 2 - 49 };
    const fieldRow = (...fields: { label: string; value: string; column: typeof left }[]) => {
        const columns = fields.map(({ label, value, column }) => ({ label, column, lines: wrap(value, 'normal', 10, column.width) }));
        for (let index = 0; index < Math.max(...columns.map(({ lines }) => lines.length)); index += 1) {
            ensureSpace(bodyLine);
            for (const { label, column, lines } of columns) {
                drawLines([label].slice(index), column.x, currentY, 'bold', 10, COLORS.black);
                drawLines(lines.slice(index, index + 1), column.x + column.offset, currentY, 'normal', 10, COLORS.black);
            }
            currentY += bodyLine;
        }
        currentY += 6 - bodyLine;
    };

    const identifier = patientIdentifierLabel(patient.taxCode, patient.identifierType);
    fieldRow({ label: `${identifier === 'CF' ? 'Codice Fiscale' : identifier}:`, value: patient.taxCode || 'N/D', column: left },
        { label: 'Telefono:', value: patient.phone || 'N/D', column: right });
    fieldRow({ label: 'Data di Nascita:', value: formatDate(patient.birthDate), column: left },
        { label: 'Caregiver:', value: patient.caregiver || 'N/D', column: right });
    fieldRow({ label: 'Indirizzo:', value: patient.address || 'N/D', column: left },
        { label: 'Profilo:', value: patient.monitoringProfile === 'taken_in_charge' ? 'Presa in Carico' : 'Estemporanea', column: right });
    const exemptions = readEncryptedList<string>(patient.exemptions);
    fieldRow({ label: 'Esenzioni:', value: exemptions ? exemptions.join(', ') || 'Nessuna registrata' : 'Non leggibili, elenco non riportato', column: { ...left, width: PAGE_WIDTH - 58 } });
    currentY += 4;

    let noteLines = patient.notes ? wrap(patient.notes, 'normal', 10, PAGE_WIDTH - 36) : [];
    let noteLabel = 'Note Globali:';
    while (noteLines.length > 0) {
        ensureSpace(16);
        const textTop = noteLabel ? 11 : 6;
        const fitting = noteLines.slice(0, Math.floor((PAGE_HEIGHT - bottomMargin - currentY - textTop) / bodyLine));
        const noteHeight = Math.max(16, textTop + fitting.length * bodyLine);
        page.drawSvgPath(roundedRectPath(TABLE_WIDTH * POINTS_PER_MM, noteHeight * POINTS_PER_MM, 2 * POINTS_PER_MM), {
            x: 14 * POINTS_PER_MM, y: pdfY(currentY), color: color(COLORS.noteBackground),
        });
        drawText(noteLabel, 18, currentY + 6, 'bold', 10, COLORS.accent);
        drawLines(fitting, 18, currentY + textTop, 'normal', 10, COLORS.noteText);
        noteLines = noteLines.slice(fitting.length);
        noteLabel = '';
        currentY += noteHeight + 4;
    }
    currentY += 2;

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
        flowLines(lines, TABLE_LEFT, 'bold', 10, COLORS.black, 5);
        currentY += 5;
    } else {
        renderEmptyState('Nessuna allergia registrata.');
    }

    const diagnoses = readPatientDatedRecords<Diagnosis>(patient.diagnoses);

    startSection('Diagnosi ICD', 28);

    drawTable({
        head: ['Sistema', 'Codice', 'Descrizione', 'Registrata il'],
        body: (diagnoses ?? []).map((diagnosis) => [
            diagnosis.system || '-',
            diagnosis.code || '-',
            diagnosis.description || '-',
            formatDate(diagnosis.date),
        ]),
        columns: [{ width: 24 }, { width: 28 }, {}, { width: 24 }],
        theme: stripedTheme(8, 2, COLORS.secondary),
        empty: diagnoses ? 'Nessuna diagnosi ICD presente.' : UNREADABLE_LIST_SUMMARY.diagnoses,
    });

    const activeTherapies = therapies.filter(t => t.status === 'active');

    startSection('Terapia Farmacologica Attiva', 24);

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
        empty: 'Nessuna terapia attiva registrata.',
    });

    startSection('Diario Clinico (Ultime Attività)', 24);

    const diaryEntries = entries.filter((entry) => entry.type !== 'scale' && !entry.deletedAt).slice(0, 30);

    drawTable({
        head: ['Data', 'Tipo', 'Contenuto'],
        body: diaryEntries.map(e => [
            new Date(e.date).toLocaleDateString('it-IT'),
            e.type.toUpperCase(),
            clinicalRichTextToPlainText(e.content),
        ]),
        columns: [{ width: 25 }, { width: 25, bold: true }, {}],
        theme: stripedTheme(9, 3, COLORS.primary),
        empty: 'Nessun elemento nel diario clinico.',
    });

    startSection('Osservazioni Codificate (LOINC + UCUM)', 30);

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
        empty: 'Nessuna osservazione codificata disponibile.',
    });

    startSection('Valutazioni Recenti (Scale)', 24);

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
        empty: 'Nessuna valutazione recente disponibile.',
    });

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
