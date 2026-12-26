import { demoIdentifier } from './fixtures/demo-identifiers.mjs';
import assert from 'node:assert/strict';
import test from 'node:test';
import { PatientEditSession, type PatientEditPort, type PatientEditRecord } from './patient-edit-session.ts';
import { patientSchema } from './schemas.ts';
import { WHO_LOCAL_BINDING_ID } from './reference-data/icd11-who-local-contract.ts';
import { normalizePatientUpdateInput } from './patient-write-normalization.ts';
import { revivePatientStructuredFields } from './patient-structured-fields.ts';

// Real application schema, not a surrogate parser. All fixture values are synthetic.
function fixture(): PatientEditRecord {
    return {
        id: 'synthetic-schema-patient', version: 3,
        firstName: 'Test', lastName: 'Fixture', taxCode: demoIdentifier(1),
        birthDate: new Date('1980-02-03T12:34:56.789Z'),
        diagnoses: [{ system: 'ICD-11', code: 'TEST-A', description: 'Synthetic diagnosis', date: new Date('2020-01-02T12:34:56.789Z') }],
        checkups: [{ id: 'synthetic-schema-checkup', patientId: 'synthetic-schema-patient', version: 5,
            date: new Date('2030-02-03T12:34:56.789Z'), title: 'Synthetic follow-up', notes: null,
            status: 'pending', source: 'manual' }],
    };
}
function recorder() {
    const calls: Array<{ kind: string; id: string; changes?: unknown; version?: number }> = [];
    const port: PatientEditPort = {
        async updatePatient(id, changes) { calls.push({ kind: 'patient', id, changes: structuredClone(changes) }); },
        async updateCheckup(id, changes) { calls.push({ kind: 'checkup', id, changes: structuredClone(changes) }); },
        async deleteCheckup(id, version) { calls.push({ kind: 'delete', id, version }); },
        async createCheckup(item) { calls.push({ kind: 'create', id: item.id, changes: structuredClone(item) }); return item.id; },
    };
    return { calls, port };
}
const newId = () => 'synthetic-schema-created';
function withNewId<T>(rows: T[], position: number) {
    return rows.map((row, index) => index === position ? { ...row, id: newId() } : row);
}

for (const emptySource of [{ reference: null }, { canonicalUri: null }, { canonicalUri: null, reference: null }]) {
    for (const edit of ['none', 'name', 'diagnosis', 'append', 'remove']) {
        test(`native null provenance round-trips through web editing (${JSON.stringify(emptySource)}, ${edit})`, async () => {
            const record = fixture();
            record.diagnoses = [{ ...record.diagnoses![0], ...emptySource }];
            const session = new PatientEditSession(record); const memory = recorder();
            const draft = session.getDefaultValues();
            assert.deepEqual(Object.keys(draft.diagnoses[0]), ['code', 'description', 'system', 'date']);
            if (edit === 'name') draft.firstName = 'Updated';
            if (edit === 'diagnosis') draft.diagnoses[0].description = 'Updated synthetic diagnosis';
            if (edit === 'append') draft.diagnoses.push({ ...draft.diagnoses[0], code: 'TEST-B' });
            if (edit === 'remove') draft.diagnoses = [];
            const parsed = patientSchema.parse(draft);
            await session.submit(parsed, memory.port, newId);
            assert.equal(memory.calls.length, edit === 'none' ? 0 : 1);
            const changes = memory.calls[0]?.changes as Record<string, unknown> | undefined;
            if (edit === 'name') assert.deepEqual(changes, { version: 3, firstName: 'Updated' });
            let reread = structuredClone(record);
            if (changes) {
                const normalized = normalizePatientUpdateInput(changes, { expectedVersion: 3 });
                assert.equal(normalized.ok, true);
                if (!normalized.ok) throw new Error('fixture normalization failed');
                // Drizzle treats undefined update fields as no-ops.
                const written = Object.fromEntries(Object.entries(normalized.values).filter(([, value]) => value !== undefined));
                reread = revivePatientStructuredFields({ ...record, ...written }) as unknown as PatientEditRecord;
            }
            const assigned = edit === 'diagnosis' ? 0 : edit === 'append' ? 1 : -1;
            if (['diagnosis', 'append', 'remove'].includes(edit)) {
                assert.deepEqual(reread.diagnoses, withNewId(parsed.diagnoses, assigned));
                for (const row of reread.diagnoses!) {
                    assert.equal(Object.hasOwn(row, 'canonicalUri'), false);
                    assert.equal(Object.hasOwn(row, 'reference'), false);
                }
            }
            const reopened = new PatientEditSession(reread); const unchanged = recorder();
            assert.deepEqual(reopened.getDefaultValues().diagnoses, withNewId(draft.diagnoses, assigned));
            await reopened.submit(patientSchema.parse(reopened.getDefaultValues()), unchanged.port, newId);
            assert.deepEqual(unchanged.calls, []);
        });
    }
}

