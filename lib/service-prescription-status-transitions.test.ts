import { installNetworkPatientCookieFixture, syntheticNetworkPatientAuthority } from './network-patient-authority-test-fixture';
import { clearAllSessions } from './security/server-session';
import { bindSyntheticArchiveSessions } from './security/web-auth-lifecycle-owner-test-fixture';
/* WUL-800, coorte 1: passaggi di stato di prescrizioni specialistiche e voci su SQLite reale. */
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import Database from 'better-sqlite3';
import type { ServerSession } from './security/server-session.ts';
import {
    isServicePrescriptionForwardStep,
    isServicePrescriptionTransitionAllowed,
    SERVICE_PRESCRIPTION_TRANSITIONS,
} from './clinical-status-transitions.ts';
import { SERVICE_PRESCRIPTION_STATUSES } from './prescription-domain.ts';

const dir = mkdtempSync(join(process.env.MEDIFLOW_DATA_DIR!, 'service-transitions-'));
process.env.MEDIFLOW_DATA_DIR = dir;
const { dbServer, openDbServer } = await import('./db-server.ts');
openDbServer();
bindSyntheticArchiveSessions('synthetic-session', 'synthetic-native', 'synthetic-local-api');
const { patients, ambulatories, patientsToAmbulatories, servicePrescriptions, servicePrescriptionItems } = await import('./schema.ts');
const cookieState = { cookies: new Map<string, string>() };
const cleanupCookies = installNetworkPatientCookieFixture(dir, cookieState);
const writer = await import('./service-prescription-write.ts');
const sql = new Database(join(dir, 'medical.db'));
let n = 0;
const next = (name: string) => `synthetic-transition-${++n}-${name}`;
const session: ServerSession = {
    id: 'synthetic-session', userId: 'synthetic-user', username: next('username'),
    role: 'admin', authChannel: 'web', createdAt: Date.now(), expiresAt: Date.now() + 60_000,
};
const ambulatoryId = next('ambulatory');
const authority = syntheticNetworkPatientAuthority(dbServer, ambulatoryId, {
    userId: session.userId, clientId: 'synthetic-paired', requestId: 'synthetic-request',
    capabilities: ['network.replica.write-service-prescriptions'],
});
const request = new Request('http://localhost/test', { headers: { ...Object.fromEntries(authority.request.headers), 'x-mediflow-source-surface': 'job' } });
const host = { request, session };
const paired = { request, session: authority.session, pairedClient: authority.pairedClient, scopeAmbulatoryId: ambulatoryId };
cookieState.cookies.set('ambulatory_id', ambulatoryId);
dbServer.insert(ambulatories).values({ id: ambulatoryId, name: 'Synthetic ambulatory', type: 'live' }).run();
test.after(() => {
    clearAllSessions(); cleanupCookies(); sql.close();
    dbServer.$client.close();
});

type Seeded = { patientId: string; prescriptionId: string; itemIds: string[] };

function seed(parentStatus: string, itemStatuses: string[] = [], itemDates: Array<Date | null> = []): Seeded {
    const patientId = next('patient');
    const prescriptionId = next('prescription');
    dbServer.insert(patients).values({ id: patientId, firstName: 'Synthetic', lastName: 'Patient', taxCode: next('tax') }).run();
    dbServer.insert(patientsToAmbulatories).values({ patientId, ambulatoryId }).run();
    dbServer.insert(servicePrescriptions).values({
        id: prescriptionId, patientId, prescribedAt: new Date('2026-05-01'), serviceName: 'ENC:synthetic:parent',
        status: parentStatus, version: 3,
    }).run();
    const itemIds = itemStatuses.map((status, index) => {
        const id = next('item');
        dbServer.insert(servicePrescriptionItems).values({
            id, patientId, prescriptionId, serviceName: 'ENC:synthetic:item', status, version: 2,
            performedAt: itemDates[index] ?? null,
        }).run();
        return id;
    });
    return { patientId, prescriptionId, itemIds };
}

function parentRow(ids: Seeded) {
    return sql.prepare('SELECT status, version, performed_at FROM service_prescriptions WHERE id=?').get(ids.prescriptionId) as
        { status: string; version: number; performed_at: number | null };
}
function itemRows(ids: Seeded) {
    return ids.itemIds.map((id) => sql.prepare('SELECT id, status, version, performed_at FROM service_prescription_items WHERE id=?').get(id) as
        { id: string; status: string; version: number; performed_at: number | null });
}
function auditCount(ids: Seeded) {
    const refs = [ids.prescriptionId, ...ids.itemIds];
    return (sql.prepare(`SELECT count(*) AS total FROM audit_events WHERE subject_ref IN (${refs.map(() => '?').join(',')})`).get(...refs) as { total: number }).total;
}
function listed(ids: Seeded) {
    return itemRows(ids).map((row) => ({ id: row.id, version: row.version }));
}

/*
 * La decisione (WUL-800) sta in docs/domain/clinical-status-transitions.json,
 * separata dalla costante del prodotto e letta anche dai test Swift: se la
 * tabella cambia senza che cambi la decisione, questo test se ne accorge.
 */
const decision = JSON.parse(readFileSync(new URL('../docs/domain/clinical-status-transitions.json', import.meta.url), 'utf8')) as
    { servicePrescription: Record<string, string[]> };
const DECIDED_TRANSITIONS = new Set(Object.entries(decision.servicePrescription)
    .flatMap(([from, targets]) => targets.map((to) => `${from}>${to}`)));

test('the product table is exactly the decided one', () => {
    const product = new Set(Object.entries(SERVICE_PRESCRIPTION_TRANSITIONS)
        .flatMap(([from, targets]) => targets.map((to) => `${from}>${to}`)));
    assert.deepEqual([...product].sort(), [...DECIDED_TRANSITIONS].sort());
});

test('every pair of states is accepted or refused on the server exactly as decided', async () => {
    for (const from of SERVICE_PRESCRIPTION_STATUSES) {
        for (const to of SERVICE_PRESCRIPTION_STATUSES) {
            const expected = from === to || DECIDED_TRANSITIONS.has(`${from}>${to}`);
            assert.equal(isServicePrescriptionTransitionAllowed(from, to), expected, `${from} -> ${to}`);

            const parent = seed(from);
            const parentResult = await writer.updateHostServicePrescription({ ...host, id: parent.prescriptionId }, { version: 3, status: to });
            assert.equal(parentResult.status, expected ? 200 : 409, `prescrizione ${from} -> ${to}`);
            assert.equal(parentRow(parent).status, expected ? to : from);

            const item = seed('prescribed', [from]);
            const itemResult = await writer.updateNetworkScopedServicePrescriptionItem({ ...paired, itemId: item.itemIds[0] }, { version: 2, status: to });
            assert.equal(itemResult.status, expected ? 200 : 409, `voce ${from} -> ${to}`);
            assert.equal(itemRows(item)[0].status, expected ? to : from);
        }
    }
});

