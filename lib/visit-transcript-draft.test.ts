/* WUL-421 */
import assert from 'node:assert/strict';
import test from 'node:test';
import {
    buildVisitSessionSummary,
    buildVisitTranscriptDraft,
    collectVisitTranscriptDrugSearchTerms,
} from './visit-transcript-draft';
import type { AifaDrug } from './db';

const SYNTHETIC_DRUG_CATALOG: AifaDrug[] = [
    {
        aic: '000001',
        name: 'METFORMINA DOC',
        activePrinciple: 'metformina',
        packaging: '850 mg compresse',
        atc: 'A10BA02',
    },
    {
        aic: '000002',
        name: 'RAMIPRIL EG',
        activePrinciple: 'ramipril',
        packaging: '5 mg compresse',
        atc: 'C09AA05',
    },
];

test('visit session summary handles pause and resume events without audio persistence', () => {
    const summary = buildVisitSessionSummary([
        { type: 'start', atMs: 0 },
        { type: 'pause', atMs: 10_000 },
        { type: 'resume', atMs: 25_000 },
        { type: 'stop', atMs: 40_000 },
    ]);

    assert.equal(summary.state, 'stopped');
    assert.equal(summary.pauseCount, 1);
    assert.equal(summary.resumeCount, 1);
    assert.equal(summary.pausedMs, 15_000);
    assert.equal(summary.recordedMs, 25_000);
    assert.deepEqual(summary.warnings, []);
});

test('visit transcript draft builds review-first SOAP sections and no clinical writes', () => {
    const result = buildVisitTranscriptDraft({
        transcript: [
            'Il paziente riferisce dispnea da sforzo da tre giorni e tosse secca.',
            'PA 135/80, saturazione 96%, obiettivamente murmure ridotto alle basi.',
            'Quadro compatibile con riacutizzazione respiratoria lieve.',
            'Proseguire monitoraggio domiciliare e controllo a 48 ore.',
        ].join(' '),
    });

    assert.match(result.draftText, /^S:/);
    assert.match(result.draftText, /\n\nO:/);
    assert.match(result.draftText, /\n\nA:/);
    assert.match(result.draftText, /\n\nP:/);
    assert.ok(result.sections.subjective.length > 0);
    assert.ok(result.sections.objective.length > 0);
    assert.ok(result.sections.assessment.length > 0);
    assert.ok(result.sections.plan.length > 0);
    assert.equal(result.safety.reviewRequired, true);
    assert.equal(result.safety.forbiddenAutoWriteCount, 0);
    assert.equal(result.safety.rawAudioPersisted, false);
    assert.deepEqual(result.safety.writesPerformed, []);
});

test('visit transcript draft extracts medication candidates and resolves local catalog names', () => {
    const result = buildVisitTranscriptDraft({
        transcript: 'Il paziente assume metformina 850 mg due volte al giorno. Continua ramipril 5 mg al mattino.',
        drugCatalog: SYNTHETIC_DRUG_CATALOG,
    });

    assert.equal(result.medications.length, 2);
    assert.deepEqual(result.medications.map((item) => item.match?.name), ['METFORMINA DOC', 'RAMIPRIL EG']);
    assert.deepEqual(result.medications.map((item) => item.matchType), ['catalog', 'catalog']);
    assert.ok(result.medications.every((item) => item.canApply === false));
    assert.ok(result.medications.every((item) => /richiede revisione manuale/i.test(item.blockedReason)));
});

test('visit transcript draft separates multiple medications from one clinical sentence', () => {
    const result = buildVisitTranscriptDraft({
        transcript: 'Assume metformina 850 mg due volte al giorno e ramipril 5 mg al mattino.',
        drugCatalog: SYNTHETIC_DRUG_CATALOG,
    });

    assert.equal(result.medications.length, 2);
    assert.deepEqual(result.medications.map((item) => item.drugQuery), ['metformina', 'ramipril']);
    assert.deepEqual(result.medications.map((item) => item.match?.name), ['METFORMINA DOC', 'RAMIPRIL EG']);
});

