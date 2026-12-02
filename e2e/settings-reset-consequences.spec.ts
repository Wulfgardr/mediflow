import { test, expect, type Page } from '@playwright/test';
import { bootstrapUnlockedSession, openUnlockedDocument } from './utils';

const receipt = {
    id: '44444444-4444-4444-8444-444444444444', outcome: 'completed', startedAt: '2026-11-30T09:00:00.000Z',
    finishedAt: '2026-11-30T09:00:01.000Z', reconciled: false, archiveGeneration: 'synthetic-generation',
    previousArchive: { retained: true, sha256: 'b'.repeat(64), discardedAt: null },
};

async function openDangerZone(page: Page, baseURL: string | undefined, needsVerification = false) {
    if (process.env.MF085_SYNTHETIC_E2E !== '1' || !process.env.MEDIFLOW_DATA_DIR || !baseURL
        || new URL(baseURL).hostname !== '127.0.0.1' || new URL(baseURL).port === '3000') throw new Error('Runtime e archivio sintetici isolati richiesti');
    const origin = new URL(baseURL).origin;
    const external: string[] = [], resets: string[] = [], discards: unknown[] = [];
    await page.route('**/*', route => {
        const url = new URL(route.request().url());
        if (url.origin !== origin) { external.push(url.origin); return route.abort(); }
        if (url.pathname === '/api/siss/session-status') return route.fulfill({ json: { status: 'unavailable', source: 'fixture', checkpoints: [] } });
        if (url.pathname === '/api/auth/reset') {
            if (route.request().method() === 'GET') return route.fulfill({ json: { receipts: [receipt] } });
            resets.push(route.request().method());
            return route.abort();
        }
        if (url.pathname === '/api/auth/reset/previous') {
            discards.push(route.request().postDataJSON());
            if (needsVerification) return route.fulfill({ status: 409, json: { code: 'RESET_READABILITY_REQUIRED' } });
            return route.fulfill({ json: { receipt: { ...receipt, previousArchive: { retained: false, sha256: receipt.previousArchive.sha256, discardedAt: '2026-11-30T10:00:00.000Z' } } } });
        }
        return route.continue();
    });
    await bootstrapUnlockedSession(page, '1234');
    await openUnlockedDocument(page, '/settings/zona-pericolo');
    return { section: page.getByTestId('settings-danger-zone-section'), external, resets, discards };
}

test('Zona pericolo: prima del reset dice che note e allegati di prima non si leggeranno con la nuova configurazione', async ({ page, baseURL }) => {
    const { section, external, resets } = await openDangerZone(page, baseURL);
    await expect(section).toContainText('Note e allegati scritti finora restano nell’archivio ma non si potranno leggere con la nuova configurazione: si recuperano solo finché conservi la copia dell’archivio precedente');

    await page.getByTestId('danger-zone-confirm-input').fill('RESET');
    await page.getByTestId('danger-zone-reset-button').click();
    const resetDialog = page.getByRole('dialog');
    await expect(resetDialog).toContainText('Note e allegati scritti finora restano nell’archivio ma non si potranno leggere con la nuova configurazione: si recuperano solo finché conservi la copia dell’archivio precedente.');
    await resetDialog.getByRole('button', { name: 'Annulla', exact: true }).click();
    await expect(resetDialog).toHaveCount(0);
    expect(resets).toEqual([]);
    expect(external).toEqual([]);
});

test('Zona pericolo: la conferma indica che lo scarto elimina le chiavi della copia', async ({ page, baseURL }) => {
    const { section, external, discards } = await openDangerZone(page, baseURL);
    await section.getByRole('button', { name: 'Elimina la copia precedente', exact: true }).click();
    const discardDialog = page.getByRole('dialog');
    await expect(discardDialog).toContainText('Con la copia eliminerai gli account e le chiavi che conservava prima del ripristino.');
    await discardDialog.getByRole('button', { name: 'Annulla', exact: true }).click();
    await expect(discardDialog).toHaveCount(0);
    expect(discards).toEqual([]);

    await section.getByRole('button', { name: 'Elimina la copia precedente', exact: true }).click();
    await page.getByRole('dialog').getByRole('button', { name: 'Elimina la copia', exact: true }).click();
    await expect.poll(() => discards).toEqual([{ id: receipt.id }]);
    expect(external).toEqual([]);
});

test('Zona pericolo: lo scarto resta bloccato finché manca la verifica dei dati cifrati', async ({ page, baseURL }) => {
    const { section, external, discards } = await openDangerZone(page, baseURL, true);
    await section.getByRole('button', { name: 'Elimina la copia precedente', exact: true }).click();
    await page.getByRole('dialog').getByRole('button', { name: 'Elimina la copia', exact: true }).click();
    const refusal = section.getByRole('alert');
    await expect(refusal).toContainText('La copia è conservata.');
    await expect(refusal.locator('code')).toHaveText(`node scripts/run-strip-types.mjs scripts/verify-reset-previous.ts ${receipt.id}`);
    await expect(section.getByRole('button', { name: 'Elimina la copia precedente' })).toBeVisible();
    expect(discards).toEqual([{ id: receipt.id }]);
    expect(external).toEqual([]);
});
