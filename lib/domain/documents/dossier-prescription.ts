import { z } from 'zod';
import { isValidItalianTaxCodeChecksum } from './document-identity-resolution';
import { readDossierStepMap, type DossierStep, type DossierStepBounds, type DossierStepMap } from './dossier-step-map';

export const DOSSIER_PRESCRIPTION_FIELDS = ['subject', 'nre', 'date', 'kind', 'description', 'quantity', 'code'] as const;
export type DossierPrescriptionField = typeof DOSSIER_PRESCRIPTION_FIELDS[number];
type PrescriptionKind = 'medication' | 'service';
type CitationField = DossierPrescriptionField | 'prescriber' | 'total';

export interface DossierPrescriptionCitation {
    readonly sourceSha256: string;
    readonly page: number;
    readonly stepId: string;
    readonly bounds: DossierStepBounds;
    readonly field: CitationField;
}

interface CitedValue<T> {
    readonly value: T;
    readonly citations: readonly DossierPrescriptionCitation[];
}

export interface DossierPrescriptionIssue {
    readonly code: 'missing' | 'unreadable' | 'conflict' | 'outside_cell' | 'ocr_unverified' | 'incomplete_page'
        | 'unrecognized_page' | 'no_rows' | 'role_conflict' | 'multiple_subjects' | 'unassigned_subject_code' | 'ambiguous_layout'
        | 'unavailable_map' | 'invalid_profiles' | 'not_prescription' | 'unrecognized_layout' | 'uncertain_status'
        | 'unresolved_table_text';
    readonly field?: CitationField;
    readonly page?: number;
    readonly citations?: readonly DossierPrescriptionCitation[];
}

export interface DossierPrescriptionHeader {
    readonly id: string;
    readonly sourceSha256: string;
    readonly page: number;
    readonly profile: string;
    readonly fields: {
        readonly subject: CitedValue<string> | null;
        readonly nre: CitedValue<string> | null;
        readonly date: CitedValue<string> | null;
        readonly kind: CitedValue<PrescriptionKind> | null;
    };
    readonly prescriber: CitedValue<string> | null;
    readonly issues: readonly DossierPrescriptionIssue[];
}

export interface DossierPrescriptionRow extends DossierPrescriptionHeader {
    readonly role: 'prescribed_medication' | 'requested_service' | null;
    readonly additionalCodes?: readonly (CitedValue<string> & { readonly role: 'regional' })[];
    readonly fields: DossierPrescriptionHeader['fields'] & {
        readonly description: CitedValue<string> | null;
        readonly quantity: CitedValue<number> | null;
        readonly code: CitedValue<string> | null;
    };
}

export interface DossierPrescriptionRead {
    readonly status: 'recognized' | 'unrecognized' | 'excluded' | 'unreadable';
    readonly headers: readonly DossierPrescriptionHeader[];
    readonly rows: readonly DossierPrescriptionRow[];
    readonly issues: readonly DossierPrescriptionIssue[];
}

const coordinate = z.number().min(0).max(1);
const boxSchema = z.tuple([coordinate, coordinate, coordinate, coordinate])
    .refine(([left, top, right, bottom]) => left < right && top < bottom);
const rowSchema = z.strictObject({
    description: boxSchema,
    quantity: boxSchema,
    code: boxSchema.optional(),
});
const markerSchema = z.strictObject({
    text: z.string().trim().min(2).max(80),
    kind: z.enum(['medication', 'service']),
});
const fieldLabel = z.string().trim().min(2).max(80);
const positionedLabelSchema = z.strictObject({ text: fieldLabel, box: boxSchema });
const delimitersSchema = z.enum(['asterisks', 'parentheses', 'brackets', 'angle_quotes', 'double_quotes']);
const codeFormatSchema = z.enum(['aic', 'service_dotted', 'service_local', 'equivalence_group']);
const fieldLabelsSchema = z.strictObject({
    subject: fieldLabel.optional(),
    nre: fieldLabel.optional(),
    date: fieldLabel.optional(),
    prescriber: fieldLabel.optional(),
    kind: fieldLabel.optional(),
    total: fieldLabel.optional(),
});
const profileSchema = z.strictObject({
    id: z.string().regex(/^[a-z0-9][a-z0-9._-]{0,62}:v[1-9][0-9]{0,3}$/u),
    anchors: z.array(z.strictObject({ text: z.string().trim().min(2).max(160), box: boxSchema })).min(4).max(16),
    subject: boxSchema,
    nre: boxSchema,
    date: boxSchema,
    prescriber: boxSchema,
    total: boxSchema.optional(),
    kind: boxSchema.optional(),
    fieldLabels: fieldLabelsSchema.optional(),
    fieldDelimiters: z.strictObject({
        subject: delimitersSchema.optional(),
        nre: delimitersSchema.optional(),
        prescriber: delimitersSchema.optional(),
    }).optional(),
    nreMaxGap: z.number().min(0).max(0.1).optional(),
    nreParts: z.array(z.strictObject({ prefix: boxSchema, serial: boxSchema })).min(1).max(4).optional(),
    dateLabel: positionedLabelSchema.optional(),
    kindMarkers: z.array(markerSchema).max(12).optional(),
    codeMarkers: z.array(markerSchema).max(12).optional(),
    bareCode: z.strictObject({
        position: z.enum(['prefix', 'suffix', 'column']),
        formats: z.array(codeFormatSchema).min(1).max(3),
    }).optional(),
    regionalCode: z.strictObject({ format: z.enum(['service_dotted', 'service_local']) }).optional(),
    inlineCode: z.literal('aic').optional(),
    rows: z.array(rowSchema).min(1).max(24).optional(),
    table: rowSchema.extend({ maxLineGap: z.number().gt(0).max(0.06).optional() }).optional(),
});
type Box = z.infer<typeof boxSchema>;
export type DossierPrescriptionProfile = z.infer<typeof profileSchema>;

export const DOSSIER_PRESCRIPTION_PUBLIC_PROFILE_ID = 'dm-2011-allegato-2:v1';