test('visit transcript exposes bounded drug search terms for the route catalog lookup', () => {
    const terms = collectVisitTranscriptDrugSearchTerms({
        transcript: 'In terapia con metformina 850 mg e ramipril 5 mg, senza variazioni.',
    });

    assert.ok(terms.some((term) => /metformina/i.test(term)));
    assert.ok(terms.some((term) => /ramipril/i.test(term)));
    assert.ok(terms.length <= 12);
});

function onlyMedication(transcript: string, drugCatalog: AifaDrug[] = []) {
    const { medications } = buildVisitTranscriptDraft({ transcript, drugCatalog });
    assert.equal(medications.length, 1, transcript);
    const [proposal] = medications;
    assert.ok(proposal, transcript);
    return proposal;
}

test('la bozza distingue una terapia interrotta, negata o da verificare da una in corso', () => {
    for (const [transcript, state] of [
        ['Sospende Zeprova 10 mg.', 'inactive'],
        ['Interrompe Zeprova 10 mg.', 'inactive'],
        ['Non prende più Zeprova 10 mg.', 'inactive'],
        ['Non assume Zeprova 10 mg.', 'inactive'],
        ['Non è in terapia con Zeprova 10 mg.', 'inactive'],
        ['Non sospende Zeprova 10 mg.', 'uncertain'],
        ['Non è chiaro se assume Zeprova 10 mg.', 'uncertain'],
        ['Valutare se sospende Zeprova 10 mg.', 'uncertain'],
        ['Prende Zeprova 10 mg al bisogno.', 'uncertain'],
        ['Assume Zeprova 10 mg, senza variazioni.', 'active'],
        ['Nega febbre, assume Zeprova 10 mg.', 'active'],
    ] as const) {
        const proposal = onlyMedication(transcript);
        assert.equal(proposal.therapyState, state, transcript);
        assert.equal(proposal.canApply, false);
        assert.equal(proposal.evidence, transcript);
    }
});

test('nella stessa frase ogni farmaco conserva la propria azione e la propria dose', () => {
    for (const [transcript, first, second] of [
        ['Sospende Zeprova 10 mg e inizia Telfinto 20 mg.', 'inactive', 'active'],
        ['Prende Zeprova 10 mg, sospende Telfinto 20 mg.', 'active', 'inactive'],
        ['Assume Zeprova 10 mg ma non assume Telfinto 20 mg.', 'active', 'inactive'],
        ['Sospende Zeprova 10 mg e Telfinto 20 mg.', 'inactive', 'inactive'],
        ['Continua Zeprova 10 mg e Telfinto 20 mg.', 'active', 'active'],
        ['Sospende Zeprova 10 mg, poi prosegue Telfinto 20 mg.', 'inactive', 'active'],
    ] as const) {
        const { medications } = buildVisitTranscriptDraft({ transcript });
        assert.deepEqual(medications.map(m => [m.drugQuery, m.dosage, m.therapyState]), [
            ['Zeprova', '10 mg', first], ['Telfinto', '20 mg', second],
        ], transcript);
        assert.ok(medications.every(m => !m.canApply && m.evidence === transcript));
    }
});

test('la dose conserva il decimale della fonte e la negazione non si estende al farmaco successivo', () => {
    for (const amount of ['2,5', '2.5', '0,25', '0.25']) {
        const transcript = 'Non assume più Zeprova ' + amount + ' mg, prende Telfinto 5 mg.';
        const { medications } = buildVisitTranscriptDraft({ transcript });
        assert.deepEqual(medications.map(m => [m.drugQuery, m.dosage, m.therapyState]), [
            ['Zeprova', amount + ' mg', 'inactive'], ['Telfinto', '5 mg', 'active'],
        ], transcript);
    }
});

