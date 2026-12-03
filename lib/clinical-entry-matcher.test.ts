import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { Socket } from 'node:net';
import { test } from 'node:test';
import { parseAifaCsv, parseDelimitedRecords } from './aifa-catalog';
import { createClinicalEntryIndex, matchClinicalEntry, mentionsLexiconDiagnosis, resolveClinicalEntryProposals, type ClinicalCatalogs } from './clinical-entry-matcher';
import { parseWhoTabulation } from './reference-data/icd11-embedded-parser';
import { ICD11_ITALIAN_LEXICON, ICD11_ITALIAN_LEXICON_RELEASE } from './reference-data/icd11-italian-lexicon';
import { PROSTHETICS_COLUMNS, prostheticsIdentity } from './reference-data/prosthetics-catalog-contract';
import { parseProstheticsCsv } from './reference-data/prosthetics-catalog-parser';
import { readScaleCatalog } from './scale-catalog';

const manifest = JSON.parse(readFileSync('assets/reference-data/icd11/manifest.json', 'utf8'));
const who = parseWhoTabulation(readFileSync('assets/reference-data/icd11/catalog.zip'), manifest);
const medicines = parseAifaCsv([
    'CODICE_AIC;DENOMINAZIONE;CODICE_ATC;PA_ASSOCIATI',
    '027161052;TRIATEC;C09AA05;RAMIPRIL',
    '035668019;SPIRIVA;R03BB04;TIOTROPIO BROMURO MONOIDRATO',
    '017758018;GLUCOPHAGE;A10BA02;METFORMINA CLORIDRATO',
].join('\n'), true);
const devices = parseProstheticsCsv(new TextEncoder().encode([
    PROSTHETICS_COLUMNS.join(','),
    'DPCM 2017,12.22.03.003,"Carrozzina ad autospinta sulle ruote posteriori, pieghevole",2017,Allegato 5,Italia,,',
    'DPCM 2017,12.22.03.006,"Carrozzina ad autospinta sulle ruote posteriori, leggera",2017,Allegato 5,Italia,,',
].join('\n')), 'ausili.csv');
assert.equal(devices.valid, true);
const exemptionRows = parseDelimitedRecords(readFileSync('assets/reference-data/lombardia/esenzioni-prestazioni.csv', 'utf8'), ',');
const catalogs: ClinicalCatalogs = {
    diagnoses: who.entries, drugs: medicines.drugs,
    prosthetics: devices.rows.map(row => ({ ...row, id: prostheticsIdentity(row) })),
    exemptions: exemptionRows.slice(1).map(([code, description]) => ({ code, description })),
    scales: readScaleCatalog().scales,
};
const index = createClinicalEntryIndex(catalogs);
const empty: ClinicalCatalogs = { diagnoses: [], drugs: [], prosthetics: [], exemptions: [], scales: [] };
const codes = (text: string) => matchClinicalEntry(text, index).candidates.map(entry => entry.code);

test('ogni codice italiano individua la stessa entità MMS nella release WHO incorporata', () => {
    assert.equal(who.manifest.releaseId, ICD11_ITALIAN_LEXICON_RELEASE);
    const byCode = new Map(who.entries.map(entry => [entry.code, entry]));
    const seen = new Set<string>();
    for (const [code, entity, label] of ICD11_ITALIAN_LEXICON) {
        assert.ok(!seen.has(code), `codice ripetuto: ${code}`);
        seen.add(code);
        const row = byCode.get(code);
        assert.ok(row, label);
        assert.equal(new URL(row.uri).pathname, `/icd/release/11/${who.manifest.releaseId}/mms/${entity}`, label);
    }
});

test('ogni termine del lessico italiano richiama soltanto la propria diagnosi e conserva il testo originale', () => {
    for (const [code, , label, ...aliases] of ICD11_ITALIAN_LEXICON) {
        for (const term of [label, ...aliases]) {
            const note = `📋 (${term})`;
            const { candidates } = matchClinicalEntry(note, index);
            assert.deepEqual(candidates.map(entry => entry.code), [code], term);
            const [entry] = candidates;
            assert.equal(entry.label, label);
            assert.equal(entry.category, 'diagnosis');
            assert.equal(entry.source, 'local-catalog');
            assert.equal(note.slice(entry.span.start, entry.span.end), term);
        }
    }
});