test('a refused transition says why and writes nothing, not even audit', async () => {
    const ids = seed('performed', ['performed']);
    const before = { parent: parentRow(ids), items: itemRows(ids), audit: auditCount(ids) };
    const result = await writer.updateNetworkScopedServicePrescription({ ...paired, prescriptionId: ids.prescriptionId },
        { version: 3, status: 'cancelled', items: listed(ids) });
    assert.equal(result.status, 409);
    assert.deepEqual(result.value, {
        error: 'Status transition not allowed', code: 'status_transition_not_allowed',
        entity: 'service_prescription', from: 'performed', to: 'cancelled',
    });
    assert.deepEqual({ parent: parentRow(ids), items: itemRows(ids), audit: auditCount(ids) }, before);
});

test('a legacy row with an unknown status can be brought back to a valid one', async () => {
    const ids = seed('prescribed');
    sql.prepare("UPDATE service_prescriptions SET status='in_corso' WHERE id=?").run(ids.prescriptionId);
    const result = await writer.updateHostServicePrescription({ ...host, id: ids.prescriptionId }, { version: 3, status: 'booked' });
    assert.equal(result.status, 200);
    assert.equal(parentRow(ids).status, 'booked');
});

test('the prescription and the items in its state change together; an item moved on its own stays put', async () => {
    const ownDate = new Date('2026-06-02T08:00:00.000Z');
    const ids = seed('booked', ['booked', 'booked', 'cancelled'], [null, ownDate, null]);
    const performedAt = '2026-06-10T09:30:00.000Z';
    const result = await writer.updateHostServicePrescription({ ...host, id: ids.prescriptionId },
        { version: 3, status: 'performed', performedAt, items: listed(ids) });
    assert.equal(result.status, 200);
    assert.equal(parentRow(ids).status, 'performed');
    const [first, second, cancelled] = itemRows(ids);
    assert.deepEqual([first.status, first.version, first.performed_at], ['performed', 3, Date.parse(performedAt) / 1000]);
    assert.deepEqual([second.status, second.version, second.performed_at], ['performed', 3, ownDate.getTime() / 1000]);
    assert.deepEqual([cancelled.status, cancelled.version], ['cancelled', 2]);
    assert.equal(auditCount(ids), 3);
});

test('a stale or incomplete list of items makes the whole change a conflict', async () => {
    const stale = seed('prescribed', ['prescribed', 'prescribed']);
    const staleList = listed(stale).map((item, index) => index === 1 ? { ...item, version: 1 } : item);
    const staleResult = await writer.updateHostServicePrescription({ ...host, id: stale.prescriptionId },
        { version: 3, status: 'booked', items: staleList });
    assert.equal(staleResult.status, 409);
    assert.equal(staleResult.value.code, 'VERSION_CONFLICT');

    const incomplete = seed('prescribed', ['prescribed', 'prescribed']);
    const incompleteResult = await writer.updateNetworkScopedServicePrescription({ ...paired, prescriptionId: incomplete.prescriptionId },
        { version: 3, status: 'booked', items: listed(incomplete).slice(0, 1) });
    assert.equal(incompleteResult.status, 409);
    assert.equal(incompleteResult.value.code, 'service_prescription_items_changed');

    for (const ids of [stale, incomplete]) {
        assert.equal(parentRow(ids).status, 'prescribed');
        assert.deepEqual(itemRows(ids).map((row) => [row.status, row.version]), [['prescribed', 2], ['prescribed', 2]]);
        assert.equal(auditCount(ids), 0);
    }
});

test('a failure on the second item rolls back the prescription and the first item', async () => {
    const ids = seed('prescribed', ['prescribed', 'prescribed']);
    const before = { parent: parentRow(ids), items: itemRows(ids), audit: auditCount(ids) };
    sql.exec(`CREATE TRIGGER synthetic_second_item_fault BEFORE UPDATE ON service_prescription_items
        WHEN OLD.id = '${ids.itemIds[1]}' BEGIN SELECT RAISE(FAIL, 'synthetic item failure'); END`);
    try {
        await assert.rejects(writer.updateHostServicePrescription({ ...host, id: ids.prescriptionId },
            { version: 3, status: 'booked', scheduledAt: '2026-06-01T10:00:00.000Z', items: listed(ids) }));
    } finally {
        sql.exec('DROP TRIGGER synthetic_second_item_fault');
    }
    assert.deepEqual({ parent: parentRow(ids), items: itemRows(ids), audit: auditCount(ids) }, before);
});

test('the items list must name each current item once; a stale item blocks even if it would not move', async () => {
    const duplicated = seed('prescribed', ['prescribed', 'prescribed']);
    const [first] = listed(duplicated);
    const duplicatedResult = await writer.updateHostServicePrescription({ ...host, id: duplicated.prescriptionId },
        { version: 3, status: 'booked', items: [first, first] });
    assert.equal(duplicatedResult.status, 409);
    assert.equal(duplicatedResult.value.code, 'service_prescription_items_changed');

    const stale = seed('prescribed', ['prescribed', 'cancelled']);
    const staleList = listed(stale).map((item, index) => index === 1 ? { ...item, version: 1 } : item);
    const staleResult = await writer.updateHostServicePrescription({ ...host, id: stale.prescriptionId },
        { version: 3, status: 'booked', items: staleList });
    assert.equal(staleResult.status, 409);
    assert.equal(staleResult.value.code, 'VERSION_CONFLICT');

    for (const ids of [duplicated, stale]) {
        assert.equal(parentRow(ids).status, 'prescribed');
        assert.equal(auditCount(ids), 0);
    }

    const empty = seed('prescribed');
    const emptyResult = await writer.updateHostServicePrescription({ ...host, id: empty.prescriptionId },
        { version: 3, status: 'booked', items: [] });
    assert.equal(emptyResult.status, 200);
    assert.equal(parentRow(empty).status, 'booked');
});

test('a refused audit during the cascade rolls back everything', async () => {
    const ids = seed('booked', ['booked', 'booked']);
    const before = { parent: parentRow(ids), items: itemRows(ids), audit: auditCount(ids) };
    sql.exec(`CREATE TRIGGER synthetic_cascade_audit_fault BEFORE INSERT ON audit_events
        WHEN NEW.subject_ref = '${ids.itemIds[1]}' BEGIN SELECT RAISE(FAIL, 'synthetic audit failure'); END`);
    try {
        await assert.rejects(writer.updateNetworkScopedServicePrescription({ ...paired, prescriptionId: ids.prescriptionId },
            { version: 3, status: 'performed', items: listed(ids) }));
    } finally {
        sql.exec('DROP TRIGGER synthetic_cascade_audit_fault');
    }
    assert.deepEqual({ parent: parentRow(ids), items: itemRows(ids), audit: auditCount(ids) }, before);
});

