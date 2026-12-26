import test from 'node:test';
import assert from 'node:assert/strict';
import { SYNTHETIC_LAB_REPORT_FIXTURES } from './lab-report-parser.fixtures.ts';
import { looksLikeLabResult, parseItalianLabReport } from './lab-report-parser.ts';
import { hasTwoReadings, measuredNumber } from '../../observation-range.ts';
import type { Observation } from '../../db.ts';
import { projectQuadroMeasures } from '../../patient-quadro.ts';

for (const fixture of SYNTHETIC_LAB_REPORT_FIXTURES) {
    test(`parses synthetic Italian lab fixture: ${fixture.id}`, () => {
        const results = parseItalianLabReport(fixture.text);
        assert.deepEqual(results.map((result) => result.analyte), [...fixture.expectedAnalytes]);
    });
}

test('normalizes decimal commas, unilateral ranges, UCUM units and range flags', () => {
    const results = SYNTHETIC_LAB_REPORT_FIXTURES.flatMap((fixture) => parseItalianLabReport(fixture.text));
    const creatinine = results.find((result) => result.analyte === 'Creatinina');
    const crp = results.find((result) => result.analyte === 'Proteina C reattiva');
    const whiteCells = results.find((result) => result.analyte === 'Globuli bianchi');

    assert.deepEqual(creatinine, {
        analyte: 'Creatinina', value: '1.35', unit: 'mg/dL',
        referenceRange: { text: '0,50 - 1,10', low: '0.50', high: '1.10' },
        flag: 'alto', lineNumber: 3,
        sourceLine: 'Creatinina    1,35 *    mg/dL    0,50 - 1,10    H',
    });
    assert.deepEqual(crp?.referenceRange, { text: '< 5', high: '5' });
    assert.equal(crp?.flag, undefined);
    assert.equal(whiteCells?.unit, '10*3/uL');
});

test('preserves strict and inclusive unilateral bounds at the threshold', () => {
    const results = parseItalianLabReport(`Proteina C reattiva 5 mg/L < 5 H
TSH 4 uUI/mL > 4 L
Sodio 145 mmol/L <= 145`);

    assert.deepEqual(results.map(({ analyte, flag }) => ({ analyte, flag })), [
        { analyte: 'Proteina C reattiva', flag: 'alto' },
        { analyte: 'TSH', flag: 'basso' },
        { analyte: 'Sodio', flag: undefined },
    ]);
});

test('canonicalizes supported unit casing and rejects ambiguous compact cell counts', () => {
    const [sodium] = parseItalianLabReport('Sodio 140 MMOL/L 136-145');

    assert.equal(sodium?.unit, 'mmol/L');
    assert.deepEqual(parseItalianLabReport('Globuli bianchi 7,2 103/uL 4-10'), []);
});

test('discards incomplete, malformed and contradictory rows instead of guessing', () => {
    const text = `Glicemia 104 mg/dL
Creatinina 1,20 0,50-1,10
Codice pratica 202607170001 mg/dL 0-10
Potassio 6,2 mmol/L 3,5-5,1 L
Sodio 140 mmol/L 136-145 H
Proteina C reattiva > 5 mg/L < 5 H
TSH < 4 uUI/mL > 4 L
Calcio sette mg/dL 8,5-10,5`;

    assert.deepEqual(parseItalianLabReport(text), []);
});

test('three decimals written with a comma keep their stated flag', () => {
    const results = parseItalianLabReport(`Emoglobina 12,500 g/dL 13 - 17 L
Glucosio 11,5 mg/dL 4,000 - 10,000 H
Glucosio 250.000 mg/dL 150.000 - 400.000`);
    assert.deepEqual(results.map(({ value, flag }) => [value, flag]), [['12,500', 'basso'], ['11.5', 'alto'], ['250.000', undefined]]);
});

const imported = (line: string, day = 1): Observation & { flag: string | undefined } => {
    const [row] = parseItalianLabReport(line);
    assert.ok(row, line);
    return { id: String(day), patientId: 'sintetico', codeSystem: 'LOINC' as const, code: 'sintetico', display: row.analyte, unitSystem: 'UCUM' as const, unitCode: row.unit,
        value: row.value, refLow: row.referenceRange.low ?? null, refHigh: row.referenceRange.high ?? null, refText: row.referenceRange.text, observedAt: new Date(2026, 9, day), createdAt: new Date(2026, 9, day), flag: row.flag };
};

test('the sheet repeats the flag given at import', () => {
    for (const [line, expected] of [
        ['Potassio 5,4 mmol/L 3,500 - 5,100 H', 'alto'], ['Glucosio 11,5 mg/dL 4,000 - 10,000 H', 'alto'], ['Potassio 6,2 mmol/L 3,5-5,1', 'alto'],
        ['Emoglobina 12,500 g/dL 13 - 17 L', 'basso'], ['Emoglobina 12.500 g/dL 13 - 17 L', 'da verificare'], ['Ferritina 4.853 ng/mL 13 - 150', 'da verificare'],
        ['Glucosio 250,000 mg/dL 150000 - 400000', 'da verificare'], ['HDL 35,000 mg/dL > 40 L', 'da verificare'],
        ['Proteina C reattiva 5 mg/L < 5 H', 'alto'], ['Proteina C reattiva 5 mg/L < 5', 'alto'], ['Glucosio 70 mg/dL > 70 L', 'basso'],
        ['Enzima 2,345 U/L 5 - 40', 'basso'], ['Enzima 2.500 U/L 5 - 40 L', 'da verificare'],
    ] as const) {
        const row = imported(line);
        assert.equal(row.flag, expected, line);
        assert.equal(projectQuadroMeasures([row], { onlyOutOfRange: true })[0]?.outOfRange, expected, line);
    }
});