const publicProfile: DossierPrescriptionProfile = {
    id: DOSSIER_PRESCRIPTION_PUBLIC_PROFILE_ID,
    anchors: [
        { text: 'SERVIZIO SANITARIO NAZIONALE', box: [0.105, 0.18, 0.534, 0.208] },
        { text: 'DATI DELL’ASSISTITO', box: [0.105, 0.214, 0.495, 0.233] },
        { text: 'Codice Fiscale', box: [0.105, 0.24, 0.32, 0.268] },
        { text: 'PRESCRIZIONE', box: [0.105, 0.44, 0.495, 0.46] },
        { text: 'Descrizione', box: [0.105, 0.467, 0.369, 0.486] },
        { text: 'Quantità', box: [0.369, 0.467, 0.452, 0.486] },
        { text: 'Data', box: [0.46, 0.763, 0.528, 0.781] },
        { text: 'Codice Fiscale del medico', box: [0.31, 0.781, 0.528, 0.798] },
    ],
    nre: [0.535, 0.179, 0.905, 0.216],
    subject: [0.32, 0.241, 0.535, 0.268],
    date: [0.528, 0.764, 0.905, 0.781],
    prescriber: [0.528, 0.781, 0.905, 0.798],
    total: [0.37, 0.538, 0.451, 0.551],
    rows: [[0.486, 0.499], [0.499, 0.512], [0.512, 0.525], [0.525, 0.538]].map(([top, bottom]) => ({
        description: [0.108, top, 0.37, bottom],
        quantity: [0.37, top, 0.451, bottom],
    })),
};

function overlaps(left: Box, right: Box): boolean {
    return left[0] < right[2] && right[0] < left[2] && left[1] < right[3] && right[1] < left[3];
}

function contains(outer: Box, inner: Box): boolean {
    return inner[0] >= outer[0] && inner[1] >= outer[1] && inner[2] <= outer[2] && inner[3] <= outer[3];
}

const tidy = (text: string) => text.replace(/\s+/gu, ' ').trim();
const anchorText = (text: string) => tidy(text).replace(/’/gu, "'").toUpperCase();

function validProfile(profile: DossierPrescriptionProfile): boolean {
    const { anchors, subject, nre, nreParts, date, dateLabel, prescriber, kind, total, rows, table, bareCode } = profile;
    if (Boolean(rows) === Boolean(table) || (profile.kindMarkers?.length && !kind)) return false;
    const bands = rows ?? (table ? [table] : []);
    if (bareCode?.position === 'column' && !bands.every(({ code }) => code !== undefined)) return false;
    if (bareCode && new Set(bareCode.formats).size !== bareCode.formats.length) return false;
    if (bareCode?.formats.includes('equivalence_group') && (bareCode.position !== 'prefix' || profile.inlineCode !== 'aic')) return false;
    if (nreParts) {
        const parts = nreParts.flatMap(({ prefix, serial }) => [prefix, serial]);
        if (profile.nreMaxGap !== undefined || profile.fieldLabels?.nre
            || nreParts.some(({ prefix, serial }) => prefix[2] > serial[0] || prefix[1] >= serial[3] || serial[1] >= prefix[3])
            || parts.some((part, index) => !contains(nre, part) || parts.slice(index + 1).some((other) => overlaps(part, other)))) return false;
    }
    if (dateLabel && (profile.fieldLabels?.date || dateLabel.box[2] > date[0]
        || dateLabel.box[1] >= date[3] || dateLabel.box[3] <= date[1])) return false;
    if ([profile.kindMarkers, profile.codeMarkers].some((markers) => markers &&
        new Set(markers.map(({ text }) => anchorText(text))).size !== markers.length)) return false;
    if (profile.kindMarkers?.some(({ text, kind: role }) => publicKind(text) !== null && publicKind(text) !== role)
        || profile.codeMarkers?.some(({ text, kind: role }) => standardCodeMarkers.some((marker) =>
            marker.kind !== null && anchorText(marker.text) === anchorText(text) && marker.kind !== role))) return false;
    const boxes = [subject, nre, date, prescriber, ...[kind, total].filter((box): box is Box => box !== undefined), ...bands.flatMap((row) =>
        [row.description, row.quantity, ...(row.code ? [row.code] : [])])];
    return new Set(anchors.map(({ text }) => anchorText(text))).size === anchors.length
        && (!dateLabel || !boxes.some((box) => overlaps(box, dateLabel.box)))
        && boxes.every((box, index) => !boxes.slice(index + 1).some((other) => overlaps(box, other))
            && !anchors.some((anchor) => overlaps(box, anchor.box)))
        && bands.every(({ description, quantity, code }, index) =>
            description[1] === quantity[1] && description[3] === quantity[3]
            && (!code || (description[1] === code[1] && description[3] === code[3]))
            && (index === 0 || bands[index - 1].description[3] <= description[1]));
}

export function readDossierPrescriptionProfiles(input: unknown): DossierPrescriptionProfile[] | undefined {
    const result = z.array(profileSchema).max(8).safeParse(input);
    if (!result.success || !result.data.every(validProfile)) return undefined;
    const ids = result.data.map(({ id }) => id);
    return ids.includes(publicProfile.id) || new Set(ids).size !== ids.length ? undefined : result.data;
}

type LocatedStep = DossierStep & { bounds: DossierStepBounds };
interface PageContext {
    sourceSha256: string;
    page: number;
    steps: readonly LocatedStep[];
}

function boundsBox({ x, y, width, height }: DossierStepBounds): Box {
    return [x, y, x + width, y + height];
}

function inside(step: LocatedStep, box: Box): boolean {
    return contains(box, boundsBox(step.bounds));
}

function matchesProfile(page: PageContext, profile: DossierPrescriptionProfile): boolean {
    return profile.anchors.every(({ text, box }) => cell(page, box).lines
        .filter((line) => anchorText(lineText(line)) === anchorText(text)).length === 1);
}

function citations(context: PageContext, field: CitationField, steps: readonly LocatedStep[]): DossierPrescriptionCitation[] {
    return steps.map(({ id, bounds }) => ({ sourceSha256: context.sourceSha256, page: context.page, stepId: id, bounds, field }));
}

function centerY({ bounds }: LocatedStep): number {
    return bounds.y + bounds.height / 2;
}

function isSameLine(left: LocatedStep, right: LocatedStep): boolean {
    return Math.abs(centerY(left) - centerY(right)) < Math.min(left.bounds.height, right.bounds.height) * 0.45;
}

function cellLines(steps: readonly LocatedStep[]): LocatedStep[][] {
    const lines: LocatedStep[][] = [];
    for (const step of [...steps].sort((a, b) => centerY(a) - centerY(b) || a.bounds.x - b.bounds.x)) {
        const last = lines.at(-1);
        if (last && isSameLine(last[0], step)) last.push(step);
        else lines.push([step]);
    }
    return lines.map((line) => line.sort((a, b) => a.bounds.x - b.bounds.x));
}

