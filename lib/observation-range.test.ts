import test from 'node:test';
import assert from 'node:assert/strict';
import {
    classifyObservationRange,
    formatReferenceRange,
    measuredChange,
    measuredNumber,
    toNumericValue,
    typedNumberProblem,
} from './observation-range';
import { outOfRangeAfter } from './patient-sheet-activity';

const flag = (value: number | string, refLow?: string | null, refHigh?: string | null, refText?: string) =>
    classifyObservationRange({ value, refLow, refHigh, refText });

test('toNumericValue never coerces null/undefined/empty to 0', () => {
    assert.equal(toNumericValue(null), null);
    assert.equal(toNumericValue(undefined), null);
    assert.equal(toNumericValue(''), null);
    assert.equal(toNumericValue('  '), null);
    assert.equal(toNumericValue(12), 12);
    assert.equal(toNumericValue('12.5'), 12.5);
    assert.equal(toNumericValue('12,5'), 12.5); // virgola decimale italiana
    assert.equal(toNumericValue('120/80'), null);
    assert.equal(toNumericValue('positivo'), null);
    assert.equal(toNumericValue(Number.NaN), null);
});

test('classifyObservationRange returns null when both bounds are absent', () => {
    assert.equal(flag(150, null, null), null);
    assert.equal(flag(150, undefined, undefined), null);
    assert.equal(flag(150, '', ''), null);
});

test('classifyObservationRange returns null for non-numeric value even with bounds', () => {
    assert.equal(flag('positivo', '10', '20'), null);
    assert.equal(flag('120/80', '10', '20'), null);
});

test('classifyObservationRange flags alto/basso with two numeric bounds', () => {
    assert.equal(flag(25, '10', '20'), 'alto');
    assert.equal(flag(5, '10', '20'), 'basso');
    assert.equal(flag(15, '10', '20'), null);
    assert.equal(flag(10, '10', '20'), null);
    assert.equal(flag(20, '10', '20'), null);
});

test('classifyObservationRange supports unilateral bounds (e.g. < 200)', () => {
    // solo refHigh: flag solo alto, mai basso (refLow null non diventa 0)
    assert.equal(flag(250, null, '200'), 'alto');
    assert.equal(flag(150, null, '200'), null);
    assert.equal(flag(-5, null, '200'), null);
    // solo refLow: flag solo basso
    assert.equal(flag(3, '5', null), 'basso');
    assert.equal(flag(9, '5', null), null);
});

test('formatReferenceRange is null-safe and never prints null', () => {
    assert.equal(formatReferenceRange('10', '20'), '10-20');
    assert.equal(formatReferenceRange(null, '200'), '< 200');
    assert.equal(formatReferenceRange('5', null), '> 5');
    assert.equal(formatReferenceRange(null, null, 'Negativo'), 'Negativo');
    assert.equal(formatReferenceRange(null, null), '');
    // bound presente vince sul refText
    assert.equal(formatReferenceRange(null, '200', 'qualcosa'), '< 200');
});

test('toNumericValue reads Italian thousands and refuses a number with two meanings', () => {
    assert.equal(toNumericValue('1.200,5'), 1200.5);
    assert.equal(toNumericValue('1.200.000'), 1200000);
    assert.equal(toNumericValue('1.200'), null);
    assert.equal(toNumericValue('250.000'), null);
    assert.equal(toNumericValue('0.270'), 0.27);
    assert.equal(toNumericValue('1,005'), 1.005);
    assert.equal(toNumericValue('1.005'), null);
});

test('an ambiguous number is flagged only when both meanings agree', () => {
    assert.equal(flag('1.200', '300', '900'), 'da verificare');
    assert.equal(flag('1.234', '300', '900'), 'da verificare');
    assert.equal(flag('850', '300', '1.200'), null);
    assert.equal(flag('1,2', '300', '900'), 'basso');
    assert.equal(flag('90.000', '150.000', '400.000'), 'basso');
    assert.equal(flag('250.000', '150.000', '400.000'), null);
    assert.equal(flag('1.035', '1.005', '1.030'), 'alto');
});

