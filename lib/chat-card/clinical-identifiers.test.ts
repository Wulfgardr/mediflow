import assert from 'node:assert/strict';
import { test } from 'node:test';
import { clinicalIdentifierSpans } from './clinical-identifiers';

const known = { names: ['Nomex', 'Casox', 'Qax Zattest', 'Xcué', 'CF_TEST_00000046', 'nomex@example.test', 'PT-DEMO-000001'], birthDates: ['17/04/1972'] };
const fullwidth = (text: string) => [...text].map(c => /[!-~]/u.test(c) ? String.fromCharCode(c.charCodeAt(0) + 0xfee0) : c).join('');
const forms = [
    (text: string) => text,
    (text: string) => text.toUpperCase(),
    (text: string) => text.toLowerCase(),
    (text: string) => [...text].join(' '),
    (text: string) => [...text].join('.-'),
    (text: string) => [...text].join('\u200b'),
    fullwidth,
    (text: string) => text.replaceAll('a', '4').replaceAll('l', '1').replaceAll('0', 'O').replaceAll('1', 'I'),
];
for (const identifier of [...known.names, ...known.birthDates]) test(`local matching covers normalization compositions for synthetic ${known.names.indexOf(identifier)}`, () => {
    for (const first of forms) for (const second of forms) {
        const variant = second(first(identifier));
        const text = `😀 Terapia invariata in ${variant}; prosegue.`;
        const spans = clinicalIdentifierSpans(text, known);
        const start = text.indexOf(variant), end = start + variant.length;
        assert.ok(spans.some(s => s.start <= start && s.end >= end), variant);
        for (const span of spans) assert.equal(span.text, text.slice(span.start, span.end));
    }
});
test('structural detectors do not depend on known identifiers or neural entities', () => {
    for (const value of ['N O M E X  C A S O X', 'N0mex Ca50x', 'CF_ESEMPIO_011', 'DEMO_CF_OMOCODIA', fullwidth('CF_TEST_00000046'), '3 0 0 0 0 0 0 0 0 3', 'DEMO_ID_CHAT_NUMBER', 'tre zero zero zero zero zero zero zero zero tre', fullwidth('nomex@example.test'), 'nomex punto casox chiocciola esempio punto it', 'Nata il diciassette aprile millenovecentosettantadue']) {
        const spans = clinicalIdentifierSpans(`Diabete mellito. ${value}`, { names: [], birthDates: [] });
        assert.ok(spans.length, value);
    }
    assert.deepEqual(clinicalIdentifierSpans('Ipertensione arteriosa. Terapia invariata.', { names: [], birthDates: [] }), []);
});