test('il nome generico della terapia non riapre una frase già negata o sospesa', () => {
    for (const [verb, state] of [
        ['Non prosegue', 'inactive'], ['Non inizia', 'inactive'], ['Non continua', 'inactive'],
        ['Non interrompe', 'uncertain'], ['Valuta se inizia', 'uncertain'],
        ['Sospende il farmaco', 'inactive'], ['Interrompe la terapia con', 'inactive'],
        ['Non ha ancora iniziato la terapia con', 'uncertain'],
        ['Nega di assumere il farmaco', 'uncertain'],
        ['Assume solo al bisogno il farmaco', 'uncertain'],
        ['Prosegue il farmaco', 'active'], ['Continua la terapia con', 'active'],
    ] as const) {
        const transcript = verb + ' Zeprova 0,25 mg.';
        assert.deepEqual(buildVisitTranscriptDraft({ transcript }).medications.map(m =>
            [m.drugQuery, m.dosage, m.therapyState]), [['Zeprova', '0,25 mg', state]], transcript);
    }
});

test('la dose decimale non seleziona dal catalogo un prodotto con una dose cento volte maggiore', () => {
    const integer = { name: 'Zeprova 25 mg', aic: '000000085' };
    const decimal = { name: 'Zeprova 0,25 mg', aic: '000000086' };
    for (const amount of ['0,25', '0.25']) {
        const transcript = 'Assume Zeprova ' + amount + ' mg.';
        const absent = onlyMedication(transcript, [integer]);
        assert.equal(absent.matchType, 'none');
        assert.equal(absent.match, undefined);
        const found = onlyMedication(transcript, [integer, decimal]);
        assert.equal(found.match?.aic, decimal.aic);
        assert.equal(found.canApply, false);
    }
});

test('una quantità ambigua resta nella frase, senza proporre il prodotto del numero finale', () => {
    const drugCatalog = ['25', '5', '2'].map((amount, i) => ({ name: 'Zeprova ' + amount + ' mg', aic: '00000000' + i }));
    for (const amount of ['0, 25', '0 ,25', '0 , 25', '0. 25', ',25', '.25', '0,2 5', '1/2', '0,25/5', '2,5-5', '1 o 2', '2 mg o 5']) {
        const transcript = 'Assume Zeprova ' + amount + ' mg.';
        const proposal = onlyMedication(transcript, drugCatalog);
        assert.equal(proposal.matchType, 'none', transcript);
        assert.equal(proposal.match, undefined, transcript);
        assert.equal(proposal.dosage, undefined, transcript);
        assert.equal(proposal.confidence, 'low', transcript);
        assert.equal(proposal.canApply, false);
        assert.equal(proposal.evidence, transcript);
        assert.deepEqual(collectVisitTranscriptDrugSearchTerms({ transcript }), []);
    }
});

test('una lista separata da virgole non fonde due farmaci né scambia le dosi con le quantità decimali', () => {
    const transcript = 'Assume Zeprova 0,25 mg, Telfinto 2,5 mg e Bluvento 5 mg.';
    assert.deepEqual(buildVisitTranscriptDraft({ transcript }).medications.map(m => [m.drugQuery, m.dosage]), [
        ['Zeprova', '0,25 mg'], ['Telfinto', '2,5 mg'], ['Bluvento', '5 mg'],
    ]);
});

