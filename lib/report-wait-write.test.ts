import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { pathToFileURL } from 'node:url';

import type { ServicePrescription, ServicePrescriptionItem } from './db';
import type { DossierCurrentness } from './document-dossier-session';
import { bindSyntheticArchiveSessions, syntheticArchiveRequest } from './security/web-auth-lifecycle-owner-test-fixture';

const root = process.cwd();
const dir = fs.mkdtempSync(path.join(process.env.MEDIFLOW_DATA_DIR!, 'report-wait-'));
process.env.MEDIFLOW_DATA_DIR = dir;
const { openDbServer } = await import('./db-server');
const sql = openDbServer();
let sessionId = 'synthetic-session', generation = bindSyntheticArchiveSessions(sessionId);
const attachmentsRoute = await import('../app/api/attachments/route');
const attachmentRoute = await import('../app/api/attachments/[id]/route');
const contentRoute = await import('../app/api/attachments/[id]/content/route');
const itemsRoute = await import('../app/api/service-prescription-items/route');
const recipesRoute = await import('../app/api/service-prescriptions/route');
const recipeRoute = await import('../app/api/service-prescriptions/[id]/route');
const itemRoute = await import('../app/api/service-prescription-items/[id]/route');
const backupRoute = await import('../app/api/system/backup-restore/route');
const { parseBackupArtifact } = await import('./backup-artifact');
const { restoreBackupArtifact } = await import('./backup-restore-executor');
const { matchReportWaits, reportWaitLabel, reportWaitsOf } = await import('./report-wait');
const { settleAcquiredWaits } = await import('./hooks/use-report-waits');
const serverAuth: { requireSession: () => Promise<unknown> } = createRequire(import.meta.url)('./security/server-auth');
serverAuth.requireSession = async () => ({ id: sessionId, userId: 'synthetic-user', username: ['synthetic', 'report'].join('-'), role: 'admin',
    authChannel: 'web', createdAt: 1, expiresAt: Number.MAX_SAFE_INTEGER });
test.after(() => { sql.close(); });

