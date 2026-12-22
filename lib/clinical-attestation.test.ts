import test from 'node:test';
import assert from 'node:assert/strict';
import { diagnosisSchema } from './schemas';
import { patientAllergiesSchema } from './patient-allergies';
import { patientFormDefaults } from './patient-edit-session';
import { toFhirMedicationStatement, toFhirCondition } from './fhir/clinical-adapter';

const attestation = { status: 'reported', by: 'caregiver' } as const;
const diagnosis = { code: '', system: '', description: 'Asma', date: '2026-01-01', attestation };
const allergy = { substance: 'Polline', attestation };
test('il modulo conserva la provenienza delle diagnosi', () => {
    assert.deepEqual(diagnosisSchema.parse(diagnosis).attestation, attestation);
    assert.deepEqual(patientFormDefaults({ diagnoses: [diagnosis] }).diagnoses[0]?.attestation, attestation);
});
test('il modulo apre le allergie riferite', () => {
    assert.deepEqual(patientAllergiesSchema.parse([allergy]), [allergy]);
    assert.deepEqual(patientFormDefaults({ allergies: [allergy] }).allergies, [allergy]);
});
test('FHIR distingue i sospetti dalle voci storiche', () => {
    for (const status of ['reported', 'to_verify'] as const) {
        assert.equal(toFhirCondition({ ...diagnosis, attestation: { status } }, 'Patient/1', 0).verificationStatus?.coding?.[0]?.code, 'unconfirmed');
    }
});
test('FHIR esporta la segnalazione senza inventare un inizio', () => {
    const result = toFhirMedicationStatement({ id: 't', patientId: '1', status: 'active', drugName: 'A', dosage: '1', startDate: null,
        reportedOn: '2026-12-12', reportSource: 'patient' }, 'Patient/1');
    assert.equal(result.effectivePeriod, undefined);
    assert.equal(result.dateAsserted?.slice(0, 10), '2026-12-12');
});
