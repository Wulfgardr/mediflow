import assert from 'node:assert/strict';
import test from 'node:test';
import { startArguments } from '../desktop-chat/release-contract';
import { MAX_VOICE_CANDIDATES, reviewedVisitSource } from './reviewed-visit-source';

const drugs = [{ atc: 'C09AA05', names: ['Ramipril Sintetico', 'ramipril'] }, { atc: 'A10BA02', names: ['Metformina'] }];
const catalog = (system: string, code: string) => system === 'ATC' && ['C09AA05', 'A10BA02'].includes(code);
const values = (text: string, known = drugs) => reviewedVisitSource(text, known, catalog).candidates.map(item => item.kind === 'candidate' && item.value);

test('micrograms stay distinct from milligrams in reviewed speech', () => {
    for (const unit of ['mcg', 'µg', 'μg', 'ug', 'microgrammi', 'mg', 'milligrammi']) {
        assert.deepEqual(values(`Medico: Ramipril 75 ${unit}.`),
            [{ kind: 'therapy', atc: 'C09AA05', status: 'active', dose: 75, unit: ['mg', 'milligrammi'].includes(unit) ? 'mg' : 'ug' }], unit);
    }
});

test('the corrected dose of a known drug is the one that becomes a candidate', () => {
    assert.deepEqual(values('Paziente: Prendo il ramipril 5 milligrammi, anzi 10 milligrammi ogni mattina.'),
        [{ kind: 'therapy', atc: 'C09AA05', status: 'active', dose: 10, unit: 'mg' }]);
    assert.deepEqual(values('Medico: La metformina la sospendiamo.'),
        [{ kind: 'therapy', atc: 'A10BA02', status: 'stopped', dose: null, unit: null }]);
    assert.deepEqual(values('Medico: Ramipril cinque mg.'), [{ kind: 'therapy', atc: 'C09AA05', status: 'active', dose: 5, unit: 'mg' }]);
});

test('a dose is attached only to the drug it follows, never to a drug missing from the chart', () => {
    const ramipril = [{ atc: 'C09AA05', names: ['Ramipril'] }];
    const aspirin = reviewedVisitSource('Paziente: Prendo Ramipril 5 mg e aspirina 100 mg.', ramipril, catalog);
    assert.deepEqual(aspirin.candidates.map(item => item.kind === 'candidate' && item.value),
        [{ kind: 'therapy', atc: 'C09AA05', status: 'active', dose: 5, unit: 'mg' }]);
    assert.equal(aspirin.unrepresented, true);
    for (const text of ['Prendo aspirina 100 mg e Ramipril.', 'Prendo Ramipril e aspirina 100 mg.', 'Ramipril con aspirina 100 mg.']) {
        const source = reviewedVisitSource(text, ramipril, catalog);
        assert.doesNotMatch(JSON.stringify(source.candidates), /"dose":100/u, text);
        assert.equal(source.unrepresented, true, text);
    }
    assert.deepEqual(values('Medico: Ramipril 5 mg, no 10 mg.', ramipril), [{ kind: 'therapy', atc: 'C09AA05', status: 'active', dose: 10, unit: 'mg' }]);
    assert.equal(reviewedVisitSource('Medico: Ramipril 5 mg, no 10 mg.', ramipril, catalog).unrepresented, false);
    assert.equal(reviewedVisitSource('Medico: Ramipril 5 mg e poi ramipril 10 mg.', ramipril, catalog).candidates.length, 0);
});

