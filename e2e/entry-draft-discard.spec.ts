import { expect, test } from '@playwright/test';
import { bootstrapUnlockedSession, openUnlockedDocument, startEntry } from './utils';

for (const storageFailure of [false, true]) {
    test(`Svuota la bozza toglie testo ed elementi dal browser solo dopo la conferma, storage failure=${storageFailure}`, async ({ page }) => {
        test.setTimeout(90_000);
        await bootstrapUnlockedSession(page, process.env.E2E_PIN || '1234');
        const patient = await page.evaluate(async () => {
            const response = await fetch('/api/patients', { method: 'POST', headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ firstName: 'Scarto', lastName: 'Sintetico', taxCode: `DSC${crypto.randomUUID().replaceAll('-', '').slice(0, 13)}`, birthDate: '1980-01-01' }) });
            if (response.status !== 201) throw new Error(`Synthetic patient: ${response.status}`);
            return response.json();
        });
        await openUnlockedDocument(page, `/patients/${patient.id}/modules`);
        const editor = await startEntry(page);
        await editor.fill('Bozza sintetica da scartare esplicitamente. BPCO');
        await page.getByTestId('entry-chip').getByRole('button', { name: /^Proposta: Broncopneumopatia cronica ostruttiva/u }).click();
        const items = page.getByTestId('entry-draft-item');
        await expect(items).toHaveCount(1);
        const draftKeys = () => page.evaluate(() => Object.keys(localStorage).filter(key => key.startsWith('mediflow:entry-draft:')));
        await expect.poll(draftKeys).toHaveLength(1);

        const discard = page.getByRole('button', { name: 'Svuota la bozza', exact: true });
        const dialog = page.getByRole('dialog', { name: 'Svuotare la bozza?', exact: true });
        await discard.click();
        await dialog.getByRole('button', { name: 'Continua la compilazione', exact: true }).click();
        await expect(dialog).toHaveCount(0);
        await expect(editor).toContainText('Bozza sintetica');
        await expect(items).toHaveCount(1);
        await expect.poll(draftKeys).toHaveLength(1);
        await page.reload();
        await expect(page.getByRole('textbox', { name: 'Resoconto clinico', exact: true })).toContainText('Bozza sintetica');
        await expect(items).toHaveCount(1);

        if (storageFailure) await page.evaluate(() => {
            const remove = Storage.prototype.removeItem;
            Storage.prototype.removeItem = function (key: string) {
                if (key.startsWith('mediflow:entry-draft:')) throw new Error('Synthetic storage failure');
                return remove.call(this, key);
            };
            (window as unknown as { restoreDraftStorage: () => void }).restoreDraftStorage = () => { Storage.prototype.removeItem = remove; };
        });
        await discard.click();
        await dialog.getByRole('button', { name: 'Svuota la bozza', exact: true }).click();
        if (storageFailure) {
            await expect(page.getByText('Bozza non eliminata. La compilazione resta aperta.', { exact: true })).toBeVisible();
            await expect(page.getByRole('textbox', { name: 'Resoconto clinico', exact: true })).toContainText('Bozza sintetica');
            await expect(items).toHaveCount(1);
            await expect.poll(draftKeys).toHaveLength(1);
            await page.evaluate(() => (window as unknown as { restoreDraftStorage: () => void }).restoreDraftStorage());
            await page.reload();
            await expect(items).toHaveCount(1);
            await discard.click();
            await dialog.getByRole('button', { name: 'Svuota la bozza', exact: true }).click();
        }
        await expect.poll(draftKeys).toHaveLength(0);
        await expect(page.getByRole('textbox', { name: 'Resoconto clinico', exact: true })).toHaveText('');
        await expect(items).toHaveCount(0);
        await expect(discard).toHaveCount(0);
        await page.reload();
        await expect(page.getByRole('textbox', { name: 'Scrivi la visita', exact: true })).toHaveValue('');
        await expect(page.getByTestId('entry-surface-rest')).toContainText('Nessuna bozza');
        await expect.poll(draftKeys).toHaveLength(0);
        expect(await page.evaluate(async id => (await fetch(`/api/entries?patientId=${id}`)).json(), patient.id)).toEqual([]);
    });
}
