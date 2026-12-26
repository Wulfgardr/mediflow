import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import test from 'node:test';
import type { Observation } from './db';
import { looksLikeLabResult, parseItalianLabReport } from './domain/documents/lab-report-parser';
import { REPORT_UNITS } from './domain/documents/dossier-sections';
import { classifyObservationRange, hasTwoReadings, measuredChange, measuredNumber, rangeFlag, typedNumberProblem } from './observation-range';
import { outOfRangeAfter } from './patient-sheet-activity';
import { projectQuadroMeasures } from './patient-quadro';

type Bound = number | null;
const EXAMS: readonly [string, string, Bound, Bound, ...number[]][] = [
    ['Piastrine', '/uL', 150000, 400000, 250000, 45000, 1250000], ['Globuli bianchi', '/uL', 4000, 10000, 6080, 1200, 25400], ['Globuli bianchi', '10^3/uL', 4, 10, 6.08, 1.2, 25.4],
    ['Eritrociti', '10^6/uL', 4.5, 5.9, 5.125, 3.25, 7.1], ['Emoglobina', 'g/dL', 13, 17, 14.5, 6.8, 19.2], ['Ematocrito', '%', 40, 52, 44.5, 21, 61.5], ['MCV', 'fL', 80, 100, 90, 61.5, 122],
    ['TSH', 'mUI/L', 0.27, 4.2, 1.875, 0.005, 12.5], ['Ferritina', 'ng/mL', 13, 150, 98, 4.8, 4853], ['Troponina T', 'ng/L', null, 14, 5.2, 1204], ['NT-proBNP', 'pg/mL', null, 125, 80.5, 12500],
    ['CK', 'U/L', 26, 192, 110, 12, 14600], ['AST', 'U/L', 5, 40, 22, 2, 2005], ['ALT', 'U/L', 5, 41, 28.5, 3, 1250], ['GGT', 'U/L', 8, 61, 27, 4, 1875], ['LDH', 'U/L', 135, 225, 180, 90, 3400],
    ['Fosfatasi alcalina', 'U/L', 40, 129, 72, 18, 1640], ['Amilasi', 'U/L', 28, 100, 55, 9, 2700], ['Lipasi', 'U/L', 13, 60, 31, 6, 1005], ['Potassio', 'mmol/L', 3.5, 5.1, 4.25, 2.125, 7.8],
    ['Sodio', 'mmol/L', 136, 145, 140, 112, 171], ['Calcio', 'mg/dL', 8.6, 10.2, 9.4, 5.9, 14.125], ['Magnesio', 'mg/dL', 1.6, 2.6, 2.05, 0.8, 5.25], ['Fosforo', 'mg/dL', 2.5, 4.5, 3.375, 0.9, 9.5],
    ['Creatinina', 'mg/dL', 0.7, 1.2, 0.95, 0.31, 9.875], ['Urea', 'mg/dL', 17, 49, 33, 8, 312], ['Glucosio', 'mg/dL', 70, 99, 86, 31, 1120], ['Colesterolo totale', 'mg/dL', null, 200, 165, 1035],
    ['Trigliceridi', 'mg/dL', null, 150, 95, 6080], ['Bilirubina totale', 'mg/dL', 0.2, 1.2, 0.675, 0.1, 31.5], ['Proteina C reattiva', 'mg/L', null, 5, 1.125, 412], ['IgG', 'mg/dL', 700, 1600, 1100, 210, 4300],
    ['IgA', 'mg/dL', 70, 400, 215, 12, 2150], ['Vitamina B12', 'pg/mL', 197, 771, 450, 95, 2000], ['25-OH vitamina D', 'ng/mL', 30, 100, 41.5, 4.5, 162], ['PSA', 'ng/mL', null, 4, 1.234, 1230],
    ['INR', '', 0.8, 1.2, 1.005, 0.5, 8.4], ['D-dimero', 'ng/mL', null, 500, 312, 14250], ['Peso specifico', '', 1.005, 1.03, 1.015, 1.001, 1.045],
];
const MARKS = [['H', 'alto'], ['High', 'alto'], ['ALTO.', 'alto'], ['↑', 'alto'], ['L', 'basso'], ['low;', 'basso'], ['Basso*', 'basso'], ['↓', 'basso']] as const;
type Style = { decimal: '.' | ','; thousands: boolean; padded: boolean };
const STYLES: readonly Style[] = [
    { decimal: ',', thousands: true, padded: false }, { decimal: ',', thousands: false, padded: false }, { decimal: '.', thousands: false, padded: false },
    { decimal: ',', thousands: true, padded: true }, { decimal: ',', thousands: false, padded: true }, { decimal: '.', thousands: false, padded: true },
];
const REPORTED = new Date('2026-12-22T09:00:00Z'), BEFORE = new Date('2026-12-10T09:00:00Z');