test('a cascade needs a status to cascade', async () => {
    const ids = seed('prescribed', ['prescribed']);
    const result = await writer.updateHostServicePrescription({ ...host, id: ids.prescriptionId }, { version: 3, items: listed(ids) });
    assert.equal(result.status, 400);
    assert.equal(parentRow(ids).version, 3);
});

test('the actions offered by the Web are forward steps inside the table', () => {
    const offered = (from: string) => ({
        book: isServicePrescriptionForwardStep(from, 'booked'),
        perform: isServicePrescriptionForwardStep(from, 'performed'),
        report: isServicePrescriptionForwardStep(from, 'report_received'),
    });
    assert.deepEqual(offered('prescribed'), { book: true, perform: true, report: true });
    assert.deepEqual(offered('booked'), { book: false, perform: true, report: true });
    assert.deepEqual(offered('performed'), { book: false, perform: false, report: true });
    assert.deepEqual(offered('report_received'), { book: false, perform: false, report: false });
    assert.deepEqual(offered('cancelled'), { book: false, perform: false, report: false });
});

/*
 * Sequenza delle build Apple 0.9.0 già installate: prima la prescrizione senza
 * elencare le voci, poi ogni voce a parte con la versione letta prima, e al
 * primo rifiuto il client si ferma.
 */
async function legacyAppleSequence(ids: Seeded, status: string, scheduledAt: string) {
    const cached = listed(ids);
    const parent = await writer.updateNetworkScopedServicePrescription({ ...paired, prescriptionId: ids.prescriptionId },
        { version: 3, status, scheduledAt });
    const items: Array<{ status: number; value: Record<string, unknown> }> = [];
    if (parent.status !== 200) return { parent, items };
    for (const item of cached) {
        const result = await writer.updateNetworkScopedServicePrescriptionItem({ ...paired, itemId: item.id },
            { version: item.version, status, scheduledAt });
        items.push(result);
        if (result.status !== 200) break;
    }
    return { parent, items };
}
function itemAuditReasons(ids: Seeded) {
    return ids.itemIds.map((id) => (sql.prepare('SELECT redacted_metadata FROM audit_events WHERE subject_ref=?').all(id) as Array<{ redacted_metadata: string }>)
        .map((row) => (JSON.parse(row.redacted_metadata) as { reasonCode?: string }).reasonCode ?? null));
}

test('the 0.9.0 Apple sequence leaves prescription and items in agreement, whatever item it stops at', async () => {
    for (const order of [['prescribed', 'cancelled', 'prescribed'], ['cancelled', 'prescribed', 'prescribed']]) {
        const ids = seed('prescribed', order);
        const { parent, items } = await legacyAppleSequence(ids, 'booked', '2026-06-01T10:00:00.000Z');
        assert.equal(parent.status, 200);
        assert.equal(parentRow(ids).status, 'booked');
        const rows = itemRows(ids);
        assert.deepEqual(rows.map((row) => row.status), order.map((status) => status === 'cancelled' ? 'cancelled' : 'booked'));
        // L'eco sulle voci già spostate riesce senza scrivere; la voce annullata a parte resta e il client riceve un 409.
        assert.deepEqual(rows.map((row) => row.version), order.map((status) => status === 'cancelled' ? 2 : 3));
        const refused = items.at(-1)!;
        assert.equal(refused.status, 409);
        assert.equal(refused.value.code, 'status_transition_not_allowed');
        assert.ok(items.slice(0, -1).every((result) => result.status === 200));
        assert.deepEqual(itemAuditReasons(ids), order.map((status) => status === 'cancelled' ? [] : ['status_cascade_without_items']));
    }
});

test('a 0.9.0 client cut off right after the prescription call leaves no item behind', async () => {
    const ids = seed('booked', ['booked', 'booked']);
    const result = await writer.updateNetworkScopedServicePrescription({ ...paired, prescriptionId: ids.prescriptionId },
        { version: 3, status: 'performed', performedAt: '2026-06-10T09:30:00.000Z' });
    assert.equal(result.status, 200);
    assert.deepEqual(itemRows(ids).map((row) => [row.status, row.performed_at]),
        [['performed', Date.parse('2026-06-10T09:30:00.000Z') / 1000], ['performed', Date.parse('2026-06-10T09:30:00.000Z') / 1000]]);
});

test('a failure while aligning the second item rolls back the prescription and the first item', async () => {
    const ids = seed('prescribed', ['prescribed', 'prescribed']);
    const before = { parent: parentRow(ids), items: itemRows(ids), audit: auditCount(ids) };
    sql.exec(`CREATE TRIGGER synthetic_implicit_cascade_fault BEFORE UPDATE ON service_prescription_items
        WHEN OLD.id = '${ids.itemIds[1]}' BEGIN SELECT RAISE(FAIL, 'synthetic item failure'); END`);
    try {
        await assert.rejects(writer.updateNetworkScopedServicePrescription({ ...paired, prescriptionId: ids.prescriptionId },
            { version: 3, status: 'cancelled' }));
    } finally {
        sql.exec('DROP TRIGGER synthetic_implicit_cascade_fault');
    }
    assert.deepEqual({ parent: parentRow(ids), items: itemRows(ids), audit: auditCount(ids) }, before);
});

test('only a pure status echo of an applied change passes with an old version', async () => {
    const ids = seed('prescribed', ['prescribed']);
    await writer.updateNetworkScopedServicePrescription({ ...paired, prescriptionId: ids.prescriptionId }, { version: 3, status: 'booked' });
    const [itemId] = ids.itemIds;
    const withNotes = await writer.updateNetworkScopedServicePrescriptionItem({ ...paired, itemId }, { version: 2, status: 'booked', notes: 'ENC:synthetic:note' });
    assert.equal(withNotes.status, 409);
    assert.equal(withNotes.value.code, 'VERSION_CONFLICT');
    const otherStatus = await writer.updateNetworkScopedServicePrescriptionItem({ ...paired, itemId }, { version: 2, status: 'performed' });
    assert.equal(otherStatus.status, 409);
    assert.equal(otherStatus.value.code, 'VERSION_CONFLICT');
    assert.deepEqual(itemRows(ids).map((row) => [row.status, row.version]), [['booked', 3]]);
});

