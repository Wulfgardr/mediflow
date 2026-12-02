import { expect, test, type Page } from '@playwright/test';
import { unlockIfNeeded, bootstrapUnlockedSession } from './utils';
import { documentRequests, fetchInterceptedRequest } from './fixtures/trusted-web-request';
import { sealDiaryEntry } from './fixtures/sealed-diary-entry';

function barrier() {
  let release = () => {};
  const promise = new Promise<void>(resolve => { release = resolve; });
  return { promise, release };
}

async function createPatients(page: Page, count: number): Promise<string> {
  return page.evaluate(async number => {
    const marker = crypto.randomUUID().replaceAll('-', '').slice(0, 12).toUpperCase();
    for (let index = 0; index < number; index += 1) {
      const response = await fetch('/api/patients', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ firstName: `Caso navigazione ${index}`, lastName: `Sintetico ${marker}`, taxCode: `NAV${marker}${index}`, birthDate: '1972-04-12T00:00:00.000Z' }),
      });
      if (!response.ok) throw new Error(`Synthetic navigation fixture: HTTP ${response.status}`);
    }
    return marker;
  }, count);
}

test('a patient read completing during navigation cannot restore the previous area', async ({ page }) => {
  await bootstrapUnlockedSession(page, process.env.E2E_PIN || '1234');
  await createPatients(page, 1);
  await page.waitForLoadState('networkidle');
  const patientsReceived = barrier();
  const releasePatients = barrier();
  const navigationReceived = barrier();
  const releaseNavigation = barrier();
  let delayNavigation = true;
  await page.route('**/*', async route => {
    const request = route.request();
    const url = new URL(request.url());
    if (request.method() === 'GET' && url.pathname === '/api/patients') {
      const response = await fetchInterceptedRequest(route);
      expect(response.status()).toBe(200);
      patientsReceived.release();
      await releasePatients.promise;
      return route.fulfill({ response });
    }
    if (delayNavigation && request.headers().rsc === '1' && url.pathname === '/' && url.searchParams.get('area') === 'incarico') {
      const response = await fetchInterceptedRequest(route);
      expect(response.status()).toBe(200);
      navigationReceived.release();
      await releaseNavigation.promise;
      return route.fulfill({ response });
    }
    return route.continue();
  });
  try {
    await page.goto('/?area=turno');
    await unlockIfNeeded(page, process.env.E2E_PIN || '1234');
    await patientsReceived.promise;
    const navigation = page.getByRole('navigation', { name: 'Navigazione principale', exact: true });
    await expect(page.getByRole('heading', { name: /^Agenda/, level: 1 })).toBeVisible();
    await navigation.getByRole('link', { name: 'Pazienti', exact: true }).click();
    await navigationReceived.promise;
    releasePatients.release();
    await expect(page.getByText(/(?:scheda pronta|schede pronte) nell’archivio locale\.$/u)).toBeVisible();
    releaseNavigation.release();
    delayNavigation = false;
    await expect(page.getByRole('heading', { name: /^Pazienti$/u, level: 1 })).toBeVisible();
    await expect(page).toHaveURL(url => url.pathname === '/' && url.searchParams.get('area') === 'incarico');
    await expect(navigation.getByRole('link', { name: 'Pazienti', exact: true })).toHaveAttribute('aria-current', 'page');
    await page.goBack();
    await expect(page.getByRole('heading', { name: /^Agenda/, level: 1 })).toBeVisible();
    await page.goForward();
    await expect(page.getByRole('heading', { name: /^Pazienti$/u, level: 1 })).toBeVisible();
  } finally {
    releasePatients.release();
    releaseNavigation.release();
    await page.unrouteAll({ behavior: 'wait' });
  }
});

test('deferred row focus yields to a newer focus outside the list', async ({ page }) => {
  await bootstrapUnlockedSession(page, process.env.E2E_PIN || '1234');
  const marker = await createPatients(page, 2);
  await page.goto('/?area=incarico');
  await unlockIfNeeded(page, process.env.E2E_PIN || '1234');
  await page.getByRole('searchbox', { name: 'Cerca nella lista pazienti', exact: true }).fill(marker);
  const rows = page.getByTestId('lume-patient-row');
  await expect(rows).toHaveCount(2);
  await rows.first().focus();
  await page.evaluate(() => {
    const originalRequest = window.requestAnimationFrame.bind(window);
    const originalCancel = window.cancelAnimationFrame.bind(window);
    const callbacks = new Map<number, () => void>();
    let held = true;
    window.requestAnimationFrame = callback => {
      const id = originalRequest(time => {
        if (held) callbacks.set(id, () => callback(time));
        else callback(time);
      });
      return id;
    };
    window.cancelAnimationFrame = id => { callbacks.delete(id); originalCancel(id); };
    Object.assign(window, {
      heldNavigationFrames: () => callbacks.size,
      releaseNavigationFrames: () => {
        held = false;
        window.requestAnimationFrame = originalRequest;
        window.cancelAnimationFrame = originalCancel;
        const pending = [...callbacks.values()];
        callbacks.clear();
        for (const callback of pending) callback();
      },
    });
  });
  const release = () => page.evaluate(() => {
    (window as unknown as { releaseNavigationFrames: () => void }).releaseNavigationFrames();
  });
  try {
    await rows.first().press('ArrowDown');
    await expect.poll(() => page.evaluate(() =>
      (window as unknown as { heldNavigationFrames: () => number }).heldNavigationFrames(),
    )).toBeGreaterThan(0);
    const create = page.getByRole('link', { name: 'Nuova scheda', exact: true });
    await create.focus();
    await expect(create).toBeFocused();
    await release();
    await expect(create).toBeFocused();
  } finally {
    await release();
  }
});

