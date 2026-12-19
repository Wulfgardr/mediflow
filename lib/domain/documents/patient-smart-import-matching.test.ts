import test from 'node:test';
import assert from 'node:assert/strict';
import type { AifaDrug } from '../../db';
import {
    hasDrugDosageConflict,
    rankDrugCatalogSearchResult,
    rankDrugMatch,
    selectTherapyCatalogMatch,
    sortDrugCatalogSearchResults,
} from './patient-smart-import-matching';

test('smart import catalog match prefers AIFA candidate whose packaging matches extracted dosage', () => {
    const suggestion = {
        drugMention: 'Bisoprololo 1,25 mg',
        drugQuery: 'Bisoprololo',
        activePrinciple: 'Bisoprololo',
        dosage: '1,25 mg 1 cp',
        confidence: 'high' as const,
        evidence: 'Passare a bisoprololo 1,25 mg dopo rivalutazione pressoria',
        sourceId: 'entry:1',
    };
    const wrongDose: AifaDrug = {
        aic: 'AIC-5MG',
        name: 'Bisoprololo EG',
        activePrinciple: 'Bisoprololo',
        packaging: '5 mg compresse',
        atc: 'C07AB07',
    };
    const correctDose: AifaDrug = {
        aic: 'AIC-125MG',
        name: 'Bisoprololo EG',
        activePrinciple: 'Bisoprololo',
        packaging: '1,25 mg compresse',
        atc: 'C07AB07',
    };

    const selected = selectTherapyCatalogMatch(suggestion, [wrongDose, correctDose]);

    assert.equal(hasDrugDosageConflict(wrongDose, suggestion), true);
    assert.equal(hasDrugDosageConflict(correctDose, suggestion), false);
    assert.equal(selected?.aic, 'AIC-125MG');
    assert.ok(
        rankDrugMatch(correctDose, suggestion)
        > rankDrugMatch(wrongDose, suggestion)
    );
});

test('drug catalog search ranking promotes monotherapy active principle for single-ingredient queries', () => {
    const combinationProduct: AifaDrug = {
        aic: 'AIC-ADI',
        name: 'ADIABIN',
        activePrinciple: 'METFORMINA CLORIDRATO/SITAGLIPTIN',
        packaging: '50 mg/1000 mg compresse rivestite',
        atc: 'A10BD07',
    };
    const metforminProduct: AifaDrug = {
        aic: 'AIC-GLU',
        name: 'GLUCOPHAGE',
        activePrinciple: 'METFORMINA CLORIDRATO',
        packaging: '1000 MG COMPRESSE RIVESTITE',
        atc: 'A10BA02',
    };

    const ranked = sortDrugCatalogSearchResults('Metformina', [combinationProduct, metforminProduct]);

    assert.equal(ranked[0].aic, 'AIC-GLU');
    assert.ok(
        rankDrugCatalogSearchResult('Metformina', metforminProduct)
        > rankDrugCatalogSearchResult('Metformina', combinationProduct)
    );
});

test('smart import catalog match rejects dosage-specific therapy when only conflicting AIFA strengths are available', () => {
    const suggestion = {
        drugMention: 'Metformina 500 mg',
        drugQuery: 'Metformina 500 mg',
        activePrinciple: 'Metformina',
        dosage: '500 mg x 2/die',
        confidence: 'high' as const,
        evidence: 'Metformina 500 mg due volte al giorno',
        sourceId: 'entry:2',
    };
    const onlyWrongDose: AifaDrug = {
        aic: 'AIC-1000MG',
        name: 'Glucophage',
        activePrinciple: 'Metformina cloridrato',
        packaging: '1000 mg compresse rivestite',
        atc: 'A10BA02',
    };

    const selected = selectTherapyCatalogMatch(suggestion, [onlyWrongDose]);

    assert.equal(hasDrugDosageConflict(onlyWrongDose, suggestion), true);
    assert.equal(selected, undefined);
});