const call = (method: string, url: string, body?: unknown) => syntheticArchiveRequest(generation, 'http://localhost' + url, {
    method, headers: { 'content-type': 'application/json' }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
const params = (id: string) => ({ params: Promise.resolve({ id }) });
const read = async (response: Response): Promise<{ status: number; body: Record<string, unknown> }> => ({ status: response.status, body: await response.json() });

function seed(statuses: string[] = ['prescribed']) {
    const patientId = randomUUID(), prescriptionId = randomUUID();
    sql.prepare('INSERT INTO patients (id, first_name, last_name, tax_code) VALUES (?, ?, ?, ?)').run(patientId, 'Carla', 'Prova', randomUUID());
    sql.prepare('INSERT INTO service_prescriptions (id, patient_id, prescribed_at, service_name, status) VALUES (?, ?, ?, ?, ?)')
        .run(prescriptionId, patientId, Date.UTC(2026, 10, 30) / 1000, 'ENC:sintetico:ricetta', statuses[0]);
    const items = statuses.map((status, index) => {
        const id = randomUUID();
        sql.prepare('INSERT INTO service_prescription_items (id, patient_id, prescription_id, ordinal, service_name, status) VALUES (?, ?, ?, ?, ?, ?)')
            .run(id, patientId, prescriptionId, index + 1, 'ENC:sintetico:voce', status);
        return id;
    });
    return { patientId, prescriptionId, items };
}
type Seeded = ReturnType<typeof seed>;
const item = (id: string) => sql.prepare<[string], { status: string; version: number; received: number | null }>(
    'SELECT status, version, report_received_at AS received FROM service_prescription_items WHERE id=?').get(id)!;
const recipe = (ids: Seeded) => sql.prepare('SELECT status FROM service_prescriptions WHERE id=?').pluck().get(ids.prescriptionId);
const documents = (ids: Seeded) => sql.prepare('SELECT id FROM attachments WHERE patient_id=?').pluck().all(ids.patientId);
const audits = () => sql.prepare('SELECT count(*) FROM audit_events').pluck().get();

const current = (id: string) => sql.prepare<[string], DossierCurrentness>('SELECT document_source_ref AS sourceRef, document_revision AS revision, document_freshness_epoch AS freshnessEpoch FROM attachments WHERE id=?').get(id)!;

const create = async (patientId: string, closes?: unknown, file: object = {}, id = randomUUID()) => ({ id, ...await read(await attachmentsRoute.POST(call('POST', '/api/attachments',
    { id, patientId, name: 'ENC:sintetico:nome', type: 'application/pdf', size: 4, data: 'AAAA', ...(closes ? { closes } : {}), ...file }))) });
const change = async (id: string, body: object) => read(await itemRoute.PUT(call('PUT', `/api/service-prescription-items/${id}`, { version: item(id).version, ...body }), params(id)));
const report = (ids: Seeded, index: number, reportAction: string, attachmentId?: string, expected = attachmentId && current(attachmentId)) =>
    change(ids.items[index]!, { patientId: ids.patientId, reportAction, ...(attachmentId ? { attachmentId, ...(reportAction === 'receive' ? { expected } : {}) } : {}) });
const replace = async (id: string, expected = current(id)) =>
    read(await contentRoute.PUT(call('PUT', `/api/attachments/${id}/content`, { expected, replacement: 'ENC:ag==:bmV3' }), params(id)));
async function rows(ids: Seeded): Promise<Array<{ id: string; version: number; reportDocumentIds: string[] }>> {
    return (await itemsRoute.GET(call('GET', `/api/service-prescription-items?patientId=${ids.patientId}`))).json();
}
const listed = async (ids: Seeded) => (await rows(ids)).map(row => row.reportDocumentIds);
const closedBy = async (ids: Seeded, document: string) => (await rows(ids)).filter(row => row.reportDocumentIds.includes(document)).map(({ id, version }) => ({ id, version }));
const remove = async (ids: Seeded, id: string, reopens?: unknown) =>
    read(await attachmentRoute.DELETE(call('DELETE', `/api/attachments/${id}`, { patientId: ids.patientId, expected: current(id), reopens: reopens ?? await closedBy(ids, id) }), params(id)));

test('lo stesso gesto salva il referto e chiude solo la sua attesa', async () => {
    const ids = seed(['prescribed', 'prescribed', 'prescribed']);
    const saved = await create(ids.patientId, [{ id: ids.items[0]!, version: 1 }]);
    assert.equal(saved.status, 201);
    assert.deepEqual(ids.items.map(id => item(id).status), ['report_received', 'prescribed', 'prescribed']);
    assert.ok(item(ids.items[0]!).received);
    assert.equal(recipe(ids), 'prescribed');
    assert.deepEqual(await listed(ids), [[saved.id], [], []]);
});

test('la ricetta passa a referto ricevuto solo con l’ultima voce non annullata', async () => {
    const ids = seed(['prescribed', 'booked', 'cancelled']);
    await create(ids.patientId, [{ id: ids.items[0]!, version: 1 }]);
    assert.notEqual(recipe(ids), 'report_received');
    await create(ids.patientId, [{ id: ids.items[1]!, version: 1 }]);
    assert.equal(recipe(ids), 'report_received');
    assert.equal(item(ids.items[2]!).status, 'cancelled');
});

test('un foglio chiude più voci insieme', async () => {
    const ids = seed(['prescribed', 'performed']);
    const saved = await create(ids.patientId, ids.items.map(id => ({ id, version: 1 })));
    assert.equal(saved.status, 201);
    assert.deepEqual(await listed(ids), [[saved.id], [saved.id]]);
    assert.equal(recipe(ids), 'report_received');
});

test('se una voce è cambiata non si scrive nulla, neppure il documento', async () => {
    const ids = seed(['prescribed', 'prescribed']);
    const other = seed();
    const before = audits();
    for (const [name, closes] of Object.entries({
        versione: [{ id: ids.items[0]!, version: 1 }, { id: ids.items[1]!, version: 2 }],
        persona: [{ id: other.items[0]!, version: 1 }],
        assente: [{ id: randomUUID(), version: 1 }],
        doppia: [{ id: ids.items[0]!, version: 1 }, { id: ids.items[0]!, version: 1 }],
    })) {
        const refused = await create(ids.patientId, closes);
        assert.deepEqual([refused.status, refused.body.code], [409, 'report_changed'], name);
        assert.match(String(refused.body.error), /attesa è cambiata/u);
    }
    sql.prepare("UPDATE service_prescription_items SET status='cancelled' WHERE id=?").run(ids.items[0]!);
    assert.equal((await create(ids.patientId, [{ id: ids.items[0]!, version: 1 }])).status, 409);
    assert.deepEqual(documents(ids), []);
    assert.deepEqual([item(ids.items[1]!).status, item(ids.items[1]!).version, item(other.items[0]!).status], ['prescribed', 1, 'prescribed']);
    assert.equal(audits(), before);
});

test('un identificativo insolito ferma la chiusura e il messaggio parla del documento', async () => {
    const ids = seed();
    for (const id of ['x'.repeat(65), 'con spazi', 'però', 'a/b']) {
        const refused = await create(ids.patientId, [{ id: ids.items[0]!, version: 1 }], { id });
        assert.deepEqual([refused.status, refused.body.code], [409, 'report_document_changed'], id);
        assert.match(String(refused.body.error), /documento .* identificativo non valido/u);
    }
    assert.deepEqual([documents(ids), item(ids.items[0]!).version], [[], 1]);
});

test('senza una scelta il documento si salva e nessuna attesa si chiude', async () => {
    const ids = seed();
    for (const closes of [undefined, []]) assert.equal((await create(ids.patientId, closes)).status, 201);
    assert.deepEqual(item(ids.items[0]!), { status: 'prescribed', version: 1, received: null });
});

test('un documento già in scheda chiude l’attesa della stessa persona', async () => {
    const ids = seed();
    const other = seed();
    const { id } = await create(ids.patientId);
    const foreign = await create(other.patientId);
    for (const wrong of [foreign.id, randomUUID()]) assert.equal((await report(ids, 0, 'receive', wrong, current(foreign.id))).status, 409);
    assert.equal((await report(ids, 0, 'receive', 'x'.repeat(65), current(id))).status, 400);
    assert.equal(item(ids.items[0]!).status, 'prescribed');
    assert.equal((await report(ids, 0, 'receive', id)).status, 200);
    assert.deepEqual(await listed(ids), [[id]]);
});

test('un documento sostituito dopo la lettura non chiude l’attesa', async () => {
    const ids = seed();
    const { id } = await create(ids.patientId);
    const readByDoctor = current(id);
    const wrong = [current((await create(ids.patientId)).id), ...[{ sourceRef: 'b'.repeat(64) }, { revision: 2 }, { freshnessEpoch: 2 }].map(field => ({ ...readByDoctor, ...field }))];
    for (const expected of wrong) assert.equal((await report(ids, 0, 'receive', id, expected)).body.code, 'report_document_changed');
    assert.equal((await replace(id)).status, 200);
    const before = audits();
    const refused = await report(ids, 0, 'receive', id, readByDoctor);
    assert.deepEqual([refused.status, refused.body.code], [409, 'report_document_changed']);
    assert.match(String(refused.body.error), /documento è cambiato/u);
    assert.equal((await change(ids.items[0]!, { patientId: ids.patientId, reportAction: 'receive', attachmentId: id })).status, 400);
    assert.deepEqual([item(ids.items[0]!), audits()], [{ status: 'prescribed', version: 1, received: null }, before]);
    assert.equal((await report(ids, 0, 'receive', id)).status, 200);
});

test('se il documento già in scheda viene sostituito dopo il riuso l’attesa del file scelto resta aperta', async t => {
    const ids = seed();
    const hash = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');
    const chosen = hash(Buffer.from('scelto')), later = Buffer.from('new');
    const { id } = await create(ids.patientId);
    assert.equal((await replace(id)).status, 200);
    const sent: number[] = [];
    t.mock.method(globalThis, 'fetch', async (url: string, options: RequestInit) => {
        if (options.method !== 'PUT') return itemsRoute.GET(call('GET', url));
        const response = await itemRoute.PUT(call('PUT', url, JSON.parse(String(options.body))), params(ids.items[0]!));
        sent.push(response.status);
        return response;
    });
    const ports = { sessionSignal: () => new AbortController().signal, sha256: async (bytes: Uint8Array) => hash(bytes), readAttachmentBytes: async () => new Uint8Array(later) };
    const reread = { attachment: { id, currentness: current(id) }, record: { source: { sha256: hash(later) } } };
    const settle = (sha256: string) => settleAcquiredWaits(ports, ids.patientId, [reread],
        [{ key: 'foglio', sha256 }], [{ key: 'foglio', status: 'reused', attachmentId: id }], { [sha256]: [{ ...wait(ids), name: 'Visita', requestedAt: '2026-11-30' }] }, new AbortController().signal);
    assert.match(await settle(chosen), /Visita, chiesta il 30\/11/u);
    assert.deepEqual([sent, item(ids.items[0]!)], [[], { status: 'prescribed', version: 1, received: null }]);
    assert.equal(await settle(hash(later)), '');
    assert.deepEqual([sent, item(ids.items[0]!).status], [[200], 'report_received']);
});

test('un documento che ha chiuso un’attesa si sostituisce solo dopo averla riaperta', async () => {
    const ids = seed();
    const { id } = await create(ids.patientId, [{ id: ids.items[0]!, version: 1 }]);
    const before = [current(id), sql.prepare('SELECT data FROM attachments WHERE id=?').pluck().get(id), audits()];
    const refused = await replace(id);
    assert.deepEqual([refused.status, refused.body.code], [409, 'REPORT_SOURCE_IN_USE']);
    assert.match(String(refused.body.error), /Riapri prima l’attesa/u);
    assert.deepEqual([current(id), sql.prepare('SELECT data FROM attachments WHERE id=?').pluck().get(id), audits()], before);
    assert.equal((await report(ids, 0, 'reopen', id)).status, 200);
    assert.equal((await replace(id)).status, 200);
});

test('senza l’originale nessuna attesa si chiude e non si scrive nulla', async () => {
    const ids = seed();
    const closes = [{ id: ids.items[0]!, version: 1 }];
    const before = audits();
    for (const file of [{ data: undefined }, { data: '' }, { data: 'data:application/pdf;base64,' }, { size: 0, data: undefined }, { size: 0 }]) {
        const refused = await create(ids.patientId, closes, file);
        assert.deepEqual([refused.status, refused.body.code], [409, 'report_document_changed'], JSON.stringify(file));
    }
    assert.deepEqual([documents(ids), audits()], [[], before]);
    const empty = await create(ids.patientId, undefined, { size: 0, data: undefined });
    assert.equal(empty.status, 201);
    const refused = await report(ids, 0, 'receive', empty.id);
    assert.deepEqual([refused.status, refused.body.code], [409, 'report_document_changed']);
    assert.deepEqual(item(ids.items[0]!), { status: 'prescribed', version: 1, received: null });
    for (const data of ['AAAA', 'data:application/pdf;base64,AAA=', 'ENC:ag==:bmV3']) {
        const other = seed();
        assert.equal((await create(other.patientId, [{ id: other.items[0]!, version: 1 }], { data })).status, 201, data);
    }
});

test('una voce che ha già un risultato non si chiude da un documento', async () => {
    const ids = seed(['prescribed', 'prescribed']);
    const { id } = await create(ids.patientId);
    sql.prepare(`INSERT INTO observations (id, patient_id, code_system, code, display, unit_system, unit_code, value, observed_at, source, service_prescription_item_id)
        VALUES (?, ?, 'LOINC', 'SYN', 'Sintetica', 'UCUM', '1', '1', ?, 'manual', ?)`).run(randomUUID(), ids.patientId, Date.UTC(2026, 11, 20) / 1000, ids.items[0]!);
    const before = audits();
    for (const refused of [await create(ids.patientId, ids.items.map(item => ({ id: item, version: 1 }))), await report(ids, 0, 'receive', id)]) {
        assert.deepEqual([refused.status, refused.body.code], [409, 'report_changed']);
    }
    assert.deepEqual([documents(ids), ids.items.map(id => item(id).version), audits()], [[id], [1, 1], before]);
    assert.equal((await report(ids, 0, 'receive')).status, 200);
});

test('un’attesa già chiusa non passa a un altro documento', async () => {
    const ids = seed();
    const first = await create(ids.patientId, [{ id: ids.items[0]!, version: 1 }]);
    const other = await create(ids.patientId);
    const refused = await report(ids, 0, 'receive', other.id);
    assert.deepEqual([refused.status, refused.body.code], [409, 'report_changed']);
    assert.equal((await create(ids.patientId, [{ id: ids.items[0]!, version: 2 }])).status, 409);
    assert.deepEqual(await listed(ids), [[first.id]]);
    assert.equal(documents(ids).length, 2);
});

const trace = (id: string, metadata: object, at = Math.floor(Date.now() / 1000)) => sql.prepare(`INSERT INTO audit_events (event_id, event_type, occurred_at, outcome, actor_type, actor_ref, subject_type, subject_ref, source_surface, redacted_metadata)
    VALUES (?, 'service.prescription_item.updated', ?, 'success', 'user', 'synthetic-user', 'service_prescription_item', ?, 'web', ?)`).run(randomUUID(), at, id, JSON.stringify(metadata));
const BEFORE = 1740000000;
const LATER = 1750000000;
const iso = (seconds: number | null) => seconds === null ? null : new Date(seconds * 1000).toISOString();
const option = (status: string, seconds: number | null) => ({ status, reportReceivedAt: iso(seconds) });
const uncertain = (response: { status: number; body: Record<string, unknown> }) => {
    assert.deepEqual([response.status, response.body.code], [409, 'report_reopen_uncertain']);
    assert.match(String(response.body.error), /Dopo un ripristino .* Prestazioni/u);
    return response.body.alternatives;
};
const possible = (received: number | null, ...known: ReturnType<typeof option>[]) => [...new Map([...known, ...['prescribed', 'booked', 'performed'].flatMap(status => [option(status, null), option(status, received)])]
    .map(answer => [JSON.stringify(answer), answer])).values()];
const reopenAs = (ids: Seeded, choice: unknown) => change(ids.items[0]!, { patientId: ids.patientId, reportAction: 'reopen', reopenAs: choice });

test('Riapri l’attesa rimette lo stato e la data di prima e lo dice', async () => {
    for (const received of [null, BEFORE]) for (const status of ['prescribed', 'booked', 'performed']) {
        const ids = seed([status]);
        sql.prepare('UPDATE service_prescription_items SET report_received_at=? WHERE id=?').run(received, ids.items[0]!);
        const { id } = await create(ids.patientId, [{ id: ids.items[0]!, version: 1 }]);
        assert.deepEqual(await report(ids, 0, 'reopen', id), { status: 200, body: { success: true, reopenedAs: status, ...(received && { reportReceivedAt: iso(received) }) } });
        assert.deepEqual(item(ids.items[0]!), { status, version: 3, received });
        assert.notEqual(recipe(ids), 'report_received');
        assert.deepEqual(await listed(ids), [[]]);
        assert.deepEqual(documents(ids), [id]);
    }
});

const on = (seconds: number) => ({ reportReceivedAt: new Date(seconds * 1000).toISOString() });
const today = () => on(Date.now() / 1000);
const wait = (ids: Seeded, index = 0) => ({ id: ids.items[index]!, version: item(ids.items[index]!).version });
const changeRecipe = async (ids: Seeded, body: object, items: object = { items: ids.items.map((_, index) => wait(ids, index)) }) =>
    read(await recipeRoute.PUT(call('PUT', '/x', { version: sql.prepare('SELECT version FROM service_prescriptions WHERE id=?').pluck().get(ids.prescriptionId), ...items, ...body }), params(ids.prescriptionId)));
const close = async (ids: Seeded) => (await create(ids.patientId, [wait(ids)])).id;
const cycles: Record<string, [(ids: Seeded) => Promise<unknown>, (ids: Seeded, id: string) => Promise<{ status: number }>]> = {
    'documento eliminato': [close, remove],
    'attesa riaperta dal documento': [close, (ids, id) => report(ids, 0, 'reopen', id)],
    'attesa riaperta in Prestazioni': [ids => report(ids, 0, 'receive'), ids => report(ids, 0, 'reopen')],
    'voce corretta': [ids => change(ids.items[0]!, { status: 'report_received', ...today() }), ids => change(ids.items[0]!, { status: 'performed' })],
    'ricetta corretta': [ids => changeRecipe(ids, { status: 'report_received', ...today() }), ids => changeRecipe(ids, { status: 'performed' })],
};

for (const [name, [receive, reopen]] of Object.entries(cycles)) test(`${name}: torna la data che la voce aveva prima della chiusura`, async () => {
    for (const received of [BEFORE, null]) {
        const ids = seed(['performed']);
        if (received) assert.equal((await change(ids.items[0]!, on(received))).status, 200);
        for (let cycle = 0; cycle < 3; cycle += 1) {
            const id = String(await receive(ids));
            assert.equal(item(ids.items[0]!).status, 'report_received');
            assert.equal((await reopen(ids, id)).status, 200);
            const { status, received: after } = item(ids.items[0]!);
            assert.deepEqual([status, after], ['performed', received]);
        }
    }
});

test('riaprire una voce corretta dopo la chiusura rimette la data di prima', async () => {
    const ids = seed(['performed']);
    await change(ids.items[0]!, on(BEFORE));
    await close(ids);
    await change(ids.items[0]!, { notes: 'ENC:sintetico:nota', ...on(BEFORE + 86400) });
    assert.equal(item(ids.items[0]!).received, BEFORE + 86400);
    assert.equal((await report(ids, 0, 'reopen')).status, 200);
    assert.equal(item(ids.items[0]!).received, BEFORE);
});

test('la data ereditata dalla ricetta storica non resta sulla voce riaperta', async () => {
    const ids = seed(['performed']);
    sql.prepare("UPDATE service_prescriptions SET status='report_received', report_received_at=? WHERE id=?").run(BEFORE, ids.prescriptionId);
    const id = await close(ids);
    assert.equal(item(ids.items[0]!).received, BEFORE);
    assert.equal((await remove(ids, id)).status, 200);
    assert.deepEqual([item(ids.items[0]!).status, item(ids.items[0]!).received], ['performed', null]);
});

test('con un audit che non dice la data di prima resta solo quella che la chiusura non ha messo', async () => {
    const closedAt = BEFORE + 86400;
    for (const [name, received, expected, metadata] of [
        ['già presente', BEFORE, BEFORE, { changedFields: ['status', 'reportReceivedAt'] }],
        ['messa dalla chiusura', closedAt, null, { changedFields: ['status', 'reportReceivedAt'] }],
        ['scritta un attimo prima della chiusura', closedAt - 59, null, { changedFields: ['status', 'reportReceivedAt'] }],
        ['già presente da un minuto', closedAt - 60, closedAt - 60, { changedFields: ['status', 'reportReceivedAt'] }],
        ['già presente, chiusa con la ricetta', closedAt, closedAt, { changedFields: ['status'], reasonCode: 'status_cascade_without_items' }],
        ['messa dalla ricetta', BEFORE, null, { changedFields: ['status', 'reportReceivedAt'], reasonCode: 'status_cascade_without_items' }],
        ['ereditata', BEFORE, null, { changedFields: ['status', 'reportReceivedAt'], flags: ['report-from:performed', 'report-date:inherited'] }],
    ] as const) {
        const ids = seed(['report_received']), id = ids.items[0]!;
        sql.prepare('UPDATE service_prescription_items SET version=2, report_received_at=? WHERE id=?').run(received, id);
        trace(id, { flags: ['report-from:performed'], ...metadata, resourceVersion: 2 }, closedAt);
        assert.equal((await report(ids, 0, 'reopen')).status, 200, name);
        assert.deepEqual([item(id).status, item(id).received], ['performed', expected], name);
    }
});

test('Riapri l’attesa si ferma se la voce è cambiata o se l’ha chiusa altro', async () => {
    const ids = seed();
    const { id } = await create(ids.patientId, [{ id: ids.items[0]!, version: 1 }]);
    assert.equal((await report(ids, 0, 'reopen', randomUUID())).status, 409);
    await change(ids.items[0]!, { notes: 'ENC:sintetico:nota' });
    assert.equal(item(ids.items[0]!).version, 3);
    const refused = await report(ids, 0, 'reopen', id);
    assert.deepEqual([refused.status, refused.body.code], [409, 'report_changed']);
    assert.equal(item(ids.items[0]!).status, 'report_received');
});

test('eliminare il documento riapre le attese che ha chiuso', async () => {
    const ids = seed(['booked', 'performed', 'prescribed']);
    const { id } = await create(ids.patientId, ids.items.slice(0, 2).map(item => ({ id: item, version: 1 })));
    await report(ids, 2, 'receive');
    assert.equal(recipe(ids), 'report_received');
    assert.equal((await remove(ids, id)).status, 200);
    assert.deepEqual(ids.items.map(id => item(id).status), ['booked', 'performed', 'report_received']);
    assert.notEqual(recipe(ids), 'report_received');
    assert.deepEqual(documents(ids), []);
});

test('eliminare si ferma, senza togliere il documento, se la voce è stata modificata dopo', async () => {
    const ids = seed(['prescribed', 'prescribed']);
    const { id } = await create(ids.patientId, ids.items.map(item => ({ id: item, version: 1 })));
    await change(ids.items[1]!, { notes: 'ENC:sintetico:nota' });
    const before = audits();
    const refused = await remove(ids, id);
    assert.deepEqual([refused.status, refused.body.code], [409, 'report_changed']);
    assert.deepEqual(documents(ids), [id]);
    assert.deepEqual(ids.items.map(id => item(id).status), ['report_received', 'report_received']);
    assert.equal(audits(), before);
    assert.equal((await report(ids, 1, 'reopen')).status, 200);
    assert.equal((await remove(ids, id)).status, 200);
    assert.deepEqual(ids.items.map(id => item(id).status), ['prescribed', 'prescribed']);
});

test('eliminare riapre solo le attese confermate: se l’elenco è cambiato non si scrive nulla', async () => {
    const ids = seed(['prescribed', 'booked', 'performed']);
    const { id } = await create(ids.patientId, [wait(ids)]);
    const other = await create(ids.patientId, [wait(ids, 2)]);
    const confirmed = await closedBy(ids, id);
    assert.equal((await report(ids, 1, 'receive', id)).status, 200);
    const before = audits();
    for (const [name, reopens] of Object.entries({ mancante: confirmed, vuoto: [], 'di un altro documento': [...await closedBy(ids, id), ...await closedBy(ids, other.id)],
        versione: (await closedBy(ids, id)).map(row => ({ ...row, version: row.version + 1 })) })) {
        const refused = await remove(ids, id, reopens);
        assert.deepEqual([refused.status, refused.body.code], [409, 'report_changed'], name);
    }
    const silent = await read(await attachmentRoute.DELETE(call('DELETE', `/api/attachments/${id}`, { patientId: ids.patientId, expected: current(id) }), params(id)));
    assert.deepEqual([silent.status, silent.body.code], [409, 'report_changed']);
    assert.deepEqual([documents(ids).length, ids.items.map(id => item(id).status), audits()], [2, ['report_received', 'report_received', 'report_received'], before]);
    assert.equal((await remove(ids, id)).status, 200);
    assert.deepEqual(ids.items.map(id => item(id).status), ['prescribed', 'booked', 'report_received']);
});

test('eliminare un documento non tocca un’attesa riaperta o chiusa da un altro documento', async () => {
    const ids = seed(['prescribed', 'prescribed']);
    const first = await create(ids.patientId, ids.items.map(item => ({ id: item, version: 1 })));
    await report(ids, 0, 'reopen', first.id);
    await report(ids, 1, 'reopen', first.id);
    const second = await create(ids.patientId, [{ id: ids.items[1]!, version: 3 }]);
    assert.equal((await remove(ids, first.id)).status, 200);
    assert.deepEqual(ids.items.map(id => item(id).status), ['prescribed', 'report_received']);
    assert.deepEqual(await listed(ids), [[], [second.id]]);
});

test('dopo un archivio tornato indietro due chiusure della stessa versione restano possibili', async () => {
    const ids = seed();
    const first = await create(ids.patientId, [{ id: ids.items[0]!, version: 1 }]);
    sql.prepare("UPDATE service_prescription_items SET status='booked', version=1, report_received_at=NULL WHERE id=?").run(ids.items[0]!);
    const again = await create(ids.patientId, [{ id: ids.items[0]!, version: 1 }]);
    assert.deepEqual(await listed(ids), [[first.id, again.id]]);
    assert.equal((await remove(ids, again.id)).status, 409);
    assert.deepEqual(uncertain(await report(ids, 0, 'reopen')), [option('prescribed', null), option('booked', null)]);
    assert.equal((await reopenAs(ids, option('booked', null))).body.reopenedAs, 'booked');
    assert.equal((await remove(ids, again.id)).status, 200);
});

test('la chiusura si riconosce dalla versione della voce anche se l’audit torna in un altro ordine', async () => {
    const ids = seed(['booked']);
    const { id } = await create(ids.patientId, [wait(ids)]);
    trace(ids.items[0]!, { flags: ['report-from:performed'], resourceVersion: 1 });
    assert.deepEqual(await listed(ids), [[id]]);
    assert.equal((await remove(ids, id)).status, 200);
    assert.equal(item(ids.items[0]!).status, 'booked');
});

async function restorable(t: TestContext) {
    t.mock.timers.enable({ apis: ['Date'], now: Date.UTC(2026, 11, 20, 9) });
    const next = async <T>(step: Promise<T>) => { const done = await step; t.mock.timers.tick(3_600_000); return done; };
    const copy = async () => (await backupRoute.GET()).json();
    const restore = async (artifact: unknown) => {
        restoreBackupArtifact(await parseBackupArtifact(artifact), () => false);
        sessionId = randomUUID();
        generation = bindSyntheticArchiveSessions(sessionId);
    };
    return { copy: () => next(copy()), restore: (artifact: unknown) => next(restore(artifact)), next };
}
const note = (ids: Seeded) => change(ids.items[0]!, { notes: 'ENC:sintetico:nota' });

for (const edits of [0, 1, 2, 3]) test(`dopo il ripristino e ${edits} modifiche il documento che ha chiuso l’attesa non la lascia chiusa`, async t => {
    const { copy, restore, next } = await restorable(t);
    const ids = seed(['booked']);
    const first = await next(close(ids)), saved = await copy();
    assert.equal((await next(report(ids, 0, 'reopen', first))).status, 200);
    const second = await next(close(ids));
    await restore(saved);
    for (let edit = 0; edit < edits; edit += 1) assert.equal((await next(note(ids))).status, 200);
    assert.deepEqual([documents(ids), await listed(ids)], [[first], [edits > 1 ? [second, first] : [first]]]);
    assert.equal((await replace(first)).body.code, 'REPORT_SOURCE_IN_USE');
    const removed = await next(remove(ids, first));
    assert.deepEqual([removed.status, removed.body.code], edits ? [409, 'report_changed'] : [200, undefined]);
    if (edits) {
        assert.deepEqual([documents(ids), item(ids.items[0]!).status], [[first], 'report_received']);
        assert.deepEqual(uncertain(await report(ids, 0, 'reopen')), possible(item(ids.items[0]!).received, option('booked', null)));
        assert.equal((await next(reopenAs(ids, option('booked', null)))).body.reopenedAs, 'booked');
        assert.equal((await remove(ids, first)).status, 200);
    }
    assert.deepEqual([documents(ids), item(ids.items[0]!).status], [[], 'booked']);
});

test('dopo due ripristini il documento della copia resta legato alla sua attesa', async t => {
    const { copy, restore, next } = await restorable(t);
    const ids = seed(['performed']);
    const open = await copy(), first = await next(close(ids)), closed = await copy();
    await restore(open);
    const second = await next(close(ids));
    assert.deepEqual([documents(ids), await listed(ids)], [[second], [[first, second]]]);
    assert.equal((await replace(second)).body.code, 'REPORT_SOURCE_IN_USE');
    await restore(closed);
    assert.deepEqual([documents(ids), await listed(ids)], [[first], [[first, second]]]);
    for (const step of [replace(first), remove(ids, first), report(ids, 0, 'reopen', first)]) assert.equal((await step).status, 409);
    assert.deepEqual([documents(ids), item(ids.items[0]!).status], [[first], 'report_received']);
    assert.equal((await next(report(ids, 0, 'reopen'))).status, 200);
    assert.equal((await replace(first)).status, 200);
    assert.equal((await remove(ids, first)).status, 200);
});

test('se l’audit non basta a dire chi ha chiuso l’attesa, il documento resta e si riapre da Prestazioni', async t => {
    const { copy, restore, next } = await restorable(t);
    const ids = seed();
    const open = await copy(), first = await next(close(ids));
    await next(note(ids));
    const closed = await copy();
    await restore(open);
    const second = await next(close(ids));
    await next(note(ids));
    await restore(closed);
    await next(note(ids));
    assert.deepEqual([documents(ids), await listed(ids)], [[first], [[first, second]]]);
    for (const step of [replace(first), remove(ids, first), report(ids, 0, 'reopen', first)]) assert.equal((await step).status, 409);
    assert.deepEqual([documents(ids), item(ids.items[0]!).status], [[first], 'report_received']);
    assert.equal((await next(report(ids, 0, 'reopen'))).body.reopenedAs, 'prescribed');
    assert.equal((await remove(ids, first)).status, 200);
});

test('anche una chiusura annullata prima dell’ultima trattiene il suo documento finché il dubbio resta', async t => {
    const { copy, restore, next } = await restorable(t);
    const ids = seed();
    const open = await copy(), first = await next(close(ids));
    await next(report(ids, 0, 'reopen'));
    const second = await next(close(ids)), closed = await copy();
    await restore(open);
    await next(close(ids));
    await restore(closed);
    for (const document of [first, second]) for (const step of [replace(document), remove(ids, document)]) assert.equal((await step).status, 409);
    assert.equal((await next(reopenAs(ids, option('prescribed', null)))).status, 200);
    for (const document of [first, second]) assert.equal((await remove(ids, document)).status, 200);
    assert.deepEqual([documents(ids), item(ids.items[0]!).status], [[], 'prescribed']);
});

test('il documento resta protetto anche se modifiche abbandonate coprono la sua chiusura', async t => {
    const { copy, restore, next } = await restorable(t);
    const ids = seed();
    await next(close(ids));
    const before = await copy();
    await next(report(ids, 0, 'reopen'));
    const second = await next(close(ids)), closed = await copy();
    await restore(before);
    for (const _ of [1, 2]) await next(note(ids));
    await restore(closed);
    await next(note(ids));
    for (const step of [replace(second), remove(ids, second), report(ids, 0, 'reopen', second)]) assert.equal((await step).status, 409);
    assert.deepEqual([documents(ids).includes(second), item(ids.items[0]!).status], [true, 'report_received']);
});

test('dopo due ripristini tornano lo stato e la data della copia in uso', async t => {
    const { copy, restore, next } = await restorable(t);
    const ids = seed();
    const open = await copy();
    assert.equal((await next(change(ids.items[0]!, { status: 'performed', ...on(BEFORE) }))).status, 200);
    await next(close(ids));
    const closed = await copy();
    await restore(open);
    assert.equal((await next(note(ids))).status, 200);
    await next(close(ids));
    const other = await copy();
    for (const [artifact, status, received] of [[closed, 'performed', BEFORE], [other, 'prescribed', null], [closed, 'performed', BEFORE]] as const) {
        await restore(artifact);
        assert.deepEqual(uncertain(await report(ids, 0, 'reopen')), possible(item(ids.items[0]!).received, option('performed', BEFORE), option('prescribed', null)));
        assert.equal((await next(reopenAs(ids, option(status, received)))).status, 200);
        assert.deepEqual([item(ids.items[0]!).status, item(ids.items[0]!).received], [status, received]);
    }
});

for (const [clock, shift] of [['uguale', 0], ['arretrato', -3_600_000], ['in avanti', 3_600_000]] as const) for (const restores of [1, 2]) {
    test(`orologio ${clock}, ${restores === 1 ? 'un ripristino' : 'due ripristini'}: com’era la voce lo dice il medico, non l’orario`, async t => {
        const { copy, restore, next } = await restorable(t);
        const ids = seed(), id = ids.items[0]!;
        const first = await create(ids.patientId), second = await create(ids.patientId);
        const open = await copy(), at = Date.now();
        assert.equal((await change(id, { status: 'performed', ...on(BEFORE) })).status, 200);
        assert.equal((await report(ids, 0, 'receive', first.id)).status, 200);
        const closed = await copy();
        await restore(open);
        t.mock.timers.setTime(at + shift);
        assert.equal((await change(id, { status: 'booked', ...on(LATER) })).status, 200);
        assert.equal((await report(ids, 0, 'receive', second.id)).status, 200);
        if (restores === 2) await restore(closed);
        t.mock.timers.setTime(at + 1000);
        const truth = restores === 2 ? option('performed', BEFORE) : option('booked', LATER);
        const before = [item(id), recipe(ids), audits()];
        const alternatives = possible(restores === 2 ? BEFORE : LATER, option('performed', BEFORE), option('booked', LATER));
        assert.deepEqual(uncertain(await report(ids, 0, 'reopen')), alternatives);
        for (const invented of [option('prescribed', BEFORE + 1), option('booked', LATER + 1), option('performed', LATER - 1)]) assert.deepEqual(uncertain(await reopenAs(ids, invented)), alternatives);
        for (const document of [first.id, second.id]) {
            assert.equal((await replace(document)).body.code, 'REPORT_SOURCE_IN_USE');
            for (const refused of [await remove(ids, document), await report(ids, 0, 'reopen', document)]) assert.deepEqual([refused.status, refused.body.code], [409, 'report_changed']);
        }
        assert.deepEqual(await listed(ids), [[first.id, second.id]]);
        assert.deepEqual([item(id), recipe(ids), audits()], before);
        const { version } = item(id);
        assert.deepEqual(await next(reopenAs(ids, truth)), { status: 200, body: { success: true, reopenedAs: truth.status, reportReceivedAt: truth.reportReceivedAt } });
        assert.deepEqual(item(id), { status: truth.status, version: version + 1, received: restores === 2 ? BEFORE : LATER });
        assert.equal(recipe(ids), truth.status);
        for (const document of [first.id, second.id]) assert.equal((await remove(ids, document)).status, 200);
    });
}

test('due copie uguali prima del referto non fanno domande', async t => {
    const { copy, restore, next } = await restorable(t);
    const ids = seed(['booked']), open = await copy();
    await next(close(ids));
    await restore(open);
    await next(close(ids));
    for (const choice of [option('prescribed', null), option('booked', BEFORE)]) assert.deepEqual(uncertain(await reopenAs(ids, choice)), [option('booked', null)]);
    assert.deepEqual((await report(ids, 0, 'reopen')).body, { success: true, reopenedAs: 'booked' });
});

for (const [name, steps, expected] of [
    ['eseguita', [{ status: 'performed' }], 'performed'],
    ['prenotata dopo una correzione', [{ status: 'performed', performedAt: '2026-12-01T09:00:00.000Z' }, { status: 'booked' }], 'booked'],
] as const) test(`una nota abbandonata porta alla domanda, e il vero c’è, per la voce ${name}`, async t => {
    const { copy, restore, next } = await restorable(t);
    for (const undo of ['da Prestazioni', 'eliminando il documento']) {
        const ids = seed(), id = ids.items[0]!;
        for (const step of steps) assert.equal((await next(change(id, step))).status, 200);
        const open = await copy();
        await next(note(ids));
        await restore(open);
        const document = await next(close(ids));
        if (undo === 'da Prestazioni') assert.deepEqual(uncertain(await report(ids, 0, 'reopen')), possible(item(id).received, option(expected, null)));
        else assert.deepEqual([(await remove(ids, document)).status, documents(ids)], [409, [document]]);
        assert.equal((await reopenAs(ids, option(expected, null))).status, 200);
        assert.deepEqual([item(id).status, item(id).received], [expected, null], undo);
    }
});

test('la domanda mette per primi i passati registrati dalle due copie', async t => {
    const { copy, restore, next } = await restorable(t);
    const ids = seed(), id = ids.items[0]!;
    assert.equal((await next(change(id, { status: 'performed' }))).status, 200);
    const open = await copy();
    assert.equal((await next(change(id, { status: 'booked' }))).status, 200);
    await next(close(ids));
    await restore(open);
    await next(close(ids));
    await next(note(ids));
    assert.deepEqual(uncertain(await report(ids, 0, 'reopen')), possible(item(id).received, option('booked', null), option('performed', null)));
});

test('una modifica abbandonata alla stessa versione della chiusura non fa domande e non trattiene il documento', async t => {
    const { copy, restore, next } = await restorable(t);
    const ids = seed(['booked']), open = await copy();
    await next(note(ids));
    const id = await next(close(ids)), closed = await copy();
    await restore(open);
    for (const _ of [1, 2]) await next(note(ids));
    await restore(closed);
    assert.deepEqual(await listed(ids), [[id]]);
    assert.equal((await remove(ids, id)).status, 200);
    assert.equal(item(ids.items[0]!).status, 'booked');
});

test('basta una nota abbandonata oltre la versione attuale per chiedere, se la voce è stata chiusa due volte', async t => {
    const { copy, restore, next } = await restorable(t);
    const ids = seed(['booked']);
    await next(close(ids));
    assert.equal((await next(report(ids, 0, 'reopen'))).status, 200);
    assert.equal((await next(change(ids.items[0]!, { status: 'performed' }))).status, 200);
    await next(close(ids));
    const closed = await copy();
    await next(note(ids));
    await restore(closed);
    assert.deepEqual(uncertain(await report(ids, 0, 'reopen')), possible(item(ids.items[0]!).received, option('performed', null), option('booked', null)));
    assert.equal((await reopenAs(ids, option('performed', null))).status, 200);
    assert.deepEqual([item(ids.items[0]!).status, item(ids.items[0]!).received], ['performed', null]);
});

test('se la voce può essere nata con il referto la domanda lo comprende', async t => {
    const { copy, restore, next } = await restorable(t);
    const ids = seed(['report_received']), born = await copy();
    assert.equal((await next(report(ids, 0, 'reopen'))).body.reopenedAs, 'prescribed');
    assert.equal((await next(change(ids.items[0]!, { status: 'performed' }))).status, 200);
    await next(close(ids));
    await restore(born);
    for (const _ of [1, 2, 3]) await next(note(ids));
    assert.deepEqual(uncertain(await report(ids, 0, 'reopen')), possible(item(ids.items[0]!).received, option('performed', null)));
    assert.equal((await reopenAs(ids, option('prescribed', null))).body.reopenedAs, 'prescribed');
});

test('una voce nata con il referto e solo annotata in due copie si riapre dopo la domanda', async t => {
    const { copy, restore, next } = await restorable(t);
    const ids = seed(['report_received']), born = await copy();
    await next(note(ids));
    await restore(born);
    await next(note(ids));
    assert.deepEqual(uncertain(await report(ids, 0, 'reopen')), possible(null));
    assert.equal((await reopenAs(ids, option('prescribed', null))).body.reopenedAs, 'prescribed');
});

test('se manca un pezzo di storia non si esclude che la voce sia nata con il referto', async () => {
    for (const [name, versions, alternatives] of [['storia intera', [2, 3], 1], ['versione 2 senza eventi', [3], 2]] as const) {
        const ids = seed(['report_received']), id = ids.items[0]!;
        sql.prepare('UPDATE service_prescription_items SET version=3 WHERE id=?').run(id);
        for (const version of versions) trace(id, { changedFields: ['notes'], resourceVersion: version });
        trace(id, { changedFields: ['status'], flags: ['report-from:performed', 'report-date-from:null'], resourceVersion: 3 });
        const reopened = await report(ids, 0, 'reopen');
        if (alternatives === 1) assert.deepEqual(reopened.body, { success: true, reopenedAs: 'performed' }, name);
        else assert.deepEqual(uncertain(reopened), possible(null, option('performed', null)), name);
    }
});

test('una chiusura vecchia che non dice lo stato di prima resta una possibilità', async () => {
    const ids = seed(['report_received']), id = ids.items[0]!;
    sql.prepare('UPDATE service_prescription_items SET version=4, performed_at=?, report_received_at=? WHERE id=?').run(BEFORE, LATER, id);
    for (const [resourceVersion, changedFields, flags] of [[2, ['status', 'scheduledAt'], []], [3, ['status', 'performedAt'], []], [4, ['status', 'reportReceivedAt'], []],
        [3, ['status', 'reportReceivedAt'], ['report-from:booked', 'report-date-from:null']], [4, ['notes'], []]] as const) trace(id, { resourceVersion, changedFields, flags });
    assert.deepEqual(uncertain(await report(ids, 0, 'reopen')), possible(LATER, option('booked', null)));
});

for (const [status, field, shared] of [['performed', 'performed_at', 0], ['performed', 'performed_at', 1], ['booked', 'scheduled_at', 0]] as const) {
    test(`una chiusura vecchia nella copia in uso fa la domanda se un’altra copia ha chiuso prima: ${status}, ${shared} note comuni`, async t => {
        const { copy, restore, next } = await restorable(t);
        const ids = seed(), id = ids.items[0]!;
        const oldApp = (to: string, column: string) => {
            sql.prepare(`UPDATE service_prescription_items SET status=?, ${column}=?, version=version+1 WHERE id=?`).run(to, BEFORE, id);
            trace(id, { changedFields: ['status'], resourceVersion: item(id).version });
        };
        for (let edit = 0; edit < shared; edit += 1) await next(note(ids));
        const open = await copy();
        oldApp(status, field);
        await next(note(ids));
        oldApp('report_received', 'report_received_at');
        await next(note(ids));
        const closed = await copy();
        await restore(open);
        const document = await next(close(ids));
        await restore(closed);
        assert.equal((await report(ids, 0, 'reopen', document)).status, 409);
        assert.deepEqual(uncertain(await report(ids, 0, 'reopen')), possible(item(id).received, option('prescribed', null)));
        assert.equal((await reopenAs(ids, option(status, null))).body.reopenedAs, status);
        assert.equal(item(id).status, status);
    });
}

const oldApp = (id: string, body: { status?: string; scheduledAt?: number | null; performedAt?: number | null; reportReceivedAt?: number | null; notes?: string }) => {
    const columns = { status: 'status', scheduledAt: 'scheduled_at', performedAt: 'performed_at', reportReceivedAt: 'report_received_at', notes: 'notes' } as const;
    for (const [field, column] of Object.entries(columns)) if (field in body) sql.prepare(`UPDATE service_prescription_items SET ${column}=? WHERE id=?`).run(Object.entries(body).find(([key]) => key === field)![1], id);
    sql.prepare('UPDATE service_prescription_items SET version=version+1 WHERE id=?').run(id);
    trace(id, { changedFields: Object.keys(body), resourceVersion: item(id).version });
};

for (const [name, before] of [['una nota', { notes: 'ENC:sintetico:nota' }], ['un’altra data', { reportReceivedAt: BEFORE - 100 }], ['un altro stato', { status: 'booked', scheduledAt: BEFORE - 100, performedAt: null }]] as const)
    for (const dated of [true, false]) test(`chiusa con l’app vecchia dopo ${name}, dopo un ripristino si chiede com’era${dated ? '' : ' anche se le copie sembrano uguali'}`, async t => {
        const { copy, restore, next } = await restorable(t);
        const ids = seed(['performed']), id = ids.items[0]!;
        sql.prepare('UPDATE service_prescription_items SET performed_at=? WHERE id=?').run(BEFORE - 86400, id);
        const open = await copy();
        oldApp(id, before);
        const truth = item(id).status;
        oldApp(id, { status: 'report_received', reportReceivedAt: Math.floor(Date.now() / 1000) });
        const closed = await copy();
        await restore(open);
        assert.equal((await next(dated ? change(id, on(BEFORE)) : note(ids))).status, 200);
        const document = await next(close(ids));
        await restore(closed);
        const was = item(id);
        assert.equal((await report(ids, 0, 'reopen', document)).status, 409);
        const answers = uncertain(await report(ids, 0, 'reopen'));
        assert.deepEqual(item(id), was);
        assert.ok(Array.isArray(answers) && answers.some(answer => answer.status === truth && answer.reportReceivedAt === null));
        assert.equal((await reopenAs(ids, option(truth, null))).status, 200);
        assert.deepEqual([item(id).status, item(id).received], [truth, null]);
    });

const RANDOM_SEEDS = 8, RANDOM_STEPS = 60, reopened = { asked: 0, certain: 0 };
type Truth = { status: string; received: number | null; old: boolean; document?: string | undefined };
for (let seedNumber = 1; seedNumber <= RANDOM_SEEDS; seedNumber += 1) test(`passi casuali con copie e ripristini annidati, ${seedNumber % 2 ? 'ogni modifica' : 'solo chiusure, note e date'}, seme ${seedNumber}`, async t => {
    const { copy, restore } = await restorable(t);
    let state = seedNumber * 2654435761, truth: Truth | undefined, forked = false, named = false, questions = 0, certain = 0;
    const random = (size: number) => { state = Math.imul(state ^ (state >>> 15), state | 1); state ^= state + Math.imul(state ^ (state >>> 7), state | 61); return ((state ^ (state >>> 14)) >>> 0) % size; };
    const pick = <T>(values: readonly T[]) => values[random(values.length)]!;
    const waiting = ['prescribed', 'booked', 'performed'], first = pick([...waiting, 'report_received']);
    const ids = seed([first]), id = ids.items[0]!;
    if (first === 'report_received') truth = { status: 'prescribed', received: null, old: true };
    const copies: Array<{ artifact: unknown; version: number; truth: Truth | undefined }> = [];
    const day = () => pick([null, BEFORE, LATER, Math.floor(Date.now() / 1000)]);
    const dates = () => ({ [pick(['scheduledAt', 'performedAt', 'reportReceivedAt'])]: iso(day()) });
    const columns = () => sql.prepare<[string], { scheduled: number | null; performed: number | null }>('SELECT scheduled_at AS scheduled, performed_at AS performed FROM service_prescription_items WHERE id=?').get(id)!;
    const settled = (expected: Truth, received: number | null) => { assert.deepEqual([item(id).status, item(id).received], [expected.status, received]); truth = undefined; };
    const shut = async (old: boolean, step: () => Promise<string | void>) => {
        const { status, received } = item(id);
        const document = await step();
        assert.equal(item(id).status, 'report_received');
        truth = { status, received, old, document: document ?? undefined };
        named ||= !old;
    };
    const reopen = async () => {
        assert.ok(truth);
        const was = item(id), expected = truth;
        const answer = await report(ids, 0, 'reopen');
        if (!forked) {
            assert.equal(answer.status, 200);
            const { scheduled, performed } = columns();
            if (!expected.old) settled(expected, expected.received);
            else if (!named) settled({ ...expected, status: performed ? 'performed' : scheduled ? 'booked' : 'prescribed' }, null);
            truth = undefined;
        } else if (answer.status === 200) {
            certain += 1;
            assert.equal(expected.old, false);
            settled(expected, expected.received);
        } else {
            questions += 1;
            const answers = JSON.stringify(uncertain(answer)), exact = option(expected.status, expected.received);
            assert.deepEqual(item(id), was);
            if (expected.document) assert.equal((await remove(ids, expected.document)).status, 409);
            const lost = expected.old && !answers.includes(JSON.stringify(exact));
            assert.ok(!lost || ![null, was.received].includes(expected.received));
            const chosen = lost ? option(expected.status, null) : exact;
            assert.ok(answers.includes(JSON.stringify(chosen)), `${JSON.stringify(chosen)} fra ${answers}`);
            assert.equal((await reopenAs(ids, chosen)).status, 200);
            settled(expected, lost ? null : expected.received);
        }
    };
    const correct = async () => {
        assert.ok(truth);
        const was = item(id), expected = truth;
        const answer = await change(id, { status: 'performed' });
        if (answer.status === 409) {
            assert.ok(forked);
            assert.deepEqual(item(id), was);
        } else {
            assert.ok(!forked || !expected.old);
            assert.deepEqual([item(id).status, item(id).received], ['performed', expected.old && !named ? null : expected.old ? item(id).received : expected.received]);
            truth = undefined;
        }
    };
    for (let step = 0; step < RANDOM_STEPS; step += 1) {
        const { status, version } = item(id), closed = status === 'report_received', action = seedNumber % 2 ? random(12) : pick([0, 1, 1, 2, 3, 6, 8, 9]);
        if (action === 0 || !copies.length) copies.push({ artifact: await copy(), version, truth });
        else if (action === 1) {
            const saved = pick(copies);
            forked ||= version > saved.version;
            await restore(saved.artifact);
            truth = saved.truth;
        } else if (action === 2) assert.equal((await note(ids)).status, 200);
        else if (action === 3) assert.equal((await change(id, dates())).status, 200);
        else if (action === 4) oldApp(id, pick([{ notes: 'ENC:sintetico:nota' }, { reportReceivedAt: day() }, { performedAt: day() }, { scheduledAt: day() }]));
        else if (closed) await (action < 10 ? reopen() : correct());
        else if (seedNumber % 2 === 0) await shut(false, () => close(ids));
        else if (action === 5) oldApp(id, { status: pick(waiting), performedAt: day(), scheduledAt: day() });
        else if (action < 8) await change(id, { status: pick(['prescribed', 'booked', 'performed', 'cancelled']), ...(random(2) ? dates() : {}) });
        else if (status === 'cancelled') assert.equal((await change(id, { status: 'prescribed' })).status, 200);
        else if (action === 8) await shut(false, () => close(ids));
        else if (action === 9) await shut(false, async () => { assert.equal((await report(ids, 0, 'receive')).status, 200); });
        else if (action === 10) await shut(false, async () => { assert.equal((await change(id, { status: 'report_received', ...(random(2) ? on(LATER) : {}) })).status, 200); });
        else await shut(true, async () => oldApp(id, { status: 'report_received', ...(random(3) ? { reportReceivedAt: day() } : {}) }));
        t.mock.timers.tick(pick([0, 1000, 3_600_000, 86_400_000]));
    }
    t.diagnostic(`domande ${questions}, certe dopo un ripristino ${certain}`);
    reopened.asked += questions;
    reopened.certain += certain;
});
test('i passi casuali attraversano sia la domanda sia la riapertura certa', () => assert.ok(reopened.asked && reopened.certain));

test('due copie con l’audit che non dice la data di prima portano sempre alla domanda', async () => {
    for (const other of [LATER, LATER + 86400]) {
        const ids = seed(['report_received']), id = ids.items[0]!;
        sql.prepare('UPDATE service_prescription_items SET version=2, report_received_at=? WHERE id=?').run(LATER, id);
        for (const at of [LATER, other]) trace(id, { changedFields: ['status', 'reportReceivedAt'], flags: ['report-from:performed'], resourceVersion: 2 }, at);
        assert.deepEqual(uncertain(await report(ids, 0, 'reopen')), possible(LATER));
    }
});

test('la scelta vale solo per riaprire da Prestazioni', async () => {
    const ids = seed(), id = await close(ids), before = [item(ids.items[0]!), audits()];
    const choice = option('prescribed', null);
    for (const [name, body] of Object.entries({ 'dal documento': { reportAction: 'reopen', attachmentId: id, reopenAs: choice }, chiusura: { reportAction: 'receive', reopenAs: choice },
        'stato non in attesa': { reportAction: 'reopen', reopenAs: { ...choice, status: 'cancelled' } }, 'data mancante': { reportAction: 'reopen', reopenAs: { status: 'prescribed' } },
        'data non valida': { reportAction: 'reopen', reopenAs: { ...choice, reportReceivedAt: 'ieri' } } })) {
        assert.equal((await change(ids.items[0]!, { patientId: ids.patientId, ...body })).status, 400, name);
    }
    assert.deepEqual([item(ids.items[0]!), audits()], before);
});

test('una ricetta senza numero si riconosce dal nome o dal codice', async () => {
    const ids = seed(['prescribed', 'prescribed']);
    sql.prepare("UPDATE service_prescription_items SET service_name='Emocromo', code_system='LOINC' WHERE id=?").run(ids.items[0]!);
    sql.prepare("UPDATE service_prescription_items SET service_name='Glicemia', code_system='LOINC', service_code='2345-7' WHERE id=?").run(ids.items[1]!);
    const recipes: ServicePrescription[] = await (await recipesRoute.GET(call('GET', `/api/service-prescriptions?patientId=${ids.patientId}`))).json();
    const items: ServicePrescriptionItem[] = await (await itemsRoute.GET(call('GET', `/api/service-prescription-items?patientId=${ids.patientId}`))).json();
    assert.deepEqual([recipes[0]!.requestReference, items[0]!.serviceCode], [null, null]);
    const { open } = reportWaitsOf(recipes.map(row => ({ ...row, prescribedAt: new Date(row.prescribedAt) })), items, []);
    const { possible } = matchReportWaits({ key: 'foglio', classification: 'lab_report', date: '2026-12-20', text: 'Emocromo nella norma', request: false,
        facts: [{ factId: 'f', kind: 'observation', origin: 'parser:lab', evidence: null, negated: false, decision: 'pending', values: { code: '2345-7' } }] }, open);
    assert.deepEqual(possible.map(wait => reportWaitLabel(wait, open, 2026)), ['Glicemia, chiesta il 30/11', 'Emocromo, chiesta il 30/11']);
});

test('un backup ripristinato altrove conserva il legame e la riapertura', async () => {
    const ids = seed(['booked']);
    const { id } = await create(ids.patientId, [{ id: ids.items[0]!, version: 1 }]);
    const artifact = await backupRoute.GET();
    assert.equal(artifact.status, 200);
    const target = fs.mkdtempSync(path.join(path.dirname(dir), 'report-wait-restored-'));
    fs.writeFileSync(path.join(target, 'copia.mediflow'), await artifact.text());
    const script = `
        const fs = await import('node:fs');
        const { openDbServer } = await import('./lib/db-server.ts');
        const db = openDbServer();
        const { parseBackupArtifact } = await import('./lib/backup-artifact.ts');
        const { restoreBackupArtifact } = await import('./lib/backup-restore-executor.ts');
        restoreBackupArtifact(await parseBackupArtifact(JSON.parse(fs.readFileSync(process.env.MEDIFLOW_DATA_DIR + '/copia.mediflow', 'utf8'))), () => false);
        const { bindSyntheticArchiveSessions } = await import('./lib/security/web-auth-lifecycle-owner-test-fixture.ts');
        bindSyntheticArchiveSessions('synthetic-session');
        const writer = await import('./lib/service-prescription-write.ts');
        const linked = await writer.listHostServicePrescriptionItems({ patientId: '${ids.patientId}' });
        const context = { request: new Request('http://localhost/x'), session: { id: 'synthetic-session', userId: 'synthetic-user', authChannel: 'web' }, id: '${ids.items[0]!}' };
        const reopened = await writer.updateHostServicePrescriptionItem(context, { version: 2, patientId: '${ids.patientId}', reportAction: 'reopen', attachmentId: '${id}' });
        console.log(JSON.stringify({ linked: linked.flatMap(item => item.reportDocumentIds), reopened, status: db.prepare('SELECT status FROM service_prescription_items').pluck().all() }));`;
    const output = execFileSync(process.execPath, ['--import', pathToFileURL(path.join(root, 'scripts/register-strip-types-loader.mjs')).href,
        '--input-type=module', '--eval', script], { cwd: root, encoding: 'utf8', env: { ...process.env, MEDIFLOW_DATA_DIR: target } });
    const restored = JSON.parse(output.trim().split('\n').at(-1)!);
    assert.deepEqual(restored.linked, [id]);
    assert.deepEqual(restored.reopened, { status: 200, value: { success: true, reopenedAs: 'booked' } });
    assert.ok(restored.status.includes('booked'));
});
