import { demoIdentifier } from '../../fixtures/demo-identifiers.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import type { Observation } from '../../db';
import { projectQuadroMeasures } from '../../patient-quadro';

import {
    BULK_NOTE, DOSSIER_PREPARED_SCHEMA, anchorPreparedQuote, parsePreparedExtraction, preparedBulkDecisions, preparedDossierFacts, preparedFactEligible, preparedPatientKey, verifyPreparedFields,
    preparedTokens, dossierFieldRecheck, type PreparedFactInput, type PreparedSource,
} from './dossier-prepared';
import { loincLabTableCode, readLoincLabTable } from '../../../scripts/loinc-lab-table';
import { extractDossierCandidates, splitDossierUnits, type DossierFact, type DossierFactAssessment, type DossierRecord } from './dossier-import';

// Dati sintetici. CF con carattere di controllo valido calcolato per i test del dossier.
const recheckPreparedWrittenFields = dossierFieldRecheck(new Set());
const CF_A = demoIdentifier(7);
const SHA = 'a'.repeat(64);
const now = new Date('2026-11-03T10:00:00.000Z');

const letter = [
    '# Lettera di dimissione',
    `Paziente: **Xdemo Zcase**, codice fiscale ${CF_A}`,
    'Diagnosi: Ipertensione arteriosa essenziale',
    'Terapia: Ramipril 5 mg 1 cp al mattino',
    'Il paziente non assume warfarin da anni per pregresso sanguinamento.',
    'Colesterolo totale 95 mg/dL; Creatinina 0,9 mg/dL',
    'Il paziente riferisce dispnea da sforzo da circa due mesi; ECG con ritmo sinusale.',
].join('\n');
const { units } = splitDossierUnits(letter, null);

function source(facts: PreparedFactInput[], extra: Partial<PreparedSource> = {}): PreparedSource {
    return { sha256: SHA, fileName: 'lettera.pdf', patient: { taxCode: CF_A, lastName: 'Zcase', firstName: 'Xdemo' }, documentDate: '2026-10-20',
        documentType: 'lettera_dimissione', summary: { title: 'Dimissione', text: 'Ricovero per ipertensione; dispnea da sforzo da due mesi.', date: '2026-10-20' },
        facts, coverage: { pages: 1, unreadablePages: [], complete: true, note: '' }, ...extra };
}

function prepared(facts: PreparedFactInput[], extra: Partial<PreparedSource> = {}, appDate: string | null = '2026-10-20') {
    return preparedDossierFacts({ source: source(facts, extra), text: letter, units, documentDate: appDate, parserFacts: [], now })
        .facts.filter((fact) => fact.origin === 'prepared' && fact.values.preparedCheck !== 'summary');
}
const checkOf = (facts: PreparedFactInput[]) => prepared(facts).map((fact) => fact.values.preparedCheck);

test('referto sintetico con venti risultati, tre fuori intervallo e due senza codice', async (t) => {
    const panel = [
        ['Emoglobina', '10', 'g/dL', '12', '16'],
        ['Potassio', '6,5', 'mmol/L', '3,5', '5'],
        ['Creatinina', '2,5', 'mg/dL', '0,6', '1,2'],
        ['Ematocrito', '42', '%', '36', '48'],
        ['Globuli rossi', '4,5', '10*6/uL', '4', '5,5'],
        ['Globuli bianchi', '7', '10*3/uL', '4', '10'],
        ['Piastrine', '250', '10*3/uL', '150', '400'],
        ['MCV', '88', 'fL', '80', '100'],
        ['MCH', '30', 'pg', '27', '33'],
        ['MCHC', '33', 'g/dL', '32', '36'],
        ['RDW', '13', '%', '11', '15'],
        ['Sodio', '140', 'mmol/L', '135', '145'],
        ['Cloro', '103', 'mmol/L', '98', '107'],
        ['ALT', '25', 'U/L', '8', '40'],
        ['AST', '22', 'U/L', '8', '40'],
        ['Fosfatasi alcalina', '80', 'U/L', '40', '120'],
        ['Bilirubina totale', '0,8', 'mg/dL', '0,2', '1,2'],
        ['Albumina', '4', 'g/dL', '3,5', '5'],
        ['Marcatore Alfa', '7', 'U/L'],
        ['Marcatore Beta', '9', 'U/L'],
    ] as const;
    const proposals = panel.map(([display, value, unit, refLow, refHigh]): PreparedFactInput => ({
        kind: 'observation',
        quote: [display, value, unit, refLow && refHigh ? `intervallo di riferimento ${refLow}–${refHigh}` : null].filter(Boolean).join(' '),
        values: { display, value, unit, ...(refLow && refHigh ? { refLow, refHigh } : {}) },
    }));
    const text = proposals.map(({ quote }) => quote).join('\n');
    const { units } = splitDossierUnits(text, null);
    const result = preparedDossierFacts({ source: source(proposals), text, units, documentDate: '2026-10-20', parserFacts: [], now });
    const observations = result.facts.filter(fact => fact.kind === 'observation' && preparedFactEligible(fact, new Set()))
        .map(({ factId, values }): Observation => ({
            id: factId, patientId: 'synthetic', codeSystem: 'LOINC', unitSystem: 'UCUM',
            code: values.code, display: values.display, unitCode: values.unitCode, value: values.value,
            refLow: values.refLow, refHigh: values.refHigh, observedAt: new Date(values.observedAt), createdAt: now,
        }));
    assert.equal(panel.length, 20);
    assert.deepEqual(observations.map(({ display }) => display), panel.slice(0, 18).map(([display]) => display));

    await t.test('compaiono solo i tre risultati fuori intervallo con la variazione', () => {
        const previousDate = new Date('2026-09-20');
        const history = ['13', '4,5', '1'].map((value, index) => ({
            ...observations[index], id: `previous-${index}`, value, observedAt: previousDate,
        }));
        const date = previousDate.toLocaleDateString('it-IT');
        assert.deepEqual(projectQuadroMeasures([...observations, ...history], { onlyOutOfRange: true }).map(row =>
            [row.display, row.outOfRange, row.delta]), [
            ['Emoglobina (Hb)', 'basso', `-3 g/dL dal ${date}`],
            ['Potassio (K)', 'alto', `+2 mmol/L dal ${date}`],
            ['Creatinina', 'alto', `+1,5 mg/dL dal ${date}`],
        ]);
    });

    await t.test('la nota d’importazione e la sintesi riportano entrambi i nomi', () => {
        const note = 'Esami senza codice LOINC: Marcatore Alfa, Marcatore Beta.';
        assert.deepEqual(result.notes, [note]);
        assert.equal(result.facts.find(fact => fact.kind === 'document_entry')?.values.preparedNotes, note);
    });
});

test('WUL-929: esami comuni, anche con una soglia, diventano osservazioni solo se codificabili', () => {
    const table = readLoincLabTable();
    const exams = [
        ['Acido urico', '5,2', 'mg/dL'], ['Magnesio', '2,1', 'mg/dL'], ['Proteine totali', '7,1', 'g/dL'], ['Lipasi', '35', 'U/L'],
        ['Ferritina', '80', 'ng/mL'], ['Vitamina B12', '400', 'pg/mL'], ['Vitamina D', '32', 'ng/mL'], ['Transferrina', '250', 'mg/dL'],
        ['INR', '1,1', '{INR}'], ['NT-proBNP', '80', 'pg/mL'], ['PSA totale', '<0,1', 'ng/mL'],
    ] as const;
    const uncoded = [
        ['Ceruloplasmina', '30', 'mg/dL'], ['Fosforo', '3,4', 'mg/L'], ['Acido urico totale', '5,2', 'mg/dL'],
        ['Lipasi pancreatica', '35', 'U/L'], ['Sideremia', 'negativo', 'ug/dL'],
        ['LDH', '200', 'U/L'], ['eGFR', '72', 'mL/min/{1.73_m2}'], ['TSH', '2,1', 'm[IU]/L'],
    ] as const;
    const proposals = [...exams, ...uncoded].map(([display, value, unit]): PreparedFactInput => ({
        kind: 'observation', quote: `${display} ${value} ${unit}`, values: { display, value, unit },
    }));
    const text = proposals.map(({ quote }) => quote).join('\n');
    const { units } = splitDossierUnits(text, null);
    const result = preparedDossierFacts({ source: source(proposals), text, units, documentDate: '2026-10-20', parserFacts: [], now });
    const observations = result.facts.filter((fact) => fact.kind === 'observation');
    assert.deepEqual(observations.map(({ values }) => [values.display, values.code, values.value, values.unitCode]),
        exams.map(([name, value, unit]) => [name, loincLabTableCode(table, name, unit), value, unit]));
    assert.deepEqual(result.notes, [`Esami senza codice LOINC: ${uncoded.map(([name]) => name).filter((name, index, all) => all.indexOf(name) === index).join(', ')}.`]);
    assert.notEqual(loincLabTableCode(table, 'Calcio totale', 'mmol/L'), loincLabTableCode(table, 'Calcio ionizzato', 'mmol/L'));
});

test('parse rejects a foreign schema, prototype kinds and malformed sources with a warning', () => {
    assert.equal(parsePreparedExtraction('{').ok, false);
    assert.equal(parsePreparedExtraction(JSON.stringify({ schema: 'altro', sources: [] })).ok, false);
    const parsed = parsePreparedExtraction(JSON.stringify({ schema: DOSSIER_PREPARED_SCHEMA, sources: [
        { sha256: 'non-hex', facts: [] },
        { sha256: SHA, documentDate: '2026-02-30', patient: { taxCode: CF_A.toLowerCase(), birthDate: '1980-01-01' },
            facts: [{ kind: 'therapy', values: { drugName: 'Ramipril', dosage: '5 mg', injected: 'x', preparedCheck: 'verified', startDate: 'ieri' }, quote: 'Ramipril 5 mg' },
                { kind: 'veleno', values: {} }, { kind: 'constructor', values: {} }, { kind: 'toString', values: {} }],
            coverage: { pages: 2, unreadablePages: [2], complete: true } },
        { sha256: SHA, facts: [] },
    ] }));
    assert.ok(parsed.ok);
    if (!parsed.ok) return;
    assert.equal(parsed.value.sources.length, 1);
    assert.equal(parsed.warnings.length, 5);
    const [only] = parsed.value.sources;
    assert.equal(only.documentDate, null, 'data impossibile scartata');
    assert.equal(only.patient?.taxCode, CF_A);
    assert.deepEqual(Object.keys(only.facts[0].values).sort(), ['dosage', 'drugName', 'startDate'], 'preparedCheck non si inietta');
    assert.equal(only.coverage.complete, false, 'una pagina illeggibile annulla la copertura completa');
});

test('quotes anchor by words across markdown, case and accents; short quotes and loose matches do not', () => {
    const exact = anchorPreparedQuote(letter, units, 'paziente: XDEMO ZCASE, codice fiscale');
    assert.equal(exact?.match, 'exact');
    assert.equal(letter.slice(exact!.evidence.start, exact!.evidence.end), 'Paziente: **Xdemo Zcase**, codice fiscale');
    assert.equal(anchorPreparedQuote(letter, units, 'Ramipril 5 mg 1 cp al mattino')?.match, 'exact');
    assert.equal(anchorPreparedQuote(letter, units, 'riferisce dispnaa da sforzo da circa due mesi')?.match, 'approximate', 'una lettera in una parola lunga');
    assert.equal(anchorPreparedQuote(letter, units, 'Ramipril 50 mg 1 cp al mattino'), null, 'i numeri non si approssimano');
    assert.equal(anchorPreparedQuote(letter, units, '5'), null, 'una parola sola non è una citazione');
    assert.equal(anchorPreparedQuote(letter, units, 'Diagnosi'), null);
    // Caso A: una negazione cambiata non passa per lettura approssimata.
    assert.equal(anchorPreparedQuote(letter, units, 'Il paziente ora assume warfarin da anni per'), null);
    // Caso A2: un farmaco diverso non passa.
    assert.equal(anchorPreparedQuote(letter, units, 'Il paziente non assume aspirina da anni per'), null);
    assert.equal(anchorPreparedQuote(letter, units, 'Metformina 500 mg due volte al giorno'), null);
});

test('numbers keep their separators and accents in either normal form match', () => {
    assert.deepEqual(preparedTokens('piastrine 1.500 e 1,25 mg; ISO 12.06.06').map((token) => token.text), ['piastrine', '1.500', 'e', '1,25', 'mg', 'iso', '12.06.06']);
    assert.equal(verifyPreparedFields('observation', { display: 'piastrine', value: '1.500' }, preparedTokens('piastrine 1,500').map((token) => token.text)).check, 'value_missing', 'caso J');
    assert.deepEqual(preparedTokens('117,2mg /75mmHg E11.9').map((token) => token.text), ['117,2', 'mg', '75', 'mmhg', 'e', '11.9']);
    assert.deepEqual(preparedTokens('kg/m\u00b2 Ca\u00b2\u207a \u2163 \u00bd x\u0323\u0301yz').map((token) => token.text), ['kg', 'm', 'ca', 'xyz'], 'stessi valori del validatore Python');
    assert.deepEqual(preparedTokens('caffé città').map((token) => token.text), preparedTokens('caffé città').map((token) => token.text));
});