function written(number: number, { decimal, thousands, padded }: Style) {
    const [whole = '', digits = ''] = (padded ? number.toFixed(3) : String(number)).split('.');
    return (thousands ? whole.replace(/\B(?=(?:\d{3})+$)/gu, '.') : whole) + (digits && decimal + digits);
}
const uniform = (row: readonly (string | null)[]) => row.every(text => text === null || /^[1-9]\d{0,2}\.\d{3}$/u.test(text));
const observation = (id: string, observedAt: Date, row: Pick<Observation, 'value' | 'refLow' | 'refHigh' | 'refText'>): Observation => ({
    id, patientId: 'sintetico', codeSystem: 'LOINC', code: 'sintetico', display: 'Misura sintetica', unitSystem: 'UCUM', unitCode: 'U/L', observedAt, createdAt: observedAt, version: 1, ...row });

function* reports() {
    for (const [name, unit, low, high, ...numbers] of EXAMS) for (const number of new Set([...numbers, ...(low === null || high === null ? [] : [low, high])])) for (const style of STYLES) for (const boundStyle of STYLES) {
        const value = written(number, style), refLow = low === null ? null : written(low, boundStyle), refHigh = high === null ? null : written(high, boundStyle);
        if (style.decimal !== boundStyle.decimal && uniform([value, refLow, refHigh])) continue;
        const refText = refLow && refHigh ? `${refLow} - ${refHigh}` : refHigh ? `< ${refHigh}` : `> ${refLow}`;
        yield { name, unit, number, flag: rangeFlag({ value: number, low: low ?? NaN, high: high ?? NaN }), value, refLow, refHigh, refText, plain: style === STYLES[1] && boundStyle === STYLES[1] };
    }
}

