import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const directory = mkdtempSync(join(tmpdir(), 'mediflow-service-prescription-set-'));
process.env.MEDIFLOW_DATA_DIR = directory;
process.env.MEDIFLOW_E2E_DISABLE_LEGACY_COPY = '1';
const { dbServer, openDbServer } = await import('./db-server.ts');
openDbServer();
const fixture = await import('./test-fixtures/clinical-writer-composition.ts');
const writers = await import('./service-prescription-write.ts');
const { LOCKED_DATA_PLACEHOLDER } = await import('./locked-field-guard.ts');
fixture.seedComposition();
test.after(() => { dbServer.$client.close(); rmSync(directory, { recursive: true, force: true }); });

const context = { request: new Request('http://127.0.0.1/synthetic-service-prescription-set'), session: fixture.session };
const tables = ['service_prescriptions', 'service_prescription_items', 'audit_events'] as const;
const snapshot = () => tables.map(table => dbServer.$client.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all());
const counts = () => snapshot().map(rows => rows.length);
const grownSince = (before: number[]) => counts().map((count, index) => count - (before[index] ?? 0));
const auditFor = (ids: string[]) => dbServer.$client.prepare<string[], { type: string; id: string }>(
    `SELECT event_type AS type, subject_ref AS id FROM audit_events WHERE subject_ref IN (${ids.map(() => '?').join(',')}) ORDER BY rowid`).all(...ids);

function entry(prefix: string, serviceCode: string, item: Record<string, unknown> = {}) {
    return {
        prescription: { id: prefix, patientId: fixture.patientId, prescribedAt: '2026-11-28', status: 'prescribed', category: 'lab',
            codeSystem: 'REGIONAL_PRESTAZIONI', serviceCode, serviceName: `ENC:synthetic:${serviceCode}`, source: 'manual' },
        item: { id: `${prefix}-item`, patientId: fixture.patientId, prescriptionId: prefix, ordinal: 0, status: 'prescribed', category: 'lab',
            codeSystem: 'REGIONAL_PRESTAZIONI', serviceCode, serviceName: `ENC:synthetic:${serviceCode}`, matchStatus: 'manual', ...item },
    };
}

test('one gesture writes every prescription with its item and their audits in one commit', async () => {
    const before = counts();
    const body = { entries: [entry('set-commit-a', '95.11'), entry('set-commit-b', '90.28.1')] };
    const result = await writers.createHostServicePrescriptionSet(context, body);
    assert.equal(result.status, 201);
    assert.deepEqual(result.value, { replayed: false, entries: [
        { prescriptionId: 'set-commit-a', itemIds: ['set-commit-a-item'] }, { prescriptionId: 'set-commit-b', itemIds: ['set-commit-b-item'] }] });
    assert.deepEqual(grownSince(before), [2, 2, 4]);
    assert.deepEqual(auditFor(['set-commit-a', 'set-commit-a-item', 'set-commit-b', 'set-commit-b-item']), [
        { type: 'service.prescription.created', id: 'set-commit-a' }, { type: 'service.prescription_item.created', id: 'set-commit-a-item' },
        { type: 'service.prescription.created', id: 'set-commit-b' }, { type: 'service.prescription_item.created', id: 'set-commit-b-item' }]);
});

test('resending a gesture whose answer was lost returns the same receipt and writes nothing', async () => {
    const body = { entries: [entry('set-replay-a', '95.11'), entry('set-replay-b', '90.28.1')] };
    const first = await writers.createHostServicePrescriptionSet(context, body);
    assert.equal(first.status, 201);
    const committed = snapshot();
    const replay = await writers.createHostServicePrescriptionSet(context, body);
    assert.equal(replay.status, 200);
    assert.deepEqual(replay.value, { ...first.value, replayed: true });
    assert.deepEqual(snapshot(), committed);
});

test('a refused item of the last entry leaves no prescription, no item and no audit of the gesture', async () => {
    const before = snapshot();
    const body = { entries: [entry('set-refused-a', '95.11'), entry('set-refused-b', '90.28.1', { status: 'not-a-status' })] };
    const result = await writers.createHostServicePrescriptionSet(context, body);
    assert.equal(result.status, 400);
    assert.deepEqual(snapshot(), before);
    const retried = await writers.createHostServicePrescriptionSet(context, { entries: [entry('set-refused-a', '95.11'), entry('set-refused-b', '90.28.1')] });
    assert.equal(retried.status, 201, 'nothing of the refused gesture blocks the corrected one');
});