test('every clinical field is checked on the document passage, not on the proposed quote', () => {
    // Caso L: valore inventato con citazione di una parola.
    assert.deepEqual(checkOf([{ kind: 'observation', values: { display: 'Creatinina', value: '5', unit: 'mg/dL' }, quote: '5' }]), ['short_quote']);
    // Caso C: esame scambiato su un valore vero.
    assert.deepEqual(checkOf([{ kind: 'observation', values: { display: 'Ceruloplasmina', value: '95', unit: 'mg/dL' }, quote: 'Colesterolo totale 95 mg/dL' }]), [],
        'esame fuori catalogo non diventa osservazione');
    assert.deepEqual(checkOf([{ kind: 'observation', values: { display: 'Glucosio', value: '95', unit: 'mg/dL' }, quote: 'Colesterolo totale 95 mg/dL' }]), ['value_missing'],
        'glucosio in catalogo su citazione di altro esame resta bloccato');
    const swapped = prepared([{ kind: 'observation', values: { display: 'Creatinina', value: '95', unit: 'mg/dL' }, quote: 'Colesterolo totale 95 mg/dL' }]);
    assert.equal(swapped[0].values.preparedCheck, 'value_missing');
    const creatinine = prepared([{ kind: 'observation', values: { display: 'Creatinina', value: '0,9', unit: 'mg/dL', code: '99999-9', unitCode: 'furlongs' }, quote: 'Creatinina 0,9 mg/dL' }]);
    assert.equal(creatinine[0].values.preparedCheck, 'verified');
    assert.equal(creatinine[0].values.code, '2160-0', 'caso D: codice solo dal catalogo');
    assert.equal(creatinine[0].values.unitCode, 'mg/dL');
    // Caso B: dose e principio attivo non scritti.
    const therapy = prepared([{ kind: 'therapy', values: { drugName: 'Ramipril', activePrinciple: 'enalapril', dosage: '10 mg 2 cp', status: 'active' }, quote: 'Terapia: Ramipril 5 mg 1 cp' }]);
    assert.equal(therapy[0].values.preparedCheck, 'value_missing');
    assert.equal(therapy[0].values.activePrinciple, undefined);
    assert.match(therapy[0].values.preparedNotes, /enalapril/u);
    const quote = 'Terapia: Ramipril 5 mg 1 cp al mattino';
    const values = { drugName: 'Ramipril', activePrinciple: 'ramipril', dosage: '5 mg 1 cp al mattino', status: 'active' };
    const good = prepared([{ kind: 'therapy', values, quote }]);
    assert.equal(good[0].values.preparedCheck, 'verified');
    assert.deepEqual(checkOf([{ kind: 'therapy', values: { ...values, dosage: `${values.dosage} per os` }, quote }]), ['value_missing']);
    assert.equal(good[0].values.activePrinciple, 'ramipril');
    assert.equal(good[0].values.status, 'active');
    // Diagnosi: descrizione e codice dal passo.
    assert.deepEqual(checkOf([{ kind: 'diagnosis', values: { description: 'Ipertensione arteriosa essenziale', code: 'I10' }, quote: 'Diagnosi: Ipertensione arteriosa essenziale' }]), ['value_missing']);
    assert.deepEqual(checkOf([{ kind: 'diagnosis', values: { description: 'Carcinoma polmonare' }, quote: 'Diagnosi: Ipertensione arteriosa essenziale' }]), ['value_missing']);
    assert.deepEqual(checkOf([{ kind: 'diagnosis', values: { description: 'Ipertensione arteriosa' }, quote: 'Diagnosi: Ipertensione arteriosa essenziale' }]), ['verified']);
});

test('narrative facts are verified only when their text is a passage of the document', () => {
    // Caso E.
    assert.deepEqual(checkOf([{ kind: 'anamnesis', values: { text: 'Pregresso infarto miocardico' }, quote: 'Il paziente riferisce dispnea' }]), ['paraphrase']);
    assert.deepEqual(checkOf([{ kind: 'assessment', values: { title: 'Sintomi', text: 'riferisce dispnea da sforzo da circa due mesi' } }]), ['verified']);
});

const scale = (quote: string, scaleTotal: string, scaleMax = '', certainty = ''): PreparedFactInput =>
    ({ kind: 'reported_scale', quote, values: { scaleName: 'Scala di prova', scaleTotal, scaleMax, certainty } });
const uncertain = (text: string, certainty = 'incerta'): PreparedFactInput => ({ kind: 'assessment', values: { text, certainty } });
const diaryCases: [PreparedFactInput, Record<string, string>, string?][] = [
    [scale('Scala di prova 60, controllo tra 100 giorni', '60'), { scaleMax: '100' }],
    [scale('Scala di prova: 2/10', '2', '10'), { scaleTotal: '-2' }],
    [scale('Scala di prova: +2/10', '2', '10'), { scaleTotal: '-2' }],
    [scale('Scala di prova, punteggio −2,5 su 10', '-2,5', '10'), { scaleTotal: '2,5' }],
    [scale('Scala di prova 2/10', '2', '10'), { scaleMax: '-10' }],
    [scale('Scala di prova 2/10', '2', '10'), { scaleMax: '10 giorni' }],
    [scale('Scala di prova 2/10', '2', '10'), { text: 'Scala di prova -2/10' }],
    [scale('Scala di prova: - 2/10', '-2', '10'), { text: '2/10' }],
    [scale('Scala di prova 2 punti su 10', '2', '10'), { scaleMax: '11' }],
    [scale('Scala di prova 2\nControllo a 10 giorni', '2'), { scaleMax: '10' }],
    [scale('Scala di prova 2/10 da confermare', '2', '10', 'incerta'), { certainty: 'certo' }],
    [uncertain('Possibile alterazione del passo'), { certainty: 'confermata' }],
    [uncertain('Possibile alterazione del passo', ''), { certainty: 'definitiva' }],
    [uncertain('Alterazione del passo'), { certainty: 'certa' }, 'Alterazione del passo da confermare.'],
    [uncertain('Alterazione del passo'), { certainty: '' }, 'Alterazione del passo?'],
];
for (const [item, change, sourceText] of diaryCases) {
    const body = sourceText ?? item.quote ?? item.values.text;
    assert.ok(body);
    const label = `${body} · ${JSON.stringify(change)}`;
    test(`WUL-1039: in blocco passa solo la voce fedele · ${label}`, () => {
        const facts = preparedOn(body, [item, { ...item, values: { ...item.values, ...change } }]);
        const decide = (items: DossierFact[]) => preparedBulkDecisions({ ...bulkContext, record: record(items), documentKey: 'doc',
            assessment: () => undefined, exemptionCodes: new Set(), acceptedElsewhere: new Set(), includeSummaries: false }).facts;
        assert.deepEqual(decide(facts).map(f => [f.values.preparedCheck, f.decision]), [['verified', 'accepted'], ['value_missing', 'pending']]);
        for (const decision of ['accepted', 'rejected'] as const) {
            const chosen = { ...only(facts, 1), decision };
            assert.equal(only(decide([chosen])), chosen);
        }
    });
    test(`WUL-1039: rilettura della conferma automatica · ${label}`, () => {
        const fact = only(preparedOn(body, [item]));
        const read = (saved: DossierFact) => recheckPreparedWrittenFields(saved, body, splitDossierUnits(body, null).units, '2026-10-20');
        for (const preparedCheck of ['verified', 'approximate']) {
            const saved: DossierFact = { ...fact, decision: 'accepted', decidedBy: 'accept_verified', values: { ...fact.values, preparedCheck } };
            assert.equal(read(saved), saved);
            const changed = { ...saved, values: { ...saved.values, ...change } };
            assert.equal(read(changed).values.preparedCheck, 'value_missing');
        }
    });
}

test('dates: the app date wins, future dates are dropped, an old or undated active therapy is historical', () => {
    const quote = 'Terapia: Ramipril 5 mg 1 cp al mattino';
    const therapy = (extra: Partial<PreparedSource>, appDate: string | null) =>
        prepared([{ kind: 'therapy', values: { drugName: 'Ramipril', dosage: '5 mg', status: 'active' }, quote }], extra, appDate)[0].values;
    // Caso F.
    const future = therapy({ documentDate: '2027-06-01' }, '2019-03-01');
    assert.equal(future.startDate, '');
    assert.equal(future.status, 'completed');
    assert.equal(therapy({ documentDate: '2027-06-01' }, null).status, 'completed', 'data futura ignorata, terapia non recente');
    assert.equal(therapy({ documentDate: '2027-06-01' }, null).startDate, '');
    assert.equal(therapy({ documentDate: '2022-03-01' }, null).status, 'completed');
    assert.equal(therapy({ documentDate: '2026-10-20' }, null).status, 'active');
});

test('the document dates the observation, not the start of treatment', () => {
    const quote = 'Terapia: Ramipril 5 mg 1 cp al mattino';
    const proposal = (startDate?: string) => prepared([{ kind: 'therapy', quote,
        values: { drugName: 'Ramipril', dosage: '5 mg 1 cp al mattino', status: 'active', ...(startDate ? { startDate } : {}) },
    }], {}, '2026-10-20')[0];
    for (const item of [proposal(), proposal('2027-01-01')]) {
        assert.ok(item);
        assert.equal(item.values.startDate, '');
        assert.equal(item.values.status, 'active');
        assert.equal(preparedFactEligible(item, new Set()), true);
    }
    assert.equal(proposal('2026-09-01')?.values.startDate, '');
    const fact = ramipril(quote, { startDate: '2026-09-01' });
    const [original] = preparedOn(quote, [fact]);
    assert.ok(original);
    const saved = { ...original, values: { ...original.values, startDate: '2026-09-01', preparedCheck: 'verified' } };
    assert.equal(recheckPreparedWrittenFields(saved, quote, splitDossierUnits(quote, null).units, '2026-10-20').values.preparedCheck, 'verified');
    assert.equal(preparedOn('Dal 01/09/2026 in terapia Ramipril 5 mg 1 cp al mattino', [
        ramipril('Ramipril 5 mg 1 cp al mattino', { startDate: '2026-09-01' }),
    ])[0]?.values.startDate, '');
    assert.equal(preparedOn(quote + ' dal 01/09/2026', [fact])[0]?.values.startDate, '');
    assert.equal(preparedOn(quote + '; Atenololo 25 mg dal 01/09/2026', [fact])[0]?.values.startDate, '');
    assert.equal(preparedOn(quote + '. Inizio: 01/09/2026', [fact])[0]?.values.startDate, '');
    assert.equal(preparedOn(quote + ' inizio: 31/09/2026', [ramipril(quote, { startDate: '2026-09-31' })])[0]?.values.startDate, '');
    assert.equal(preparedOn(quote + ' sospeso dal 01/09/2026', [fact])[0]?.values.startDate, '');
});

test('fact ids depend only on what was proposed, and repeated proposals collapse', () => {
    // Caso K.
    const item: PreparedFactInput = { kind: 'therapy', values: { drugName: 'Ramipril', dosage: '5 mg', status: 'active' }, quote: 'Terapia: Ramipril 5 mg 1 cp al mattino' };
    const early = preparedDossierFacts({ source: source([item]), text: letter, units, documentDate: '2026-10-20', parserFacts: [], now }).facts;
    const later = preparedDossierFacts({ source: source([{ kind: 'exemption', values: { code: '031' } }, item, item]), text: letter, units, documentDate: '2026-10-20', parserFacts: [],
        now: new Date('2027-09-01T00:00:00Z') }).facts;
    const id = (facts: DossierFact[]) => facts.find((fact) => fact.kind === 'therapy')!.factId;
    assert.equal(id(early), id(later));
    assert.equal(later.filter((fact) => fact.kind === 'therapy').length, 1);
});

test('parser proposals all stay; coded duplicates are not repeated', () => {
    const parser = extractDossierCandidates({ fileName: 'lettera.pdf', text: letter, units, documentDate: '2026-10-20', exemptionCodes: new Set() }).facts;
    const result = preparedDossierFacts({ source: source([]), text: letter, units, documentDate: '2026-10-20', parserFacts: parser, now });
    for (const fact of parser) assert.ok(result.facts.includes(fact), `${fact.origin} resta`);
    assert.ok(result.facts.some((fact) => fact.values.preparedCheck === 'summary'));
    const noText = preparedDossierFacts({ source: source([{ kind: 'exemption', values: { code: '031' }, quote: 'Esenzione 031 per ipertensione' }], { summary: null }),
        text: null, units: [], documentDate: null, now, parserFacts: [] });
    assert.equal(noText.facts[0].values.preparedCheck, 'no_text');
    assert.match(noText.notes.join(' '), /non contiene una sintesi/u);
});

function record(facts: DossierFact[], pages: number | null = null): DossierRecord {
    return { facts, residualReview: { state: 'pending' }, applied: [],
        extraction: pages === null ? { state: 'extracted', unitBasis: 'document', units: [{ index: 0 }] } : { state: 'extracted', unitBasis: 'pages', units: Array.from({ length: pages }, (_, index) => ({ index: index + 1 })) },
    } as unknown as DossierRecord;
}

const fact = (factId: string, extra: Partial<DossierFact>): DossierFact => ({ factId, kind: 'therapy', origin: 'prepared', negated: false, decision: 'pending',
    evidence: { unit: 0, start: 0, end: 5, excerpt: 'x' }, values: { drugName: 'Ramipril', dosage: '5 mg', status: 'completed', startDate: '2026-10-20', preparedCheck: 'verified' }, ...extra });
const summary = (extra: Record<string, string> = {}): DossierFact => ({ factId: 'sum', kind: 'document_entry', origin: 'prepared', evidence: null, negated: false, decision: 'pending',
    values: { title: 'Sintesi', date: '2026-10-20', text: 'Testo', textSource: 'prepared', preparedCheck: 'summary', preparedCoverage: 'complete', preparedPages: '1', ...extra } });
const bulkContext = { setAsideElsewhere: new Set<string>(), conflicted: new Set<string>(), documentNames: {} };
const parserDocument: DossierFact = { factId: 'doc', kind: 'document_entry', origin: 'parser:document', evidence: null, negated: false, decision: 'pending',
    values: { title: 'Documento', date: '2026-10-20', text: '', textSource: 'document' } };