function printedLine(steps: readonly LocatedStep[]) {
    let text = '';
    const spans = steps.map((step, index) => {
        if (index && step.bounds.x > steps[index - 1].bounds.x + steps[index - 1].bounds.width + 0.0007) text += ' ';
        const start = text.length;
        text += tidy(step.text);
        return { step, start, end: text.length };
    });
    return { text, spans };
}

const lineText = (steps: readonly LocatedStep[]) => printedLine(steps).text;

function printedCell(lines: readonly LocatedStep[][]) {
    let text = '';
    const breaks: number[] = [];
    const spans = lines.flatMap((line, index) => {
        if (index) {
            breaks.push(text.length);
            text += ' ';
        }
        const offset = text.length;
        const printed = printedLine(line);
        text += printed.text;
        return printed.spans.map(({ step, start, end }) => ({ step, start: start + offset, end: end + offset }));
    });
    return { text, spans, breaks };
}

type RowBand = z.infer<typeof rowSchema>;

function describesOwnCode(steps: readonly LocatedStep[], profile: DossierPrescriptionProfile): boolean {
    if (!steps.length) return false;
    const printed = printedLine(steps);
    const mentions = interleavedCodes(printed.text, profile);
    return mentions.some(({ value, equivalenceGroup }) => value && !equivalenceGroup)
        || (profile.inlineCode === 'aic' && inlineAicMentions(printed, mentions).length > 0);
}

function prescriptionBands(context: PageContext, profile: DossierPrescriptionProfile): RowBand[] {
    const table = profile.table;
    if (!table) return profile.rows ?? [];
    const cells = [table.description, table.quantity, ...(table.code ? [table.code] : [])];
    const columnSteps = context.steps.filter((step) => cells.some((box) => overlaps(boundsBox(step.bounds), box)));
    const lines = cellLines(columnSteps);
    const groups: { top: number; bottom: number; center: number; columns: number }[] = [];
    for (const line of lines) {
        const [first] = line;
        const top = Math.min(...line.map(({ bounds }) => bounds.y));
        const bottom = Math.max(...line.map(({ bounds }) => bounds.y + bounds.height));
        const center = centerY(first);
        const code = table.code;
        const columns = Number(line.some((step) => inside(step, table.quantity)))
            + 2 * Number(code !== undefined && line.some((step) => inside(step, code))
                || describesOwnCode(line.filter((step) => inside(step, table.description)), profile));
        const previous = groups.at(-1);
        if (previous && table.maxLineGap !== undefined && center - previous.center <= table.maxLineGap && !(previous.columns & columns)) {
            previous.bottom = Math.max(previous.bottom, bottom);
            previous.center = center;
            previous.columns |= columns;
        } else groups.push({ top, bottom, center, columns });
    }
    return groups.map((group, index) => {
        const above = groups[index - 1];
        const below = groups[index + 1];
        const top = above ? (above.bottom + group.top) / 2 : table.description[1];
        const bottom = below ? (group.bottom + below.top) / 2 : table.description[3];
        const band = ([left, , right]: Box): Box => [left, top, right, bottom];
        return { description: band(table.description), quantity: band(table.quantity), ...(table.code ? { code: band(table.code) } : {}) };
    });
}

const bandCells = ({ description, quantity, code }: RowBand): Box[] => [description, quantity, ...(code ? [code] : [])];

function tableArea(profile: DossierPrescriptionProfile): Box {
    const cells = profile.table ? bandCells(profile.table) : (profile.rows ?? []).flatMap(bandCells);
    return [Math.min(...cells.map((box) => box[0])), Math.min(...cells.map((box) => box[1])),
        Math.max(...cells.map((box) => box[2])), Math.max(...cells.map((box) => box[3]))];
}

interface TableSlot {
    readonly top: number;
    readonly rowId?: string;
    readonly unresolved: readonly DossierPrescriptionCitation[];
}

const completeRow = ({ fields }: DossierPrescriptionRow) => Boolean(fields.description && fields.quantity && fields.code);

function tableSlots(context: PageContext, profile: DossierPrescriptionProfile, bands: readonly RowBand[],
    rows: readonly (DossierPrescriptionRow | undefined)[]): TableSlot[] {
    const area = tableArea(profile);
    const assigned = (step: LocatedStep, band: RowBand) => bandCells(band).some((box) => inside(step, box));
    const touching = (step: LocatedStep, band: RowBand) => bandCells(band).some((box) => overlaps(boundsBox(step.bounds), box));
    const banded = bands.flatMap((band, index): TableSlot[] => {
        const row = rows[index];
        if (!row) return [];
        const own = completeRow(row) ? [] : context.steps.filter((step) => touching(step, band));
        return [{ top: band.description[1], rowId: row.id, unresolved: citations(context, 'description', own) }];
    });
    const loose = context.steps.filter((step) => overlaps(boundsBox(step.bounds), area) && !bands.some((band) => assigned(step, band)))
        .map((step): TableSlot => ({ top: centerY(step), unresolved: citations(context, 'description', [step]) }));
    return [...banded, ...loose].sort((a, b) => a.top - b.top);
}

function unresolvedNeighbours(slots: readonly TableSlot[]): Map<string, DossierPrescriptionCitation[]> {
    const blocked = new Map<string, DossierPrescriptionCitation[]>();
    slots.forEach(({ unresolved }, index) => {
        if (!unresolved.length) return;
        for (const rowId of [slots[index - 1], slots[index], slots[index + 1]].flatMap((slot) => slot?.rowId ? [slot.rowId] : [])) {
            blocked.set(rowId, [...blocked.get(rowId) ?? [], ...unresolved]);
        }
    });
    return blocked;
}

function cell(context: PageContext, box: Box) {
    const steps = context.steps.filter((step) => inside(step, box));
    const crossing = context.steps.filter((step) => !inside(step, box) && overlaps(boundsBox(step.bounds), box));
    return { steps, crossing, lines: cellLines(steps) };
}

function issue(context: PageContext, field: CitationField, code: DossierPrescriptionIssue['code'], steps: readonly LocatedStep[]) {
    return { code, field, page: context.page, ...(steps.length ? { citations: citations(context, field, steps) } : {}) };
}

