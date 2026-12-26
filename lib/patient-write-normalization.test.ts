import { demoIdentifier } from './fixtures/demo-identifiers.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import {
    normalizePatientCreateInput,
    normalizePatientUpdateInput,
} from './patient-write-normalization';

test('normalizePatientCreateInput stringifies structured fields and sets defaults', () => {
    const now = new Date('2026-03-18T10:00:00.000Z');
    const result = normalizePatientCreateInput({
        firstName: 'Qax',
        lastName: 'Zexample',
        taxCode: demoIdentifier(1),
        birthDate: '1980-01-01',
        exemptions: ['E01'],
        diagnoses: [{ code: 'A00', description: 'Diag' }],
        notes: '',
        isArchived: true,
    }, {
        id: 'pat-1',
        ambulatoryId: 'amb-1',
        allowArchivedOnCreate: false,
        now,
    });

    assert.equal(result.ok, true);
    if (!result.ok) return;

    assert.equal(result.values.id, 'pat-1');
    assert.equal(result.values.ambulatoryId, 'amb-1');
    assert.equal(result.values.version, 1);
    assert.equal(result.values.isArchived, false);
    assert.equal(result.values.notes, null);
    assert.equal(result.values.exemptions, JSON.stringify(['E01']));
    assert.equal(result.values.diagnoses, JSON.stringify([{ code: 'A00', description: 'Diag' }]));
    assert.equal(result.values.birthDate?.toISOString(), '1980-01-01T00:00:00.000Z');
    assert.equal(result.values.createdAt?.toISOString(), now.toISOString());
    assert.equal(result.values.updatedAt?.toISOString(), now.toISOString());
});

test('normalizePatientCreateInput rejects invalid birthDate', () => {
    const result = normalizePatientCreateInput({
        firstName: 'Qax',
        lastName: 'Zexample',
        taxCode: demoIdentifier(1),
        birthDate: 'not-a-date',
    }, {
        id: 'pat-1',
    });

    assert.deepEqual(result, {
        ok: false,
        error: 'Invalid birthDate',
    });
});

test('normalizePatientUpdateInput treats empty birthDate as null and increments version', () => {
    const now = new Date('2026-03-18T11:00:00.000Z');
    const result = normalizePatientUpdateInput({
        version: 7,
        birthDate: '',
        firstName: 'Updated',
    }, {
        expectedVersion: 7,
        now,
    });

    assert.equal(result.ok, true);
    if (!result.ok) return;

    assert.equal(result.values.firstName, 'Updated');
    assert.equal(result.values.birthDate, null);
    assert.equal(result.values.version, 8);
    assert.equal(result.values.updatedAt?.toISOString(), now.toISOString());
});

test('normalizePatientUpdateInput preserves omitted structured fields and stringifies provided arrays', () => {
    const omitted = normalizePatientUpdateInput({
        version: 3,
        statusReason: null,
    }, {
        expectedVersion: 3,
    });

    assert.equal(omitted.ok, true);
    if (omitted.ok) {
        assert.equal('exemptions' in omitted.values, false);
        assert.equal('diagnoses' in omitted.values, false);
        assert.equal(omitted.values.statusReason, null);
    }

    const provided = normalizePatientUpdateInput({
        version: 3,
        exemptions: ['E01', 'E02'],
        diagnoses: [{ code: 'B00' }],
    }, {
        expectedVersion: 3,
    });

    assert.equal(provided.ok, true);
    if (!provided.ok) return;

    assert.equal(provided.values.exemptions, JSON.stringify(['E01', 'E02']));
    assert.equal(provided.values.diagnoses, JSON.stringify([{ code: 'B00' }]));
});

test('normalizePatientUpdateInput clears nullable string fields when null is sent', () => {
    const result = normalizePatientUpdateInput({
        version: 5,
        address: null,
        phone: null,
        caregiver: null,
        notes: null,
        aiSummary: null,
        documentInsights: null,
        monitoringProfile: null,
        statusReason: null,
        archiveReason: null,
        archiveNote: null,
        ambulatoryId: null,
    }, {
        expectedVersion: 5,
    });

    assert.equal(result.ok, true);
    if (!result.ok) return;

    assert.equal(result.values.address, null);
    assert.equal(result.values.phone, null);
    assert.equal(result.values.caregiver, null);
    assert.equal(result.values.notes, null);
    assert.equal(result.values.aiSummary, null);
    assert.equal(result.values.documentInsights, null);
    assert.equal(result.values.monitoringProfile, null);
    assert.equal(result.values.statusReason, null);
    assert.equal(result.values.archiveReason, null);
    assert.equal(result.values.archiveNote, null);
    assert.equal(result.values.ambulatoryId, null);
    assert.equal(result.values.version, 6);
});

test('normalizePatientUpdateInput accepts archive reason fields', () => {
    const result = normalizePatientUpdateInput({
        version: 5,
        isArchived: true,
        archiveReason: 'assigned_mmg',
        archiveNote: 'Cambio medico',
    }, {
        expectedVersion: 5,
    });

    assert.equal(result.ok, true);
    if (!result.ok) return;

    assert.equal(result.values.isArchived, true);
    assert.equal(result.values.archiveReason, 'assigned_mmg');
    assert.equal(result.values.archiveNote, 'Cambio medico');
});

