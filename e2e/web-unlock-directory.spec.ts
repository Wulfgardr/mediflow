import { randomUUID } from 'node:crypto';
import type { Page } from '@playwright/test';
import { expect, test } from './fixtures/isolated-runtime';
import { pairSyntheticVisitAgent, agentVisitPassphrase } from './agent-visit-utils';
import { documentRequests } from './fixtures/trusted-web-request';
import { sealAgentItemNode } from '../packages/agent-client/src/cassette-crypto';
import { deriveUnlockMaterial, openUnlockWrapping } from '../lib/security/unlock-credential';
import { encryptData } from '../lib/security/security';

async function signIn(page: Page) {
  await page.getByLabel('Passphrase', { exact: true }).fill(agentVisitPassphrase);
  const response = page.waitForResponse(response => new URL(response.url()).pathname === '/api/auth/login' && response.ok());
  await page.getByRole('button', { name: 'Sblocca', exact: true }).click();
  return (await response).json();
}

async function lock(page: Page) {
  const confirmed = page.waitForResponse(response => new URL(response.url()).pathname === '/api/auth/lock' && response.ok());
  await page.getByRole('button', { name: 'Blocca', exact: true }).click();
  expect(await (await confirmed).json()).toMatchObject({ state: 'server_invalidation_confirmed' });
  await expect(page.getByRole('heading', { name: 'Sblocca MediFlow' })).toBeVisible();
}

type HeldDirectory = { requests: number; returned: number; waiting: boolean; signals: (AbortSignal | undefined)[];
  release: () => void; hold: () => void };
declare global { interface Window { heldDirectory: HeldDirectory } }

