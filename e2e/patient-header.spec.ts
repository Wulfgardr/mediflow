import { expect, test, type Page } from '@playwright/test';
import { bootstrapUnlockedSession, openPatientSection } from './utils';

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

// WUL-560: the canonical patient view is /patients/:id/modules. Its Scheda semantics
// expose the lead diagnosis in Riepilogo clinico and the secondary coding in
// Clinica. Keep every code, description and system assertion scoped to
// the current region so a duplicated or stale aggregate string cannot satisfy the test.
test('Scheda paziente renders coded diagnoses and an explicit no-diagnosis state', async ({ page }) => {
  const pin = process.env.E2E_PIN || '1234';
  const suffix = `${Date.now()}`.slice(-4);
  const diagnosisDescription = 'Disturbo depressivo maggiore, episodio singolo lieve';
  const secondaryDiagnosisDescription = 'Ipertensione essenziale primaria';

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
      {
        system: 'ICD-11',
        code: 'BA00',
        description: secondaryDiagnosisDescription,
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

  await page.goto(`/patients/${patientWithDiagnosisId}/modules`);
  await expect(page.getByRole('heading', { name: `Generici${suffix} CasoA${suffix}`, exact: true })).toBeVisible();
  const summaryLink = page.getByRole('navigation', { name: 'Sezioni della vista', exact: true })
    .getByRole('link', { name: 'Riepilogo', exact: true });
  await summaryLink.click();
  await expect(summaryLink).toHaveAttribute('aria-current', 'location');

  const quadro = page.getByRole('region', {
    name: 'Riepilogo clinico',
    exact: true,
  });
  await expect(quadro).toHaveCount(1);
  await expect(quadro).toBeVisible();
  const problems = quadro.getByRole('region', { name: 'Problemi', exact: true });
  await expect(problems.getByRole('heading')).toContainText('2 problemi');
  await expect(problems.locator('tbody tr')).toHaveCount(2);
  await expect(problems.getByRole('row').filter({ hasText: diagnosisDescription })).toContainText('EF00');
  await expect(problems.getByRole('row').filter({ hasText: secondaryDiagnosisDescription })).toContainText('BA00');

  await openPatientSection(page, 'clinica');
  const clinicalSection = page.locator('#clinica');
  const diagnosesList = clinicalSection.getByRole('list', {
    name: 'Diagnosi registrate',
    exact: true,
  });
  const leadDiagnosis = diagnosesList.getByRole('listitem').filter({
    hasText: diagnosisDescription,
  });
  await expect(clinicalSection).toHaveCount(1);
  await expect(diagnosesList).toHaveCount(1);
  await expect(leadDiagnosis).toHaveCount(1);
  await expect(leadDiagnosis).toContainText(diagnosisDescription);
  await expect(leadDiagnosis).toContainText('EF00 · ICD-11');

  /* la lista clinica espone ciascun codice come item autonomo e
     conserva codice, descrizione e sistema nel suo contenuto. */
  const secondaryDiagnosisItem = diagnosesList
    .getByRole('listitem')
    .filter({ hasText: secondaryDiagnosisDescription });
  await expect(secondaryDiagnosisItem).toHaveCount(1);
  await expect(secondaryDiagnosisItem).toContainText(secondaryDiagnosisDescription);
  await expect(secondaryDiagnosisItem).toContainText('BA00 · ICD-11');
  await expect(secondaryDiagnosisItem).not.toHaveAttribute('title');
  await expect(secondaryDiagnosisItem).toMatchAriaSnapshot(
    `- listitem:
  - strong: ${secondaryDiagnosisDescription}
  - text: BA00 · ICD-11`
  );

  await page.goto(`/patients/${patientWithoutDiagnosisId}/modules`);
  await summaryLink.click();
  await expect(summaryLink).toHaveAttribute('aria-current', 'location');
  const emptyQuadro = page.getByRole('region', {
    name: 'Riepilogo clinico',
    exact: true,
  });
  await expect(emptyQuadro).toHaveCount(1);
  await expect(emptyQuadro).toBeVisible();
  const emptyProblems = emptyQuadro.getByRole('region', { name: 'Problemi', exact: true });
  await expect(emptyProblems.getByRole('heading')).toContainText('0 problemi');
  await expect(emptyProblems).toContainText('Nessun problema registrato.');
  await expect(emptyProblems.locator('table')).toHaveCount(0);
  await expect(emptyQuadro).not.toContainText('EF00');
  await expect(emptyQuadro).not.toContainText(diagnosisDescription);
  await expect(emptyQuadro).not.toContainText('ICD-11');
});
