import test from 'node:test';
import assert from 'node:assert/strict';
import { cleanClinicalStatement, clinicalRelevanceRank, hasClinicalContent, stripDocumentProvenance } from './clinical-statement-text';

test('toglie date del documento e diciture di provenienza lasciando solo l\'enunciato clinico', () => {
    const cases: ReadonlyArray<readonly [string, string]> = [
        ['Diabete mellito di tipo 2, documentato 03/07/2025; data del documento 03/07/2025', 'Diabete mellito di tipo 2'],
        ['Documentato 03/07/2025; data del documento 03/07/2025: Ipertensione arteriosa', 'Ipertensione arteriosa'],
        ['Ipertensione arteriosa (documentato il 12/01/2024)', 'Ipertensione arteriosa'],
        ['Ipertensione arteriosa - refertato in data 2024-01-12', 'Ipertensione arteriosa'],
        ['Scompenso cardiaco cronico, fonte: referto-cardiologia.pdf', 'Scompenso cardiaco cronico'],
        ['BPCO in ossigenoterapia, vedi S3', 'BPCO in ossigenoterapia'],
        ['Fibrillazione atriale permanente 15/02/2025', 'Fibrillazione atriale permanente'],
        ['Linfoma MALT gastrico già trattato (anamnesi 2019), data del doc...', 'Linfoma MALT gastrico già trattato (anamnesi 2019)'],
        ['Sepsi, fonte urinaria', 'Sepsi, fonte urinaria'],
        ['Insufficienza renale cronica stadio 3b dal 2015', 'Insufficienza renale cronica stadio 3b dal 2015'],
        ['Cardiopatia ischemica · Documentato 03/07/2025; data del documento 01/07/2025', 'Cardiopatia ischemica'],
        ['Ipertensione arteriosa | Documentato 16/11/2026', 'Ipertensione arteriosa'],
        ['Documentata allergia a penicillina', 'Documentata allergia a penicillina'],
        ['Refertata stenosi aortica moderata', 'Refertata stenosi aortica moderata'],
        ['Registrata ipotensione ortostatica', 'Registrata ipotensione ortostatica'],
        ['15/02/2025 Fibrillazione atriale permanente', 'Fibrillazione atriale permanente'],
        ['Il 12/03/2024 ricovero per polmonite', 'ricovero per polmonite'],
        ['Riportato ictus ischemico nel 2020; emiparesi residua', 'Riportato ictus ischemico nel 2020; emiparesi residua'],
        ['Riportata frattura di femore nel 2019, in esiti', 'Riportata frattura di femore nel 2019, in esiti'],
        ['Ricovero del 2023 per polmonite; dimesso in buone condizioni', 'Ricovero del 2023 per polmonite; dimesso in buone condizioni'],
        ['Estratto dentario 3.6, alveolite', 'Estratto dentario 3.6, alveolite'],
        ['Terapia anticoagulante con warfarin dal 10/01/2020', 'Terapia anticoagulante con warfarin dal 10/01/2020'],
        ['Scompenso cardiaco (ricovero del 12/03/2024 per edema polmonare acuto)', 'Scompenso cardiaco (ricovero del 12/03/2024 per edema polmonare acuto)'],
        ['Frattura della IX costa, consolidata', 'Frattura della IX costa, consolidata'],
        ['Linfoma (documentato nel 2020, ora in remissione)', 'Linfoma (ora in remissione)'],
        ['Scompenso cardiaco (documentato nel 2020 con FE 25%)', 'Scompenso cardiaco (con FE 25%)'],
        ['Scompenso cardiaco (documentato il 03/07/2025 da referto, FE 25%)', 'Scompenso cardiaco (FE 25%)'],
        ['Linfoma MALT gastrico già trattato (anamnesi, documentato il 03/07/2025)', 'Linfoma MALT gastrico già trattato (anamnesi)'],
        ['Ipertensione arteriosa [fonte: lettera.pdf, non controllata]', 'Ipertensione arteriosa [non controllata]'],
    ];
    for (const [input, expected] of cases) assert.equal(stripDocumentProvenance(input), expected, input);
    assert.equal(cleanClinicalStatement('Documentato 03/07/2025; data del documento 03/07/2025'), '');
    assert.equal(cleanClinicalStatement('Documentato dal diabetologo'), '');
    assert.equal(cleanClinicalStatement('Cardiopatia ischemica · Documentato 03/07/2025'), 'Cardiopatia ischemica');
    assert.equal(cleanClinicalStatement('Documentata allergia a penicillina'), 'Documentata allergia a penicillina');
    const started = performance.now();
    assert.equal(cleanClinicalStatement(','.repeat(20_000)), '');
    assert.equal(cleanClinicalStatement('('.repeat(20_000)), '');
    assert.ok(performance.now() - started < 200);
});

test('riconosce un testo fatto solo di metadati o date come privo di contenuto clinico', () => {
    for (const empty of ['Documentato 03/07/2025', 'data del documento 03/07/2025', '12/03/2024', 'vedi S2', '', '   ', 'fonte: S1']) {
        assert.equal(hasClinicalContent(empty), false, empty);
    }
    for (const clinical of ['Diabete mellito di tipo 2', 'BPCO', 'Ipertensione arteriosa (documentato 03/07/2025)']) {
        assert.equal(hasClinicalContent(clinical), true, clinical);
    }
});

test('ordina le condizioni per rilevanza clinica attuale: attive, non dichiarate, pregresse', () => {
    assert.equal(clinicalRelevanceRank('Scompenso cardiaco in corso'), 0);
    assert.equal(clinicalRelevanceRank('Riacutizzazione di BPCO'), 0);
    assert.equal(clinicalRelevanceRank('Diabete mellito di tipo 2'), 1);
    assert.equal(clinicalRelevanceRank('Linfoma MALT gastrico già trattato'), 2);
    assert.equal(clinicalRelevanceRank('Pregressa resezione del retto, esiti'), 2);
    assert.equal(clinicalRelevanceRank('Ictus ischemico in anamnesi'), 2);
    assert.equal(clinicalRelevanceRank('Recidiva di pregresso carcinoma'), 1);
    assert.equal(clinicalRelevanceRank(stripDocumentProvenance('Linfoma (documentato nel 2020, ora in remissione)')), 2);
});