test('smart import catalog match rejects generic AIFA nutrition products when brand identity is missing', () => {
    const suggestion = {
        drugMention: 'Nutridrink',
        drugQuery: 'Nutridrink',
        activePrinciple: 'formula nutrizionale orale',
        dosage: '1 al dì',
        confidence: 'high' as const,
        evidence: 'Nutridrink 1 al dì',
        sourceId: 'entry:3',
    };
    const genericNutritionBag: AifaDrug = {
        aic: 'AIC-FINOMEL',
        name: 'FINOMEL',
        activePrinciple: 'EMULSIONE LIPIDICA PER NUTRIZIONE PARENTERALE',
        packaging: 'sacca 1200 ml',
        atc: 'B05BA10',
    };

    const selected = selectTherapyCatalogMatch(suggestion, [genericNutritionBag]);

    assert.equal(selected, undefined);
});

test('smart import catalog match allows insulin brand when extracted dosage is an administration schedule', () => {
    const suggestion = {
        drugMention: 'Humalog',
        drugQuery: 'Humalog insulin lispro',
        activePrinciple: 'Insulina lispro',
        dosage: '4 U ai pasti principali',
        confidence: 'high' as const,
        evidence: 'Humalog 4 U ai pasti principali',
        sourceId: 'entry:4',
    };
    const humalogPen: AifaDrug = {
        aic: 'AIC-HUMA',
        name: 'HUMALOG',
        activePrinciple: 'INSULINA LISPRO',
        packaging: 'KWIKPEN 100 U/ML SOLUZIONE INIETTABILE 5 PENNE PRERIEMPITE 3 ML',
        atc: 'A10AB04',
    };

    const selected = selectTherapyCatalogMatch(suggestion, [humalogPen]);

    assert.equal(hasDrugDosageConflict(humalogPen, suggestion), false);
    assert.equal(selected?.aic, 'AIC-HUMA');
});

test('smart import catalog match rejects combination product when suggestion targets a single ingredient', () => {
    const suggestion = {
        drugMention: 'Metformina',
        drugQuery: 'Metformina',
        activePrinciple: 'Metformina',
        dosage: '1000 mg x2',
        confidence: 'high' as const,
        evidence: 'Metformina 1000 mg x2',
        sourceId: 'entry:5',
    };
    const combinationProduct: AifaDrug = {
        aic: 'AIC-ADI',
        name: 'ADIABIN',
        activePrinciple: 'METFORMINA CLORIDRATO/SITAGLIPTIN',
        packaging: '50 mg/1000 mg compresse rivestite',
        atc: 'A10BD07',
    };

    const selected = selectTherapyCatalogMatch(suggestion, [combinationProduct]);

    assert.equal(selected, undefined);
});

test('smart import catalog match skips rejected combo candidate and falls back to valid monotherapy candidate', () => {
    const suggestion = {
        drugMention: 'Metformina',
        drugQuery: 'Metformina',
        activePrinciple: 'Metformina',
        dosage: '1000 mg x2',
        confidence: 'high' as const,
        evidence: 'Metformina 1000 mg x2',
        sourceId: 'entry:6',
    };
    const combinationProduct: AifaDrug = {
        aic: 'AIC-ADI',
        name: 'ADIABIN',
        activePrinciple: 'METFORMINA CLORIDRATO/SITAGLIPTIN',
        packaging: '50 mg/1000 mg compresse rivestite',
        atc: 'A10BD07',
    };
    const metforminProduct: AifaDrug = {
        aic: 'AIC-GLU',
        name: 'GLUCOPHAGE',
        activePrinciple: 'METFORMINA CLORIDRATO',
        packaging: '1000 MG COMPRESSE RIVESTITE',
        atc: 'A10BA02',
    };

    const selected = selectTherapyCatalogMatch(suggestion, [combinationProduct, metforminProduct]);

    assert.equal(selected?.aic, 'AIC-GLU');
});
