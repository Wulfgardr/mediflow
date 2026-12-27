import type { Page } from '@playwright/test';
import { expect, test } from './fixtures/isolated-runtime';
import Database from 'better-sqlite3';
import { fetchInterceptedRequest } from './fixtures/trusted-web-request';
import path from 'node:path';
import { assertNoHorizontalOverflow, bootstrapUnlockedSession, openPatientSection, openUnlockedDocument, unlockIfNeeded } from './utils';

const PIN = process.env.E2E_PIN || '1234';

function localIsoOffset(daysOffset: number): string {
    const now = new Date();
    const local = new Date(now.getTime() - now.getTimezoneOffset() * 60_000 + daysOffset * 86_400_000);
    return local.toISOString().slice(0, 10);
}

function italianDate(isoDay: string): string {
    const [year, month, day] = isoDay.split('-');
    return `${day}/${month}/${year}`;
}

function singleDigitItalianDate(isoDay: string): string {
    const [year, month, day] = isoDay.split('-');
    return `${Number(day)}/${Number(month)}/${year}`;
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

function archiveRows(patientId: string, directory: string) {
    const sqlite = new Database(path.join(directory, 'medical.db'), { readonly: true, fileMustExist: true });
    try {
        const entries = sqlite.prepare('SELECT id, version, date FROM entries WHERE patient_id = ?').all(patientId);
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

test.describe('Riprendere una vaccinazione il giorno dopo', () => {
    test.use({ timezoneId: 'Europe/Rome' });
    for (const written of [false, true]) {
        test(written ? 'la rilettura trova la voce e il suo richiamo' : 'il nuovo invio conserva la data della seduta', async ({ page, isolatedRuntime }) => {
            const patientId = await createPatient(page, 'Prova', 'Ritorno');
            const first = new Date('2026-12-22T22:59:00Z');
            await page.clock.setFixedTime(first);
            await openUnlockedDocument(page, `/patients/${patientId}/modules`, PIN);
            await page.getByRole('textbox', { name: 'Scrivi la visita', exact: true }).click();
            const editor = page.getByRole('textbox', { name: 'Resoconto clinico', exact: true });
            await editor.fill('Vaccinazione: sintetica; dose 1; richiamo dal 28/02/2027');
            await page.getByRole('button', { name: 'Rivedi', exact: true }).click();
            const before = archiveRows(patientId, isolatedRuntime.dataDirectory);
            let attempts = 0;
            await page.route('**/api/patients/*/visit-commit', async route => {
                if (++attempts > 1) return route.continue();
                if (written) expect((await fetchInterceptedRequest(route)).status()).toBe(200);
                await route.abort('connectionreset');
            });
            const commit = page.getByRole('button', { name: 'Conferma e registra 2 elementi', exact: true });
            if (!written) {
                const restoreStorage = await page.evaluateHandle(() => {
                    const original = Storage.prototype.setItem;
                    Storage.prototype.setItem = function (key, value) {
                        if (key.startsWith('mediflow:entry-draft:')) throw new DOMException('Spazio esaurito', 'QuotaExceededError');
                        return original.call(this, key, value);
                    };
                    return () => { Storage.prototype.setItem = original; };
                });
                await commit.click();
                await expect(page.getByRole('alert').filter({ hasText: 'Invio sospeso.' })).toBeVisible();
                expect(attempts).toBe(0);
                expect(archiveRows(patientId, isolatedRuntime.dataDirectory)).toEqual(before);
                await restoreStorage.evaluate(restore => restore());
                await restoreStorage.dispose();
            }
            await commit.click();
            await expect(page.getByRole('alert').filter({ hasText: 'Esito non confermato.' })).toBeVisible();
            expect(archiveRows(patientId, isolatedRuntime.dataDirectory).entries).toHaveLength(Number(written));
            await page.clock.setFixedTime(new Date('2026-12-22T23:01:00Z'));
            await page.reload();
            await unlockIfNeeded(page, PIN);
            await expect(page.getByRole('region', { name: 'Riepilogo della voce' })).toContainText('23:59');
            if (written) await page.getByRole('button', { name: 'Rileggi nel diario', exact: true }).click();
            else await commit.click();
            const receipt = page.getByRole('region', { name: 'Esito della registrazione' });
            await expect(receipt).toContainText('Registrata alle');
            await expect(receipt.getByTestId('entry-receipt-item')).toContainText('In Oggi');
            const after = archiveRows(patientId, isolatedRuntime.dataDirectory);
            expect(attempts).toBe(written ? 1 : 2);
            expect(after.entries).toEqual([expect.objectContaining({ date: first.getTime() / 1000 })]);
            expect(after.checkups).toEqual([expect.objectContaining({ title: 'Richiamo vaccino: sintetica', status: 'pending' })]);
            expect(after.audits.length - before.audits.length).toBe(1);
        });
    }
});

test('vaccinazione derivata dal testo: riga corretta guida Oggi, rettifica avvisa senza toccare il controllo e modulo su telefono sta a due per riga', async ({ page, isolatedRuntime }) => {
    test.setTimeout(150_000);
    const patientId = await createPatient(page, 'Xone', 'Vaccino Prova');
    const todayIso = localIsoOffset(0);
    const tomorrowIso = localIsoOffset(1);
    const todayIt = italianDate(todayIso);
    const todayShortIt = singleDigitItalianDate(todayIso);
    const tomorrowIt = italianDate(tomorrowIso);

    await openUnlockedDocument(page, `/patients/${patientId}/modules`, PIN);
    await page.evaluate(() => {
        Object.defineProperty(window, '__wul1018NoReload', { value: 'alive', configurable: true });
    });

    await page.getByRole('textbox', { name: 'Scrivi la visita', exact: true }).click();
    const editor = page.getByRole('textbox', { name: 'Resoconto clinico', exact: true });
    await expect(editor).toBeFocused();

    await editor.fill('Vaccinazione: antinfluenzale; campo ignoto');
    await expect(page.getByTestId('vaccination-line-warning')).toContainText('Riga della vaccinazione non riconosciuta («Vaccinazione: antinfluenzale; campo ignoto»): il richiamo non verrà creato.');
    await expect(editor).toContainText('Vaccinazione: antinfluenzale; campo ignoto');

    await editor.fill('Vaccinazione: antinfluenzale; dose 2*0,5 ml');
    await expect(page.getByTestId('vaccination-line-warning')).toHaveCount(0);
    await expect(page.getByTestId('entry-draft-vaccination')).toContainText('Vaccinazione · antinfluenzale');
    await expect(page.getByTestId('entry-draft-vaccination')).toContainText('Nessun richiamo');

    await editor.fill('Seduta vaccinale in Casa di Comunità.');
    await expect(page.getByTestId('vaccination-line-warning')).toHaveCount(0);
    await expect(page.getByTestId('entry-draft-vaccination')).toHaveCount(0);

    await page.getByRole('button', { name: 'Aggiungi una vaccinazione', exact: true }).click();
    const finder = page.getByTestId('entry-finder');
    await expect(finder.getByRole('heading', { name: 'Aggiungi una vaccinazione' })).toBeVisible();
    await expect(finder.getByLabel('Richiamo dal')).toHaveValue('');

    await finder.getByLabel('Vaccino', { exact: true }).selectOption('herpes zoster');
    await finder.getByLabel('Dose').fill('1;x');
    await finder.getByRole('button', { name: 'Aggiungi alla bozza', exact: true }).click();
    await expect(finder).toContainText('Il campo «Dose» non può contenere «;» o a capo.');

    await finder.getByLabel('Dose').fill('1');
    await finder.getByLabel('Lotto').fill('PROVA1');
    await finder.getByLabel('Sede').fill('deltoide sinistro');
    await finder.getByLabel('Richiamo dal').fill(tomorrowIso);
    await finder.getByRole('button', { name: 'Aggiungi alla bozza', exact: true }).click();

    const initialLine = `Vaccinazione: herpes zoster; dose 1; lotto PROVA1; sede deltoide sinistro; richiamo dal ${tomorrowIt}`;
    await expect(editor).toContainText(initialLine);
    const draftCheckup = page.getByTestId('entry-draft-vaccination');
    await expect(draftCheckup).toHaveCount(1);
    await expect(draftCheckup).toContainText(`Richiamo · herpes zoster`);
    await expect(draftCheckup).toContainText(`→ Oggi · dal ${tomorrowIt}`);
    await expect(draftCheckup.getByRole('button', { name: /Togli/u })).toHaveCount(0);

    const correctedLine = `Vaccinazione: pneumococco; dose 1; lotto PROVA2; sede deltoide destro; richiamo dal ${todayShortIt}`;
    await editor.fill('Seduta vaccinale in Casa di Comunità.');
    await editor.press('Enter');
    await page.keyboard.insertText(correctedLine);
    await expect(draftCheckup).toHaveCount(1);
    await expect(draftCheckup).toContainText('Richiamo · pneumococco');
    await expect(draftCheckup).toContainText(`→ Oggi · dal ${todayIt}`);
    await expect(draftCheckup).not.toContainText('herpes zoster');

    await page.getByRole('button', { name: 'Rivedi', exact: true }).click();
    const review = page.getByRole('region', { name: 'Riepilogo della voce' });
    await expect(review).toContainText(correctedLine);
    const reviewCheckup = review.getByTestId('entry-review-vaccination');
    await expect(reviewCheckup).toHaveCount(1);
    await expect(reviewCheckup).toContainText('Richiamo · pneumococco');
    await expect(reviewCheckup).toContainText(`→ Oggi · dal ${todayIt}`);
    await expect(reviewCheckup.locator('input[type="checkbox"]')).toHaveCount(0);
    await page.getByRole('button', { name: 'Conferma e registra 2 elementi', exact: true }).click();

    const receipt = page.getByRole('region', { name: 'Esito della registrazione' });
    await expect(receipt).toContainText('Registrata alle');
    await expect(receipt.getByTestId('entry-receipt-item')).toContainText('Richiamo · pneumococco');
    await expect(receipt.getByTestId('entry-receipt-item')).toContainText('In Oggi');

    await page.getByRole('link', { name: 'Chiudi la voce', exact: true }).click();
    await expect(page.locator('#diario article')).toContainText(correctedLine);

    await openPatientSection(page, 'follow-up');
    await expect(page.locator('#follow-up')).toContainText('Richiamo vaccino: pneumococco');
    await expect(page.locator('#follow-up')).not.toContainText('herpes zoster');

    const storedBeforeRevision = archiveRows(patientId, isolatedRuntime.dataDirectory);
    expect(storedBeforeRevision.entries).toHaveLength(1);
    expect(storedBeforeRevision.checkups).toEqual([
        expect.objectContaining({
            title: 'Richiamo vaccino: pneumococco',
            status: 'pending',
            source: 'manual',
            notes: expect.stringMatching(/^ENC:/u),
        }),
    ]);

    await page.getByRole('navigation', { name: 'Navigazione principale', exact: true }).getByRole('link', { name: 'Oggi', exact: true }).click();
    await expect(page.getByRole('heading', { name: 'Oggi', level: 1 })).toBeVisible();
    await expect(page.getByTestId('agenda-area')).toContainText('Richiamo vaccino: pneumococco');
    await expect(page.getByTestId('agenda-area')).toContainText('Vaccino Prova');
    await expect(page.getByTestId('agenda-area')).not.toContainText('herpes zoster');
    expect(await page.evaluate(() => Reflect.get(window, '__wul1018NoReload'))).toBe('alive');

    await openUnlockedDocument(page, `/patients/${patientId}/modules`, PIN);
    await openPatientSection(page, 'diario');
    const diaryRow = page.locator('#diario article').first();
    await diaryRow.getByRole('button', { name: 'Rettifica', exact: true }).click();
    const revisionForm = diaryRow.getByRole('form', { name: 'Rettifica voce', exact: true });
    const revisionEditor = revisionForm.getByRole('textbox', { name: 'Testo della rettifica', exact: true });
    await revisionEditor.fill('Seduta vaccinale in Casa di Comunità.');
    await revisionEditor.press('Enter');
    await page.keyboard.insertText('Vaccinazione: pneumococco; dose 1; lotto PROVA2; sede deltoide destro');

    const revisionWarning = revisionForm.getByTestId('entry-revision-checkup-warning');
    await expect(revisionWarning).toHaveText('La rettifica non cambia i richiami in Oggi. Aggiornali in Follow-up.');
    await revisionForm.getByRole('button', { name: 'Salva rettifica', exact: true }).click();
    await expect(revisionForm).toHaveCount(0);

    const storedAfterRevision = archiveRows(patientId, isolatedRuntime.dataDirectory);
    expect(storedAfterRevision.checkups).toEqual(storedBeforeRevision.checkups);

    await page.setViewportSize({ width: 390, height: 844 });
    await openUnlockedDocument(page, `/patients/${patientId}/modules`, PIN);
    await page.getByRole('textbox', { name: 'Scrivi la visita', exact: true }).click();
    await page.getByRole('button', { name: 'Aggiungi una vaccinazione', exact: true }).click();
    const mobileFinder = page.getByTestId('entry-finder');
    await expect(mobileFinder).toBeVisible();
    const doseBox = await mobileFinder.getByLabel('Dose').boundingBox();
    const lotBox = await mobileFinder.getByLabel('Lotto').boundingBox();
    const siteBox = await mobileFinder.getByLabel('Sede').boundingBox();
    const dateBox = await mobileFinder.getByLabel('Richiamo dal').boundingBox();
    expect(doseBox && lotBox && siteBox && dateBox).toBeTruthy();
    if (doseBox && lotBox && siteBox && dateBox) {
        expect(Math.abs(doseBox.y - lotBox.y)).toBeLessThan(6);
        expect(Math.abs(siteBox.y - dateBox.y)).toBeLessThan(6);
        expect(siteBox.y).toBeGreaterThan(doseBox.y + 10);
    }
    await assertNoHorizontalOverflow(page, [{ label: 'documento', selector: 'document' }]);
});