test('nessuna grafia dà un’indicazione, una variazione o un punto diversi dal vero e nessun critico sparisce', async t => {
    const css = registerHooks({ load: (url, context, next) => url.endsWith('.module.css') ? { shortCircuit: true, format: 'commonjs', source: 'module.exports = {}' } : next(url, context) });
    t.after(() => css.deregister());
    const { measureSeries } = await import('../components/measure-trend');
    const seen = { settled: 0, uncertain: 0 }, unread = new Set<string>();
    let turn = 0;
    const previous = observation('prima', BEFORE, { value: '7', refLow: null, refHigh: null, refText: null });
    for (const report of reports()) {
        for (const [stated, expected] of [['', report.flag], MARKS[turn++ % 4]!, MARKS[4 + turn % 4]!] as const) {
            const line = `${report.name} ${report.value} ${report.unit} ${report.refText} ${stated}`.trim();
            const [parsed] = parseItalianLabReport(line, REPORT_UNITS);
            if (!parsed) {
                assert.ok(looksLikeLabResult(line, REPORT_UNITS), `sparita: ${line}`);
                if (report.plain && !stated) unread.add(`${report.name} ${report.unit}`);
            } else if (parsed.flag !== (expected ?? undefined)) assert.equal(parsed.flag, 'da verificare', line);
            const old = (text: string | null) => text && text.replace(',', '.');
            const lostComma = report.value.includes(',') && !/,\d/u.test(report.refText) && uniform([old(report.value), report.refLow, report.refHigh]);
            const stored = [
                { value: report.value, refLow: report.refLow, refHigh: report.refHigh, refText: null },
                ...(lostComma || [report.value, report.refLow, report.refHigh].some(text => text && /\..*[.,]/u.test(text)) ? [] : [{ value: old(report.value)!, refLow: old(report.refLow), refHigh: old(report.refHigh), refText: report.refText }]),
                ...(parsed ? [{ value: parsed.value, refLow: parsed.referenceRange.low ?? null, refHigh: parsed.referenceRange.high ?? null, refText: parsed.referenceRange.text }] : []),
            ];
            for (const row of stored) {
                const current = observation('dopo', REPORTED, row), context = `${line} -> ${JSON.stringify(row)}`;
                const signal = classifyObservationRange(current);
                if (signal !== report.flag) assert.equal(signal, 'da verificare', context);
                const [measure] = projectQuadroMeasures([previous, current]);
                const point = measureSeries([previous, current], current.id).find(({ time }) => time === REPORTED.getTime());
                if (point && point.value !== null) assert.equal(point.value, report.number, context);
                const change = measuredChange(current, previous);
                if (change !== null) assert.equal(change, report.number - 7, context);
                assert.equal(measure?.delta === undefined, change === null, context);
                assert.equal(outOfRangeAfter([previous, current], new Date('2026-12-20T09:00:00Z'), new Date('2026-12-25T09:00:00Z')).length, signal ? 1 : 0, context);
                seen[signal === 'da verificare' ? 'uncertain' : 'settled'] += 1;
            }
            if (report.plain && parsed) assert.equal(parsed.flag, expected ?? undefined, line);
        }
    }
    assert.ok(new Set(EXAMS.map(([name]) => name)).size >= 30);
    assert.ok(seen.settled > seen.uncertain && seen.uncertain > 0, JSON.stringify(seen));
    assert.deepEqual([...unread], ['Piastrine /uL', 'Globuli bianchi /uL', '25-OH vitamina D ng/mL', 'Peso specifico ']);
});

type Outcome = 'alto' | 'basso' | null;
const CONVENTIONS: Record<string, (number: number) => string> = {
    'migliaia con il punto': number => number.toLocaleString('it-IT', { useGrouping: 'always', maximumFractionDigits: 3 }),
    'virgola': number => String(number).replace('.', ','),
    'virgola a tre decimali': number => number.toFixed(3).replace('.', ','),
    'punto': number => String(number),
    'punto a tre decimali': number => number.toFixed(3),
    'punto a tre decimali, interi senza': number => Number.isInteger(number) ? String(number) : number.toFixed(3),
};
const TRUE_NUMBERS = [0.7, 1.2, 1.6, 2.5, 4.853, 10, 90, 150, 250, 700, 1200, 1600, 2500, 4853, 10000, 90000, 150000, 250000];
const TRUE_LIMITS: readonly (readonly [Bound, Bound])[] = [[700, 1600], [0.7, 1.6], [1.5, 10], [1500, 10000], [0, 1.2], [0, 1200], [150, 400], [150000, 400000], [2.5, 700], [2500, 90000],
    [null, 1.6], [null, 1600], [null, 10], [1.2, null], [1200, null], [70, null], [70000, null]];

function outcomeOf(number: number, low: Bound, high: Bound, strict: boolean): Outcome {
    if (high !== null && (number > high || (strict && number === high))) return 'alto';
    return low !== null && (number < low || (strict && number === low)) ? 'basso' : null;
}