test('bulk decisions accept only verified, new, complete proposals', () => {
    const facts: DossierFact[] = [
        fact('ok', {}),
        fact('approx', { values: { drugName: 'Bisoprololo', dosage: '1,25 mg', status: 'completed', startDate: '2026-10-20', preparedCheck: 'approximate' } }),
        fact('missing', { evidence: null, values: { drugName: 'Metformina', dosage: '500 mg', status: 'completed', startDate: '2026-10-20', preparedCheck: 'not_found' } }),
        fact('paraphrase', { kind: 'anamnesis', values: { title: 'A', text: 'T', date: '2026-10-20', preparedCheck: 'paraphrase' } }),
        fact('negated', { negated: true }),
        fact('blocked', { values: { drugName: 'Ramipril', dosage: '', status: 'completed', startDate: '2026-10-20', preparedCheck: 'verified' } }),
        fact('present', {}),
        fact('conflict', {}),
        fact('dup', {}),
        fact('section', { origin: 'parser:section' }),
        fact('scale', { origin: 'parser:scale', kind: 'reported_scale', values: { scaleName: 'Barthel', scaleTotal: '60', date: '2026-10-20' } }),
        fact('icdAnamnesis', { origin: 'parser:icd', kind: 'anamnesis', values: { title: 'A', text: 'madre', date: '2026-10-20' } }),
        summary(), parserDocument,
        fact('decided', { decision: 'rejected' }),
    ];
    const assessments: Record<string, { status: 'new' | 'already_present' | 'duplicate_in_dossier' | 'conflict'; detail: string; relatedFactRefs: string[] }> = {
        'doc#present': { status: 'already_present', detail: '', relatedFactRefs: [] },
        'doc#conflict': { status: 'conflict', detail: '', relatedFactRefs: [] },
        'doc#dup': { status: 'duplicate_in_dossier', detail: '', relatedFactRefs: ['doc#ok'] },
    };
    const run = (includeSummaries: boolean, pages: number | null = null) => preparedBulkDecisions({ ...bulkContext, record: record(facts, pages), documentKey: 'doc', assessment: (ref) => assessments[ref],
        exemptionCodes: new Set(), acceptedElsewhere: new Set(), includeSummaries });
    const without = run(false);
    const decision = Object.fromEntries(without.facts.map((item) => [item.factId, item.decision]));
    assert.deepEqual(decision, { ok: 'accepted', approx: 'accepted', missing: 'pending', paraphrase: 'pending', negated: 'pending', blocked: 'pending', present: 'already_present',
        conflict: 'pending', dup: 'already_present', section: 'rejected', scale: 'rejected', icdAnamnesis: 'rejected', sum: 'pending', doc: 'accepted', decided: 'rejected' });
    assert.equal(without.acknowledgeResidual, false, 'senza sintesi accettata il residuo resta al medico');
    const withSummaries = run(true);
    assert.equal(withSummaries.facts.find((item) => item.factId === 'sum')!.decision, 'accepted');
    assert.equal(withSummaries.facts.find((item) => item.factId === 'doc')!.decision, 'pending', 'prima della scrittura della sintesi la voce col testo intero resta');
    assert.equal(withSummaries.acknowledgeResidual, false);
    // Sintesi scritta e riletta: ora sostituisce e il residuo si conferma, se le pagine coincidono.
    const written = (pages: number | null) => preparedBulkDecisions({ ...bulkContext, record: { ...record(facts.map((item) => item.factId === 'sum' ? { ...item, decision: 'accepted' as const } : item), pages),
        applied: [{ factId: 'sum', target: 'entries', recordId: 'r', outcome: 'applied', at: 'x' }] } as unknown as DossierRecord, documentKey: 'doc', assessment: (ref) => assessments[ref],
        exemptionCodes: new Set(), acceptedElsewhere: new Set(), includeSummaries: true });
    assert.equal(written(null).facts.find((item) => item.factId === 'doc')!.decision, 'rejected');
    assert.equal(written(null).acknowledgeResidual, true);
    assert.equal(written(3).acknowledgeResidual, false, 'pagine dichiarate diverse da quelle di MediFlow');
    assert.equal(written(1).acknowledgeResidual, true);
});

test('bulk leaves the residual pending when the summary cannot be applied, and ignores documents without prepared facts', () => {
    // Caso H: sintesi senza data.
    const undated = preparedBulkDecisions({ ...bulkContext, record: record([summary({ date: '' })]), documentKey: 'doc', assessment: () => undefined, exemptionCodes: new Set(),
        acceptedElsewhere: new Set(), includeSummaries: true });
    assert.equal(undated.facts[0].decision, 'pending');
    assert.equal(undated.acknowledgeResidual, false);
    const noSummary = preparedBulkDecisions({ ...bulkContext, record: record([fact('missing', { evidence: null, values: { drugName: 'Zzz', dosage: '1', status: 'completed', startDate: '2026-10-20', preparedCheck: 'not_found' } }), parserDocument]),
        documentKey: 'doc', assessment: () => undefined, exemptionCodes: new Set(), acceptedElsewhere: new Set(), includeSummaries: true });
    assert.equal(noSummary.facts[1].decision, 'accepted');
    const parserOnly = preparedBulkDecisions({ ...bulkContext, record: record([fact('lab', { origin: 'parser:lab', kind: 'observation', values: { display: 'Creatinina', value: '0,9', code: '2160-0', unitCode: 'mg/dL', observedAt: '2026-10-20' } })]),
        documentKey: 'doc', assessment: () => undefined, exemptionCodes: new Set(), acceptedElsewhere: new Set(), includeSummaries: true });
    assert.equal(parserOnly.facts[0].decision, 'pending', 'senza estrazione preparata nulla cambia');
});

test('WUL-927 accept verified: one class per voce, nothing in doubt is decided', () => {
    const therapy = (factId: string, drugName: string, extra: Partial<DossierFact> = {}, values: Record<string, string> = {}) =>
        fact(factId, { ...extra, values: { drugName, dosage: '5 mg', status: 'completed', startDate: '2026-10-20', preparedCheck: 'verified', ...values } });
    const facts: DossierFact[] = [
        therapy('prepared', 'Ramipril'),
        therapy('dupHere', 'Ramipril'),
        { ...parserDocument, factId: 'document' },
        fact('icdCode', { origin: 'parser:icd', kind: 'diagnosis', values: { description: 'Ipertensione', code: 'I10', system: 'ICD-10', date: '2026-10-20' } }),
        therapy('automatic', 'Atenololo', { origin: 'parser:section' }),
        therapy('dupOther', 'Bisoprololo'),
        therapy('dupAccepted', 'Furosemide'),
        therapy('dupOfSetAside', 'Amlodipina'),
        summary(),
        therapy('conflict', 'Metformina'),
        therapy('conflictPeer', 'Metformina', { origin: 'parser:section' }, { dosage: '1000 mg' }),
        therapy('negatedReading', 'Warfarin', { origin: 'parser:section', negated: true }),
        therapy('negatedPrepared', 'Digossina', { negated: true }),
        therapy('unverified', 'Simvastatina', { evidence: null }, { preparedCheck: 'not_found' }),
        therapy('manual', 'Lansoprazolo', { origin: 'manual', evidence: null }),
        therapy('physicianRejected', 'Lorazepam', { origin: 'parser:section', decision: 'rejected' }),
        therapy('readingOfAccepted', 'Ramipril', { origin: 'parser:section' }, { dosage: '5 mg al mattino e altre righe' }),
        therapy('readingOfPresent', 'Furosemide', { origin: 'parser:section' }),
    ];
    const assessments: Record<string, DossierFactAssessment> = {
        'b#dupHere': { status: 'duplicate_in_dossier', detail: '', relatedFactRefs: ['b#prepared'] },
        'b#dupOther': { status: 'duplicate_in_dossier', detail: '', relatedFactRefs: ['a#pending'] },
        'b#dupAccepted': { status: 'duplicate_in_dossier', detail: '', relatedFactRefs: ['a#accepted'] },
        'b#dupOfSetAside': { status: 'duplicate_in_dossier', detail: '', relatedFactRefs: ['a#reading'] },
        'b#conflict': { status: 'conflict', detail: '', relatedFactRefs: ['b#conflictPeer'] },
    };
    const run = (input: { record?: DossierRecord; includeSummaries?: boolean } = {}) => preparedBulkDecisions({ record: input.record ?? record(facts), documentKey: 'b',
        assessment: (ref) => assessments[ref], exemptionCodes: new Set(), acceptedElsewhere: new Set(['a#accepted']), setAsideElsewhere: new Set(['a#reading']),
        conflicted: new Set(['b#conflict', 'b#conflictPeer', 'b#readingOfAccepted']), documentNames: { a: 'a.pdf', b: 'b.pdf' }, includeSummaries: input.includeSummaries ?? false });
    const result = run();
    const by = Object.fromEntries(result.facts.map((item) => [item.factId, item]));
    const decisions = Object.fromEntries(result.facts.map((item) => [item.factId, [item.decision, item.decidedBy ?? null, item.note ?? null]]));
    assert.deepEqual(decisions, {
        prepared: ['accepted', 'accept_verified', null],
        dupHere: ['already_present', 'accept_verified', 'Doppione di una voce accettata di questo documento.'],
        document: ['accepted', 'accept_verified', null],
        icdCode: ['accepted', 'accept_verified', null],
        automatic: ['rejected', 'accept_verified', BULK_NOTE.automaticReading],
        dupOther: ['rejected', 'accept_verified', 'Doppione di una voce di «a.pdf».'],
        dupAccepted: ['already_present', 'accept_verified', 'Doppione di una voce accettata di «a.pdf».'],
        dupOfSetAside: ['accepted', 'accept_verified', null],
        sum: ['pending', null, null],
        conflict: ['pending', null, null],
        conflictPeer: ['pending', null, null],
        negatedReading: ['pending', null, null],
        negatedPrepared: ['pending', null, null],
        unverified: ['pending', null, null],
        manual: ['pending', null, null],
        physicianRejected: ['rejected', null, null],
        readingOfAccepted: ['rejected', 'accept_verified', BULK_NOTE.supersededByPrepared],
        readingOfPresent: ['rejected', 'accept_verified', BULK_NOTE.supersededByPrepared],
    });
    assert.deepEqual(result.counts, { accepted: 4, alreadyPresent: 2, superseded: 2, setAside: 2, leftPending: 7 });
    assert.deepEqual(result.accepted, ['b#prepared', 'b#icdCode', 'b#dupOfSetAside', 'b#document']);
    assert.deepEqual(result.setAside, ['b#dupOther', 'b#automatic', 'b#readingOfAccepted', 'b#readingOfPresent']);
    assert.equal(result.facts.length, facts.length, 'mettere da parte non toglie voci');
    assert.deepEqual(by.automatic.values, facts.find((item) => item.factId === 'automatic')!.values, 'la voce messa da parte resta intatta e recuperabile');
    const writtenSummary = { ...record(facts.map((item) => item.factId === 'sum' ? { ...item, decision: 'accepted' as const } : item), 1),
        applied: [{ factId: 'sum', target: 'entries', recordId: 'r', outcome: 'applied', at: 'x' }] } as unknown as DossierRecord;
    const undeclared = run({ record: writtenSummary });
    assert.equal(undeclared.acknowledgeResidual, false, '«Ho letto» resta un gesto del medico');
    assert.equal(undeclared.facts.find((item) => item.factId === 'document')!.decision, 'rejected', 'la sintesi scritta sostituisce la voce col testo intero');
    assert.equal(undeclared.facts.find((item) => item.factId === 'document')!.note, BULK_NOTE.supersededBySummary);
    assert.equal(run({ record: writtenSummary, includeSummaries: true }).acknowledgeResidual, true, 'con la dichiarazione sulle sintesi il residuo si conferma');
    const withSummaries = run({ includeSummaries: true });
    assert.equal(withSummaries.facts.find((item) => item.factId === 'sum')!.decision, 'accepted');
    assert.equal(withSummaries.facts.find((item) => item.factId === 'document')!.decision, 'pending', 'la voce col testo intero aspetta la sintesi scritta');
});

test('patients group by valid tax code, otherwise by name and only the documented birth date', () => {
    assert.equal(preparedPatientKey({ taxCode: CF_A }, letter), `cf:${CF_A}`);
    assert.equal(preparedPatientKey({ taxCode: demoIdentifier(8), lastName: 'Zcase', firstName: 'Xdemo', birthDate: '1980-01-01' }, letter), null);
    assert.equal(preparedPatientKey({ lastName: 'Zcase' }, letter), null);
    assert.equal(preparedPatientKey(null, letter), null);
});

// ---------------------------------------------------------------------------
// Valori legati al proprio soggetto (difetti riprodotti il 3/11/2026, restano come regressioni)
// ---------------------------------------------------------------------------

function onLine(line: string, item: PreparedFactInput) {
    const text = `Referto sintetico\n${line}\nFine referto.`;
    const { units: lineUnits } = splitDossierUnits(text, null);
    return preparedDossierFacts({ source: source([item], { summary: null }), text, units: lineUnits, documentDate: '2026-10-20', parserFacts: [], now })
        .facts.filter((fact) => fact.origin === 'prepared');
}
const verdict = (line: string, item: PreparedFactInput) => {
    const [first] = onLine(line, item);
    return first ? { check: first.values.preparedCheck, negated: first.negated, values: first.values } : null;
};

