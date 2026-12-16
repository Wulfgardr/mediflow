
import { expect, test, type Locator, type Page } from '@playwright/test';

import { bootstrapUnlockedSession } from './utils';

async function expectAreaHeadingFocused(
  page: Page,
  area: string,
  heading: Locator,
): Promise<void> {
  await expect(page.getByTestId('lume-frame-canvas')).toHaveAttribute('data-lume-context', area);
  await expect(heading).toBeVisible();
  await expect(heading).toBeFocused();
  expect(await page.evaluate(() => document.activeElement !== document.body)).toBe(true);
}

test('le CTA Agenda portano tastiera e focus al titolo della destinazione', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await bootstrapUnlockedSession(page, process.env.E2E_PIN || '1234');
  await page.goto('/?area=turno');

  const mainNavigation = page.getByRole('navigation', { name: 'Navigazione principale', exact: true });
  const patientsAction = mainNavigation.getByRole('link', { name: 'Pazienti', exact: true });
  const agendaNavigation = mainNavigation.getByRole('link', { name: 'Agenda', exact: true });
  for (let visit = 0; visit < 5; visit++) {
    await patientsAction.focus();
    await page.keyboard.press('Enter');
    await expect(page).toHaveURL(/\?area=incarico(?:&|$)/);
    await expectAreaHeadingFocused(
      page,
      'incarico',
      page.getByRole('heading', { name: /^Pazienti$/u, level: 1 }),
    );

    await agendaNavigation.focus();
    await page.keyboard.press('Enter');
    await expect(page).toHaveURL(/\?area=turno(?:&|$)/);
    await expectAreaHeadingFocused(
      page,
      'turno',
      page.getByRole('heading', { name: /^Agenda/, level: 1 }),
    );
  }
});

test('la command palette focalizza il titolo quando il comando smonta la CTA sorgente', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await bootstrapUnlockedSession(page, process.env.E2E_PIN || '1234');
  await page.goto('/?area=turno');

  const sourceAction = page.getByRole('group', { name: 'Filtri agenda', exact: true }).getByRole('button', { name: 'Tutti', exact: true });
  await sourceAction.focus();
  await expect(sourceAction).toBeFocused();

  await page.keyboard.press('ControlOrMeta+KeyK');
  const commandSearch = page.getByRole('combobox', { name: 'Cerca un comando', exact: true });
  await expect(commandSearch).toBeFocused();
  await commandSearch.fill('Diario');
  await commandSearch.press('Enter');

  await expect(sourceAction).toHaveCount(0);
  await expectAreaHeadingFocused(
    page,
    'diario',
    page.getByRole('heading', { name: /^Diario/, level: 1 }),
  );
});

test('la ricerca apre la scheda reale di un paziente sintetico e torna al proprio campo', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await bootstrapUnlockedSession(page, process.env.E2E_PIN || '1234');
  const marker = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
  const firstName = `Focus${marker}`;
  const patientId = await page.evaluate(async ({ fixtureFirstName, fixtureMarker }) => {
    const response = await fetch('/api/patients', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ firstName: fixtureFirstName, lastName: 'Area sintetica', taxCode: `SYNTHETIC-FOCUS-${fixtureMarker}`, birthDate: '1980-01-01' }),
    });
    if (!response.ok) throw new Error(`Fixture paziente: HTTP ${response.status}`);
    const created: unknown = await response.json();
    if (!created || typeof created !== 'object' || !('id' in created) || typeof created.id !== 'string') throw new Error('Fixture paziente senza id');
    return created.id;
  }, { fixtureFirstName: firstName, fixtureMarker: marker });

  await page.goto('/?area=incarico');
  const patientSearch = page.getByRole('searchbox', { name: 'Cerca nella lista pazienti', exact: true });
  await patientSearch.fill(firstName);
  await expect(page.getByTestId('lume-worklist')).toContainText(firstName);
  await patientSearch.press('Enter');
  await expect(page).toHaveURL(new RegExp(`/patients/${patientId}/modules`));
  await expect(page.getByTestId('lume-scheda-header')).toContainText(firstName);

  await page.goto('/?area=turno');
  await expect(page.getByTestId('lume-frame-canvas')).toHaveAttribute('data-lume-context', 'turno');
  await page.keyboard.press('ControlOrMeta+KeyK');
  const commandSearch = page.getByRole('combobox', { name: 'Cerca un comando', exact: true });
  await expect(commandSearch).toBeFocused();
  await commandSearch.fill('Cerca paziente');
  await commandSearch.press('Enter');
  await expect(page.getByTestId('lume-frame-canvas')).toHaveAttribute('data-lume-context', 'incarico');
  await expect(patientSearch).toBeFocused();
});
