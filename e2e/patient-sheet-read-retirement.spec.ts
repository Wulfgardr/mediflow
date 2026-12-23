import { test, expect, type Page } from '@playwright/test';
import { randomUUID } from 'node:crypto';
import { bootstrapUnlockedSession, openUnlockedDocument, unlockIfNeeded } from './utils';

type Gate = {
  captured: boolean; denied: boolean; returned: boolean;
  status?: number; signal?: AbortSignal | undefined; denials: number;
  dispatch: () => void; deliver: () => void;
};
declare global { interface Window { sheetReadGate: Gate } }

async function installGate(page: Page, endpoint: string) {
  await page.addInitScript(endpoint => {
    const original = window.fetch.bind(window);
    let dispatch!: () => void, deliver!: () => void;
    const dispatchGate = new Promise<void>(done => { dispatch = done; });
    const deliveryGate = new Promise<void>(done => { deliver = done; });
    const state: Gate = window.sheetReadGate = {
      captured: false, denied: false, returned: false, denials: 0, dispatch, deliver,
    };
    window.addEventListener('mediflow:api-auth-unavailable', () => { state.denials++; });
    window.fetch = async (input, init) => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url, location.href);
      if (url.pathname + url.search !== endpoint || state.captured) return original(input, init);
      state.signal = init?.signal ?? undefined;
      state.captured = true;
      await dispatchGate;
      const response = new Response(null, { status: 401 });
      state.status = response.status;
      state.denied = true;
      await deliveryGate;
      state.returned = true;
      return response;
    };
  }, endpoint);
}

test('Scheda: a delayed therapy read denial cannot clear the new PIN session', async ({ page }) => {
  await bootstrapUnlockedSession(page, process.env.E2E_PIN || '1234');
  const fixture = { id: randomUUID(), firstName: 'Sonda', lastName: 'Sintetica', taxCode: `UI792${randomUUID().replaceAll('-', '').slice(0, 11).toUpperCase()}` };
  expect(await page.evaluate(async fixture => (await fetch('/api/patients', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(fixture),
  })).status, fixture)).toBe(201);
  const endpoint = `/api/therapies?patientId=${fixture.id}`;
  await installGate(page, endpoint);
  await openUnlockedDocument(page, `/patients/${fixture.id}/modules`);
  await page.waitForFunction(() => window.sheetReadGate.captured);
  const receipt = page.waitForResponse(response => response.url().endsWith('/api/auth/lock') && response.request().method() === 'POST');
  await page.getByRole('button', { name: 'Blocca', exact: true }).click();
  expect((await receipt).status()).toBe(200);
  expect((await (await receipt).json()).state).toBe('server_invalidation_confirmed');
  await expect(page.getByRole('heading', { name: 'Sblocca MediFlow' })).toBeVisible();
  await expect(page.getByRole('navigation', { name: 'Cartelle aperte' })).toHaveCount(0);
  await page.evaluate(() => window.sheetReadGate.dispatch());
  await page.waitForFunction(() => window.sheetReadGate.denied);
  expect(await page.evaluate(() => window.sheetReadGate.status)).toBe(401);
  await unlockIfNeeded(page, process.env.E2E_PIN || '1234');
  const nav = page.getByRole('navigation', { name: 'Navigazione principale', exact: true });
  await expect(nav).toBeVisible();
  expect(await page.evaluate(async endpoint => (await fetch(endpoint)).status, endpoint)).toBe(200);
  const before = await page.evaluate(() => ({ denials: window.sheetReadGate.denials, retired: window.sheetReadGate.signal?.aborted }));
  expect(before.retired).toBe(true);
  await page.evaluate(async () => {
    window.sheetReadGate.deliver();
    await new Promise<void>(done => requestAnimationFrame(() => requestAnimationFrame(() => done())));
  });
  await page.waitForFunction(() => window.sheetReadGate.returned);
  expect(await page.evaluate(() => window.sheetReadGate.denials)).toBe(before.denials);
  await expect(nav).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Sblocca MediFlow' })).toHaveCount(0);
  expect(await page.evaluate(async endpoint => (await fetch(endpoint)).status, endpoint)).toBe(200);
});