test('a suspension said about another drug never stops the drug of a different clause', () => {
    const ramipril = [{ atc: 'C09AA05', names: ['Ramipril'] }];
    const active = { kind: 'therapy', atc: 'C09AA05', status: 'active', dose: 5, unit: 'mg' };
    for (const text of ['Ramipril 5 mg e sospendiamo l\'aspirina.', 'Sospendiamo l\'aspirina e continuiamo Ramipril 5 mg.',
        'Ramipril 5 mg, mentre l\'aspirina la sospendiamo.', 'Ramipril 5 mg ma interrompiamo l\'aspirina.']) {
        const source = reviewedVisitSource(text, ramipril, catalog);
        assert.deepEqual(source.candidates.map(item => item.kind === 'candidate' && item.value), [active], text);
        assert.equal(source.unrepresented, true, text);
    }
    for (const text of ['Sospendiamo l\'aspirina e il Ramipril.', 'Sospendiamo l\'aspirina e il Ramipril 5 mg.',
        'Ramipril e aspirina li sospendiamo.', 'Ramipril 5 mg e aspirina sospesi.']) {
        const source = reviewedVisitSource(text, ramipril, catalog);
        assert.doesNotMatch(JSON.stringify(source.candidates), /"status"/u, text);
        assert.equal(source.unrepresented, true, text);
    }
    for (const text of ['Sospendiamo Ramipril.', 'Ramipril 5 mg sospeso.', 'Ha sospeso il Ramipril.']) {
        const source = reviewedVisitSource(text, ramipril, catalog);
        assert.deepEqual(source.candidates.map(item => item.kind === 'candidate' && item.value && 'status' in item.value && item.value.status), ['stopped'], text);
        assert.equal(source.unrepresented, false, text);
    }
});

test('several chart rows of the same drug count as one drug', () => {
    const history = [{ atc: 'C09AA05', names: ['Ramipril'] }, { atc: 'C09AA05', names: ['Ramipril', 'ramipril'] }];
    const source = reviewedVisitSource('Paziente: Prendo Ramipril 5 mg.', history, catalog);
    assert.deepEqual(source.candidates.map(item => item.kind === 'candidate' && item.value),
        [{ kind: 'therapy', atc: 'C09AA05', status: 'active', dose: 5, unit: 'mg' }]);
    assert.equal(source.unrepresented, false);
});

test('measures keep the contract units and limits, and decimals do not split a sentence', () => {
    assert.deepEqual(values('Medico: Pressione 140 su 85. Frequenza 72. Saturazione 97. Temperatura 36.8 gradi. Peso 71,5 kg.'), [
        { kind: 'measurement', loinc: '8480-6', value: 140, unit: 'mm[Hg]' },
        { kind: 'measurement', loinc: '8462-4', value: 85, unit: 'mm[Hg]' },
        { kind: 'measurement', loinc: '8867-4', value: 72, unit: '/min' },
        { kind: 'measurement', loinc: '59408-5', value: 97, unit: '%' },
        { kind: 'measurement', loinc: '8310-5', value: 36.8, unit: 'Cel' },
        { kind: 'measurement', loinc: '29463-7', value: 71.5, unit: 'kg' },
    ]);
    assert.deepEqual(reviewedVisitSource('Medico: Saturazione 140.', drugs, catalog), { candidates: [], unrepresented: true });
});

test('a sentence without a reliable representation stays local and makes the source partial', () => {
    const source = reviewedVisitSource('Paziente: Mi chiamo Nomeqaf Inventato.\nMedico: Pressione 130 su 80.', drugs, catalog);
    assert.equal(source.unrepresented, true);
    assert.equal(source.candidates.length, 2);
    assert.doesNotMatch(JSON.stringify(source), /Nomeqaf|Inventato|chiamo/u);
    assert.equal(reviewedVisitSource('Medico: Pressione 130 su 80.', drugs, catalog).unrepresented, false);
    assert.equal(reviewedVisitSource('Paziente: Ramipril e metformina 10 mg.', drugs, catalog).candidates.length, 0);
    assert.equal(reviewedVisitSource('Paziente: Ramipril 10 mg.', drugs, () => false).candidates.length, 0);
    assert.equal(reviewedVisitSource('Paziente: Aspirina 100 mg.', drugs, catalog).unrepresented, true);
});

test('the candidates stop at the size the Web consent accepts', () => {
    const source = reviewedVisitSource(Array.from({ length: 40 }, () => 'Frequenza 70.').join(' '), drugs, catalog);
    assert.equal(source.candidates.length, MAX_VOICE_CANDIDATES);
    assert.equal(source.unrepresented, true);
});

test('the chat can ask for the recorded visit but cannot supply its facts', () => {
    assert.equal(startArguments.safeParse({ operation: 'recorded_visit' }).success, true);
    assert.equal(startArguments.safeParse({ operation: 'recorded_visit', segments: [{ kind: 'tangent' }] }).success, false);
});

