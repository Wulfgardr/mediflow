import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { expect, test } from './fixtures/isolated-runtime';
import { documentRequests, fetchInterceptedRequest } from './fixtures/trusted-web-request';
import { bootstrapUnlockedSession, openUnlockedDocument } from './utils';

const pin = '2468';
const executePath = '/api/ambulatories/commands/execute';
const originalDeletedAt = 1_700_000_000;
const originalDeletionReason = 'synthetic prior deletion';

test.use({ existingPin: pin });

const scenarios = [
    ['delete', true, false], ['delete', false, false],
    ['clear', true, false], ['clear', false, false],
    ['clear', true, true], ['clear', false, true],
] as const;

for (const [operation, applied, withTrash] of scenarios) {
    const outcome = applied ? 'eseguito' : 'non inoltrato';
    const trashLabel = withTrash ? ', con scheda nel cestino' : '';
    test(`WUL-1000: comando sede ${operation}, ${outcome}, risposta persa${trashLabel}`, async ({ page, isolatedRuntime }, testInfo) => {
        await bootstrapUnlockedSession(page, pin);
        const web = documentRequests(page);
        const name = 'Sede sintetica';
        const created = await web.post('/api/ambulatories', { data: { name, type: 'test' } });
        expect(created.status(), await created.text()).toBe(201);
        const { id: siteId } = await created.json();
        const file = join(isolatedRuntime.dataDirectory, 'medical.db');
        const patientIds = operation === 'clear'
            ? Array.from({ length: withTrash ? 2 : 1 }, () => randomUUID())
            : [];
        const [activeId, trashedId] = patientIds;
        if (operation === 'clear') {
            for (const [index, id] of patientIds.entries()) {
                const patient = await web.post('/api/patients', { data: {
                    id, firstName: 'Persona', lastName: 'Sintetica', taxCode: `SYN-WUL1000-SEDE-${index}`,
                } });
                expect(patient.status(), await patient.text()).toBe(201);
            }
            const db = new Database(file, { fileMustExist: true });
            try {
                db.transaction(() => {
                    for (const id of patientIds) {
                        db.prepare('DELETE FROM patients_to_ambulatories WHERE patient_id=?').run(id);
                        db.prepare('INSERT INTO patients_to_ambulatories (patient_id, ambulatory_id) VALUES (?, ?)').run(id, siteId);
                        db.prepare('UPDATE patients SET ambulatory_id=? WHERE id=?').run(siteId, id);
                    }
                    if (trashedId) db.prepare('UPDATE patients SET deleted_at=?, deletion_reason=? WHERE id=?')
                        .run(originalDeletedAt, originalDeletionReason, trashedId);
                })();
                expect(db.prepare('SELECT patient_id FROM patients_to_ambulatories WHERE ambulatory_id=? ORDER BY patient_id')
                    .pluck().all(siteId)).toEqual([...patientIds].sort());
            } finally { db.close(); }
        }
        await openUnlockedDocument(page, '/settings/ambulatories', pin);
        const row = page.getByRole('treeitem').filter({ has: page.getByRole('heading', { name, exact: true }) });
        await row.getByRole('button', { name: 'Azioni', exact: true }).click();
        await page.getByRole('menuitem', { name: operation === 'delete' ? 'Elimina sede' : 'Svuota ambiente di test' }).click();
        const dialog = page.getByRole('dialog');
        await dialog.getByLabel('PIN di conferma').fill(pin);

        let attempts = 0;
        let serverStatus: number | null = null;
        let failReadback = operation === 'clear' && applied && !withTrash;
        await page.route(url => url.pathname === '/api/ambulatories' && url.searchParams.get('membershipPresence') === '1', async route => {
            if (failReadback) return route.abort('failed');
            await route.continue();
        });
        await page.route(`**${executePath}`, async route => {
            expect(route.request().method()).toBe('POST');
            attempts += 1;
            if (applied) {
                const response = await fetchInterceptedRequest(route, { maxRetries: 0, maxRedirects: 0 });
                serverStatus = response.status();
                await response.dispose();
            }
            await route.abort('failed');
        });
        const responseLost = page.waitForEvent('requestfailed', {
            predicate: request => request.method() === 'POST' && new URL(request.url()).pathname === executePath,
        });
        await dialog.getByRole('button', { name: operation === 'delete' ? 'Elimina' : 'Svuota', exact: true }).click();
        await responseLost;
        expect(serverStatus).toBe(applied ? 200 : null);
        if (trashedId) {
            const db = new Database(file, { readonly: true, fileMustExist: true });
            try {
                expect(db.prepare('SELECT patient_id FROM patients_to_ambulatories WHERE ambulatory_id=? ORDER BY patient_id')
                    .pluck().all(siteId)).toEqual(applied ? [] : [...patientIds].sort());
                expect(db.prepare('SELECT deleted_at, deletion_reason FROM patients WHERE id=?').get(trashedId))
                    .toEqual({ deleted_at: originalDeletedAt, deletion_reason: originalDeletionReason });
                const previouslyActive = db.prepare('SELECT deleted_at FROM patients WHERE id=?').pluck().get(activeId);
                if (applied) expect(previouslyActive).toEqual(expect.any(Number));
                else expect(previouslyActive).toBeNull();
            } finally { db.close(); }
        }
        if (failReadback) {
            await expect(dialog.getByRole('status')).toHaveText('Esito del comando non accertato.');
            await dialog.screenshot({ path: testInfo.outputPath('sede-esito-non-accertato.png') });
            failReadback = false;
            await dialog.getByRole('button', { name: 'Verifica', exact: true }).click();
        }
        const expected = operation === 'delete'
            ? applied ? 'La sede non è più presente.' : 'La sede è ancora presente.'
            : applied ? 'La sede non ha più pazienti.' : 'La sede ha ancora pazienti.';
        await expect(dialog.getByRole('status')).toHaveText(expected);
        expect(attempts).toBe(1);
        await dialog.screenshot({ path: testInfo.outputPath(`sede-${operation}-${outcome}.png`) });
    });
}
