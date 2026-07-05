/* @Codex */
import { expect, test, type Page } from '@playwright/test';
import { bootstrapUnlockedSession } from './utils';

async function createPatient(
  page: Page,
  payload: Record<string, unknown>
): Promise<string> {
  return await page.evaluate(async (body: Record<string, unknown>) => {
    const response = await fetch('/api/patients', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });

    if (!response.ok) {
      throw new Error(`Failed to create patient: ${response.status}`);
    }

    const data = await response.json() as { id: string };
    return data.id;
  }, payload);
}

// WUL-274/Kree8: the patient header moved into the cockpit "Quadro" area
// (components/kree8/areas/real-patient-area.tsx, caption "Quadro paziente"). The old
// "Diagnosi in scheda" section with an "ICD-11 <code> · <desc>" label and an explicit
// "Nessuna codifica ICD" empty-state was superseded. The Quadro identity dock renders
// each diagnosis as a "<code> · <desc>" chip (patient-workspace parseDiagnosisLabels,
// no system prefix); for a diagnosis-free patient mapPatientForKree8 substitutes the
// "Profilo da completare" placeholder chip, which must be visible so the empty state
// cannot pass trivially when nothing renders.
test('patient header renders ICD chips and explicit empty state', async ({ page }) => {
  const pin = process.env.E2E_PIN || '1234';
  const suffix = `${Date.now()}`.slice(-4);
  const diagnosisDescription = 'Disturbo depressivo maggiore, episodio singolo lieve';

  await bootstrapUnlockedSession(page, pin);

  const patientWithDiagnosisId = await createPatient(page, {
    firstName: `CasoA${suffix}`,
    lastName: `Generici${suffix}`,
    taxCode: `DEMO0000062${suffix}Z`,
    birthDate: '1980-01-01T00:00:00.000Z',
    address: 'Via Test 1',
    phone: '3000000001',
    diagnoses: [
      {
        system: 'ICD-11',
        code: 'EF00',
        description: diagnosisDescription,
        date: new Date().toISOString(),
      },
    ],
  });

  const patientWithoutDiagnosisId = await createPatient(page, {
    firstName: `CasoB${suffix}`,
    lastName: `Generici${suffix}`,
    taxCode: `DEMO0000022${suffix}Y`,
    birthDate: '1980-01-01T00:00:00.000Z',
    address: 'Via Test 2',
    phone: '3000000002',
    diagnoses: [],
  });

  const diagnosisChip = `EF00 · ${diagnosisDescription}`;

  await page.goto(`/patients/${patientWithDiagnosisId}`);
  await expect(page.getByText('Quadro paziente')).toBeVisible();
  await expect(page.getByText(diagnosisChip)).toBeVisible();

  await page.reload();
  await expect(page.getByText(diagnosisChip)).toBeVisible();

  await page.goto(`/patients/${patientWithoutDiagnosisId}`);
  await expect(page.getByText('Quadro paziente')).toBeVisible();
  await expect(page.getByText('Profilo da completare')).toBeVisible();
  await expect(page.getByText(diagnosisChip)).toHaveCount(0);
});
