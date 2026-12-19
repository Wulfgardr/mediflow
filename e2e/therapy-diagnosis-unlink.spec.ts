import { expect, test, type Page } from '@playwright/test';
import { bootstrapUnlockedSession, openPatientSection, openUnlockedDocument } from './utils';

test.beforeEach(({ baseURL }) => {
  if (process.env.MF085_SYNTHETIC_E2E !== '1' || !process.env.MEDIFLOW_DATA_DIR || !baseURL || new URL(baseURL).hostname !== '127.0.0.1' || new URL(baseURL).port === '3000') throw new Error('Owned synthetic archive and non-3000 loopback required');
});

type Fixture = { patientId: string; linkedId: string; partialId: string };
type StoredTherapy = { id: string; dosage: string; motivation: string | null; diagnosisCode: string | null; diagnosisName: string | null; version: number };

async function fixture(page: Page): Promise<Fixture> {
  await bootstrapUnlockedSession(page, process.env.E2E_PIN || '1234');
  return page.evaluate(async () => {
    const marker = crypto.randomUUID();
    for (const key of ['aiPatientInsightKillSwitch', 'aiSmartImportKillSwitch', 'aiDocumentSynthesisKillSwitch']) {
      const response = await fetch('/api/settings', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ key, value: 'disabled' }) });
      if (!response.ok) throw new Error(`No-AI setting: ${response.status}`);
    }
    const response = await fetch('/api/patients', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ firstName: 'Sintetico', lastName: 'Diagnosi', taxCode: `SYN${marker}`, birthDate: '1968-03-09T00:00:00.000Z' }),
    });
    if (!response.ok) throw new Error(`Synthetic patient: ${response.status}`);
    const created: unknown = await response.json();
    if (typeof created !== 'object' || created === null || !('id' in created) || typeof created.id !== 'string') throw new Error('Synthetic patient id missing');
    const patientId = created.id;
    const linkedId = `linked-${marker}`;
    const partialId = `partial-${marker}`;
    const rows = [
      { id: linkedId, drugName: 'Farmaco sintetico collegato', diagnosisCode: 'SYN.1', diagnosisName: 'Diagnosi sintetica' },
      { id: partialId, drugName: 'Farmaco sintetico parziale', diagnosisCode: 'SYN.2' },
    ];
    for (const row of rows) {
      const added = await fetch('/api/therapies', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ...row, patientId, activePrinciple: 'Principio sintetico', motivation: 'Motivazione sintetica', dosage: 'Dose sintetica', status: 'active', startDate: '2026-10-01T08:00:00.000Z' }) });
      if (!added.ok) throw new Error(`Synthetic therapy: ${added.status}`);
    }
    return { patientId, linkedId, partialId };
  });
}

const nullableText = (value: unknown): value is string | null => value === null || typeof value === 'string';

function isStoredTherapy(value: unknown): value is StoredTherapy {
  return typeof value === 'object' && value !== null
    && 'id' in value && typeof value.id === 'string'
    && 'dosage' in value && typeof value.dosage === 'string'
    && 'motivation' in value && nullableText(value.motivation)
    && 'diagnosisCode' in value && nullableText(value.diagnosisCode)
    && 'diagnosisName' in value && nullableText(value.diagnosisName)
    && 'version' in value && typeof value.version === 'number';
}

async function stored(page: Page, patientId: string, id: string): Promise<StoredTherapy> {
  const rows: unknown = await page.evaluate(async (pid) => {
    const response = await fetch(`/api/therapies?patientId=${encodeURIComponent(pid)}`);
    if (!response.ok) throw new Error(`Therapy read: ${response.status}`);
    return response.json();
  }, patientId);
  if (!Array.isArray(rows)) throw new Error('Therapy read: not a list');
  const row = rows.filter(isStoredTherapy).find(item => item.id === id);
  if (!row) throw new Error('Synthetic therapy missing');
  return row;
}

async function openTherapies(page: Page, patientId: string): Promise<void> {
  await openUnlockedDocument(page, `/patients/${patientId}/modules`);
  await openPatientSection(page, 'terapie');
}

const row = (page: Page, drugName: string) => page.locator('#terapie').getByRole('row').filter({ has: page.getByText(drugName, { exact: true }) });

async function editAndSave(page: Page, drugName: string, change: () => Promise<void>): Promise<void> {
  await row(page, drugName).getByRole('button', { name: 'Modifica', exact: true }).click();
  await change();
  await page.locator('#terapie').getByRole('button', { name: 'Aggiorna terapia', exact: true }).click();
  await expect(page.locator('#terapie').getByRole('button', { name: /^(Aggiorna terapia|Salvataggio\.\.\.)$/ })).toHaveCount(0);
}