test('selected WHO provenance survives schema, edit write normalization, read revival and unchanged reopen', async () => {
    const record = fixture(); const session = new PatientEditSession(record); const memory = recorder();
    const draft = session.getDefaultValues();
    const canonicalUri = 'http:' + '//id.who.int/icd/release/11/2026-01/mms/1000000001';
    const reference = { releaseId: '2026-01' as const, language: 'en' as const, bindingId: WHO_LOCAL_BINDING_ID,
        imageDigest: `sha256:${'a'.repeat(64)}`, datasetSnapshotId: `sha256:${'b'.repeat(64)}` };
    draft.diagnoses[0] = { ...draft.diagnoses[0], code: 'AA00', description: 'Synthetic WHO selection', canonicalUri, reference };
    const parsed = patientSchema.parse(draft);
    assert.equal((await session.submit(parsed, memory.port, newId)).status, 'complete');
    const normalized = normalizePatientUpdateInput(memory.calls[0].changes as Record<string, unknown>, { expectedVersion: 3 });
    assert.equal(normalized.ok, true);
    if (!normalized.ok) throw new Error('fixture normalization failed');
    const reread = revivePatientStructuredFields({ ...record, diagnoses: normalized.values.diagnoses }) as unknown as PatientEditRecord;
    assert.deepEqual(reread.diagnoses![0], { ...parsed.diagnoses[0], id: newId() });
    const reopened = new PatientEditSession(reread); const unchanged = recorder();
    const reparsed = patientSchema.parse(reopened.getDefaultValues());
    await reopened.submit(reparsed, unchanged.port, newId);
    assert.deepEqual(unchanged.calls, []);
    assert.equal(reparsed.diagnoses[0].canonicalUri, canonicalUri);
    assert.deepEqual(reparsed.diagnoses[0].reference, reference);
    for (const row of [
        { ...draft.diagnoses[0], reference: undefined },
        { ...draft.diagnoses[0], reference: null },
        { ...draft.diagnoses[0], canonicalUri: null },
        { ...draft.diagnoses[0], canonicalUri: canonicalUri.replace('2026-01', '2025-01') },
        { ...draft.diagnoses[0], system: 'ICD-10' },
        { ...draft.diagnoses[0], reference: { ...reference, extra: true } },
    ]) assert.equal(patientSchema.safeParse({ ...draft, diagnoses: [row] }).success, false);
});

test('ordinary unchanged save through real patientSchema emits zero writes despite key reordering', async () => {
    const record = fixture(); const session = new PatientEditSession(record); const memory = recorder();
    assert.deepEqual(Object.keys(record.diagnoses![0]), ['system', 'code', 'description', 'date']);
    const parsed = patientSchema.parse(session.getDefaultValues());
    assert.deepEqual(Object.keys(parsed.diagnoses[0]), ['code', 'description', 'system', 'date']);
    assert.ok(parsed.diagnoses[0].date instanceof Date);
    assert.equal(parsed.diagnoses[0].date?.toISOString(), '2020-01-02T12:34:56.789Z');
    assert.deepEqual(await session.submit(parsed, memory.port, newId), { status: 'complete', confirmed: 0, total: 0 });
    assert.deepEqual(memory.calls, []);
});

