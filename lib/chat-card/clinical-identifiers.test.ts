import { demoIdentifier, expandDemoCorpus, maskDemoCorpus, ocrIdentifier } from '../fixtures/demo-identifiers.mjs';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { clinicalIdentifierSpans } from './clinical-identifiers';

const known = { names: ['Nomex', 'Casox', 'Qax Zattest', 'Xcué', demoIdentifier(46), 'nomex@example.test', 'PT-DEMO-000001'], birthDates: ['17/04/1972'] };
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
    const omocodia = [...demoIdentifier(46).replace(/\d/gu, digit => 'LMNPQRSTUV'.charAt(Number(digit)))].join(' ');
    for (const value of ['N O M E X  C A S O X', 'N0mex Ca50x', [...ocrIdentifier()].join(' '), omocodia, fullwidth(demoIdentifier(46)), '3 0 0 0 0 0 0 0 0 3', expandDemoCorpus('DEMO_ID_CHAT_NUMBER'), 'tre zero zero zero zero zero zero zero zero tre', fullwidth('nomex@example.test'), 'nomex punto casox chiocciola esempio punto it', 'Nata il diciassette aprile millenovecentosettantadue']) {
        const spans = clinicalIdentifierSpans(`Diabete mellito. ${value}`, { names: [], birthDates: [] });
        assert.ok(spans.length, value);
    }
    assert.deepEqual(clinicalIdentifierSpans('Ipertensione arteriosa. Terapia invariata.', { names: [], birthDates: [] }), []);
});

for (const value of ['No®ex', 'Ca||x', 'N△mex', 'N0mex', 'N O M E X', 'N.o.m.e.x', 'DEMO_CF_CHAT_INITIALS', 'DEMO_CF_CHAT_SHORT', '300/000/00/03', 'trecento', 'uno due tre quattro', 'Tessera 123', 'Matricola alfa']) test(`blocks synthetic identifier form ${value}`, () => {
    assert.ok(clinicalIdentifierSpans(`Terapia invariata. ${expandDemoCorpus(value)}`, known).length);
});
for (const value of ['HbA1c 7,2%', 'FEV1 80%', 'CD4 500', 'T4 1,2', 'B12 450', 'vitamina D3 1000 UI', 'Pressione 130/80 mmHg. Peso 72 kg.', 'Metformina 1000 mg al mattino.', 'Creatinina 1,2 mg/dl.', 'Metformina mille mg.', 'Levotiroxina 50 µg.']) test(`preserves clinical form ${value}`, () => {
    assert.deepEqual(clinicalIdentifierSpans(value, { names: ['01', '2026', 'Di'], birthDates: [] }), []);
});
test('known homonyms precede clinical exemptions and prefixes start at a word', () => {
    assert.ok(clinicalIdentifierSpans('Diabete mellito', { names: ['Diabete'], birthDates: [] }).length);
    assert.deepEqual(clinicalIdentifierSpans('Antinomellamento', { names: ['Nomex'], birthDates: [] }), []);
});
test('demonstration markers preserve the identifier checks, including split dictation', async () => {
    const { readFileSync } = await import('node:fs');
    const file = new URL('../../scripts/fixtures/clinical-chat-exact-corpus.json', import.meta.url);
    const source = readFileSync(file, 'utf8');
    const expanded = expandDemoCorpus(source);
    assert.ok(!/DEMO_(?:CF|ID)_/u.test(expanded));
    assert.ok(maskDemoCorpus(expanded) === source);
    const entries: { id: string; texts: string[]; known: typeof known }[] = JSON.parse(expanded);
    const cases = ['new-name-roman', 'new-id-prefix', 'new-cf-prefix', 'new-cf-spoken', 'new-cf-spoken-full',
        'new-cf-spoken-split', 'new-health-card', 'new-health-card-spoken', 'review-bare-id', 'review-phone-unicode'];
    for (const id of cases) {
        const entry = entries.find(item => item.id === id);
        assert.ok(entry, id);
        assert.ok(clinicalIdentifierSpans(entry.texts.join(' '), entry.known).length > 0, id);
    }
    const single = expandDemoCorpus('DEMO_CF_CHAT_DIGITS');
    assert.equal(single.split(' ').length, 16);
    assert.ok(single === expandDemoCorpus('DEMO_CF_CHAT_PREFIX DEMO_CF_CHAT_SUFFIX'));
    assert.match(expandDemoCorpus('DEMO_CF_CHAT_SPOKEN'), /ottanta di dodici/u);
});

