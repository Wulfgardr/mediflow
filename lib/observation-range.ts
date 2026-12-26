/**
 * Sorgente unica di verita per la classificazione dei valori di osservazione
 * rispetto al range di riferimento (S6).
 *
 * Regola d'oro NON negoziabile (coerente con il commento in
 * app/patients/[id]/modules/page.tsx e con observation-manager.tsx): non si inventa
 * mai un flag fuori-range. Si classifica SOLO quando un bound numerico e realmente
 * presente sul dato e il valore e numerico. Nessun range = nessun flag = stato
 * onesto e legittimo. Questo modulo e usato da strip, ObservationManager e prompt
 * AI, cosi le tre superfici non possono divergere.
 */

export type ObservationRangeFlag = 'basso' | 'alto';
export type ObservationSignal = ObservationRangeFlag | 'da verificare';
export const UNCERTAIN_NUMBER = 'Numero da verificare';
export const SIGNAL_LABELS: Record<ObservationSignal, string> = { alto: '▲ Alto', basso: '▼ Basso', 'da verificare': UNCERTAIN_NUMBER };

const TWO_READINGS = /^[+-]?[1-9]\d{0,2}\.\d{3}$/;
const COMMA_BEFORE_THREE_DIGITS = /^([+-]?[1-9]\d{0,2}),(\d{3})$/;
const THOUSANDS = /^[+-]?[1-9]\d{0,2}(?:(?:\.\d{3})+,\d+|(?:\.\d{3}){2,})$/;
const STRICT_LIMIT = /^([<>])(?!=)/;
const REPORTED_FLAG: Record<string, ObservationRangeFlag> = { H: 'alto', HIGH: 'alto', ALTO: 'alto', '↑': 'alto', L: 'basso', LOW: 'basso', BASSO: 'basso', '↓': 'basso' };
export const REPORTED_FLAG_SOURCE = String.raw`(?:${Object.keys(REPORTED_FLAG).join('|')})[.;*]?`;
const REPORTED_SIGNAL = new RegExp(String.raw`(?<=[\d)])\s+(${REPORTED_FLAG_SOURCE})$`, 'iu');

type Written = number | string | null | undefined;
export type MeasuredRow = Readonly<{ value: Written; refLow?: string | null | undefined; refHigh?: string | null | undefined; refText?: string | null | undefined }>;
export type RowReading = Readonly<{ value: number; low: number; high: number; strict?: string | undefined }>;

const trimmed = (value: Written) => String(value ?? '').trim();

function decimalReading(value: Written): number {
    return Number(trimmed(value).replace(THOUSANDS, whole => whole.replaceAll('.', '')).replace(/^([+-]?\d*),(\d*)$/, '$1.$2').replace(/^$/, 'NaN'));
}

export function hasTwoReadings(value: Written): boolean {
    return TWO_READINGS.test(trimmed(value));
}

function wholeReading(value: Written): number {
    return decimalReading(trimmed(value).replace(TWO_READINGS, whole => whole.replace('.', '')));
}

export function storedNumber(typed: string): number | string | null {
    const number = toNumericValue(typed);
    return hasTwoReadings(number) ? typed.trim() : number;
}

export function clearSpelling(number: number, bounds: Omit<MeasuredRow, 'value'> = {}): string {
    const text = String(number).replace('.', ',');
    return measuredNumber({ ...bounds, value: text }) === null ? `${text}0` : text;
}

export function rangeFlag({ value, low, high, strict }: RowReading): ObservationRangeFlag | null {
    if (strict === '<' ? value >= high : value > high) return 'alto';
    return (strict === '>' ? value <= low : value < low) ? 'basso' : null;
}

export function reportedFlag(refText: Written): ObservationRangeFlag | null {
    return REPORTED_FLAG[String(REPORTED_SIGNAL.exec(trimmed(refText))?.[1]).toUpperCase().replace(/[.;*]$/, '')] ?? null;
}

const withoutReportedFlag = (refText: Written) => trimmed(refText).replace(REPORTED_SIGNAL, '');

export function rowReadings({ value, refLow, refHigh, refText }: MeasuredRow): RowReading[] {
    const readings = [decimalReading, wholeReading];
    const decimalBounds = /^[^.]*\d,\d[^.]*$/.test(withoutReportedFlag(refText));
    const oneConvention = [value, refLow, refHigh].every(text => hasTwoReadings(text) || !trimmed(text));
    const strict = STRICT_LIMIT.exec(trimmed(refText))?.[1];
    const all = readings.flatMap(read => (decimalBounds ? [decimalReading] : oneConvention ? [read] : readings)
        .map(readBound => ({ value: read(value), low: readBound(refLow), high: readBound(refHigh), strict }))).filter(reading => Number.isFinite(reading.value));
    const ordered = all.filter(({ low, high }) => !(low > high));
    const rows = ordered.length ? ordered : all.flatMap(row => [{ ...row, low: NaN }, { ...row, high: NaN }]);
    const grouped = decimalReading(trimmed(value).replace(COMMA_BEFORE_THREE_DIGITS, '$1$2'));
    const reported = COMMA_BEFORE_THREE_DIGITS.test(trimmed(value)) ? reportedFlag(refText) : null;
    const pairs = rows.map(row => [{ ...row, value: grouped }, row] as const).filter(pair => [null, reported].includes(rangeFlag(pair[0])) && pair.some(row => rangeFlag(row) !== reported));
    return [...rows, ...pairs.map(([thousands]) => thousands)];
}

export function measuredNumber(row: MeasuredRow): number | null {
    const [number = null, ...others] = new Set(rowReadings(row).map(reading => reading.value));
    return others.length ? null : number;
}

export function toNumericValue(value: Written): number | null {
    return measuredNumber({ value });
}

export function measuredChange(latest: MeasuredRow, previous: MeasuredRow | undefined): number | null {
    const [now, before] = [measuredNumber(latest), measuredNumber(previous ?? { value: null })];
    return now !== null && before !== null ? now - before : null;
}

export function typedNumberProblem(typed: string, bounds: Omit<MeasuredRow, 'value'> = {}): { typed: string; choices: string } | null {
    const [decimal, whole] = new Set(rowReadings({ ...bounds, value: typed }).map(reading => clearSpelling(reading.value, bounds)));
    if (whole === undefined) return null;
    return { typed: `«${typed.trim()}»`, choices: `${whole} oppure ${decimal}` };
}

export function classifyObservationRange(row: MeasuredRow): ObservationSignal | null {
    const reported = reportedFlag(row.refText);
    if (reported) return reported;
    const [flag = null, ...others] = new Set(rowReadings(row).map(rangeFlag));
    return others.length ? 'da verificare' : flag;
}

export function formatReferenceRange(
    refLow: string | null | undefined,
    refHigh: string | null | undefined,
    refText?: string | null,
): string {
    const low = trimmed(refLow);
    const high = trimmed(refHigh);
    if (low && high) return `${low}-${high}`;
    if (high) return `< ${high}`;
    if (low) return `> ${low}`;
    return trimmed(refText);
}