test('real patientSchema checkup conflict attempts exactly one child write, with no patient PUT first', async () => {
    const session = new PatientEditSession(fixture()); const memory = recorder();
    const parsed = patientSchema.parse(session.getDefaultValues()); parsed.checkups[0].title = 'Reviewed';
    const conflict = new Error('Synthetic stale checkup');
    const port: PatientEditPort = { ...memory.port, async updateCheckup(id, changes) {
        await memory.port.updateCheckup(id, changes); throw conflict;
    } };
    const result = await session.submit(parsed, port, newId);
    assert.deepEqual(result, { status: 'interrupted', confirmed: 0, total: 1, error: conflict });
    assert.deepEqual(memory.calls, [{ kind: 'checkup', id: 'synthetic-schema-checkup', changes: { version: 5, title: 'Reviewed' } }]);
});

for (const date of [new Date('2020-01-02T12:34:56.789Z'), '2020-01-02T14:34:56.789+02:00']) {
    test(`real patientSchema preserves equivalent diagnosis instants: ${String(date)}`, async () => {
        const session = new PatientEditSession(fixture()); const memory = recorder();
        const values = session.getDefaultValues(); const row = values.diagnoses[0];
        const parsed = patientSchema.parse({ ...values, diagnoses: [{ date, description: row.description, code: row.code, system: row.system }] });
        assert.equal(parsed.diagnoses[0].date?.toISOString(), '2020-01-02T12:34:56.789Z');
        assert.deepEqual(await session.submit(parsed, memory.port, newId), { status: 'complete', confirmed: 0, total: 0 });
        assert.deepEqual(memory.calls, []);
    });
}

for (const [field, value] of Object.entries({ code: 'TEST-B', description: 'Changed diagnosis', system: 'ICD-10', date: '2020-01-02T12:34:56.790Z' })) {
    test(`real patientSchema does not hide a genuine diagnosis ${field} edit`, async () => {
        const session = new PatientEditSession(fixture()); const memory = recorder();
        const draft = session.getDefaultValues(); draft.diagnoses[0] = { ...draft.diagnoses[0], [field]: value };
        const parsed = patientSchema.parse(draft);
        assert.deepEqual(await session.submit(parsed, memory.port, newId), { status: 'complete', confirmed: 1, total: 1 });
        assert.deepEqual(memory.calls, [{ kind: 'patient', id: 'synthetic-schema-patient', changes: { version: 3, diagnoses: withNewId(parsed.diagnoses, 0) } }]);
    });
}

test('real patientSchema retains submitted diagnosis order and duplicates', async () => {
    const record = fixture(); record.diagnoses!.push({ ...record.diagnoses![0], code: 'TEST-B' });
    const session = new PatientEditSession(record); const memory = recorder(); const draft = session.getDefaultValues();
    draft.diagnoses.reverse(); draft.diagnoses.push({ ...draft.diagnoses[0] });
    const parsed = patientSchema.parse(draft);
    await session.submit(parsed, memory.port, newId);
    assert.deepEqual(memory.calls, [{ kind: 'patient', id: record.id, changes: { version: 3, diagnoses: withNewId(parsed.diagnoses, 2) } }]);
    assert.deepEqual(parsed.diagnoses.map(row => row.code), ['TEST-B', 'TEST-A', 'TEST-B']);
});

for (const editName of [false, true]) {
    test(`real patientSchema stripping opaque fields does not rewrite diagnoses (name edit: ${editName})`, async () => {
        const record = fixture(); const opaque = { ...record.diagnoses![0], provenance: { source: 'synthetic-document' } };
        record.diagnoses = [opaque]; const session = new PatientEditSession(record); const memory = recorder();
        const parsed = patientSchema.parse({ ...session.getDefaultValues(), diagnoses: [opaque] });
        assert.equal(Object.prototype.hasOwnProperty.call(parsed.diagnoses[0], 'provenance'), false);
        if (editName) parsed.firstName = 'Updated';
        await session.submit(parsed, memory.port, newId);
        assert.deepEqual(memory.calls, editName ? [{ kind: 'patient', id: record.id, changes: { version: 3, firstName: 'Updated' } }] : []);
    });
}