test('native collector review fixture and Node normalization agree', async () => {
    const { readFileSync } = await import('node:fs');
    const fixture = JSON.parse(expandDemoCorpus(readFileSync(new URL('../../native/contracts/clinical-known-equivalence.json', import.meta.url), 'utf8')));
    const corpus = JSON.parse(expandDemoCorpus(readFileSync(new URL('../../scripts/fixtures/clinical-chat-exact-corpus.json', import.meta.url), 'utf8')));
    for (const entry of corpus.filter((entry: { id: string }) => fixture.comparison.some((value: { id: string }) => value.id === entry.id))) {
        const decision = (known: { names: string[]; birthDates: string[] }) => clinicalIdentifierSpans(entry.texts.join('\n'), known).length > 0;
        // The collector no longer emits these short address fragments; the corpus still lists them.
        const collected = { ...entry.known, names: entry.known.names.filter((name: string) => !['Via', 'Qax', '42'].includes(name)) };
        assert.equal(decision(fixture.currentNativeKnown), decision(collected), entry.id);
    }
    for (const value of ['Nomex', 'Nome', 'Caso', 'DEMO_CF_CHAT_INITIALS', 'PT-DEMO', 'Nоmех', 'Νομεχ', 'Qax Zattest', '1972-04-17', 'HbA1c 7,2. Peso 72 kg.']) {
        const expanded = expandDemoCorpus(value);
        assert.equal(clinicalIdentifierSpans(expanded, fixture.currentNativeKnown).length > 0, clinicalIdentifierSpans(expanded, fixture.nativeKnown).length > 0, value);
    }
});

test('CF detection cannot concatenate ordinary clinical words and measurements into a code', async () => {
    const { readFileSync } = await import('node:fs');
    const corpus = JSON.parse(expandDemoCorpus(readFileSync(new URL('../../scripts/fixtures/clinical-chat-exact-corpus.json', import.meta.url), 'utf8')));
    const mixed = corpus.filter((entry: { id: string }) => entry.id.startsWith('mixed-positive'));
    assert.ok(mixed.length > 0, 'mixed clinical controls');
    for (const entry of mixed) {
        assert.deepEqual(clinicalIdentifierSpans(entry.texts.join('\n'), entry.known), [], entry.id);
        assert.deepEqual(clinicalIdentifierSpans([...entry.texts, ...entry.texts].join('\n'), entry.known), [], entry.id + ' both sections');
    }
});

const flagged = (text: string, names: string[]) => clinicalIdentifierSpans(text, { names, birthDates: [] }).length > 0;
test('a short known surname is compared whole, without hiding ordinary words', () => {
    assert.equal(flagged('Bo riferisce miglioramento della dispnea.', ['Bo']), true);
    assert.equal(flagged('Decorso di Li stabile.', ['Li']), true);
    assert.equal(flagged('Bonifico e libri non sono cognomi.', ['Bo', 'Li']), false);
});
test('a typo of a known name is still that name', () => {
    for (const text of ['Terapia invariata in Nqmex Cqsox.', 'Terapia invariata in Nmoex.', 'Controllo di Casix.']) assert.equal(flagged(text, ['Nomex', 'Casox']), true, text);
    assert.equal(flagged('Terapia invariata, dispnea stabile.', ['Nomex', 'Casox']), false);
    for (const text of ['Terapia in Nq/mex.', 'Terapia in Ca-sox.', "Terapia in No'mex."]) assert.equal(flagged(text, ['Nomex', 'Casox']), true, text);
    for (const [text, name] of [['Marcia regolare.', 'Macia'], ['Aria ambiente.', 'Qaria'], ['Esito varia nel tempo.', 'Qaria'], ['Dolore ai fianchi.', 'Zianchi'], ['Colorito roseo.', 'Roski']] as const) assert.equal(flagged(text, [name]), false, text);
});
for (const text of [
    'Assumere apixaban 5 mg alle 8.00 e alle 20.00. Evitare FANS e segnalare sanguinamenti.',
    'Assumere amoxicillina/acido clavulanico 875/125 mg ogni 12 ore per 6 giorni.',
    'Asma stabile. Proseguire budesonide/formoterolo 160/4,5 µg due inalazioni mattina e sera.',
    "Dopo l'esame dell'asma, controllare TSH e FT4 tra sei settimane.",
]) test(`ordinary clinical text is not an identifier: ${text}`, () => assert.equal(flagged(text, ['Nomex', 'Casox']), false));
for (const text of ['Telefono 3000000003.', 'Chiamare 300 000 0003 domani.', 'Valore 25.99 di 3471.', 'No®ex riferisce.', 'Ca||x riferisce.'])
    test(`still flagged: ${text}`, () => assert.equal(flagged(text, ['Nomex', 'Casox']), true));

