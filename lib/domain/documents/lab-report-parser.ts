import { classifyObservationRange, hasTwoReadings, rangeFlag, reportedFlag, type ObservationSignal } from '../../observation-range';

export interface ParsedLabResult {
    analyte: string;
    value: string;
    unit: string;
    referenceRange: {
        text: string;
        low?: string;
        high?: string;
    };
    flag?: ObservationSignal;
    lineNumber: number;
    sourceLine: string;
}

const NUMBER_SOURCE = String.raw`-?\d+(?:[.,]\d+)?`;
const UNIT_SOURCE = String.raw`(?:mg\/dL|mg\/L|g\/dL|g\/L|mmol\/L|mEq\/L|U\/L|UI\/L|mUI\/L|uUI\/mL|[µμ]UI\/mL|ng\/mL|ng\/dL|pg\/mL|pg|fL|%|[µμu]g\/dL|[µμu]mol\/L|10(?:\^|\*)[36]\/[µμu]L)`;
const RANGE_SOURCE = String.raw`(?:${NUMBER_SOURCE}\s*[-–]\s*${NUMBER_SOURCE}|[<>]=?\s*${NUMBER_SOURCE})`;
const labRow = (unitSource: string) => new RegExp(
    String.raw`^(?<analyte>[\p{L}][\p{L}\p{N}()./' +%-]{1,79}?)\s+(?<leadingMark>\*{1,2}\s*)?(?<value>${NUMBER_SOURCE})(?<valueMark>\s*\*{1,2})?\s+${unitSource}\(?(?<range>${RANGE_SOURCE})\)?(?:\s+(?<flag>H|L|ALTO|BASSO|HIGH|LOW|↑|↓|\*{1,2}))?$`,
    'iu',
);
const LAB_ROW_WITHOUT_UNIT = labRow('');

export interface LabReportUnits {
    spellings: readonly string[];
    acceptsMissingUnit: (analyte: string) => boolean;
    knowsAnalyte: (analyte: string) => boolean;
}

const LEGACY_UNITS: LabReportUnits = { spellings: [], acceptsMissingUnit: () => false, knowsAnalyte: () => false };
const escapeRegExp = (value: string) => value.replace(/[.*+?^${}()|[\]\\/]/gu, '\\$&');
function forUnits(build: (spellings: string[]) => RegExp): (units: LabReportUnits) => RegExp {
    const built = new WeakMap<LabReportUnits, RegExp>();
    return units => {
        const row = built.get(units) ?? build([UNIT_SOURCE, ...[...units.spellings].sort((a, b) => b.length - a.length).map(escapeRegExp)]);
        built.set(units, row);
        return row;
    };
}
const labRowWithUnit = forUnits(spellings => labRow(String.raw`(?<unit>${spellings.join('|')})\s+`));

const HEADER_OR_NOISE = /^(?:esame|analita|parametro|risultato|valore|unita|unità|intervallo|range|valori? di riferimento|metodo|materiale|campione)\b/i;

const decimalText = (written = '') => written.replace(',', '.');
const keptText = (written: string) => hasTwoReadings(decimalText(written)) ? written : decimalText(written);

function normalizeUnit(value: string): string {
    const normalized = value.replace(/[µμ]/g, 'u');
    const cellCount = normalized.match(/^10(?:\^|\*)([36])\/uL$/i);
    if (cellCount) return `10*${cellCount[1]}/uL`;

    const canonicalUnits: Record<string, string> = {
        'mg/dl': 'mg/dL',
        'mg/l': 'mg/L',
        'g/dl': 'g/dL',
        'g/l': 'g/L',
        'mmol/l': 'mmol/L',
        'meq/l': 'mEq/L',
        'u/l': 'U/L',
        'ui/l': 'U/L',
        'mui/l': 'mUI/L',
        'uui/ml': 'uUI/mL',
        'ng/ml': 'ng/mL',
        'ng/dl': 'ng/dL',
        'pg/ml': 'pg/mL',
        pg: 'pg',
        fl: 'fL',
        '%': '%',
        'ug/dl': 'ug/dL',
        'umol/l': 'umol/L',
    };
    return canonicalUnits[normalized.toLowerCase()] ?? normalized;
}

const PRINTED_RANGE = new RegExp(String.raw`^(?:(?<low>${NUMBER_SOURCE})\s*[-–]\s*(?<high>${NUMBER_SOURCE})|<=?\s*(?<below>${NUMBER_SOURCE})|>=?\s*(?<above>${NUMBER_SOURCE}))$`);

