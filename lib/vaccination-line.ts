import { decodeClinicalRichTextEntities, isClinicalRichTextHtml, sanitizeClinicalRichTextHtml } from './clinical-rich-text';

export const VACCINE_CHOICES = [
    'antinfluenzale',
    'anti-COVID-19',
    'herpes zoster',
    'antipneumococcico',
    'dTpa',
    'anti-RSV',
] as const;

export const UNREADABLE_VACCINATION_WARNING =
    'Riga della vaccinazione non riconosciuta: il richiamo non verrà creato.';

export type VaccinationRecord = {
    vaccine: string;
    dose?: string | undefined;
    lot?: string | undefined;
    site?: string | undefined;
    followUpDate?: string | undefined;
};

export type DerivedVaccinationCheckup = {
    key: string;
    vaccine: string;
    dose?: string | undefined;
    followUpDate: string;
    title: string;
};

export type VaccinationLineFailureReason =
    | 'prefix'
    | 'empty_vaccine'
    | 'invalid_field'
    | 'duplicate_field'
    | 'invalid_date'
    | 'forbidden_char';

export type VaccinationLineParseResult =
    | { ok: true; value: VaccinationRecord }
    | { ok: false; reason: VaccinationLineFailureReason };

export type VaccinationLineScan = {
    valid: Array<{ line: string; record: VaccinationRecord }>;
    invalid: Array<{ line: string; reason: VaccinationLineFailureReason }>;
};

const FORBIDDEN_VALUE_CHAR = /[;\r\n]/u;
const NEWLINE_CHAR = /[\r\n]/u;
const LINE_START_PATTERN = /^[^\p{L}]*(?=vaccinazione:)/iu;
const MARKDOWN_MARK_PATTERN = /\*+|__|`/gu;
const PREFIX_PATTERN = /^vaccinazione:/iu;
const WRITTEN_FOLLOW_UP_PATTERN = /richiamo\s+(?:dal\s+(?:\d{1,2}(?!\d)|\d{4}-)|(?:\p{L}{1,12}\s+){0,2}\d{1,2}\/\d{1,2}\/\d{2})/iu;
const RICH_TEXT_TOKEN_PATTERN = /<(\/?)([a-z0-9]+)>|[^<]+/giu;
const INLINE_TAGS = new Set(['strong', 'em', 'u']);
const FIELD_PATTERN = /^(dose|lotto|sede|richiamo\s+dal)\s+(.+)$/iu;
const ISO_DAY_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/u;
const IT_DAY_PATTERN = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/u;
const UUID_HEX_PATTERN = /^[0-9a-f]{32}$/u;

const FIELD_KEYS: Record<string, 'dose' | 'lot' | 'site' | 'followUpDate'> = {
    dose: 'dose',
    lotto: 'lot',
    sede: 'site',
    'richiamo dal': 'followUpDate',
};

const romeItalianDay = new Intl.DateTimeFormat('it-IT', {
    timeZone: 'Europe/Rome',
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
});

function isValidCalendarDay(year: number, month: number, day: number): boolean {
    const candidate = new Date(Date.UTC(year, month - 1, day));
    return year >= 1900 && year <= 2100
        && candidate.getUTCFullYear() === year
        && candidate.getUTCDate() === day;
}

export function hasForbiddenVaccinationChar(value: string): boolean {
    return FORBIDDEN_VALUE_CHAR.test(value);
}

export function parseIsoCalendarDate(value: string): { year: number; month: number; day: number } | null {
    const match = ISO_DAY_PATTERN.exec(value.trim());
    if (!match) return null;
    const year = Number(match[1]);
    const month = Number(match[2]);
    const day = Number(match[3]);
    return isValidCalendarDay(year, month, day) ? { year, month, day } : null;
}

function parseItalianCalendarDate(value: string): string | null {
    const match = IT_DAY_PATTERN.exec(value.trim());
    if (!match) return null;
    const day = Number(match[1]);
    const month = Number(match[2]);
    const year = Number(match[3]);
    if (!isValidCalendarDay(year, month, day)) return null;
    return `${match[3]}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}