test('a refused item of a single entry leaves its prescription unwritten', async () => {
    const before = snapshot();
    const result = await writers.createHostServicePrescriptionSet(context, { entries: [entry('set-single', '95.11', { matchStatus: 'not-a-match' })] });
    assert.equal(result.status, 400);
    assert.deepEqual(snapshot(), before);
});

for (const timing of ['BEFORE', 'AFTER'] as const) {
    test(`a failing item audit ${timing} rolls back the prescriptions already written in the same gesture`, async () => {
        const before = snapshot();
        dbServer.$client.exec(`CREATE TRIGGER synthetic_set_item_audit_failure ${timing} INSERT ON audit_events WHEN NEW.subject_ref='set-audit-b-item' BEGIN SELECT RAISE(ABORT, 'SYNTHETIC_SET_AUDIT_FAILURE'); END`);
        try {
            await assert.rejects(writers.createHostServicePrescriptionSet(context, { entries: [entry('set-audit-a', '95.11'), entry('set-audit-b', '90.28.1')] }),
                /SYNTHETIC_SET_AUDIT_FAILURE/);
        } finally {
            dbServer.$client.exec('DROP TRIGGER synthetic_set_item_audit_failure');
        }
        assert.deepEqual(snapshot(), before);
    });
}

test('ids already used by another write are a conflict, not a replay', async () => {
    assert.equal((await writers.createHostServicePrescription(context, entry('set-taken', '95.11').prescription)).status, 201);
    const before = snapshot();
    const result = await writers.createHostServicePrescriptionSet(context, { entries: [entry('set-taken', '95.11'), entry('set-fresh', '90.28.1')] });
    assert.equal(result.status, 409);
    assert.deepEqual(snapshot(), before);
});

test('a resent gesture that names another service under the same ids is a conflict', async () => {
    assert.equal((await writers.createHostServicePrescriptionSet(context, { entries: [entry('set-changed', '95.11')] })).status, 201);
    const before = snapshot();
    const result = await writers.createHostServicePrescriptionSet(context, { entries: [entry('set-changed', '90.28.1')] });
    assert.equal(result.status, 409);
    assert.deepEqual(snapshot(), before);
});

test('incoherent gestures are refused before any write', async () => {
    const before = snapshot();
    const otherPatient = entry('set-other-patient', '90.28.1');
    otherPatient.prescription.patientId = 'synthetic-other-patient';
    const wrongParent = entry('set-wrong-parent', '95.11', { prescriptionId: 'set-commit-a' });
    const duplicated = entry('set-duplicate', '95.11');
    for (const body of [{ entries: [] }, { entries: [entry('set-mixed', '95.11'), otherPatient] }, { entries: [wrongParent] },
        { entries: [duplicated, duplicated] }, { entries: [entry('set-extra', '95.11')], extra: true }]) {
        assert.equal((await writers.createHostServicePrescriptionSet(context, body)).status, 400, JSON.stringify(body).slice(0, 80));
    }
    const missing = entry('set-missing-patient', '95.11');
    missing.prescription.patientId = 'synthetic-missing-patient';
    assert.equal((await writers.createHostServicePrescriptionSet(context, { entries: [missing] })).status, 400, 'an item naming another patient');
    missing.item.patientId = 'synthetic-missing-patient';
    assert.equal((await writers.createHostServicePrescriptionSet(context, { entries: [missing] })).status, 404);
    assert.deepEqual(snapshot(), before);
});

function withItems(prefix: string, names: string[], item: (index: number) => Record<string, unknown> = () => ({})) {
    return {
        prescription: { id: prefix, patientId: fixture.patientId, prescribedAt: '2026-11-28', status: 'prescribed', category: 'lab',
            serviceName: `ENC:synthetic:${prefix}`, clinicalQuestion: 'ENC:synthetic:question', source: 'manual' },
        items: names.map((name, index) => ({ id: `${prefix}-item-${index}`, patientId: fixture.patientId, prescriptionId: prefix, ordinal: index,
            status: 'prescribed', category: 'lab', serviceName: `ENC:synthetic:${name}`, matchStatus: 'unmatched', ...item(index) })),
    };
}

function itemAt(sent: ReturnType<typeof withItems>, index: number) {
    const item = sent.items[index];
    if (!item) throw new Error(`Item ${index} missing`);
    return item;
}

