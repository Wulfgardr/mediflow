import { expect, test } from '@playwright/test';
import Database from 'better-sqlite3';
import { isAbsolute, join } from 'node:path';
import { z } from 'zod';
import { bootstrapUnlockedSession, openPatientSection, unlockIfNeeded } from './utils';
import { documentRequests, fetchInterceptedRequest } from './fixtures/trusted-web-request';

const listed = z.array(z.object({ id: z.string(), version: z.number(), status: z.string() }));

test('Web service prescriptions and items retain the draft on audit failure and persist each accepted action', async ({ page, baseURL }, testInfo) => {
    test.skip(process.env.MF085_SYNTHETIC_E2E !== '1', 'Requires an isolated synthetic server.');
    const dir = process.env.MEDIFLOW_DATA_DIR;
    const url = new URL(baseURL!);
    if (!dir || !isAbsolute(dir) || url.hostname !== '127.0.0.1' || !url.port || url.port === '3000') throw new Error('Dedicated synthetic data and loopback port required');
    const errors: string[] = [];
    page.on('pageerror', error => errors.push(error.message));
    await bootstrapUnlockedSession(page, process.env.E2E_PIN || '1234');
    const patientId = await page.evaluate(async () => {
        const suffix = Date.now().toString().slice(-8);
        const response = await fetch('/api/patients', { method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ firstName: 'Prestazione', lastName: 'Sintetica', taxCode: `PRE${suffix.padStart(13, '0')}`,
                birthDate: '1980-01-01T00:00:00.000Z', diagnoses: [] }) });
        if (response.status !== 201) throw new Error(`Synthetic patient create: ${response.status}`);
        const { id } = await response.json();
        if (typeof id !== 'string') throw new Error('Synthetic patient id missing');
        return id;
    });
    const read = () => {
        const db = new Database(join(dir, 'medical.db'), { readonly: true, fileMustExist: true });
        try { return {
            rows: db.prepare<[string], Record<string, unknown>>('SELECT * FROM service_prescriptions WHERE patient_id=?').all(patientId),
            items: db.prepare<[string], Record<string, unknown>>('SELECT * FROM service_prescription_items WHERE patient_id=? ORDER BY ordinal').all(patientId),
            events: db.prepare<[], Record<string, unknown>>("SELECT event_type, subject_ref, actor_ref, source_surface, redacted_metadata FROM audit_events WHERE event_type LIKE 'service.prescription%' ORDER BY rowid").all(),
        }; } finally { db.close(); }
    };
    const http = async (kind: string) => {
        const response = await documentRequests(page).get(`/api/${kind}?patientId=${patientId}`);
        expect(response.status()).toBe(200); return listed.parse(await response.json());
    };
    await page.goto(`/patients/${patientId}/modules`);
    await unlockIfNeeded(page, process.env.E2E_PIN || '1234');
    await openPatientSection(page, 'prestazioni');
    const pane = page.locator('#prestazioni');
    await pane.getByRole('button', { name: 'Nuova prestazione', exact: true }).click();
    await pane.getByLabel('Nome prestazione (raggruppa le voci)').fill('Controllo sintetico di verifica');
    await pane.getByLabel('Voci richieste - una per riga, opzionale CODICE NOME').fill('Voce sintetica uno\nVoce sintetica due');
    await pane.getByPlaceholder('Motivazione e quesito alla base della richiesta').fill('Quesito sintetico riservato');
    const before = read();
    const faultDb = new Database(join(dir, 'medical.db'), { fileMustExist: true });
    try {
        faultDb.exec("CREATE TRIGGER synthetic_service_ui_audit BEFORE INSERT ON audit_events WHEN NEW.event_type='service.prescription.created' BEGIN SELECT RAISE(IGNORE); END");
        const failed = page.waitForResponse(r => new URL(r.url()).pathname === '/api/service-prescription-sets' && r.request().method() === 'POST');
        await pane.getByRole('button', { name: 'Salva prestazione', exact: true }).click();
        const failedResponse = await failed;
        expect(failedResponse.status(), await failedResponse.text()).toBe(500);
        await expect(pane.getByLabel('Nome prestazione (raggruppa le voci)')).toHaveValue('Controllo sintetico di verifica');
        expect(read()).toEqual(before);
        expect(await http('service-prescriptions')).toHaveLength(0);
    } finally { faultDb.exec('DROP TRIGGER IF EXISTS synthetic_service_ui_audit'); faultDb.close(); }
    const created = page.waitForResponse(r => new URL(r.url()).pathname === '/api/service-prescription-sets' && r.request().method() === 'POST');
    await pane.getByRole('button', { name: 'Riprova', exact: true }).click();
    expect((await created).status()).toBe(201);
    await expect(pane.getByText('Controllo sintetico di verifica', { exact: true })).toBeVisible();
    await expect.poll(() => read().items.length).toBe(2);
    const initial = read();
    expect(initial.rows).toHaveLength(1);
    const parentId = String(initial.rows[0].id);
    const itemIds = initial.items.map(item => String(item.id));
    const refs = [parentId, ...itemIds];
    const ownedEvents = (state: ReturnType<typeof read>) => state.events.filter(event => refs.includes(String(event.subject_ref)));
    expect(initial.rows[0]).toMatchObject({ version: 1, patient_id: patientId });
    expect(String(initial.rows[0].clinical_question)).toMatch(/^ENC:/u);
    expect(ownedEvents(initial).map(event => event.event_type).sort()).toEqual(['service.prescription.created', 'service.prescription_item.created', 'service.prescription_item.created']);
    expect(await http('service-prescriptions')).toHaveLength(1);
    expect(await http('service-prescription-items')).toHaveLength(2);
    const updated = page.waitForResponse(r => new URL(r.url()).pathname === `/api/service-prescriptions/${parentId}` && r.request().method() === 'PUT');
    await pane.getByRole('button', { name: 'Azioni prestazione Controllo sintetico di verifica', exact: true }).click();
    await page.getByRole('menuitem', { name: 'Segna eseguita', exact: true }).click();
    expect((await updated).status()).toBe(200);
    await expect.poll(() => read().items.every(item => item.status === 'performed' && item.version === 2)).toBe(true);
    const afterUpdate = read();
    expect(afterUpdate.rows[0]).toMatchObject({ version: 2, status: 'performed' });
    expect(afterUpdate.rows[0].clinical_question).toBe(initial.rows[0].clinical_question);
    expect(ownedEvents(afterUpdate)).toHaveLength(6);
    for (const ref of refs) expect(ownedEvents(afterUpdate).filter(event => event.subject_ref === ref).map(event => JSON.parse(String(event.redacted_metadata)).resourceVersion)).toEqual([1, 2]);
    expect((await http('service-prescriptions'))[0]).toMatchObject({ version: 2, status: 'performed' });
    expect((await http('service-prescription-items')).every(item => item.version === 2 && item.status === 'performed')).toBe(true);
    await page.screenshot({ path: testInfo.outputPath('service-performed.png'), fullPage: false });
    const nextRemoval = () => page.waitForResponse(r => new URL(r.url()).pathname === `/api/service-prescriptions/${parentId}` && r.request().method() === 'DELETE');
    const deletionPaths: string[] = [];
    page.on('request', request => {
        if (request.method() === 'DELETE') deletionPaths.push(new URL(request.url()).pathname);
    });
    await pane.getByRole('button', { name: 'Azioni prestazione Controllo sintetico di verifica', exact: true }).click();
    await page.getByRole('menuitem', { name: 'Elimina prestazione', exact: true }).click();
    const edited = await page.evaluate(async (id) => {
        const response = await fetch(`/api/service-prescription-items/${id}`, {
            method: 'PUT', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ version: 2, reportReceivedAt: '2026-07-19T10:00:00Z' }),
        });
        return response.status;
    }, itemIds[0]);
    expect(edited).toBe(200);
    const conflict = nextRemoval();
    const refreshed = Promise.all(['service-prescriptions', 'service-prescription-items'].map(resource =>
        page.waitForResponse(response => response.request().method() === 'GET'
            && new URL(response.url()).pathname === `/api/${resource}` && response.ok())));
    await page.getByRole('dialog').getByRole('button', { name: 'Elimina', exact: true }).click();
    expect((await conflict).status()).toBe(409);
    await expect(pane.getByRole('alert')).toContainText('Eliminazione non confermata');
    expect(read().items.find(row => row.id === itemIds[0])).toMatchObject({ version: 3 });
    await refreshed;
    await pane.getByRole('button', { name: 'Azioni prestazione Controllo sintetico di verifica', exact: true }).click();
    await page.getByRole('menuitem', { name: 'Elimina prestazione', exact: true }).click();
    const removed = nextRemoval();
    await page.getByRole('dialog').getByRole('button', { name: 'Elimina', exact: true }).click();
    expect((await removed).status()).toBe(200);
    expect(deletionPaths).toEqual([`/api/service-prescriptions/${parentId}`, `/api/service-prescriptions/${parentId}`]);
    await expect(pane.getByText('Controllo sintetico di verifica', { exact: true })).toHaveCount(0);
    const deleted = read();
    expect(deleted.rows).toHaveLength(0); expect(deleted.items).toHaveLength(0);
    expect(await http('service-prescriptions')).toHaveLength(0); expect(await http('service-prescription-items')).toHaveLength(0);
    const events = ownedEvents(deleted);
    expect(events).toHaveLength(8);
    expect(events.at(-1)).toMatchObject({ event_type: 'service.prescription.deleted', subject_ref: parentId });
    expect(JSON.parse(String(events.at(-1)?.redacted_metadata)).resourceVersion).toBe(2);
    expect(events.every(event => event.source_surface === 'web')).toBe(true);
    expect(JSON.stringify(events)).not.toContain('Quesito sintetico'); expect(JSON.stringify(events)).not.toContain('ENC:');
    expect(errors).toEqual([]);
    await testInfo.attach('readback.json', { contentType: 'application/json', body: JSON.stringify({ parentId, itemIds, events, cascadeDeleted: true }) });
});