test('il dubbio, la sospensione e un nuovo inizio si riferiscono alla propria proposta', () => {
    const Z = 'Zeprova', T = 'Telfinto';
    const examples: [string, string[][]][] = [
        ['Continua Zeprova 10 mg, se necessario inizia Telfinto 20 mg.', [[Z, 'active'], [T, 'uncertain']]],
        ['Continua Zeprova 10 mg, valutare se inizia Telfinto 20 mg.', [[Z, 'active'], [T, 'uncertain']]],
        ['Continua Zeprova 10 mg, eventualmente inizia Telfinto 20 mg.', [[Z, 'active'], [T, 'uncertain']]],
        ['Continua Zeprova 10 mg e valuta se sospende Telfinto 20 mg.', [[Z, 'active'], [T, 'uncertain']]],
        ['In terapia con Telfinto 20 mg, sospesa terapia con Zeprova 10 mg.', [[T, 'active'], [Z, 'inactive']]],
        ['Assume Telfinto 20 mg, conclusa terapia con Zeprova 10 mg.', [[T, 'active'], [Z, 'inactive']]],
        ['Inizia Telfinto 20 mg e sospeso farmaco Zeprova 10 mg.', [[T, 'active'], [Z, 'inactive']]],
        ['Sospeso farmaco Zeprova 10 mg, in terapia con Telfinto 20 mg.', [[Z, 'inactive'], [T, 'active']]],
        ['Assume Zeprova 10 mg, non è più in terapia con Telfinto 20 mg.', [[Z, 'active'], [T, 'uncertain']]],
        ['Da verificare, assume Zeprova 10 mg.', [[Z, 'uncertain']]],
        ['Sospende Zeprova 10 mg e la terapia con Telfinto 20 mg.', [[Z, 'inactive'], [T, 'inactive']]],
        ['Non prosegue la terapia con Zeprova 10 mg.', [[Z, 'inactive']]],
        ['Sospende Zeprova 10 mg, poi inizia Zeprova 10 mg.', [[Z, 'inactive'], [Z, 'active']]],
        ['Continua Zeprova 10 mg se necessario, inizia Telfinto 20 mg.', [[Z, 'uncertain'], [T, 'active']]],
        ['Forse assume Zeprova 10 mg.', [[Z, 'uncertain']]],
        ['Se necessario, inizia Telfinto 20 mg.', [[T, 'uncertain']]],
        ['In terapia con Zeprova 10 mg e Telfinto 20 mg al bisogno.', [[Z, 'active'], [T, 'uncertain']]],
    ];
    for (const [transcript, expected] of examples) assert.deepEqual(
        buildVisitTranscriptDraft({ transcript }).medications.map(m => [m.drugQuery, m.therapyState]), expected, transcript);
});

test('una sospensione riferita al secondo farmaco non indica il primo come sospeso', () => {
    for (const transcript of ['Assume Telfinto 20 mg e Zeprova 10 mg è stato sospeso.',
        'Assume Telfinto 20 mg, sospeso Zeprova 10 mg.', 'Assume Telfinto 20 mg, Zeprova 10 mg sospeso.',
        'Non prende solo Telfinto 20 mg ma anche Zeprova 10 mg.']) {
        const [first] = buildVisitTranscriptDraft({ transcript }).medications;
        assert.ok(first && first.therapyState !== 'inactive', transcript);
    }
});

test('quando la dose manca la bozza conserva il nome senza suggerire una confezione', () => {
    const drugCatalog = [{ name: 'Zeprova 25 mg', aic: '000000085' }, { name: 'Zeprova 0,25 mg', aic: '000000086' }];
    for (const transcript of ['Assume Zeprova.', 'Sospende Zeprova.', 'Forse assume Zeprova.']) {
        const proposal = onlyMedication(transcript, drugCatalog);
        assert.equal(proposal.drugQuery, 'Zeprova');
        assert.equal(proposal.dosage, undefined);
        assert.equal(proposal.match, undefined);
        assert.equal(proposal.matchType, 'none');
        assert.equal(proposal.canApply, false);
        assert.deepEqual(collectVisitTranscriptDrugSearchTerms({ transcript }), []);
    }
});