const rowsOf = (prescriptionId: string) => ({
    prescriptions: dbServer.$client.prepare('SELECT id, patient_id, service_name, clinical_question, version FROM service_prescriptions WHERE id = ?').all(prescriptionId),
    items: dbServer.$client.prepare('SELECT id, patient_id, prescription_id, ordinal, service_name, version FROM service_prescription_items WHERE prescription_id = ? ORDER BY ordinal').all(prescriptionId),
});

test('one prescription with all its items and their audits is written in one commit and read back whole', async () => {
    const before = counts();
    const body = { entries: [withItems('items-commit', ['uno', 'due', 'tre'])] };
    const result = await writers.createHostServicePrescriptionSet(context, body);
    assert.equal(result.status, 201);
    assert.deepEqual(result.value, { replayed: false, entries: [
        { prescriptionId: 'items-commit', itemIds: ['items-commit-item-0', 'items-commit-item-1', 'items-commit-item-2'] }] });
    assert.deepEqual(grownSince(before), [1, 3, 4]);
    assert.deepEqual(rowsOf('items-commit'), {
        prescriptions: [{ id: 'items-commit', patient_id: fixture.patientId, service_name: 'ENC:synthetic:items-commit', clinical_question: 'ENC:synthetic:question', version: 1 }],
        items: ['uno', 'due', 'tre'].map((name, index) => ({ id: `items-commit-item-${index}`, patient_id: fixture.patientId,
            prescription_id: 'items-commit', ordinal: index, service_name: `ENC:synthetic:${name}`, version: 1 })),
    });
    const listed = await writers.listServicePrescriptionItems({ prescriptionId: 'items-commit' });
    assert.deepEqual(listed.map(item => item.id), ['items-commit-item-0', 'items-commit-item-1', 'items-commit-item-2']);
    assert.deepEqual(auditFor(['items-commit', 'items-commit-item-0', 'items-commit-item-1', 'items-commit-item-2']).map(event => event.type), [
        'service.prescription.created', 'service.prescription_item.created', 'service.prescription_item.created', 'service.prescription_item.created']);
});

test('a refused item among several leaves the prescription and its other items unwritten', async () => {
    const before = snapshot();
    const refused = withItems('items-refused', ['uno', 'due', 'tre'], index => index === 1 ? { status: 'not-a-status' } : {});
    assert.equal((await writers.createHostServicePrescriptionSet(context, { entries: [refused] })).status, 400);
    assert.deepEqual(snapshot(), before);
    assert.equal((await writers.createHostServicePrescriptionSet(context, { entries: [withItems('items-refused', ['uno', 'due', 'tre'])] })).status, 201,
        'nothing of the refused gesture blocks the corrected one under the same ids');
});

test('a storage failure on a later item rolls back the prescription, the earlier items and their audits', async () => {
    const before = snapshot();
    dbServer.$client.exec("CREATE TRIGGER synthetic_items_failure BEFORE INSERT ON service_prescription_items WHEN NEW.id='items-fault-item-2' BEGIN SELECT RAISE(ABORT, 'SYNTHETIC_ITEM_FAILURE'); END");
    try {
        await assert.rejects(writers.createHostServicePrescriptionSet(context, { entries: [withItems('items-fault', ['uno', 'due', 'tre'])] }), /SYNTHETIC_ITEM_FAILURE/);
    } finally {
        dbServer.$client.exec('DROP TRIGGER synthetic_items_failure');
    }
    assert.deepEqual(snapshot(), before);
    assert.deepEqual(rowsOf('items-fault'), { prescriptions: [], items: [] });
});

test('a lost answer resent, or the same gesture sent twice at once, writes the prescription and its items once', async () => {
    const body = { entries: [withItems('items-replay', ['uno', 'due'])] };
    const [first, second] = await Promise.all([writers.createHostServicePrescriptionSet(context, body), writers.createHostServicePrescriptionSet(context, body)]);
    assert.deepEqual([first.status, second.status], [201, 200]);
    assert.deepEqual(second.value, { ...first.value, replayed: true });
    const committed = snapshot();
    const resent = await writers.createHostServicePrescriptionSet(context, body);
    assert.equal(resent.status, 200);
    assert.deepEqual(snapshot(), committed);
    assert.equal(rowsOf('items-replay').items.length, 2);
});

