import { expect, test } from '@playwright/test';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';

import { openDocumentActions, bootstrapUnlockedSession, openPatientSection, unlockIfNeeded } from './utils';
import { documentRequests } from './fixtures/trusted-web-request';
import { syntheticArchiveSealer } from './fixtures/synthetic-sheet';

const SYNTHETIC_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Y9X8gAAAABJRU5ErkJggg==',
  'base64',
);

test('document upload saves its source before any local extraction request', async ({ page }) => {
  const forbiddenRequests: string[] = [];
  page.on('request', (request) => {
    const pathname = new URL(request.url()).pathname;
    if (
      pathname === '/api/ocr/extract'
      || pathname.startsWith('/api/ai/document-synthesis/')
      || pathname === '/api/proxy/ollama/chat'
      || pathname === '/api/icd/proxy'
    ) {
      forbiddenRequests.push(`${request.method()} ${pathname}`);
    }
  });

  await bootstrapUnlockedSession(page, process.env.E2E_PIN || '1234');
  const marker = randomUUID();
  const patientResponse = await documentRequests(page).post('/api/patients', {
    data: {
      firstName: 'Documento', lastName: 'Pre Scheda',
      taxCode: `DOC${marker.replaceAll('-', '').slice(0, 13)}`,
      birthDate: '1975-01-01T00:00:00.000Z', diagnoses: [],
    },
  });
  expect(patientResponse.ok()).toBe(true);
  const patientId = (await patientResponse.json() as { id: string }).id;
  const attachmentName = 'documento-pre-scheda-sintetico.png';
  await page.goto(`/patients/${patientId}/modules`);
  await unlockIfNeeded(page, process.env.E2E_PIN || '1234');
  await openPatientSection(page, 'documenti');
  const saved = page.waitForResponse((response) => (
    response.request().method() === 'POST' && new URL(response.url()).pathname === '/api/attachments'
  ));
  await expect(page.locator('#documenti [data-document-area="list"]')).toHaveAttribute('aria-busy', 'false');
  await page.locator('#documenti input[type="file"]').setInputFiles({
    name: attachmentName, mimeType: 'image/png', buffer: SYNTHETIC_PNG,
  });
  expect((await saved).ok()).toBe(true);
  await openDocumentActions(page, attachmentName);
  await expect(page.getByRole('menuitem', { name: `Estrai testo localmente da ${attachmentName}` })).toBeVisible();
  expect(forbiddenRequests).toEqual([]);
});


test('reviewed attachment HTTP creates race without a second record', async ({ page }) => {
  const archive = process.env.MEDIFLOW_DATA_DIR;
  if (!archive) throw new Error('Serve l’archivio sintetico del banco E2E.');
  const pin = process.env.E2E_PIN || '1234';
  await bootstrapUnlockedSession(page, pin);
  const profile = await documentRequests(page).get('/api/auth/profile');
  expect(profile.status()).toBe(200);
  const { userId } = await profile.json() as { userId: string };
  const sealWithArchiveKey = await syntheticArchiveSealer(join(archive, 'medical.db'), userId, pin);
  const patient = await documentRequests(page).post('/api/patients', { data: {
    firstName: 'Collezione', lastName: 'Sintetica', taxCode: 'COL' + randomUUID().replaceAll('-', '').slice(0, 13),
  } });
  expect(patient.status()).toBe(201);
  const patientId = (await patient.json() as { id: string }).id;
  const path = await sealWithArchiveKey('synthetic.txt');
  const data = { patientId, name: await sealWithArchiveKey('synthetic.txt'), path,
    data: await sealWithArchiveKey('data:text/plain;base64,dGVzdA=='), type: 'text/plain', size: 4, expectedCollection: [] };
  const responses = await Promise.all([0, 1].map(() => documentRequests(page).post('/api/attachments', { data })));
  expect(responses.map(response => response.status()).sort()).toEqual([201, 409]);
  const listed = await documentRequests(page).get('/api/attachments?metadata=true');
  expect(listed.status()).toBe(200);
  const rows = (await listed.json() as Array<{ id: string; patientId: string; path: string; currentness: unknown }>).filter(row => row.patientId === patientId);
  expect(rows).toHaveLength(1);
  expect(rows[0].path).toBe(path);
  expect(rows[0].currentness).toMatchObject({ sourceRef: expect.stringMatching(/^[0-9a-f]{64}$/), revision: 1, freshnessEpoch: 1 });
});
