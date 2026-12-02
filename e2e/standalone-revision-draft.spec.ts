import { expect, test } from './fixtures/isolated-runtime';
import { unlockIfNeeded } from './utils';

const pin = '1234';

test.describe.configure({ retries: 0 });
test.use({ existingPin: pin, launcherBuildIdentity: false });

test('uno standalone avviato senza MEDIFLOW_APP_* non ricarica la pagina al primo controllo e conserva la bozza', async ({ page }) => {
    test.setTimeout(90_000);
    await page.goto('/settings/backup');
    await unlockIfNeeded(page, pin);
    const destination = page.getByRole('textbox', { name: 'Destinazione', exact: true });
    await expect(destination).not.toHaveValue('');
    await page.evaluate(() => { (window as Window & { draftDocument?: true }).draftDocument = true; });
    await destination.fill('/bozza-sintetica-non-salvata');
    await page.getByLabel('Orario', { exact: true }).fill('04:30');

    const revision = await page.waitForResponse(response => new URL(response.url()).pathname === '/api/system/revision', { timeout: 30_000 });
    expect(await page.locator('meta[name="mediflow-app-fingerprint"]').getAttribute('content')).toBe((await revision.json()).fingerprint);
    await expect(page.waitForEvent('framenavigated', { timeout: 3_000 })).rejects.toThrow();

    expect(await page.evaluate(() => (window as Window & { draftDocument?: true }).draftDocument === true)).toBe(true);
    await expect(destination).toHaveValue('/bozza-sintetica-non-salvata');
    await expect(page.getByLabel('Orario', { exact: true })).toHaveValue('04:30');
    await expect(page.getByRole('heading', { name: 'Sblocca MediFlow' })).toBeHidden();
});
