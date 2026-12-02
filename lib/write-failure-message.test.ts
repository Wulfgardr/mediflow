import test from 'node:test';
import assert from 'node:assert/strict';
import { ApiConflictError } from './db';
import { LEGACY_REVISION_MESSAGE } from './diary-revision-envelope';
import { LOCKED_FIELD_WRITE_MESSAGE } from './locked-field-write-admission';
import { PATIENT_IDENTIFIER_DUPLICATE, PatientIdentifierConflictError } from './patient-identity';
import { buildVersionConflictPayload } from './version-concurrency';
import { PROSTHETICS_WRITE_REFUSALS } from './reference-data/prosthetics-catalog-contract';
import { WRITE_CONFLICT_MESSAGE, writeFailureMessage } from './write-failure-message';

const FALLBACK = 'Voce non salvata. Riprova.';

test('technical write failures fall back to the module sentence', () => {
    for (const error of [
        new Error('Failed to add item: 500 Internal Server Error - {"error":"SQLITE_CONSTRAINT"}'),
        new Error('Failed to update item'),
        new Error('Failed to delete item: 400 Bad Request'),
        new Error('Encryption key unavailable for patients.notes'),
        new TypeError('Failed to fetch'),
        new Error(''),
        'Failed to add item',
        { message: LOCKED_FIELD_WRITE_MESSAGE },
        null,
    ]) assert.equal(writeFailureMessage(error, FALLBACK), FALLBACK);
});

test('refusals written for the doctor stay readable', () => {
    assert.equal(writeFailureMessage(new Error(LOCKED_FIELD_WRITE_MESSAGE), FALLBACK), LOCKED_FIELD_WRITE_MESSAGE);
    assert.equal(writeFailureMessage(new Error(LEGACY_REVISION_MESSAGE), FALLBACK), LEGACY_REVISION_MESSAGE);
    for (const message of Object.values(PROSTHETICS_WRITE_REFUSALS)) {
        assert.equal(writeFailureMessage(new Error(message), FALLBACK), message);
    }
    assert.equal(writeFailureMessage(new PatientIdentifierConflictError(), FALLBACK), PATIENT_IDENTIFIER_DUPLICATE.error);
});

test('a version conflict reads as a short Italian sentence', () => {
    const conflict = new ApiConflictError(buildVersionConflictPayload('patient', 3, 'synthetic-patient', null));
    assert.equal(writeFailureMessage(conflict, FALLBACK), WRITE_CONFLICT_MESSAGE);
});