export function formatItalianCalendarDate(isoDay: string): string {
    const parsed = parseIsoCalendarDate(isoDay);
    if (!parsed) throw new Error('Data del richiamo non valida');
    return `${String(parsed.day).padStart(2, '0')}/${String(parsed.month).padStart(2, '0')}/${parsed.year}`;
}

function cleanValue(raw: string): string {
    const trimmed = raw.trim();
    if (FORBIDDEN_VALUE_CHAR.test(trimmed)) throw new Error('Carattere non ammesso nella riga vaccinazione');
    return trimmed;
}

export function formatVaccinationLine(record: VaccinationRecord): string {
    const vaccine = cleanValue(record.vaccine);
    if (!vaccine) throw new Error('Vaccino obbligatorio');
    const parts = [`Vaccinazione: ${vaccine}`];
    for (const [label, raw] of [['dose', record.dose], ['lotto', record.lot], ['sede', record.site]] as const) {
        if (raw === undefined) continue;
        const cleaned = cleanValue(raw);
        if (cleaned) parts.push(`${label} ${cleaned}`);
    }
    const followUp = record.followUpDate?.trim();
    if (followUp) parts.push(`richiamo dal ${formatItalianCalendarDate(followUp)}`);
    return parts.join('; ');
}

export function parseVaccinationLine(raw: string): VaccinationLineParseResult {
    if (NEWLINE_CHAR.test(raw)) return { ok: false, reason: 'forbidden_char' };
    const trimmed = raw.trim();
    if (!PREFIX_PATTERN.test(trimmed)) return { ok: false, reason: 'prefix' };
    const segments = trimmed.slice('vaccinazione:'.length).split(';');
    const vaccine = segments[0]?.trim();
    if (!vaccine) return { ok: false, reason: 'empty_vaccine' };
    if (WRITTEN_FOLLOW_UP_PATTERN.test(vaccine)) return { ok: false, reason: 'invalid_field' };
    const value: VaccinationRecord = { vaccine };
    for (const segment of segments.slice(1)) {
        const match = FIELD_PATTERN.exec(segment.trim());
        const key = match?.[1]?.toLowerCase().replace(/\s+/gu, ' ');
        const fieldValue = match?.[2]?.trim();
        const field = key ? FIELD_KEYS[key] : undefined;
        if (!field || !fieldValue || WRITTEN_FOLLOW_UP_PATTERN.test(fieldValue)) return { ok: false, reason: 'invalid_field' };
        if (value[field] !== undefined) return { ok: false, reason: 'duplicate_field' };
        const resolved = field === 'followUpDate' ? parseItalianCalendarDate(fieldValue) : fieldValue;
        if (!resolved) return { ok: false, reason: 'invalid_date' };
        value[field] = resolved;
    }
    return { ok: true, value };
}

function visibleLines(content: string): string[] {
    const stored = sanitizeClinicalRichTextHtml(content);
    const source = isClinicalRichTextHtml(stored) ? stored.replace(/\r?\n/gu, ' ') : stored;
    let text = '';
    let struck = 0;
    for (const [token, closing, rawTag] of source.matchAll(RICH_TEXT_TOKEN_PATTERN)) {
        const tag = rawTag?.toLowerCase();
        if (tag === 's') struck = Math.max(0, struck + (closing ? -1 : 1));
        else if (!tag) text += struck ? '' : token;
        else if (!INLINE_TAGS.has(tag)) text += '\n';
    }
    return decodeClinicalRichTextEntities(text).split(/\r?\n/u).map(line => line.replace(MARKDOWN_MARK_PATTERN, '').trim());
}

export function scanVaccinationLines(content: string): VaccinationLineScan {
    const valid: VaccinationLineScan['valid'] = [];
    const invalid: VaccinationLineScan['invalid'] = [];
    for (const visible of visibleLines(content)) {
        const line = visible.replace(LINE_START_PATTERN, '');
        if (!PREFIX_PATTERN.test(line) && !WRITTEN_FOLLOW_UP_PATTERN.test(line)) continue;
        const parsed = parseVaccinationLine(line);
        if (parsed.ok) valid.push({ line, record: parsed.value });
        else invalid.push({ line, reason: parsed.reason });
    }
    return { valid, invalid };
}