function normalizeLine(line: string): string {
    return line
        .replace(/\u00a0/g, ' ')
        .replace(/[|;\t]+/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();
}

const ANY_NUMBER = String.raw`(?!\d{1,2}(?:/\d{1,2}/|-\d{1,2}-|\.\d{1,2}\.)\d{2})-?(?!0\d)\d[\d.,']*`;
const ANY_RANGE = String.raw`(?:${ANY_NUMBER}\s*[-–]\s*${ANY_NUMBER}|[<>≤≥]=?\s*${ANY_NUMBER})`;
const unreadRow = forUnits(spellings => new RegExp(
    String.raw`^(?=\P{L}{0,6}\p{L})(?:.{80,}\s${ANY_NUMBER}\s*(?=\S*/)(?:${spellings.join('|')})(?![\p{L}\p{N}/])|.{2,79}?\s(?:[<>≤≥]=?\s*|\*{1,2}\s*)?${ANY_NUMBER}(?:[\s*]*(?!%(?!\s+\(?${ANY_RANGE}))(?:${spellings.join('|')})(?![\p{L}\p{N}/])|(?!\s+(?:tel|fax|ore|pagin))(?:\s*[^\s\d]\S{0,14}|\s+\S{1,15})?\s+\(?${ANY_RANGE}\)?(?:\s+\S{1,6})?$))`, 'iu'));
const resultNumber = forUnits(spellings => new RegExp(
    String.raw`(?=\s(?:[<>≤≥]=?\s*|\*{1,2}\s*)?${ANY_NUMBER}(?:[\s*]*(?:${spellings.join('|')})(?![\p{L}\p{N}/])|(?:\s+\S{1,15})?\s+\(?${ANY_RANGE}))`, 'giu'));

function knownEnding(text: string, units: LabReportUnits): string {
    const [known = ''] = text.split(' ').slice(-8).map((_word, at, words) => words.slice(at).join(' ')).filter(units.knowsAnalyte);
    return known;
}

export function looksLikeLabResult(sourceLine: string, units: LabReportUnits): boolean {
    const line = normalizeLine(sourceLine).replace(/^(?:[-*+>#]+ )+/, '').replace(/^(?:esame|materiale|campione)\b(?:[^:]{0,30}:[\s\d/-]*|(?=.{80}))/i, '');
    return !HEADER_OR_NOISE.test(line) && unreadRow(units).test(line)
        || [...line.matchAll(resultNumber(units))].some(({ index }) => knownEnding(line.slice(0, index), units));
}

function parseLabRow(sourceLine: string, lineNumber: number, units: LabReportUnits): ParsedLabResult | undefined {
    const line = normalizeLine(sourceLine);
    const { analyte: name = '', value = '', unit = '', range = '', flag: mark = '' } = (line.match(labRowWithUnit(units)) ?? line.match(LAB_ROW_WITHOUT_UNIT))?.groups ?? {};
    const analyte = name.trim();
    if (HEADER_OR_NOISE.test(line) || !(unit || units.acceptsMissingUnit(analyte)) || value.replace(/\D/g, '').length > 8
        || analyte.length < 2 || /\d{4,}/.test(analyte.replace(/\bCKD-EPI\s*(?:2009|2021)\b/giu, ''))) return undefined;

    const { low, high, below, above } = PRINTED_RANGE.exec(range)?.groups ?? {};
    const [from, to] = [low ?? above, high ?? below];
    const decimal = { value: Number(decimalText(value)), low: Number(decimalText(from) || NaN), high: Number(decimalText(to) || NaN), strict: /^[<>](?!=)/.exec(range)?.[0] };
    const stated = reportedFlag(`${range} ${mark}`);
    if (decimal.low > decimal.high || stated && stated !== rangeFlag(decimal)) return undefined;

    const bounds = { ...from && { low: keptText(from) }, ...to && { high: keptText(to) } }, kept = keptText(value);
    const flag = classifyObservationRange({ value: kept, refLow: bounds.low, refHigh: bounds.high, refText: range }) ?? undefined;
    return { analyte, value: kept, unit: normalizeUnit(unit), referenceRange: { text: range, ...bounds }, flag, lineNumber, sourceLine: sourceLine.trim() };
}

/** Estrae solo righe complete e non ambigue. Nessun dato viene persistito. */
export function parseItalianLabReport(text: string, units: LabReportUnits = LEGACY_UNITS): ParsedLabResult[] {
    const results: ParsedLabResult[] = [];
    for (const [index, line] of text.replace(/\r/g, '').split('\n').entries()) {
        const parsed = parseLabRow(line, index + 1, units);
        if (parsed) results.push(parsed);
    }
    return results;
}