const subjectCode = (text: string): string | null => isValidItalianTaxCodeChecksum(text.toUpperCase()) ? text.toUpperCase() : null;
const nreCode = (text: string, delimiters: keyof typeof fieldDelimiters = 'asterisks'): string | null => {
    const content = text.toUpperCase().replace(/^NRE(?:\s*[:=]\s*|\s+)/u, '');
    const value = unwrapField(content, delimiters).replace(/ /gu, '');
    return /^\d{3}[A-Z0-9]{2}\d{10}$/u.test(value) ? value : null;
};

const fieldDelimiters = {
    asterisks: ['*', '*'],
    parentheses: ['(', ')'],
    brackets: ['[', ']'],
    angle_quotes: ['«', '»'],
    double_quotes: ['“', '”'],
} as const satisfies Record<z.infer<typeof delimitersSchema>, readonly [string, string]>;

function unwrapField(value: string, delimiters: keyof typeof fieldDelimiters | undefined) {
    if (!delimiters) return value;
    const [open, close] = fieldDelimiters[delimiters];
    return value.startsWith(open) && value.endsWith(close) ? value.slice(open.length, -close.length).trim() : value;
}

function prescriptionDate(text: string): string | null {
    const match = /^(?:(\d{2})\/(\d{2})\/(\d{4})|(\d{4})-(\d{2})-(\d{2}))$/u.exec(text);
    if (!match) return null;
    const value = match[4] ? text : `${match[3]}-${match[2]}-${match[1]}`;
    const date = new Date(value);
    return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value ? value : null;
}

function prescriptionQuantity(text: string): number | null {
    return /^\d+$/u.test(text) && Number.isSafeInteger(Number(text)) && Number(text) > 0 ? Number(text) : null;
}

function publicKind(text: string): PrescriptionKind | null {
    const value = anchorText(text);
    if (['FARMACO', 'FARMACI', 'FARMACEUTICA'].includes(value)) return 'medication';
    if (['PRESTAZIONE', 'PRESTAZIONI', 'SPECIALISTICA'].includes(value)) return 'service';
    return null;
}

function statedKind(text: string, profile: DossierPrescriptionProfile): PrescriptionKind | null {
    return publicKind(text) ?? profile.kindMarkers?.find((marker) => anchorText(marker.text) === anchorText(text))?.kind ?? null;
}

function readScalar<T>(context: PageContext, field: CitationField, contents: ReturnType<typeof cell>, parse: (text: string) => T | null,
    issues: DossierPrescriptionIssue[], optional = false, maxGap?: number): CitedValue<T> | null {
    const { steps, crossing, lines } = contents;
    if (crossing.length) {
        issues.push(issue(context, field, 'outside_cell', [...steps, ...crossing]));
        return null;
    }
    if (!steps.length) {
        if (!optional) issues.push(issue(context, field, 'missing', []));
        return null;
    }
    const values = lines.map((line) => line.some(({ bounds }, index) => index > 0 && maxGap !== undefined
        && bounds.x - (line[index - 1].bounds.x + line[index - 1].bounds.width) > maxGap) ? null : parse(lineText(line)));
    if (new Set(values.filter((value) => value !== null)).size > 1 || (field === 'quantity' && lines.length > 1)) {
        issues.push(issue(context, field, 'conflict', steps));
        return null;
    }
    if (values[0] === null || values.includes(null)) {
        issues.push(issue(context, field, 'unreadable', steps));
        return null;
    }
    return { value: values[0], citations: citations(context, field, steps) };
}

function readSplitNre(context: PageContext, profile: DossierPrescriptionProfile, issues: DossierPrescriptionIssue[]): CitedValue<string> | null {
    const pairs = profile.nreParts!.map(({ prefix, serial }) => [cell(context, prefix), cell(context, serial)] as const)
        .filter((pair) => pair.some(({ steps, crossing }) => steps.length || crossing.length));
    const values = pairs.map(([prefix, serial]) => {
        const parse = (pattern: RegExp) => (text: string) => {
            const value = unwrapField(text, profile.fieldDelimiters?.nre).toUpperCase();
            return pattern.test(value) ? value : null;
        };
        const left = readScalar(context, 'nre', prefix, parse(/^\d{3}[A-Z0-9]{2}$/u), issues);
        const right = readScalar(context, 'nre', serial, parse(/^\d{10}$/u), issues);
        if (!left || !right) return null;
        if (prefix.lines.length !== 1 || serial.lines.length !== 1 || !isSameLine(prefix.lines[0][0], serial.lines[0][0])) {
            issues.push(issue(context, 'nre', 'conflict', [...prefix.steps, ...serial.steps]));
            return null;
        }
        return { value: left.value + right.value, citations: [...left.citations, ...right.citations] };
    });
    if (!values.length) issues.push(issue(context, 'nre', 'missing', []));
    const first = values[0];
    if (!first || values.some((value) => !value)) return null;
    if (values.some((value) => value?.value !== first.value)) {
        issues.push(issue(context, 'nre', 'conflict', pairs.flatMap((pair) => pair.flatMap(({ steps }) => steps))));
        return null;
    }
    return { value: first.value, citations: values.flatMap((value) => value?.citations ?? []) };
}

function readPositionedDate(context: PageContext, box: Box, label: z.infer<typeof positionedLabelSchema>,
    issues: DossierPrescriptionIssue[]): CitedValue<string> | null {
    const contents = cell(context, label.box);
    const matches = contents.lines.filter((line) => anchorText(lineText(line)).replace(/\s*:$/u, '') === anchorText(label.text));
    if (matches.length !== 1 || contents.crossing.some((step) => matches.some(([first]) => isSameLine(first, step)))) {
        issues.push(issue(context, 'date', matches.length > 1 ? 'conflict'
            : contents.steps.length ? 'unreadable' : contents.crossing.length ? 'outside_cell' : 'missing',
        [...contents.steps, ...contents.crossing]));
        return null;
    }
    const [line] = matches;
    const sameLine = { ...context, steps: context.steps.filter((step) => !line.includes(step) && isSameLine(line[0], step)) };
    return readScalar(context, 'date', cell(sameLine, box), prescriptionDate, issues);
}

