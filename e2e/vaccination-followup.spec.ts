import { expect, test, type Page } from '@playwright/test';
import Database from 'better-sqlite3';
import path from 'node:path';
import { assertNoHorizontalOverflow, bootstrapUnlockedSession, openPatientSection, openUnlockedDocument } from './utils';

const PIN = process.env.E2E_PIN || '1234';

function localTodayIso(): string {
    const now = new Date();
    return new Date(now.getTime() - now.getTimezoneOffset() * 60_000).toISOString().slice(0, 10);
}

function italianDate(isoDay: string): string {
    const [year, month, day] = isoDay.split('-');
    return `${day}/${month}/${year}`;
}

async function createPatient(page: Page, firstName: string, lastName: string): Promise<string> {
    return page.evaluate(async ({ first, last }) => {
        const response = await fetch('/api/patients', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ firstName: first, lastName: last, birthDate: '1942-05-10', taxCode: crypto.randomUUID() }),
        });
        if (!response.ok) throw new Error(`Paziente sintetico: ${response.status}`);
        const payload = await response.json();
        return String(payload.id);
    }, { first: firstName, last: lastName });
}

function archiveRows(patientId: string) {
    const directory = process.env.MEDIFLOW_DATA_DIR;
    if (!directory) throw new Error('MEDIFLOW_DATA_DIR richiesto per rileggere l’archivio sintetico');
    const sqlite = new Database(path.join(directory, 'medical.db'), { readonly: true, fileMustExist: true });
    try {
        const entries = sqlite.prepare('SELECT id FROM entries WHERE patient_id = ?').all(patientId);
        const checkups = sqlite.prepare('SELECT id, title, notes, status, source FROM checkups WHERE patient_id = ?').all(patientId);
        const audits = sqlite.prepare("SELECT event_id FROM audit_events WHERE event_type = 'visit.committed'").all();
        return { entries, checkups, audits };
    } finally {
        sqlite.close();
    }
}

test.beforeEach(async ({ page }) => {
    await bootstrapUnlockedSession(page, PIN);
});

test('vaccinazione con richiamo: salva riga nel diario e controllo in Oggi senza ricaricare, e avvisa su riga non leggibile', async ({ page }) => {
    test.setTimeout(120_000);
    const patientId = await createPatient(page, 'Anna', 'Vaccino Prova');
    const todayIso = localTodayIso();
    const todayIt = italianDate(todayIso);

    await openUnlockedDocument(page, `/patients/${patientId}/modules`, PIN);
    await page.evaluate(() => {
        Object.defineProperty(window, '__wul1018NoReload', { value: 'alive', configurable: true });
    });

    await page.getByRole('textbox', { name: 'Scrivi la visita', exact: true }).click();
    const editor = page.getByRole('textbox', { name: 'Resoconto clinico', exact: true });
    await expect(editor).toBeFocused();

    await editor.fill('Vaccinazione: antinfluenzale; campo ignoto');
    await expect(page.getByTestId('vaccination-line-warning')).toContainText('Riga della vaccinazione non riconosciuta: il richiamo non verrà creato.');
    await expect(editor).toContainText('Vaccinazione: antinfluenzale; campo ignoto');

    await editor.fill('Seduta vaccinale in Casa di Comunità.');
    await expect(page.getByTestId('vaccination-line-warning')).toHaveCount(0);

    await page.getByRole('button', { name: 'Aggiungi una vaccinazione', exact: true }).click();
    const finder = page.getByTestId('entry-finder');
    await expect(finder.getByRole('heading', { name: 'Aggiungi una vaccinazione' })).toBeVisible();
    await expect(finder.getByLabel('Richiamo dal')).toHaveValue('');

    await finder.getByLabel('Vaccino', { exact: true }).selectOption('__altro__');
    await expect(finder.getByLabel('Nome del vaccino', { exact: true })).toBeVisible();
    await finder.getByLabel('Vaccino', { exact: true }).selectOption('herpes zoster');
    await finder.getByLabel('Dose').fill('1');
    await finder.getByLabel('Lotto').fill('PROVA1');
    await finder.getByLabel('Sede').fill('deltoide sinistro');
    await finder.getByLabel('Richiamo dal').fill(todayIso);
    await finder.getByRole('button', { name: 'Aggiungi alla bozza', exact: true }).click();

    const expectedLine = `Vaccinazione: herpes zoster; dose 1; lotto PROVA1; sede deltoide sinistro; richiamo dal ${todayIt}`;
    await expect(editor).toContainText(expectedLine);
    await expect(page.getByTestId('entry-draft-item')).toHaveCount(1);
    await expect(page.getByTestId('entry-draft-item')).toContainText('Richiamo vaccino: herpes zoster');

    await page.getByRole('button', { name: 'Rivedi', exact: true }).click();
    const review = page.getByRole('region', { name: 'Riepilogo della voce' });
    await expect(review).toContainText(expectedLine);
    await expect(review).toContainText('Richiamo vaccino: herpes zoster');
    await page.getByRole('button', { name: 'Conferma e registra 2 elementi', exact: true }).click();

    const receipt = page.getByRole('region', { name: 'Esito della registrazione' });
    await expect(receipt).toContainText('Registrata alle');
    await expect(receipt.getByTestId('entry-receipt-item')).toContainText('Richiamo vaccino: herpes zoster');
    await expect(receipt.getByTestId('entry-receipt-item')).toContainText('In Oggi');

    await page.getByRole('link', { name: 'Chiudi la voce', exact: true }).click();
    await expect(page.locator('#diario article')).toContainText(expectedLine);

    await openPatientSection(page, 'follow-up');
    await expect(page.locator('#follow-up')).toContainText('Richiamo vaccino: herpes zoster');

    const stored = archiveRows(patientId);
    expect(stored.entries).toHaveLength(1);
    expect(stored.checkups).toEqual([
        expect.objectContaining({
            title: 'Richiamo vaccino: herpes zoster',
            status: 'pending',
            source: 'manual',
            notes: expect.stringMatching(/^ENC:/u),
        }),
    ]);

    await page.getByRole('navigation', { name: 'Navigazione principale', exact: true }).getByRole('link', { name: 'Oggi', exact: true }).click();
    await expect(page.getByRole('heading', { name: 'Oggi', level: 1 })).toBeVisible();
    await expect(page.getByTestId('agenda-area')).toContainText('Richiamo vaccino: herpes zoster');
    await expect(page.getByTestId('agenda-area')).toContainText('Vaccino Prova');
    expect(await page.evaluate(() => Reflect.get(window, '__wul1018NoReload'))).toBe('alive');

    await page.setViewportSize({ width: 390, height: 844 });
    await assertNoHorizontalOverflow(page, [{ label: 'documento', selector: 'document' }]);
});