test('real patientSchema addition preserves the opaque fields of retained snapshot diagnoses', async () => {
    const record = fixture(); const opaque = { ...record.diagnoses![0], provenance: { source: 'synthetic-document' } };
    record.diagnoses = [opaque]; const session = new PatientEditSession(record); const memory = recorder();
    const draft = session.getDefaultValues(); draft.diagnoses.unshift({ ...draft.diagnoses[0], code: 'TEST-B' });
    const parsed = patientSchema.parse(draft); await session.submit(parsed, memory.port, newId);
    assert.deepEqual(memory.calls, [{ kind: 'patient', id: record.id, changes: { version: 3, diagnoses: [{ ...parsed.diagnoses[0], id: newId() }, opaque] } }]);
});

test('real patientSchema opaque-row edit is reported before writes, without losing the draft', async () => {
    const record = fixture(); const opaque = { ...record.diagnoses![0], provenance: { source: 'synthetic-document' } };
    record.diagnoses = [opaque]; const session = new PatientEditSession(record); const memory = recorder();
    const parsed = patientSchema.parse(session.getDefaultValues()); parsed.diagnoses[0].description = 'Edited opaque row';
    const before = structuredClone(parsed);
    await assert.rejects(session.submit(parsed, memory.port, newId), /metadati non gestiti/);
    assert.deepEqual(memory.calls, []); assert.equal(session.locked, false); assert.deepEqual(parsed, before);
});

test('reopening and saving a legacy undated diagnosis leaves the archive field untouched', async () => {
    const record = fixture();
    const original = { ...record.diagnoses![0], date: undefined };
    const reread = revivePatientStructuredFields({ ...record, diagnoses: JSON.stringify([original]) }) as unknown as PatientEditRecord;
    const memory = recorder();
    const session = new PatientEditSession(reread);
    const submitted = patientSchema.parse({ ...session.getDefaultValues(), firstName: 'Updated' });
    assert.equal(submitted.diagnoses[0].date, null);
    assert.equal((await session.submit(submitted, memory.port, newId)).status, 'complete');
    assert.deepEqual(memory.calls, [{ kind: 'patient', id: reread.id, changes: { version: 3, firstName: 'Updated' } }]);
});

test('salva il profilo senza ridatare un controllo esistente privo di data', async () => {
    const record = fixture();
    record.checkups[0]!.date = '';
    const session = new PatientEditSession(record);
    const memory = recorder();
    const draft = session.getDefaultValues();
    assert.equal(draft.checkups[0]!.date, '');
    draft.firstName = 'Qakk';
    const parsed = patientSchema.parse(draft);
    await session.submit({ ...record, firstName: parsed.firstName, checkups: [{ ...record.checkups[0]!, date: parsed.checkups[0]!.date }] }, memory.port, newId);
    assert.deepEqual(memory.calls, [{ kind: 'patient', id: record.id, changes: { version: 3, firstName: 'Qakk' } }]);
});

test('il modulo non cancella una data né crea un nuovo controllo senza data', async () => {
    for (const id of ['synthetic-schema-checkup', '']) {
        const record = fixture();
        const session = new PatientEditSession(record);
        const memory = recorder();
        const draft = session.getDefaultValues();
        Object.assign(draft.checkups[0]!, { id, date: '' });
        const date = patientSchema.parse(draft).checkups[0]!.date;
        await assert.rejects(session.submit({ ...record, checkups: [{ ...record.checkups[0]!, id, date }] }, memory.port, newId), /data/i);
        assert.deepEqual(memory.calls, []);
    }
});

test('modificare il telefono lascia intatta la diagnosi descrittiva', async () => {
    const record = fixture();
    record.diagnoses = [{ ...record.diagnoses![0]!, code: '', system: '' }];
    const session = new PatientEditSession(record), memory = recorder();
    const parsed = patientSchema.parse({ ...session.getDefaultValues(), phone: '1234567' });
    const { description, code, system } = parsed.diagnoses[0]!;
    await session.submit({ ...record, phone: parsed.phone!, diagnoses: [{ ...record.diagnoses[0]!, description, code, system }] }, memory.port, newId);
    assert.deepEqual(memory.calls, [{ kind: 'patient', id: record.id, changes: { version: 3, phone: '1234567' } }]);
});