test('a row with reversed limits is not read and one with a single limit at zero is', () => {
    assert.deepEqual(['Potassio 4,1 mmol/L 5,1 - 3,5', 'IgG 1.200 mg/dL 1600 - 700', 'Enzima 3 U/L 0 - 5', 'Enzima 3 U/L > 0'].map(line => parseItalianLabReport(line).length), [0, 0, 1, 1]);
});

test('a flag that the written numbers do not give leaves the row unread', () => {
    const units = { spellings: [], acceptsMissingUnit: () => false, knowsAnalyte: () => false };
    for (const line of ['Ferritina 4,853 ng/mL 13 - 150 H', 'Ferritina 4.853 ng/mL 13 - 150 H', 'TSH 4.200 mUI/L 0.270 - 4.200 H', 'Potassio 6,2 mmol/L 3,5 - 5,1 L', 'Glucosio 90 mg/dL 70 - 100 H',
        'Ferritina 200 ng/mL 13 - 150 H.', 'Ferritina 200 ng/mL 13 - 150 (H)', 'Ferritina 200 ng/mL 13 - 150 Elevato', 'Piastrine 1.250.000 U/L 150.000 - 400.000', 'IgG 1.100 mg/dL 700 - 1.600', '25-OH vitamina D 18,5 ng/mL 30 - 100', 'Neutrofili 40.00 % 40.00-75.00 Low'])
        assert.deepEqual([parseItalianLabReport(line).length, looksLikeLabResult(line, units)], [0, true], line);
});

test('a row that looks like a result and is not read is recognised', () => {
    const units = { spellings: [], acceptsMissingUnit: () => false, knowsAnalyte: () => false };
    for (const line of ['TSH < 0,5 mUI/L 0,270 - 4,200', 'Troponina > 50 pg/mL', 'Glicemia 104 mg/dL', 'Glicemia 104 70 - 99', 'Globuli bianchi 7,2 103/uL 4-10', 'Piastrine 1,250,000 /uL 150,000 - 400,000'])
        assert.ok(parseItalianLabReport(line, units).length || looksLikeLabResult(line, units), line);
    for (const line of ['Esame 5 mg/dL 1 - 2', 'Controllo tra 6 mesi', 'Prelievo del 12/10/2026 ore 8.30', 'Riduzione del 20 % del peso', 'Pagina 2 di 3', 'Via delle Betulle 12'])
        assert.equal(looksLikeLabResult(line, units), false, line);
});

test('three decimals written with a comma stay in the variation', () => {
    const rows = ['1,250', '2,341', '9,340'].map((value, index) => imported(`TSH ${value} mUI/L 0,270 - 4,200`, index + 1));
    assert.deepEqual(rows.map(measuredNumber), [1.25, 2.341, 9.34]);
    assert.match(projectQuadroMeasures(rows)[0]?.delta ?? '', /^\+7 mUI\/L/u);
});

test('a point beside a comma is never read as decimal', () => {
    for (const line of ['Ferritina 4.853 ng/mL 13,0 - 150,0', 'CK 14.600 U/L 26,0 - 192,0', 'AST 2.005 U/L 5,0 - 40,0', 'CK 160.000 U/L 26,0 - 192,0', 'Ferritina 5,5 ng/mL 0,5 - 5.200']) {
        const row = imported(line, 2);
        assert.equal(row.flag, 'da verificare', line);
        const [measure] = projectQuadroMeasures([imported('Ferritina 980 ng/mL 13,0 - 150,0'), row]);
        assert.equal(measure?.outOfRange, 'da verificare', line);
        if (hasTwoReadings(row.value)) assert.deepEqual([measure?.delta, measuredNumber(row)], [undefined, null], line);
    }
    assert.equal(imported('TSH 5,1 mUI/L 0.270 - 4,200').flag, 'alto');
    for (const line of ['TSH 5.1 mUI/L 3,5 - 4.200', 'Potassio 5,4 mmol/L 3.500 - 5.100', 'Potassio 5,412 mmol/L 3.500 - 5.100']) assert.equal(imported(line).flag, 'da verificare', line);
    assert.equal(imported('Potassio 5,4 mmol/L 3.500 - 5.100').value, '5.4');
});

test('an imported value whose two readings disagree stays out of variation and chart', () => {
    const rows = [imported('Ferritina 980 ng/mL 13 - 150'), imported('Ferritina 4.853 ng/mL 13 - 150', 2)];
    assert.equal(projectQuadroMeasures(rows)[0]?.delta, undefined);
    assert.deepEqual(rows.map(measuredNumber), [980, null]);
    assert.equal(measuredNumber({ value: '1.015', refLow: '1.005', refHigh: '1.030', refText: '1.005 - 1.030' }), null);
});
