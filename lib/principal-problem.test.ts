import test from 'node:test';
import assert from 'node:assert/strict';
import {
  isClinicalCode,
  rankClinicalProblems,
  selectPrincipalProblem,
  splitDiagnosisLabel,
} from './principal-problem';
import { cleanClinicalStatement } from './clinical-statement-text';

const diagnosis = (description: string, code = '', system = code ? 'ICD-10' : '') => ({ code, system, description, date: null });

test('la provenienza documentale non entra nel nome della patologia', () => {
  assert.equal(cleanClinicalStatement('Cardiopatia ischemica · Documentato 03/07/2025; data del documento 01/07/2025'), 'Cardiopatia ischemica');
  assert.equal(cleanClinicalStatement('Diabete mellito di tipo 2, documentato dal diabetologo'), 'Diabete mellito di tipo 2');
  assert.equal(cleanClinicalStatement('Ipertensione arteriosa (documentata in lettera di dimissione)'), 'Ipertensione arteriosa');
  assert.equal(cleanClinicalStatement('BPCO; data del documento 12/02/2024'), 'BPCO');
  assert.equal(cleanClinicalStatement('Insufficienza renale cronica stadio 4'), 'Insufficienza renale cronica stadio 4');
  assert.equal(cleanClinicalStatement('Obesità di I grado'), 'Obesità di I grado');
  assert.equal(cleanClinicalStatement('Documentato 03/07/2025; data del documento 03/07/2025'), '');
});

test('solo un vero codice clinico diventa codice', () => {
  for (const code of ['I25.1', 'E11', '5A11', '250.00', 'BA80.Z']) assert.equal(isClinicalCode(code), true, code);
  for (const prose of ['Cardiopatia ischemica', 'BPCO', 'Documentato 03/07/2025', '2024', 'COVID-19', 'H1N1', '']) assert.equal(isClinicalCode(prose), false, prose);
  assert.deepEqual(splitDiagnosisLabel('I25.1 · Cardiopatia ischemica'), { code: 'I25.1', description: 'Cardiopatia ischemica' });
  assert.deepEqual(splitDiagnosisLabel('Cardiopatia ischemica · Documentato 03/07/2025'), { code: '', description: 'Cardiopatia ischemica · Documentato 03/07/2025' });
});

test('una voce fatta solo di metadati non diventa mai il problema principale', () => {
  const principal = selectPrincipalProblem([
    diagnosis('Documentato 29/10/2026; data del documento 29/10/2026'),
    diagnosis('Cardiopatia ischemica · Documentato 03/07/2025'),
  ]);
  assert.equal(principal?.label, 'Cardiopatia ischemica');
  assert.equal(principal?.extraCount, 0);
  assert.equal(selectPrincipalProblem([diagnosis('Documentato 03/07/2025; data del documento')]), null);
  assert.equal(selectPrincipalProblem(undefined), null);
});

test('i problemi attivi precedono quelli pregressi o trattati', () => {
  const principal = selectPrincipalProblem([
    diagnosis('Linfoma MALT gastrico già trattato (anamnestico)'),
    diagnosis('Pregressa resezione del retto, esiti descritti in lettera'),
    diagnosis('Diabete mellito di tipo 2, documentato dal diabetologo', 'E11'),
  ]);
  assert.equal(principal?.label, 'Diabete mellito di tipo 2');
  assert.equal(principal?.code, 'E11');
  assert.equal(principal?.isHistorical, false);
  assert.equal(principal?.extraCount, 2);
  assert.equal(principal?.fullLabel, 'E11 · Diabete mellito di tipo 2; Linfoma MALT gastrico già trattato (anamnestico); Pregressa resezione del retto, esiti descritti in lettera');
});

test('a parità di stato una diagnosi codificata precede la prosa, altrimenti resta l’ordine registrato', () => {
  const labels = rankClinicalProblems([
    diagnosis('Scompenso cardiaco'),
    diagnosis('Ipercolesterolemia', 'E78.0'),
    diagnosis('BPCO'),
    diagnosis('Esiti di ictus ischemico', 'I69.3'),
  ]).map(problem => problem.label);
  assert.deepEqual(labels, ['Ipercolesterolemia', 'Scompenso cardiaco', 'BPCO', 'Esiti di ictus ischemico']);
});

test('le stringhe già appiattite e i duplicati restano leggibili', () => {
  const problems = rankClinicalProblems(JSON.stringify([
    'Ipertensione arteriosa, documentato 2024',
    'I10 · Ipertensione arteriosa',
    { name: 'Gonartrosi' },
    null,
    42,
  ]));
  assert.deepEqual(problems.map(problem => [problem.code, problem.label]), [['I10', 'Ipertensione arteriosa'], ['', 'Gonartrosi']]);
});
