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
    dose?: string;
    lot?: string;
    site?: string;
    followUpDate?: string;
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
const PREFIX_PATTERN = /^vaccinazione:/iu;
const FIELD_PATTERN = /^(dose|lotto|sede|richiamo\s+dal)\s+(.+)$/iu;
const ISO_DAY_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/u;
const IT_DAY_PATTERN = /^(\d{2})\/(\d{2})\/(\d{4})$/u;

const romeItalianDay = new Intl.DateTimeFormat('it-IT', {
    timeZone: 'Europe/Rome',
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
});

function isValidCalendarDay(year: number, month: number, day: number): boolean {
    if (year < 1900 || year > 2100 || month < 1 || month > 12 || day < 1 || day > 31) return false;
    const candidate = new Date(Date.UTC(year, month - 1, day));
    return candidate.getUTCFullYear() === year
        && candidate.getUTCMonth() === month - 1
        && candidate.getUTCDate() === day;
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
    return `${match[3]}-${match[2]}-${match[1]}`;
}

function formatItalianCalendarDate(isoDay: string): string {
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
    if (record.dose !== undefined) {
        const dose = cleanValue(record.dose);
        if (dose) parts.push(`dose ${dose}`);
    }
    if (record.lot !== undefined) {
        const lot = cleanValue(record.lot);
        if (lot) parts.push(`lotto ${lot}`);
    }
    if (record.site !== undefined) {
        const site = cleanValue(record.site);
        if (site) parts.push(`sede ${site}`);
    }
    if (record.followUpDate !== undefined && record.followUpDate.trim()) {
        parts.push(`richiamo dal ${formatItalianCalendarDate(record.followUpDate)}`);
    }
    return parts.join('; ');
}

export function parseVaccinationLine(raw: string): VaccinationLineParseResult {
    if (NEWLINE_CHAR.test(raw)) return { ok: false, reason: 'forbidden_char' };
    const trimmed = raw.trim();
    if (!PREFIX_PATTERN.test(trimmed)) return { ok: false, reason: 'prefix' };
    const segments = trimmed.slice('vaccinazione:'.length).split(';');
    const vaccine = (segments[0] ?? '').trim();
    if (!vaccine) return { ok: false, reason: 'empty_vaccine' };
    const value: VaccinationRecord = { vaccine };
    for (const segment of segments.slice(1)) {
        const part = segment.trim();
        if (!part) return { ok: false, reason: 'invalid_field' };
        const match = FIELD_PATTERN.exec(part);
        if (!match) return { ok: false, reason: 'invalid_field' };
        const key = (match[1] ?? '').toLowerCase().replace(/\s+/gu, ' ');
        const fieldValue = (match[2] ?? '').trim();
        if (!fieldValue) return { ok: false, reason: 'invalid_field' };
        if (key === 'dose') {
            if (value.dose !== undefined) return { ok: false, reason: 'duplicate_field' };
            value.dose = fieldValue;
        } else if (key === 'lotto') {
            if (value.lot !== undefined) return { ok: false, reason: 'duplicate_field' };
            value.lot = fieldValue;
        } else if (key === 'sede') {
            if (value.site !== undefined) return { ok: false, reason: 'duplicate_field' };
            value.site = fieldValue;
        } else {
            if (value.followUpDate !== undefined) return { ok: false, reason: 'duplicate_field' };
            const iso = parseItalianCalendarDate(fieldValue);
            if (!iso) return { ok: false, reason: 'invalid_date' };
            value.followUpDate = iso;
        }
    }
    return { ok: true, value };
}

export function scanVaccinationLines(text: string): VaccinationLineScan {
    const valid: VaccinationLineScan['valid'] = [];
    const invalid: VaccinationLineScan['invalid'] = [];
    for (const line of text.split(/\r?\n/u)) {
        const trimmed = line.trim();
        if (!PREFIX_PATTERN.test(trimmed)) continue;
        const parsed = parseVaccinationLine(trimmed);
        if (parsed.ok) valid.push({ line: trimmed, record: parsed.value });
        else invalid.push({ line: trimmed, reason: parsed.reason });
    }
    return { valid, invalid };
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