test('a bound written with a point keeps both its readings', () => {
    assert.equal(flag('5.1', '0.270', '4.200'), 'da verificare');
    assert.equal(flag('3.125', '3.5', '5.1'), 'da verificare');
    assert.equal(flag('850.5', '200', '1.200'), null);
});

test('the sheet shows an ambiguous reference and an ambiguous previous value as written', () => {
    const row = (id: string, value: string, day: number) => ({ id, value, version: 1, patientId: 'sintetico', codeSystem: 'LOINC' as const, code: 'sintetico', display: 'Misura sintetica',
        unitSystem: 'UCUM' as const, unitCode: '1', refLow: '150.000', refHigh: '400,5', observedAt: new Date(2026, 9, day), createdAt: new Date(2026, 9, day) });
    const [result] = outOfRangeAfter([row('a', '250.000', 1), row('b', '90.000', 3)], new Date(2026, 9, 2), new Date(2026, 9, 4));
    assert.deepEqual([result?.signal, result?.value.replace(/\s.*/u, '')], ['da verificare', '90.000']);
    const [low] = outOfRangeAfter([{ ...row('a', '250.000', 1), refHigh: '400.000' }, { ...row('b', '90.000', 3), refHigh: '400.000' }], new Date(2026, 9, 2), new Date(2026, 9, 4));
    assert.deepEqual([low?.signal, low?.low, low?.high, low?.previous?.date], ['basso', '150.000', '400.000', new Date(2026, 9, 1)]);
});

test('a reference text with commas settles the bounds, never the value', () => {
    assert.equal(flag('5.4', '3.500', '5.100', '3,500 - 5,100'), 'alto');
    assert.equal(flag('11.5', '4.000', '10.000', '4,000 - 10,000'), 'alto');
    assert.equal(flag('12.500', '13', '17', '13 - 17'), 'da verificare');
    assert.equal(flag('1.875', '2', '3'), 'da verificare');
    assert.equal(flag('1.250', '4.5', '10.000', '4,5 - 10,000'), 'da verificare');
    assert.equal(measuredNumber({ value: '1.250', refLow: '0.270', refHigh: '4.200' }), null);
    assert.equal(measuredNumber({ value: '9.340', refHigh: '4.200', refText: '< 4,200' }), null);
});

test('a comma in the bounds does not settle a value written with a point', () => {
    assert.equal(flag('4.853', '13,0', '150,0', '13,0 - 150,0'), 'da verificare');
    assert.equal(flag('4.853', '13.0', '150.0', '13,0 - 150,0'), 'da verificare');
});

test('the changes since the last visit read the reference text', () => {
    const row = { id: 'a', value: '11.5', version: 1, patientId: 'sintetico', codeSystem: 'LOINC' as const, code: 'sintetico', display: 'Misura sintetica', unitSystem: 'UCUM' as const, unitCode: '1',
        refLow: '4.000', refHigh: '10.000', refText: '4,000 - 10,000', observedAt: new Date(2026, 9, 3), createdAt: new Date(2026, 9, 3) };
    const signals = (refText: string) => outOfRangeAfter([{ ...row, refText }], new Date(2026, 9, 2), new Date(2026, 9, 4)).map(result => result.signal);
    assert.deepEqual([signals(row.refText), signals('4.000 - 10.000')], [['alto'], ['da verificare']]);
});

test('a value whose readings disagree is declared, never hidden', () => {
    assert.equal(flag('1.200', '30.0', '400.0', '30,0 - 400,0'), 'da verificare');
    assert.equal(flag('2.500', '5', '40', '5 - 40'), 'da verificare');
    assert.equal(flag('27.000', '28', '72', '28 - 72'), 'da verificare');
    assert.equal(flag('850.5', '30.0', '1.200', '30,0 - 1.200'), null);
    assert.equal(measuredNumber({ value: '250.000', refLow: '150.000', refHigh: '400.000', refText: '150.000 - 400.000' }), null);
    assert.equal(measuredNumber({ value: '1.200', refLow: '0', refHigh: '2' }), null);
});