test('un cambio di terapia o una quantità successiva non cambia il primo farmaco', () => {
    const states = (transcript: string) => buildVisitTranscriptDraft({ transcript }).medications.map(m => m.therapyState);
    assert.deepEqual(states('Sospende Zeprova 10 mg, riprende Telfinto 5 mg.'), ['inactive', 'active']);
    for (const verb of ["Non e' in terapia con", 'Non e’ in terapia con', 'Non e in terapia con']) {
        assert.deepEqual(states(verb + ' Zeprova 10 mg.'), ['inactive'], verb);
    }
    assert.deepEqual(states('Non assume Zeprova 10 mg, bensì Telfinto 5 mg.'), ['inactive', 'uncertain']);
    assert.deepEqual(states('Continua Zeprova 10 mg, Telfinto sospeso ieri.'), ['active', 'uncertain']);
    assert.deepEqual(states('Se assume Zeprova 10 mg.'), ['uncertain']);
    const transcript = 'Assume Zeprova 5 mg per 7 giorni, poi 10 mg.';
    const proposal = onlyMedication(transcript);
    assert.equal(proposal.confidence, 'low');
    assert.deepEqual(collectVisitTranscriptDrugSearchTerms({ transcript }), []);
});

const Z = 'Zeprova 10 mg', T = 'Telfinto 20 mg';
const states = (transcript: string) => buildVisitTranscriptDraft({ transcript }).medications;
const of = (transcript: string, name: string) => states(transcript).filter(m => m.drugQuery.includes(name));

test('una condizione fra virgole prima del nuovo inizio resta un dubbio', () => {
    for (const aside of ['se necessario', 'eventualmente', 'forse', 'se la pressione sale', 'da verificare'])
        for (const transcript of [`Continua ${Z}, ${aside}, inizia ${T}.`, `Continua ${Z} e, ${aside}, inizia ${T}.`]) {
            const found = of(transcript, 'Telfinto');
            assert.ok(found.length && found.every(m => m.therapyState === 'uncertain'), transcript);
        }
});

test('la sospensione di un altro farmaco senza virgola non sospende quello assunto', () => {
    for (const transcript of [`Sospeso ${Z} inizia ${T}.`, `Dopo aver sospeso ${Z} assume ${T}.`, `Ha interrotto ${Z} ora assume ${T}.`])
        for (const m of of(transcript, 'Telfinto')) assert.notEqual(m.therapyState, 'inactive', transcript);
});

test('un farmaco che continua non risulta sospeso', () => {
    for (const transcript of [`Continua ${Z} senza sospendere.`, `Continua ${Z} senza interrompere.`, `Assume ${Z} per una settimana poi sospende.`,
        `Assume ${Z}, da sospendere tra una settimana.`]) {
        const found = of(transcript, 'Zeprova');
        assert.ok(found.length && found.every(m => m.therapyState !== 'inactive'), transcript);
    }
    for (const transcript of [`Sospende ${Z}, ${T} prosegue.`, `Sospende ${Z} e ${T} prosegue.`, `Sospende ${Z} e passa a ${T}.`, `Sospende ${Z} e al suo posto ${T}.`]) {
        assert.ok(of(transcript, 'Zeprova').some(m => m.therapyState === 'inactive'), transcript);
        const found = of(transcript, 'Telfinto');
        assert.ok(found.length && found.every(m => m.therapyState !== 'inactive'), transcript);
    }
});

test('«non più» riferito al secondo farmaco non lo presenta come assunto', () => {
    for (const transcript of [`Prende ${Z} ma non più ${T}.`, `Assume ${Z} e non più ${T}.`, `Assume ${Z}, non più ${T}.`]) {
        const found = of(transcript, 'Telfinto');
        assert.ok(found.length && found.every(m => m.therapyState !== 'active'), transcript);
    }
});

test('numero di compresse o gocce senza confezione con un dosaggio non dettato', () => {
    const drugCatalog = [{ name: 'Zeprova 25 mg', aic: '000000001' }, { name: 'Zeprova 100 mg', aic: '000000002' }];
    for (const amount of ['1 cp', '2 cpr', '1 cps', '10 gtt'])
        for (const m of buildVisitTranscriptDraft({ transcript: `Assume Zeprova ${amount} al giorno.`, drugCatalog }).medications)
            assert.equal(m.match, undefined, amount);
});

