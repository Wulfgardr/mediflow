/* @Codex */
import { expect, test } from '@playwright/test';
import { bootstrapUnlockedSession } from './utils';

test('smart import kill switch disables analysis on patient detail', async ({ page }) => {
  const pin = process.env.E2E_PIN || '1234';
  const suffix = `${Date.now()}`.slice(-4);
  const firstName = `Smart${suffix}`;
  const lastName = `Switch${suffix}`;
  const taxCode = `CASE05300000${suffix}`;
  const patientNotes = 'Paziente con ipertensione. Terapia domiciliare con ramipril 5 mg 1 compressa al giorno.';

  await bootstrapUnlockedSession(page, pin);

  const disableSmartImport = async () => {
    // WUL-297: kill switches now live on the dedicated AI sub-route.
    await page.goto('/settings/ai/funzioni');
    await expect(page).toHaveURL(/\/settings\/ai\/funzioni$/);

    const killSwitch = page.getByRole('switch', { name: 'Smart Import locale' });
    await killSwitch.click();
    await expect(killSwitch).toHaveAttribute('aria-checked', 'false');
    await expect(page.getByTestId('smart-import-kill-switch-card')).toContainText('Spento');
    const saveButton = page.getByRole('button', { name: 'Salva Configurazione' });
    await saveButton.click();
    await expect(page.getByRole('button', { name: 'Salvataggio...' })).toHaveCount(0);
    await expect(saveButton).toBeEnabled();
  };

  const restoreSmartImport = async () => {
    await page.evaluate(async () => {
      const response = await fetch('/api/settings', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          key: 'aiSmartImportKillSwitch',
          value: 'enabled',
        }),
      });

      if (!response.ok) {
        throw new Error(await response.text());
      }
    });
  };

  try {
    await disableSmartImport();

    await page.goto('/patients/new');
    await expect(page.getByPlaceholder('Es. Xdemo')).toBeVisible();
    await page.getByPlaceholder('Es. Xdemo').fill(firstName);
    await page.getByPlaceholder('Es. Zcase').fill(lastName);
    await page.getByPlaceholder('CF_TEST_00000001').fill(taxCode);
    await page.getByPlaceholder('Informazioni aggiuntive, contesto familiare, codici accesso, preferenze del paziente...').fill(patientNotes);
    await page.getByRole('button', { name: 'Crea Nuova Scheda' }).click();
    await expect(page).toHaveURL(/\/$/);

    const search = page.getByTestId('patients-search-input');
    await search.fill(taxCode);
    await page.getByText(taxCode).click();
    await expect(page).toHaveURL(/\/patients\/.+/);

    const disabledCard = page.getByTestId('smart-import-disabled-card');
    await expect(disabledCard).toBeVisible();
    await expect(disabledCard).toContainText('Smart Import disabilitato');
    await expect(disabledCard).toContainText('Apri Impostazioni AI');
    await expect(page.getByRole('button', { name: 'Analizza fonti' })).toHaveCount(0);
  } finally {
    await restoreSmartImport();
  }
});