test('«Nessuna» scollega la diagnosi e il dato riletto resta scollegato', async ({ page }) => {
  const data = await fixture(page);
  await openTherapies(page, data.patientId);
  await expect(row(page, 'Farmaco sintetico collegato').locator('[data-therapy-cell="indication"] .lume-code')).toHaveText('SYN.1');

  await editAndSave(page, 'Farmaco sintetico collegato', async () => {
    await page.locator('#terapie').getByRole('button', { name: 'Nessuna', exact: true }).click();
  });

  await openTherapies(page, data.patientId);
  await expect(row(page, 'Farmaco sintetico collegato').locator('[data-therapy-cell="indication"] .lume-code')).toHaveCount(0);
  const after = await stored(page, data.patientId, data.linkedId);
  expect(after).toMatchObject({ diagnosisCode: null, diagnosisName: null, dosage: 'Dose sintetica', version: 2 });
  expect(after.motivation).not.toBeNull();
});

test('modificare un altro campo conserva la diagnosi, anche se storica parziale', async ({ page }) => {
  const data = await fixture(page);
  await openTherapies(page, data.patientId);

  await editAndSave(page, 'Farmaco sintetico parziale', async () => {
    await page.locator('#terapie input[name="dosage"]').fill('Dose sintetica aggiornata');
  });
  await editAndSave(page, 'Farmaco sintetico collegato', async () => {
    await page.locator('#terapie input[name="dosage"]').fill('Dose sintetica aggiornata');
  });

  await openTherapies(page, data.patientId);
  await expect(row(page, 'Farmaco sintetico parziale').locator('[data-therapy-cell="indication"] .lume-code')).toHaveText('SYN.2');
  await expect(row(page, 'Farmaco sintetico collegato').locator('[data-therapy-cell="indication"] .lume-code')).toHaveText('SYN.1');
  expect(await stored(page, data.patientId, data.partialId)).toMatchObject({ diagnosisCode: 'SYN.2', diagnosisName: null, dosage: 'Dose sintetica aggiornata', version: 2 });
  expect(await stored(page, data.patientId, data.linkedId)).toMatchObject({ diagnosisCode: 'SYN.1', dosage: 'Dose sintetica aggiornata', version: 2 });
});

test('la X della ricerca ICD non scollega la diagnosi e la scelta resta visibile', async ({ page }) => {
  const data = await fixture(page);
  await openTherapies(page, data.patientId);
  const section = page.locator('#terapie');
  const choice = section.locator('[data-therapy-diagnosis-choice]');
  const none = section.getByRole('button', { name: 'Nessuna', exact: true });

  await row(page, 'Farmaco sintetico parziale').getByRole('button', { name: 'Modifica', exact: true }).click();
  await expect(none).toHaveAttribute('aria-pressed', 'false');
  await expect(choice).toHaveText('Collegamento attuale: SYN.2');
  await section.getByRole('button', { name: 'Annulla', exact: true }).click();

  await editAndSave(page, 'Farmaco sintetico collegato', async () => {
    await expect(choice).toHaveText('Collegamento attuale: SYN.1 · Diagnosi sintetica');
    await section.locator(`#therapy-diagnosis-${data.patientId}`).fill('ricerca sintetica');
    await section.locator(`#therapy-diagnosis-${data.patientId}`).locator('xpath=..').getByRole('button', { name: 'Cancella ricerca', exact: true }).click();
    await expect(none).toHaveAttribute('aria-pressed', 'false');
    await expect(choice).toHaveText('Collegamento attuale: SYN.1 · Diagnosi sintetica');
    await section.locator('input[name="dosage"]').fill('Dose sintetica dopo X');
  });

  await openTherapies(page, data.patientId);
  await expect(row(page, 'Farmaco sintetico collegato').locator('[data-therapy-cell="indication"] .lume-code')).toHaveText('SYN.1');
  expect(await stored(page, data.patientId, data.linkedId)).toMatchObject({ diagnosisCode: 'SYN.1', diagnosisName: 'Diagnosi sintetica', dosage: 'Dose sintetica dopo X', version: 2 });
  expect(await stored(page, data.patientId, data.partialId)).toMatchObject({ diagnosisCode: 'SYN.2', diagnosisName: null, version: 1 });
});
