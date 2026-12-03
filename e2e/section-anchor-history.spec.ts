import { expect, test, type Page } from '@playwright/test';
import { bootstrapUnlockedSession, openUnlockedDocument } from './utils';

const PIN = process.env.E2E_PIN || '1234';

async function createPatient(page: Page) {
    return page.evaluate(async () => {
        const response = await fetch('/api/patients', { method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ firstName: 'Ancora', lastName: 'Cronologia', birthDate: '1950-03-12', taxCode: crypto.randomUUID() }) });
        if (!response.ok) throw new Error(`Paziente sintetico: ${response.status}`);
        return (await response.json() as { id: string }).id;
    });
}

test('dopo un’ancora di sezione, «indietro» da un’altra pagina ridisegna la scheda sulla stessa sezione', async ({ page }) => {
    await page.setViewportSize({ width: 1320, height: 880 });
    await bootstrapUnlockedSession(page, PIN);
    const patientId = await createPatient(page);
    await openUnlockedDocument(page, `/patients/${patientId}/modules`, PIN);
    const sheet = page.getByRole('region', { name: 'Riepilogo clinico', exact: true });
    await expect(sheet).toBeVisible();
    await page.getByRole('navigation', { name: 'Sezioni della vista' }).getByRole('link', { name: 'Documenti', exact: true }).click();
    await expect(page).toHaveURL(new RegExp(`/patients/${patientId}/modules#documenti$`));
    await expect(page.getByRole('button', { name: 'Carica documenti', exact: true })).toBeVisible();

    await page.getByRole('navigation', { name: 'Navigazione principale' }).getByRole('link', { name: 'Da decidere', exact: true }).click();
    await expect(page.getByRole('heading', { name: 'Da decidere', exact: true })).toBeVisible();
    await page.goBack();
    await expect(page).toHaveURL(new RegExp(`/patients/${patientId}/modules#documenti$`));
    await expect(page.getByRole('heading', { name: 'Da decidere', exact: true })).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Carica documenti', exact: true })).toBeVisible();

    await page.goBack();
    await expect(page).toHaveURL(new RegExp(`/patients/${patientId}/modules$`));
    await expect(sheet).toBeVisible();
    await page.goForward();
    await expect(page).toHaveURL(new RegExp(`/patients/${patientId}/modules#documenti$`));
    await expect(page.getByRole('button', { name: 'Carica documenti', exact: true })).toBeVisible();
});