test('Apri quadro has one destination while folder navigation is pending', async ({ page }) => {
  await bootstrapUnlockedSession(page, process.env.E2E_PIN || '1234');
  const marker = await createPatients(page, 1);
  const response = await documentRequests(page).get('/api/patients');
  expect(response.status()).toBe(200);
  const patients = await response.json() as Array<{ id: string; lastName: string }>;
  const patient = patients.find(value => value.lastName.includes(marker));
  expect(patient).toBeTruthy();
  const entryResponse = await documentRequests(page).post('/api/entries', { data: await sealDiaryEntry(page, {
    patientId: patient!.id, type: 'note', title: `Navigazione ${marker}`,
    content: 'Verifica sintetica del ritorno al diario.', date: new Date().toISOString(), setting: 'ambulatory',
  }) });
  expect(entryResponse.status()).toBe(201);
  const entry = await entryResponse.json() as { id: string; version: number };
  const received = barrier();
  const released = barrier();
  const folder = `/patients/${patient!.id}/modules`;
  await page.goto('/?area=diario');
  await unlockIfNeeded(page, process.env.E2E_PIN || '1234');
  await page.waitForLoadState('networkidle');
  const row = page.locator('article').filter({ hasText: `Navigazione ${marker}` });
  await expect(row).toHaveCount(1);
  await page.route('**/*', async route => {
    if (route.request().headers().rsc === '1' && new URL(route.request().url()).pathname === folder) {
      const actual = await fetchInterceptedRequest(route);
      expect(actual.status()).toBe(200);
      received.release();
      await released.promise;
      return route.fulfill({ response: actual });
    }
    return route.continue();
  });
  try {
    await row.getByRole('button', { name: 'Apri quadro', exact: true }).click();
    await received.promise;
    released.release();
    await expect(page).toHaveURL(url => url.pathname === folder && url.hash === '#quadro');
    await expect(page.getByRole('region', { name: 'Riepilogo clinico', exact: true })).toBeVisible();
    await page.goBack();
    await expect(page).toHaveURL(url => url.pathname === '/' && url.searchParams.get('area') === 'diario');
    await expect(row).toBeVisible();
  } finally {
    released.release();
    await page.unrouteAll({ behavior: 'wait' });
    const removedEntry = await documentRequests(page).delete(`/api/entries/${entry.id}`, { data: { version: entry.version } });
    expect(removedEntry.status()).toBe(200);
    const current = await documentRequests(page).get(`/api/patients/${patient!.id}`);
    expect(current.status()).toBe(200);
    const { version } = await current.json() as { version: number };
    expect((await documentRequests(page).delete(`/api/patients/${patient!.id}`, { data: { version } })).status()).toBe(200);
  }
});

test('the directory reads the selected patient details only on entering document review', async ({ page }) => {
  await bootstrapUnlockedSession(page, process.env.E2E_PIN || '1234');
  const marker = await createPatients(page, 1);
  const detailPaths = ['/api/entries', '/api/therapies', '/api/checkups', '/api/observations', '/api/attachments'];
  const reads: { path: string; patient: string }[] = [];
  page.on('response', response => {
    const url = new URL(response.url());
    const patient = url.searchParams.get('patientId');
    if (response.ok() && patient && detailPaths.includes(url.pathname)) reads.push({ path: url.pathname, patient });
  });
  await page.goto('/?area=incarico');
  await unlockIfNeeded(page, process.env.E2E_PIN || '1234');
  const row = page.getByTestId('lume-patient-row').filter({ hasText: marker });
  await expect(row).toBeVisible();
  const patient = await row.getAttribute('data-patient-id');
  await page.waitForLoadState('networkidle');
  expect(reads).toEqual([]);

  await page.goto('/?area=revisione&paziente=' + patient);
  await unlockIfNeeded(page, process.env.E2E_PIN || '1234');
  await expect(page.getByTestId('lume-review-case')).toContainText(marker);
  await expect.poll(() => reads.map(read => read.path).sort()).toEqual([...detailPaths].sort());
  expect(reads.every(read => read.patient === patient)).toBe(true);
});