test('a lab value belongs to the analyte written right before it, short names included', () => {
    const line = 'Sodio 140 mmol/L, Potassio 4,1 mmol/L';
    assert.equal(verdict(line, { kind: 'observation', values: { display: 'Potassio', value: '140', unit: 'mmol/L' }, quote: line })?.check, 'value_missing');
    assert.equal(verdict(line, { kind: 'observation', values: { display: 'Potassio', value: '4,1', unit: 'mmol/L' }, quote: line })?.check, 'verified');
    // Abbreviazioni brevi: «K» non passa più senza controllo.
    const short = 'Na 140 mmol/L K 4,1 mmol/L Cl 102 mmol/L';
    assert.equal(verifyPreparedFields('observation', { display: 'K', value: '140', unit: 'mmol/L' }, preparedTokens(short).map((t) => t.text)).check, 'value_missing');
    assert.equal(verifyPreparedFields('observation', { display: 'Na', value: '102', unit: 'mmol/L' }, preparedTokens(short).map((t) => t.text)).check, 'value_missing');
    assert.equal(verifyPreparedFields('observation', { display: 'K', value: '4,1', unit: 'mmol/L' }, preparedTokens(short).map((t) => t.text)).check, 'ok');
    const lipids = 'Colesterolo totale 210 mg/dL, Colesterolo HDL 45 mg/dL';
    assert.equal(verifyPreparedFields('observation', { display: 'Colesterolo HDL', value: '210', unit: 'mg/dL' }, preparedTokens(lipids).map((t) => t.text)).check, 'value_missing');
    assert.equal(verifyPreparedFields('observation', { display: 'Colesterolo HDL', value: '45', unit: 'mg/dL' }, preparedTokens(lipids).map((t) => t.text)).check, 'ok');
    assert.equal(verifyPreparedFields('observation', { display: 'Creatinina', value: '0,9', unit: 'mmol/L' }, preparedTokens('Creatinina 0,9 mg/dL').map((t) => t.text)).check, 'value_missing', 'unità diversa');
});

test('written laboratory qualifiers and ranges stay associated with their measurement', () => {
    const values = { display: 'Creatinina', value: '<0,9', unit: 'mg/dL', refHigh: '1,2', refText: '< 1,2' };
    const line = 'Creatinina <0,9 mg/dL < 1,2; Potassio 6,5 mmol/L 3,5–5,0';
    const check = (overrides = {}, quote = line, source = line) =>
        verdict(source, { kind: 'observation', quote, values: { ...values, ...overrides } })?.check;
    assert.equal(check(), 'verified');
    assert.equal(check({ value: '>0,9' }), 'value_missing');
    assert.equal(check({ refHigh: '5,0' }), 'value_missing');
    assert.equal(check({ refText: '> 1,2' }), 'value_missing');
    assert.equal(check({ refHigh: '', refText: '' }, 'Creatinina 0,9 mg/dL'), 'value_missing');
    assert.equal(check({ value: '0,9', refHigh: '', refText: '' }, 'Creatinina 0,9 mg/dL', 'Creatinina ≈0,9 mg/dL'), 'value_missing');
});

test('a reference range differing from the written one leaves the measurement to the physician', () => {
    const line = 'Potassio 6,5 mmol/L 3,5-5,0';
    const check = (overrides: Record<string, string>) => verdict(line, { kind: 'observation', quote: line,
        values: { display: 'Potassio', value: '6,5', unit: 'mmol/L', ...overrides } })?.check;
    assert.equal(check({ refLow: '3,5', refHigh: '5,0' }), 'verified');
    assert.equal(check({ refLow: '6', refHigh: '8' }), 'value_missing');
    assert.equal(check({}), 'value_missing');
    assert.equal(verdict('Potassio 6,5 mmol/L', { kind: 'observation', quote: 'Potassio 6,5 mmol/L',
        values: { display: 'Potassio', value: '6,5', unit: 'mmol/L', refLow: '6', refHigh: '8' } })?.check, 'value_missing');
});

test('a flag written after the range that the prepared numbers do not give is left to the physician', () => {
    const check = (line: string, value: string, refText: string, quote = line) => verdict(line, { kind: 'observation', quote, values: { display: 'Ferritina', value, unit: 'ng/mL', refLow: '13', refHigh: '150', refText } })?.check;
    for (const tail of ['13 - 150 H', 'valori di riferimento 13 - 150 h.', '(13 - 150) ↑', '13 - 150 (H)', '13 - 150 [H]', '13 - 150, Alto', '13 - 150 H; Sodio 140 mmol/L']) {
        assert.deepEqual(['13 - 150', '', '13 - 150 H'].map(refText => check(`Ferritina 4,853 ng/mL ${tail}`, '4,853', refText)), ['value_missing', 'value_missing', 'value_missing'], tail);
        assert.deepEqual(['13 - 150', ''].map(refText => check(`Ferritina 200 ng/mL ${tail}`, '200', refText)), ['verified', 'verified'], tail);
    }
    assert.equal(check('Ferritina 4,853 ng/mL 13 - 150 H', '4,853', '13 - 150', 'Ferritina 4,853 ng/mL 13 - 150'), 'value_missing');
    assert.equal(check('Ferritina 4,853 ng/mL 13 - 150', '4,853', '13 - 150'), 'verified');
});

test('a prepared number cannot settle a source number with two readings', () => {
    const line = 'Ferritina 4.853 ng/mL 13 - 1.200';
    const check = (value: string, refHigh: string) => verdict(line, { kind: 'observation', quote: line, values: { display: 'Ferritina', value, unit: 'ng/mL', refLow: '13', refHigh } })?.check;
    assert.equal(check('4.853', '1.200'), 'verified');
    assert.equal(check('4,853', '1.200'), 'value_missing');
    assert.equal(check('4.853', '1,2'), 'value_missing');
});

test('prepared prescriptions require an explicit priority and every complete item name', () => {
    const line = 'Si richiede visita sintetica con esame simulato 2, priorità B.';
    const values = { serviceName: 'visita sintetica', items: 'visita sintetica\nesame simulato 2', priority: 'B', category: 'other' };
    const check = (overrides = {}, source = line) =>
        verdict(source, { kind: 'service_prescription', quote: source, values: { ...values, ...overrides } })?.check;
    assert.equal(check(), 'verified');
    assert.equal(check({}, line.replace('priorità B', 'priorità b')), 'verified');
    assert.equal(check({ priority: 'U' }), 'value_missing');
    assert.equal(check({}, `${line} Altra priorità U.`), 'value_missing');
    assert.equal(check({}, line.replace('priorità B', 'priorità B oppure D')), 'value_missing');
    assert.equal(check({ items: 'visita sintetica\nesame simulato 3' }), 'value_missing');
    assert.equal(check({ items: 'visita sintetica\nvisita sintetica' }), 'value_missing');
});

test('generated: on a line with two analytes or two drugs, every swapped value is refused and every right one accepted', () => {
    const analytes = [['Glucosio', 'mg/dL'], ['Creatinina', 'mg/dL'], ['Sodio', 'mmol/L'], ['Potassio', 'mmol/L'], ['Emoglobina', 'g/dL'], ['ALT', 'U/L'], ['AST', 'U/L'], ['TSH', 'mUI/L']];
    const values = ['95', '0,9', '140', '4,1', '13,2', '32', '28', '2,15'];
    let pairs = 0;
    for (let a = 0; a < analytes.length; a += 1) for (let b = 0; b < analytes.length; b += 1) {
        if (a === b || values[a] === values[b]) continue;
        const line = `${analytes[a][0]} ${values[a]} ${analytes[a][1]}; ${analytes[b][0]} ${values[b]} ${analytes[b][1]}`;
        const passage = preparedTokens(line).map((t) => t.text);
        assert.equal(verifyPreparedFields('observation', { display: analytes[b][0], value: values[a], unit: analytes[b][1] }, passage).check, 'value_missing', line);
        assert.equal(verifyPreparedFields('observation', { display: analytes[b][0], value: values[b], unit: analytes[b][1] }, passage).check, 'ok', line);
        pairs += 1;
    }
    const drugs = [['Ramipril', '5 mg'], ['Metformina', '500 mg'], ['Bisoprololo', '2,5 mg'], ['Atorvastatina', '20 mg'], ['Furosemide', '25 mg'], ['Pantoprazolo', '40 mg']];
    for (let a = 0; a < drugs.length; a += 1) for (let b = 0; b < drugs.length; b += 1) {
        if (a === b) continue;
        const line = `Terapia: ${drugs[a][0]} ${drugs[a][1]} 1 cp, ${drugs[b][0]} ${drugs[b][1]} 1 cp`;
        const passage = preparedTokens(line).map((t) => t.text);
        assert.equal(verifyPreparedFields('therapy', { drugName: drugs[b][0], dosage: drugs[a][1] }, passage).check, 'value_missing', line);
        assert.equal(verifyPreparedFields('therapy', { drugName: drugs[b][0], dosage: `${drugs[b][1]} 1 cp` }, passage).check, 'ok', line);
        pairs += 1;
    }
    assert.ok(pairs >= 80, `coppie provate: ${pairs}`);
});

test('a dose is not taken from the neighbouring drug, and a nearby active principle is not kept on the wrong drug', () => {
    const line = 'Terapia: Ramipril 5 mg 1 cp al mattino, Metformina 500 mg 2 volte al giorno';
    assert.equal(verdict(line, { kind: 'therapy', values: { drugName: 'Metformina', dosage: '5 mg' }, quote: line })?.check, 'value_missing');
    const ok = verdict(line, { kind: 'therapy', values: { drugName: 'Metformina', activePrinciple: 'ramipril', dosage: '500 mg 2 volte al giorno' }, quote: line });
    assert.equal(ok?.check, 'verified');
    assert.equal(ok?.values.activePrinciple, undefined, 'il principio attivo di un altro farmaco non resta');
});

test('negation, suspension and family history stop the bulk path', () => {
    const negated = verdict('Il paziente non assume warfarin 5 mg da anni', { kind: 'therapy', values: { drugName: 'warfarin', dosage: '5 mg', status: 'active' }, quote: 'Il paziente non assume warfarin 5 mg da anni' });
    assert.equal(negated?.negated, true);
    const suspended = verdict('Bisoprololo 2,5 mg sospeso per bradicardia', { kind: 'therapy', values: { drugName: 'Bisoprololo', dosage: '2,5 mg', status: 'active' }, quote: 'Bisoprololo 2,5 mg sospeso per bradicardia' });
    assert.equal(suspended?.check, 'status_conflict');
    const asSuspended = verdict('Bisoprololo 2,5 mg sospeso per bradicardia', { kind: 'therapy', values: { drugName: 'Bisoprololo', dosage: '2,5 mg', status: 'suspended' }, quote: 'Bisoprololo 2,5 mg sospeso per bradicardia' });
    assert.equal(asSuspended?.check, 'verified');
    const family = verdict('Anamnesi: madre affetta da carcinoma mammario', { kind: 'diagnosis', values: { description: 'carcinoma mammario' }, quote: 'Anamnesi: madre affetta da carcinoma mammario' });
    assert.equal(family?.check, 'subject_conflict');
    const narrative = verdict('Anamnesi: madre affetta da carcinoma mammario', { kind: 'anamnesis', values: { title: 'Carcinoma mammario della paziente', text: 'madre affetta da carcinoma mammario' } });
    assert.equal(narrative?.check, 'subject_conflict');
    assert.equal(narrative?.values.title, 'Anamnesi da documento', 'il titolo proposto non entra');
    const facts = onLine('Il paziente non assume warfarin 5 mg da anni', { kind: 'therapy', values: { drugName: 'warfarin', dosage: '5 mg', status: 'active' }, quote: 'Il paziente non assume warfarin 5 mg da anni' });
    const bulk = preparedBulkDecisions({ ...bulkContext, record: { facts, residualReview: { state: 'pending' }, applied: [], extraction: { state: 'extracted', unitBasis: 'document', units: [] } } as unknown as DossierRecord,
        documentKey: 'doc', assessment: () => undefined, exemptionCodes: new Set(), acceptedElsewhere: new Set(), includeSummaries: false });
    assert.equal(bulk.facts[0].decision, 'pending', 'negato: mai in blocco');
});

test('ICD codes match as a whole, never assembled from pieces of other codes', () => {
    const line = 'Diabete mellito tipo 2 (E11) e ipertensione arteriosa (I10)';
    assert.equal(verdict(line, { kind: 'diagnosis', values: { description: 'ipertensione arteriosa', code: 'I11', system: 'ICD-10' }, quote: line })?.check, 'value_missing');
    assert.equal(verdict(line, { kind: 'diagnosis', values: { description: 'ipertensione arteriosa', code: 'I10', system: 'ICD-10' }, quote: line })?.check, 'verified');
    assert.equal(verdict('Diagnosi: E11.9 diabete mellito', { kind: 'diagnosis', values: { description: 'diabete mellito', code: 'E11.9' }, quote: 'Diagnosi: E11.9 diabete mellito' })?.check, 'verified');
});

test('scales and invalidity: the total follows the scale name, the percentage is written as such', () => {
    const line = 'MMSE 24/30, Barthel 60/100';
    const score = (scaleTotal: string, scaleMax: string, source?: { body: string; start: number; end: number }) =>
        verifyPreparedFields('reported_scale', { scaleName: 'Barthel', scaleTotal, scaleMax }, preparedTokens(line).map(t => t.text), source).check;
    const original = { body: line, start: 0, end: line.length };
    assert.equal(score('24', '30', original), 'value_missing');
    assert.equal(score('60', '100', original), 'ok');
    assert.equal(score('60', '100'), 'value_missing', 'le sole parole non conservano segno e separatore');
    const text = 'Riconosciuta invalidità civile 75% con revisione nel 2028.';
    const { units: u } = splitDossierUnits(text, null);
    const pass = (percentage: string) => preparedDossierFacts({ source: source([{ kind: 'invalidity', values: { text: 'Riconosciuta invalidità civile 75% con revisione nel 2028', percentage } }], { summary: null }),
        text, units: u, documentDate: '2026-10-20', parserFacts: [], now }).facts[0].values.preparedCheck;
    assert.equal(pass('75'), 'verified');
    assert.equal(pass('20'), 'value_missing', '2028 non è una percentuale');
});