function writtenRows() {
    const rows = new Map<string, { value: string; refLow: string | null; refHigh: string | null; refText: string; numbers: Set<number>; outcomes: Set<Outcome> }>();
    const listed = [...TRUE_NUMBERS, ...TRUE_LIMITS.flat().filter(limit => limit !== null)];
    const values = new Set([...listed, ...listed.filter(number => number >= 1 && number < 1000).map(number => Math.round(number * 1000))]);
    for (const limit of TRUE_LIMITS) for (const strict of limit.includes(null) ? [true, false] : [false]) for (const number of values) {
        const [low, high] = limit;
        for (const [valueName, writeValue] of Object.entries(CONVENTIONS)) for (const [limitName, writeLimit] of Object.entries(CONVENTIONS)) {
            const value = writeValue(number), refLow = low === null ? null : writeLimit(low), refHigh = high === null ? null : writeLimit(high);
            if ((valueName === 'migliaia con il punto') !== (limitName === 'migliaia con il punto') && uniform([value, refLow, refHigh])) continue;
            const refText = refLow && refHigh ? `${refLow} - ${refHigh}` : `${refHigh ? '<' : '>'}${strict ? '' : '='} ${refHigh ?? refLow}`;
            const key = `${value} | ${refText}`;
            const row = rows.get(key) ?? { value, refLow, refHigh, refText, numbers: new Set(), outcomes: new Set() };
            row.numbers.add(number);
            row.outcomes.add(outcomeOf(number, low, high, strict));
            rows.set(key, row);
        }
    }
    return rows;
}

test('ogni riga con più numeri possibili resta da verificare e le altre restano leggibili', () => {
    const wrong: string[] = [], seen = { ambiguous: 0, uncertain: 0, clear: 0 };
    const check = (right: boolean, message: string) => { if (!right) wrong.push(message); };
    for (const [key, { numbers, outcomes, ...row }] of writtenRows()) {
        const signal = classifyObservationRange(row), number = measuredNumber(row);
        check(number === null || (numbers.size === 1 && numbers.has(number)), `${key}: numero ${number}`);
        check(signal === 'da verificare' || (outcomes.size === 1 && outcomes.has(signal)), `${key}: ${signal}`);
        check((typedNumberProblem(row.value, row) === null) === (number !== null), `${key}: domanda del modulo`);
        if (![row.value, row.refLow, row.refHigh].some(text => hasTwoReadings(text)) && number !== null) {
            check(signal !== 'da verificare', `${key}: chiaro ma da verificare`);
            seen.clear += 1;
        }
        if (numbers.size > 1) seen.ambiguous += 1;
        if (outcomes.size > 1) seen.uncertain += 1;
        for (const [stated, expected] of [['', signal], ...MARKS] as const) {
            const line = `IgG ${row.value} mg/dL ${row.refText} ${stated}`.trim(), [parsed] = parseItalianLabReport(line);
            if (!parsed) { check(row.value.replace(/\D/gu, '').length > 8 || looksLikeLabResult(line, REPORT_UNITS), `${line}: sparita`); continue; }
            const stored = { value: parsed.value, refLow: parsed.referenceRange.low ?? null, refHigh: parsed.referenceRange.high ?? null, refText: parsed.referenceRange.text };
            const reread = classifyObservationRange(stored), kept = measuredNumber(stored);
            check((parsed.flag ?? null) === signal && reread === signal, `${line}: importazione ${parsed.flag}, rilettura ${reread}`);
            check(['da verificare', expected].includes(signal), `${line}: segno contrario`);
            check(kept === number, `${line}: registrato ${kept}`);
            check(kept !== null || parsed.value === row.value, `${line}: riscritto ${parsed.value}`);
        }
    }
    assert.deepEqual(wrong.slice(0, 40), [], `${wrong.length} righe`);
    assert.ok(seen.ambiguous > 50 && seen.uncertain > 50 && seen.clear > seen.uncertain, JSON.stringify(seen));
});