const uncertainStatus = /^(?:(?:PRESCRIZIONE|RICETTA)\s+)?(?:BOZZA|ANNULLAT[AO]|REVOCAT[AO]|SOSPES[AO])\b/u;
const standardCodeMarkers: readonly { text: string; kind: PrescriptionKind | null }[] = [
    { text: 'AIC', kind: 'medication' },
    { text: 'Codice farmaco', kind: 'medication' },
    { text: 'Codice prestazione', kind: 'service' },
    { text: 'Codice', kind: null },
];

function indicatedCode(text: string, kind: PrescriptionKind | null): string | null {
    const value = text.toUpperCase().trim();
    if (kind === 'medication') return /^\d{9}$/u.test(value) ? value : null;
    return /^(?=.*\d)[A-Z0-9]{1,16}(?:[.-][A-Z0-9]{1,12}){0,3}$/u.test(value) ? value : null;
}

function formatKind(text: string, format: z.infer<typeof codeFormatSchema>): PrescriptionKind | null {
    if (format === 'aic') return /^\d{9}$/u.test(text) ? 'medication' : null;
    if (format === 'equivalence_group') return /^[0-9A-Z]{3}$/u.test(text) ? 'medication' : null;
    if (format === 'service_dotted') return /^\d{2}\.\d{1,2}[A-Z]?(?:\.[A-Z0-9]{1,4}){0,2}$/iu.test(text) ? 'service' : null;
    return indicatedCode(text, 'service') ? 'service' : null;
}

function bareCodeKind(text: string, profile: DossierPrescriptionProfile): PrescriptionKind | null {
    const kinds = new Set(profile.bareCode?.formats.map((format) => formatKind(text, format)).filter(Boolean));
    return kinds.size === 1 ? [...kinds][0] ?? null : null;
}

type PrintedCell = ReturnType<typeof printedCell>;
type TextSpan = { start: number; end: number };

function spanSteps(printed: PrintedCell, ...ranges: TextSpan[]): LocatedStep[] {
    return printed.spans.filter(({ start, end }) => ranges.some((range) => start < range.end && end > range.start)).map(({ step }) => step);
}

interface CodeMention extends TextSpan {
    value: string;
    kind: PrescriptionKind | null;
    inlineAic?: true;
    equivalenceGroup?: true;
    regional?: { value: string; span: TextSpan };
}

const escapeLiteral = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');