test('Web prescription with several items is written whole or not at all, and a lost answer is retried without duplicates', async ({ page, baseURL }, testInfo) => {
    test.skip(process.env.MF085_SYNTHETIC_E2E !== '1', 'Requires an isolated synthetic server.');
    const dir = process.env.MEDIFLOW_DATA_DIR;
    const url = new URL(baseURL!);
    if (!dir || !isAbsolute(dir) || url.hostname !== '127.0.0.1' || !url.port || url.port === '3000') throw new Error('Dedicated synthetic data and loopback port required');
    const errors: string[] = [];
    page.on('pageerror', error => errors.push(error.message));
    await bootstrapUnlockedSession(page, process.env.E2E_PIN || '1234');
    const patientId = await page.evaluate(async () => {
        const suffix = Date.now().toString().slice(-8);
        const response = await fetch('/api/patients', { method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ firstName: 'Voci', lastName: 'Sintetiche', taxCode: `VOC${suffix.padStart(13, '0')}`,
                birthDate: '1980-01-01T00:00:00.000Z', diagnoses: [] }) });
        if (response.status !== 201) throw new Error(`Synthetic patient create: ${response.status}`);
        const { id } = await response.json();
        if (typeof id !== 'string') throw new Error('Synthetic patient id missing');
        return id;
    });
    const read = () => {
        const db = new Database(join(dir, 'medical.db'), { readonly: true, fileMustExist: true });
        try { return {
            rows: db.prepare<[string], Record<string, unknown>>('SELECT id, patient_id, service_name, clinical_question FROM service_prescriptions WHERE patient_id=? ORDER BY rowid').all(patientId),
            items: db.prepare<[string], Record<string, unknown>>('SELECT id, prescription_id, ordinal, service_name FROM service_prescription_items WHERE patient_id=? ORDER BY rowid').all(patientId),
            events: db.prepare<[], Record<string, unknown>>("SELECT event_type, subject_ref FROM audit_events WHERE event_type LIKE 'service.prescription%' ORDER BY rowid").all(),
        }; } finally { db.close(); }
    };
    const sentBody = z.looseObject({ entries: z.array(z.looseObject({ prescription: z.looseObject({ id: z.string(), patientId: z.string() }),
        items: z.array(z.looseObject({ id: z.string(), prescriptionId: z.string() })) })) });
    const sent: Array<z.infer<typeof sentBody>> = [];
    page.on('request', request => {
        if (request.method() === 'POST' && new URL(request.url()).pathname.startsWith('/api/service-prescription')) sent.push(sentBody.parse(request.postDataJSON()));
    });
    const sentGesture = (index: number) => {
        const entry = sent[index]?.entries[0];
        if (!entry) throw new Error(`Gesture ${index} was not sent`);
        return entry;
    };
    const writes = () => page.waitForResponse(r => new URL(r.url()).pathname.startsWith('/api/service-prescription') && r.request().method() === 'POST');
    await page.goto(`/patients/${patientId}/modules`);
    await unlockIfNeeded(page, process.env.E2E_PIN || '1234');
    await openPatientSection(page, 'prestazioni');
    const pane = page.locator('#prestazioni');
    const fill = async (name: string, items: string) => {
        await pane.getByRole('button', { name: 'Nuova prestazione', exact: true }).click();
        await pane.getByLabel('Nome prestazione (raggruppa le voci)').fill(name);
        await pane.getByLabel('Voci richieste - una per riga, opzionale CODICE NOME').fill(items);
        await pane.getByPlaceholder('Motivazione e quesito alla base della richiesta').fill('Quesito sintetico riservato');
    };

    await fill('Esami sintetici in blocco', 'Voce sintetica uno\nVoce sintetica due\nVoce sintetica tre');
    const before = read();
    const faultDb = new Database(join(dir, 'medical.db'), { fileMustExist: true });
    try {
        faultDb.exec(`CREATE TRIGGER synthetic_service_item_failure BEFORE INSERT ON service_prescription_items WHEN NEW.patient_id='${patientId}' AND NEW.ordinal=1 BEGIN SELECT RAISE(ABORT, 'SYNTHETIC_ITEM_FAILURE'); END`);
        await pane.getByRole('button', { name: 'Salva prestazione', exact: true }).click();
        await expect(pane.getByRole('alert')).toBeVisible();
        expect(read(), 'a failing item leaves no prescription, no item and no audit of the gesture').toEqual(before);
    } finally { faultDb.exec('DROP TRIGGER IF EXISTS synthetic_service_item_failure'); faultDb.close(); }
    expect(sent.map(body => body.entries.length)).toEqual([1]);
    await expect(pane.getByRole('alert')).toHaveText('Esito del salvataggio non confermato.');
    await expect(pane.getByLabel('Nome prestazione (raggruppa le voci)')).toBeDisabled();
    await expect(pane.getByLabel('Nome prestazione (raggruppa le voci)')).toHaveValue('Esami sintetici in blocco');
    const retried = writes();
    await pane.getByRole('button', { name: 'Riprova', exact: true }).click();
    expect((await retried).status()).toBe(201);
    expect(sent[1], 'the retry resends the same ids').toEqual(sent[0]);
    const first = sentGesture(0);
    expect(first.prescription.patientId).toBe(patientId);
    await expect(pane.getByText('Esami sintetici in blocco', { exact: true })).toBeVisible();
    const committed = read();
    expect(committed.rows.map(row => row.id)).toEqual([first.prescription.id]);
    expect(committed.items.map(item => [item.id, item.prescription_id, item.ordinal])).toEqual(first.items.map((item, index) => [item.id, first.prescription.id, index]));
    expect(String(committed.rows[0]?.clinical_question)).toMatch(/^ENC:/u);
    expect(committed.items.every(item => String(item.service_name).startsWith('ENC:'))).toBe(true);
    const own = (state: ReturnType<typeof read>, ids: string[]) => state.events.filter(event => ids.includes(String(event.subject_ref))).map(event => event.event_type);
    const firstIds = [first.prescription.id, ...first.items.map(item => item.id)];
    expect(own(committed, firstIds)).toEqual(['service.prescription.created', ...first.items.map(() => 'service.prescription_item.created')]);
    const items = await documentRequests(page).get(`/api/service-prescription-items?patientId=${patientId}`);
    expect(items.status()).toBe(200);
    expect(listed.parse(await items.json()).map(item => item.id).sort()).toEqual(first.items.map(item => item.id).sort());
    await expect(pane.getByText('3 voci di dettaglio', { exact: false })).toBeVisible();

    await fill('Controllo sintetico con risposta persa', 'Voce sintetica quattro\nVoce sintetica cinque');
    await page.route('**/api/service-prescription-sets', async route => {
        const response = await fetchInterceptedRequest(route);
        await route.abort('failed');
        expect(response.status()).toBe(201);
    });
    await pane.getByRole('button', { name: 'Salva prestazione', exact: true }).click();
    await expect(pane.getByRole('alert')).toHaveText('Esito del salvataggio non confermato.');
    await page.unroute('**/api/service-prescription-sets');
    const lost = sentGesture(2);
    expect(read().rows.map(row => row.id), 'the server committed the gesture whose answer was lost').toEqual([first.prescription.id, lost.prescription.id]);
    const replayed = writes();
    await pane.getByRole('button', { name: 'Riprova', exact: true }).click();
    const replay = await replayed;
    expect(replay.status()).toBe(200);
    expect(await replay.json()).toMatchObject({ replayed: true });
    expect(sent[3]).toEqual(sent[2]);
    await expect(pane.getByText('Controllo sintetico con risposta persa', { exact: true })).toBeVisible();
    await expect(pane.getByLabel('Nome prestazione (raggruppa le voci)')).toHaveCount(0);
    const final = read();
    expect(final.rows).toHaveLength(2);
    expect(final.items.filter(item => item.prescription_id === lost.prescription.id).map(item => item.id)).toEqual(lost.items.map(item => item.id));
    const lostIds = [lost.prescription.id, ...lost.items.map(item => item.id)];
    expect(own(final, lostIds)).toEqual(['service.prescription.created', 'service.prescription_item.created', 'service.prescription_item.created']);

    await fill('Prestazione sintetica riaperta', 'Voce sintetica sei\nVoce sintetica sette');
    await page.route('**/api/service-prescription-sets', async route => {
        const response = await fetchInterceptedRequest(route);
        await route.abort('failed');
        expect(response.status()).toBe(201);
    });
    await pane.getByRole('button', { name: 'Salva prestazione', exact: true }).click();
    await expect(pane.getByRole('alert')).toHaveText('Esito del salvataggio non confermato.');
    await page.unroute('**/api/service-prescription-sets');
    const reopenedSent = sent.length - 1;
    await pane.getByRole('button', { name: 'Nuova prestazione', exact: true }).click();
    await expect(pane.getByLabel('Nome prestazione (raggruppa le voci)')).toHaveCount(0);
    await pane.getByRole('button', { name: 'Nuova prestazione', exact: true }).click();
    await expect(pane.getByLabel('Nome prestazione (raggruppa le voci)')).toBeDisabled();
    await expect(pane.getByLabel('Nome prestazione (raggruppa le voci)')).toHaveValue('Prestazione sintetica riaperta');
    const reopenedReplay = writes();
    await pane.getByRole('button', { name: 'Riprova', exact: true }).click();
    expect((await reopenedReplay).status()).toBe(200);
    expect(sent[reopenedSent + 1], 'closing and reopening keeps the same ids').toEqual(sent[reopenedSent]);
    await expect(pane.getByText('Prestazione sintetica riaperta', { exact: true })).toBeVisible();
    expect(read().rows).toHaveLength(3);

    await fill('Prestazione sintetica annullata', 'Voce sintetica otto\nVoce sintetica nove');
    await page.route('**/api/service-prescription-sets', route => route.abort('failed'));
    await pane.getByRole('button', { name: 'Salva prestazione', exact: true }).click();
    await expect(pane.getByRole('alert')).toHaveText('Esito del salvataggio non confermato.');
    await page.unroute('**/api/service-prescription-sets');
    await pane.getByRole('button', { name: 'Annulla', exact: true }).click();
    await expect(pane.getByRole('alert')).toHaveText('Salvataggio non confermato. Controlla l’elenco prima di inserire di nuovo la prestazione.');
    await pane.getByRole('button', { name: 'Nuova prestazione', exact: true }).click();
    await expect(pane.getByLabel('Nome prestazione (raggruppa le voci)')).toBeEnabled();
    await expect(pane.getByLabel('Nome prestazione (raggruppa le voci)')).toHaveValue('');
    await expect(pane.getByRole('button', { name: 'Salva prestazione', exact: true })).toBeVisible();
    expect(read().rows).toHaveLength(3);
    expect(errors).toEqual([]);
    await page.screenshot({ path: testInfo.outputPath('service-items-atomic.png'), fullPage: false });
    await testInfo.attach('readback.json', { contentType: 'application/json', body: JSON.stringify({ first: firstIds, lost: lostIds, final: { rows: final.rows.length, items: final.items.length }, reopened: sentGesture(reopenedSent).prescription.id }) });
});
