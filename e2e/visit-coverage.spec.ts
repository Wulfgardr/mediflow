import { expect, test } from '@playwright/test';
import { bootstrapUnlockedSession, openUnlockedDocument } from './utils';
import { sealDiaryEntry } from './fixtures/sealed-diary-entry';

test('dalla visita alla scheda senza scrivere alla chiusura', async ({ page }) => {
    await bootstrapUnlockedSession(page, process.env.E2E_PIN || '1234');
    const create = (firstName: string) => page.evaluate(async name => {
        const response = await fetch('/api/patients', { method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ firstName: name, lastName: 'Sintetica', taxCode: 'SYN' + crypto.randomUUID(), birthDate: '1980-01-01T00:00:00.000Z' }) });
        if (!response.ok) throw Error(String(response.status));
        const { id } = await response.json();
        if (typeof id !== 'string') throw Error('Identificativo mancante');
        return id;
    }, firstName);
    const patientId = await create('Luna');
    const other = await create('Stella');
    await page.evaluate(async id => {
        const response = await fetch('/api/therapies', { method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ id: crypto.randomUUID(), patientId: id, drugName: 'bisoprololo', dosage: '5 mg', status: 'active', startDate: '2026-01-01T00:00:00Z' }) });
        if (!response.ok) throw Error(String(response.status));
    }, patientId);
    const body = await sealDiaryEntry(page, { patientId, type: 'visit', title: 'Visita sintetica', content: 'Allergia a penicillina. Asma. Assume ramipril 5 mg. Controllo fra 15 giorni. Non prende più bisoprololo.',
        setting: 'ambulatory', date: new Date().toISOString(), metadata: {} });
    await page.evaluate(async entry => {
        const response = await fetch('/api/entries', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(entry) });
        if (!response.ok) throw Error(String(response.status));
    }, body);
    const writes: string[] = [];
    page.on('request', req => {
        if (!req.url().endsWith('/profile-query') && /^(POST|PUT|PATCH|DELETE)$/.test(req.method()) && /\/api\/(patients|entries|therapies|checkups|visits)\b/.test(req.url())) writes.push(req.url());
    });
    let ready!: () => void;
    const held = new Promise<void>(resolve => { ready = resolve; });
    await page.route('**/clinical-entry/catalogs?part=diagnoses', async route => { await held; await route.continue(); }, { times: 1 });
    await openUnlockedDocument(page, '/patients/' + patientId + '/modules');
    const sheet = page.locator('#quadro');
    await sheet.evaluate(element => element.setAttribute('data-kept', ''));
    ready();
    const summary = page.locator('summary', { hasText: 'Dalle visite · 5 da verificare' });
    await page.locator('[data-record-tray="contesto"]').getByRole('button', { name: 'Dalle visite · 5 da verificare' }).click();
    await expect(summary).toBeFocused();
    await expect(sheet).toHaveAttribute('data-kept');
    if (process.env.COVERAGE_SHOT) await page.screenshot({ path: process.env.COVERAGE_SHOT });
    await page.getByRole('button', { name: 'Verifica allergia' }).click();
    await expect(page.locator('input[id^=allergy-][id$=substance]')).toHaveValue('penicillina');
    await page.getByRole('button', { name: 'Chiudi verifica' }).click();
    await page.getByRole('button', { name: 'Verifica diagnosi' }).click();
    await expect(page.locator('input[id^=diagnosis-][id$=search]')).toHaveValue('Asma');
    await page.getByRole('button', { name: 'Chiudi verifica' }).click();
    await page.getByRole('button', { name: 'Pianifica controllo' }).click();
    await expect(page.locator('input[name="checkups.0.title"]')).toHaveValue('Controllo fra 15 giorni');
    await page.getByRole('button', { name: 'Chiudi verifica' }).click();
    await page.getByRole('button', { name: 'Verifica farmaco' }).click();
    await expect(page.getByLabel('Posologia', { exact: true })).toHaveValue('5 mg');
    await expect(page.getByLabel('Inizio, se noto')).toHaveValue('');
    await page.getByRole('button', { name: 'Annulla', exact: true }).click();
    await page.getByRole('link', { name: 'Apri terapie · bisoprololo' }).click();
    await expect(page.locator('#terapie').getByRole('row').filter({ hasText: 'bisoprololo' })).toBeVisible();
    let release!: () => void;
    const wait = new Promise<void>(resolve => { release = resolve; });
    const started = page.waitForRequest('**/clinical-entry/catalogs?part=diagnoses');
    await page.route('**/clinical-entry/catalogs?part=diagnoses', async route => { await wait; await route.continue(); }, { times: 1 });
    await openUnlockedDocument(page, '/patients/' + patientId + '/modules');
    await started;
    await openUnlockedDocument(page, '/patients/' + other + '/modules');
    release();
    await expect(page.getByText(/Stella Sintetica|Sintetica Stella/).first()).toBeVisible();
    await expect(summary).toHaveCount(0);
    await expect(page.getByText(/penicillina/)).toHaveCount(0);
    expect(writes).toEqual([]);
});