test('a drug named as the cause of a reaction or intolerance is never proposed as a therapy', () => {
    const chart = [{ atc: 'C09AA05', names: ['Ramipril'] }, { atc: 'A10BA02', names: ['Metformina'] },
        { atc: 'R05DA04', names: ['Codeina'] }, { atc: 'N02BA01', names: ['Aspirina'] },
        { atc: 'J01CE01', names: ['Penicillina', 'penicilline'] }, { atc: 'J01CA04', names: ['Amoxicillina'] }];
    const known = (system: string, code: string) => system === 'ATC' && chart.some(drug => drug.atc === code);
    for (const text of ['Ha avuto nausea con la codeina.', 'Nausea da codeina.', 'Riferisce nausea da codeina 30 mg.',
        'Orticaria dopo aspirina.', 'È intollerante alla metformina.', 'Intolleranza alla codeina.', 'Allergia a penicilline.',
        'Rash da amoxicillina.', 'Orticaria con aspirina.', 'Effetti collaterali con la metformina.',
        'La codeina non la tollera.', 'Ha avuto vomito, dovuto alla codeina.', 'Pressione 130 su 80, nausea da codeina.']) {
        const source = reviewedVisitSource(text, chart, known);
        assert.doesNotMatch(JSON.stringify(source.candidates), /"therapy"/u, text);
        assert.equal(source.unrepresented, true, text);
    }
    const mixed = reviewedVisitSource('Prende Ramipril 5 mg, riferisce nausea da codeina.', chart, known);
    assert.deepEqual(mixed.candidates.map(item => item.kind === 'candidate' && item.value),
        [{ kind: 'therapy', atc: 'C09AA05', status: 'active', dose: 5, unit: 'mg' }]);
    assert.equal(mixed.unrepresented, true);
    const unknownCause = reviewedVisitSource('Prende Ramipril 5 mg, riferisce nausea da codeina.', [chart[0]], known);
    assert.deepEqual(unknownCause.candidates.map(item => item.kind === 'candidate' && item.value),
        [{ kind: 'therapy', atc: 'C09AA05', status: 'active', dose: 5, unit: 'mg' }]);
    assert.equal(unknownCause.unrepresented, true);
    for (const [text, status, dose] of [['Prende la metformina 500 mg.', 'active', 500], ['Continua la codeina 30 mg.', 'active', 30],
        ['Sospendiamo la metformina.', 'stopped', null], ['Aspirina 100 mg ben tollerata.', 'active', 100]] as const) {
        const source = reviewedVisitSource(text, chart, known);
        assert.deepEqual(source.candidates.map(item => item.kind === 'candidate' && item.value.kind === 'therapy'
            && [item.value.status, item.value.dose]), [[status, dose]], text);
        assert.equal(source.unrepresented, false, text);
    }
});

test('a dose never turns a drug coordinated with a reaction into a therapy', () => {
    const chart = [{ atc: 'C09AA05', names: ['Ramipril'] }, { atc: 'R05DA04', names: ['Codeina'] },
        { atc: 'N02AX02', names: ['Tramadolo'] }, { atc: 'J01CE01', names: ['Penicillina'] }, { atc: 'J01CA04', names: ['Amoxicillina'] }];
    const known = (system: string, code: string) => system === 'ATC' && chart.some(drug => drug.atc === code);
    for (const text of ['Allergia alla penicillina e amoxicillina 500 mg.', 'Nausea con codeina e tramadolo 50 mg.',
        'Codeina e amoxicillina 500 mg hanno dato orticaria.', 'Codeina e Ramipril 5 mg hanno dato orticaria.',
        'Codeina 30 mg e amoxicillina hanno dato orticaria.', 'Allergia alla penicillina, amoxicillina 500 mg.',
        'Assume codeina e amoxicillina 500 mg che hanno dato orticaria.']) {
        const source = reviewedVisitSource(text, chart, known);
        assert.deepEqual(source.candidates, [], text);
        assert.equal(source.unrepresented, true, text);
    }
    const taken = reviewedVisitSource('Prende Ramipril 5 mg, allergia a penicillina e amoxicillina 500 mg.', chart, known);
    assert.deepEqual(taken.candidates.map(item => item.kind === 'candidate' && item.value),
        [{ kind: 'therapy', atc: 'C09AA05', status: 'active', dose: 5, unit: 'mg' }]);
    assert.equal(taken.unrepresented, true);
});