function interleavedCodes(text: string, profile: DossierPrescriptionProfile): CodeMention[] {
    const markers = new Map(standardCodeMarkers.map((marker) => [anchorText(marker.text), marker.kind]));
    for (const marker of profile.codeMarkers ?? []) markers.set(anchorText(marker.text), marker.kind);
    const alternatives = [...markers.keys()].sort((a, b) => b.length - a.length).map(escapeLiteral).join('|');
    const pattern = new RegExp(`(?<![\\p{L}\\p{N}])(${alternatives})(?=$|[\\s:=])`, 'giu');
    const labelled = [...text.matchAll(pattern)].map((match): CodeMention => {
        const start = match.index;
        const labelEnd = start + match[0].length;
        const rest = text.slice(labelEnd);
        const separator = /^\s*[:=]?\s*/u.exec(rest)?.[0].length ?? 0;
        const token = /^[^\s,;()\[\]]+/u.exec(rest.slice(separator))?.[0] ?? '';
        const value = /[\d?\uFFFD]/u.test(token) ? token : '';
        const end = labelEnd + separator + value.length;
        const bracketed = (text[start - 1] === '[' && text[end] === ']') || (text[start - 1] === '(' && text[end] === ')');
        return {
            start: bracketed ? start - 1 : start,
            end: end + Number(bracketed),
            value,
            kind: markers.get(anchorText(match[0])) ?? null,
        };
    });
    if (labelled.length || !profile.bareCode || profile.bareCode.position === 'column') {
        return labelled.map((mention) => attachRegionalCode(text, profile, mention));
    }
    const bare = profile.bareCode.position === 'prefix'
        ? (profile.regionalCode ? /^[^\s(]+/u : /^\S+/u).exec(text)
        : /\S+$/u.exec(text);
    const value = bare?.[0] ?? '';
    const kind = bareCodeKind(value, profile);
    if (!bare || !kind) return [];
    if (formatKind(value, 'equivalence_group') && profile.bareCode.formats.includes('equivalence_group')) {
        return [{ start: bare.index, end: bare.index + value.length, value, kind, equivalenceGroup: true }];
    }
    const mention = attachRegionalCode(text, profile, { start: bare.index, end: bare.index + value.length, value, kind });
    const separatorAfter = /^\s+[-–]\s+/u.exec(text.slice(mention.end));
    const separatorBefore = /\s+[-–]\s+$/u.exec(text.slice(0, bare.index));
    return [{ ...mention, start: bare.index - (separatorBefore?.[0].length ?? 0), end: mention.end + (separatorAfter?.[0].length ?? 0) }];
}

function attachRegionalCode(text: string, profile: DossierPrescriptionProfile, mention: CodeMention): CodeMention {
    if (!profile.regionalCode || mention.kind === 'medication' || !indicatedCode(mention.value, 'service')) return mention;
    const match = /^\s*\(([^\s()]+)\)(?=$|\s|[,;])/u.exec(text.slice(mention.end));
    if (!match || !formatKind(match[1], profile.regionalCode.format)) return mention;
    const end = mention.end + match[0].length;
    return { ...mention, end, regional: { value: match[1].toUpperCase(), span: { start: end - match[1].length - 2, end } } };
}

function inlineAicMentions(printed: Pick<PrintedCell, 'text' | 'spans'>, qualified: readonly CodeMention[]): CodeMention[] {
    return [...printed.text.matchAll(/(?<!\S)\d{9}(?!\S)/gu)].flatMap((match) => {
        const start = match.index;
        const end = start + match[0].length;
        if (qualified.some((mention) => mention.start < end && mention.end > start)
            || !printed.spans.some((span) => span.start <= start && span.end >= end)
            || !/\p{L}/u.test(printed.text.slice(0, start)) || !/\p{L}/u.test(printed.text.slice(end))) return [];
        return [{ start, end, value: match[0], kind: null, inlineAic: true }];
    });
}

function withoutCodeRanges(printed: PrintedCell, mentions: readonly CodeMention[]): { value: string; steps: LocatedStep[] } {
    let cursor = 0;
    const ranges: TextSpan[] = [];
    for (const { start, end } of mentions) {
        if (cursor < start) ranges.push({ start: cursor, end: start });
        cursor = Math.max(cursor, end);
    }
    if (cursor < printed.text.length) ranges.push({ start: cursor, end: printed.text.length });
    const physical = ranges.flatMap(({ start, end }) => {
        const cuts = printed.breaks.filter((position) => position > start && position < end);
        return [start, ...cuts].map((from, index) => ({ start: from, end: cuts[index] ?? end }));
    });
    const textRanges = physical.flatMap(({ start, end }) => {
        const raw = printed.text.slice(start, end);
        const leading = raw.trimStart().replace(/^[-–](?:\s+|$)/u, '').trimStart();
        const content = leading.trimEnd().replace(/(?:^|\s+)[-–]$/u, '').trimEnd();
        const from = start + raw.length - leading.length;
        return content ? [{ start: from, end: from + content.length }] : [];
    });
    return { value: tidy(textRanges.map(({ start, end }) => printed.text.slice(start, end)).join(' ')), steps: spanSteps(printed, ...textRanges) };
}

function resolveKinds(context: PageContext, header: DossierPrescriptionHeader, stated: readonly CitedValue<PrescriptionKind>[],
    issues: DossierPrescriptionIssue[]): CitedValue<PrescriptionKind> | null {
    const kinds = [...(header.fields.kind ? [header.fields.kind] : []), ...stated];
    if (!kinds.length) {
        if (!issues.some(({ field }) => field === 'kind')) issues.push(issue(context, 'kind', 'missing', []));
        return null;
    }
    const refs = kinds.flatMap(({ citations }) => citations);
    if (kinds.some(({ value }) => value !== kinds[0].value)) {
        issues.push({ code: 'conflict', field: 'kind', page: context.page, citations: refs });
        return null;
    }
    return { value: kinds[0].value, citations: [...new Map(refs.map((ref) => [ref.stepId, ref])).values()] };
}

function readPrescriptionRow(context: PageContext, header: DossierPrescriptionHeader,
    profile: DossierPrescriptionProfile, row: RowBand, ordinal: number): DossierPrescriptionRow[] {
    const descriptionCell = cell(context, row.description);
    const quantityCell = cell(context, row.quantity);
    const codeCell = row.code ? cell(context, row.code) : undefined;
    if (![descriptionCell, quantityCell, codeCell].some((contents) => contents?.steps.length
        || contents?.crossing.some((step) => centerY(step) >= row.description[1] && centerY(step) < row.description[3]))) return [];

    const issues = [...header.issues];
    const printed = printedCell(descriptionCell.lines);
    const interleaved = interleavedCodes(printed.text, profile);
    const groups = interleaved.filter(({ equivalenceGroup }) => equivalenceGroup);
    const qualifiedMentions = interleaved.filter(({ equivalenceGroup }) => !equivalenceGroup);
    const inline = profile.inlineCode === 'aic' ? inlineAicMentions(printed, interleaved) : [];
    const ambiguousInline = inline.length > 1 || inline.length === 1 && qualifiedMentions.length > 0;
    const mentions = inline.length === 1 && !ambiguousInline ? inline : qualifiedMentions;
    const groupedMedication = inline.length === 1 && !ambiguousInline ? groups : [];
    const { value: descriptionText, steps: descriptionSteps } = withoutCodeRanges(printed, mentions);
    const descriptionReadable = /\p{L}/u.test(descriptionText) && !/[?\uFFFD\p{Co}]/u.test(descriptionText);
    const description = descriptionReadable && !descriptionCell.crossing.length
        ? { value: descriptionText, citations: citations(context, 'description', descriptionSteps) } : null;
    if (uncertainStatus.test(anchorText(descriptionText)) || /^NON PRESCRITT[AO]\b/u.test(anchorText(descriptionText)))
        issues.push(issue(context, 'description', 'uncertain_status', descriptionSteps));
    if (!description) issues.push(issue(context, 'description',
        descriptionCell.crossing.length ? 'outside_cell' : printed.text ? 'unreadable' : 'missing',
        [...descriptionCell.steps, ...descriptionCell.crossing]));

    const supportedMentions = descriptionCell.crossing.length ? [] : mentions;
    const stated = [...supportedMentions, ...(descriptionCell.crossing.length ? [] : groupedMedication)].flatMap((mention) => mention.kind
        ? [{ value: mention.kind, citations: citations(context, 'kind', spanSteps(printed, mention)) }] : []);
    const parseCodeColumn = (text: string) => {
        const value = profile.regionalCode ? /^[^\s(]+/u.exec(text)?.[0] ?? '' : text;
        const kind = profile.bareCode?.position === 'column' ? bareCodeKind(value, profile) : null;
        const mention = attachRegionalCode(text, profile, { start: 0, end: value.length, value, kind });
        return mention.end === text.length ? mention : null;
    };
    const column = codeCell && !codeCell.crossing.length && codeCell.lines.length === 1
        ? parseCodeColumn(lineText(codeCell.lines[0])) : null;
    const columnKind = column?.kind;
    if (columnKind && codeCell) stated.push({ value: columnKind, citations: citations(context, 'kind', codeCell.steps) });
    let kind = resolveKinds(context, header, stated, issues);
    if (kind?.value === 'service' && mentions.some(({ inlineAic }) => inlineAic)) {
        issues.push({ code: 'conflict', field: 'kind', page: context.page,
            citations: [...kind.citations, ...citations(context, 'kind', spanSteps(printed, ...inline))] });
        kind = null;
    }
    const columnCode = codeCell ? readScalar(context, 'code', codeCell, (text) => {
        const mention = parseCodeColumn(text);
        if (!mention || profile.bareCode?.position === 'column' && !mention.kind) return null;
        if (mention.regional && kind?.value !== 'service') return null;
        return indicatedCode(mention.value, kind?.value ?? mention.kind);
    }, issues, supportedMentions.length > 0) : null;
    const codes = columnCode ? [columnCode] : [];
    const regional = column?.regional && columnCode && codeCell
        ? [{ value: column.regional.value, citations: citations(context, 'code', spanSteps(printedCell(codeCell.lines), column.regional.span)) }] : [];
    for (const mention of supportedMentions) {
        const steps = spanSteps(printed, { start: mention.start, end: mention.regional?.span.start ?? mention.end });
        const value = indicatedCode(mention.value, mention.kind ?? kind?.value ?? null);
        if (value) codes.push({ value, citations: citations(context, 'code', steps) });
        else issues.push(issue(context, 'code', mention.value ? 'unreadable' : 'missing', steps));
        if (value && mention.regional && kind?.value === 'service') regional.push({
            value: mention.regional.value, citations: citations(context, 'code', spanSteps(printed, mention.regional.span)),
        });
    }
    if (!supportedMentions.length && !codeCell) issues.push(issue(context, 'code', 'missing', []));
    const codeRefs = codes.flatMap(({ citations }) => citations);
    const conflicted = ambiguousInline || codes.some(({ value }) => value !== codes[0].value) || (kind?.value === 'medication' && codes.length > 1);
    if (conflicted) issues.push({ code: 'conflict', field: 'code', page: context.page,
        citations: [...codeRefs, ...citations(context, 'code', spanSteps(printed, ...inline))] });
    const code = codes.length && !conflicted ? { value: codes[0].value,
        citations: [...new Map(codeRefs.map((ref) => [ref.stepId, ref])).values()] } : null;
    const regionalConflict = regional.some(({ value }) => value !== regional[0].value);
    if (regionalConflict) issues.push({ code: 'conflict', field: 'code', page: context.page,
        citations: regional.flatMap(({ citations }) => citations) });
    const quantity = readScalar(context, 'quantity', quantityCell, prescriptionQuantity, issues);
    const role = kind?.value === 'medication' ? 'prescribed_medication' : kind?.value === 'service' ? 'requested_service' : null;
    return [{
        ...header,
        id: `${header.id}:${ordinal + 1}`,
        role,
        ...(regional.length && !regionalConflict ? { additionalCodes: regional.map((item) => ({ ...item, role: 'regional' as const })) } : {}),
        fields: { ...header.fields, description, kind, quantity, code },
        issues,
    }];
}

function removeFieldLabel(text: string, label: string | undefined): string | null {
    if (!label) return text;
    const prefix = tidy(label);
    if (anchorText(text.slice(0, prefix.length)) !== anchorText(prefix)) return null;
    const rest = text.slice(prefix.length);
    return /^(?:\s*[:=]\s*|\s+)/u.test(rest) ? rest.replace(/^(?:\s*[:=]\s*|\s+)/u, '') : null;
}

function readPrescriptionPage(context: PageContext, profile: DossierPrescriptionProfile) {
    const issues: DossierPrescriptionIssue[] = [];
    const labelled = <T>(field: keyof NonNullable<DossierPrescriptionProfile['fieldLabels']>,
        parse: (text: string) => T | null) => (text: string) => {
        const value = removeFieldLabel(text, profile.fieldLabels?.[field]);
        return value === null ? null : parse(value);
    };
    const wrapped = (field: 'subject' | 'prescriber',
        parse: (text: string) => string | null) => labelled(field, (text) => parse(unwrapField(text, profile.fieldDelimiters?.[field])));
    const subject = readScalar(context, 'subject', cell(context, profile.subject), wrapped('subject', subjectCode), issues);
    const nre = profile.nreParts ? readSplitNre(context, profile, issues)
        : readScalar(context, 'nre', cell(context, profile.nre),
            labelled('nre', (text) => nreCode(text, profile.fieldDelimiters?.nre)), issues, false, profile.nreMaxGap ?? 0.035);
    const date = profile.dateLabel ? readPositionedDate(context, profile.date, profile.dateLabel, issues)
        : readScalar(context, 'date', cell(context, profile.date), labelled('date', prescriptionDate), issues);
    const prescriber = readScalar(context, 'prescriber', cell(context, profile.prescriber), wrapped('prescriber', subjectCode), issues, true);
    const unidentified = context.steps.filter((step) => !inside(step, profile.subject) && !inside(step, profile.prescriber)
        && [...step.text.matchAll(/\b[A-Z0-9]{16}\b/giu)].some(([text]) => {
            const value = subjectCode(text);
            return value !== null && value !== subject?.value && value !== prescriber?.value;
        }));
    if (unidentified.length) issues.push(issue(context, 'subject', 'unassigned_subject_code', unidentified));
    const kind = profile.kind ? readScalar(context, 'kind', cell(context, profile.kind), labelled('kind', (text) => statedKind(text, profile)), issues, true) : null;
    if (subject && prescriber?.value === subject.value) issues.push({
        code: 'role_conflict', field: 'subject', page: context.page, citations: [...subject.citations, ...prescriber.citations],
    });
    const header: DossierPrescriptionHeader = {
        id: `prescription:${context.sourceSha256}:${context.page}`,
        sourceSha256: context.sourceSha256,
        page: context.page,
        profile: profile.id,
        fields: { subject, nre, date, kind },
        prescriber,
        issues,
    };
    const bands = prescriptionBands(context, profile);
    if (bands.length > 48) issues.push({ code: 'incomplete_page', page: context.page });
    const readable = bands.slice(0, 48);
    const banded = readable.map((row, index) => readPrescriptionRow(context, header, profile, row, index).at(0));
    const rows = banded.filter((row): row is DossierPrescriptionRow => row !== undefined);
    const slots = tableSlots(context, profile, readable, banded);
    const totalIssues: DossierPrescriptionIssue[] = [];
    const total = profile.total ? readScalar(context, 'total', cell(context, profile.total), labelled('total', prescriptionQuantity), totalIssues, true) : null;
    const quantities = rows.flatMap(({ fields }) => fields.quantity ? [fields.quantity] : []);
    if (total && quantities.length === rows.length && quantities.reduce((sum, { value }) => sum + value, 0) !== total.value) {
        totalIssues.push({ code: 'conflict', field: 'quantity', page: context.page,
            citations: [...quantities.flatMap(({ citations }) => citations), ...total.citations] });
    }
    const documentIssues = issues.filter(({ field }) => field === undefined || field === 'subject' || field === 'prescriber');
    return rows.length
        ? { header, slots, rows: rows.map((row) => ({ ...row, issues: [...row.issues, ...totalIssues] })), issues: documentIssues }
        : { header, slots, rows, issues: [...issues, ...totalIssues, { code: 'no_rows', page: context.page } as const] };
}

const nonPrescriptionHeading = /^(?:(?:PROMEMORIA\s+(?:DI\s+|DELLA\s+)?|(?:CONFERMA|RICEVUTA)\s+(?:DI\s+)?)?PRENOTAZIONE\b|REFERTO\b)/u;

function differingHeaderFields(rows: readonly DossierPrescriptionHeader[], field: 'subject' | 'date' | 'kind'): boolean {
    return new Set(rows.flatMap((row) => row.fields[field] ? [row.fields[field].value] : [])).size > 1;
}

export function readDossierPrescription(stepMap: DossierStepMap | undefined, localProfiles?: unknown): DossierPrescriptionRead {
    const map = readDossierStepMap(stepMap);
    if (map?.kind !== 'paged') return { status: 'unreadable', headers: [], rows: [], issues: [{ code: 'unavailable_map' }] };
    const custom = localProfiles === undefined ? [] : readDossierPrescriptionProfiles(localProfiles);
    const profiles = [publicProfile, ...(custom ?? [])];
    const headers: DossierPrescriptionHeader[] = [];
    const rows: DossierPrescriptionRow[] = [];
    const slots: TableSlot[] = [];
    const issues: DossierPrescriptionIssue[] = custom ? [] : [{ code: 'invalid_profiles' }];
    let recognized = false;
    let excluded = false;
    for (const page of map.pages) {
        const context: PageContext = {
            sourceSha256: map.sourceSha256,
            page: page.page,
            steps: page.steps.filter((step): step is LocatedStep => step.bounds !== null),
        };
        if (page.steps.some((step) => (!step.bounds || step.bounds.y < 0.35) && nonPrescriptionHeading.test(anchorText(step.text)))) {
            excluded = true;
            issues.push({ code: 'not_prescription', page: page.page });
            continue;
        }
        const matching = profiles.filter((profile) => matchesProfile(context, profile));
        if (page.status !== 'located' || page.coverage === 'partial') issues.push({ code: 'incomplete_page', page: page.page });
        if (matching.length !== 1) {
            issues.push({ code: matching.length ? 'ambiguous_layout' : 'unrecognized_page', page: page.page });
            continue;
        }
        recognized = true;
        if ([...page.steps.map(({ text }) => text), ...cellLines(context.steps).map(lineText)]
            .some((text) => uncertainStatus.test(anchorText(text)))) issues.push({ code: 'uncertain_status', page: page.page });
        if (context.steps.some(({ id }) => id.includes(':ocr:'))) issues.push({ code: 'ocr_unverified', page: page.page });
        const read = readPrescriptionPage(context, matching[0]);
        headers.push(read.header);
        rows.push(...read.rows);
        slots.push(...read.slots);
        issues.push(...read.issues);
    }
    if (!recognized) return {
        status: excluded ? 'excluded' : map.pages.every(({ status }) => status !== 'located') ? 'unreadable' : 'unrecognized',
        headers, rows, issues: excluded ? issues : [...issues, { code: 'unrecognized_layout' }],
    };
    if (differingHeaderFields(headers, 'subject')) issues.push({
        code: 'multiple_subjects', field: 'subject', citations: headers.flatMap(({ fields }) => fields.subject?.citations ?? []),
    });
    const byNre = new Map<string, DossierPrescriptionRow[]>();
    for (const row of rows) {
        const nre = row.fields.nre?.value;
        if (!nre) continue;
        const matching = byNre.get(nre);
        if (matching) matching.push(row);
        else byNre.set(nre, [row]);
    }
    const conflicts = new Map<string, DossierPrescriptionIssue[]>();
    for (const [nre, occurrences] of byNre) {
        const fields = (['date', 'kind'] as const).filter((field) => differingHeaderFields(occurrences, field));
        if (fields.length) conflicts.set(nre, fields.map((field) => ({
            code: 'conflict', field, citations: occurrences.flatMap((row) => row.fields[field]?.citations ?? []),
        })));
    }
    const unresolved = unresolvedNeighbours(slots);
    return { status: 'recognized', issues, headers, rows: rows.map((row) => {
        const neighbours = unresolved.get(row.id);
        const table: DossierPrescriptionIssue[] = neighbours
            ? [{ code: 'unresolved_table_text', field: 'description', page: row.page, citations: neighbours }] : [];
        return { ...row, issues: [...new Set([...row.issues, ...issues, ...(conflicts.get(row.fields.nre?.value ?? '') ?? []), ...table])] };
    }) };
}

function sameCitations(expected: readonly DossierPrescriptionCitation[], actual: readonly DossierPrescriptionCitation[]): boolean {
    return expected.length === actual.length && expected.every((citation, index) => {
        const candidate = actual[index];
        return citation.field === candidate.field && citation.sourceSha256 === candidate.sourceSha256
            && citation.page === candidate.page && citation.stepId === candidate.stepId
            && (['x', 'y', 'width', 'height'] as const).every((key) => citation.bounds[key] === candidate.bounds[key]);
    });
}

function sameCitedValue(expected: CitedValue<string | number> | null, actual: CitedValue<string | number> | null): boolean {
    return expected === null || actual === null ? expected === actual
        : expected.value === actual.value && sameCitations(expected.citations, actual.citations);
}

function sameAdditionalCodes(expected: DossierPrescriptionRow['additionalCodes'] = [], actual: DossierPrescriptionRow['additionalCodes'] = []): boolean {
    return expected.length === actual.length && expected.every((code, index) =>
        code.role === actual[index].role && sameCitedValue(code, actual[index]));
}

type VerifiedRow = DossierPrescriptionRow & { role: NonNullable<DossierPrescriptionRow['role']>;
    fields: { [K in DossierPrescriptionField]: NonNullable<DossierPrescriptionRow['fields'][K]> } };

function complete(row: DossierPrescriptionRow): row is VerifiedRow {
    return row.role !== null && DOSSIER_PRESCRIPTION_FIELDS.every(field => row.fields[field] !== null);
}

/** Resolve the complete occurrence against a fresh map bound to the current original. */
export function verifyDossierPrescriptionRow(current: DossierPrescriptionRead, candidate: DossierPrescriptionRow): VerifiedRow | null {
    if (current.status !== 'recognized' || current.issues.length || candidate.issues.length) return null;
    const row = current.rows.find(({ id }) => id === candidate.id);
    if (!row || row.issues.length || row.sourceSha256 !== candidate.sourceSha256 || row.page !== candidate.page
        || !complete(row) || row.role !== candidate.role || row.profile !== candidate.profile
        || !sameCitedValue(row.prescriber, candidate.prescriber)
        || !sameAdditionalCodes(row.additionalCodes, candidate.additionalCodes)
        || !DOSSIER_PRESCRIPTION_FIELDS.every((field) => sameCitedValue(row.fields[field], candidate.fields[field]))) return null;
    return row;
}