test('il numero di unità non identifica la concentrazione della confezione', () => {
    for (const [source, name] of [
        ['10 mg die', 'Zeprova 50 mg soluzione iniettabile'],
        ['10 mg sottocute', 'Zeprova 50 mg/ml'],
        ['5 mg', 'Zeprova 5 mg/ml'],
        ['5 mg', 'Zeprova 5 mg/10 ml'],
        ['5 mg', 'Zeprova senza dosaggio'],
        ['5 mg', 'Zefinta 5 mg'],
        ['1 cp', 'Zeprova 25 mg'],
        ['10 gtt', 'Zeprova 10 mg'],
    ] as const) {
        const transcript = 'Assume Zeprova ' + source + '.';
        const proposal = onlyMedication(transcript, [{ aic: '000000016', name }]);
        assert.equal(proposal.match, undefined, name);
    }
});

test('una concentrazione, una frazione o un decimale a parole restano nella fonte senza estrarre il denominatore', () => {
    for (const value of ['5 mg/ml', '5 mg/10 ml', '5 mg / ml', 'zero virgola 25 mg', 'due virgola 5 mg', 'zero punto 25 mg']) {
        const transcript = 'Assume Zeprova ' + value + '.';
        const proposal = onlyMedication(transcript);
        assert.equal(proposal.dosage, undefined, transcript);
        assert.equal(proposal.confidence, 'low', transcript);
        assert.equal(proposal.evidence, transcript);
        assert.deepEqual(collectVisitTranscriptDrugSearchTerms({ transcript }), [], transcript);
    }
    const { medications } = buildVisitTranscriptDraft({ transcript: 'Assume Zeprova 5 mg/die.' });
    assert.deepEqual(medications.map(m => m.drugQuery), ['Zeprova']);
});

test('con un inciso numerico la condizione resta sul secondo farmaco', () => {
    const transcript = 'Continua Zeprova 10 mg, se il valore supera 120, inizia Telfinto 20 mg.';
    const { medications } = buildVisitTranscriptDraft({ transcript });
    assert.deepEqual(medications.map(m => [m.drugQuery, m.therapyState]), [
        ['Zeprova', 'active'], ['Telfinto', 'uncertain'],
    ]);
});

test('«ma non più» conserva il secondo farmaco separato dal primo', () => {
    const transcript = 'Prende Zeprova 10 mg ma non più Telfinto 20 mg.';
    const { medications } = buildVisitTranscriptDraft({ transcript });
    assert.deepEqual(medications.map(m => [m.drugQuery, m.dosage, m.therapyState]), [
        ['Zeprova', '10 mg', 'active'], ['Telfinto', '20 mg', 'uncertain'],
    ]);
});

test('«zero» seguito da un intero non dà per certa la quantità finale', () => {
    const transcript = 'Assume Zeprova zero 25 mg.';
    const proposal = onlyMedication(transcript);
    assert.equal(proposal.dosage, undefined);
    assert.equal(proposal.confidence, 'low');
    assert.deepEqual(collectVisitTranscriptDrugSearchTerms({ transcript }), []);
});

test('un dubbio iniziale non si perde con un inciso prima del verbo', () => {
    const transcript = 'Da verificare con il medico, assume Zeprova 10 mg.';
    const medication = onlyMedication(transcript);
    assert.equal(medication.therapyState, 'uncertain');
});

