import { demoIdentifier } from '../lib/fixtures/demo-identifiers.mjs';
import { expect, test } from '@playwright/test';
import { randomUUID } from 'node:crypto';
import { openUnlockedDocument, unlockIfNeeded, bootstrapUnlockedSession, lockAllTabsAndSignIn } from './utils';
import { fetchInterceptedRequest } from './fixtures/trusted-web-request';

test('two profile editors retain a conflicting draft, reread explicitly and save canonical values', async ({ browser, baseURL }, testInfo) => {
    const contextA = await browser.newContext({ baseURL });
    const contextB = await browser.newContext({ baseURL });
    try {
        const a = await contextA.newPage();
        const b = await contextB.newPage();
        await bootstrapUnlockedSession(a, '1234');
        await bootstrapUnlockedSession(b, '1234');
        await openUnlockedDocument(a, '/settings/profilo');
        await openUnlockedDocument(b, '/settings/profilo');
        const saveA = a.getByRole('button', { name: 'Salva profilo', exact: true });
        const saveB = b.getByRole('button', { name: 'Salva profilo', exact: true });
        await expect(saveA).toBeEnabled();
        await expect(saveB).toBeEnabled();
        await a.getByLabel('Nome medico', { exact: true }).fill('  Medico sintetico primo client  ');
        const saved = a.waitForResponse(response => response.url().endsWith('/api/auth/profile') && response.request().method() === 'PUT');
        await saveA.click();
        const first = await saved;
        expect(first.status()).toBe(200);
        expect(first.request().postDataJSON()).not.toHaveProperty('id');
        expect(first.request().postDataJSON().expectedVersion).toBeTruthy();
        expect((await first.json()).changed).toBe(true);
        await expect(a.getByLabel('Nome medico', { exact: true })).toHaveValue('Medico sintetico primo client');
        await b.getByLabel('Nome medico', { exact: true }).fill('Bozza sintetica secondo client');
        await saveB.click();
        await expect(b.getByRole('status').filter({ hasText: 'Il profilo è cambiato' })).toBeVisible();
        await expect(b.getByLabel('Nome medico', { exact: true })).toHaveValue('Bozza sintetica secondo client');
        await expect(saveB).toBeDisabled();
        await expect(b.getByText('Valori salvati:', { exact: false })).toContainText('Medico sintetico primo client');
        await testInfo.attach('profile-conflict', { body: await b.screenshot({ fullPage: true }), contentType: 'image/png' });
        await b.getByRole('button', { name: 'Ricarica' }).click();
        await expect(saveB).toBeEnabled();
        await expect(b.getByLabel('Nome medico', { exact: true })).toHaveValue('Bozza sintetica secondo client');
        await saveB.click();
        await expect(b.getByRole('status').filter({ hasText: 'Profilo salvato.' })).toBeVisible();
        await b.reload(); await unlockIfNeeded(b, process.env.E2E_PIN || '1234');
        await expect(b.getByLabel('Nome medico', { exact: true })).toHaveValue('Bozza sintetica secondo client');
        await expect(saveB).toBeEnabled();
        await saveB.click();
        await expect(b.getByRole('status').filter({ hasText: 'Il profilo è già aggiornato.' })).toBeVisible();
        await b.setViewportSize({ width: 390, height: 844 });
        await expect(saveB).toBeVisible();
        await expect(b.getByRole('button', { name: 'Ricarica' })).toHaveCount(0);
        expect(await b.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
        await testInfo.attach('profile-phone', { body: await b.screenshot({ fullPage: true }), contentType: 'image/png' });
    } finally {
        await contextA.close();
        await contextB.close();
    }
});

test('a lost save response preserves draft and requires reread without a second PUT', async ({ page }) => {
    await bootstrapUnlockedSession(page, '1234');
    await openUnlockedDocument(page, '/settings/profilo');
    const save = page.getByRole('button', { name: 'Salva profilo', exact: true });
    await expect(save).toBeEnabled();
    const draft = `Bozza con risposta persa ${randomUUID()}`;
    await page.getByLabel('Nome medico', { exact: true }).fill(draft);
    let puts = 0;
    page.on('request', request => {
        if (new URL(request.url()).pathname === '/api/auth/profile' && request.method() === 'PUT') puts++;
    });
    await page.route('**/api/auth/profile', async route => {
        if (route.request().method() !== 'PUT') return route.continue();
        const committed = await fetchInterceptedRequest(route);
        expect(committed.status()).toBe(200);
        expect((await committed.json()).changed).toBe(true);
        await route.abort('failed');
    });
    await save.click();
    await expect(page.getByRole('status').filter({ hasText: 'Salvataggio non confermato' })).toBeVisible();
    await expect(save).toBeDisabled();
    await expect(page.getByLabel('Nome medico', { exact: true })).toHaveValue(draft);
    expect(puts).toBe(1);
    await page.unroute('**/api/auth/profile');
    await page.getByRole('button', { name: 'Ricarica' }).click();
    await expect(save).toBeEnabled();
    await expect(page.getByText('Valori salvati:', { exact: false })).toContainText(draft);
    expect(puts).toBe(1);
    await save.click();
    await expect(page.getByRole('status').filter({ hasText: 'Il profilo è già aggiornato.' })).toBeVisible();
    expect(puts).toBe(2);
});

test('shared lock hides the profile draft until explicit renewal and a fresh profile read', async ({ page, context }) => {
    await bootstrapUnlockedSession(page, '1234');
    await openUnlockedDocument(page, '/settings/profilo');
    const save = page.getByRole('button', { name: 'Salva profilo', exact: true });
    await expect(save).toBeEnabled();
    await page.getByLabel('Nome medico', { exact: true }).fill('Bozza prima del cambio sessione');
    let reads = 0;
    let writes = 0;
    page.on('request', request => {
        if (new URL(request.url()).pathname !== '/api/auth/profile') return;
        if (request.method() === 'GET') reads++;
        if (request.method() === 'PUT') writes++;
    });
    const other = await context.newPage();
    try {
        await other.goto('/');
        await lockAllTabsAndSignIn(other, '1234');
        await expect(page.getByRole('heading', { name: 'Sblocca MediFlow', exact: true })).toBeVisible();
        await expect(save).toHaveCount(0);
        expect(reads).toBe(0);
        expect(writes).toBe(0);
        const readback = page.waitForResponse(response => new URL(response.url()).pathname === '/api/auth/profile'
            && response.request().method() === 'GET');
        await unlockIfNeeded(page, '1234');
        expect((await readback).status()).toBe(200);
        await expect(page.getByLabel('Nome medico', { exact: true })).toHaveValue('Bozza prima del cambio sessione');
        await expect(save).toBeDisabled();
        expect(reads).toBe(1);
        expect(writes).toBe(0);
        await page.getByRole('button', { name: 'Ricarica' }).click();
        await expect(save).toBeEnabled();
        expect(reads).toBe(2);
        expect(writes).toBe(0);
        await save.click();
        await expect(page.getByRole('status').filter({ hasText: 'Profilo salvato.' })).toBeVisible();
        expect(writes).toBe(1);
    } finally { await other.close(); }
});

test('physician tax code is validated, saved and reread from the profile', async ({ page }, testInfo) => {
    await bootstrapUnlockedSession(page, '1234');
    await openUnlockedDocument(page, '/settings/profilo');
    const code = page.getByLabel('Codice fiscale', { exact: true });
    const save = page.getByRole('button', { name: 'Salva profilo', exact: true });
    await expect(save).toBeEnabled();
    await code.fill(demoIdentifier(9));
    await save.click();
    await expect(page.getByRole('status').filter({ hasText: 'Codice fiscale non valido.' })).toBeVisible();
    await code.fill(demoIdentifier(11).toLowerCase());
    await save.click();
    await expect(page.getByRole('status').filter({ hasText: 'Profilo salvato.' })).toBeVisible();
    await page.reload(); await unlockIfNeeded(page, process.env.E2E_PIN || '1234');
    await expect(code).toHaveValue(demoIdentifier(11));
    await testInfo.attach('physician-tax-code', { body: await page.screenshot({ fullPage: true }), contentType: 'image/png' });
    await code.fill('');
    await save.click();
    await expect(page.getByRole('status').filter({ hasText: 'Profilo salvato.' })).toBeVisible();
    await page.reload(); await unlockIfNeeded(page, process.env.E2E_PIN || '1234');
    await expect(code).toHaveValue('');
});