test('prescription deletion requires exactly the reviewed items and their versions', async () => {
    const ids = seed('report_received', ['report_received', 'report_received']);
    const reviewed = listed(ids);
    const [first, second] = reviewed;
    const context = { ...host, id: ids.prescriptionId };
    await writer.updateHostServicePrescriptionItem({ ...host, id: first.id }, { version: first.version, outcomeNote: 'ENC:synthetic:new' });
    const before = { parent: parentRow(ids), items: itemRows(ids), audit: auditCount(ids) };
    const fresh = [{ ...first, version: first.version + 1 }, second];
    for (const snapshot of [reviewed, [], [fresh[0]], [...fresh, { id: 'removed', version: 1 }], [fresh[0], fresh[0]]]) {
        const refused = await writer.deleteHostServicePrescription(context, 3, snapshot);
        assert.equal(refused.status, 409);
        assert.deepEqual({ parent: parentRow(ids), items: itemRows(ids), audit: auditCount(ids) }, before);
    }
    assert.equal((await writer.deleteHostServicePrescription(context, 3, fresh)).status, 200);
    assert.ok(itemRows(ids).every(row => row === undefined));
});

test('a stale date is accepted only as the exact echo of the previous implicit cascade', async () => {
    const ids = seed('booked', ['booked']);
    const item = { ...paired, itemId: ids.itemIds[0] };
    const booked = { status: 'booked', scheduledAt: '2026-11-21T09:00:00Z' };
    assert.equal((await writer.updateNetworkScopedServicePrescriptionItem(item, { version: 2, ...booked })).status, 200);
    const before = auditCount(ids);
    for (const date of [booked.scheduledAt, '2026-11-25T09:00:00Z', null]) {
        assert.equal((await writer.updateNetworkScopedServicePrescriptionItem(item, { version: 2, status: 'booked', scheduledAt: date })).status, 409);
    }
    assert.equal(auditCount(ids), before);

    const performed = { status: 'performed', performedAt: '2026-11-22T09:00:00.123Z' };
    assert.equal((await writer.updateNetworkScopedServicePrescription({ ...paired, prescriptionId: ids.prescriptionId }, { version: 3, ...performed })).status, 200);
    const afterCascade = auditCount(ids);
    assert.equal((await writer.updateNetworkScopedServicePrescriptionItem(item, { version: 3, status: 'performed', performedAt: '2026-11-22T10:00:00.123+01:00' })).status, 200);
    for (const body of [{ version: 2, ...performed }, { version: 3, ...performed, scheduledAt: null }, { version: 3, ...performed, performedAt: '2026-11-23' }]) {
        assert.equal((await writer.updateNetworkScopedServicePrescriptionItem(item, body)).status, 409);
    }
    assert.equal(auditCount(ids), afterCascade);
});

function itemIdAt(ids: Seeded, index: number) {
    const id = ids.itemIds[index];
    assert.ok(id);
    return id;
}
const receivedAt = '2026-08-12T10:00:00Z';
const stamp = Date.parse(receivedAt) / 1000;
function report(ids: Seeded, index: number, version: number, reportAction: 'receive' | 'reopen') {
    return writer.updateHostServicePrescriptionItem({ ...host, id: itemIdAt(ids, index) }, { version, patientId: ids.patientId, reportAction });
}
function dates(ids: Seeded) {
    return [sql.prepare('SELECT report_received_at FROM service_prescriptions WHERE id=?').pluck().get(ids.prescriptionId),
        ...ids.itemIds.map(id => sql.prepare('SELECT report_received_at FROM service_prescription_items WHERE id=?').pluck().get(id))];
}

test('one report at a time closes the prescription only on the last item and restores the exact previous state', async () => {
    const ids = seed('prescribed', ['prescribed', 'performed', 'booked']);
    for (const index of [0, 1, 2]) {
        assert.equal((await report(ids, index, 2, 'receive')).status, 200);
        assert.deepEqual(itemRows(ids).map(row => row.status), ['prescribed', 'performed', 'booked'].map((state, i) => i <= index ? 'report_received' : state));
        assert.equal(parentRow(ids).status, index < 2 ? 'prescribed' : 'report_received');
        assert.equal(parentRow(ids).version, index < 2 ? 3 : 4);
        assert.equal(typeof dates(ids)[index + 1], 'number');
    }
    assert.equal(dates(ids)[0], dates(ids)[3]);
    assert.equal(auditCount(ids), 4);
    assert.equal((await report(ids, 2, 3, 'reopen')).status, 200);
    assert.equal(parentRow(ids).status, 'booked');
    assert.equal(parentRow(ids).version, 5);
    assert.deepEqual(itemRows(ids).map(row => row.status), ['report_received', 'report_received', 'booked']);
    assert.deepEqual([dates(ids)[0], dates(ids)[3]], [null, null]);
    assert.equal(auditCount(ids), 6);
    for (const index of [0, 1]) assert.equal((await report(ids, index, 3, 'reopen')).status, 200);
    assert.deepEqual(itemRows(ids).map(row => row.status), ['prescribed', 'performed', 'booked']);
    assert.deepEqual(dates(ids), [null, null, null, null]);
});

test('cancelled items do not block receipt, cancelling the last pending item also recalculates the parent', async () => {
    const ids = seed('prescribed', ['prescribed', 'cancelled', 'prescribed']);
    const first = await writer.updateNetworkScopedServicePrescriptionItem({ ...paired, itemId: itemIdAt(ids, 0) },
        { version: 2, status: 'report_received', reportReceivedAt: receivedAt });
    assert.equal(first.status, 200);
    assert.equal(parentRow(ids).status, 'prescribed');
    assert.equal((await writer.updateHostServicePrescriptionItem({ ...host, id: itemIdAt(ids, 2) }, { version: 2, status: 'cancelled' })).status, 200);
    assert.equal(parentRow(ids).status, 'report_received');
    assert.equal(dates(ids)[0], Date.parse(receivedAt) / 1000);
    assert.equal((await report(ids, 0, 3, 'reopen')).status, 200);
    assert.equal(parentRow(ids).status, 'prescribed');
    assert.equal((await report(ids, 0, 4, 'receive')).status, 200);
    assert.equal(parentRow(ids).status, 'report_received');
    const cancelled = seed('prescribed', ['prescribed']);
    await writer.updateHostServicePrescriptionItem({ ...host, id: itemIdAt(cancelled, 0) }, { version: 2, status: 'cancelled' });
    assert.equal(parentRow(cancelled).status, 'cancelled');
});