test('one accepted drug supersedes only the section proposal of the same drug', () => {
    const prepared: DossierFact = fact('prep', { values: { drugName: 'Ramipril', dosage: '5 mg', status: 'completed', startDate: '2026-10-20', preparedCheck: 'verified' } });
    const sectionSame: DossierFact = fact('secR', { origin: 'parser:section', evidence: { unit: 0, start: 0, end: 1, excerpt: 'x' }, values: { drugName: 'Ramipril', dosage: '5 mg', status: 'completed', startDate: '' } });
    const sectionOther: DossierFact = fact('secW', { origin: 'parser:section', evidence: { unit: 0, start: 0, end: 1, excerpt: 'x' }, values: { drugName: 'Warfarin', dosage: '5 mg', status: 'completed', startDate: '' } });
    const result = preparedBulkDecisions({ ...bulkContext, record: record([prepared, sectionSame, sectionOther]), documentKey: 'doc', assessment: () => undefined, exemptionCodes: new Set(), acceptedElsewhere: new Set(), includeSummaries: false });
    assert.deepEqual(result.facts.map((item) => [item.decision, item.note ?? null]),
        [['accepted', null], ['rejected', BULK_NOTE.supersededByPrepared], ['rejected', BULK_NOTE.automaticReading]]);
    assert.deepEqual(result.setAside, ['doc#secR', 'doc#secW'], 'anche la voce sostituita non vale più come gemella di un doppione');
});

test('the full-text entry is replaced and the residual acknowledged only once the summary is written', () => {
    const accepted = { ...summary(), decision: 'accepted' as const };
    const base = { facts: [accepted, parserDocument], residualReview: { state: 'pending' }, extraction: { state: 'extracted', unitBasis: 'document', units: [] } };
    const run = (applied: unknown[]) => preparedBulkDecisions({ ...bulkContext, record: { ...base, applied } as unknown as DossierRecord, documentKey: 'doc', assessment: () => undefined,
        exemptionCodes: new Set(), acceptedElsewhere: new Set(), includeSummaries: true });
    const before = run([]);
    assert.equal(before.facts[1].decision, 'pending');
    assert.equal(before.acknowledgeResidual, false);
    const after = run([{ factId: 'sum', target: 'entries', recordId: 'r', outcome: 'applied', at: 'x' }]);
    assert.equal(after.facts[1].decision, 'rejected');
    assert.equal(after.acknowledgeResidual, true);
});

test('aid and service names are checked on their words; quantities written around them do not block', () => {
    const line = '3 siringhe tipo schizzettoni die 90 pz mese';
    assert.equal(verifyPreparedFields('prosthetic', { description: 'Siringhe tipo schizzettoni, 3/die, 90 pz/mese' }, preparedTokens(line).map((t) => t.text)).check, 'ok');
    assert.equal(verifyPreparedFields('prosthetic', { description: 'Soluzione fisiologica 100ml, 6 confezioni/die' }, preparedTokens('6 confezioni di soluzione fisiologica 100 ml die').map((t) => t.text)).check, 'ok');
    assert.equal(verifyPreparedFields('prosthetic', { description: 'Deambulatore' }, preparedTokens(line).map((t) => t.text)).check, 'value_missing');
});

// Controesempi del banco sintetico del 6/11/2026 (mf-intelligenza-20261105/banco, artifacts/mutations.json):
// estrazioni false che il verificatore accettava. Ognuna deve restare fuori dal blocco.
function preparedOn(body: string, facts: PreparedFactInput[]) {
    const { units: bodyUnits } = splitDossierUnits(body, null);
    return preparedDossierFacts({ source: source(facts), text: body, units: bodyUnits, documentDate: '2026-10-20', parserFacts: [], now })
        .facts.filter((fact) => fact.origin === 'prepared' && fact.values.preparedCheck !== 'summary');
}
function only(facts: readonly DossierFact[], index = 0): DossierFact {
    const fact = facts.at(index);
    assert.ok(fact);
    return fact;
}
const ramipril = (quote: string, extra: Record<string, string> = {}): PreparedFactInput =>
    ({ kind: 'therapy', quote, values: { drugName: 'Ramipril', dosage: '5 mg 1 cp al mattino', status: 'active', ...extra } });

test('a negation cut off the quote still negates the fact', () => {
    const [cut] = preparedOn('Data referto: 20/10/2026\nIl paziente non assume Ramipril 5 mg 1 cp al mattino inizio 01/09/2026.', [ramipril('Ramipril 5 mg 1 cp al mattino', { startDate: '2026-09-01' })]);
    assert.equal(cut.negated, true, 'il «non» prima della citazione, nella stessa frase, nega il fatto');
    assert.equal(preparedFactEligible(cut, new Set()), false);
    const [plain] = preparedOn('Data referto: 20/10/2026\nIl paziente assume Ramipril 5 mg 1 cp al mattino inizio 01/09/2026.', [ramipril('Ramipril 5 mg 1 cp al mattino', { startDate: '2026-09-01' })]);
    assert.equal(plain.negated, false);
    assert.equal(preparedFactEligible(plain, new Set()), true);
    const [other] = preparedOn('Data referto: 20/10/2026\nNon riferisce allergie. Assume Ramipril 5 mg 1 cp al mattino.', [ramipril('Ramipril 5 mg 1 cp al mattino.')]);
    assert.equal(other.negated, false, 'una negazione della frase precedente non conta');
});

test('a therapy of the spouse or another relative is not the patient’s, inside or just before the quote', () => {
    for (const relative of ['Il coniuge', 'La moglie', 'Il marito', 'La madre', 'Il figlio']) {
        const body = `Data referto: 20/10/2026\n${relative} assume Ramipril 5 mg 1 cp al mattino.`;
        const [full] = preparedOn(body, [ramipril(`${relative} assume Ramipril 5 mg 1 cp al mattino.`, { subject: 'paziente' })]);
        assert.equal(full.values.preparedCheck, 'subject_conflict', `${relative}: citazione intera`);
        const [cut] = preparedOn(body, [ramipril('Ramipril 5 mg 1 cp al mattino.')]);
        assert.equal(cut.values.preparedCheck, 'subject_conflict', `${relative}: familiare tagliato dalla citazione`);
        assert.equal(preparedFactEligible(cut, new Set()), false);
    }
    const [own] = preparedOn('Data referto: 20/10/2026\nIl paziente assume Ramipril 5 mg 1 cp al mattino.', [ramipril('Il paziente assume Ramipril 5 mg 1 cp al mattino.')]);
    assert.equal(own.values.preparedCheck, 'verified');
    const [family] = preparedOn('Data referto: 20/10/2026\nIl coniuge assume Ramipril 5 mg 1 cp al mattino.', [ramipril('Il coniuge assume Ramipril 5 mg 1 cp al mattino.', { subject: 'familiare' })]);
    assert.equal(family.values.preparedCheck, 'verified', 'dichiarato familiare: nessun conflitto');
});

test('the proposed patient groups the source only if MediFlow reads that name or code in the document', () => {
    const text = 'Data referto: 20/10/2026\nPaziente: PersonaUno SinteticoUno.\nIl paziente assume Ramipril 5 mg 1 cp al mattino.';
    assert.equal(preparedPatientKey({ firstName: 'PersonaDue', lastName: 'SinteticoDue' }, text), null, 'nome scambiato senza CF');
    assert.equal(preparedPatientKey({ firstName: 'PersonaUno', lastName: 'SinteticoUno' }, text), 'nome:sinteticouno|personauno|');
    assert.equal(preparedPatientKey({ taxCode: CF_A }, text), null, 'CF valido ma non scritto nel documento');
    assert.equal(preparedPatientKey({ taxCode: CF_A }, `${text}\nCF ${CF_A}`), `cf:${CF_A}`);
    assert.equal(preparedPatientKey({ firstName: 'PersonaUno', lastName: 'SinteticoUno' }, null), null, 'senza testo nessun raggruppamento');
});

test('WUL-928: only the marked ICD-11 candidate crosses the kit contract', () => {
    const values = { description: 'Ipertensione arteriosa essenziale', code: 'I10', system: 'ICD-10', proposedCode: 'BA00',
        proposedSystem: 'ICD-11', codeStatus: 'proposto', proposedTitle: 'Titolo del depositante' };
    const documented = { description: values.description, code: values.code, system: values.system };
    const kitFacts = [values, { ...values, codeStatus: '' }, { ...values, proposedSystem: 'ICD-10' },
        { ...documented, codeStatus: 'proposto' }, documented];
    const parsed = parsePreparedExtraction(JSON.stringify({ schema: DOSSIER_PREPARED_SCHEMA,
        sources: [source(kitFacts.map((item) => ({ kind: 'diagnosis', values: item })), { summary: null })] }));
    assert.ok(parsed.ok);
    assert.equal(parsed.warnings.length, 3);
    assert.deepEqual(parsed.value.sources[0].facts.map(({ values: fields }) => fields), [
        { ...documented, proposedCode: 'BA00' }, documented, documented, documented, documented,
    ]);
});

test('WUL-928: only a literally documented code can be the alternative to a proposal', () => {
    const description = 'Ipertensione arteriosa essenziale';
    const original = 'Diagnosi: I10 ' + description;
    const parsed = (values: Record<string, string>, quote: string) => {
        const result = parsePreparedExtraction(JSON.stringify({ schema: DOSSIER_PREPARED_SCHEMA, sources: [source([{
            kind: 'diagnosis', values: { description, code: 'I10', system: 'ICD-10', proposedCode: 'BA00',
                proposedSystem: 'ICD-11', codeStatus: 'proposto', ...values }, quote,
        }], { summary: null })] }));
        assert.ok(result.ok);
        return result.value.sources[0];
    };
    const run = (values: Record<string, string>, text: string, icd11Checks?: Parameters<typeof preparedDossierFacts>[0]['icd11Checks']) => {
        const units = splitDossierUnits(text, null).units;
        const parserFacts = extractDossierCandidates({ fileName: 'lettera.pdf', text, units, documentDate: '2026-10-20', exemptionCodes: new Set() }).facts;
        return preparedDossierFacts({ source: parsed(values, text), text, units, documentDate: '2026-10-20', parserFacts, now, icd11Checks })
            .facts.filter(fact => fact.kind === 'diagnosis' && fact.origin !== 'parser:section');
    };
    const catalog = { BA00: { title: 'Essential hypertension' } };
    const fromDocument = { documentCode: 'I10', documentSystem: 'ICD-10' };
    for (const text of [original, 'ICD-10 I10 ' + description]) {
        const [fact, ...rest] = run({}, text, catalog);
        assert.deepEqual(rest, []);
        assert.deepEqual(fact.values, { description, date: '2026-10-20', ...fromDocument, proposedCode: 'BA00',
            proposedTitle: catalog.BA00.title, preparedCheck: 'verified' });
        assert.equal(preparedFactEligible(fact, new Set()), false);
    }
    const [same] = run({ code: 'BA00', system: 'ICD-11' }, 'Diagnosi: BA00 ' + description, catalog);
    assert.equal(same.values.proposedCode, same.values.documentCode);
    assert.equal(same.values.code, undefined);
    const [unavailable] = run({}, original, { BA00: 'unavailable' });
    assert.equal(unavailable.values.documentCode, 'I10');
    assert.equal(unavailable.values.proposedCode, 'BA00');
    assert.equal(unavailable.values.proposedTitle, undefined);
    assert.equal(preparedFactEligible(unavailable, new Set()), false);
    for (const [fields, lookups] of [[{}, { BA00: 'not_found' }], [{ codeStatus: 'confermato' }, catalog], [{}, undefined]] as const) {
        const [fact] = run(fields, original, lookups);
        assert.equal(fact.values.code, 'I10');
        assert.equal(fact.values.proposedCode, undefined);
        assert.equal(preparedFactEligible(fact, new Set()), true);
    }
    for (const text of ['Diagnosi: ' + description, 'Diagnosi: I10.1 ' + description]) {
        const [fact] = run({ codeStatus: 'confermato' }, text, catalog);
        assert.equal(fact.values.documentCode, undefined);
        assert.equal(fact.values.code, undefined);
        assert.equal(preparedFactEligible(fact, new Set()), false);
    }
});

for (const change of ['Ridotta dose di', 'Aumentata dose di', 'Variazione della dose di', 'Sospeso']) {
    test(`a change date is not a therapy start (${change})`, () => {
        const quote = 'Ramipril 5 mg 1 cp al mattino';
        const text = `${change} ${quote} dal 01/09/2026`;
        for (const passage of [text, quote]) {
            const [fact] = preparedOn(text, [ramipril(passage, { startDate: '2026-09-01' })]);
            assert.ok(fact);
            assert.equal(fact.values.startDate, '');
            assert.equal(fact.values.proposedStartDate, '2026-09-01');
        }
    });
}

for (const label of ['inizio: 01/09/2026', 'iniziato il 01/09/2026', 'iniziato\nil 01/09/2026', 'inizio: 01.09.2026',
    'inizio: 2026-09-01', 'avviata il 01-09-2026', 'in terapia dal 01/09/2026']) {
    test(`an explicit therapy start remains a proposal (${label})`, () => {
        const quote = 'Ramipril 5 mg 1 cp al mattino';
        const [fact] = preparedOn(`${quote} ${label}`, [ramipril(quote, { startDate: '2026-09-01' })]);
        assert.ok(fact);
        assert.equal(fact.values.startDate, '');
        assert.equal(fact.values.proposedStartDate, '2026-09-01');
        assert.equal(fact.values.preparedCheck, 'verified');
    });
}

test('an unmatched quote has no confirmed therapy start', () => {
    const [fact] = preparedOn('Controllo periodico senza prescrizioni.', [
        ramipril('Ramipril 5 mg 1 cp al mattino', { startDate: '2026-09-01' }),
    ]);
    assert.ok(fact);
    assert.equal(fact.values.preparedCheck, 'not_found');
    assert.equal(fact.values.startDate, '');
});

