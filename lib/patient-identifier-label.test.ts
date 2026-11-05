import test from 'node:test';
import assert from 'node:assert/strict';
import { patientIdentifierLabel } from './patient-identifier-label';

test('l’identificativo porta il proprio nome, come nell’app Apple', () => {
    assert.equal(patientIdentifierLabel('CF_TEST_00000001'), 'CF');
    assert.equal(patientIdentifierLabel('STP_TEST_0000169'), 'STP');
    assert.equal(patientIdentifierLabel(' eni_test_0000170 '), 'ENI');
    assert.equal(patientIdentifierLabel(undefined), 'CF');
});
