import test from 'node:test';
import assert from 'node:assert/strict';
import { z } from 'zod';
import { diagnosisSchema } from './schemas';
import { patientAllergiesSchema } from './patient-allergies';
import { patientFormDefaults } from './patient-edit-session';
import { PatientEditSession, type PatientEditPort } from './patient-edit-session';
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
    assert.equal(toFhirCondition({ ...diagnosis, attestation: { status: 'reported', by: 'clinician' } }, 'Patient/1', 0).verificationStatus, undefined);
});
test('FHIR esporta la segnalazione senza inventare un inizio', () => {
    const result = toFhirMedicationStatement({ id: 't', patientId: '1', status: 'active', drugName: 'A', dosage: '1', startDate: null,
        reportedOn: '2026-12-12', reportSource: 'patient' }, 'Patient/1');
    assert.equal(result.effectivePeriod, undefined);
    assert.equal(result.dateAsserted?.slice(0, 10), '2026-12-12');
});

for (const [name, change, expected] of [
    ['il codice aggiunto conserva la provenienza', { code: 'CA23', system: 'ICD-11' }, { status: 'reported', by: 'caregiver', evidence: { attachmentId: 'a', quote: 'Asma nota' } }],
    ['il nome cambiato toglie la provenienza', { description: 'Rinite' }, undefined],
    ['il nome cambiato conserva la nuova scelta senza citazione', { description: 'Rinite', attestation: { status: 'to_verify', by: 'caregiver', evidence: { attachmentId: 'a', quote: 'Asma nota' } } }, { status: 'to_verify', by: 'caregiver' }],
] as const) test(name, async () => {
    const stored = { ...diagnosis, id: 'd', attestation: { ...attestation, evidence: { attachmentId: 'a', quote: 'Asma nota' } } };
    const session = new PatientEditSession({ id: 'synthetic', version: 1, checkups: [], diagnoses: [stored] });
    const draft = session.getDefaultValues();
    const written: Record<string, unknown>[] = [];
    const refused = async () => { throw new Error('nessun controllo da scrivere'); };
    const port: PatientEditPort = { updatePatient: async (_id, value) => { written.push(structuredClone(value)); },
        updateCheckup: refused, deleteCheckup: refused, createCheckup: refused };
    await session.submit({ ...draft, checkups: [], diagnoses: [{ ...draft.diagnoses[0]!, ...change }] }, port, () => 'nuovo');
    assert.deepEqual(z.array(diagnosisSchema).parse(written[0]?.diagnoses)[0]?.attestation, expected);
});
