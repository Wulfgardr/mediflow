import { demoIdentifier } from '../lib/fixtures/demo-identifiers.mjs';
import { test, expect } from '@playwright/test';
import { documentRequests } from './fixtures/trusted-web-request';
import { bootstrapUnlockedSession, openUnlockedDocument } from './utils';

test('modifica note con CF storico invalido, mantenendo il rifiuto dei cambi invalidi', async ({ page }) => {
    await bootstrapUnlockedSession(page, process.env.E2E_PIN || '1234');
    const id = await page.evaluate(async taxCode => {
        const response = await fetch('/api/patients', { method: 'POST', headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ firstName: 'Qax', lastName: 'Compatibilità Sintetica', taxCode }) });
        if (response.status !== 201) throw new Error(`Creazione legacy: HTTP ${response.status}`);
        return (await response.json()).id as string;
    }, demoIdentifier(5));
    await openUnlockedDocument(page, `/patients/${id}/edit`);
    const code = page.getByLabel('Codice fiscale', { exact: true });
    await expect(code).toHaveValue(demoIdentifier(5));
    await page.getByLabel('Note cliniche e contesto', { exact: true }).fill('Nota sintetica di compatibilità');
    await code.fill(demoIdentifier(4));
    await page.getByRole('button', { name: 'Aggiorna scheda', exact: true }).click();
    await expect(page.getByRole('alert').filter({ hasText: 'Controlla il codice fiscale' })).toBeVisible();
    await code.fill(demoIdentifier(5));
    const saved = page.waitForResponse(response => response.request().method() === 'PUT'
        && new URL(response.url()).pathname === `/api/patients/${id}`);
    await page.getByRole('button', { name: 'Aggiorna scheda', exact: true }).click();
    const response = await saved;
    expect(response.status()).toBe(200);
    expect(response.request().postDataJSON()).toMatchObject({ version: 1 });
    expect(response.request().postDataJSON()).not.toHaveProperty('taxCode');
    await expect(page).not.toHaveURL(new RegExp(`/patients/${id}/edit$`));
    const reloaded = await documentRequests(page).get(`/api/patients/${id}`);
    expect(reloaded.status()).toBe(200);
    const stored = await reloaded.json();
    expect(stored.taxCode).toBe(demoIdentifier(5));
    expect(stored.identifierType).toBe('cf');
    expect(stored.version).toBe(2);
    expect(stored.notes).toMatch(/^ENC:/);
});

test('creazione, elenco, testata e modifica conservano la grafia dello storico', async ({ page }) => {
    await bootstrapUnlockedSession(page, process.env.E2E_PIN || '1234');
    const api = documentRequests(page);
    const created = await api.post('/api/patients', { data: {
        firstName: 'xfreètxt', lastName: 'ZcRecord', taxCode: crypto.randomUUID(),
    } });
    expect(created.status()).toBe(201);
    const { id } = await created.json();
    const path = `/api/patients/${id}`;
    const initial = await (await api.get(path)).json();
    expect(initial).toMatchObject({ firstName: 'Xfreètxt', lastName: 'ZcRecord', version: 1 });
    const historical = { firstName: 'XDEMA DE LOS CASOQBZ', lastName: "D'ZALIAS" };
    expect((await api.put(path, { data: { version: initial.version, ...historical } })).status()).toBe(200);
    const before = await (await api.get(path)).json();
    expect(before).toMatchObject(historical);

    await openUnlockedDocument(page, '/?area=incarico');
    await page.getByRole('searchbox', { name: 'Cerca nella lista pazienti' }).fill(before.taxCode);
    const row = page.getByRole('option').filter({ hasText: "D'Zalias Xdema De Los Casoqbz" });
    await expect(row).toBeVisible();
    await row.click();
    await page.getByRole('link', { name: 'Apri scheda paziente', exact: true }).click();
    await expect(page.getByRole('heading', { name: "D'Zalias Xdema De Los Casoqbz", exact: true })).toBeVisible();
    await openUnlockedDocument(page, `/patients/${id}/edit`);
    await expect(page.locator('#patient-firstName')).toHaveValue(historical.firstName);
    await expect(page.locator('#patient-lastName')).toHaveValue(historical.lastName);
    expect(await (await api.get(path)).json()).toEqual(before);
});
