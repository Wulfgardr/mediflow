import Database from 'better-sqlite3';
import path from 'node:path';
import { expect as baseExpect, type Page, type Locator } from '@playwright/test';

const expect = baseExpect.configure({ timeout: 30_000 });
type Mode = 'puntatore' | 'tastiera';

async function reach(page: Page, locator: Locator) {
  await expect(locator).toBeVisible();
  await page.waitForLoadState('networkidle');
  const inToolbar = await locator.evaluate(target => target.closest('[role="toolbar"]') !== null);
  for (let attempt = 0; attempt < 80; attempt++) {
    if (await locator.evaluate(target => document.activeElement === target)) return;
    const movesWithinToolbar = inToolbar && await locator.evaluate(target => target.closest('[role="toolbar"]')!.contains(document.activeElement));
    await page.keyboard.press(movesWithinToolbar ? 'ArrowRight' : 'Tab');
  }
  throw new Error('Controllo non raggiunto nel percorso da tastiera.');
}
export async function activate(page: Page, locator: Locator, mode: Mode) {
  if (mode === 'puntatore') await locator.click();
  else { await reach(page, locator); await page.keyboard.press('Enter'); }
}
export async function write(page: Page, locator: Locator, text: string, mode: Mode) {
  if (mode === 'puntatore') await locator.click();
  else await reach(page, locator);
  await page.keyboard.type(text);
}

export async function createFromEmptySearch(page: Page, lastName: string, mode: Mode) {
  if (mode === 'puntatore') await page.getByRole('link', { name: 'Senza identificativo', exact: true }).click();
  else await page.keyboard.press('Shift+Enter');
  await expect(page).toHaveURL(url => url.pathname === '/patients/new' && url.searchParams.get('senzaId') === '1');
  const firstName = page.getByRole('textbox', { name: /^Nome\b/u });
  await expect(firstName).toBeFocused();
  await page.keyboard.type('Caso');
  await write(page, page.getByRole('textbox', { name: 'Cognome' }), lastName, mode);
  await expect(page.getByLabel('Identificativo', { exact: true })).toHaveValue('none');
  const estimated = page.getByRole('checkbox', { name: 'Conosco solo l’anno' });
  expect(await estimated.evaluate(input => {
    const identifier = document.querySelector('select[name="identifierType"]');
    return identifier && Boolean(input.compareDocumentPosition(identifier) & Node.DOCUMENT_POSITION_FOLLOWING);
  })).toBe(true);
  if (mode === 'puntatore') await estimated.click(); else { await reach(page, estimated); await page.keyboard.press('Space'); }
  const year = page.getByRole('spinbutton', { name: 'Anno di nascita stimato' });
  await expect(year).toBeFocused();
  await page.keyboard.type('1994');
  if (mode === 'puntatore') await page.getByRole('button', { name: 'Crea scheda', exact: true }).click();
  else await page.keyboard.press('ControlOrMeta+Enter');
  await expect(page).toHaveURL(/\/patients\/[^/]+\/modules/);
  await expect(page.getByRole('heading', { level: 1 })).toContainText(lastName);
  return page.url();
}

export async function readCreatedPatient(page: Page, url: string, lastName: string) {
  const patientId = new URL(url).pathname.split('/')[2];
  if (!patientId) throw new Error('Identificativo paziente mancante');
  const persisted = await page.evaluate(async id => {
    const response = await fetch(`/api/patients/${encodeURIComponent(id)}`);
    return { status: response.status, patient: await response.json() };
  }, patientId);
  expect(persisted.status).toBe(200);
  expect(persisted.patient).toMatchObject({ id: patientId, firstName: 'Caso', lastName, identifierType: 'none',
    taxCode: '', birthDatePrecision: 'estimated', birthYear: 1994, birthDate: null });
  return patientId;
}

export async function addCatalogTherapy(page: Page, mode: Mode) {
  if (mode === 'tastiera') {
    await page.keyboard.press('t');
    await expect(page.locator('#terapie [data-clinical-register="therapies"]')).toBeVisible();
    await expect(page.locator('#nuova-terapia')).toBeFocused();
    await page.keyboard.press('Enter');
  } else {
    await activate(page, page.getByRole('navigation', { name: 'Sezioni della vista', exact: true }).getByRole('link', { name: /Terapie/ }), mode);
    await activate(page, page.getByRole('button', { name: 'Nuova terapia', exact: true }), mode);
  }
  await expect(page.getByRole('combobox', { name: /Farmaco/ })).toBeFocused();
  await page.keyboard.type('Misurastatina');
  const option = page.getByRole('option', { name: /MISURASTATINA/ });
  await expect(option).toBeVisible();
  if (mode === 'puntatore') await option.click();
  else {
    await page.keyboard.press('ArrowDown');
    await expect(page.getByRole('combobox', { name: /Farmaco/ })).toHaveAttribute('aria-activedescendant', /.+/);
    await page.keyboard.press('Enter');
  }
  await expect(page.getByRole('combobox', { name: /Farmaco/ })).toHaveValue('MISURASTATINA 20 mg');
  const dosage = page.getByRole('textbox', { name: 'Posologia', exact: true });
  await expect(dosage).toBeFocused();
  await page.keyboard.type('1 compressa la sera');
  if (mode === 'puntatore') await page.getByRole('button', { name: 'Salva terapia', exact: true }).click();
  else await page.keyboard.press('ControlOrMeta+Enter');
  await expect(page.getByRole('button', { name: 'Salva terapia', exact: true })).toHaveCount(0);
}

export function seedCatalogDrug(data: string) {
  const fixture = new Database(path.join(data, 'medical.db'), { fileMustExist: true });
  try {
    fixture.prepare("INSERT OR IGNORE INTO drugs (aic,name,active_principle,name_search,active_principle_search,packaging,packaging_search) VALUES (?,?,?,?,?,?,?)").run('SYNTHETIC-GESTURES', 'MISURASTATINA 20 mg', 'Principio sintetico', 'misurastatina 20 mg', 'principio sintetico', '20 mg', '20 mg');
  } finally {
    fixture.close();
  }
}

export async function readCatalogTherapy(page: Page, patientId: string) {
  const therapies = await page.evaluate(async id => {
    const response = await fetch('/api/therapies?patientId=' + encodeURIComponent(id), { cache: 'no-store' });
    if (!response.ok) throw new Error(String(response.status));
    return response.json();
  }, patientId);
  expect(therapies).toEqual(expect.arrayContaining([expect.objectContaining({
    patientId, drugName: 'MISURASTATINA 20 mg', dosage: '1 compressa la sera', status: 'active',
  })]));
}
