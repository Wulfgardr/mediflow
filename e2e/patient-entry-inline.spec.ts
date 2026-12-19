import { expect, test } from '@playwright/test';
import { openUnlockedDocument, openPatientSection, bootstrapUnlockedSession, startEntry } from './utils';
import { fetchInterceptedRequest } from './fixtures/trusted-web-request';

for (const width of [1440, 390]) test(`le allergie strutturate restano nella testata durante la scrittura inline a ${width}`, async ({ page }) => {
  await page.setViewportSize({ width, height: 960 });
  await bootstrapUnlockedSession(page, process.env.E2E_PIN || '1234');
  const patient = await page.evaluate(async () => {
    const response = await fetch('/api/patients', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ firstName: 'Allergie', lastName: 'Inline sintetica', birthDate: '1980-01-01', taxCode: crypto.randomUUID() }) });
    if (!response.ok) throw new Error(`Paziente sintetico: ${response.status}`);
    return response.json() as Promise<{ id: string }>;
  });
  await openUnlockedDocument(page, `/patients/${patient.id}/edit`);
  await page.getByRole('button', { name: 'Aggiungi allergia', exact: true }).click();
  await page.getByLabel('Sostanza *', { exact: true }).fill('Amoxicillina sintetica');
  await page.getByRole('button', { name: 'Aggiorna scheda', exact: true }).click();
  await expect(page).toHaveURL(new RegExp(`/patients/${patient.id}/modules$`));
  const allergyId = () => page.evaluate(async id => {
    const stored = JSON.parse(sessionStorage.getItem('mediflow_session_key')!);
    const key = await crypto.subtle.importKey('jwk', stored.jwk ?? stored, { name: 'AES-GCM' }, false, ['decrypt']);
    const { allergies } = await (await fetch(`/api/patients/${id}`)).json();
    const [, iv, data] = allergies.split(':');
    const bytes = (text: string) => Uint8Array.from(atob(text), c => c.charCodeAt(0));
    const plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: bytes(iv) }, key, bytes(data));
    return JSON.parse(new TextDecoder().decode(plain))[0].id;
  }, patient.id);
  const firstId = await allergyId();
  expect(firstId).toMatch(/^[a-f0-9-]{36}$/u);
  await openUnlockedDocument(page, `/patients/${patient.id}/edit`);
  await page.getByLabel('Reazione', { exact: true }).fill('Reazione sintetica');
  await page.getByRole('button', { name: 'Aggiorna scheda', exact: true }).click();
  await expect(page).toHaveURL(new RegExp(`/patients/${patient.id}/modules$`));
  expect(await allergyId()).toBe(firstId);
  const header = page.getByTestId('lume-scheda-header');
  const allergies = header.getByRole('list', { name: 'Allergie', exact: true });
  await expect(allergies.getByRole('listitem')).toHaveText('▲ Allergia: Amoxicillina sintetica');
  await openUnlockedDocument(page, `/patients/${patient.id}/modules?voce=nuova`);
  await expect(page.getByRole('textbox', { name: 'Resoconto clinico', exact: true })).toBeVisible();
  await expect(allergies).toContainText('Amoxicillina sintetica');
  await openUnlockedDocument(page, `/patients/${patient.id}/modules`);
  await startEntry(page);
  const editor = page.getByRole('textbox', { name: 'Resoconto clinico', exact: true });
  await editor.fill('Bozza sintetica con allergia strutturata visibile.');
  for (const theme of ['light', 'dark']) {
    await page.evaluate(value => {
      localStorage.setItem('mediflow-theme', value);
      document.documentElement.classList.remove('light', 'dark');
      document.documentElement.classList.add(value);
    }, theme);
    await editor.scrollIntoViewIfNeeded();
    await expect(allergies).toHaveCount(1);
    await expect(allergies.getByRole('listitem')).toHaveText('▲ Allergia: Amoxicillina sintetica');
    await expect.poll(() => allergies.evaluate(element => {
      const box = element.getBoundingClientRect();
      return box.top >= 0 && box.bottom <= innerHeight && box.left >= 0 && box.right <= innerWidth;
    })).toBe(true);
    await expect(editor).toHaveText('Bozza sintetica con allergia strutturata visibile.');
  }
  await page.getByTestId('privacy-mode-header-toggle').click();
  await expect(allergies.locator('.liquid-blur')).toHaveCount(1);
});