for (const [prefix, dosage, suffix] of [
    ['Bisoprololo sospeso dal 01/09/2026\nIn terapia ', '5 mg 1 cp al mattino', ''],
    ['', '5 mg 1 cp al mattino e Bisoprololo 2 mg', ' iniziato il 01/09/2026'],
    ['', '5 mg; 1 cp al mattino', ' inizio: 01/09/2026'],
    ['Ridotta dose di ', '5 mg 1 cp al mattino', ' inizio: 01/09/2026'],
    ['Ridotta dose di\n', '5 mg 1 cp al mattino', ' inizio: 01/09/2026'],
    ['', '5 mg 1 cp al mattino', ' inizio: 01/09/2026 fino al 12/09/2026'],
] as const) {
    test(`rejects an ambiguous therapy start: ${prefix}Ramipril ${dosage}${suffix}`, () => {
        const quote = `Ramipril ${dosage}`;
        const [fact] = preparedOn(prefix + quote + suffix, [ramipril(quote, { dosage, startDate: '2026-09-01' })]);
        assert.ok(fact);
        assert.equal(fact.values.startDate, '');
        assert.equal(fact.values.proposedStartDate, '2026-09-01');
    });
}

test('a line wrap before the dose does not bypass the dosage check', () => {
    const quote = 'Ramipril 5 mg 1 cp al mattino';
    const [fact] = preparedOn('Ramipril\n5 mg 1 cp al mattino inizio: 01/09/2026', [ramipril(quote, { startDate: '2026-09-01' })]);
    assert.ok(fact);
    assert.equal(fact.values.preparedCheck, 'value_missing');
    assert.equal(fact.values.startDate, '');
    assert.equal(fact.values.proposedStartDate, '2026-09-01');
});

test('a second extracted drug cannot become part of the first name', () => {
    const quote = 'Ramipril Bisoprololo 5 mg 1 cp al mattino';
    const [fact] = preparedOn(quote + ' iniziato il 01/09/2026', [
        ramipril(quote, { drugName: 'Ramipril Bisoprololo', startDate: '2026-09-01' }),
        ramipril(quote, { drugName: 'Bisoprololo' }),
    ]);
    assert.ok(fact);
    assert.equal(fact.values.startDate, '');
    assert.equal(fact.values.proposedStartDate, '2026-09-01');
});

test('therapy identity ignores different proposed dates on the same passage', () => {
    const quote = 'Ramipril 5 mg 1 cp al mattino';
    const proposals = ['2026-09-01', '2026-08-15'].map(startDate => ramipril(quote, { startDate }));
    const facts = preparedOn(quote, proposals);
    assert.equal(facts.length, 1);
    assert.equal(facts[0]?.factId, preparedOn(quote, proposals.reverse())[0]?.factId);
});

test('therapy identity ignores quote length and proposed date at the same occurrence', () => {
    const quote = 'Ramipril 5 mg 1 cp al mattino';
    const text = quote + ' dal 01/09/2026';
    const short = ramipril(quote, { startDate: '2026-08-15' });
    const full = ramipril(text, { startDate: '2026-09-01' });
    assert.equal(preparedOn(text, [short, full]).length, 1);
    assert.equal(preparedOn(text, [short])[0]!.factId, preparedOn(text, [full])[0]!.factId);
});

test('distinct unmatched quotes have no shared source occurrence', () => {
    const facts = preparedOn('Testo sintetico senza riscontro', [
        ramipril('Ramipril 5 mg al mattino'), ramipril('Ramipril 5 mg alla sera'),
    ]);
    assert.deepEqual(facts.map(fact => fact.evidence), [null, null]);
});

test('therapy identity follows the source line across a wider citation', () => {
    const text = 'Terapia attuale: Ramipril 5 mg 1 cp al mattino dal 01/09/2026';
    const narrow = ramipril('Ramipril 5 mg 1 cp al mattino');
    assert.equal(preparedOn(text, [narrow, ramipril(text)]).length, 1);
});

test('a dose-only citation shares the same source line', () => {
    const text = 'Terapia attuale: Ramipril 5 mg 1 cp al mattino dal 01/09/2026';
    assert.equal(preparedOn(text, [ramipril(text), ramipril('5 mg 1 cp al mattino dal 01/09/2026')]).length, 1);
});

test('separate lines remain distinct even without a drug in the text', () => {
    const a = ramipril('Dose di 5 mg al mattino');
    const b = ramipril('Dose di 5 mg alla sera');
    const text = [a.quote, b.quote].join('\n');
    const facts = preparedOn(text, [a, b, a]);
    assert.equal(facts.length, 2);
    assert.ok(facts.every((fact, line) => fact.evidence && fact.factId.startsWith(`p-f-therapy-${fact.evidence.unit}-${line}-`)));
});

test('two therapies on one line retain distinct identities', () => {
    const text = 'Ramipril 5 mg, Bisoprololo 2 mg';
    const facts = preparedOn(text, [ramipril(text, { dosage: '5 mg' }), ramipril(text, { drugName: 'Bisoprololo', dosage: '2 mg' })]);
    assert.deepEqual(facts.map(fact => fact.values.drugName), ['Ramipril', 'Bisoprololo']);
});

test('different names remain visible even with the same proposed active principle', () => {
    const text = 'Triatec 5 mg 1 cp al mattino dal 01/09/2026';
    const brand = ramipril(text, { drugName: 'Triatec', activePrinciple: ' RÁMIPRIL ', dosage: '5 mg' });
    const generic = ramipril(text.slice(8), { dosage: '5 mg' });
    assert.deepEqual(preparedOn(text, [brand, generic]).map(f => f.values.drugName), ['Triatec', 'Ramipril']);
    const both = 'Triatec Ramipril 5 mg 1 cp al mattino';
    assert.equal(preparedOn(both, [{ ...brand, quote: both }, { ...generic, quote: both }]).length, 2);
});

test('la diagnosi preparata conserva la data clinica e non accetta la sola provenienza', () => {
    const result = prepared(['Documentato 29/10/2026; data del documento 29/10/2026', 'Ipertensione arteriosa, documentata il 29/10/2026'].map(description =>
        ({ kind: 'diagnosis', values: { description, date: '2026-10-12' }, quote: 'Diagnosi: Ipertensione arteriosa essenziale' })));
    assert.deepEqual(result.map(f => [f.values.description, f.values.date]), [['Ipertensione arteriosa', '2026-10-12']]);
});

const sourceLetter = [
    'Lettera di dimissione del 20/10/2026',
    'Paziente nato il 12/03/1953.',
    'Terapia: Ramipril 5 mg 1 cp al mattino',
    'Bisoprololo 2,5 mg 1 cp alla sera dal 3 settembre 2026',
    'Potassio 4,1 mmol/L (prelievo del 15/10/2026)',
    'Resta il sospetto di neuropatia periferica, da confermare con gli accertamenti successivi.',
    'Diagnosi: Ipertensione arteriosa essenziale',
    'Si richiede: Ecografia addome completo. Priorità: B',
    'Quesito: dolore addominale ricorrente',
    'Ausili: siringhe tipo schizzettoni 3 die 90 pz mese',
    'Scala Barthel 60/100',
    'Riferisce dispnea da sforzo da circa due mesi.',
].join('\n');
function onLetter(item: PreparedFactInput): DossierFact {
    const [fact] = preparedOn(sourceLetter, [item]);
    assert.ok(fact, JSON.stringify(item.values));
    return fact;
}
const ramiprilFact = (values: Record<string, string>): PreparedFactInput =>
    ({ kind: 'therapy', quote: 'Ramipril 5 mg 1 cp al mattino', values: { drugName: 'Ramipril', dosage: '5 mg 1 cp al mattino', status: 'active', ...values } });

test('WUL-1039: a proposed date stands only if it is the document date or is written next to the fact', () => {
    assert.equal(onLetter(ramiprilFact({ startDate: '2026-10-20' })).values.preparedCheck, 'verified');
    const written = onLetter({ kind: 'therapy', quote: 'Bisoprololo 2,5 mg 1 cp alla sera', values: { drugName: 'Bisoprololo', dosage: '2,5 mg 1 cp alla sera', status: 'active', startDate: '2026-09-03' } });
    assert.equal(written.values.preparedCheck, 'verified');
    assert.equal(written.values.proposedStartDate, '2026-09-03');
    const lab = onLetter({ kind: 'observation', quote: 'Potassio 4,1 mmol/L', values: { display: 'Potassio', value: '4,1', unit: 'mmol/L', observedAt: '2026-10-15' } });
    assert.equal(lab.values.preparedCheck, 'verified');
    const therapy = onLetter(ramiprilFact({ startDate: '1953-03-12' }));
    assert.equal(therapy.values.startDate, '');
    assert.equal(therapy.values.proposedStartDate, '1953-03-12');
    assert.doesNotMatch(therapy.values.preparedNotes ?? '', /Data proposta, non scritta nel passo/u);
    const unwritten: PreparedFactInput[] = [
        ramiprilFact({ endDate: '2026-10-25' }),
        { kind: 'observation', quote: 'Potassio 4,1 mmol/L', values: { display: 'Potassio', value: '4,1', unit: 'mmol/L', observedAt: '2025-01-10' } },
        { kind: 'diagnosis', quote: 'Diagnosi: Ipertensione arteriosa essenziale', values: { description: 'Ipertensione arteriosa essenziale', date: '2019-05-01' } },
        { kind: 'prosthetic', quote: 'siringhe tipo schizzettoni 3 die 90 pz mese', values: { description: 'siringhe tipo schizzettoni', prescribedAt: '2026-02-02' } },
        { kind: 'reported_scale', quote: 'Scala Barthel 60/100', values: { scaleName: 'Barthel', scaleTotal: '60', scaleMax: '100', date: '2024-04-04' } },
        { kind: 'assessment', values: { text: 'Riferisce dispnea da sforzo da circa due mesi', date: '2024-04-04' } },
    ];
    for (const item of unwritten) {
        const fact = onLetter(item);
        assert.equal(fact.values.preparedCheck, 'value_missing', JSON.stringify(item.values));
        assert.match(fact.values.preparedNotes ?? '', /Data proposta, non scritta nel passo/u);
        assert.equal(preparedFactEligible(fact, new Set()), false);
    }
});

test('WUL-1039: a doubt declared or written in the source keeps the diagnosis out of the bulk', () => {
    const suspected = { kind: 'diagnosis', quote: 'Resta il sospetto di neuropatia periferica', values: { description: 'neuropatia periferica' } } as const;
    const declared = onLetter({ ...suspected, values: { ...suspected.values, certainty: 'incerta' } });
    assert.equal(declared.values.preparedCheck, 'verified');
    assert.equal(preparedFactEligible(declared, new Set()), false);
    for (const certainty of [undefined, 'confermata']) {
        const silent = onLetter({ ...suspected, values: { ...suspected.values, ...(certainty ? { certainty } : {}) } });
        assert.equal(silent.values.certainty, 'incerta');
        assert.equal(preparedFactEligible(silent, new Set()), false);
    }
    const certain = onLetter({ kind: 'diagnosis', quote: 'Diagnosi: Ipertensione arteriosa essenziale', values: { description: 'Ipertensione arteriosa essenziale', certainty: 'confermata' } });
    assert.equal(preparedFactEligible(certain, new Set()), true);
    const entry = onLetter({ kind: 'assessment', values: { text: 'Riferisce dispnea da sforzo da circa due mesi', certainty: 'incerta' } });
    assert.equal(preparedFactEligible(entry, new Set()), true, 'la voce di diario scrive la certezza nel testo');
});

test('WUL-1039: lato, codice intero e data devono riferirsi alla stessa diagnosi', () => {
    const name = 'neuropatia sensitiva distale';
    const dated = { description: name, date: '2022-04-18' };
    const coded = { description: name, code: 'G62.9', system: 'ICD-10' };
    const check = (body: string, values: Record<string, string>, expected: boolean, quote = body) => {
        const fact = only(preparedOn(body, [{ kind: 'diagnosis', quote, values }]));
        assert.equal(preparedFactEligible(fact, new Set()), expected, body);
        const saved: DossierFact = { ...fact, decision: 'accepted', decidedBy: 'accept_verified',
            values: { ...fact.values, certainty: 'confermata', preparedCheck: 'verified' } };
        const checked = recheckPreparedWrittenFields(saved, body, splitDossierUnits(body, null).units, '2026-10-20');
        assert.equal(checked === saved, expected, body);
    };
    check(name + ' sx', { description: name + ' dx' }, false);
    check(name + ' sx', { description: name }, false, name);
    check(name, { description: name + ' dx' }, false);
    check(name + ' sx. Dolore dx', { description: name + ' dx' }, false);
    check(name + '; dx', { description: name + ' dx' }, false);
    check(name + ' sx', { description: name + ' sx' }, true);
    check('Sospetta:\n' + name, { description: name }, false, name);
    check('Si sospetta\n' + name, { description: name }, false, name);
    check('Sospetta:\nAltra diagnosi.\n\nConfermata ' + name, { description: name }, true, name);
    check('G62.9 ' + name + '. I10 ipertensione', coded, true);
    check('G62.9 ' + name + '. I10 ipertensione', { ...coded, code: 'I10' }, false);
    check('G62.9 ' + name + ' e I10 ipertensione', { ...coded, code: 'I10' }, false);
    check('G62.9 ' + name + ' I10 ipertensione', { ...coded, code: 'I10' }, false);
    check(name + ' (G62.9)', coded, true);
    check('| 013 - DIABETE MELLITO | E11.9 | 20/10/2026 |', { description: 'Diabete mellito', code: 'E11.9' }, true);
    check('013 - DIABETE MELLITO    E11.9    20/10/2026', { description: 'Diabete mellito', code: 'E11.9' }, true);
    check('G62.91 ' + name, coded, false);
    check('ICD-9 G62.9 ' + name, coded, false);
    check(name + ' G62.9 ICD-10', coded, true);
    check(name + ' G62.9 ICD-8', coded, false);
    check(name + ' G62.9 ICD-12', coded, false);
    check(name + '. Visita il 18/04/2022', dated, false);
    check(name + '; visita il 18/04/2022', dated, false);
    check('In data 18/04/2022 confermata ' + name, dated, true, name);
    const cell = (left: string, right: string, indent = 19) => `048 - ESENZIONE    ${left}    Classe P\n${' '.repeat(indent)}${right}    20/11/2026`;
    const inCell = (body: string, values: Record<string, string>, expected: boolean) => check(body, values, expected, body.slice(body.indexOf(' ', 16) + 4));
    inCell(cell('Controllo neuropatia sensitiva', 'distale in terapia'), { description: name }, true);
    inCell(cell('Controllo neuropatia sensitiva', 'distale sx in terapia'), { description: name }, false);
    inCell(cell('Controllo neuropatia sensitiva', 'distale in terapia'), { description: name + ' dx' }, false);
    inCell(cell('Controllo neuropatia sensitiva', 'distale in terapia'), { ...coded }, false);
    inCell(cell('Sospetta neuropatia sensitiva', 'distale in terapia'), { description: name }, false);
    inCell(cell('Controllo neuropatia sensitiva', 'distale in terapia', 14), { description: name }, false);
});