test('a variation needs two numbers with one meaning', () => {
    assert.equal(measuredChange({ value: '7,5' }, { value: '7' }), 0.5);
    assert.equal(measuredChange({ value: '5' }, { value: '1.200' }), null);
    assert.equal(measuredChange({ value: '1.200' }, { value: '5' }), null);
    assert.equal(measuredChange({ value: '5' }, undefined), null);
});

test('a comma before three digits is decimal unless only the thousands fit the reference', () => {
    assert.equal(measuredNumber({ value: '250,000', refLow: '150000', refHigh: '400000' }), null);
    assert.equal(flag('250,000', '150000', '400000'), 'da verificare');
    assert.equal(measuredNumber({ value: '12,500', refLow: '13', refHigh: '17' }), 12.5);
    assert.equal(flag('12,500', '13', '17'), 'basso');
});

test('a flag kept from the report wins over the readings', () => {
    assert.equal(flag('2.500', '1', '40', '1 - 40 L'), 'basso');
    assert.equal(flag('2.500', '1', '40', '1 - 40 mg/L'), 'da verificare');
    for (const mark of ['H', 'high', 'Alto', 'ALTO.', 'H;', 'h*', '↑']) assert.equal(flag('5', '1', '40', `1 - 40 ${mark}`), 'alto', mark);
});

test('a typed number with two readings is refused with both spellings', () => {
    assert.deepEqual(typedNumberProblem('4.853'), { typed: '«4.853»', choices: '4853 oppure 4,853' });
    assert.deepEqual(typedNumberProblem('250,000', { refLow: '150000', refHigh: '400000' }), { typed: '«250,000»', choices: '250000 oppure 250' });
    assert.deepEqual(typedNumberProblem('4,853', { refLow: '2000', refHigh: '9000' }), { typed: '«4,853»', choices: '4853 oppure 4,8530' });
    for (const settled of ['4853', '4,853', '1.250.000', '1.200,5', '7.2']) assert.equal(typedNumberProblem(settled), null, settled);
});

test('a whole bound beside a bound with two readings never settles the value', () => {
    for (const [value, refLow, refHigh] of [['2.500', '700', '1.600'], ['1.200', '700', '1.600'], ['4.853', '1.500', '10'], ['+4.853', '1.500', '10']] as const) {
        assert.deepEqual([flag(value, refLow, refHigh), measuredNumber({ value, refLow, refHigh })], ['da verificare', null], value);
    }
    assert.deepEqual(typedNumberProblem('1.200', { refLow: '700', refHigh: '1.600' }), { typed: '«1.200»', choices: '1200 oppure 1,2' });
    assert.equal(toNumericValue('+4.853'), null);
    assert.equal(toNumericValue('+1.200,5'), 1200.5);
});

test('a strict limit is outside at its threshold and an inclusive one is not', () => {
    assert.deepEqual(['< 5', '<5', '<= 5', undefined].map(text => flag('5', null, '5', text)), ['alto', 'alto', null, null]);
    assert.deepEqual(['> 70', '>= 70', undefined].map(text => flag('70', '70', null, text)), ['basso', null, null]);
});

test('reversed bounds never say high or low', () => {
    for (const value of ['50', '5', '200']) assert.equal(flag(value, '150', '13'), 'da verificare');
    assert.equal(measuredNumber({ value: '50', refLow: '150', refHigh: '13' }), 50);
    assert.equal(flag('positivo', '150', '13'), null);
});

test('the spelling offered for a choice has one reading beside any bounds', () => {
    const bounds = [{}, { refLow: '2000', refHigh: '9000' }, { refLow: '700', refHigh: '6.000' }, { refLow: '1', refHigh: '2' }];
    for (const asked of bounds) for (const typed of ['4.853', '-4.853', '4,853']) {
        const problem = typedNumberProblem(typed, asked);
        for (const choice of problem?.choices.split(' oppure ') ?? []) assert.equal(typedNumberProblem(choice, asked), null, `${typed}: ${choice}`);
    }
});