test('normalizePatientUpdateInput clears archive reason fields on unarchive', () => {
    const result = normalizePatientUpdateInput({
        version: 5,
        isArchived: false,
    }, {
        expectedVersion: 5,
    });

    assert.equal(result.ok, true);
    if (!result.ok) return;

    assert.equal(result.values.isArchived, false);
    assert.equal(result.values.archiveReason, null);
    assert.equal(result.values.archiveNote, null);
});

test('normalizePatientUpdateInput leaves omitted nullable fields untouched', () => {
    const result = normalizePatientUpdateInput({
        version: 5,
        address: 'Via Demo 1',
    }, {
        expectedVersion: 5,
    });

    assert.equal(result.ok, true);
    if (!result.ok) return;

    assert.equal(result.values.address, 'Via Demo 1');
    assert.equal(result.values.phone, undefined);
    assert.equal(result.values.caregiver, undefined);
    assert.equal(result.values.notes, undefined);
});

test('normalizePatientUpdateInput rejects invalid birthDate and empty payloads', () => {
    const invalidBirthDate = normalizePatientUpdateInput({
        version: 4,
        birthDate: 'bad-date',
    }, {
        expectedVersion: 4,
    });

    assert.deepEqual(invalidBirthDate, {
        ok: false,
        error: 'Invalid birthDate',
    });

    const noOp = normalizePatientUpdateInput({
        version: 4,
    }, {
        expectedVersion: 4,
    });

    assert.deepEqual(noOp, {
        ok: false,
        error: 'No valid fields to update',
    });
});

test('create identity validates before fallback and preserves opaque strings exactly', () => {
    let generated = 0;
    const options = { id: () => { generated++; return 'synthetic-generated-id'; } };
    for (const id of [42, null, false, {}, [], '', '   ', '\t\n', undefined]) {
        assert.deepEqual(normalizePatientCreateInput({ id }, options), { ok: false, error: 'Invalid id' });
    }
    assert.equal(generated, 0);
    const opaque = normalizePatientCreateInput({ id: ' opaque ID / 42 ', firstName: 'Qax', lastName: 'Sintetica', taxCode: demoIdentifier(1) }, options);
    assert(opaque.ok); assert.equal(opaque.values.id, ' opaque ID / 42 ');
    assert.equal(generated, 0);
    const omitted = normalizePatientCreateInput({ firstName: 'Qax', lastName: 'Sintetica', taxCode: demoIdentifier(1) }, options);
    assert(omitted.ok); assert.equal(omitted.values.id, 'synthetic-generated-id');
    assert.equal(generated, 1);
});

test('allergies: create/update accept only sealed data or null, omission preserves the field', () => {
    const sealed = 'ENC:c3ludGhldGlj:aW5wdXQ=';
    const create = normalizePatientCreateInput({ firstName: 'Qax', lastName: 'Sintetica', taxCode: 'SYNTHETIC', allergies: sealed }, { id: 'synthetic-allergy' });
    assert.equal(create.ok, true);
    if (create.ok) assert.equal(Reflect.get(create.values, 'allergies'), sealed);
    for (const allergies of [sealed, null]) {
        const result = normalizePatientUpdateInput({ allergies }, { expectedVersion: 2 });
        assert.equal(result.ok, true);
        if (result.ok) assert.equal(Reflect.get(result.values, 'allergies'), allergies);
    }
    const omitted = normalizePatientUpdateInput({ notes: null }, { expectedVersion: 2 });
    assert.ok(omitted.ok && !Object.hasOwn(omitted.values, 'allergies'));
    for (const allergies of [[{ substance: 'Amoxicillina' }], 'Amoxicillina', 'ENC:broken', {}, false]) {
        const result = normalizePatientUpdateInput({ allergies, firstName: 'Qax' }, { expectedVersion: 2 });
        assert.equal(result.ok, false, 'invalid allergy input must reject the entire update');
        assert.equal(normalizePatientCreateInput({ firstName: 'Qax', lastName: 'Sintetica', taxCode: 'SYNTHETIC', allergies }, { id: 'synthetic-allergy' }).ok, false);
    }
});

test('creating a patient formats names, and updates keep the supplied spelling or omit untouched names', () => {
    const names = { firstName: 'xalphà', lastName: 'ZcRecord' };
    const created = normalizePatientCreateInput({ ...names, identifierType: 'none', birthYear: 1985 }, { id: 'synthetic-name' });
    assert.ok(created.ok);
    assert.equal(created.values.firstName, 'Xalphà');
    assert.equal(created.values.lastName, 'ZcRecord');
    const edited = normalizePatientUpdateInput(names, { expectedVersion: 1 });
    assert.ok(edited.ok);
    assert.equal(edited.values.firstName, names.firstName);
    assert.equal(edited.values.lastName, names.lastName);
    const unrelated = normalizePatientUpdateInput({ isAdi: true }, { expectedVersion: 1 });
    assert.ok(unrelated.ok);
    assert.equal(unrelated.values.firstName, undefined);
    assert.equal(unrelated.values.lastName, undefined);
});