test('la voce nella scheda conserva la bozza dopo un rifiuto e registra sul paziente scelto', async ({ page }) => {
  await bootstrapUnlockedSession(page, process.env.E2E_PIN || '1234');
  const patient = await page.evaluate(async () => {
    const response = await fetch('/api/patients', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ firstName: 'Voce', lastName: 'Inline sintetica', birthDate: '1980-01-01', taxCode: crypto.randomUUID() }) });
    if (!response.ok) throw new Error(`Paziente sintetico: ${response.status}`);
    return response.json() as Promise<{ id: string }>;
  });
  await openUnlockedDocument(page, `/patients/${patient.id}/modules#terapie`);
  await startEntry(page);
  const editor = page.getByRole('textbox', { name: 'Resoconto clinico', exact: true });
  await editor.fill('Resoconto sintetico scritto nella scheda.');
  await page.route('**/api/entries', route => route.request().method() === 'POST'
    ? route.fulfill({ status: 400, json: { error: 'Rifiuto sintetico della voce' } })
    : route.continue());
  await page.getByRole('button', { name: 'Rivedi', exact: true }).click();
  await page.getByRole('button', { name: 'Conferma e registra', exact: true }).click();
  await expect(page.getByText('Errore durante il salvataggio', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Torna alla bozza', exact: true }).click();
  await expect(editor).toHaveText('Resoconto sintetico scritto nella scheda.');
  const read = () => page.evaluate(async id => (await fetch(`/api/entries?patientId=${id}`)).json(), patient.id);
  expect(await read()).toEqual([]);
  await page.unroute('**/api/entries');
  await page.getByRole('button', { name: 'Rivedi', exact: true }).click();
  await page.getByRole('button', { name: 'Conferma e registra', exact: true }).click();
  await expect(page.getByRole('region', { name: 'Esito della registrazione' })).toContainText('Registrata alle');
  await page.getByRole('link', { name: 'Chiudi la voce', exact: true }).click();
  await openPatientSection(page, 'diario');
  await expect(page.locator('#diario article')).toBeVisible();
  await expect(page.locator('#diario article')).toContainText('Resoconto sintetico scritto nella scheda.');
  const saved = await read();
  expect(saved).toHaveLength(1);
  expect(saved[0]).toMatchObject({ patientId: patient.id, version: 1, type: 'visit', setting: 'ambulatory' });
  await startEntry(page);
  await editor.fill('Seconda voce sintetica nella stessa scheda.');
  await page.getByRole('button', { name: 'Rivedi', exact: true }).click();
  await page.getByRole('button', { name: 'Conferma e registra', exact: true }).click();
  await expect(page.getByRole('region', { name: 'Esito della registrazione' })).toContainText('Registrata alle');
  await page.getByRole('link', { name: 'Chiudi la voce', exact: true }).click();
  await expect(page.locator('#diario article').filter({ hasText: 'Seconda voce sintetica nella stessa scheda.' })).toBeVisible();
  expect(await read()).toHaveLength(2);
});

test('la voce inline dichiara il diario non leggibile senza perdere la bozza', async ({ page }) => {
  await bootstrapUnlockedSession(page, process.env.E2E_PIN || '1234');
  const patient = await page.evaluate(async () => {
    const response = await fetch('/api/patients', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ firstName: 'Diario', lastName: 'Non disponibile sintetico', birthDate: '1980-01-01', taxCode: crypto.randomUUID() }) });
    if (!response.ok) throw new Error(`Paziente sintetico: ${response.status}`);
    return response.json() as Promise<{ id: string }>;
  });
  await page.route('**/api/entries?**', route => route.fulfill({ status: 503, json: { error: 'Diario sintetico non leggibile' } }));
  await openUnlockedDocument(page, `/patients/${patient.id}/modules#diario`);
  await startEntry(page);
  const editor = page.getByRole('textbox', { name: 'Resoconto clinico', exact: true });
  await editor.fill('Bozza sintetica conservata durante il guasto del diario.');
  const alert = page.locator('#diario').getByRole('alert').filter({ hasText: 'Impossibile leggere il diario.' });
  await expect(alert).toBeVisible();
  await expect(alert).toContainText('✕');
  await expect(alert).toHaveAttribute('data-view-state', 'error');
  await expect(editor).toHaveText('Bozza sintetica conservata durante il guasto del diario.');
});


test('una risposta persa dopo la scrittura rilegge la stessa voce senza un secondo invio', async ({ page }) => {
  await bootstrapUnlockedSession(page, process.env.E2E_PIN || '1234');
  const id = await page.evaluate(async () => {
    const saved = await fetch('/api/patients', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({
      firstName: 'Esito', lastName: 'Sintetico risposta persa', identifierType: 'none', taxCode: '', birthDatePrecision: 'estimated', birthYear: 1984,
    }) });
    if (!saved.ok) throw new Error(`Fixture ${saved.status}`);
    return (await saved.json()).id as string;
  });
  await openUnlockedDocument(page, `/patients/${id}/modules?voce=nuova`);
  await page.getByRole('textbox', { name: 'Resoconto clinico', exact: true }).fill('Voce sintetica con risposta persa.');
  let posts = 0;
  await page.route('**/api/entries', async route => {
    if (route.request().method() !== 'POST') { await route.continue(); return; }
    posts += 1;
    const committed = await fetchInterceptedRequest(route);
    expect(committed.status()).toBe(201);
    await route.abort('connectionreset');
  });
  await page.getByRole('button', { name: 'Rivedi', exact: true }).click();
  await page.getByRole('button', { name: 'Conferma e registra', exact: true }).click();
  const receipt = page.getByRole('region', { name: 'Esito della registrazione' });
  await expect(receipt).toContainText('Registrata alle');
  await expect(receipt).toContainText('Voce sintetica con risposta persa.');
  expect(posts).toBe(1);
  const rows = await page.evaluate(async patientId => (await fetch(`/api/entries?patientId=${patientId}`)).json(), id);
  expect(rows).toHaveLength(1);
});
