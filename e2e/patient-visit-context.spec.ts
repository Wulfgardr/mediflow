import { expect, test, type Locator, type Page } from '@playwright/test';
import { assertNoHorizontalOverflow, bootstrapUnlockedSession, unlockIfNeeded } from './utils';

test.describe.configure({ retries: 0 });

test.beforeEach(({ baseURL }) => {
    const url = baseURL ? new URL(baseURL) : null;
    if (process.env.MF085_SYNTHETIC_E2E !== '1' || !process.env.MEDIFLOW_DATA_DIR ||
        !url || url.hostname !== '127.0.0.1' || url.port === '3000') throw new Error('Serve il banco sintetico su una porta dedicata.');
});

async function seed(page: Page) {
    return page.evaluate(async () => {
        async function post(entity: string, body: Record<string, unknown>) {
            const response = await fetch(`/api/${entity}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
            const created: unknown = response.ok ? await response.json() : null;
            if (!created || typeof created !== 'object' || !('id' in created) || typeof created.id !== 'string') throw new Error(`Fixture ${entity}: ${response.status}`);
            return created.id;
        }
        const patientId = await post('patients', { firstName: 'Contesto', lastName: `Sintetico ${crypto.randomUUID().slice(0, 6)}`, identifierType: 'none', taxCode: '',
            birthDatePrecision: 'estimated', birthYear: 1950, diagnoses: [{ code: 'I50.9', description: 'Scompenso sintetico', system: 'ICD-10', date: '2026-01-12' }] });
        await post('therapies', { patientId, drugName: 'Terapia sintetica in corso', dosage: '1 al mattino', status: 'active', startDate: '2026-01-12T12:00:00Z' });
        await post('observations', { patientId, codeSystem: 'LOINC', code: '8867-4', display: 'Frequenza cardiaca', unitSystem: 'UCUM', unitCode: '/min',
            value: 72, refLow: '50', refHigh: '100', observedAt: '2026-02-20T12:00:00Z', source: 'manual' });
        await post('observations', { patientId, codeSystem: 'LOINC', code: '2823-3', display: 'Potassio', unitSystem: 'UCUM', unitCode: 'mmol/L',
            value: 5.9, refHigh: '5.1', observedAt: '2026-02-18T12:00:00Z', source: 'manual' });
        return patientId;
    });
}

const precedes = async (first: Locator, second: Locator) => first.evaluate((node, other) => other !== null && Boolean(node.compareDocumentPosition(other) & Node.DOCUMENT_POSITION_FOLLOWING), await second.elementHandle());

test('il selettore Territorio / Urgenza riordina subito il riepilogo senza ricaricare', async ({ page }) => {
    await page.setViewportSize({ width: 1320, height: 880 });
    await bootstrapUnlockedSession(page, process.env.E2E_PIN || '1234');
    const id = await seed(page);
    await page.goto(`/patients/${id}/modules`);
    await unlockIfNeeded(page, process.env.E2E_PIN || '1234');
    const sheet = page.locator('#quadro');
    const selector = sheet.getByRole('group', { name: 'Contesto della visita', exact: true });
    const territory = selector.getByRole('button', { name: 'Territorio', exact: true });
    const emergency = selector.getByRole('button', { name: 'Urgenza', exact: true });
    const problems = sheet.getByRole('table', { name: 'Problemi', exact: true });
    const therapies = sheet.getByRole('table', { name: 'Terapie attive', exact: true });
    const measures = sheet.getByRole('table', { name: 'Parametri recenti', exact: true });
    const foreground = sheet.getByRole('region', { name: 'In primo piano', exact: true });
    const shots = process.env.MEDIFLOW_VISIT_CONTEXT_SCREENSHOTS;

    await expect(problems).toContainText('Scompenso sintetico');
    await expect(territory).toHaveAttribute('aria-pressed', 'true');
    await expect(emergency).toHaveAttribute('aria-pressed', 'false');
    await expect(foreground).toHaveCount(0);
    expect(await precedes(problems, therapies)).toBe(true);
    const known = sheet.getByRole('group', { name: 'Da sapere subito', exact: true });
    await expect(known.getByRole('listitem').first()).toContainText('Allergie non registrate');
    if (shots) await sheet.screenshot({ path: `${shots}/territorio.png`, animations: 'disabled' });

    const navigations: string[] = [];
    page.on('framenavigated', frame => { if (frame === page.mainFrame()) navigations.push(frame.url()); });
    await emergency.click();
    await expect(emergency).toHaveAttribute('aria-pressed', 'true');
    await expect(foreground).toBeVisible();
    const allergies = foreground.getByRole('region', { name: 'Allergie', exact: true });
    await expect(allergies).toContainText('Allergie non registrate');
    await expect(foreground.getByRole('table', { name: 'Terapie attive', exact: true })).toContainText('Terapia sintetica in corso');
    await expect(foreground.getByRole('table', { name: 'Parametri recenti', exact: true }).getByRole('row').nth(1)).toContainText('Potassio');
    expect(await precedes(allergies, problems)).toBe(true);
    expect(await precedes(therapies, problems)).toBe(true);
    expect(await precedes(measures, problems)).toBe(true);
    await expect(known.getByRole('listitem').first()).toContainText('Allergie non registrate');
    if (shots) await sheet.screenshot({ path: `${shots}/urgenza.png`, animations: 'disabled' });
    await page.setViewportSize({ width: 390, height: 844 });
    await assertNoHorizontalOverflow(page, [{ label: 'Scheda', selector: '#quadro' }]);
    expect(await precedes(selector, allergies)).toBe(true);
    if (shots) await page.screenshot({ path: `${shots}/urgenza-390.png`, fullPage: true, animations: 'disabled' });
    await page.setViewportSize({ width: 1320, height: 880 });

    await territory.click();
    await expect(foreground).toHaveCount(0);
    expect(await precedes(problems, therapies)).toBe(true);
    expect(navigations).toEqual([]);
});