test('il termine più lungo distingue la forma specifica e conserva le menzioni successive', () => {
    assert.deepEqual(codes('Diabete mellito, diabete mellito di tipo 2 e diabete tipo 1.'), ['5A14', '5A11', '5A10']);
    assert.deepEqual(codes('ipertensione polmonare, anemia sideropenica e scompenso cardiaco congestizio'), ['BB01', '3A00', 'BD10']);
    assert.deepEqual(codes('Ipertensione, scompenso cardiaco, FA, IRC e DM2.'), ['BA00.Z', 'BD1Z', 'BC81.3', 'GB61', '5A11']);
    const note = '🩺 OBESITA\u0300, poi obesità. Nega BPCO. BPCO nota.';
    const [obesity, copd] = matchClinicalEntry(note, index).candidates;
    assert.deepEqual(obesity.mentions.map(({ span }) => note.slice(span.start, span.end)), ['OBESITA\u0300', 'obesità']);
    assert.deepEqual(copd.mentions.map(mention => mention.context), ['negated', 'mentioned']);
    assert.deepEqual(codes('fa fatica, ultrabpco, parasma, GDS123, fibrillazione. Atriale'), []);
});

test('negazione e ipotesi sono proprietà della menzione, limitate alla frase', () => {
    const note = 'Nega segni di asma, ma BPCO nota. Da escludere scompenso cardiaco. Sospetta FA. Diabete? Anemia.';
    assert.deepEqual(matchClinicalEntry(note, index).candidates.map(({ mentions }) => mentions[0].context),
        ['negated', 'mentioned', 'suspected', 'suspected', 'suspected', 'mentioned']);
    for (const phrase of ['Non esclusa BPCO', 'Non si esclude BPCO', '? BPCO', 'Possibile BPCO']) {
        assert.equal(matchClinicalEntry(phrase, index).candidates[0].mentions[0].context, 'suspected', phrase);
    }
});

test('nome commerciale e principio attivo confluiscono nella stessa proposta ATC', () => {
    assert.deepEqual(codes('Triatec, ramipril, tiotropio, Spiriva, metformina e Glucophage'), ['C09AA05', 'R03BB04', 'A10BA02']);
    const [drug] = matchClinicalEntry('Spiriva e tiotropio bromuro monoidrato', index).candidates;
    assert.equal(drug.category, 'drug');
    assert.equal(drug.codeSystem, 'ATC');
    assert.equal(drug.label, 'TIOTROPIO');
    assert.equal(drug.mentions.length, 2);
    const tiotropium = medicines.drugs[1];
    const salts = createClinicalEntryIndex({ ...empty, drugs: [tiotropium, { ...tiotropium, activePrinciple: 'TIOTROPIO BROMURO' }] });
    assert.deepEqual(matchClinicalEntry('tiotropio', salts).candidates.map(entry => entry.code), ['R03BB04']);
    const [row] = medicines.drugs;
    const withoutAtc = createClinicalEntryIndex({ ...empty, drugs: [{ ...row, atc: null }] });
    const [pack] = matchClinicalEntry('Triatec', withoutAtc).candidates;
    assert.equal(pack.codeSystem, 'AIC');
    assert.equal(pack.code, row.aic);
});

test('il presidio generico conserva le alternative della fonte e il nome completo ne seleziona una', () => {
    const generic = matchClinicalEntry('Carrozzina', index).candidates;
    assert.deepEqual(generic.map(entry => [entry.category, entry.code, entry.catalogId]),
        catalogs.prosthetics.map(row => ['prosthetic', row.code, row.id]));
    assert.deepEqual(codes(devices.rows[1].description), ['12.22.03.006']);
    const sameCode = { ...catalogs.prosthetics[0], id: 'altra-fonte', codeSystem: 'altra codifica' };
    const separate = createClinicalEntryIndex({ ...empty, prosthetics: [catalogs.prosthetics[0], sameCode] });
    assert.equal(matchClinicalEntry('carrozzina', separate).candidates.length, 2);
});

test('solo un richiamo esplicito propone le esenzioni numeriche dal catalogo regionale', () => {
    assert.deepEqual(codes('Diabete mellito, esenzione 013. Registrato il valore 023.'), ['5A14', '013']);
    assert.deepEqual(codes('Esenzione per diabete mellito ed esenzione 023'), ['013', '023']);
    assert.deepEqual(codes('valore 013 ed esenzione 999999'), []);
});