test('two attempts on one version commit once and a fresh read after an edit still finds the latest closure', async () => {
    const ids = seed('booked', ['booked']);
    const results = await Promise.all([report(ids, 0, 2, 'receive'), report(ids, 0, 2, 'receive')]);
    assert.deepEqual(results.map(r => r.status).sort(), [200, 409]);
    assert.equal(auditCount(ids), 2);
    assert.equal((await writer.updateHostServicePrescriptionItem({ ...host, id: itemIdAt(ids, 0) }, { version: 3, ordinal: 5 })).status, 200);
    const before = [parentRow(ids), itemRows(ids), dates(ids), auditCount(ids)];
    assert.equal((await report(ids, 0, 3, 'reopen')).status, 409);
    assert.deepEqual([parentRow(ids), itemRows(ids), dates(ids), auditCount(ids)], before);
    assert.equal((await report(ids, 0, 4, 'reopen')).status, 200);
    assert.equal(itemRows(ids)[0]?.status, 'booked');
});

test('undo cannot take a replacement status or cross patients', async () => {
    const ids = seed('report_received', ['report_received']);
    const context = { ...host, id: itemIdAt(ids, 0) };
    const input = { version: 2, reportAction: 'reopen', patientId: ids.patientId };
    assert.equal((await writer.updateHostServicePrescriptionItem(context, { ...input, status: 'prescribed' })).status, 400);
    assert.equal((await writer.updateHostServicePrescriptionItem(context, { ...input, patientId: next('other') })).status, 404);
    assert.equal(auditCount(ids), 0);
});

test('if parent audit fails the item, parent and both audit entries roll back together', async () => {
    const ids = seed('prescribed', ['prescribed']);
    const before = [parentRow(ids), itemRows(ids), dates(ids)];
    sql.exec(`CREATE TRIGGER synthetic_parent_audit_fault BEFORE INSERT ON audit_events
        WHEN NEW.subject_ref = '${ids.prescriptionId}' BEGIN SELECT RAISE(FAIL, 'parent audit failure'); END`);
    try {
        await assert.rejects(report(ids, 0, 2, 'receive'), /parent audit failure/);
    } finally { sql.exec('DROP TRIGGER synthetic_parent_audit_fault'); }
    assert.deepEqual([parentRow(ids), itemRows(ids), dates(ids)], before);
    assert.equal(auditCount(ids), 0);
});

test('a whole-prescription action closes each eligible item and restores each previous state', async () => {
    const ids = seed('booked', ['prescribed', 'performed', 'cancelled']);
    const result = await writer.updateHostServicePrescription({ ...host, id: ids.prescriptionId },
        { version: 3, status: 'report_received', reportReceivedAt: receivedAt, items: listed(ids) });
    assert.equal(result.status, 200);
    assert.equal(parentRow(ids).status, 'report_received');
    assert.deepEqual(itemRows(ids).map(row => row.status), ['report_received', 'report_received', 'cancelled']);
    assert.deepEqual(dates(ids), [stamp, stamp, stamp, null]);
    for (const index of [1, 0]) assert.equal((await report(ids, index, 3, 'reopen')).status, 200);
    assert.deepEqual(itemRows(ids).map(row => row.status), ['prescribed', 'performed', 'cancelled']);
    assert.equal(parentRow(ids).status, 'prescribed');
});

test('a delayed undo cannot reopen a subsequent receipt on the same item', async () => {
    const ids = seed('prescribed', ['prescribed']);
    assert.equal((await report(ids, 0, 2, 'receive')).status, 200);
    assert.equal((await report(ids, 0, 3, 'reopen')).status, 200);
    assert.equal((await report(ids, 0, 4, 'receive')).status, 200);
    const before = [parentRow(ids), itemRows(ids), dates(ids), auditCount(ids)];
    const stale = await report(ids, 0, 3, 'reopen');
    assert.equal(stale.status, 409);
    assert.equal(stale.value.code, 'VERSION_CONFLICT');
    assert.deepEqual([parentRow(ids), itemRows(ids), dates(ids), auditCount(ids)], before);
});

test('the receipt is identified by item version even when portable restore changes audit row order', async () => {
    const ids = seed('booked', ['booked']);
    const id = itemIdAt(ids, 0);
    assert.equal((await report(ids, 0, 2, 'receive')).status, 200);
    sql.prepare(`INSERT INTO audit_events(event_id,event_type,occurred_at,outcome,actor_type,actor_ref,subject_type,subject_ref,source_surface,redacted_metadata)
        VALUES (?, 'service.prescription_item.updated', 1700000000, 'success', 'user', ?, 'service_prescription_item', ?, 'web', ?)`)
        .run(next('older'), session.userId, id, JSON.stringify({ resourceVersion: 2, changedFields: ['status'] }));
    assert.equal((await report(ids, 0, 3, 'reopen')).status, 200);
    assert.equal(itemRows(ids)[0]?.status, 'booked');
});

test('a permitted correction to performed clears stale report dates on the paired writer', async () => {
    const ids = seed('performed', ['performed']);
    assert.equal((await report(ids, 0, 2, 'receive')).status, 200);
    const result = await writer.updateNetworkScopedServicePrescriptionItem({ ...paired, itemId: itemIdAt(ids, 0) },
        { version: 3, status: 'performed' });
    assert.equal(result.status, 200);
    assert.deepEqual(dates(ids), [null, null]);
    assert.equal(parentRow(ids).status, 'performed');
});

for (const status of ['report_received', 'cancelled']) test('mixed Apple 0.9.0 cascade and echoes ' + status, async () => {
    const ids = seed('booked', ['booked', 'prescribed']);
    const result = await legacyAppleSequence(ids, status, '2026-06-01T10:00:00.000Z');
    assert.deepEqual([result.parent.status, ...result.items.map(row => row.status)], [200, 200, 200]);
    assert.deepEqual(itemRows(ids).map(row => [row.status, row.version]), [[status, 3], [status, 3]]);
    assert.equal(parentRow(ids).status, status);
    assert.deepEqual(dates(ids), [null, null, null]);
});

const traced = (id: string, metadata: object) => sql.prepare(`INSERT INTO audit_events(event_id,event_type,occurred_at,outcome,actor_type,actor_ref,subject_type,subject_ref,source_surface,redacted_metadata)
    VALUES (?, 'service.prescription_item.updated', 1700000000, 'success', 'user', ?, 'service_prescription_item', ?, 'web', ?)`)
    .run(next('twin'), session.userId, id, JSON.stringify(metadata));

