import { expect, test } from '@playwright/test';
import { randomUUID } from 'node:crypto';
import { PDFDocument, StandardFonts } from 'pdf-lib';
import { bootstrapUnlockedSession, openPatientSection, startEntry, unlockIfNeeded } from './utils';
import { documentRequests } from './fixtures/trusted-web-request';

async function syntheticPdfBytes(text: string): Promise<Buffer> {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  const page = doc.addPage([420, 320]);
  page.drawText(text, { x: 36, y: 260, size: 13, font });
  return Buffer.from(await doc.save());
}

test('quattro schermate senza internet: cerca persona, apre PDF, scrive nota e ricarica', async ({ page, baseURL }) => {
  test.setTimeout(120_000);
  const pin = process.env.E2E_PIN || '1234';
  const allowedOrigin = new URL(baseURL || 'http://127.0.0.1:3100').origin;
  const externalRequests: string[] = [];
  const pageErrors: string[] = [];

  await page.route('**/*', route => {
    const url = new URL(route.request().url());
    if (url.origin !== allowedOrigin && url.hostname !== '127.0.0.1' && url.hostname !== 'localhost') {
      externalRequests.push(route.request().url());
      return route.abort('internetdisconnected');
    }
    return route.continue();
  });
  page.on('pageerror', error => pageErrors.push(error.message));

  await page.setViewportSize({ width: 1440, height: 960 });
  await bootstrapUnlockedSession(page, pin);

  const marker = randomUUID().replaceAll('-', '').slice(0, 8).toUpperCase();
  const taxCode = `OFF${marker}00001`;
  const lastName = `ProvaOffline${marker}`;
  const firstName = 'Nomemm';
  const created = await documentRequests(page).post('/api/patients', {
    data: { firstName, lastName, taxCode, birthDate: '1978-05-10T00:00:00.000Z', diagnoses: [] },
  });
  expect(created.status()).toBe(201);
  const createdBody: unknown = await created.json();
  if (!createdBody || typeof createdBody !== 'object' || !('id' in createdBody) || typeof createdBody.id !== 'string') {
    throw new Error('Paziente sintetico senza identificativo');
  }
  const patientId = createdBody.id;

  const pdfName = `referto-offline-${marker}.pdf`;
  const pdfBuffer = await syntheticPdfBytes(`Referto sintetico offline ${marker}`);
  await page.goto(`/patients/${patientId}/modules`);
  await unlockIfNeeded(page, pin);
  await openPatientSection(page, 'documenti');
  await expect(page.locator('#documenti [data-document-area="list"]')).toHaveAttribute('aria-busy', 'false');
  const uploaded = page.waitForResponse(response =>
    response.request().method() === 'POST' && new URL(response.url()).pathname === '/api/attachments',
  );
  await page.locator('#documenti input[type="file"]').setInputFiles({
    name: pdfName,
    mimeType: 'application/pdf',
    buffer: pdfBuffer,
  });
  expect((await uploaded).ok()).toBe(true);
  await expect(page.getByRole('button', { name: `Visualizza ${pdfName}`, exact: true })).toBeVisible();

  await page.goto('/?area=turno');
  await unlockIfNeeded(page, pin);
  const nav = page.getByRole('navigation', { name: 'Navigazione principale', exact: true });
  await expect(nav.locator('a:visible')).toHaveCount(4);
  await expect(nav.locator('a:visible')).toHaveText(['Oggi', 'Pazienti', 'Da decidere', 'Impostazioni']);
  await expect(page.getByRole('heading', { name: 'Oggi', level: 1, exact: true })).toBeVisible();

  await nav.getByRole('link', { name: 'Pazienti', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Pazienti', level: 1, exact: true })).toBeVisible();
  await expect(page.getByRole('link', { name: 'Scale', exact: true })).toHaveAttribute('href', '/scales');

  const search = page.getByRole('searchbox', { name: 'Cerca nella lista pazienti', exact: true });
  await search.fill(lastName);
  const row = page.getByRole('option').filter({ hasText: `${lastName} ${firstName}` });
  await expect(row).toBeVisible();
  await row.focus();
  await page.keyboard.press('Enter');
  await expect(page).toHaveURL(new RegExp(`/patients/${patientId}/modules$`));
  await expect(page.getByRole('heading', { name: `${lastName} ${firstName}`, level: 1, exact: true })).toBeVisible();

  await page.setViewportSize({ width: 390, height: 844 });
  const sections = page.getByRole('navigation', { name: 'Sezioni della vista', exact: true });
  const more = sections.getByRole('button', { name: 'Altro', exact: true });
  const help = page.getByRole('tooltip');
  const larger = await page.addStyleTag({ content: 'html { font-size: 200% !important; }' });
  await expect.poll(async () => {
    const [first, last] = await Promise.all([sections.getByRole('link', { name: 'Riepilogo', exact: true }).boundingBox(), more.boundingBox()]);
    return first && last && last.y > first.y + first.height / 2;
  }).toBe(true);
  await more.evaluate(button => button.addEventListener('pointermove', () => {
    button.dispatchEvent(new Event('scroll'));
  }, { once: true }));
  await more.hover();
  await expect(help).toHaveText('Apri le altre sezioni della cartella');
  await expect.poll(async () => {
    const [bar, tip] = await Promise.all([sections.boundingBox(), help.boundingBox()]);
    return bar && tip && tip.x >= 0 && tip.x + tip.width <= 390 && tip.y >= 0 && tip.y + tip.height <= 844
      && (tip.y >= bar.y + bar.height || tip.y + tip.height <= bar.y);
  }).toBe(true);
  await more.press('Enter');
  await expect(sections.getByRole('menu')).toBeVisible();
  await expect(help).toBeHidden();
  await page.keyboard.press('Escape');
  await expect(more).toBeFocused();
  await larger.evaluate(node => { node.parentNode?.removeChild(node); });
  await page.setViewportSize({ width: 1440, height: 960 });

  await openPatientSection(page, 'documenti');
  await page.getByRole('button', { name: `Visualizza ${pdfName}`, exact: true }).click();
  const viewer = page.getByRole('complementary', { name: 'Originale del documento', exact: true });
  await expect(viewer.getByTestId('document-viewer')).toBeVisible();
  await expect(viewer).toContainText(pdfName);
  await viewer.getByRole('button', { name: 'Chiudi', exact: true }).click();
  await expect(viewer.getByTestId('document-viewer')).toHaveCount(0);

  const noteText = `Nota clinica offline ${marker}. Controllo eseguito senza rete.`;
  await startEntry(page);
  await page.getByRole('textbox', { name: 'Resoconto clinico', exact: true }).fill(noteText);
  await page.getByRole('button', { name: 'Rivedi', exact: true }).click();
  const savedNote = page.waitForResponse(response =>
    response.request().method() === 'POST' && new URL(response.url()).pathname === '/api/entries',
  );
  await page.getByRole('button', { name: 'Conferma e registra', exact: true }).click();
  expect((await savedNote).status()).toBe(201);
  await page.getByRole('link', { name: 'Chiudi la voce', exact: true }).click();

  await page.reload();
  await unlockIfNeeded(page, pin);
  await openPatientSection(page, 'diario');
  await expect(page.locator('#diario')).toContainText(noteText);

  for (const [route, activeNav, returnHref] of [
    ['/?area=diario', 'Oggi', '/?area=turno'],
    ['/diary', 'Oggi', '/?area=turno'],
    ['/scales', 'Pazienti', '/?area=incarico'],
    [`/?area=revisione&paziente=${patientId}`, 'Pazienti', '/?area=incarico'],
    ['/?area=repertori', 'Impostazioni', '/settings'],
    ['/analytics', 'Impostazioni', '/settings'],
    ['/?area=governance', 'Impostazioni', '/settings'],
  ] as const) {
    await page.goto(route);
    await unlockIfNeeded(page, pin);
    await expect(nav.locator('[aria-current="page"]:visible')).toHaveAccessibleName(activeNav);
    const breadcrumb = page.getByRole('navigation', { name: 'Cartelle aperte', exact: true }).getByRole('link', { name: activeNav, exact: true });
    await expect(breadcrumb).toHaveAttribute('href', returnHref);
  }

  expect(externalRequests).toEqual([]);
  expect(pageErrors).toEqual([]);
});