test('il punto interno distingue il codice di esenzione completo nella nota e nella proposta', () => {
    const term = 'esenzione 013.250';
    const note = `Nota: ${term}. Controllo.`;
    const span = { start: note.indexOf(term), end: note.indexOf(term) + term.length };
    for (const available of [['013', '013.250'], ['013.250']]) {
        const catalog = createClinicalEntryIndex({ ...empty, exemptions: available.map(code => ({ code, description: 'Voce sintetica' })) });
        const proposal = { category: 'exemption' as const, term, quote: term, span };
        for (const result of [matchClinicalEntry(note, catalog), resolveClinicalEntryProposals(note, [proposal], catalog)]) {
            assert.deepEqual(result.candidates.map(entry => [entry.code, entry.span]), [['013.250', span]]);
        }
        for (const separate of ['esenzione 013. 250', 'esenzione 013 250']) {
            assert.deepEqual(matchClinicalEntry(separate, catalog).candidates.map(entry => entry.code), available.filter(code => code === '013'));
        }
    }
});

test('le scale usano gli identificativi installati e distinguono gli strumenti assenti', () => {
    assert.deepEqual(codes('Tinetti, ADL/Katz, IADL, mini mental, GDS-15.'), ['tinetti-poma28-v1', 'adl', 'iadl', 'mmse', 'gds']);
    assert.deepEqual(codes('POMA-28, Katz, Lawton, Folstein, Geriatric Depression Scale'), ['tinetti-poma28-v1', 'adl', 'iadl', 'mmse', 'gds']);
    const note = 'Indice di Barthel, Braden, Norton, Barthel.';
    const missing = matchClinicalEntry(note, index);
    assert.deepEqual(missing.candidates, []);
    assert.deepEqual(missing.unavailableScales.map(({ label, reason }) => [label, reason]),
        ['Barthel', 'Braden', 'Norton'].map(label => [label, 'not-installed']));
    const span = missing.unavailableScales[0].span;
    assert.equal(note.slice(span.start, span.end), 'Indice di Barthel');
    const installed = createClinicalEntryIndex({ ...empty, scales: [{ id: 'test-barthel', title: 'Indice di Barthel' }] });
    assert.deepEqual(matchClinicalEntry('Barthel', installed).unavailableScales, []);
    assert.equal(matchClinicalEntry('Barthel', installed).candidates[0].code, 'test-barthel');
});

test('la sola nota dice se serve il catalogo ICD-11: ogni diagnosi riconosciuta dall’indice completo, e nessun altro catalogo', () => {
    for (const [, , label, ...aliases] of ICD11_ITALIAN_LEXICON) {
        for (const term of [label, ...aliases]) assert.equal(mentionsLexiconDiagnosis(`📋 (${term})`), true, term);
    }
    for (const note of ['', 'Triatec, carrozzina, esenzione 013, MMSE.', 'Riga clinica inventata per verificare la rilettura.',
        'Paziente con BPCO in follow-up.', 'Non diabete. Tre anni fa caduta.', 'FA parossistica nota.']) {
        const recognized = matchClinicalEntry(note, index).candidates.some(entry => entry.category === 'diagnosis');
        assert.equal(mentionsLexiconDiagnosis(note), recognized, note);
    }
});

test('cataloghi assenti e associazioni ICD con URI incoerente non autorizzano codici', () => {
    const unavailable = createClinicalEntryIndex({ ...empty, diagnoses: [{ code: 'CA22', uri: who.entries[0].uri }] });
    assert.deepEqual(matchClinicalEntry('BPCO, Triatec, carrozzina, esenzione 013, MMSE.', unavailable).candidates, []);
    assert.deepEqual(matchClinicalEntry('  … ', index), { candidates: [], unavailableScales: [] });
});

test('una proposta del modello richiede un termine intero della categoria e una citazione presente nella nota', () => {
    const note = 'Da anni riferisce limitazione del respiro.';
    const span = { start: 8, end: note.length - 1 };
    const proposal = { category: 'diagnosis' as const, term: 'BPCO', quote: note.slice(span.start, span.end), span, code: 'inventato' };
    const { candidates } = resolveClinicalEntryProposals(note, [
        proposal, { ...proposal, code: '5A11' }, { ...proposal, term: 'BPCO inventata' },
        { ...proposal, term: 'inventata', code: 'CA22' }, { ...proposal, term: 'CA22' }, { ...proposal, category: 'drug' },
        { ...proposal, quote: 'citazione estranea' }, { ...proposal, span: { start: -1, end: 100 } },
    ], index);
    assert.deepEqual(candidates.map(entry => [entry.code, entry.span, entry.mentions.length]), [['CA22', span, 1]]);
    assert.equal(candidates[0].source, 'local-catalog');
    assert.deepEqual(resolveClinicalEntryProposals(note, [proposal], createClinicalEntryIndex(empty)).candidates, []);
    const absent = resolveClinicalEntryProposals(note, [{ ...proposal, category: 'scale', term: 'Barthel', code: 'adl' }], index);
    assert.deepEqual(absent.candidates, []);
    assert.equal(absent.unavailableScales[0].label, 'Barthel');
});

