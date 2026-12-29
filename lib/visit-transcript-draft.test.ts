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
    ]) {
        const result = buildVisitTranscriptDraft({ transcript });
        assert.deepEqual(result.medications.map(m => m.therapyState), [state], transcript);
        assert.equal(result.medications[0].canApply, false);
        assert.equal(result.medications[0].evidence, transcript);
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
    ]) {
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
    ]) {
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
        const [absent] = buildVisitTranscriptDraft({ transcript, drugCatalog: [integer] }).medications;
        assert.equal(absent.matchType, 'none');
        assert.equal(absent.match, undefined);
        const [found] = buildVisitTranscriptDraft({ transcript, drugCatalog: [integer, decimal] }).medications;
        assert.equal(found.match?.aic, decimal.aic);
        assert.equal(found.canApply, false);
    }
});

test('una quantità ambigua resta nella frase, senza proporre il prodotto del numero finale', () => {
    const drugCatalog = ['25', '5', '2'].map((amount, i) => ({ name: 'Zeprova ' + amount + ' mg', aic: '00000000' + i }));
    for (const amount of ['0, 25', '0 ,25', '0 , 25', '0. 25', ',25', '.25', '0,2 5', '1/2', '0,25/5', '2,5-5', '1 o 2', '2 mg o 5']) {
        const transcript = 'Assume Zeprova ' + amount + ' mg.';
        const { medications } = buildVisitTranscriptDraft({ transcript, drugCatalog });
        assert.equal(medications.length, 1, transcript);
        const [proposal] = medications;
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
