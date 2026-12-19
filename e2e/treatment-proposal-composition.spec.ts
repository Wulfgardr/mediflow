import { expect, test, type Page } from '@playwright/test';
import { assertNoHorizontalOverflow, assertNotClippedInViewport, bootstrapUnlockedSession, openPatientSection, openUnlockedDocument } from './utils';
import { openBrowserZoomFixture } from './fixtures/browser-zoom';

async function openTherapies(page: Page) {
  await bootstrapUnlockedSession(page, process.env.E2E_PIN || '1234');
  const patientId = await page.evaluate(async (suffix) => {
    const patient = await fetch('/api/patients', { method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ firstName: 'Terapia', lastName: `Registro${suffix.slice(-4)}`, taxCode: `TRFAB${suffix.padStart(11, '0')}`,
        birthDate: '1975-01-01T00:00:00.000Z', address: 'Indirizzo sintetico', phone: '0000000085', diagnoses: [] }) });
    if (!patient.ok) throw new Error(`Fixture paziente: HTTP ${patient.status}`);
    const created: unknown = await patient.json();
    if (!created || typeof created !== 'object' || !('id' in created) || typeof created.id !== 'string') throw new Error('Fixture paziente: id assente');
    const id = created.id;
    const therapy = await fetch('/api/therapies', { method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ id: `therapy.synthetic.${suffix}`, patientId: id, drugName: 'Farmaco sintetico locale', activePrinciple: 'Principio sintetico',
        dosage: '5 mg una volta al giorno', status: 'active', startDate: '2026-08-20T08:00:00.000Z' }) });
    if (!therapy.ok) throw new Error(`Fixture terapia: HTTP ${therapy.status}`);
    return id;
  }, `${Date.now()}`.slice(-10));
  await openUnlockedDocument(page, `/patients/${patientId}/modules`);
  await openPatientSection(page, 'terapie');
}

test('Terapie conserva registro e gerarchia', async ({ page }) => {
  await openTherapies(page);
  const therapies = page.locator('#terapie');
  await expect(therapies.getByRole('heading', { level: 3 })).toHaveText([/^Terapie farmacologiche\s*1 attiva$/, 'Guida alla prescrizione', 'Attive']);
  await expect(therapies.getByRole('heading')).toHaveCount(3);
  await expect(therapies.locator('[data-clinical-register="therapies"]')).toContainText('Farmaco sintetico locale');
});

for (const theme of ['light', 'dark']) for (const size of ['1440', '768', '390', '320', 'zoom-200', 'zoom-400']) {
  test(`Terapie ${theme} ${size}`, async ({ page: ownedPage, baseURL }) => {
    const zoom = size.startsWith('zoom') ? await openBrowserZoomFixture(baseURL!) : null;
    const page = zoom?.page ?? ownedPage;
    try {
      await page.setViewportSize({ width: zoom ? 1440 : Number(size), height: 1000 });
      await openTherapies(page);
      await page.evaluate(theme => {
        document.documentElement.classList.toggle('dark', theme === 'dark');
        document.documentElement.classList.toggle('light', theme === 'light');
      }, theme);
      if (zoom) await zoom.setZoom(size === 'zoom-200' ? 2 : 4);
      const heading = page.locator('#terapie').getByRole('heading', { name: /^Terapie farmacologiche/ });
      await heading.scrollIntoViewIfNeeded();
      await assertNotClippedInViewport(heading, 'Terapie');
      await assertNoHorizontalOverflow(page, [{ label: 'documento', selector: 'document' }, { label: 'terapie', selector: '#terapie' }]);
    } finally { await zoom?.close(); }
  });
}

test.describe('Terapie al tocco', () => {
  test.use({ hasTouch: true });
  test('registro raggiungibile', async ({ page }) => {
    await openTherapies(page);
    await expect(page.locator('#terapie').getByRole('heading', { name: /^Terapie farmacologiche/ })).toBeVisible();
  });
});