test('Web unlock shares pending directory reads and retires them before another session', async ({ page, browser, isolatedRuntime, playwright }) => {
  test.setTimeout(90_000);
  const agent = await playwright.request.newContext({ baseURL: isolatedRuntime.url });
  const setup = await browser.newPage();
  try {
    await page.goto(isolatedRuntime.url);
    const { mandate, token } = await pairSyntheticVisitAgent(page, agent, ['visita.apri', 'visita.nota', 'visita.chiudi']);
    await setup.goto(isolatedRuntime.url);
    const { salt, encryptedMasterKey } = await signIn(setup);
    const material = await deriveUnlockMaterial(agentVisitPassphrase, Buffer.from(salt, 'base64'));
    const key = await openUnlockWrapping(encryptedMasterKey, material.kek);
    const marker = randomUUID().replaceAll('-', '').slice(0, 8);
    const diagnosis = 'Diagnosi sintetica Unicadir' + marker;
    const sealed = await encryptData([{ code: 'R69', system: 'ICD-10', description: diagnosis, date: '2026-11-01' }], key);
    const taxCode = 'SYNTHETIC-' + marker;
    const create = (firstName: string, taxCode: string, diagnoses?: string) => documentRequests(setup).post('/api/patients', {
      data: { firstName, lastName: 'Sintetica', taxCode, ...(diagnoses ? { diagnoses } : {}) },
    });
    const match = await create('CartellaRicercata', taxCode, `ENC:${sealed.iv}:${sealed.data}`);
    expect(match.status()).toBe(201);
    const { id } = await match.json();
    expect((await create('CartellaAltra', 'SYNTHETIC-OTHER-' + marker)).status()).toBe(201);

    const visitId = randomUUID();
    const itemId = randomUUID();
    const envelope = (kind: 'anchor' | 'note', itemId: string, value: unknown) => {
      const bytes = Buffer.from(JSON.stringify(value));
      return { envelope: sealAgentItemNode(mandate.publicKey, { mandateRef: mandate.id, visitId, itemId, kind }, bytes),
        byteLength: bytes.length };
    };
    const postVisit = (data: object) => agent.post('/api/agent/v1/visits', { headers: { Authorization: 'Bearer ' + token }, data: { visitId, ...data } });
    expect((await postVisit({ operation: 'visita.apri', anchor: envelope('anchor', visitId, { fiscalCode: taxCode }).envelope })).status()).toBe(201);
    expect((await postVisit({ operation: 'visita.nota', expectedRevision: 1, item: { id: itemId, kind: 'note',
      documentHash: null, ...envelope('note', itemId, { text: 'Nota sintetica associata alla lista' }) } })).status()).toBe(201);
    expect((await postVisit({ operation: 'visita.chiudi', expectedRevision: 2 })).status()).toBe(201);

    const client = await browser.newPage({ viewport: { width: 1440, height: 960 } });
    try {
      await client.addInitScript(() => {
        const original = window.fetch.bind(window);
        let delivery = Promise.resolve();
        const state: HeldDirectory = { requests: 0, returned: 0, waiting: false, signals: [], release: () => {},
          hold: () => { delivery = new Promise(resolve => { state.release = resolve; }); } };
        state.hold();
        window.heldDirectory = state;
        window.fetch = async (input, init) => {
          const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url, location.href);
          if (url.pathname !== '/api/patients' || url.search !== '?metadata=true' || (init?.method ?? 'GET') !== 'GET') return original(input, init);
          const gate = delivery;
          state.requests++;
          state.signals.push(init?.signal ?? undefined);
          const response = await original(input, init);
          const body = await response.text();
          state.waiting = true;
          await gate;
          state.returned++;
          return new Response(body, { status: response.status, headers: { 'Content-Type': 'application/json' } });
        };
      });
      const waitDirectory = () => client.waitForFunction(() => window.heldDirectory.waiting);
      const count = () => client.evaluate(() => window.heldDirectory.requests);
      await client.goto(isolatedRuntime.url + '/?area=incarico');
      const contextRead = client.waitForResponse(response => new URL(response.url()).pathname === '/api/context' && response.ok());
      await signIn(client);
      await Promise.all([contextRead, waitDirectory()]);
      expect(await count()).toBe(1);
      await lock(client);
      expect(await client.evaluate(() => window.heldDirectory.signals[0]?.aborted)).toBe(true);
      const nextRead = client.waitForResponse(response => new URL(response.url()).pathname === '/api/patients' && response.ok());
      const releaseOld = await client.evaluateHandle(() => window.heldDirectory.release);
      await client.evaluate(() => { window.heldDirectory.waiting = false; window.heldDirectory.hold(); });
      await signIn(client);
      await Promise.all([nextRead, waitDirectory()]);
      await releaseOld.evaluate(release => release());
      await releaseOld.dispose();
      await client.waitForFunction(() => window.heldDirectory.returned === 1);
      const worklist = client.getByTestId('lume-worklist');
      await expect(worklist.getByText('2 risultati', { exact: true })).toHaveCount(0);
      await client.evaluate(() => window.heldDirectory.release());
      await expect(worklist.getByText('2 risultati', { exact: true })).toBeVisible();
      const search = client.locator('#ricerca-pazienti');
      await search.fill(diagnosis);
      await expect(worklist.getByText('1 risultato', { exact: true })).toBeVisible();
      await expect(worklist.getByTestId('lume-patient-row')).toHaveAttribute('data-patient-id', id);
      await search.fill('');
      await expect(worklist.getByText('2 risultati', { exact: true })).toBeVisible();
      await search.fill('CartellaRicercata');
      await client.getByRole('link', { name: 'Apri scheda paziente' }).click();
      await expect(client.getByTestId('lume-scheda-header')).toContainText('CartellaRicercata');

      await lock(client);
      await client.goto(isolatedRuntime.url + '/?area=incarico');
      await signIn(client);
      await waitDirectory();
      await client.evaluate(() => window.dispatchEvent(new Event('mediflow:archive-replaced')));
      expect(await client.evaluate(() => window.heldDirectory.signals[0]?.aborted)).toBe(true);
      await client.evaluate(() => window.heldDirectory.release());
      await expect(client.getByRole('heading', { name: 'Sblocca MediFlow' })).toBeVisible();
      await expect(worklist.getByTestId('lume-patient-row')).toHaveCount(0);
    } finally {
      await client.close();
    }
  } finally {
    await setup.close();
    await agent.dispose();
  }
});