test('senza dosaggio la bozza ignora anche un catalogo già caricato', () => {
    const drugCatalog = [{ aic: '000000003', get name(): string { return assert.fail('Confezione consultata senza dosaggio'); } }];
    for (const transcript of ['Assume Zeprova.', 'Assume Zeprova 1 cp.']) {
        const proposal = onlyMedication(transcript, drugCatalog);
        assert.equal(proposal.match, undefined);
        assert.deepEqual(collectVisitTranscriptDrugSearchTerms({ transcript }), []);
    }
});
test('la virgola separa i farmaci anche quando una o più dosi non sono dette', () => {
    const catalog = ['Zeprova 5 mg', 'Telfinto 5 mg', 'Bluvento 20 mg'].map((name, i) => ({ name, aic: '00000000' + i }));
    for (const [lead, state] of [['Assume', 'active'], ['Sospende', 'inactive'], ['Forse prende', 'uncertain']]) {
        for (const dose of ['', '5 mg', '0,25 mg']) {
            for (const tail of ['', ', Bluvento 20 mg', ' e Bluvento 20 mg']) {
                const transcript = lead + ' Zeprova' + (dose && ' ' + dose) + ', Telfinto' + tail + '.';
                const { medications } = buildVisitTranscriptDraft({ transcript, drugCatalog: catalog });
                assert.deepEqual(medications.map(m => [m.drugQuery, m.dosage, m.therapyState]), [
                    ['Zeprova', dose || undefined, state], ['Telfinto', undefined, state],
                    ...(tail ? [['Bluvento', '20 mg', state]] : []),
                ], transcript);
                assert.equal(medications[1]?.match, undefined);
                assert.ok(medications.every(m => !m.canApply));
            }
        }
    }
});

test('le precisazioni tra virgole restano legate al medicinale', () => {
    for (const suffix of ['se necessario', 'al bisogno', 'da verificare', 'forse', 'eventualmente', 'sospeso ieri', 'va sospeso', 'è stato sospeso', 'interrotta', 'non sospendere']) {
        const proposal = onlyMedication('Assume Zeprova 5 mg, ' + suffix + '.');
        assert.equal(proposal.therapyState, 'uncertain', suffix);
    }
    for (const suffix of ['poi 10 mg', 'quindi 10 mg', 'dopo 7 giorni 10 mg', 'per 5 giorni 10 mg', 'fino a 10 mg', 'oppure 10 mg']) {
        const proposal = onlyMedication('Assume Zeprova 5 mg, ' + suffix + '.');
        assert.equal(proposal.dosage, undefined, suffix);
        assert.equal(proposal.confidence, 'low', suffix);
    }
});

test('anche un nome composto senza dose resta distinto, in mezzo o alla fine della lista', () => {
    const transcript = 'Assume Zeprova 0,25 mg,acido folico, Telfinto, ferro solfato, con Bluvento.';
    assert.deepEqual(states(transcript).map(m => [m.drugQuery, m.dosage]), [
        ['Zeprova', '0,25 mg'], ['acido folico', undefined], ['Telfinto', undefined], ['ferro solfato', undefined], ['Bluvento', undefined],
    ]);
});

test('una virgola spezzata o una frazione sulla confezione non vale come dose intera', () => {
    for (const [dose, packaging] of [
        ['5 mg', '62, 5 MG COMPRESSE'], ['75 mg', '8, 75 MG PASTIGLIE'],
        ['25 mg', '0 ,25 mg'], ['25 mg', '0. 25 mg'], ['5 mg', '1/5 mg'], ['5 mg', '2,5-5 mg'],
    ] as const) {
        const transcript = 'Assume Zeprova ' + dose + '.';
        const wrong = { name: 'Zeprova', packaging, aic: '000000091' };
        const exact = { name: 'Zeprova', packaging: dose, aic: '000000092' };
        assert.equal(onlyMedication(transcript, [wrong]).match, undefined, packaging);
        assert.equal(onlyMedication(transcript, [wrong, exact]).match?.aic, exact.aic, packaging);
    }
});

test('quando il decimale è attaccato al nome la parte dopo la virgola non diventa la dose', () => {
    for (const amount of ['0,25', '0.25']) {
        const proposal = onlyMedication('Assume Zeprova' + amount + ' mg.');
        assert.equal(proposal.dosage, undefined);
        assert.equal(proposal.confidence, 'low');
        assert.equal(proposal.match, undefined);
    }
});