export function unreadableVaccinationMessage(scan: VaccinationLineScan): string | null {
    if (!scan.invalid.length) return null;
    if (!scan.valid.length && scan.invalid.length === 1) return UNREADABLE_VACCINATION_WARNING;
    const listed = scan.invalid.map(({ line }) => `«${line.length > 80 ? `${line.slice(0, 80)}…` : line}»`).join(', ');
    return `Riga della vaccinazione non riconosciuta (${listed}): il richiamo non verrà creato.`;
}

export function deriveVaccinationCheckups(content: string): DerivedVaccinationCheckup[] {
    const derived: DerivedVaccinationCheckup[] = [];
    const seen = new Set<string>();
    for (const { record } of scanVaccinationLines(content).valid) {
        if (!record.followUpDate) continue;
        const key = `${record.vaccine.toLocaleLowerCase('it-IT')}\0${(record.dose ?? '').toLocaleLowerCase('it-IT')}\0${record.followUpDate}`;
        if (seen.has(key)) continue;
        seen.add(key);
        derived.push({
            key,
            vaccine: record.vaccine,
            ...(record.dose ? { dose: record.dose } : {}),
            followUpDate: record.followUpDate,
            title: vaccinationCheckupTitle(record.vaccine),
        });
    }
    return derived;
}

export function derivedCheckupId(entryAttempt: string, index: number): string {
    const hex = entryAttempt.replace(/-/gu, '').toLowerCase();
    if (!UUID_HEX_PATTERN.test(hex) || !Number.isInteger(index) || index < 0) {
        throw new Error('Identificativo voce non valido');
    }
    const head = (Number.parseInt(hex.slice(0, 8), 16) + index + 1) >>> 0;
    const versionBits = (Number.parseInt(hex.slice(12, 16), 16) & 0x0fff) | 0x4000;
    const variantBits = (Number.parseInt(hex.slice(16, 20), 16) & 0x3fff) | 0x8000;
    const next = head.toString(16).padStart(8, '0')
        + hex.slice(8, 12)
        + versionBits.toString(16).padStart(4, '0')
        + variantBits.toString(16).padStart(4, '0')
        + hex.slice(20);
    return `${next.slice(0, 8)}-${next.slice(8, 12)}-${next.slice(12, 16)}-${next.slice(16, 20)}-${next.slice(20)}`;
}

export function changedVaccinationFollowUps(previousContent: string, nextContent: string): string | null {
    const [previous, next] = [previousContent, nextContent].map(content => deriveVaccinationCheckups(content).map(item => item.key).sort().join('\n'));
    return previous === next ? null : 'La rettifica non cambia i richiami in Oggi. Aggiornali in Follow-up.';
}

export function vaccinationCheckupTitle(vaccine: string): string {
    const cleaned = cleanValue(vaccine);
    if (!cleaned) throw new Error('Vaccino obbligatorio');
    return `Richiamo vaccino: ${cleaned}`;
}

export function vaccinationCheckupNote(visitDate: Date | string, dose?: string): string {
    const date = visitDate instanceof Date ? visitDate : new Date(visitDate);
    if (!Number.isFinite(date.getTime())) throw new Error('Data della visita non valida');
    const day = romeItalianDay.format(date);
    const cleanedDose = dose?.trim();
    return cleanedDose ? `Dopo la dose ${cleanedDose} del ${day}` : `Dopo la dose del ${day}`;
}

export function vaccinationCheckupDateIso(followUpDate: string): string {
    const parsed = parseIsoCalendarDate(followUpDate);
    if (!parsed) throw new Error('Data del richiamo non valida');
    return new Date(parsed.year, parsed.month - 1, parsed.day, 9, 0, 0).toISOString();
}