test('l’eco Apple 0.9.0 riceve la stessa risposta quando la voce riaperta ha tenuto la sua data', async () => {
    const own = stamp - 86400, other = '2026-08-20T10:00:00Z';
    for (const [reopenedOnce, forked, status] of [[true, false, 'report_received'], [false, false, 'report_received'], [true, true, 'report_received'], [false, false, 'cancelled']] as const) {
        const ids = seed(status === 'cancelled' ? 'booked' : 'performed', [status === 'cancelled' ? 'booked' : 'performed']);
        const item = { ...paired, itemId: itemIdAt(ids, 0) };
        sql.prepare('UPDATE service_prescription_items SET report_received_at=? WHERE id=?').run(own, item.itemId);
        if (reopenedOnce) for (const [version, action] of [[2, 'receive'], [3, 'reopen']] as const) assert.equal((await report(ids, 0, version, action)).status, 200);
        if (forked) traced(item.itemId, { resourceVersion: 3, changedFields: ['notes'] });
        const { version } = itemRows(ids)[0]!;
        assert.equal((await writer.updateNetworkScopedServicePrescription({ ...paired, prescriptionId: ids.prescriptionId },
            { version: parentRow(ids).version, status, reportReceivedAt: receivedAt })).status, 200);
        const before = auditCount(ids);
        const echo = async (date: string | null) => (await writer.updateNetworkScopedServicePrescriptionItem(item, { version, status, reportReceivedAt: date })).status;
        assert.deepEqual([await echo(receivedAt), await echo(other), await echo(null)], [reopenedOnce && !forked ? 200 : 409, 409, 409]);
        assert.deepEqual([dates(ids)[1], auditCount(ids)], [own, before]);
    }
});

const corrections: Record<string, (ids: Seeded) => Promise<Array<{ status: number; value: Record<string, unknown> }>>> = {
    'voce da rete': async ids => [await writer.updateNetworkScopedServicePrescriptionItem({ ...paired, itemId: itemIdAt(ids, 1) }, { version: 3, status: 'performed' })],
    'sequenza Apple 0.9.0': async ids => { const { parent, items } = await legacyAppleSequence(ids, 'performed', '2026-06-01T10:00:00.000Z'); return [parent, ...items]; },
    'voce dal Mac': async ids => [await writer.updateHostServicePrescriptionItem({ ...host, id: itemIdAt(ids, 1) }, { version: 3, status: 'performed' })],
    'ricetta dal Mac': async ids => [await writer.updateHostServicePrescription({ ...host, id: ids.prescriptionId }, { version: 3, status: 'performed', items: listed(ids) })],
};
const twin = (id: string, date: number | null, from = 'performed') => {
    traced(id, { resourceVersion: 2, changedFields: ['notes'] });
    traced(id, { resourceVersion: 3, changedFields: ['status', 'reportReceivedAt'], flags: [`report-from:${from}`, `report-date-from:${date}`] });
};

test('Apple 0.9.0 su una ricetta mista scrive la ricetta e la voce aperta, poi si ferma sulla voce chiusa e incerta', async () => {
    const ids = seed('prescribed', ['prescribed', 'performed']);
    assert.equal((await report(ids, 1, 2, 'receive')).status, 200);
    twin(itemIdAt(ids, 1), stamp - 86400);
    const closed = [itemRows(ids)[1], dates(ids)[2]], before = auditCount(ids);
    const { parent, items } = await legacyAppleSequence(ids, 'performed', '2026-06-01T10:00:00.000Z');
    assert.deepEqual([parent.status, ...items.map(({ status, value }) => value.code ?? status)], [200, 200, 'report_reopen_uncertain']);
    assert.deepEqual([parentRow(ids).status, itemRows(ids)[0]!.status, auditCount(ids) - before], ['performed', 'performed', 2]);
    assert.deepEqual([itemRows(ids)[1], dates(ids)[2]], closed);
});

for (const [name, correct] of Object.entries(corrections)) test('dopo un ripristino la correzione si ferma se il passato della voce è incerto: ' + name, async () => {
    for (const [other, from] of [[null, 'performed'], [stamp - 86400, 'performed'], [null, 'booked']] as const) {
        const ids = seed('booked', ['performed', 'performed']);
        for (const index of [0, 1]) assert.equal((await report(ids, index, 2, 'receive')).status, 200);
        sql.prepare('UPDATE service_prescriptions SET version=3 WHERE id=?').run(ids.prescriptionId);
        twin(itemIdAt(ids, 1), other, from);
        const before = [parentRow(ids), itemRows(ids), dates(ids), auditCount(ids)];
        const answers = await correct(ids);
        if (other || from === 'booked') {
            assert.deepEqual(answers.map(({ status, value }) => [status, value.code, value.alternatives]), [[409, 'report_reopen_uncertain', undefined]]);
            assert.match(String(answers[0]!.value.error), /Dopo un ripristino .* Prestazioni, nella scheda sul Mac/u);
            assert.deepEqual([parentRow(ids), itemRows(ids), dates(ids), auditCount(ids)], before);
        } else {
            assert.ok(answers.every(({ status }) => status === 200));
            assert.deepEqual([itemRows(ids)[1]!.status, dates(ids)[2]], ['performed', null]);
        }
    }
});

for (const previous of ['performed', 'booked', 'prescribed']) test('legacy undo by dates ' + previous, async () => {
    const ids = seed('report_received', ['report_received']);
    sql.prepare('UPDATE service_prescription_items SET performed_at=?, scheduled_at=?, report_received_at=? WHERE id=?')
        .run(previous === 'performed' ? stamp : null, previous === 'prescribed' ? null : stamp, stamp, itemIdAt(ids, 0));
    const reopened = await report(ids, 0, 2, 'reopen');
    assert.equal(reopened.status, 200);
    assert.equal(reopened.value.reopenedAs, previous);
    assert.deepEqual([parentRow(ids).status, itemRows(ids)[0]?.status, ...dates(ids)], [previous, previous, null, null]);
});

for (const future of [false, true]) test('fresh read uses the newest closure with provenance' + (future ? ' and asks when an event is ahead of this revision' : ''), async () => {
    const ids = seed('prescribed', ['prescribed']);
    const context = { ...host, id: itemIdAt(ids, 0) };
    await report(ids, 0, 2, 'receive');
    await report(ids, 0, 3, 'reopen');
    await writer.updateHostServicePrescriptionItem(context, { version: 4, status: 'booked' });
    await report(ids, 0, 5, 'receive');
    await writer.updateHostServicePrescriptionItem(context, { version: 6, ordinal: 4 });
    if (future) traced(context.id, { resourceVersion: 8, flags: ['report-from:performed'] });
    assert.equal((await report(ids, 0, 7, 'reopen')).status, future ? 409 : 200);
    assert.equal(parentRow(ids).status, future ? 'report_received' : 'booked');
});

for (const survivor of ['performed', 'report_received']) test('cancelling preserves ' + survivor, async () => {
    const ids = seed('booked', ['prescribed', 'booked', survivor]);
    const result = await writer.updateHostServicePrescription({ ...host, id: ids.prescriptionId },
        { version: 3, status: 'cancelled', items: listed(ids) });
    assert.equal(result.status, 200);
    assert.deepEqual(itemRows(ids).map(row => row.status), ['cancelled', 'cancelled', survivor]);
    assert.equal(parentRow(ids).status, survivor);
});