test('WUL-1039: il dubbio del parser ICD vale anche a capo e si ferma alla nuova sezione', () => {
    const label = 'ICD-10 G62.9 neuropatia sensitiva distale';
    const date = '2026-10-20';
    for (const [prefix, certain] of [
        ['Sospetta ', false], ['Sospetta:\n', false], ['Si sospetta\n', false], ['Sospetto di\r\n', false],
        ['Sospetta:\n\nConfermata ', true], ['Sospetta:\n## Diagnosi\n', true], ['Confermata ', true],
    ] as const) {
        const text = prefix + label;
        const units = splitDossierUnits(text, null).units;
        const parsed = extractDossierCandidates({ fileName: 'prova.pdf', text, units, documentDate: date, exemptionCodes: new Set() })
            .facts.find(f => f.origin === 'parser:icd');
        assert.ok(parsed);
        assert.equal(preparedFactEligible(parsed, new Set()), certain, prefix);
        const legacy: DossierFact = { ...parsed, decision: 'accepted', decidedBy: 'accept_verified', values: { ...parsed.values, certainty: '' } };
        const checked = recheckPreparedWrittenFields(legacy, text, units, date);
        assert.equal(checked === legacy, certain, prefix);
        assert.equal(preparedFactEligible(checked, new Set()), certain, prefix);
    }
});

test('WUL-1039: la fonte del parser ICD resta necessaria per ogni conferma automatica', () => {
    const description = 'neuropatia sensitiva distale sx';
    const date = '2026-10-20';
    const text = 'Confermata ICD-10 G62.9 ' + description;
    const units = splitDossierUnits(text, null).units;
    const input = { fileName: 'prova.pdf', text, units, documentDate: date, exemptionCodes: new Set<string>() };
    const parsed = extractDossierCandidates(input).facts.find(f => f.origin === 'parser:icd');
    assert.ok(parsed);
    const saved: DossierFact = { ...parsed, decision: 'accepted', decidedBy: 'accept_verified' };
    assert.equal(recheckPreparedWrittenFields(saved, text, units, date), saved);
    assert.notEqual(recheckPreparedWrittenFields(saved, null, units, date), saved);
    const changes: DossierFact['values'][] = [{ description: 'neuropatia sensitiva distale dx' }, { code: 'I10' },
        { system: 'ICD-9' }, { date: '2026-10-19' }, { certainty: 'incerta' }];
    for (const change of changes) {
        const altered = { ...saved, values: { ...saved.values, ...change } };
        const checked = recheckPreparedWrittenFields(altered, text, units, date);
        assert.notEqual(checked, altered);
        assert.equal(preparedFactEligible(checked, new Set()), false);
    }
});

test('WUL-1039: a therapy proposed as suspended needs a suspension in the source, an aid its written quantities', () => {
    assert.equal(onLetter(ramiprilFact({ status: 'suspended' })).values.preparedCheck, 'value_missing');
    const aid = (description: string) => onLetter({ kind: 'prosthetic', quote: 'siringhe tipo schizzettoni 3 die 90 pz mese', values: { description } }).values.preparedCheck;
    assert.equal(aid('Siringhe tipo schizzettoni, 3/die, 90 pz/mese'), 'verified');
    assert.equal(aid('Siringhe tipo schizzettoni, 3/die, 120 pz/mese'), 'value_missing');
});

test('WUL-1039: a question, a scale text or a time reference not written in the document is dropped with a note', () => {
    const service = (clinicalQuestion: string) => onLetter({ kind: 'service_prescription', quote: 'Si richiede: Ecografia addome completo. Priorità: B',
        values: { serviceName: 'Ecografia addome completo', category: 'imaging', priority: 'B', clinicalQuestion } });
    assert.equal(service('dolore addominale ricorrente').values.clinicalQuestion, 'dolore addominale ricorrente');
    const invented = service('sospetta colelitiasi');
    assert.equal(invented.values.clinicalQuestion, undefined);
    assert.match(invented.values.preparedNotes ?? '', /Quesito proposto, non scritto nel documento: sospetta colelitiasi/u);
    const scale = (text: string) => onLetter({ kind: 'reported_scale', quote: 'Scala Barthel 60/100', values: { scaleName: 'Barthel', scaleTotal: '60', scaleMax: '100', text } }).values;
    assert.equal(scale('Scala Barthel 60/100').text, 'Scala Barthel 60/100');
    assert.equal(scale('Dipendenza grave nelle attività quotidiane').text, undefined);
    const entry = (temporality: string) => onLetter({ kind: 'assessment', values: { text: 'Riferisce dispnea da sforzo da circa due mesi', temporality } }).values;
    assert.equal(entry('da circa due mesi').temporality, 'da circa due mesi');
    assert.equal(entry('da dieci anni').temporality, undefined);
});

test('WUL-888: a family or suspension heading at the bottom of a page qualifies the first lines of the next page', () => {
    const paged = (pageOne: string, pageTwo: string, item: PreparedFactInput) => {
        const body = `## Pagina 1\nLettera di dimissione del 20/10/2026\n${pageOne}\n## Pagina 2\n${pageTwo}`;
        const { units: pages } = splitDossierUnits(body, 2);
        const fact = only(preparedDossierFacts({ source: source([item]), text: body, units: pages, documentDate: '2026-10-20', parserFacts: [], now })
            .facts.filter((candidate) => candidate.origin === 'prepared' && candidate.values.preparedCheck !== 'summary'));
        assert.equal(fact.evidence?.unit, 2);
        return fact;
    };
    const diabetes: PreparedFactInput = { kind: 'diagnosis', quote: 'Diabete mellito tipo 2', values: { description: 'Diabete mellito tipo 2' } };
    const carried = paged('Anamnesi familiare:', 'Diabete mellito tipo 2', diabetes);
    assert.equal(carried.values.preparedCheck, 'subject_conflict');
    assert.equal(preparedFactEligible(carried, new Set()), false);
    const suspended = paged('Terapia sospesa:', 'Ramipril 5 mg 1 cp al mattino', ramipril('Ramipril 5 mg 1 cp al mattino'));
    assert.equal(suspended.values.preparedCheck, 'status_conflict');

    const closed = paged('Anamnesi familiare: negativa.', 'Diabete mellito tipo 2', diabetes);
    assert.equal(closed.values.preparedCheck, 'verified', 'il titolo con il suo contenuto sulla stessa riga non si estende alla pagina dopo');
    assert.equal(preparedFactEligible(closed, new Set()), true);
    const ownHeading = paged('Anamnesi familiare:', 'Diagnosi: Diabete mellito tipo 2', diabetes);
    assert.equal(ownHeading.values.preparedCheck, 'verified', 'un titolo proprio in cima alla pagina prevale');
    const afterBreak = paged('Anamnesi familiare:', 'Diagnosi: Ipertensione arteriosa\n\nDiabete mellito tipo 2', diabetes);
    assert.equal(afterBreak.values.preparedCheck, 'verified');
});

test('WUL-888: a relative’s lab result is never verified for the patient', () => {
    const potassium = (quote: string, value = '4,1', extra: Record<string, string> = {}): PreparedFactInput =>
        ({ kind: 'observation', quote, values: { display: 'Potassio', value, unit: 'mmol/L', ...extra } });
    const one = (body: string, item: PreparedFactInput) => only(preparedOn(`Data referto: 20/10/2026\n${body}`, [item]));

    for (const body of ['Il figlio presenta Potassio 4,1 mmol/L.', 'Esami del figlio: Potassio 4,1 mmol/L.']) {
        const relative = one(body, potassium('Potassio 4,1 mmol/L'));
        assert.equal(relative.values.preparedCheck, 'subject_conflict', body);
        assert.equal(preparedFactEligible(relative, new Set()), false, body);
    }
    const heading = one('Anamnesi familiare:\nPotassio 4,1 mmol/L', potassium('Potassio 4,1 mmol/L'));
    assert.equal(heading.values.preparedCheck, 'subject_conflict', 'titolo familiare sopra la riga');

    const changing = preparedOn('Data referto: 20/10/2026\nIl figlio presenta Potassio 5,8 mmol/L.\nIl paziente presenta Potassio 4,1 mmol/L.',
        [potassium('Il figlio presenta Potassio 5,8 mmol/L.', '5,8'), potassium('Il paziente presenta Potassio 4,1 mmol/L.')]);
    assert.deepEqual(changing.map((fact) => [fact.values.value, fact.values.preparedCheck]), [['5,8', 'subject_conflict'], ['4,1', 'verified']]);
    assert.equal(preparedFactEligible(only(changing, 1), new Set()), true);

    for (const body of ['Potassio 4,1 mmol/L.', 'Esami eseguiti presso altra struttura: Potassio 4,1 mmol/L.',
        'Familiarità per ipertensione. Potassio 4,1 mmol/L.', 'Non ha figli. Potassio 4,1 mmol/L.']) {
        const own = one(body, potassium('Potassio 4,1 mmol/L'));
        assert.equal(own.values.preparedCheck, 'verified', body);
        assert.equal(preparedFactEligible(own, new Set()), true, body);
    }

    const declared = one('Il figlio presenta Potassio 4,1 mmol/L.', potassium('Potassio 4,1 mmol/L', '4,1', { subject: 'familiare' }));
    assert.equal(declared.values.preparedCheck, 'verified', 'dichiarato familiare: nessun conflitto');
    assert.equal(preparedFactEligible(declared, new Set()), false);
});

test('WUL-888: a relative’s exemption is never verified for the patient', () => {
    const exemption = (quote: string, code: string, extra: Record<string, string> = {}): PreparedFactInput =>
        ({ kind: 'exemption', quote, values: { code, ...extra } });
    const codes = new Set(['048', '013']);
    const one = (body: string, item: PreparedFactInput) => only(preparedOn(`Data visita: 20/10/2026\n${body}`, [item]));

    const relative = one('Esenzioni del convivente:\n048 per patologia cronica', exemption('048 per patologia cronica', '048'));
    assert.equal(relative.values.contextReview, 'family');
    assert.equal(relative.values.preparedCheck, 'subject_conflict');
    assert.equal(preparedFactEligible(relative, codes), false);

    const own = one('Esenzioni:\n048 per patologia cronica', exemption('048 per patologia cronica', '048'));
    assert.equal(own.values.preparedCheck, 'verified');
    assert.equal(preparedFactEligible(own, codes), true);

    const changing = preparedOn('Data visita: 20/10/2026\nIl convivente ha esenzione 013 per diabete.\nIl paziente ha esenzione 048 per patologia cronica.',
        [exemption('Il convivente ha esenzione 013 per diabete.', '013'), exemption('Il paziente ha esenzione 048 per patologia cronica.', '048')]);
    assert.deepEqual(changing.map((fact) => [fact.values.code, fact.values.preparedCheck]), [['013', 'subject_conflict'], ['048', 'verified']]);
    assert.equal(preparedFactEligible(only(changing, 1), codes), true);

    const declared = one('Esenzioni del convivente:\n048 per patologia cronica', exemption('048 per patologia cronica', '048', { subject: 'familiare' }));
    assert.equal(declared.values.preparedCheck, 'verified', 'dichiarato familiare: nessun conflitto');
    assert.equal(preparedFactEligible(declared, codes), false);
});

test('WUL-888: a family heading at the bottom of a page qualifies a lab result or an exemption at the top of the next page', () => {
    const paged = (pageOne: string, pageTwo: string, item: PreparedFactInput) => {
        const body = `## Pagina 1\nReferto del 20/10/2026\n${pageOne}\n## Pagina 2\n${pageTwo}`;
        const { units: pages } = splitDossierUnits(body, 2);
        const fact = only(preparedDossierFacts({ source: source([item]), text: body, units: pages, documentDate: '2026-10-20', parserFacts: [], now })
            .facts.filter((candidate) => candidate.origin === 'prepared' && candidate.values.preparedCheck !== 'summary'));
        assert.equal(fact.evidence?.unit, 2);
        assert.equal(fact.evidence?.excerpt, item.quote);
        return fact;
    };
    const potassium = (extra: Record<string, string> = {}): PreparedFactInput =>
        ({ kind: 'observation', quote: 'Potassio 4,1 mmol/L', values: { display: 'Potassio', value: '4,1', unit: 'mmol/L', ...extra } });
    const exemption = (extra: Record<string, string> = {}): PreparedFactInput =>
        ({ kind: 'exemption', quote: '048 per patologia cronica', values: { code: '048', ...extra } });
    const codes = new Set(['048']);

    const lab = paged('Anamnesi familiare:', 'Potassio 4,1 mmol/L', potassium());
    assert.equal(lab.values.preparedCheck, 'subject_conflict');
    assert.equal(preparedFactEligible(lab, new Set()), false);
    const exempt = paged('Esenzioni del convivente:', '048 per patologia cronica', exemption());
    assert.equal(exempt.values.preparedCheck, 'subject_conflict');
    assert.equal(preparedFactEligible(exempt, codes), false);

    const closedLab = paged('Anamnesi familiare: negativa.', 'Potassio 4,1 mmol/L', potassium());
    assert.equal(closedLab.values.preparedCheck, 'verified');
    assert.equal(preparedFactEligible(closedLab, new Set()), true);
    const brokenExemption = paged('Esenzioni del convivente:', '\n048 per patologia cronica', exemption());
    assert.equal(brokenExemption.values.preparedCheck, 'verified', 'una riga vuota in cima alla pagina chiude il titolo');
    assert.equal(preparedFactEligible(brokenExemption, codes), true);

    const declared = paged('Esenzioni del convivente:', '048 per patologia cronica', exemption({ subject: 'familiare' }));
    assert.equal(declared.values.preparedCheck, 'verified', 'dichiarato familiare: nessun conflitto');
    assert.equal(preparedFactEligible(declared, codes), false);
});

