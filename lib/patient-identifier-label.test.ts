import { demoIdentifier, expandDemoIdentifiers } from './fixtures/demo-identifiers.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { patientIdentifierLabel } from './patient-identifier-label';

test('l’identificativo porta il proprio nome, come nell’app Apple', () => {
    assert.equal(patientIdentifierLabel(demoIdentifier(1)), 'CF');
    assert.equal(patientIdentifierLabel(demoIdentifier(169)), 'STP');
    assert.equal(patientIdentifierLabel(expandDemoIdentifiers(' eni_test_0000170 ')), 'ENI');
    assert.equal(patientIdentifierLabel(undefined), 'CF');
});

test('un codice fiscale che inizia con STP o ENI resta un codice fiscale', () => {
    assert.equal(patientIdentifierLabel(demoIdentifier(34)), 'CF');
    assert.equal(patientIdentifierLabel(demoIdentifier(37)), 'CF');
    assert.equal(patientIdentifierLabel(demoIdentifier(175)), 'CF');
});

test('il tipo dichiarato vince sul prefisso del valore', () => {
    assert.equal(patientIdentifierLabel(demoIdentifier(169), 'cf'), 'CF');
    assert.equal(patientIdentifierLabel('AB1234567', 'passport'), 'Documento');
    assert.equal(patientIdentifierLabel('SYNTHETIC0000001', 'other'), 'Identificativo');
    assert.equal(patientIdentifierLabel(demoIdentifier(169), undefined), 'STP');
});