test('a prescription with only cancelled items cannot receive a report', async () => {
    const ids = seed('booked', ['cancelled']);
    const result = await writer.updateHostServicePrescription({ ...host, id: ids.prescriptionId },
        { version: 3, status: 'report_received', items: listed(ids) });
    assert.equal(result.status, 409);
    assert.match(String(result.value.error), /annullate/u);
    assert.deepEqual([parentRow(ids).version, auditCount(ids)], [3, 0]);
});

for (const source of ['request', 'existing', 'none']) test('receipt date fallback ' + source, async () => {
    const ids = seed('booked', ['report_received']);
    if (source === 'existing') sql.prepare('UPDATE service_prescriptions SET report_received_at=? WHERE id=?').run(stamp, ids.prescriptionId);
    const result = await writer.updateHostServicePrescription({ ...host, id: ids.prescriptionId },
        { version: 3, status: 'report_received', ...(source === 'request' && { reportReceivedAt: receivedAt }) });
    assert.equal(result.status, 200);
    assert.deepEqual(dates(ids), [source === 'none' ? null : stamp, null]);
});

test('a dated pending item retains its date and date-only edits advance and retreat the maximum', async () => {
    const ids = seed('booked', ['report_received', 'prescribed']);
    sql.prepare('UPDATE service_prescription_items SET report_received_at=? WHERE prescription_id=?').run(stamp, ids.prescriptionId);
    assert.equal((await report(ids, 1, 2, 'receive')).status, 200);
    assert.deepEqual(dates(ids), [stamp, stamp, stamp]);
    for (const [version, offset] of [[3, 100], [4, -100]] as const) {
        const result = await writer.updateHostServicePrescriptionItem({ ...host, id: itemIdAt(ids, 1) },
            { version, reportReceivedAt: new Date((stamp + offset) * 1000).toISOString() });
        assert.equal(result.status, 200);
        assert.deepEqual(dates(ids), [stamp + Math.max(offset, 0), stamp, stamp + offset]);
    }
    const corrected = await writer.updateHostServicePrescription({ ...host, id: ids.prescriptionId },
        { version: parentRow(ids).version, status: 'performed', items: listed(ids) });
    assert.equal(corrected.status, 200);
    assert.deepEqual(dates(ids), [null, null, stamp]);
});

test('linked results count only while active on the same patient and never rewrite the linked item', async () => {
    for (const kind of ['active', 'deleted', 'other']) {
        const ids = seed('prescribed', ['prescribed', 'prescribed']);
        sql.prepare(`INSERT INTO observations(id, patient_id, code_system, code, display, unit_system, unit_code, value, observed_at, source, service_prescription_item_id, deleted_at)
            VALUES (?, ?, 'LOINC', 'SYN', 'Sintetica', 'UCUM', '1', '1', ?, 'manual', ?, ?)`)
            .run(next('obs'), kind === 'other' ? seed('booked').patientId : ids.patientId, stamp, itemIdAt(ids, 0), kind === 'deleted' ? stamp : null);
        assert.equal((await report(ids, 1, 2, 'receive')).status, 200);
        assert.equal(parentRow(ids).status, kind === 'active' ? 'report_received' : 'prescribed');
        assert.deepEqual([itemRows(ids)[0]?.status, itemRows(ids)[0]?.version, dates(ids)[1]], ['prescribed', 2, null]);
    }
});

test('report commands are refused on the paired writer', async () => {
    const ids = seed('booked', ['booked']);
    const result = await writer.updateNetworkScopedServicePrescriptionItem({ ...paired, itemId: itemIdAt(ids, 0) },
        { version: 2, reportAction: 'receive' });
    assert.equal(result.status, 400);
    assert.equal(auditCount(ids), 0);
});

for (const [states, expected] of [
    [['performed', 'booked', 'report_received'], 'booked'],
    [['booked', 'prescribed', 'report_received'], 'prescribed'],
] as const) test('reopening among mixed states selects ' + expected, async () => {
    const ids = seed('report_received', [...states], [null, null, new Date(receivedAt)]);
    assert.equal((await report(ids, 2, 2, 'reopen')).status, 200);
    assert.deepEqual([parentRow(ids).status, itemRows(ids)[2]?.status], [expected, 'performed']);
});

test('bulk receipt fills missing dates without changing an older dated item', async () => {
    const ids = seed('booked', ['prescribed', 'booked']);
    sql.prepare('UPDATE service_prescription_items SET report_received_at=? WHERE id=?').run(stamp - 1, itemIdAt(ids, 0));
    const result = await writer.updateHostServicePrescription({ ...host, id: ids.prescriptionId },
        { version: 3, status: 'report_received', reportReceivedAt: receivedAt, items: listed(ids) });
    assert.equal(result.status, 200);
    assert.deepEqual(dates(ids), [stamp, stamp - 1, stamp]);
});

for (const scenario of ['single', 'two', 'dated']) test('receipt on a dated prescription: ' + scenario, async () => {
    const ids = seed('report_received', scenario === 'single' ? ['booked'] : [scenario === 'dated' ? 'report_received' : 'booked', 'booked']);
    const original = Date.parse('2025-10-15T10:00:00Z') / 1000;
    sql.prepare('UPDATE service_prescriptions SET report_received_at=? WHERE id=?').run(original, ids.prescriptionId);
    const start = Math.floor(Date.now() / 1000);
    if (scenario === 'dated') sql.prepare('UPDATE service_prescription_items SET report_received_at=? WHERE id=?').run(original, itemIdAt(ids, 0));
    else {
        assert.equal((await report(ids, 0, 2, 'receive')).status, 200);
        assert.equal(dates(ids)[1], original);
    }
    if (scenario === 'single') return assert.deepEqual(dates(ids), [original, original]);
    assert.equal((await report(ids, 1, 2, 'receive')).status, 200);
    const latest = Number(dates(ids)[2]);
    assert.ok(latest >= start && latest <= Date.now() / 1000);
    assert.deepEqual(dates(ids), [latest, original, latest]);
});

for (const status of ['report_received', 'cancelled']) for (const child of ['prescribed', 'cancelled']) {
    test('repeating ' + status + ' with a note preserves ' + child, async () => {
        const ids = seed(status, [child]);
        const result = await writer.updateHostServicePrescription({ ...host, id: ids.prescriptionId },
            { version: 3, status, notes: 'ENC:c3ludGhldGlj:c3ludGhldGlj', items: listed(ids) });
        assert.equal(result.status, 200);
        assert.deepEqual([parentRow(ids).status, itemRows(ids)[0]?.status, itemRows(ids)[0]?.version], [status, child, 2]);
    });
}