test('a resent gesture that adds or moves an item under the same ids is a conflict', async () => {
    assert.equal((await writers.createHostServicePrescriptionSet(context, { entries: [withItems('items-changed', ['uno', 'due'])] })).status, 201);
    const before = snapshot();
    const more = withItems('items-changed', ['uno', 'due', 'tre']);
    const moved = withItems('items-changed', ['uno', 'due']);
    itemAt(moved, 1).id = 'items-commit-item-0';
    for (const entry of [more, moved]) {
        assert.equal((await writers.createHostServicePrescriptionSet(context, { entries: [entry] })).status, 409);
    }
    assert.deepEqual(snapshot(), before);
});

test('a resent gesture is a replay only when the prescription and every item are stored exactly as sent', async () => {
    const changes: Record<string, (sent: ReturnType<typeof withItems>) => void> = {
        name: sent => { itemAt(sent, 1).serviceName = 'ENC:synthetic:changed'; },
        code: sent => { Object.assign(itemAt(sent, 1), { serviceCode: '90.28.1' }); },
        question: sent => { sent.prescription.clinicalQuestion = 'ENC:synthetic:changed'; },
        date: sent => { sent.prescription.prescribedAt = '2026-10-10'; },
        order: sent => { itemAt(sent, 1).ordinal = 0; itemAt(sent, 0).ordinal = 1; },
        subset: sent => { sent.items.pop(); },
    };
    for (const [which, change] of Object.entries(changes)) {
        const sent = withItems(`items-exact-${which}`, ['uno', 'due']);
        assert.equal((await writers.createHostServicePrescriptionSet(context, { entries: [sent] })).status, 201);
        const before = snapshot();
        const resent = structuredClone(sent);
        change(resent);
        assert.equal((await writers.createHostServicePrescriptionSet(context, { entries: [resent] })).status, 409, which);
        assert.deepEqual(snapshot(), before);
    }
    const single = entry('set-exact-single', '95.11');
    assert.equal((await writers.createHostServicePrescriptionSet(context, { entries: [single] })).status, 201);
    const before = snapshot();
    const question = { ...single, prescription: { ...single.prescription, clinicalQuestion: 'ENC:synthetic:changed' } };
    assert.equal((await writers.createHostServicePrescriptionSet(context, { entries: [question] })).status, 409);
    assert.equal((await writers.createHostServicePrescriptionSet(context, { entries: [single] })).status, 200);
    assert.deepEqual(snapshot(), before);
});

test('incoherent prescriptions with items are refused before any write', async () => {
    const before = snapshot();
    const otherPatientItem = withItems('items-other-patient', ['uno', 'due'], index => index === 1 ? { patientId: 'synthetic-other-patient' } : {});
    const wrongParent = withItems('items-wrong-parent', ['uno', 'due'], index => index === 1 ? { prescriptionId: 'items-commit' } : {});
    const duplicated = withItems('items-duplicated', ['uno', 'due'], () => ({ id: 'items-duplicated-item' }));
    const missingId = withItems('items-missing-id', ['uno'], () => ({ id: undefined }));
    const tooMany = withItems('items-too-many', Array.from({ length: 51 }, (_, index) => `voce-${index}`));
    const halfLimit = Array.from({ length: 26 }, (_, index) => `voce-${index}`);
    const tooManyAcross = [withItems('items-across-a', halfLimit), withItems('items-across-b', halfLimit)];
    const bothShapes = { ...withItems('items-both', ['uno']), item: entry('items-both', '95.11').item };
    for (const body of [{ entries: [otherPatientItem] }, { entries: [wrongParent] }, { entries: [duplicated] }, { entries: [missingId] },
        { entries: [tooMany] }, { entries: tooManyAcross }, { entries: [bothShapes] }, { entries: [{ ...withItems('items-empty', []) }] }]) {
        assert.equal((await writers.createHostServicePrescriptionSet(context, body)).status, 400, JSON.stringify(body).slice(0, 80));
    }
    const lockedItem = withItems('items-locked', ['uno', 'due'], index => index === 1 ? { serviceName: LOCKED_DATA_PLACEHOLDER } : {});
    assert.equal((await writers.createHostServicePrescriptionSet(context, { entries: [lockedItem] })).status, 400);
    const missingPatient = withItems('items-missing-patient', ['uno']);
    missingPatient.prescription.patientId = 'synthetic-missing-patient';
    for (const item of missingPatient.items) item.patientId = 'synthetic-missing-patient';
    assert.equal((await writers.createHostServicePrescriptionSet(context, { entries: [missingPatient] })).status, 404);
    assert.deepEqual(snapshot(), before);
});