for (const [quote, contexts] of [
    ['Nega BPCO', ['negated']],
    ['Possibile BPCO', ['suspected']],
    ['Nega limitazione del respiro', ['negated']],
    ['Non si esclude limitazione del respiro', ['suspected']],
    ['Nega asma. Riferisce limitazione del respiro', ['mentioned']],
    ['Nega asma però riferisce limitazione del respiro', ['mentioned']],
    ['Limitazione del respiro?', ['suspected']],
    ['Nega asma, ma BPCO nota. Possibile BPCO', ['mentioned', 'suspected']],
] as const) {
    test(`la proposta conserva il contesto delle menzioni nella citazione «${quote}»`, () => {
        const note = `Nota: ${quote}.`;
        const span = { start: note.indexOf(quote), end: note.indexOf(quote) + quote.length };
        const proposal = { category: 'diagnosis' as const, term: 'BPCO', quote, span };
        const { candidates } = resolveClinicalEntryProposals(note, [proposal], index);
        assert.deepEqual(candidates.map(entry => [entry.code, entry.mentions.map(mention => mention.context)]), [['CA22', contexts]]);
    });
}

test('il modello usa gli stessi codici locali anche per farmaci, presidi, esenzioni e scale', () => {
    const quote = 'Nota sintetica da verificare';
    for (const [category, term, expected] of [
        ['drug', 'Triatec', ['C09AA05']],
        ['prosthetic', 'Carrozzina', ['12.22.03.003', '12.22.03.006']],
        ['exemption', 'esenzione 013', ['013']],
        ['scale', 'Katz', ['adl']],
    ] as const) {
        const proposals = [{ category, term, quote, span: { start: 0, end: quote.length }, code: 'inventato' }];
        assert.deepEqual(resolveClinicalEntryProposals(quote, proposals, index).candidates.map(entry => entry.code), expected);
    }
});

const visit = [
    'Visita di controllo. In anamnesi ipertensione arteriosa, diabete mellito di tipo 2 e BPCO.',
    'Riferisce di assumere regolarmente ramipril e tiotropio. Nega episodi recenti di dispnea a riposo.',
    'La figlia descrive maggiore difficoltà negli spostamenti in casa e chiede una valutazione per carrozzina.',
    'Si rivedono i risultati di Tinetti e ADL/Katz insieme al diario delle attività svolte nella settimana.',
    'Annotata esenzione 013. La persona porta anche una precedente valutazione con indice di Barthel.',
    'Si concorda di verificare le misure del presidio al prossimo accesso e di portare il diario aggiornato.',
].join(' ');

test('la scansione offline della nota sintetica rispetta il budget di 50 ms a indice pronto', t => {
    function offline(): never { throw new Error('Rete bloccata'); }
    const fetch = t.mock.method(globalThis, 'fetch', offline);
    const connect = t.mock.method(Socket.prototype, 'connect', offline);
    assert.ok(visit.length >= 500 && visit.length <= 1000);
    for (const note of [visit, (visit + ' ').repeat(4).slice(0, 2000)]) {
        const timings: number[] = [];
        for (let i = 0; i < 31; i++) {
            const start = performance.now();
            const result = matchClinicalEntry(note, index);
            timings.push(performance.now() - start);
            assert.equal(new Set(result.candidates.map(item => item.category)).size, 5);
            assert.equal(result.unavailableScales[0].label, 'Barthel');
        }
        timings.sort((a, b) => a - b);
        const p95 = timings[Math.ceil(timings.length * 0.95) - 1];
        t.diagnostic(`${note.length} caratteri, 31 scansioni, p95 ${p95.toFixed(3)} ms, massimo ${timings.at(-1)?.toFixed(3)} ms`);
        assert.ok(timings.every(ms => ms < 50), `scansione più lenta: ${timings.at(-1)} ms`);
    }
    assert.equal(fetch.mock.callCount(), 0);
    assert.equal(connect.mock.callCount(), 0);
});