for (const patch of [{ status: 'booked' }, { reportReceivedAt: receivedAt }, { reportReceivedAt: receivedAt.replace('Z', '.123Z') }]) test('unchanged item with note ' + JSON.stringify(patch), async () => {
    const ids = seed('report_received', ['booked']);
    sql.prepare('UPDATE service_prescriptions SET report_received_at=? WHERE id=?').run(stamp, ids.prescriptionId);
    sql.prepare('UPDATE service_prescription_items SET report_received_at=? WHERE prescription_id=?').run(stamp, ids.prescriptionId);
    const result = await writer.updateHostServicePrescriptionItem({ ...host, id: itemIdAt(ids, 0) },
        { version: 2, notes: 'ENC:c3ludGhldGlj:c3ludGhldGlj', ...patch });
    assert.equal(result.status, 200);
    assert.deepEqual([parentRow(ids).status, parentRow(ids).version, dates(ids)], ['report_received', 3, [stamp, stamp]]);
});

for (const [status, action] of [['cancelled', 'receive'], ['cancelled', 'reopen'], ['report_received', 'receive'], ['booked', 'reopen']] as const)
    test('refuse ' + action + ' on ' + status, async () => {
        const ids = seed('booked', [status]);
        const refused = await report(ids, 0, 2, action);
        assert.deepEqual([refused.status, 'code' in refused.value && refused.value.code], [409, 'report_changed']);
        assert.deepEqual([itemRows(ids)[0]?.version, auditCount(ids)], [2, 0]);
    });

test('an already dated result takes precedence over a requested date', async () => {
    const ids = seed('booked', ['report_received']);
    sql.prepare('UPDATE service_prescription_items SET report_received_at=? WHERE prescription_id=?').run(stamp - 100, ids.prescriptionId);
    assert.equal((await writer.updateHostServicePrescription({ ...host, id: ids.prescriptionId },
        { version: 3, status: 'report_received', reportReceivedAt: receivedAt })).status, 200);
    assert.deepEqual(dates(ids), [stamp - 100, stamp - 100]);
});

for (const kind of ['active', 'deleted', 'other', 'none']) test('cancellation counts surviving items once: ' + kind, async () => {
    const ids = seed('booked', ['booked', 'prescribed', 'cancelled', 'performed']);
    if (kind !== 'none') for (let n = 0; n < 2; n++) {
        sql.prepare(`INSERT INTO observations(id, patient_id, code_system, code, display, unit_system, unit_code, value, observed_at, source, service_prescription_item_id, deleted_at)
            VALUES (?, ?, 'LOINC', 'SYN', 'Sintetica', 'UCUM', '1', '1', ?, 'manual', ?, ?)`)
            .run(next('obs'), kind === 'other' ? seed('booked').patientId : ids.patientId, stamp, itemIdAt(ids, 0), kind === 'deleted' ? stamp : null);
    }
    const result = await writer.updateHostServicePrescription({ ...host, id: ids.prescriptionId },
        { version: 3, status: 'cancelled', items: listed(ids) });
    assert.equal(result.status, 200);
    assert.deepEqual(itemRows(ids).map(row => row.status), [kind === 'active' ? 'booked' : 'cancelled', 'cancelled', 'cancelled', 'performed']);
    assert.equal(result.value.retained, kind === 'active' ? 2 : 1);
    assert.deepEqual(result.value.retainedIds?.sort(), (kind === 'active' ? [itemIdAt(ids, 0), itemIdAt(ids, 3)] : [itemIdAt(ids, 3)]).sort());
    assert.equal(parentRow(ids).status, 'performed');
});

function addLinkedResult(ids: Seeded, index: number) {
    sql.prepare(`INSERT INTO observations(id, patient_id, code_system, code, display, unit_system, unit_code, value, observed_at, source, service_prescription_item_id)
        VALUES (?, ?, 'LOINC', 'SYN', 'Sintetica', 'UCUM', '1', '1', ?, 'manual', ?)`)
        .run(next('obs'), ids.patientId, stamp, itemIdAt(ids, index));
}

for (const second of [false, true]) test('riapri non lascia una data da ereditare, altra voce ' + second, async t => {
    const ids = seed('booked', second ? ['booked', 'booked'] : ['booked']);
    ids.itemIds.forEach((_, i) => addLinkedResult(ids, i));
    t.mock.timers.enable({ apis: ['Date'], now: stamp * 1000 });
    assert.equal((await report(ids, 0, 2, 'receive')).status, 200);
    assert.equal(dates(ids)[0], stamp);
    assert.equal((await report(ids, 0, 3, 'reopen')).status, 200);
    const undone = dates(ids);
    t.mock.timers.tick(86400000);
    const index = second ? 1 : 0;
    assert.equal((await report(ids, index, second ? 2 : 4, 'receive')).status, 200);
    assert.deepEqual([undone[0], undone[1], dates(ids)[0], dates(ids)[index + 1]], [null, null, stamp + 86400, stamp + 86400]);
});

for (const sibling of [false, true]) test('riapri conserva la data ereditata anche dopo una modifica, altra voce refertata ' + sibling, async () => {
    const ids = seed('report_received', sibling ? ['booked', 'report_received'] : ['booked']);
    const historical = Date.parse('2025-10-15T12:00:00Z') / 1000;
    sql.prepare('UPDATE service_prescriptions SET report_received_at=? WHERE id=?').run(historical, ids.prescriptionId);
    addLinkedResult(ids, 0);
    assert.equal((await report(ids, 0, 2, 'receive')).status, 200);
    assert.equal(dates(ids)[1], historical);
    assert.equal((await writer.updateHostServicePrescriptionItem({ ...host, id: itemIdAt(ids, 0) }, { version: 3, ordinal: 5 })).status, 200);
    assert.equal((await report(ids, 0, 4, 'reopen')).status, 200);
    assert.deepEqual(dates(ids).slice(0, 2), [historical, null]);
});

test('una chiusura ordinaria conta i risultati e una correzione Web non è il secondo annullo da rete', async () => {
    const ids = seed('booked', ['booked', 'booked']);
    addLinkedResult(ids, 0);
    const update = (index: number, status: string) => writer.updateHostServicePrescriptionItem({ ...host, id: itemIdAt(ids, index) }, { version: 2, status });
    assert.equal((await update(1, 'report_received')).status, 200);
    assert.equal(parentRow(ids).status, 'report_received');
    assert.equal((await update(0, 'cancelled')).status, 200);
    assert.equal(itemRows(ids)[0]?.status, 'cancelled');
});
