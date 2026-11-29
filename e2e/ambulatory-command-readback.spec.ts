import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { expect, test } from './fixtures/isolated-runtime';
import { documentRequests, fetchInterceptedRequest } from './fixtures/trusted-web-request';
import { bootstrapUnlockedSession, openUnlockedDocument } from './utils';

const pin = '2468';
const executePath = '/api/ambulatories/commands/execute';

test.use({ existingPin: pin });

for (const operation of ['delete', 'clear'] as const) {
    for (const applied of [true, false]) {
        const outcome = applied ? 'eseguito' : 'non inoltrato';
        test(`WUL-1000: comando sede ${operation}, ${outcome}, risposta persa`, async ({ page, isolatedRuntime }, testInfo) => {
            await bootstrapUnlockedSession(page, pin);
            const web = documentRequests(page);
            const name = 'Sede sintetica';
            const created = await web.post('/api/ambulatories', { data: { name, type: 'test' } });
            expect(created.status(), await created.text()).toBe(201);
            const { id: siteId } = await created.json();
            if (operation === 'clear') {
                const patientId = randomUUID();
                const patient = await web.post('/api/patients', { data: {
                    id: patientId, firstName: 'Persona', lastName: 'Sintetica', taxCode: 'SYN-WUL1000-SEDE',
                } });
                expect(patient.status(), await patient.text()).toBe(201);
                const db = new Database(join(isolatedRuntime.dataDirectory, 'medical.db'), { fileMustExist: true });
                try {
                    db.transaction(() => {
                        db.prepare('DELETE FROM patients_to_ambulatories WHERE patient_id=?').run(patientId);
                        db.prepare('INSERT INTO patients_to_ambulatories (patient_id, ambulatory_id) VALUES (?, ?)').run(patientId, siteId);
                        db.prepare('UPDATE patients SET ambulatory_id=? WHERE id=?').run(siteId, patientId);
                    })();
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
            let failReadback = operation === 'clear' && applied;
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
            await dialog.getByRole('button', { name: operation === 'delete' ? 'Elimina' : 'Svuota', exact: true }).click();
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
            expect(serverStatus).toBe(applied ? 200 : null);
            expect(attempts).toBe(1);
            await dialog.screenshot({ path: testInfo.outputPath(`sede-${operation}-${outcome}.png`) });
        });
    }
}
