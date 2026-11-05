import test from 'node:test';
import assert from 'node:assert/strict';
import { patientIdentifierLabel } from './patient-identifier-label';

test('l’identificativo porta il proprio nome, come nell’app Apple', () => {
    assert.equal(patientIdentifierLabel('CF_TEST_00000001'), 'CF');
    assert.equal(patientIdentifierLabel('STP_TEST_0000169'), 'STP');
    assert.equal(patientIdentifierLabel(' eni_test_0000170 '), 'ENI');
    assert.equal(patientIdentifierLabel(undefined), 'CF');
});

test('un codice fiscale che inizia con STP o ENI resta un codice fiscale', () => {
    assert.equal(patientIdentifierLabel('CF_TEST_00000034'), 'CF');
    assert.equal(patientIdentifierLabel('CF_TEST_00000037'), 'CF');
    assert.equal(patientIdentifierLabel('STP_TEST_00175'), 'CF');
});

test('il tipo dichiarato vince sul prefisso del valore', () => {
    assert.equal(patientIdentifierLabel('STP_TEST_0000169', 'cf'), 'CF');
    assert.equal(patientIdentifierLabel('AB1234567', 'passport'), 'Documento');
    assert.equal(patientIdentifierLabel('SYNTHETIC0000001', 'other'), 'Identificativo');
    assert.equal(patientIdentifierLabel('STP_TEST_0000169', undefined), 'STP');
});