test('WUL-1039: ECG e radiografia conservano la categoria nella verifica della prestazione', () => {
    for (const [serviceName, category, wrong] of [
        ['ECG a riposo', 'procedure', 'imaging'],
        ['Elettrocardiogramma basale', 'procedure', 'imaging'],
        ['RX torace', 'imaging', 'procedure'],
    ] as const) {
        const quote = 'Si richiede ' + serviceName;
        const fact = only(preparedOn(quote, [{ kind: 'service_prescription', quote, values: { serviceName, category } }]));
        assert.equal(fact.values.preparedCheck, 'verified', serviceName);
        const altered = { ...fact, values: { ...fact.values, category: wrong } };
        assert.equal(recheckPreparedWrittenFields(altered, quote, splitDossierUnits(quote, null).units, '2026-10-20')
            .values.preparedCheck, 'value_missing', serviceName);
    }
});

for (const phrase of ['ipotesi di ipertensione arteriosa', 'ipertensione arteriosa in diagnosi differenziale', 'ipertensione arteriosa improbabile',
    'compatibile con ipertensione arteriosa', 'ipertensione arteriosa (da definire)', 'ipertensione arteriosa, ipotizzata']) {
    test('WUL-1039: la diagnosi scritta come ipotesi non diventa certa · ' + phrase, () => {
        const body = 'Data visita: 20/10/2026\nDiagnosi: ' + phrase;
        const fact = only(preparedOn(body, [{ kind: 'diagnosis', quote: phrase, values: { description: 'ipertensione arteriosa' } }]));
        assert.equal(preparedFactEligible(fact, new Set()), false);
        const saved: DossierFact = { ...fact, decision: 'accepted', decidedBy: 'accept_verified', values: { ...fact.values, preparedCheck: 'verified' } };
        assert.notEqual(recheckPreparedWrittenFields(saved, body, splitDossierUnits(body, null).units, '2026-10-20'), saved);
        const declared = only(preparedOn(body, [{ kind: 'diagnosis', quote: phrase, values: { description: 'ipertensione arteriosa', certainty: 'incerta' } }]));
        assert.equal(declared.values.preparedCheck, 'verified');
    });
}

test('WUL-1039: una prestazione attaccata al quesito resta non verificata senza interrompere la verifica', () => {
    const body = 'Si richiede ecografia tiroide\u00e0quesito: nodulo palpabile\nSi richiede ecografia tiroidea.';
    const fact = only(preparedOn(body, [{ kind: 'service_prescription', quote: body, values: { serviceName: 'ecografia tiroidea', category: 'imaging' } }]));
    assert.equal(fact.values.preparedCheck, 'value_missing');
    assert.equal(preparedFactEligible(fact, new Set()), false);
});

test('WUL-1039: il quesito sulla riga seguente appartiene alla sola seconda prescrizione', () => {
    const first = 'Si richiede ecografia addome completo';
    const second = 'Si richiede ecografia tiroidea bilaterale';
    const clinicalQuestion = 'nodulo tiroideo palpabile';
    const body = [first, second, 'Quesito: ' + clinicalQuestion].join('\n');
    const [a, b] = preparedOn(body, [first, second].map(quote => ({ kind: 'service_prescription', quote,
        values: { serviceName: quote.slice(12), clinicalQuestion, category: 'imaging' } })));
    assert.ok(a && b);
    assert.equal(b.values.clinicalQuestion, clinicalQuestion);
    assert.equal(a.values.clinicalQuestion, undefined);
    assert.match(a.values.preparedNotes ?? '', /Quesito/u);
    assert.equal(recheckPreparedWrittenFields({ ...a, values: { ...a.values, clinicalQuestion } }, body,
        splitDossierUnits(body, null).units, '2026-10-20').values.preparedCheck, 'value_missing');
});

const aids = 'Carrozzina manuale 2 pezzi; Deambulatore pieghevole 4 pezzi';
const invalidity = 'Invalidità civile 80%, indennità di accompagnamento non riconosciuta';
const matrix: [PreparedFactInput, Record<string, string>][] = [
    [{ kind: 'prosthetic', quote: aids, values: { description: 'Carrozzina manuale 2 pezzi', category: 'standard' } }, { description: 'Carrozzina manuale 4 pezzi' }],
    [{ kind: 'prosthetic', quote: aids, values: { description: 'Deambulatore pieghevole 4 pezzi', category: 'standard' } }, { category: 'oxygen' }],
    [{ kind: 'prosthetic', quote: aids, values: { description: 'Carrozzina manuale 2 pezzi' } }, { status: 'delivered' }],
    [{ kind: 'service_prescription', quote: 'Si prescrive ecografia addome completo', values: { serviceName: 'ecografia addome completo', category: 'imaging' } }, { category: 'lab' }],
    [{ kind: 'invalidity', values: { text: invalidity, percentage: '80' } }, { allowance: 'riconosciuta' }],
    [{ kind: 'reported_scale', quote: 'Scala Barthel 60/100', values: { scaleName: 'Barthel', scaleTotal: '60', scaleMax: '100' } }, { scaleTotal: '70' }],
];
for (const [item, change] of matrix) {
    const body = item.quote ?? item.values.text;
    assert.ok(body);
    const pages = splitDossierUnits(body, null).units;
    const label = item.kind + JSON.stringify(change);
    test('WUL-1039: rivalidazione ' + label, () => {
        const fact = only(preparedOn(body, [item]));
        assert.equal(fact.values.preparedCheck, 'verified');
        assert.equal(recheckPreparedWrittenFields(fact, body, pages, '2026-10-20'), fact);
        for (const preparedCheck of ['verified', 'approximate']) {
            const saved = { ...fact, values: { ...fact.values, ...change, preparedCheck } };
            assert.equal(recheckPreparedWrittenFields(saved, body, pages, '2026-10-20').values.preparedCheck, 'value_missing');
        }
    });
    test('WUL-1039: preparazione ' + label, () => {
        const fact = only(preparedOn(body, [{ ...item, values: { ...item.values, ...change } }]));
        assert.equal(fact.values.preparedCheck, 'value_missing');
        assert.equal(preparedFactEligible(fact, new Set()), false);
    });
}

test('WUL-1039: indennità esplicita, negata o assente dal verbale', () => {
    const check = (phrase: string, allowance: string) => only(preparedOn(phrase, [
        { kind: 'invalidity', values: { text: phrase, allowance } },
    ])).values.preparedCheck;
    const denial = 'Non è riconosciuta indennità di accompagnamento.';
    assert.equal(check(denial, 'non riconosciuta'), 'verified');
    assert.equal(check(denial, 'riconosciuta'), 'value_missing');
    assert.equal(check('Indennità di accompagnamento riconosciuta.', 'riconosciuta'), 'verified');
    assert.equal(check('Invalidità civile riconosciuta nella misura del 70%.', 'riconosciuta'), 'value_missing');
});

test('WUL-1039: le date di sessione ammettono la data del documento e quella locale', () => {
    const quote = 'Si richiede visita di controllo il 15/10/2026';
    const fact = only(preparedOn(quote, [{ kind: 'service_prescription', quote, values: { serviceName: 'visita di controllo', category: 'visit' } }]));
    const check = (prescribedAt: string) => recheckPreparedWrittenFields({ ...fact, values: { ...fact.values, prescribedAt } },
        quote, splitDossierUnits(quote, null).units, '2026-10-20').values.preparedCheck;
    assert.equal(check('2026-10-20'), 'verified');
    assert.equal(check('2026-10-15'), 'verified');
    assert.equal(check('2026-10-16'), 'value_missing');
});

test('il codice ICD non passa da una diagnosi a quella successiva nella stessa frase', () => {
    const check = (quote: string) => verdict(quote, { kind: 'diagnosis', quote,
        values: { description: 'diabete mellito tipo 2', code: 'I10', system: 'ICD-10' } })?.check;
    assert.equal(check('Ipertensione arteriosa I10 con diabete mellito tipo 2'), 'value_missing');
});

test('due prescrizioni dello stesso esame con priorità diverse richiedono una citazione univoca', () => {
    const check = (quote: string) => verdict(quote, { kind: 'service_prescription', quote,
        values: { serviceName: 'Emocromo', priority: 'B', category: 'lab' } })?.check;
    assert.equal(check('Emocromo priorita B'), 'verified');
    assert.equal(check('Emocromo priorita B; Emocromo priorita D'), 'value_missing');
});

test('il codice di esenzione deve comparire nella citazione', () => {
    const quote = '031 per ipertensione arteriosa';
    const check = (code: string) => verdict(quote, { kind: 'exemption', quote, values: { code } })?.check;
    assert.equal(check('031'), 'verified');
    assert.equal(check('048'), 'value_missing');
});

test('la rilettura del parser ICD recupera il dubbio in fondo alla pagina precedente', () => {
    for (const heading of ['Confermata', 'Sospetta:']) {
        const text = `## Pagina 1\nReferto del 20/10/2026\n${heading}\n## Pagina 2\nICD-10 G62.9 neuropatia sensitiva distale`;
        const pages = splitDossierUnits(text, 2).units;
        const parsed = extractDossierCandidates({ fileName: '', text, units: pages, documentDate: '2026-10-20', exemptionCodes: new Set() })
            .facts.find(f => f.origin === 'parser:icd' && f.kind === 'diagnosis');
        assert.ok(parsed && preparedFactEligible(parsed, new Set()), heading);
        const saved: DossierFact = { ...parsed, decision: 'accepted', decidedBy: 'accept_verified' };
        const checked = recheckPreparedWrittenFields(saved, text, pages, '2026-10-20');
        if (heading === 'Confermata') assert.equal(checked, saved);
        else assert.equal(checked.values.preparedCheck, 'value_missing');
    }
});

test('la selezione in blocco conserva un esame nominato senza inventarne la categoria', () => {
    const serviceName = 'visita specialistica di controllo';
    const eligible = (second: string, priority = 'U', category = 'other', first = serviceName) => {
        const quote = `Si richiede una ${first} e un ${second}, entrambe con priorità U.`;
        const [fact] = onLine(quote, { kind: 'service_prescription', quote,
            values: { serviceName: first, category, priority, items: `${first}\n${second}` } });
        assert.ok(fact);
        return preparedFactEligible(fact, new Set());
    };
    assert.equal(eligible('Esame sintetico aggiuntivo'), true);
    assert.equal(eligible('Esame audiometrico'), true);
    assert.equal(eligible('Esame audiometrico', 'B'), false);
    assert.equal(eligible('Esame'), false);
    assert.equal(eligible('Esame obiettivo'), false);
    assert.equal(eligible('prova esame audiometrico'), false);
    assert.equal(eligible('Esame audiometrico', 'U', 'lab', 'esame emocromo'), false);
    assert.equal(eligible('prova aggiuntiva'), false);
    assert.equal(eligible('Esame ECG e radiografia'), false);
});

test('anche senza data proposta il verificatore distingue una data valida da una impossibile dopo il sistema ICD', () => {
    const values = { description: 'Diagnosi sintetica', code: 'E11.9', system: 'ICD-10' };
    const check = (date: string) => {
        const body = `Diagnosi sintetica E11.9 ICD-10 ${date}`;
        return verifyPreparedFields('diagnosis', values, preparedTokens(body).map(token => token.text), { body, start: 0, end: body.length }).check;
    };
    assert.equal(check('2026-02-28'), 'ok');
    assert.equal(check('2026-02-30'), 'value_missing');
});

test('il gruppo lascia gli esami alla revisione, anche con doppioni, intervalli o indicazioni di verifica', () => {
    const values = { code: '2345-7', display: 'Glucosio', value: '110', unitCode: 'mg/dL', observedAt: '2025-01-10', preparedCheck: 'verified' };
    const measured = fact('lab', { kind: 'observation', values });
    const parsed = { ...measured, origin: 'parser:lab' as const };
    const kept = { ...measured, factId: 'kept', decision: 'accepted' as const };
    const facts = [measured, { ...parsed, factId: 'old' }, { ...parsed, factId: 'other', values: { ...values, code: '123' } }, kept];
    for (const status of ['new', 'already_present', 'duplicate_in_dossier', 'conflict'] as const) {
        const result = preparedBulkDecisions({ ...bulkContext, record: record(facts), documentKey: 'doc',
            assessment: () => ({ status, detail: '', relatedFactRefs: ['doc#kept'] }), exemptionCodes: new Set(),
            acceptedElsewhere: new Set(['doc#kept']), includeSummaries: true });
        assert.deepEqual(result.facts, facts, status);
        assert.deepEqual(result.accepted, []);
        assert.equal(result.counts.leftPending, 3);
    }
});
